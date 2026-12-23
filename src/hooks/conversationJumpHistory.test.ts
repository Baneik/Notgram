import { describe, expect, it } from "vitest";
import {
  conversationJumpPlan,
  popAvailableConversationJumpAnchor,
  pushConversationJumpAnchor,
} from "./conversationJumpHistory";

describe("conversation jump history", () => {
  it("chooses highlight, direct scroll, snapshot or index positioning from measured visibility", () => {
    const target = { itemIndex: 2, visibleAnchorIndex: 10, visibility: "mounted", behavior: "smooth", canAnimate: true } as const;
    expect(conversationJumpPlan({ ...target, visibility: "visible" }).action).toBe("highlight");
    expect(conversationJumpPlan(target)).toEqual({ direction: "older", distant: false, action: "scroll" });
    expect(conversationJumpPlan({ ...target, itemIndex: 1 }))
      .toEqual({ direction: "older", distant: true, action: "snapshot" });
    expect(conversationJumpPlan({ ...target, itemIndex: 11, visibility: "unmounted" }))
      .toEqual({ direction: "newer", distant: false, action: "snapshot" });
    expect(conversationJumpPlan({ ...target, visibleAnchorIndex: undefined, visibility: "unmounted" }).distant).toBe(true);
    expect(conversationJumpPlan({ ...target, behavior: "auto" }).action).toBe("index");
    expect(conversationJumpPlan({ ...target, canAnimate: false, visibility: "unmounted" }).action).toBe("index");
  });

  it("replays returns through a reading position, a deleted target and the original bottom", () => {
    const available = new Set(["tail", "source"]);
    const result = popAvailableConversationJumpAnchor([
      { messageId: "tail", offset: 12, followLatest: true },
      { messageId: "deleted", offset: 32 },
      { messageId: "source", offset: -8.5 },
    ], available);
    expect(result).toMatchObject({ action: "restore", anchor: { messageId: "source", offset: -8.5 } });
    const bottom = popAvailableConversationJumpAnchor(result.history, available);
    expect(bottom.action).toBe("latest");
    expect(popAvailableConversationJumpAnchor(bottom.history, available).action).toBe("none");
  });

  it("keeps distinct anchors in navigation order and caps retained history", () => {
    const first = pushConversationJumpAnchor([], { messageId: "10", offset: 12 });
    const duplicate = pushConversationJumpAnchor(first, { messageId: "10", offset: 12.5 });
    const following = pushConversationJumpAnchor(duplicate, {
      messageId: "10",
      offset: 12.5,
      followLatest: true,
    });
    const capped = pushConversationJumpAnchor(following, { messageId: "20", offset: 24 }, 1);

    expect(duplicate).toEqual(first);
    expect(following).toHaveLength(2);
    expect(capped).toEqual([{ messageId: "20", offset: 24 }]);
  });

  it("pops newest-first and skips anchors no longer present in history", () => {
    const result = popAvailableConversationJumpAnchor([
      { messageId: "10", offset: 12 },
      { messageId: "missing", offset: 18 },
    ], new Set(["10"]));

    expect(result.anchor).toEqual({ messageId: "10", offset: 12 });
    expect(result.history).toEqual([]);
  });
});
