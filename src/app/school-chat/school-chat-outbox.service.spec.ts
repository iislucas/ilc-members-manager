/* school-chat-outbox.service.spec.ts
 *
 * Comprehensive connectivity-failure & offline resilience tests for
 * SchoolChatOutboxService:
 *  1. Sending while offline queues locally in IndexedDB without losing data
 *  2. Auto-retrying in FIFO order when connectivity returns (`online` event)
 *  3. Transient network error (unavailable / Failed to fetch / timeout) triggers
 *     exponential backoff retry and delivers once network recovers
 *  4. Full page reload / service re-instantiation restores persisted unsent
 *     messages (including mid-flight `sending` items) and flushes when online
 *  5. Server reconciliation by `clientMessageId` prunes outbox items when a
 *     request succeeded server-side right before the connection dropped
 *  6. Permanent errors (`permission-denied`) do not infinite-retry and support
 *     explicit manual Retry and Discard actions
 *  7. Multi-thread isolation & `new_thread` empty-DM offline queueing + callback
 */

import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SCHOOL_CHAT_OUTBOX_KEY,
  SchoolChatOutboxItem,
  SchoolChatOutboxService,
  isTransientChatSendError,
} from './school-chat-outbox.service';
import { SchoolChatService } from './school-chat.service';
import { IdbStorageService } from '../idb-storage.service';
import { NetworkStateService } from '../network-state.service';
import { FirebaseStateService } from '../firebase-state.service';
import {
  SchoolChatAuthorRole,
  SchoolChatMessage,
  SchoolChatThread,
} from '../../../functions/src/data-model/school-chat';
import { signal } from '@angular/core';

class InMemoryIdbStorage {
  readonly store = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    const val = this.store.get(key);
    return val === undefined ? undefined : (structuredClone(val) as T);
  }

  async set<T>(key: string, value: T): Promise<void> {
    this.store.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

class MockNetworkStateService {
  readonly isOffline = signal(false);
  readonly isOnline = signal(true);
  private handlers: Array<() => Promise<void> | void> = [];

  registerOnlineHandler(cb: () => Promise<void> | void): () => void {
    this.handlers.push(cb);
    return () => {
      this.handlers = this.handlers.filter((h) => h !== cb);
    };
  }

  goOffline(): void {
    this.isOffline.set(true);
    this.isOnline.set(false);
  }

  async goOnline(): Promise<void> {
    this.isOffline.set(false);
    this.isOnline.set(true);
    for (const h of [...this.handlers]) {
      await h();
    }
  }
}

describe('SchoolChatOutboxService (connectivity failures & auto-retry)', () => {
  let idb: InMemoryIdbStorage;
  let network: MockNetworkStateService;
  let mockChatService: {
    sendMessage: ReturnType<typeof vi.fn>;
    createThread: ReturnType<typeof vi.fn>;
  };

  function createService(): SchoolChatOutboxService {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        SchoolChatOutboxService,
        { provide: IdbStorageService, useValue: idb },
        { provide: NetworkStateService, useValue: network },
        { provide: SchoolChatService, useValue: mockChatService },
        { provide: FirebaseStateService, useValue: { user: signal(null) } },
      ],
    });
    return TestBed.inject(SchoolChatOutboxService);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    idb = new InMemoryIdbStorage();
    network = new MockNetworkStateService();
    mockChatService = {
      sendMessage: vi.fn().mockResolvedValue({
        success: true,
        messageId: 'srv_msg_1',
        createdAt: '2026-12-08T10:00:00.000Z',
        notifiedCount: 0,
      }),
      createThread: vi.fn().mockResolvedValue({
        success: true,
        thread: {
          docId: 'thr_created_1',
          schoolDocId: 'sch_paris',
          channelId: 'dm_m_alice__m_mgr',
          title: 'Offline DM opening',
          starterMemberDocId: 'm_alice',
          starterName: 'Alice',
          starterRole: SchoolChatAuthorRole.Student,
          firstMessagePreview: 'Hello offline',
          lastMessageAt: '2026-12-08T10:00:00.000Z',
          lastMessagePreview: 'Hello offline',
          lastMessageAuthorName: 'Alice',
          lastMessageAuthorMemberDocId: 'm_alice',
          messageCount: 1,
          archived: false,
          createdAt: '2026-12-08T10:00:00.000Z',
        } as SchoolChatThread,
        messageId: 'srv_opening_1',
        notifiedCount: 0,
      }),
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    TestBed.resetTestingModule();
  });

  it('classifies transient network errors vs permanent permission/validation errors accurately', () => {
    expect(isTransientChatSendError({ code: 'functions/unavailable', message: 'Service unavailable' })).toBe(true);
    expect(isTransientChatSendError({ code: 'functions/deadline-exceeded', message: 'Timeout' })).toBe(true);
    expect(isTransientChatSendError(new TypeError('Failed to fetch'))).toBe(true);
    expect(isTransientChatSendError(new Error('Network connection lost'))).toBe(true);

    expect(isTransientChatSendError({ code: 'functions/permission-denied', message: 'Denied' })).toBe(false);
    expect(isTransientChatSendError({ code: 'permission-denied', message: 'Denied' })).toBe(false);
    expect(isTransientChatSendError({ code: 'functions/invalid-argument', message: 'Too long' })).toBe(false);
    expect(isTransientChatSendError({ code: 'functions/failed-precondition', message: 'Archived' })).toBe(false);
  });

  it('queues messages locally in IndexedDB while offline and auto-delivers them in FIFO order when connectivity returns', async () => {
    network.goOffline();
    const outbox = createService();
    await outbox.ensureHydrated();

    const first = await outbox.enqueueReply({
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: 'thr_1',
      bodyText: 'First offline message',
      attachments: [],
      authorMemberDocId: 'm_alice',
      authorName: 'Alice',
      authorRole: SchoolChatAuthorRole.Student,
    });
    const second = await outbox.enqueueReply({
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: 'thr_1',
      bodyText: 'Second offline message',
      attachments: [],
      authorMemberDocId: 'm_alice',
      authorName: 'Alice',
      authorRole: SchoolChatAuthorRole.Student,
    });

    // Neither message lost, nothing sent while offline, both persisted in IndexedDB
    expect(mockChatService.sendMessage).not.toHaveBeenCalled();
    expect(outbox.getThreadItems('sch_paris', 'general', 'thr_1').map((i) => i.bodyText)).toEqual([
      'First offline message',
      'Second offline message',
    ]);
    expect(outbox.items().every((i) => i.status === 'queued')).toBe(true);

    const persisted = await idb.get<SchoolChatOutboxItem[]>(SCHOOL_CHAT_OUTBOX_KEY);
    expect(persisted?.length).toBe(2);

    // Connectivity returns -> auto-flushes in exact FIFO order with stable clientMessageIds
    await network.goOnline();

    expect(mockChatService.sendMessage).toHaveBeenCalledTimes(2);
    expect(mockChatService.sendMessage.mock.calls[0][0]).toMatchObject({
      bodyText: 'First offline message',
      clientMessageId: first.clientMessageId,
    });
    expect(mockChatService.sendMessage.mock.calls[1][0]).toMatchObject({
      bodyText: 'Second offline message',
      clientMessageId: second.clientMessageId,
    });

    // Outbox & IndexedDB cleared after server acknowledgement
    expect(outbox.pendingCount()).toBe(0);
    const afterFlush = await idb.get<SchoolChatOutboxItem[]>(SCHOOL_CHAT_OUTBOX_KEY);
    expect(afterFlush).toEqual([]);
  });

  it('retries transient connectivity failures with exponential backoff and succeeds once backend responds', async () => {
    let callCount = 0;
    mockChatService.sendMessage.mockImplementation(async () => {
      callCount++;
      if (callCount < 3) {
        const err = new Error('Failed to fetch');
        throw err;
      }
      return { success: true, messageId: 'srv_ok', createdAt: '2026-12-08T10:01:00.000Z', notifiedCount: 0 };
    });

    const outbox = createService();
    await outbox.ensureHydrated();

    await outbox.enqueueReply({
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: 'thr_1',
      bodyText: 'Message on flaky subway signal',
      attachments: [],
      authorMemberDocId: 'm_alice',
      authorName: 'Alice',
      authorRole: SchoolChatAuthorRole.Student,
    });

    // Wait for first immediate attempt to fail transiently
    await Promise.resolve();
    await Promise.resolve();
    expect(callCount).toBe(1);
    expect(outbox.items().length).toBe(1);
    expect(outbox.items()[0].status).toBe('queued');
    expect(outbox.items()[0].bodyText).toBe('Message on flaky subway signal');

    // Advance 2s -> 2nd attempt (still fails)
    await vi.advanceTimersByTimeAsync(2_000);
    expect(callCount).toBe(2);
    expect(outbox.items()[0].status).toBe('queued');

    // Advance 5s -> 3rd attempt succeeds!
    await vi.advanceTimersByTimeAsync(5_000);
    expect(callCount).toBe(3);
    expect(outbox.pendingCount()).toBe(0);
  });

  it('survives a full browser reload/restart by restoring unsent messages from IndexedDB and flushing once online', async () => {
    // Simulate a previous session that crashed/reloaded mid-flight with 1 `sending` and 1 `queued` message
    await idb.set<SchoolChatOutboxItem[]>(SCHOOL_CHAT_OUTBOX_KEY, [
      {
        clientMessageId: 'reloaded-1',
        kind: 'reply',
        schoolDocId: 'sch_paris',
        channelId: 'general',
        threadId: 'thr_1',
        bodyText: 'Mid-flight before reload',
        attachments: [],
        authorMemberDocId: 'm_alice',
        authorName: 'Alice',
        authorRole: SchoolChatAuthorRole.Student,
        createdAt: '2026-12-08T09:58:00.000Z',
        status: 'sending',
        attemptCount: 1,
      },
      {
        clientMessageId: 'reloaded-2',
        kind: 'reply',
        schoolDocId: 'sch_paris',
        channelId: 'general',
        threadId: 'thr_1',
        bodyText: 'Queued before reload',
        attachments: [],
        authorMemberDocId: 'm_alice',
        authorName: 'Alice',
        authorRole: SchoolChatAuthorRole.Student,
        createdAt: '2026-12-08T09:59:00.000Z',
        status: 'queued',
        attemptCount: 0,
      },
    ]);

    // Reload while still offline -> both recovered as `queued` without sending
    network.goOffline();
    const outboxAfterReload = createService();
    await outboxAfterReload.ensureHydrated();

    expect(outboxAfterReload.pendingCount()).toBe(2);
    expect(outboxAfterReload.items().every((i) => i.status === 'queued')).toBe(true);
    expect(mockChatService.sendMessage).not.toHaveBeenCalled();

    // Connectivity returns -> both delivered automatically
    await network.goOnline();
    expect(mockChatService.sendMessage).toHaveBeenCalledTimes(2);
    expect(mockChatService.sendMessage.mock.calls[0][0].clientMessageId).toBe('reloaded-1');
    expect(mockChatService.sendMessage.mock.calls[1][0].clientMessageId).toBe('reloaded-2');
    expect(outboxAfterReload.pendingCount()).toBe(0);
  });

  it('prunes outbox items via reconcileWithServerMessages when the server committed before the response dropped', async () => {
    network.goOffline();
    const outbox = createService();
    await outbox.ensureHydrated();

    const item = await outbox.enqueueReply({
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: 'thr_1',
      bodyText: 'Committed right as tunnel started',
      attachments: [],
      authorMemberDocId: 'm_alice',
      authorName: 'Alice',
      authorRole: SchoolChatAuthorRole.Student,
    });
    expect(outbox.pendingCount()).toBe(1);

    // Live Firestore snapshot arrives confirming the message by clientMessageId
    const confirmedFromServer: SchoolChatMessage = {
      docId: 'srv_99',
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: 'thr_1',
      clientMessageId: item.clientMessageId,
      authorMemberDocId: 'm_alice',
      authorName: 'Alice',
      authorRole: SchoolChatAuthorRole.Student,
      bodyText: 'Committed right as tunnel started',
      attachments: [],
      reactions: {},
      createdAt: '2026-12-08T10:00:00.000Z',
    };
    outbox.reconcileWithServerMessages('sch_paris', 'general', 'thr_1', [confirmedFromServer]);

    expect(outbox.pendingCount()).toBe(0);
    // Going back online does NOT re-send an already-confirmed message
    await network.goOnline();
    expect(mockChatService.sendMessage).not.toHaveBeenCalled();
  });

  it('marks permanent errors as failed without infinite retries and supports manual Retry and Discard', async () => {
    mockChatService.sendMessage.mockRejectedValueOnce({
      code: 'functions/permission-denied',
      message: 'Only school instructors can post here.',
    });

    const outbox = createService();
    await outbox.ensureHydrated();

    const item = await outbox.enqueueReply({
      schoolDocId: 'sch_paris',
      channelId: 'class-updates',
      threadId: 'thr_1',
      bodyText: 'Attempted post',
      attachments: [],
      authorMemberDocId: 'm_alice',
      authorName: 'Alice',
      authorRole: SchoolChatAuthorRole.Student,
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(outbox.items()[0].status).toBe('failed');
    expect(outbox.items()[0].isPermanentError).toBe(true);
    expect(outbox.items()[0].lastError).toContain('Only school instructors');

    // Advancing timers does NOT auto-retry permanent errors
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mockChatService.sendMessage).toHaveBeenCalledTimes(1);

    // Manual Retry works when user clicks Retry
    mockChatService.sendMessage.mockResolvedValueOnce({
      success: true,
      messageId: 'srv_retry_ok',
      createdAt: '2026-12-08T10:05:00.000Z',
      notifiedCount: 0,
    });
    await outbox.retryItem(item.clientMessageId);
    expect(mockChatService.sendMessage).toHaveBeenCalledTimes(2);
    expect(outbox.pendingCount()).toBe(0);

    // Discard removes an unsent item cleanly from memory & IndexedDB
    network.goOffline();
    const doomed = await outbox.enqueueReply({
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: 'thr_1',
      bodyText: 'Never mind',
      attachments: [],
      authorMemberDocId: 'm_alice',
      authorName: 'Alice',
      authorRole: SchoolChatAuthorRole.Student,
    });
    expect(outbox.pendingCount()).toBe(1);
    await outbox.discardItem(doomed.clientMessageId);
    expect(outbox.pendingCount()).toBe(0);
    expect(await idb.get<SchoolChatOutboxItem[]>(SCHOOL_CHAT_OUTBOX_KEY)).toEqual([]);
  });

  it('queues empty-DM new_thread messages offline, isolates threads, and invokes onThreadCreated when online', async () => {
    network.goOffline();
    const outbox = createService();
    await outbox.ensureHydrated();

    const createdSpy = vi.fn();
    outbox.onThreadCreated(createdSpy);

    const dmOpening = await outbox.enqueueNewThread({
      schoolDocId: 'sch_paris',
      channelId: 'dm_m_alice__m_mgr',
      bodyText: 'Hello offline',
      attachments: [],
      authorMemberDocId: 'm_alice',
      authorName: 'Alice',
      authorRole: SchoolChatAuthorRole.Student,
    });
    await outbox.enqueueReply({
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: 'thr_other',
      bodyText: 'Separate thread reply',
      attachments: [],
      authorMemberDocId: 'm_alice',
      authorName: 'Alice',
      authorRole: SchoolChatAuthorRole.Student,
    });

    // Multi-thread / channel isolation
    expect(outbox.getChannelNewThreadItems('sch_paris', 'dm_m_alice__m_mgr').length).toBe(1);
    expect(outbox.getThreadItems('sch_paris', 'general', 'thr_other').length).toBe(1);
    expect(outbox.getThreadItems('sch_paris', 'general', 'thr_1').length).toBe(0);

    await network.goOnline();

    expect(mockChatService.createThread).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: 'dm_m_alice__m_mgr',
        bodyText: 'Hello offline',
        clientMessageId: dmOpening.clientMessageId,
      }),
    );
    expect(createdSpy).toHaveBeenCalledWith(
      expect.objectContaining({ docId: 'thr_created_1' }),
      dmOpening.clientMessageId,
    );
    expect(outbox.pendingCount()).toBe(0);
  });
});
