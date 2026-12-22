import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { emptyGlobalSearch } from "./globalSearchState";
import { emptyChatMessageSearch } from "./chatMessageSearchState";
import {
  createSearchController,
  type SearchControllerOptions,
} from "./telegramStore.search";
import type { ChatMessageSearchPage, GlobalSearchPage, Message } from "../telegram/types";

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const resultMessage = (id: string): Message => ({
  id,
  chatId: "chat-1",
  senderId: "user-1",
  outgoing: false,
  sentAt: `2026-08-09T04:00:${id.padStart(2, "0")}.000Z`,
  delivery: "sent",
  content: { kind: "text", text: `result ${id}` },
});

type SearchTransport = SearchControllerOptions["transport"];

const createHarness = () => {
  let state: ReturnType<SearchControllerOptions["get"]> = {
    authorization: { kind: "ready" },
    globalSearch: emptyGlobalSearch(),
    chatMessageSearch: emptyChatMessageSearch(),
    searchQuery: "",
  };
  const set: SearchControllerOptions["set"] = (patch) => {
    state = { ...state, ...patch };
  };
  const transport = {
    searchChatMessages: vi.fn<SearchTransport["searchChatMessages"]>(),
    searchGlobal: vi.fn<SearchTransport["searchGlobal"]>(),
  };
  const controller = createSearchController({
    transport,
    get: () => state,
    set,
    commitInitialChatSearch: (chatMessageSearch) => set({ chatMessageSearch }),
    onError: (error, fallback) => error instanceof Error ? error.message : fallback,
  });
  return { controller, transport, getState: () => state };
};

describe("telegram store search controller", () => {
  it("limits writes to search fields and keeps authorization read-only", () => {
    type ReadState = ReturnType<SearchControllerOptions["get"]>;
    type Patch = Parameters<SearchControllerOptions["set"]>[0];
    expectTypeOf<keyof Patch>().toEqualTypeOf<"globalSearch" | "chatMessageSearch" | "searchQuery">();
    expectTypeOf<keyof ReadState>().toEqualTypeOf<keyof Patch | "authorization">();
  });

  it.each([
    { hasMore: false, nextFromMessageId: "81" },
    { hasMore: true, nextFromMessageId: "0" },
  ])("does not request another member page after a terminal transport result %j", async cursor => {
    const harness = createHarness();
    harness.transport.searchChatMessages.mockResolvedValue({
      messages: [resultMessage("2"), resultMessage("1")], totalCount: 2, ...cursor,
    });

    await harness.controller.searchChatMessages({ chatId: "chat-1", senderId: "user-1" });
    await harness.controller.loadMoreChatMessages();

    expect(harness.transport.searchChatMessages).toHaveBeenCalledTimes(1);
    expect(harness.getState().chatMessageSearch.nextFromMessageId).toBeUndefined();
    expect(harness.getState().chatMessageSearch.loadingMore).toBe(false);
  });

  it("ends pagination when a member page repeats the same cursor without restarting search", async () => {
    const harness = createHarness();
    harness.transport.searchChatMessages
      .mockResolvedValueOnce({ messages: [resultMessage("2")], nextFromMessageId: "1", hasMore: true })
      .mockResolvedValueOnce({ messages: [resultMessage("1")], nextFromMessageId: "1", hasMore: true });

    await harness.controller.searchChatMessages({ chatId: "chat-1", senderId: "user-1" });
    await harness.controller.loadMoreChatMessages();
    await harness.controller.loadMoreChatMessages();

    expect(harness.transport.searchChatMessages).toHaveBeenCalledTimes(2);
    expect(harness.getState().chatMessageSearch.messages.map(message => message.id)).toEqual(["2", "1"]);
    expect(harness.getState().chatMessageSearch.nextFromMessageId).toBeUndefined();
    expect(harness.getState().chatMessageSearch.loadingMore).toBe(false);
  });

  it("ignores an older global search response after a newer query starts", async () => {
    const first = deferred<GlobalSearchPage>();
    const second = deferred<GlobalSearchPage>();
    const harness = createHarness();
    harness.transport.searchGlobal
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const older = harness.controller.searchGlobal("older", "message");
    const newer = harness.controller.searchGlobal("newer", "message");
    second.resolve({ chats: [], messages: [], totalCount: 0 });
    await newer;
    first.resolve({ chats: [], messages: [], totalCount: 1 });
    await older;

    expect(harness.getState().globalSearch.query).toBe("newer");
    expect(harness.getState().globalSearch.totalCount).toBe(0);
  });

  it("stores the shared sidebar query without starting a second chat search", () => {
    const harness = createHarness();

    harness.controller.setSearchQuery("  product  ");
    expect(harness.getState().searchQuery).toBe("  product  ");
    expect(harness.transport.searchChatMessages).not.toHaveBeenCalled();
    expect(harness.transport.searchGlobal).not.toHaveBeenCalled();
  });

  it("ignores late pages and errors after cancelling both searches", async () => {
    const page = deferred<ChatMessageSearchPage>();
    const global = deferred<GlobalSearchPage>();
    const { controller, transport, getState } = createHarness();
    transport.searchChatMessages
      .mockResolvedValueOnce({ messages: [resultMessage("2")], nextFromMessageId: "2", hasMore: true })
      .mockReturnValueOnce(page.promise);
    transport.searchGlobal.mockReturnValueOnce(global.promise);

    await controller.searchChatMessages({ chatId: "chat-1", query: "result" });
    const more = controller.loadMoreChatMessages();
    const search = controller.searchGlobal("result");
    expect(getState().chatMessageSearch.loadingMore).toBe(true);
    expect(getState().globalSearch.loading).toBe(true);
    controller.cancelChatMessageSearch();
    controller.cancelGlobalSearch();
    const cancelled = getState();
    expect(cancelled.chatMessageSearch).toMatchObject({
      messages: [resultMessage("2")], nextFromMessageId: "2", loadingMore: false,
    });
    expect(cancelled.globalSearch).toMatchObject({ query: "result", loading: false });

    page.resolve({ messages: [resultMessage("1")], hasMore: false });
    global.reject(new Error("late failure"));
    await Promise.all([more, search]);
    expect(getState()).toBe(cancelled);
  });

  it("merges global pages by chat and message identity and requests each offset once", async () => {
    const { controller, transport, getState } = createHarness();
    const match = resultMessage("1");
    const updated = { ...match, senderId: "user-2" };
    const other = { ...match, chatId: "chat-2" };
    transport.searchGlobal
      .mockResolvedValueOnce({ chats: [], messages: [match], nextOffset: "opaque" })
      .mockResolvedValueOnce({ chats: [], messages: [updated, other] });

    await controller.searchGlobal(" result ", "message");
    await Promise.all([controller.loadMoreGlobalSearch(), controller.loadMoreGlobalSearch()]);
    await controller.loadMoreGlobalSearch();

    expect(transport.searchGlobal).toHaveBeenCalledTimes(2);
    expect(transport.searchGlobal).toHaveBeenLastCalledWith({
      query: "result", filter: "message", offset: "opaque", limit: 30,
    });
    expect(getState().globalSearch.messages).toEqual([updated, other]);
  });

  it("isolates stale chat-message searches and merges cursor pages without duplicates", async () => {
    const first = deferred<ChatMessageSearchPage>();
    const second = deferred<ChatMessageSearchPage>();
    const harness = createHarness();
    harness.transport.searchChatMessages
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce({
        messages: [resultMessage("2"), resultMessage("1")],
        totalCount: 3,
        hasMore: false,
      });

    const stale = harness.controller.searchChatMessages({ chatId: "chat-1", query: "old" });
    const current = harness.controller.searchChatMessages({ chatId: "chat-1", query: "new" });
    second.resolve({ messages: [resultMessage("3"), resultMessage("2")], totalCount: 3, nextFromMessageId: "2", hasMore: true });
    await current;
    first.resolve({ messages: [resultMessage("9")], totalCount: 1, hasMore: false });
    await stale;
    await harness.controller.loadMoreChatMessages();

    expect(harness.getState().chatMessageSearch.input?.query).toBe("new");
    expect(harness.getState().chatMessageSearch.messages.map(({ id }) => id)).toEqual(["3", "2", "1"]);
    expect(harness.transport.searchChatMessages).toHaveBeenLastCalledWith(expect.objectContaining({
      query: "new",
      fromMessageId: "2",
      limit: 30,
    }));
  });
});
