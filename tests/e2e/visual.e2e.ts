import { expect, test, type Page } from "@playwright/test";
import { messageListMetrics } from "./helpers";

const waitForStableFrame = async (page: Page) => {
  await expect(page.locator(".app-shell")).toBeVisible();
  await expect(page.locator(".message-list-shell:not(.is-positioning) .poll-message")).toBeVisible();
  await expect(page.locator(".message-positioning-placeholder")).toHaveCount(0);
  await expect(page.locator("[data-conversation-switch-snapshot]")).toHaveCount(0);
  await expect(page.locator('.motion-presence[data-motion-state="exiting"]')).toHaveCount(0);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await expect.poll(() => page.locator(".stable-image").evaluateAll((images) => {
    const visible = images.filter((image) => {
      const bounds = image.getBoundingClientRect();
      const style = getComputedStyle(image);
      return bounds.width > 0 && bounds.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    });
    return visible.length === 0 || visible.every((element) => {
      const image = element as HTMLImageElement;
      return image.dataset.imageState === "ready" || (image.complete && image.naturalWidth === 0);
    });
  })).toBe(true);

  // Virtual row measurements can still change the scroll extent after images resolve.
  let lastHeight = 0;
  let stableSamples = 0;
  await expect.poll(async () => {
    const { scrollHeight, distanceBottom } = await messageListMetrics(page);
    stableSamples = scrollHeight === lastHeight ? stableSamples + 1 : 0;
    lastHeight = scrollHeight;
    return stableSamples >= 2 && Math.abs(distanceBottom) <= 1;
  }).toBe(true);

  // The bottom guard permits a one-pixel rounding difference. Only normalize
  // that last pixel for the screenshot after verifying the real landing.
  await page.locator(".message-list").evaluate(list => {
    if (Math.abs(list.scrollHeight - list.clientHeight - list.scrollTop) <= 1) {
      list.scrollTop = list.scrollHeight;
    }
  });
};

// Both motion preferences must settle to the same layout baseline.
for (const width of [390, 768, 1280]) {
  for (const reducedMotion of [false, true]) {
    const motion = reducedMotion ? "reduced" : "full";
    test(`visual motion baseline at ${width}px with ${motion} motion`, { tag: "@visual" }, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: reducedMotion ? "reduce" : "no-preference" });
      await page.setViewportSize({ width, height: 720 });
      await page.goto("/");
      await page.locator('.chat-list[data-active=true] [data-chat-id="chat-product"]').click();
      await expect(page.locator(".conversation-title strong")).toHaveText("产品讨论");
      await expect(page.locator("html")).toHaveAttribute(
        "data-motion",
        reducedMotion ? "reduced" : "full",
      );
      await waitForStableFrame(page);
      const options = page.locator(".poll-message .poll-option");
      await expect(options).toHaveCount(2);
      expect(await options.evaluateAll(buttons => buttons.every(button => {
        const bubble = button.closest(".message-bubble")!.getBoundingClientRect();
        const rect = button.getBoundingClientRect();
        return rect.left >= bubble.left && rect.right <= bubble.right;
      }))).toBe(true);
      await expect(page).toHaveScreenshot(`motion-${width}.png`, {
        animations: "disabled",
        caret: "hide",
        maxDiffPixelRatio: 0.002,
      });
    });
  }
}
