import { useCallback, useEffect, useEffectEvent } from "react";
import { flushSync } from "react-dom";
import { translate } from "../i18n";
import { historyScopeKey } from "../store/conversationHistory";
import { telegramStore, useTelegramStore } from "../store/telegramStore";
import { FORUM_ALL_TOPIC_ID } from "../telegram/types";
import { beginConversationSwitch, markConversationSwitch } from "../utils/performanceMonitor";
import { useConversationNavigation, type ConversationNavigationLocation } from "./useConversationNavigation";
import type { ConversationScrollRequest, ConversationScrollRequestInput } from "./useConversationScroll";
import { useSidebarSearch } from "./useSidebarSearch";

interface SearchNavigationOptions {
  beginNavigation: () => () => boolean;
  prepareConversationSwitch: (identity: string) => void;
  issueConversationScrollRequest: (request: ConversationScrollRequestInput) => ConversationScrollRequest;
  setConversationScrollRequest: (request: ConversationScrollRequest) => void;
  mobileChatOpen: boolean;
  setMobileChatOpen: (open: boolean) => void;
  activeDiscussionPostId?: string;
  setActiveDiscussionPostId: (id?: string) => void;
}

interface DestinationOptions {
  recordNavigation?: boolean;
  preserveSearch?: boolean;
}

const unavailableChatError = () => translate("会话不存在或当前账号无权访问");
const searchResults = () => document.querySelector<HTMLElement>(".global-search-results-panel .global-search-results");

function restoreSearchResults(location: ConversationNavigationLocation) {
  const state = telegramStore.getState();
  state.setSearchQuery(location.searchQuery);
  if (location.searchScope.type === "global" && location.searchQuery.trim()) {
    const { globalSearch } = state;
    if (location.globalSearchPending || globalSearch.query !== location.searchQuery.trim() ||
      globalSearch.filter !== location.globalSearchFilter) {
      return state.searchGlobal(location.searchQuery, location.globalSearchFilter);
    }
  } else if (location.searchScope.type === "chat" && (location.searchQuery.trim() || location.searchSenderId)) {
    return state.searchChatMessages({
      chatId: location.searchScope.chatId,
      query: location.searchQuery,
      senderId: location.searchSenderId,
      filter: "all",
    });
  } else {
    state.cancelGlobalSearch();
    state.clearGlobalSearch();
  }
}

export function useSearchNavigation({
  beginNavigation, prepareConversationSwitch, issueConversationScrollRequest, setConversationScrollRequest,
  mobileChatOpen, setMobileChatOpen, activeDiscussionPostId, setActiveDiscussionPostId,
}: SearchNavigationOptions) {
  const { restoreScope, sidebarSearchProps, closeSearch, ...sidebar } = useSidebarSearch(setMobileChatOpen);
  const { searchScope, chatSearchSenderId } = sidebarSearchProps;
  const ready = useTelegramStore(state => state.chatListReady && state.authorization.kind === "ready");
  const navigation = useConversationNavigation();

  const captureLocation = useCallback((): ConversationNavigationLocation => {
    const { activeChatId, activeTopicId, chatFilter, searchQuery, globalSearch } = telegramStore.getState();
    return {
      chatId: activeChatId,
      topicId: activeTopicId,
      discussionPostId: activeDiscussionPostId,
      chatFilter,
      searchQuery,
      searchScope,
      searchSenderId: chatSearchSenderId,
      globalSearchFilter: globalSearch.filter,
      globalSearchPending: globalSearch.loading,
      searchScrollTop: searchResults()?.scrollTop ?? 0,
      mobileChatOpen,
    };
  }, [activeDiscussionPostId, chatSearchSenderId, mobileChatOpen, searchScope]);

  useEffect(() => {
    if (ready) navigation.initialize(captureLocation());
  }, [captureLocation, navigation, ready]);

  // Links and discussions add a return point. Sidebar and notification selections replace the stack.
  const commitLocation = useCallback((location: ConversationNavigationLocation, record = false) => {
    if (record) {
      navigation.replace(captureLocation());
      navigation.push(location);
    } else {
      navigation.reset(location);
    }
    setActiveDiscussionPostId(location.discussionPostId);
  }, [captureLocation, navigation, setActiveDiscussionPostId]);

  const syncChatLocation = useCallback((chatId: string, topicId?: string, options?: DestinationOptions) => {
    const target = { ...captureLocation(), chatId, topicId, mobileChatOpen: true };
    commitLocation(options?.preserveSearch ? target : {
      ...target,
      discussionPostId: undefined,
      searchQuery: "",
      searchScope: { type: "global" },
      searchSenderId: undefined,
      globalSearchPending: false,
      searchScrollTop: 0,
    }, options?.recordNavigation);
  }, [captureLocation, commitLocation]);

  const restoreLocation = useCallback(async (location: ConversationNavigationLocation) => {
    const isCurrent = beginNavigation();
    const { chatId, topicId } = location;
    telegramStore.getState().setChatFilter(location.chatFilter);
    setMobileChatOpen(location.mobileChatOpen);
    setActiveDiscussionPostId(location.discussionPostId);
    restoreScope(location.searchScope, location.searchSenderId);
    const restored = restoreSearchResults(location);
    if (chatId) {
      const state = telegramStore.getState();
      if (!state.chats.has(chatId)) {
        telegramStore.setState({ operationError: unavailableChatError() });
        return;
      }
      prepareConversationSwitch(historyScopeKey(chatId, topicId));
      flushSync(() => {
        issueConversationScrollRequest({ kind: "entry", chatId });
        state.selectChat(chatId, { forumTopicId: topicId });
      });
    }
    await restored;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!isCurrent() || telegramStore.getState().searchQuery !== location.searchQuery) return;
      const results = searchResults();
      if (results) results.scrollTop = location.searchScrollTop;
    }));
  }, [beginNavigation, issueConversationScrollRequest, prepareConversationSwitch, restoreScope,
    setActiveDiscussionPostId, setMobileChatOpen]);

  const openChannelDiscussion = useCallback((postId: string) => {
    commitLocation({ ...captureLocation(), discussionPostId: postId }, true);
  }, [captureLocation, commitLocation]);

  const navigateHistory = useCallback((direction: "back" | "forward") => {
    const location = direction === "back" ? navigation.goBack() : navigation.goForward();
    if (location) void restoreLocation(location);
  }, [navigation, restoreLocation]);
  const closeChannelDiscussion = useCallback(() => navigateHistory("back"), [navigateHistory]);

  const routePointerButton = useEffectEvent((event: PointerEvent) => {
    if (event.button !== 3 && event.button !== 4) return;
    event.preventDefault();
    event.stopPropagation();
    navigateHistory(event.button === 3 ? "back" : "forward");
  });

  useEffect(() => {
    window.addEventListener("pointerdown", routePointerButton, true);
    return () => window.removeEventListener("pointerdown", routePointerButton, true);
  }, []);

  const commitDestination = useCallback((chatId: string, topicId?: string, options?: DestinationOptions) => {
    syncChatLocation(chatId, topicId, options);
    if (!options?.preserveSearch) closeSearch(false, true);
    prepareConversationSwitch(historyScopeKey(chatId, topicId));
  }, [closeSearch, prepareConversationSwitch, syncChatLocation]);

  const openGlobalSearchChat = useCallback((chatId: string, options?: DestinationOptions) => {
    const state = telegramStore.getState();
    if (!state.chats.has(chatId)) {
      telegramStore.setState({ operationError: unavailableChatError() });
      return;
    }
    const rememberedTopicId = state.chats.get(chatId)?.isForum
      ? state.lastForumTopicIds.get(chatId) ?? state.forumTopics.get(chatId)?.find((topic) => !topic.isHidden)?.id
      : undefined;
    const targetTopicId = rememberedTopicId === FORUM_ALL_TOPIC_ID ? undefined : rememberedTopicId;
    const targetMessages = (state.messages.get(chatId) ?? [])
      .filter((message) => !targetTopicId || message.topicId === targetTopicId);
    const performanceTraceId = beginConversationSwitch({
      cached: targetMessages.length > 0,
      messageCount: targetMessages.length,
      viewTransition: false,
      trackPresentation: true,
      navigationKind: 3,
    });
    markConversationSwitch(performanceTraceId, "transitionStarted");
    markConversationSwitch(performanceTraceId, "selectionCommitted");
    beginNavigation();
    commitDestination(chatId, targetTopicId, options);
    flushSync(() => {
      setMobileChatOpen(true);
      issueConversationScrollRequest({
        kind: "latest",
        chatId,
        performanceTraceId,
      });
      state.selectChat(chatId, { forumTopicId: targetTopicId });
    });
    requestAnimationFrame(() => {
      markConversationSwitch(performanceTraceId, "titleCommitted");
    });
  }, [beginNavigation, commitDestination, issueConversationScrollRequest, setMobileChatOpen]);

  const openGlobalSearchMessage = useCallback(async (
    chatId: string,
    messageId: string,
    options?: DestinationOptions & {
      behavior?: "auto" | "smooth";
      highlight?: boolean;
      loadContext?: boolean;
      revealLocallyBlocked?: boolean;
    },
  ) => {
    const isCurrent = beginNavigation();
    const state = telegramStore.getState();
    if (!state.chats.has(chatId)) {
      telegramStore.setState({ operationError: unavailableChatError() });
      return;
    }
    const cachedTarget = state.messages.get(chatId)?.find((message) => message.id === messageId);
    const targetMessages = (state.messages.get(chatId) ?? [])
      .filter((message) => !cachedTarget?.topicId || message.topicId === cachedTarget.topicId);
    const performanceTraceId = beginConversationSwitch({
      cached: Boolean(cachedTarget),
      messageCount: targetMessages.length,
      viewTransition: false,
      trackPresentation: true,
      navigationKind: 3,
    });
    const inPlace = state.activeChatId === chatId && (
      !state.chats.get(chatId)?.isForum ||
      (cachedTarget && cachedTarget.topicId === state.activeTopicId)
    );
    const scrollTarget = {
      kind: "message" as const, chatId, messageId, performanceTraceId,
      behavior: options?.behavior, highlight: options?.highlight,
      revealLocallyBlocked: options?.revealLocallyBlocked,
    };
    let preparedRequest: ConversationScrollRequest | undefined;
    if (inPlace && (!cachedTarget || options?.loadContext)) {
      // Own the viewport before the asynchronous context can change its data.
      flushSync(() => {
        preparedRequest = issueConversationScrollRequest({ ...scrollTarget, loading: true });
      });
    }
    if (!cachedTarget || options?.loadContext) {
      markConversationSwitch(performanceTraceId, "asyncWaitStarted");
      let loadFailed = true;
      try {
        loadFailed = !(await state.loadMessage(chatId, messageId, {
          forceContext: Boolean(options?.loadContext), isCurrent,
        }));
      } finally {
        markConversationSwitch(performanceTraceId, "asyncWaitFinished", { failed: loadFailed });
      }
      if (!isCurrent()) return;
      if (loadFailed) {
        if (preparedRequest) {
          flushSync(() => { issueConversationScrollRequest({ kind: "entry", chatId }); });
        }
        telegramStore.setState({ operationError: translate("无法加载历史消息") });
        return;
      }
    }
    if (!isCurrent()) return;
    const loadedState = telegramStore.getState();
    if (!loadedState.chats.has(chatId)) {
      telegramStore.setState({ operationError: unavailableChatError() });
      return;
    }
    const targetTopicId = loadedState.chats.get(chatId)?.isForum
      ? loadedState.messages.get(chatId)?.find((message) => message.id === messageId)?.topicId
      : undefined;
    const destinationAlreadyActive = loadedState.activeChatId === chatId && (
      !loadedState.chats.get(chatId)?.isForum ||
      !targetTopicId ||
      loadedState.activeTopicId === targetTopicId
    );
    markConversationSwitch(performanceTraceId, "transitionStarted");
    markConversationSwitch(performanceTraceId, "selectionCommitted");
    commitDestination(chatId, targetTopicId, options);
    flushSync(() => {
      setMobileChatOpen(true);
      if (preparedRequest?.kind === "message") {
        setConversationScrollRequest({ ...preparedRequest, loading: false });
      } else {
        issueConversationScrollRequest(scrollTarget);
      }
      if (!destinationAlreadyActive) {
        loadedState.selectChat(chatId, { forumTopicId: targetTopicId });
      }
    });
    requestAnimationFrame(() => {
      markConversationSwitch(performanceTraceId, "titleCommitted");
    });
  }, [beginNavigation, commitDestination, issueConversationScrollRequest, setConversationScrollRequest, setMobileChatOpen]);

  return {
    ...sidebar,
    sidebarSearchProps: {
      ...sidebarSearchProps,
      onOpenSearchMessage: (chatId: string, messageId: string) => {
        void openGlobalSearchMessage(chatId, messageId, { preserveSearch: true, revealLocallyBlocked: true });
      },
    },
    closeSearch, syncChatLocation, openGlobalSearchChat, openGlobalSearchMessage,
    openChannelDiscussion, closeChannelDiscussion,
  };
}
