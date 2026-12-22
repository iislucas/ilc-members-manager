import { describe, it, expect, beforeEach } from 'vitest';
import * as admin from 'firebase-admin';
import {
  addSupportInternalNoteCore,
  claimSupportThreadCore,
  createSupportThreadCore,
  deleteSupportAttachmentCore,
  deleteSupportReplyDraftCore,
  editSupportMessageCore,
  handoffSupportThreadCore,
  linkSupportThreadMemberCore,
  markSupportMessagesViewedCore,
  markSupportThreadReadCore,
  mergeSupportThreadsCore,
  purgeExpiredDeletedSupportThreadsCore,
  replyToSupportThreadCore,
  saveSupportReplyDraftCore,
  splitSupportThreadCore,
  SupportCallerContext,
  updateSupportThreadParticipantsCore,
  updateSupportThreadReplyByEmailCore,
  updateSupportThreadStatusCore,
  updateSupportThreadSubjectCore,
} from './support-actions';
import {
  SUPPORT_MESSAGE_SCHEMA_VERSION,
  SUPPORT_REPLY_DRAFT_DOC_ID,
  SupportCategory,
  SupportChannel,
  SupportInternalNoteKind,
  SupportMessageAuthorRole,
  SupportThreadStatus,
} from '../data-model/support';
import { NotificationKind } from '../data-model/notifications';
import {
  FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION,
  FEATURE_FLAGS_DOC_PATH,
  FeatureKey,
  FeatureRolloutStage,
} from '../data-model/feature-flags';

// ---------------------------------------------------------------------------
// Minimal Nested-Subcollection In-Memory Firestore for Support Action Tests
// ---------------------------------------------------------------------------

type DocData = Record<string, unknown>;

function applyFieldUpdates(target: DocData, patch: DocData): DocData {
  const next: DocData = { ...target };
  for (const [key, val] of Object.entries(patch)) {
    const sentinel = val as {
      constructor?: { name?: string };
      _operand?: number;
      operand?: number;
      elements?: unknown[];
      _elements?: unknown[];
    } | null;
    const ctor = sentinel?.constructor?.name || '';
    if (val === admin.firestore.FieldValue.delete() || ctor === 'DeleteTransform') {
      delete next[key];
    } else if (ctor === 'NumericIncrementTransform') {
      const inc = sentinel?.operand ?? sentinel?._operand ?? 1;
      const cur = typeof next[key] === 'number' ? (next[key] as number) : 0;
      next[key] = cur + inc;
    } else if (ctor === 'ArrayUnionTransform') {
      const added = sentinel?.elements ?? sentinel?._elements ?? [];
      const cur = Array.isArray(next[key]) ? [...(next[key] as unknown[])] : [];
      for (const el of added) {
        if (!cur.includes(el)) cur.push(el);
      }
      next[key] = cur;
    } else if (ctor === 'ServerTimestampTransform') {
      next[key] = 'SERVER_TIMESTAMP';
    } else {
      next[key] = val;
    }
  }
  return next;
}

class MemFirestore {
  readonly docs = new Map<string, DocData>();
  private seq = 0;

  seed(path: string, data: DocData): void {
    this.docs.set(path, { ...data });
  }

  getDoc(path: string): DocData | undefined {
    const d = this.docs.get(path);
    return d ? { ...d } : undefined;
  }

  listCollection(collPath: string): Array<{ id: string; data: DocData }> {
    const prefix = `${collPath}/`;
    const out: Array<{ id: string; data: DocData }> = [];
    for (const [p, data] of this.docs.entries()) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      if (!rest.includes('/')) {
        out.push({ id: rest, data: { ...data } });
      }
    }
    return out;
  }

  private makeDocRef(path: string) {
    const id = path.split('/').pop()!;
    const self = this;
    return {
      id,
      path,
      async get() {
        const d = self.docs.get(path);
        return {
          id,
          exists: d !== undefined,
          data: () => (d ? { ...d } : undefined),
        };
      },
      async set(data: DocData, opts?: { merge?: boolean }) {
        const base = opts?.merge ? self.docs.get(path) || {} : {};
        self.docs.set(path, applyFieldUpdates(base, data));
      },
      async update(patch: DocData) {
        const cur = self.docs.get(path);
        if (!cur) throw new Error(`NOT_FOUND: ${path}`);
        self.docs.set(path, applyFieldUpdates(cur, patch));
      },
      async delete() {
        self.docs.delete(path);
      },
      collection(sub: string) {
        return self.makeCollRef(`${path}/${sub}`);
      },
    };
  }

  private makeQuery(
    collPath: string,
    filters: Array<{ field: string; op: string; value: unknown }>,
    limitNum?: number,
  ) {
    const self = this;
    return {
      where(field: string, op: string, value: unknown) {
        return self.makeQuery(collPath, [...filters, { field, op, value }], limitNum);
      },
      limit(n: number) {
        return self.makeQuery(collPath, filters, n);
      },
      async get() {
        let items = self.listCollection(collPath);
        for (const f of filters) {
          items = items.filter((item) => {
            const v = item.data[f.field];
            if (f.op === '==') return v === f.value;
            if (f.op === '>=') return v !== undefined && String(v) >= String(f.value ?? '');
            if (f.op === '<=') return v !== undefined && String(v) <= String(f.value ?? '');
            if (f.op === 'array-contains') return Array.isArray(v) && v.includes(f.value);
            return true;
          });
        }
        if (limitNum !== undefined) {
          items = items.slice(0, limitNum);
        }
        const docs = items.map((item) => ({
          id: item.id,
          ref: self.makeDocRef(`${collPath}/${item.id}`),
          exists: true,
          data: () => ({ ...item.data }),
        }));
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
  }

  private makeCollRef(collPath: string) {
    const self = this;
    return {
      doc(id?: string) {
        const docId = id || `auto_${++self.seq}`;
        return self.makeDocRef(`${collPath}/${docId}`);
      },
      where(field: string, op: string, value: unknown) {
        return self.makeQuery(collPath, [{ field, op, value }]);
      },
      async get() {
        return self.makeQuery(collPath, []).get();
      },
    };
  }

  asFirestore(): admin.firestore.Firestore {
    const self = this;
    return {
      collection(name: string) {
        return self.makeCollRef(name);
      },
      doc(path: string) {
        return self.makeDocRef(path);
      },
      batch() {
        const ops: Array<() => Promise<void>> = [];
        return {
          set(ref: { set: (d: DocData, o?: { merge?: boolean }) => Promise<void> }, data: DocData, opts?: { merge?: boolean }) {
            ops.push(() => ref.set(data, opts));
          },
          update(ref: { update: (d: DocData) => Promise<void> }, data: DocData) {
            ops.push(() => ref.update(data));
          },
          delete(ref: { delete: () => Promise<void> }) {
            ops.push(() => ref.delete());
          },
          async commit() {
            for (const op of ops) await op();
          },
        };
      },
      async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        const tx = {
          get: (ref: { get: () => Promise<unknown> }) => ref.get(),
          set: (ref: { set: (d: DocData, o?: { merge?: boolean }) => Promise<void> }, data: DocData, opts?: { merge?: boolean }) =>
            ref.set(data, opts),
          update: (ref: { update: (d: DocData) => Promise<void> }, data: DocData) =>
            ref.update(data),
        };
        return fn(tx);
      },
    } as unknown as admin.firestore.Firestore;
  }
}

describe('support-actions', () => {
  let mem: MemFirestore;
  let db: admin.firestore.Firestore;

  const adminLucas: SupportCallerContext = {
    email: 'lucas.dixon@iliqchuan.com',
    isAdmin: true,
    memberDocIds: ['admin_lucas'],
    memberDocId: 'admin_lucas',
    memberId: 'FR1',
    displayName: 'Lucas Dixon',
  };

  const adminYen: SupportCallerContext = {
    email: 'yen@iliqchuan.com',
    isAdmin: true,
    memberDocIds: ['admin_yen'],
    memberDocId: 'admin_yen',
    memberId: 'US1',
    displayName: 'Yen Lee Chin',
  };

  const memberNik: SupportCallerContext = {
    email: 'me@nik-orlov.com',
    isAdmin: false,
    memberDocIds: ['mem_nik'],
    memberDocId: 'mem_nik',
    memberId: 'HK10',
    displayName: 'Nik Orlov',
  };

  beforeEach(() => {
    mem = new MemFirestore();
    db = mem.asFirestore();

    mem.seed('acl/lucas.dixon@iliqchuan.com', { isAdmin: true, memberDocIds: ['admin_lucas'] });
    mem.seed('members/admin_lucas', { name: 'Lucas Dixon', memberId: 'FR1', emails: ['lucas.dixon@iliqchuan.com'] });

    mem.seed('acl/yen@iliqchuan.com', { isAdmin: true, memberDocIds: ['admin_yen'] });
    mem.seed('members/admin_yen', { name: 'Yen Lee Chin', memberId: 'US1', emails: ['yen@iliqchuan.com'] });

    mem.seed('acl/me@nik-orlov.com', { isAdmin: false, memberDocIds: ['mem_nik'] });
    mem.seed('members/mem_nik', { name: 'Nik Orlov', memberId: 'HK10', emails: ['me@nik-orlov.com'] });

    // Existing lifecycle tests exercise signed-in members and guests; dedicated
    // rollout tests below override this doc to verify Fishfood/TrustedTesters/etc.
    mem.seed(FEATURE_FLAGS_DOC_PATH, {
      flags: {
        [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.Public },
      },
    });
  });

  it('creates a thread for a signed-in member and notifies all admins', async () => {
    const res = await createSupportThreadCore(db, memberNik, {
      subject: 'Missing Vimeo videos',
      bodyText: 'Hi, I am missing 13 videos from Vimeo.',
      category: SupportCategory.Videos,
    });

    expect(res.success).toBe(true);
    expect(res.status).toBe(SupportThreadStatus.Open);

    const thread = mem.getDoc(`support_threads/${res.threadId}`);
    expect(thread?.requesterEmail).toBe('me@nik-orlov.com');
    expect(thread?.memberDocId).toBe('mem_nik');
    expect(thread?.memberId).toBe('HK10');
    expect(thread?.unreadByAdmin).toBe(true);
    expect(thread?.messageCount).toBe(1);

    // Both admins receive a single SupportThreadNew notification with speaker + snippet
    const lucasNotif = mem.getDoc(`members/admin_lucas/notifications/${res.threadId}_support`);
    const yenNotif = mem.getDoc(`members/admin_yen/notifications/${res.threadId}_support`);
    expect(lucasNotif?.kind).toBe(NotificationKind.SupportThreadNew);
    expect(yenNotif?.kind).toBe(NotificationKind.SupportThreadNew);
    expect(String(lucasNotif?.markdown)).toContain('Nik Orlov');
    expect(String(lucasNotif?.markdown)).toContain('Hi, I am missing 13 videos from Vimeo.');
  });

  it('allows a signed-out guest with a valid email, auto-links matching member, and blocks honeypot/invalid email', async () => {
    await expect(
      createSupportThreadCore(db, null, {
        subject: 'Help logging in',
        bodyText: 'Test',
        guestEmail: 'not-an-email',
      }),
    ).rejects.toThrow(/valid email/i);

    await expect(
      createSupportThreadCore(db, null, {
        subject: 'Spam',
        bodyText: 'Buy now',
        guestEmail: 'bot@example.com',
        website: 'http://spam.example.com',
      }),
    ).rejects.toThrow(/Invalid submission/i);

    const res = await createSupportThreadCore(db, null, {
      subject: 'Cannot sign in',
      bodyText: 'My login link expired.',
      guestName: 'Nik',
      guestEmail: 'ME@NIK-ORLOV.COM',
      category: SupportCategory.Login,
    });

    const thread = mem.getDoc(`support_threads/${res.threadId}`);
    expect(thread?.requesterEmail).toBe('me@nik-orlov.com');
    expect(thread?.memberDocId).toBe('mem_nik');
    expect(thread?.lastMessageRole).toBe(SupportMessageAuthorRole.Guest);
  });

  it('claims an unassigned thread atomically, prevents duplicate claims by another admin, and dismisses other admins new-thread alert', async () => {
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Video access help',
      bodyText: 'Please check my account.',
    });

    const claim = await claimSupportThreadCore(db, adminLucas, { threadId: created.threadId });
    expect(claim.assigneeEmail).toBe('lucas.dixon@iliqchuan.com');
    expect(claim.status).toBe(SupportThreadStatus.Assigned);

    // Yen's SupportThreadNew notification is auto-dismissed
    const yenNotif = mem.getDoc(`members/admin_yen/notifications/${created.threadId}_support`);
    expect(yenNotif?.dismissed).toBe(true);

    // Second admin trying to claim without force fails with conflict
    await expect(
      claimSupportThreadCore(db, adminYen, { threadId: created.threadId }),
    ).rejects.toThrow(/already accepted by Lucas Dixon/i);

    // Internal status_change note was recorded in internal_notes (NOT messages)
    const notes = mem.listCollection(`support_threads/${created.threadId}/internal_notes`);
    expect(notes.length).toBe(1);
    expect(notes[0].data.kind).toBe(SupportInternalNoteKind.StatusChange);
  });

  it('hands off a thread to another admin with a private handoff note and notifies the target admin', async () => {
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Shaolin I-Jing DVD',
      bodyText: 'Do we have Shaolin I-Jing?',
    });
    await claimSupportThreadCore(db, adminLucas, { threadId: created.threadId });

    // Non-admin handoff rejected
    await expect(
      handoffSupportThreadCore(db, adminLucas, {
        threadId: created.threadId,
        targetAdminEmail: 'me@nik-orlov.com',
      }),
    ).rejects.toThrow(/not an active administrator/i);

    const handoff = await handoffSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      targetAdminEmail: 'yen@iliqchuan.com',
      note: 'Can you check if HQ has the DVD master?',
    });

    expect(handoff.assigneeEmail).toBe('yen@iliqchuan.com');
    expect(handoff.assigneeName).toBe('Yen Lee Chin');

    const thread = mem.getDoc(`support_threads/${created.threadId}`);
    expect(thread?.assigneeEmail).toBe('yen@iliqchuan.com');
    expect(thread?.unreadByAdmin).toBe(true);

    const notes = mem.listCollection(`support_threads/${created.threadId}/internal_notes`);
    const handoffNote = notes.find((n) => n.data.kind === SupportInternalNoteKind.Handoff);
    expect(handoffNote?.data.bodyText).toContain('Can you check if HQ has the DVD master?');

    // Public messages subcollection still only has the member's original message
    const publicMessages = mem.listCollection(`support_threads/${created.threadId}/messages`);
    expect(publicMessages.length).toBe(1);

    // Yen received SupportThreadAssigned notification
    const yenNotifs = mem.listCollection('members/admin_yen/notifications');
    expect(yenNotifs.some((n) => n.data.kind === NotificationKind.SupportThreadAssigned)).toBe(true);
  });

  it('queues outbound threaded email with specific admin name on admin reply, completes, and auto-reopens when member replies later', async () => {
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Video missing',
      bodyText: 'Missing Phoenix Eye',
    });

    // Admin replies directly on unassigned thread -> auto-claims + queues email with admin name
    const reply = await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Hi Nik, I just granted Phoenix Eye!',
    });

    expect(reply.autoClaimed).toBe(true);
    expect(reply.status).toBe(SupportThreadStatus.WaitingOnMember);
    expect(reply.mailQueueDocId).toBeTruthy();

    const mailDoc = mem.getDoc(`mail/${reply.mailQueueDocId}`);
    expect(mailDoc?.to).toBe('me@nik-orlov.com');
    expect(mailDoc?.fromName).toBe('Lucas Dixon — ILC Support');
    expect((mailDoc?.headers as Record<string, string>)['X-ILC-Support-Thread-Id']).toBe(
      created.threadId,
    );
    expect(String(mailDoc?.subject)).toContain(`[Ref: #${created.threadId}]`);

    // Member gets SupportThreadAdminReplied notification
    const nikNotifs = mem.listCollection('members/mem_nik/notifications');
    expect(nikNotifs.some((n) => n.data.kind === NotificationKind.SupportThreadAdminReplied)).toBe(
      true,
    );

    // Admin marks complete
    const completed = await updateSupportThreadStatusCore(db, adminLucas, {
      threadId: created.threadId,
      action: 'complete',
    });
    expect(completed.status).toBe(SupportThreadStatus.Completed);

    // Member sends a follow-up -> auto-reopens to Lucas (previous owner) and alerts Lucas
    const followup = await replyToSupportThreadCore(db, memberNik, {
      threadId: created.threadId,
      bodyText: 'Actually one more title is missing!',
    });
    expect(followup.status).toBe(SupportThreadStatus.Assigned);

    const threadAfter = mem.getDoc(`support_threads/${created.threadId}`);
    expect(threadAfter?.assigneeEmail).toBe('lucas.dixon@iliqchuan.com');
    expect(threadAfter?.unreadByAdmin).toBe(true);
    expect(threadAfter?.completedAt).toBeUndefined();

    const lucasNotifs = mem.listCollection('members/admin_lucas/notifications');
    expect(
      lucasNotifs.some((n) => n.data.kind === NotificationKind.SupportThreadMemberReplied),
    ).toBe(true);
  });

  it('supports private internal notes, release-to-queue, member linking, and read clearing', async () => {
    const created = await createSupportThreadCore(db, null, {
      subject: 'Guest inquiry',
      bodyText: 'Hello!',
      guestEmail: 'unknown@example.com',
      guestName: 'Guest User',
    });

    await claimSupportThreadCore(db, adminLucas, { threadId: created.threadId });
    const noteRes = await addSupportInternalNoteCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Internal check: verified Stripe order.',
    });
    expect(noteRes.success).toBe(true);

    // Link to Nik's member profile
    const linkRes = await linkSupportThreadMemberCore(db, adminLucas, {
      threadId: created.threadId,
      memberDocId: 'mem_nik',
    });
    expect(linkRes.memberId).toBe('HK10');

    // Release back to unassigned queue
    const released = await updateSupportThreadStatusCore(db, adminLucas, {
      threadId: created.threadId,
      action: 'release',
    });
    expect(released.status).toBe(SupportThreadStatus.Open);
    expect(mem.getDoc(`support_threads/${created.threadId}`)?.assigneeEmail).toBeUndefined();

    // Mark read as admin
    await markSupportThreadReadCore(db, adminLucas, { threadId: created.threadId });
    expect(mem.getDoc(`support_threads/${created.threadId}`)?.unreadByAdmin).toBe(false);
  });

  it('enforces rollout stages (Public default, Fishfood, TrustedTesters, ActiveMembers) and manual allowlists', async () => {
    // Default (no feature-flags doc) = Public (anyone, including signed-out guests, can submit)
    mem.docs.delete(FEATURE_FLAGS_DOC_PATH);
    const publicGuestRes = await createSupportThreadCore(db, null, {
      subject: 'Guest question',
      bodyText: 'Need help signing in',
      guestEmail: 'guest@example.com',
      guestName: 'Guest Visitor',
    });
    expect(publicGuestRes.success).toBe(true);

    // Explicit Fishfood stage (admins + allowlist only)
    mem.seed(FEATURE_FLAGS_DOC_PATH, {
      flags: { [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.Fishfood } },
    });

    // Non-admin member & guest blocked in Fishfood
    await expect(
      createSupportThreadCore(db, memberNik, { subject: 'Help', bodyText: 'Blocked' }),
    ).rejects.toThrow(/early access/i);
    await expect(
      createSupportThreadCore(db, null, {
        subject: 'Help',
        bodyText: 'Blocked guest',
        guestEmail: 'guest2@example.com',
      }),
    ).rejects.toThrow(/early access/i);

    // Admin succeeds in Fishfood
    const adminRes = await createSupportThreadCore(db, adminLucas, {
      subject: 'Admin fishfood test',
      bodyText: 'Testing support chat',
    });
    expect(adminRes.success).toBe(true);

    // Manually allowlisted email succeeds even in Fishfood
    mem.seed(
      `${FEATURE_FLAGS_DOC_PATH}/${FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION}/me@nik-orlov.com`,
      { email: 'me@nik-orlov.com', features: [FeatureKey.SupportChat] },
    );
    const allowRes = await createSupportThreadCore(db, memberNik, {
      subject: 'Manual tester test',
      bodyText: 'I am on the allowlist!',
    });
    expect(allowRes.success).toBe(true);

    // Remove allowlist and switch to TrustedTesters (active instructors)
    mem.docs.delete(
      `${FEATURE_FLAGS_DOC_PATH}/${FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION}/me@nik-orlov.com`,
    );
    mem.seed(FEATURE_FLAGS_DOC_PATH, {
      flags: { [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.TrustedTesters } },
    });

    // Regular active member without instructor license is still blocked
    mem.seed('acl/me@nik-orlov.com', {
      isAdmin: false,
      memberDocIds: ['mem_nik'],
      membershipExpires: 'life',
      instructorLicenseExpires: '',
    });
    await expect(
      createSupportThreadCore(db, memberNik, { subject: 'Help', bodyText: 'Not instructor' }),
    ).rejects.toThrow(/early access/i);

    // Active instructor succeeds in TrustedTesters
    mem.seed('acl/me@nik-orlov.com', {
      isAdmin: false,
      memberDocIds: ['mem_nik'],
      membershipExpires: 'life',
      instructorLicenseExpires: '2099-01-01',
    });
    const instRes = await createSupportThreadCore(db, memberNik, {
      subject: 'Instructor feedback',
      bodyText: 'Looks great!',
    });
    expect(instRes.success).toBe(true);

    // Switch to ActiveMembers: active non-instructor succeeds, guest still blocked
    mem.seed(FEATURE_FLAGS_DOC_PATH, {
      flags: { [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.ActiveMembers } },
    });
    mem.seed('acl/me@nik-orlov.com', {
      isAdmin: false,
      memberDocIds: ['mem_nik'],
      membershipExpires: 'life',
      instructorLicenseExpires: '',
    });
    const activeMemberRes = await createSupportThreadCore(db, memberNik, {
      subject: 'Member question',
      bodyText: 'Hi support!',
    });
    expect(activeMemberRes.success).toBe(true);
    await expect(
      createSupportThreadCore(db, null, {
        subject: 'Guest question',
        bodyText: 'Still blocked',
        guestEmail: 'guest@example.com',
      }),
    ).rejects.toThrow(/early access/i);
  });

  it('tracks admin vs member message roles independently when the same admin tests both sides', async () => {
    // Admin creates their own support thread (initial message is Member role)
    const created = await createSupportThreadCore(db, adminLucas, {
      subject: 'Self test thread',
      bodyText: 'Question sent as user',
    });

    // Same person replies from Admin view (asRole: 'admin')
    const adminReply = await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Reply sent as admin',
      sendEmail: false,
      asRole: 'admin',
    });
    expect(adminReply.status).toBe(SupportThreadStatus.WaitingOnMember);
    const adminMsg = mem.getDoc(`support_threads/${created.threadId}/messages/${adminReply.messageId}`);
    expect(adminMsg?.authorRole).toBe(SupportMessageAuthorRole.Admin);

    // Viewing from Admin view should NOT clear unreadByMember
    await markSupportThreadReadCore(db, adminLucas, {
      threadId: created.threadId,
      asRole: 'admin',
    });
    expect(mem.getDoc(`support_threads/${created.threadId}`)?.unreadByMember).toBe(true);

    // Viewing from Member view clears unreadByMember only
    await markSupportThreadReadCore(db, adminLucas, {
      threadId: created.threadId,
      asRole: 'member',
    });
    expect(mem.getDoc(`support_threads/${created.threadId}`)?.unreadByMember).toBe(false);

    // Same person replies from Member support view (asRole: 'member')
    const memberReply = await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Follow-up sent as user',
      asRole: 'member',
    });
    expect(memberReply.status).toBe(SupportThreadStatus.Assigned);
    const memberMsg = mem.getDoc(`support_threads/${created.threadId}/messages/${memberReply.messageId}`);
    expect(memberMsg?.authorRole).toBe(SupportMessageAuthorRole.Member);
    expect(mem.getDoc(`support_threads/${created.threadId}`)?.lastMessageRole).toBe(
      SupportMessageAuthorRole.Member,
    );
    expect(mem.getDoc(`support_threads/${created.threadId}`)?.unreadByAdmin).toBe(true);

    // Viewing from Member view should NOT clear unreadByAdmin
    await markSupportThreadReadCore(db, adminLucas, {
      threadId: created.threadId,
      asRole: 'member',
    });
    expect(mem.getDoc(`support_threads/${created.threadId}`)?.unreadByAdmin).toBe(true);

    // Authorization guards: non-admin cannot pass asRole: 'admin', non-requester cannot pass asRole: 'member'
    const nikThread = await createSupportThreadCore(db, memberNik, {
      subject: 'Nik thread',
      bodyText: 'Help',
    });
    await expect(
      replyToSupportThreadCore(db, memberNik, {
        threadId: nikThread.threadId,
        bodyText: 'Spoof admin',
        asRole: 'admin',
      }),
    ).rejects.toThrow(/admin privileges/i);
    await expect(
      replyToSupportThreadCore(db, adminLucas, {
        threadId: nikThread.threadId,
        bodyText: 'Spoof member',
        asRole: 'member',
      }),
    ).rejects.toThrow(/thread requester/i);
  });

  it('maintains one notification per thread updated in-place with latest speaker/snippet and notifies only the assigned admin on updates', async () => {
    // 1. Member creates thread -> both admins get 1 notification with speaker + snippet
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Order help',
      bodyText: 'First message from Nik.',
    });
    expect(mem.listCollection('members/admin_lucas/notifications').length).toBe(1);
    expect(mem.listCollection('members/admin_yen/notifications').length).toBe(1);

    // 2. Lucas claims thread -> Yen's notification is dismissed
    await claimSupportThreadCore(db, adminLucas, { threadId: created.threadId });
    expect(
      mem.getDoc(`members/admin_yen/notifications/${created.threadId}_support`)?.dismissed,
    ).toBe(true);

    // 3. Member sends two follow-up replies -> ONLY Lucas is notified, still only 1 notification doc, updated with latest snippet
    await replyToSupportThreadCore(db, memberNik, {
      threadId: created.threadId,
      bodyText: 'Second message from Nik.',
      asRole: 'member',
    });
    await replyToSupportThreadCore(db, memberNik, {
      threadId: created.threadId,
      bodyText: 'Third latest message from Nik!',
      asRole: 'member',
    });

    const lucasNotifs = mem.listCollection('members/admin_lucas/notifications');
    expect(lucasNotifs.length).toBe(1);
    expect(lucasNotifs[0].id).toBe(`${created.threadId}_support`);
    expect(lucasNotifs[0].data.dismissed).toBe(false);
    expect(String(lucasNotifs[0].data.markdown)).toContain('Nik Orlov');
    expect(String(lucasNotifs[0].data.markdown)).toContain('Third latest message from Nik!');

    // Yen was NOT re-notified while assigned to Lucas
    const yenNotifs = mem.listCollection('members/admin_yen/notifications');
    expect(yenNotifs.length).toBe(1);
    expect(yenNotifs[0].data.dismissed).toBe(true);

    // 4. Yen adds an internal note -> ONLY Lucas (assigned owner) gets his single notification updated
    await addSupportInternalNoteCore(db, adminYen, {
      threadId: created.threadId,
      bodyText: 'Checked Stripe, looks paid.',
    });
    const lucasAfterNote = mem.listCollection('members/admin_lucas/notifications');
    expect(lucasAfterNote.length).toBe(1);
    expect(String(lucasAfterNote[0].data.markdown)).toContain('Yen Lee Chin');
    expect(String(lucasAfterNote[0].data.markdown)).toContain('Checked Stripe, looks paid.');

    // 5. Lucas replies twice to Nik -> Nik still has only 1 notification doc with latest reply snippet
    await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'First admin reply.',
      sendEmail: false,
      asRole: 'admin',
    });
    await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Second latest admin reply!',
      sendEmail: false,
      asRole: 'admin',
    });
    const nikNotifs = mem.listCollection('members/mem_nik/notifications');
    expect(nikNotifs.length).toBe(1);
    expect(nikNotifs[0].id).toBe(`${created.threadId}_support`);
    expect(String(nikNotifs[0].data.markdown)).toContain('Lucas Dixon');
    expect(String(nikNotifs[0].data.markdown)).toContain('Second latest admin reply!');

    // 6. Lucas hands off to Yen -> Lucas's notification is dismissed, Yen gets updated single notification
    await handoffSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      targetAdminEmail: 'yen@iliqchuan.com',
      note: 'Please verify shipping address.',
    });
    expect(
      mem.getDoc(`members/admin_lucas/notifications/${created.threadId}_support`)?.dismissed,
    ).toBe(true);
    const yenAfterHandoff = mem.listCollection('members/admin_yen/notifications');
    expect(yenAfterHandoff.length).toBe(1);
    expect(yenAfterHandoff[0].data.dismissed).toBe(false);
    expect(String(yenAfterHandoff[0].data.markdown)).toContain('Lucas Dixon');
    expect(String(yenAfterHandoff[0].data.markdown)).toContain('Please verify shipping address.');
  });

  it('supports silent edits before viewed, tracked editHistory after 10s view receipt, and clientMessageId idempotency', async () => {
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Typo check',
      bodyText: 'Helo world!',
    });

    // Initial message uses schemaVersion 2 with empty editHistory
    const initialMsgPath = `support_threads/${created.threadId}/messages/${created.messageId}`;
    expect(mem.getDoc(initialMsgPath)?.schemaVersion).toBe(SUPPORT_MESSAGE_SCHEMA_VERSION);
    expect(mem.getDoc(initialMsgPath)?.editHistory).toEqual([]);

    // 1. Silent edit BEFORE admin views the message -> updates in-place with NO history entry
    const silentEdit = await editSupportMessageCore(db, memberNik, {
      threadId: created.threadId,
      messageId: created.messageId,
      bodyText: 'Hello world!',
      asRole: 'member',
    });
    expect(silentEdit.trackedEdit).toBe(false);
    expect(silentEdit.editedAt).toBeUndefined();
    expect(mem.getDoc(initialMsgPath)?.bodyText).toBe('Hello world!');
    expect(mem.getDoc(initialMsgPath)?.editHistory).toEqual([]);
    expect(mem.getDoc(initialMsgPath)?.editedAt).toBeUndefined();
    expect(mem.getDoc(`support_threads/${created.threadId}`)?.lastMessagePreview).toBe('Hello world!');

    // 2. Member cannot mark their own message as viewed by recipient
    const selfView = await markSupportMessagesViewedCore(db, memberNik, {
      threadId: created.threadId,
      messageIds: [created.messageId],
      asRole: 'member',
    });
    expect(selfView.markedCount).toBe(0);
    expect(mem.getDoc(initialMsgPath)?.viewedByRecipient).toBeUndefined();

    // 3. Admin views the member's message for >= 10s -> viewedByRecipient recorded
    const adminView = await markSupportMessagesViewedCore(db, adminLucas, {
      threadId: created.threadId,
      messageIds: [created.messageId],
      asRole: 'admin',
    });
    expect(adminView.markedCount).toBe(1);
    const firstViewedAt = (mem.getDoc(initialMsgPath)?.viewedByRecipient as { viewedAt: string })?.viewedAt;
    expect(firstViewedAt).toBeTruthy();

    // Repeat view call is idempotent and preserves firstViewedAt
    const repeatView = await markSupportMessagesViewedCore(db, adminYen, {
      threadId: created.threadId,
      messageIds: [created.messageId],
      asRole: 'admin',
    });
    expect(repeatView.markedCount).toBe(0);
    expect((mem.getDoc(initialMsgPath)?.viewedByRecipient as { viewedAt: string })?.viewedAt).toBe(
      firstViewedAt,
    );

    // 4. Edit AFTER viewed -> trackedEdit = true, prior version recorded in editHistory
    const trackedEdit1 = await editSupportMessageCore(db, memberNik, {
      threadId: created.threadId,
      messageId: created.messageId,
      bodyText: 'Hello world (clarified)!',
      asRole: 'member',
    });
    expect(trackedEdit1.trackedEdit).toBe(true);
    expect(trackedEdit1.editedAt).toBeTruthy();

    const trackedEdit2 = await editSupportMessageCore(db, memberNik, {
      threadId: created.threadId,
      messageId: created.messageId,
      bodyText: 'Hello world (final)!',
      asRole: 'member',
    });
    expect(trackedEdit2.trackedEdit).toBe(true);

    const history = mem.getDoc(initialMsgPath)?.editHistory as Array<{ bodyText: string }>;
    expect(history.length).toBe(2);
    expect(history[0].bodyText).toBe('Hello world!');
    expect(history[1].bodyText).toBe('Hello world (clarified)!');
    expect(mem.getDoc(initialMsgPath)?.bodyText).toBe('Hello world (final)!');

    // 5. Permission checks: admin cannot edit member message; member cannot edit admin message
    await expect(
      editSupportMessageCore(db, adminLucas, {
        threadId: created.threadId,
        messageId: created.messageId,
        bodyText: 'Admin overwrite',
        asRole: 'admin',
      }),
    ).rejects.toThrow(/only edit administrator messages/i);

    // 6. clientMessageId deduplicates retried sends
    const reply1 = await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'On it!',
      sendEmail: false,
      asRole: 'admin',
      clientMessageId: 'client_uuid_123',
    });
    const reply2 = await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'On it!',
      sendEmail: false,
      asRole: 'admin',
      clientMessageId: 'client_uuid_123',
    });
    expect(reply2.messageId).toBe(reply1.messageId);
    expect(mem.listCollection(`support_threads/${created.threadId}/messages`).length).toBe(2);
  });

  it('allows admins to set/clear adminThreadSubject and members to rename requesterSpecifiedSubject independently', async () => {
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Question about videos',
      bodyText: 'Need access to my videos.',
    });

    const threadPath = `support_threads/${created.threadId}`;
    expect(mem.getDoc(threadPath)?.requesterSpecifiedSubject).toBe('Question about videos');
    expect(mem.getDoc(threadPath)?.adminThreadSubject).toBeUndefined();

    // Admin sets internal clarity title without modifying requesterSpecifiedSubject
    const adminRenamed = await updateSupportThreadSubjectCore(db, adminLucas, {
      threadId: created.threadId,
      subject: 'HK10 Vimeo Migration - 13 titles',
      asRole: 'admin',
    });
    expect(adminRenamed.adminThreadSubject).toBe('HK10 Vimeo Migration - 13 titles');
    expect(adminRenamed.requesterSpecifiedSubject).toBe('Question about videos');
    expect(mem.getDoc(threadPath)?.adminThreadSubject).toBe('HK10 Vimeo Migration - 13 titles');
    expect(mem.getDoc(threadPath)?.requesterSpecifiedSubject).toBe('Question about videos');

    // Member updates their own subject without affecting adminThreadSubject
    const memberRenamed = await updateSupportThreadSubjectCore(db, memberNik, {
      threadId: created.threadId,
      subject: 'My Vimeo video library access',
      asRole: 'member',
    });
    expect(memberRenamed.requesterSpecifiedSubject).toBe('My Vimeo video library access');
    expect(memberRenamed.adminThreadSubject).toBe('HK10 Vimeo Migration - 13 titles');
    expect(mem.getDoc(threadPath)?.requesterSpecifiedSubject).toBe('My Vimeo video library access');
    expect(mem.getDoc(threadPath)?.adminThreadSubject).toBe('HK10 Vimeo Migration - 13 titles');

    // Member cannot edit adminThreadSubject
    await expect(
      updateSupportThreadSubjectCore(db, memberNik, {
        threadId: created.threadId,
        subject: 'Spoofed admin title',
        asRole: 'admin',
      }),
    ).rejects.toThrow(/admin privileges/i);

    // Non-requester admin cannot edit requesterSpecifiedSubject in member role
    await expect(
      updateSupportThreadSubjectCore(db, adminLucas, {
        threadId: created.threadId,
        subject: 'Admin overwriting user title',
        asRole: 'member',
      }),
    ).rejects.toThrow(/only the thread requester/i);

    // Admin can clear adminThreadSubject back to empty so UI falls back to requesterSpecifiedSubject
    const cleared = await updateSupportThreadSubjectCore(db, adminLucas, {
      threadId: created.threadId,
      subject: '   ',
      asRole: 'admin',
    });
    expect(cleared.adminThreadSubject).toBeUndefined();
    expect(mem.getDoc(threadPath)?.adminThreadSubject).toBeUndefined();
  });

  it('rejects cross-thread and traversal attachment storage paths on thread creation and replies', async () => {
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Attachment check',
      bodyText: 'Testing attachment scoping',
      attachments: [
        {
          id: 'ok_pending',
          fileName: 'receipt.png',
          contentType: 'image/png',
          sizeBytes: 1024,
          storagePath: 'support/pending/me@nik-orlov.com/123_receipt.png',
        },
        {
          id: 'evil_other_user',
          fileName: 'victim.pdf',
          contentType: 'application/pdf',
          sizeBytes: 1024,
          storagePath: 'support/pending/victim@example.com/secret.pdf',
        },
        {
          id: 'evil_other_thread',
          fileName: 'other.pdf',
          contentType: 'application/pdf',
          sizeBytes: 1024,
          storagePath: 'support/thr_victim/attachments/secret.pdf',
        },
        {
          id: 'evil_traversal',
          fileName: 'trav.png',
          contentType: 'image/png',
          sizeBytes: 1024,
          storagePath: 'support/pending/me@nik-orlov.com/../victim@example.com/a.png',
        },
      ],
    });

    const initialMsg = mem.getDoc(`support_threads/${created.threadId}/messages/${created.messageId}`);
    const initialAtts = initialMsg?.attachments as Array<{ id: string }>;
    expect(initialAtts.map((a) => a.id)).toEqual(['ok_pending']);

    const reply = await replyToSupportThreadCore(db, memberNik, {
      threadId: created.threadId,
      bodyText: 'Adding reply attachment',
      asRole: 'member',
      attachments: [
        {
          id: 'ok_thread',
          fileName: 'screen.png',
          contentType: 'image/png',
          sizeBytes: 512,
          storagePath: `support/${created.threadId}/attachments/456_screen.png`,
        },
        {
          id: 'evil_other_thread_reply',
          fileName: 'stolen.pdf',
          contentType: 'application/pdf',
          sizeBytes: 512,
          storagePath: 'support/thr_other/attachments/stolen.pdf',
        },
      ],
    });
    const replyMsg = mem.getDoc(`support_threads/${created.threadId}/messages/${reply.messageId}`);
    const replyAtts = replyMsg?.attachments as Array<{ id: string }>;
    expect(replyAtts.map((a) => a.id)).toEqual(['ok_thread']);
  });

  it('persists deterministic Message-IDs across admin replies, escapes email HTML, and forwards attachments to /mail', async () => {
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Offering Hands <video> access',
      bodyText: 'Need help with my purchase.',
    });

    const firstReply = await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Hi <me@nik-orlov.com>, price \\$49.99 is fixed & **ready**! <script>alert(1)</script>',
      asRole: 'admin',
      sendEmail: true,
      attachments: [
        {
          id: 'att_pdf_1',
          fileName: 'guide.pdf',
          contentType: 'application/pdf',
          sizeBytes: 2048,
          storagePath: `support/${created.threadId}/attachments/att_pdf_1_guide.pdf`,
        },
      ],
    });

    const threadAfterFirst = mem.getDoc(`support_threads/${created.threadId}`);
    const firstMsgIdHeader = threadAfterFirst?.lastEmailMessageId as string;
    expect(firstMsgIdHeader).toMatch(new RegExp(`^<support\\.${created.threadId}\\.${firstReply.messageId}@`));
    expect(threadAfterFirst?.emailReferences).toEqual([firstMsgIdHeader]);

    const firstMsg = mem.getDoc(`support_threads/${created.threadId}/messages/${firstReply.messageId}`);
    expect(firstMsg?.externalMessageId).toBe(firstMsgIdHeader);

    const firstMail = mem.getDoc(`mail/${firstReply.mailQueueDocId}`);
    const firstHeaders = firstMail?.headers as Record<string, string>;
    expect(firstHeaders['Message-ID']).toBe(firstMsgIdHeader);
    expect(firstMail?.attachments).toEqual([
      {
        fileName: 'guide.pdf',
        contentType: 'application/pdf',
        storagePath: `support/${created.threadId}/attachments/att_pdf_1_guide.pdf`,
        sizeBytes: 2048,
      },
    ]);
    const firstMessagePayload = firstMail?.message as { html: string; text: string };
    expect(firstMessagePayload.html).toContain('&lt;me@nik-orlov.com&gt;');
    expect(firstMessagePayload.html).toContain('price $49.99 is fixed &amp; <strong>ready</strong>!');
    expect(firstMessagePayload.html).not.toContain('<script>');
    expect(firstMessagePayload.html).toContain('guide.pdf');
    expect(firstMessagePayload.text).toContain('price $49.99');

    // Second admin reply chains onto the first reply's Message-ID via In-Reply-To & References
    const secondReply = await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Following up to confirm.',
      asRole: 'admin',
      sendEmail: true,
    });
    const secondMail = mem.getDoc(`mail/${secondReply.mailQueueDocId}`);
    const secondHeaders = secondMail?.headers as Record<string, string>;
    expect(secondHeaders['In-Reply-To']).toBe(firstMsgIdHeader);
    expect(secondHeaders['References']).toBe(firstMsgIdHeader);

    const threadAfterSecond = mem.getDoc(`support_threads/${created.threadId}`);
    expect(threadAfterSecond?.emailReferences).toEqual([
      firstMsgIdHeader,
      secondHeaders['Message-ID'],
    ]);
  });

  it('allows admins to delete an attachment, removes Storage object, and recalculates thread hasAttachments', async () => {
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Remove wrong screenshot',
      bodyText: 'Oops attached wrong image',
      attachments: [
        {
          id: 'att_wrong',
          fileName: 'wrong.png',
          contentType: 'image/png',
          sizeBytes: 500,
          storagePath: 'support/pending/me@nik-orlov.com/123_wrong.png',
        },
      ],
    });

    expect(mem.getDoc(`support_threads/${created.threadId}`)?.hasAttachments).toBe(true);

    const deletedPaths: string[] = [];
    const res = await deleteSupportAttachmentCore(
      db,
      adminLucas,
      {
        threadId: created.threadId,
        messageId: created.messageId,
        attachmentId: 'att_wrong',
      },
      async (p) => {
        deletedPaths.push(p);
      },
    );

    expect(res.success).toBe(true);
    expect(res.hasAttachments).toBe(false);
    expect(deletedPaths).toEqual(['support/pending/me@nik-orlov.com/123_wrong.png']);
    expect(mem.getDoc(`support_threads/${created.threadId}`)?.hasAttachments).toBe(false);
    expect(
      mem.getDoc(`support_threads/${created.threadId}/messages/${created.messageId}`)?.attachments,
    ).toEqual([]);

    const notes = mem.listCollection(`support_threads/${created.threadId}/internal_notes`);
    expect(notes.some((n) => String(n.data.bodyText).includes('removed attachment "wrong.png"'))).toBe(true);
  });

  it('moves threads to Deleted on delete/mark_spam with 30-day purgeAfterAt, clears on reopen, and permanently purges after 30 days', async () => {
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Buy cheap watches',
      bodyText: 'Spam offer with attachment',
      attachments: [
        {
          id: 'att_spam',
          fileName: 'promo.png',
          contentType: 'image/png',
          sizeBytes: 300,
          storagePath: 'support/pending/me@nik-orlov.com/promo.png',
        },
      ],
    });

    // 1. Mark as Spam -> status=deleted, isSpam=true, purgeAfterAt ~30 days out
    const spamRes = await updateSupportThreadStatusCore(db, adminLucas, {
      threadId: created.threadId,
      action: 'mark_spam',
    });
    expect(spamRes.status).toBe(SupportThreadStatus.Deleted);
    const spamDoc = mem.getDoc(`support_threads/${created.threadId}`)!;
    expect(spamDoc.status).toBe(SupportThreadStatus.Deleted);
    expect(spamDoc.isSpam).toBe(true);
    expect(typeof spamDoc.deletedAt).toBe('string');
    expect(typeof spamDoc.purgeAfterAt).toBe('string');
    const diffDays =
      (Date.parse(String(spamDoc.purgeAfterAt)) - Date.parse(String(spamDoc.deletedAt))) /
      (24 * 60 * 60 * 1000);
    expect(Math.round(diffDays)).toBe(30);

    // 2. Reopen restores thread and clears deletedAt, purgeAfterAt, and isSpam
    const reopenRes = await updateSupportThreadStatusCore(db, adminLucas, {
      threadId: created.threadId,
      action: 'reopen',
    });
    expect(reopenRes.status).toBe(SupportThreadStatus.Open);
    const reopenedDoc = mem.getDoc(`support_threads/${created.threadId}`)!;
    expect(reopenedDoc.deletedAt).toBeUndefined();
    expect(reopenedDoc.purgeAfterAt).toBeUndefined();
    expect(reopenedDoc.isSpam).toBeUndefined();

    // 3. Re-mark as spam and test scheduled 30-day purge
    await updateSupportThreadStatusCore(db, adminLucas, {
      threadId: created.threadId,
      action: 'mark_spam',
    });

    const deletedFiles: string[] = [];
    // Before 30 days: thread stays intact
    const earlyPurge = await purgeExpiredDeletedSupportThreadsCore(
      db,
      new Date().toISOString(),
      async (p) => {
        deletedFiles.push(p);
      },
    );
    expect(earlyPurge.purgedThreads).toBe(0);
    expect(mem.getDoc(`support_threads/${created.threadId}`)).toBeDefined();

    // After 30 days: thread, messages, internal notes, and attachments are permanently deleted
    const after31Days = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000).toISOString();
    const finalPurge = await purgeExpiredDeletedSupportThreadsCore(db, after31Days, async (p) => {
      deletedFiles.push(p);
    });
    expect(finalPurge.purgedThreads).toBe(1);
    expect(finalPurge.purgedMessages).toBe(1);
    expect(finalPurge.purgedNotes).toBeGreaterThanOrEqual(3);
    expect(finalPurge.deletedFiles).toBe(1);
    expect(deletedFiles).toEqual(['support/pending/me@nik-orlov.com/promo.png']);
    expect(mem.getDoc(`support_threads/${created.threadId}`)).toBeUndefined();
    expect(mem.listCollection(`support_threads/${created.threadId}/messages`)).toEqual([]);
    expect(mem.listCollection(`support_threads/${created.threadId}/internal_notes`)).toEqual([]);
  });

  it('merges a source thread into a completed target thread, moves messages/notes/attachments, combines email threading, and reopens target', async () => {
    const targetCreated = await createSupportThreadCore(db, memberNik, {
      subject: 'Butterfly Form Vimeo migration',
      bodyText: 'Original request about Butterfly Form.',
      category: SupportCategory.Videos,
    });
    // Simulate email threading metadata on target and mark target Completed
    await db
      .collection('support_threads')
      .doc(targetCreated.threadId)
      .update({
        emailThreadId: 'gmail_thr_target',
        emailThreadIds: ['gmail_thr_target'],
        emailReferences: ['<target-1@example.com>'],
        emailCc: ['cc1@example.com'],
      });
    await claimSupportThreadCore(db, adminLucas, { threadId: targetCreated.threadId });
    await updateSupportThreadStatusCore(db, adminLucas, {
      threadId: targetCreated.threadId,
      action: 'complete',
    });

    const sourceCreated = await createSupportThreadCore(db, memberNik, {
      subject: 'Follow-up receipt for Butterfly Form',
      bodyText: 'Here is my receipt screenshot.',
      category: SupportCategory.Videos,
      attachments: [
        {
          id: 'att_receipt',
          fileName: 'receipt.png',
          contentType: 'image/png',
          sizeBytes: 4200,
          storagePath: 'support/pending/me@nik-orlov.com/receipt.png',
        },
      ],
    });
    await db
      .collection('support_threads')
      .doc(sourceCreated.threadId)
      .update({
        emailThreadId: 'gmail_thr_source',
        emailThreadIds: ['gmail_thr_source'],
        emailReferences: ['<source-1@example.com>'],
        emailCc: ['cc2@example.com'],
      });
    await addSupportInternalNoteCore(db, adminLucas, {
      threadId: sourceCreated.threadId,
      bodyText: 'Internal note on source thread.',
    });

    const copiedFiles: Array<{ from: string; to: string }> = [];
    const mergeRes = await mergeSupportThreadsCore(
      db,
      adminLucas,
      {
        sourceThreadId: sourceCreated.threadId,
        targetThreadId: targetCreated.threadId,
        reopenTargetIfCompleted: true,
      },
      async (from, to) => {
        copiedFiles.push({ from, to });
      },
    );

    expect(mergeRes.success).toBe(true);
    expect(mergeRes.movedMessageCount).toBe(1);
    expect(mergeRes.movedNoteCount).toBe(1);
    // Target had assignee adminLucas, so reopening restores Assigned
    expect(mergeRes.targetStatus).toBe(SupportThreadStatus.Assigned);

    const targetDoc = mem.getDoc(`support_threads/${targetCreated.threadId}`)!;
    expect(targetDoc.status).toBe(SupportThreadStatus.Assigned);
    expect(targetDoc.messageCount).toBe(2);
    expect(targetDoc.hasAttachments).toBe(true);
    expect(targetDoc.mergedFromThreadIds).toContain(sourceCreated.threadId);
    expect(targetDoc.emailThreadIds).toEqual(['gmail_thr_target', 'gmail_thr_source']);
    expect(targetDoc.emailReferences).toEqual(['<target-1@example.com>', '<source-1@example.com>']);
    expect(targetDoc.emailCc).toEqual(['cc1@example.com', 'cc2@example.com']);

    const targetMsgs = mem.listCollection(`support_threads/${targetCreated.threadId}/messages`);
    expect(targetMsgs).toHaveLength(2);
    const movedMsg = targetMsgs.find((m) => m.data.mergedFromThreadId === sourceCreated.threadId);
    expect(movedMsg).toBeDefined();
    expect(copiedFiles).toEqual([
      {
        from: 'support/pending/me@nik-orlov.com/receipt.png',
        to: `support/${targetCreated.threadId}/attachments/receipt.png`,
      },
    ]);

    const sourceDoc = mem.getDoc(`support_threads/${sourceCreated.threadId}`)!;
    expect(sourceDoc.status).toBe(SupportThreadStatus.Deleted);
    expect(sourceDoc.mergedIntoThreadId).toBe(targetCreated.threadId);
    expect(sourceDoc.emailThreadId).toBeUndefined();
    expect(sourceDoc.emailThreadIds).toBeUndefined();
    expect(mem.listCollection(`support_threads/${sourceCreated.threadId}/messages`)).toEqual([]);
  });

  it('splits a support thread via both move_messages and extract_followup modes with cross-links and validation', async () => {
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Video access + Instructor license renewal',
      bodyText: '1) Please grant Butterfly Form video. 2) Also how do I renew my instructor license?',
      category: SupportCategory.Videos,
    });
    const reply = await replyToSupportThreadCore(db, memberNik, {
      threadId: created.threadId,
      bodyText: 'Quick follow-up on the instructor license question: expires next month.',
      asRole: 'member',
    });

    // Cannot move ALL messages out in move_messages mode
    await expect(
      splitSupportThreadCore(db, adminLucas, {
        sourceThreadId: created.threadId,
        mode: 'move_messages',
        newSubject: 'All messages',
        messageIds: [created.messageId, reply.messageId],
      }),
    ).rejects.toThrow(/At least one message must remain/);

    // 1. Split via move_messages (moving just the second message)
    const moveRes = await splitSupportThreadCore(db, adminLucas, {
      sourceThreadId: created.threadId,
      mode: 'move_messages',
      newSubject: 'Instructor license renewal',
      category: SupportCategory.Membership,
      messageIds: [reply.messageId],
      assignToSelf: true,
    });
    expect(moveRes.success).toBe(true);
    expect(moveRes.mode).toBe('move_messages');
    expect(moveRes.movedMessageCount).toBe(1);

    const movedThreadDoc = mem.getDoc(`support_threads/${moveRes.newThreadId}`)!;
    expect(movedThreadDoc.requesterSpecifiedSubject).toBe('Instructor license renewal');
    expect(movedThreadDoc.splitFromThreadId).toBe(created.threadId);
    expect(movedThreadDoc.status).toBe(SupportThreadStatus.Assigned);
    expect(movedThreadDoc.assigneeEmail).toBe(adminLucas.email);
    expect(movedThreadDoc.messageCount).toBe(1);
    expect(mem.listCollection(`support_threads/${created.threadId}/messages`)).toHaveLength(1);
    expect(mem.listCollection(`support_threads/${moveRes.newThreadId}/messages`)).toHaveLength(1);

    // 2. Split the remaining single-message thread via extract_followup
    const extractRes = await splitSupportThreadCore(db, adminLucas, {
      sourceThreadId: created.threadId,
      mode: 'extract_followup',
      newSubject: 'Separate billing follow-up',
      category: SupportCategory.Membership,
      openingText: 'Extracted follow-up regarding billing receipt for membership.',
      assignToSelf: false,
    });
    expect(extractRes.success).toBe(true);
    expect(extractRes.mode).toBe('extract_followup');
    expect(extractRes.movedMessageCount).toBe(1);

    const extractedDoc = mem.getDoc(`support_threads/${extractRes.newThreadId}`)!;
    expect(extractedDoc.status).toBe(SupportThreadStatus.Open);
    expect(extractedDoc.splitFromThreadId).toBe(created.threadId);
    expect(extractedDoc.messageCount).toBe(1);

    const parentDoc = mem.getDoc(`support_threads/${created.threadId}`)!;
    expect(parentDoc.splitChildThreadIds).toEqual([moveRes.newThreadId, extractRes.newThreadId]);
  });

  it('supports multiple email participants: admin updates, participant replies, outbound CC in /mail, and merge/split preservation', async () => {
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Paris workshop group question',
      bodyText: 'Signing up with my training partner.',
      category: SupportCategory.Events,
    });

    // 1. Admin adds a second email participant (rejecting support@ internal address)
    await expect(
      updateSupportThreadParticipantsCore(db, adminLucas, {
        threadId: created.threadId,
        participantEmails: ['support@iliqchuan.com'],
      }),
    ).rejects.toThrow(/internal support address/i);

    const updated = await updateSupportThreadParticipantsCore(db, adminLucas, {
      threadId: created.threadId,
      participantEmails: ['partner@example.com', 'Friend@Example.com'],
    });
    expect(updated.participantEmails).toEqual([
      'me@nik-orlov.com',
      'partner@example.com',
      'friend@example.com',
    ]);

    // 2. Second participant can reply, mark read, and edit their own message
    const partnerCaller: SupportCallerContext = {
      email: 'partner@example.com',
      isAdmin: false,
      memberDocIds: ['member_partner'],
      memberDocId: 'member_partner',
      displayName: 'Partner Practitioner',
    };
    const partnerReply = await replyToSupportThreadCore(db, partnerCaller, {
      threadId: created.threadId,
      bodyText: 'Hi! Confirming I am joining as well.',
      asRole: 'member',
    });
    expect(partnerReply.success).toBe(true);
    const partnerMsg = mem.getDoc(
      `support_threads/${created.threadId}/messages/${partnerReply.messageId}`,
    )!;
    expect(partnerMsg.authorEmail).toBe('partner@example.com');
    expect(partnerMsg.authorName).toBe('Partner Practitioner');

    await expect(
      markSupportThreadReadCore(db, partnerCaller, {
        threadId: created.threadId,
        asRole: 'member',
      }),
    ).resolves.toEqual({ success: true });

    // Partner can edit their own message, but NOT Nik's original message
    await expect(
      editSupportMessageCore(db, partnerCaller, {
        threadId: created.threadId,
        messageId: partnerReply.messageId,
        bodyText: 'Hi! Confirming I am joining for both days.',
        asRole: 'member',
      }),
    ).resolves.toMatchObject({ success: true });
    await expect(
      editSupportMessageCore(db, partnerCaller, {
        threadId: created.threadId,
        messageId: created.messageId,
        bodyText: 'Trying to edit primary requester message',
        asRole: 'member',
      }),
    ).rejects.toThrow(/only edit your own/i);

    // 3. Admin reply queues outbound email to requesterEmail with additional participants in CC
    const adminReply = await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Great, you are both on the list!',
      asRole: 'admin',
      sendEmail: true,
    });
    const mailDoc = mem.getDoc(`mail/${adminReply.mailQueueDocId}`)!;
    expect(mailDoc.to).toBe('me@nik-orlov.com');
    expect(mailDoc.cc).toEqual(['partner@example.com', 'friend@example.com']);

    // 4. Split carries participantEmails onto the new thread
    const splitRes = await splitSupportThreadCore(db, adminLucas, {
      sourceThreadId: created.threadId,
      mode: 'extract_followup',
      newSubject: 'Hotel recommendations for Paris workshop',
      openingText: 'Following up separately on nearby hotels.',
    });
    const splitThreadDoc = mem.getDoc(`support_threads/${splitRes.newThreadId}`)!;
    expect(splitThreadDoc.participantEmails).toEqual([
      'me@nik-orlov.com',
      'partner@example.com',
      'friend@example.com',
    ]);
    expect(splitThreadDoc.emailCc).toEqual(['partner@example.com', 'friend@example.com']);

    // 5. Merging a thread from another email preserves that requester email in target.participantEmails
    const otherGuestThread = await createSupportThreadCore(db, null, {
      subject: 'Same Paris workshop question from another email',
      bodyText: 'Writing from my work email.',
      guestName: 'Nik Work',
      guestEmail: 'nik.work@example.com',
    });
    await mergeSupportThreadsCore(db, adminLucas, {
      sourceThreadId: otherGuestThread.threadId,
      targetThreadId: created.threadId,
    });
    const mergedTarget = mem.getDoc(`support_threads/${created.threadId}`)!;
    expect(mergedTarget.participantEmails).toEqual([
      'me@nik-orlov.com',
      'partner@example.com',
      'friend@example.com',
      'nik.work@example.com',
    ]);
  });

  it('persists per-thread replyByEmail, skips email when switched to portal-only, and blocks enabling email when no email is linked', async () => {
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Email reply toggle test',
      bodyText: 'Initial message.',
    });
    expect(mem.getDoc(`support_threads/${created.threadId}`)?.replyByEmail).toBe(true);

    // 1. Admin switches thread to portal-only
    const disabled = await updateSupportThreadReplyByEmailCore(db, adminLucas, {
      threadId: created.threadId,
      replyByEmail: false,
    });
    expect(disabled).toEqual({
      success: true,
      threadId: created.threadId,
      replyByEmail: false,
    });
    expect(mem.getDoc(`support_threads/${created.threadId}`)?.replyByEmail).toBe(false);

    // Reply without explicit sendEmail respects thread.replyByEmail === false -> no /mail doc
    const portalOnlyReply = await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Portal-only admin response.',
      asRole: 'admin',
    });
    expect(portalOnlyReply.mailQueueDocId).toBeUndefined();

    // 2. Admin toggles back to email + portal -> reply queues /mail
    await updateSupportThreadReplyByEmailCore(db, adminLucas, {
      threadId: created.threadId,
      replyByEmail: true,
    });
    const emailedReply = await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Now emailed as well!',
      asRole: 'admin',
    });
    expect(emailedReply.mailQueueDocId).toBeTruthy();

    // 3. Thread with no linked email address cannot enable replyByEmail
    await db.collection('support_threads').doc(created.threadId).update({
      requesterEmail: '',
      participantEmails: [],
      emailCc: [],
      replyByEmail: false,
    });
    await expect(
      updateSupportThreadReplyByEmailCore(db, adminLucas, {
        threadId: created.threadId,
        replyByEmail: true,
      }),
    ).rejects.toThrow(/no associated email address/i);

    const noEmailReply = await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Cannot email without recipient.',
      asRole: 'admin',
      sendEmail: true,
    });
    expect(noEmailReply.mailQueueDocId).toBeUndefined();
  });

  it('quotes only the requester latest message by default, supports quoting all past messages, and omits quotes when none/false', async () => {
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Video access issue',
      bodyText: 'First message: I bought the Butterfly Form video.',
    });

    // Add an admin middle reply and a newer requester message
    await db
      .collection('support_threads')
      .doc(created.threadId)
      .collection('messages')
      .doc('msg_admin_mid')
      .set({
        threadId: created.threadId,
        schemaVersion: 2,
        authorRole: SupportMessageAuthorRole.Admin,
        authorEmail: adminLucas.email,
        authorName: adminLucas.displayName,
        channel: SupportChannel.InApp,
        bodyText: 'Admin middle message: Could you share your receipt number?',
        attachments: [],
        createdAt: '2098-06-01T12:00:00.000Z',
        editHistory: [],
      });

    await db
      .collection('support_threads')
      .doc(created.threadId)
      .collection('messages')
      .doc('msg_followup')
      .set({
        threadId: created.threadId,
        schemaVersion: 2,
        authorRole: SupportMessageAuthorRole.Member,
        authorEmail: memberNik.email,
        authorName: memberNik.displayName,
        channel: SupportChannel.InApp,
        bodyText: 'Second message: here is my receipt #9988.',
        attachments: [],
        createdAt: '2099-01-01T12:00:00.000Z',
        editHistory: [],
      });

    // 1. Default quotes ONLY the requester's latest message (NOT full history)
    const defaultReply = await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'All set — we granted your access!',
      asRole: 'admin',
      sendEmail: true,
    });
    expect(defaultReply.mailQueueDocId).toBeTruthy();
    const defaultMail = mem.getDoc(`mail/${defaultReply.mailQueueDocId}`) as {
      message?: { html?: string; text?: string };
      metadata?: { emailQuoteMode?: string; quotedMessageCount?: number; includedQuotedLastMessage?: boolean };
    };
    expect(defaultMail.metadata?.emailQuoteMode).toBe('last');
    expect(defaultMail.metadata?.quotedMessageCount).toBe(1);
    expect(defaultMail.metadata?.includedQuotedLastMessage).toBe(true);
    expect(defaultMail.message?.html).toContain('class="gmail_quote"');
    expect(defaultMail.message?.html).toContain('Second message: here is my receipt #9988.');
    expect(defaultMail.message?.html).not.toContain('First message: I bought the Butterfly Form video.');
    expect(defaultMail.message?.html).not.toContain('Admin middle message');
    expect(defaultMail.message?.text).toContain('> Second message: here is my receipt #9988.');
    // In-app chat message itself stores ONLY the admin's reply (never quoted history or email footer)
    const defaultChatMsg = mem.getDoc(
      `support_threads/${created.threadId}/messages/${defaultReply.messageId}`,
    ) as { bodyText?: string };
    expect(defaultChatMsg.bodyText).toBe('All set — we granted your access!');

    // 2. emailQuoteMode: 'all' quotes all prior public messages newest-first
    const allHistoryReply = await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Including full history for reference.',
      asRole: 'admin',
      sendEmail: true,
      emailQuoteMode: 'all',
    });
    expect(allHistoryReply.mailQueueDocId).toBeTruthy();
    const allHistoryMail = mem.getDoc(`mail/${allHistoryReply.mailQueueDocId}`) as {
      message?: { html?: string; text?: string };
      metadata?: { emailQuoteMode?: string; quotedMessageCount?: number };
    };
    expect(allHistoryMail.metadata?.emailQuoteMode).toBe('all');
    expect(allHistoryMail.metadata?.quotedMessageCount).toBeGreaterThanOrEqual(3);
    expect(allHistoryMail.message?.html).toContain('Second message: here is my receipt #9988.');
    expect(allHistoryMail.message?.html).toContain('Admin middle message: Could you share your receipt number?');
    expect(allHistoryMail.message?.html).toContain('First message: I bought the Butterfly Form video.');
    const allHistoryChatMsg = mem.getDoc(
      `support_threads/${created.threadId}/messages/${allHistoryReply.messageId}`,
    ) as { bodyText?: string };
    expect(allHistoryChatMsg.bodyText).toBe('Including full history for reference.');

    // 3. Opting out via emailQuoteMode: 'none' omits all quoted blocks
    const unquotedReply = await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Quick follow-up without quote.',
      asRole: 'admin',
      sendEmail: true,
      emailQuoteMode: 'none',
    });
    expect(unquotedReply.mailQueueDocId).toBeTruthy();
    const unquotedMail = mem.getDoc(`mail/${unquotedReply.mailQueueDocId}`) as {
      message?: { html?: string; text?: string };
      metadata?: { emailQuoteMode?: string; quotedMessageCount?: number; includedQuotedLastMessage?: boolean };
    };
    expect(unquotedMail.metadata?.emailQuoteMode).toBe('none');
    expect(unquotedMail.metadata?.quotedMessageCount).toBe(0);
    expect(unquotedMail.metadata?.includedQuotedLastMessage).toBe(false);
    expect(unquotedMail.message?.html).not.toContain('gmail_quote');
    expect(unquotedMail.message?.text).not.toContain('> Second message');
  });

  it('saves, updates, deletes, and auto-clears admin-only reply drafts on support threads', async () => {
    const created = await createSupportThreadCore(db, memberNik, {
      subject: 'Vimeo video access',
      bodyText: 'Please check my Functions of Basic Exercises video.',
      category: SupportCategory.Videos,
    });

    const draftPath = `support_threads/${created.threadId}/drafts/${SUPPORT_REPLY_DRAFT_DOC_ID}`;
    const threadPath = `support_threads/${created.threadId}`;

    // 1. Save initial assistant-prepared draft
    const firstSave = await saveSupportReplyDraftCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Hi Nik, your Functions of Basic Exercises series is now unlocked!',
      emailQuoteMode: 'last',
      source: 'assistant',
      note: 'Prepared after granting series 485500',
    });
    expect(firstSave.success).toBe(true);
    expect(firstSave.draft.docId).toBe(SUPPORT_REPLY_DRAFT_DOC_ID);
    expect(firstSave.draft.source).toBe('assistant');
    expect(firstSave.draft.note).toBe('Prepared after granting series 485500');
    expect(mem.getDoc(threadPath)?.hasAdminDraft).toBe(true);
    expect(mem.getDoc(draftPath)?.bodyText).toBe(
      'Hi Nik, your Functions of Basic Exercises series is now unlocked!',
    );

    const originalCreatedAt = firstSave.draft.createdAt;

    // 2. Update draft preserves createdAt while updating bodyText, emailQuoteMode, and source
    const updatedSave = await saveSupportReplyDraftCore(db, adminYen, {
      threadId: created.threadId,
      bodyText: 'Hi Nik, both your series are now unlocked — enjoy!',
      emailQuoteMode: 'all',
      source: 'admin',
    });
    expect(updatedSave.draft.createdAt).toBe(originalCreatedAt);
    expect(updatedSave.draft.bodyText).toBe('Hi Nik, both your series are now unlocked — enjoy!');
    expect(updatedSave.draft.emailQuoteMode).toBe('all');
    expect(updatedSave.draft.authorEmail).toBe('yen@iliqchuan.com');
    expect(mem.getDoc(threadPath)?.hasAdminDraft).toBe(true);

    // 3. A follow-up message from the member does NOT erase the admin's saved draft
    await replyToSupportThreadCore(db, memberNik, {
      threadId: created.threadId,
      bodyText: 'Thanks so much!',
      asRole: 'member',
    });
    expect(mem.getDoc(draftPath)?.bodyText).toBe(
      'Hi Nik, both your series are now unlocked — enjoy!',
    );
    expect(mem.getDoc(threadPath)?.hasAdminDraft).toBe(true);

    // 4. Sending an admin reply automatically deletes the saved draft and clears hasAdminDraft
    await replyToSupportThreadCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Hi Nik, both your series are now unlocked — enjoy!',
      asRole: 'admin',
      sendEmail: false,
    });
    expect(mem.getDoc(draftPath)).toBeUndefined();
    expect(mem.getDoc(threadPath)?.hasAdminDraft).toBe(false);

    // 5. Explicitly deleting a saved draft removes the doc and clears hasAdminDraft
    await saveSupportReplyDraftCore(db, adminLucas, {
      threadId: created.threadId,
      bodyText: 'Temporary follow-up draft',
    });
    expect(mem.getDoc(draftPath)).toBeTruthy();
    expect(mem.getDoc(threadPath)?.hasAdminDraft).toBe(true);

    const delRes = await deleteSupportReplyDraftCore(db, adminLucas, {
      threadId: created.threadId,
    });
    expect(delRes.success).toBe(true);
    expect(mem.getDoc(draftPath)).toBeUndefined();
    expect(mem.getDoc(threadPath)?.hasAdminDraft).toBe(false);

    // 6. Blank draft body is rejected
    await expect(
      saveSupportReplyDraftCore(db, adminLucas, {
        threadId: created.threadId,
        bodyText: '   ',
      }),
    ).rejects.toThrow(/between 1 and/i);
  });
});
