import { mediaStreamOwner, type MediaStreamOwner } from "../media/mediaStream";
import {
  activeNativeAccount,
  encodeBytes,
  MAX_ATTACHMENT_BATCH_BYTES,
  nativeAttachmentsAvailable,
  persistNativeBlob,
} from "../media/nativeBlobs";
import { inputTextEntityType } from "./tdlibTextEntities";
import { translate } from "../i18n";
import { inputMediaCopy } from "./mediaCopy";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { FileDownloadQueue } from "./fileDownloadQueue";
import { TdSessionSupersededError } from "./tdSession";
import type {
  PreparedPastedAttachment,
  PreparedPastedFile,
} from "./tdRequestBroker";
import {
  asTdObject,
  asTdObjects,
  fileDetails,
  mapTdMessageProperties,
  mapTdMessageReactionSenders,
  serializeTdObject,
  tdId,
  tdStickerSetId,
  tdLocalFilePath,
  tdNumber,
  tdStickerMimeType,
  type TdObject,
} from "./tdlibMapper";
import {
  formattedTextObject,
  forumTopicObject,
  sendTopicObject,
  inputMessageText,
  messageSendOptions,
  numericId,
} from "./tdlibRequests";
import { hasChatDraftContent } from "./chatDraft";
import { classifySendError } from "./sendErrors";
import { stickerExportFileName } from "./stickerExport";
import {
  groupOutgoingAttachments,
  inspectOutgoingAttachment,
  prepareHighQualityPhoto,
} from "../media/outgoingAttachments";
import type {
  DeleteMessageInput,
  EditMessageInput,
  EmojiPickerAsset,
  EmojiPickerCatalog,
  ForwardMessagesInput,
  ForwardMessagesResult,
  GetMessageReactionSendersInput,
  Message,
  MessageFileState,
  MessagePermissions,
  MessageReplyQuote,
  MessageTextEntity,
  PinMessageInput,
  SendEmojiAssetInput,
  SendFileInput,
  SendFilesInput,
  SendMessageInput,
  SendMediaCopyInput,
  SetChatDraftInput,
  SetChatMessageAutoDeleteTimeInput,
  SetMessageReactionInput,
  SetPollAnswerInput,
  StickerSet,
  StickerSetSummary,
  StreamFileInput,
} from "./types";

const MAX_PINNED_MESSAGE_PAGES = 100;

const inputTextQuoteEntityType = (entity: MessageTextEntity) =>
  ["bold", "italic", "underline", "strikethrough", "spoiler", "customEmoji", "dateTime"].includes(entity.kind)
    ? inputTextEntityType(entity) : undefined;

const inputTextQuoteObject = (replyQuote?: MessageReplyQuote): TdObject | null => {
  if (!replyQuote || replyQuote.text.length === 0 ||
    !Number.isSafeInteger(replyQuote.position) || replyQuote.position < 0) return null;
  const entities = (replyQuote.entities ?? []).flatMap((entity) => {
    const type = inputTextQuoteEntityType(entity);
    return type && entity.offset >= 0 && entity.length > 0 &&
      entity.offset + entity.length <= replyQuote.text.length
      ? [{ offset: entity.offset, length: entity.length, type }]
      : [];
  });
  return {
    "@type": "inputTextQuote",
    text: { "@type": "formattedText", text: replyQuote.text, entities },
    position: replyQuote.position,
  };
};

const inputMessageReplyTarget = (
  replyToMessageId?: string,
  replyQuote?: MessageReplyQuote,
) => replyToMessageId
  ? {
      "@type": "inputMessageReplyToMessage",
      message_id: numericId(replyToMessageId),
      quote: inputTextQuoteObject(replyQuote),
      checklist_task_id: 0,
      poll_option_id: "",
    }
  : null;

const emojiPreviewDataUrl = (value: unknown) => {
  const minithumbnail = asTdObject(value);
  return typeof minithumbnail?.data === "string" && minithumbnail.data
    ? `data:image/jpeg;base64,${minithumbnail.data}`
    : undefined;
};

const stickerFileName = (mimeType?: string) => {
  if (mimeType === "video/webm") return "sticker.webm";
  if (mimeType === "application/x-tgsticker") return "sticker.tgs";
  return "sticker.webp";
};

const mapEmojiSticker = (
  value: unknown,
  fallbackStickerSetId?: string,
): EmojiPickerAsset | undefined => {
  const sticker = asTdObject(value);
  const file = asTdObject(sticker?.sticker);
  const fileId = tdNumber(file?.id);
  if (!sticker || fileId === undefined) return undefined;
  const thumbnail = asTdObject(sticker.thumbnail);
  const thumbnailFile = asTdObject(thumbnail?.file);
  const mimeType = tdStickerMimeType(sticker.format);
  return {
    id: `sticker:${tdId(sticker.id) || fileId}`,
    kind: "sticker",
    fileId,
    remoteId: tdId(asTdObject(file?.remote)?.id) || undefined,
    remoteUniqueId: tdId(asTdObject(file?.remote)?.unique_id) || undefined,
    stickerSetId: tdStickerSetId(sticker.set_id) ?? fallbackStickerSetId,
    previewFileId: tdNumber(thumbnailFile?.id),
    previewRemoteId: tdId(asTdObject(thumbnailFile?.remote)?.id) || undefined,
    emoji: typeof sticker.emoji === "string" ? sticker.emoji : undefined,
    fileName: stickerFileName(mimeType),
    mimeType,
    previewMimeType: asTdObject(thumbnail?.format)?.["@type"] === "thumbnailFormatJpeg" ? "image/jpeg" : "image/webp",
    localPath: tdLocalFilePath(file),
    previewPath: tdLocalFilePath(thumbnailFile),
    previewDataUrl: emojiPreviewDataUrl(sticker.minithumbnail),
    width: tdNumber(sticker.width),
    height: tdNumber(sticker.height),
  };
};

const mapEmojiAnimation = (value: unknown): EmojiPickerAsset | undefined => {
  const animation = asTdObject(value);
  const file = asTdObject(animation?.animation);
  const fileId = tdNumber(file?.id);
  if (!animation || fileId === undefined) return undefined;
  const thumbnail = asTdObject(animation.thumbnail);
  const thumbnailFile = asTdObject(thumbnail?.file);
  return {
    id: `animation:${fileId}`,
    kind: "animation",
    fileId,
    remoteId: tdId(asTdObject(file?.remote)?.id) || undefined,
    remoteUniqueId: tdId(asTdObject(file?.remote)?.unique_id) || undefined,
    previewFileId: tdNumber(thumbnailFile?.id),
    previewRemoteId: tdId(asTdObject(thumbnailFile?.remote)?.id) || undefined,
    fileName: typeof animation.file_name === "string" && animation.file_name
      ? animation.file_name
      : "animation.mp4",
    mimeType: typeof animation.mime_type === "string" ? animation.mime_type : undefined,
    previewMimeType: "image/jpeg",
    localPath: tdLocalFilePath(file),
    previewPath: tdLocalFilePath(thumbnailFile),
    previewDataUrl: emojiPreviewDataUrl(animation.minithumbnail),
    width: tdNumber(animation.width),
    height: tdNumber(animation.height),
    duration: tdNumber(animation.duration),
  };
};

const mapStickerSetSummary = (value: unknown): StickerSetSummary | undefined => {
  const stickerSet = asTdObject(value);
  const id = tdId(stickerSet?.id);
  if (!stickerSet || !id) return undefined;
  return {
    id,
    title: typeof stickerSet.title === "string" ? stickerSet.title : translate("贴纸包"),
    name: typeof stickerSet.name === "string" ? stickerSet.name : "",
    size: tdNumber(stickerSet.size) ?? asTdObjects(stickerSet.stickers).length,
    isInstalled: stickerSet.is_installed === true,
    isArchived: stickerSet.is_archived === true,
    covers: asTdObjects(stickerSet.covers ?? stickerSet.stickers)
      .map((sticker) => mapEmojiSticker(sticker, id))
      .filter((asset): asset is EmojiPickerAsset => Boolean(asset)),
  };
};

export const mapEmojiStickerSet = (value: unknown): StickerSet | undefined => {
  const raw = asTdObject(value);
  const summary = mapStickerSetSummary(raw);
  if (!summary || !raw) return undefined;
  return {
    ...summary,
    stickers: asTdObjects(raw.stickers)
      .map((sticker) => mapEmojiSticker(sticker, summary.id))
      .filter((asset): asset is EmojiPickerAsset => Boolean(asset)),
  };
};

export interface TauriMessageMediaServiceContext {
  sessionGeneration: () => number;
  prepareMentions: (chatId: string, text: string, entities?: MessageTextEntity[]) => Promise<void>;
  recoverFile: (fileId: number) => Promise<unknown>;
  request: (request: TdObject) => Promise<TdObject>;
  rawMessages: Map<string, Map<string, TdObject>>;
  emitMessage: (raw?: TdObject, animateEntrance?: boolean) => void;
  emitMessages: (rawMessages: TdObject[], notify?: boolean) => Message[];
  mapMessage: (raw: TdObject) => Message | undefined;
  ensureReplyContent: (raw: TdObject) => void;
  patchMessage: (chatId: string, messageId: string, patch: TdObject) => void;
  refreshChat: (chatId: string) => Promise<TdObject>;
  fileDownloads: FileDownloadQueue;
  updateFile: (file?: TdObject) => void;
  requestPreparedFile: (chatId: string, topicId?: string, signal?: AbortSignal) => Promise<boolean>;
  requestPreparedPastedFiles: (
    chatId: string,
    files: PreparedPastedAttachment[],
    caption?: string,
    captionEntities?: MessageTextEntity[],
    topicId?: string,
    replyToMessageId?: string,
    replyQuote?: { text: string; position: number },
    disableNotification?: boolean,
    accountId?: string,
    discussionThreadId?: string,
  ) => Promise<boolean>;
}

interface PendingDownload {
  fileName: string;
  saving: boolean;
  promise: Promise<string>;
  resolve: (path: string) => void;
  reject: (error: Error) => void;
}

export class TauriMessageMediaService {
  private readonly remoteLookups = new Map<string, { generation: number; promise: Promise<MessageFileState | undefined> }>();
  private readonly activeStreams = new Map<number, { owner?: MediaStreamOwner }>();
  private readonly pendingDownloads = new Map<number, PendingDownload>();
  private readonly pendingDrafts = new Map<string, symbol>();

  constructor(private readonly context: TauriMessageMediaServiceContext) {}

  private assertSessionGeneration(generation: number) {
    if (generation !== this.context.sessionGeneration()) throw new TdSessionSupersededError();
  }

  resetMedia() {
    this.remoteLookups.clear();
    this.context.fileDownloads.reset();
    for (const pending of this.pendingDownloads.values()) {
      pending.reject(new Error(translate("TDLib 会话已重置，下载未完成")));
    }
    this.pendingDownloads.clear();
    for (const [fileId, { owner }] of this.activeStreams) {
      if (owner) void this.releaseStream(fileId, owner);
    }
    this.activeStreams.clear();
  }

  async getMessageContext(chatId: string, messageId: string, limit = 31) {
    const boundedLimit = Math.max(1, Math.min(limit, 100));
    const newerCount = Math.min(49, Math.floor((boundedLimit - 1) / 2));
    const requestContext = (onlyLocal: boolean) => this.context.request({
      "@type": "getChatHistory",
      chat_id: numericId(chatId),
      from_message_id: numericId(messageId),
      offset: -newerCount,
      limit: boundedLimit,
      only_local: onlyLocal,
    });
    // Neighbouring messages do not establish that the requested boundary is
    // local. Only probe an observed target; otherwise let TDLib resolve it in
    // one request instead of serializing a likely local miss before that read.
    const knownLocally = this.context.rawMessages.get(chatId)?.has(messageId) === true;
    const localResult = knownLocally ? await requestContext(true) : undefined;
    const localMessages = localResult ? asTdObjects(localResult.messages) : [];
    const result = localMessages.some((raw) => tdId(raw.id) === messageId)
      ? localResult!
      : await requestContext(false);
    const rawMessages = asTdObjects(result.messages);
    // The caller commits this navigation window after validating its request.
    // Publishing here would mutate the visible list before navigation owns it.
    return this.context.emitMessages(rawMessages, false);
  }

  async getMessageThreadHistory(chatId: string, messageId: string, limit = 100, fromMessageId?: string) {
    const boundedLimit = Math.max(1, Math.min(limit, 100));
    const result = await this.context.request({
      "@type": "getMessageThreadHistory",
      chat_id: numericId(chatId),
      message_id: numericId(messageId),
      from_message_id: fromMessageId ? numericId(fromMessageId) : 0,
      offset: 0,
      limit: boundedLimit,
    });
    const rawMessages = asTdObjects(result.messages);
    const nextFromMessageId = tdId(rawMessages.at(-1)?.id);
    // A short page is valid; offset=0 includes the cursor itself on later pages.
    // The store owns publication after checking the current account.
    const messages = this.context.emitMessages(rawMessages, false);
    return { messages, nextFromMessageId, hasMore: Boolean(nextFromMessageId && nextFromMessageId !== fromMessageId) };
  }

  async getMessageThread(chatId: string, messageId: string) {
    const result = await this.context.request({
      "@type": "getMessageThread",
      chat_id: numericId(chatId),
      message_id: numericId(messageId),
    });
    const rawMessages = asTdObjects(result.messages);
    const threadChatId = tdId(result.chat_id) ?? chatId;
    const messages = this.context.emitMessages(rawMessages, false);
    const threadMessageId = tdId(result.message_thread_id) ?? messageId;
    return {
      chatId: threadChatId,
      messageId: threadMessageId,
      messages,
    };
  }

  async getMessage(chatId: string, messageId: string) {
    const generation = this.context.sessionGeneration();
    const raw = await this.context.request({
      "@type": "getMessage",
      chat_id: numericId(chatId),
      message_id: numericId(messageId),
    });
    if (generation !== this.context.sessionGeneration()) return undefined;
    const message = this.context.mapMessage(raw);
    if (!message || message.chatId !== chatId || message.id !== messageId) return undefined;
    return this.context.emitMessages([raw], false)[0];
  }

  async getRawMessage(chatId: string, messageId: string, signal?: AbortSignal) {
    if (signal?.aborted) return undefined;
    let raw = this.context.rawMessages.get(chatId)?.get(messageId);
    if (!raw) {
      const generation = this.context.sessionGeneration();
      const requested = await this.context.request({
        "@type": "getMessage",
        chat_id: numericId(chatId),
        message_id: numericId(messageId),
      });
      this.assertSessionGeneration(generation);
      // A workspace switch can cancel the lookup before the native connection closes.
      if (signal?.aborted || tdId(requested.chat_id) !== chatId || tdId(requested.id) !== messageId) {
        return undefined;
      }
      if (!this.context.emitMessages([requested], false).length) return undefined;
      raw = this.context.rawMessages.get(chatId)?.get(messageId) ?? requested;
    }
    if (!this.context.mapMessage(raw)) return undefined;
    return serializeTdObject(raw);
  }

  async getMessageProperties(chatId: string, messageId: string): Promise<MessagePermissions> {
    const properties = await this.context.request({
      "@type": "getMessageProperties",
      chat_id: numericId(chatId),
      message_id: numericId(messageId),
    });
    return mapTdMessageProperties(properties);
  }

  async setMessageReaction(input: SetMessageReactionInput) {
    const generation = this.context.sessionGeneration();
    const request = {
      "@type": input.chosen ? "addMessageReaction" : "removeMessageReaction",
      chat_id: numericId(input.chatId),
      message_id: numericId(input.messageId),
      reaction_type: { "@type": "reactionTypeEmoji", emoji: input.emoji },
    } as TdObject;
    if (input.chosen) {
      request.is_big = false;
      request.update_recent_reactions = true;
    }
    await this.context.request(request);
    this.assertSessionGeneration(generation);
  }

  async getMessageReactionSenders(input: GetMessageReactionSendersInput) {
    if (input.type.kind === "paid") {
      throw new Error(translate("付费回应不提供成员列表"));
    }
    const generation = this.context.sessionGeneration();
    const limit = Math.max(1, Math.min(input.limit ?? 100, 100));
    const reactionType = input.type.kind === "emoji"
      ? { "@type": "reactionTypeEmoji", emoji: input.type.emoji }
      : { "@type": "reactionTypeCustomEmoji", custom_emoji_id: numericId(input.type.customEmojiId) };
    const result = await this.context.request({
      "@type": "getMessageAddedReactions",
      chat_id: numericId(input.chatId),
      message_id: numericId(input.messageId),
      reaction_type: reactionType,
      offset: input.offset ?? "",
      limit,
    });
    this.assertSessionGeneration(generation);
    return mapTdMessageReactionSenders(result);
  }

  async setPollAnswer(input: SetPollAnswerInput) {
    const generation = this.context.sessionGeneration();
    const optionPositions = [...new Set(input.optionPositions)].sort((left, right) => left - right);
    if (optionPositions.length > 100 || optionPositions.some(
      (position) => !Number.isSafeInteger(position) || position < 0 || position > 99,
    )) throw new Error(translate("投票选项无效"));
    await this.context.request({
      "@type": "setPollAnswer",
      chat_id: numericId(input.chatId),
      message_id: numericId(input.messageId),
      option_ids: optionPositions,
    });
    // The follow-up read must never start on a replacement connection.
    this.assertSessionGeneration(generation);
    const refreshed = await this.context.request({
      "@type": "getMessage",
      chat_id: numericId(input.chatId),
      message_id: numericId(input.messageId),
    });
    this.assertSessionGeneration(generation);
    if (tdId(refreshed.chat_id) === input.chatId && tdId(refreshed.id) === input.messageId) {
      this.context.emitMessage(refreshed);
    }
  }

  async getPinnedMessages(chatId: string) {
    const generation = this.context.sessionGeneration();
    const known = [...(this.context.rawMessages.get(chatId)?.values() ?? [])]
      .filter((raw) => raw.is_pinned === true)
      .map((raw) => this.context.mapMessage(raw))
      .filter((message): message is Message => Boolean(message));
    const pinnedById = new Map(known.map((message) => [message.id, message]));
    try {
      let fromMessageId = 0;
      const seenCursors = new Set<number>();
      for (let page = 0; page < MAX_PINNED_MESSAGE_PAGES; page += 1) {
        const result = await this.context.request({
          "@type": "searchChatMessages",
          chat_id: numericId(chatId),
          topic_id: null,
          query: "",
          sender_id: null,
          from_message_id: fromMessageId,
          offset: 0,
          limit: 100,
          filter: { "@type": "searchMessagesFilterPinned" },
        });
        this.assertSessionGeneration(generation);
        for (const raw of asTdObjects(result.messages)) {
          const pinnedRaw = { ...raw, is_pinned: true };
          const message = this.context.mapMessage(pinnedRaw);
          if (!message || message.chatId !== chatId) continue;
          pinnedById.set(message.id, message);
        }
        const nextFromMessageId = tdNumber(result.next_from_message_id) ?? 0;
        if (nextFromMessageId === 0 || seenCursors.has(nextFromMessageId)) break;
        seenCursors.add(nextFromMessageId);
        fromMessageId = nextFromMessageId;
      }
    } catch (error) {
      if (error instanceof TdSessionSupersededError) throw error;
      this.assertSessionGeneration(generation);
      // Fall back to the latest pinned message on older TDLib deployments.
    }
    if (pinnedById.size === 0) try {
      const raw = await this.context.request({
        "@type": "getChatPinnedMessage",
        chat_id: numericId(chatId),
      });
      this.assertSessionGeneration(generation);
      const pinned = this.context.mapMessage(raw);
      if (pinned && pinned.chatId === chatId) {
        pinnedById.set(pinned.id, { ...pinned, isPinned: true });
      }
    } catch (error) {
      if (error instanceof TdSessionSupersededError) throw error;
      this.assertSessionGeneration(generation);
      // Chats without a pinned message return an ordinary TDLib error.
    }
    return [...pinnedById.values()]
      .sort((left, right) => Date.parse(right.sentAt) - Date.parse(left.sentAt));
  }

  async pinMessage(input: PinMessageInput) {
    const generation = this.context.sessionGeneration();
    await this.context.request({
      "@type": "pinChatMessage",
      chat_id: numericId(input.chatId),
      message_id: numericId(input.messageId),
      disable_notification: input.disableNotification,
      only_for_self: input.onlyForSelf,
    });
    this.assertSessionGeneration(generation);
    this.context.patchMessage(input.chatId, input.messageId, { is_pinned: true });
  }

  async unpinMessage(chatId: string, messageId: string) {
    const generation = this.context.sessionGeneration();
    await this.context.request({
      "@type": "unpinChatMessage",
      chat_id: numericId(chatId),
      message_id: numericId(messageId),
    });
    this.assertSessionGeneration(generation);
    this.context.patchMessage(chatId, messageId, { is_pinned: false });
  }

  async setChatMessageAutoDeleteTime(input: SetChatMessageAutoDeleteTimeInput) {
    if (!Number.isSafeInteger(input.messageAutoDeleteTime) ||
      input.messageAutoDeleteTime < 0 || input.messageAutoDeleteTime > 31_536_000 ||
      (input.messageAutoDeleteTime !== 0 && input.messageAutoDeleteTime % 86_400 !== 0)) {
      throw new Error(translate("自动删除时间无效"));
    }
    await this.context.request({
      "@type": "setChatMessageAutoDeleteTime",
      chat_id: numericId(input.chatId),
      message_auto_delete_time: input.messageAutoDeleteTime,
    });
    await this.context.refreshChat(input.chatId);
  }

  async getEmojiPickerCatalog(onStickersReady?: (catalog: EmojiPickerCatalog) => void): Promise<EmojiPickerCatalog> {
    const stickerType = { "@type": "stickerTypeRegular" };
    // Observe GIF errors immediately, even if the sticker requests are still pending.
    const savedRequest = this.context.request({ "@type": "getSavedAnimations" })
      .then(value => ({ value }), (error: unknown) => ({ error }));
    const [recent, installed] = await Promise.all([
      this.context.request({ "@type": "getRecentStickers", is_attached: false }),
      this.context.request({ "@type": "getInstalledStickerSets", sticker_type: stickerType }),
    ]);
    const stickers: EmojiPickerCatalog = {
      recentStickers: asTdObjects(recent.stickers)
        .map((sticker) => mapEmojiSticker(sticker))
        .filter((asset): asset is EmojiPickerAsset => Boolean(asset)),
      stickerSets: asTdObjects(installed.sets)
        .map(mapStickerSetSummary)
        .filter((stickerSet): stickerSet is StickerSetSummary => Boolean(stickerSet)),
      savedAnimations: [],
    };
    onStickersReady?.(stickers);
    const saved = await savedRequest;
    if ("error" in saved) throw saved.error;
    return { ...stickers, savedAnimations: asTdObjects(saved.value.animations)
        .map(mapEmojiAnimation)
        .filter((asset): asset is EmojiPickerAsset => Boolean(asset)),
    };
  }

  async getStickerSet(stickerSetId: string, refresh?: { name?: string }): Promise<StickerSet> {
    if (!/^[1-9]\d*$/.test(stickerSetId)) throw new Error(translate("无效的贴纸包标识符"));
    const validName = (name?: string): name is string => /^[a-z0-9_]{1,64}$/i.test(name ?? "");
    let name = refresh?.name;
    let stickerSet: StickerSet | undefined;
    if (!validName(name)) {
      stickerSet = mapEmojiStickerSet(await this.context.request({ "@type": "getStickerSet", set_id: stickerSetId }));
      name = stickerSet?.name;
    }
    // TDLib's ID lookup can serve its own cached contents even after the UI cache expires.
    if (refresh && validName(name)) {
      stickerSet = mapEmojiStickerSet(await this.context.request({ "@type": "searchStickerSet", name, ignore_cache: true }));
    }
    if (stickerSet?.id !== stickerSetId) throw new Error(translate("找不到贴纸包"));
    return stickerSet;
  }

  async addStickerSet(stickerSetId: string) {
    return this.setStickerSetInstalled(stickerSetId, true);
  }

  async removeStickerSet(stickerSetId: string) {
    return this.setStickerSetInstalled(stickerSetId, false);
  }

  private async setStickerSetInstalled(stickerSetId: string, installed: boolean) {
    if (!/^[1-9]\d*$/.test(stickerSetId)) throw new Error(translate("无效的贴纸包标识符"));
    await this.context.request({
      "@type": "changeStickerSet",
      set_id: stickerSetId,
      is_installed: installed,
      is_archived: false,
    });
  }

  async searchStickers(query: string, chatId: string): Promise<EmojiPickerAsset[]> {
    const response = await this.context.request({
      "@type": "getStickers",
      sticker_type: { "@type": "stickerTypeRegular" },
      query,
      limit: 100,
      chat_id: numericId(chatId),
    });
    return asTdObjects(response.stickers)
      .map((sticker) => mapEmojiSticker(sticker))
      .filter((asset): asset is EmojiPickerAsset => Boolean(asset));
  }

  async loadEmojiAsset(asset: EmojiPickerAsset, priority = 28, verifyIdentity = false) {
    const generation = this.context.sessionGeneration();
    const checkSession = () => {
      if (verifyIdentity && generation !== this.context.sessionGeneration()) throw new Error("Sticker export account changed");
      this.assertSessionGeneration(generation);
    };
    if (asset.localPath) return asset.localPath;
    // A missing frontend path does not mean the file needs downloading. Local
    // stickers must not wait behind network transfers in the shared queue.
    const cached = await this.context.request(asset.remoteId
      ? { "@type": "getRemoteFile", remote_file_id: asset.remoteId, file_type: null }
      : { "@type": "getFile", file_id: asset.fileId });
    checkSession();
    if (verifyIdentity && asset.remoteUniqueId && tdId(asTdObject(cached.remote)?.unique_id) !== asset.remoteUniqueId) {
      throw new Error("Sticker file identity changed");
    }
    const cachedPath = tdLocalFilePath(cached);
    if (cachedPath) return cachedPath;
    const fileId = tdNumber(cached.id) ?? asset.fileId;
    await this.cacheFile(fileId, priority);
    checkSession();
    const file = await this.context.request({ "@type": "getFile", file_id: fileId });
    checkSession();
    return tdLocalFilePath(file);
  }

  async exportStickers(assets: EmojiPickerAsset[], name: string) {
    if (!assets.length || assets.length > 1_000 || assets.some(asset => asset.kind !== "sticker")) {
      throw new Error("Invalid sticker export");
    }
    const generation = this.context.sessionGeneration();
    const isCurrent = () => generation === this.context.sessionGeneration();
    const destination = await invoke<{ directory: string; accountId: string } | null>("telegram_choose_sticker_export_directory", {
      title: translate("选择贴纸导出文件夹"),
    });
    if (!destination || !isCurrent()) return false;
    const files: { sourcePath: string; fileName: string }[] = new Array(assets.length);
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (next < assets.length && !failed && isCurrent()) {
        const index = next++;
        try {
          // Rebind persisted file handles and fetch originals, never thumbnails.
          const sourcePath = await this.loadEmojiAsset({ ...assets[index], localPath: undefined }, 24, true);
          if (!isCurrent()) return;
          if (!sourcePath) throw new Error("Sticker original is unavailable");
          files[index] = { sourcePath, fileName: stickerExportFileName(assets[index], name, index, assets.length) };
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    };
    const results = await Promise.allSettled(Array.from({ length: Math.min(4, assets.length) }, worker));
    if (!isCurrent()) return false;
    const failure = results.find(result => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    await invoke("telegram_export_stickers", { ...destination, name, files });
    return true;
  }

  private sendGuard(signal?: AbortSignal) {
    const generation = this.context.sessionGeneration();
    signal?.throwIfAborted();
    return () => {
      signal?.throwIfAborted();
      if (generation !== this.context.sessionGeneration()) throw new Error(translate("账号已切换，发送已取消"));
    };
  }

  async sendSticker(input: SendEmojiAssetInput) {
    const assertCurrent = this.sendGuard(input.signal);
    const response = await this.context.request({
      "@type": "sendMessage",
      chat_id: numericId(input.chatId),
      topic_id: sendTopicObject(input.topicId, input.discussionThreadId),
      reply_to: inputMessageReplyTarget(input.replyToMessageId, input.replyQuote),
      options: messageSendOptions(input.disableNotification, input.sendingId),
      reply_markup: null,
      input_message_content: {
        "@type": "inputMessageSticker",
        sticker: {
          "@type": "inputSticker",
          sticker: input.asset.remoteId ? { "@type": "inputFileRemote", id: input.asset.remoteId }
            : { "@type": "inputFileId", id: input.asset.fileId },
          thumbnail: null,
          width: input.asset.width ?? 0,
          height: input.asset.height ?? 0,
        },
        emoji: input.asset.emoji ?? "",
      },
    });
    assertCurrent();
    if (response["@type"] === "message") this.context.emitMessage(response, true);
  }

  async sendAnimation(input: SendEmojiAssetInput) {
    const assertCurrent = this.sendGuard(input.signal);
    const response = await this.context.request({
      "@type": "sendMessage",
      chat_id: numericId(input.chatId),
      topic_id: sendTopicObject(input.topicId, input.discussionThreadId),
      reply_to: inputMessageReplyTarget(input.replyToMessageId, input.replyQuote),
      options: messageSendOptions(input.disableNotification, input.sendingId),
      reply_markup: null,
      input_message_content: {
        "@type": "inputMessageAnimation",
        animation: {
          "@type": "inputAnimation",
          animation: input.asset.remoteId ? { "@type": "inputFileRemote", id: input.asset.remoteId }
            : { "@type": "inputFileId", id: input.asset.fileId },
          thumbnail: null,
          added_sticker_file_ids: [],
          duration: input.asset.duration ?? 0,
          width: input.asset.width ?? 0,
          height: input.asset.height ?? 0,
        },
        caption: formattedTextObject(""),
        show_caption_above_media: false,
        has_spoiler: false,
      },
    });
    assertCurrent();
    if (response["@type"] === "message") this.context.emitMessage(response, true);
  }

  async sendMessage(input: SendMessageInput) {
    const assertCurrent = this.sendGuard(input.signal);
    await this.context.prepareMentions(input.chatId, input.text, input.entities).catch(error => {
      assertCurrent();
      throw classifySendError(error, true);
    });
    assertCurrent();
    const text = await this.formattedTextInput(input.text, input.entities);
    assertCurrent();
    const response = await this.context.request({
      "@type": "sendMessage",
      chat_id: numericId(input.chatId),
      topic_id: sendTopicObject(input.topicId, input.discussionThreadId),
      reply_to: inputMessageReplyTarget(input.replyToMessageId, input.replyQuote),
      options: messageSendOptions(input.disableNotification, input.sendingId),
      reply_markup: null,
      input_message_content: inputMessageText(text, input.clearDraft !== false),
    }).catch(error => { assertCurrent(); throw classifySendError(error); });
    assertCurrent();
    if (response["@type"] === "message") this.context.emitMessage(response, true);
  }

  async getStickerOutline(fileId: number): Promise<string> {
    const response = await this.context.request({
      "@type": "getStickerOutlineSvgPath",
      sticker_file_id: fileId,
      for_animated_emoji: false,
      for_clicked_animated_emoji_message: false,
    });
    return typeof response.text === "string" ? response.text : "";
  }

  async editMessage(input: EditMessageInput, signal?: AbortSignal) {
    const generation = this.context.sessionGeneration();
    // The workspace can retire while its native session is still connected.
    const assertCurrent = () => {
      this.assertSessionGeneration(generation);
      signal?.throwIfAborted();
    };
    assertCurrent();
    await this.context.prepareMentions(input.chatId, input.text, input.entities);
    assertCurrent();
    const text = await this.formattedTextInput(input.text, input.entities);
    assertCurrent();
    const response = await this.context.request(input.contentType === "caption" ? {
      "@type": "editMessageCaption",
      chat_id: numericId(input.chatId),
      message_id: numericId(input.messageId),
      reply_markup: null,
      caption: text,
      show_caption_above_media: input.showCaptionAboveMedia === true,
    } : {
      "@type": "editMessageText",
      chat_id: numericId(input.chatId),
      message_id: numericId(input.messageId),
      reply_markup: null,
      input_message_content: inputMessageText(text, false),
    });
    assertCurrent();
    if (response["@type"] === "message") {
      if (tdId(response.chat_id) !== input.chatId || tdId(response.id) !== input.messageId) {
        throw new Error(translate("消息编辑失败"));
      }
      this.context.emitMessage(response);
    }
  }

  async deleteMessage(input: DeleteMessageInput) {
    await this.context.request({
      "@type": "deleteMessages",
      chat_id: numericId(input.chatId),
      message_ids: [numericId(input.messageId)],
      revoke: input.revoke,
    });
  }

  async forwardMessages(input: ForwardMessagesInput): Promise<ForwardMessagesResult> {
    const generation = this.context.sessionGeneration();
    const messageIds = [...new Set(input.messageIds.map(numericId))]
      .sort((left, right) => left - right);
    if (messageIds.length === 0) throw new Error(translate("请选择要转发的消息"));
    if (messageIds.length > 100) throw new Error(translate("单次最多转发 100 条消息"));
    const response = await this.context.request({
      "@type": "forwardMessages",
      chat_id: numericId(input.toChatId),
      topic_id: forumTopicObject(input.toTopicId),
      from_chat_id: numericId(input.fromChatId),
      message_ids: messageIds,
      options: null,
      send_copy: false,
      remove_caption: false,
    });
    const forwarded = Array.isArray(response.messages) ? response.messages : [];
    if (generation !== this.context.sessionGeneration()) throw new Error(translate("账号已切换，发送已取消"));
    const failedMessageIds: string[] = [];
    let forwardedCount = 0;
    for (const [index, messageId] of messageIds.entries()) {
      const message = asTdObject(forwarded[index]);
      if (message?.["@type"] === "message") {
        this.context.emitMessage(message);
        forwardedCount += 1;
      } else {
        failedMessageIds.push(String(messageId));
      }
    }
    return { forwardedCount, failedMessageIds };
  }

  async sendMediaCopy(input: SendMediaCopyInput) {
    const generation = this.context.sessionGeneration();
    await this.context.prepareMentions(input.chatId, input.content.caption ?? "", input.content.captionEntities);
    if (generation !== this.context.sessionGeneration()) throw new Error(translate("账号已切换，发送已取消"));
    const response = await this.context.request({
      "@type": "sendMessage",
      chat_id: numericId(input.chatId),
      topic_id: forumTopicObject(input.topicId),
      reply_to: null,
      options: null,
      reply_markup: null,
      input_message_content: inputMediaCopy(input.content),
    });
    if (generation === this.context.sessionGeneration() && response["@type"] === "message") {
      this.context.emitMessage(response, true);
    }
  }

  async setChatDraft(input: SetChatDraftInput) {
    const generation = this.context.sessionGeneration();
    const key = `${input.chatId}:${input.topicId ?? ""}`;
    const revision = Symbol();
    this.pendingDrafts.set(key, revision);
    try {
      await this.context.prepareMentions(input.chatId, input.text, input.entities);
      if (generation !== this.context.sessionGeneration()) throw new Error(translate("账号已切换，发送已取消"));
      // A cleared or edited draft must win over an older reference lookup.
      if (this.pendingDrafts.get(key) !== revision) return;
      await this.sendChatDraft(input);
    } catch (error) {
      if (this.pendingDrafts.get(key) === revision) throw error;
    } finally {
      if (this.pendingDrafts.get(key) === revision) this.pendingDrafts.delete(key);
    }
  }

  private async sendChatDraft(input: SetChatDraftInput) {
    const hasDraft = hasChatDraftContent(input);
    await this.context.request({
      "@type": "setChatDraftMessage",
      chat_id: numericId(input.chatId),
      topic_id: forumTopicObject(input.topicId),
      draft_message: hasDraft
        ? {
            "@type": "draftMessage",
            reply_to: inputMessageReplyTarget(input.replyToMessageId, input.replyQuote),
            date: Math.floor(Date.now() / 1000),
            content: {
              "@type": "draftMessageContentText",
              text: formattedTextObject(input.text, input.entities),
              link_preview_options: null,
            },
            effect_id: 0,
            suggested_post_info: null,
          }
        : null,
    });
  }

  async setChatTyping(chatId: string, typing: boolean, topicId?: string) {
    await this.context.request({
      "@type": "sendChatAction",
      chat_id: numericId(chatId),
      topic_id: forumTopicObject(topicId),
      business_connection_id: "",
      action: typing ? { "@type": "chatActionTyping" } : null,
    });
  }

  async downloadFile(fileId: number, fileName: string, sourcePath?: string) {
    if (sourcePath) {
      const generation = this.context.sessionGeneration();
      const path = await invoke<string>("telegram_save_downloaded_file", { sourcePath, fileName });
      this.assertSessionGeneration(generation);
      return path;
    }
    this.context.fileDownloads.allow(fileId);
    const existing = this.pendingDownloads.get(fileId);
    if (existing) return existing.promise;
    let resolveDownload!: (path: string) => void;
    let rejectDownload!: (error: Error) => void;
    const promise = new Promise<string>((resolve, reject) => {
      resolveDownload = resolve;
      rejectDownload = reject;
    });
    this.pendingDownloads.set(fileId, {
      fileName,
      saving: false,
      promise,
      resolve: resolveDownload,
      reject: rejectDownload,
    });
    const cachedDownload = this.context.fileDownloads.get(fileId);
    if (cachedDownload) this.context.fileDownloads.promote(fileId);
    const download = cachedDownload ?? this.context.fileDownloads.cache(fileId, 24);
    void download.catch((error: unknown) => {
      const pending = this.pendingDownloads.get(fileId);
      if (pending?.promise !== promise) return;
      this.pendingDownloads.delete(fileId);
      pending.reject(error instanceof Error ? error : new Error(String(error)));
    });
    return promise;
  }

  async saveCompletedDownload(fileId: number, sourcePath: unknown) {
    const pending = this.pendingDownloads.get(fileId);
    if (!pending || pending.saving) return;
    // TDLib may publish completion repeatedly while the native copy is still running.
    pending.saving = true;
    try {
      if (typeof sourcePath !== "string" || !sourcePath) {
        throw new Error(translate("TDLib 下载完成但未提供本地文件路径"));
      }
      const path = await invoke<string>("telegram_save_downloaded_file", { sourcePath, fileName: pending.fileName });
      pending.resolve(path);
    } catch (error) {
      pending.reject(error instanceof Error ? error : new Error(
        typeof error === "string" && error.trim() ? error : translate("无法保存下载文件"),
      ));
    } finally {
      if (this.pendingDownloads.get(fileId) === pending) this.pendingDownloads.delete(fileId);
    }
  }

  async cancelFileDownload(fileId: number) {
    const pending = this.pendingDownloads.get(fileId);
    if (pending) {
      this.pendingDownloads.delete(fileId);
      pending.reject(new Error(translate("文件下载已取消")));
    }
    this.context.fileDownloads.suppress(fileId);
    await this.context.request({
      "@type": "cancelDownloadFile",
      file_id: fileId,
      only_if_pending: false,
    });
  }

  async openFile(sourcePath: string) {
    await invoke("telegram_open_cached_file", { sourcePath });
  }

  async saveFileToDownloads(sourcePath: string, fileName: string) {
    await invoke("telegram_save_downloaded_file", { sourcePath, fileName });
  }

  async saveFileAs(sourcePath: string, fileName: string) {
    return invoke<boolean>("telegram_save_cached_file_as", { sourcePath, fileName });
  }

  async openDownloadDirectory() {
    await invoke("telegram_open_download_directory");
  }

  cacheFile(fileId: number, priority = 16) {
    // Playback suppresses prefetch only for its lifetime. Explicit cancellation
    // belongs to the download queue and survives release of the stream.
    if (this.activeStreams.has(fileId)) return Promise.resolve();
    return this.context.fileDownloads.cache(fileId, priority);
  }

  releaseFile(fileId: number) {
    this.context.fileDownloads.release(fileId);
  }

  resolveRemoteFile(remoteId: string): Promise<MessageFileState | undefined> {
    const generation = this.context.sessionGeneration();
    const pending = this.remoteLookups.get(remoteId);
    if (pending?.generation === generation) return pending.promise;
    const promise = this.context.request({ "@type": "getRemoteFile", remote_file_id: remoteId, file_type: null }).then(raw => {
      if (generation !== this.context.sessionGeneration()) throw new TdSessionSupersededError();
      if (raw["@type"] !== "file") return undefined;
      const file = fileDetails(raw);
      if (file.fileId === undefined || file.fileId <= 0) return undefined;
      return { ...file, fileId: file.fileId };
    }).finally(() => {
      if (this.remoteLookups.get(remoteId)?.promise === promise) this.remoteLookups.delete(remoteId);
    });
    this.remoteLookups.set(remoteId, { generation, promise });
    return promise;
  }

  async recoverFile(fileId: number, priority = 32) {
    const generation = this.context.sessionGeneration();
    this.context.fileDownloads.allow(fileId);
    await this.context.recoverFile(fileId);
    // A recovery response may arrive after account logout/switch. Never put a
    // file owned by the previous TDLib session back into the new queue.
    this.assertSessionGeneration(generation);
    await this.context.fileDownloads.cache(fileId, priority);
  }

  async streamFile({ fileId, size, mimeType }: StreamFileInput) {
    // A preview stream owns the TDLib range request. Drop an opportunistic
    // queued cache request for the same file so the two requests cannot move
    // the file cursor or cancel each other.
    const ownsFile = !this.pendingDownloads.has(fileId);
    if (ownsFile) this.context.fileDownloads.cancel(fileId);
    const registration: { owner?: MediaStreamOwner } = {};
    this.activeStreams.set(fileId, registration);
    const generation = this.context.sessionGeneration();
    let owner: MediaStreamOwner;
    try {
      owner = await invoke<MediaStreamOwner>("telegram_register_media_stream", {
        fileId,
        size,
        mimeType: mimeType ?? "video/mp4",
        preserveDownload: !ownsFile,
      });
    } catch (error) {
      if (this.activeStreams.get(fileId) === registration) this.activeStreams.delete(fileId);
      throw error;
    }
    if (generation !== this.context.sessionGeneration() || this.activeStreams.get(fileId) !== registration) {
      await this.releaseStream(fileId, owner);
      throw new TdSessionSupersededError();
    }
    registration.owner = owner;
    return `${convertFileSrc(String(fileId), "notgram-media")}?session=${owner.session}&lease=${owner.lease}`;
  }

  private releaseStream(fileId: number, owner: MediaStreamOwner) {
    return invoke("telegram_suspend_media_stream", { fileId, ...owner }).catch(() => undefined);
  }

  async suspendFileStream(fileId: number, source?: string) {
    const registration = this.activeStreams.get(fileId);
    if (source === undefined) {
      // Legacy idle cancellation must never take over a registered stream.
      if (!registration && !this.pendingDownloads.has(fileId)) {
        await this.context.request({ "@type": "cancelDownloadFile", file_id: fileId, only_if_pending: false });
      }
      return;
    }
    const owner = mediaStreamOwner(source);
    if (!owner) return;
    if (registration?.owner?.session === owner.session && registration.owner.lease === owner.lease) {
      this.activeStreams.delete(fileId);
    }
    await this.releaseStream(fileId, owner);
  }

  async retryMessage(chatId: string, messageId: string) {
    const response = await this.context.request({
      "@type": "resendMessages",
      chat_id: numericId(chatId),
      message_ids: [numericId(messageId)],
      quote: null,
      paid_message_star_count: 0,
    });
    for (const message of asTdObjects(response.messages)) this.context.emitMessage(message);
  }

  async sendFile(input: SendFileInput) {
    const assertCurrent = this.sendGuard(input.signal);
    const { chatId, topicId, file, signal } = input;
    if (!file) {
      const sent = await this.context.requestPreparedFile(chatId, topicId, signal);
      assertCurrent();
      return sent;
    }
    const attachment = await inspectOutgoingAttachment(file);
    assertCurrent();
    return this.sendFiles({ chatId, topicId, signal, attachments: [attachment] });
  }

  async sendFiles(input: SendFilesInput) {
    if (input.attachments.length === 0) return false;
    if (input.attachments.reduce((sum, attachment) => sum + attachment.file.size + (attachment.thumbnail?.size ?? 0), 0) > MAX_ATTACHMENT_BATCH_BYTES) {
      throw new Error(translate("附件总大小超过离线发件箱单批次上限 512 MB"));
    }
    const assertCurrent = this.sendGuard(input.signal);
    await this.context.prepareMentions(input.chatId, input.caption ?? "", input.captionEntities).catch(error => {
      assertCurrent();
      throw classifySendError(error, true);
    });
    assertCurrent();
    // Resolve the owner once for all blobs and the final IPC request, including fallback files.
    const accountId = nativeAttachmentsAvailable() ? await activeNativeAccount() : undefined;
    assertCurrent();
    const groups = groupOutgoingAttachments(input.attachments);
    let captionPending = input.caption;
    let captionEntitiesPending = input.captionEntities;
    for (const group of groups) {
      const files = await Promise.all(group.map(async attachment => ({
        ...await this.preparePastedAttachment(attachment, accountId, assertCurrent),
        ...(input.sendingId ? { sendingId: input.sendingId } : {}),
      })));
      assertCurrent();
      const sent = await this.context.requestPreparedPastedFiles(
        input.chatId,
        files,
        captionPending,
        captionEntitiesPending,
        input.topicId,
        input.replyToMessageId,
        input.replyQuote
          ? { text: input.replyQuote.text, position: input.replyQuote.position }
          : undefined,
        input.disableNotification,
        accountId,
        input.discussionThreadId,
      ).catch(error => { assertCurrent(); throw classifySendError(error); });
      assertCurrent();
      if (!sent) return false;
      await input.onGroupAccepted?.(group);
      assertCurrent();
      captionPending = undefined;
      captionEntitiesPending = undefined;
    }
    return true;
  }

  async cancelFileUpload(chatId: string, messageId: string) {
    await this.context.request({
      "@type": "deleteMessages",
      chat_id: numericId(chatId),
      message_ids: [numericId(messageId)],
      revoke: true,
    });
  }

  private async formattedTextInput(text: string, entities?: MessageTextEntity[]) {
    const fallback = formattedTextObject(text, entities);
    const hasMarkdown = /(?:\*\*[^*]+\*\*|\*[^*\n]+\*|__[^_]+__|_[^_\n]+_|~~[^~]+~~|\|\|[^|]+\|\||`[^`]+`|^\s{0,3}(?:#{1,6}\s|>|[-+*]\s|\d+\.\s)|\[[^\]]+\]\([^)]+\)|\|[^\n]+\|)/m.test(text);
    if (!hasMarkdown) return fallback;
    try {
      const parsed = await this.context.request({
        "@type": "parseMarkdown",
        text: fallback,
      });
      return parsed["@type"] === "formattedText" && typeof parsed.text === "string"
        ? {
            "@type": "formattedText",
            text: parsed.text,
            entities: Array.isArray(parsed.entities) ? parsed.entities : [],
          }
        : fallback;
    } catch {
      return fallback;
    }
  }

  private preparePastedFile = async (file: File, accountId?: string): Promise<PreparedPastedFile> => {
    if (accountId !== undefined) {
      const blob = await persistNativeBlob(file, accountId);
      return { name: file.name, mimeType: file.type || "application/octet-stream", blobToken: blob.token };
    }
    return {
      name: file.name,
      mimeType: file.type || "application/octet-stream",
      dataBase64: encodeBytes(new Uint8Array(await file.arrayBuffer())),
    };
  };

  private preparePastedAttachment = async (
    attachment: SendFilesInput["attachments"][number],
    accountId: string | undefined,
    assertCurrent: () => void,
  ): Promise<PreparedPastedAttachment> => {
    const prepare = (file: File) => {
      assertCurrent();
      return this.preparePastedFile(file, accountId);
    };
    const file = attachment.kind === "photo"
      ? await prepareHighQualityPhoto(attachment.file)
      : attachment.file;
    return {
      ...await prepare(file),
      kind: attachment.kind,
      width: attachment.width,
      height: attachment.height,
      duration: attachment.duration,
      title: attachment.title,
      performer: attachment.performer,
      thumbnail: attachment.thumbnail
        ? await prepare(attachment.thumbnail)
        : undefined,
      fallback: file === attachment.file
        ? undefined
        : await prepare(attachment.file),
      hasSpoiler: attachment.hasSpoiler,
      showCaptionAboveMedia: attachment.showCaptionAboveMedia,
    };
  };
}
