import { expect, test, type Page } from "@playwright/test";
import { themeColor } from "./helpers";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const chatSettings = async (page: Page) => {
  await button(page, "设置").click();
  await button(page, "聊天设置").click();
  await expect(page.locator(".palette-preview")).toBeVisible();
};

test("colors and wallpaper update across windows and restore per mode", async ({ page, context }) => {
  await page.goto("/");
  const chat = page.locator(".conversation");
  await expect(chat).toHaveCSS("background-image", "none");
  const original = await themeColor(page, "--color-accent");
  const settings = await context.newPage();
  await settings.goto("/windows/settings-window.html");
  await button(settings, "聊天设置").click();
  await button(settings, "青杉").click();
  await button(settings, "柔和").click();
  await expect(chat).toHaveCSS("background-image", /radial-gradient.*linear-gradient/);
  await expect(page.locator(".chat-sidebar")).toHaveCSS("background-image", "none");
  await expect.poll(() => themeColor(page, "--color-accent")).not.toBe(original);
  await settings.getByLabel("强调色（HEX）", { exact: true }).fill("#961642");
  await settings.getByLabel("聊天底色（HEX）", { exact: true }).fill("FFECEE");
  await expect(chat).toHaveCSS("background-color", "rgb(245, 239, 239)");
  await expect.poll(() => themeColor(page, "--color-accent")).toBe("rgb(150, 22, 66)");
  const wallpaper = await chat.evaluate(el => getComputedStyle(el).backgroundImage);
  await settings.getByLabel("发送气泡（HEX）", { exact: true }).fill("#00ff00");
  await settings.getByLabel("接收气泡（HEX）", { exact: true }).fill("#ff00ff");
  await expect(chat).toHaveCSS("background-image", wallpaper);
  await button(settings, "点阵").click();
  await expect(chat).toHaveCSS("background-size", "18px 18px");
  await button(settings, "深色").click();
  await expect(button(settings, "雾蓝")).toHaveAttribute("aria-pressed", "true");
  await button(settings, "暖杏").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "notgram-dark");
  await settings.reload();
  await button(settings, "聊天设置").click();
  await expect(button(settings, "暖杏")).toHaveAttribute("aria-pressed", "true");
  await button(settings, "浅色").click();
  await expect(button(settings, "自定义")).toHaveAttribute("aria-pressed", "true");
  await button(settings, "晴海").click();
  await button(settings, "自定义").click();
  await expect(settings.getByLabel("强调色", { exact: true })).toHaveValue("#961642");
  await expect(settings.getByLabel("聊天底色", { exact: true })).toHaveValue("#ffecee");
  await expect(settings.getByLabel("发送气泡", { exact: true })).toHaveValue("#00ff00");
  await expect(chat).toHaveCSS("background-color", "rgb(245, 239, 239)");
  await button(settings, "恢复配色").click();
  await expect.poll(() => themeColor(page, "--color-accent")).toBe(original);
  await expect(button(settings, "点阵")).toHaveAttribute("aria-pressed", "true");
  await button(settings, "恢复显示默认值").click();
  await expect(chat).toHaveCSS("background-image", "none");
  await button(settings, "深色").click();
  await expect(button(settings, "雾蓝")).toHaveAttribute("aria-pressed", "true");
});

test("titles and badge priority stay independent of presets, custom red and badge placement", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".message-list.is-entry-ready")).toBeVisible();
  await page.evaluate(async path => {
    const { telegramStore } = await import(path) as typeof import("../../src/store/telegramStore");
    const chats = new Map(telegramStore.getState().chats);
    chats.set("chat-chen", { ...chats.get("chat-chen")!, unreadCount: 2, unreadReactionCount: 1, muted: true });
    telegramStore.setState({ chats });
  }, "/src/store/telegramStore.ts");

  const row = (id: string) => page.locator('.chat-list[data-active=true] [data-chat-id="chat-' + id + '"]');
  const mention = row("forum").locator(".unread-count");
  const reaction = row("chen").locator(".unread-count");
  const normal = row("mia").locator(".unread-count");
  await expect(mention.locator(".lucide-at-sign")).toHaveCount(1);
  await expect(reaction.locator(".lucide-heart")).toHaveCount(1);
  await expect(reaction).toHaveClass(/is-muted/);
  await expect(reaction).toHaveText("2");
  await expect(normal).not.toHaveClass(/unread-count-avatar/);
  await chatSettings(page);
  for (const mode of ["浅色", "深色"]) {
    await button(page, mode).click();
    const regular = await themeColor(page, "--color-unread-badge");
    const alert = await themeColor(page, "--color-attention-badge");
    const ink = await themeColor(page, "--color-text-primary");
    for (const preset of ["雾蓝", "青杉", "暖杏", "蔷薇", "晴海", "鸢尾", "自定义"]) {
      await button(page, preset).click();
      if (preset === "自定义") await page.getByLabel("强调色", { exact: true }).fill("#ff0033");
      const rgb = (await themeColor(page, "--color-bg-canvas")).match(/\d+/g)!.map(Number);
      expect(Math.max(...rgb) - Math.min(...rgb)).toBeLessThanOrEqual(mode === "浅色" ? 6 : 4);
      await expect(normal).toHaveCSS("background-color", regular);
      await expect(mention).toHaveCSS("background-color", alert);
      await expect(reaction).toHaveCSS("background-color", alert);
      await expect(row("product").locator(".chat-row-topline strong")).toHaveCSS("color", ink);
      await expect(row("mia").locator(".chat-row-topline strong")).toHaveCSS("color", ink);
      await expect(row("product").locator(".chat-preview-sender")).toHaveCSS("color", await themeColor(page, "--color-text-link"));
    }
    await button(page, "头像右下角").click();
    await expect(mention).toHaveClass(/unread-count-avatar/);
    await expect(reaction).toHaveCSS("background-color", alert);
    await expect(normal).toHaveCSS("background-color", regular);
  }
});

test("palette controls fit a narrow window and respect forced colors", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 720 });
  await page.goto("/windows/settings-window.html");
  await button(page, "聊天设置").click();
  await button(page, "蔷薇").click();
  await button(page, "柔和").click();
  const preview = page.locator(".palette-preview");
  await expect(preview).toHaveCSS("background-image", /gradient/);
  expect(await page.locator(".chat-palette").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.emulateMedia({ forcedColors: "active" });
  await expect(preview).toHaveCSS("background-image", "none");
  await expect(page.locator("html")).toHaveCSS("--color-accent", "Highlight");
});
