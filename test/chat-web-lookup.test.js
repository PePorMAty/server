const { test } = require("node:test");
const assert = require("node:assert/strict");
const { lookup } = require("../routes/chat/webLookup");

const slice = {
  products: [{ id: "p", label: "Кумол" }],
  name: "private graph",
  recent: [{ details: "private chat data" }],
};
const reserve = (run) => run();

test("в поиск уходят только название продукта и параметры публичного поиска", async () => {
  const result = await lookup(
    { nodeId: "p", topic: "price", region: "RU", currency: "RUB", query: "private chat data" },
    { slice },
    {
      apiKey: "test",
      reserve,
      fetchSearch: async (url, options) => {
        assert.equal(url.origin, "https://api.search.brave.com");
        assert.match(url.searchParams.get("q"), /Кумол.*1 kg.*RUB/);
        assert.doesNotMatch(url.href, /private/);
        assert.equal(options.redirect, "error");
        return Response.json({ web: { results: [
          { url: "https://example.com/cumene", title: "Поставщик", description: "Цена за тонну" },
          { url: "javascript:alert(1)", title: "invalid" },
        ] } });
      },
    },
  );

  assert.equal(result.product, "Кумол");
  assert.deepEqual(result.sources.map((source) => source.url), ["https://example.com/cumene"]);
  assert.ok(Number.isFinite(Date.parse(result.searchedAt)));
});

test("поиск требует существующий продукт и отклоняет метку со ссылкой", async () => {
  const deps = { apiKey: "test", reserve, fetchSearch: () => assert.fail("Не ожидается вызов поиска") };
  assert.ok((await lookup({ nodeId: "missing", topic: "price" }, { slice }, deps)).error);
  const invalid = { products: [{ id: "p", label: "https://example.com/private" }] };
  assert.ok((await lookup({ nodeId: "p", topic: "price" }, { slice: invalid }, deps)).error);
});

test("повторный поиск из кэша обходится без нового внешнего вызова", async () => {
  let calls = 0;
  const deps = { apiKey: "test", reserve, fetchSearch: async () => {
    calls++;
    return Response.json({ web: { results: [{ url: "https://example.org", title: "Источник" }] } });
  } };
  const args = { nodeId: "p", topic: "properties" };
  const first = await lookup(args, { slice }, deps);
  const again = await lookup(args, { slice }, deps);
  assert.equal(calls, 1);
  assert.equal(first.requests, 1);
  assert.equal(again.requests, 0);
});

test("отмена внешнего поиска передаётся провайдеру", async () => {
  const controller = new AbortController();
  const response = lookup(
    { nodeId: "p", topic: "suppliers" },
    { slice, signal: controller.signal },
    {
      apiKey: "test",
      reserve,
      fetchSearch: (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    },
  );
  controller.abort();
  await assert.rejects(response, { name: "AbortError" });
});
