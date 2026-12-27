import { useLayoutEffect, useRef } from "react";
import { usePreferencesStore } from "../store/preferencesStore";
import { motionDuration, motionEasing } from "../utils/motionTokens";

interface MotionSelectionIndicatorProps {
  selection: string;
  selector: string;
  axis?: "horizontal" | "vertical";
  surface?: boolean;
}

type MarkerBox = { x: number; y: number; width: number; height: number };
const sameBox = (a: MarkerBox | undefined, b: MarkerBox) =>
  a?.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** One persistent marker follows selection, including interrupted moves and resizing. */
export function MotionSelectionIndicator({ selection, selector, axis = "horizontal", surface = false }: MotionSelectionIndicatorProps) {
  const markerRef = useRef<HTMLSpanElement>(null);
  const previousBox = useRef<MarkerBox | undefined>(undefined);
  const reduceMotion = usePreferencesStore((state) => state.effectiveReduceMotion);
  useLayoutEffect(() => {
    const marker = markerRef.current;
    const container = marker?.parentElement;
    const selected = container?.querySelector<HTMLElement>(selector);
    if (!container || !marker || !selected) {
      if (marker) marker.style.opacity = "0";
      previousBox.current = undefined;
      return;
    }
    let animation: Animation | undefined;
    let target: MarkerBox | undefined;
    const position = (animate: boolean) => {
      // Layout offsets ignore scroll, zoom and any ongoing animation on the button itself.
      const { offsetLeft: x, offsetTop: y, offsetWidth: width, offsetHeight: height } = selected;
      const box = surface ? { x, y, width, height } : axis === "horizontal"
        ? { x: x + 12, y: 0, width: Math.max(1, width - 24), height: 2 }
        : { x: 0, y: y + 8, width: 3, height: Math.max(1, height - 16) };
      const from = previousBox.current;
      // ResizeObserver delivers an initial notification after every selection.
      // Only a real geometry change may replace an in-flight marker animation.
      if (sameBox(target, box)) return;
      target = box;
      animation?.cancel();
      if (!width || !height) {
        marker.style.opacity = "0";
        previousBox.current = undefined;
        return;
      }
      // Commit the destination once. Only transforms change from frame to frame.
      const transform = `translate(${box.x}px, ${box.y}px)`;
      marker.style.width = `${box.width}px`;
      marker.style.height = `${box.height}px`;
      marker.style.opacity = "1";
      marker.style.transform = transform;
      if (animate && from && !sameBox(from, box) && !reduceMotion && !document.hidden && marker.animate) {
        const start = `translate(${from.x}px, ${from.y}px) scale(${from.width / box.width}, ${from.height / box.height})`;
        animation = marker.animate([{ transform: start }, { transform }], {
          duration: motionDuration.standard, easing: motionEasing.standard,
        });
      }
      previousBox.current = box;
    };
    position(true);
    const resize = new ResizeObserver(() => position(false));
    resize.observe(container);
    // A label or unread count before the selection can move it without resizing it.
    container.querySelectorAll(":scope > button").forEach(button => resize.observe(button));
    const onVisibility = () => { if (document.hidden) animation?.cancel(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (target && animation && (animation.playState === "running" || animation.playState === "paused")) {
        const frame = new DOMMatrixReadOnly(getComputedStyle(marker).transform);
        previousBox.current = { x: frame.e, y: frame.f, width: target.width * frame.a, height: target.height * frame.d };
      }
      animation?.cancel();
      resize.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [axis, reduceMotion, selection, selector, surface]);
  return <span ref={markerRef} className="motion-selection-indicator" data-axis={surface ? undefined : axis}
    data-surface={surface || undefined} aria-hidden="true" />;
}
