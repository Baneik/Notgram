import { ReadReceiptPolicyChanged } from "./readReceiptPolicy";
import { LocalReadRecountQueue } from "./localReadRecountQueue";
import { TdSessionSupersededError } from "./tdSession";
import { atReadCursor, compareReadCursors, LocalReadState, readCursor, serverCoversReadCursor, type LocalReadMetadata, type ReadCursor, type ReadCountSource } from "./localReadState";
import type { TelegramEventListener, TelegramTransport } from "./transport";
import type { Chat, ForumTopic, Message, TelegramEvent, TelegramSnapshot } from "./types";

const topicKey = (chatId: string, topicId: string) => JSON.stringify([chatId, topicId]);
const yieldBetweenPages = (signal: AbortSignal) => new Promise<void>(resolve => {
  const finish = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", finish);
    resolve();
  };
  // Leave room for foreground history requests and cancellation between
  // native pages, even when TDLib is serving them from local storage.
  const timer = setTimeout(finish, 40);
  signal.addEventListener("abort", finish);
});
const readCountSignature = (value: ReadCountSource) => JSON.stringify([
  value.unreadCount, value.lastReadInboxMessageId, value.unreadMentionCount, value.unreadReactionCount ?? 0,
]);
const countSignature = (value: ReadCountSource & { updatedAt?: string }) => JSON.stringify([
  value.unreadCount, value.lastReadInboxMessageId, value.unreadMentionCount, value.unreadReactionCount,
  "updatedAt" in value ? value.updatedAt : value.lastMessage?.id,
]);
const resultMethods = new Set<keyof TelegramTransport>([
  "loadMoreChats", "refreshChatMembership", "createPrivateChat", "createChat", "joinChat",
  "loadChatHistory", "loadForumTopicHistory", "getForumTopics", "getForumTopic", "createForumTopic",
  "getMessageContext", "getMessage", "getMessageThread", "getMessageThreadHistory", "getPinnedMessages",
  "searchChatMessages", "searchGlobal", "searchSharedMedia",
]);

export interface LocalReadDependencies {
  metadata: LocalReadMetadata & { flush: () => Promise<void> };
  isBlocked: () => boolean;
  subscribeToBlocking: (onEnabled: () => void) => () => void;
}

/** Projects local reads at the transport boundary; TDLib retains its original state. */
export const withLocalReadState = (
  base: TelegramTransport,
  { metadata, isBlocked: blocked, subscribeToBlocking }: LocalReadDependencies,
  onBlockingEnabled: () => void,
): TelegramTransport => {
  const state = new LocalReadState(metadata);
  const chats = new Map<string, Chat>();
  const topics = new Map<string, ReadCountSource & { chatId: string }>();
  const publishedChatCounts = new Map<string, string>();
  const publishedTopicCounts = new Map<string, string>();
  let generation = 0;
  let accountId: string | undefined;
  let online = false;
  let connection: { listener: TelegramEventListener; settingsOnly: boolean; unsubscribe?: () => void } | undefined;
  const stopConnection = () => {
    online = false;
    generation++;
    connection?.unsubscribe?.();
    connection = undefined;
    recounts.clear();
    chats.clear();
    topics.clear();
    publishedChatCounts.clear();
    publishedTopicCounts.clear();
  };
  const routeRead = async (send: () => Promise<void>, local?: (owner: number) => Promise<void>) => {
    const owner = generation;
    if (!blocked()) {
      try { await send(); return; }
      catch (error) {
        if (!(error instanceof ReadReceiptPolicyChanged) || !blocked()) throw error;
      }
    }
    // A queued request can be retired after the account has already changed.
    if (owner === generation) await local?.(owner);
  };
  const projectTopic = <T extends ReadCountSource>(topic: T) => state.project(topic, topic.id);

  const publish = (chatId: string) => {
    const listener = connection?.listener;
    const chat = chats.get(chatId);
    if (chat) {
      const projected = state.project(chat);
      const signature = readCountSignature(projected);
      if (publishedChatCounts.get(chatId) !== signature) {
        publishedChatCounts.set(chatId, signature);
        listener?.({ type: "chat.upsert", chat: projected });
      }
    }
    for (const topic of topics.values()) {
      if (topic.chatId !== chatId) continue;
      const effective = projectTopic(topic);
      const key = topicKey(chatId, topic.id);
      const signature = readCountSignature(effective);
      if (publishedTopicCounts.get(key) === signature) continue;
      publishedTopicCounts.set(key, signature);
      // A local projection is already complete; fetching topics again feeds its
      // reply hydration back into recounting and can keep the cycle alive.
      listener?.({ type: "forumTopics.changed", chatId, source: "local", topic: { id: effective.id,
        lastReadInboxMessageId: effective.lastReadInboxMessageId,
        unreadCount: effective.unreadCount,
        unreadMentionCount: effective.unreadMentionCount, unreadReactionCount: effective.unreadReactionCount ?? 0 } });
    }
  };
  const persist = async () => { state.save(); await metadata.flush(); };
  const schedule = (chatId: string) => {
    if (online && connection && !connection.settingsOnly && chats.has(chatId) && state.has(chatId)) {
      recounts.schedule(chatId);
    }
  };
  const scheduleObservedChats = () => {
    if (!state.hasAny()) return;
    for (const chatId of chats.keys()) schedule(chatId);
  };
  const recounts = new LocalReadRecountQueue(async (chatId, signal) => {
    const chat = chats.get(chatId);
    const rootRecord = state.get(chatId);
    if (!chat || !rootRecord) return;
    const scopes = state.scopes(chatId);
    // A complete pass is committed atomically. Partial/failed pages never claim a count.
    const counts = new Map(scopes.map(record => [record.topicId, { unread: 0, mention: 0, reaction: 0 }]));
    const scan = async (filter?: "mention" | "reaction") => {
      let from: string | undefined;
      const seen = new Set<string>();
      let stop = false;
      while (!signal.aborted && !stop) {
        const page = await base.loadReadStatePage(chatId, undefined, from, filter);
        if (signal.aborted) return false;
        let progress = false;
        for (const message of page.messages) {
          if (seen.has(message.id)) continue;
          progress = true;
          seen.add(message.id);
          if (filter) {
            const unread = filter === "mention" ? message.containsUnreadMention && !state.mentionRead(message)
              : message.containsUnreadReaction && !state.reactionRead(message);
            if (unread) {
              const root = counts.get(undefined)!;
              root[filter]++;
              const topic = message.topicId ? counts.get(message.topicId) : undefined;
              if (topic) topic[filter]++;
            }
            continue;
          }
          const serverRead = chat.lastReadInboxMessageId && atReadCursor(message, { id: chat.lastReadInboxMessageId, sentAt: "" });
          const globalRead = atReadCursor(message, rootRecord.through);
          if (serverRead || globalRead) { stop = true; continue; }
          const topic = message.topicId ? topics.get(topicKey(chatId, message.topicId)) : undefined;
          const topicServerRead = topic?.lastReadInboxMessageId && atReadCursor(message, { id: topic.lastReadInboxMessageId, sentAt: "" });
          if (!message.outgoing && !message.isLocallyDeleted && !state.isRead(message) && !topicServerRead) {
            counts.get(undefined)!.unread++;
            const topicCount = message.topicId ? counts.get(message.topicId) : undefined;
            if (topicCount) topicCount.unread++;
          }
        }
        if (stop || !page.hasMore) return true;
        if (!progress || !page.nextFromMessageId || page.nextFromMessageId === from) throw new Error("Reading state pagination stalled");
        from = page.nextFromMessageId;
        await yieldBetweenPages(signal);
      }
      return !signal.aborted;
    };
    // Once the server covers the only local cursor, project() already uses
    // its count. Topic overrides and attention filters remain independent.
    const history = state.hasReads(chatId) && !(scopes.length === 1 &&
      serverCoversReadCursor(chat.lastReadInboxMessageId, rootRecord.through));
    if (history && chat.unreadCount > 0 && !await scan()) return;
    const mentions = Boolean(rootRecord.mentions?.length);
    const reactions = Boolean(rootRecord.reactions?.length);
    if (mentions && chat.unreadMentionCount > 0 && !await scan("mention")) return;
    if (reactions && (chat.unreadReactionCount ?? 0) > 0 && !await scan("reaction")) return;
    if (signal.aborted) return;
    for (const record of scopes) {
      const count = counts.get(record.topicId)!;
      if (history) record.unreadCount = count.unread;
      if (mentions) record.mentionCount = count.mention;
      else delete record.mentionCount;
      if (reactions) record.reactionCount = count.reaction;
      else delete record.reactionCount;
    }
    await persist();
    if (!signal.aborted) publish(chatId);
  });
  const observeChat = (chat: Chat) => {
    const old = chats.get(chat.id);
    chats.set(chat.id, chat);
    const root = state.get(chat.id);
    if (root && chat.unreadMentionCount === 0) { root.mentions = []; delete root.mentionCount; }
    if (root && (chat.unreadReactionCount ?? 0) === 0) { root.reactions = []; delete root.reactionCount; }
    if (!old || countSignature(old) !== countSignature(chat)) schedule(chat.id);
    const projected = state.project(chat);
    publishedChatCounts.set(chat.id, readCountSignature(projected));
    return projected;
  };
  const observeTopic = (topic: ForumTopic) => {
    const key = topicKey(topic.chatId, topic.id);
    const old = topics.get(key);
    topics.set(key, { id: topic.id, chatId: topic.chatId, unreadCount: topic.unreadCount,
      unreadMentionCount: topic.unreadMentionCount, unreadReactionCount: topic.unreadReactionCount,
      lastReadInboxMessageId: topic.lastReadInboxMessageId,
      lastMessage: topic.lastMessage ? readCursor(topic.lastMessage) : undefined });
    if (state.has(topic.chatId)) state.ensure(topic.chatId, topic.id);
    if (!old || countSignature(old) !== countSignature(topic)) schedule(topic.chatId);
    const projected = projectTopic(topic);
    publishedTopicCounts.set(key, readCountSignature(projected));
    return projected;
  };
  const projectMessage = (message: Message) => state.projectMessage(message);
  const mapResult = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(mapResult);
    if (!value || typeof value !== "object") return value;
    if ("chatId" in value && "content" in value && "id" in value) return projectMessage(value as Message);
    if ("isGeneral" in value && "unreadCount" in value) return observeTopic(value as ForumTopic);
    if ("avatar" in value && "unreadCount" in value) return observeChat(value as Chat);
    const result = { ...value } as Record<string, unknown>;
    for (const key of ["chat", "chats", "messages", "topics", "lastMessage"]) if (key in result) result[key] = mapResult(result[key]);
    return result;
  };
  const receive = (event: TelegramEvent) => {
    const listener = connection?.listener;
    if (event.type === "connection.changed") {
      online = event.status === "online";
      // Let the Store reset the transport's sync cursors before the first new page.
      if (online) scheduleObservedChats();
      else recounts.clear();
    }
    if (event.type === "chat.upsert") { listener?.({ ...event, chat: observeChat(event.chat) }); return; }
    if (event.type === "chats.upserted") { listener?.({ ...event, chats: event.chats.map(observeChat) }); return; }
    if (event.type === "message.upsert" || event.type === "message.replace") {
      schedule(event.message.chatId);
      const alreadyRead = state.isRead(event.message);
      listener?.({ ...event, message: projectMessage(event.message),
        ...(event.type === "message.upsert" && alreadyRead ? { animateEntrance: false } : {}) });
      return;
    }
    if (event.type === "messages.upserted") {
      listener?.({ ...event, messages: event.messages.map(projectMessage) }); return;
    }
    if (event.type === "message.remove") schedule(event.chatId);
    if (event.type === "chat.migrated") {
      recounts.discard(event.fromChatId);
      chats.delete(event.fromChatId);
      publishedChatCounts.delete(event.fromChatId);
      for (const [key, topic] of topics) {
        if (topic.chatId !== event.fromChatId) continue;
        topics.delete(key);
        publishedTopicCounts.delete(key);
      }
      state.migrateChat(event.fromChatId, event.toChatId);
      schedule(event.toChatId);
    }
    if (event.type === "forumTopics.changed" && event.topic) {
      const key = topicKey(event.chatId, event.topic.id);
      const old = topics.get(key);
      if (old) topics.set(key, { ...old, ...event.topic });
      // A cached topic can receive an update before its raw metadata has loaded.
      const effective = projectTopic({ unreadCount: 0, unreadMentionCount: 0,
        ...old, ...event.topic, chatId: event.chatId });
      if (old) publishedTopicCounts.set(key, readCountSignature(effective));
      const topic = { ...event.topic };
      if ("lastReadInboxMessageId" in topic) topic.lastReadInboxMessageId = effective.lastReadInboxMessageId;
      if ("unreadCount" in topic) topic.unreadCount = effective.unreadCount;
      if ("unreadMentionCount" in topic) topic.unreadMentionCount = effective.unreadMentionCount;
      if ("unreadReactionCount" in topic) topic.unreadReactionCount = effective.unreadReactionCount;
      listener?.({ ...event, topic });
      schedule(event.chatId);
      return;
    }
    listener?.(event);
  };
  const loadAccount = (nextAccountId: string) => {
    stopConnection();
    state.load(nextAccountId);
    accountId = nextAccountId;
  };
  const commitRead = async (chatId: string) => {
    const owner = generation;
    recounts.invalidate(chatId);
    await persist();
    if (owner !== generation) return;
    publish(chatId);
    schedule(chatId);
  };
  const localRead = async (chatId: string, cursor: ReadCursor, topicId?: string) => {
    const chat = chats.get(chatId);
    const topic = topicId ? topics.get(topicKey(chatId, topicId)) : undefined;
    const previous = topic ? projectTopic(topic).unreadCount : chat ? state.project(chat).unreadCount : 0;
    state.read(chatId, cursor, topicId);
    if (!topicId) for (const record of state.scopes(chatId)) record.unreadCount = 0;
    const root = state.ensure(chatId);
    root.unreadCount = topicId ? Math.max(0, (chat ? state.project(chat).unreadCount : 0) - previous) : 0;
    await commitRead(chatId);
  };
  const acknowledge = async (chatId: string, ids: string[], reactionsOnly = false) => {
    const owner = generation;
    const messages = await Promise.all([...new Set(ids)].map(id => base.getMessage(chatId, id)));
    if (owner !== generation) return;
    for (const message of messages) {
      if (!message || message.chatId !== chatId) continue;
      state.acknowledge(message, reactionsOnly);
      connection?.listener({ type: "message.upsert", message: projectMessage(message) });
    }
    const root = state.ensure(chatId);
    const chat = chats.get(chatId);
    root.mentionCount = Math.max(0, (chat?.unreadMentionCount ?? 0) - (root.mentions?.length ?? 0));
    root.reactionCount = Math.max(0, (chat?.unreadReactionCount ?? 0) - (root.reactions?.length ?? 0));
    await commitRead(chatId);
  };
  const overrides: Partial<TelegramTransport> = {
    usesLocalReadState: chatId => blocked() || state.has(chatId),
    getAccountState: async () => {
      const account = await base.getAccountState();
      if (accountId !== account.activeAccountId) loadAccount(account.activeAccountId);
      return account;
    },
    selectAccount: async nextAccountId => {
      await metadata.flush();
      const account = await base.selectAccount(nextAccountId);
      loadAccount(account.activeAccountId);
      return account;
    },
    removeAccount: async removedId => {
      // Startup can resume a pending cleanup before getAccountState loads the shared records.
      if (accountId === undefined) state.load(removedId);
      state.removeAccount(removedId);
      await metadata.flush();
      return base.removeAccount(removedId);
    },
    loadCachedSnapshot: async () => {
      const snapshot = await base.loadCachedSnapshot();
      if (!snapshot) return undefined;
      // Cache counts are already projected; never feed them back as raw server counts.
      return { ...snapshot, chats: snapshot.chats.map(chat => state.project(chat)),
        messages: snapshot.messages.map(projectMessage),
        forumTopics: snapshot.forumTopics?.map(entry => ({ ...entry, topics: entry.topics.map(projectTopic) })) };
    },
    connect: async (nextListener, options) => {
      if (connection) stopConnection();
      const settingsOnly = options?.settingsOnly === true;
      const current = {
        listener: nextListener, settingsOnly,
        unsubscribe: settingsOnly ? undefined : subscribeToBlocking(onBlockingEnabled),
      };
      connection = current;
      try {
        const snapshot = await base.connect(event => {
          if (connection === current) receive(event);
        }, options);
        if (connection !== current) throw new TdSessionSupersededError();
        return mapResult(snapshot) as TelegramSnapshot;
      } catch (error) {
        if (connection === current) stopConnection();
        throw error;
      }
    },
    disconnect: async () => {
      stopConnection();
      await metadata.flush();
      await base.disconnect();
    },
    resetSyncState: () => {
      recounts.clear();
      base.resetSyncState();
      scheduleObservedChats();
    },
    markChatRead: chatId => routeRead(() => base.markChatRead(chatId), async owner => {
      const page = await base.loadReadStatePage(chatId);
      if (owner !== generation) return;
      const latest = page.messages.reduce<Message | undefined>((last, message) => !last || compareReadCursors(readCursor(message), readCursor(last)) > 0 ? message : last, undefined);
      if (latest) await localRead(chatId, readCursor(latest));
    }),
    markForumTopicRead: (chatId, topicId, messageId) => routeRead(() => base.markForumTopicRead(chatId, topicId, messageId), async owner => {
      // The switch can be enabled after topics were loaded without local projection.
      if (!topics.has(topicKey(chatId, topicId))) {
        const topic = await base.getForumTopic(chatId, topicId);
        if (owner !== generation) return;
        if (topic) observeTopic(topic);
      }
      const message = await base.getMessage(chatId, messageId);
      if (owner === generation && message?.chatId === chatId && message.topicId === topicId) await localRead(chatId, readCursor(message), topicId);
    }),
    markMessageThreadRead: (chatId, ids) => routeRead(
      () => base.markMessageThreadRead(chatId, ids), () => acknowledge(chatId, ids)),
    // force_read=false still reads ChatHistory in TDLib. Keep openChat subscription separately.
    viewChannelMessages: (chatId, ids) => routeRead(() => base.viewChannelMessages(chatId, ids)),
    markMessageAttentionRead: (chatId, ids) => routeRead(
      () => base.markMessageAttentionRead(chatId, ids), () => acknowledge(chatId, ids)),
    markAllChatReactionsRead: chatId => routeRead(() => base.markAllChatReactionsRead(chatId), async owner => {
      let from: string | undefined;
      do {
        const page = await base.loadReadStatePage(chatId, undefined, from, "reaction");
        if (owner !== generation) return;
        for (const message of page.messages) {
          state.acknowledge(message, true);
          connection?.listener({ type: "message.upsert", message: projectMessage(message) });
        }
        if (!page.hasMore) break;
        if (!page.nextFromMessageId || page.nextFromMessageId === from) throw new Error("Reaction pagination stalled");
        from = page.nextFromMessageId;
      } while (owner === generation);
      state.ensure(chatId).reactionCount = 0;
      for (const record of state.scopes(chatId)) record.reactionCount = 0;
      await commitRead(chatId);
    }),
  };
  return new Proxy(base, {
    get(target, key) {
      const override = Reflect.get(overrides, key);
      if (override) return override;
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (resultMethods.has(key as keyof TelegramTransport)) return (...args: unknown[]) => {
        const owner = generation;
        const result = value.apply(target, args);
        // Preserve the ordinary transport's completion timing while the feature is unused.
        if (!blocked() && !state.hasAny()) return result;
        // Projection also records raw chats and topics for later local read events.
        return Promise.resolve(result).then(value => owner === generation ? mapResult(value) : value);
      };
      return value.bind(target);
    },
  });
};
