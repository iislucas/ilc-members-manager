/* inbound-email-sync.ts
 *
 * Bridges emails delivered to `web-helper-team@iliqchuan.com` (via the
 * `notifications@iliqchuan.com` Workspace mailbox added to the Google Group)
 * into the portal's unified `support_threads` Firestore collection.
 *
 * Authentication (stored in a single optional Cloud Secret `GMAIL_SUPPORT_CREDENTIALS`):
 *   1. Service Account JSON with Domain-Wide Delegation enabled for Gmail scope
 *      (`https://www.googleapis.com/auth/gmail.modify`), impersonating
 *      `environment.email.smtpUser || environment.email.from` (e.g. `notifications@iliqchuan.com`).
 *   2. OR OAuth2 JSON `{ "client_id": "...", "client_secret": "...", "refresh_token": "..." }`
 *      authorized for the `notifications@iliqchuan.com` mailbox.
 *
 * When `GMAIL_SUPPORT_CREDENTIALS` is unset, sync functions no-op gracefully so
 * the rest of the Support Inbox deploys and operates cleanly in-app.
 */

import * as crypto from 'node:crypto';
import axios from 'axios';
import * as admin from 'firebase-admin';
import * as logger from 'firebase-functions/logger';
import { onCall } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import { allowedOrigins, assertAdmin } from '../common';
import { environment } from '../environment/environment';
import { FirestoreCollection, FirestoreSubcollection } from '../data-model/collections';
import { normalizeEmail } from '../data-model/email';
import { NotificationAudience, NotificationKind } from '../data-model/notifications';
import {
  SUPPORT_MESSAGE_SCHEMA_VERSION,
  SupportAttachment,
  SupportCategory,
  SupportChannel,
  SupportEmailSyncState,
  SupportInternalNote,
  SupportInternalNoteKind,
  SupportMessage,
  SupportMessageAuthorRole,
  SupportThread,
  SupportThreadStatus,
  SyncInboundSupportEmailsResponse,
  extractSupportThreadRef,
  getAdminDisplaySubject,
  getMemberDisplaySubject,
  isAutoReplyOrBounce,
  makeSupportPreview,
  stripQuotedEmailReply,
} from '../data-model/support';
import {
  getActiveAdmins,
  isActiveAdminEmail,
  makeSupportNotificationSnippet,
  notifyMemberDocIds,
  resolveAssigneeMemberDocIds,
  resolveMemberByEmailOptional,
} from './support-actions';

export const gmailSupportCredentials = defineSecret('GMAIL_SUPPORT_CREDENTIALS');

const SYNC_STATE_DOC = 'system/support-email-sync';
const SYNCED_LABEL_NAME = 'PortalSynced';
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const ALLOWED_ATTACHMENT_MIME = /^(image\/(jpeg|png|webp|gif)|application\/pdf)$/i;

export interface ParsedEmailAttachment {
  fileName: string;
  contentType: string;
  sizeBytes: number;
  data: Buffer;
}

export interface ParsedInboundEmail {
  gmailMessageId: string;
  gmailThreadId: string;
  messageIdHeader: string;
  inReplyToHeader: string;
  referencesHeader: string;
  headers: Record<string, string>;
  fromRaw: string;
  replyToRaw: string;
  toRaw: string;
  ccRaw: string;
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  receivedAtIso: string;
  attachments: ParsedEmailAttachment[];
}

export interface IngestResult {
  action: 'created' | 'appended' | 'skipped';
  reason?: string;
  threadId?: string;
  messageId?: string;
}

export type AttachmentStorageWriter = (
  storagePath: string,
  data: Buffer,
  contentType: string,
) => Promise<void>;

/**
 * Extracts `{ name, email }` from an RFC 5322 address header such as
 * `"Christopher Wood" <christoferw@yahoo.com>` or `user@example.com`.
 */
export function parseAddressHeader(raw: string): { name: string; email: string } {
  const input = (raw || '').trim();
  if (!input) return { name: '', email: '' };

  const angleMatch = input.match(/^(.*?)<([^<>@\s]+@[^<>@\s]+)>/);
  if (angleMatch) {
    const rawName = angleMatch[1]
      .trim()
      .replace(/^["']+|["']+$/g, '')
      .replace(/\s+via\s+web-helper-team$/i, '')
      .trim()
      .replace(/^["']+|["']+$/g, '');
    return {
      name: rawName,
      email: normalizeEmail(angleMatch[2]),
    };
  }

  const emailOnly = input.match(/([^\s<>,"']+@[^\s<>,"']+)/);
  if (emailOnly) {
    return { name: '', email: normalizeEmail(emailOnly[1]) };
  }
  return { name: '', email: '' };
}

/**
 * Resolves the real external sender for Google Groups DMARC-rewritten messages
 * (e.g. `From: "'Chris' via web-helper-team" <web-helper-team@iliqchuan.com>`
 * with `Reply-To: christoferw@yahoo.com` or `X-Original-Sender`).
 */
export function resolveInboundSender(
  parsed: Pick<ParsedInboundEmail, 'fromRaw' | 'replyToRaw' | 'headers'>,
  groupAddress: string,
): { name: string; email: string } {
  const from = parseAddressHeader(parsed.fromRaw);
  const normalizedGroup = normalizeEmail(groupAddress);

  if (from.email && from.email !== normalizedGroup) {
    return from;
  }

  // Google Groups DMARC rewrite — inspect Reply-To and X-Original-Sender
  const replyTo = parseAddressHeader(parsed.replyToRaw);
  if (replyTo.email && replyTo.email !== normalizedGroup) {
    return {
      name: replyTo.name || from.name || replyTo.email.split('@')[0],
      email: replyTo.email,
    };
  }

  const lowerHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.headers || {})) {
    lowerHeaders[k.toLowerCase()] = v;
  }
  const origSender = parseAddressHeader(lowerHeaders['x-original-sender'] || '');
  if (origSender.email && origSender.email !== normalizedGroup) {
    return {
      name: from.name || origSender.name || origSender.email.split('@')[0],
      email: origSender.email,
    };
  }

  return from;
}

/**
 * Extracts all `<...>` Message-ID tokens from References / In-Reply-To headers.
 */
export function parseMessageIdList(headerValue: string): string[] {
  if (!headerValue) return [];
  const matches = headerValue.match(/<[^<>\s]+>/g);
  if (matches && matches.length > 0) {
    return Array.from(new Set(matches));
  }
  const trimmed = headerValue.trim();
  return trimmed ? [trimmed] : [];
}

/**
 * Very conservative server-side HTML sanitizer for inbound emails (client also
 * runs DOMPurify before rendering). Strips `<script>`, `<style>`, `<iframe>`,
 * event handlers, and `javascript:` URLs.
 */
export function sanitizeInboundHtml(html?: string): string | undefined {
  if (!html || !html.trim()) return undefined;
  return html
    .replace(/<(script|style|iframe|object|embed|form)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|iframe|object|embed)[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript\s*:/gi, 'blocked:')
    .trim();
}

function inferCategoryFromSubject(subject: string, body: string): SupportCategory {
  const hay = `${subject} ${body}`.toLowerCase();
  if (/\b(vimeo|video|vod|watch|my videos|series|mp4)\b/.test(hay)) {
    return SupportCategory.Videos;
  }
  if (/\b(grading|level|student \d|exam)\b/.test(hay)) {
    return SupportCategory.Gradings;
  }
  if (/\b(event|workshop|retreat|register|registration)\b/.test(hay)) {
    return SupportCategory.Events;
  }
  if (/\b(login|sign in|password|account|email link)\b/.test(hay)) {
    return SupportCategory.Login;
  }
  if (/\b(membership|renew|renewal|subscription|license|invoice|stripe)\b/.test(hay)) {
    return SupportCategory.Membership;
  }
  return SupportCategory.Other;
}

/**
 * Pure, testable ingestion pipeline for a single parsed inbound email.
 */
export async function ingestInboundEmailMessage(
  db: admin.firestore.Firestore,
  writeAttachment: AttachmentStorageWriter,
  parsed: ParsedInboundEmail,
): Promise<IngestResult> {
  const lowerHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.headers || {})) {
    lowerHeaders[k.toLowerCase()] = v;
  }

  // 1. Suppress outbound echoes sent by the portal itself
  if (lowerHeaders['x-ilc-support-message-id']) {
    return { action: 'skipped', reason: 'portal_outbound_echo' };
  }

  const groupEmail = normalizeEmail(environment.email?.contact || 'web-helper-team@iliqchuan.com');
  const portalFromEmail = normalizeEmail(environment.email?.from || 'notifications@iliqchuan.com');
  const sender = resolveInboundSender(parsed, groupEmail);

  if (!sender.email) {
    return { action: 'skipped', reason: 'missing_sender_email' };
  }
  if (sender.email === portalFromEmail) {
    return { action: 'skipped', reason: 'portal_sender_self_echo' };
  }
  if (isAutoReplyOrBounce(parsed.headers, sender.email)) {
    return { action: 'skipped', reason: 'auto_reply_or_bounce' };
  }

  const normalizedMsgId = (parsed.messageIdHeader || parsed.gmailMessageId || '').trim();
  const inReplyToIds = parseMessageIdList(parsed.inReplyToHeader);
  const referenceIds = Array.from(
    new Set([...parseMessageIdList(parsed.referencesHeader), ...inReplyToIds]),
  );

  // 2. Match existing support thread via 3-tier lookup:
  //    (a) Gmail threadId, (b) In-Reply-To/References, (c) [Ref: #<threadId>] token
  let existingThread: SupportThread | null = null;

  if (parsed.gmailThreadId) {
    const snap = await db
      .collection(FirestoreCollection.SupportThreads)
      .where('emailThreadId', '==', parsed.gmailThreadId)
      .limit(1)
      .get();
    if (!snap.empty) {
      existingThread = { ...(snap.docs[0].data() as SupportThread), docId: snap.docs[0].id };
    }
  }

  if (!existingThread && referenceIds.length > 0) {
    for (const refId of referenceIds.slice(-5).reverse()) {
      const snap = await db
        .collection(FirestoreCollection.SupportThreads)
        .where('emailReferences', 'array-contains', refId)
        .limit(1)
        .get();
      if (!snap.empty) {
        existingThread = { ...(snap.docs[0].data() as SupportThread), docId: snap.docs[0].id };
        break;
      }
    }
  }

  if (!existingThread) {
    const refThreadId =
      extractSupportThreadRef(parsed.subject) || extractSupportThreadRef(parsed.bodyText);
    if (refThreadId) {
      const refSnap = await db
        .collection(FirestoreCollection.SupportThreads)
        .doc(refThreadId)
        .get();
      if (refSnap.exists) {
        existingThread = { ...(refSnap.data() as SupportThread), docId: refSnap.id };
      }
    }
  }

  // 3. Dedupe against already-ingested externalMessageId
  if (existingThread && normalizedMsgId) {
    const dupSnap = await db
      .collection(FirestoreCollection.SupportThreads)
      .doc(existingThread.docId)
      .collection(FirestoreSubcollection.Messages)
      .where('externalMessageId', '==', normalizedMsgId)
      .limit(1)
      .get();
    if (!dupSnap.empty) {
      return {
        action: 'skipped',
        reason: 'duplicate_message_id',
        threadId: existingThread.docId,
      };
    }
  }

  const threadRef = existingThread
    ? db.collection(FirestoreCollection.SupportThreads).doc(existingThread.docId)
    : db.collection(FirestoreCollection.SupportThreads).doc();
  const messageRef = threadRef.collection(FirestoreSubcollection.Messages).doc();

  // 4. Upload safe attachments to Firebase Storage
  const storedAttachments: SupportAttachment[] = [];
  for (let i = 0; i < (parsed.attachments || []).length && storedAttachments.length < 10; i++) {
    const att = parsed.attachments[i];
    if (!att.data || att.data.length === 0 || att.data.length > MAX_ATTACHMENT_BYTES) continue;
    if (!ALLOWED_ATTACHMENT_MIME.test(att.contentType || '')) continue;
    const safeName = (att.fileName || `attachment_${i + 1}`)
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .slice(0, 120);
    const attId = `${messageRef.id}_${i + 1}`;
    const storagePath = `support/${threadRef.id}/attachments/${attId}_${safeName}`;
    await writeAttachment(storagePath, att.data, att.contentType);
    storedAttachments.push({
      id: attId,
      fileName: att.fileName || safeName,
      contentType: att.contentType,
      sizeBytes: att.data.length,
      storagePath,
    });
  }

  const cleanText = stripQuotedEmailReply(parsed.bodyText) || '(No message body)';
  const sanitizedHtml = sanitizeInboundHtml(parsed.bodyHtml);
  const nowIso = parsed.receivedAtIso || new Date().toISOString();
  const resolvedMember = await resolveMemberByEmailOptional(db, sender.email);
  const senderIsAdmin = await isActiveAdminEmail(db, sender.email);
  const authorName =
    resolvedMember?.name || sender.name || sender.email.split('@')[0] || sender.email;
  const allRefs = Array.from(
    new Set([
      ...(existingThread?.emailReferences || []),
      ...referenceIds,
      ...(normalizedMsgId ? [normalizedMsgId] : []),
    ]),
  ).slice(-25);

  const authorRole = senderIsAdmin
    ? SupportMessageAuthorRole.Admin
    : resolvedMember
      ? SupportMessageAuthorRole.Member
      : SupportMessageAuthorRole.Guest;

  const messageDoc: Omit<SupportMessage, 'docId'> = {
    threadId: threadRef.id,
    schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
    authorRole,
    authorEmail: sender.email,
    authorName,
    ...(resolvedMember?.memberDocId ? { authorMemberDocId: resolvedMember.memberDocId } : {}),
    channel: SupportChannel.Email,
    bodyText: cleanText,
    ...(sanitizedHtml ? { bodyHtmlSanitized: sanitizedHtml } : {}),
    attachments: storedAttachments,
    ...(normalizedMsgId ? { externalMessageId: normalizedMsgId } : {}),
    createdAt: nowIso,
    editHistory: [],
    serverUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  if (!existingThread) {
    const subject = (parsed.subject || '(No Subject)').trim().slice(0, 200);
    const threadDoc: Omit<SupportThread, 'docId'> = {
      requesterSpecifiedSubject: subject,
      status: SupportThreadStatus.Open,
      channel: SupportChannel.Email,
      category: inferCategoryFromSubject(subject, cleanText),
      requesterEmail: sender.email,
      requesterName: authorName,
      ...(resolvedMember?.memberDocId ? { memberDocId: resolvedMember.memberDocId } : {}),
      ...(resolvedMember?.memberId ? { memberId: resolvedMember.memberId } : {}),
      lastMessagePreview: makeSupportPreview(cleanText),
      lastMessageAt: nowIso,
      lastMessageRole: authorRole,
      messageCount: 1,
      internalNoteCount: 0,
      hasAttachments: storedAttachments.length > 0,
      unreadByAdmin: true,
      unreadByMember: false,
      ...(parsed.gmailThreadId ? { emailThreadId: parsed.gmailThreadId } : {}),
      ...(normalizedMsgId ? { lastEmailMessageId: normalizedMsgId } : {}),
      emailReferences: allRefs,
      createdAt: nowIso,
      lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
    };

    const batch = db.batch();
    batch.set(threadRef, threadDoc);
    batch.set(messageRef, messageDoc);
    await batch.commit();

    const admins = await getActiveAdmins(db);
    const memberBadge = resolvedMember?.memberId ? ` (${resolvedMember.memberId})` : '';
    const snippet = makeSupportNotificationSnippet(cleanText);
    await notifyMemberDocIds(
      db,
      admins.flatMap((a) => a.memberDocIds),
      {
        kind: NotificationKind.SupportThreadNew,
        audience: NotificationAudience.Admin,
        markdown: `New support email: [${subject}](/admin/support/${threadRef.id}) — **${authorName}${memberBadge}**: "${snippet}"`,
        createdAt: nowIso,
        dismissed: false,
        data: {
          threadId: threadRef.id,
          subject,
          messageId: messageRef.id,
          requesterName: authorName,
          actorName: authorName,
          latestSnippet: snippet,
        },
      },
    );

    return { action: 'created', threadId: threadRef.id, messageId: messageRef.id };
  }

  // Appending to an existing thread
  const wasCompleted = existingThread.status === SupportThreadStatus.Completed;
  const assigneeIds = await resolveAssigneeMemberDocIds(db, existingThread);
  const ownerStillAdmin =
    Boolean(existingThread.assigneeEmail) &&
    (await isActiveAdminEmail(db, existingThread.assigneeEmail!));

  const nextStatus = senderIsAdmin
    ? SupportThreadStatus.WaitingOnMember
    : ownerStillAdmin
      ? SupportThreadStatus.Assigned
      : SupportThreadStatus.Open;

  const threadUpdate: Record<string, unknown> = {
    status: nextStatus,
    lastMessagePreview: makeSupportPreview(cleanText),
    lastMessageAt: nowIso,
    lastMessageRole: authorRole,
    messageCount: admin.firestore.FieldValue.increment(1),
    unreadByAdmin: !senderIsAdmin,
    unreadByMember: senderIsAdmin,
    emailReferences: allRefs,
    lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (parsed.gmailThreadId && !existingThread.emailThreadId) {
    threadUpdate['emailThreadId'] = parsed.gmailThreadId;
  }
  if (normalizedMsgId) {
    threadUpdate['lastEmailMessageId'] = normalizedMsgId;
  }
  if (storedAttachments.length > 0) {
    threadUpdate['hasAttachments'] = true;
  }
  if (!senderIsAdmin && wasCompleted) {
    threadUpdate['completedAt'] = admin.firestore.FieldValue.delete();
    threadUpdate['completedByEmail'] = admin.firestore.FieldValue.delete();
    threadUpdate['completedByName'] = admin.firestore.FieldValue.delete();
  }

  const batch = db.batch();
  batch.set(messageRef, messageDoc);
  batch.update(threadRef, threadUpdate);
  if (!senderIsAdmin && wasCompleted) {
    const noteRef = threadRef.collection(FirestoreSubcollection.InternalNotes).doc();
    const note: Omit<SupportInternalNote, 'docId'> = {
      threadId: threadRef.id,
      kind: SupportInternalNoteKind.StatusChange,
      authorEmail: sender.email,
      authorName,
      bodyText: `Conversation automatically reopened by an email reply from ${authorName}.`,
      createdAt: nowIso,
    };
    batch.set(noteRef, note);
    batch.update(threadRef, {
      internalNoteCount: admin.firestore.FieldValue.increment(1),
    });
  }
  await batch.commit();

  const replySnippet = makeSupportNotificationSnippet(cleanText);
  const adminSubject = getAdminDisplaySubject(existingThread);
  const memberSubject = getMemberDisplaySubject(existingThread);
  if (!senderIsAdmin) {
    // Notify ONLY the assigned admin when assigned; otherwise notify all admins
    if (ownerStillAdmin) {
      if (assigneeIds.length > 0) {
        await notifyMemberDocIds(db, assigneeIds, {
          kind: NotificationKind.SupportThreadMemberReplied,
          audience: NotificationAudience.You,
          markdown: `New email reply in [${adminSubject}](/admin/support/${threadRef.id}) — **${authorName}**: "${replySnippet}"`,
          createdAt: nowIso,
          dismissed: false,
          data: {
            threadId: threadRef.id,
            subject: adminSubject,
            messageId: messageRef.id,
            requesterName: authorName,
            actorName: authorName,
            latestSnippet: replySnippet,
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
          markdown: `New email reply in unassigned thread [${adminSubject}](/admin/support/${threadRef.id}) — **${authorName}**: "${replySnippet}"`,
          createdAt: nowIso,
          dismissed: false,
          data: {
            threadId: threadRef.id,
            subject: adminSubject,
            messageId: messageRef.id,
            requesterName: authorName,
            actorName: authorName,
            latestSnippet: replySnippet,
          },
        },
      );
    }
  } else if (existingThread.memberDocId) {
    await notifyMemberDocIds(db, [existingThread.memberDocId], {
      kind: NotificationKind.SupportThreadAdminReplied,
      audience: NotificationAudience.You,
      markdown: `Reply in [${memberSubject}](/support/${threadRef.id}) — **${authorName}**: "${replySnippet}"`,
      createdAt: nowIso,
      dismissed: false,
      data: {
        threadId: threadRef.id,
        subject: memberSubject,
        messageId: messageRef.id,
        actorName: authorName,
        latestSnippet: replySnippet,
      },
    });
  }

  return { action: 'appended', threadId: threadRef.id, messageId: messageRef.id };
}

// ---------------------------------------------------------------------------
// Gmail API Client (Service Account DWD or OAuth Refresh Token)
// ---------------------------------------------------------------------------

interface ServiceAccountCreds {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

interface OAuthRefreshCreds {
  client_id: string;
  client_secret: string;
  refresh_token: string;
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function getGmailAccessToken(rawSecret: string, mailboxEmail: string): Promise<string> {
  const parsed = JSON.parse(rawSecret) as Partial<ServiceAccountCreds & OAuthRefreshCreds>;

  if (parsed.refresh_token && parsed.client_id && parsed.client_secret) {
    const res = await axios.post(
      'https://oauth2.googleapis.com/token',
      new URLSearchParams({
        client_id: parsed.client_id,
        client_secret: parsed.client_secret,
        refresh_token: parsed.refresh_token,
        grant_type: 'refresh_token',
      }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
    );
    return res.data.access_token as string;
  }

  if (parsed.client_email && parsed.private_key) {
    const nowSec = Math.floor(Date.now() / 1000);
    const tokenUri = parsed.token_uri || 'https://oauth2.googleapis.com/token';
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claimSet = base64url(
      JSON.stringify({
        iss: parsed.client_email,
        sub: mailboxEmail,
        scope: 'https://www.googleapis.com/auth/gmail.modify',
        aud: tokenUri,
        exp: nowSec + 3600,
        iat: nowSec,
      }),
    );
    const signingInput = `${header}.${claimSet}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(signingInput);
    const signature = base64url(signer.sign(parsed.private_key));
    const assertion = `${signingInput}.${signature}`;

    const res = await axios.post(
      tokenUri,
      new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
    );
    return res.data.access_token as string;
  }

  throw new Error('GMAIL_SUPPORT_CREDENTIALS must be a Service Account JSON or OAuth refresh token JSON.');
}

interface GmailPayloadPart {
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name: string; value: string }>;
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: GmailPayloadPart[];
}

function decodeBase64Url(data?: string): Buffer {
  if (!data) return Buffer.alloc(0);
  const b64 = data.replace(/-/g, '+').replace(/_/g, '/');
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  return Buffer.from(b64 + pad, 'base64');
}

async function ensureGmailLabel(accessToken: string, labelName: string): Promise<string> {
  const headers = { Authorization: `Bearer ${accessToken}` };
  const listRes = await axios.get('https://gmail.googleapis.com/gmail/v1/users/me/labels', {
    headers,
  });
  const existing = (listRes.data.labels || []).find(
    (l: { name?: string }) => l.name === labelName,
  );
  if (existing?.id) return existing.id as string;

  const createRes = await axios.post(
    'https://gmail.googleapis.com/gmail/v1/users/me/labels',
    {
      name: labelName,
      labelListVisibility: 'labelShow',
      messageListVisibility: 'show',
    },
    { headers },
  );
  return createRes.data.id as string;
}

async function fetchAndParseGmailMessage(
  accessToken: string,
  gmailMessageId: string,
): Promise<ParsedInboundEmail> {
  const headers = { Authorization: `Bearer ${accessToken}` };
  const res = await axios.get(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${gmailMessageId}`,
    { headers, params: { format: 'full' } },
  );
  const msg = res.data as {
    id: string;
    threadId: string;
    internalDate?: string;
    payload?: GmailPayloadPart;
  };

  const headerMap: Record<string, string> = {};
  for (const h of msg.payload?.headers || []) {
    headerMap[h.name.toLowerCase()] = h.value;
  }

  let bodyText = '';
  let bodyHtml = '';
  const attachments: ParsedEmailAttachment[] = [];

  const walk = async (part?: GmailPayloadPart): Promise<void> => {
    if (!part) return;
    const mt = (part.mimeType || '').toLowerCase();
    if (part.filename && part.body?.attachmentId) {
      const size = part.body.size || 0;
      if (size > 0 && size <= MAX_ATTACHMENT_BYTES && ALLOWED_ATTACHMENT_MIME.test(mt)) {
        const attRes = await axios.get(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${gmailMessageId}/attachments/${part.body.attachmentId}`,
          { headers },
        );
        attachments.push({
          fileName: part.filename,
          contentType: mt,
          sizeBytes: size,
          data: decodeBase64Url(attRes.data?.data),
        });
      }
    } else if (mt === 'text/plain' && part.body?.data && !bodyText) {
      bodyText = decodeBase64Url(part.body.data).toString('utf8');
    } else if (mt === 'text/html' && part.body?.data && !bodyHtml) {
      bodyHtml = decodeBase64Url(part.body.data).toString('utf8');
    }
    for (const child of part.parts || []) {
      await walk(child);
    }
  };

  await walk(msg.payload);

  if (!bodyText && bodyHtml) {
    bodyText = bodyHtml
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<[^>]+>/g, '')
      .trim();
  }

  const receivedAtIso = msg.internalDate
    ? new Date(Number(msg.internalDate)).toISOString()
    : new Date().toISOString();

  return {
    gmailMessageId: msg.id,
    gmailThreadId: msg.threadId,
    messageIdHeader: headerMap['message-id'] || '',
    inReplyToHeader: headerMap['in-reply-to'] || '',
    referencesHeader: headerMap['references'] || '',
    headers: headerMap,
    fromRaw: headerMap['from'] || '',
    replyToRaw: headerMap['reply-to'] || '',
    toRaw: headerMap['to'] || '',
    ccRaw: headerMap['cc'] || '',
    subject: headerMap['subject'] || '(No Subject)',
    bodyText,
    bodyHtml: bodyHtml || undefined,
    receivedAtIso,
    attachments,
  };
}

export async function runInboundEmailSync(
  db: admin.firestore.Firestore,
  rawSecret: string,
): Promise<SyncInboundSupportEmailsResponse> {
  const mailboxEmail = normalizeEmail(
    environment.email?.smtpUser || environment.email?.from || 'notifications@iliqchuan.com',
  );
  const contactGroup = normalizeEmail(
    environment.email?.contact || 'web-helper-team@iliqchuan.com',
  );

  const trimmedSecret = (rawSecret || '').trim();
  if (!trimmedSecret || trimmedSecret === '{}' || trimmedSecret.toLowerCase() === 'disabled') {
    logger.info('[SupportEmailSync] GMAIL_SUPPORT_CREDENTIALS secret not configured; skipping.');
    return {
      success: true,
      configured: false,
      processedCount: 0,
      skippedCount: 0,
      errorCount: 0,
      message: 'Inbound email sync is not yet configured (GMAIL_SUPPORT_CREDENTIALS secret not set).',
    };
  }

  const accessToken = await getGmailAccessToken(trimmedSecret, mailboxEmail);
  const headers = { Authorization: `Bearer ${accessToken}` };
  const labelId = await ensureGmailLabel(accessToken, SYNCED_LABEL_NAME);

  // Query recent unsynced emails sent to web-helper-team@ (or direct replies to notifications@)
  const q = `-label:${SYNCED_LABEL_NAME} (to:${contactGroup} OR list:${contactGroup} OR in:inbox) newer_than:14d`;
  const listRes = await axios.get('https://gmail.googleapis.com/gmail/v1/users/me/messages', {
    headers,
    params: { q, maxResults: 30 },
  });

  const messages = (listRes.data.messages || []) as Array<{ id: string }>;
  // Process oldest-first so threads are created before replies
  messages.reverse();

  const bucket = admin.storage().bucket();
  const storageWriter: AttachmentStorageWriter = async (storagePath, data, contentType) => {
    await bucket.file(storagePath).save(data, {
      metadata: { contentType },
      resumable: false,
    });
  };

  let processedCount = 0;
  let skippedCount = 0;
  let errorCount = 0;

  for (const item of messages) {
    try {
      const parsed = await fetchAndParseGmailMessage(accessToken, item.id);
      const res = await ingestInboundEmailMessage(db, storageWriter, parsed);
      if (res.action === 'skipped') {
        skippedCount++;
      } else {
        processedCount++;
      }
      // Tag message with PortalSynced so it is not reprocessed on the next sweep
      await axios.post(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${item.id}/modify`,
        { addLabelIds: [labelId] },
        { headers },
      );
    } catch (err) {
      errorCount++;
      logger.error(`[SupportEmailSync] Failed processing Gmail message ${item.id}:`, err);
    }
  }

  const syncState: SupportEmailSyncState = {
    mailboxEmail,
    lastSyncAt: new Date().toISOString(),
    lastSyncedCount: processedCount,
    lastError: errorCount > 0 ? `${errorCount} message(s) failed to sync` : null,
  };
  await db.doc(SYNC_STATE_DOC).set(syncState, { merge: true });

  logger.info('[SupportEmailSync] Completed sweep', {
    mailboxEmail,
    processedCount,
    skippedCount,
    errorCount,
  });

  return {
    success: true,
    configured: true,
    processedCount,
    skippedCount,
    errorCount,
  };
}

export const syncInboundSupportEmails = onSchedule(
  {
    schedule: 'every 5 minutes',
    secrets: [gmailSupportCredentials],
    timeoutSeconds: 120,
  },
  async () => {
    const db = admin.firestore();
    await runInboundEmailSync(db, gmailSupportCredentials.value() || '');
  },
);

export const manualSyncSupportEmails = onCall<void, Promise<SyncInboundSupportEmailsResponse>>(
  {
    cors: allowedOrigins,
    secrets: [gmailSupportCredentials],
    timeoutSeconds: 120,
  },
  async (request) => {
    await assertAdmin(request);
    const db = admin.firestore();
    return runInboundEmailSync(db, gmailSupportCredentials.value() || '');
  },
);
