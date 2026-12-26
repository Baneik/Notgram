import { createContext, useContext, useLayoutEffect, useRef, useState, type CSSProperties, type HTMLAttributes } from "react";
import { observeLayout } from "../utils/layoutObservation";
import { useConversationGeometry } from "./ConversationSurface";

const INLINE_META_LOWERING_PX = 2.5;
interface TextLayout { wrapped: boolean; offset: number; overlaid?: boolean; inset?: number; width?: number }
interface CachedLayout { layout: TextLayout; fingerprint: string; flowWidth: number }
const layouts = new WeakMap<object, Map<string, CachedLayout>>();
const inlineLayout: TextLayout = { wrapped: false, offset: 0 };

// These surfaces own their geometry or controls. A timestamp must not enter
// them, even when their last visible descendant happens to be ordinary text.
const metadataBoundary = "pre, table, figure, details, hr, blockquote, .rich-blockquote, .rich-math-block, .rich-streaming-indicator";
const trailingText = (root: Node): Node | null | undefined => {
  for (let child = root.lastChild; child; child = child.previousSibling) {
    if (child.nodeType === Node.TEXT_NODE) {
      if (child.textContent?.trim()) return child;
    } else if (child instanceof Element) {
      if (!child.getClientRects().length) continue;
      if (child.matches(metadataBoundary)) return null;
      if (child.matches(".rich-math-inline")) return child;
      const tail = trailingText(child);
      if (tail !== undefined) return tail;
      // Ignore invisible anchors, but never skip a visible terminal object to
      // attach metadata to text that precedes it.
      const bounds = child.getBoundingClientRect();
      if (bounds.width > 0 && bounds.height > 0) return null;
    }
  }
};

interface WidthCheck {
  narrow: () => void;
  verify: () => void;
}

// Limit the intrinsic size but fill a bubble widened by its sender or reply.
const fittedWidth = (width?: number): CSSProperties => width === undefined ? {} : { minWidth: "100%", maxWidth: `${width}px` };

const checkBubbleWidth = (text: HTMLElement, lastLine: DOMRect, meta: DOMRect | undefined, wrapped: boolean,
  getProbe: () => HTMLElement, accept: (width: number, clientWidth: number) => void): WidthCheck | undefined => {
  const lines = [...text.getClientRects()];
  if (lines.length < 2 || lines[0].top >= lastLine.top || text.querySelector(metadataBoundary)) return;
  const flow = text.parentElement!;
  const box = flow.getBoundingClientRect();
  const zoom = flow.currentCSSZoom || Number(document.documentElement.style.zoom) || 1;
  // Pre-wrap can report the space at a soft break as a separate fragment.
  // Fit the widest fragment, reserving the inline gap only on the final line.
  const tail = !meta ? 0 : wrapped ? meta.width : lastLine.right - box.left + 8 * zoom + meta.width;
  const needed = lines.reduce((max, line) => Math.max(max, line.width), tail);
  const target = Math.ceil(needed / zoom);
  if (target * zoom >= box.width) return;

  let copy: HTMLElement;
  return {
    narrow: () => {
      copy = getProbe();
      Object.assign(copy.style, fittedWidth(target));
    },
    verify: () => {
      const fitted = copy.getBoundingClientRect();
      const rects = copy.querySelector(".message-rich-text")!.getClientRects();
      if (fitted.height !== box.height || rects.length !== lines.length ||
          lines.some((line, i) => line.width !== rects[i].width || line.top - box.top !== rects[i].top - fitted.top)) return;
      accept(target, copy.clientWidth);
    },
  };
};

interface Measurement {
  prepare: () => void;
  read: (checks: WidthCheck[]) => TextLayout;
  cleanup: () => void;
  commit: (layout: TextLayout) => void;
}
const pending = new Map<HTMLElement, () => Measurement | undefined>();
const active = new Map<HTMLElement, () => Measurement | undefined>();
export const MessageTextLayoutContext = createContext<(() => void) | undefined>(undefined);
let measurementFrame: number | undefined;
let resizeFlushQueued = false;

/** An explicit quote resize must finish metadata layout before its viewport
 * transaction measures the collapsed/expanded anchor. */
export const remeasureMessageText = (root: Element) => {
  active.forEach((measure, flow) => { if (root.contains(flow)) pending.set(flow, measure); });
  flushMessageTextMeasurements();
};

/** Batch the natural and fitted layouts separately so each pass reads all
 * probes before the next writes. React only receives verified geometry. */
export const flushMessageTextMeasurements = () => {
  if (measurementFrame !== undefined) cancelAnimationFrame(measurementFrame);
  measurementFrame = undefined;
  const tasks = [...pending.values()];
  pending.clear();
  const measurements = tasks.flatMap(task => task() ?? []);
  const results: TextLayout[] = [];
  const checks: WidthCheck[] = [];
  try {
    measurements.forEach(measurement => measurement.prepare());
    measurements.forEach(measurement => results.push(measurement.read(checks)));
    checks.forEach(check => check.narrow());
    checks.forEach(check => check.verify());
  } finally {
    measurements.forEach(measurement => measurement.cleanup());
  }
  measurements.forEach((measurement, index) => measurement.commit(results[index]));
};

const scheduleMeasurement = (flow: HTMLElement, measure: () => Measurement | undefined) => {
  pending.set(flow, measure);
  measurementFrame ??= requestAnimationFrame(flushMessageTextMeasurements);
};

const rememberLayout = (source: object | undefined, key: string, value: CachedLayout) => {
  if (!source) return;
  let variants = layouts.get(source);
  if (!variants) { variants = new Map(); layouts.set(source, variants); }
  variants.delete(key);
  variants.set(key, value);
  if (variants.size > 8) variants.delete(variants.keys().next().value!);
};

interface Props extends HTMLAttributes<HTMLDivElement> {
  largeEmoji?: boolean;
  forceWrapped?: boolean;
  layoutSource?: object;
  layoutVersion?: string;
}

/** Content-owned numeric layout survives virtual unmounts without retaining DOM
 * or React callbacks. Changed content and geometry invalidate it independently. */
export function MessageTextFlow({ children, className = "", style, largeEmoji = false, forceWrapped = false,
  layoutSource, layoutVersion = "", ...props }: Props) {
  const geometry = useConversationGeometry();
  const onLayoutCommitted = useContext(MessageTextLayoutContext);
  const cacheKey = `${geometry.key}:${geometry.width}:${className}:${layoutVersion}:${largeEmoji}:${forceWrapped}`;
  const cached = layoutSource ? layouts.get(layoutSource)?.get(cacheKey) : undefined;
  const initial = forceWrapped ? { wrapped: true, offset: 0 } : largeEmoji ? inlineLayout : cached?.layout ?? inlineLayout;
  const [state, setState] = useState(() => ({ key: cacheKey, layout: initial }));
  const layout = state.key === cacheKey ? state.layout : initial;
  const textFlowRef = useRef<HTMLDivElement>(null);
  const lastMeasurement = useRef<CachedLayout | undefined>(undefined);
  const committedLayout = useRef(layout);
  useLayoutEffect(() => {
    if (committedLayout.current === layout) return;
    committedLayout.current = layout;
    onLayoutCommitted?.();
  }, [layout, onLayoutCommitted]);

  useLayoutEffect(() => {
    const flow = textFlowRef.current;
    if (!flow || forceWrapped || largeEmoji) return;
    const commit = (next: TextLayout) => setState(current => current.key === cacheKey &&
      current.layout.wrapped === next.wrapped && current.layout.overlaid === next.overlaid &&
      current.layout.inset === next.inset && current.layout.width === next.width &&
      Math.abs(current.layout.offset - next.offset) < 0.25
      ? current : { key: cacheKey, layout: next });
    const measure = (): Measurement | undefined => {
      if (!flow.isConnected) return;
      const text = flow.querySelector<HTMLElement>(".message-rich-text");
      const meta = flow.querySelector<HTMLElement>(".message-meta");
      if (!text) return;
      const source = flow.parentElement?.matches(".message-bubble.is-textual")
        ? flow.closest<HTMLElement>(".message-row") ?? flow : flow;
      const width = getComputedStyle(source).width;
      const textStyle = getComputedStyle(text);
      const blockLayout = textStyle.display !== "inline";
      const groupWidth = flow.closest<HTMLElement>(".message-group")?.clientWidth;
      const quoteState = [...text.querySelectorAll<HTMLElement>(".rich-blockquote")].map(quote => quote.dataset.quoteState).join(":");
      let flowWidth = flow.clientWidth;
      const fingerprint = `${cacheKey}:${width}:${groupWidth}:${textStyle.font}:${textStyle.lineHeight}:${textStyle.direction}:${text.dataset.richText}:${text.innerHTML}:${quoteState}:${meta?.innerHTML ?? ""}`;
      const previous = lastMeasurement.current ?? (layoutSource ? layouts.get(layoutSource)?.get(cacheKey) : undefined);
      if (previous?.fingerprint === fingerprint && previous.flowWidth === flowWidth) {
        commit(previous.layout);
        return;
      }
      let probe: HTMLElement | undefined;
      const fitText = source !== flow && !blockLayout && textStyle.direction === "ltr";
      const fixedLayout = !meta && !fitText ? inlineLayout : meta && text.querySelector(".rich-blockquote.is-collapsed")
        ? { wrapped: true, offset: 0 } : undefined;
      let probeFlow: HTMLElement | undefined;
      const prepareProbe = () => {
        if (probeFlow) return probeFlow;
        // Never unwrap the live row: shortening it can clamp the user's
        // scrollTop even when the original class is restored before paint.
        probe = source.cloneNode(true) as HTMLElement;
        probeFlow = source === flow ? probe : probe.querySelector<HTMLElement>(".message-text-flow")!;
        probeFlow.classList.remove("is-meta-wrapped", "is-meta-overlaid");
        // A wider row must be able to undo an earlier fit.
        probeFlow.style.maxWidth = "";
        probeFlow.style.minWidth = "";
        // Let the browser resolve nested margins and padding without a footer row.
        if (blockLayout) probeFlow.querySelector<HTMLElement>(".message-meta")!.style.position = "absolute";
        probe.removeAttribute("id");
        probe.querySelectorAll("[id]").forEach(element => element.removeAttribute("id"));
        probe.setAttribute("aria-hidden", "true");
        probe.inert = true;
        Object.assign(probe.style, { position: "fixed", inset: "0 auto auto 0", width, height: "auto",
          minHeight: "0", maxHeight: "none", margin: "0", visibility: "hidden", pointerEvents: "none" });
        source.parentElement!.append(probe);
        return probeFlow;
      };
      return {
        prepare: () => {
          if (!fixedLayout && (blockLayout || flow.classList.contains("is-meta-wrapped") || flow.style.maxWidth)) prepareProbe();
        },
        read: checks => {
          if (fixedLayout) return fixedLayout;
          const measuredText = probeFlow?.querySelector<HTMLElement>(".message-rich-text") ?? text;
          const measuredMeta = probeFlow?.querySelector<HTMLElement>(".message-meta") ?? meta;
          const range = document.createRange();
          const tail = blockLayout ? trailingText(measuredText) : measuredText;
          if (!tail) return { wrapped: true, offset: 0 };
          if (tail instanceof Element && tail.matches(".rich-math-inline")) range.selectNode(tail);
          else range.selectNodeContents(tail);
          let lastLine: DOMRect | undefined;
          for (const rect of range.getClientRects()) {
            if (rect.width > 0 && rect.height > 0 && (!lastLine || rect.top > lastLine.top ||
              (rect.top === lastLine.top && rect.left > lastLine.left))) lastLine = rect;
          }
          if (!lastLine) return inlineLayout;
          const bounds = measuredMeta?.getBoundingClientRect();
          if (blockLayout && bounds) {
            const measuredFlow = measuredText.parentElement!;
            const flowBounds = measuredFlow.getBoundingClientRect();
            const scale = flowBounds.width / measuredFlow.offsetWidth;
            const flowStyle = getComputedStyle(measuredFlow);
            const right = flowBounds.right - Number.parseFloat(flowStyle.paddingRight) * scale;
            const wrapped = getComputedStyle(measuredText).direction === "rtl" ||
              right - lastLine.right < bounds.width + 8 * scale;
            return { wrapped, overlaid: !wrapped, inset: Number.parseFloat(flowStyle.paddingRight),
              offset: wrapped ? 0 : (flowBounds.bottom - lastLine.bottom) / scale - INLINE_META_LOWERING_PX };
          }
          const transform = measuredMeta ? getComputedStyle(measuredMeta).transform : "none";
          const translatedY = transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42;
          const wrapped = !!bounds && bounds.top - translatedY > lastLine.top + 4;
          const result: TextLayout = { wrapped, offset: !bounds || wrapped ? 0 : lastLine.bottom - (bounds.bottom - translatedY) + INLINE_META_LOWERING_PX };
          if (fitText && text.nextElementSibling === meta) {
            const check = checkBubbleWidth(measuredText, lastLine, bounds, wrapped, prepareProbe, (width, fitted) => {
              result.width = width;
              flowWidth = fitted;
            });
            if (check) checks.push(check);
          }
          return result;
        },
        cleanup: () => probe?.remove(),
        commit: next => {
          const result = { layout: next, fingerprint, flowWidth };
          lastMeasurement.current = result;
          rememberLayout(layoutSource, cacheKey, result);
          commit(next);
        },
      };
    };
    const schedule = () => scheduleMeasurement(flow, measure);
    active.set(flow, measure);
    schedule();
    const scheduleResize = () => {
      schedule();
      // observeLayout already batches callbacks in one animation frame. Drain
      // after that batch, before paint, instead of delaying corrections a frame.
      if (resizeFlushQueued) return;
      resizeFlushQueued = true;
      queueMicrotask(() => { resizeFlushQueued = false; flushMessageTextMeasurements(); });
    };
    const stops = [flow, flow.closest(".message-bubble-shell, .media-album"), flow.closest(".message-group")]
      .flatMap(element => element ? [observeLayout(element, scheduleResize)] : []);
    return () => { stops.forEach(stop => stop()); pending.delete(flow); active.delete(flow); };
  }, [children, cacheKey, forceWrapped, largeEmoji, layoutSource]);

  return <div {...props} ref={textFlowRef}
    className={`message-text-flow ${className} ${largeEmoji ? "is-large-emoji" : ""} ${layout.wrapped ? "is-meta-wrapped" : ""} ${layout.overlaid ? "is-meta-overlaid" : ""}`}
    style={{ ...style, ...fittedWidth(layout.width), "--message-meta-inline-offset": `${layout.offset}px`,
      "--message-meta-inline-inset": `${layout.inset ?? 0}px` } as CSSProperties}>
    {children}
  </div>;
}
