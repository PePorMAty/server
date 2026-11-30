// routes/step/aggregate.js
//
// POST /gpt/step/aggregate — обобщить найденные источники в РОВНО ОДИН
// следующий шаг производственной цепочки. Вывод модели — Markdown по
// заданному шаблону, либо ровно строка "needs-sources".
//
// Совместимость: существующий /gpt/sources/aggregate НЕ трогаем. Этот роут параллельный.

const express = require("express");
const router = express.Router();

const {
  callOpenAIResponsesRaw,
  extractOutputText,
  explainBadAnswer,
  pickTechnologyBlocksFromSources,
} = require("../sources/utils");

const {
  buildStepAggregatePrompts,
  stepAggregateDefaults,
} = require("./utils/prompts");
const { withoutProspective } = require("../local-sources/utils/prospective");
const localStore = require("../local-sources/utils/store");
const { skippedIntermediates, levelFollowUp, acceptFollowUp, mainStep, isStream } = require("./utils/levelSkip");
const { sufficiencyOf } = require("./utils/aggregateSufficiency");
const { splitProductList } = require("./utils/productList");
const { withSearchHints, searchProductsOf } = require("./utils/searchHints");
const { promptsVersion: activePromptsVersion } = require("./utils/promptVersion");
const { outputProblem, outputFollowUp, acceptOutputFollowUp } = require("./utils/outputCheck");

/**
 * Промежуточные продукты раздела базы — строкой в начале его блока. В конце
 * её срезала бы обрезка блока (описание раздела — до 2500 знаков, как и
 * блок). Правило промпта о перепрыгивании уровня ссылается на эту строку.
 * База недоступна — блоки как были: подсказка, а не условие обобщения.
 */
async function intermediatesOf(picked) {
  try {
    return await localStore.sectionIntermediates(picked.map((s) => s?.sectionId));
  } catch (e) {
    console.warn("[step/aggregate] промежуточные продукты разделов недоступны:", e.message);
    return new Map();
  }
}

function withIntermediates(picked, blocks, mid) {
  return blocks.map((b, i) => {
    // Потоки (алкилат, реакционная масса, масло) — не продукты: увидев
    // «Алкилат» в списке, модель брала его выходом шага.
    const list = (mid.get(Number(picked[i]?.sectionId)) ?? []).filter((p) => !isStream(p));
    return list?.length ? `Промежуточные продукты раздела: ${list.join(", ")}.\n${b}` : b;
  });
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

function clip(s, limit) {
  const t = String(s || "").trim();
  return t.length > limit ? t.slice(0, limit) + "…" : t;
}

// Парсит "needs-sources" маркер и опциональный хвост с перечислением продуктов.
// Формат, который мы принимаем от модели:
//   "needs-sources"
//   либо
//   "needs-sources: аммиак, синтез-газ"
//   либо просто Markdown.
function parseNeedsSources(text) {
  if (!text) return null;
  const firstLine = text.split("\n", 1)[0].trim().toLowerCase();
  if (firstLine === "needs-sources") {
    return { insufficientProducts: [] };
  }
  const m = text.match(/^needs-sources\s*[:\-]\s*(.+)$/im);
  if (m) {
    return { insufficientProducts: splitProductList(m[1]) };
  }
  return null;
}

// Промпт обобщения по умолчанию — окно «Редактировать промпт обобщения»
// показывает его, а не свою копию: копия на клиенте отставала от сервера.
router.get("/gpt/step/aggregate/prompt", (req, res) => {
  const direction = req.query?.direction === "up" ? "up" : "down";
  res.json({ success: true, direction, ...stepAggregateDefaults(direction) });
});

/**
 * Ответ без переписанных входных данных: после «Примечаний» модель порой
 * повторяет разделы запроса — родословную, раскрываемый продукт, цепочку,
 * текстовые блоки (шаблон v4, 2026-11-17). Они не часть шага, а клиент
 * показывает ответ человеку целиком.
 */
const ECHO_HEADING =
  /^#{1,2}\s*(Родословная|Текущий раскрываемый продукт|Поисковый продукт Sources|Корневой\/целевой продукт|Существующая цепочка|Текстовые блоки|═{3,})/m;
function withoutEcho(markdown) {
  const text = String(markdown || "");
  const notes = text.search(/^#\s*Примечания/m);
  if (notes < 0) return text;
  const tail = text.slice(notes);
  const echo = tail.search(ECHO_HEADING);
  return echo > 0 ? text.slice(0, notes + echo).trimEnd() : text;
}

router.post("/gpt/step/aggregate", async (req, res) => {
  const t0 = Date.now();

  // ---------- валидация ДО стрима ----------
  const productName = String(req.body?.productName || "").trim();
  const direction = req.body?.direction === "up" ? "up" : "down";
  // Разделы о перспективных технологиях — не источник; в пулах графов,
  // собранных раньше, они ещё встречаются (см. prospective.js).
  const sources = withoutProspective(req.body?.sources);
  const existingChain = req.body?.existingChain ?? "";
  // Родословная раскрываемого продукта (предки по цепочке + он сам) — чтобы
  // обобщение НЕ выбирало следующим продуктом предка (это замкнуло бы петлю).
  const ancestorProducts = Array.isArray(req.body?.ancestorProducts)
    ? req.body.ancestorProducts
        .map((s) => String(s || "").trim())
        .filter(Boolean)
    : [];
  const maxBlockCharsRaw = Number(req.body?.maxBlockChars ?? 2500);
  const maxBlockChars = Number.isFinite(maxBlockCharsRaw)
    ? maxBlockCharsRaw
    : 2500;
  const customSystemPrompt = req.body?.customSystemPrompt
    ? String(req.body.customSystemPrompt).trim()
    : null;
  const customUserPrompt = req.body?.customUserPrompt
    ? String(req.body.customUserPrompt).trim()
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
  if (!sources.length) {
    return res
      .status(400)
      .json({ success: false, error: "sources[] is required" });
  }

  // Отсечка по количеству блоков. Было 5 (как в /sources/aggregate); теперь
  // к найденному моделью добавляются PDF из локальной базы, и в сумме
  // источников бывает больше — берём до 10, локальные первыми. Каждый блок
  // обрезан до maxBlockChars, так что в окно контекста модели это влезает.
  const { picked, blocks: rawBlocks } = pickTechnologyBlocksFromSources(
    sources,
    10,
  );
  const version = activePromptsVersion();
  const searchProducts = version === "v5" ? picked.flatMap(searchProductsOf) : [];
  const normalize = (name) => name.normalize("NFC").toLowerCase().replace(/\s+/g, " ");
  if (searchProducts.some((name) => normalize(name) !== normalize(productName))) {
    return res.status(422).json({
      success: false,
      sufficiency: "unresolved",
      error: "Источники относятся к другому продукту. Найдите источники для выбранного узла и повторите обобщение.",
    });
  }
  const mid = await intermediatesOf(picked);
  const clipped = withIntermediates(picked, rawBlocks, mid).map((b) => clip(b, maxBlockChars));
  // Промпты v4/v5 — со строками стадий и цитатами поиска (utils/searchHints.js);
  // прежние их не ждут. STEP_SEARCH_HINTS=off в .env — блок без строк, как до
  // 2026-11-17: сравнить на боевом сервере без выкладки.
  const hints = version !== "legacy" && process.env.STEP_SEARCH_HINTS !== "off";
  const blocks = (hints ? withSearchHints(picked, clipped) : clipped).filter(Boolean);

  if (blocks.length < 1) {
    return res.status(400).json({
      success: false,
      error: "Need at least 1 technology_description block to aggregate",
      got: blocks.length,
    });
  }

  // ---------- heartbeat ----------
  const stream = startAntiIdle(res, req, { heartbeatMs: 15000 });
  const reply = (status, obj) => {
    stream.stop();
    if (stream.aborted) return;
    return res.end(
      JSON.stringify({ ...obj, http_status: status, took_ms: Date.now() - t0 }),
    );
  };

  try {
    // Промпт по направлению (UP — зеркало DOWN). Правленый в окне построения
    // текст заполняется теми же данными, что и шаблон по умолчанию.
    const { SYSTEM: effectiveSystem, USER_PROMPT: effectiveUser, version: promptsVersion } =
      buildStepAggregatePrompts({
        productName,
        sourceCurrentProduct: searchProducts.length ? productName : undefined,
        existingChain,
        blocks,
        ancestorProducts,
        direction,
        customSystem: customSystemPrompt,
        customUser: customUserPrompt,
      });

    const payload = {
      model: "gpt-5-mini",
      instructions: effectiveSystem,
      input: effectiveUser,
      truncation: "auto",
      max_output_tokens: 16000,
    };

    const resp = await callOpenAIResponsesRaw({
      payload,
      timeoutMs: 10 * 60 * 1000,
      provider,
      model,
    });

    const markdown = withoutEcho((extractOutputText(resp) || "").trim());
    if (resp?.status !== "completed" || !markdown) {
      const usedModel = model || resp?.ai?.model || null;
      const whose = usedModel ? `модели «${usedModel}»` : "модели";
      return reply(502, {
        success: false,
        // Обрыв с текстом — отдельный случай: обобщение — Markdown, а не JSON,
        // и общий текст про «обычный текст вместо JSON» здесь не к месту.
        error:
          markdown && resp?.status === "incomplete"
            ? `Обобщение ${whose} оборвалось на пределе длины. Сократите число источников или выберите другую модель.`
            : explainBadAnswer(resp, markdown, usedModel, {
                acc: "обобщение",
                gen: "обобщения",
              }),
        ai: resp?.ai,
        debug: {
          status: resp?.status,
          incomplete_details: resp?.incomplete_details ?? null,
        },
      });
    }

    const needs = parseNeedsSources(markdown);
    if (needs) {
      return reply(200, {
        success: true,
        status: "needs-sources",
        product: productName,
        direction,
        insufficientProducts: needs.insufficientProducts,
      });
    }

    // Перепрыгивание уровня (utils/levelSkip.js): один дозапрос в той же
    // переписке. Не вышло — отдаём первый ответ: он хотя бы правдив в
    // остальном, а шаг человек увидит в превью.
    let finalMarkdown = markdown;
    let levelCheck;
    const skipped =
      direction === "down"
        ? skippedIntermediates(markdown, productName, [...mid.values()].flat())
        : [];
    if (skipped.length) {
      const outputs = mainStep(markdown)?.outputs ?? [];
      console.log(
        `[step/aggregate] «${productName}»: выход ${outputs.join(", ")} — мимо промежуточных ${skipped.join(", ")}; переспрашиваем`,
      );
      levelCheck = { skipped, outputs, changed: false };
      try {
        const again = await callOpenAIResponsesRaw({
          payload: {
            ...payload,
            input: [
              { role: "user", content: effectiveUser },
              { role: "assistant", content: markdown },
              { role: "user", content: levelFollowUp(productName, outputs, skipped) },
            ],
          },
          timeoutMs: 10 * 60 * 1000,
          provider,
          model,
        });
        const fixed = withoutEcho((extractOutputText(again) || "").trim());
        levelCheck.outputsOffered = mainStep(fixed)?.outputs ?? [];
        if (again?.status === "completed" && !parseNeedsSources(fixed) && acceptFollowUp(fixed, skipped)) {
          finalMarkdown = fixed;
          levelCheck.changed = true;
          levelCheck.outputsAfter = mainStep(fixed).outputs;
        }
      } catch (e) {
        console.warn(`[step/aggregate] дозапрос о перепрыгивании уровня не удался: ${e.message}`);
      }
    }

    // Выход — не продукт (utils/outputCheck.js): класс веществ или
    // переработка отходов. Тоже один дозапрос в той же переписке; не вышло —
    // отдаём что есть.
    let outputCheck;
    const problem = direction === "down" ? outputProblem(finalMarkdown, picked) : null;
    if (problem) {
      console.log(
        `[step/aggregate] «${productName}»: выход ${problem.outputs.join(", ")} — ${{ waste: "переработка отходов", generic: "не продукт", mixture: "смесь одной строкой" }[problem.kind]}; переспрашиваем`,
      );
      outputCheck = { kind: problem.kind, outputs: problem.outputs, changed: false };
      try {
        const again = await callOpenAIResponsesRaw({
          payload: {
            ...payload,
            input: [
              { role: "user", content: effectiveUser },
              { role: "assistant", content: finalMarkdown },
              { role: "user", content: outputFollowUp(productName, problem) },
            ],
          },
          timeoutMs: 10 * 60 * 1000,
          provider,
          model,
        });
        const fixed = withoutEcho((extractOutputText(again) || "").trim());
        outputCheck.outputsOffered = mainStep(fixed)?.outputs ?? [];
        if (again?.status === "completed" && !parseNeedsSources(fixed) && acceptOutputFollowUp(fixed, problem)) {
          finalMarkdown = fixed;
          outputCheck.changed = true;
          outputCheck.outputsAfter = mainStep(fixed).outputs;
        }
      } catch (e) {
        console.warn(`[step/aggregate] дозапрос о выходе шага не удался: ${e.message}`);
      }
    }

    return reply(200, {
      success: true,
      product: productName,
      direction,
      aggregated_markdown: finalMarkdown,
      sources: picked,
      // Необязательное: был ли дозапрос о перепрыгивании уровня и что дал.
      ...(levelCheck ? { levelCheck } : {}),
      // Необязательное: был ли дозапрос о выходе-не-продукте и что дал.
      ...(outputCheck ? { outputCheck } : {}),
      // Необязательное: версия промптов (v5 / v4 / legacy, STEP_PROMPTS) и
      // «Достаточность данных» из примечаний v4 — complete / partial /
      // unresolved (partial: «не использовать как полный шаг до проверки»).
      promptsVersion,
      ...(sufficiencyOf(finalMarkdown) ? { sufficiency: sufficiencyOf(finalMarkdown) } : {}),
    });
  } catch (err) {
    return reply(500, {
      success: false,
      error: err?.response?.data || err?.message || "Unknown error",
    });
  }
});

module.exports = router;
module.exports.sufficiencyOf = sufficiencyOf;
module.exports.withoutEcho = withoutEcho;
