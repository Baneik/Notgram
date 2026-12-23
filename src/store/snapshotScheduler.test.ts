import { afterEach, describe, expect, it, vi } from "vitest";
import type { CachedTelegramSnapshot, ChatDraft, LocalUnsentState } from "../telegram/types";
import { createSnapshotScheduler } from "./snapshotScheduler";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture() {
  const state = {
    activeAccountId: "first", currentUserId: "self", authorization: { kind: "ready" as const },
    drafts: new Map<string, ChatDraft>(), localAttachmentDrafts: new Map(), outbox: [],
  };
  const transport = {
    saveCachedSnapshot: vi.fn(async (_snapshot: CachedTelegramSnapshot) => {}),
    clearCachedSnapshot: vi.fn(async () => {}),
    saveLocalState: vi.fn(async (_account: string, _value: LocalUnsentState) => {}),
  };
  const report = vi.fn();
  const scheduler = createSnapshotScheduler({
    get: () => state, transport, report, beforeBackgroundWrite: vi.fn(),
    snapshot: () => ({
      accountId: state.activeAccountId, currentUserId: state.currentUserId, version: 4,
      savedAt: new Date().toISOString(), users: [], folders: [], chats: [], messages: [],
      drafts: [...state.drafts.values()],
    }),
  });
  const edit = (text: string) => {
    state.drafts = new Map([["chat", { chatId: "chat", text, updatedAt: new Date().toISOString() }]]);
  };
  return { scheduler, state, transport, report, edit };
}

describe("snapshot write scheduling", () => {
  it("coalesces queued snapshots without replacing an active write or resolving callers early", async () => {
    const { scheduler, edit, transport } = fixture();
    let release!: () => void;
    const save = transport.saveCachedSnapshot;
    save.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    edit("first");
    const active = scheduler.flush();
    await Promise.resolve();
    edit("second");
    const completed = vi.fn();
    const second = scheduler.flush().then(completed);
    edit("third");
    const third = scheduler.flush();
    await Promise.resolve();
    expect(save).toHaveBeenCalledOnce();
    expect(completed).not.toHaveBeenCalled();
    release();
    await Promise.all([active, second, third]);
    expect(save.mock.calls.map(([value]) => value.drafts?.[0].text)).toEqual(["first", "third"]);
    expect(completed).toHaveBeenCalledOnce();
  });

  it("preserves an intervening local write and continues after a failed save", async () => {
    const { scheduler, edit, transport } = fixture();
    const log: string[] = [];
    transport.saveCachedSnapshot.mockImplementation(async value => {
      log.push("snapshot " + value.drafts?.[0].text);
      if (log.length === 1) throw new Error("full disk");
    });
    transport.saveLocalState.mockImplementation(async (account, value) => {
      log.push(account + " " + value.drafts?.[0].text);
    });
    edit("one");
    const first = scheduler.flush();
    edit("two");
    const local = scheduler.flushLocal();
    edit("three");
    const last = scheduler.flush();
    await expect(first).rejects.toThrow("full disk");
    await Promise.all([local, last]);
    expect(log).toEqual(["snapshot one", "first two", "snapshot three"]);
  });

  it("cancels old idle callbacks and local timers even after returning to the same account", async () => {
    vi.useFakeTimers();
    let idle!: () => void;
    vi.stubGlobal("requestIdleCallback", (callback: () => void) => { idle = callback; return 1; });
    const { scheduler, edit, transport } = fixture();
    scheduler.schedule();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transport.saveLocalState).toHaveBeenCalledOnce();
    edit("later");
    scheduler.schedule();
    scheduler.reset(false);
    idle();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(transport.saveLocalState).toHaveBeenCalledOnce();
    expect(transport.saveCachedSnapshot).not.toHaveBeenCalled();
  });

  it("does not publish a previous workspace's failed background write", async () => {
    vi.useFakeTimers();
    const { scheduler, state, transport, report } = fixture();
    let fail!: (error: Error) => void;
    transport.saveCachedSnapshot.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }));
    scheduler.schedule();
    await vi.advanceTimersByTimeAsync(10_000);
    scheduler.reset(false);
    state.activeAccountId = "second";
    fail(new Error("old failure"));
    await scheduler.flush();
    expect(report.mock.calls).toEqual([["healthy"]]);
    expect(transport.saveCachedSnapshot.mock.calls.map(([snapshot]) => snapshot.accountId)).toEqual(["first", "second"]);
  });
});
