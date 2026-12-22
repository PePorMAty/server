const { isDeepStrictEqual } = require("node:util");
const JSON_LIMIT = 1024 * 1024;
const MAX_ITEMS = 300;
const visualFields = ["presentations", "presentationColor", "labelsByPresentation"];
const validId = (id) => typeof id === "string" && id.length > 0 && id.length <= 512;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const position = (value) => object(value) && [value.x, value.y].every((n) => Number.isFinite(n) && Math.abs(n) <= 1_000_000);
const arrayOf = (items, validate) => Array.isArray(items) && items.length <= MAX_ITEMS && items.every(validate);
const unique = (items) => new Set(items).size === items.length;
const draftAlt = (id) => /^step::.+::(?:alt|alt-edge)::\d+$/.test(id);
const displayData = (data) => object(data) && Object.keys(data).every((key) => visualFields.includes(key));
const validNode = (node) => object(node) && validId(node.id) && ["product", "transformation"].includes(node.type) &&
  position(node.position) && object(node.data) && typeof node.data.label === "string" && node.data.label.length <= 1000;
const validEdge = (edge) => object(edge) && [edge.id, edge.source, edge.target].every(validId) && edge.source !== edge.target &&
  (edge.data === undefined || object(edge.data));

function readGeneratedPatch(raw, header) {
  const { baseVersion, anchorId, addedNodes, addedEdges, removedNodes, removedEdges, updatedNodes } = raw;
  if (raw.stepTaskId !== undefined && (typeof raw.stepTaskId !== "string" ||
      !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(raw.stepTaskId))) return null;
  if (raw.relatedNodeIds !== undefined && !arrayOf(raw.relatedNodeIds, validId)) return null;
  if (!Number.isSafeInteger(baseVersion) || baseVersion < 1 || !validId(anchorId) ||
      !arrayOf(addedNodes, validNode) || !arrayOf(addedEdges, validEdge) ||
      !arrayOf(removedNodes, validId) || !arrayOf(removedEdges, validId) ||
      !arrayOf(updatedNodes, (node) => object(node) && validId(node.id) &&
        (node.position === undefined || position(node.position)) &&
        (node.data === undefined || displayData(node.data))) ||
      (!addedNodes.length && !addedEdges.length) || !unique(addedNodes.map(({ id }) => id)) ||
      !unique(addedEdges.map(({ id }) => id)) || !unique(updatedNodes.map(({ id }) => id)) ||
      Buffer.byteLength(JSON.stringify(raw)) > JSON_LIMIT) return null;

  return {
    ...(raw.stepTaskId && { stepTaskId: raw.stepTaskId }),
    ...(raw.relatedNodeIds && { relatedNodeIds: [...new Set(raw.relatedNodeIds)] }),
    ...header, baseVersion, anchorId, removedNodes: [...new Set(removedNodes)], removedEdges: [...new Set(removedEdges)],
    updatedNodes: updatedNodes.map(({ id, position, data }) => ({ id, position, data })),
    addedNodes: addedNodes.map(({ id, type, position, data }) => ({
      id, type, position: { x: position.x, y: position.y }, data, sourcePosition: "bottom", targetPosition: "top",
    })),
    addedEdges: addedEdges.map(({ id, source, target, type, data, sourceHandle, targetHandle }) => ({
      id, source, target, type: type === "loop" ? "loop" : "straight", data,
      sourceHandle: sourceHandle === "top-source" ? sourceHandle : "bottom",
      targetHandle: targetHandle === "bottom-target" ? targetHandle : "top",
    })),
  };
}

// Compare server snapshots under the graph row lock. Include implicit edge
// removals and both ends of a connection, even if the client omitted them.
function unchangedBranch(before, current, request) {
  if (!before || !request.relatedNodeIds) return false;
  const touched = new Set([request.anchorId, ...request.relatedNodeIds, ...request.removedNodes,
    ...request.updatedNodes.map(node => node.id)]);
  const added = new Set(request.addedNodes.map(node => node.id));
  const removed = new Set(request.removedEdges);
  for (const { source, target } of request.addedEdges) {
    if (!added.has(source)) touched.add(source);
    if (!added.has(target)) touched.add(target);
  }
  for (const edge of before.edges) {
    if (removed.has(edge.id)) {
      touched.add(edge.source);
      touched.add(edge.target);
    }
  }
  const oldNodes = new Map(before.nodes.map(node => [node.id, node]));
  const newNodes = new Map(current.nodes.map(node => [node.id, node]));
  for (const id of touched) {
    if (!oldNodes.has(id) || !isDeepStrictEqual(oldNodes.get(id), newNodes.get(id))) return false;
  }
  const incident = graph => new Map(graph.edges
    .filter(edge => touched.has(edge.source) || touched.has(edge.target) || removed.has(edge.id))
    .map(edge => [edge.id, edge]));
  return isDeepStrictEqual(incident(before), incident(current));
}

function applyGeneratedPatch(graph, request) {
  const { nodes, edges } = graph;
  const { anchorId, addedNodes, addedEdges, updatedNodes, removedNodes, removedEdges } = request;
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const edgeById = new Map(edges.map((edge) => [edge.id, edge]));
  const removeNode = new Set(removedNodes);
  const removeEdge = new Set(removedEdges);

  if (request.relatedNodeIds?.some(id => !nodeById.has(id))) return { error: "stale_generation" };
  if (nodeById.get(anchorId)?.type !== "product" || removeNode.has(anchorId) ||
      addedNodes.some(({ id }) => nodeById.has(id)) || addedEdges.some(({ id }) => edgeById.has(id))) return null;
  for (const id of removeNode) {
    const node = nodeById.get(id);
    if (node ? node.type !== "transformation" || (!id.startsWith("tr-stub::") && node.data?.chainVariant !== "alt") : !draftAlt(id)) return null;
  }
  if (removedEdges.some((id) => !edgeById.has(id) && !draftAlt(id))) return null;
  if (updatedNodes.some(({ id, data }) => removeNode.has(id) || (!nodeById.has(id) && (data || !draftAlt(id))))) return null;

  const updates = new Map(updatedNodes.map((update) => [update.id, update]));
  const remaining = nodes.filter(({ id }) => !removeNode.has(id)).map((node) => {
    const update = updates.get(node.id);
    if (!update) return node;
    return {
      ...node, ...(update.position && { position: update.position }),
      ...(update.data && { data: { ...node.data, ...update.data } }),
    };
  });
  const nextNodes = [...remaining, ...addedNodes];
  const ids = new Set(nextNodes.map(({ id }) => id));
  if (addedEdges.some(({ source, target }) => !ids.has(source) || !ids.has(target))) return null;
  const retained = edges.filter(({ id, source, target }) => !removeEdge.has(id) && !removeNode.has(source) && !removeNode.has(target));
  return {
    graph: { ...graph, nodes: nextNodes, edges: [...retained, ...addedEdges] },
    change: { kind: "apply_generation", addedNodes, addedEdges, updatedNodes, removedNodes, removedEdges },
  };
}

function readStepAlternatives(raw, header) {
  const { anchorId, direction, baseVersion, alternatives } = raw;
  if (!validId(anchorId) || !["up", "down"].includes(direction) ||
      !Number.isSafeInteger(baseVersion) || baseVersion < 1 ||
      !arrayOf(alternatives, (entry) => object(entry) && Number.isInteger(entry.index) &&
        entry.index >= 0 && entry.index < MAX_ITEMS && position(entry.position) &&
        typeof entry.label === "string" && entry.label.length <= 1000 &&
        typeof entry.description === "string" && entry.description.length <= 20_000) ||
      !unique(alternatives.map(({ index }) => index)) || Buffer.byteLength(JSON.stringify(raw)) > JSON_LIMIT) return null;
  return { ...header, anchorId, direction, baseVersion, alternatives: alternatives.map(
    ({ index, label, description, position: { x, y } }) => ({ index, label, description, position: { x, y } }),
  ) };
}

function applyStepAlternatives(graph, { anchorId, direction, alternatives }) {
  const { nodes, edges } = graph;
  if (!nodes.some(({ id, type }) => id === anchorId && type === "product")) return null;
  const prefix = `step::${anchorId}::${direction}::`;
  const removedNodes = nodes.filter(({ id, data }) => id.startsWith(prefix + "alt::") &&
    data?.chainVariant === "alt" && data.chainRootNodeId === anchorId && data.stepAltDirection === direction).map(({ id }) => id);
  const removed = new Set(removedNodes);
  const removedEdges = edges.filter(({ source, target }) => removed.has(source) || removed.has(target)).map(({ id }) => id);
  // Replacing an alternative must not discard manually attached branches.
  if (edges.some(edge => (removed.has(edge.source) || removed.has(edge.target)) &&
      !(edge.source === anchorId && edge.target.startsWith(prefix + "alt::") &&
        edge.id === prefix + "alt-edge::" + edge.target.slice((prefix + "alt::").length)))) {
    return { error: "alternative_linked" };
  }
  const removedEdgeIds = new Set(removedEdges);
  const addedNodes = alternatives.map(({ index, label, description, position }) => ({
    id: `${prefix}alt::${index}`, type: "transformation", position,
    data: { label, description, chainVariant: "alt", chainRootNodeId: anchorId, stepAltDirection: direction },
  }));
  const down = direction === "down";
  const addedEdges = alternatives.map(({ index }) => ({
    id: `${prefix}alt-edge::${index}`, source: anchorId, target: `${prefix}alt::${index}`, type: "straight", className: "edge--alt",
    sourceHandle: down ? "bottom" : "top-source", targetHandle: down ? "top" : "bottom-target",
    data: { tFlow: down ? "in" : "out" },
  }));
  const occupiedNodes = new Set(nodes.filter(({ id }) => !removed.has(id)).map(({ id }) => id));
  const occupiedEdges = new Set(edges.filter(({ id }) => !removedEdgeIds.has(id)).map(({ id }) => id));
  if (addedNodes.some(({ id }) => occupiedNodes.has(id)) || addedEdges.some(({ id }) => occupiedEdges.has(id))) return null;
  return {
    graph: { ...graph, nodes: [...nodes.filter(({ id }) => !removed.has(id)), ...addedNodes],
      edges: [...edges.filter(({ id }) => !removedEdgeIds.has(id)), ...addedEdges] },
    change: { kind: "apply_generation", addedNodes, addedEdges, removedNodes, removedEdges, updatedNodes: [] },
  };
}

module.exports = { unchangedBranch, readGeneratedPatch, applyGeneratedPatch, readStepAlternatives, applyStepAlternatives };
