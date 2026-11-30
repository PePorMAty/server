const SEARCH_URL = "https://api.search.brave.com/res/v1/web/search";
const TOPIC_QUERIES = {
  price: "price per 1 kg supplier price per tonne wholesale",
  properties: "material technical properties datasheet",
  uses: "industrial uses applications",
  suppliers: "manufacturers suppliers",
  safety: "safety data sheet handling storage",
  overview: "material overview industrial information",
};
const TOPICS = Object.keys(TOPIC_QUERIES);
const MARKETS = {
  RU: "Россия",
  US: "United States",
  GB: "United Kingdom",
  DE: "Deutschland",
  KZ: "Казахстан",
  CN: "China",
  IN: "India",
};
const REGIONS = Object.keys(MARKETS);
const CURRENCIES = ["RUB", "USD", "EUR", "GBP", "KZT", "CNY", "INR"];
const MAX_RESULTS = 5;
const MAX_CACHE_ENTRIES = 100;
const CACHE_MS = 15 * 60_000;
const LOOKUP_TIMEOUT_MS = 8_000;
const cache = new Map();

const clean = (value, max) => typeof value === "string" ? value.replace(/[\s\p{C}]+/gu, " ").trim().slice(0, max) : "";
const safeResult = ({ title, description, url } = {}) => {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.href.length > 700) return null;
    return {
      title: clean(title, 120) || parsed.hostname,
      snippet: clean(description, 420),
      url: parsed.href,
    };
  } catch {
    return null;
  }
};

async function lookup(args, ctx, {
  apiKey = process.env.BRAVE_SEARCH_API_KEY,
  fetchSearch = fetch,
  reserve = (...params) => require("../../services/providerBudget").runProviderCall(...params),
} = {}) {
  const { nodeId, topic, region, currency } = args ?? {};
  const product = ctx.slice?.products?.find(({ id }) => id === nodeId)?.label;
  if (!product || typeof product !== "string" || product.length > 80 ||
      !/^[\p{L}\p{N}][\p{L}\p{N} .,+()–-]*$/u.test(product) || /\.[\p{L}]{2,}(?:\b|$)/u.test(product)) {
    return { error: "Для веб-поиска выберите продукт с кратким публичным названием.", requests: 0 };
  }
  if (!TOPICS.includes(topic) || (region != null && !REGIONS.includes(region)) ||
      (currency != null && !CURRENCIES.includes(currency))) {
    return { error: "Недопустимые параметры веб-поиска.", requests: 0 };
  }
  if (!apiKey) return { error: "Веб-поиск на сервере не настроен.", requests: 0 };

  ctx.signal?.throwIfAborted();
  const key = JSON.stringify([product, topic, region ?? "", currency ?? ""]);
  const cached = cache.get(key);
  if (cached?.expiresAt > Date.now()) return { ...cached.result, requests: 0 };

  const url = new URL(SEARCH_URL);
  url.searchParams.set("q", [product, TOPIC_QUERIES[topic], MARKETS[region], currency].filter(Boolean).join(" "));
  url.searchParams.set("count", String(MAX_RESULTS));
  url.searchParams.set("safesearch", "strict");
  const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  let requests = 0;
  try {
    const sources = await reserve(async () => {
      requests++;
      const response = await fetchSearch(url, {
        headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Search failed");
      }
      const data = await response.json();
      const results = Array.isArray(data?.web?.results) ? data.web.results : [];
      return results.slice(0, MAX_RESULTS).map((item) => safeResult(item ?? {})).filter(Boolean);
    }, { signal });
    const result = {
      product, topic, searchedAt: new Date().toISOString(), sources,
      ...(region ? { region } : {}),
      ...(currency ? { currency } : {}),
    };
    if (sources.length) {
      if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
      cache.set(key, { result, expiresAt: Date.now() + CACHE_MS });
    }
    return { ...result, requests };
  } catch (error) {
    ctx.signal?.throwIfAborted();
    const { code } = error;
    const message = typeof code === "string" && /^PROVIDER_/.test(code)
      ? "Достигнут лимит внешних запросов."
      : "Веб-поиск временно недоступен.";
    return { error: message, requests };
  }
}

module.exports = { lookup, TOPICS, REGIONS, CURRENCIES };
