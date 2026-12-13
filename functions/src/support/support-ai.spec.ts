import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as admin from 'firebase-admin';
import {
  SUPPORT_AI_MODEL,
  SupportAiClient,
  analyzeSupportThreadWithAiCore,
  getSupportAiSkillCore,
  loadBaseSupportReplySkill,
  saveSupportAiSkillCore,
  scoreMergeCandidate,
  suggestSupportMergeCandidatesCore,
  suggestSupportThreadSplitCore,
} from './support-ai';
import { SupportCallerContext } from './support-actions';
import {
  SUPPORT_MESSAGE_SCHEMA_VERSION,
  SupportCategory,
  SupportChannel,
  SupportMessageAuthorRole,
  SupportThread,
  SupportThreadStatus,
} from '../data-model/support';

type DocData = Record<string, unknown>;

class SimpleMemFirestore {
  readonly docs = new Map<string, DocData>();

  seed(path: string, data: object): void {
    this.docs.set(path, { ...(data as DocData) });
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
        const prev = opts?.merge ? self.docs.get(path) || {} : {};
        self.docs.set(path, { ...prev, ...data });
      },
      collection(sub: string) {
        return self.makeQuery(`${path}/${sub}`, [], null, null);
      },
    };
  }

  private makeQuery(
    collPath: string,
    filters: Array<{ field: string; op: string; value: unknown }>,
    order: { field: string; dir: 'asc' | 'desc' } | null,
    limitCount: number | null,
  ) {
    const self = this;
    return {
      doc(id: string) {
        return self.makeDocRef(`${collPath}/${id}`);
      },
      where(field: string, op: string, value: unknown) {
        return self.makeQuery(collPath, [...filters, { field, op, value }], order, limitCount);
      },
      orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
        return self.makeQuery(collPath, filters, { field, dir }, limitCount);
      },
      limit(n: number) {
        return self.makeQuery(collPath, filters, order, n);
      },
      async get() {
        const prefix = `${collPath}/`;
        let items: Array<{ id: string; data: DocData }> = [];
        for (const [p, data] of self.docs.entries()) {
          if (!p.startsWith(prefix)) continue;
          const rest = p.slice(prefix.length);
          if (rest.includes('/')) continue;
          items.push({ id: rest, data: { ...data } });
        }
        for (const f of filters) {
          items = items.filter((item) => {
            const v = item.data[f.field];
            if (f.op === '==') return v === f.value;
            if (f.op === 'array-contains') return Array.isArray(v) && v.includes(f.value);
            return true;
          });
        }
        if (order) {
          items.sort((a, b) => {
            const av = String(a.data[order.field] ?? '');
            const bv = String(b.data[order.field] ?? '');
            return order.dir === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv);
          });
        }
        if (limitCount !== null) {
          items = items.slice(0, limitCount);
        }
        const docs = items.map((item) => ({
          id: item.id,
          exists: true,
          data: () => ({ ...item.data }),
        }));
        return { empty: docs.length === 0, size: docs.length, docs };
      },
    };
  }

  collection(collPath: string) {
    return this.makeQuery(collPath, [], null, null);
  }

  asFirestore(): admin.firestore.Firestore {
    return this as unknown as admin.firestore.Firestore;
  }
}

const ADMIN_CALLER: SupportCallerContext = {
  email: 'admin@iliqchuan.com',
  isAdmin: true,
  memberDocIds: ['mem_admin'],
  memberDocId: 'mem_admin',
  memberId: 'US001',
  displayName: 'Lucas Admin',
};

const MEMBER_CALLER: SupportCallerContext = {
  email: 'student@example.com',
  isAdmin: false,
  memberDocIds: ['mem_student'],
  memberDocId: 'mem_student',
  displayName: 'Student User',
};

function makeThread(id: string, overrides: Partial<SupportThread> = {}): SupportThread {
  return {
    docId: id,
    requesterSpecifiedSubject: 'Butterfly Form video access',
    status: SupportThreadStatus.Open,
    channel: SupportChannel.Email,
    category: SupportCategory.Videos,
    requesterEmail: 'alice@example.com',
    requesterName: 'Alice Student',
    memberDocId: 'mem_alice',
    memberId: 'US123',
    lastMessagePreview: 'I purchased the Butterfly Form video on Vimeo.',
    lastMessageAt: '2026-12-10T10:00:00.000Z',
    lastMessageRole: SupportMessageAuthorRole.Member,
    messageCount: 1,
    internalNoteCount: 0,
    hasAttachments: false,
    unreadByAdmin: true,
    unreadByMember: false,
    createdAt: '2026-12-10T10:00:00.000Z',
    ...overrides,
  };
}

describe('support-ai (Gemini 4 Hydrogen)', () => {
  let db: SimpleMemFirestore;

  beforeEach(() => {
    db = new SimpleMemFirestore();
    db.seed('members/mem_alice', {
      docId: 'mem_alice',
      memberId: 'US123',
      name: 'Alice Student',
      emails: ['alice@example.com'],
      membershipType: 'Annual',
      currentMembershipExpires: '2027-05-01',
      studentLevel: '3',
    });
    db.seed('members/mem_alice/orders/ord_1', {
      createdOn: '2026-12-09T12:00:00.000Z',
      ilcAppOrderStatus: 'processed',
      summary: 'Butterfly Form Video',
      amountTotal: 4500,
      currency: 'usd',
    });
    db.seed('video_grants/alice@example.com_vid_1', {
      email: 'alice@example.com',
      videoTitle: '21 Form Seminar',
      grantKind: 'migration',
      createdAt: '2026-11-01T00:00:00.000Z',
    });
    db.seed('support_threads/thr_1', makeThread('thr_1'));
    db.seed('support_threads/thr_1/messages/msg_1', {
      docId: 'msg_1',
      threadId: 'thr_1',
      schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
      authorRole: SupportMessageAuthorRole.Member,
      authorEmail: 'alice@example.com',
      authorName: 'Alice Student',
      channel: SupportChannel.Email,
      bodyText: 'Hi! I bought the Butterfly Form video yesterday and cannot see it yet.',
      attachments: [],
      createdAt: '2026-12-10T10:00:00.000Z',
      editHistory: [],
    });
  });

  it('analyzes a support thread with member account context and drafts a response using gemini-4-hydrogen', async () => {
    const generateJson = vi.fn().mockResolvedValue({
      summary: 'Alice is missing VOD access for the Butterfly Form video she purchased.',
      analysisPoints: [
        'Active Annual member (US123), expires 2027-05-01.',
        'Found order ord_1 for Butterfly Form Video ($45 USD), but only 21 Form Seminar is granted.',
      ],
      suggestedActions: ['Grant Butterfly Form video access to alice@example.com'],
      draftReply: 'Hi Alice,\n\nThanks for reaching out! I see your order and have checked your account...',
    });
    const fakeAi: SupportAiClient = { model: SUPPORT_AI_MODEL, generateJson };

    const res = await analyzeSupportThreadWithAiCore(
      db.asFirestore(),
      ADMIN_CALLER,
      { threadId: 'thr_1', customInstructions: 'Mention we just unlocked it.' },
      fakeAi,
    );

    expect(res.success).toBe(true);
    expect(res.model).toBe('gemini-4-hydrogen');
    expect(res.memberContextUsed).toBe(true);
    expect(res.summary).toContain('Butterfly Form');
    expect(res.analysisPoints).toHaveLength(2);
    expect(res.suggestedActions).toHaveLength(1);
    expect(res.draftReply).toContain('Hi Alice');

    // Verify member profile, order, video grant, and custom instructions were included in the prompt
    const callArg = generateJson.mock.calls[0][0];
    expect(callArg.userPrompt).toContain('US123');
    expect(callArg.userPrompt).toContain('Butterfly Form Video');
    expect(callArg.userPrompt).toContain('21 Form Seminar');
    expect(callArg.userPrompt).toContain('Mention we just unlocked it.');
  });

  it('rejects non-admin callers for AI analysis', async () => {
    const fakeAi: SupportAiClient = {
      model: SUPPORT_AI_MODEL,
      generateJson: vi.fn(),
    };
    await expect(
      analyzeSupportThreadWithAiCore(db.asFirestore(), MEMBER_CALLER, { threadId: 'thr_1' }, fakeAi),
    ).rejects.toThrow(/Admin privileges required/);
  });

  it('returns active merge candidates by default, optionally includes recent completed threads, and applies AI ranking when requested', async () => {
    db.seed(
      'support_threads/thr_active_same',
      makeThread('thr_active_same', {
        requesterSpecifiedSubject: 'Re: Butterfly Form video receipt',
        status: SupportThreadStatus.Assigned,
        lastMessageAt: '2026-12-10T09:00:00.000Z',
      }),
    );
    db.seed(
      'support_threads/thr_active_other',
      makeThread('thr_active_other', {
        requesterSpecifiedSubject: 'Membership renewal help',
        requesterEmail: 'bob@example.com',
        requesterName: 'Bob Other',
        memberDocId: 'mem_bob',
        status: SupportThreadStatus.Open,
        lastMessageAt: '2026-12-10T11:00:00.000Z',
      }),
    );
    db.seed(
      'support_threads/thr_completed_recent',
      makeThread('thr_completed_recent', {
        requesterSpecifiedSubject: 'Vimeo Butterfly Form purchase',
        requesterEmail: 'alice.alt@example.com',
        requesterName: 'Alice Student',
        memberDocId: undefined,
        status: SupportThreadStatus.Completed,
        lastMessageAt: '2026-12-09T18:00:00.000Z',
      }),
    );
    db.seed(
      'support_threads/thr_deleted',
      makeThread('thr_deleted', {
        status: SupportThreadStatus.Deleted,
        lastMessageAt: '2026-12-10T12:00:00.000Z',
      }),
    );

    // 1. Default: active only, no AI call
    const fakeAi: SupportAiClient = {
      model: SUPPORT_AI_MODEL,
      generateJson: vi.fn().mockResolvedValue({
        matches: [
          {
            threadId: 'thr_completed_recent',
            confidence: 'high',
            reason: 'Same student following up from an alternate email about Butterfly Form.',
          },
        ],
      }),
    };

    const activeOnly = await suggestSupportMergeCandidatesCore(
      db.asFirestore(),
      ADMIN_CALLER,
      { sourceThreadId: 'thr_1', includeCompleted: false, useAi: false },
      fakeAi,
    );
    expect(activeOnly.usedAi).toBe(false);
    expect(activeOnly.activeCount).toBe(2);
    expect(activeOnly.completedCount).toBe(0);
    expect(activeOnly.candidates.map((c) => c.threadId)).toEqual([
      'thr_active_same',
      'thr_active_other',
    ]);
    expect(activeOnly.candidates[0].matchReasons).toContain('Same requester email');
    expect(fakeAi.generateJson).not.toHaveBeenCalled();

    // 2. Include recent completed + run AI -> AI match floats to top
    const withCompletedAndAi = await suggestSupportMergeCandidatesCore(
      db.asFirestore(),
      ADMIN_CALLER,
      { sourceThreadId: 'thr_1', includeCompleted: true, completedLimit: 20, useAi: true },
      fakeAi,
    );
    expect(withCompletedAndAi.usedAi).toBe(true);
    expect(withCompletedAndAi.model).toBe('gemini-4-hydrogen');
    expect(withCompletedAndAi.completedCount).toBe(1);
    expect(withCompletedAndAi.candidates[0].threadId).toBe('thr_completed_recent');
    expect(withCompletedAndAi.candidates[0].aiRecommended).toBe(true);
    expect(withCompletedAndAi.candidates[0].aiConfidence).toBe('high');
    expect(withCompletedAndAi.candidates[0].aiReason).toContain('alternate email');
  });

  it('suggests split safely and falls back to extract_followup if AI selects all messages', async () => {
    const fakeAi: SupportAiClient = {
      model: SUPPORT_AI_MODEL,
      generateJson: vi.fn().mockResolvedValue({
        suggestedSubject: 'Instructor license renewal',
        suggestedCategory: SupportCategory.Membership,
        suggestedMode: 'move_messages',
        suggestedMessageIds: ['msg_1'], // Only 1 message exists -> must fall back!
        suggestedOpeningText: 'Also wanted to ask how to renew my instructor license.',
        rationale: 'The email asks about both a video grant and instructor license renewal.',
      }),
    };

    const res = await suggestSupportThreadSplitCore(
      db.asFirestore(),
      ADMIN_CALLER,
      { threadId: 'thr_1' },
      fakeAi,
    );

    expect(res.success).toBe(true);
    expect(res.model).toBe('gemini-4-hydrogen');
    expect(res.suggestedMode).toBe('extract_followup');
    expect(res.suggestedMessageIds).toEqual([]);
    expect(res.suggestedSubject).toBe('Instructor license renewal');
    expect(res.suggestedCategory).toBe(SupportCategory.Membership);
    expect(res.suggestedOpeningText).toContain('instructor license');
  });

  it('scores deterministic merge candidates higher for same email/member and similar subject', () => {
    const src = makeThread('s1');
    const strong = scoreMergeCandidate(
      src,
      makeThread('c1', { requesterSpecifiedSubject: 'Butterfly Form Vimeo issue' }),
    );
    const weak = scoreMergeCandidate(
      src,
      makeThread('c2', {
        requesterEmail: 'other@example.com',
        requesterName: 'Other Person',
        memberDocId: 'mem_other',
        requesterSpecifiedSubject: 'Unrelated event question',
        category: SupportCategory.Events,
      }),
    );
    expect(strong.score).toBeGreaterThan(weak.score);
    expect(strong.reasons).toContain('Same requester email');
    expect(strong.reasons).toContain('Similar subject');
  });

  it('loads built-in support-reply-skill.md, saves/reads live Firestore addendum, and injects both into systemInstruction', async () => {
    const baseSkill = loadBaseSupportReplySkill();
    expect(baseSkill).toContain('I Liq Chuan');
    expect(baseSkill).toContain('https://app.iliqchuan.com/videos');

    // Save live admin guidelines via callable core
    const saved = await saveSupportAiSkillCore(db.asFirestore(), ADMIN_CALLER, {
      additionalInstructions: 'Paris Autumn Retreat registration closes October 15.',
    });
    expect(saved.success).toBe(true);
    expect(saved.additionalInstructions).toBe('Paris Autumn Retreat registration closes October 15.');
    expect(saved.updatedByEmail).toBe(ADMIN_CALLER.email);

    // Read back both base skill + live addendum
    const loaded = await getSupportAiSkillCore(db.asFirestore(), ADMIN_CALLER);
    expect(loaded.baseSkillMarkdown).toContain('Vimeo-to-Portal Video Migration');
    expect(loaded.additionalInstructions).toBe(
      'Paris Autumn Retreat registration closes October 15.',
    );

    // Non-admin cannot read or write guidelines
    await expect(getSupportAiSkillCore(db.asFirestore(), MEMBER_CALLER)).rejects.toThrow(
      /Admin privileges required/,
    );
    await expect(
      saveSupportAiSkillCore(db.asFirestore(), MEMBER_CALLER, { additionalInstructions: 'x' }),
    ).rejects.toThrow(/Admin privileges required/);

    // Analyze call places base skill first and appends live Firestore addendum in systemInstruction
    const generateJson = vi.fn().mockResolvedValue({
      summary: 'Summary',
      analysisPoints: ['Point 1'],
      suggestedActions: [],
      draftReply: 'Hi Alice,',
    });
    await analyzeSupportThreadWithAiCore(
      db.asFirestore(),
      ADMIN_CALLER,
      { threadId: 'thr_1' },
      { model: SUPPORT_AI_MODEL, generateJson },
    );
    const sysInstruction: string = generateJson.mock.calls[0][0].systemInstruction;
    const baseIdx = sysInstruction.indexOf('Vimeo-to-Portal Video Migration');
    const liveIdx = sysInstruction.indexOf('Paris Autumn Retreat registration closes October 15.');
    expect(baseIdx).toBeGreaterThan(-1);
    expect(liveIdx).toBeGreaterThan(baseIdx);
  });
});
