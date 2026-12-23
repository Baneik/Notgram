import { afterEach, describe, expect, it, vi } from "vitest";
import { MockTelegramTransport } from "../telegram/mockTransport";
import { mockSnapshot } from "../telegram/mockData";
import { FORUM_ALL_TOPIC_ID } from "../telegram/types";
import type { TelegramEventListener } from "../telegram/transport";
import type { BlockedSender, Chat, ChatHistoryPage, DeviceSession, Message, NewChatKind } from "../telegram/types";
import { createTelegramStore } from "./telegramStore";
import { attachmentOutbox } from "./attachmentOutbox";
import { messageFromOutbox } from "./telegramStore.outbox";
import { pendingCachedIdsAfterConfirmation, reachedCachedHistoryBoundary } from "./telegramStore.messages";

const message = (id: string): Message => ({
  ...structuredClone(mockSnapshot.messages.find((item) => item.chatId === "chat-product")!),
  id,
  sentAt: "2026-09-08T00:00:00.000Z",
});
class RecoveryTransport extends MockTelegramTransport {
  events?: TelegramEventListener;
  source = [message("before-sleep")];
  historyCalls = 0;
  failNext = false;
  listCalls = 0;
  override async connect(listener: TelegramEventListener) {
    this.events = listener;
    return super.connect(listener);
  }
  override async loadMoreChats() {
    this.listCalls += 1;
    return { hasMore: false, loadedCount: 0 };
  }
  override async loadChatHistory(chatId: string): Promise<ChatHistoryPage> {
    if (chatId !== "chat-product") return super.loadChatHistory(chatId);
    this.historyCalls += 1;
    if (this.failNext) {
      this.failNext = false;
      throw new Error("history timeout");
    }
    return { messages: this.source, messageIds: this.source.map((item) => item.id), loadedCount: this.source.length, hasMore: false };
  }
}

describe("account switch recovery", () => {
  afterEach(() => vi.useRealTimers());

  const setup = async () => {
    const transport = new RecoveryTransport();
    const reload = vi.fn();
    const store = createTelegramStore(transport, reload);
    await store.getState().initialize();
    const primary = store.getState().accounts[0];
    const accounts = [primary, { ...primary, id: "secondary", userId: "second-user" }];
    store.setState({ accounts });
    // The stubbed selection below does not change the Mock's own active account.
    vi.spyOn(transport, "loadCachedSnapshot").mockResolvedValue(undefined);
    const select = vi.spyOn(transport, "selectAccount").mockImplementation(async activeAccountId => {
      transport.setConnectionStatus("online");
      return { activeAccountId, accounts };
    });
    const disconnect = vi.spyOn(transport, "disconnect");
    return { store, transport, reload, select, disconnect };
  };

  it("keeps the original session live when saving its snapshot fails before disconnect", async () => {
    const { store, transport, reload, select, disconnect } = await setup();
    vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("save failed"));
    const previous = store.getState();
    expect(await previous.switchAccount("secondary")).toBe(false);
    expect(store.getState()).toMatchObject({
      activeAccountId: previous.activeAccountId, accountError: "save failed",
      accountPending: false, accountSwitching: false, connectionStatus: "online",
    });
    expect(store.getState().messages).toBe(previous.messages);
    expect(disconnect).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    transport.setConnectionStatus("waitingForNetwork");
    expect(store.getState().connectionStatus).toBe("waitingForNetwork");
    expect(await store.getState().switchAccount("secondary")).toBe(true);
  });

  it("does not let a retired device-session request overwrite the new account error", async () => {
    const { store, transport } = await setup();
    let finish!: (value: DeviceSession[]) => void;
    vi.spyOn(transport, "getActiveSessions").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const oldRead = store.getState().getActiveSessions();
    expect(await store.getState().switchAccount("secondary")).toBe(true);
    store.setState({ operationError: "current account error" });
    finish([]);
    await expect(oldRead).resolves.toEqual([]);
    expect(store.getState().operationError).toBe("current account error");
  });

  it("does not let a device-session failure cross a same-account reconnect", async () => {
    const { store, transport } = await setup();
    let failRead!: (error: Error) => void;
    vi.spyOn(transport, "getActiveSessions").mockImplementationOnce(() => new Promise((_resolve, reject) => { failRead = reject; }));
    const oldRead = store.getState().getActiveSessions();
    const events = transport.events!;
    events({ type: "connection.changed", status: "offline" });
    events({ type: "connection.changed", status: "online" });
    await new Promise(resolve => setTimeout(resolve, 0));
    store.setState({ operationError: "reconnected account error" });
    failRead(new Error("old connection failure"));
    await expect(oldRead).resolves.toEqual([]);
    expect(store.getState().operationError).toBe("reconnected account error");
  });

  it.each(["disconnect", "selectAccount", "connect"] as const)(
    "retires the previous listener and reloads if %s fails after teardown begins", async step => {
      const { store, transport, reload, select } = await setup();
      const previous = store.getState();
      const events = transport.events!;
      vi.spyOn(transport, step).mockRejectedValueOnce(new Error("switch failed"));
      expect(await previous.switchAccount("secondary")).toBe(false);
      events({ type: "connection.changed", status: "online" });
      expect(store.getState()).toMatchObject({
        activeAccountId: step === "connect" ? "secondary" : previous.activeAccountId,
        accountPending: false, accountSwitching: false, accountError: "switch failed",
        connectionStatus: "offline",
      });
      expect(select).toHaveBeenCalledTimes(step === "disconnect" ? 0 : 1);
      expect(reload).toHaveBeenCalledTimes(1);
    },
  );

  it("publishes the new identity only after clearing old data and keeps the switch pending through history", async () => {
    const { store, transport, reload } = await setup();
    const previous = store.getState();
    const previousEvents = transport.events!;
    let firstSelected: typeof previous | undefined;
    const unsubscribe = store.subscribe(state => {
      if (state.activeAccountId === "secondary") firstSelected ??= state;
    });
    let finish!: (page: ChatHistoryPage) => void;
    vi.spyOn(transport, "loadChatHistory").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const switching = previous.switchAccount("secondary");
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect(store.getState().accountPending).toBe(true);
    expect(await store.getState().switchAccount(previous.activeAccountId)).toBe(false);
    previousEvents({ type: "connection.changed", status: "offline" });
    finish({ messages: [message("new")], messageIds: ["new"], loadedCount: 1, hasMore: false });
    expect(await switching).toBe(true);
    unsubscribe();
    expect(firstSelected?.messages.size).toBe(0);
    expect(firstSelected?.chats.size).toBe(0);
    expect(firstSelected?.currentUserId).toBeUndefined();
    expect(store.getState()).toMatchObject({
      activeAccountId: "secondary", connectionStatus: "online", accountPending: false, accountSwitching: false,
    });
    expect(store.getState().messages.get("chat-product")?.map(item => item.id)).toEqual(["new"]);
    expect(reload).not.toHaveBeenCalled();
  });

  it("drops a late page from the old account even when the chat ID is reused", async () => {
    const { store, transport } = await setup();
    store.setState({ histories: new Map([["chat-product", { initialized: true, loading: false, hasMore: true }]]) });
    let finish!: (page: ChatHistoryPage) => void;
    vi.spyOn(transport, "loadChatHistory").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const old = store.getState().loadMoreHistory("chat-product");
    transport.source = [message("new")];
    expect(await store.getState().switchAccount("secondary")).toBe(true);
    finish({ messages: [message("obsolete")], messageIds: ["obsolete"], loadedCount: 1, hasMore: true });
    await old;
    expect(store.getState().messages.get("chat-product")?.map(item => item.id)).toEqual(["new"]);
    expect(store.getState().histories.get("chat-product")?.hasMore).toBe(false);
  });

  const createChats = (store: ReturnType<typeof createTelegramStore>, kind: NewChatKind) =>
    Promise.all([
      store.getState().startPrivateChat("u-jules"),
      store.getState().createChat({ kind, title: "New chat", memberUserIds: [] }),
    ]);

  const delayCreation = (transport: RecoveryTransport, kind: NewChatKind) => {
    let finish!: (fail?: boolean) => void;
    const gate = new Promise<void>((resolve, reject) => {
      finish = fail => fail ? reject(new Error("creation failed")) : resolve();
    });
    const result = async (id: string, type: Chat["kind"]): Promise<Chat> => {
      await gate;
      return { ...mockSnapshot.chats[0], id, kind: type, title: "New chat" };
    };
    vi.spyOn(transport, "createPrivateChat").mockImplementationOnce(() => result("private", "direct"));
    vi.spyOn(transport, "createChat").mockImplementationOnce(() => result("created", kind === "channel" ? "channel" : "group"));
    return finish;
  };

  it.each([
    ["basicGroup", "switched"], ["channel", "save failed"], ["supergroup", "disconnect failed"],
  ] as const)("retires private and %s creation when the account switch ends with %s", async (kind, outcome) => {
    vi.useFakeTimers();
    const { store, transport, disconnect } = await setup();
    const save = vi.spyOn(transport, "saveCachedSnapshot");
    const finish = delayCreation(transport, kind);
    const old = createChats(store, kind);
    if (outcome === "save failed") save.mockRejectedValueOnce(new Error(outcome));
    if (outcome === "disconnect failed") disconnect.mockRejectedValueOnce(new Error(outcome));
    const switching = store.getState().switchAccount("secondary");
    expect(store.getState()).toMatchObject({ chatCreationPending: false, contactPendingUserId: undefined });
    expect(await createChats(store, kind)).toEqual([undefined, undefined]);
    expect(transport.createPrivateChat).toHaveBeenCalledTimes(1);
    expect(transport.createChat).toHaveBeenCalledTimes(1);
    expect(await switching).toBe(outcome === "switched");
    await vi.advanceTimersByTimeAsync(15_000);
    save.mockClear();
    store.setState({ chatFilter: "archive", contactsError: "current", operationError: "current" });
    const before = store.getState();
    finish();
    expect(await old).toEqual([undefined, undefined]);
    expect(store.getState()).toBe(before);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    [true, true], [true, false], [false, true], [false, false],
  ])("protects replacement requests (switched: %s, old requests failed: %s)", async (switched, failed) => {
    const { store, transport } = await setup();
    const finishOld = delayCreation(transport, "channel");
    const old = createChats(store, "channel");
    if (!switched) vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("save failed"));
    expect(await store.getState().switchAccount("secondary")).toBe(switched);
    const finishNew = delayCreation(transport, "supergroup");
    const current = createChats(store, "supergroup");
    finishOld(failed);
    expect(await old).toEqual([undefined, undefined]);
    expect(store.getState()).toMatchObject({
      contactPendingUserId: "u-jules", chatCreationPending: true, contactsError: undefined, operationError: undefined,
    });
    finishNew();
    expect(await current).toEqual(["private", "created"]);
    expect(store.getState().activeChatId).toBe("created");
  });

  it("only returns the latest private chat for navigation without replacing a group submission", async () => {
    const { store, transport } = await setup();
    const finish = delayCreation(transport, "basicGroup");
    const first = createChats(store, "basicGroup");
    const latest = await store.getState().startPrivateChat("u-mia");
    expect(latest).toBeDefined();
    expect(await store.getState().createChat({ kind: "channel", title: "Duplicate", memberUserIds: [] })).toBeUndefined();
    expect(transport.createChat).toHaveBeenCalledTimes(1);
    finish();
    expect(await first).toEqual([undefined, "created"]);
    expect(store.getState().chats.has("private")).toBe(false);
    expect(store.getState().chats.has(latest!)).toBe(true);
  });

  it.each(["logout failed", "closed"])("retires chat creation on %s", async outcome => {
    const { store, transport } = await setup();
    const finish = delayCreation(transport, "basicGroup");
    const old = createChats(store, "basicGroup");
    if (outcome === "closed") {
      transport.events?.({ type: "authorization.changed", state: { kind: "closed" } });
      expect(await createChats(store, "channel")).toEqual([undefined, undefined]);
    } else {
      vi.spyOn(transport, "logOut").mockRejectedValueOnce(new Error(outcome));
      expect(await store.getState().logOutCurrentAccount()).toBe(false);
    }
    expect(store.getState()).toMatchObject({ contactPendingUserId: undefined, chatCreationPending: false });
    const before = store.getState();
    finish();
    expect(await old).toEqual([undefined, undefined]);
    expect(store.getState()).toBe(before);
  });

  it.each([true, false])("keeps private and channel requests through network recovery (failed: %s)", async failed => {
    vi.useFakeTimers();
    const { store, transport } = await setup();
    const finish = delayCreation(transport, "channel");
    const current = createChats(store, "channel");
    transport.setConnectionStatus("waitingForNetwork");
    transport.setConnectionStatus("online");
    transport.events?.({ type: "sync.required" });
    await vi.advanceTimersByTimeAsync(15_000);
    const save = vi.spyOn(transport, "saveCachedSnapshot");
    expect(store.getState()).toMatchObject({ contactPendingUserId: "u-jules", chatCreationPending: true });
    finish(failed);
    expect(await current).toEqual(failed ? [undefined, undefined] : ["private", "created"]);
    expect(store.getState()).toMatchObject({ contactPendingUserId: undefined, chatCreationPending: false });
    await vi.advanceTimersByTimeAsync(15_000);
    if (failed) {
      expect(store.getState()).toMatchObject({ contactsError: "creation failed", operationError: "creation failed" });
      expect(save).not.toHaveBeenCalled();
    } else {
      expect(store.getState().messages.get("created")).toEqual([]);
      expect(save).toHaveBeenCalledWith(expect.objectContaining({
        activeChatId: "created", chatFilter: "main", chats: expect.arrayContaining([
          expect.objectContaining({ id: "private" }), expect.objectContaining({ id: "created", kind: "channel" }),
        ]),
      }));
    }
  });

  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  };

  describe("workspace media", () => {
    const source = "https://notgram-media.localhost/91?session=4&lease=2";

    it.each(["switched", "save failed", "logout failed", "closed"])(
      "releases a late stream and ignores file actions after the workspace is retired (%s)", async outcome => {
        const { store, transport } = await setup();
        const stream = deferred<string>(), open = deferred<void>(), save = deferred<void>();
        const download = deferred<void>(), cancel = deferred<void>(), recovery = deferred<void>();
        vi.spyOn(transport, "streamFile").mockReturnValueOnce(stream.promise);
        const suspend = vi.spyOn(transport, "suspendFileStream");
        vi.spyOn(transport, "openFile").mockReturnValueOnce(open.promise);
        vi.spyOn(transport, "saveFileToDownloads").mockReturnValueOnce(save.promise);
        vi.spyOn(transport, "cancelFileDownload").mockReturnValueOnce(cancel.promise);
        vi.spyOn(transport, "downloadFile").mockReturnValueOnce(download.promise);
        const recover = vi.spyOn(transport, "recoverFile").mockReturnValueOnce(recovery.promise);
        const state = store.getState();
        const old = Promise.all([
          state.streamFile(91, 4096), state.openFile("old", 91), state.recoverFile(91),
          state.saveFileToDownloads("old", "old.jpg"), state.cancelFileDownload(91),
          state.downloadFile(91, "old.jpg").then(() => "saved", () => "retired"),
        ]);
        if (outcome === "closed") transport.events?.({ type: "authorization.changed", state: { kind: "closed" } });
        else if (outcome === "logout failed") {
          vi.spyOn(transport, "logOut").mockRejectedValueOnce(new Error(outcome));
          expect(await state.logOutCurrentAccount()).toBe(false);
        } else {
          if (outcome === "save failed") vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error(outcome));
          expect(await state.switchAccount("secondary")).toBe(outcome === "switched");
        }
        store.setState({ operationError: "current" });
        stream.resolve(source);
        open.reject(new Error("missing"));
        save.reject(new Error("old save error"));
        recovery.resolve();
        download.resolve();
        cancel.resolve();
        expect(await old).toEqual([undefined, false, false, undefined, undefined, "retired"]);
        expect(suspend).toHaveBeenCalledExactlyOnceWith(91, source);
        expect(recover).toHaveBeenCalledOnce();
        expect(store.getState().operationError).toBe("current");
      },
    );

    it("blocks new media actions during logout and admits fresh requests if it fails", async () => {
      const { store, transport } = await setup();
      const leave = deferred<void>();
      vi.spyOn(transport, "logOut").mockReturnValueOnce(leave.promise);
      const stream = vi.spyOn(transport, "streamFile").mockResolvedValue(source);
      const save = vi.spyOn(transport, "saveFileAs");
      const directory = vi.spyOn(transport, "openDownloadDirectory");
      const download = vi.spyOn(transport, "downloadFile");
      const cache = vi.spyOn(transport, "cacheFile");
      const state = store.getState();
      const leaving = state.logOutCurrentAccount();
      expect(await state.streamFile(91, 4096)).toBeUndefined();
      await state.saveFileAs("old", "old.jpg");
      await state.openDownloadDirectory();
      await expect(state.downloadFile(91, "old.jpg")).rejects.toThrow();
      await expect(state.cacheFile(91)).rejects.toThrow();
      for (const operation of [stream, save, directory, download, cache]) expect(operation).not.toHaveBeenCalled();
      leave.reject(new Error("logout failed"));
      expect(await leaving).toBe(false);
      expect(await state.streamFile(91, 4096)).toBe(source);
      await state.cacheFile(91);
      expect(cache).toHaveBeenCalledOnce();
    });

    it("retains the stream and file recovery through a network interruption", async () => {
      const { store, transport } = await setup();
      const stream = deferred<string>(), recovery = deferred<void>();
      vi.spyOn(transport, "streamFile").mockReturnValueOnce(stream.promise);
      const suspend = vi.spyOn(transport, "suspendFileStream");
      vi.spyOn(transport, "recoverFile").mockReturnValueOnce(recovery.promise);
      const current = Promise.all([store.getState().streamFile(91, 4096), store.getState().recoverFile(91)]);
      transport.setConnectionStatus("waitingForNetwork");
      transport.setConnectionStatus("online");
      stream.resolve(source);
      recovery.resolve();
      expect(await current).toEqual([source, true]);
      expect(suspend).not.toHaveBeenCalled();
    });

    it("does not reopen media on the detached transport when shutdown fails", async () => {
      const { store, transport, disconnect, reload } = await setup();
      const stream = vi.spyOn(transport, "streamFile");
      const recover = vi.spyOn(transport, "recoverFile");
      disconnect.mockRejectedValueOnce(new Error("shutdown failed"));
      expect(await store.getState().switchAccount("secondary")).toBe(false);
      expect(reload).toHaveBeenCalledOnce();
      expect(await store.getState().streamFile(91, 4096)).toBeUndefined();
      expect(await store.getState().recoverFile(91)).toBe(false);
      expect(stream).not.toHaveBeenCalled();
      expect(recover).not.toHaveBeenCalled();
    });
  });

  describe("read requests", () => {
    const chatId = "chat-product";
    const mention = { ...message("mention"), outgoing: false, containsUnreadMention: true };

    it.each(["save", "logout"])("releases the chat queue even when %s fails", async failure => {
      const { store, transport } = await setup();
      const old = deferred<void>();
      const read = vi.spyOn(transport, "markChatRead").mockResolvedValue(undefined).mockReturnValueOnce(old.promise);
      const first = store.getState().markActiveChatRead();
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      const queued = store.getState().markActiveChatRead();
      vi.spyOn(transport, failure === "save" ? "saveCachedSnapshot" : "logOut").mockRejectedValueOnce(new Error(failure));
      const leaving = failure === "save" ? store.getState().switchAccount("secondary") : store.getState().logOutCurrentAccount();
      const during = store.getState().markActiveChatRead();
      expect(await leaving).toBe(false);
      store.setState({ operationError: "current" });
      const next = store.getState().markActiveChatRead();
      try {
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
        await Promise.all([first, queued, during, next]);
      } finally {
        old.reject(new Error("retired"));
      }
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(read).toHaveBeenCalledTimes(2);
      expect(store.getState().operationError).toBe("current");
    });

    it("cancels delayed reads and ignores events during logout without losing later reads", async () => {
      const { store, transport } = await setup();
      vi.useFakeTimers();
      const read = vi.spyOn(transport, "markChatRead").mockResolvedValue(undefined);
      const logout = deferred<void>();
      vi.spyOn(transport, "logOut").mockReturnValueOnce(logout.promise);
      const incoming = (id: string) => transport.events!({
        type: "message.upsert", message: { ...message(id), outgoing: false }, animateEntrance: true,
      });
      incoming("before");
      const leaving = store.getState().logOutCurrentAccount();
      await vi.advanceTimersByTimeAsync(150);
      incoming("during");
      logout.reject(new Error("logout failed"));
      expect(await leaving).toBe(false);
      await vi.advanceTimersByTimeAsync(150);
      expect(read).not.toHaveBeenCalled();
      incoming("after");
      incoming("latest");
      await vi.advanceTimersByTimeAsync(150);
      expect(read).toHaveBeenCalledExactlyOnceWith(chatId);
    });

    it("does not let an old folder read finish a replacement account's operation", async () => {
      const { store, transport } = await setup();
      const old = deferred<void>();
      const current = deferred<void>();
      const read = vi.spyOn(transport, "markChatRead").mockResolvedValue(undefined).mockReturnValueOnce(old.promise);
      const previous = store.getState().markChatFolderRead("folder:work");
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      expect(await store.getState().switchAccount("secondary")).toBe(true);
      read.mockReturnValueOnce(current.promise);
      const next = store.getState().markChatFolderRead("folder:work");
      old.resolve();
      expect(await previous).toBe(false);
      expect(store.getState().folderManagementPending).toBe(true);
      current.resolve();
      expect(await next).toBe(true);
      expect(store.getState().folderManagementPending).toBe(false);
    });

    it("ignores topic acknowledgements after a failed logout", async () => {
      const { store, transport } = await setup();
      const old = deferred<void>();
      const read = vi.spyOn(transport, "markForumTopicRead").mockReturnValueOnce(old.promise);
      store.getState().selectChat("chat-forum", { forumTopicId: "12" });
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      vi.spyOn(transport, "logOut").mockRejectedValueOnce(new Error("logout failed"));
      expect(await store.getState().logOutCurrentAccount()).toBe(false);
      old.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(store.getState().forumTopics.get("chat-forum")?.find(topic => topic.id === "12")?.unreadCount).toBe(3);
      expect(store.getState().chats.get("chat-forum")?.unreadCount).toBe(4);
    });

    it("does not turn a delayed topic read into a whole-group read on navigation", async () => {
      const { store, transport } = await setup();
      await store.getState().loadForumTopics("chat-forum");
      vi.useFakeTimers();
      const read = vi.spyOn(transport, "markChatRead");
      store.getState().selectChat("chat-forum", { forumTopicId: "12", deferHistory: true });
      transport.events!({ type: "message.upsert", message: {
        ...message("new-topic-message"), outgoing: false, chatId: "chat-forum", topicId: "12",
      } });
      store.getState().selectChat("chat-forum", { forumTopicId: FORUM_ALL_TOPIC_ID, deferHistory: true });
      await vi.advanceTimersByTimeAsync(150);
      expect(read).not.toHaveBeenCalledWith("chat-forum");
      await store.getState().markActiveChatRead();
      expect(read).toHaveBeenCalledExactlyOnceWith("chat-forum");
    });

    it.each(["before", "during"])("does not start a receipt for history requested %s a failed switch", async when => {
      const { store, transport } = await setup();
      await store.getState().loadForumTopics("chat-forum");
      const history = deferred<ChatHistoryPage>();
      const page = await transport.loadForumTopicHistory("chat-forum", "12");
      const load = vi.spyOn(transport, "loadForumTopicHistory").mockReturnValueOnce(history.promise);
      const read = vi.spyOn(transport, "markForumTopicRead");
      const select = () => store.getState().selectChat("chat-forum", { forumTopicId: "12" });
      vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("save failed"));
      if (when === "before") select();
      const leaving = store.getState().switchAccount("secondary");
      if (when === "during") select();
      expect(await leaving).toBe(false);
      await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
      history.resolve(page);
      await vi.waitFor(() => expect(store.getState().messages.get("chat-forum")?.some(
        item => item.id === "forum-release-1",
      )).toBe(true));
      expect(read).not.toHaveBeenCalled();
      await store.getState().markActiveChatRead();
      expect(read).toHaveBeenCalledExactlyOnceWith("chat-forum", "12", "forum-release-1");
    });

    it.each(["markMessageThreadRead", "viewChannelMessages"] as const)(
      "releases %s callers without reporting a stale success", async method => {
        const { store, transport } = await setup();
        const target = method === "viewChannelMessages" ? "chat-release" : chatId;
        const item = { ...message("visible"), chatId: target, outgoing: false, isChannelPost: target !== chatId };
        store.setState({ activeChatId: target, messages: new Map([[target, [item]]]) });
        const old = deferred<void>();
        const read = vi.spyOn(transport, method).mockReturnValueOnce(old.promise);
        const visible = () => store.getState()[method](target, [item.id]);
        const pending = visible();
        expect(read).toHaveBeenCalledOnce();
        vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("save failed"));
        const leaving = store.getState().switchAccount("secondary");
        expect(await visible()).toBe(false);
        expect(await leaving).toBe(false);
        expect(await pending).toBe(false);
        old.resolve();
        expect(await visible()).toBe(true);
        expect(read).toHaveBeenCalledTimes(2);
      },
    );

    it.each(["switch", "new sender", "new message"])("preserves unread reactions after %s", async change => {
      const { store, transport } = await setup();
      const old = deferred<void>();
      const read = vi.spyOn(transport, "markAllChatReactionsRead").mockReturnValueOnce(old.promise);
      const reaction = (id: string, senderId: string) => transport.events!({ type: "message.upsert", message: {
        ...message(id), outgoing: true, containsUnreadReaction: true,
        unreadReactions: [{ senderId, type: { kind: "emoji", emoji: "👍" } }],
      } });
      transport.events!({ type: "chat.upsert", chat: { ...store.getState().chats.get(chatId)!, unreadReactionCount: 1 } });
      reaction("first", "u-mia");
      store.getState().dismissMessageAttention(chatId, ["first"]);
      expect(read).toHaveBeenCalledOnce();
      const latest = change === "new message" ? "second" : "first";
      if (change === "switch") {
        vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("save failed"));
        expect(await store.getState().switchAccount("secondary")).toBe(false);
      } else {
        reaction(latest, "u-jules");
      }
      old.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(store.getState().unreadAttentionMessageIds.get(chatId)).toContain(latest);
      expect(store.getState().chats.get(chatId)?.unreadReactionCount).toBe(1);
      store.getState().dismissMessageAttention(chatId, [latest]);
      expect(read).toHaveBeenCalledTimes(2);
    });

    it("keeps the pending mention across recovery but releases it on a failed account switch", async () => {
      const { store, transport } = await setup();
      const old = deferred<void>();
      const current = deferred<void>();
      const read = vi.spyOn(transport, "markMessageAttentionRead")
        .mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
      transport.events!({ type: "message.upsert", message: mention });
      const dismiss = () => store.getState().dismissMessageAttention(chatId, [mention.id]);
      dismiss();
      transport.setConnectionStatus("offline");
      transport.setConnectionStatus("online");
      transport.events!({ type: "sync.required" });
      dismiss();
      expect(read).toHaveBeenCalledOnce();
      vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("save failed"));
      const leaving = store.getState().switchAccount("secondary");
      dismiss();
      expect(await leaving).toBe(false);
      expect(read).toHaveBeenCalledOnce();
      dismiss();
      expect(read).toHaveBeenCalledTimes(2);
      store.setState({ operationError: "current" });
      old.reject(new Error("retired"));
      await new Promise(resolve => setTimeout(resolve, 0));
      dismiss();
      expect(read).toHaveBeenCalledTimes(2);
      expect(store.getState().operationError).toBe("current");
      current.resolve();
    });

    it("does not transfer in-flight attention locks to a migrated group", async () => {
      const { store, transport } = await setup();
      const old = deferred<void>();
      const read = vi.spyOn(transport, "markMessageAttentionRead").mockReturnValueOnce(old.promise);
      transport.events!({ type: "message.upsert", message: mention });
      store.getState().dismissMessageAttention(chatId, [mention.id]);
      transport.events!({ type: "chat.migrated", fromChatId: chatId, toChatId: "upgraded" });
      old.reject(new Error("retired"));
      await new Promise(resolve => setTimeout(resolve, 0));
      store.getState().dismissMessageAttention("upgraded", [mention.id]);
      expect(read.mock.calls).toEqual([[chatId, [mention.id]], ["upgraded", [mention.id]]]);
      expect(store.getState().operationError).toBeUndefined();
    });

    it("stops paged mention recovery when logout starts, even if it fails", async () => {
      const { store, transport } = await setup();
      const old = deferred<Awaited<ReturnType<typeof transport.searchChatMessages>>>();
      const search = vi.spyOn(transport, "searchChatMessages").mockReturnValueOnce(old.promise);
      transport.events!({ type: "chat.upsert", chat: { ...store.getState().chats.get(chatId)!, unreadMentionCount: 2 } });
      const loading = store.getState().refreshUnreadMentions(chatId);
      vi.spyOn(transport, "logOut").mockRejectedValueOnce(new Error("logout failed"));
      expect(await store.getState().logOutCurrentAccount()).toBe(false);
      old.resolve({ messages: [mention], hasMore: true, nextFromMessageId: mention.id });
      await loading;
      expect(search).toHaveBeenCalledOnce();
      expect(store.getState().unreadAttentionMessageIds.get(chatId)).toBeUndefined();
    });
  });

  describe("message edits and deletion", () => {
    const chatId = "chat-product";
    const id = "before-sleep";
    const allowed = { canEdit: true, canReply: true, canForward: true,
      canDeleteOnlyForSelf: true, canDeleteForAllUsers: true };
    const setupWrites = async () => {
      const context = await setup();
      const { store, transport } = context;
      const target = { ...message(id), outgoing: true, content: { kind: "text" as const, text: "original" } };
      transport.source = [target];
      transport.events!({ type: "message.upsert", message: target });
      const check = vi.spyOn(transport, "getMessageProperties").mockResolvedValue(allowed);
      const edit = vi.spyOn(transport, "editMessage").mockResolvedValue(undefined);
      const remove = vi.spyOn(transport, "deleteMessage").mockResolvedValue(undefined);
      const submit = () => Promise.all([
        store.getState().editMessage(id, "edited", [], chatId),
        store.getState().deleteMessage(id, false, chatId),
        store.getState().deleteMessagesFromChat(chatId, [id], true),
      ]);
      return { ...context, target, check, edit, remove, submit };
    };

    it.each(["switched", "save failed", "logout failed", "closed"])(
      "retires permissions before dispatch on %s, including attempts during the transition", async outcome => {
        const { store, transport, check, edit, remove, submit } = await setupWrites();
        const permission = deferred<typeof allowed>();
        check.mockReturnValue(permission.promise);
        const old = submit();
        expect(check).toHaveBeenCalledTimes(3);
        if (outcome === "save failed") vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error(outcome));
        if (outcome === "logout failed") vi.spyOn(transport, "logOut").mockRejectedValueOnce(new Error(outcome));
        if (outcome === "closed") transport.events!({ type: "authorization.changed", state: { kind: "closed" } });
        const transition = outcome === "closed" ? false : outcome === "logout failed"
          ? store.getState().logOutCurrentAccount() : store.getState().switchAccount("secondary");
        const during = submit();
        expect(await transition).toBe(outcome === "switched");
        store.setState({ operationError: "current" });
        permission.resolve(allowed);
        for (const pending of [old, during]) await expect(pending).resolves.toEqual([false, false, false]);
        expect(check).toHaveBeenCalledTimes(3);
        expect(edit).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        expect(store.getState().operationError).toBe("current");
      },
    );

    it.each(["success", "failure"])("ignores a late %s after reusing both IDs", async outcome => {
      const { store, transport, edit, remove, submit, target } = await setupWrites();
      const ack = deferred<void>();
      edit.mockReturnValue(ack.promise);
      remove.mockReturnValue(ack.promise);
      const previous = store.getState();
      const old = submit();
      await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
      expect(edit.mock.calls[0][1]).toBe(previous.messageActionSignal);
      expect(await previous.switchAccount("secondary")).toBe(true);
      expect(previous.messageActionSignal.aborted).toBe(true);
      transport.events!({ type: "message.upsert", message: target });
      store.setState({ operationError: "current" });
      const before = store.getState();
      if (outcome === "success") ack.resolve();
      else ack.reject(new Error("old"));
      await expect(old).resolves.toEqual([false, false, false]);
      expect(store.getState()).toBe(before);
      transport.events!({ type: "message.upsert", message: { ...target, editedAt: "current" } });
      expect(store.getState().messages.get(chatId)?.find(item => item.id === id)?.editedAt).toBe("current");
    });

    it("drops late edits, deletions and upload cancellations when logout fails before disconnect", async () => {
      const { store, transport, edit, remove, submit } = await setupWrites();
      const ack = deferred<void>();
      edit.mockReturnValue(ack.promise);
      remove.mockReturnValue(ack.promise);
      vi.spyOn(transport, "cancelFileUpload").mockReturnValue(ack.promise);
      vi.spyOn(transport, "logOut").mockRejectedValueOnce(new Error("logout failed"));
      const pending = submit();
      const upload = store.getState().cancelFileUpload(id, chatId);
      await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
      expect(await store.getState().logOutCurrentAccount()).toBe(false);
      store.setState({ operationError: "current" });
      const before = store.getState();
      ack.resolve();
      await expect(pending).resolves.toEqual([false, false, false]);
      await upload;
      expect(store.getState()).toBe(before);
    });

    it("pins each action to the original chat across navigation and sync recovery", async () => {
      const { store, transport, check, edit, remove, target } = await setupWrites();
      const other = "chat-release";
      const state = store.getState();
      store.setState({ activeChatId: other });
      expect(await state.editMessage(id, "wrong")).toBe(false);
      expect(await state.deleteMessage(id, false, other)).toBe(false);
      expect(await state.deleteMessagesFromChat(other, [id], false)).toBe(false);
      expect(check).not.toHaveBeenCalled();
      transport.events!({ type: "message.upsert", message: { ...target, chatId: other } });
      const permission = deferred<typeof allowed>();
      check.mockReturnValue(permission.promise);
      const editing = state.editMessage(id, "edited", undefined, chatId);
      const deleting = state.deleteMessage(id, false, chatId);
      transport.setConnectionStatus("waitingForNetwork");
      transport.setConnectionStatus("online");
      permission.resolve(allowed);
      await expect(editing).resolves.toBe(true);
      await expect(deleting).resolves.toBe(true);
      expect(edit).toHaveBeenCalledWith(expect.objectContaining({ chatId, messageId: id }), state.messageActionSignal);
      expect(remove).toHaveBeenCalledExactlyOnceWith({ chatId, messageId: id, revoke: false });
      expect(store.getState().messages.get(other)?.some(item => item.id === id)).toBe(true);
    });

    it.each(["retained", "removed", "edited", "denied"])("rejects a target %s while checking permissions", async change => {
      const { store, check, edit, remove, target, submit } = await setupWrites();
      const permission = deferred<typeof allowed>();
      check.mockReturnValue(permission.promise);
      const pending = submit();
      if (change !== "denied") store.setState(state => ({
        messages: new Map(state.messages).set(chatId, change === "removed" ? [] : [
          { ...target, isLocallyDeleted: change === "retained", editedAt: "new" },
        ]),
      }));
      permission.resolve(change === "denied" ? { ...allowed, canEdit: false,
        canDeleteOnlyForSelf: false, canDeleteForAllUsers: false } : allowed);
      await expect(pending).resolves.toEqual([false, false, false]);
      expect(edit).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    });

    it.each(["delete", "cancel upload"])("keeps %s cleanup tied to the original outbox owner", async action => {
      const { store, transport, check, edit, remove } = await setupWrites();
      const item = { id: "queued", chatId, createdAt: new Date().toISOString(), status: "failed" as const,
        text: "", attachments: [{ storageId: "test", name: "test", mimeType: "text/plain", size: 5,
          lastModified: 0, fingerprint: "test", kind: "document" as const }] };
      const projected = messageFromOutbox(item, "self");
      store.setState(state => ({ outbox: [item], messages: new Map(state.messages).set(chatId, [projected]) }));
      const state = store.getState();
      const cleanup = deferred<void>();
      const discard = vi.spyOn(attachmentOutbox, "remove").mockReturnValue(cleanup.promise);
      try {
        expect(await state.editMessage(projected.id, "wrong", [], chatId)).toBe(false);
        expect(await state.deleteMessage(projected.id, true, chatId)).toBe(false);
        expect(await state.deleteMessage(projected.id, false, "chat-release")).toBe(false);
        await state.cancelFileUpload(projected.id, "chat-release");
        expect(store.getState().outbox).toEqual([item]);
        const pending = action === "delete" ? state.deleteMessage(projected.id, false, chatId)
          : state.cancelFileUpload(projected.id, chatId);
        await vi.waitFor(() => expect(discard).toHaveBeenCalledExactlyOnceWith(item.id, state.activeAccountId));
        expect(store.getState().outbox).toEqual([]);
        expect(check).not.toHaveBeenCalled();
        expect(edit).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("save failed"));
        expect(await state.switchAccount("secondary")).toBe(false);
        store.setState({ operationError: "current" });
        cleanup.resolve();
        expect(await pending).toBe(action === "delete" ? false : undefined);
        expect(store.getState().operationError).toBe("current");
      } finally {
        discard.mockRestore();
      }
    });
  });

  describe("raw messages and bot callbacks", () => {
    const chatId = "chat-product";
    const id = "before-sleep";
    const answer = { text: "Page", showAlert: true, url: "https://example.org" };

    it.each(["switched", "save failed", "disconnect failed", "logout failed", "closed"])(
      "retires old answers, missing results and failures on %s", async outcome => {
        const { store, transport, disconnect } = await setup();
        const raw = deferred<string>();
        const empty = deferred<undefined>();
        const callback = deferred<typeof answer>();
        const failure = deferred<never>();
        const read = vi.spyOn(transport, "getRawMessage")
          .mockReturnValueOnce(raw.promise).mockReturnValueOnce(failure.promise).mockReturnValueOnce(empty.promise);
        const press = vi.spyOn(transport, "getCallbackQueryAnswer")
          .mockReturnValueOnce(callback.promise).mockReturnValueOnce(failure.promise);
        const state = store.getState();
        const query = () => Promise.all([
          state.loadRawMessage(chatId, id), state.getCallbackQueryAnswer(id, "page", chatId),
        ]);
        const success = query();
        const failed = query();
        const missing = state.loadRawMessage(chatId, id);
        if (outcome === "save failed") vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error(outcome));
        if (outcome === "disconnect failed") disconnect.mockRejectedValueOnce(new Error(outcome));
        if (outcome === "logout failed") vi.spyOn(transport, "logOut").mockRejectedValueOnce(new Error(outcome));
        if (outcome === "closed") transport.events!({ type: "authorization.changed", state: { kind: "closed" } });
        const switching = outcome === "closed" ? false : outcome === "logout failed"
          ? state.logOutCurrentAccount() : state.switchAccount("secondary");
        const during = query();
        expect(state.messageActionSignal.aborted).toBe(true);
        expect(read).toHaveBeenCalledWith(chatId, id, state.messageActionSignal);
        expect(await switching).toBe(outcome === "switched");
        store.setState({ operationError: "current" });
        raw.resolve("old");
        callback.resolve(answer);
        await expect(success).resolves.toEqual([undefined, undefined]);
        expect(store.getState().operationError).toBe("current");
        failure.reject(new Error("late"));
        empty.resolve(undefined);
        await expect(failed).resolves.toEqual([undefined, undefined]);
        await expect(missing).resolves.toBeUndefined();
        await expect(during).resolves.toEqual([undefined, undefined]);
        expect(store.getState().operationError).toBe("current");
        expect(read).toHaveBeenCalledTimes(3);
        expect(press).toHaveBeenCalledTimes(2);
        if (outcome === "switched" || outcome === "save failed" || outcome === "logout failed") {
          const current = store.getState().messageActionSignal;
          expect(current.aborted).toBe(false);
          read.mockResolvedValueOnce("fresh");
          press.mockResolvedValueOnce(answer);
          await expect(query()).resolves.toEqual(["fresh", answer]);
          expect(read).toHaveBeenLastCalledWith(chatId, id, current);
        }
      },
    );

    it("routes a discussion button and raw lookup by chat even when the post shares its ID", async () => {
      const { store, transport } = await setup();
      const comment = { ...message(id), chatId: "linked-group", messageThreadId: "root" };
      transport.events!({ type: "message.upsert", message: comment });
      const state = store.getState();
      const read = vi.spyOn(transport, "getRawMessage").mockResolvedValue("comment");
      const press = vi.spyOn(transport, "getCallbackQueryAnswer").mockResolvedValue(answer);
      await expect(state.getCallbackQueryAnswer(id, "page", "missing")).resolves.toBeUndefined();
      await expect(state.loadRawMessage("missing", id)).resolves.toBeUndefined();
      await expect(state.getCallbackQueryAnswer(id, "page", comment.chatId)).resolves.toEqual(answer);
      await expect(state.loadRawMessage(comment.chatId, id)).resolves.toBe("comment");
      expect(press).toHaveBeenCalledExactlyOnceWith(comment.chatId, id, "page");
      expect(read).toHaveBeenCalledExactlyOnceWith(comment.chatId, id, expect.any(AbortSignal));
      await state.getCallbackQueryAnswer(id, "active");
      expect(press).toHaveBeenLastCalledWith(chatId, id, "active");
    });

    it("discards results when the original message is deleted", async () => {
      const { store, transport } = await setup();
      const state = store.getState();
      vi.spyOn(transport, "getRawMessage").mockResolvedValue("removed");
      vi.spyOn(transport, "getCallbackQueryAnswer").mockResolvedValue(answer);
      const pending = Promise.all([state.loadRawMessage(chatId, id), state.getCallbackQueryAnswer(id, "page", chatId)]);
      transport.events!({ type: "message.remove", chatId, messageId: id, immediate: true, permanent: true });
      store.setState({ operationError: "current" });
      await expect(pending).resolves.toEqual([undefined, undefined]);
      expect(store.getState().operationError).toBe("current");
    });

    it("ignores callback and link errors after the keyboard is replaced", async () => {
      const { store, transport } = await setup();
      const controller = new AbortController();
      const failure = deferred<never>();
      const callback = vi.spyOn(transport, "getCallbackQueryAnswer").mockReturnValue(failure.promise);
      const resolve = vi.spyOn(transport, "resolveTelegramLink").mockReturnValue(failure.promise);
      const state = store.getState();
      const start = () => Promise.all([
        state.getCallbackQueryAnswer(id, "page", chatId, controller.signal),
        state.resolveTelegramLink("https://t.me/notgram_bot", controller.signal),
      ]);
      const pending = start();
      controller.abort();
      store.setState({ operationError: "current" });
      failure.reject(new Error("late"));
      await expect(pending).resolves.toEqual([undefined, undefined]);
      await expect(start()).resolves.toEqual([undefined, undefined]);
      expect(callback).toHaveBeenCalledTimes(1);
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(store.getState().operationError).toBe("current");
    });

    it("drops a bot link resolved after a failed logout even on the same account", async () => {
      const { store, transport } = await setup();
      const result = deferred<Awaited<ReturnType<typeof transport.resolveTelegramLink>>>();
      vi.spyOn(transport, "resolveTelegramLink").mockReturnValueOnce(result.promise);
      vi.spyOn(transport, "logOut").mockRejectedValueOnce(new Error("logout failed"));
      const pending = store.getState().resolveTelegramLink("https://t.me/notgram_bot?start=old");
      expect(await store.getState().logOutCurrentAccount()).toBe(false);
      store.setState({ operationError: "current" });
      result.resolve({ kind: "botStart", chatId, botUserId: "42", autostart: true, parameter: "old" });
      await expect(pending).resolves.toBeUndefined();
      expect(store.getState().operationError).toBe("current");
    });

    it.each(["raw", "callback"])("rechecks a %s result if clearing the error starts a switch", async action => {
      const { store, transport } = await setup();
      vi.spyOn(transport, "getRawMessage").mockResolvedValue("old");
      vi.spyOn(transport, "getCallbackQueryAnswer").mockResolvedValue(answer);
      store.setState({ operationError: "previous" });
      let switching: Promise<boolean> | undefined;
      const unsubscribe = store.subscribe(state => {
        if (state.operationError) return;
        unsubscribe();
        switching = state.switchAccount("secondary");
      });
      const state = store.getState();
      await expect(action === "raw" ? state.loadRawMessage(chatId, id) : state.getCallbackQueryAnswer(id, "page", chatId))
        .resolves.toBeUndefined();
      expect(await switching).toBe(true);
    });

    it("reports current errors and keeps requests through same-account network recovery", async () => {
      const { store, transport } = await setup();
      const state = store.getState();
      const read = vi.spyOn(transport, "getRawMessage").mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("raw unavailable")).mockResolvedValueOnce("current");
      const press = vi.spyOn(transport, "getCallbackQueryAnswer")
        .mockRejectedValueOnce(new Error("callback unavailable")).mockResolvedValueOnce(answer);
      await expect(state.loadRawMessage(chatId, id)).resolves.toBeUndefined();
      expect(store.getState().operationError).toBeTruthy();
      await state.loadRawMessage(chatId, id);
      expect(store.getState().operationError).toBe("raw unavailable");
      await state.getCallbackQueryAnswer(id, "page", chatId);
      expect(store.getState().operationError).toBe("callback unavailable");
      const pending = Promise.all([state.loadRawMessage(chatId, id), state.getCallbackQueryAnswer(id, "page", chatId)]);
      transport.setConnectionStatus("waitingForNetwork");
      transport.setConnectionStatus("online");
      transport.events!({ type: "sync.required" });
      await expect(pending).resolves.toEqual(["current", answer]);
      expect(store.getState().operationError).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(3);
      expect(press).toHaveBeenCalledTimes(2);
    });
  });

  describe("reactions and poll votes", () => {
    const chatId = "chat-product";
    const id = "before-sleep";
    const type = { kind: "emoji", emoji: "👍" } as const;
    const poll = mockSnapshot.messages.find(item => item.id === "p-poll")!;
    const setupActions = async () => {
      const context = await setup();
      const { store, transport } = context;
      const target = { ...structuredClone(poll), id, interaction: undefined };
      transport.source = [target];
      transport.events!({ type: "message.upsert", message: target });
      const current = () => store.getState().messages.get(chatId)!.find(item => item.id === id)!;
      return { ...context, current };
    };

    it.each(["switched", "save failed", "disconnect failed", "logout failed", "closed"])(
      "retires optimistic changes, sender pages and poll errors on %s", async outcome => {
        const { store, transport, disconnect, current } = await setupActions();
        const failure = deferred<never>();
        const page = deferred<{ totalCount: number; senders: [] }>();
        const react = vi.spyOn(transport, "setMessageReaction").mockReturnValue(failure.promise);
        const vote = vi.spyOn(transport, "setPollAnswer").mockReturnValue(failure.promise);
        const senders = vi.spyOn(transport, "getMessageReactionSenders").mockReturnValue(page.promise);
        const save = vi.spyOn(transport, "saveCachedSnapshot");
        const state = store.getState();
        const pending = Promise.all([
          state.setMessageReaction(id, type.emoji, true, chatId),
          state.setPollAnswer(id, [1], chatId),
          state.getMessageReactionSenders(id, type, "next", chatId),
        ]);
        expect(current().interaction?.reactions[0].chosen).toBe(true);
        if (outcome === "save failed") save.mockRejectedValueOnce(new Error(outcome));
        if (outcome === "disconnect failed") disconnect.mockRejectedValueOnce(new Error(outcome));
        if (outcome === "logout failed") vi.spyOn(transport, "logOut").mockRejectedValueOnce(new Error(outcome));
        if (outcome === "closed") transport.events!({ type: "authorization.changed", state: { kind: "closed" } });
        const switching = outcome === "closed" ? false : outcome === "logout failed"
          ? state.logOutCurrentAccount() : state.switchAccount("secondary");
        const during = Promise.all([
          state.setMessageReaction(id, "🔥", true, chatId),
          state.setPollAnswer(id, [], chatId),
          state.getMessageReactionSenders(id, type, undefined, chatId),
        ]);
        expect(await switching).toBe(outcome === "switched");
        if (outcome !== "closed") {
          const saved = save.mock.calls[0][0].messages.find(item => item.id === id);
          expect(saved).toBeDefined();
          expect(saved?.interaction).toBeUndefined();
          expect(current().interaction).toBeUndefined();
          // Reuse the exact same chat, message and selected emoji in the surviving workspace.
          transport.events!({ type: "message.upsert", message: {
            ...current(), interaction: { viewCount: 4, forwardCount: 0, replyCount: 0,
              reactions: [{ type, totalCount: 9, chosen: true, recentSenderIds: ["new"] }] },
          } });
        }
        store.setState({ operationError: "current" });
        const before = store.getState().messages;
        failure.reject(new Error("retired"));
        page.resolve({ totalCount: 8, senders: [] });
        for (const result of [pending, during]) {
          await expect(result).resolves.toEqual([undefined, false, { totalCount: 0, senders: [] }]);
        }
        expect(react).toHaveBeenCalledTimes(1);
        expect(vote).toHaveBeenCalledTimes(1);
        expect(senders).toHaveBeenCalledTimes(1);
        expect(store.getState().messages).toBe(before);
        expect(store.getState().operationError).toBe("current");
      },
    );

    it("ignores old successes and sender errors without saving a new account snapshot", async () => {
      vi.useFakeTimers();
      const { store, transport } = await setupActions();
      const ack = deferred<void>();
      const page = deferred<never>();
      vi.spyOn(transport, "setMessageReaction").mockReturnValueOnce(ack.promise);
      vi.spyOn(transport, "setPollAnswer").mockReturnValueOnce(ack.promise);
      vi.spyOn(transport, "getMessageReactionSenders").mockReturnValueOnce(page.promise);
      const state = store.getState();
      const pending = Promise.all([
        state.setMessageReaction(id, type.emoji, true, chatId), state.setPollAnswer(id, [], chatId),
        state.getMessageReactionSenders(id, type, undefined, chatId),
      ]);
      expect(await state.switchAccount("secondary")).toBe(true);
      await vi.advanceTimersByTimeAsync(15_000);
      const save = vi.spyOn(transport, "saveCachedSnapshot");
      store.setState({ operationError: "current" });
      ack.resolve();
      page.reject(new Error("retired sender list"));
      await expect(pending).resolves.toEqual([undefined, false, { totalCount: 0, senders: [] }]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(store.getState().operationError).toBe("current");
      expect(save).not.toHaveBeenCalled();
    });

    it("never falls back to another chat or sends a vote for a non-poll", async () => {
      const { store, transport, current } = await setupActions();
      const react = vi.spyOn(transport, "setMessageReaction");
      const vote = vi.spyOn(transport, "setPollAnswer");
      const senders = vi.spyOn(transport, "getMessageReactionSenders");
      const state = store.getState();
      await state.setMessageReaction(id, type.emoji, true, "missing");
      await expect(state.setPollAnswer(id, [1], "missing")).resolves.toBe(false);
      await expect(state.getMessageReactionSenders(id, type, "", "missing")).rejects.toThrow();
      transport.events!({ type: "message.upsert", message: { ...current(), content: { kind: "text", text: "edited" } } });
      await expect(state.setPollAnswer(id, [1], chatId)).resolves.toBe(false);
      expect(react).not.toHaveBeenCalled();
      expect(vote).not.toHaveBeenCalled();
      expect(senders).not.toHaveBeenCalled();
    });

    it("keeps concurrent edits and confirmed emoji when another optimistic reaction fails", async () => {
      const { store, transport, current } = await setupActions();
      const first = deferred<void>();
      vi.spyOn(transport, "setMessageReaction").mockReturnValueOnce(first.promise).mockResolvedValueOnce(undefined);
      const pending = store.getState().setMessageReaction(id, type.emoji, true, chatId);
      await store.getState().setMessageReaction(id, "🔥", true, chatId);
      transport.events!({ type: "message.upsert", message: {
        ...current(), isPinned: true, interaction: { ...current().interaction!, viewCount: 7 },
      } });
      const save = vi.spyOn(transport, "saveCachedSnapshot");
      expect(await store.getState().rebuildCachedSnapshot()).toBe(true);
      const saved = save.mock.calls[0][0].messages.find(item => item.id === id);
      expect(current().interaction?.reactions).toHaveLength(2);
      first.reject(new Error("failed reaction"));
      await pending;
      expect(store.getState().operationError).toBe("failed reaction");
      expect(current()).toMatchObject({ isPinned: true, interaction: {
        viewCount: 7, reactions: [{ type: { emoji: "🔥" }, chosen: true }],
      } });
      expect(saved?.interaction).toEqual(current().interaction);
    });

    it("preserves a newer view count as overlapping reactions roll back one by one", async () => {
      const { store, transport, current } = await setupActions();
      const first = deferred<void>();
      const second = deferred<void>();
      vi.spyOn(transport, "setMessageReaction").mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const state = store.getState();
      const thumbs = state.setMessageReaction(id, type.emoji, true, chatId);
      const fire = state.setMessageReaction(id, "🔥", true, chatId);
      transport.events!({ type: "message.upsert", message: {
        ...current(), interaction: { ...current().interaction!, viewCount: 7 },
      } });
      first.reject(new Error("first failure"));
      await thumbs;
      expect(current().interaction).toMatchObject({ viewCount: 7, reactions: [{ type: { emoji: "🔥" } }] });
      second.reject(new Error("second failure"));
      await fire;
      expect(current().interaction).toMatchObject({ viewCount: 7, reactions: [] });
    });

    it("does not overwrite a replacement reaction list or resurrect a deleted message", async () => {
      const { store, transport, current } = await setupActions();
      const first = deferred<void>();
      const second = deferred<void>();
      vi.spyOn(transport, "setMessageReaction").mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const state = store.getState();
      const add = state.setMessageReaction(id, type.emoji, true, chatId);
      const updated = { ...current().interaction!,
        reactions: [{ type, chosen: true, totalCount: 5, recentSenderIds: ["self", "another"] }] };
      transport.events!({ type: "message.upsert", message: { ...current(), interaction: updated } });
      first.reject(new Error("late"));
      await add;
      expect(current().interaction).toEqual(updated);
      const remove = state.setMessageReaction(id, type.emoji, false, chatId);
      transport.events!({ type: "message.remove", chatId, messageId: id, immediate: true, permanent: true });
      second.reject(new Error("deleted"));
      await remove;
      expect(current()).toBeUndefined();
    });

    it("keeps a confirmed add when the overlapping removal of the same emoji fails", async () => {
      const { store, transport, current } = await setupActions();
      const add = deferred<void>();
      const remove = deferred<void>();
      vi.spyOn(transport, "setMessageReaction").mockReturnValueOnce(add.promise).mockReturnValueOnce(remove.promise);
      const state = store.getState();
      const adding = state.setMessageReaction(id, type.emoji, true, chatId);
      const removing = state.setMessageReaction(id, type.emoji, false, chatId);
      add.resolve();
      await adding;
      expect(current().interaction?.reactions).toEqual([]);
      remove.reject(new Error("not removed"));
      await removing;
      expect(current().interaction?.reactions).toMatchObject([{ type, chosen: true, totalCount: 1 }]);
    });

    it("only rolls back the current request when toggling the same emoji again", async () => {
      const { store, transport, current } = await setupActions();
      const first = deferred<void>();
      vi.spyOn(transport, "setMessageReaction").mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
      const state = store.getState();
      const pending = state.setMessageReaction(id, type.emoji, true, chatId);
      await state.setMessageReaction(id, type.emoji, false, chatId);
      await state.setMessageReaction(id, type.emoji, true, chatId);
      const latest = current();
      first.reject(new Error("old toggle"));
      await pending;
      expect(current()).toBe(latest);
      expect(store.getState().operationError).toBeUndefined();
    });

    it("keeps current errors and restores the last removed reaction with its sender list", async () => {
      const { store, transport, current } = await setupActions();
      const interaction = { viewCount: 5, forwardCount: 1, replyCount: 2,
        reactions: [{ type, chosen: true, totalCount: 1, recentSenderIds: ["self"] }] };
      transport.events!({ type: "message.upsert", message: { ...current(), interaction } });
      vi.spyOn(transport, "setMessageReaction").mockRejectedValueOnce(new Error("cannot remove"));
      vi.spyOn(transport, "getMessageReactionSenders").mockRejectedValueOnce(new Error("unavailable"));
      vi.spyOn(transport, "setPollAnswer").mockRejectedValueOnce(new Error("vote closed"));
      const state = store.getState();
      const removal = state.setMessageReaction(id, type.emoji, false, chatId);
      expect(current().interaction?.reactions).toEqual([]);
      await removal;
      expect(current().interaction).toEqual(interaction);
      expect(store.getState().operationError).toBe("cannot remove");
      await expect(state.getMessageReactionSenders(id, type, "", chatId)).rejects.toThrow("unavailable");
      await expect(state.setPollAnswer(id, [0], chatId)).resolves.toBe(false);
      expect(store.getState().operationError).toBe("vote closed");
    });

    it("keeps actions through same-account recovery without replaying them", async () => {
      const { store, transport } = await setupActions();
      const ack = deferred<void>();
      const react = vi.spyOn(transport, "setMessageReaction").mockReturnValueOnce(ack.promise);
      const vote = vi.spyOn(transport, "setPollAnswer").mockReturnValueOnce(ack.promise);
      const senders = vi.spyOn(transport, "getMessageReactionSenders").mockResolvedValueOnce({ totalCount: 3, senders: [] });
      const state = store.getState();
      const pending = Promise.all([
        state.setMessageReaction(id, type.emoji, true, chatId), state.setPollAnswer(id, [1], chatId),
        state.getMessageReactionSenders(id, type, "more", chatId),
      ]);
      transport.setConnectionStatus("waitingForNetwork");
      transport.setConnectionStatus("online");
      transport.events!({ type: "sync.required" });
      ack.resolve();
      await expect(pending).resolves.toEqual([undefined, true, { totalCount: 3, senders: [] }]);
      expect(react).toHaveBeenCalledExactlyOnceWith({ chatId, messageId: id, emoji: type.emoji, chosen: true });
      expect(vote).toHaveBeenCalledExactlyOnceWith({ chatId, messageId: id, optionPositions: [1] });
      expect(senders).toHaveBeenCalledExactlyOnceWith({ chatId, messageId: id, type, offset: "more", limit: 100 });
    });
  });

  describe("pinned messages", () => {
    const chatId = "chat-product";
    const id = "before-sleep";
    const allowed = {
      canReply: true, canEdit: false, canDeleteOnlyForSelf: true, canDeleteForAllUsers: false,
      canForward: true, canPin: true,
    };

    it.each(["switched", "save failed", "disconnect failed", "logout failed", "closed"])(
      "retires permission checks and pinned lists on %s", async outcome => {
        const { store, transport, disconnect } = await setup();
        const permission = deferred<typeof allowed>();
        const list = deferred<Message[]>();
        const properties = vi.spyOn(transport, "getMessageProperties").mockReturnValue(permission.promise);
        const read = vi.spyOn(transport, "getPinnedMessages").mockReturnValueOnce(list.promise);
        const pin = vi.spyOn(transport, "pinMessage").mockResolvedValue(undefined);
        const unpin = vi.spyOn(transport, "unpinMessage").mockResolvedValue(undefined);
        const state = store.getState();
        const pending = Promise.all([
          state.pinMessage(id, true, false, chatId), state.unpinMessage(id, chatId),
          state.loadMessageProperties(chatId, id, true), state.loadPinnedMessages(chatId),
        ]);
        expect(properties).toHaveBeenCalledTimes(3);
        if (outcome === "save failed") vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error(outcome));
        if (outcome === "disconnect failed") disconnect.mockRejectedValueOnce(new Error(outcome));
        if (outcome === "logout failed") vi.spyOn(transport, "logOut").mockRejectedValueOnce(new Error(outcome));
        if (outcome === "closed") transport.events?.({ type: "authorization.changed", state: { kind: "closed" } });
        const switching = outcome === "closed" ? false : outcome === "logout failed"
          ? state.logOutCurrentAccount() : state.switchAccount("secondary");
        const during = Promise.all([state.pinMessage(id, true, false, chatId), state.loadPinnedMessages(chatId)]);
        expect(await switching).toBe(outcome === "switched");
        store.setState({ operationError: "current" });
        permission.resolve(allowed);
        list.resolve([{ ...message("old"), isPinned: true }]);
        expect(await pending).toEqual([false, false, undefined, []]);
        expect(await during).toEqual([false, []]);
        expect(read).toHaveBeenCalledTimes(1);
        expect(properties).toHaveBeenCalledTimes(3);
        expect(pin).not.toHaveBeenCalled();
        expect(unpin).not.toHaveBeenCalled();
        expect(store.getState().operationError).toBe("current");
      },
    );

    it.each([true, false])("ignores old acknowledgements for the same chat and message (pin: %s)", async pinned => {
      vi.useFakeTimers();
      const { store, transport } = await setup();
      const change = deferred<void>();
      vi.spyOn(transport, "getMessageProperties").mockResolvedValue(allowed);
      const write = vi.spyOn(transport, pinned ? "pinMessage" : "unpinMessage").mockReturnValueOnce(change.promise);
      const old = pinned ? store.getState().pinMessage(id, false, true, chatId) : store.getState().unpinMessage(id, chatId);
      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
      expect(await store.getState().switchAccount("secondary")).toBe(true);
      await vi.advanceTimersByTimeAsync(15_000);
      const save = vi.spyOn(transport, "saveCachedSnapshot");
      store.setState({ operationError: "current" });
      const before = store.getState().messages;
      expect(before.get(chatId)?.some(item => item.id === id)).toBe(true);
      change.resolve();
      expect(await old).toBe(false);
      expect(store.getState().messages).toBe(before);
      expect(store.getState().operationError).toBe("current");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(save).not.toHaveBeenCalled();
    });

    it("keeps the current error when old pin reads, permissions and mutations fail", async () => {
      const { store, transport } = await setup();
      const failure = deferred<never>();
      const write = vi.spyOn(transport, "unpinMessage").mockReturnValueOnce(failure.promise);
      vi.spyOn(transport, "getMessageProperties").mockResolvedValueOnce(allowed).mockReturnValueOnce(failure.promise);
      vi.spyOn(transport, "getPinnedMessages").mockReturnValueOnce(failure.promise);
      const state = store.getState();
      const old = Promise.all([state.unpinMessage(id, chatId), state.pinMessage(id, true, false, chatId), state.loadPinnedMessages(chatId)]);
      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
      expect(await state.switchAccount("secondary")).toBe(true);
      store.setState({ operationError: "current" });
      failure.reject(new Error("old error"));
      expect(await old).toEqual([false, false, []]);
      expect(store.getState().operationError).toBe("current");
    });

    it("requires the exact chat and a still current message when permission arrives", async () => {
      const { store, transport } = await setup();
      const permission = deferred<typeof allowed>();
      const properties = vi.spyOn(transport, "getMessageProperties").mockReturnValueOnce(permission.promise);
      const write = vi.spyOn(transport, "unpinMessage");
      expect(await store.getState().unpinMessage(id, "other-chat")).toBe(false);
      expect(properties).not.toHaveBeenCalled();
      const old = store.getState().unpinMessage(id, chatId);
      transport.events?.({ type: "message.remove", chatId, messageId: id, immediate: true, permanent: true });
      permission.resolve(allowed);
      expect(await old).toBe(false);
      expect(write).not.toHaveBeenCalled();
    });

    it("keeps the original chat and notification options through network recovery", async () => {
      const { store, transport } = await setup();
      const permission = deferred<typeof allowed>();
      const properties = vi.spyOn(transport, "getMessageProperties").mockReturnValueOnce(permission.promise);
      const write = vi.spyOn(transport, "pinMessage").mockResolvedValue(undefined);
      const pin = store.getState().pinMessage(id, true, false, chatId);
      transport.setConnectionStatus("waitingForNetwork");
      transport.setConnectionStatus("online");
      transport.events?.({ type: "sync.required" });
      permission.resolve(allowed);
      expect(await pin).toBe(true);
      expect(write).toHaveBeenCalledExactlyOnceWith({ chatId, messageId: id, disableNotification: true, onlyForSelf: false });
      expect(store.getState().messages.get(chatId)?.find(item => item.id === id)?.isPinned).toBe(true);
      expect(properties).toHaveBeenCalledTimes(1);
    });
  });

  describe("Telegram block list", () => {
    const sender = (title: string, kind: BlockedSender["kind"] = "user"): BlockedSender => ({
      id: "42", kind, title, avatar: { label: title, color: "#73808c" },
    });

    it.each(["switched", "save failed", "disconnect failed", "logout failed", "closed"])(
      "retires the list and unconfirmed changes on %s", async outcome => {
        const { store, transport, disconnect } = await setup();
        const list = deferred<BlockedSender[]>();
        const change = deferred<void>();
        const read = vi.spyOn(transport, "getBlockedSenders").mockReturnValueOnce(list.promise);
        const write = vi.spyOn(transport, "setMessageSenderBlocked")
          .mockReturnValueOnce(change.promise).mockReturnValueOnce(change.promise);
        const { loadBlockedSenders, setMessageSenderBlocked, switchAccount, logOutCurrentAccount } = store.getState();
        const oldList = loadBlockedSenders();
        const block = setMessageSenderBlocked("42", "chat", true);
        const unblock = setMessageSenderBlocked("42", "user", false);
        if (outcome === "save failed") vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error(outcome));
        if (outcome === "disconnect failed") disconnect.mockRejectedValueOnce(new Error(outcome));
        if (outcome === "logout failed") vi.spyOn(transport, "logOut").mockRejectedValueOnce(new Error(outcome));
        if (outcome === "closed") transport.events?.({ type: "authorization.changed", state: { kind: "closed" } });
        const switching = outcome === "closed" ? false : outcome === "logout failed" ? logOutCurrentAccount() : switchAccount("secondary");
        expect(store.getState().blockedSendersLoading).toBe(false);
        await loadBlockedSenders();
        expect(await setMessageSenderBlocked("42", "chat", true)).toBe(false);
        expect(write).toHaveBeenCalledTimes(2);
        expect(await switching).toBe(outcome === "switched");
        store.setState({ blockedSenders: [sender("Current")], operationError: "current" });
        change.resolve();
        list.resolve([sender("Old")]);
        await oldList;
        expect(await Promise.all([block, unblock])).toEqual([false, false]);
        expect(read).toHaveBeenCalledTimes(1);
        expect(store.getState()).toMatchObject({
          blockedSenders: [sender("Current")], blockedSendersLoading: false, operationError: "current",
        });
      },
    );

    it.each([[true, true], [true, false], [false, true], [false, false]])(
      "protects a new read from an old post-block refresh (switched: %s, old read failed: %s)", async (switched, failed) => {
        const { store, transport } = await setup();
        const old = deferred<BlockedSender[]>();
        const current = deferred<BlockedSender[]>();
        const read = vi.spyOn(transport, "getBlockedSenders")
          .mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
        vi.spyOn(transport, "setMessageSenderBlocked").mockResolvedValue(undefined);
        const block = store.getState().setMessageSenderBlocked("42", "user", true);
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
        if (!switched) vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("save failed"));
        expect(await store.getState().switchAccount("secondary")).toBe(switched);
        store.setState({ operationError: "current" });
        const loading = store.getState().loadBlockedSenders();
        if (failed) old.reject(new Error("old error"));
        else old.resolve([sender("Old")]);
        expect(await block).toBe(false);
        expect(store.getState()).toMatchObject({ blockedSenders: [], blockedSendersLoading: true, operationError: "current" });
        current.resolve([sender("Current")]);
        await loading;
        expect(store.getState()).toMatchObject({
          blockedSenders: [sender("Current")], blockedSendersLoading: false, operationError: "current",
        });
      },
    );

    it("ignores old list and write failures while the same sender is pending in the next account", async () => {
      const { store, transport } = await setup();
      const list = deferred<BlockedSender[]>();
      const old = deferred<void>();
      const next = deferred<void>();
      vi.spyOn(transport, "getBlockedSenders").mockReturnValueOnce(list.promise);
      vi.spyOn(transport, "setMessageSenderBlocked").mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
      const { loadBlockedSenders, setMessageSenderBlocked, switchAccount } = store.getState();
      const loading = loadBlockedSenders();
      const first = setMessageSenderBlocked("42", "user", false);
      expect(await switchAccount("secondary")).toBe(true);
      store.setState({ blockedSenders: [sender("Current")], operationError: "current" });
      const second = setMessageSenderBlocked("42", "user", false);
      list.reject(new Error("old list"));
      old.reject(new Error("old write"));
      await loading;
      expect(await first).toBe(false);
      expect(store.getState().operationError).toBe("current");
      next.resolve();
      expect(await second).toBe(true);
      expect(store.getState()).toMatchObject({ blockedSenders: [], operationError: undefined });
    });

    it("keeps the latest read and a confirmed unblock of a user sharing a channel ID", async () => {
      const { store, transport } = await setup();
      const first = deferred<BlockedSender[]>();
      const second = deferred<BlockedSender[]>();
      vi.spyOn(transport, "getBlockedSenders").mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      vi.spyOn(transport, "setMessageSenderBlocked").mockResolvedValue(undefined);
      const { loadBlockedSenders, setMessageSenderBlocked } = store.getState();
      const older = loadBlockedSenders();
      const latest = loadBlockedSenders();
      first.reject(new Error("stale"));
      await older;
      expect(store.getState()).toMatchObject({ blockedSendersLoading: true, operationError: undefined });
      expect(await setMessageSenderBlocked("42", "user", false)).toBe(true);
      second.resolve([sender("User"), sender("Channel", "chat")]);
      await latest;
      expect(store.getState()).toMatchObject({ blockedSenders: [sender("Channel", "chat")], blockedSendersLoading: false });
    });

    it("only refreshes for the latest change to a sender and reports a current refresh failure", async () => {
      const { store, transport } = await setup();
      const first = deferred<void>();
      vi.spyOn(transport, "setMessageSenderBlocked").mockResolvedValue(undefined).mockReturnValueOnce(first.promise);
      const read = vi.spyOn(transport, "getBlockedSenders").mockRejectedValue(new Error("refresh failed"));
      const { setMessageSenderBlocked } = store.getState();
      const older = setMessageSenderBlocked("42", "user", true);
      expect(await setMessageSenderBlocked("42", "user", false)).toBe(true);
      first.resolve();
      expect(await older).toBe(false);
      expect(read).not.toHaveBeenCalled();
      expect(await setMessageSenderBlocked("42", "chat", true)).toBe(false);
      expect(store.getState()).toMatchObject({ blockedSendersLoading: false, operationError: "refresh failed" });
    });

    it.each([true, false])("keeps current reads and changes through network recovery (failure: %s)", async failed => {
      vi.useFakeTimers();
      const { store, transport } = await setup();
      const list = deferred<BlockedSender[]>();
      const change = deferred<void>();
      const read = vi.spyOn(transport, "getBlockedSenders").mockReturnValueOnce(list.promise)
        .mockResolvedValueOnce([sender("Blocked")]);
      const write = vi.spyOn(transport, "setMessageSenderBlocked").mockReturnValueOnce(change.promise);
      const loading = store.getState().loadBlockedSenders();
      const block = store.getState().setMessageSenderBlocked("42", "user", true);
      transport.setConnectionStatus("waitingForNetwork");
      transport.setConnectionStatus("online");
      transport.events?.({ type: "sync.required" });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(store.getState().blockedSendersLoading).toBe(true);
      if (failed) list.reject(new Error("list failed"));
      else list.resolve([sender("Initial")]);
      await loading;
      expect(store.getState()).toMatchObject({
        blockedSendersLoading: false, blockedSenders: failed ? [] : [sender("Initial")],
        operationError: failed ? "list failed" : undefined,
      });
      if (failed) change.reject(new Error("block failed"));
      else change.resolve();
      expect(await block).toBe(!failed);
      expect(write).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(failed ? 1 : 2);
      expect(store.getState()).toMatchObject({
        blockedSenders: failed ? [] : [sender("Blocked")], operationError: failed ? "block failed" : undefined,
      });
    });
  });

  it.each([true, false])("retires group lookups across a switch attempt (saved: %s)", async saved => {
    const { store, transport } = await setup();
    const data = await transport.getChatManagement("chat-product");
    const load = vi.spyOn(transport, "getChatManagement");
    let finish!: () => void;
    let finishCurrent!: () => void;
    load.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(data); }));
    load.mockImplementationOnce(() => new Promise(resolve => { finishCurrent = () => resolve(data); }));
    const old = store.getState().loadChatManagement("chat-product");
    transport.events?.({ type: "sync.required" });
    expect(store.getState().loadChatManagement("chat-product")).toBe(old);
    if (!saved) vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("save failed"));
    expect(await store.getState().switchAccount("secondary")).toBe(saved);
    const current = store.getState().loadChatManagement("chat-product");
    finish();
    expect(await old).toBeUndefined();
    expect(store.getState().loadChatManagement("chat-product")).toBe(current);
    finishCurrent();
    expect(await current).toMatchObject({ chatId: "chat-product" });
    expect(load).toHaveBeenCalledTimes(2);
    expect(store.getState().groupManagementLoading).toBe(false);
  });

  it("starts a fresh management page when returning to an already superseded offset", async () => {
    const { store, transport } = await setup();
    const data = await transport.getChatManagement("chat-product");
    let finish!: () => void;
    vi.spyOn(transport, "getChatManagement").mockImplementationOnce(() =>
      new Promise(resolve => { finish = () => resolve(data); }));
    const old = store.getState().loadChatManagement("chat-product");
    await store.getState().loadChatManagement("chat-product", 50);
    const current = store.getState().loadChatManagement("chat-product");
    finish();
    expect(await old).toBeUndefined();
    expect(await current).toMatchObject({ chatId: "chat-product", memberOffset: 0 });
  });

  it("cancels an old removal timer without publishing a change in the new account", async () => {
    vi.useFakeTimers();
    const { store, transport } = await setup();
    transport.events?.({
      type: "message.remove", chatId: "chat-product", messageId: "before-sleep", permanent: true, source: "local",
    });
    expect(store.getState().removingMessages.get("chat-product")).toHaveLength(1);
    expect(await store.getState().switchAccount("secondary")).toBe(true);
    const cleared = store.getState().removingMessages;
    expect(cleared.size).toBe(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(store.getState().removingMessages).toBe(cleared);
  });
});

describe("Store recovery synchronization", () => {
  afterEach(() => vi.useRealTimers());

  it("stops backfilling past the cached range without inferring deletion of missing IDs", () => {
    const cached = new Set(["100", "110"]);
    const returned = new Set(["120", "110", "99"]);
    expect(reachedCachedHistoryBoundary(cached, new Set(["120", "110"]))).toBe(false);
    expect(reachedCachedHistoryBoundary(cached, returned)).toBe(true);
    expect(pendingCachedIdsAfterConfirmation(cached, returned)).toEqual(new Set(["100"]));
  });

  it("refreshes one forum head page and bridges back to cache on reader input", async () => {
    class ForumRecoveryTransport extends RecoveryTransport {
      topicSource = [{ ...message("old-topic"), chatId: "chat-forum", topicId: "1" }];
      offset = 0;
      pages = 0;
      override resetSyncState() { super.resetSyncState(); this.offset = 0; }
      override async loadForumTopicHistory(chatId: string, topicId: string, limit = 30): Promise<ChatHistoryPage> {
        if (chatId !== "chat-forum" || topicId !== "1") return super.loadForumTopicHistory(chatId, topicId, limit);
        this.pages += 1;
        const messages = this.topicSource.slice(this.offset, this.offset + limit);
        this.offset += messages.length;
        return { messages, messageIds: messages.map((item) => item.id), loadedCount: messages.length, hasMore: this.offset < this.topicSource.length };
      }
    }
    const transport = new ForumRecoveryTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    await store.getState().selectChat("chat-forum");
    await vi.waitFor(() => expect(store.getState().forumTopics.get("chat-forum")?.length).toBeGreaterThan(0));
    await store.getState().selectForumTopic("1");
    await vi.waitFor(() => expect(store.getState().messages.get("chat-forum")?.some((item) => item.id === "old-topic")).toBe(true));
    const missed = Array.from({ length: 65 }, (_, index) => ({ ...message(`missed-${index}`), chatId: "chat-forum", topicId: "1" }));
    transport.topicSource = [...missed, ...transport.topicSource];
    transport.pages = 0;
    transport.setConnectionStatus("waitingForNetwork");
    transport.setConnectionStatus("online");
    await vi.waitFor(() => expect(store.getState().topicHistories.get("chat-forum:topic:1")?.recovery).toBe("paused"));
    expect(transport.pages).toBe(1);
    expect(store.getState().messages.get("chat-forum")?.filter((item) => item.id.startsWith("missed-"))).toHaveLength(30);
    await store.getState().loadMoreHistory("chat-forum");
    expect(transport.pages).toBe(2);
    await store.getState().loadMoreHistory("chat-forum");
    expect(store.getState().messages.get("chat-forum")?.filter((item) => item.id.startsWith("missed-"))).toHaveLength(65);
    expect(transport.pages).toBe(3);
    expect(store.getState().messages.get("chat-forum")?.some((item) => item.id === "old-topic")).toBe(true);
  });

  it.each(["reconnect", "wake"])("refreshes exhausted history and lists after %s without discarding visible messages", async (reason) => {
    const transport = new RecoveryTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    await store.getState().loadMoreChats();
    expect(store.getState().histories.get("chat-product")?.hasMore).toBe(false);
    const previousMessages = store.getState().messages;
    transport.source = [message("after-sleep"), ...transport.source];
    if (reason === "reconnect") {
      transport.setConnectionStatus("waitingForNetwork");
      transport.setConnectionStatus("online");
    } else {
      transport.events?.({ type: "sync.required" });
    }
    expect(store.getState().messages).toBe(previousMessages);
    await vi.waitFor(() => expect(store.getState().messages.get("chat-product")?.map((item) => item.id))
      .toEqual(expect.arrayContaining(["before-sleep", "after-sleep"])));
    expect(transport.historyCalls).toBe(2);
    expect(transport.listCalls).toBe(2);
  });

  it("does not let a pre-recovery page overwrite the new history state", async () => {
    const transport = new RecoveryTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    store.setState({ histories: new Map([["chat-product", { initialized: true, loading: false, hasMore: true }]]) });
    let finishOld!: (page: ChatHistoryPage) => void;
    vi.spyOn(transport, "loadChatHistory").mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    const oldLoad = store.getState().loadMoreHistory("chat-product");
    transport.source = [message("after-sleep"), ...transport.source];
    transport.setConnectionStatus("waitingForNetwork");
    transport.setConnectionStatus("online");
    await vi.waitFor(() => expect(store.getState().messages.get("chat-product")?.some((item) => item.id === "after-sleep")).toBe(true));
    finishOld({ messages: [message("obsolete")], messageIds: ["obsolete"], loadedCount: 1, hasMore: true });
    await oldLoad;
    expect(store.getState().messages.get("chat-product")?.some((item) => item.id === "obsolete")).toBe(false);
    expect(store.getState().histories.get("chat-product")?.hasMore).toBe(false);
  });

  it.each(["chat-product", "chat-forum"])("keeps cached %s usable while deduplicating background refreshes", async (chatId) => {
    const transport = new RecoveryTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    await store.getState().selectChat(chatId);
    if (chatId === "chat-forum") {
      await vi.waitFor(() => expect(store.getState().activeTopicId).toBeDefined());
    }
    const topicId = store.getState().activeTopicId;
    const key = topicId ? `${chatId}:topic:${topicId}` : chatId;
    const history = () => (topicId ? store.getState().topicHistories : store.getState().histories).get(key);
    await vi.waitFor(() => expect(history()?.loading).toBe(false));
    let finish!: (page: ChatHistoryPage) => void;
    const request = vi.spyOn(transport, topicId ? "loadForumTopicHistory" : "loadChatHistory")
      .mockImplementationOnce(() => new Promise<ChatHistoryPage>((resolve) => { finish = resolve; }));
    const previous = store.getState().messages;
    transport.events?.({ type: "sync.required" });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(history()).toMatchObject({ loading: true, background: true });
    expect(store.getState().messages).toBe(previous);
    const duplicate = store.getState().loadMoreHistory(chatId);
    expect(request).toHaveBeenCalledTimes(1);
    finish({ messages: [], messageIds: [], loadedCount: 0, hasMore: false });
    await duplicate;
    await vi.waitFor(() => expect(history()?.loading).toBe(false));
    expect(history()?.background).toBeFalsy();
  });

  it("retries a transient history error while the connection stays online", async () => {
    vi.useFakeTimers();
    const transport = new RecoveryTransport();
    transport.failNext = true;
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    expect(store.getState().operationError).toBe("history timeout");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(transport.historyCalls).toBe(2);
    expect(store.getState().messages.get("chat-product")?.some((item) => item.id === "before-sleep")).toBe(true);
    expect(store.getState().histories.get("chat-product")?.loading).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport.historyCalls).toBe(2);
  });

  it.each([false, true])("retries a stalled history page without needing another scroll (topic: %s)", async topic => {
    vi.useFakeTimers();
    const transport = new RecoveryTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    const chatId = topic ? "chat-forum" : "chat-product";
    const topicId = topic ? "1" : undefined;
    const older = { ...message("older-after-stall"), chatId, topicId };
    const history = vi.spyOn(transport, topic ? "loadForumTopicHistory" : "loadChatHistory")
      .mockResolvedValueOnce({ loadedCount: 0, hasMore: true, messageIds: [], messages: [], stalled: true })
      .mockResolvedValue({ loadedCount: 1, hasMore: false, messageIds: [older.id], messages: [older] });
    store.setState({ activeChatId: chatId, activeTopicId: topicId, histories: new Map(), topicHistories: new Map() });
    await store.getState().loadMoreHistory(chatId);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(history).toHaveBeenCalledTimes(2);
    expect(store.getState().messages.get(chatId)).toContainEqual(expect.objectContaining(older));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(history).toHaveBeenCalledTimes(2);
  });

  it("commits surviving messages but not a deletion or superseded outgoing ID from a late page", async () => {
    const transport = new RecoveryTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    const own = { ...message("temporary-own"), outgoing: true, delivery: "sending" as const };
    transport.events?.({ type: "message.upsert", message: own });
    store.setState({ histories: new Map() });
    let finish!: (page: ChatHistoryPage) => void;
    vi.spyOn(transport, "loadChatHistory").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const loading = store.getState().loadMoreHistory("chat-product");
    transport.events?.({ type: "message.remove", chatId: "chat-product", messageId: "before-sleep", permanent: true });
    transport.events?.({ type: "message.replace", oldMessageId: own.id, message: { ...own, id: "final-own", delivery: "sent" } });
    const survivor = message("survivor");
    finish({ messages: [transport.source[0], own, survivor], messageIds: ["before-sleep", own.id, survivor.id], loadedCount: 3, hasMore: false });
    await loading;
    const ids = store.getState().messages.get("chat-product")!.map(message => message.id);
    expect(ids).toContain("final-own");
    expect(ids).toContain("survivor");
    expect(ids).not.toContain("temporary-own");
    expect(ids).not.toContain("before-sleep");
  });

  it("refreshes the selected forum topic even after its history reached the end", async () => {
    const transport = new MockTelegramTransport();
    const history = vi.spyOn(transport, "loadForumTopicHistory");
    const topics = vi.spyOn(transport, "getForumTopics");
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    await store.getState().selectChat("chat-forum");
    await vi.waitFor(() => expect(store.getState().activeTopicId).toBeDefined());
    const topicId = store.getState().activeTopicId!;
    await vi.waitFor(() => expect(history).toHaveBeenCalled());
    history.mockClear();
    topics.mockClear();
    transport.setConnectionStatus("waitingForNetwork");
    transport.setConnectionStatus("online");
    await vi.waitFor(() => expect(history).toHaveBeenCalledWith("chat-forum", topicId, 30, { purpose: "refresh", fromMessageId: undefined }));
    expect(topics).toHaveBeenCalled();
    expect(store.getState().activeTopicId).toBe(topicId);
  });
});
