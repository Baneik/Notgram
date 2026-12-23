import type { ChatDraft, Message, MessageThreadReference } from "./types";

// These keys are persisted inside an account's snapshot. Keep the account
// boundary outside the key, and never derive the linked group from a post key.
const TOPIC = ":topic:";
const DISCUSSION = ":discussion:";

export const historyScopeKey = (chatId: string, topicId?: string) =>
  topicId ? chatId + TOPIC + topicId : chatId;

export const discussionDraftKey = (channelId: string, postId: string) =>
  channelId + DISCUSSION + postId;

export const discussionHistoryKey = (post: Pick<Message, "chatId" | "id">) =>
  `${post.chatId}:${post.id}`;

export interface DiscussionTarget {
  draftKey: string;
  replyChatId: string;
  replyMessageId?: string;
}

export const discussionTarget = (
  post: Pick<Message, "chatId" | "id">,
  thread?: MessageThreadReference,
): DiscussionTarget => ({
  draftKey: discussionDraftKey(post.chatId, post.id),
  // The post owns the draft even before TDLib resolves the linked chat and root.
  replyChatId: thread?.chatId ?? post.chatId,
  replyMessageId: thread?.messageId,
});

export const draftKeyFor = (draft: ChatDraft) =>
  draft.localKey ?? historyScopeKey(draft.chatId, draft.topicId);

export function parseConversationKey(key: string) {
  const discussion = key.indexOf(DISCUSSION);
  if (discussion >= 0) return {
    kind: "discussion" as const,
    channelId: key.slice(0, discussion),
    postId: key.slice(discussion + DISCUSSION.length),
  };
  const topic = key.indexOf(TOPIC);
  if (topic >= 0) return {
    kind: "topic" as const,
    chatId: key.slice(0, topic),
    topicId: key.slice(topic + TOPIC.length),
  };
  return { kind: "chat" as const, chatId: key };
}

export const isTopicKeyForChat = (key: string, chatId: string) => key.startsWith(chatId + TOPIC);

export const migrateChatKey = (key: string, fromChatId: string, toChatId: string) => {
  const target = parseConversationKey(key);
  if (target.kind === "discussion" || target.chatId !== fromChatId) return key;
  return historyScopeKey(toChatId, target.topicId);
};
