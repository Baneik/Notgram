import { useLayoutEffect, useRef, type RefObject } from "react";
import { usePreferencesStore } from "../store/preferencesStore";
import { motionDuration, motionEasing } from "../utils/motionTokens";
import { useDocumentVisibility } from "./useDocumentVisibility";

interface UseFlipListMotionOptions {
  containerRef: RefObject<HTMLElement | null>;
  itemSelector: string;
  dependencies: readonly unknown[];
  resetKey?: unknown;
  enabled?: boolean;
}

interface ListMotionBounds {
  left: number;
  top: number;
}

export const listMotionContentPosition = (
  containerBounds: ListMotionBounds,
  itemBounds: ListMotionBounds,
  scrollLeft: number,
  scrollTop: number,
) => ({
  left: itemBounds.left - containerBounds.left + scrollLeft,
  top: itemBounds.top - containerBounds.top + scrollTop,
});

/** Smooths small list reorders without changing layout ownership or scroll position. */
export const useFlipListMotion = ({
  containerRef,
  itemSelector,
  dependencies,
  resetKey,
  enabled = true,
}: UseFlipListMotionOptions) => {
  const reduceMotion = usePreferencesStore((state) => state.effectiveReduceMotion);
  const visible = useDocumentVisibility();
  const previousPositionRef = useRef(new Map<string, { left: number; top: number }>());
  const animationsRef = useRef(new Map<string, Animation>());
  const previousResetKeyRef = useRef(resetKey);

  useLayoutEffect(() => {
    if (!enabled || !visible || reduceMotion) {
      previousPositionRef.current.clear();
      return;
    }
    const container = containerRef.current;
    if (!container) return;
    const items = [...container.querySelectorAll<HTMLElement>(itemSelector)];
    const previousPosition = previousPositionRef.current;
    const resetMotion = previousResetKeyRef.current !== resetKey;
    const nextPosition = new Map<string, { left: number; top: number }>();
    const containerBounds = container.getBoundingClientRect();
    items.forEach((item) => {
      const key = item.dataset.motionKey;
      if (!key) return;
      nextPosition.set(key, listMotionContentPosition(
        containerBounds,
        item.getBoundingClientRect(),
        container.scrollLeft,
        container.scrollTop,
      ));
    });
    if (!resetMotion && previousPosition.size > 0 && typeof HTMLElement.prototype.animate === "function") {
      items.forEach((item) => {
        const key = item.dataset.motionKey;
        if (!key) return;
        const oldPosition = previousPosition.get(key);
        const newPosition = nextPosition.get(key);
        if (!oldPosition || !newPosition) return;
        const deltaX = oldPosition.left - newPosition.left;
        const deltaY = oldPosition.top - newPosition.top;
        if (Math.abs(deltaX) < 0.5 && Math.abs(deltaY) < 0.5) return;
        animationsRef.current.get(key)?.cancel();
        const animation = item.animate(
          [
            { transform: `translate(${deltaX}px, ${deltaY}px)` },
            { transform: "translate(0, 0)" },
          ],
          {
            duration: motionDuration.standard,
            easing: motionEasing.standard,
            fill: "both",
          },
        );
        animationsRef.current.set(key, animation);
        void animation.finished.then(() => {
          if (animationsRef.current.get(key) !== animation) return;
          animation.cancel();
          animationsRef.current.delete(key);
        }).catch(() => undefined);
      });
    }
    previousPositionRef.current = nextPosition;
    previousResetKeyRef.current = resetKey;
    return () => {
      animationsRef.current.forEach((animation) => animation.cancel());
      animationsRef.current.clear();
    };
    // The caller owns the dependency values; they describe when list geometry changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerRef, enabled, itemSelector, reduceMotion, visible, resetKey, ...dependencies]);
};
