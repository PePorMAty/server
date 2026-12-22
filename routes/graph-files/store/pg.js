// routes/graph-files/store/pg.js
//
// Хранилище библиотеки графов в PostgreSQL (GRAPH_STORE=pg; схема —
// db/migrations/001_graphs.sql, PG-MIGRATION.md, этап 1). Набор функций и
// ответы — те же, что у files.js: роуты и клиент разницы не видят.
//
// - Граф — документом jsonb, как файл: meta.version в нём совпадает с
//   колонкой version.
// - Сохранение — в транзакции с блокировкой строки: версия сверяется и
//   растёт атомарно, два сохранения подряд не теряют друг друга.
// - Прежние сохранения — в graph_revisions, последние revisionsKeep: место на
//   диске сервера ограничено.
// - Удаление мягкое (deleted_at): граф и всё рядом с ним можно вернуть.
// - actor — кто делает (этап 5: пользователь); пока null — «владелец».
//
// jsonb не хранит порядок ключей объекта: граф отдаётся с теми же данными, но
// ключи могут идти в другом порядке. Клиенту это безразлично; сверка переноса
// (scripts/migrate-graphs-to-pg.js) сравнивает без учёта порядка.

const { ConflictError, metaOf, versionOf, nodeCount } = require("./common");
const { HISTORY_LIMIT } = require("./files");
const { LIBRARY_WORKSPACE, PILOT_WORKSPACE } = require("../../../db/graphScopes");
const { unchangedBranch } = require("../generatedPatch");
const { applyChange } = require("../liveChanges");
const { describeLiveHistory } = require("../liveHistory");

const json = (v) => JSON.stringify(v);

/**
 * Указатель узлов графа для слоя знаний (этап 3б, routes/knowledge/
 * graphIndex.js) — после сохранения, вне его транзакции: не вышел — граф
 * всё равно сохранён, а указатель сервер достроит при следующем запуске.
 * Сохранение его не ждёт: граф на 687 узлов считается ~0,15 с.
 */
async function reindex(pool, id) {
  try {
    await require("../../knowledge/graphIndex").indexGraph(pool, id);
  } catch (e) {
    console.warn(`[graph-files] указатель узлов графа ${id}: ${e.message}`);
  }
}
const iso = (d) => (d instanceof Date ? d.toISOString() : d);

function createPgStore({ pool, workspaceId = LIBRARY_WORKSPACE, revisionsKeep = Number(process.env.GRAPH_REVISIONS_KEEP) || 5 }) {
  // Пересчёты указателя — по очереди: два сохранения одного графа подряд не
  // пишут его указатель наперегонки.
  let indexing = Promise.resolve();
  const scheduleReindex = (id) => {
    indexing = indexing.then(() => reindex(pool, id));
  };

  /**
   * Транзакция. graphId — запись в данные этого графа: тогда она идёт по
   * очереди с остальными записями того же графа (рекомендательная блокировка
   * на время транзакции), как очередь на файл в files.js.
   *
   * Без очереди клиент ловил взаимную блокировку (deadlock): при сохранении
   * он шлёт сразу граф и идентификаторы продуктов, сервер после графа
   * чистит идентификаторы, а параллельный запрос их пишет — строки
   * блокировались в разном порядке (боевой сервер, 18.11).
   */
  async function tx(fn, graphId) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (graphId != null) await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [String(graphId)]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  const bookmarkRow = (r) => ({
    graphId: r.graph_id,
    nodeId: r.node_id,
    label: r.label,
    kind: r.kind,
    note: r.note,
    createdAt: iso(r.created_at),
  });

  async function historyList(q, id, limit) {
    const { rows } = await q.query(
      `SELECT h.entry, u.id AS author_id, u.name AS author_name
       FROM app.graph_history h LEFT JOIN app.users u ON u.id = h.user_id
       WHERE h.graph_id = $1 ORDER BY h.seq DESC LIMIT $2`,
      [id, limit],
    );
    return rows.map(({ entry, author_id, author_name }) => ({
      ...entry, ...(author_id && { author: { userId: author_id, name: author_name } }),
    }));
  }

  async function trimHistory(q, id) {
    await q.query(
      `DELETE FROM app.graph_history WHERE graph_id = $1 AND seq NOT IN (
         SELECT seq FROM app.graph_history WHERE graph_id = $1 ORDER BY seq DESC LIMIT $2)`,
      [id, HISTORY_LIMIT],
    );
  }

  /** Сохранение графа — без указателя узлов (его пересчитывает updateGraph). */
  async function saveGraph(id, update, { expectedVersion, bump = true, actor = null, live } = {}) {
    return tx(async (c) => {
      const { rows } = await c.query(
        "SELECT content, version, live_sync FROM app.graphs WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL FOR UPDATE",
        [id, workspaceId],
      );
      if (!rows.length) return null;
      const current = rows[0].content;
      const version = Number(rows[0].version);
      if (workspaceId === PILOT_WORKSPACE && actor) {
        const { rowCount } = await c.query(
          `SELECT 1 FROM app.graph_access a JOIN app.users u ON u.id = a.user_id
           WHERE a.graph_id = $1 AND a.user_id = $2 AND a.role IN ('owner', 'editor') AND u.disabled_at IS NULL`,
          [id, actor],
        );
        if (!rowCount) return { error: "forbidden" };
      }
      if (live) {
        if (!rows[0].live_sync) return { error: "live_disabled" };
        const { rows: [previous] } = await c.query(
          `SELECT version, node, change,
             (SELECT h.entry FROM app.graph_history h WHERE h.graph_id = o.graph_id
                 AND h.entry->>'id' = 'live-' || o.operation_id::text ORDER BY h.seq DESC LIMIT 1) AS history,
             actor_id = $3
             AND node IS NOT DISTINCT FROM $4::jsonb AND request IS NOT DISTINCT FROM $5::jsonb AS same
           FROM app.graph_operations o WHERE graph_id = $1 AND operation_id = $2`,
          [id, live.id, actor, live.node ? json(live.node) : null, live.request ? json(live.request) : null],
        );
        if (previous) return previous.same
          ? { version: Number(previous.version), node: previous.node, change: previous.change, history: previous.history }
          : { error: "duplicate" };
        // A chat proposal may have waited for a model response or user confirmation.
        // Check after idempotent replay, while still holding the row lock.
        if (live.node && live.baseVersion !== undefined && live.baseVersion !== version) {
          return { error: "stale_change" };
        }
        const request = live.request;
        if (request?.baseVersion !== undefined && request.baseVersion !== version) {
          if (!["apply_generation", "fill_card"].includes(request.kind)) return { error: "stale_change" };
          if ((request.kind === "apply_generation" && !request.relatedNodeIds) || request.baseVersion > version) return { error: "stale_generation" };
          const { rows: [revision] } = await c.query(
            "SELECT content->'graph' AS graph FROM app.graph_revisions WHERE graph_id = $1 AND version = $2",
            [id, request.baseVersion],
          );
          const branch = request.kind === "fill_card" ? {
            anchorId: request.nodeId, relatedNodeIds: [], addedNodes: [], updatedNodes: [],
            removedNodes: [], addedEdges: [], removedEdges: [],
          } : request;
          if (!unchangedBranch(revision?.graph, current.graph, branch)) {
            return { error: request.kind === "fill_card" ? "stale_card" : "stale_generation" };
          }
        }
        if (live.node && current.graph.nodes.some((node) => node.id === live.node.id)) return { error: "duplicate" };
      }
      if (expectedVersion != null && Number(expectedVersion) !== version) {
        throw new ConflictError({ id, version, meta: metaOf(id, current) });
      }
      let updated;
      let change = null;
      if (live) {
        const result = live.node
          ? { graph: { ...current.graph, nodes: [...current.graph.nodes, live.node] } }
          : applyChange(current.graph, live.request, current.state);
        if (!result) return { error: "stale_change" };
        if (result.error) return result;
        if (live.request?.stepTaskId) {
          const claimed = await c.query(`UPDATE app.graph_build_activity SET stage='done', draft=NULL,
            expires_at=now()+interval '20 seconds', draft_revision=draft_revision+1
            WHERE graph_id=$1 AND actor_id=$2 AND task_id=$3 AND node_id=$4 AND draft_revision>0
            AND stage='applying' AND expires_at>now() AND draft->>'step' IS NOT NULL AND draft->>'version'=$5`,
          [id, actor, live.request.stepTaskId, live.request.anchorId, String(live.request.baseVersion)]);
          if (!claimed.rowCount) return { error: "stale_generation" };
        }
        const { graph } = result;
        change = result.change ?? null;
        const state = { ...current.state };
        if (result.sources) state.sources = result.sources;
        if (!change || change.kind === "remove_nodes" || change.kind === "connect" || change.kind === "remove_edge" || change.kind === "apply_generation") {
          const outgoing = new Set(graph.edges.map((edge) => edge.source));
          state.leaf_nodes = graph.nodes.filter((node) => !outgoing.has(node.id)).map((node) => node.id);
        }
        updated = { ...current, graph, state, meta: { ...current.meta, updatedAt: new Date().toISOString() } };
      } else {
        updated = await update(current);
      }
      const nextVersion = bump ? version + 1 : version;
      const next = { ...updated, meta: { ...(updated.meta ?? {}), version: nextVersion } };
      if (live) await c.query(
        `INSERT INTO app.graph_operations (graph_id, operation_id, version, actor_id, node, request, change)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb)`,
        [id, live.id, nextVersion, actor, live.node ? json(live.node) : null, live.request ? json(live.request) : null, change ? json(change) : null],
      );
      let history = null;
      if (live) {
        const description = describeLiveHistory(current.graph, live.node, change);
        if (description) {
          const at = new Date();
          history = { ...description, id: `live-${live.id}`, at: at.toISOString() };
          await c.query(
            "INSERT INTO app.graph_history (graph_id, entry, user_id, at) VALUES ($1, $2::jsonb, $3, $4)",
            [id, json(history), actor, at],
          );
          await trimHistory(c, id);
        }
      }
      if (bump) {
        // Прежнее сохранение — в ревизии; старше revisionsKeep — долой.
        await c.query(
          `INSERT INTO app.graph_revisions (graph_id, version, content, saved_by)
           VALUES ($1, $2, $3::jsonb, $4) ON CONFLICT DO NOTHING`,
          [id, version, json(current), actor],
        );
        await c.query(
          `DELETE FROM app.graph_revisions WHERE graph_id = $1 AND version NOT IN (
             SELECT version FROM app.graph_revisions WHERE graph_id = $1 ORDER BY version DESC LIMIT $2)`,
          [id, revisionsKeep],
        );
      }
      await c.query(
        `UPDATE app.graphs SET content = $2::jsonb, name = $3, node_count = $4, version = $5,
                updated_by = $6, updated_at = now() WHERE id = $1`,
        [id, json(next), String(next.meta.name ?? id), nodeCount(next), nextVersion, actor],
      );
      return { id, content: next, version: nextVersion, ...(live && { node: live.node, change, history }) };
    }, id);
  }

  return {
    kind: "pg",

    // ---------- графы ----------
    async listGraphs({ memberId } = {}) {
      const { rows } = await pool.query(
        `SELECT g.id, g.content->'meta' AS meta, ${memberId ? `a.role,
                (a.role <> 'owner' OR EXISTS (
                  SELECT 1 FROM app.graph_access m JOIN app.users u ON u.id = m.user_id
                  WHERE m.graph_id = g.id AND m.role IN ('editor', 'viewer') AND u.disabled_at IS NULL
                )) AS shared` : "NULL AS role"},
                CASE WHEN jsonb_typeof(content->'state'->'leaf_nodes') = 'array'
                     THEN jsonb_array_length(content->'state'->'leaf_nodes') ELSE 0 END AS leaf_count
           FROM app.graphs g ${memberId ? "JOIN app.graph_access a ON a.graph_id = g.id AND a.user_id = $2" : ""}
           WHERE g.workspace_id = $1 AND g.deleted_at IS NULL ORDER BY g.id`,
        memberId ? [workspaceId, memberId] : [workspaceId],
      );
      return rows.map((r) => ({ ...metaOf(r.id, { meta: r.meta ?? {} }, r.leaf_count), ...(r.role ? { pilotRole: r.role, shared: r.shared } : {}) }));
    },

    async getGraph(id) {
      const { rows } = await pool.query(
        "SELECT content, version FROM app.graphs WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL",
        [id, workspaceId],
      );
      if (!rows.length) return null;
      return { id, content: rows[0].content, version: Number(rows[0].version) };
    },

    async graphExists(id) {
      const { rowCount } = await pool.query("SELECT 1 FROM app.graphs WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL", [id, workspaceId]);
      return rowCount > 0;
    },

    async createGraph(id, content, { actor = null } = {}) {
      const next = { ...content, meta: { ...(content.meta ?? {}), version: 1 } };
      await tx(async (client) => {
        await client.query(
          `INSERT INTO app.graphs (id, name, content, node_count, version, created_by, updated_by, workspace_id)
           VALUES ($1, $2, $3::jsonb, $4, 1, $5, $5, $6)`,
          [id, String(next.meta.name ?? id), json(next), nodeCount(next), actor, workspaceId],
        );
        if (workspaceId === PILOT_WORKSPACE) await client.query(
          "INSERT INTO app.graph_access (graph_id, user_id, role) VALUES ($1, $2, 'owner')", [id, actor],
        );
      }, id);
      scheduleReindex(id);
      return { id, content: next, version: 1 };
    },

    async updateGraph(id, update, opts = {}) {
      const saved = await saveGraph(id, update, opts);
      // Имя и описание (bump: false) узлы не меняют — указатель тот же.
      if (saved && !saved.error && opts.bump !== false) scheduleReindex(id);
      return saved;
    },

    applyLiveOperation(id, live, actor) {
      return saveGraph(id, null, { actor, live });
    },

    /** Когда пересчитаны указатели узлов всех сохранений до этой минуты (тесты). */
    whenIndexed() {
      return indexing;
    },

    async deleteGraph(id) {
      const deleted = await tx(async (c) => {
        const { rowCount } = await c.query(
          "UPDATE app.graphs SET deleted_at = now() WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL",
          [id, workspaceId],
        );
        return rowCount > 0;
      }, id);
      if (deleted) scheduleReindex(id);
      return deleted;
    },

    // ---------- закладки: свежие первыми ----------
    async listBookmarks(id) {
      const { rows } = await pool.query(
        "SELECT * FROM app.graph_bookmarks WHERE graph_id = $1 ORDER BY created_at DESC, node_id",
        [id],
      );
      return rows.map(bookmarkRow);
    },

    async upsertBookmark(id, nodeId, { label, kind, note }, { actor = null } = {}) {
      return tx(async (c) => {
        const { rows } = await c.query(
          "SELECT * FROM app.graph_bookmarks WHERE graph_id = $1 AND node_id = $2 FOR UPDATE",
          [id, nodeId],
        );
        if (rows.length) {
          // Пришедшие поля меняем, остальные (и created_at) оставляем.
          const r = await c.query(
            `UPDATE app.graph_bookmarks SET label = COALESCE($3, label), kind = COALESCE($4, kind),
                    note = COALESCE($5, note), updated_by = $6, updated_at = now()
              WHERE graph_id = $1 AND node_id = $2 RETURNING *`,
            [id, nodeId, label ?? null, kind ?? null, note ?? null, actor],
          );
          return { item: bookmarkRow(r.rows[0]), created: false };
        }
        const r = await c.query(
          `INSERT INTO app.graph_bookmarks (graph_id, node_id, label, kind, note, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
          [id, nodeId, label ?? "", kind ?? "product", note ?? "", actor],
        );
        return { item: bookmarkRow(r.rows[0]), created: true };
      }, id);
    },

    async deleteBookmark(id, nodeId) {
      return tx(async (c) => {
        const { rowCount } = await c.query(
          "DELETE FROM app.graph_bookmarks WHERE graph_id = $1 AND node_id = $2",
          [id, nodeId],
        );
        return rowCount > 0;
      }, id);
    },

    // ---------- история ----------
    listHistory: (id, limit = HISTORY_LIMIT) => historyList(pool, id, Math.min(limit, HISTORY_LIMIT)),

    async appendHistory(id, entries, { actor = null } = {}) {
      return tx(async (c) => {
        // По одной, в порядке событий: seq растёт — свежие с большим seq.
        for (const e of entries) {
          const at = Number.isNaN(Date.parse(e.at)) ? new Date() : new Date(e.at);
          await c.query(
            "INSERT INTO app.graph_history (graph_id, entry, user_id, at) VALUES ($1, $2::jsonb, $3, $4)",
            [id, json(e), actor, at],
          );
        }
        await trimHistory(c, id);
        return historyList(c, id, HISTORY_LIMIT);
      }, id);
    },

    async clearHistory(id) {
      await tx((c) => c.query("DELETE FROM app.graph_history WHERE graph_id = $1", [id]), id);
    },

    // ---------- расчёты баланса узлов ----------
    async getBalances(id) {
      const { rows } = await pool.query("SELECT node_id, calcs FROM app.graph_balances WHERE graph_id = $1", [id]);
      return Object.fromEntries(rows.map((r) => [r.node_id, Array.isArray(r.calcs) ? r.calcs : []]));
    },

    async putBalance(id, nodeId, calcs) {
      await tx(
        (c) =>
          c.query(
            `INSERT INTO app.graph_balances (graph_id, node_id, calcs) VALUES ($1, $2, $3::jsonb)
             ON CONFLICT (graph_id, node_id) DO UPDATE SET calcs = EXCLUDED.calcs, updated_at = now()`,
            [id, nodeId, json(calcs)],
          ),
        id,
      );
    },

    async clearBalances(id) {
      await tx((c) => c.query("DELETE FROM app.graph_balances WHERE graph_id = $1", [id]), id);
    },

    // ---------- идентификаторы продуктов узлов ----------
    async getProductIds(id) {
      const { rows } = await pool.query("SELECT node_id, data FROM app.graph_product_ids WHERE graph_id = $1", [id]);
      return Object.fromEntries(rows.map((r) => [r.node_id, r.data]));
    },

    async putProductIds(id, changes) {
      await tx(async (c) => {
        for (const [nodeId, entry] of changes) {
          if (entry === null) {
            await c.query("DELETE FROM app.graph_product_ids WHERE graph_id = $1 AND node_id = $2", [id, nodeId]);
          } else {
            await c.query(
              `INSERT INTO app.graph_product_ids (graph_id, node_id, data) VALUES ($1, $2, $3::jsonb)
               ON CONFLICT (graph_id, node_id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
              [id, nodeId, json(entry)],
            );
          }
        }
      }, id);
    },

    async clearProductIds(id) {
      await tx((c) => c.query("DELETE FROM app.graph_product_ids WHERE graph_id = $1", [id]), id);
    },

    // ---------- снимки «Поделиться» ----------
    async shareExists(token) {
      const { rowCount } = await pool.query("SELECT 1 FROM app.shares WHERE id = $1", [token]);
      return rowCount > 0;
    },
    async getShare(token) {
      const { rows } = await pool.query("SELECT graph FROM app.shares WHERE id = $1", [token]);
      return rows.length ? rows[0].graph : null;
    },
    async createShare(token, data, { actor = null } = {}) {
      const { rowCount } = await pool.query(
        "INSERT INTO app.shares (id, graph, created_by) VALUES ($1, $2::jsonb, $3) ON CONFLICT DO NOTHING",
        [token, json(data), actor],
      );
      return rowCount > 0;
    },

    // ---------- настройки ----------
    async getSetting(key) {
      const { rows } = await pool.query("SELECT value FROM app.settings WHERE key = $1", [key]);
      return rows.length ? rows[0].value : null;
    },
    async putSetting(key, value) {
      await pool.query(
        `INSERT INTO app.settings (key, value) VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [key, json(value)],
      );
    },
  };
}

module.exports = { createPgStore, versionOf };
