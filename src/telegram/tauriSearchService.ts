import type {
  Chat,
  ChatMessageSearchFilter,
  ChatMessageSearchInput,
  ChatMessageSearchPage,
  GlobalSearchFilter,
  GlobalSearchInput,
  GlobalSearchPage,
  Message,
  SharedMediaPage,
  SharedMediaSearchInput,
} from "./types";
import {
  asTdObject,
  asTdObjects,
  tdId,
  tdNumber,
} from "./tdlibMapper";
import { forumTopicObject, numericId } from "./tdlibRequests";
import type { TdObject } from "./tdlibMapper";

export interface TauriSearchServiceContext {
  request: (request: TdObject) => Promise<TdObject>;
  rawChats: Map<string, TdObject>;
  rawUsers: Map<string, TdObject>;
  upsertChat: (raw?: TdObject) => void;
  upsertUser: (raw?: TdObject) => void;
  mapChat: (raw: TdObject) => Chat | undefined;
  mapMessage: (raw: TdObject) => Message | undefined;
  emitMessages: (rawMessages: TdObject[]) => void;
}

const globalSearchFilterObject = (filter: GlobalSearchFilter): TdObject | null => {
  switch (filter) {
    case "media": return { "@type": "searchMessagesFilterPhotoAndVideo" };
    case "file": return { "@type": "searchMessagesFilterDocument" };
    case "link": return { "@type": "searchMessagesFilterUrl" };
    default: return null;
  }
};

const globalSearchContentMatches = (message: Message, filter: GlobalSearchFilter) => {
  if (filter === "all") return true;
  if (filter === "message") return ["text", "rich", "service"].includes(message.content.kind);
  if (filter === "media") return message.content.kind === "media";
  if (filter === "file") return message.content.kind === "file";
  return message.content.kind === "text" && (
    message.content.entities?.some((entity) => entity.kind === "textUrl" || entity.kind === "url") ||
    /https?:\/\//i.test(message.content.text)
  );
};

const chatSearchFilterTypes: Record<Exclude<ChatMessageSearchFilter, "all">, string> = {
  animation: "searchMessagesFilterAnimation",
  audio: "searchMessagesFilterAudio",
  document: "searchMessagesFilterDocument",
  photo: "searchMessagesFilterPhoto",
  poll: "searchMessagesFilterPoll",
  video: "searchMessagesFilterVideo",
  voiceNote: "searchMessagesFilterVoiceNote",
  photoAndVideo: "searchMessagesFilterPhotoAndVideo",
  url: "searchMessagesFilterUrl",
  chatPhoto: "searchMessagesFilterChatPhoto",
  videoNote: "searchMessagesFilterVideoNote",
  voiceAndVideoNote: "searchMessagesFilterVoiceAndVideoNote",
  mention: "searchMessagesFilterMention",
  unreadMention: "searchMessagesFilterUnreadMention",
  unreadReaction: "searchMessagesFilterUnreadReaction",
  unreadPollVote: "searchMessagesFilterUnreadPollVote",
  failedToSend: "searchMessagesFilterFailedToSend",
  pinned: "searchMessagesFilterPinned",
};

const chatSearchFilterObject = (filter: ChatMessageSearchFilter): TdObject | null => filter === "all"
  ? null
  : { "@type": chatSearchFilterTypes[filter] };

const messageSenderObject = (senderId?: string): TdObject | null => {
  if (!senderId) return null;
  if (senderId.startsWith("chat:")) {
    return { "@type": "messageSenderChat", chat_id: numericId(senderId.slice(5)) };
  }
  return { "@type": "messageSenderUser", user_id: numericId(senderId) };
};

const unixDate = (message: Message) => Math.floor(Date.parse(message.sentAt) / 1000);

const nextSearchMessageId = (value: unknown, fromMessageId: number): string | undefined => {
  const next = tdNumber(value) ?? 0;
  // TDLib uses zero for exhaustion; sending it back would restart at the newest message.
  return next > 0 && next !== fromMessageId ? String(next) : undefined;
};

export class TauriSearchService {
  constructor(private readonly context: TauriSearchServiceContext) {}

  private async hydrateMessageSenders(rawMessages: TdObject[]) {
    const userIds = new Set<string>();
    const chatIds = new Set<string>();
    for (const message of rawMessages) {
      const sender = asTdObject(message.sender_id);
      if (sender?.["@type"] === "messageSenderUser") {
        const userId = tdId(sender.user_id);
        if (userId && !this.context.rawUsers.has(userId)) userIds.add(userId);
      } else if (sender?.["@type"] === "messageSenderChat") {
        const chatId = tdId(sender.chat_id);
        if (chatId && !this.context.rawChats.has(chatId)) chatIds.add(chatId);
      }
    }
    await Promise.all([
      ...[...userIds].map(async (userId) => {
        const user = await this.context.request({
          "@type": "getUser",
          user_id: numericId(userId),
        }).catch(() => undefined);
        this.context.upsertUser(user);
      }),
      ...[...chatIds].map(async (chatId) => {
        const chat = await this.context.request({
          "@type": "getChat",
          chat_id: numericId(chatId),
        }).catch(() => undefined);
        this.context.upsertChat(chat);
      }),
    ]);
  }

  async searchChats(query: string, limit = 50) {
    const normalized = query.trim();
    if (!normalized) return;
    const result = await this.context.request({
      "@type": "searchChatsOnServer",
      query: normalized,
      type_filter: null,
      limit: Math.max(1, Math.min(limit, 100)),
    });
    const ids = Array.isArray(result.chat_ids)
      ? result.chat_ids.map(tdId).filter(Boolean)
      : [];
    await Promise.all(ids.map(async (id) => {
      const raw = this.context.rawChats.get(id) ?? await this.context.request({
        "@type": "getChat",
        chat_id: numericId(id),
      });
      this.context.upsertChat(raw);
    }));
  }

  async searchGlobal({
    query,
    filter,
    offset = "",
    limit = 30,
  }: GlobalSearchInput): Promise<GlobalSearchPage> {
    const normalized = query.trim();
    if (!normalized) return { chats: [], messages: [], totalCount: 0 };
    const boundedLimit = Math.max(1, Math.min(limit, 100));
    const filterObject = globalSearchFilterObject(filter);
    const [found, serverChats, publicChats] = await Promise.all([
      this.context.request({
        "@type": "searchMessages",
        chat_list: null,
        query: normalized,
        offset,
        limit: boundedLimit,
        filter: filterObject,
        chat_type_filter: null,
        min_date: 0,
        max_date: 0,
      }),
      offset ? Promise.resolve(undefined) : this.context.request({
        "@type": "searchChatsOnServer",
        query: normalized,
        type_filter: null,
        limit: 50,
      }).catch(() => undefined),
      offset ? Promise.resolve(undefined) : this.context.request({
        "@type": "searchPublicChats",
        query: normalized,
        type_filter: null,
      }).catch(() => undefined),
    ]);
    const rawMessages = asTdObjects(found.messages);
    await this.hydrateMessageSenders(rawMessages);
    const resultChatIds = new Set(
      rawMessages.map((message) => tdId(message.chat_id)).filter(Boolean),
    );
    await Promise.all([...resultChatIds].map(async (chatId) => {
      if (this.context.rawChats.has(chatId)) return;
      this.context.upsertChat(await this.context.request({
        "@type": "getChat",
        chat_id: numericId(chatId),
      }));
    }));
    const messages = rawMessages
      .map((raw) => this.context.mapMessage(raw))
      .filter((message): message is Message => Boolean(message))
      .filter((message) => globalSearchContentMatches(message, filter));
    const uniqueMessages = [...new Map(messages.map((message) => [
      `${message.chatId}:${message.id}`,
      message,
    ])).values()];
    const chatIds = new Set<string>(uniqueMessages.map((message) => message.chatId));
    for (const result of [serverChats, publicChats]) {
      for (const id of Array.isArray(result?.chat_ids) ? result.chat_ids.map(tdId) : []) {
        if (id) chatIds.add(id);
      }
    }
    const chats = (await Promise.all([...chatIds].map(async (chatId) => {
      const raw = this.context.rawChats.get(chatId) ?? await this.context.request({
        "@type": "getChat",
        chat_id: numericId(chatId),
      });
      this.context.upsertChat(raw);
      return this.context.mapChat(raw);
    }))).filter((chat): chat is Chat => Boolean(chat));
    const totalCount = tdNumber(found.total_count);
    return {
      chats,
      messages: uniqueMessages,
      totalCount: filter !== "message" && totalCount !== undefined && totalCount >= 0
        ? totalCount
        : undefined,
      nextOffset: typeof found.next_offset === "string" && found.next_offset
        ? found.next_offset
        : undefined,
    };
  }

  async searchChatMessages(input: ChatMessageSearchInput): Promise<ChatMessageSearchPage> {
    const query = input.query?.trim() ?? "";
    const filter = input.filter ?? "all";
    const limit = Math.max(1, Math.min(input.limit ?? 30, 100));
    let fromMessageId = input.fromMessageId ? numericId(input.fromMessageId) : 0;
    if (!fromMessageId && input.maxDate) {
      try {
        const byDate = await this.context.request({
          "@type": "getChatMessageByDate",
          chat_id: numericId(input.chatId),
          date: input.maxDate,
        });
        fromMessageId = numericId(tdId(byDate.id));
      } catch (error) {
        if (String(error).includes("(404)")) {
          return { messages: [], totalCount: 0, hasMore: false };
        }
        throw error;
      }
    }
    const result = await this.context.request({
      "@type": "searchChatMessages",
      chat_id: numericId(input.chatId),
      topic_id: forumTopicObject(input.topicId),
      query,
      sender_id: messageSenderObject(input.senderId),
      from_message_id: fromMessageId,
      offset: 0,
      limit,
      filter: chatSearchFilterObject(filter),
    });
    const rawMessages = asTdObjects(result.messages);
    await this.hydrateMessageSenders(rawMessages);
    const mappedMessages = rawMessages
      .map((raw) => this.context.mapMessage(raw))
      .filter((message): message is Message => Boolean(message && message.chatId === input.chatId));
    const messages = mappedMessages.filter((message) => (
      (!input.minDate || unixDate(message) >= input.minDate) &&
      (!input.maxDate || unixDate(message) <= input.maxDate)
    ));
    const nextFromMessageId = nextSearchMessageId(result.next_from_message_id, fromMessageId);
    const reachedMinimumDate = Boolean(
      input.minDate && mappedMessages.some((message) => unixDate(message) < input.minDate!),
    );
    const totalCount = tdNumber(result.total_count);
    return {
      messages,
      totalCount: input.minDate || input.maxDate
        ? undefined
        : totalCount !== undefined && totalCount >= 0 ? totalCount : undefined,
      nextFromMessageId: reachedMinimumDate ? undefined : nextFromMessageId,
      hasMore: !reachedMinimumDate && Boolean(nextFromMessageId),
    };
  }

  async searchSharedMedia(input: SharedMediaSearchInput): Promise<SharedMediaPage> {
    const filter = {
      media: "searchMessagesFilterPhotoAndVideo",
      file: "searchMessagesFilterDocument",
      link: "searchMessagesFilterUrl",
      audio: "searchMessagesFilterAudio",
    }[input.category];
    const limit = Math.max(1, Math.min(input.limit ?? 40, 100));
    const fromMessageId = input.fromMessageId ? numericId(input.fromMessageId) : 0;
    const result = await this.context.request({
      "@type": "searchChatMessages",
      chat_id: numericId(input.chatId),
      topic_id: null,
      query: input.query?.trim() ?? "",
      sender_id: null,
      from_message_id: fromMessageId,
      offset: 0,
      limit,
      filter: { "@type": filter },
    });
    const rawMessages = asTdObjects(result.messages);
    const messages = rawMessages.map((raw) => this.context.mapMessage(raw))
      .filter((message): message is Message => Boolean(message && message.chatId === input.chatId));
    this.context.emitMessages(rawMessages);
    const nextFromMessageId = nextSearchMessageId(result.next_from_message_id, fromMessageId);
    return {
      messages,
      totalCount: Math.max(0, tdNumber(result.total_count) ?? messages.length),
      nextFromMessageId: nextFromMessageId || undefined,
      hasMore: Boolean(nextFromMessageId),
    };
  }
}
