import type { TelegramTransport } from "../telegram/transport";
import type { CachedTelegramSnapshot } from "../telegram/types";
import type { TelegramState } from "./telegramStore.types";

const WRITE_DELAY_MS = 10_000;
const MAX_DELAY_MS = 60_000;
const IDLE_TIMEOUT_MS = 1_500;
const LOCAL_DELAY_MS = 500;

type State = Pick<TelegramState, "activeAccountId" | "authorization" | "currentUserId" |
  "drafts" | "localAttachmentDrafts" | "outbox">;

interface Dependencies {
  get: () => State;
  transport: Pick<TelegramTransport, "saveCachedSnapshot" | "clearCachedSnapshot" | "saveLocalState">;
  snapshot: () => CachedTelegramSnapshot;
  beforeBackgroundWrite: () => void;
  report: (status: "healthy" | "invalid" | "local-error") => void;
}

export function createSnapshotScheduler({ get, transport, snapshot, beforeBackgroundWrite, report }: Dependencies) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idle: number | undefined;
  let dirtySince: number | undefined;
  let scheduled = 0;
  let localTimer: ReturnType<typeof setTimeout> | undefined;
  let localReferences: unknown[] = [];
  let generation = 0;
  let tail = Promise.resolve();
  let queued: { accountId: string; value: CachedTelegramSnapshot } | undefined;

  const owner = () => {
    const version = generation;
    const accountId = get().activeAccountId;
    return () => version === generation && accountId === get().activeAccountId;
  };

  // Local writes, clears and rebuilds are barriers. A failed write must still
  // reject its caller, but cannot prevent the next write from running.
  function enqueue(write: () => Promise<void>) {
    queued = undefined;
    tail = tail.then(write, write);
    return tail;
  }

  function cancelSnapshot() {
    scheduled++;
    if (timer !== undefined) globalThis.clearTimeout(timer);
    if (idle !== undefined) globalThis.cancelIdleCallback?.(idle);
    timer = idle = undefined;
  }

  function cancelLocal() {
    if (localTimer !== undefined) globalThis.clearTimeout(localTimer);
    localTimer = undefined;
  }

  async function writeSnapshot(mode: "flush" | "background" | "rebuild") {
    cancelSnapshot();
    if (mode === "flush") cancelLocal();
    dirtySince = undefined;
    const { authorization, currentUserId, activeAccountId } = get();
    if (authorization.kind !== "ready" || !currentUserId) return tail.catch(() => undefined);

    // Capture the data before yielding. Replace only a still-queued write for
    // this account, never a transaction already handed to the transport.
    const value = snapshot();
    const rebuild = mode === "rebuild";
    if (!rebuild && queued?.accountId === activeAccountId) {
      queued.value = value;
      return tail;
    }
    const current = owner();
    const entry = { accountId: activeAccountId, value };
    const operation = enqueue(async () => {
      if (queued === entry) queued = undefined;
      if (!current()) return;
      if (rebuild) {
        await transport.clearCachedSnapshot();
        if (!current()) return;
      }
      await transport.saveCachedSnapshot(entry.value);
      if (!rebuild && current()) report("healthy");
    });
    if (!rebuild) queued = entry;
    return operation;
  }

  async function flushLocal() {
    cancelLocal();
    if (!transport.saveLocalState) return writeSnapshot("flush");
    const state = get();
    if (!state.currentUserId) return;
    const accountId = state.activeAccountId;
    const value = {
      currentUserId: state.currentUserId,
      savedAt: new Date().toISOString(),
      drafts: [...state.drafts.values()],
      localAttachmentDrafts: [...state.localAttachmentDrafts.values()],
      outbox: state.outbox,
    };
    return enqueue(() => transport.saveLocalState!(accountId, value));
  }

  function schedule() {
    const state = get();
    if (state.authorization.kind !== "ready" || !state.currentUserId) return;
    const current = owner();
    const references = [state.drafts, state.localAttachmentDrafts, state.outbox];
    if (transport.saveLocalState && references.some((value, index) => value !== localReferences[index])) {
      localReferences = references;
      cancelLocal();
      localTimer = globalThis.setTimeout(() => {
        if (current()) void flushLocal().catch(() => { if (current()) report("local-error"); });
      }, LOCAL_DELAY_MS);
    }
    const now = Date.now();
    dirtySince ??= now;
    const deadline = dirtySince + MAX_DELAY_MS;
    if ((timer !== undefined || idle !== undefined) && now >= deadline) return;
    cancelSnapshot();
    const token = scheduled;
    const write = () => {
      // An already dispatched idle callback can survive cancellation.
      if (token !== scheduled || !current()) return;
      idle = undefined;
      beforeBackgroundWrite();
      if (token !== scheduled || !current()) return;
      void writeSnapshot("background").catch(() => { if (current()) report("invalid"); });
    };
    timer = globalThis.setTimeout(() => {
      timer = undefined;
      if (typeof globalThis.requestIdleCallback === "function") {
        idle = globalThis.requestIdleCallback(write, { timeout: IDLE_TIMEOUT_MS });
      } else write();
    }, Math.max(0, Math.min(WRITE_DELAY_MS, deadline - now)));
  }

  function reset(clearSnapshot: boolean) {
    generation++;
    cancelSnapshot();
    cancelLocal();
    dirtySince = undefined;
    localReferences = [];
    queued = undefined;
    if (clearSnapshot) {
      const current = owner();
      void enqueue(async () => {
        if (current()) await transport.clearCachedSnapshot();
      }).catch(() => undefined);
    }
  }

  return { schedule, flush: () => writeSnapshot("flush"), flushLocal, rebuild: () => writeSnapshot("rebuild"), reset };
}
