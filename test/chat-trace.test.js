const test = require("node:test");
const assert = require("node:assert/strict");
const { recordChat } = require("../routes/chat/trace");

test("журнал чата содержит счётчики и только известные имена инструментов", () => {
  const lines = [];
  recordChat({
    mode: "info", usage: { requests: 2, tokens: 715 }, elapsedMs: 535,
    tools: [
      { name: "graph_node", args: { name: "private document" } },
      { name: "search_web", summary: "private URL" },
      { name: "private reference" },
    ],
    proposals: [], model: "private model text",
  }, (line) => lines.push(line));
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /private/);
  const event = JSON.parse(lines[0]);
  assert.deepEqual(event.tools, ["graph_node", "search_web", "unknown"]);
  assert.equal(event.requests, 2);
  assert.equal(event.tokens, 715);
  assert.equal(event.proposals, 0);
});
