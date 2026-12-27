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

test("a reversed topic change starts from the current marker position and width", async ({ page }) => {
  await page.locator('.chat-list[data-active=true] [data-chat-id="chat-forum"]').click();
  const tabs = page.locator(".forum-topic-tabs");
  await expect(tabs.locator('[data-topic-id="1"]')).toHaveAttribute("aria-selected", "true");
  const frame = await tabs.evaluate(async container => {
    const marker = container.querySelector(".motion-selection-indicator")!;
    const first = container.querySelector<HTMLButtonElement>('[data-topic-id="1"]')!;
    const next = container.querySelector<HTMLButtonElement>('[data-topic-id="12"]')!;
    const sample = (element: Element) => {
      const { x, width } = element.getBoundingClientRect();
      return { x, width };
    };
    next.click();
    await new Promise(requestAnimationFrame);
    const forward = marker.getAnimations()[0];
    forward.pause();
    forward.currentTime = 30;
    const before = sample(marker);
    first.click();
    await new Promise(requestAnimationFrame);
    const reverse = marker.getAnimations()[0];
    reverse.pause();
    reverse.currentTime = 0;
    return {
      before, after: sample(marker), first: sample(first), next: sample(next),
      duration: reverse.effect?.getTiming().duration,
    };
  });
  expect(frame.duration).toBe(motionDuration.standard);
  expect(frame.before.width).toBeGreaterThan(frame.first.width);
  expect(frame.before.width).toBeLessThan(frame.next.width);
  expect(frame.after.x).toBeCloseTo(frame.before.x, 1);
  expect(frame.after.width).toBeCloseTo(frame.before.width, 1);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const marker = tabs.locator(".motion-selection-indicator");
  await expect.poll(() => marker.evaluate(element => element.getAnimations().length)).toBe(0);
  await expect(marker).toHaveCSS("width", frame.first.width + "px");
  await tabs.locator('[data-topic-id="12"]').click();
  expect(await marker.evaluate(element => element.getAnimations().length)).toBe(0);
  await expect(marker).toHaveCSS("width", frame.next.width + "px");
});

test("the folder marker follows the selected button through zoom and a change of axis", async ({ page }) => {
  await page.locator('.rail-actions [data-folder-id="folder:work"]').click();
  await page.evaluate(() => { document.documentElement.style.zoom = "1.25"; });
  const rail = page.locator(".rail-actions");
  for (const width of [1280, 390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(rail).toBeVisible();
    await expect.poll(() => rail.evaluate(container => {
      const button = container.querySelector(".rail-button.is-active")!.getBoundingClientRect();
      const marker = container.querySelector(".motion-selection-indicator")!.getBoundingClientRect();
      return Math.max(...(["x", "y", "width", "height"] as const).map(key => Math.abs(button[key] - marker[key])));
    })).toBeLessThan(1);
  }
});
