import { afterEach, describe, expect, it, vi } from "vitest";

import { TdRequestBroker } from "./tdRequestBroker";

describe("TdRequestBroker prepared files", () => {
  it("uses the restricted recovery command and waits for its TDLib acknowledgement", async () => {
    let broker!: TdRequestBroker;
    broker = new TdRequestBroker(async (command, args) => {
      expect(command).toBe("telegram_recover_file");
      expect(args?.fileId).toBe(44);
      broker.settle({ "@type": "ok", "@extra": args?.extra });
    });
    await expect(broker.recoverFile(44)).resolves.toEqual(expect.objectContaining({ "@type": "ok" }));
  });
  afterEach(() => vi.useRealTimers());

  it("supports a bounded timeout for TDLib requests", async () => {
    vi.useFakeTimers();
    const broker = new TdRequestBroker(() => new Promise(() => undefined));
    const pending = broker.request({ "@type": "getFile", file_id: 1 }, 2_000);
    const rejection = expect(pending).rejects.toThrow("getFile 请求超时");

    await vi.advanceTimersByTimeAsync(2_000);

    await rejection;
  });

  it("waits for a selected profile photo to be accepted by TDLib", async () => {
    let broker!: TdRequestBroker;
    broker = new TdRequestBroker(async (command, args) => {
      expect(command).toBe("telegram_pick_profile_photo");
      const input = args as { extra: string };
      expect(broker.settle({ "@type": "ok", "@extra": input.extra })).toBe(true);
      return true;
    });

    await expect(broker.requestPreparedProfilePhoto()).resolves.toBe(true);
  });

  it("clears a cancelled profile photo request", async () => {
    let extra = "";
    const broker = new TdRequestBroker(async (_command, args) => {
      extra = (args as { extra: string }).extra;
      return false;
    });

    await expect(broker.requestPreparedProfilePhoto()).resolves.toBe(false);
    expect(broker.settle({ "@type": "ok", "@extra": extra })).toBe(false);
  });

  it("routes a selected chat photo through the native picker", async () => {
    let broker!: TdRequestBroker;
    broker = new TdRequestBroker(async (command, args) => {
      expect(command).toBe("telegram_pick_chat_photo");
      const input = args as { chatId: number; extra: string };
      expect(input.chatId).toBe(72);
      expect(broker.settle({ "@type": "ok", "@extra": input.extra })).toBe(true);
      return true;
    });

    await expect(broker.requestPreparedChatPhoto("72")).resolves.toBe(true);
  });

  it("rejects a pending chat photo on shutdown before the native picker closes", async () => {
    vi.useFakeTimers();
    let close!: () => void;
    let extra: unknown;
    const broker = new TdRequestBroker((_command, args) => {
      extra = args?.extra;
      return new Promise(resolve => { close = () => resolve(false); });
    });
    const pending = broker.requestPreparedChatPhoto("72");
    broker.rejectAll(new Error("session closed"));
    await expect(pending).rejects.toThrow("session closed");
    close();
    expect(broker.settle({ "@type": "ok", "@extra": extra })).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("distinguishes cancellation from a selected chat photo awaiting TDLib", async () => {
    vi.useFakeTimers();
    let extra: unknown;
    const broker = new TdRequestBroker(async (_command, args) => {
      extra = args?.extra;
      return args?.chatId === 72;
    });
    await expect(broker.requestPreparedChatPhoto("71")).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    const selected = broker.requestPreparedChatPhoto("72");
    await vi.advanceTimersByTimeAsync(1);
    expect(broker.settle({ "@type": "error", "@extra": extra, message: "denied" })).toBe(true);
    await expect(selected).rejects.toThrow("denied");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("settles a response that arrives before the native picker command returns", async () => {
    let broker!: TdRequestBroker;
    const reportError = vi.fn();
    broker = new TdRequestBroker(async (_command, args) => {
      const input = args as { extra: string };
      expect(broker.settle({
        "@type": "message",
        "@extra": input.extra,
      })).toBe(true);
      return true;
    });

    await expect(broker.requestPreparedFile("7", reportError)).resolves.toBe(true);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("reports an early TDLib error without turning selection into a timeout", async () => {
    let broker!: TdRequestBroker;
    const reportError = vi.fn();
    broker = new TdRequestBroker(async (_command, args) => {
      const input = args as { extra: string };
      broker.settle({
        "@type": "error",
        "@extra": input.extra,
        code: 400,
        message: "UPLOAD_FAILED",
      });
      return true;
    });

    await expect(broker.requestPreparedFile("7", reportError)).resolves.toBe(true);
    expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ message: "UPLOAD_FAILED (400)", code: 400 }));
  });

  it("clears the prepared correlation when selection is cancelled", async () => {
    const reportError = vi.fn();
    let extra = "";
    const broker = new TdRequestBroker(async (_command, args) => {
      const input = args as { extra: string };
      extra = input.extra;
      return false;
    });

    await expect(broker.requestPreparedFile("7", reportError)).resolves.toBe(false);
    expect(broker.settle({ "@type": "message", "@extra": extra })).toBe(false);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("sends pasted file payloads through the native-only upload command", async () => {
    let broker!: TdRequestBroker;
    const reportError = vi.fn();
    broker = new TdRequestBroker(async (command, args) => {
      expect(command).toBe("telegram_send_pasted_files");
      const input = args as { chatId: number; extra: string; files: unknown[]; caption?: { text: string; entities: unknown[] }; replyToMessageId?: number; replyQuote?: unknown };
      expect(input.chatId).toBe(7);
      expect(input.files).toEqual([{
        name: "paste.png",
        mimeType: "image/png",
        dataBase64: "AQID",
        kind: "photo",
      }]);
      expect(input.caption).toEqual({
        text: "图片说明",
        entities: [{ offset: 0, length: 4, userId: 11 }],
      });
      broker.settle({ "@type": "messages", "@extra": input.extra });
      return true;
    });

    await expect(broker.requestPreparedPastedFiles("7", [{
      name: "paste.png",
      mimeType: "image/png",
      dataBase64: "AQID",
      kind: "photo",
    }], "图片说明", reportError, undefined, [{
      offset: 0,
      length: 4,
      kind: "mentionName",
      userId: "11",
    }])).resolves.toBe(true);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("includes the reply target when sending pasted files", async () => {
    let broker!: TdRequestBroker;
    broker = new TdRequestBroker(async (_command, args) => {
      const input = args as {
        extra: string;
        replyToMessageId?: number;
        replyQuote?: { text: string; position: number };
      };
      expect(input.replyToMessageId).toBe(12);
      expect(input.replyQuote).toEqual({ text: "引用", position: 2 });
      broker.settle({ "@type": "ok", "@extra": input.extra });
      return true;
    });

    await expect(broker.requestPreparedPastedFiles(
      "7",
      [{ name: "reply.txt", mimeType: "text/plain", dataBase64: "AQ==", kind: "document" }],
      undefined,
      vi.fn(),
      undefined,
      undefined,
      "12",
      { text: "引用", position: 2 },
    )).resolves.toBe(true);
  });
});
