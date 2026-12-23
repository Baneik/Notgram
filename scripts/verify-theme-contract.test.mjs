import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readStyles } from "./source-styles.mjs";
import { themeProblems } from "./verify-theme-contract.mjs";

test("scan nested component styles and reserve palette literals for src/styles/themes.css", t => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "notgram-theme-"));
  t.after(() => fs.rmSync(src, { recursive: true, force: true }));
  const component = path.join(src, "components", "composer");
  fs.mkdirSync(component, { recursive: true });
  fs.mkdirSync(path.join(src, "styles"));
  fs.writeFileSync(path.join(src, "styles", "themes.css"), ":root { --color-accent: #123 }");
  fs.writeFileSync(path.join(src, "styles", "global.css"), "/* #fff */ button { color: var(--color-accent) }");
  fs.writeFileSync(path.join(component, "themes.css"), [
    ".theme-dark .panel { color: var( --color-missing );",
    "  background: rgba(0, 0, 0, .5) }",
    ".option { border: 1px solid #abc }",
  ].join("\n"));
  const styles = readStyles(src);
  assert.deepEqual(styles.map(style => style.path), [
    "src/components/composer/themes.css", "src/styles/global.css", "src/styles/themes.css",
  ]);
  const problems = themeProblems(styles);
  assert.equal(problems.length, 4);
  assert.match(problems[0], /themes\.css:1 .*\.theme-dark/);
  assert.match(problems[1], /themes\.css:1 .*--color-missing/);
  assert.match(problems[2], /themes\.css:2 hard-coded color/);
  assert.match(problems[3], /themes\.css:3 hard-coded color/);
});
