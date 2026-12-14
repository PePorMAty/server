const express = require("express");
const { sequelize } = require("./models");
require("dotenv").config();

const graphRoutes = require("./routes/gpt");
const graphFileRoutes = require("./routes/graph-files/graph-files");
const graphBookmarks = require("./routes/graph-files/bookmarks");
const graphHistory = require("./routes/graph-files/history");
const graphBalances = require("./routes/graph-files/material-balances");
const graphProductIds = require("./routes/graph-files/product-ids");
const graphSources = require("./routes/sources/sources");
const graphAggregate = require("./routes/sources/aggregate");
const chainRoutes = require("./routes/chain/chain");
const fillCardRouter = require("./routes/fill-card/fill-card");
const stepSources = require("./routes/step/sources");
const stepAggregate = require("./routes/step/aggregate");
const stepBuild = require("./routes/step/build");
const stepEndUse = require("./routes/step/endUse");
const stepCheck = require("./routes/step/check");
const transformationBetween = require("./routes/transformation-between/transformation-between");
const techDescription = require("./routes/tech-description/tech-description");
const shareRoutes = require("./routes/share/share");
const industryRoutes = require("./routes/industry/industry");
const productCodesRoutes = require("./routes/industry/codes");
const localSourcesRoutes = require("./routes/local-sources/local-sources");
const materialBalanceRoutes = require("./routes/material-balance/material-balance");
const knowledgeRoutes = require("./routes/knowledge/knowledge");
const chatRoutes = require("./routes/chat/chat");
const { createPilotAuth } = require("./routes/auth/auth");
const { configFromEnv } = require("./routes/auth/security");

const app = express();
const PORT = process.env.PORT || 3001;

// Полное отключение всех CORS на backend — фильтр на уровне setHeader
app.use((req, res, next) => {
  const originalSetHeader = res.setHeader;

  res.setHeader = function (name, value) {
    const header = name.toLowerCase();

    if (
      header === "access-control-allow-origin" ||
      header === "access-control-allow-credentials" ||
      header === "access-control-allow-methods" ||
      header === "access-control-allow-headers" ||
      header === "vary"
    ) {
      // блокируем установку CORS-заголовков со стороны Express
      return;
    }

    return originalSetHeader.call(this, name, value);
  };

  next();
});

// Базовый логгинг
app.use((req, res, next) => {
  console.log(`${new Date().toISOString()} - ${req.method} ${req.url}`);
  next();
});

const authConfig = configFromEnv();
const pilotAuth = createPilotAuth({ config: authConfig, pool: authConfig ? require("./db/pool").getPool() : null });
app.use("/api/auth", express.json({ limit: "16kb" }), pilotAuth.router);
app.use("/api/graph-files/:id", pilotAuth.guardGraph);
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

// Медленные запросы — в журнал (pm2 logs): 18.11 после перехода библиотеки
// на PostgreSQL открытие графа на сайте иногда шло минуту, а по отдельности
// каждый запрос отвечал за доли секунды — без журнала не видно, кто держал
// сервер. Вызовы модели и расчёты баланса долгие по природе — их не пишем.
const SLOW_REQUEST_MS = Number(process.env.SLOW_REQUEST_MS) || 3000;
app.use((req, res, next) => {
  const t0 = process.hrtime.bigint();
  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (ms < SLOW_REQUEST_MS) return;
    const url = req.originalUrl.split("?")[0];
    if (url.startsWith("/api/graphs/gpt") || /\/material-balance(\/jobs.*)?$/.test(url)) return;
    console.warn(`[медленно] ${req.method} ${url} → ${res.statusCode} за ${(ms / 1000).toFixed(1)} с`);
  });
  next();
});

// Node занят синхронной работой (SQLite, разбор больших JSON) — все запросы
// ждут. Раз в минуту: если сервер был занят дольше секунды подряд — в журнал.
{
  const { monitorEventLoopDelay } = require("perf_hooks");
  const lag = monitorEventLoopDelay({ resolution: 50 });
  lag.enable();
  setInterval(() => {
    const max = lag.max / 1e6;
    if (max > 1000) console.warn(`[занят] сервер был занят до ${(max / 1000).toFixed(1)} с подряд за последнюю минуту — запросы ждали`);
    lag.reset();
  }, 60_000).unref();
}

// Подключение к PostgreSQL
const connectDB = async () => {
  try {
    await sequelize.authenticate();
    console.log("✅ Connected to PostgreSQL");

    // Безопасная синхронизация - только в development
    if (process.env.NODE_ENV === "development") {
      await sequelize.sync({ alter: false });
      console.log("✅ Database synchronized");
    }
  } catch (error) {
    // БД не обязательна: share (/api/graphs/share) и graph-files работают на
    // файлах, AI-роуты — через OpenAI. Не роняем процесс при недоступной БД —
    // логируем и продолжаем. Откажут только DB-эндпоинты
    // (GET /api/graphs, /api/stats, /api/health).
    console.error(
      "⚠️  PostgreSQL недоступен — продолжаем работу без БД:",
      error.message,
    );
  }
};

connectDB();

// Хранилище библиотеки графов: файлы (по умолчанию) или PostgreSQL
// (GRAPH_STORE=pg, PG-MIGRATION.md, этап 1). Схемы нет — говорим сразу, что
// делать, а не 500 на каждом запросе к библиотеке.
require("./routes/graph-files/store")
  .checkPgStore()
  .then(async ({ kind }) => {
    console.log(`📚 Библиотека графов: ${kind === "pg" ? "PostgreSQL (схема app)" : "файлы data/"}`);
    // Указатель узлов графов для слоя знаний (этап 3б): у графов, где он отстал.
    if (kind !== "pg") return;
    const built = await require("./routes/knowledge/graphIndex").ensureGraphIndex(require("./db/pool").getPool());
    if (!built) console.warn("⚠️  Указатель узлов графов: таблицы нет — выполните `npm run pg:migrate`");
    else if (built.graphs) console.log(`🗂  Указатель узлов графов: пересчитано графов ${built.graphs}, узлов ${built.nodes}`);
  })
  .catch((e) => console.error(`❌ Библиотека графов: ${e.message}`));

// База источников и расчёты баланса: SQLite (по умолчанию) или PostgreSQL
// (SOURCES_STORE=pg, PG-MIGRATION.md, этап 2).
require("./db/sourcesDb")
  .checkSourcesStore()
  .then(async ({ kind, warning }) => {
    console.log(`📄 Источники и расчёты баланса: ${kind === "pg" ? "PostgreSQL (схема app)" : "SQLite в data/"}`);
    if (warning) console.warn(`⚠️  Источники: ${warning}`);
    // Поиск по тексту разделов (этап 3а): куски у разделов, где их ещё нет.
    if (kind !== "pg") return;
    const conn = await require("./routes/local-sources/utils/store").connection();
    const built = await require("./routes/knowledge/chunks").ensureSectionChunks(conn);
    if (!built) console.warn("⚠️  Поиск по разделам: таблицы нет — выполните `npm run pg:migrate`");
    else if (built.sections) console.log(`🔎 Поиск по разделам: нарезано разделов ${built.sections}, кусков ${built.chunks}`);
  })
  .catch((e) => console.error(`❌ Источники и расчёты баланса: ${e.message}`));

// Routes
app.use("/api/graphs", graphRoutes);
app.use("/api/graphs", graphSources);
app.use("/api/graphs", graphAggregate);
app.use("/api/graphs", chainRoutes);
// Закладки, история, расчёты баланса и идентификаторы продуктов монтируются на тот же префикс: их пути
// на сегмент длиннее (/:id/bookmarks), поэтому с «/:id» графов не конфликтуют.
app.use("/api/graph-files", graphFileRoutes);
app.use("/api/graph-files", graphBookmarks);
app.use("/api/graph-files", graphHistory);
app.use("/api/graph-files", graphBalances);
app.use("/api/graph-files", graphProductIds);
app.use("/api/graphs", fillCardRouter);
app.use("/api/graphs", stepSources);
app.use("/api/graphs", stepAggregate);
app.use("/api/graphs", stepBuild);
// «Что делают из продукта» — когда шаг «вниз» не нашёл продолжения.
app.use("/api/graphs", stepEndUse);
// Проверка шага моделью: верно ли «сырьё → продукты» (превью шага, отказ баланса).
app.use("/api/graphs", stepCheck);
app.use("/api/graphs", transformationBetween);
app.use("/api/graphs", techDescription);
app.use("/api/graphs", shareRoutes);
// Материальный баланс преобразования: расчёт моделью в фоне и база готовых.
app.use("/api/graphs", materialBalanceRoutes);
// Чат с ИИ в открытом графе (этап 4 PG-MIGRATION.md).
app.use("/api/graphs", chatRoutes);
// Слой промышленных данных (ГИСП) — свой префикс: это не про графы.
app.use("/api", industryRoutes);
// Коды ОКПД2 и ТН ВЭД моделью по файлам классификаторов («Определение кодов»).
app.use("/api", productCodesRoutes);
// Локальная база источников: PDF заказчика и найденное моделью.
app.use("/api", localSourcesRoutes);
app.use("/api", knowledgeRoutes);

// Health check
app.get("/api/health", async (req, res) => {
  try {
    await sequelize.authenticate();
    res.json({
      status: "OK",
      timestamp: new Date().toISOString(),
      database: "connected",
      environment: process.env.NODE_ENV || "development",
    });
  } catch (error) {
    res.status(503).json({
      status: "Database Error",
      timestamp: new Date().toISOString(),
      database: "disconnected",
      error: error.message,
    });
  }
});

// Получение списка графов
app.get("/api/graphs", async (req, res) => {
  try {
    const { Graph } = require("./models");
    const graphs = await Graph.findAll({
      attributes: [
        "id",
        "name",
        "userPrompt",
        "nodeCount",
        "edgeCount",
        "createdAt",
        "updatedAt",
      ],
      order: [["createdAt", "DESC"]],
    });

    res.json({
      success: true,
      data: graphs,
      count: graphs.length,
    });
  } catch (error) {
    console.error("Error fetching graphs:", error);
    res.status(500).json({
      success: false,
      error: "Failed to fetch graphs",
    });
  }
});

// Статистика системы
app.get("/api/stats", async (req, res) => {
  try {
    const { Graph, Node, Edge } = require("./models");

    const [graphCount, nodeCount, edgeCount] = await Promise.all([
      Graph.count(),
      Node.count(),
      Edge.count(),
    ]);

    // Самые популярные узлы
    const popularNodes = await Node.findAll({
      attributes: ["id", "normalizedLabel", "type", "usageCount"],
      order: [["usageCount", "DESC"]],
      limit: 10,
    });

    res.json({
      success: true,
      data: {
        graphCount,
        nodeCount,
        edgeCount,
        popularNodes,
      },
    });
  } catch (error) {
    console.error("Error fetching stats:", error);
    res.status(500).json({
      success: false,
      error: "Failed to fetch stats",
    });
  }
});

app.get("/api/test", (req, res) => {
  res.send("CORS test OK: " + new Date().toISOString());
});

app.use((err, req, res, next) => {
  if (err?.type === "entity.parse.failed") {
    console.error("JSON PARSE FAILED. Raw body:", req.rawBody);
    return res.status(400).json({
      success: false,
      error: "Invalid JSON body",
      raw: req.rawBody,
    });
  }
  next(err);
});

// Обработка несуществующих маршрутов
app.use((req, res, next) => {
  res.status(404).json({
    success: false,
    error: `Route ${req.method} ${req.originalUrl} not found`,
  });
});

// Централизованная обработка ошибок
app.use((error, req, res, next) => {
  console.error("Unhandled error:", error);
  res.status(500).json({
    success: false,
    error: "Internal server error",
  });
});

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`🚀 Server is running on port ${PORT}`);
  console.log(`📊 Environment: ${process.env.NODE_ENV || "development"}`);
  console.log(`🔗 Health check: http://localhost:${PORT}/api/health`);
});

server.requestTimeout = 0; // отключить таймаут на весь запрос
server.headersTimeout = 0; // отключить таймаут на заголовки
server.keepAliveTimeout = 75_000; // опционально
