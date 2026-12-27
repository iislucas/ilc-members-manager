/* support.ts
 *
 * Domain models for the unified Support Inbox & In-App Admin Chat platform.
 * Bridges in-app member/guest conversations and inbound/outbound
 * `web-helper-team@iliqchuan.com` email correspondence into a single
 * Firestore collection (`support_threads`) with strictly separated public
 * `messages` and admin-only `internal_notes` subcollections.
 */

import { GenericFsDoc } from './base';

export enum SupportThreadStatus {
  // Newly arrived (in-app or email), unassigned, awaiting an admin to Accept.
  Open = 'open',
  // Accepted by an admin and awaiting admin action / reply.
  Assigned = 'assigned',
  // Admin sent a public reply; waiting for the requester to respond.
  WaitingOnMember = 'waiting_on_member',
  // Marked resolved / complete by an admin.
  Completed = 'completed',
  // Legacy archived status (treated alongside Deleted in the admin inbox).
  Archived = 'archived',
  // Soft-deleted or marked as spam; retained for 30 days before permanent purge.
  Deleted = 'deleted',
}

/** Number of days soft-deleted / spam support threads remain in Deleted before permanent purge. */
export const DELETED_SUPPORT_THREAD_RETENTION_DAYS = 30;
export const DELETED_SUPPORT_THREAD_RETENTION_MS =
  DELETED_SUPPORT_THREAD_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export enum SupportChannel {
  InApp = 'in_app',
  Email = 'email',
}

export enum SupportCategory {
  Videos = 'videos',
  Membership = 'membership',
  Events = 'events',
  Gradings = 'gradings',
  Login = 'login',
  Other = 'other',
}

export enum SupportMessageAuthorRole {
  Member = 'member',
  Guest = 'guest',
  Admin = 'admin',
  System = 'system',
}

export enum SupportInternalNoteKind {
  Note = 'note',
  Handoff = 'handoff',
  StatusChange = 'status_change',
}

export interface SupportAttachment {
  id: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  storagePath: string; // support/{threadId}/attachments/{id}_{safeName}
}

export interface SupportThread {
  docId: string;
  /** Subject specified/edited by the requester (member or guest). */
  requesterSpecifiedSubject: string;
  /** Optional subject set by admins for internal clarity/memory. */
  adminThreadSubject?: string;
  status: SupportThreadStatus;
  channel: SupportChannel;
  category: SupportCategory;

  // Requester identity (always trimmed lowercase email)
  requesterEmail: string;
  requesterName: string;
  /** All normalized lowercase participant emails allowed to view, reply, and receive emails on this thread (includes requesterEmail). */
  participantEmails?: string[];
  memberDocId?: string;
  memberId?: string;

  // Ownership (set on Accept / Handoff)
  assigneeEmail?: string;
  assigneeMemberDocId?: string;
  assigneeName?: string;
  acceptedAt?: string;

  // Completion metadata
  completedAt?: string;
  completedByEmail?: string;
  completedByName?: string;

  // Soft-deletion & spam metadata (retained 30 days before permanent purge)
  deletedAt?: string;
  deletedByEmail?: string;
  deletedByName?: string;
  purgeAfterAt?: string;
  isSpam?: boolean;

  // Summary metadata for fast inbox list rendering
  lastMessagePreview: string;
  lastMessageAt: string; // ISO string
  lastMessageRole: SupportMessageAuthorRole;
  messageCount: number;
  internalNoteCount: number;
  /** True when an unsent admin reply draft exists in `drafts/reply`. */
  hasAdminDraft?: boolean;
  hasAttachments: boolean;
  unreadByAdmin: boolean;
  unreadByMember: boolean;

  // Email threading metadata (used by outbound /mail + inbound Gmail API sync)
  emailThreadId?: string;
  emailThreadIds?: string[];
  lastEmailMessageId?: string;
  emailReferences?: string[];
  emailTo?: string;
  emailCc?: string[];
  /**
   * Per-thread setting controlling whether admin replies are also sent by email.
   * Always effectively false when no email address is linked to the thread; otherwise
   * defaults to true when unset (including all threads with email messages).
   */
  replyByEmail?: boolean;

  // Merge & split lineage metadata
  mergedIntoThreadId?: string;
  mergedAt?: string;
  mergedByEmail?: string;
  mergedByName?: string;
  mergedFromThreadIds?: string[];
  splitFromThreadId?: string;
  splitChildThreadIds?: string[];

  createdAt: string; // ISO string
  lastUpdated?: unknown; // Firestore serverTimestamp
}

export const SUPPORT_MESSAGE_SCHEMA_VERSION = 2;

export interface SupportEmailMetadata {
  from?: string;
  to?: string;
  cc?: string;
  replyTo?: string;
  subject?: string;
}

export interface SupportMessageRevision {
  /** Message body before it was replaced by a newer edit. */
  bodyText: string;
  /** ISO timestamp when this revision was created (original createdAt or prior editedAt). */
  versionCreatedAt: string;
  /** ISO timestamp when this revision was superseded by a newer edit. */
  replacedAt: string;
  /** Email & display name of the person who edited the message. */
  editedByEmail: string;
  editedByName: string;
}

export interface SupportMessageViewReceipt {
  /** ISO timestamp when the opposite party viewed this message for >= 10 seconds. */
  viewedAt: string;
  /** Email of the viewer who met the 10-second viewing threshold. */
  viewerEmail: string;
  /** Display name of the viewer. */
  viewerName?: string;
}

export type MessageDeliveryState = 'sending' | 'cached' | 'sent' | 'viewed' | 'failed';

export interface SupportMessage {
  docId: string;
  threadId: string;
  /** Schema version (2 = supports editHistory, viewedByRecipient, clientMessageId, serverUpdatedAt). */
  schemaVersion: number;
  /** Optional client-generated idempotency ID for optimistic local-to-server reconciliation. */
  clientMessageId?: string;
  /** Original threadId when this message was moved in from a merged thread. */
  mergedFromThreadId?: string;
  authorRole: SupportMessageAuthorRole;
  authorEmail: string;
  authorName: string;
  authorMemberDocId?: string;
  channel: SupportChannel;
  bodyText: string;
  bodyHtmlSanitized?: string;
  /** Basic RFC 5322 email header metadata captured for inbound email messages. */
  emailMetadata?: SupportEmailMetadata;
  attachments: SupportAttachment[];
  externalMessageId?: string; // RFC 5322 Message-ID for dedupe / loop prevention
  mailQueueDocId?: string;
  createdAt: string; // ISO string
  /** ISO timestamp of the latest tracked edit (set only when edited AFTER being viewed). */
  editedAt?: string;
  /** Chronological prior revisions (oldest -> newest prior to current `bodyText`). */
  editHistory: SupportMessageRevision[];
  /** First-viewed receipt recorded after the opposite party views the message for >= 10 seconds. */
  viewedByRecipient?: SupportMessageViewReceipt;
  /** Firestore serverTimestamp confirming persistence on the server. */
  serverUpdatedAt?: unknown;
}

/**
 * Stored in a SEPARATE Firestore subcollection `support_threads/{threadId}/internal_notes/{noteId}`
 * so Firestore Security Rules hard-block non-admins from ever reading private notes.
 */
export interface SupportInternalNote {
  docId: string;
  threadId: string;
  kind: SupportInternalNoteKind;
  authorEmail: string;
  authorName: string;
  authorMemberDocId?: string;
  bodyText: string;
  targetAdminEmail?: string;
  targetAdminName?: string;
  createdAt: string; // ISO string
}

/** Canonical document ID for a thread's saved admin reply draft under `drafts/{docId}`. */
export const SUPPORT_REPLY_DRAFT_DOC_ID = 'reply';

export type SupportReplyDraftSource = 'admin' | 'ai' | 'assistant';

/**
 * Stored in a SEPARATE admin-only subcollection `support_threads/{threadId}/drafts/reply`
 * so members can never read unsent admin reply drafts. Automatically cleared when an
 * admin sends a public reply on the thread.
 */
export interface SupportReplyDraft {
  docId: string;
  threadId: string;
  bodyText: string;
  emailQuoteMode?: SupportEmailQuoteMode;
  /** Optional short context note (e.g. "Prepared after granting 2 Vimeo series"). */
  note?: string;
  source?: SupportReplyDraftSource;
  authorEmail: string;
  authorName: string;
  authorMemberDocId?: string;
  createdAt: string; // ISO string
  updatedAt: string; // ISO string
}

export interface SupportEmailSyncState {
  mailboxEmail: string;
  lastHistoryId?: string;
  lastSyncAt?: string;
  lastSyncedCount?: number;
  lastError?: string | null;
  watchExpiration?: string;
}

// ---------------------------------------------------------------------------
// Callable Request & Response Contracts
// ---------------------------------------------------------------------------

export interface CreateSupportThreadRequest {
  subject: string;
  bodyText: string;
  category?: SupportCategory;
  // Required only for signed-out guests; ignored when caller is authenticated.
  guestName?: string;
  guestEmail?: string;
  // Optional honeypot field (must be empty; non-empty silently rejected).
  website?: string;
  attachments?: SupportAttachment[];
}

export interface CreateSupportThreadResponse {
  success: boolean;
  threadId: string;
  messageId: string;
  status: SupportThreadStatus;
}

export type SupportReplyRole = 'admin' | 'member';

/**
 * Controls which prior conversation messages are quoted in an outbound admin
 * support reply email:
 * - `'last'` (default): quotes only the requester's single most recent message.
 * - `'all'`: quotes all prior public messages in the conversation (newest-first).
 * - `'none'`: sends only the admin's reply with no quoted prior messages.
 */
export type SupportEmailQuoteMode = 'last' | 'all' | 'none';

export interface ReplyToSupportThreadRequest {
  threadId: string;
  bodyText: string;
  attachments?: SupportAttachment[];
  // When true (default for admins), sends an email copy to the requester.
  sendEmail?: boolean;
  // Controls whether and how much prior conversation to quote in the outbound email.
  // Defaults to 'last' (only the requester's latest message, not full history).
  emailQuoteMode?: SupportEmailQuoteMode;
  // Deprecated shorthand alias kept for backward compatibility (false -> 'none', true -> 'last').
  includeLastMessageInEmail?: boolean;
  // Explicitly specifies whether the reply is sent from the admin view ('admin')
  // or member support view ('member'), allowing an admin testing their own thread
  // to send messages cleanly in either role.
  asRole?: SupportReplyRole;
  // Optional client-generated UUID for optimistic local-to-server reconciliation
  // and idempotent retry handling.
  clientMessageId?: string;
}

export interface ReplyToSupportThreadResponse {
  success: boolean;
  threadId: string;
  messageId: string;
  status: SupportThreadStatus;
  mailQueueDocId?: string;
  autoClaimed?: boolean;
}

export interface EditSupportMessageRequest {
  threadId: string;
  messageId: string;
  bodyText: string;
  asRole?: SupportReplyRole;
}

export interface EditSupportMessageResponse {
  success: boolean;
  threadId: string;
  messageId: string;
  /** True when the message had already been viewed and a revision was recorded in editHistory. */
  trackedEdit: boolean;
  editedAt?: string;
}

export interface MarkSupportMessagesViewedRequest {
  threadId: string;
  messageIds: string[];
  asRole: SupportReplyRole;
}

export interface MarkSupportMessagesViewedResponse {
  success: boolean;
  markedCount: number;
}

export interface ClaimSupportThreadRequest {
  threadId: string;
  force?: boolean;
}

export interface ClaimSupportThreadResponse {
  success: boolean;
  threadId: string;
  assigneeEmail: string;
  assigneeName: string;
  status: SupportThreadStatus;
}

export interface HandoffSupportThreadRequest {
  threadId: string;
  targetAdminEmail: string;
  note?: string;
}

export interface HandoffSupportThreadResponse {
  success: boolean;
  threadId: string;
  assigneeEmail: string;
  assigneeName: string;
  status: SupportThreadStatus;
}

export type SupportStatusAction =
  | 'complete'
  | 'reopen'
  | 'release'
  | 'archive'
  | 'delete'
  | 'mark_spam';

export interface UpdateSupportThreadStatusRequest {
  threadId: string;
  action: SupportStatusAction;
  note?: string;
}

export interface UpdateSupportThreadStatusResponse {
  success: boolean;
  threadId: string;
  status: SupportThreadStatus;
}

export interface AddSupportInternalNoteRequest {
  threadId: string;
  bodyText: string;
}

export interface AddSupportInternalNoteResponse {
  success: boolean;
  threadId: string;
  noteId: string;
}

export interface SaveSupportReplyDraftRequest {
  threadId: string;
  bodyText: string;
  emailQuoteMode?: SupportEmailQuoteMode;
  note?: string;
  source?: SupportReplyDraftSource;
}

export interface SaveSupportReplyDraftResponse {
  success: boolean;
  threadId: string;
  draft: SupportReplyDraft;
}

export interface DeleteSupportReplyDraftRequest {
  threadId: string;
}

export interface DeleteSupportReplyDraftResponse {
  success: boolean;
  threadId: string;
}

export interface LinkSupportThreadMemberRequest {
  threadId: string;
  memberDocId: string; // Pass '' to unlink
}

export interface LinkSupportThreadMemberResponse {
  success: boolean;
  threadId: string;
  memberDocId: string;
  memberId: string;
  memberName: string;
}

export interface MarkSupportThreadReadRequest {
  threadId: string;
  // Explicitly specifies which view is marking read ('admin' or 'member') so an
  // admin viewing their own thread clears only the matching side's unread flag.
  asRole?: SupportReplyRole;
}

export interface MarkSupportThreadReadResponse {
  success: boolean;
}

export interface UpdateSupportThreadSubjectRequest {
  threadId: string;
  /**
   * New subject text.
   * - When `asRole === 'admin'`, updates `adminThreadSubject` (empty string clears it).
   * - When `asRole === 'member'`, updates `requesterSpecifiedSubject` (2-200 chars).
   */
  subject: string;
  asRole: SupportReplyRole;
}

export interface UpdateSupportThreadSubjectResponse {
  success: boolean;
  threadId: string;
  requesterSpecifiedSubject: string;
  adminThreadSubject?: string;
}

export interface SyncInboundSupportEmailsResponse {
  success: boolean;
  configured: boolean;
  processedCount: number;
  skippedCount: number;
  errorCount: number;
  message?: string;
}

export interface DeleteSupportAttachmentRequest {
  threadId: string;
  messageId: string;
  attachmentId: string;
}

export interface DeleteSupportAttachmentResponse {
  success: boolean;
  threadId: string;
  messageId: string;
  attachmentId: string;
  hasAttachments: boolean;
}

export interface AnalyzeSupportThreadRequest {
  threadId: string;
  /** Optional admin instructions to steer or refine the drafted reply. */
  customInstructions?: string;
}

export interface AnalyzeSupportThreadResponse {
  success: boolean;
  threadId: string;
  model: string;
  summary: string;
  analysisPoints: string[];
  suggestedActions: string[];
  draftReply: string;
  memberContextUsed: boolean;
}

export interface SupportMergeCandidate {
  threadId: string;
  subject: string;
  requesterName: string;
  requesterEmail: string;
  status: SupportThreadStatus;
  channel: SupportChannel;
  lastMessageAt: string;
  lastMessagePreview: string;
  messageCount: number;
  assigneeName?: string;
  /** Deterministic match signals (e.g., "Same requester email", "Same linked member"). */
  matchReasons: string[];
  /** Deterministic relevance score used to order candidates before optional AI ranking. */
  matchScore: number;
  aiRecommended?: boolean;
  aiConfidence?: 'high' | 'medium' | 'low';
  aiReason?: string;
}

export interface SuggestSupportMergeRequest {
  sourceThreadId: string;
  /** When true, also inspects the most recent completed/archived threads (default false = active only). */
  includeCompleted?: boolean;
  /** Number of recent completed/archived threads to inspect when `includeCompleted` is true (default 20, max 30). */
  completedLimit?: number;
  /** When true, asks Gemini 4 Hydrogen to evaluate candidates and explain likely merge targets. */
  useAi?: boolean;
}

export interface SuggestSupportMergeResponse {
  success: boolean;
  sourceThreadId: string;
  candidates: SupportMergeCandidate[];
  usedAi: boolean;
  model?: string;
  activeCount: number;
  completedCount: number;
}

export interface MergeSupportThreadsRequest {
  sourceThreadId: string;
  targetThreadId: string;
  /** Reopen target thread if it was Completed/Archived (default true). */
  reopenTargetIfCompleted?: boolean;
}

export interface MergeSupportThreadsResponse {
  success: boolean;
  sourceThreadId: string;
  targetThreadId: string;
  movedMessageCount: number;
  movedNoteCount: number;
  targetStatus: SupportThreadStatus;
}

export type SupportSplitMode = 'move_messages' | 'extract_followup';

export interface SuggestSupportSplitRequest {
  threadId: string;
}

export interface SuggestSupportSplitResponse {
  success: boolean;
  threadId: string;
  model: string;
  suggestedSubject: string;
  suggestedCategory: SupportCategory;
  suggestedMode: SupportSplitMode;
  suggestedMessageIds: string[];
  suggestedOpeningText: string;
  rationale: string;
}

export interface SplitSupportThreadRequest {
  sourceThreadId: string;
  mode: SupportSplitMode;
  newSubject: string;
  category?: SupportCategory;
  /** Required when `mode === 'move_messages'`; must leave at least 1 message in the original thread. */
  messageIds?: string[];
  /** Required when `mode === 'extract_followup'`; text for the opening message of the new split thread. */
  openingText?: string;
  /** When true, assigns the newly created thread to the admin performing the split. */
  assignToSelf?: boolean;
}

export interface SplitSupportThreadResponse {
  success: boolean;
  sourceThreadId: string;
  newThreadId: string;
  movedMessageCount: number;
  mode: SupportSplitMode;
}

export interface UpdateSupportThreadParticipantsRequest {
  threadId: string;
  /** Desired full list of participant emails (requesterEmail is always preserved). */
  participantEmails: string[];
}

export interface UpdateSupportThreadParticipantsResponse {
  success: boolean;
  threadId: string;
  requesterEmail: string;
  participantEmails: string[];
}

export interface UpdateSupportThreadReplyByEmailRequest {
  threadId: string;
  replyByEmail: boolean;
}

export interface UpdateSupportThreadReplyByEmailResponse {
  success: boolean;
  threadId: string;
  replyByEmail: boolean;
}

export interface SupportAiSkillDoc {
  additionalInstructions: string;
  updatedAt?: string;
  updatedByEmail?: string;
  updatedByName?: string;
}

export interface GetSupportAiSkillResponse {
  success: boolean;
  baseSkillMarkdown: string;
  additionalInstructions: string;
  updatedAt?: string;
  updatedByEmail?: string;
  updatedByName?: string;
}

export interface SaveSupportAiSkillRequest {
  additionalInstructions: string;
}

export interface SaveSupportAiSkillResponse {
  success: boolean;
  additionalInstructions: string;
  updatedAt: string;
  updatedByEmail: string;
  updatedByName: string;
}

// ---------------------------------------------------------------------------
// Pure Helpers & Parsers
// ---------------------------------------------------------------------------

type ThreadSubjectFields = Partial<
  Pick<SupportThread, 'requesterSpecifiedSubject' | 'adminThreadSubject'>
> & { subject?: string };

/** Returns the requester's subject (with fallback to legacy `subject` field). */
export function getRequesterSubject(thread: ThreadSubjectFields): string {
  return (thread.requesterSpecifiedSubject || thread.subject || '(No Subject)').trim();
}

/** Admin primary subject: prefers `adminThreadSubject`, falls back to `requesterSpecifiedSubject`. */
export function getAdminDisplaySubject(thread: ThreadSubjectFields): string {
  return (thread.adminThreadSubject || '').trim() || getRequesterSubject(thread);
}

/** Small secondary reference subject for admins: requester's subject when admin set a different one. */
export function getAdminReferenceSubject(thread: ThreadSubjectFields): string | null {
  const adminSubj = (thread.adminThreadSubject || '').trim();
  const reqSubj = getRequesterSubject(thread);
  if (!adminSubj || adminSubj === reqSubj) return null;
  return reqSubj;
}

/** Member primary subject: prefers `requesterSpecifiedSubject`, falls back to `adminThreadSubject`. */
export function getMemberDisplaySubject(thread: ThreadSubjectFields): string {
  const reqSubj = (thread.requesterSpecifiedSubject || thread.subject || '').trim();
  return reqSubj || (thread.adminThreadSubject || '').trim() || '(No Subject)';
}

/** Small secondary reference subject for members: admin's subject when set and different from requester's. */
export function getMemberReferenceSubject(thread: ThreadSubjectFields): string | null {
  const adminSubj = (thread.adminThreadSubject || '').trim();
  const reqSubj = getRequesterSubject(thread);
  if (!adminSubj || adminSubj === reqSubj) return null;
  return adminSubj;
}

/** Extracts a normalized lowercase email from either `user@example.com` or `"Name" <user@example.com>`. */
export function extractNormalizedEmail(raw?: string): string {
  const input = (raw || '').trim();
  if (!input) return '';
  const angleMatch = input.match(/<([^<>@\s]+@[^<>@\s]+)>/);
  if (angleMatch) {
    return angleMatch[1].trim().toLowerCase();
  }
  const emailMatch = input.match(/([^\s<>,"']+@[^\s<>,"']+)/);
  return emailMatch ? emailMatch[1].trim().toLowerCase() : '';
}

export const LEGACY_SUPPORT_GROUP_EMAIL = 'web-helper-team@iliqchuan.com';

export const DEFAULT_SUPPORT_INTERNAL_EMAILS = new Set([
  'support@iliqchuan.com',
  LEGACY_SUPPORT_GROUP_EMAIL,
]);

/**
 * Returns all deduplicated, normalized lowercase participant email addresses on a thread
 * (primary `requesterEmail` first, followed by `participantEmails`, then `emailCc`),
 * excluding internal support mailbox/group addresses and any caller-supplied exclusions.
 */
export function getThreadParticipantEmails(
  thread: Partial<Pick<SupportThread, 'requesterEmail' | 'participantEmails' | 'emailCc'>>,
  excludedEmails: string[] = [],
): string[] {
  const excluded = new Set<string>(DEFAULT_SUPPORT_INTERNAL_EMAILS);
  for (const e of excludedEmails) {
    const norm = extractNormalizedEmail(e);
    if (norm) excluded.add(norm);
  }

  const seen = new Set<string>();
  const ordered: string[] = [];
  const pushEmail = (raw?: string) => {
    const norm = extractNormalizedEmail(raw);
    if (!norm || excluded.has(norm) || seen.has(norm)) return;
    seen.add(norm);
    ordered.push(norm);
  };

  pushEmail(thread.requesterEmail);
  for (const e of thread.participantEmails || []) pushEmail(e);
  for (const e of thread.emailCc || []) pushEmail(e);

  return ordered;
}

/**
 * Returns normalized additional participant email addresses beyond `requesterEmail`
 * (used for CCing everyone on outbound replies and rendering chips next to `From:`).
 */
export function getAdditionalParticipantEmails(
  thread: Partial<Pick<SupportThread, 'requesterEmail' | 'participantEmails' | 'emailCc'>>,
  excludedEmails: string[] = [],
): string[] {
  const primary = extractNormalizedEmail(thread.requesterEmail);
  return getThreadParticipantEmails(thread, excludedEmails).filter((e) => e !== primary);
}

/** Returns true if the thread has at least one valid non-support email address to reply to. */
export function hasThreadReplyableEmail(
  thread: Partial<Pick<SupportThread, 'requesterEmail' | 'participantEmails' | 'emailCc'>>,
  excludedEmails: string[] = [],
): boolean {
  return getThreadParticipantEmails(thread, excludedEmails).length > 0;
}

/** Returns true if this thread originated from email or contains any email-channel messages. */
export function hasThreadEmailMessages(
  thread: Partial<Pick<SupportThread, 'channel' | 'emailThreadId' | 'emailThreadIds'>>,
  messages?: ReadonlyArray<Pick<SupportMessage, 'channel'>>,
): boolean {
  if (thread.channel === SupportChannel.Email) return true;
  if (thread.emailThreadId) return true;
  if (Array.isArray(thread.emailThreadIds) && thread.emailThreadIds.length > 0) return true;
  if (Array.isArray(messages) && messages.some((m) => m.channel === SupportChannel.Email)) {
    return true;
  }
  return false;
}

/**
 * Resolves the effective per-thread `replyByEmail` setting:
 * - Always `false` if there is no associated email address to reply to.
 * - Honors an explicit persisted boolean on `thread.replyByEmail` when present.
 * - Otherwise defaults to `true` (so email-originated and email-linked threads send
 *   email replies by default unless an admin toggles the thread to portal-only).
 */
export function resolveThreadReplyByEmail(
  thread: Partial<
    Pick<
      SupportThread,
      | 'replyByEmail'
      | 'requesterEmail'
      | 'participantEmails'
      | 'emailCc'
    >
  >,
  excludedEmails: string[] = [],
): boolean {
  if (!hasThreadReplyableEmail(thread, excludedEmails)) {
    return false;
  }
  if (typeof thread.replyByEmail === 'boolean') {
    return thread.replyByEmail;
  }
  return true;
}

export function initSupportThread(): SupportThread {
  const now = new Date().toISOString();
  return {
    docId: '',
    requesterSpecifiedSubject: '',
    status: SupportThreadStatus.Open,
    channel: SupportChannel.InApp,
    category: SupportCategory.Other,
    requesterEmail: '',
    requesterName: '',
    lastMessagePreview: '',
    lastMessageAt: now,
    lastMessageRole: SupportMessageAuthorRole.Member,
    messageCount: 0,
    internalNoteCount: 0,
    hasAttachments: false,
    unreadByAdmin: true,
    unreadByMember: false,
    createdAt: now,
  };
}

export function firestoreDocToSupportThread(doc: GenericFsDoc): SupportThread {
  const data = (doc.data() || {}) as Partial<SupportThread> & { subject?: string };
  const requesterSpecifiedSubject = (
    data.requesterSpecifiedSubject ||
    data.subject ||
    ''
  ).trim();
  const adminThreadSubject = (data.adminThreadSubject || '').trim() || undefined;
  const normalizedParticipants = Array.isArray(data.participantEmails)
    ? Array.from(
        new Set(data.participantEmails.map((e) => extractNormalizedEmail(e)).filter(Boolean)),
      )
    : undefined;
  const thread: SupportThread = {
    ...initSupportThread(),
    ...data,
    docId: doc.id,
    requesterSpecifiedSubject,
    ...(adminThreadSubject ? { adminThreadSubject } : {}),
    ...(normalizedParticipants && normalizedParticipants.length > 0
      ? { participantEmails: normalizedParticipants }
      : {}),
  };
  if (!adminThreadSubject) {
    delete thread.adminThreadSubject;
  }
  return thread;
}

export function firestoreDocToSupportMessage(doc: GenericFsDoc): SupportMessage {
  const data = (doc.data() || {}) as Partial<SupportMessage>;
  return {
    docId: doc.id,
    threadId: data.threadId || '',
    schemaVersion: typeof data.schemaVersion === 'number' ? data.schemaVersion : 1,
    clientMessageId: data.clientMessageId,
    mergedFromThreadId: data.mergedFromThreadId,
    authorRole: data.authorRole || SupportMessageAuthorRole.Member,
    authorEmail: data.authorEmail || '',
    authorName: data.authorName || '',
    authorMemberDocId: data.authorMemberDocId,
    channel: data.channel || SupportChannel.InApp,
    bodyText: data.bodyText || '',
    bodyHtmlSanitized: data.bodyHtmlSanitized,
    emailMetadata: data.emailMetadata,
    attachments: Array.isArray(data.attachments) ? data.attachments : [],
    externalMessageId: data.externalMessageId,
    mailQueueDocId: data.mailQueueDocId,
    createdAt: data.createdAt || '',
    editedAt: data.editedAt,
    editHistory: Array.isArray(data.editHistory) ? data.editHistory : [],
    viewedByRecipient: data.viewedByRecipient,
    serverUpdatedAt: data.serverUpdatedAt,
  };
}

export function firestoreDocToSupportInternalNote(doc: GenericFsDoc): SupportInternalNote {
  const data = (doc.data() || {}) as Partial<SupportInternalNote>;
  return {
    docId: doc.id,
    threadId: data.threadId || '',
    kind: data.kind || SupportInternalNoteKind.Note,
    authorEmail: data.authorEmail || '',
    authorName: data.authorName || '',
    authorMemberDocId: data.authorMemberDocId,
    bodyText: data.bodyText || '',
    targetAdminEmail: data.targetAdminEmail,
    targetAdminName: data.targetAdminName,
    createdAt: data.createdAt || '',
  };
}

export function firestoreDocToSupportReplyDraft(doc: GenericFsDoc): SupportReplyDraft {
  const data = (doc.data() || {}) as Partial<SupportReplyDraft>;
  const quoteMode =
    data.emailQuoteMode === 'last' || data.emailQuoteMode === 'all' || data.emailQuoteMode === 'none'
      ? data.emailQuoteMode
      : undefined;
  const source =
    data.source === 'admin' || data.source === 'ai' || data.source === 'assistant'
      ? data.source
      : undefined;
  return {
    docId: doc.id,
    threadId: data.threadId || '',
    bodyText: data.bodyText || '',
    ...(quoteMode ? { emailQuoteMode: quoteMode } : {}),
    ...(data.note ? { note: data.note } : {}),
    ...(source ? { source } : {}),
    authorEmail: data.authorEmail || '',
    authorName: data.authorName || '',
    ...(data.authorMemberDocId ? { authorMemberDocId: data.authorMemberDocId } : {}),
    createdAt: data.createdAt || '',
    updatedAt: data.updatedAt || data.createdAt || '',
  };
}

/**
 * Formats the subtle thread reference token embedded in outbound support emails
 * so email replies can be matched even if a client strips In-Reply-To headers.
 */
export function formatSupportThreadRef(threadId: string): string {
  return `[Ref: #${threadId}]`;
}

/**
 * Extracts a support thread ID from a `[Ref: #<threadId>]` token in subject or body.
 */
export function extractSupportThreadRef(text: string): string | null {
  if (!text) return null;
  const match = text.match(/\[Ref:\s*#([A-Za-z0-9_-]{6,64})\]/i);
  return match ? match[1] : null;
}

/**
 * Normalizes an RFC 5322 Message-ID so angle brackets and surrounding whitespace
 * are consistent across outbound headers and inbound matching.
 */
export function normalizeEmailMessageId(raw?: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  const inner = trimmed.replace(/^<+/, '').replace(/>+$/, '').replace(/\s+/g, '');
  if (!inner) return '';
  return `<${inner}>`;
}

/**
 * Builds a deterministic RFC 5322 Message-ID for outbound portal support replies
 * encoding `threadId` and `messageId`, allowing O(1) exact thread matching when
 * email clients quote it in `In-Reply-To` or `References`.
 */
export function buildSupportReplyMessageId(
  threadId: string,
  messageId: string,
  fromAddress: string,
): string {
  const domain = (fromAddress || '').split('@')[1]?.trim().toLowerCase() || 'iliqchuan.com';
  return `<support.${threadId}.${messageId}@${domain}>`;
}

/**
 * Extracts the support `threadId` from any Message-ID matching the deterministic
 * `<support.<threadId>.<messageId>@<domain>>` format.
 */
export function extractSupportThreadIdFromMessageIds(messageIds: string[]): string | null {
  for (const raw of messageIds || []) {
    const normalized = normalizeEmailMessageId(raw);
    const match = normalized.match(
      /^<support\.([A-Za-z0-9_-]{3,64})\.([A-Za-z0-9_-]{1,64})@[^@\s>]+>$/i,
    );
    if (match) return match[1];
  }
  return null;
}

/**
 * Merges and deduplicates RFC 5322 Message-IDs while preserving the root (first)
 * Message-ID and the most recent entries up to `maxLen`.
 */
export function mergeEmailReferences(
  existing: string[] | undefined,
  added: string[],
  maxLen = 50,
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const raw of [...(existing || []), ...added]) {
    const normalized = normalizeEmailMessageId(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    ordered.push(normalized);
  }
  if (ordered.length <= maxLen) return ordered;
  return [ordered[0], ...ordered.slice(-(maxLen - 1))];
}

/**
 * Builds a clean single-line preview snippet for inbox list cards.
 */
export function makeSupportPreview(text: string, maxLen = 160): string {
  const cleaned = (text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function isQuoteReplyHeaderLine(line: string): boolean {
  return (
    /^On .+ wrote:\s*$/i.test(line) ||
    /^Am .+ schrieb .+:\s*$/i.test(line) ||
    /^Le .+ a écrit\s*:\s*$/i.test(line) ||
    /^El .+ escribió\s*:\s*$/i.test(line) ||
    /^Il .+ ha scritto\s*:\s*$/i.test(line) ||
    /^-{2,}\s*(Original Message|Forwarded message)\s*-{2,}$/i.test(line)
  );
}

function isGoogleGroupsFooterAt(lines: string[], index: number): boolean {
  return (
    lines[index].trim() === '--' &&
    lines
      .slice(index + 1, index + 4)
      .join(' ')
      .toLowerCase()
      .includes('you received this message because you are subscribed to the google groups')
  );
}

function isQuoteHeaderAt(lines: string[], index: number): { matched: boolean; lineSpan: number } {
  const trimmed = lines[index].trim();
  const nextTrimmed = (lines[index + 1] || '').trim();
  const joinedTwoLines = nextTrimmed ? `${trimmed} ${nextTrimmed}` : '';

  if (isQuoteReplyHeaderLine(trimmed)) {
    return { matched: true, lineSpan: 1 };
  }
  if (/^(On|Am|Le|El|Il)\s+/i.test(trimmed) && joinedTwoLines && isQuoteReplyHeaderLine(joinedTwoLines)) {
    return { matched: true, lineSpan: 2 };
  }
  if (/^From:\s+.+@.+$/i.test(trimmed) && index > 0 && /^(Sent|Date):\s+/i.test(nextTrimmed)) {
    return { matched: true, lineSpan: 1 };
  }
  if (/^Von:\s+.+@.+$/i.test(trimmed) && index > 0 && /^Gesendet:\s+/i.test(nextTrimmed)) {
    return { matched: true, lineSpan: 1 };
  }
  return { matched: false, lineSpan: 0 };
}

/**
 * Checks whether lines after a quote header contain genuine inline reply content
 * interleaved with `>`-quoted lines (or bottom-posted below `>` quotes when there
 * is no text above the header), as opposed to a continuous quoted block of the
 * full previous message(s).
 */
function hasInterleavedInlineReply(
  afterHeaderLines: string[],
  hasContentBeforeHeader: boolean,
): boolean {
  let seenQuote = false;
  let seenUnquotedAfterQuote = false;

  for (let i = 0; i < afterHeaderLines.length; i++) {
    if (isGoogleGroupsFooterAt(afterHeaderLines, i)) break;
    const trimmed = afterHeaderLines[i].trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('>')) {
      if (seenUnquotedAfterQuote) {
        // Interleaved: `> quote` -> `inline reply` -> `> quote`
        return true;
      }
      seenQuote = true;
    } else if (seenQuote) {
      seenUnquotedAfterQuote = true;
      if (!hasContentBeforeHeader) {
        // Bottom-posted or inline-only reply below the initial quote block
        return true;
      }
    }
  }
  return false;
}

/**
 * Strips common quoted email reply tails (`On ... wrote:`, `-----Original Message-----`,
 * Outlook `From:/Sent:` blocks, Google Groups footers, and trailing `>` quoted blocks)
 * so in-app chat bubbles show only the new message without duplicating past messages.
 *
 * When a sender writes genuine inline replies interleaved with `>`-quoted lines,
 * preserves the inline reply content while still trimming the trailing continuous
 * quoted tail (such as portal footers and older nested messages).
 *
 * Falls back to the trimmed original text if stripping would leave an empty string.
 */
export function stripQuotedEmailReply(rawText: string): string {
  if (!rawText) return '';
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';

  const lines = normalized.split('\n');
  const kept: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    if (isGoogleGroupsFooterAt(lines, i)) {
      break;
    }

    const header = isQuoteHeaderAt(lines, i);
    if (header.matched) {
      const afterLines = lines.slice(i + header.lineSpan);
      const hasContentBefore = kept.some(
        (l) => l.trim().length > 0 && !/^_{10,}$/.test(l.trim()),
      );
      if (hasInterleavedInlineReply(afterLines, hasContentBefore)) {
        // Preserve inline replies interleaved with `>` quotes; skip the wrapper
        // header line and continue collecting until any Google Groups footer,
        // then trim the trailing continuous quoted tail below.
        i += header.lineSpan - 1;
        continue;
      }
      break;
    }

    kept.push(lineAt(lines, i));
  }

  // Trim trailing quoted `>` lines, Outlook horizontal underscore dividers, and blank lines
  while (
    kept.length > 0 &&
    (kept[kept.length - 1].trim() === '' ||
      kept[kept.length - 1].trim().startsWith('>') ||
      /^_{10,}$/.test(kept[kept.length - 1].trim()))
  ) {
    kept.pop();
  }

  const result = kept.join('\n').trim();
  return result || normalized;
}

function lineAt(lines: string[], i: number): string {
  return lines[i];
}

/**
 * Detects automated bounces, out-of-office responders, and mailer-daemon messages
 * so inbound email sync does not pollute the active admin support queue.
 */
export function isAutoReplyOrBounce(
  headers: Record<string, string>,
  fromEmail: string,
): boolean {
  const lowerFrom = (fromEmail || '').trim().toLowerCase();
  if (
    lowerFrom.startsWith('mailer-daemon@') ||
    lowerFrom.startsWith('postmaster@') ||
    lowerFrom.includes('noreply-spamdigest@')
  ) {
    return true;
  }

  const lowerHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers || {})) {
    lowerHeaders[k.toLowerCase()] = (v || '').toLowerCase();
  }

  const autoSubmitted = lowerHeaders['auto-submitted'] || '';
  if (autoSubmitted && autoSubmitted !== 'no') {
    return true;
  }

  const xAutoResponse = lowerHeaders['x-auto-response-suppress'] || '';
  if (xAutoResponse.includes('oof') || xAutoResponse.includes('auto')) {
    return true;
  }

  const precedence = lowerHeaders['precedence'] || '';
  if (precedence === 'auto_reply' || precedence === 'junk') {
    return true;
  }

  if (lowerHeaders['x-failed-recipients']) {
    return true;
  }

  return false;
}

export const SUPPORT_CATEGORY_LABELS: Record<SupportCategory, string> = {
  [SupportCategory.Videos]: 'Videos on Demand',
  [SupportCategory.Membership]: 'Membership & Billing',
  [SupportCategory.Events]: 'Events & Workshops',
  [SupportCategory.Gradings]: 'Gradings',
  [SupportCategory.Login]: 'Login & Account',
  [SupportCategory.Other]: 'General Question',
};

/** Computes the ISO timestamp 30 days after `deletedAtIso` when a deleted thread should be permanently purged. */
export function computeSupportPurgeAfterIso(deletedAtIso: string): string {
  const baseMs = Date.parse(deletedAtIso);
  const effectiveMs = Number.isFinite(baseMs) ? baseMs : Date.now();
  return new Date(effectiveMs + DELETED_SUPPORT_THREAD_RETENTION_MS).toISOString();
}

/** Returns whole days remaining (rounded up, minimum 0) before a deleted support thread is permanently purged. */
export function supportDaysUntilPurge(purgeAfterAt?: string, nowMs = Date.now()): number {
  if (!purgeAfterAt) return DELETED_SUPPORT_THREAD_RETENTION_DAYS;
  const targetMs = Date.parse(purgeAfterAt);
  if (!Number.isFinite(targetMs)) return DELETED_SUPPORT_THREAD_RETENTION_DAYS;
  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) return 0;
  return Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
}
