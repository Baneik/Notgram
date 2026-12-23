import { afterEach, expect, it, vi } from "vitest";
import { MockTelegramTransport } from "../telegram/mockTransport";
import { RetryableSendError, TdRequestError } from "../telegram/sendErrors";
import type { Message, OutgoingAttachment } from "../telegram/types";
import type { TelegramEventListener } from "../telegram/transport";
import { attachmentOutbox } from "./attachmentOutbox";
import { outboxMessageId } from "./telegramStore.outbox";
import { createTelegramStore } from "./telegramStore";
import { conversationActivityStore } from "./conversationActivity";
import { migrateLocalUnsentState } from "./telegramStore.cache";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const setup = async () => {
  const transport = new MockTelegramTransport();
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  return { transport, store };
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

const sticker = { id: "sticker", kind: "sticker" as const, fileId: 123, fileName: "local.webp" };
const photo = { kind: "photo" as const, file: new File(["photo"], "a.png"), width: 40, height: 30 };

class ConfirmationTransport extends MockTelegramTransport {
  dispatch!: TelegramEventListener;
  override async connect(listener: TelegramEventListener) {
    this.dispatch = listener;
    return super.connect(listener);
  }
}

it.each([true, false])("adopts a TDLib send exactly once with update first=%s", async updateFirst => {
  const transport = new ConfirmationTransport();
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  const gate = deferred<void>();
  const send = vi.spyOn(transport, "sendMessage").mockReturnValueOnce(gate.promise);
  const result = store.getState().sendMessage("once");
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  const { chatId, sendingId } = send.mock.calls[0][0];
  const rows = () => store.getState().messages.get(chatId)!.filter(row => row.sendingId === sendingId);
  const local = rows()[0];
  const confirmation: Message = { ...local, id: "td-pending", renderKey: undefined, isPending: undefined };
  const commits: string[][] = [];
  const unsubscribe = store.subscribe((state, previous) => {
    if (state.messages !== previous.messages) commits.push(rows().map(message => message.id));
  });
  const publish = (animateEntrance: boolean) => transport.dispatch({
    type: "message.upsert", message: { ...confirmation }, animateEntrance,
  });
  publish(!updateFirst);
  expect(rows()).toHaveLength(1);
  expect(rows()[0].renderKey).toBe(local.renderKey);
  if (updateFirst) publish(true);
  gate.resolve();
  expect(await result).toBe(true);
  if (!updateFirst) publish(false);
  unsubscribe();
  expect(commits).toEqual([[confirmation.id]]);
  expect(rows()[0].renderKey).toBe(local.renderKey);
  expect(store.getState().outbox).toEqual([]);
});

it("ignores both the old update and request completion after switching accounts", async () => {
  const transport = new ConfirmationTransport();
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  const old = transport.dispatch;
  const gate = deferred<void>();
  const send = vi.spyOn(transport, "sendMessage").mockReturnValueOnce(gate.promise);
  const result = store.getState().sendMessage("old");
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  const { chatId, sendingId } = send.mock.calls[0][0];
  const local = store.getState().messages.get(chatId)!.find(row => row.sendingId === sendingId)!;
  const owner = store.getState().activeAccountId;
  const owners: string[] = [];
  const save = transport.saveCachedSnapshot.bind(transport);
  const writes = vi.spyOn(transport, "saveCachedSnapshot").mockImplementation(async snapshot => {
    const account = await transport.getAccountState();
    owners.push(account.activeAccountId);
    return save(snapshot);
  });
  expect(await store.getState().switchAccount("secondary")).toBe(true);
  expect(owners).toEqual([owner]);
  const before = store.getState();
  const count = writes.mock.calls.length;
  old({ type: "message.upsert", message: { ...local, id: "late", isPending: undefined }, animateEntrance: true });
  gate.resolve();
  expect(await result).toBe(false);
  const after = store.getState();
  expect(after.messages).toBe(before.messages);
  expect(after.outbox).toEqual([]);
  expect(after.chats.get(chatId)?.unreadCount).toBe(before.chats.get(chatId)?.unreadCount);
  expect(writes).toHaveBeenCalledTimes(count);
  expect(writes.mock.calls.flatMap(([snapshot]) => snapshot.messages).some(row => row.sendingId === sendingId)).toBe(false);
});

it("does not queue or upload an attachment if offline staging fails", async () => {
  const { store, transport } = await setup();
  transport.setConnectionStatus("offline");
  const send = vi.spyOn(transport, "sendFiles");
  const stage = vi.spyOn(attachmentOutbox, "put").mockRejectedValueOnce(new Error("staging failed"));
  expect(await store.getState().sendFiles([photo])).toBe(false);
  expect(stage).toHaveBeenCalledOnce();
  expect(store.getState().outbox).toEqual([]);
  expect(store.getState().messages.get("chat-product")?.some(row => row.isPending)).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it("requires manual retry after an unknown attachment result and skips the accepted group", async () => {
  const { store, transport } = await setup();
  const files: OutgoingAttachment[] = ["a", "b"].map(name => ({ kind: "document", file: new File([name], name) }));
  const send = vi.spyOn(transport, "sendFiles").mockImplementationOnce(async input => {
    await input.onGroupAccepted?.([input.attachments[0]]);
    throw new TdRequestError("timeout", "unknown");
  }).mockResolvedValue(true);
  transport.setConnectionStatus("offline");
  expect(await store.getState().sendFiles(files, "once")).toBe(true);
  transport.setConnectionStatus("online");
  await vi.waitFor(() => expect(store.getState().outbox[0]?.status).toBe("failed"));
  const item = store.getState().outbox[0];
  expect(item.acceptedAttachmentIds).toHaveLength(1);
  transport.setConnectionStatus("recovering");
  transport.setConnectionStatus("online");
  expect(send).toHaveBeenCalledOnce();
  await store.getState().retryMessage(outboxMessageId(item.id), item.chatId);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0].caption).toBeUndefined();
  expect(send.mock.calls[1][0].attachments.map(file => file.file.name)).toEqual(["b"]);
  expect(store.getState().outbox).toEqual([]);
});

const watchSentActivity = () =>
  vi.spyOn(conversationActivityStore.getState(), "recordSentMessages").mockImplementation(() => {});

it.each(["switch", "logout", "return"])("retires bot lookups and sends at the start of %s", async action => {
  const { transport, store } = await setup();
  const state = store.getState();
  const chatId = "chat-product";
  const page = await transport.getInlineQueryResults(chatId, "test_bot", "old");
  const commands = deferred<Awaited<ReturnType<typeof transport.getBotCommandSuggestions>>>();
  const results = deferred<typeof page>();
  const start = deferred<void>();
  const send = deferred<void>();
  const activity = watchSentActivity();
  const lookups = [
    vi.spyOn(transport, "getBotCommandSuggestions").mockReturnValueOnce(commands.promise),
    vi.spyOn(transport, "getInlineQueryResults").mockReturnValueOnce(results.promise),
  ];
  const sends = [
    vi.spyOn(transport, "sendBotStartMessage").mockReturnValueOnce(start.promise),
    vi.spyOn(transport, "sendInlineQueryResultMessage").mockReturnValueOnce(send.promise),
  ];
  const run = () => Promise.all([
    state.getBotCommandSuggestions(chatId, "st"),
    state.getInlineQueryResults(chatId, "test_bot", "old"),
    state.sendBotStartMessage(chatId, "42", "payload"),
    state.sendInlineQueryResultMessage(chatId, "42", page.queryId, "result"),
  ]);
  const pending = run();
  if (action === "logout") vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("cannot save"));
  const leaving = action === "logout" ? state.logOutCurrentAccount() : state.switchAccount("secondary");
  expect(await run()).toEqual([[], undefined, false, false]);
  expect(await leaving).toBe(action !== "logout");
  if (action === "return") expect(await state.switchAccount(state.activeAccountId)).toBe(true);
  store.setState({ operationError: "new error" });
  commands.resolve([{ botUserId: "42", botUsername: "test_bot", command: "start", description: "" }]);
  results.resolve(page);
  start.resolve();
  send.reject(new Error("old inline error"));
  expect(await pending).toEqual([[], undefined, false, false]);
  for (const call of [...lookups, ...sends]) expect(call).toHaveBeenCalledOnce();
  for (const call of lookups) expect(call.mock.calls[0].at(-1)).toBe(state.messageActionSignal);
  expect(activity).not.toHaveBeenCalled();
  expect(store.getState().operationError).toBe("new error");
});

it("does not count an old inline confirmation or publish a bot error after a failed switch", async () => {
  const { transport, store } = await setup();
  const state = store.getState();
  const start = deferred<void>();
  const send = deferred<void>();
  const activity = watchSentActivity();
  vi.spyOn(transport, "sendBotStartMessage").mockReturnValueOnce(start.promise);
  vi.spyOn(transport, "sendInlineQueryResultMessage").mockReturnValueOnce(send.promise);
  const pending = [state.sendBotStartMessage("chat-product", "42"),
    state.sendInlineQueryResultMessage("chat-product", "42", "9", "result")];
  vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("cannot save"));
  expect(await state.switchAccount("secondary")).toBe(false);
  store.setState({ operationError: "current" });
  send.resolve();
  start.reject(new Error("expired"));
  expect(await Promise.all(pending)).toEqual([false, false]);
  expect(store.getState().operationError).toBe("current");
  expect(activity).not.toHaveBeenCalled();
  expect(await state.sendBotStartMessage("chat-product", "42")).toBe(true);
  expect(activity).toHaveBeenCalledExactlyOnceWith(state.activeAccountId, "chat-product", 1);
  expect(store.getState().operationError).toBeUndefined();
});

it("keeps bot sends in their original chat across navigation and network recovery", async () => {
  const { transport, store } = await setup();
  const state = store.getState();
  const send = deferred<void>();
  const activity = watchSentActivity();
  const inline = vi.spyOn(transport, "sendInlineQueryResultMessage").mockReturnValueOnce(send.promise);
  const pending = state.sendInlineQueryResultMessage("chat-forum", "42", "9", "result", "reply", "12");
  state.selectChat("chat-mia");
  transport.setConnectionStatus("offline");
  transport.setConnectionStatus("online");
  send.resolve();
  expect(await pending).toBe(true);
  expect(inline).toHaveBeenCalledExactlyOnceWith("chat-forum", "42", "9", "result", "reply", "12");
  expect(activity).toHaveBeenCalledExactlyOnceWith(state.activeAccountId, "chat-forum", 1);
});

it("blocks bot actions on the still-visible snapshot after shutdown fails", async () => {
  const { transport, store } = await setup();
  vi.spyOn(transport, "disconnect").mockRejectedValueOnce(new Error("shutdown failed"));
  expect(await store.getState().switchAccount("secondary")).toBe(false);
  const state = store.getState();
  const start = vi.spyOn(transport, "sendBotStartMessage");
  const lookup = vi.spyOn(transport, "getInlineQueryResults");
  expect(await state.sendBotStartMessage("chat-product", "42")).toBe(false);
  expect(await state.getInlineQueryResults("chat-product", "test_bot", "old")).toBeUndefined();
  expect(start).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
});

it.each(["switch", "logout"])("retires pending sends and their URLs synchronously on a failed %s", async action => {
  const { transport, store } = await setup();
  const upload = deferred<boolean>();
  const text = deferred<void>();
  const asset = deferred<void>();
  const release = vi.spyOn(URL, "revokeObjectURL");
  const sendFiles = vi.spyOn(transport, "sendFiles").mockReturnValueOnce(upload.promise);
  const sendMessage = vi.spyOn(transport, "sendMessage").mockReturnValueOnce(text.promise);
  const sendSticker = vi.spyOn(transport, "sendSticker").mockReturnValueOnce(asset.promise);
  const state = store.getState();
  const requests = [state.sendFiles([photo]), state.sendMessage("original"), state.sendSticker(sticker)];
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
  expect(sendFiles).toHaveBeenCalledOnce();
  const pending = () => store.getState().messages.get("chat-product")!.filter(row => row.isPending);
  expect(pending()).toHaveLength(3);
  const url = pending()[0].content;
  if (url.kind !== "media") throw new Error("Expected the pending photo");
  vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("cannot save"));
  const leaving = action === "switch" ? state.switchAccount("secondary") : state.logOutCurrentAccount();
  const cleared = pending();
  const released = release.mock.calls.slice();
  const blocked = await Promise.all([state.sendMessage("late"), state.sendFiles([photo]),
    state.sendAnimation({ ...sticker, kind: "animation", remoteId: "remote" }), state.sendFile(photo.file)]);
  expect(await leaving).toBe(false);
  store.setState({ operationError: "new workspace" });
  upload.resolve(true);
  text.reject(new RetryableSendError(new Error("old rejection"), 5_000));
  asset.reject(new Error("old sticker failure"));
  expect(await Promise.all(requests)).toEqual([false, false, false]);
  expect(cleared).toEqual([]);
  expect(released).toEqual([[url.previewDataUrl]]);
  expect(release).toHaveBeenCalledOnce();
  expect(blocked).toEqual([false, false, false, false]);
  for (const call of [sendMessage, sendFiles, sendSticker]) {
    expect(call).toHaveBeenCalledOnce();
    expect(call.mock.calls[0][0].signal?.aborted).toBe(true);
  }
  expect(store.getState()).toMatchObject({ operationError: "new workspace", outbox: [] });
  expect(await state.sendMessage("after failed transition")).toBe(true);
});

it.each(["sendSticker", "sendAnimation", "sendFile"] as const)(
  "ignores a late %s completion even after returning to the same account", async method => {
    const { transport, store } = await setup();
    const operation = deferred<boolean>();
    if (method === "sendFile") vi.spyOn(transport, method).mockReturnValueOnce(operation.promise);
    else vi.spyOn(transport, method).mockImplementationOnce(async () => { await operation.promise; });
    const state = store.getState();
    const sent = method === "sendFile" ? state.sendFile() : state[method]({
      ...sticker, kind: method === "sendSticker" ? "sticker" : "animation",
    });
    expect(await state.switchAccount("secondary")).toBe(true);
    expect(await state.switchAccount(state.activeAccountId)).toBe(true);
    store.setState({ operationError: "current" });
    operation.resolve(true);
    expect(await sent).toBe(false);
    expect(store.getState().operationError).toBe("current");
  });

it("keeps an offline file bound to the chat selected before inspection", async () => {
  const { transport, store } = await setup();
  transport.setConnectionStatus("offline");
  const sent = store.getState().sendFile(new File(["doc"], "doc.txt", { type: "text/plain" }));
  store.getState().selectChat("chat-mia");
  expect(await sent).toBe(true);
  expect(store.getState().outbox).toMatchObject([{ chatId: "chat-product", kind: "attachments" }]);
});

it.each(["switch", "logout", "return"])("restores the original retry deadline after %s", async action => {
  const { transport, store } = await setup();
  vi.useFakeTimers();
  const state = store.getState();
  const sends = vi.spyOn(transport, "sendMessage")
    .mockRejectedValueOnce(new RetryableSendError(new Error("retry"), 10_000));
  expect(await state.sendMessage("retry once")).toBe(true);
  await vi.advanceTimersByTimeAsync(2_000);
  if (action === "return") {
    expect(await state.switchAccount("secondary")).toBe(true);
    // Mock disconnect leaves the next session offline. Go online before initialization completes.
    const connect = transport.connect.bind(transport);
    vi.spyOn(transport, "connect").mockImplementationOnce(listener => {
      transport.setConnectionStatus("online");
      return connect(listener);
    });
    expect(await state.switchAccount(state.activeAccountId)).toBe(true);
    expect(store.getState().connectionStatus).toBe("online");
  } else {
    const gate = deferred<void>();
    vi.spyOn(transport, "saveCachedSnapshot").mockReturnValueOnce(gate.promise);
    const leaving = action === "logout" ? state.logOutCurrentAccount() : state.switchAccount("secondary");
    await vi.advanceTimersByTimeAsync(1_000);
    gate.reject(new Error("cannot save"));
    expect(await leaving).toBe(false);
  }
  const delay = store.getState().outbox[0].retryAt! - Date.now();
  expect(delay).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(delay - 1);
  expect(sends).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(sends).toHaveBeenCalledTimes(2);
  expect(store.getState().outbox).toEqual([]);
});

it.each(["switch", "logout"])("keeps interrupted submissions for manual review after failed %s", async action => {
  const { transport, store } = await setup();
  const gate = deferred<void>();
  const send = vi.spyOn(transport, "sendSticker").mockReturnValueOnce(gate.promise);
  const state = store.getState();
  await state.sendSticker({ ...sticker, remoteId: "remote" });
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("cannot save"));
  expect(await (action === "switch" ? state.switchAccount("secondary") : state.logOutCurrentAccount())).toBe(false);
  gate.reject(new RetryableSendError(new Error("late"), 5_000));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(store.getState().outbox).toMatchObject([{ status: "failed", error: expect.stringContaining("核对") }]);
  expect(send.mock.calls[0][0].signal?.aborted).toBe(true);
  expect(send).toHaveBeenCalledOnce();
  expect(store.getState().operationError).toBeUndefined();
});

it("retains the same pending upload and preview across a network recovery", async () => {
  const { transport, store } = await setup();
  const operation = deferred<boolean>();
  const send = vi.spyOn(transport, "sendFiles").mockReturnValueOnce(operation.promise);
  const release = vi.spyOn(URL, "revokeObjectURL");
  const result = store.getState().sendFiles([photo]);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  transport.setConnectionStatus("recovering");
  transport.setConnectionStatus("online");
  expect(release).not.toHaveBeenCalled();
  expect(send.mock.calls[0][0].signal?.aborted).toBe(false);
  operation.resolve(true);
  expect(await result).toBe(true);
  expect(send).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it("publishes sending before a stalled draft sync and reconciles once when the server accepts", async () => {
  const transport = new MockTelegramTransport();
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  let finishDraft!: () => void;
  vi.spyOn(transport, "setChatDraft").mockImplementationOnce(() => new Promise(resolve => { finishDraft = resolve; }));
  const sends = vi.spyOn(transport, "sendMessage");
  store.getState().updateChatDraft("chat-product", "draft to flush");
  const pending = store.getState().sendMessage("immediate feedback");
  const local = store.getState().messages.get("chat-product")!.find(message => message.id.startsWith("local-send:"));
  expect(local).toMatchObject({ delivery: "sending", content: { text: "immediate feedback" } });
  expect(sends).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(finishDraft).toBeDefined());
  finishDraft();
  expect(await pending).toBe(true);
  const real = store.getState().messages.get("chat-product")!.filter(message => message.content.kind === "text" && message.content.text === "immediate feedback");
  expect(real).toHaveLength(1);
  expect(real[0].renderKey).toBe(local!.renderKey);
  expect(real[0].isPending).toBeUndefined();
});

it.each(["sendSticker", "sendAnimation"] as const)("shows local-only emoji sends while %s waits", async method => {
  const transport = new MockTelegramTransport();
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  let finish!: () => void;
  const original = transport[method].bind(transport);
  vi.spyOn(transport, method).mockImplementationOnce(async input => {
    await new Promise<void>(resolve => { finish = resolve; });
    await original(input);
  });
  const pending = store.getState()[method]({ id: "local", fileId: 123,
    kind: method === "sendSticker" ? "sticker" : "animation", fileName: "local.webp" });
  expect(store.getState().messages.get("chat-product")!.some(message => message.id.startsWith("local-send:"))).toBe(true);
  finish();
  expect(await pending).toBe(true);
  expect(store.getState().messages.get("chat-product")!.some(message => message.id.startsWith("local-send:"))).toBe(false);
});

it.each([false, true])("clears only the submitted attachment draft after navigation; newer draft=%s", async newer => {
  const transport = new MockTelegramTransport();
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  const original = [{ kind: "document" as const, file: new File(["original"], "original.txt") }];
  await store.getState().saveLocalAttachmentDraft("chat-product", "chat-product", original, { mode: "file", hasSpoiler: false, muteVideos: false });
  let finish!: () => void;
  vi.spyOn(transport, "sendFiles").mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(true); }));
  const pending = store.getState().sendFiles(original);
  await vi.waitFor(() => expect(finish).toBeDefined());
  await store.getState().selectChat("chat-mia");
  if (newer) await store.getState().saveLocalAttachmentDraft("chat-product", "chat-product", [
    { kind: "document", file: new File(["newer"], "newer.txt") },
  ], { mode: "file", hasSpoiler: false, muteVideos: false });
  finish();
  expect(await pending).toBe(true);
  expect(store.getState().localAttachmentDrafts.get("chat-product")?.attachments.map(item => item.name))
    .toEqual(newer ? ["newer.txt"] : undefined);
});

it("durably queues an online rejection and sends once after recovery without losing a newer draft", async () => {
  const transport = new MockTelegramTransport();
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  const source = store.getState().messages.get("chat-product")!.find(message => message.content.kind === "text")!;
  const quote = { text: source.content.kind === "text" ? source.content.text.slice(0, 3) : "", position: 0 };
  vi.useFakeTimers();
  let reject!: (error: Error) => void;
  const sends = vi.spyOn(transport, "sendMessage").mockImplementationOnce(() => new Promise((_, r) => { reject = r; }));
  const pending = store.getState().sendMessage("original", source.id, quote, undefined, true);
  await vi.advanceTimersByTimeAsync(0);
  const drafts = new Map(store.getState().drafts);
  drafts.set("chat-product", { chatId: "chat-product", text: "newer draft", updatedAt: new Date().toISOString() });
  store.setState({ drafts });
  reject(new RetryableSendError(new Error("temporary"), 5_000));
  expect(await pending).toBe(true);
  expect(store.getState().outbox[0]).toMatchObject({ text: "original", status: "queued", disableNotification: true });
  expect(store.getState().drafts.get("chat-product")?.text).toBe("newer draft");
  await vi.advanceTimersByTimeAsync(6_000);
  expect(sends).toHaveBeenCalledTimes(2);
  expect(sends).toHaveBeenLastCalledWith(expect.objectContaining({
    text: "original", clearDraft: false, replyToMessageId: source.id, replyQuote: quote, disableNotification: true,
  }));
  expect(store.getState().outbox).toHaveLength(0);
  expect(store.getState().messages.get("chat-product")?.filter(message => message.content.kind === "text" && message.content.text === "original")).toHaveLength(1);
});

it("does not duplicate an online send whose acknowledgement timed out", async () => {
  const transport = new MockTelegramTransport();
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  vi.useFakeTimers();
  const sends = vi.spyOn(transport, "sendMessage").mockRejectedValueOnce(new TdRequestError("timeout", "unknown"));
  expect(await store.getState().sendMessage("uncertain")).toBe(false);
  transport.setConnectionStatus("recovering");
  transport.setConnectionStatus("online");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(sends).toHaveBeenCalledTimes(1);
  expect(store.getState().outbox).toHaveLength(0);
});

it("does not enqueue an old account's delayed rejection after switching away and back", async () => {
  const transport = new MockTelegramTransport();
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  let reject!: (error: Error) => void;
  vi.spyOn(transport, "sendMessage").mockImplementationOnce(() => new Promise((_, r) => { reject = r; }));
  const pending = store.getState().sendMessage("old account");
  await vi.waitFor(() => expect(reject).toBeDefined());
  const account = store.getState().activeAccountId;
  await store.getState().switchAccount("account-secondary");
  await store.getState().switchAccount(account);
  reject(new RetryableSendError(new Error("temporary"), 5_000));
  expect(await pending).toBe(false);
  expect(store.getState().outbox).toHaveLength(0);
});

it("queues only the unaccepted online attachments and does not repeat their caption", async () => {
  const transport = new MockTelegramTransport();
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  vi.useFakeTimers();
  const attachments: OutgoingAttachment[] = ["a.txt", "b.txt"].map(name => ({ kind: "document", file: new File([name], name, { type: "text/plain" }) }));
  const sends = vi.spyOn(transport, "sendFiles").mockImplementationOnce(async input => {
    await input.onGroupAccepted?.([input.attachments[0]]);
    throw new RetryableSendError(new Error("temporary"), 5_000);
  }).mockResolvedValue(true);
  expect(await store.getState().sendFiles(attachments, "caption", undefined, "reply", undefined, true)).toBe(true);
  expect(store.getState().outbox[0]).toMatchObject({ caption: undefined, attachments: [{ name: "b.txt" }], disableNotification: true });
  await vi.advanceTimersByTimeAsync(6_000);
  await vi.waitFor(() => expect(sends).toHaveBeenCalledTimes(2));
  expect(sends.mock.calls[1][0].attachments.map(attachment => attachment.file.name)).toEqual(["b.txt"]);
  expect(sends.mock.calls[1][0]).toMatchObject({ caption: undefined, replyToMessageId: "reply", disableNotification: true });
  expect(store.getState().outbox).toHaveLength(0);
});

it("restores a safe retry deadline and preserves the review requirement for interrupted sends", () => {
  const base = { id: "one", chatId: "7", text: "text", createdAt: new Date().toISOString(), retryAt: Date.now() + 60_000, retryAttempt: 2 };
  const local = migrateLocalUnsentState({ currentUserId: "self", savedAt: new Date().toISOString(), drafts: [], localAttachmentDrafts: [],
    outbox: [{ ...base, status: "queued" }, { ...base, id: "two", status: "sending" }] });
  expect(local?.outbox).toMatchObject([{ status: "queued", retryAt: base.retryAt }, { status: "failed" }]);
});
