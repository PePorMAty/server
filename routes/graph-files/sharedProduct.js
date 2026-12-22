const { foldLookalikes } = require("../industry/utils/normalize");

// Keep this key identical to the client sourcesPoolKey (including punctuation).
const productKey = name => foldLookalikes(String(name ?? "").normalize("NFC")
  .replace(/[-‐‑‒–—―−\u00ad]/g, " ").replace(/[’ʼʹ´\x60]/g, "'")
  .replace(/[\u200b-\u200d\ufeff]/g, "").trim().toLowerCase().replace(/ё/g, "е")).replace(/\s+/g, " ");

function validCode(value) {
  return value === null || (typeof value?.code === "string" && !!value.code.trim() && value.code.length <= 64 &&
    [value.name, value.path].every(s => s == null || typeof s === "string" && s.length <= 3000) &&
    Object.keys(value).every(k => ["name", "path", "code"].includes(k)));
}
function source(item) {
  if (typeof item?.url !== "string" || !/^https?:\/\//i.test(item.url) || !URL.canParse(item.url)) return null;
  const result = { url: item.url };
  for (const key of ["title", "access_hint", "technology_description"]) {
    if (item[key] != null && typeof item[key] !== "string") return null;
    result[key] = item[key] ?? "";
  }
  for (const key of ["inputs_outputs_hint", "evidence_snippets"]) {
    const list = item[key] ?? [];
    if (!Array.isArray(list) || !list.every(s => typeof s === "string")) return null;
    result[key] = list;
  }
  const check = item.server_check;
  if (["ok", "unchecked"].includes(check?.status)) result.server_check = { status: check.status, reason: String(check.reason ?? "") };
  return result;
}
function readProduct(raw, header) {
  const { nodeId, codeKind, expected, value, direction, productName, sources } = raw;
  if (typeof nodeId !== "string" || !nodeId || nodeId.length > 512) return null;
  if (header.kind === "set_code") {
    if (!["okpd2", "tnved"].includes(codeKind) || !validCode(value) || !validCode(expected)) return null;
    return { ...header, nodeId, codeKind, expected, value };
  }
  if (!["up", "down"].includes(direction) || typeof productName !== "string" || !productKey(productName) ||
      !Array.isArray(sources) || !sources.length || sources.length > 100 || Buffer.byteLength(JSON.stringify(raw)) > 1024*1024) return null;
  const clean = sources.map(source);
  return clean.every(Boolean) ? { ...header, nodeId, direction, productName, sources: clean } : null;
}

function applyProduct(graph, request, state) {
  const { nodeId, codeKind, expected, value, direction, productName, kind } = request;
  const node = graph.nodes.find(n => n.id === nodeId && n.type === "product");
  if (!node) return { error: "node_missing" };
  if (kind === "set_code") {
    const codeOverrides = { ...node.data.codeOverrides };
    const previous = codeOverrides[codeKind];
    if (["code", "name", "path"].some(k => (previous?.[k] ?? null) !== (expected?.[k] ?? null))) return { error: "code_conflict" };
    if (value) codeOverrides[codeKind] = value;
    else delete codeOverrides[codeKind];
    const fields = { codeOverrides };
    const nodes = graph.nodes.map(n => n === node ? { ...n, data: { ...n.data, ...fields } } : n);
    return { graph: { ...graph, nodes }, change: { kind: "fill_card", nodeId, fields } };
  }
  if (productKey(node.data.label) !== productKey(productName)) return null;
  const key = productKey(productName) + "::" + direction;
  const pool = { ...state?.sources?.pool };
  const seqCounter = { up: 0, down: 0, ...state?.sources?.seqCounter };
  const prev = pool[key];
  const owned = prev?.seq != null && productKey(prev.originProduct) === productKey(productName);
  const seen = new Set();
  const sources = [...request.sources, ...(prev?.sources ?? []).filter(s => owned || s.isManual || !prev.originProduct ||
    productKey(prev.originProduct) === productKey(productName))].filter(s => {
    const url = s.url.trim().replace(/\/$/, "");
    if (seen.has(url)) return false;
    seen.add(url);
    return true;
  });
  const seq = owned ? prev.seq : ++seqCounter[direction];
  pool[key] = { product: productName, originProduct: productName, sources, seq, lastFetchedAt: new Date().toISOString() };
  return { graph, sources: { ...state?.sources, pool, seqCounter }, change: { kind, nodeId, key, direction, entry: pool[key] } };
}
module.exports = { readProduct, applyProduct };
