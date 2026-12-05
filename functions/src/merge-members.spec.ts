/* merge-members.spec.ts
 *
 * Unit tests for the admin-only `mergeMembers` Cloud Function handler.
 * Verifies authentication, admin ACL enforcement, input validation,
 * field merging, VOD video grant unioning, cross-collection transfers,
 * ACL pre-population ordering, tombstone attribution, and deletion.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as admin from 'firebase-admin';
import { CallableRequest } from 'firebase-functions/v2/https';
import { mergeMembersHandler } from './merge-members';
import {
  MergeChoice,
  MergeFieldKey,
  MergeMembersRequest,
} from './data-model/member-merge';
import { initMember, MembershipType } from './data-model/members';
import { StudentLevel } from './data-model/curriculum';
import { VideoGrantKind } from './data-model/vod';

vi.mock('firebase-admin', () => {
  const firestoreMock = {
    collection: vi.fn(),
    batch: vi.fn(),
  };
  return {
    firestore: vi.fn(() => firestoreMock),
  };
});

interface InMemoryDoc {
  id: string;
  data: Record<string, unknown>;
}

/**
 * Lightweight in-memory Firestore mock supporting collections, subcollections,
 * simple `where` queries (`==` and `array-contains`), batches, and operation logs.
 */
function createMockFirestore(initialDocs: Record<string, Record<string, unknown>> = {}) {
  const store = new Map<string, Record<string, unknown>>();
  const opLog: Array<{ op: string; path: string; data?: Record<string, unknown> }> = [];

  for (const [path, data] of Object.entries(initialDocs)) {
    store.set(path, structuredClone(data));
  }

  function makeSnap(path: string, id: string) {
    const data = store.get(path);
    return {
      id,
      exists: data !== undefined,
      ref: makeDocRef(path, id),
      data: () => (data ? structuredClone(data) : undefined),
    };
  }

  function listCollectionDocs(colPath: string): InMemoryDoc[] {
    const prefix = `${colPath}/`;
    const docs: InMemoryDoc[] = [];
    for (const [path, data] of store.entries()) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      if (!rest.includes('/')) {
        docs.push({ id: rest, data: structuredClone(data) });
      }
    }
    return docs;
  }

  function getNestedField(obj: Record<string, unknown>, path: string): unknown {
    return path.split('.').reduce<unknown>((acc, key) => {
      if (acc && typeof acc === 'object' && key in (acc as Record<string, unknown>)) {
        return (acc as Record<string, unknown>)[key];
      }
      return undefined;
    }, obj);
  }

  function applyDotPathPatch(
    target: Record<string, unknown>,
    patch: Record<string, unknown>,
  ): Record<string, unknown> {
    const out = structuredClone(target);
    for (const [key, value] of Object.entries(patch)) {
      if (!key.includes('.')) {
        out[key] = value;
      } else {
        const parts = key.split('.');
        let cursor = out;
        for (let i = 0; i < parts.length - 1; i++) {
          const part = parts[i];
          if (!cursor[part] || typeof cursor[part] !== 'object') {
            cursor[part] = {};
          }
          cursor = cursor[part] as Record<string, unknown>;
        }
        cursor[parts[parts.length - 1]] = value;
      }
    }
    return out;
  }

  function makeQuery(
    colPath: string,
    filters: Array<{ field: string; op: string; value: unknown }> = [],
  ) {
    return {
      where(field: string, op: string, value: unknown) {
        return makeQuery(colPath, [...filters, { field, op, value }]);
      },
      limit() {
        return makeQuery(colPath, filters);
      },
      async get() {
        const all = listCollectionDocs(colPath).filter((d) =>
          filters.every((f) => {
            const val = getNestedField(d.data, f.field);
            if (f.op === '==') return val === f.value;
            if (f.op === 'array-contains') {
              return Array.isArray(val) && val.includes(f.value);
            }
            return true;
          }),
        );
        const docs = all.map((d) => makeSnap(`${colPath}/${d.id}`, d.id));
        return {
          empty: docs.length === 0,
          size: docs.length,
          docs,
        };
      },
    };
  }

  function makeCollectionRef(colPath: string) {
    const q = makeQuery(colPath);
    return {
      doc(id: string) {
        return makeDocRef(`${colPath}/${id}`, id);
      },
      where: q.where,
      limit: q.limit,
      get: q.get,
    };
  }

  function applyWrite(
    op: 'set' | 'update' | 'delete',
    path: string,
    data?: Record<string, unknown>,
    opts?: { merge?: boolean },
  ) {
    opLog.push({ op, path, data: data ? structuredClone(data) : undefined });
    if (op === 'delete') {
      store.delete(path);
      return;
    }
    const existing = store.get(path) ?? {};
    const next =
      op === 'update' && data
        ? applyDotPathPatch(existing, data)
        : opts?.merge
          ? { ...existing, ...data }
          : { ...data };
    store.set(path, next);
  }

  function makeDocRef(path: string, id: string) {
    return {
      id,
      path,
      collection(sub: string) {
        return makeCollectionRef(`${path}/${sub}`);
      },
      async get() {
        return makeSnap(path, id);
      },
      async set(data: Record<string, unknown>, opts?: { merge?: boolean }) {
        applyWrite('set', path, data, opts);
      },
      async update(data: Record<string, unknown>) {
        applyWrite('update', path, data);
      },
      async delete() {
        applyWrite('delete', path);
      },
    };
  }

  const db = {
    collection(colPath: string) {
      return makeCollectionRef(colPath);
    },
    batch() {
      const queued: Array<() => void> = [];
      return {
        set(ref: { path: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) {
          queued.push(() => applyWrite('set', ref.path, data, opts));
        },
        update(ref: { path: string }, data: Record<string, unknown>) {
          queued.push(() => applyWrite('update', ref.path, data));
        },
        delete(ref: { path: string }) {
          queued.push(() => applyWrite('delete', ref.path));
        },
        async commit() {
          for (const fn of queued) fn();
        },
      };
    },
  };

  return {
    db: db as unknown as admin.firestore.Firestore,
    store,
    opLog,
  };
}

function makeRequest(
  data: Partial<MergeMembersRequest>,
  auth: { uid?: string; email?: string; email_verified?: boolean } | null = {
    uid: 'admin-uid',
    email: 'admin@example.com',
    email_verified: true,
  },
): CallableRequest<MergeMembersRequest> {
  return {
    data: data as MergeMembersRequest,
    auth: auth
      ? {
          uid: auth.uid ?? 'uid-1',
          token: {
            email: auth.email,
            email_verified: auth.email_verified,
          },
        }
      : undefined,
  } as unknown as CallableRequest<MergeMembersRequest>;
}

describe('mergeMembersHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects unauthenticated requests', async () => {
    const { db } = createMockFirestore();
    vi.spyOn(admin, 'firestore').mockReturnValue(db);

    await expect(
      mergeMembersHandler(
        makeRequest({ keepMemberDocId: 'm1', removeMemberDocId: 'm2' }, null),
        db,
      ),
    ).rejects.toThrow('authenticated with a verified email');
  });

  it('rejects unverified email tokens', async () => {
    const { db } = createMockFirestore({
      'acl/admin@example.com': { isAdmin: true, memberDocIds: ['adminDoc'] },
    });
    vi.spyOn(admin, 'firestore').mockReturnValue(db);

    await expect(
      mergeMembersHandler(
        makeRequest(
          { keepMemberDocId: 'm1', removeMemberDocId: 'm2' },
          { uid: 'u1', email: 'admin@example.com', email_verified: false },
        ),
        db,
      ),
    ).rejects.toThrow('authenticated with a verified email');
  });

  it('rejects non-admin callers based on /acl/{email}', async () => {
    const { db } = createMockFirestore({
      'acl/user@example.com': { isAdmin: false, memberDocIds: ['m1'] },
    });
    vi.spyOn(admin, 'firestore').mockReturnValue(db);

    await expect(
      mergeMembersHandler(
        makeRequest(
          { keepMemberDocId: 'm1', removeMemberDocId: 'm2' },
          { uid: 'u1', email: 'user@example.com', email_verified: true },
        ),
        db,
      ),
    ).rejects.toThrow('permission');
  });

  it('validates docIds and prevents merging a member into themselves', async () => {
    const { db } = createMockFirestore({
      'acl/admin@example.com': { isAdmin: true, memberDocIds: ['adminDoc'] },
      'members/adminDoc': { ...initMember(), name: 'Admin', emails: ['admin@example.com'] },
    });
    vi.spyOn(admin, 'firestore').mockReturnValue(db);

    await expect(
      mergeMembersHandler(
        makeRequest({ keepMemberDocId: 'm1', removeMemberDocId: 'm1' }),
        db,
      ),
    ).rejects.toThrow('Cannot merge a member with themselves');

    await expect(
      mergeMembersHandler(
        makeRequest({ keepMemberDocId: 'bad/id', removeMemberDocId: 'm2' }),
        db,
      ),
    ).rejects.toThrow('not a valid document ID');
  });

  it('merges member fields, unions videos, transfers linked records, updates ACLs first, and deletes source', async () => {
    const keepMember = {
      ...initMember(),
      name: 'Alice Keep',
      memberId: 'US101',
      city: '',
      studentLevel: StudentLevel.Level2,
      membershipType: MembershipType.Annual,
      currentMembershipExpires: '2026-06-01',
      emails: ['alice.keep@example.com'],
      tags: ['founding'],
      gradingDocIds: ['g1'],
      notes: 'Keep note',
    };
    const removeMember = {
      ...initMember(),
      name: 'Alice Duplicate',
      memberId: 'US202',
      city: 'Paris',
      studentLevel: StudentLevel.Level5,
      membershipType: MembershipType.Annual,
      currentMembershipExpires: '2027-06-01',
      emails: ['alice.dup@example.com'],
      tags: ['paris'],
      gradingDocIds: ['g2'],
      notes: 'Dup note',
    };

    const { db, store, opLog } = createMockFirestore({
      'acl/admin@example.com': { isAdmin: true, memberDocIds: ['adminDoc'] },
      'members/adminDoc': { ...initMember(), name: 'HQ Admin', emails: ['admin@example.com'] },
      'members/m-keep': keepMember,
      'members/m-rem': removeMember,
      // Keep has vid1 (expiring) & vid2
      'members/m-keep/videoGrants/vid1': {
        docId: 'vid1',
        videoId: 'vid1',
        memberDocId: 'm-keep',
        memberEmail: 'alice.keep@example.com',
        grantKind: VideoGrantKind.AdminGrant,
        grantedAt: '2025-01-01T00:00:00Z',
        expiresAt: '2026-12-01T00:00:00Z',
      },
      'members/m-keep/videoGrants/vid2': {
        docId: 'vid2',
        videoId: 'vid2',
        memberDocId: 'm-keep',
        memberEmail: 'alice.keep@example.com',
        grantKind: VideoGrantKind.StripePurchase,
        grantedAt: '2025-02-01T00:00:00Z',
      },
      // Remove has vid1 (permanent — should win!) & vid3 (new — should be added!)
      'members/m-rem/videoGrants/vid1': {
        docId: 'vid1',
        videoId: 'vid1',
        memberDocId: 'm-rem',
        memberEmail: 'alice.dup@example.com',
        grantKind: VideoGrantKind.StripePurchase,
        grantedAt: '2025-03-01T00:00:00Z',
      },
      'members/m-rem/videoGrants/vid3': {
        docId: 'vid3',
        videoId: 'vid3',
        memberDocId: 'm-rem',
        memberEmail: 'alice.dup@example.com',
        grantKind: VideoGrantKind.AdminGrant,
        grantedAt: '2025-04-01T00:00:00Z',
      },
      'video_grants/m-rem_vid3': {
        docId: 'vid3',
        videoId: 'vid3',
        memberDocId: 'm-rem',
        memberEmail: 'alice.dup@example.com',
        grantKind: VideoGrantKind.AdminGrant,
        grantedAt: '2025-04-01T00:00:00Z',
      },
      // Grading owned by removed member
      'gradings/g2': {
        studentMemberDocId: 'm-rem',
        studentMemberId: 'US202',
        studentName: 'Alice Duplicate',
      },
      // Event registration on removed member
      'members/m-rem/registrations/reg1': {
        docId: 'reg1',
        eventDocId: 'evt1',
        memberDocId: 'm-rem',
        memberId: 'US202',
      },
      'events/evt1/registrations/reg1': {
        docId: 'reg1',
        eventDocId: 'evt1',
        memberDocId: 'm-rem',
        memberId: 'US202',
      },
      // School owned by removed member
      'schools/sch1': {
        schoolName: 'Paris ILC',
        ownerMemberDocId: 'm-rem',
      },
      // Event managed by removed member
      'events/evt2': {
        title: 'Workshop',
        ownerDocId: 'other',
        managerDocIds: ['m-rem', 'other2'],
      },
      // Member subcollection order & global Stripe order on removed member
      'members/m-rem/orders/ord1': {
        orderDocId: 'ord1',
        memberDocId: 'm-rem',
        memberId: 'US202',
        description: 'Annual Membership',
      },
      'orders/ord1': {
        ilcAppOrderKind: 'stripe',
        clientReferenceId: 'm-rem',
        metadata: { memberDocId: 'm-rem', memberId: 'US202' },
        lastUpdated: '2025-05-01T10:00:00Z',
      },
    });
    vi.spyOn(admin, 'firestore').mockReturnValue(db);

    const res = await mergeMembersHandler(
      makeRequest({
        keepMemberDocId: 'm-keep',
        removeMemberDocId: 'm-rem',
        choices: {
          [MergeFieldKey.Name]: MergeChoice.Keep,
          [MergeFieldKey.MemberId]: MergeChoice.Keep,
        },
        primaryEmail: 'alice.keep@example.com',
      }),
      db,
    );

    expect(res.success).toBe(true);
    expect(res.keptMemberDocId).toBe('m-keep');
    expect(res.removedMemberDocId).toBe('m-rem');
    expect(res.stats.videoGrantsTotal).toBe(3); // vid1 + vid2 + vid3
    expect(res.stats.videoGrantsTransferred).toBe(2); // vid1 upgraded + vid3 added
    expect(res.stats.gradingsTransferred).toBe(1);
    expect(res.stats.registrationsTransferred).toBe(1);
    expect(res.stats.ordersTransferred).toBe(1);
    expect(res.stats.globalOrdersUpdated).toBe(1);
    expect(res.stats.schoolsUpdated).toBe(1);
    expect(res.stats.eventsUpdated).toBe(1);

    // Verify merged member document
    const keptDoc = store.get('members/m-keep');
    expect(keptDoc).toBeDefined();
    expect(keptDoc?.['name']).toBe('Alice Keep');
    expect(keptDoc?.['city']).toBe('Paris'); // auto-filled from empty
    expect(keptDoc?.['studentLevel']).toBe(StudentLevel.Level5); // higher level default
    expect(keptDoc?.['currentMembershipExpires']).toBe('2027-06-01'); // later date default
    expect(keptDoc?.['emails']).toEqual(['alice.keep@example.com', 'alice.dup@example.com']);
    expect(keptDoc?.['tags']).toEqual(['founding', 'paris']);
    expect(keptDoc?.['gradingDocIds']).toEqual(['g1', 'g2']);
    expect(String(keptDoc?.['notes'])).toContain('Keep note');
    expect(String(keptDoc?.['notes'])).toContain('Dup note');

    // Verify video grant union
    expect(store.get('members/m-keep/videoGrants/vid1')?.['expiresAt']).toBeUndefined();
    expect(store.get('members/m-keep/videoGrants/vid1')?.['grantKind']).toBe(
      VideoGrantKind.StripePurchase,
    );
    expect(store.get('members/m-keep/videoGrants/vid2')).toBeDefined();
    expect(store.get('members/m-keep/videoGrants/vid3')?.['memberDocId']).toBe('m-keep');
    expect(store.get('video_grants/m-keep_vid3')?.['memberDocId']).toBe('m-keep');
    expect(store.get('members/m-rem/videoGrants/vid3')).toBeUndefined();
    expect(store.get('video_grants/m-rem_vid3')).toBeUndefined();

    // Verify cross-collection transfers
    expect(store.get('gradings/g2')?.['studentMemberDocId']).toBe('m-keep');
    expect(store.get('gradings/g2')?.['studentMemberId']).toBe('US101');
    expect(store.get('members/m-keep/registrations/reg1')?.['memberDocId']).toBe('m-keep');
    expect(store.get('events/evt1/registrations/reg1')?.['memberDocId']).toBe('m-keep');
    expect(store.get('schools/sch1')?.['ownerMemberDocId']).toBe('m-keep');
    expect(store.get('events/evt2')?.['managerDocIds']).toEqual(['m-keep', 'other2']);

    // Verify member subcollection order transferred & global order re-pointed without altering lastUpdated
    expect(store.get('members/m-keep/orders/ord1')?.['memberDocId']).toBe('m-keep');
    expect(store.get('members/m-keep/orders/ord1')?.['memberId']).toBe('US101');
    expect(store.get('members/m-rem/orders/ord1')).toBeUndefined();
    const globalOrder = store.get('orders/ord1');
    expect(globalOrder?.['clientReferenceId']).toBe('m-keep');
    expect((globalOrder?.['metadata'] as Record<string, unknown>)?.['memberDocId']).toBe('m-keep');
    expect((globalOrder?.['metadata'] as Record<string, unknown>)?.['memberId']).toBe('US101');
    expect(globalOrder?.['lastUpdated']).toBe('2025-05-01T10:00:00Z');

    // Verify removed member deleted and tombstone recorded
    expect(store.get('members/m-rem')).toBeUndefined();
    expect(store.get('system/deletions/members/m-rem')?.['deletedBy']).toBe('admin@example.com');
    expect(store.get('system/deletions/members/m-rem')?.['mergedIntoMemberDocId']).toBe('m-keep');

    // Verify ACL update happened BEFORE deleting members/m-rem
    const aclSetIdx = opLog.findIndex(
      (e) => e.op === 'set' && e.path === 'acl/alice.dup@example.com',
    );
    const deleteMemberIdx = opLog.findIndex(
      (e) => e.op === 'delete' && e.path === 'members/m-rem',
    );
    expect(aclSetIdx).toBeGreaterThanOrEqual(0);
    expect(deleteMemberIdx).toBeGreaterThan(aclSetIdx);
  });

  it('updates both primary and co-instructor references in multi-instructor videos and deduplicates', async () => {
    const keepMember = {
      ...initMember(),
      docId: 'm-keep',
      memberId: 'US101',
      instructorId: '10',
      name: 'Alice Keep',
      emails: ['alice.keep@example.com'],
    };
    const remMember = {
      ...initMember(),
      docId: 'm-rem',
      memberId: 'US202',
      instructorId: '99',
      name: 'Alice Dup',
      emails: ['alice.dup@example.com'],
    };

    const { db, store } = createMockFirestore({
      'acl/admin@example.com': { isAdmin: true, memberDocIds: ['adminDoc'] },
      'members/adminDoc': { ...initMember(), name: 'HQ Admin', emails: ['admin@example.com'] },
      'members/m-keep': keepMember as unknown as Record<string, unknown>,
      'members/m-rem': remMember as unknown as Record<string, unknown>,
      // Co-taught video where removed member is the secondary instructor
      'videos/v-cotaught': {
        title: 'Co-Taught Workshop',
        instructorDocId: 'm-other',
        instructorId: '3',
        instructorName: 'Hsin Chin',
        instructorDocIds: ['m-other', 'm-rem'],
        instructors: [
          { memberDocId: 'm-other', instructorId: '3', name: 'Hsin Chin' },
          { memberDocId: 'm-rem', instructorId: '99', name: 'Alice Dup' },
        ],
      },
      // Video where BOTH kept and removed duplicate were credited (should deduplicate)
      'videos/v-both': {
        title: 'Duplicate Credited Video',
        instructorDocId: 'm-rem',
        instructorId: '99',
        instructorName: 'Alice Dup',
        instructorDocIds: ['m-rem', 'm-keep'],
        instructors: [
          { memberDocId: 'm-rem', instructorId: '99', name: 'Alice Dup' },
          { memberDocId: 'm-keep', instructorId: '10', name: 'Alice Keep' },
        ],
      },
    });
    vi.spyOn(admin, 'firestore').mockReturnValue(db);

    const res = await mergeMembersHandler(
      makeRequest({
        keepMemberDocId: 'm-keep',
        removeMemberDocId: 'm-rem',
      }),
      db,
    );

    expect(res.success).toBe(true);
    expect(res.stats.videosUpdated).toBe(2);

    const cotaught = store.get('videos/v-cotaught');
    expect(cotaught?.['instructorDocId']).toBe('m-other');
    expect(cotaught?.['instructorName']).toBe('Hsin Chin');
    expect(cotaught?.['instructorDocIds']).toEqual(['m-other', 'm-keep']);
    expect(cotaught?.['instructors']).toEqual([
      { memberDocId: 'm-other', instructorId: '3', name: 'Hsin Chin' },
      { memberDocId: 'm-keep', instructorId: '10', name: 'Alice Keep' },
    ]);

    const both = store.get('videos/v-both');
    expect(both?.['instructorDocId']).toBe('m-keep');
    expect(both?.['instructorId']).toBe('10');
    expect(both?.['instructorName']).toBe('Alice Keep');
    expect(both?.['instructorDocIds']).toEqual(['m-keep']);
    expect(both?.['instructors']).toEqual([
      { memberDocId: 'm-keep', instructorId: '10', name: 'Alice Keep' },
    ]);
  });
});
