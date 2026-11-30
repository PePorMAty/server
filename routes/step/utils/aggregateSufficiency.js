/**
 * «Достаточность данных» из примечаний обобщения v4/v5: complete / partial /
 * unresolved; у прежних промптов строки нет — null.
 */
function sufficiencyOf(markdown) {
  const m = /Достаточность данных:?\**:?\s*\**\s*(complete|partial|unresolved)/i.exec(String(markdown || ""));
  return m ? m[1].toLowerCase() : null;
}

module.exports = { sufficiencyOf };
