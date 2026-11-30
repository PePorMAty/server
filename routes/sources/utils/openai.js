// routes/sources/utils/openai.js

const OpenAI = require("openai");
const { setTimeout: delay } = require("node:timers/promises");
const { isProviderLimitError, runProviderCall } = require("../../../services/providerBudget");

const PROVIDERS = {
  openai: {
    baseURL: "https://api.openai.com/v1",
    apiKeyEnv: "GPT_API_KEY",
    defaultModel: "gpt-5-mini",
  },
  qwen: {
    baseURL:
      process.env.QWEN_BASE_URL ||
      "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    apiKeyEnv: "QWEN_API_KEY",
    // qwen-plus нашему ключу недоступен (403 AccessDenied.Unpurchased) —
    // дефолтом берём модель из доступных аккаунту.
    defaultModel: process.env.QWEN_MODEL || "qwen3.7-plus",
  },
};

const clientCache = {};

function getClient(providerName) {
  const name = providerName || process.env.AI_PROVIDER || "openai";
  if (!Object.hasOwn(PROVIDERS, name)) throw new Error("Неизвестный провайдер модели.");
  const cfg = PROVIDERS[name];

  // Ключ из .env/секретов часто приезжает с пробелом, переводом строки или
  // кавычками по краям — провайдер на такой ключ отвечает "Incorrect API key",
  // что выглядит как неверный ключ, хотя он верный.
  const rawKey = process.env[cfg.apiKeyEnv];
  const apiKey = String(rawKey ?? "")
    .trim()
    .replace(/^["']|["']$/g, "");
  if (!apiKey) throw new Error(`${cfg.apiKeyEnv} is not set in env`);

  const cacheKey = `${name}:${apiKey}`;
  if (!clientCache[cacheKey]) {
    clientCache[cacheKey] = new OpenAI({
      apiKey,
      baseURL: cfg.baseURL,
      maxRetries: 0,
      logLevel: "off",
      fetchOptions: { redirect: "error" },
    });
  }

  return {
    client: clientCache[cacheKey],
    defaultModel: cfg.defaultModel,
    name,
  };
}

// ---------------------------------------------------------------------------
// DashScope: размышления, поиск и параметры, которых модель не знает
// ---------------------------------------------------------------------------

/**
 * Режим размышлений у моделей DashScope: off | on | default (из AI_THINKING).
 *
 * Новые Qwen и DeepSeek по умолчанию «думают» перед ответом. Нашим задачам —
 * найти источники, заполнить карточку, собрать шаг по готовому тексту — это
 * вредит: запрос идёт минутами (DeepSeek V4 Pro заполнял карточку 11 минут
 * и падал), размышления съедают лимит длины, так что на ответ не остаётся
 * места, а схему ответа (json_schema) в режиме размышлений модели держат
 * плохо — отсюда «ответ не по схеме» у Flash-моделей. Поэтому по умолчанию
 * размышления выключены.
 *
 * on — включить, default — не передавать параметр, пусть решает модель.
 */
function thinkingMode() {
  const v = String(process.env.AI_THINKING || "off").trim().toLowerCase();
  return ["on", "off", "default"].includes(v) ? v : "off";
}

/**
 * Бюджет размышлений для модели, которая без них не отвечает.
 *
 * Такая модель отвергает enable_thinking: false, и мы отпускаем её думать, но
 * с потолком: без него DeepSeek V4 Pro размышлял больше десяти минут.
 */
const FORCED_THINKING_BUDGET = 4000;

function withThinking(params) {
  const mode = thinkingMode();
  if (mode === "default") return params;
  return { ...params, enable_thinking: mode === "on" };
}

/**
 * Настройки веб-поиска DashScope.
 *
 * forced_search — искать всегда: иначе модель сама решает, нужен ли поиск, и
 * порой отвечает по памяти одним-двумя источниками. search_strategy (из
 * QWEN_SEARCH_STRATEGY, по умолчанию max) — глубина поиска: max собирает
 * больше страниц, чем turbo, ценой времени и токенов.
 *
 * Список найденных страниц (enable_source → search_info) пробовали: шлюз
 * тарифа его не возвращает, так что искала ли модель на самом деле, видно
 * только по времени ответа и по ссылкам в нём.
 */
function searchOptions() {
  const strategy = String(process.env.QWEN_SEARCH_STRATEGY || "max")
    .trim()
    .toLowerCase();
  return {
    forced_search: true,
    ...(strategy && strategy !== "default" ? { search_strategy: strategy } : {}),
  };
}

/** Текст ошибки провайдера: у DashScope он лежит в error.message тела ответа. */
function apiErrorText(err) {
  if (typeof err?.error?.message === "string") return err.error.message;
  if (typeof err?.message === "string") return err.message;
  if (typeof err?.body === "string") return err.body;
  if (typeof err?.body?.message === "string") return err.body.message;
  return String(err ?? "");
}

function without(obj, key) {
  const { [key]: _drop, ...rest } = obj;
  return rest;
}

/**
 * Как поправить запрос, который модель отвергла из-за параметра.
 *
 * Модели в одном тарифе умеют разное, а отказ приходит одинаково — ошибкой 400
 * с текстом про параметр. Вместо того чтобы вести таблицу «что умеет каждая
 * модель» (она устаревает с каждой новой моделью), читаем отказ и убираем
 * именно то, на что модель пожаловалась. Возвращает { params, note } или null,
 * если отказ не про параметры и повтор не поможет.
 *
 * @param err            ошибка SDK
 * @param params         параметры запроса, на которые пришёл отказ
 * @param searchRequired без поиска запрос не имеет смысла (поиск источников)
 */
function paramFix(err, params, { searchRequired = false } = {}) {
  if (err?.status !== 400) return null;
  const msg = apiErrorText(err);

  // Принудительный вызов инструмента (чат: страховка от «сделал» без
  // действия) шлюз или модель может не уметь — тогда модель выбирает сама.
  if (params.tool_choice && params.tool_choice !== "auto" && params.tool_choice !== "none" && /tool_choice|tool choice/i.test(msg)) {
    return { params: { ...params, tool_choice: "auto" }, note: "принудительный вызов инструмента не поддерживается" };
  }

  if ("thinking_budget" in params && /thinking_budget/i.test(msg)) {
    return {
      params: without(params, "thinking_budget"),
      note: "модель не принимает thinking_budget",
    };
  }

  // Бывает и обратное: в режиме без потока часть моделей требует
  // enable_thinking: false явно.
  if (
    params.enable_thinking !== false &&
    /enable_thinking[^.]*(must|should|need)[^.]*false/i.test(msg)
  ) {
    return {
      params: { ...params, enable_thinking: false },
      note: "модель требует выключить размышления",
    };
  }

  if (
    params.response_format &&
    /response_format|json_schema|json_object|json mode|structured output/i.test(msg)
  ) {
    if (params.response_format.type === "json_schema") {
      return {
        params: { ...params, response_format: { type: "json_object" } },
        note: "json_schema не поддерживается — прошу просто JSON",
      };
    }
    return {
      params: without(params, "response_format"),
      note: "формат ответа не поддерживается — JSON только по промпту",
    };
  }

  if ("enable_thinking" in params && /enable_thinking|thinking/i.test(msg)) {
    // Модель не выключает размышления. Пусть думает, но в пределах бюджета, а
    // лимит ответа растёт на тот же бюджет: размышления расходуют его же.
    const next = without(params, "enable_thinking");
    if (params.enable_thinking === false) {
      next.thinking_budget = FORCED_THINKING_BUDGET;
      next.max_tokens = (params.max_tokens || 16000) + FORCED_THINKING_BUDGET;
    }
    return {
      params: next,
      note: "модель не выключает размышления — ограничиваю их бюджетом",
    };
  }

  // Жалоба на один ключ настроек поиска — убираем только его, остальные
  // (прежде всего forced_search) оставляем.
  for (const key of ["search_strategy"]) {
    if (params.search_options?.[key] !== undefined && new RegExp(key, "i").test(msg)) {
      return {
        params: {
          ...params,
          search_options: without(params.search_options, key),
        },
        note: `модель не знает ${key}`,
      };
    }
  }
  if (params.search_options && /search_options|forced_search/i.test(msg)) {
    return {
      params: without(params, "search_options"),
      note: "модель не принимает настройки поиска",
    };
  }
  if (params.enable_search && !searchRequired && /search/i.test(msg)) {
    return {
      params: without(without(params, "enable_search"), "search_options"),
      note: "модель не умеет искать в интернете — отвечаю без поиска",
    };
  }

  const cap = /max_tokens[^[\d]*\[\s*\d+\s*,\s*(\d+)\s*\]/i.exec(msg);
  if (cap && Number(cap[1]) > 0 && params.max_tokens > Number(cap[1])) {
    return {
      params: { ...params, max_tokens: Number(cap[1]) },
      note: `лимит ответа снижен до ${cap[1]} токенов — больше модель не даёт`,
    };
  }

  return null;
}

/**
 * Отказ провайдера — человеческим языком, с названием модели.
 *
 * Уходит прямо в интерфейс. Текст провайдера может содержать переданные данные.
 */
function describeApiError(err, model, { timeoutMs, searchRequired } = {}) {
  if (isProviderLimitError(err)) return err.message;
  const who = model ? `Модель «${model}»` : "Модель";
  const text = apiErrorText(err);

  if (isAborted(err)) return "Запрос к модели отменён.";
  if (
    err instanceof OpenAI.APIConnectionTimeoutError ||
    /timed? ?out/i.test(text)
  ) {
    const min = timeoutMs ? Math.max(1, Math.round(timeoutMs / 60000)) : null;
    return `${who} не ответила${min ? ` за ${min} мин` : ""} — запрос прерван. Повторите или выберите модель побыстрее.`;
  }
  if (err?.status === 401) {
    return `Провайдер не принял ключ API (${who.toLowerCase()}). Проверьте ключ в .env на сервере.`;
  }
  if (err?.status === 403 || /AccessDenied|access_denied|Unpurchased/i.test(text)) {
    return `${who} недоступна по вашему ключу или тарифу.`;
  }
  if (err?.status === 429) {
    return `${who}: превышен лимит запросов. Подождите минуту и повторите.`;
  }
  if (err?.status >= 500) {
    return `Сервис модели «${model}» ответил ошибкой ${err.status}. Повторите чуть позже.`;
  }
  if (err instanceof OpenAI.APIConnectionError) {
    return `Нет связи с сервисом модели «${model}». Повторите чуть позже.`;
  }

  // Дальше — отказы 400 по содержанию запроса.
  if (
    /input length|context length|context window|maximum context|too long|too many tokens/i.test(
      text,
    )
  ) {
    const limit = /input length[^[\d]*\[\s*\d+\s*,\s*(\d+)\s*\]/i.exec(text)?.[1];
    return (
      `Запрос не поместился в окно контекста модели «${model}»` +
      (limit ? ` (предел — ${Number(limit).toLocaleString("ru-RU")} токенов)` : "") +
      ": данных слишком много. Выберите модель с окном побольше."
    );
  }
  if (searchRequired && /search/i.test(text)) {
    return `${who} не умеет искать в интернете — для поиска источников выберите другую модель.`;
  }
  return `${who}: сервис не смог обработать запрос.`;
}

/** Запрос оборвали мы сами (signal): отменили расчёт. */
function isAborted(err) {
  return err instanceof OpenAI.APIUserAbortError || err?.name === "AbortError";
}

function logApiError(name, context, err) {
  const status = Number.isInteger(err?.status) ? err.status : "нет HTTP-статуса";
  console.error(`[${name}] ${context}: ${status}`);
}

/** Отказ, который стоит повторить: перегрузка, сбой сервиса, обрыв связи. */
function isTransient(err) {
  if (err instanceof OpenAI.APIConnectionTimeoutError) return false;
  if (err instanceof OpenAI.APIConnectionError) return true;
  return err?.status === 429 || err?.status >= 500;
}

async function runModelCall(operation, { timeoutMs, signal }) {
  return runProviderCall(async () => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const callSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const result = await operation(callSignal);
      callSignal.throwIfAborted();
      return result;
    } catch (error) {
      if (timeout.aborted && !signal?.aborted) throw new OpenAI.APIConnectionTimeoutError();
      throw error;
    }
  }, { signal });
}

/**
 * Запрос к Chat Completions DashScope с поправками на модель.
 *
 * Повторяет запрос, когда модель отвергла параметр (см. paramFix), и один раз —
 * при перегрузке или сбое сервиса. Истёкший таймаут не повторяем: SDK делал это
 * сам дважды, и медленная модель держала запрос втрое дольше таймаута.
 *
 * Возвращает { resp, fixes, ms } — fixes перечисляют применённые поправки.
 * signal обрывает запрос и повторы: расчёт отменили.
 */
async function createChat(client, params, { timeoutMs, name, searchRequired, signal }) {
  const t0 = Date.now();
  const fixes = [];
  let current = params;
  let transientLeft = 1;

  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const resp = await runModelCall((signal) => client.chat.completions.create(current, {
        timeout: timeoutMs,
        signal,
      }), { timeoutMs, signal });
      return { resp, fixes, ms: Date.now() - t0 };
    } catch (err) {
      if (isProviderLimitError(err) || signal?.aborted || isAborted(err)) throw err;
      const fix = paramFix(err, current, { searchRequired });
      if (fix) {
        fixes.push(fix.note);
        console.warn(
          `[${name}] model=${current.model}: ${fix.note} — повторяю`,
        );
        current = fix.params;
        continue;
      }
      if (isTransient(err) && transientLeft > 0) {
        transientLeft--;
        console.warn(`[${name}] model=${current.model}: временный сбой — повторяю через 3 с`);
        await delay(3000, undefined, { signal });
        continue;
      }
      err.fixes = fixes;
      throw err;
    }
  }
  throw new Error(`[${name}] слишком много поправок к запросу: ${fixes.join("; ")}`);
}

/** Один явный повтор при временном сбое. Каждая попытка проходит через квоту. */
async function createResponses(client, params, { timeoutMs, signal, read }) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await runModelCall(async (signal) => {
        const response = await client.responses.create(params, { timeout: timeoutMs, signal });
        return read ? await read(response) : response;
      }, { timeoutMs, signal });
    } catch (err) {
      if (attempt >= 1 || isProviderLimitError(err) || signal?.aborted || isAborted(err) || !isTransient(err)) {
        throw err;
      }
      await delay(3000, undefined, { signal });
    }
  }
}

// ---------------------------------------------------------------------------
// Qwen: Responses API → Chat Completions API conversion
// DashScope не поддерживает /v1/responses, поэтому для Qwen используем
// /v1/chat/completions через client.chat.completions.create()
// ---------------------------------------------------------------------------

// DashScope отклоняет response_format, если ни в одном сообщении нет слова
// "json" (InternalError.Algo.InvalidParameter). Дефолтные промпты его содержат,
// но пользователь может отредактировать промпт в UI и убрать — подстраховываемся.
function ensureJsonMention(messages) {
  const mentioned = messages.some(
    (m) => typeof m?.content === "string" && /json/i.test(m.content),
  );
  if (mentioned) return messages;

  const note = "Ответ верни строго в формате JSON по заданной схеме.";
  const sysIndex = messages.findIndex(
    (m) => m?.role === "system" && typeof m?.content === "string",
  );
  if (sysIndex === -1) return [{ role: "system", content: note }, ...messages];

  const patched = messages.slice();
  patched[sysIndex] = {
    ...patched[sysIndex],
    content: `${patched[sysIndex].content}\n\n${note}`,
  };
  return patched;
}

/**
 * Схема ответа — ещё и текстом в промпте.
 *
 * DashScope держит json_schema не всегда: модель, которая не выключает
 * размышления или не поддерживает схему, молча отвечает по тексту промпта —
 * а схему она не видит, её видит только API. Отсюда «ответ не по схеме».
 * Схема в промпте страхует оба случая; модели, которая схему держит, она не
 * мешает.
 */
function withSchemaNote(messages, schema) {
  if (!schema) return messages;
  // Формулировка важна: на «ответ — по этой схеме» малая модель возвращала
  // саму схему. Прямо говорим, что это описание формата, а не образец ответа.
  const note =
    "ФОРМАТ ОТВЕТА. Ниже — JSON Schema: описание формата, а НЕ ответ. Не " +
    "повторяй схему — верни один JSON-объект с данными, заполненный по ней, " +
    "без пояснений вне JSON.\n" +
    JSON.stringify(schema);
  const sysIndex = messages.findIndex(
    (m) => m?.role === "system" && typeof m?.content === "string",
  );
  if (sysIndex === -1) return [{ role: "system", content: note }, ...messages];
  const patched = messages.slice();
  patched[sysIndex] = {
    ...patched[sysIndex],
    content: `${patched[sysIndex].content}\n\n${note}`,
  };
  return patched;
}

function responsesToChatParams(params) {
  const messages = [];

  if (params.instructions) {
    messages.push({ role: "system", content: params.instructions });
  }

  if (typeof params.input === "string") {
    messages.push({ role: "user", content: params.input });
  } else if (Array.isArray(params.input)) {
    for (const item of params.input) {
      if (typeof item === "string") {
        messages.push({ role: "user", content: item });
      } else if (item?.role && item?.content) {
        messages.push(item);
      }
    }
  }

  const chatParams = {
    model: params.model,
    messages,
    max_tokens: params.max_output_tokens || 16000,
  };

  if (params.text?.format?.type === "json_schema") {
    chatParams.response_format = {
      type: "json_schema",
      json_schema: {
        name: params.text.format.name,
        schema: params.text.format.schema,
        // Без strict модель вправе вернуть JSON произвольной формы: проверено
        // на qwen3.6-flash — вместо схемы приходил свободный ответ, и разбор
        // ломался. Роуты передают strict: true, раньше он терялся здесь.
        strict: params.text.format.strict !== false,
      },
    };
    chatParams.messages = withSchemaNote(
      ensureJsonMention(chatParams.messages),
      params.text.format.schema,
    );
  }

  // DashScope Chat Completions: enable_search вместо tools: [web_search]
  if (Array.isArray(params.tools)) {
    const hasWebSearch = params.tools.some(
      (t) => t.type === "web_search" || t.type === "web_search_preview",
    );
    if (hasWebSearch) {
      chatParams.enable_search = true;
      chatParams.search_options = searchOptions();
    }
    const funcTools = params.tools.filter((t) => t.type === "function");
    if (funcTools.length) {
      chatParams.tools = funcTools;
    }
  }

  return chatParams;
}

/**
 * @param meta  как прошёл запрос (createChat): время и применённые поправки.
 *              Лежит в ответе полем ai — его видно во вкладке Network браузера
 *              и в скрипте проверки моделей.
 */
function chatToResponsesFormat(chatResp, meta = {}) {
  const choice = chatResp.choices?.[0];
  const content = choice?.message?.content || "";

  // Рассуждающие модели DashScope кладут размышления отдельным полем. Когда
  // весь бюджет токенов уходит туда, content приходит пустым — без этого
  // признака причину пустого ответа было не отличить от любой другой.
  const reasoning = choice?.message?.reasoning_content || "";
  const cutByLimit = choice?.finish_reason === "length";

  return {
    output_text: content,
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: content }],
      },
    ],
    status: cutByLimit ? "incomplete" : "completed",
    ...(cutByLimit
      ? { incomplete_details: { reason: "max_output_tokens" } }
      : {}),
    reasoningOnly: !content.trim() && reasoning.trim().length > 0,
    ai: {
      model: chatResp.model || meta.model || null,
      ms: meta.ms ?? null,
      fixes: meta.fixes ?? [],
      reasoningChars: reasoning.length,
      usage: chatResp.usage ?? null,
    },
  };
}

/** Строка лога о завершённом запросе: сколько шёл и что пришлось поправить. */
function logDone(name, model, meta, resp) {
  const secs = (meta.ms / 1000).toFixed(1);
  const think = resp.ai.reasoningChars
    ? `, размышления ${resp.ai.reasoningChars} симв.`
    : "";
  const fixes = meta.fixes.length ? `, поправки: ${meta.fixes.join("; ")}` : "";
  console.log(`[${name}] model=${model}: ответ за ${secs} с${think}${fixes}`);
}

// ---------------------------------------------------------------------------

function extractOutputText(resp) {
  if (!resp) return "";

  if (typeof resp.output_text === "string" && resp.output_text.trim()) {
    return resp.output_text.trim();
  }

  const out = Array.isArray(resp.output) ? resp.output : [];
  const parts = [];

  for (const item of out) {
    const content = Array.isArray(item?.content) ? item.content : [];
    for (const c of content) {
      if (typeof c?.text === "string") parts.push(c.text);
    }
  }

  return parts.join("\n").trim();
}

/**
 * Почему ответ модели не годится — человеческим языком.
 *
 * Прежние сообщения («GPT did not return JSON») не говорили пользователю
 * ничего: непонятно, виноват сервер, сеть или выбранная модель. Здесь
 * различаются реальные причины, и текст уходит прямо в интерфейс.
 *
 * @param resp   ответ транспорта (уже приведённый к виду Responses API)
 * @param text   извлечённый из него текст
 * @param model  модель, которой отправляли запрос
 * @param what   что ждали от модели: { acc: «граф», gen: «графа» } — роуты
 *               ждут разного, а без этого каждому сообщению доставался граф
 */
function explainBadAnswer(
  resp,
  text,
  model,
  what = { acc: "граф", gen: "графа" },
) {
  const who = model ? `Модель «${model}»` : "Модель";

  const cutByLimit =
    resp?.status === "incomplete" &&
    resp?.incomplete_details?.reason === "max_output_tokens";

  // Рассуждающие модели умеют потратить весь бюджет на размышления и не
  // написать ответа: у DashScope это отдельное поле, у OpenAI — блок reasoning
  // в output без текстового сообщения.
  const reasoningOnly =
    resp?.reasoningOnly === true ||
    (!text &&
      Array.isArray(resp?.output) &&
      resp.output.some((item) => item?.type === "reasoning"));

  if (!text) {
    if (reasoningOnly) {
      return `${who} израсходовала весь запас токенов на размышления и не выдала ответ. Выберите модель попроще или сократите запрос.`;
    }
    if (cutByLimit) {
      return `${who} упёрлась в предел длины ответа и не успела ничего вернуть. Сократите запрос или выберите другую модель.`;
    }
    return `${who} вернула пустой ответ. Попробуйте повторить запрос или выбрать другую модель.`;
  }

  if (cutByLimit) {
    const whose = model ? `модели «${model}»` : "модели";
    return `Ответ ${whose} оборвался на пределе длины — ${what.acc} из него не собрать. Сократите запрос или выберите другую модель.`;
  }

  return `${who} ответила обычным текстом вместо ${what.gen} в формате JSON. Попробуйте повторить запрос или выбрать другую модель.`;
}

/**
 * Первое целое JSON-значение в тексте, начиная с позиции start.
 *
 * Скобки считаем с учётом строк: иначе «}» внутри текста ломает разбор, а
 * жадное регулярное выражение хватало лишнее, если после JSON модель что-то
 * дописывала. Возвращает подстроку или null.
 */
function balancedJsonAt(text, start) {
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === open) depth++;
    else if (ch === close && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/**
 * JSON из ответа модели.
 *
 * Модели без строгой схемы (или те, что её не держат) заворачивают JSON в
 * ```json … ```, предваряют пояснением или дописывают что-то после. Берём
 * первый объект или массив, который действительно разбирается.
 */
function safeJsonParse(text) {
  if (!text) return null;
  const trimmed = String(text).trim();
  try {
    return JSON.parse(trimmed);
  } catch {}

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1];
  if (fenced) {
    try {
      return JSON.parse(fenced.trim());
    } catch {}
  }

  for (let i = 0, tries = 0; i < trimmed.length && tries < 20; i++) {
    const ch = trimmed[i];
    if (ch !== "{" && ch !== "[") continue;
    tries++;
    const block = balancedJsonAt(trimmed, i);
    if (!block) continue;
    try {
      return JSON.parse(block);
    } catch {}
  }
  return null;
}

/**
 * Список источников из ответа модели.
 *
 * По схеме это { items: [...] }, но модель без строгой схемы называет поле
 * по-своему или отдаёт голый массив.
 */
function pickItems(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (!parsed || typeof parsed !== "object" || isSchemaEcho(parsed)) return null;
  for (const key of ["items", "sources", "results", "technology_sources"]) {
    if (Array.isArray(parsed[key])) return parsed[key];
  }
  // Поле назвали по-своему — берём единственный массив записей. Массив строк
  // не годится: так у схемы выглядит required: ["items"].
  const arrays = Object.values(parsed).filter(
    (v) => Array.isArray(v) && v.some((x) => x && typeof x === "object"),
  );
  return arrays.length === 1 ? arrays[0] : null;
}

/**
 * Модель вернула саму схему ответа, а не данные по ней.
 *
 * Так делают малые модели, когда схема есть в промпте: qwen3.6-flash на поиске
 * отдала { "type": "object", "properties": … } вместо источников.
 */
function isSchemaEcho(parsed) {
  return (
    !!parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    parsed.type === "object" &&
    !!parsed.properties &&
    typeof parsed.properties === "object"
  );
}

/**
 * Почему источники не прошли отбор: у скольких нет ссылки, названия или
 * описания технологии. Нужно, чтобы «ни одного источника» не гадать.
 */
function droppedReasons(rawItems) {
  let noUrl = 0;
  let noTitle = 0;
  let noText = 0;
  for (const x of Array.isArray(rawItems) ? rawItems : []) {
    if (!x || typeof x !== "object") {
      noText++;
      continue;
    }
    if (!String(x.url || "").replace(/^URL:\s*/i, "").trim()) noUrl++;
    if (!String(x.title || "").trim()) noTitle++;
    if (!String(x.technology_description || "").trim()) noText++;
  }
  return [
    noUrl && `без ссылки — ${noUrl}`,
    noTitle && `без названия — ${noTitle}`,
    noText && `без описания технологии — ${noText}`,
  ]
    .filter(Boolean)
    .join(", ");
}

function buildSourcesSchema(maxItems) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["items"],
    properties: {
      items: {
        type: "array",
        minItems: 1,
        maxItems,
        items: {
          type: "object",
          additionalProperties: false,
          required: [
            "title",
            "url",
            "access_hint",
            "technology_description",
            "inputs_outputs_hint",
            "evidence_snippets",
          ],
          properties: {
            title: { type: "string" },
            url: { type: "string" },
            access_hint: { type: "string" },
            technology_description: { type: "string" },
            inputs_outputs_hint: { type: "array", items: { type: "string" } },
            evidence_snippets: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
  };
}

/**
 * Ответ поиска пришёл текстом, а не JSON (qwen3.8-flash 2026-11-13: «ответила
 * обычным текстом вместо списка источников»). Повторять поиск — ещё 1–2
 * минуты и тот же риск, поэтому найденное переводим в JSON отдельным коротким
 * запросом без поиска. Адреса — только из списка найденных поиском страниц.
 */
async function searchTextToJson({ client, model, text, searched, maxItems, timeoutMs, name, signal }) {
  const schema = buildSourcesSchema(maxItems);
  const urls = [...new Set(searched)].slice(0, 80);
  const params = withThinking({
    model,
    messages: withSchemaNote(
      [
        {
          role: "system",
          content:
            "Перенеси источники из текста ниже в JSON по схеме: название, URL, описание технологии, входы и выходы, цитаты. URL бери только из списка найденных поиском страниц; источник, адреса которого в списке нет, пропусти. Ничего не добавляй от себя.",
        },
        { role: "user", content: `${text}\n\nНайденные поиском страницы:\n${urls.join("\n")}` },
      ],
      schema,
    ),
    max_tokens: 16000,
    response_format: { type: "json_schema", json_schema: { name: "technology_sources", schema, strict: true } },
  });
  const { resp } = await createChat(client, params, { timeoutMs: Math.min(timeoutMs, 3 * 60 * 1000), name, searchRequired: false, signal });
  return resp.choices?.[0]?.message?.content || "";
}

/**
 * Поиск источников Qwen через Responses API с инструментом web_search.
 *
 * Почему не chat completions с enable_search. Пробы на шлюзе тарифа (Token
 * Plan) 2026-11-13: там поиск подмешивает модели найденный текст, но не
 * адреса страниц, и списка найденного (search_info) шлюз не отдаёт — модель
 * писала адреса сама, отсюда выдуманные DOI и example.com. Responses API с
 * web_search отдаёт список найденных страниц (web_search_call.action.sources),
 * модель видит их адреса и сама строит поисковые запросы, в том числе
 * по-английски: «Самолёт» вверх — Britannica, Airbus, учебник МАИ;
 * «Автомобиль» — Toyota, HowStuffWorks, auto.mail.ru.
 *
 * Потоком — потому что шлюз рвёт ответ через ~30 с (502 «upstream request
 * failed»), а поиск с описаниями идёт 1–3 минуты. Размышления выключены: с
 * ними flash-модель тратила весь лимит ответа на рассуждения.
 *
 * Возвращает ответ в виде Responses API + searched_urls — адреса всех
 * страниц, найденных поиском: по ним сервер выбрасывает источники с
 * выдуманными адресами (routes/step/utils/verifySources.js).
 */
async function qwenResponsesSearch({ client, model, prompt, brief, query, maxItems, timeoutMs, name, signal }) {
  const t0 = Date.now();
  const schema = buildSourcesSchema(maxItems);
  const instructions = [
    // brief — короткая задача поиска (stepSearchBrief); без неё — промпт,
    // как его прислали (правленый в окне построения).
    brief || prompt,
    // Модель делала до 27 поисков подряд, добывая текст страниц (2026-11-13:
    // до 5 минут и 665 тыс. токенов на поиск): текст сервер берёт сам.
    "ПОИСК. Сделай 1–3 поисковых запроса (по-русски и по-английски) и остановись. URL — только страниц, найденных поиском в этом запросе.",
    "ФОРМАТ ОТВЕТА. Ниже — JSON Schema: описание формата, а НЕ ответ. Верни один JSON-объект с данными, заполненный по ней, без пояснений вне JSON.\n" +
      JSON.stringify(schema),
  ].join("\n\n");
  const final = await createResponses(
    client,
    {
      model,
      instructions,
      input: query,
      tools: [{ type: "web_search" }],
      // Искать обязательно: без этого qwen3.7-plus без размышлений
      // (2026-11-13) отвечала по памяти, и адреса снова были выдуманы.
      tool_choice: "required",
      text: { format: { type: "json_schema", name: "technology_sources", strict: true, schema } },
      max_output_tokens: 16000,
      enable_thinking: false,
      stream: true,
    },
    {
      timeoutMs,
      signal,
      async read(stream) {
        let final = null;
        for await (const ev of stream) {
          if (/^response\.(completed|incomplete|failed)$/.test(ev?.type)) final = ev.response;
        }
        return final;
      },
    },
  );
  if (!final) throw new Error("поиск не вернул итог");
  if (final.status === "failed") throw new Error("поиск не удался");
  const searched = [];
  const queries = [];
  for (const it of final.output || []) {
    if (it?.type !== "web_search_call") continue;
    if (it.action?.query) queries.push(it.action.query);
    for (const src of it.action?.sources || []) if (src?.url) searched.push(src.url);
  }
  // Текст — только из сообщения модели: в размышлениях бывают свои скобки.
  let text = (final.output || [])
    .filter((it) => it?.type === "message")
    .flatMap((it) => it.content || [])
    .map((c) => c?.text || "")
    .join("");
  const fixes = [];
  if (searched.length && !pickItems(safeJsonParse(text))?.length && text.trim()) {
    try {
      const json = await searchTextToJson({ client, model, text, searched, maxItems, timeoutMs, name, signal });
      if (pickItems(safeJsonParse(json))?.length) {
        text = json;
        fixes.push("ответ поиска пришёл текстом — переведён в JSON без повторного поиска");
      }
    } catch (e) {
      if (isProviderLimitError(e) || signal?.aborted || isAborted(e)) throw e;
      logApiError(name, "перевод ответа поиска в JSON не удался", e);
    }
  }
  // Поиска не было — адреса из ответа модель взяла из памяти; пусть лучше
  // сработает прежний поиск со всеми его проверками.
  if (!searched.length) throw new Error("модель не выполнила поиск");
  const ms = Date.now() - t0;
  console.log(
    `[${name}] model=${model}: поиск (Responses API) за ${(ms / 1000).toFixed(1)} с, запросов ${queries.length}, найдено страниц ${searched.length}`,
  );
  return {
    ...final,
    output_text: text,
    searched_urls: searched,
    ai: {
      model,
      ms,
      fixes,
      searchQueries: queries,
      usage: final.usage ?? null,
    },
  };
}

/**
 * Поиск источников с веб-поиском модели.
 *
 * query — короткий поисковый запрос о продукте. Если он есть, инструкции
 * (prompt) уходят системным сообщением, а запрос — сообщением пользователя.
 * Почему: DashScope строит поисковые запросы из сообщения пользователя, и
 * когда туда уходил весь промпт на 9 тысяч знаков, поиск искал по нашим
 * правилам («LLM-readable», «open html», «без логина»): на «Самолёт» вверх
 * 2026-11-13 он нашёл AOSP, ядро Linux и GitHub Trending.
 */
async function callOpenAIResponses({
  prompt,
  brief,
  query,
  maxItems,
  provider,
  model,
  timeoutMs = 35 * 60 * 1000,
  allowedDomains,
  signal,
}) {
  const { client, defaultModel, name } = getClient(provider);
  const isQwen = name === "qwen";

  const effectiveModel = model || defaultModel;

  // Поиск шага (есть query) — через Responses API с web_search; не вышло —
  // прежний поиск chat completions ниже. QWEN_SEARCH_MODE=chat — сразу он.
  const searchFixes = [];
  if (isQwen && query && String(process.env.QWEN_SEARCH_MODE || "responses").toLowerCase() !== "chat") {
    const searchModel = process.env.QWEN_SEARCH_MODEL || effectiveModel;
    try {
      return await qwenResponsesSearch({ client, model: searchModel, prompt, brief, query, maxItems, timeoutMs, name, signal });
    } catch (err) {
      if (isProviderLimitError(err) || signal?.aborted) throw err;
      logApiError(name, "поиск через Responses API не удался, пробую обычный поиск", err);
      searchFixes.push("поиск со списком найденных страниц не удался — обычный поиск");
    }
  }

  if (isQwen) {
    if (allowedDomains?.length) {
      console.log(
        `[${name}] allowedDomains не поддерживается провайдером (enable_search), игнорирую:`,
        allowedDomains,
      );
    }
    const chatParams = withThinking({
      model: effectiveModel,
      messages: withSchemaNote(
        ensureJsonMention(
          query
            ? [
                { role: "system", content: prompt },
                { role: "user", content: query },
              ]
            : [{ role: "user", content: prompt }],
        ),
        buildSourcesSchema(maxItems),
      ),
      max_tokens: 16000,
      enable_search: true,
      search_options: searchOptions(),
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "technology_sources",
          schema: buildSourcesSchema(maxItems),
          strict: true,
        },
      },
    });

    console.log(
      `[${name}] sending chat.completions request, model=${effectiveModel}`,
    );

    try {
      const { resp, fixes, ms } = await createChat(client, chatParams, {
        timeoutMs,
        name,
        searchRequired: true,
        signal,
      });
      const allFixes = [...searchFixes, ...fixes];
      const out = chatToResponsesFormat(resp, { model: effectiveModel, fixes: allFixes, ms });
      logDone(name, effectiveModel, { fixes: allFixes, ms }, out);
      return out;
    } catch (err) {
      if (isProviderLimitError(err) || signal?.aborted || isAborted(err)) throw err;
      logApiError(name, "callOpenAIResponses", err);
      throw new Error(
        describeApiError(err, effectiveModel, { timeoutMs, searchRequired: true }),
      );
    }
  }

  // OpenAI — Responses API
  const params = {
    model: effectiveModel,
    ...(query ? { instructions: prompt, input: query } : { input: prompt }),
    tools: [
      {
        type: "web_search",
        search_context_size: "medium",
        ...(allowedDomains?.length
          ? { filters: { allowed_domains: allowedDomains } }
          : {}),
      },
    ],
    tool_choice: "auto",
    parallel_tool_calls: false,
    max_tool_calls: 8,
    include: ["web_search_call.action.sources"],
    reasoning: { effort: "low" },
    truncation: "auto",
    max_output_tokens: 16000,
    text: {
      format: {
        type: "json_schema",
        name: "technology_sources",
        strict: true,
        schema: buildSourcesSchema(maxItems),
      },
    },
  };

  console.log(
    `[${name}] sending responses request, model=${effectiveModel}` +
      (allowedDomains?.length
        ? `, allowed_domains=[${allowedDomains.join(", ")}]`
        : ""),
  );

  try {
    return await createResponses(client, params, { timeoutMs, signal });
  } catch (err) {
    if (isProviderLimitError(err) || signal?.aborted || isAborted(err)) throw err;
    logApiError(name, "callOpenAIResponses", err);
    throw new Error(
      describeApiError(err, effectiveModel, { timeoutMs, searchRequired: true }),
    );
  }
}

/**
 * Запрос к модели как есть: payload в формате Responses API.
 *
 * signal (AbortSignal) обрывает запрос — так фоновый расчёт отменяют, не
 * дожидаясь ответа модели. searchRequired — без веб-поиска запрос не имеет
 * смысла: модель, которая не умеет искать, — ошибка, а не тихий ответ без
 * поиска.
 */
async function callOpenAIResponsesRaw({
  payload,
  timeoutMs = 10 * 60 * 1000,
  provider,
  model,
  signal,
  searchRequired = false,
}) {
  const { client, defaultModel, name } = getClient(provider);
  const isQwen = name === "qwen";

  // payload.model роуты задают хардкодом ("gpt-5-mini") — это дефолт OpenAI.
  // Для другого провайдера такое имя модели бессмысленно (DashScope ответит
  // AccessDenied), поэтому подставляем дефолт самого провайдера.
  const effectiveModel =
    model || (name === "openai" ? payload.model : null) || defaultModel;

  if (isQwen) {
    const chatParams = withThinking(
      responsesToChatParams({
        ...payload,
        model: effectiveModel,
      }),
    );

    console.log(
      `[${name}] sending chat.completions (raw) request, model=${effectiveModel}`,
    );

    try {
      const { resp, fixes, ms } = await createChat(client, chatParams, {
        timeoutMs,
        name,
        signal,
        searchRequired,
      });
      const out = chatToResponsesFormat(resp, { model: effectiveModel, fixes, ms });
      logDone(name, effectiveModel, { fixes, ms }, out);
      return out;
    } catch (err) {
      if (isProviderLimitError(err)) throw err;
      if (signal?.aborted || isAborted(err)) {
        console.log(`[${name}] callOpenAIResponsesRaw: запрос отменён`);
        throw err;
      }
      logApiError(name, "callOpenAIResponsesRaw", err);
      throw new Error(describeApiError(err, effectiveModel, { timeoutMs, searchRequired }));
    }
  }

  // OpenAI — Responses API
  const effectivePayload = {
    ...payload,
    model: effectiveModel,
  };

  console.log(
    `[${name}] sending responses (raw) request, model=${effectiveModel}`,
  );

  try {
    return await createResponses(client, effectivePayload, { timeoutMs, signal });
  } catch (err) {
    if (isProviderLimitError(err)) throw err;
    if (signal?.aborted || isAborted(err)) {
      console.log(`[${name}] callOpenAIResponsesRaw: запрос отменён`);
      throw err;
    }
    logApiError(name, "callOpenAIResponsesRaw", err);
    throw new Error(describeApiError(err, effectiveModel, { timeoutMs, searchRequired }));
  }
}

/**
 * Chat Completions с инструментами — для чата в графе (routes/chat/).
 * В отличие от callOpenAIResponsesRaw отдаёт сообщение модели целиком, с
 * вызовами инструментов (tool_calls): обёртка Responses их теряет.
 *
 * DashScope — с теми же поправками, что у шагов (размышления выключены,
 * параметры под модель, повтор при сбое). Шлюз тарифа инструменты понимает
 * (scripts/chat-tools-probe.js, 19.11: qwen3.8-flash, deepseek-v4.1-flash).
 *
 * @returns { message, usage, model, ms, fixes }
 */
async function callChatTools({ messages, tools, toolChoice = "auto", provider, model, timeoutMs = 3 * 60 * 1000, signal, maxTokens = 4000 }) {
  const { client, defaultModel, name } = getClient(provider);
  const effectiveModel = model || defaultModel;
  const base = { model: effectiveModel, messages, max_tokens: maxTokens };
  if (tools?.length) {
    base.tools = tools;
    base.tool_choice = toolChoice;
  }
  // OpenAI enable_thinking не знает и отвергает; DashScope — выключаем.
  const params = name === "qwen" ? withThinking(base) : base;
  try {
    const { resp, fixes, ms } = await createChat(client, params, { timeoutMs, name, signal });
    const choice = resp.choices?.[0];
    return {
      message: choice?.message ?? { role: "assistant", content: "" },
      // «length» — ответ упёрся в max_tokens и оборван.
      finishReason: choice?.finish_reason ?? null,
      usage: resp.usage ?? null,
      model: resp.model || effectiveModel,
      ms,
      fixes,
    };
  } catch (err) {
    if (isProviderLimitError(err) || signal?.aborted || isAborted(err)) throw err;
    logApiError(name, "callChatTools", err);
    throw new Error(describeApiError(err, effectiveModel, { timeoutMs }));
  }
}

function normalizeUrl(raw) {
  let url = String(raw || "").trim();

  url = url.replace(/^URL:\s*/i, "");
  url = url.replace(/[)\],.;]+$/g, "");

  if (!url) return "";

  if (!/^https?:\/\//i.test(url)) {
    if (url.startsWith("//")) url = "https:" + url;
    else url = "https://" + url.replace(/^\/+/, "");
  }
  return url;
}

function normalizeAndFilterItems(items) {
  if (!Array.isArray(items)) return [];

  // Поле под другим именем: в потоковом режиме Responses API схема
  // соблюдается нестрого — qwen3.7-plus 2026-11-13 написала
  // «technological_description» вместо «technology_description».
  const field = (x, ...keys) => keys.map((k) => x?.[k]).find((v) => v != null && v !== "");
  const strings = (v) => (Array.isArray(v) ? v.map((s) => String(s || "").trim()).filter(Boolean) : []);
  return items
    .map((x) => ({
      title: String(x?.title || "").trim(),
      url: normalizeUrl(x?.url),
      access_hint: String(x?.access_hint || "").trim(),
      technology_description: String(
        field(x, "technology_description", "technological_description", "description") || "",
      ).trim(),
      inputs_outputs_hint: strings(field(x, "inputs_outputs_hint", "inputs_outputs")),
      evidence_snippets: strings(field(x, "evidence_snippets", "evidence")),
    }))
    .filter(
      (x) => x.url.startsWith("http") && x.title && x.technology_description,
    );
}

/**
 * Первые max источников, у которых есть текст технологии, и сами тексты.
 *
 * Сперва отбираем источники с текстом, потом берём первые max — не наоборот.
 * Раньше брались первые max как есть, и если это были записи из сохранённого
 * графа (там у источника только название и ссылка), обобщение отказывало
 * «Need at least 1 technology_description block», хотя шестой и дальше
 * источники текст имели.
 *
 * PDF из локальной базы (origin: "local") идут первыми: их загрузил заказчик,
 * и у них приоритет над найденным в сети. Порядок внутри групп — как пришёл.
 */
function pickTechnologyBlocksFromSources(sources, max = 5) {
  const withText = Array.isArray(sources)
    ? sources.filter((s) => String(s?.technology_description || "").trim())
    : [];
  // Источник из базы узнаём и по адресу: в графе, сохранённом облегчённым,
  // пометки origin может не быть.
  const isLocal = (s) =>
    s?.origin === "local" || String(s?.url || "").startsWith("local-sources/");
  const ordered = [...withText.filter(isLocal), ...withText.filter((s) => !isLocal(s))];
  const picked = ordered.slice(0, max);
  const blocks = picked.map((s) => String(s.technology_description).trim());
  return { picked, blocks };
}

module.exports = {
  extractOutputText,
  explainBadAnswer,
  safeJsonParse,
  pickItems,
  isSchemaEcho,
  droppedReasons,
  callOpenAIResponses,
  callOpenAIResponsesRaw,
  normalizeAndFilterItems,
  pickTechnologyBlocksFromSources,
  getClient,
  callChatTools,
  // для проверок: как транспорт чинит запрос и что говорит пользователю
  paramFix,
  describeApiError,
};
