import { describe, it, expect, beforeEach } from 'vitest';
import * as admin from 'firebase-admin';
import {
  decodeHtmlEntities,
  htmlToPlainText,
  ingestInboundEmailMessage,
  parseAddressHeader,
  ParsedInboundEmail,
  resolveAttachmentContentType,
  resolveInboundSender,
  runInboundEmailSync,
  sanitizeInboundHtml,
} from './inbound-email-sync';
import {
  buildSupportReplyMessageId,
  extractSupportThreadIdFromMessageIds,
  extractSupportThreadRef,
  isAutoReplyOrBounce,
  stripQuotedEmailReply,
  SupportCategory,
  SupportChannel,
  SupportMessageAuthorRole,
  SupportThreadStatus,
} from '../data-model/support';
import { NotificationKind } from '../data-model/notifications';

type DocData = Record<string, unknown>;

function applyPatch(target: DocData, patch: DocData): DocData {
  const next: DocData = { ...target };
  for (const [k, v] of Object.entries(patch)) {
    const s = v as { constructor?: { name?: string }; operand?: number; _operand?: number } | null;
    const ctor = s?.constructor?.name || '';
    if (v === admin.firestore.FieldValue.delete() || ctor === 'DeleteTransform') {
      delete next[k];
    } else if (ctor === 'NumericIncrementTransform') {
      const inc = s?.operand ?? s?._operand ?? 1;
      next[k] = (typeof next[k] === 'number' ? (next[k] as number) : 0) + inc;
    } else if (ctor === 'ServerTimestampTransform') {
      next[k] = 'SERVER_TIMESTAMP';
    } else {
      next[k] = v;
    }
  }
  return next;
}

class SimpleMemDb {
  readonly docs = new Map<string, DocData>();
  private seq = 0;

  seed(path: string, data: DocData): void {
    this.docs.set(path, { ...data });
  }

  getDoc(path: string): DocData | undefined {
    const d = this.docs.get(path);
    return d ? { ...d } : undefined;
  }

  list(collPath: string): Array<{ id: string; data: DocData }> {
    const prefix = `${collPath}/`;
    const out: Array<{ id: string; data: DocData }> = [];
    for (const [p, d] of this.docs.entries()) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      if (!rest.includes('/')) out.push({ id: rest, data: { ...d } });
    }
    return out;
  }

  private docRef(path: string) {
    const id = path.split('/').pop()!;
    const self = this;
    return {
      id,
      path,
      async get() {
        const d = self.docs.get(path);
        return { id, exists: d !== undefined, data: () => (d ? { ...d } : undefined) };
      },
      async set(data: DocData, opts?: { merge?: boolean }) {
        const base = opts?.merge ? self.docs.get(path) || {} : {};
        self.docs.set(path, applyPatch(base, data));
      },
      async update(patch: DocData) {
        const cur = self.docs.get(path);
        if (!cur) throw new Error(`NOT_FOUND: ${path}`);
        self.docs.set(path, applyPatch(cur, patch));
      },
      collection(sub: string) {
        return self.collRef(`${path}/${sub}`);
      },
    };
  }

  private queryRef(collPath: string, filters: Array<{ field: string; op: string; value: unknown }>, lim?: number) {
    const self = this;
    return {
      where(field: string, op: string, value: unknown) {
        return self.queryRef(collPath, [...filters, { field, op, value }], lim);
      },
      limit(n: number) {
        return self.queryRef(collPath, filters, n);
      },
      async get() {
        let items = self.list(collPath);
        for (const f of filters) {
          items = items.filter((item) => {
            const v = item.data[f.field];
            if (f.op === '==') return v === f.value;
            if (f.op === 'array-contains') return Array.isArray(v) && v.includes(f.value);
            if (f.op === 'array-contains-any') {
              return Array.isArray(v) && Array.isArray(f.value) && f.value.some((cand) => v.includes(cand));
            }
            return true;
          });
        }
        if (lim !== undefined) items = items.slice(0, lim);
        const docs = items.map((i) => ({ id: i.id, exists: true, data: () => ({ ...i.data }) }));
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
  }

  private collRef(collPath: string) {
    const self = this;
    return {
      doc(id?: string) {
        return self.docRef(`${collPath}/${id || `id_${++self.seq}`}`);
      },
      where(field: string, op: string, value: unknown) {
        return self.queryRef(collPath, [{ field, op, value }]);
      },
      async get() {
        return self.queryRef(collPath, []).get();
      },
    };
  }

  asFirestore(): admin.firestore.Firestore {
    const self = this;
    return {
      collection: (name: string) => self.collRef(name),
      doc: (path: string) => self.docRef(path),
      batch: () => {
        const ops: Array<() => Promise<void>> = [];
        return {
          set: (ref: { set: (d: DocData, o?: { merge?: boolean }) => Promise<void> }, d: DocData, o?: { merge?: boolean }) =>
            ops.push(() => ref.set(d, o)),
          update: (ref: { update: (d: DocData) => Promise<void> }, d: DocData) =>
            ops.push(() => ref.update(d)),
          commit: async () => {
            for (const op of ops) await op();
          },
        };
      },
    } as unknown as admin.firestore.Firestore;
  }
}

describe('inbound-email-sync helpers', () => {
  it('resolves Google Groups DMARC-rewritten sender via Reply-To', () => {
    const sender = resolveInboundSender(
      {
        fromRaw: `"'Christopher Wood' via web-helper-team" <web-helper-team@iliqchuan.com>`,
        replyToRaw: 'christoferw@yahoo.com',
        headers: {},
      },
      'web-helper-team@iliqchuan.com',
    );
    expect(sender.email).toBe('christoferw@yahoo.com');
    expect(sender.name).toBe('Christopher Wood');
  });

  it('parses standard From headers and strips quoted reply tails + Google Group footers', () => {
    expect(parseAddressHeader('"Nik Orlov" <me@nik-orlov.com>')).toEqual({
      name: 'Nik Orlov',
      email: 'me@nik-orlov.com',
    });

    const raw = [
      'Hi Lucas, thanks for the help!',
      '',
      'On Sun, Nov 29, 2026 at 10:00 AM Lucas Dixon <notifications@iliqchuan.com> wrote:',
      '> Previous message',
    ].join('\n');
    expect(stripQuotedEmailReply(raw)).toBe('Hi Lucas, thanks for the help!');
  });

  it('detects bounces/auto-replies and extracts [Ref: #threadId] tokens', () => {
    expect(isAutoReplyOrBounce({}, 'mailer-daemon@googlemail.com')).toBe(true);
    expect(isAutoReplyOrBounce({ 'Auto-Submitted': 'auto-replied' }, 'user@example.com')).toBe(true);
    expect(isAutoReplyOrBounce({ 'Auto-Submitted': 'no' }, 'user@example.com')).toBe(false);
    expect(extractSupportThreadRef('Re: Help [Ref: #sup_abc12345]')).toBe('sup_abc12345');
    expect(sanitizeInboundHtml('<p>Hi</p><script>alert(1)</script>')).toBe('<p>Hi</p>');
  });
});

describe('ingestInboundEmailMessage', () => {
  let mem: SimpleMemDb;
  let db: admin.firestore.Firestore;
  const uploaded: Array<{ path: string; contentType: string; size: number }> = [];

  const mockWriter = async (path: string, data: Buffer, contentType: string) => {
    uploaded.push({ path, contentType, size: data.length });
  };

  beforeEach(() => {
    mem = new SimpleMemDb();
    db = mem.asFirestore();
    uploaded.length = 0;

    mem.seed('acl/lucas.dixon@iliqchuan.com', { isAdmin: true, memberDocIds: ['admin_lucas'] });
    mem.seed('members/admin_lucas', { name: 'Lucas Dixon', memberId: 'FR1', emails: ['lucas.dixon@iliqchuan.com'] });

    // Member stored with @gmail.com to test @googlemail.com variant matching
    mem.seed('acl/alex@gmail.com', { isAdmin: false, memberDocIds: ['mem_alex'] });
    mem.seed('members/mem_alex', { name: 'Alexander S', memberId: 'DE146', emails: ['alex@gmail.com'] });
  });

  function baseEmail(overrides: Partial<ParsedInboundEmail> = {}): ParsedInboundEmail {
    return {
      gmailMessageId: 'gm_1',
      gmailThreadId: 'gt_1',
      messageIdHeader: '<msg-1@example.com>',
      inReplyToHeader: '',
      referencesHeader: '',
      headers: { from: 'Alexander <alex@googlemail.com>' },
      fromRaw: 'Alexander <alex@googlemail.com>',
      replyToRaw: '',
      toRaw: 'web-helper-team@iliqchuan.com',
      ccRaw: '',
      subject: 'Missing Vimeo Video',
      bodyText: 'I cannot see my Vimeo video in My Videos.',
      receivedAtIso: '2026-11-29T12:00:00.000Z',
      attachments: [],
      ...overrides,
    };
  }

  it('creates a new support thread, resolves @googlemail.com -> @gmail.com member, uploads PNG attachment, and dedupes duplicates', async () => {
    const email = baseEmail({
      attachments: [
        {
          fileName: 'vimeo_screenshot.png',
          contentType: 'image/png',
          sizeBytes: 12,
          data: Buffer.from('fake-png-bin'),
        },
      ],
    });

    const first = await ingestInboundEmailMessage(db, mockWriter, email);
    expect(first.action).toBe('created');
    expect(uploaded.length).toBe(1);
    expect(uploaded[0].path).toContain(`support/${first.threadId}/attachments/`);

    const thread = mem.getDoc(`support_threads/${first.threadId}`);
    expect(thread?.channel).toBe(SupportChannel.Email);
    expect(thread?.category).toBe(SupportCategory.Videos);
    expect(thread?.memberDocId).toBe('mem_alex');
    expect(thread?.memberId).toBe('DE146');
    expect(thread?.hasAttachments).toBe(true);

    // Re-ingesting the same Message-ID is skipped cleanly
    const dup = await ingestInboundEmailMessage(db, mockWriter, email);
    expect(dup.action).toBe('skipped');
    expect(dup.reason).toBe('duplicate_message_id');
  });

  it('skips portal outbound echoes and mailer-daemon bounces', async () => {
    const echo = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        headers: { 'x-ilc-support-message-id': 'msg_abc' },
      }),
    );
    expect(echo.action).toBe('skipped');
    expect(echo.reason).toBe('portal_outbound_echo');

    const bounce = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        fromRaw: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
      }),
    );
    expect(bounce.action).toBe('skipped');
    expect(bounce.reason).toBe('auto_reply_or_bounce');
  });

  it('matches email replies via [Ref: #threadId] and auto-reopens a completed thread to the assigned admin', async () => {
    mem.seed('support_threads/sup_existing1', {
      subject: 'Vimeo Help',
      status: SupportThreadStatus.Completed,
      channel: SupportChannel.InApp,
      category: SupportCategory.Videos,
      requesterEmail: 'alex@googlemail.com',
      requesterName: 'Alexander S',
      memberDocId: 'mem_alex',
      assigneeEmail: 'lucas.dixon@iliqchuan.com',
      assigneeMemberDocId: 'admin_lucas',
      assigneeName: 'Lucas Dixon',
      messageCount: 2,
      internalNoteCount: 1,
      hasAttachments: false,
      unreadByAdmin: false,
      unreadByMember: false,
      completedAt: '2026-11-28T10:00:00.000Z',
    });

    const res = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailThreadId: 'different_thread',
        messageIdHeader: '<reply-2@googlemail.com>',
        subject: 'Re: Vimeo Help [Ref: #sup_existing1]',
        bodyText: 'One more video is missing please!',
      }),
    );

    expect(res.action).toBe('appended');
    expect(res.threadId).toBe('sup_existing1');

    const updated = mem.getDoc('support_threads/sup_existing1');
    expect(updated?.status).toBe(SupportThreadStatus.Assigned);
    expect(updated?.unreadByAdmin).toBe(true);
    expect(updated?.completedAt).toBeUndefined();

    const lucasNotifs = mem.list('members/admin_lucas/notifications');
    expect(lucasNotifs.length).toBe(1);
    expect(lucasNotifs[0].id).toBe('sup_existing1_support');
    expect(lucasNotifs[0].data.kind).toBe(NotificationKind.SupportThreadMemberReplied);
    expect(String(lucasNotifs[0].data.markdown)).toContain('Alexander S');
    expect(String(lucasNotifs[0].data.markdown)).toContain('One more video is missing please!');
  });

  it('gracefully skips runInboundEmailSync when GMAIL_SUPPORT_CREDENTIALS is unset', async () => {
    const res = await runInboundEmailSync(db, '');
    expect(res.success).toBe(true);
    expect(res.configured).toBe(false);
    expect(res.processedCount).toBe(0);
  });

  it('strips 2-line wrapped Gmail quote headers and decodes HTML-only emails safely', () => {
    const wrapped = [
      'Thank you, it works now!',
      '',
      'On Mon, Dec 7, 2026 at 12:43 AM I Liq Chuan Association <',
      'support@iliqchuan.com> wrote:',
      '> Previous admin reply',
    ].join('\n');
    expect(stripQuotedEmailReply(wrapped)).toBe('Thank you, it works now!');

    const plain = htmlToPlainText(
      '<head><title>Hidden</title></head><style>body{color:red}</style><script>alert(1)</script><p>Hi&nbsp;&lt;alex@gmail.com&gt; &amp; team&#39;s &#x2713;</p><p>Second line</p>',
    );
    expect(plain).toBe("Hi <alex@gmail.com> & team's ✓\nSecond line");
    expect(decodeHtmlEntities('A &amp; B &lt;C&gt;')).toBe('A & B <C>');
    expect(resolveAttachmentContentType('image/jpg', 'photo.JPG')).toBe('image/jpeg');
    expect(resolveAttachmentContentType('application/octet-stream', 'receipt.pdf')).toBe(
      'application/pdf',
    );
    expect(resolveAttachmentContentType('application/octet-stream', 'malware.exe')).toBe(
      'application/octet-stream',
    );
  });

  it('matches email reply via deterministic portal Message-ID even when subject is changed and [Ref] is stripped', async () => {
    mem.seed('support_threads/thr_inapp_99', {
      requesterSpecifiedSubject: 'Offering Hands video',
      status: SupportThreadStatus.WaitingOnMember,
      channel: SupportChannel.InApp,
      category: SupportCategory.Videos,
      requesterEmail: 'alex@googlemail.com',
      requesterName: 'Alexander S',
      memberDocId: 'mem_alex',
      messageCount: 2,
      internalNoteCount: 0,
      hasAttachments: false,
      unreadByAdmin: false,
      unreadByMember: true,
    });

    const portalMsgId = buildSupportReplyMessageId('thr_inapp_99', 'msg_admin_1', 'support@iliqchuan.com');
    expect(extractSupportThreadIdFromMessageIds([portalMsgId])).toBe('thr_inapp_99');

    const res = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailThreadId: 'brand_new_gmail_thread',
        messageIdHeader: '<member-reply-1@googlemail.com>',
        inReplyToHeader: portalMsgId,
        referencesHeader: portalMsgId,
        subject: 'Completely Different Subject Line',
        bodyText: 'Got it, thanks!',
      }),
    );

    expect(res.action).toBe('appended');
    expect(res.threadId).toBe('thr_inapp_99');

    const updated = mem.getDoc('support_threads/thr_inapp_99');
    expect(updated?.emailThreadIds).toContain('brand_new_gmail_thread');
    expect(updated?.emailReferences).toContain('<member-reply-1@googlemail.com>');
  });

  it('matches replies across >5 References entries, HTML-only [Ref], and multiple Gmail thread IDs', async () => {
    mem.seed('support_threads/thr_long_chain', {
      requesterSpecifiedSubject: 'Long thread',
      status: SupportThreadStatus.WaitingOnMember,
      channel: SupportChannel.Email,
      category: SupportCategory.Other,
      requesterEmail: 'alex@googlemail.com',
      requesterName: 'Alexander S',
      emailThreadId: 'gt_orig',
      emailThreadIds: ['gt_orig'],
      emailReferences: ['<root-msg@example.com>'],
      messageCount: 1,
      internalNoteCount: 0,
      hasAttachments: false,
      unreadByAdmin: false,
      unreadByMember: true,
    });

    // 8 intermediate Message-IDs after the root — old `.slice(-5)` logic would miss <root-msg@example.com>!
    const longRefs = [
      '<root-msg@example.com>',
      '<mid-1@x.com>',
      '<mid-2@x.com>',
      '<mid-3@x.com>',
      '<mid-4@x.com>',
      '<mid-5@x.com>',
      '<mid-6@x.com>',
      '<mid-7@x.com>',
      '<mid-8@x.com>',
    ].join(' ');

    const res1 = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailMessageId: 'gm_long_1',
        gmailThreadId: 'gt_split_branch',
        messageIdHeader: '<reply-after-8@example.com>',
        referencesHeader: longRefs,
        subject: 'Edited subject without ref',
        bodyText: 'Follow-up after long chain',
      }),
    );
    expect(res1.action).toBe('appended');
    expect(res1.threadId).toBe('thr_long_chain');

    // Subsequent email in that secondary Gmail thread also matches via emailThreadIds array
    const res2 = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailMessageId: 'gm_long_2',
        gmailThreadId: 'gt_split_branch',
        messageIdHeader: '<reply-on-branch@example.com>',
        subject: 'Another reply',
        bodyText: 'Second message on branch',
        attachments: [
          {
            fileName: 'receipt.pdf',
            contentType: 'application/octet-stream',
            sizeBytes: 10,
            data: Buffer.from('%PDF-1.4\n'),
          },
        ],
      }),
    );
    expect(res2.action).toBe('appended');
    expect(res2.threadId).toBe('thr_long_chain');
    expect(uploaded.length).toBe(1);
    expect(uploaded[0].contentType).toBe('application/pdf');
  });

  it('skips admin-initiated emails without creating a support request, uploading attachments, or notifying admins', async () => {
    mem.seed('acl/other.admin@iliqchuan.com', {
      isAdmin: true,
      memberDocIds: ['admin_other'],
    });
    mem.seed('members/admin_other', {
      name: 'Other Admin',
      emails: ['other.admin@iliqchuan.com'],
    });

    const res = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailMessageId: 'gm_admin_new_1',
        gmailThreadId: 'gt_admin_new_1',
        messageIdHeader: '<admin-outreach-1@mail.gmail.com>',
        fromRaw: 'Lucas Dixon <lucas.dixon@iliqchuan.com>',
        subject: 'Refund for duplicate Offering Hands video purchase',
        bodyText: 'Hi Mathias, I processed your refund.',
        attachments: [
          {
            fileName: 'receipt.pdf',
            contentType: 'application/pdf',
            sizeBytes: 12,
            data: Buffer.from('%PDF-1.4\n'),
          },
        ],
      }),
    );

    expect(res).toEqual({ action: 'skipped', reason: 'admin_initiated_email' });
    expect(mem.list('support_threads').length).toBe(0);
    expect(uploaded.length).toBe(0);
    expect(mem.list('members/admin_lucas/notifications').length).toBe(0);
    expect(mem.list('members/admin_other/notifications').length).toBe(0);
  });

  it('skips admin-initiated emails sent from a linked sibling email on the admin member profile', async () => {
    mem.seed('members/admin_lucas', {
      name: 'Lucas Dixon',
      emails: ['lucas.dixon@iliqchuan.com', 'lucas.alias@example.org'],
    });

    const res = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailMessageId: 'gm_admin_alias_1',
        gmailThreadId: 'gt_admin_alias_1',
        messageIdHeader: '<admin-alias-1@example.org>',
        fromRaw: 'Lucas Dixon <lucas.alias@example.org>',
        subject: 'Internal admin check-in',
        bodyText: 'Quick note to the team',
      }),
    );

    expect(res).toEqual({ action: 'skipped', reason: 'admin_initiated_email' });
    expect(mem.list('support_threads').length).toBe(0);
    expect(mem.list('members/admin_lucas/notifications').length).toBe(0);
  });

  it('still appends an admin email reply to an existing member thread without notifying other admins', async () => {
    mem.seed('acl/other.admin@iliqchuan.com', {
      isAdmin: true,
      memberDocIds: ['admin_other'],
    });
    mem.seed('support_threads/thr_member_1', {
      requesterSpecifiedSubject: 'Need help with videos',
      status: SupportThreadStatus.Open,
      channel: SupportChannel.Email,
      category: SupportCategory.Videos,
      requesterEmail: 'alex@googlemail.com',
      requesterName: 'Alexander S',
      memberDocId: 'mem_alex',
      emailThreadId: 'gt_member_1',
      emailThreadIds: ['gt_member_1'],
      emailReferences: ['<member-open-1@googlemail.com>'],
      messageCount: 1,
      internalNoteCount: 0,
      hasAttachments: false,
      unreadByAdmin: true,
      unreadByMember: false,
    });

    const res = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailMessageId: 'gm_admin_reply_1',
        gmailThreadId: 'gt_member_1',
        messageIdHeader: '<admin-reply-1@mail.gmail.com>',
        inReplyToHeader: '<member-open-1@googlemail.com>',
        fromRaw: 'Lucas Dixon <lucas.dixon@iliqchuan.com>',
        subject: 'Re: Need help with videos',
        bodyText: 'Unlocked your videos!',
      }),
    );

    expect(res.action).toBe('appended');
    expect(res.threadId).toBe('thr_member_1');
    const updated = mem.getDoc('support_threads/thr_member_1');
    expect(updated?.status).toBe(SupportThreadStatus.WaitingOnMember);
    expect(updated?.unreadByAdmin).toBe(false);
    expect(updated?.unreadByMember).toBe(true);

    // Member gets notified, but NO admins are notified
    expect(mem.list('members/mem_alex/notifications').length).toBe(1);
    expect(mem.list('members/admin_lucas/notifications').length).toBe(0);
    expect(mem.list('members/admin_other/notifications').length).toBe(0);
  });

  it('persists emailMetadata (from, to, cc, replyTo, subject) on messages and emailTo/emailCc on new threads', async () => {
    const res = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailMessageId: 'gm_meta_1',
        gmailThreadId: 'gt_meta_1',
        messageIdHeader: '<meta-1@example.com>',
        fromRaw: 'Alexander S <alex@googlemail.com>',
        replyToRaw: 'alex-reply@googlemail.com',
        toRaw: 'web-helper-team@iliqchuan.com',
        ccRaw: 'helper1@iliqchuan.com, helper2@iliqchuan.com',
        subject: 'Question about videos',
        bodyText: 'Hello team!',
      }),
    );

    expect(res.action).toBe('created');
    const thread = mem.getDoc(`support_threads/${res.threadId}`);
    expect(thread?.emailTo).toBe('web-helper-team@iliqchuan.com');
    expect(thread?.emailCc).toEqual(['helper1@iliqchuan.com', 'helper2@iliqchuan.com']);

    const msg = mem.getDoc(`support_threads/${res.threadId}/messages/${res.messageId}`);
    expect(msg?.emailMetadata).toEqual({
      from: 'Alexander S <alex@googlemail.com>',
      to: 'web-helper-team@iliqchuan.com',
      cc: 'helper1@iliqchuan.com, helper2@iliqchuan.com',
      replyTo: 'alex-reply@googlemail.com',
      subject: 'Question about videos',
    });
  });

  it('skips inbound replies to threads marked as spam without reopening or notifying admins', async () => {
    mem.seed('support_threads/thr_spam_1', {
      requesterSpecifiedSubject: 'Spam thread',
      status: SupportThreadStatus.Deleted,
      isSpam: true,
      channel: SupportChannel.Email,
      category: SupportCategory.Other,
      requesterEmail: 'spammer@example.com',
      requesterName: 'Spammer',
      emailThreadId: 'gt_spam_1',
      emailThreadIds: ['gt_spam_1'],
      emailReferences: ['<spam-root@example.com>'],
      messageCount: 1,
      internalNoteCount: 1,
      hasAttachments: false,
      unreadByAdmin: false,
      unreadByMember: false,
    });

    const res = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailMessageId: 'gm_spam_reply',
        gmailThreadId: 'gt_spam_1',
        messageIdHeader: '<spam-reply@example.com>',
        inReplyToHeader: '<spam-root@example.com>',
        fromRaw: 'Spammer <spammer@example.com>',
        subject: 'Re: Spam thread',
        bodyText: 'Another spam follow-up',
      }),
    );

    expect(res).toEqual({ action: 'skipped', reason: 'spam_thread_reply', threadId: 'thr_spam_1' });
    expect(mem.getDoc('support_threads/thr_spam_1')?.status).toBe(SupportThreadStatus.Deleted);
    expect(mem.list('members/admin_lucas/notifications').length).toBe(0);
  });

  it('creates a support thread (without notifying admins) when an admin adds web-helper-team@ or support@ to a thread with an external person', async () => {
    mem.seed('acl/other.admin@iliqchuan.com', {
      isAdmin: true,
      memberDocIds: ['admin_other'],
    });
    mem.seed('members/admin_other', {
      name: 'Other Admin',
      emails: ['other.admin@iliqchuan.com'],
    });

    // Admin Lucas emails member Alexander and CCs web-helper-team@
    const res = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailMessageId: 'gm_admin_cc_ext_1',
        gmailThreadId: 'gt_admin_cc_ext_1',
        messageIdHeader: '<admin-loop-1@mail.gmail.com>',
        fromRaw: 'Lucas Dixon <lucas.dixon@iliqchuan.com>',
        toRaw: '"S, Alexander" <alex@googlemail.com>',
        ccRaw: 'web-helper-team@iliqchuan.com',
        subject: 'Re: Offering Hands video access',
        bodyText: 'Hi Alexander, looping in our support team so we can track your video access.',
      }),
    );

    expect(res.action).toBe('created');
    expect(res.threadId).toBeTruthy();

    const thread = mem.getDoc(`support_threads/${res.threadId}`)!;
    expect(thread.requesterEmail).toBe('alex@googlemail.com');
    expect(thread.requesterName).toBe('Alexander S');
    expect(thread.memberDocId).toBe('mem_alex');
    expect(thread.memberId).toBe('DE146');
    expect(thread.assigneeEmail).toBe('lucas.dixon@iliqchuan.com');
    expect(thread.status).toBe(SupportThreadStatus.WaitingOnMember);
    expect(thread.unreadByAdmin).toBe(false);

    const initialMsg = mem.getDoc(`support_threads/${res.threadId}/messages/${res.messageId}`)!;
    expect(initialMsg.authorRole).toBe(SupportMessageAuthorRole.Admin);
    expect(initialMsg.authorEmail).toBe('lucas.dixon@iliqchuan.com');

    // No noisy notifications to admins when the admin initiated the thread
    expect(mem.list('members/admin_lucas/notifications').length).toBe(0);
    expect(mem.list('members/admin_other/notifications').length).toBe(0);

    // When the external member replies later, it appends, flips to Assigned, and notifies Lucas
    const replyRes = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailMessageId: 'gm_admin_cc_ext_2',
        gmailThreadId: 'gt_admin_cc_ext_1',
        messageIdHeader: '<alex-reply-loop-1@googlemail.com>',
        inReplyToHeader: '<admin-loop-1@mail.gmail.com>',
        fromRaw: 'Alexander S <alex@googlemail.com>',
        toRaw: 'Lucas Dixon <lucas.dixon@iliqchuan.com>',
        ccRaw: 'web-helper-team@iliqchuan.com',
        subject: 'Re: Offering Hands video access',
        bodyText: 'Thanks Lucas! Here is my receipt.',
      }),
    );

    expect(replyRes.action).toBe('appended');
    expect(replyRes.threadId).toBe(res.threadId);
    const updatedThread = mem.getDoc(`support_threads/${res.threadId}`)!;
    expect(updatedThread.status).toBe(SupportThreadStatus.Assigned);
    expect(updatedThread.unreadByAdmin).toBe(true);
    expect(mem.list('members/admin_lucas/notifications').length).toBe(1);
    expect(mem.list('members/admin_other/notifications').length).toBe(0);
  });

  it('still skips admin emails sent only to web-helper-team@ and other admins (no external recipient)', async () => {
    mem.seed('acl/other.admin@iliqchuan.com', {
      isAdmin: true,
      memberDocIds: ['admin_other'],
    });
    mem.seed('members/admin_other', {
      name: 'Other Admin',
      emails: ['other.admin@iliqchuan.com'],
    });

    const res = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailMessageId: 'gm_admin_only_2',
        gmailThreadId: 'gt_admin_only_2',
        messageIdHeader: '<admin-internal-2@mail.gmail.com>',
        fromRaw: 'Lucas Dixon <lucas.dixon@iliqchuan.com>',
        toRaw: 'Other Admin <other.admin@iliqchuan.com>',
        ccRaw: 'web-helper-team@iliqchuan.com, support@iliqchuan.com',
        subject: 'Internal admin coordination',
        bodyText: 'Just between us admins.',
      }),
    );

    expect(res).toEqual({ action: 'skipped', reason: 'admin_initiated_email' });
    expect(mem.list('support_threads').length).toBe(0);
    expect(mem.list('members/admin_other/notifications').length).toBe(0);
  });

  it('captures external CC participants on creation and adds second-sender emails on reply', async () => {
    const first = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailMessageId: 'gm_cc_1',
        gmailThreadId: 'gt_cc_1',
        messageIdHeader: '<cc-msg-1@example.com>',
        fromRaw: 'Alice <alice@example.com>',
        toRaw: 'web-helper-team@iliqchuan.com',
        ccRaw: 'Bob Partner <bob@example.com>, Lucas Dixon <lucas.dixon@iliqchuan.com>',
        subject: 'Question for both of us',
        bodyText: 'Looping in Bob too.',
      }),
    );
    expect(first.action).toBe('created');
    const createdThread = mem.getDoc(`support_threads/${first.threadId}`)!;
    expect(createdThread.participantEmails).toEqual(['alice@example.com', 'bob@example.com']);
    expect(createdThread.emailCc).toEqual(['bob@example.com']);
    expect(createdThread.replyByEmail).toBe(true);

    // A third external person replies on the same email thread -> added automatically
    const second = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailMessageId: 'gm_cc_2',
        gmailThreadId: 'gt_cc_1',
        messageIdHeader: '<cc-msg-2@example.com>',
        inReplyToHeader: '<cc-msg-1@example.com>',
        fromRaw: 'Carol <carol@example.com>',
        toRaw: 'web-helper-team@iliqchuan.com',
        ccRaw: 'alice@example.com, bob@example.com',
        subject: 'Re: Question for both of us',
        bodyText: 'Adding my details here as well.',
      }),
    );
    expect(second.action).toBe('appended');
    expect(second.threadId).toBe(first.threadId);
    const updatedThread = mem.getDoc(`support_threads/${first.threadId}`)!;
    expect(updatedThread.participantEmails).toEqual([
      'alice@example.com',
      'bob@example.com',
      'carol@example.com',
    ]);
    expect(updatedThread.emailCc).toEqual(['bob@example.com', 'carol@example.com']);
  });

  it('continues unwrapping legacy web-helper-team@ DMARC-rewritten emails even when primary contact is support@iliqchuan.com', async () => {
    const res = await ingestInboundEmailMessage(
      db,
      mockWriter,
      baseEmail({
        gmailMessageId: 'gm_legacy_dmarc_1',
        gmailThreadId: 'gt_legacy_dmarc_1',
        messageIdHeader: '<legacy-dmarc-1@yahoo.com>',
        fromRaw: `"'Chris Wood' via web-helper-team" <web-helper-team@iliqchuan.com>`,
        replyToRaw: 'Chris Wood <christoferw@yahoo.com>',
        toRaw: 'web-helper-team@iliqchuan.com',
        ccRaw: 'support@iliqchuan.com',
        subject: 'Legacy group question',
        bodyText: 'I emailed the older web-helper-team address.',
      }),
    );

    expect(res.action).toBe('created');
    const thread = mem.getDoc(`support_threads/${res.threadId}`)!;
    expect(thread.requesterEmail).toBe('christoferw@yahoo.com');
    expect(thread.requesterName).toBe('Chris Wood');
    expect(thread.participantEmails).toEqual(['christoferw@yahoo.com']);
    expect(thread.emailCc).toBeUndefined();
  });
});
