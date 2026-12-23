import { translate } from "../i18n";
import type { Message, QueuedOutgoingMessage } from "../telegram/types";

// Only an active drainer can prove that a persisted "sending" item has not reached the transport.
export const restoreOutbox = (items: readonly QueuedOutgoingMessage[], preparingId?: string) =>
  items.map((item): QueuedOutgoingMessage => {
    if (item.status !== "sending") return item;
    if (item.id === preparingId) return { ...item, status: "queued" };
    return { ...item, status: "failed", error: translate("发送中断，请先核对聊天记录再重试") };
  });

export const outboxCounts = (items: readonly QueuedOutgoingMessage[]) => {
  const counts = { queuedMessageCount: 0, failedQueuedMessageCount: 0, queuedAttachmentCount: 0, failedAttachmentCount: 0 };
  for (const item of items) {
    const attachments = item.attachments?.length ?? 0;
    if (item.status === "queued") {
      if (attachments) counts.queuedAttachmentCount += attachments;
      else counts.queuedMessageCount += 1;
    } else if (item.status === "failed") {
      if (attachments) counts.failedAttachmentCount += attachments;
      else counts.failedQueuedMessageCount += 1;
    }
  }
  return counts;
};

const OUTBOX_MESSAGE_PREFIX = "outbox:";

export const outboxMessageId = (itemId: string) => `${OUTBOX_MESSAGE_PREFIX}${itemId}`;

export const isOutboxMessageId = (messageId: string) =>
  messageId.startsWith(OUTBOX_MESSAGE_PREFIX);

export const outboxItemId = (messageId: string) =>
  isOutboxMessageId(messageId) ? messageId.slice(OUTBOX_MESSAGE_PREFIX.length) : undefined;

export const messageFromOutbox = (
  item: QueuedOutgoingMessage,
  currentUserId: string,
): Message => {
  const attachmentCount = item.attachments?.length ?? 0;
  const firstAttachment = item.attachments?.[0];
  const asset = item.emojiAsset;
  const totalBytes = item.attachments?.reduce((sum, attachment) => sum + attachment.size, 0) ?? 0;
  return {
    id: outboxMessageId(item.id),
    chatId: item.chatId,
    topicId: item.topicId,
    messageThreadId: item.discussionThreadId,
    senderId: currentUserId,
    outgoing: true,
    sentAt: item.createdAt,
    delivery: item.status === "failed" ? "failed" : "sending",
    canRetry: item.status === "failed",
    permissions: {
      canReply: false, canEdit: false, canForward: false,
      canDeleteOnlyForSelf: item.status !== "sending", canDeleteForAllUsers: false,
    },
    replyTo: item.replyToMessageId
      ? {
          kind: "message",
          chatId: item.chatId,
          messageId: item.replyToMessageId,
          quote: item.replyQuote?.text,
        }
      : undefined,
    content: asset
      ? {
          kind: "media",
          mediaType: asset.kind === "sticker" ? "sticker" : "animation",
          fileName: asset.fileName,
          stickerEmoji: asset.kind === "sticker" ? asset.emoji : undefined,
          sizeLabel: "",
          fileId: asset.fileId,
          remoteId: asset.remoteId,
          remoteUniqueId: asset.remoteUniqueId,
          stickerSetId: asset.stickerSetId,
          mimeType: asset.mimeType,
          localPath: asset.localPath,
          thumbnailPath: asset.previewPath,
          thumbnailFileId: asset.previewFileId,
          thumbnailRemoteId: asset.previewRemoteId,
          previewDataUrl: asset.previewDataUrl,
          width: asset.width ?? 512,
          height: asset.height ?? 512,
          duration: asset.duration,
          canDownload: false,
          isDownloaded: Boolean(asset.localPath),
        }
      : firstAttachment
      ? {
          kind: "file",
          fileName: attachmentCount > 1
            ? translate("{{value0}} 等 {{value1}} 个附件", { value0: firstAttachment.name, value1: attachmentCount })
            : firstAttachment.name,
          sizeLabel: totalBytes >= 1024 * 1024
            ? `${(totalBytes / (1024 * 1024)).toFixed(1)} MB`
            : `${Math.max(1, Math.ceil(totalBytes / 1024))} KB`,
          caption: item.caption,
          captionEntities: item.entities,
          mimeType: firstAttachment.mimeType,
          size: totalBytes,
          isUploading: item.status === "queued",
          canDownload: false,
          progress: 0,
        }
      : {
          kind: "text",
          text: item.text,
          ...(item.entities?.length ? { entities: item.entities } : {}),
        },
  };
};

export const messagesWithOutbox = (
  messages: Map<string, Message[]>,
  outbox: QueuedOutgoingMessage[],
  currentUserId: string,
) => {
  const itemIds = new Set(outbox.map((item) => item.id));
  const next = new Map<string, Message[]>();
  for (const [chatId, chatMessages] of messages) {
    next.set(chatId, chatMessages.filter((message) => {
      const itemId = outboxItemId(message.id);
      return itemId === undefined || itemIds.has(itemId);
    }));
  }
  for (const item of outbox) {
    const chatMessages = next.get(item.chatId) ?? [];
    const optimistic = messageFromOutbox(item, currentUserId);
    const index = chatMessages.findIndex((message) => message.id === optimistic.id);
    const updated = [...chatMessages];
    if (index >= 0) updated[index] = optimistic;
    else updated.push(optimistic);
    updated.sort((left, right) => Date.parse(left.sentAt) - Date.parse(right.sentAt));
    next.set(item.chatId, updated);
  }
  return next;
};
