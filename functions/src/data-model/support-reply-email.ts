/* support-reply-email.ts
 *
 * Single source of truth for assembling outbound admin support reply emails
 * (headers, subject, HTML body, plain-text body, and optional standard email
 * reply quoting of the requester's latest message or full public conversation).
 *
 * Shared between Cloud Functions (`queueSupportReplyEmail`) and the Angular
 * admin support UI (`SupportEmailPreviewModalComponent`) so the in-app quick
 * preview matches the exact email delivered to the requester.
 */

import {
  escapeHtml,
  sanitizeEmailHref,
  supportMarkdownToHtml,
  unescapeMarkdownForPlainText,
} from '../email-markdown';
import {
  SupportAttachment,
  SupportChannel,
  SupportEmailQuoteMode,
  SupportMessage,
  SupportMessageAuthorRole,
  SupportThread,
  formatSupportThreadRef,
  getMemberDisplaySubject,
  getThreadParticipantEmails,
  stripQuotedEmailReply,
} from './support';

export interface SupportQuotedMessageInput {
  authorName: string;
  authorEmail: string;
  createdAt: string;
  bodyText: string;
  channel: SupportChannel;
  attachments?: Pick<SupportAttachment, 'fileName'>[];
}

export interface BuildSupportReplyEmailParams {
  thread: Pick<
    SupportThread,
    'docId' | 'requesterEmail' | 'participantEmails' | 'requesterSpecifiedSubject' | 'adminThreadSubject'
  >;
  adminName: string;
  bodyText: string;
  attachments?: Pick<SupportAttachment, 'fileName' | 'contentType' | 'sizeBytes'>[];
  fromAddress?: string;
  contactEmail?: string;
  appBaseUrl?: string;
  /** Single quoted message shorthand (used when `quotedMessages` is not provided). */
  quotedMessage?: SupportQuotedMessageInput | null;
  /** Ordered list of prior messages to quote (newest-first for multi-message threads). */
  quotedMessages?: readonly SupportQuotedMessageInput[] | null;
}

export interface BuiltSupportReplyEmail {
  to: string;
  cc: string[];
  from: string;
  fromName: string;
  replyTo: string;
  subject: string;
  text: string;
  html: string;
  threadUrl: string;
  refTag: string;
  quotedAttribution?: string;
  quotedCount: number;
}

/**
 * Resolves the effective email quote mode from a reply request, defaulting to
 * `'last'` (only the requester's single latest message, never full history).
 */
export function resolveSupportEmailQuoteMode(req: {
  emailQuoteMode?: SupportEmailQuoteMode;
  includeLastMessageInEmail?: boolean;
}): SupportEmailQuoteMode {
  if (req.emailQuoteMode === 'last' || req.emailQuoteMode === 'all' || req.emailQuoteMode === 'none') {
    return req.emailQuoteMode;
  }
  if (req.includeLastMessageInEmail === false) {
    return 'none';
  }
  return 'last';
}

/**
 * Returns the most recent message in a thread authored by the requester
 * (Member or Guest) that has non-empty text or attachments, sorted chronologically
 * by `createdAt`.
 */
export function findLastRequesterMessage(
  messages: readonly SupportMessage[],
): SupportMessage | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const requesterMessages = messages.filter(
    (m) =>
      (m.authorRole === SupportMessageAuthorRole.Member ||
        m.authorRole === SupportMessageAuthorRole.Guest) &&
      (Boolean((m.bodyText || '').trim()) || (m.attachments?.length ?? 0) > 0),
  );
  if (requesterMessages.length === 0) return null;
  const sorted = [...requesterMessages].sort((a, b) =>
    (a.createdAt || '').localeCompare(b.createdAt || ''),
  );
  return sorted[sorted.length - 1];
}

/**
 * Returns all prior public conversation messages (Member, Guest, Admin — excluding
 * System events) with non-empty text or attachments, sorted newest-first to match
 * standard email thread reply order.
 */
export function getQuotableConversationMessages(
  messages: readonly SupportMessage[],
): SupportMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  return messages
    .filter(
      (m) =>
        (m.authorRole === SupportMessageAuthorRole.Member ||
          m.authorRole === SupportMessageAuthorRole.Guest ||
          m.authorRole === SupportMessageAuthorRole.Admin) &&
        (Boolean((m.bodyText || '').trim()) || (m.attachments?.length ?? 0) > 0),
    )
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

/**
 * Selects which prior messages to quote for the requested `SupportEmailQuoteMode`.
 */
export function selectQuotedMessagesForEmail(
  messages: readonly SupportMessage[],
  mode: SupportEmailQuoteMode,
): SupportMessage[] {
  if (mode === 'none') return [];
  if (mode === 'all') return getQuotableConversationMessages(messages);
  const last = findLastRequesterMessage(messages);
  return last ? [last] : [];
}

/**
 * Converts a `SupportMessage` into a `SupportQuotedMessageInput`.
 */
export function toSupportQuotedMessageInput(msg: SupportMessage): SupportQuotedMessageInput {
  return {
    authorName: msg.authorName,
    authorEmail: msg.authorEmail,
    createdAt: msg.createdAt,
    bodyText: msg.bodyText,
    channel: msg.channel,
    attachments: msg.attachments,
  };
}

/**
 * Formats an ISO timestamp deterministically in UTC for standard email reply
 * attribution headers (e.g. `Mon, Dec 14, 2026 at 2:15 PM UTC`).
 */
export function formatSupportReplyEmailDate(isoDate?: string): string {
  if (!isoDate) return '';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return '';

  const parts = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'UTC',
  }).formatToParts(date);

  const byType: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      byType[part.type] = part.value;
    }
  }
  const { weekday, month, day, year, hour, minute, dayPeriod } = byType;
  if (!weekday || !month || !day || !year || !hour || !minute || !dayPeriod) {
    return date.toUTCString();
  }
  return `${weekday}, ${month} ${day}, ${year} at ${hour}:${minute} ${dayPeriod} UTC`;
}

/**
 * Builds the standard email reply attribution line (compatible with Gmail,
 * Apple Mail, Outlook, and `stripQuotedEmailReply`), e.g.:
 * `On Mon, Dec 14, 2026 at 2:15 PM UTC, Jane Doe <jane@example.com> wrote:`
 */
export function formatSupportQuoteAttribution(
  msg: Pick<SupportQuotedMessageInput, 'authorName' | 'authorEmail' | 'createdAt'>,
): string {
  const name = (msg.authorName || '').trim();
  const email = (msg.authorEmail || '').trim();
  let authorLabel: string;
  if (name && email && name.toLowerCase() !== email.toLowerCase()) {
    authorLabel = `${name} <${email}>`;
  } else {
    authorLabel = name || email || 'Requester';
  }
  const formattedDate = formatSupportReplyEmailDate(msg.createdAt);
  return formattedDate ? `On ${formattedDate}, ${authorLabel} wrote:` : `${authorLabel} wrote:`;
}

function getCleanQuotedBodyText(msg: SupportQuotedMessageInput): string {
  const raw = (msg.bodyText || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return '';
  // Defensively strip any nested quoted reply tails from email-channel messages
  // so quoting a single message never drags in an entire older reply chain.
  if (msg.channel === SupportChannel.Email) {
    return stripQuotedEmailReply(raw);
  }
  return raw;
}

function renderPlainTextLineWithSafeLinks(line: string): string {
  if (!line) return '';
  const urlRe = /https?:\/\/[^\s<>()]+/gi;
  let out = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = urlRe.exec(line)) !== null) {
    let url = match[0];
    const start = match.index;
    while (url.length > 0 && /[.,;:!?'"\]]$/.test(url)) {
      url = url.slice(0, -1);
    }
    if (start > lastIndex) {
      out += escapeHtml(line.slice(lastIndex, start));
    }
    const safeHref = url.length > 'https://'.length ? sanitizeEmailHref(url) : null;
    if (safeHref) {
      out += `<a href="${safeHref}">${escapeHtml(url)}</a>`;
      lastIndex = start + url.length;
    } else {
      out += escapeHtml(match[0]);
      lastIndex = start + match[0].length;
    }
  }

  if (lastIndex < line.length) {
    out += escapeHtml(line.slice(lastIndex));
  }
  return out;
}

function renderQuotedPlainEmailBodyHtml(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';
  const paragraphs = normalized.split(/\n{2,}/);
  return paragraphs
    .map((para) => {
      const renderedLines = para.split('\n').map(renderPlainTextLineWithSafeLinks).join('<br>');
      return `<p style="margin:0 0 10px 0;">${renderedLines}</p>`;
    })
    .join('');
}

/**
 * Renders a single quoted message in standard Gmail/email-client HTML reply
 * markup (`div.gmail_quote` + `div.gmail_attr` + `blockquote.gmail_quote`).
 */
export function renderQuotedMessageHtml(msg: SupportQuotedMessageInput): string {
  const attribution = formatSupportQuoteAttribution(msg);
  const trimmedBody = getCleanQuotedBodyText(msg);
  let innerHtml = '';
  if (trimmedBody) {
    innerHtml =
      msg.channel === SupportChannel.InApp
        ? supportMarkdownToHtml(trimmedBody)
        : renderQuotedPlainEmailBodyHtml(trimmedBody);
  }
  const attNames = (msg.attachments || [])
    .map((a) => (a.fileName || '').trim())
    .filter(Boolean);
  if (attNames.length > 0) {
    innerHtml += `<p style="margin:8px 0 0 0;font-size:12px;color:#666;"><strong>Attachments:</strong> ${escapeHtml(attNames.join(', '))}</p>`;
  }
  if (!innerHtml) return '';

  return (
    `<div class="gmail_quote" style="margin-top:16px;color:#555;">` +
    `<div class="gmail_attr" style="margin-bottom:6px;font-size:13px;color:#666;">${escapeHtml(attribution)}</div>` +
    `<blockquote class="gmail_quote" style="margin:0 0 0 0.8ex;border-left:2px solid #ccc;padding-left:1ex;color:#555;">` +
    `${innerHtml}` +
    `</blockquote>` +
    `</div>`
  );
}

/**
 * Renders a single quoted message in standard RFC-style plain-text email
 * reply format (`On ... wrote:` followed by `> ` prefixed lines).
 */
export function renderQuotedMessagePlainText(msg: SupportQuotedMessageInput): string {
  const attribution = formatSupportQuoteAttribution(msg);
  const rawBody = getCleanQuotedBodyText(msg);
  const cleanBody =
    msg.channel === SupportChannel.InApp ? unescapeMarkdownForPlainText(rawBody) : rawBody;
  const attNames = (msg.attachments || [])
    .map((a) => (a.fileName || '').trim())
    .filter(Boolean);

  const sourceLines: string[] = [];
  if (cleanBody) {
    sourceLines.push(...cleanBody.split('\n'));
  }
  if (attNames.length > 0) {
    if (sourceLines.length > 0) sourceLines.push('');
    sourceLines.push(`Attachments: ${attNames.join(', ')}`);
  }
  if (sourceLines.length === 0) return '';

  const quotedLines = sourceLines.map((line) => (line.length > 0 ? `> ${line}` : '>'));
  return `${attribution}\n${quotedLines.join('\n')}`;
}

/**
 * Assembles the exact subject, recipients, HTML body, and plain-text body for
 * an outbound admin support reply email.
 */
export function buildSupportReplyEmail(
  params: BuildSupportReplyEmailParams,
): BuiltSupportReplyEmail {
  const fromAddress = (params.fromAddress || 'noreply@app.iliqchuan.com').trim();
  const contactEmail = (params.contactEmail || 'web-helper-team@iliqchuan.com').trim();
  const recipients = getThreadParticipantEmails(params.thread, [fromAddress, contactEmail]);
  const primaryRecipient = recipients[0] || '';
  const ccRecipients = recipients.slice(1);

  const appBase = (params.appBaseUrl || 'https://app.iliqchuan.com').replace(/\/+$/, '');
  const refTag = formatSupportThreadRef(params.thread.docId);
  const rawSubject = getMemberDisplaySubject(params.thread) || 'Your Support Request';
  const subjectPrefix = rawSubject.toLowerCase().startsWith('re:') ? rawSubject : `Re: ${rawSubject}`;
  const subject = subjectPrefix.includes(refTag) ? subjectPrefix : `${subjectPrefix} ${refTag}`;

  const attachments = Array.isArray(params.attachments) ? params.attachments : [];
  const threadUrl = `${appBase}/support/${params.thread.docId}`;
  const trimmedBody = (params.bodyText || '').trim();
  const bodyLines = trimmedBody ? [trimmedBody] : [];
  if (attachments.length > 0) {
    if (bodyLines.length > 0) bodyLines.push('');
    bodyLines.push(`**Attachments:** ${attachments.map((a) => a.fileName).join(', ')}`);
  }
  if (bodyLines.length > 0) {
    bodyLines.push('');
  }
  bodyLines.push(
    '---',
    `You can reply directly to this email or continue the conversation in the [Members Portal](${threadUrl}).`,
    '',
    `Reference: ${refTag}`,
  );
  const markdownBody = bodyLines.join('\n');
  let plainTextBody = unescapeMarkdownForPlainText(markdownBody);
  let htmlBody = supportMarkdownToHtml(markdownBody);

  const quoteList: SupportQuotedMessageInput[] = Array.isArray(params.quotedMessages)
    ? [...params.quotedMessages]
    : params.quotedMessage
      ? [params.quotedMessage]
      : [];

  let quotedAttribution: string | undefined;
  let quotedCount = 0;
  const renderedHtmlBlocks: string[] = [];
  const renderedTextBlocks: string[] = [];

  for (const item of quoteList) {
    const qHtml = renderQuotedMessageHtml(item);
    const qText = renderQuotedMessagePlainText(item);
    if (qHtml) {
      renderedHtmlBlocks.push(qHtml);
      if (!quotedAttribution) {
        quotedAttribution = formatSupportQuoteAttribution(item);
      }
      quotedCount++;
    }
    if (qText) {
      renderedTextBlocks.push(qText);
    }
  }

  if (renderedHtmlBlocks.length === 1) {
    htmlBody += renderedHtmlBlocks[0];
  } else if (renderedHtmlBlocks.length > 1) {
    htmlBody += `<div class="gmail_quote">${renderedHtmlBlocks.join('')}</div>`;
  }

  if (renderedTextBlocks.length > 0) {
    plainTextBody += `\n\n${renderedTextBlocks.join('\n\n')}`;
  }

  return {
    to: primaryRecipient,
    cc: ccRecipients,
    from: fromAddress,
    fromName: `${(params.adminName || 'Admin').trim()} — ILC Support`,
    replyTo: contactEmail,
    subject,
    text: plainTextBody,
    html: htmlBody,
    threadUrl,
    refTag,
    ...(quotedAttribution ? { quotedAttribution } : {}),
    quotedCount,
  };
}
