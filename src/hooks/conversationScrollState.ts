import type { StateSnapshot } from "react-virtuoso";
import type { Message } from "../telegram/types";
import type { AppPreferences } from "../store/preferencesStore";

export interface ConversationScrollMemory {
  scrollTop: number;
  followLatest: boolean;
  lastKnownMessageId?: string;
  lastKnownRenderKey?: string;
  pendingNewCount: number;
  anchorMessageId?: string;
  anchorOffset?: number;
  atBottom?: boolean;
  anchorSentAt?: string;
  nearbyAnchors?: readonly { messageId: string; offset: number }[];
  leadingSpace?: number;
  hadPinnedBanner?: boolean;
  clampedUnread?: boolean;
}

// A send acknowledgement may replace the last ID while the chat is closed.
// Only the store's preserved render key proves this is the same boundary.
export const resolveConversationTailMemory = (
  memory: ConversationScrollMemory | undefined, messages: readonly Message[],
) => {
  if (!memory?.lastKnownMessageId || !memory.followLatest || memory.atBottom !== true ||
    memory.lastKnownMessageId === messages.at(-1)?.id) return memory;
  const key = memory.lastKnownRenderKey ?? memory.lastKnownMessageId;
  const replacement = messages.find(message => message.renderKey === key);
  if (!replacement || replacement.id === memory.lastKnownMessageId) return memory;
  return { ...memory, lastKnownMessageId: replacement.id,
    anchorMessageId: memory.anchorMessageId === memory.lastKnownMessageId ? replacement.id : memory.anchorMessageId };
};

/** A following viewport and a saved reading position have different lifetimes. */
export const restoreConversationBottom = (
  memory: ConversationScrollMemory | undefined,
  messages: readonly Message[],
) => !memory || (memory.followLatest && memory.atBottom !== false &&
  memory.lastKnownMessageId === messages.at(-1)?.id);

export const conversationEntryTail = (
  memory: ConversationScrollMemory | undefined,
  messages: readonly Message[],
) => {
  if (!memory?.followLatest || memory.atBottom !== true || !memory.anchorMessageId ||
    !messages.some(message => message.id === memory.anchorMessageId)) return undefined;
  const boundary = messages.findIndex(message => message.id === memory.lastKnownMessageId);
  return boundary >= 0 && boundary < messages.length - 1 ? messages.slice(boundary) : undefined;
};

export const conversationEntryTailFits = (element: HTMLElement, tail: readonly Message[]) => {
  if (tail.length < 2) return false;
  const viewport = element.getBoundingClientRect();
  let top = Infinity;
  let bottom = -Infinity;
  // Every arrival must be measured, including album captions and the footer.
  // A virtual estimate or an image whose final ratio is unknown cannot prove fit.
  for (const message of tail) {
    const row = element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(message.id)}"]`);
    if (!row || row.querySelector(".photo-preview:not(.has-media-ratio)")) return false;
    if (message.content.kind === "rich" && (!message.content.isFull ||
      row.querySelector(".rich-media-placeholder") ||
      [...row.querySelectorAll<HTMLImageElement>(".rich-media-visual img")].some(image => !image.complete || !image.naturalWidth) ||
      [...row.querySelectorAll<HTMLVideoElement>(".rich-media-visual video")].some(video => !video.videoWidth))) return false;
    const bounds = (row.closest<HTMLElement>(".media-album") ?? row).getBoundingClientRect();
    if (bounds.height <= 0) return false;
    top = Math.min(top, bounds.top);
    bottom = Math.max(bottom, bounds.bottom);
    if (bottom - top > viewport.height - 1) return false;
  }
  const end = element.querySelector(".message-list-end-sentinel")?.getBoundingClientRect();
  return Boolean(end && Math.max(end.bottom, bottom) - top <= viewport.height - 1);
};

export const resolveConversationReadingAnchor = (
  memory: ConversationScrollMemory | undefined,
  messages: readonly Message[],
  unavailable = false,
) => {
  if (!memory?.anchorMessageId) return undefined;
  const anchor = { messageId: memory.anchorMessageId, offset: memory.anchorOffset ?? 0 };
  if (!unavailable || messages.some(message => message.id === anchor.messageId)) return anchor;
  const ids = new Set(messages.map(message => message.id));
  const neighbor = memory.nearbyAnchors?.find(candidate => ids.has(candidate.messageId));
  if (neighbor) return neighbor;
  // If the whole saved viewport was deleted, prefer the next chronological
  // message, then the closest predecessor. Never interpret absence as latest.
  const nearest = memory.anchorSentAt
    ? messages.find(message => message.sentAt >= memory.anchorSentAt!) ?? messages.at(-1)
    : messages[0];
  return nearest ? { messageId: nearest.id, offset: anchor.offset } : undefined;
};

export interface ConversationLayoutSnapshot {
  key?: string;
  firstId?: string;
  lastId?: string;
  searchActive: boolean;
}

export interface PendingHistoryRestore {
  key: string;
  previousFirstId?: string;
  anchorMessageId: string;
  anchorOffset: number;
  startedAt: number;
  beforeCount: number;
}

export interface InitialLocation {
  identity: string;
  location: import("react-virtuoso").IndexLocationWithAlign | number;
  mode: "empty" | "bottom" | "anchor" | "search" | "pending";
  targetMessageId?: string;
  targetOffset?: number;
}

interface EntryOptions {
  identity: string;
  indexes: ReadonlyMap<string, number>;
  virtualItemCount: number;
  searchActive: boolean;
  bottom: boolean;
  requestedTargetId?: string;
  anchor?: { messageId: string; offset: number };
  fitBoundary?: string;
}

export const conversationEntryLocation = ({
  identity, indexes, virtualItemCount, searchActive, bottom, requestedTargetId, anchor, fitBoundary,
}: EntryOptions): InitialLocation => {
  const targetIndex = requestedTargetId ? indexes.get(requestedTargetId) : undefined;
  const storedIndex = anchor && indexes.get(anchor.messageId);
  if ((requestedTargetId && targetIndex === undefined) || (anchor && storedIndex === undefined)) {
    return { identity, mode: "pending", location: 0, targetMessageId: requestedTargetId ?? anchor?.messageId };
  }
  if (!virtualItemCount) return { identity, mode: "empty", location: 0 };
  if (searchActive) return { identity, mode: "search", location: 0 };
  if (targetIndex !== undefined) {
    return { identity, mode: "anchor", targetMessageId: requestedTargetId,
      location: { index: targetIndex, align: "center", behavior: "auto" } };
  }
  if (bottom) return { identity, mode: "bottom", location: { index: "LAST", align: "end", behavior: "auto" } };
  // An unavailable reading anchor is not a request to skip to latest.
  if (!anchor || storedIndex === undefined) return { identity, mode: "anchor", location: 0 };
  const boundaryIndex = fitBoundary ? indexes.get(fitBoundary) : undefined;
  const offset = boundaryIndex === undefined ? anchor.offset : 0;
  return {
    identity, mode: "anchor", targetMessageId: boundaryIndex === undefined ? anchor.messageId : fitBoundary,
    targetOffset: offset,
    location: { index: boundaryIndex ?? storedIndex, align: "start", offset: boundaryIndex === undefined ? -offset : 0, behavior: "auto" },
  };
};

export type EntryTailState = "pinning" | "restoring";

// Recheck after pinning while the viewport is still hidden. Once we fall back
// to the saved anchor, a late resize cannot reopen the decision.
export const entryTailAction = (state: EntryTailState | undefined, fits: boolean) => {
  if (state === "restoring") return "publish";
  if (!fits) return "restore";
  return state === "pinning" ? "publish" : "pin";
};

export const BOTTOM_PROXIMITY_PX = 32;
// Only absorb rounding at the raw scroll maximum, including the end sentinel.
export const BOTTOM_WHEEL_GUARD_PX = 1;

export const conversationFollowIntent = (
  wasFollowing: boolean | undefined,
  bottomDistance: number,
  hasNewerMessages: boolean,
  direction: "up" | "down" | undefined,
  pointerInitiated: boolean,
) => {
  const atBottom = !hasNewerMessages && bottomDistance <= BOTTOM_PROXIMITY_PX;
  // A detached reader must reach the actual end to resume following.
  const followLatest = (atBottom && direction !== "up" && (
    wasFollowing !== false || bottomDistance <= BOTTOM_WHEEL_GUARD_PX
  )) || (!pointerInitiated && direction === "down" && wasFollowing === true);
  return { atBottom, followLatest };
};

export const conversationScrollMemory = new Map<string, ConversationScrollMemory>();
export const conversationVirtuosoSnapshots = new Map<string, {
  state: StateSnapshot;
  firstMessageId?: string;
  lastMessageId?: string;
  virtualItemCount: number;
  messageItemIndexes?: ReadonlyMap<string, number>;
  viewportWidth?: number;
  geometryKey?: string;
  messages?: readonly WeakRef<Message>[];
}>();
export const conversationLayouts = new Map<string, {
  firstMessageId?: string;
  lastMessageId?: string;
  virtualItemCount: number;
  messageItemIndexes?: ReadonlyMap<string, number>;
}>();

/** Equal row counts do not imply equal partitions or message order. */
export const matchesVirtualMessageLayout = (
  previous: ReadonlyMap<string, number> | undefined,
  current: ReadonlyMap<string, number>,
) => {
  if (!previous || previous.size !== current.size) return false;
  const entries = previous.entries();
  for (const [id, index] of current) {
    const old = entries.next().value;
    if (!old || old[0] !== id || old[1] !== index) return false;
  }
  return true;
};

/** Position/partition equality cannot validate heights after an edit, reaction,
 * or file update received while the conversation was unmounted. */
export const matchesMeasuredMessages = (previous: readonly WeakRef<Message>[] | undefined, current: readonly Message[]) =>
  Boolean(previous && previous.length === current.length && previous.every((message, index) => message.deref() === current[index]));

export const conversationGeometryKey = (preferences: Pick<AppPreferences,
  "chatFontSize" | "interfaceScale" | "messageGroupSpacing" | "messageRowSpacing" | "messageBubblePadding" | "quoteCollapseLines"
>) => [preferences.chatFontSize, preferences.interfaceScale, preferences.messageGroupSpacing,
  preferences.messageRowSpacing, preferences.messageBubblePadding, preferences.quoteCollapseLines].join(":");

const VIRTUAL_ITEM_INDEX_BASE = 1_000_000;

interface ConversationVirtualIndexState {
  firstItemIndex: number;
  blockIds: readonly string[];
}

const conversationVirtualIndexes = new Map<string, ConversationVirtualIndexState>();

// firstItemIndex shifts Virtuoso's entire size cache. Only a complete prefix
// insertion/removal has that meaning; a viewport anchor cannot determine it.
export const resolveConversationVirtualIndex = (
  key: string,
  blockIds: readonly string[],
  options: { commit?: boolean } = {},
) => {
  const previous = conversationVirtualIndexes.get(key);
  if (previous?.blockIds === blockIds) return previous.firstItemIndex;

  let firstItemIndex = previous?.firstItemIndex ?? VIRTUAL_ITEM_INDEX_BASE;
  if (previous && previous.blockIds.length > 0 && blockIds.length > 0) {
    const delta = blockIds.length - previous.blockIds.length;
    const prepended = delta > 0 && previous.blockIds.every((id, index) => blockIds[index + delta] === id);
    const removedPrefix = delta < 0 && blockIds.every((id, index) => previous.blockIds[index - delta] === id);
    if (prepended || removedPrefix) firstItemIndex -= delta;
    // Interior edits, repartitioning and window replacement keep the cache
    // origin. Mounted rows remeasure in place; the viewport transaction owns
    // bottom/reading-position correction, including mixed head/tail changes.
  }
  firstItemIndex = Math.max(0, firstItemIndex);
  if (options.commit !== false) commitConversationVirtualIndex(key, firstItemIndex, blockIds);
  return firstItemIndex;
};

export const commitConversationVirtualIndex = (
  key: string,
  firstItemIndex: number,
  blockIds: readonly string[],
) => conversationVirtualIndexes.set(key, { firstItemIndex, blockIds });

let activeConversationScrollStateCapture: (() => void) | undefined;

export const registerConversationScrollStateCapture = (capture: () => void) => {
  activeConversationScrollStateCapture = capture;
  return () => {
    if (activeConversationScrollStateCapture === capture) {
      activeConversationScrollStateCapture = undefined;
    }
  };
};

export const captureActiveConversationScrollState = () => {
  activeConversationScrollStateCapture?.();
};

export const scrollMemoryKey = (scope: string, chatId?: string) =>
  chatId ? `${scope}:${chatId}` : undefined;

export const hasConversationScrollMemory = (scope: string, chatId: string) =>
  conversationScrollMemory.has(scrollMemoryKey(scope, chatId)!);

export const distanceFromBottom = (element: HTMLElement) => {
  const distance = Math.max(0, element.scrollHeight - element.clientHeight - element.scrollTop);
  // At fractional zoom the two integer heights can disagree with the
  // clamped scrollTop by more than a pixel. Only forgive that rounding
  // when the actual footer confirms the end is in view.
  if (distance > BOTTOM_WHEEL_GUARD_PX && distance <= 2) {
    const end = element.querySelector(".message-list-end-sentinel")?.getBoundingClientRect();
    if (end && Math.abs(end.bottom - element.getBoundingClientRect().bottom) <= BOTTOM_WHEEL_GUARD_PX) return 0;
  }
  return distance;
};

export const isMessageFullyVisible = (element: HTMLElement, target: HTMLElement) => {
  const listBounds = element.getBoundingClientRect();
  const targetBounds = target.getBoundingClientRect();
  return targetBounds.top >= listBounds.top + 1 &&
    targetBounds.bottom <= listBounds.bottom - 1;
};

export const visibleAnchor = (element: HTMLElement, preferredId?: string, retained?: ReadonlyMap<string, number>) => {
  const listBounds = element.getBoundingClientRect();
  let first;
  for (const row of element.querySelectorAll<HTMLElement>("[data-message-id]")) {
    const messageId = row.dataset.messageId;
    if (!messageId || (retained && !retained.has(messageId)) || (first && messageId !== preferredId)) continue;
    const bounds = row.getBoundingClientRect();
    if (bounds.bottom > listBounds.top + 1 && bounds.top < listBounds.bottom - 1) {
      const anchor = { messageId, offset: bounds.top - listBounds.top };
      if (!preferredId || messageId === preferredId) return anchor;
      first = anchor;
    }
  }
  return first;
};

export const appendedMessageCount = (messages: Message[], previousLastId?: string) => {
  if (!previousLastId) return 0;
  const previousIndex = messages.findIndex((message) => message.id === previousLastId);
  return previousIndex < 0 ? 0 : Math.max(0, messages.length - previousIndex - 1);
};
