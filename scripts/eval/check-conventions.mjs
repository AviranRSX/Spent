// V4 conventions coverage: every category the AI can choose needs at least one
// household-convention sentence, and the file must not name a category the AI
// never sees (a typo or a deleted category would silently do nothing).
// Plain JS with no src/ imports, like cli-support.mjs.

/**
 * @param {Record<string, unknown>} conventions category name to convention text
 * @param {string[]} aiCategoryNames the names the AI can choose
 * @returns {{ missing: string[]; unknown: string[] }} in input order, deduplicated
 */
export function checkConventions(conventions, aiCategoryNames) {
  const names = [...new Set(aiCategoryNames)];
  const known = new Set(names);
  const has = (name) =>
    Object.prototype.hasOwnProperty.call(conventions, name) &&
    typeof conventions[name] === "string" &&
    conventions[name].trim() !== "";
  return {
    missing: names.filter((name) => !has(name)),
    unknown: Object.keys(conventions).filter((name) => !known.has(name)),
  };
}
