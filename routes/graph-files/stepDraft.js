const { transaction } = require("../auth/store");
const { PILOT_WORKSPACE } = require("../../db/graphScopes");
const uuid = value => typeof value === "string" && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const validText = s => typeof s === "string";
const product = p => p && validText(p.name) && !!p.name.trim() &&
  ["description", "industry", "mainPurpose", "existingNodeLabel", "productId"].every(k => p[k] == null || validText(p[k]));
const products = items => Array.isArray(items) && items.length <= 300 && items.every(product);
function readDraft(raw) {
  if (!raw || !Number.isSafeInteger(raw.version) || raw.version < 1 ||
      !validText(raw.label) || !validText(raw.branch) || !validText(raw.text) ||
      Buffer.byteLength(JSON.stringify(raw)) > 512 * 1024) return null;
  const { step, text, branch, version, label, insufficientProducts = [] } = raw;
  if (!Array.isArray(insufficientProducts) || !insufficientProducts.every(validText)) return null;
  if (step != null && (!product(step.transformation) || !validText(step.transformation.id) ||
      !products(step.inputProducts) || !products(step.outputProducts) ||
      (step.byproducts != null && !products(step.byproducts)) ||
      (step.transformation.notes != null && (!Array.isArray(step.transformation.notes) ||
        !step.transformation.notes.every(validText))))) return null;
  return { version, label, branch, text, step: step ?? null, insufficientProducts };
}

async function writeStep(pool, graphId, actor, task, raw) {
  const { taskId, nodeId, direction, stage, kind, relatedNodeIds } = task;
  if (kind !== "step" || !direction || relatedNodeIds.length) return false;
  const draft = stage === "review" ? readDraft(raw) : null;
  if (stage === "review" && !draft) return false;
  return transaction(pool, async db => {
    // Serialize branch acquisition with generation commits, even across processes.
    const graph = await db.query(`SELECT g.id FROM app.graphs g JOIN app.graph_access a ON a.graph_id=g.id
      WHERE g.id=$1 AND g.live_sync AND g.deleted_at IS NULL AND g.workspace_id=$4
      AND a.user_id=$2 AND a.role IN ('owner','editor')
      AND EXISTS (SELECT FROM jsonb_array_elements(g.content->'graph'->'nodes') n WHERE n->>'id'=$3 AND n->>'type'='product')
      FOR UPDATE OF g`, [graphId, actor, nodeId, PILOT_WORKSPACE]);
    if (!graph.rowCount) return false;
    await db.query("DELETE FROM app.graph_build_activity WHERE graph_id=$1 AND expires_at <= now()", [graphId]);
    const args = [graphId, actor, taskId, nodeId, direction];
    const starts = ["sources","aggregate","building"].includes(stage);
    if (starts) {
      // A revoked or disabled account must not block a branch.

      const other = await db.query(`SELECT 1 FROM app.graph_build_activity t
        JOIN app.graph_access a ON a.graph_id=t.graph_id AND a.user_id=t.actor_id
        JOIN app.users u ON u.id=t.actor_id AND u.disabled_at IS NULL
        WHERE t.graph_id=$1 AND (t.actor_id<>$2 OR t.task_id<>$3) AND t.node_id=$4 AND t.direction=$5
        AND t.draft_revision>0 AND t.stage NOT IN ('done','error') AND a.role IN ('owner','editor')`, args);
      if (other.rowCount) return false;
      const inserted = await db.query(`INSERT INTO app.graph_build_activity
        (graph_id,actor_id,task_id,node_id,direction,kind,stage,expires_at,draft_revision)
        VALUES ($1,$2,$3,$4,$5,'step',$6,now()+interval '15 minutes',1) ON CONFLICT DO NOTHING`, [...args,stage]);
      if (inserted.rowCount) return true;
    }
    const match = "graph_id=$1 AND actor_id=$2 AND task_id=$3 AND node_id=$4 AND direction=$5 AND draft_revision>0";
    if (stage === "clear") return !!(await db.query("DELETE FROM app.graph_build_activity WHERE "+match,args)).rowCount;
    if (stage === "done") return true; // committed in the graph transaction
    const allowed = starts || stage === "applying" ? ["review"] :
      stage === "review" ? ["sources", "aggregate", "building"] : ["sources", "aggregate", "building", "applying", "review"];
    const updated = await db.query(`UPDATE app.graph_build_activity SET stage=$6, draft_revision=draft_revision+1,
      draft=CASE WHEN $6='review' THEN $7::jsonb WHEN $6='error' THEN NULL ELSE draft END,
      expires_at=now()+CASE WHEN $6='error' THEN interval '20 seconds' ELSE interval '15 minutes' END
      WHERE ${match} AND stage=ANY($8::text[])`, [...args,stage,draft,allowed]);
    return !!updated.rowCount;
  });
}

function installDrafts(router, pool, refresh) {
  const path = "/:id/live-step/:task";
  router.get(path, async (req,res) => {
    const { id, task } = req.params;
    if (!req.liveSync || !uuid(task)) return res.sendStatus(404);
    const { rows } = await pool.query(`SELECT t.draft, t.draft_revision AS revision FROM app.graph_build_activity t
      JOIN app.graph_access a ON a.graph_id=t.graph_id AND a.user_id=t.actor_id
      JOIN app.graphs g ON g.id=t.graph_id
      JOIN app.users u ON u.id=t.actor_id AND u.disabled_at IS NULL
      WHERE t.graph_id=$1 AND t.task_id=$2 AND t.draft_revision>0 AND t.expires_at>now()
      AND a.role IN ('owner','editor') AND t.draft IS NOT NULL
      AND EXISTS (SELECT FROM jsonb_array_elements(g.content->'graph'->'nodes') n WHERE n->>'id'=t.node_id)`, [id,task]);
    if (!rows.length) return res.sendStatus(404);
    res.json(rows[0]);
  });
  router.post(path, async (req,res) => {
    const { id, task } = req.params;
    const { recipient, revision } = req.body ?? {};
    if (!req.liveSync || !uuid(task) || !uuid(recipient) || !Number.isSafeInteger(revision)) return res.sendStatus(400);
    const result = await pool.query(`UPDATE app.graph_build_activity t SET actor_id=$4,
      draft_revision=draft_revision+1, expires_at=now()+interval '15 minutes'
      WHERE graph_id=$1 AND task_id=$2 AND actor_id=$3 AND actor_id<>$4 AND draft_revision=$5 AND draft_revision>0
      AND stage='review' AND draft IS NOT NULL AND expires_at>now()
      AND EXISTS (SELECT FROM app.graphs g WHERE g.id=t.graph_id AND g.deleted_at IS NULL AND g.live_sync
        AND EXISTS (SELECT FROM jsonb_array_elements(g.content->'graph'->'nodes') n WHERE n->>'id'=t.node_id))
      AND EXISTS (SELECT FROM app.graph_access a JOIN app.users u ON u.id=a.user_id
        WHERE a.graph_id=t.graph_id AND a.user_id=$4 AND u.disabled_at IS NULL AND a.role IN ('owner','editor'))
      AND NOT EXISTS (SELECT FROM app.graph_build_activity b WHERE b.graph_id=t.graph_id AND b.task_id=t.task_id AND b.actor_id=$4)`,
    [id,task,req.actor,recipient,revision]);
    if (!result.rowCount) return res.status(409).json({ error: "Этап изменился или передача недоступна." });
    refresh(id);
    res.sendStatus(204);
  });
}
module.exports = { writeStep, installDrafts, readDraft };
