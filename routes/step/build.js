// routes/step/build.js
//
// POST /gpt/step/build — преобразовать Markdown описания одного шага
// (techText = aggregated_markdown от /gpt/step/aggregate) в StepChainApiStep.
//
// После основного вызова делается быстрый второй вызов для оценки
// достаточности источников для новых продуктов шага.

const { sufficiencyOf } = require("./utils/aggregateSufficiency");
const express = require("express");
const router = express.Router();

const {
  callOpenAIResponsesRaw,
  extractOutputText,
  explainBadAnswer,
  safeJsonParse,
} = require("../sources/utils");

/** Что ждали от модели — для текста ошибки. */
const { withoutProspective } = require("../local-sources/utils/prospective");

const STEP_ANSWER = { acc: "шаг", gen: "шага" };

// Общие названия деталей («Двигатель», «Шасси») — routes/shared/genericParts.js.
const { isGenericPart } = require("../shared/genericParts");
const { splitProductList } = require("./utils/productList");
const { identify } = require("../industry/utils/synonyms");

/**
 * Шаг из ответа модели: без строгой схемы модель порой заворачивает его в
 * { "step": {…} } или { "StepChainApiStep": {…} }.
 */
function unwrapStep(parsed) {
  if (!parsed || typeof parsed !== "object" || parsed.transformation) {
    return parsed;
  }
  const inner = Object.values(parsed).filter(
    (v) => v && typeof v === "object" && !Array.isArray(v) && v.transformation,
  );
  return inner.length === 1 ? inner[0] : parsed;
}

// ---------- heartbeat ----------
function startAntiIdle(res, req, { heartbeatMs = 15000 } = {}) {
  let aborted = false;

  res.status(200);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  try {
    res.write(" ");
  } catch {}

  const hb = setInterval(() => {
    if (res.writableEnded) return;
    try {
      res.write(" \n");
    } catch {}
  }, heartbeatMs);

  const stop = () => clearInterval(hb);
  req.on("aborted", () => {
    aborted = true;
    stop();
  });
  res.on("close", () => {
    if (!res.writableEnded) {
      aborted = true;
      stop();
    }
  });

  return {
    stop,
    get aborted() {
      return aborted;
    },
  };
}

// ---------- json_schema для StepChainApiStep ----------
function buildStepSchema() {
  const productSchema = {
    type: "object",
    additionalProperties: false,
    // Отрасль и назначение обязательны по той же причине, что и у
    // преобразования: необязательное поле модель пропускает через раз, и в
    // карточке выходил бы пробел через строку.
    required: ["name", "description", "industry", "mainPurpose"],
    properties: {
      name: { type: "string" },
      description: { type: "string" },
      /** Отрасль, к которой относится продукт: «Нефтехимия». */
      industry: { type: "string" },
      /** Для чего продукт нужен — одним предложением. */
      mainPurpose: { type: "string" },
    },
  };

  return {
    type: "object",
    additionalProperties: false,
    required: ["transformation", "inputProducts", "outputProducts", "byproducts"],
    properties: {
      transformation: {
        type: "object",
        additionalProperties: false,
        // Отрасль и назначение обязательны в схеме: необязательное поле модель
        // пропускает через раз, и в карточке выходил бы пробел через строку.
        required: ["name", "description", "industry", "mainPurpose", "notes"],
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          /** Отрасль, к которой относится процесс: «Нефтепереработка (НПЗ)». */
          industry: { type: "string" },
          /** Главная производственная функция процесса, одним предложением. */
          mainPurpose: { type: "string" },
          /**
           * Оговорки к шагу: чем набор может отличаться, что бывает
           * необязательным. Список, а не абзац: в превью это пункты, и
           * разбивать сплошной текст на них пришлось бы угадыванием.
           * Сказать нечего — пустой массив, это законный ответ.
           */
          notes: {
            type: "array",
            items: { type: "string" },
          },
        },
      },
      inputProducts: {
        type: "array",
        minItems: 1,
        items: productSchema,
      },
      outputProducts: {
        type: "array",
        minItems: 1,
        items: productSchema,
      },
      /**
       * Побочные продукты того же преобразования (метанол переэтерификации,
       * фенол поликонденсации в расплаве). Нет — пустой массив.
       */
      byproducts: {
        type: "array",
        items: productSchema,
      },
    },
  };
}

// ---------- json_schema для проверки достаточности источников ----------
function buildSufficiencySchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["insufficient"],
    properties: {
      insufficient: {
        type: "array",
        items: { type: "string" },
      },
    },
  };
}

const STEP_BUILD_SYSTEM = `Ты — парсер производственных шагов. На вход тебе дают Markdown-описание ОДНОГО производственного шага (раскрываемый продукт, что из чего производят, краткая формула, описание шага) и список уже существующих продуктов в графе.

Твоя задача — вернуть СТРОГО JSON по прикреплённому json_schema, который описывает один шаг цепочки в формате:
{
  transformation: { name, description, industry, mainPurpose, notes },
  inputProducts: [{ name, description, industry, mainPurpose }, ...],
  outputProducts: [{ name, description, industry, mainPurpose }, ...],
  byproducts: [{ name, description, industry, mainPurpose }, ...],
}

Правила размещения input/output (безусловные):
- outputProducts — это то, ЧТО производят на этом шаге. Всегда берётся из секции «Что производят» Markdown (это раскрываемый целевой продукт).
- inputProducts — это то, ИЗ ЧЕГО производят (feedstock/сырьё). Всегда берётся из секции «Из чего производят» Markdown.
- byproducts — побочные продукты шага. Всегда берётся из секции «Побочные продукты» Markdown; нет секции или там [] — пустой массив. Побочные продукты не переносятся в outputProducts, а продукты из «Что производят» — в byproducts. Не придумывай побочных продуктов, которых нет в Markdown.
- Агрегат всегда возвращает шаг в формате «целевой продукт ← сырьё», поэтому направление построения цепочки на размещение input/output не влияет.

Остальные правила:
- transformation.name — короткое название технологического перехода (например: «Синтез аммиака», «Паровая конверсия метана», «Крекинг»). Бери его из Markdown: из «Краткой формулы шага» или «Описания», нормализуй до короткого имени.
- transformation.description — 1–3 предложения о процессе; можно взять сжатое «Описание».
- transformation.industry — производственная отрасль, к которой относится технологический процесс. Укажи кратко, в 1–3 словах.
- transformation.mainPurpose — основное назначение технологического процесса. Одним кратким предложением опиши его главную производственную функцию и основной результат, без перечисления стадий, оборудования и деталей технологии.
- transformation.notes — оговорки к шагу: чем набор входов или выходов может отличаться на практике, что бывает необязательным, какие стадии могут добавляться. Короткими пунктами, 0–4 штуки, каждый — одно предложение. Пиши только то, что следует из Markdown; НЕ ПРИДУМЫВАЙ оговорок ради заполнения поля. Сказать нечего — верни пустой массив, это правильный ответ. Не дублируй здесь description и mainPurpose.
- Имена продуктов — короткие, рыночно-понятные, на русском (латиница только для химических формул).
- Продукт — форма или изделие из материала (плёнки, нити, волокна, листы, трубы, гранулы, ткани, покрытия): назови и материал, когда он ясен из шага, — «Плёнки полиамидные», а не «Плёнки»; «Нити полиамидные технические», а не «Технические нити». Общее название не отличает продукт от таких же из другого материала, и по нему продукт не найти в реестре и классификаторах.
- description каждого продукта — 1 короткое предложение (если в Markdown нет прямого описания, напиши максимально общее нейтральное).
- industry каждого продукта — отрасль, к которой продукт относится, в 1–3 словах. Это отрасль САМОГО ПРОДУКТА, а не того шага, где он встретился: пропан остаётся продуктом газопереработки и тогда, когда шаг относится к нефтехимии.
- mainPurpose каждого продукта — для чего продукт нужен, одним кратким предложением: основное применение или роль в производстве. Не пересказывай тут description.
- Не добавляй полей, которых нет в схеме.
- Не используй внешние знания — только данные из Markdown и списка existingProducts.
- Если в Markdown вместо шага написано только "needs-sources" — всё равно верни ОСМЫСЛЕННЫЙ JSON по схеме, используя только целевой продукт (в этом случае другое поле оставь максимально бедным, но непустым).
- outputProducts и inputProducts не должны быть пустыми массивами.

КРИТИЧЕСКИ ВАЖНОЕ ПРАВИЛО ИМЕНОВАНИЯ:
- Перед тем как назвать продукт, ОБЯЗАТЕЛЬНО проверь список existingProducts.
- Если продукт семантически совпадает с одним из existingProducts (тот же материал/вещество, возможно с уточнением в скобках или чуть иной формулировкой), ИСПОЛЬЗУЙ ТОЧНО ТО ИМЯ, которое указано в existingProducts. Не придумывай вариации.
- Примеры совпадений: «Природный газ» = «Природный газ (метан)» = «Природный газ (метановая фракция)» — используй то, что в existingProducts.
- Если точного или семантического совпадения нет — дай короткое рыночно-понятное название.
`;

const normalize = (s) =>
  String(s || "").toLowerCase().replace(/ё/g, "е").trim().replace(/\s+/g, " ");

const EMPTY_LIST_WORDS =
  /^(?:—|–|-|нет|нет данных|не найден[оаы]?|не указан[оаы]?|отсутству\w*)\.?$/i;

/**
 * Обобщение не нашло продуктов шага: у шага «вниз» пусто «Что производят», у
 * шага «вверх» — «Из чего производят». Промпты обобщения так и пишут («[]»),
 * когда в источниках нет нужной связи. Схема шага требует непустых списков, и
 * модель построения придумала бы продукты сама — поэтому такой шаг не строим.
 * Смотрим основной вариант (до «Альтернатив»); поля нет вовсе — не решаем.
 * То же проверяет клиент (stepFarSideEmpty в parseAlternatives.ts).
 */
function farSideEmpty(techText, direction) {
  const text = String(techText || "");
  const altAt = text.search(/^#{1,2}\s*Альтернатив/m);
  const main = altAt > 0 ? text.slice(0, altAt) : text;
  const label = direction === "up" ? "Из чего производят" : "Что производят";
  const m = new RegExp(`\\*\\*${label}:\\*\\*([^\\n]*)`).exec(main);
  if (!m) return false;
  const inner = m[1]
    .trim()
    .replace(/^\[/, "")
    .replace(/\]\.?$/, "")
    .trim();
  return inner === "" || EMPTY_LIST_WORDS.test(inner);
}

// Деление списка — routes/step/utils/productList.js («Нейлон 6,6» — одно название).

/**
 * Продукты поля `label` основного варианта текста. Пусто — поля нет или оно
 * пустое.
 */
function listedInMain(techText, label) {
  const text = String(techText || "");
  const altAt = text.search(/^#{1,2}\s*Альтернатив/m);
  const main = altAt > 0 ? text.slice(0, altAt) : text;
  const m = new RegExp(`\\*\\*${label}:\\*\\*([^\\n]*)`).exec(main);
  if (!m) return [];
  const inner = bracketBody(m[1]);
  if (!inner || EMPTY_LIST_WORDS.test(inner)) return [];
  return splitProductList(inner);
}

/**
 * Содержимое списка «[…]» в начале строки — до парной скобки: хвост вроде
 * «[] — нет» или «[Фенол] (выделяется)» в список не попадает. Без скобок —
 * строка целиком.
 */
function bracketBody(raw) {
  const s = String(raw || "").trim();
  if (!s.startsWith("[")) return s.replace(/\]\.?$/, "").trim();
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "[") depth += 1;
    if (s[i] === "]") depth -= 1;
    if (depth === 0) return s.slice(1, i).trim();
  }
  return s.slice(1).trim();
}

/**
 * Продукты дальней стороны основного варианта текста: у шага «вниз» —
 * «Что производят», у шага «вверх» — «Из чего производят». Пусто — поля нет
 * или оно пустое (тогда шаг и не строится, см. farSideEmpty).
 */
function farSideListed(techText, direction) {
  return listedInMain(
    techText,
    direction === "up" ? "Из чего производят" : "Что производят",
  );
}

/**
 * Продукты ближней стороны основного варианта: у шага «вниз» — «Из чего
 * производят» (раскрываемый продукт и второе сырьё), у шага «вверх» — «Что
 * производят».
 */
function nearSideListed(techText, direction) {
  return listedInMain(
    techText,
    direction === "up" ? "Что производят" : "Из чего производят",
  );
}

/**
 * Не побочные продукты, хотя модель порой их так называет: вода, энергия и
 * безымянные отходы — не узлы графа. Сравнивается название без уточнения в
 * скобках, в нижнем регистре.
 */
const NOT_A_BYPRODUCT =
  /^(?:вода|водяной пар|пар|тепло|теплота|энергия|электроэнергия|отходы|сточные воды|выбросы|отходящие газы|примеси|остатки)$/;

function buildStepBuildUserPrompt({ productName, techText, existingProducts }) {
  const existingList =
    existingProducts.length > 0 ? existingProducts.join(", ") : "(нет)";

  return `Целевой (раскрываемый) продукт: ${productName}
Существующие продукты в графе: ${existingList}

Markdown одного шага:
---
${techText}
---

Напоминание о размещении:
- outputProducts = «Что производят» (целевой продукт).
- inputProducts  = «Из чего производят» (сырьё).
- byproducts     = «Побочные продукты» (нет — пустой массив).
outputProducts и inputProducts должны быть непустыми.

ОБЯЗАТЕЛЬНО: для каждого продукта проверь список «Существующие продукты в графе». Если продукт по смыслу совпадает с любым из них (даже если формулировка чуть отличается, или в скобках указано уточнение, или регистр другой), используй ТОЧНО ТО ИМЯ из списка. Не создавай новое имя, если существующее подходит.

Верни СТРОГО JSON по прикреплённому json_schema. Никакого свободного текста вне JSON.`;
}

const SUFFICIENCY_CHECK_SYSTEM = `Ты — строгий аналитик достаточности источников для ПОШАГОВОГО построения производственной цепочки.

Только что построен один шаг: от РОДИТЕЛЬСКОГО продукта через преобразование получены новые (дочерние) продукты. Источники, которые тебе даны, подбирались под РОДИТЕЛЯ — для построения этого шага. Для КАЖДОГО дочернего продукта надо решить: можно ли из ЭТИХ ЖЕ источников построить его СЛЕДУЮЩИЙ шаг цепочки — или для него нужен отдельный (новый) поиск источников.

Тебе дают: направление построения, родительский продукт, преобразование шага, список дочерних продуктов (с описаниями) и тексты источников (technology_description).

«Источников ДОСТАТОЧНО» для дочернего продукта P — только если СТРОГО (хотя бы один источник):
- направление DOWN: есть конкретное описание СЛЕДУЮЩЕГО передела, где P является СЫРЬЁМ/входом и из него получают ДРУГОЙ продукт (процесс/стадии) — т.е. «X производят из P»;
- направление UP: есть конкретное описание, ИЗ ЧЕГО производят P (feedstock + процесс), позволяющее раскрыть P дальше вверх.

ТИПИЧНАЯ ОШИБКА (не допускай её): счесть достаточными источники, которые описывают только
- процесс РОДИТЕЛЯ (текущий шаг «родитель → дети», которым P только что получен), или
- свойства/применение P без его следующего передела.
Такие источники НЕ покрывают следующий шаг для P — продукт идёт в "insufficient".

Также НЕдостаточно, если источники описывают другой продукт, а не сам P.

ПРАВИЛО ПЕТЛИ (главное в этой задаче). Тебе дают РОДОСЛОВНУЮ — список продуктов-предков, уже стоящих в цепочке ВЫШЕ дочернего продукта (от корня до родителя включительно). forward-описание засчитывается ТОЛЬКО если следующий передел продукта P ведёт к продукту, которого НЕТ в родословной (новое направление цепочки). Если по источникам единственный следующий передел P производит продукт, который УЖЕ есть в родословной (P семантически превращается обратно в своего предка — например «товарный полиэтилен снова уходит на пиролиз в пиролизное масло», а «Пиролизное масло» уже в родословной) — это замкнёт ЦИКЛ. Такое описание НЕ засчитывается, и P идёт в insufficient: для него нужен отдельный поиск источников, чтобы найти НОВОЕ направление передела.
ВАЖНО: производство продукта, которого НЕТ в родословной, засчитывается как достаточное — даже если такой продукт уже существует где-то в графе (это законное схождение ветвей, а не петля). Сопоставляй с родословной СЕМАНТИЧЕСКИ (по сути вещества), а не по точному написанию.

Если по продукту нет явного forward-описания (или единственное forward-описание замыкает петлю на предка) — он НЕдостаточен. Сомневаешься — считай НЕдостаточным (лучше добрать источники, чем молча замкнуть цепочку в цикл).

Верни СТРОГО JSON по схеме: { "insufficient": ["продукт", ...] }. Если для ВСЕХ продуктов есть forward-описание — { "insufficient": [] }. В поле insufficient верни ТОЛЬКО НАЗВАНИЕ продукта (часть строки до « — »), без описания.`;

function buildSufficiencyPrompt({
  newProducts,
  sourcesDescriptions,
  direction,
  parentProduct,
  transformationName,
  ancestorProducts = [],
}) {
  const dirText =
    direction === "up"
      ? "UP — для каждого дочернего продукта нужно описание, ИЗ ЧЕГО его производят (следующий шаг вверх)."
      : "DOWN — для каждого дочернего продукта нужно описание, что производят ИЗ него (следующий шаг вниз).";
  const productsText = newProducts
    .map((p) =>
      p.description ? `- ${p.name} — ${p.description}` : `- ${p.name}`,
    )
    .join("\n");
  const ancestorList =
    ancestorProducts.length > 0
      ? ancestorProducts.map((a) => `- ${a}`).join("\n")
      : "(пусто — это первый шаг цепочки, петля невозможна)";
  return `Направление построения: ${dirText}

Контекст построенного шага:
- Родительский продукт (источники подбирались под него): «${parentProduct}»
- Преобразование шага: «${transformationName}»

Родословная (продукты-предки ВЫШЕ по цепочке — следующий передел дочернего продукта НЕ должен вести обратно к ним, иначе это петля):
${ancestorList}

Дочерние продукты для проверки:
${productsText}

Имеющиеся источники (technology_description):
${sourcesDescriptions.map((d, i) => `--- Источник ${i + 1} ---\n${d}`).join("\n\n")}

Для КАЖДОГО дочернего продукта реши строго: есть ли в источниках КОНКРЕТНОЕ описание его СЛЕДУЮЩЕГО передела в указанном направлении, ведущего к продукту ВНЕ родословной? Описание текущего шага («${parentProduct}» → дети) или процесса родителя НЕ считается. Если единственный следующий передел ведёт обратно к продукту из родословной (петля) — продукт в "insufficient". Если forward-описания нет вовсе — тоже в "insufficient". Сомнения — в "insufficient".

Верни СТРОГО JSON по прикреплённому json_schema.`;
}

// Ответ проверки достаточности может прийти как «Имя — описание» (LLM эхом
// возвращает строку из списка дочерних продуктов). Маппим обратно на
// КАНОНИЧЕСКОЕ имя продукта из newProductObjs, чтобы клиент сопоставил его с
// метками узлов графа (точным normalizeProductName) и показал плашку «нужны
// свежие источники». Без этого «Олефины (C2–C4) — Лёгкие газы…» не совпадёт с
// узлом «Олефины (C2–C4)», и маркер не выставится.
function canonicalizeInsufficient(entries, newProductObjs) {
  const norm = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/ё/g, "е")
      .trim()
      .replace(/\s+/g, " ");
  // Длинные имена первыми — более специфичное имя выигрывает у короткого префикса.
  const cands = [...newProductObjs].sort(
    (a, b) => (b.name || "").length - (a.name || "").length,
  );
  const out = new Set();
  for (const raw of entries) {
    const e = String(raw || "").trim();
    if (!e) continue;
    const m =
      cands.find((p) => p.name === e) ||
      cands.find((p) => p.name && e.startsWith(p.name)) ||
      cands.find((p) => p.name && norm(e).startsWith(norm(p.name)));
    out.add(m ? m.name : e);
  }
  return [...out];
}

router.post("/gpt/step/build", async (req, res) => {
  const t0 = Date.now();

  // ---------- валидация ----------
  const productName = String(req.body?.productName || "").trim();
  const direction = req.body?.direction === "up" ? "up" : "down";
  const techText = String(req.body?.techText || "").trim();
  const existingProducts = Array.isArray(req.body?.existingProducts)
    ? req.body.existingProducts
        .map((s) => String(s || "").trim())
        .filter(Boolean)
    : [];
  // Родословная раскрываемого продукта (предки по цепочке + он сам). Нужна
  // проверке достаточности: forward-передел нового ребёнка НЕ должен вести
  // обратно к предку (это замкнуло бы цикл).
  const ancestorProducts = Array.isArray(req.body?.ancestorProducts)
    ? req.body.ancestorProducts
        .map((s) => String(s || "").trim())
        .filter(Boolean)
    : [];
  // Без разделов о перспективных технологиях (см. prospective.js).
  const existingSources = withoutProspective(req.body?.existingSources);
  const customSystemPrompt = req.body?.customSystemPrompt
    ? String(req.body.customSystemPrompt).trim()
    : null;
  const provider = req.body?.provider
    ? String(req.body.provider).trim()
    : undefined;
  const model = req.body?.model ? String(req.body.model).trim() : undefined;

  if (!productName) {
    return res
      .status(400)
      .json({ success: false, error: "productName is required" });
  }
  if (!techText) {
    return res
      .status(400)
      .json({ success: false, error: "techText is required" });
  }

  const sufficiency = sufficiencyOf(techText);
  const partial = sufficiency === "partial";
  const documented = partial ? {
    inputs: listedInMain(techText, "Из чего производят"),
    outputs: listedInMain(techText, "Что производят"),
    byproducts: listedInMain(techText, "Побочные продукты"),
  } : null;
  const anchor = normalize(productName);
  const near = direction === "up" ? documented?.outputs : documented?.inputs;
  const far = direction === "up" ? documented?.inputs : documented?.outputs;
  const anchorSubstance = partial && identify(productName)?.canon;
  const documentedLink = near?.some((name) => normalize(name) === anchor) &&
    far?.some((name) => normalize(name) !== anchor &&
      (!anchorSubstance || identify(name)?.canon !== anchorSubstance));
  if (sufficiency === "unresolved" || (partial && !documentedLink)) {
    return res.status(422).json({
      success: false,
      sufficiency,
      error: "Обобщение не подтверждает связь раскрываемого продукта с другим продуктом. Дополните источники и повторите обобщение.",
    });
  }

  if (farSideEmpty(techText, direction)) {
    return res.status(422).json({
      success: false,
      error:
        direction === "up"
          ? `В обобщении пусто «Из чего производят»: источники не говорят, из чего получают «${productName}». Шаг не строим — сырьё пришлось бы придумывать. Доберите источники и обобщите заново или впишите сырьё в текст обобщения.`
          : `В обобщении пусто «Что производят»: источники не говорят, что получают из «${productName}». Шаг не строим — продукты пришлось бы придумывать. Доберите источники и обобщите заново или впишите продукты в текст обобщения.`,
    });
  }

  const stream = startAntiIdle(res, req, { heartbeatMs: 15000 });
  const reply = (status, obj) => {
    stream.stop();
    if (stream.aborted) return;
    return res.end(
      JSON.stringify({ ...obj, http_status: status, took_ms: Date.now() - t0 }),
    );
  };

  try {
    const instructions = customSystemPrompt || STEP_BUILD_SYSTEM;
    const input = buildStepBuildUserPrompt({
      productName,
      techText,
      existingProducts,
    });

    const payload = {
      model: "gpt-5-mini",
      instructions,
      input,
      truncation: "auto",
      // Было 4000: шаг с описаниями продуктов в него едва помещался, а у
      // моделей, которые не выключают размышления, лимит делится с ними.
      max_output_tokens: 8000,
      text: {
        format: {
          type: "json_schema",
          name: "step_chain_step",
          strict: true,
          schema: buildStepSchema(),
        },
      },
    };

    const resp = await callOpenAIResponsesRaw({
      payload,
      timeoutMs: 10 * 60 * 1000,
      provider,
      model,
    });

    const text = extractOutputText(resp);
    const parsed = unwrapStep(safeJsonParse(text));
    const usedModel = model || resp?.ai?.model || null;

    // Оборванный ответ не бракуем, если шаг из него разобрался целиком.
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !parsed.transformation ||
      !Array.isArray(parsed.inputProducts) ||
      !Array.isArray(parsed.outputProducts)
    ) {
      const cut = resp?.status === "incomplete";
      return reply(502, {
        success: false,
        error:
          text && !cut && parsed
            ? `Модель «${usedModel ?? "по умолчанию"}» вернула шаг не по схеме: нет преобразования или списков продуктов. Повторите или выберите другую модель.`
            : explainBadAnswer(resp, text, usedModel, STEP_ANSWER),
        ai: resp?.ai,
        debug: {
          status: resp?.status,
          incomplete_details: resp?.incomplete_details ?? null,
          output_text_preview: (text || "").slice(0, 1200),
        },
      });
    }

    // ---------- финальная сборка StepChainApiStep ----------
    const now = Date.now();
    const slug = (s, fallback) =>
      String(s || fallback || "")
        .toLowerCase()
        .replace(/[^a-zа-я0-9]+/gi, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || fallback;

    const trName = String(parsed.transformation.name || "").trim();
    const trDesc = String(parsed.transformation.description || "").trim();
    const trIndustry = String(parsed.transformation.industry || "").trim();
    const trPurpose = String(parsed.transformation.mainPurpose || "").trim();
    // Пустые пункты отбрасываем: модель иногда добавляет их «для числа», а
    // пустая строка в списке превью выглядит пропавшим текстом.
    const trNotes = (
      Array.isArray(parsed.transformation.notes) ? parsed.transformation.notes : []
    )
      .map((n) => String(n || "").trim())
      .filter(Boolean);

    const baseName = (s) =>
      normalize(s)
        .replace(/\s*\([^)]*\)\s*/g, "")
        .trim();

    // Те же слова в другом порядке — тот же продукт: обобщение пишет
    // «Полиамидные технические нити», разборщик — «Нити полиамидные
    // технические», и без этого шаг получал два одинаковых выхода.
    const wordsKey = (s) => baseName(s).split(/[\s-]+/).filter(Boolean).sort().join(" ");
    const sameWordSet = (a, b) => {
      const x = wordsKey(a);
      return x.length >= 3 && x === wordsKey(b);
    };

    // Одно вещество под двумя названиями — по справочнику синонимов:
    // «Углекислый газ» и «Оксид углерода IV», «Едкий натр» и «Гидроксид
    // натрия». Обобщение писало одно, разборщик — другое, и страховки ниже
    // возвращали «потерянное» вторым узлом: в карбоксилировании алкилфенола
    // углекислый газ стоял сырьём дважды (граф владельца 2026-11-17).
    // Справочник различает близкие вещества (угарный и углекислый газ,
    // этилен и оксид этилена) — незнакомое ему название ни с чем не сливается.
    const canonCache = new Map();
    const canonOf = (s) => {
      const key = normalize(s);
      if (!canonCache.has(key)) canonCache.set(key, key ? normalize(identify(s)?.canon || "") : "");
      return canonCache.get(key);
    };
    const sameSubstance = (a, b) => {
      const x = canonOf(a);
      return !!x && x === canonOf(b);
    };

    const findExistingMatch = (name) => {
      const norm = normalize(name);
      const base = baseName(name);
      for (const ep of existingProducts) {
        if (normalize(ep) === norm) return ep;
      }
      for (const ep of existingProducts) {
        if (baseName(ep) === base && base.length >= 3) return ep;
      }
      for (const ep of existingProducts) {
        if (sameWordSet(ep, name)) return ep;
      }
      for (const ep of existingProducts) {
        if (sameSubstance(ep, name)) return ep;
      }
      return null;
    };

    const markProduct = (p) => {
      const rawName = String(p?.name || "").trim();
      const match = findExistingMatch(rawName);
      const name = match || rawName;
      return {
        name,
        description: String(p?.description || "").trim() || undefined,
        // Пустую строку не отдаём: интерфейсу проще отличить «поля нет» от
        // «поле есть и пустое», чем рисовать подпись без значения.
        industry: String(p?.industry || "").trim() || undefined,
        mainPurpose: String(p?.mainPurpose || "").trim() || undefined,
        isExisting: !!match,
        existingNodeLabel: match || undefined,
      };
    };

    const step = {
      transformation: {
        id: `tr-${slug(trName, "step")}-${now}`,
        name: trName,
        description: trDesc || undefined,
        // Пустую строку не отдаём: интерфейсу проще отличить «поля нет» от
        // «поле есть и пустое», чем рисовать подпись без значения.
        industry: trIndustry || undefined,
        mainPurpose: trPurpose || undefined,
        notes: trNotes.length ? trNotes : undefined,
      },
      inputProducts: parsed.inputProducts
        .map(markProduct)
        .filter((p) => p.name),
      outputProducts: parsed.outputProducts
        .map(markProduct)
        .filter((p) => p.name),
    };

    // Разборщик иногда уходит от текста: обобщение «Что производят:
    // [Бисфенол А]» (обратная переработка поликарбоната) превращалось в шаг
    // «Гликолиз → Диолы поликарбоната», и названный продукт пропадал — а с
    // ним и связь рециклинга на полотне. Дальняя сторона шага — из основного
    // пути текста: названное там и не вернувшееся в ответе добавляем.
    const farList =
      direction === "up" ? step.inputProducts : step.outputProducts;
    const sameProduct = (a, b) => {
      const x = baseName(a);
      const y = baseName(b);
      if (!x || !y) return false;
      if (x === y || sameWordSet(a, b) || sameSubstance(a, b)) return true;
      return Math.min(x.length, y.length) >= 4 && (x.includes(y) || y.includes(x));
    };
    const restored = [];
    for (const name of farSideListed(techText, direction)) {
      if (normalize(name) === normalize(productName) || sameSubstance(name, productName)) continue;
      if (farList.some((p) => sameProduct(p.name, name))) continue;
      farList.push(markProduct({ name }));
      restored.push(name);
    }
    if (restored.length) {
      console.log(
        `[step/build] «${productName}» (${direction}): модель потеряла продукты основного пути — ${restored.join(", ")}; добавлены по тексту обобщения`,
      );
    }

    // В тексте обобщения названия бывают со строчной («метанол»), а узлы
    // графа — с заглавной. Приставки вроде «н-бутан» не трогаем.
    const capitalized = (s) =>
      /^[а-яёa-z](?=[а-яёa-z])/.test(s) ? s[0].toUpperCase() + s.slice(1) : s;

    // Ближняя сторона — так же: второе сырьё шага «вниз» (А + В → Б) пропадало
    // из ответа без следа, и шаг ложился на граф как «Б из А». Раскрываемый
    // продукт не добавляем — он на полотне уже есть; продукт, который разборщик
    // положил на дальнюю сторону, — тоже: одному узлу не быть и входом, и
    // выходом шага.
    //
    // Тот же продукт — то же название или одно целым словом входит в другое
    // («Ацетон» и «Ацетон технический»). Вхождение подстрокой, как у
    // sameProduct, сочло бы «Формальдегид» уже взятым, раз в выходах стоят
    // «Фенолоформальдегидные смолы».
    const sameWords = (a, b) => {
      const [x, y] = [baseName(a), baseName(b)].sort((p, q) => p.length - q.length);
      if (!x) return false;
      if (x === y || sameWordSet(a, b) || sameSubstance(a, b)) return true;
      const escaped = x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return x.length >= 4 && new RegExp(`(^|[\\s-])${escaped}($|[\\s-])`).test(y);
    };
    const nearList =
      direction === "up" ? step.outputProducts : step.inputProducts;
    const restoredNear = [];
    for (const name of nearSideListed(techText, direction)) {
      if (baseName(name) === baseName(productName) || sameSubstance(name, productName)) continue;
      if ([...nearList, ...farList].some((p) => sameWords(p.name, name))) continue;
      nearList.push(markProduct({ name: capitalized(name) }));
      restoredNear.push(name);
    }
    if (restoredNear.length) {
      console.log(
        `[step/build] «${productName}» (${direction}): модель потеряла второе сырьё / совместные продукты — ${restoredNear.join(", ")}; добавлены по тексту обобщения`,
      );
    }

    // Побочные продукты — по тексту обобщения: он решает, что побочное, а что
    // выход. Сравнение строгое (без уточнения в скобках): нестрогое sameProduct
    // сочло бы «Фенол» тем же, что «Бисфенол А», и побочный фенол
    // поликонденсации пропал бы как «уже есть во входах».
    const sameName = (a, b) =>
      !!baseName(a) && (baseName(a) === baseName(b) || sameWordSet(a, b) || sameSubstance(a, b));
    const listedOutputs = listedInMain(techText, "Что производят");
    const listedByproducts = listedInMain(techText, "Побочные продукты");
    const byproducts = [];
    const addByproduct = (p) => {
      const name = String(p?.name || "").trim();
      if (!name || NOT_A_BYPRODUCT.test(baseName(name))) return false;
      if (sameName(name, productName)) return false;
      const taken = [...step.inputProducts, ...step.outputProducts, ...byproducts];
      if (taken.some((q) => sameName(q.name, name))) return false;
      byproducts.push(p.isExisting === undefined ? markProduct(p) : p);
      return true;
    };
    // Разборщик положил побочный продукт в выходы — в тексте он побочный и в
    // «Что производят» не назван. Последний выход не трогаем: шаг без выходов
    // не строится.
    for (const name of listedByproducts) {
      if (listedOutputs.some((o) => sameName(o, name))) continue;
      const i = step.outputProducts.findIndex((p) => sameName(p.name, name));
      if (i < 0 || step.outputProducts.length < 2) continue;
      const [moved] = step.outputProducts.splice(i, 1);
      addByproduct(moved);
    }
    for (const p of Array.isArray(parsed.byproducts) ? parsed.byproducts : []) {
      addByproduct(p);
    }
    const restoredByproducts = listedByproducts.filter((name) =>
      addByproduct({ name: capitalized(name) }),
    );
    if (restoredByproducts.length) {
      console.log(
        `[step/build] «${productName}» (${direction}): модель потеряла побочные продукты — ${restoredByproducts.join(", ")}; добавлены по тексту обобщения`,
      );
    }
    step.byproducts = byproducts;

    if (documented) {
      // Состав частичного шага определяют списки обобщения. Разборщик
      // дополняет карточки этих продуктов, но не может добавлять новые.
      const declared = (names, products) => names.map((name) => {
        const entry = products.find((p) => normalize(p.name) === normalize(name));
        return markProduct({ ...entry, name: normalize(name) === anchor ? productName : capitalized(name) });
      });
      step.inputProducts = declared(documented.inputs, step.inputProducts);
      step.outputProducts = declared(documented.outputs, step.outputProducts);
      step.byproducts = declared(documented.byproducts, step.byproducts)
        .filter((p) => ![...step.inputProducts, ...step.outputProducts].some((other) => sameName(p.name, other.name)));
      step.transformation.notes = [
        "Частично подтверждённый шаг. Состав входов и выходов может быть неполным.",
        ...trNotes,
      ];
    }

    // Одно вещество дважды на одной стороне — и от разборщика, а не только от
    // страховок выше («Углекислый газ, Оксид углерода IV»): оставляем одно,
    // то, что уже стоит на графе, иначе — первое.
    const oneBySubstance = (list) => {
      const out = [];
      for (const p of list) {
        const i = out.findIndex((q) => sameSubstance(q.name, p.name));
        if (i < 0) out.push(p);
        else if (p.isExisting && !out[i].isExisting) out[i] = p;
      }
      return out;
    };
    step.inputProducts = oneBySubstance(step.inputProducts);
    step.outputProducts = oneBySubstance(step.outputProducts);
    step.byproducts = oneBySubstance(step.byproducts);

    // Шаг вверх от изделия: общее название узла («Двигатель», «Шасси»,
    // «Электроника») уточняем изделием — «Двигатель (Автомобиль)». Иначе
    // двигатели автомобиля и самолёта сольются в графе в один продукт, хотя у
    // них разные коды ОКПД2 и ТН ВЭД; промпт просит уточнять, но модель
    // делает это через раз (2026-11-13: «Кузов автомобиля в сборе» рядом с
    // голым «Двигателем»). Узел, который уже есть на графе, не трогаем.
    if (direction === "up") {
      const owner = String(productName).replace(/\s*\([^)]*\)/g, "").trim();
      step.inputProducts = step.inputProducts.map((p) =>
        p.isExisting || !isGenericPart(baseName(p.name)) ? p : markProduct({ ...p, name: `${p.name} (${owner})` }),
      );
    }

    if (step.inputProducts.length === 0 || step.outputProducts.length === 0) {
      return reply(422, {
        success: false,
        error: "parsed step has empty inputProducts or outputProducts",
        debug: { step },
      });
    }

    // Защита от вырожденного шага: если после удаления якоря (раскрываемого
    // продукта) не осталось ни одного отличного продукта — модель вернула no-op
    // (вход=выход=якорь, как бывало для up). Строить нечего: отдаём 422, клиент
    // покажет ошибку и даст повторить, а не открывает пустое превью.
    const anchorNormName = normalize(productName);
    const hasDistinctProduct = [
      ...step.inputProducts,
      ...step.outputProducts,
    ].some((p) => normalize(p.name) !== anchorNormName);
    if (!hasDistinctProduct) {
      // Чаще всего так выглядит тупик: в источниках нет переработки продукта
      // (обобщение пишет «X → X»). code — клиенту: предложить проверку «что
      // из продукта делают» (step/end-use) вместо «повторите».
      return reply(422, {
        success: false,
        code: "no_new_product",
        error:
          direction === "up"
            ? `Модель не нашла в источниках, из чего получают «${productName}», — вход совпал с раскрываемым продуктом. Добавьте источники.`
            : `Продолжения не нашлось: в источниках нет переработки «${productName}» в другие продукты. Можно проверить, что из него делают, или добавить источники.`,
        debug: { step, productName },
      });
    }

    // ---------- проверка достаточности источников ----------
    // Проверяем только дочерние продукты — те, от которых цепочка пойдёт
    // дальше: у шага «вниз» это выходы, у шага «вверх» — входы. Второе сырьё
    // шага «вниз» (А + В → Б) и попутный продукт шага «вверх» стоят на стороне
    // якоря: следующего передела в этом направлении от них не ждут, и
    // «нужны свежие источники» на них было бы ложной тревогой.
    const children =
      direction === "up" ? step.inputProducts : step.outputProducts;
    const newProductObjs = children
      .filter((p) => !p.isExisting && normalize(p.name) !== anchorNormName)
      .map((p) => ({ name: p.name, description: p.description || "" }));
    const newProducts = newProductObjs.map((p) => p.name);

    const sourcesDescriptions = existingSources
      .map((s) => String(s?.technology_description || "").trim())
      .filter(Boolean);

    let sourcesStatus = "sufficient";
    let insufficientProducts = [];

    // newProducts.length === 0 (вырожденный шаг — только существующие продукты):
    // родителя в insufficientProducts НЕ кладём, шаг остаётся sufficient.
    // Достаточность оцениваем только для НОВЫХ дочерних продуктов.
    if (newProducts.length > 0 && sourcesDescriptions.length > 0) {
      try {
        const suffResp = await callOpenAIResponsesRaw({
          provider,
          model,
          payload: {
            instructions: SUFFICIENCY_CHECK_SYSTEM,
            input: buildSufficiencyPrompt({
              newProducts: newProductObjs,
              sourcesDescriptions,
              direction,
              parentProduct: productName,
              transformationName: step.transformation.name,
              ancestorProducts,
            }),
            truncation: "auto",
            // gpt-5-mini — reasoning-модель: лимит делится между рассуждением
            // и ответом. С 500 токенов рассуждение съедало весь бюджет →
            // status "incomplete" без текста → проверка молча падала. Даём
            // запас (как у основного build) + низкий effort: задача простая.
            reasoning: { effort: "low" },
            max_output_tokens: 4000,
            text: {
              format: {
                type: "json_schema",
                name: "sufficiency_check",
                strict: true,
                schema: buildSufficiencySchema(),
              },
            },
          },
          timeoutMs: 2 * 60 * 1000,
        });

        if (suffResp?.status === "completed") {
          const suffText = extractOutputText(suffResp);
          const suffParsed = safeJsonParse(suffText);
          if (
            suffParsed &&
            Array.isArray(suffParsed.insufficient) &&
            suffParsed.insufficient.length > 0
          ) {
            sourcesStatus = "insufficient";
            insufficientProducts = canonicalizeInsufficient(
              suffParsed.insufficient,
              newProductObjs,
            );
          }
        } else {
          // Не completed (напр. обрыв по лимиту токенов) — логируем, чтобы
          // проверка не падала молча, как было до фикса лимита.
          console.warn(
            "Sufficiency check not completed:",
            suffResp?.status,
            suffResp?.incomplete_details,
          );
        }
      } catch (suffErr) {
        console.error("Sufficiency check failed:", suffErr?.message);
      }
    } else if (newProducts.length > 0 && sourcesDescriptions.length === 0) {
      sourcesStatus = "insufficient";
      insufficientProducts = newProducts;
    }

    return reply(200, {
      success: true,
      product: productName,
      direction,
      step,
      sourcesStatus,
      insufficientProducts,
    });
  } catch (err) {
    return reply(500, {
      success: false,
      error: err?.response?.data || err?.message || "Unknown error",
    });
  }
});

module.exports = router;
