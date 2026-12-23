import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationHistory, HISTORY_REFRESH_PAGE_BUDGET, HISTORY_READER_PAGE_BUDGET, projectHistoryWindow, type ConversationHistoryState } from "./conversationHistory";
import type { CachedHistoryContext, ChatHistoryPage, HistoryPageRequest, Message } from "../telegram/types";
import { upsertMessages } from "./telegramStore.messages";
import { MockTelegramTransport } from "../telegram/mockTransport";
import { createTelegramStore } from "./telegramStore";
import { migrateCachedSnapshot } from "./telegramStore.cache";
import { discussionDraftKey, historyScopeKey, migrateChatKey, parseConversationKey } from "../telegram/conversationTarget";

const message = (id: number): Message => ({ id: String(id), chatId: "7", senderId: "11", outgoing: false,
  sentAt: new Date(1_700_000_000_000 + id * 1000).toISOString(), delivery: "sent", content: { kind: "text", text: `message ${id}` } });
const page = (ids: number[], hasMore = true): ChatHistoryPage => ({
  messages: ids.map(message), messageIds: ids.map(String), nextFromMessageId: String(ids.at(-1)), loadedCount: ids.length, hasMore,
});

const harness = (initial: Message[], active = () => true) => {
  let messages = initial;
  let state: ConversationHistoryState | undefined;
  const request = vi.fn<(chatId: string, topicId: string | undefined, request: HistoryPageRequest) => Promise<ChatHistoryPage>>();
  const diagnostic = vi.fn();
  const history = new ConversationHistory({ online: () => true, active, messages: () => messages, state: () => state,
    request, diagnostic, error: vi.fn(),
    publish: (_chat, _topic, next, incoming) => { state = next; messages = upsertMessages(messages, incoming?.messages ?? []); },
  });
  return { history, request, diagnostic, state: () => state!, messages: () => messages,
    restore: (contexts: CachedHistoryContext[]) => {
      for (const patch of history.restoreContexts(contexts, new Map([["7", messages]]))) state = patch.state;
    },
    merge: (incoming: Message[]) => { messages = upsertMessages(messages, incoming); },
    visible: () => projectHistoryWindow(messages, state?.view),
  };
};

describe("conversation history ownership", () => {
  it.each(["-1007", "-1007:topic:12", "-1007:discussion:3145728000", "mock:chat:topic:mock:topic-id"])(
    "round-trips the persisted scope %s", key => {
      const target = parseConversationKey(key);
      const restored = target.kind === "discussion"
        ? discussionDraftKey(target.channelId, target.postId)
        : historyScopeKey(target.chatId, target.topicId);
      expect(restored).toBe(key);
    },
  );

  it("migrates only the old chat's own history and topic keys", () => {
    expect(migrateChatKey("7", "7", "9")).toBe("9");
    expect(migrateChatKey("7:topic:12", "7", "9")).toBe("9:topic:12");
    expect(migrateChatKey("77:topic:12", "7", "9")).toBe("77:topic:12");
    expect(migrateChatKey("7:discussion:12", "7", "9")).toBe("7:discussion:12");
  });

  afterEach(() => vi.useRealTimers());

  it.each([undefined, "2"])("pauses passive entry after one page until reader input (topic: %s)", async topicId => {
    vi.useFakeTimers();
    const h = harness([message(1), message(1000)]);
    h.request.mockImplementation(async (_chat, _topic, request) => {
      const from = request.fromMessageId ? Number(request.fromMessageId) - 1 : 1000;
      return page(Array.from({ length: 30 }, (_, i) => from - i));
    });
    await h.history.ensure("7", topicId);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.visible().map(m => Number(m.id))).toEqual(Array.from({ length: 30 }, (_, i) => i + 971));
    expect(h.state()).toMatchObject({ recovery: "paused", initialized: true, loading: false, hasMore: true });
    // Reentering or a queued readiness callback cannot restart a paused scan.
    await h.history.ensure("7", topicId);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.request).toHaveBeenCalledTimes(1);
    await h.history.older("7", topicId);
    expect(h.request).toHaveBeenLastCalledWith("7", topicId, { purpose: "refresh", fromMessageId: "971" });
    expect(h.visible()).toHaveLength(60);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.request).toHaveBeenCalledTimes(2);
    h.history.clear();
  });

  it("settles an empty first-page waiter when its chat is discarded", async () => {
    let resolve!: (page: ChatHistoryPage) => void;
    const h = harness([]);
    h.request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));

    const pending = h.history.ensure("7");
    h.history.discard("7");

    await expect(pending).resolves.toBeUndefined();
    resolve(page([100], false));
  });

  it("settles a pending first page on reconnect and permits a fresh request", async () => {
    let resolve!: (page: ChatHistoryPage) => void;
    const h = harness([]);
    h.request.mockImplementationOnce(() => new Promise(done => { resolve = done; }))
      .mockResolvedValueOnce(page([100], false));

    const pending = h.history.ensure("7");
    h.history.invalidate();
    await expect(pending).resolves.toBeUndefined();

    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.request).toHaveBeenCalledTimes(2));
    expect(h.state()).toMatchObject({ initialized: true, recovery: "complete" });
    resolve(page([99], false));
  });

  it("refreshes one head page on reconnect without restarting a paused history scan", async () => {
    vi.useFakeTimers();
    const h = harness([message(1), message(1000)]);
    h.request.mockImplementation(async (_chat, _topic, request) => {
      const from = request.fromMessageId ? Number(request.fromMessageId) - 1 : 1000;
      return page(Array.from({ length: 30 }, (_, i) => from - i));
    });
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    h.history.invalidate();
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.request).toHaveBeenCalledTimes(2);
    expect(h.request).toHaveBeenLastCalledWith("7", undefined, { purpose: "refresh", fromMessageId: undefined });
    expect(h.visible()).toHaveLength(30);
    await h.history.older("7");
    expect(h.request).toHaveBeenLastCalledWith("7", undefined, { purpose: "refresh", fromMessageId: "971" });
    expect(h.visible()).toHaveLength(60);
    h.history.clear();
  });

  it.each(["continue", "navigate", "clear"])("settles a pending entry without continuing passive pages: %s", async action => {
    let respond!: (page: ChatHistoryPage) => void;
    let active = true;
    const h = harness([message(1), message(100)], () => active);
    h.request.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
    await h.history.ensure("7");
    expect(h.request).toHaveBeenCalledTimes(1);
    if (action === "navigate") active = false;
    if (action === "clear") h.history.clear();
    respond(page([100, 99]));
    await new Promise<void>(resolve => queueMicrotask(resolve));
    await vi.waitFor(() => action === "clear"
      ? expect(h.state().loading).toBe(true)
      : expect(h.state().recovery).toBe("paused"));
    expect(h.visible().map(m => m.id)).toEqual(action === "clear" ? ["1", "100"] : ["99", "100"]);
    expect(h.request).toHaveBeenCalledTimes(1);
    h.history.clear();
  });

  it("retries a failed head request but stops after its first accepted page", async () => {
    vi.useFakeTimers();
    const h = harness([message(1), message(1000)]);
    h.request.mockRejectedValueOnce(new Error("head timeout"))
      .mockResolvedValueOnce(page(Array.from({ length: 30 }, (_, i) => 1000 - i)));
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.state().recovery).toBe("failed");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.request).toHaveBeenCalledTimes(2);
    expect(h.state()).toMatchObject({ recovery: "paused", initialized: true, loading: false });
    expect(h.visible()).toHaveLength(30);
    h.history.clear();
  });

  it("repairs a persisted overnight gap even when the newest cached message is in the head page", async () => {
    const h = harness([41, 42, 43, 198, 199, 200].map(message));
    h.request.mockImplementation(async (_chat, _topic, request) => {
      const from = request.fromMessageId ? Number(request.fromMessageId) - 1 : 200;
      return page(Array.from({ length: Math.min(30, from) }, (_, i) => from - i), from > 30);
    });
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("paused"));
    for (let i = 0; i < 5; i++) await h.history.older("7");
    expect(h.state().recovery).toBe("complete");
    expect(h.messages().map(m => Number(m.id))).toEqual(Array.from({ length: 180 }, (_, i) => i + 21));
    expect(h.request).toHaveBeenCalledTimes(6);
    h.history.clear();
  });

  it("keeps a budget-paused gap out of latest and resumes it after another reconnect", async () => {
    vi.useFakeTimers();
    const h = harness([message(1), message(1000)]);
    h.request.mockImplementation(async (_chat, _topic, request) => {
      const from = request.fromMessageId ? Number(request.fromMessageId) - 1 : 1000;
      return page(Array.from({ length: Math.min(30, from) }, (_, i) => from - i), from > 30);
    });
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.state().recovery).toBe("paused");
    expect(h.visible().map(m => Number(m.id))).toEqual(Array.from({ length: 30 }, (_, i) => i + 971));
    expect(h.messages().some(m => m.id === "1")).toBe(true);
    h.history.invalidate();
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.state().recovery).toBe("paused");
    for (let i = 0; i < 34 && h.state().recovery !== "complete"; i++) await h.history.older("7");
    expect(h.state().recovery).toBe("complete");
    expect(h.visible().map(m => Number(m.id))).toEqual(Array.from({ length: 1000 }, (_, i) => i + 1));
    h.history.clear();
  });

  it("retries a failed gap from its committed refresh cursor on upward loading", async () => {
    vi.useFakeTimers();
    const h = harness([message(1), message(100)]);
    h.request.mockResolvedValueOnce(page([100, 99])).mockRejectedValueOnce(new Error("timeout"));
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    await h.history.older("7");
    expect(h.state().recovery).toBe("failed");
    expect(h.visible().map(m => m.id)).toEqual(["99", "100"]);
    h.request.mockResolvedValueOnce(page([98, 97, 1]));
    await h.history.older("7");
    expect(h.request).toHaveBeenLastCalledWith("7", undefined, { purpose: "refresh", fromMessageId: "99" });
    expect(h.state().recovery).toBe("complete");
    expect(h.visible().map(m => m.id)).toEqual(["1", "97", "98", "99", "100"]);
    const calls = h.request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.request).toHaveBeenCalledTimes(calls);
    h.history.clear();
  });

  it("keeps a recovery gap pageable even when the old reader had exhausted history", async () => {
    vi.useFakeTimers();
    const h = harness([message(1)]);
    h.request.mockResolvedValueOnce(page([1], false));
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.state().hasMore).toBe(false);
    h.history.invalidate();
    h.request.mockResolvedValueOnce(page([100, 99])).mockRejectedValueOnce(new Error("offline"));
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    await h.history.older("7");
    expect(h.state()).toMatchObject({ recovery: "failed", hasMore: true });
    h.request.mockResolvedValueOnce(page([98, 1], false));
    await h.history.older("7");
    expect(h.state()).toMatchObject({ recovery: "complete", hasMore: false });
    expect(h.visible().map(m => m.id)).toEqual(["1", "98", "99", "100"]);
    h.history.clear();
  });

  it("rejoins the entire validated old tail before resuming its older reader cursor", async () => {
    const h = harness([40, 60, 100].map(message));
    h.request.mockResolvedValueOnce(page([100, 60, 40]));
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("complete"));
    h.history.invalidate();
    h.request.mockResolvedValueOnce(page([150, 149])).mockResolvedValueOnce(page([148, 100]));
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("paused"));
    await h.history.older("7");
    expect(h.state().recovery).toBe("complete");
    expect(h.visible().map(m => m.id)).toEqual(["40", "60", "100", "148", "149", "150"]);
    h.request.mockResolvedValueOnce(page([39, 38]));
    await h.history.older("7");
    expect(h.request).toHaveBeenLastCalledWith("7", undefined, { purpose: "older", fromMessageId: "40" });
    expect(h.visible().map(m => m.id)).toEqual(["38", "39", "40", "60", "100", "148", "149", "150"]);
    h.history.clear();
  });

  it("preserves a cached reading target and saves the detached cache for restart", async () => {
    vi.useFakeTimers();
    const h = harness([message(1), message(2), message(100)]);
    h.history.focus("7", undefined, "1");
    h.request.mockResolvedValueOnce(page([100, 99])).mockRejectedValueOnce(new Error("timeout"));
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.state().view?.id).toBe("context:1");
    expect(h.visible().map(m => m.id)).toEqual(["1", "2"]);
    const contexts = h.history.cachedContexts(h.messages());
    const restored = harness(h.messages());
    restored.restore(contexts);
    expect(restored.visible().map(m => m.id)).toEqual(["99", "100"]);
    restored.history.focus("7", undefined, "1");
    expect(restored.visible().map(m => m.id)).toEqual(["1", "2"]);
    h.history.clear();
    restored.history.clear();
  });

  it("admits restored deletion archives only as reader pages reach their history range", async () => {
    const retained = [1, 20, 40, 59, 61].map(id => ({ ...message(id), isLocallyDeleted: true }));
    const h = harness(upsertMessages([message(60), message(62)], retained));
    h.history.focus("7");
    expect(h.visible().map(m => m.id)).toEqual(["60", "61", "62"]);
    h.request.mockResolvedValueOnce(page([62, 60])).mockResolvedValueOnce(page([58, 39]))
      .mockResolvedValueOnce(page([19, 2], false));
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("complete"));
    await h.history.older("7");
    expect(h.visible().map(m => m.id)).toEqual(["39", "40", "58", "59", "60", "61", "62"]);
    await h.history.older("7");
    expect(h.visible().map(m => m.id)).toEqual(["1", "2", "19", "20", "39", "40", "58", "59", "60", "61", "62"]);
    expect(h.messages().filter(m => m.isLocallyDeleted)).toHaveLength(5);
  });

  it("walks duplicate cached pages in one older request until the visible boundary advances", async () => {
    const h = harness(Array.from({ length: 60 }, (_, i) => message(i + 41)));
    h.request.mockImplementation(async (_chat, _topic, request) => {
      const from = request.fromMessageId ? Number(request.fromMessageId) - 1 : 100;
      return page(Array.from({ length: 10 }, (_, i) => from - i));
    });
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("paused"));
    for (let i = 0; i < 5; i++) await h.history.older("7");
    expect(h.state().recovery).toBe("complete");
    await h.history.older("7");
    expect(h.visible()[0].id).toBe("31");
    expect(h.request).toHaveBeenCalledTimes(7);
  });

  it("does not join a distant context to latest through a restored archive", () => {
    const archived = { ...message(11), isLocallyDeleted: true };
    const h = harness([archived, message(99), message(100)]);
    h.history.focus("7", undefined, "10");
    h.history.context("7", undefined, "10", [message(10), message(11), message(12)]);
    h.merge([message(10), message(11), message(12)]);
    expect(h.state().view?.id).toBe("context:10");
    expect(h.visible().map(m => m.id)).toEqual(["10", "11", "12"]);
    h.history.focus("7");
    expect(h.visible().map(m => m.id)).toEqual(["99", "100"]);
  });

  it("includes archives inside a context, and permits explicit navigation to an older retained copy", () => {
    const retained = [1, 11, 20].map(id => ({ ...message(id), isLocallyDeleted: true }));
    const h = harness([...retained, message(100)]);
    h.history.focus("7", undefined, "10");
    h.history.context("7", undefined, "10", [message(10), message(12)]);
    h.merge([message(10), message(12)]);
    expect(h.visible().map(m => m.id)).toEqual(["10", "11", "12"]);
    h.history.focus("7", undefined, "1");
    expect(h.visible().map(m => m.id)).toEqual(["1"]);
    h.history.focus("7");
    expect(h.visible().map(m => m.id)).toEqual(["100"]);
  });

  it("keeps navigation to an archive inside the already loaded context", () => {
    const h = harness([{ ...message(11), isLocallyDeleted: true }, message(100)]);
    h.history.focus("7", undefined, "10");
    h.history.context("7", undefined, "10", [message(10), message(12)]);
    h.merge([message(10), message(12)]);
    h.history.focus("7", undefined, "11");
    expect(h.state().view?.id).toBe("context:10");
    expect(h.visible().map(m => m.id)).toEqual(["10", "11", "12"]);
  });

  it("admits a previously visited archive back into latest once pagination reaches it", async () => {
    const h = harness([{ ...message(1), isLocallyDeleted: true }, message(100)]);
    h.history.focus("7", undefined, "1");
    h.history.focus("7");
    h.request.mockResolvedValue(page([100, 2], false));
    await h.history.older("7");
    expect(h.visible().map(m => m.id)).toEqual(["1", "2", "100"]);
  });

  it("preserves an admitted oldest message when it is deleted or a refresh overlaps a warm cache", async () => {
    const h = harness([message(40), message(60), message(100)]);
    h.request.mockResolvedValueOnce(page([100, 60, 40]));
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("complete"));
    h.history.focus("7");
    h.merge([{ ...message(40), isLocallyDeleted: true }]);
    h.history.invalidate();
    h.request.mockResolvedValue(page([100, 99, 98]));
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("complete"));
    expect(h.visible()[0]).toMatchObject({ id: "40", isLocallyDeleted: true });
  });

  it("bounds duplicate-page walking and resumes from the committed cursor", async () => {
    vi.useFakeTimers();
    const h = harness([message(100)]);
    h.request.mockImplementation(async (_chat, _topic, request) => page([request.fromMessageId ? Number(request.fromMessageId) - 1 : 100]));
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    h.merge(Array.from({ length: 100 }, (_, i) => message(i + 1)));
    await h.history.older("7");
    expect(h.request).toHaveBeenCalledTimes(1 + HISTORY_READER_PAGE_BUDGET);
    expect(h.state()).toMatchObject({ loading: false, hasMore: true });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.request).toHaveBeenCalledTimes(1 + HISTORY_READER_PAGE_BUDGET);
    await h.history.older("7");
    expect(h.request.mock.calls[1 + HISTORY_READER_PAGE_BUDGET][2].fromMessageId).toBe("91");
  });

  it("keeps a partial duplicate walk retryable after a timeout", async () => {
    vi.useFakeTimers();
    const h = harness([message(100)]);
    h.request.mockResolvedValueOnce(page([100, 99]));
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    h.merge([message(40), message(60)]);
    h.request.mockResolvedValueOnce(page([98, 97])).mockRejectedValueOnce(new Error("timeout"));
    await h.history.older("7");
    expect(h.state()).toMatchObject({ loading: false, hasMore: true });
    h.request.mockResolvedValueOnce(page([39, 38]));
    await h.history.older("7");
    expect(h.request).toHaveBeenLastCalledWith("7", undefined, { purpose: "older", fromMessageId: "97" });
    expect(h.visible()[0].id).toBe("38");
    h.history.clear();
  });

  it("reveals all retained copies when an archive-only chat reaches a confirmed empty server history", async () => {
    const h = harness([1, 2].map(id => ({ ...message(id), isLocallyDeleted: true })));
    h.history.focus("7");
    expect(h.visible()).toEqual([]);
    h.request.mockResolvedValue({ messages: [], messageIds: [], loadedCount: 0, hasMore: false });
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("complete"));
    expect(h.visible().map(m => m.id)).toEqual(["1", "2"]);
  });

  it("does not let an old restored context expand archive coverage in latest", () => {
    const h = harness([message(10), { ...message(20), isLocallyDeleted: true }, message(100)]);
    h.restore([{ chatId: "7", targetId: "10", messageIds: ["10"] }]);
    expect(h.visible().map(m => m.id)).toEqual(["100"]);
    h.history.focus("7", undefined, "10");
    expect(h.visible().map(m => m.id)).toEqual(["10"]);
  });

  it("refreshes recent history without scanning toward a distant cached context", async () => {
    vi.useFakeTimers();
    const h = harness(Array.from({ length: 164 }, (_, i) => message(9837 + i)));
    const context = Array.from({ length: 31 }, (_, i) => message(100 + i));
    h.history.context("7", undefined, "115", context);
    h.merge(context);
    h.request.mockResolvedValueOnce(page(Array.from({ length: 164 }, (_, i) => 10000 - i)));
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    h.request.mockClear();
    h.request.mockResolvedValue(page(Array.from({ length: 30 }, (_, i) => 10000 - i)));
    for (let cycle = 0; cycle < 4; cycle++) {
      h.history.invalidate();
      await h.history.ensure("7");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.request).toHaveBeenCalledTimes(cycle + 1);
      expect(h.state().recovery).toBe("complete");
      expect(h.visible()).toHaveLength(164);
      expect(h.messages()).toHaveLength(195);
    }
  });

  it("selects context windows synchronously and paginates from their own oldest message", async () => {
    const h = harness([message(99), message(100)]);
    h.history.focus("7", undefined, "11");
    h.history.context("7", undefined, "11", [message(10), message(11), message(12)]);
    h.merge([message(10), message(11), message(12)]);
    expect(h.visible().map(m => m.id)).toEqual(["10", "11", "12"]);
    h.request.mockResolvedValue(page([9, 8]));
    await h.history.older("7");
    expect(h.request).toHaveBeenLastCalledWith("7", undefined, { purpose: "older", fromMessageId: "10" });
    expect(h.visible().map(m => m.id)).toEqual(["8", "9", "10", "11", "12"]);
    h.history.focus("7");
    expect(h.visible().map(m => m.id)).toEqual(["99", "100"]);
  });

  it("joins an early unread context to the head page so later live messages stay visible", async () => {
    const h = harness([]);
    h.history.focus("7", undefined, "10");
    h.history.context("7", undefined, "10", [message(10), message(11)]);
    h.merge([message(10), message(11)]);
    expect(h.state().view?.id).toBe("context:10");
    h.request.mockResolvedValue(page([12, 11, 10]));
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("complete"));
    expect(h.state().view?.id).toBe("latest");
    h.merge([message(13)]);
    expect(h.visible().map(m => m.id)).toEqual(["10", "11", "12", "13"]);
  });

  it.each([undefined, "1"].flatMap(topicId => [false, true].map(restored => ({ topicId, restored }))))(
    "pages down from a distant context and rejoins latest (topic: $topicId, restored: $restored)", async ({ topicId, restored }) => {
      const scoped = (ids: number[]) => ids.map(id => ({ ...message(id), topicId }));
      const context = scoped([10, 11, 12]);
      const h = harness(restored ? [...context, ...scoped([19, 20])] : scoped([19, 20]));
      if (restored) h.restore([{ chatId: "7", topicId, targetId: "11", messageIds: ["10", "11", "12"] }]);
      else h.history.context("7", topicId, "11", context);
      h.history.focus("7", topicId, "11");
      expect(h.visible().map(m => m.id)).toEqual(["10", "11", "12"]);
      expect(h.request).not.toHaveBeenCalled();
      const respond = (ids: number[]) => h.request.mockResolvedValue({ ...page(ids), messages: scoped(ids) });
      respond([13, 14]);
      await h.history.newer("7", topicId);
      expect(h.request).toHaveBeenLastCalledWith("7", topicId, { purpose: "newer", fromMessageId: "12" });
      expect(h.visible().map(m => m.id)).toEqual(["10", "11", "12", "13", "14"]);
      expect(h.state().view).toMatchObject({ id: "context:11", hasNewer: true });
      respond([9, 8]);
      await h.history.older("7", topicId);
      expect(h.request).toHaveBeenLastCalledWith("7", topicId, { purpose: "older", fromMessageId: "10" });
      respond([15, 16]);
      await h.history.newer("7", topicId);
      expect(h.request).toHaveBeenLastCalledWith("7", topicId, { purpose: "newer", fromMessageId: "14" });
      respond([17, 18, 19]);
      await h.history.newer("7", topicId);
      expect(h.state().view?.id).toBe("latest");
      expect(h.state().view?.hasNewer).toBeFalsy();
      expect(h.visible().map(m => Number(m.id))).toEqual(Array.from({ length: 13 }, (_, i) => i + 8));
      h.merge(scoped([21]));
      expect(h.visible().at(-1)?.id).toBe("21");
      h.history.clear();
    },
  );

  it("pages down from a cached reading checkpoint detached by a paused refresh", async () => {
    vi.useFakeTimers();
    const h = harness([message(10), message(11), message(1000)]);
    h.history.focus("7", undefined, "11");
    h.request.mockImplementation(async (_chat, _topic, request) => {
      const from = request.fromMessageId ? Number(request.fromMessageId) - 1 : 1000;
      return page(Array.from({ length: 30 }, (_, i) => from - i));
    });
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.state().recovery).toBe("paused");
    expect(h.visible().map(m => m.id)).toEqual(["10", "11"]);
    h.request.mockClear().mockResolvedValue(page([12, 13]));
    await h.history.newer("7");
    expect(h.request).toHaveBeenLastCalledWith("7", undefined, { purpose: "newer", fromMessageId: "11" });
    expect(h.visible().map(m => m.id)).toEqual(["10", "11", "12", "13"]);
    h.history.clear();
  });

  it("keeps confirmed newer exhaustion when another jump overlaps the context", async () => {
    const h = harness([]);
    h.history.context("7", undefined, "11", [message(10), message(11), message(12)]);
    h.history.focus("7", undefined, "11");
    h.request.mockResolvedValue(page([13], false));
    await h.history.newer("7");
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.state().view?.hasNewer).toBe(false);
    h.history.context("7", undefined, "12", [message(11), message(12), message(13)]);
    h.history.focus("7", undefined, "12");
    await h.history.newer("7");
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.visible().map(m => m.id)).toEqual(["10", "11", "12", "13"]);
    h.history.clear();
  });

  it("uses the oldest message ID when a context's messages share one timestamp", async () => {
    const h = harness([message(100)]);
    h.history.focus("7", undefined, "11");
    const context = [12, 11, 10].map(id => ({ ...message(id), sentAt: message(10).sentAt }));
    h.history.context("7", undefined, "11", context);
    h.merge(context);
    h.request.mockResolvedValue(page([9, 8]));
    await h.history.older("7");
    expect(h.request).toHaveBeenLastCalledWith("7", undefined, { purpose: "older", fromMessageId: "10" });
  });

  it("keeps already paged context messages when another jump overlaps that window", async () => {
    const h = harness([message(100)]);
    h.history.focus("7", undefined, "11");
    h.history.context("7", undefined, "11", [message(10), message(11), message(12)]);
    h.merge([message(10), message(11), message(12)]);
    h.request.mockResolvedValue(page([9, 8]));
    await h.history.older("7");
    h.history.focus("7", undefined, "12");
    h.history.context("7", undefined, "12", [message(11), message(12), message(13)]);
    h.merge([message(11), message(12), message(13)]);
    expect(h.visible().map(m => m.id)).toEqual(["8", "9", "10", "11", "12", "13"]);
    expect(h.state().view?.id).toBe("context:11");
    await h.history.older("7");
    expect(h.request).toHaveBeenLastCalledWith("7", undefined, { purpose: "older", fromMessageId: "8" });
  });

  it("pauses a large recovery at a total page budget without scheduling another scan", async () => {
    vi.useFakeTimers();
    const h = harness([message(1)]);
    h.request.mockImplementation(async (_chat, _topic, request) => {
      const from = request.fromMessageId ? Number(request.fromMessageId) - 1 : 1000;
      return page(Array.from({ length: 30 }, (_, i) => from - i));
    });
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.request).toHaveBeenCalledTimes(HISTORY_REFRESH_PAGE_BUDGET);
    expect(h.state()).toMatchObject({ recovery: "paused", hasMore: true, loading: false });
    expect(h.messages().some(m => m.id === "1")).toBe(true);
    await h.history.older("7");
    expect(h.request.mock.calls[HISTORY_REFRESH_PAGE_BUDGET]?.[2]).toEqual({ purpose: "refresh", fromMessageId: "971" });
    expect(h.request).toHaveBeenCalledTimes(HISTORY_REFRESH_PAGE_BUDGET + 1);
    expect(h.visible()).toHaveLength(60);
    for (let turn = 0; turn < 3; turn++) {
      const before = h.visible().length;
      await h.history.older("7");
      expect(h.visible()).toHaveLength(before + 30);
      expect(h.state()).toMatchObject({ recovery: "paused", loading: false });
    }
    const calls = h.request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.request).toHaveBeenCalledTimes(calls);
    h.history.clear();
  });

  it("keeps a failed manual recovery retry within one page and cancels the prior queued retry", async () => {
    vi.useFakeTimers();
    const h = harness([message(1), message(1000)]);
    h.request.mockResolvedValueOnce(page(Array.from({ length: 30 }, (_, index) => 1000 - index)))
      .mockRejectedValueOnce(new Error("background timeout"));
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    await h.history.older("7");
    expect(h.state().recovery).toBe("failed");
    h.request.mockRejectedValueOnce(new Error("manual timeout"));
    await h.history.older("7");
    h.request.mockImplementation(async (_chat, _topic, request) => {
      const from = Number(request.fromMessageId) - 1;
      return page(Array.from({ length: 30 }, (_, index) => from - index));
    });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.request).toHaveBeenCalledTimes(4);
    expect(h.visible()).toHaveLength(60);
    expect(h.state()).toMatchObject({ recovery: "paused", loading: false });
    h.history.clear();
  });

  it("leaves a stalled manual page paused and keeps reconnect to one head page", async () => {
    vi.useFakeTimers();
    const h = harness([message(1), message(1000)]);
    const read = async (_chat: string, _topic: string | undefined, request: HistoryPageRequest) => {
      const from = request.fromMessageId ? Number(request.fromMessageId) - 1 : 1000;
      return page(Array.from({ length: 30 }, (_, index) => from - index));
    };
    h.request.mockImplementation(read);
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    h.request.mockResolvedValueOnce({ messages: [], messageIds: [], loadedCount: 0,
      nextFromMessageId: "971", hasMore: true, stalled: true });
    await h.history.older("7");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.request).toHaveBeenCalledTimes(2);
    expect(h.visible()).toHaveLength(30);
    await h.history.older("7");
    expect(h.visible()).toHaveLength(60);
    h.history.invalidate();
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.request).toHaveBeenCalledTimes(3 + HISTORY_REFRESH_PAGE_BUDGET);
    expect(h.state()).toMatchObject({ recovery: "paused", hasMore: true });
    h.history.clear();
  });

  it("keeps the older reader cursor across reconnect and rejects late pre-recovery pages", async () => {
    const h = harness([message(99), message(100)]);
    h.request.mockResolvedValueOnce(page([100, 99, 98]));
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("complete"));
    let resolve!: (page: ChatHistoryPage) => void;
    h.request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const stale = h.history.older("7");
    h.history.invalidate();
    h.request.mockResolvedValue(page([102, 101, 100]));
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("complete"));
    resolve(page([97, 96]));
    await stale;
    expect(h.messages().some(m => m.id === "96")).toBe(false);
    await h.history.older("7");
    expect(h.request).toHaveBeenLastCalledWith("7", undefined, { purpose: "older", fromMessageId: "98" });
  });

  it("stops at a deleted refresh boundary without deleting its cached copy", async () => {
    const h = harness([message(100)]);
    h.request.mockResolvedValue(page([102, 101, 99]));
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("complete"));
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.messages().some(m => m.id === "100")).toBe(true);
  });

  it("preserves context membership over cache restore and message replacement", () => {
    const h = harness([message(100)]);
    h.history.context("7", undefined, "11", [message(10), message(11)]);
    h.merge([message(10), message(11)]);
    const contexts = h.history.cachedContexts(h.messages());
    const restored = harness(h.messages());
    restored.restore(contexts);
    expect(restored.visible().map(m => m.id)).toEqual(["100"]);
    restored.history.focus("7", undefined, "11");
    expect(restored.visible().map(m => m.id)).toEqual(["10", "11"]);
    const [patch] = restored.history.changeIdentity("7", "11", "12");
    expect(restored.visible().map(m => m.id)).toEqual(["10", "11"]);
    restored.merge([message(12)]);
    expect(projectHistoryWindow(restored.messages(), patch.state.view).map(m => m.id)).toEqual(["10", "12"]);
    expect(restored.history.cachedContexts(restored.messages())[0].messageIds).toEqual(["10", "12"]);
  });

  it("captures the recovery boundary before a new live message can advance it", async () => {
    const h = harness([message(100)]);
    h.history.focus("7");
    h.history.invalidate();
    h.merge([message(105)]);
    h.request.mockResolvedValueOnce(page([106, 105, 104])).mockResolvedValueOnce(page([103, 102, 101, 100]));
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("paused"));
    await h.history.older("7");
    expect(h.state().recovery).toBe("complete");
    expect(h.request).toHaveBeenCalledTimes(2);
    expect(h.messages().map(m => m.id)).toContain("102");
  });

  it("retains unchanged message references through equivalent history refreshes", () => {
    const current = [message(100), message(101)];
    expect(upsertMessages(current, structuredClone(current))).toBe(current);
    const updated = upsertMessages(current, [{ ...message(100), content: { kind: "text", text: "edited" } }]);
    expect(updated[0]).not.toBe(current[0]);
    expect(updated[1]).toBe(current[1]);
  });

  it("pauses a stalled refresh without retrying passive pages across an account reset", async () => {
    vi.useFakeTimers();
    const h = harness([message(100)]);
    h.request.mockResolvedValue({ messageIds: [], messages: [], loadedCount: 0, hasMore: true, stalled: true });
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.state().recovery).toBe("paused");
    h.history.clear();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.request).toHaveBeenCalledTimes(1);
    h.request.mockResolvedValue(page([101, 100]));
    await h.history.ensure("7");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.state().recovery).toBe("complete");
  });

  it("does not clear the reader's loading state when a concurrent refresh finishes", async () => {
    const h = harness([message(100)]);
    h.request.mockResolvedValue(page([100, 99]));
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("complete"));
    h.history.invalidate();
    let resolve!: (page: ChatHistoryPage) => void;
    h.request.mockImplementationOnce(() => new Promise(done => { resolve = done; })).mockResolvedValue(page([101, 100]));
    const reading = h.history.older("7");
    await h.history.ensure("7");
    await vi.waitFor(() => expect(h.state().recovery).toBe("complete"));
    expect(h.state().loading).toBe(true);
    resolve(page([98, 97]));
    await reading;
    expect(h.state().loading).toBe(false);
    expect(h.messages().map(m => m.id)).toEqual(["97", "98", "99", "100", "101"]);
  });

  it("saves and restores bounded context membership through the actual Store cache path", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    const old = { ...message(1), id: "isolated-history", chatId: "chat-product" };
    vi.spyOn(transport, "getMessageContext").mockResolvedValue([old]);
    expect(await store.getState().loadMessage("chat-product", old.id, { forceContext: true })).toBe(true);
    expect(await store.getState().rebuildCachedSnapshot()).toBe(true);
    const snapshot = await transport.loadCachedSnapshot();
    expect(snapshot?.historyContexts).toContainEqual({ chatId: "chat-product", topicId: undefined, targetId: old.id, messageIds: [old.id] });
    const restored = createTelegramStore(new MockTelegramTransport({ cachedSnapshot: snapshot }));
    await restored.getState().initialize();
    const state = restored.getState();
    expect(state.messages.get("chat-product")?.some(m => m.id === old.id)).toBe(true);
    expect(projectHistoryWindow(state.messages.get("chat-product")!, state.histories.get("chat-product")?.view).some(m => m.id === old.id)).toBe(false);
    expect(migrateCachedSnapshot({ ...snapshot, historyContexts: [{ chatId: "chat-product", targetId: old.id, messageIds: [1] }] }))
      .toMatchObject({ health: "healthy", snapshot: { historyContexts: [] } });
  });

  it("isolates a single-message fallback when the context endpoint omits its target", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    const old = { ...message(1), id: "fallback-target", chatId: "chat-product" };
    vi.spyOn(transport, "getMessageContext").mockResolvedValue([]);
    vi.spyOn(transport, "getMessage").mockResolvedValue(old);
    store.getState().focusHistoryWindow("chat-product", old.id);
    expect(await store.getState().loadMessage("chat-product", old.id)).toBe(true);
    expect(store.getState().histories.get("chat-product")?.view?.id).toBe(`context:${old.id}`);
    store.getState().focusHistoryWindow("chat-product");
    const state = store.getState();
    expect(projectHistoryWindow(state.messages.get("chat-product")!, state.histories.get("chat-product")?.view).some(m => m.id === old.id)).toBe(false);
  });
});
