import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { importsIn, scanImports, summarize } from "./source-imports.mjs";

test("count declarations once and distinguish type queries from lazy loading", () => {
  const imports = importsIn("view.tsx", `
    import "./styles.css";
    import { type Props, render } from "./view";
    export * from "./exports";
    export { type A, b } from "./mixed";
    import type { X } from "./x";
    import { type Y } from "./y";
    export { type Z } from "./z";
    export type * from "./types";
    type T = import("./model").T;
    const lazy = () => <div>{import("./widget")}</div>;
    const text = 'import("ignore")';
  `);
  assert.deepEqual(imports.map(({ kind, specifier }) => [kind, specifier]), [
    ["runtime", "./styles.css"], ["runtime", "./view"], ["runtime", "./exports"], ["runtime", "./mixed"],
    ["type", "./x"], ["type", "./y"], ["type", "./z"], ["type", "./types"], ["type", "./model"],
    ["dynamic", "./widget"],
  ]);
});

test("scan production modules in stable relative path order, including files without imports", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "notgram-imports-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "store"));
  fs.writeFileSync(path.join(root, "store", "state.ts"), "export const id = 1;");
  fs.writeFileSync(path.join(root, "main.ts"), 'import "./store/state";');
  for (const file of ["store/state.test.ts", "app.spec.tsx", "app.d.ts", "style.css"]) {
    fs.writeFileSync(path.join(root, file), "not source!");
  }
  const files = scanImports(root);
  assert.deepEqual(files.map(({ file }) => file), ["main.ts", "store/state.ts"]);
  assert.deepEqual(summarize(files), {
    modules: {
      "(root)": { files: 1, runtime: 1, type: 0, dynamic: 0 },
      store: { files: 1, runtime: 0, type: 0, dynamic: 0 },
    },
    total: { files: 2, runtime: 1, type: 0, dynamic: 0 },
  });
});
