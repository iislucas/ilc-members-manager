/* school-chat.service.ts
 *
 * Signal-first Angular service wrapping Firestore real-time listeners (with
 * race-free IndexedDB caching of channels, threads, and the latest 1000 messages
 * per thread via IncrementalSyncService), Firebase Storage image uploads, and
 * Callable Cloud Functions for 3-level School Chat:
 *   Level 1: Channel (`/schools/{schoolDocId}/chat_channels/{channelId}`)
 *   Level 2: Thread  (`.../chat_channels/{channelId}/threads/{threadId}`)
 *   Level 3: Message (`.../threads/{threadId}/messages/{messageId}`)
 */

import { computed, effect, inject, Injectable, Injector } from '@angular/core';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  limit,
  onSnapshot,
  orderBy,
  query,
  Unsubscribe,
  where,
} from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { getDownloadURL, getStorage, ref, uploadBytes } from 'firebase/storage';
import { FirebaseStateService } from '../firebase-state.service';
import { DataManagerService } from '../data-manager.service';
import { FindInstructorsService } from '../find-instructors.service';
import { NotificationService } from '../notification.service';
import {
  CHAT_MESSAGE_CACHE_LIMIT,
  IncrementalSyncService,
} from '../incremental-sync.service';
import { FirestoreCollection, FirestoreSubcollection } from '../../../functions/src/data-model/collections';
import { NotificationKind } from '../../../functions/src/data-model/notifications';
import { School } from '../../../functions/src/data-model/schools';
import { Member, firestoreDocToMember } from '../../../functions/src/data-model/members';
import {
  CreateSchoolChatThreadRequest,
  CreateSchoolChatThreadResponse,
  DELETED_VAULT_DOC_ID,
  DELETED_VAULT_SUBCOLLECTION,
  DeleteSchoolChatMessageRequest,
  DeleteSchoolChatMessageResponse,
  EditSchoolChatMessageRequest,
  EditSchoolChatMessageResponse,
  EnsureSchoolStudentDmRequest,
  EnsureSchoolStudentDmResponse,
  MarkSchoolChatReadRequest,
  MarkSchoolChatReadResponse,
  RestoreSchoolChatMessageRequest,
  RestoreSchoolChatMessageResponse,
  SaveSchoolChatChannelRequest,
  SaveSchoolChatChannelResponse,
  SchoolChatAttachment,
  SchoolChatChannel,
  SchoolChatChannelKind,
  SchoolChatDeletedSnapshot,
  SchoolChatMemberState,
  SchoolChatMessage,
  SchoolChatThread,
  SendSchoolChatMessageRequest,
  SendSchoolChatMessageResponse,
  SetSchoolChatEnabledRequest,
  SetSchoolChatEnabledResponse,
  ToggleSchoolChatReactionRequest,
  ToggleSchoolChatReactionResponse,
  UpdateSchoolChatSubscriptionRequest,
  UpdateSchoolChatSubscriptionResponse,
  UpdateSchoolChatThreadTitleRequest,
  UpdateSchoolChatThreadTitleResponse,
  firestoreDocToSchoolChatChannel,
  firestoreDocToSchoolChatMemberState,
  firestoreDocToSchoolChatMessage,
  firestoreDocToSchoolChatThread,
} from '../../../functions/src/data-model/school-chat';

export interface SchoolChatAccessEntry {
  school: School;
  isManager: boolean;
  isStudent: boolean;
  /** The active memberDocId for this user within this school. */
  memberDocId: string;
}

export interface SchoolChatInstructorEntry {
  memberDocId: string;
  instructorId: string;
  name: string;
  isOwner: boolean;
  photoUrl?: string;
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

@Injectable({ providedIn: 'root' })
export class SchoolChatService {
  private firebaseState = inject(FirebaseStateService);
  private dataManager = inject(DataManagerService, { optional: true });
  private findInstructors = inject(FindInstructorsService, { optional: true });
  private notificationService = inject(NotificationService, { optional: true });
  private injector = inject(Injector);

  private db = this.firebaseState.app ? getFirestore(this.firebaseState.app) : null;
  private functions = this.firebaseState.app ? getFunctions(this.firebaseState.app) : null;
  private storage = this.firebaseState.app ? getStorage(this.firebaseState.app) : null;
  private urlCache = new Map<string, string>();

  // Synchronous in-memory caches so switching channels & threads renders on frame 0
  // without waiting for IndexedDB or Firestore network round-trips.
  private channelsMemoryCache = new Map<string, SchoolChatChannel[]>();
  private threadsMemoryCache = new Map<string, SchoolChatThread[]>();
  private messagesMemoryCache = new Map<string, SchoolChatMessage[]>();
  private memberStateMemoryCache = new Map<string, SchoolChatMemberState | null>();
  private deletedSnapshotCache = new Map<string, SchoolChatDeletedSnapshot | null>();
  private cachedUid: string | null = null;

  constructor() {
    effect(() => {
      const uid = this.firebaseState.user()?.firebaseUser?.uid ?? null;
      if (uid !== this.cachedUid) {
        this.cachedUid = uid;
        this.clearMemoryCaches();
      }
    });
  }

  clearMemoryCaches(): void {
    this.channelsMemoryCache.clear();
    this.threadsMemoryCache.clear();
    this.messagesMemoryCache.clear();
    this.memberStateMemoryCache.clear();
    this.deletedSnapshotCache.clear();
  }

  private get syncService(): IncrementalSyncService | null {
    if (!this.firebaseState.app) return null;
    try {
      return this.injector.get(IncrementalSyncService, null);
    } catch {
      return null;
    }
  }

  /**
   * Opted-in schools that the signed-in user belongs to (as a student) or
   * owns/manages. Drives the "Chat" card in the "Me" tab and the school switcher.
   */
  readonly accessibleChatSchools = computed<SchoolChatAccessEntry[]>(() => {
    const user = this.firebaseState.user();
    if (!user || !this.dataManager) return [];

    const allSchools = this.dataManager.schools.entries();
    const managedSet = new Set(user.schoolsManaged || []);
    const profiles =
      user.memberProfiles && user.memberProfiles.length > 0
        ? user.memberProfiles
        : user.member
          ? [user.member]
          : [];

    const result: SchoolChatAccessEntry[] = [];
    for (const school of allSchools) {
      if (!school.chatEnabled) continue;

      const schoolManagerInstIds = new Set(
        [school.ownerInstructorId, ...(school.managerInstructorIds || [])]
          .map((id) => String(id || '').trim().toUpperCase())
          .filter(Boolean),
      );
      const matchingManagerProfile = profiles.find(
        (m) =>
          (school.ownerMemberDocId && m.docId === school.ownerMemberDocId) ||
          (m.instructorId && schoolManagerInstIds.has(m.instructorId.trim().toUpperCase())),
      );
      const isManager =
        managedSet.has(school.docId) ||
        Boolean(school.schoolId && managedSet.has(school.schoolId)) ||
        Boolean(matchingManagerProfile);

      const matchingStudentProfile = profiles.find(
        (m) =>
          (m.primarySchoolDocId && m.primarySchoolDocId === school.docId) ||
          (school.schoolId && m.primarySchoolId && m.primarySchoolId === school.schoolId),
      );
      const isStudent = Boolean(matchingStudentProfile);
      if (!isManager && !isStudent) continue;

      const memberDocId =
        (isManager ? matchingManagerProfile?.docId : undefined) ||
        matchingStudentProfile?.docId ||
        user.member?.docId ||
        profiles[0]?.docId ||
        '';
      result.push({ school, isManager, isStudent, memberDocId });
    }

    return result.sort((a, b) => a.school.schoolName.localeCompare(b.school.schoolName));
  });

  readonly hasChatAccess = computed(() => this.accessibleChatSchools().length > 0);

  /**
   * Resolves the unique instructors & managers for a school (owner first, then
   * additional managers alphabetically), deduplicated by `memberDocId`.
   * Used to list individual 1:1 Direct Message targets in the chat sidebar.
   */
  getSchoolInstructors(school: School | null | undefined): SchoolChatInstructorEntry[] {
    if (!school) return [];
    const instructorsSet = this.findInstructors?.instructors ?? this.dataManager?.instructors;
    const membersSet = this.dataManager?.members;
    const seen = new Set<string>();
    const entries: SchoolChatInstructorEntry[] = [];

    const resolveByInstructorId = (instId: string) => {
      const trimmed = (instId || '').trim();
      if (!trimmed) return null;
      return (
        instructorsSet?.get(trimmed) ||
        instructorsSet?.entries().find((i) => i.instructorId === trimmed) ||
        null
      );
    };

    const resolveByMemberDocId = (docId: string) => {
      const trimmed = (docId || '').trim();
      if (!trimmed) return null;
      return (
        instructorsSet?.entries().find((i) => i.docId === trimmed) ||
        membersSet?.get(trimmed) ||
        null
      );
    };

    const pushEntry = (params: {
      memberDocId: string;
      instructorId: string;
      name: string;
      isOwner: boolean;
      photoUrl?: string;
    }) => {
      const key = params.memberDocId.trim();
      if (!key || seen.has(key)) return;
      seen.add(key);
      entries.push({
        memberDocId: key,
        instructorId: params.instructorId.trim(),
        name: params.name.trim() || 'School Instructor',
        isOwner: params.isOwner,
        photoUrl: params.photoUrl,
      });
    };

    // 1. School owner
    const ownerByInst = resolveByInstructorId(school.ownerInstructorId);
    const ownerByDoc = resolveByMemberDocId(school.ownerMemberDocId);
    const ownerDocId = (school.ownerMemberDocId || ownerByInst?.docId || '').trim();
    if (ownerDocId) {
      pushEntry({
        memberDocId: ownerDocId,
        instructorId: school.ownerInstructorId || ownerByInst?.instructorId || '',
        name: ownerByInst?.name || ownerByDoc?.name || 'School Instructor',
        isOwner: true,
        photoUrl: ownerByInst?.publicProfileImageThumbUrl || ownerByDoc?.publicProfileImageThumbUrl || undefined,
      });
    }

    // 2. School managers
    const managerEntries: SchoolChatInstructorEntry[] = [];
    for (const mgrInstId of school.managerInstructorIds || []) {
      const trimmedId = (mgrInstId || '').trim();
      if (!trimmedId) continue;
      const inst = resolveByInstructorId(trimmedId);
      const memberDocId = inst?.docId?.trim() || '';
      if (!memberDocId || seen.has(memberDocId)) continue;
      seen.add(memberDocId);
      managerEntries.push({
        memberDocId,
        instructorId: trimmedId,
        name: inst?.name?.trim() || `Instructor #${trimmedId}`,
        isOwner: false,
        photoUrl: inst?.publicProfileImageThumbUrl || undefined,
      });
    }
    managerEntries.sort((a, b) => a.name.localeCompare(b.name));
    entries.push(...managerEntries);

    return entries;
  }

  /** Total unread School Chat notifications for the signed-in member (for Home card / nav badge). */
  readonly unreadChatCount = computed(() => {
    const notifs = this.notificationService?.notifications() ?? [];
    let count = 0;
    for (const n of notifs) {
      if (!n.dismissed && n.kind === NotificationKind.SchoolChatMessage) {
        count++;
      }
    }
    return count;
  });

  private requireDb() {
    if (!this.db) throw new Error('Firestore is not initialized.');
    return this.db;
  }

  private requireFunctions() {
    if (!this.functions) throw new Error('Cloud Functions is not initialized.');
    return this.functions;
  }

  private requireStorage() {
    if (!this.storage) throw new Error('Firebase Storage is not initialized.');
    return this.storage;
  }

  /**
   * Real-time listener for a school's shared channels + the user's own 1:1 DMs
   * (backed by synchronous in-memory cache + IndexedDB persistence).
   */
  watchSchoolChannels(
    schoolDocId: string,
    _isManagerOrAdmin: boolean,
    myMemberDocIds: string[],
    onData: (channels: SchoolChatChannel[]) => void,
    onError?: (err: Error) => void,
  ): Unsubscribe {
    const db = this.requireDb();
    const channelsCol = collection(
      db,
      FirestoreCollection.Schools,
      schoolDocId,
      FirestoreSubcollection.ChatChannels,
    );

    const sortChannels = (items: SchoolChatChannel[]): SchoolChatChannel[] => {
      return [...items].sort((a, b) => {
        if (a.kind !== b.kind) {
          return a.kind === SchoolChatChannelKind.Channel ? -1 : 1;
        }
        if (a.kind === SchoolChatChannelKind.Channel) {
          if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
          return a.name.localeCompare(b.name);
        }
        const aTime = a.lastMessageAt || '';
        const bTime = b.lastMessageAt || '';
        if (aTime !== bTime) return bTime.localeCompare(aTime);
        return a.name.localeCompare(b.name);
      });
    };

    const uniqueIds = Array.from(new Set(myMemberDocIds.filter((id) => id.trim().length > 0))).sort();
    const cacheKey = `chat_channels_v2_${schoolDocId}_${uniqueIds.join('_') || 'anon'}`;

    const memCached = this.channelsMemoryCache.get(cacheKey);
    if (memCached) {
      onData(memCached);
    }

    const sharedById = new Map<string, SchoolChatChannel>();
    const dmByProfile = new Map<string, Map<string, SchoolChatChannel>>();
    let disposed = false;
    let hasAuthoritativeEmission = false;
    let hydratedCount = memCached?.length ?? 0;
    let persistTimer: ReturnType<typeof setTimeout> | null = null;

    if (this.syncService && !memCached) {
      void this.syncService.readValidCachedEntries<SchoolChatChannel>(cacheKey).then((cached) => {
        if (disposed || hasAuthoritativeEmission || !cached) return;
        const sorted = sortChannels(cached);
        hydratedCount = sorted.length;
        this.channelsMemoryCache.set(cacheKey, sorted);
        onData(sorted);
      });
    }

    const emit = (fromCache: boolean) => {
      if (disposed) return;
      const merged = new Map<string, SchoolChatChannel>();
      for (const [k, v] of sharedById) merged.set(k, v);
      for (const profileMap of dmByProfile.values()) {
        for (const [k, v] of profileMap) merged.set(k, v);
      }
      const list = sortChannels(Array.from(merged.values()));
      if (fromCache && list.length === 0 && hydratedCount > 0) return;
      if (!fromCache || list.length > 0) {
        hasAuthoritativeEmission = true;
      }
      this.channelsMemoryCache.set(cacheKey, list);
      onData(list);
      if (this.syncService && (!fromCache || list.length > 0)) {
        if (persistTimer) clearTimeout(persistTimer);
        persistTimer = setTimeout(() => {
          persistTimer = null;
          if (!disposed && this.syncService) {
            void this.syncService.saveCachedBundle(cacheKey, list);
          }
        }, 150);
      }
    };

    const unsubs: Unsubscribe[] = [];
    const sharedQuery = query(channelsCol, where('kind', '==', SchoolChatChannelKind.Channel));
    unsubs.push(
      onSnapshot(
        sharedQuery,
        (snap) => {
          sharedById.clear();
          for (const d of snap.docs) {
            sharedById.set(d.id, firestoreDocToSchoolChatChannel(d));
          }
          emit(Boolean(snap.metadata?.fromCache));
        },
        (err) => onError?.(err),
      ),
    );

    for (const memberDocId of uniqueIds) {
      const dmQuery = query(
        channelsCol,
        where('participantMemberDocIds', 'array-contains', memberDocId),
      );
      unsubs.push(
        onSnapshot(
          dmQuery,
          (snap) => {
            const nextMap = new Map<string, SchoolChatChannel>();
            for (const d of snap.docs) {
              nextMap.set(d.id, firestoreDocToSchoolChatChannel(d));
            }
            dmByProfile.set(memberDocId, nextMap);
            emit(Boolean(snap.metadata?.fromCache));
          },
          (err) => {
            console.warn('SchoolChatService: DM query snapshot error:', err);
          },
        ),
      );
    }

    return () => {
      disposed = true;
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      for (const u of unsubs) u();
    };
  }

  /** Real-time listener for the current member's subscription & last-read state in a school. */
  watchMemberState(
    schoolDocId: string,
    memberDocId: string,
    onData: (state: SchoolChatMemberState | null) => void,
    onError?: (err: Error) => void,
  ): Unsubscribe {
    if (!memberDocId) {
      onData(null);
      return () => {};
    }
    const cacheKey = `${schoolDocId}/${memberDocId}`;
    if (this.memberStateMemoryCache.has(cacheKey)) {
      onData(this.memberStateMemoryCache.get(cacheKey) ?? null);
    }
    const db = this.requireDb();
    const stateRef = doc(
      db,
      FirestoreCollection.Schools,
      schoolDocId,
      FirestoreSubcollection.ChatMemberStates,
      memberDocId,
    );
    return onSnapshot(
      stateRef,
      (snap) => {
        const state = snap.exists() ? firestoreDocToSchoolChatMemberState(snap) : null;
        this.memberStateMemoryCache.set(cacheKey, state);
        onData(state);
      },
      (err) => onError?.(err),
    );
  }

  /**
   * Real-time listener for Level 2 threads/topics in a channel (newest activity first),
   * backed by synchronous in-memory cache + IndexedDB sync.
   */
  watchChannelThreads(
    schoolDocId: string,
    channelId: string,
    onData: (threads: SchoolChatThread[]) => void,
    onError?: (err: Error) => void,
    maxCount = 200,
  ): Unsubscribe {
    const cacheKey = `chat_threads_${schoolDocId}_${channelId}`;
    const memCached = this.threadsMemoryCache.get(cacheKey);
    if (memCached) {
      onData(memCached);
    }
    const emit = (threads: SchoolChatThread[]) => {
      this.threadsMemoryCache.set(cacheKey, threads);
      onData(threads);
    };

    const db = this.requireDb();
    const threadsQuery = query(
      collection(
        db,
        FirestoreCollection.Schools,
        schoolDocId,
        FirestoreSubcollection.ChatChannels,
        channelId,
        FirestoreSubcollection.Threads,
      ),
      orderBy('lastMessageAt', 'desc'),
      limit(maxCount),
    );
    if (this.syncService) {
      return this.syncService.watchCachedRealtime<SchoolChatThread>({
        cacheKey,
        firestoreQuery: threadsQuery,
        docConverter: firestoreDocToSchoolChatThread,
        maxCachedEntries: maxCount,
        keepTail: false,
        onData: emit,
        onError,
      });
    }
    return onSnapshot(
      threadsQuery,
      (snap) => {
        emit(snap.docs.map((d) => firestoreDocToSchoolChatThread(d)));
      },
      (err) => onError?.(err),
    );
  }

  /**
   * Real-time listener for Level 3 messages in a thread (up to the latest 1000 messages,
   * returned oldest -> newest), backed by synchronous in-memory cache + IndexedDB sync.
   */
  watchThreadMessages(
    schoolDocId: string,
    channelId: string,
    threadId: string,
    onData: (messages: SchoolChatMessage[]) => void,
    onError?: (err: Error) => void,
    maxCount = CHAT_MESSAGE_CACHE_LIMIT,
  ): Unsubscribe {
    const cacheKey = `chat_messages_${schoolDocId}_${channelId}_${threadId}`;
    const memCached = this.messagesMemoryCache.get(cacheKey);
    if (memCached) {
      onData(memCached);
    }
    const emit = (messages: SchoolChatMessage[]) => {
      this.messagesMemoryCache.set(cacheKey, messages);
      onData(messages);
    };

    const db = this.requireDb();
    const msgsQuery = query(
      collection(
        db,
        FirestoreCollection.Schools,
        schoolDocId,
        FirestoreSubcollection.ChatChannels,
        channelId,
        FirestoreSubcollection.Threads,
        threadId,
        FirestoreSubcollection.Messages,
      ),
      orderBy('createdAt', 'desc'),
      limit(maxCount),
    );
    if (this.syncService) {
      return this.syncService.watchCachedRealtime<SchoolChatMessage>({
        cacheKey,
        firestoreQuery: msgsQuery,
        docConverter: firestoreDocToSchoolChatMessage,
        transform: (items) => [...items].reverse(),
        maxCachedEntries: maxCount,
        keepTail: true,
        onData: emit,
        onError,
      });
    }
    return onSnapshot(
      msgsQuery,
      (snap) => {
        const list = snap.docs.map((d) => firestoreDocToSchoolChatMessage(d)).reverse();
        emit(list);
      },
      (err) => onError?.(err),
    );
  }

  /** Loads the list of students in a school (for managers starting a direct message). */
  async getSchoolStudents(schoolDocId: string): Promise<Member[]> {
    const db = this.requireDb();
    const snap = await getDocs(
      collection(db, FirestoreCollection.Schools, schoolDocId, FirestoreSubcollection.Members),
    );
    return snap.docs
      .map((d) => firestoreDocToMember(d))
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  }

  /** Uploads a chat image attachment to Firebase Storage under the channel prefix. */
  async uploadChatImage(
    schoolDocId: string,
    channelId: string,
    file: File,
  ): Promise<SchoolChatAttachment> {
    if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
      throw new Error('Only JPEG, PNG, WebP, and GIF images are supported.');
    }
    if (file.size > MAX_IMAGE_BYTES) {
      throw new Error('Image must be smaller than 10 MB.');
    }
    const storage = this.requireStorage();
    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().slice(0, 12)
        : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 100) || 'image.jpg';
    const storagePath = `schools/${schoolDocId}/chat/${channelId}/${id}_${safeName}`;
    const storageRef = ref(storage, storagePath);
    await uploadBytes(storageRef, file, { contentType: file.type });
    const url = await getDownloadURL(storageRef);
    this.urlCache.set(storagePath, url);
    return {
      id,
      fileName: file.name,
      contentType: file.type,
      sizeBytes: file.size,
      storagePath,
    };
  }

  /** Returns a previously cached download URL without triggering network I/O. */
  getCachedAttachmentUrl(storagePath: string): string | undefined {
    return this.urlCache.get(storagePath);
  }

  /** Resolves and caches a Firebase Storage download URL for a chat image attachment. */
  async getAttachmentUrl(storagePath: string): Promise<string> {
    const cached = this.urlCache.get(storagePath);
    if (cached) return cached;
    const storage = this.requireStorage();
    const url = await getDownloadURL(ref(storage, storagePath));
    this.urlCache.set(storagePath, url);
    return url;
  }

  // -------------------------------------------------------------------------
  // Callable Cloud Function Wrappers
  // -------------------------------------------------------------------------

  async setSchoolChatEnabled(
    req: SetSchoolChatEnabledRequest,
  ): Promise<SetSchoolChatEnabledResponse> {
    const fn = httpsCallable<SetSchoolChatEnabledRequest, SetSchoolChatEnabledResponse>(
      this.requireFunctions(),
      'setSchoolChatEnabled',
    );
    const res = await fn(req);
    return res.data;
  }

  async saveChannel(req: SaveSchoolChatChannelRequest): Promise<SaveSchoolChatChannelResponse> {
    const fn = httpsCallable<SaveSchoolChatChannelRequest, SaveSchoolChatChannelResponse>(
      this.requireFunctions(),
      'saveSchoolChatChannel',
    );
    const res = await fn(req);
    return res.data;
  }

  async ensureStudentDm(
    req: EnsureSchoolStudentDmRequest,
  ): Promise<EnsureSchoolStudentDmResponse> {
    const fn = httpsCallable<EnsureSchoolStudentDmRequest, EnsureSchoolStudentDmResponse>(
      this.requireFunctions(),
      'ensureSchoolStudentDm',
    );
    const res = await fn(req);
    return res.data;
  }

  async createThread(
    req: CreateSchoolChatThreadRequest,
  ): Promise<CreateSchoolChatThreadResponse> {
    const fn = httpsCallable<CreateSchoolChatThreadRequest, CreateSchoolChatThreadResponse>(
      this.requireFunctions(),
      'createSchoolChatThread',
    );
    const res = await fn(req);
    return res.data;
  }

  async updateThreadTitle(
    req: UpdateSchoolChatThreadTitleRequest,
  ): Promise<UpdateSchoolChatThreadTitleResponse> {
    const fn = httpsCallable<
      UpdateSchoolChatThreadTitleRequest,
      UpdateSchoolChatThreadTitleResponse
    >(this.requireFunctions(), 'updateSchoolChatThreadTitle');
    const res = await fn(req);
    return res.data;
  }

  async sendMessage(req: SendSchoolChatMessageRequest): Promise<SendSchoolChatMessageResponse> {
    const fn = httpsCallable<SendSchoolChatMessageRequest, SendSchoolChatMessageResponse>(
      this.requireFunctions(),
      'sendSchoolChatMessage',
    );
    const res = await fn(req);
    return res.data;
  }

  async editMessage(req: EditSchoolChatMessageRequest): Promise<EditSchoolChatMessageResponse> {
    const fn = httpsCallable<EditSchoolChatMessageRequest, EditSchoolChatMessageResponse>(
      this.requireFunctions(),
      'editSchoolChatMessage',
    );
    const res = await fn(req);
    return res.data;
  }

  /**
   * Fetches the private 30-day deleted message snapshot (readable only by the
   * message author, school managers, and HQ admins per firestore.rules).
   */
  async getDeletedMessageSnapshot(
    schoolDocId: string,
    channelId: string,
    threadId: string,
    messageId: string,
  ): Promise<SchoolChatDeletedSnapshot | null> {
    const cacheKey = `${schoolDocId}/${channelId}/${threadId}/${messageId}`;
    if (this.deletedSnapshotCache.has(cacheKey)) {
      return this.deletedSnapshotCache.get(cacheKey) ?? null;
    }
    const db = this.requireDb();
    const vaultRef = doc(
      db,
      FirestoreCollection.Schools,
      schoolDocId,
      FirestoreSubcollection.ChatChannels,
      channelId,
      FirestoreSubcollection.Threads,
      threadId,
      FirestoreSubcollection.Messages,
      messageId,
      DELETED_VAULT_SUBCOLLECTION,
      DELETED_VAULT_DOC_ID,
    );
    const snap = await getDoc(vaultRef);
    const val = snap.exists() ? (snap.data() as SchoolChatDeletedSnapshot) : null;
    this.deletedSnapshotCache.set(cacheKey, val);
    return val;
  }

  async deleteMessage(
    req: DeleteSchoolChatMessageRequest,
  ): Promise<DeleteSchoolChatMessageResponse> {
    const fn = httpsCallable<DeleteSchoolChatMessageRequest, DeleteSchoolChatMessageResponse>(
      this.requireFunctions(),
      'deleteSchoolChatMessage',
    );
    const res = await fn(req);
    this.deletedSnapshotCache.delete(
      `${req.schoolDocId}/${req.channelId}/${req.threadId}/${req.messageId}`,
    );
    return res.data;
  }

  async restoreMessage(
    req: RestoreSchoolChatMessageRequest,
  ): Promise<RestoreSchoolChatMessageResponse> {
    const fn = httpsCallable<RestoreSchoolChatMessageRequest, RestoreSchoolChatMessageResponse>(
      this.requireFunctions(),
      'restoreSchoolChatMessage',
    );
    const res = await fn(req);
    this.deletedSnapshotCache.delete(
      `${req.schoolDocId}/${req.channelId}/${req.threadId}/${req.messageId}`,
    );
    return res.data;
  }

  async toggleReaction(
    req: ToggleSchoolChatReactionRequest,
  ): Promise<ToggleSchoolChatReactionResponse> {
    const fn = httpsCallable<ToggleSchoolChatReactionRequest, ToggleSchoolChatReactionResponse>(
      this.requireFunctions(),
      'toggleSchoolChatReaction',
    );
    const res = await fn(req);
    return res.data;
  }

  async updateSubscription(
    req: UpdateSchoolChatSubscriptionRequest,
  ): Promise<UpdateSchoolChatSubscriptionResponse> {
    const fn = httpsCallable<
      UpdateSchoolChatSubscriptionRequest,
      UpdateSchoolChatSubscriptionResponse
    >(this.requireFunctions(), 'updateSchoolChatSubscription');
    const res = await fn(req);
    return res.data;
  }

  async markRead(req: MarkSchoolChatReadRequest): Promise<MarkSchoolChatReadResponse> {
    const fn = httpsCallable<MarkSchoolChatReadRequest, MarkSchoolChatReadResponse>(
      this.requireFunctions(),
      'markSchoolChatRead',
    );
    const res = await fn(req);
    return res.data;
  }
}
