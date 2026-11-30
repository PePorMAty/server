// STEP_PROMPTS=legacy или v4 возвращает прежние шаблоны.
function promptsVersion() {
  const version = String(process.env.STEP_PROMPTS || "").trim().toLowerCase();
  return version === "legacy" || version === "v4" ? version : "v5";
}

module.exports = { promptsVersion };
