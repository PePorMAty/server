function describeLiveHistory(graph, node, change) {
  const label = (id) => graph.nodes.find((item) => item.id === id)?.data?.label || "Узел";
  const labels = (ids) => ids.slice(0, 3).map((id) => `«${label(id)}»`).join(", ");
  if (node) return {
    kind: "add",
    title: node.type === "transformation" ? "Добавлено преобразование" : "Добавлен продукт",
    details: `«${node.data.label}»`,
    nodeIds: [node.id],
  };
  switch (change.kind) {
    case "remove_nodes": {
      const requested = new Set(change.ids);
      const removed = graph.nodes.filter(({ id }) => requested.has(id)).map(({ id }) => id);
      return removed.length ? {
        kind: "remove", title: removed.length === 1 ? "Узел удалён" : `Удалено узлов: ${removed.length}`,
        details: labels(removed),
      } : null;
    }
    case "move_nodes": {
      const moved = new Set(change.moves.map(({ id }) => id));
      const nodeIds = graph.nodes.filter(({ id }) => moved.has(id)).map(({ id }) => id);
      return {
        kind: "edit", title: nodeIds.length === 1 ? "Узел перемещён" : `Перемещено узлов: ${nodeIds.length}`,
        details: labels(nodeIds), nodeIds,
      };
    }
    case "edit_card": {
      const { nodeId, fields } = change;
      const renamed = typeof fields.label === "string" && fields.label !== label(nodeId);
      return {
        kind: "edit", title: renamed ? "Узел переименован" : "Карточка изменена",
        details: renamed ? `«${label(nodeId)}» → «${fields.label}»` : labels([nodeId]), nodeIds: [nodeId],
      };
    }
    case "share_sources":
      return { kind: "edit", title: "Найдены источники", details: labels([change.nodeId]), nodeIds: [change.nodeId] };
    case "fill_card":
      return { kind: "edit", title: change.fields?.codeOverrides ? "Изменены коды продукта" : "Карточка заполнена", details: labels([change.nodeId]), nodeIds: [change.nodeId] };
    case "connect": {
      const nodeIds = [...new Set(change.addedEdges.flatMap(({ source, target }) => [source, target]))];
      return { kind: "link", title: change.removedEdges.length ? "Связь изменена" : "Связь добавлена", nodeIds };
    }
    case "remove_edge": {
      const edge = graph.edges.find(({ id }) => id === change.edgeId);
      return edge ? { kind: "link", title: "Связь удалена", details: labels([edge.source, edge.target]) } : null;
    }
    case "apply_generation": {
      const nodeIds = change.addedNodes.map(({ id }) => id);
      return { kind: "step", title: "Результат построения добавлен", ...(nodeIds.length && { nodeIds }) };
    }
    default:
      return null;
  }
}

module.exports = { describeLiveHistory };
