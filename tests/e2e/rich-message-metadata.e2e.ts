import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Message, MessageContent } from "../../src/telegram/types";

const metrics = "ttft:1.64s  tps:46.9t/s  token:6.2k";

async function openProductChat(page: Page) {
  await page.goto("/");
  await page.locator('.chat-list[data-active=true] [data-chat-id="chat-product"]').click();
  await expect(page.locator('[data-message-id="p-video"]')).toBeVisible();
  await expect(page.locator(".message-list")).toHaveAttribute("aria-busy", "false");
}

for (const captionKind of ["credited quote", "linked quote", "table", "paragraph"] as const) {
  for (const width of [1366, 390]) test(`a rich photo sets the width for a ${captionKind} (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openProductChat(page);
    await page.evaluate(async captionKind => {
      const { telegramStore } = await import("/src/store/telegramStore.ts" as string) as typeof import("../../src/store/telegramStore");
      const { mapTdMessageContent } = await import("/src/telegram/tdlibMapper.ts" as string) as typeof import("../../src/telegram/tdlibMapper");
      const plain = (text: string) => ({ "@type": "richTextPlain", text });
      const paragraph = (text: Record<string, unknown>) => ({ "@type": "pageBlockParagraph", text });
      const text = plain("本次更新改进了消息浏览体验。".repeat(8));
      const credit = plain("编辑部");
      const cell = (text: Record<string, unknown>, alignment: "Left" | "Right") => ({
        "@type": "pageBlockTableCell", text, colspan: 1, rowspan: 1,
        align: { "@type": `pageBlockHorizontalAlignment${alignment}` },
        valign: { "@type": "pageBlockVerticalAlignmentMiddle" },
      });
      const caption = {
        "credited quote": { "@type": "pageBlockBlockQuote", credit, blocks: [paragraph(text)] },
        "linked quote": { "@type": "pageBlockBlockQuote", blocks: [paragraph({
          "@type": "richTexts", texts: [plain("编辑部\n"), { "@type": "richTextUrl", url: "https://example.com/", text }],
        })] },
        table: { "@type": "pageBlockTable", cells: [[cell({ "@type": "richTextBold", text }, "Left"), cell(credit, "Right")]] },
        paragraph: paragraph(text),
      }[captionKind];
      const state = telegramStore.getState();
      const source = state.messages.get("chat-product")!.find(message => message.id === "p-video")!;
      const size = captionKind === "paragraph" ? { width: 480, height: 1000 } : { width: 1280, height: 720 };
      const content = mapTdMessageContent({ "@type": "messageRichMessage", message: {
        "@type": "richMessage", is_full: true, is_rtl: false, blocks: [
          { "@type": "pageBlockPhoto", photo: { sizes: [size] } },
          caption,
        ],
      } });
      telegramStore.setState({ messages: new Map(state.messages).set(source.chatId, [{
        ...source, id: "rich-photo-caption", outgoing: false, replyTo: undefined, editedAt: undefined,
        interaction: undefined, content,
      }]) });
    }, captionKind);
    const row = page.locator('[data-message-id="rich-photo-caption"]');
    const caption = row.locator(".rich-message-content > figure + *");
    await expect(caption).toContainText("本次更新改进了消息浏览体验。");
    if (captionKind === "credited quote") await expect(caption.locator("cite")).toHaveText("编辑部");
    if (captionKind === "linked quote") await expect(caption.locator("a")).toHaveAttribute("href", "https://example.com/");
    if (captionKind === "table") await expect(caption.locator("td").last()).toHaveText("编辑部");
    await expect(row.locator(".message-side time")).toHaveCount(1);
    await expect.poll(() => row.evaluate(element => {
      const bubble = element.querySelector(".message-bubble")!.getBoundingClientRect();
      const photo = element.querySelector(".rich-media-visual")!.getBoundingClientRect();
      const caption = element.querySelector<HTMLElement>(".rich-message-content > figure + *")!;
      const bounds = caption.getBoundingClientRect();
      return Math.max(Math.abs(bounds.left - photo.left), Math.abs(bounds.right - photo.right),
        Math.abs((bubble.right - photo.right) - (photo.left - bubble.left)), caption.scrollWidth - caption.clientWidth);
    })).toBeLessThanOrEqual(1);
  });
}

async function showRichMessage(page: Page, tail = metrics) {
  await openProductChat(page);
  await page.evaluate(async tail => {
    const { telegramStore } = await import("/src/store/telegramStore.ts" as string) as typeof import("../../src/store/telegramStore");
    const { mapTdMessageContent } = await import("/src/telegram/tdlibMapper.ts" as string) as typeof import("../../src/telegram/tdlibMapper");
    const plain = (text: string) => ({ "@type": "richTextPlain", text });
    const state = telegramStore.getState();
    const source = state.messages.get("chat-product")!.find(message => message.id === "p-video")!;
    telegramStore.setState({ messages: new Map(state.messages).set(source.chatId, [{
      ...source, id: "rich-metadata", outgoing: false, replyTo: undefined, editedAt: undefined,
      interaction: undefined,
      content: mapTdMessageContent({ "@type": "messageRichMessage", message: {
        "@type": "richMessage", is_full: true, is_rtl: false, blocks: [
          { "@type": "pageBlockParagraph", text: plain("先查看一下服务器的监控数据。当前运行状态稳定。") },
          { "@type": "pageBlockPreformatted", language: "", text: plain("Uptime      1 周 28 分钟\n负载        0.21 / 0.14 / 0.12\n内存        5.5Gi / 15Gi\n磁盘        53G / 110G（51%）") },
          { "@type": "pageBlockParagraph", text: plain("负载较低，磁盘空间充足，目前无需额外处理。") },
          { "@type": "pageBlockDivider" },
          { "@type": "pageBlockParagraph", text: { "@type": "richTextBold", text: plain(tail) } },
        ],
      } }),
    }]) });
  }, tail);
  await page.evaluate(() => document.fonts.ready);
  const row = page.locator('[data-message-id="rich-metadata"]');
  await expect(row.locator(".rich-message-content > p:last-child")).toHaveText(tail);
  return row;
}

test("block captions keep their padding and external time through font and zoom changes", async ({ page }) => {
  await openProductChat(page);
  await page.evaluate(async () => {
    const { telegramStore } = await import("/src/store/telegramStore.ts" as string) as typeof import("../../src/store/telegramStore");
    const state = telegramStore.getState();
    const source = state.messages.get("chat-product")!.find(message => message.id === "p-video")!;
    if (source.content.kind !== "media") throw new Error("Expected the video fixture");
    telegramStore.setState({ messages: new Map(state.messages).set(source.chatId, [{ ...source,
      outgoing: false, replyTo: undefined, editedAt: undefined, interaction: undefined,
      content: { ...source.content, caption: "- Earlier item\n- **末行保留空间**", captionEntities: undefined },
    }]) });
  });
  const row = page.locator('[data-message-id="p-video"]');
  await expect(row.locator("li").last()).toHaveText("末行保留空间");
  for (const zoom of ["1", "1.25", "1.5"]) {
    await row.evaluate((element, zoom) => {
      document.documentElement.style.zoom = zoom;
      element.querySelector<HTMLElement>(".message-bubble-shell")!.style.width = "400px";
      element.querySelector<HTMLElement>(".message-bubble")!.style.setProperty("--chat-font-size", "18px");
    }, zoom);
    await expectSideTime(row);
    const padding = await row.evaluate(element => {
      const flow = element.querySelector<HTMLElement>(".photo-caption-flow")!;
      return parseFloat(getComputedStyle(flow).paddingRight);
    });
    expect(padding).toBeCloseTo(9, 0);
  }
});

async function expectSideTime(row: Locator) {
  await expect(row.locator(".message-bubble .message-meta")).toHaveCount(0);
  await expect(row.locator(".message-side time")).toHaveCount(1);
  await expect.poll(() => row.evaluate(element => {
    const shell = element.querySelector<HTMLElement>(".message-bubble-shell")!;
    const bounds = shell.getBoundingClientRect();
    const bubble = element.querySelector<HTMLElement>(".message-bubble")!;
    const meta = element.querySelector(".message-side .message-meta")!.getBoundingClientRect();
    const area = element.getBoundingClientRect();
    const gap = element.classList.contains("is-outgoing") ? bounds.left - meta.right : meta.left - bounds.right;
    return gap >= 6 && meta.left >= area.left - 1 && meta.right <= area.right + 1 &&
      meta.bottom > bounds.top && meta.top < bounds.bottom && bubble.scrollWidth <= bubble.clientWidth + 1;
  })).toBe(true);
}

async function updateMessage(page: Page, changes: Partial<Message>) {
  await page.evaluate(async changes => {
    const { telegramStore } = await import("/src/store/telegramStore.ts" as string) as typeof import("../../src/store/telegramStore");
    const state = telegramStore.getState();
    telegramStore.setState({ messages: new Map(state.messages).set("chat-product",
      state.messages.get("chat-product")!.map(message => ({ ...message, ...changes }))) });
  }, changes);
}

for (const scenario of [
  { width: 1366, zoom: "1", tail: metrics },
  { width: 574, zoom: "1", tail: metrics },
  { width: 390, zoom: "1.25", tail: "ttft:1.64s" },
]) test(`rich paragraph metadata stays outside during resizes (${scenario.width}px, zoom=${scenario.zoom})`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: scenario.width, height: 900 });
  const row = await showRichMessage(page, scenario.tail);
  await row.evaluate((element, zoom) => {
    document.documentElement.style.zoom = zoom;
    element.querySelector<HTMLElement>(".message-bubble-shell")!.style.width = "356px";
  }, scenario.zoom);
  await expectSideTime(row);
  await row.locator(".message-bubble-shell").hover();
  await expect(row.locator(".message-side .message-meta")).toBeVisible();
  await row.screenshot({ path: testInfo.outputPath("side-time.png") });
  for (const width of [205, 356]) {
    await row.evaluate((element, width) => { element.querySelector<HTMLElement>(".message-bubble-shell")!.style.width = width + "px"; }, width);
    await expectSideTime(row);
  }
});

test("rich metadata switches sides with direction and stays outside the reaction footer", async ({ page }) => {
  const row = await showRichMessage(page);
  await row.evaluate(element => { element.querySelector<HTMLElement>(".message-bubble-shell")!.style.width = "330px"; });
  await expectSideTime(row);
  await updateMessage(page, { outgoing: true, delivery: "read", editedAt: "2026-10-01T02:00:00Z" });
  await expect(row.locator(".message-meta")).toHaveAttribute("data-context", "outgoing");
  await expectSideTime(row);
  await expect(row.locator(".message-side")).toContainText("已编辑");
  await updateMessage(page, { outgoing: false, editedAt: undefined, interaction: {
    viewCount: 0, forwardCount: 0, replyCount: 0,
    reactions: [{ type: { kind: "emoji", emoji: "👍" }, totalCount: 1, chosen: false, recentSenderIds: [] }],
  } });
  await expect(row.locator(".message-meta")).toHaveCount(1);
  await expect(row.locator(".message-reaction-footer")).toBeVisible();
  await expectSideTime(row);
  await updateMessage(page, { interaction: undefined });
  await expect(row.locator(".message-reaction-footer")).toHaveCount(0);
  await expectSideTime(row);
});

for (const ending of ["preformatted", "divider", "streaming", "rtl", "quote", "table", "math"] as const) {
  test(`rich ${ending} endings keep metadata outside the bubble`, async ({ page }) => {
    const row = await showRichMessage(page);
    const content = await page.evaluate(async () => {
      const { telegramStore } = await import("/src/store/telegramStore.ts" as string) as typeof import("../../src/store/telegramStore");
      return telegramStore.getState().messages.get("chat-product")![0].content;
    }) as Extract<MessageContent, { kind: "rich" }>;
    if (ending === "preformatted") content.blocks[content.blocks.length - 1] = { kind: "preformatted", text: [{ text: "Final code block" }] };
    if (ending === "divider") content.blocks[content.blocks.length - 1] = { kind: "divider" };
    if (ending === "streaming") content.isFull = false;
    if (ending === "rtl") content.isRtl = true;
    if (ending === "quote") content.blocks[content.blocks.length - 1] = {
      kind: "quote", blocks: [{ kind: "paragraph", text: [{ text: "Final quotation" }] }], pull: false,
    };
    if (ending === "table") content.blocks[content.blocks.length - 1] = {
      kind: "table", bordered: true, striped: false, rows: [[{
        text: [{ text: "Final cell" }], header: false, colspan: 1, rowspan: 1,
        align: "left", valign: "top", visible: true,
      }]],
    };
    if (ending === "math") content.blocks[content.blocks.length - 1] = { kind: "mathematicalExpression", expression: "x^2" };
    await updateMessage(page, { content });
    await expect(row.locator(".message-meta")).toHaveCount(1);
    await expectSideTime(row);
  });
}

for (const format of ["rich", "markdown"] as const) {
  for (const depth of [1, 4]) test(`${format} list tails use available space through ${depth} levels and recover after resizing`, async ({ page }) => {
    const row = await showRichMessage(page);
    const tail = "末行保留空间";
    const content: MessageContent = format === "markdown"
      ? { kind: "text", text: Array.from({ length: depth }, (_, index) => `${"  ".repeat(index)}- ${index === depth - 1 ? tail : "Nested item"}`).join("\n") }
      : { kind: "rich", isFull: true, isRtl: false, text: tail, blocks: [] };
    if (content.kind === "rich") {
      let blocks: typeof content.blocks = [{ kind: "paragraph", text: [{ text: tail, bold: true }] }];
      for (let level = 0; level < depth; level++) blocks = [{ kind: "list", ordered: level % 2 === 1,
        items: [{ label: level % 2 ? "1." : "•", hasCheckbox: false, checked: false, value: 1, blocks }] }];
      // Invisible anchors must not disable a usable terminal text line.
      content.blocks = [...blocks, { kind: "anchor", name: "end" }];
    }
    await updateMessage(page, { content });
    const selector = format === "rich" ? ".rich-list-item-content p" : "li";
    await expect(row.locator(selector).last()).toHaveText(tail);
    const resize = async (width: number) => row.evaluate((element, width) => {
      element.querySelector<HTMLElement>(".message-bubble-shell")!.style.width = `${width}px`;
    }, width);
    for (const width of [440, depth === 4 ? 210 : 150, 440]) {
      await resize(width);
      await expectSideTime(row);
      await expect(row.locator(selector).last()).toBeVisible();
    }
    await updateMessage(page, { interaction: {
      viewCount: 0, forwardCount: 0, replyCount: 0,
      reactions: [{ type: { kind: "emoji", emoji: "👍" }, totalCount: 1, chosen: false, recentSenderIds: [] }],
    } });
    await expect(row.locator(".message-meta")).toHaveCount(1);
    await expect(row.locator(".message-reaction-footer")).toBeVisible();
    await expectSideTime(row);
    await updateMessage(page, { interaction: undefined });
    await expectSideTime(row);
  });
}
