/** Coalesce changes per chat and run at most two recounts in the current sync cycle. */
export class LocalReadRecountQueue {
  private readonly pending = new Set<string>();
  private readonly active = new Map<string, AbortController>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly recount: (chatId: string, signal: AbortSignal) => Promise<void>) {}

  invalidate(chatId: string) {
    // An ordinary update supersedes the result but keeps the slot until the page returns.
    this.active.get(chatId)?.abort();
  }

  schedule(chatId: string) {
    this.invalidate(chatId);
    this.pending.add(chatId);
    this.scheduleDrain();
  }

  discard(chatId: string) {
    this.invalidate(chatId);
    const released = this.active.delete(chatId);
    this.pending.delete(chatId);
    if (!this.pending.size) this.cancelTimer();
    else if (released) this.scheduleDrain();
  }

  clear() {
    this.cancelTimer();
    this.pending.clear();
    for (const task of this.active.values()) task.abort();
    this.active.clear();
  }

  private scheduleDrain() {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.drain();
    }, 40);
  }

  private cancelTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private drain() {
    for (const chatId of this.pending) {
      if (this.active.size >= 2) break;
      if (this.active.has(chatId)) continue;
      this.pending.delete(chatId);
      const task = new AbortController();
      this.active.set(chatId, task);
      void this.recount(chatId, task.signal).catch(() => {
        // Preserve the last complete count until another update or recovery.
      }).finally(() => {
        // A retired page may finish after its replacement has claimed the same chat.
        if (this.active.get(chatId) !== task) return;
        this.active.delete(chatId);
        this.drain();
      });
    }
  }
}
