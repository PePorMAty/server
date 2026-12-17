// routes/chat/context.js
//
// Справка до ответа: что сервер узнал сам, прежде чем спрашивать модель, —
// узлы графа, упомянутые в сообщении (mentions.js), и выбранный узел с
// соседями и альтернативами, а для продукта — карточка знаний из базы.
//
// Зачем. Быстрая модель часто не вызывает инструменты и отвечает по памяти
// (20.11: «кучерянский процесс», «готового расчёта для другого
// преобразования» при нужном узле на графе). Справка — это то, что модель
// всё равно должна была бы посмотреть: чтение базы бесплатно, а лишний круг
// модели стоит запроса. Подробности по-прежнему — инструментами.
//
// Человек видит справку в «Что смотрел ИИ», как вызовы инструментов.

const { graphNode, findProducts, describeTransformation } = require("./graphSlice");
const { mentionedNodes } = require("./mentions");
const { relatedQuestion } = require("./relatedFacts");

const { sourceReferences } = require("./citations");
const { processEvidenceSources } = require("./processEvidence");

function graphSources(node) {
  const recorded = (node.transformations ?? []).flatMap(processEvidenceSources);
  return sourceReferences([
    ...recorded,
    ...(node.transformations ?? []).flatMap((t) => t.balance?.sources ?? []),
    ...Object.values(node.foundSources ?? {}).flatMap(({ up, down }) => [...(up?.refs ?? []), ...(down?.refs ?? [])]),
  ], recorded.length ? 12 : 5);
}

/** Карточек знаний в справке — не больше: каждая — сотни токенов. */
const MAX_CARDS = 2;
const GISP_QUESTION = /гисп|\bgisp\b|реестр\S*\s+российск|производител|(?:где|кто)\s+[^?.!]{0,65}(?:производ|выпуска)|(?:завод|предприяти)\S*\s+[^?.!]{0,32}(?:производ|выпуска)/iu;
const PARTICIPANTS_QUESTION = /участник|(?:кто|у кого)\s+[^?.!]{0,35}(?:доступ|подключ[её]|редактирует|работает\s+с\s+графом|работает\s+на\s+графе)/iu;

/**
 * @returns {{ facts: object, steps: { name, args, summary }[], sources: { title, url }[] }} facts — для
 *   сообщения с данными, steps — для «Что смотрел ИИ».
 */
async function prefetchContext(slice, message, { runTool, ctx } = {}) {
  const found = mentionedNodes(slice, message);
  const steps = [];
  const facts = {};
  const sources = [];
  const selectedTransformation = slice.selectedId
    ? slice.transformations.find((t) => t.id === slice.selectedId)
    : !slice.selected && slice.transformations.find((t) => t.label === slice.selectedLabel);

  if (runTool && ctx?.readParticipants && PARTICIPANTS_QUESTION.test(message)) {
    try {
      const out = await runTool("graph_participants", {}, ctx);
      facts.graphParticipants = out.result;
      steps.push({ name: "graph_participants", args: {}, summary: out.summary });
    } catch {
      ctx.signal?.throwIfAborted();
      facts.graphParticipants = { error: "Не удалось получить сведения об участниках." };
    }
  }

  if (runTool && ctx && GISP_QUESTION.test(message)) {
    const selected = slice.products.find((p) => p.id === slice.selectedId);
    const products = (found.products.length ? found.products : selected ? [selected] : []).slice(0, 5).map((p) => p.label);
    if (products.length) {
      const args = { products };
      try {
        const out = await runTool("gisp_check", args, ctx);
        facts.gisp = out.result;
        sources.push(...(out.sources ?? []));
        steps.push({ name: "gisp_check", args, summary: `справка: ${out.summary}` });
      } catch {
        ctx.signal?.throwIfAborted();
        facts.gisp = { ready: false, reason: "Не удалось прочитать данные реестра." };
      }
    }
  }

  if (runTool && ctx?.mode === "info") {
    const args = relatedQuestion(slice, found.products, message);
    if (args) {
      const out = await runTool("related_facts", args, ctx);
      if (!out.result.error) {
        facts.relatedFacts = out.result;
        sources.push(...out.sources);
        steps.push({ name: "related_facts", args, summary: `справка: ${out.summary}` });
      }
    }
  }

  // Узлы графа: выбранный и упомянутые продукты — с соседями.
  const productNames = [
    ...(slice.selectedLabel && !selectedTransformation ? [slice.selectedLabel] : []),
    ...found.products.map((p) => p.label),
  ].filter((n, i, all) => all.indexOf(n) === i && n !== facts.relatedFacts?.product.label);
  const nodes = productNames.map((name) => openGraphNode(slice, name)).filter((n) => n.found);
  if (nodes.length) {
    facts.graphNodes = nodes;
    sources.push(...nodes.flatMap(graphSources));
    steps.push({ name: "graph_node", args: { names: productNames }, summary: `справка: узлы графа — ${nodes.map((n) => `«${n.nodes?.[0] ?? n.transformations[0].transformation}»`).join(", ")}` });
  }
  const transformations = [
    ...(selectedTransformation ? [selectedTransformation] : []),
    ...found.transformations.filter((t) => t.id !== selectedTransformation?.id),
  ].slice(0, 5);
  if (transformations.length) {
    facts.transformations = transformations.map(describeTransformation);
    sources.push(...graphSources({ transformations: facts.transformations }));
    steps.push({
      name: "graph_node",
      args: { transformations: transformations.map((t) => t.label) },
      summary: `справка: преобразования — ${transformations.map((t) => `«${t.label}»`).join(", ")}`,
    });
  }
  if (found.alternatives.length) {
    facts.alternatives = found.alternatives.map((a) => ({ alternative: a.label, of: a.of, direction: a.direction }));
  }

  // Карточки знаний — по продуктам графа, о которых речь. Нет базы знаний
  // (SQLite) — runTool скажет, и справка обойдётся без них.
  if (runTool && ctx?.conn) {
    const cards = [];
    for (const name of productNames.slice(0, MAX_CARDS)) {
      if (!findProducts(slice, name).length) continue;
      try {
        const out = await runTool("product_card", { name }, ctx);
        if (!out.result?.error) {
          cards.push({ product: name, ...out.result });
          sources.push(...(out.sources ?? []));
          steps.push({ name: "product_card", args: { name }, summary: `справка: ${out.summary}` });
        }
      } catch {
        console.warn("[chat] product card prefetch failed");
      }
    }
    if (cards.length) facts.productCards = cards;
  }

  return { facts, steps, sources };
}

function openGraphNode(slice, name) {
  const node = graphNode(slice, name);
  if (!node.nodes) return node;
  const products = findProducts(slice, name).slice(0, 20).map(({ id, label }) => ({ id, label }));
  return { ...node, products };
}

module.exports = { prefetchContext, openGraphNode, graphSources };
