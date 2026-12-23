import { expect, test, type Page } from "@playwright/test";

async function start(page: Page, settingsOnly = false) {
  const entry = settingsOnly ? "windows/settingsWindowEntry" : "main";
  await page.route(`**/src/${entry}.tsx*`, async route => {
    const original = settingsOnly ? await (await route.fetch()).text() : "";
    await route.fulfill({
      contentType: "text/javascript",
      body: `import "/tests/e2e/fixtures/mainWindow.ts";\n${original}`,
    });
  });
  await page.goto(settingsOnly ? "/windows/settings-window.html" : "/");
  if (settingsOnly) return;
  await expect(page.locator(".message-list")).toHaveAttribute("aria-busy", "false");
  await expect.poll(() => page.evaluate(() => window.mainWindowTest.stats().listeners)).toBe(1);
}

async function remount(page: Page) {
  const before = await page.evaluate(() => window.mainWindowTest.stats().subscriptions);
  await page.evaluate(() => window.mainWindowTest.mounted(false));
  await expect.poll(() => page.evaluate(() => window.mainWindowTest.stats()))
    .toMatchObject({ listeners: 0, subscriptions: 0 });
  await page.evaluate(() => window.mainWindowTest.mounted(true));
  await expect(page.locator(".message-list")).toHaveAttribute("aria-busy", "false");
  await expect.poll(() => page.evaluate(() => window.mainWindowTest.stats()))
    .toMatchObject({ listeners: 1, subscriptions: before });
}

test("remounting preserves download history without registering or writing it again", async ({ page }) => {
  await page.addInitScript(() => {
    const key = "notgram:managed-downloads:v1";
    localStorage.setItem(key, JSON.stringify([{
      accountId: "default", fileId: 991, fileName: "local.zip",
      requestedAt: "2026-08-13T12:00:00.000Z", status: "pending",
    }]));
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === key) write.call(sessionStorage, "downloadWrites", String(Number(sessionStorage.downloadWrites ?? 0) + 1));
      write.call(this, name, value);
    };
  });
  await start(page);
  await remount(page);
  await page.keyboard.press("Control+j");
  const dialog = page.getByRole("dialog", { name: "下载" });
  await dialog.getByRole("button", { name: "下载 local.zip" }).click();
  await expect.poll(() => page.evaluate(() =>
    JSON.parse(localStorage.getItem("notgram:managed-downloads:v1")!)
  )).toMatchObject([{ fileId: 991, status: "completed" }]);
  const writes = await page.evaluate(() => sessionStorage.downloadWrites);
  await remount(page);
  expect(await page.evaluate(() => window.mainWindowTest.stats().downloads)).toEqual([991]);
  expect(await page.evaluate(() => sessionStorage.downloadWrites)).toBe(writes);
});

test("search and notification clicks keep one listener and select the exact destination after remount", async ({ page }) => {
  await start(page);
  await remount(page);
  await page.locator('.chat-list[data-active=true] [data-chat-id="chat-saved"]').click();
  const before = await page.evaluate(() => window.mainWindowTest.stats());
  await page.getByRole("searchbox").fill("预览");
  await page.locator('[data-search-message-id="p-5"]').click();
  await expect(page.locator('[data-message-id="p-5"]')).toHaveClass(/is-notification-target/);
  await page.evaluate(() => window.mainWindowTest.notify({
    accountId: "default", chatId: "chat-mia", messageId: "m-3",
  }));
  await expect(page.locator('[data-message-id="m-3"]')).toHaveClass(/is-notification-target/);
  await expect(page.getByRole("searchbox")).toHaveValue("");
  const after = await page.evaluate(() => window.mainWindowTest.stats());
  expect(after.selections.slice(before.selections.length)).toEqual(["chat-product", "chat-mia"]);
  expect(after.registrations).toBe(before.registrations);
});

test("back navigation supersedes a pending search result after remount", async ({ page }) => {
  await start(page);
  await remount(page);
  await page.locator('.chat-list[data-active=true] [data-chat-id="chat-product"]').click();
  await page.locator('[data-message-id="p-channel-reply"]')
    .getByRole("button", { name: "打开频道原消息：Release editor" }).click();
  await expect(page.locator(".conversation-title strong")).toHaveText("Release Notes");

  await page.getByRole("searchbox").fill("下午三点");
  const result = page.locator('[data-search-message-id="m-3"]');
  await expect(result).toBeVisible();
  const pending = await page.evaluateHandle(async () => {
    const { telegramStore } = await import("/src/store/telegramStore.ts" as string) as typeof import("../../src/store/telegramStore");
    const { messages, loadMessage } = telegramStore.getState();
    let release: (() => void) | undefined;
    let isCurrent: (() => boolean) | undefined;
    telegramStore.setState({
      messages: new Map(messages).set("chat-mia", []),
      loadMessage(chatId, messageId, options) {
        if (chatId !== "chat-mia" || messageId !== "m-3") return loadMessage(chatId, messageId, options);
        isCurrent = options?.isCurrent;
        return new Promise(resolve => { release = () => resolve(true); });
      },
    });
    return {
      active: () => isCurrent?.(),
      finish: () => { release?.(); },
    };
  });
  await result.click();
  await expect.poll(() => pending.evaluate(request => request.active())).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointerdown", { button: 3 })));
  await expect(page.locator(".conversation-title strong")).toHaveText("产品讨论");
  await pending.evaluate(request => request.finish());
  expect(await pending.evaluate(request => request.active())).toBe(false);
  expect(await page.evaluate(() => window.mainWindowTest.stats().selections)).not.toContain("chat-mia");
  await expect(page.getByRole("searchbox")).toHaveValue("");
  await expect(page.locator(".conversation-title strong")).toHaveText("产品讨论");
});

test("settingsOnly does not subscribe to main window messages or notification clicks", async ({ page }) => {
  await start(page, true);
  await expect(page.locator(".settings-window-content")).toBeVisible();
  await page.waitForFunction(async () => {
    const { telegramStore } = await import("/src/store/telegramStore.ts" as string) as typeof import("../../src/store/telegramStore");
    return telegramStore.getState().phase === "ready";
  });
  expect(await page.evaluate(() => window.mainWindowTest.stats()))
    .toMatchObject({ subscriptions: 0, registrations: 0, listeners: 0, downloads: [] });
});
