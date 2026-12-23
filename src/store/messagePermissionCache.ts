import type { Chat, Message, MessagePermissions } from "../telegram/types";
import { chatMessagePermissionRevision, messagePermissionRevision } from "../utils/messagePermissionRevision";

interface Dependencies {
  accountId: () => string;
  chat: (chatId: string) => Chat | undefined;
  target: (chatId: string, messageId: string) => Message | undefined;
  request: (chatId: string, messageId: string) => Promise<MessagePermissions>;
  commit: (message: Message, permissions: MessagePermissions) => void;
  reportError: (error: unknown) => void;
}

type Entry = { chatId: string; revision: string };
type Cached = Entry & { permissions: MessagePermissions; expiresAt: number };
type Pending = Entry & { consumers: Set<symbol>; promise: Promise<MessagePermissions> };

// One instance per workspace. A reset retires requests even when the same
// account survives a failed switch or immediately opens the same message.
export function createMessagePermissionCache(deps: Dependencies) {
  const keyFor = (chatId: string, messageId: string) => JSON.stringify([deps.accountId(), chatId, messageId]);
  const cache = new Map<string, Cached>();
  const pending = new Map<string, Pending>();
  const revision = (message: Message) =>
    `${chatMessagePermissionRevision(deps.chat(message.chatId))}:${messagePermissionRevision(message)}`;

  const cached = (message: Message) => {
    const entry = cache.get(keyFor(message.chatId, message.id));
    return entry && entry.expiresAt > Date.now() && entry.revision === revision(message)
      ? entry.permissions : undefined;
  };

  function invalidate(chatId: string, messageId: string) {
    const key = keyFor(chatId, messageId);
    cache.delete(key);
    pending.delete(key);
  }

  function applyChatChanges(previous: Map<string, Chat>, incoming: Chat[], messages: Map<string, Message[]>) {
    const changed = new Set(incoming.filter(chat =>
      chatMessagePermissionRevision(previous.get(chat.id)) !== chatMessagePermissionRevision(chat)
    ).map(chat => chat.id));
    if (!changed.size) return messages;
    // Shared media can have permissions without a row in the history window.
    for (const entries of [cache, pending]) {
      for (const [key, entry] of entries) if (changed.has(entry.chatId)) entries.delete(key);
    }
    let next = messages;
    for (const chatId of changed) {
      const history = messages.get(chatId);
      if (!history?.some(message => message.permissions)) continue;
      if (next === messages) next = new Map(messages);
      next.set(chatId, history.map(message => message.permissions ? { ...message, permissions: undefined } : message));
    }
    return next;
  }

  async function load(message: Message, force = false, signal?: AbortSignal) {
    if (signal?.aborted) return;
    const hit = !force && cached(message);
    if (hit) {
      deps.commit(message, hit);
      return hit;
    }
    const { chatId, id } = message;
    const key = keyFor(chatId, id);
    const version = revision(message);
    let request = pending.get(key);
    if (!request || request.revision !== version) {
      request = { chatId, revision: version, consumers: new Set(), promise: deps.request(chatId, id) };
      pending.set(key, request);
    }
    const consumer = Symbol();
    request.consumers.add(consumer);
    const release = () => {
      request.consumers.delete(consumer);
      if (!request.consumers.size && pending.get(key) === request) pending.delete(key);
    };
    signal?.addEventListener("abort", release, { once: true });
    const current = () => {
      if (signal?.aborted || pending.get(key) !== request || keyFor(chatId, id) !== key) return;
      const latest = deps.target(chatId, id);
      return latest && revision(latest) === version ? latest : undefined;
    };
    try {
      const permissions = await request.promise;
      const latest = current();
      if (!latest) return;
      cache.delete(key);
      cache.set(key, { chatId, revision: version, permissions, expiresAt: Date.now() + 60_000 });
      if (cache.size > 512) cache.delete(cache.keys().next().value!);
      deps.commit(latest, permissions);
      return permissions;
    } catch (error) {
      if (current()) deps.reportError(error);
      return undefined;
    } finally {
      signal?.removeEventListener("abort", release);
      release();
    }
  }

  function reset() {
    cache.clear();
    pending.clear();
  }

  return { load, revision, cached, invalidate, applyChatChanges, reset };
}
