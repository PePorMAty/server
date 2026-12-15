const express = require("express");
const { WebSocket, WebSocketServer } = require("ws");
const { accessClaims } = require("../auth/security");
const { PILOT_WORKSPACE, liveSyncAvailable } = require("../../db/graphScopes");
const { safeId } = require("./utils");
const { readNewNode, readChange } = require("./liveChanges");

const PAGE_SIZE = 50;
const LIVE_PATH = "/api/graph-files/live-events";
const operationOf = ({ version, node, change }) => ({ version, ...(node ? { node } : { change }) });

async function readPage(pool, id, after, claims) {
  const { rows: [row] } = await pool.query(
    `SELECT g.version, g.live_sync,
       (SELECT jsonb_agg(p ORDER BY p.version) FROM (
          SELECT version, node, change FROM app.graph_operations
          WHERE graph_id = g.id AND version > $2 ORDER BY version LIMIT $6
        ) p) AS operations
     FROM app.graphs g JOIN app.graph_access a ON a.graph_id = g.id AND a.user_id = $3
     JOIN app.users u ON u.id = a.user_id AND u.disabled_at IS NULL
     JOIN app.auth_sessions s ON s.user_id = u.id AND s.id = $4 AND s.revoked_at IS NULL AND s.expires_at > now()
     WHERE g.id = $1 AND g.workspace_id = $5 AND g.deleted_at IS NULL`,
    [id, after, claims.sub, claims.sid, PILOT_WORKSPACE, PAGE_SIZE],
  );
  return row;
}

function createGraphLive({ config, pool }) {
  const router = express.Router();
  const rooms = new Map();

  // Здесь уже сработали guardLibrary и guardGraph, как при обычном сохранении.
  router.post("/:id/live-operations", async (req, res) => {
    const { id } = req.params;
    if (!req.liveSync) return res.status(404).json({ error: "Совместное редактирование недоступно." });
    const node = req.body?.kind === undefined ? readNewNode(req.body) : null;
    const request = node ? null : readChange(req.body);
    if (!node && !request) return res.status(400).json({ error: "Недопустимые параметры правки графа." });
    const saved = await req.graphStore.applyLiveOperation(id, { id: (node ?? request).id, node, request }, req.actor);
    if (!saved) return res.status(404).json({ error: "Граф недоступен." });
    if (saved.error === "forbidden") return res.status(403).json({ error: "Недостаточно прав для изменения графа." });
    if (saved.error === "live_disabled") return res.status(404).json({ error: "Совместное редактирование недоступно." });
    if (saved.error === "duplicate") return res.status(409).json({ error: "Номер операции уже занят." });
    if (saved.error === "stale_change") return res.status(409).json({ error: "Правка больше неприменима. Проверьте текущее состояние графа." });
    for (const refresh of rooms.get(id) ?? []) void refresh();
    res.json(operationOf(saved));
  });

  function attach(server) {
    if (!config || !liveSyncAvailable()) return;
    const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
    server.on("upgrade", (req, socket, head) => {
      const reject = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      let url;
      try { url = new URL(req.url, config.origin); } catch { return reject("400 Bad Request"); }
      if (url.pathname !== LIVE_PATH) return reject("404 Not Found");
      if (req.headers.origin !== config.origin) return reject("403 Forbidden");
      const claims = accessClaims(req, config.secret);
      if (!claims) return reject("401 Unauthorized");
      const id = url.searchParams.get("id");
      const after = Number(url.searchParams.get("after"));
      if (!id || id.length > 255 || safeId(id) !== id || !id.endsWith(".json") || !Number.isSafeInteger(after) || after < 1) {
        return reject("404 Not Found");
      }
      if (sockets.clients.size >= 120) return reject("503 Service Unavailable");
      const supportsChanges = url.searchParams.get("protocol") === "2";
      sockets.handleUpgrade(req, socket, head, (ws) => subscribe(ws, id, after, claims, supportsChanges));
    });
  }

  function subscribe(ws, id, start, claims, supportsChanges) {
    let cursor = start;
    let busy = false;
    let queued = false;
    let ready = false;
    let alive = true;
    const room = rooms.get(id) ?? new Set();
    rooms.set(id, room);

    async function refresh() {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (busy) { queued = true; return; }
      busy = true;
      try {
        if (claims.exp * 1000 <= Date.now()) { ws.close(4401); return; }
        const page = await readPage(pool, id, cursor, claims);
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!page) { ws.close(4403); return; }
        if (!page.live_sync) { ws.close(4404); return; }
        const operations = page.operations ?? [];
        const version = Number(page.version);
        const gap = cursor > version || (cursor < version && (!operations.length || operations.some((op, i) => Number(op.version) !== cursor + i + 1)));
        if (gap || (!supportsChanges && operations.some((op) => op.change))) {
          ws.send(JSON.stringify({ type: "snapshot" }));
          ws.close(4009);
          return;
        }
        if (ws.bufferedAmount > 256 * 1024) { ws.terminate(); return; }
        if (operations.length) {
          ws.send(JSON.stringify({ type: "operations", operations: operations.map(operationOf) }));
          cursor = Number(operations.at(-1).version);
          queued ||= cursor < version;
        }
        if (!ready) {
          ready = true;
          ws.send(JSON.stringify({ type: "ready" }));
        }
      } catch {
        ws.close(1011);
      } finally {
        busy = false;
        if (queued) { queued = false; void refresh(); }
      }
    }

    room.add(refresh);
    // Подхват сохранений через старый API и изменений с другого процесса.
    const poll = setInterval(() => void refresh(), 5_000);
    const heartbeat = setInterval(() => {
      if (!alive) { ws.terminate(); return; }
      alive = false;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 25_000);
    ws.on("pong", () => { alive = true; });
    ws.on("error", () => ws.terminate());
    ws.on("message", () => ws.close(1008));
    ws.on("close", () => {
      clearInterval(poll);
      clearInterval(heartbeat);
      room.delete(refresh);
      if (!room.size) rooms.delete(id);
    });
    void refresh();
  }

  return { router, attach };
}

module.exports = { createGraphLive };
