import type { Chat, ChatFolder } from "../telegram/types";
import { filterAndSortChats, isChatPinnedInFolder } from "./telegramStore.selectors";

type Lists = { chats: Map<string, Chat>; folders: ChatFolder[] };
type PinOrder = {
  listId: string;
  ids: string[];
  server: Map<string, string | undefined>;
  preview: Map<string, string>;
};
type FolderOrder = { ids: string[]; server: ChatFolder[] };

const sameOrder = (a: string[], b: string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

const isPermutation = (current: string[], requested: string[]) => {
  const remaining = new Set(current);
  return requested.length === current.length && requested.every(id => remaining.delete(id));
};

const pinned = (chats: Map<string, Chat>, listId: string) =>
  filterAndSortChats(chats.values(), listId, "").filter(chat => isChatPinnedInFolder(chat, listId));

const folderIds = (folders: ChatFolder[]) => folders.filter(folder => folder.id !== "archive").map(folder => folder.id);

const withOrder = (chat: Chat, listId: string, order?: string): Chat => {
  const listOrderByFolder = { ...chat.listOrderByFolder };
  if (order === undefined) delete listOrderByFolder[listId];
  else listOrderByFolder[listId] = order;
  return { ...chat, listOrderByFolder };
};

function restorePins(chats: Map<string, Chat>, request: PinOrder) {
  for (const [id, order] of request.server) {
    const chat = chats.get(id);
    if (chat) chats.set(id, withOrder(chat, request.listId, order));
  }
}

// The visible order is a preview. Only incoming list updates can confirm it.
// Request identity also distinguishes an old completion after a failed switch.
export class ChatListOrder {
  private pins = new Map<string, PinOrder>();
  private folders?: FolderOrder;

  includes(chatId: string) {
    for (const request of this.pins.values()) if (request.server.has(chatId)) return true;
    return false;
  }

  beginPins(state: Pick<Lists, "chats"> & { chatManagementPending: Set<string> }, listId: string, requested: string[]) {
    if (this.pins.has(listId)) return false;
    const current = pinned(state.chats, listId);
    const ids = current.map(chat => chat.id);
    if (!isPermutation(ids, requested)) return false;
    if (sameOrder(ids, requested)) return true;
    if (ids.some(id => state.chatManagementPending.has(id))) return false;
    const request: PinOrder = {
      listId, ids: requested.slice(),
      server: new Map(current.map(chat => [chat.id, chat.listOrderByFolder?.[listId]])),
      preview: new Map(requested.map((id, index) => [id, String(requested.length - index)])),
    };
    const chats = new Map(state.chats);
    for (const chat of current) chats.set(chat.id, withOrder(chat, listId, request.preview.get(chat.id)));
    this.pins.set(listId, request);
    return { request, chats };
  }

  observeChat(chat: Chat) {
    for (const [listId, request] of this.pins) {
      if (!request.server.has(chat.id)) continue;
      request.server.set(chat.id, chat.listOrderByFolder?.[listId]);
      if (isChatPinnedInFolder(chat, listId) && chat.folderIds.includes(listId)) {
        chat = withOrder(chat, listId, request.preview.get(chat.id));
      }
    }
    return chat;
  }

  finishPins(request: PinOrder, current: Map<string, Chat>) {
    if (this.pins.get(request.listId) !== request) return;
    this.pins.delete(request.listId);
    const chats = new Map(current);
    restorePins(chats, request);
    const confirmed = sameOrder(request.ids, pinned(chats, request.listId).map(chat => chat.id));
    return { chats, confirmed };
  }

  beginFolders(current: ChatFolder[], requested: string[]) {
    const ids = folderIds(current);
    if (this.folders || !isPermutation(ids, requested)) return false;
    if (sameOrder(ids, requested)) return true;
    const request = { ids: requested.slice(), server: current };
    this.folders = request;
    return { request, folders: this.observeFolders(current) };
  }

  observeFolders(folders: ChatFolder[]) {
    const request = this.folders;
    if (!request) return folders;
    request.server = folders;
    // Keep new titles and icons, but never resurrect a concurrently removed folder.
    if (!isPermutation(folderIds(folders), request.ids)) return folders;
    const byId = new Map(folders.map(folder => [folder.id, folder]));
    return [...request.ids.map(id => byId.get(id)!), ...folders.filter(folder => folder.id === "archive")];
  }

  finishFolders(request: FolderOrder) {
    if (this.folders !== request) return;
    this.folders = undefined;
    return { folders: request.server, confirmed: sameOrder(request.ids, folderIds(request.server)) };
  }

  confirmed(state: Lists): Lists {
    const chats = this.pins.size ? new Map(state.chats) : state.chats;
    for (const request of this.pins.values()) restorePins(chats, request);
    return { chats, folders: this.folders?.server ?? state.folders };
  }

  reset(state: Lists) {
    const confirmed = this.confirmed(state);
    const patch = this.folders ? { ...confirmed, folderManagementPending: false } : confirmed;
    this.pins.clear();
    this.folders = undefined;
    return patch;
  }
}
