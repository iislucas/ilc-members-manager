/* class-attendance.service.ts
 *
 * Central Angular service for class check-in and attendance management:
 *   - Student favorite calendars & geolocation preferences (Firestore + localStorage cache)
 *   - Querying `/class_index` for nearby/current classes
 *   - Loading live calendar occurrences via ClassCalendarService
 *   - Recording & cancelling check-ins via server-validated Cloud Functions
 *   - Loading attendance rosters for school owners, instructors, and admins
 */

import { computed, effect, inject, Injectable, Injector, OnDestroy, signal } from '@angular/core';
import {
  collection,
  doc,
  DocumentData,
  DocumentReference,
  Firestore,
  getDoc,
  getDocs,
  getFirestore,
  limit,
  onSnapshot,
  orderBy,
  Query,
  query,
  serverTimestamp,
  setDoc,
  Unsubscribe,
  where,
} from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { FirebaseStateService } from '../firebase-state.service';
import { ClassCalendarService } from '../class-calendar.service';
import { IncrementalSyncService } from '../incremental-sync.service';
import { FirestoreCollection, FirestoreSubcollection } from '../../../functions/src/data-model/collections';
import {
  buildClassCalendarSettingsDocId,
  buildClassIndexDocId,
  buildFavoriteKey,
  buildStudentCalendarSummaryDocId,
  CancelClassCheckInRequest,
  CancelClassCheckInResponse,
  CHECK_IN_PREFERENCES_DOC_ID,
  CheckInFavorite,
  CheckInPreferences,
  CheckInToClassRequest,
  CheckInToClassResponse,
  ClassBalanceGrant,
  ClassBalanceStatus,
  ClassCalendarOwnerType,
  ClassCalendarSettings,
  ClassCheckIn,
  ClassCheckInStatus,
  ClassIndexEntry,
  firestoreDocToCheckInPreferences,
  firestoreDocToClassBalanceGrant,
  firestoreDocToClassCalendarSettings,
  firestoreDocToClassCheckIn,
  firestoreDocToClassIndexEntry,
  firestoreDocToStudentCalendarAttendanceSummary,
  GeoCoordinates,
  googleEventToClassIndexEntry,
  GrantClassBalanceRequest,
  GrantClassBalanceResponse,
  initCheckInPreferences,
  initClassCalendarSettings,
  isBalanceNeedsAttention,
  ManualCheckInStudentRequest,
  ManualCheckInStudentResponse,
  RecomputeCalendarSummariesRequest,
  RecomputeCalendarSummariesResponse,
  RevokeClassBalanceGrantRequest,
  RevokeClassBalanceGrantResponse,
  StudentCalendarAttendanceSummary,
  SyncClassCalendarIndexRequest,
  SyncClassCalendarIndexResponse,
  UpdateClassCalendarSettingsRequest,
  UpdateClassCalendarSettingsResponse,
  VerifyClassCalendarRequest,
  VerifyClassCalendarResponse,
} from '../../../functions/src/data-model/class-attendance';

export enum GeolocationStatus {
  Idle = 'idle',
  Requesting = 'requesting',
  Granted = 'granted',
  Denied = 'denied',
  Unavailable = 'unavailable',
}

export enum BalanceBadgeTone {
  Healthy = 'healthy',
  Warning = 'warning',
  Danger = 'danger',
  Neutral = 'neutral',
}

export interface CalendarOwnerMetadata {
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
  ownerDocId: string;
  ownerName: string;
  calendarId: string;
  classCheckInEnabled?: boolean;
  defaultLocation: string;
  city: string;
  country: string;
}

export interface AttendanceWatchMeta {
  fromCache: boolean;
}

const LOCAL_PREFS_STORAGE_KEY = 'ilc_class_checkin_prefs_v1';

@Injectable({
  providedIn: 'root',
})
export class ClassAttendanceService implements OnDestroy {
  private firebaseState = inject(FirebaseStateService);
  private classCalendarService = inject(ClassCalendarService);
  private injector = inject(Injector);
  private syncServiceResolved = false;
  private syncServiceRef: IncrementalSyncService | null = null;

  private get syncService(): IncrementalSyncService | null {
    if (!this.syncServiceResolved) {
      this.syncServiceResolved = true;
      try {
        this.syncServiceRef = this.injector.get(IncrementalSyncService, null);
      } catch {
        this.syncServiceRef = null;
      }
    }
    return this.syncServiceRef;
  }

  readonly preferences = signal<CheckInPreferences>(this.readLocalPreferences());
  readonly preferencesLoaded = signal(false);

  readonly myRecentCheckIns = signal<ClassCheckIn[]>([]);
  readonly myAttendanceSummaries = signal<StudentCalendarAttendanceSummary[]>([]);
  readonly userCoords = signal<GeoCoordinates | null>(null);
  readonly geolocationStatus = signal<GeolocationStatus>(GeolocationStatus.Idle);

  readonly favoriteKeys = computed(
    () => new Set(this.preferences().favorites.map((f) => f.key)),
  );

  // Set of active check-in docIds for the currently signed-in member(s), keyed by `${ownerType}:${ownerId}:${eventId}`.
  readonly activeCheckInByClassKey = computed(() => {
    const map = new Map<string, ClassCheckIn>();
    for (const item of this.myRecentCheckIns()) {
      if (item.status === ClassCheckInStatus.CheckedIn) {
        map.set(this.classLookupKey(item.ownerType, item.ownerId, item.calendarEventId), item);
      }
    }
    return map;
  });

  // Map from `${ownerType}:${ownerId}` to the signed-in student's cached summary doc.
  readonly mySummaryByOwnerKey = computed(() => {
    const map = new Map<string, StudentCalendarAttendanceSummary>();
    for (const summary of this.myAttendanceSummaries()) {
      map.set(buildFavoriteKey(summary.ownerType, summary.ownerId), summary);
    }
    return map;
  });

  // Summaries where the student's balance is running low, empty, owed, or expiring soon.
  readonly myAttentionSummaries = computed(() =>
    this.myAttendanceSummaries().filter((s) => isBalanceNeedsAttention(s.balanceStatus)),
  );

  private unsubPrefs: Unsubscribe | null = null;
  private unsubMyCheckIns: Unsubscribe | null = null;
  private unsubMySummaries: Unsubscribe | null = null;
  private activeMemberDocId: string | null = null;

  constructor() {
    effect(() => {
      const user = this.firebaseState.user();
      const memberDocId = user?.member?.docId || '';
      if (memberDocId === this.activeMemberDocId) return;

      this.activeMemberDocId = memberDocId || null;
      this.stopMemberListeners();

      if (!memberDocId) {
        this.myRecentCheckIns.set([]);
        this.myAttendanceSummaries.set([]);
        this.preferences.set(this.readLocalPreferences());
        this.preferencesLoaded.set(true);
        return;
      }

      this.startMemberListeners(memberDocId);
    });
  }

  private get db(): Firestore | null {
    const app = this.firebaseState.app;
    if (!app) return null;
    try {
      return getFirestore(app);
    } catch {
      return null;
    }
  }

  private get functions() {
    return getFunctions(this.firebaseState.app);
  }

  ngOnDestroy(): void {
    this.stopMemberListeners();
  }

  private stopMemberListeners(): void {
    if (this.unsubPrefs) {
      this.unsubPrefs();
      this.unsubPrefs = null;
    }
    if (this.unsubMyCheckIns) {
      this.unsubMyCheckIns();
      this.unsubMyCheckIns = null;
    }
    if (this.unsubMySummaries) {
      this.unsubMySummaries();
      this.unsubMySummaries = null;
    }
  }

  private startMemberListeners(memberDocId: string): void {
    const db = this.db;
    if (!db) {
      this.preferencesLoaded.set(true);
      return;
    }

    const prefRef = doc(
      db,
      FirestoreCollection.Members,
      memberDocId,
      FirestoreSubcollection.CheckInPreferences,
      CHECK_IN_PREFERENCES_DOC_ID,
    );

    const handlePrefs = (prefs: CheckInPreferences | null) => {
      if (prefs) {
        this.preferences.set(prefs);
        this.writeLocalPreferences(prefs);
      } else {
        this.preferences.set(this.readLocalPreferences());
      }
      this.preferencesLoaded.set(true);
    };

    if (this.syncService) {
      this.unsubPrefs = this.syncService.watchCachedDocRealtime<CheckInPreferences>({
        cacheKey: `class_checkin_prefs_${memberDocId}`,
        docRef: prefRef,
        docConverter: firestoreDocToCheckInPreferences,
        onData: (prefs) => handlePrefs(prefs),
        onError: (err) => {
          console.warn('[ClassAttendanceService] Preferences listener error:', err);
          this.preferencesLoaded.set(true);
        },
      });
    } else {
      this.unsubPrefs = onSnapshot(
        prefRef,
        (snap) => {
          handlePrefs(snap.exists() ? firestoreDocToCheckInPreferences(snap) : null);
        },
        (err) => {
          console.warn('[ClassAttendanceService] Preferences listener error:', err);
          this.preferencesLoaded.set(true);
        },
      );
    }

    const checkInsQuery = query(
      collection(db, FirestoreCollection.ClassCheckIns),
      where('memberDocId', '==', memberDocId),
      orderBy('classStartMs', 'desc'),
      limit(150),
    );
    if (this.syncService) {
      this.unsubMyCheckIns = this.syncService.watchCachedRealtime<ClassCheckIn>({
        cacheKey: `class_my_checkins_${memberDocId}`,
        firestoreQuery: checkInsQuery,
        docConverter: firestoreDocToClassCheckIn,
        maxCachedEntries: 150,
        keepTail: false,
        onData: (items) => this.myRecentCheckIns.set(items),
        onError: (err) => {
          console.warn('[ClassAttendanceService] My check-ins listener error:', err);
        },
      });
    } else {
      this.unsubMyCheckIns = onSnapshot(
        checkInsQuery,
        (snap) => {
          this.myRecentCheckIns.set(snap.docs.map((d) => firestoreDocToClassCheckIn(d)));
        },
        (err) => {
          console.warn('[ClassAttendanceService] My check-ins listener error:', err);
        },
      );
    }

    const summariesQuery = query(
      collection(db, FirestoreCollection.ClassAttendanceSummaries),
      where('memberDocId', '==', memberDocId),
      orderBy('lastUpdated', 'desc'),
      limit(50),
    );
    if (this.syncService) {
      this.unsubMySummaries = this.syncService.watchCachedRealtime<StudentCalendarAttendanceSummary>({
        cacheKey: `class_my_summaries_${memberDocId}`,
        firestoreQuery: summariesQuery,
        docConverter: firestoreDocToStudentCalendarAttendanceSummary,
        maxCachedEntries: 50,
        keepTail: false,
        onData: (items) => this.myAttendanceSummaries.set(items),
        onError: (err) => {
          console.warn('[ClassAttendanceService] My summaries listener error:', err);
        },
      });
    } else {
      this.unsubMySummaries = onSnapshot(
        summariesQuery,
        (snap) => {
          this.myAttendanceSummaries.set(
            snap.docs.map((d) => firestoreDocToStudentCalendarAttendanceSummary(d)),
          );
        },
        (err) => {
          console.warn('[ClassAttendanceService] My summaries listener error:', err);
        },
      );
    }
  }

  private readLocalPreferences(): CheckInPreferences {
    if (typeof window === 'undefined' || !window.localStorage) {
      return initCheckInPreferences();
    }
    try {
      const raw = window.localStorage.getItem(LOCAL_PREFS_STORAGE_KEY);
      if (!raw) return initCheckInPreferences();
      const parsed = JSON.parse(raw) as Partial<CheckInPreferences>;
      return {
        ...initCheckInPreferences(),
        favorites: Array.isArray(parsed.favorites) ? parsed.favorites : [],
        useGeolocation:
          typeof parsed.useGeolocation === 'boolean' ? parsed.useGeolocation : true,
      };
    } catch {
      return initCheckInPreferences();
    }
  }

  private writeLocalPreferences(prefs: CheckInPreferences): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      window.localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // Ignore storage quota errors in restricted browsing modes.
    }
  }

  // Persists preferences to localStorage and (when signed in) Firestore.
  async savePreferences(next: CheckInPreferences): Promise<void> {
    const updated: CheckInPreferences = {
      ...next,
      docId: CHECK_IN_PREFERENCES_DOC_ID,
      lastUpdated: new Date().toISOString(),
    };
    this.preferences.set(updated);
    this.writeLocalPreferences(updated);

    const memberDocId = this.firebaseState.user()?.member?.docId;
    const db = this.db;
    if (!memberDocId || !db) return;

    const prefRef = doc(
      db,
      FirestoreCollection.Members,
      memberDocId,
      FirestoreSubcollection.CheckInPreferences,
      CHECK_IN_PREFERENCES_DOC_ID,
    );
    await setDoc(prefRef, {
      favorites: updated.favorites,
      useGeolocation: updated.useGeolocation,
      lastUpdated: serverTimestamp(),
    });
  }

  async addFavorite(
    item: Omit<CheckInFavorite, 'key' | 'addedAt'>,
  ): Promise<void> {
    const key = buildFavoriteKey(item.ownerType, item.ownerId);
    const current = this.preferences();
    if (current.favorites.some((f) => f.key === key)) return;
    const favorite: CheckInFavorite = {
      ...item,
      key,
      addedAt: new Date().toISOString(),
    };
    await this.savePreferences({
      ...current,
      favorites: [...current.favorites, favorite],
    });
  }

  async removeFavorite(key: string): Promise<void> {
    const current = this.preferences();
    const filtered = current.favorites.filter((f) => f.key !== key);
    if (filtered.length === current.favorites.length) return;
    await this.savePreferences({
      ...current,
      favorites: filtered,
    });
  }

  isFavorite(ownerType: ClassCalendarOwnerType, ownerId: string): boolean {
    return this.favoriteKeys().has(buildFavoriteKey(ownerType, ownerId));
  }

  async setUseGeolocation(enabled: boolean): Promise<void> {
    const current = this.preferences();
    if (current.useGeolocation === enabled) return;
    await this.savePreferences({
      ...current,
      useGeolocation: enabled,
    });
    if (!enabled) {
      this.userCoords.set(null);
      this.geolocationStatus.set(GeolocationStatus.Idle);
    }
  }

  // Requests current browser coordinates (opt-in) for nearby class proposals.
  async requestUserLocation(): Promise<GeoCoordinates | null> {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      this.geolocationStatus.set(GeolocationStatus.Unavailable);
      return null;
    }
    this.geolocationStatus.set(GeolocationStatus.Requesting);
    return new Promise<GeoCoordinates | null>((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const coords: GeoCoordinates = {
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
          };
          this.userCoords.set(coords);
          this.geolocationStatus.set(GeolocationStatus.Granted);
          resolve(coords);
        },
        (err) => {
          this.geolocationStatus.set(
            err.code === err.PERMISSION_DENIED
              ? GeolocationStatus.Denied
              : GeolocationStatus.Unavailable,
          );
          resolve(null);
        },
        {
          enableHighAccuracy: false,
          timeout: 8000,
          maximumAge: 120_000,
        },
      );
    });
  }

  private watchQueryCached<T>(
    cacheKey: string,
    firestoreQuery: Query<DocumentData>,
    docConverter: (doc: Parameters<typeof firestoreDocToClassIndexEntry>[0]) => T,
    maxCachedEntries: number,
    onData: (items: T[], meta: AttendanceWatchMeta) => void,
    onError?: (err: Error) => void,
  ): Unsubscribe {
    if (this.syncService) {
      return this.syncService.watchCachedRealtime<T>({
        cacheKey,
        firestoreQuery,
        docConverter,
        maxCachedEntries,
        keepTail: false,
        onData: (items, meta) => onData(items, { fromCache: meta.fromCache }),
        onError,
      });
    }
    return onSnapshot(
      firestoreQuery,
      (snap) => {
        onData(
          snap.docs.map((d) => docConverter(d)),
          { fromCache: Boolean(snap.metadata?.fromCache) },
        );
      },
      (err) => onError?.(err),
    );
  }

  private watchDocCached<T>(
    cacheKey: string,
    docRef: DocumentReference<DocumentData>,
    docConverter: (doc: Parameters<typeof firestoreDocToClassIndexEntry>[0]) => T,
    onData: (item: T | null, meta: AttendanceWatchMeta) => void,
    onError?: (err: Error) => void,
  ): Unsubscribe {
    if (this.syncService) {
      return this.syncService.watchCachedDocRealtime<T>({
        cacheKey,
        docRef,
        docConverter,
        onData: (item, meta) => onData(item, { fromCache: meta.fromCache }),
        onError,
      });
    }
    return onSnapshot(
      docRef,
      (snap) => {
        onData(
          snap.exists() ? docConverter(snap) : null,
          { fromCache: Boolean(snap.metadata?.fromCache) },
        );
      },
      (err) => onError?.(err),
    );
  }

  // Watches `/class_index` for classes within a time window around now (IndexedDB cache + realtime).
  watchIndexedClassesWindow(options: {
    lookbackHours?: number;
    lookaheadDays?: number;
    nowMs?: number;
    onData: (items: ClassIndexEntry[], meta: AttendanceWatchMeta) => void;
    onError?: (err: Error) => void;
  }): Unsubscribe {
    const db = this.db;
    if (!db) {
      options.onData([], { fromCache: false });
      return () => {};
    }
    const nowMs = options.nowMs ?? Date.now();
    const lookbackHours = options.lookbackHours ?? 6;
    const lookaheadDays = options.lookaheadDays ?? 7;
    const minMs = nowMs - lookbackHours * 3600 * 1000;
    const maxMs = nowMs + lookaheadDays * 24 * 3600 * 1000;

    const q = query(
      collection(db, FirestoreCollection.ClassIndex),
      where('startMs', '>=', minMs),
      where('startMs', '<=', maxMs),
      orderBy('startMs', 'asc'),
      limit(200),
    );
    return this.watchQueryCached(
      'class_index_window',
      q,
      firestoreDocToClassIndexEntry,
      200,
      options.onData,
      options.onError,
    );
  }

  // Watches `/class_index` for a specific school or instructor calendar (IndexedDB cache + realtime).
  watchIndexedClassesForOwner(
    ownerType: ClassCalendarOwnerType,
    ownerId: string,
    callbacks: {
      onData: (items: ClassIndexEntry[], meta: AttendanceWatchMeta) => void;
      onError?: (err: Error) => void;
    },
  ): Unsubscribe {
    const db = this.db;
    if (!db || !ownerId) {
      callbacks.onData([], { fromCache: false });
      return () => {};
    }
    const q = query(
      collection(db, FirestoreCollection.ClassIndex),
      where('ownerType', '==', ownerType),
      where('ownerId', '==', ownerId),
      orderBy('startMs', 'asc'),
      limit(100),
    );
    return this.watchQueryCached(
      `class_index_owner_${ownerType}_${ownerId}`,
      q,
      firestoreDocToClassIndexEntry,
      100,
      callbacks.onData,
      callbacks.onError,
    );
  }

  // Watches a single `/class_index/{docId}` document (IndexedDB cache + realtime).
  watchSingleClassOccurrence(
    ownerType: ClassCalendarOwnerType,
    ownerId: string,
    calendarEventId: string,
    callbacks: {
      onData: (item: ClassIndexEntry | null, meta: AttendanceWatchMeta) => void;
      onError?: (err: Error) => void;
    },
  ): Unsubscribe {
    const db = this.db;
    if (!db || !ownerId || !calendarEventId) {
      callbacks.onData(null, { fromCache: false });
      return () => {};
    }
    const idxDocId = buildClassIndexDocId(ownerType, ownerId, calendarEventId);
    return this.watchDocCached(
      `class_index_doc_${idxDocId}`,
      doc(db, FirestoreCollection.ClassIndex, idxDocId),
      firestoreDocToClassIndexEntry,
      callbacks.onData,
      callbacks.onError,
    );
  }

  // Queries `/class_index` for classes within a time window around now.
  async loadIndexedClassesWindow(
    lookbackHours = 6,
    lookaheadDays = 7,
    nowMs: number = Date.now(),
  ): Promise<ClassIndexEntry[]> {
    const db = this.db;
    if (!db) return [];
    const minMs = nowMs - lookbackHours * 3600 * 1000;
    const maxMs = nowMs + lookaheadDays * 24 * 3600 * 1000;

    const q = query(
      collection(db, FirestoreCollection.ClassIndex),
      where('startMs', '>=', minMs),
      where('startMs', '<=', maxMs),
      orderBy('startMs', 'asc'),
      limit(200),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => firestoreDocToClassIndexEntry(d));
  }

  // Queries `/class_index` for a specific school or instructor calendar.
  async loadIndexedClassesForOwner(
    ownerType: ClassCalendarOwnerType,
    ownerId: string,
  ): Promise<ClassIndexEntry[]> {
    const db = this.db;
    if (!db) return [];
    const q = query(
      collection(db, FirestoreCollection.ClassIndex),
      where('ownerType', '==', ownerType),
      where('ownerId', '==', ownerId),
      orderBy('startMs', 'asc'),
      limit(100),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => firestoreDocToClassIndexEntry(d));
  }

  // Loads classes directly from live Google Calendar API (used only as fallback when
  // `/class_index` has not yet been populated for a newly enabled or far-future event).
  async loadLiveCalendarClasses(
    owner: CalendarOwnerMetadata,
    options: { lookbackHours?: number; lookaheadDays?: number; maxResults?: number } = {},
  ): Promise<ClassIndexEntry[]> {
    const nowMs = Date.now();
    const lookbackHours = options.lookbackHours ?? 7 * 24;
    const lookaheadDays = options.lookaheadDays ?? 30;
    const maxResults = options.maxResults ?? 50;
    const timeMin = new Date(nowMs - lookbackHours * 3600 * 1000).toISOString();
    const timeMax = new Date(nowMs + lookaheadDays * 24 * 3600 * 1000).toISOString();

    try {
      const items = await this.classCalendarService.getEventsInRange(
        owner.calendarId,
        timeMin,
        timeMax,
        maxResults,
      );
      return items
        .filter((item) => Boolean(item.id))
        .map((item) => googleEventToClassIndexEntry(item, owner));
    } catch (err) {
      console.warn('[ClassAttendanceService] Live calendar fetch failed; falling back to class_index:', err);
      return this.loadIndexedClassesForOwner(owner.ownerType, owner.ownerId);
    }
  }

  // Resolves a single class occurrence for the class-specific check-in page.
  async loadSingleClassOccurrence(
    owner: CalendarOwnerMetadata,
    calendarEventId: string,
  ): Promise<ClassIndexEntry | null> {
    const db = this.db;
    if (db) {
      const idxDocId = buildClassIndexDocId(owner.ownerType, owner.ownerId, calendarEventId);
      const snap = await getDoc(doc(db, FirestoreCollection.ClassIndex, idxDocId));
      if (snap.exists()) {
        return firestoreDocToClassIndexEntry(snap);
      }
    }

    // Search a wider live calendar window (30 days back through 90 days ahead)
    // in case the QR code points to a newly added or slightly older/future class.
    const live = await this.loadLiveCalendarClasses(owner, {
      lookbackHours: 30 * 24,
      lookaheadDays: 90,
      maxResults: 100,
    });
    return live.find((entry) => entry.calendarEventId === calendarEventId) ?? null;
  }

  // Calls `checkInToClass` Cloud Function to record student attendance.
  async checkIn(request: CheckInToClassRequest): Promise<CheckInToClassResponse> {
    const fn = httpsCallable<CheckInToClassRequest, CheckInToClassResponse>(
      this.functions,
      'checkInToClass',
    );
    const result = await fn(request);
    return result.data;
  }

  // Calls `cancelClassCheckIn` Cloud Function to cancel a check-in.
  async cancelCheckIn(checkInDocId: string): Promise<CancelClassCheckInResponse> {
    const fn = httpsCallable<CancelClassCheckInRequest, CancelClassCheckInResponse>(
      this.functions,
      'cancelClassCheckIn',
    );
    const result = await fn({ checkInDocId });
    return result.data;
  }

  // Calls `manualCheckInStudent` Cloud Function (school manager, instructor, or admin).
  async manualCheckIn(
    request: ManualCheckInStudentRequest,
  ): Promise<ManualCheckInStudentResponse> {
    const fn = httpsCallable<ManualCheckInStudentRequest, ManualCheckInStudentResponse>(
      this.functions,
      'manualCheckInStudent',
    );
    const result = await fn(request);
    return result.data;
  }

  // Calls `syncClassCalendarIndex` Cloud Function to sync Google Calendar into `/class_index`.
  async syncCalendarIndex(
    request: SyncClassCalendarIndexRequest = {},
  ): Promise<SyncClassCalendarIndexResponse> {
    const fn = httpsCallable<SyncClassCalendarIndexRequest, SyncClassCalendarIndexResponse>(
      this.functions,
      'syncClassCalendarIndex',
    );
    const result = await fn(request);
    return result.data;
  }

  // Calls `verifyClassCalendar` Cloud Function to check whether an entered calendar ID is public.
  async verifyCalendar(rawCalendarId: string): Promise<VerifyClassCalendarResponse> {
    const fn = httpsCallable<VerifyClassCalendarRequest, VerifyClassCalendarResponse>(
      this.functions,
      'verifyClassCalendar',
    );
    const result = await fn({ rawCalendarId });
    return result.data;
  }

  // Watches attendance check-ins for a school or instructor calendar (IndexedDB cache + realtime).
  watchOwnerCheckIns(
    ownerType: ClassCalendarOwnerType,
    ownerDocId: string,
    options: {
      maxCount?: number;
      onData: (items: ClassCheckIn[], meta: AttendanceWatchMeta) => void;
      onError?: (err: Error) => void;
    },
  ): Unsubscribe {
    const db = this.db;
    if (!db || !ownerDocId) {
      options.onData([], { fromCache: false });
      return () => {};
    }
    const maxCount = options.maxCount ?? 250;
    const q = query(
      collection(db, FirestoreCollection.ClassCheckIns),
      where('ownerType', '==', ownerType),
      where('ownerDocId', '==', ownerDocId),
      orderBy('classStartMs', 'desc'),
      limit(maxCount),
    );
    return this.watchQueryCached(
      `class_owner_checkins_${ownerType}_${ownerDocId}`,
      q,
      firestoreDocToClassCheckIn,
      maxCount,
      options.onData,
      options.onError,
    );
  }

  // Watches all per-student attendance & balance summaries for a calendar (IndexedDB cache + realtime).
  watchOwnerAttendanceSummaries(
    ownerType: ClassCalendarOwnerType,
    ownerDocId: string,
    options: {
      maxCount?: number;
      onData: (items: StudentCalendarAttendanceSummary[], meta: AttendanceWatchMeta) => void;
      onError?: (err: Error) => void;
    },
  ): Unsubscribe {
    const db = this.db;
    if (!db || !ownerDocId) {
      options.onData([], { fromCache: false });
      return () => {};
    }
    const maxCount = options.maxCount ?? 300;
    const q = query(
      collection(db, FirestoreCollection.ClassAttendanceSummaries),
      where('ownerType', '==', ownerType),
      where('ownerDocId', '==', ownerDocId),
      orderBy('lastUpdated', 'desc'),
      limit(maxCount),
    );
    return this.watchQueryCached(
      `class_owner_summaries_${ownerType}_${ownerDocId}`,
      q,
      firestoreDocToStudentCalendarAttendanceSummary,
      maxCount,
      options.onData,
      options.onError,
    );
  }

  // Watches calendar-level attendance & class balance defaults (IndexedDB cache + realtime).
  watchCalendarSettings(
    ownerType: ClassCalendarOwnerType,
    ownerId: string,
    ownerDocId: string,
    ownerName: string,
    callbacks: {
      onData: (settings: ClassCalendarSettings, meta: AttendanceWatchMeta) => void;
      onError?: (err: Error) => void;
    },
  ): Unsubscribe {
    const settingsDocId = buildClassCalendarSettingsDocId(ownerType, ownerId);
    const fallback: ClassCalendarSettings = {
      ...initClassCalendarSettings(),
      docId: settingsDocId,
      ownerType,
      ownerId,
      ownerDocId,
      ownerName,
    };
    const db = this.db;
    if (!db || !ownerId) {
      callbacks.onData(fallback, { fromCache: false });
      return () => {};
    }
    return this.watchDocCached(
      `class_calendar_settings_${settingsDocId}`,
      doc(db, FirestoreCollection.ClassCalendarSettings, settingsDocId),
      firestoreDocToClassCalendarSettings,
      (item, meta) => callbacks.onData(item ?? fallback, meta),
      callbacks.onError,
    );
  }

  // Watches the single cached summary document for one (calendar, student) pair.
  watchStudentCalendarSummary(
    ownerType: ClassCalendarOwnerType,
    ownerId: string,
    memberDocId: string,
    callbacks: {
      onData: (summary: StudentCalendarAttendanceSummary | null, meta: AttendanceWatchMeta) => void;
      onError?: (err: Error) => void;
    },
  ): Unsubscribe {
    const db = this.db;
    if (!db || !ownerId || !memberDocId) {
      callbacks.onData(null, { fromCache: false });
      return () => {};
    }
    const summaryDocId = buildStudentCalendarSummaryDocId(ownerType, ownerId, memberDocId);
    return this.watchDocCached(
      `class_student_summary_${summaryDocId}`,
      doc(db, FirestoreCollection.ClassAttendanceSummaries, summaryDocId),
      firestoreDocToStudentCalendarAttendanceSummary,
      callbacks.onData,
      callbacks.onError,
    );
  }

  // Watches all attendance check-ins for one student on one calendar (IndexedDB cache + realtime).
  watchStudentCalendarCheckIns(
    ownerType: ClassCalendarOwnerType,
    ownerDocId: string,
    memberDocId: string,
    options: {
      maxCount?: number;
      onData: (items: ClassCheckIn[], meta: AttendanceWatchMeta) => void;
      onError?: (err: Error) => void;
    },
  ): Unsubscribe {
    const db = this.db;
    if (!db || !ownerDocId || !memberDocId) {
      options.onData([], { fromCache: false });
      return () => {};
    }
    const maxCount = options.maxCount ?? 300;
    const q = query(
      collection(db, FirestoreCollection.ClassCheckIns),
      where('ownerType', '==', ownerType),
      where('ownerDocId', '==', ownerDocId),
      where('memberDocId', '==', memberDocId),
      orderBy('classStartMs', 'desc'),
      limit(maxCount),
    );
    return this.watchQueryCached(
      `class_student_checkins_${ownerType}_${ownerDocId}_${memberDocId}`,
      q,
      firestoreDocToClassCheckIn,
      maxCount,
      options.onData,
      options.onError,
    );
  }

  // Watches all class balance grants for one student on one calendar (IndexedDB cache + realtime).
  watchStudentCalendarGrants(
    ownerType: ClassCalendarOwnerType,
    ownerDocId: string,
    memberDocId: string,
    options: {
      maxCount?: number;
      onData: (items: ClassBalanceGrant[], meta: AttendanceWatchMeta) => void;
      onError?: (err: Error) => void;
    },
  ): Unsubscribe {
    const db = this.db;
    if (!db || !ownerDocId || !memberDocId) {
      options.onData([], { fromCache: false });
      return () => {};
    }
    const maxCount = options.maxCount ?? 200;
    const q = query(
      collection(db, FirestoreCollection.ClassBalanceGrants),
      where('ownerType', '==', ownerType),
      where('ownerDocId', '==', ownerDocId),
      where('memberDocId', '==', memberDocId),
      orderBy('grantedAt', 'desc'),
      limit(maxCount),
    );
    return this.watchQueryCached(
      `class_student_grants_${ownerType}_${ownerDocId}_${memberDocId}`,
      q,
      firestoreDocToClassBalanceGrant,
      maxCount,
      options.onData,
      options.onError,
    );
  }

  // Loads attendance check-ins for a school or instructor calendar (owner/manager/admin only).
  async loadOwnerCheckIns(
    ownerType: ClassCalendarOwnerType,
    ownerDocId: string,
    maxCount = 250,
  ): Promise<ClassCheckIn[]> {
    const db = this.db;
    if (!db || !ownerDocId) return [];
    const q = query(
      collection(db, FirestoreCollection.ClassCheckIns),
      where('ownerType', '==', ownerType),
      where('ownerDocId', '==', ownerDocId),
      orderBy('classStartMs', 'desc'),
      limit(maxCount),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => firestoreDocToClassCheckIn(d));
  }

  // Loads all cached per-student attendance & balance summaries for a calendar (owner/manager/admin).
  async loadOwnerAttendanceSummaries(
    ownerType: ClassCalendarOwnerType,
    ownerDocId: string,
    maxCount = 300,
  ): Promise<StudentCalendarAttendanceSummary[]> {
    const db = this.db;
    if (!db || !ownerDocId) return [];
    const q = query(
      collection(db, FirestoreCollection.ClassAttendanceSummaries),
      where('ownerType', '==', ownerType),
      where('ownerDocId', '==', ownerDocId),
      orderBy('lastUpdated', 'desc'),
      limit(maxCount),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => firestoreDocToStudentCalendarAttendanceSummary(d));
  }

  // Loads calendar-level attendance & class balance defaults (falling back to defaults if not set).
  async loadCalendarSettings(
    ownerType: ClassCalendarOwnerType,
    ownerId: string,
    ownerDocId = '',
    ownerName = '',
  ): Promise<ClassCalendarSettings> {
    const settingsDocId = buildClassCalendarSettingsDocId(ownerType, ownerId);
    const fallback: ClassCalendarSettings = {
      ...initClassCalendarSettings(),
      docId: settingsDocId,
      ownerType,
      ownerId,
      ownerDocId,
      ownerName,
    };
    const db = this.db;
    if (!db || !ownerId) return fallback;
    const snap = await getDoc(doc(db, FirestoreCollection.ClassCalendarSettings, settingsDocId));
    if (!snap.exists()) return fallback;
    return firestoreDocToClassCalendarSettings(snap);
  }

  // Loads the single cached summary document for one (calendar, student) pair.
  async loadStudentCalendarSummary(
    ownerType: ClassCalendarOwnerType,
    ownerId: string,
    memberDocId: string,
  ): Promise<StudentCalendarAttendanceSummary | null> {
    const db = this.db;
    if (!db || !ownerId || !memberDocId) return null;
    const summaryDocId = buildStudentCalendarSummaryDocId(ownerType, ownerId, memberDocId);
    const snap = await getDoc(
      doc(db, FirestoreCollection.ClassAttendanceSummaries, summaryDocId),
    );
    return snap.exists() ? firestoreDocToStudentCalendarAttendanceSummary(snap) : null;
  }

  // Loads all attendance check-ins for one student on one calendar (accessible to student & calendar owner).
  async loadStudentCalendarCheckIns(
    ownerType: ClassCalendarOwnerType,
    ownerDocId: string,
    memberDocId: string,
    maxCount = 300,
  ): Promise<ClassCheckIn[]> {
    const db = this.db;
    if (!db || !ownerDocId || !memberDocId) return [];
    const q = query(
      collection(db, FirestoreCollection.ClassCheckIns),
      where('ownerType', '==', ownerType),
      where('ownerDocId', '==', ownerDocId),
      where('memberDocId', '==', memberDocId),
      orderBy('classStartMs', 'desc'),
      limit(maxCount),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => firestoreDocToClassCheckIn(d));
  }

  // Loads all class balance grants (credits & monthly passes) for one student on one calendar.
  async loadStudentCalendarGrants(
    ownerType: ClassCalendarOwnerType,
    ownerDocId: string,
    memberDocId: string,
    maxCount = 200,
  ): Promise<ClassBalanceGrant[]> {
    const db = this.db;
    if (!db || !ownerDocId || !memberDocId) return [];
    const q = query(
      collection(db, FirestoreCollection.ClassBalanceGrants),
      where('ownerType', '==', ownerType),
      where('ownerDocId', '==', ownerDocId),
      where('memberDocId', '==', memberDocId),
      orderBy('grantedAt', 'desc'),
      limit(maxCount),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => firestoreDocToClassBalanceGrant(d));
  }

  // Grants per-class credits or a monthly pass to a student on a calendar.
  async grantClassBalance(
    request: GrantClassBalanceRequest,
  ): Promise<GrantClassBalanceResponse> {
    const fn = httpsCallable<GrantClassBalanceRequest, GrantClassBalanceResponse>(
      this.functions,
      'grantClassBalance',
    );
    const result = await fn(request);
    return result.data;
  }

  // Revokes an existing grant while preserving the audit trail.
  async revokeClassBalanceGrant(
    grantDocId: string,
    reason?: string,
  ): Promise<RevokeClassBalanceGrantResponse> {
    const fn = httpsCallable<RevokeClassBalanceGrantRequest, RevokeClassBalanceGrantResponse>(
      this.functions,
      'revokeClassBalanceGrant',
    );
    const result = await fn({ grantDocId, reason });
    return result.data;
  }

  // Updates calendar defaults (payment model, default pack size, low-balance thresholds) and refreshes summaries.
  async updateCalendarSettings(
    request: UpdateClassCalendarSettingsRequest,
  ): Promise<UpdateClassCalendarSettingsResponse> {
    const fn = httpsCallable<
      UpdateClassCalendarSettingsRequest,
      UpdateClassCalendarSettingsResponse
    >(this.functions, 'updateClassCalendarSettings');
    const result = await fn(request);
    return result.data;
  }

  // Recomputes cached summary documents for a calendar (or a single student on that calendar).
  async recomputeCalendarSummaries(
    request: RecomputeCalendarSummariesRequest,
  ): Promise<RecomputeCalendarSummariesResponse> {
    const fn = httpsCallable<
      RecomputeCalendarSummariesRequest,
      RecomputeCalendarSummariesResponse
    >(this.functions, 'recomputeCalendarAttendanceSummaries');
    const result = await fn(request);
    return result.data;
  }

  // Key used for O(1) lookup of whether the current user is checked into a class.
  classLookupKey(
    ownerType: ClassCalendarOwnerType,
    ownerId: string,
    calendarEventId: string,
  ): string {
    return `${ownerType}:${ownerId}:${calendarEventId}`;
  }

  // Canonical relative path for a calendar check-in page (target of calendar QR code).
  calendarCheckInPath(ownerType: ClassCalendarOwnerType, ownerId: string): string {
    return `/check-in/${ownerType}/${encodeURIComponent(ownerId)}`;
  }

  // Canonical relative path for a class-specific check-in page (target of class QR code).
  classCheckInPath(
    ownerType: ClassCalendarOwnerType,
    ownerId: string,
    calendarEventId: string,
  ): string {
    return `/check-in/${ownerType}/${encodeURIComponent(ownerId)}/class/${encodeURIComponent(calendarEventId)}`;
  }

  // Canonical relative path for a school or instructor Attendance & Balances admin page.
  attendanceAdminPath(ownerType: ClassCalendarOwnerType, ownerId: string): string {
    return ownerType === ClassCalendarOwnerType.School
      ? `/schools/${encodeURIComponent(ownerId)}/attendance`
      : `/instructors/${encodeURIComponent(ownerId)}/attendance`;
  }

  // Canonical relative path for a school or instructor QR Codes page.
  qrCodesPath(ownerType: ClassCalendarOwnerType, ownerId: string): string {
    return ownerType === ClassCalendarOwnerType.School
      ? `/schools/${encodeURIComponent(ownerId)}/qr-codes`
      : `/instructors/${encodeURIComponent(ownerId)}/qr-codes`;
  }

  // Canonical relative path for the shared per-student × calendar attendance & balance view.
  studentAttendancePath(
    ownerType: ClassCalendarOwnerType,
    ownerId: string,
    memberDocId: string,
  ): string {
    return ownerType === ClassCalendarOwnerType.School
      ? `/schools/${encodeURIComponent(ownerId)}/attendance/student/${encodeURIComponent(memberDocId)}`
      : `/instructors/${encodeURIComponent(ownerId)}/attendance/student/${encodeURIComponent(memberDocId)}`;
  }

  // Human-readable concise label describing a student's balance status on a calendar.
  balanceStatusLabel(summary: StudentCalendarAttendanceSummary): string {
    switch (summary.balanceStatus) {
      case ClassBalanceStatus.MonthlyActive:
        return summary.activeMonthlyPassUntil
          ? `Monthly pass until ${summary.activeMonthlyPassUntil}`
          : 'Monthly pass active';
      case ClassBalanceStatus.MonthlyExpiringSoon:
        return summary.activeMonthlyPassUntil
          ? `Monthly pass expires ${summary.activeMonthlyPassUntil}`
          : 'Monthly pass expiring soon';
      case ClassBalanceStatus.MonthlyExpired:
        return summary.activeMonthlyPassUntil
          ? `Monthly pass expired (${summary.activeMonthlyPassUntil})`
          : 'Monthly pass expired';
      case ClassBalanceStatus.CreditsHealthy:
        return `${summary.remainingClassCredits} ${summary.remainingClassCredits === 1 ? 'class' : 'classes'} left`;
      case ClassBalanceStatus.CreditsLow:
        return `Running low · ${summary.remainingClassCredits} ${summary.remainingClassCredits === 1 ? 'class' : 'classes'} left`;
      case ClassBalanceStatus.CreditsEmpty:
        return '0 classes left';
      case ClassBalanceStatus.CreditsOwed:
        return `${Math.abs(summary.remainingClassCredits)} ${Math.abs(summary.remainingClassCredits) === 1 ? 'class' : 'classes'} owed`;
      default:
        return 'No balance tracked';
    }
  }

  // Semantic visual tone for balance status badges & alert banners.
  balanceStatusTone(status: ClassBalanceStatus): BalanceBadgeTone {
    switch (status) {
      case ClassBalanceStatus.MonthlyActive:
      case ClassBalanceStatus.CreditsHealthy:
        return BalanceBadgeTone.Healthy;
      case ClassBalanceStatus.CreditsLow:
      case ClassBalanceStatus.MonthlyExpiringSoon:
        return BalanceBadgeTone.Warning;
      case ClassBalanceStatus.CreditsEmpty:
      case ClassBalanceStatus.CreditsOwed:
      case ClassBalanceStatus.MonthlyExpired:
        return BalanceBadgeTone.Danger;
      default:
        return BalanceBadgeTone.Neutral;
    }
  }

  // Converts an internal path into a full absolute URL for QR codes and sharing.
  toAbsoluteUrl(path: string): string {
    const normalized = path.startsWith('/') ? path : `/${path}`;
    if (typeof window !== 'undefined' && window.location?.origin) {
      return `${window.location.origin}${normalized}`;
    }
    return `https://app.iliqchuan.com${normalized}`;
  }
}
