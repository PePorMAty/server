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
