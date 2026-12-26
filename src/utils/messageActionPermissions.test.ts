import { describe, expect, it, vi } from "vitest";
import type { Message, MessagePermissions } from "../telegram/types";
import { canForwardMessage, loadMessageActionPermissions, messageActionPermissions } from "./messageActionPermissions";

const message = (id: string, editedAt?: string) => ({
  id,
  chatId: "chat-product",
  senderId: "u-self",
  outgoing: true,
  sentAt: "2026-08-01T10:00:00+08:00",
  delivery: "sent",
  editedAt,
  content: { kind: "text", text: id, entities: [] },
} satisfies Message);

const permissions: MessagePermissions = {
  canReply: true,
  canEdit: true,
  canDeleteOnlyForSelf: false,
  canDeleteForAllUsers: true,
  canForward: true,
};

it("keeps retained actions local and rejects unresolved, denied or removing live messages", () => {
  const live = message("p-1");
  expect(canForwardMessage(live)).toBe(false);
  expect(canForwardMessage({ ...live, permissions: { ...permissions, canForward: false } })).toBe(false);
  expect(canForwardMessage({ ...live, permissions, isRemoving: true })).toBe(false);
  expect(messageActionPermissions({ ...live, permissions, isEphemeral: true })).toMatchObject({
    canForward: false, canReply: false, canEdit: false, canPin: false, canSave: false,
  });
  const retained = { ...live, isLocallyDeleted: true };
  expect(canForwardMessage(retained)).toBe(true);
  expect(messageActionPermissions(retained)).toMatchObject({
    canReply: true, canEdit: false, canDeleteOnlyForSelf: true, canDeleteForAllUsers: false,
  });
});

describe("loadMessageActionPermissions", () => {
  it("does not retry or return a result after its menu closes", async () => {
    const initial = message("p-4");
    const controller = new AbortController();
    const load = vi.fn(async () => {
      controller.abort();
      return permissions;
    });
    await expect(loadMessageActionPermissions({
      chatId: initial.chatId, messageId: initial.id, initialMessage: initial,
      getCurrentMessage: () => ({ ...initial }), load, signal: controller.signal,
    })).resolves.toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
    await loadMessageActionPermissions({
      chatId: initial.chatId, messageId: initial.id, initialMessage: initial,
      getCurrentMessage: () => initial, load, signal: controller.signal,
    });
    expect(load).toHaveBeenCalledTimes(1);
  });
  it("retries when a live update replaces the requested message snapshot", async () => {
    const first = message("p-4");
    const refreshed = message("p-4", "2026-08-25T12:00:00+08:00");
    let current = first;
    const load = vi.fn()
      .mockImplementationOnce(async () => {
        current = refreshed;
        return undefined;
      })
      .mockResolvedValueOnce(permissions);

    await expect(loadMessageActionPermissions({
      chatId: first.chatId,
      messageId: first.id,
      initialMessage: first,
      getCurrentMessage: () => current,
      load,
    })).resolves.toEqual(permissions);
  });

  it("does not retry an ordinary failed permission request", async () => {
    const initial = message("p-4");
    const load = vi.fn().mockResolvedValue(undefined);

    await expect(loadMessageActionPermissions({
      chatId: initial.chatId,
      messageId: initial.id,
      initialMessage: initial,
      getCurrentMessage: () => initial,
      load,
    })).resolves.toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("stops querying when a live deletion replaces the target with a local copy", async () => {
    const initial = message("p-4");
    const load = vi.fn().mockResolvedValue(undefined);
    await expect(loadMessageActionPermissions({
      chatId: initial.chatId, messageId: initial.id, initialMessage: initial,
      getCurrentMessage: () => ({ ...initial, isLocallyDeleted: true }), load,
    })).resolves.toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("bounds retries when the target keeps being refreshed", async () => {
    const initial = message("p-4");
    let generation = 0;
    const load = vi.fn().mockResolvedValue(undefined);

    await expect(loadMessageActionPermissions({
      chatId: initial.chatId,
      messageId: initial.id,
      initialMessage: initial,
      getCurrentMessage: () => ({ ...initial, editedAt: String(++generation) }),
      load,
    })).resolves.toBeUndefined();
    expect(load).toHaveBeenCalledTimes(3);
  });
});
