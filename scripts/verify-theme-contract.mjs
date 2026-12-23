import { readFileSync } from "node:fs";
import { readStyles } from "./source-styles.mjs";

const themeSource = readFileSync(new URL("../src/theme/theme.ts", import.meta.url), "utf8");

const contractBody = themeSource.match(/THEME_COLOR_TOKENS\s*=\s*\[([\s\S]*?)\]\s*as const/)?.[1];
if (!contractBody) throw new Error("Unable to read THEME_COLOR_TOKENS from src/theme/theme.ts.");

const contractTokens = [...contractBody.matchAll(/"(--color-[a-z0-9-]+)"/g)].map((match) => match[1]);
if (contractTokens.length === 0 || new Set(contractTokens).size !== contractTokens.length) {
  throw new Error("The theme token contract is empty or contains duplicate entries.");
}

function assertSameContract(themeId, declarations) {
  const declared = new Set(declarations);
  const missing = contractTokens.filter((token) => !declared.has(token));
  const extra = [...declared].filter((token) => !contractTokens.includes(token));
  const duplicates = declarations.filter((token, index) => declarations.indexOf(token) !== index);
  if (missing.length || extra.length || duplicates.length) {
    throw new Error([
      `${themeId} does not satisfy the theme contract.`,
      missing.length ? `Missing: ${missing.join(", ")}` : "",
      extra.length ? `Extra: ${extra.join(", ")}` : "",
      duplicates.length ? `Duplicate: ${[...new Set(duplicates)].join(", ")}` : "",
    ].filter(Boolean).join("\n"));
  }
}

const knownTokens = new Set(contractTokens);
const palettePath = "src/styles/themes.css";

export function themeProblems(styles) {
  const failures = [];
  for (const { path, root } of styles) {
    root.walkRules(rule => {
      if (rule.selector.includes("theme-dark")) {
        failures.push(`${path}:${rule.source.start.line} reintroduces the retired .theme-dark rendering path`);
      }
    });
    if (path === palettePath) continue;

    root.walkDecls(decl => {
      const location = `${path}:${decl.source.start.line}`;
      for (const [, token] of decl.value.matchAll(/var\(\s*(--color-[\w-]+)/g)) {
        if (!knownTokens.has(token)) failures.push(`${location} undeclared theme token ${token}`);
      }
      if (/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(/i.test(decl.value)) {
        failures.push(`${location} hard-coded color in ${decl.prop}, use a semantic token instead`);
      }
    });
  }
  return failures;
}

if (import.meta.main) {
  const styles = readStyles();
  const palette = styles.find(style => style.path === palettePath)?.root;
  for (const themeId of ["notgram-light", "notgram-dark"]) {
    const selector = `[data-theme="${themeId}"]`;
    const block = palette?.nodes.find(node => node.type === "rule" && node.selectors.includes(selector));
    if (!block) throw new Error(`Missing theme block for ${selector} in ${palettePath}.`);
    const declarations = block.nodes.filter(node => node.type === "decl" && node.prop.startsWith("--color-"));
    assertSameContract(themeId, declarations.map(decl => decl.prop));
  }

  const failures = themeProblems(styles);
  if (themeSource.includes("theme-dark")) {
    failures.push("src/theme/theme.ts reintroduces the retired .theme-dark rendering path.");
  }
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  } else {
    console.log(`Theme contract is valid (${contractTokens.length} semantic color tokens, ${styles.length} stylesheets).`);
  }
}
