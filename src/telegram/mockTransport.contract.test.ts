import { describe, expect, it, vi } from "vitest";
import { MockTelegramTransport } from "./mockTransport";
import { TdSessionSupersededError } from "./tdSession";
import type { Message, OutgoingAttachmentKind } from "./types";

describe("Mock transport fixture contracts", () => {
  it("returns acknowledged topic drafts on later forum list refreshes", async () => {
    const transport = new MockTelegramTransport();
    await transport.getForumTopics({ chatId: "chat-forum" });
    await transport.setChatDraft({ chatId: "chat-forum", topicId: "12", text: "Keep this draft" });
    expect((await transport.getForumTopics({ chatId: "chat-forum" })).topics.find(topic => topic.id === "12")?.draft)
      .toMatchObject({ topicId: "12", text: "Keep this draft" });
    await transport.setChatDraft({ chatId: "chat-forum", topicId: "12", text: "" });
    expect((await transport.getForumTopics({ chatId: "chat-forum" })).topics.find(topic => topic.id === "12")?.draft)
      .toBeUndefined();
  });

  it("loads non-forum thread comments and nested replies while excluding other chats and threads", async () => {
    const transport = new MockTelegramTransport();
    const internal = transport as unknown as { snapshot: { messages: Message[] } };
    const source = internal.snapshot.messages.find(message => message.id === "release-post-1")!;
    const root: Message = { ...source, id: "root", chatId: "discussion", isChannelPost: false };
    const comments: Message[] = [0, 1].map(index => ({ ...root, id: `comment-${index}`,
      sentAt: `2026-08-02T08:00:0${index}Z`, messageThreadId: root.id,
      replyTo: { kind: "message", chatId: root.chatId, messageId: "nested-target" },
    }));
    internal.snapshot.messages = [root, ...comments,
      { ...comments[0], id: "unrelated", messageThreadId: "other-root" },
      { ...comments[0], id: "other-chat", chatId: "other-chat" },
    ];
    expect((await transport.getMessageThread(root.chatId, root.id))?.messages.map(message => message.id))
      .toEqual([root.id, "comment-0", "comment-1"]);
    const page = await transport.getMessageThreadHistory(root.chatId, root.id);
    expect(page.messages.map(message => message.id)).toEqual(["comment-1", "comment-0", root.id]);
    expect(await transport.getMessageThreadHistory(root.chatId, root.id, 100, root.id))
      .toMatchObject({ messages: [root], hasMore: false });
  });

  it("finds nested comments in thread history without overwriting the group draft", async () => {
    const transport = new MockTelegramTransport();
    const chatId = "chat-release";
    const discussionThreadId = "release-post-1";
    await transport.setChatDraft({ chatId, text: "unsent" });
    const target = { chatId, discussionThreadId, replyToMessageId: "release-comment-1" };
    await transport.sendMessage({ ...target, text: "nested", clearDraft: false });
    await transport.sendFiles({ ...target, attachments: [{ kind: "document", file: new File(["x"], "reply.txt") }] });
    const { messages } = await transport.getMessageThreadHistory(chatId, discussionThreadId);
    const nested = messages.filter(message => message.replyTo?.kind === "message" && message.replyTo.messageId === target.replyToMessageId);
    expect(nested).toHaveLength(2);
    expect(nested.every(message => message.messageThreadId === discussionThreadId && !message.topicId)).toBe(true);
    expect((await transport.connect(() => {})).drafts).toContainEqual(expect.objectContaining({ chatId, text: "unsent" }));
    await transport.disconnect();
  });

  describe("bot commands and inline queries", () => {
    it("keeps each result with its original chat and page, including after a sync reset", async () => {
      const transport = new MockTelegramTransport();
      const send = vi.spyOn(transport, "sendMessage");
      const first = await transport.getInlineQueryResults("chat-product", "notgram_bot", "release");
      const next = await transport.getInlineQueryResults("chat-product", "notgram_bot", "release", first.nextOffset);
      expect(next.queryId).not.toBe(first.queryId);
      const choose = (chatId: string, queryId: string) =>
        transport.sendInlineQueryResultMessage(chatId, "bot:notgram_bot", queryId, first.results[0].id);
      await expect(choose("chat-mia", first.queryId)).rejects.toThrow("已过期");
      await expect(choose("chat-product", next.queryId)).rejects.toThrow("已过期");
      transport.resetSyncState();
      await choose("chat-product", first.queryId);
      expect(send).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: "@notgram_bot: release" }));
    });

    it.each(["connect", "disconnect", "select", "logout", "abort"])(
      "rejects a result from a retired bot query after %s", async action => {
        const transport = new MockTelegramTransport();
        const scope = new AbortController();
        const page = await transport.getInlineQueryResults("chat-product", "notgram_bot", "old", "", scope.signal);
        if (action === "connect") await transport.connect(vi.fn());
        if (action === "disconnect") await transport.disconnect();
        if (action === "select") await transport.selectAccount("secondary");
        if (action === "logout") await transport.logOut();
        if (action === "abort") scope.abort();
        const send = vi.spyOn(transport, "sendMessage");
        await expect(transport.sendInlineQueryResultMessage("chat-product", "bot:notgram_bot", page.queryId, page.results[0].id))
          .rejects.toThrow("已过期");
        expect(send).not.toHaveBeenCalled();
      },
    );

    it("provides command hints, paginates inline results, and sends the chosen result", async () => {
      const transport = new MockTelegramTransport();
      const internal = transport as unknown as { snapshot: { messages: Array<{ content: { kind: string; text?: string } }> } };
      const commands = await transport.getBotCommandSuggestions("chat-product", "st");
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({ command: "start", botUserId: "bot:notgram_bot" });
      const first = await transport.getInlineQueryResults("chat-product", "notgram_bot", "release");
      expect(first.results).toHaveLength(2);
      expect(first.hasMore).toBe(true);
      await transport.sendInlineQueryResultMessage("chat-product", "bot:notgram_bot", first.queryId, first.results[0].id);
      await transport.sendBotStartMessage("chat-product", "bot:notgram_bot", "campaign");
      expect(internal.snapshot.messages.some((message) => message.content.kind === "text" && message.content.text?.includes("@notgram_bot"))).toBe(true);
      expect(internal.snapshot.messages.some((message) => message.content.kind === "text" && message.content.text === "/start campaign")).toBe(true);
    });

    it.each(["verify_A1b2-token", "SetGroupOperate=-1001234567890"])("keeps bot deep-link parameter %s and autostarts known bot chats", async (parameter) => {
      const transport = new MockTelegramTransport();
      const first = await transport.resolveTelegramLink(
        `https://t.me/notgram_bot?start=${parameter}`,
      );
      expect(first).toMatchObject({
        kind: "botStart",
        botUserId: "u-notgram-bot",
        parameter,
        autostart: false,
      });
      if (!first || !("kind" in first) || first.kind !== "botStart") return;

      await transport.sendBotStartMessage(first.chatId, first.botUserId, first.parameter);
      await expect(transport.resolveTelegramLink(
        `tg://resolve?domain=notgram_bot&start=${encodeURIComponent(parameter)}`,
      )).resolves.toMatchObject({
        kind: "botStart",
        chatId: first.chatId,
        parameter,
        autostart: true,
      });
      await transport.setMessageSenderBlocked(first.botUserId, "user", true);
      await expect(transport.resolveTelegramLink(`https://t.me/notgram_bot?start=${parameter}`))
        .resolves.toMatchObject({ kind: "botStart", parameter, autostart: false });
    });
  });

  describe("channel album sends", () => {
    it.each<[OutgoingAttachmentKind, number]>([["photo", 0], ["video", 0], ["document", 2], ["audio", 2]])(
      "keeps the shared %s caption and entities on the compatible item", async (kind, captionIndex) => {
        const transport = new MockTelegramTransport();
        const sent: Message[] = [];
        await transport.connect(event => { if (event.type === "message.upsert") sent.push(event.message); });
        const accepted: number[] = [];
        await transport.sendFiles({
          chatId: "chat-release",
          attachments: [0, 1, 2].map(index => ({ kind, file: new File(["media"], `media-${index}`, { type: "application/octet-stream" }) })),
          caption: "description", captionEntities: [{ kind: "bold", offset: 0, length: 11 }],
          onGroupAccepted: async group => { accepted.push(group.length); },
        });
        expect(sent).toHaveLength(3);
        expect(new Set(sent.map(message => message.mediaAlbumId)).size).toBe(1);
        expect(sent[0].mediaAlbumId).toBeTruthy();
        expect(sent.map(message => "caption" in message.content ? message.content.caption : undefined))
          .toEqual([0, 1, 2].map(index => index === captionIndex ? "description" : undefined));
        expect(sent[captionIndex].content).toMatchObject({ captionEntities: [{ kind: "bold", offset: 0, length: 11 }] });
        expect(accepted).toEqual([3]);
        transport.disconnect();
      },
    );

    it("splits oversized document batches and sends the description only once", async () => {
      const transport = new MockTelegramTransport();
      const sent: Message[] = [];
      await transport.connect(event => { if (event.type === "message.upsert") sent.push(event.message); });
      await transport.sendFiles({ chatId: "chat-release", caption: "one description",
        attachments: Array.from({ length: 12 }, (_, index) => ({ kind: "document" as const, file: new File(["file"], `${index}.png`) })),
      });
      expect(sent[9].content).toMatchObject({ caption: "one description" });
      expect(sent.filter(message => "caption" in message.content && message.content.caption)).toHaveLength(1);
      expect(sent[0].mediaAlbumId).not.toBe(sent[10].mediaAlbumId);
      transport.disconnect();
    });
  });

  describe("global search transport", () => {
    it("paginates mock message results in reverse chronological order without overlap", async () => {
      const transport = new MockTelegramTransport();
      const first = await transport.searchGlobal({
        query: "产品讨论历史消息",
        filter: "message",
        limit: 10,
      });
      const second = await transport.searchGlobal({
        query: "产品讨论历史消息",
        filter: "message",
        offset: first.nextOffset,
        limit: 10,
      });

      expect(first.totalCount).toBe(36);
      expect(first.nextOffset).toBe("10");
      expect(first.messages.map(({ id }) => id)).toEqual(
        Array.from({ length: 10 }, (_, index) => `p-old-${36 - index}`),
      );
      expect(second.nextOffset).toBe("20");
      expect([...new Set([
        ...first.messages.map(({ id }) => id),
        ...second.messages.map(({ id }) => id),
      ])]).toHaveLength(20);
      expect(first.chats.map(({ id }) => id)).toContain("chat-product");
    });

    it("applies media and link filters independently", async () => {
      const transport = new MockTelegramTransport();

      await expect(transport.searchGlobal({
        query: "界面预览",
        filter: "media",
      })).resolves.toMatchObject({ messages: [{ id: "p-5" }] });
      await expect(transport.searchGlobal({
        query: "link",
        filter: "link",
      })).resolves.toMatchObject({ messages: [{ id: "p-rich-entities" }] });
    });

    it("treats search syntax as plain text", async () => {
      const transport = new MockTelegramTransport();

      const page = await transport.searchGlobal({
        query: "产品讨论历史消息 36",
        filter: "message",
      });

      expect(page.messages.map(({ id }) => id)).toEqual(["p-old-36"]);
      expect(page.totalCount).toBe(1);
      await expect(transport.searchGlobal({ query: "literal:[", filter: "all" }))
        .resolves.toMatchObject({ messages: [], totalCount: 0 });
    });
  });

  describe("chat invite management", () => {
    it("creates, edits, revokes links and processes join requests in bulk", async () => {
      const transport = new MockTelegramTransport();
      const chat = await transport.createChat({ kind: "supergroup", title: "邀请测试群", memberUserIds: [] });
      const created = await transport.createChatInviteLink({ chatId: chat.id, name: "审核入口", createsJoinRequest: true, memberLimit: 20 });
      expect(created.createsJoinRequest).toBe(true);
      expect(created.memberLimit).toBe(20);
      const edited = await transport.editChatInviteLink({ chatId: chat.id, inviteLink: created.inviteLink, name: "审核入口（更新）", createsJoinRequest: true, memberLimit: 40 });
      expect(edited.name).toContain("更新");
      const links = await transport.getChatInviteLinks({ chatId: chat.id });
      expect(links.links.some((link) => link.inviteLink === created.inviteLink)).toBe(true);
      const requests = await transport.getChatJoinRequests({ chatId: chat.id });
      expect(requests.requests.length).toBe(2);
      await transport.processChatJoinRequests(chat.id, undefined, true);
      expect((await transport.getChatJoinRequests({ chatId: chat.id })).requests).toHaveLength(0);
      const revoked = await transport.revokeChatInviteLink(chat.id, created.inviteLink);
      expect(revoked.isRevoked).toBe(true);
    });
  });

  describe("pin permission checks", () => {
    it.each(["reconnect", "switch", "logout", "disconnect", "remove"])(
      "does not update shared fixtures or notify a replacement listener on %s", async action => {
        const transport = new MockTelegramTransport();
        const listener = vi.fn();
        await transport.connect(listener);
        const chatId = "chat-product";
        const before = await transport.getPinnedMessages(chatId);
        const permissions = await transport.getMessageProperties(chatId, "p-1");
        let allow!: () => void;
        const wait = new Promise<void>(resolve => { allow = resolve; });
        vi.spyOn(transport, "getMessageProperties").mockImplementation(async () => {
          await wait;
          return { ...permissions, canPin: true };
        });
        const pin = transport.pinMessage({ chatId, messageId: "p-1", disableNotification: true, onlyForSelf: false });
        const unpin = transport.unpinMessage(chatId, "p-4");
        if (action === "switch") await transport.selectAccount("secondary");
        if (action === "logout") await transport.logOut();
        if (action === "disconnect") await transport.disconnect();
        if (action === "remove") await transport.removeAccount("default");
        if (action === "reconnect") await transport.connect(listener);
        listener.mockClear();
        allow();
        const results = await Promise.allSettled([pin, unpin]);
        expect(listener).not.toHaveBeenCalled();
        expect(await transport.getPinnedMessages(chatId)).toEqual(before);
        for (const result of results) {
          expect(result).toMatchObject({ status: "rejected", reason: expect.any(TdSessionSupersededError) });
        }
      },
    );
  });

  describe("moderation", () => {
    it("restores only the selected account's block list and chat flags and forgets removed accounts", async () => {
      const transport = new MockTelegramTransport();
      await transport.setMessageSenderBlocked("u-mia", "user", true);
      await transport.setMessageSenderBlocked("chat-release", "chat", true);
      const flags = async () => {
        const { chats } = await transport.connect(() => {});
        return chats.filter(chat => chat.isBlocked).map(chat => chat.id).sort();
      };
      expect(await flags()).toEqual(["chat-mia", "chat-release"]);
      await transport.selectAccount("secondary");
      expect(await transport.getBlockedSenders()).toEqual([]);
      expect(await flags()).toEqual([]);
      await transport.setMessageSenderBlocked("u-mia", "user", true);
      await transport.selectAccount("default");
      expect(await flags()).toEqual(["chat-mia", "chat-release"]);
      expect((await transport.getBlockedSenders()).map(sender => sender.id)).toEqual(["u-mia", "chat-release"]);
      await transport.selectAccount("secondary");
      expect(await flags()).toEqual(["chat-mia"]);
      await transport.removeAccount("secondary");
      expect(await flags()).toEqual(["chat-mia", "chat-release"]);
      await transport.selectAccount("secondary");
      expect(await transport.getBlockedSenders()).toEqual([]);
      expect(await flags()).toEqual([]);
    });

    it("does not hydrate a blocked chat from the previous account's in-memory snapshot", async () => {
      const transport = new MockTelegramTransport();
      await transport.setMessageSenderBlocked("u-mia", "user", true);
      const snapshot = await transport.connect(() => {});
      await transport.saveCachedSnapshot({ ...snapshot, version: 4, savedAt: new Date().toISOString() });
      await transport.selectAccount("secondary");
      expect(await transport.loadCachedSnapshot()).toBeUndefined();
      await transport.selectAccount("default");
      expect((await transport.loadCachedSnapshot())?.chats.find(chat => chat.id === "chat-mia")?.isBlocked).toBe(true);
      await transport.removeAccount("default");
      expect(await transport.loadCachedSnapshot()).toBeUndefined();
    });

    it("blocks/unblocks senders and validates report reasons", async () => {
      const transport = new MockTelegramTransport();
      await transport.setMessageSenderBlocked("u-mia", "user", true);
      expect((await transport.getBlockedSenders()).map((sender) => sender.id)).toContain("u-mia");
      const options = await transport.getChatReportOptions("chat-product", ["p-1"]);
      expect(options.kind).toBe("options");
      if (options.kind !== "options") throw new Error("Expected choices");
      expect(options.options.some((option) => option.title === "Spam or scam")).toBe(true);
      expect(await transport.reportChat({ chatId: "chat-product", messageIds: ["p-1"], optionId: btoa("spam") })).toMatchObject({ kind: "options" });
      expect(await transport.reportChat({ chatId: "chat-product", messageIds: ["p-1"], optionId: btoa("other") })).toEqual({ kind: "text", optionId: btoa("comment:other"), isOptional: false });
      await transport.setMessageSenderBlocked("u-mia", "user", false);
      expect(await transport.getBlockedSenders()).toHaveLength(0);
    });
  });

  describe("device sessions and privacy", () => {
    it("terminates other devices and persists privacy rules", async () => {
      const transport = new MockTelegramTransport();
      expect((await transport.getActiveSessions()).filter((session) => !session.isCurrent)).toHaveLength(1);
      await transport.terminateSession("session-phone");
      expect((await transport.getActiveSessions()).filter((session) => !session.isCurrent)).toHaveLength(0);
      await transport.setPrivacySettingRules("showPhoneNumber", [{ kind: "allowContacts" }]);
      expect(await transport.getPrivacySettingRules("showPhoneNumber")).toEqual([{ kind: "allowContacts" }]);
    });
  });
});
