const LOCAL_PDF = /^local-sources\/documents\/[1-9]\d*\/file(?:\?section=[1-9]\d*)?(?:#page=[1-9]\d*)?$/;

function sourceReference(raw) {
  const title = typeof raw?.title === "string" ? raw.title.replace(/\s+/g, " ").trim().slice(0, 250) : "";
  const url = typeof raw?.url === "string" ? raw.url.trim() : "";
  if (!url || url.length > 1000) return null;
  if (LOCAL_PDF.test(url)) return { title: title || "Документ ИТС", url };
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    return { title: title || parsed.hostname, url: parsed.href };
  } catch {
    return null;
  }
}

function sourceReferences(raw, limit = 5) {
  if (!Array.isArray(raw)) return [];
  const found = new Map();
  for (const item of raw) {
    const ref = sourceReference(item);
    if (ref && !found.has(ref.url)) found.set(ref.url, ref);
    if (found.size >= limit) break;
  }
  return [...found.values()];
}

function sourceFootnotes(raw, heading, limit) {
  const links = sourceReferences(raw, limit).map(({ title, url }) => {
    const label = title.replace(/[\\`*_\[\]{}()#<>!|&]/g, "\\$&");
    return `- [${label}](<${url}>)`;
  });
  return links.length ? `\n\n**${heading}**\n${links.join("\n")}` : "";
}

module.exports = { sourceReferences, sourceFootnotes };
