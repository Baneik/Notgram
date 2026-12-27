import { translate } from "../i18n";
import { isEditableMessageContent } from "../telegram/messageContent";
import { messageCanBeSaved } from "../telegram/messageLifecycle";
import { copyMessageContent, isClipboardImageMessage, messageClipboardImageSource, writeClipboardText, type MessageCopyKind } from "../utils/clipboard";
import { mediaAlbumCaptionMessage, mediaAlbumMessagesFor } from "../utils/mediaAlbums";
import { canForwardMessage, messageActionPermissions } from "../utils/messageActionPermissions";
import type { MessageForwarding } from "../hooks/useMessageForwarding";
import { usePreferencesStore } from "../store/preferencesStore";
import { telegramStore } from "../store/telegramStore";
import {
  AlertCircle,
  BellOff,
  Check,
  ClipboardCopy,
  ChevronLeft,
  ChevronRight,
  Download,
  Flag,
  Forward,
  LoaderCircle,
  MessageCircleReply,
  Pencil,
  Pin,
  PinOff,
  PictureInPicture2,
  RefreshCw,
  AtSign,
  MessageCircle,
  Search,
  Trash2,
  UserRound,
  UserRoundX,
  UsersRound,
  X,
} from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { calculateContextMenuLayout } from "../utils/contextMenuLayout";
import { useNativeContextMenu, type NativeContextMenuItem } from "../contextMenu/nativeContextMenuBridge";
import { ContextMenuPanel, ContextMenuSurface, type ContextMenuPoint } from "./ContextMenuSurface";
import { useContextMenuDismiss } from "../hooks/useContextMenuDismiss";
import { useModalFocus } from "../hooks/useModalFocus";
import { useMessageActionPermissions } from "../hooks/useMessageActionPermissions";
import type { TelegramState } from "../store/telegramStore.types";
import type { Chat, Message } from "../telegram/types";
import { MAX_QUICK_FORWARD_TARGETS } from "../store/conversationActivity";
import {
  focusFirstMenuButton,
  handleMenuKeyboard,
  handleMenuPointerMove,
} from "../utils/menuKeyboard";
import { currentColorTheme } from "../theme/theme";
import { Avatar } from "./Avatar";
import { messageSummary } from "./conversationMessages";

interface SenderActionMenuProps {
  position: ContextMenuPoint;
  senderName: string;
  onSearch: () => void;
  onMention?: () => void;
  onPrivateChat?: () => void;
  onDismiss: () => void;
}

export function SenderActionMenu({
  position,
  senderName,
  onSearch,
  onMention,
  onPrivateChat,
  onDismiss,
}: SenderActionMenuProps) {
  const nativeMenu = useNativeContextMenu({
    label: translate("成员操作"),
    colorTheme: currentColorTheme(),
    items: [
      { id: "mention", label: `@${senderName}`, icon: "at", disabled: !onMention },
      { id: "private", label: translate("私聊"), icon: "message", disabled: !onPrivateChat },
      { id: "search", label: translate("搜索成员消息"), icon: "search" },
    ],
  }, position, (actionId) => {
    onDismiss();
    if (actionId === "mention") onMention?.();
    else if (actionId === "private") onPrivateChat?.();
    else if (actionId === "search") onSearch();
  }, onDismiss);
  if (nativeMenu) return null;
  return (
    <ContextMenuSurface label={translate("成员操作")} point={position} onClose={onDismiss}>
      <ContextMenuPanel>
        <button type="button" role="menuitem" disabled={!onMention} onClick={() => { onDismiss(); onMention?.(); }}>
          <AtSign size={17} strokeWidth={2.1} />
          <span>@{senderName}</span>
        </button>
        <button type="button" role="menuitem" disabled={!onPrivateChat} onClick={() => { onDismiss(); onPrivateChat?.(); }}>
          <MessageCircle size={17} strokeWidth={2.1} />
          <span>{translate("私聊")}</span>
        </button>
        <button type="button" role="menuitem" onClick={() => { onDismiss(); onSearch(); }}>
          <Search size={17} strokeWidth={2.1} />
          <span>{translate("搜索 {{value0}} 的消息", { value0: senderName })}</span>
        </button>
      </ContextMenuPanel>
    </ContextMenuSurface>
  );
}
interface MessageActionMenuProps {
  position: { left: number; top: number };
  message: Message;
  onLoadPermissions: TelegramState["loadMessageProperties"];
  keyboardNavigation?: boolean;
  onReply: () => void;
  onEdit: () => void;
  messages: Message[];
  forwarding: Pick<MessageForwarding, "openDialogForMessages" | "quickForward">;
  forwardTargets: Chat[];
  onBeforeForward?: () => void;
  onRepeat?: () => void;
  onDeleteMessage: TelegramState["deleteMessage"];
  onRequestDelete: (message: Message) => void;
  onPin?: () => void;
  onUnpin?: () => void;
  onPlayInWindow?: () => void;
  onDownload?: () => void;
  onLoadRawMessage?: TelegramState["loadRawMessage"];
  onDismiss: () => void;
  onClose: () => void;
  onReport?: () => void;
}

export function MessageActionMenu({
  position,
  message,
  onLoadPermissions,
  keyboardNavigation = false,
  onReply,
  onEdit,
  messages,
  forwarding,
  forwardTargets,
  onBeforeForward,
  onRepeat,
  onDeleteMessage,
  onRequestDelete,
  onPin,
  onUnpin,
  onPlayInWindow,
  onDownload,
  onLoadRawMessage,
  onDismiss,
  onClose,
  onReport: report,
}: MessageActionMenuProps) {
  const permissions = messageActionPermissions(message);
  const onReport = message.isLocallyDeleted ? undefined : report;
  const onDelete = () => {
    onDismiss();
    if (message.isLocallyDeleted) {
      void onDeleteMessage(message.id, false, message.chatId);
    } else {
      onRequestDelete(message);
    }
  };
  const album = useMemo(() => mediaAlbumMessagesFor(messages, message), [messages, message]);
  const caption = mediaAlbumCaptionMessage(album);
  const copyText = caption && messageCanBeSaved(caption)
    ? caption.content.caption
    : message.content.kind === "media" ? message.content.caption : undefined;
  const onCopy = async (kind: MessageCopyKind) => {
    try {
      await copyMessageContent(message, kind, kind === "text" ? copyText : undefined);
      onDismiss();
    } catch {
      // Keep the menu open to retry or download an unavailable image.
    }
  };

  const group = album.length > 1 ? album : [message];
  const groupIds = group.map(item => item.id);
  const canForward = group.every(canForwardMessage);
  const onForward = () => {
    if (!canForward) return;
    onBeforeForward?.();
    onDismiss();
    forwarding.openDialogForMessages(groupIds);
  };
  const onQuickForward = (target: Chat) => {
    if (!canForward) return;
    onDismiss();
    void forwarding.quickForward(groupIds, target);
  };
  const copyImage = isClipboardImageMessage(message);
  const copyLabel = copyImage ? translate("复制图片") : translate("复制");
  const copyDisabled = !messageCanBeSaved(message) || (copyImage && !messageClipboardImageSource(message));
  const hasCopyText = copyImage && Boolean(copyText?.trim());
  const developerMode = usePreferencesStore(state => state.developerMode);
  const canCopyRaw = developerMode && Boolean(onLoadRawMessage);
  const copyRaw = async () => {
    if (!canCopyRaw || !onLoadRawMessage) return;
    const signal = telegramStore.getState().messageActionSignal;
    onClose();
    if (signal.aborted) return;
    const raw = await onLoadRawMessage(message.chatId, message.id);
    if (!raw) return;
    try {
      await writeClipboardText(raw, signal);
    } catch {
      if (!signal.aborted) telegramStore.setState({ operationError: translate("复制失败，请重试") });
    }
  };
  const copyItems: NativeContextMenuItem[] = [
    { id: "copy", label: copyLabel, icon: "copy", disabled: copyDisabled },
    ...(hasCopyText ? [{ id: "copy-text", label: translate("复制文本"), icon: "copy" as const, disabled: !messageCanBeSaved(message) }] : []),
    ...(canCopyRaw ? [{ id: "copy-raw", label: "COPY", icon: "copy" as const }] : []),
  ];
  // Permission results insert actions before this group. Keep its focused node.
  const copyButtons = <Fragment key="copy-actions">
    <button key="copy" type="button" role="menuitem" disabled={copyDisabled} onClick={() => onCopy("content")}>
      <ClipboardCopy size={17} strokeWidth={2.1} /><span>{copyLabel}</span>
    </button>
    {hasCopyText && <button key="copy-text" type="button" role="menuitem" disabled={!messageCanBeSaved(message)} onClick={() => onCopy("text")}>
      <ClipboardCopy size={17} strokeWidth={2.1} /><span>{translate("复制文本")}</span>
    </button>}
    {canCopyRaw && <button key="copy-raw" type="button" role="menuitem" onClick={() => void copyRaw()}>
      <ClipboardCopy size={17} strokeWidth={2.1} /><span>COPY</span>
    </button>}
  </Fragment>;
  const { status: permissionStatus, loading, retry: retryPermissions } =
    useMessageActionPermissions(message, onLoadPermissions, album);
  const permissionLabel = permissionStatus === "unavailable" ? translate("连接恢复后自动重试")
    : permissionStatus === "loading" ? translate("正在读取操作权限") : translate("无法读取操作权限");
  const menuRef = useRef<HTMLDivElement>(null);
  const [expandedForwardAction, setExpandedForwardAction] = useState<"forward">();
  const quickForwardTargets = forwardTargets.slice(0, MAX_QUICK_FORWARD_TARGETS);
  const [fallbackPosition, setFallbackPosition] = useState({ left: position.left, top: position.top - 21 });
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const layout = calculateContextMenuLayout(
      { x: position.left, y: position.top - 21 },
      { width: window.innerWidth, height: window.innerHeight },
      { width: menu.offsetWidth, height: menu.offsetHeight },
    );
    setFallbackPosition(current => current.left === layout.x && current.top === layout.y
      ? current : { left: layout.x, top: layout.y });
  });
  const fallbackSubmenuSide = fallbackPosition.left + 160 + 6 + 204 <= window.innerWidth - 8
    ? "right"
    : "left";
  const quickForwardItems = quickForwardTargets.map((target) => ({
    id: `quick-forward:${encodeURIComponent(target.id)}`,
    label: target.title,
    icon: "message" as const,
    avatar: target.avatar,
  }));
  const nativeItems: NativeContextMenuItem[] = permissions ? [
    ...(permissions.canReply ? [{ id: "reply", label: translate("回复"), icon: "reply" as const }] : []),
    ...(canForward ? [{
      id: "forward",
      label: translate("转发"),
      icon: "forward" as const,
      middleClickActionId: onRepeat ? "repeat" : undefined,
      actionable: true,
      children: quickForwardItems.length > 0 ? quickForwardItems : undefined,
    }] : []),
    ...copyItems,
    ...(onDownload ? [{ id: "download", label: translate("下载"), icon: "download" as const }] : []),
    ...(permissions.canEdit && isEditableMessageContent(message.content)
      ? [{ id: "edit", label: translate("编辑"), icon: "edit" as const }]
      : []),
    ...(!loading && message.isPinned ? (onUnpin ? [{ id: "unpin", label: translate("取消置顶"), icon: "pin" as const }] : [])
      : !loading && onPin ? [{ id: "pin-message", label: translate("置顶"), icon: "pin" as const }] : []),
    ...(onPlayInWindow ? [{ id: "play-window", label: translate("以小窗播放"), icon: "play-window" as const }] : []),
    ...(permissions.canDeleteOnlyForSelf || permissions.canDeleteForAllUsers
      ? [{ id: "delete", label: translate("删除"), icon: "trash" as const, danger: true }]
      : []),
    ...(onReport ? [{ id: "report", label: translate("举报"), icon: "flag" as const, danger: true }] : []),
  ] : [
    ...copyItems,
    ...(onDownload ? [{ id: "download", label: translate("下载"), icon: "download" as const }] : []),
    ...(onPlayInWindow ? [{ id: "play-window", label: translate("以小窗播放"), icon: "play-window" as const }] : []),
    {
      id: "permissions-status",
      label: permissionLabel,
      icon: permissionStatus === "loading" ? "loading" : "alert",
      status: true,
    },
    ...(permissionStatus === "retryable" ? [{ id: "retry-permissions", label: translate("重试"), icon: "retry" as const, keepOpen: true }] : []),
  ];
  const nativeMenu = useNativeContextMenu({
    label: translate("消息操作"),
    colorTheme: currentColorTheme(),
    keyboardNavigation,
    items: nativeItems,
  }, { x: position.left, y: position.top }, (actionId) => {
    if (actionId === "retry-permissions") retryPermissions();
    else if (actionId === "reply") onReply();
    else if (actionId === "forward") onForward();
    else if (actionId === "repeat" && canForward) onRepeat?.();
    else if (actionId.startsWith("quick-forward:")) {
      const targetId = decodeURIComponent(actionId.slice("quick-forward:".length));
      const target = quickForwardTargets.find((candidate) => candidate.id === targetId);
      if (target) onQuickForward(target);
    }
    else if (actionId === "copy") onCopy("content");
    else if (actionId === "copy-text") onCopy("text");
    else if (actionId === "copy-raw") void copyRaw();
    else if (actionId === "edit") onEdit();
    else if (actionId === "delete") onDelete();
    else if (actionId === "pin-message") onPin?.();
    else if (actionId === "unpin") onUnpin?.();
    else if (actionId === "play-window") onPlayInWindow?.();
    else if (actionId === "download") onDownload?.();
    else if (actionId === "report") onReport?.();
  }, onDismiss);
  useContextMenuDismiss(menuRef, onDismiss);
  useEffect(() => {
    const timer = globalThis.setTimeout(() => {
      const focused = document.activeElement;
      if (focused instanceof HTMLButtonElement && !focused.disabled && menuRef.current?.contains(focused)) return;
      if (!focusFirstMenuButton(menuRef.current)) menuRef.current?.focus({ preventScroll: true });
    }, 0);
    return () => globalThis.clearTimeout(timer);
  }, [permissions]);
  if (nativeMenu) return null;
  return (
    <div
      ref={menuRef}
      className="message-action-menu"
      role="menu"
      aria-label={translate("消息操作")}
      tabIndex={-1}
      style={fallbackPosition}
      data-submenu-side={fallbackSubmenuSide}
      data-keyboard-navigation={keyboardNavigation ? "true" : undefined}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => handleMenuKeyboard(event, onClose)}
      onPointerMove={handleMenuPointerMove}
      onMouseLeave={() => setExpandedForwardAction(undefined)}
    >
      {!permissions ? (
        <>
          {copyButtons}
          {onDownload && (
            <button key="download" type="button" role="menuitem" onClick={onDownload}>
              <Download size={16} strokeWidth={1.9} />
              <span>{translate("下载")}</span>
            </button>
          )}
          <div className="message-action-status" role="status">
            {permissionStatus === "loading" ? <LoaderCircle className="spin" size={15} /> : <AlertCircle size={15} />}
            <span>{permissionLabel}</span>
          </div>
          {permissionStatus === "retryable" && (
            <button type="button" role="menuitem" onClick={retryPermissions}>
              <RefreshCw size={16} strokeWidth={2.1} />{translate("重试")}
            </button>
          )}
        </>
      ) : (
        <>
          {permissions.canReply && (
            <button type="button" role="menuitem" onClick={onReply}>
              <MessageCircleReply size={17} strokeWidth={2.1} />
              <span>{translate("回复")}</span>
            </button>
          )}
          {canForward && quickForwardTargets.length > 0 ? (
            <div
              className="message-action-menu-group"
              onMouseEnter={() => setExpandedForwardAction("forward")}
              onMouseLeave={() => setExpandedForwardAction(undefined)}
            >
              <button
                className="has-submenu"
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={expandedForwardAction === "forward"}
                onClick={onForward}
                onAuxClick={(event) => {
                  if (event.button !== 1 || !onRepeat) return;
                  event.preventDefault();
                  onRepeat();
                }}
              >
                <Forward size={17} strokeWidth={2.1} />
                <span>{translate("转发")}</span>
                <ChevronRight className="context-menu-chevron" size={15} strokeWidth={1.9} />
              </button>
              {expandedForwardAction === "forward" && (
                <div className="message-action-submenu" role="menu" aria-label={translate("快速转发")}>
                  {quickForwardTargets.map((target) => (
                    <button type="button" role="menuitem" key={target.id} onClick={() => onQuickForward(target)}>
                      <Avatar avatar={target.avatar} size="small" />
                      <span>{target.title}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : canForward ? (
            <button
              type="button"
              role="menuitem"
              onClick={onForward}
              onAuxClick={(event) => {
                if (event.button !== 1 || !onRepeat) return;
                event.preventDefault();
                onRepeat();
              }}
            >
              <Forward size={17} strokeWidth={2.1} />
              <span>{translate("转发")}</span>
            </button>
          ) : null}
          {copyButtons}
          {onDownload && (
            <button key="download" type="button" role="menuitem" onClick={onDownload}>
              <Download size={17} strokeWidth={2.1} />
              <span>{translate("下载")}</span>
            </button>
          )}
          {permissions.canEdit && isEditableMessageContent(message.content) && (
            <button type="button" role="menuitem" onClick={onEdit}>
              <Pencil size={17} strokeWidth={2.1} />
              <span>{translate("编辑")}</span>
            </button>
          )}
          {!loading && message.isPinned ? onUnpin && (
            <button type="button" role="menuitem" onClick={onUnpin}>
              <PinOff size={17} strokeWidth={2.1} />
              <span>{translate("取消置顶")}</span>
            </button>
          ) : !loading && onPin && (
            <button type="button" role="menuitem" onClick={onPin}>
              <Pin size={17} strokeWidth={2.1} />
              <span>{translate("置顶")}</span>
            </button>
          )}
          {onPlayInWindow && (
            <button type="button" role="menuitem" onClick={onPlayInWindow}>
              <PictureInPicture2 size={17} strokeWidth={2.1} />
              <span>{translate("以小窗播放")}</span>
            </button>
          )}
          {(permissions.canDeleteOnlyForSelf || permissions.canDeleteForAllUsers) && (
            <button className="is-danger" type="button" role="menuitem" onClick={onDelete}>
              <Trash2 size={17} strokeWidth={2.1} />
              <span>{translate("删除")}</span>
            </button>
          )}
          {onReport && <button className="is-danger" type="button" role="menuitem" onClick={onReport}><Flag size={17} strokeWidth={2.1} /><span>{translate("举报")}</span></button>}
        </>
      )}
    </div>
  );
}
interface DeleteMessagesDialogProps {
  count: number;
  selfCount?: number;
  allCount?: number;
  batch?: boolean;
  preview?: string;
  canDeleteOnlyForSelf: boolean;
  canDeleteForAllUsers: boolean;
  pending: boolean;
  onConfirm: (revoke: boolean) => void;
  onClose: () => void;
}
export function DeleteMessagesDialog({
  count,
  selfCount = count,
  allCount = count,
  batch = false,
  preview,
  canDeleteOnlyForSelf,
  canDeleteForAllUsers,
  pending,
  onConfirm,
  onClose,
}: DeleteMessagesDialogProps) {
  const [pendingScope, setPendingScope] = useState<"self" | "all">();
  const dialogRef = useModalFocus<HTMLElement>(onClose, pending);
  useEffect(() => {
    if (!pending) setPendingScope(undefined);
  }, [pending]);
  const confirm = (scope: "self" | "all") => {
    setPendingScope(scope);
    onConfirm(scope === "all");
  };
  if (!canDeleteOnlyForSelf && !canDeleteForAllUsers) return null;
  return (
    <div className="message-delete-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !pending) onClose();
    }}>
      <section
        ref={dialogRef}
        className="message-delete-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="message-delete-title"
        tabIndex={-1}
      >
        <div className="message-delete-heading">
          <span><Trash2 size={18} strokeWidth={1.9} /></span>
          <div>
            <h3 id="message-delete-title">{batch || count > 1 ? translate("删除 {{value0}} 条消息", { value0: count }) : translate("删除消息")}</h3>
            <p>{translate("选择这次删除对谁生效")}</p>
          </div>
        </div>
        {preview && <p className="message-delete-preview">{preview}</p>}
        <div className="message-delete-options">
          {canDeleteOnlyForSelf && (
            <button
              className="message-delete-option"
              type="button"
              aria-label={translate("仅对我删除")}
              disabled={pending}
              onClick={() => confirm("self")}
            >
              <span className="message-delete-option-icon">
                {pending && pendingScope === "self" ? <LoaderCircle className="spin" size={18} /> : <UserRoundX size={18} />}
              </span>
              <span><strong>{translate("仅对我删除")}{batch && <span className="message-delete-count">{selfCount}</span>}</strong><small>{selfCount < count ? translate("仅删除有权限的 {{value0}} 条，其余保留", { value0: selfCount }) : <>{translate("其他成员仍能看到")}{count > 1 ? translate("这些消息") : translate("这条消息")}</>}</small></span>
            </button>
          )}
          {canDeleteForAllUsers && (
            <button
              className="message-delete-option is-for-everyone"
              type="button"
              aria-label={translate("为所有人删除")}
              disabled={pending}
              onClick={() => confirm("all")}
            >
              <span className="message-delete-option-icon">
                {pending && pendingScope === "all" ? <LoaderCircle className="spin" size={18} /> : <UsersRound size={18} />}
              </span>
              <span><strong>{translate("为所有人删除")}{batch && <span className="message-delete-count">{allCount}</span>}</strong><small>{allCount < count ? translate("仅删除有权限的 {{value0}} 条，其余保留", { value0: allCount }) : translate("从所有成员的聊天记录中移除")}</small></span>
            </button>
          )}
        </div>
        <div className="message-delete-actions">
          <button className="dialog-secondary" type="button" disabled={pending} onClick={onClose}>{translate("取消")}</button>
        </div>
      </section>
    </div>
  );
}

interface PinMessageDialogProps {
  message: Message;
  pending: boolean;
  allowOnlyForSelf: boolean;
  allowNotification: boolean;
  onConfirm: (disableNotification: boolean, onlyForSelf: boolean) => void;
  onClose: () => void;
}

export function PinMessageDialog({ message, pending, allowOnlyForSelf, allowNotification, onConfirm, onClose }: PinMessageDialogProps) {
  const dialogRef = useModalFocus<HTMLElement>(onClose, pending);
  const [disableNotification, setDisableNotification] = useState(false);
  const [onlyForSelf, setOnlyForSelf] = useState(false);
  return (
    <div className="message-delete-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !pending) onClose();
    }}>
      <section ref={dialogRef} className="message-pin-dialog" role="dialog" aria-modal="true" aria-labelledby="pin-message-title" tabIndex={-1}>
        <header className="message-pin-heading">
          <span className="message-pin-heading-icon"><Pin size={19} strokeWidth={2} /></span>
          <div><h3 id="pin-message-title">{translate("置顶消息")}</h3><p>{translate("让这条消息显示在会话顶部")}</p></div>
        </header>
        <p className="message-pin-preview">{message.content.kind === "text" ? message.content.text : translate("这条消息")}</p>
        <div className="message-pin-options">
          {allowOnlyForSelf && <label className={`message-pin-option${onlyForSelf ? " is-selected" : ""}`}>
            <input type="checkbox" checked={onlyForSelf} onChange={(event) => setOnlyForSelf(event.target.checked)} />
            <span className="message-pin-option-icon"><UserRound size={17} strokeWidth={1.9} /></span>
            <span><strong>{translate("仅为我置顶")}</strong><small>{translate("其他成员不会看到这条置顶")}</small></span>
          </label>}
          {allowNotification && !onlyForSelf && <label className={`message-pin-option${disableNotification ? " is-selected" : ""}`}>
            <input type="checkbox" checked={disableNotification} onChange={(event) => setDisableNotification(event.target.checked)} />
            <span className="message-pin-option-icon"><BellOff size={17} strokeWidth={1.9} /></span>
            <span><strong>{translate("静音置顶通知")}</strong><small>{translate("不会向群成员发送置顶提醒")}</small></span>
          </label>}
        </div>
        <div className="message-delete-actions">
          <button className="dialog-secondary" type="button" disabled={pending} onClick={onClose}>{translate("取消")}</button>
          <button className="dialog-primary message-pin-confirm" type="button" disabled={pending} onClick={() => onConfirm(disableNotification, onlyForSelf)}>
            {pending ? <LoaderCircle className="spin" size={16} /> : <Pin size={16} />}{translate("置顶消息")}</button>
        </div>
      </section>
    </div>
  );
}

interface AutoDeleteDialogProps {
  currentTime: number;
  pending: boolean;
  onConfirm: (seconds: number) => void;
  onClose: () => void;
}

const AUTO_DELETE_PRESETS = [
  [0, "关闭"],
  [86400, "1 天"],
  [604800, "1 周"],
  [2592000, "1 个月"],
] as const;

export function AutoDeleteDialog({ currentTime, pending, onConfirm, onClose }: AutoDeleteDialogProps) {
  const dialogRef = useModalFocus<HTMLElement>(onClose, pending);
  const isPreset = AUTO_DELETE_PRESETS.some(([seconds]) => seconds === currentTime);
  const [selection, setSelection] = useState(isPreset ? String(currentTime) : "custom");
  const [customDays, setCustomDays] = useState(String(Math.max(1, Math.ceil((currentTime || 86400) / 86400))));
  const seconds = selection === "custom" ? Number(customDays) * 86400 : Number(selection);
  const valid = Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 31_536_000;
  return (
    <div className="message-delete-backdrop" role="presentation">
      <section ref={dialogRef} className="auto-delete-dialog" role="dialog" aria-modal="true" aria-labelledby="auto-delete-title" tabIndex={-1}>
        <header className="message-forward-heading">
          <span className="message-forward-heading-icon"><Trash2 size={18} strokeWidth={1.9} /></span>
          <div><h3 id="auto-delete-title">{translate("自动删除消息")}</h3><p>{translate("新消息会在设定时间后自动删除，历史消息不会受影响")}</p></div>
        </header>
        <label className="auto-delete-field">{translate("删除时间")}<select aria-label={translate("自动删除时长")} value={selection} onChange={(event) => setSelection(event.target.value)} disabled={pending}>
            {AUTO_DELETE_PRESETS.map(([value, label]) => <option key={value} value={value}>{translate(label)}</option>)}
            <option value="custom">{translate("自定义")}</option>
          </select>
        </label>
        {selection === "custom" && <label className="auto-delete-field">{translate("自定义天数")}<input aria-label={translate("自定义天数")} type="number" min={1} max={365} step={1} value={customDays} onChange={(event) => setCustomDays(event.target.value)} disabled={pending} />
        </label>}
        <div className="message-delete-actions">
          <button className="dialog-primary" type="button" disabled={pending || !valid} onClick={() => onConfirm(seconds)}>{pending ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />}{translate("保存")}</button>
          <button className="dialog-secondary" type="button" disabled={pending} onClick={onClose}>{translate("取消")}</button>
        </div>
      </section>
    </div>
  );
}
