import { beforeEach, expect, it, vi } from "vitest";
import { AttachmentOutboxStore, describeOutgoingAttachments } from "../store/attachmentOutbox";
import { TauriTelegramTransport } from "./tauriTransport";

const { invoke, isTauri } = vi.hoisted(() => ({ invoke: vi.fn(), isTauri: vi.fn() }));
vi.mock("@tauri-apps/api/core", async importOriginal => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  invoke,
  isTauri,
}));

beforeEach(() => {
  invoke.mockReset();
  isTauri.mockReturnValue(true);
});

it("stages a discussion attachment with separate thread and nested reply IDs", async () => {
  isTauri.mockReturnValue(false);
  invoke.mockResolvedValue(false);
  await new TauriTelegramTransport().sendFiles({
    chatId: "-99", discussionThreadId: "3145728", replyToMessageId: "4194304",
    attachments: [{ kind: "document", file: new File(["file"], "reply.txt") }],
  });
  expect(invoke).toHaveBeenCalledWith("telegram_send_pasted_files", expect.objectContaining({
    chatId: -99, topicId: undefined, discussionThreadId: 3145728, replyToMessageId: 4194304,
  }));
});

it("shares staged draft bytes with uploads only for the same account", async () => {
  let activeAccountId = "first";
  const file = new File(["draft"], "note.txt", { type: "text/plain" });
  const attachments = [{ kind: "document" as const, file }];
  invoke.mockImplementation(async (command, args) => {
    switch (command) {
      case "telegram_account_state": return { activeAccountId };
      case "telegram_begin_blob": return `blob-${args.accountId}`;
      case "telegram_append_blob": return;
      case "telegram_commit_blob": return { token: args.token, size: file.size, chunks: ["part"], fingerprint: "digest" };
      case "telegram_attachment_batch": return;
      // Stop at the IPC boundary without waiting for a TDLib acknowledgement.
      case "telegram_send_pasted_files": return false;
      default: throw new Error(`Unexpected command ${command}`);
    }
  });

  const metadata = await describeOutgoingAttachments("draft", attachments);
  await new AttachmentOutboxStore().put({
    accountId: activeAccountId, id: "draft", createdAt: new Date().toISOString(), attachments, metadata,
  });
  expect(invoke).toHaveBeenCalledWith("telegram_attachment_batch", expect.objectContaining({
    accountId: "first", value: expect.objectContaining({ files: [expect.objectContaining({ token: "blob-first" })] }),
  }));

  const transport = new TauriTelegramTransport();
  for (const accountId of ["first", "second"]) {
    activeAccountId = accountId;
    await expect(transport.sendFiles({ chatId: "7", attachments })).resolves.toBe(false);
    expect(invoke).toHaveBeenLastCalledWith("telegram_send_pasted_files", expect.objectContaining({
      accountId, files: [expect.objectContaining({ blobToken: `blob-${accountId}` })],
    }));
  }
  expect(invoke.mock.calls.filter(([command]) => command === "telegram_append_blob").map(([, args]) => args))
    .toEqual(["first", "second"].map(accountId => ({
      accountId, token: `blob-${accountId}`, offset: 0, dataBase64: btoa("draft"),
    })));
  // Draft staging looks up the first owner once. Each upload resolves one owner for both bytes and IPC.
  expect(invoke.mock.calls.filter(([command]) => command === "telegram_account_state")).toHaveLength(3);
});

it("encodes inline file bytes across the string conversion boundary without native staging", async () => {
  isTauri.mockReturnValue(false);
  invoke.mockResolvedValue(false);
  const binary = "\x00\xff".repeat(16_385);
  const file = new File([Uint8Array.from(binary, c => c.charCodeAt(0))], "bytes.bin");
  await new TauriTelegramTransport().sendFiles({ chatId: "7", attachments: [{ kind: "document", file }] });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith("telegram_send_pasted_files", expect.objectContaining({
    accountId: undefined, files: [expect.objectContaining({ dataBase64: btoa(binary) })],
  }));
});

it("counts thumbnails toward the same 512 MiB batch limit for drafts and uploads", async () => {
  isTauri.mockReturnValue(false);
  const file = new File(["video"], "clip.mp4");
  Object.defineProperty(file, "size", { value: 512 * 1024 * 1024 });
  const attachments = [{ kind: "video" as const, file, thumbnail: new File(["x"], "cover.jpg") }];
  const metadata = await describeOutgoingAttachments("draft", attachments);
  await expect(new AttachmentOutboxStore().put({
    id: "draft", createdAt: new Date().toISOString(), attachments, metadata,
  })).rejects.toThrow("512 MB");
  await expect(new TauriTelegramTransport().sendFiles({ chatId: "7", attachments })).rejects.toThrow("512 MB");
  expect(invoke).not.toHaveBeenCalled();
});
