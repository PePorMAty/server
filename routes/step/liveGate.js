// One running call per stage and branch in this Node process.
module.exports = function liveGate(auth) {
  const active = new Set();
  return (req, res, next) => {
    const { liveGraphId, liveNodeId, direction } = req.body ?? {};
    if (liveGraphId === undefined) return next();
    if (typeof liveGraphId !== "string" || typeof liveNodeId !== "string" || !liveNodeId ||
        liveNodeId.length > 512 || !["up", "down"].includes(direction)) return res.sendStatus(400);
    return auth.guardLibrary(req, res, async () => {
      req.params.id = liveGraphId;
      await auth.guardGraph(req, res, () => {
        if (!req.liveSync) return res.sendStatus(403);
        const key = JSON.stringify([liveGraphId, liveNodeId, direction, req.path]);
        if (active.has(key)) return res.status(409).json({ error: "Участник уже выполняет этот этап для того же продукта и направления. Дождитесь результата." });
        active.add(key);
        const release = () => { res.off("finish", release); res.off("close", release); active.delete(key); };
        res.once("finish", release);
        res.once("close", release);
        next();
      });
    });
  };
};
