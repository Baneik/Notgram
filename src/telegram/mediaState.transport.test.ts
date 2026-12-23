import { afterEach, expect, it, vi } from "vitest";
import { TauriTelegramTransport } from "./tauriTransport";
import { TdRequestBroker } from "./tdRequestBroker";
import type { TdObject } from "./tdlibMapper";
import type { TelegramEvent } from "./types";

afterEach(() => vi.unstubAllGlobals());

it("projects native transfer intent through file updates without re-publishing and hydrating messages", async () => {
  const transport = new TauriTelegramTransport();
  const events: TelegramEvent[] = [];
  const internal = transport as unknown as {
    listener: (event: TelegramEvent) => void;
    emitMessage: (raw: TdObject) => void;
    handleUpdateBatch: (updates: TdObject[]) => void;
  };
  internal.listener = event => events.push(event);
  const file = { ...photo(true), notgram_download_requested: false };
  internal.emitMessage(message(file));
  const lastMessage = () => events.filter(event => event.type === "message.upsert").at(-1);
  expect(lastMessage()).toMatchObject({ message: { content: { isDownloading: false } } });
  const initialCount = events.filter(event => event.type === "message.upsert" || event.type === "messages.upserted").length;
  for (const requested of [true, false]) {
    internal.handleUpdateBatch([{ "@type": "updateFile", file: { ...file, notgram_download_requested: requested } }]);
    expect(events.filter(event => event.type === "file.updated").at(-1)).toMatchObject({ file: { isDownloading: requested } });
    expect(events.filter(event => event.type === "message.upsert" || event.type === "messages.upserted")).toHaveLength(initialCount);
  }
  const raw = (internal as unknown as { rawMessages: Map<string, Map<string, TdObject>> }).rawMessages.get("7")!.get("1")!;
  (transport as unknown as { request: () => Promise<TdObject> }).request = async () => raw;
  expect((await transport.getMessage("7", "1"))?.content).toMatchObject({ isDownloading: false });
});

it.each([
  "Downloaded file is outside the active TDLib files directory",
  "This message cannot be saved or has expired",
  "Unable to reserve downloaded file: access denied",
])("preserves a concrete native saving failure: %s", async error => {
  const invoke = vi.fn(async () => { throw error; });
  vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
  const transport = new TauriTelegramTransport();
  (transport as unknown as { request: () => Promise<TdObject> }).request = async () => photo(false);
  await expect(transport.downloadFile(91, "photo.jpg")).rejects.toThrow(error);
});

const photo = (active: boolean): TdObject => ({
  "@type": "file", id: 91, size: 4096,
  local: { can_be_downloaded: true, is_downloading_active: active, is_downloading_completed: !active, path: active ? "" : "C:/cache/photo.jpg" },
  remote: {},
});
const message = (file: TdObject): TdObject => ({
  "@type": "message", id: 1, chat_id: 7, date: 1_700_000_000,
  sender_id: { "@type": "messageSenderUser", user_id: 11 },
  content: { "@type": "messagePhoto", photo: { sizes: [{ width: 800, height: 600, photo: file }] } },
});

const mediaSession = () => {
  const invoke = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {
    invoke,
    convertFileSrc: (id: string) => `https://notgram-media.localhost/${id}`,
  } });
  const transport = new TauriTelegramTransport();
  const internal = transport as unknown as {
    request: (request: TdObject) => Promise<TdObject>;
    resetSessionState: () => void;
    updateFile: (file: TdObject) => void;
  };
  const request = vi.fn(async (_request: TdObject) => photo(false));
  internal.request = request;
  return { transport, internal, request, invoke };
};

it("owns a download through its single native save and retires the wait on session reset", async () => {
  const { transport, internal, invoke } = mediaSession();
  let finish!: (path: string) => void;
  invoke.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
  const first = transport.downloadFile(91, "photo.jpg");
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  transport.resetSyncState();
  internal.updateFile(photo(false));
  const shared = transport.downloadFile(91, "photo.jpg");
  await Promise.resolve();
  expect(invoke).toHaveBeenCalledTimes(1);
  internal.resetSessionState();
  const retired = Promise.allSettled([first, shared]);
  invoke.mockResolvedValueOnce("new.jpg");
  const next = transport.downloadFile(91, "photo.jpg");
  finish("old.jpg");
  expect(await retired).toMatchObject([{ status: "rejected" }, { status: "rejected" }]);
  await expect(next).resolves.toBe("new.jpg");
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("does not return a retained file saved by a replaced session", async () => {
  const { transport, internal, invoke } = mediaSession();
  invoke.mockResolvedValueOnce("old.jpg");
  const saved = transport.downloadFile(91, "photo.jpg", "retained.jpg");
  internal.resetSessionState();
  await expect(saved).rejects.toThrow("TDLib session superseded");
});

it("does not queue a picker asset from the previous session after lookup", async () => {
  const { transport, internal, request } = mediaSession();
  request.mockResolvedValueOnce(photo(true));
  const asset = transport.loadEmojiAsset({ id: "a", fileId: 91, kind: "sticker", fileName: "a.webp" });
  internal.resetSessionState();
  await expect(asset).rejects.toThrow("TDLib session superseded");
  expect(request).toHaveBeenCalledTimes(1);
});

const stream = { fileId: 91, size: 4096 };

it("only unblocks prefetch when the current session and lease are released", async () => {
  const { transport, invoke, request } = mediaSession();
  invoke.mockResolvedValueOnce({ session: 4, lease: 1 });
  const source = await transport.streamFile(stream);
  transport.resetSyncState();
  await transport.suspendFileStream(91, "invalid");
  expect(invoke).toHaveBeenCalledTimes(1);
  await transport.suspendFileStream(91, source.replace("session=4", "session=3"));
  await transport.cacheFile(91);
  expect(request).not.toHaveBeenCalled();
  await transport.suspendFileStream(91, source);
  expect(invoke.mock.calls.at(-1)?.slice(0, 2)).toEqual(["telegram_suspend_media_stream", { fileId: 91, session: 4, lease: 1 }]);
  await transport.cacheFile(91);
  expect(request).toHaveBeenCalledTimes(1);
});

it("does not undo explicit cancellation when releasing a stream", async () => {
  const { transport, invoke, request } = mediaSession();
  invoke.mockResolvedValueOnce({ session: 4, lease: 1 });
  const source = await transport.streamFile(stream);
  await transport.cancelFileDownload(91);
  await transport.suspendFileStream(91, source);
  await transport.cacheFile(91);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ "@type": "cancelDownloadFile" }));
});

it.each([false, true])("releases a late registration without disturbing its replacement (reset: %s)", async reset => {
  const { transport, internal, request, invoke } = mediaSession();
  let finish!: (owner: { session: number; lease: number }) => void;
  invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const first = transport.streamFile(stream);
  if (reset) internal.resetSessionState();
  invoke.mockResolvedValueOnce({ session: 4, lease: 2 });
  const source = await transport.streamFile(stream);
  finish({ session: 4, lease: 1 });
  await expect(first).rejects.toThrow("TDLib session superseded");
  expect(invoke.mock.calls.at(-1)?.slice(0, 2)).toEqual(["telegram_suspend_media_stream", { fileId: 91, session: 4, lease: 1 }]);
  await transport.cacheFile(91);
  expect(request).not.toHaveBeenCalled();
  await transport.suspendFileStream(91, source);
  await transport.cacheFile(91);
  expect(request).toHaveBeenCalledTimes(1);
});

it.each([false, true])("keeps file completion after batched history hydration (known message: %s)", async known => {
  const transport = new TauriTelegramTransport();
  const internal = transport as unknown as {
    requestBroker: TdRequestBroker;
    handleUpdateBatch: (updates: TdObject[]) => void;
    emitMessage: (raw: TdObject) => void;
  };
  let request: TdObject | undefined;
  internal.requestBroker = new TdRequestBroker(async (_command, args) => { request = args?.request as TdObject; });
  const raw = message(photo(true));
  if (known) internal.emitMessage(raw);
  const pending = transport.loadChatHistory("7", 1);
  expect(request?.["@type"]).toBe("getChatHistory");
  internal.handleUpdateBatch([
    { "@type": "messages", "@extra": request?.["@extra"], messages: [raw] },
    { "@type": "updateFile", file: photo(false) },
  ]);
  const page = await pending;
  expect(page.messages?.[0].content).toMatchObject({ isDownloaded: true, isDownloading: false, localPath: "C:/cache/photo.jpg" });
});
