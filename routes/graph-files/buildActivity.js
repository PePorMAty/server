const { transaction } = require("../auth/store");
const { PILOT_WORKSPACE } = require("../../db/graphScopes");

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const stages = ["sources", "aggregate", "building", "review", "applying", "done", "error", "clear"];

function readActivity(body) {
  const { taskId, nodeId, kind, stage, direction, relatedNodeIds = [] } = body ?? {};
  if (typeof taskId !== "string" || !uuid.test(taskId) || typeof nodeId !== "string" || !nodeId || nodeId.length > 512 ||
      !["step", "transformation"].includes(kind) || !stages.includes(stage) ||
      (direction !== undefined && !["up", "down"].includes(direction)) ||
      !Array.isArray(relatedNodeIds) || relatedNodeIds.length > 30 ||
      !relatedNodeIds.every((id) => typeof id === "string" && id.length > 0 && id.length <= 512)) return null;
  return { taskId, nodeId, kind, stage, direction, relatedNodeIds: [...new Set(relatedNodeIds)] };
}

async function writeActivity(pool, graphId, actor, { taskId, nodeId, kind, stage, direction, relatedNodeIds }) {
  return transaction(pool, async (db) => {
    if (stage === "clear") {
      await db.query("DELETE FROM app.graph_build_activity WHERE graph_id = $1 AND actor_id = $2 AND task_id = $3 AND draft_revision=0", [graphId, actor, taskId]);
      return true;
    }

    const expiresIn = stage === "done" || stage === "error" ? "20 seconds" : "15 minutes";
    const { rowCount } = await db.query(
      `INSERT INTO app.graph_build_activity (graph_id, actor_id, task_id, node_id, kind, stage, expires_at, direction, related_node_ids)
       SELECT g.id, a.user_id, $3, $4, $5, $6, now() + $7::interval, $9, $10
       FROM app.graphs g JOIN app.graph_access a ON a.graph_id = g.id AND a.user_id = $2
       WHERE g.id = $1 AND g.live_sync AND g.deleted_at IS NULL AND g.workspace_id = $8 AND a.role IN ('owner', 'editor')
       ON CONFLICT (graph_id, actor_id, task_id) DO UPDATE SET stage = EXCLUDED.stage, expires_at = EXCLUDED.expires_at,
         direction = EXCLUDED.direction, related_node_ids = EXCLUDED.related_node_ids WHERE graph_build_activity.draft_revision=0`,
      [graphId, actor, taskId, nodeId, kind, stage, expiresIn, PILOT_WORKSPACE, direction ?? null, relatedNodeIds],
    );
    if (!rowCount) return false;
    await db.query(
      `DELETE FROM app.graph_build_activity
       WHERE graph_id = $1 AND draft_revision=0 AND (expires_at <= now() OR (actor_id = $2 AND task_id IN (
         SELECT task_id FROM app.graph_build_activity WHERE graph_id = $1 AND actor_id = $2
         ORDER BY expires_at DESC, task_id DESC OFFSET 12
       )))`,
      [graphId, actor],
    );
    return true;
  });
}

module.exports = { readActivity, writeActivity };
