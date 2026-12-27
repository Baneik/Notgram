import { expect, test, type Page } from "@playwright/test";
import { latestMessageBottomGap, scrollAwayFromBottom } from "./helpers";
import type { TelegramState } from "../../src/store/telegramStore.types";

const storePath = "/src/store/telegramStore.ts";
const memoryPath = "/src/hooks/conversationScrollState.ts";
const select = (page: Page, id: string) => page.locator(`.chat-list[data-active=true] [data-chat-id="${id}"]`).click();
const settled = async (page: Page) => {
  await expect(page.locator(".message-list")).toHaveAttribute("aria-busy", "false");
  await expect(page.locator("[data-conversation-switch-snapshot]")).toHaveCount(0);
};
const savedPosition = (page: Page) => page.evaluate(async modulePath => {
  const module = await import(modulePath) as typeof import("../../src/hooks/conversationScrollState");
  return module.conversationScrollMemory.get("default:chat-product")!;
}, memoryPath);
const expectAnchor = async (page: Page, anchor: { messageId: string; offset: number }) => {
  await settled(page);
  await expect.poll(() => page.locator(".message-list").evaluate((element, anchor) => {
    const row = element.querySelector<HTMLElement>(`[data-message-id="${anchor.messageId}"]`);
    return row ? Math.abs(row.getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.offset) : Infinity;
  }, anchor)).toBeLessThanOrEqual(2);
};
const appendMessages = (page: Page, count: number, batch: string) => page.evaluate(async ({ path, count, batch }) => {
  const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
  const state = telegramStore.getState();
  const messages = new Map(state.messages);
  const current = messages.get("chat-product")!;
  const last = current.at(-1)!;
  messages.set("chat-product", [...current, ...Array.from({ length: count }, (_, index) => ({
    ...last, id: `${batch}-${index}`, renderKey: undefined, senderId: "u-mia", outgoing: false,
    sentAt: new Date(Date.now() + index * 1_000).toISOString(),
    content: { kind: "text" as const, text: `New message ${batch} ${index}` },
  }))]);
  telegramStore.setState({ messages });
}, { path: storePath, count, batch });

for (const scale of [100, 125]) {
  for (const count of [0, 1, 20]) {
    test(`departure settles a late row resize before saving the bottom (${scale}%, ${count} arrivals)`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 1000 });
      await page.goto("/");
      await settled(page);
      await page.evaluate(async scale => {
        const { preferencesStore } = await import("/src/store/preferencesStore.ts" as string) as typeof import("../../src/store/preferencesStore");
        preferencesStore.setState({ interfaceScale: scale });
      }, scale);
      await expect.poll(() => page.locator(".message-list").evaluate(element =>
        element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(1);
      const departure = await page.evaluate(async () => {
        const list = document.querySelector<HTMLElement>(".message-list")!;
        // Read the precondition and resize in one task; a later browser task
        // may already contain another passive virtualizer correction.
        for (let attempt = 0; attempt < 60 && list.scrollHeight - list.clientHeight - list.scrollTop > 1; attempt++) {
          await new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
        }
        const before = list.scrollHeight - list.clientHeight - list.scrollTop;
        // Child media/content can resize without a parent timeline commit.
        // Switch in the same task, before ResizeObserver can reconcile it.
        // Keep the new geometry on reentry instead of deleting the fixture.
        const style = document.createElement("style");
        style.textContent = '[data-message-id="p-video"] .message-bubble { padding-bottom: 75px; }';
        document.head.append(style);
        const after = list.scrollHeight - list.clientHeight - list.scrollTop;
        document.querySelector<HTMLElement>('.chat-list[data-active=true] [data-chat-id="chat-mia"]')!.click();
        return { before, after };
      });
      expect(departure.before).toBeLessThanOrEqual(1);
      expect(departure.after).toBeGreaterThan(50);
      const memory = await savedPosition(page);
      expect(memory.followLatest).toBe(true);
      expect(memory.atBottom).toBe(true);
      if (count) await appendMessages(page, count, "resized-away");
      await select(page, "chat-product");
      if (count === 20) {
        await expectAnchor(page, { messageId: memory.anchorMessageId!, offset: memory.anchorOffset! });
        await expect(page.getByRole("button", { name: "跳到最新消息，20 条新消息" })).toBeVisible();
      } else {
        await settled(page);
        await expect.poll(() => page.locator(".message-list").evaluate(element =>
          element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(1);
        await expect(page.locator(`[data-message-id="${count ? "resized-away-0" : "p-video"}"]`)).toBeVisible();
        await expect(page.locator(".jump-to-latest")).toHaveCount(0);
      }
    });
  }
}

for (const alreadyReading of [false, true]) {
  test(`departure reconciliation preserves ${alreadyReading ? "history reading" : "immediate upward intent"}`, async ({ page }) => {
    await page.goto("/");
    await settled(page);
    if (alreadyReading) await scrollAwayFromBottom(page);
    await page.evaluate(() => {
      const list = document.querySelector<HTMLElement>(".message-list")!;
      // Upward intent detaches before Chromium delivers its scroll event.
      list.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true, cancelable: true }));
      const style = document.createElement("style");
      style.textContent = '[data-message-id="p-video"] .message-bubble { padding-bottom: 75px; }';
      document.head.append(style);
      document.querySelector<HTMLElement>('.chat-list[data-active=true] [data-chat-id="chat-mia"]')!.click();
    });
    const memory = await savedPosition(page);
    expect(memory.followLatest).toBe(false);
    expect(memory.atBottom).toBe(false);
    await select(page, "chat-product");
    await expectAnchor(page, { messageId: memory.anchorMessageId!, offset: memory.anchorOffset! });
    await expect(page.locator(".jump-to-latest")).toBeVisible();
  });
}

test("away arrivals preserve the old bottom until the reader explicitly returns to latest", async ({ page }) => {
  await page.goto("/");
  await settled(page);
  await select(page, "chat-mia");
  const memory = await savedPosition(page);
  const anchor = { messageId: memory.anchorMessageId!, offset: memory.anchorOffset! };
  await appendMessages(page, 20, "away");
  await select(page, "chat-product");
  await expectAnchor(page, anchor);
  await expect(page.getByRole("button", { name: "跳到最新消息，20 条新消息" })).toBeVisible();
  await appendMessages(page, 2, "reading");
  await expectAnchor(page, anchor);
  await page.getByRole("button", { name: "跳到最新消息，22 条新消息" }).click();
  await expect.poll(() => latestMessageBottomGap(page)).toBeLessThanOrEqual(13);
  await expect(page.locator('[data-message-id="reading-1"]')).toBeVisible();
  await appendMessages(page, 1, "following");
  await expect(page.locator('[data-message-id="following-0"]')).toBeVisible();
  await expect.poll(() => latestMessageBottomGap(page)).toBeLessThanOrEqual(13);
  await expect(page.locator(".jump-to-latest")).toHaveCount(0);
});

test("leaving captures the mounted viewport and a reading anchor even at the bottom", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".message-list")).toHaveAttribute("aria-busy", "false");
  await expect.poll(() => latestMessageBottomGap(page)).toBeLessThanOrEqual(13);
  await expect.poll(() => page.locator(".message-list").evaluate(element =>
    element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(1);
  await page.evaluate(async () => {
    // Let the virtualizer receive the native scroll events from bottom settling.
    for (let frame = 0; frame < 3; frame++) {
      await new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
    }
  });
  // Capture and leave atomically, with no pending promise owned by a node
  // that the click deliberately unmounts.
  const before = await page.locator(".message-list").evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const anchor = [...element.querySelectorAll<HTMLElement>("[data-message-id]")]
      .find(row => row.getBoundingClientRect().bottom > bounds.top + 1);
    const before = { id: anchor?.dataset.messageId, offset: anchor!.getBoundingClientRect().top - bounds.top,
      scrollTop: element.scrollTop,
      headerHeight: element.querySelector(".message-list-start-spacer")!.getBoundingClientRect().height };
    document.querySelector<HTMLElement>('.chat-list[data-active=true] [data-chat-id="chat-mia"]')!.click();
    return before;
  });
  expect(before.scrollTop).toBeGreaterThan(100);
  const saved = await page.evaluate(async modulePath => {
    const { conversationScrollMemory, conversationVirtuosoSnapshots } = await import(
      modulePath
    ) as typeof import("../../src/hooks/conversationScrollState");
    return {
      memory: conversationScrollMemory.get("default:chat-product"),
      snapshot: conversationVirtuosoSnapshots.get("default:chat-product")?.state,
    };
  }, "/src/hooks/conversationScrollState.ts");
  expect(saved.memory?.scrollTop).toBeCloseTo(before.scrollTop, 0);
  expect(saved.memory?.anchorMessageId).toBe(before.id);
  expect(saved.memory?.anchorOffset).toBeCloseTo(before.offset, 0);
  expect(saved.memory?.atBottom).toBe(true);
  // Virtuoso snapshots use a scroll offset relative to its measured Header.
  expect(saved.snapshot?.scrollTop).toBeCloseTo(before.scrollTop - before.headerHeight, 0);
  expect(saved.snapshot!.ranges.length).toBeGreaterThan(0);
});

for (const geometry of [
  { width: 1280, height: 760, scale: 100 },
  { width: 900, height: 650, scale: 100 },
  { width: 1280, height: 760, scale: 125 },
]) {
  test(`bottom reentry remains stable without new messages (${geometry.width}px, ${geometry.scale}%)`, async ({ page }) => {
    await page.setViewportSize(geometry);
    await page.goto("/");
    await settled(page);
    await page.evaluate(async ({ path, scale }) => {
      const { preferencesStore } = await import(path) as typeof import("../../src/store/preferencesStore");
      preferencesStore.setState({ interfaceScale: scale });
    }, { path: "/src/store/preferencesStore.ts", scale: geometry.scale });
    await expect.poll(() => page.locator(".message-list").evaluate(x => x.scrollHeight - x.clientHeight - x.scrollTop))
      .toBeLessThanOrEqual(1);
    for (let cycle = 0; cycle < 4; cycle++) {
      await select(page, "chat-mia");
      await settled(page);
      await select(page, "chat-product");
      await settled(page);
      const frames = await page.locator(".message-list").evaluate(async element => {
        const frames: Array<{ distance: number; gap: number; tail: string | undefined }> = [];
        for (let frame = 0; frame < 30; frame++) {
          await new Promise<void>(resolve => requestAnimationFrame(() => { setTimeout(resolve, 0); }));
          const last = [...element.querySelectorAll<HTMLElement>("[data-message-id]")].at(-1)!;
          frames.push({ distance: element.scrollHeight - element.clientHeight - element.scrollTop,
            gap: element.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom,
            tail: last.dataset.messageId });
        }
        return frames;
      });
      expect(frames.every(frame => frame.tail === "p-video"), JSON.stringify(frames)).toBe(true);
      expect(Math.max(...frames.map(frame => Math.abs(frame.distance))), JSON.stringify(frames)).toBeLessThanOrEqual(1);
      expect(Math.max(...frames.map(frame => Math.abs(frame.gap - 12 * geometry.scale / 100))), JSON.stringify(frames))
        .toBeLessThanOrEqual(1.5);
    }
  });
}

// The pin lives outside the latest page, so every new Conversation must
// query it again. Keep that response under test control across real clicks.
const delayedChannelPins = async (page: Page, texts = Array.from({ length: 30 }, (_, i) => "Post " + i)) => {
  await page.route(/\/src\/telegram\/mockTransport\.ts(?:\?.*)?$/, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: `${await response.text()}
      const connectChannel = MockTelegramTransport.prototype.connect;
      MockTelegramTransport.prototype.connect = function(listener) {
        const chatId = "chat-release";
        const channel = this.snapshot.chats.find(chat => chat.id === chatId);
        Object.assign(channel, { unreadCount: 1, lastReadInboxMessageId: "post-${texts.length - 2}" });
        const posts = ${JSON.stringify(texts)}.map((text, i) => ({
          id: "post-" + i, chatId, senderId: "chat:" + chatId, outgoing: false, isChannelPost: true,
          sentAt: new Date(1700000000000 + i * 1000).toISOString(), delivery: "read",
          content: { kind: "text", text },
        }));
        this.snapshot.messages = [...this.snapshot.messages.filter(m => m.chatId !== chatId), ...posts];
        this.getPinnedMessages = async id => {
          if (id !== chatId) return [];
          const event = await new Promise(resolve => addEventListener("resolve-pins", resolve, { once: true }));
          if (event.detail === "removed") return [];
          return [{ ...posts[0], id: "old-pin", isPinned: true }];
        };
        return connectChannel.call(this, listener);
      };
    ` });
  });
  await page.goto("/");
  await settled(page);
};
const resolveChannelPins = async (page: Page) => {
  await page.evaluate(() => window.dispatchEvent(new Event("resolve-pins")));
  await expect(page.locator(".pinned-message-preview")).toBeVisible();
};
const bottomGap = (page: Page) => page.locator(".message-list").evaluate(list =>
  list.scrollHeight - list.clientHeight - list.scrollTop);

test("reentry waits for a saved page without laying out the unrelated cache", async ({ page }) => {
  await delayedChannelPins(page);
  await select(page, "chat-release");
  await settled(page);
  await resolveChannelPins(page);
  await expect(page.locator(".jump-to-latest")).toHaveCount(0);
  await select(page, "chat-chen");
  await settled(page);
  const result = await page.evaluate(async ([storePath, memoryPath]) => {
    const { telegramStore } = await import(storePath) as typeof import("../../src/store/telegramStore");
    const { conversationScrollMemory } = await import(memoryPath) as typeof import("../../src/hooks/conversationScrollState");
    const { getPerformanceRecords, subscribePerformanceRecords } = await import("/src/utils/performanceMonitor.ts" as string) as
      typeof import("../../src/utils/performanceMonitor");
    const state = telegramStore.getState();
    const messages = new Map(state.messages);
    const post = messages.get("chat-release")!.at(-1)!;
    const memory = conversationScrollMemory.get("default:chat-release")!;
    const anchorId = memory.anchorMessageId!;
    const old = Array.from({ length: 2000 }, (_, i) => ({ ...post, id: "cached-" + i,
      sentAt: new Date(1600000000000 + i * 60000).toISOString() }));
    messages.set("chat-release", old);
    let resume!: () => void;
    const wait = new Promise<void>(resolve => { resume = resolve; });
    telegramStore.setState({ messages, loadMessage: async (...args) => {
      await wait;
      return state.loadMessage(...args);
    } });
    const projections: number[] = [];
    const unsubscribe = subscribePerformanceRecords(() => {
      const record = getPerformanceRecords().at(-1);
      if (record?.event === "ui_message_projection") projections.push(Number(record.details.messageCount));
    });
    const next = () => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
    document.querySelector<HTMLElement>('.chat-list[data-active=true] [data-chat-id="chat-release"]')!.click();
    for (let i = 0; i < 5; i++) await next();
    const staleRows = document.querySelectorAll('.message-list [data-message-id^="cached-"]').length;
    resume();
    const positions: number[] = [];
    for (let i = 0; i < 48; i++) {
      await next();
      const list = document.querySelector<HTMLElement>(".message-list.is-entry-ready");
      if (!list) continue;
      const row = list.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`);
      positions.push(row ? row.getBoundingClientRect().top - list.getBoundingClientRect().top : -9999);
    }
    unsubscribe();
    return { staleRows, projections, positions, expected: memory.anchorOffset! };
  }, [storePath, memoryPath]);
  expect(result.staleRows, JSON.stringify(result)).toBe(0);
  expect(result.projections).not.toContain(2000);
  expect(result.projections.some(count => count > 0)).toBe(true);
  expect(result.positions.length).toBeGreaterThan(10);
  expect(Math.max(...result.positions.map(y => Math.abs(y - result.expected))), JSON.stringify(result)).toBeLessThanOrEqual(1);
});

test("a resize that reaches the live end clears the new-message badge without another wheel", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  await page.goto("/");
  await settled(page);
  await page.locator(".message-list").hover();
  await page.mouse.wheel(0, -60);
  await expect.poll(() => bottomGap(page)).toBeCloseTo(60, 0);
  await appendMessages(page, 1, "resize");
  await expect(page.getByRole("button", { name: "跳到最新消息，1 条新消息" })).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 950 });
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(1);
  await expect(page.locator(".jump-to-latest")).toHaveCount(0);
  expect((await savedPosition(page)).pendingNewCount).toBe(0);
  await appendMessages(page, 1, "after-resize");
  await expect(page.locator('[data-message-id="after-resize-0"]')).toBeInViewport();
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(1);
  await expect(page.locator(".jump-to-latest")).toHaveCount(0);
});

test("rapid switches into a taller viewport clear a saved badge at the live end", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  await page.goto("/");
  await settled(page);
  await page.locator(".message-list").hover();
  await page.mouse.wheel(0, -60);
  await expect.poll(() => bottomGap(page)).toBeCloseTo(60, 0);
  await appendMessages(page, 1, "reentry");
  await expect(page.getByRole("button", { name: "跳到最新消息，1 条新消息" })).toBeVisible();
  await select(page, "chat-chen");
  await settled(page);
  expect((await savedPosition(page)).pendingNewCount).toBe(1);
  await page.setViewportSize({ width: 1280, height: 960 });
  await page.evaluate(async () => {
    for (let i = 0; i < 12; i++) {
      const id = ["chat-mia", "chat-chen", "chat-product"][i % 3];
      document.querySelector<HTMLElement>(`.chat-list[data-active=true] [data-chat-id="${id}"]`)!.click();
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
  });
  await settled(page);
  await expect(page.locator('[data-message-id="reentry-0"]')).toBeInViewport();
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(1);
  await expect(page.locator(".jump-to-latest")).toHaveCount(0);
  expect(await savedPosition(page)).toMatchObject({ followLatest: true, pendingNewCount: 0 });
});

test("sidebar reentry keeps the last post still while the history window drops its oldest block", async ({ page }) => {
  const posts = Array.from({ length: 16 }, (_, i) => `Post ${i}${i % 3 === 0 ? "\nSecond line" : ""}`);
  await delayedChannelPins(page, posts);
  await select(page, "chat-release");
  await settled(page);
  await resolveChannelPins(page);
  for (const id of ["chat-chen", "chat-product", "chat-release"]) {
    await select(page, id);
    await settled(page);
    expect(Math.abs(await bottomGap(page))).toBeLessThanOrEqual(1);
  }
  await resolveChannelPins(page);
  const last = page.locator('[data-message-id="post-15"]');
  await expect(last).toBeVisible();
  // Deliver the refresh after Virtuoso's initial index retries have stopped.
  await page.waitForTimeout(200);
  const result = await last.evaluate(async (post, path) => {
    const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
    const messages = new Map(telegramStore.getState().messages);
    const posts = messages.get("chat-release")!;
    const top = post.getBoundingClientRect().top;
    // A stale spacer can lift every row even with a zero native bottom distance.
    messages.set("chat-release", posts.slice(1));
    telegramStore.setState({ messages });
    const shifts: number[] = [];
    for (let frame = 0; frame < 30; frame++) {
      await new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      shifts.push(Math.abs(post.getBoundingClientRect().top - top));
    }
    return { connected: post.isConnected, shift: Math.max(...shifts),
      lastIndex: post.closest<HTMLElement>("[data-index]")?.dataset.index };
  }, storePath);
  expect(result.connected).toBe(true);
  expect(result.lastIndex).toBe("14");
  expect(result.shift).toBeLessThanOrEqual(1);
});

test("repeated sidebar switches preserve the end when a channel pin arrives after unread positioning", async ({ page }) => {
  await delayedChannelPins(page);
  const visits = [];
  for (let cycle = 0; cycle < 4; cycle++) {
    await select(page, "chat-chen");
    await settled(page);
    expect(Math.abs(await bottomGap(page))).toBeLessThanOrEqual(1);
    await select(page, "chat-product");
    await settled(page);
    expect(Math.abs(await bottomGap(page))).toBeLessThanOrEqual(1);
    await select(page, "chat-release");
    await settled(page);
    await expect(page.locator('[data-message-id="post-29"]')).toBeVisible();
    await expect(page.locator(".jump-to-latest")).toHaveCount(0);
    const before = await bottomGap(page);
    await resolveChannelPins(page);
    const after = await bottomGap(page);
    visits.push({ before, after });
  }
  expect(visits.every(({ before, after }) => Math.abs(before) <= 1 && Math.abs(after) <= 1),
    JSON.stringify(visits)).toBe(true);
});

const deferHeadRefresh = async (page: Page) => {
  await page.evaluate(async path => {
    const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
    const refresh = telegramStore.getState().refreshActiveHistory;
    telegramStore.setState({ refreshActiveHistory: async () => {
      await new Promise(resolve => window.addEventListener("refresh-head", resolve, { once: true }));
      await refresh();
    } });
  }, storePath);
};

test("a late pin keeps the clamped unread page in place before the head is confirmed", async ({ page }) => {
  await delayedChannelPins(page);
  await deferHeadRefresh(page);
  await select(page, "chat-release");
  await settled(page);
  expect(Math.abs(await bottomGap(page))).toBeLessThanOrEqual(1);
  await resolveChannelPins(page);
  expect(Math.abs(await bottomGap(page))).toBeLessThanOrEqual(1);
  await expect(page.locator(".jump-to-latest")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("refresh-head")));
  await expect(page.locator(".jump-to-latest")).toHaveCount(0);
  expect(Math.abs(await bottomGap(page))).toBeLessThanOrEqual(1);
});

test("reopening a clamped unread page before the first refresh preserves the end through a late pin", async ({ page }) => {
  await delayedChannelPins(page);
  await deferHeadRefresh(page);
  await select(page, "chat-release");
  await settled(page);
  await expect(page.locator(".jump-to-latest")).toBeVisible();
  expect(Math.abs(await bottomGap(page))).toBeLessThanOrEqual(1);
  await select(page, "chat-chen");
  await settled(page);
  await select(page, "chat-product");
  await settled(page);
  await select(page, "chat-release");
  await settled(page);
  expect(Math.abs(await bottomGap(page))).toBeLessThanOrEqual(1);
  await resolveChannelPins(page);
  expect(Math.abs(await bottomGap(page))).toBeLessThanOrEqual(1);
  await page.evaluate(() => window.dispatchEvent(new Event("refresh-head")));
  await expect(page.locator(".jump-to-latest")).toHaveCount(0);
  expect(Math.abs(await bottomGap(page))).toBeLessThanOrEqual(1);
});

test("a previously pinned viewport preserves a deliberate small reading gap while pins reload", async ({ page }) => {
  await delayedChannelPins(page);
  await select(page, "chat-release");
  await settled(page);
  await resolveChannelPins(page);
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(1);
  await page.locator(".message-list").hover();
  await page.mouse.wheel(0, -19);
  await expect.poll(() => bottomGap(page)).toBeCloseTo(19, 0);
  const height = await page.locator(".message-list").evaluate(list => list.clientHeight);
  await select(page, "chat-product");
  await settled(page);
  await select(page, "chat-release");
  await settled(page);
  await expect(page.locator(".pinned-message-preview")).toHaveCount(0);
  expect(await page.locator(".message-list").evaluate(list => list.clientHeight)).toBe(height);
  await resolveChannelPins(page);
  expect(await bottomGap(page)).toBeCloseTo(19, 0);
});

test("the previously pinned viewport releases its reserved space when the pin was removed", async ({ page }) => {
  await delayedChannelPins(page);
  await select(page, "chat-release");
  await settled(page);
  await resolveChannelPins(page);
  const height = await page.locator(".message-list").evaluate(list => list.clientHeight);
  await select(page, "chat-product");
  await settled(page);
  await select(page, "chat-release");
  await settled(page);
  expect(await page.locator(".message-list").evaluate(list => list.clientHeight)).toBe(height);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("resolve-pins", { detail: "removed" })));
  await expect(page.locator(".has-pinned-message-banner")).toHaveCount(0);
  expect(await page.locator(".message-list").evaluate(list => list.clientHeight)).toBeGreaterThan(height);
  expect(Math.abs(await bottomGap(page))).toBeLessThanOrEqual(1);
});

const suspendAnchorLoad = async (page: Page, messageId: string, deleted = false) => {
  await page.evaluate(async ({ path, messageId, deleted }) => {
    const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
    const state = telegramStore.getState();
    const load = state.loadMessage;
    const messages = new Map(state.messages);
    messages.set("chat-product", messages.get("chat-product")!.filter(message => message.id !== messageId));
    telegramStore.setState({ messages, loadMessage: async (...args: Parameters<TelegramState["loadMessage"]>) => {
      if (args[0] === "chat-product" && args[1] === messageId) {
        await new Promise<void>(resolve => {
          (window as typeof window & { __releaseEntryLoad?: () => void }).__releaseEntryLoad = resolve;
        });
        if (deleted) return false;
      }
      return load(...args);
    } });
  }, { path: storePath, messageId, deleted });
};
const releaseAnchorLoad = (page: Page) => page.evaluate(() => {
  (window as typeof window & { __releaseEntryLoad?: () => void }).__releaseEntryLoad?.();
});

test("an unloaded saved anchor is hydrated before reentry finishes", async ({ page }) => {
  await page.goto("/");
  await settled(page);
  await scrollAwayFromBottom(page);
  await select(page, "chat-mia");
  const memory = await savedPosition(page);
  await suspendAnchorLoad(page, memory.anchorMessageId!);
  await select(page, "chat-product");
  await expect(page.locator(".message-list")).toHaveAttribute("aria-busy", "true");
  await expect.poll(() => page.evaluate(() => Boolean((window as typeof window & { __releaseEntryLoad?: () => void }).__releaseEntryLoad)))
    .toBe(true);
  await releaseAnchorLoad(page);
  await expectAnchor(page, { messageId: memory.anchorMessageId!, offset: memory.anchorOffset! });
});

test("a deleted saved anchor restores a surviving visible neighbor at its old offset", async ({ page }) => {
  await page.goto("/");
  await settled(page);
  await scrollAwayFromBottom(page);
  await select(page, "chat-mia");
  const memory = await savedPosition(page);
  const neighbor = memory.nearbyAnchors![1];
  expect(neighbor).toBeTruthy();
  await suspendAnchorLoad(page, memory.anchorMessageId!, true);
  await select(page, "chat-product");
  await expect.poll(() => page.evaluate(() => Boolean((window as typeof window & { __releaseEntryLoad?: () => void }).__releaseEntryLoad)))
    .toBe(true);
  await releaseAnchorLoad(page);
  await expectAnchor(page, neighbor);
});

test("leaving during anchor hydration preserves the checkpoint and rejects its late result", async ({ page }) => {
  await page.goto("/");
  await settled(page);
  await scrollAwayFromBottom(page);
  await select(page, "chat-mia");
  const memory = await savedPosition(page);
  await suspendAnchorLoad(page, memory.anchorMessageId!);
  await select(page, "chat-product");
  await expect.poll(() => page.evaluate(() => Boolean((window as typeof window & { __releaseEntryLoad?: () => void }).__releaseEntryLoad)))
    .toBe(true);
  await select(page, "chat-chen");
  await settled(page);
  await releaseAnchorLoad(page);
  await expect(page.locator(".conversation-title strong")).toHaveText("陈默");
  const after = await savedPosition(page);
  expect(after.anchorMessageId).toBe(memory.anchorMessageId);
  expect(after.anchorOffset).toBe(memory.anchorOffset);
  expect(after.scrollTop).toBe(memory.scrollTop);
  await expect.poll(() => page.evaluate(async ({ path, id }) => {
    const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
    return telegramStore.getState().messages.get("chat-product")!.some(message => message.id === id);
  }, { path: storePath, id: memory.anchorMessageId })).toBe(false);
});

test("context success without a projected anchor cannot leave reentry waiting forever", async ({ page }) => {
  await page.goto("/");
  await settled(page);
  await scrollAwayFromBottom(page);
  await select(page, "chat-mia");
  const memory = await savedPosition(page);
  await page.evaluate(async ({ path, id }) => {
    const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
    const state = telegramStore.getState();
    const messages = new Map(state.messages);
    messages.set("chat-product", messages.get("chat-product")!.filter(message => message.id !== id));
    // A loaded message may remain excluded by the current display projection.
    telegramStore.setState({ messages, loadMessage: async () => true });
  }, { path: storePath, id: memory.anchorMessageId });
  await select(page, "chat-product");
  await expect(page.locator(".message-list")).toHaveAttribute("aria-busy", "true");
  await expect(page.locator(".message-list")).toHaveAttribute("aria-busy", "false", { timeout: 12_000 });
  await expectAnchor(page, memory.nearbyAnchors![1]);
});

for (const { count, scale } of [{ count: 1, scale: 100 }, { count: 20, scale: 100 },
  { count: 1, scale: 125 }, { count: 20, scale: 125 }]) {
  test(`a short conversation ${count === 1 ? "follows a fitting tail" : "restores an overflowing tail"} after ${count} away arrivals (${scale}%)`, async ({ page }) => {
    await page.goto("/");
    await settled(page);
    await select(page, "chat-mia");
    await page.evaluate(async ({ path, scale }) => {
      const { preferencesStore } = await import(path) as typeof import("../../src/store/preferencesStore");
      preferencesStore.setState({ interfaceScale: scale });
    }, { path: "/src/store/preferencesStore.ts", scale });
    await page.evaluate(async path => {
      const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
      const state = telegramStore.getState();
      const source = state.messages.get("chat-product")!.find(message => message.id === "p-1")!;
      const messages = new Map(state.messages);
      messages.set("chat-product", [0, 1].map(index => ({ ...source, id: `short-${index}`, renderKey: undefined,
        sentAt: new Date(Date.now() + index * 1000).toISOString(), isPinned: false,
        content: { kind: "text" as const, text: `Short conversation ${index}` } })));
      const histories = new Map(state.histories);
      histories.set("chat-product", { loading: false, hasMore: false, initialized: true });
      telegramStore.setState({ messages, histories, loadMoreHistory: async () => undefined });
    }, storePath);
    await page.evaluate(async path => {
      const { conversationScrollMemory, conversationVirtuosoSnapshots } = await import(path);
      conversationScrollMemory.delete("default:chat-product");
      conversationVirtuosoSnapshots.delete("default:chat-product");
    }, memoryPath);
    await select(page, "chat-product");
    await settled(page);
    await expect(page.locator(".jump-to-latest")).toHaveCount(0);
    await expect.poll(() => latestMessageBottomGap(page)).toBeLessThanOrEqual(13 * scale / 100);
    await select(page, "chat-mia");
    const memory = await savedPosition(page);
    expect(memory.anchorOffset).toBeGreaterThan(200);
    const anchor = { messageId: memory.anchorMessageId!, offset: memory.anchorOffset! };
    await appendMessages(page, count, "short-away");
    await select(page, "chat-product");
    if (count === 1) {
      await settled(page);
      await expect.poll(() => latestMessageBottomGap(page)).toBeLessThanOrEqual(13 * scale / 100);
      await expect(page.locator(".jump-to-latest")).toHaveCount(0);
      await expect(page.locator('[data-message-id="short-1"]')).toBeVisible();
    } else await expectAnchor(page, anchor);
    await select(page, "chat-mia");
    await select(page, "chat-product");
    if (count === 1) {
      await settled(page);
      await expect.poll(() => latestMessageBottomGap(page)).toBeLessThanOrEqual(13 * scale / 100);
    } else await expectAnchor(page, anchor);
    if (count === 1) await page.locator(".message-list").press("End");
    else await page.getByRole("button", { name: `跳到最新消息，${count} 条新消息` }).click();
    await expect(page.locator(`[data-message-id="short-away-${count - 1}"]`)).toBeVisible();
    await expect.poll(() => latestMessageBottomGap(page)).toBeLessThanOrEqual(13 * scale / 100);
  });
}

test("explicit latest navigation cancels an entry anchor that is still loading", async ({ page }) => {
  await page.goto("/");
  await settled(page);
  await scrollAwayFromBottom(page);
  await select(page, "chat-mia");
  const memory = await savedPosition(page);
  await suspendAnchorLoad(page, memory.anchorMessageId!);
  await select(page, "chat-product");
  await expect.poll(() => page.evaluate(() => Boolean((window as typeof window & { __releaseEntryLoad?: () => void }).__releaseEntryLoad)))
    .toBe(true);
  await expect(page.locator("[data-conversation-switch-snapshot]")).toHaveCount(0);
  await select(page, "chat-product");
  await settled(page);
  await expect(page.locator('[data-message-id="p-video"]')).toBeVisible();
  await releaseAnchorLoad(page);
  await expect.poll(() => latestMessageBottomGap(page)).toBeLessThanOrEqual(13);
  expect((await savedPosition(page)).followLatest).toBe(true);
});

const expectFittingTail = async (page: Page, boundary: string, last: string) => {
  await settled(page);
  await expect.poll(() => latestMessageBottomGap(page)).toBeLessThanOrEqual(16);
  await expect(page.locator(".jump-to-latest")).toHaveCount(0);
  for (const id of [boundary, last]) {
    await expect.poll(() => page.locator(`[data-message-id="${id}"]`).evaluate(row => {
      const bounds = row.getBoundingClientRect();
      const viewport = row.closest(".message-list")!.getBoundingClientRect();
      return bounds.top >= viewport.top - 1 && bounds.bottom <= viewport.bottom + 1;
    })).toBe(true);
  }
};

for (const scale of [100, 125]) {
  test(`a fitting tail is already aligned on the first visible frame (${scale}%)`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/");
    await settled(page);
    await page.evaluate(async ({ path, scale }) => {
      const { preferencesStore } = await import(path);
      preferencesStore.setState({ interfaceScale: scale });
    }, { path: "/src/store/preferencesStore.ts", scale });
    await expect.poll(() => latestMessageBottomGap(page)).toBeLessThanOrEqual(16);
    await select(page, "chat-mia");
    const memory = await savedPosition(page);
    await appendMessages(page, 3, "fit");
    await page.evaluate(({ boundary, last }) => {
      type Frame = { boundaryTop: number; lastBottom: number; gap: number };
      const state = window as typeof window & { __entryFrames?: Frame[] };
      state.__entryFrames = [];
      const sample = () => requestAnimationFrame(() => setTimeout(() => {
        const list = document.querySelector<HTMLElement>(".message-list");
        const first = list?.querySelector(`[data-message-id="${boundary}"]`);
        const end = list?.querySelector(`[data-message-id="${last}"]`);
        if (list && first && getComputedStyle(list).visibility === "visible") {
          const viewport = list.getBoundingClientRect();
          state.__entryFrames!.push({ boundaryTop: first.getBoundingClientRect().top - viewport.top,
            lastBottom: end ? viewport.bottom - end.getBoundingClientRect().bottom : -Infinity,
            gap: list.scrollHeight - list.clientHeight - list.scrollTop });
        }
        if (state.__entryFrames!.length < 12) sample();
      }, 0));
      sample();
    }, { boundary: memory.lastKnownMessageId!, last: "fit-2" });
    await select(page, "chat-product");
    await expectFittingTail(page, memory.lastKnownMessageId!, "fit-2");
    await expect.poll(() => page.evaluate(() => (window as typeof window & { __entryFrames?: unknown[] }).__entryFrames?.length))
      .toBe(12);
    const frames = await page.evaluate(() => (window as typeof window & {
      __entryFrames: { boundaryTop: number; lastBottom: number; gap: number }[];
    }).__entryFrames);
    expect(frames.every(frame => frame.boundaryTop >= -1 && frame.lastBottom >= -1 && Math.abs(frame.gap) <= 1),
      JSON.stringify(frames)).toBe(true);
    await appendMessages(page, 1, "following-fit");
    await expectFittingTail(page, memory.lastKnownMessageId!, "following-fit-0");
  });
}

test("one small arrival never takes a reader away from history", async ({ page }) => {
  await page.goto("/");
  await settled(page);
  await scrollAwayFromBottom(page);
  await select(page, "chat-mia");
  const memory = await savedPosition(page);
  await appendMessages(page, 1, "history-arrival");
  await select(page, "chat-product");
  await expectAnchor(page, { messageId: memory.anchorMessageId!, offset: memory.anchorOffset! });
  await expect(page.getByRole("button", { name: "跳到最新消息，1 条新消息" })).toBeVisible();
});

test("one tall text arrival preserves the old reading viewport", async ({ page }) => {
  await page.goto("/");
  await settled(page);
  await select(page, "chat-mia");
  const memory = await savedPosition(page);
  await appendMessages(page, 1, "tall");
  await page.evaluate(async path => {
    const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
    const state = telegramStore.getState();
    const messages = new Map(state.messages);
    messages.set("chat-product", messages.get("chat-product")!.map(message => message.id === "tall-0"
      ? { ...message, content: { kind: "text", text: Array.from({ length: 60 }, (_, i) => `Line ${i}`).join("\n") } }
      : message));
    telegramStore.setState({ messages });
  }, storePath);
  await select(page, "chat-product");
  await expectAnchor(page, { messageId: memory.anchorMessageId!, offset: memory.anchorOffset! });
  await expect(page.getByRole("button", { name: "跳到最新消息，1 条新消息" })).toBeVisible();
});

for (const height of [600, 1200]) {
  test(`one photo arrival uses the actual ${height}px viewport height`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height });
    await page.goto("/");
    await settled(page);
    await select(page, "chat-mia");
    const memory = await savedPosition(page);
    await appendMessages(page, 1, "photo-fit");
    await page.evaluate(async path => {
      const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
      const state = telegramStore.getState();
      const messages = new Map(state.messages);
      messages.set("chat-product", messages.get("chat-product")!.map(message => message.id === "photo-fit-0"
        ? { ...message, content: { kind: "media", mediaType: "photo", fileName: "portrait.jpg", sizeLabel: "1 KB",
          width: 600, height: 1800 } } : message));
      telegramStore.setState({ messages });
    }, storePath);
    await select(page, "chat-product");
    if (height === 1200) await expectFittingTail(page, memory.lastKnownMessageId!, "photo-fit-0");
    else await expectAnchor(page, { messageId: memory.anchorMessageId!, offset: memory.anchorOffset! });
  });
}

test("an unknown photo size preserves the checkpoint even after its dimensions arrive", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto("/");
  await settled(page);
  await select(page, "chat-mia");
  const memory = await savedPosition(page);
  await appendMessages(page, 1, "unknown-photo");
  await page.evaluate(async path => {
    const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
    const state = telegramStore.getState();
    const messages = new Map(state.messages);
    messages.set("chat-product", messages.get("chat-product")!.map(message => message.id === "unknown-photo-0"
      ? { ...message, content: { kind: "media", mediaType: "photo", fileName: "unknown.jpg", sizeLabel: "1 KB" } }
      : message));
    telegramStore.setState({ messages });
  }, storePath);
  await select(page, "chat-product");
  const anchor = { messageId: memory.anchorMessageId!, offset: memory.anchorOffset! };
  await expectAnchor(page, anchor);
  await page.evaluate(async path => {
    const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
    const state = telegramStore.getState();
    const messages = new Map(state.messages);
    messages.set("chat-product", messages.get("chat-product")!.map(message => message.id === "unknown-photo-0"
      ? { ...message, content: { ...message.content, width: 100, height: 100 } } : message));
    telegramStore.setState({ messages });
  }, storePath);
  await expectAnchor(page, anchor);
  await expect(page.getByRole("button", { name: "跳到最新消息，1 条新消息" })).toBeVisible();
});

test("a missing old tail cannot opt a saved viewport into following", async ({ page }) => {
  await page.goto("/");
  await settled(page);
  await select(page, "chat-mia");
  const memory = await savedPosition(page);
  expect(memory.anchorMessageId).not.toBe(memory.lastKnownMessageId);
  await appendMessages(page, 1, "missing-tail");
  await page.evaluate(async ({ path, id }) => {
    const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
    const messages = new Map(telegramStore.getState().messages);
    messages.set("chat-product", messages.get("chat-product")!.filter(message => message.id !== id));
    telegramStore.setState({ messages });
  }, { path: storePath, id: memory.lastKnownMessageId });
  await select(page, "chat-product");
  await settled(page);
  // Deleting a tall tail can clamp the old offset at the reachable bottom.
  await expect(page.locator(`[data-message-id="${memory.anchorMessageId}"]`)).toBeVisible();
  expect((await savedPosition(page)).followLatest).toBe(false);
});

test("switching away during first unread positioning does not save a provisional scroll position", async ({ page }) => {
  await delayedChannelPins(page);
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      if (!document.querySelector('.message-list.is-entry-positioning [data-message-id="post-28"]')) return;
      observer.disconnect();
      document.querySelector<HTMLElement>('.chat-list[data-active=true] [data-chat-id="chat-chen"]')!.click();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await select(page, "chat-release");
  await expect(page.locator(".conversation-title strong")).toHaveText("陈默");
  await settled(page);
  expect(await page.evaluate(async path => {
    const state = await import(path) as typeof import("../../src/hooks/conversationScrollState");
    return state.hasConversationScrollMemory("default", "chat-release");
  }, memoryPath)).toBe(false);
  await select(page, "chat-release");
  await settled(page);
  await expect(page.locator('[data-message-id="post-29"]')).toBeInViewport();
  await resolveChannelPins(page);
  expect(Math.abs(await bottomGap(page))).toBeLessThanOrEqual(1);
});

test("leaving during fit measurement retains the original checkpoint", async ({ page }) => {
  await page.goto("/");
  await settled(page);
  await select(page, "chat-mia");
  const memory = await savedPosition(page);
  await appendMessages(page, 1, "interrupted-fit");
  await page.evaluate(boundary => {
    const observer = new MutationObserver(() => {
      if (!document.querySelector(`.message-list.is-entry-positioning [data-message-id="${boundary}"]`)) return;
      observer.disconnect();
      document.querySelector<HTMLElement>('.chat-list[data-active=true] [data-chat-id="chat-chen"]')!.click();
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  }, memory.lastKnownMessageId!);
  await select(page, "chat-product");
  await expect(page.locator(".conversation-title strong")).toHaveText("陈默");
  await settled(page);
  expect(await savedPosition(page)).toEqual(memory);
  await select(page, "chat-product");
  await expectFittingTail(page, memory.lastKnownMessageId!, "interrupted-fit-0");
});

test("arrivals during hidden fit measurement cannot skip unread messages", async ({ page }) => {
  await page.goto("/");
  await settled(page);
  await select(page, "chat-mia");
  const memory = await savedPosition(page);
  await appendMessages(page, 1, "measuring-fit");
  await page.evaluate(async ({ path, boundary }) => {
    const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
    const observer = new MutationObserver(() => {
      if (!document.querySelector(`.message-list.is-entry-positioning [data-message-id="${boundary}"]`)) return;
      observer.disconnect();
      requestAnimationFrame(() => {
        const messages = new Map(telegramStore.getState().messages);
        const current = messages.get("chat-product")!;
        const last = current.at(-1)!;
        messages.set("chat-product", [...current, ...Array.from({ length: 20 }, (_, index) => ({
          ...last, id: `during-fit-${index}`, sentAt: new Date(Date.now() + 1000 + index * 1000).toISOString(),
          content: { kind: "text" as const, text: `Arrived during measurement ${index}` },
        }))]);
        telegramStore.setState({ messages });
      });
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  }, { path: storePath, boundary: memory.lastKnownMessageId! });
  await select(page, "chat-product");
  await expectAnchor(page, { messageId: memory.anchorMessageId!, offset: memory.anchorOffset! });
  await expect(page.getByRole("button", { name: "跳到最新消息，21 条新消息" })).toBeVisible();
});

test("a partial history projection cannot treat one visible arrival as the complete new tail", async ({ page }) => {
  await page.goto("/");
  await settled(page);
  await select(page, "chat-mia");
  const memory = await savedPosition(page);
  await appendMessages(page, 20, "partial-fit");
  await page.evaluate(async path => {
    const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
    const state = telegramStore.getState();
    const histories = new Map(state.histories);
    histories.set("chat-product", { ...histories.get("chat-product")!, view: {
      id: "context:partial-fit", excludedIds: new Set(),
      messageIds: new Set(state.messages.get("chat-product")!
        .filter(message => !message.id.startsWith("partial-fit-") || message.id === "partial-fit-0")
        .map(message => message.id)),
    } });
    telegramStore.setState({ histories });
  }, storePath);
  await select(page, "chat-product");
  await expectAnchor(page, { messageId: memory.anchorMessageId!, offset: memory.anchorOffset! });
  expect((await savedPosition(page)).followLatest).toBe(false);
});
