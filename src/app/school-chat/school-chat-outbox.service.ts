/* school-chat-outbox.service.ts
 *
 * Persistent offline-resilient outbox for School Chat outgoing messages.
 *
 * Guarantees that users never lose what they tried to send when connectivity
 * drops, times out, or fails mid-request (including across channel switches
 * and full page reloads):
 *
 * 1. Immediately persists every outgoing message (`reply` or `new_thread`) to
 *    IndexedDB under `SCHOOL_CHAT_OUTBOX_KEY` with a stable `clientMessageId`.
 * 2. Classifies failures into transient connectivity errors (auto-retried via
 *    exponential backoff AND immediately when `NetworkStateService` detects the
 *    browser coming back online) vs. permanent errors (permission/validation).
 * 3. Deduplicates seamlessly with live Firestore snapshots via `clientMessageId`
 *    so retries never create duplicate messages or duplicate threads.
 */

import { DestroyRef, computed, effect, inject, Injectable, signal } from '@angular/core';
import { IdbStorageService } from '../idb-storage.service';
import { NetworkStateService } from '../network-state.service';
import { FirebaseStateService } from '../firebase-state.service';
import { SchoolChatService } from './school-chat.service';
import {
  SchoolChatAttachment,
  SchoolChatAuthorRole,
  SchoolChatMessage,
  SchoolChatReplyRef,
  SchoolChatThread,
} from '../../../functions/src/data-model/school-chat';

export const SCHOOL_CHAT_OUTBOX_KEY = 'ilc_school_chat_outbox_v1';

export type OutboxDeliveryStatus = 'sending' | 'queued' | 'failed';
export type OutboxMessageKind = 'reply' | 'new_thread';

export interface SchoolChatOutboxItem {
  clientMessageId: string;
  kind: OutboxMessageKind;
  schoolDocId: string;
  channelId: string;
  /** Set when `kind === 'reply'`; omitted for `new_thread` (e.g. first message in empty DM). */
  threadId?: string;
  /** Optional explicit topic title when `kind === 'new_thread'`. */
  title?: string;
  bodyText: string;
  attachments: SchoolChatAttachment[];
  replyTo?: SchoolChatReplyRef;
  memberDocId?: string;
  authorMemberDocId: string;
  authorName: string;
  authorRole: SchoolChatAuthorRole;
  createdAt: string;
  status: OutboxDeliveryStatus;
  attemptCount: number;
  nextRetryAt?: number;
  lastError?: string;
  isPermanentError?: boolean;
}

export interface EnqueueReplyParams {
  schoolDocId: string;
  channelId: string;
  threadId: string;
  bodyText: string;
  attachments: SchoolChatAttachment[];
  replyTo?: SchoolChatReplyRef;
  memberDocId?: string;
  authorMemberDocId: string;
  authorName: string;
  authorRole: SchoolChatAuthorRole;
}

export interface EnqueueNewThreadParams {
  schoolDocId: string;
  channelId: string;
  title?: string;
  bodyText: string;
  attachments: SchoolChatAttachment[];
  memberDocId?: string;
  authorMemberDocId: string;
  authorName: string;
  authorRole: SchoolChatAuthorRole;
}

const BACKOFF_DELAYS_MS = [2_000, 5_000, 12_000, 30_000, 60_000] as const;

const PERMANENT_FIREBASE_ERROR_CODES = new Set([
  'permission-denied',
  'functions/permission-denied',
  'invalid-argument',
  'functions/invalid-argument',
  'failed-precondition',
  'functions/failed-precondition',
  'not-found',
  'functions/not-found',
  'unauthenticated',
  'functions/unauthenticated',
]);

/**
 * Distinguishes transient network/connectivity/backend availability failures
 * (safe and desirable to auto-retry) from permanent validation/permission errors.
 */
export function isTransientChatSendError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return true;
  const code = String((err as { code?: unknown }).code || '').toLowerCase();
  if (code && PERMANENT_FIREBASE_ERROR_CODES.has(code)) {
    return false;
  }
  const msg = String((err as { message?: unknown }).message || '').toLowerCase();
  if (
    code.includes('unavailable') ||
    code.includes('deadline-exceeded') ||
    code.includes('network') ||
    code.includes('internal') ||
    code.includes('aborted') ||
    code.includes('cancelled') ||
    code.includes('resource-exhausted')
  ) {
    return true;
  }
  if (
    msg.includes('network') ||
    msg.includes('offline') ||
    msg.includes('failed to fetch') ||
    msg.includes('load failed') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('unavailable') ||
    msg.includes('connection')
  ) {
    return true;
  }
  // If an explicit non-network HttpsError code wasn't matched as permanent, err on
  // the side of preserving & retrying when navigator reports offline.
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true;
  }
  return !code;
}

export function createOutboxClientMessageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `chat_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function outboxItemToOptimisticMessage(item: SchoolChatOutboxItem): SchoolChatMessage {
  return {
    docId: `pending_${item.clientMessageId}`,
    schoolDocId: item.schoolDocId,
    channelId: item.channelId,
    threadId: item.threadId || '',
    clientMessageId: item.clientMessageId,
    authorMemberDocId: item.authorMemberDocId,
    authorName: item.authorName,
    authorRole: item.authorRole,
    bodyText: item.bodyText,
    attachments: item.attachments,
    ...(item.replyTo ? { replyTo: item.replyTo } : {}),
    reactions: {},
    createdAt: item.createdAt,
  };
}

@Injectable({ providedIn: 'root' })
export class SchoolChatOutboxService {
  private idb = inject(IdbStorageService);
  private networkState = inject(NetworkStateService);
  private chatService = inject(SchoolChatService);
  private firebaseState = inject(FirebaseStateService, { optional: true });
  private destroyRef = inject(DestroyRef);

  private readonly itemsState = signal<SchoolChatOutboxItem[]>([]);
  private readonly inFlightIds = new Set<string>();
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private threadCreatedCallbacks = new Set<(thread: SchoolChatThread, clientMessageId: string) => void>();
  private hydratedPromise: Promise<void> | null = null;
  private unregisterOnline: (() => void) | null = null;
  private lastUid: string | null | undefined = undefined;

  readonly items = computed(() => this.itemsState());
  readonly pendingCount = computed(() => this.itemsState().length);
  readonly hasFailedOrQueued = computed(() =>
    this.itemsState().some((i) => i.status === 'queued' || i.status === 'failed'),
  );

  constructor() {
    this.hydratedPromise = this.loadPersistedOutbox();

    this.unregisterOnline = this.networkState.registerOnlineHandler(async () => {
      await this.flushRetryable('online');
    });

    // Clear in-memory timers & reload if user changes (prevents cross-account leaks)
    if (this.firebaseState) {
      effect(() => {
        const uid = this.firebaseState?.user()?.firebaseUser?.uid ?? null;
        if (this.lastUid !== undefined && uid !== this.lastUid) {
          this.clearAllTimers();
          if (!uid) {
            this.itemsState.set([]);
          }
        }
        this.lastUid = uid;
      });
    }

    this.destroyRef.onDestroy(() => {
      this.clearAllTimers();
      this.unregisterOnline?.();
    });
  }

  /** Registers a listener notified when a queued `new_thread` outbox item succeeds on the server. */
  onThreadCreated(cb: (thread: SchoolChatThread, clientMessageId: string) => void): () => void {
    this.threadCreatedCallbacks.add(cb);
    return () => this.threadCreatedCallbacks.delete(cb);
  }

  /** Ensures persisted items from IndexedDB have been loaded. */
  async ensureHydrated(): Promise<void> {
    if (!this.hydratedPromise) {
      this.hydratedPromise = this.loadPersistedOutbox();
    }
    await this.hydratedPromise;
  }

  /** Loads persisted unsent messages from IndexedDB and schedules delivery if online. */
  async loadPersistedOutbox(): Promise<void> {
    try {
      const persisted = await this.idb.get<SchoolChatOutboxItem[]>(SCHOOL_CHAT_OUTBOX_KEY);
      if (!Array.isArray(persisted) || persisted.length === 0) return;

      // Any item that was mid-flight (`sending`) when the tab closed/crashed becomes `queued`
      const recovered: SchoolChatOutboxItem[] = persisted.map((item) => ({
        ...item,
        status: item.status === 'sending' ? 'queued' : item.status,
      }));

      // Merge with any items enqueued while IDB was still opening
      const existing = this.itemsState();
      const existingIds = new Set(existing.map((i) => i.clientMessageId));
      const merged = [
        ...recovered.filter((r) => !existingIds.has(r.clientMessageId)),
        ...existing,
      ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));

      this.itemsState.set(merged);
      await this.persist();

      if (!this.networkState.isOffline()) {
        void this.flushRetryable('startup');
      }
    } catch (err) {
      console.warn('[SchoolChatOutbox] Failed to load persisted outbox:', err);
    }
  }

  /** Returns outbox items belonging to a specific Level 3 thread (chronological order). */
  getThreadItems(schoolDocId: string, channelId: string, threadId: string): SchoolChatOutboxItem[] {
    return this.itemsState().filter(
      (i) =>
        i.kind === 'reply' &&
        i.schoolDocId === schoolDocId &&
        i.channelId === channelId &&
        i.threadId === threadId,
    );
  }

  /** Returns queued `new_thread` items for a specific channel (e.g. empty DM first message sent offline). */
  getChannelNewThreadItems(schoolDocId: string, channelId: string): SchoolChatOutboxItem[] {
    return this.itemsState().filter(
      (i) => i.kind === 'new_thread' && i.schoolDocId === schoolDocId && i.channelId === channelId,
    );
  }

  /**
   * Persists a new Level 3 thread reply to the local outbox immediately and attempts
   * delivery (or holds in `queued` state for auto-retry if offline / connectivity fails).
   */
  async enqueueReply(params: EnqueueReplyParams): Promise<SchoolChatOutboxItem> {
    const clientMessageId = createOutboxClientMessageId();
    const isOffline = this.networkState.isOffline();
    const item: SchoolChatOutboxItem = {
      clientMessageId,
      kind: 'reply',
      schoolDocId: params.schoolDocId,
      channelId: params.channelId,
      threadId: params.threadId,
      bodyText: params.bodyText,
      attachments: [...params.attachments],
      ...(params.replyTo ? { replyTo: { ...params.replyTo } } : {}),
      memberDocId: params.memberDocId,
      authorMemberDocId: params.authorMemberDocId,
      authorName: params.authorName,
      authorRole: params.authorRole,
      createdAt: new Date().toISOString(),
      status: isOffline ? 'queued' : 'sending',
      attemptCount: 0,
      lastError: isOffline ? 'Offline — waiting for connection to send.' : undefined,
    };

    this.itemsState.update((prev) => [...prev, item]);
    await this.persist();

    if (!isOffline) {
      void this.dispatchItem(clientMessageId);
    }
    return item;
  }

  /**
   * Persists a new thread/DM opening message to the local outbox immediately and
   * attempts delivery (or holds in `queued` state for auto-retry if offline).
   */
  async enqueueNewThread(params: EnqueueNewThreadParams): Promise<SchoolChatOutboxItem> {
    const clientMessageId = createOutboxClientMessageId();
    const isOffline = this.networkState.isOffline();
    const item: SchoolChatOutboxItem = {
      clientMessageId,
      kind: 'new_thread',
      schoolDocId: params.schoolDocId,
      channelId: params.channelId,
      ...(params.title ? { title: params.title } : {}),
      bodyText: params.bodyText,
      attachments: [...params.attachments],
      memberDocId: params.memberDocId,
      authorMemberDocId: params.authorMemberDocId,
      authorName: params.authorName,
      authorRole: params.authorRole,
      createdAt: new Date().toISOString(),
      status: isOffline ? 'queued' : 'sending',
      attemptCount: 0,
      lastError: isOffline ? 'Offline — waiting for connection to send.' : undefined,
    };

    this.itemsState.update((prev) => [...prev, item]);
    await this.persist();

    if (!isOffline) {
      void this.dispatchItem(clientMessageId);
    }
    return item;
  }

  /** Manually retries a queued or failed outbox item right away. */
  async retryItem(clientMessageId: string): Promise<void> {
    const item = this.itemsState().find((i) => i.clientMessageId === clientMessageId);
    if (!item) return;
    this.clearTimer(clientMessageId);
    this.updateItem(clientMessageId, {
      status: 'sending',
      isPermanentError: false,
      lastError: undefined,
      nextRetryAt: undefined,
    });
    await this.persist();
    await this.dispatchItem(clientMessageId);
  }

  /** Permanently discards an unsent outbox item at the user's explicit request. */
  async discardItem(clientMessageId: string): Promise<void> {
    this.clearTimer(clientMessageId);
    this.inFlightIds.delete(clientMessageId);
    this.itemsState.update((prev) => prev.filter((i) => i.clientMessageId !== clientMessageId));
    await this.persist();
  }

  /**
   * Prunes any outbox items whose `clientMessageId` has already been confirmed
   * by a live Firestore snapshot (e.g. when a request committed server-side
   * right before the client connection dropped).
   */
  reconcileWithServerMessages(
    schoolDocId: string,
    channelId: string,
    threadId: string,
    serverMessages: readonly SchoolChatMessage[],
  ): void {
    const confirmedClientIds = new Set(
      serverMessages.map((m) => m.clientMessageId).filter((id): id is string => Boolean(id)),
    );
    if (confirmedClientIds.size === 0) return;

    const toRemove = this.itemsState().filter(
      (i) =>
        i.schoolDocId === schoolDocId &&
        i.channelId === channelId &&
        (!i.threadId || i.threadId === threadId) &&
        confirmedClientIds.has(i.clientMessageId),
    );
    if (toRemove.length === 0) return;

    const removeSet = new Set(toRemove.map((i) => i.clientMessageId));
    for (const id of removeSet) {
      this.clearTimer(id);
      this.inFlightIds.delete(id);
    }
    this.itemsState.update((prev) => prev.filter((i) => !removeSet.has(i.clientMessageId)));
    void this.persist();
  }

  /**
   * Flushes all queued or transiently-failed outbox items in chronological FIFO order.
   * Called automatically when connectivity returns (`online` event) or on startup.
   */
  async flushRetryable(reason: 'online' | 'startup' | 'manual' = 'online'): Promise<void> {
    if (this.networkState.isOffline()) return;

    const candidates = this.itemsState().filter((item) => {
      if (this.inFlightIds.has(item.clientMessageId)) return false;
      if (item.isPermanentError && reason !== 'manual') return false;
      return item.status === 'queued' || (item.status === 'failed' && !item.isPermanentError);
    });

    for (const item of candidates) {
      if (this.networkState.isOffline()) break;
      this.clearTimer(item.clientMessageId);
      await this.dispatchItem(item.clientMessageId);
    }
  }

  private async dispatchItem(clientMessageId: string): Promise<void> {
    if (this.inFlightIds.has(clientMessageId)) return;
    const item = this.itemsState().find((i) => i.clientMessageId === clientMessageId);
    if (!item) return;

    if (this.networkState.isOffline()) {
      this.updateItem(clientMessageId, {
        status: 'queued',
        lastError: 'Offline — waiting for connection to send.',
      });
      await this.persist();
      return;
    }

    this.inFlightIds.add(clientMessageId);
    this.updateItem(clientMessageId, {
      status: 'sending',
      attemptCount: item.attemptCount + 1,
      lastError: undefined,
      nextRetryAt: undefined,
    });
    await this.persist();

    try {
      if (item.kind === 'reply') {
        await this.chatService.sendMessage({
          schoolDocId: item.schoolDocId,
          channelId: item.channelId,
          threadId: item.threadId || '',
          bodyText: item.bodyText,
          attachments: item.attachments,
          clientMessageId: item.clientMessageId,
          memberDocId: item.memberDocId || undefined,
          ...(item.replyTo
            ? {
                replyTo: {
                  messageId: item.replyTo.messageId,
                  ...(item.replyTo.quotedText ? { quotedText: item.replyTo.quotedText } : {}),
                },
              }
            : {}),
        });
      } else {
        const res = await this.chatService.createThread({
          schoolDocId: item.schoolDocId,
          channelId: item.channelId,
          title: item.title || undefined,
          bodyText: item.bodyText,
          attachments: item.attachments,
          clientMessageId: item.clientMessageId,
          memberDocId: item.memberDocId || undefined,
        });
        for (const cb of this.threadCreatedCallbacks) {
          try {
            cb(res.thread, item.clientMessageId);
          } catch {
            // Isolate callback errors
          }
        }
      }

      // Server acknowledged: remove from outbox & IndexedDB
      this.clearTimer(clientMessageId);
      this.itemsState.update((prev) => prev.filter((i) => i.clientMessageId !== clientMessageId));
      await this.persist();
    } catch (err: unknown) {
      const current = this.itemsState().find((i) => i.clientMessageId === clientMessageId);
      if (!current) return;

      const transient = this.networkState.isOffline() || isTransientChatSendError(err);
      const rawMessage =
        err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string'
          ? String((err as { message: string }).message).trim()
          : '';
      const errMsg = rawMessage || 'Network error — message saved locally and will retry.';

      if (transient) {
        const attempts = current.attemptCount;
        const canAutoSchedule =
          !this.networkState.isOffline() && attempts <= BACKOFF_DELAYS_MS.length;
        const delayMs = canAutoSchedule
          ? BACKOFF_DELAYS_MS[Math.min(attempts - 1, BACKOFF_DELAYS_MS.length - 1)]
          : undefined;
        const nextRetryAt = delayMs ? Date.now() + delayMs : undefined;

        this.updateItem(clientMessageId, {
          status: canAutoSchedule || this.networkState.isOffline() ? 'queued' : 'failed',
          isPermanentError: false,
          lastError: this.networkState.isOffline()
            ? 'Offline — waiting for connection to send.'
            : canAutoSchedule
              ? 'Connection issue — retrying automatically...'
              : errMsg,
          nextRetryAt,
        });
        await this.persist();

        if (delayMs) {
          this.scheduleRetry(clientMessageId, delayMs);
        }
      } else {
        this.updateItem(clientMessageId, {
          status: 'failed',
          isPermanentError: true,
          lastError: errMsg,
          nextRetryAt: undefined,
        });
        await this.persist();
      }
    } finally {
      this.inFlightIds.delete(clientMessageId);
    }
  }

  private scheduleRetry(clientMessageId: string, delayMs: number): void {
    this.clearTimer(clientMessageId);
    const timer = setTimeout(() => {
      this.retryTimers.delete(clientMessageId);
      if (!this.networkState.isOffline()) {
        void this.dispatchItem(clientMessageId);
      }
    }, delayMs);
    this.retryTimers.set(clientMessageId, timer);
  }

  private clearTimer(clientMessageId: string): void {
    const existing = this.retryTimers.get(clientMessageId);
    if (existing) {
      clearTimeout(existing);
      this.retryTimers.delete(clientMessageId);
    }
  }

  private clearAllTimers(): void {
    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
  }

  private updateItem(clientMessageId: string, patch: Partial<SchoolChatOutboxItem>): void {
    this.itemsState.update((prev) =>
      prev.map((i) => (i.clientMessageId === clientMessageId ? { ...i, ...patch } : i)),
    );
  }

  private async persist(): Promise<void> {
    try {
      await this.idb.set(SCHOOL_CHAT_OUTBOX_KEY, this.itemsState());
    } catch (err) {
      console.warn('[SchoolChatOutbox] Failed persisting outbox to IndexedDB:', err);
    }
  }
}
