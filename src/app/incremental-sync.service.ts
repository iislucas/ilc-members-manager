/* incremental-sync.service.ts
 *
 * Incremental Collection Sync Engine (Delta Sync) with local IndexedDB persistence.
 *
 * Provides:
 * 1. Instant (<20ms) local cache loading into SearchableSet for immediate offline responsiveness.
 * 2. Background delta queries against Firestore (`lastUpdated > cachedTimestamp`).
 * 3. Tombstone deletion reconciliation (`/system/deletions/{collection}`).
 * 4. Automatic cache persistence and in-memory signal updates.
 */

import { inject, Injectable, OnDestroy, signal, computed } from '@angular/core';
import {
  collection,
  DocumentData,
  DocumentReference,
  getDocs,
  getDocsFromServer,
  getFirestore,
  onSnapshot,
  orderBy,
  Query,
  query,
  QueryConstraint,
  Timestamp,
  Unsubscribe,
  where,
} from 'firebase/firestore';
import { FIREBASE_APP } from './app.config';
import { GenericFsDoc, normalizeLastUpdated } from '../../functions/src/data-model/base';
import { IdbStorageService } from './idb-storage.service';
import { ACTION_QUEUE_STORAGE_KEY } from './action-queue.service';
import { LOCAL_DRAFT_KEY_PREFIX } from './product-draft.service';
import { SearchableSet } from './searchable-set';

// Safety lookback window applied to delta and tombstone queries (`>= cursor - lookback`).
// Protects against Firestore distributed commit-order skew (a document with an earlier
// serverTimestamp committing after a document with a slightly later serverTimestamp) and
// sub-millisecond Timestamp-to-ISO truncation.
export const DELTA_LOOKBACK_MS = 10_000;

// Version of what cached entries look like. Cached entries are stored
// already converted (by each collection's `docConverter`), and a delta sync
// only refreshes documents that changed — so when a converter starts producing
// something different (e.g. levels normalised to the canonical enums), old
// cached entries would otherwise keep the old shape indefinitely. Bump this
// whenever that happens: caches written under another version are discarded
// and fully re-fetched on the next sync.
//
//   1 (implicit, no field) — original.
//   2 — levels normalised to GradingLevel / StudentLevel / ApplicationLevel.
//   3 — Product normalised with pricingMode and compositional pricingRules.
//   7 — Unified Product pricingRules & IlcEvent named capacities/capacityCounts.
//   8 — EventPricingRules.questions & EventRegistration.questionResponses.
//   9 — Unified EventRuleConditions (Who: Members/Instructors, Timing, Registration).
//  10 — EventPricingRules aligned with UI terminology (earlyBird, registrationOptions, EventRegistrationOption, conditions.registration).
//  11 — Added publicProfileImageOriginalUrl & publicCoverImageOriginalUrl to School and Member.
//  12 — Prevent full sync from persisting offline/fromCache snapshots or advancing empty-cache cursors.
//  13 — Normalise Member & InstructorPublicData mastersLevels to single ordered MasterLevel.
//  14 — Added classCheckInEnabled opt-in toggle to School, Member, and InstructorPublicData.
//  15 — Added normalized Bunny Stream metadata fields to VideoItem.
export const CACHE_SCHEMA_VERSION = 15;

export interface CachedCollectionBundle<T> {
  entries: T[];
  lastSyncTimestamp: string; // ISO string
  // CACHE_SCHEMA_VERSION when written; absent for caches from before versions.
  schemaVersion?: number;
}

// True when a cached bundle was written under the current schema version (and
// so can be used); false for missing or outdated caches.
export function isCurrentCacheBundle<T>(
  bundle: CachedCollectionBundle<T> | null | undefined,
): bundle is CachedCollectionBundle<T> {
  return !!bundle && bundle.schemaVersion === CACHE_SCHEMA_VERSION;
}

export interface CachedCollectionSummary {
  cacheKey: string;
  count: number;
  lastSyncTimestamp: string;
  approximateSizeBytes: number;
}

/** Minimum number of recent chat messages retained per thread in local IndexedDB cache. */
export const CHAT_MESSAGE_CACHE_LIMIT = 1000;

export interface RealtimeSnapshotMeta {
  fromCache: boolean;
  hasPendingWrites: boolean;
  docMeta: Record<string, { fromCache: boolean; hasPendingWrites: boolean }>;
}

export interface WatchCachedRealtimeConfig<T> {
  cacheKey: string;
  firestoreQuery: Query<DocumentData>;
  docConverter: (doc: GenericFsDoc) => T;
  /** Optional transform/sort applied after converting snapshot docs (e.g. `.reverse()` or custom sort). */
  transform?: (items: T[]) => T[];
  /** Optional max number of entries persisted to IndexedDB (keeps the most recent tail by default). */
  maxCachedEntries?: number;
  /** When true (default), `maxCachedEntries` keeps the trailing N items; when false, keeps the leading N. */
  keepTail?: boolean;
  /** Forward Firestore metadata updates (needed by Support Chat delivery state indicators). */
  includeMetadataChanges?: boolean;
  onData: (items: T[], meta: RealtimeSnapshotMeta) => void;
  onError?: (err: Error) => void;
}

export interface WatchCachedDocRealtimeConfig<T> {
  cacheKey: string;
  docRef: DocumentReference<DocumentData>;
  docConverter: (doc: GenericFsDoc) => T;
  includeMetadataChanges?: boolean;
  onData: (item: T | null, meta: { fromCache: boolean; hasPendingWrites: boolean }) => void;
  onError?: (err: Error) => void;
}

export interface SyncCollectionConfig<
  ID extends string,
  T extends { [key in ID]: string },
> {
  cacheKey: string;
  collectionPath: string;
  idField: ID;
  targetSet: SearchableSet<ID, T>;
  docConverter: (doc: GenericFsDoc) => T;
  sortFn?: (a: T, b: T) => number;
  additionalFilter?: (item: T) => boolean;
  queryConstraints?: QueryConstraint[];
  forceFullRefresh?: boolean;
  /**
   * When true, attaches a lightweight live `onSnapshot` delta tail listener
   * (`lastUpdated >= cursor`) and tombstone listener after syncing so changes
   * made on other devices push immediately into memory and IndexedDB.
   */
  enableRealtimeTail?: boolean;
}

interface DeltaWatcherEntry {
  cacheKey: string;
  collectionPath: string;
  targetSet: object;
  unsubDelta: Unsubscribe | null;
  unsubTombstones: Unsubscribe | null;
  errored: boolean;
  dispose: () => void;
}

@Injectable({
  providedIn: 'root',
})
export class IncrementalSyncService implements OnDestroy {
  private app = inject(FIREBASE_APP);
  private db = getFirestore(this.app);
  private idb = inject(IdbStorageService);

  public activeSyncs = signal<number>(0);
  public isSyncing = computed(() => this.activeSyncs() > 0);

  // Per-cacheKey FIFO lock serializing all IndexedDB read-modify-write phases.
  private keyLocks = new Map<string, Promise<unknown>>();
  // Monotonic local mutation counter per cacheKey for Optimistic Concurrency Control:
  // a network sync commits iff keyVersion is unchanged between snapshot start and commit.
  private keyVersions = new Map<string, number>();
  // Coalesces concurrent syncCollection calls targeting the same cacheKey.
  private inFlightSyncs = new Map<string, { promise: Promise<void>; startVersion: number }>();
  // Tracks which cacheKey backs each SearchableSet so repeated loadCachedData calls
  // for the same key never overwrite live in-memory state.
  private loadedCacheKeyBySet = new WeakMap<object, string>();
  // Epoch ms of the most recent server-confirmed sync per cacheKey.
  private lastServerSyncAt = new Map<string, number>();
  // Cache keys whose last sync failed or returned `fromCache: true` and must retry once online.
  private pendingServerRetry = new Set<string>();
  // Active live delta tail listeners keyed by cacheKey.
  private deltaWatchers = new Map<string, DeltaWatcherEntry>();

  ngOnDestroy(): void {
    this.stopAllDeltaWatchers();
  }

  /**
   * Returns true if the given cacheKey (or any cacheKey when omitted) failed to reach
   * the Firestore server on its last sync or had its live delta watcher error out.
   */
  hasPendingServerSync(cacheKey?: string): boolean {
    if (cacheKey) {
      return this.pendingServerRetry.has(cacheKey);
    }
    return this.pendingServerRetry.size > 0;
  }

  /**
   * Returns epoch ms of the most recent server-confirmed sync for `cacheKey` (or 0 if none).
   */
  getLastServerSyncAt(cacheKey: string): number {
    return this.lastServerSyncAt.get(cacheKey) ?? 0;
  }

  /**
   * Returns true if a live delta tail watcher is currently attached and healthy for `cacheKey`.
   */
  isDeltaWatcherHealthy(cacheKey: string): boolean {
    const entry = this.deltaWatchers.get(cacheKey);
    return Boolean(entry && !entry.errored && entry.unsubDelta);
  }

  /**
   * Stops and removes the live delta tail watcher for a specific cacheKey.
   */
  stopDeltaWatcher(cacheKey: string): void {
    const existing = this.deltaWatchers.get(cacheKey);
    if (existing) {
      this.deltaWatchers.delete(cacheKey);
      existing.dispose();
    }
  }

  /**
   * Stops all active live delta tail watchers.
   */
  stopAllDeltaWatchers(): void {
    for (const entry of this.deltaWatchers.values()) {
      entry.dispose();
    }
    this.deltaWatchers.clear();
  }

  private async fetchQueryFromServer(firestoreQuery: Query<DocumentData>) {
    let serverFetch: typeof getDocsFromServer | undefined;
    try {
      serverFetch = getDocsFromServer;
    } catch {
      // Partial unit-test mocks of `firebase/firestore` may only stub `getDocs`.
      serverFetch = undefined;
    }
    if (typeof serverFetch === 'function') {
      return await serverFetch(firestoreQuery);
    }
    return await getDocs(firestoreQuery);
  }

  private isOfflineOrNetworkError(err: unknown): boolean {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return true;
    }
    const code = String((err as { code?: string } | null | undefined)?.code ?? '').toLowerCase();
    if (
      code === 'unavailable' ||
      code === 'firestore/unavailable' ||
      code === 'deadline-exceeded' ||
      code === 'firestore/deadline-exceeded' ||
      code === 'aborted' ||
      code === 'firestore/aborted'
    ) {
      return true;
    }
    const msg = String((err as { message?: string } | null | undefined)?.message ?? '').toLowerCase();
    return (
      msg.includes('client is offline') ||
      msg.includes('failed to get document because the client is offline') ||
      msg.includes('network')
    );
  }

  private getVersion(cacheKey: string): number {
    return this.keyVersions.get(cacheKey) ?? 0;
  }

  private bumpVersion(cacheKey: string): void {
    this.keyVersions.set(cacheKey, this.getVersion(cacheKey) + 1);
  }

  private withKeyLock<R>(cacheKey: string, fn: () => Promise<R>): Promise<R> {
    const prev = this.keyLocks.get(cacheKey) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const cleanup = run.then(
      () => undefined,
      () => undefined,
    );
    this.keyLocks.set(cacheKey, cleanup);
    void cleanup.then(() => {
      if (this.keyLocks.get(cacheKey) === cleanup) {
        this.keyLocks.delete(cacheKey);
      }
    });
    return run;
  }

  private toLookbackTimestamp(iso: string): Timestamp {
    const date = new Date(iso);
    const ms = !isNaN(date.getTime()) && date.getTime() > 0
      ? Math.max(0, date.getTime() - DELTA_LOOKBACK_MS)
      : 0;
    return Timestamp.fromDate(new Date(ms));
  }

  private extractDocId(entry: unknown): string {
    const docId = (entry as { docId?: unknown } | null | undefined)?.docId;
    return typeof docId === 'string' ? docId : '';
  }

  private removeExistingByDocId<ID extends string, T extends { [key in ID]: string }>(
    map: Map<string, T>,
    idField: ID,
    docId: string,
    keepKey?: string,
  ): void {
    if (!docId || idField === 'docId') return;
    for (const [existingKey, val] of map.entries()) {
      if (existingKey !== keepKey && this.extractDocId(val) === docId) {
        map.delete(existingKey);
      }
    }
  }

  /**
   * Immediately loads any cached collection from IndexedDB into the target SearchableSet.
   * Returns true if cached data was found (or is already live in memory for cacheKey).
   */
  async loadCachedData<ID extends string, T extends { [key in ID]: string }>(
    cacheKey: string,
    targetSet: SearchableSet<ID, T>,
    sortFn?: (a: T, b: T) => number,
    filterFn?: (item: T) => boolean,
  ): Promise<boolean> {
    return await this.withKeyLock(cacheKey, async () => {
      try {
        if (this.loadedCacheKeyBySet.get(targetSet) === cacheKey && !targetSet.loading()) {
          return true;
        }
        const bundle = await this.idb.get<CachedCollectionBundle<T>>(cacheKey);
        if (isCurrentCacheBundle(bundle) && Array.isArray(bundle.entries)) {
          const filtered = filterFn ? bundle.entries.filter(filterFn) : bundle.entries;
          const sorted = sortFn ? [...filtered].sort(sortFn) : filtered;
          targetSet.setEntries(sorted);
          this.loadedCacheKeyBySet.set(targetSet, cacheKey);
          return true;
        }
      } catch (err) {
        console.warn(`[IncrementalSync] Error loading cache for ${cacheKey}:`, err);
      }
      return false;
    });
  }

  /**
   * Reads validated cached entries from IndexedDB under the per-key FIFO lock.
   * Returns `null` if no bundle exists or its schemaVersion is outdated.
   */
  async readValidCachedEntries<T>(cacheKey: string): Promise<T[] | null> {
    return await this.withKeyLock(cacheKey, async () => {
      try {
        const bundle = await this.idb.get<CachedCollectionBundle<T>>(cacheKey);
        if (isCurrentCacheBundle(bundle) && Array.isArray(bundle.entries)) {
          return bundle.entries;
        }
      } catch (err) {
        console.warn(`[IncrementalSync] Error reading valid cache for ${cacheKey}:`, err);
      }
      return null;
    });
  }

  /**
   * Race-free bridge combining instant IndexedDB hydration with a live Firestore
   * `onSnapshot` listener.
   *
   * Concurrency invariants:
   * 1. Disposed guard: unsubscribing cancels any pending IDB hydration or persistence.
   * 2. Live-wins guard: if `onSnapshot` emits before the async IDB read settles, the
   *    older IDB bundle is discarded so live data is never overwritten.
   * 3. Offline-empty guard: an empty `fromCache: true` Firestore snapshot never
   *    clobbers already-hydrated non-empty IDB entries.
   * 4. Serialized writes: all IndexedDB writes flow through `saveCachedBundle`
   *    (per-key FIFO lock + OCC version bump + `CACHE_SCHEMA_VERSION`).
   */
  watchCachedRealtime<T>(config: WatchCachedRealtimeConfig<T>): Unsubscribe {
    const {
      cacheKey,
      firestoreQuery,
      docConverter,
      transform,
      maxCachedEntries,
      keepTail = true,
      includeMetadataChanges = false,
      onData,
      onError,
    } = config;

    let disposed = false;
    let hasAuthoritativeEmission = false;
    let hasServerSnapshot = false;
    let hydratedCount = 0;

    // 1. Instant local hydration from IndexedDB (serialized under key lock)
    void this.readValidCachedEntries<T>(cacheKey).then((cached) => {
      if (disposed || hasAuthoritativeEmission || !cached) return;
      hydratedCount = cached.length;
      const docMeta: Record<string, { fromCache: boolean; hasPendingWrites: boolean }> = {};
      for (const item of cached) {
        const id = this.extractDocId(item);
        if (id) {
          docMeta[id] = { fromCache: true, hasPendingWrites: false };
        }
      }
      onData(cached, {
        fromCache: true,
        hasPendingWrites: false,
        docMeta,
      });
    });

    // 2. Live Firestore listener
    const handleSnapshot = (snap: {
      empty: boolean;
      metadata?: { fromCache?: boolean; hasPendingWrites?: boolean };
      docs: Array<
        GenericFsDoc & {
          metadata?: { fromCache?: boolean; hasPendingWrites?: boolean };
        }
      >;
    }) => {
      if (disposed) return;

      const fromCache = Boolean(snap.metadata?.fromCache);
      const hasPendingWrites = Boolean(snap.metadata?.hasPendingWrites);

      // Protect hydrated IndexedDB cache from being wiped by an empty offline SDK snapshot
      if (fromCache && snap.empty && hydratedCount > 0) {
        return;
      }

      const docMeta: Record<string, { fromCache: boolean; hasPendingWrites: boolean }> = {};
      let items = snap.docs.map((d) => {
        docMeta[d.id] = {
          fromCache: Boolean(d.metadata?.fromCache ?? fromCache),
          hasPendingWrites: Boolean(d.metadata?.hasPendingWrites ?? hasPendingWrites),
        };
        return docConverter(d);
      });

      if (transform) {
        items = transform(items);
      }

      // Only mark authoritative if confirmed by server OR non-empty, so an early empty
      // `fromCache` SDK snapshot cannot suppress a populated IndexedDB hydration.
      if (!fromCache || items.length > 0) {
        hasAuthoritativeEmission = true;
      }
      if (!fromCache) {
        hasServerSnapshot = true;
      }

      onData(items, {
        fromCache,
        hasPendingWrites,
        docMeta,
      });

      // Persist server-confirmed snapshots (including legitimate empties), or non-empty
      // cached snapshots before the first server snapshot arrives.
      const shouldPersist = !fromCache || (items.length > 0 && !hasServerSnapshot);
      if (shouldPersist) {
        let toPersist = items;
        if (typeof maxCachedEntries === 'number' && maxCachedEntries > 0 && items.length > maxCachedEntries) {
          toPersist = keepTail
            ? items.slice(items.length - maxCachedEntries)
            : items.slice(0, maxCachedEntries);
        }
        void this.saveCachedBundle(cacheKey, toPersist);
      }
    };

    const handleError = (err: Error) => {
      if (disposed) return;
      onError?.(err);
    };

    const unsub = includeMetadataChanges
      ? onSnapshot(firestoreQuery, { includeMetadataChanges: true }, handleSnapshot as never, handleError)
      : onSnapshot(firestoreQuery, handleSnapshot as never, handleError);

    return () => {
      disposed = true;
      unsub();
    };
  }

  /**
   * Race-free single-document bridge combining instant IndexedDB hydration
   * with a live Firestore document `onSnapshot` listener.
   *
   * Stores the document as a 0- or 1-element `CachedCollectionBundle<T>` so
   * cache inspection, schema-version invalidation, and `clearAllCaches` apply
   * uniformly alongside collection caches.
   */
  watchCachedDocRealtime<T>(config: WatchCachedDocRealtimeConfig<T>): Unsubscribe {
    const {
      cacheKey,
      docRef,
      docConverter,
      includeMetadataChanges = false,
      onData,
      onError,
    } = config;

    let disposed = false;
    let hasAuthoritativeEmission = false;
    let hasServerSnapshot = false;
    let hadHydratedItem = false;

    void this.readValidCachedEntries<T>(cacheKey).then((cached) => {
      if (disposed || hasAuthoritativeEmission || !cached) return;
      const item = cached[0] ?? null;
      hadHydratedItem = item !== null;
      onData(item, { fromCache: true, hasPendingWrites: false });
    });

    const handleSnapshot = (
      snap: GenericFsDoc & {
        exists: () => boolean;
        metadata?: { fromCache?: boolean; hasPendingWrites?: boolean };
      },
    ) => {
      if (disposed) return;

      const fromCache = Boolean(snap.metadata?.fromCache);
      const hasPendingWrites = Boolean(snap.metadata?.hasPendingWrites);
      const exists = typeof snap.exists === 'function' ? snap.exists() : Boolean(snap.data());

      if (fromCache && !exists && hadHydratedItem) {
        return;
      }

      const item = exists ? docConverter(snap) : null;

      if (!fromCache || item !== null) {
        hasAuthoritativeEmission = true;
      }
      if (!fromCache) {
        hasServerSnapshot = true;
      }

      onData(item, { fromCache, hasPendingWrites });

      const shouldPersist = !fromCache || (item !== null && !hasServerSnapshot);
      if (shouldPersist) {
        void this.saveCachedBundle(cacheKey, item ? [item] : []);
      }
    };

    const handleError = (err: Error) => {
      if (disposed) return;
      onError?.(err);
    };

    const unsub = includeMetadataChanges
      ? onSnapshot(docRef, { includeMetadataChanges: true }, handleSnapshot as never, handleError)
      : onSnapshot(docRef, handleSnapshot as never, handleError);

    return () => {
      disposed = true;
      unsub();
    };
  }

  /**
   * Persists a bundle of entries to IndexedDB cache under cacheKey with the provided or current timestamp.
   */
  async saveCachedBundle<T>(
    cacheKey: string,
    entries: T[],
    lastSyncTimestamp?: string,
  ): Promise<void> {
    await this.withKeyLock(cacheKey, async () => {
      try {
        this.bumpVersion(cacheKey);
        await this.idb.set(cacheKey, {
          schemaVersion: CACHE_SCHEMA_VERSION,
          entries,
          lastSyncTimestamp: lastSyncTimestamp || new Date().toISOString(),
        });
      } catch (err) {
        console.warn(`[IncrementalSync] Error saving cache for ${cacheKey}:`, err);
      }
    });
  }

  /**
   * Performs an incremental delta sync from Firestore, merges updates/deletions,
   * updates the SearchableSet in memory, and persists back to IndexedDB.
   */
  async syncCollection<ID extends string, T extends { [key in ID]: string }>(
    config: SyncCollectionConfig<ID, T>,
  ): Promise<void> {
    const { cacheKey, forceFullRefresh } = config;
    const existing = this.inFlightSyncs.get(cacheKey);
    if (existing) {
      if (!forceFullRefresh && this.getVersion(cacheKey) === existing.startVersion) {
        return await existing.promise;
      }
      await existing.promise;
      return await this.syncCollection(config);
    }

    const startVersion = this.getVersion(cacheKey);
    const promise = this.runSyncCollection(config);
    this.inFlightSyncs.set(cacheKey, { promise, startVersion });

    try {
      await promise;
    } finally {
      if (this.inFlightSyncs.get(cacheKey)?.promise === promise) {
        this.inFlightSyncs.delete(cacheKey);
      }
    }
  }

  private async runSyncCollection<ID extends string, T extends { [key in ID]: string }>(
    config: SyncCollectionConfig<ID, T>,
  ): Promise<void> {
    this.activeSyncs.update((n) => n + 1);
    const {
      cacheKey,
      collectionPath,
      idField,
      targetSet,
      docConverter,
      sortFn,
      additionalFilter,
      forceFullRefresh,
    } = config;

    try {
      // Phase 1 (locked): Read cached bundle and capture OCC version before network I/O.
      const { startBundle, startVersion } = await this.withKeyLock(cacheKey, async () => {
        const version = this.getVersion(cacheKey);
        const bundle = await this.idb.get<CachedCollectionBundle<T>>(cacheKey);
        if (
          !forceFullRefresh &&
          isCurrentCacheBundle(bundle) &&
          bundle.lastSyncTimestamp &&
          Array.isArray(bundle.entries) &&
          (targetSet.loading() || this.loadedCacheKeyBySet.get(targetSet) !== cacheKey)
        ) {
          const filtered = additionalFilter
            ? bundle.entries.filter(additionalFilter)
            : bundle.entries;
          const initialSorted = sortFn ? [...filtered].sort(sortFn) : filtered;
          targetSet.setEntries(initialSorted);
          this.loadedCacheKeyBySet.set(targetSet, cacheKey);
        }
        return { startBundle: bundle, startVersion: version };
      });

      if (forceFullRefresh || !isCurrentCacheBundle(startBundle) || !startBundle.lastSyncTimestamp) {
        const confirmedCursor = await this.performFullSyncInternal(config, startVersion);
        if (config.enableRealtimeTail && confirmedCursor !== null) {
          this.ensureDeltaWatcher(config, confirmedCursor || new Date().toISOString());
        }
        return;
      }

      const lastSyncIso = startBundle.lastSyncTimestamp;
      const lookbackTimestamp = this.toLookbackTimestamp(lastSyncIso);

      // Phase 2 (unlocked network I/O): Query delta changes + tombstones directly from server
      // so stale persistentLocalCache never masks remote edits made on another device.
      const colRef = collection(this.db, collectionPath);
      const constraints: QueryConstraint[] = config.queryConstraints ? [...config.queryConstraints] : [];
      const deltaQuery = query(
        colRef,
        ...constraints,
        where('lastUpdated', '>=', lookbackTimestamp),
        orderBy('lastUpdated', 'asc'),
      );

      let deltaError: unknown = null;
      const [deltaSnap, tombstoneResult] = await Promise.all([
        this.fetchQueryFromServer(deltaQuery).catch((err) => {
          deltaError = err;
          return null;
        }),
        this.fetchTombstones(collectionPath, lastSyncIso),
      ]);

      if (!deltaSnap) {
        if (this.isOfflineOrNetworkError(deltaError)) {
          this.pendingServerRetry.add(cacheKey);
          console.warn(
            `[IncrementalSync] Server unreachable during delta sync on ${collectionPath}; keeping cached entries and scheduling retry:`,
            deltaError,
          );
          if (config.enableRealtimeTail) {
            this.ensureDeltaWatcher(config, lastSyncIso);
          }
          return;
        }
        console.warn(
          `[IncrementalSync] Delta query on ${collectionPath} failed, falling back to full sync:`,
          deltaError,
        );
        const confirmedCursor = await this.performFullSyncInternal(config, startVersion);
        if (config.enableRealtimeTail && confirmedCursor !== null) {
          this.ensureDeltaWatcher(config, confirmedCursor || new Date().toISOString());
        }
        return;
      }

      const deltaFromCache = Boolean(
        (deltaSnap as { metadata?: { fromCache?: boolean } }).metadata?.fromCache,
      );
      const serverConfirmed = !deltaFromCache && tombstoneResult.serverConfirmed;
      if (serverConfirmed) {
        this.pendingServerRetry.delete(cacheKey);
        this.lastServerSyncAt.set(cacheKey, Date.now());
      } else {
        this.pendingServerRetry.add(cacheKey);
      }

      let committedCursorIso = lastSyncIso;

      // Phase 3 (locked): Commit iff no local mutation/clear occurred while network I/O was in flight.
      await this.withKeyLock(cacheKey, async () => {
        if (this.getVersion(cacheKey) !== startVersion) {
          // A local upsert, delete, or clearCache ran while this query was in flight.
          // Abort this stale commit so newer local state and the conservative cursor are preserved.
          return;
        }

        const hasInvalidCachedEntries = additionalFilter
          ? startBundle.entries.some((entry) => !additionalFilter(entry))
          : false;

        if (deltaSnap.empty && tombstoneResult.ids.length === 0 && !hasInvalidCachedEntries) {
          if (targetSet.loading() || this.loadedCacheKeyBySet.get(targetSet) !== cacheKey) {
            const initialSorted = sortFn ? [...startBundle.entries].sort(sortFn) : startBundle.entries;
            targetSet.setEntries(initialSorted);
            this.loadedCacheKeyBySet.set(targetSet, cacheKey);
          }
          return;
        }

        const map = new Map<string, T>();
        for (const item of startBundle.entries) {
          if (!additionalFilter || additionalFilter(item)) {
            map.set(item[idField], item);
          }
        }

        let maxLastUpdated = lastSyncIso;
        for (const d of deltaSnap.docs) {
          const item = docConverter(d);
          const key = item[idField];
          const docId = this.extractDocId(item) || d.id;

          this.removeExistingByDocId(map, idField, docId, key);
          if (!additionalFilter || additionalFilter(item)) {
            map.set(key, item);
          } else {
            map.delete(key);
          }

          const itemTime = (item as unknown as { lastUpdated?: string }).lastUpdated;
          if (itemTime && itemTime > maxLastUpdated) {
            maxLastUpdated = itemTime;
          }
        }

        for (const deletedDocId of tombstoneResult.ids) {
          map.delete(deletedDocId);
          this.removeExistingByDocId(map, idField, deletedDocId);
        }

        if (tombstoneResult.maxDeletedAt && tombstoneResult.maxDeletedAt > maxLastUpdated) {
          maxLastUpdated = tombstoneResult.maxDeletedAt;
        }

        const mergedEntries = Array.from(map.values());
        const sorted = sortFn ? mergedEntries.sort(sortFn) : mergedEntries;

        targetSet.setEntries(sorted);
        this.loadedCacheKeyBySet.set(targetSet, cacheKey);

        if (!deltaFromCache) {
          committedCursorIso = maxLastUpdated;
          await this.idb.set(cacheKey, {
            schemaVersion: CACHE_SCHEMA_VERSION,
            entries: sorted,
            lastSyncTimestamp: maxLastUpdated,
          });
        }
      });

      if (config.enableRealtimeTail) {
        this.ensureDeltaWatcher(config, committedCursorIso);
      }
    } catch (err: unknown) {
      this.pendingServerRetry.add(cacheKey);
      console.warn(`[IncrementalSync] Network error syncing ${collectionPath}:`, err);
      if (targetSet.entries().length > 0) {
        console.log(`[IncrementalSync] Retaining ${targetSet.entries().length} cached entries for ${collectionPath} during offline mode.`);
      } else {
        targetSet.setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      this.activeSyncs.update((n) => Math.max(0, n - 1));
    }
  }

  /**
   * Performs a clean full fetch of the entire collection and initializes the local cache.
   */
  async performFullSync<ID extends string, T extends { [key in ID]: string }>(
    config: SyncCollectionConfig<ID, T>,
  ): Promise<void> {
    const startVersion = await this.withKeyLock(config.cacheKey, async () =>
      this.getVersion(config.cacheKey),
    );
    await this.performFullSyncInternal(config, startVersion);
  }

  private async performFullSyncInternal<ID extends string, T extends { [key in ID]: string }>(
    config: SyncCollectionConfig<ID, T>,
    startVersion: number,
  ): Promise<string | null> {
    const {
      cacheKey,
      collectionPath,
      idField,
      targetSet,
      docConverter,
      sortFn,
      additionalFilter,
    } = config;

    const colRef = collection(this.db, collectionPath);
    const constraints: QueryConstraint[] = config.queryConstraints ? [...config.queryConstraints] : [];
    const baseQuery = constraints.length > 0 ? query(colRef, ...constraints) : colRef;
    const snap = await this.fetchQueryFromServer(baseQuery);
    const fromCache = Boolean(
      (snap as { metadata?: { fromCache?: boolean } }).metadata?.fromCache,
    );

    if (fromCache) {
      this.pendingServerRetry.add(cacheKey);
    } else {
      this.pendingServerRetry.delete(cacheKey);
      this.lastServerSyncAt.set(cacheKey, Date.now());
    }

    let confirmedCursor: string | null = null;

    await this.withKeyLock(cacheKey, async () => {
      if (this.getVersion(cacheKey) !== startVersion) {
        return;
      }

      let maxLastUpdated = new Date(0).toISOString();
      const map = new Map<string, T>();

      for (const d of snap.docs) {
        const item = docConverter(d);
        const key = item[idField];
        const docId = this.extractDocId(item) || d.id;
        if (!additionalFilter || additionalFilter(item)) {
          this.removeExistingByDocId(map, idField, docId, key);
          map.set(key, item);
        }
        const itemTime = (item as unknown as { lastUpdated?: string }).lastUpdated;
        if (itemTime && itemTime > maxLastUpdated) {
          maxLastUpdated = itemTime;
        }
      }

      const sorted = sortFn ? Array.from(map.values()).sort(sortFn) : Array.from(map.values());
      if (!fromCache || targetSet.entries().length === 0) {
        targetSet.setEntries(sorted);
        this.loadedCacheKeyBySet.set(targetSet, cacheKey);
      }

      if (fromCache) {
        return;
      }

      const confirmedTimestamp =
        maxLastUpdated === new Date(0).toISOString() ? '' : maxLastUpdated;
      confirmedCursor = confirmedTimestamp;

      await this.idb.set(cacheKey, {
        schemaVersion: CACHE_SCHEMA_VERSION,
        entries: sorted,
        lastSyncTimestamp: confirmedTimestamp,
      });
    });

    return confirmedCursor;
  }

  /**
   * Attaches a lightweight live `onSnapshot` tail listener on `lastUpdated >= cursor`
   * (plus matching deletion tombstones) so edits made on another device arrive in real
   * time and update both the in-memory SearchableSet and IndexedDB cache.
   */
  private ensureDeltaWatcher<ID extends string, T extends { [key in ID]: string }>(
    config: SyncCollectionConfig<ID, T>,
    cursorIso: string,
  ): void {
    let subscribe: typeof onSnapshot | undefined;
    try {
      subscribe = onSnapshot;
    } catch {
      subscribe = undefined;
    }
    if (typeof subscribe !== 'function') {
      return;
    }

    const {
      cacheKey,
      collectionPath,
      idField,
      targetSet,
      docConverter,
      sortFn,
      additionalFilter,
      forceFullRefresh,
    } = config;

    const existing = this.deltaWatchers.get(cacheKey);
    if (
      existing &&
      !existing.errored &&
      !forceFullRefresh &&
      existing.collectionPath === collectionPath &&
      existing.targetSet === targetSet
    ) {
      return;
    }

    if (existing) {
      this.stopDeltaWatcher(cacheKey);
    }

    let disposed = false;
    let isFirstDeltaEmission = true;
    const lookbackTimestamp = this.toLookbackTimestamp(cursorIso);

    const colRef = collection(this.db, collectionPath);
    const constraints: QueryConstraint[] = config.queryConstraints ? [...config.queryConstraints] : [];
    const tailQuery = query(
      colRef,
      ...constraints,
      where('lastUpdated', '>=', lookbackTimestamp),
      orderBy('lastUpdated', 'asc'),
    );

    const watcherEntry: DeltaWatcherEntry = {
      cacheKey,
      collectionPath,
      targetSet,
      unsubDelta: null,
      unsubTombstones: null,
      errored: false,
      dispose: () => {
        disposed = true;
        try {
          watcherEntry.unsubDelta?.();
        } catch {
          // Ignore unsubscribe errors
        }
        try {
          watcherEntry.unsubTombstones?.();
        } catch {
          // Ignore unsubscribe errors
        }
        watcherEntry.unsubDelta = null;
        watcherEntry.unsubTombstones = null;
      },
    };

    const handleDeltaSnapshot = (snap: {
      empty: boolean;
      metadata?: { fromCache?: boolean };
      docs: GenericFsDoc[];
      docChanges?: () => Array<{ type: string; doc: GenericFsDoc }>;
    }) => {
      if (disposed) return;

      const fromCache = Boolean(snap.metadata?.fromCache);
      const firstEmission = isFirstDeltaEmission;
      isFirstDeltaEmission = false;

      if (fromCache && snap.empty) {
        return;
      }

      const docsToMerge =
        !firstEmission && typeof snap.docChanges === 'function'
          ? snap
              .docChanges()
              .filter((c) => c.type === 'added' || c.type === 'modified')
              .map((c) => c.doc)
          : snap.docs;

      if (docsToMerge.length === 0) {
        if (!fromCache) {
          this.pendingServerRetry.delete(cacheKey);
          this.lastServerSyncAt.set(cacheKey, Date.now());
        }
        return;
      }

      // Skip purely cached echoes unless server-confirmed so stale SDK cache never overwrites newer state.
      if (fromCache) {
        return;
      }

      void this.withKeyLock(cacheKey, async () => {
        if (disposed) return;

        const bundle = await this.idb.get<CachedCollectionBundle<T>>(cacheKey);
        const baseEntries =
          isCurrentCacheBundle(bundle) && Array.isArray(bundle.entries)
            ? bundle.entries
            : targetSet.entries();
        let maxLastUpdated =
          (isCurrentCacheBundle(bundle) && bundle.lastSyncTimestamp) || cursorIso;

        const map = new Map<string, T>();
        for (const item of baseEntries) {
          if (!additionalFilter || additionalFilter(item)) {
            map.set(item[idField], item);
          }
        }

        for (const d of docsToMerge) {
          const item = docConverter(d);
          const key = item[idField];
          const docId = this.extractDocId(item) || d.id;

          this.removeExistingByDocId(map, idField, docId, key);
          if (!additionalFilter || additionalFilter(item)) {
            map.set(key, item);
          } else {
            map.delete(key);
          }

          const itemTime = (item as unknown as { lastUpdated?: string }).lastUpdated;
          if (itemTime && itemTime > maxLastUpdated) {
            maxLastUpdated = itemTime;
          }
        }

        const mergedEntries = Array.from(map.values());
        const sorted = sortFn ? mergedEntries.sort(sortFn) : mergedEntries;

        targetSet.setEntries(sorted);
        this.loadedCacheKeyBySet.set(targetSet, cacheKey);

        this.bumpVersion(cacheKey);
        await this.idb.set(cacheKey, {
          schemaVersion: CACHE_SCHEMA_VERSION,
          entries: sorted,
          lastSyncTimestamp: maxLastUpdated,
        });
        this.pendingServerRetry.delete(cacheKey);
        this.lastServerSyncAt.set(cacheKey, Date.now());
      });
    };

    try {
      watcherEntry.unsubDelta = onSnapshot(
        tailQuery,
        handleDeltaSnapshot as never,
        (err) => {
          if (disposed) return;
          console.warn(
            `[IncrementalSync] Live delta tail listener errored on ${collectionPath}:`,
            err,
          );
          watcherEntry.errored = true;
          this.pendingServerRetry.add(cacheKey);
        },
      );
    } catch (err) {
      console.warn(
        `[IncrementalSync] Could not attach live delta tail listener on ${collectionPath}:`,
        err,
      );
      watcherEntry.errored = true;
      return;
    }

    // Attach lightweight tombstone tail listener so remote deletions propagate live too.
    try {
      const simpleName = collectionPath.split('/').pop() || collectionPath;
      const tombstonesRef = collection(this.db, `system/deletions/${simpleName}`);
      const tombstonesQuery = query(
        tombstonesRef,
        where('deletedAt', '>=', lookbackTimestamp),
      );
      watcherEntry.unsubTombstones = onSnapshot(
        tombstonesQuery,
        (snap: {
          empty: boolean;
          metadata?: { fromCache?: boolean };
          docs: Array<{ id: string; data?: () => { deletedAt?: unknown } }>;
        }) => {
          if (disposed || snap.empty || snap.metadata?.fromCache) {
            return;
          }
          const deletedIds: string[] = [];
          let maxDeletedAt = '';
          for (const d of snap.docs) {
            deletedIds.push(d.id);
            const data = typeof d.data === 'function' ? d.data() : undefined;
            if (data?.deletedAt) {
              const deletedIso = normalizeLastUpdated(data.deletedAt);
              if (deletedIso > maxDeletedAt) {
                maxDeletedAt = deletedIso;
              }
            }
          }
          if (deletedIds.length === 0) return;

          void this.withKeyLock(cacheKey, async () => {
            if (disposed) return;
            const bundle = await this.idb.get<CachedCollectionBundle<T>>(cacheKey);
            const baseEntries =
              isCurrentCacheBundle(bundle) && Array.isArray(bundle.entries)
                ? bundle.entries
                : targetSet.entries();
            let maxLastUpdated =
              (isCurrentCacheBundle(bundle) && bundle.lastSyncTimestamp) || cursorIso;

            const map = new Map<string, T>();
            for (const item of baseEntries) {
              map.set(item[idField], item);
            }

            let changed = false;
            for (const deletedDocId of deletedIds) {
              const beforeSize = map.size;
              map.delete(deletedDocId);
              this.removeExistingByDocId(map, idField, deletedDocId);
              if (map.size !== beforeSize) {
                changed = true;
              }
            }

            if (maxDeletedAt && maxDeletedAt > maxLastUpdated) {
              maxLastUpdated = maxDeletedAt;
            }

            if (!changed && maxLastUpdated === bundle?.lastSyncTimestamp) {
              return;
            }

            const sorted = sortFn
              ? Array.from(map.values()).sort(sortFn)
              : Array.from(map.values());
            targetSet.setEntries(sorted);
            this.loadedCacheKeyBySet.set(targetSet, cacheKey);

            this.bumpVersion(cacheKey);
            await this.idb.set(cacheKey, {
              schemaVersion: CACHE_SCHEMA_VERSION,
              entries: sorted,
              lastSyncTimestamp: maxLastUpdated,
            });
          });
        },
        (err) => {
          if (disposed) return;
          console.warn(
            `[IncrementalSync] Live tombstone listener errored on ${collectionPath}:`,
            err,
          );
        },
      );
    } catch {
      // Tombstone listener is best-effort; delta sync still reconciles tombstones on resume.
    }

    this.deltaWatchers.set(cacheKey, watcherEntry);
  }

  /**
   * Fetches deleted document IDs from the deletions tombstone collection.
   */
  private async fetchTombstones(
    collectionPath: string,
    sinceIso: string,
  ): Promise<{ ids: string[]; maxDeletedAt: string; serverConfirmed: boolean }> {
    try {
      const lookbackTimestamp = this.toLookbackTimestamp(sinceIso);

      const simpleName = collectionPath.split('/').pop() || collectionPath;
      const tombstonesRef = collection(this.db, `system/deletions/${simpleName}`);
      const q = query(
        tombstonesRef,
        where('deletedAt', '>=', lookbackTimestamp),
      );
      const snap = await this.fetchQueryFromServer(q);
      const fromCache = Boolean(
        (snap as { metadata?: { fromCache?: boolean } }).metadata?.fromCache,
      );
      let maxDeletedAt = '';
      const ids: string[] = [];
      for (const d of snap.docs) {
        ids.push(d.id);
        const data = (typeof d.data === 'function' ? d.data() : undefined) as
          | { deletedAt?: unknown }
          | undefined;
        if (data?.deletedAt) {
          const deletedIso = normalizeLastUpdated(data.deletedAt);
          if (deletedIso > maxDeletedAt) {
            maxDeletedAt = deletedIso;
          }
        }
      }
      return { ids, maxDeletedAt, serverConfirmed: !fromCache };
    } catch {
      return { ids: [], maxDeletedAt: '', serverConfirmed: false };
    }
  }

  /**
   * Gets a summary of all currently cached collections in IndexedDB.
   */
  async getAllCachedCollectionSummaries(): Promise<CachedCollectionSummary[]> {
    const keys = await this.idb.keys();
    const summaries: CachedCollectionSummary[] = [];

    for (const key of keys) {
      const bundle = await this.idb.get<CachedCollectionBundle<unknown>>(key);
      if (bundle && Array.isArray(bundle.entries)) {
        const jsonStr = JSON.stringify(bundle);
        summaries.push({
          cacheKey: key,
          count: bundle.entries.length,
          lastSyncTimestamp: bundle.lastSyncTimestamp || 'Unknown',
          approximateSizeBytes: new Blob([jsonStr]).size,
        });
      }
    }

    return summaries.sort((a, b) => a.cacheKey.localeCompare(b.cacheKey));
  }

  /**
   * Retrieves the raw cached bundle for a specific cache key.
   */
  async getCachedBundle<T = unknown>(cacheKey: string): Promise<CachedCollectionBundle<T> | undefined> {
    return await this.idb.get<CachedCollectionBundle<T>>(cacheKey);
  }

  /**
   * Optimistically updates or inserts an entry in the IndexedDB cached bundle.
   *
   * Never advances `bundle.lastSyncTimestamp`: a single-document write cannot prove
   * that no earlier-timestamped documents changed in the collection, and local clocks
   * may skew ahead of Firestore server time. Only collection-wide syncs advance the cursor.
   */
  async upsertCachedEntry<ID extends string, T extends { [key in ID]: string }>(
    cacheKey: string,
    idField: ID,
    entry: T,
  ): Promise<void> {
    await this.withKeyLock(cacheKey, async () => {
      try {
        this.bumpVersion(cacheKey);
        const id = entry[idField];
        const docId = this.extractDocId(entry);

        const bundle = await this.idb.get<CachedCollectionBundle<T>>(cacheKey);
        if (isCurrentCacheBundle(bundle) && Array.isArray(bundle.entries)) {
          const filtered =
            idField !== 'docId' && docId
              ? bundle.entries.filter(
                  (e) => e[idField] === id || this.extractDocId(e) !== docId,
                )
              : bundle.entries;
          const idx = filtered.findIndex((e) => e[idField] === id);
          const entries =
            idx >= 0
              ? [...filtered.slice(0, idx), entry, ...filtered.slice(idx + 1)]
              : [...filtered, entry];

          await this.idb.set(cacheKey, {
            ...bundle,
            schemaVersion: CACHE_SCHEMA_VERSION,
            entries,
          });
        }
      } catch (err) {
        console.warn(`[IncrementalSync] Error upserting cached entry for ${cacheKey}:`, err);
      }
    });
  }

  /**
   * Optimistically deletes an entry from the IndexedDB cached bundle.
   */
  async deleteCachedEntry<ID extends string, T extends { [key in ID]: string }>(
    cacheKey: string,
    idField: ID,
    id: string,
    docId?: string,
  ): Promise<void> {
    await this.withKeyLock(cacheKey, async () => {
      try {
        this.bumpVersion(cacheKey);
        const bundle = await this.idb.get<CachedCollectionBundle<T>>(cacheKey);
        if (isCurrentCacheBundle(bundle) && Array.isArray(bundle.entries)) {
          const entries = bundle.entries.filter((e) => {
            if (id && e[idField] === id) return false;
            if (docId && this.extractDocId(e) === docId) return false;
            return true;
          });
          await this.idb.set(cacheKey, {
            ...bundle,
            schemaVersion: CACHE_SCHEMA_VERSION,
            entries,
          });
        }
      } catch (err) {
        console.warn(`[IncrementalSync] Error deleting cached entry for ${cacheKey}:`, err);
      }
    });
  }

  /**
   * Clears local cache for a specific collection.
   */
  async clearCache(cacheKey: string): Promise<void> {
    this.stopDeltaWatcher(cacheKey);
    this.lastServerSyncAt.delete(cacheKey);
    this.pendingServerRetry.delete(cacheKey);
    await this.withKeyLock(cacheKey, async () => {
      this.bumpVersion(cacheKey);
      await this.idb.delete(cacheKey);
    });
  }

  // Clears all cached collections while preserving unsaved local drafts and offline queued actions.
  async clearAllCaches(): Promise<void> {
    const keys = await this.idb.keys();
    await Promise.all(
      keys
        .filter(
          (key) =>
            !key.startsWith(LOCAL_DRAFT_KEY_PREFIX) && key !== ACTION_QUEUE_STORAGE_KEY,
        )
        .map((key) => this.clearCache(key)),
    );
  }
}



