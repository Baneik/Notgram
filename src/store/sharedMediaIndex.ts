import { messageExpired } from "../telegram/messageLifecycle";
import { memoryCacheBudget } from "../media/memoryCacheBudget";
import type {
  Message,
  SharedMediaCategory,
  SharedMediaPage,
  SharedMediaSearchInput,
} from "../telegram/types";

const DEFAULT_TTL_MS = 5 * 60_000;
const MAX_MESSAGES_PER_ENTRY = 5_000;

interface SharedMediaCacheEntry extends SharedMediaPage {
  cachedAt: number;
  bytes: number;
  fromStart: boolean;
}

const cacheKey = (chatId: string, category: SharedMediaCategory, query = "") =>
  `${chatId}\u0000${category}\u0000${query.trim().toLocaleLowerCase()}`;

export const mergeSharedMediaMessages = (current: Message[], incoming: Message[]) => [...new Map(
  [...current, ...incoming].map((message) => [message.id, message]),
).values()].sort((left, right) => Date.parse(right.sentAt) - Date.parse(left.sentAt));

export class SharedMediaIndex {
  private entries = new Map<string, SharedMediaCacheEntry>();
  private bytes = 0;
  private messageCount = 0;

  readonly memoryCache = {
    read: () => ({ entries: this.messageCount, bytes: this.bytes }),
    trim: (idleBefore: number) => this.prune(Date.now(), idleBefore),
  };

  constructor(private readonly ttlMs = DEFAULT_TTL_MS, private readonly maxEntries = 100) {}

  clear() {
    this.entries.clear();
    this.bytes = 0;
    this.messageCount = 0;
  }

  private forget(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
    this.messageCount -= entry.messages.length;
  }

  private enforceBudget() {
    while (this.entries.size > this.maxEntries || this.messageCount > MAX_MESSAGES_PER_ENTRY ||
      this.bytes > memoryCacheBudget("sharedMedia")) {
      this.forget(this.entries.keys().next().value!);
    }
  }

  private prune(now: number, idleBefore = -Infinity) {
    for (const [key, entry] of this.entries) {
      if (now - entry.cachedAt > this.ttlMs || entry.cachedAt <= idleBefore) this.forget(key);
    }
    this.enforceBudget();
  }

  read(input: Pick<SharedMediaSearchInput, "chatId" | "category" | "query">, now = Date.now()) {
    this.prune(now);
    const key = cacheKey(input.chatId, input.category, input.query);
    const entry = this.entries.get(key);
    if (!entry || !entry.fromStart || now - entry.cachedAt > this.ttlMs) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { ...entry, messages: structuredClone(entry.messages.filter((message) => !messageExpired(message, now))), cached: true } satisfies SharedMediaPage;
  }

  merge(input: SharedMediaSearchInput, page: SharedMediaPage, reset: boolean, now = Date.now()) {
    this.prune(now);
    const key = cacheKey(input.chatId, input.category, input.query);
    const current = reset ? undefined : this.entries.get(key);
    const mergedMessages = mergeSharedMediaMessages(current?.messages ?? [], page.messages);
    const messages = mergedMessages.slice(0, MAX_MESSAGES_PER_ENTRY);
    const entry: SharedMediaCacheEntry = {
      // Keep a generous bounded result set. Never report the server as exhausted
      // when local capacity trimmed older rows.
      messages,
      totalCount: page.totalCount ?? current?.totalCount,
      nextFromMessageId: mergedMessages.length > messages.length ? messages.at(-1)?.id : page.nextFromMessageId,
      hasMore: page.hasMore || mergedMessages.length > messages.length,
      cachedAt: now,
      // An estimate of retained message data; decoded media belongs to other caches.
      bytes: JSON.stringify(messages).length * 2,
      fromStart: reset || current?.fromStart === true,
    };
    this.forget(key);
    this.entries.set(key, entry);
    this.bytes += entry.bytes;
    this.messageCount += entry.messages.length;
    this.prune(now);
    // The active browser owns the fetched rows independently of the smaller
    // reusable cache. Its server cursor must still describe this actual page.
    return { messages: structuredClone(mergedMessages.filter((message) => !messageExpired(message, now))),
      totalCount: entry.totalCount, nextFromMessageId: page.nextFromMessageId,
      hasMore: page.hasMore, cached: false } satisfies SharedMediaPage;
  }

  findMessage(chatId: string, messageId: string) {
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(`${chatId}\u0000`)) continue;
      const message = entry.messages.find(item => item.chatId === chatId && item.id === messageId);
      if (message && !messageExpired(message)) return message;
    }
  }

  /** Keep only existing search hits. A local archive is no longer a server result. */
  update(messages: readonly Message[], oldMessageId?: string) {
    if (!this.entries.size) return;
    const byChat = new Map<string, Map<string, Message>>();
    for (const message of messages) {
      const updates = byChat.get(message.chatId) ?? new Map<string, Message>();
      if (oldMessageId) updates.set(oldMessageId, message);
      updates.set(message.id, message);
      byChat.set(message.chatId, updates);
    }
    for (const [chatId, updates] of byChat) this.reconcile(chatId, updates);
  }

  remove(chatId: string, messageIds: readonly string[]) {
    this.reconcile(chatId, new Map(messageIds.map(id => [id, undefined])));
  }

  private reconcile(chatId: string, changes: ReadonlyMap<string, Message | undefined>) {
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(`${chatId}\u0000`)) continue;
      let rows: Message[] | undefined;
      let bytes = entry.bytes;
      let reorder = false;
      for (let index = 0; index < entry.messages.length; index++) {
        const row = entry.messages[index];
        const next = changes.has(row.id) ? changes.get(row.id) : row;
        if (row === next) {
          rows?.push(row);
          continue;
        }
        rows ??= entry.messages.slice(0, index);
        if (!next || next.isLocallyDeleted) {
          reorder = true;
        } else {
          rows.push(next);
          reorder ||= next.id !== row.id || next.sentAt !== row.sentAt;
          // File progress normally changes just one row in a large page.
          if (!reorder) bytes += 2 * (JSON.stringify(next).length - JSON.stringify(row).length);
        }
      }
      if (!rows) continue;
      const messages = reorder ? mergeSharedMediaMessages([], rows) : rows;
      if (reorder) bytes = JSON.stringify(messages).length * 2;
      const removed = entry.messages.length - messages.length;
      this.messageCount -= removed;
      this.bytes += bytes - entry.bytes;
      this.entries.set(key, {
        ...entry,
        messages,
        bytes,
        totalCount: entry.totalCount === undefined
          ? undefined
          : Math.max(0, entry.totalCount - removed),
      });
    }
    this.enforceBudget();
  }

  clearChat(chatId: string) {
    for (const key of this.entries.keys()) {
      if (key.startsWith(`${chatId}\u0000`)) this.forget(key);
    }
  }
}
