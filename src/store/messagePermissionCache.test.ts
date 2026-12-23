import { describe, expect, it, vi } from "vitest";
import type { Message, MessagePermissions } from "../telegram/types";
import { mapTdChat } from "../telegram/tdlibMapper";
import { createMessagePermissionCache } from "./messagePermissionCache";

const rights: MessagePermissions = {
  canReply: true, canEdit: true, canForward: true, canDeleteOnlyForSelf: false, canDeleteForAllUsers: true,
};
const row = (id: string): Message => ({
  id, chatId: "7", senderId: "11", outgoing: false, sentAt: "2026-01-01T00:00:00Z",
  delivery: "sent", content: { kind: "text", text: "one" },
});
function fixture() {
  let chat = mapTdChat({ id: "7", title: "Group" })!;
  const request = vi.fn(async (_chatId: string, _id: string) => rights);
  const commit = vi.fn();
  const reportError = vi.fn();
  const cache = createMessagePermissionCache({
    accountId: () => "account", chat: () => chat, target: (_, id) => row(id), request, commit, reportError,
  });
  const toggle = () => {
    const before = new Map([[chat.id, chat]]);
    chat = { ...chat, canPinMessages: !chat.canPinMessages };
    cache.applyChatChanges(before, [chat], new Map());
  };
  return { cache, request, commit, reportError, toggle };
}

describe("message permission cache", () => {
  it("invalidates cached and pending detached media through a rights round trip", async () => {
    const { cache, toggle, commit } = fixture();
    await cache.load(row("1"));
    const pending = cache.load(row("2"));
    toggle();
    toggle();
    expect(await pending).toBeUndefined();
    expect(cache.cached(row("1"))).toBeUndefined();
    expect(commit).toHaveBeenCalledOnce();
  });

  it("retires old lookups without cancelling a replacement for the same IDs", async () => {
    const { cache, request, reportError, commit } = fixture();
    request.mockRejectedValueOnce(new Error("old workspace"));
    const old = cache.load(row("1"));
    cache.reset();
    const next = cache.load(row("1"));
    expect(await old).toBeUndefined();
    expect(await next).toEqual(rights);
    expect(reportError).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledOnce();
  });

  it("bounds entries and only reuses permissions for a matching revision", async () => {
    const { cache } = fixture();
    for (let i = 0; i <= 512; i++) await cache.load(row(String(i)));
    expect(cache.cached(row("0"))).toBeUndefined();
    expect(cache.cached(row("1"))).toBe(rights);
    expect(cache.cached({ ...row("1"), isPinned: true })).toBeUndefined();
    expect(cache.cached({ ...row("1"), chatId: "8" })).toBeUndefined();
  });
});
