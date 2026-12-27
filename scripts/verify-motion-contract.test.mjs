import assert from "node:assert/strict";
import test from "node:test";
import postcss from "postcss";
import { motionProblems } from "./verify-motion-contract.mjs";

function check(css) {
  return motionProblems([{ path: "src/components/panel.css", root: postcss.parse(css) }]);
}

test("accept shared durations, easing functions, disabled motion and compositor keyframes", () => {
  assert.deepEqual(check(`
    /* transition: width 1s; */
    .panel { transition: opacity var(--motion-duration-fast) cubic-bezier(0, .2, .3, 1),
                         transform var(--motion-duration-standard) }
    .row { animation: enter var(--motion-duration-fast) }
    .quiet { transition: none; animation: none }
    @keyframes enter { from { opacity: 0 } to { transform: none } }
  `), []);
});

test("only allow visibility as a zero-duration switch after a tokenized delay", () => {
  assert.deepEqual(check(".time { transition: visibility 0s linear var(--motion-duration-fast) }"), []);
  assert.equal(check(".time { transition: visibility var(--motion-duration-fast) }").length, 1);
  assert.ok(check(".time { transition: visibility 0s linear 120ms }").length);
  assert.equal(check(".time { transition: width 0s linear var(--motion-duration-fast) }").length, 1);
});

test("report each invalid transition, animation and keyframe in a component file", () => {
  const problems = check(`
    .panel { transition: opacity var(--motion-duration-fast), width 150ms }
    .row { animation: enter 1s }
    @media (width < 600px) { @keyframes enter { to { left: 0 } } }
  `);
  assert.equal(problems.length, 4);
  assert.match(problems[0], /panel\.css:2 transition must use/);
  assert.match(problems[1], /panel\.css:2 .*'width'/);
  assert.match(problems[2], /panel\.css:3 animation must use/);
  assert.match(problems[3], /panel\.css:4 @keyframes enter .*'left'/);
});
