/* school-chat.ts
 *
 * Shared domain models, pure helpers, and Callable Cloud Function contracts for
 * School Chat with a clean 3-level hierarchy:
 *
 *   Level 1 — Channel (`/schools/{schoolDocId}/chat_channels/{channelId}`):
 *     Shared school channels (`#class-updates`, `#general`, custom channels)
 *     or private 1-to-managers student DM spaces (`student_dm`).
 *
 *   Level 2 — Thread / Topic (`.../chat_channels/{channelId}/threads/{threadId}`):
 *     Started by a first message with an explicit or auto-derived topic title.
 *
 *   Level 3 — Message (`.../threads/{threadId}/messages/{messageId}`):
 *     Markdown body, image attachments, multi-emoji reactions per person,
 *     retrospective editing, soft-deletion, and optional `replyTo` reference
 *     (including partial `quotedText`) linking back to an earlier message.
 *
 *   Member State (`/schools/{schoolDocId}/chat_member_states/{memberDocId}`):
 *     Per-channel notification subscriptions and per-thread read cursors.
 */

import { GenericFsDoc } from './base';

export enum SchoolChatChannelKind {
  /** Shared channel visible to all students and managers of the school. */
  Channel = 'channel',
  /** Private 1:1 direct message space between two school members (e.g. student <-> instructor/manager). */
  StudentDm = 'student_dm',
}

export enum SchoolChatPostingPolicy {
  /** All students, school managers/instructors, and admins can start threads & post messages. */
  Everyone = 'everyone',
  /** Only school owner, managers, and HQ admins can start threads & post; students can read & react. */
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

/** Reference to an earlier message in the same thread, optionally quoting a specific excerpt. */
export interface SchoolChatReplyRef {
  messageId: string;
  authorName: string;
  /** Short fallback preview of the referenced message. */
  snippet: string;
  /** Optional exact substring quoted from the referenced message (highlighted on backlink click). */
  quotedText?: string;
}

export interface SchoolChatChannel {
  docId: string;
  schoolDocId: string;
  schoolId: string;
  schoolName: string;
  kind: SchoolChatChannelKind;
  /** Channel slug/name (e.g. 'class-updates', 'general') or fallback label for student_dm. */
  name: string;
  description: string;
  postingPolicy: SchoolChatPostingPolicy;
  /** Whether school members are subscribed to notifications by default when no explicit preference exists. */
  defaultSubscribed: boolean;
  sortOrder: number;
  archived: boolean;
  // Populated when kind === SchoolChatChannelKind.StudentDm (1:1 DM)
  /** Sorted 2-element array of participating member docIds (used by Firestore rules & queries). */
  participantMemberDocIds?: string[];
  /** Display name keyed by memberDocId for both participants in the 1:1 DM. */
  participantNames?: Record<string, string>;
  instructorMemberDocId?: string;
  instructorName?: string;
  studentMemberDocId?: string;
  studentMemberName?: string;
  studentMemberId?: string;
  // Summary metadata for sidebar preview & unread indicators
  threadCount: number;
  lastThreadId?: string;
  lastThreadTitle?: string;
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

/** Number of days deleted message tombstones are retained for author undelete & admin audit before permanent purge. */
export const DELETED_MESSAGE_RETENTION_DAYS = 30;
export const DELETED_MESSAGE_RETENTION_MS = DELETED_MESSAGE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const DELETED_VAULT_SUBCOLLECTION = 'deleted_vault';
export const DELETED_VAULT_DOC_ID = 'snapshot';

export interface SchoolChatThread {
  docId: string;
  schoolDocId: string;
  channelId: string;
  /** Topic title (provided by starter or auto-derived from the opening message). */
  title: string;
  /** Optional client-generated UUID from the opening message for idempotent retries. */
  openingClientMessageId?: string;
  starterMemberDocId: string;
  starterName: string;
  starterRole: SchoolChatAuthorRole;
  firstMessagePreview: string;
  lastMessageId?: string;
  lastMessageAt: string; // ISO string
  lastMessagePreview: string;
  lastMessageAuthorName: string;
  lastMessageAuthorMemberDocId: string;
  messageCount: number;
  archived: boolean;
  createdAt: string; // ISO string
  lastUpdated?: unknown;
}

export interface SchoolChatMessage {
  docId: string;
  schoolDocId: string;
  channelId: string;
  threadId: string;
  /** Optional client-generated UUID for optimistic reconciliation & idempotency. */
  clientMessageId?: string;
  authorMemberDocId: string;
  authorName: string;
  authorRole: SchoolChatAuthorRole;
  /** Markdown message text. Cleared on the public doc when `deleted` is true (original preserved in deleted_vault for 30 days). */
  bodyText: string;
  attachments: SchoolChatAttachment[];
  /** Optional reference/quote pointing back to an earlier message in this thread. */
  replyTo?: SchoolChatReplyRef;
  /** Multi-emoji reactions per person: emoji -> ordered list of reactors. */
  reactions: Record<string, SchoolChatReactionUser[]>;
  createdAt: string; // ISO string
  /** ISO timestamp of the latest retrospective edit by the author. */
  editedAt?: string;
  /** Soft-delete tombstone flag (hidden from other users; visible to author & admins for 30 days). */
  deleted?: boolean;
  deletedAt?: string;
  deletedByMemberDocId?: string;
  deletedByName?: string;
  deletedByRole?: SchoolChatAuthorRole;
  /** ISO timestamp (`deletedAt + 30 days`) after which the scheduled purge permanently deletes the message & its storage files. */
  purgeAfterAt?: string;
  serverUpdatedAt?: unknown;
}

/**
 * Private snapshot stored under `messages/{messageId}/deleted_vault/snapshot` during
 * the 30-day soft-delete grace window. Readable only by the message author, school
 * managers, and HQ admins so other members never receive deleted content over the wire.
 */
export interface SchoolChatDeletedSnapshot {
  authorMemberDocId: string;
  bodyText: string;
  attachments: SchoolChatAttachment[];
  replyTo?: SchoolChatReplyRef;
  reactions: Record<string, SchoolChatReactionUser[]>;
  deletedAt: string;
  deletedByMemberDocId: string;
  deletedByName: string;
  deletedByRole: SchoolChatAuthorRole;
  purgeAfterAt: string;
}

export interface SchoolChatMemberState {
  docId: string; // memberDocId
  memberDocId: string;
  schoolDocId: string;
  /** Explicit per-channel notification subscription overrides (channelId -> boolean). */
  channelSubscriptions: Record<string, boolean>;
  /** Per-thread last-read ISO timestamps (`${channelId}/${threadId}` -> ISO string). */
  lastReadAtByThread: Record<string, string>;
  /** Per-channel last-read ISO timestamps (fallback for quick channel-level unread indicator). */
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

/** Legacy deterministic channel ID for a single student-to-managers DM space. */
export function buildStudentDmChannelId(studentMemberDocId: string): string {
  return `dm_${(studentMemberDocId || '').trim()}`;
}

/**
 * Deterministic canonical channel ID for a private 1:1 DM between two members
 * (e.g. a student and a specific school instructor/manager, or two instructors).
 */
export function buildDirectDmChannelId(memberDocIdA: string, memberDocIdB: string): string {
  const pair = [(memberDocIdA || '').trim(), (memberDocIdB || '').trim()].sort();
  return `dm_${pair[0]}__${pair[1]}`;
}

/**
 * Resolves the display name of the other participant in a 1:1 DM channel for
 * the viewing user (whose profiles are `myMemberDocIds`).
 */
export function getDmCounterpartName(
  channel: Pick<
    SchoolChatChannel,
    | 'name'
    | 'participantMemberDocIds'
    | 'participantNames'
    | 'instructorMemberDocId'
    | 'instructorName'
    | 'studentMemberDocId'
    | 'studentMemberName'
  >,
  myMemberDocIds: readonly string[],
): string {
  const mySet = new Set(myMemberDocIds.filter(Boolean));
  if (Array.isArray(channel.participantMemberDocIds) && channel.participantMemberDocIds.length > 0) {
    const otherId = channel.participantMemberDocIds.find((id) => !mySet.has(id));
    if (otherId) {
      const mappedName = channel.participantNames?.[otherId]?.trim();
      if (mappedName) return mappedName;
      if (otherId === channel.instructorMemberDocId && channel.instructorName?.trim()) {
        return channel.instructorName.trim();
      }
      if (otherId === channel.studentMemberDocId && channel.studentMemberName?.trim()) {
        return channel.studentMemberName.trim();
      }
    }
  }
  if (channel.studentMemberDocId && mySet.has(channel.studentMemberDocId)) {
    return channel.instructorName?.trim() || channel.name || 'Instructor';
  }
  if (channel.instructorMemberDocId && mySet.has(channel.instructorMemberDocId)) {
    return channel.studentMemberName?.trim() || channel.name || 'Student';
  }
  return channel.studentMemberName?.trim() || channel.instructorName?.trim() || channel.name || 'Direct Message';
}

/** Map key for `lastReadAtByThread` in `SchoolChatMemberState`. */
export function buildThreadReadKey(channelId: string, threadId: string): string {
  return `${channelId}/${threadId}`;
}

/** Deterministic notification docId for a school chat thread (one live notification per thread). */
export function buildSchoolChatNotificationDocId(
  schoolDocId: string,
  channelId: string,
  threadId?: string,
): string {
  return threadId
    ? `${schoolDocId}_${channelId}_${threadId}_school_chat`
    : `${schoolDocId}_${channelId}_school_chat`;
}

/** Auto-derives a concise topic title from the opening message when the author leaves title blank. */
export function deriveThreadTitleFromBody(bodyText: string, attachmentCount = 0): string {
  const firstLine = (bodyText || '')
    .split(/\r?\n/)
    .map((l) => makeChatPreview(l, 0, 80))
    .find((l) => l.length > 0);
  if (firstLine) {
    return firstLine.length <= 72 ? firstLine : `${firstLine.slice(0, 71).trimEnd()}…`;
  }
  if (attachmentCount > 0) {
    return attachmentCount === 1 ? 'Shared photo' : `Shared ${attachmentCount} photos`;
  }
  return 'New topic';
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

/** Evaluates whether a specific thread has unread messages for a given member. */
export function isThreadUnread(
  thread: Pick<SchoolChatThread, 'channelId' | 'docId' | 'lastMessageAt' | 'lastMessageAuthorMemberDocId'>,
  memberDocIds: readonly string[],
  memberState?: Pick<SchoolChatMemberState, 'lastReadAtByThread' | 'lastReadAtByChannel'> | null,
): boolean {
  if (!thread.lastMessageAt) return false;
  if (
    thread.lastMessageAuthorMemberDocId &&
    memberDocIds.includes(thread.lastMessageAuthorMemberDocId)
  ) {
    return false;
  }
  const threadKey = buildThreadReadKey(thread.channelId, thread.docId);
  const lastReadAt =
    memberState?.lastReadAtByThread?.[threadKey] ||
    memberState?.lastReadAtByChannel?.[thread.channelId];
  if (!lastReadAt) return true;
  return thread.lastMessageAt > lastReadAt;
}

/** Evaluates whether a channel has unread activity for a given member. */
export function isChannelUnread(
  channel: Pick<SchoolChatChannel, 'docId' | 'lastThreadId' | 'lastMessageAt' | 'lastMessageAuthorMemberDocId'>,
  memberDocIds: readonly string[],
  memberState?: Pick<SchoolChatMemberState, 'lastReadAtByThread' | 'lastReadAtByChannel'> | null,
): boolean {
  if (!channel.lastMessageAt) return false;
  if (
    channel.lastMessageAuthorMemberDocId &&
    memberDocIds.includes(channel.lastMessageAuthorMemberDocId)
  ) {
    return false;
  }
  const threadKey = channel.lastThreadId
    ? buildThreadReadKey(channel.docId, channel.lastThreadId)
    : '';
  const threadRead = threadKey ? memberState?.lastReadAtByThread?.[threadKey] : undefined;
  const channelRead = memberState?.lastReadAtByChannel?.[channel.docId];
  const latestRead =
    threadRead && channelRead
      ? threadRead > channelRead
        ? threadRead
        : channelRead
      : threadRead || channelRead;
  if (!latestRead) return true;
  return channel.lastMessageAt > latestRead;
}

/** Produces a clean single-line preview snippet for sidebars, reply quotes, and notification banners. */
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
  authorName?: string;
  isRecipientStudent?: boolean;
}): string {
  const school = params.schoolName || 'School Chat';
  if (params.channelKind === SchoolChatChannelKind.StudentDm) {
    const sender = params.authorName?.trim() || params.channelName;
    return `${school} · DM from ${sender}`;
  }
  return `${school} · #${params.channelName}`;
}

/** Formats the in-app notification Markdown clearly identifying school, channel, topic, author, and deep link. */
export function formatSchoolChatNotificationMarkdown(params: {
  schoolDocId: string;
  schoolName: string;
  channelId: string;
  channelName: string;
  channelKind: SchoolChatChannelKind;
  threadId?: string;
  threadTitle?: string;
  authorName: string;
  preview: string;
  unreadCount: number;
  isRecipientStudent?: boolean;
}): string {
  const href = params.threadId
    ? `/chat/${encodeURIComponent(params.schoolDocId)}/${encodeURIComponent(params.channelId)}/${encodeURIComponent(params.threadId)}`
    : `/chat/${encodeURIComponent(params.schoolDocId)}/${encodeURIComponent(params.channelId)}`;
  const channelLabel =
    params.channelKind === SchoolChatChannelKind.StudentDm
      ? `Direct Message (${params.authorName || params.channelName})`
      : `#${params.channelName}`;
  const topicPart = params.threadTitle ? ` · ${params.threadTitle}` : '';
  const extra = params.unreadCount > 1 ? ` (${params.unreadCount} new messages)` : '';
  const snippet = params.preview ? `: "${params.preview}"` : '';
  return `**${params.schoolName} · ${channelLabel}${topicPart}**${extra} — **${params.authorName}**${snippet} ([Open ${channelLabel}](${href}))`;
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

/** Computes the ISO timestamp 30 days after `deletedAtIso` when a deleted tombstone should be permanently purged. */
export function computePurgeAfterIso(deletedAtIso: string): string {
  const baseMs = Date.parse(deletedAtIso);
  const effectiveMs = Number.isFinite(baseMs) ? baseMs : Date.now();
  return new Date(effectiveMs + DELETED_MESSAGE_RETENTION_MS).toISOString();
}

/** Returns whole days remaining (rounded up, minimum 0) before a soft-deleted message is permanently purged. */
export function daysUntilPurge(purgeAfterAt?: string, nowMs = Date.now()): number {
  if (!purgeAfterAt) return DELETED_MESSAGE_RETENTION_DAYS;
  const targetMs = Date.parse(purgeAfterAt);
  if (!Number.isFinite(targetMs)) return DELETED_MESSAGE_RETENTION_DAYS;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return 0;
  return Math.ceil(diffMs / (24 * 60 * 60 * 1000));
}

// ---------------------------------------------------------------------------
// Firestore Mappers
// ---------------------------------------------------------------------------

export function firestoreDocToSchoolChatChannel(doc: GenericFsDoc): SchoolChatChannel {
  const data = (doc.data() || {}) as Partial<SchoolChatChannel>;
  const participantMemberDocIds = Array.isArray(data.participantMemberDocIds)
    ? data.participantMemberDocIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : undefined;
  const participantNames =
    data.participantNames && typeof data.participantNames === 'object'
      ? { ...data.participantNames }
      : undefined;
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
    ...(participantMemberDocIds ? { participantMemberDocIds } : {}),
    ...(participantNames ? { participantNames } : {}),
    instructorMemberDocId: data.instructorMemberDocId,
    instructorName: data.instructorName,
    studentMemberDocId: data.studentMemberDocId,
    studentMemberName: data.studentMemberName,
    studentMemberId: data.studentMemberId,
    threadCount: typeof data.threadCount === 'number' ? data.threadCount : 0,
    lastThreadId: data.lastThreadId,
    lastThreadTitle: data.lastThreadTitle,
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

export function firestoreDocToSchoolChatThread(doc: GenericFsDoc): SchoolChatThread {
  const data = (doc.data() || {}) as Partial<SchoolChatThread>;
  return {
    docId: doc.id,
    schoolDocId: data.schoolDocId || '',
    channelId: data.channelId || '',
    title: data.title || 'Untitled topic',
    openingClientMessageId: data.openingClientMessageId,
    starterMemberDocId: data.starterMemberDocId || '',
    starterName: data.starterName || '',
    starterRole:
      data.starterRole === SchoolChatAuthorRole.Admin
        ? SchoolChatAuthorRole.Admin
        : data.starterRole === SchoolChatAuthorRole.Manager
          ? SchoolChatAuthorRole.Manager
          : SchoolChatAuthorRole.Student,
    firstMessagePreview: data.firstMessagePreview || '',
    lastMessageId: data.lastMessageId,
    lastMessageAt: data.lastMessageAt || data.createdAt || '',
    lastMessagePreview: data.lastMessagePreview || '',
    lastMessageAuthorName: data.lastMessageAuthorName || data.starterName || '',
    lastMessageAuthorMemberDocId:
      data.lastMessageAuthorMemberDocId || data.starterMemberDocId || '',
    messageCount: typeof data.messageCount === 'number' ? data.messageCount : 0,
    archived: data.archived === true,
    createdAt: data.createdAt || '',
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
  const rawReply = data.replyTo;
  const replyTo: SchoolChatReplyRef | undefined =
    !data.deleted && rawReply && typeof rawReply.messageId === 'string' && rawReply.messageId.trim()
      ? {
          messageId: rawReply.messageId.trim(),
          authorName: rawReply.authorName || '',
          snippet: rawReply.snippet || '',
          ...(rawReply.quotedText ? { quotedText: rawReply.quotedText } : {}),
        }
      : undefined;

  return {
    docId: doc.id,
    schoolDocId: data.schoolDocId || '',
    channelId: data.channelId || '',
    threadId: data.threadId || '',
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
    ...(replyTo ? { replyTo } : {}),
    reactions,
    createdAt: data.createdAt || '',
    editedAt: data.editedAt,
    deleted: data.deleted === true,
    deletedAt: data.deletedAt,
    deletedByMemberDocId: data.deletedByMemberDocId,
    deletedByName: data.deletedByName,
    deletedByRole: data.deletedByRole,
    purgeAfterAt: data.purgeAfterAt,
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
    lastReadAtByThread:
      data.lastReadAtByThread && typeof data.lastReadAtByThread === 'object'
        ? { ...data.lastReadAtByThread }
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
  /** Target school instructor/manager memberDocId (used when a student or fellow instructor opens a 1:1 DM). */
  instructorMemberDocId?: string;
  /** Target student memberDocId (used when a school instructor/manager starts a 1:1 DM with a student). */
  studentMemberDocId?: string;
  /** Caller's active memberDocId (optional disambiguation when user has multiple profiles). */
  memberDocId?: string;
}

export interface EnsureSchoolStudentDmResponse {
  success: boolean;
  channel: SchoolChatChannel;
}

export interface CreateSchoolChatThreadRequest {
  schoolDocId: string;
  channelId: string;
  /** Optional topic title; auto-derived from bodyText if blank. */
  title?: string;
  bodyText: string;
  attachments?: SchoolChatAttachment[];
  clientMessageId?: string;
  memberDocId?: string;
}

export interface CreateSchoolChatThreadResponse {
  success: boolean;
  thread: SchoolChatThread;
  messageId: string;
  notifiedCount: number;
}

export interface UpdateSchoolChatThreadTitleRequest {
  schoolDocId: string;
  channelId: string;
  threadId: string;
  title: string;
}

export interface UpdateSchoolChatThreadTitleResponse {
  success: boolean;
  threadId: string;
  title: string;
}

export interface SendSchoolChatMessageRequest {
  schoolDocId: string;
  channelId: string;
  threadId: string;
  bodyText: string;
  attachments?: SchoolChatAttachment[];
  /** Optional reference to an earlier message in this thread (with optional partial quote). */
  replyTo?: {
    messageId: string;
    quotedText?: string;
  };
  clientMessageId?: string;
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
  threadId: string;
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
  threadId: string;
  messageId: string;
}

export interface DeleteSchoolChatMessageResponse {
  success: boolean;
  messageId: string;
  deletedAt: string;
  purgeAfterAt: string;
}

export interface RestoreSchoolChatMessageRequest {
  schoolDocId: string;
  channelId: string;
  threadId: string;
  messageId: string;
}

export interface RestoreSchoolChatMessageResponse {
  success: boolean;
  messageId: string;
  restoredAt: string;
}

export interface ToggleSchoolChatReactionRequest {
  schoolDocId: string;
  channelId: string;
  threadId: string;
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
  threadId: string;
  memberDocId?: string;
}

export interface MarkSchoolChatReadResponse {
  success: boolean;
  channelId: string;
  threadId: string;
  lastReadAt: string;
}
