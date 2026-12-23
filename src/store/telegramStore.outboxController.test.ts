import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { RetryableSendError, TdRequestError } from "../telegram/sendErrors";
import { describeOutgoingAttachments } from "./attachmentOutbox";
import type { OutgoingAttachment, QueuedOutgoingMessage } from "../telegram/types";
import {
  createOutboxController,
  type OutboxControllerOptions,
} from "./telegramStore.outboxController";

type OutboxTransport = OutboxControllerOptions["transport"];
type AttachmentStore = NonNullable<OutboxControllerOptions["attachmentStore"]>;
type ReadState = ReturnType<OutboxControllerOptions["get"]>;
type Patch = Parameters<OutboxControllerOptions["set"]>[0];

const item = (id: string): QueuedOutgoingMessage => ({
  id,
  chatId: "chat-1",
  text: `message-${id}`,
  createdAt: "2026-08-08T10:00:00.000Z",
  status: "queued",
});

const createHarness = () => {
  let state: ReadState & Pick<Patch, "cacheHealth" | "operationError"> = {
    activeAccountId: "account-1",
    accountPending: false,
    authorization: { kind: "ready" },
    connectionStatus: "online",
    currentUserId: "user-1",
    drafts: new Map(),
    messages: new Map(),
    outbox: [],
    cacheHealth: "healthy",
  };
  const transport = {
    sendMessage: vi.fn<OutboxTransport["sendMessage"]>().mockResolvedValue(undefined),
    sendFiles: vi.fn<OutboxTransport["sendFiles"]>().mockResolvedValue(true),
    sendSticker: vi.fn<OutboxTransport["sendSticker"]>().mockResolvedValue(undefined),
    sendAnimation: vi.fn<OutboxTransport["sendAnimation"]>().mockResolvedValue(undefined),
  };
  const attachmentStore = {
    get: vi.fn<AttachmentStore["get"]>(),
    remove: vi.fn<AttachmentStore["remove"]>().mockResolvedValue(undefined),
  };
  const flushCachedSnapshot = vi.fn<OutboxControllerOptions["flushCachedSnapshot"]>().mockResolvedValue(undefined);
  const flushLocalState = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const controller = createOutboxController({
    transport,
    attachmentStore,
    get: () => state,
    set: patch => { state = { ...state, ...patch }; },
    flushCachedSnapshot,
    flushLocalState,
    topicKey: (chatId, topicId) => topicId ? `${chatId}:topic:${topicId}` : chatId,
    onError: (error, fallback) => error instanceof Error ? error.message : fallback,
  });
  const updateInputs = (inputs: Partial<ReadState>) => { state = { ...state, ...inputs }; };
  return { controller, transport, attachmentStore, flushCachedSnapshot, flushLocalState, getState: () => state, updateInputs };
};

describe("telegram store outbox controller", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("restores the queue on a failed discard and refuses stale or sending entries", async () => {
    const { controller, flushLocalState, getState, attachmentStore } = createHarness();
    const original = item("one");
    const sending = { ...item("two"), status: "sending" as const };
    const signal = new AbortController().signal;
    controller.setOutbox([original, sending]);
    const before = getState().messages;
    expect(await controller.discardOutboxItems(new Set([{ ...original }]), signal)).toBe(false);
    expect(await controller.discardOutboxItems(new Set([sending]), signal)).toBe(false);
    expect(flushLocalState).not.toHaveBeenCalled();
    flushLocalState.mockRejectedValueOnce(new Error("disk full"));
    expect(await controller.discardOutboxItems(new Set([original]), signal)).toBe(false);
    expect(getState().outbox).toEqual([original, sending]);
    expect(getState().messages).toEqual(before);
    expect(getState().cacheHealth).toBe("invalid");
    expect(attachmentStore.remove).not.toHaveBeenCalled();
  });

  it("limits sends and separates account and draft reads from queue updates", () => {
    expectTypeOf<keyof OutboxTransport>().toEqualTypeOf<"sendMessage" | "sendFiles" | "sendSticker" | "sendAnimation">();
    expectTypeOf<keyof ReadState>().toEqualTypeOf<
      "activeAccountId" | "accountPending" | "authorization" | "connectionStatus" | "currentUserId" | "messages" | "drafts" | "outbox"
    >();
    expectTypeOf<keyof Patch>().toEqualTypeOf<"messages" | "outbox" | "cacheHealth" | "operationError">();
  });

  it("waits for the active account and preserves a newer draft in the same topic", async () => {
    const { controller, transport, updateInputs } = createHarness();
    controller.setOutbox([{ ...item("queued"), topicId: "topic-1" }]);
    updateInputs({ accountPending: true });
    await controller.flushOutbox();
    expect(transport.sendMessage).not.toHaveBeenCalled();
    updateInputs({ accountPending: false, drafts: new Map([["chat-1:topic:topic-1", true]]) });
    await controller.flushOutbox();
    expect(transport.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ topicId: "topic-1", clearDraft: false }));
  });

  it.each(["sticker", "animation"] as const)("drains a queued %s through local persistence", async kind => {
    const { controller, transport, flushLocalState, flushCachedSnapshot } = createHarness();
    const asset = { id: "asset", kind, fileId: 1, fileName: "asset.webp" };
    controller.setOutbox([{ ...item("emoji"), kind: "emoji", emojiAsset: asset, topicId: "topic-1" }]);
    await controller.flushOutbox();
    const send = kind === "sticker" ? transport.sendSticker : transport.sendAnimation;
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ asset, topicId: "topic-1" }));
    expect(flushLocalState).toHaveBeenCalledTimes(2);
    expect(flushCachedSnapshot).not.toHaveBeenCalled();
  });

  it("preserves the no-clear-draft contract when a discussion reply is replayed", async () => {
    const harness = createHarness();
    harness.controller.setOutbox([{ ...item("thread-reply"), discussionThreadId: "root", replyToMessageId: "comment", clearDraft: false }]);
    await harness.controller.flushOutbox();
    expect(harness.transport.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      clearDraft: false, discussionThreadId: "root", replyToMessageId: "comment",
    }));
  });
  it("retains the last durable version when a new write fails", async () => {
    const harness = createHarness();
    harness.controller.setOutbox([item("unsent")]);
    harness.flushCachedSnapshot.mockRejectedValueOnce(new Error("disk full"));
    expect(await harness.controller.persistOutboxState()).toBe(false);
    expect(harness.flushCachedSnapshot).toHaveBeenCalledTimes(1);
    expect(harness.getState().cacheHealth).toBe("invalid");
    expect(harness.getState().outbox).toEqual([item("unsent")]);
  });
  it("keeps the rendered message projection in sync with queue state", () => {
    const harness = createHarness();
    harness.controller.setOutbox([item("queued-1")]);

    expect(harness.getState().outbox).toEqual([item("queued-1")]);
    expect(harness.getState().messages.get("chat-1")).toMatchObject([
      { content: { kind: "text", text: "message-queued-1" } },
    ]);
  });

  it("drains queued text messages serially and persists every transition", async () => {
    const harness = createHarness();
    harness.controller.setOutbox([item("one"), item("two")]);

    await harness.controller.flushOutbox();

    expect(harness.transport.sendMessage).toHaveBeenNthCalledWith(1, expect.objectContaining({ text: "message-one" }));
    expect(harness.transport.sendMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({ text: "message-two" }));
    expect(harness.getState().outbox).toEqual([]);
    expect(harness.flushCachedSnapshot).toHaveBeenCalledTimes(4);
  });

  it("preserves a partial reply quote while draining the queue", async () => {
    const harness = createHarness();
    harness.controller.setOutbox([{
      ...item("quoted"),
      replyToMessageId: "source-1",
      replyQuote: { text: "selected", position: 5 },
    }]);

    await harness.controller.flushOutbox();

    expect(harness.transport.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      replyToMessageId: "source-1",
      replyQuote: { text: "selected", position: 5 },
    }));
  });
  it("does not send when the durable sending marker cannot be committed", async () => {
    const harness = createHarness();
    harness.controller.setOutbox([item("one")]);
    harness.flushCachedSnapshot.mockRejectedValueOnce(new Error("disk full"));
    await harness.controller.flushOutbox();
    expect(harness.transport.sendMessage).not.toHaveBeenCalled();
    expect(harness.getState().outbox[0].status).toBe("failed");
  });

  it("keeps the completed-send acknowledgement out of automatic retries when its write fails", async () => {
    const harness = createHarness();
    harness.controller.setOutbox([item("one")]);
    harness.flushCachedSnapshot.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("disk full"));
    await harness.controller.flushOutbox();
    await harness.controller.flushOutbox();
    expect(harness.transport.sendMessage).toHaveBeenCalledTimes(1);
    expect(harness.getState().cacheHealth).toBe("invalid");
  });

  it("retries a confirmed rejection with backoff without another online event", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    harness.controller.setOutbox([item("one"), item("two")]);
    harness.transport.sendMessage.mockRejectedValueOnce(new RetryableSendError(new Error("temporary"), 5_000));
    await harness.controller.flushOutbox();
    expect(harness.getState().outbox[0]).toMatchObject({ status: "queued", retryAttempt: 1 });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(harness.transport.sendMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.transport.sendMessage).toHaveBeenCalledTimes(3);
    expect(harness.getState().outbox).toEqual([]);
  });

  it("retains retry deadlines across reconnect and does not block a different chat", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    harness.controller.setOutbox([item("one"), item("two"), { ...item("other"), chatId: "chat-2" }]);
    harness.transport.sendMessage.mockRejectedValueOnce(new RetryableSendError(new Error("flood"), 60_000));
    await harness.controller.flushOutbox();
    expect(harness.transport.sendMessage).toHaveBeenCalledTimes(2);
    expect(harness.transport.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: "chat-2" }));
    harness.updateInputs({ connectionStatus: "offline" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.transport.sendMessage).toHaveBeenCalledTimes(2);
    harness.updateInputs({ connectionStatus: "online" });
    await harness.controller.flushOutbox();
    expect(harness.getState().outbox).toEqual([]);
  });

  it.each([new TdRequestError("timeout", "unknown"), new TdRequestError("permission", "rejected", 403), new Error("IPC disconnected")])(
    "keeps ambiguous and permanent failures for review: %s", async error => {
      vi.useFakeTimers();
      const harness = createHarness();
      harness.controller.setOutbox([item("one")]);
      harness.transport.sendMessage.mockRejectedValueOnce(error);
      await harness.controller.flushOutbox();
      await vi.advanceTimersByTimeAsync(180_000);
      await harness.controller.flushOutbox();
      expect(harness.transport.sendMessage).toHaveBeenCalledTimes(1);
      expect(harness.getState().outbox[0].status).toBe("failed");
    },
  );

  it("cancels old timers and late responses when the account session resets", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    harness.controller.setOutbox([item("one")]);
    let reject!: (error: Error) => void;
    harness.transport.sendMessage.mockImplementationOnce(() => new Promise((_, r) => { reject = r; }));
    const old = harness.controller.flushOutbox();
    await vi.advanceTimersByTimeAsync(0);
    harness.controller.resetOutbox();
    harness.controller.setOutbox([item("new")]);
    await harness.controller.flushOutbox();
    reject(new RetryableSendError(new Error("temporary"), 5_000));
    await old;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.getState().outbox).toEqual([]);
    expect(harness.transport.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("keeps an interrupted pre-submit write queued and ignores its late completion", async () => {
    const { controller, getState, flushCachedSnapshot, transport } = createHarness();
    let release!: () => void;
    flushCachedSnapshot.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    controller.setOutbox([item("before-submit")]);
    const old = controller.flushOutbox();
    expect(getState().outbox[0].status).toBe("sending");
    controller.resetOutbox();
    expect(getState().outbox).toEqual([item("before-submit")]);
    await controller.flushOutbox();
    release();
    await old;
    expect(transport.sendMessage).toHaveBeenCalledOnce();
    expect(getState().outbox).toEqual([]);
  });

  it("discards an attachment lookup that completes after an account switch", async () => {
    const { controller, attachmentStore, transport, updateInputs, getState } = createHarness();
    const attachments: OutgoingAttachment[] = [{ file: new File(["a"], "a"), kind: "document" }];
    const metadata = await describeOutgoingAttachments("files", attachments);
    attachmentStore.get.mockImplementationOnce(async () => {
      controller.resetOutbox();
      updateInputs({ activeAccountId: "account-2" });
      controller.setOutbox([item("files")]);
      return { attachments, metadata };
    });
    controller.setOutbox([{ ...item("files"), attachments: metadata }]);
    await controller.flushOutbox();
    expect(attachmentStore.get).toHaveBeenCalledExactlyOnceWith("files", "account-1");
    expect(transport.sendFiles).not.toHaveBeenCalled();
    expect(attachmentStore.remove).not.toHaveBeenCalled();
    expect(getState().outbox).toEqual([item("files")]);
  });

  it.each([{ topicId: "topic" }, { discussionThreadId: "thread" }])("retries only unaccepted groups and consumes the caption once in %o", async target => {
    vi.useFakeTimers();
    const harness = createHarness();
    const attachments: OutgoingAttachment[] = ["a", "b"].map(name => ({
      file: new File([name], name), kind: "document",
    }));
    const metadata = await describeOutgoingAttachments("files", attachments);
    harness.attachmentStore.get.mockResolvedValue({ attachments, metadata });
    harness.controller.setOutbox([{ ...item("files"), attachments: metadata, caption: "caption", replyToMessageId: "reply", ...target }]);
    harness.transport.sendFiles.mockImplementationOnce(async input => {
      await input.onGroupAccepted?.([input.attachments[0]]);
      throw new RetryableSendError(new Error("temporary"), 5_000);
    });
    await harness.controller.flushOutbox();
    expect(harness.getState().outbox[0]).toMatchObject({ acceptedAttachmentIds: [metadata[0].storageId], caption: undefined });
    expect(harness.attachmentStore.remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.attachmentStore.get).toHaveBeenLastCalledWith("files", "account-1");
    expect(harness.attachmentStore.remove).toHaveBeenCalledExactlyOnceWith("files", "account-1");
    expect(harness.transport.sendFiles).toHaveBeenLastCalledWith(expect.objectContaining({
      attachments: [attachments[1]], caption: undefined, replyToMessageId: "reply", ...target,
    }));
    expect(harness.getState().outbox).toEqual([]);
  });

});
