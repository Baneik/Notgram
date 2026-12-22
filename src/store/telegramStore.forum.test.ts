import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { Chat, ChatDraft, ForumTopic, ForumTopicPage } from "../telegram/types";
import { DEFAULT_CHAT_ADMIN_RIGHTS, deriveChatManagementCapabilities } from "../telegram/chatManagement";
import {
  createForumController,
  type ForumControllerOptions,
} from "./telegramStore.forum";

type ForumTransport = ForumControllerOptions["transport"];

const topic = (id: string): ForumTopic => ({
  id,
  chatId: "forum-1",
  name: `Topic ${id}`,
  iconColor: 1,
  createdAt: "2026-08-08T10:00:00.000Z",
  isGeneral: false,
  isOutgoing: false,
  isClosed: false,
  isHidden: false,
  isPinned: false,
  unreadCount: 0,
  unreadMentionCount: 0,
  unreadReactionCount: 0,
  order: id,
  muted: false,
});

const forum: Chat = {
  id: "forum-1",
  kind: "group",
  title: "Forum",
  avatar: { label: "F", color: "#999999" },
  folderIds: [],
  preview: "",
  updatedAt: "2026-08-08T10:00:00.000Z",
  unreadCount: 0,
  unreadMentionCount: 0,
  pinned: false,
  muted: false,
  isForum: true,
  canCreateTopics: true,
  management: deriveChatManagementCapabilities("supergroup", "owner"),
};

const createHarness = () => {
  let state = {
    chats: new Map([[forum.id, forum]]),
    drafts: new Map<string, ChatDraft>(),
    forumTopics: new Map<string, ForumTopic[]>(),
    forumTopicsLoading: new Set<string>(),
  };
  const transport = {
    getForumTopics: vi.fn<ForumTransport["getForumTopics"]>(),
    getForumTopic: vi.fn<ForumTransport["getForumTopic"]>(),
    createForumTopic: vi.fn<ForumTransport["createForumTopic"]>(),
    editForumTopic: vi.fn<ForumTransport["editForumTopic"]>(),
    setForumTopicClosed: vi.fn<ForumTransport["setForumTopicClosed"]>(),
    setForumTopicPinned: vi.fn<ForumTransport["setForumTopicPinned"]>(),
    setGeneralForumTopicHidden: vi.fn<ForumTransport["setGeneralForumTopicHidden"]>(),
    deleteForumTopic: vi.fn<ForumTransport["deleteForumTopic"]>(),
  };
  const controller = createForumController({
    transport,
    get: () => state,
    set: patch => { state = { ...state, ...patch }; },
    topicKey: (chatId, topicId) => topicId ? `${chatId}:topic:${topicId}` : chatId,
    onError: (error, fallback) => error instanceof Error ? error.message : fallback,
  });
  return { controller, transport, getState: () => state };
};

describe("telegram store forum controller", () => {
  it("keeps chats read-only and operation errors write-only", () => {
    type ReadState = ReturnType<ForumControllerOptions["get"]>;
    type Patch = Parameters<ForumControllerOptions["set"]>[0];
    expectTypeOf<keyof ReadState>().toEqualTypeOf<"chats" | "drafts" | "forumTopics" | "forumTopicsLoading">();
    expectTypeOf<keyof Patch>().toEqualTypeOf<"drafts" | "forumTopics" | "forumTopicsLoading" | "operationError">();
  });

  it.each(["empty", "more", "failure"])("checks a TDLib last-topic cursor for %s before declaring the list complete", async tail => {
    const harness = createHarness();
    const page: ForumTopicPage = { topics: [topic("12")], hasMore: true,
      nextOffsetDate: 100, nextOffsetMessageId: "200", nextOffsetTopicId: "12" };
    harness.transport.getForumTopics.mockResolvedValueOnce(page);
    if (tail === "failure") harness.transport.getForumTopics.mockRejectedValueOnce(new Error("offline"));
    else harness.transport.getForumTopics.mockResolvedValueOnce({
      topics: tail === "more" ? [topic("18")] : [], hasMore: tail === "more",
    });
    await expect(harness.controller.loadForumTopics("forum-1")).resolves.toEqual({
      ...page, hasMore: tail !== "empty",
    });
    expect(harness.transport.getForumTopics).toHaveBeenLastCalledWith({ chatId: "forum-1", limit: 1,
      offsetDate: 100, offsetMessageId: "200", offsetTopicId: "12" });
    expect(harness.getState().forumTopics.get("forum-1")).toEqual(page.topics);
  });

  it("deduplicates overlapping pages and stops when the cursor stalls", async () => {
    const { controller, transport, getState } = createHarness();
    const first = { topics: [topic("12")], hasMore: true,
      nextOffsetDate: 100, nextOffsetMessageId: "200", nextOffsetTopicId: "12" };
    transport.getForumTopics.mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ topics: [topic("18")], hasMore: true })
      .mockResolvedValueOnce({ ...first, topics: [topic("12"), topic("18")] });

    await controller.loadForumTopics(forum.id);
    await expect(controller.loadMoreForumTopics(forum.id)).resolves.toMatchObject({ hasMore: false });
    expect(transport.getForumTopics).toHaveBeenLastCalledWith({
      chatId: forum.id, limit: 100, offsetDate: 100, offsetMessageId: "200", offsetTopicId: "12",
    });
    expect(getState().forumTopics.get(forum.id)).toEqual([topic("12"), topic("18")]);
    await controller.loadMoreForumTopics(forum.id);
    expect(transport.getForumTopics).toHaveBeenCalledTimes(3);
  });

  it("protects General and blocks delete without delete rights or topic ownership", async () => {
    const harness = createHarness();
    harness.getState().forumTopics.set("forum-1", [{ ...topic("1"), isGeneral: true }, topic("12")]);
    await expect(harness.controller.deleteForumTopic("forum-1", "1")).resolves.toBe(false);
    harness.getState().chats.set("forum-1", {
      ...forum,
      management: deriveChatManagementCapabilities("supergroup", "administrator", {
        ...DEFAULT_CHAT_ADMIN_RIGHTS, canDeleteMessages: false,
      }),
    });
    await expect(harness.controller.deleteForumTopic("forum-1", "12")).resolves.toBe(false);
    expect(harness.transport.deleteForumTopic).not.toHaveBeenCalled();
  });

  it("preserves topics on deletion failure and ignores an old account's late success", async () => {
    const harness = createHarness();
    harness.getState().forumTopics.set("forum-1", [topic("12")]);
    harness.transport.deleteForumTopic.mockRejectedValueOnce(new Error("denied"));
    await expect(harness.controller.deleteForumTopic("forum-1", "12")).resolves.toBe(false);
    expect(harness.getState().forumTopics.get("forum-1")).toHaveLength(1);
    let finish!: () => void;
    harness.transport.deleteForumTopic.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = harness.controller.deleteForumTopic("forum-1", "12");
    harness.controller.reset();
    finish();
    await expect(pending).resolves.toBe(false);
    expect(harness.getState().forumTopics.get("forum-1")).toHaveLength(1);
    expect(harness.transport.getForumTopics).not.toHaveBeenCalled();
  });
  it("loads topics and keeps pending local drafts over server drafts", async () => {
    const harness = createHarness();
    const localDraft = {
      chatId: "forum-1",
      topicId: "topic-1",
      text: "local",
      updatedAt: "2026-08-08T10:01:00.000Z",
      pending: true,
    };
    harness.getState().drafts.set("forum-1:topic:topic-1", localDraft);
    const page: ForumTopicPage = {
      topics: [{ ...topic("topic-1"), draft: { ...localDraft, text: "server" } }, topic("topic-2")],
      hasMore: false,
    };
    harness.transport.getForumTopics.mockResolvedValue(page);

    await expect(harness.controller.loadForumTopics("forum-1")).resolves.toEqual(page);
    expect(harness.getState().forumTopics.get("forum-1")).toHaveLength(2);
    expect(harness.getState().drafts.get("forum-1:topic:topic-1")?.text).toBe("local");
  });

  it("refreshes topics after a successful topic mutation", async () => {
    const harness = createHarness();
    const created = topic("topic-new");
    harness.transport.createForumTopic.mockResolvedValue(created);
    harness.transport.getForumTopics.mockResolvedValue({ topics: [created], hasMore: false });

    await expect(harness.controller.createForumTopic("forum-1", "New topic")).resolves.toEqual(created);
    expect(harness.transport.getForumTopics).toHaveBeenCalledWith({ chatId: "forum-1", query: "", limit: 100 });
    expect(harness.getState().forumTopics.get("forum-1")).toEqual([created]);
  });

  it("shares an in-flight topic request with every caller", async () => {
    const harness = createHarness();
    let resolvePage!: (page: ForumTopicPage) => void;
    harness.transport.getForumTopics.mockReturnValue(new Promise((resolve) => {
      resolvePage = resolve;
    }));

    const first = harness.controller.loadForumTopics("forum-1");
    const second = harness.controller.loadForumTopics("forum-1");
    expect(harness.transport.getForumTopics).toHaveBeenCalledTimes(1);
    expect(harness.getState().forumTopicsLoading.has("forum-1")).toBe(true);

    const page = { topics: [topic("topic-1")], hasMore: false };
    resolvePage(page);
    await expect(Promise.all([first, second])).resolves.toEqual([page, page]);
    expect(harness.getState().forumTopicsLoading.has("forum-1")).toBe(false);
  });

  it("coalesces exact topic resolution and replaces stale notification settings", async () => {
    const harness = createHarness();
    harness.getState().forumTopics.set("forum-1", [topic("topic-1")]);
    let resolveTopic!: (value: ForumTopic) => void;
    harness.transport.getForumTopic.mockReturnValue(new Promise((resolve) => {
      resolveTopic = resolve;
    }));

    const first = harness.controller.resolveForumTopic("forum-1", "topic-1");
    const second = harness.controller.resolveForumTopic("forum-1", "topic-1");
    expect(harness.transport.getForumTopic).toHaveBeenCalledTimes(1);
    resolveTopic({ ...topic("topic-1"), muted: true, useDefaultMuteFor: false });

    await expect(Promise.all([first, second])).resolves.toMatchObject([
      { id: "topic-1", muted: true, useDefaultMuteFor: false },
      { id: "topic-1", muted: true, useDefaultMuteFor: false },
    ]);
    expect(harness.getState().forumTopics.get("forum-1")?.[0]).toMatchObject({
      muted: true,
      useDefaultMuteFor: false,
    });
  });

  it("blocks topic mutations outside the member's explicit topic scope", async () => {
    const harness = createHarness();
    harness.getState().chats.set("forum-1", {
      ...forum,
      canCreateTopics: false,
      management: deriveChatManagementCapabilities("supergroup", "member"),
    });
    harness.getState().forumTopics.set("forum-1", [topic("topic-1")]);

    await expect(harness.controller.createForumTopic("forum-1", "New topic")).resolves.toBeUndefined();
    await expect(harness.controller.editForumTopic("forum-1", "topic-1", "Renamed")).resolves.toBe(false);
    await expect(harness.controller.setForumTopicClosed("forum-1", "topic-1", true)).resolves.toBe(false);
    await expect(harness.controller.setForumTopicPinned("forum-1", "topic-1", true)).resolves.toBe(false);
    await expect(harness.controller.setGeneralForumTopicHidden("forum-1", true)).resolves.toBe(false);
    expect(harness.transport.setGeneralForumTopicHidden).not.toHaveBeenCalled();
    expect(harness.transport.createForumTopic).not.toHaveBeenCalled();
    expect(harness.transport.editForumTopic).not.toHaveBeenCalled();
    expect(harness.transport.setForumTopicClosed).not.toHaveBeenCalled();
    expect(harness.transport.setForumTopicPinned).not.toHaveBeenCalled();
  });

  it("lets a member manage an outgoing topic without granting administrator controls", async () => {
    const harness = createHarness();
    harness.getState().chats.set("forum-1", {
      ...forum,
      management: deriveChatManagementCapabilities("supergroup", "member"),
    });
    harness.getState().forumTopics.set("forum-1", [{ ...topic("topic-own"), isOutgoing: true }]);
    harness.transport.createForumTopic.mockResolvedValue(topic("topic-new"));
    harness.transport.getForumTopics.mockResolvedValue({ topics: [], hasMore: false });
    harness.transport.editForumTopic.mockResolvedValue(undefined);
    harness.transport.setForumTopicClosed.mockResolvedValue(undefined);

    await expect(harness.controller.createForumTopic("forum-1", "New topic")).resolves.toBeDefined();
    harness.getState().forumTopics.set("forum-1", [{ ...topic("topic-own"), isOutgoing: true }]);
    await expect(harness.controller.editForumTopic("forum-1", "topic-own", "Renamed")).resolves.toBe(true);
    harness.getState().forumTopics.set("forum-1", [{ ...topic("topic-own"), isOutgoing: true }]);
    await expect(harness.controller.setForumTopicClosed("forum-1", "topic-own", true)).resolves.toBe(true);
    await expect(harness.controller.setForumTopicPinned("forum-1", "topic-own", true)).resolves.toBe(false);
    expect(harness.transport.setForumTopicPinned).not.toHaveBeenCalled();
  });
});
