import { describe, expect, it } from "vitest";
import {
  advanceReadingSettlement, readingLayoutSignature, readingScrollTarget, shiftReadingPoints,
} from "./conversationReadingAnchor";

describe("reading anchor compensation", () => {
  const point = { index: 1, width: 200, height: 30, expectedOffset: 50, actualOffset: 50 };

  it("shifts captured points by applied movement and only corrects residual layout drift", () => {
    const anchor = { activeIndex: 0, points: [{ messageId: "a", caption: false, offset: 25, width: 200, height: 30 }] };
    const scale = 1.25;
    const shifted = shiftReadingPoints(anchor, (0 - 20) * scale);
    expect(shifted[0].offset).toBe(50);
    expect(anchor.points[0].offset).toBe(25);
    expect(readingScrollTarget(0, 100, 75 - shifted[0].offset, scale)).toBe(20);
    expect(readingScrollTarget(0, 100, -12, scale)).toBeUndefined();
    expect(readingScrollTarget(99.5, 100, 20, scale)).toBeUndefined();
    expect(readingScrollTarget(99, 100, 20, scale)).toBe(100);
  });

  it("ignores live movement but resets stability on reflow, anchor changes and drift", () => {
    const measured = { actualOffset: 50, remainingOffset: 0, points: [point] };
    const moved = { ...measured, actualOffset: 70, points: [{ ...point, actualOffset: 70, expectedOffset: 70 }] };
    const live = readingLayoutSignature(measured, true);
    expect(readingLayoutSignature(moved, true)).toBe(live);
    expect(readingLayoutSignature(moved, false)).not.toBe(readingLayoutSignature(measured, false));
    for (const change of [{ index: 2 }, { height: 31 }]) {
      expect(readingLayoutSignature({ ...measured, points: [{ ...point, ...change }] }, true)).not.toBe(live);
    }
    expect(readingLayoutSignature({ ...moved, remainingOffset: 1.01 }, true)).toBeUndefined();
    const changedNeighbor = { ...measured, points: [point, { ...point, index: 2, actualOffset: 52 }] };
    expect(readingLayoutSignature(changedNeighbor, false)).toBeUndefined();
    expect(readingLayoutSignature(changedNeighbor, true)).toBeDefined();
  });

  it("requires six consecutive stable frames within the original eighteen-frame limit", () => {
    let state = advanceReadingSettlement(undefined, "first");
    for (let i = 0; i < 4; i++) state = advanceReadingSettlement(state, "first");
    expect(state.settled).toBe(false);
    state = advanceReadingSettlement(state, undefined);
    expect(state.stableFrames).toBe(0);
    for (let i = 0; i < 6; i++) state = advanceReadingSettlement(state, "second");
    expect(state).toMatchObject({ settled: true, timedOut: false });
    let unstable = advanceReadingSettlement(undefined);
    for (let i = 1; i < 17; i++) unstable = advanceReadingSettlement(unstable, String(i));
    expect(unstable.timedOut).toBe(false);
    expect(advanceReadingSettlement(unstable)).toMatchObject({ timedOut: true, settled: false });
  });
});
