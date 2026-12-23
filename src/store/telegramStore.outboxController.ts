import { translate } from "../i18n";
import type { TelegramTransport } from "../telegram/transport";
import type { QueuedOutgoingMessage } from "../telegram/types";
import { attachmentOutbox } from "./attachmentOutbox";
import { messagesWithOutbox, restoreOutbox } from "./telegramStore.outbox";
import type { TelegramState } from "./telegramStore.types";
import { RetryableSendError } from "../telegram/sendErrors";

export const outboxRetryState = (error: RetryableSendError, previousAttempt = 0) => ({
  retryAttempt: Math.min(previousAttempt + 1, 10),
  retryAt: Date.now() + Math.max(error.retryAfterMs, Math.min(5_000 * 2 ** Math.min(previousAttempt, 4), 60_000)),
});

type OutboxReadState = Readonly<Pick<
  TelegramState,
  | "activeAccountId"
  | "accountPending"
  | "authorization"
  | "connectionStatus"
  | "currentUserId"
  | "messages"
> & {
  drafts: Pick<TelegramState["drafts"], "has">;
  outbox: readonly QueuedOutgoingMessage[];
}>;

type OutboxPatch = Partial<Pick<TelegramState, "outbox" | "messages" | "operationError" | "cacheHealth">>;

export interface OutboxController {
  setOutbox: (outbox: QueuedOutgoingMessage[]) => void;
  discardOutboxItems: (items: ReadonlySet<QueuedOutgoingMessage>, signal: AbortSignal) => Promise<boolean>;
  persistOutboxState: (localOnly?: boolean) => Promise<boolean>;
  flushOutbox: () => Promise<void>;
  resetOutbox: () => void;
}

export interface OutboxControllerOptions {
  transport: Pick<TelegramTransport, "sendMessage" | "sendFiles" | "sendSticker" | "sendAnimation">;
  attachmentStore?: Pick<typeof attachmentOutbox, "get" | "remove">;
  canDrain?: () => boolean;
  get: () => OutboxReadState;
  set: (patch: OutboxPatch) => void;
  flushCachedSnapshot: () => Promise<void>;
  flushLocalState?: () => Promise<void>;
  topicKey: (chatId: string, topicId?: string) => string;
  onError: (error: unknown, fallback: string) => string;
}

/**
 * Owns the durable offline queue lifecycle. Queue entries remain represented
 * in TelegramState and the existing cache schema; this controller only keeps
 * their message projection, persistence and online drain mechanics together.
 */
export const createOutboxController = ({
  transport,
  attachmentStore = attachmentOutbox,
  canDrain = () => true,
  get,
  set,
  flushCachedSnapshot,
  flushLocalState,
  topicKey,
  onError,
}: OutboxControllerOptions): OutboxController => {
  let outboxFlush: Promise<void> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let lifetime = new AbortController();
  let preparingId: string | undefined;
  let flushAgain = false;
  const resetOutbox = () => {
    lifetime.abort();
    lifetime = new AbortController();
    if (retryTimer) globalThis.clearTimeout(retryTimer);
    retryTimer = undefined;
    outboxFlush = undefined;
    flushAgain = false;
    const outbox = get().outbox;
    const preparing = preparingId;
    preparingId = undefined;
    if (outbox.some(item => item.status === "sending")) setOutbox(restoreOutbox(outbox, preparing));
  };

  const setOutbox = (outbox: QueuedOutgoingMessage[]) => {
    const state = get();
    const messages = messagesWithOutbox(state.messages, outbox, state.currentUserId ?? "self");
    set({ outbox, messages });
    return messages;
  };

  const persistOutboxState = async (localOnly = false) => {
    const { signal } = lifetime;
    try {
      await (localOnly && flushLocalState ? flushLocalState() : flushCachedSnapshot());
      return true;
    } catch {
      if (!signal.aborted) set({ cacheHealth: "invalid" });
      return false;
    }
  };

  const discardOutboxItems = async (items: ReadonlySet<QueuedOutgoingMessage>, signal: AbortSignal) => {
    const { activeAccountId: accountId, outbox, messages } = get();
    const owner = lifetime.signal;
    const current = () => !signal.aborted && !owner.aborted && accountId === get().activeAccountId;
    // A retry or drain can have replaced the selected projection during remote permission checks.
    const selected = [...items];
    if (!current() || !selected.length || selected.some(item => item.status === "sending" || !outbox.includes(item))) {
      return false;
    }
    const remaining = outbox.filter(item => !items.has(item));
    const projected = setOutbox(remaining);
    if (!current()) return false;
    if (!await persistOutboxState(true)) {
      if (current() && get().outbox === remaining) {
        // Preserve equal-timestamp ordering unless newer messages need to be merged.
        if (get().messages === projected) set({ outbox: [...outbox], messages });
        else setOutbox([...outbox]);
      }
      return false;
    }
    if (!current()) return false;
    await Promise.all(selected.filter(item => item.attachments?.length)
      .map(item => attachmentStore.remove(item.id, accountId).catch(() => undefined)));
    return current();
  };

  const flushOutbox = () => {
    if (!canDrain()) return Promise.resolve();
    if (outboxFlush) {
      flushAgain = true;
      return outboxFlush;
    }
    if (retryTimer) globalThis.clearTimeout(retryTimer);
    retryTimer = undefined;
    const { signal } = lifetime;
    const accountId = get().activeAccountId;
    const currentAccount = () => !signal.aborted && get().activeAccountId === accountId;
    const operation = (async () => {
      while (
        currentAccount() &&
        !get().accountPending &&
        get().authorization.kind === "ready" &&
        get().connectionStatus === "online"
      ) {
        const chats = new Set<string>();
        const candidates = get().outbox.filter(candidate => {
          if (candidate.status !== "queued" || chats.has(candidate.chatId)) return false;
          chats.add(candidate.chatId);
          return true;
        });
        const item = candidates.find(candidate => (candidate.retryAt ?? 0) <= Date.now());
        if (!item && candidates.length) {
          const delay = Math.max(0, Math.min(...candidates.map(candidate => candidate.retryAt ?? 0)) - Date.now());
          retryTimer = globalThis.setTimeout(() => {
            retryTimer = undefined;
            if (currentAccount()) void flushOutbox();
          }, Math.min(delay, 2_147_483_647));
        }
        if (!item) return;
        preparingId = item.id;
        setOutbox(get().outbox.map((candidate) => candidate.id === item.id ? { ...candidate, status: "sending" } : candidate));
        if (!currentAccount()) return;
        if (!await persistOutboxState(item.kind === "emoji")) {
          if (!currentAccount()) return;
          preparingId = undefined;
          setOutbox(get().outbox.map((candidate) => candidate.id === item.id ? { ...candidate, status: "failed" } : candidate));
          return;
        }
        if (!currentAccount()) return;
        try {
          if (item.emojiAsset) {
            preparingId = undefined;
            const input = { signal, chatId: item.chatId, topicId: item.topicId, asset: item.emojiAsset,
              replyToMessageId: item.replyToMessageId, replyQuote: item.replyQuote, disableNotification: item.disableNotification };
            if (item.emojiAsset.kind === "sticker") await transport.sendSticker(input);
            else await transport.sendAnimation(input);
          } else if (item.attachments?.length) {
            const stored = await attachmentStore.get(item.id, accountId);
            if (!currentAccount()) return;
            if (!stored) throw new Error(translate("离线附件已过期或文件内容已变更，请重新选择"));
            const acceptedIds = new Set(item.acceptedAttachmentIds ?? []);
            const remaining = stored.attachments.filter((_, index) => !acceptedIds.has(stored.metadata[index].storageId));
            preparingId = undefined;
            const sent = remaining.length === 0 || await transport.sendFiles({
              signal,
              chatId: item.chatId,
              topicId: item.topicId,
              attachments: remaining,
              onGroupAccepted: async (attachments) => {
                if (!currentAccount()) throw new Error("Account changed during send");
                for (const attachment of attachments) {
                  const index = stored.attachments.indexOf(attachment);
                  if (index >= 0) acceptedIds.add(stored.metadata[index].storageId);
                }
                setOutbox(get().outbox.map((candidate) => candidate.id === item.id
                  ? { ...candidate, acceptedAttachmentIds: [...acceptedIds], caption: undefined, entities: undefined }
                  : candidate));
                if (!await persistOutboxState()) throw new Error(translate("无法保存重试队列"));
              },
              caption: item.caption,
              captionEntities: item.entities,
              replyToMessageId: item.replyToMessageId,
              replyQuote: item.replyQuote,
              disableNotification: item.disableNotification,
            });
            if (!sent) throw new Error(translate("附件上传未完成"));
          } else {
            preparingId = undefined;
            await transport.sendMessage({
              signal,
              chatId: item.chatId,
              topicId: item.topicId,
              text: item.text,
              entities: item.entities,
              replyToMessageId: item.replyToMessageId,
              replyQuote: item.replyQuote,
              disableNotification: item.disableNotification,
              clearDraft: item.clearDraft !== false && !get().drafts.has(topicKey(item.chatId, item.topicId)),
            });
          }
        } catch (error) {
          if (!currentAccount()) return;
          preparingId = undefined;
          if (error instanceof RetryableSendError) {
            // An accepted group may already have updated the durable item.
            // Preserve that progress, caption consumption and the original scope.
            setOutbox(get().outbox.map(candidate => candidate.id === item.id
              ? { ...candidate, status: "queued", error: undefined, ...outboxRetryState(error, candidate.retryAttempt) }
              : candidate));
            if (!await persistOutboxState(item.kind === "emoji")) return;
            continue;
          }
          setOutbox(get().outbox.map((candidate) =>
            candidate.id === item.id
              ? { ...candidate, status: "failed", error: onError(error, translate("离线发送失败")) }
              : candidate,
          ));
          set({
            operationError: onError(
              error,
              item.emojiAsset ? item.emojiAsset.kind === "sticker" ? translate("贴纸发送失败") : translate("GIF 发送失败")
                : item.attachments?.length ? translate("离线附件恢复发送失败") : translate("离线消息恢复发送失败"),
            ),
          });
          await persistOutboxState(item.kind === "emoji");
          return;
        }

        if (!currentAccount()) return;
        setOutbox(get().outbox.filter((candidate) => candidate.id !== item.id));
        if (!await persistOutboxState(item.kind === "emoji")) return;
        if (currentAccount() && item.attachments?.length) await attachmentStore.remove(item.id, accountId);
      }
    })();
    const tracked = operation.finally(() => {
      if (outboxFlush !== tracked) return;
      outboxFlush = undefined;
      if (flushAgain) {
        flushAgain = false;
        void flushOutbox();
      }
    });
    if (currentAccount()) outboxFlush = tracked;
    return tracked;
  };

  return { setOutbox, discardOutboxItems, persistOutboxState, flushOutbox, resetOutbox };
};
