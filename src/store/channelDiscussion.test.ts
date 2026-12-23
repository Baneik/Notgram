import { describe, expect, it, vi } from "vitest";
import { createTelegramStore, telegramStore } from "./telegramStore";
import { MockTelegramTransport } from "../telegram/mockTransport";
import type { Message } from "../telegram/types";
import { channelDiscussionProjection } from "./telegramStore.messages";
import { attachmentOutbox } from "./attachmentOutbox";
import { restoreAttachmentBatch } from "./attachmentRecovery";
import { cachedSnapshotFrom, migrateCachedSnapshot } from "./telegramStore.cache";
import { mapTdMessage } from "../telegram/tdlibMapper";

describe("channel discussion history", () => {
  it("sends text and files to the linked root while replying to a nested comment with a reused ID", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    const comment: Message = {
      id: "42", chatId: "group", messageThreadId: "900", senderId: "sender", outgoing: false,
      sentAt: new Date().toISOString(), delivery: "read", content: { kind: "text", text: "nested" },
    };
    store.setState({ messages: new Map([
      ["channel", [{ ...comment, chatId: "channel", messageThreadId: "other" }]],
      ["group", [comment]],
    ]) });
    const text = vi.spyOn(transport, "sendMessage").mockResolvedValue(undefined);
    const files = vi.spyOn(transport, "sendFiles").mockResolvedValue(true);
    try {
      expect(await store.getState().sendMessageToThread("group", "42", "wrong thread",
        undefined, undefined, { threadId: "other" })).toBe(false);
      expect(text).not.toHaveBeenCalled();
      expect(await store.getState().sendMessageToThread("group", "42", "reply")).toBe(true);
      expect(await store.getState().sendFilesToThread("group", "42",
        [{ kind: "document", file: new File(["x"], "reply.txt") }])).toBe(true);
      for (const request of [text.mock.calls[0][0], files.mock.calls[0][0]]) {
        expect(request).toMatchObject({ chatId: "group", discussionThreadId: "900", replyToMessageId: "42" });
        expect(request.topicId).toBeUndefined();
      }
    } finally { await transport.disconnect(); }
  });

  it.each([false, true])("shows all six TDLib thread comments after loading and cache restoration (nested replies: %s)", async (nested) => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    await store.getState().selectChat("chat-release");
    const source = store.getState().messages.get("chat-release")!.find(message => message.id === "release-post-1")!;
    const post = { ...source, interaction: { ...source.interaction!, replyCount: 6 } };
    const rootId = 3_145_728_000;
    const rawRoot = { id: rootId, chat_id: -99, date: 1_700_000_000, is_channel_post: false,
      sender_id: { "@type": "messageSenderUser", user_id: 1 },
      topic_id: { "@type": "messageTopicThread", message_thread_id: rootId },
      content: { "@type": "messageText", text: { text: "discussion root", entities: [] } } };
    const root = mapTdMessage(rawRoot)!;
    const comments = Array.from({ length: 6 }, (_, index) => mapTdMessage({
      ...rawRoot, id: rootId + (index + 1) * 1_048_576, date: rawRoot.date + index + 1,
      ...(nested ? { reply_to: { "@type": "messageReplyToMessage", chat_id: -99, message_id: rootId + 9 * 1_048_576 } } : {}),
      content: { "@type": "messageText", text: { text: `thread comment ${index + 1}`, entities: [] } },
    })!);
    const unrelated = { ...comments[0], id: "other-thread", messageThreadId: "other-root" };
    const otherChat = { ...comments[0], id: "other-chat", chatId: "different-group" };
    store.setState({ messages: new Map([[post.chatId, [post]], [root.chatId, [unrelated]], [otherChat.chatId, [otherChat]]]) });
    vi.spyOn(transport, "getMessageThread").mockResolvedValue({ chatId: root.chatId, messageId: root.id, messages: [root] });
    const history = vi.spyOn(transport, "getMessageThreadHistory").mockResolvedValue({ messages: comments, hasMore: false });
    try {
      const loaded = await store.getState().loadMessageThreadHistory(post.chatId, post.id);
      expect(loaded).toMatchObject({ chatId: root.chatId, messageId: root.id, error: false });
      expect(history).toHaveBeenCalledWith(root.chatId, root.id, 100, undefined);
      const storedPost = store.getState().messages.get(post.chatId)!.find(message => message.id === post.id)!;
      expect(storedPost.interaction?.replyCount).toBe(6);
      expect(channelDiscussionProjection(storedPost, store.getState().messages).comments.map(message => message.id))
        .toEqual(comments.map(message => message.id));
      const snapshot = migrateCachedSnapshot(cachedSnapshotFrom(store.getState())).snapshot!;
      const restoredMessages = new Map<string, Message[]>();
      for (const message of snapshot.messages) {
        restoredMessages.set(message.chatId, [...(restoredMessages.get(message.chatId) ?? []), message]);
      }
      const restoredPost = restoredMessages.get(post.chatId)!.find(message => message.id === post.id)!;
      expect(channelDiscussionProjection(restoredPost, restoredMessages).comments.map(message => message.id))
        .toEqual(comments.map(message => message.id));
    } finally { transport.disconnect(); }
  });

  it("keeps a post key while resolving the group and excludes same-ID replies from unrelated threads", () => {
    const post: Message = {
      id: "42", chatId: "channel", isChannelPost: true, senderId: "channel", outgoing: false,
      sentAt: new Date().toISOString(), delivery: "read", content: { kind: "text", text: "post" },
    };
    const comment: Message = { ...post, isChannelPost: false, chatId: "group", messageThreadId: "900",
      replyTo: { kind: "message", chatId: "group", messageId: "900" } };
    const messages = new Map([
      ["channel", [post, { ...comment, id: "other", chatId: "channel",
        replyTo: { kind: "message" as const, chatId: "elsewhere", messageId: post.id } }]],
      ["group", [comment, { ...comment, id: "old", messageThreadId: "901" }]],
    ]);
    const before = channelDiscussionProjection(post, messages);
    expect(before.draftKey).toBe("channel:discussion:42");
    expect(before.replyMessageId).toBeUndefined();
    expect(before.comments).toEqual([]);
    const resolved = channelDiscussionProjection(post, messages, { chatId: "group", messageId: "900" });
    expect(resolved).toMatchObject({
      draftKey: before.draftKey, replyChatId: "group", replyMessageId: "900", comments: [comment],
    });
  });

  it("restores separate local drafts for two posts sharing a discussion group", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    store.getState().updateThreadDraft("channel:discussion:post-1", "chat-product", "first post draft", "first");
    store.getState().updateThreadDraft("channel:discussion:post-2", "chat-product", "second post draft", "second");
    const snapshot = cachedSnapshotFrom(store.getState());
    const restoredTransport = new MockTelegramTransport({ cachedSnapshot: snapshot });
    const restored = createTelegramStore(restoredTransport);
    await restored.getState().initialize();
    expect(restored.getState().drafts.get("channel:discussion:post-1"))
      .toMatchObject({ text: "first post draft", replyToMessageId: "first" });
    expect(restored.getState().drafts.get("channel:discussion:post-2"))
      .toMatchObject({ text: "second post draft", replyToMessageId: "second" });
    transport.disconnect();
    restoredTransport.disconnect();
  });
  it("keeps offline replies and attachments in their thread, including persisted retry state", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    await store.getState().selectChat("chat-release");
    const source = store.getState().messages.get("chat-release")!.find(message => message.id === "release-post-1")!;
    const post = { ...source, discussionThread: { chatId: "linked-group", messageId: "root" } };
    const comment: Message = { ...source, id: "comment", chatId: "linked-group", messageThreadId: "root", isChannelPost: false,
      replyTo: { kind: "message", chatId: "linked-group", messageId: "root" } };
    const messages = new Map(store.getState().messages);
    messages.set(post.chatId, [post]);
    messages.set(comment.chatId, [comment]);
    const groupDraft = { chatId: comment.chatId, text: "ordinary group draft", updatedAt: new Date().toISOString() };
    store.setState({ messages, connectionStatus: "offline", drafts: new Map([[comment.chatId, groupDraft]]) });
    const saved = vi.spyOn(transport, "saveCachedSnapshot");
    const put = vi.spyOn(attachmentOutbox, "put").mockResolvedValue(undefined);
    try {
      expect(await store.getState().sendMessageToThread(comment.chatId, comment.id, "offline nested reply", undefined, undefined, { disableNotification: true })).toBe(true);
      const draftKey = "chat-release:discussion:release-post-1";
      expect(await store.getState().sendFilesToThread(comment.chatId, comment.id,
        [{ kind: "document", file: new File(["file"], "reply.txt") }], "attachment caption", undefined, undefined, { threadId: "root", draftKey })).toBe(true);
      expect(put.mock.calls[0][0].recovery).toMatchObject({ draftKey, chatId: comment.chatId, discussionThreadId: "root" });
      const projection = channelDiscussionProjection(post, store.getState().messages);
      const queued = projection.comments.filter(message => message.id.startsWith("outbox:"));
      expect(queued).toHaveLength(2);
      expect(queued.every(message => message.messageThreadId === "root" && !message.topicId)).toBe(true);
      expect(store.getState().drafts.get(comment.chatId)).toEqual(groupDraft);
      expect(store.getState().outbox[0]).toMatchObject({ discussionThreadId: "root", replyToMessageId: "comment", clearDraft: false, disableNotification: true });
      const snapshot = migrateCachedSnapshot(saved.mock.calls.at(-1)![0]).snapshot!;
      expect(snapshot.outbox?.every(item => item.discussionThreadId === "root")).toBe(true);
      expect(snapshot.outbox?.[0].clearDraft).toBe(false);
    } finally { put.mockRestore(); transport.disconnect(); }
  });

  it("restores an older attachment batch by linked root without replacing the ordinary group caption", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    const chatId = "linked-group";
    const { activeAccountId: accountId } = store.getState();
    const post: Message = {
      id: "post", chatId: "channel", isChannelPost: true, senderId: "channel", outgoing: false,
      sentAt: new Date().toISOString(), delivery: "read", content: { kind: "text", text: "post" },
      discussionThread: { chatId, messageId: "root" },
    };
    const getState = vi.spyOn(telegramStore, "getState").mockImplementation(store.getState);
    const list = vi.spyOn(attachmentOutbox, "list").mockResolvedValue([{
      version: 1, id: "batch", accountId, metadata: [], bytes: 1, referenced: false,
      createdAt: post.sentAt, recovery: { chatId, discussionThreadId: "root", caption: "caption" },
    }]);
    const get = vi.spyOn(attachmentOutbox, "get").mockResolvedValue({
      attachments: [{ kind: "document", file: new File(["file"], "reply.txt") }], metadata: [],
    });
    const put = vi.spyOn(attachmentOutbox, "put").mockResolvedValue(undefined);
    try {
      const root = { ...post, chatId, id: "root", isChannelPost: false, discussionThread: undefined };
      store.setState({
        drafts: new Map([[chatId, { chatId, text: "group", updatedAt: post.sentAt }]]),
        messages: new Map([[chatId, [root]]]),
      });
      await expect(restoreAttachmentBatch(accountId, "batch")).rejects.toThrow();
      expect(put).not.toHaveBeenCalled();
      store.setState({ messages: new Map([[post.chatId, [post]], [chatId, [root]]]) });
      await restoreAttachmentBatch(accountId, "batch");
      expect(store.getState().localAttachmentDrafts.get("channel:discussion:post")?.chatId).toBe(chatId);
      expect(store.getState().drafts.get("channel:discussion:post")?.text).toBe("caption");
      expect(store.getState().drafts.get(chatId)?.text).toBe("group");
    } finally {
      getState.mockRestore();
      list.mockRestore();
      get.mockRestore();
      put.mockRestore();
      await transport.disconnect();
    }
  });

  it("does not report an unaccepted discussion attachment as sent", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    vi.spyOn(transport, "sendFiles").mockResolvedValue(false);
    expect(await store.getState().sendFilesToThread("linked-group", "root", [{ kind: "document", file: new File(["file"], "file.txt") }])).toBe(false);
    transport.disconnect();
  });

  it("uses cached action permissions while offline instead of covering the composer with a lookup error", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    await store.getState().selectChat("chat-release");
    const permissions = { canReply: true, canEdit: false, canDeleteOnlyForSelf: true, canDeleteForAllUsers: false, canForward: true };
    const messages = new Map(store.getState().messages);
    messages.set("chat-release", messages.get("chat-release")!.map(message => ({ ...message, permissions })));
    store.setState({ messages, connectionStatus: "offline" });
    const request = vi.spyOn(transport, "getMessageProperties");
    expect(await store.getState().loadMessageProperties("chat-release", "release-post-1", true)).toEqual(permissions);
    expect(request).not.toHaveBeenCalled();
    transport.disconnect();
  });
  it("continues short pages from the resolved group cursor without marking the group read", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    await store.getState().selectChat("chat-release");
    const post = store.getState().messages.get("chat-release")!.find(message => message.id === "release-post-1")!;
    const root: Message = { ...post, chatId: "linked-group", id: "thread-root", isChannelPost: false };
    const comments = Array.from({ length: 150 }, (_, index): Message => ({ ...root, id: String(1000-index),
      replyTo: { kind: "message", chatId: root.chatId, messageId: root.id } }));
    const resolve = vi.spyOn(transport, "getMessageThread").mockResolvedValue({ chatId: root.chatId, messageId: root.id, messages: [root] });
    const history = vi.spyOn(transport, "getMessageThreadHistory").mockImplementation(async (_chatId, _messageId, _limit, before) => {
      const start = before ? comments.findIndex(message => message.id === before) : 0;
      const messages = comments.slice(start, start + 20);
      const nextFromMessageId = messages.at(-1)?.id;
      return { messages, nextFromMessageId, hasMore: nextFromMessageId !== before };
    });
    const read = vi.spyOn(transport, "markChatRead");
    read.mockClear();
    const first = await store.getState().loadMessageThreadHistory(post.chatId, post.id);
    expect(first).toMatchObject({ chatId: root.chatId, messageId: root.id, hasMore: true, nextFromMessageId: "981" });
    const second = await store.getState().loadMessageThreadHistory(post.chatId, post.id, 100, first!.nextFromMessageId);
    expect(second).toMatchObject({ hasMore: true, nextFromMessageId: "962" });
    expect(history).toHaveBeenLastCalledWith(root.chatId, root.id, 100, "981");
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(store.getState().messages.get(root.chatId)).toHaveLength(40);
    expect(read).not.toHaveBeenCalledWith(root.chatId);
    transport.disconnect();
  });

  it("does not use the channel post as a reply target when thread resolution fails", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    const history = vi.spyOn(transport, "getMessageThreadHistory");
    vi.spyOn(transport, "getMessageThread")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Message has no thread"));
    try {
      const load = () => store.getState().loadMessageThreadHistory("chat-release", "release-post-1");
      expect(await load()).toBeUndefined();
      expect(await load()).toBeUndefined();
      expect(history).not.toHaveBeenCalled();
    } finally { await transport.disconnect(); }
  });

  it("reports a failed history page while retaining its resolved root for retry", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    vi.spyOn(transport, "getMessageThreadHistory").mockRejectedValue(new Error("temporary failure"));
    const result = await store.getState().loadMessageThreadHistory("chat-release", "release-post-1");
    expect(result).toMatchObject({ error: true, hasMore: true });
    expect(result?.messages.some(message => message.id === "release-post-1")).toBe(true);
    expect(store.getState().messages.get("chat-release")?.find(message => message.id === "release-post-1")?.discussionThread)
      .toEqual({ chatId: "chat-release", messageId: "release-post-1" });
    transport.disconnect();
  });
});
