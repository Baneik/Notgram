import { Copy, Forward, LoaderCircle, X } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import type { MessageForwarding } from "../hooks/useMessageForwarding";
import { translate } from "../i18n";
import { useTelegramStore } from "../store/telegramStore";
import type { Chat, Message, User } from "../telegram/types";
import { messageCanBeSaved } from "../telegram/messageLifecycle";
import { writeClipboardText } from "../utils/clipboard";
import { activeModal } from "../utils/focusPolicy";
import { formatSelectedMessages } from "../utils/messageClipboard";
import { MessageSelectionDeleteAction } from "./MessageSelectionDeleteAction";

interface MessageSelectionBarProps {
  forwarding: MessageForwarding;
  chat: Chat;
  users: ReadonlyMap<string, User>;
  chats: ReadonlyMap<string, Chat>;
  messagesById: ReadonlyMap<string, Message>;
  onDelete: ComponentProps<typeof MessageSelectionDeleteAction>["onDelete"];
  discussion?: boolean;
}

export function MessageSelectionBar({
  forwarding, chat, users, chats, messagesById, onDelete, discussion = false,
}: MessageSelectionBarProps) {
  const { selectedIds, selectedMessages, canCopySelection, clearSelection } = forwarding;
  const workspace = useTelegramStore(state => state.messageActionSignal);
  const pendingCopy = useRef<AbortController | undefined>(undefined);
  const [copying, setCopying] = useState(false);

  useLayoutEffect(() => {
    setCopying(false);
    return () => {
      pendingCopy.current?.abort();
      pendingCopy.current = undefined;
    };
  }, [selectedIds, canCopySelection, workspace]);

  const copy = async () => {
    if (!canCopySelection || pendingCopy.current || !selectedMessages.every(messageCanBeSaved)) return;
    const controller = new AbortController();
    pendingCopy.current = controller;
    const signal = AbortSignal.any([workspace, controller.signal]);
    setCopying(true);
    try {
      const text = formatSelectedMessages(selectedMessages, users, chat, chats, messagesById);
      await writeClipboardText(text, signal);
      if (!signal.aborted) clearSelection();
    } catch {
      // Keep the selection available for retry if the clipboard is unavailable.
    } finally {
      if (pendingCopy.current === controller) {
        pendingCopy.current = undefined;
        setCopying(false);
      }
    }
  };

  const copyWithKeyboard = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey) ||
      event.key.toLowerCase() !== "c" || !selectedIds.size || activeModal() ||
      document.activeElement?.closest("input, textarea, [contenteditable=true]")) return;
    event.preventDefault();
    event.stopPropagation();
    void copy();
  });
  useEffect(() => {
    document.addEventListener("keydown", copyWithKeyboard, true);
    return () => document.removeEventListener("keydown", copyWithKeyboard, true);
  }, []);

  return (
    <div className="message-selection-bar" role="toolbar" aria-label={translate("消息选择操作")}>
      <span>{selectedIds.size > 0 ? translate("复制、转发或删除所选消息") : translate("点击或拖动选择消息")}</span>
      <div className="message-selection-actions">
        <button
          className="icon-button"
          type="button"
          aria-label={discussion ? translate("复制所选消息") : translate("复制已选消息")}
          title={discussion ? translate("复制") : translate("复制文本")}
          disabled={!canCopySelection || copying}
          onClick={() => void copy()}
        >
          {copying ? <LoaderCircle className="spin" size={18} /> : <Copy size={18} strokeWidth={1.9} />}
        </button>
        <button
          className="icon-button"
          type="button"
          aria-label={discussion ? translate("转发所选消息") : translate("转发已选消息")}
          title={translate("转发")}
          disabled={!forwarding.canForwardSelection}
          onClick={forwarding.openSelectedDialog}
        >
          <Forward size={19} strokeWidth={1.9} />
        </button>
        <MessageSelectionDeleteAction
          messages={selectedMessages}
          permissionsLoading={forwarding.loadingIds.size > 0}
          onRetryPermissions={forwarding.retrySelectionPermissions}
          onDelete={onDelete}
        />
        {discussion && (
          <button
            className="icon-button"
            type="button"
            aria-label={translate("取消选择")}
            title={translate("取消选择")}
            onClick={forwarding.cancelSelection}
          >
            <X size={20} />
          </button>
        )}
      </div>
    </div>
  );
}
