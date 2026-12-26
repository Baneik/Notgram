import { ServiceMessageContent, type ServicePerson } from "./ServiceMessageContent";
import type { SenderChat } from "./conversationMessages";
import { messageCanBeSaved } from "../telegram/messageLifecycle";
import { servicePersonIds } from "../telegram/serviceMessages";
import { MessageDeliveryStatus } from "./MessageDeliveryStatus";
import { translate } from "../i18n";
import { useTranslation } from "react-i18next";
import {
  Check,
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  Forward,
  Image as ImageIcon,
  LoaderCircle,
  Save,
  X,
} from "lucide-react";
import {
  memo,
  useEffect,
  useContext,
  useId,
  useLayoutEffect,
  useCallback,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useVisibleFile } from "../hooks/useVisibleFile";
import { FILE_PREVIEW_PRIORITY } from "../telegram/fileDownloadQueue";
import { MEDIA_PREFETCH_ROOT_MARGIN, MESSAGE_SCROLL_ROOT_SELECTOR } from "../utils/mediaPrefetch";
import type { ExpandQuoteHandler } from "./CollapsibleBlockQuote";
import type {
  Message,
  MessageReactionSenderPage,
  MessageReactionType,
  MessageReplyQuote,
  StickerPreviewTarget,
  User,
} from "../telegram/types";
import { MessageMetadata, MessageSideMetadata } from "./MessageMetadata";
import { MessageTextFlow, MessageTextLayoutContext } from "./MessageTextFlow";
import { fitMediaLayout } from "../utils/mediaLayout";
import { latestPhotoPreview } from "../media/photoPreview";
import { isGroupFirst, type MessageGroupPosition } from "../utils/messageGrouping";
import { TgsSticker } from "./TgsSticker";
import { StickerPlaceholder } from "./StickerPlaceholder";
import { AutoplayVideo } from "./AutoplayVideo";
import { StableImage } from "./StableImage";
import { ConversationPhoto } from "./ConversationPhoto";
import { VideoPreview } from "./VideoPreview";
import { MessageRichText } from "./MessageRichText";
import { RichMessageContent } from "./RichMessageContent";
import { highlightedText } from "../utils/textHighlight";
import { AudioPlayer } from "./AudioPlayer";
import {
  nextVisibleMediaFileId,
  shouldAutoDownload,
  type AutoDownloadPolicy,
} from "../media/autoDownload";
import {
  consumeMessageEntrance,
  MESSAGE_ENTRANCE_LIFETIME_MS,
  type MessageEntrance,
} from "../utils/messageEntrance";
import { isLargeEmojiText } from "../utils/largeEmoji";
import { replyQuoteFromSelection } from "../utils/messageTextSelection";
import { MediaProgressRing } from "./MediaProgressRing";
import { PollMessage } from "./PollMessage";
import { InlineKeyboard } from "./InlineKeyboard";
import { formatFileSize, isExecutableFile } from "../utils/fileTransfer";
import { localMediaSource } from "../media/localMediaSource";
import { MediaSpoiler } from "./Spoiler";
import { MessageReactions } from "./MessageReactions";
import { writeClipboardText } from "../utils/clipboard";
import { telegramStore, type TelegramState } from "../store/telegramStore";
import { usePreferencesStore } from "../store/preferencesStore";
import { visibleMessageReactions } from "../utils/localBlockedReactions";
import { readMessageAttachment, startAttachmentDrag } from "../utils/attachmentDrag";

export interface ReplyPreview {
  author: string;
  text: string;
  chatId?: string;
  messageId?: string;
  isCurrentUser?: boolean;
  isAdministrator?: boolean;
  concealed?: boolean;
}

export interface MessageBubbleProps {
  message: Message;
  entrance?: MessageEntrance;
  senderName: string;
  senderLabel?: string;
  senderLabelConcealed?: boolean;
  senderLayoutName?: string;
  senderIsAdministrator?: boolean;
  senderProfileAvailable: boolean;
  channelAuthor?: string;
  showChannelMetadata?: boolean;
  sideTime?: "auto" | "open";
  channelPost?: boolean;
  channelDiscussionAction?: ReactNode;
  serviceMembers?: ServicePerson[];
  serviceTargetSummary?: string;
  groupPosition: MessageGroupPosition;
  replyPreview?: ReplyPreview;
  forwardLabel?: string;
  onOpenForwardSource?: () => void;
  selectionMode: boolean;
  selected: boolean;
  highlighted: boolean;
  searchQuery?: string;
  selectionPending: boolean;
  joinsSelectionBefore: boolean;
  selectionLimitReached: boolean;
  onToggleSelection: (message: Message) => void;
  onOpenActions: (
    message: Message,
    left: number,
    top: number,
    returnFocus?: HTMLElement,
    replyQuote?: MessageReplyQuote,
    keyboardNavigation?: boolean,
  ) => Promise<void>;
  onLoadRawMessage: (chatId: string, messageId: string) => Promise<string | undefined>;
  onDownload: (fileId: number, fileName: string) => Promise<void>;
  onCancelDownload: (fileId: number) => Promise<void>;
  onRecoverFile: (fileId: number, priority?: number) => Promise<boolean>;
  onOpenFile: (sourcePath: string, fileId?: number) => Promise<boolean>;
  onSaveFileAs: (sourcePath: string, fileName: string) => Promise<void>;
  onOpenDownloadDirectory: () => Promise<void>;
  onStream: (fileId: number, size: number, mimeType?: string) => Promise<string | undefined>;
  onSuspendStream: (fileId: number, source?: string) => Promise<void>;
  onRetry: (messageId: string, chatId?: string) => Promise<void>;
  onCancelUpload: (messageId: string, chatId?: string) => Promise<void>;
  onReaction: (messageId: string, emoji: string, chosen: boolean, chatId?: string) => Promise<void>;
  onLoadReactionSenders: (
    messageId: string,
    type: MessageReactionType,
    offset?: string,
    chatId?: string,
  ) => Promise<MessageReactionSenderPage>;
  onPollAnswer: (messageId: string, optionPositions: number[], chatId?: string) => Promise<boolean>;
  onBotCallback: TelegramState["getCallbackQueryAnswer"];
  onCollapseQuote: (
    messageId: string,
    collapse: () => void,
    pointerClientY: number,
    getCollapsedAnchor: () => Element | null,
  ) => void;
  onExpandQuote?: ExpandQuoteHandler;
  onMount?: (onPinned?: (pinned: boolean) => void) => boolean;
  deferUntilPinned?: boolean;
  previousAudioPlaybackId?: string;
  nextAudioPlaybackId?: string;
  onOpenReply: (chatId: string, messageId: string) => void;
  onOpenSenderProfile: (senderId: string) => void;
  users: ReadonlyMap<string, User>;
  senderChats: ReadonlyMap<string, SenderChat>;
  onOpenMention: (username?: string, userId?: string) => void;
  onSearchHashtag: (hashtag: string) => void;
  onOpenMedia?: (messageId: string, chatId?: string, windowed?: boolean) => void;
  onOpenStickerSet?: (stickerSetId: string, sticker?: StickerPreviewTarget) => void;
  cornerAction?: ReactNode;
  albumItem?: boolean;
  sharedAlbumMetadata?: boolean;
  autoplayAnimations: boolean;
  autoDownloadPolicy: AutoDownloadPolicy;
  locallyConcealed?: boolean;
  localBlockGroupId?: string;
  onRevealLocallyBlocked?: () => void;
  blockedReactionSenderIds?: ReadonlySet<string>;
}

function MessageBubbleComponent({
  message,
  entrance,
  senderName,
  senderLabel,
  senderLabelConcealed = false,
  senderLayoutName,
  senderIsAdministrator = false,
  senderProfileAvailable,
  channelAuthor,
  showChannelMetadata = false,
  sideTime,
  channelPost: channelPostRequested = false,
  channelDiscussionAction,
  serviceMembers,
  serviceTargetSummary,
  groupPosition,
  replyPreview,
  forwardLabel,
  onOpenForwardSource,
  selectionMode,
  selected,
  highlighted,
  searchQuery,
  selectionPending,
  joinsSelectionBefore,
  selectionLimitReached,
  onToggleSelection,
  onOpenActions,
  onLoadRawMessage,
  onDownload,
  onCancelDownload,
  onRecoverFile,
  onOpenFile,
  onSaveFileAs,
  onOpenDownloadDirectory,
  onStream,
  onSuspendStream,
  onRetry,
  onCancelUpload,
  onReaction,
  onLoadReactionSenders,
  onPollAnswer,
  onBotCallback,
  onCollapseQuote,
  onExpandQuote,
  onMount,
  deferUntilPinned = false,
  previousAudioPlaybackId,
  nextAudioPlaybackId,
  onOpenReply,
  onOpenSenderProfile,
  users,
  senderChats,
  onOpenMention,
  onSearchHashtag,
  onOpenMedia,
  onOpenStickerSet,
  cornerAction,
  albumItem = false,
  sharedAlbumMetadata = false,
  autoplayAnimations,
  autoDownloadPolicy,
  locallyConcealed = false,
  localBlockGroupId,
  onRevealLocallyBlocked,
  blockedReactionSenderIds = new Set(),
}: MessageBubbleProps) {
  useTranslation();
  const timeDescriptionId = useId();
  const entranceKindRef = useRef<MessageEntrance | undefined>(undefined);
  const entranceCleanupRef = useRef<(() => void) | undefined>(undefined);
  const rowRef = useRef<HTMLElement | null>(null);
  const [failedMediaSources, setFailedMediaSources] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const attemptedMediaRecoveryRef = useRef(new Set<string>());
  const mediaFailureAttemptsRef = useRef(new Map<string, number>());
  const mediaRetryTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [readyStickerSource, setReadyStickerSource] = useState<string>();
  const contextReplyQuoteRef = useRef<MessageReplyQuote | undefined>(undefined);
  const content = message.content;
  const textLayoutVersion = sideTime
    ? `side:${message.isPending}:${searchQuery}`
    : `${message.sentAt}:${message.editedAt}:${message.delivery}:${message.isPinned}:${message.outgoing}:${message.isPending}:${searchQuery}`;
  const developerMode = usePreferencesStore((state) => state.developerMode);
  const collapseQuote = useCallback(
    (
      collapse: () => void,
      pointerClientY: number,
      getCollapsedAnchor: () => Element | null,
    ) => onCollapseQuote(message.id, collapse, pointerClientY, getCollapsedAnchor),
    [message.id, onCollapseQuote],
  );
  const selectedReplyQuoteFor = (shell: HTMLElement) => {
    const sourceText = content.kind === "text"
      ? content.text
      : content.kind === "media" || content.kind === "file"
        ? content.caption
        : undefined;
    const sourceEntities = content.kind === "text"
      ? content.entities
      : content.kind === "media" || content.kind === "file"
        ? content.captionEntities
        : undefined;
    const selection = globalThis.getSelection();
    const surface = sourceText
      ? [...shell.querySelectorAll<HTMLElement>(".message-rich-text")]
          .find((candidate) => {
            const anchor = selection?.anchorNode;
            const focus = selection?.focusNode;
            return Boolean(
              anchor && focus &&
              (anchor === candidate || candidate.contains(anchor)) &&
              (focus === candidate || candidate.contains(focus)),
            );
          })
      : undefined;
    return sourceText && surface
      ? replyQuoteFromSelection(selection, surface, sourceText, sourceEntities)
      : undefined;
  };
  const isSticker = content.kind === "media" && content.mediaType === "sticker";
  const audioShellClass = content.kind === "media" && ["audio", "voice"].includes(content.mediaType)
    ? `is-${content.mediaType}-shell` : "";
  const isService = content.kind === "service" || content.kind === "unsupported";
  const channelPost = channelPostRequested && !isService;
  const handleDeveloperCopyClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (
      !developerMode ||
      !event.ctrlKey ||
      event.button !== 0
    ) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("button, a, input, textarea, select, video, audio, [role='button']")) return;
    event.preventDefault();
    event.stopPropagation();
    const signal = telegramStore.getState().messageActionSignal;
    void onLoadRawMessage(message.chatId, message.id)
      .then((raw) => raw ? writeClipboardText(raw, signal) : undefined)
      .catch(() => undefined);
  }, [developerMode, message, onLoadRawMessage]);
  const isVisual = content.kind === "media" &&
    ["photo", "video", "videoNote", "animation", "sticker"].includes(content.mediaType);
  const hasCaption = !albumItem && content.kind === "media" && Boolean(content.caption);
  const showSender = !albumItem && !message.outgoing && !forwardLabel && (
    channelPost || (!isSticker && isGroupFirst(groupPosition))
  );
  const fullMediaSource = content.kind === "media" ? localMediaSource(content.localPath) : undefined;
  const localPreviewSource = content.kind === "media"
    ? localMediaSource(content.thumbnailPath)
    : undefined;
  const embeddedPreviewSource = content.kind === "media" ? content.previewDataUrl : undefined;
  const previewSource = localPreviewSource ?? embeddedPreviewSource;
  const usableFullMediaSource = fullMediaSource && failedMediaSources.has(fullMediaSource)
    ? undefined
    : fullMediaSource;
  const usablePreviewSource = previewSource && failedMediaSources.has(previewSource)
    ? undefined
    : previewSource;
  const isVideoSticker = content.kind === "media" && content.mediaType === "sticker" && (
    content.mimeType === "video/webm" || /\.webm(?:$|[?#])/i.test(content.localPath ?? "")
  );
  const isTgsSticker = content.kind === "media" && content.mediaType === "sticker" && (
    content.mimeType === "application/x-tgsticker" || /\.tgs(?:$|[?#])/i.test(content.localPath ?? "")
  );
  const imageMediaSource = content.kind === "media" && (isVideoSticker || isTgsSticker)
    ? usablePreviewSource
    : usableFullMediaSource ?? usablePreviewSource;
  const activeMediaSource = usableFullMediaSource ?? usablePreviewSource;
  const [measuredMedia, setMeasuredMedia] = useState(() => {
    if (!imageMediaSource || albumItem || content.kind !== "media" || content.mediaType !== "photo" ||
      (content.width && content.height)) return;
    const cached = latestPhotoPreview(imageMediaSource, false)?.value;
    if (cached) return { source: imageMediaSource, width: cached.sourceWidth, height: cached.sourceHeight };
  });
  useEffect(() => {
    const validSources = new Set([fullMediaSource, previewSource].filter((value): value is string => Boolean(value)));
    setFailedMediaSources((current) => {
      const next = new Set([...current].filter((source) => validSources.has(source)));
      return next.size === current.size ? current : next;
    });
    for (const [source, timer] of mediaRetryTimersRef.current) {
      if (validSources.has(source)) continue;
      clearTimeout(timer);
      mediaRetryTimersRef.current.delete(source);
      mediaFailureAttemptsRef.current.delete(source);
    }
  }, [fullMediaSource, previewSource]);
  useEffect(() => () => {
    for (const timer of mediaRetryTimersRef.current.values()) clearTimeout(timer);
    mediaRetryTimersRef.current.clear();
  }, []);
  const measuredSize = measuredMedia && (
    measuredMedia.source === activeMediaSource || failedMediaSources.has(measuredMedia.source)
  ) ? measuredMedia : undefined;
  const declaredMediaSize = content.kind === "media" &&
    Number.isFinite(content.width) && (content.width ?? 0) > 0 &&
    Number.isFinite(content.height) && (content.height ?? 0) > 0
    ? { width: content.width, height: content.height }
    : undefined;
  const mediaLayout = content.kind === "media" && isVisual
    ? fitMediaLayout(
        content.mediaType,
        declaredMediaSize?.width ?? measuredSize?.width,
        declaredMediaSize?.height ?? measuredSize?.height,
        {
          hasReadableText: hasCaption || Boolean(replyPreview) || Boolean(forwardLabel),
        },
      )
    : undefined;
  const onLayoutCommitted = useContext(MessageTextLayoutContext);
  // Unknown source dimensions can replace the placeholder after decoding.
  // Reconcile the viewport in this commit, before a ResizeObserver delivery.
  useLayoutEffect(() => {
    onLayoutCommitted?.();
  }, [mediaLayout?.width, mediaLayout?.height, onLayoutCommitted]);
  const reactions = visibleMessageReactions(message, blockedReactionSenderIds);
  const showReactionFooter = !selectionMode && !isService && !albumItem && reactions.length > 0;

  const visualShellStyle = mediaLayout
    ? {
        "--visual-card-width": `${mediaLayout.width}px`,
      } as CSSProperties
    : undefined;
  const rememberMediaSize = (source: string | undefined, width: number, height: number) => {
    if (!source || width <= 0 || height <= 0 || declaredMediaSize) return;
    // Two late decodes can move an entire bottom-aligned viewport in opposite
    // directions. Keep its reserved box (object-fit: contain) for this mount.
    // A subsequent mount can start with the cached photo's actual dimensions.
    if (!albumItem && content.kind === "media" &&
      (content.mediaType === "photo" || content.mediaType === "animation" || content.mediaType === "video") &&
      rowRef.current?.closest(".message-list:not(.is-detached)")) return;
    setMeasuredMedia((current) => current?.source === source &&
      current.width === width && current.height === height
      ? current
      : { source, width, height });
  };
  const markMediaSourceFailed = (source: string | undefined) => {
    if (!source) return;
    setFailedMediaSources((current) => {
      if (current.has(source)) return current;
      const next = new Set(current);
      next.add(source);
      return next;
    });
    const attempts = (mediaFailureAttemptsRef.current.get(source) ?? 0) + 1;
    mediaFailureAttemptsRef.current.set(source, attempts);
    const scheduleRetry = () => {
      if (mediaRetryTimersRef.current.has(source)) return;
      const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attempts - 1, 5));
      const timer = setTimeout(() => {
        mediaRetryTimersRef.current.delete(source);
        setFailedMediaSources((current) => {
          if (!current.has(source)) return current;
          const next = new Set(current);
          next.delete(source);
          return next;
        });
      }, delay);
      mediaRetryTimersRef.current.set(source, timer);
    };
    if (content.kind !== "media") {
      scheduleRetry();
      return;
    }
    if (attemptedMediaRecoveryRef.current.has(source)) {
      scheduleRetry();
      return;
    }
    const fileId = source === fullMediaSource
      ? content.fileId
      : source === localPreviewSource ? content.thumbnailFileId : undefined;
    if (fileId === undefined) {
      scheduleRetry();
      return;
    }
    attemptedMediaRecoveryRef.current.add(source);
    void onRecoverFile(fileId, 32).then((recovered) => {
      if (!recovered) return;
      setFailedMediaSources((current) => {
        if (!current.has(source)) return current;
        const next = new Set(current);
        next.delete(source);
        return next;
      });
    }).catch(() => undefined).finally(scheduleRetry);
  };
  const markMediaSourceReady = (source: string | undefined) => {
    if (!source) return;
    mediaFailureAttemptsRef.current.delete(source);
    const timer = mediaRetryTimersRef.current.get(source);
    if (timer !== undefined) clearTimeout(timer);
    mediaRetryTimersRef.current.delete(source);
    setFailedMediaSources((current) => {
      if (!current.has(source)) return current;
      const next = new Set(current);
      next.delete(source);
      return next;
    });
  };
  useEffect(() => {
    const retry = () => {
      setFailedMediaSources((current) => {
        if (current.size === 0) return current;
        const next = new Set<string>();
        return next;
      });
    };
    globalThis.addEventListener?.("online", retry);
    return () => globalThis.removeEventListener?.("online", retry);
  }, []);
  const fileProgress = (content.kind === "file" || content.kind === "media") && content.progress !== undefined
    ? `${Math.round(content.progress * 100)}%`
    : undefined;
  const transferProgress = content.kind === "file" || content.kind === "media"
    ? content.progress ?? 0
    : 0;
  // Sticker outlines, thumbnails, and decoded media are all visual loading
  // surfaces. Keep transfer UI out of them; a stale TDLib file state must not
  // put a download button over a sticker that is already visible.
  const stickerVisualPending = isSticker && (
    !activeMediaSource || readyStickerSource !== activeMediaSource
  );
  const hideStickerDownloadControls = isSticker && (
    stickerVisualPending || Boolean(activeMediaSource)
  );
  const downloadFileId = content.kind === "file" || content.kind === "media"
    ? content.fileId
    : undefined;
  const downloadFileName = content.kind === "file" || content.kind === "media"
    ? content.fileName
    : "";
  const canDownload = (content.kind === "file" || content.kind === "media") &&
    downloadFileId !== undefined &&
    content.canDownload !== false &&
    !content.isDownloaded &&
    !content.isDownloading &&
    !hideStickerDownloadControls;
  const canCancelUpload = (content.kind === "file" || content.kind === "media") &&
    content.isUploading === true;
  const canCancelDownload = (content.kind === "file" || content.kind === "media") &&
    downloadFileId !== undefined && content.isDownloading === true;
  const renderMediaTransferProgress = () => content.kind === "media" &&
    (content.isDownloading || content.isUploading) &&
    (!hideStickerDownloadControls || content.isUploading === true) ? (
      <span
        className="media-progress"
        role="progressbar"
        aria-label={translate("{{value0}} {{value1}}", {
          value0: content.isUploading ? translate("上传") : translate("下载"),
          value1: downloadFileName,
        })}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(transferProgress * 100)}
      >
        {(canCancelUpload || canCancelDownload) && (
          <button type="button" aria-label={translate("{{value0}} {{value1}}", {
            value0: canCancelUpload ? translate("取消上传") : translate("取消下载"),
            value1: downloadFileName,
          })} title={canCancelUpload ? translate("取消上传") : translate("取消下载")} onClick={() => canCancelUpload ? void onCancelUpload(message.id, message.chatId) : void onCancelDownload(downloadFileId!)}>
            <MediaProgressRing progress={transferProgress} size={30} />
            <X className="media-progress-cancel" size={14} strokeWidth={2.2} />
          </button>
        )}
        {!canCancelUpload && !canCancelDownload && (
          <span><MediaProgressRing progress={transferProgress} /></span>
        )}
      </span>
    ) : undefined;
  const localFilePath = content.kind === "file" || content.kind === "media"
    ? content.localPath
    : undefined;
  const canOpenFile = (content.kind === "file" || content.kind === "media") &&
    content.isDownloaded === true && Boolean(localFilePath);
  const executableFile = (content.kind === "file" || content.kind === "media") &&
    isExecutableFile(content.fileName, content.mimeType);
  const fileSizeLabel = content.kind === "file" || content.kind === "media"
    ? formatFileSize(content.size) ?? content.sizeLabel
    : undefined;
  const openOrDownloadFile = () => {
    if (canOpenFile) {
      if (executableFile) void onOpenDownloadDirectory();
      else void onOpenFile(localFilePath!, downloadFileId);
    } else if (canDownload) {
      void onDownload(downloadFileId!, downloadFileName);
    }
  };
  const previewFileId = content.kind === "media" && content.thumbnailFileId !== undefined &&
    content.thumbnailCanDownload === true && !content.thumbnailPath
    ? content.thumbnailFileId
    : undefined;
  // A progress update must not release the queue owner of an automatic request.
  const automaticFileId = shouldAutoDownload(content, autoDownloadPolicy, true) &&
    (content.kind === "file" || content.kind === "media")
    ? content.fileId
    : undefined;
  // Full videos can take long enough to leave the player as an empty block.
  // Fetch their small TDLib thumbnail first, then let the next render enqueue
  // the full file. Photos and stickers still fetch their display asset directly.
  const lazyMediaFileId = nextVisibleMediaFileId(
    content,
    automaticFileId,
    previewFileId,
  );
  const lazyMediaIsThumbnail = content.kind === "media" &&
    lazyMediaFileId !== undefined && lazyMediaFileId === content.thumbnailFileId;
  const lazyMediaRef = useVisibleFile<HTMLElement>(
    lazyMediaFileId,
    lazyMediaFileId !== undefined &&
      (lazyMediaIsThumbnail || automaticFileId !== undefined),
    // Small posters must not wait for full-file prefetches. Both priorities
    // remain reclaimable when the conversation unmounts.
    lazyMediaIsThumbnail ? FILE_PREVIEW_PRIORITY : 18,
    MEDIA_PREFETCH_ROOT_MARGIN,
    false,
    MESSAGE_SCROLL_ROOT_SELECTOR,
  );
  const setMessageRowRef = useCallback((element: HTMLElement | null) => {
    const previousElement = rowRef.current;
    if (previousElement && previousElement !== element) {
      previousElement.classList.remove(
        "is-preparing-entrance-incoming",
        "is-preparing-entrance-outgoing",
      );
    }
    entranceCleanupRef.current?.();
    entranceCleanupRef.current = undefined;
    rowRef.current = element;
    lazyMediaRef.current = element;
    if (!element) return;
    const preparedEntrance = entrance ?? (deferUntilPinned
      ? message.outgoing ? "outgoing" : "incoming"
      : undefined);
    if (!preparedEntrance) {
      onMount?.();
      return;
    }
    const list = element.closest<HTMLElement>(".message-list");
    if (!list) return;
    // Virtuoso can mount a new block one frame before the bottom pin. Preserve
    // the keyframe's initial pose, but do not spend the animation offscreen.
    const preparingClass = `is-preparing-entrance-${preparedEntrance}`;
    element.classList.add(preparingClass);
    let observer: IntersectionObserver | undefined;
    let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
    let visibleAtPinnedEdge = false;
    let bottomPinned = !deferUntilPinned || !onMount;
    let started = false;
    let waiting = true;
    const clearEntranceWait = () => {
      waiting = false;
      observer?.disconnect();
      if (timeout !== undefined) globalThis.clearTimeout(timeout);
      if (entranceCleanupRef.current === clearEntranceWait) {
        entranceCleanupRef.current = undefined;
      }
    };
    const startEntrance = () => {
      if (started || !element.isConnected || !list.isConnected) return;
      started = true;
      clearEntranceWait();
      const claimedEntrance = consumeMessageEntrance(message);
      element.classList.remove(preparingClass);
      if (claimedEntrance) {
        const reduceMotion = document.documentElement.classList.contains("reduce-motion") ||
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (!reduceMotion) {
          entranceKindRef.current = claimedEntrance;
          void element.offsetWidth;
          element.classList.add(`is-entering-${claimedEntrance}`);
        }
      }
    };
    const startWhenReady = () => {
      if (visibleAtPinnedEdge && bottomPinned) startEntrance();
    };
    observer = new IntersectionObserver((entries) => {
      const entry = entries.find((candidate) => candidate.target === element);
      const rootBounds = entry?.rootBounds;
      if (!entry?.isIntersecting || !rootBounds) {
        visibleAtPinnedEdge = false;
        return;
      }
      const rowBounds = entry.boundingClientRect;
      visibleAtPinnedEdge = rowBounds.height >= rootBounds.height
        ? rowBounds.top < rootBounds.bottom && rowBounds.bottom <= rootBounds.bottom + 1
        : entry.intersectionRect.height >= rowBounds.height - 1 &&
          rowBounds.top >= rootBounds.top - 1 && rowBounds.bottom <= rootBounds.bottom + 1;
      startWhenReady();
    }, { root: list, threshold: [0, 0.99, 1] });
    observer.observe(element);
    const showWithoutEntrance = () => {
      clearEntranceWait();
      element.classList.remove(preparingClass);
      consumeMessageEntrance(message);
    };
    const willPinAtBottom = onMount?.((pinned) => {
      if (!waiting) return;
      if (!pinned) { showWithoutEntrance(); return; }
      bottomPinned = true;
      // The scroll owner has committed the initial layout. Waiting for a second
      // asynchronous intersection delivery can hide an already placed bubble.
      if (deferUntilPinned) startEntrance();
      else startWhenReady();
    });
    if (started) return;
    if (willPinAtBottom === false) {
      showWithoutEntrance();
      return;
    }
    timeout = globalThis.setTimeout(showWithoutEntrance, MESSAGE_ENTRANCE_LIFETIME_MS);
    entranceCleanupRef.current = clearEntranceWait;
  }, [
    deferUntilPinned,
    entrance,
    lazyMediaRef,
    message.chatId,
    message.id,
    message.outgoing,
    onMount,
  ]);

  const selectionDisabled = selectionLimitReached && !selected;

  const messageMeta = isService || sideTime ? null : albumItem && (channelPost || sharedAlbumMetadata) ? (
    (message.delivery === "failed" || message.delivery === "sending") ? (
      <span className="media-album-item-delivery">
        <MessageDeliveryStatus messages={[message]} channelPost={channelPost} onRetry={onRetry} />
      </span>
    ) : null
  ) : (
    <MessageMetadata message={message} channelPost={channelPost} showChannelMetadata={showChannelMetadata}
      channelAuthor={channelAuthor} onOpenAuthor={!forwardLabel ? onOpenForwardSource : undefined} onRetry={onRetry} />
  );

  const inlineVoiceMeta = content.kind === "media" && content.mediaType === "voice" &&
    !hasCaption && !showReactionFooter && !channelPost;

  const visualCaption = content.kind === "media" && hasCaption && content.caption ? (
    <MessageTextFlow className="photo-caption-flow" forceWrapped={channelPost} layoutSource={content} layoutVersion={textLayoutVersion}>
      <MessageRichText
        chatId={message.chatId}
        className="photo-caption"
        text={content.caption}
        entities={content.captionEntities}
        highlightQuery={searchQuery}
        onOpenMention={onOpenMention}
        onSearchHashtag={onSearchHashtag}
        onCollapseQuote={collapseQuote}
        onExpandQuote={onExpandQuote}
      />
      {!showReactionFooter && messageMeta}
    </MessageTextFlow>
  ) : null;

  const richContent = content.kind === "rich" ? (
    <RichMessageContent
      blocks={content.blocks}
      isRtl={content.isRtl}
      isFull={content.isFull}
      onCollapseQuote={collapseQuote}
      onExpandQuote={onExpandQuote}
      messageId={message.id}
      highlightQuery={searchQuery}
      autoDownloadPolicy={autoDownloadPolicy}
      canSavePhoto={messageCanBeSaved(message)}
      onDownload={onDownload}
      onCancelDownload={onCancelDownload}
      onRecoverFile={onRecoverFile}
      onStream={onStream}
      onSuspendStream={onSuspendStream}
      onSearchHashtag={onSearchHashtag}
    />
  ) : null;

  return (
    <article
      ref={setMessageRowRef}
      className={`message-row group-${groupPosition} ${message.outgoing ? "is-outgoing" : "is-incoming"} ${message.isRemoving ? "is-removing" : ""} ${message.isLocallyDeleted ? "is-locally-deleted" : ""} ${isService ? "is-service" : ""} ${channelPost ? "is-channel-post" : ""} ${content.kind === "unsupported" ? "is-unsupported" : ""} ${selected ? "is-selected" : ""} ${selectionPending ? "is-selection-pending" : ""} ${joinsSelectionBefore ? "joins-selection-before" : ""} ${highlighted ? "is-notification-target" : ""} ${albumItem ? "is-album-item" : ""}`}
      data-message-id={message.id}
      inert={message.isRemoving || undefined}
      aria-hidden={message.isRemoving || undefined}
      data-local-block-group={localBlockGroupId}
      onContextMenuCapture={(event) => {
        if (!developerMode || selectionMode || (event.ctrlKey && event.button === 2) ||
          !(event.target instanceof Element) || event.target.closest(".message-bubble-shell")) return;
        event.preventDefault();
        event.stopPropagation();
        const shell = event.currentTarget.querySelector<HTMLElement>(".message-bubble-shell");
        void onOpenActions(message, event.clientX, event.clientY, shell ?? undefined);
      }}
      onClickCapture={(event) => {
        // Album tiles keep their media controls mounted during selection. Claim
        // the click before a video, spoiler or download button can activate.
        if (!selectionMode || !albumItem) return;
        event.preventDefault();
        event.stopPropagation();
        if (!selectionDisabled) void onToggleSelection(message);
      }}
      onClick={(event) => {
        if (!selectionMode || isService || selectionDisabled) return;
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest("button, a, input, textarea, select, video, audio, [role='button']")) return;
        void onToggleSelection(message);
      }}
      onAnimationEnd={(event) => {
        if (
          event.target === event.currentTarget &&
          event.animationName.startsWith("message-enter-") &&
          entranceKindRef.current
        ) {
          event.currentTarget.classList.remove(`is-entering-${entranceKindRef.current}`);
          entranceKindRef.current = undefined;
        }
      }}
    >
      <div
        className={`message-bubble-shell ${isVisual ? "is-visual-shell" : ""} ${isSticker ? "is-sticker-shell" : ""} ${channelPost ? "is-channel-post-shell" : ""} ${audioShellClass} ${message.replyMarkup ? "has-inline-keyboard" : ""} ${cornerAction ? "has-corner-action" : ""} ${locallyConcealed ? "is-local-block-concealed" : ""}`}
        style={visualShellStyle}
        onDragStart={event => {
          if (!messageCanBeSaved(message) || locallyConcealed || selectionMode) { event.preventDefault(); return; }
          const target = event.target instanceof Element ? event.target : null;
          const scope = event.currentTarget.closest<HTMLElement>("[data-composer-scope]")?.dataset.composerScope;
          if (scope && target?.closest(".photo-preview, .file-primary-action, .audio-message")) {
            startAttachmentDrag(event.dataTransfer, scope, signal => readMessageAttachment(message, signal));
          }
        }}
        tabIndex={!locallyConcealed && (!selectionMode || albumItem) && !isService ? 0 : undefined}
        aria-describedby={sideTime && !isService ? timeDescriptionId : undefined}
        onPointerDown={(event) => {
          contextReplyQuoteRef.current = event.button === 2
            ? selectedReplyQuoteFor(event.currentTarget)
            : undefined;
        }}
        onClick={handleDeveloperCopyClick}
        onContextMenu={(event) => {
          if (developerMode && event.ctrlKey && event.button === 2) return;
          event.preventDefault();
          if (isService && !developerMode) return;
          if (selectionMode) void onToggleSelection(message);
          else {
            const replyQuote = contextReplyQuoteRef.current ?? selectedReplyQuoteFor(event.currentTarget);
            contextReplyQuoteRef.current = undefined;
            void onOpenActions(message, event.clientX, event.clientY, event.currentTarget, replyQuote);
          }
        }}
        onKeyDown={(event) => {
          if (selectionMode && albumItem && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            event.stopPropagation();
            if (!selectionDisabled) void onToggleSelection(message);
            return;
          }
          if (selectionMode || isService) return;
          if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
          event.preventDefault();
          const bounds = event.currentTarget.getBoundingClientRect();
          const left = message.outgoing ? bounds.left - 160 : bounds.right + 4;
          void onOpenActions(message, left, bounds.top, event.currentTarget, undefined, true);
        }}
      >
        <div className={`message-bubble ${isService ? "conversation-notice" : ""} ${isVisual ? "is-photo" : ""} ${channelPost ? "is-channel-post-bubble" : ""} ${replyPreview ? "has-reply" : ""} ${content.kind === "media" ? `media-bubble-${content.mediaType}` : ""} ${hasCaption ? "has-caption" : ""} ${content.kind === "text" || content.kind === "rich" ? "is-textual" : ""} ${showReactionFooter ? "has-reactions" : ""}`}>
          {!albumItem && !isService && forwardLabel && (
            onOpenForwardSource ? (
              <button
                className="message-forward-label"
                type="button"
                aria-label={translate("打开{{value0}}", { value0: forwardLabel })}
                onClick={onOpenForwardSource}
              >
                <Forward size={12} strokeWidth={2} />
                {forwardLabel}
              </button>
            ) : (
              <span className="message-forward-label">
                <Forward size={12} strokeWidth={2} />
                {forwardLabel}
              </span>
            )
          )}
          {!isService && showSender && (
            <div className="message-sender-row">
              {senderProfileAvailable ? (
                <button
                  className={`message-sender ${senderLayoutName ? "has-layout-name" : ""} ${senderIsAdministrator ? "is-administrator" : ""}`.trim()}
                  type="button"
                  onClick={() => onOpenSenderProfile(message.senderId)}
                >
                  {senderLayoutName && <span className="message-sender-size" aria-hidden="true">{senderLayoutName}</span>}
                  <span>{senderName}</span>
                </button>
              ) : <span className={`message-sender ${senderLayoutName ? "has-layout-name" : ""} ${senderIsAdministrator ? "is-administrator" : ""}`.trim()}>
                {senderLayoutName && <span className="message-sender-size" aria-hidden="true">{senderLayoutName}</span>}
                <span>{senderName}</span>
              </span>}
              {senderLabel && (
                <small className={`message-sender-label ${senderLabelConcealed ? "is-concealed" : ""} ${senderIsAdministrator ? "is-administrator" : ""}`.trim()}
                  aria-hidden={senderLabelConcealed || undefined}>
                  {senderLabel}
                </small>
              )}
            </div>
          )}
          {!albumItem && !isService && replyPreview && (
            <button
              className={`message-reply-preview ${replyPreview.isCurrentUser ? "is-current-user" : ""} ${replyPreview.concealed ? "is-local-block-concealed" : ""}`}
              type="button"
              disabled={!replyPreview.messageId}
              onClick={() => {
                if (replyPreview.chatId && replyPreview.messageId) {
                  onOpenReply(replyPreview.chatId, replyPreview.messageId);
                }
              }}
            >
              <strong className={replyPreview.isAdministrator ? "is-administrator" : undefined}>
                {replyPreview.author}
              </strong>
              <small>{replyPreview.text}</small>
            </button>
          )}
          {content.kind === "text" ? (
            <MessageTextFlow
              largeEmoji={isLargeEmojiText(content.text)}
              forceWrapped={channelPost}
              layoutSource={content}
              layoutVersion={textLayoutVersion}
            >
              <MessageRichText
                chatId={message.chatId}
                text={content.text}
                entities={content.entities}
                highlightQuery={searchQuery}
                onOpenMention={onOpenMention}
                onSearchHashtag={onSearchHashtag}
                onCollapseQuote={collapseQuote}
                onExpandQuote={onExpandQuote}
              />
              {message.isPending && (
                content.text ? (
                  <span className="pending-message-caret" aria-label={translate("机器人仍在生成")}><span /></span>
                ) : (
                  <span className="pending-message-thinking" role="status">
                    <LoaderCircle className="spin" size={14} />{translate("正在生成")}</span>
                )
              )}
              {!showReactionFooter && messageMeta}
            </MessageTextFlow>
          ) : content.kind === "rich" ? (
            <MessageTextFlow
              forceWrapped={!sideTime && (channelPost || content.isRtl || !content.isFull)}
              layoutSource={content}
              layoutVersion={textLayoutVersion}
            >
              {richContent}
              {!showReactionFooter && messageMeta}
            </MessageTextFlow>
          ) : content.kind === "service" || content.kind === "unsupported" ? (
            <ServiceMessageContent message={message} people={serviceMembers ?? servicePersonIds(content).map(id => ({
              id, name: blockedReactionSenderIds?.has(id) ? translate("Telegram 用户")
                : users.get(id)?.displayName ?? (id.startsWith("chat:") ? senderChats.get(id.slice(5))?.title : undefined) ?? translate("Telegram 用户"),
              profileAvailable: !blockedReactionSenderIds?.has(id) && (users.has(id) || (id.startsWith("chat:") && senderChats.has(id.slice(5)))),
            }))} targetSummary={serviceTargetSummary}
              searchQuery={searchQuery} onOpenPerson={onOpenSenderProfile} onOpenMessage={onOpenReply} />
          ) : isVisual && content.kind === "media" ? (
            <div className={`photo-message media-${content.mediaType}`} data-media-type={content.mediaType}>
              {content.showCaptionAboveMedia && visualCaption}
              <div
                className={`photo-preview ${mediaLayout?.aspectRatio ? "has-media-ratio" : ""} ${content.mediaType === "photo" && usablePreviewSource && !usableFullMediaSource ? "is-preview-only" : ""}`}
                draggable
                style={mediaLayout?.aspectRatio
                  ? { aspectRatio: mediaLayout.aspectRatio }
                  : undefined}
              >
                {isSticker && (!activeMediaSource || readyStickerSource !== activeMediaSource) && (
                  <StickerPlaceholder fileId={content.fileId} width={content.width} height={content.height} />
                )}
                <MediaSpoiler
                  active={content.hasSpoiler === true}
                  resetKey={`${message.chatId}:${message.id}`}
                  concealedOverlay={renderMediaTransferProgress()}
                >
                {["video", "videoNote"].includes(content.mediaType) ? (
                  <VideoPreview
                    source={usableFullMediaSource}
                    poster={usablePreviewSource ?? embeddedPreviewSource}
                    onPosterReady={() => markMediaSourceReady(usablePreviewSource)}
                    onPosterError={localPreviewSource && usablePreviewSource === localPreviewSource
                      ? () => markMediaSourceFailed(localPreviewSource) : undefined}
                    playbackId={`${message.chatId}:${message.id}`}
                    label={content.fileName}
                    fileId={content.fileId}
                    size={content.size}
                    mimeType={content.mimeType}
                    duration={content.duration}
                    onOpen={onOpenMedia ? windowed => onOpenMedia(message.id, message.chatId, windowed) : undefined}
                    onRecoverFile={onRecoverFile}
                    mediaWidth={content.width}
                    mediaHeight={content.height}
                    round={content.mediaType === "videoNote"}
                    canDownload={canDownload && downloadFileId !== undefined}
                    onDownload={canDownload && downloadFileId !== undefined
                      ? () => onDownload(downloadFileId, content.fileName)
                      : undefined}
                    onRequestStream={onStream}
                    onSuspendStream={onSuspendStream}
                  />
                ) : usableFullMediaSource && isVideoSticker ? (
                  <AutoplayVideo
                    webmSticker
                    src={usableFullMediaSource}
                    poster={usablePreviewSource}
                    autoplay={autoplayAnimations}
                    loop
                    muted
                    playsInline
                    aria-label={content.caption || content.fileName}
                    onReady={() => setReadyStickerSource(usableFullMediaSource)}
                    onLoadedMetadata={(event) => rememberMediaSize(
                      usableFullMediaSource,
                      event.currentTarget.videoWidth,
                      event.currentTarget.videoHeight,
                    )}
                    onError={() => markMediaSourceFailed(usableFullMediaSource)}
                  />
                ) : usableFullMediaSource && isTgsSticker ? (
                  <TgsSticker
                    src={usableFullMediaSource}
                    label={content.caption || content.fileName}
                    onReady={() => setReadyStickerSource(usableFullMediaSource)}
                    autoplay={autoplayAnimations}
                    onError={() => markMediaSourceFailed(usableFullMediaSource)}
                  />
                ) : usableFullMediaSource && content.mediaType === "animation" && /^video\//i.test(content.mimeType ?? "") ? (
                  <AutoplayVideo
                    src={usableFullMediaSource}
                    poster={usablePreviewSource}
                    autoplay={autoplayAnimations}
                    loop
                    muted
                    playsInline
                    onLoadedMetadata={(event) => rememberMediaSize(
                      usableFullMediaSource,
                      event.currentTarget.videoWidth,
                      event.currentTarget.videoHeight,
                    )}
                    onError={() => markMediaSourceFailed(usableFullMediaSource)}
                  />
                ) : imageMediaSource && content.mediaType === "animation" ? (
                  <StableImage
                    retainWhileLoading
                    src={imageMediaSource}
                    alt={content.caption || content.fileName}
                    loading="lazy"
                    decoding="async"
                    onReady={() => markMediaSourceReady(imageMediaSource)}
                    onLoad={(event) => rememberMediaSize(
                      imageMediaSource,
                      event.currentTarget.naturalWidth,
                      event.currentTarget.naturalHeight,
                    )}
                    onError={() => markMediaSourceFailed(imageMediaSource)}
                  />
                ) : imageMediaSource && content.mediaType === "photo" && onOpenMedia ? (
                  <button
                    className="photo-open"
                    type="button"
                    aria-label={translate("查看图片 {{value0}}", { value0: content.fileName })}
                    onClick={() => onOpenMedia(message.id, message.chatId)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      onOpenMedia(message.id, message.chatId);
                    }}
                  >
                    <ConversationPhoto
                      source={imageMediaSource}
                      fallback={usablePreviewSource}
                      cover={albumItem}
                      alt={content.caption || content.fileName}
                      onReady={() => markMediaSourceReady(imageMediaSource)}
                      onDimensions={(width, height) => rememberMediaSize(
                        imageMediaSource,
                        width,
                        height,
                      )}
                      onError={() => markMediaSourceFailed(imageMediaSource)}
                    />
                  </button>
                ) : imageMediaSource && content.mediaType === "photo" ? (
                  <ConversationPhoto source={imageMediaSource} fallback={usablePreviewSource}
                    cover={albumItem} alt={content.caption || content.fileName}
                    onReady={() => markMediaSourceReady(imageMediaSource)}
                    onDimensions={(width, height) => rememberMediaSize(imageMediaSource, width, height)}
                    onError={() => markMediaSourceFailed(imageMediaSource)} />
                ) : imageMediaSource ? (
                  <StableImage
                    retainWhileLoading
                    retainOnRemount={isSticker}
                    src={imageMediaSource}
                    alt={content.caption || content.fileName}
                    loading="lazy"
                    decoding="async"
                    onReady={() => {
                      markMediaSourceReady(imageMediaSource);
                      if (isSticker) setReadyStickerSource(imageMediaSource);
                    }}
                    onLoad={(event) => rememberMediaSize(
                      imageMediaSource,
                      event.currentTarget.naturalWidth,
                      event.currentTarget.naturalHeight,
                    )}
                    onError={() => markMediaSourceFailed(imageMediaSource)}
                  />
                ) : content.mediaType === "photo" && onOpenMedia ? (
                  <button
                    className="photo-open"
                    type="button"
                    aria-label={translate("查看图片 {{value0}}", { value0: content.fileName })}
                    onClick={() => onOpenMedia(message.id, message.chatId)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      onOpenMedia(message.id, message.chatId);
                    }}
                  >
                    <span className="photo-placeholder" aria-label={translate("媒体正在加载")}>
                      <ImageIcon size={28} strokeWidth={1.6} />
                    </span>
                  </button>
                ) : isSticker ? null : (
                  <span className="photo-placeholder" aria-label={translate("媒体正在加载")}>
                    <ImageIcon size={28} strokeWidth={1.6} />
                  </span>
                )}
                {canDownload && !["video", "videoNote"].includes(content.mediaType) && (
                  <button
                    className="media-download"
                    type="button"
                    aria-label={translate("下载 {{value0}}", { value0: downloadFileName })}
                    title={translate("下载媒体")}
                    onClick={() => void onDownload(downloadFileId!, downloadFileName)}
                  >
                    <Download size={19} />
                  </button>
                )}
                {renderMediaTransferProgress()}
                </MediaSpoiler>
                {isSticker && content.stickerSetId && onOpenStickerSet && !selectionMode && (
                  <button
                    className="sticker-set-open"
                    type="button"
                    aria-label={translate("查看贴纸包")}
                    title={translate("查看贴纸包")}
                    onClick={() => onOpenStickerSet(content.stickerSetId!, {
                      fileId: content.fileId,
                      remoteId: content.remoteId,
                      remoteUniqueId: content.remoteUniqueId,
                    })}
                  />
                )}
              </div>
              {!content.showCaptionAboveMedia && visualCaption}
            </div>
          ) : content.kind === "poll" ? (
            <PollMessage
              poll={content}
              messageId={message.id}
              chatId={message.chatId}
              highlightQuery={searchQuery}
              onAnswer={onPollAnswer}
              onSearchHashtag={onSearchHashtag}
            />
          ) : content.kind === "media" && ["audio", "voice"].includes(content.mediaType) ? (
            <div className={`attachment-message ${content.mediaType === "voice" ? "voice-attachment-message" : "audio-attachment-message"}`}>
              <div className="audio-message" draggable>
                <AudioPlayer
                  source={fullMediaSource}
                  playbackId={`${message.chatId}:${message.id}`}
                  label={content.fileName}
                  title={content.title}
                  displayLabel={highlightedText(content.title || content.fileName, searchQuery)}
                  subtitle={content.performer || (content.mediaType === "voice" ? content.sizeLabel : undefined)}
                  mediaType={content.mediaType === "voice" ? "voice" : "audio"}
                  waveform={content.waveform}
                  voiceMessageMeta={inlineVoiceMeta ? messageMeta : undefined}
                  fileId={content.fileId}
                  size={content.size}
                  mimeType={content.mimeType}
                  durationHint={content.duration}
                  previousPlaybackId={previousAudioPlaybackId}
                  nextPlaybackId={nextAudioPlaybackId}
                  downloadProgress={content.progress}
                  onRequestStream={onStream}
                  onRecoverFile={content.fileId !== undefined
                    ? () => onRecoverFile(content.fileId!, 32)
                    : undefined}
                  onSuspendStream={onSuspendStream}
                  onDownload={canDownload && downloadFileId !== undefined
                    ? () => void onDownload(downloadFileId, downloadFileName)
                    : undefined}
                  onCancelDownload={canCancelDownload && downloadFileId !== undefined
                    ? () => void onCancelDownload(downloadFileId)
                    : undefined}
                />
              </div>
              {content.caption && (
                <MessageRichText
                  chatId={message.chatId}
                  className="attachment-caption"
                  text={content.caption}
                  entities={content.captionEntities}
                  highlightQuery={searchQuery}
                  onOpenMention={onOpenMention}
                  onSearchHashtag={onSearchHashtag}
                  onCollapseQuote={collapseQuote}
                  onExpandQuote={onExpandQuote}
                />
              )}
            </div>
          ) : (
            <div className="attachment-message">
              <div className="file-message">
                <button
                  className="file-primary-action"
                  draggable
                  type="button"
                  disabled={!canOpenFile && !canDownload}
                  aria-label={canOpenFile
                    ? executableFile ? translate("打开下载目录 {{value0}}", { value0: content.fileName }) : translate("打开 {{value0}}", { value0: content.fileName })
                    : canDownload ? translate("下载 {{value0}}", { value0: content.fileName }) : content.fileName}
                  title={canOpenFile
                    ? executableFile ? translate("可执行文件已下载，打开下载目录") : translate("打开文件")
                    : canDownload ? translate("下载文件") : undefined}
                  onClick={openOrDownloadFile}
                >
                  <span className={`file-status-icon ${content.isDownloading ? "is-downloading" : content.isDownloaded ? "is-downloaded" : "is-pending"}`}>
                    {content.isDownloading
                      ? <MediaProgressRing progress={transferProgress} size={44} />
                      : content.isDownloaded
                        ? <FileText size={21} strokeWidth={1.8} />
                        : <Download size={21} strokeWidth={1.9} />}
                  </span>
                  <span className="file-copy">
                    <strong>{highlightedText(content.fileName, searchQuery)}</strong>
                    <small>{content.isUploading ? translate("上传中 {{value0}}", { value0: fileProgress ?? "" }) : content.isDownloading ? translate("下载中 {{value0}}", { value0: fileProgress ?? "" }) : message.delivery === "failed" ? translate("发送失败") : content.isDownloaded ? translate("已缓存 · {{value0}}", { value0: fileSizeLabel ?? translate("文件") }) : fileSizeLabel ?? translate("待下载")}</small>
                  </span>
                </button>
                <span className="file-actions">
                  {canOpenFile && !executableFile && <button type="button" aria-label={translate("打开 {{value0}}", { value0: content.fileName })} title={translate("打开文件")} onClick={() => void onOpenFile(localFilePath!, downloadFileId)}><ExternalLink size={15} /></button>}
                  {canOpenFile && <button type="button" aria-label={translate("另存为 {{value0}}", { value0: content.fileName })} title={translate("另存为")} onClick={() => void onSaveFileAs(localFilePath!, content.fileName)}><Save size={15} /></button>}
                  {canOpenFile && <button type="button" aria-label={translate("打开下载目录")} title={translate("打开下载目录")} onClick={() => void onOpenDownloadDirectory()}><FolderOpen size={15} /></button>}
                  {(canCancelUpload || canCancelDownload) && (
                    <button
                      type="button"
                      aria-label={canCancelUpload ? translate("取消上传 {{value0}}", { value0: content.fileName }) : translate("取消下载 {{value0}}", { value0: content.fileName })}
                      title={canCancelUpload ? translate("取消上传") : translate("取消下载")}
                      onClick={() => canCancelUpload ? void onCancelUpload(message.id, message.chatId) : void onCancelDownload(downloadFileId!)}
                    >
                      <X size={16} strokeWidth={2.2} />
                    </button>
                  )}
                </span>
              </div>
              {content.caption && (
                <MessageRichText
                  chatId={message.chatId}
                  className="attachment-caption"
                  text={content.caption}
                  entities={content.captionEntities}
                  highlightQuery={searchQuery}
                  onOpenMention={onOpenMention}
                  onSearchHashtag={onSearchHashtag}
                  onCollapseQuote={collapseQuote}
                  onExpandQuote={onExpandQuote}
                />
              )}
            </div>
          )}
          {content.kind !== "text" && content.kind !== "rich" && !(isVisual && hasCaption) && !showReactionFooter && !inlineVoiceMeta && messageMeta}
          {showReactionFooter && (
            <div className="message-reaction-footer">
              <MessageReactions
                messageId={message.id}
                chatId={message.chatId}
                reactions={reactions}
                canGetAddedReactions={message.interaction?.canGetAddedReactions}
                users={users}
                chats={senderChats}
                onReaction={onReaction}
                onLoadSenders={onLoadReactionSenders}
                onOpenSenderProfile={onOpenSenderProfile}
                hiddenSenderIds={blockedReactionSenderIds}
              />
              {messageMeta}
            </div>
          )}
          {channelDiscussionAction}
          {locallyConcealed && onRevealLocallyBlocked ? (
            <button
              className="local-block-message-reveal"
              type="button"
              aria-label={translate("显示一条来自{{value0}}的消息", { value0: senderName })}
              title={translate("临时显示这条消息")}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onRevealLocallyBlocked();
              }}
            />
          ) : null}
        </div>
        {!albumItem && !selectionMode && message.replyMarkup && (
          <InlineKeyboard
            messageId={message.id}
            chatId={message.chatId}
            markup={message.replyMarkup}
            onCallback={onBotCallback}
            onOpenUser={onOpenSenderProfile}
          />
        )}
        {cornerAction}
      </div>
      {sideTime && !isService && <MessageSideMetadata id={timeDescriptionId} message={message} onRetry={onRetry} open={sideTime === "open"} />}
    </article>
  );
}

export const MessageBubble = memo(MessageBubbleComponent);

const previewNoop = async (..._args: any[]): Promise<void> => undefined;
const previewFalse = async (..._args: any[]): Promise<boolean> => false;
const previewReactionSenders = async (..._args: any[]): Promise<MessageReactionSenderPage> => ({
  totalCount: 0,
  senders: [],
});
const previewCallback: TelegramState["getCallbackQueryAnswer"] = async () => undefined;
const previewCollapseQuote = (
  _messageId: string,
  collapse: () => void,
) => collapse();
const previewOpen = (..._args: any[]) => undefined;
const EMPTY_PREVIEW_POLICY: AutoDownloadPolicy = {
  images: false,
  videos: false,
  audio: false,
  files: false,
  limitMb: 1,
};

export interface MessageBubblePreviewProps {
  locallyConcealed?: boolean;
  onRevealLocallyBlocked?: () => void;
  previousAudioPlaybackId?: string;
  nextAudioPlaybackId?: string;
  message: Message;
  senderName: string;
  users: ReadonlyMap<string, User>;
  senderChats?: ReadonlyMap<string, SenderChat>;
  senderLabel?: string;
  senderLabelConcealed?: boolean;
  senderLayoutName?: string;
  senderIsAdministrator?: boolean;
  senderProfileAvailable?: boolean;
  channelAuthor?: string;
  channelPost?: boolean;
  showChannelMetadata?: boolean;
  serviceMembers?: MessageBubbleProps["serviceMembers"];
  serviceTargetSummary?: string;
  replyPreview?: ReplyPreview;
  forwardLabel?: string;
  onOpenForwardSource?: () => void;
  selectionMode?: boolean;
  selected?: boolean;
  highlighted?: boolean;
  selectionPending?: boolean;
  joinsSelectionBefore?: boolean;
  selectionLimitReached?: boolean;
  onToggleSelection?: MessageBubbleProps["onToggleSelection"];
  onOpenActions?: MessageBubbleProps["onOpenActions"];
  onLoadRawMessage?: MessageBubbleProps["onLoadRawMessage"];
  onOpenReply?: MessageBubbleProps["onOpenReply"];
  onOpenSenderProfile?: MessageBubbleProps["onOpenSenderProfile"];
  onOpenMention?: MessageBubbleProps["onOpenMention"];
  onSearchHashtag?: MessageBubbleProps["onSearchHashtag"];
  autoplayAnimations?: boolean;
  autoDownloadPolicy?: AutoDownloadPolicy;
  onDownload?: MessageBubbleProps["onDownload"];
  onCancelDownload?: MessageBubbleProps["onCancelDownload"];
  onRecoverFile?: MessageBubbleProps["onRecoverFile"];
  onOpenFile?: MessageBubbleProps["onOpenFile"];
  onSaveFileAs?: MessageBubbleProps["onSaveFileAs"];
  onOpenDownloadDirectory?: MessageBubbleProps["onOpenDownloadDirectory"];
  onStream?: MessageBubbleProps["onStream"];
  onSuspendStream?: MessageBubbleProps["onSuspendStream"];
  onRetry?: MessageBubbleProps["onRetry"];
  onCancelUpload?: MessageBubbleProps["onCancelUpload"];
  onReaction?: MessageBubbleProps["onReaction"];
  onLoadReactionSenders?: MessageBubbleProps["onLoadReactionSenders"];
  onPollAnswer?: MessageBubbleProps["onPollAnswer"];
  onBotCallback?: MessageBubbleProps["onBotCallback"];
  onOpenMedia?: MessageBubbleProps["onOpenMedia"];
  onOpenStickerSet?: MessageBubbleProps["onOpenStickerSet"];
  blockedReactionSenderIds?: ReadonlySet<string>;
}

export function MessageBubblePreview({
  locallyConcealed,
  onRevealLocallyBlocked,
  previousAudioPlaybackId,
  nextAudioPlaybackId,
  message,
  senderName,
  users,
  senderChats = new Map(),
  senderLabel,
  senderLabelConcealed,
  senderLayoutName,
  senderIsAdministrator = false,
  senderProfileAvailable = false,
  channelAuthor,
  channelPost = false,
  showChannelMetadata = false,
  serviceMembers,
  serviceTargetSummary,
  replyPreview,
  forwardLabel,
  onOpenForwardSource,
  selectionMode = false,
  selected = false,
  highlighted = false,
  selectionPending = false,
  joinsSelectionBefore = false,
  selectionLimitReached = false,
  onToggleSelection = previewNoop,
  onOpenActions = previewNoop,
  onLoadRawMessage = async (..._args: any[]) => undefined,
  onOpenReply = previewOpen,
  onOpenSenderProfile = previewOpen,
  onOpenMention = previewOpen,
  onSearchHashtag = previewOpen,
  autoplayAnimations = false,
  autoDownloadPolicy = EMPTY_PREVIEW_POLICY,
  onDownload = previewNoop,
  onCancelDownload = previewNoop,
  onRecoverFile = previewFalse,
  onOpenFile = previewFalse,
  onSaveFileAs = previewNoop,
  onOpenDownloadDirectory = previewNoop,
  onStream = async (..._args: any[]) => undefined,
  onSuspendStream = previewNoop,
  onRetry = previewNoop,
  onCancelUpload = previewNoop,
  onReaction = previewNoop,
  onLoadReactionSenders = previewReactionSenders,
  onPollAnswer = previewFalse,
  onBotCallback = previewCallback,
  onOpenMedia,
  onOpenStickerSet,
  blockedReactionSenderIds,
}: MessageBubblePreviewProps) {
  return (
    <MessageBubbleComponent
      locallyConcealed={locallyConcealed}
      onRevealLocallyBlocked={onRevealLocallyBlocked}
      previousAudioPlaybackId={previousAudioPlaybackId}
      nextAudioPlaybackId={nextAudioPlaybackId}
      message={message}
      senderName={senderName}
      senderLabel={senderLabel}
      senderLabelConcealed={senderLabelConcealed}
      senderLayoutName={senderLayoutName}
      senderIsAdministrator={senderIsAdministrator}
      senderProfileAvailable={senderProfileAvailable}
      channelAuthor={channelAuthor}
      channelPost={channelPost}
      showChannelMetadata={showChannelMetadata}
      serviceMembers={serviceMembers}
      serviceTargetSummary={serviceTargetSummary}
      groupPosition="single"
      replyPreview={replyPreview}
      forwardLabel={forwardLabel}
      onOpenForwardSource={onOpenForwardSource}
      selectionMode={selectionMode}
      selected={selected}
      highlighted={highlighted}
      selectionPending={selectionPending}
      joinsSelectionBefore={joinsSelectionBefore}
      selectionLimitReached={selectionLimitReached}
      onToggleSelection={onToggleSelection}
      onOpenActions={onOpenActions}
      onLoadRawMessage={onLoadRawMessage}
      onDownload={onDownload}
      onCancelDownload={onCancelDownload}
      onRecoverFile={onRecoverFile}
      onOpenFile={onOpenFile}
      onSaveFileAs={onSaveFileAs}
      onOpenDownloadDirectory={onOpenDownloadDirectory}
      onStream={onStream}
      onSuspendStream={onSuspendStream}
      onRetry={onRetry}
      onCancelUpload={onCancelUpload}
      onReaction={onReaction}
      onLoadReactionSenders={onLoadReactionSenders}
      onPollAnswer={onPollAnswer}
      onBotCallback={onBotCallback}
      onCollapseQuote={previewCollapseQuote}
      onOpenReply={onOpenReply}
      onOpenSenderProfile={onOpenSenderProfile}
      users={users}
      senderChats={senderChats}
      onOpenMention={onOpenMention}
      onSearchHashtag={onSearchHashtag}
      onOpenMedia={onOpenMedia}
      onOpenStickerSet={onOpenStickerSet}
      blockedReactionSenderIds={blockedReactionSenderIds}
      autoplayAnimations={autoplayAnimations}
      autoDownloadPolicy={autoDownloadPolicy}
    />
  );
}
