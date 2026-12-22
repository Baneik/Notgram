import { translate } from "../i18n";
import type { TelegramTransport } from "../telegram/transport";
import type { BlockedSender } from "../telegram/types";
import type { TelegramState } from "./telegramStore.types";

interface BlockedSendersOptions {
  transport: Pick<TelegramTransport, "getBlockedSenders" | "setMessageSenderBlocked">;
  canStart: () => boolean;
  get: () => Pick<TelegramState, "blockedSenders">;
  set: (patch: Partial<Pick<TelegramState, "blockedSenders" | "blockedSendersLoading" | "operationError">>) => void;
  onError: (error: unknown, fallback: string) => string;
}

const senderKey = ({ kind, id }: Pick<BlockedSender, "kind" | "id">) => `${kind}:${id}`;

export const createBlockedSendersController = ({
  transport, canStart, get, set, onError,
}: BlockedSendersOptions) => {
  const changes = new Map<string, symbol>();
  // Only the latest list can publish. An unblock confirmed during that read must
  // survive its older snapshot without discarding results for other senders.
  let currentRead: Set<string> | undefined;

  const refresh = async (afterBlock: boolean) => {
    const removed = new Set<string>();
    currentRead = removed;
    if (!afterBlock) set({ blockedSendersLoading: true });
    if (currentRead !== removed) return false;
    try {
      const senders = await transport.getBlockedSenders();
      if (currentRead === removed) {
        set({
          blockedSenders: senders.filter(sender => !removed.has(senderKey(sender))),
          blockedSendersLoading: false,
          ...(afterBlock ? { operationError: undefined } : {}),
        });
      }
      return true;
    } catch (error) {
      if (currentRead === removed) {
        set({
          blockedSendersLoading: false,
          operationError: onError(error, afterBlock ? translate("无法屏蔽对象") : translate("无法读取黑名单")),
        });
      }
      return false;
    } finally {
      if (currentRead === removed) currentRead = undefined;
    }
  };

  return {
    reset() {
      currentRead = undefined;
      changes.clear();
      return { blockedSendersLoading: false };
    },

    async loadBlockedSenders() {
      if (canStart()) await refresh(false);
    },

    async setMessageSenderBlocked(id: string, kind: BlockedSender["kind"], blocked: boolean) {
      if (!canStart()) return false;
      const key = senderKey({ id, kind });
      const token = Symbol();
      changes.set(key, token);
      const isCurrent = () => changes.get(key) === token;
      try {
        await transport.setMessageSenderBlocked(id, kind, blocked);
        if (!isCurrent()) return false;
        if (blocked) {
          const refreshed = await refresh(true);
          return refreshed && isCurrent();
        }
        currentRead?.add(key);
        set({
          blockedSenders: get().blockedSenders.filter(sender => senderKey(sender) !== key),
          operationError: undefined,
        });
        return true;
      } catch (error) {
        if (isCurrent()) {
          set({ operationError: onError(error, blocked ? translate("无法屏蔽对象") : translate("无法解除屏蔽")) });
        }
        return false;
      } finally {
        if (isCurrent()) changes.delete(key);
      }
    },
  };
};
