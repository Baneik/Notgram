import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalReadRecountQueue } from "./localReadRecountQueue";

const setup = () => {
  const tasks: Array<{ chatId: string; signal: AbortSignal; finish: () => void }> = [];
  const queue = new LocalReadRecountQueue((chatId, signal) => new Promise<void>(finish => {
    tasks.push({ chatId, signal, finish });
  }));
  return { queue, tasks, started: () => tasks.map(task => task.chatId) };
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("coalesces changes without running duplicate pages or exceeding two active chats", async () => {
  const { queue, tasks, started } = setup();
  for (const id of ["a", "a", "b", "c"]) queue.schedule(id);
  await vi.runAllTimersAsync();
  expect(started()).toEqual(["a", "b"]);
  queue.schedule("a");
  queue.schedule("a");
  expect(tasks[0].signal.aborted).toBe(true);
  tasks[1].finish();
  await vi.runAllTimersAsync();
  expect(started()).toEqual(["a", "b", "c"]);
  tasks[2].finish();
  await vi.runAllTimersAsync();
  expect(started()).toEqual(["a", "b", "c"]);
  tasks[0].finish();
  await vi.runAllTimersAsync();
  expect(started()).toEqual(["a", "b", "c", "a"]);
  tasks[3].finish();
});

it("lets a waiting chat claim a discarded slot while both previous pages are still pending", async () => {
  const { queue, tasks, started } = setup();
  for (const id of ["a", "b", "c"]) queue.schedule(id);
  await vi.runAllTimersAsync();
  expect(started()).toEqual(["a", "b"]);
  queue.discard("a");
  await vi.runAllTimersAsync();
  expect(started()).toEqual(["a", "b", "c"]);
  expect(tasks[1].signal.aborted).toBe(false);
  for (const task of tasks) task.finish();
});

it.each(["clear", "discard"])("protects the new slot when the old page settles after %s", async mode => {
  const { queue, tasks, started } = setup();
  queue.schedule("a");
  await vi.runAllTimersAsync();
  if (mode === "clear") queue.clear();
  else queue.discard("a");
  expect(tasks[0].signal.aborted).toBe(true);
  for (const id of ["a", "b", "c"]) queue.schedule(id);
  await vi.runAllTimersAsync();
  expect(started()).toEqual(["a", "a", "b"]);
  tasks[0].finish();
  await vi.runAllTimersAsync();
  expect(started()).toEqual(["a", "a", "b"]);
  expect(tasks[1].signal.aborted).toBe(false);
  tasks[1].finish();
  await vi.runAllTimersAsync();
  expect(started()).toEqual(["a", "a", "b", "c"]);
  tasks[2].finish();
  tasks[3].finish();
});
