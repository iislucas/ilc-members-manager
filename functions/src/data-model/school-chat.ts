/* school-chat.ts
 *
 * Shared domain models, pure helpers, and Callable Cloud Function contracts for
 * School Chat (shared channels + private student-to-managers DMs).
 *
 * Firestore layout:
 *   - `/schools/{schoolDocId}`:
 *       `chatEnabled: boolean` — per-school opt-in toggle.
 *   - `/schools/{schoolDocId}/chat_channels/{channelId}`:
 *       Channel or private student-to-managers DM room (`kind`: 'channel' | 'student_dm').
 *   - `/schools/{schoolDocId}/chat_channels/{channelId}/messages/{messageId}`:
 *       Messages with Markdown text, image attachments, multi-emoji reactions,
 *       retrospective editing (`editedAt`), and soft-deletion (`deleted`).
 *   - `/schools/{schoolDocId}/chat_member_states/{memberDocId}`:
 *       Per-member channel notification subscriptions and read cursors.
 *
 * Designed so the same room/message primitives (`SchoolChatChannel`,
 * `SchoolChatMessage`, `SchoolChatAttachment`, `SchoolChatReactionUser`) can
 * later power direct 1:1 Instructor <-> Student chat rooms without rewriting
 * the UI or reaction/notification logic.
 */

import { GenericFsDoc } from './base';

export enum SchoolChatChannelKind {
  /** Shared channel visible to all students and managers of the school. */
  Channel = 'channel',
  /** Private 1-to-managers conversation between one student and school instructors/managers. */
  StudentDm = 'student_dm',
}

export enum SchoolChatPostingPolicy {
  /** All students, school managers/instructors, and admins can post messages. */
  Everyone = 'everyone',
  /** Only school owner, managers, and HQ admins can post; students can read & react. */
  ManagersOnly = 'managers_only',
}

export enum SchoolChatAuthorRole {
  Student = 'student',
  Manager = 'manager',
  Admin = 'admin',
}

export interface SchoolChatAttachment {
  id: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  /** Firebase Storage path: `schools/{schoolDocId}/chat/{channelId}/{id}_{safeName}` */
  storagePath: string;
}

export interface SchoolChatReactionUser {
  memberDocId: string;
  name: string;
}

export interface SchoolChatChannel {
  docId: string;
  schoolDocId: string;
  schoolId: string;
  schoolName: string;
  kind: SchoolChatChannelKind;
  /** Channel slug/name (e.g. 'class-updates', 'general') or student name for student_dm. */
  name: string;
  description: string;
  postingPolicy: SchoolChatPostingPolicy;
  /** Whether school members are subscribed to notifications by default when no explicit preference exists. */
  defaultSubscribed: boolean;
  sortOrder: number;
  archived: boolean;
  // Populated when kind === SchoolChatChannelKind.StudentDm
  studentMemberDocId?: string;
  studentMemberName?: string;
  studentMemberId?: string;
  // Summary metadata for sidebar preview & unread indicators
  lastMessageId?: string;
  lastMessageAt?: string; // ISO string
  lastMessagePreview?: string;
  lastMessageAuthorName?: string;
  lastMessageAuthorMemberDocId?: string;
  messageCount: number;
  createdAt: string; // ISO string
  createdByMemberDocId?: string;
  lastUpdated?: unknown;
}

export interface SchoolChatMessage {
  docId: string;
  schoolDocId: string;
  channelId: string;
  /** Optional client-generated UUID for optimistic reconciliation & idempotency. */
  clientMessageId?: string;
  authorMemberDocId: string;
  authorName: string;
  authorRole: SchoolChatAuthorRole;
  /** Markdown message text. Cleared when `deleted` is true. */
  bodyText: string;
  attachments: SchoolChatAttachment[];
  /** Multi-emoji reactions per person: emoji -> ordered list of reactors. */
  reactions: Record<string, SchoolChatReactionUser[]>;
  createdAt: string; // ISO string
  /** ISO timestamp of the latest retrospective edit by the author. */
  editedAt?: string;
  /** Soft-delete flag (preserves timeline coherence). */
  deleted?: boolean;
  deletedAt?: string;
  deletedByName?: string;
  deletedByRole?: SchoolChatAuthorRole;
  serverUpdatedAt?: unknown;
}

export interface SchoolChatMemberState {
  docId: string; // memberDocId
  memberDocId: string;
  schoolDocId: string;
  /** Explicit per-channel notification subscription overrides (channelId -> boolean). */
  channelSubscriptions: Record<string, boolean>;
  /** Per-channel last-read ISO timestamps (channelId -> ISO string). */
  lastReadAtByChannel: Record<string, string>;
  updatedAt: string;
}

/** Curated quick-react emojis displayed in the message reaction picker. */
export const DEFAULT_CHAT_QUICK_EMOJIS: readonly string[] = [
  '👍',
  '🙏',
  '❤️',
  '🎉',
  '😊',
  '😂',
  '🔥',
  '👀',
  '✅',
  '👏',
  '🙌',
  '💡',
  '🥋',
  '🧘',
  '📍',
  '⏰',
];

export const DEFAULT_SCHOOL_CHAT_CHANNELS: ReadonlyArray<{
  id: string;
  name: string;
  description: string;
  postingPolicy: SchoolChatPostingPolicy;
  defaultSubscribed: boolean;
  sortOrder: number;
}> = [
  {
    id: 'class-updates',
    name: 'class-updates',
    description: 'Class timing, venue changes, and announcements from your instructors.',
    postingPolicy: SchoolChatPostingPolicy.ManagersOnly,
    defaultSubscribed: true,
    sortOrder: 0,
  },
  {
    id: 'general',
    name: 'general',
    description: 'Questions about classes, logistics, and discussion with instructors and students.',
    postingPolicy: SchoolChatPostingPolicy.Everyone,
    defaultSubscribed: true,
    sortOrder: 1,
  },
];

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Normalizes a channel name into a clean lowercase slug (e.g. "Class Updates" -> "class-updates"). */
export function slugifyChannelName(raw: string): string {
  return (raw || '')
    .trim()
    .toLowerCase()
    .replace(/^#+/, '')
    .replace(/[^a-z0-9\u00c0-\u024f\s_-]+/g, '')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}

/** Deterministic channel document ID for a student's private 1-to-managers DM room. */
export function buildStudentDmChannelId(studentMemberDocId: string): string {
  return `dm_${(studentMemberDocId || '').trim()}`;
}

/** Deterministic notification docId for a school chat channel/DM (one live notification per channel). */
export function buildSchoolChatNotificationDocId(schoolDocId: string, channelId: string): string {
  return `${schoolDocId}_${channelId}_school_chat`;
}

/** Evaluates whether a member is subscribed to notifications for a channel. */
export function isChannelSubscribed(
  channel: Pick<SchoolChatChannel, 'docId' | 'defaultSubscribed'>,
  memberState?: Pick<SchoolChatMemberState, 'channelSubscriptions'> | null,
): boolean {
  const override = memberState?.channelSubscriptions?.[channel.docId];
  if (typeof override === 'boolean') {
    return override;
  }
  return channel.defaultSubscribed !== false;
}

/** Evaluates whether a channel has unread messages for a given member. */
export function isChannelUnread(
  channel: Pick<SchoolChatChannel, 'docId' | 'lastMessageAt' | 'lastMessageAuthorMemberDocId'>,
  memberDocIds: readonly string[],
  memberState?: Pick<SchoolChatMemberState, 'lastReadAtByChannel'> | null,
): boolean {
  if (!channel.lastMessageAt) return false;
  if (
    channel.lastMessageAuthorMemberDocId &&
    memberDocIds.includes(channel.lastMessageAuthorMemberDocId)
  ) {
    return false;
  }
  const lastReadAt = memberState?.lastReadAtByChannel?.[channel.docId];
  if (!lastReadAt) return true;
  return channel.lastMessageAt > lastReadAt;
}

/** Produces a clean single-line preview snippet for sidebar and notification banners. */
export function makeChatPreview(bodyText: string, attachmentCount = 0, maxLen = 140): string {
  const cleaned = (bodyText || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '[image]')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#*_`~>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned) {
    if (cleaned.length <= maxLen) return cleaned;
    return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
  }
  if (attachmentCount > 0) {
    return attachmentCount === 1 ? '📷 Photo' : `📷 ${attachmentCount} photos`;
  }
  return '';
}

/** Formats the Web Push notification title clearly identifying school & channel/DM. */
export function formatSchoolChatPushTitle(params: {
  schoolName: string;
  channelName: string;
  channelKind: SchoolChatChannelKind;
  isRecipientStudent?: boolean;
}): string {
  const school = params.schoolName || 'School Chat';
  if (params.channelKind === SchoolChatChannelKind.StudentDm) {
    return params.isRecipientStudent
      ? `${school} · Message from Instructors`
      : `${school} · DM (${params.channelName})`;
  }
  return `${school} · #${params.channelName}`;
}

/** Formats the in-app notification Markdown clearly identifying school, channel, author, and link. */
export function formatSchoolChatNotificationMarkdown(params: {
  schoolDocId: string;
  schoolName: string;
  channelId: string;
  channelName: string;
  channelKind: SchoolChatChannelKind;
  authorName: string;
  preview: string;
  unreadCount: number;
  isRecipientStudent?: boolean;
}): string {
  const href = `/chat/${encodeURIComponent(params.schoolDocId)}/${encodeURIComponent(params.channelId)}`;
  const channelLabel =
    params.channelKind === SchoolChatChannelKind.StudentDm
      ? params.isRecipientStudent
        ? 'Message Instructors'
        : `Direct Message (${params.channelName})`
      : `#${params.channelName}`;
  const extra = params.unreadCount > 1 ? ` (${params.unreadCount} new messages)` : '';
  const snippet = params.preview ? `: "${params.preview}"` : '';
  return `**${params.schoolName} · ${channelLabel}**${extra} — **${params.authorName}**${snippet} ([Open ${channelLabel}](${href}))`;
}

/**
 * Pure immutable helper to toggle a single user's emoji reaction on a message's
 * reaction map. Users can hold multiple distinct emojis simultaneously.
 */
export function toggleReactionInMap(
  current: Record<string, SchoolChatReactionUser[]> | undefined,
  emoji: string,
  user: SchoolChatReactionUser,
): { reactions: Record<string, SchoolChatReactionUser[]>; added: boolean } {
  const next: Record<string, SchoolChatReactionUser[]> = {};
  if (current) {
    for (const [key, list] of Object.entries(current)) {
      if (Array.isArray(list) && list.length > 0) {
        next[key] = list.map((u) => ({ ...u }));
      }
    }
  }
  const existingList = next[emoji] ?? [];
  const idx = existingList.findIndex((u) => u.memberDocId === user.memberDocId);
  let added = false;
  if (idx >= 0) {
    existingList.splice(idx, 1);
    if (existingList.length === 0) {
      delete next[emoji];
    } else {
      next[emoji] = existingList;
    }
  } else {
    next[emoji] = [...existingList, { memberDocId: user.memberDocId, name: user.name }];
    added = true;
  }
  return { reactions: next, added };
}

// ---------------------------------------------------------------------------
// Firestore Mappers
// ---------------------------------------------------------------------------

export function firestoreDocToSchoolChatChannel(doc: GenericFsDoc): SchoolChatChannel {
  const data = (doc.data() || {}) as Partial<SchoolChatChannel>;
  return {
    docId: doc.id,
    schoolDocId: data.schoolDocId || '',
    schoolId: data.schoolId || '',
    schoolName: data.schoolName || '',
    kind:
      data.kind === SchoolChatChannelKind.StudentDm
        ? SchoolChatChannelKind.StudentDm
        : SchoolChatChannelKind.Channel,
    name: data.name || doc.id,
    description: data.description || '',
    postingPolicy:
      data.postingPolicy === SchoolChatPostingPolicy.ManagersOnly
        ? SchoolChatPostingPolicy.ManagersOnly
        : SchoolChatPostingPolicy.Everyone,
    defaultSubscribed: data.defaultSubscribed !== false,
    sortOrder: typeof data.sortOrder === 'number' ? data.sortOrder : 100,
    archived: data.archived === true,
    studentMemberDocId: data.studentMemberDocId,
    studentMemberName: data.studentMemberName,
    studentMemberId: data.studentMemberId,
    lastMessageId: data.lastMessageId,
    lastMessageAt: data.lastMessageAt,
    lastMessagePreview: data.lastMessagePreview,
    lastMessageAuthorName: data.lastMessageAuthorName,
    lastMessageAuthorMemberDocId: data.lastMessageAuthorMemberDocId,
    messageCount: typeof data.messageCount === 'number' ? data.messageCount : 0,
    createdAt: data.createdAt || '',
    createdByMemberDocId: data.createdByMemberDocId,
    lastUpdated: data.lastUpdated,
  };
}

export function firestoreDocToSchoolChatMessage(doc: GenericFsDoc): SchoolChatMessage {
  const data = (doc.data() || {}) as Partial<SchoolChatMessage>;
  const rawReactions = data.reactions && typeof data.reactions === 'object' ? data.reactions : {};
  const reactions: Record<string, SchoolChatReactionUser[]> = {};
  for (const [emoji, users] of Object.entries(rawReactions)) {
    if (Array.isArray(users) && users.length > 0) {
      reactions[emoji] = users
        .filter((u) => u && typeof u.memberDocId === 'string' && u.memberDocId.trim().length > 0)
        .map((u) => ({ memberDocId: u.memberDocId, name: u.name || '' }));
    }
  }
  return {
    docId: doc.id,
    schoolDocId: data.schoolDocId || '',
    channelId: data.channelId || '',
    clientMessageId: data.clientMessageId,
    authorMemberDocId: data.authorMemberDocId || '',
    authorName: data.authorName || '',
    authorRole:
      data.authorRole === SchoolChatAuthorRole.Admin
        ? SchoolChatAuthorRole.Admin
        : data.authorRole === SchoolChatAuthorRole.Manager
          ? SchoolChatAuthorRole.Manager
          : SchoolChatAuthorRole.Student,
    bodyText: data.deleted ? '' : data.bodyText || '',
    attachments: data.deleted ? [] : Array.isArray(data.attachments) ? data.attachments : [],
    reactions,
    createdAt: data.createdAt || '',
    editedAt: data.editedAt,
    deleted: data.deleted === true,
    deletedAt: data.deletedAt,
    deletedByName: data.deletedByName,
    deletedByRole: data.deletedByRole,
    serverUpdatedAt: data.serverUpdatedAt,
  };
}

export function firestoreDocToSchoolChatMemberState(doc: GenericFsDoc): SchoolChatMemberState {
  const data = (doc.data() || {}) as Partial<SchoolChatMemberState>;
  return {
    docId: doc.id,
    memberDocId: data.memberDocId || doc.id,
    schoolDocId: data.schoolDocId || '',
    channelSubscriptions:
      data.channelSubscriptions && typeof data.channelSubscriptions === 'object'
        ? { ...data.channelSubscriptions }
        : {},
    lastReadAtByChannel:
      data.lastReadAtByChannel && typeof data.lastReadAtByChannel === 'object'
        ? { ...data.lastReadAtByChannel }
        : {},
    updatedAt: data.updatedAt || '',
  };
}

// ---------------------------------------------------------------------------
// Callable Cloud Function Request & Response Contracts
// ---------------------------------------------------------------------------

export interface SetSchoolChatEnabledRequest {
  schoolDocId: string;
  enabled: boolean;
}

export interface SetSchoolChatEnabledResponse {
  success: boolean;
  schoolDocId: string;
  chatEnabled: boolean;
  seededChannelIds: string[];
}

export interface SaveSchoolChatChannelRequest {
  schoolDocId: string;
  /** Omit to create a new channel; provide to update an existing channel. */
  channelId?: string;
  name: string;
  description?: string;
  postingPolicy?: SchoolChatPostingPolicy;
  defaultSubscribed?: boolean;
  archived?: boolean;
}

export interface SaveSchoolChatChannelResponse {
  success: boolean;
  channel: SchoolChatChannel;
}

export interface EnsureSchoolStudentDmRequest {
  schoolDocId: string;
  /** Optional for a student (defaults to their own memberDocId); required for managers starting a DM. */
  studentMemberDocId?: string;
}

export interface EnsureSchoolStudentDmResponse {
  success: boolean;
  channel: SchoolChatChannel;
}

export interface SendSchoolChatMessageRequest {
  schoolDocId: string;
  channelId: string;
  bodyText: string;
  attachments?: SchoolChatAttachment[];
  clientMessageId?: string;
  /** Optional explicit memberDocId for multi-profile accounts. */
  memberDocId?: string;
}

export interface SendSchoolChatMessageResponse {
  success: boolean;
  messageId: string;
  createdAt: string;
  notifiedCount: number;
}

export interface EditSchoolChatMessageRequest {
  schoolDocId: string;
  channelId: string;
  messageId: string;
  bodyText: string;
}

export interface EditSchoolChatMessageResponse {
  success: boolean;
  messageId: string;
  editedAt: string;
}

export interface DeleteSchoolChatMessageRequest {
  schoolDocId: string;
  channelId: string;
  messageId: string;
}

export interface DeleteSchoolChatMessageResponse {
  success: boolean;
  messageId: string;
  deletedAt: string;
}

export interface ToggleSchoolChatReactionRequest {
  schoolDocId: string;
  channelId: string;
  messageId: string;
  emoji: string;
  memberDocId?: string;
}

export interface ToggleSchoolChatReactionResponse {
  success: boolean;
  messageId: string;
  emoji: string;
  added: boolean;
  reactions: Record<string, SchoolChatReactionUser[]>;
}

export interface UpdateSchoolChatSubscriptionRequest {
  schoolDocId: string;
  channelId: string;
  subscribed: boolean;
  memberDocId?: string;
}

export interface UpdateSchoolChatSubscriptionResponse {
  success: boolean;
  channelId: string;
  subscribed: boolean;
}

export interface MarkSchoolChatReadRequest {
  schoolDocId: string;
  channelId: string;
  memberDocId?: string;
}

export interface MarkSchoolChatReadResponse {
  success: boolean;
  channelId: string;
  lastReadAt: string;
}
