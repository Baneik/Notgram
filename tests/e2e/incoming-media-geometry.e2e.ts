import { expect, test } from "@playwright/test";
import { revealVirtualMessage, scrollAwayFromBottom } from "./helpers";
import type { Message, MessageRichMedia } from "../../src/telegram/types";

for (const autoDownloadImages of [true, false]) {
  test(`a rich photo upgrades its embedded preview (automatic: ${autoDownloadImages})`, async ({ page }) => {
    await page.goto("/");
    await page.locator('.chat-list[data-active=true] [data-chat-id="chat-product"]').click();
    await expect(page.locator('[data-message-id="p-video"]')).toBeVisible();
    await expect(page.getByRole("log", { name: "消息列表" })).toHaveAttribute("aria-busy", "false");

    const fixture = { autoDownloadImages, original: 901003, thumbnail: 901001, requestsKey: "rich-photo-requests" };
    await page.evaluate(async ({ autoDownloadImages, original, thumbnail, requestsKey }) => {
      const { telegramStore } = await import("/src/store/telegramStore.ts" as string) as typeof import("../../src/store/telegramStore");
      const { preferencesStore } = await import("/src/store/preferencesStore.ts" as string) as typeof import("../../src/store/preferencesStore");
      const { mapTdMessageContent } = await import("/src/telegram/tdlibMapper.ts" as string) as typeof import("../../src/telegram/tdlibMapper");
      preferencesStore.setState({ autoDownloadImages, autoDownloadLimitMb: 10 });
      const canvas = document.createElement("canvas");
      canvas.width = 40;
      canvas.height = 26;
      const size = (id: number, width: number, height: number) => ({
        "@type": "photoSize", width, height,
        photo: { "@type": "file", id, size: width * height, local: { can_be_downloaded: true } },
      });
      const content = mapTdMessageContent({
        "@type": "messageRichMessage",
        message: { "@type": "richMessage", is_full: true, blocks: [{
          "@type": "pageBlockPhoto",
          photo: {
            minithumbnail: { data: canvas.toDataURL("image/jpeg").split(",")[1], width: 40, height: 26 },
            sizes: [size(thumbnail, 320, 208), size(original - 1, 800, 520), size(original, 1080, 702)],
          },
        }] },
      });
      const requests: string[] = [];
      const record = (action: string, fileId: number) => {
        requests.push(`${action}:${fileId}`);
        sessionStorage.setItem(requestsKey, JSON.stringify(requests));
      };
      const state = telegramStore.getState();
      const source = state.messages.get("chat-product")!.find(message => message.id === "p-video")!;
      telegramStore.setState({
        cacheFile: async (fileId, priority) => {
          if (fileId >= thumbnail && fileId <= original) record("cache", fileId);
          else await state.cacheFile(fileId, priority);
        },
        downloadFile: async (fileId, fileName) => {
          if (fileId !== original) return state.downloadFile(fileId, fileName);
          record("download", fileId);
          return "photo.jpg";
        },
        messages: new Map(state.messages).set(source.chatId, [{
          ...source, id: "rich-photo-download", outgoing: false, canSave: true,
          replyTo: undefined, permissions: undefined, content,
        }]),
      });
    }, fixture);

    const photo = page.locator('[data-message-id="rich-photo-download"] .rich-media-photo');
    const image = photo.locator('img[data-image-state="ready"]');
    await expect(image).toHaveJSProperty("naturalWidth", 40);
    const expectedCalls = [`cache:${autoDownloadImages ? fixture.original : fixture.thumbnail}`];
    const requests = () => page.evaluate(key => JSON.parse(sessionStorage.getItem(key) ?? "[]"), fixture.requestsKey);
    await expect.poll(requests).toEqual(expectedCalls);

    const download = photo.getByRole("button", { name: "下载 图片" });
    if (!autoDownloadImages) {
      await download.click();
      expectedCalls.push(`download:${fixture.original}`);
      await expect.poll(requests).toEqual(expectedCalls);
    }

    await page.evaluate(async fileId => {
      const { telegramStore } = await import("/src/store/telegramStore.ts" as string) as typeof import("../../src/store/telegramStore");
      const { updateMessageFile } = await import("/src/telegram/messageFileState.ts" as string) as typeof import("../../src/telegram/messageFileState");
      const canvas = document.createElement("canvas");
      canvas.width = 1080;
      canvas.height = 702;
      const state = telegramStore.getState();
      const messages = state.messages.get("chat-product")!;
      telegramStore.setState({ messages: new Map(state.messages).set("chat-product", messages.map(message =>
        message.id === "rich-photo-download" ? updateMessageFile(message, {
          fileId, localPath: canvas.toDataURL("image/jpeg"), isDownloaded: true, sizeLabel: "740 KB",
        }) : message,
      )) });
    }, fixture.original);
    await expect(image).toHaveJSProperty("naturalWidth", 1080);
    await expect(download).toHaveCount(0);
  });
}

interface Scenario {
  mediaType: "video" | "photo" | "animation";
  width: number;
  spoiler: boolean;
  detached: boolean;
  missingSize: boolean;
  scale?: number;
  reducedMotion?: boolean;
  collection?: boolean;
  fullSource?: boolean;
}

const scenarios: Scenario[] = [
  { mediaType: "video", width: 1366, spoiler: false, detached: false, missingSize: false },
  { mediaType: "video", width: 390, spoiler: true, detached: false, missingSize: false },
  { mediaType: "photo", width: 1366, spoiler: false, detached: false, missingSize: false },
  { mediaType: "animation", width: 390, spoiler: true, detached: false, missingSize: false },
  { mediaType: "video", width: 1366, spoiler: false, detached: true, missingSize: false },
  { mediaType: "photo", width: 1366, spoiler: false, detached: false, missingSize: true },
  { mediaType: "video", width: 1366, spoiler: false, detached: false, missingSize: true },
  { mediaType: "photo", width: 1366, spoiler: false, detached: false, missingSize: false, collection: true, fullSource: true },
  { mediaType: "animation", width: 1366, spoiler: false, detached: false, missingSize: false, fullSource: true },
  { mediaType: "video", width: 390, spoiler: true, detached: false, missingSize: false, scale: 125, reducedMotion: true },
];
for (const scenario of scenarios) {
  test(`incoming rich ${scenario.mediaType} keeps its frame through delayed previews (${JSON.stringify(scenario)})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: scenario.width, height: 812 });
    await page.goto("/");
    if (scenario.width < 600) await page.locator('.chat-list[data-active=true] [data-chat-id="chat-product"]').click();
    if (scenario.scale || scenario.reducedMotion) await page.evaluate(async (scenario) => {
      const { preferencesStore } = await (0, eval)('import("/src/store/preferencesStore.ts")') as typeof import("../../src/store/preferencesStore");
      preferencesStore.setState({ interfaceScale: scenario.scale ?? 100, reduceMotion: scenario.reducedMotion ?? false });
    }, scenario);
    const list = page.getByRole("log", { name: "消息列表" });
    await expect(list).toHaveAttribute("aria-busy", "false");
    await expect.poll(() => list.evaluate(e => e.scrollHeight - e.clientHeight - e.scrollTop)).toBeLessThanOrEqual(1);
    if (scenario.detached) await scrollAwayFromBottom(page);

    await page.evaluate(async (scenario) => {
      const { telegramStore } = await (0, eval)('import("/src/store/telegramStore.ts")') as typeof import("../../src/store/telegramStore");
      const { markMessageEntrance } = await (0, eval)('import("/src/utils/messageEntrance.ts")') as typeof import("../../src/utils/messageEntrance");
      const media: MessageRichMedia = {
        mediaType: scenario.mediaType, fileName: "received-media", sizeLabel: "4 MB", duration: 9,
        width: scenario.missingSize ? undefined : 1080, height: scenario.missingSize ? undefined : 1420,
        hasSpoiler: scenario.spoiler, autoplay: false, loop: false, url: scenario.mediaType === "photo" ? "https://example.com/photo" : undefined,
      };
      const message: Message = {
        id: "incoming-geometry", chatId: "chat-product", senderId: "u-chen", outgoing: false,
        sentAt: new Date(Date.now() + 1000).toISOString(), delivery: "sent",
        replyTo: { kind: "message", messageId: "p-1", quote: "Synthetic quoted source" },
        content: { kind: "rich", text: "Synthetic caption Source", isRtl: false, isFull: true,
          blocks: [scenario.collection ? { kind: "collection", layout: "collage", blocks: [{ kind: "media", media }] }
            : { kind: "media", media }, { kind: "paragraph", text: [{ text: "Synthetic caption" }] },
            { kind: "paragraph", text: [{ text: "Source", href: "https://example.com/" }] }] },
      };
      markMessageEntrance(message);
      const state = telegramStore.getState();
      const messages = new Map(state.messages);
      messages.set(message.chatId, [...messages.get(message.chatId)!, message]);
      telegramStore.setState({ messages });
    }, scenario);
    const row = list.locator('[data-message-id="incoming-geometry"]');
    await expect(row).toHaveCount(1);
    await expect(row).toBeVisible();
    await expect(row).not.toHaveClass(/is-entering|is-awaiting/);

    // Sampling begins only after the new message has settled. Preview requests,
    // decoding and source upgrades must not move this established geometry.
    const report = await page.evaluate(async ({ mediaType, detached, fullSource }) => {
      const { telegramStore } = await (0, eval)('import("/src/store/telegramStore.ts")') as typeof import("../../src/store/telegramStore");
      const host = document.querySelector<HTMLElement>('.message-list[role="log"]')!;
      const read = () => {
        const frame = host.querySelector<HTMLElement>('[data-message-id="incoming-geometry"] .rich-media-visual')!;
        const bounds = frame.getBoundingClientRect();
        return { top: host.scrollTop, distance: host.scrollHeight - host.clientHeight - host.scrollTop,
          frameTop: bounds.top, frameWidth: bounds.width, frameHeight: bounds.height };
      };
      let previous = read();
      let stableFrames = 0;
      for (let frame = 0; frame < 40 && stableFrames < 4; frame++) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const next = read();
        stableFrames = Math.abs(next.frameTop - previous.frameTop) < 0.01 &&
          Math.abs(next.frameHeight - previous.frameHeight) < 0.01 ? stableFrames + 1 : 0;
        previous = next;
      }
      const before = read();
      const samples: Array<ReturnType<typeof read>> = [];
      let sampling = true;
      const sample = () => { samples.push(read()); if (sampling) requestAnimationFrame(sample); };
      requestAnimationFrame(sample);
      const update = (patch: Partial<MessageRichMedia>) => {
        const patchBlock = (block: import("../../src/telegram/types").MessageRichBlock): import("../../src/telegram/types").MessageRichBlock =>
          block.kind === "media" ? { ...block, media: { ...block.media, ...patch } }
            : block.kind === "collection" ? { ...block, blocks: block.blocks.map(patchBlock) } : block;
        const messages = new Map(telegramStore.getState().messages);
        messages.set("chat-product", messages.get("chat-product")!.map(message => message.id === "incoming-geometry" && message.content.kind === "rich"
          ? { ...message, content: { ...message.content, blocks: message.content.blocks.map(patchBlock) } } : message));
        telegramStore.setState({ messages });
      };
      const poster = (width: number, height: number) => {
        const canvas = document.createElement("canvas"); canvas.width = width; canvas.height = height;
        canvas.getContext("2d")!.fillRect(0, 0, width, height);
        return canvas.toDataURL("image/png");
      };
      const waitFrames = async (count: number) => {
        for (let i = 0; i < count; i++) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      };
      update({ isDownloading: true, progress: 0.25 });
      await waitFrames(8);
      update({ previewDataUrl: poster(1080, 1420), progress: 0.7 });
      await waitFrames(16);
      update({ previewDataUrl: poster(1920, 1080), isDownloading: false });
      await waitFrames(16);
      update({ previewDataUrl: undefined });
      await waitFrames(8);
      update({ previewDataUrl: poster(1080, 1420) });
      await waitFrames(16);
      if (fullSource) {
        update({ localPath: mediaType === "animation" ? "/mock-video.mp4" : poster(1080, 1420),
          mimeType: mediaType === "animation" ? "video/mp4" : "image/png", isDownloaded: true });
        await waitFrames(16);
      }
      sampling = false;
      const image = host.querySelector<HTMLImageElement>('[data-message-id="incoming-geometry"] img');
      const video = host.querySelector<HTMLVideoElement>('[data-message-id="incoming-geometry"] video');
      return { before, samples, imageReady: Boolean(image?.complete && image.naturalWidth > 0) || Boolean(video && video.readyState >= 2), mediaType, detached };
    }, scenario);
    expect(report.before.frameHeight).toBeGreaterThan(100);
    const error = (key: "frameTop" | "frameHeight" | "frameWidth" | "top") =>
      Math.max(...report.samples.map(sample => Math.abs(sample[key] - report.before[key])));
    expect(error("frameHeight"), JSON.stringify(report)).toBeLessThanOrEqual(0.5);
    expect(error("frameWidth"), JSON.stringify(report)).toBeLessThanOrEqual(0.5);
    expect(error("frameTop"), JSON.stringify(report)).toBeLessThanOrEqual(0.5);
    expect(error("top"), JSON.stringify(report)).toBeLessThanOrEqual(1);
    if (scenario.detached) {
      // The browser can defer an offscreen poster even when Virtuoso has mounted the row.
      // Verify the reader's position before scrolling to check the poster itself.
      await revealVirtualMessage(page, "incoming-geometry");
      await expect(row.locator('.rich-media-visual img[data-image-state="ready"]')).toBeVisible();
    } else {
      expect(report.imageReady).toBe(true);
      expect(Math.max(...report.samples.map(sample => sample.distance)), JSON.stringify(report)).toBeLessThanOrEqual(1);
    }
    if (scenario.spoiler) {
      const before = await row.locator(".rich-media-visual").boundingBox();
      await row.getByRole("button", { name: "显示遮罩媒体" }).click();
      const after = await row.locator(".rich-media-visual").boundingBox();
      expect(after).toEqual(before);
    }
    if (scenario.mediaType === "video" && !scenario.detached && !scenario.missingSize) {
      await page.screenshot({ path: testInfo.outputPath("received-media.png") });
    }
  });
}
