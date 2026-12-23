import { describe, expect, it } from "vitest";
import { mapTdChat } from "../telegram/tdlibMapper";
import { ChatListOrder } from "./chatListOrder";

const folders = ["main", "work", "archive"].map(id => ({ id, title: id, iconName: "" }));
const chat = (id: string, order: string) => mapTdChat({
  id, title: id, positions: [{ list: { "@type": "chatListMain" }, order, is_pinned: true }],
})!;
const state = () => ({
  chats: new Map([["7", chat("7", "9223372036854775807")], ["8", chat("8", "9223372036854775806")]]),
  folders, chatManagementPending: new Set<string>(),
});

describe("chat list order", () => {
  it("requires current server positions and ignores a late settlement for the same list", () => {
    const order = new ChatListOrder();
    const original = state();
    const first = order.beginPins(original, "main", ["8", "7"]);
    if (typeof first === "boolean") throw new Error("expected a preview");
    expect(order.includes("7")).toBe(true);
    expect(order.beginPins(original, "main", ["8", "7"])).toBe(false);
    expect(order.reset({ ...original, chats: first.chats }).chats).toEqual(original.chats);
    const next = order.beginPins(original, "main", ["8", "7"]);
    if (typeof next === "boolean") throw new Error("expected another preview");
    const latest = new Map(next.chats);
    latest.set("8", order.observeChat(chat("8", "21")));
    latest.set("7", order.observeChat(chat("7", "20")));
    expect(order.finishPins(first.request, latest)).toBeUndefined();
    expect(order.includes("7")).toBe(true);
    const result = order.finishPins(next.request, latest);
    expect(result?.confirmed).toBe(true);
    expect(result?.chats.get("8")?.listOrderByFolder?.main).toBe("21");
    expect(order.includes("7")).toBe(false);
  });

  it("uses the latest folder membership even if a matching order was seen earlier", () => {
    const order = new ChatListOrder();
    const pending = order.beginFolders(folders, ["work", "main"]);
    if (typeof pending === "boolean") throw new Error("expected a preview");
    order.observeFolders(pending.folders);
    const latest = folders.filter(folder => folder.id !== "work");
    expect(order.observeFolders(latest)).toEqual(latest);
    expect(order.finishFolders(pending.request)).toEqual({ folders: latest, confirmed: false });
  });

  it("never lets an older folder confirmation consume the replacement request", () => {
    const order = new ChatListOrder();
    const old = order.beginFolders(folders, ["work", "main"]);
    order.reset(state());
    const current = order.beginFolders(folders, ["work", "main"]);
    if (typeof old === "boolean" || typeof current === "boolean") throw new Error("expected previews");
    order.observeFolders(current.folders);
    expect(order.finishFolders(old.request)).toBeUndefined();
    expect(order.finishFolders(current.request)?.confirmed).toBe(true);
  });
});
