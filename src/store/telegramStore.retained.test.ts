import { afterEach, expect, it, vi } from "vitest";
import { MockTelegramTransport } from "../telegram/mockTransport";
import type { TelegramEventListener } from "../telegram/transport";
import type { CachedTelegramSnapshot, Message, MessageFileState, TelegramEvent, SendMessageInput, TelegramAccount } from "../telegram/types";
import { createTelegramStore, type MessageChangeEvent } from "./telegramStore";
import { preferencesStore } from "./preferencesStore";
import { conversationActivityStore } from "./conversationActivity";
import { cachedSnapshotFrom } from "./telegramStore.cache";
import { projectHistoryWindow } from "./conversationHistory";
import { ManagedDownloadIndex } from "../utils/downloadManager";
import { localMediaSource } from "../media/localMediaSource";
import { messageCanBeSaved } from "../telegram/messageLifecycle";
import { FileDownloadQueue } from "../telegram/fileDownloadQueue";
import type { TdObject } from "../telegram/tdlibMapper";

afterEach(() => preferencesStore.setState({ deletedMessageArchiveEnabled: false }));

class RetainedTransport extends MockTelegramTransport {
  private eventListener?: TelegramEventListener;
  override async connect(listener: TelegramEventListener) {
    this.eventListener = listener;
    return super.connect(listener);
  }
  dispatch(event: TelegramEvent) { this.eventListener?.(event); }
  override async cacheFile(_fileId: number, _priority?: number) {}
}

// Archive recovery assertions must not include unrelated unbound Mock history media.
class ArchiveRecoveryTransport extends RetainedTransport {
  override async loadChatHistory() { return { messages: [], messageIds: [], loadedCount: 0, hasMore: false }; }
  override async loadCachedSnapshot() {
    const snapshot = await super.loadCachedSnapshot();
    return snapshot ? { ...snapshot, messages: [] } : undefined;
  }
}

async function fixture(transport = new RetainedTransport()) {
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  preferencesStore.setState({ deletedMessageArchiveEnabled: true });
  const source = store.getState().messages.get("chat-product")!.find(message => message.id === "p-1")!;
  const photo: Message = { ...source, id: "retained-photo", outgoing: false, content: {
    kind: "media", mediaType: "photo", fileId: 777, thumbnailFileId: 778, fileName: "photo.jpg", sizeLabel: "4 KB",
    isDownloaded: true, localPath: "C:/cache/photo.jpg", downloadedSize: 4000,
  } };
  const archive = (message: Message, snapshot = message) => {
    transport.dispatch({ type: "message.upsert", message });
    transport.dispatch({ type: "message.remove", chatId: message.chatId, messageId: message.id,
      permanent: true, source: "remote", preservedMessage: snapshot });
  };
  return { store, transport, photo, source, archive };
}

it.each(["persisted archives", "loaded history"])("caches %s without filling the slots needed by a visible video poster", async source => {
  const { store: initial, photo } = await fixture();
  const archived: Message[] = Array.from({ length: 20 }, (_, index) => ({
    ...photo, id: `old-archive-${index}`, isLocallyDeleted: true, locallyDeletedAt: new Date().toISOString(),
    content: { kind: "media", mediaType: "photo", fileName: "archive.jpg", sizeLabel: "100 KB",
      remoteId: `archive-${index}`, remoteUniqueId: `archive-${index}-unique` },
  }));
  const snapshot = { ...cachedSnapshotFrom(initial.getState()), messages: [],
    locallyDeletedMessages: source === "persisted archives" ? archived : [] };
  const transport = new ArchiveRecoveryTransport({ cachedSnapshot: snapshot });
  const request = vi.fn(async (request: TdObject) => ({ "@type": "file", id: request.file_id,
    local: { is_downloading_active: true, is_downloading_completed: false } }));
  const queue = new FileDownloadQueue(request, () => undefined);
  const downloads: Promise<void>[] = [];
  const lookups = vi.spyOn(transport, "resolveRemoteFile").mockImplementation(async remoteId => ({
    fileId: 100 + Number(remoteId.split("-")[1]), remoteId, remoteUniqueId: `${remoteId}-unique`,
    sizeLabel: "100 KB", canDownload: true, isDownloaded: false,
  }));
  vi.spyOn(transport, "cacheFile").mockImplementation((fileId, priority) => {
    const download = queue.cache(fileId, priority);
    downloads.push(download.catch(() => undefined));
    return download;
  });
  const store = createTelegramStore(transport);
  try {
    await store.getState().initialize();
    if (source === "loaded history") {
      transport.dispatch({ type: "messages.upserted", messages: archived.map((message, index) => ({
        ...message, isLocallyDeleted: false, locallyDeletedAt: undefined,
        content: { ...message.content as Extract<Message["content"], { kind: "media" }>,
          fileId: 100 + index, canDownload: true, isDownloaded: false },
      })) });
    } else {
      await vi.waitFor(() => expect(lookups).toHaveBeenCalledTimes(20));
    }
    await vi.waitFor(() => expect(transport.cacheFile).toHaveBeenCalledTimes(20));
    expect(request).toHaveBeenCalledTimes(3);
    void store.getState().cacheFile(999, 19).catch(() => undefined);
    expect(request.mock.calls.at(-1)?.[0]).toMatchObject({ file_id: 999, priority: 19 });
    expect(request).toHaveBeenCalledTimes(4);
  } finally {
    queue.reset();
    await Promise.all(downloads);
  }
});

it("commits a detached replacement with its window, file and shared media before notifying readers", async () => {
  const { store, transport, photo } = await fixture();
  const { chatId } = photo;
  const input = { chatId, category: "media" as const };
  vi.spyOn(transport, "getMessageContext").mockResolvedValue([photo]);
  vi.spyOn(transport, "searchSharedMedia").mockResolvedValue({
    messages: [photo], totalCount: 1, nextFromMessageId: undefined, hasMore: false,
  });
  store.getState().focusHistoryWindow(chatId, photo.id);
  await store.getState().loadMessage(chatId, photo.id);
  await store.getState().loadSharedMedia(input);
  const visible = () => projectHistoryWindow(store.getState().messages.get(chatId)!, store.getState().histories.get(chatId)?.view);
  expect(visible()).toEqual([photo]);
  const replacement: Message = { ...photo, id: "confirmed", content: {
    ...photo.content as Extract<Message["content"], { kind: "media" }>, fileId: 779,
  } };
  const projections: string[][] = [];
  const unsubscribe = store.subscribe(() => projections.push(visible().map(message => message.id)));
  const changes: MessageChangeEvent[] = [];
  store.getState().subscribeMessageChanges(event => changes.push(event));
  transport.dispatch({ type: "message.replace", oldMessageId: photo.id, message: replacement });
  unsubscribe();
  expect(projections).toEqual([[replacement.id]]);
  expect(visible()[0]).toMatchObject({ id: replacement.id, renderKey: photo.id });
  expect(changes[0]?.type === "replace" && changes[0].message).toBe(visible()[0]);
  expect((await store.getState().loadSharedMedia(input))?.messages).toEqual(visible());
  for (const fileId of [777, 779]) transport.dispatch({ type: "file.updated",
    file: { fileId, localPath: `/cache/${fileId}`, isDownloaded: true, sizeLabel: "4 KB" } });
  expect(visible()[0].content).toMatchObject({ localPath: "/cache/779" });
  expect((await store.getState().loadSharedMedia(input))?.messages).toEqual(visible());
  transport.dispatch({ type: "message.remove", chatId, messageId: replacement.id, source: "local", permanent: true });
  expect(visible()).toEqual([]);
  expect(store.getState().histories.get(chatId)?.view?.excludedIds.has(replacement.id)).toBe(false);
  expect((await store.getState().loadSharedMedia(input))?.messages).toEqual([]);
});

it("keeps a retained copy out of server media and rejects late replacement and context results", async () => {
  const { store, transport, photo, archive } = await fixture();
  const { chatId, id } = photo;
  const input = { chatId, category: "media" as const };
  vi.spyOn(transport, "searchSharedMedia").mockResolvedValue({
    messages: [photo], totalCount: 1, nextFromMessageId: undefined, hasMore: false,
  });
  await store.getState().loadSharedMedia(input);
  const late = store.getState().loadSharedMedia(input, true);
  archive(photo);
  const current = () => store.getState().messages.get(chatId)?.find(message => message.id === id);
  const retained = current();
  expect(retained?.isLocallyDeleted).toBe(true);
  expect(await late).toMatchObject({ messages: [], totalCount: 0 });
  expect((await store.getState().loadSharedMedia(input))?.messages).toEqual([]);
  transport.dispatch({ type: "message.replace", oldMessageId: id, message: photo });
  expect(current()).toBe(retained);
  vi.spyOn(transport, "getMessageContext").mockResolvedValue([photo]);
  const context = store.getState().loadMessage(chatId, id, { forceContext: true });
  await store.getState().deleteMessage(id, false, chatId);
  expect(await context).toBe(false);
  expect(current()).toBeUndefined();
  expect(store.getState().histories.get(chatId)?.view?.excludedIds.has(id)).not.toBe(true);
});

it("retains a visible message after the transport has evicted its raw copy", async () => {
  const { store, transport, photo } = await fixture();
  transport.dispatch({ type: "message.upsert", message: photo });
  transport.dispatch({ type: "message.remove", chatId: photo.chatId, messageId: photo.id,
    permanent: true, source: "remote" });
  expect(store.getState().messages.get(photo.chatId)?.find(message => message.id === photo.id))
    .toMatchObject({ isLocallyDeleted: true, content: photo.content });
});

it("does not resurrect a deliberately removed archive from a delayed history response", async () => {
  const { store, transport, photo, archive } = await fixture();
  archive(photo);
  await store.getState().deleteMessage(photo.id, false, photo.chatId);
  transport.dispatch({ type: "messages.upserted", messages: [photo] });
  expect(store.getState().messages.get(photo.chatId)?.some(message => message.id === photo.id)).toBe(false);
});

it("keeps a loaded photo preview and saves its local file after deletion and late history replay", async () => {
  const { store, transport, photo, archive } = await fixture();
  const stale: Message = { ...photo, content: { ...photo.content as Extract<Message["content"], { kind: "media" }>,
    localPath: undefined, isDownloaded: false, isDownloading: true } };
  archive(photo, stale);
  const changes: MessageChangeEvent[] = [];
  store.getState().subscribeMessageChanges(event => changes.push(event));
  transport.dispatch({ type: "message.upsert", message: stale });
  transport.dispatch({ type: "messages.upserted", messages: [stale] });
  const retained = store.getState().messages.get(photo.chatId)!.find(message => message.id === photo.id)!;
  expect(retained).toMatchObject({ isLocallyDeleted: true,
    content: { localPath: "C:/cache/photo.jpg", isDownloaded: true, isDownloading: false, progress: 1 } });
  expect(localMediaSource((retained.content as typeof stale.content & { localPath: string }).localPath)).toBe("C:/cache/photo.jpg");
  expect(messageCanBeSaved(retained)).toBe(true);
  for (const event of changes.filter(event => event.type === "upsert")) {
    expect(event.messages[0]).toMatchObject({ isLocallyDeleted: true, content: retained.content });
  }
  const download = vi.spyOn(transport, "downloadFile").mockResolvedValue();
  await store.getState().downloadFile(777, "photo.jpg");
  expect(download).toHaveBeenCalledWith(777, "photo.jpg", "C:/cache/photo.jpg");
  expect(cachedSnapshotFrom(store.getState()).locallyDeletedMessages?.[0].content).toMatchObject({ localPath: "C:/cache/photo.jpg" });
});

it("starts caching an undownloaded sticker before a remote permanent deletion", async () => {
  const { store, transport, source, archive } = await fixture();
  const cache = vi.spyOn(transport, "cacheFile");
  const sticker: Message = {
    ...source,
    id: "retained-sticker",
    content: {
      kind: "media",
      mediaType: "sticker",
      fileName: "sticker.tgs",
      sizeLabel: "12 KB",
      fileId: 880,
      canDownload: true,
      isDownloaded: false,
      isDownloading: false,
      width: 512,
      height: 512,
      mimeType: "application/x-tgsticker",
    },
  };
  archive(sticker);
  expect(cache).toHaveBeenCalledWith(880, 48);
  expect(store.getState().messages.get(sticker.chatId)?.find(message => message.id === sticker.id))
    .toMatchObject({ isLocallyDeleted: true, content: { mediaType: "sticker", fileId: 880 } });
});

it("finishes a photo and thumbnail download after their server message has gone", async () => {
  const { store, transport, photo, archive } = await fixture();
  archive({ ...photo, content: { ...photo.content as Extract<Message["content"], { kind: "media" }>,
    localPath: undefined, isDownloaded: false } });
  transport.dispatch({ type: "file.updated", file: { fileId: 777, sizeLabel: "4 KB", isDownloaded: false, isDownloading: true, downloadedSize: 2000, progress: 0.5 } });
  expect(store.getState().messages.get(photo.chatId)!.find(message => message.id === photo.id)?.content)
    .toMatchObject({ isDownloading: true, downloadedSize: 2000 });
  for (const fileId of [777, 778]) transport.dispatch({ type: "file.updated", file: {
    fileId, sizeLabel: "4 KB", localPath: `C:/cache/${fileId}.jpg`, isDownloaded: true, isDownloading: false, progress: 1,
  } });
  expect(store.getState().messages.get(photo.chatId)!.find(message => message.id === photo.id)).toMatchObject({
    isLocallyDeleted: true, content: { fileId: 777, sizeLabel: "4 KB", localPath: "C:/cache/777.jpg", thumbnailPath: "C:/cache/778.jpg", isDownloaded: true },
  });
});

it.each([777, 778, 999])("ignores reused runtime ID %s when restoring a legacy archive", async fileId => {
  const { store: initial, photo, archive } = await fixture();
  archive(photo);
  const saved = { ...cachedSnapshotFrom(initial.getState()), messages: [] };
  expect(saved.locallyDeletedMessages?.[0].content).toMatchObject({ fileId: undefined, thumbnailFileId: undefined });
  // Old application versions persisted both numeric handles and active transfer flags.
  const snapshot: CachedTelegramSnapshot = JSON.parse(JSON.stringify({ ...saved, locallyDeletedMessages: [{
    ...saved.locallyDeletedMessages![0], content: { ...photo.content, thumbnailPath: "C:/cache/thumb.jpg",
      isDownloading: true, thumbnailIsDownloading: true, canDownload: true, thumbnailCanDownload: true },
  }] }));
  const transport = new ArchiveRecoveryTransport({ cachedSnapshot: snapshot });
  const resolve = vi.spyOn(transport, "resolveRemoteFile");
  const cache = vi.spyOn(transport, "cacheFile");
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  const read = () => store.getState().messages.get(photo.chatId)!.find(message => message.id === photo.id)!;
  const restored = read();
  expect(restored.content).toMatchObject({ fileId: undefined, thumbnailFileId: undefined,
    localPath: "C:/cache/photo.jpg", thumbnailPath: "C:/cache/thumb.jpg", isDownloaded: true,
    isDownloading: false, thumbnailIsDownloading: false, canDownload: false, thumbnailCanDownload: false });
  transport.dispatch({ type: "file.updated", file: { fileId, remoteId: "unrelated", remoteUniqueId: "other",
    sizeLabel: "4 KB", localPath: "C:/cache/unrelated.jpg", isDownloaded: true } });
  expect(read()).toBe(restored);
  expect(resolve).not.toHaveBeenCalled();
  expect(cache).not.toHaveBeenCalled();
  expect(cachedSnapshotFrom(store.getState()).locallyDeletedMessages?.[0].content)
    .toMatchObject({ localPath: "C:/cache/photo.jpg", thumbnailPath: "C:/cache/thumb.jpg" });
  const save = vi.spyOn(transport, "saveFileToDownloads");
  await store.getState().saveFileToDownloads("C:/cache/photo.jpg", "photo.jpg");
  expect(save).toHaveBeenCalledWith("C:/cache/photo.jpg", "photo.jpg");
  const copy = vi.spyOn(transport, "sendMediaCopy");
  expect(await store.getState().forwardMessages(photo.chatId, [photo.id], "chat-mia"))
    .toEqual({ forwardedCount: 0, failedMessageIds: [photo.id] });
  expect(copy).toHaveBeenCalledWith(expect.objectContaining({ content: expect.objectContaining({ fileId: undefined }) }));
});

const withRemoteIdentity = (photo: Message): Message => ({ ...photo, content: {
  ...photo.content as Extract<Message["content"], { kind: "media" }>,
  remoteId: "photo-remote", remoteUniqueId: "photo-unique",
  thumbnailRemoteId: "thumb-remote", thumbnailRemoteUniqueId: "thumb-unique",
} });

it("rebinds persisted photo and thumbnail identities independently before accepting updates or downloading", async () => {
  const { store: initial, photo, archive } = await fixture();
  archive({ ...withRemoteIdentity(photo), content: {
    ...withRemoteIdentity(photo).content as Extract<Message["content"], { kind: "media" }>,
    localPath: undefined, isDownloaded: false,
  } });
  const snapshot = JSON.parse(JSON.stringify({ ...cachedSnapshotFrom(initial.getState()), messages: [] }));
  const transport = new ArchiveRecoveryTransport({ cachedSnapshot: snapshot });
  const pending = new Map<string, (file: MessageFileState) => void>();
  vi.spyOn(transport, "resolveRemoteFile").mockImplementation(remoteId => new Promise(resolve => pending.set(remoteId, resolve)));
  const cache = vi.spyOn(transport, "cacheFile");
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  const read = () => store.getState().messages.get(photo.chatId)!.find(message => message.id === photo.id)!.content;
  expect(pending.size).toBe(2);
  expect(cache).not.toHaveBeenCalled();
  transport.dispatch({ type: "file.updated", file: { fileId: 777, remoteId: "other", remoteUniqueId: "other",
    sizeLabel: "4 KB", localPath: "C:/cache/other.jpg", isDownloaded: true } });
  expect(read()).toMatchObject({ fileId: undefined });
  expect(read()).not.toHaveProperty("localPath");
  pending.get("thumb-remote")!({ fileId: 1778, remoteId: "thumb-remote", remoteUniqueId: "thumb-unique",
    sizeLabel: "1 KB", localPath: "C:/cache/new-thumb.jpg", isDownloaded: true });
  await vi.waitFor(() => expect(read()).toMatchObject({ thumbnailFileId: 1778, thumbnailPath: "C:/cache/new-thumb.jpg" }));
  expect(cache).not.toHaveBeenCalled();
  // TDLib may return another valid remote ID for the same persistent unique ID.
  pending.get("photo-remote")!({ fileId: 1777, remoteId: "photo-remote-refreshed", remoteUniqueId: "photo-unique",
    sizeLabel: "4 KB", canDownload: true, isDownloaded: false });
  await vi.waitFor(() => expect(read()).toMatchObject({ fileId: 1777, remoteId: "photo-remote-refreshed" }));
  expect(cache).toHaveBeenCalledWith(1777, 16);
  expect(cache).not.toHaveBeenCalledWith(777, expect.anything());
  const before = read();
  transport.dispatch({ type: "file.updated", file: { fileId: 1777, remoteUniqueId: "wrong",
    sizeLabel: "4 KB", localPath: "C:/cache/wrong.jpg", isDownloaded: true } });
  expect(read()).toBe(before);
  transport.dispatch({ type: "file.updated", file: { fileId: 1777, remoteId: "photo-remote-refreshed", remoteUniqueId: "photo-unique",
    sizeLabel: "4 KB", localPath: "C:/cache/completed.jpg", isDownloaded: true } });
  expect(read()).toMatchObject({ localPath: "C:/cache/completed.jpg", thumbnailPath: "C:/cache/new-thumb.jpg" });
  const persisted = JSON.parse(JSON.stringify(cachedSnapshotFrom(store.getState()))).locallyDeletedMessages[0].content;
  expect(persisted).toMatchObject({ remoteId: "photo-remote-refreshed", remoteUniqueId: "photo-unique",
    thumbnailRemoteId: "thumb-remote", thumbnailRemoteUniqueId: "thumb-unique", localPath: "C:/cache/completed.jpg" });
  expect(persisted).not.toHaveProperty("fileId");
  expect(persisted).not.toHaveProperty("thumbnailFileId");
});

it.each(["wrong identity", "missing identity", "lookup failure"])("keeps local previews and disables unverified handles after %s", async failure => {
  const { store: initial, photo, archive } = await fixture();
  archive(withRemoteIdentity(photo));
  const transport = new ArchiveRecoveryTransport({ cachedSnapshot: cachedSnapshotFrom(initial.getState()) });
  vi.spyOn(transport, "resolveRemoteFile").mockImplementation(async remoteId => {
    if (failure === "lookup failure") throw new Error("inaccessible");
    return { fileId: 777, remoteId, remoteUniqueId: failure === "wrong identity" ? "wrong" : undefined,
      sizeLabel: "4 KB", localPath: "C:/cache/wrong.jpg", isDownloaded: true };
  });
  const cache = vi.spyOn(transport, "cacheFile");
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  expect(store.getState().messages.get(photo.chatId)!.find(message => message.id === photo.id)?.content)
    .toMatchObject({ fileId: undefined, thumbnailFileId: undefined, localPath: "C:/cache/photo.jpg", isDownloaded: true, canDownload: false });
  expect(cache).not.toHaveBeenCalled();
});

it("preserves completed local files when a verified lookup has lost its local state", async () => {
  const { store: initial, photo, archive } = await fixture();
  archive({ ...withRemoteIdentity(photo), content: { ...withRemoteIdentity(photo).content as Extract<Message["content"], { kind: "media" }>,
    thumbnailPath: "C:/cache/thumb.jpg" } });
  const transport = new ArchiveRecoveryTransport({ cachedSnapshot: cachedSnapshotFrom(initial.getState()) });
  vi.spyOn(transport, "resolveRemoteFile").mockImplementation(async remoteId => ({
    fileId: remoteId === "photo-remote" ? 1777 : 1778, remoteId,
    remoteUniqueId: remoteId === "photo-remote" ? "photo-unique" : "thumb-unique",
    sizeLabel: "4 KB", isDownloaded: false, isDownloading: false, localPath: undefined,
  }));
  const cache = vi.spyOn(transport, "cacheFile");
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  expect(store.getState().messages.get(photo.chatId)!.find(message => message.id === photo.id)?.content)
    .toMatchObject({ fileId: 1777, thumbnailFileId: 1778, localPath: "C:/cache/photo.jpg",
      thumbnailPath: "C:/cache/thumb.jpg", isDownloaded: true });
  expect(cache).not.toHaveBeenCalled();
  const download = vi.spyOn(transport, "downloadFile").mockResolvedValue();
  await store.getState().downloadFile(1777, "photo.jpg");
  expect(download).toHaveBeenCalledWith(1777, "photo.jpg", "C:/cache/photo.jpg");
});

it("does not recreate an archive deleted while its persistent file is being resolved", async () => {
  const { store: initial, photo, archive } = await fixture();
  archive(withRemoteIdentity(photo));
  const transport = new ArchiveRecoveryTransport({ cachedSnapshot: cachedSnapshotFrom(initial.getState()) });
  const finishes: Array<(file: MessageFileState | undefined) => void> = [];
  vi.spyOn(transport, "resolveRemoteFile").mockImplementation(() => new Promise(resolve => finishes.push(resolve)));
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  await store.getState().deleteMessage(photo.id, false, photo.chatId);
  for (const finish of finishes) finish({ fileId: 1777, remoteId: "photo-remote", remoteUniqueId: "photo-unique", sizeLabel: "4 KB" });
  await Promise.resolve();
  transport.dispatch({ type: "file.updated", file: { fileId: 1777, remoteUniqueId: "photo-unique", sizeLabel: "4 KB", localPath: "C:/cache/new.jpg" } });
  expect(store.getState().messages.get(photo.chatId)!.some(message => message.id === photo.id)).toBe(false);
  expect(cachedSnapshotFrom(store.getState()).locallyDeletedMessages).toEqual([]);
});

it("discards lookups from the old account and restores the new account independently", async () => {
  const { store: initial, photo, archive } = await fixture();
  archive(withRemoteIdentity(photo));
  const snapshot = { ...cachedSnapshotFrom(initial.getState()), messages: [] };
  const accounts: TelegramAccount[] = ["default", "secondary"].map(id => ({ id, userId: id, displayName: id, avatar: { label: id, color: "#3390ec" } }));
  const pending = new Map<string, (file: MessageFileState | undefined) => void>();
  class SwitchingTransport extends ArchiveRecoveryTransport {
    active = "default";
    override async getAccountState() { return { activeAccountId: this.active, accounts }; }
    override async registerCurrentAccount() { return this.getAccountState(); }
    override async selectAccount(id: string) { this.active = id; return this.getAccountState(); }
    override async loadCachedSnapshot() { return structuredClone({ ...snapshot, accountId: this.active }); }
    override resolveRemoteFile(remoteId: string) {
      return new Promise<MessageFileState | undefined>(resolve => pending.set(`${this.active}:${remoteId}`, resolve));
    }
  }
  const transport = new SwitchingTransport();
  const store = createTelegramStore(transport);
  await store.getState().initialize();
  expect(pending.size).toBe(2);
  expect(await store.getState().switchAccount("secondary")).toBe(true);
  transport.setConnectionStatus("online");
  await vi.waitFor(() => expect(pending.size).toBe(4));
  const file: MessageFileState = { fileId: 1777, remoteId: "photo-remote", remoteUniqueId: "photo-unique", sizeLabel: "4 KB",
    localPath: "C:/cache/old-account.jpg", isDownloaded: true };
  pending.get("default:photo-remote")!(file);
  pending.get("default:thumb-remote")!(undefined);
  await Promise.resolve();
  const read = () => store.getState().messages.get(photo.chatId)!.find(message => message.id === photo.id)!.content;
  expect(read()).toMatchObject({ fileId: undefined, localPath: "C:/cache/photo.jpg" });
  pending.get("secondary:photo-remote")!({ ...file, fileId: 2777, localPath: "C:/cache/new-account.jpg" });
  pending.get("secondary:thumb-remote")!(undefined);
  await vi.waitFor(() => expect(read()).toMatchObject({ fileId: 2777, localPath: "C:/cache/new-account.jpg" }));
});

it("removes retained files from incremental indexes and does not recreate them on later file updates", async () => {
  const { store, transport, photo, archive } = await fixture();
  archive(photo);
  const index = new ManagedDownloadIndex(store.getState().messages);
  const events: MessageChangeEvent[] = [];
  store.getState().subscribeMessageChanges(event => {
    events.push(event);
    if (event.type === "remove") index.remove(event.chatId, event.messageIds);
  });
  expect(index.createRequest("default", 777, "photo.jpg", store.getState().chats).messageId).toBe(photo.id);
  await store.getState().deleteMessage(photo.id, false, photo.chatId);
  expect(events).toContainEqual({ type: "remove", chatId: photo.chatId, messageIds: [photo.id] });
  expect(index.createRequest("default", 777, "photo.jpg", store.getState().chats).messageId).toBeUndefined();
  transport.dispatch({ type: "file.updated", file: { fileId: 777, sizeLabel: "4 KB", localPath: "C:/cache/photo.jpg", isDownloaded: true } });
  expect(store.getState().messages.get(photo.chatId)!.some(message => message.id === photo.id)).toBe(false);
});

it.each([
  ["u-jules", "@Jules"],
  ["chat:chat-release", "Release Notes"],
])("forwards retained text with the original author and only mentions users (%s)", async (senderId, author) => {
  const { store, transport, source, archive } = await fixture();
  const message = { ...source, id: "retained-text", senderId, content: { kind: "text" as const, text: "Hello" } };
  archive(message);
  const send = vi.spyOn(transport, "sendMessage");
  const result = await store.getState().forwardMessages(message.chatId, [message.id], "chat-mia");
  expect(result).toEqual({ forwardedCount: 1, failedMessageIds: [] });
  const text = `${author}\nHello`;
  expect(send).toHaveBeenCalledWith({
    chatId: "chat-mia", topicId: undefined, clearDraft: false, text, signal: store.getState().messageActionSignal,
    entities: [
      { kind: "blockquote", offset: 0, length: text.length },
      ...(senderId === "u-jules" ? [{ kind: "mentionName", offset: 0, length: author.length, userId: senderId }] : []),
    ],
  });
});

it("sends retained media and live batches in their original order", async () => {
  const { store, transport, photo, archive } = await fixture();
  archive(photo);
  const calls: string[] = [];
  const forward = transport.forwardMessages.bind(transport);
  vi.spyOn(transport, "forwardMessages").mockImplementation(async input => { calls.push(...input.messageIds); return forward(input); });
  const copy = transport.sendMediaCopy.bind(transport);
  vi.spyOn(transport, "sendMediaCopy").mockImplementation(async input => { calls.push(photo.id); return copy(input); });
  const result = await store.getState().forwardMessages(photo.chatId, ["p-1", photo.id, "p-2", "p-3"], "chat-mia");
  expect(calls).toEqual(["p-1", photo.id, "p-2", "p-3"]);
  expect(result).toEqual({ forwardedCount: 4, failedMessageIds: [] });
  expect(store.getState().messages.get("chat-mia")!.some(message =>
    message.content.kind === "media" && message.content.fileId === 777)).toBe(true);
  expect(transport.forwardMessages).toHaveBeenCalledTimes(2);
});

it("reports an unavailable retained media file as a failure without sending its name as text", async () => {
  const { store, transport, photo, archive } = await fixture();
  archive({ ...photo, content: { ...photo.content as Extract<Message["content"], { kind: "media" }>, fileId: undefined } });
  const sendText = vi.spyOn(transport, "sendMessage");
  expect(await store.getState().forwardMessages(photo.chatId, [photo.id, "p-2"], "chat-mia"))
    .toEqual({ forwardedCount: 1, failedMessageIds: [photo.id] });
  expect(sendText).not.toHaveBeenCalled();
});

for (const transition of ["switch", "failed switch", "failed logout"]) {
  it.each(["live", "retained text", "retained media", "description"])(
    `retires a pending %s forward on ${transition} without resuming the batch`, async stage => {
      const { store, transport, source, photo, archive } = await fixture();
      archive(photo);
      archive({ ...source, id: "retained", content: { kind: "text", text: "quoted" } });
      const state = store.getState();
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const calls: string[] = [];
      const owners: (AbortSignal | undefined)[] = [];
      const wait = async (kind: string, signal?: AbortSignal) => {
        calls.push(kind);
        owners.push(signal);
        if (kind === stage) await gate;
        signal?.throwIfAborted();
      };
      vi.spyOn(transport, "forwardMessages").mockImplementation(async input => {
        await wait("live", input.signal);
        return { forwardedCount: input.messageIds.length, failedMessageIds: [] };
      });
      vi.spyOn(transport, "sendMediaCopy").mockImplementation(input => wait("retained media", input.signal));
      vi.spyOn(transport, "sendMessage").mockImplementation(input =>
        wait(input.text === "note" ? "description" : "retained text", input.signal));
      const ids = stage === "description" ? [source.id] : [source.id, "retained", photo.id, "p-2"];
      const forwarding = state.forwardMessages(source.chatId, ids, "chat-mia", undefined, "note");
      await vi.waitFor(() => expect(calls.at(-1)).toBe(stage));
      const attempted = [...calls];
      expect(owners.every(signal => signal === state.messageActionSignal)).toBe(true);
      if (transition === "failed logout") {
        vi.spyOn(transport, "logOut").mockRejectedValueOnce(new Error("logout failed"));
        expect(await state.logOutCurrentAccount()).toBe(false);
      } else {
        if (transition === "failed switch") {
          vi.spyOn(transport, "saveCachedSnapshot").mockRejectedValueOnce(new Error("cannot save"));
        }
        expect(await state.switchAccount("secondary")).toBe(transition === "switch");
      }
      store.setState({ operationError: "current" });
      const records = conversationActivityStore.getState().records;
      release();
      expect(await forwarding).toBeUndefined();
      expect(calls).toEqual(attempted);
      expect(store.getState().operationError).toBe("current");
      expect(conversationActivityStore.getState().records).toBe(records);
    },
  );
}

it.each([false, true])("cancels retained forwarding and its description on account switch (rejection: %s)", async reject => {
  const accounts: TelegramAccount[] = ["default", "secondary"].map(id => ({ id, userId: id, displayName: id, avatar: { label: id, color: "#3390ec" } }));
  let finish!: () => void;
  const gate = new Promise<void>((resolve, rejectPromise) => { finish = () => reject ? rejectPromise(new Error("runtime closed")) : resolve(); });
  class SwitchingTransport extends RetainedTransport {
    active = "default";
    sent: SendMessageInput[] = [];
    override async getAccountState() { return { activeAccountId: this.active, accounts }; }
    override async registerCurrentAccount() { return this.getAccountState(); }
    override async selectAccount(id: string) { this.active = id; return this.getAccountState(); }
    override async sendMessage(input: SendMessageInput) { this.sent.push(input); if (this.sent.length === 1) await gate; }
  }
  const transport = new SwitchingTransport();
  const { store, source, archive } = await fixture(transport);
  const ids = ["retained-first", "retained-second"];
  for (const id of ids) archive({ ...source, id, outgoing: false, content: { kind: "text", text: id } });
  const forwarding = store.getState().forwardMessages(source.chatId, ids, "chat-mia", undefined, "description");
  expect(transport.sent).toHaveLength(1);
  await store.getState().switchAccount("secondary");
  finish();
  expect(await forwarding).toBeUndefined();
  expect(transport.sent).toHaveLength(1);
  expect(store.getState().operationError).toBeUndefined();
});
