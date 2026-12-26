export type ChatKind = "direct" | "group" | "channel" | "saved";
export type DeliveryState = "sending" | "sent" | "read" | "failed";
export type ConnectionStatus =
  | "connecting"
  | "recovering"
  | "syncing"
  | "online"
  | "waitingForNetwork"
  | "proxyError"
  | "offline";

export type AuthorizationState =
  | { kind: "preparing" }
  | { kind: "waitPhoneNumber" }
  | { kind: "waitCode"; phoneNumber?: string; codeLength?: number }
  | { kind: "waitPassword"; hint?: string }
  | { kind: "waitEmailAddress" }
  | { kind: "waitEmailCode"; emailPattern?: string; codeLength?: number }
  | { kind: "waitRegistration" }
  | { kind: "waitOtherDeviceConfirmation"; link: string }
  | { kind: "ready" }
  | { kind: "loggingOut" }
  | { kind: "closing" }
  | { kind: "closed" };

export interface Avatar {
  label: string;
  color: string;
  /** Built-in avatar treatment for chats without a user-provided photo. */
  icon?: "saved";
  imagePath?: string;
  fileId?: number;
  canDownload?: boolean;
  isDownloading?: boolean;
}

export interface ChatFolder {
  id: string;
  title: string;
  iconName: string;
}

export interface User {
  id: string;
  displayName: string;
  firstName?: string;
  lastName?: string;
  username?: string;
  phoneNumber?: string;
  isBot?: boolean;
  avatar: Avatar;
  presence: "online" | "offline" | "typing";
  lastSeenLabel?: string;
}

export type ProfileKind = "self" | "user" | "group" | "channel";
export type ProfileMemberRole = "owner" | "administrator" | "member";

export type ChatPermissionKey =
  | "canSendBasicMessages"
  | "canSendAudios"
  | "canSendDocuments"
  | "canSendPhotos"
  | "canSendVideos"
  | "canSendVideoNotes"
  | "canSendVoiceNotes"
  | "canSendPolls"
  | "canSendOtherMessages"
  | "canAddLinkPreviews"
  | "canReactToMessages"
  | "canEditTag"
  | "canChangeInfo"
  | "canInviteUsers"
  | "canPinMessages"
  | "canCreateTopics";

export type ChatPermissions = Record<ChatPermissionKey, boolean>;

export type ChatAdminRightKey =
  | "canManageChat"
  | "canChangeInfo"
  | "canPostMessages"
  | "canEditMessages"
  | "canDeleteMessages"
  | "canInviteUsers"
  | "canRestrictMembers"
  | "canPinMessages"
  | "canManageTopics"
  | "canPromoteMembers"
  | "canManageVideoChats"
  | "canPostStories"
  | "canEditStories"
  | "canDeleteStories"
  | "canManageDirectMessages"
  | "canManageTags"
  | "isAnonymous";

export type ChatAdminRights = Record<ChatAdminRightKey, boolean> & {
  /** Preserve the server value on edits without exposing a new grant in the UI. */
  canSendWelcomeMessages?: boolean;
};

export type ManagedMemberStatus = "owner" | "administrator" | "member" | "restricted" | "banned" | "left";

export interface ManagedChatMember extends ProfileMember {
  status: ManagedMemberStatus;
  adminRights?: ChatAdminRights;
  permissions?: ChatPermissions;
  untilDate?: number;
  customTitle?: string;
  canBeEdited?: boolean;
}

export type ManagedChatType = "basicGroup" | "supergroup" | "channel";

export interface ChatManagementCapabilities {
  chatType: ManagedChatType;
  status: ManagedMemberStatus;
  adminRights?: ChatAdminRights;
  canOpenManagement: boolean;
  canAddMembers: boolean;
  canPromoteMembers: boolean;
  canRestrictMembers: boolean;
  canManagePermissions: boolean;
  canManageSlowMode: boolean;
  canTransferOwnership: boolean;
  canManageInvites: boolean;
  canManageAllInvites: boolean;
  canViewEventLog: boolean;
  canChangeInfo: boolean;
  canManageTopics: boolean;
  canManageTags: boolean;
}

export interface OwnershipTransferAvailability {
  available: boolean;
  reason?: "passwordNeeded" | "passwordTooFresh" | "sessionTooFresh";
  retryAfter?: number;
}

export interface ChatManagement {
  chatId: string;
  members: ManagedChatMember[];
  memberCount?: number;
  administratorLabels?: Record<string, string>;
  permissions: ChatPermissions;
  slowModeDelay: number;
  capabilities: ChatManagementCapabilities;
  ownershipTransfer?: OwnershipTransferAvailability;
  memberOffset?: number;
  memberHasMore: boolean;
  settings?: ChatManagementSettings;
}

export interface ChatManagementSettings {
  description: string;
  username: string;
  historyAvailable: boolean;
  protectedContent: boolean;
  isForum: boolean;
  signMessages: boolean;
  showMessageSender: boolean;
  joinByRequest: boolean;
  hiddenMembers: boolean;
  aggressiveAntiSpam: boolean;
  canHideMembers: boolean;
  canToggleAntiSpam: boolean;
  linkedChatId?: string;
  administratorCount?: number;
  restrictedCount?: number;
  bannedCount?: number;
}

export type UpdateChatManagementInput = Partial<Pick<ChatManagementSettings,
  "description" | "username" | "historyAvailable" | "protectedContent" | "isForum" |
  "signMessages" | "showMessageSender" | "joinByRequest" | "hiddenMembers" | "aggressiveAntiSpam" | "linkedChatId"
>> & { title?: string; selectPhoto?: boolean; removePhoto?: boolean };

export type ManagedMemberFilter = "members" | "administrators" | "restricted" | "banned" | "bots";
export interface GetManagedMembersInput {
  chatId: string;
  filter: ManagedMemberFilter;
  query?: string;
  offset?: number;
}
export interface ManagedMemberPage {
  members: ManagedChatMember[];
  totalCount?: number;
  nextOffset: number;
  hasMore: boolean;
}

export type ChatMemberStatusInput =
  | { kind: "member" }
  | { kind: "left" }
  | { kind: "administrator"; rights: ChatAdminRights }
  | { kind: "restricted"; permissions: ChatPermissions; untilDate?: number }
  | { kind: "banned"; untilDate?: number };

export interface SetChatMemberStatusInput {
  chatId: string;
  userId: string;
  status: ChatMemberStatusInput;
}

export interface ChatEventLogFilters {
  messageEdits: boolean;
  messageDeletions: boolean;
  messagePins: boolean;
  memberJoins: boolean;
  memberLeaves: boolean;
  memberInvites: boolean;
  memberPromotions: boolean;
  memberRestrictions: boolean;
  memberTagChanges: boolean;
  infoChanges: boolean;
  settingChanges: boolean;
  inviteLinkChanges: boolean;
  videoChatChanges: boolean;
  forumChanges: boolean;
  subscriptionExtensions: boolean;
}

export interface ChatEvent {
  id: string;
  date: string;
  actor?: User;
  summary: string;
  kind: string;
}

export interface ChatEventPage {
  events: ChatEvent[];
  nextEventId?: string;
  hasMore: boolean;
}

export interface ChatEventLogInput {
  chatId: string;
  query?: string;
  fromEventId?: string;
  limit?: number;
  filters?: ChatEventLogFilters;
}

export interface ChatInviteLink {
  inviteLink: string;
  name: string;
  creatorUserId?: string;
  createdAt: string;
  editedAt?: string;
  expiresAt?: string;
  memberLimit: number;
  memberCount: number;
  expiredMemberCount: number;
  pendingJoinRequestCount: number;
  createsJoinRequest: boolean;
  isPrimary: boolean;
  isRevoked: boolean;
  subscriptionStars?: number;
  subscriptionPeriod?: number;
}

export interface ChatInviteLinkPage {
  links: ChatInviteLink[];
  hasMore: boolean;
  nextOffsetDate?: number;
  nextOffsetLink?: string;
}

export interface ChatInviteCreator {
  user: User;
  activeCount: number;
  revokedCount: number;
}

export interface CreateChatInviteLinkInput {
  chatId: string;
  name: string;
  expirationDate?: number;
  memberLimit?: number;
  createsJoinRequest?: boolean;
  subscriptionStars?: number;
}

export interface GetChatInviteLinksInput {
  chatId: string;
  creatorUserId?: string;
  revoked?: boolean;
  offsetDate?: number;
  offsetLink?: string;
  limit?: number;
}

export interface ChatJoinRequest {
  user: User;
  date: string;
  bio?: string;
  inviteLink?: string;
}

export interface ChatJoinRequestPage {
  requests: ChatJoinRequest[];
  totalCount: number;
  hasMore: boolean;
  nextOffsetUserId?: string;
  nextOffsetDate?: number;
}

export interface GetChatJoinRequestsInput {
  chatId: string;
  inviteLink?: string;
  query?: string;
  offsetUserId?: string;
  offsetDate?: number;
  limit?: number;
}

export interface BotCommandSuggestion {
  botUserId: string;
  botUsername: string;
  command: string;
  description: string;
}

export type MessageInlineKeyboardButton = {
  text: string;
  style: "default" | "primary" | "danger" | "success";
} & (
  | { kind: "callback"; data: string }
  | { kind: "url"; url: string }
  | { kind: "webApp"; url: string }
  | { kind: "user"; userId: string }
  | { kind: "copyText"; copyText: string }
  | { kind: "unsupported" }
);

export interface MessageInlineKeyboard {
  kind: "inlineKeyboard";
  rows: MessageInlineKeyboardButton[][];
}

export interface CallbackQueryAnswer {
  text?: string;
  showAlert: boolean;
  url?: string;
}

export interface InlineQueryResult {
  id: string;
  kind: "article" | "photo" | "video" | "file";
  title: string;
  description?: string;
  messageText: string;
  thumbnailUrl?: string;
  fileName?: string;
}

export interface InlineQueryResultPage {
  botUserId: string;
  queryId: string;
  results: InlineQueryResult[];
  nextOffset?: string;
  hasMore: boolean;
}

export interface BlockedSender {
  id: string;
  kind: "user" | "chat";
  title: string;
  avatar: Avatar;
  blockedAt?: string;
}

export interface ReportOption {
  id: string;
  title: string;
}

/** Every reportChat response is a step, and only `ok` confirms submission. */
export type ChatReportResult =
  | { kind: "options"; title: string; options: ReportOption[] }
  | { kind: "text"; optionId: string; isOptional: boolean }
  | { kind: "messages" }
  | { kind: "ok" };

export interface ReportChatInput {
  chatId: string;
  messageIds: string[];
  optionId: string;
  text?: string;
}

export interface DeviceSession {
  id: string;
  isCurrent: boolean;
  isPasswordPending: boolean;
  isUnconfirmed: boolean;
  canAcceptSecretChats: boolean;
  canAcceptCalls: boolean;
  applicationName: string;
  applicationVersion: string;
  deviceModel: string;
  platform: string;
  systemVersion: string;
  loggedInAt: string;
  lastActiveAt: string;
  ipAddress?: string;
  location?: string;
}

export type PrivacySettingKey = "showStatus" | "showPhoneNumber" | "showProfilePhoto" | "allowCalls" | "allowChatInvites" | "allowSecretChats";
export type PrivacyRuleKind = "allowAll" | "allowContacts" | "allowUsers" | "restrictAll" | "restrictContacts" | "restrictUsers";
export interface PrivacyRule { kind: PrivacyRuleKind; userIds?: string[]; }

export type JoinChatInput = { chatId: string } | { inviteLink: string };
export type JoinChatResult = { kind: "joined"; chatId: string } | { kind: "requested" };

export interface ChatInvitePreview {
  inviteLink: string;
  chatId?: string;
  kind: "group" | "channel";
  title: string;
  avatar: Avatar;
  description: string;
  memberCount: number;
  createsJoinRequest: boolean;
  requiresSubscription: boolean;
}

export type TelegramLinkTarget =
  | { kind: "chatInvite"; preview: ChatInvitePreview }
  | { kind: "stickerSet"; stickerSet: StickerSet }
  | { chatId: string; messageId?: string }
  | { kind: "user"; userId: string }
  | {
      kind: "botStart";
      chatId: string;
      botUserId: string;
      parameter: string;
      autostart: boolean;
    }
  | { kind: "unsupported"; reason: string; linkType?: string };

export interface ProfileMember {
  user: User;
  role: ProfileMemberRole;
}

export interface ChatProfileMembersPage {
  members: ProfileMember[];
  offset: number;
  hasMore: boolean;
}

export interface ChatProfile {
  id: string;
  kind: ProfileKind;
  chatId?: string;
  userId?: string;
  isBot?: boolean;
  title: string;
  avatar: Avatar;
  statusLabel: string;
  bio?: string;
  bioEntities?: MessageTextEntity[];
  firstName?: string;
  lastName?: string;
  username?: string;
  phoneNumber?: string;
  dataCenterId?: number;
  dataCenterLocation?: string;
  memberCount?: number;
  members: ProfileMember[];
  canViewMembers: boolean;
  memberOffset?: number;
  memberHasMore?: boolean;
  groupInCommonCount?: number;
  groupsInCommon?: Chat[];
  profilePhotos?: ProfilePhoto[];
  profileAudioCount?: number;
  profileAudios?: ProfileAudio[];
}

export interface UpdateCurrentUserProfileInput {
  firstName: string;
  lastName: string;
  username: string;
  bio: string;
}

export interface TelegramAccount {
  id: string;
  userId: string;
  displayName: string;
  avatar: Avatar;
}

export interface TelegramAccountState {
  activeAccountId: string;
  accounts: TelegramAccount[];
}

export type EmojiPickerAssetKind = "sticker" | "animation";

export interface EmojiPickerAsset {
  id: string;
  kind: EmojiPickerAssetKind;
  fileId: number;
  remoteId?: string;
  remoteUniqueId?: string;
  stickerSetId?: string;
  previewFileId?: number;
  previewRemoteId?: string;
  emoji?: string;
  fileName: string;
  mimeType?: string;
  previewMimeType?: string;
  localPath?: string;
  previewPath?: string;
  previewDataUrl?: string;
  width?: number;
  height?: number;
  duration?: number;
}

export type StickerPreviewTarget = Partial<Pick<EmojiPickerAsset, "fileId" | "remoteId" | "remoteUniqueId">>;

export interface StickerSetSummary {
  id: string;
  title: string;
  name: string;
  size: number;
  covers: EmojiPickerAsset[];
  isInstalled?: boolean;
  isArchived?: boolean;
}

export interface StickerSet extends StickerSetSummary {
  stickers: EmojiPickerAsset[];
}

export type StickerExportTarget =
  | { kind: "sticker"; sticker: EmojiPickerAsset }
  | { kind: "set"; stickerSetId: string };

export type StickerExportResult = "saved" | "cancelled" | "failed";

export interface EmojiPickerCatalog {
  recentStickers: EmojiPickerAsset[];
  stickerSets: StickerSetSummary[];
  savedAnimations: EmojiPickerAsset[];
}

export interface Chat {
  previewCacheable?: boolean;
  previewExpiresAt?: string;
  id: string;
  kind: ChatKind;
  isForum?: boolean;
  /** Current member's server-reported ability to pin messages in this chat. */
  canPinMessages?: boolean;
  canCreateTopics?: boolean;
  management?: ChatManagementCapabilities;
  /** Server capabilities; missing values must not authorize destructive actions. */
  canDeleteForSelf?: boolean;
  canDeleteForAllUsers?: boolean;
  isMember?: boolean;
  isBanned?: boolean;
  joinByRequest?: boolean;
  canSendMessages?: boolean;
  isBlocked?: boolean;
  folderIds: string[];
  /** Visible TDLib positions, distinct from retained list membership. */
  visibleFolderIds?: string[];
  title: string;
  avatar: Avatar;
  peerId?: string;
  memberCount?: number;
  activeUserCount?: number;
  preview: string;
  previewSenderId?: string;
  updatedAt: string;
  unreadCount: number;
  unreadMentionCount: number;
  unreadReactionCount?: number;
  lastReadInboxMessageId?: string;
  pinned: boolean;
  pinnedFolderIds?: string[];
  listOrderByFolder?: Record<string, string>;
  muted: boolean;
  messageAutoDeleteTime?: number;
}

export type NewChatKind = "basicGroup" | "supergroup" | "channel";
export type ChatPermissionTemplate = "open" | "restricted";

export interface CreateChatInput {
  kind: NewChatKind;
  title: string;
  description?: string;
  memberUserIds: string[];
  isPublic?: boolean;
  username?: string;
  historyAvailable?: boolean;
  permissionTemplate?: ChatPermissionTemplate;
  selectPhoto?: boolean;
}

export interface MessageReplyQuote {
  text: string;
  position: number;
  /**
   * Formatting that belongs to the selected slice of the source message.
   * Telegram requires the formatting supported by text quotes to be kept.
   */
  entities?: MessageTextEntity[];
}

export interface ChatDraft {
  chatId: string;
  topicId?: string;
  /** Local composer identity, e.g. a channel post's discussion draft. */
  localKey?: string;
  text: string;
  entities?: MessageTextEntity[];
  replyToMessageId?: string;
  replyQuote?: MessageReplyQuote;
  updatedAt: string;
  pending?: boolean;
}

export type AttachmentSendMode = "media" | "file";

export interface LocalAttachmentDraft {
  draftKey: string;
  chatId: string;
  batchId: string;
  attachments: QueuedOutgoingAttachment[];
  mode: AttachmentSendMode;
  hasSpoiler: boolean;
  muteVideos: boolean;
  updatedAt: string;
}

export type MessageTextEntityKind =
  | "bold"
  | "italic"
  | "underline"
  | "strikethrough"
  | "spoiler"
  | "customEmoji"
  | "dateTime"
  | "code"
  | "pre"
  | "blockquote"
  | "hashtag"
  | "mention"
  | "mentionName"
  | "url"
  | "textUrl"
  | "email"
  | "phone";

export interface MessageDateTimeFormatting {
  unixTime: number;
  mode: "relative" | "absolute" | "original";
  timePrecision?: "none" | "short" | "long";
  datePrecision?: "none" | "short" | "long";
  showDayOfWeek?: boolean;
}

export interface MessageTextEntity {
  offset: number;
  length: number;
  kind: MessageTextEntityKind;
  href?: string;
  language?: string;
  customEmojiId?: string;
  userId?: string;
  dateTime?: MessageDateTimeFormatting;
}

export interface MessageRichTextRun {
  text: string;
  bold?: true;
  italic?: true;
  underline?: true;
  strikethrough?: true;
  spoiler?: true;
  code?: true;
  subscript?: true;
  superscript?: true;
  marked?: true;
  href?: string;
  anchor?: { kind: "anchor" | "reference"; name: string };
  linkTarget?: { kind: "anchor" | "reference"; name: string };
  semantic?: "hashtag" | "cashtag" | "bankCard" | "botCommand";
  customEmojiId?: string;
  mathematicalExpression?: string;
  dateTime?: MessageDateTimeFormatting;
}

export interface MessageRichListItem {
  blocks: MessageRichBlock[];
  label?: string;
  hasCheckbox: boolean;
  checked: boolean;
  value?: number;
  type?: "a" | "A" | "i" | "I" | "1";
}

export interface MessageRichTableCell {
  text: MessageRichTextRun[];
  header: boolean;
  colspan: number;
  rowspan: number;
  visible: boolean;
  align: "left" | "center" | "right";
  valign: "top" | "middle" | "bottom";
}

export interface MessageRichCaption {
  text: MessageRichTextRun[];
  credit?: MessageRichTextRun[];
}

export interface MessageRichMedia {
  mediaType: "photo" | "video" | "audio" | "voice" | "animation";
  fileName: string;
  title?: string;
  performer?: string;
  waveform?: string;
  sizeLabel: string;
  mimeType?: string;
  fileId?: number;
  remoteId?: string;
  remoteUniqueId?: string;
  size?: number;
  localPath?: string;
  thumbnailPath?: string;
  thumbnailFileId?: number;
  thumbnailRemoteId?: string;
  thumbnailRemoteUniqueId?: string;
  thumbnailCanDownload?: boolean;
  thumbnailIsDownloading?: boolean;
  canDownload?: boolean;
  isDownloading?: boolean;
  isDownloaded?: boolean;
  downloadedSize?: number;
  progress?: number;
  previewDataUrl?: string;
  width?: number;
  height?: number;
  duration?: number;
  supportsStreaming?: boolean;
  hasSpoiler: boolean;
  autoplay: boolean;
  loop: boolean;
  caption?: MessageRichCaption;
  url?: string;
}

export interface MessagePollOption {
  id: string;
  position: number;
  text: string;
  entities?: MessageTextEntity[];
  voterCount: number;
  votePercentage: number;
  chosen: boolean;
  beingChosen: boolean;
  correct: boolean;
}

export interface MessagePollContent {
  kind: "poll";
  pollId: string;
  question: string;
  questionEntities?: MessageTextEntity[];
  options: MessagePollOption[];
  totalVoterCount: number;
  type: "regular" | "quiz";
  allowsMultipleAnswers: boolean;
  allowsRevoting: boolean;
  isAnonymous: boolean;
  isClosed: boolean;
  canSeeResults: boolean;
  restrictionReason?: string;
  explanation?: string;
  explanationEntities?: MessageTextEntity[];
}

export type MessageRichBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: MessageRichTextRun[] }
  | { kind: "paragraph"; text: MessageRichTextRun[] }
  | { kind: "preformatted"; text: MessageRichTextRun[]; language?: string }
  | { kind: "footer"; text: MessageRichTextRun[] }
  | { kind: "thinking"; text: MessageRichTextRun[] }
  | { kind: "mathematicalExpression"; expression: string }
  | { kind: "anchor"; name: string }
  | { kind: "list"; ordered: boolean; items: MessageRichListItem[] }
  | {
      kind: "quote";
      blocks: MessageRichBlock[];
      credit?: MessageRichTextRun[];
      pull: boolean;
    }
  | { kind: "details"; summary: MessageRichTextRun[]; blocks: MessageRichBlock[]; open: boolean }
  | {
      kind: "table";
      caption?: MessageRichTextRun[];
      rows: MessageRichTableCell[][];
      bordered: boolean;
      striped: boolean;
    }
  | { kind: "media"; media: MessageRichMedia }
  | {
      kind: "collection";
      layout: "collage" | "slideshow";
      blocks: MessageRichBlock[];
      caption?: MessageRichCaption;
    }
  | {
      kind: "map";
      latitude: number;
      longitude: number;
      horizontalAccuracy?: number;
      zoom: number;
      width: number;
      height: number;
      caption?: MessageRichCaption;
    }
  | { kind: "divider" };

interface TransferableMessageContent {
  fileName: string;
  /** Image documents keep document naming even when rendered as photos. */
  isDocument?: boolean;
  fileNameIsGenerated?: boolean;
  stickerEmoji?: string;
  title?: string;
  performer?: string;
  waveform?: string;
  sizeLabel: string;
  stickerSetId?: string;
  caption?: string;
  captionEntities?: MessageTextEntity[];
  showCaptionAboveMedia?: boolean;
  mimeType?: string;
  fileId?: number;
  /** TDLib identities that survive a runtime restart; fileId does not. */
  remoteId?: string;
  remoteUniqueId?: string;
  dataCenterId?: number;
  size?: number;
  localPath?: string;
  thumbnailPath?: string;
  thumbnailFileId?: number;
  thumbnailRemoteId?: string;
  thumbnailRemoteUniqueId?: string;
  thumbnailCanDownload?: boolean;
  thumbnailIsDownloading?: boolean;
  canDownload?: boolean;
  isDownloading?: boolean;
  isDownloaded?: boolean;
  isUploading?: boolean;
  downloadedSize?: number;
  uploadedSize?: number;
  progress?: number;
  width?: number;
  height?: number;
  duration?: number;
  supportsStreaming?: boolean;
  hasSpoiler?: boolean;
}

export type MessageTextMediaPreview =
  | { type: "contact" | "location" | "liveLocation" | "story" }
  | { type: "venue" | "game" | "invoice" | "checklist" | "paidMedia"; title?: string }
  | { type: "dice"; emoji: string };

export type MessageContent =
  | { kind: "text"; text: string; entities?: MessageTextEntity[]; mediaPreview?: MessageTextMediaPreview }
  | {
      kind: "rich";
      blocks: MessageRichBlock[];
      text: string;
      isRtl: boolean;
      isFull: boolean;
    }
  | { kind: "service"; text: string; memberUserIds?: string[]; event?: import("./serviceMessageTypes").ServiceMessageEvent }
  | MessagePollContent
  | { kind: "unsupported"; type: string; text: string }
  | ({ kind: "file" } & TransferableMessageContent)
  | ({
      kind: "media";
      mediaType: "photo" | "video" | "videoNote" | "audio" | "voice" | "animation" | "sticker";
      previewDataUrl?: string;
    } & TransferableMessageContent);

export interface ProfilePhoto {
  id: string;
  addedAt?: string;
  content: Extract<MessageContent, { kind: "media" }> & { mediaType: "photo" };
}

export interface ProfileAudio {
  id: string;
  title?: string;
  performer?: string;
  content: Extract<MessageContent, { kind: "media" }> & { mediaType: "audio" };
}

export type MessageOrigin =
  | { kind: "user"; userId: string }
  | { kind: "hiddenUser"; senderName: string }
  | { kind: "chat"; chatId: string; authorSignature?: string }
  | { kind: "channel"; chatId: string; messageId?: string; authorSignature?: string };

export type MessageReplyTarget =
  | {
      kind: "message";
      chatId?: string;
      messageId?: string;
      senderId?: string;
      quote?: string;
      origin?: MessageOrigin;
      sentAt?: string;
      content?: MessageContent;
      outgoing?: boolean;
    }
  | { kind: "story"; chatId: string; storyId: number };

export interface MessageForwardSource {
  chatId?: string;
  messageId?: string;
  senderId?: string;
  senderName?: string;
  sentAt?: string;
  outgoing: boolean;
}

export interface MessageForwardInfo {
  origin?: MessageOrigin;
  sentAt?: string;
  source?: MessageForwardSource;
  publicServiceAnnouncementType?: string;
}

export type MessageReactionType =
  | { kind: "emoji"; emoji: string }
  | { kind: "customEmoji"; customEmojiId: string }
  | { kind: "paid" };

export interface MessageReaction {
  type: MessageReactionType;
  totalCount: number;
  chosen: boolean;
  recentSenderIds: string[];
}

export interface MessageReactionSender {
  senderId: string;
  type: MessageReactionType;
  outgoing: boolean;
  addedAt?: string;
}

export interface UnreadMessageReaction {
  senderId?: string;
  type: MessageReactionType;
}

export interface MessageReactionSenderPage {
  totalCount: number;
  senders: MessageReactionSender[];
  nextOffset?: string;
}

export interface MessageInteraction {
  viewCount: number;
  forwardCount: number;
  replyCount: number;
  reactions: MessageReaction[];
  canGetAddedReactions?: boolean;
  /** Whether this channel post has a linked discussion group, even when it has no replies yet. */
  hasDiscussion?: boolean;
}

export interface MessageThread {
  chatId: string;
  messageId: string;
  messages: Message[];
}

export type MessageThreadReference = Pick<MessageThread, "chatId" | "messageId">;

export interface MessageThreadHistoryPage {
  messages: Message[];
  nextFromMessageId?: string;
  hasMore: boolean;
}

export interface LoadedMessageThread extends MessageThreadHistoryPage, MessageThreadReference {
  error?: boolean;
}

export interface MessagePermissions {
  canSave?: boolean;
  canReport?: boolean;
  canReply: boolean;
  canEdit: boolean;
  canDeleteOnlyForSelf: boolean;
  canDeleteForAllUsers: boolean;
  canForward: boolean;
  canPin?: boolean;
}

export interface MessageSendFailure {
  code?: number;
  message?: string;
  needAnotherReplyQuote?: boolean;
  needDropReply?: boolean;
  needAnotherSender?: boolean;
  requiredPaidMessageStarCount?: string;
  retryAfter?: number;
}

export interface Message {
  /** Transient TDLib correlation for the local send presentation. */
  sendingId?: number;
  /** A private message or a per-user replacement of the original content. */
  isEphemeral?: boolean;
  canSave?: boolean;
  selfDestruct?: boolean;
  expiresAt?: string;
  id: string;
  renderKey?: string;
  chatId: string;
  topicId?: string;
  /** Resolved linked discussion root for a channel post. */
  discussionThread?: MessageThreadReference;
  /** Non-forum thread identity; never pass this int53 to a forum int32 API. */
  messageThreadId?: string;
  mediaAlbumId?: string;
  senderId: string;
  senderTag?: string;
  authorSignature?: string;
  isChannelPost?: boolean;
  outgoing: boolean;
  sentAt: string;
  delivery: DeliveryState;
  canRetry?: boolean;
  sendFailure?: MessageSendFailure;
  editedAt?: string;
  replyTo?: MessageReplyTarget;
  forwardInfo?: MessageForwardInfo;
  interaction?: MessageInteraction;
  isPinned?: boolean;
  permissions?: MessagePermissions;
  isRemoving?: boolean;
  /** A local-only copy retained after a remote permanent deletion. */
  isLocallyDeleted?: boolean;
  locallyDeletedAt?: string;
  isPending?: boolean;
  containsUnreadMention?: boolean;
  containsUnreadReaction?: boolean;
  unreadReactions?: UnreadMessageReaction[];
  replyMarkup?: MessageInlineKeyboard;
  content: MessageContent;
}

export interface AdvertisementSponsor {
  url: string;
  info?: string;
  avatar: Avatar;
}

/** A TDLib sponsored message is not an ordinary history message. */
export interface SponsoredMessage {
  id: string;
  chatId: string;
  isRecommended: boolean;
  canBeReported: boolean;
  sponsor: AdvertisementSponsor;
  title: string;
  buttonText: string;
  accentColorId: number;
  backgroundCustomEmojiId?: string;
  additionalInfo?: string;
  content: MessageContent;
}

export interface ChatSponsoredMessages {
  messages: SponsoredMessage[];
  messagesBetween: number;
}

export interface TelegramSnapshot {
  currentUserId: string;
  authorization: AuthorizationState;
  users: User[];
  folders: ChatFolder[];
  chats: Chat[];
  messages: Message[];
  drafts?: ChatDraft[];
}

export type LocalUnsentState = Pick<CachedTelegramSnapshot, "currentUserId" | "savedAt" | "drafts" | "localAttachmentDrafts" | "outbox">;

export interface CachedTelegramSnapshot {
  emojiPickerCatalog?: EmojiPickerCatalog;
  emojiPickerSets?: StickerSet[];
  emojiPickerPreviews?: Array<{ key: string; dataUrl: string }>;
  accountId?: string;
  version: 1 | 2 | 3 | 4;
  savedAt: string;
  currentUserId: string;
  users: User[];
  folders: ChatFolder[];
  chats: Chat[];
  messages: Message[];
  locallyDeletedMessages?: Message[];
  drafts?: ChatDraft[];
  localAttachmentDrafts?: LocalAttachmentDraft[];
  outbox?: QueuedOutgoingMessage[];
  activeChatId?: string;
  chatFilter?: string;
  profiles?: ChatProfile[];
  forumTopics?: Array<{ chatId: string; topics: ForumTopic[] }>;
  lastForumTopicIds?: Array<{ chatId: string; topicId: string }>;
  /** Optional membership only; old snapshots do not claim contiguous coverage. */
  historyContexts?: CachedHistoryContext[];
}

export interface CachedHistoryContext {
  chatId: string;
  topicId?: string;
  targetId: string;
  messageIds: string[];
}

export interface SendTarget {
  chatId: string;
  topicId?: string;
  /** Non-forum thread root, independent of the immediate reply and forum topic. */
  discussionThreadId?: string;
}

export interface QueuedOutgoingMessage extends SendTarget {
  id: string;
  clearDraft?: boolean;
  text: string;
  entities?: MessageTextEntity[];
  replyToMessageId?: string;
  replyQuote?: MessageReplyQuote;
  createdAt: string;
  status: "queued" | "sending" | "failed";
  acceptedAttachmentIds?: string[];
  retryAt?: number;
  retryAttempt?: number;
  kind?: "text" | "attachments" | "emoji";
  emojiAsset?: EmojiPickerAsset;
  caption?: string;
  attachments?: QueuedOutgoingAttachment[];
  error?: string;
  disableNotification?: boolean;
}

export interface QueuedOutgoingAttachment {
  storageId: string;
  name: string;
  mimeType: string;
  size: number;
  lastModified: number;
  fingerprint: string;
  kind: OutgoingAttachmentKind;
  width?: number;
  height?: number;
  duration?: number;
  title?: string;
  performer?: string;
  thumbnailStorageId?: string;
  hasSpoiler?: boolean;
  showCaptionAboveMedia?: boolean;
}

export type MessageFileState = Pick<TransferableMessageContent,
  "remoteId" | "remoteUniqueId" | "localPath" | "isDownloaded" | "isDownloading" | "canDownload" | "downloadedSize" | "progress" | "size" | "sizeLabel"
> & { fileId: number };

export type TelegramEvent =
  | { type: "emoji.catalogChanged"; section?: "stickers" | "animations"; installedStickerSetIds?: string[] }
  | { type: "stickerSet.updated"; stickerSet: StickerSet }
  | { type: "file.updated"; file: MessageFileState }
  | { type: "authorization.changed"; state: AuthorizationState }
  | { type: "connection.changed"; status: ConnectionStatus }
  | { type: "sync.required" }
  | { type: "proxy.settingsChanged" }
  | { type: "currentUser.changed"; userId: string }
  | { type: "message.upsert"; message: Message; animateEntrance?: boolean; cacheRelevant?: boolean }
  | { type: "message.replace"; oldMessageId: string; message: Message }
  | { type: "messages.upserted"; messages: Message[]; cacheRelevant?: boolean }
  | {
      type: "message.remove";
      chatId: string;
      messageId: string;
      immediate?: boolean;
      permanent?: boolean;
      fromCache?: boolean;
      preservedMessage?: Message;
      source?: "local" | "remote";
    }
  | { type: "folders.replaced"; folders: ChatFolder[] }
  | { type: "chat.migrated"; fromChatId: string; toChatId: string }
  | { type: "chats.upserted"; chats: Chat[]; initialSyncComplete?: boolean }
  | { type: "users.upserted"; users: User[] }
  | { type: "chat.upsert"; chat: Chat; cacheRelevant?: boolean }
  | { type: "chat.historyDeleted"; chatId: string; lastMessageId?: string }
  | { type: "drafts.replaced"; drafts: ChatDraft[]; chatIds: string[] }
  | { type: "chat.draftChanged"; chatId: string; topicId?: string; draft?: ChatDraft }
  | { type: "chat.typingChanged"; chatId: string; senderId: string; typing: boolean }
  | {
      type: "forumTopics.changed";
      chatId: string;
      source?: "local" | "remote";
      topic?: Pick<ForumTopic, "id"> & Partial<Pick<
        ForumTopic,
        | "id"
        | "muted"
        | "useDefaultMuteFor"
        | "lastReadInboxMessageId"
        | "unreadCount"
        | "lastReadOutboxMessageId"
        | "unreadMentionCount"
        | "unreadReactionCount"
      >>;
    }
  | { type: "user.upsert"; user: User; cacheRelevant?: boolean }
  | { type: "sync.error"; message: string; fatal?: boolean };

interface SendScope {
  /** Workspace lifetime only. Never persist it or include it in TDLib payloads. */
  signal?: AbortSignal;
}

export interface SendMessageInput extends SendScope, SendTarget {
  sendingId?: number;
  text: string;
  entities?: MessageTextEntity[];
  replyToMessageId?: string;
  replyQuote?: MessageReplyQuote;
  clearDraft?: boolean;
  disableNotification?: boolean;
}

export interface SendEmojiAssetInput extends SendScope, SendTarget {
  sendingId?: number;
  asset: EmojiPickerAsset;
  replyToMessageId?: string;
  replyQuote?: MessageReplyQuote;
  disableNotification?: boolean;
}

export interface EditMessageInput {
  chatId: string;
  messageId: string;
  text: string;
  entities?: MessageTextEntity[];
  contentType?: "text" | "caption";
  showCaptionAboveMedia?: boolean;
}

export interface DeleteMessageInput {
  chatId: string;
  messageId: string;
  revoke: boolean;
}

export interface ForwardMessagesInput extends SendScope {
  fromChatId: string;
  toChatId: string;
  toTopicId?: string;
  messageIds: string[];
}

export interface ForwardMessagesResult {
  forwardedCount: number;
  failedMessageIds: string[];
}

export interface SetChatDraftInput {
  chatId: string;
  topicId?: string;
  text: string;
  entities?: MessageTextEntity[];
  replyToMessageId?: string;
  replyQuote?: MessageReplyQuote;
}

export interface SetMessageReactionInput {
  chatId: string;
  messageId: string;
  emoji: string;
  chosen: boolean;
}

export interface GetMessageReactionSendersInput {
  chatId: string;
  messageId: string;
  type: MessageReactionType;
  offset?: string;
  limit?: number;
}

export interface SetPollAnswerInput {
  chatId: string;
  messageId: string;
  optionPositions: number[];
}

export interface PinMessageInput {
  chatId: string;
  messageId: string;
  disableNotification: boolean;
  onlyForSelf: boolean;
}

export interface SetChatMessageAutoDeleteTimeInput {
  chatId: string;
  messageAutoDeleteTime: number;
}

export interface SendFileInput extends SendScope {
  chatId: string;
  topicId?: string;
  file?: File;
}

export type OutgoingAttachmentKind = "photo" | "video" | "audio" | "animation" | "document";

export interface OutgoingAttachment {
  file: File;
  kind: OutgoingAttachmentKind;
  width?: number;
  height?: number;
  duration?: number;
  title?: string;
  performer?: string;
  thumbnail?: File;
  hasSpoiler?: boolean;
  showCaptionAboveMedia?: boolean;
}

export interface SendFilesInput extends SendScope, SendTarget {
  sendingId?: number;
  onGroupAccepted?: (attachments: OutgoingAttachment[]) => Promise<void>;
  attachments: OutgoingAttachment[];
  caption?: string;
  captionEntities?: MessageTextEntity[];
  replyToMessageId?: string;
  replyQuote?: MessageReplyQuote;
  disableNotification?: boolean;
}

export const TELEGRAM_ALBUM_MAX_ITEMS = 10;

export interface StreamFileInput {
  fileId: number;
  size: number;
  mimeType?: string;
}

/** An explicit cursor belongs to the caller's window, never to another reader. */
export interface HistoryPageRequest {
  purpose: "refresh" | "older" | "newer";
  fromMessageId?: string;
  /** A cold head may return a useful short batch and leave the rest for scrolling. */
  minimumCount?: number;
}

export interface ChatHistoryPage {
  loadedCount: number;
  hasMore: boolean;
  messageIds: string[];
  /** Messages from this page, committed with the history cursor by the store. */
  messages?: Message[];
  /** TDLib has not advanced yet; retry without declaring history exhausted. */
  stalled?: boolean;
  nextFromMessageId?: string;
}

export interface SendMediaCopyInput extends SendScope {
  chatId: string;
  topicId?: string;
  content: Extract<MessageContent, { kind: "media" | "file" }>;
}

export interface ForumTopic {
  id: string;
  chatId: string;
  name: string;
  iconColor: number;
  iconCustomEmojiId?: string;
  createdAt: string;
  isGeneral: boolean;
  isOutgoing: boolean;
  isClosed: boolean;
  isHidden: boolean;
  isPinned: boolean;
  unreadCount: number;
  unreadMentionCount: number;
  unreadReactionCount: number;
  lastReadInboxMessageId?: string;
  lastReadOutboxMessageId?: string;
  lastMessage?: Message;
  order: string;
  muted: boolean;
  /** Whether this topic inherits mute state from its forum chat. */
  useDefaultMuteFor?: boolean;
  draft?: ChatDraft;
}

/** Virtual forum scope used by the UI to show every message in the group. */
export const FORUM_ALL_TOPIC_ID = "__all__";

export interface ForumTopicPage {
  topics: ForumTopic[];
  totalCount?: number;
  nextOffsetDate?: number;
  nextOffsetMessageId?: string;
  nextOffsetTopicId?: string;
  hasMore: boolean;
}

export interface GetForumTopicsInput {
  chatId: string;
  query?: string;
  offsetDate?: number;
  offsetMessageId?: string;
  offsetTopicId?: string;
  limit?: number;
}

export interface CreateForumTopicInput {
  chatId: string;
  name: string;
  iconColor?: number;
}

export interface ChatListPage {
  loadedCount: number;
  hasMore: boolean;
}

export type ChatMessageSearchFilter =
  | "all"
  | "animation"
  | "audio"
  | "document"
  | "photo"
  | "poll"
  | "video"
  | "voiceNote"
  | "photoAndVideo"
  | "url"
  | "chatPhoto"
  | "videoNote"
  | "voiceAndVideoNote"
  | "mention"
  | "unreadMention"
  | "unreadReaction"
  | "unreadPollVote"
  | "failedToSend"
  | "pinned";

export interface ChatMessageSearchInput {
  chatId: string;
  topicId?: string;
  query?: string;
  senderId?: string;
  filter?: ChatMessageSearchFilter;
  fromMessageId?: string;
  minDate?: number;
  maxDate?: number;
  limit?: number;
}

export interface ChatMessageSearchPage {
  messages: Message[];
  totalCount?: number;
  nextFromMessageId?: string;
  hasMore: boolean;
}

export type GlobalSearchFilter = "all" | "message" | "media" | "file" | "link";

export interface GlobalSearchInput {
  query: string;
  filter: GlobalSearchFilter;
  offset?: string;
  limit?: number;
}

export interface GlobalSearchPage {
  chats: Chat[];
  messages: Message[];
  totalCount?: number;
  nextOffset?: string;
}

export type SharedMediaCategory = "media" | "file" | "link" | "audio";

export interface SharedMediaSearchInput {
  chatId: string;
  category: SharedMediaCategory;
  query?: string;
  fromMessageId?: string;
  limit?: number;
}

export interface SharedMediaPage {
  messages: Message[];
  totalCount?: number;
  nextFromMessageId?: string;
  hasMore: boolean;
  cached?: boolean;
}

export type ProxyMode = "system" | "direct" | "custom";
export type ProxyType = "http" | "socks5" | "mtproto";

export interface ProxyEndpoint {
  type: ProxyType;
  server: string;
  port: number;
  username: string;
  password: string;
  secret: string;
  httpOnly: boolean;
}

export interface ProxyProfile {
  id: string;
  name: string;
  endpoint: ProxyEndpoint;
}

export interface ProxySettings {
  mode: ProxyMode;
  profiles: ProxyProfile[];
  activeProfileId: string;
  autoSwitch: boolean;
  system?: ProxyEndpoint;
  systemStatus?: { kind: "disabled" | "resolved" | "unavailable" | "unsupported" };
  revision?: number;
  runtimeProfileId?: string;
}

export interface StorageSettings {
  effectiveCachePath?: string;
  migrationBackups?: Array<{ id: string; path: string; bytes: number }>;
  cachePath: string;
  downloadPath: string;
  defaultCachePath: string;
  defaultDownloadPath: string;
}

export interface StorageLayer {
  kind: string;
  path: string;
  bytes: number;
  files: number;
  partial: boolean;
}

export type CacheCategory = "image" | "video" | "audio" | "document" | "other";

export interface CacheUsageItem {
  bytes: number;
  files: number;
}

export interface CacheUsage {
  total: CacheUsageItem;
  images: CacheUsageItem;
  videos: CacheUsageItem;
  audio: CacheUsageItem;
  documents: CacheUsageItem;
  other: CacheUsageItem;
}

export interface CacheCleanupInput {
  categories: CacheCategory[];
  olderThanDays?: number;
  protectedPaths: string[];
}

export interface CacheCleanupResult {
  removedBytes: number;
  removedFiles: number;
  skippedProtectedFiles: number;
  failedFiles: number;
  usage: CacheUsage;
}

export type AuthorizationAction =
  | { kind: "qr" }
  | { kind: "phone"; phoneNumber: string }
  | { kind: "code"; code: string }
  | { kind: "password"; password: string }
  | { kind: "emailAddress"; emailAddress: string }
  | { kind: "emailCode"; code: string }
  | { kind: "registration"; firstName: string; lastName: string };
