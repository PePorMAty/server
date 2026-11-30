const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { promisify } = require("node:util");

const modulePath = require.resolve("../services/providerBudget");
const { createProviderBudget } = require(modulePath);
const runChild = promisify(execFile);

function options(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "provider-budget-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dbPath: path.join(dir, "budget.sqlite"), dailyLimit: 2, maxConcurrent: 1, ...overrides };
}

test("failed attempts count and the daily quota survives a new process until UTC midnight", async (t) => {
  let now = new Date("2026-11-30T23:59:59.999Z");
  const config = options(t);
  const first = createProviderBudget({ ...config, now: () => now });
  t.after(() => first.close());

  await assert.rejects(first.run(() => { throw new Error("transport failed"); }), /transport failed/);
  const { stdout } = await runChild(process.execPath, ["-e", `
    const { createProviderBudget } = require(${JSON.stringify(modulePath)});
    const budget = createProviderBudget({
      ...${JSON.stringify(config)}, now: () => new Date(${JSON.stringify(now)})
    });
    budget.run(() => "child").then(console.log);
  `]);
  assert.equal(stdout.trim(), "child");

  await assert.rejects(first.run(() => assert.fail("must not call provider")), {
    code: "PROVIDER_DAILY_LIMIT", status: 429, retryAfter: 1,
  });

  now = new Date("2026-12-01T00:00:00.000Z");
  assert.equal(await first.run(() => "tomorrow"), "tomorrow");
});

test("active attempts share a concurrency limit and busy requests leave the daily quota available", async (t) => {
  const config = options(t);
  const first = createProviderBudget(config);
  const second = createProviderBudget(config);
  t.after(() => {
    first.close();
    second.close();
  });

  let finish;
  const active = first.run(() => new Promise((resolve) => { finish = resolve; }));
  try {
    await assert.rejects(second.run(() => assert.fail("must not call provider")), {
      code: "PROVIDER_BUSY", status: 429,
    });
  } finally {
    finish("first");
    await active;
  }

  assert.equal(await second.run(() => "second"), "second");
  await assert.rejects(first.run(() => assert.fail("must not call provider")), {
    code: "PROVIDER_DAILY_LIMIT",
  });
});

test("a terminated process frees its slot but keeps the attempt charged", async (t) => {
  const config = options(t);
  const budget = createProviderBudget(config);
  t.after(() => budget.close());

  const { stdout } = await runChild(process.execPath, ["-e", `
    const { createProviderBudget } = require(${JSON.stringify(modulePath)});
    const budget = createProviderBudget(${JSON.stringify(config)});
    budget.run(() => {
      console.log("started");
      return new Promise(() => {});
    });
  `]);
  assert.equal(stdout.trim(), "started");
  assert.equal(await budget.run(() => "next"), "next");
  await assert.rejects(budget.run(() => assert.fail("must not call provider")), {
    code: "PROVIDER_DAILY_LIMIT",
  });
});

test("an already aborted request spends no quota", async (t) => {
  const budget = createProviderBudget(options(t, { dailyLimit: 1 }));
  t.after(() => budget.close());

  const signal = AbortSignal.abort();
  await assert.rejects(budget.run(() => assert.fail("must not call provider"), { signal }), {
    name: "AbortError",
  });
  assert.equal(await budget.run(() => "allowed"), "allowed");
});

test("a missing store fails closed and returns a safe error", async (t) => {
  const config = options(t);
  fs.writeFileSync(config.dbPath, "this is not a database");
  const budget = createProviderBudget(config);
  t.after(() => budget.close());

  await assert.rejects(budget.run(() => assert.fail("must not call provider")), {
    code: "PROVIDER_BUDGET_UNAVAILABLE", status: 503,
  });
});
