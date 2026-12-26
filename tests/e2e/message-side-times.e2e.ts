import { expect, test, type Page } from "@playwright/test";
import type { Message } from "../../src/telegram/types";

async function openTimeline(page: Page) {
  await page.goto("/");
  await page.locator('.chat-list[data-active=true] [data-chat-id="chat-product"]').click();
  await expect(page.locator(".message-list")).toHaveAttribute("aria-busy", "false");
  await page.evaluate(async () => {
    const { telegramStore } = await import("/src/store/telegramStore.ts" as string) as typeof import("../../src/store/telegramStore");
    const state = telegramStore.getState();
    const times = ["04:24:00", "04:25:00", "04:26:00", "04:27:00", "04:28:00", "05:27:59", "06:27:59", "06:28:00", "07:28:00"];
    const messages = times.map((time, index): Message => {
      const id = "timing-" + index;
      const outgoing = index >= 7;
      const sentAt = new Date(`2026-08-01T${time}`).toISOString();
      return { id, chatId: "chat-product", senderId: outgoing ? "self" : "u-chen", sentAt, outgoing,
        editedAt: index === 5 || index === 8 ? sentAt : undefined,
        delivery: outgoing ? "read" : "sent",
        content: { kind: "text", text: ["刚才那几条广告又刷屏了", "我先加一组关键词？", "再看下链接", "先不全拦",
          "还要发文档", "把链接也一起拦掉吗？", "对，重复发的再折叠就行", "那就先试一天", "明天再看看有没有误伤"][index] } };
    });
    telegramStore.setState({ messages: new Map(state.messages).set("chat-product", messages) });
  });
  await expect(page.locator('[data-message-id="timing-8"]')).toBeVisible();
}

for (const width of [1366, 390]) test(`time segments and mirrored details preserve message geometry at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 950 });
  await openTimeline(page);
  const list = page.locator(".message-list");
  await expect(list.locator(".message-day time")).toHaveText(["04:24", "06:27", "07:28"]);
  await expect(list.locator(".message-bubble .message-meta, .message-delivery-status")).toHaveCount(0);
  await page.mouse.move(0, 0);
  const toggle = page.getByRole("button", { name: "逐条时间" });
  const incoming = list.locator('[data-message-id="timing-5"]');
  const outgoing = list.locator('[data-message-id="timing-8"]');
  // Compare in layout coordinates, independent of the list's entrance transform.
  const layout = () => list.locator(".message-bubble").evaluateAll(elements =>
    elements.map(element => {
      const box = element as HTMLElement;
      return [box.offsetWidth, box.offsetHeight, box.offsetTop, box.offsetLeft];
    }));
  const before = await layout();
  for (const row of [incoming, outgoing]) {
    const bubble = row.locator(".message-bubble");
    const meta = row.locator(".message-meta");
    await expect(meta).toHaveCSS("opacity", "0");
    await expect(row.locator(".message-bubble-shell")).toHaveAccessibleDescription(/\d{2}:\d{2}:\d{2}\s*已编辑/);
    await bubble.hover();
    await expect(meta).toHaveCSS("opacity", "1");
    await expect(meta).toContainText("已编辑");
    await expect(meta.locator("time")).toHaveText(row === incoming ? "05:27:59" : "07:28:00");
    const [a, b] = await Promise.all([bubble.boundingBox(), meta.boundingBox()]);
    expect(row === incoming ? b!.x - a!.x - a!.width : a!.x - b!.x - b!.width).toBeGreaterThanOrEqual(5);
    expect(a!.y + a!.height - (b!.y + b!.height)).toBeCloseTo(4, 0);
    await bubble.click();
    await page.mouse.move(0, 0);
    await expect(meta).toHaveCSS("opacity", "1");
    await page.keyboard.press("Escape");
    await expect(meta).toHaveCSS("opacity", "0");
  }
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(list.locator(".message-side .message-meta:visible")).toHaveCount(9);
  expect(await layout()).toEqual(before);
  expect(await list.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return [...element.querySelectorAll(".message-side .message-meta")].every(meta => {
      const rect = meta.getBoundingClientRect();
      return rect.left >= bounds.left && rect.right <= bounds.right;
    });
  })).toBe(true);
  await toggle.click();
  await expect(list.locator(".message-side .message-meta:visible")).toHaveCount(0);
  await page.keyboard.press("Tab");
  await outgoing.locator(".message-bubble-shell").focus();
  await expect(outgoing.locator(".message-meta")).toHaveCSS("opacity", "1");
});

test("multi-select leaves the one-hour separator between selected rows clear", async ({ page }) => {
  await openTimeline(page);
  await page.getByRole("button", { name: "更多操作" }).click();
  await page.getByRole("menuitem", { name: "多选", exact: true }).click();
  for (const index of [4, 5, 6]) {
    const row = page.locator(`[data-message-id="timing-${index}"]`);
    await row.click({ position: { x: 4, y: 10 } });
    await expect(row).toHaveClass(/is-selected/);
  }
  await expect(page.locator('[data-message-id="timing-5"]')).toHaveClass(/joins-selection-before/);
  await expect(page.locator('[data-message-id="timing-6"]')).not.toHaveClass(/joins-selection-before/);
});

test("a touch can reveal and dismiss a timestamp without opening message actions", async ({ browser }) => {
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 360, height: 860 } });
  try {
    await openTimeline(page);
    const row = page.locator('[data-message-id="timing-8"]');
    await row.locator(".message-bubble").tap();
    await expect(row.locator(".message-meta")).toHaveCSS("opacity", "1");
    await row.locator(".message-bubble").tap();
    await expect(row.locator(".message-meta")).toHaveCSS("opacity", "0");
    await row.locator(".message-bubble").tap();
    await page.locator(".message-day").last().tap();
    await expect(row.locator(".message-meta")).toHaveCSS("opacity", "0");
    await expect(page.getByRole("menu")).toHaveCount(0);
  } finally {
    await page.close();
  }
});
