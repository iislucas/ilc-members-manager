/* school-chat-actions.spec.ts
 *
 * Unit tests for 3-level School Chat Cloud Function core handlers:
 * - School opt-in & default channel seeding (#class-updates, #general)
 * - Creating threads/topics, renaming topics, and posting replies with optional replyTo/quotedText
 * - Role enforcement (managers_only vs everyone, private student DMs)
 * - Retrospective editing, soft-deletion, and multi-emoji transactional reactions
 * - Per-channel notification subscriptions, live per-thread notifications, and mark-read dismissal
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as admin from 'firebase-admin';
import { CallableRequest } from 'firebase-functions/v2/https';
import {
  createSchoolChatThreadCore,
  deleteSchoolChatMessageCore,
  editSchoolChatMessageCore,
  ensureSchoolStudentDmCore,
  markSchoolChatReadCore,
  onSchoolChatMessageCreatedCore,
  purgeExpiredDeletedSchoolChatMessagesCore,
  restoreSchoolChatMessageCore,
  saveSchoolChatChannelCore,
  sendSchoolChatMessageCore,
  setSchoolChatEnabledCore,
  toggleSchoolChatReactionCore,
  updateSchoolChatSubscriptionCore,
  updateSchoolChatThreadTitleCore,
} from './school-chat-actions';
import {
  DELETED_VAULT_DOC_ID,
  DELETED_VAULT_SUBCOLLECTION,
  SchoolChatChannelKind,
  SchoolChatPostingPolicy,
  buildSchoolChatNotificationDocId,
  buildThreadReadKey,
} from '../data-model/school-chat';
import { NotificationKind } from '../data-model/notifications';

vi.mock('../send-push', () => ({
  sendWebPushForNotification: vi.fn().mockResolvedValue(1),
}));

import { sendWebPushForNotification } from '../send-push';

function createMockFirestore(initialDocs: Record<string, Record<string, unknown>> = {}) {
  const store = new Map<string, Record<string, unknown>>();
  let autoIdCounter = 1;

  for (const [path, data] of Object.entries(initialDocs)) {
    store.set(path, structuredClone(data));
  }

  function applySpecialValues(
    existing: Record<string, unknown>,
    incoming: Record<string, unknown>,
  ): Record<string, unknown> {
    const out = structuredClone(existing);
    for (const [k, v] of Object.entries(incoming)) {
      if (v && typeof v === 'object' && 'operand' in (v as Record<string, unknown>)) {
        const operand = Number((v as Record<string, unknown>)['operand'] ?? 0);
        out[k] = Number(out[k] ?? 0) + operand;
      } else if (v && typeof v === 'object' && '_methodName' in (v as Record<string, unknown>)) {
        const method = (v as Record<string, unknown>)['_methodName'];
        if (method === 'FieldValue.increment') {
          const operand = Number((v as Record<string, unknown>)['_operand'] ?? 0);
          out[k] = Number(out[k] ?? 0) + operand;
        } else if (method === 'FieldValue.serverTimestamp') {
          out[k] = new Date().toISOString();
        } else if (method === 'FieldValue.delete') {
          delete out[k];
        } else {
          out[k] = v;
        }
      } else if (
        v &&
        typeof v === 'object' &&
        v.constructor?.name === 'DeleteTransform'
      ) {
        delete out[k];
      } else if (
        v &&
        typeof v === 'object' &&
        v.constructor?.name === 'ServerTimestampTransform'
      ) {
        out[k] = new Date().toISOString();
      } else if (
        v &&
        typeof v === 'object' &&
        !Array.isArray(v) &&
        out[k] &&
        typeof out[k] === 'object' &&
        !Array.isArray(out[k])
      ) {
        out[k] = { ...(out[k] as Record<string, unknown>), ...(v as Record<string, unknown>) };
      } else {
        out[k] = structuredClone(v);
      }
    }
    return out;
  }

  function listCollectionDocs(colPath: string) {
    const prefix = `${colPath}/`;
    const docs: Array<{ id: string; path: string; data: Record<string, unknown> }> = [];
    for (const [path, data] of store.entries()) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      if (!rest.includes('/')) {
        docs.push({ id: rest, path, data: structuredClone(data) });
      }
    }
    return docs;
  }

  function listCollectionGroupDocs(groupName: string) {
    const docs: Array<{ id: string; path: string; data: Record<string, unknown> }> = [];
    for (const [path, data] of store.entries()) {
      const parts = path.split('/');
      if (parts.length >= 2 && parts[parts.length - 2] === groupName) {
        docs.push({ id: parts[parts.length - 1], path, data: structuredClone(data) });
      }
    }
    return docs;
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

  function makeQuery(
    source: { kind: 'collection'; colPath: string } | { kind: 'group'; groupName: string },
    filters: Array<{ field: string; op: string; value: unknown }> = [],
    maxLimit?: number,
  ) {
    return {
      where(field: string, op: string, value: unknown) {
        return makeQuery(source, [...filters, { field, op, value }], maxLimit);
      },
      limit(n: number) {
        return makeQuery(source, filters, n);
      },
      async get() {
        const rawDocs =
          source.kind === 'collection'
            ? listCollectionDocs(source.colPath)
            : listCollectionGroupDocs(source.groupName);
        let matched = rawDocs.filter((d) =>
          filters.every((f) => {
            const val = d.data[f.field];
            if (f.op === '==') return val === f.value;
            if (f.op === '<=') return typeof val === 'string' && typeof f.value === 'string' && val <= f.value;
            if (f.op === 'array-contains') return Array.isArray(val) && val.includes(f.value);
            return true;
          }),
        );
        if (typeof maxLimit === 'number') {
          matched = matched.slice(0, maxLimit);
        }
        const docs = matched.map((d) => makeSnap(d.path, d.id));
        return { empty: docs.length === 0, size: docs.length, docs };
      },
    };
  }

  function applyWrite(
    op: 'set' | 'update' | 'delete',
    path: string,
    data?: Record<string, unknown>,
    opts?: { merge?: boolean },
  ) {
    if (op === 'delete') {
      store.delete(path);
      return;
    }
    const existing = store.get(path) ?? {};
    if (op === 'set' && !opts?.merge) {
      store.set(path, applySpecialValues({}, data || {}));
    } else {
      store.set(path, applySpecialValues(existing, data || {}));
    }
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

  function makeCollectionRef(colPath: string) {
    const q = makeQuery({ kind: 'collection', colPath });
    return {
      doc(id?: string) {
        const docId = id || `auto_${autoIdCounter++}`;
        return makeDocRef(`${colPath}/${docId}`, docId);
      },
      where: q.where,
      limit: q.limit,
      get: q.get,
    };
  }

  const db = {
    collection(colPath: string) {
      return makeCollectionRef(colPath);
    },
    collectionGroup(groupName: string) {
      return makeQuery({ kind: 'group', groupName });
    },
    batch() {
      const ops: Array<() => void> = [];
      return {
        set(ref: { path: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) {
          ops.push(() => applyWrite('set', ref.path, data, opts));
        },
        update(ref: { path: string }, data: Record<string, unknown>) {
          ops.push(() => applyWrite('update', ref.path, data));
        },
        delete(ref: { path: string }) {
          ops.push(() => applyWrite('delete', ref.path));
        },
        async commit() {
          for (const fn of ops) fn();
        },
      };
    },
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        async get(ref: { get: () => Promise<unknown> }) {
          return ref.get();
        },
        update(ref: { path: string }, data: Record<string, unknown>) {
          applyWrite('update', ref.path, data);
        },
        set(ref: { path: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) {
          applyWrite('set', ref.path, data, opts);
        },
      };
      return fn(tx);
    },
  };

  return { db: db as unknown as admin.firestore.Firestore, store };
}

function makeAuth(email: string): CallableRequest['auth'] {
  return {
    uid: `uid_${email}`,
    token: {
      email,
      email_verified: true,
    },
  } as unknown as CallableRequest['auth'];
}

function seedBaseSchoolFixture() {
  return createMockFirestore({
    'schools/sch_paris': {
      schoolId: 'FR_PARIS',
      schoolName: 'Paris ILC',
      ownerInstructorId: '15',
      ownerMemberDocId: 'm_mgr',
      managerInstructorIds: [],
      chatEnabled: false,
    },
    'acl/manager@example.com': {
      isAdmin: false,
      memberDocIds: ['m_mgr'],
      instructorIds: ['15'],
      schoolDocIds: ['sch_paris'],
    },
    'acl/alice@example.com': {
      isAdmin: false,
      memberDocIds: ['m_alice'],
      instructorIds: [],
      schoolDocIds: [],
    },
    'acl/bob@example.com': {
      isAdmin: false,
      memberDocIds: ['m_bob'],
      instructorIds: [],
      schoolDocIds: [],
    },
    'acl/outsider@example.com': {
      isAdmin: false,
      memberDocIds: ['m_out'],
      instructorIds: [],
      schoolDocIds: [],
    },
    'members/m_mgr': {
      name: 'Lucas Manager',
      instructorId: '15',
      primarySchoolId: 'FR_PARIS',
      primarySchoolDocId: 'sch_paris',
    },
    'members/m_alice': {
      name: 'Alice Student',
      memberId: 'FR101',
      primarySchoolId: 'FR_PARIS',
      primarySchoolDocId: 'sch_paris',
    },
    'members/m_bob': {
      name: 'Bob Student',
      memberId: 'FR102',
      primarySchoolId: 'FR_PARIS',
      primarySchoolDocId: 'sch_paris',
    },
    'members/m_out': {
      name: 'Outsider',
      memberId: 'US999',
      primarySchoolId: 'US_NY',
      primarySchoolDocId: 'sch_ny',
    },
    'schools/sch_paris/members/m_alice': { name: 'Alice Student' },
    'schools/sch_paris/members/m_bob': { name: 'Bob Student' },
  });
}

describe('School Chat 3-level Cloud Function handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('enables School Chat for managers, seeds default channels, and rejects students', async () => {
    const { db, store } = seedBaseSchoolFixture();

    await expect(
      setSchoolChatEnabledCore(db, makeAuth('alice@example.com'), {
        schoolDocId: 'sch_paris',
        enabled: true,
      }),
    ).rejects.toThrow('Only school owners, managers, or HQ admins');

    const res = await setSchoolChatEnabledCore(db, makeAuth('manager@example.com'), {
      schoolDocId: 'sch_paris',
      enabled: true,
    });
    expect(res.success).toBe(true);
    expect(res.chatEnabled).toBe(true);
    expect(res.seededChannelIds).toEqual(['class-updates', 'general']);
    expect(store.get('schools/sch_paris')?.['chatEnabled']).toBe(true);
    expect(store.get('schools/sch_paris/chat_channels/class-updates')?.['postingPolicy']).toBe(
      SchoolChatPostingPolicy.ManagersOnly,
    );
    expect(store.get('schools/sch_paris/chat_channels/general')?.['postingPolicy']).toBe(
      SchoolChatPostingPolicy.Everyone,
    );
  });

  it('creates threads with live per-thread notifications, respects mutes, and dismisses on read', async () => {
    const { db, store } = seedBaseSchoolFixture();
    await setSchoolChatEnabledCore(db, makeAuth('manager@example.com'), {
      schoolDocId: 'sch_paris',
      enabled: true,
    });

    // Outsider cannot create thread in #general
    await expect(
      createSchoolChatThreadCore(db, makeAuth('outsider@example.com'), {
        schoolDocId: 'sch_paris',
        channelId: 'general',
        title: 'Hello',
        bodyText: 'Hello!',
      }),
    ).rejects.toThrow('must belong to this school');

    // Student cannot create thread in managers_only #class-updates
    await expect(
      createSchoolChatThreadCore(db, makeAuth('alice@example.com'), {
        schoolDocId: 'sch_paris',
        channelId: 'class-updates',
        bodyText: 'Can I post here?',
      }),
    ).rejects.toThrow('Only school instructors and managers can post');

    // Bob mutes #class-updates
    await updateSchoolChatSubscriptionCore(db, makeAuth('bob@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'class-updates',
      subscribed: false,
    });

    // Manager starts a new topic in #class-updates -> Alice notified & pushed; Bob muted
    const created = await createSchoolChatThreadCore(
      db,
      makeAuth('manager@example.com'),
      {
        schoolDocId: 'sch_paris',
        channelId: 'class-updates',
        title: 'Tonight class timing',
        bodyText: 'Class starts 15 min later tonight!',
      },
      'fake-vapid-key',
    );
    expect(created.notifiedCount).toBe(1);
    expect(created.thread.title).toBe('Tonight class timing');
    expect(created.thread.messageCount).toBe(1);
    expect(store.get('schools/sch_paris/chat_channels/class-updates')?.['threadCount']).toBe(1);

    const notifId = buildSchoolChatNotificationDocId(
      'sch_paris',
      'class-updates',
      created.thread.docId,
    );
    const aliceNotif1 = store.get(`members/m_alice/notifications/${notifId}`);
    expect(aliceNotif1?.['kind']).toBe(NotificationKind.SchoolChatMessage);
    expect(aliceNotif1?.['dismissed']).toBe(false);
    expect(String(aliceNotif1?.['markdown'])).toContain(
      'Paris ILC · #class-updates · Tonight class timing',
    );
    expect(String(aliceNotif1?.['markdown'])).toContain(
      `/chat/sch_paris/class-updates/${created.thread.docId}`,
    );
    expect((aliceNotif1?.['data'] as Record<string, unknown>)?.['unreadCount']).toBe(1);
    expect(store.get(`members/m_bob/notifications/${notifId}`)).toBeUndefined();
    expect(sendWebPushForNotification).toHaveBeenCalledTimes(1);

    // Second message in the same thread updates the SAME live notification with unreadCount: 2
    await sendSchoolChatMessageCore(
      db,
      makeAuth('manager@example.com'),
      {
        schoolDocId: 'sch_paris',
        channelId: 'class-updates',
        threadId: created.thread.docId,
        bodyText: 'Meet by the north gate.',
      },
      'fake-vapid-key',
    );
    const aliceNotif2 = store.get(`members/m_alice/notifications/${notifId}`);
    expect((aliceNotif2?.['data'] as Record<string, unknown>)?.['unreadCount']).toBe(2);
    expect(String(aliceNotif2?.['markdown'])).toContain('(2 new messages)');

    // Alice marks thread read -> live notification is dismissed & per-thread cursor stored
    await markSchoolChatReadCore(db, makeAuth('alice@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'class-updates',
      threadId: created.thread.docId,
    });
    expect(store.get(`members/m_alice/notifications/${notifId}`)?.['dismissed']).toBe(true);
    const readKey = buildThreadReadKey('class-updates', created.thread.docId);
    const aliceState = store.get('schools/sch_paris/chat_member_states/m_alice');
    expect((aliceState?.['lastReadAtByThread'] as Record<string, string>)?.[readKey]).toBeTruthy();
  });

  it('supports replyTo with quoted excerpts, topic rename, multi-emoji reactions, editing, and moderation', async () => {
    const { db, store } = seedBaseSchoolFixture();
    await setSchoolChatEnabledCore(db, makeAuth('manager@example.com'), {
      schoolDocId: 'sch_paris',
      enabled: true,
    });

    // Manager starts a thread in #class-updates; student Alice adds 2 different emoji reactions
    const annThread = await createSchoolChatThreadCore(db, makeAuth('manager@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'class-updates',
      bodyText: 'Park class is on!',
    });
    expect(annThread.thread.title).toBe('Park class is on!');

    const r1 = await toggleSchoolChatReactionCore(db, makeAuth('alice@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'class-updates',
      threadId: annThread.thread.docId,
      messageId: annThread.messageId,
      emoji: '👍',
    });
    expect(r1.added).toBe(true);

    const r2 = await toggleSchoolChatReactionCore(db, makeAuth('alice@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'class-updates',
      threadId: annThread.thread.docId,
      messageId: annThread.messageId,
      emoji: '🙏',
    });
    expect(r2.added).toBe(true);
    expect(Object.keys(r2.reactions).sort()).toEqual(['👍', '🙏']);

    // Alice starts a thread in #general, renames it, and edits her typo
    const aliceThread = await createSchoolChatThreadCore(db, makeAuth('alice@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'general',
      title: 'Park entrance?',
      bodyText: 'Wehre is the north park entrance exactly?',
    });

    const renameRes = await updateSchoolChatThreadTitleCore(db, makeAuth('alice@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: aliceThread.thread.docId,
      title: 'North park entrance location',
    });
    expect(renameRes.title).toBe('North park entrance location');
    expect(
      store.get(`schools/sch_paris/chat_channels/general/threads/${aliceThread.thread.docId}`)?.[
        'title'
      ],
    ).toBe('North park entrance location');

    // Bob cannot rename Alice's topic
    await expect(
      updateSchoolChatThreadTitleCore(db, makeAuth('bob@example.com'), {
        schoolDocId: 'sch_paris',
        channelId: 'general',
        threadId: aliceThread.thread.docId,
        title: 'Hijacked',
      }),
    ).rejects.toThrow('Only the topic starter or a school manager');

    const editRes = await editSchoolChatMessageCore(db, makeAuth('alice@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: aliceThread.thread.docId,
      messageId: aliceThread.messageId,
      bodyText: 'Where is the north park entrance exactly?',
    });
    expect(editRes.editedAt).toBeTruthy();

    // Manager replies quoting a specific phrase from Alice's message
    const replyRes = await sendSchoolChatMessageCore(db, makeAuth('manager@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: aliceThread.thread.docId,
      bodyText: 'Right across from the metro exit!',
      replyTo: {
        messageId: aliceThread.messageId,
        quotedText: 'north park entrance',
      },
    });
    const replyDoc = store.get(
      `schools/sch_paris/chat_channels/general/threads/${aliceThread.thread.docId}/messages/${replyRes.messageId}`,
    );
    expect(replyDoc?.['replyTo']).toEqual({
      messageId: aliceThread.messageId,
      authorName: 'Alice Student',
      snippet: 'Where is the north park entrance exactly?',
      quotedText: 'north park entrance',
    });

    // Bob cannot edit or delete Alice's message
    await expect(
      editSchoolChatMessageCore(db, makeAuth('bob@example.com'), {
        schoolDocId: 'sch_paris',
        channelId: 'general',
        threadId: aliceThread.thread.docId,
        messageId: aliceThread.messageId,
        bodyText: 'Hacked',
      }),
    ).rejects.toThrow('only edit your own messages');
    await expect(
      deleteSchoolChatMessageCore(db, makeAuth('bob@example.com'), {
        schoolDocId: 'sch_paris',
        channelId: 'general',
        threadId: aliceThread.thread.docId,
        messageId: aliceThread.messageId,
      }),
    ).rejects.toThrow('Only the message author or a school manager');

    // School manager CAN moderate/delete Alice's message
    const delRes = await deleteSchoolChatMessageCore(db, makeAuth('manager@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: aliceThread.thread.docId,
      messageId: aliceThread.messageId,
    });
    expect(delRes.success).toBe(true);
    const deletedDoc = store.get(
      `schools/sch_paris/chat_channels/general/threads/${aliceThread.thread.docId}/messages/${aliceThread.messageId}`,
    );
    expect(deletedDoc?.['deleted']).toBe(true);
    expect(deletedDoc?.['bodyText']).toBe('');
  });

  it('supports private 1:1 DMs per unique school instructor/manager with participant privacy and custom channels', async () => {
    const { db, store } = seedBaseSchoolFixture();
    // Add a second school manager/instructor to verify 1:1 DM isolation between instructors
    store.set('schools/sch_paris', {
      schoolId: 'FR_PARIS',
      schoolName: 'Paris ILC',
      ownerInstructorId: '15',
      ownerMemberDocId: 'm_mgr',
      managerInstructorIds: ['22'],
      chatEnabled: false,
    });
    store.set('acl/manager2@example.com', {
      isAdmin: false,
      memberDocIds: ['m_mgr2'],
      instructorIds: ['22'],
      schoolDocIds: ['sch_paris'],
    });
    store.set('members/m_mgr2', {
      name: 'Claire Instructor',
      instructorId: '22',
      primarySchoolId: 'FR_PARIS',
      primarySchoolDocId: 'sch_paris',
    });

    await setSchoolChatEnabledCore(db, makeAuth('manager@example.com'), {
      schoolDocId: 'sch_paris',
      enabled: true,
    });

    // Manager creates a custom channel
    const custom = await saveSchoolChatChannelCore(db, makeAuth('manager@example.com'), {
      schoolDocId: 'sch_paris',
      name: 'Workshop Carpool',
      description: 'Coordinate rides to workshops',
      postingPolicy: SchoolChatPostingPolicy.Everyone,
      defaultSubscribed: false,
    });
    expect(custom.channel.docId).toBe('workshop-carpool');
    expect(custom.channel.defaultSubscribed).toBe(false);

    // Alice opens a 1:1 DM specifically with Lucas Manager (m_mgr)
    const dmRes = await ensureSchoolStudentDmCore(db, makeAuth('alice@example.com'), {
      schoolDocId: 'sch_paris',
      instructorMemberDocId: 'm_mgr',
    });
    expect(dmRes.channel.kind).toBe(SchoolChatChannelKind.StudentDm);
    expect(dmRes.channel.docId).toBe('dm_m_alice__m_mgr');
    expect(dmRes.channel.participantMemberDocIds).toEqual(['m_alice', 'm_mgr']);
    expect(dmRes.channel.participantNames).toEqual({
      m_alice: 'Alice Student',
      m_mgr: 'Lucas Manager',
    });

    // Alice starts a private DM topic -> ONLY Lucas Manager notified; Claire & Bob NOT notified and cannot post
    const dmThread = await createSchoolChatThreadCore(db, makeAuth('alice@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: dmRes.channel.docId,
      title: 'Knee injury question',
      bodyText: 'I have a knee injury, can I still attend?',
    });
    expect(dmThread.notifiedCount).toBe(1);
    const dmNotifId = buildSchoolChatNotificationDocId(
      'sch_paris',
      'dm_m_alice__m_mgr',
      dmThread.thread.docId,
    );
    expect(store.get(`members/m_mgr/notifications/${dmNotifId}`)).toBeDefined();
    expect(store.get(`members/m_mgr2/notifications/${dmNotifId}`)).toBeUndefined();
    expect(store.get(`members/m_bob/notifications/${dmNotifId}`)).toBeUndefined();

    // Non-participating student Bob cannot post in Alice <-> Lucas DM
    await expect(
      sendSchoolChatMessageCore(db, makeAuth('bob@example.com'), {
        schoolDocId: 'sch_paris',
        channelId: dmRes.channel.docId,
        threadId: dmThread.thread.docId,
        bodyText: 'Snooping!',
      }),
    ).rejects.toThrow('do not have access to this direct message');

    // Non-participating instructor Claire cannot post in Alice <-> Lucas DM
    await expect(
      sendSchoolChatMessageCore(db, makeAuth('manager2@example.com'), {
        schoolDocId: 'sch_paris',
        channelId: dmRes.channel.docId,
        threadId: dmThread.thread.docId,
        bodyText: 'Also snooping!',
      }),
    ).rejects.toThrow('do not have access to this direct message');

    // Lucas Manager opening the DM with Alice resolves the EXACT same channel ID
    const mgrDmRes = await ensureSchoolStudentDmCore(db, makeAuth('manager@example.com'), {
      schoolDocId: 'sch_paris',
      studentMemberDocId: 'm_alice',
    });
    expect(mgrDmRes.channel.docId).toBe('dm_m_alice__m_mgr');
  });

  it('soft-deletes with a 30-day private vault tombstone, allows author/admin undelete, blocks author undelete of moderator deletions, and purges after 30 days', async () => {
    const { db, store } = seedBaseSchoolFixture();
    await setSchoolChatEnabledCore(db, makeAuth('manager@example.com'), {
      schoolDocId: 'sch_paris',
      enabled: true,
    });

    const thread = await createSchoolChatThreadCore(db, makeAuth('alice@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'general',
      title: 'Park entrance',
      bodyText: 'First visible message',
    });
    const reply = await sendSchoolChatMessageCore(db, makeAuth('alice@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: thread.thread.docId,
      bodyText: 'Oops wrong gate photo',
      attachments: [
        {
          id: 'att_1',
          fileName: 'gate.jpg',
          contentType: 'image/jpeg',
          sizeBytes: 12345,
          storagePath: 'schools/sch_paris/chat/general/att_1_gate.jpg',
        },
      ],
    });

    const msgPath = `schools/sch_paris/chat_channels/general/threads/${thread.thread.docId}/messages/${reply.messageId}`;
    const vaultPath = `${msgPath}/${DELETED_VAULT_SUBCOLLECTION}/${DELETED_VAULT_DOC_ID}`;
    const threadPath = `schools/sch_paris/chat_channels/general/threads/${thread.thread.docId}`;

    // 1. Alice deletes her own message -> public doc cleared, vault populated, purgeAfterAt ~30 days out, preview falls back to first visible message
    const delRes = await deleteSchoolChatMessageCore(db, makeAuth('alice@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: thread.thread.docId,
      messageId: reply.messageId,
    });
    expect(delRes.success).toBe(true);
    expect(delRes.purgeAfterAt).toBeTruthy();
    const diffDays = (Date.parse(delRes.purgeAfterAt) - Date.parse(delRes.deletedAt)) / (24 * 60 * 60 * 1000);
    expect(Math.round(diffDays)).toBe(30);

    const publicDeleted = store.get(msgPath);
    expect(publicDeleted?.['deleted']).toBe(true);
    expect(publicDeleted?.['bodyText']).toBe('');
    expect(publicDeleted?.['attachments']).toEqual([]);
    expect(publicDeleted?.['deletedByMemberDocId']).toBe('m_alice');

    const vaultDoc = store.get(vaultPath);
    expect(vaultDoc?.['bodyText']).toBe('Oops wrong gate photo');
    expect((vaultDoc?.['attachments'] as unknown[])?.length).toBe(1);
    expect(store.get(threadPath)?.['lastMessagePreview']).toBe('First visible message');

    // 2. Another student (Bob) CANNOT undelete Alice's message
    await expect(
      restoreSchoolChatMessageCore(db, makeAuth('bob@example.com'), {
        schoolDocId: 'sch_paris',
        channelId: 'general',
        threadId: thread.thread.docId,
        messageId: reply.messageId,
      }),
    ).rejects.toThrow('Only the message author or a school manager');

    // 3. Alice CAN undelete her own deleted message -> restores body, attachments, preview, and removes vault
    const restoreRes = await restoreSchoolChatMessageCore(db, makeAuth('alice@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: thread.thread.docId,
      messageId: reply.messageId,
    });
    expect(restoreRes.success).toBe(true);
    const restoredDoc = store.get(msgPath);
    expect(restoredDoc?.['deleted']).toBe(false);
    expect(restoredDoc?.['bodyText']).toBe('Oops wrong gate photo');
    expect((restoredDoc?.['attachments'] as unknown[])?.length).toBe(1);
    expect(restoredDoc?.['deletedAt']).toBeUndefined();
    expect(restoredDoc?.['purgeAfterAt']).toBeUndefined();
    expect(store.get(vaultPath)).toBeUndefined();
    expect(store.get(threadPath)?.['lastMessagePreview']).toBe('Oops wrong gate photo');

    // 4. Manager deletes Alice's message -> Alice CANNOT self-restore moderator deletion, Manager CAN
    await deleteSchoolChatMessageCore(db, makeAuth('manager@example.com'), {
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: thread.thread.docId,
      messageId: reply.messageId,
    });
    await expect(
      restoreSchoolChatMessageCore(db, makeAuth('alice@example.com'), {
        schoolDocId: 'sch_paris',
        channelId: 'general',
        threadId: thread.thread.docId,
        messageId: reply.messageId,
      }),
    ).rejects.toThrow('removed by a school manager or admin');

    // 5. Scheduled purge BEFORE 30 days leaves tombstone intact; AFTER 30 days permanently deletes doc, vault, and storage file
    const deletedPaths: string[] = [];
    const deleteFile = async (p: string) => {
      deletedPaths.push(p);
    };

    const earlyPurge = await purgeExpiredDeletedSchoolChatMessagesCore(
      db,
      new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString(),
      deleteFile,
    );
    expect(earlyPurge.purgedMessages).toBe(0);
    expect(store.get(msgPath)).toBeDefined();

    // Also verify restore rejects once past the 30-day window
    const expiredDoc = store.get(msgPath)!;
    store.set(msgPath, { ...expiredDoc, purgeAfterAt: '2020-01-01T00:00:00.000Z' });
    await expect(
      restoreSchoolChatMessageCore(db, makeAuth('manager@example.com'), {
        schoolDocId: 'sch_paris',
        channelId: 'general',
        threadId: thread.thread.docId,
        messageId: reply.messageId,
      }),
    ).rejects.toThrow('30-day recovery window');

    const finalPurge = await purgeExpiredDeletedSchoolChatMessagesCore(
      db,
      new Date().toISOString(),
      deleteFile,
    );
    expect(finalPurge.purgedMessages).toBe(1);
    expect(finalPurge.deletedFiles).toBe(1);
    expect(deletedPaths).toEqual(['schools/sch_paris/chat/general/att_1_gate.jpg']);
    expect(store.get(msgPath)).toBeUndefined();
    expect(store.get(vaultPath)).toBeUndefined();
  });

  it('deduplicates retried createSchoolChatThread calls by clientMessageId and dispatches notifications via onSchoolChatMessageCreatedCore', async () => {
    const { db, store } = seedBaseSchoolFixture();
    await setSchoolChatEnabledCore(db, makeAuth('manager@example.com'), {
      schoolDocId: 'sch_paris',
      enabled: true,
    });

    const first = await createSchoolChatThreadCore(
      db,
      makeAuth('alice@example.com'),
      {
        schoolDocId: 'sch_paris',
        channelId: 'general',
        title: 'Offline retry test',
        bodyText: 'Sent over flaky train Wi-Fi',
        clientMessageId: 'offline-thread-uuid-1',
      },
      '',
      false,
    );
    // Async mode returns immediately without waiting for notifications
    expect(first.notifiedCount).toBe(0);

    // Retrying with the same clientMessageId returns the existing thread without creating a duplicate
    const retry = await createSchoolChatThreadCore(
      db,
      makeAuth('alice@example.com'),
      {
        schoolDocId: 'sch_paris',
        channelId: 'general',
        title: 'Offline retry test',
        bodyText: 'Sent over flaky train Wi-Fi',
        clientMessageId: 'offline-thread-uuid-1',
      },
      '',
      false,
    );
    expect(retry.thread.docId).toBe(first.thread.docId);

    // Background trigger dispatches notifications cleanly
    const msgData = store.get(
      `schools/sch_paris/chat_channels/general/threads/${first.thread.docId}/messages/${first.messageId}`,
    );
    const notified = await onSchoolChatMessageCreatedCore(
      db,
      {
        schoolDocId: 'sch_paris',
        channelId: 'general',
        threadId: first.thread.docId,
        messageId: first.messageId,
        messageData: msgData as Record<string, unknown>,
      },
      'fake-vapid',
    );
    expect(notified).toBe(2); // manager + bob
    expect(sendWebPushForNotification).toHaveBeenCalled();
  });
});
