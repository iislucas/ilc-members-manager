import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { initializeApp, FirebaseApp } from 'firebase/app';
import { IncrementalSyncService, CachedCollectionBundle, SyncCollectionConfig, CACHE_SCHEMA_VERSION } from './incremental-sync.service';
import { SearchableSet } from './searchable-set';
import { IdbStorageService } from './idb-storage.service';
import { FIREBASE_APP } from './app.config';
import * as firestore from 'firebase/firestore';

vi.mock('firebase/firestore', () => {
  return {
    getFirestore: vi.fn(),
    collection: vi.fn(),
    query: vi.fn(),
    getDocs: vi.fn(),
    onSnapshot: vi.fn(),
    where: vi.fn(),
    orderBy: vi.fn(),
    Timestamp: {
      fromDate: (d: Date) => ({ toDate: () => d, seconds: Math.floor(d.getTime() / 1000) }),
    },
  };
});

import { GenericFsDoc } from '../../functions/src/data-model/base';

type TestItem = {
  docId: string;
  name: string;
  country: string;
  lastUpdated: string;
};

type TestItemDoc = Omit<TestItem, 'docId'>;

function firestoreDocToTestItem(doc: GenericFsDoc): TestItem {
  const data = doc.data() as TestItemDoc;
  return {
    ...data,
    docId: doc.id,
  };
}

describe('IncrementalSyncService', () => {
  let service: IncrementalSyncService;
  let mockIdb: IdbStorageService;
  let targetSet: SearchableSet<'docId', TestItem>;
  let app: FirebaseApp;

  beforeEach(() => {
    app = initializeApp(
      {
        apiKey: 'fake',
        authDomain: 'fake',
        projectId: 'fake',
        storageBucket: 'fake',
        messagingSenderId: 'fake',
        appId: 'fake',
      },
      `test-app-${Math.random()}`,
    );

    mockIdb = new IdbStorageService();

    TestBed.configureTestingModule({
      providers: [
        IncrementalSyncService,
        { provide: FIREBASE_APP, useValue: app },
        { provide: IdbStorageService, useValue: mockIdb },
      ],
    });

    service = TestBed.inject(IncrementalSyncService);
    targetSet = new SearchableSet<'docId', TestItem>(['name', 'country'], 'docId');
  });

  it('loadCachedData populates SearchableSet immediately when cache exists', async () => {
    const cachedData: CachedCollectionBundle<TestItem> = {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-01T12:00:00.000Z',
      entries: [
        { docId: '1', name: 'Alice', country: 'US', lastUpdated: '2026-08-01T10:00:00.000Z' },
        { docId: '2', name: 'Bob', country: 'FR', lastUpdated: '2026-08-01T11:00:00.000Z' },
      ],
    };

    await mockIdb.set('test_cache_key', cachedData);

    const loaded = await service.loadCachedData('test_cache_key', targetSet);

    expect(loaded).toBe(true);
    expect(targetSet.entries().length).toBe(2);
    expect(targetSet.get('1')?.name).toBe('Alice');
    expect(targetSet.get('2')?.name).toBe('Bob');
  });

  it('loadCachedData returns false and leaves targetSet empty if no cache exists', async () => {
    const loaded = await service.loadCachedData('non_existent_key', targetSet);

    expect(loaded).toBe(false);
    expect(targetSet.entries().length).toBe(0);
  });

  it('clearCache and clearAllCaches delete stored entries while preserving drafts and action queue', async () => {
    await mockIdb.set('k1', { schemaVersion: CACHE_SCHEMA_VERSION, entries: [{ docId: '1' }], lastSyncTimestamp: '2026-01-01' });
    await mockIdb.set('k2', { schemaVersion: CACHE_SCHEMA_VERSION, entries: [{ docId: '2' }], lastSyncTimestamp: '2026-01-01' });
    await mockIdb.set('product_draft:u1:event_ev1', { docId: 'event_ev1' });
    await mockIdb.set('ilc_offline_action_queue', [{ id: 'act1' }]);

    await service.clearCache('k1');
    expect(await mockIdb.get('k1')).toBeUndefined();
    expect(await mockIdb.get('k2')).toBeDefined();

    await service.clearAllCaches();
    expect(await mockIdb.get('k2')).toBeUndefined();
    expect(await mockIdb.get('product_draft:u1:event_ev1')).toEqual({ docId: 'event_ev1' });
    expect(await mockIdb.get('ilc_offline_action_queue')).toEqual([{ id: 'act1' }]);
  });

  it('getAllCachedCollectionSummaries and getCachedBundle return formatted inspection metadata', async () => {
    await mockIdb.set('public_instructors', {
      entries: [{ docId: 'inst1', name: 'Master Sam' }],
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-14T18:00:00.000Z',
    });
    await mockIdb.set('schools', {
      entries: [{ docId: 'sch1', name: 'Paris School' }, { docId: 'sch2', name: 'London School' }],
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-14T19:00:00.000Z',
    });

    const summaries = await service.getAllCachedCollectionSummaries();
    expect(summaries.length).toBe(2);
    expect(summaries[0].cacheKey).toBe('public_instructors');
    expect(summaries[0].count).toBe(1);
    expect(summaries[0].approximateSizeBytes).toBeGreaterThan(0);
    expect(summaries[1].cacheKey).toBe('schools');
    expect(summaries[1].count).toBe(2);

    const bundle = await service.getCachedBundle('public_instructors');
    expect(bundle).toBeDefined();
    expect(bundle?.entries.length).toBe(1);
  });

  it('syncCollection merges delta updates and persists to cache', async () => {
    // Seed initial cache
    await mockIdb.set('test_items', {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-14T10:00:00.000Z',
      entries: [
        { docId: '1', name: 'Alice', country: 'US', lastUpdated: '2026-08-14T09:00:00.000Z' },
        { docId: '2', name: 'Bob', country: 'FR', lastUpdated: '2026-08-14T09:30:00.000Z' },
      ],
    });

    // Mock Firestore returning 1 updated doc and 1 new doc, and 0 tombstones
    const updatedBob = { docId: '2', name: 'Bob Updated', country: 'FR', lastUpdated: '2026-08-14T11:00:00.000Z' };
    const newCharlie = { docId: '3', name: 'Charlie', country: 'DE', lastUpdated: '2026-08-14T11:30:00.000Z' };

    let callCount = 0;
    vi.mocked(firestore.getDocs).mockImplementation(async (q: any) => {
      callCount++;
      // First call is delta query, second call is tombstones query
      if (callCount % 2 === 1) {
        return {
          empty: false,
          docs: [
            { id: '2', data: () => updatedBob },
            { id: '3', data: () => newCharlie },
          ],
        } as any;
      }
      return {
        empty: true,
        docs: [],
      } as any;
    });

    const config: SyncCollectionConfig<'docId', TestItem> = {
      cacheKey: 'test_items',
      collectionPath: 'test_items',
      idField: 'docId',
      targetSet,
      docConverter: firestoreDocToTestItem,
    };

    await service.syncCollection(config);

    // Verify SearchableSet has all 3 items with merged update
    expect(targetSet.entries().length).toBe(3);
    expect(targetSet.get('1')?.name).toBe('Alice');
    expect(targetSet.get('2')?.name).toBe('Bob Updated');
    expect(targetSet.get('3')?.name).toBe('Charlie');

    // Verify cache updated in IndexedDB
    const cached = await mockIdb.get<CachedCollectionBundle<TestItem>>('test_items');
    expect(cached?.entries.length).toBe(3);
    expect(cached?.lastSyncTimestamp).toBe('2026-08-14T11:30:00.000Z');
  });

  it('loadCachedData populates SearchableSet and marks loaded when cache is an empty array', async () => {
    const emptyCache: CachedCollectionBundle<TestItem> = {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-01T12:00:00.000Z',
      entries: [],
    };

    await mockIdb.set('empty_cache_key', emptyCache);

    const loaded = await service.loadCachedData('empty_cache_key', targetSet);

    expect(loaded).toBe(true);
    expect(targetSet.entries().length).toBe(0);
    expect(targetSet.loading()).toBe(false);
    expect(targetSet.loaded()).toBe(true);
  });

  it('syncCollection sets loading to false when cache is empty and delta has no changes', async () => {
    await mockIdb.set('empty_delta_key', {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-14T10:00:00.000Z',
      entries: [],
    });

    vi.mocked(firestore.getDocs).mockResolvedValue({
      empty: true,
      docs: [],
    } as any);

    const config: SyncCollectionConfig<'docId', TestItem> = {
      cacheKey: 'empty_delta_key',
      collectionPath: 'empty_delta_key',
      idField: 'docId',
      targetSet,
      docConverter: firestoreDocToTestItem,
    };

    await service.syncCollection(config);

    expect(targetSet.entries().length).toBe(0);
    expect(targetSet.loading()).toBe(false);
    expect(targetSet.loaded()).toBe(true);
  });

  it('upsertCachedEntry updates existing and appends new cached records', async () => {
    await mockIdb.set('test_upsert', {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-14T10:00:00.000Z',
      entries: [{ docId: '1', name: 'Alice' }],
    });

    // Update existing
    await service.upsertCachedEntry('test_upsert', 'docId', { docId: '1', name: 'Alice Renamed' });
    let bundle = await service.getCachedBundle<{ docId: string; name: string }>('test_upsert');
    expect(bundle?.entries.length).toBe(1);
    expect(bundle?.entries[0].name).toBe('Alice Renamed');

    // Single-document upserts must NEVER advance the collection's lastSyncTimestamp cursor
    // (even with a newer lastUpdated), because they cannot prove no earlier docs changed.
    await service.upsertCachedEntry('test_upsert', 'docId', { docId: '2', name: 'Bob', lastUpdated: '2026-08-14T11:00:00.000Z' });
    bundle = await service.getCachedBundle<{ docId: string; name: string }>('test_upsert');
    expect(bundle?.entries.length).toBe(2);
    expect(bundle?.entries[1].name).toBe('Bob');
    expect(bundle?.lastSyncTimestamp).toBe('2026-08-14T10:00:00.000Z');

    await service.upsertCachedEntry('test_upsert', 'docId', {
      docId: '3',
      name: 'Charlie',
      lastUpdated: '2030-01-01T00:00:00.000Z',
      localUpdatedAt: '2030-01-01T00:00:00.000Z',
    });
    bundle = await service.getCachedBundle<{ docId: string; name: string }>('test_upsert');
    expect(bundle?.entries.length).toBe(3);
    expect(bundle?.lastSyncTimestamp).toBe('2026-08-14T10:00:00.000Z');
  });

  it('deleteCachedEntry removes record from cache bundle', async () => {
    await mockIdb.set('test_delete', {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-14T10:00:00.000Z',
      entries: [{ docId: '1', name: 'Alice' }, { docId: '2', name: 'Bob' }],
    });

    await service.deleteCachedEntry('test_delete', 'docId', '1');
    const bundle = await service.getCachedBundle<{ docId: string; name: string }>('test_delete');
    expect(bundle?.entries.length).toBe(1);
    expect(bundle?.entries[0].docId).toBe('2');
  });

  it('syncCollection passes queryConstraints to delta query', async () => {
    await mockIdb.set('test_constraints', {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-14T10:00:00.000Z',
      entries: [],
    });

    vi.mocked(firestore.getDocs).mockResolvedValue({
      empty: true,
      docs: [],
    } as any);

    const dummyConstraint = { type: 'where' } as any;

    await service.syncCollection({
      cacheKey: 'test_constraints',
      collectionPath: 'videos',
      idField: 'docId',
      targetSet,
      docConverter: firestoreDocToTestItem,
      queryConstraints: [dummyConstraint],
    });

    expect(firestore.query).toHaveBeenCalledWith(
      undefined, // collection mock result
      dummyConstraint,
      undefined, // where('lastUpdated', '>', ...) mock returns undefined
      undefined, // orderBy('lastUpdated', 'asc') mock returns undefined
    );
  });

  it('ignores a cache written under an older schema version', async () => {
    // A cache from before versioning (no schemaVersion): its entries may have
    // been converted differently, so it must not be used.
    await mockIdb.set('outdated_key', {
      lastSyncTimestamp: '2026-08-01T12:00:00.000Z',
      entries: [{ docId: '1', name: 'Alice', country: 'US', lastUpdated: '2026-08-01T10:00:00.000Z' }],
    });
    expect(await service.loadCachedData('outdated_key', targetSet)).toBe(false);
    expect(targetSet.entries().length).toBe(0);
  });

  it('fully re-fetches, and re-stamps, an outdated cache on sync', async () => {
    vi.mocked(firestore.where).mockClear();
    await mockIdb.set('outdated_sync_key', {
      schemaVersion: CACHE_SCHEMA_VERSION - 1,
      lastSyncTimestamp: '2026-08-01T12:00:00.000Z',
      entries: [{ docId: 'stale', name: 'Old', country: 'US', lastUpdated: '2026-08-01T10:00:00.000Z' }],
    });
    vi.mocked(firestore.getDocs).mockResolvedValue({
      empty: false,
      docs: [
        {
          id: 'fresh',
          data: () => ({ name: 'New', country: 'FR', lastUpdated: '2026-08-02T10:00:00.000Z' }),
        },
      ],
    } as any);

    await service.syncCollection({
      cacheKey: 'outdated_sync_key',
      collectionPath: 'members',
      idField: 'docId',
      targetSet,
      docConverter: firestoreDocToTestItem,
    });

    // Full fetch: no delta (`lastUpdated >`) constraint, stale entry gone.
    expect(firestore.where).not.toHaveBeenCalledWith('lastUpdated', '>', expect.anything());
    expect(targetSet.get('stale')).toBeUndefined();
    expect(targetSet.get('fresh')).toBeDefined();
    const saved = await mockIdb.get<CachedCollectionBundle<TestItem>>('outdated_sync_key');
    expect(saved?.schemaVersion).toBe(CACHE_SCHEMA_VERSION);
  });

  it('performFullSync passes queryConstraints to full fetch query', async () => {
    vi.mocked(firestore.getDocs).mockResolvedValue({
      empty: true,
      docs: [],
    } as any);

    const dummyConstraint = { type: 'where' } as any;

    await service.performFullSync({
      cacheKey: 'test_full_constraints',
      collectionPath: 'videos',
      idField: 'docId',
      targetSet,
      docConverter: firestoreDocToTestItem,
      queryConstraints: [dummyConstraint],
    });

    expect(firestore.query).toHaveBeenCalledWith(
      undefined,
      dummyConstraint,
    );
  });

  it('loadCachedData filters entries using filterFn when provided', async () => {
    const cachedData: CachedCollectionBundle<TestItem> = {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-01T12:00:00.000Z',
      entries: [
        { docId: '1', name: 'Alice', country: 'US', lastUpdated: '2026-08-01T10:00:00.000Z' },
        { docId: '2', name: 'Bob', country: 'FR', lastUpdated: '2026-08-01T11:00:00.000Z' },
      ],
    };

    await mockIdb.set('test_filter_cache', cachedData);

    const loaded = await service.loadCachedData(
      'test_filter_cache',
      targetSet,
      undefined,
      (item) => item.country === 'US',
    );

    expect(loaded).toBe(true);
    expect(targetSet.entries().length).toBe(1);
    expect(targetSet.get('1')?.name).toBe('Alice');
    expect(targetSet.get('2')).toBeUndefined();
  });

  it('syncCollection prunes cached entries that violate additionalFilter and updates IndexedDB', async () => {
    await mockIdb.set('test_prune_filter', {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-14T10:00:00.000Z',
      entries: [
        { docId: '1', name: 'Alice', country: 'US', lastUpdated: '2026-08-14T09:00:00.000Z' },
        { docId: '2', name: 'Bob', country: 'FR', lastUpdated: '2026-08-14T09:30:00.000Z' },
      ],
    });

    vi.mocked(firestore.getDocs).mockResolvedValue({
      empty: true,
      docs: [],
    } as any);

    await service.syncCollection({
      cacheKey: 'test_prune_filter',
      collectionPath: 'instructors/inst1/members',
      idField: 'docId',
      targetSet,
      docConverter: firestoreDocToTestItem,
      additionalFilter: (item) => item.country === 'US',
    });

    // Bob should be pruned from targetSet
    expect(targetSet.entries().length).toBe(1);
    expect(targetSet.get('1')?.name).toBe('Alice');
    expect(targetSet.get('2')).toBeUndefined();

    // Bob should also be pruned from persisted IndexedDB bundle
    const bundle = await service.getCachedBundle<TestItem>('test_prune_filter');
    expect(bundle?.entries.length).toBe(1);
    expect(bundle?.entries[0].docId).toBe('1');
  });

  it('does not poison IndexedDB when performFullSync resolves from offline Firestore local cache (fromCache: true)', async () => {
    // 1. Offline initial sync: Firestore persistentLocalCache returns empty snapshot with fromCache: true
    vi.mocked(firestore.getDocs).mockResolvedValueOnce({
      empty: true,
      docs: [],
      metadata: { fromCache: true },
    } as any);

    const config: SyncCollectionConfig<'docId', TestItem> = {
      cacheKey: 'public_instructors',
      collectionPath: 'instructors',
      idField: 'docId',
      targetSet,
      docConverter: firestoreDocToTestItem,
    };

    await service.syncCollection(config);

    // UI finishes loading with [] while offline, but IndexedDB is NOT poisoned
    expect(targetSet.loading()).toBe(false);
    expect(targetSet.entries()).toEqual([]);
    expect(await mockIdb.get('public_instructors')).toBeUndefined();

    // 2. Subsequent sync back online performs a full server fetch and populates all instructors
    vi.mocked(firestore.getDocs).mockResolvedValueOnce({
      empty: false,
      docs: [
        {
          id: '1',
          data: () => ({ name: 'Sam Chin', country: 'US', lastUpdated: '2026-11-01T10:00:00.000Z' }),
        },
      ],
      metadata: { fromCache: false },
    } as any);

    await service.syncCollection(config);
    expect(targetSet.entries().length).toBe(1);
    expect(targetSet.get('1')?.name).toBe('Sam Chin');
    const saved = await mockIdb.get<CachedCollectionBundle<TestItem>>('public_instructors');
    expect(saved?.entries.length).toBe(1);
    expect(saved?.lastSyncTimestamp).toBe('2026-11-01T10:00:00.000Z');
  });

  it('stores empty lastSyncTimestamp when confirmed server full sync is empty so future syncs do not skip records', async () => {
    vi.mocked(firestore.getDocs).mockResolvedValueOnce({
      empty: true,
      docs: [],
      metadata: { fromCache: false },
    } as any);

    await service.performFullSync({
      cacheKey: 'empty_server_col',
      collectionPath: 'orders',
      idField: 'docId',
      targetSet,
      docConverter: firestoreDocToTestItem,
    });

    const saved = await mockIdb.get<CachedCollectionBundle<TestItem>>('empty_server_col');
    expect(saved?.entries).toEqual([]);
    expect(saved?.lastSyncTimestamp).toBe('');
  });

  it('aborts a stale in-flight syncCollection commit when a local upsert runs concurrently, and reconciles cleanly on the next sync', async () => {
    const startCursor = '2026-08-14T10:00:00.000Z';
    await mockIdb.set('race_key', {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: startCursor,
      entries: [
        { docId: '1', name: 'Richard (None)', country: 'US', lastUpdated: '2026-08-14T09:59:55.000Z' },
      ],
    });
    await service.loadCachedData('race_key', targetSet);

    // Defer Firestore delta response so we can mutate locally while the network call is in flight
    let resolveDelta!: (v: any) => void;
    let callNum = 0;
    vi.mocked(firestore.getDocs).mockImplementation(() => {
      callNum++;
      if (callNum === 1) {
        return new Promise((resolve) => {
          resolveDelta = resolve;
        });
      }
      return Promise.resolve({ empty: true, docs: [] } as any);
    });

    const syncPromise = service.syncCollection({
      cacheKey: 'race_key',
      collectionPath: 'instructors',
      idField: 'docId',
      targetSet,
      docConverter: firestoreDocToTestItem,
    });

    // Wait a tick for syncCollection to enter network phase
    await new Promise((r) => setTimeout(r, 10));

    // User saves an edit while sync is in flight
    const optimisticEdit = {
      docId: '1',
      name: 'Richard (Life)',
      country: 'US',
      lastUpdated: '2026-08-14T10:01:00.000Z',
    };
    targetSet.upsert(optimisticEdit);
    await service.upsertCachedEntry('race_key', 'docId', optimisticEdit);

    // In-flight delta returns the OLD pre-edit snapshot — OCC must abort commit
    resolveDelta({
      empty: false,
      docs: [
        { id: '1', data: () => ({ name: 'Richard (None)', country: 'US', lastUpdated: '2026-08-14T09:59:55.000Z' }) },
        { id: '2', data: () => ({ name: 'Other Instructor', country: 'FR', lastUpdated: '2026-08-14T10:00:30.000Z' }) },
      ],
    });

    await syncPromise;

    // Optimistic edit is preserved and cursor remains at startCursor
    expect(targetSet.get('1')?.name).toBe('Richard (Life)');
    let saved = await mockIdb.get<CachedCollectionBundle<TestItem>>('race_key');
    expect(saved?.entries.find((e) => e.docId === '1')?.name).toBe('Richard (Life)');
    expect(saved?.lastSyncTimestamp).toBe(startCursor);

    // Next sync starts from startCursor and picks up both server-confirmed docs cleanly
    let nextCall = 0;
    vi.mocked(firestore.getDocs).mockImplementation(async () => {
      nextCall++;
      if (nextCall === 1) {
        return {
          empty: false,
          docs: [
            { id: '1', data: () => ({ name: 'Richard (Life)', country: 'US', lastUpdated: '2026-08-14T10:01:01.000Z' }) },
            { id: '2', data: () => ({ name: 'Other Instructor', country: 'FR', lastUpdated: '2026-08-14T10:00:30.000Z' }) },
          ],
        } as any;
      }
      return { empty: true, docs: [] } as any;
    });

    await service.syncCollection({
      cacheKey: 'race_key',
      collectionPath: 'instructors',
      idField: 'docId',
      targetSet,
      docConverter: firestoreDocToTestItem,
    });

    expect(targetSet.get('1')?.name).toBe('Richard (Life)');
    expect(targetSet.get('2')?.name).toBe('Other Instructor');
    saved = await mockIdb.get<CachedCollectionBundle<TestItem>>('race_key');
    expect(saved?.lastSyncTimestamp).toBe('2026-08-14T10:01:01.000Z');
  });

  it('serializes concurrent upsertCachedEntry calls on the same cacheKey without losing updates', async () => {
    await mockIdb.set('parallel_upserts', {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-14T10:00:00.000Z',
      entries: [],
    });

    await Promise.all([
      service.upsertCachedEntry('parallel_upserts', 'docId', {
        docId: 'a', name: 'A', country: 'US', lastUpdated: '2026-08-14T10:01:00.000Z',
      }),
      service.upsertCachedEntry('parallel_upserts', 'docId', {
        docId: 'b', name: 'B', country: 'FR', lastUpdated: '2026-08-14T10:02:00.000Z',
      }),
      service.upsertCachedEntry('parallel_upserts', 'docId', {
        docId: 'c', name: 'C', country: 'DE', lastUpdated: '2026-08-14T10:03:00.000Z',
      }),
    ]);

    const saved = await mockIdb.get<CachedCollectionBundle<TestItem>>('parallel_upserts');
    expect(saved?.entries.map((e) => e.docId).sort()).toEqual(['a', 'b', 'c']);
  });

  it('coalesces concurrent syncCollection calls for the same cacheKey into a single Firestore query', async () => {
    await mockIdb.set('coalesce_key', {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-14T10:00:00.000Z',
      entries: [{ docId: '1', name: 'Alice', country: 'US', lastUpdated: '2026-08-14T09:00:00.000Z' }],
    });

    vi.mocked(firestore.getDocs).mockClear();
    vi.mocked(firestore.getDocs).mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ empty: true, docs: [] } as any), 20)),
    );

    const cfg: SyncCollectionConfig<'docId', TestItem> = {
      cacheKey: 'coalesce_key',
      collectionPath: 'instructors',
      idField: 'docId',
      targetSet,
      docConverter: firestoreDocToTestItem,
    };

    await Promise.all([service.syncCollection(cfg), service.syncCollection(cfg)]);

    // Only 2 getDocs calls total (1 delta + 1 tombstones), NOT 4
    expect(vi.mocked(firestore.getDocs).mock.calls.length).toBe(2);
  });

  it('applies a safety lookback window (>= cursor - 10s) on delta queries', async () => {
    const cursorIso = '2026-08-14T10:00:30.000Z';
    await mockIdb.set('lookback_key', {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: cursorIso,
      entries: [],
    });

    vi.mocked(firestore.where).mockClear();
    vi.mocked(firestore.getDocs).mockResolvedValue({ empty: true, docs: [] } as any);

    await service.syncCollection({
      cacheKey: 'lookback_key',
      collectionPath: 'instructors',
      idField: 'docId',
      targetSet,
      docConverter: firestoreDocToTestItem,
    });

    const whereCall = vi.mocked(firestore.where).mock.calls.find(
      (call) => call[0] === 'lastUpdated' && call[1] === '>=',
    );
    expect(whereCall).toBeDefined();
    const queriedDate = (whereCall![2] as { toDate: () => Date }).toDate();
    expect(queriedDate.toISOString()).toBe('2026-08-14T10:00:20.000Z');
  });

  it('evicts stale secondary keys when a document changes its idField (e.g. instructorId renamed)', async () => {
    type SecondaryItem = { docId: string; instructorId: string; name: string; lastUpdated: string };
    const instSet = new SearchableSet<'instructorId', SecondaryItem>(['name'], 'instructorId');

    await mockIdb.set('secondary_rename', {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-14T10:00:00.000Z',
      entries: [
        { docId: 'member-1', instructorId: '20', name: 'Richard Kelly', lastUpdated: '2026-08-14T09:00:00.000Z' },
      ],
    });

    let call = 0;
    vi.mocked(firestore.getDocs).mockImplementation(async () => {
      call++;
      if (call === 1) {
        return {
          empty: false,
          docs: [
            {
              id: 'member-1',
              data: () => ({ instructorId: '200', name: 'Richard Kelly', lastUpdated: '2026-08-14T11:00:00.000Z' }),
            },
          ],
        } as any;
      }
      return { empty: true, docs: [] } as any;
    });

    await service.syncCollection<'instructorId', SecondaryItem>({
      cacheKey: 'secondary_rename',
      collectionPath: 'instructors',
      idField: 'instructorId',
      targetSet: instSet,
      docConverter: (d) => ({ ...(d.data() as Omit<SecondaryItem, 'docId'>), docId: d.id }),
    });

    expect(instSet.get('20')).toBeUndefined();
    expect(instSet.get('200')?.name).toBe('Richard Kelly');
    expect(instSet.entries().length).toBe(1);
  });

  it('does not resurrect data if clearCache is called while syncCollection is in flight', async () => {
    await mockIdb.set('clear_race', {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-14T10:00:00.000Z',
      entries: [{ docId: '1', name: 'Old', country: 'US', lastUpdated: '2026-08-14T09:00:00.000Z' }],
    });

    let resolveDelta!: (v: any) => void;
    let call = 0;
    vi.mocked(firestore.getDocs).mockImplementation(() => {
      call++;
      if (call === 1) {
        return new Promise((r) => {
          resolveDelta = r;
        });
      }
      return Promise.resolve({ empty: true, docs: [] } as any);
    });

    const syncPromise = service.syncCollection({
      cacheKey: 'clear_race',
      collectionPath: 'instructors',
      idField: 'docId',
      targetSet,
      docConverter: firestoreDocToTestItem,
    });

    await new Promise((r) => setTimeout(r, 10));
    await service.clearCache('clear_race');

    resolveDelta({
      empty: false,
      docs: [{ id: '2', data: () => ({ name: 'Ghost', country: 'US', lastUpdated: '2026-08-14T11:00:00.000Z' }) }],
    });
    await syncPromise;

    expect(await mockIdb.get('clear_race')).toBeUndefined();
  });

  it('loadCachedData does not overwrite live in-memory optimistic edits for an already-loaded cacheKey', async () => {
    await mockIdb.set('no_clobber_key', {
      schemaVersion: CACHE_SCHEMA_VERSION,
      lastSyncTimestamp: '2026-08-14T10:00:00.000Z',
      entries: [{ docId: '1', name: 'Before', country: 'US', lastUpdated: '2026-08-14T09:00:00.000Z' }],
    });

    expect(await service.loadCachedData('no_clobber_key', targetSet)).toBe(true);
    targetSet.upsert({ docId: '1', name: 'After Optimistic Edit', country: 'US', lastUpdated: '2026-08-14T10:05:00.000Z' });

    // Second loadCachedData for same cacheKey must NOT revert in-memory targetSet to 'Before'
    expect(await service.loadCachedData('no_clobber_key', targetSet)).toBe(true);
    expect(targetSet.get('1')?.name).toBe('After Optimistic Edit');
  });

  describe('watchCachedRealtime (race-free IndexedDB + onSnapshot bridge)', () => {
    it('hydrates immediately from IndexedDB, updates on server snapshot, and persists up to maxCachedEntries', async () => {
      await mockIdb.set('chat_messages_test_1', {
        schemaVersion: CACHE_SCHEMA_VERSION,
        lastSyncTimestamp: '2026-12-06T10:00:00.000Z',
        entries: [
          { docId: 'm1', name: 'Cached 1', country: 'FR', lastUpdated: '2026-12-06T09:00:00.000Z' },
        ],
      });

      let snapHandler: ((snap: any) => void) | null = null;
      const unsubSpy = vi.fn();
      vi.mocked(firestore.onSnapshot).mockImplementation((_q: any, cb: any) => {
        snapHandler = cb;
        return unsubSpy;
      });

      const emissions: Array<{ items: TestItem[]; fromCache: boolean }> = [];
      const unsub = service.watchCachedRealtime<TestItem>({
        cacheKey: 'chat_messages_test_1',
        firestoreQuery: {} as any,
        docConverter: firestoreDocToTestItem,
        maxCachedEntries: 2,
        onData: (items, meta) => emissions.push({ items, fromCache: meta.fromCache }),
      });

      await new Promise((r) => setTimeout(r, 10));
      expect(emissions.length).toBe(1);
      expect(emissions[0].fromCache).toBe(true);
      expect(emissions[0].items.map((x) => x.docId)).toEqual(['m1']);

      // Server emits 3 items -> UI gets all 3, IndexedDB persists trailing 2
      snapHandler!({
        empty: false,
        metadata: { fromCache: false, hasPendingWrites: false },
        docs: [
          { id: 'm1', data: () => ({ name: 'One', country: 'FR', lastUpdated: '2026-12-06T09:00:00.000Z' }) },
          { id: 'm2', data: () => ({ name: 'Two', country: 'FR', lastUpdated: '2026-12-06T10:00:00.000Z' }) },
          { id: 'm3', data: () => ({ name: 'Three', country: 'FR', lastUpdated: '2026-12-06T11:00:00.000Z' }) },
        ],
      });

      await new Promise((r) => setTimeout(r, 15));
      expect(emissions.length).toBe(2);
      expect(emissions[1].fromCache).toBe(false);
      expect(emissions[1].items.map((x) => x.docId)).toEqual(['m1', 'm2', 'm3']);

      const saved = await service.readValidCachedEntries<TestItem>('chat_messages_test_1');
      expect(saved?.map((x) => x.docId)).toEqual(['m2', 'm3']);

      unsub();
      expect(unsubSpy).toHaveBeenCalledTimes(1);
    });

    it('prevents slow IndexedDB hydration from overwriting fresher live server snapshot', async () => {
      let resolveIdbGet!: (val: any) => void;
      vi.spyOn(mockIdb, 'get').mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveIdbGet = resolve;
          }),
      );

      let snapHandler: ((snap: any) => void) | null = null;
      vi.mocked(firestore.onSnapshot).mockImplementation((_q: any, cb: any) => {
        snapHandler = cb;
        return () => {};
      });

      const emissions: TestItem[][] = [];
      const unsub = service.watchCachedRealtime<TestItem>({
        cacheKey: 'chat_race_live_wins',
        firestoreQuery: {} as any,
        docConverter: firestoreDocToTestItem,
        onData: (items) => emissions.push(items),
      });

      // Live server snapshot arrives BEFORE slow IDB get resolves
      snapHandler!({
        empty: false,
        metadata: { fromCache: false, hasPendingWrites: false },
        docs: [
          { id: 'live_1', data: () => ({ name: 'Fresh', country: 'FR', lastUpdated: '2026-12-06T12:00:00.000Z' }) },
        ],
      });

      // Let withKeyLock enter mockIdb.get before resolving it
      await new Promise((r) => setTimeout(r, 5));

      // Now slow IDB resolves with stale data -> MUST NOT overwrite live emission
      resolveIdbGet({
        schemaVersion: CACHE_SCHEMA_VERSION,
        lastSyncTimestamp: '2026-12-06T08:00:00.000Z',
        entries: [
          { docId: 'stale_1', name: 'Stale', country: 'FR', lastUpdated: '2026-12-06T08:00:00.000Z' },
        ],
      });

      await new Promise((r) => setTimeout(r, 15));
      expect(emissions.length).toBe(1);
      expect(emissions[0].map((x) => x.docId)).toEqual(['live_1']);
      unsub();
    });

    it('protects hydrated IndexedDB messages from empty offline fromCache Firestore snapshots', async () => {
      await mockIdb.set('chat_offline_guard', {
        schemaVersion: CACHE_SCHEMA_VERSION,
        lastSyncTimestamp: '2026-12-06T10:00:00.000Z',
        entries: [
          { docId: 'cached_1', name: 'Saved', country: 'FR', lastUpdated: '2026-12-06T10:00:00.000Z' },
        ],
      });

      let snapHandler: ((snap: any) => void) | null = null;
      vi.mocked(firestore.onSnapshot).mockImplementation((_q: any, cb: any) => {
        snapHandler = cb;
        return () => {};
      });

      const emissions: TestItem[][] = [];
      const unsub = service.watchCachedRealtime<TestItem>({
        cacheKey: 'chat_offline_guard',
        firestoreQuery: {} as any,
        docConverter: firestoreDocToTestItem,
        onData: (items) => emissions.push(items),
      });

      // Empty offline SDK cache fires BEFORE IDB finishes -> IDB still hydrates cleanly
      snapHandler!({
        empty: true,
        metadata: { fromCache: true, hasPendingWrites: false },
        docs: [],
      });

      await new Promise((r) => setTimeout(r, 15));
      expect(emissions[emissions.length - 1].map((x) => x.docId)).toEqual(['cached_1']);

      // Another empty offline snapshot AFTER IDB hydrated is ignored and does not wipe IDB
      snapHandler!({
        empty: true,
        metadata: { fromCache: true, hasPendingWrites: false },
        docs: [],
      });

      await new Promise((r) => setTimeout(r, 15));
      expect(emissions[emissions.length - 1].map((x) => x.docId)).toEqual(['cached_1']);
      const stillCached = await service.readValidCachedEntries<TestItem>('chat_offline_guard');
      expect(stillCached?.map((x) => x.docId)).toEqual(['cached_1']);
      unsub();
    });
  });

  describe('watchCachedDocRealtime (race-free single-doc IndexedDB + onSnapshot bridge)', () => {
    it('hydrates cached doc from IndexedDB, updates on server snapshot, and protects against empty offline snapshots', async () => {
      await mockIdb.set('single_doc_test', {
        schemaVersion: CACHE_SCHEMA_VERSION,
        lastSyncTimestamp: '2026-12-08T10:00:00.000Z',
        entries: [
          { docId: 'doc_1', name: 'Cached Doc', country: 'FR', lastUpdated: '2026-12-08T10:00:00.000Z' },
        ],
      });

      let snapHandler: ((snap: any) => void) | null = null;
      const unsubSpy = vi.fn();
      vi.mocked(firestore.onSnapshot).mockImplementation((_ref: any, cb: any) => {
        snapHandler = cb;
        return unsubSpy;
      });

      const emissions: Array<{ name: string | null; fromCache: boolean }> = [];
      const unsub = service.watchCachedDocRealtime<TestItem>({
        cacheKey: 'single_doc_test',
        docRef: {} as any,
        docConverter: firestoreDocToTestItem,
        onData: (item, meta) => emissions.push({ name: item?.name ?? null, fromCache: meta.fromCache }),
      });

      // Wait for IDB hydration
      await new Promise((r) => setTimeout(r, 15));
      expect(emissions).toEqual([{ name: 'Cached Doc', fromCache: true }]);

      // Empty offline fromCache snapshot must NOT wipe the hydrated doc
      snapHandler!({
        id: 'doc_1',
        exists: () => false,
        data: () => undefined,
        metadata: { fromCache: true, hasPendingWrites: false },
      });
      expect(emissions).toEqual([{ name: 'Cached Doc', fromCache: true }]);

      // Server-confirmed updated doc emits and persists to IndexedDB
      snapHandler!({
        id: 'doc_1',
        exists: () => true,
        data: () => ({ name: 'Live Doc', country: 'FR', lastUpdated: '2026-12-08T11:00:00.000Z' }),
        metadata: { fromCache: false, hasPendingWrites: false },
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(emissions[emissions.length - 1]).toEqual({ name: 'Live Doc', fromCache: false });

      const persisted = await service.readValidCachedEntries<TestItem>('single_doc_test');
      expect(persisted?.map((x) => x.name)).toEqual(['Live Doc']);

      unsub();
      expect(unsubSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('server-authoritative sync health and live delta tail watcher', () => {
    it('flags hasPendingServerSync when delta sync fails offline without running a full collection scan', async () => {
      await mockIdb.set('offline_retry_col', {
        schemaVersion: CACHE_SCHEMA_VERSION,
        lastSyncTimestamp: '2026-12-14T10:00:00.000Z',
        entries: [
          { docId: '1', name: 'Tom-Tom Steiner', country: 'DE', lastUpdated: '2026-12-14T09:00:00.000Z' },
        ],
      });

      const offlineErr = Object.assign(new Error('Failed to get document because the client is offline.'), {
        code: 'unavailable',
      });
      vi.mocked(firestore.getDocs).mockReset();
      vi.mocked(firestore.getDocs).mockRejectedValue(offlineErr);

      const config: SyncCollectionConfig<'docId', TestItem> = {
        cacheKey: 'offline_retry_col',
        collectionPath: 'members',
        idField: 'docId',
        targetSet,
        docConverter: firestoreDocToTestItem,
      };

      await service.syncCollection(config);

      // Cached entry retained; only delta + tombstones were attempted (no full-collection fallback)
      expect(targetSet.get('1')?.name).toBe('Tom-Tom Steiner');
      expect(service.hasPendingServerSync('offline_retry_col')).toBe(true);
      expect(vi.mocked(firestore.getDocs).mock.calls.length).toBe(2);

      // Next sync succeeds from server -> clears pending retry flag and merges update
      let call = 0;
      vi.mocked(firestore.getDocs).mockImplementation(async () => {
        call++;
        if (call === 1) {
          return {
            empty: false,
            metadata: { fromCache: false },
            docs: [
              {
                id: '1',
                data: () => ({
                  name: 'Tom-Tom Steiner (L4/A1)',
                  country: 'DE',
                  lastUpdated: '2026-12-14T12:12:02.566Z',
                }),
              },
            ],
          } as any;
        }
        return { empty: true, metadata: { fromCache: false }, docs: [] } as any;
      });

      await service.syncCollection(config);
      expect(service.hasPendingServerSync('offline_retry_col')).toBe(false);
      expect(service.getLastServerSyncAt('offline_retry_col')).toBeGreaterThan(0);
      expect(targetSet.get('1')?.name).toBe('Tom-Tom Steiner (L4/A1)');
    });

    it('flags hasPendingServerSync when delta query resolves from stale SDK cache (fromCache: true)', async () => {
      await mockIdb.set('stale_cache_col', {
        schemaVersion: CACHE_SCHEMA_VERSION,
        lastSyncTimestamp: '2026-12-14T10:00:00.000Z',
        entries: [
          { docId: '1', name: 'Old Value', country: 'DE', lastUpdated: '2026-12-14T09:00:00.000Z' },
        ],
      });

      vi.mocked(firestore.getDocs).mockReset();
      vi.mocked(firestore.getDocs).mockResolvedValue({
        empty: true,
        metadata: { fromCache: true },
        docs: [],
      } as any);

      await service.syncCollection({
        cacheKey: 'stale_cache_col',
        collectionPath: 'members',
        idField: 'docId',
        targetSet,
        docConverter: firestoreDocToTestItem,
      });

      expect(service.hasPendingServerSync('stale_cache_col')).toBe(true);
      expect(service.getLastServerSyncAt('stale_cache_col')).toBe(0);
    });

    it('attaches live delta and tombstone tail listeners when enableRealtimeTail is true and recovers after error', async () => {
      await mockIdb.set('live_members', {
        schemaVersion: CACHE_SCHEMA_VERSION,
        lastSyncTimestamp: '2026-12-14T10:00:00.000Z',
        entries: [
          { docId: 'm1', name: 'Tom-Tom Old', country: 'DE', lastUpdated: '2026-12-14T09:00:00.000Z' },
          { docId: 'm2', name: 'To Delete', country: 'US', lastUpdated: '2026-12-14T09:30:00.000Z' },
        ],
      });

      vi.mocked(firestore.getDocs).mockReset();
      vi.mocked(firestore.getDocs).mockResolvedValue({
        empty: true,
        metadata: { fromCache: false },
        docs: [],
      } as any);

      const snapshotCallbacks: Array<{ next: (snap: any) => void; err: (e: Error) => void }> = [];
      const unsubSpies: Array<ReturnType<typeof vi.fn>> = [];
      vi.mocked(firestore.onSnapshot).mockReset();
      vi.mocked(firestore.onSnapshot).mockImplementation((_q: any, next: any, err: any) => {
        const unsub = vi.fn();
        snapshotCallbacks.push({ next, err });
        unsubSpies.push(unsub);
        return unsub;
      });

      const config: SyncCollectionConfig<'docId', TestItem> = {
        cacheKey: 'live_members',
        collectionPath: 'members',
        idField: 'docId',
        targetSet,
        docConverter: firestoreDocToTestItem,
        enableRealtimeTail: true,
      };

      await service.syncCollection(config);

      expect(service.isDeltaWatcherHealthy('live_members')).toBe(true);
      // 1st listener = collection delta tail, 2nd listener = tombstones tail
      expect(snapshotCallbacks.length).toBe(2);

      // Push a remote edit from another device via live delta tail
      snapshotCallbacks[0].next({
        empty: false,
        metadata: { fromCache: false },
        docs: [
          {
            id: 'm1',
            data: () => ({
              name: 'Tom-Tom Updated Live',
              country: 'DE',
              lastUpdated: '2026-12-14T12:12:02.566Z',
            }),
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 15));

      expect(targetSet.get('m1')?.name).toBe('Tom-Tom Updated Live');
      const updatedBundle = await mockIdb.get<CachedCollectionBundle<TestItem>>('live_members');
      expect(updatedBundle?.entries.find((e) => e.docId === 'm1')?.name).toBe('Tom-Tom Updated Live');
      expect(updatedBundle?.lastSyncTimestamp).toBe('2026-12-14T12:12:02.566Z');

      // Push a remote deletion via live tombstone tail
      snapshotCallbacks[1].next({
        empty: false,
        metadata: { fromCache: false },
        docs: [{ id: 'm2', data: () => ({ deletedAt: '2026-12-14T12:15:00.000Z' }) }],
      });
      await new Promise((r) => setTimeout(r, 15));

      expect(targetSet.get('m2')).toBeUndefined();

      // Simulate listener error (e.g. phone sleep/network drop)
      snapshotCallbacks[0].err(new Error('transport closed'));
      expect(service.isDeltaWatcherHealthy('live_members')).toBe(false);
      expect(service.hasPendingServerSync('live_members')).toBe(true);

      // Subsequent sync re-attaches fresh healthy listeners and cleans up old ones
      await service.syncCollection(config);
      expect(unsubSpies[0]).toHaveBeenCalledTimes(1);
      expect(service.isDeltaWatcherHealthy('live_members')).toBe(true);
      expect(snapshotCallbacks.length).toBe(4);

      service.stopDeltaWatcher('live_members');
      expect(service.isDeltaWatcherHealthy('live_members')).toBe(false);
    });
  });
});



