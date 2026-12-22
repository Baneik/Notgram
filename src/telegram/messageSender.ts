import { translate } from "../i18n";
import type { Chat, Message, User } from "./types";

export const senderChatId = (senderId: string) =>
  senderId.startsWith("chat:") ? senderId.slice("chat:".length) : undefined;

export const senderNameForMessage = (
  message: Pick<Message, "senderId" | "outgoing">,
  users: ReadonlyMap<string, Pick<User, "displayName">>,
  chat: Pick<Chat, "kind" | "title">,
  chats?: ReadonlyMap<string, Pick<Chat, "title">>,
) => {
  const knownUserName = users.get(message.senderId)?.displayName;
  if (message.outgoing) return knownUserName || translate("你");
  const senderChat = senderChatId(message.senderId);
  return knownUserName ??
    (senderChat ? chats?.get(senderChat)?.title : undefined) ??
    (chat.kind === "direct" ? chat.title : translate("Telegram 用户"));
};
