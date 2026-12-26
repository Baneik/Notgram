interface ReadingPoint {
  messageId: string;
  caption: boolean;
  selector?: string;
  offset: number;
  width: number;
  height: number;
  albumId?: string;
}

export interface ConversationReadingAnchor {
  points: readonly ReadingPoint[];
  activeIndex: number;
}

// Content offsets use zoomed DOM coordinates, while scrollTop uses CSS pixels.
export const shiftReadingPoints = (reading: ConversationReadingAnchor, movement: number) =>
  reading.points.map(point => ({ ...point, offset: point.offset - movement }));

export const readingScrollTarget = (top: number, maximum: number, correction: number, scale: number) => {
  const target = Math.max(0, Math.min(maximum, top + correction / scale));
  return Math.abs(target - top) > 0.5 ? target : undefined;
};

interface ReadingMeasurement {
  actualOffset: number;
  remainingOffset: number;
  points?: readonly {
    index: number; width: number; height: number;
    expectedOffset: number; actualOffset: number;
  }[];
}

export const readingLayoutSignature = (measured: ReadingMeasurement | undefined, moving: boolean) => {
  if (!measured || Math.abs(measured.remainingOffset) > 1) return;
  if (!moving && measured.points?.some(point => Math.abs(point.actualOffset - point.expectedOffset) > 1)) return;
  // Live wheel input moves the actual and expected offsets together. Only
  // changes in the layout or surviving anchor should restart settlement.
  const points = measured.points?.map(point =>
    `${point.index}:${point.width.toFixed(1)}:${point.height.toFixed(1)}` +
    (moving ? "" : `:${point.actualOffset.toFixed(1)}`),
  ).join(";");
  return `${moving ? "" : measured.actualOffset.toFixed(1)}:${points ?? ""}`;
};

interface ReadingSettlement {
  frames: number;
  stableFrames: number;
  signature?: string;
}

const STABLE_FRAMES = 6;
const MAX_FRAMES = 18;

export const advanceReadingSettlement = (previous: ReadingSettlement | undefined, signature?: string) => {
  const frames = (previous?.frames ?? 0) + 1;
  const stableFrames = signature === undefined ? 0 :
    previous?.signature === signature ? previous.stableFrames + 1 : 1;
  const settled = stableFrames >= STABLE_FRAMES;
  return { frames, stableFrames, signature, settled, timedOut: !settled && frames >= MAX_FRAMES };
};

const rowSelector = "[data-message-id], [data-caption-message-id]";
const contentClasses = ["message-rich-text", "photo-preview", "attachment-message", "poll-message"];
const contentSelector = contentClasses.map(name => `.${name}`).join(", ");

/** View-local numeric content positions survive virtual remounts. Sender/day
 * headers may disappear during pagination, so their row top is not a reading point. */
export const captureConversationReadingAnchor = (
  list: HTMLElement,
  retainedIds: ReadonlyMap<string, number>,
  preferredId?: string,
): ConversationReadingAnchor | undefined => {
  const viewport = list.getBoundingClientRect();
  const points: ReadingPoint[] = [];
  const rows = list.querySelectorAll<HTMLElement>(rowSelector);
  const preferred = preferredId && list.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(preferredId)}"]`);
  // An entry target can be well below the first three visible rows. Keep
  // normal neighbor fallbacks in case the target disappears or regroups.
  for (const row of preferred ? [preferred, ...rows] : rows) {
    if (row === preferred && points.length) continue;
    const messageId = row.dataset.messageId ?? row.dataset.captionMessageId;
    if (!messageId || !retainedIds.has(messageId)) continue;
    const bounds = row.getBoundingClientRect();
    if (bounds.bottom <= viewport.top + 1 || bounds.top >= viewport.bottom - 1) continue;
    const content = [...row.querySelectorAll<HTMLElement>(contentSelector)].find(candidate => {
      if (candidate.closest(rowSelector) !== row) return false;
      const rect = candidate.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > viewport.top + 1 && rect.top < viewport.bottom - 1;
    });
    const target = content ?? row;
    const targetBounds = target.getBoundingClientRect();
    points.push({ messageId, caption: Boolean(row.dataset.captionMessageId),
      selector: content ? contentClasses.find(name => content.classList.contains(name)) : undefined,
      offset: targetBounds.top - viewport.top, width: targetBounds.width, height: targetBounds.height,
      albumId: target.closest<HTMLElement>("[data-media-album-id]")?.dataset.mediaAlbumId });
    if (points.length === 3) break;
  }
  return points.length ? { points, activeIndex: 0 } : undefined;
};

export const measureConversationReadingAnchor = (list: HTMLElement, anchor: ConversationReadingAnchor) => {
  const viewportTop = list.getBoundingClientRect().top;
  const measured = anchor.points.flatMap((point, index) => {
    if (index < anchor.activeIndex) return [];
    const attribute = point.caption ? "data-caption-message-id" : "data-message-id";
    const row = list.querySelector<HTMLElement>(`[${attribute}="${CSS.escape(point.messageId)}"]`);
    const target = point.selector ? row?.querySelector<HTMLElement>(`.${point.selector}`) : row;
    if (!target || (point.selector && target.closest(rowSelector) !== row)) return [];
    const bounds = target.getBoundingClientRect();
    if (bounds.height <= 0) return [];
    const unchanged = Math.abs(bounds.width - point.width) <= 1 && Math.abs(bounds.height - point.height) <= 1 &&
      target.closest<HTMLElement>("[data-media-album-id]")?.dataset.mediaAlbumId === point.albumId;
    return [{ index, unchanged, messageId: point.messageId, expectedOffset: point.offset,
      actualOffset: bounds.top - viewportTop, width: bounds.width, height: bounds.height }];
  });
  // A single photo can become an album tile, or a caption can reflow. Prefer
  // the captured surviving neighbor, without switching back during settlement.
  const stable = measured.filter(point => point.unchanged);
  const points = stable.length ? stable : measured;
  if (points[0]) anchor.activeIndex = points[0].index;
  return points;
};
