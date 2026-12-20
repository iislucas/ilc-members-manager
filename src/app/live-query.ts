/* live-query.ts
 *
 * Reusable reactive Firestore query primitive backed by IndexedDB cache
 * hydration + live `onSnapshot` updates via `IncrementalSyncService.watchCachedRealtime`.
 *
 * Designed for scoped / parameterized queries that are not full top-level
 * `SyncedCollection`s (e.g., `/members/{id}/orders`, `/instructors/{id}/gradings`,
 * `/events/{id}/registrations`, `/members/{id}/uploads`):
 *
 * - Reactively tracks signals read inside `queryFn()`.
 * - Deduplicates subscriptions by `cacheKey` so unrelated signal re-emissions
 *   with the same query parameters never churn Firestore listeners.
 * - Inherits all 4 concurrency invariants of `watchCachedRealtime` (disposed
 *   guard, live-wins guard, offline-empty guard, FIFO-locked IDB persistence).
 * - Exposes signal state (`entries`, `loading`, `error`, `fromCache`,
 *   `hasPendingWrites`, `isHealthy`), optimistic `mutateLocal()`, `retry()` for
 *   reconnect recovery (`resumeSync`), and automatic teardown via `DestroyRef`.
 */

import {
  DestroyRef,
  effect,
  inject,
  Injector,
  signal,
  Signal,
  untracked,
} from '@angular/core';
import {
  DocumentData,
  onSnapshot,
  Query,
  Unsubscribe,
} from 'firebase/firestore';
import { GenericFsDoc } from '../../functions/src/data-model/base';
import {
  IncrementalSyncService,
  RealtimeSnapshotMeta,
} from './incremental-sync.service';

export interface LiveQueryTargetSet<T> {
  setEntries(entries: T[]): void;
  setError(error: string): void;
}

export interface LiveQuerySpec<T> {
  /** Unique IndexedDB cache key for this scoped query (e.g. `my_orders_${memberDocId}`). */
  cacheKey: string;
  /** Firestore query or collection reference to watch with `onSnapshot`. */
  firestoreQuery: Query<DocumentData>;
  /** Converter from a Firestore document snapshot to domain object `T`. */
  docConverter: (doc: GenericFsDoc) => T;
  /** Optional post-map sort/filter transform (applied before caching and emitting). */
  transform?: (items: T[]) => T[];
  /** Optional max number of entries persisted to IndexedDB. */
  maxCachedEntries?: number;
  /** When capping cached entries, keep the tail (true, default) or head (false). */
  keepTail?: boolean;
  /** Whether to listen for Firestore metadata changes (default false). */
  includeMetadataChanges?: boolean;
}

export interface LiveQueryOptions<T> {
  /** Optional `SearchableSet` (or compatible sink) to mirror entries and errors into automatically. */
  targetSet?: LiveQueryTargetSet<T>;
  /** Optional `IncrementalSyncService` override (defaults to `inject(IncrementalSyncService)`). */
  syncService?: IncrementalSyncService | null;
  /** Optional Angular `Injector` when invoked outside an injection context. */
  injector?: Injector;
  /** Optional callback invoked on every cache-hydrated or live emission. */
  onData?: (items: T[], meta: RealtimeSnapshotMeta) => void;
  /** Optional callback invoked when the underlying Firestore listener errors. */
  onError?: (err: Error) => void;
  /** Optional label for error logging. */
  label?: string;
}

export interface LiveQueryHandle<T> {
  /** Latest entries (instantly hydrated from IndexedDB, then kept live from Firestore). */
  readonly entries: Signal<T[]>;
  /** True while waiting for the first cached or live emission for the active query. */
  readonly loading: Signal<boolean>;
  /** Error message from the most recent failed listener, or `null` when healthy. */
  readonly error: Signal<string | null>;
  /** True when the most recent emission came from local cache (IndexedDB or SDK cache). */
  readonly fromCache: Signal<boolean>;
  /** True when the most recent snapshot has uncommitted local writes. */
  readonly hasPendingWrites: Signal<boolean>;
  /**
   * True when the query is either inactive (`queryFn()` returned nullish) or
   * backed by an active, non-errored Firestore listener. Used by `resumeSync()`
   * to detect and re-attach dropped listeners.
   */
  readonly isHealthy: Signal<boolean>;
  /** Synchronously evaluates `queryFn()` and reconciles the active subscription. */
  syncNow(): void;
  /** Tears down and re-attaches the listener for the current query spec. */
  retry(): void;
  /** Applies an optimistic local update to `entries` (and `targetSet` if configured). */
  mutateLocal(updater: (items: T[]) => T[]): void;
  /** Permanently unsubscribes and stops reactive tracking. */
  destroy(): void;
}

/**
 * Creates a live, IndexedDB-cached Firestore query driven by reactive signals.
 * Must be called inside an Angular injection context unless `options.injector`
 * is provided.
 */
export function createLiveQuery<T>(
  queryFn: () => LiveQuerySpec<T> | null | undefined,
  options: LiveQueryOptions<T> = {},
): LiveQueryHandle<T> {
  const injector = options.injector;
  const syncService =
    options.syncService !== undefined
      ? options.syncService
      : injector
        ? injector.get(IncrementalSyncService, null)
        : inject(IncrementalSyncService, { optional: true });
  const destroyRef = injector
    ? injector.get(DestroyRef, null)
    : inject(DestroyRef, { optional: true });

  const entries = signal<T[]>([]);
  const loading = signal<boolean>(false);
  const error = signal<string | null>(null);
  const fromCache = signal<boolean>(false);
  const hasPendingWrites = signal<boolean>(false);
  const isHealthy = signal<boolean>(true);
  const retryVersion = signal<number>(0);

  let disposed = false;
  let activeUnsub: Unsubscribe | null = null;
  let activeCacheKey: string | null = null;
  let lastScopedCacheKey: string | null = null;
  let lastRetryVersion = 0;
  let subscriptionGen = 0;

  const stopActive = () => {
    if (activeUnsub) {
      activeUnsub();
      activeUnsub = null;
    }
    activeCacheKey = null;
  };

  const applySpec = (
    spec: LiveQuerySpec<T> | null | undefined,
    forceReattach: boolean,
  ) => {
    if (disposed) return;

    if (!spec) {
      stopActive();
      lastScopedCacheKey = null;
      entries.set([]);
      loading.set(false);
      error.set(null);
      fromCache.set(false);
      hasPendingWrites.set(false);
      isHealthy.set(true);
      if (options.targetSet) {
        options.targetSet.setEntries([]);
      }
      return;
    }

    // Deduplicate: keep the existing healthy listener when the cacheKey is unchanged.
    if (
      !forceReattach &&
      activeUnsub !== null &&
      activeCacheKey === spec.cacheKey &&
      isHealthy()
    ) {
      return;
    }

    const switchingScope =
      lastScopedCacheKey !== null && lastScopedCacheKey !== spec.cacheKey;
    stopActive();
    activeCacheKey = spec.cacheKey;
    lastScopedCacheKey = spec.cacheKey;
    const gen = ++subscriptionGen;

    if (switchingScope) {
      entries.set([]);
      fromCache.set(false);
      hasPendingWrites.set(false);
      if (options.targetSet) {
        options.targetSet.setEntries([]);
      }
    }
    loading.set(true);
    error.set(null);
    isHealthy.set(true);

    const handleData = (items: T[], meta: RealtimeSnapshotMeta) => {
      if (disposed || gen !== subscriptionGen) return;
      entries.set(items);
      loading.set(false);
      error.set(null);
      fromCache.set(meta.fromCache);
      hasPendingWrites.set(meta.hasPendingWrites);
      isHealthy.set(true);
      if (options.targetSet) {
        options.targetSet.setEntries(items);
      }
      options.onData?.(items, meta);
    };

    const handleError = (err: Error) => {
      if (disposed || gen !== subscriptionGen) return;
      if (options.label) {
        console.error(`[LiveQuery:${options.label}] Listener error:`, err);
      } else {
        console.error(`[LiveQuery:${spec.cacheKey}] Listener error:`, err);
      }
      // Clear active handle so a subsequent syncNow()/retry() re-attaches cleanly.
      stopActive();
      loading.set(false);
      error.set(err.message);
      isHealthy.set(false);
      if (options.targetSet) {
        options.targetSet.setError(err.message);
      }
      options.onError?.(err);
    };

    if (syncService && typeof syncService.watchCachedRealtime === 'function') {
      activeUnsub = syncService.watchCachedRealtime<T>({
        cacheKey: spec.cacheKey,
        firestoreQuery: spec.firestoreQuery,
        docConverter: spec.docConverter,
        transform: spec.transform,
        maxCachedEntries: spec.maxCachedEntries,
        keepTail: spec.keepTail,
        includeMetadataChanges: spec.includeMetadataChanges,
        onData: handleData,
        onError: handleError,
      });
    } else {
      // Fallback when IncrementalSyncService is unavailable or partially stubbed in tests.
      const handleSnap = (snap: {
        metadata?: { fromCache?: boolean; hasPendingWrites?: boolean };
        docs: GenericFsDoc[];
      }) => {
        let items = snap.docs.map(spec.docConverter);
        if (spec.transform) {
          items = spec.transform(items);
        }
        handleData(items, {
          fromCache: Boolean(snap.metadata?.fromCache),
          hasPendingWrites: Boolean(snap.metadata?.hasPendingWrites),
          docMeta: {},
        });
      };
      activeUnsub = spec.includeMetadataChanges
        ? onSnapshot(
            spec.firestoreQuery,
            { includeMetadataChanges: true },
            handleSnap as never,
            handleError,
          )
        : onSnapshot(spec.firestoreQuery, handleSnap as never, handleError);
    }
  };

  const effectRef = effect(
    () => {
      const spec = queryFn();
      const currentRetry = retryVersion();
      const force = currentRetry !== lastRetryVersion;
      lastRetryVersion = currentRetry;
      untracked(() => applySpec(spec, force));
    },
    injector ? { injector } : undefined,
  );

  const destroy = () => {
    if (disposed) return;
    disposed = true;
    stopActive();
    effectRef.destroy();
  };

  destroyRef?.onDestroy(destroy);

  return {
    entries: entries.asReadonly(),
    loading: loading.asReadonly(),
    error: error.asReadonly(),
    fromCache: fromCache.asReadonly(),
    hasPendingWrites: hasPendingWrites.asReadonly(),
    isHealthy: isHealthy.asReadonly(),
    syncNow: () => {
      if (disposed) return;
      const spec = untracked(() => queryFn());
      untracked(() => applySpec(spec, false));
    },
    retry: () => {
      if (disposed) return;
      retryVersion.update((v) => v + 1);
      const spec = untracked(() => queryFn());
      lastRetryVersion = untracked(() => retryVersion());
      untracked(() => applySpec(spec, true));
    },
    mutateLocal: (updater: (items: T[]) => T[]) => {
      if (disposed) return;
      const next = updater(untracked(() => entries()));
      entries.set(next);
      if (options.targetSet) {
        options.targetSet.setEntries(next);
      }
    },
    destroy,
  };
}
