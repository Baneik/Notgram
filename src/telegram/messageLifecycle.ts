import type { Message, MessagePermissions } from "./types";

// Regular edit, reply, pin and forward requests would target the underlying public message.
export const ephemeralPermissions = (message: Message, permissions: MessagePermissions): MessagePermissions => ({
  ...permissions,
  canEdit: false,
  canForward: false,
  canReply: false,
  canPin: false,
  canSave: message.canSave === true && permissions.canSave !== false,
});

export const messageExpired = (message: Pick<Message, "expiresAt">, now = Date.now()) =>
  message.expiresAt !== undefined && (!Number.isFinite(Date.parse(message.expiresAt)) || Date.parse(message.expiresAt) <= now);

export const messageCanBeCached = (message: Message) =>
  !message.isEphemeral && !message.isLocallyDeleted && !message.selfDestruct && !message.expiresAt &&
  message.canSave !== false && message.permissions?.canSave !== false;

export const messageCanBeSaved = (message: Message) =>
  (message.isEphemeral ? message.canSave === true : message.canSave !== false) &&
  message.permissions?.canSave !== false && !message.selfDestruct && !messageExpired(message);
