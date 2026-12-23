export interface ConversationJumpAnchor {
  messageId: string;
  offset: number;
  followLatest?: boolean;
}

export const MAX_CONVERSATION_JUMP_HISTORY = 32;

interface JumpTarget {
  itemIndex: number;
  visibleAnchorIndex?: number;
  visibility: "visible" | "mounted" | "unmounted";
  behavior: "auto" | "smooth";
  canAnimate: boolean;
}

export const conversationJumpPlan = ({
  itemIndex, visibleAnchorIndex, visibility, behavior, canAnimate,
}: JumpTarget) => {
  const direction = visibleAnchorIndex !== undefined && itemIndex < visibleAnchorIndex ? "older" : "newer";
  const distant = visibleAnchorIndex !== undefined
    ? Math.abs(itemIndex - visibleAnchorIndex) > 8
    : visibility === "unmounted";
  const action = visibility === "visible" ? "highlight"
    : behavior === "auto" ? "index"
    : visibility === "mounted" && !distant ? "scroll"
    : canAnimate ? "snapshot" : "index";
  return { direction, distant, action } as const;
};

export const pushConversationJumpAnchor = (
  history: readonly ConversationJumpAnchor[],
  anchor: ConversationJumpAnchor,
  limit = MAX_CONVERSATION_JUMP_HISTORY,
) => {
  const previous = history.at(-1);
  if (
    previous?.messageId === anchor.messageId &&
    Math.abs(previous.offset - anchor.offset) <= 1 &&
    previous.followLatest === anchor.followLatest
  ) {
    return [...history];
  }
  return [...history, anchor].slice(-Math.max(1, limit));
};

export const popAvailableConversationJumpAnchor = (
  history: readonly ConversationJumpAnchor[],
  availableMessageIds: ReadonlySet<string>,
) => {
  const remaining = [...history];
  while (remaining.length > 0) {
    const anchor = remaining.pop()!;
    if (availableMessageIds.has(anchor.messageId)) {
      // Returning to a bottom origin must not replay a stale pixel offset.
      return { anchor, history: remaining, action: anchor.followLatest ? "latest" : "restore" } as const;
    }
  }
  return { anchor: undefined, history: remaining, action: "none" } as const;
};
