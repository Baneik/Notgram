import { afterEach, describe, expect, it, vi } from "vitest";
import { MockTelegramTransport } from "../telegram/mockTransport";
import type { Message, QueuedOutgoingMessage } from "../telegram/types";
import { createTelegramStore } from "./telegramStore";

const deferred = <T,>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
};

const failedMessage = (source: Message, chatId: string, id: string): Message => ({
  ...source,
  id,
  chatId,
  outgoing: true,
  delivery: "failed",
  canRetry: true,
  isPending: false,
  isLocallyDeleted: false,
});

const queuedItem = (chatId: string, status: QueuedOutgoingMessage["status"] = "failed"): QueuedOutgoingMessage => ({
  id: "retry-item",
  chatId,
  text: "retry item",
  createdAt: "2026-08-08T10:00:00.000Z",
  status,
});

afterEach(() => vi.restoreAllMocks());

describe("telegram store message retry ownership", () => {
  it("uses only the requested chat and does not fall back to another chat with the same message id", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    const activeChatId = store.getState().activeChatId!;
    const source = [...store.getState().messages.values()].flat()[0]!;
    const otherChatId = "chat-retry-other";
    const messages = new Map(store.getState().messages);
    messages.set(activeChatId, [failedMessage(source, activeChatId, "active-message-id")]);
    messages.set(otherChatId, [failedMessage(source, otherChatId, "same-message-id")]);
    store.setState({ messages });
    const retry = vi.spyOn(transport, "retryMessage").mockResolvedValue(undefined);

    await store.getState().retryMessage("same-message-id");
    expect(retry).not.toHaveBeenCalled();

    await store.getState().retryMessage("same-message-id", otherChatId);
    expect(retry).toHaveBeenCalledExactlyOnceWith(otherChatId, "same-message-id");
  });

  it("rolls back a durable outbox retry when persistence fails and never requeues an in-flight item", async () => {
    const transport = new MockTelegramTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    const chatId = store.getState().activeChatId!;
    const failed = queuedItem(chatId);
    store.setState({ outbox: [failed] });
    const save = vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("disk full"));

    await store.getState().retryMessage(`outbox:${failed.id}`, chatId);
    expect(store.getState().outbox).toEqual([failed]);
    expect(store.getState().operationError).toBe("disk full");

    const sending = queuedItem(chatId, "sending");
    store.setState({ outbox: [sending], operationError: undefined });
    save.mockClear();
    await store.getState().retryMessage(`outbox:${sending.id}`, chatId);
    expect(store.getState().outbox).toEqual([sending]);
    expect(save).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject"] as const)("ignores a TDLib retry %s that arrives after an account switch", async outcome => {
    class DeferredRetryTransport extends MockTelegramTransport {
      pending?: ReturnType<typeof deferred<void>>;

      override retryMessage() {
        this.pending = deferred<void>();
        return this.pending.promise;
      }
    }

    const transport = new DeferredRetryTransport();
    const store = createTelegramStore(transport);
    await store.getState().initialize();
    const chatId = store.getState().activeChatId!;
    const source = [...store.getState().messages.values()].flat()[0]!;
    const messages = new Map(store.getState().messages);
    messages.set(chatId, [failedMessage(source, chatId, "late-retry")]);
    store.setState({ messages, operationError: undefined });

    const retry = store.getState().retryMessage("late-retry", chatId);
    await Promise.resolve();
    expect(transport.pending).toBeDefined();
    await expect(store.getState().switchAccount("account-secondary")).resolves.toBe(true);

    if (outcome === "resolve") transport.pending!.resolve();
    else transport.pending!.reject(new Error("old account retry failed"));
    await retry;
    expect(store.getState().operationError).toBeUndefined();
  });
});
