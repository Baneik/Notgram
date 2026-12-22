import assert from "node:assert/strict";
import test from "node:test";
import { importsIn } from "./source-imports.mjs";
import { boundaryProblems } from "./verify-import-boundaries.mjs";

function check(file, source, allowed = new Map()) {
  return boundaryProblems([{ file, imports: importsIn(file, source) }], allowed);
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

test("an exception covers only one matching static import and must be retired when unused", () => {
  const file = "telegram/client.ts";
  const allowed = new Map([["telegram/client.ts -> ../store/state", "B3: inject preferences"]]);
  const statement = 'import "../store/state";';
  assert.deepEqual(check(file, statement, allowed), []);
  assert.equal(check(file, statement + statement, allowed).length, 1);
  assert.equal(check(file, statement + 'import("../store/state");', allowed).length, 1);
  assert.match(check(file, "", allowed)[0], /obsolete exception.*B3/);
  assert.equal(check("telegram/other.ts", statement, allowed).length, 2);
});
