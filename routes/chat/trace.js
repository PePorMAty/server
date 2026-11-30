const { TOOLS } = require("./tools");

const toolNames = new Set(TOOLS.map((tool) => tool.function.name));
toolNames.add("search_web");

function recordChat({ mode, usage, tools, proposals, elapsedMs, traceId }, log = console.info) {
  const event = {
    event: "chat.completed",
    mode: ["info", "auto", "confirm"].includes(mode) ? mode : "unknown",
    requests: usage.requests,
    tokens: usage.tokens,
    elapsedMs,
    tools: tools.map(({ name }) => toolNames.has(name) ? name : "unknown"),
    proposals: proposals.length,
  };
  if (typeof traceId === "string" && /^[0-9a-f-]{36}$/i.test(traceId)) event.traceId = traceId;
  log(JSON.stringify(event));
}

module.exports = { recordChat };
