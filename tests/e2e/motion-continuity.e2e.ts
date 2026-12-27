import { expect, test } from "@playwright/test";
import { motionDistance, motionDuration, motionEasing } from "../../src/utils/motionTokens";

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  await expect(page.locator(".message-list")).toHaveAttribute("aria-busy", "false");
});

test("CSS and scripted transitions use the same motion scale", async ({ page }) => {
  const expected = {
    ...Object.fromEntries(Object.entries(motionDuration).map(([name, ms]) =>
      ["--motion-duration-" + (name === "contextMenu" ? "context-menu" : name), ms + "ms"])),
    ...Object.fromEntries(Object.entries(motionDistance).map(([name, px]) => ["--motion-distance-" + name, px + "px"])),
    ...Object.fromEntries(Object.entries(motionEasing).map(([name, easing]) => ["--motion-ease-" + name, easing])),
  };
  expect(await page.evaluate(names => {
    const style = getComputedStyle(document.documentElement);
    return Object.fromEntries(names.map(name => [name, style.getPropertyValue(name).trim()]));
  }, Object.keys(expected))).toEqual(expected);
});

test("the side clock stays visible during the fade and hides afterwards", async ({ page }) => {
  const row = page.locator('[data-message-id="p-poll"]');
  const time = row.locator(".message-side .message-meta");
  await row.locator(".message-bubble").hover();
  await expect(time).toHaveCSS("opacity", "1");
  await time.evaluate(element => {
    element.addEventListener("transitionrun", () => {
      for (const effect of element.getAnimations()) {
        effect.pause();
        effect.currentTime = 60;
      }
    }, { once: true });
  });
  await page.mouse.move(0, 0);
  await expect.poll(() => time.evaluate(element => element.getAnimations().some(a => a.playState === "paused"))).toBe(true);
  await expect(time).toHaveCSS("visibility", "visible");
  const opacity = await time.evaluate(element => Number(getComputedStyle(element).opacity));
  expect(opacity).toBeGreaterThan(0);
  expect(opacity).toBeLessThan(1);
  await time.evaluate(element => element.getAnimations().forEach(animation => animation.play()));
  await expect(time).toHaveCSS("visibility", "hidden");
});

test("reply exit frees the row immediately without moving the editor or retaining input", async ({ page }) => {
  const composer = page.locator(".composer-wrap");
  const height = await composer.evaluate(element => element.getBoundingClientRect().height);
  await page.locator('[data-message-id="p-poll"] .message-bubble').click({ button: "right" });
  await page.getByRole("menuitem", { name: "回复", exact: true }).click();
  const row = composer.locator('[data-motion-variant="inline"]');
  await expect(row).toHaveAttribute("data-motion-state", "entered");
  const sample = await row.evaluate(async element => {
    const editor = document.querySelector(".composer-input")!;
    const top = editor.getBoundingClientRect().top;
    element.querySelector("button")!.click();
    await new Promise(requestAnimationFrame);
    return {
      inert: element.hasAttribute("inert"),
      height: element.parentElement!.getBoundingClientRect().height,
      delta: editor.getBoundingClientRect().top - top,
      duration: element.firstElementChild!.getAnimations()[0]?.effect?.getTiming().duration,
    };
  });
  expect(sample).toEqual({ inert: true, height, delta: 0, duration: motionDuration.fast });
  await expect(row).toHaveCount(0);
  await expect(composer.locator(".composer-input")).toBeFocused();
});
