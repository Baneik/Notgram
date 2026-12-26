import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { expect, it, onTestFinished, vi } from "vitest";
import { TauriTelegramTransport } from "./tauriTransport";
import type { TdObject } from "./tdlibMapper";
import type { NativeUpdateBatch } from "./tdUpdateStream";
import type { TelegramEvent } from "./types";

const rawMessage = (id: number, topic = false): TdObject => ({
  "@type": "message", id, chat_id: 7,
  sender_id: { "@type": "messageSenderUser", user_id: 11 }, date: 1_700_000_000 + id,
  ...(topic ? { topic_id: { "@type": "messageTopicForum", forum_topic_id: 12 } } : {}),
  content: { "@type": "messageText", text: { "@type": "formattedText", text: "History", entities: [] } },
});

const newMessage = (id: number, fields: TdObject = {}) => ({
  "@type": "updateNewMessage", message: { ...rawMessage(id), ...fields },
});

const publishedMessages = (events: TelegramEvent[]) =>
  events.flatMap(event => event.type === "message.upsert" ? [event.message] : []);

const rawChat = (id: number, fields: TdObject = {}) => ({
  "@type": "chat", id, title: "Chat", type: { "@type": "chatTypePrivate", user_id: id },
  last_message: { ...rawMessage(7), chat_id: id }, unread_count: 4, ...fields,
});

const newChat = (fields: TdObject = {}) => ({ "@type": "updateNewChat", chat: rawChat(7, fields) });

// Deliver replies and live updates through the same acknowledged stream as the desktop client.
async function connect(respond?: (request: TdObject) => TdObject | Promise<TdObject>) {
  const transport = new TauriTelegramTransport();
  const events: TelegramEvent[] = [];
  const requests: TdObject[] = [];
  const packets: TdObject[][] = [];
  let acknowledged = 0;
  const enqueue = async (updates: TdObject[]) => {
    const sequence = packets.push(updates);
    await emit("telegram://updates-available");
    return sequence;
  };
  const deliver = async (...updates: TdObject[]) => {
    const sequence = await enqueue(updates);
    await vi.waitFor(() => expect(acknowledged).toBeGreaterThanOrEqual(sequence), { interval: 2 });
  };
  const reply = (request: TdObject) => {
    switch (request["@type"]) {
      case "getAuthorizationState": return { "@type": "authorizationStateReady" };
      case "getMe": return { "@type": "user", id: 1, first_name: "Self" };
      case "loadChats": return { "@type": "ok" };
      case "getChats": return { "@type": "chats", chat_ids: [] };
      default:
        requests.push(request);
        if (!respond) throw new Error(`Unexpected request: ${request["@type"]}`);
        return respond(request);
    }
  };

  vi.stubGlobal("window", { crypto: globalThis.crypto });
  mockIPC(async (command, args) => {
    switch (command) {
      case "telegram_runtime_status": return { linked: true, credentialsConfigured: true };
      case "telegram_open_update_stream": return 1;
      case "telegram_take_updates": {
        const { streamId, acknowledged: ack } = args as { streamId: number; acknowledged: number };
        acknowledged = ack;
        const updates = packets[ack] ?? [];
        return {
          streamId, sequence: updates.length ? ack + 1 : ack, updates, pendingCount: 0, oldestAgeMs: 0,
        } satisfies NativeUpdateBatch;
      }
      case "telegram_start":
      case "telegram_close_update_stream":
      case "telegram_shutdown": return;
      case "telegram_connection_state": return { state: "connectionStateConnecting" };
      case "telegram_send": {
        const { "@extra": extra, ...request } = (args as { request: TdObject }).request;
        const result = await reply(request);
        await enqueue([{ ...result, "@extra": extra }]);
        return;
      }
      default: throw new Error(`Unexpected command: ${command}`);
    }
  }, { shouldMockEvents: true });
  onTestFinished(async () => {
    try { await transport.disconnect(); }
    finally { clearMocks(); vi.unstubAllGlobals(); }
  });
  await transport.connect(event => events.push(event));
  await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
    type: "chats.upserted", initialSyncComplete: true,
  })), { interval: 2 });
  events.length = 0;
  return { transport, requests, events, deliver };
}

it.each(["viewMessages", "toggleChatIsMarkedAsUnread"])("preserves newer updates while %s is pending", async pending => {
  let finish!: (reply: TdObject) => void;
  const held = new Promise<TdObject>(resolve => { finish = resolve; });
  const { transport, requests, events, deliver } = await connect(request =>
    request["@type"] === pending ? held : { "@type": "ok" });
  const marked = pending === "toggleChatIsMarkedAsUnread";
  await deliver(newChat({ is_marked_as_unread: marked }));
  const reading = transport.markChatRead("7");
  await vi.waitFor(() => expect(requests.at(-1)?.["@type"]).toBe(pending), { interval: 2 });
  expect(requests[0]).toMatchObject({ "@type": "viewMessages", chat_id: 7, message_ids: [7] });
  if (marked) expect(requests[1]).toEqual({ "@type": pending, chat_id: 7, is_marked_as_unread: false });

  await deliver(
    { "@type": "updateChatTitle", chat_id: 7, title: "New title" },
    { "@type": "updateChatLastMessage", chat_id: 7, last_message: rawMessage(8), positions: [] },
    { "@type": "updateChatReadInbox", chat_id: 7, last_read_inbox_message_id: 7, unread_count: 1 },
    { "@type": "updateChatIsMarkedAsUnread", chat_id: 7, is_marked_as_unread: false },
    { "@type": "updateChatUnreadMentionCount", chat_id: 7, unread_mention_count: 1 },
  );
  expect(events.at(-1)).toMatchObject({ type: "chat.upsert", chat: {
    id: "7", title: "New title", unreadCount: 1, unreadMentionCount: 1, lastReadInboxMessageId: "7",
  } });
  events.length = 0;
  requests.length = 0;
  finish({ "@type": "ok" });
  await reading;
  expect(events).toEqual([]);
  expect(requests).toEqual([]);

  await transport.markChatRead("7");
  expect(requests).toEqual([{
    "@type": "viewMessages", chat_id: 7, message_ids: [8],
    source: { "@type": "messageSourceChatHistory" }, force_read: true,
  }]);
  expect(events.at(-1)).toMatchObject({ type: "chat.upsert", chat: {
    id: "7", title: "New title", unreadCount: 0, unreadMentionCount: 1, lastReadInboxMessageId: "8",
  } });
});

it.each([undefined, "12"])("releases a cold head after a useful short response and resumes at its cursor (topic %s)", async topicId => {
  const { transport, requests } = await connect(request => {
    const start = Number(request.from_message_id) || 100;
    const size = Math.min(22, Number(request.limit));
    return { "@type": "messages", messages: Array.from({ length: size }, (_, i) => rawMessage(start - i, Boolean(topicId))) };
  });
  const load = (options: import("./types").HistoryPageRequest) => topicId
    ? transport.loadForumTopicHistory("7", topicId, 30, options)
    : transport.loadChatHistory("7", 30, options);
  requests.length = 0;
  const head = await load({ purpose: "refresh", minimumCount: 20 });
  expect(requests).toHaveLength(1);
  expect(head).toMatchObject({ nextFromMessageId: "79", stalled: false, hasMore: true });
  expect(head.messageIds).toHaveLength(22);
  const older = await load({ purpose: "older", fromMessageId: head.nextFromMessageId });
  expect(requests[1]?.from_message_id).toBe(79);
  expect(older.nextFromMessageId).toBe("49");
  expect(new Set([...head.messageIds, ...older.messageIds]).size).toBe(52);
});

it.each([undefined, "12"])("keeps count pages out of both history windows and the message cache (topic %s)", async topicId => {
  const { transport, requests, events } = await connect(request => {
    if (request["@type"] === "getMessage") return rawMessage(Number(request.message_id), Boolean(topicId));
    const topic = request["@type"] === "getForumTopicHistory";
    const cursor = Number(request.from_message_id);
    let ids: number[];
    if (cursor === 0 && request.limit === 1) ids = [topic ? 888 : 999];
    else if (cursor === 0) ids = [3, 2];
    else ids = cursor === 2 ? [] : [cursor - 1];
    return { "@type": "messages", messages: ids.map(id => rawMessage(id, topic)) };
  });
  // Seed different implicit cursors so even a topic count touching the chat cursor is visible.
  await expect(transport.loadChatHistory("7", 1)).resolves.toMatchObject({ nextFromMessageId: "999" });
  await expect(transport.loadForumTopicHistory("7", "12", 1)).resolves.toMatchObject({ nextFromMessageId: "888" });
  requests.length = 0;
  const page = await transport.loadReadStatePage("7", topicId);
  expect(page).toMatchObject({
    messages: [{ id: "3", topicId }, { id: "2", topicId }], hasMore: true, nextFromMessageId: "2",
  });
  // The owner can stop at its boundary without paying for two empty probes.
  expect(requests).toHaveLength(1);
  await expect(transport.loadReadStatePage("7", topicId, page.nextFromMessageId)).resolves.toMatchObject({
    messages: [], hasMore: false, nextFromMessageId: "2",
  });
  expect(events).toEqual([]);
  expect(requests).toEqual([0, 2, 2].map(cursor => expect.objectContaining({
    chat_id: 7, from_message_id: cursor, offset: 0,
    ...(topicId ? { "@type": "getForumTopicHistory", forum_topic_id: 12 } : { "@type": "getChatHistory", only_local: false }),
  })));

  // Only the two displayed messages should be available without another native request.
  requests.length = 0;
  for (const id of ["999", "888", "3", "2"]) {
    await expect(transport.getRawMessage("7", id)).resolves.toBeTypeOf("string");
  }
  expect(requests).toEqual([3, 2].map(id => ({ "@type": "getMessage", chat_id: 7, message_id: id })));
  requests.length = 0;
  await expect(transport.loadChatHistory("7", 1)).resolves.toMatchObject({ messageIds: ["998"] });
  await expect(transport.loadForumTopicHistory("7", "12", 1)).resolves.toMatchObject({ messageIds: ["887"] });
  expect(requests.map(request => request.from_message_id)).toEqual([999, 888]);
});

it.each([
  ["mention", "searchMessagesFilterUnreadMention"],
  ["reaction", "searchMessagesFilterUnreadReaction"],
] as const)("keeps the %s count search private and forwards its topic and continuation", async (filter, expected) => {
  const { transport, requests, events } = await connect(request => request["@type"] === "getMessage"
    ? rawMessage(15, true)
    : {
      "@type": "foundChatMessages", next_from_message_id: 14,
      messages: [{ ...rawMessage(15, true), sender_id: { "@type": "messageSenderUser", user_id: 1 } }],
    });
  await expect(transport.loadReadStatePage("7", "12", "16", filter)).resolves.toMatchObject({
    messages: [{ id: "15", chatId: "7", topicId: "12" }], nextFromMessageId: "14", hasMore: true,
  });
  expect(requests).toEqual([expect.objectContaining({
    "@type": "searchChatMessages", chat_id: 7, topic_id: { "@type": "messageTopicForum", forum_topic_id: 12 },
    from_message_id: 16, query: "", filter: { "@type": expected },
  })]);
  expect(events).toEqual([]);
  requests.length = 0;
  await transport.getRawMessage("7", "15");
  expect(requests).toEqual([{ "@type": "getMessage", chat_id: 7, message_id: 15 }]);
});

it("rejects a count page from a superseded sync before requesting more history", async () => {
  let finish!: (page: TdObject) => void;
  const held = new Promise<TdObject>(resolve => { finish = resolve; });
  const { transport, requests, events } = await connect(() => held);
  const page = transport.loadReadStatePage("7", undefined, "16");
  expect(requests).toMatchObject([{ "@type": "getChatHistory", from_message_id: 16 }]);
  transport.resetSyncState();
  finish({ "@type": "messages", messages: [rawMessage(15)] });
  await expect(page).rejects.toThrow(/superseded/);
  expect(requests).toHaveLength(1);
  expect(events).toEqual([]);
});

it("rejects a stalled count instead of treating the repeated boundary as the end of history", async () => {
  const { transport, events } = await connect(() => ({ "@type": "messages", messages: [rawMessage(15)] }));
  await expect(transport.loadReadStatePage("7", undefined, "15")).rejects.toThrow(/did not advance/);
  expect(events).toEqual([]);
});

it("publishes unread mention counts from live chat updates", async () => {
  const { deliver, events } = await connect();
  await deliver(newChat());
  events.length = 0;
  await deliver({ "@type": "updateChatUnreadMentionCount", chat_id: 7, unread_mention_count: 2 });
  expect(events).toMatchObject([{ type: "chat.upsert", chat: { id: "7", unreadMentionCount: 2 } }]);
});

it("clears the chat count and the message flag on a mention receipt", async () => {
  const { deliver, events } = await connect();
  await deliver(newChat({ unread_mention_count: 1 }), newMessage(15, { contains_unread_mention: true }));
  expect(publishedMessages(events)).toMatchObject([{ id: "15", containsUnreadMention: true }]);
  events.length = 0;
  await deliver({ "@type": "updateMessageMentionRead", chat_id: 7, message_id: 15, unread_mention_count: 0 });
  expect(publishedMessages(events)).toMatchObject([{ id: "15", chatId: "7", containsUnreadMention: false }]);
  expect(events.filter(event => event.type === "chat.upsert")).toMatchObject([
    { chat: { id: "7", unreadMentionCount: 0 } },
  ]);
});

it("applies interaction and unread reaction updates received before the message", async () => {
  const { deliver, events } = await connect();
  const type = { "@type": "reactionTypeEmoji", emoji: "👍" };
  await deliver({
    "@type": "updateMessageInteractionInfo", chat_id: 7, message_id: 77,
    interaction_info: {
      view_count: 4, forward_count: 1, reply_info: null,
      reactions: { reactions: [{ type, total_count: 2, is_chosen: false, recent_sender_ids: [] }] },
    },
  }, {
    "@type": "updateMessageUnreadReactions", chat_id: 7, message_id: 77,
    unread_reactions: [{ type, sender_id: { "@type": "messageSenderUser", user_id: 11 }, is_big: false }],
    unread_reaction_count: 1,
  });
  expect(publishedMessages(events)).toEqual([]);
  await deliver(newMessage(77));
  expect(publishedMessages(events)).toMatchObject([{
    id: "77", chatId: "7", containsUnreadReaction: true,
    interaction: {
      viewCount: 4, forwardCount: 1,
      reactions: [{ type: { kind: "emoji", emoji: "👍" }, totalCount: 2 }],
    },
  }]);
});

it("publishes server chat matches but keeps topic search separate from the topic read", async () => {
  const { transport, requests, events } = await connect(request => {
    switch (request["@type"]) {
      case "searchChatsOnServer": return { "@type": "chats", chat_ids: [9] };
      case "getChat": return rawChat(9, { title: "Project" });
      case "searchChatMessages": return { "@type": "foundChatMessages", messages: [rawMessage(15, true)] };
      case "getUser": return { "@type": "user", id: 11, first_name: "Sender" };
      case "viewMessages": return { "@type": "ok" };
      default: throw new Error(`Unexpected request: ${request["@type"]}`);
    }
  });
  await transport.searchChats("project");
  expect(events).toContainEqual(expect.objectContaining({
    type: "chat.upsert", chat: expect.objectContaining({ id: "9", title: "Project" }),
  }));
  requests.length = 0;
  await expect(transport.searchChatMessages({ chatId: "7", query: "needle", limit: 100, topicId: "12" }))
    .resolves.toMatchObject({ messages: [{ id: "15", topicId: "12" }] });
  expect(requests[0]).toMatchObject({
    "@type": "searchChatMessages", chat_id: 7, topic_id: { "@type": "messageTopicForum", forum_topic_id: 12 },
  });
  expect(requests.filter(request => request["@type"] !== "getUser")).toHaveLength(1);
  requests.length = 0;
  await transport.markForumTopicRead("7", "12", "15");
  expect(requests).toEqual([{
    "@type": "viewMessages", chat_id: 7, message_ids: [15],
    source: { "@type": "messageSourceForumTopicHistory" }, force_read: true,
  }]);
  expect(publishedMessages(events)).toEqual([]);
});

it("treats successful Saved Messages as read while preserving pending and failed delivery", async () => {
  const { deliver, events } = await connect();
  await deliver({ "@type": "updateNewChat", chat: rawChat(1, { last_read_outbox_message_id: 0 }) });
  for (const outgoing of [true, false]) {
    events.length = 0;
    const saved = { chat_id: 1, is_outgoing: outgoing };
    await deliver(
      newMessage(10, saved),
      newMessage(11, { ...saved, sending_state: { "@type": "messageSendingStatePending" } }),
      newMessage(12, { ...saved, sending_state: { "@type": "messageSendingStateFailed" } }),
    );
    expect(publishedMessages(events)).toMatchObject([
      { delivery: "read", outgoing }, { delivery: "sending" }, { delivery: "failed" },
    ]);
  }
  events.length = 0;
  await deliver(newChat(), newMessage(10, { is_outgoing: true }));
  expect(publishedMessages(events)).toMatchObject([{ chatId: "7", delivery: "sent" }]);
});

it("restores the exact outgoing read boundary from the chat snapshot", async () => {
  const { deliver, events } = await connect();
  await deliver(
    newChat({ last_read_outbox_message_id: "6917529027641081856" }),
    newMessage(1, { id: "6917529027641081855", is_outgoing: true }),
    newMessage(2, { id: "6917529027641081857", is_outgoing: true }),
    newMessage(3, { id: "6917529027641081854", is_outgoing: true, sending_state: { "@type": "messageSendingStatePending" } }),
  );
  expect(publishedMessages(events).map(message => message.delivery)).toEqual(["read", "sent", "sending"]);
});

it("applies a live outgoing read marker to current and subsequently loaded messages", async () => {
  const { deliver, events } = await connect();
  const boundary = "6917529027641081856";
  await deliver(newChat(), newMessage(1, { id: boundary, is_outgoing: true }));
  expect(publishedMessages(events)).toMatchObject([{ id: boundary, delivery: "sent" }]);
  events.length = 0;
  await deliver(
    { "@type": "updateChatReadOutbox", chat_id: 7, last_read_outbox_message_id: boundary },
    newMessage(2, { id: "6917529027641081855", is_outgoing: true }),
  );
  expect(publishedMessages(events)).toMatchObject([
    { id: boundary, delivery: "read" }, { id: "6917529027641081855", delivery: "read" },
  ]);
});
