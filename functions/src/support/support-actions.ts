/* support-actions.ts
 *
 * Core business logic and Callable Cloud Functions for the unified Support Inbox
 * & In-App Admin Chat platform.
 *
 * Security model:
 * - All writes to `support_threads`, `messages`, and `internal_notes` go through
 *   these server-validated functions (direct client writes are denied in firestore.rules).
 * - Internal notes live in a separate `internal_notes` subcollection readable only
 *   by admins.
 * - Claiming (`claimSupportThread`) uses a Firestore transaction so two admins
 *   cannot accidentally accept the same unassigned thread.
 */

import { onCall, HttpsError, CallableRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import * as admin from 'firebase-admin';
import * as logger from 'firebase-functions/logger';
import { allowedOrigins, assertAdmin, getUserMemberDocIds, verifiedAuthEmail } from '../common';
import { environment } from '../environment/environment';
import { FirestoreCollection, FirestoreSubcollection } from '../data-model/collections';
import { normalizeEmail } from '../data-model/email';
import { Member } from '../data-model/members';
import { ACL } from '../data-model/system';
import {
  FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION,
  FEATURE_FLAGS_DOC_PATH,
  FeatureFlagAllowlistEntry,
  FeatureFlagsDoc,
  FeatureKey,
  isAclActiveInstructor,
  isAclActiveMember,
  isFeatureEnabled,
} from '../data-model/feature-flags';
import {
  MailDeliveryState,
  MailQueueDoc,
  TransactionalEmailKey,
} from '../data-model/mail';
import {
  NotificationAudience,
  NotificationKind,
} from '../data-model/notifications';
import {
  AddSupportInternalNoteRequest,
  AddSupportInternalNoteResponse,
  ClaimSupportThreadRequest,
  ClaimSupportThreadResponse,
  CreateSupportThreadRequest,
  CreateSupportThreadResponse,
  DeleteSupportAttachmentRequest,
  DeleteSupportAttachmentResponse,
  EditSupportMessageRequest,
  EditSupportMessageResponse,
  HandoffSupportThreadRequest,
  HandoffSupportThreadResponse,
  LinkSupportThreadMemberRequest,
  LinkSupportThreadMemberResponse,
  MarkSupportMessagesViewedRequest,
  MarkSupportMessagesViewedResponse,
  MarkSupportThreadReadRequest,
  MarkSupportThreadReadResponse,
  ReplyToSupportThreadRequest,
  ReplyToSupportThreadResponse,
  SUPPORT_MESSAGE_SCHEMA_VERSION,
  SupportAttachment,
  SupportCategory,
  SupportChannel,
  SupportInternalNote,
  SupportInternalNoteKind,
  SupportMessage,
  SupportMessageAuthorRole,
  SupportMessageRevision,
  SupportMessageViewReceipt,
  SupportThread,
  SupportThreadStatus,
  UpdateSupportThreadStatusRequest,
  UpdateSupportThreadStatusResponse,
  UpdateSupportThreadSubjectRequest,
  UpdateSupportThreadSubjectResponse,
  buildSupportReplyMessageId,
  computeSupportPurgeAfterIso,
  formatSupportThreadRef,
  getAdminDisplaySubject,
  getMemberDisplaySubject,
  getRequesterSubject,
  makeSupportPreview,
  mergeEmailReferences,
  normalizeEmailMessageId,
} from '../data-model/support';
import { createMemberNotification } from '../notifications';
import { supportMarkdownToHtml, unescapeMarkdownForPlainText } from '../email-markdown';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_SUBJECT_LEN = 200;
const MAX_BODY_LEN = 10000;
const MAX_ATTACHMENTS = 10;
const GUEST_RATE_LIMIT_PER_HOUR = 5;

export interface ResolvedMemberRef {
  memberDocId: string;
  memberId: string;
  name: string;
}

export interface SupportCallerContext {
  email: string;
  isAdmin: boolean;
  memberDocIds: string[];
  memberDocId?: string;
  memberId?: string;
  displayName: string;
}

export interface AdminDirectoryEntry {
  email: string;
  memberDocIds: string[];
  displayName: string;
}

/**
 * Returns email lookup variants including `@gmail.com` <-> `@googlemail.com`
 * equivalence so member auto-matching catches both forms.
 */
export function emailLookupVariants(rawEmail: string): string[] {
  const email = normalizeEmail(rawEmail);
  if (!email) return [];
  const variants = [email];
  if (email.endsWith('@googlemail.com')) {
    variants.push(email.replace(/@googlemail\.com$/, '@gmail.com'));
  } else if (email.endsWith('@gmail.com')) {
    variants.push(email.replace(/@gmail\.com$/, '@googlemail.com'));
  }
  return variants;
}

/**
 * Resolves a member profile from an email address (checking ACL first, then
 * `/members` `emails` array across gmail/googlemail variants). Returns null if none.
 */
export async function resolveMemberByEmailOptional(
  db: admin.firestore.Firestore,
  rawEmail: string,
): Promise<ResolvedMemberRef | null> {
  const variants = emailLookupVariants(rawEmail);
  for (const email of variants) {
    const aclSnap = await db.collection(FirestoreCollection.Acl).doc(email).get();
    if (aclSnap.exists) {
      const acl = aclSnap.data() as ACL;
      const firstId = acl.memberDocIds?.[0];
      if (firstId) {
        const mSnap = await db.collection(FirestoreCollection.Members).doc(firstId).get();
        if (mSnap.exists) {
          const m = mSnap.data() as Member;
          return {
            memberDocId: mSnap.id,
            memberId: m.memberId || '',
            name: (m.name || '').trim(),
          };
        }
      }
    }
    const q = await db
      .collection(FirestoreCollection.Members)
      .where('emails', 'array-contains', email)
      .limit(1)
      .get();
    if (!q.empty) {
      const doc = q.docs[0];
      const m = doc.data() as Member;
      return {
        memberDocId: doc.id,
        memberId: m.memberId || '',
        name: (m.name || '').trim(),
      };
    }
  }
  return null;
}

/**
 * Loads all active admins from `/acl` (`isAdmin == true`) along with their
 * linked memberDocIds and display names.
 */
export async function getActiveAdmins(
  db: admin.firestore.Firestore,
): Promise<AdminDirectoryEntry[]> {
  const snap = await db
    .collection(FirestoreCollection.Acl)
    .where('isAdmin', '==', true)
    .get();

  const entries: AdminDirectoryEntry[] = [];
  for (const doc of snap.docs) {
    const acl = doc.data() as ACL;
    const memberDocIds = acl.memberDocIds || [];
    let displayName = doc.id;
    if (memberDocIds.length > 0) {
      const mSnap = await db.collection(FirestoreCollection.Members).doc(memberDocIds[0]).get();
      if (mSnap.exists) {
        const m = mSnap.data() as Member;
        if (m.name?.trim()) {
          displayName = m.name.trim();
        }
      }
    }
    entries.push({
      email: doc.id,
      memberDocIds,
      displayName,
    });
  }
  return entries;
}

export async function isActiveAdminEmail(
  db: admin.firestore.Firestore,
  email: string,
): Promise<boolean> {
  const variants = emailLookupVariants(email);
  if (variants.length === 0) return false;

  const checked = new Set<string>();
  for (const variant of variants) {
    checked.add(variant);
    const aclSnap = await db.collection(FirestoreCollection.Acl).doc(variant).get();
    if (aclSnap.exists && aclSnap.data()?.isAdmin === true) {
      return true;
    }
  }

  // Also check sibling emails on the same member profile (e.g. an admin whose
  // primary @gmail.com has isAdmin: true emailing from a linked @iliqchuan.com address).
  const resolved = await resolveMemberByEmailOptional(db, variants[0]);
  if (resolved?.memberDocId) {
    const memberSnap = await db
      .collection(FirestoreCollection.Members)
      .doc(resolved.memberDocId)
      .get();
    if (memberSnap.exists) {
      const member = memberSnap.data() as Member;
      for (const rawSibling of member.emails || []) {
        for (const siblingVariant of emailLookupVariants(rawSibling)) {
          if (checked.has(siblingVariant)) continue;
          checked.add(siblingVariant);
          const aclSnap = await db
            .collection(FirestoreCollection.Acl)
            .doc(siblingVariant)
            .get();
          if (aclSnap.exists && aclSnap.data()?.isAdmin === true) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

function sanitizeAttachments(
  raw: SupportAttachment[] | undefined,
  allowedPrefixes: string[],
): SupportAttachment[] {
  if (!Array.isArray(raw) || allowedPrefixes.length === 0) return [];
  return raw
    .slice(0, MAX_ATTACHMENTS)
    .filter((a) => {
      if (!a || typeof a.storagePath !== 'string' || typeof a.fileName !== 'string') {
        return false;
      }
      const path = a.storagePath.trim();
      const lower = path.toLowerCase();
      if (
        !a.fileName.trim() ||
        path.includes('..') ||
        path.includes('\\') ||
        lower.includes('%2e') ||
        lower.includes('%2f')
      ) {
        return false;
      }
      const matchedPrefix = allowedPrefixes.find((prefix) => path.startsWith(prefix));
      if (!matchedPrefix) return false;
      const tail = path.slice(matchedPrefix.length);
      // Tail must be a single non-empty filename segment directly under the allowed prefix
      return tail.length > 0 && !tail.includes('/');
    })
    .map((a) => ({
      id: (a.id || `att_${Date.now()}`).slice(0, 64),
      fileName: a.fileName.trim().slice(0, 200),
      contentType: (a.contentType || 'application/octet-stream').slice(0, 120),
      sizeBytes: typeof a.sizeBytes === 'number' && a.sizeBytes >= 0 ? a.sizeBytes : 0,
      storagePath: a.storagePath.trim(),
    }));
}

function validateCategory(raw?: SupportCategory | string): SupportCategory {
  if (raw && Object.values(SupportCategory).includes(raw as SupportCategory)) {
    return raw as SupportCategory;
  }
  return SupportCategory.Other;
}

const ADMIN_SUPPORT_NOTIFICATION_KINDS = new Set<NotificationKind>([
  NotificationKind.SupportThreadNew,
  NotificationKind.SupportThreadAssigned,
  NotificationKind.SupportThreadMemberReplied,
]);

/**
 * Produces a clean plain-text single-line snippet safe for inline quotation in
 * notification markdown (strips markdown syntax, collapses whitespace, replaces
 * double quotes with single quotes, and truncates cleanly).
 */
export function makeSupportNotificationSnippet(text: string, maxLen = 120): string {
  const plain = (text || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`~#>]/g, '')
    .replace(/"/g, "'");
  return makeSupportPreview(plain, maxLen);
}

/**
 * Resolves all active memberDocIds for a thread's assigned admin (or returns []
 * when unassigned or no longer an active admin).
 */
export async function resolveAssigneeMemberDocIds(
  db: admin.firestore.Firestore,
  thread: Pick<SupportThread, 'assigneeEmail' | 'assigneeMemberDocId'>,
): Promise<string[]> {
  const assigneeEmail = normalizeEmail(thread.assigneeEmail);
  if (!assigneeEmail) return [];
  const aclSnap = await db.collection(FirestoreCollection.Acl).doc(assigneeEmail).get();
  if (!aclSnap.exists || aclSnap.data()?.isAdmin !== true) {
    return [];
  }
  const acl = aclSnap.data() as ACL;
  const ids = Array.isArray(acl.memberDocIds)
    ? acl.memberDocIds.filter((id): id is string => Boolean(id))
    : [];
  if (ids.length > 0) return Array.from(new Set(ids));
  return thread.assigneeMemberDocId ? [thread.assigneeMemberDocId] : [];
}

/**
 * Fans out a notification to a set of member doc IDs (deduplicated).
 */
export async function notifyMemberDocIds(
  db: admin.firestore.Firestore,
  memberDocIds: string[],
  notification: Parameters<typeof createMemberNotification>[2],
): Promise<void> {
  const uniqueIds = Array.from(new Set(memberDocIds.filter((id) => Boolean(id))));
  await Promise.all(
    uniqueIds.map(async (memberDocId) => {
      try {
        await createMemberNotification(db, memberDocId, notification);
      } catch (err) {
        logger.warn(`Failed to write support notification to member ${memberDocId}:`, err);
      }
    }),
  );
}

/**
 * Best-effort dismissal of active admin support notifications for all admins
 * except `keepMemberDocIds` so only the assigned owner keeps an active alert.
 * Dismisses both the unified `${threadId}_support` doc (when it holds an
 * admin-side kind) and the legacy `${threadId}_support_new` doc.
 */
async function dismissAdminNotificationsForOtherAdmins(
  db: admin.firestore.Firestore,
  threadId: string,
  keepMemberDocIds: string[],
): Promise<void> {
  const admins = await getActiveAdmins(db);
  const exclude = new Set(keepMemberDocIds);
  const candidateDocIds = [`${threadId}_support`, `${threadId}_support_new`];
  const targetMemberIds = new Set<string>();
  for (const a of admins) {
    for (const id of a.memberDocIds) {
      if (!exclude.has(id)) targetMemberIds.add(id);
    }
  }
  await Promise.all(
    Array.from(targetMemberIds).map(async (mId) => {
      for (const notifDocId of candidateDocIds) {
        try {
          const ref = db
            .collection(FirestoreCollection.Members)
            .doc(mId)
            .collection(FirestoreSubcollection.Notifications)
            .doc(notifDocId);
          const snap = await ref.get();
          const data = snap.data();
          if (
            snap.exists &&
            data?.dismissed !== true &&
            ADMIN_SUPPORT_NOTIFICATION_KINDS.has(data?.kind as NotificationKind)
          ) {
            await ref.update({ dismissed: true });
          }
        } catch (err) {
          logger.warn(`Failed to dismiss ${notifDocId} notification for member ${mId}:`, err);
        }
      }
    }),
  );
}

export interface QueuedSupportReplyEmail {
  mailQueueDocId: string;
  messageIdHeader: string;
}

/**
 * Queues an outbound threaded email in `/mail` when an admin replies to a support thread.
 * Includes the replying admin's specific name, Reply-To web-helper-team@iliqchuan.com,
 * deterministic RFC 5322 Message-ID + threading headers, escaped Markdown HTML,
 * attachments, and loop-prevention headers.
 */
export async function queueSupportReplyEmail(
  db: admin.firestore.Firestore,
  params: {
    thread: SupportThread;
    messageId: string;
    adminName: string;
    bodyText: string;
    attachments?: SupportAttachment[];
  },
): Promise<QueuedSupportReplyEmail | undefined> {
  const fromAddress = environment.email?.from;
  if (!fromAddress || !params.thread.requesterEmail) {
    return undefined;
  }

  const appBase = (environment.links?.appBase || 'https://app.iliqchuan.com').replace(/\/+$/, '');
  const contactEmail = environment.email?.contact || 'web-helper-team@iliqchuan.com';
  const refTag = formatSupportThreadRef(params.thread.docId);
  const rawSubject = getMemberDisplaySubject(params.thread) || 'Your Support Request';
  const subjectPrefix = rawSubject.toLowerCase().startsWith('re:') ? rawSubject : `Re: ${rawSubject}`;
  const subject = subjectPrefix.includes(refTag) ? subjectPrefix : `${subjectPrefix} ${refTag}`;

  const attachments = Array.isArray(params.attachments) ? params.attachments : [];
  const threadUrl = `${appBase}/support/${params.thread.docId}`;
  const bodyLines = [params.bodyText.trim()];
  if (attachments.length > 0) {
    bodyLines.push('', `**Attachments:** ${attachments.map((a) => a.fileName).join(', ')}`);
  }
  bodyLines.push(
    '',
    '---',
    `You can reply directly to this email or continue the conversation in the [Members Portal](${threadUrl}).`,
    '',
    `Reference: ${refTag}`,
  );
  const markdownBody = bodyLines.join('\n');
  const plainTextBody = unescapeMarkdownForPlainText(markdownBody);
  const htmlBody = supportMarkdownToHtml(markdownBody);

  const messageIdHeader = buildSupportReplyMessageId(
    params.thread.docId,
    params.messageId,
    fromAddress,
  );

  const headers: Record<string, string> = {
    'Message-ID': messageIdHeader,
    'X-ILC-Support-Thread-Id': params.thread.docId,
    'X-ILC-Support-Message-Id': params.messageId,
  };
  const lastMsgId = normalizeEmailMessageId(params.thread.lastEmailMessageId);
  if (lastMsgId) {
    headers['In-Reply-To'] = lastMsgId;
    const refs = mergeEmailReferences(params.thread.emailReferences, [lastMsgId]);
    if (refs.length > 0) {
      headers['References'] = refs.join(' ');
    }
  } else if (Array.isArray(params.thread.emailReferences) && params.thread.emailReferences.length > 0) {
    const refs = mergeEmailReferences(params.thread.emailReferences, []);
    if (refs.length > 0) {
      headers['In-Reply-To'] = refs[refs.length - 1];
      headers['References'] = refs.join(' ');
    }
  }

  const mailRef = db.collection(FirestoreCollection.Mail).doc();
  const mailDoc: MailQueueDoc = {
    to: params.thread.requesterEmail,
    from: fromAddress,
    fromName: `${params.adminName} — ILC Support`,
    replyTo: contactEmail,
    subject,
    headers,
    ...(attachments.length > 0
      ? {
          attachments: attachments.map((a) => ({
            fileName: a.fileName,
            contentType: a.contentType,
            storagePath: a.storagePath,
            sizeBytes: a.sizeBytes,
          })),
        }
      : {}),
    message: {
      subject,
      text: plainTextBody,
      html: htmlBody,
    },
    status: MailDeliveryState.Pending,
    delivery: {
      state: MailDeliveryState.Pending,
      attempts: 0,
      error: null,
    },
    templateKey: TransactionalEmailKey.SupportAdminReply,
    metadata: {
      supportThreadId: params.thread.docId,
      supportMessageId: params.messageId,
      repliedBy: params.adminName,
      queuedAt: new Date().toISOString(),
    },
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  await mailRef.set(mailDoc);
  return {
    mailQueueDocId: mailRef.id,
    messageIdHeader,
  };
}

// ---------------------------------------------------------------------------
// Core Testable Action Implementations
// ---------------------------------------------------------------------------

/**
 * Enforces the `supportChat` feature rollout stage (from `/system/feature-flags`
 * and `/system/feature-flags/allowlists/{email}`) before allowing a new thread
 * to be created via the app.
 */
export async function assertSupportChatEnabledForCaller(
  db: admin.firestore.Firestore,
  caller: SupportCallerContext | null,
): Promise<void> {
  const flagsSnap = await db.doc(FEATURE_FLAGS_DOC_PATH).get();
  const flagsDoc = flagsSnap.exists ? (flagsSnap.data() as Partial<FeatureFlagsDoc>) : null;

  let isAdmin = false;
  let isActiveInstructor = false;
  let isActiveMember = false;
  let isAllowlisted = false;

  if (caller) {
    const email = normalizeEmail(caller.email);
    const [aclSnap, allowSnap] = await Promise.all([
      db.collection(FirestoreCollection.Acl).doc(email).get(),
      db.doc(`${FEATURE_FLAGS_DOC_PATH}/${FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION}/${email}`).get(),
    ]);
    const acl = aclSnap.exists ? (aclSnap.data() as Partial<ACL>) : null;
    const allow = allowSnap.exists
      ? (allowSnap.data() as Partial<FeatureFlagAllowlistEntry>)
      : null;

    isAdmin = caller.isAdmin || acl?.isAdmin === true;
    isActiveInstructor = isAclActiveInstructor(acl);
    isActiveMember = isAclActiveMember(acl);
    isAllowlisted = Array.isArray(allow?.features) && allow.features.includes(FeatureKey.SupportChat);
  }

  const allowed = isFeatureEnabled(FeatureKey.SupportChat, flagsDoc, {
    isSignedIn: Boolean(caller),
    isAdmin,
    isActiveInstructor,
    isActiveMember,
    isAllowlisted,
  });

  if (!allowed) {
    throw new HttpsError(
      'permission-denied',
      'In-app support chat is currently in early access. Please email web-helper-team@iliqchuan.com for assistance.',
    );
  }
}

export async function createSupportThreadCore(
  db: admin.firestore.Firestore,
  caller: SupportCallerContext | null,
  req: CreateSupportThreadRequest,
): Promise<CreateSupportThreadResponse> {
  // Honeypot anti-spam trap for guest submissions
  if (req.website && req.website.trim().length > 0) {
    throw new HttpsError('invalid-argument', 'Invalid submission.');
  }

  await assertSupportChatEnabledForCaller(db, caller);

  const subject = (req.subject || '').trim();
  const bodyText = (req.bodyText || '').trim();
  if (subject.length < 2 || subject.length > MAX_SUBJECT_LEN) {
    throw new HttpsError(
      'invalid-argument',
      `Subject must be between 2 and ${MAX_SUBJECT_LEN} characters.`,
    );
  }
  if (bodyText.length < 1 || bodyText.length > MAX_BODY_LEN) {
    throw new HttpsError(
      'invalid-argument',
      `Message must be between 1 and ${MAX_BODY_LEN} characters.`,
    );
  }

  let requesterEmail: string;
  let requesterName: string;
  let memberDocId: string | undefined;
  let memberId: string | undefined;
  let authorRole: SupportMessageAuthorRole;

  if (caller) {
    requesterEmail = normalizeEmail(caller.email);
    const resolved = await resolveMemberByEmailOptional(db, requesterEmail);
    memberDocId = caller.memberDocId || resolved?.memberDocId;
    memberId = caller.memberId || resolved?.memberId;
    requesterName = resolved?.name || caller.displayName || requesterEmail;
    authorRole = SupportMessageAuthorRole.Member;
  } else {
    requesterEmail = normalizeEmail(req.guestEmail);
    requesterName = (req.guestName || '').trim().slice(0, 120);
    if (!requesterEmail || !EMAIL_PATTERN.test(requesterEmail)) {
      throw new HttpsError('invalid-argument', 'Please provide a valid email address.');
    }
    if (!requesterName) {
      requesterName = requesterEmail.split('@')[0];
    }

    // Rate-limit guest submissions per email (max 5/hour)
    const oneHourAgoIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const recentSnap = await db
      .collection(FirestoreCollection.SupportThreads)
      .where('requesterEmail', '==', requesterEmail)
      .where('lastMessageAt', '>=', oneHourAgoIso)
      .get();
    if (recentSnap.size >= GUEST_RATE_LIMIT_PER_HOUR) {
      throw new HttpsError(
        'resource-exhausted',
        'Too many support requests submitted recently. Please wait before sending another.',
      );
    }

    const resolved = await resolveMemberByEmailOptional(db, requesterEmail);
    memberDocId = resolved?.memberDocId;
    memberId = resolved?.memberId;
    if (resolved?.name && requesterName === requesterEmail.split('@')[0]) {
      requesterName = resolved.name;
    }
    authorRole = SupportMessageAuthorRole.Guest;
  }

  // Only authenticated users can attach pre-uploaded Storage files from their own pending folder
  const attachments = caller
    ? sanitizeAttachments(req.attachments, [`support/pending/${requesterEmail}/`])
    : [];
  const category = validateCategory(req.category);
  const nowIso = new Date().toISOString();

  const threadRef = db.collection(FirestoreCollection.SupportThreads).doc();
  const messageRef = threadRef.collection(FirestoreSubcollection.Messages).doc();

  const threadData: Omit<SupportThread, 'docId'> = {
    requesterSpecifiedSubject: subject,
    status: SupportThreadStatus.Open,
    channel: SupportChannel.InApp,
    category,
    requesterEmail,
    requesterName,
    ...(memberDocId ? { memberDocId } : {}),
    ...(memberId ? { memberId } : {}),
    lastMessagePreview: makeSupportPreview(bodyText),
    lastMessageAt: nowIso,
    lastMessageRole: authorRole,
    messageCount: 1,
    internalNoteCount: 0,
    hasAttachments: attachments.length > 0,
    unreadByAdmin: true,
    unreadByMember: false,
    createdAt: nowIso,
    lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
  };

  const messageData: Omit<SupportMessage, 'docId'> = {
    threadId: threadRef.id,
    schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
    authorRole,
    authorEmail: requesterEmail,
    authorName: requesterName,
    ...(memberDocId ? { authorMemberDocId: memberDocId } : {}),
    channel: SupportChannel.InApp,
    bodyText,
    attachments,
    createdAt: nowIso,
    editHistory: [],
    serverUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  const batch = db.batch();
  batch.set(threadRef, threadData);
  batch.set(messageRef, messageData);
  await batch.commit();

  // Notify all admins of the new unassigned thread
  const admins = await getActiveAdmins(db);
  const adminMemberDocIds = admins.flatMap((a) => a.memberDocIds);
  const memberBadge = memberId ? ` (${memberId})` : '';
  const snippet = makeSupportNotificationSnippet(bodyText);
  await notifyMemberDocIds(db, adminMemberDocIds, {
    kind: NotificationKind.SupportThreadNew,
    audience: NotificationAudience.Admin,
    markdown: `New support message: [${subject}](/admin/support/${threadRef.id}) — **${requesterName}${memberBadge}**: "${snippet}"`,
    createdAt: nowIso,
    dismissed: false,
    data: {
      threadId: threadRef.id,
      subject,
      messageId: messageRef.id,
      requesterName,
      actorName: requesterName,
      latestSnippet: snippet,
    },
  });

  logger.info('Created support thread', {
    threadId: threadRef.id,
    requesterEmail,
    authorRole,
    category,
  });

  return {
    success: true,
    threadId: threadRef.id,
    messageId: messageRef.id,
    status: SupportThreadStatus.Open,
  };
}

export async function replyToSupportThreadCore(
  db: admin.firestore.Firestore,
  caller: SupportCallerContext,
  req: ReplyToSupportThreadRequest,
): Promise<ReplyToSupportThreadResponse> {
  const threadId = (req.threadId || '').trim();
  const bodyText = (req.bodyText || '').trim();
  if (!threadId) {
    throw new HttpsError('invalid-argument', 'threadId is required.');
  }
  if (bodyText.length < 1 || bodyText.length > MAX_BODY_LEN) {
    throw new HttpsError(
      'invalid-argument',
      `Reply must be between 1 and ${MAX_BODY_LEN} characters.`,
    );
  }

  const threadRef = db.collection(FirestoreCollection.SupportThreads).doc(threadId);
  const threadSnap = await threadRef.get();
  if (!threadSnap.exists) {
    throw new HttpsError('not-found', 'Support thread not found.');
  }
  const thread = { ...(threadSnap.data() as SupportThread), docId: threadSnap.id };

  const callerEmail = normalizeEmail(caller.email);
  const isRequester =
    callerEmail === thread.requesterEmail ||
    (Boolean(thread.memberDocId) && caller.memberDocIds.includes(thread.memberDocId!));

  if (!caller.isAdmin && !isRequester) {
    throw new HttpsError('permission-denied', 'You do not have access to this conversation.');
  }

  // Determine whether caller is acting as Admin or Member.
  // When an explicit `asRole` is supplied by the UI ('member' from /support/:id,
  // 'admin' from /admin/support/:id), honor it after verifying permissions so an
  // admin who is also the thread requester can cleanly send messages in either role.
  let actingAsAdmin: boolean;
  if (req.asRole === 'member') {
    if (!isRequester) {
      throw new HttpsError(
        'permission-denied',
        'Only the thread requester can reply in the member role.',
      );
    }
    actingAsAdmin = false;
  } else if (req.asRole === 'admin') {
    if (!caller.isAdmin) {
      throw new HttpsError(
        'permission-denied',
        'Admin privileges are required to reply as an administrator.',
      );
    }
    actingAsAdmin = true;
  } else {
    actingAsAdmin = caller.isAdmin;
  }
  const attachments = sanitizeAttachments(req.attachments, [
    `support/${threadId}/attachments/`,
    `support/pending/${callerEmail}/`,
  ]);
  const clientMessageId = (req.clientMessageId || '').trim().slice(0, 100);
  if (clientMessageId) {
    const existingSnap = await threadRef
      .collection(FirestoreSubcollection.Messages)
      .where('clientMessageId', '==', clientMessageId)
      .limit(1)
      .get();
    if (!existingSnap.empty) {
      const existingDoc = existingSnap.docs[0];
      const existingData = existingDoc.data() as Partial<SupportMessage>;
      const existingIsAdmin = existingData.authorRole === SupportMessageAuthorRole.Admin;
      if (existingData.authorEmail === callerEmail && existingIsAdmin === actingAsAdmin) {
        return {
          success: true,
          threadId,
          messageId: existingDoc.id,
          status: thread.status,
          ...(existingData.mailQueueDocId ? { mailQueueDocId: existingData.mailQueueDocId } : {}),
        };
      }
    }
  }
  const nowIso = new Date().toISOString();
  const messageRef = threadRef.collection(FirestoreSubcollection.Messages).doc();

  if (actingAsAdmin) {
    const adminName = caller.displayName || callerEmail;
    let autoClaimed = false;
    let nextStatus = SupportThreadStatus.WaitingOnMember;
    const threadUpdate: Record<string, unknown> = {
      status: nextStatus,
      lastMessagePreview: makeSupportPreview(bodyText),
      lastMessageAt: nowIso,
      lastMessageRole: SupportMessageAuthorRole.Admin,
      messageCount: admin.firestore.FieldValue.increment(1),
      unreadByAdmin: false,
      unreadByMember: true,
      lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
    };
    if (attachments.length > 0) {
      threadUpdate['hasAttachments'] = true;
    }

    // Auto-claim unassigned threads when an admin sends the first reply
    if (thread.status === SupportThreadStatus.Open && !thread.assigneeEmail) {
      autoClaimed = true;
      threadUpdate['assigneeEmail'] = callerEmail;
      threadUpdate['assigneeName'] = adminName;
      if (caller.memberDocId) {
        threadUpdate['assigneeMemberDocId'] = caller.memberDocId;
      }
      threadUpdate['acceptedAt'] = nowIso;
    }

    // Queue outbound threaded email copy unless explicitly disabled
    let mailQueueDocId: string | undefined;
    let externalMessageId: string | undefined;
    if (req.sendEmail !== false) {
      const queued = await queueSupportReplyEmail(db, {
        thread,
        messageId: messageRef.id,
        adminName,
        bodyText,
        attachments,
      });
      if (queued) {
        mailQueueDocId = queued.mailQueueDocId;
        externalMessageId = queued.messageIdHeader;
        threadUpdate['lastEmailMessageId'] = queued.messageIdHeader;
        threadUpdate['emailReferences'] = mergeEmailReferences(thread.emailReferences, [
          queued.messageIdHeader,
        ]);
      }
    }

    const messageData: Omit<SupportMessage, 'docId'> = {
      threadId,
      schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
      ...(clientMessageId ? { clientMessageId } : {}),
      authorRole: SupportMessageAuthorRole.Admin,
      authorEmail: callerEmail,
      authorName: adminName,
      ...(caller.memberDocId ? { authorMemberDocId: caller.memberDocId } : {}),
      channel: SupportChannel.InApp,
      bodyText,
      attachments,
      ...(externalMessageId ? { externalMessageId } : {}),
      ...(mailQueueDocId ? { mailQueueDocId } : {}),
      createdAt: nowIso,
      editHistory: [],
      serverUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const batch = db.batch();
    batch.set(messageRef, messageData);
    batch.update(threadRef, threadUpdate);

    if (autoClaimed) {
      const noteRef = threadRef.collection(FirestoreSubcollection.InternalNotes).doc();
      const note: Omit<SupportInternalNote, 'docId'> = {
        threadId,
        kind: SupportInternalNoteKind.StatusChange,
        authorEmail: callerEmail,
        authorName: adminName,
        ...(caller.memberDocId ? { authorMemberDocId: caller.memberDocId } : {}),
        bodyText: `${adminName} accepted this conversation by replying.`,
        createdAt: nowIso,
      };
      batch.set(noteRef, note);
      batch.update(threadRef, {
        internalNoteCount: admin.firestore.FieldValue.increment(1),
      });
    }

    await batch.commit();

    const replySnippet = makeSupportNotificationSnippet(bodyText);
    const adminSubject = getAdminDisplaySubject(thread);
    const memberSubject = getMemberDisplaySubject(thread);

    if (autoClaimed) {
      await dismissAdminNotificationsForOtherAdmins(db, threadId, caller.memberDocIds);
    } else if (thread.assigneeEmail && normalizeEmail(thread.assigneeEmail) !== callerEmail) {
      // Another admin replied on an assigned thread: update only the assigned owner
      const assigneeIds = (await resolveAssigneeMemberDocIds(db, thread)).filter(
        (id) => !caller.memberDocIds.includes(id),
      );
      if (assigneeIds.length > 0) {
        await notifyMemberDocIds(db, assigneeIds, {
          kind: NotificationKind.SupportThreadAssigned,
          audience: NotificationAudience.You,
          markdown: `Reply in [${adminSubject}](/admin/support/${threadId}) — **${adminName}**: "${replySnippet}"`,
          createdAt: nowIso,
          dismissed: false,
          data: {
            threadId,
            subject: adminSubject,
            messageId: messageRef.id,
            actorName: adminName,
            latestSnippet: replySnippet,
          },
        });
      }
    }

    // Notify the member in-app (+ Web Push if opted in)
    if (thread.memberDocId) {
      await notifyMemberDocIds(db, [thread.memberDocId], {
        kind: NotificationKind.SupportThreadAdminReplied,
        audience: NotificationAudience.You,
        markdown: `Reply in [${memberSubject}](/support/${threadId}) — **${adminName}**: "${replySnippet}"`,
        createdAt: nowIso,
        dismissed: false,
        data: {
          threadId,
          subject: memberSubject,
          messageId: messageRef.id,
          actorName: adminName,
          latestSnippet: replySnippet,
        },
      });
    }

    return {
      success: true,
      threadId,
      messageId: messageRef.id,
      status: nextStatus,
      ...(mailQueueDocId ? { mailQueueDocId } : {}),
      autoClaimed,
    };
  }

  // Member reply path (auto-reopens completed / waiting threads back to owner or queue)
  const memberName = thread.requesterName || caller.displayName || callerEmail;
  const wasCompleted = thread.status === SupportThreadStatus.Completed;
  const assigneeIds = await resolveAssigneeMemberDocIds(db, thread);
  const ownerStillAdmin =
    Boolean(thread.assigneeEmail) && (await isActiveAdminEmail(db, thread.assigneeEmail!));

  const nextStatus = ownerStillAdmin ? SupportThreadStatus.Assigned : SupportThreadStatus.Open;
  const threadUpdate: Record<string, unknown> = {
    status: nextStatus,
    lastMessagePreview: makeSupportPreview(bodyText),
    lastMessageAt: nowIso,
    lastMessageRole: SupportMessageAuthorRole.Member,
    messageCount: admin.firestore.FieldValue.increment(1),
    unreadByAdmin: true,
    unreadByMember: false,
    lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (attachments.length > 0) {
    threadUpdate['hasAttachments'] = true;
  }
  if (!ownerStillAdmin && thread.assigneeEmail) {
    threadUpdate['assigneeEmail'] = admin.firestore.FieldValue.delete();
    threadUpdate['assigneeMemberDocId'] = admin.firestore.FieldValue.delete();
    threadUpdate['assigneeName'] = admin.firestore.FieldValue.delete();
    threadUpdate['acceptedAt'] = admin.firestore.FieldValue.delete();
  }
  if (wasCompleted) {
    threadUpdate['completedAt'] = admin.firestore.FieldValue.delete();
    threadUpdate['completedByEmail'] = admin.firestore.FieldValue.delete();
    threadUpdate['completedByName'] = admin.firestore.FieldValue.delete();
  }

  const messageData: Omit<SupportMessage, 'docId'> = {
    threadId,
    schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
    ...(clientMessageId ? { clientMessageId } : {}),
    authorRole: SupportMessageAuthorRole.Member,
    authorEmail: callerEmail,
    authorName: memberName,
    ...(caller.memberDocId ? { authorMemberDocId: caller.memberDocId } : {}),
    channel: SupportChannel.InApp,
    bodyText,
    attachments,
    createdAt: nowIso,
    editHistory: [],
    serverUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  const batch = db.batch();
  batch.set(messageRef, messageData);
  batch.update(threadRef, threadUpdate);
  if (wasCompleted) {
    const noteRef = threadRef.collection(FirestoreSubcollection.InternalNotes).doc();
    const note: Omit<SupportInternalNote, 'docId'> = {
      threadId,
      kind: SupportInternalNoteKind.StatusChange,
      authorEmail: callerEmail,
      authorName: memberName,
      bodyText: `Conversation automatically reopened by a new reply from ${memberName}.`,
      createdAt: nowIso,
    };
    batch.set(noteRef, note);
    batch.update(threadRef, {
      internalNoteCount: admin.firestore.FieldValue.increment(1),
    });
  }
  await batch.commit();

  // Notify ONLY the assigned admin when assigned; otherwise notify all admins
  const memberSnippet = makeSupportNotificationSnippet(bodyText);
  const adminSubject = getAdminDisplaySubject(thread);
  if (ownerStillAdmin) {
    if (assigneeIds.length > 0) {
      await notifyMemberDocIds(db, assigneeIds, {
        kind: NotificationKind.SupportThreadMemberReplied,
        audience: NotificationAudience.You,
        markdown: `New reply in [${adminSubject}](/admin/support/${threadId}) — **${memberName}**: "${memberSnippet}"`,
        createdAt: nowIso,
        dismissed: false,
        data: {
          threadId,
          subject: adminSubject,
          messageId: messageRef.id,
          requesterName: memberName,
          actorName: memberName,
          latestSnippet: memberSnippet,
        },
      });
    }
  } else {
    const admins = await getActiveAdmins(db);
    await notifyMemberDocIds(
      db,
      admins.flatMap((a) => a.memberDocIds),
      {
        kind: NotificationKind.SupportThreadMemberReplied,
        audience: NotificationAudience.Admin,
        markdown: `New reply in unassigned thread [${adminSubject}](/admin/support/${threadId}) — **${memberName}**: "${memberSnippet}"`,
        createdAt: nowIso,
        dismissed: false,
        data: {
          threadId,
          subject: adminSubject,
          messageId: messageRef.id,
          requesterName: memberName,
          actorName: memberName,
          latestSnippet: memberSnippet,
        },
      },
    );
  }

  return {
    success: true,
    threadId,
    messageId: messageRef.id,
    status: nextStatus,
  };
}

export async function claimSupportThreadCore(
  db: admin.firestore.Firestore,
  adminCaller: SupportCallerContext,
  req: ClaimSupportThreadRequest,
): Promise<ClaimSupportThreadResponse> {
  const threadId = (req.threadId || '').trim();
  if (!threadId) {
    throw new HttpsError('invalid-argument', 'threadId is required.');
  }

  const adminEmail = normalizeEmail(adminCaller.email);
  const adminName = adminCaller.displayName || adminEmail;
  const nowIso = new Date().toISOString();
  const threadRef = db.collection(FirestoreCollection.SupportThreads).doc(threadId);

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(threadRef);
    if (!snap.exists) {
      throw new HttpsError('not-found', 'Support thread not found.');
    }
    const thread = snap.data() as SupportThread;

    if (
      thread.assigneeEmail &&
      thread.assigneeEmail !== adminEmail &&
      !req.force &&
      thread.status !== SupportThreadStatus.Open
    ) {
      throw new HttpsError(
        'failed-precondition',
        `This conversation was already accepted by ${thread.assigneeName || thread.assigneeEmail}.`,
      );
    }

    const nextStatus =
      thread.status === SupportThreadStatus.WaitingOnMember
        ? SupportThreadStatus.WaitingOnMember
        : SupportThreadStatus.Assigned;

    const noteRef = threadRef.collection(FirestoreSubcollection.InternalNotes).doc();
    const note: Omit<SupportInternalNote, 'docId'> = {
      threadId,
      kind: SupportInternalNoteKind.StatusChange,
      authorEmail: adminEmail,
      authorName: adminName,
      ...(adminCaller.memberDocId ? { authorMemberDocId: adminCaller.memberDocId } : {}),
      bodyText: `${adminName} accepted responsibility for this conversation.`,
      createdAt: nowIso,
    };

    tx.update(threadRef, {
      status: nextStatus,
      assigneeEmail: adminEmail,
      assigneeName: adminName,
      ...(adminCaller.memberDocId ? { assigneeMemberDocId: adminCaller.memberDocId } : {}),
      acceptedAt: nowIso,
      unreadByAdmin: false,
      internalNoteCount: admin.firestore.FieldValue.increment(1),
      lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
    });
    tx.set(noteRef, note);

    return { status: nextStatus };
  });

  await dismissAdminNotificationsForOtherAdmins(db, threadId, adminCaller.memberDocIds);

  return {
    success: true,
    threadId,
    assigneeEmail: adminEmail,
    assigneeName: adminName,
    status: result.status,
  };
}

export async function handoffSupportThreadCore(
  db: admin.firestore.Firestore,
  adminCaller: SupportCallerContext,
  req: HandoffSupportThreadRequest,
): Promise<HandoffSupportThreadResponse> {
  const threadId = (req.threadId || '').trim();
  const targetEmail = normalizeEmail(req.targetAdminEmail);
  if (!threadId || !targetEmail) {
    throw new HttpsError('invalid-argument', 'threadId and targetAdminEmail are required.');
  }

  const targetAclSnap = await db.collection(FirestoreCollection.Acl).doc(targetEmail).get();
  if (!targetAclSnap.exists || targetAclSnap.data()?.isAdmin !== true) {
    throw new HttpsError(
      'invalid-argument',
      `${targetEmail} is not an active administrator.`,
    );
  }
  const targetAcl = targetAclSnap.data() as ACL;
  const targetMemberDocIds = targetAcl.memberDocIds || [];
  let targetName = targetEmail;
  if (targetMemberDocIds.length > 0) {
    const mSnap = await db.collection(FirestoreCollection.Members).doc(targetMemberDocIds[0]).get();
    if (mSnap.exists && (mSnap.data() as Member).name?.trim()) {
      targetName = (mSnap.data() as Member).name.trim();
    }
  }

  const adminEmail = normalizeEmail(adminCaller.email);
  const adminName = adminCaller.displayName || adminEmail;
  const nowIso = new Date().toISOString();
  const handoffNoteText = (req.note || '').trim();

  const threadRef = db.collection(FirestoreCollection.SupportThreads).doc(threadId);
  const threadSnap = await threadRef.get();
  if (!threadSnap.exists) {
    throw new HttpsError('not-found', 'Support thread not found.');
  }
  const thread = { ...(threadSnap.data() as SupportThread), docId: threadSnap.id };

  const noteRef = threadRef.collection(FirestoreSubcollection.InternalNotes).doc();
  const note: Omit<SupportInternalNote, 'docId'> = {
    threadId,
    kind: SupportInternalNoteKind.Handoff,
    authorEmail: adminEmail,
    authorName: adminName,
    ...(adminCaller.memberDocId ? { authorMemberDocId: adminCaller.memberDocId } : {}),
    bodyText: handoffNoteText
      ? `${adminName} handed this off to ${targetName}: ${handoffNoteText}`
      : `${adminName} handed this off to ${targetName}.`,
    targetAdminEmail: targetEmail,
    targetAdminName: targetName,
    createdAt: nowIso,
  };

  const batch = db.batch();
  batch.update(threadRef, {
    status: SupportThreadStatus.Assigned,
    assigneeEmail: targetEmail,
    assigneeName: targetName,
    assigneeMemberDocId: targetMemberDocIds[0] || '',
    acceptedAt: nowIso,
    unreadByAdmin: true,
    internalNoteCount: admin.firestore.FieldValue.increment(1),
    lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
  });
  batch.set(noteRef, note);
  await batch.commit();

  // Dismiss admin notifications for everyone except the new assignee
  await dismissAdminNotificationsForOtherAdmins(db, threadId, targetMemberDocIds);

  if (targetMemberDocIds.length > 0) {
    const noteSnippet = handoffNoteText ? makeSupportNotificationSnippet(handoffNoteText) : '';
    const previewSnippet = !noteSnippet && thread.lastMessagePreview
      ? makeSupportNotificationSnippet(thread.lastMessagePreview)
      : '';
    const snippetSuffix = noteSnippet
      ? ` — **${adminName}**: "${noteSnippet}"`
      : previewSnippet
        ? ` — "${previewSnippet}"`
        : '';
    const adminSubject = getAdminDisplaySubject(thread);
    await notifyMemberDocIds(db, targetMemberDocIds, {
      kind: NotificationKind.SupportThreadAssigned,
      audience: NotificationAudience.You,
      markdown: `**${adminName}** handed off [${adminSubject}](/admin/support/${threadId}) to you${snippetSuffix}`,
      createdAt: nowIso,
      dismissed: false,
      data: {
        threadId,
        subject: adminSubject,
        requesterName: thread.requesterName,
        actorName: adminName,
        ...(noteSnippet || previewSnippet ? { latestSnippet: noteSnippet || previewSnippet } : {}),
      },
    });
  }

  return {
    success: true,
    threadId,
    assigneeEmail: targetEmail,
    assigneeName: targetName,
    status: SupportThreadStatus.Assigned,
  };
}

export async function updateSupportThreadStatusCore(
  db: admin.firestore.Firestore,
  adminCaller: SupportCallerContext,
  req: UpdateSupportThreadStatusRequest,
): Promise<UpdateSupportThreadStatusResponse> {
  const threadId = (req.threadId || '').trim();
  if (!threadId) {
    throw new HttpsError('invalid-argument', 'threadId is required.');
  }

  const threadRef = db.collection(FirestoreCollection.SupportThreads).doc(threadId);
  const threadSnap = await threadRef.get();
  if (!threadSnap.exists) {
    throw new HttpsError('not-found', 'Support thread not found.');
  }
  const thread = threadSnap.data() as SupportThread;

  const adminEmail = normalizeEmail(adminCaller.email);
  const adminName = adminCaller.displayName || adminEmail;
  const nowIso = new Date().toISOString();
  const extraNote = (req.note || '').trim();

  let nextStatus: SupportThreadStatus;
  let logText: string;
  const update: Record<string, unknown> = {
    internalNoteCount: admin.firestore.FieldValue.increment(1),
    lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
  };

  switch (req.action) {
    case 'complete':
      nextStatus = SupportThreadStatus.Completed;
      update['status'] = nextStatus;
      update['completedAt'] = nowIso;
      update['completedByEmail'] = adminEmail;
      update['completedByName'] = adminName;
      update['deletedAt'] = admin.firestore.FieldValue.delete();
      update['deletedByEmail'] = admin.firestore.FieldValue.delete();
      update['deletedByName'] = admin.firestore.FieldValue.delete();
      update['purgeAfterAt'] = admin.firestore.FieldValue.delete();
      update['isSpam'] = admin.firestore.FieldValue.delete();
      update['unreadByAdmin'] = false;
      logText = `${adminName} marked this conversation as complete.${extraNote ? ` Note: ${extraNote}` : ''}`;
      break;
    case 'reopen':
      nextStatus = thread.assigneeEmail
        ? SupportThreadStatus.Assigned
        : SupportThreadStatus.Open;
      update['status'] = nextStatus;
      update['completedAt'] = admin.firestore.FieldValue.delete();
      update['completedByEmail'] = admin.firestore.FieldValue.delete();
      update['completedByName'] = admin.firestore.FieldValue.delete();
      update['deletedAt'] = admin.firestore.FieldValue.delete();
      update['deletedByEmail'] = admin.firestore.FieldValue.delete();
      update['deletedByName'] = admin.firestore.FieldValue.delete();
      update['purgeAfterAt'] = admin.firestore.FieldValue.delete();
      update['isSpam'] = admin.firestore.FieldValue.delete();
      logText = `${adminName} reopened this conversation.${extraNote ? ` Note: ${extraNote}` : ''}`;
      break;
    case 'release':
      nextStatus = SupportThreadStatus.Open;
      update['status'] = nextStatus;
      update['assigneeEmail'] = admin.firestore.FieldValue.delete();
      update['assigneeMemberDocId'] = admin.firestore.FieldValue.delete();
      update['assigneeName'] = admin.firestore.FieldValue.delete();
      update['acceptedAt'] = admin.firestore.FieldValue.delete();
      update['unreadByAdmin'] = true;
      logText = `${adminName} released this conversation back to the unassigned queue.${extraNote ? ` Note: ${extraNote}` : ''}`;
      break;
    case 'delete':
    case 'archive': {
      nextStatus = SupportThreadStatus.Deleted;
      const deletedAt = thread.deletedAt || nowIso;
      update['status'] = nextStatus;
      update['deletedAt'] = deletedAt;
      update['deletedByEmail'] = adminEmail;
      update['deletedByName'] = adminName;
      update['purgeAfterAt'] = thread.purgeAfterAt || computeSupportPurgeAfterIso(deletedAt);
      update['isSpam'] = admin.firestore.FieldValue.delete();
      update['unreadByAdmin'] = false;
      logText = `${adminName} moved this conversation to Deleted (permanently purged after 30 days).${extraNote ? ` Note: ${extraNote}` : ''}`;
      break;
    }
    case 'mark_spam': {
      nextStatus = SupportThreadStatus.Deleted;
      const deletedAt = thread.deletedAt || nowIso;
      update['status'] = nextStatus;
      update['deletedAt'] = deletedAt;
      update['deletedByEmail'] = adminEmail;
      update['deletedByName'] = adminName;
      update['purgeAfterAt'] = thread.purgeAfterAt || computeSupportPurgeAfterIso(deletedAt);
      update['isSpam'] = true;
      update['unreadByAdmin'] = false;
      logText = `${adminName} marked this conversation as spam and moved it to Deleted (permanently purged after 30 days).${extraNote ? ` Note: ${extraNote}` : ''}`;
      break;
    }
    default:
      throw new HttpsError('invalid-argument', `Unsupported status action: ${req.action}`);
  }

  const noteRef = threadRef.collection(FirestoreSubcollection.InternalNotes).doc();
  const note: Omit<SupportInternalNote, 'docId'> = {
    threadId,
    kind: SupportInternalNoteKind.StatusChange,
    authorEmail: adminEmail,
    authorName: adminName,
    ...(adminCaller.memberDocId ? { authorMemberDocId: adminCaller.memberDocId } : {}),
    bodyText: logText,
    createdAt: nowIso,
  };

  const batch = db.batch();
  batch.update(threadRef, update);
  batch.set(noteRef, note);
  await batch.commit();

  const adminSubject = getAdminDisplaySubject(thread);
  if (
    req.action === 'complete' ||
    req.action === 'archive' ||
    req.action === 'delete' ||
    req.action === 'mark_spam'
  ) {
    await dismissAdminNotificationsForOtherAdmins(db, threadId, []);
  } else if (req.action === 'release') {
    const admins = await getActiveAdmins(db);
    const noteSnippet = extraNote ? makeSupportNotificationSnippet(extraNote) : '';
    const previewSnippet = !noteSnippet && thread.lastMessagePreview
      ? makeSupportNotificationSnippet(thread.lastMessagePreview)
      : '';
    const snippetSuffix = noteSnippet
      ? ` — **${adminName}**: "${noteSnippet}"`
      : previewSnippet
        ? ` — "${previewSnippet}"`
        : '';
    await notifyMemberDocIds(
      db,
      admins.flatMap((a) => a.memberDocIds),
      {
        kind: NotificationKind.SupportThreadNew,
        audience: NotificationAudience.Admin,
        markdown: `Released to queue by **${adminName}**: [${adminSubject}](/admin/support/${threadId})${snippetSuffix}`,
        createdAt: nowIso,
        dismissed: false,
        data: {
          threadId,
          subject: adminSubject,
          requesterName: thread.requesterName,
          actorName: adminName,
          ...(noteSnippet || previewSnippet ? { latestSnippet: noteSnippet || previewSnippet } : {}),
        },
      },
    );
  } else if (req.action === 'reopen') {
    const noteSnippet = extraNote ? makeSupportNotificationSnippet(extraNote) : '';
    const previewSnippet = !noteSnippet && thread.lastMessagePreview
      ? makeSupportNotificationSnippet(thread.lastMessagePreview)
      : '';
    const snippetSuffix = noteSnippet
      ? ` — **${adminName}**: "${noteSnippet}"`
      : previewSnippet
        ? ` — "${previewSnippet}"`
        : '';
    if (thread.assigneeEmail) {
      const assigneeIds = (await resolveAssigneeMemberDocIds(db, thread)).filter(
        (id) => !adminCaller.memberDocIds.includes(id),
      );
      if (assigneeIds.length > 0) {
        await notifyMemberDocIds(db, assigneeIds, {
          kind: NotificationKind.SupportThreadAssigned,
          audience: NotificationAudience.You,
          markdown: `Reopened by **${adminName}**: [${adminSubject}](/admin/support/${threadId})${snippetSuffix}`,
          createdAt: nowIso,
          dismissed: false,
          data: {
            threadId,
            subject: adminSubject,
            requesterName: thread.requesterName,
            actorName: adminName,
            ...(noteSnippet || previewSnippet ? { latestSnippet: noteSnippet || previewSnippet } : {}),
          },
        });
      }
    } else {
      const admins = await getActiveAdmins(db);
      await notifyMemberDocIds(
        db,
        admins.flatMap((a) => a.memberDocIds),
        {
          kind: NotificationKind.SupportThreadNew,
          audience: NotificationAudience.Admin,
          markdown: `Reopened by **${adminName}**: [${adminSubject}](/admin/support/${threadId})${snippetSuffix}`,
          createdAt: nowIso,
          dismissed: false,
          data: {
            threadId,
            subject: adminSubject,
            requesterName: thread.requesterName,
            actorName: adminName,
            ...(noteSnippet || previewSnippet ? { latestSnippet: noteSnippet || previewSnippet } : {}),
          },
        },
      );
    }
  }

  return {
    success: true,
    threadId,
    status: nextStatus,
  };
}

export async function addSupportInternalNoteCore(
  db: admin.firestore.Firestore,
  adminCaller: SupportCallerContext,
  req: AddSupportInternalNoteRequest,
): Promise<AddSupportInternalNoteResponse> {
  const threadId = (req.threadId || '').trim();
  const bodyText = (req.bodyText || '').trim();
  if (!threadId) {
    throw new HttpsError('invalid-argument', 'threadId is required.');
  }
  if (bodyText.length < 1 || bodyText.length > MAX_BODY_LEN) {
    throw new HttpsError(
      'invalid-argument',
      `Internal note must be between 1 and ${MAX_BODY_LEN} characters.`,
    );
  }

  const threadRef = db.collection(FirestoreCollection.SupportThreads).doc(threadId);
  const threadSnap = await threadRef.get();
  if (!threadSnap.exists) {
    throw new HttpsError('not-found', 'Support thread not found.');
  }
  const thread = threadSnap.data() as SupportThread;

  const adminEmail = normalizeEmail(adminCaller.email);
  const adminName = adminCaller.displayName || adminEmail;
  const nowIso = new Date().toISOString();
  const noteRef = threadRef.collection(FirestoreSubcollection.InternalNotes).doc();

  const note: Omit<SupportInternalNote, 'docId'> = {
    threadId,
    kind: SupportInternalNoteKind.Note,
    authorEmail: adminEmail,
    authorName: adminName,
    ...(adminCaller.memberDocId ? { authorMemberDocId: adminCaller.memberDocId } : {}),
    bodyText,
    createdAt: nowIso,
  };

  const batch = db.batch();
  batch.set(noteRef, note);
  batch.update(threadRef, {
    internalNoteCount: admin.firestore.FieldValue.increment(1),
    lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
  });
  await batch.commit();

  // If the thread is assigned to another active admin, update ONLY that assignee
  if (thread.assigneeEmail && normalizeEmail(thread.assigneeEmail) !== adminEmail) {
    const assigneeIds = (await resolveAssigneeMemberDocIds(db, thread)).filter(
      (id) => !adminCaller.memberDocIds.includes(id),
    );
    if (assigneeIds.length > 0) {
      const noteSnippet = makeSupportNotificationSnippet(bodyText);
      const adminSubject = getAdminDisplaySubject(thread);
      await notifyMemberDocIds(db, assigneeIds, {
        kind: NotificationKind.SupportThreadAssigned,
        audience: NotificationAudience.You,
        markdown: `Internal note in [${adminSubject}](/admin/support/${threadId}) — **${adminName}**: "${noteSnippet}"`,
        createdAt: nowIso,
        dismissed: false,
        data: {
          threadId,
          subject: adminSubject,
          requesterName: thread.requesterName,
          actorName: adminName,
          latestSnippet: noteSnippet,
        },
      });
    }
  }

  return {
    success: true,
    threadId,
    noteId: noteRef.id,
  };
}

export async function linkSupportThreadMemberCore(
  db: admin.firestore.Firestore,
  adminCaller: SupportCallerContext,
  req: LinkSupportThreadMemberRequest,
): Promise<LinkSupportThreadMemberResponse> {
  const threadId = (req.threadId || '').trim();
  const memberDocId = (req.memberDocId || '').trim();
  if (!threadId) {
    throw new HttpsError('invalid-argument', 'threadId is required.');
  }

  const threadRef = db.collection(FirestoreCollection.SupportThreads).doc(threadId);
  const threadSnap = await threadRef.get();
  if (!threadSnap.exists) {
    throw new HttpsError('not-found', 'Support thread not found.');
  }

  const adminEmail = normalizeEmail(adminCaller.email);
  const adminName = adminCaller.displayName || adminEmail;
  const nowIso = new Date().toISOString();

  let memberId = '';
  let memberName = '';
  const update: Record<string, unknown> = {
    internalNoteCount: admin.firestore.FieldValue.increment(1),
    lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
  };

  if (memberDocId) {
    const mSnap = await db.collection(FirestoreCollection.Members).doc(memberDocId).get();
    if (!mSnap.exists) {
      throw new HttpsError('not-found', 'Selected member not found.');
    }
    const m = mSnap.data() as Member;
    memberId = m.memberId || '';
    memberName = (m.name || '').trim();
    update['memberDocId'] = memberDocId;
    update['memberId'] = memberId;
  } else {
    update['memberDocId'] = admin.firestore.FieldValue.delete();
    update['memberId'] = admin.firestore.FieldValue.delete();
  }

  const noteRef = threadRef.collection(FirestoreSubcollection.InternalNotes).doc();
  const note: Omit<SupportInternalNote, 'docId'> = {
    threadId,
    kind: SupportInternalNoteKind.StatusChange,
    authorEmail: adminEmail,
    authorName: adminName,
    ...(adminCaller.memberDocId ? { authorMemberDocId: adminCaller.memberDocId } : {}),
    bodyText: memberDocId
      ? `${adminName} linked this thread to member ${memberName || memberDocId}${memberId ? ` (${memberId})` : ''}.`
      : `${adminName} unlinked the member profile from this thread.`,
    createdAt: nowIso,
  };

  const batch = db.batch();
  batch.update(threadRef, update);
  batch.set(noteRef, note);
  await batch.commit();

  return {
    success: true,
    threadId,
    memberDocId,
    memberId,
    memberName,
  };
}

export async function markSupportThreadReadCore(
  db: admin.firestore.Firestore,
  caller: SupportCallerContext,
  req: MarkSupportThreadReadRequest,
): Promise<MarkSupportThreadReadResponse> {
  const threadId = (req.threadId || '').trim();
  if (!threadId) {
    throw new HttpsError('invalid-argument', 'threadId is required.');
  }
  const threadRef = db.collection(FirestoreCollection.SupportThreads).doc(threadId);
  const snap = await threadRef.get();
  if (!snap.exists) {
    throw new HttpsError('not-found', 'Support thread not found.');
  }
  const thread = snap.data() as SupportThread;
  const callerEmail = normalizeEmail(caller.email);
  const isRequester =
    callerEmail === thread.requesterEmail ||
    (Boolean(thread.memberDocId) && caller.memberDocIds.includes(thread.memberDocId!));

  if (!caller.isAdmin && !isRequester) {
    throw new HttpsError('permission-denied', 'You do not have access to this conversation.');
  }

  const update: Record<string, unknown> = {};
  if (req.asRole !== 'member' && caller.isAdmin && thread.unreadByAdmin) {
    update['unreadByAdmin'] = false;
  }
  if (req.asRole !== 'admin' && isRequester && thread.unreadByMember) {
    update['unreadByMember'] = false;
  }
  if (Object.keys(update).length > 0) {
    await threadRef.update(update);
  }
  return { success: true };
}

// ---------------------------------------------------------------------------
// Callable Request Context Helpers & Exported Cloud Functions
// ---------------------------------------------------------------------------

async function buildAuthenticatedCaller(
  db: admin.firestore.Firestore,
  request: CallableRequest<unknown>,
): Promise<SupportCallerContext | null> {
  const email = verifiedAuthEmail(request);
  if (!email) return null;

  const isAdmin = await isActiveAdminEmail(db, email);
  const memberDocIds = await getUserMemberDocIds(email, db);
  const resolved = await resolveMemberByEmailOptional(db, email);

  return {
    email,
    isAdmin,
    memberDocIds,
    memberDocId: resolved?.memberDocId || memberDocIds[0],
    memberId: resolved?.memberId,
    displayName: resolved?.name || (request.auth?.token?.name as string | undefined) || email,
  };
}

async function buildAdminCaller(
  db: admin.firestore.Firestore,
  request: CallableRequest<unknown>,
): Promise<SupportCallerContext> {
  const member = await assertAdmin(request);
  const email = verifiedAuthEmail(request);
  const memberDocIds = await getUserMemberDocIds(email, db);
  return {
    email,
    isAdmin: true,
    memberDocIds: memberDocIds.length > 0 ? memberDocIds : [member.docId],
    memberDocId: member.docId,
    memberId: member.memberId,
    displayName: (member.name || '').trim() || email,
  };
}

export const createSupportThread = onCall<
  CreateSupportThreadRequest,
  Promise<CreateSupportThreadResponse>
>({ cors: allowedOrigins }, async (request) => {
  const db = admin.firestore();
  const caller = await buildAuthenticatedCaller(db, request);
  return createSupportThreadCore(db, caller, request.data || ({} as CreateSupportThreadRequest));
});

export const replyToSupportThread = onCall<
  ReplyToSupportThreadRequest,
  Promise<ReplyToSupportThreadResponse>
>({ cors: allowedOrigins }, async (request) => {
  const db = admin.firestore();
  const caller = await buildAuthenticatedCaller(db, request);
  if (!caller) {
    throw new HttpsError(
      'unauthenticated',
      'You must be signed in with a verified email to reply.',
    );
  }
  return replyToSupportThreadCore(db, caller, request.data || ({} as ReplyToSupportThreadRequest));
});

export const claimSupportThread = onCall<
  ClaimSupportThreadRequest,
  Promise<ClaimSupportThreadResponse>
>({ cors: allowedOrigins }, async (request) => {
  const db = admin.firestore();
  const adminCaller = await buildAdminCaller(db, request);
  return claimSupportThreadCore(db, adminCaller, request.data || ({} as ClaimSupportThreadRequest));
});

export const handoffSupportThread = onCall<
  HandoffSupportThreadRequest,
  Promise<HandoffSupportThreadResponse>
>({ cors: allowedOrigins }, async (request) => {
  const db = admin.firestore();
  const adminCaller = await buildAdminCaller(db, request);
  return handoffSupportThreadCore(
    db,
    adminCaller,
    request.data || ({} as HandoffSupportThreadRequest),
  );
});

export const updateSupportThreadStatus = onCall<
  UpdateSupportThreadStatusRequest,
  Promise<UpdateSupportThreadStatusResponse>
>({ cors: allowedOrigins }, async (request) => {
  const db = admin.firestore();
  const adminCaller = await buildAdminCaller(db, request);
  return updateSupportThreadStatusCore(
    db,
    adminCaller,
    request.data || ({} as UpdateSupportThreadStatusRequest),
  );
});

export const addSupportInternalNote = onCall<
  AddSupportInternalNoteRequest,
  Promise<AddSupportInternalNoteResponse>
>({ cors: allowedOrigins }, async (request) => {
  const db = admin.firestore();
  const adminCaller = await buildAdminCaller(db, request);
  return addSupportInternalNoteCore(
    db,
    adminCaller,
    request.data || ({} as AddSupportInternalNoteRequest),
  );
});

export const linkSupportThreadMember = onCall<
  LinkSupportThreadMemberRequest,
  Promise<LinkSupportThreadMemberResponse>
>({ cors: allowedOrigins }, async (request) => {
  const db = admin.firestore();
  const adminCaller = await buildAdminCaller(db, request);
  return linkSupportThreadMemberCore(
    db,
    adminCaller,
    request.data || ({} as LinkSupportThreadMemberRequest),
  );
});

export const markSupportThreadRead = onCall<
  MarkSupportThreadReadRequest,
  Promise<MarkSupportThreadReadResponse>
>({ cors: allowedOrigins }, async (request) => {
  const db = admin.firestore();
  const caller = await buildAuthenticatedCaller(db, request);
  if (!caller) {
    throw new HttpsError('unauthenticated', 'Authentication required.');
  }
  return markSupportThreadReadCore(
    db,
    caller,
    request.data || ({} as MarkSupportThreadReadRequest),
  );
});

/**
 * Edits an existing support message.
 * - If the message has NOT yet been viewed by the opposite side (`!viewedByRecipient`),
 *   updates `bodyText` in-place without adding an edit marker or editHistory entry.
 * - If the message HAS been viewed for >= 10 seconds (`viewedByRecipient` set),
 *   preserves the previous text in `editHistory` and records `editedAt`.
 * Runs inside a Firestore transaction to prevent races with view-receipt writes.
 */
export async function editSupportMessageCore(
  db: admin.firestore.Firestore,
  caller: SupportCallerContext,
  req: EditSupportMessageRequest,
): Promise<EditSupportMessageResponse> {
  const threadId = (req.threadId || '').trim();
  const messageId = (req.messageId || '').trim();
  const bodyText = (req.bodyText || '').trim();
  if (!threadId || !messageId) {
    throw new HttpsError('invalid-argument', 'threadId and messageId are required.');
  }
  if (bodyText.length < 1 || bodyText.length > MAX_BODY_LEN) {
    throw new HttpsError(
      'invalid-argument',
      `Message must be between 1 and ${MAX_BODY_LEN} characters.`,
    );
  }

  const callerEmail = normalizeEmail(caller.email);
  const threadRef = db.collection(FirestoreCollection.SupportThreads).doc(threadId);
  const messageRef = threadRef.collection(FirestoreSubcollection.Messages).doc(messageId);
  const nowIso = new Date().toISOString();

  return db.runTransaction(async (tx) => {
    const [threadSnap, msgSnap] = await Promise.all([tx.get(threadRef), tx.get(messageRef)]);
    if (!threadSnap.exists) {
      throw new HttpsError('not-found', 'Support thread not found.');
    }
    if (!msgSnap.exists) {
      throw new HttpsError('not-found', 'Support message not found.');
    }

    const thread = threadSnap.data() as SupportThread;
    const msg = msgSnap.data() as SupportMessage;

    const isRequester =
      callerEmail === thread.requesterEmail ||
      (Boolean(thread.memberDocId) && caller.memberDocIds.includes(thread.memberDocId!));

    let actingAsAdmin: boolean;
    if (req.asRole === 'member') {
      if (!isRequester) {
        throw new HttpsError(
          'permission-denied',
          'Only the thread requester can edit messages in the member role.',
        );
      }
      actingAsAdmin = false;
    } else if (req.asRole === 'admin') {
      if (!caller.isAdmin) {
        throw new HttpsError(
          'permission-denied',
          'Admin privileges are required to edit messages as an administrator.',
        );
      }
      actingAsAdmin = true;
    } else {
      actingAsAdmin = caller.isAdmin && msg.authorRole === SupportMessageAuthorRole.Admin;
    }

    if (actingAsAdmin) {
      if (msg.authorRole !== SupportMessageAuthorRole.Admin) {
        throw new HttpsError(
          'permission-denied',
          'Administrators can only edit administrator messages.',
        );
      }
    } else {
      const isRequesterMessage =
        msg.authorRole === SupportMessageAuthorRole.Member ||
        msg.authorRole === SupportMessageAuthorRole.Guest;
      if (!isRequester || !isRequesterMessage) {
        throw new HttpsError('permission-denied', 'You can only edit your own messages.');
      }
    }

    if (msg.bodyText === bodyText) {
      return {
        success: true,
        threadId,
        messageId,
        trackedEdit: false,
        ...(msg.editedAt ? { editedAt: msg.editedAt } : {}),
      };
    }

    const actorName = caller.displayName || callerEmail;
    const wasViewed = Boolean(msg.viewedByRecipient?.viewedAt);
    const existingHistory = Array.isArray(msg.editHistory) ? msg.editHistory : [];

    if (wasViewed) {
      const revision: SupportMessageRevision = {
        bodyText: msg.bodyText,
        versionCreatedAt: msg.editedAt || msg.createdAt,
        replacedAt: nowIso,
        editedByEmail: callerEmail,
        editedByName: actorName,
      };
      tx.update(messageRef, {
        schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
        bodyText,
        editedAt: nowIso,
        editHistory: [...existingHistory, revision],
        serverUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    } else {
      // Silent edit before the recipient has viewed the message for >= 10s
      tx.update(messageRef, {
        schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
        bodyText,
        editHistory: existingHistory,
        serverUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }

    // Keep the thread's inbox preview in sync when editing the latest message
    if (thread.lastMessageAt === msg.createdAt) {
      tx.update(threadRef, {
        lastMessagePreview: makeSupportPreview(bodyText),
        lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
      });
    }

    return {
      success: true,
      threadId,
      messageId,
      trackedEdit: wasViewed,
      ...(wasViewed ? { editedAt: nowIso } : {}),
    };
  });
}

/**
 * Records first-viewed timestamps on messages after the opposite side has
 * actively viewed them for >= 10 seconds. Idempotent: never overwrites an
 * existing `viewedByRecipient` receipt.
 */
export async function markSupportMessagesViewedCore(
  db: admin.firestore.Firestore,
  caller: SupportCallerContext,
  req: MarkSupportMessagesViewedRequest,
): Promise<MarkSupportMessagesViewedResponse> {
  const threadId = (req.threadId || '').trim();
  const rawIds = Array.isArray(req.messageIds) ? req.messageIds : [];
  const messageIds = Array.from(
    new Set(rawIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)),
  ).slice(0, 50);

  if (!threadId) {
    throw new HttpsError('invalid-argument', 'threadId is required.');
  }
  if (messageIds.length === 0) {
    return { success: true, markedCount: 0 };
  }

  const threadRef = db.collection(FirestoreCollection.SupportThreads).doc(threadId);
  const threadSnap = await threadRef.get();
  if (!threadSnap.exists) {
    throw new HttpsError('not-found', 'Support thread not found.');
  }
  const thread = threadSnap.data() as SupportThread;
  const callerEmail = normalizeEmail(caller.email);
  const isRequester =
    callerEmail === thread.requesterEmail ||
    (Boolean(thread.memberDocId) && caller.memberDocIds.includes(thread.memberDocId!));

  if (req.asRole === 'admin') {
    if (!caller.isAdmin) {
      throw new HttpsError('permission-denied', 'Admin privileges required.');
    }
  } else if (req.asRole === 'member') {
    if (!isRequester) {
      throw new HttpsError('permission-denied', 'You do not have access to this conversation.');
    }
  } else {
    throw new HttpsError('invalid-argument', 'asRole must be "admin" or "member".');
  }

  const nowIso = new Date().toISOString();
  const viewerName = caller.displayName || callerEmail;
  const receipt: SupportMessageViewReceipt = {
    viewedAt: nowIso,
    viewerEmail: callerEmail,
    viewerName,
  };

  const messagesCol = threadRef.collection(FirestoreSubcollection.Messages);
  const snaps = await Promise.all(messageIds.map((id) => messagesCol.doc(id).get()));
  const batch = db.batch();
  let markedCount = 0;

  for (const snap of snaps) {
    if (!snap.exists) continue;
    const msg = snap.data() as Partial<SupportMessage>;
    if (msg.viewedByRecipient?.viewedAt) continue;

    // Only mark messages authored by the opposite side
    const isFromOtherSide =
      req.asRole === 'admin'
        ? msg.authorRole !== SupportMessageAuthorRole.Admin
        : msg.authorRole === SupportMessageAuthorRole.Admin;
    if (!isFromOtherSide) continue;

    batch.update(messagesCol.doc(snap.id), {
      viewedByRecipient: receipt,
      serverUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    markedCount++;
  }

  if (markedCount > 0) {
    await batch.commit();
  }

  return { success: true, markedCount };
}

export const editSupportMessage = onCall<
  EditSupportMessageRequest,
  Promise<EditSupportMessageResponse>
>({ cors: allowedOrigins }, async (request) => {
  const db = admin.firestore();
  const caller = await buildAuthenticatedCaller(db, request);
  if (!caller) {
    throw new HttpsError('unauthenticated', 'Authentication required.');
  }
  return editSupportMessageCore(
    db,
    caller,
    request.data || ({} as EditSupportMessageRequest),
  );
});

export const markSupportMessagesViewed = onCall<
  MarkSupportMessagesViewedRequest,
  Promise<MarkSupportMessagesViewedResponse>
>({ cors: allowedOrigins }, async (request) => {
  const db = admin.firestore();
  const caller = await buildAuthenticatedCaller(db, request);
  if (!caller) {
    throw new HttpsError('unauthenticated', 'Authentication required.');
  }
  return markSupportMessagesViewedCore(
    db,
    caller,
    request.data || ({} as MarkSupportMessagesViewedRequest),
  );
});

/**
 * Updates either `adminThreadSubject` (when `asRole === 'admin'`) or
 * `requesterSpecifiedSubject` (when `asRole === 'member'`). Each side can only
 * edit its own subject field; clearing `adminThreadSubject` (empty string) falls
 * back to showing `requesterSpecifiedSubject`.
 */
export async function updateSupportThreadSubjectCore(
  db: admin.firestore.Firestore,
  caller: SupportCallerContext,
  req: UpdateSupportThreadSubjectRequest,
): Promise<UpdateSupportThreadSubjectResponse> {
  const threadId = (req.threadId || '').trim();
  if (!threadId) {
    throw new HttpsError('invalid-argument', 'threadId is required.');
  }
  if (req.asRole !== 'admin' && req.asRole !== 'member') {
    throw new HttpsError('invalid-argument', 'asRole must be "admin" or "member".');
  }

  const cleaned = (req.subject || '').trim();
  if (cleaned.length > MAX_SUBJECT_LEN) {
    throw new HttpsError(
      'invalid-argument',
      `Subject must be at most ${MAX_SUBJECT_LEN} characters.`,
    );
  }
  if (req.asRole === 'member' && cleaned.length < 2) {
    throw new HttpsError(
      'invalid-argument',
      `Subject must be between 2 and ${MAX_SUBJECT_LEN} characters.`,
    );
  }

  const threadRef = db.collection(FirestoreCollection.SupportThreads).doc(threadId);
  const snap = await threadRef.get();
  if (!snap.exists) {
    throw new HttpsError('not-found', 'Support thread not found.');
  }
  const thread = snap.data() as SupportThread & { subject?: string };
  const callerEmail = normalizeEmail(caller.email);
  const isRequester =
    callerEmail === thread.requesterEmail ||
    (Boolean(thread.memberDocId) && caller.memberDocIds.includes(thread.memberDocId!));

  if (req.asRole === 'admin') {
    if (!caller.isAdmin) {
      throw new HttpsError(
        'permission-denied',
        'Admin privileges are required to edit the admin thread subject.',
      );
    }
    const requesterSpecifiedSubject = getRequesterSubject(thread);
    const update: Record<string, unknown> = {
      adminThreadSubject: cleaned ? cleaned : admin.firestore.FieldValue.delete(),
      lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
    };
    await threadRef.update(update);
    return {
      success: true,
      threadId,
      requesterSpecifiedSubject,
      ...(cleaned ? { adminThreadSubject: cleaned } : {}),
    };
  }

  if (!isRequester) {
    throw new HttpsError(
      'permission-denied',
      'Only the thread requester can update their subject.',
    );
  }

  const update: Record<string, unknown> = {
    requesterSpecifiedSubject: cleaned,
    subject: admin.firestore.FieldValue.delete(),
    lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
  };
  await threadRef.update(update);

  return {
    success: true,
    threadId,
    requesterSpecifiedSubject: cleaned,
    ...(thread.adminThreadSubject ? { adminThreadSubject: thread.adminThreadSubject } : {}),
  };
}

export const updateSupportThreadSubject = onCall<
  UpdateSupportThreadSubjectRequest,
  Promise<UpdateSupportThreadSubjectResponse>
>({ cors: allowedOrigins }, async (request) => {
  const db = admin.firestore();
  const caller = await buildAuthenticatedCaller(db, request);
  if (!caller) {
    throw new HttpsError('unauthenticated', 'Authentication required.');
  }
  return updateSupportThreadSubjectCore(
    db,
    caller,
    request.data || ({} as UpdateSupportThreadSubjectRequest),
  );
});

export type SupportStorageDeleter = (storagePath: string) => Promise<void>;

/**
 * Admin-only removal of an attachment from a support message, deleting the
 * underlying Firebase Storage object (best-effort if already missing),
 * updating `hasAttachments` on the parent thread, and recording an audit note.
 */
export async function deleteSupportAttachmentCore(
  db: admin.firestore.Firestore,
  adminCaller: SupportCallerContext,
  req: DeleteSupportAttachmentRequest,
  deleteStorageFile?: SupportStorageDeleter,
): Promise<DeleteSupportAttachmentResponse> {
  const threadId = (req.threadId || '').trim();
  const messageId = (req.messageId || '').trim();
  const attachmentId = (req.attachmentId || '').trim();
  if (!threadId || !messageId || !attachmentId) {
    throw new HttpsError('invalid-argument', 'threadId, messageId, and attachmentId are required.');
  }

  const threadRef = db.collection(FirestoreCollection.SupportThreads).doc(threadId);
  const messageRef = threadRef.collection(FirestoreSubcollection.Messages).doc(messageId);

  const [threadSnap, msgSnap] = await Promise.all([threadRef.get(), messageRef.get()]);
  if (!threadSnap.exists) {
    throw new HttpsError('not-found', 'Support thread not found.');
  }
  if (!msgSnap.exists) {
    throw new HttpsError('not-found', 'Support message not found.');
  }

  const msg = msgSnap.data() as SupportMessage;
  const existingAttachments = Array.isArray(msg.attachments) ? msg.attachments : [];
  const removed = existingAttachments.find((a) => a.id === attachmentId);
  if (!removed) {
    throw new HttpsError('not-found', 'Attachment not found on this message.');
  }

  const remainingOnMessage = existingAttachments.filter((a) => a.id !== attachmentId);

  // Check whether any message in this thread still has attachments after removal
  const allMessagesSnap = await threadRef.collection(FirestoreSubcollection.Messages).get();
  let hasAttachments = remainingOnMessage.length > 0;
  if (!hasAttachments) {
    for (const d of allMessagesSnap.docs) {
      if (d.id === messageId) continue;
      const dData = d.data() as Partial<SupportMessage>;
      if (Array.isArray(dData.attachments) && dData.attachments.length > 0) {
        hasAttachments = true;
        break;
      }
    }
  }

  const adminEmail = normalizeEmail(adminCaller.email);
  const adminName = adminCaller.displayName || adminEmail;
  const nowIso = new Date().toISOString();
  const noteRef = threadRef.collection(FirestoreSubcollection.InternalNotes).doc();
  const note: Omit<SupportInternalNote, 'docId'> = {
    threadId,
    kind: SupportInternalNoteKind.StatusChange,
    authorEmail: adminEmail,
    authorName: adminName,
    ...(adminCaller.memberDocId ? { authorMemberDocId: adminCaller.memberDocId } : {}),
    bodyText: `${adminName} removed attachment "${removed.fileName}".`,
    createdAt: nowIso,
  };

  const batch = db.batch();
  batch.update(messageRef, {
    attachments: remainingOnMessage,
    serverUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  batch.update(threadRef, {
    hasAttachments,
    internalNoteCount: admin.firestore.FieldValue.increment(1),
    lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
  });
  batch.set(noteRef, note);
  await batch.commit();

  // Best-effort Storage deletion (file may already be absent or referenced elsewhere)
  if (removed.storagePath) {
    const deleter: SupportStorageDeleter =
      deleteStorageFile ||
      (async (storagePath: string) => {
        await admin.storage().bucket().file(storagePath).delete({ ignoreNotFound: true });
      });
    try {
      await deleter(removed.storagePath);
    } catch (err) {
      logger.warn(`[Support] Failed to delete Storage object ${removed.storagePath}:`, err);
    }
  }

  return {
    success: true,
    threadId,
    messageId,
    attachmentId,
    hasAttachments,
  };
}

export const deleteSupportAttachment = onCall<
  DeleteSupportAttachmentRequest,
  Promise<DeleteSupportAttachmentResponse>
>({ cors: allowedOrigins }, async (request) => {
  const db = admin.firestore();
  const adminCaller = await buildAdminCaller(db, request);
  return deleteSupportAttachmentCore(
    db,
    adminCaller,
    request.data || ({} as DeleteSupportAttachmentRequest),
  );
});

/**
 * Permanently purges soft-deleted / spam support threads whose 30-day retention
 * window (`purgeAfterAt <= nowIso`) has elapsed, along with their messages,
 * internal notes, and stored attachment files.
 */
export async function purgeExpiredDeletedSupportThreadsCore(
  db: admin.firestore.Firestore,
  nowIso = new Date().toISOString(),
  deleteStorageFile?: SupportStorageDeleter,
): Promise<{ purgedThreads: number; purgedMessages: number; purgedNotes: number; deletedFiles: number }> {
  let purgedThreads = 0;
  let purgedMessages = 0;
  let purgedNotes = 0;
  let deletedFiles = 0;
  const pageLimit = 50;

  while (true) {
    // Single-field range query uses Firestore's automatic index (no composite index needed).
    const expiredSnap = await db
      .collection(FirestoreCollection.SupportThreads)
      .where('purgeAfterAt', '<=', nowIso)
      .limit(pageLimit)
      .get();

    if (expiredSnap.empty) break;

    let deletedAnyInPage = false;
    for (const threadDoc of expiredSnap.docs) {
      const data = threadDoc.data() as Partial<SupportThread>;
      if (data.status !== SupportThreadStatus.Deleted) {
        continue;
      }

      const messagesSnap = await threadDoc.ref.collection(FirestoreSubcollection.Messages).get();
      const notesSnap = await threadDoc.ref.collection(FirestoreSubcollection.InternalNotes).get();

      if (deleteStorageFile) {
        for (const msgDoc of messagesSnap.docs) {
          const msg = msgDoc.data() as Partial<SupportMessage>;
          for (const att of msg.attachments || []) {
            if (!att?.storagePath) continue;
            try {
              await deleteStorageFile(att.storagePath);
              deletedFiles++;
            } catch (err) {
              logger.warn('[Support] Failed deleting expired attachment from storage', {
                threadId: threadDoc.id,
                storagePath: att.storagePath,
                err,
              });
            }
          }
        }
      }

      // Delete subcollection docs and parent thread in chunked batches (Firestore limit: 500 ops)
      const allRefs: admin.firestore.DocumentReference[] = [
        ...messagesSnap.docs.map((d) => d.ref),
        ...notesSnap.docs.map((d) => d.ref),
        threadDoc.ref,
      ];
      for (let i = 0; i < allRefs.length; i += 400) {
        const batch = db.batch();
        for (const ref of allRefs.slice(i, i + 400)) {
          batch.delete(ref);
        }
        await batch.commit();
      }

      purgedMessages += messagesSnap.size;
      purgedNotes += notesSnap.size;
      purgedThreads++;
      deletedAnyInPage = true;
    }

    if (expiredSnap.size < pageLimit || !deletedAnyInPage) break;
  }

  return { purgedThreads, purgedMessages, purgedNotes, deletedFiles };
}

export const purgeExpiredDeletedSupportThreads = onSchedule('0 3 * * *', async () => {
  const db = admin.firestore();
  const result = await purgeExpiredDeletedSupportThreadsCore(
    db,
    new Date().toISOString(),
    async (storagePath: string) => {
      await admin.storage().bucket().file(storagePath).delete({ ignoreNotFound: true });
    },
  );
  logger.info('Completed daily purge of expired deleted support threads', result);
});
