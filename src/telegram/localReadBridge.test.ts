import { afterEach, beforeEach, expect, it, vi } from "vitest";
import policy from "../../src-tauri/src/telegram/security.rs?raw";
import { localReadDependencies } from "../store/localReadDependencies";
import { preferencesStore } from "../store/preferencesStore";
import { LocalReadState } from "./localReadState";
import { withLocalReadState } from "./localReadTransport";
import { TauriTelegramTransport } from "./tauriTransport";
import { TdRequestBroker } from "./tdRequestBroker";
import type { TdObject } from "./tdlibMapper";

// Use the shipped native policy, so a mock transport cannot hide a missing bridge entry.
const entries = policy.match(/const WEBVIEW_TDLIB_REQUESTS[^=]*=\s*&\[([\s\S]*?)\];/)![1];
const allowed = new Set([...entries.matchAll(/"(\w+)"/g)].map(match => match[1]));
const message = (id = 31, topic = false): TdObject => ({
  "@type": "message", id, chat_id: 7, date: 1_700_000_000 + id,
  sender_id: { "@type": "messageSenderUser", user_id: 11 },
  contains_unread_mention: true,
  ...(topic ? { topic_id: { "@type": "messageTopicForum", forum_topic_id: 12 } } : {}),
  content: { "@type": "messageText", text: { "@type": "formattedText", text: "Hello", entities: [] } },
});
const chat = (overrides: TdObject = {}): TdObject => ({
  "@type": "chat", id: 7, title: "Chat", type: { "@type": "chatTypePrivate", user_id: 11 },
  unread_count: 1, last_message: message(), ...overrides,
});
const setup = (respond: (request: TdObject) => TdObject | Promise<TdObject> = () => message()) => {
  const requests: TdObject[] = [];
  let broker: TdRequestBroker;
  broker = new TdRequestBroker(async (command, args) => {
    expect(command).toBe("telegram_send");
    const { "@extra": extra, ...request } = args!.request as TdObject;
    requests.push(request);
    if (!allowed.has(String(request["@type"]))) throw new Error(`TDLib request type is not allowed: ${request["@type"]}`);
    broker.settle({ ...await respond(request), "@extra": extra });
  });
  const base = new TauriTelegramTransport(localReadDependencies.isBlocked, broker);
  return { transport: withLocalReadState(base, localReadDependencies, () => undefined), requests };
};
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  });
  preferencesStore.setState({ blockReadReceipts: true });
});
afterEach(() => {
  preferencesStore.setState({ blockReadReceipts: false });
  vi.unstubAllGlobals();
});

it("sends nested replies through the native bridge without treating discussion roots as forum IDs", async () => {
  const { transport, requests } = setup(() => ({ "@type": "ok" }));
  const target = { chatId: "-99", discussionThreadId: "3145728", replyToMessageId: "4194304" };
  await transport.sendMessage({ ...target, text: "reply", clearDraft: false });
  await transport.sendSticker({ ...target, asset: { id: "sticker", kind: "sticker", fileId: 7, fileName: "a.webp" } });
  await transport.sendAnimation({ ...target, asset: { id: "animation", kind: "animation", fileId: 8, fileName: "b.mp4" } });
  await transport.sendInlineQueryResultMessage(target.chatId, "5", "6", "result", target.replyToMessageId, undefined, target.discussionThreadId);
  expect(requests).toHaveLength(4);
  for (const request of requests) {
    expect(request).toMatchObject({
      chat_id: -99, topic_id: { "@type": "messageTopicThread", message_thread_id: 3145728 },
      reply_to: { "@type": "inputMessageReplyToMessage", message_id: 4194304 },
    });
  }
  await transport.sendMessage({ chatId: "-99", topicId: "12", text: "forum" });
  expect(requests.at(-1)?.topic_id).toEqual({ "@type": "messageTopicForum", forum_topic_id: 12 });
});

it("sends text and locally acknowledges a mention through the native request contract", async () => {
  const { transport, requests } = setup(request => request["@type"] === "sendMessage"
    ? { ...message(32), is_outgoing: true, contains_unread_mention: false } : message());
  await transport.sendMessage({ chatId: "7", text: "Test" });
  await transport.markMessageAttentionRead("7", ["31"]);
  expect((await transport.getMessage("7", "31"))?.containsUnreadMention).toBe(false);
  expect(requests.map(request => request["@type"])).toEqual(["sendMessage", "getMessage", "getMessage"]);
});

it("keeps an @ target reachable and dismisses it locally without a remote view", async () => {
  const { transport, requests } = setup(request => request["@type"] === "getChatHistory"
    ? { "@type": "messages", messages: [message()] } : message());
  expect((await transport.getMessageContext("7", "31")).map(row => row.id)).toContain("31");
  await transport.markMessageAttentionRead("7", ["31"]);
  expect((await transport.getMessage("7", "31"))?.containsUnreadMention).toBe(false);
  expect(requests.map(request => request["@type"])).toEqual(["getChatHistory", "getMessage", "getMessage"]);
});

it("allows a topic read to resolve its target through the native contract", async () => {
  const { transport, requests } = setup(request => request["@type"] === "getForumTopic"
    ? { "@type": "forumTopic", info: { chat_id: 7, forum_topic_id: 12, name: "Topic" }, unread_count: 1 }
    : message(31, true));
  await transport.markForumTopicRead("7", "12", "31");
  expect(requests.map(request => request["@type"])).toEqual(["getForumTopic", "getMessage"]);
});

it("acknowledges discussion mentions through the native contract", async () => {
  const { transport, requests } = setup();
  await transport.markMessageThreadRead("7", ["31"]);
  expect((await transport.getMessage("7", "31"))?.containsUnreadMention).toBe(false);
  expect(requests.map(request => request["@type"])).toEqual(["getMessage", "getMessage"]);
});

it("restores an authored user reference when sending a name mention through the native contract", async () => {
  let restored = false;
  const { transport, requests } = setup(request => {
    if (request["@type"] === "getChatHistory") return { "@type": "messages", messages: [message()] };
    if (request["@type"] === "getUser") return { "@type": "user", id: 11, have_access: restored };
    if (request["@type"] === "getMessage") { restored = true; return message(); }
    return { ...message(32), is_outgoing: true };
  });
  await transport.getMessageContext("7", "31");
  await transport.sendMessage({ chatId: "7", text: "Alice", entities: [{ kind: "mentionName", offset: 0, length: 5, userId: "11" }] });
  expect(requests.map(request => request["@type"])).toEqual(["getChatHistory", "getUser", "getMessage", "getUser", "sendMessage"]);
});

it("rechecks blocking after getChat and keeps the retired receipt local until the next explicit read", async () => {
  preferencesStore.setState({ blockReadReceipts: false });
  let resolveChat!: (chat: TdObject) => void;
  const { transport, requests } = setup(request => {
    if (request["@type"] === "getChat") return new Promise<TdObject>(resolve => { resolveChat = resolve; });
    if (request["@type"] === "getChatHistory") {
      return { "@type": "messages", messages: request.from_message_id === 0 ? [message()] : [] };
    }
    return { "@type": "ok" };
  });
  const reading = transport.markChatRead("7");
  expect(requests.map(request => request["@type"])).toEqual(["getChat"]);
  preferencesStore.setState({ blockReadReceipts: true });
  resolveChat(chat({ is_marked_as_unread: true }));
  await reading;
  const state = new LocalReadState(localReadDependencies.metadata);
  state.load("default");
  expect(state.get("7")?.through?.id).toBe("31");
  preferencesStore.setState({ blockReadReceipts: false });
  expect(new Set(requests.map(request => request["@type"]))).toEqual(new Set(["getChat", "getChatHistory"]));
  requests.length = 0;
  await transport.markChatRead("7");
  expect(requests).toEqual([
    { "@type": "viewMessages", chat_id: 7, message_ids: [31], source: { "@type": "messageSourceChatHistory" }, force_read: true },
    { "@type": "toggleChatIsMarkedAsUnread", chat_id: 7, is_marked_as_unread: false },
  ]);
});

it("leaves a group and reads its last message without clearing mentions", async () => {
  preferencesStore.setState({ blockReadReceipts: false });
  let left = false;
  const { transport, requests } = setup(request => {
    if (request["@type"] === "getChat") return chat({
      type: { "@type": "chatTypeBasicGroup", basic_group_id: 17 },
      unread_count: 4, unread_mention_count: 2, last_message: message(7),
    });
    if (request["@type"] === "getBasicGroup") return {
      "@type": "basicGroup", id: 17, status: { "@type": left ? "chatMemberStatusLeft" : "chatMemberStatusMember" },
    };
    if (request["@type"] === "leaveChat") left = true;
    return { "@type": "ok" };
  });
  await transport.refreshChatMembership("7");
  requests.length = 0;
  await transport.leaveChat("7");
  await transport.markChatRead("7");
  expect(requests).toEqual([
    { "@type": "leaveChat", chat_id: 7 },
    { "@type": "getChat", chat_id: 7 },
    { "@type": "getBasicGroup", basic_group_id: 17 },
    { "@type": "viewMessages", chat_id: 7, message_ids: [7], source: { "@type": "messageSourceChatHistory" }, force_read: true },
  ]);
});

it("keeps mention-only chats unread until the mentioned message is viewed", async () => {
  preferencesStore.setState({ blockReadReceipts: false });
  const { transport, requests } = setup(() => chat({ unread_count: 0, unread_mention_count: 1 }));
  await transport.refreshChatMembership("7");
  requests.length = 0;
  await transport.markChatRead("7");
  expect(requests).toEqual([]);
});

it("keeps message views separate from clearing unread chat reactions", async () => {
  preferencesStore.setState({ blockReadReceipts: false });
  const { transport, requests } = setup(() => ({ "@type": "ok" }));
  await transport.markMessageAttentionRead("7", ["12", "11", "12"]);
  await transport.markAllChatReactionsRead("7");
  expect(requests).toEqual([
    { "@type": "viewMessages", chat_id: 7, message_ids: [12, 11], source: { "@type": "messageSourceChatHistory" }, force_read: true },
    { "@type": "readAllChatReactions", chat_id: 7 },
  ]);
});

it("acknowledges discussion views using thread history without reading the whole chat", async () => {
  preferencesStore.setState({ blockReadReceipts: false });
  const { transport, requests } = setup(() => ({ "@type": "ok" }));
  await transport.markMessageThreadRead("7", ["45", "46", "45"]);
  expect(requests).toEqual([{
    "@type": "viewMessages", chat_id: 7, message_ids: [45, 46],
    source: { "@type": "messageSourceMessageThreadHistory" }, force_read: true,
  }]);
});
