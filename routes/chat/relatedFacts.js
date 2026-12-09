const { LIMITS, findProducts } = require("./graphSlice");
const { sourceReferences } = require("./citations");
const { processEvidenceSources } = require("./processEvidence");
const sourcesDb = require("../../db/sourcesDb");

const STEPS_PER_PAGE = 4;
const EXCERPTS_PER_PAGE = 3;
const MAX_EXCERPTS = 12;
const MAX_ITS_LOOKUPS = 3;

const sameLabel = (a, b) => a.toLowerCase().replace(/ё/g, "е") === b.toLowerCase().replace(/ё/g, "е");

/** Для простых вопросов читаем первую страницу ещё до обращения к модели. */
function relatedQuestion(slice, products, message) {
  const text = message.toLowerCase().replace(/ё/g, "е");
  const down = /(?:что|какие продукты)\s+(?:еще\s+)?(?:делают|получают|производят|можно (?:сделать|получить))\s+из\s/u.test(text)
    || /(?:где|в каких процессах)\s+(?:еще\s+)?(?:используют|применяют)\s/u.test(text);
  const up = /(?:из чего|как|каким способом)\s+(?:еще\s+)?(?:делают|получают|производят)\s/u.test(text)
    || /как\s+его\s+(?:делают|получают|производят)/u.test(text);
  if (down === up) return null;
  const selected = slice.products.find((p) => p.id === slice.selectedId);
  const named = products.length === 1 ? products[0] : null;
  const ambiguous = products.length > 1 && selected && products.every((p) => sameLabel(p.label, selected.label));
  const implicit = !products.length && /(?:из него|из нее|его получают|его делают|его производят|этот продукт|этого продукта)/u.test(text);
  const product = named || ((ambiguous || implicit) && selected);
  return product ? { nodeId: product.id, direction: down ? "down" : "up" } : null;
}

async function loadIts(conn, label, direction) {
  const { chunksReady } = require("../knowledge/chunks");
  if (!(await chunksReady(conn))) return { status: "unavailable", excerpts: [] };
  const { searchSections } = require("../knowledge/search");
  const rows = await searchSections(conn, label, { product: label, direction, limit: MAX_EXCERPTS + 1 });
  const excerpts = rows.slice(0, MAX_EXCERPTS).flatMap((r) => {
    const excerpt = r.excerpt?.replace(/\*\*/g, "").replace(/\s+/g, " ").trim().slice(0, 600);
    const [source] = sourceReferences([{ title: `${r.docTitle} · ${r.title} (${r.pages})`, url: r.url }]);
    return excerpt && source ? [{ excerpt, source, pages: r.pages }] : [];
  });
  return { status: "searched", excerpts, limited: rows.length > MAX_EXCERPTS };
}

async function readIts(ctx, label, direction) {
  const unavailable = { status: "unavailable", excerpts: [] };
  if (!ctx.conn || sourcesDb.sourcesStoreKind() !== "pg") return unavailable;
  ctx.relatedIts ??= new Map();
  const key = JSON.stringify([label, direction]);
  if (ctx.relatedIts.has(key)) return ctx.relatedIts.get(key);
  if (ctx.relatedIts.size >= MAX_ITS_LOOKUPS) return { status: "lookup_limit", excerpts: [] };
  const pending = loadIts(ctx.conn, label, direction).catch((error) => {
    if (ctx.signal?.aborted) throw error;
    console.warn("[chat] related facts source lookup failed");
    return unavailable;
  });
  ctx.relatedIts.set(key, pending);
  return pending;
}

async function relatedFacts(args, ctx) {
  const { slice } = ctx;
  const direction = args.direction;
  const page = args.page ?? 1;
  if (!["up", "down"].includes(direction) || !Number.isInteger(page) || page < 1 || page > Math.ceil(LIMITS.transformations / STEPS_PER_PAGE)) {
    return { result: { error: "Укажи направление up или down и номер страницы в пределах графа." }, summary: "связанные факты — неверные параметры" };
  }
  const nodeId = typeof args.nodeId === "string" ? args.nodeId.trim().slice(0, 300) : "";
  const name = typeof args.product === "string" ? args.product.slice(0, LIMITS.label) : "";
  const products = nodeId ? slice.products.filter((p) => p.id === nodeId) : findProducts(slice, name);
  if (products.length !== 1) {
    const error = products.length ? "Выбери узел по идентификатору." : "Продукт не найден в срезе открытого графа.";
    return { result: { error, products: products.slice(0, 10).map(({ id, label }) => ({ id, label })) }, summary: "связанные факты — нужен узел открытого графа" };
  }

  const { id, label } = products[0];
  const ids = direction === "down" ? "inputIds" : "outputIds";
  const names = direction === "down" ? "inputs" : "outputs";
  const sameName = slice.products.filter((p) => sameLabel(p.label, label)).length;
  let ambiguousLinks = false;
  const neighbors = slice.transformations.filter((t) => {
    if (t[ids]) return t[ids].includes(id);
    if (!t[names].some((name) => sameLabel(name, label))) return false;
    if (sameName === 1) return true;
    ambiguousLinks = true;
    return false;
  });
  const stepEnd = page * STEPS_PER_PAGE;
  const labels = new Map(slice.products.map((p) => [p.id, p.label]));
  const namesAt = (t, key, legacyNames) => t[key]
    ? [...new Set(t[key].map((id) => labels.get(id)).filter(Boolean))]
    : t[legacyNames];
  const steps = neighbors.slice(stepEnd - STEPS_PER_PAGE, stepEnd).map((t) => ({
    id: t.id,
    transformation: t.label,
    inputs: namesAt(t, "inputIds", "inputs"),
    outputs: namesAt(t, "outputIds", "outputs"),
    ...(t.processEvidence ? { processEvidence: t.processEvidence } : {}),
    ...(t.balance?.sources?.length ? { balanceSources: t.balance.sources } : {}),
  }));

  const its = await readIts(ctx, label, direction);
  const excerptEnd = page * EXCERPTS_PER_PAGE;
  const excerpts = its.excerpts.slice(excerptEnd - EXCERPTS_PER_PAGE, excerptEnd);
  return {
    result: {
      product: { id, label }, direction, page,
      graph: { steps, totalInSlice: neighbors.length, sliceTruncated: Boolean(slice.graphTruncated), ambiguousLinks },
      its: { status: its.status, excerpts, limited: Boolean(its.limited) },
      nextPage: neighbors.length > stepEnd || its.excerpts.length > excerptEnd ? page + 1 : null,
    },
    sources: [...steps.flatMap(processEvidenceSources), ...excerpts.map((item) => item.source), ...steps.flatMap((step) => step.balanceSources ?? [])],
    summary: `связанные факты «${label}», стр. ${page}: шагов ${steps.length}, выдержек ИТС ${excerpts.length}`,
  };
}

module.exports = { relatedFacts, relatedQuestion };
