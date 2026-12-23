import { currentLanguage, translate } from "../i18n";
import { messageContentText } from "../telegram/messageContent";
import { messageCanBeSaved } from "../telegram/messageLifecycle";
import { replyTargetMessage } from "../telegram/messageReplyTarget";
import type { Chat, Message, User } from "../telegram/types";

const copyTimestamp = (date: Date) => new Intl.DateTimeFormat(currentLanguage(), {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);

const senderNameForCopy = (
  message: Message,
  users: ReadonlyMap<string, User>,
  chat: Chat,
  chats: ReadonlyMap<string, Chat>,
) => {
  const userName = users.get(message.senderId)?.displayName;
  if (userName) return userName;
  if (message.outgoing) return translate("你");
  if (message.senderId.startsWith("chat:")) {
    return chats.get(message.senderId.slice("chat:".length))?.title ?? translate("Telegram 用户");
  }
  return chat.kind === "direct" ? chat.title : translate("Telegram 用户");
};

const quoteLines = (text: string) => text.split(/\r?\n/).map((line) => `> ${line}`);

/** Formats selected messages in a compact, readable transcript style. */
export const formatSelectedMessages = (
  messages: Message[],
  users: ReadonlyMap<string, User>,
  chat: Chat,
  chats: ReadonlyMap<string, Chat> = new Map(),
  messagesById: ReadonlyMap<string, Message> = new Map(messages.map((message) => [message.id, message])),
) => {
  return messages.map((message) => {
    const reply = message.replyTo?.kind === "message" ? message.replyTo : undefined;
    const target = replyTargetMessage(message, messagesById);
    const replyAuthor = target
      ? senderNameForCopy(target, users, chat, chats)
      : reply?.outgoing ? translate("你") : undefined;
    const prefix = translate("[{{value0}}] {{value1}}{{value2}}:", {
      value0: copyTimestamp(new Date(message.sentAt)),
      value1: senderNameForCopy(message, users, chat, chats),
      value2: replyAuthor ? translate(" 回复 {{value0}}", { value0: replyAuthor }) : "",
    });
    const lines = [prefix];
    const quote = reply?.quote?.trim() || (target && messageCanBeSaved(target)
      ? messageContentText(target.content).trim()
      : undefined);
    if (quote) lines.push(...quoteLines(quote));
    const body = messageContentText(message.content).trim();
    if (body) {
      if (quote) lines.push(body);
      else return `${prefix}  ${body}`;
    }
    return lines.join("\n");
  }).join("\n");
};
