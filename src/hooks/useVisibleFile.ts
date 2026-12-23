import { useEffect, useMemo, useRef } from "react";
import { telegramStore, useTelegramStore } from "../store/telegramStore";
import { createVisibleResourceRequest } from "../utils/visibleResourceRequest";

export const useVisibleFile = <T extends Element>(
  fileId: number | undefined,
  enabled: boolean,
  priority: number,
  rootMargin: string,
  eager = false,
  scrollRootSelector?: string,
) => {
  const targetRef = useRef<T>(null);
  const workspace = useTelegramStore(state => state.accountPending ? undefined : state.messageActionSignal);
  const retryState = useMemo(() => ({ failures: 0, notBefore: 0 }), [fileId, workspace]);

  useEffect(() => {
    const target = targetRef.current;
    if (!target || !enabled || fileId === undefined || !workspace || workspace.aborted) return;

    const accountId = telegramStore.getState().activeAccountId;
    let disposed = false;
    const request = createVisibleResourceRequest({
      load: () => {
        const state = telegramStore.getState();
        if (disposed || workspace.aborted || state.activeAccountId !== accountId) return Promise.resolve();
        return state.cacheFile(fileId, priority);
      },
      retryState,
    });
    globalThis.addEventListener?.("online", request.retry);
    const dispose = () => {
      disposed = true;
      request.dispose();
      const state = telegramStore.getState();
      if (!workspace.aborted && state.activeAccountId === accountId) state.releaseFile?.(fileId);
      globalThis.removeEventListener?.("online", request.retry);
    };

    if (eager || typeof IntersectionObserver === "undefined") {
      request.setVisible(true);
      return dispose;
    }

    const observer = new IntersectionObserver((entries) => {
      request.setVisible(entries.some((entry) => entry.isIntersecting));
    }, { root: scrollRootSelector ? target.closest(scrollRootSelector) : null, rootMargin });
    observer.observe(target);
    return () => {
      dispose();
      observer.disconnect();
    };
  }, [eager, enabled, fileId, priority, rootMargin, scrollRootSelector, workspace, retryState]);

  return targetRef;
};
