import { describe, expect, it, vi } from "vitest";
import {
  captureActiveConversationScrollState,
  conversationEntryLocation,
  conversationFollowIntent,
  distanceFromBottom,
  entryTailAction,
  isMessageFullyVisible,
  matchesVirtualMessageLayout,
  matchesMeasuredMessages,
  registerConversationScrollStateCapture,
  resolveConversationVirtualIndex,
  commitConversationVirtualIndex,
  restoreConversationBottom,
  resolveConversationTailMemory,
  conversationEntryTail,
  resolveConversationReadingAnchor,
  type ConversationScrollMemory,
} from "./conversationScrollState";
import type { Message } from "../telegram/types";

describe("conversation viewport decisions", () => {
  it("uses the visible footer to disambiguate fractional zoom at the scroll limit", () => {
    const list = {
      scrollHeight: 2100, clientHeight: 540, scrollTop: 1558.4,
      getBoundingClientRect: () => ({ bottom: 700 }),
      querySelector: () => ({ getBoundingClientRect: () => ({ bottom: 700.9375 }) }),
    };
    const distance = () => distanceFromBottom(list as unknown as HTMLElement);
    expect(distance()).toBe(0);
    list.querySelector = () => ({ getBoundingClientRect: () => ({ bottom: 701.5 }) });
    expect(distance()).toBeCloseTo(1.6);
    expect(conversationFollowIntent(false, distance(), false, "down", false).followLatest).toBe(false);
  });

  const options = {
    identity: "chat", indexes: new Map([["a", 0], ["b", 1]]),
    virtualItemCount: 2, searchActive: false, bottom: false,
  };

  it("waits for the requested message and centers it ahead of an implicit bottom", () => {
    const request = { ...options, bottom: true, requestedTargetId: "c" };
    expect(conversationEntryLocation(request)).toMatchObject({ mode: "pending", targetMessageId: "c" });
    expect(conversationEntryLocation({ ...request, indexes: new Map([["c", 0]]) }))
      .toMatchObject({ mode: "anchor", location: { index: 0, align: "center" } });
    expect(conversationEntryLocation({ ...options, bottom: true })).toMatchObject({ mode: "bottom" });
    expect(conversationEntryLocation({ ...options, searchActive: true, bottom: true }).mode).toBe("search");
    expect(conversationEntryLocation({ ...options, virtualItemCount: 0 }).mode).toBe("empty");
  });

  it("tests the old tail before restoring the original fractional offset", () => {
    const saved = { ...options, anchor: { messageId: "a", offset: -12.25 } };
    expect(conversationEntryLocation({ ...saved, fitBoundary: "b" }))
      .toMatchObject({ targetMessageId: "b", targetOffset: 0, location: { index: 1, align: "start" } });
    expect(conversationEntryLocation(saved))
      .toMatchObject({ targetMessageId: "a", targetOffset: -12.25, location: { index: 0, offset: 12.25 } });
    expect(conversationEntryLocation(options).mode).toBe("anchor");
    expect(entryTailAction(undefined, true)).toBe("pin");
    expect(entryTailAction("pinning", true)).toBe("publish");
    expect(entryTailAction("pinning", false)).toBe("restore");
    expect(entryTailAction("restoring", true)).toBe("publish");
  });

  it("replays upward departure, approach, and reacquisition at the raw end", () => {
    const up = conversationFollowIntent(true, 0.5, false, "up", false);
    expect(up).toEqual({ atBottom: true, followLatest: false });
    const near = conversationFollowIntent(up.followLatest, 2, false, "down", true);
    expect(near).toEqual({ atBottom: true, followLatest: false });
    expect(conversationFollowIntent(near.followLatest, 1, false, "down", true).followLatest).toBe(true);
    expect(conversationFollowIntent(false, 0, true, "down", true).followLatest).toBe(false);
    expect(conversationFollowIntent(true, 33, false, "down", false).followLatest).toBe(true);
    expect(conversationFollowIntent(true, 33, false, "down", true).followLatest).toBe(false);
  });
});

describe("conversation reentry checkpoints", () => {
  const messages = ["a", "b", "c", "d"].map((id, index) => ({
    id, sentAt: new Date(1700000000000 + index * 1000).toISOString(),
  } as Message));
  const memory: ConversationScrollMemory = {
    scrollTop: 300, followLatest: true, atBottom: true, lastKnownMessageId: "c", pendingNewCount: 0,
    anchorMessageId: "a", anchorOffset: -12, anchorSentAt: messages[0].sentAt,
    nearbyAnchors: [{ messageId: "a", offset: -12 }, { messageId: "b", offset: 68 }],
  };

  it("rejects cached heights when a message changes without changing its virtual position", () => {
    const measured = messages.map(message => new WeakRef(message));
    expect(matchesMeasuredMessages(measured, [...messages])).toBe(true);
    expect(matchesMeasuredMessages(undefined, messages)).toBe(false);
    expect(matchesMeasuredMessages(measured, messages.slice(1))).toBe(false);
    expect(matchesMeasuredMessages(measured, messages.map((message, index) => index === 1 ? { ...message } : message))).toBe(false);
    expect(matchesMeasuredMessages(measured, [...messages].reverse())).toBe(false);
  });

  it("distinguishes the old bottom from a tail extended while away", () => {
    expect(restoreConversationBottom(memory, messages.slice(0, 3))).toBe(true);
    expect(restoreConversationBottom(memory, messages)).toBe(false);
    expect(restoreConversationBottom({ ...memory, atBottom: false }, messages.slice(0, 3))).toBe(false);
    expect(restoreConversationBottom({ ...memory, followLatest: false }, messages.slice(0, 3))).toBe(false);
    expect(restoreConversationBottom(undefined, messages)).toBe(true);
  });

  it("retains an unloaded anchor until context recovery has finished", () => {
    expect(resolveConversationReadingAnchor(memory, messages.slice(2)))
      .toEqual({ messageId: "a", offset: -12 });
  });

  it("preserves a confirmed send as the same bottom but still measures subsequent arrivals", () => {
    const saved = { ...memory, anchorMessageId: "c", lastKnownRenderKey: "pending" };
    const confirmed = { ...messages[2]!, id: "confirmed", renderKey: "pending" };
    const rows = [...messages.slice(0, 2), confirmed];
    const resolved = resolveConversationTailMemory(saved, rows);
    expect(resolved?.anchorMessageId).toBe("confirmed");
    expect(restoreConversationBottom(resolved, rows)).toBe(true);
    expect(conversationEntryTail(resolved, [...rows, messages[3]!])).toEqual([confirmed, messages[3]]);
    expect(resolveConversationTailMemory(saved, messages.slice(0, 2))).toBe(saved);
    expect(saved.lastKnownMessageId).toBe("c");
  });

  it("measures the old tail together with every arrival only for an actual saved bottom", () => {
    expect(conversationEntryTail(memory, messages)).toEqual(messages.slice(2));
    expect(conversationEntryTail({ ...memory, followLatest: false }, messages)).toBeUndefined();
    expect(conversationEntryTail({ ...memory, atBottom: false }, messages)).toBeUndefined();
    expect(conversationEntryTail({ ...memory, atBottom: undefined }, messages)).toBeUndefined();
    expect(conversationEntryTail(memory, messages.slice(0, 3))).toBeUndefined();
  });

  it("preserves the checkpoint when its anchor or old tail is missing", () => {
    expect(conversationEntryTail(memory, messages.slice(1))).toBeUndefined();
    expect(conversationEntryTail(memory, messages.filter(message => message.id !== "c"))).toBeUndefined();
    expect(conversationEntryTail(undefined, messages)).toBeUndefined();
  });

  it("preserves a surviving neighbor's original offset after deletion", () => {
    expect(resolveConversationReadingAnchor(memory, messages.slice(1), true))
      .toEqual({ messageId: "b", offset: 68 });
  });

  it("falls back chronologically when the entire saved viewport is missing", () => {
    expect(resolveConversationReadingAnchor(memory, messages.slice(2), true))
      .toEqual({ messageId: "c", offset: -12 });
    expect(resolveConversationReadingAnchor({ ...memory, anchorSentAt: "2099" }, messages.slice(2), true))
      .toEqual({ messageId: "d", offset: -12 });
    expect(resolveConversationReadingAnchor({ ...memory, anchorSentAt: undefined }, messages.slice(2), true))
      .toEqual({ messageId: "c", offset: -12 });
    expect(resolveConversationReadingAnchor(memory, [], true)).toBeUndefined();
  });
});

describe("virtual measurement cache validity", () => {
  it("rejects equal-size timelines with different partitions or ordering", () => {
    const before = new Map([["a", 0], ["b", 0], ["c", 1], ["d", 1]]);
    expect(matchesVirtualMessageLayout(before, new Map(before))).toBe(true);
    expect(matchesVirtualMessageLayout(before, new Map([["a", 0], ["b", 1], ["c", 1], ["d", 1]]))).toBe(false);
    expect(matchesVirtualMessageLayout(before, new Map([["b", 0], ["a", 0], ["c", 1], ["d", 1]]))).toBe(false);
    expect(matchesVirtualMessageLayout(undefined, before)).toBe(false);
  });
});

describe("conversation scroll state capture", () => {
  it("captures the active viewport and ignores stale cleanup", () => {
    const first = vi.fn();
    const second = vi.fn();
    const unregisterFirst = registerConversationScrollStateCapture(first);
    const unregisterSecond = registerConversationScrollStateCapture(second);

    unregisterFirst();
    captureActiveConversationScrollState();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();

    unregisterSecond();
    captureActiveConversationScrollState();
    expect(second).toHaveBeenCalledOnce();
  });
});

describe("conversation virtual indexes", () => {
  it.each([
    ["internal deletion", ["a", "b", "c"], ["a", "c"], 0],
    ["internal history fill", ["island", "recent", "last"], ["island", "fill", "recent", "last"], 0],
    ["tail append", ["a", "b"], ["a", "b", "c"], 0],
    ["tail removal", ["a", "b", "c"], ["a", "b"], 0],
    ["complete prepend", ["a", "b"], ["x", "y", "a", "b"], -2],
    ["complete prefix removal", ["x", "y", "a", "b"], ["a", "b"], 2],
    ["first block member removal or ID confirmation", ["partition-a", "b"], ["partition-a", "b"], 0],
    ["group split", ["a", "b", "c"], ["a", "split-a", "b", "c"], 0],
    ["group merge", ["a", "split-a", "b", "c"], ["a", "b", "c"], 0],
    ["mixed head and tail insertion", ["a", "b"], ["x", "a", "b", "c"], 0],
    ["mixed prefix removal and interior insertion", ["x", "a", "b"], ["a", "fill", "b"], 0],
    ["reordering", ["a", "b", "c"], ["b", "a", "c"], 0],
    ["independent window replacement", ["a", "b"], ["x", "y", "z"], 0],
    ["empty window", ["a", "b"], [], 0],
    ["initial population", [], ["a", "b"], 0],
    ["sponsored prefix", ["a", "b"], ["sponsored:x", "a", "b"], -1],
  ])("uses block-prefix semantics for %s", (name, before, after, delta) => {
    const key = `account:chat:${name}`;
    const first = resolveConversationVirtualIndex(key, before);
    expect(resolveConversationVirtualIndex(key, after)).toBe(first + delta);
  });

  it("does not let an abandoned render change the committed origin", () => {
    const key = "account:chat:abandoned";
    const initial = ["a", "b"];
    const first = resolveConversationVirtualIndex(key, initial);
    const speculative = resolveConversationVirtualIndex(key, ["x", "a", "b"], { commit: false });
    expect(speculative).toBe(first - 1);
    expect(resolveConversationVirtualIndex(key, initial)).toBe(first);
    commitConversationVirtualIndex(key, speculative, ["x", "a", "b"]);
    expect(resolveConversationVirtualIndex(key, initial)).toBe(first);
  });
  it("isolates account/view origins across subsequent interior changes", () => {
    const key = "account:chat:sequence";
    const first = resolveConversationVirtualIndex(key, ["a", "c"]);
    expect(resolveConversationVirtualIndex(key, ["x", "a", "c"])).toBe(first - 1);
    expect(resolveConversationVirtualIndex(key, ["x", "a", "b", "c"])).toBe(first - 1);
    expect(resolveConversationVirtualIndex(`${key}:pinned`, ["a", "c"])).toBe(first);
    expect(resolveConversationVirtualIndex(key, ["a", "b", "c"])).toBe(first);
  });
});

describe("conversation message visibility", () => {
  it("requires the whole target row to fit inside the viewport", () => {
    const list = {
      getBoundingClientRect: () => ({ top: 100, bottom: 500 } as DOMRect),
    } as HTMLElement;
    const target = {
      getBoundingClientRect: () => ({ top: 140, bottom: 460 } as DOMRect),
    } as HTMLElement;
    expect(isMessageFullyVisible(list, target)).toBe(true);

    target.getBoundingClientRect = () => ({ top: 90, bottom: 460 } as DOMRect);
    expect(isMessageFullyVisible(list, target)).toBe(false);
    target.getBoundingClientRect = () => ({ top: 140, bottom: 510 } as DOMRect);
    expect(isMessageFullyVisible(list, target)).toBe(false);
  });
});
