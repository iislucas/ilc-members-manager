import { describe, expect, it } from 'vitest';
import {
  SupportChannel,
  SupportMessage,
  SupportMessageAuthorRole,
  SupportThread,
  SupportThreadStatus,
  SupportCategory,
  SUPPORT_MESSAGE_SCHEMA_VERSION,
  stripQuotedEmailReply,
} from './support';
import {
  buildSupportReplyEmail,
  findLastRequesterMessage,
  formatSupportQuoteAttribution,
  formatSupportReplyEmailDate,
  resolveSupportEmailQuoteMode,
  selectQuotedMessagesForEmail,
  toSupportQuotedMessageInput,
} from './support-reply-email';

function makeMessage(overrides: Partial<SupportMessage> = {}): SupportMessage {
  return {
    docId: 'msg_1',
    threadId: 'thr_abc',
    schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
    authorRole: SupportMessageAuthorRole.Member,
    authorEmail: 'jane@example.com',
    authorName: 'Jane Doe',
    channel: SupportChannel.Email,
    bodyText: 'Hello, I need help with my membership.',
    attachments: [],
    createdAt: '2026-12-14T14:15:00.000Z',
    editHistory: [],
    ...overrides,
  };
}

function makeThread(overrides: Partial<SupportThread> = {}): SupportThread {
  return {
    docId: 'thr_abc',
    requesterSpecifiedSubject: 'Membership renewal question',
    status: SupportThreadStatus.Open,
    channel: SupportChannel.Email,
    category: SupportCategory.Membership,
    requesterEmail: 'jane@example.com',
    requesterName: 'Jane Doe',
    participantEmails: ['jane@example.com', 'cc@example.com'],
    lastMessagePreview: 'Hello, I need help with my membership.',
    lastMessageAt: '2026-12-14T14:15:00.000Z',
    lastMessageRole: SupportMessageAuthorRole.Member,
    messageCount: 1,
    internalNoteCount: 0,
    hasAttachments: false,
    unreadByAdmin: true,
    unreadByMember: false,
    createdAt: '2026-12-14T14:15:00.000Z',
    ...overrides,
  };
}

describe('support-reply-email', () => {
  it('resolves emailQuoteMode defaulting to last and honoring explicit modes and legacy boolean', () => {
    expect(resolveSupportEmailQuoteMode({})).toBe('last');
    expect(resolveSupportEmailQuoteMode({ includeLastMessageInEmail: true })).toBe('last');
    expect(resolveSupportEmailQuoteMode({ includeLastMessageInEmail: false })).toBe('none');
    expect(resolveSupportEmailQuoteMode({ emailQuoteMode: 'all' })).toBe('all');
    expect(resolveSupportEmailQuoteMode({ emailQuoteMode: 'none' })).toBe('none');
    expect(resolveSupportEmailQuoteMode({ emailQuoteMode: 'last', includeLastMessageInEmail: false })).toBe('last');
  });

  it('selects only the latest requester message for last mode and all public messages newest-first for all mode', () => {
    const msgs: SupportMessage[] = [
      makeMessage({
        docId: 'm_first_guest',
        authorRole: SupportMessageAuthorRole.Guest,
        createdAt: '2026-12-14T10:00:00.000Z',
        bodyText: 'Initial message',
      }),
      makeMessage({
        docId: 'm_admin_reply',
        authorRole: SupportMessageAuthorRole.Admin,
        authorName: 'Lucas',
        authorEmail: 'lucas@iliqchuan.com',
        createdAt: '2026-12-15T09:00:00.000Z',
        bodyText: 'Could you share your order number?',
      }),
      makeMessage({
        docId: 'm_second_member',
        authorRole: SupportMessageAuthorRole.Member,
        createdAt: '2026-12-15T12:00:00.000Z',
        bodyText: 'Follow-up question from Jane',
      }),
      makeMessage({
        docId: 'm_system',
        authorRole: SupportMessageAuthorRole.System,
        createdAt: '2026-12-17T00:00:00.000Z',
        bodyText: 'System event',
      }),
    ];

    expect(findLastRequesterMessage(msgs)?.docId).toBe('m_second_member');
    expect(selectQuotedMessagesForEmail(msgs, 'last').map((m) => m.docId)).toEqual(['m_second_member']);
    expect(selectQuotedMessagesForEmail(msgs, 'all').map((m) => m.docId)).toEqual([
      'm_second_member',
      'm_admin_reply',
      'm_first_guest',
    ]);
    expect(selectQuotedMessagesForEmail(msgs, 'none')).toEqual([]);
  });

  it('formats standard UTC email reply attribution header', () => {
    expect(formatSupportReplyEmailDate('2026-12-14T14:15:00.000Z')).toBe(
      'Mon, Dec 14, 2026 at 2:15 PM UTC',
    );
    expect(
      formatSupportQuoteAttribution({
        authorName: 'Jane Doe',
        authorEmail: 'jane@example.com',
        createdAt: '2026-12-14T14:15:00.000Z',
      }),
    ).toBe('On Mon, Dec 14, 2026 at 2:15 PM UTC, Jane Doe <jane@example.com> wrote:');
  });

  it('strips any nested quoted email reply history when quoting a single email message so full history does not leak', () => {
    const built = buildSupportReplyEmail({
      thread: makeThread(),
      adminName: 'Lucas Dixon',
      bodyText: 'Hi Jane,\n\nWe **renewed** your membership.',
      attachments: [{ fileName: 'receipt.pdf', contentType: 'application/pdf', sizeBytes: 1200 }],
      quotedMessage: {
        authorName: 'Jane Doe',
        authorEmail: 'jane@example.com',
        createdAt: '2026-12-14T14:15:00.000Z',
        bodyText:
          'Hello <script>alert(1)</script>\nSee https://iliqchuan.com/help.\n\nOn Sun, Dec 13, 2026 at 1:00 PM UTC, Lucas <lucas@iliqchuan.com> wrote:\n> Very old earlier thread reply that should NOT be re-quoted',
        channel: SupportChannel.Email,
        attachments: [{ fileName: 'screenshot.png' }],
      },
    });

    expect(built.quotedCount).toBe(1);
    expect(built.html).toContain('We <strong>renewed</strong> your membership.');
    expect(built.html).toContain('class="gmail_quote"');
    expect(built.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(built.html).not.toContain('<script>');
    expect(built.html).not.toContain('Very old earlier thread reply');
    expect(built.text).not.toContain('Very old earlier thread reply');
    expect(built.html).toContain('<a href="https://iliqchuan.com/help">https://iliqchuan.com/help</a>.');
    expect(built.html).toContain('<strong>Attachments:</strong> screenshot.png');

    // Round-trip: if recipient replies to this email, stripQuotedEmailReply cleanly strips the quoted tail
    const simulatedReply = `Thanks Lucas, all working now!\n\n${built.text}`;
    expect(stripQuotedEmailReply(simulatedReply)).not.toContain('Hello <script>');
    expect(stripQuotedEmailReply(simulatedReply)).toContain('Thanks Lucas, all working now!');
  });

  it('renders multiple quoted messages newest-first when quoting all past messages', () => {
    const msgs = [
      makeMessage({
        docId: 'm1',
        createdAt: '2026-12-14T10:00:00.000Z',
        bodyText: 'Initial question',
      }),
      makeMessage({
        docId: 'm2',
        authorRole: SupportMessageAuthorRole.Admin,
        authorName: 'Lucas Dixon',
        authorEmail: 'lucas@iliqchuan.com',
        channel: SupportChannel.InApp,
        createdAt: '2026-12-14T11:00:00.000Z',
        bodyText: 'Admin middle reply',
      }),
      makeMessage({
        docId: 'm3',
        createdAt: '2026-12-14T12:00:00.000Z',
        bodyText: 'Latest member reply',
      }),
    ];
    const selected = selectQuotedMessagesForEmail(msgs, 'all').map(toSupportQuotedMessageInput);
    const built = buildSupportReplyEmail({
      thread: makeThread(),
      adminName: 'Lucas Dixon',
      bodyText: 'Here is the full summary.',
      quotedMessages: selected,
    });

    expect(built.quotedCount).toBe(3);
    expect(built.html.indexOf('Latest member reply')).toBeLessThan(built.html.indexOf('Admin middle reply'));
    expect(built.html.indexOf('Admin middle reply')).toBeLessThan(built.html.indexOf('Initial question'));
    expect(built.text).toContain('> Latest member reply');
    expect(built.text).toContain('> Admin middle reply');
    expect(built.text).toContain('> Initial question');
  });

  it('omits the quoted block when quotedMessages is empty', () => {
    const built = buildSupportReplyEmail({
      thread: makeThread(),
      adminName: 'Lucas Dixon',
      bodyText: 'Short answer.',
      quotedMessages: [],
    });

    expect(built.quotedCount).toBe(0);
    expect(built.quotedAttribution).toBeUndefined();
    expect(built.html).not.toContain('gmail_quote');
    expect(built.text).not.toContain('wrote:');
  });
});
