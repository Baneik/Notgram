import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SidebarSearchSenderOption } from "../components/GlobalSearchView";
import { translate } from "../i18n";
import { chatMessageSearchInputKey } from "../store/chatMessageSearchState";
import { telegramStore, useTelegramStore } from "../store/telegramStore";
import { chatMessageSearchCriteriaActive } from "../telegram/messageSearch";
import type { ChatMessageSearchInput } from "../telegram/types";

export type SidebarSearchScope =
  | { type: "global" }
  | { type: "chat"; chatId: string };

function useSearchSenders(chatId?: string) {
  const members = useTelegramStore(state =>
    chatId && state.groupManagement?.chatId === chatId ? state.groupManagement.members : undefined
  );
  const messages = useTelegramStore(state => chatId ? state.messages.get(chatId) : undefined);
  const chats = useTelegramStore(state => chatId ? state.chats : undefined);
  const users = useTelegramStore(state => chatId ? state.users : undefined);

  return useMemo<SidebarSearchSenderOption[]>(() => {
    if (!chats || !users) return [];
    const seen = new Set<string>();
    const options: SidebarSearchSenderOption[] = [];
    const add = (id: string, label: string) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      options.push({ id, label });
    };
    for (const member of members ?? []) add(member.user.id, member.user.displayName);
    for (const message of messages ?? []) {
      if (message.senderId === "self") add(message.senderId, translate("我"));
      else if (message.senderId.startsWith("chat:")) {
        const senderChat = chats.get(message.senderId.slice("chat:".length));
        add(message.senderId, senderChat?.title ?? translate("群组账号"));
      } else {
        add(message.senderId, users.get(message.senderId)?.displayName ?? translate("Telegram 用户"));
      }
    }
    return options.sort((left, right) => left.label.localeCompare(right.label, "zh-Hans"));
  }, [chats, members, messages, users]);
}

// Changing the active conversation must not silently retarget a scoped search.
export function useSidebarSearch(setMobileChatOpen: (open: boolean) => void) {
  const activeAccountId = useTelegramStore(state => state.activeAccountId);
  const searchQuery = useTelegramStore((state) => state.searchQuery);
  const globalSearch = useTelegramStore((state) => state.globalSearch);
  const setSearchQuery = useTelegramStore((state) => state.setSearchQuery);
  const searchChatMessages = useTelegramStore((state) => state.searchChatMessages);
  const chatMessageSearch = useTelegramStore((state) => state.chatMessageSearch);
  const loadMoreChatMessages = useTelegramStore((state) => state.loadMoreChatMessages);
  const clearChatMessageSearch = useTelegramStore((state) => state.clearChatMessageSearch);
  const searchGlobal = useTelegramStore((state) => state.searchGlobal);
  const loadMoreGlobalSearch = useTelegramStore((state) => state.loadMoreGlobalSearch);
  const cancelGlobalSearch = useTelegramStore((state) => state.cancelGlobalSearch);
  const clearGlobalSearch = useTelegramStore((state) => state.clearGlobalSearch);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [scope, setScope] = useState<SidebarSearchScope>({ type: "global" });
  const [senderId, setSenderId] = useState<string>();
  const chatId = scope.type === "chat" ? scope.chatId : undefined;
  const input = useMemo<ChatMessageSearchInput>(() => ({
    chatId: chatId ?? "",
    query: searchQuery.trim(),
    senderId,
    filter: "all",
  }), [chatId, searchQuery, senderId]);
  const active = Boolean(chatId && chatMessageSearchCriteriaActive(input));
  const stateMatchesInput = !active && !chatMessageSearch.input
    ? true
    : chatMessageSearchInputKey(chatMessageSearch.input) === chatMessageSearchInputKey(input);

  useEffect(() => {
    if (!chatId) return;
    if (!active) {
      clearChatMessageSearch();
      return;
    }
    if (stateMatchesInput && chatMessageSearch.input) return;
    const timer = globalThis.setTimeout(() => void searchChatMessages(input), 250);
    return () => globalThis.clearTimeout(timer);
  }, [active, chatId, chatMessageSearch.input, input, clearChatMessageSearch, searchChatMessages, stateMatchesInput]);

  const restoreScope = useCallback((nextScope: SidebarSearchScope, nextSenderId?: string) => {
    clearChatMessageSearch();
    setScope(nextScope);
    setSenderId(nextScope.type === "chat" ? nextSenderId : undefined);
  }, [clearChatMessageSearch]);

  const exitScope = useCallback((preserveQuery = false) => {
    restoreScope({ type: "global" });
    if (!preserveQuery) setSearchQuery("");
  }, [restoreScope, setSearchQuery]);

  const closeSearch = useCallback((restoreFocus = false, preserveGlobalResults = false) => {
    exitScope(false);
    cancelGlobalSearch();
    if (!preserveGlobalResults) clearGlobalSearch();
    if (restoreFocus) {
      globalThis.setTimeout(() => searchInputRef.current?.focus(), 0);
    }
  }, [cancelGlobalSearch, clearGlobalSearch, exitScope]);
  const searchAccountRef = useRef(activeAccountId);
  useEffect(() => {
    if (searchAccountRef.current === activeAccountId) return;
    searchAccountRef.current = activeAccountId;
    closeSearch();
  }, [activeAccountId, closeSearch]);

  const updateSearchQuery = useCallback((value: string) => {
    if (!value.trim()) {
      cancelGlobalSearch();
      clearGlobalSearch();
    }
    setSearchQuery(value);
  }, [cancelGlobalSearch, clearGlobalSearch, setSearchQuery]);

  const openChatSearch = useCallback((chatId: string, senderId?: string, initialQuery?: string) => {
    if (!chatId) return;
    cancelGlobalSearch();
    clearGlobalSearch();
    restoreScope({ type: "chat", chatId }, senderId);
    setSearchQuery(initialQuery ?? "");
    telegramStore.getState().clearProfile();
    setMobileChatOpen(false);
    globalThis.setTimeout(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }, 0);
  }, [cancelGlobalSearch, clearGlobalSearch, setMobileChatOpen, restoreScope, setSearchQuery]);
  const searchActiveChatHashtag = useCallback((hashtag: string, chatId?: string) => {
    const targetChatId = chatId ?? telegramStore.getState().activeChatId;
    if (targetChatId) openChatSearch(targetChatId, undefined, hashtag);
  }, [openChatSearch]);

  const chatSearchSenderOptions = useSearchSenders(chatId);
  return {
    closeSearch, openChatSearch, searchActiveChatHashtag, restoreScope,
    sidebarSearchChatId: chatId,
    sidebarSearchProps: {
      searchQuery, searchInputRef, globalSearch, chatMessageSearch, chatSearchSenderOptions,
      searchScope: scope,
      chatSearchSenderId: senderId,
      chatSearchStateMatchesInput: stateMatchesInput,
      onSearchChange: updateSearchQuery,
      onSearchMessages: searchGlobal,
      onLoadMoreSearchMessages: loadMoreGlobalSearch,
      onCancelMessageSearch: cancelGlobalSearch,
      onChatSearchSenderChange: setSenderId,
      onLoadMoreChatSearch: loadMoreChatMessages,
      onExitSearchScope: (preserveQuery: boolean) => {
        exitScope(preserveQuery);
        if (preserveQuery) {
          cancelGlobalSearch();
          clearGlobalSearch();
        }
      },
    },
  };
}
