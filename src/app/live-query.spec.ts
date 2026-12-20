import { Injector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Query } from 'firebase/firestore';
import { vi } from 'vitest';
import { createLiveQuery, LiveQuerySpec } from './live-query';
import {
  IncrementalSyncService,
  RealtimeSnapshotMeta,
  WatchCachedRealtimeConfig,
} from './incremental-sync.service';
import { SearchableSet } from './searchable-set';

interface TestDoc {
  docId: string;
  label: string;
}

describe('createLiveQuery', () => {
  interface CapturedWatch {
    config: WatchCachedRealtimeConfig<TestDoc>;
    unsubscribe: ReturnType<typeof vi.fn>;
  }

  let watches: CapturedWatch[];
  let mockSyncService: Pick<IncrementalSyncService, 'watchCachedRealtime'>;

  const makeSpec = (key: string): LiveQuerySpec<TestDoc> => ({
    cacheKey: key,
    firestoreQuery: { path: key } as unknown as Query,
    docConverter: (doc) => ({
      docId: doc.id,
      label: String((doc.data() as Record<string, unknown> | undefined)?.['label'] ?? ''),
    }),
  });

  const liveMeta: RealtimeSnapshotMeta = {
    fromCache: false,
    hasPendingWrites: false,
    docMeta: {},
  };

  const cacheMeta: RealtimeSnapshotMeta = {
    fromCache: true,
    hasPendingWrites: false,
    docMeta: {},
  };

  beforeEach(() => {
    watches = [];
    mockSyncService = {
      watchCachedRealtime: vi.fn((config: WatchCachedRealtimeConfig<TestDoc>) => {
        const unsubscribe = vi.fn();
        watches.push({ config, unsubscribe });
        return unsubscribe;
      }) as unknown as IncrementalSyncService['watchCachedRealtime'],
    };

    TestBed.configureTestingModule({
      providers: [
        { provide: IncrementalSyncService, useValue: mockSyncService },
      ],
    });
  });

  it('hydrates from cache, updates live, deduplicates identical cacheKey emissions, and switches cleanly', () => {
    const scopeId = signal<string | null>('event-1');
    const unrelatedTick = signal(0);
    const targetSet = new SearchableSet<'docId', TestDoc>(['label'], 'docId');

    const handle = createLiveQuery<TestDoc>(
      () => {
        unrelatedTick();
        const id = scopeId();
        return id ? makeSpec(`regs_${id}`) : null;
      },
      { injector: TestBed.inject(Injector), targetSet },
    );

    TestBed.flushEffects();
    expect(watches).toHaveLength(1);
    expect(watches[0].config.cacheKey).toBe('regs_event-1');
    expect(handle.loading()).toBe(true);
    expect(handle.isHealthy()).toBe(true);

    // Cache hydration emits immediately
    watches[0].config.onData([{ docId: 'r1', label: 'Cached' }], cacheMeta);
    expect(handle.loading()).toBe(false);
    expect(handle.fromCache()).toBe(true);
    expect(handle.entries()).toEqual([{ docId: 'r1', label: 'Cached' }]);
    expect(targetSet.entries()).toEqual([{ docId: 'r1', label: 'Cached' }]);

    // Live server snapshot updates entries
    watches[0].config.onData(
      [
        { docId: 'r1', label: 'Live' },
        { docId: 'r2', label: 'New' },
      ],
      liveMeta,
    );
    expect(handle.fromCache()).toBe(false);
    expect(handle.entries()).toHaveLength(2);
    expect(targetSet.entries()).toHaveLength(2);

    // Unrelated signal tick producing the same cacheKey must NOT re-subscribe
    unrelatedTick.set(1);
    TestBed.flushEffects();
    expect(watches).toHaveLength(1);
    expect(watches[0].unsubscribe).not.toHaveBeenCalled();

    // Switching scope unsubscribes old listener, clears stale entries, and attaches new one
    scopeId.set('event-2');
    TestBed.flushEffects();
    expect(watches[0].unsubscribe).toHaveBeenCalledTimes(1);
    expect(watches).toHaveLength(2);
    expect(watches[1].config.cacheKey).toBe('regs_event-2');
    expect(handle.entries()).toEqual([]);
    expect(targetSet.entries()).toEqual([]);

    // Setting scope to null unsubscribes and clears entries + targetSet
    scopeId.set(null);
    TestBed.flushEffects();
    expect(watches[1].unsubscribe).toHaveBeenCalledTimes(1);
    expect(handle.entries()).toEqual([]);
    expect(targetSet.entries()).toEqual([]);
    expect(handle.loading()).toBe(false);
    expect(handle.isHealthy()).toBe(true);

    handle.destroy();
  });

  it('tracks listener errors as unhealthy and re-attaches on retry() or syncNow()', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const targetSet = new SearchableSet<'docId', TestDoc>(['label'], 'docId');

    const handle = createLiveQuery<TestDoc>(() => makeSpec('my_orders_m1'), {
      injector: TestBed.inject(Injector),
      targetSet,
      label: 'testOrders',
    });

    TestBed.flushEffects();
    expect(watches).toHaveLength(1);
    expect(handle.isHealthy()).toBe(true);

    watches[0].config.onError?.(new Error('permission-denied'));
    expect(handle.isHealthy()).toBe(false);
    expect(handle.error()).toBe('permission-denied');
    expect(targetSet.error()).toBe('permission-denied');
    expect(watches[0].unsubscribe).toHaveBeenCalledTimes(1);

    // retry() attaches a fresh listener and restores healthy state
    handle.retry();
    expect(watches).toHaveLength(2);
    expect(handle.isHealthy()).toBe(true);
    expect(handle.error()).toBeNull();

    watches[1].config.onData([{ docId: 'o1', label: 'Order 1' }], liveMeta);
    expect(handle.entries()).toEqual([{ docId: 'o1', label: 'Order 1' }]);

    handle.destroy();
    errSpy.mockRestore();
  });

  it('supports optimistic mutateLocal() and tears down cleanly on destroy()', () => {
    const targetSet = new SearchableSet<'docId', TestDoc>(['label'], 'docId');
    const handle = createLiveQuery<TestDoc>(() => makeSpec('regs_ev1'), {
      injector: TestBed.inject(Injector),
      targetSet,
    });

    TestBed.flushEffects();
    watches[0].config.onData([{ docId: 'r1', label: 'Unpaid' }], liveMeta);

    handle.mutateLocal((items) =>
      items.map((item) => (item.docId === 'r1' ? { ...item, label: 'Paid' } : item)),
    );
    expect(handle.entries()).toEqual([{ docId: 'r1', label: 'Paid' }]);
    expect(targetSet.entries()).toEqual([{ docId: 'r1', label: 'Paid' }]);

    handle.destroy();
    expect(watches[0].unsubscribe).toHaveBeenCalledTimes(1);

    // Stale callback after destroy is ignored
    watches[0].config.onData([{ docId: 'r1', label: 'Stale' }], liveMeta);
    expect(handle.entries()).toEqual([{ docId: 'r1', label: 'Paid' }]);
  });
});
