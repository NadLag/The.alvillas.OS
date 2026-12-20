import { readFileSync } from "node:fs";
import { join } from "node:path";
import postcss from "postcss";

// A parser script waits for preceding stylesheets, including styles for unrelated Office screens.
// Compile the shared design tokens and Guest selectors once, without a blocking network request.
function compileGuestStyles() {
  const root = join(process.cwd(), "src", "app");
  const shared = postcss.parse(readFileSync(join(root, "globals.css"), "utf8"));
  const surface = /^\.(?:guest-[\w-]+|shell|shell-header|sr-only|audience-shell(?:--guest)?|eyebrow|panel|service-catalog-list|resource-header|resource-form|skeleton-block|skeleton-line|field|form-actions|form-grid|detail-grid|quiet-button|primary-button|secondary-button)(?![\w-])/u;
  shared.walkAtRules("import", rule => { rule.remove(); });
  shared.walkRules(rule => {
    if (rule.parent?.type === "atrule" && rule.parent.name === "keyframes") return;
    const selectors = rule.selectors.filter(selector => surface.test(selector) || selector.startsWith(":is(.guest-"));
    if (selectors.length) rule.selectors = selectors;
    else rule.remove();
  });
  shared.walkAtRules(rule => { if (!rule.nodes?.length) rule.remove(); });
  const css = readFileSync(join(root, "design-foundation.css"), "utf8") + shared.toString();
  if (/<\/style/iu.test(css)) throw new Error("Unexpected Guest stylesheet markup");
  return css;
}

export const guestStyles = compileGuestStyles();
