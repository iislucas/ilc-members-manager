/* school-chat.service.ts
 *
 * Signal-first Angular service wrapping Firestore real-time listeners,
 * Firebase Storage image attachment uploads, and Callable Cloud Functions
 * for School Chat (shared channels + private student-to-managers DMs).
 */

import { computed, inject, Injectable } from '@angular/core';
import {
  collection,
  doc,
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
import { NotificationService } from '../notification.service';
import { FirestoreCollection, FirestoreSubcollection } from '../../../functions/src/data-model/collections';
import { NotificationKind } from '../../../functions/src/data-model/notifications';
import { School } from '../../../functions/src/data-model/schools';
import { Member, firestoreDocToMember } from '../../../functions/src/data-model/members';
import {
  DeleteSchoolChatMessageRequest,
  DeleteSchoolChatMessageResponse,
  EditSchoolChatMessageRequest,
  EditSchoolChatMessageResponse,
  EnsureSchoolStudentDmRequest,
  EnsureSchoolStudentDmResponse,
  MarkSchoolChatReadRequest,
  MarkSchoolChatReadResponse,
  SaveSchoolChatChannelRequest,
  SaveSchoolChatChannelResponse,
  SchoolChatAttachment,
  SchoolChatChannel,
  SchoolChatChannelKind,
  SchoolChatMemberState,
  SchoolChatMessage,
  SendSchoolChatMessageRequest,
  SendSchoolChatMessageResponse,
  SetSchoolChatEnabledRequest,
  SetSchoolChatEnabledResponse,
  ToggleSchoolChatReactionRequest,
  ToggleSchoolChatReactionResponse,
  UpdateSchoolChatSubscriptionRequest,
  UpdateSchoolChatSubscriptionResponse,
  buildStudentDmChannelId,
  firestoreDocToSchoolChatChannel,
  firestoreDocToSchoolChatMemberState,
  firestoreDocToSchoolChatMessage,
} from '../../../functions/src/data-model/school-chat';

export interface SchoolChatAccessEntry {
  school: School;
  isManager: boolean;
  isStudent: boolean;
  /** The active memberDocId for this user within this school. */
  memberDocId: string;
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

@Injectable({ providedIn: 'root' })
export class SchoolChatService {
  private firebaseState = inject(FirebaseStateService);
  private dataManager = inject(DataManagerService, { optional: true });
  private notificationService = inject(NotificationService, { optional: true });

  private db = this.firebaseState.app ? getFirestore(this.firebaseState.app) : null;
  private functions = this.firebaseState.app ? getFunctions(this.firebaseState.app) : null;
  private storage = this.firebaseState.app ? getStorage(this.firebaseState.app) : null;
  private urlCache = new Map<string, string>();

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

      const isManager = managedSet.has(school.docId);
      const matchingStudentProfile = profiles.find(
        (m) =>
          (m.primarySchoolDocId && m.primarySchoolDocId === school.docId) ||
          (school.schoolId && m.primarySchoolId && m.primarySchoolId === school.schoolId),
      );
      const isStudent = Boolean(matchingStudentProfile);
      if (!isManager && !isStudent) continue;

      const memberDocId =
        matchingStudentProfile?.docId || user.member?.docId || profiles[0]?.docId || '';
      result.push({ school, isManager, isStudent, memberDocId });
    }

    return result.sort((a, b) => a.school.schoolName.localeCompare(b.school.schoolName));
  });

  readonly hasChatAccess = computed(() => this.accessibleChatSchools().length > 0);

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
   * Real-time listener for a school's chat channels & DMs.
   * - Managers & Admins listen to the full `chat_channels` collection (shared channels + all student DMs).
   * - Students listen to shared channels (`kind == 'channel'`) + their own deterministic DM doc(s).
   */
  watchSchoolChannels(
    schoolDocId: string,
    isManagerOrAdmin: boolean,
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
        // DMs sorted by most recent message first, then student name
        const aTime = a.lastMessageAt || '';
        const bTime = b.lastMessageAt || '';
        if (aTime !== bTime) return bTime.localeCompare(aTime);
        return a.name.localeCompare(b.name);
      });
    };

    if (isManagerOrAdmin) {
      return onSnapshot(
        channelsCol,
        (snap) => {
          onData(sortChannels(snap.docs.map((d) => firestoreDocToSchoolChatChannel(d))));
        },
        (err) => onError?.(err),
      );
    }

    // Student listener: shared channels + own deterministic DM doc(s)
    const sharedById = new Map<string, SchoolChatChannel>();
    const dmById = new Map<string, SchoolChatChannel>();
    const emit = () => {
      const merged = new Map<string, SchoolChatChannel>();
      for (const [k, v] of sharedById) merged.set(k, v);
      for (const [k, v] of dmById) merged.set(k, v);
      onData(sortChannels(Array.from(merged.values())));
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
          emit();
        },
        (err) => onError?.(err),
      ),
    );

    const uniqueIds = Array.from(new Set(myMemberDocIds.filter((id) => id.trim().length > 0)));
    for (const memberDocId of uniqueIds) {
      const dmId = buildStudentDmChannelId(memberDocId);
      const dmRef = doc(channelsCol, dmId);
      unsubs.push(
        onSnapshot(
          dmRef,
          (snap) => {
            if (snap.exists()) {
              dmById.set(snap.id, firestoreDocToSchoolChatChannel(snap));
            } else {
              dmById.delete(dmId);
            }
            emit();
          },
          () => {
            // Permission error on a non-existent DM doc before first creation is expected; ignore quietly
          },
        ),
      );
    }

    return () => {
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
        onData(snap.exists() ? firestoreDocToSchoolChatMemberState(snap) : null);
      },
      (err) => onError?.(err),
    );
  }

  /** Real-time listener for messages in a channel (newest `maxCount`, returned oldest -> newest). */
  watchChannelMessages(
    schoolDocId: string,
    channelId: string,
    onData: (messages: SchoolChatMessage[]) => void,
    onError?: (err: Error) => void,
    maxCount = 150,
  ): Unsubscribe {
    const db = this.requireDb();
    const msgsQuery = query(
      collection(
        db,
        FirestoreCollection.Schools,
        schoolDocId,
        FirestoreSubcollection.ChatChannels,
        channelId,
        FirestoreSubcollection.Messages,
      ),
      orderBy('createdAt', 'desc'),
      limit(maxCount),
    );
    return onSnapshot(
      msgsQuery,
      (snap) => {
        const list = snap.docs.map((d) => firestoreDocToSchoolChatMessage(d)).reverse();
        onData(list);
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

  async deleteMessage(
    req: DeleteSchoolChatMessageRequest,
  ): Promise<DeleteSchoolChatMessageResponse> {
    const fn = httpsCallable<DeleteSchoolChatMessageRequest, DeleteSchoolChatMessageResponse>(
      this.requireFunctions(),
      'deleteSchoolChatMessage',
    );
    const res = await fn(req);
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
