import { afterEach, describe, expect, it, vi } from "vitest";
import { MockTelegramTransport } from "../telegram/mockTransport";
import type { DeleteMessageInput, MessagePermissions } from "../telegram/types";
import { createTelegramStore } from "./telegramStore";
import { messageFromOutbox } from "./telegramStore.outbox";

const allowed: MessagePermissions = { canReply: true, canEdit: false, canForward: false,
  canDeleteOnlyForSelf: true, canDeleteForAllUsers: true };

afterEach(() => vi.restoreAllMocks());

describe("batch deletion", () => {
  it("publishes one removal when the transport emits it before acknowledging the delete", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    const removed: string[] = [];
    const unsubscribe = store.getState().subscribeMessageChanges(event => {
      if (event.type === "remove" && event.chatId === "chat-product") removed.push(...event.messageIds);
    });
    expect(await store.getState().deleteMessage("p-2", true, "chat-product")).toBe(true);
    unsubscribe();
    expect(removed).toEqual(["p-2"]);
  });

  it("does not reuse a permission after another deletion replaces its target", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    const chatId = "chat-product";
    vi.spyOn(transport, "getMessageProperties").mockResolvedValue(allowed);
    const remove = vi.spyOn(transport, "deleteMessage").mockImplementationOnce(async () => {
      store.setState(state => ({
        messages: new Map(state.messages).set(chatId, state.messages.get(chatId)!.map(message =>
          message.id === "p-3" ? { ...message, isLocallyDeleted: true } : message)),
      }));
    });
    expect(await store.getState().deleteMessagesFromChat(chatId, ["p-2", "p-3"], false)).toBe(false);
    expect(remove).toHaveBeenCalledExactlyOnceWith({ chatId, messageId: "p-2", revoke: false });
    const messages = store.getState().messages.get(chatId)!;
    expect(messages.find(item => item.id === "p-2")).toBeUndefined();
    expect(messages.find(item => item.id === "p-3")?.isLocallyDeleted).toBe(true);
  });

  it("checks the remote scope before removing any local copies or queued messages", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    const chatId = "chat-product";
    const item = { id: "local", chatId, createdAt: new Date().toISOString(), status: "failed" as const, text: "draft" };
    const queued = messageFromOutbox(item, "self");
    const [remote, local] = store.getState().messages.get(chatId)!;
    store.setState(state => ({ outbox: [item], messages: new Map(state.messages).set(chatId, [
      remote, { ...local, isLocallyDeleted: true }, queued,
    ]) }));
    const ids = [queued.id, local.id, remote.id, remote.id];
    const check = vi.spyOn(transport, "getMessageProperties").mockResolvedValue(allowed)
      .mockResolvedValueOnce({ ...allowed, canDeleteOnlyForSelf: false });
    const remove = vi.spyOn(transport, "deleteMessage").mockResolvedValue(undefined);
    const state = store.getState();
    expect(await state.loadMessageProperties(chatId, queued.id)).toMatchObject({
      canEdit: false, canDeleteOnlyForSelf: true, canDeleteForAllUsers: false,
    });
    expect(await state.editMessage(local.id, "blocked", [], chatId)).toBe(false);
    expect(await state.deleteMessage(local.id, true, chatId)).toBe(false);
    expect(await state.deleteMessagesFromChat(chatId, ids, true)).toBe(false);
    expect(check).not.toHaveBeenCalled();
    expect(await state.deleteMessagesFromChat(chatId, ids, false)).toBe(false);
    expect(store.getState().messages).toBe(state.messages);
    expect(store.getState().outbox).toBe(state.outbox);
    expect(remove).not.toHaveBeenCalled();
    expect(await state.deleteMessagesFromChat(chatId, ids, false)).toBe(true);
    expect(check.mock.calls).toEqual([[chatId, remote.id], [chatId, remote.id]]);
    expect(remove).toHaveBeenCalledExactlyOnceWith({ chatId, messageId: remote.id, revoke: false });
    expect(store.getState().messages.get(chatId)).toEqual([]);
    expect(store.getState().outbox).toEqual([]);
  });

  it("checks and deletes detached shared media without inserting it into the conversation", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    const chatId = "chat-product";
    const media = { ...store.getState().messages.get(chatId)!.find(item => item.id === "p-5")!, id: "detached" };
    vi.spyOn(transport, "searchSharedMedia").mockResolvedValue({
      messages: [media], totalCount: 1, nextFromMessageId: undefined, hasMore: false,
    });
    const check = vi.spyOn(transport, "getMessageProperties").mockResolvedValue(allowed);
    const remove = vi.spyOn(transport, "deleteMessage").mockResolvedValue(undefined);
    const state = store.getState();
    await state.loadSharedMedia({ chatId, category: "media" });
    expect(await state.deleteMessagesFromChat("chat-release", [media.id], false)).toBe(false);
    expect(check).not.toHaveBeenCalled();
    expect(await state.loadMessageProperties(chatId, media.id)).toEqual(allowed);
    expect(store.getState().messages).toBe(state.messages);
    expect(await state.deleteMessagesFromChat(chatId, [media.id], false)).toBe(true);
    expect(remove).toHaveBeenCalledExactlyOnceWith({ chatId, messageId: media.id, revoke: false });
    expect(await state.deleteMessagesFromChat(chatId, [media.id], false)).toBe(false);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("revalidates the whole requested scope before deleting anything", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    await store.getState().selectChat("chat-product");
    vi.spyOn(transport, "getMessageProperties").mockImplementation(async (_chat, id) => ({
      ...allowed, canDeleteForAllUsers: id !== "p-3",
    }));
    const remove = vi.spyOn(transport, "deleteMessage");
    expect(await store.getState().deleteMessagesFromChat("chat-product", ["p-2", "p-3"], true)).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    expect(store.getState().operationError).toBe("部分消息当前不能为所有人删除");
  });

  it("keeps failed messages and removes successes when a batch partly fails", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    await store.getState().selectChat("chat-product");
    vi.spyOn(transport, "getMessageProperties").mockResolvedValue(allowed);
    vi.spyOn(transport, "deleteMessage").mockImplementation(async ({ messageId }: DeleteMessageInput) => {
      if (messageId === "p-3") throw new Error("temporary delete failure");
    });
    expect(await store.getState().deleteMessagesFromChat("chat-product", ["p-2", "p-3"], true)).toBe(false);
    const messages = store.getState().messages.get("chat-product")!;
    expect(messages.some(message => message.id === "p-2")).toBe(false);
    expect(messages.find(message => message.id === "p-3")?.isRemoving).not.toBe(true);
    expect(store.getState().operationError).toBe("temporary delete failure");
  });

  it("removes retained local copies without asking TDLib about absent messages", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    await store.getState().selectChat("chat-product");
    store.setState(state => ({ messages: new Map(state.messages).set("chat-product",
      state.messages.get("chat-product")!.map(message => message.id === "p-2" ? { ...message, isLocallyDeleted: true } : message)) }));
    const properties = vi.spyOn(transport, "getMessageProperties");
    const remove = vi.spyOn(transport, "deleteMessage");
    expect(await store.getState().deleteMessagesFromChat("chat-product", ["p-2"], false)).toBe(true);
    expect(properties).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(store.getState().messages.get("chat-product")!.some(message => message.id === "p-2")).toBe(false);
  });

  it("does not issue deletions after switching accounts during permission loading", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    await store.getState().selectChat("chat-product");
    let release!: (value: MessagePermissions) => void;
    vi.spyOn(transport, "getMessageProperties").mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const remove = vi.spyOn(transport, "deleteMessage");
    const deleting = store.getState().deleteMessagesFromChat("chat-product", ["p-2"], true);
    await store.getState().switchAccount("account-secondary");
    store.setState({ operationError: "new account error" });
    release(allowed);
    await expect(deleting).resolves.toBe(false);
    expect(remove).not.toHaveBeenCalled();
    expect(store.getState().operationError).toBe("new account error");
  });

  it("stops a batch after switching accounts while its first deletion is in flight", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    await store.getState().selectChat("chat-product");
    vi.spyOn(transport, "getMessageProperties").mockResolvedValue(allowed);
    let release!: () => void;
    const remove = vi.spyOn(transport, "deleteMessage").mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const deleting = store.getState().deleteMessagesFromChat("chat-product", ["p-2", "p-3"], true);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
    await store.getState().switchAccount("account-secondary");
    const newMessages = store.getState().messages;
    release();
    await expect(deleting).resolves.toBe(false);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(store.getState().messages).toBe(newMessages);
  });
});
