const { readGeneratedPatch, applyGeneratedPatch, readStepAlternatives, applyStepAlternatives } = require("./generatedPatch");

const { readProduct, applyProduct } = require("./sharedProduct");
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const CARD_FIELDS = ["label", "description", "aggregatedDescription", "industry", "mainPurpose"];
const MAX_NODES = 2000;
const validId = (id) => typeof id === "string" && id.length > 0 && id.length <= 512;
const validPosition = (position) => [position?.x, position?.y].every((n) => Number.isFinite(n) && Math.abs(n) <= 1_000_000);
const positionOf = ({ x, y }) => ({ x, y });

function readNewNode(raw) {
  const { id, type, position, label } = raw ?? {};
  if (typeof id !== "string" || !UUID.test(id) || !["product", "transformation"].includes(type)) return null;
  if (!validPosition(position)) return null;
  if (label !== undefined && (typeof label !== "string" || label.length > 200)) return null;
  return {
    id: id.toLowerCase(), type, position: positionOf(position), sourcePosition: "bottom", targetPosition: "top",
    data: {
      label: label?.trim() || (type === "product" ? "Новый продукт" : "Новое преобразование"),
      description: "", ...(type === "product" ? { isUserAdded: true } : {}),
    },
  };
}

function readChange(raw) {
  const { id, kind } = raw ?? {};
  if (typeof id !== "string" || !UUID.test(id)) return null;
  const header = { id: id.toLowerCase(), kind };
  if (raw.baseVersion !== undefined && (kind === "fill_card" || kind === "remove_nodes" || kind === "remove_edge" || kind === "connect")) {
    if (!Number.isSafeInteger(raw.baseVersion) || raw.baseVersion < 1) return null;
    header.baseVersion = raw.baseVersion;
  }
  switch (kind) {
    case "set_code":
    case "share_sources": return readProduct(raw, header);
    case "apply_generation":
      return readGeneratedPatch(raw, header);
    case "replace_step_alternatives":
      return readStepAlternatives(raw, header);
    case "remove_nodes": {
      const { ids } = raw;
      if (!Array.isArray(ids) || !ids.length || ids.length > MAX_NODES || !ids.every(validId)) return null;
      return { ...header, ids: [...new Set(ids)] };
    }
    case "move_nodes": {
      const { moves, baseVersion } = raw;
      if (!Array.isArray(moves) || !moves.length || moves.length > MAX_NODES ||
          !moves.every((move) => validId(move?.id) && validPosition(move.position) &&
            (move.expectedPosition === undefined || validPosition(move.expectedPosition))) ||
          (baseVersion !== undefined && (!Number.isSafeInteger(baseVersion) || baseVersion < 1)) ||
          new Set(moves.map((move) => move.id)).size !== moves.length) return null;
      return { ...header, moves: moves.map(({ id, position, expectedPosition }) => ({
        id, position: positionOf(position),
        ...(expectedPosition && { expectedPosition: positionOf(expectedPosition) }),
      })), baseVersion };
    }
    case "edit_card": {
      const { nodeId, fields, expectedFields } = raw;
      if (!validId(nodeId) || !fields || typeof fields !== "object" || Array.isArray(fields)) return null;
      const keys = Object.keys(fields);
      const validField = (key, value) => CARD_FIELDS.includes(key) && typeof value === "string" &&
        value.length <= (key === "label" ? 1000 : 100_000);
      if (!keys.length || !keys.every((key) => validField(key, fields[key]))) return null;
      if (expectedFields !== undefined && (!expectedFields || typeof expectedFields !== "object" ||
          Array.isArray(expectedFields) || Object.keys(expectedFields).length !== keys.length ||
          !keys.every((key) => Object.hasOwn(expectedFields, key) && validField(key, expectedFields[key])))) return null;
      return { ...header, nodeId, fields, ...(expectedFields !== undefined && { expectedFields }) };
    }
    case "fill_card": {
      const { nodeId, expectedLabel, card, cardKind, label } = raw;
      if (!validId(nodeId) || typeof expectedLabel !== "string" || expectedLabel.length > 1000 ||
          !card || typeof card !== "object" || Array.isArray(card) ||
          (cardKind !== undefined && (typeof cardKind !== "string" || cardKind.length > 80)) ||
          (label !== undefined && (typeof label !== "string" || !label.trim() || label.length > 160))) return null;
      const fields = Object.entries(card);
      if (!fields.length || fields.length > 50 || !fields.every(([key, value]) => key.length > 0 && key.length <= 120 &&
          !["__proto__", "constructor", "prototype"].includes(key) && typeof value === "string" && value.length <= 12_000) ||
          JSON.stringify(card).length > 96_000) return null;
      return { ...header, nodeId, expectedLabel, card, cardKind, label };
    }
    case "remove_edge":
      return validId(raw.edgeId) ? { ...header, edgeId: raw.edgeId } : null;
    case "connect": {
      const { source, target, sourceHandle, targetHandle, viaTransformation, replaceEdgeId, newNode } = raw;
      if (!validId(source) || !validId(target) || source === target ||
          (sourceHandle != null && !["bottom", "top-source"].includes(sourceHandle)) ||
          (targetHandle != null && !["top", "bottom-target"].includes(targetHandle)) ||
          (viaTransformation !== undefined && typeof viaTransformation !== "boolean") ||
          (replaceEdgeId !== undefined && (!validId(replaceEdgeId) || viaTransformation || newNode !== undefined))) return null;
      const node = newNode === undefined ? null : readNewNode(newNode);
      if (newNode !== undefined && (!node || (node.id !== source && node.id !== target))) return null;
      return { ...header, source, target, sourceHandle: sourceHandle ?? "bottom", targetHandle: targetHandle ?? "top",
        viaTransformation: viaTransformation === true, replaceEdgeId: replaceEdgeId ?? null, newNode: node };
    }
    default:
      return null;
  }
}

function renamedData(data, fields) {
  const next = { ...data, ...fields };
  if (fields.label !== undefined && fields.label !== data?.label) {
    if (next.productIdSource === "dictionary") {
      delete next.productId;
      delete next.productIdSource;
      delete next.productIdVersion;
    } else if (!next.productId) {
      delete next.productIdVersion;
    }
  }
  return next;
}

const links = (edge, a, b) => (edge.source === a && edge.target === b) || (edge.source === b && edge.target === a);
const pathExists = (edges, from, to) => {
  const middle = new Set(edges.filter((edge) => edge.source === from).map((edge) => edge.target));
  return edges.some((edge) => middle.has(edge.source) && edge.target === to);
};

function connect(graph, change) {
  const { id, source, target, sourceHandle, targetHandle, viaTransformation, replaceEdgeId, newNode } = change;
  const { nodes, edges } = graph;
  const old = replaceEdgeId && edges.find((edge) => edge.id === replaceEdgeId);
  if (replaceEdgeId && !old) return { error: "edge_missing" };
  const remaining = old ? edges.filter((edge) => edge.id !== old.id) : edges;
  if (remaining.some((edge) => links(edge, source, target))) return { error: "edge_duplicate" };
  const addedNodes = newNode ? [newNode] : [];
  if (newNode && nodes.some((node) => node.id === newNode.id)) return null;
  const sourceNode = newNode?.id === source ? newNode : nodes.find((node) => node.id === source);
  const targetNode = newNode?.id === target ? newNode : nodes.find((node) => node.id === target);
  if (!sourceNode || !targetNode) return { error: "node_missing" };

  let addedEdges;
  if (viaTransformation) {
    if (sourceNode.type !== "product" || targetNode.type !== "product" ||
        pathExists(edges, source, target) || pathExists(edges, target, source)) return null;
    const stubId = `tr-stub::${id}`;
    const label = String(targetNode.data?.label ?? "").trim();
    const a = sourceNode.position ?? { x: 0, y: 0 };
    const b = targetNode.position ?? { x: 0, y: 0 };
    addedNodes.push({
      id: stubId, type: "transformation", position: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      sourcePosition: "bottom", targetPosition: "top",
      data: { label: label ? `Преобразование к новому продукту (${label})` : "Преобразование к новому продукту", description: "" },
    });
    addedEdges = [
      { id: `${stubId}::in`, source, target: stubId, data: { tFlow: "in" } },
      { id: `${stubId}::out`, source: stubId, target, data: { tFlow: "out" } },
    ].map((edge) => ({ ...edge, sourceHandle: "bottom", targetHandle: "top", type: "straight" }));
  } else {
    const product = [sourceNode, targetNode].find((node) => node.type === "product");
    const transformation = [sourceNode, targetNode].find((node) => node.type === "transformation");
    const data = { ...old?.data };
    if (product && transformation) {
      data.tFlow ??= (product.position?.y ?? 0) <= (transformation.position?.y ?? 0) ? "in" : "out";
    } else {
      delete data.tFlow;
    }
    addedEdges = [{
      ...old, id: old?.id ?? `edge-live::${id}`, source, target, sourceHandle, targetHandle, type: "straight", data,
    }];
  }
  const nodeIds = new Set(nodes.map(node => node.id));
  const edgeIds = new Set(remaining.map(edge => edge.id));
  if (addedNodes.some(node => nodeIds.has(node.id)) || addedEdges.some(edge => edgeIds.has(edge.id))) {
    return { error: "duplicate" };
  }
  const removedEdges = old ? [old.id] : [];
  return {
    graph: { ...graph, nodes: [...nodes, ...addedNodes], edges: [...remaining, ...addedEdges] },
    change: { kind: "connect", addedNodes, addedEdges, removedEdges },
  };
}

function applyChange(graph, change, state) {
  if (["set_code", "share_sources"].includes(change.kind)) return applyProduct(graph, change, state);
  const { nodes, edges } = graph;
  switch (change.kind) {
    case "apply_generation":
      return applyGeneratedPatch(graph, change);
    case "replace_step_alternatives":
      return applyStepAlternatives(graph, change);
    case "remove_nodes": {
      const ids = new Set(change.ids);
      const existing = new Set(nodes.map(node => node.id));
      if (change.ids.some(id => !existing.has(id))) return { error: "node_missing" };
      for (const { id, data } of nodes) {
        if (data?.chainVariant === "alt" && ids.has(data.chainRootNodeId)) ids.add(id);
      }
      return {
        graph: { ...graph, nodes: nodes.filter((node) => !ids.has(node.id)), edges: edges.filter((edge) => !ids.has(edge.source) && !ids.has(edge.target)) },
        change: { kind: change.kind, ids: [...ids] },
      };
    }
    case "move_nodes": {
      const moves = new Map(change.moves.map(({ id, position }) => [id, position]));
      // Validate the entire selection under the graph lock before moving any node.
      const current = new Map(nodes.map(node => [node.id, node]));
      for (const { id, expectedPosition } of change.moves) {
        const node = current.get(id);
        if (!node) return { error: "move_removed" };
        if (expectedPosition && (node.position?.x !== expectedPosition.x || node.position?.y !== expectedPosition.y)) {
          return { error: "move_conflict" };
        }
      }
      return {
        graph: { ...graph, nodes: nodes.map((node) => moves.has(node.id) ? { ...node, position: moves.get(node.id) } : node) },
        change: { kind: change.kind, moves: change.moves.map(({ id, position }) => ({ id, position })) },
      };
    }
    case "edit_card": {
      const node = nodes.find(({ id }) => id === change.nodeId);
      if (!node) return { error: "card_removed" };
      if (change.expectedFields) {
        const currentFields = Object.fromEntries(Object.keys(change.fields).map((field) => [field, String(node.data?.[field] ?? "")]));
        if (Object.entries(currentFields).some(([field, value]) => value !== change.expectedFields[field] && value !== change.fields[field])) {
          return { error: "card_conflict", currentFields };
        }
      }
      return {
        graph: { ...graph, nodes: nodes.map((node) => node.id === change.nodeId ? { ...node, data: renamedData(node.data, change.fields) } : node) },
        change: { kind: change.kind, nodeId: change.nodeId, fields: change.fields },
      };
    }
    case "fill_card": {
      const node = nodes.find(({ id }) => id === change.nodeId);
      if (!node || !["product", "transformation"].includes(node.type) ||
          String(node.data?.label ?? "") !== change.expectedLabel) return null;
      const fields = {
        productCard: change.card,
        productCardKind: change.cardKind ?? node.type,
        productCardStatus: "succeeded",
        productCardError: null,
        ...(node.type === "transformation" && change.label && { label: change.label }),
      };
      return {
        graph: { ...graph, nodes: nodes.map((item) => item.id === node.id ? { ...item, data: renamedData(item.data, fields) } : item) },
        change: { kind: change.kind, nodeId: node.id, fields },
      };
    }
    case "remove_edge":
      if (!edges.some(edge => edge.id === change.edgeId)) return { error: "edge_missing" };
      return { graph: { ...graph, edges: edges.filter((edge) => edge.id !== change.edgeId) }, change: { kind: change.kind, edgeId: change.edgeId } };
    case "connect":
      return connect(graph, change);
    default:
      return null;
  }
}

module.exports = { readNewNode, readChange, applyChange };
