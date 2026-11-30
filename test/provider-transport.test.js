const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

test("transport holds streaming slots and accounts for retries without leaking provider secrets", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "provider-transport-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previousEnv = process.env;
  const previousFetch = global.fetch;
  process.env = {
    ...previousEnv,
    QWEN_API_KEY: "secret-key-sentinel",
    GPT_API_KEY: "secret-openai-sentinel",
    QWEN_BASE_URL: "https://example.org/v1",
    QWEN_SEARCH_MODE: "responses",
    PROVIDER_BUDGET_DB_PATH: path.join(dir, "provider.sqlite"),
    PROVIDER_DAILY_LIMIT: "3",
    PROVIDER_MAX_CONCURRENT: "1",
  };
  t.after(() => {
    process.env = previousEnv;
    global.fetch = previousFetch;
  });

  let body;
  let onRead;
  const reading = new Promise((resolve) => { onRead = resolve; });
  let requests = 0;
  global.fetch = async (url) => {
    requests++;
    if (String(url).startsWith("https://api.openai.com/")) {
      return new Response(JSON.stringify({
        error: { message: "Invalid key secret-openai-sentinel" },
      }), { status: 401, headers: { "Content-Type": "application/json" } });
    }
    if (String(url).endsWith("/responses")) {
      const stream = new ReadableStream({
        start(controller) { body = controller; },
        pull() { onRead(); },
      }, { highWaterMark: 0 });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({
      error: { message: "enable_thinking is unsupported. Key: secret-key-sentinel" },
    }), { status: 400, headers: { "Content-Type": "application/json" } });
  };
  const logs = [];
  for (const level of ["log", "warn", "error"]) {
    t.mock.method(console, level, (...args) => logs.push(args.join(" ")));
  }

  const { callChatTools, callOpenAIResponses, callOpenAIResponsesRaw } = require("../routes/sources/utils/openai");
  const openAI = { provider: "openai", payload: { input: "test" } };
  await assert.rejects(callOpenAIResponsesRaw(openAI), (error) => {
    assert.match(error.message, /Провайдер не принял ключ API/);
    assert.doesNotMatch(error.message, /secret-openai-sentinel/);
    return true;
  });
  const search = callOpenAIResponses({ provider: "qwen", query: "example", prompt: "test", maxItems: 1 });
  await Promise.race([reading, search]);
  try {
    await assert.rejects(callChatTools({ provider: "qwen", messages: [] }), {
      code: "PROVIDER_BUSY", status: 429,
    });
  } finally {
    const event = {
      type: "response.completed",
      response: {
        status: "completed",
        output: [
          { type: "web_search_call", action: { sources: [{ url: "https://example.org/source" }] } },
          { type: "message", content: [{ text: '{"items":[{"title":"Test"}]}' }] },
        ],
      },
    };
    body.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    body.close();
    assert.deepEqual((await search).searched_urls, ["https://example.org/source"]);
  }

  const limited = { code: "PROVIDER_DAILY_LIMIT", status: 429 };
  await assert.rejects(callChatTools({ provider: "qwen", messages: [] }), limited);
  await assert.rejects(callOpenAIResponsesRaw(openAI), limited);
  assert.equal(requests, 3);
  assert.doesNotMatch(logs.join("\n"), /secret|keyPrefix/i);
});
