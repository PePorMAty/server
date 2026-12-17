// routes/chat/tools.js
//
// Инструменты модели в чате (этап 4 PG-MIGRATION.md).
//
// Чтение — без модели и бесплатно: карточка знаний о продукте (этап 3б),
// поиск по тексту разделов ИТС (3а), узел открытого графа (срез клиента).
//
// Предложения — ничего не делают на сервере: возвращаются клиенту карточками,
// а меняет граф человек своей кнопкой. Каждое ведёт в то, что на сайте уже
// есть: шаг — мастер шага у узла, коды — окно «Определить коды», баланс —
// расчёт во вкладке карточки преобразования, техописание — вкладка карточки,
// переименование и объединение — те же действия, что у человека (с окном
// «Такой продукт уже есть»), новый продукт — узел на полотне. Поэтому всё,
// кроме нового продукта, — только для узлов, которые ЕСТЬ на открытом графе.
//
// Режим чата (4.4): «с подтверждением» — карточки с кнопкой; «автопилот» —
// сайт выполняет вызванное сам и присылает итог следующим сообщением.
// В справочном режиме доступны только инструменты чтения.
//
// Клиент присылает, какие карточки умеет показывать (proposals в запросе);
// модель видит только эти инструменты. Клиент первой версии чата знает шаг
// и показ — для него набор прежний, и незнакомая карточка его не уронит.
//
// Ответы инструментов — короткий JSON: модели нужны факты и ссылки, а не
// выгрузка базы, и каждый лишний знак — токены тарифа.

const crypto = require("crypto");
const { sourcesStoreKind } = require("../../db/sourcesDb");
const { isProviderLimitError } = require("../../services/providerBudget");
const { findProducts, findTransformations, findAlternatives, findNode } = require("./graphSlice");
const { openGraphNode, graphSources } = require("./context");
const { relatedFacts } = require("./relatedFacts");
const { TOPICS, REGIONS, CURRENCIES } = require("./webLookup");

const DIRECTION = { up: "вверх — из чего его делают", down: "вниз — что из него делают" };

/** Инструмент-предложение → вид карточки у клиента. */
const PROPOSAL_TOOLS = {
  propose_step: "step",
  show_nodes: "show",
  propose_codes: "codes",
  propose_balance: "balance",
  propose_description: "tech",
  propose_rename: "rename",
  propose_merge: "merge",
  add_product: "add",
  find_sources: "sources",
  delete_nodes: "delete",
  relayout: "layout",
  find_alternatives: "alternatives",
  set_description: "describe",
  fill_card: "fillcard",
  bookmark_nodes: "bookmark",
  undo_layout: "unlayout",
  undo_actions: "undo",
  propose_plan: "plan",
  make_report: "report",
};

/** Узлов в одном действии над многими (выделенными) узлами. */
const MAX_MANY = 60;

/** Шагов в одной проверке check_steps: каждый — запрос к модели. */
const MAX_CHECKS = 5;
const PROPOSAL_KINDS = Object.values(PROPOSAL_TOOLS);
/** Что умеет клиент, не приславший proposals (первая версия чата). */
const DEFAULT_KINDS = ["step", "show"];
const INFO_TOOLS = new Set([
  "audit_graph", "chain_balance", "compare_routes", "gisp_check", "find_route",
  "product_card", "search_sources", "graph_node", "search_web", "related_facts", "graph_participants",
]);

/** Виды карточек из запроса клиента: знакомые серверу, без повторов. */
function readKinds(raw) {
  if (!Array.isArray(raw)) return DEFAULT_KINDS;
  const kinds = PROPOSAL_KINDS.filter((k) => raw.includes(k));
  return kinds.length ? kinds : DEFAULT_KINDS;
}

const fn = (name, description, properties, required) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required } },
});

const TOOLS = [
  fn("graph_participants", "Участники открытого сохранённого графа: имена, роли и кто подключён по WebSocket. Для вопросов о доступе и коллегах на этом графе.", {}, []),
  fn(
    "audit_graph",
    "Проверить открытый граф целиком (без модели, бесплатно): продукты без описания и без кодов, преобразования без баланса или с «частичным», шаги без сырья или продуктов, дубли продуктов под разными названиями, концы цепочек, непринятые альтернативы.",
    {},
    [],
  ),
  fn(
    "chain_balance",
    "Сквозной материальный баланс по цепочке открытого графа (без модели): сколько сырья нужно на 1 т продукта — по последним расчётам баланса шагов цепочки. Где расчёта нет — скажет, какой баланс посчитать.",
    {
      product: { type: "string", description: "Продукт на графе — на 1 т его" },
      raw: { type: "string", description: "Необязательно: сырьё, о котором спросили" },
    },
    ["product"],
  ),
  fn(
    "compare_routes",
    "Способы получения (up) или переработки (down) продукта для сравнения: преобразования открытого графа с балансом, альтернативы (фиолетовые) с описанием, разделы ИТС.",
    {
      product: { type: "string", description: "Продукт" },
      direction: { type: "string", enum: ["up", "down"] },
    },
    ["product", "direction"],
  ),
  fn(
    "gisp_check",
    "Проверить продукты по выгрузке ГИСП: производители, регионы учёта, номера и статус записей. Для подробностей укажи до пяти продуктов. Без списка — выбранные продукты или продукты среза графа.",
    { products: { type: "array", items: { type: "string" }, description: "Необязательно: названия продуктов" } },
    [],
  ),
  fn(
    "find_route",
    "Как получить продукт to (из сырья from): поиск вверх по шагам открытого графа и разделам ИТС. Возвращает найденные пути и уровни.",
    {
      to: { type: "string", description: "Что получить" },
      from: { type: "string", description: "Необязательно: из какого сырья" },
      depth: { type: "integer", description: "Необязательно: сколько шагов вверх искать (1–6, обычно 4)" },
    },
    ["to"],
  ),
  fn(
    "product_card",
    "Что база сервера знает о продукте: названия и синонимы, CAS, коды ОКПД2/ТН ВЭД, разделы ИТС (где получают и где он сырьё) со стадиями процессов.",
    { name: { type: "string", description: "Название продукта, как в графе или общепринятое" } },
    ["name"],
  ),
  fn(
    "search_sources",
    "Поиск по тексту разделов отраслевых справочников ИТС (НДТ). Ищет по словам (основы слов), поэтому запрос — ключевые слова и названия веществ, а не вопрос: «этиленгликоль антифриз», а не «из чего делают антифриз».",
    {
      query: { type: "string", description: "Ключевые слова" },
      product: { type: "string", description: "Необязательно: только разделы, связанные с этим продуктом" },
      direction: { type: "string", enum: ["up", "down"], description: "С product: up — где его получают, down — где он сырьё" },
    },
    ["query"],
  ),
  fn(
    "related_facts",
    "Ближайшие шаги открытого графа и отдельные выдержки из ИТС о продукте. Если в справке уже есть relatedFacts, продолжи с её nextPage, когда нужны ещё данные.",
    {
      nodeId: { type: "string", description: "Идентификатор продукта на открытом графе, если известен" },
      product: { type: "string", description: "Название продукта на графе, если нет идентификатора" },
      direction: { type: "string", enum: ["up", "down"], description: "up — как получают продукт, down — что из него делают" },
      page: { type: "integer", description: "Страница результата. По умолчанию 1, далее значение nextPage" },
    },
    ["direction"],
  ),
  fn(
    "graph_node",
    "Узел открытого графа — продукт или преобразование. У продукта: способы получения и применения, альтернативы и найденные источники. У преобразования: сырьё, продукты, отметки о подтверждении отдельных фактов с выдержками ИТС и последний сохранённый расчёт материального баланса.",
    { name: { type: "string", description: "Название продукта или преобразования" } },
    ["name"],
  ),
  fn(
    "propose_step",
    "Построить шаг от продукта, который ЕСТЬ на открытом графе: up — из чего его делают, down — что из него делают. Только когда просят построить / достроить, а не на вопрос «из чего делают X?» — на вопрос отвечают словами. Мастер шага сам ищет источники, обобщает и строит; с подтверждением шаг добавляет человек кнопкой, в автопилоте — сайт сам.",
    {
      product: { type: "string", description: "Продукт на графе" },
      direction: { type: "string", enum: ["up", "down"] },
      why: { type: "string", description: "Коротко — зачем этот шаг" },
    },
    ["product", "direction"],
  ),
  fn(
    "show_nodes",
    "Показать человеку узлы на открытом графе (выделить и подвести камеру): продукты, преобразования, альтернативы. Название продукта с alternatives: true — показать его альтернативы (фиолетовые варианты шага).",
    {
      names: { type: "array", items: { type: "string" }, description: "Названия узлов на графе" },
      alternatives: { type: "boolean", description: "Показать альтернативы этих продуктов, а не сами продукты" },
    },
    ["names"],
  ),
  fn(
    "search_web",
    "Публичные источники для продукта открытого графа: цена, свойства, применение, поставщики, безопасность или обзор. Используй по запросу пользователя, если нужны текущие сведения или их нет в графе и ИТС.",
    {
      nodeId: { type: "string", description: "ID продукта с открытого графа из справочных данных" },
      topic: { type: "string", enum: TOPICS },
      region: { type: "string", enum: REGIONS },
      currency: { type: "string", enum: CURRENCIES },
    },
    ["nodeId", "topic"],
  ),
  fn(
    "propose_codes",
    "Предложить человеку определить коды ОКПД2 и ТН ВЭД продуктов открытого графа: откроется окно «Определить коды», коды подберёт модель по классификаторам за отдельные запросы. Предлагай, когда кодов нет в product_card или человек о них спрашивает.",
    {
      products: { type: "array", items: { type: "string" }, description: "Продукты на графе" },
      why: { type: "string", description: "Коротко — зачем" },
    },
    ["products"],
  ),
  fn(
    "propose_balance",
    "Рассчитать материальный баланс преобразования открытого графа по ИТС (готовый из базы придёт сразу, новый — минуты, это запросы к модели). Расчёт — на 1 т сырья basis. known_data — «Известные данные» расчёта: нормы расхода, выходы, конверсии, соотношения сырья с источником — из search_sources или справки; с ними расчёт точнее, а без них при нехватке данных выходит «частично». recalc: true — посчитать заново, а не брать готовый из базы (иначе тот же расчёт придёт снова). Преобразования и прошлый расчёт покажет graph_node.",
    {
      transformation: { type: "string", description: "Преобразование на графе" },
      product: { type: "string", description: "Необязательно: продукт этого преобразования — если одноимённых преобразований несколько" },
      basis: { type: "string", description: "Необязательно: сырьё преобразования, на 1 т которого считать («на тонну циклогексанона»)" },
      known_data: { type: "string", description: "Необязательно: известные данные для расчёта — цифры с источником, по пунктам, одной строкой текста" },
      recalc: { type: "boolean", description: "Посчитать заново, не брать готовый расчёт из базы" },
      why: { type: "string", description: "Коротко — зачем" },
    },
    ["transformation"],
  ),
  fn(
    "propose_description",
    "Предложить человеку открыть технологическое описание узла открытого графа — продукта или преобразования (вкладка карточки; описание собирается по источникам).",
    {
      node: { type: "string", description: "Продукт или преобразование на графе" },
      why: { type: "string", description: "Коротко — зачем" },
    },
    ["node"],
  ),
  fn(
    "propose_rename",
    "Предложить человеку переименовать узел открытого графа: опечатка, неточное или нестандартное название. Если новое название — продукт, который уже есть на графе, человеку предложат объединить узлы.",
    {
      node: { type: "string", description: "Узел на графе, как он назван сейчас" },
      new_name: { type: "string", description: "Новое название" },
      why: { type: "string", description: "Коротко — почему" },
    },
    ["node", "new_name"],
  ),
  fn(
    "add_product",
    "Добавить на граф новый продукт-узел (без связей). near — продукт графа, рядом с которым поставить. Используй только когда пользователь просил создать самостоятельный узел (в том числе якорь будущего шага). Для связывания компонентов через преобразование используй propose_step.",
    {
      name: { type: "string", description: "Название продукта" },
      near: { type: "string", description: "Необязательно: продукт на графе, рядом с которым поставить" },
      why: { type: "string", description: "Коротко — зачем" },
    },
    ["name"],
  ),
  fn(
    "find_sources",
    "Найти источники для шага от продукта графа — первый этап мастера шага: сначала разделы базы ИТС, а нет их — поиск моделью в интернете. web: true — искать в интернете, даже если в базе есть. Шаг после этого не строится: дальше propose_step с тем же направлением возьмёт найденное.",
    {
      product: { type: "string", description: "Продукт на графе" },
      direction: { type: "string", enum: ["up", "down"], description: "up — из чего его делают, down — что из него делают" },
      web: { type: "boolean", description: "Искать в интернете (поиск моделью — минуты и запросы)" },
      why: { type: "string", description: "Коротко — зачем" },
    },
    ["product", "direction"],
  ),
  fn(
    "delete_nodes",
    "Удалить узлы с графа — продукты, преобразования или альтернативы — вместе с их связями. Назад не вернуть: только по прямой просьбе человека или для явно ошибочного шага, о котором ты сказал.",
    {
      names: { type: "array", items: { type: "string" }, description: "Названия узлов на графе" },
      why: { type: "string", description: "Коротко — почему" },
    },
    ["names"],
  ),
  fn(
    "relayout",
    "Разложить граф заново — как кнопка «Разложить»: узлы встают по уровням цепочек, одинаковые преобразования сливаются в один узел.",
    { why: { type: "string", description: "Коротко — зачем" } },
    [],
  ),
  fn(
    "undo_actions",
    "Отменить действия своих прошлых ответов: граф вернётся, каким был до них («отмени», «верни как было», «отмени, что ты сделал»). Раскладку возвращает undo_layout.",
    { why: { type: "string", description: "Коротко — что отменяем" } },
    [],
  ),
  fn(
    "propose_plan",
    "План большой задачи — до её выполнения: цепочка на несколько шагов, «от X до Y», массовые действия дороже ~20 запросов. Человек увидит пункты и цену и нажмёт «Выполнить план»; тогда придёт сообщение «Выполняй план…». В ответе с планом других действий не вызывай.",
    {
      title: { type: "string", description: "Название задачи" },
      steps: { type: "array", items: { type: "string" }, description: "Пункты плана по порядку — каждый одно действие" },
      requests: { type: "integer", description: "Примерно запросов к модели на весь план" },
    },
    ["title", "steps"],
  ),
  fn(
    "make_report",
    "Отчёт: твой ответ — отчёт в markdown (цепочка, балансы, источники, коды, ГИСП), человек скачает его файлом. Сначала собери данные инструментами, напиши отчёт в этом ответе и вызови make_report с названием.",
    { title: { type: "string", description: "Название отчёта" } },
    ["title"],
  ),
  fn(
    "undo_layout",
    "Вернуть расположение узлов, какое было до последней раскладки («верни как было», «раскладка не нравится»).",
    {},
    [],
  ),
  fn(
    "find_alternatives",
    "Показать альтернативы продукта графа — фиолетовые варианты шага, БЕЗ построения самого шага: мастер найдёт источники и обобщит их, альтернативные маршруты встанут на граф. up — другие способы получить продукт, down — другие пути его переработки.",
    {
      product: { type: "string", description: "Продукт на графе" },
      direction: { type: "string", enum: ["up", "down"] },
      why: { type: "string", description: "Коротко — зачем" },
    },
    ["product", "direction"],
  ),
  fn(
    "set_description",
    "Записать узлу графа описание (поле «Описание») и, если знаешь, отрасль и назначение («Ключевая информация»). Текст пишешь ты — по справке, product_card и search_sources; по общим сведениям — с пометкой. Для продукта, добавленного вручную, это снимает пометку «не заполнен».",
    {
      node: { type: "string", description: "Узел на графе" },
      description: { type: "string", description: "Описание: 1–3 предложения — что это и зачем" },
      industry: { type: "string", description: "Необязательно: отрасль, 1–3 слова" },
      main_purpose: { type: "string", description: "Необязательно: главное назначение, одним предложением" },
    },
    ["node", "description"],
  ),
  fn(
    "fill_card",
    "Заполнить карточку узла графа (вкладка «Технологическое описание»: у продукта — чистота, производители, применения, объёмы; у преобразования — оборудование, условия, энергетика). Заполняет модель отдельным запросом на каждый узел. Несколько узлов (выделенные) — списком nodes одним вызовом.",
    {
      node: { type: "string", description: "Узел на графе" },
      nodes: { type: "array", items: { type: "string" }, description: "Несколько узлов сразу — вместо node" },
      why: { type: "string", description: "Коротко — зачем" },
    },
    [],
  ),
  fn(
    "bookmark_nodes",
    "Добавить узлы графа в закладки (remove: true — убрать из закладок).",
    {
      names: { type: "array", items: { type: "string" }, description: "Узлы на графе" },
      remove: { type: "boolean", description: "Убрать из закладок" },
    },
    ["names"],
  ),
  fn(
    "check_steps",
    `Проверить преобразования открытого графа: верно ли химически и технологически «сырьё → продукты» (та же проверка, что на превью шага). Каждое — отдельный запрос к модели; не больше ${MAX_CHECKS} за вызов. Ответ: verdict ok — верно, fix — верно после переименований (renames), wrong — шаг ошибочен.`,
    { transformations: { type: "array", items: { type: "string" }, description: "Преобразования на графе" } },
    ["transformations"],
  ),
  fn(
    "propose_merge",
    "Предложить человеку объединить два узла одного продукта под разными названиями (синонимы: «Кумол» и «Изопропилбензол»). Связи первого перейдут ко второму, первый исчезнет.",
    {
      node: { type: "string", description: "Узел, который уйдёт" },
      into: { type: "string", description: "Узел, который останется" },
      why: { type: "string", description: "Коротко — почему это один продукт" },
    },
    ["node", "into"],
  ),
];

function canRunTool(name, kinds, mode) {
  if (mode === "info") return INFO_TOOLS.has(name);
  return name !== "search_web" && name !== "related_facts" && (!Object.hasOwn(PROPOSAL_TOOLS, name) || kinds.includes(PROPOSAL_TOOLS[name]));
}

function toolsFor(kinds, mode) {
  return TOOLS.filter(({ function: { name } }) => canRunTool(name, kinds, mode));
}

/** Карточка знаний — коротко, для модели. */
function briefCard(c, onGraph) {
  const section = (s) => `${s.docTitle} · ${s.title} (${s.pages})`;
  return {
    names: c.product.names.slice(0, 10),
    cas: c.product.cas,
    okpd2: c.product.codes?.okpd2 ? `${c.product.codes.okpd2.code} ${c.product.codes.okpd2.name}` : null,
    tnved: c.product.codes?.tnved ? `${c.product.codes.tnved.code} ${c.product.codes.tnved.name}` : null,
    onOpenGraph: onGraph,
    sectionsUp: c.sections.up.slice(0, 6).map(section),
    sectionsDown: c.sections.down.slice(0, 6).map(section),
    fromSections: c.transformations.fromSections.slice(0, 8).map((t) => ({
      direction: t.direction,
      source: t.source,
      ...(t.multi ? { note: "раздел о нескольких производствах" } : { inputs: t.inputs, outputs: t.outputs }),
      stages: t.stages.slice(0, 3),
    })),
    counts: { sectionsUp: c.counts.sectionsUp, sectionsDown: c.counts.sectionsDown },
  };
}

/**
 * «Свои данные» расчёта — текстом. Модель присылала их таблицей
 * ({inputs: {ПТБФ: 912, …}, outputs: {…}}, 20.11) — переводим в строки, а не
 * в «[object Object]».
 */
function knownText(v, depth = 0) {
  if (v == null) return "";
  if (typeof v !== "object") return String(v).trim().slice(0, 3000);
  const pad = "  ".repeat(depth);
  const lines = Array.isArray(v)
    ? v.map((x) => (typeof x === "object" && x ? knownText(x, depth + 1) : `${pad}- ${x}`))
    : Object.entries(v).map(([k, x]) => (typeof x === "object" && x ? `${pad}${k}:\n${knownText(x, depth + 1)}` : `${pad}${k}: ${x}`));
  return lines.join("\n").slice(0, 3000);
}

/**
 * Есть ли у продукта коды: сохранённые моделью или ОКПД2 из ГИСП. null —
 * не проверить (нет ни того, ни другого источника).
 */
function codesOf() {
  try {
    const { savedCodes } = require("../industry/utils/modelCodes");
    const { lookupProduct, status } = require("../industry/utils/store");
    const gisp = status().ready;
    return (name) => !!savedCodes(name) || (gisp && !!lookupProduct(name).okpd2);
  } catch {
    return null;
  }
}

/** Отказ предложения: модель узнаёт почему и может поправиться. */
const refuse = (error, summary) => ({ result: { ok: false, error }, summary });

/**
 * Что будет с вызванным действием — по режиму чата. В автопилоте модель
 * читала «сделает он сам» и писала человеку «ты построишь сам в мастере
 * шага», «я не могу построить шаг» (20.11), хотя сайт строил его сам.
 */
// Слова для человека — свои: модель повторяла эту записку дословно («Сайт
// выполнит действие автоматически, итог придёт сообщением…»), а потом писала
// так же без вызова (20.11).
const NOTE = {
  confirm: "Принято: человек увидит карточку с кнопкой и сделает это сам.",
  auto: "Принято: после твоего ответа это выполнится само, без человека и без окон, а итог ты получишь следующим сообщением. Человеку напиши коротко, что делаешь («Ищу альтернативы тримеров пропилена»), — без слов о сайте, итоге и сообщениях. Не пиши, что человек сделает сам или что ты не можешь.",
};
const noteFor = (ctx) => NOTE[ctx.mode === "auto" ? "auto" : "confirm"];
// План и отчёт сами не выполняются ни в каком режиме: план ждёт кнопки
// человека, отчёт — это сам ответ.
const PLAN_NOTE = "Показано человеку: он посмотрит план и нажмёт «Выполнить план» — тогда придёт сообщение «Выполняй план…». Сейчас ничего больше не вызывай; коротко скажи, что предлагаешь.";
const REPORT_NOTE = "Человек сможет скачать этот ответ отчётом. Напиши сам отчёт в этом ответе: заголовки, списки, таблицы markdown, источники.";
const shown = (summary, proposal, ctx) => ({
  result: { ok: true, note: proposal?.kind === "delete" || proposal?.kind === "merge" ? NOTE.confirm : noteFor(ctx) },
  summary,
  proposal,
});

/**
 * Выполнить вызов инструмента.
 * @param ctx { slice, kinds?, conn?, mode? } — срез графа, карточки клиента
 *   (readKinds) и базы (conn — только с SOURCES_STORE=pg)
 * @returns { result: объект для модели, summary: строка для человека, proposal? }
 */
async function runTool(name, args, ctx) {
  if (!canRunTool(name, ctx.kinds ?? DEFAULT_KINDS, ctx.mode)) {
    return { result: { error: `Нет инструмента ${name}` }, summary: `нет инструмента ${name}` };
  }
  const a = args && typeof args === "object" ? args : {};
  const str = (v, max = 300) => String(v ?? "").trim().slice(0, max);
  if (name === "graph_participants") {
    ctx.participants ??= ctx.readParticipants?.() ?? Promise.resolve(null);
    const result = await ctx.participants;
    return result
      ? { result, summary: "проверены участники и роли открытого графа" }
      : refuse("Список участников недоступен для этой сессии или граф ещё не сохранён.", "сведения об участниках недоступны");
  }
  if (name === "search_web") {
    if (ctx.webLookupUsed) return refuse("Допустим один поиск в интернете на сообщение.", "лимит поиска в интернете");
    ctx.webLookupUsed = true;
    const { lookup } = require("./webLookup");
    const { nodeId, topic, region, currency } = a;
    const { requests, ...result } = await lookup({ nodeId, topic, region, currency }, ctx);
    return { requests, result, summary: result.error ? "поиск в интернете — сведений нет" : `поиск в интернете: источников ${result.sources.length}` };
  }
  if (name === "related_facts") return relatedFacts(a, ctx);
  const why = str(a.why, 500);

  if (name === "graph_node") {
    const product = str(a.name);
    const node = openGraphNode(ctx.slice, product);
    return {
      result: node,
      sources: graphSources(node),
      summary: node.found ? `«${product}» на графе` : `«${product}» — на графе нет`,
    };
  }

  if (name === "propose_step") {
    const product = str(a.product);
    const direction = a.direction === "up" ? "up" : "down";
    const [node] = findProducts(ctx.slice, product);
    if (!node) {
      return {
        result: { ok: false, error: `«${product}» нет на открытом графе — шаг строится от узла графа. Предложи шаг от продукта, который есть на графе, или скажи человеку.` },
        summary: `шаг от «${product}» — на графе нет`,
      };
    }
    const proposal = { kind: "step", nodeId: node.id, label: node.label, direction, why };
    return {
      result: { ok: true, note: noteFor(ctx) },
      summary: `предложен шаг ${direction === "up" ? "вверх" : "вниз"} от «${node.label}»`,
      proposal,
    };
  }

  if (name === "show_nodes") {
    const names = (Array.isArray(a.names) ? a.names : []).map((n) => str(n)).filter(Boolean).slice(0, 20);
    const nodes = [];
    const add = (n) => {
      if (n && !nodes.some((x) => x.id === n.id)) nodes.push({ id: n.id, label: n.label });
    };
    for (const n of names) {
      if (a.alternatives) {
        findAlternatives(ctx.slice, n).forEach(add);
        continue;
      }
      const products = findProducts(ctx.slice, n);
      if (products.length) products.forEach(add);
      else add(findNode(ctx.slice, n) ?? findAlternatives(ctx.slice, n)[0]);
    }
    if (!nodes.length) {
      return { result: { ok: false, error: "Таких узлов на открытом графе нет." }, summary: "показать на графе — узлов нет" };
    }
    return {
      result: { ok: true, shown: nodes.map((p) => p.label) },
      summary: `показать на графе: ${nodes.length}`,
      proposal: { kind: "show", nodes },
    };
  }

  if (name === "propose_codes") {
    const names = (Array.isArray(a.products) ? a.products : []).map((n) => str(n)).filter(Boolean).slice(0, 20);
    const nodes = [];
    for (const n of names) {
      const [p] = findProducts(ctx.slice, n);
      if (p && !nodes.some((x) => x.id === p.id)) nodes.push(p);
    }
    if (!nodes.length) return refuse("Этих продуктов нет на открытом графе — коды определяются у узлов графа.", "коды — продуктов на графе нет");
    return shown(`предложено определить коды: ${nodes.length}`, { kind: "codes", nodes, why }, ctx);
  }

  if (name === "propose_balance") {
    const label = str(a.transformation);
    const [t] = findTransformations(ctx.slice, label, str(a.product));
    if (!t) {
      return refuse(
        `Преобразования «${label}» нет на открытом графе — баланс считается у преобразования графа. Какими преобразованиями связан продукт, покажет graph_node.`,
        `баланс «${label}» — на графе нет`,
      );
    }
    // На тонну какого сырья: только сырьё этого преобразования. Не нашлось —
    // расчёт на сырьё по умолчанию (первое), и модель узнаёт об этом.
    const basisName = str(a.basis);
    const basis = basisName
      ? findProducts(ctx.slice, basisName).find((p) => t.inputs.some((x) => x.toLowerCase() === p.label.toLowerCase()))
      : null;
    const knownData = knownText(a.known_data);
    const proposal = {
      kind: "balance",
      nodeId: t.id,
      label: t.label,
      why,
      ...(basis ? { basisId: basis.id, basisLabel: basis.label } : {}),
      ...(knownData ? { knownData } : {}),
      ...(a.recalc === true ? { force: true } : {}),
    };
    const out = shown(
      `предложен баланс «${t.label}»${basis ? ` на 1 т «${basis.label}»` : ""}${knownData ? ", со своими данными" : ""}${a.recalc === true ? ", заново" : ""}`,
      proposal,
      ctx,
    );
    if (basisName && !basis) {
      out.result.basis = `«${basisName}» не сырьё «${t.label}» (сырьё: ${t.inputs.map((x) => `«${x}»`).join(", ") || "нет"}) — расчёт на сырьё по умолчанию`;
    }
    return out;
  }

  if (name === "propose_description") {
    const label = str(a.node);
    const node = findNode(ctx.slice, label);
    if (!node) return refuse(`«${label}» нет на открытом графе.`, `описание «${label}» — на графе нет`);
    return shown(`предложено описание «${node.label}»`, { kind: "tech", nodeId: node.id, label: node.label, nodeKind: node.kind, why }, ctx);
  }

  if (name === "propose_rename") {
    const label = str(a.node);
    const newLabel = str(a.new_name, 200).replace(/\s+/g, " ");
    const node = findNode(ctx.slice, label);
    if (!node) return refuse(`«${label}» нет на открытом графе.`, `переименовать «${label}» — на графе нет`);
    if (!newLabel || newLabel.toLowerCase() === node.label.toLowerCase()) {
      return refuse("Новое название пустое или совпадает с нынешним.", `переименовать «${node.label}» — то же название`);
    }
    return shown(`предложено переименовать «${node.label}» → «${newLabel}»`, {
      kind: "rename",
      nodeId: node.id,
      label: node.label,
      newLabel,
      nodeKind: node.kind,
      why,
    }, ctx);
  }

  if (name === "find_alternatives") {
    const label = str(a.product);
    const direction = a.direction === "up" ? "up" : "down";
    const [node] = findProducts(ctx.slice, label);
    if (!node) return refuse(`«${label}» нет на открытом графе — альтернативы ищутся у продукта графа.`, `альтернативы «${label}» — на графе нет`);
    return shown(`предложено найти альтернативы «${node.label}» ${direction === "up" ? "вверх" : "вниз"}`, {
      kind: "alternatives",
      nodeId: node.id,
      label: node.label,
      direction,
      why,
    }, ctx);
  }

  if (name === "set_description") {
    const label = str(a.node);
    const node = findNode(ctx.slice, label);
    const description = str(a.description, 1500);
    if (!node) return refuse(`«${label}» нет на открытом графе.`, `описание «${label}» — на графе нет`);
    if (!description) return refuse("Пустое описание — напиши текст.", `описание «${node.label}» — пусто`);
    return shown(`предложено описание «${node.label}»`, {
      kind: "describe",
      nodeId: node.id,
      label: node.label,
      description,
      ...(str(a.industry, 120) ? { industry: str(a.industry, 120) } : {}),
      ...(str(a.main_purpose, 400) ? { mainPurpose: str(a.main_purpose, 400) } : {}),
    }, ctx);
  }

  if (name === "fill_card") {
    // Одним вызовом — и для выделенных рамкой узлов (20.11: «заполни для
    // всех выделенных»): карточка на каждый узел.
    const names = [...(Array.isArray(a.nodes) ? a.nodes : []), a.node].map((x) => str(x)).filter(Boolean).slice(0, MAX_MANY);
    const nodes = [];
    const missing = [];
    for (const n of names) {
      const node = findNode(ctx.slice, n);
      if (!node) missing.push(n);
      else if (!nodes.some((x) => x.id === node.id)) nodes.push(node);
    }
    if (!nodes.length) return refuse(`${names.map((x) => `«${x}»`).join(", ") || "Узлов"} нет на открытом графе.`, "заполнить карточку — узлов нет");
    const out = shown(
      nodes.length === 1 ? `предложено заполнить карточку «${nodes[0].label}»` : `предложено заполнить карточки: ${nodes.length}`,
      undefined,
      ctx,
    );
    delete out.proposal;
    out.proposals = nodes.map((node) => ({ kind: "fillcard", nodeId: node.id, label: node.label, nodeKind: node.kind, why }));
    if (missing.length) out.result.missing = missing;
    return out;
  }

  if (name === "bookmark_nodes") {
    const nodes = [];
    for (const n of (Array.isArray(a.names) ? a.names : []).map((x) => str(x)).filter(Boolean).slice(0, 20)) {
      const node = findNode(ctx.slice, n);
      if (node && !nodes.some((x) => x.id === node.id)) nodes.push({ id: node.id, label: node.label });
    }
    if (!nodes.length) return refuse("Таких узлов на открытом графе нет.", "закладки — узлов нет");
    const remove = a.remove === true;
    return shown(`${remove ? "убрать из закладок" : "в закладки"}: ${nodes.map((x) => `«${x.label}»`).join(", ")}`, { kind: "bookmark", nodes, remove }, ctx);
  }

  if (name === "find_sources") {
    const label = str(a.product);
    const direction = a.direction === "up" ? "up" : "down";
    const [node] = findProducts(ctx.slice, label);
    if (!node) return refuse(`«${label}» нет на открытом графе — источники ищутся для шага от узла графа.`, `источники для «${label}» — на графе нет`);
    return shown(`предложен поиск источников для «${node.label}» ${direction === "up" ? "вверх" : "вниз"}${a.web ? " в интернете" : ""}`, {
      kind: "sources",
      nodeId: node.id,
      label: node.label,
      direction,
      web: a.web === true,
      why,
    }, ctx);
  }

  if (name === "delete_nodes") {
    const names = (Array.isArray(a.names) ? a.names : []).map((n) => str(n)).filter(Boolean).slice(0, 10);
    const nodes = [];
    for (const n of names) {
      const node = findNode(ctx.slice, n) ?? findAlternatives(ctx.slice, n).find((x) => x.label.toLowerCase() === n.toLowerCase());
      if (node && !nodes.some((x) => x.id === node.id)) nodes.push({ id: node.id, label: node.label });
    }
    if (!nodes.length) return refuse("Таких узлов на открытом графе нет.", "удалить — узлов нет");
    return shown(`предложено удалить: ${nodes.map((x) => `«${x.label}»`).join(", ")}`, { kind: "delete", nodes, why }, ctx);
  }

  if (name === "audit_graph") {
    const { auditGraph } = require("./analysis");
    const r = auditGraph(ctx.slice, { codesOf: codesOf() });
    const c = r.counts;
    return {
      result: r,
      summary: `проверка графа: без описания ${c.withoutDescription}, без баланса ${c.withoutBalance}, дублей ${c.duplicateGroups}`,
    };
  }

  if (name === "chain_balance") {
    const { chainBalance } = require("./analysis");
    const r = chainBalance(ctx.slice, str(a.product), str(a.raw));
    return {
      result: r,
      summary: r.error ? `сквозной баланс — ${r.error}` : `сквозной баланс «${r.product}»: сырья ${r.rawMaterials.length}, не разложено ${r.unresolved.length}`,
    };
  }

  if (name === "compare_routes") {
    const { compareRoutes } = require("./analysis");
    const product = str(a.product);
    const direction = a.direction === "down" ? "down" : "up";
    let card = null;
    if (sourcesStoreKind() === "pg" && ctx.conn) {
      card = await readPublicCard(ctx.conn, product).catch(() => null);
    }
    const r = compareRoutes(ctx.slice, product, direction, card);
    return { result: r, summary: `сравнение способов «${r.product}»: ${r.total}` };
  }

  if (name === "gisp_check") {
    const { gispCheck } = require("./analysis");
    let names = (Array.isArray(a.products) ? a.products : []).map((x) => str(x)).filter(Boolean);
    const explicitNames = names.length > 0;
    const selection = ctx.slice.selection?.filter((x) => x.kind === "product") ?? [];
    const selected = ctx.slice.products.find((p) => p.id === ctx.slice.selectedId);
    if (!names.length) names = (selection.length ? selection : selected ? [selected] : ctx.slice.products).map((p) => p.label);
    names = [...new Set(names)];
    const limited = names.length > 200 || (!explicitNames && !selection.length && !selected && ctx.slice.graphTruncated);
    const r = await gispCheck(names.slice(0, 200), { signal: ctx.signal });
    return {
      result: limited ? { ...r, coverage: "Проверена только часть продуктов. Для подробностей укажи нужные названия." } : r,
      summary: r.ready ? `ГИСП: в реестре ${r.found.length} из ${r.checked}` : "ГИСП — база не подключена",
      ...(r.ready ? { sources: [{ title: "Реестр российской промышленной продукции (ГИСП)", url: "https://gisp.gov.ru/pp719v2/pub/prod/" }] } : {}),
    };
  }

  if (name === "find_route") {
    const { findRoute } = require("./analysis");
    const to = str(a.to);
    const from = str(a.from);
    const depth = Math.min(6, Math.max(1, Number(a.depth) || 4));
    const cardOf =
      sourcesStoreKind() === "pg" && ctx.conn
        ? (n) => readPublicCard(ctx.conn, n).catch(() => null)
        : null;
    const r = await findRoute(ctx.slice, to, from, { cardOf, depth });
    return {
      result: cardOf ? r : { ...r, note: "база знаний недоступна — искал только по открытому графу" },
      summary: `маршрут к «${to}»${from ? ` от «${from}»: ${r.found ? `путей ${r.paths.length}` : "не найден"}` : `: уровней ${r.levels.length}`}`,
    };
  }

  if (name === "undo_actions") {
    return shown("предложено отменить действия прошлого ответа", { kind: "undo", why }, ctx);
  }

  if (name === "propose_plan") {
    const title = str(a.title, 200);
    const steps = (Array.isArray(a.steps) ? a.steps : []).map((x) => str(x, 300)).filter(Boolean).slice(0, 20);
    if (!title || !steps.length) return refuse("Нужны название и пункты плана.", "план — пусто");
    const requests = Number.isFinite(Number(a.requests)) && Number(a.requests) > 0 ? Math.round(Number(a.requests)) : undefined;
    return {
      result: { ok: true, note: PLAN_NOTE },
      summary: `предложен план «${title}»: ${steps.length} пунктов`,
      proposal: { kind: "plan", title, steps, ...(requests ? { requests } : {}) },
    };
  }

  if (name === "make_report") {
    const title = str(a.title, 200) || "Отчёт";
    return { result: { ok: true, note: REPORT_NOTE }, summary: `отчёт «${title}»`, proposal: { kind: "report", title } };
  }

  if (name === "undo_layout") {
    return shown("предложено вернуть прежнюю раскладку", { kind: "unlayout" }, ctx);
  }

  if (name === "relayout") {
    return shown("предложено разложить граф заново", { kind: "layout", why }, ctx);
  }

  if (name === "check_steps") {
    if (ctx.stepCheckUsed) return refuse("Допустима одна проверка шагов на сообщение.", "лимит проверок шагов");
    const wanted = (Array.isArray(a.transformations) ? a.transformations : []).map((n) => str(n)).filter(Boolean);
    const steps = [];
    for (const n of wanted) {
      const [t] = findTransformations(ctx.slice, n);
      if (t && !steps.some((x) => x.id === t.id)) steps.push(t);
    }
    if (!steps.length) return { result: { error: "Таких преобразований на графе нет — названия есть в справке и graph_node." }, summary: "проверка шагов — не нашлось" };
    ctx.stepCheckUsed = true;
    const { readCheckBody } = require("../step/utils/stepCheck");
    const { checkStep } = require("../step/check");
    const batch = steps.slice(0, MAX_CHECKS);
    // Параллельно: проверка — запрос на десятки секунд, по очереди пять
    // таких — минуты ожидания в чате.
    const results = await Promise.all(
      batch.map(async (t) => {
        const c = readCheckBody({ transformation: { name: t.label }, inputs: t.inputs, outputs: t.outputs });
        if (c.error) return { transformation: t.label, verdict: "skip", summary: "у преобразования нет сырья или продуктов на графе" };
        try {
          const { result } = await checkStep(c, { provider: ctx.provider, model: ctx.model, signal: ctx.signal });
          return result
            ? { transformation: t.label, verdict: result.verdict, summary: result.summary, renames: result.renames, rename_transformation: result.transformation?.name }
            : { transformation: t.label, verdict: "error", summary: "модель ответила не по схеме" };
        } catch (e) {
          if (ctx.signal?.aborted) throw e;
          return {
            transformation: t.label,
            verdict: "error",
            summary: isProviderLimitError(e) ? e.message : "Проверка временно недоступна.",
          };
        }
      }),
    );
    const count = (v) => results.filter((r) => r.verdict === v).length;
    return {
      result: { checked: results, notChecked: steps.length - batch.length },
      summary: `проверка шагов: ${results.length} — верно ${count("ok")}, исправить ${count("fix")}, ошибочно ${count("wrong")}${count("error") ? `, не проверено ${count("error")}` : ""}`,
      // Каждая проверка — запрос к модели: человек видит их в счётчике.
      requests: results.filter((r) => r.verdict !== "skip").length,
    };
  }

  if (name === "add_product") {
    const label = str(a.name, 200).replace(/\s+/g, " ");
    if (!label) return refuse("Нужно название продукта.", "добавить продукт — без названия");
    const [same] = findProducts(ctx.slice, label);
    if (same && same.label.toLowerCase() === label.toLowerCase()) {
      return refuse(`«${same.label}» уже есть на графе — покажи его (show_nodes).`, `добавить «${label}» — уже на графе`);
    }
    const [near] = a.near ? findProducts(ctx.slice, str(a.near)) : [];
    // id нового узла — отсюда: «добавь автомобиль и построй от него шаг»
    // в том же ответе — шаг от узла, которого на графе ещё нет. Узел сразу
    // встаёт в срез, и propose_step его находит; клиент создаёт узел с
    // этим id.
    const id = `chat-${crypto.randomUUID()}`;
    ctx.slice.products.push({ id, label });
    return shown(`предложено добавить продукт «${label}»`, {
      kind: "add",
      id,
      label,
      ...(near ? { nearId: near.id, nearLabel: near.label } : {}),
      why,
    }, ctx);
  }

  if (name === "propose_merge") {
    const fromName = str(a.node);
    const intoName = str(a.into);
    const [from] = findProducts(ctx.slice, fromName);
    const into = from && findProducts(ctx.slice, intoName).find((p) => p.id !== from.id);
    if (!from || !into) {
      return refuse(
        "Объединяются два разных узла-продукта, которые оба есть на открытом графе; одного из них нет.",
        `объединить «${fromName}» и «${intoName}» — узлов нет`,
      );
    }
    return shown(`предложено объединить «${from.label}» → «${into.label}»`, {
      kind: "merge",
      fromId: from.id,
      fromLabel: from.label,
      intoId: into.id,
      intoLabel: into.label,
      why,
    }, ctx);
  }

  if (name === "product_card" || name === "search_sources") {
    if (sourcesStoreKind() !== "pg" || !ctx.conn) {
      return { result: { error: "База знаний недоступна (нужна база источников в PostgreSQL)." }, summary: "база знаний недоступна" };
    }
  }

  if (name === "product_card") {
    const product = str(a.name);
    const card = await readPublicCard(ctx.conn, product);
    if (!card) return { result: { error: "В названии нет слов, по которым искать." }, summary: `карточка «${product}» — пусто` };
    const n = card.counts;
    return {
      result: briefCard(card, findProducts(ctx.slice, product).length > 0),
      sources: [card.sections.up, card.sections.down].flatMap((sections) =>
        sections.slice(0, 6).map((s) => ({ title: `${s.docTitle} · ${s.title} (${s.pages})`, url: s.url }))),
      summary: `карточка «${product}»: разделов ${n.sectionsUp + n.sectionsDown}`,
    };
  }

  if (name === "search_sources") {
    const query = str(a.query);
    const direction = ["up", "down"].includes(a.direction) ? a.direction : null;
    const product = str(a.product);
    const { chunksReady } = require("../knowledge/chunks");
    if (!(await chunksReady(ctx.conn))) {
      return { result: { error: "Поиск по тексту ИТС не настроен (npm run pg:migrate)." }, summary: "поиск по ИТС недоступен" };
    }
    const found = await require("../knowledge/search").searchSections(ctx.conn, query, { limit: 5, product, direction });
    return {
      result: {
        results: found.map((r) => ({
          source: `${r.docTitle} · ${r.title} (${r.pages})`,
          excerpt: r.excerpt.replace(/\*\*/g, "").replace(/\s+/g, " ").slice(0, 600),
          allWords: r.match === "all",
        })),
      },
      sources: found.map((r) => ({ title: `${r.docTitle} · ${r.title} (${r.pages})`, url: r.url })),
      summary: `поиск в ИТС «${query}»${product ? ` у «${product}» ${DIRECTION[direction] ?? ""}` : ""}: ${found.length}`,
    };
  }

  return { result: { error: `Нет инструмента ${name}` }, summary: `нет инструмента ${name}` };
}

function readPublicCard(conn, product) {
  return require("../knowledge/product").productCard(conn, product, { includeBalances: false });
}

module.exports = { TOOLS, toolsFor, runTool, briefCard, readKinds, PROPOSAL_KINDS, PROPOSAL_TOOLS, DEFAULT_KINDS };
