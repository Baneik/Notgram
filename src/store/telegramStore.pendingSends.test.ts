import { afterEach, expect, it, vi } from "vitest";
import type { Message } from "../telegram/types";
import { createPendingSends } from "./telegramStore.pendingSends";

const setup = () => {
  const state = { activeAccountId: "first", currentUserId: "self", messages: new Map<string, Message[]>() };
  const pending = createPendingSends(() => state, patch => Object.assign(state, patch));
  const accept = (message: Message) => {
    const messages = new Map(state.messages);
    const accepted = pending.accept(messages, message);
    if (accepted) state.messages = messages;
    return accepted;
  };
  return { state, pending, accept, rows: () => state.messages.get("chat") ?? [] };
};

afterEach(() => vi.restoreAllMocks());

it("keeps a pending discussion reply out of forum topics with the same ID", () => {
  const { pending, rows } = setup();
  pending.begin({ chatId: "chat", discussionThreadId: "12" }, [{ content: { kind: "text", text: "reply" } }], "42");
  expect(rows()[0]).toMatchObject({ messageThreadId: "12", replyTo: { messageId: "42" } });
  expect(rows()[0].topicId).toBeUndefined();
});

it("keeps chronological indexing valid when an earlier send gets its server timestamp", () => {
  const { pending, rows, accept } = setup();
  pending.begin({ chatId: "chat" }, [{ content: { kind: "text", text: "first" } }]);
  pending.begin({ chatId: "chat" }, [{ content: { kind: "text", text: "second" } }]);
  const [first, second] = rows();
  const sentAt = new Date(Math.floor(Date.parse(first.sentAt) / 1000) * 1000).toISOString();
  accept({ ...first, id: "server-first", sentAt, isPending: undefined });
  expect(rows().map(row => row.id)).toEqual(["server-first", second.id]);
});

it("shows separate immediate placeholders for identical sends and adopts only the matching TDLib identity", () => {
  const { pending, rows, accept } = setup();
  const first = pending.begin({ chatId: "chat", topicId: "topic" }, [{ content: { kind: "text", text: "same" } }], "reply", { text: "quote" });
  const second = pending.begin({ chatId: "chat", topicId: "topic" }, [{ content: { kind: "text", text: "same" } }]);
  const [localFirst, localSecond] = rows();
  expect(localFirst).toMatchObject({ isPending: true, delivery: "sending", topicId: "topic", replyTo: { messageId: "reply", quote: "quote" } });
  expect(first.sendingId).not.toBe(second.sendingId);
  const unrelated = { ...localFirst, id: "unrelated", isPending: undefined, sendingId: undefined };
  expect(accept(unrelated)).toBe(false);
  const realSecond = { ...localSecond, id: "td-second", isPending: undefined, renderKey: undefined };
  expect(accept(realSecond)).toBe(true);
  expect(realSecond.renderKey).toBeUndefined();
  expect(rows()[1].renderKey).toBe(localSecond.renderKey);
  expect(rows().map(row => row.id)).toEqual([localFirst.id, "td-second"]);
  second.finish();
  expect(rows()).toHaveLength(2);
  first.finish();
  expect(rows().map(row => row.id)).toEqual(["td-second"]);
});

it("does not let duplicate TDLib updates consume the next member of an album", () => {
  const { pending, rows, accept } = setup();
  const send = pending.begin({ chatId: "chat" }, [1, 2].map(index => ({
    mediaAlbumId: "local-album", content: { kind: "file", fileName: `${index}.txt`, sizeLabel: "1 KB" },
  })));
  const [first, second] = rows();
  const real = { ...first, id: "td-1", isPending: undefined, renderKey: undefined };
  expect(accept(real)).toBe(true);
  expect(accept({ ...real })).toBe(false);
  expect(rows().some(row => row.id === second.id)).toBe(true);
  expect(accept({ ...second, id: "td-2", isPending: undefined })).toBe(true);
  send.finish();
  expect(rows().map(row => row.id)).toEqual(["td-1", "td-2"]);
});

it("creates visual previews before probing files and releases their URLs on completion", () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:pending-preview");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  const { pending, rows } = setup();
  const send = pending.beginFiles({ chatId: "chat" }, [{ kind: "photo", file: new File(["image"], "photo.jpg", { type: "image/jpeg" }),
    width: 640, height: 480, hasSpoiler: true }], "caption");
  expect(rows()[0].content).toMatchObject({ kind: "media", mediaType: "photo", width: 640, height: 480,
    previewDataUrl: "blob:pending-preview", caption: "caption", hasSpoiler: true });
  send.finish();
  send.finish();
  expect(rows()).toEqual([]);
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:pending-preview");
});

it("an old account's completion cannot remove a new account's send", () => {
  const { state, pending, rows } = setup();
  const old = pending.begin({ chatId: "chat" }, [{ content: { kind: "text", text: "old" } }]);
  pending.reset();
  expect(rows()).toEqual([]);
  state.activeAccountId = "second";
  state.messages = new Map();
  const current = pending.begin({ chatId: "chat" }, [{ content: { kind: "text", text: "current" } }]);
  old.finish();
  expect(rows()).toHaveLength(1);
  expect(rows()[0].sendingId).toBe(current.sendingId);
  current.finish();
});
