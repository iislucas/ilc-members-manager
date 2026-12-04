import { describe, it, expect, beforeEach } from 'vitest';
import * as admin from 'firebase-admin';
import {
  ingestInboundEmailMessage,
  parseAddressHeader,
  ParsedInboundEmail,
  resolveInboundSender,
  runInboundEmailSync,
  sanitizeInboundHtml,
} from './inbound-email-sync';
import {
  extractSupportThreadRef,
  isAutoReplyOrBounce,
  stripQuotedEmailReply,
  SupportCategory,
  SupportChannel,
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
});
