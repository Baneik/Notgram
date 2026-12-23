type ReadKind = "chat" | "topic";
type AttentionKind = "mention" | "reaction";

class PendingReads {
  readonly waiting = new Set<() => void>();
  readonly attention = new Set<string>();
  readonly chains: Partial<Record<ReadKind, Promise<boolean>>> = {};
  readonly loads: Partial<Record<AttentionKind, Promise<void>>> = {};
  readingReactions = false;
  retired = false;
}

// Only transient work belongs here. A failed switch keeps the original
// workspace's confirmed boundaries and attention history, but none of its locks.
export class ReadRequests {
  private readonly chats = new Map<string, PendingReads>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private suspended = false;

  get active() {
    return !this.suspended;
  }

  suspend() {
    this.suspended = true;
    this.clear();
  }

  resume() {
    this.suspended = false;
  }

  clear() {
    for (const timer of this.timers.values()) globalThis.clearTimeout(timer);
    this.timers.clear();
    for (const chatId of this.chats.keys()) this.discard(chatId);
  }

  discard(chatId: string) {
    globalThis.clearTimeout(this.timers.get(chatId));
    this.timers.delete(chatId);
    const pending = this.chats.get(chatId);
    if (!pending) return;
    this.chats.delete(chatId);
    pending.retired = true;
    for (const cancel of pending.waiting) cancel();
  }

  schedule(chatId: string, delayMs: number, read: () => void) {
    if (this.suspended) return;
    globalThis.clearTimeout(this.timers.get(chatId));
    const timer = globalThis.setTimeout(() => {
      if (this.timers.get(chatId) !== timer) return;
      this.timers.delete(chatId);
      read();
    }, delayMs);
    this.timers.set(chatId, timer);
  }

  async run<T>(chatId: string, cancelled: T, operation: (pending: PendingReads) => Promise<T>): Promise<T> {
    if (this.suspended) return cancelled;
    const pending = this.chats.get(chatId) ?? new PendingReads();
    this.chats.set(chatId, pending);
    // TDLib can still reply. Release callers immediately and isolate the late
    // completion from any replacement request for the same chat ID.
    let cancel!: () => void;
    const cancellation = new Promise<T>(resolve => { cancel = () => resolve(cancelled); });
    pending.waiting.add(cancel);
    try {
      const result = await Promise.race([cancellation, operation(pending)]);
      return pending.retired ? cancelled : result;
    } finally {
      pending.waiting.delete(cancel);
      if (!pending.retired && !pending.waiting.size) this.chats.delete(chatId);
    }
  }

  enqueue(chatId: string, kind: ReadKind, read: (pending: PendingReads) => Promise<boolean>) {
    return this.run(chatId, false, pending => {
      const previous = pending.chains[kind] ?? Promise.resolve(false);
      const next = previous.catch(() => false).then(() => pending.retired ? false : read(pending));
      pending.chains[kind] = next;
      return next;
    });
  }

  load(chatId: string, kind: AttentionKind, fetch: (pending: PendingReads) => Promise<void>) {
    return this.run<void>(chatId, undefined, pending => {
      return pending.loads[kind] ??= fetch(pending).finally(() => { delete pending.loads[kind]; });
    });
  }
}
