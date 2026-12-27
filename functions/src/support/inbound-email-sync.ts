/* inbound-email-sync.ts
 *
 * Bridges emails delivered to `support@iliqchuan.com` (and legacy backup group
 * `web-helper-team@iliqchuan.com`, of which `support@iliqchuan.com` remains a
 * member) into the portal's unified `support_threads` Firestore collection.
 *
 * Authentication (stored in a single optional Cloud Secret `GMAIL_SUPPORT_CREDENTIALS`):
 *   1. Service Account JSON with Domain-Wide Delegation enabled for Gmail scope
 *      (`https://www.googleapis.com/auth/gmail.modify`), impersonating
 *      `environment.email.smtpUser || environment.email.from` (e.g. `support@iliqchuan.com`).
 *   2. OR OAuth2 JSON `{ "client_id": "...", "client_secret": "...", "refresh_token": "..." }`
 *      authorized for the `support@iliqchuan.com` mailbox.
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
  DEFAULT_SUPPORT_INTERNAL_EMAILS,
  LEGACY_SUPPORT_GROUP_EMAIL,
  SUPPORT_MESSAGE_SCHEMA_VERSION,
  SupportAttachment,
  SupportCategory,
  SupportChannel,
  SupportEmailMetadata,
  SupportEmailSyncState,
  SupportInternalNote,
  SupportInternalNoteKind,
  SupportMessage,
  SupportMessageAuthorRole,
  SupportThread,
  SupportThreadStatus,
  SyncInboundSupportEmailsResponse,
  extractSupportThreadIdFromMessageIds,
  extractSupportThreadRef,
  getAdminDisplaySubject,
  getMemberDisplaySubject,
  getThreadParticipantEmails,
  isAutoReplyOrBounce,
  makeSupportPreview,
  mergeEmailReferences,
  normalizeEmailMessageId,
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

const EXT_TO_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
};

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
};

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
 * Parses a comma-separated RFC 5322 recipient header (`To:` / `Cc:`) into
 * deduplicated `{ name, email }` entries, preserving quoted display names
 * that contain commas (e.g. `"Dixon, Lucas" <lucas@iliqchuan.com>`).
 */
export function parseAddressListHeader(raw: string): Array<{ name: string; email: string }> {
  const input = (raw || '').trim();
  if (!input) return [];

  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inQuotes) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === ',' && !inQuotes) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) {
    parts.push(current);
  }

  const seen = new Set<string>();
  const results: Array<{ name: string; email: string }> = [];
  for (const part of parts) {
    const parsed = parseAddressHeader(part);
    if (!parsed.email || seen.has(parsed.email)) continue;
    seen.add(parsed.email);
    results.push(parsed);
  }
  return results;
}

/**
 * Resolves the real external sender for Google Groups DMARC-rewritten messages
 * (e.g. `From: "'Chris' via web-helper-team" <web-helper-team@iliqchuan.com>`
 * with `Reply-To: christoferw@yahoo.com` or `X-Original-Sender`).
 */
export function resolveInboundSender(
  parsed: Pick<ParsedInboundEmail, 'fromRaw' | 'replyToRaw' | 'headers'>,
  groupAddresses: string | Iterable<string>,
): { name: string; email: string } {
  const from = parseAddressHeader(parsed.fromRaw);
  const groupSet = new Set<string>(
    typeof groupAddresses === 'string'
      ? [normalizeEmail(groupAddresses)].filter(Boolean)
      : Array.from(groupAddresses, (addr) => normalizeEmail(addr)).filter(Boolean),
  );

  if (from.email && !groupSet.has(from.email)) {
    return from;
  }

  // Google Groups DMARC rewrite — inspect Reply-To and X-Original-Sender
  const replyTo = parseAddressHeader(parsed.replyToRaw);
  if (replyTo.email && !groupSet.has(replyTo.email)) {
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
  if (origSender.email && !groupSet.has(origSender.email)) {
    return {
      name: from.name || origSender.name || origSender.email.split('@')[0],
      email: origSender.email,
    };
  }

  return from;
}

/**
 * Extracts and normalizes all `<...>` Message-ID tokens from References / In-Reply-To headers.
 */
export function parseMessageIdList(headerValue: string): string[] {
  if (!headerValue) return [];
  const matches = headerValue.match(/<[^<>\s]+>/g);
  if (matches && matches.length > 0) {
    return Array.from(new Set(matches.map((m) => normalizeEmailMessageId(m)).filter(Boolean)));
  }
  const single = normalizeEmailMessageId(headerValue);
  return single ? [single] : [];
}

/**
 * Decodes common named and numeric HTML entities into plain UTF-8 characters.
 */
export function decodeHtmlEntities(text: string): string {
  if (!text) return '';
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&amp;/gi, '&');
}

/**
 * Converts HTML-only inbound email bodies into readable plain text, stripping
 * `<head>`, `<style>`, and `<script>` blocks and decoding HTML entities.
 */
export function htmlToPlainText(html: string): string {
  if (!html) return '';
  const stripped = html
    .replace(/<(head|style|script)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeHtmlEntities(stripped)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Normalizes email attachment MIME types (mapping `image/jpg` -> `image/jpeg` and
 * inferring image/PDF types from filename extensions when sent as `application/octet-stream`).
 */
export function resolveAttachmentContentType(rawMime: string, fileName: string): string {
  const cleaned = (rawMime || '').split(';')[0].trim().toLowerCase();
  if (cleaned === 'image/jpg') return 'image/jpeg';
  if (ALLOWED_ATTACHMENT_MIME.test(cleaned)) return cleaned;
  if (!cleaned || cleaned === 'application/octet-stream' || cleaned === 'binary/octet-stream') {
    const extMatch = (fileName || '').trim().toLowerCase().match(/\.[a-z0-9]+$/);
    if (extMatch && EXT_TO_MIME[extMatch[0]]) {
      return EXT_TO_MIME[extMatch[0]];
    }
  }
  return cleaned;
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

  const contactEmail = normalizeEmail(environment.email?.contact || 'support@iliqchuan.com');
  const portalFromEmail = normalizeEmail(environment.email?.from || 'support@iliqchuan.com');
  const mailboxEmail = normalizeEmail(environment.email?.smtpUser || '');
  const internalSupportEmails = new Set<string>(
    [...DEFAULT_SUPPORT_INTERNAL_EMAILS, contactEmail, portalFromEmail, mailboxEmail].filter(Boolean),
  );
  const sender = resolveInboundSender(parsed, internalSupportEmails);

  if (!sender.email) {
    return { action: 'skipped', reason: 'missing_sender_email' };
  }
  if (sender.email === portalFromEmail) {
    return { action: 'skipped', reason: 'portal_sender_self_echo' };
  }
  if (isAutoReplyOrBounce(parsed.headers, sender.email)) {
    return { action: 'skipped', reason: 'auto_reply_or_bounce' };
  }

  const normalizedMsgId = normalizeEmailMessageId(parsed.messageIdHeader || parsed.gmailMessageId);
  const inReplyToIds = parseMessageIdList(parsed.inReplyToHeader);
  const referencesHeaderIds = parseMessageIdList(parsed.referencesHeader);
  // Check In-Reply-To first, then References newest-to-oldest
  const orderedLookupRefIds = Array.from(
    new Set([...inReplyToIds, ...[...referencesHeaderIds].reverse()]),
  );
  // Store in chronological RFC 5322 order (References oldest->newest, then In-Reply-To)
  const referenceIds = Array.from(new Set([...referencesHeaderIds, ...inReplyToIds]));

  // 2. Match existing support thread in strict precedence order:
  //    (a) Deterministic portal outbound Message-ID (<support.<threadId>.<msgId>@...>)
  //    (b) Gmail threadId (emailThreadIds array or legacy emailThreadId)
  //    (c) All RFC 5322 In-Reply-To / References IDs against emailReferences
  //    (d) [Ref: #<threadId>] token in subject, bodyText, or HTML body
  let existingThread: SupportThread | null = null;

  const deterministicThreadId = extractSupportThreadIdFromMessageIds(orderedLookupRefIds);
  if (deterministicThreadId) {
    const directSnap = await db
      .collection(FirestoreCollection.SupportThreads)
      .doc(deterministicThreadId)
      .get();
    if (directSnap.exists) {
      existingThread = { ...(directSnap.data() as SupportThread), docId: directSnap.id };
    }
  }

  if (!existingThread && parsed.gmailThreadId) {
    const arrSnap = await db
      .collection(FirestoreCollection.SupportThreads)
      .where('emailThreadIds', 'array-contains', parsed.gmailThreadId)
      .limit(1)
      .get();
    if (!arrSnap.empty) {
      existingThread = { ...(arrSnap.docs[0].data() as SupportThread), docId: arrSnap.docs[0].id };
    } else {
      const legacySnap = await db
        .collection(FirestoreCollection.SupportThreads)
        .where('emailThreadId', '==', parsed.gmailThreadId)
        .limit(1)
        .get();
      if (!legacySnap.empty) {
        existingThread = {
          ...(legacySnap.docs[0].data() as SupportThread),
          docId: legacySnap.docs[0].id,
        };
      }
    }
  }

  if (!existingThread && orderedLookupRefIds.length > 0) {
    // Query all reference IDs in chunks of 10 (Firestore array-contains-any limit is 30;
    // 10 keeps lookups fast and prioritizes In-Reply-To & newest References first).
    for (let i = 0; i < orderedLookupRefIds.length && !existingThread; i += 10) {
      const chunk = orderedLookupRefIds.slice(i, i + 10);
      const snap = await db
        .collection(FirestoreCollection.SupportThreads)
        .where('emailReferences', 'array-contains-any', chunk)
        .limit(1)
        .get();
      if (!snap.empty) {
        existingThread = { ...(snap.docs[0].data() as SupportThread), docId: snap.docs[0].id };
      }
    }
  }

  if (!existingThread) {
    const refThreadId =
      extractSupportThreadRef(parsed.subject) ||
      extractSupportThreadRef(parsed.bodyText) ||
      (parsed.bodyHtml ? extractSupportThreadRef(htmlToPlainText(parsed.bodyHtml)) : null);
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

  // Follow mergedIntoThreadId redirects (up to 5 hops) so email replies referencing a
  // previously merged source thread land in the live merged target conversation.
  if (existingThread?.mergedIntoThreadId) {
    const visited = new Set<string>([existingThread.docId]);
    let hops = 0;
    while (existingThread?.mergedIntoThreadId && hops < 5) {
      const nextId: string = existingThread.mergedIntoThreadId;
      if (visited.has(nextId)) break;
      visited.add(nextId);
      const nextSnap: admin.firestore.DocumentSnapshot = await db
        .collection(FirestoreCollection.SupportThreads)
        .doc(nextId)
        .get();
      if (!nextSnap.exists) break;
      existingThread = { ...(nextSnap.data() as SupportThread), docId: nextSnap.id };
      hops++;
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

  const resolvedMember = await resolveMemberByEmailOptional(db, sender.email);
  const senderIsAdmin = await isActiveAdminEmail(db, sender.email);

  // 3b. When an admin sends an email that doesn't match an existing thread:
  //     - If they included a non-admin external person in To/Cc alongside
  //       web-helper-team@ or support@ (looping support into a conversation
  //       with someone), DO create the thread in the admin inbox with the
  //       external person as requester and the sending admin as assignee
  //       (without notifying other admins).
  //     - If all recipients are only web-helper-team@, support@, or other
  //       admins (internal admin mail), skip it so it doesn't create noise.
  let adminLoopedExternalRecipient: { name: string; email: string } | null = null;
  if (!existingThread && senderIsAdmin) {
    const candidateRecipients = [
      ...parseAddressListHeader(parsed.toRaw),
      ...parseAddressListHeader(parsed.ccRaw),
    ];
    for (const recipient of candidateRecipients) {
      if (internalSupportEmails.has(recipient.email) || recipient.email === sender.email) {
        continue;
      }
      if (await isActiveAdminEmail(db, recipient.email)) {
        continue;
      }
      adminLoopedExternalRecipient = recipient;
      break;
    }

    if (!adminLoopedExternalRecipient) {
      return { action: 'skipped', reason: 'admin_initiated_email' };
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
    const resolvedMime = resolveAttachmentContentType(att.contentType || '', att.fileName || '');
    if (!ALLOWED_ATTACHMENT_MIME.test(resolvedMime)) continue;
    const safeName = (att.fileName || `attachment_${i + 1}.${MIME_TO_EXT[resolvedMime] || 'bin'}`)
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .slice(0, 120);
    const attId = `${messageRef.id}_${i + 1}`;
    const storagePath = `support/${threadRef.id}/attachments/${attId}_${safeName}`;
    await writeAttachment(storagePath, att.data, resolvedMime);
    storedAttachments.push({
      id: attId,
      fileName: att.fileName || safeName,
      contentType: resolvedMime,
      sizeBytes: att.data.length,
      storagePath,
    });
  }

  const rawBodyText = parsed.bodyText || (parsed.bodyHtml ? htmlToPlainText(parsed.bodyHtml) : '');
  const cleanText = stripQuotedEmailReply(rawBodyText) || '(No message body)';
  const sanitizedHtml = sanitizeInboundHtml(parsed.bodyHtml);
  const nowIso = parsed.receivedAtIso || new Date().toISOString();
  const authorName =
    resolvedMember?.name || sender.name || sender.email.split('@')[0] || sender.email;
  const allRefs = mergeEmailReferences(existingThread?.emailReferences, [
    ...referenceIds,
    ...(normalizedMsgId ? [normalizedMsgId] : []),
  ]);

  const authorRole = senderIsAdmin
    ? SupportMessageAuthorRole.Admin
    : resolvedMember
      ? SupportMessageAuthorRole.Member
      : SupportMessageAuthorRole.Guest;

  const trimmedFrom = (parsed.fromRaw || '').trim();
  const trimmedTo = (parsed.toRaw || '').trim();
  const trimmedCc = (parsed.ccRaw || '').trim();
  const trimmedReplyTo = (parsed.replyToRaw || '').trim();
  const trimmedSubject = (parsed.subject || '').trim().slice(0, 200);
  const emailMetadata: SupportEmailMetadata = {
    ...(trimmedFrom ? { from: trimmedFrom } : {}),
    ...(trimmedTo ? { to: trimmedTo } : {}),
    ...(trimmedCc ? { cc: trimmedCc } : {}),
    ...(trimmedReplyTo && trimmedReplyTo.toLowerCase() !== trimmedFrom.toLowerCase()
      ? { replyTo: trimmedReplyTo }
      : {}),
    ...(trimmedSubject ? { subject: trimmedSubject } : {}),
  };
  const hasEmailMetadata = Object.keys(emailMetadata).length > 0;

  // Collect all external (non-support, non-admin) participant emails on this message
  // from From (if external), To, and Cc so everyone on the email thread can view,
  // participate in-app, and stay CC'd on future admin replies.
  const externalHeaderEmails: string[] = [];
  const externalHeaderSeen = new Set<string>();
  const maybeAddExternalEmail = async (rawEmail: string) => {
    const email = normalizeEmail(rawEmail);
    if (!email || internalSupportEmails.has(email) || externalHeaderSeen.has(email)) {
      return;
    }
    if (email === sender.email && senderIsAdmin) return;
    if (email !== sender.email && (await isActiveAdminEmail(db, email))) return;
    externalHeaderSeen.add(email);
    externalHeaderEmails.push(email);
  };
  if (!senderIsAdmin) {
    await maybeAddExternalEmail(sender.email);
  }
  for (const recipient of [
    ...parseAddressListHeader(parsed.toRaw),
    ...parseAddressListHeader(parsed.ccRaw),
  ]) {
    await maybeAddExternalEmail(recipient.email);
  }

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
    ...(hasEmailMetadata ? { emailMetadata } : {}),
    attachments: storedAttachments,
    ...(normalizedMsgId ? { externalMessageId: normalizedMsgId } : {}),
    createdAt: nowIso,
    editHistory: [],
    serverUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  if (!existingThread) {
    const subject = (parsed.subject || '(No Subject)').trim().slice(0, 200);
    const externalMember = adminLoopedExternalRecipient
      ? await resolveMemberByEmailOptional(db, adminLoopedExternalRecipient.email)
      : null;
    const requesterEmail = adminLoopedExternalRecipient
      ? adminLoopedExternalRecipient.email
      : sender.email;
    const requesterMember = adminLoopedExternalRecipient ? externalMember : resolvedMember;
    const requesterName = adminLoopedExternalRecipient
      ? externalMember?.name ||
        adminLoopedExternalRecipient.name ||
        adminLoopedExternalRecipient.email.split('@')[0] ||
        adminLoopedExternalRecipient.email
      : authorName;
    const participantEmails = getThreadParticipantEmails(
      { requesterEmail, participantEmails: externalHeaderEmails },
      Array.from(internalSupportEmails),
    );
    const additionalCcEmails = participantEmails.filter((e) => e !== requesterEmail);

    const threadDoc: Omit<SupportThread, 'docId'> = {
      requesterSpecifiedSubject: subject,
      status: adminLoopedExternalRecipient
        ? SupportThreadStatus.WaitingOnMember
        : SupportThreadStatus.Open,
      channel: SupportChannel.Email,
      category: inferCategoryFromSubject(subject, cleanText),
      requesterEmail,
      requesterName,
      participantEmails,
      replyByEmail: true,
      ...(requesterMember?.memberDocId ? { memberDocId: requesterMember.memberDocId } : {}),
      ...(requesterMember?.memberId ? { memberId: requesterMember.memberId } : {}),
      ...(adminLoopedExternalRecipient
        ? {
            assigneeEmail: sender.email,
            assigneeName: authorName,
            ...(resolvedMember?.memberDocId ? { assigneeMemberDocId: resolvedMember.memberDocId } : {}),
            acceptedAt: nowIso,
          }
        : {}),
      lastMessagePreview: makeSupportPreview(cleanText),
      lastMessageAt: nowIso,
      lastMessageRole: authorRole,
      messageCount: 1,
      internalNoteCount: 0,
      hasAttachments: storedAttachments.length > 0,
      unreadByAdmin: !adminLoopedExternalRecipient,
      unreadByMember: false,
      ...(parsed.gmailThreadId
        ? { emailThreadId: parsed.gmailThreadId, emailThreadIds: [parsed.gmailThreadId] }
        : {}),
      ...(normalizedMsgId ? { lastEmailMessageId: normalizedMsgId } : {}),
      emailReferences: allRefs,
      ...(trimmedTo ? { emailTo: trimmedTo } : {}),
      ...(additionalCcEmails.length > 0 ? { emailCc: additionalCcEmails } : {}),
      createdAt: nowIso,
      lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
    };

    const batch = db.batch();
    batch.set(threadRef, threadDoc);
    batch.set(messageRef, messageDoc);
    await batch.commit();

    // Only notify admins when an external requester initiated the conversation
    if (!adminLoopedExternalRecipient) {
      const admins = await getActiveAdmins(db);
      const memberBadge = requesterMember?.memberId ? ` (${requesterMember.memberId})` : '';
      const snippet = makeSupportNotificationSnippet(cleanText);
      await notifyMemberDocIds(
        db,
        admins.flatMap((a) => a.memberDocIds),
        {
          kind: NotificationKind.SupportThreadNew,
          audience: NotificationAudience.Admin,
          markdown: `New support email: [${subject}](/admin/support/${threadRef.id}) — **${requesterName}${memberBadge}**: "${snippet}"`,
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
        },
      );
    }

    return { action: 'created', threadId: threadRef.id, messageId: messageRef.id };
  }

  // Appending to an existing thread
  if (!senderIsAdmin && existingThread.isSpam) {
    return { action: 'skipped', reason: 'spam_thread_reply', threadId: existingThread.docId };
  }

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

  const mergedGmailThreadIds = Array.from(
    new Set(
      [
        ...(existingThread.emailThreadIds || []),
        existingThread.emailThreadId || '',
        parsed.gmailThreadId || '',
      ].filter(Boolean),
    ),
  );

  const mergedParticipantEmails = getThreadParticipantEmails(
    {
      requesterEmail: existingThread.requesterEmail,
      participantEmails: [
        ...(existingThread.participantEmails || []),
        ...externalHeaderEmails,
      ],
      emailCc: existingThread.emailCc,
    },
    Array.from(internalSupportEmails),
  );
  const mergedAdditionalCc = mergedParticipantEmails.filter(
    (e) => e !== normalizeEmail(existingThread.requesterEmail),
  );

  const threadUpdate: Record<string, unknown> = {
    status: nextStatus,
    lastMessagePreview: makeSupportPreview(cleanText),
    lastMessageAt: nowIso,
    lastMessageRole: authorRole,
    messageCount: admin.firestore.FieldValue.increment(1),
    unreadByAdmin: !senderIsAdmin,
    unreadByMember: senderIsAdmin,
    emailReferences: allRefs,
    ...(mergedParticipantEmails.length > 0 ? { participantEmails: mergedParticipantEmails } : {}),
    ...(mergedAdditionalCc.length > 0 ? { emailCc: mergedAdditionalCc } : {}),
    ...(typeof existingThread.replyByEmail !== 'boolean' ? { replyByEmail: true } : {}),
    lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (parsed.gmailThreadId && !existingThread.emailThreadId) {
    threadUpdate['emailThreadId'] = parsed.gmailThreadId;
  }
  if (mergedGmailThreadIds.length > 0) {
    threadUpdate['emailThreadIds'] = mergedGmailThreadIds;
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
  } else if (
    existingThread.memberDocId &&
    existingThread.memberDocId !== resolvedMember?.memberDocId
  ) {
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

  const getPartHeader = (part: GmailPayloadPart, name: string): string => {
    const lower = name.toLowerCase();
    return (part.headers || []).find((h) => h.name.toLowerCase() === lower)?.value || '';
  };

  const synthesizeAttachmentName = (part: GmailPayloadPart, resolvedMime: string): string => {
    if (part.filename && part.filename.trim()) return part.filename.trim();
    const contentId = getPartHeader(part, 'content-id')
      .replace(/^<+|>+$/g, '')
      .split('@')[0]
      .replace(/[^A-Za-z0-9._-]+/g, '_');
    const ext = MIME_TO_EXT[resolvedMime] || 'bin';
    if (contentId) {
      return contentId.toLowerCase().endsWith(`.${ext}`) ? contentId : `${contentId}.${ext}`;
    }
    return `inline_attachment_${attachments.length + 1}.${ext}`;
  };

  const walk = async (part?: GmailPayloadPart): Promise<void> => {
    if (!part) return;
    const rawMime = (part.mimeType || '').toLowerCase();
    const resolvedMime = resolveAttachmentContentType(rawMime, part.filename || '');

    if (ALLOWED_ATTACHMENT_MIME.test(resolvedMime) && (part.body?.attachmentId || part.body?.data)) {
      const declaredSize = part.body.size || 0;
      if (part.body.attachmentId) {
        if (declaredSize === 0 || declaredSize <= MAX_ATTACHMENT_BYTES) {
          const attRes = await axios.get(
            `https://gmail.googleapis.com/gmail/v1/users/me/messages/${gmailMessageId}/attachments/${part.body.attachmentId}`,
            { headers },
          );
          const data = decodeBase64Url(attRes.data?.data);
          if (data.length > 0 && data.length <= MAX_ATTACHMENT_BYTES) {
            attachments.push({
              fileName: synthesizeAttachmentName(part, resolvedMime),
              contentType: resolvedMime,
              sizeBytes: data.length,
              data,
            });
          }
        }
      } else if (part.body.data) {
        const data = decodeBase64Url(part.body.data);
        if (data.length > 0 && data.length <= MAX_ATTACHMENT_BYTES) {
          attachments.push({
            fileName: synthesizeAttachmentName(part, resolvedMime),
            contentType: resolvedMime,
            sizeBytes: data.length,
            data,
          });
        }
      }
    } else if (rawMime === 'text/plain' && part.body?.data && !bodyText) {
      bodyText = decodeBase64Url(part.body.data).toString('utf8');
    } else if (rawMime === 'text/html' && part.body?.data && !bodyHtml) {
      bodyHtml = decodeBase64Url(part.body.data).toString('utf8');
    }
    for (const child of part.parts || []) {
      await walk(child);
    }
  };

  await walk(msg.payload);

  if (!bodyText && bodyHtml) {
    bodyText = htmlToPlainText(bodyHtml);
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
    environment.email?.smtpUser || environment.email?.from || 'support@iliqchuan.com',
  );
  const contactEmail = normalizeEmail(environment.email?.contact || 'support@iliqchuan.com');
  const queryAddresses = Array.from(
    new Set([contactEmail, LEGACY_SUPPORT_GROUP_EMAIL].filter(Boolean)),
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

  // Query recent unsynced emails sent directly to support@ or forwarded via the legacy backup group web-helper-team@
  const recipientTerms = queryAddresses.flatMap((addr) => [`to:${addr}`, `list:${addr}`]);
  const q = `-label:${SYNCED_LABEL_NAME} (${recipientTerms.join(' OR ')} OR in:inbox) newer_than:14d`;
  const listRes = await axios.get('https://gmail.googleapis.com/gmail/v1/users/me/messages', {
    headers,
    params: { q, maxResults: 30 },
  });

  const messages = (listRes.data.messages || []) as Array<{ id: string }>;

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

  // Fetch all messages first, then sort chronologically (oldest first) so parent
  // emails are always ingested before replies within the same sync sweep.
  const fetched: ParsedInboundEmail[] = [];
  for (const item of messages) {
    try {
      fetched.push(await fetchAndParseGmailMessage(accessToken, item.id));
    } catch (err) {
      errorCount++;
      logger.error(`[SupportEmailSync] Failed fetching Gmail message ${item.id}:`, err);
    }
  }
  fetched.sort((a, b) => a.receivedAtIso.localeCompare(b.receivedAtIso));

  for (const parsed of fetched) {
    try {
      const res = await ingestInboundEmailMessage(db, storageWriter, parsed);
      if (res.action === 'skipped') {
        skippedCount++;
      } else {
        processedCount++;
      }
      // Tag message with PortalSynced so it is not reprocessed on the next sweep
      await axios.post(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${parsed.gmailMessageId}/modify`,
        { addLabelIds: [labelId] },
        { headers },
      );
    } catch (err) {
      errorCount++;
      logger.error(
        `[SupportEmailSync] Failed processing Gmail message ${parsed.gmailMessageId}:`,
        err,
      );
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
