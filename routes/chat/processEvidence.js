const KINDS = new Set(["input", "output", "byproduct", "alternative", "other"]);
const STATUSES = new Set(["pending", "partial", "confirmed"]);
const MAX_FACTS = 12;

const clean = (value, max) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
const positive = (value) => Number.isSafeInteger(value) && value > 0;

function readSource(raw) {
  const { documentId, sectionId, pdfPage } = raw ?? {};
  if (![documentId, sectionId, pdfPage].every(positive)) return null;
  const title = clean(raw.title, 240);
  const pages = clean(raw.pages, 64);
  if (!title || !pages) return null;
  return { title, pages, pdfPage, url: `local-sources/documents/${documentId}/file?section=${sectionId}#page=${pdfPage}` };
}

function readProcessEvidence(raw) {
  if (!Array.isArray(raw)) return null;
  const counts = { confirmed: 0, partial: 0, pending: 0 };
  const facts = raw.slice(0, MAX_FACTS).flatMap((item) => {
    const statement = clean(item?.statement, 240);
    if (!statement || !KINDS.has(item.kind)) return [];
    const excerpt = clean(item.excerpt, 600);
    const source = readSource(item.source);
    const status = source && excerpt && STATUSES.has(item.status) ? item.status : "pending";
    counts[status]++;
    return [{ kind: item.kind, statement, status, ...(excerpt ? { excerpt } : {}), ...(source ? { source } : {}) }];
  });
  return facts.length ? { counts, facts } : null;
}

function processEvidenceSources(step) {
  return step.processEvidence?.facts.flatMap((fact) => fact.source ? [fact.source] : []) ?? [];
}

module.exports = { readProcessEvidence, processEvidenceSources };
