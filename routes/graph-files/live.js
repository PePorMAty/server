const express = require("express");
const { WebSocket, WebSocketServer } = require("ws");
const { accessClaims } = require("../auth/security");
const { PILOT_WORKSPACE, liveSyncAvailable } = require("../../db/graphScopes");
const { safeId } = require("./utils");
const { readNewNode, readChange } = require("./liveChanges");
const { readActivity, writeActivity } = require("./buildActivity");

const { writeStep, installDrafts } = require("./stepDraft");
const PAGE_SIZE = 50;
const LIVE_PATH = "/api/graph-files/live-events";
const CURSOR_INTERVAL_MS = 44;
const isCoordinate = (value) => Number.isFinite(value) && Math.abs(value) <= 1_000_000;
const operationOf = ({ version, node, change, history }, includeHistory) => ({
  version, ...(node ? { node } : { change }), ...(includeHistory && { history }),
});

async function readPage(pool, id, after, claims, protocol) {
  const { rows: [row] } = await pool.query(
    `SELECT g.version, g.live_sync, u.name AS participant_name, a.role AS participant_role,
       (SELECT jsonb_agg(p ORDER BY p.version) FROM (
          SELECT o.version, o.node, o.change,
            CASE WHEN h.entry IS NOT NULL THEN h.entry || COALESCE(
              jsonb_build_object('author', jsonb_build_object('userId', author.id, 'name', author.name)),
              '{}'::jsonb) END AS history
          FROM app.graph_operations o
          LEFT JOIN LATERAL (
            SELECT entry, user_id FROM app.graph_history
            WHERE $9 AND graph_id = o.graph_id AND entry->>'id' = 'live-' || o.operation_id::text
            ORDER BY seq DESC LIMIT 1
          ) h ON true
          LEFT JOIN app.users author ON author.id = h.user_id
          WHERE o.graph_id = g.id AND o.version > $2 ORDER BY o.version LIMIT $6
        ) p) AS operations,
       CASE WHEN $7 THEN (SELECT jsonb_agg((to_jsonb(q) - 'shared') || q.shared ORDER BY q."taskId") FROM (
         SELECT t.task_id AS "taskId", t.node_id AS "nodeId", author.name AS "actorName", t.kind, t.stage,
                t.direction, t.related_node_ids AS "relatedNodeIds",
                CASE WHEN t.draft_revision>0 THEN jsonb_build_object('actorId', t.actor_id, 'revision', t.draft_revision,
                  'result', t.draft_kind) ELSE '{}'::jsonb END AS shared
         FROM app.graph_build_activity t
         JOIN app.users author ON author.id = t.actor_id AND author.disabled_at IS NULL
         JOIN app.graph_access member ON member.graph_id = t.graph_id AND member.user_id = t.actor_id
         WHERE t.graph_id = g.id AND t.expires_at > now() AND member.role IN ('owner', 'editor')
           AND EXISTS (SELECT FROM jsonb_array_elements(g.content->'graph'->'nodes') n WHERE n->>'id' = t.node_id)
           AND NOT EXISTS (
             SELECT FROM unnest(t.related_node_ids) related(id)
             WHERE NOT EXISTS (SELECT FROM jsonb_array_elements(g.content->'graph'->'nodes') n WHERE n->>'id' = related.id)
           )
         ORDER BY t.expires_at DESC LIMIT 20
       ) q) END AS activity,
       CASE WHEN $8 THEN (SELECT md5(string_agg(jsonb_build_array(b.node_id, b.updated_at)::text, ',' ORDER BY b.node_id))
         FROM app.graph_balances b WHERE b.graph_id = g.id) END AS balances_version
     FROM app.graphs g JOIN app.graph_access a ON a.graph_id = g.id AND a.user_id = $3
     JOIN app.users u ON u.id = a.user_id AND u.disabled_at IS NULL
     JOIN app.auth_sessions s ON s.user_id = u.id AND s.id = $4 AND s.revoked_at IS NULL AND s.expires_at > now()
     WHERE g.id = $1 AND g.workspace_id = $5 AND g.deleted_at IS NULL`,
    [id, after, claims.sub, claims.sid, PILOT_WORKSPACE, PAGE_SIZE, protocol >= 3, protocol >= 4, protocol >= 5],
  );
  return row;
}

function createGraphLive({ config, pool }) {
  const router = express.Router();
  const rooms = new Map();
  const refreshRoom = (id) => {
    for (const refresh of rooms.get(id)?.connections.keys() ?? []) void refresh();
  };
  const connectedUserIds = (id) => new Set(participantsOf(rooms.get(id)).map(({ userId }) => userId));
  let participantCheck = 0;

  function participantsOf(room) {
    const participants = new Map();
    for (const currentParticipant of room?.connections.values() ?? []) {
      const current = currentParticipant();
      if (!current) continue;
      const previous = participants.get(current.userId);
      if (!previous || previous.checkedAt < current.checkedAt) participants.set(current.userId, current);
    }
    return [...participants.values()].sort((a, b) => a.userId.localeCompare(b.userId))
      .map(({ userId, name, role }) => ({ userId, name, role }));
  }

  function updatePresence(room, source) {
    const next = JSON.stringify({ type: "presence", participants: participantsOf(room) });
    if (room.presence === next) return;
    room.presence = next;
    // Каждое соединение перепроверяет доступ перед получением списка.
    for (const refresh of room.connections.keys()) {
      if (refresh !== source) void refresh();
    }
  }

  // Здесь уже сработали guardLibrary и guardGraph, как при обычном сохранении.
  router.post("/:id/live-operations", async (req, res) => {
    const { id } = req.params;
    if (!req.liveSync) return res.status(404).json({ error: "Совместное редактирование недоступно." });
    const node = req.body?.kind === undefined ? readNewNode(req.body) : null;
    const request = node ? null : readChange(req.body);
    if (!node && !request) return res.status(400).json({ error: "Недопустимые параметры правки графа." });
    const baseVersion = node ? req.body.baseVersion : undefined;
    if (baseVersion !== undefined && (!Number.isSafeInteger(baseVersion) || baseVersion < 1)) {
      return res.status(400).json({ error: "Недопустимая версия графа." });
    }
    const saved = await req.graphStore.applyLiveOperation(id, { id: (node ?? request).id, node, request, baseVersion }, req.actor);
    if (!saved) return res.status(404).json({ error: "Граф недоступен." });
    if (saved.error === "forbidden") return res.status(403).json({ error: "Недостаточно прав для изменения графа." });
    if (saved.error === "live_disabled") return res.status(404).json({ error: "Совместное редактирование недоступно." });
    if (saved.error === "code_conflict") return res.status(409).json({ error: "Код уже изменён другим участником. Проверьте новое значение." });
    if (saved.error === "duplicate") return res.status(409).json({ error: "Номер операции уже занят." });
    if (saved.error === "stale_generation") return res.status(409).json({ code: "stale_generation", error: "Ветка изменилась или исходная версия недоступна. Повторите построение для текущего графа." });
    if (saved.error === "stale_card") return res.status(409).json({ code: "stale_card", error: "Карточка или её связи изменились. Проверьте узел и повторите запрос." });
    if (saved.error === "card_conflict") {
      return res.status(409).json({
        code: "card_conflict",
        error: "Поле карточки изменилось, пока вы его редактировали.",
        currentFields: saved.currentFields,
      });
    }
    if (saved.error === "card_removed") {
      return res.status(409).json({ code: "card_removed", error: "Узел удалён с графа." });
    }
    const structureErrors = {
      edge_missing: "Связь уже удалена.",
      edge_duplicate: "Эти узлы уже соединены.",
      node_missing: "Один из узлов уже удалён. Правка отменена.",
      alternative_linked: "У альтернативы есть дополнительные связи. Проверьте их перед заменой вариантов.",
    };
    if (Object.hasOwn(structureErrors, saved.error)) {
      return res.status(409).json({ code: saved.error, error: structureErrors[saved.error] });
    }
    if (saved.error === "stale_change" && ["remove_nodes", "remove_edge", "connect", "replace_step_alternatives"].includes(request?.kind)) {
      return res.status(409).json({ code: "structure_conflict", error: "Граф изменился. Проверьте узлы и связи и повторите действие." });
    }
    if (saved.error === "move_removed") {
      return res.status(409).json({ code: saved.error, error: "Перемещение отменено. Один из выбранных узлов удалён." });
    }
    if (saved.error === "move_conflict") {
      return res.status(409).json({ code: saved.error, error: "Узел уже переместили. Проверьте его новое положение и повторите перемещение." });
    }
    if (saved.error === "stale_change" && request?.kind === "move_nodes") {
      return res.status(409).json({ code: "layout_conflict", error: "Граф изменился во время расчёта. Запустите перераскладку ещё раз." });
    }
    if (saved.error === "stale_change") return res.status(409).json({ error: "Правка больше неприменима. Проверьте текущее состояние графа." });
    refreshRoom(id);
    const history = saved.history && {
      ...saved.history, author: { userId: req.pilotUser.id, name: req.pilotUser.name },
    };
    res.json(operationOf({ ...saved, history }, req.query.history === "1"));
  });

  installDrafts(router, pool, refreshRoom);
  router.post("/:id/live-build-activity", async (req, res) => {
    const { id } = req.params;
    if (!req.liveSync) return res.sendStatus(404);
    const activity = readActivity(req.body);
    if (!activity) return res.sendStatus(400);
    if (req.body.shared === true) {
      if (!await writeStep(pool, id, req.actor, activity, req.body.draft)) {
        return res.status(409).json({ error: "Управление шагом недоступно. Проверьте текущий этап в строке запросов." });
      }
    } else if (!await writeActivity(pool, id, req.actor, activity)) return res.sendStatus(403);
    refreshRoom(id);
    res.status(204).end();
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
      const protocol = Number(url.searchParams.get("protocol"));
      const version = protocol === 4 && url.searchParams.get("cursors") === "1"
        ? (url.searchParams.get("sources") === "1" ? 6 : 5) : [2, 3, 4].includes(protocol) ? protocol : 1;
      sockets.handleUpgrade(req, socket, head, (ws) => subscribe(ws, id, after, claims, version));
    });
  }

  function subscribe(ws, id, start, claims, protocol) {
    let cursor = start;
    let busy = false;
    let queued = false;
    let ready = false;
    let lastCursorAt = 0;
    let pendingPosition;
    let cursorTimer;
    function flushPosition() {
      cursorTimer = undefined;
      if (!pendingPosition || ws.readyState !== WebSocket.OPEN || claims.exp * 1000 <= Date.now()) return;
      lastCursorAt = Date.now();
      room.cursors.set(claims.sub, { socket: ws, position: pendingPosition });
      broadcastCursor(pendingPosition);
      pendingPosition = undefined;
    }
    let alive = true;
    let lastActivity;
    let balancesVersion;
    let lastPresence;
    let participant;
    const room = rooms.get(id) ?? { connections: new Map(), presence: null, cursorReceivers: new Set(), cursors: new Map() };
    rooms.set(id, room);

    function sendCursor(message) {
      if (ready && claims.exp * 1000 > Date.now() && ws.readyState === WebSocket.OPEN &&
          ws.bufferedAmount < 64 * 1024) ws.send(message);
    }

    function broadcastCursor(position) {
      const message = JSON.stringify({ type: "cursor", userId: claims.sub, position });
      for (const receive of room.cursorReceivers) if (receive !== sendCursor) receive(message);
    }

    function clearCursor() {
      clearTimeout(cursorTimer);
      cursorTimer = undefined;
      pendingPosition = undefined;
      if (room.cursors.get(claims.sub)?.socket !== ws) return;
      room.cursors.delete(claims.sub);
      broadcastCursor(null);
    }

    async function refresh() {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (busy) { queued = true; return; }
      busy = true;
      try {
        if (claims.exp * 1000 <= Date.now()) { ws.close(4401); return; }
        const page = await readPage(pool, id, cursor, claims, protocol);
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!page) { ws.close(4403); return; }
        if (!page.live_sync) { ws.close(4404); return; }
        const operations = page.operations ?? [];
        const version = Number(page.version);
        const gap = cursor > version || (cursor < version && (!operations.length || operations.some((op, i) => Number(op.version) !== cursor + i + 1)));
        const unsupported = operations.some(({ change }) => change && (protocol === 1 ||
          (protocol < 6 && change.kind === "share_sources") || (protocol < 3 && change.kind === "apply_generation") || (protocol < 4 && change.kind === "fill_card")));
        if (gap || unsupported) {
          ws.send(JSON.stringify({ type: "snapshot" }));
          ws.close(4009);
          return;
        }
        if (ws.bufferedAmount > 256 * 1024) { ws.terminate(); return; }
        if (operations.length) {
          ws.send(JSON.stringify({ type: "operations", operations: operations.map((operation) => operationOf(operation, protocol >= 5)) }));
          cursor = Number(operations.at(-1).version);
          queued ||= cursor < version;
        }
        if (protocol >= 3) {
          const activity = JSON.stringify({ type: "build-activity", tasks: page.activity ?? [] });
          if (activity !== lastActivity) ws.send(activity);
          lastActivity = activity;
        }
        if (protocol >= 4 && page.balances_version !== balancesVersion) {
          balancesVersion = page.balances_version;
          ws.send(JSON.stringify({ type: "balances-changed" }));
        }
        const identityChanged = participant?.name !== page.participant_name || participant?.role !== page.participant_role;
        participant = { userId: claims.sub, name: page.participant_name, role: page.participant_role, checkedAt: ++participantCheck };
        if (identityChanged) updatePresence(room, refresh);
        if (protocol >= 4 && room.presence !== lastPresence) {
          ws.send(room.presence);
          lastPresence = room.presence;
        }
        if (!ready && cursor === version) {
          ready = true;
          ws.send(JSON.stringify({ type: "ready", ...(protocol >= 5 && { cursors: true }) }));
          if (protocol >= 5) {
            room.cursorReceivers.add(sendCursor);
            for (const [userId, { position }] of room.cursors) {
              if (userId !== claims.sub) sendCursor(JSON.stringify({ type: "cursor", userId, position }));
            }
          }
        }
      } catch {
        ws.close(1011);
      } finally {
        busy = false;
        if (queued) { queued = false; void refresh(); }
      }
    }

    room.connections.set(refresh, () => ws.readyState === WebSocket.OPEN && claims.exp * 1000 > Date.now() ? participant : null);
    // Подхват сохранений через старый API и изменений с другого процесса.
    const poll = setInterval(() => void refresh(), 5_000);
    const heartbeat = setInterval(() => {
      if (!alive) { ws.terminate(); return; }
      alive = false;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 25_000);
    ws.on("pong", () => { alive = true; });
    ws.on("error", () => ws.terminate());
    ws.on("message", (raw, binary) => {
      if (protocol < 5 || binary) { ws.close(1008); return; }
      if (!ready || claims.exp * 1000 <= Date.now()) return;
      let message;
      try { message = JSON.parse(raw.toString()); } catch { ws.close(1008); return; }
      if (message?.type !== "cursor") { ws.close(1008); return; }
      if (message.position === null) { clearCursor(); return; }
      const { x, y, nodeId, hoverId, rx, ry, hidden, focus } = message.position ?? {};
      if (!isCoordinate(x) || !isCoordinate(y) ||
          (nodeId !== undefined && (typeof nodeId !== "string" || nodeId.length > 512))) return;
      const anchored = typeof hoverId === "string" && hoverId && hoverId.length <= 512 &&
        [rx, ry].every(n => Number.isFinite(n) && n >= 0 && n <= 1);
      pendingPosition = { x, y, ...(nodeId && { nodeId }), ...(hidden === true && { hidden }),
        ...(focus === true && { focus }), ...(anchored && { hoverId, rx, ry }) };
      // Deliver the final selection even when two packets arrive together.
      if (!cursorTimer) {
        const wait = CURSOR_INTERVAL_MS - (Date.now() - lastCursorAt);
        if (wait > 0) cursorTimer = setTimeout(flushPosition, wait);
        else flushPosition();
      }
    });
    ws.on("close", () => {
      clearInterval(poll);
      clearInterval(heartbeat);
      room.connections.delete(refresh);
      room.cursorReceivers.delete(sendCursor);
      clearCursor();
      if (!room.connections.size) rooms.delete(id);
      else if (participant) updatePresence(room, refresh);
    });
    void refresh();
  }

  return { router, attach, refreshRoom, connectedUserIds };
}

module.exports = { createGraphLive };
