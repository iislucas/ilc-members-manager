/* support.service.ts
 *
 * Signal-first Angular service wrapping Firestore real-time listeners, Firebase
 * Storage attachment uploads/downloads, and Callable Cloud Functions for the
 * unified Support Inbox & In-App Admin Chat.
 */

import { DestroyRef, effect, inject, Injectable, Injector, signal } from '@angular/core';
import {
  collection,
  doc,
  getFirestore,
  limit,
  onSnapshot,
  orderBy,
  query,
  Unsubscribe,
  where,
} from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { deleteObject, getDownloadURL, getStorage, ref, uploadBytes } from 'firebase/storage';
import { FirebaseStateService } from '../firebase-state.service';
import { DataManagerService } from '../data-manager.service';
import {
  CHAT_MESSAGE_CACHE_LIMIT,
  IncrementalSyncService,
} from '../incremental-sync.service';
import { ACL } from '../../../functions/src/data-model/system';
import {
  AddSupportInternalNoteRequest,
  AddSupportInternalNoteResponse,
  AnalyzeSupportThreadRequest,
  AnalyzeSupportThreadResponse,
  ClaimSupportThreadRequest,
  ClaimSupportThreadResponse,
  CreateSupportThreadRequest,
  CreateSupportThreadResponse,
  DeleteSupportAttachmentRequest,
  DeleteSupportAttachmentResponse,
  DeleteSupportReplyDraftRequest,
  DeleteSupportReplyDraftResponse,
  EditSupportMessageRequest,
  EditSupportMessageResponse,
  GetSupportAiSkillResponse,
  HandoffSupportThreadRequest,
  HandoffSupportThreadResponse,
  LinkSupportThreadMemberRequest,
  LinkSupportThreadMemberResponse,
  MarkSupportMessagesViewedRequest,
  MarkSupportMessagesViewedResponse,
  MarkSupportThreadReadRequest,
  MarkSupportThreadReadResponse,
  MergeSupportThreadsRequest,
  MergeSupportThreadsResponse,
  ReplyToSupportThreadRequest,
  ReplyToSupportThreadResponse,
  SUPPORT_REPLY_DRAFT_DOC_ID,
  SaveSupportAiSkillRequest,
  SaveSupportAiSkillResponse,
  SaveSupportReplyDraftRequest,
  SaveSupportReplyDraftResponse,
  SplitSupportThreadRequest,
  SplitSupportThreadResponse,
  SuggestSupportMergeRequest,
  SuggestSupportMergeResponse,
  SuggestSupportSplitRequest,
  SuggestSupportSplitResponse,
  SupportAttachment,
  SupportInternalNote,
  SupportMessage,
  SupportReplyDraft,
  SupportThread,
  SupportThreadStatus,
  SyncInboundSupportEmailsResponse,
  UpdateSupportThreadParticipantsRequest,
  UpdateSupportThreadParticipantsResponse,
  UpdateSupportThreadReplyByEmailRequest,
  UpdateSupportThreadReplyByEmailResponse,
  UpdateSupportThreadStatusRequest,
  UpdateSupportThreadStatusResponse,
  UpdateSupportThreadSubjectRequest,
  UpdateSupportThreadSubjectResponse,
  firestoreDocToSupportInternalNote,
  firestoreDocToSupportMessage,
  firestoreDocToSupportReplyDraft,
  firestoreDocToSupportThread,
} from '../../../functions/src/data-model/support';
import { FirestoreCollection, FirestoreSubcollection } from '../../../functions/src/data-model/collections';

export interface SupportAdminOption {
  email: string;
  name: string;
  memberDocIds: string[];
}

export interface SupportMessagesSnapshotMeta {
  fromCache: boolean;
  hasPendingWrites: boolean;
  docMeta: Record<string, { fromCache: boolean; hasPendingWrites: boolean }>;
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_UPLOAD_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/pdf',
]);

@Injectable({ providedIn: 'root' })
export class SupportService {
  private firebaseState = inject(FirebaseStateService);
  private dataManager = inject(DataManagerService, { optional: true });
  private injector = inject(Injector);
  private destroyRef = inject(DestroyRef);

  private db = this.firebaseState.app ? getFirestore(this.firebaseState.app) : null;
  private functions = this.firebaseState.app ? getFunctions(this.firebaseState.app) : null;
  private storage = this.firebaseState.app ? getStorage(this.firebaseState.app) : null;

  private get syncService(): IncrementalSyncService | null {
    if (!this.firebaseState.app) return null;
    try {
      return this.injector.get(IncrementalSyncService, null);
    } catch {
      return null;
    }
  }

  // Live badge counts for admins (used in Navigation Menu & Home Admin card)
  readonly adminUnassignedCount = signal<number>(0);
  readonly adminMyActiveCount = signal<number>(0);

  private urlCache = new Map<string, string>();
  private badgeUnsub: Unsubscribe | null = null;

  constructor() {
    effect(() => {
      const user = this.firebaseState.user();
      this.badgeUnsub?.();
      this.badgeUnsub = null;

      if (!user?.isAdmin || !this.db) {
        this.adminUnassignedCount.set(0);
        this.adminMyActiveCount.set(0);
        return;
      }

      const myEmail = (user.firebaseUser.email || '').trim().toLowerCase();
      const q = query(
        collection(this.db, FirestoreCollection.SupportThreads),
        where('status', 'in', [
          SupportThreadStatus.Open,
          SupportThreadStatus.Assigned,
          SupportThreadStatus.WaitingOnMember,
        ]),
        limit(200),
      );
      this.badgeUnsub = onSnapshot(
        q,
        (snap) => {
          let unassigned = 0;
          let mine = 0;
          for (const d of snap.docs) {
            const t = d.data() as Partial<SupportThread>;
            if (t.status === SupportThreadStatus.Open) unassigned++;
            if (
              t.assigneeEmail === myEmail &&
              (t.status === SupportThreadStatus.Assigned || t.unreadByAdmin)
            ) {
              mine++;
            }
          }
          this.adminUnassignedCount.set(unassigned);
          this.adminMyActiveCount.set(mine);
        },
        () => {
          // Silently ignore permission transient errors during auth transitions
        },
      );
    });

    this.destroyRef.onDestroy(() => {
      this.badgeUnsub?.();
    });
  }

  private requireDb() {
    if (!this.db) throw new Error('Firestore is not initialized.');
    return this.db;
  }

  private requireFunctions() {
    if (!this.functions) throw new Error('Firebase Functions is not initialized.');
    return this.functions;
  }

  private requireStorage() {
    if (!this.storage) throw new Error('Firebase Storage is not initialized.');
    return this.storage;
  }

  // ---------------------------------------------------------------------------
  // Real-Time Firestore Listeners
  // ---------------------------------------------------------------------------

  watchAdminThreads(
    onData: (threads: SupportThread[]) => void,
    onError?: (err: Error) => void,
  ): Unsubscribe {
    const q = query(
      collection(this.requireDb(), FirestoreCollection.SupportThreads),
      orderBy('lastMessageAt', 'desc'),
      limit(200),
    );
    if (this.syncService) {
      return this.syncService.watchCachedRealtime<SupportThread>({
        cacheKey: 'support_threads_admin',
        firestoreQuery: q,
        docConverter: firestoreDocToSupportThread,
        maxCachedEntries: 200,
        keepTail: false,
        onData: (threads) => onData(threads),
        onError,
      });
    }
    return onSnapshot(
      q,
      (snap) => {
        onData(snap.docs.map((d) => firestoreDocToSupportThread(d)));
      },
      (err) => onError?.(err),
    );
  }

  watchMyThreads(
    email: string,
    memberDocId: string | undefined,
    onData: (threads: SupportThread[]) => void,
    onError?: (err: Error) => void,
  ): Unsubscribe {
    const normalizedEmail = (email || '').trim().toLowerCase();
    const cacheKey = `support_threads_${memberDocId || normalizedEmail || 'me'}`;
    const byEmail = new Map<string, SupportThread>();
    const byParticipant = new Map<string, SupportThread>();
    const byMember = new Map<string, SupportThread>();
    let disposed = false;
    let hasAuthoritativeEmission = false;
    let hydratedCount = 0;

    if (this.syncService) {
      void this.syncService.readValidCachedEntries<SupportThread>(cacheKey).then((cached) => {
        if (disposed || hasAuthoritativeEmission || !cached) return;
        hydratedCount = cached.length;
        onData(cached);
      });
    }

    const emitMerged = (fromCache: boolean) => {
      if (disposed) return;
      const merged = new Map<string, SupportThread>();
      for (const [id, t] of byEmail) merged.set(id, t);
      for (const [id, t] of byParticipant) merged.set(id, t);
      for (const [id, t] of byMember) merged.set(id, t);
      const list = Array.from(merged.values()).sort((a, b) =>
        (b.lastMessageAt || '').localeCompare(a.lastMessageAt || ''),
      );
      if (fromCache && list.length === 0 && hydratedCount > 0) return;
      if (!fromCache || list.length > 0) {
        hasAuthoritativeEmission = true;
      }
      onData(list);
      if (this.syncService && (!fromCache || list.length > 0)) {
        void this.syncService.saveCachedBundle(cacheKey, list.slice(0, 200));
      }
    };

    const unsubs: Unsubscribe[] = [];
    const db = this.requireDb();

    if (normalizedEmail) {
      const qEmail = query(
        collection(db, FirestoreCollection.SupportThreads),
        where('requesterEmail', '==', normalizedEmail),
        orderBy('lastMessageAt', 'desc'),
        limit(100),
      );
      unsubs.push(
        onSnapshot(
          qEmail,
          (snap) => {
            byEmail.clear();
            for (const d of snap.docs) {
              byEmail.set(d.id, firestoreDocToSupportThread(d));
            }
            emitMerged(Boolean(snap.metadata?.fromCache));
          },
          (err) => onError?.(err),
        ),
      );

      // Single-field array-contains query requires no composite index; emitMerged sorts by lastMessageAt desc.
      const qParticipant = query(
        collection(db, FirestoreCollection.SupportThreads),
        where('participantEmails', 'array-contains', normalizedEmail),
        limit(100),
      );
      unsubs.push(
        onSnapshot(
          qParticipant,
          (snap) => {
            byParticipant.clear();
            for (const d of snap.docs) {
              byParticipant.set(d.id, firestoreDocToSupportThread(d));
            }
            emitMerged(Boolean(snap.metadata?.fromCache));
          },
          (err) => onError?.(err),
        ),
      );
    }

    if (memberDocId) {
      const qMember = query(
        collection(db, FirestoreCollection.SupportThreads),
        where('memberDocId', '==', memberDocId),
        orderBy('lastMessageAt', 'desc'),
        limit(100),
      );
      unsubs.push(
        onSnapshot(
          qMember,
          (snap) => {
            byMember.clear();
            for (const d of snap.docs) {
              byMember.set(d.id, firestoreDocToSupportThread(d));
            }
            emitMerged(Boolean(snap.metadata?.fromCache));
          },
          (err) => onError?.(err),
        ),
      );
    }

    return () => {
      disposed = true;
      for (const u of unsubs) u();
    };
  }

  watchThread(
    threadId: string,
    onData: (thread: SupportThread | null) => void,
    onError?: (err: Error) => void,
  ): Unsubscribe {
    const docRef = doc(this.requireDb(), FirestoreCollection.SupportThreads, threadId);
    return onSnapshot(
      docRef,
      (snap) => {
        if (!snap.exists()) {
          onData(null);
          return;
        }
        onData(firestoreDocToSupportThread(snap));
      },
      (err) => onError?.(err),
    );
  }

  watchMessages(
    threadId: string,
    onData: (messages: SupportMessage[], meta?: SupportMessagesSnapshotMeta) => void,
    onError?: (err: Error) => void,
  ): Unsubscribe {
    const q = query(
      collection(
        this.requireDb(),
        FirestoreCollection.SupportThreads,
        threadId,
        FirestoreSubcollection.Messages,
      ),
      orderBy('createdAt', 'desc'),
      limit(CHAT_MESSAGE_CACHE_LIMIT),
    );
    if (this.syncService) {
      return this.syncService.watchCachedRealtime<SupportMessage>({
        cacheKey: `support_messages_${threadId}`,
        firestoreQuery: q,
        docConverter: firestoreDocToSupportMessage,
        transform: (items) => [...items].reverse(),
        maxCachedEntries: CHAT_MESSAGE_CACHE_LIMIT,
        keepTail: true,
        includeMetadataChanges: true,
        onData: (messages, meta) => onData(messages, meta),
        onError,
      });
    }
    return onSnapshot(
      q,
      { includeMetadataChanges: true },
      (snap) => {
        const docMeta: Record<string, { fromCache: boolean; hasPendingWrites: boolean }> = {};
        const messages = snap.docs
          .map((d) => {
            docMeta[d.id] = {
              fromCache: d.metadata.fromCache,
              hasPendingWrites: d.metadata.hasPendingWrites,
            };
            return firestoreDocToSupportMessage(d);
          })
          .reverse();
        onData(messages, {
          fromCache: snap.metadata.fromCache,
          hasPendingWrites: snap.metadata.hasPendingWrites,
          docMeta,
        });
      },
      (err) => onError?.(err),
    );
  }

  watchInternalNotes(
    threadId: string,
    onData: (notes: SupportInternalNote[]) => void,
    onError?: (err: Error) => void,
  ): Unsubscribe {
    const q = query(
      collection(
        this.requireDb(),
        FirestoreCollection.SupportThreads,
        threadId,
        FirestoreSubcollection.InternalNotes,
      ),
      orderBy('createdAt', 'asc'),
      limit(300),
    );
    return onSnapshot(
      q,
      (snap) => onData(snap.docs.map((d) => firestoreDocToSupportInternalNote(d))),
      (err) => onError?.(err),
    );
  }

  watchReplyDraft(
    threadId: string,
    onData: (draft: SupportReplyDraft | null) => void,
    onError?: (err: Error) => void,
  ): Unsubscribe {
    const draftRef = doc(
      this.requireDb(),
      FirestoreCollection.SupportThreads,
      threadId,
      FirestoreSubcollection.Drafts,
      SUPPORT_REPLY_DRAFT_DOC_ID,
    );
    return onSnapshot(
      draftRef,
      (snap) => {
        if (!snap.exists()) {
          onData(null);
          return;
        }
        onData(firestoreDocToSupportReplyDraft(snap));
      },
      (err) => onError?.(err),
    );
  }

  watchAdminsDirectory(
    onData: (admins: SupportAdminOption[]) => void,
    onError?: (err: Error) => void,
  ): Unsubscribe {
    const q = query(
      collection(this.requireDb(), FirestoreCollection.Acl),
      where('isAdmin', '==', true),
    );
    return onSnapshot(
      q,
      (snap) => {
        const list: SupportAdminOption[] = snap.docs
          .map((d) => {
            const acl = d.data() as ACL;
            const memberDocIds = acl.memberDocIds || [];
            let name = d.id;
            for (const mId of memberDocIds) {
              const m = this.dataManager?.members.get(mId);
              if (m?.name?.trim()) {
                name = m.name.trim();
                break;
              }
            }
            return { email: d.id, name, memberDocIds };
          })
          .sort((a, b) => a.name.localeCompare(b.name));
        onData(list);
      },
      (err) => onError?.(err),
    );
  }

  // ---------------------------------------------------------------------------
  // Callable Cloud Functions
  // ---------------------------------------------------------------------------

  async createThread(req: CreateSupportThreadRequest): Promise<CreateSupportThreadResponse> {
    const fn = httpsCallable<CreateSupportThreadRequest, CreateSupportThreadResponse>(
      this.requireFunctions(),
      'createSupportThread',
    );
    return (await fn(req)).data;
  }

  async replyToThread(req: ReplyToSupportThreadRequest): Promise<ReplyToSupportThreadResponse> {
    const fn = httpsCallable<ReplyToSupportThreadRequest, ReplyToSupportThreadResponse>(
      this.requireFunctions(),
      'replyToSupportThread',
    );
    return (await fn(req)).data;
  }

  async editMessage(req: EditSupportMessageRequest): Promise<EditSupportMessageResponse> {
    const fn = httpsCallable<EditSupportMessageRequest, EditSupportMessageResponse>(
      this.requireFunctions(),
      'editSupportMessage',
    );
    return (await fn(req)).data;
  }

  async markMessagesViewed(
    req: MarkSupportMessagesViewedRequest,
  ): Promise<MarkSupportMessagesViewedResponse> {
    const fn = httpsCallable<MarkSupportMessagesViewedRequest, MarkSupportMessagesViewedResponse>(
      this.requireFunctions(),
      'markSupportMessagesViewed',
    );
    return (await fn(req)).data;
  }

  async claimThread(req: ClaimSupportThreadRequest): Promise<ClaimSupportThreadResponse> {
    const fn = httpsCallable<ClaimSupportThreadRequest, ClaimSupportThreadResponse>(
      this.requireFunctions(),
      'claimSupportThread',
    );
    return (await fn(req)).data;
  }

  async handoffThread(req: HandoffSupportThreadRequest): Promise<HandoffSupportThreadResponse> {
    const fn = httpsCallable<HandoffSupportThreadRequest, HandoffSupportThreadResponse>(
      this.requireFunctions(),
      'handoffSupportThread',
    );
    return (await fn(req)).data;
  }

  async updateStatus(
    req: UpdateSupportThreadStatusRequest,
  ): Promise<UpdateSupportThreadStatusResponse> {
    const fn = httpsCallable<UpdateSupportThreadStatusRequest, UpdateSupportThreadStatusResponse>(
      this.requireFunctions(),
      'updateSupportThreadStatus',
    );
    return (await fn(req)).data;
  }

  async addInternalNote(
    req: AddSupportInternalNoteRequest,
  ): Promise<AddSupportInternalNoteResponse> {
    const fn = httpsCallable<AddSupportInternalNoteRequest, AddSupportInternalNoteResponse>(
      this.requireFunctions(),
      'addSupportInternalNote',
    );
    return (await fn(req)).data;
  }

  async saveReplyDraft(
    req: SaveSupportReplyDraftRequest,
  ): Promise<SaveSupportReplyDraftResponse> {
    const fn = httpsCallable<SaveSupportReplyDraftRequest, SaveSupportReplyDraftResponse>(
      this.requireFunctions(),
      'saveSupportReplyDraft',
    );
    return (await fn(req)).data;
  }

  async deleteReplyDraft(
    req: DeleteSupportReplyDraftRequest,
  ): Promise<DeleteSupportReplyDraftResponse> {
    const fn = httpsCallable<DeleteSupportReplyDraftRequest, DeleteSupportReplyDraftResponse>(
      this.requireFunctions(),
      'deleteSupportReplyDraft',
    );
    return (await fn(req)).data;
  }

  async linkMember(req: LinkSupportThreadMemberRequest): Promise<LinkSupportThreadMemberResponse> {
    const fn = httpsCallable<LinkSupportThreadMemberRequest, LinkSupportThreadMemberResponse>(
      this.requireFunctions(),
      'linkSupportThreadMember',
    );
    return (await fn(req)).data;
  }

  async markRead(req: MarkSupportThreadReadRequest): Promise<MarkSupportThreadReadResponse> {
    const fn = httpsCallable<MarkSupportThreadReadRequest, MarkSupportThreadReadResponse>(
      this.requireFunctions(),
      'markSupportThreadRead',
    );
    return (await fn(req)).data;
  }

  async updateSubject(
    req: UpdateSupportThreadSubjectRequest,
  ): Promise<UpdateSupportThreadSubjectResponse> {
    const fn = httpsCallable<UpdateSupportThreadSubjectRequest, UpdateSupportThreadSubjectResponse>(
      this.requireFunctions(),
      'updateSupportThreadSubject',
    );
    return (await fn(req)).data;
  }

  async manualSyncEmails(): Promise<SyncInboundSupportEmailsResponse> {
    const fn = httpsCallable<void, SyncInboundSupportEmailsResponse>(
      this.requireFunctions(),
      'manualSyncSupportEmails',
    );
    return (await fn()).data;
  }

  async deleteAttachment(
    req: DeleteSupportAttachmentRequest,
  ): Promise<DeleteSupportAttachmentResponse> {
    const fn = httpsCallable<DeleteSupportAttachmentRequest, DeleteSupportAttachmentResponse>(
      this.requireFunctions(),
      'deleteSupportAttachment',
    );
    return (await fn(req)).data;
  }

  async analyzeThreadWithAi(
    req: AnalyzeSupportThreadRequest,
  ): Promise<AnalyzeSupportThreadResponse> {
    const fn = httpsCallable<AnalyzeSupportThreadRequest, AnalyzeSupportThreadResponse>(
      this.requireFunctions(),
      'analyzeSupportThreadWithAi',
    );
    return (await fn(req)).data;
  }

  async suggestMergeCandidates(
    req: SuggestSupportMergeRequest,
  ): Promise<SuggestSupportMergeResponse> {
    const fn = httpsCallable<SuggestSupportMergeRequest, SuggestSupportMergeResponse>(
      this.requireFunctions(),
      'suggestSupportMergeCandidates',
    );
    return (await fn(req)).data;
  }

  async mergeThreads(req: MergeSupportThreadsRequest): Promise<MergeSupportThreadsResponse> {
    const fn = httpsCallable<MergeSupportThreadsRequest, MergeSupportThreadsResponse>(
      this.requireFunctions(),
      'mergeSupportThreads',
    );
    return (await fn(req)).data;
  }

  async suggestSplit(req: SuggestSupportSplitRequest): Promise<SuggestSupportSplitResponse> {
    const fn = httpsCallable<SuggestSupportSplitRequest, SuggestSupportSplitResponse>(
      this.requireFunctions(),
      'suggestSupportThreadSplit',
    );
    return (await fn(req)).data;
  }

  async splitThread(req: SplitSupportThreadRequest): Promise<SplitSupportThreadResponse> {
    const fn = httpsCallable<SplitSupportThreadRequest, SplitSupportThreadResponse>(
      this.requireFunctions(),
      'splitSupportThread',
    );
    return (await fn(req)).data;
  }

  async updateParticipants(
    req: UpdateSupportThreadParticipantsRequest,
  ): Promise<UpdateSupportThreadParticipantsResponse> {
    const fn = httpsCallable<
      UpdateSupportThreadParticipantsRequest,
      UpdateSupportThreadParticipantsResponse
    >(this.requireFunctions(), 'updateSupportThreadParticipants');
    return (await fn(req)).data;
  }

  async updateReplyByEmail(
    req: UpdateSupportThreadReplyByEmailRequest,
  ): Promise<UpdateSupportThreadReplyByEmailResponse> {
    const fn = httpsCallable<
      UpdateSupportThreadReplyByEmailRequest,
      UpdateSupportThreadReplyByEmailResponse
    >(this.requireFunctions(), 'updateSupportThreadReplyByEmail');
    return (await fn(req)).data;
  }

  async getAiSkill(): Promise<GetSupportAiSkillResponse> {
    const fn = httpsCallable<void, GetSupportAiSkillResponse>(
      this.requireFunctions(),
      'getSupportAiSkill',
    );
    return (await fn()).data;
  }

  async saveAiSkill(req: SaveSupportAiSkillRequest): Promise<SaveSupportAiSkillResponse> {
    const fn = httpsCallable<SaveSupportAiSkillRequest, SaveSupportAiSkillResponse>(
      this.requireFunctions(),
      'saveSupportAiSkill',
    );
    return (await fn(req)).data;
  }

  // ---------------------------------------------------------------------------
  // Firebase Storage Attachment Helpers
  // ---------------------------------------------------------------------------

  async uploadAttachment(
    file: File,
    target: { threadId: string } | { pendingOwnerEmail: string },
  ): Promise<SupportAttachment> {
    if (file.size > MAX_UPLOAD_BYTES) {
      throw new Error(`"${file.name}" exceeds the 10 MB file size limit.`);
    }
    if (!ALLOWED_UPLOAD_TYPES.has(file.type)) {
      throw new Error(`Unsupported file type "${file.type}". Please attach PNG, JPG, WebP, GIF, or PDF.`);
    }
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const safeName = file.name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120);
    const storagePath =
      'threadId' in target
        ? `support/${target.threadId}/attachments/${id}_${safeName}`
        : `support/pending/${target.pendingOwnerEmail.trim().toLowerCase()}/${id}_${safeName}`;

    const storageRef = ref(this.requireStorage(), storagePath);
    await uploadBytes(storageRef, file, { contentType: file.type });

    // Pre-cache download URL immediately so composer chips & optimistic messages preview without flicker
    try {
      const url = await getDownloadURL(storageRef);
      this.urlCache.set(storagePath, url);
    } catch {
      // Non-fatal: callers can still resolve later via getAttachmentDownloadUrl
    }

    return {
      id,
      fileName: file.name,
      contentType: file.type,
      sizeBytes: file.size,
      storagePath,
    };
  }

  /**
   * Best-effort cleanup of an unsent/pending attachment in Firebase Storage.
   * Evicts any cached download URL and ignores missing/unauthorized objects.
   */
  async deleteStorageFile(storagePath: string): Promise<void> {
    if (!storagePath) return;
    this.urlCache.delete(storagePath);
    if (!this.storage) return;
    try {
      await deleteObject(ref(this.storage, storagePath));
    } catch {
      // Best-effort cleanup; ignore already-deleted or restricted objects
    }
  }

  getCachedAttachmentUrl(storagePath: string): string | undefined {
    return this.urlCache.get(storagePath);
  }

  async getAttachmentDownloadUrl(storagePath: string): Promise<string> {
    const cached = this.urlCache.get(storagePath);
    if (cached) return cached;
    const url = await getDownloadURL(ref(this.requireStorage(), storagePath));
    this.urlCache.set(storagePath, url);
    return url;
  }
}
