import assert from "node:assert/strict";
import test from "node:test";
import { importsIn } from "./source-imports.mjs";
import { boundaryProblems } from "./verify-import-boundaries.mjs";

function check(file, source) {
  return boundaryProblems([{ file, imports: importsIn(file, source) }]);
}

test("allow forward dependencies, unrelated packages and explicit type-only references", () => {
  assert.deepEqual(check("store/session.ts", `
    import { request } from "../telegram/client";
    import { render } from "components";
    import type { View } from "../components/View";
    import { type Item } from "../hooks/useItem";
    export type * from "../windows/props";
    type Screen = import("../app/App").Screen;
  `), []);
  assert.deepEqual(check("telegram/api.ts", 'export { type Store } from "../store/types"'), []);
  assert.deepEqual(check("components/view.tsx", 'import "../store/session"'), []);
});

test("reject Store to UI imports, including mixed declarations, side effects and re-exports", () => {
  const problems = check("store/feature/state.ts", `
    import { type Props, View } from "../../components/View";
    import "../../app/entry";
    export * from "../../hooks/useData";
    export { setup } from "/src/windows/mountWindow";
  `);
  assert.equal(problems.length, 4);
  assert.match(problems[0], /src\/store\/feature\/state.ts:2 forbidden runtime dependency on src\/components\/View/);
});

test("reject protocol to Store dependencies and uncheckable runtime paths", () => {
  const problems = check("telegram/client.ts", `
    import { read } from "../store/state";
    const lazy = () => import("../utils/../store/state?raw");
    const later = () => import(\`/src/store/load\`);
    const other = require("../store/other");
    import legacy = require("../store/legacy");
    const unknown = import(name);
  `);
  assert.equal(problems.length, 6);
  assert.match(problems[1], /forbidden dynamic dependency on src\/store\/state/);
  assert.match(problems[5], /computed module path/);
});

test("reject all seven former exceptions at their original import sites", () => {
  for (const [file, source] of [
    ["store/telegramStore.ts", "../components/conversationMessages"],
    ["telegram/tauriMessageMediaService.ts", "../store/nativeBlobs"],
    ["telegram/tdRequestBroker.ts", "../store/nativeBlobs"],
    ["telegram/localReadState.ts", "../store/accountMetadata"],
    ["telegram/localReadTransport.ts", "../store/accountMetadata"],
    ["telegram/localReadTransport.ts", "../store/preferencesStore"],
    ["telegram/readReceiptPolicy.ts", "../store/preferencesStore"],
  ]) {
    const problems = check(file, `import "${source}";`);
    assert.equal(problems.length, 1, `${file} -> ${source}`);
    assert.match(problems[0], /forbidden runtime dependency/);
  }
});
