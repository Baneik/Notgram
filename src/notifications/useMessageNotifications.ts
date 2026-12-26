import { useEffect } from "react";
import { telegramStore, useTelegramStore } from "../store/telegramStore";
import { preferencesStore } from "../store/preferencesStore";
import { localUserBlocksStore } from "../store/localUserBlocks";
import { messageContentText } from "../telegram/messageContent";
import { senderNameForMessage } from "../telegram/messageSender";
import type { Message } from "../telegram/types";
import { messageMatchesAdBlockingRules } from "../utils/adBlocking";
import { showDesktopNotification } from "./desktopNotifications";
import {
  MessageNotificationStreamTracker,
  isMessageStreaming,
  isMessageConversationMuted,
  isMessageInActiveConversation,
  notificationPresentation,
  shouldNotifyMessage,
} from "./messageNotificationPolicy";

export function useMessageNotifications() {
  const subscribeMessageChanges = useTelegramStore((state) => state.subscribeMessageChanges);
  useEffect(() => {
    // TDLib can replay updateNewMessage records during bootstrap. Only updates sent around this
    // application session are eligible for desktop notification presentation.
    const notBeforeMs = Date.now() - 10_000;
    let disposed = false;
    const streamTracker = new MessageNotificationStreamTracker();
    const notifyMessage = async (message: Message) => {
      const receivedState = telegramStore.getState();
      const accountId = receivedState.activeAccountId;
      const receivedChat = receivedState.chats.get(message.chatId);
      // Reject ineligible messages before doing any network work. Topic overrides
      // and topic read cursors are checked again once their settings are known.
      if (!shouldNotifyMessage({
        chatKind: receivedChat?.kind,
        isMember: receivedChat?.isMember,
        outgoing: message.outgoing,
        notificationsEnabled: preferencesStore.getState().notificationsEnabled,
        muted: !message.topicId && (receivedChat?.muted ?? false),
        activeConversation: isMessageInActiveConversation({
          messageChatId: message.chatId, messageTopicId: message.topicId,
          activeChatId: receivedState.activeChatId, activeTopicId: receivedState.activeTopicId,
          forum: receivedChat?.isForum ?? Boolean(message.topicId),
        }),
        appVisible: document.visibilityState === "visible",
        messageId: message.id, sentAt: message.sentAt,
        lastReadInboxMessageId: message.topicId ? undefined : receivedChat?.lastReadInboxMessageId,
        notBeforeMs, streaming: isMessageStreaming(message),
      })) return;
      let topic = message.topicId
        ? receivedState.forumTopics.get(message.chatId)?.find(({ id }) => id === message.topicId)
        : undefined;
      if (message.topicId) {
        topic = await receivedState.resolveForumTopic(message.chatId, message.topicId) ?? topic;
      }
      if (disposed || receivedState.messageActionSignal.aborted) return;
      // A missing topic means its notification settings are unknown. Suppress instead of
      // leaking an alert from a topic that may be muted.
      if (message.topicId && !topic) return;
      const state = telegramStore.getState();
      if (state.activeAccountId !== accountId) return;
      const preferences = preferencesStore.getState();
      const chat = state.chats.get(message.chatId);
      if (messageMatchesAdBlockingRules(message, {
        enabled: preferences.adBlockingEnabled,
        customEnabled: preferences.customAdBlockingEnabled,
        keywords: preferences.adBlockKeywords,
        regexRules: preferences.adBlockRegexRules,
      })) return;
      if (
        localUserBlocksStore.getState().users.some((user) =>
          user.accountId === accountId && user.userId === message.senderId &&
          (chat?.kind === "group" || user.mode === "hide")
        )
      ) return;
      if (!shouldNotifyMessage({
        chatKind: chat?.kind,
        isMember: chat?.isMember,
        outgoing: message.outgoing,
        notificationsEnabled: preferences.notificationsEnabled,
        muted: isMessageConversationMuted({
          chatMuted: chat?.muted ?? false,
          topic,
        }),
        activeConversation: isMessageInActiveConversation({
          messageChatId: message.chatId,
          messageTopicId: message.topicId,
          activeChatId: state.activeChatId,
          activeTopicId: state.activeTopicId,
          forum: chat?.isForum ?? Boolean(message.topicId),
        }),
        appVisible: document.visibilityState === "visible",
        messageId: message.id,
        sentAt: message.sentAt,
        lastReadInboxMessageId: topic?.lastReadInboxMessageId ?? chat?.lastReadInboxMessageId,
        notBeforeMs,
        streaming: isMessageStreaming(message),
      })) return;
      const includeSender = chat?.kind === "group" || chat?.isForum === true;
      const presentation = notificationPresentation({
        showPreview: preferences.notificationPreview && !message.isEphemeral,
        chatTitle: chat?.title,
        topicTitle: topic?.name,
        senderName: includeSender && chat
          ? senderNameForMessage(message, state.users, chat, state.chats)
          : undefined,
        messageText: messageContentText(message.content),
      });
      void showDesktopNotification({
        ...presentation,
        avatar: preferences.notificationPreview && chat
          ? {
              label: chat.avatar.label,
              color: chat.avatar.color,
              imagePath: chat.avatar.imagePath,
            }
          : { label: "N", color: "#4e86b0" },
        sound: preferences.notificationSound,
        themeId: preferences.themeId,
        reduceMotion: preferences.effectiveReduceMotion,
        route: {
          accountId,
          chatId: message.chatId,
          messageId: message.id,
          topicId: message.topicId,
        },
      });
    };
    const unsubscribe = subscribeMessageChanges((event) => {
      if (event.type === "reset") {
        streamTracker.reset();
        return;
      }
      const accountId = telegramStore.getState().activeAccountId;
      if (event.type === "remove" || event.type === "evict") {
        streamTracker.remove(accountId, event.chatId, event.messageIds);
        return;
      }
      if (event.type !== "upsert") return;
      const liveMessageIds = new Set(event.liveMessages.map((message) =>
        `${message.chatId}:${message.id}`
      ));
      for (const message of event.liveMessages) {
        if (streamTracker.consume(accountId, message, true)) void notifyMessage(message);
      }
      for (const message of event.messages) {
        if (liveMessageIds.has(`${message.chatId}:${message.id}`)) continue;
        if (streamTracker.consume(accountId, message, false)) void notifyMessage(message);
      }
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [subscribeMessageChanges]);
}
