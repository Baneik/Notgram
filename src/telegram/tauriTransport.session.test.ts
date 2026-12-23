import { listen as listenEvent } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { expect, it, onTestFinished, vi } from "vitest";
import { TauriTelegramTransport } from "./tauriTransport";
import type { TdObject } from "./tdlibMapper";
import { TdRequestBroker } from "./tdRequestBroker";
import { TdSessionSupersededError } from "./tdSession";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const bridgeError = "telegram://bridge-error";
const proxyChanged = "telegram://proxy-settings-changed";

function setup() {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { crypto: globalThis.crypto }));
  vi.stubGlobal("document", new EventTarget());
  const step = vi.fn(async (_name: string) => {});
  const releases: Array<() => void> = [];
  const listen = vi.mocked(listenEvent).mockImplementation(async name => {
    await step(name);
    const release = vi.fn();
    releases.push(release);
    return release;
  });
  const closed: number[] = [];
  let streamId = 0;
  const broker = new TdRequestBroker();
  const transport = new TauriTelegramTransport(undefined, broker);
  const pending: unknown[] = [];
  mockIPC(async (command, args) => {
    if (command === "telegram_close_update_stream") {
      closed.push((args as { streamId: number }).streamId);
      return;
    }
    if (command === "telegram_send") {
      const request = (args as { request: TdObject }).request;
      if (request["@type"] === "getActiveSessions") {
        pending.push(request["@extra"]);
        return;
      }
      await step(String(request["@type"]));
      broker.settle({ "@type": "authorizationStateWaitPhoneNumber", "@extra": request["@extra"] });
      return;
    }
    await step(command);
    switch (command) {
      case "telegram_runtime_status": return { linked: true, credentialsConfigured: true };
      case "telegram_open_update_stream": return ++streamId;
      case "telegram_take_updates": return { streamId, sequence: 0, updates: [] };
      case "telegram_connection_state": return { state: "connectionStateConnecting" };
      case "telegram_start":
      case "telegram_shutdown":
      case "telegram_recover_connection": return;
      default: throw new Error(`Unexpected command: ${command}`);
    }
  });
  onTestFinished(async () => {
    try { await transport.disconnect(); }
    finally {
      listen.mockReset();
      clearMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
  return { transport, broker, pending, step, listen, releases, closed };
}

it.each([proxyChanged, "telegram_start", "telegram_connection_state", "getAuthorizationState"])(
  "releases acquired subscriptions and timers when startup fails at %s", async failure => {
    const { transport, step, releases, closed } = setup();
    step.mockImplementation(async name => {
      if (name === failure) throw new Error("startup failed");
    });
    await expect(transport.connect(vi.fn())).rejects.toThrow("startup failed");
    expect(closed).toEqual([1]);
    expect(releases).toHaveLength(failure === proxyChanged ? 2 : 3);
    for (const release of releases) expect(release).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    window.dispatchEvent(new Event("online"));
    expect(step).not.toHaveBeenCalledWith("telegram_recover_connection");
    expect(step).not.toHaveBeenCalledWith("telegram_shutdown");
  },
);

it.each(["telegram_runtime_status", "telegram_open_update_stream", bridgeError, proxyChanged, "telegram_start", "telegram_connection_state"])(
  "prevents an obsolete startup from advancing after a late %s", async delay => {
    const { transport, step, releases } = setup();
    let resume!: () => void;
    step.mockImplementation(async name => {
      if (name === delay && !resume) await new Promise<void>(resolve => { resume = resolve; });
    });
    const old = transport.connect(vi.fn());
    await vi.waitFor(() => expect(resume).toBeDefined());
    await transport.disconnect();
    const listener = vi.fn();
    await transport.connect(listener);
    listener.mockClear();
    step.mockClear();
    resume();
    await expect(old).rejects.toBeInstanceOf(TdSessionSupersededError);
    expect(listener).not.toHaveBeenCalled();
    expect(step).not.toHaveBeenCalled();
    await transport.disconnect();
    for (const release of releases) expect(release).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("keeps session requests on sync reset but cancels them on replacement and ignores queued old events", async () => {
  const { transport, broker, pending, listen, releases, closed } = setup();
  await transport.connect(vi.fn());
  const callbacks = new Map(listen.mock.calls.map(([name, handler]) => [name, handler]));
  const first = transport.getActiveSessions();
  transport.resetSyncState();
  expect(closed).toEqual([]);
  for (const release of releases) expect(release).not.toHaveBeenCalled();
  expect(broker.settle({ "@extra": pending[0], sessions: [] })).toBe(true);
  await expect(first).resolves.toEqual([]);
  const old = transport.getActiveSessions().catch(error => error);
  const listener = vi.fn();
  await transport.connect(listener);
  expect(closed).toEqual([1]);
  for (const release of releases.slice(0, 3)) expect(release).toHaveBeenCalledTimes(1);
  expect(broker.settle({ "@extra": pending[1], sessions: [] })).toBe(false);
  expect(await old).toBeInstanceOf(TdSessionSupersededError);
  listener.mockClear();
  const current = transport.getActiveSessions();
  callbacks.get(bridgeError)!({ event: bridgeError, id: 1, payload: { message: "stale" } });
  callbacks.get(proxyChanged)!({ event: proxyChanged, id: 2, payload: undefined });
  broker.settle({ "@extra": pending[2], sessions: [] });
  await expect(current).resolves.toEqual([]);
  expect(listener).not.toHaveBeenCalled();
  await transport.disconnect();
  expect(closed).toEqual([1, 2]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["private", "basicGroup", "channel"] as const)(
  "stops %s creation if the session changes between receiving and applying the reply", async kind => {
    const { transport, broker } = setup();
    await transport.connect(vi.fn());
    const request = vi.spyOn(broker, "request").mockResolvedValueOnce(kind === "basicGroup"
      ? { "@type": "createdBasicGroupChat", chat_id: 72 }
      : {
          "@type": "chat", id: 72, title: "Old",
          type: kind === "private" ? { "@type": "chatTypePrivate", user_id: 72 }
            : { "@type": "chatTypeSupergroup", supergroup_id: 91, is_channel: true },
        });
    const old = kind === "private" ? transport.createPrivateChat("72")
      : transport.createChat({ kind, title: "Old", memberUserIds: ["11"] });
    // Allow the broker reply to pass the per-request check before replacing the session.
    await Promise.resolve();
    const current = vi.fn();
    const [result] = await Promise.all([old.catch(error => error), transport.connect(current)]);
    expect(result).toBeInstanceOf(TdSessionSupersededError);
    expect(request.mock.calls.slice(1).map(([value]) => value["@type"])).toEqual(["getAuthorizationState"]);
    expect(current).not.toHaveBeenCalledWith(expect.objectContaining({ type: "chat.upsert" }));
  },
);

const blockedUser = { "@type": "messageSenderUser", user_id: 42 };
const blockedChat = { "@type": "messageSenderChat", chat_id: -72 };
const blockList = { "@type": "messageSenders", senders: [blockedUser, blockedChat] };
const userReply = { "@type": "user", id: 42, first_name: "Current" };
const channelReply = {
  "@type": "chat", id: -72, title: "Channel", positions: [],
  type: { "@type": "chatTypeSupergroup", supergroup_id: 91, is_channel: true },
};

const pinnedMessage = (id: number) => ({
  "@type": "message", id, chat_id: 7, date: 1_700_000_000 + id, is_pinned: true,
  sender_id: { "@type": "messageSenderUser", user_id: 11 },
  content: { "@type": "messageText", text: { "@type": "formattedText", text: "Pinned", entities: [] } },
});

const pollMessage: TdObject = {
  "@type": "message", id: 12, chat_id: 7, date: 1_700_000_000,
  sender_id: { "@type": "messageSenderUser", user_id: 11 },
  content: {
    "@type": "messagePoll",
    poll: {
      id: 91, question: { text: "Choose", entities: [] },
      options: [{
        id: "a", text: { text: "A", entities: [] },
        voter_count: 1, vote_percentage: 100, is_chosen: true,
      }],
      total_voter_count: 1, type: { "@type": "pollTypeRegular" }, allows_revoting: true,
    },
  },
};
const interactionTarget = { chatId: "7", messageId: "12" };
const emojiType = { kind: "emoji", emoji: "👍" } as const;

it("keeps text edits and deletions on the same connection across sync resets", async () => {
  const { transport, broker } = setup();
  const listener = vi.fn();
  await transport.connect(listener);
  const request = vi.spyOn(broker, "request").mockResolvedValueOnce(pinnedMessage(12))
    .mockResolvedValueOnce({ "@type": "ok" });
  const edit = transport.editMessage({ ...interactionTarget, text: "edited" });
  transport.resetSyncState();
  await edit;
  expect(listener).toHaveBeenCalledWith(expect.objectContaining({
    type: "message.upsert", message: expect.objectContaining({ id: "12", chatId: "7" }),
  }));
  const deletion = transport.deleteMessage({ ...interactionTarget, revoke: true });
  transport.resetSyncState();
  await deletion;
  expect(request.mock.calls.map(([value]) => value)).toEqual([
    {
      "@type": "editMessageText", chat_id: 7, message_id: 12, reply_markup: null,
      input_message_content: {
        "@type": "inputMessageText",
        text: { "@type": "formattedText", text: "edited", entities: [] },
        link_preview_options: null, clear_draft: false,
      },
    },
    { "@type": "deleteMessages", chat_id: 7, message_ids: [12], revoke: true },
  ]);
});

it("edits and clears captions without losing placement or formatting", async () => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  const request = vi.spyOn(broker, "request").mockResolvedValue({ "@type": "ok" });
  for (const text of ["caption", ""]) {
    const entities = text ? [{ kind: "bold" as const, offset: 0, length: text.length }] : [];
    await transport.editMessage({
      chatId: "7", messageId: "13", text, entities, contentType: "caption", showCaptionAboveMedia: true,
    });
    expect(request.mock.calls.at(-1)![0]).toEqual({
      "@type": "editMessageCaption", chat_id: 7, message_id: 13, reply_markup: null,
      caption: { "@type": "formattedText", text, entities: text
        ? [{ offset: 0, length: 7, type: { "@type": "textEntityTypeBold" } }] : [] },
      show_caption_above_media: true,
    });
  }
  expect(request).toHaveBeenCalledTimes(2);
});

it("never sends edit Markdown to a replacement connection after preparing mentions", async () => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  const request = vi.spyOn(broker, "request");
  const old = transport.editMessage({ ...interactionTarget, text: "**draft**" });
  await Promise.resolve();
  const [result] = await Promise.all([old.catch(error => error), transport.connect(vi.fn())]);
  expect(request.mock.calls.map(([value]) => value["@type"])).toEqual(["getAuthorizationState"]);
  expect(result).toBeInstanceOf(TdSessionSupersededError);
});

it.each(["parseMarkdown", "editMessageText"])("retires an edit during %s even if the connection survives", async stage => {
  const { transport, broker } = setup();
  const listener = vi.fn();
  await transport.connect(listener);
  const workspace = new AbortController();
  const request = vi.spyOn(broker, "request").mockImplementationOnce(async () => {
    workspace.abort();
    return pinnedMessage(12);
  });
  const text = stage === "parseMarkdown" ? "**draft**" : "draft";
  await expect(transport.editMessage({ ...interactionTarget, text }, workspace.signal)).rejects.toBeDefined();
  expect(request.mock.calls.map(([value]) => value["@type"])).toEqual([stage]);
  expect(listener).not.toHaveBeenCalledWith(expect.objectContaining({ type: "message.upsert" }));
});

it.each([{ chat_id: 8 }, { id: 13 }])("rejects an edit reply for another target %o", async other => {
  const { transport, broker } = setup();
  const listener = vi.fn();
  await transport.connect(listener);
  vi.spyOn(broker, "request").mockResolvedValueOnce({ ...pinnedMessage(12), ...other });
  await expect(transport.editMessage({ ...interactionTarget, text: "draft" })).rejects.toThrow();
  expect(listener).not.toHaveBeenCalledWith(expect.objectContaining({ type: "message.upsert" }));
});

it.each(["edit", "delete", "failed delete"])("discards a late %s after the broker settles", async action => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  let reply!: () => void;
  const request = vi.spyOn(broker, "request").mockImplementationOnce(() => new Promise((resolve, reject) => {
    reply = () => action === "failed delete" ? reject(new Error("old failure"))
      : resolve(action === "edit" ? pinnedMessage(12) : { "@type": "ok" });
  }));
  const old = action === "edit" ? transport.editMessage({ ...interactionTarget, text: "draft" })
    : transport.deleteMessage({ ...interactionTarget, revoke: false });
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  reply();
  await Promise.resolve();
  const current = vi.fn();
  const [result] = await Promise.all([old.catch(error => error), transport.connect(current)]);
  expect(current).not.toHaveBeenCalledWith(expect.objectContaining({ type: "message.upsert" }));
  request.mockResolvedValueOnce(pinnedMessage(12));
  expect(await transport.getRawMessage("7", "12")).toBeDefined();
  expect(result).toBeInstanceOf(TdSessionSupersededError);
});

it("does not seed the replacement session's raw cache after a broker reply", async () => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  const request = vi.spyOn(broker, "request").mockResolvedValueOnce(pinnedMessage(12));
  const old = transport.getRawMessage("7", "12");
  await Promise.resolve();
  const [result] = await Promise.all([old.catch(error => error), transport.connect(vi.fn())]);
  request.mockClear().mockResolvedValueOnce(pollMessage);
  expect(JSON.parse((await transport.getRawMessage("7", "12"))!)).toMatchObject(pollMessage);
  expect(request).toHaveBeenCalledTimes(1);
  expect(result).toBeInstanceOf(TdSessionSupersededError);
});

it("only caches a current, matching raw lookup and never publishes it to history", async () => {
  const { transport, broker } = setup();
  const listener = vi.fn();
  await transport.connect(listener);
  listener.mockClear();
  const request = vi.spyOn(broker, "request")
    .mockResolvedValueOnce(pinnedMessage(12))
    .mockResolvedValueOnce({ ...pollMessage, chat_id: 8 })
    .mockResolvedValueOnce(pinnedMessage(13))
    .mockResolvedValueOnce(pollMessage);
  const controller = new AbortController();
  const old = transport.getRawMessage("7", "12", controller.signal);
  controller.abort();
  await expect(old).resolves.toBeUndefined();
  await expect(transport.getRawMessage("7", "12")).resolves.toBeUndefined();
  await expect(transport.getRawMessage("7", "12")).resolves.toBeUndefined();
  const pending = transport.getRawMessage("7", "12");
  transport.resetSyncState();
  const raw = await pending;
  expect(JSON.parse(raw!)).toMatchObject(pollMessage);
  await expect(transport.getRawMessage("7", "12")).resolves.toBe(raw);
  expect(request.mock.calls.map(([value]) => value)).toEqual(
    Array(4).fill({ "@type": "getMessage", chat_id: 7, message_id: 12 }),
  );
  expect(listener).not.toHaveBeenCalled();
});

it.each(["commands", "inline", "start", "result"])(
  "retires bot %s after a broker reply but before its continuation", async action => {
    const { transport, broker } = setup();
    await transport.connect(vi.fn());
    const request = vi.spyOn(broker, "request")
      .mockResolvedValueOnce({ "@type": "chats", chat_ids: [72] });
    const pending = action === "commands" ? transport.getBotCommandSuggestions("7", "", "test_bot")
      : action === "inline" ? transport.getInlineQueryResults("7", "test_bot", "query")
      : action === "start" ? transport.sendBotStartMessage("7", "42", "payload")
      : transport.sendInlineQueryResultMessage("7", "42", "19", "result");
    await Promise.resolve();
    await transport.disconnect();
    await expect(pending).rejects.toBeInstanceOf(TdSessionSupersededError);
    expect(request).toHaveBeenCalledOnce();
  },
);

it.each(["getSupergroupFullInfo", "searchChatMembers"])(
  "does not continue optional bot discovery on another connection after %s fails", async stage => {
    const { transport, broker } = setup();
    await transport.connect(vi.fn());
    const request = vi.spyOn(broker, "request").mockImplementation(async value => {
      if (value["@type"] === stage) {
        await transport.disconnect();
        throw new Error("disconnected");
      }
      if (value["@type"] === "getChat") return { type: { "@type": "chatTypeSupergroup", supergroup_id: 91 } };
      if (value["@type"] === "getSupergroupFullInfo") return {
        bot_commands: [{ bot_user_id: 42, commands: [{ command: "help" }] }, { bot_user_id: 43, commands: [] }],
      };
      return {};
    });
    await expect(transport.getBotCommandSuggestions("7")).rejects.toBeInstanceOf(TdSessionSupersededError);
    expect(request.mock.calls.at(-1)?.[0]["@type"]).toBe(stage);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("ends the optional bot discovery timer as soon as the workspace closes", async () => {
  const { transport, broker } = setup();
  const scope = new AbortController();
  const request = vi.spyOn(broker, "request")
    .mockResolvedValueOnce({ type: { "@type": "chatTypeBasicGroup", basic_group_id: 9 } })
    .mockResolvedValueOnce({ bot_commands: [] })
    .mockImplementationOnce(() => new Promise(() => {}));
  const pending = transport.getBotCommandSuggestions("7", "", undefined, scope.signal);
  const cancelled = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await vi.advanceTimersByTimeAsync(0);
  expect(request.mock.calls.at(-1)?.[0]["@type"]).toBe("searchChatMembers");
  scope.abort();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
  await cancelled;
});

it("stops a retired inline query before submitting its text to the bot", async () => {
  const { transport, broker } = setup();
  const scope = new AbortController();
  const request = vi.spyOn(broker, "request")
    .mockResolvedValueOnce({ chat_ids: [72] })
    .mockResolvedValueOnce({ type: { "@type": "chatTypePrivate", user_id: 42 } })
    .mockImplementationOnce(async () => {
      scope.abort();
      return { id: 42, type: { "@type": "userTypeBot" }, usernames: { active_usernames: ["test_bot"] } };
    });
  await expect(transport.getInlineQueryResults("7", "test_bot", "old", "", scope.signal))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(request.mock.calls.map(([value]) => value["@type"])).toEqual(["searchPublicChats", "getChat", "getUser"]);
});

it("rejects a bot answer when the session changes after the broker reply", async () => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  vi.spyOn(broker, "request").mockResolvedValueOnce({ "@type": "callbackQueryAnswer", text: "Old" });
  const old = transport.getCallbackQueryAnswer("7", "12", "cGFnZT0y");
  await Promise.resolve();
  const [result] = await Promise.all([old.catch(error => error), transport.connect(vi.fn())]);
  expect(result).toBeInstanceOf(TdSessionSupersededError);
});

it("keeps bot callback payloads and answers across a sync reset without replay", async () => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  const request = vi.spyOn(broker, "request")
    .mockResolvedValueOnce({ "@type": "callbackQueryAnswer", text: "Page", show_alert: false, url: "" })
    .mockResolvedValueOnce({ "@type": "callbackQueryAnswer", text: "", show_alert: true, url: "https://example.org" });
  const pending = transport.getCallbackQueryAnswer("7", "12", "cGFnZT0y");
  transport.resetSyncState();
  await expect(pending).resolves.toEqual({ text: "Page", showAlert: false, url: undefined });
  expect(request.mock.calls.map(([value]) => value)).toEqual([{
    "@type": "getCallbackQueryAnswer", chat_id: 7, message_id: 12,
    payload: { "@type": "callbackQueryPayloadData", data: "cGFnZT0y" },
  }]);
  await expect(transport.getCallbackQueryAnswer("7", "12", "YQ==")).resolves.toEqual({
    text: undefined, showAlert: true, url: "https://example.org",
  });
});

it.each(["add", "remove", "senders", "vote"])(
  "rejects a late %s result when a new session starts after the broker reply", async action => {
    const { transport, broker } = setup();
    await transport.connect(vi.fn());
    const request = vi.spyOn(broker, "request").mockResolvedValueOnce({ "@type": "ok" });
    const old = action === "vote"
      ? transport.setPollAnswer({ ...interactionTarget, optionPositions: [1] })
      : action === "senders"
        ? transport.getMessageReactionSenders({ ...interactionTarget, type: emojiType })
        : transport.setMessageReaction({ ...interactionTarget, emoji: emojiType.emoji, chosen: action === "add" });
    await Promise.resolve();
    const [result] = await Promise.all([old.catch(error => error), transport.connect(vi.fn())]);
    expect(request.mock.calls.slice(1).map(([value]) => value["@type"])).toEqual(["getAuthorizationState"]);
    expect(result).toBeInstanceOf(TdSessionSupersededError);
  },
);

it("never publishes a poll refreshed by the previous session", async () => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  let reply!: (value: TdObject) => void;
  vi.spyOn(broker, "request").mockResolvedValueOnce({ "@type": "ok" })
    .mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  const vote = transport.setPollAnswer({ ...interactionTarget, optionPositions: [] });
  await vi.waitFor(() => expect(reply).toBeDefined());
  reply(pollMessage);
  await Promise.resolve();
  const current = vi.fn();
  const [result] = await Promise.all([vote.catch(error => error), transport.connect(current)]);
  expect(current).not.toHaveBeenCalledWith(expect.objectContaining({ type: "message.upsert" }));
  expect(result).toBeInstanceOf(TdSessionSupersededError);
});

it("submits sorted poll positions and refreshes only the original message across sync resets", async () => {
  const { transport, broker } = setup();
  const listener = vi.fn();
  await transport.connect(listener);
  const request = vi.spyOn(broker, "request").mockResolvedValueOnce({ "@type": "ok" })
    .mockResolvedValueOnce(pollMessage);
  const vote = transport.setPollAnswer({ ...interactionTarget, optionPositions: [1, 0, 1] });
  transport.resetSyncState();
  await vote;
  expect(request.mock.calls.map(([value]) => value)).toEqual([
    { "@type": "setPollAnswer", chat_id: 7, message_id: 12, option_ids: [0, 1] },
    { "@type": "getMessage", chat_id: 7, message_id: 12 },
  ]);
  expect(listener).toHaveBeenCalledWith(expect.objectContaining({
    type: "message.upsert", message: expect.objectContaining({
      id: "12", chatId: "7", content: expect.objectContaining({ kind: "poll", pollId: "91" }),
    }),
  }));
  listener.mockClear();
  request.mockResolvedValueOnce({ "@type": "ok" }).mockResolvedValueOnce({ ...pollMessage, chat_id: 9 });
  await transport.setPollAnswer({ ...interactionTarget, optionPositions: [] });
  expect(request.mock.calls[2][0]).toMatchObject({ "@type": "setPollAnswer", option_ids: [] });
  expect(listener).not.toHaveBeenCalledWith(expect.objectContaining({ type: "message.upsert" }));
});

it("adds and removes emoji reactions exactly once through a sync reset", async () => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  const request = vi.spyOn(broker, "request").mockResolvedValue({ "@type": "ok" });
  const input = { ...interactionTarget, emoji: emojiType.emoji };
  const add = transport.setMessageReaction({ ...input, chosen: true });
  transport.resetSyncState();
  await add;
  await transport.setMessageReaction({ ...input, chosen: false });
  const target = { chat_id: 7, message_id: 12, reaction_type: { "@type": "reactionTypeEmoji", emoji: "👍" } };
  expect(request.mock.calls.map(([value]) => value)).toEqual([
    { "@type": "addMessageReaction", ...target, is_big: false, update_recent_reactions: true },
    { "@type": "removeMessageReaction", ...target },
  ]);
});

it("loads paged reaction senders across a sync reset and keeps paid senders private", async () => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  const request = vi.spyOn(broker, "request").mockResolvedValueOnce({
    "@type": "addedReactions", total_count: 1, next_offset: "more",
    reactions: [{
      type: { "@type": "reactionTypeEmoji", emoji: "👍" },
      sender_id: { "@type": "messageSenderUser", user_id: 11 },
      is_outgoing: false, date: 1_700_000_000,
    }],
  });
  const page = transport.getMessageReactionSenders({ ...interactionTarget, type: emojiType, offset: "", limit: 50 });
  transport.resetSyncState();
  await expect(page).resolves.toMatchObject({
    totalCount: 1, nextOffset: "more", senders: [{ senderId: "11", type: emojiType }],
  });
  await expect(transport.getMessageReactionSenders({ ...interactionTarget, type: { kind: "paid" } })).rejects.toThrow();
  expect(request.mock.calls.map(([value]) => value)).toEqual([{
    "@type": "getMessageAddedReactions", chat_id: 7, message_id: 12,
    reaction_type: { "@type": "reactionTypeEmoji", emoji: "👍" }, offset: "", limit: 50,
  }]);
});

it.each(["next page", "empty page", "failed search", "pin", "unpin", "properties"])(
  "retires a pinned message %s after the broker reply and before its use", async action => {
    const { transport, broker } = setup();
    await transport.connect(vi.fn());
    const request = vi.spyOn(broker, "request");
    if (action === "failed search") request.mockRejectedValueOnce(new Error("search unavailable"));
    else request.mockResolvedValueOnce(action === "next page"
      ? { messages: [pinnedMessage(12)], next_from_message_id: 10 }
      : { "@type": "ok" });
    const pending = action === "pin"
      ? transport.pinMessage({ chatId: "7", messageId: "12", onlyForSelf: false, disableNotification: true })
      : action === "unpin" ? transport.unpinMessage("7", "12")
      : action === "properties" ? transport.getMessageProperties("7", "12")
      : transport.getPinnedMessages("7");
    await Promise.resolve();
    const [result] = await Promise.all([pending.catch(error => error), transport.connect(vi.fn())]);
    expect(request.mock.calls.slice(1).map(([value]) => value["@type"])).toEqual(["getAuthorizationState"]);
    expect(result).toBeInstanceOf(TdSessionSupersededError);
  },
);

it("discards a late pinned message fallback without publishing detached history", async () => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  let reply!: (raw: TdObject) => void;
  const request = vi.spyOn(broker, "request").mockRejectedValueOnce(new Error("search unavailable"))
    .mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  const old = transport.getPinnedMessages("7");
  await vi.waitFor(() => expect(reply).toBeDefined());
  expect(request.mock.calls[1][0]["@type"]).toBe("getChatPinnedMessage");
  reply(pinnedMessage(12));
  await Promise.resolve();
  const current = vi.fn();
  await Promise.all([expect(old).rejects.toBeInstanceOf(TdSessionSupersededError), transport.connect(current)]);
  expect(current).not.toHaveBeenCalledWith(expect.objectContaining({ type: "message.upsert" }));
});

it("does not cache the old group's pin permission after reconnecting", async () => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  const request = vi.spyOn(broker, "request");
  const loadChatWithoutGroup = async () => {
    request.mockResolvedValueOnce(channelReply).mockRejectedValueOnce(new Error("group unavailable"));
    await expect(transport.refreshChatMembership("-72")).rejects.toThrow("group unavailable");
  };
  await loadChatWithoutGroup();
  let reply!: (raw: TdObject) => void;
  request.mockResolvedValueOnce({ can_be_pinned: true })
    .mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  const old = transport.getMessageProperties("-72", "12");
  await vi.waitFor(() => expect(reply).toBeDefined());
  reply({ "@type": "supergroup", id: 91, status: { "@type": "chatMemberStatusLeft" } });
  await Promise.resolve();
  const [result] = await Promise.all([old.catch(error => error), transport.connect(vi.fn())]);
  await loadChatWithoutGroup();
  request.mockClear().mockResolvedValueOnce({ can_be_pinned: true })
    .mockResolvedValueOnce({ "@type": "supergroup", id: 91, status: { "@type": "chatMemberStatusCreator" } });
  await expect(transport.getMessageProperties("-72", "12")).resolves.toMatchObject({ canPin: true });
  expect(request.mock.calls.map(([value]) => value["@type"])).toEqual(["getMessageProperties", "getSupergroup"]);
  expect(result).toBeInstanceOf(TdSessionSupersededError);
});

it("uses the current session's latest pin only when a pinned search is unavailable", async () => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  const request = vi.spyOn(broker, "request").mockRejectedValueOnce(new Error("search unavailable"))
    .mockResolvedValueOnce(pinnedMessage(12));
  await expect(transport.getPinnedMessages("7")).resolves.toMatchObject([{ id: "12", isPinned: true }]);
  expect(request.mock.calls.map(([value]) => value["@type"])).toEqual(["searchChatMessages", "getChatPinnedMessage"]);
  request.mockClear().mockRejectedValueOnce(new TdSessionSupersededError());
  await expect(transport.getPinnedMessages("7")).rejects.toBeInstanceOf(TdSessionSupersededError);
  expect(request).toHaveBeenCalledTimes(1);
});

it("continues pinned pagination through a sync reset without publishing detached messages", async () => {
  const { transport, broker } = setup();
  const listener = vi.fn();
  await transport.connect(listener);
  listener.mockClear();
  const request = vi.spyOn(broker, "request")
    .mockResolvedValueOnce({ messages: [pinnedMessage(12)], next_from_message_id: 10 })
    .mockResolvedValueOnce({ messages: [pinnedMessage(10)], next_from_message_id: 0 });
  const list = transport.getPinnedMessages("7");
  transport.resetSyncState();
  await expect(list).resolves.toMatchObject([{ id: "12", isPinned: true }, { id: "10", isPinned: true }]);
  expect(request.mock.calls.map(([value]) => value)).toMatchObject([0, 10].map(cursor => ({
    "@type": "searchChatMessages", chat_id: 7, from_message_id: cursor,
    filter: { "@type": "searchMessagesFilterPinned" },
  })));
  expect(listener).not.toHaveBeenCalled();
});

const readSteps = ["getChat", "viewMessages", "toggleChatIsMarkedAsUnread"];
it.each(readSteps)("stops a chat read when the session changes after %s", async step => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  let release!: () => void;
  let signal!: () => void;
  const reached = new Promise<void>(resolve => { signal = resolve; });
  const request = vi.spyOn(broker, "request").mockImplementation(value => {
    const result = value["@type"] === "getChat" ? {
      "@type": "chat", id: 7, title: "Chat", positions: [], type: { "@type": "chatTypePrivate", user_id: 7 },
      unread_count: 1, last_message: { id: 9 }, is_marked_as_unread: true,
    } : { "@type": "ok" };
    if (value["@type"] !== step) return Promise.resolve(result);
    signal();
    return new Promise(resolve => { release = () => resolve(result); });
  });
  const reading = transport.markChatRead("7");
  await reached;
  release();
  // Let the broker response pass the individual request's session check.
  await Promise.resolve();
  const [result] = await Promise.all([reading.catch(error => error), transport.disconnect()]);
  expect(request.mock.calls.map(([value]) => value["@type"])).toEqual(readSteps.slice(0, readSteps.indexOf(step) + 1));
  expect(result).toBeInstanceOf(TdSessionSupersededError);
});

it.each(["read", "block", "unblock"])("retires a block list %s between the broker reply and its use", async action => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  const request = vi.spyOn(broker, "request").mockResolvedValueOnce(action === "read" ? blockList : { "@type": "ok" });
  const pending = action === "read" ? transport.getBlockedSenders()
    : transport.setMessageSenderBlocked("42", "user", action === "block");
  await Promise.resolve();
  const [result] = await Promise.all([pending.catch(error => error), transport.connect(vi.fn())]);
  expect(request.mock.calls.slice(1).map(([value]) => value["@type"])).toEqual(["getAuthorizationState"]);
  expect(result).toBeInstanceOf(TdSessionSupersededError);
});

it.each(["user", "chat"])("discards late blocked %s details before filling the next session's cache", async kind => {
  const sender = kind === "user" ? blockedUser : blockedChat;
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  let reply!: (raw: TdObject) => void;
  const request = vi.spyOn(broker, "request")
    .mockResolvedValueOnce({ ...blockList, senders: [sender] })
    .mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  const old = transport.getBlockedSenders();
  await vi.waitFor(() => expect(reply).toBeDefined());
  reply(kind === "user" ? { ...userReply, first_name: "Old" } : channelReply);
  // The request itself has checked its generation, but the consumer has not yet resumed.
  await Promise.resolve();
  const [result] = await Promise.all([old.catch(error => error), transport.connect(vi.fn())]);
  request.mockClear().mockResolvedValueOnce(blockList).mockResolvedValueOnce(userReply).mockResolvedValueOnce(channelReply);
  await expect(transport.getBlockedSenders()).resolves.toMatchObject([
    { id: "42", kind: "user", title: "Current" }, { id: "-72", kind: "chat", title: "Channel" },
  ]);
  expect(request.mock.calls.map(([value]) => value["@type"])).toEqual(["getBlockedMessageSenders", "getUser", "getChat"]);
  expect(result).toBeInstanceOf(TdSessionSupersededError);
});

it("keeps a block acknowledgement and its list details across sync resets without resubmitting", async () => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  const request = vi.spyOn(broker, "request").mockResolvedValueOnce({ "@type": "ok" })
    .mockResolvedValueOnce(blockList).mockResolvedValueOnce(userReply).mockResolvedValueOnce(channelReply);
  const block = transport.setMessageSenderBlocked("-72", "chat", true);
  transport.resetSyncState();
  await block;
  const list = transport.getBlockedSenders();
  transport.resetSyncState();
  await expect(list).resolves.toMatchObject([
    { id: "42", kind: "user", title: "Current" }, { id: "-72", kind: "chat", title: "Channel" },
  ]);
  expect(request.mock.calls.map(([value]) => value["@type"])).toEqual([
    "setMessageSenderBlockList", "getBlockedMessageSenders", "getUser", "getChat",
  ]);
});

it("continues channel creation across a sync reset without repeating the creation request", async () => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  const chat = {
    "@type": "chat", id: 72, title: "Channel", positions: [],
    type: { "@type": "chatTypeSupergroup", supergroup_id: 91, is_channel: true },
  };
  const request = vi.spyOn(broker, "request")
    .mockResolvedValueOnce(chat)
    .mockResolvedValueOnce({ "@type": "ok" })
    .mockResolvedValueOnce(chat)
    .mockResolvedValueOnce({ "@type": "supergroup", id: 91, is_channel: true });
  const created = transport.createChat({ kind: "channel", title: "Channel", memberUserIds: ["11"] });
  transport.resetSyncState();
  await expect(created).resolves.toMatchObject({ id: "72", kind: "channel" });
  expect(request.mock.calls.map(([value]) => value["@type"])).toEqual([
    "createNewSupergroupChat", "addChatMembers", "getChat", "getSupergroup",
  ]);
});

it("does not refresh a channel in the replacement session after the old photo picker closes", async () => {
  const { transport, broker } = setup();
  await transport.connect(vi.fn());
  const request = vi.spyOn(broker, "request").mockResolvedValueOnce({
    "@type": "chat", id: 72, type: { "@type": "chatTypeSupergroup", supergroup_id: 91, is_channel: true },
  });
  let cancel!: () => void;
  vi.spyOn(broker, "requestPreparedChatPhoto").mockImplementationOnce(() =>
    new Promise(resolve => { cancel = () => resolve(false); }));
  const old = transport.createChat({ kind: "channel", title: "Old", memberUserIds: [], selectPhoto: true });
  await vi.waitFor(() => expect(cancel).toBeDefined());
  await transport.connect(vi.fn());
  request.mockClear();
  cancel();
  await expect(old).rejects.toBeInstanceOf(TdSessionSupersededError);
  expect(request).not.toHaveBeenCalled();
});

it("leaves the active stream intact if a superseded stream fails to open", async () => {
  const { transport, step, closed } = setup();
  let fail!: (error: Error) => void;
  step.mockImplementation(async name => {
    if (name === "telegram_open_update_stream" && !fail) await new Promise<void>((_, reject) => { fail = reject; });
  });
  const old = transport.connect(vi.fn());
  await vi.waitFor(() => expect(fail).toBeDefined());
  await transport.connect(vi.fn(), { settingsOnly: true });
  fail(new Error("open failed"));
  await expect(old).rejects.toThrow("open failed");
  expect(closed).toEqual([]);
  window.dispatchEvent(new Event("online"));
  expect(step).not.toHaveBeenCalledWith("telegram_recover_connection");
  await transport.disconnect();
  expect(closed).toEqual([1]);
  expect(step).not.toHaveBeenCalledWith("telegram_shutdown");
});

it.each([false, true])("waits for pending shutdown before starting another session (failure: %s)", async fails => {
  const { transport, step, closed, releases } = setup();
  const listener = vi.fn();
  await transport.connect(listener);
  let finish!: () => void;
  step.mockImplementation(async name => {
    if (name !== "telegram_shutdown") return;
    await new Promise<void>(resolve => { finish = resolve; });
    if (fails) throw new Error("shutdown failed");
  });
  const stopping = transport.disconnect();
  const current = vi.fn();
  const connecting = transport.connect(current);
  expect(listener).toHaveBeenLastCalledWith({ type: "connection.changed", status: "offline" });
  expect(closed).toEqual([1]);
  for (const release of releases) expect(release).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  expect(step.mock.calls.filter(([name]) => name === "telegram_runtime_status")).toHaveLength(1);
  step.mockReset();
  finish();
  if (fails) {
    await expect(stopping).rejects.toThrow("shutdown failed");
    await expect(connecting).rejects.toThrow("shutdown failed");
    expect(step).not.toHaveBeenCalled();
    await transport.connect(current);
  } else {
    await stopping;
    await connecting;
  }
  expect(current).toHaveBeenLastCalledWith({ type: "authorization.changed", state: { kind: "waitPhoneNumber" } });
  await transport.disconnect();
  expect(closed).toEqual([1, 2]);
  expect(vi.getTimerCount()).toBe(0);
});
