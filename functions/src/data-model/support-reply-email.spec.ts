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
  it('selects the most recent requester (member or guest) message chronologically and ignores admin/system messages', () => {
    const msgs: SupportMessage[] = [
      makeMessage({
        docId: 'm_later_admin',
        authorRole: SupportMessageAuthorRole.Admin,
        authorName: 'Lucas',
        authorEmail: 'lucas@iliqchuan.com',
        createdAt: '2026-12-16T10:00:00.000Z',
        bodyText: 'Admin reply',
      }),
      makeMessage({
        docId: 'm_second_member',
        authorRole: SupportMessageAuthorRole.Member,
        createdAt: '2026-12-15T12:00:00.000Z',
        bodyText: 'Follow-up question from Jane',
      }),
      makeMessage({
        docId: 'm_first_guest',
        authorRole: SupportMessageAuthorRole.Guest,
        createdAt: '2026-12-14T10:00:00.000Z',
        bodyText: 'Initial message',
      }),
      makeMessage({
        docId: 'm_system',
        authorRole: SupportMessageAuthorRole.System,
        createdAt: '2026-12-17T00:00:00.000Z',
        bodyText: 'System event',
      }),
    ];

    const last = findLastRequesterMessage(msgs);
    expect(last?.docId).toBe('m_second_member');
    expect(last?.bodyText).toBe('Follow-up question from Jane');
  });

  it('returns null when there are no requester messages', () => {
    const adminOnly = [
      makeMessage({
        authorRole: SupportMessageAuthorRole.Admin,
        bodyText: 'Admin only',
      }),
    ];
    expect(findLastRequesterMessage(adminOnly)).toBeNull();
    expect(findLastRequesterMessage([])).toBeNull();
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

  it('assembles standard email reply HTML and plain text with quoted last message, safe escaping, and stripQuotedEmailReply compatibility', () => {
    const built = buildSupportReplyEmail({
      thread: makeThread(),
      adminName: 'Lucas Dixon',
      bodyText: 'Hi Jane,\n\nWe **renewed** your membership.',
      attachments: [{ fileName: 'receipt.pdf', contentType: 'application/pdf', sizeBytes: 1200 }],
      quotedMessage: {
        authorName: 'Jane Doe',
        authorEmail: 'jane@example.com',
        createdAt: '2026-12-14T14:15:00.000Z',
        bodyText: 'Hello <script>alert(1)</script>\nSee https://iliqchuan.com/help.',
        channel: SupportChannel.Email,
        attachments: [{ fileName: 'screenshot.png' }],
      },
    });

    expect(built.to).toBe('jane@example.com');
    expect(built.cc).toEqual(['cc@example.com']);
    expect(built.fromName).toBe('Lucas Dixon — ILC Support');
    expect(built.subject).toBe('Re: Membership renewal question [Ref: #thr_abc]');
    expect(built.quotedAttribution).toBe(
      'On Mon, Dec 14, 2026 at 2:15 PM UTC, Jane Doe <jane@example.com> wrote:',
    );

    // HTML includes admin reply, Gmail-standard quote wrapper, escaped HTML, and safe auto-link
    expect(built.html).toContain('We <strong>renewed</strong> your membership.');
    expect(built.html).toContain('class="gmail_quote"');
    expect(built.html).toContain('class="gmail_attr"');
    expect(built.html).toContain(
      'On Mon, Dec 14, 2026 at 2:15 PM UTC, Jane Doe &lt;jane@example.com&gt; wrote:',
    );
    expect(built.html).toContain('<blockquote class="gmail_quote"');
    expect(built.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(built.html).not.toContain('<script>');
    expect(built.html).toContain('<a href="https://iliqchuan.com/help">https://iliqchuan.com/help</a>.');
    expect(built.html).toContain('<strong>Attachments:</strong> screenshot.png');

    // Plain text uses standard `On ... wrote:` + `> ` quoted lines
    expect(built.text).toContain(
      'On Mon, Dec 14, 2026 at 2:15 PM UTC, Jane Doe <jane@example.com> wrote:\n> Hello <script>alert(1)</script>\n> See https://iliqchuan.com/help.',
    );

    // Round-trip: if recipient replies to this email, stripQuotedEmailReply cleanly strips the quoted tail
    const simulatedReply = `Thanks Lucas, all working now!\n\n${built.text}`;
    expect(stripQuotedEmailReply(simulatedReply)).not.toContain('Hello <script>');
    expect(stripQuotedEmailReply(simulatedReply)).toContain('Thanks Lucas, all working now!');
  });

  it('omits the quoted block when quotedMessage is null', () => {
    const built = buildSupportReplyEmail({
      thread: makeThread(),
      adminName: 'Lucas Dixon',
      bodyText: 'Short answer.',
      quotedMessage: null,
    });

    expect(built.quotedAttribution).toBeUndefined();
    expect(built.html).not.toContain('gmail_quote');
    expect(built.html).not.toContain('<blockquote');
    expect(built.text).not.toContain('wrote:');
  });
});
