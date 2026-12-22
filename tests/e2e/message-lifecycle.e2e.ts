import { expect, test, type Page } from "@playwright/test";
import { revealVirtualMessage } from "./helpers";

const failAccountSwitch = (page: Page) => page.evaluate(async () => {
  const { telegramStore } = await import("/src/store/telegramStore.ts" as string) as typeof import("../../src/store/telegramStore");
  const { MockTelegramTransport } = await import("/src/telegram/mockTransport.ts" as string) as typeof import("../../src/telegram/mockTransport");
  const save = MockTelegramTransport.prototype.saveCachedSnapshot;
  MockTelegramTransport.prototype.saveCachedSnapshot = async () => { throw new Error("save interrupted"); };
  try {
    await telegramStore.getState().switchAccount("secondary");
    return telegramStore.getState().accountError;
  } finally {
    MockTelegramTransport.prototype.saveCachedSnapshot = save;
  }
});

for (const via of ["menu", "shortcut"]) {
  test(`a failed account switch cancels raw copy from the ${via} while waiting for focus`, async ({ page }) => {
    await page.goto("/");
    const message = await revealVirtualMessage(page, "p-2");
    await page.evaluate(async () => {
      const { preferencesStore } = await import("/src/store/preferencesStore.ts" as string) as typeof import("../../src/store/preferencesStore");
      preferencesStore.getState().setPreference("developerMode", true);
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async (text: string) => { document.body.dataset.copied = JSON.parse(text).id; },
      } });
      document.hasFocus = () => {
        document.body.dataset.focusChecked = "true";
        return false;
      };
    });
    const shell = message.locator(".message-bubble-shell");
    if (via === "menu") {
      await shell.click({ button: "right" });
      await page.getByRole("menuitem", { name: "COPY", exact: true }).click();
    } else {
      await shell.click({ modifiers: ["Control"] });
    }
    await expect(page.locator("body")).toHaveAttribute("data-focus-checked", "true");
    expect(await failAccountSwitch(page)).toBe("save interrupted");
    await page.evaluate(() => {
      document.hasFocus = () => true;
      window.dispatchEvent(new Event("focus"));
    });
    await expect(page.locator("body")).not.toHaveAttribute("data-copied");
    await expect(page.locator(".operation-error")).toHaveCount(0);
    await shell.click({ modifiers: ["Control"] });
    await expect(page.locator("body")).toHaveAttribute("data-copied", "p-2");
  });
}

test("a callback cannot open a URL or clear an error after leaving the chat", async ({ page }) => {
  await page.goto("/");
  const row = await revealVirtualMessage(page, "p-bot-keyboard");
  await page.evaluate(async () => {
    const { MockTelegramTransport } = await import("/src/telegram/mockTransport.ts" as string) as typeof import("../../src/telegram/mockTransport");
    MockTelegramTransport.prototype.getCallbackQueryAnswer = () => new Promise(resolve => {
      Object.assign(window, { answerBot: () => resolve({ url: "https://example.org", showAlert: false }) });
    });
    window.open = () => { document.body.dataset.opened = "true"; return null; };
  });
  const keyboard = row.locator(".message-inline-keyboard");
  await keyboard.getByRole("button", { name: "下一页" }).click();
  await page.evaluate(async () => {
    const { telegramStore } = await import("/src/store/telegramStore.ts" as string) as typeof import("../../src/store/telegramStore");
    await telegramStore.getState().selectChat("chat-release");
  });
  await expect(keyboard).toHaveCount(0);
  await page.evaluate(async () => {
    const { telegramStore } = await import("/src/store/telegramStore.ts" as string) as typeof import("../../src/store/telegramStore");
    telegramStore.setState({ operationError: "current" });
    (window as typeof window & { answerBot: () => void }).answerBot();
    await new Promise(requestAnimationFrame);
  });
  await expect(page.locator("body")).not.toHaveAttribute("data-opened");
  await expect(page.locator(".operation-error")).toContainText("current");
});

test("a failed switch retires callback feedback during Telegram link resolution", async ({ page }) => {
  await page.goto("/");
  const row = await revealVirtualMessage(page, "p-bot-keyboard");
  await page.evaluate(async () => {
    const { MockTelegramTransport } = await import("/src/telegram/mockTransport.ts" as string) as typeof import("../../src/telegram/mockTransport");
    const original = MockTelegramTransport.prototype.getCallbackQueryAnswer;
    MockTelegramTransport.prototype.getCallbackQueryAnswer = async () => {
      MockTelegramTransport.prototype.getCallbackQueryAnswer = original;
      return { text: "old", showAlert: true, url: "https://t.me/notgram_bot" };
    };
    MockTelegramTransport.prototype.resolveTelegramLink = () => new Promise(resolve => {
      document.body.dataset.resolving = "true";
      Object.assign(window, { finishLink: () => resolve({ chatId: "chat-release" }) });
    });
    window.addEventListener("notgram:telegram-link-opened", () => { document.body.dataset.opened = "true"; });
  });
  const keyboard = row.locator(".message-inline-keyboard");
  const next = keyboard.getByRole("button", { name: "下一页" });
  await next.click();
  await expect(page.locator("body")).toHaveAttribute("data-resolving", "true");
  expect(await failAccountSwitch(page)).toBe("save interrupted");
  await page.evaluate(async () => {
    (window as typeof window & { finishLink: () => void }).finishLink();
    await new Promise(requestAnimationFrame);
  });
  await expect(page.locator("body")).not.toHaveAttribute("data-opened");
  await expect(keyboard.getByRole("alert")).toHaveCount(0);
  await next.click();
  await expect(keyboard.getByRole("status")).toHaveText("机器人已处理操作");
});

test("a discussion comment sharing its channel post ID uses the group for callbacks and raw copy", async ({ page }) => {
  await page.goto("/");
  await page.locator('.chat-list[data-active=true] [data-chat-id="chat-release"]').click();
  await page.evaluate(async () => {
    const { preferencesStore } = await import("/src/store/preferencesStore.ts" as string) as typeof import("../../src/store/preferencesStore");
    const { MockTelegramTransport } = await import("/src/telegram/mockTransport.ts" as string) as typeof import("../../src/telegram/mockTransport");
    const { mockSnapshot } = await import("/src/telegram/mockData.ts" as string) as typeof import("../../src/telegram/mockData");
    preferencesStore.getState().setPreference("developerMode", true);
    const chatId = "chat-product";
    const messageId = "discussion-root";
    const keyboard = mockSnapshot.messages.find(message => message.id === "p-bot-keyboard")!;
    const comment = { ...keyboard, id: "release-post-1", chatId, messageThreadId: messageId };
    MockTelegramTransport.prototype.getMessageThread = async () => ({ chatId, messageId, messages: [comment] });
    MockTelegramTransport.prototype.getMessageThreadHistory = async () => ({ messages: [comment], hasMore: false });
    MockTelegramTransport.prototype.getCallbackQueryAnswer = async (chat, id) => ({ text: [chat, id].join("/"), showAlert: false });
    MockTelegramTransport.prototype.getRawMessage = async (chat, id) => JSON.stringify({ chat, id });
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (text: string) => { document.body.dataset.copied = text; },
    } });
  });
  await page.locator('[data-message-id="release-post-1"]').getByRole("button", { name: "2 条评论" }).click();
  const keyboard = page.locator(".channel-discussion-panel .message-inline-keyboard");
  await keyboard.getByRole("button", { name: "下一页" }).click();
  await expect(keyboard.getByRole("status")).toHaveText("chat-product/release-post-1");
  const comment = page.locator('.channel-discussion-panel [data-message-id="release-post-1"]').filter({ has: page.locator(".message-inline-keyboard") });
  await comment.locator(".message-bubble-shell").click({ button: "right" });
  await page.getByRole("menuitem", { name: "COPY", exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", JSON.stringify({ chat: "chat-product", id: "release-post-1" }));
});
