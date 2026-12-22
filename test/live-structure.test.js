const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { applyChange, readChange } = require("../routes/graph-files/liveChanges");

test("Замена альтернатив не удаляет вручную добавленную ветку", () => {
  const request = {
    kind: "replace_step_alternatives", id: randomUUID(), anchorId: "a", direction: "up", baseVersion: 1,
    alternatives: [{ index: 0, label: "Вариант", description: "", position: { x: 1, y: 1 } }],
  };
  const initial = { nodes: ["a", "b"].map(id => ({ id, type: "product" })), edges: [] };
  const { graph, change } = applyChange(initial, readChange(request));
  const clear = readChange({ ...request, id: randomUUID(), baseVersion: 2, alternatives: [] });
  assert.deepEqual(applyChange(graph, clear).graph, initial);
  const extra = { id: "manual", source: change.addedNodes[0].id, target: "b" };
  const linked = { ...graph, edges: [...graph.edges, extra] };
  assert.deepEqual(applyChange(linked, clear), { error: "alternative_linked" });
  assert.equal(linked.edges.length, 2);
  assert.deepEqual(applyChange(linked, { kind: "remove_nodes", ids: ["a"] }).graph,
    { nodes: [initial.nodes[1]], edges: [] });
});

test("Новая связь не может занять ID другой связи", () => {
  const id = randomUUID();
  const graph = { nodes: ["a", "b", "c"].map(id => ({ id, type: "product" })),
    edges: [{ id: "edge-live::" + id, source: "a", target: "b" }] };
  const request = { id, kind: "connect", source: "a", target: "c" };
  assert.equal(readChange({ ...request, baseVersion: -1 }), null);
  assert.deepEqual(applyChange(graph, readChange(request)), { error: "duplicate" });
});

test("Построение учитывает правки карточек, альтернатив, соседей и переподключение", () => {
  const { unchangedBranch } = require("../routes/graph-files/generatedPatch");
  const nodes = ["root", "neighbor", "alt", "unrelated"].map(id => ({ id, data: { label: id } }));
  const edges = [{ id: "original", source: "root", target: "neighbor" }];
  const graph = { nodes, edges };
  const request = { anchorId: "root", relatedNodeIds: ["alt"], removedNodes: [], updatedNodes: [],
    removedEdges: ["original"], addedNodes: [], addedEdges: [] };
  for (const id of ["root", "neighbor", "alt", "unrelated"]) {
    const current = { edges, nodes: nodes.map(node => node.id === id ? { ...node, data: { label: "Правка" } } : node) };
    assert.equal(unchangedBranch(graph, current, request), id === "unrelated");
  }
  assert.equal(unchangedBranch(graph, { nodes, edges: [{ ...edges[0], target: "alt" }] }, request), false);
  assert.equal(unchangedBranch(undefined, graph, request), false);
  assert.equal(unchangedBranch(graph, { nodes: nodes.slice(1), edges: [] }, request), false);
});

test("Общие коды изменяются независимо, устаревшая запись отклоняется", () => {
  const graph = { nodes: [{ id: "p", type: "product", data: {} }], edges: [] };
  const set = (codeKind, value, expected = null) => readChange({ kind: "set_code", id: randomUUID(), nodeId: "p", codeKind, expected, value });
  const a = { code: "20.14", name: "A" };
  const b = { code: "123", name: null };
  const first = applyChange(graph, set("okpd2", a));
  const second = applyChange(first.graph, set("tnved", b));
  assert.deepEqual(second.change.fields.codeOverrides, { okpd2: a, tnved: b });
  assert.equal(applyChange(second.graph, set("okpd2", b)).error, "code_conflict");
  assert.deepEqual(applyChange(second.graph, set("okpd2", null, a)).change.fields.codeOverrides, { tnved: b });
  assert.equal(set("__proto__", a), null);
});

test("Источники поиска сохраняются по продукту и направлению без дублей", () => {
  const graph = { nodes: [{ id: "p", type: "product", data: { label: "н-Бутан" } }], edges: [] };
  const search = url => readChange({ kind: "share_sources", id: randomUUID(), nodeId: "p", direction: "up", productName: "н-Бутан", sources: [{ url }] });
  const first = applyChange(graph, search("https://a.org"));
  const next = applyChange(graph, search("https://b.org"), first);
  const last = applyChange(graph, search("https://a.org"), next);
  assert.equal(last.change.entry.sources.length, 2);
  assert.deepEqual(last.sources.pool["н бутан::up"], last.change.entry);
  assert.deepEqual(last.sources.seqCounter, { up: 1, down: 0 });
  assert.equal(search("javascript:alert(1)"), null);
  assert.equal(applyChange(graph, { ...search("https://a.org"), productName: "Пропан" }), null);
});

test("Одновременный запуск того же этапа отклоняется до ответа, другой продукт доступен", () => {
  const { EventEmitter } = require("node:events");
  const gate = require("../routes/step/liveGate")({
    guardLibrary: (req, res, next) => next(),
    guardGraph: (req, res, next) => { req.liveSync = true; next(); },
  });
  const start = liveNodeId => {
    const res = Object.assign(new EventEmitter(), { status(n) { this.code = n; return this; }, json() {} });
    gate({ params: {}, path: "/build", body: { liveNodeId, liveGraphId: "g", direction: "up" } }, res, () => { res.code = 200; });
    return res;
  };
  const first = start("p");
  assert.equal(first.code, 200);
  assert.equal(start("p").code, 409);
  assert.equal(start("q").code, 200);
  first.emit("finish");
  assert.equal(start("p").code, 200);
});
