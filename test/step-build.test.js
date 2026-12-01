// Разбор шага (POST /api/graphs/gpt/step/build) на подставных ответах модели.
//
// Модель здесь не вызывается: транспорт routes/sources/utils подменён, и
// «ответ разборщика» задаёт сам тест. Проверяются страховки build.js по
// тексту обобщения — что сервер достраивает, когда разборщик теряет или
// путает продукты, и чего не трогает.
//
//   npm test

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

// ---------- подмена транспорта к модели ----------
const utilsPath = require.resolve(path.join(__dirname, "../routes/sources/utils"));
let replies = [];
let modelCalls = 0;
require.cache[utilsPath] = {
  id: utilsPath,
  filename: utilsPath,
  loaded: true,
  exports: {
    callOpenAIResponsesRaw: async () => {
      modelCalls++;
      return { status: "completed", text: JSON.stringify(replies.shift() ?? {}) };
    },
    extractOutputText: (r) => r.text,
    explainBadAnswer: () => "bad answer",
    safeJsonParse: (t) => {
      try {
        return JSON.parse(t);
      } catch {
        return null;
      }
    },
  },
};

const router = require("../routes/step/build.js");
const handle = router.stack.find((l) => l.route?.path === "/gpt/step/build").route.stack[0].handle;

/** Вызвать обработчик как Express; вернуть { status, body }. */
function build(body, reply) {
  replies = reply ? [reply] : [];
  modelCalls = 0;
  return new Promise((resolve) => {
    let out = "";
    const res = {
      statusCode: 200,
      writableEnded: false,
      status(c) { this.statusCode = c; return this; },
      setHeader() {},
      flushHeaders() {},
      on() {},
      write(s) { out += s; },
      end(s) {
        out += s || "";
        this.writableEnded = true;
        const json = JSON.parse(out.trim());
        resolve({ status: json.http_status ?? this.statusCode, body: json });
      },
      json(o) { resolve({ status: this.statusCode, body: o }); },
    };
    handle({ body: { existingSources: [], ...body }, on() {} }, res);
  });
}

const P = (name) => ({ name, description: "", industry: "", mainPurpose: "" });
const TR = { name: "Синтез", description: "", industry: "", mainPurpose: "", notes: [] };
const step = (inputs, outputs, byproducts = []) => ({
  transformation: TR,
  inputProducts: inputs.map(P),
  outputProducts: outputs.map(P),
  byproducts: byproducts.map(P),
});
/** Текст обобщения: основной шаг (+ необязательные альтернативы). */
const text = ({ out, inp, by = "[]", alt = "" }) =>
  `# Новый производственный шаг\n## Шаг\n- **Что производят:** ${out}\n- **Из чего производят:** ${inp}\n- **Побочные продукты:** ${by}\n${alt}`;
const names = (list) => (list || []).map((p) => p.name);

// ---------- дальняя сторона: продукт шага ----------
test("выход, потерянный разборщиком, возвращается по тексту обобщения", async () => {
  const r = await build(
    { productName: "Поликарбонат", direction: "down", existingProducts: ["Поликарбонат"],
      techText: text({ out: "[Бисфенол А]", inp: "[Поликарбонат]" }) },
    step(["Поликарбонат"], ["Диолы поликарбоната"]),
  );
  assert.equal(r.status, 200);
  assert.deepEqual(names(r.body.step.outputProducts), ["Диолы поликарбоната", "Бисфенол А"]);
});

test("выход с переставленными словами — тот же продукт, второй не добавляется", async () => {
  // Живой прогон «Полиамид-6 → нити»: обобщение «Полиамидные технические
  // нити», разборщик «Нити полиамидные технические» — было два выхода.
  const r = await build(
    { productName: "Полиамид-6", direction: "down", existingProducts: ["Полиамид-6"],
      techText: text({ out: "[Полиамидные технические нити]", inp: "[Полиамид-6, стабилизаторы]" }) },
    step(["Полиамид-6", "Стабилизаторы"], ["Нити полиамидные технические"]),
  );
  assert.deepEqual(names(r.body.step.outputProducts), ["Нити полиамидные технические"]);
  // И узел графа с тем же набором слов берётся как есть, без нового узла.
  const g = await build(
    { productName: "Полиамид-6", direction: "down",
      existingProducts: ["Полиамид-6", "Полиамидные технические нити"],
      techText: text({ out: "[Полиамидные технические нити]", inp: "[Полиамид-6]" }) },
    step(["Полиамид-6"], ["Нити полиамидные технические"]),
  );
  assert.deepEqual(names(g.body.step.outputProducts), ["Полиамидные технические нити"]);
  assert.equal(g.body.step.outputProducts[0].isExisting, true);
});

test("пустое «Что производят» — шаг не строится, модель не вызывается", async () => {
  const r = await build({ productName: "Фенол", direction: "down", existingProducts: ["Фенол"],
    techText: text({ out: "[]", inp: "[Фенол]" }) });
  assert.equal(r.status, 422);
  assert.equal(modelCalls, 0);
});

// ---------- ближняя сторона: второе сырьё ----------
test("второе сырьё, потерянное разборщиком, возвращается (с заглавной)", async () => {
  const r = await build(
    { productName: "Фенол", direction: "down", existingProducts: ["Фенол"],
      techText: text({ out: "[Фенолоформальдегидные смолы]", inp: "[Фенол, формальдегид]",
        alt: "# Альтернативы\n## Альтернатива: X\n- **Из чего производят:** [Фенол, Ацетон]" }) },
    step(["Фенол"], ["Фенолоформальдегидные смолы"]),
  );
  // «Формальдегид» — не то же, что «Фенолоформальдегидные смолы»; ацетон из
  // альтернативы в основной шаг не попадает.
  assert.deepEqual(names(r.body.step.inputProducts), ["Фенол", "Формальдегид"]);
});

test("всё на месте — ничего не добавляется", async () => {
  const r = await build(
    { productName: "Бисфенол А", direction: "down", existingProducts: ["Бисфенол А"],
      techText: text({ out: "[Поликарбонат]", inp: "[Бисфенол А, Фосген]" }) },
    step(["Бисфенол А", "Фосген (COCl2)"], ["Поликарбонат"]),
  );
  assert.deepEqual(names(r.body.step.inputProducts), ["Бисфенол А", "Фосген (COCl2)"]);
});

test("сырьё, которое разборщик положил в выходы, не дублируется во входах", async () => {
  const r = await build(
    { productName: "Фенол", direction: "down", existingProducts: ["Фенол"],
      techText: text({ out: "[Бисфенол А]", inp: "[Фенол, Ацетон]" }) },
    step(["Фенол"], ["Бисфенол А", "Ацетон"]),
  );
  assert.deepEqual(names(r.body.step.inputProducts), ["Фенол"]);
});

test("возвращённое сырьё, которое уже есть на графе, берёт имя узла", async () => {
  const r = await build(
    { productName: "Дифенилкарбонат", direction: "down", existingProducts: ["Бисфенол А", "Дифенилкарбонат"],
      techText: text({ out: "[Поликарбонат]", inp: "[Дифенилкарбонат, бисфенол А]", by: "[Фенол]" }) },
    step(["Дифенилкарбонат"], ["Поликарбонат"], ["Фенол"]),
  );
  const added = r.body.step.inputProducts.find((p) => p.name === "Бисфенол А");
  assert.ok(added, names(r.body.step.inputProducts).join(", "));
  assert.equal(added.isExisting, true);
});

test("сравнение по целым словам: «Ацетон технический» — это ацетон, «Бисфенол А» — не фенол", async () => {
  const a = await build(
    { productName: "Фенол", direction: "down", existingProducts: ["Фенол"],
      techText: text({ out: "[Бисфенол А]", inp: "[Фенол, ацетон]" }) },
    step(["Фенол", "Ацетон технический"], ["Бисфенол А"]),
  );
  assert.deepEqual(names(a.body.step.inputProducts), ["Фенол", "Ацетон технический"]);
  const b = await build(
    { productName: "Дифенилкарбонат", direction: "down", existingProducts: ["Дифенилкарбонат"],
      techText: text({ out: "[Поликарбонат]", inp: "[Дифенилкарбонат, Бисфенол А, Фенол]" }) },
    step(["Дифенилкарбонат", "Бисфенол А"], ["Поликарбонат"]),
  );
  assert.deepEqual(names(b.body.step.inputProducts), ["Дифенилкарбонат", "Бисфенол А", "Фенол"]);
});

test("шаг «вверх»: на ближней стороне только раскрываемый продукт", async () => {
  const r = await build(
    { productName: "Фенол", direction: "up", existingProducts: ["Фенол"],
      techText: text({ out: "Фенол", inp: "[Кумол]", by: "[Ацетон]" }) },
    step(["Кумол"], ["Фенол"], ["Ацетон"]),
  );
  assert.deepEqual(names(r.body.step.inputProducts), ["Кумол"]);
  assert.deepEqual(names(r.body.step.outputProducts), ["Фенол"]);
  assert.deepEqual(names(r.body.step.byproducts), ["Ацетон"]);
});

// ---------- побочные продукты ----------
test("побочный продукт, потерянный разборщиком, возвращается (с заглавной)", async () => {
  const r = await build(
    { productName: "Фенол", direction: "down", existingProducts: ["Фенол"],
      techText: text({ out: "[Дифенилкарбонат]", inp: "[Фенол, Диметилкарбонат]", by: "[метанол]" }) },
    step(["Фенол", "Диметилкарбонат"], ["Дифенилкарбонат"]),
  );
  assert.deepEqual(names(r.body.step.byproducts), ["Метанол"]);
});

test("вода и безымянные отходы — не побочные продукты", async () => {
  const r = await build(
    { productName: "Фенол", direction: "down", existingProducts: ["Фенол"],
      techText: text({ out: "[Фенолоформальдегидные смолы]", inp: "[Фенол, Формальдегид]", by: "[вода, отходы]" }) },
    step(["Фенол", "Формальдегид"], ["Фенолоформальдегидные смолы"], ["Вода"]),
  );
  assert.deepEqual(names(r.body.step.byproducts), []);
});

test("побочный продукт, положенный в выходы, переезжает в побочные", async () => {
  const r = await build(
    { productName: "Дифенилкарбонат", direction: "down", existingProducts: ["Дифенилкарбонат"],
      techText: text({ out: "[Поликарбонат]", inp: "[Дифенилкарбонат, Бисфенол А]", by: "[Фенол]" }) },
    step(["Дифенилкарбонат", "Бисфенол А"], ["Поликарбонат", "Фенол"]),
  );
  assert.deepEqual(names(r.body.step.outputProducts), ["Поликарбонат"]);
  assert.deepEqual(names(r.body.step.byproducts), ["Фенол"]);
});

test("старый текст без «Побочных продуктов» — шаг как раньше, побочных нет", async () => {
  const r = await build(
    { productName: "Фенол", direction: "down", existingProducts: ["Фенол"],
      techText: "## Шаг\n- **Что производят:** [Бисфенол А]\n- **Из чего производят:** [Фенол, Ацетон]" },
    { transformation: TR, inputProducts: [P("Фенол"), P("Ацетон")], outputProducts: [P("Бисфенол А")] },
  );
  assert.equal(r.status, 200);
  assert.deepEqual(names(r.body.step.inputProducts), ["Фенол", "Ацетон"]);
  assert.deepEqual(names(r.body.step.outputProducts), ["Бисфенол А"]);
  assert.deepEqual(names(r.body.step.byproducts), []);
});

// ---------- общие названия узлов (2026-11-13) ----------
test("шаг «вверх» от изделия: общие названия узлов уточняются изделием", async () => {
  const r = await build(
    { productName: "Автомобиль", direction: "up", existingProducts: ["Автомобиль", "Шасси"],
      techText: text({ out: "Автомобиль", inp: "[Кузов автомобиля в сборе, Двигатель, Электроника и авионика, Шасси]" }) },
    step(["Кузов автомобиля в сборе", "Двигатель", "Электроника и авионика", "Шасси"], ["Автомобиль"]),
  );
  // «Шасси» уже стоит на графе — берём его как есть.
  assert.deepEqual(names(r.body.step.inputProducts), ["Кузов автомобиля в сборе", "Двигатель (Автомобиль)", "Электроника и авионика (Автомобиль)", "Шасси"]);
  const r2 = await build(
    { productName: "Кузов (BIW)", direction: "up", existingProducts: ["Кузов (BIW)"],
      techText: text({ out: "Кузов (BIW)", inp: "[Рама, Листовая сталь]" }) },
    step(["Рама", "Листовая сталь"], ["Кузов (BIW)"]),
  );
  assert.deepEqual(names(r2.body.step.inputProducts), ["Рама (Кузов)", "Листовая сталь"]);
});

// ---------- запятая в названии ----------
test("«Нейлон 6,6» — одно название: страховка не делит его на «Нейлон 6» и «6»", async () => {
  // Живой прогон v4 2026-11-17 (адипиновая кислота вниз): из «Нейлон 6,6»
  // страховки добавляли выход «6» и второе сырьё «Нейлон 6» — лишние узлы и
  // петля «6 → Формование → 6» на графе.
  const r = await build(
    { productName: "Нейлон 6,6", direction: "down", existingProducts: ["Адипиновая кислота", "Нейлон 6,6"],
      techText: text({ out: "[Волокно нейлона 6,6]", inp: "[Нейлон 6,6]" }) },
    step(["Нейлон 6,6"], ["Волокно нейлона 6,6"]),
  );
  assert.deepEqual(names(r.body.step.inputProducts), ["Нейлон 6,6"]);
  assert.deepEqual(names(r.body.step.outputProducts), ["Волокно нейлона 6,6"]);
});

test("потерянный выход с запятой в названии возвращается целиком («1,2-Дихлорэтан»)", async () => {
  const r = await build(
    { productName: "Этилен", direction: "down", existingProducts: ["Этилен"],
      techText: text({ out: "[1,2-Дихлорэтан]", inp: "[Этилен, Хлор]" }) },
    step(["Этилен", "Хлор"], ["Винилхлорид"]),
  );
  assert.deepEqual(names(r.body.step.outputProducts), ["Винилхлорид", "1,2-Дихлорэтан"]);
});

// ---------- одно вещество под двумя названиями ----------
test("«Оксид углерода IV» в тексте, «Углекислый газ» у разборщика — одно сырьё, не два", async () => {
  // Граф владельца 2026-11-17: в карбоксилировании алкилфенола углекислый газ
  // стоял сырьём дважды — страховка вернула «потерянный» оксид углерода IV.
  const r = await build(
    { productName: "Целевой алкилфенол (ЦАФ)", direction: "down", existingProducts: ["Целевой алкилфенол (ЦАФ)"],
      techText: text({ out: "[Алкилсалициловые кислоты (АСК)]", inp: "[Целевой алкилфенол (ЦАФ), Оксид углерода IV, Гидроксид натрия]" }) },
    step(["Целевой алкилфенол (ЦАФ)", "Углекислый газ", "Гидроксид натрия"], ["Алкилсалициловые кислоты"]),
  );
  assert.deepEqual(names(r.body.step.inputProducts), ["Целевой алкилфенол (ЦАФ)", "Углекислый газ", "Гидроксид натрия"]);
});

test("одно вещество дважды у разборщика — остаётся то, что уже на графе", async () => {
  const r = await build(
    { productName: "Фенол", direction: "down", existingProducts: ["Фенол", "Гидроксид натрия"],
      techText: text({ out: "[Фенолят натрия]", inp: "[Фенол, Едкий натр]" }) },
    step(["Фенол", "Едкий натр", "Гидроксид натрия"], ["Фенолят натрия"]),
  );
  assert.deepEqual(names(r.body.step.inputProducts), ["Фенол", "Гидроксид натрия"]);
  assert.equal(r.body.step.inputProducts[1].isExisting, true);
});

test("близкие, но разные вещества не сливаются: угарный и углекислый газ, этилен и оксид этилена", async () => {
  const r = await build(
    { productName: "Метанол", direction: "down", existingProducts: ["Метанол"],
      techText: text({ out: "[Уксусная кислота]", inp: "[Метанол, Оксид углерода]" }) },
    step(["Метанол", "Угарный газ", "Углекислый газ"], ["Уксусная кислота"]),
  );
  assert.deepEqual(names(r.body.step.inputProducts), ["Метанол", "Угарный газ", "Углекислый газ"]);
  const e = await build(
    { productName: "Этилен", direction: "down", existingProducts: ["Этилен"],
      techText: text({ out: "[Оксид этилена]", inp: "[Этилен, Кислород]" }) },
    step(["Этилен", "Кислород"], ["Оксид этилена"]),
  );
  assert.deepEqual(names(e.body.step.outputProducts), ["Оксид этилена"]);
});

test("частичное обобщение строит документированное преобразование без придуманных продуктов", async () => {
  for (const direction of ["up", "down"]) {
    const productName = direction === "up" ? "Продукт" : "Сырьё";
    const techText = text({ inp: "[Сырьё]", out: "[Продукт]" }) + "\n# Примечания\n- **Достаточность данных:** partial";
    const result = await build({ productName, direction, techText }, step(["Сырьё", "Лишний вход"], ["Продукт", "Лишний выход"]));
    assert.equal(result.status, 200);
    assert.deepEqual(names(result.body.step.inputProducts), ["Сырьё"]);
    assert.deepEqual(names(result.body.step.outputProducts), ["Продукт"]);
    assert.match(result.body.step.transformation.notes.join(" "), /Частично подтверждённый шаг/);
  }
});

test("неустановленное преобразование и частичное без подтверждённой связи отклоняются без модели", async () => {
  for (const [sufficiency, inp, out] of [
    ["unresolved", "[Сырьё]", "[Продукт]"],
    ["partial", "[]", "[Продукт]"],
    ["partial", "[Другое сырьё]", "[Продукт]"],
    ["partial", "[Сырьё]", "[Сырьё]"],
  ]) {
    const techText = text({ inp, out }) + `\n# Примечания\n- **Достаточность данных:** ${sufficiency}`;
    const result = await build({ productName: "Сырьё", direction: "down", techText });
    assert.equal(result.status, 422);
    assert.equal(modelCalls, 0);
  }
});
