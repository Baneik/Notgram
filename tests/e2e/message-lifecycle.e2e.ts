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
