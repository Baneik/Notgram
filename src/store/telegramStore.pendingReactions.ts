import type { Message } from "../telegram/types";
import { findIndexedMessage, replaceIndexedMessages, withEmojiReaction } from "./telegramStore.messages";

interface PendingReactions {
  chatId: string;
  messageId: string;
  confirmed: Message["interaction"];
  visible: Message["interaction"];
  changes: Array<{ emoji: string; chosen: boolean; senderId?: string }>;
}

// A replacement reaction list belongs to a server update. Edits, file updates
// and counters may replace the message while retaining our list.
const confirmedMessage = (message: Message, pending: PendingReactions) => {
  if (message.interaction?.reactions !== pending.visible?.reactions) return message;
  const interaction = message.interaction && message.interaction !== pending.visible
    ? { ...message.interaction, reactions: pending.confirmed?.reactions ?? [] }
    : pending.confirmed;
  return { ...message, interaction };
};

export const createPendingReactions = () => {
  const pending = new Map<string, PendingReactions>();

  const begin = (message: Message, emoji: string, chosen: boolean, senderId?: string) => {
    const optimistic = withEmojiReaction(message, emoji, chosen, senderId);
    if (optimistic === message) return;
    const key = JSON.stringify([message.chatId, message.id]);
    let entry = pending.get(key);
    if (!entry || entry.visible?.reactions !== message.interaction?.reactions) {
      entry = {
        chatId: message.chatId, messageId: message.id, confirmed: message.interaction,
        visible: message.interaction, changes: [],
      };
      pending.set(key, entry);
    }
    const change = { emoji, chosen, senderId };
    entry.changes.push(change);
    entry.visible = optimistic.interaction;

    const finish = (accepted: boolean) => {
      const index = entry.changes.indexOf(change);
      if (pending.get(key) !== entry || index < 0) return false;
      // Only a confirmed toggle supersedes older requests for the same emoji.
      // An earlier success is still the rollback target for a later failure.
      entry.changes.splice(index, 1);
      if (accepted) entry.changes = entry.changes.filter((item, i) => i >= index || item.emoji !== emoji);
      if (!entry.changes.length) pending.delete(key);
      return accepted || !entry.changes.some((item, i) => i >= index && item.emoji === emoji);
    };
    return {
      optimistic,
      commit() {
        if (!finish(true)) return false;
        if (entry.changes.length) {
          entry.confirmed = withEmojiReaction({ ...message, interaction: entry.confirmed }, emoji, chosen, senderId).interaction;
        }
        return true;
      },
      rollback(current: Message | undefined) {
        if (!finish(false) || !current) return;
        let next = confirmedMessage(current, entry);
        if (next === current) return;
        // Keep any newer counters as the baseline for the remaining requests.
        entry.confirmed = next.interaction;
        for (const intent of entry.changes) {
          next = withEmojiReaction(next, intent.emoji, intent.chosen, intent.senderId);
        }
        entry.visible = next.interaction;
        return next;
      },
    };
  };

  const confirmedMessages = (messages: Map<string, Message[]>) => {
    let result = messages;
    for (const entry of pending.values()) {
      const history = result.get(entry.chatId);
      const current = history && findIndexedMessage(history, entry.messageId);
      if (!history || !current) continue;
      const confirmed = confirmedMessage(current, entry);
      if (confirmed === current) continue;
      if (result === messages) result = new Map(messages);
      result.set(entry.chatId, replaceIndexedMessages(history, new Map([[current.id, confirmed]])));
    }
    return result;
  };

  return { begin, confirmedMessages, reset: () => pending.clear() };
};
