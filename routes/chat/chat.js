// routes/chat/chat.js — чат с ИИ в открытом графе (этап 4 PG-MIGRATION.md).
//
//   POST /api/graphs/gpt/chat
//     { message, history: [{ role: "user"|"assistant", content }],
//       graph: срез открытого графа (graphSlice.js), provider?, model?,
//       proposals?: ["step", "show", "codes", …] — какие карточки предложений
//       умеет клиент (tools.js); без поля — шаг и показ, как в первой версии;
//       mode?: "info" | "confirm" | "auto" — справка (по умолчанию), действия
//       с подтверждением или автопилот;
//       continuation?: true, originalTask?: string — исходное поручение для следующего круга }
//   → поток строк JSON (NDJSON), по событию на строку:
//     { type: "tool", name, args, summary }      — модель смотрит базу/граф
//     { type: "proposal", proposal }             — предложение человеку
//     { type: "done", reply, proposals, tools, usage: { requests, tokens }, model }
//     { type: "error", error }
//
// Цикл: модель → инструменты → модель, не больше MAX_ROUNDS кругов; на
// последнем круге инструменты выключены — модель обязана ответить. Поток —
// чтобы человек видел ход («смотрю карточку «Фенол»»): ответ модели с
// кругами идёт десятки секунд. X-Accel-Buffering: no — nginx отдаёт строки
// сразу, а не копит до конца.
//
// Граф чат не меняет: действия (tools.js) уходят клиенту — карточками или,
// в автопилоте, на выполнение.
//
// До первого запроса к модели сервер собирает справку (context.js): узлы,
// упомянутые в сообщении, и выбранный узел — быстрая модель часто не
// вызывает инструменты и отвечает по памяти. После ответа — страховка: модель
// пишет «показал», «добавил», не вызвав действия (20.11, qwen3.8-flash), —
// ей один раз возвращают ответ переделать.

const express = require("express");
const { randomUUID } = require("node:crypto");

const { callChatTools } = require("../sources/utils");
const { sourcesStoreKind } = require("../../db/sourcesDb");
const { isProviderLimitError } = require("../../services/providerBudget");
const { readGraphSlice } = require("./graphSlice");
const { chatSystemPrompt, graphContextText } = require("./prompt");
const { toolsFor, runTool, readKinds, DEFAULT_KINDS, PROPOSAL_TOOLS } = require("./tools");
const { prefetchContext } = require("./context");
const { productsInReply } = require("./mentions");
const { sourceFootnotes } = require("./citations");
const { recordChat } = require("./trace");

const router = express.Router();

/** Кругов «модель → инструменты» на одно сообщение. */
const MAX_ROUNDS = 4;
const MAX_CALLS_PER_ROUND = 8;
const MAX_HISTORY = 12;
const MAX_MESSAGE = 4000;
// Публичный API принимает только модели, доступные в настройках приложения.
const CHAT_MODELS = {
  openai: new Set(["gpt-5-mini", "gpt-5"]),
  qwen: new Set([
    "qwen3.7-plus", "qwen3.8-max", "qwen3.8-flash", "qwen3.7-max", "qwen3.6-flash",
    "deepseek-v4-pro-0813", "deepseek-v4-pro", "deepseek-v4-flash-0731", "deepseek-v4.1-flash",
    "glm-5.3", "glm-5.2",
  ]),
};

const INFO_ACTION_REPLY = "Информационный чат не меняет граф. Могу объяснить, как построить шаг или внести изменения вручную.";

const ACTION_RECEIPT = /(?:^|\n)\s*\(действия этого ответа:/u;
const GRAPH_ACTION_IN_PROGRESS = /(?:^|[.!?\n])\s*(?:[-–—]\s*)?(?:я\s+)?(?:сейчас\s+|уже\s+)?(?:достраиваю|строю|достроил[а]?|построил[а]?|построю|добавляю|добавил[а]?|добавлю|создаю|создал[а]?|удаляю|удалил[а]?|переименовываю|переименовал[а]?|запускаю|запустил[а]?|заполняю|заполнил[а]?)\s+[^.!?\n]{0,80}(?:шаг|граф|цепочк|узел|карточк|описание|преобразование)/u;
const GRAPH_ACTION_COMPLETED = /(?:^|[.!?\n])\s*(?:новый\s+)?(?:шаг|узел|преобразование)[^.!?\n]{0,60}\s(?<!не\s)(?:построен[ао]?|добавлен[ао]?|создан[ао]?|запущен[ао]?)(?=[^а-я]|$)/u;

function isInfoActionClaim(message) {
  const text = message.toLowerCase().replace(/ё/g, "е").replace(/[*_`]/g, "");
  return ACTION_RECEIPT.test(text) || GRAPH_ACTION_IN_PROGRESS.test(text) || GRAPH_ACTION_COMPLETED.test(text);
}

/** Последние реплики разговора — только текст, без инструментов. */
function readHistory(raw, mode) {
  return (Array.isArray(raw) ? raw : [])
    .filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .filter((m) => mode !== "info" || m.role !== "assistant" || !isInfoActionClaim(m.content))
    .slice(-MAX_HISTORY)
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_MESSAGE) }));
}

function parseArgs(raw) {
  try {
    const v = JSON.parse(raw || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function readMode(raw) {
  return raw === "auto" || raw === "confirm" ? raw : "info";
}

/**
 * Глаголы «сделал» и «делаю» — модель утверждает, что действие выполнено
 * или выполняется. Настоящее время — тоже (20.11, автопилот на
 * qwen3.8-flash: «Делаю перераскладку графа», «Раскладываю граф заново»,
 * «строю шаг вверх» — одним запросом, без вызова), и «готово». Будущее
 * («запущу») — нет: это обещание, а не утверждение.
 */
const CLAIMS = [
  "показал", "отобразил", "выделил", "добавил", "построил", "достроил", "переименовал", "объединил",
  "рассчитал", "посчитал", "запустил", "определил", "удалил", "разложил", "заполнил", "выполнен",
  "делаю", "строю", "достраиваю", "раскладываю", "запускаю", "добавляю", "удаляю", "показываю",
  "рассчитываю", "считаю баланс", "переименовываю", "объединяю", "заполняю", "готово",
];
// «Предложение показано в карточке» без карточки (20.11): модель описывала
// действие, которого не вызывала. Только о карточке и предложении: «на
// графе показаны альтернативы» — о графе, а не о действии.
// «Альтернативы ищутся. Сайт выполнит действие автоматически, итог придёт
// сообщением…» — без вызова (20.11): модель повторяла прошлые ответы из
// истории, где действие было, а вызова не делала.
const PENDING_RE = /(^|[^а-я])(сайт выполнит|итог прид[её]т|ищутся|ищется|строится|перекладывается|раскладывается|заполняется|рассчитывается|запущен[аоы]?|действия этого ответа)(?![а-я])/;
const SHOWN_RE = /(^|[^а-я])(предложени[ея]|предложен[аоы]?)[^.!?\n]{0,60}показан|показан[аоы]?\s+(тебе\s+|вам\s+)?в\s+карточк/;
const CLAIM_RE = new RegExp(`(^|[^а-я])(${CLAIMS.join("|")})(а|и|о|ы)?(?![а-я])`, "g");

/**
 * Первое «сделал» в ответе; null — утверждений нет. Не считаются «не
 * сделал» и «вы (уже) сделали» — о человеке, который добавил шаг сам.
 */
function claimedAction(reply) {
  const text = String(reply ?? "").toLowerCase().replace(/ё/g, "е");
  for (const m of text.matchAll(CLAIM_RE)) {
    const before = text.slice(Math.max(0, m.index - 12), m.index + m[1].length);
    if (/(^|[^а-я])(не|вы(\s+уже)?)\s*$/.test(before)) continue;
    return m[2] + (m[3] ?? "");
  }
  const pending = text.match(PENDING_RE);
  if (pending && !/(^|[^а-я])не\s*$/.test(text.slice(Math.max(0, pending.index - 6), pending.index + pending[1].length))) {
    return pending[2];
  }
  const shown = text.match(SHOWN_RE);
  if (shown && !/(^|[^а-я])не\s*$/.test(text.slice(Math.max(0, shown.index - 6), shown.index + shown[0].indexOf("показан")))) {
    return "показано в карточке";
  }
  return null;
}

/**
 * Какое действие модель описала словами — по её ответу. На поправку её
 * заставляют вызвать именно его (tool_choice): быстрая модель после
 * простой поправки снова писала «Прошу прощения — теперь по-настоящему:
 * готово», ничего не вызвав (20.11). Порядок — от частного к общему:
 * «добавил в закладки» — закладки, а не новый продукт.
 */
const CLAIMED_TOOL = [
  [/заклад/, "bookmark_nodes"],
  [/альтернатив/, "find_alternatives"],
  [/описани[ея][^.]*(запис|заполн)|(запис|заполн)[^.]*описани/, "set_description"],
  [/карточк[^.]*заполн|заполн[^.]*карточк/, "fill_card"],
  [/источник/, "find_sources"],
  [/верн[^.]*расклад|расклад[^.]*(верн|прежн)/, "undo_layout"],
  [/расклад|разлож|переклад/, "relayout"],
  [/баланс/, "propose_balance"],
  [/переимен/, "propose_rename"],
  [/объедин/, "propose_merge"],
  [/удал/, "delete_nodes"],
  [/добав[^.]*продукт|продукт[^.]*добав|добавил[^.]*на граф|добавлен[^.]*на граф/, "add_product"],
  [/шаг/, "propose_step"],
  [/показ|отобраз|выдел/, "show_nodes"],
];

function claimedTool(reply, available) {
  const text = String(reply ?? "").toLowerCase().replace(/ё/g, "е");
  const found = CLAIMED_TOOL.find(([re, name]) => available.has(name) && re.test(text));
  return found ? found[1] : null;
}

/** Публичные разделы ИТС в PostgreSQL. */
async function knowledgeBases() {
  if (sourcesStoreKind() !== "pg") return {};
  const conn = await require("../local-sources/utils/store").connection();
  return { conn };
}

/**
 * Разговор на одно сообщение. emit(event) — события потока.
 * Возвращает итог (то же, что событие done).
 */
async function runChat(
  { message, history, slice, provider, model, signal, kinds = DEFAULT_KINDS, mode: rawMode, continuation = false, originalTask },
  emit = () => {},
  bases = {},
) {
  const proposals = [];
  const tools = [];
  const usage = { requests: 0, tokens: 0 };
  const mode = readMode(rawMode);
  let usedModel = model || null;
  const ctx = { conn: bases.conn, readParticipants: bases.readParticipants, slice, kinds, mode, provider, model, signal };
  const toolDefs = toolsFor(kinds, mode);
  const t0 = Date.now();
  const traceId = randomUUID();
  let webSources = [];

  const task = mode === "auto" && continuation && typeof originalTask === "string"
    ? originalTask.trim().slice(0, MAX_MESSAGE)
    : "";
  const pre = await prefetchContext(slice, task || message, { runTool, ctx });
  const referenceSources = [...pre.sources];
  const data = JSON.stringify({ graph: graphContextText(slice), reference: pre.facts });
  const request = task
    ? `ИСХОДНОЕ ПОРУЧЕНИЕ ПОЛЬЗОВАТЕЛЯ\n${task}\n\nИТОГ АВТОПИЛОТА\n${message}`
    : `ЗАПРОС ПОЛЬЗОВАТЕЛЯ\n${message}`;
  const messages = [
    { role: "system", content: chatSystemPrompt(kinds, { mode }) },
    ...readHistory(history, mode),
    { role: "user", content: `СПРАВОЧНЫЕ ДАННЫЕ (JSON)\n${data}\n\n${request}` },
  ];
  let corrected = null;
  // Следующий круг — с обязательным вызовом этого действия (после поправки).
  let forceTool = null;
  const available = new Set(toolDefs.map((t) => t.function.name));
  // Круг «только действия» после кругов чтения: модель четыре раза искала
  // по ИТС, а в последнем круге инструментов уже не было — и вызов баланса
  // она написала в ответ текстом (20.11). Теперь после чтения у неё есть
  // круг, где можно только действовать, и лишь потом — ответ словами.
  const actionDefs = toolDefs.filter((t) => PROPOSAL_TOOLS[t.function.name]);
  let actLeft = 1;

  for (let round = 0; ; round++) {
    signal?.throwIfAborted();
    let phase = "all";
    if (forceTool) phase = "force";
    else if (round >= MAX_ROUNDS) phase = actLeft-- > 0 && actionDefs.length ? "act" : "none";
    const activeDefs = phase === "none" ? []
      : phase === "act" ? actionDefs
      : phase === "force" ? actionDefs.filter((t) => t.function.name === forceTool)
      : toolDefs;
    const r = await callChatTools({
      messages,
      tools: activeDefs,
      toolChoice: phase === "none" ? "none" : phase === "force" ? { type: "function", function: { name: forceTool } } : "auto",
      provider,
      model,
      signal,
    });
    usage.requests++;
    forceTool = null;
    usage.tokens += r.usage?.total_tokens ?? 0;
    usedModel = r.model || usedModel;
    // До первого ответа заголовки ещё можно поставить по ошибке лимита.
    if (round === 0) {
      for (const step of pre.steps) {
        tools.push(step);
        emit({ type: "tool", ...step });
      }
    }
    const modelCalls = r.message?.tool_calls;
    const calls = phase !== "none" && Array.isArray(modelCalls) ? modelCalls.slice(0, MAX_CALLS_PER_ROUND) : [];
    if (!calls.length) {
      let reply = String(r.message?.content ?? "").trim();
      // «Показал» без действия: на графе ничего не произошло. Один раз
      // возвращаем ответ — модель вызовет инструмент или ответит честно.
      // Итог автопилота — не тот случай: «добавил» там правда.
      const claimed = mode !== "info" && !(mode === "auto" && continuation) && !proposals.length && !corrected ? claimedAction(reply) : null;
      if (claimed) {
        corrected = claimed;
        forceTool = claimedTool(reply, available);
        messages.push({ role: "assistant", content: reply });
        messages.push({
          role: "user",
          content: `Проверка сервера: в ответе «${claimed}», но ты не вызвал ни одного действия — на графе ничего не произошло. Нужно действие — вызови инструмент. Нельзя — ответь заново и не пиши, что сделал.`,
        });
        continue;
      }
      if (mode === "info" && isInfoActionClaim(reply)) reply = INFO_ACTION_REPLY;
      else if (r.finishReason === "length") reply += "\n\n…(ответ оборван: модель упёрлась в предел длины — спросите короче)";
      if (!reply) reply = "Не удалось подготовить ответ. Попробуйте уточнить вопрос.";
      const done = {
        type: "done",
        reply: reply + sourceFootnotes(referenceSources, "Источники из графа и базы", mode === "info" ? 12 : 5) + sourceFootnotes(webSources, "Источники веб-поиска"),
        graphProducts: productsInReply(slice.products, reply),
        proposals,
        tools,
        usage,
        model: usedModel,
      };
      recordChat({ mode, usage, tools, proposals, elapsedMs: Date.now() - t0, traceId });
      emit(done);
      return done;
    }
    // Следующий круг получает обработанные вызовы и ответы по их id.
    messages.push({ role: "assistant", content: r.message.content ?? "", tool_calls: calls });
    const active = new Set(activeDefs.map((t) => t.function.name));
    for (const call of calls) {
      signal?.throwIfAborted();
      const name = call.function?.name;
      const args = parseArgs(call.function?.arguments);
      let out;
      try {
        out = active.has(name)
          ? await runTool(name, args, ctx)
          : { result: { error: "Инструмент недоступен в этом режиме или круге." }, summary: "инструмент недоступен" };
      } catch (e) {
        if (signal?.aborted || isProviderLimitError(e)) throw e;
        console.error("[chat] tool failed");
        out = { result: { error: "Инструмент временно недоступен." }, summary: "ошибка инструмента" };
      }
      if (name === "search_web" && out.result.sources?.length) webSources = out.result.sources;
      else if (out.sources?.length) referenceSources.unshift(...out.sources);
      // Инструменты, которые сами спрашивают модель (check_steps), — в счётчик.
      usage.requests += out.requests ?? 0;
      const step = { name, args, summary: out.summary };
      tools.push(step);
      emit({ type: "tool", ...step });
      for (const proposal of out.proposals ?? (out.proposal ? [out.proposal] : [])) {
        proposals.push(proposal);
        emit({ type: "proposal", proposal });
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(out.result) });
    }
  }
}

router.post("/gpt/chat", async (req, res) => {
  const message = String(req.body?.message ?? "").trim().slice(0, MAX_MESSAGE);
  if (!message) return res.status(400).json({ success: false, error: "message is required" });
  const history = req.body?.history;
  const slice = readGraphSlice(req.body?.graph);
  const provider = req.body?.provider ? String(req.body.provider).trim() : undefined;
  const model = req.body?.model ? String(req.body.model).trim() : undefined;
  const providerName = provider || process.env.AI_PROVIDER || "openai";
  const allowed = Object.hasOwn(CHAT_MODELS, providerName) ? CHAT_MODELS[providerName] : null;
  if ((provider && !allowed) || (model && !allowed?.has(model))) {
    return res.status(400).json({ success: false, error: "Выбранный провайдер или модель недоступны для чата." });
  }
  const kinds = readKinds(req.body?.proposals);
  const mode = readMode(req.body?.mode);
  const continuation = req.body?.continuation === true;

  res.status(200);
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Accel-Buffering", "no");
  const controller = new AbortController();
  // Человек закрыл чат или ушёл со страницы — запрос к модели не нужен.
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  const emit = (event) => {
    if (!res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
  };
  try {
    const bases = await knowledgeBases().catch(() => {
      console.warn("[chat] knowledge base unavailable");
      return {};
    });
    const graphId = req.body?.graphId;
    if (typeof graphId === "string" && graphId.length <= 255 && req.app.locals.readChatParticipants) {
      bases.readParticipants = () => req.app.locals.readChatParticipants(req, graphId);
    }
    await runChat({ message, history, slice, provider, model, kinds, mode, continuation, originalTask: req.body?.originalTask, signal: controller.signal }, emit, bases);
  } catch (e) {
    if (!controller.signal.aborted) {
      if (isProviderLimitError(e)) {
        if (!res.headersSent) {
          res.status(e.status);
          if (e.retryAfter != null) res.setHeader("Retry-After", String(e.retryAfter));
        }
        emit({ type: "error", error: e.message, code: e.code, ...(e.retryAfter != null ? { retryAfter: e.retryAfter } : {}) });
      } else {
        console.error("[chat] request failed");
        emit({ type: "error", error: "Не удалось получить ответ. Повторите позже." });
      }
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
});

module.exports = router;
module.exports.runChat = runChat;
module.exports.MAX_ROUNDS = MAX_ROUNDS;
module.exports.claimedAction = claimedAction;
module.exports.claimedTool = claimedTool;
