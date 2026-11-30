const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_DB_PATH = path.resolve(__dirname, "../data/provider-budget.sqlite");
const UNAVAILABLE = "Счётчик запросов к внешним сервисам недоступен. Повторите позже.";
let bootId;

class ProviderLimitError extends Error {
  constructor(code, status, message, retryAfter) {
    super(message);
    this.name = "ProviderLimitError";
    this.code = code;
    this.status = status;
    if (retryAfter != null) this.retryAfter = retryAfter;
  }
}

function isProviderLimitError(error) {
  return error instanceof ProviderLimitError;
}

function positiveInt(raw, fallback, min) {
  if (raw == null || raw === "") return fallback;
  const value = Number(raw);
  if (/^\d+$/.test(String(raw)) && Number.isSafeInteger(value) && value >= min) return value;
  throw new Error("invalid provider budget configuration");
}

function processStart(pid) {
  if (process.platform !== "linux") return null;
  try {
    bootId ??= fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 2 can contain spaces and parentheses. The remaining fields start at 3.
    return `${bootId}:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`;
  } catch {
    return null;
  }
}

function ownerAlive({ pid, started }) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error.code !== "ESRCH";
  }
  const current = processStart(pid);
  return !started || !current || started === current;
}

function createProviderBudget({ dbPath, dailyLimit, maxConcurrent, now = () => new Date() }) {
  let db;
  let acquire;
  let release;

  function open() {
    const Database = require("better-sqlite3");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const opened = new Database(dbPath, { timeout: 500 });
    try {
      opened.pragma("journal_mode = WAL");
      opened.exec(`
        CREATE TABLE IF NOT EXISTS daily_calls (
          day TEXT PRIMARY KEY,
          attempts INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS active_calls (
          id TEXT PRIMARY KEY,
          pid INTEGER NOT NULL,
          started TEXT
        );
      `);

      const listActive = opened.prepare("SELECT id, pid, started FROM active_calls");
      const remove = opened.prepare("DELETE FROM active_calls WHERE id = ?");
      const add = opened.prepare("INSERT INTO active_calls (id, pid, started) VALUES (?, ?, ?)");
      const usage = opened.prepare("SELECT attempts FROM daily_calls WHERE day = ?");
      const count = opened.prepare(`
        INSERT INTO daily_calls (day, attempts) VALUES (?, 1)
        ON CONFLICT (day) DO UPDATE SET attempts = attempts + 1
      `);
      const started = processStart(process.pid);

      acquire = opened.transaction((id) => {
        const current = now();
        const day = current.toISOString().slice(0, 10);
        if ((usage.get(day)?.attempts ?? 0) >= dailyLimit) {
          const midnight = Date.parse(`${day}T00:00:00.000Z`) + 86400000;
          const retryAfter = Math.ceil((midnight - current.getTime()) / 1000);
          throw new ProviderLimitError(
            "PROVIDER_DAILY_LIMIT", 429,
            "Дневной лимит запросов к внешним сервисам исчерпан. Он обновится в полночь по UTC.",
            retryAfter,
          );
        }

        let active = 0;
        for (const owner of listActive.all()) {
          if (ownerAlive(owner)) active++;
          else remove.run(owner.id);
        }
        if (active >= maxConcurrent) {
          throw new ProviderLimitError(
            "PROVIDER_BUSY", 429,
            "Все места для запросов к внешним сервисам заняты. Повторите немного позже.",
            5,
          );
        }

        count.run(day);
        add.run(id, process.pid, started);
      }).immediate;
      release = remove;
      db = opened;
    } catch (error) {
      opened.close();
      throw error;
    }
  }

  return {
    async run(operation, { signal } = {}) {
      signal?.throwIfAborted();
      const id = randomUUID();
      try {
        if (!db) open();
        acquire(id);
      } catch (error) {
        if (isProviderLimitError(error)) throw error;
        console.error("[provider-budget] cannot reserve an outbound attempt");
        throw new ProviderLimitError("PROVIDER_BUDGET_UNAVAILABLE", 503, UNAVAILABLE);
      }

      try {
        return await operation();
      } finally {
        try {
          release.run(id);
        } catch {
          console.error("[provider-budget] cannot release an outbound slot");
        }
      }
    },
    close() {
      db?.close();
      db = undefined;
    },
  };
}

let budget;
async function runProviderCall(operation, options) {
  if (!budget) {
    try {
      budget = createProviderBudget({
        dbPath: process.env.PROVIDER_BUDGET_DB_PATH || DEFAULT_DB_PATH,
        dailyLimit: positiveInt(process.env.PROVIDER_DAILY_LIMIT, 100, 0),
        maxConcurrent: positiveInt(process.env.PROVIDER_MAX_CONCURRENT, 4, 1),
      });
    } catch {
      console.error("[provider-budget] invalid limit configuration");
      throw new ProviderLimitError("PROVIDER_BUDGET_UNAVAILABLE", 503, UNAVAILABLE);
    }
  }
  return budget.run(operation, options);
}

module.exports = { createProviderBudget, runProviderCall, isProviderLimitError };
