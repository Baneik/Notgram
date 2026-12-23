import { useEffect, useEffectEvent } from "react";
import { flushSync } from "react-dom";
import type { ConversationScrollRequestInput } from "../hooks/useConversationScroll";
import { translate } from "../i18n";
import { historyScopeKey } from "../store/conversationHistory";
import { telegramStore, useTelegramStore } from "../store/telegramStore";
import { FORUM_ALL_TOPIC_ID } from "../telegram/types";
import { listenForDesktopNotificationOpen, type DesktopNotificationRoute } from "./desktopNotifications";
import {
  clearPendingNotificationRoute,
  readPendingNotificationRoute,
  savePendingNotificationRoute,
} from "./notificationRouting";

interface NotificationNavigation {
  beginNavigation: () => () => boolean;
  prepareConversationSwitch: (identity: string) => void;
  issueConversationScrollRequest: (request: ConversationScrollRequestInput) => void;
  closeSearch: () => void;
  showChat: (chatId: string, topicId?: string) => void;
}

export function useNotificationRouting({
  beginNavigation, prepareConversationSwitch, issueConversationScrollRequest, closeSearch, showChat,
}: NotificationNavigation) {
  const activeAccountId = useTelegramStore(state => state.activeAccountId);
  const ready = useTelegramStore(state => state.chatListReady && state.authorization.kind === "ready");

  // Keep one native registration even when the current search or navigation stack changes.
  const openNotificationRoute = useEffectEvent(async (route: DesktopNotificationRoute) => {
    const state = telegramStore.getState();
    if (route.accountId !== state.activeAccountId) {
      savePendingNotificationRoute(route);
      if (!await state.switchAccount(route.accountId)) clearPendingNotificationRoute();
      return;
    }
    const targetChat = state.chats.get(route.chatId);
    if (!targetChat) {
      telegramStore.setState({ operationError: translate("会话不存在或当前账号无权访问") });
      clearPendingNotificationRoute();
      return;
    }

    const isCurrent = beginNavigation();
    const cachedTarget = state.messages.get(route.chatId)
      ?.find((message) => message.id === route.messageId);
    const routedTopicId = targetChat.isForum
      ? route.topicId ?? cachedTarget?.topicId ?? state.lastForumTopicIds.get(route.chatId) ??
        state.forumTopics.get(route.chatId)?.find((topic) => !topic.isHidden)?.id
      : undefined;
    const targetTopicId = routedTopicId === FORUM_ALL_TOPIC_ID ? undefined : routedTopicId;
    // Consume a restored cross-account route before any asynchronous work so
    // chat-list updates cannot start the same navigation a second time.
    clearPendingNotificationRoute();
    const selectDestination = (topicId?: string, initial = false) => {
      prepareConversationSwitch(historyScopeKey(route.chatId, topicId));
      flushSync(() => {
        if (initial) {
          closeSearch();
          state.clearProfile();
        }
        showChat(route.chatId, topicId);
        issueConversationScrollRequest({ kind: "message", chatId: route.chatId, messageId: route.messageId });
        state.selectChat(route.chatId, { forumTopicId: topicId });
      });
    };
    selectDestination(targetTopicId, true);
    if (cachedTarget) return;

    const loaded = await state.loadMessage(route.chatId, route.messageId, { isCurrent });
    if (!isCurrent()) return;
    if (!loaded) {
      flushSync(() => {
        issueConversationScrollRequest({ kind: "entry", chatId: route.chatId });
      });
      return;
    }

    const loadedState = telegramStore.getState();
    const loadedTopicId = targetChat.isForum
      ? route.topicId ?? loadedState.messages.get(route.chatId)
        ?.find((message) => message.id === route.messageId)?.topicId
      : undefined;
    if (!loadedTopicId || loadedTopicId === targetTopicId) return;
    selectDestination(loadedTopicId);
  });

  useEffect(() => {
    let disposed = false;
    let unlisten: () => void = () => undefined;
    void listenForDesktopNotificationOpen((route) => {
      if (!disposed) void openNotificationRoute(route);
    }).then((stopListening) => {
      if (disposed) stopListening();
      else unlisten = stopListening;
    });
    return () => {
      disposed = true;
      unlisten();
    };
  }, []);

  useEffect(() => {
    if (!ready) return;
    // Run outside React's commit so the initial selection can flush before loading context.
    let disposed = false;
    queueMicrotask(() => {
      if (disposed) return;
      const pending = readPendingNotificationRoute();
      if (pending?.accountId === activeAccountId) void openNotificationRoute(pending);
    });
    return () => { disposed = true; };
  }, [activeAccountId, ready]);
}
