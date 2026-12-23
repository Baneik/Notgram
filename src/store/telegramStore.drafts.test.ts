import { afterEach, describe, expect, it, vi } from "vitest";
import { mapTdChatDraft } from "../telegram/tdlibMapper";
import { formattedTextObject } from "../telegram/tdlibRequests";
import type { ChatDraft, MessageTextEntity } from "../telegram/types";
import { composerDocument, composerFormattedText } from "../utils/composerFormatting";
import { DraftSyncController, draftSignature } from "./telegramStore.drafts";
import { MockTelegramTransport } from "../telegram/mockTransport";
import { createTelegramStore } from "./telegramStore";
import { cachedSnapshotFrom } from "./telegramStore.cache";

const localDraft = (entities: MessageTextEntity[]): ChatDraft => ({
  chatId: "-1007",
  ...composerFormattedText(composerDocument("@Mia hello", entities)),
  updatedAt: "2026-09-20T00:00:00Z",
  pending: true,
});

const serverEcho = (draft: ChatDraft): ChatDraft => mapTdChatDraft(draft.chatId, {
  date: 1_789_862_400,
  content: {
    "@type": "draftMessageContentText",
    text: formattedTextObject(draft.text, draft.entities),
  },
})!;

function fixture(local: ChatDraft) {
  let drafts = new Map([[local.chatId, local]]);
  const discardLocalAttachments = vi.fn();
  const controller = new DraftSyncController({
    isReady: () => true,
    getDrafts: () => drafts,
    setDrafts: next => { drafts = next; },
    sendDraft: vi.fn(async () => undefined),
    reportError: vi.fn(),
    scheduleCacheWrite: vi.fn(),
    discardLocalAttachments,
  });
  return { controller, discardLocalAttachments, getDraft: () => drafts.get(local.chatId) };
}

afterEach(() => vi.useRealTimers());

describe("draft ownership", () => {
  it("does not apply topic or post drafts as the ordinary chat draft in a bulk refresh", () => {
    const local = { ...localDraft([]), text: "ordinary", pending: false };
    const { controller, getDraft } = fixture(local);
    controller.replaceServerDrafts([
      local,
      { ...local, text: "topic", topicId: "7" },
      { ...local, text: "discussion", localKey: "channel:discussion:7" },
    ], [local.chatId]);
    expect(getDraft()?.text).toBe("ordinary");
  });

  it("keeps scheduled edits and empty clears on their original topics after a chat migration", async () => {
    vi.useFakeTimers();
    const sendDraft = vi.fn(async () => undefined);
    const controller = new DraftSyncController({
      isReady: () => true, getDrafts: () => new Map(), setDrafts: vi.fn(),
      sendDraft, reportError: vi.fn(), scheduleCacheWrite: vi.fn(),
    });
    controller.expect("old:topic:1", { ...localDraft([]), chatId: "old", topicId: "1" }, 450);
    controller.expect("old:topic:12", undefined, 450);
    controller.migrateChat("old", "new");
    await vi.advanceTimersByTimeAsync(500);
    expect(sendDraft).toHaveBeenCalledTimes(2);
    expect(sendDraft).toHaveBeenCalledWith("new:topic:1", expect.objectContaining({ chatId: "new", topicId: "1" }));
    expect(sendDraft).toHaveBeenCalledWith("new:topic:12", undefined);
    controller.clear();
  });

  it("round-trips ordinary, topic and discussion replies independently in the existing snapshot", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    await store.getState().loadForumTopics("chat-forum");
    const { updateChatDraft, updateThreadDraft } = store.getState();
    updateChatDraft("chat-product", "group", "10");
    updateChatDraft("chat-forum", "first", "11", undefined, undefined, { topicId: "1" });
    updateChatDraft("chat-forum", "second", "12", undefined, undefined, { topicId: "12" });
    updateThreadDraft("channel:discussion:1", "chat-product", "comment", "13");
    const snapshot = cachedSnapshotFrom(store.getState());
    const restoredTransport = new MockTelegramTransport({ cachedSnapshot: snapshot });
    const restored = createTelegramStore(restoredTransport);
    try {
      await restored.getState().initialize();
      const drafts = restored.getState().drafts;
      expect(drafts.get("chat-product")).toMatchObject({ text: "group", replyToMessageId: "10" });
      expect(drafts.get("chat-forum:topic:1")).toMatchObject({ text: "first", replyToMessageId: "11" });
      expect(drafts.get("chat-forum:topic:12")).toMatchObject({ text: "second", replyToMessageId: "12" });
      expect(drafts.get("channel:discussion:1")).toMatchObject({ chatId: "chat-product", text: "comment", replyToMessageId: "13" });
      expect(snapshot.version).toBe(4);
    } finally {
      await transport.disconnect();
      await restoredTransport.disconnect();
    }
  });

  it("ignores a foreign snapshot even when the current account uses the same chat IDs", async () => {
    const transport = new MockTelegramTransport({ cachedSnapshot: {
      version: 4, savedAt: new Date().toISOString(), accountId: "another-account", currentUserId: "other",
      users: [], chats: [], folders: [],
      messages: [{ chatId: "chat-product", id: "foreign", senderId: "other", outgoing: true,
        sentAt: new Date().toISOString(), delivery: "sent", content: { kind: "text", text: "private" } }],
      drafts: [{ chatId: "chat-product", text: "private", updatedAt: new Date().toISOString() }],
    } });
    const store = createTelegramStore(transport);
    try {
      await store.getState().initialize();
      expect(store.getState().chats.has("chat-product")).toBe(true);
      expect(store.getState().drafts.has("chat-product")).toBe(false);
      expect(store.getState().messages.get("chat-product")?.some(message => message.id === "foreign")).not.toBe(true);
    } finally { await transport.disconnect(); }
  });

  it("keeps mock drafts, history and forum list echoes with the account that wrote them", async () => {
    const transport = new MockTelegramTransport();
    const { activeAccountId } = await transport.getAccountState();
    const history = async () => (await transport.loadChatHistory("chat-product")).messages
      ?.some(message => message.content.kind === "text" && message.content.text === "only on first");
    await transport.sendMessage({ chatId: "chat-product", text: "only on first" });
    await transport.getForumTopics({ chatId: "chat-forum" });
    await transport.setChatDraft({ chatId: "chat-product", text: "original" });
    await transport.setChatDraft({ chatId: "chat-forum", topicId: "12", text: "release" });
    await transport.selectAccount("second");
    try {
      expect((await transport.connect(() => {})).drafts).toEqual([]);
      expect(await history()).toBe(false);
      expect((await transport.getForumTopic("chat-forum", "12"))?.draft).toBeUndefined();
      await transport.setChatDraft({ chatId: "chat-forum", topicId: "12", text: "other" });
      await transport.selectAccount(activeAccountId);
      expect(await history()).toBe(true);
      expect((await transport.getForumTopic("chat-forum", "12"))?.draft?.text).toBe("release");
      await transport.removeAccount("second");
      await transport.selectAccount("second");
      expect((await transport.connect(() => {})).drafts).toEqual([]);
    } finally { await transport.disconnect(); }
  });
});

describe("draft content identity", () => {
  it.each<MessageTextEntity>([
    { kind: "mentionName", offset: 0, length: 4, userId: "11" },
    { kind: "bold", offset: 0, length: 4 },
    { kind: "textUrl", offset: 0, length: 4, href: "https://example.test" },
    { kind: "pre", offset: 0, length: 4, language: "ts" },
    { kind: "customEmoji", offset: 0, length: 4, customEmojiId: "42" },
    { kind: "dateTime", offset: 0, length: 4, dateTime: {
      showDayOfWeek: true, datePrecision: "long", timePrecision: "short", mode: "absolute", unixTime: 123,
    } },
  ])("matches an editor $kind entity to its native draft echo", entity => {
    const local = localDraft([entity]);
    expect(draftSignature(serverEcho(local))).toBe(draftSignature(local));
  });

  it("ignores entity ordering without changing the editor's entities", () => {
    const local = localDraft([
      { kind: "mentionName", offset: 0, length: 4, userId: "11" },
      { kind: "bold", offset: 0, length: 4 },
    ]);
    const original = structuredClone(local);
    const incoming = serverEcho(local);
    incoming.entities!.reverse();
    expect(draftSignature(incoming)).toBe(draftSignature(local));
    expect(local).toEqual(original);
  });

  it.each<Partial<MessageTextEntity>>([
    { userId: "12" }, { offset: 1 }, { length: 3 }, { kind: "bold", userId: undefined },
  ])("distinguishes meaningful entity changes: %j", change => {
    const local = localDraft([{ kind: "mentionName", offset: 0, length: 4, userId: "11" }]);
    const changed = { ...local, entities: [{ ...local.entities![0], ...change }] };
    expect(draftSignature(changed)).not.toBe(draftSignature(local));
  });
});

describe("attachment draft synchronization", () => {
  it("preserves attachments when a topic-list refresh repeats an empty settled draft", () => {
    const local = { ...localDraft([]), text: "", pending: false };
    const { controller, discardLocalAttachments } = fixture(local);
    expect(controller.acceptServerDraft(local.chatId, undefined, controller.captureRevision(), true)).toBe(true);
    expect(discardLocalAttachments).not.toHaveBeenCalled();
    controller.clear();
  });
  it("rejects a topic-list draft read started before a send, after the empty ack has settled", () => {
    const local = localDraft([]);
    const { controller, getDraft } = fixture(local);
    const revision = controller.captureRevision();
    controller.expect(local.chatId, undefined);
    expect(controller.acceptServerDraft(local.chatId, undefined)).toBe(true);
    expect(controller.acceptServerDraft(local.chatId, serverEcho(local), revision)).toBe(false);
    expect(getDraft()).toBeUndefined();
    expect(controller.acceptServerDraft(local.chatId, { ...local, text: "new remote draft" }, controller.captureRevision())).toBe(true);
    controller.clear();
  });
  it("ignores the prior send's clear and text echoes while a newer draft is pending", () => {
    const sent = localDraft([]);
    const newer = { ...sent, text: "newer" };
    const { controller, getDraft, discardLocalAttachments } = fixture(newer);
    const clearing = controller.expect(sent.chatId, undefined);
    controller.expect(sent.chatId, newer);
    controller.markAwaitingAck(sent.chatId, clearing);
    expect(controller.acceptServerDraft(sent.chatId, undefined)).toBe(false);
    expect(controller.acceptServerDraft(sent.chatId, serverEcho(sent))).toBe(false);
    expect(getDraft()).toBe(newer);
    expect(discardLocalAttachments).not.toHaveBeenCalled();
    expect(controller.acceptServerDraft(sent.chatId, serverEcho(newer))).toBe(true);
    expect(getDraft()).toMatchObject({ text: newer.text, pending: false });
    controller.clear();
  });
  it("keeps a pending clear when a bulk server snapshot contains the old sent text", () => {
    const local = localDraft([]);
    const { controller, getDraft } = fixture(local);
    controller.expect(local.chatId, undefined);
    controller.replaceServerDrafts([serverEcho(local)], [local.chatId]);
    expect(getDraft()?.text).toBe(local.text);
    expect(controller.acceptServerDraft(local.chatId, undefined)).toBe(true);
    expect(getDraft()).toBeUndefined();
    controller.clear();
  });
  it.each(["pending", "settled", "snapshot"] as const)(
    "preserves attachments when a %s draft returns through the native mapper",
    state => {
      vi.useFakeTimers();
      const local = localDraft([{ kind: "mentionName", offset: 0, length: 4, userId: "11" }]);
      local.pending = state === "pending";
      const { controller, discardLocalAttachments, getDraft } = fixture(local);
      if (state === "pending") controller.expect(local.chatId, local);
      if (state === "snapshot") controller.replaceServerDrafts([serverEcho(local)], [local.chatId]);
      else expect(controller.acceptServerDraft(local.chatId, serverEcho(local))).toBe(true);
      expect(discardLocalAttachments).not.toHaveBeenCalled();
      expect(getDraft()).toMatchObject({ text: local.text, pending: false });
      controller.clear();
    },
  );

  it.each(["old caption", ""])("ignores stale draft %j without discarding attachments", text => {
    vi.useFakeTimers();
    const local = localDraft([{ kind: "mentionName", offset: 0, length: 4, userId: "11" }]);
    const { controller, discardLocalAttachments, getDraft } = fixture(local);
    controller.expect(local.chatId, local);
    expect(controller.acceptServerDraft(local.chatId, text ? { ...local, text, entities: [] } : undefined)).toBe(false);
    expect(getDraft()).toEqual(local);
    expect(discardLocalAttachments).not.toHaveBeenCalled();
    expect(controller.acceptServerDraft(local.chatId, serverEcho(local))).toBe(true);
    expect(discardLocalAttachments).not.toHaveBeenCalled();
    controller.clear();
  });
});
