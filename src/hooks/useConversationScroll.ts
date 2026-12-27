import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type UIEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { flushSync } from "react-dom";
import type { VirtuosoHandle } from "react-virtuoso";
import type { Message } from "../telegram/types";
import type { VirtualMessageBlock } from "../utils/messageVirtualization";
import { useConversationGeometry } from "../components/ConversationSurface";
import { remeasureMessageText } from "../components/MessageTextFlow";
import { usePreferencesStore } from "../store/preferencesStore";
import { motionScrollBehavior } from "../utils/motionPreference";
import { captureMessageRemoval } from "../utils/messageRemovalMotion";
import { observeConversationRowSizes } from "../utils/conversationRowSizes";
import {
  advanceReadingSettlement, captureConversationReadingAnchor, measureConversationReadingAnchor,
  readingLayoutSignature, readingScrollTarget, shiftReadingPoints, type ConversationReadingAnchor,
} from "../utils/conversationReadingAnchor";
import { observeConversationViewportDiagnostics } from "../utils/conversationViewportDiagnostics";
import {
  conversationTraceFor, conversationTraceKind as traceKind, conversationScrollWriter as scrollWriter,
  writeConversationScrollTop, traceConversationIndexScroll,
} from "../utils/conversationTrace";
import {
  conversationJumpMotion,
  conversationJumpAcceleration,
} from "../utils/conversationJumpMotion";
import {
  conversationJumpTiming,
  motionDuration,
  motionLifecycleTiming,
} from "../utils/motionTokens";
import {
  captureConversationJumpSnapshot,
  removeConversationJumpSnapshot,
  type ConversationJumpSnapshot,
} from "../utils/conversationJumpSnapshot";
import {
  appendedMessageCount,
  BOTTOM_PROXIMITY_PX,
  BOTTOM_WHEEL_GUARD_PX,
  conversationEntryLocation,
  conversationFollowIntent,
  entryTailAction,
  type EntryTailState,
  conversationLayouts,
  conversationGeometryKey,
  conversationScrollMemory,
  conversationVirtuosoSnapshots,
  distanceFromBottom,
  isMessageFullyVisible,
  matchesVirtualMessageLayout,
  matchesMeasuredMessages,
  registerConversationScrollStateCapture,
  resolveConversationVirtualIndex,
  commitConversationVirtualIndex,
  scrollMemoryKey,
  visibleAnchor,
  restoreConversationBottom,
  resolveConversationTailMemory,
  conversationEntryTail,
  conversationEntryTailFits,
  resolveConversationReadingAnchor,
  type ConversationLayoutSnapshot,
  type ConversationScrollMemory,
  type InitialLocation,
  type PendingHistoryRestore,
} from "./conversationScrollState";
export {
  captureActiveConversationScrollState,
  hasConversationScrollMemory,
} from "./conversationScrollState";
import {
  logPerformance,
  markConversationSwitch,
  markHistoryInteraction,
} from "../utils/performanceMonitor";
import {
  conversationJumpPlan,
  popAvailableConversationJumpAnchor,
  pushConversationJumpAnchor,
  type ConversationJumpAnchor,
} from "./conversationJumpHistory";
import {
  advanceBottomReconcile,
  latestScrollMode,
  latestScrollProgress,
  restartBottomReconcileAfterWrite,
  startBottomReconcile,
  type BottomReconcileState,
} from "./conversationBottomState";

const historyTriggerDistance = (element: HTMLElement) => Math.max(64, element.clientHeight);
const BOTTOM_RECONCILE_MAX_FRAMES = 8;
const BOTTOM_RECONCILE_STABLE_FRAMES = 2;
const BOTTOM_RECONCILE_MAX_VERIFICATION_PASSES = 2;
const BOTTOM_MOTION_RECONCILE_MAX_FRAMES = 36;
const BOTTOM_MOTION_RECONCILE_STABLE_FRAMES = BOTTOM_MOTION_RECONCILE_MAX_FRAMES + 1;
const ENTRY_STABLE_FRAMES = 2;
const NAVIGATION_RECONCILE_STABLE_FRAMES = 6;
const HISTORY_SNAPSHOT_MAX_MS = 750;
const ENTRY_ANCHOR_LOAD_TIMEOUT_MS = 10_000;

const measureMountedAnchor = (
  element: HTMLElement,
  messageId: string,
  expectedOffset: number,
  reading?: ConversationReadingAnchor,
) => {
  const points = reading ? measureConversationReadingAnchor(element, reading) : undefined;
  const point = points?.[0];
  if (point) {
    return { actualOffset: point.actualOffset, remainingOffset: point.actualOffset - point.expectedOffset, points };
  }
  const row = element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
  if (!row) return;
  const actualOffset = row.getBoundingClientRect().top - element.getBoundingClientRect().top;
  return { actualOffset, remainingOffset: actualOffset - expectedOffset, points };
};
const bottomScrollTop = (element: HTMLElement) =>
  Math.max(0, element.scrollHeight - element.clientHeight);

const entryLayoutPending = (list: HTMLElement) => {
  const pending = list.querySelectorAll("[data-message-layout-pending], .message-rich-text.is-loading");
  const loadingFonts = document.fonts.status === "loading";
  if (!pending.length && !loadingFonts) return false;
  const viewport = list.getBoundingClientRect();
  const visible = (node: Element) => {
    const bounds = node.getBoundingClientRect();
    return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
  };
  for (const node of pending) {
    if (visible(node.closest("[data-message-id]") ?? node)) return true;
  }
  // FontFaceSet.status also includes other panels. Only wait for faces
  // used by visible message content, including lazy math typesetting.
  if (loadingFonts) {
    for (const node of list.querySelectorAll("[data-message-id], .message-rich-text, .katex, .katex span")) {
      if (!visible(node)) continue;
      const style = getComputedStyle(node);
      const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      if (!document.fonts.check(font, node.textContent ?? "")) return true;
    }
  }
  return false;
};

const conversationLeadingSpace = (element: HTMLElement) => {
  const header = element.querySelector(".message-list-start-spacer")?.getBoundingClientRect();
  const content = element.querySelector(".message-list-content")?.getBoundingClientRect();
  const scale = element.getBoundingClientRect().height / element.clientHeight || 1;
  return (Number.parseFloat(element.style.getPropertyValue("--conversation-entry-start-space")) || 0) +
    (header && content ? Math.max(0, (content.top - header.bottom) / scale) : 0);
};

type ScrollControlMode = "following" | "detached" | "restoring" | "navigating";
type UserScrollDirection = "up" | "down";
type BottomPinMode = "settle" | "track" | "motion";
type BottomGeometry = Pick<HTMLElement, "scrollHeight" | "clientHeight">;

export interface ConversationUserScroll {
  element: HTMLDivElement;
  direction: UserScrollDirection;
  atBottom: boolean;
}

interface ScrollControlState {
  identity: string;
  generation: number;
  mode: ScrollControlMode;
}

interface BottomPinRequest {
  identity: string;
  generation: number;
  mountCommitted: boolean;
  mode: BottomPinMode;
  maxFrames: number;
  stableFrameCount: number;
  verificationPassCount: number;
  state: BottomReconcileState;
  onSettled: Set<() => void>;
}

interface HistorySnapshotState {
  key: string;
  snapshot: ConversationJumpSnapshot;
  releaseTimer?: ReturnType<typeof globalThis.setTimeout>;
}

interface JumpToLatestOptions {
  onSettled?: () => void;
  preserveVisualBottom?: boolean;
  publishPositioned?: boolean;
}

interface RevealTargetOptions {
  onSettled?: () => void;
  resolveTargetOffset?: (target: HTMLElement, list: HTMLElement) => number | undefined;
}

export interface LatestConversationScrollRequest {
  chatId: string;
  requestId: number;
  performanceTraceId?: number;
  preserveVisualBottom?: boolean;
}

export interface EntryConversationScrollRequest {
  chatId: string;
  serverMessageId?: string;
  requestId: number;
  performanceTraceId?: number;
}

export interface MessageConversationScrollRequest {
  chatId: string;
  messageId: string;
  requestId: number;
  performanceTraceId?: number;
  behavior?: "auto" | "smooth";
  highlight?: boolean;
  revealLocallyBlocked?: boolean;
  loading?: boolean;
  restoreOffset?: number;
}

export type ConversationScrollRequest =
  | {
      kind: "entry";
      chatId: string;
      serverMessageId?: string;
      requestId: number;
      performanceTraceId?: number;
    }
  | {
      kind: "latest";
      chatId: string;
      requestId: number;
      performanceTraceId?: number;
      preserveVisualBottom?: boolean;
    }
  | (MessageConversationScrollRequest & { kind: "message" });

export type ConversationScrollRequestInput = ConversationScrollRequest extends infer Request
  ? Request extends ConversationScrollRequest
    ? Omit<Request, "requestId">
    : never
  : never;

const EMPTY_PROJECTION = {
  blocks: [] as VirtualMessageBlock[],
  virtualBlockIds: [] as string[],
  messageItemIndexes: new Map<string, number>(),
  durationMs: 0,
};

interface ConversationScrollOptions {
  layoutKey?: string;
  scope: string;
  chatId?: string;
  request?: ConversationScrollRequest;
  visibleMessages: Message[];
  renderedMessageIndexes: ReadonlyMap<string, number>;
  projectMessages: () => typeof EMPTY_PROJECTION;
  search: string;
  historyLoading: boolean;
  hasOlderMessages: boolean;
  hasNewerMessages?: boolean;
  onLoadNewer?: () => Promise<void>;
  messageCount: number;
  onLoadOlder: () => Promise<void>;
  onLatestWindow?: () => boolean;
  onHistoryWindow?: (messageId: string, offset: number) => boolean;
  onLoadEntryAnchor?: (messageId: string, isCurrent: () => boolean) => Promise<boolean>;
  historyWindowIsContext?: boolean;
  cachedMessageIds?: ReadonlySet<string>;
  onUserScroll?: (scroll: ConversationUserScroll) => void;
}

export const useConversationScroll = ({
  layoutKey = "",
  scope,
  chatId,
  request,
  visibleMessages,
  renderedMessageIndexes,
  projectMessages,
  search,
  historyLoading,
  hasOlderMessages,
  hasNewerMessages = false,
  onLoadNewer,
  messageCount,
  onLoadOlder,
  onLatestWindow,
  onHistoryWindow,
  onLoadEntryAnchor,
  historyWindowIsContext = false,
  cachedMessageIds,
  onUserScroll,
}: ConversationScrollOptions) => {
  const reduceMotion = usePreferencesStore((state) => state.effectiveReduceMotion);
  const preferenceGeometryKey = usePreferencesStore(conversationGeometryKey);
  const geometryKey = `${preferenceGeometryKey}:${layoutKey}`;
  const viewportGeometry = useConversationGeometry();
  const measuredGeometryKey = `${viewportGeometry.key || preferenceGeometryKey}:${layoutKey}`;
  const measuredGeometryKeyRef = useRef(measuredGeometryKey);
  measuredGeometryKeyRef.current = measuredGeometryKey;
  const messageListRef = useRef<HTMLDivElement>(null);
  const virtuosoKeyRef = useRef("");
  const [messageListElement, setMessageListElement] = useState<HTMLDivElement | null>(null);
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const visibleMessagesRef = useRef(visibleMessages);
  const firstVisibleMessageIdRef = useRef(visibleMessages[0]?.id);
  const lastVisibleMessageIdRef = useRef(visibleMessages.at(-1)?.id);
  visibleMessagesRef.current = visibleMessages;
  firstVisibleMessageIdRef.current = visibleMessages[0]?.id;
  lastVisibleMessageIdRef.current = visibleMessages.at(-1)?.id;
  const committedVirtualKeyRef = useRef("");

  const previousLayoutRef = useRef<ConversationLayoutSnapshot | undefined>(undefined);
  const pendingHistoryRestoreRef = useRef<PendingHistoryRestore | undefined>(undefined);
  const historyLoadKeyRef = useRef<string | undefined>(undefined);
  // Input may cancel an anchor without cancelling its network request. Keep
  // the request's input checkpoint until its data commits, so a single gesture
  // followed by a pause is not mistaken for continuous scrolling.
  const historyPaginationRef = useRef<{
    key: string; firstMessageId?: string; inputSequence: number;
  } | undefined>(undefined);
  const historyLoadFrameRef = useRef<number | undefined>(undefined);
  const historyRestoreFrameRef = useRef<number | undefined>(undefined);
  const indexRestoreRequestRef = useRef<{
    element: HTMLElement; key?: string; generation: number; messageId: string; offset: number;
  } | undefined>(undefined);
  const bottomFrameRef = useRef<number | undefined>(undefined);
  const bottomPinRequestRef = useRef<BottomPinRequest | undefined>(undefined);
  const anchorFrameRef = useRef<number | undefined>(undefined);
  const contentAnchorFrameRef = useRef<number | undefined>(undefined);
  const readingMemoryRef = useRef<{
    key: string; generation: number; scrollTop: number; reading: ConversationReadingAnchor;
  } | undefined>(undefined);
  const contentAnchorOwnerRef = useRef<{
    key: string; generation: number; messageId: string; offset: number;
    reading?: ConversationReadingAnchor;
    preserveUserMotion: boolean;
  } | undefined>(undefined);
  const positioningAnchorFrameRef = useRef<number | undefined>(undefined);
  const positioningFrameRef = useRef<number | undefined>(undefined);
  const positioningIdentityRef = useRef<string | undefined>(undefined);
  const smoothScrollFrameRef = useRef<number | undefined>(undefined);
  const smoothScrollUntilRef = useRef(0);
  const anchorCorrectionUntilRef = useRef(0);
  const userIntentUntilRef = useRef(0);
  const userInputSequenceRef = useRef(0);
  const entryReadingTargetRef = useRef<string | undefined>(undefined);
  const checkLiveEndRef = useRef<(() => void) | undefined>(undefined);
  const trustedUserIntentUntilRef = useRef(0);
  const userScrollDirectionRef = useRef<UserScrollDirection | undefined>(undefined);
  const userScrollTopRef = useRef<number | undefined>(undefined);
  const userScrollMemoryFrameRef = useRef<number | undefined>(undefined);
  const userScrollMemoryStableRef = useRef<{ top: number; frames: number } | undefined>(undefined);
  const removalRef = useRef<{ removedIds: ReadonlySet<string>; refresh: () => void; cancel: () => void } | undefined>(undefined);
  const pointerActiveRef = useRef(false);
  const interactivePointerRef = useRef(false);
  const pointerScrolledRef = useRef(false);
  const resumeBottomPinOnReleaseRef = useRef(false);
  const trustedPointerActiveRef = useRef(false);
  // Chromium keeps middle-button autoscroll active after pointerup.
  const middleAutoScrollRef = useRef(false);
  const trustedMiddleAutoScrollRef = useRef(false);
  const middleFocusRestoreRef = useRef<HTMLElement | null>(null);
  const middleFocusRestoreFrameRef = useRef<number | undefined>(undefined);
  const olderLoadArmedRef = useRef(false);
  const handledEntryRequestRef = useRef(0);
  const handledLatestRequestRef = useRef(0);
  const handledMessageRequestRef = useRef(0);
  const highlightTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | undefined>(undefined);
  const revealTargetTokenRef = useRef<symbol | undefined>(undefined);
  const jumpSnapshotRef = useRef<{
    token: symbol;
    snapshot: ConversationJumpSnapshot;
  } | undefined>(undefined);
  const historySnapshotRef = useRef<HistorySnapshotState | undefined>(undefined);
  const navigationRequestIdentityRef = useRef("");
  const initialLocationRef = useRef<InitialLocation | undefined>(undefined);
  const entryMemoryRef = useRef<{
    identity: string;
    key?: string;
    memory?: ConversationScrollMemory;
    firstEntry: boolean;
    unreadTarget?: string;
    bottom: boolean;
    fitBoundary?: string;
    tailState?: EntryTailState;
  } | undefined>(undefined);
  const appliedEntryMemoryRef = useRef<string | undefined>(undefined);
  const [unavailableEntryAnchor, setUnavailableEntryAnchor] = useState<string>();
  const initialAlignmentRef = useRef<{ key: string; ready: boolean; bottom: boolean } | undefined>(undefined);
  const positionedIdentityRef = useRef<string | undefined>(undefined);
  const scrollControlRef = useRef<ScrollControlState>({
    identity: "",
    generation: 0,
    mode: "restoring",
  });
  const jumpHistoryRef = useRef(new Map<string, ConversationJumpAnchor[]>());
  const preparedJumpRef = useRef<{ key: string; messageId: string } | undefined>(undefined);

  const [positionedIdentity, setPositionedIdentity] = useState<string>();
  const [hasRenderedRows, setHasRenderedRows] = useState(false);
  const [followingState, setFollowingState] = useState<{
    key: string;
    followLatest: boolean;
  }>();
  const [newMessageNotice, setNewMessageNotice] = useState<{
    key: string;
    count: number;
  }>();
  const [highlightedMessage, setHighlightedMessage] = useState<{
    key: string;
    messageId: string;
  }>();
  const [jumpHistoryState, setJumpHistoryState] = useState<{
    key: string;
    count: number;
  }>();

  const currentScrollKey = scrollMemoryKey(scope, chatId);
  const firstVisibleMessageId = visibleMessages[0]?.id;
  const lastVisibleMessageId = visibleMessages.at(-1)?.id;
  const matchingRequest = request?.chatId === chatId ? request : undefined;
  const matchingEntryRequest = matchingRequest?.kind === "entry" ? matchingRequest : undefined;
  const matchingLatestRequest = matchingRequest?.kind === "latest" ? matchingRequest : undefined;
  const matchingMessageRequest = matchingRequest?.kind === "message" ? matchingRequest : undefined;
  const navigationRequestIdentity = [
    matchingEntryRequest?.requestId ?? 0,
    matchingLatestRequest?.requestId ?? 0,
    matchingMessageRequest?.requestId ?? 0,
  ].join(":");
  if (matchingEntryRequest || matchingLatestRequest || matchingMessageRequest) {
    navigationRequestIdentityRef.current = navigationRequestIdentity;
  }
  const pendingEntryRequest = matchingEntryRequest &&
    matchingEntryRequest.requestId > handledEntryRequestRef.current
    ? matchingEntryRequest
    : undefined;
  const pendingLatestRequest = matchingLatestRequest &&
    matchingLatestRequest.requestId > handledLatestRequestRef.current
    ? matchingLatestRequest
    : undefined;
  const pendingMessageRequest = matchingMessageRequest &&
    matchingMessageRequest.requestId > handledMessageRequestRef.current
    ? matchingMessageRequest
    : undefined;
  const searchActive = Boolean(search);
  const entryMemoryIdentity = `${currentScrollKey}:${navigationRequestIdentity}:${searchActive}`;
  if (entryMemoryRef.current?.identity !== entryMemoryIdentity) {
    const memory = !searchActive && !matchingLatestRequest && !matchingMessageRequest &&
      !matchingEntryRequest?.serverMessageId && currentScrollKey
      ? resolveConversationTailMemory(conversationScrollMemory.get(currentScrollKey), visibleMessages) : undefined;
    // Freeze the departure checkpoint before live layout effects update memory.
    // Later arrivals in an already open conversation still follow user intent.
    entryMemoryRef.current = {
      identity: entryMemoryIdentity, key: currentScrollKey, memory,
      firstEntry: Boolean(matchingEntryRequest && currentScrollKey && !conversationScrollMemory.has(currentScrollKey)),
      unreadTarget: matchingEntryRequest?.serverMessageId ??
        (memory?.clampedUnread ? memory.anchorMessageId : undefined),
      bottom: restoreConversationBottom(memory, visibleMessages),
      fitBoundary: historyWindowIsContext ? undefined : conversationEntryTail(memory, visibleMessages)?.[0].id,
    };
  }
  const entryMemory = entryMemoryRef.current;
  const entryAnchor = entryMemory.bottom ? undefined : resolveConversationReadingAnchor(
    entryMemory.memory, visibleMessages, unavailableEntryAnchor === entryMemoryIdentity,
  );
  const requestedTargetId = pendingMessageRequest?.messageId ?? pendingEntryRequest?.serverMessageId;
  const targetReady = requestedTargetId ? renderedMessageIndexes.has(requestedTargetId)
    : Boolean(entryAnchor && renderedMessageIndexes.has(entryAnchor.messageId));
  const requestIdentityTargetId = matchingMessageRequest?.messageId ??
    matchingEntryRequest?.serverMessageId ?? (entryMemory.bottom ? undefined : entryMemory.memory?.anchorMessageId);

  const cancelRemovalMotion = useCallback(() => {
    if (removalRef.current) conversationTraceFor(messageListRef.current)?.record(traceKind.removalEnd);
    removalRef.current?.cancel();
    removalRef.current = undefined;
  }, []);
  useLayoutEffect(() => cancelRemovalMotion, [cancelRemovalMotion, currentScrollKey, reduceMotion, geometryKey]);
  useEffect(() => {
    const stopWhenHidden = () => { if (document.hidden) cancelRemovalMotion(); };
    document.addEventListener("visibilitychange", stopWhenHidden);
    return () => document.removeEventListener("visibilitychange", stopWhenHidden);
  }, [cancelRemovalMotion]);

  useEffect(() => {
    jumpHistoryRef.current.clear();
    preparedJumpRef.current = undefined;
    userIntentUntilRef.current = 0;
    userScrollDirectionRef.current = undefined;
    userScrollTopRef.current = undefined;
    pointerActiveRef.current = false;
    interactivePointerRef.current = false;
    pointerScrolledRef.current = false;
    resumeBottomPinOnReleaseRef.current = false;
    trustedPointerActiveRef.current = false;
    middleAutoScrollRef.current = false;
    trustedMiddleAutoScrollRef.current = false;
    middleFocusRestoreRef.current = null;
    if (middleFocusRestoreFrameRef.current !== undefined) {
      cancelAnimationFrame(middleFocusRestoreFrameRef.current);
      middleFocusRestoreFrameRef.current = undefined;
    }
    anchorCorrectionUntilRef.current = 0;
    olderLoadArmedRef.current = false;
    setJumpHistoryState(currentScrollKey ? { key: currentScrollKey, count: 0 } : undefined);
  }, [currentScrollKey]);
  // A pending server cursor is already a stable entry intent. Including the
  // transient empty/ready data phase here would restart the positioning
  // generation while the cursor is being hydrated and expose an intermediate
  // viewport before the final target is available.
  const locationKey = [
    currentScrollKey ?? scope,
    matchingEntryRequest?.requestId ?? 0,
    matchingLatestRequest?.requestId ?? 0,
    matchingMessageRequest?.requestId ?? 0,
    searchActive ? "search" : "conversation",
  ].join(":");
  // A saved cursor can be thousands of messages outside the cached page.
  // Keep the scroller alive but skip grouping, mounting and measuring that
  // page. Once positioned, deleting the original target must not blank it.
  const targetIdentity = `${locationKey}:pending-target`;
  const waitingForEntryTarget = Boolean((pendingEntryRequest?.serverMessageId || entryAnchor) &&
    !targetReady && (initialLocationRef.current?.identity !== targetIdentity ||
      initialLocationRef.current.mode === "pending"));
  const messageProjection = useMemo(() => waitingForEntryTarget ? EMPTY_PROJECTION : projectMessages(),
    [projectMessages, waitingForEntryTarget]);
  const { messageItemIndexes, virtualBlockIds } = messageProjection;
  const virtualItemCount = virtualBlockIds.length;
  const messageItemIndexesRef = useRef(messageItemIndexes);
  const virtualItemCountRef = useRef(virtualItemCount);
  messageItemIndexesRef.current = messageItemIndexes;
  virtualItemCountRef.current = virtualItemCount;
  const diagnosticModelRef = useRef({ messages: visibleMessages, indexes: messageItemIndexes, firstItemIndex: 0 });
  const initialLocationIdentity = requestIdentityTargetId ? targetIdentity :
    `${locationKey}:${virtualItemCount > 0 ? "ready" : "empty"}`;
  const virtuosoKey = `${currentScrollKey ?? scope}:${searchActive ? "search" : "conversation"}`;
  virtuosoKeyRef.current = virtuosoKey;
  const resolvedVirtuosoFirstItemIndex = resolveConversationVirtualIndex(
    virtuosoKey,
    virtualBlockIds,
    { commit: false },
  );
  const prepending = committedVirtualKeyRef.current === virtuosoKey &&
    resolvedVirtuosoFirstItemIndex < diagnosticModelRef.current.firstItemIndex;
  const pagination = historyPaginationRef.current;
  const readingPrepend = prepending && scrollControlRef.current.mode === "detached" && !revealTargetTokenRef.current;
  const liveReadingInput = scrollControlRef.current.mode === "detached" && !revealTargetTokenRef.current &&
    (pointerActiveRef.current || middleAutoScrollRef.current ||
      ((performance.now() <= userIntentUntilRef.current || (userScrollMemoryStableRef.current?.frames ?? 2) < 2) &&
        (!pagination || pagination.key !== currentScrollKey ||
          pagination.inputSequence !== userInputSequenceRef.current)));
  // Variable-height blocks cannot use Virtuoso's last-row prepend estimate.
  // Preserve the content position before paint, including during live input.
  const virtuosoFirstItemIndex = readingPrepend
    ? diagnosticModelRef.current.firstItemIndex
    : resolvedVirtuosoFirstItemIndex;
  useLayoutEffect(() => {
    commitConversationVirtualIndex(virtuosoKey, virtuosoFirstItemIndex, virtualBlockIds);
    committedVirtualKeyRef.current = virtuosoKey;
    if (historyPaginationRef.current && historyPaginationRef.current.key === currentScrollKey &&
      historyPaginationRef.current.firstMessageId !== firstVisibleMessageId) historyPaginationRef.current = undefined;
    diagnosticModelRef.current = { messages: visibleMessagesRef.current, indexes: messageItemIndexes, firstItemIndex: virtuosoFirstItemIndex };
    conversationTraceFor(messageListRef.current)?.record(traceKind.commitAfter, {
      firstItemIndex: virtuosoFirstItemIndex, blockCount: virtualItemCount, messageCount: messageItemIndexes.size,
    });
    if (currentScrollKey) {
      conversationLayouts.set(currentScrollKey, {
        firstMessageId: firstVisibleMessageId,
        lastMessageId: lastVisibleMessageId,
        virtualItemCount,
        messageItemIndexes,
      });
    }
  }, [currentScrollKey, firstVisibleMessageId, lastVisibleMessageId, messageItemIndexes, virtualBlockIds, virtualItemCount, virtuosoFirstItemIndex, virtuosoKey]);

  if (initialLocationRef.current?.identity !== initialLocationIdentity ||
    (initialLocationRef.current.mode === "pending" &&
      (targetReady || unavailableEntryAnchor === entryMemoryIdentity))) {
    initialLocationRef.current = conversationEntryLocation({
      identity: initialLocationIdentity,
      indexes: messageItemIndexes,
      virtualItemCount,
      searchActive,
      bottom: Boolean(pendingLatestRequest || entryMemory.bottom),
      requestedTargetId,
      anchor: entryAnchor,
      fitBoundary: entryMemory.fitBoundary,
    });
  }

  const initialLocation = initialLocationRef.current!;
  useLayoutEffect(() => {
    if (!currentScrollKey || !entryMemory.memory || appliedEntryMemoryRef.current === initialLocationIdentity) return;
    appliedEntryMemoryRef.current = initialLocationIdentity;
    const memory = conversationScrollMemory.get(currentScrollKey);
    if (memory) conversationScrollMemory.set(currentScrollKey, {
      ...memory, followLatest: initialLocation.mode === "bottom",
    });
  }, [currentScrollKey, entryMemory, initialLocation.mode, initialLocationIdentity]);
  if (scrollControlRef.current.identity !== initialLocationIdentity) {
    entryReadingTargetRef.current = undefined;
    scrollControlRef.current = {
      identity: initialLocationIdentity,
      generation: scrollControlRef.current.generation + 1,
      mode: searchActive ? "navigating" : "restoring",
    };
  }
  const initialTopMostItemIndex = initialLocation.location;
  if (initialAlignmentRef.current?.key !== virtuosoKey || !initialAlignmentRef.current.ready) {
    initialAlignmentRef.current = {
      key: virtuosoKey,
      ready: virtualItemCount > 0,
      bottom: initialLocation.mode === "bottom" || Boolean(entryMemory.fitBoundary) || (entryMemory.memory?.leadingSpace ?? 0) > 0,
    };
  }
  // A navigation command must not change Virtuoso's short-list alignment and
  // move the source viewport before the requested target is ready.
  const initialAlignToBottom = initialAlignmentRef.current.bottom;
  const storedMemory = currentScrollKey
    ? conversationScrollMemory.get(currentScrollKey)
    : undefined;
  const storedSnapshot = currentScrollKey
    ? conversationVirtuosoSnapshots.get(currentScrollKey)
    : undefined;
  const restoreStateFrom = !searchActive && !pendingLatestRequest && !requestedTargetId &&
      storedMemory && storedSnapshot &&
      storedSnapshot.firstMessageId === firstVisibleMessageId &&
      storedSnapshot.lastMessageId === lastVisibleMessageId &&
      storedSnapshot.virtualItemCount === virtualItemCount &&
      storedSnapshot.viewportWidth === (messageListRef.current?.clientWidth ?? viewportGeometry.width) &&
      storedSnapshot.geometryKey === measuredGeometryKey &&
      matchesMeasuredMessages(storedSnapshot.messages, visibleMessages) &&
      matchesVirtualMessageLayout(storedSnapshot.messageItemIndexes, messageItemIndexes)
    ? storedSnapshot.state
    : undefined;

  const updateFollowingState = useCallback((key: string, followLatest: boolean) => {
    setFollowingState((current) =>
      current?.key === key && current.followLatest === followLatest
        ? current
        : { key, followLatest });
  }, []);

  const updateNewMessageNotice = useCallback((key: string, count: number) => {
    setNewMessageNotice((current) =>
      current?.key === key && current.count === count ? current : { key, count });
  }, []);

  const publishJumpHistory = useCallback((key: string, history: ConversationJumpAnchor[]) => {
    if (history.length > 0) jumpHistoryRef.current.set(key, history);
    else jumpHistoryRef.current.delete(key);
    setJumpHistoryState({ key, count: history.length });
  }, []);

  const setMessageListRef = useCallback((ref: HTMLElement | Window | null) => {
    const element = ref instanceof HTMLDivElement ? ref : null;
    if (element) {
      element.dataset.conversationVirtuosoKey = virtuosoKeyRef.current;
      const entry = entryMemoryRef.current;
      // A short bottom-aligned list used flex free space above its rows.
      // Preserve that space as measured content when new rows arrive below it;
      // scrollTop alone cannot restore an anchor that requires a negative value.
      element.style.setProperty("--conversation-entry-start-space",
        `${entry?.bottom ? 0 : entry?.memory?.leadingSpace ?? 0}px`);
    }
    messageListRef.current = element;
    setMessageListElement((current) => current === element ? current : element);
  }, []);

  useEffect(() => {
    if (!messageListElement || !currentScrollKey || !chatId || searchActive) return;
    return observeConversationViewportDiagnostics(messageListElement, () => ({
      followLatest: conversationScrollMemory.get(currentScrollKey)?.followLatest !== false,
      scrollMode: ["following", "detached", "restoring", "navigating"].indexOf(scrollControlRef.current.mode),
      bottomReconcileActive: bottomPinRequestRef.current !== undefined,
      pointerActive: pointerActiveRef.current,
      middleAutoScroll: middleAutoScrollRef.current,
      latestRowPresent: Boolean(lastVisibleMessageIdRef.current && messageListElement.querySelector(
        `[data-message-id="${CSS.escape(lastVisibleMessageIdRef.current)}"]`,
      )),
    }), {
      chatId,
      readModel: () => diagnosticModelRef.current,
      readState: () => ({
        generation: scrollControlRef.current.generation,
        firstItemIndex: diagnosticModelRef.current.firstItemIndex,
        blockCount: virtualItemCountRef.current,
        removalActive: removalRef.current !== undefined,
        removedCount: removalRef.current?.removedIds.size ?? 0,
        anchorActive: contentAnchorOwnerRef.current !== undefined,
        anchorToken: conversationTraceFor(messageListElement)?.token(contentAnchorOwnerRef.current
          ? `message:${contentAnchorOwnerRef.current.messageId}` : undefined),
        anchorOffset: contentAnchorOwnerRef.current?.offset,
        reconcileMode: bottomPinRequestRef.current ? ["settle", "track", "motion"].indexOf(bottomPinRequestRef.current.mode) : -1,
        verificationPassCount: bottomPinRequestRef.current?.verificationPassCount,
        userIntentActive: performance.now() <= userIntentUntilRef.current,
        smoothActive: performance.now() < smoothScrollUntilRef.current,
      }),
    });
  }, [chatId, currentScrollKey, messageListElement, searchActive]);

  useLayoutEffect(() => {
    if (!messageListElement) {
      setHasRenderedRows(false);
      return;
    }
    const updateRows = () => {
      const next = messageCount === 0 || Boolean(
        messageListElement.querySelector("[data-message-id]"),
      );
      const shell = messageListElement.closest<HTMLElement>(".message-list-shell");
      if (shell) shell.dataset.conversationRows = next ? "ready" : "empty";
      setHasRenderedRows((current) => current === next ? current : next);
    };
    updateRows();
    const observer = new MutationObserver(updateRows);
    observer.observe(messageListElement, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [messageCount, messageListElement, virtuosoKey]);

  const writeMemory = useCallback((
    key: string,
    element: HTMLElement,
    followLatest: boolean,
    pendingNewCount: number,
    captureAnchor: boolean,
    // Passive corrections keep content offsets, avoiding cumulative pixel rounding.
    captureReading = captureAnchor,
  ) => {
    const preferred = entryReadingTargetRef.current;
    const anchor = captureAnchor ? visibleAnchor(element, preferred) : undefined;
    if (captureReading && !followLatest) {
      const reading = captureConversationReadingAnchor(element, messageItemIndexesRef.current, preferred);
      readingMemoryRef.current = reading ? {
        key: element.dataset.conversationVirtuosoKey ?? "",
        generation: scrollControlRef.current.generation, scrollTop: element.scrollTop, reading,
      } : undefined;
    } else if (followLatest) readingMemoryRef.current = undefined;
    const memory: ConversationScrollMemory = {
      scrollTop: element.scrollTop,
      followLatest,
      lastKnownMessageId: lastVisibleMessageIdRef.current,
      pendingNewCount: followLatest ? 0 : pendingNewCount,
      anchorMessageId: anchor?.messageId,
      anchorOffset: anchor?.offset,
    };
    conversationScrollMemory.set(key, memory);
    updateFollowingState(key, memory.followLatest);
    updateNewMessageNotice(key, memory.pendingNewCount);
    return memory;
  }, [updateFollowingState, updateNewMessageNotice]);

  const pinToBottom = useCallback((geometry?: BottomGeometry) => {
    const element = messageListRef.current;
    if (!element || !currentScrollKey || searchActive) return false;
    if (conversationScrollMemory.get(currentScrollKey)?.followLatest === false) return false;
    const target = geometry
      ? Math.max(0, geometry.scrollHeight - geometry.clientHeight)
      : bottomScrollTop(element);
    const previousTop = element.scrollTop;
    // scrollHeight/clientHeight are rounded; the browser can clamp scrollTop
    // one pixel short of their difference even at the reachable maximum.
    if (Math.abs(previousTop - target) <= BOTTOM_WHEEL_GUARD_PX) return false;
    writeConversationScrollTop(element, target, scrollWriter.bottom);
    return Math.abs(element.scrollTop - previousTop) > 0.5;
  }, [currentScrollKey, searchActive]);

  const scheduleBottomPin = useCallback((
    onSettled?: () => void,
    mode: BottomPinMode = "settle",
    geometry?: BottomGeometry,
  ) => {
    if (!currentScrollKey || searchActive) return false;
    if (scrollControlRef.current.mode === "restoring" && initialLocationRef.current?.mode !== "bottom") return false;
    if (conversationScrollMemory.get(currentScrollKey)?.followLatest === false) return false;
    if (performance.now() < smoothScrollUntilRef.current) return false;
    if (middleAutoScrollRef.current) return false;
    if (pointerActiveRef.current) {
      resumeBottomPinOnReleaseRef.current = true;
      return false;
    }
    if (
      performance.now() <= userIntentUntilRef.current &&
      userScrollDirectionRef.current === "up"
    ) return false;
    const control = scrollControlRef.current;
    const pendingRequest = bottomPinRequestRef.current;
    const maxFrames = mode === "motion"
      ? BOTTOM_MOTION_RECONCILE_MAX_FRAMES
      : BOTTOM_RECONCILE_MAX_FRAMES;
    const stableFrameCount = mode === "motion"
      ? BOTTOM_MOTION_RECONCILE_STABLE_FRAMES
      : BOTTOM_RECONCILE_STABLE_FRAMES;
    const modePriority: Record<BottomPinMode, number> = {
      settle: 0,
      track: 1,
      motion: 2,
    };
    if (
      pendingRequest?.identity === control.identity &&
      pendingRequest.generation === control.generation
    ) {
      const element = messageListRef.current;
      let shouldPinImmediately = pendingRequest.mountCommitted && mode !== "settle";
      if (
        !pendingRequest.mountCommitted &&
        element?.querySelector("[data-message-id]")
      ) {
        pendingRequest.mountCommitted = true;
        shouldPinImmediately = true;
      }
      if (modePriority[mode] > modePriority[pendingRequest.mode]) {
        pendingRequest.mode = mode;
        pendingRequest.maxFrames = maxFrames;
        pendingRequest.stableFrameCount = stableFrameCount;
        pendingRequest.verificationPassCount = 0;
        pendingRequest.state = startBottomReconcile(maxFrames);
        shouldPinImmediately = pendingRequest.mountCommitted && mode !== "settle";
      }
      if (onSettled) pendingRequest.onSettled.add(onSettled);
      if (shouldPinImmediately) pinToBottom(geometry);
    } else {
      if (bottomFrameRef.current !== undefined) {
        cancelAnimationFrame(bottomFrameRef.current);
        bottomFrameRef.current = undefined;
      }
      const mountCommitted = Boolean(
        messageListRef.current?.querySelector("[data-message-id]"),
      );
      bottomPinRequestRef.current = {
        identity: control.identity,
        generation: control.generation,
        mountCommitted,
        mode,
        maxFrames,
        stableFrameCount,
        verificationPassCount: 0,
        state: startBottomReconcile(maxFrames),
        onSettled: new Set(onSettled ? [onSettled] : []),
      };
      if (mountCommitted && mode !== "settle") pinToBottom(geometry);
    }
    if (bottomFrameRef.current !== undefined) return true;
    const reconcile = () => {
      bottomFrameRef.current = undefined;
      const request = bottomPinRequestRef.current;
      const element = messageListRef.current;
      if (
        !request ||
        !element ||
        scrollControlRef.current.identity !== request.identity ||
        scrollControlRef.current.generation !== request.generation ||
        conversationScrollMemory.get(currentScrollKey)?.followLatest === false ||
        pointerActiveRef.current ||
        middleAutoScrollRef.current ||
        (performance.now() <= userIntentUntilRef.current &&
          userScrollDirectionRef.current === "up")
      ) {
        bottomPinRequestRef.current = undefined;
        if (request && positioningIdentityRef.current === request.identity) {
          positioningIdentityRef.current = undefined;
        }
        return;
      }
      const mountedThisFrame = !request.mountCommitted &&
        Boolean(element.querySelector("[data-message-id]"));
      if (mountedThisFrame) {
        request.mountCommitted = true;
      }
      const geometry = { scrollHeight: element.scrollHeight, clientHeight: element.clientHeight };
      if (mountedThisFrame || request.mode !== "settle") pinToBottom(geometry);
      const signature = [
        geometry.scrollHeight,
        geometry.clientHeight,
        element.scrollTop.toFixed(1),
      ].join(":");
      const step = advanceBottomReconcile(
        request.state,
        signature,
        request.stableFrameCount,
      );
      request.state = step.state;
      if (step.settled) {
        const restart = restartBottomReconcileAfterWrite(
          pinToBottom(geometry),
          request.verificationPassCount,
          BOTTOM_RECONCILE_MAX_VERIFICATION_PASSES,
          request.maxFrames,
        );
        if (restart) {
          request.verificationPassCount = restart.verificationPassCount;
          request.state = restart.state;
          bottomFrameRef.current = requestAnimationFrame(reconcile);
          return;
        }
        bottomPinRequestRef.current = undefined;
        request.onSettled.forEach((callback) => callback());
      } else {
        bottomFrameRef.current = requestAnimationFrame(reconcile);
      }
    };
    bottomFrameRef.current = requestAnimationFrame(reconcile);
    return true;
  }, [currentScrollKey, pinToBottom, searchActive]);

  const settleBottomPosition = useCallback((
    identity: string,
    expectedVirtuosoKey: string,
    generation: number,
    onSettled?: () => void,
  ) => {
    const releasePositioning = () => {
      if (positioningIdentityRef.current === identity) {
        positioningIdentityRef.current = undefined;
      }
    };
    if (!currentScrollKey || searchActive) {
      releasePositioning();
      return;
    }
    const element = messageListRef.current;
    if (
      !element ||
      initialLocationRef.current?.identity !== identity ||
      element.dataset.conversationVirtuosoKey !== expectedVirtuosoKey ||
      scrollControlRef.current.identity !== identity ||
      scrollControlRef.current.generation !== generation
    ) {
      releasePositioning();
      return;
    }
    if (!scheduleBottomPin(onSettled)) releasePositioning();
  }, [currentScrollKey, scheduleBottomPin, searchActive]);

  const reconcileBottomViewport = useCallback((geometry?: BottomGeometry) => {
    const control = scrollControlRef.current;
    const followsLatest = control.mode === "following" ||
      (control.mode === "restoring" && initialLocationRef.current?.mode === "bottom");
    const memory = currentScrollKey
      ? conversationScrollMemory.get(currentScrollKey)
      : undefined;
    if (memory?.followLatest === false || !followsLatest) return false;
    return scheduleBottomPin(undefined, "track", geometry);
  }, [currentScrollKey, scheduleBottomPin]);

  useLayoutEffect(() => {
    if (!messageListElement) return;
    const viewport = messageListElement.closest<HTMLElement>(".message-list-shell") ??
      messageListElement;
    let previousHeight = messageListElement.clientHeight;
    let previousContentHeight = messageListElement.scrollHeight;
    const observer = new ResizeObserver(() => {
      if (messageListRef.current !== messageListElement) return;
      const { clientHeight, scrollHeight } = messageListElement;
      if (clientHeight === previousHeight && scrollHeight === previousContentHeight) return;
      previousHeight = clientHeight;
      previousContentHeight = scrollHeight;
      // Reuse this measurement only for the synchronous pin. Later frames remeasure.
      if (!reconcileBottomViewport({ clientHeight, scrollHeight })) checkLiveEndRef.current?.();
    });
    observer.observe(viewport);
    observer.observe(messageListElement);
    const content = messageListElement.querySelector(".message-list-content");
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [messageListElement, reconcileBottomViewport]);

  const clearJumpTransition = useCallback((token?: symbol) => {
    const active = jumpSnapshotRef.current;
    if (token && active?.token !== token) return;
    if (active) removeConversationJumpSnapshot(active.snapshot);
    jumpSnapshotRef.current = undefined;
    messageListRef.current?.classList.remove("is-jump-transitioning");
  }, []);

  const clearHistorySnapshot = useCallback(() => {
    const active = historySnapshotRef.current;
    if (!active) return;
    if (active.releaseTimer) globalThis.clearTimeout(active.releaseTimer);
    removeConversationJumpSnapshot(active.snapshot);
    historySnapshotRef.current = undefined;
  }, []);

  const cancelPendingHistoryRestore = useCallback((key?: string) => {
    const pending = pendingHistoryRestoreRef.current;
    if (!pending || (key && pending.key !== key)) return;
    pendingHistoryRestoreRef.current = undefined;
    // Cancelling an anchor does not cancel its network request or unlock another page.
    if (historyRestoreFrameRef.current !== undefined) {
      cancelAnimationFrame(historyRestoreFrameRef.current);
      historyRestoreFrameRef.current = undefined;
    }
    if (contentAnchorFrameRef.current !== undefined) {
      cancelAnimationFrame(contentAnchorFrameRef.current);
      contentAnchorFrameRef.current = undefined;
    }
    contentAnchorOwnerRef.current = undefined;
    if (anchorFrameRef.current !== undefined) {
      cancelAnimationFrame(anchorFrameRef.current);
      anchorFrameRef.current = undefined;
    }
  }, []);

  useLayoutEffect(() => {
    const active = historySnapshotRef.current;
    if (active && active.key !== currentScrollKey) clearHistorySnapshot();
    if (pendingHistoryRestoreRef.current?.key !== currentScrollKey) cancelPendingHistoryRestore();
  }, [cancelPendingHistoryRestore, clearHistorySnapshot, currentScrollKey]);

  const publishPositionedIdentity = useCallback((identity: string) => {
    if (positioningIdentityRef.current === identity) {
      positioningIdentityRef.current = undefined;
    }
    if (positionedIdentityRef.current === identity) return;
    positionedIdentityRef.current = identity;
    setPositionedIdentity(identity);
    markConversationSwitch(
      matchingMessageRequest?.performanceTraceId ??
        matchingLatestRequest?.performanceTraceId ??
        matchingEntryRequest?.performanceTraceId,
      "positioned",
      {
        messageCount: visibleMessagesRef.current.length,
        blockCount: virtualItemCountRef.current,
      },
    );
  }, [
    matchingEntryRequest?.performanceTraceId,
    matchingLatestRequest?.performanceTraceId,
    matchingMessageRequest?.performanceTraceId,
  ]);

  const interruptControlledPositioning = useCallback((
    mode: "following" | "detached",
    publishPositioned = true,
  ) => {
    entryReadingTargetRef.current = undefined;
    cancelRemovalMotion();
    if (bottomFrameRef.current !== undefined) {
      cancelAnimationFrame(bottomFrameRef.current);
      bottomFrameRef.current = undefined;
    }
    bottomPinRequestRef.current = undefined;
    if (smoothScrollFrameRef.current !== undefined) {
      cancelAnimationFrame(smoothScrollFrameRef.current);
      smoothScrollFrameRef.current = undefined;
    }
    smoothScrollUntilRef.current = 0;
    if (positioningAnchorFrameRef.current !== undefined) {
      cancelAnimationFrame(positioningAnchorFrameRef.current);
      positioningAnchorFrameRef.current = undefined;
    }
    if (positioningFrameRef.current !== undefined) {
      cancelAnimationFrame(positioningFrameRef.current);
      positioningFrameRef.current = undefined;
    }
    if (contentAnchorFrameRef.current !== undefined) {
      cancelAnimationFrame(contentAnchorFrameRef.current);
      contentAnchorFrameRef.current = undefined;
    }
    contentAnchorOwnerRef.current = undefined;
    if (anchorFrameRef.current !== undefined) {
      cancelAnimationFrame(anchorFrameRef.current);
      anchorFrameRef.current = undefined;
    }
    revealTargetTokenRef.current = undefined;
    clearJumpTransition();
    clearHistorySnapshot();
    cancelPendingHistoryRestore();
    positioningIdentityRef.current = undefined;
    const current = scrollControlRef.current;
    scrollControlRef.current = {
      ...current,
      generation: current.generation + 1,
      mode,
    };
    if (publishPositioned && current.identity === initialLocationIdentity) {
      // User input supersedes a still-loading target as well as a running jump.
      // Arrival of its data must never take the viewport back from the user.
      if (matchingEntryRequest) handledEntryRequestRef.current = matchingEntryRequest.requestId;
      if (matchingMessageRequest) handledMessageRequestRef.current = matchingMessageRequest.requestId;
      publishPositionedIdentity(initialLocationIdentity);
    }
  }, [
    cancelRemovalMotion,
    cancelPendingHistoryRestore,
    clearHistorySnapshot,
    clearJumpTransition,
    initialLocationIdentity,
    matchingEntryRequest,
    matchingMessageRequest,
    publishPositionedIdentity,
  ]);

  const adoptUserScrollMode = useCallback((mode: "following" | "detached") => {
    const current = scrollControlRef.current;
    if (current.identity === initialLocationIdentity && current.mode === mode) return;
    interruptControlledPositioning(mode);
  }, [initialLocationIdentity, interruptControlledPositioning]);

  const stopFollowingLatest = useCallback((preservePositioning = false) => {
    const element = messageListRef.current;
    if (!element || !currentScrollKey) return;
    interruptControlledPositioning("detached", !preservePositioning);
    const current = conversationScrollMemory.get(currentScrollKey);
    writeMemory(
      currentScrollKey,
      element,
      false,
      current?.pendingNewCount ?? 0,
      true,
    );
  }, [currentScrollKey, interruptControlledPositioning, writeMemory]);

  const jumpToLatest = useCallback((
    behavior: "auto" | "smooth" = "smooth",
    converge = false,
    options?: JumpToLatestOptions,
  ) => {
    if (onLatestWindow?.()) return;
    const element = messageListRef.current;
    if (!element || !currentScrollKey) return;
    const resolvedBehavior = motionScrollBehavior(behavior, {
      reduceMotion,
      systemReduceMotion: false,
    });
    const distance = distanceFromBottom(element);
    // An already settled latest request may preserve the raw bottom, including
    // the footer. Merely showing the last row is not the same as reaching it.
    const alreadyAtVisualBottom = options?.preserveVisualBottom === true &&
      distance <= BOTTOM_WHEEL_GUARD_PX;
    const needsConvergence = !alreadyAtVisualBottom && (
      converge || distance > BOTTOM_PROXIMITY_PX
    );
    interruptControlledPositioning("following", options?.publishPositioned !== false);
    const generation = scrollControlRef.current.generation;
    element.style.removeProperty("--conversation-entry-start-space");
    userIntentUntilRef.current = 0;
    userScrollDirectionRef.current = undefined;
    pointerActiveRef.current = false;
    preparedJumpRef.current = undefined;
    publishJumpHistory(currentScrollKey, []);
    writeMemory(currentScrollKey, element, true, 0, false);
    if (smoothScrollFrameRef.current !== undefined) {
      cancelAnimationFrame(smoothScrollFrameRef.current);
      smoothScrollFrameRef.current = undefined;
    }
    if (resolvedBehavior === "smooth") {
      // Keep bottom movement under one writer. Virtuoso's smooth animation and
      // the measurement callback otherwise race and produce the 30-50px rebound.
      smoothScrollUntilRef.current = Number.POSITIVE_INFINITY;
      const valid = () => messageListRef.current === element &&
        scrollControlRef.current.generation === generation &&
        conversationScrollMemory.get(currentScrollKey)?.followLatest === true;
      const finishSmoothScroll = () => {
        smoothScrollFrameRef.current = undefined;
        if (!valid()) return;
        smoothScrollUntilRef.current = 0;
        pinToBottom();
        scheduleBottomPin(options?.onSettled, "motion");
      };
      const animateSegment = (
        duration: number,
        target: () => number,
        onFinished: () => void,
      ) => {
        const startedAt = performance.now();
        const initialDistance = target() - element.scrollTop;
        const animate = (now: number) => {
          smoothScrollFrameRef.current = undefined;
          if (!valid()) return;
          const progress = latestScrollProgress((now - startedAt) / duration);
          // Animate the remaining distance, so remeasurement changes the
          // extent without changing the visible endpoint of the movement.
          writeConversationScrollTop(element, target() - initialDistance * (1 - progress), scrollWriter.latestMotion);
          if (progress < 1) smoothScrollFrameRef.current = requestAnimationFrame(animate);
          else onFinished();
        };
        smoothScrollFrameRef.current = requestAnimationFrame(animate);
      };
      const bottomTarget = () => bottomScrollTop(element);
      if (latestScrollMode(distance, element.clientHeight) === "near") {
        animateSegment(motionDuration.standard + motionDuration.fast, bottomTarget, finishSmoothScroll);
      } else {
        const approachTop = Math.min(
          bottomTarget(),
          element.scrollTop + Math.max(120, element.clientHeight * 0.35),
        );
        animateSegment(motionDuration.fast, () => approachTop, () => {
          if (!valid()) return;
          // Mount the final range short of the destination. Asking Virtuoso
          // to reach LAST first exposes the endpoint, then moves backwards,
          // and leaves its scrollToIndex retries competing with this motion.
          const settleDistance = Math.min(48, Math.max(24, element.clientHeight * 0.05));
          writeConversationScrollTop(element, Math.max(0, bottomTarget() - settleDistance), scrollWriter.latestApproach);
          animateSegment(motionDuration.slow, bottomTarget, finishSmoothScroll);
        });
      }
    } else {
      smoothScrollUntilRef.current = 0;
      const latestRowMounted = Boolean(
        lastVisibleMessageIdRef.current && element.querySelector(
          `[data-message-id="${CSS.escape(lastVisibleMessageIdRef.current)}"]`,
        ),
      );
      // LAST/end aligns the final message, while the application bottom also
      // includes the scrollable footer sentinel. Once the final row is already
      // mounted, issuing both commands gives Virtuoso a chance to pull the
      // viewport back to its visual endpoint after we pin the raw maximum.
      // Let the bottom coordinator own that case. Virtuoso is only needed to
      // bring an unmounted tail into the DOM.
      const needsVirtuosoPositioning = needsConvergence && !latestRowMounted;
      if (needsVirtuosoPositioning) {
        traceConversationIndexScroll(messageListRef.current, virtuosoRef.current, {
          index: "LAST",
          align: "end",
          behavior: "auto",
        });
      }
      if (!alreadyAtVisualBottom && !needsVirtuosoPositioning) pinToBottom();
      if (needsVirtuosoPositioning || !alreadyAtVisualBottom || options?.onSettled) {
        if (alreadyAtVisualBottom) {
          options?.onSettled?.();
          return;
        }
        settleBottomPosition(
          initialLocationIdentity,
          virtuosoKey,
          generation,
          options?.onSettled,
        );
      }
    }
  }, [
    currentScrollKey,
    initialLocationIdentity,
    interruptControlledPositioning,
    pinToBottom,
    onLatestWindow,
    publishJumpHistory,
    reduceMotion,
    scheduleBottomPin,
    settleBottomPosition,
    virtuosoKey,
    writeMemory,
  ]);

  const pinFollowingMessageMount = useCallback((onPinned?: (pinned: boolean) => void) => {
    if (!currentScrollKey || searchActive) return false;
    if (conversationScrollMemory.get(currentScrollKey)?.followLatest !== true) return false;
    const element = messageListRef.current;
    const { identity, generation } = scrollControlRef.current;
    // Refs attach before layout-effect updates finish folding quotes and
    // wrapping metadata. Pin their committed geometry before releasing entrance.
    queueMicrotask(() => {
      const control = scrollControlRef.current;
      if (!element?.isConnected || messageListRef.current !== element ||
        control.identity !== identity || control.generation !== generation) {
        onPinned?.(false);
        return;
      }
      onPinned?.(scheduleBottomPin(undefined, "track"));
    });
    return true;
  }, [currentScrollKey, scheduleBottomPin, searchActive]);

  const applyReadingCorrection = useCallback((
    element: HTMLElement,
    correction: number,
    reading?: ConversationReadingAnchor,
  ) => {
    let wroteScrollTop = false;
    if (Math.abs(correction) > 0.5) {
      const scale = element.getBoundingClientRect().height / element.offsetHeight || 1;
      const nextTop = readingScrollTarget(element.scrollTop, bottomScrollTop(element), correction, scale);
      if (nextTop !== undefined) {
        anchorCorrectionUntilRef.current = performance.now() + 120;
        writeConversationScrollTop(element, nextTop, scrollWriter.anchor);
        wroteScrollTop = true;
      }
    }
    const checkpoint = readingMemoryRef.current;
    if (reading && checkpoint?.reading === reading) checkpoint.scrollTop = element.scrollTop;
    return wroteScrollTop;
  }, []);

  const restoreMountedAnchor = useCallback((
    element: HTMLElement,
    messageId: string,
    expectedOffset: number,
    reading?: ConversationReadingAnchor,
  ) => {
    const owner = contentAnchorOwnerRef.current;
    const checkpoint = readingMemoryRef.current;
    if (reading && owner?.preserveUserMotion && owner.reading === reading && checkpoint?.reading === reading &&
      performance.now() <= userIntentUntilRef.current && userScrollDirectionRef.current === "up") {
      // During a prepend the visual anchor survives new upward wheel events.
      // Move its expected offset with the input that the browser applied.
      const scrollTop = element.scrollTop;
      const movement = Math.min(0, scrollTop - checkpoint.scrollTop);
      if (movement) {
        const scale = element.getBoundingClientRect().height / element.offsetHeight || 1;
        const offset = movement * scale;
        reading.points = shiftReadingPoints(reading, offset);
        owner.offset -= offset;
      }
      expectedOffset = owner.offset;
      checkpoint.scrollTop = scrollTop;
    }
    const measurement = measureMountedAnchor(element, messageId, expectedOffset, reading);
    if (!measurement) return;
    const wroteScrollTop = applyReadingCorrection(element, measurement.remainingOffset, reading);
    return { measurement, wroteScrollTop };
  }, [applyReadingCorrection]);

  const restoreAnchor = useCallback((
    element: HTMLElement,
    messageId: string,
    expectedOffset: number,
    reading?: ConversationReadingAnchor,
  ) => {
    const mounted = restoreMountedAnchor(element, messageId, expectedOffset, reading);
    if (mounted) return mounted;
    const itemIndex = messageItemIndexesRef.current.get(messageId);
    if (itemIndex === undefined) return;
    const generation = scrollControlRef.current.generation;
    const key = element.dataset.conversationVirtuosoKey;
    const inputSequence = userInputSequenceRef.current;
    const pending = indexRestoreRequestRef.current;
    if (historyRestoreFrameRef.current !== undefined && pending?.element === element &&
      pending.key === key && pending.generation === generation &&
      pending.messageId === messageId && pending.offset === expectedOffset) return;
    indexRestoreRequestRef.current = { element, key, generation, messageId, offset: expectedOffset };
    anchorCorrectionUntilRef.current = performance.now() + 120;
    if (reading) {
      // scrollToIndex retries when measurements arrive, even after a wheel has
      // cancelled our transaction. Seek once using the existing size cache;
      // this coordinator then corrects mounted content and owns all retries.
      virtuosoRef.current?.getState(({ ranges }) => {
        if (messageListRef.current !== element || element.dataset.conversationVirtuosoKey !== key ||
          scrollControlRef.current.generation !== generation || !ranges.length) return;
        const scale = element.getBoundingClientRect().height / element.offsetHeight || 1;
        const header = element.querySelector<HTMLElement>(".message-list-start-spacer");
        const prefix = ranges.reduce((total, range) => total +
          Math.max(0, Math.min(itemIndex, range.endIndex + 1) - range.startIndex) * range.size, 0);
        writeConversationScrollTop(element,
          Math.max(0, prefix + (header?.getBoundingClientRect().height ?? 0) / scale - expectedOffset / scale),
          scrollWriter.anchor);
        const checkpoint = readingMemoryRef.current;
        if (checkpoint?.reading === reading) checkpoint.scrollTop = element.scrollTop;
      });
    } else {
      traceConversationIndexScroll(messageListRef.current, virtuosoRef.current, {
        index: itemIndex,
        align: "start",
        offset: -expectedOffset,
        behavior: "auto",
      });
    }
    if (historyRestoreFrameRef.current !== undefined) {
      cancelAnimationFrame(historyRestoreFrameRef.current);
    }
    historyRestoreFrameRef.current = requestAnimationFrame(() => {
      historyRestoreFrameRef.current = undefined;
      indexRestoreRequestRef.current = undefined;
      if (messageListRef.current !== element || element.dataset.conversationVirtuosoKey !== key ||
        scrollControlRef.current.generation !== generation) return;
      if (reading && (userInputSequenceRef.current !== inputSequence ||
        readingMemoryRef.current?.reading !== reading)) return;
      restoreMountedAnchor(element, messageId, expectedOffset, reading);
    });
  }, [restoreMountedAnchor]);

  const reconcileReadingPosition = useCallback((element: HTMLElement, includeUserScroll: boolean) => {
    const control = scrollControlRef.current;
    const checkpoint = readingMemoryRef.current;
    const memory = currentScrollKey ? conversationScrollMemory.get(currentScrollKey) : undefined;
    if (control.mode !== "detached" || revealTargetTokenRef.current || pointerActiveRef.current ||
      middleAutoScrollRef.current || !memory?.anchorMessageId || memory.anchorOffset === undefined ||
      !checkpoint || checkpoint.key !== element.dataset.conversationVirtuosoKey ||
      checkpoint.generation !== control.generation) return false;
    // Native input moves the reading points; layout changes do not. Account for
    // actual scrolling rather than wheel delta, which can be clamped at an edge.
    const scale = element.getBoundingClientRect().height / element.offsetHeight || 1;
    const movement = includeUserScroll ? (element.scrollTop - checkpoint.scrollTop) * scale : 0;
    if (movement) {
      checkpoint.reading = { ...checkpoint.reading, points: shiftReadingPoints(checkpoint.reading, movement) };
      memory.anchorOffset -= movement;
    }
    const point = measureConversationReadingAnchor(element, checkpoint.reading)[0];
    if (!point) {
      readingMemoryRef.current = undefined;
      return false;
    }
    applyReadingCorrection(element, point.actualOffset - point.expectedOffset, checkpoint.reading);
    memory.scrollTop = checkpoint.scrollTop;
    return true;
  }, [applyReadingCorrection, currentScrollKey]);

  useLayoutEffect(() => {
    const element = messageListElement;
    if (!element || !currentScrollKey || searchActive) return;
    const ownScrollBy = Object.getOwnPropertyDescriptor(element, "scrollBy");
    const nativeScrollBy = element.scrollBy.bind(element);
    const scrollBy: typeof element.scrollBy = (options?: ScrollToOptions | number, y?: number) => {
      if (typeof options === "number") {
        nativeScrollBy(options, y ?? 0);
        return;
      }
      const control = scrollControlRef.current;
      if (options?.top && !options.left && options.behavior !== "smooth" &&
        messageListRef.current === element && control.mode === "detached" &&
        !removalRef.current && !revealTargetTokenRef.current && !pointerActiveRef.current && !middleAutoScrollRef.current) {
        // Virtuoso uses relative scroll writes to correct its size estimates.
        // Once a mounted anchor specifies the actual offset, applying the
        // estimate as well can move the same pixels a second time.
        const owner = contentAnchorOwnerRef.current;
        if (owner && owner.key === element.dataset.conversationVirtuosoKey && owner.generation === control.generation) {
          if (restoreMountedAnchor(element, owner.messageId, owner.offset, owner.reading)) return;
        } else if (reconcileReadingPosition(element, performance.now() <= userIntentUntilRef.current)) return;
      }
      nativeScrollBy(options);
    };
    element.scrollBy = scrollBy;
    return () => {
      if (element.scrollBy !== scrollBy) return;
      if (ownScrollBy) Object.defineProperty(element, "scrollBy", ownScrollBy);
      else Reflect.deleteProperty(element, "scrollBy");
    };
  }, [currentScrollKey, messageListElement, reconcileReadingPosition, restoreMountedAnchor, searchActive]);

  const settleAnchorPosition = useCallback((
    element: HTMLElement,
    messageId: string,
    expectedOffset: number,
    identity: string,
    expectedVirtuosoKey: string,
    generation: number,
    onSettled?: () => void,
    measuring = false,
  ) => {
    if (positioningAnchorFrameRef.current !== undefined) {
      cancelAnimationFrame(positioningAnchorFrameRef.current);
    }
    let remainingFrames = 18;
    let stableFrames = 0;
    let previousSignature = "";
    const settle = () => {
      positioningAnchorFrameRef.current = undefined;
      if (
        initialLocationRef.current?.identity !== identity ||
        element.dataset.conversationVirtuosoKey !== expectedVirtuosoKey ||
        scrollControlRef.current.identity !== identity ||
        scrollControlRef.current.generation !== generation
      ) {
        if (positioningIdentityRef.current === identity) {
          positioningIdentityRef.current = undefined;
        }
        return;
      }
      restoreAnchor(element, messageId, expectedOffset);
      const anchor = element.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(messageId)}"]`,
      );
      const actualOffset = anchor
        ? anchor.getBoundingClientRect().top - element.getBoundingClientRect().top
        : undefined;
      const signature = actualOffset === undefined
        ? "missing"
        : `${element.scrollHeight}:${element.scrollTop.toFixed(1)}:${actualOffset.toFixed(1)}`;
      // Measuring a short list only needs stable geometry: the browser may
      // clamp the requested anchor offset while all candidate rows still fit.
      const delta = actualOffset === undefined ? undefined : actualOffset - expectedOffset;
      if (delta !== undefined && (measuring || Math.abs(delta) <= 1 ||
        (delta < 0 ? element.scrollTop <= 0.5 : distanceFromBottom(element) <= BOTTOM_WHEEL_GUARD_PX))) {
        stableFrames = signature === previousSignature ? stableFrames + 1 : 1;
      } else {
        stableFrames = 0;
      }
      previousSignature = signature;
      remainingFrames -= 1;
      if (stableFrames >= ENTRY_STABLE_FRAMES || remainingFrames <= 0) {
        onSettled?.();
      } else {
        positioningAnchorFrameRef.current = requestAnimationFrame(settle);
      }
    };
    positioningAnchorFrameRef.current = requestAnimationFrame(settle);
  }, [restoreAnchor]);

  const settleContentAnchorPosition = useCallback((
    element: HTMLElement,
    messageId: string,
    expectedOffset: number,
    expectedVirtuosoKey: string,
    onSettled?: (timedOut: boolean) => void,
    reading?: ConversationReadingAnchor,
    preserveUserMotion = false,
  ) => {
    if (contentAnchorFrameRef.current !== undefined) {
      cancelAnimationFrame(contentAnchorFrameRef.current);
    }
    const owner = {
      key: expectedVirtuosoKey,
      generation: scrollControlRef.current.generation,
      messageId,
      offset: expectedOffset,
      reading,
      preserveUserMotion,
    };
    contentAnchorOwnerRef.current = owner;
    let settlement: ReturnType<typeof advanceReadingSettlement> | undefined;
    const settle = () => {
      contentAnchorFrameRef.current = undefined;
      if (
        messageListRef.current !== element ||
        element.dataset.conversationVirtuosoKey !== expectedVirtuosoKey ||
        contentAnchorOwnerRef.current !== owner ||
        scrollControlRef.current.generation !== owner.generation
      ) return;
      const restored = restoreAnchor(element, messageId, owner.offset, reading);
      const measured = restored?.wroteScrollTop
        ? measureMountedAnchor(element, messageId, owner.offset, reading)
        : restored?.measurement;
      const readingMovesWithInput = preserveUserMotion && userScrollDirectionRef.current === "up" &&
        performance.now() <= userIntentUntilRef.current;
      const layout = readingLayoutSignature(measured, readingMovesWithInput);
      // Avoid reading scroll geometry on a frame that is already known to be unstable.
      const signature = layout === undefined ? undefined :
        `${element.scrollHeight}:${readingMovesWithInput ? "" : element.scrollTop.toFixed(1)}:${layout}`;
      settlement = advanceReadingSettlement(settlement, signature);
      if (!settlement.settled && !settlement.timedOut) {
        contentAnchorFrameRef.current = requestAnimationFrame(settle);
      } else {
        contentAnchorOwnerRef.current = undefined;
        onSettled?.(settlement.timedOut);
        checkLiveEndRef.current?.();
      }
    };
    settle();
  }, [restoreAnchor]);

  const layoutCommitQueuedRef = useRef(false);
  const reconcileListLayout = useCallback(() => {
    const element = messageListRef.current;
    if (!element?.isConnected) return;
    conversationTraceFor(element)?.record(traceKind.commitAfter);
    if (removalRef.current) { removalRef.current.refresh(); return; }
    const request = bottomPinRequestRef.current;
    const control = scrollControlRef.current;
    const owner = contentAnchorOwnerRef.current;
    if (element && owner && owner.key === element.dataset.conversationVirtuosoKey &&
      owner.generation === control.generation) {
      // Child commits are batched into one geometry check. Media may change
      // after this frame's RAF, so finish its correction before painting.
      restoreAnchor(element, owner.messageId, owner.offset, owner.reading);
      return;
    }
    if (!request) {
      // A late virtual range commit can change the endpoint after settlement.
      // Reconcile committed geometry before paint, without waiting for the
      // subsequent scroll/resize notification to start another transaction.
      if (element && (control.mode === "following" ||
        (control.mode === "restoring" && initialLocationRef.current?.mode === "bottom"))) {
        // The coordinator checks the committed endpoint itself. A separate
        // distance guard duplicates its geometry read and pin decision.
        scheduleBottomPin(undefined, "track");
      } else if (element) {
        reconcileReadingPosition(element, pointerActiveRef.current || middleAutoScrollRef.current ||
          performance.now() <= userIntentUntilRef.current);
        checkLiveEndRef.current?.();
      }
      return;
    }
    if (request.mode === "settle" ||
      request.identity !== control.identity || request.generation !== control.generation) return;
    // Virtuoso can commit newly measured rows after this frame's pin. Finish
    // that active tracking pass before paint, preserving its existing deadline.
    scheduleBottomPin(undefined, request.mode);
  }, [reconcileReadingPosition, restoreAnchor, scheduleBottomPin]);

  const onListLayoutCommitted = useCallback((source?: "list") => {
    // Virtuoso can commit changed heights in a second render after the
    // viewport boundary updates. Reconcile its final list once, synchronously.
    if (source === "list" && scrollControlRef.current.mode === "following") {
      layoutCommitQueuedRef.current = false;
      reconcileListLayout();
      return;
    }
    if (layoutCommitQueuedRef.current) return;
    layoutCommitQueuedRef.current = true;
    // Many text rows can commit in the same React batch. Reconcile the final
    // geometry once before paint instead of forcing layout after each child.
    queueMicrotask(() => {
      if (!layoutCommitQueuedRef.current) return;
      layoutCommitQueuedRef.current = false;
      reconcileListLayout();
    });
  }, [reconcileListLayout]);

  const captureViewportBeforeUpdate = useCallback((structuralChange: boolean, bannerAdded: boolean) => {
    const element = messageListRef.current;
    conversationTraceFor(element)?.record(traceKind.commitBefore, {
      structuralChange, firstItemIndex: diagnosticModelRef.current.firstItemIndex,
      beforeCount: diagnosticModelRef.current.indexes.size, afterCount: messageItemIndexesRef.current.size,
    });
    const control = scrollControlRef.current;
    const memory = currentScrollKey ? conversationScrollMemory.get(currentScrollKey) : undefined;
    if (!element || !currentScrollKey || searchActive ||
      element.dataset.conversationVirtuosoKey !== virtuosoKey ||
      control.mode === "navigating" || revealTargetTokenRef.current ||
      (control.mode === "restoring" && initialLocationRef.current?.mode !== "bottom")) return;
    const removal = captureMessageRemoval(element, messageItemIndexesRef.current, removalRef.current?.removedIds);
    if (removal && !document.hidden && !pointerActiveRef.current && !middleAutoScrollRef.current &&
      performance.now() > userIntentUntilRef.current) {
      const removedIds = new Set([...removalRef.current?.removedIds ?? [], ...removal.removedIds]);
      cancelRemovalMotion();
      clearHistorySnapshot();
      if (contentAnchorFrameRef.current !== undefined) cancelAnimationFrame(contentAnchorFrameRef.current);
      contentAnchorOwnerRef.current = undefined;
      if (anchorFrameRef.current !== undefined) cancelAnimationFrame(anchorFrameRef.current);
      anchorFrameRef.current = undefined;
      const followsLatest = memory?.followLatest !== false;
      const trace = conversationTraceFor(element);
      trace?.record(traceKind.removalStart, {
        removedCount: removedIds.size, followLatest: followsLatest, reducedMotion: reduceMotion,
        anchorToken: trace.token(removal.anchor ? `message:${removal.anchor.messageId}` : undefined),
        anchorOffset: removal.anchor?.offset,
      });
      const generation = control.generation;
      if (followsLatest) scheduleBottomPin(undefined, "track");
      let motion: ReturnType<typeof removal.start> | undefined;
      let frame: number | undefined;
      let disposed = false;
      element.dataset.messageRemovalActive = "true";
      const cancel = () => {
        disposed = true;
        if (frame !== undefined) cancelAnimationFrame(frame);
        motion?.cancel();
        delete element.dataset.messageRemovalActive;
      };
      const refresh = () => {
        if (disposed) return;
        if (followsLatest) reconcileBottomViewport();
        else if (removal.anchor) {
          restoreAnchor(element, removal.anchor.messageId, removal.anchor.offset);
          // At the start of history a negative scrollTop is impossible. Keep
          // the lower row fixed by reserving the missing distance in Virtuoso's
          // measured Header; never animate that layout dimension.
          const anchor = element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(removal.anchor.messageId)}"]`);
          if (anchor && element.scrollTop < 1) {
            const remaining = removal.anchor.offset - (anchor.getBoundingClientRect().top - element.getBoundingClientRect().top);
            if (remaining > 0.5) {
              const space = Number.parseFloat(element.style.getPropertyValue("--message-removal-start-space")) || 0;
              element.style.setProperty("--message-removal-start-space", `${space + remaining}px`);
            }
          }
        }
        motion?.refresh();
      };
      const transaction = { removedIds, refresh, cancel };
      removalRef.current = transaction;
      return () => {
        if (disposed || scrollControlRef.current.generation !== generation) return;
        refresh();
        motion = removal.start({ reduced: reduceMotion, followsLatest });
        const deadline = performance.now() + (reduceMotion ? 100 : motionLifecycleTiming.messageRemovalSettle);
        const settle = () => {
          if (disposed || removalRef.current !== transaction) return;
          refresh();
          if (performance.now() < deadline) frame = requestAnimationFrame(settle);
          else {
            cancelRemovalMotion();
            writeMemory(currentScrollKey, element, followsLatest, memory?.pendingNewCount ?? 0, !followsLatest);
          }
        };
        settle();
      };
    }
    if (removalRef.current) return () => removalRef.current?.refresh();
    if (memory?.followLatest !== false && !matchingMessageRequest?.loading) {
      if (!structuralChange) return;
      // Establish ownership before the list commits a new range. Its layout
      // callbacks can then reconcile the same bounded transaction before paint.
      if (!scheduleBottomPin(undefined, "track")) return;
      return () => { reconcileBottomViewport(); };
    }

    // Wheel/key input cancels the previous anchor settlement. Progress updates
    // must not reclaim it while the browser is still applying that input.
    // Prepends/removals still need a commit-time anchor for relocated rows.
    if (!structuralChange && (pointerActiveRef.current || middleAutoScrollRef.current ||
      performance.now() <= userIntentUntilRef.current)) return;

    const preferred = entryReadingTargetRef.current;
    const visible = visibleAnchor(element, preferred, messageItemIndexesRef.current);
    if (!visible) return;
    const candidateOwner = contentAnchorOwnerRef.current;
    const existing = candidateOwner?.key === virtuosoKey && candidateOwner.generation === control.generation &&
      messageItemIndexesRef.current.has(candidateOwner.messageId) ? candidateOwner : undefined;
    const anchor = existing
      ? { messageId: existing.messageId, offset: existing.offset }
      : visible;
    // An unread entry may already be clamped to the end of its page while
    // the head is still loading. Keep it there without following new rows.
    const previousTop = bannerAdded && control.mode === "detached" && !liveReadingInput &&
      preferred && preferred === entryMemory.unreadTarget &&
      distanceFromBottom(element) <= BOTTOM_WHEEL_GUARD_PX
      ? element.getBoundingClientRect().top : undefined;
    const generation = control.generation;
    const pending = pendingHistoryRestoreRef.current;
    const history = pending?.key === currentScrollKey &&
      pending.previousFirstId !== firstVisibleMessageIdRef.current &&
      visibleMessagesRef.current.length > pending.beforeCount ? pending : undefined;
    const reading = existing?.reading ?? (control.mode === "detached"
      ? captureConversationReadingAnchor(element, messageItemIndexesRef.current, preferred) : undefined);
    if (reading) readingMemoryRef.current = { key: virtuosoKey, generation, scrollTop: element.scrollTop, reading };
    if (history) {
      history.anchorMessageId = anchor.messageId;
      history.anchorOffset = anchor.offset;
    }
    // Capture at DOM commit, not when the network request starts. The user may
    // have continued reading during that request. No React state is set here.
    if (structuralChange && !liveReadingInput && !historySnapshotRef.current) {
      const snapshot = captureConversationJumpSnapshot(element, { isolate: true });
      if (snapshot) {
        snapshot.element.dataset.conversationHistorySnapshot = "true";
        historySnapshotRef.current = {
          key: currentScrollKey, snapshot,
          releaseTimer: globalThis.setTimeout(clearHistorySnapshot, HISTORY_SNAPSHOT_MAX_MS),
        };
      }
    }
    return () => {
      if (messageListRef.current !== element || scrollControlRef.current.generation !== generation) return;
      if (previousTop !== undefined) {
        const shift = element.getBoundingClientRect().top - previousTop;
        anchor.offset -= shift;
        if (reading) reading.points = shiftReadingPoints(reading, shift);
      }
      conversationScrollMemory.set(currentScrollKey, {
        ...memory, scrollTop: element.scrollTop, followLatest: false,
        pendingNewCount: memory?.pendingNewCount ?? 0,
        anchorMessageId: anchor.messageId, anchorOffset: anchor.offset,
      });
      settleContentAnchorPosition(element, anchor.messageId, anchor.offset, virtuosoKey, (timedOut) => {
        if (history && pendingHistoryRestoreRef.current === history) pendingHistoryRestoreRef.current = undefined;
        clearHistorySnapshot();
        writeMemory(currentScrollKey, element, false,
          conversationScrollMemory.get(currentScrollKey)?.pendingNewCount ?? 0, true, !reading);
        if (history) {
          const point = reading ? measureConversationReadingAnchor(element, reading)[0] : undefined;
          const target = element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(anchor.messageId)}"]`);
          logPerformance("ui_history_render", {
            durationMs: performance.now() - history.startedAt,
            addedCount: Math.max(0, visibleMessagesRef.current.length - history.beforeCount),
            timedOut,
            anchorShiftPx: point ? Math.abs(point.actualOffset - point.expectedOffset)
              : target ? Math.abs(target.getBoundingClientRect().top -
                element.getBoundingClientRect().top - anchor.offset) : undefined,
          });
        }
      }, reading, structuralChange && Boolean(reading));
    };
  }, [cancelRemovalMotion, reduceMotion, restoreAnchor, clearHistorySnapshot, currentScrollKey, entryMemory.unreadTarget,
    matchingMessageRequest?.loading, liveReadingInput, reconcileBottomViewport, scheduleBottomPin, searchActive, settleContentAnchorPosition, virtuosoKey, writeMemory]);

  useLayoutEffect(() => {
    if (!messageListElement || !currentScrollKey || searchActive) return;
    const element = messageListElement;
    return observeConversationRowSizes(element, (changes) => {
      const trace = conversationTraceFor(element);
      if (trace) for (const change of changes.slice(0, 16)) trace.record(traceKind.resize, {
        resizeDelta: change.delta,
        rowToken: trace.objectToken(change.element),
        blockIndex: Number((change.element as HTMLElement).dataset.index ?? -1),
        messageToken: trace.token((change.element as HTMLElement).dataset.messageId
          ? `message:${(change.element as HTMLElement).dataset.messageId}` : undefined),
        batchCount: changes.length,
      });
      if (removalRef.current) { removalRef.current.refresh(); return; }
      const control = scrollControlRef.current;
      const memory = conversationScrollMemory.get(currentScrollKey);
      if (element.dataset.conversationVirtuosoKey !== virtuosoKey) return;
      // Media/caption layout can change after the previous bottom transaction
      // settled. Real row resizes must reconcile before paint as well.
      if (reconcileBottomViewport()) return;
      const owner = contentAnchorOwnerRef.current;
      if (owner?.key === virtuosoKey && owner.generation === control.generation) {
        restoreAnchor(element, owner.messageId, owner.offset, owner.reading);
        return;
      }
      if (control.mode !== "detached" ||
        memory?.followLatest !== false || !memory.anchorMessageId || memory.anchorOffset === undefined) return;
      if (pointerActiveRef.current || middleAutoScrollRef.current ||
        performance.now() <= userIntentUntilRef.current) {
        const restored = reconcileReadingPosition(element, true);
        writeMemory(currentScrollKey, element, false, memory.pendingNewCount, true, !restored);
        return;
      }
      const checkpoint = readingMemoryRef.current;
      const reading = checkpoint?.key === virtuosoKey && checkpoint.generation === control.generation
        ? checkpoint.reading : undefined;
      if (reading) {
        settleContentAnchorPosition(element, memory.anchorMessageId, memory.anchorOffset, virtuosoKey, () => {
          writeMemory(currentScrollKey, element, false,
            conversationScrollMemory.get(currentScrollKey)?.pendingNewCount ?? 0, true, false);
        }, reading);
        return;
      }
      const target = element.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(memory.anchorMessageId)}"]`,
      );
      if (target) {
        const targetTop = target.getBoundingClientRect().top;
        const messageChanges = changes.filter((change) => change.element.matches("[data-message-id]"));
        const effectiveChanges = messageChanges.length > 0 ? messageChanges : changes;
        const correction = effectiveChanges
          .reduce((total, change) => {
          const row = change.element.getBoundingClientRect();
          return row.bottom <= targetTop + 0.5 ? total + change.delta : total;
          }, 0);
        if (Math.abs(correction) > 0.5) writeConversationScrollTop(element, element.scrollTop + correction, scrollWriter.rowResize);
      }
      settleContentAnchorPosition(element, memory.anchorMessageId, memory.anchorOffset, virtuosoKey, () => {
        writeMemory(currentScrollKey, element, false,
          conversationScrollMemory.get(currentScrollKey)?.pendingNewCount ?? 0, true, false);
      });
    });
  }, [currentScrollKey, messageListElement, reconcileBottomViewport, reconcileReadingPosition, restoreAnchor, searchActive,
    settleContentAnchorPosition, virtuosoKey, writeMemory]);

  const loadOlder = useCallback(() => {
    const element = messageListRef.current;
    if (
      !element ||
      !currentScrollKey ||
      searchActive ||
      historyLoading ||
      !hasOlderMessages ||
      historyLoadKeyRef.current === currentScrollKey
    ) return false;
    const anchor = visibleAnchor(element);
    if (!anchor?.messageId) return false;
    // A queued generic height correction belongs to the previous geometry.
    // History prepend has its own anchor settlement and must be the only
    // coordinator writing scrollTop until the new page is stable.
    if (anchorFrameRef.current !== undefined) {
      cancelAnimationFrame(anchorFrameRef.current);
      anchorFrameRef.current = undefined;
    }
    if (contentAnchorFrameRef.current !== undefined) {
      cancelAnimationFrame(contentAnchorFrameRef.current);
      contentAnchorFrameRef.current = undefined;
    }
    contentAnchorOwnerRef.current = undefined;
    olderLoadArmedRef.current = false;
    if (scrollControlRef.current.identity === initialLocationIdentity) {
      scrollControlRef.current.mode = "detached";
    }
    const current = conversationScrollMemory.get(currentScrollKey);
    writeMemory(
      currentScrollKey,
      element,
      false,
      current?.pendingNewCount ?? 0,
      true,
    );
    pendingHistoryRestoreRef.current = {
      key: currentScrollKey,
      previousFirstId: firstVisibleMessageIdRef.current,
      anchorMessageId: anchor.messageId,
      anchorOffset: anchor.offset,
      startedAt: performance.now(),
      beforeCount: visibleMessagesRef.current.length,
    };
    historyLoadKeyRef.current = currentScrollKey;
    historyPaginationRef.current = {
      key: currentScrollKey, firstMessageId: firstVisibleMessageIdRef.current,
      inputSequence: userInputSequenceRef.current,
    };
    markHistoryInteraction();
    void onLoadOlder().finally(() => {
      if (historyLoadKeyRef.current === currentScrollKey) {
        historyLoadKeyRef.current = undefined;
      }
      // Empty/duplicate pages do not create a DOM commit to settle.
      if (pendingHistoryRestoreRef.current?.key === currentScrollKey &&
        firstVisibleMessageIdRef.current === pendingHistoryRestoreRef.current.previousFirstId) {
        pendingHistoryRestoreRef.current = undefined;
      }
    });
    return true;
  }, [
    clearHistorySnapshot,
    currentScrollKey,
    hasOlderMessages,
    historyLoading,
    initialLocationIdentity,
    onLoadOlder,
    searchActive,
    writeMemory,
  ]);

  const scheduleOlderLoad = useCallback(() => {
    if (!olderLoadArmedRef.current || historyLoadFrameRef.current !== undefined) return;
    let remainingFrames = 4;
    const attempt = () => {
      historyLoadFrameRef.current = requestAnimationFrame(() => {
        historyLoadFrameRef.current = undefined;
        if (!olderLoadArmedRef.current || loadOlder()) return;
        const element = messageListRef.current;
        remainingFrames -= 1;
        if (
          remainingFrames > 0 &&
          element &&
          element.scrollTop <= historyTriggerDistance(element)
        ) attempt();
      });
    };
    attempt();
  }, [loadOlder]);

  const waitingForFirstPage = virtualItemCount === 0 && historyLoading;
  const completePositioning = useCallback((bottomAlreadySettled = false) => {
    if (!currentScrollKey || waitingForFirstPage) return;
    if (positionedIdentityRef.current === initialLocationIdentity) return;
    const identity = initialLocationIdentity;
    if (positioningIdentityRef.current === identity) return;
    if (positioningFrameRef.current !== undefined) {
      cancelAnimationFrame(positioningFrameRef.current);
      positioningFrameRef.current = undefined;
    }
    if (positioningAnchorFrameRef.current !== undefined) {
      cancelAnimationFrame(positioningAnchorFrameRef.current);
      positioningAnchorFrameRef.current = undefined;
    }
    positioningIdentityRef.current = identity;
    const expectedVirtuosoKey = virtuosoKey;
    const generation = scrollControlRef.current.generation;
    const releasePositioning = () => {
      if (positioningIdentityRef.current === identity) {
        positioningIdentityRef.current = undefined;
      }
    };
    const finishPositioning = () => {
      const control = scrollControlRef.current;
      if (
        control.identity !== identity ||
        control.generation !== generation ||
        initialLocationRef.current?.identity !== identity ||
        positionedIdentityRef.current === identity
      ) {
        releasePositioning();
        return;
      }
      const entry = entryMemoryRef.current;
      const element = messageListRef.current;
      if (control.mode === "restoring" && entry?.fitBoundary && entry.tailState !== "restoring" && element) {
        const tail = conversationEntryTail(entry.memory, visibleMessagesRef.current);
        const action = entryTailAction(entry.tailState, Boolean(tail && conversationEntryTailFits(element, tail)));
        if (action === "pin") {
          entry.tailState = "pinning";
          // Decide while entry is still hidden, then let the existing bottom
          // coordinator own final alignment. Never move an already shown entry.
          initialLocationRef.current = { identity, mode: "bottom", location: { index: "LAST", align: "end" } };
          element.style.removeProperty("--conversation-entry-start-space");
          writeMemory(currentScrollKey, element, true, 0, false);
          pinToBottom();
          settleBottomPosition(identity, expectedVirtuosoKey, generation, finishPositioning);
          return;
        } else if (action === "restore") {
          // Include arrivals or layout changes during bottom settlement in the
          // final decision, before publishing the first visible viewport.
          entry.tailState = "restoring";
          element.style.setProperty("--conversation-entry-start-space", `${entry.memory?.leadingSpace ?? 0}px`);
          const pendingNewCount = (entry.memory?.pendingNewCount ?? 0) +
            appendedMessageCount(visibleMessagesRef.current, entry.memory?.lastKnownMessageId);
          conversationScrollMemory.set(currentScrollKey, { ...entry.memory!, followLatest: false,
            lastKnownMessageId: lastVisibleMessageIdRef.current, pendingNewCount });
          updateFollowingState(currentScrollKey, false);
          updateNewMessageNotice(currentScrollKey, pendingNewCount);
          const anchor = resolveConversationReadingAnchor(entry.memory, visibleMessagesRef.current, true);
          initialLocationRef.current = { ...initialLocationRef.current, mode: "anchor",
            targetMessageId: anchor?.messageId, targetOffset: anchor?.offset };
          if (anchor) settleAnchorPosition(element, anchor.messageId, anchor.offset,
            identity, expectedVirtuosoKey, generation, finishPositioning);
          else finishPositioning();
          return;
        }
      }
      const memory = conversationScrollMemory.get(currentScrollKey);
      const location = initialLocationRef.current;
      if (location.mode === "anchor" && location.targetMessageId && element &&
        (matchingEntryRequest?.serverMessageId === location.targetMessageId || location.targetOffset !== undefined)) {
        // Protect the actual entry row through overlapping head refreshes,
        // including a target already visible without a navigation scroll.
        entryReadingTargetRef.current = location.targetMessageId;
        writeMemory(currentScrollKey, element, false, memory?.pendingNewCount ?? 0, true);
      }
      control.mode = conversationScrollMemory.get(currentScrollKey)?.followLatest === false ? "detached" : "following";
      publishPositionedIdentity(identity);
    };
    let attempts = 0;
    const contentReadyDeadline = performance.now() + 1_000;
    const finishWhenRendered = () => {
      attempts += 1;
      positioningFrameRef.current = requestAnimationFrame(() => {
        positioningFrameRef.current = undefined;
        if (initialLocationRef.current?.identity !== identity) {
          releasePositioning();
          return;
        }
        if (messageListRef.current?.dataset.conversationVirtuosoKey !== expectedVirtuosoKey) {
          if (attempts < 12) finishWhenRendered();
          else releasePositioning();
          return;
        }
        if (revealTargetTokenRef.current) {
          finishWhenRendered();
          return;
        }
        const hasRenderedContent = visibleMessagesRef.current.length === 0 || Boolean(
          messageListRef.current?.querySelector("[data-message-id]"),
        );
        if (!hasRenderedContent && attempts < 12) {
          finishWhenRendered();
          return;
        }
        // Lazy rich text/math and their fonts can resolve after row heights
        // first appear stable. Finish cold positioning against real content,
        // rather than publishing a fallback's geometry as the settled viewport.
        if (performance.now() < contentReadyDeadline && entryLayoutPending(messageListRef.current)) {
          finishWhenRendered();
          return;
        }
        if (initialLocationRef.current.mode === "pending" || matchingMessageRequest?.loading) {
          // Data availability is not viewport readiness. The target effect
          // resumes this same request when its data has been committed.
          releasePositioning();
          return;
        }
        if (initialLocationRef.current.mode === "bottom") {
          const list = messageListRef.current;
          const lastId = lastVisibleMessageIdRef.current;
          // A matching measurement snapshot plus the mounted tail is enough
          // to show a warm viewport. Keep the normal resize owner running.
          const restoredBottom = restoreStateFrom && lastId && !entryMemoryRef.current?.fitBoundary &&
            distanceFromBottom(list) <= BOTTOM_WHEEL_GUARD_PX &&
            list.querySelector(`[data-message-id="${CSS.escape(lastId)}"]`);
          if (bottomAlreadySettled || restoredBottom) {
            finishPositioning();
          } else {
            pinToBottom();
            settleBottomPosition(identity, expectedVirtuosoKey, generation, finishPositioning);
          }
        } else if (
          initialLocationRef.current.mode === "anchor" &&
          initialLocationRef.current.targetMessageId &&
          initialLocationRef.current.targetOffset !== undefined &&
          messageListRef.current
        ) {
          settleAnchorPosition(
            messageListRef.current,
            initialLocationRef.current.targetMessageId,
            initialLocationRef.current.targetOffset,
            identity,
            expectedVirtuosoKey,
            generation,
            finishPositioning,
            Boolean(entryMemoryRef.current?.fitBoundary && !entryMemoryRef.current.tailState),
          );
        } else finishPositioning();
      });
    };
    finishWhenRendered();
  }, [
    currentScrollKey,
    initialLocationIdentity,
    matchingEntryRequest?.serverMessageId,
    matchingMessageRequest?.loading,
    waitingForFirstPage,
    restoreStateFrom,
    virtuosoKey,
    pinToBottom,
    publishPositionedIdentity,
    settleAnchorPosition,
    settleBottomPosition,
    writeMemory,
    updateFollowingState,
    updateNewMessageNotice,
  ]);

  const captureJumpAnchor = useCallback((destinationMessageId: string) => {
    const element = messageListRef.current;
    if (
      !element || !currentScrollKey ||
      element.dataset.conversationVirtuosoKey !== virtuosoKey
    ) return;
    const bounds = element.getBoundingClientRect();
    const destination = element.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(destinationMessageId)}"]`,
    );
    // Resolve this before touching the previous highlight anchor. A fully
    // visible destination must remain a true no-op for scroll position.
    if (destination && isMessageFullyVisible(element, destination)) return;
    // Navigation starts at the pixels the user sees, including when native
    // focus/scrollIntoView has moved a list which previously followed latest.
    interruptControlledPositioning("detached", false);
    const memory = conversationScrollMemory.get(currentScrollKey);
    writeMemory(currentScrollKey, element, false, memory?.pendingNewCount ?? 0, true);
    const anchor = [...element.querySelectorAll<HTMLElement>("[data-message-id]")]
        .find((row) => {
          const rowBounds = row.getBoundingClientRect();
          return rowBounds.bottom > bounds.top + 1 && rowBounds.top < bounds.bottom - 1;
        });
    if (!anchor?.dataset.messageId) return;
    publishJumpHistory(
      currentScrollKey,
      pushConversationJumpAnchor(
        jumpHistoryRef.current.get(currentScrollKey) ?? [],
        {
          messageId: anchor.dataset.messageId,
          offset: anchor.getBoundingClientRect().top - bounds.top,
          followLatest: distanceFromBottom(element) <= BOTTOM_PROXIMITY_PX,
        },
      ),
    );
    preparedJumpRef.current = { key: currentScrollKey, messageId: destinationMessageId };
  }, [currentScrollKey, interruptControlledPositioning, publishJumpHistory, virtuosoKey, writeMemory]);

  const revealTarget = useCallback((
    messageId: string,
    behavior: "auto" | "smooth",
    highlight: boolean,
    options?: RevealTargetOptions,
  ) => {
    const element = messageListRef.current;
    const itemIndex = messageItemIndexesRef.current.get(messageId);
    if (!element || !currentScrollKey || itemIndex === undefined) return false;
    const resolvedBehavior = motionScrollBehavior(behavior, {
      reduceMotion,
      systemReduceMotion: false,
    });
    const expectedNavigationIdentity = navigationRequestIdentityRef.current;
    const preservedSnapshot = historySnapshotRef.current?.key === currentScrollKey
      ? historySnapshotRef.current : undefined;
    if (preservedSnapshot) {
      if (preservedSnapshot.releaseTimer) globalThis.clearTimeout(preservedSnapshot.releaseTimer);
      historySnapshotRef.current = undefined;
    }
    const revealToken = Symbol(messageId);
    userIntentUntilRef.current = 0;
    pointerActiveRef.current = false;
    interactivePointerRef.current = false;
    // Cancel a previous controlled jump without changing the user's follow
    // state. A destination that is already visible is a highlight-only noop.
    interruptControlledPositioning("detached", false);
    const currentControl = scrollControlRef.current;
    const navigationGeneration = currentControl.generation + 1;
    scrollControlRef.current = {
      ...currentControl,
      generation: navigationGeneration,
      mode: "navigating",
    };
    revealTargetTokenRef.current = revealToken;
    const mounted = element.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(messageId)}"]`,
    );
    const visibleAnchorRow = [...element.querySelectorAll<HTMLElement>("[data-message-id]")]
      .find((row) => {
        const listBounds = element.getBoundingClientRect();
        const rowBounds = row.getBoundingClientRect();
        return rowBounds.bottom > listBounds.top + 1 && rowBounds.top < listBounds.bottom - 1;
      });
    const visibleAnchorIndex = visibleAnchorRow?.dataset.messageId
      ? messageItemIndexesRef.current.get(visibleAnchorRow.dataset.messageId)
      : undefined;
    const entry = matchingEntryRequest?.serverMessageId === messageId;
    const resolveTargetOffset = (target: HTMLElement) => {
      const listBounds = element.getBoundingClientRect();
      const targetBounds = target.getBoundingClientRect();
      const delta = options?.resolveTargetOffset ? options.resolveTargetOffset(target, element) :
        (targetBounds.top + targetBounds.bottom - listBounds.top - listBounds.bottom) / 2;
      if (delta === undefined) return;
      const scale = listBounds.height / element.offsetHeight || 1;
      return Math.max(-element.scrollTop, Math.min(distanceFromBottom(element), delta / scale));
    };
    const setControlledScrollTop = (nextTop: number) => {
      writeConversationScrollTop(element, nextTop, scrollWriter.jumpMotion);
    };
    const animateScrollSegments = (
      fromTop: number,
      finalTop: number,
      onFinished: () => void,
    ) => {
      const midpoint = fromTop + (finalTop - fromTop) * 0.46;
      const animateSegment = (
        duration: number,
        targetTop: number,
        progressFor: (elapsed: number) => number,
        next: () => void,
      ) => {
        const startedAt = performance.now();
        const segmentStartTop = element.scrollTop;
        const animate = (now: number) => {
          smoothScrollFrameRef.current = undefined;
          if (
            messageListRef.current !== element ||
            revealTargetTokenRef.current !== revealToken ||
            scrollControlRef.current.generation !== navigationGeneration
          ) return;
          const progress = progressFor((now - startedAt) / duration);
          setControlledScrollTop(segmentStartTop + (targetTop - segmentStartTop) * progress);
          if (progress < 1) {
            smoothScrollFrameRef.current = requestAnimationFrame(animate);
          } else {
            next();
          }
        };
        smoothScrollFrameRef.current = requestAnimationFrame(animate);
      };
      animateSegment(
        conversationJumpTiming.accelerate,
        midpoint,
        conversationJumpAcceleration,
        () => animateSegment(
          conversationJumpTiming.decelerate,
          finalTop,
          latestScrollProgress,
          onFinished,
        ),
      );
    };
    const animateDeceleration = (
      fromTop: number,
      finalTop: number,
      onFinished: () => void,
    ) => {
      const startedAt = performance.now();
      const animate = (now: number) => {
        smoothScrollFrameRef.current = undefined;
        if (
          messageListRef.current !== element ||
          revealTargetTokenRef.current !== revealToken ||
          scrollControlRef.current.generation !== navigationGeneration
        ) return;
        const progress = latestScrollProgress(
          (now - startedAt) / conversationJumpTiming.decelerate,
        );
        setControlledScrollTop(fromTop + (finalTop - fromTop) * progress);
        if (progress < 1) smoothScrollFrameRef.current = requestAnimationFrame(animate);
        else {
          onFinished();
        }
      };
      smoothScrollFrameRef.current = requestAnimationFrame(animate);
    };
    const persistTargetPosition = () => {
      const current = conversationScrollMemory.get(currentScrollKey);
      writeMemory(
        currentScrollKey,
        element,
        false,
        current?.pendingNewCount ?? 0,
        true,
      );
    };
    const publishHighlight = () => {
      if (!highlight) return;
      setHighlightedMessage({ key: currentScrollKey, messageId });
      if (highlightTimerRef.current) globalThis.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = globalThis.setTimeout(() => {
        highlightTimerRef.current = undefined;
        setHighlightedMessage((current) =>
          current?.key === currentScrollKey && current.messageId === messageId
            ? undefined
            : current);
      }, 1_600);
    };
    const finishVisibleTarget = () => {
      const invalid =
        messageListRef.current !== element ||
        navigationRequestIdentityRef.current !== expectedNavigationIdentity ||
        revealTargetTokenRef.current !== revealToken ||
        scrollControlRef.current.generation !== navigationGeneration;
      if (invalid) {
        clearJumpTransition(revealToken);
        if (revealTargetTokenRef.current === revealToken) {
          revealTargetTokenRef.current = undefined;
        }
        return;
      }
      publishHighlight();
      revealTargetTokenRef.current = undefined;
      options?.onSettled?.();
      completePositioning();
    };
    let revealTransitionReady: ((onReady: () => void) => void) | undefined;
    const settleMountedTarget = () => {
      let remainingFrames = resolvedBehavior === "smooth" ? 36 : 18;
      let stableFrames = 0;
      let previousScrollTop = element.scrollTop;
      let requestedMissingTarget = false;
      const finish = () => {
        const invalid =
          messageListRef.current !== element ||
          navigationRequestIdentityRef.current !== expectedNavigationIdentity ||
          revealTargetTokenRef.current !== revealToken ||
          scrollControlRef.current.generation !== navigationGeneration ||
          pointerActiveRef.current ||
          performance.now() <= userIntentUntilRef.current;
        if (invalid) {
          clearJumpTransition(revealToken);
          if (revealTargetTokenRef.current === revealToken) {
            revealTargetTokenRef.current = undefined;
          }
          return;
        }
        const completeReveal = () => {
          if (
            messageListRef.current !== element ||
            navigationRequestIdentityRef.current !== expectedNavigationIdentity ||
            revealTargetTokenRef.current !== revealToken ||
            scrollControlRef.current.generation !== navigationGeneration
          ) return;
          publishHighlight();
          revealTargetTokenRef.current = undefined;
          persistTargetPosition();
          scrollControlRef.current.mode = "detached";
          options?.onSettled?.();
          completePositioning();
        };
        if (revealTransitionReady) revealTransitionReady(completeReveal);
        else completeReveal();
      };
      const settle = () => {
        const invalid =
          messageListRef.current !== element ||
          navigationRequestIdentityRef.current !== expectedNavigationIdentity ||
          revealTargetTokenRef.current !== revealToken ||
          scrollControlRef.current.generation !== navigationGeneration ||
          pointerActiveRef.current ||
          performance.now() <= userIntentUntilRef.current;
        if (invalid) {
          clearJumpTransition(revealToken);
          if (revealTargetTokenRef.current === revealToken) {
            revealTargetTokenRef.current = undefined;
          }
          return;
        }
        const target = element.querySelector<HTMLElement>(
          `[data-message-id="${CSS.escape(messageId)}"]`,
        );
        if (!target && !requestedMissingTarget) {
          const latestItemIndex = messageItemIndexesRef.current.get(messageId);
          requestedMissingTarget = true;
          traceConversationIndexScroll(messageListRef.current, virtuosoRef.current, {
            index: latestItemIndex ?? itemIndex,
            align: "center",
            behavior: "auto",
          });
        }
        const currentScrollTop = element.scrollTop;
        const scrollStable = Math.abs(currentScrollTop - previousScrollTop) <= 0.5;
        if (target && scrollStable) {
          const targetOffset = resolveTargetOffset(target);
          if (targetOffset === undefined) {
            stableFrames = 0;
          } else if (Math.abs(targetOffset) > 0.5) {
            writeConversationScrollTop(element, element.scrollTop + targetOffset, scrollWriter.reveal);
            stableFrames = 0;
          } else stableFrames += 1;
        } else {
          stableFrames = 0;
        }
        previousScrollTop = currentScrollTop;
        remainingFrames -= 1;
        if (stableFrames < (entry ? ENTRY_STABLE_FRAMES : NAVIGATION_RECONCILE_STABLE_FRAMES) && remainingFrames > 0) {
          requestAnimationFrame(settle);
        } else requestAnimationFrame(finish);
      };
      requestAnimationFrame(settle);
    };
    let settleScheduled = false;
    const scheduleTargetSettlement = () => {
      if (settleScheduled) return;
      settleScheduled = true;
      settleMountedTarget();
    };
    const jump = conversationJumpPlan({
      itemIndex, visibleAnchorIndex, behavior: resolvedBehavior,
      visibility: !mounted ? "unmounted" : isMessageFullyVisible(element, mounted) ? "visible" : "mounted",
      canAnimate: typeof element.animate === "function",
    });
    if (jump.action !== "highlight") {
      const current = conversationScrollMemory.get(currentScrollKey);
      writeMemory(
        currentScrollKey,
        element,
        false,
        current?.pendingNewCount ?? 0,
        true,
      );
    }
    if (jump.action === "highlight") {
      removeConversationJumpSnapshot(preservedSnapshot?.snapshot);
      // A fully visible destination does not need a viewport change. Let the
      // existing highlight lifecycle provide feedback without disturbing the
      // user's reading position.
      settleScheduled = true;
      scrollControlRef.current.mode = "detached";
      finishVisibleTarget();
    } else if (jump.action === "scroll" && mounted) {
      removeConversationJumpSnapshot(preservedSnapshot?.snapshot);
      // The target is just outside the viewport but still mounted in the
      // overscan range. Keep it in the live list and animate directly to it.
      const offset = resolveTargetOffset(mounted);
      if (offset === undefined || Math.abs(offset) <= 0.5) {
        scheduleTargetSettlement();
      } else {
        settleScheduled = true;
        animateScrollSegments(element.scrollTop, element.scrollTop + offset, settleMountedTarget);
      }
    } else if (jump.action === "snapshot") {
      settleScheduled = true;
      const motion = conversationJumpMotion(jump.direction);
      const snapshot = preservedSnapshot?.snapshot ?? captureConversationJumpSnapshot(element, {
        // The request rerender can make Virtuoso recalculate its auto margin
        // before this layout effect runs. Keep the last user-visible offset as
        // the snapshot origin so the pre-jump media remains on the first frame.
        scrollTop: userScrollTopRef.current ?? (
          currentScrollKey
            ? conversationScrollMemory.get(currentScrollKey)?.scrollTop
            : undefined
        ),
      });
      if (!snapshot) {
        traceConversationIndexScroll(messageListRef.current, virtuosoRef.current, {
          index: itemIndex,
          align: "center",
          behavior: "auto",
        });
        requestAnimationFrame(() => settleMountedTarget());
      } else {
        clearJumpTransition();
        jumpSnapshotRef.current = { token: revealToken, snapshot };
        element.classList.add("is-jump-transitioning");
        const relocateTarget = () => {
          traceConversationIndexScroll(messageListRef.current, virtuosoRef.current, {
            index: itemIndex,
            align: "center",
            behavior: "auto",
          });
          let previousTargetOffset: number | undefined;
          let previousScrollTop: number | undefined;
          let previousScrollHeight: number | undefined;
          let stableTargetFrames = 0;
          const relocationStartedAt = performance.now();
          const prepareDeceleration = (attempt = 0) => {
            if (
              messageListRef.current !== element ||
              revealTargetTokenRef.current !== revealToken ||
              scrollControlRef.current.generation !== navigationGeneration
            ) return;
            const target = element.querySelector<HTMLElement>(
              `[data-message-id="${CSS.escape(messageId)}"]`,
            );
            if (!target && performance.now() - relocationStartedAt < conversationJumpTiming.relocationDeadline) {
              previousTargetOffset = undefined;
              previousScrollTop = undefined;
              previousScrollHeight = undefined;
              requestAnimationFrame(() => prepareDeceleration(attempt + 1));
              return;
            }
            const targetOffset = target ? resolveTargetOffset(target) : undefined;
            const now = performance.now();
            const geometryChanged = previousTargetOffset === undefined ||
              targetOffset === undefined ||
              Math.abs(targetOffset - previousTargetOffset) > 0.5 ||
              previousScrollTop === undefined ||
              Math.abs(element.scrollTop - previousScrollTop) > 0.5 ||
              previousScrollHeight === undefined ||
              element.scrollHeight !== previousScrollHeight;
            stableTargetFrames = geometryChanged ? 0 : stableTargetFrames + 1;
            previousTargetOffset = targetOffset;
            previousScrollTop = element.scrollTop;
            previousScrollHeight = element.scrollHeight;
            if (
              target &&
              targetOffset !== undefined &&
              stableTargetFrames < 3 &&
              now - relocationStartedAt < conversationJumpTiming.relocationDeadline
            ) {
              requestAnimationFrame(() => prepareDeceleration(attempt + 1));
              return;
            }
            if (targetOffset !== undefined && jump.distant) {
              const targetCenterTop = element.scrollTop + targetOffset;
              const leadDistance = Math.min(
                96,
                Math.max(48, element.clientHeight * 0.16),
              );
              const decelerationStart = targetCenterTop + (jump.direction === "older" ? leadDistance : -leadDistance);
              setControlledScrollTop(decelerationStart);
              clearJumpTransition(revealToken);
              animateDeceleration(decelerationStart, targetCenterTop, settleMountedTarget);
              return;
            }
            if (targetOffset !== undefined && Math.abs(targetOffset) > 0.5) {
              clearJumpTransition(revealToken);
              animateScrollSegments(
                element.scrollTop,
                element.scrollTop + targetOffset,
                settleMountedTarget,
              );
            } else {
              clearJumpTransition(revealToken);
              settleMountedTarget();
            }
          };
          requestAnimationFrame(() => prepareDeceleration());
        };
        if (jump.distant) {
          // A distant virtual relocation is already hidden by the snapshot.
          // Keep that snapshot still, then reveal only the final deceleration;
          // animating both source and destination creates two distinct jolts.
          relocateTarget();
        } else {
          revealTransitionReady = (onReady) => {
            if (jumpSnapshotRef.current?.token !== revealToken) {
              const nextContent = element.querySelector<HTMLElement>(".message-list-content") ?? element;
              const enter = nextContent.animate(motion.enter, motion.enterTiming);
              void enter.finished.catch(() => undefined).then(onReady);
              return;
            }
            clearJumpTransition(revealToken);
            const nextContent = element.querySelector<HTMLElement>(".message-list-content") ?? element;
            const enter = nextContent.animate(motion.enter, motion.enterTiming);
            void enter.finished.catch(() => undefined).then(onReady);
          };
          const exit = snapshot.content.animate(motion.exit, motion.exitTiming);
          void exit.finished.catch(() => undefined).then(() => {
            const invalid =
              messageListRef.current !== element ||
              navigationRequestIdentityRef.current !== expectedNavigationIdentity ||
              revealTargetTokenRef.current !== revealToken ||
              scrollControlRef.current.generation !== navigationGeneration;
            exit.cancel();
            if (invalid) {
              clearJumpTransition(revealToken);
              return;
            }
            relocateTarget();
          });
        }
      }
    } else {
      removeConversationJumpSnapshot(preservedSnapshot?.snapshot);
      traceConversationIndexScroll(messageListRef.current, virtuosoRef.current, {
        index: itemIndex,
        align: "center",
        behavior: "auto",
      });
      scheduleTargetSettlement();
    }
    requestAnimationFrame(() => {
      if (!settleScheduled && revealTargetTokenRef.current === revealToken) {
        publishHighlight();
        revealTargetTokenRef.current = undefined;
        persistTargetPosition();
        if (scrollControlRef.current.generation === navigationGeneration) {
          scrollControlRef.current.mode = "detached";
        }
        completePositioning();
      }
    });
    return true;
  }, [
    completePositioning,
    clearJumpTransition,
    currentScrollKey,
    interruptControlledPositioning,
    matchingEntryRequest?.serverMessageId,
    navigationRequestIdentity,
    reduceMotion,
    writeMemory,
  ]);

  const expandCollapsedQuote = useCallback((expand: () => void, quote: Element) => {
    const element = messageListRef.current;
    const album = quote.closest<HTMLElement>(".media-album");
    const latestId = lastVisibleMessageIdRef.current;
    const row = quote.closest<HTMLElement>("[data-message-id]") ??
      (latestId ? album?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(latestId)}"]`) : undefined) ??
      album?.querySelector<HTMLElement>("[data-message-id]");
    const messageId = row?.dataset.messageId;
    if (!element || !currentScrollKey || !row || !messageId || !element.contains(quote) ||
      element.dataset.conversationVirtuosoKey !== virtuosoKey) {
      expand();
      return;
    }
    const surface = album ?? row;
    const before = surface.getBoundingClientRect();
    const listBounds = element.getBoundingClientRect();
    const offset = row.getBoundingClientRect().top - listBounds.top;
    const expandsLatestAtBottom = !hasNewerMessages && !historyWindowIsContext &&
      messageId === lastVisibleMessageIdRef.current &&
      distanceFromBottom(element) <= BOTTOM_WHEEL_GUARD_PX;
    const leadingSpace = conversationLeadingSpace(element);
    // Expansion owns a bounded reading anchor; unrestricted bottom following
    // would hide the message's beginning when the expanded content exceeds a screen.
    interruptControlledPositioning("detached");
    userIntentUntilRef.current = 0;
    pointerActiveRef.current = false;
    interactivePointerRef.current = false;
    const persist = () => writeMemory(currentScrollKey, element, false,
      conversationScrollMemory.get(currentScrollKey)?.pendingNewCount ?? 0, true);
    persist();
    if (!expandsLatestAtBottom) {
      settleContentAnchorPosition(element, messageId, offset, virtuosoKey, persist);
      // Short chats lose their bottom-alignment gap as the quote grows. Keep it
      // as measured space; scrollTop cannot preserve a position above zero.
      element.style.setProperty("--conversation-entry-start-space", `${leadingSpace}px`);
    }
    flushSync(expand);
    flushSync(() => remeasureMessageText(surface));
    if (expandsLatestAtBottom) {
      const expanded = surface.getBoundingClientRect();
      const scale = element.getBoundingClientRect().height / element.offsetHeight || 1;
      // Shared album captions sit outside their message rows. Anchor a tile,
      // but apply the top limit to the whole album presentation.
      const expandedTop = Math.max(element.clientTop * scale,
        before.top - listBounds.top - (expanded.height - before.height));
      const expandedOffset = expandedTop + row.getBoundingClientRect().top - expanded.top;
      settleContentAnchorPosition(element, messageId, expandedOffset, virtuosoKey, persist);
    } else {
      restoreAnchor(element, messageId, offset);
    }
  }, [currentScrollKey, interruptControlledPositioning, restoreAnchor,
    settleContentAnchorPosition, virtuosoKey, writeMemory, hasNewerMessages,
    historyWindowIsContext]);

  const collapseExpandedQuote = useCallback((
    messageId: string,
    collapse: () => void,
    pointerClientY: number,
    getCollapsedAnchor: () => Element | null,
  ) => {
    const element = messageListRef.current;
    if (!element || !currentScrollKey ||
      element.dataset.conversationVirtuosoKey !== virtuosoKey) {
      collapse();
      return;
    }
    // Collapse is a local resize. Commit and anchor it in the same event,
    // before paint, without centering the virtual block or animating the list.
    interruptControlledPositioning("detached");
    userIntentUntilRef.current = 0;
    pointerActiveRef.current = false;
    interactivePointerRef.current = false;
    const persist = () => writeMemory(currentScrollKey, element, false,
      conversationScrollMemory.get(currentScrollKey)?.pendingNewCount ?? 0, true);
    persist();
    flushSync(collapse);
    const resizedRow = element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
    if (resizedRow) flushSync(() => remeasureMessageText(resizedRow));
    const anchor = getCollapsedAnchor();
    const row = anchor?.closest<HTMLElement>("[data-message-id]") ??
      element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
    if (!row || !anchor || !element.contains(anchor)) { persist(); return; }
    const bounds = anchor.getBoundingClientRect();
    const offset = row.getBoundingClientRect().top - element.getBoundingClientRect().top +
      pointerClientY - (bounds.top + bounds.bottom) / 2;
    settleContentAnchorPosition(element, row.dataset.messageId ?? messageId, offset, virtuosoKey, persist);
  }, [currentScrollKey, interruptControlledPositioning, settleContentAnchorPosition, virtuosoKey, writeMemory]);

  const revealAttentionMessage = useCallback((messageId: string) => {
    captureJumpAnchor(messageId);
    return revealTarget(messageId, "smooth", true);
  }, [captureJumpAnchor, revealTarget]);

  const returnFromJump = useCallback(() => {
    const element = messageListRef.current;
    if (!currentScrollKey || !element) return false;
    const result = popAvailableConversationJumpAnchor(
      jumpHistoryRef.current.get(currentScrollKey) ?? [],
      cachedMessageIds ?? new Set(messageItemIndexesRef.current.keys()),
    );
    publishJumpHistory(currentScrollKey, result.history);
    if (result.action === "none") return false;
    if (result.action === "latest") {
      // Returning to a bottom-origin jump must settle in one synchronous
      // viewport commit. A second smooth animation races the virtual list's
      // measurement correction and briefly rebounds above the bottom.
      jumpToLatest("auto", true);
      return true;
    }
    if (onHistoryWindow?.(result.anchor.messageId, result.anchor.offset)) return true;
    stopFollowingLatest();
    const current = conversationScrollMemory.get(currentScrollKey);
    conversationScrollMemory.set(currentScrollKey, {
      scrollTop: element.scrollTop,
      followLatest: false,
      lastKnownMessageId: current?.lastKnownMessageId,
      pendingNewCount: current?.pendingNewCount ?? 0,
      anchorMessageId: result.anchor.messageId,
      anchorOffset: result.anchor.offset,
    });
    settleContentAnchorPosition(
      element,
      result.anchor.messageId,
      result.anchor.offset,
      virtuosoKey,
      () => {
        const current = conversationScrollMemory.get(currentScrollKey);
        writeMemory(
          currentScrollKey,
          element,
          false,
          current?.pendingNewCount ?? 0,
          true,
        );
      },
    );
    return true;
  }, [
    currentScrollKey,
    jumpToLatest,
    cachedMessageIds,
    onHistoryWindow,
    publishJumpHistory,
    settleContentAnchorPosition,
    stopFollowingLatest,
    virtuosoKey,
    writeMemory,
  ]);

  useLayoutEffect(() => {
    if (!currentScrollKey || !messageListElement) return;
    const current = conversationScrollMemory.get(currentScrollKey);
    if (!current) {
      const followLatest = initialLocation.mode === "bottom" || initialLocation.mode === "empty";
      conversationScrollMemory.set(currentScrollKey, {
        scrollTop: messageListElement.scrollTop,
        followLatest,
        lastKnownMessageId: lastVisibleMessageId,
        pendingNewCount: 0,
      });
      updateFollowingState(currentScrollKey, followLatest);
      updateNewMessageNotice(currentScrollKey, 0);
    } else {
      updateFollowingState(currentScrollKey, current.followLatest);
      updateNewMessageNotice(currentScrollKey, current.pendingNewCount);
    }
  }, [
    currentScrollKey,
    initialLocation.mode,
    lastVisibleMessageId,
    messageListElement,
    updateFollowingState,
    updateNewMessageNotice,
  ]);

  useLayoutEffect(() => {
    if (!currentScrollKey || !messageListElement) return;
    const previous = previousLayoutRef.current;
    const currentMemory = conversationScrollMemory.get(currentScrollKey);
    const enteringConversation = previous?.key !== currentScrollKey;
    const leavingSearch = previous?.key === currentScrollKey &&
      previous.searchActive && !searchActive;

    if (!searchActive && currentMemory) {
      let pendingNewCount = currentMemory.pendingNewCount;
      if (enteringConversation || leavingSearch) {
        if (!currentMemory.followLatest) {
          pendingNewCount += appendedMessageCount(
            visibleMessages,
            currentMemory.lastKnownMessageId,
          );
        }
      } else if (previous?.lastId !== lastVisibleMessageId) {
        if (currentMemory.followLatest) {
          pendingNewCount = 0;
        } else {
          pendingNewCount += appendedMessageCount(visibleMessages, previous?.lastId);
        }
      }
      conversationScrollMemory.set(currentScrollKey, {
        ...currentMemory,
        lastKnownMessageId: lastVisibleMessageId,
        pendingNewCount,
      });
      updateNewMessageNotice(currentScrollKey, pendingNewCount);
    }

    previousLayoutRef.current = {
      key: currentScrollKey,
      firstId: firstVisibleMessageId,
      lastId: lastVisibleMessageId,
      searchActive,
    };
  }, [
    clearHistorySnapshot,
    currentScrollKey,
    firstVisibleMessageId,
    lastVisibleMessageId,
    messageListElement,
    searchActive,
    settleContentAnchorPosition,
    updateNewMessageNotice,
    visibleMessages,
    virtuosoKey,
  ]);

  useLayoutEffect(() => {
    if (!currentScrollKey || initialLocation.mode === "pending" || waitingForFirstPage) return;
    markConversationSwitch(
      matchingMessageRequest?.performanceTraceId ??
        matchingLatestRequest?.performanceTraceId ??
        matchingEntryRequest?.performanceTraceId,
      "dataReady",
      { messageCount: visibleMessages.length, blockCount: virtualItemCount },
    );
    if (virtualItemCount === 0) completePositioning();
  }, [
    completePositioning,
    currentScrollKey,
    waitingForFirstPage,
    initialLocation.mode,
    matchingEntryRequest?.performanceTraceId,
    matchingLatestRequest?.performanceTraceId,
    matchingMessageRequest?.performanceTraceId,
    virtualItemCount,
    visibleMessages.length,
  ]);

  useLayoutEffect(() => {
    if (
      !matchingLatestRequest ||
      matchingLatestRequest.requestId <= handledLatestRequestRef.current ||
      !messageListElement ||
      messageListElement !== messageListRef.current ||
      messageListElement.dataset.conversationVirtuosoKey !== virtuosoKey
    ) return;
    handledLatestRequestRef.current = matchingLatestRequest.requestId;
    jumpToLatest("auto", true, {
      preserveVisualBottom: matchingLatestRequest.preserveVisualBottom,
      publishPositioned: false,
      onSettled: () => completePositioning(true),
    });
  }, [completePositioning, jumpToLatest, matchingLatestRequest, messageListElement, virtuosoKey]);

  useLayoutEffect(() => {
    if (matchingMessageRequest?.loading &&
      matchingMessageRequest.requestId > handledMessageRequestRef.current &&
      (preparedJumpRef.current?.key !== currentScrollKey ||
        preparedJumpRef.current?.messageId !== matchingMessageRequest.messageId)) {
      captureJumpAnchor(matchingMessageRequest.messageId);
    }
  }, [captureJumpAnchor, currentScrollKey, matchingMessageRequest]);

  useLayoutEffect(() => {
    if (
      !matchingMessageRequest ||
      matchingMessageRequest.requestId <= handledMessageRequestRef.current ||
      matchingMessageRequest.loading ||
      !targetReady ||
      !messageListElement ||
      messageListElement !== messageListRef.current ||
      messageListElement.dataset.conversationVirtuosoKey !== virtuosoKey
    ) return;
    const requestId = matchingMessageRequest.requestId;
    handledMessageRequestRef.current = requestId;
    const prepared = preparedJumpRef.current;
    if (
      prepared && prepared.key === currentScrollKey &&
      prepared.messageId === matchingMessageRequest.messageId
    ) {
      preparedJumpRef.current = undefined;
    } else if (matchingMessageRequest.restoreOffset === undefined) {
      captureJumpAnchor(matchingMessageRequest.messageId);
    }
    revealTarget(
      matchingMessageRequest.messageId,
      matchingMessageRequest.behavior ?? "smooth",
      matchingMessageRequest.highlight !== false,
      matchingMessageRequest.restoreOffset === undefined ? undefined : {
        resolveTargetOffset: (target, list) => target.getBoundingClientRect().top -
          list.getBoundingClientRect().top - matchingMessageRequest.restoreOffset!,
      },
    );
  }, [
    captureJumpAnchor,
    matchingMessageRequest,
    messageListElement,
    revealTarget,
    targetReady,
    virtuosoKey,
  ]);

  useEffect(() => {
    if (!entryAnchor || initialLocation.mode !== "pending" || requestedTargetId ||
      unavailableEntryAnchor === entryMemoryIdentity) return;
    const identity = initialLocationIdentity;
    const generation = scrollControlRef.current.generation;
    let cancelled = false;
    const isCurrent = () => !cancelled && initialLocationRef.current?.identity === identity &&
      scrollControlRef.current.generation === generation && scrollControlRef.current.mode === "restoring";
    const unavailable = () => {
      if (!isCurrent()) return;
      setUnavailableEntryAnchor(entryMemoryIdentity);
      cancelled = true;
    };
    const timer = globalThis.setTimeout(unavailable, ENTRY_ANCHOR_LOAD_TIMEOUT_MS);
    // A successful fetch can still be absent from the display projection.
    // Keep the deadline until the pending viewport itself becomes ready.
    void (onLoadEntryAnchor?.(entryAnchor.messageId, isCurrent) ?? Promise.resolve(false))
      .then(loaded => { if (!loaded) unavailable(); }, unavailable);
    return () => { cancelled = true; globalThis.clearTimeout(timer); };
  }, [entryAnchor?.messageId, entryMemoryIdentity, initialLocation.mode, initialLocationIdentity,
    onLoadEntryAnchor, requestedTargetId, unavailableEntryAnchor]);

  useLayoutEffect(() => {
    if (entryMemory.memory && initialLocation.mode !== "pending") completePositioning();
  }, [completePositioning, entryMemory, initialLocation.mode]);

  // A resize or late virtual range can reach the live end without another
  // wheel event. The end of a context page is not evidence of the live end.
  useLayoutEffect(() => {
    const element = messageListRef.current;
    if (!currentScrollKey || !lastVisibleMessageId || !element || searchActive ||
      historyWindowIsContext || hasNewerMessages || positionedIdentity !== initialLocationIdentity) return;
    let retry: ReturnType<typeof globalThis.setTimeout> | undefined;
    const checkLiveEnd = () => {
      if (messageListRef.current !== element || !element.isConnected ||
        scrollControlRef.current.mode !== "detached" || pointerActiveRef.current || middleAutoScrollRef.current ||
        contentAnchorOwnerRef.current || revealTargetTokenRef.current || removalRef.current ||
        distanceFromBottom(element) > BOTTOM_WHEEL_GUARD_PX ||
        !element.querySelector(`[data-message-id="${CSS.escape(lastVisibleMessageId)}"]`)) return;
      // A missing or unmeasured departure tail must not turn a saved
      // reading anchor into a request to follow newly arrived messages.
      if (entryReadingTargetRef.current && !entryMemory.unreadTarget && entryMemory.memory?.followLatest &&
        entryMemory.memory.lastKnownMessageId !== lastVisibleMessageId) return;
      const remaining = userIntentUntilRef.current - performance.now();
      if (userScrollDirectionRef.current === "up" && remaining > 0) {
        retry ??= globalThis.setTimeout(() => {
          retry = undefined;
          checkLiveEnd();
        }, remaining + 1);
        return;
      }
      interruptControlledPositioning("following", false);
      writeMemory(currentScrollKey, element, true, 0, false);
    };
    checkLiveEndRef.current = checkLiveEnd;
    checkLiveEnd();
    return () => {
      checkLiveEndRef.current = undefined;
      globalThis.clearTimeout(retry);
    };
  }, [currentScrollKey, entryMemory, followingState, hasNewerMessages, historyWindowIsContext, initialLocationIdentity,
    interruptControlledPositioning, lastVisibleMessageId, positionedIdentity, searchActive, writeMemory]);

  useLayoutEffect(() => {
    if (
      !matchingEntryRequest ||
      matchingEntryRequest.requestId <= handledEntryRequestRef.current
    ) return;
    if (!matchingEntryRequest.serverMessageId) {
      handledEntryRequestRef.current = matchingEntryRequest.requestId;
      completePositioning();
      return;
    }
    if (
      !targetReady ||
      !messageListElement ||
      messageListElement !== messageListRef.current ||
      messageListElement.dataset.conversationVirtuosoKey !== virtuosoKey
    ) return;
    const requestId = matchingEntryRequest.requestId;
    handledEntryRequestRef.current = requestId;
    revealTarget(matchingEntryRequest.serverMessageId, "auto", false);
  }, [
    completePositioning,
    matchingEntryRequest,
    messageListElement,
    revealTarget,
    targetReady,
    virtuosoKey,
  ]);

  useLayoutEffect(() => {
    if (!searchActive || !messageListElement) return;
    completePositioning();
  }, [completePositioning, messageListElement, searchActive]);

  useLayoutEffect(() => {
    if (!currentScrollKey || searchActive) return;
    const key = currentScrollKey;
    const captureScrollState = () => {
      // Virtuoso supplies its scroller after this effect can first register.
      // Read live refs at capture time, and never replace a checkpoint with an
      // unmounted list or a still-positioning intermediate viewport.
      const element = messageListRef.current;
      const handle = virtuosoRef.current;
      if (!element?.isConnected || element.dataset.conversationVirtuosoKey !== virtuosoKey) return;
      if (positionedIdentityRef.current !== scrollControlRef.current.identity) {
        const entry = entryMemoryRef.current;
        // A new list seeds working memory before the first rows mount. A
        // cancelled entry must not turn that provisional zero into a bookmark.
        if (entry?.key === key) {
          if (entry.memory) conversationScrollMemory.set(key, entry.memory);
          else if (entry.firstEntry) conversationScrollMemory.delete(key);
        }
        return;
      }
      // A child resize or passive virtualizer correction can precede its
      // observer/RAF. Finish authorized bottom following before freezing that
      // transient displacement as a detached departure checkpoint. The normal
      // coordinator still yields to reading, navigation and active user input.
      let bottomDistance = distanceFromBottom(element);
      if (bottomDistance > BOTTOM_WHEEL_GUARD_PX && reconcileBottomViewport()) {
        bottomDistance = distanceFromBottom(element);
      }
      const current = conversationScrollMemory.get(key);
      const followLatest = current?.followLatest ??
        bottomDistance <= BOTTOM_PROXIMITY_PX;
      const anchor = visibleAnchor(element, entryReadingTargetRef.current);
      // A fast switch can leave after the cursor is shown but before the
      // head refresh confirms it. User input clears the automatic target.
      const unreadTarget = entryMemoryRef.current?.unreadTarget;
      const layout = conversationLayouts.get(key);
      const listBounds = element.getBoundingClientRect();
      const leadingSpace = conversationLeadingSpace(element);
      const nearbyAnchors = [...element.querySelectorAll<HTMLElement>("[data-message-id]")].flatMap(row => {
        const bounds = row.getBoundingClientRect();
        return row.dataset.messageId && bounds.bottom > listBounds.top + 1 && bounds.top < listBounds.bottom - 1
          ? [{ messageId: row.dataset.messageId, offset: bounds.top - listBounds.top }] : [];
      });
      const memory: ConversationScrollMemory = {
        scrollTop: element.scrollTop,
        followLatest,
        atBottom: bottomDistance <= BOTTOM_WHEEL_GUARD_PX,
        lastKnownMessageId: layout?.lastMessageId,
        lastKnownRenderKey: visibleMessagesRef.current.at(-1)?.renderKey,
        pendingNewCount: followLatest ? 0 : (current?.pendingNewCount ?? 0),
        anchorMessageId: anchor?.messageId,
        anchorOffset: anchor?.offset,
        anchorSentAt: visibleMessagesRef.current.find(message => message.id === anchor?.messageId)?.sentAt,
        nearbyAnchors,
        leadingSpace,
        hadPinnedBanner: Boolean(element.closest(".message-list-shell.has-pinned-message-banner")),
        clampedUnread: Boolean(unreadTarget && entryReadingTargetRef.current === unreadTarget &&
          anchor?.messageId === unreadTarget && bottomDistance <= BOTTOM_WHEEL_GUARD_PX),
      };
      conversationScrollMemory.set(key, memory);
      const viewportWidth = element.clientWidth;
      const capturedGeometryKey = measuredGeometryKeyRef.current;
      const capturedMessages = visibleMessagesRef.current.map(message => new WeakRef(message));
      handle?.getState((state) => {
        if (conversationScrollMemory.get(key) !== memory) return;
        conversationVirtuosoSnapshots.delete(key);
        conversationVirtuosoSnapshots.set(key, {
          state,
          firstMessageId: layout?.firstMessageId,
          lastMessageId: layout?.lastMessageId,
          virtualItemCount: layout?.virtualItemCount ?? 0,
          messageItemIndexes: layout?.messageItemIndexes,
          viewportWidth,
          geometryKey: capturedGeometryKey,
          messages: capturedMessages,
        });
        // Eviction only drops an acceleration cache; durable reading memory
        // remains independent and is restored through the ordinary anchor path.
        if (conversationVirtuosoSnapshots.size > 32) {
          conversationVirtuosoSnapshots.delete(conversationVirtuosoSnapshots.keys().next().value!);
        }
      });
    };
    const unregisterCapture = registerConversationScrollStateCapture(captureScrollState);
    return () => {
      unregisterCapture();
      captureScrollState();
    };
  }, [currentScrollKey, reconcileBottomViewport, searchActive, virtuosoKey]);

  useEffect(() => () => {
    if (historyLoadFrameRef.current !== undefined) cancelAnimationFrame(historyLoadFrameRef.current);
    if (userScrollMemoryFrameRef.current !== undefined) cancelAnimationFrame(userScrollMemoryFrameRef.current);
    if (historyRestoreFrameRef.current !== undefined) cancelAnimationFrame(historyRestoreFrameRef.current);
    if (bottomFrameRef.current !== undefined) cancelAnimationFrame(bottomFrameRef.current);
    bottomPinRequestRef.current = undefined;
    if (anchorFrameRef.current !== undefined) cancelAnimationFrame(anchorFrameRef.current);
    if (contentAnchorFrameRef.current !== undefined) {
      cancelAnimationFrame(contentAnchorFrameRef.current);
    }
    if (positioningAnchorFrameRef.current !== undefined) {
      cancelAnimationFrame(positioningAnchorFrameRef.current);
    }
    if (positioningFrameRef.current !== undefined) cancelAnimationFrame(positioningFrameRef.current);
    positioningIdentityRef.current = undefined;
    removeConversationJumpSnapshot(jumpSnapshotRef.current?.snapshot);
    jumpSnapshotRef.current = undefined;
    clearHistorySnapshot();
    if (smoothScrollFrameRef.current !== undefined) cancelAnimationFrame(smoothScrollFrameRef.current);
    if (highlightTimerRef.current) globalThis.clearTimeout(highlightTimerRef.current);
  }, [clearHistorySnapshot]);

  const onTotalListHeightChanged = useCallback(() => {
    conversationTraceFor(messageListRef.current)?.record(traceKind.totalHeight);
    if (removalRef.current) { removalRef.current.refresh(); return; }
    if (!currentScrollKey || searchActive) return;
    if (performance.now() < smoothScrollUntilRef.current) return;
    // The prepend transaction owns anchor correction until its settlement
    // callback. Letting this generic signal schedule another RAF can make the
    // same list receive two competing scrollTop writes during remeasurement.
    const owner = contentAnchorOwnerRef.current;
    if (owner && owner.generation === scrollControlRef.current.generation) {
      const element = messageListRef.current;
      if (element && element.dataset.conversationVirtuosoKey === owner.key) {
        restoreAnchor(element, owner.messageId, owner.offset, owner.reading);
      }
      return;
    }
    const memory = conversationScrollMemory.get(currentScrollKey);
    const control = scrollControlRef.current;
    const list = messageListRef.current;
    if (list && reconcileReadingPosition(list, pointerActiveRef.current || middleAutoScrollRef.current ||
      performance.now() <= userIntentUntilRef.current)) return;
    if (control.mode === "restoring" && entryMemoryRef.current?.fitBoundary &&
      !entryMemoryRef.current.tailState) return;
    if (
      memory?.followLatest !== false &&
      (control.mode === "following" ||
        (control.mode === "restoring" && initialLocationRef.current?.mode === "bottom"))
    ) {
      scheduleBottomPin(undefined, "track");
      return;
    }
    if (
      control.mode === "navigating" ||
      !memory?.anchorMessageId ||
      memory.anchorOffset === undefined ||
      revealTargetTokenRef.current !== undefined ||
      pointerActiveRef.current ||
      middleAutoScrollRef.current ||
      performance.now() <= userIntentUntilRef.current ||
      anchorFrameRef.current !== undefined
    ) return;
    const element = messageListRef.current;
    if (!element) return;
    // Virtuoso reports measured geometry before paint. Deferring this correction
    // to another RAF exposes one frame of a resized image or virtual row.
    const checkpoint = readingMemoryRef.current;
    restoreAnchor(element, memory.anchorMessageId, memory.anchorOffset,
      checkpoint?.key === virtuosoKey && checkpoint.generation === control.generation ? checkpoint.reading : undefined);
  }, [currentScrollKey, reconcileReadingPosition, restoreAnchor, scheduleBottomPin, searchActive, virtuosoKey]);

  const onInitialRangeChanged = useCallback(() => {
    markConversationSwitch(
      matchingMessageRequest?.performanceTraceId ??
        matchingLatestRequest?.performanceTraceId ??
        matchingEntryRequest?.performanceTraceId,
      "virtuosoRange",
      { messageCount: visibleMessagesRef.current.length, blockCount: virtualItemCountRef.current },
    );
    completePositioning();
  }, [
    completePositioning,
    matchingEntryRequest?.performanceTraceId,
    matchingLatestRequest?.performanceTraceId,
    matchingMessageRequest?.performanceTraceId,
  ]);

  const onInitialAtBottomStateChange = useCallback((atBottom: boolean) => {
    if (!atBottom || !currentScrollKey) return;
    const current = conversationScrollMemory.get(currentScrollKey);
    if (current?.followLatest) {
      updateFollowingState(currentScrollKey, true);
      completePositioning();
    } else checkLiveEndRef.current?.();
  }, [completePositioning, currentScrollKey, updateFollowingState]);

  useEffect(() => {
    if (!messageListElement) return;
    const preventBottomOverscroll = (event: WheelEvent) => {
      if (event.deltaY > 0 && !hasNewerMessages && distanceFromBottom(messageListElement) <= BOTTOM_WHEEL_GUARD_PX) {
        event.preventDefault();
      }
    };
    messageListElement.addEventListener("wheel", preventBottomOverscroll, { passive: false });
    return () => messageListElement.removeEventListener("wheel", preventBottomOverscroll);
  }, [hasNewerMessages, messageListElement]);

  const onWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (event.deltaY !== 0) cancelRemovalMotion();
    const element = event.currentTarget;
    const rawDistance = distanceFromBottom(element);
    if (event.deltaY > 0 && hasNewerMessages && onLoadNewer && !historyLoading &&
      rawDistance <= historyTriggerDistance(element)) void onLoadNewer();
    if (event.deltaY !== 0) {
      entryReadingTargetRef.current = undefined;
      userInputSequenceRef.current++;
      anchorCorrectionUntilRef.current = 0;
      setHighlightedMessage(undefined);
      middleAutoScrollRef.current = false;
      trustedMiddleAutoScrollRef.current = false;
      userScrollDirectionRef.current = event.deltaY < 0 ? "up" : "down";
      if (
        event.deltaY < 0 &&
        !historyLoading &&
        historyLoadFrameRef.current === undefined &&
        historyLoadKeyRef.current !== currentScrollKey
      ) olderLoadArmedRef.current = true;
      userIntentUntilRef.current = performance.now() + 320;
      if (event.nativeEvent.isTrusted) trustedUserIntentUntilRef.current = performance.now() + 320;
    }
    if (event.deltaY > 0 && rawDistance <= BOTTOM_WHEEL_GUARD_PX && !hasNewerMessages) {
      event.preventDefault();
      if (currentScrollKey) {
        adoptUserScrollMode("following");
        const memory = conversationScrollMemory.get(currentScrollKey);
        if (memory?.followLatest !== true || memory.pendingNewCount !== 0) {
          writeMemory(currentScrollKey, element, true, 0, false);
        }
        publishJumpHistory(currentScrollKey, []);
      }
      return;
    }
    if (event.deltaY !== 0) {
      const readingOwner = contentAnchorOwnerRef.current;
      if (event.deltaY < 0 && readingOwner?.preserveUserMotion &&
        readingOwner.generation === scrollControlRef.current.generation &&
        readingOwner.key === element.dataset.conversationVirtuosoKey) {
        clearHistorySnapshot();
        return;
      }
      if (contentAnchorFrameRef.current !== undefined) {
        cancelAnimationFrame(contentAnchorFrameRef.current);
        contentAnchorFrameRef.current = undefined;
      }
      contentAnchorOwnerRef.current = undefined;
      clearHistorySnapshot();
      if (event.deltaY < 0) stopFollowingLatest();
      else {
        const followLatest = currentScrollKey
          ? conversationScrollMemory.get(currentScrollKey)?.followLatest !== false
          : false;
        adoptUserScrollMode(followLatest ? "following" : "detached");
      }
      // Short histories cannot emit a scroll event at the top. Input must
      // still request a page, without treating entry/measurement as input.
      if (event.deltaY < 0 && element.scrollHeight <= element.clientHeight + 1) scheduleOlderLoad();
    }
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    cancelRemovalMotion();
    anchorCorrectionUntilRef.current = 0;
    const wasMiddleAutoScrolling = middleAutoScrollRef.current;
    middleAutoScrollRef.current = false;
    trustedMiddleAutoScrollRef.current = false;
    if (event.pointerType === "mouse" && event.button > 1) return;
    const interactiveTarget = event.target instanceof Element && event.target.closest(
      "a, button, input, textarea, select, video, audio, [role='button']",
    );
    interactivePointerRef.current = Boolean(interactiveTarget);
    if (
      event.pointerType === "mouse" &&
      event.button === 1 &&
      !interactiveTarget
    ) {
      const active = document.activeElement;
      const editable = active instanceof HTMLTextAreaElement ||
        (active instanceof HTMLInputElement &&
          !["checkbox", "radio", "range", "file"].includes(active.type)) ||
        (active instanceof HTMLElement && active.isContentEditable);
      const listElement = event.currentTarget;
      middleFocusRestoreRef.current = editable ? active : null;
      if (middleFocusRestoreFrameRef.current !== undefined) {
        cancelAnimationFrame(middleFocusRestoreFrameRef.current);
      }
      middleFocusRestoreFrameRef.current = requestAnimationFrame(() => {
        middleFocusRestoreFrameRef.current = undefined;
        const target = middleFocusRestoreRef.current;
        const current = document.activeElement;
        if (
          !target?.isConnected ||
          (current !== listElement &&
            current !== document.body &&
            current !== document.documentElement)
        ) return;
        target.focus({ preventScroll: true });
        middleFocusRestoreRef.current = null;
      });
    } else {
      middleFocusRestoreRef.current = null;
    }
    if (
      event.pointerType === "mouse" &&
      event.button === 1 &&
      !wasMiddleAutoScrolling &&
      !interactiveTarget
    ) {
      middleAutoScrollRef.current = true;
      trustedMiddleAutoScrollRef.current = event.nativeEvent.isTrusted;
    }
    pointerActiveRef.current = true;
    pointerScrolledRef.current = false;
    resumeBottomPinOnReleaseRef.current = wasMiddleAutoScrolling ||
      bottomPinRequestRef.current !== undefined;
    trustedPointerActiveRef.current = event.nativeEvent.isTrusted;
    userScrollDirectionRef.current = undefined;
    userScrollTopRef.current = event.currentTarget.scrollTop;
    userIntentUntilRef.current = performance.now() + 320;
  };

  const releasePointerControl = useCallback(() => {
    if (!pointerActiveRef.current) return;
    const trustedPointer = trustedPointerActiveRef.current;
    const pointerScrolled = pointerScrolledRef.current;
    const resumeBottomPin = resumeBottomPinOnReleaseRef.current;
    pointerActiveRef.current = false;
    interactivePointerRef.current = false;
    pointerScrolledRef.current = false;
    resumeBottomPinOnReleaseRef.current = false;
    trustedPointerActiveRef.current = false;
    userIntentUntilRef.current = performance.now() + 320;
    if (trustedPointer) trustedUserIntentUntilRef.current = performance.now() + 320;
    if (
      !middleAutoScrollRef.current &&
      (pointerScrolled || resumeBottomPin) &&
      currentScrollKey &&
      conversationScrollMemory.get(currentScrollKey)?.followLatest
    ) {
      scheduleBottomPin();
    } else checkLiveEndRef.current?.();
  }, [currentScrollKey, scheduleBottomPin]);

  useEffect(() => {
    const stopMiddleAutoScrollOutside = (event: PointerEvent) => {
      if (!middleAutoScrollRef.current) return;
      const target = event.target instanceof Node ? event.target : null;
      if (target && messageListRef.current?.contains(target)) return;
      middleAutoScrollRef.current = false;
      trustedMiddleAutoScrollRef.current = false;
      if (currentScrollKey && conversationScrollMemory.get(currentScrollKey)?.followLatest) {
        scheduleBottomPin();
      }
    };
    globalThis.addEventListener("pointerdown", stopMiddleAutoScrollOutside, true);
    globalThis.addEventListener("pointerup", releasePointerControl, true);
    globalThis.addEventListener("pointercancel", releasePointerControl, true);
    globalThis.addEventListener("mouseup", releasePointerControl, true);
    const releaseWindowControl = () => {
      middleAutoScrollRef.current = false;
      trustedMiddleAutoScrollRef.current = false;
      releasePointerControl();
    };
    globalThis.addEventListener("blur", releaseWindowControl);
    return () => {
      globalThis.removeEventListener("pointerdown", stopMiddleAutoScrollOutside, true);
      globalThis.removeEventListener("pointerup", releasePointerControl, true);
      globalThis.removeEventListener("pointercancel", releasePointerControl, true);
      globalThis.removeEventListener("mouseup", releasePointerControl, true);
      globalThis.removeEventListener("blur", releaseWindowControl);
    };
  }, [currentScrollKey, releasePointerControl, scheduleBottomPin]);

  const onPointerUp = releasePointerControl;
  const onPointerCancel = useCallback(() => {
    middleAutoScrollRef.current = false;
    trustedMiddleAutoScrollRef.current = false;
    releasePointerControl();
  }, [releasePointerControl]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (["End", "Home", "ArrowUp", "ArrowDown", "PageUp", "PageDown", " "].includes(event.key)) {
      entryReadingTargetRef.current = undefined;
      userInputSequenceRef.current++;
      cancelRemovalMotion();
    }
    anchorCorrectionUntilRef.current = 0;
    setHighlightedMessage(undefined);
    middleAutoScrollRef.current = false;
    trustedMiddleAutoScrollRef.current = false;
    if (event.nativeEvent.isTrusted) trustedUserIntentUntilRef.current = performance.now() + 320;
    if (event.key === "End") {
      userScrollDirectionRef.current = "down";
      if (onLatestWindow?.()) {
        event.preventDefault();
        if (currentScrollKey) publishJumpHistory(currentScrollKey, []);
        return;
      }
      if (currentScrollKey) {
        adoptUserScrollMode("following");
        event.currentTarget.style.removeProperty("--conversation-entry-start-space");
        writeMemory(currentScrollKey, event.currentTarget, true, 0, false);
        scheduleBottomPin(undefined, "track");
        publishJumpHistory(currentScrollKey, []);
      }
      userIntentUntilRef.current = performance.now() + 320;
      return;
    }
    if (["ArrowUp", "PageUp", "Home"].includes(event.key)) {
      userScrollDirectionRef.current = "up";
      if (
        !historyLoading &&
        historyLoadFrameRef.current === undefined &&
        historyLoadKeyRef.current !== currentScrollKey
      ) olderLoadArmedRef.current = true;
      userIntentUntilRef.current = performance.now() + 320;
      stopFollowingLatest();
      if (event.currentTarget.scrollHeight <= event.currentTarget.clientHeight + 1) scheduleOlderLoad();
    } else if (["ArrowDown", "PageDown", " "].includes(event.key)) {
      if (hasNewerMessages && onLoadNewer && !historyLoading &&
        distanceFromBottom(event.currentTarget) <= historyTriggerDistance(event.currentTarget)) void onLoadNewer();
      userScrollDirectionRef.current = "down";
      userIntentUntilRef.current = performance.now() + 320;
      const followLatest = currentScrollKey
        ? conversationScrollMemory.get(currentScrollKey)?.followLatest !== false
        : false;
      adoptUserScrollMode(followLatest ? "following" : "detached");
    }
  };

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    if (!currentScrollKey || searchActive) return;
    const current = conversationScrollMemory.get(currentScrollKey);
    const middleAutoScroll = middleAutoScrollRef.current;
    const pointerInitiated = (
      pointerActiveRef.current && !interactivePointerRef.current
    ) || middleAutoScroll;
    const timedIntent = !pointerInitiated &&
      userScrollDirectionRef.current !== undefined &&
      performance.now() <= userIntentUntilRef.current;
    const userInitiated = pointerInitiated || timedIntent;
    if (!userInitiated) {
      const control = scrollControlRef.current;
      const pendingRequest = bottomPinRequestRef.current;
      const followsLatest = current?.followLatest !== false && (
        control.mode === "following" ||
        (control.mode === "restoring" && initialLocationRef.current?.mode === "bottom")
      );
      if (
        followsLatest &&
        distanceFromBottom(element) > BOTTOM_WHEEL_GUARD_PX &&
        (!pendingRequest || (pendingRequest.identity === control.identity &&
          pendingRequest.generation === control.generation && pendingRequest.mode !== "settle"))
      ) {
        // After reveal a passive correction must be undone before paint.
        // Waiting for quiet frames here exposes the displaced viewport.
        scheduleBottomPin(undefined, "track");
      }
      if (control.mode === "detached" && !contentAnchorOwnerRef.current && !revealTargetTokenRef.current) {
        // Record the final native/virtual scroll position as well as wheel
        // events. A later image resize must preserve the currently visible pixels.
        reconcileReadingPosition(element, false);
        writeMemory(currentScrollKey, element, false, current?.pendingNewCount ?? 0, true, false);
        checkLiveEndRef.current?.();
      }
      return;
    }
    const readingOwner = contentAnchorOwnerRef.current;
    if (!pointerInitiated && readingOwner) {
      if (readingOwner.preserveUserMotion && userScrollDirectionRef.current === "up") {
        restoreMountedAnchor(element, readingOwner.messageId, readingOwner.offset, readingOwner.reading);
      }
      return;
    }
    if (!pointerInitiated && scrollControlRef.current.mode === "detached" &&
      performance.now() <= anchorCorrectionUntilRef.current) {
      writeMemory(currentScrollKey, element, false, current?.pendingNewCount ?? 0, true, false);
      return;
    }
    reconcileReadingPosition(element, true);
    const bottomDistance = distanceFromBottom(element);
    const previousScrollTop = userScrollTopRef.current;
    const measuredDirection = previousScrollTop === undefined
      ? undefined
      : element.scrollTop < previousScrollTop - 0.5
        ? "up"
        : element.scrollTop > previousScrollTop + 0.5
          ? "down"
          : undefined;
    userScrollTopRef.current = element.scrollTop;
    const direction = timedIntent ? userScrollDirectionRef.current ?? measuredDirection : measuredDirection;
    const { atBottom, followLatest } = conversationFollowIntent(
      current?.followLatest, bottomDistance, hasNewerMessages, direction, pointerInitiated,
    );
    if (pointerInitiated && measuredDirection) {
      entryReadingTargetRef.current = undefined;
      setHighlightedMessage(undefined);
      if (pointerActiveRef.current) pointerScrolledRef.current = true;
      if (contentAnchorFrameRef.current !== undefined) {
        cancelAnimationFrame(contentAnchorFrameRef.current);
        contentAnchorFrameRef.current = undefined;
      }
      contentAnchorOwnerRef.current = undefined;
      clearHistorySnapshot();
    }
    if (direction === "up" && pointerInitiated) {
      if (
        !historyLoading &&
        historyLoadFrameRef.current === undefined &&
        historyLoadKeyRef.current !== currentScrollKey
      ) olderLoadArmedRef.current = true;
    } else if (direction === "down") {
      olderLoadArmedRef.current = false;
    }
    const trustedUserInitiated = trustedPointerActiveRef.current ||
      (middleAutoScroll && trustedMiddleAutoScrollRef.current) ||
      performance.now() <= trustedUserIntentUntilRef.current;
    if (direction && trustedUserInitiated) onUserScroll?.({ element, direction, atBottom });
    let control = scrollControlRef.current;
    if (control.mode === "restoring" || control.mode === "navigating") {
      interruptControlledPositioning(atBottom ? "following" : "detached");
      control = scrollControlRef.current;
    }
    control.mode = followLatest ? "following" : "detached";
    writeMemory(
      currentScrollKey,
      element,
      followLatest,
      current?.pendingNewCount ?? 0,
      !followLatest,
    );
    if (!followLatest) {
      userScrollMemoryStableRef.current = { top: element.scrollTop, frames: 0 };
      if (userScrollMemoryFrameRef.current === undefined) {
        const captureAfterScrollSettles = () => {
          userScrollMemoryFrameRef.current = undefined;
          const stable = userScrollMemoryStableRef.current;
          const latest = conversationScrollMemory.get(currentScrollKey);
          if (scrollControlRef.current.mode !== "detached" || latest?.followLatest !== false ||
            contentAnchorOwnerRef.current || revealTargetTokenRef.current) return;
          if (!stable || Math.abs(element.scrollTop - stable.top) > 0.5) {
            userScrollMemoryStableRef.current = { top: element.scrollTop, frames: 0 };
          } else stable.frames += 1;
          if ((userScrollMemoryStableRef.current?.frames ?? 0) >= 2) {
            writeMemory(currentScrollKey, element, false, latest?.pendingNewCount ?? 0, true);
          } else userScrollMemoryFrameRef.current = requestAnimationFrame(captureAfterScrollSettles);
        };
        userScrollMemoryFrameRef.current = requestAnimationFrame(captureAfterScrollSettles);
      }
    }
    if (followLatest && !atBottom) scheduleBottomPin();
    if (atBottom && followLatest) publishJumpHistory(currentScrollKey, []);
    if (
      element.scrollTop <= historyTriggerDistance(element) &&
      userInitiated &&
      olderLoadArmedRef.current &&
      hasOlderMessages &&
      !historyLoading
    ) {
      scheduleOlderLoad();
    }
    if (hasNewerMessages && onLoadNewer && userInitiated && direction === "down" &&
      distanceFromBottom(element) <= historyTriggerDistance(element) && !historyLoading) {
      void onLoadNewer();
    }
  };

  const previousLayout = previousLayoutRef.current;
  const appendMountMessageId = currentScrollKey && !searchActive && lastVisibleMessageId &&
    previousLayout?.key === currentScrollKey &&
    previousLayout.lastId !== lastVisibleMessageId &&
    appendedMessageCount(visibleMessages, previousLayout.lastId) > 0 &&
    conversationScrollMemory.get(currentScrollKey)?.followLatest !== false
    ? lastVisibleMessageId
    : undefined;

  return {
    messageListRef,
    messageListElement,
    setMessageListRef,
    virtuosoRef,
    currentScrollKey,
    hadPinnedBanner: entryMemory.memory?.hadPinnedBanner,
    positioning: Boolean(
      currentScrollKey && (
        positionedIdentity !== initialLocationIdentity ||
        (messageCount > 0 && !hasRenderedRows)
      )
    ),
    // Keep an already visible list under its existing jump/scroll owner.
    // Only entry into a new view waits on the blank loading canvas.
    hideUnpositionedEntry: positionedIdentity !== initialLocationIdentity &&
      (Boolean(matchingEntryRequest) || !positionedIdentity?.startsWith(`${currentScrollKey}:`)),
    messageProjection,
    waitingForEntryTarget,
    captureViewportBeforeUpdate,
    virtuosoKey,
    initialTopMostItemIndex,
    initialAlignToBottom,
    virtuosoFirstItemIndex,
    restoreStateFrom,
    highlightedMessageId: highlightedMessage && highlightedMessage.key === currentScrollKey
      ? highlightedMessage.messageId
      : undefined,
    newMessageNotice,
    awayFromLatest: Boolean(
      currentScrollKey &&
      positionedIdentity === initialLocationIdentity &&
      followingState?.key === currentScrollKey &&
      !followingState.followLatest
    ),
    jumpHistoryCount: jumpHistoryState && jumpHistoryState.key === currentScrollKey
      ? jumpHistoryState.count
      : 0,
    rememberJumpOrigin: captureJumpAnchor,
    returnFromJump,
    jumpToLatest,
    pinFollowingMessageMount,
    appendMountMessageId,
    revealAttentionMessage,
    collapseExpandedQuote,
    expandCollapsedQuote,
    reconcileBottomViewport,
    onListLayoutCommitted,
    onTotalListHeightChanged,
    onInitialRangeChanged,
    onInitialAtBottomStateChange,
    messageListHandlers: {
      onWheel,
      onPointerDown,
      onPointerUp,
      onPointerCancel,
      onContextMenu: releasePointerControl,
      onKeyDown,
      onScroll,
    },
  };
};
