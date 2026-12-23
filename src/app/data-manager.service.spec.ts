import { effect, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DataManagerService } from './data-manager.service';
import { IncrementalSyncService } from './incremental-sync.service';
import { IdbStorageService } from './idb-storage.service';
import { FIREBASE_APP } from './app.config';
import { FirebaseStateService, LoginStatus, createFirebaseStateServiceMock } from './firebase-state.service';
import { initializeApp, deleteApp, FirebaseApp } from 'firebase/app';
import { doc, getDocs, getDoc, query, where, orderBy, limit, collection, onSnapshot, writeBatch, deleteDoc, updateDoc, setDoc } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { Member, initMember, initInstructor } from '../../functions/src/data-model/members';
import { InstructorLicenseType } from '../../functions/src/data-model/curriculum';
import { FindInstructorsService } from './find-instructors.service';
import { MergeMembersResponse } from '../../functions/src/data-model/member-merge';
import { School, initSchool } from '../../functions/src/data-model/schools';
import { VideoItem, initVideoItem } from '../../functions/src/data-model/vod';
import { OrderKind, OrderStatus } from '../../functions/src/data-model/orders';
import { UserDetails } from './firebase-state.service';
import { NetworkStateService } from './network-state.service';
import { ActionQueueService, QueuedActionKind, RollbackTarget } from './action-queue.service';
import { FirestoreCollection } from '../../functions/src/data-model/collections';

vi.mock('firebase/firestore', () => {
  const mockBatch = {
    update: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
    commit: vi.fn().mockResolvedValue(undefined),
  };
  return {
    getFirestore: vi.fn(),
    collection: vi.fn(),
    collectionGroup: vi.fn(),
    addDoc: vi.fn().mockResolvedValue({ id: 'test-doc-id' }),
    setDoc: vi.fn().mockResolvedValue(undefined),
    deleteDoc: vi.fn().mockResolvedValue(undefined),
    serverTimestamp: vi.fn().mockReturnValue({ seconds: 0, nanoseconds: 0 }),
    query: vi.fn(),
    onSnapshot: vi.fn().mockReturnValue(() => {}), // return unsubscribe function
    doc: vi.fn().mockReturnValue({ id: 'mock-doc-ref' }),
    deleteField: vi.fn().mockReturnValue({ _methodName: 'deleteField' }),
    updateDoc: vi.fn().mockResolvedValue(undefined),
    writeBatch: vi.fn().mockReturnValue(mockBatch),
    getDocs: vi.fn(),
    getDoc: vi.fn(),
    where: vi.fn(),
    orderBy: vi.fn(),
    limit: vi.fn(),
    Timestamp: {
      now: () => ({ seconds: 0, nanoseconds: 0 }),
    },
  };
});

vi.mock('firebase/functions', () => ({
  getFunctions: vi.fn().mockReturnValue({}),
  httpsCallable: vi.fn(),
}));

describe('DataManagerService', () => {
  let service: DataManagerService;
  let app: FirebaseApp;

  beforeEach(() => {
    app = initializeApp({
      apiKey: 'fake',
      authDomain: 'fake',
      projectId: 'fake',
      storageBucket: 'fake',
      messagingSenderId: 'fake',
      appId: 'fake',
    }, `test-app-${Math.random()}`);

    const mockFirebaseState = {
      ...createFirebaseStateServiceMock(),
      app,
      user: vi.fn().mockReturnValue(null),
      updateCachedMemberProfile: vi.fn().mockResolvedValue(undefined),
    };

    const mockSyncService = {
      loadCachedData: vi.fn().mockResolvedValue(true),
      syncCollection: vi.fn().mockResolvedValue(undefined),
      saveCachedBundle: vi.fn().mockResolvedValue(undefined),
      upsertCachedEntry: vi.fn().mockResolvedValue(undefined),
      deleteCachedEntry: vi.fn().mockResolvedValue(undefined),
      clearCache: vi.fn().mockResolvedValue(undefined),
      clearAllCaches: vi.fn().mockResolvedValue(undefined),
    };

    TestBed.configureTestingModule({
      providers: [
        { provide: FirebaseStateService, useValue: mockFirebaseState },
        { provide: FIREBASE_APP, useValue: app },
        { provide: IncrementalSyncService, useValue: mockSyncService },
        DataManagerService,
        IdbStorageService,
      ],
    });

    service = TestBed.inject(DataManagerService);
    vi.mocked(getDocs).mockClear();
    vi.mocked(deleteDoc).mockClear();
  });

  afterEach(async () => {
    if (app) {
      await deleteApp(app);
    }
  });

  it('getEvents returns entries from synced events collection without one-shot search queries', async () => {
    service.events.setEntries([
      { docId: 'ev1', title: 'Event 1', start: '2026-05-01', status: 'listed' } as never,
      { docId: 'ev2', title: 'Event 2', start: '2026-04-01', status: 'listed' } as never,
    ]);

    const results = await service.getEvents(1);
    expect(results).toHaveLength(1);
    expect(results[0].docId).toBe('ev1');
  });

  it('getMemberUploads should query member uploads and return sorted items', async () => {
    const mockDocs = [
      { id: 'up1', data: () => ({ name: 'Video 1', date: '2026-01-01', createdAt: '2026-01-01T00:00:00Z' }) },
      { id: 'up2', data: () => ({ name: 'Video 2', date: '2026-05-01', createdAt: '2026-05-01T00:00:00Z' }) },
    ];
    const getDocsMock = vi.mocked(getDocs);
    getDocsMock.mockResolvedValueOnce({ docs: mockDocs } as any);

    const uploads = await service.getMemberUploads('mem1');
    expect(uploads).toHaveLength(2);
    // Should be sorted newest first (up2 first)
    expect(uploads[0].docId).toBe('up2');
    expect(uploads[1].docId).toBe('up1');
  });

  describe('getAllUploads', () => {
    it('should query all uploads with orderBy createdAt desc when no options are provided', async () => {
      const mockDocs = [
        { id: 'up1', data: () => ({ name: 'V1', createdAt: '2026-08-01T00:00:00Z' }) },
        { id: 'up2', data: () => ({ name: 'V2', createdAt: '2026-08-05T00:00:00Z' }) },
      ];
      const getDocsMock = vi.mocked(getDocs);
      getDocsMock.mockResolvedValueOnce({ docs: mockDocs } as any);

      const items = await service.getAllUploads();
      expect(items).toHaveLength(2);
      expect(items[0].docId).toBe('up2');
      expect(items[1].docId).toBe('up1');
    });

    it('should build date range query when startDate and endDate are provided', async () => {
      const mockDocs = [
        { id: 'up1', data: () => ({ name: 'V1', createdAt: '2026-08-02T00:00:00Z' }) },
      ];
      const getDocsMock = vi.mocked(getDocs);
      getDocsMock.mockResolvedValueOnce({ docs: mockDocs } as any);

      const items = await service.getAllUploads({ startDate: '2026-08-01', endDate: '2026-08-05' });
      expect(items).toHaveLength(1);
      expect(items[0].docId).toBe('up1');
    });

    it('should build single date query when date is provided', async () => {
      const mockDocs = [
        { id: 'up1', data: () => ({ name: 'V1', createdAt: '2026-08-03T12:00:00Z' }) },
      ];
      const getDocsMock = vi.mocked(getDocs);
      getDocsMock.mockResolvedValueOnce({ docs: mockDocs } as any);

      const items = await service.getAllUploads({ date: '2026-08-03' });
      expect(items).toHaveLength(1);
    });

    it('should query by eventDocId when eventDocId is provided', async () => {
      const mockDocs = [
        { id: 'up1', data: () => ({ name: 'V1', eventDocId: 'ev1', createdAt: '2026-08-01T00:00:00Z' }) },
      ];
      const getDocsMock = vi.mocked(getDocs);
      getDocsMock.mockResolvedValueOnce({ docs: mockDocs } as any);

      const items = await service.getAllUploads({ eventDocId: 'ev1' });
      expect(items).toHaveLength(1);
    });
  });

  describe('loadingState and caching', () => {
    it('loadingState should become Loaded when all sets are not loading', () => {
      service.members.setEntries([]);
      service.schools.setEntries([]);
      service.instructors.setEntries([]);
      service.myStudents.setEntries([]);

      expect(service.loadingState()).toBe('Loaded');
    });

    it('loadingState should be Loading when any set is still loading', () => {
      // Create a fresh unpopulated searchable set
      service.members.setEntries([]);
      service.schools.setEntries([]);
      service.instructors.setEntries([]);
      // Simulate myStudents in loading state
      (service.myStudents as any).state.set({ entries: [], loading: true, error: null });

      expect(service.loadingState()).toBe('Loading');
    });
  });

  describe('optimistic in-memory and local cache updates on mutations', () => {
    it('updateMember updates the in-memory SearchableSet and calls upsertCachedEntry', async () => {
      const initialMember: Member = {
        ...initMember(),
        docId: 'mem1',
        memberId: 'DE195',
        name: 'Hans Student',
        emails: ['hans@example.com'],
        lastRenewalDate: '',
        currentMembershipExpires: '',
      };
      service.members.setEntries([initialMember]);
      expect(service.members.get('mem1')?.lastRenewalDate).toBe('');

      const updatedMember: Member = {
        ...initialMember,
        lastRenewalDate: '2026-08-15',
        currentMembershipExpires: '2027-08-15',
      };

      await service.updateMember('mem1', updatedMember, initialMember);

      // Verify in-memory SearchableSet is updated immediately
      const inMemory = service.members.get('mem1');
      expect(inMemory).toBeDefined();
      expect(inMemory?.lastRenewalDate).toBe('2026-08-15');
      expect(inMemory?.currentMembershipExpires).toBe('2027-08-15');
    });

    it('computes diffs cleanly and records localUpdatedAt on updateMember', async () => {
      const initialMember: Member = {
        ...initMember(),
        docId: 'mem_diff_test',
        name: 'Existing Member',
        studentLevel: 'Level 1',
      };
      service.members.setEntries([initialMember]);

      const updatedMember: Member = {
        ...initialMember,
        studentLevel: 'Level 2',
      };

      await service.updateMember('mem_diff_test', updatedMember, initialMember);

      const inMemory = service.members.get('mem_diff_test');
      expect(inMemory).toBeDefined();
      expect(inMemory?.studentLevel).toBe('Level 2');
      expect((inMemory as Record<string, unknown>)['localUpdatedAt']).toBeDefined();
    });

    it('clearLocalCacheForCollection resets the corresponding in-memory collection', async () => {
      const syncService = TestBed.inject(IncrementalSyncService);
      const clearCacheSpy = vi.spyOn(syncService, 'clearCache').mockResolvedValue(undefined);

      service.members.setEntries([{ ...initMember(), docId: 'm1' }]);
      expect(service.members.entries().length).toBe(1);

      await service.clearLocalCacheForCollection('members_admin_test');
      expect(clearCacheSpy).toHaveBeenCalledWith('members_admin_test');
      expect(service.members.entries().length).toBe(0);
    });

    it('enqueues only changed fields (delta) when updating a member while offline', async () => {
      const netService = TestBed.inject(NetworkStateService);
      vi.spyOn(netService, 'isOffline').mockReturnValue(true);

      const actionQueue = TestBed.inject(ActionQueueService);
      const enqueueSpy = vi.spyOn(actionQueue, 'enqueueAction');

      const initialMember: Member = {
        ...initMember(),
        docId: 'mem_offline',
        memberId: 'US402',
        name: 'Lucas Dixon',
        notes: 'Old notes',
        phone: '123456',
      };
      service.members.setEntries([initialMember]);

      const updatedMember: Member = {
        ...initialMember,
        notes: 'New notes edited offline',
      };

      await service.updateMember('mem_offline', updatedMember, initialMember);

      expect(enqueueSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: QueuedActionKind.UpdateMember,
          entityDocId: 'mem_offline',
          description: 'Updated Notes',
          oldState: { notes: 'Old notes' },
          newState: { notes: 'New notes edited offline' },
          baselineSnapshot: initialMember,
        }),
      );

      // Verify immediate optimistic in-memory update
      expect(service.members.get('mem_offline')?.notes).toBe('New notes edited offline');
    });

    it('rollbackQueuedAction restores in-memory entity to baseline snapshot', async () => {
      const initialMember: Member = {
        ...initMember(),
        docId: 'mem_rollback',
        name: 'Original Name',
        notes: 'Original Notes',
      };
      service.members.setEntries([initialMember]);

      // Optimistically modified state
      service.members.upsert({
        ...initialMember,
        name: 'Modified Name',
        notes: 'Modified Notes',
      });
      expect(service.members.get('mem_rollback')?.name).toBe('Modified Name');

      // Now rollback using action queue's baselineSnapshot
      await service.rollbackQueuedAction(
        {
          id: 'action_1',
          timestamp: new Date().toISOString(),
          kind: QueuedActionKind.UpdateMember,
          entityDocId: 'mem_rollback',
          entityTitle: 'Original Name',
          description: 'Modified Name and Notes',
          collectionPath: FirestoreCollection.Members,
          oldState: { name: 'Original Name', notes: 'Original Notes' },
          newState: { name: 'Modified Name', notes: 'Modified Notes' },
          baselineSnapshot: initialMember as unknown as Record<string, unknown>,
          status: 'pending',
        },
        RollbackTarget.Baseline,
      );

      const restored = service.members.get('mem_rollback');
      expect(restored?.name).toBe('Original Name');
      expect(restored?.notes).toBe('Original Notes');
    });

    it('rollbackQueuedAction restores in-memory entity to remote state on conflict accept_remote', async () => {
      const initialMember: Member = {
        ...initMember(),
        docId: 'mem_conflict_test',
        name: 'My Offline Name',
      };
      service.members.setEntries([initialMember]);

      await service.rollbackQueuedAction(
        {
          id: 'action_conflict',
          timestamp: new Date().toISOString(),
          kind: QueuedActionKind.UpdateMember,
          entityDocId: 'mem_conflict_test',
          entityTitle: 'My Offline Name',
          description: 'Offline edit',
          collectionPath: FirestoreCollection.Members,
          oldState: { name: 'Original' },
          newState: { name: 'My Offline Name' },
          status: 'conflict',
          conflictDetails: {
            remoteState: { ...initialMember, name: 'Server Authority Name' } as unknown as Record<string, unknown>,
            conflictingKeys: ['name'],
            detectedAt: new Date().toISOString(),
          },
        },
        RollbackTarget.Remote,
      );

      expect(service.members.get('mem_conflict_test')?.name).toBe('Server Authority Name');
    });

    it('deleteMember removes the member from the in-memory SearchableSet and writes tombstone', async () => {
      const initialMember: Member = {
        ...initMember(),
        docId: 'mem1',
        memberId: 'DE195',
        name: 'Hans Student',
        emails: [],
      };
      service.members.setEntries([initialMember]);
      expect(service.members.get('mem1')).toBeDefined();

      await service.deleteMember('mem1');
      expect(service.members.get('mem1')).toBeUndefined();
      expect(setDoc).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          docId: 'mem1',
          collection: 'members',
          deletedBy: 'unknown',
        }),
        { merge: true },
      );
      expect(deleteDoc).toHaveBeenCalled();
    });

    it('setSchool updates in-memory schools set', async () => {
      const school: School = {
        ...initSchool(),
        docId: 'sch1',
        schoolId: 'SCH-01',
        schoolName: 'Berlin School',
      };
      service.schools.setEntries([school]);

      const updatedSchool: School = {
        ...school,
        schoolName: 'Berlin Academy',
      };
      await service.setSchool(updatedSchool, school);

      expect(service.schools.get('SCH-01')?.schoolName).toBe('Berlin Academy');
    });

    it('manages video tags dictionary and provides descriptions and labels', async () => {
      service.tagsDoc.set({
        spinning: {
          tag: 'spinning',
          label: 'Spinning Hands',
          description: 'Circular energy partner exercise',
          createdAt: '2026-01-01',
          lastUpdated: '2026-01-01',
        },
      });
      TestBed.flushEffects();

      expect(service.getTagDescription('spinning')).toBe('Circular energy partner exercise');
      expect(service.getTagLabel('spinning')).toBe('Spinning Hands');
      expect(service.getTagDescription('unknown')).toBe('');
      expect(service.getTagLabel('unknown')).toBe('unknown');

      const tags = service.tagsSet.entries();
      expect(tags.find((t) => t.tag === 'spinning')?.description).toBe('Circular energy partner exercise');
    });
  });

  describe('updateVideosSync', () => {
    it('syncs all videos to admin_videos when user is admin', async () => {
      const adminUser = {
        isAdmin: true,
        member: { docId: 'admin1' },
        memberProfiles: [],
        schoolsManaged: [],
        firebaseUser: {} as any,
      } as UserDetails;

      const syncService = TestBed.inject(IncrementalSyncService);
      vi.mocked(syncService.syncCollection).mockClear();
      vi.mocked(syncService.loadCachedData).mockClear();

      await service.updateVideosSync(adminUser);

      expect(syncService.loadCachedData).toHaveBeenCalledWith('admin_videos', service.videos, expect.any(Function));
      expect(syncService.syncCollection).toHaveBeenCalledWith(
        expect.objectContaining({
          cacheKey: 'admin_videos',
          collectionPath: 'videos',
          queryConstraints: undefined,
        }),
      );
    });

    it('syncs only published videos to public_videos when user is not admin', async () => {
      const regularUser = {
        isAdmin: false,
        member: { docId: 'mem1' },
        memberProfiles: [],
        schoolsManaged: [],
        firebaseUser: {} as any,
      } as UserDetails;

      const syncService = TestBed.inject(IncrementalSyncService);
      vi.mocked(syncService.syncCollection).mockClear();
      vi.mocked(syncService.loadCachedData).mockClear();

      await service.updateVideosSync(regularUser);

      expect(syncService.loadCachedData).toHaveBeenCalledWith('public_videos', service.videos, expect.any(Function));
      expect(syncService.syncCollection).toHaveBeenCalledWith(
        expect.objectContaining({
          cacheKey: 'public_videos',
          collectionPath: 'videos',
          queryConstraints: expect.any(Array),
        }),
      );
    });

    it('syncs only published videos when user is null (unauthenticated)', async () => {
      const syncService = TestBed.inject(IncrementalSyncService);
      vi.mocked(syncService.syncCollection).mockClear();
      vi.mocked(syncService.loadCachedData).mockClear();

      await service.updateVideosSync(null);

      expect(syncService.loadCachedData).toHaveBeenCalledWith('public_videos', service.videos, expect.any(Function));
      expect(syncService.syncCollection).toHaveBeenCalledWith(
        expect.objectContaining({
          cacheKey: 'public_videos',
          collectionPath: 'videos',
          queryConstraints: expect.any(Array),
        }),
      );
    });
  });

  describe('updateOrdersSync', () => {
    it('loads cached orders and syncs orders collection', async () => {
      const syncService = TestBed.inject(IncrementalSyncService);
      vi.mocked(syncService.syncCollection).mockClear();
      vi.mocked(syncService.loadCachedData).mockClear();

      await service.updateOrdersSync();

      expect(syncService.loadCachedData).toHaveBeenCalledWith('admin_orders', service.orders, expect.any(Function));
      expect(syncService.syncCollection).toHaveBeenCalledWith(
        expect.objectContaining({
          cacheKey: 'admin_orders',
          collectionPath: 'orders',
          idField: 'docId',
        }),
      );
    });
  });

  describe('updateEventsSync', () => {
    it('loads cached events and syncs events collection', async () => {
      const syncService = TestBed.inject(IncrementalSyncService);
      vi.mocked(syncService.syncCollection).mockClear();
      vi.mocked(syncService.loadCachedData).mockClear();

      await service.updateEventsSync();

      expect(syncService.loadCachedData).toHaveBeenCalledWith('public_events', service.events.targetSet, expect.any(Function));
      expect(syncService.syncCollection).toHaveBeenCalledWith(
        expect.objectContaining({
          cacheKey: 'public_events',
          collectionPath: 'events',
          idField: 'docId',
        }),
      );
    });
  });

  describe('updateMyStudentsSync and student local persistence', () => {
    it('updateMyStudentsSync passes additionalFilter and filterFn ensuring only matching students are loaded', async () => {
      const syncService = TestBed.inject(IncrementalSyncService);
      vi.mocked(syncService.syncCollection).mockClear();
      vi.mocked(syncService.loadCachedData).mockClear();

      const instructorUser = {
        member: {
          docId: 'inst_doc_1',
          instructorId: 'INST-101',
        },
      } as any;

      await service.updateMyStudentsSync(instructorUser);

      expect(syncService.loadCachedData).toHaveBeenCalledWith(
        'my_students_inst_doc_1',
        service.myStudents,
        expect.any(Function),
        expect.any(Function),
      );

      const filterFn = vi.mocked(syncService.loadCachedData).mock.calls[0][3] as (m: Member) => boolean;
      expect(filterFn({ ...initMember(), primaryInstructorId: 'INST-101' })).toBe(true);
      expect(filterFn({ ...initMember(), primaryInstructorId: 'inst-101' })).toBe(true);
      expect(filterFn({ ...initMember(), primaryInstructorId: 'INST-202' })).toBe(false);
      expect(filterFn({ ...initMember(), primaryInstructorId: '' })).toBe(false);

      expect(syncService.syncCollection).toHaveBeenCalledWith(
        expect.objectContaining({
          cacheKey: 'my_students_inst_doc_1',
          collectionPath: 'instructors/inst_doc_1/members',
          idField: 'docId',
          additionalFilter: expect.any(Function),
        }),
      );

      const additionalFilter = (vi.mocked(syncService.syncCollection).mock.calls[0][0] as any).additionalFilter;
      expect(additionalFilter({ ...initMember(), primaryInstructorId: 'INST-101' })).toBe(true);
      expect(additionalFilter({ ...initMember(), primaryInstructorId: 'INST-202' })).toBe(false);
    });

    it('persistMemberLocally removes member from myStudents and deletes from cache if not student of user', async () => {
      const firebaseState = TestBed.inject(FirebaseStateService);
      const syncService = TestBed.inject(IncrementalSyncService);
      vi.mocked(syncService.upsertCachedEntry).mockClear();
      vi.mocked(syncService.deleteCachedEntry).mockClear();
      vi.mocked(deleteDoc).mockClear();

      vi.mocked(firebaseState.user).mockReturnValue({
        member: {
          docId: 'inst_doc_1',
          instructorId: 'INST-101',
        },
      } as any);

      const studentOfUser: Member = {
        ...initMember(),
        docId: 'student_1',
        name: 'Student One',
        primaryInstructorId: 'INST-101',
      };

      // Initially student is saved
      await (service as any).persistMemberLocally(studentOfUser);
      expect(service.myStudents.get('student_1')).toBeDefined();
      expect(syncService.upsertCachedEntry).toHaveBeenCalledWith(
        'my_students_inst_doc_1',
        'docId',
        studentOfUser,
      );

      vi.mocked(syncService.upsertCachedEntry).mockClear();
      vi.mocked(syncService.deleteCachedEntry).mockClear();

      // Student changes primary instructor to someone else
      const reassignedStudent: Member = {
        ...studentOfUser,
        primaryInstructorId: 'INST-999',
      };

      await (service as any).persistMemberLocally(reassignedStudent);

      // Must be deleted from myStudents in-memory set
      expect(service.myStudents.get('student_1')).toBeUndefined();
      // Must be deleted from instructor cache
      expect(syncService.deleteCachedEntry).toHaveBeenCalledWith(
        'my_students_inst_doc_1',
        'docId',
        'student_1',
      );
      // Regression check: must NEVER call remote deleteDoc to delete the member from Firestore!
      expect(deleteDoc).not.toHaveBeenCalled();
    });

    it('safeguards myStudents so delete() never deletes a member document from remote Firestore', async () => {
      vi.mocked(deleteDoc).mockClear();
      service.myStudents.upsert({
        ...initMember(),
        docId: 'student_safe_1',
        name: 'Safe Student',
      });
      expect(service.myStudents.get('student_safe_1')).toBeDefined();

      await service.myStudents.delete('student_safe_1');

      // Local state is cleared
      expect(service.myStudents.get('student_safe_1')).toBeUndefined();
      // Remote Firestore document was NOT deleted!
      expect(deleteDoc).not.toHaveBeenCalled();
    });
  });

  describe('Video mutations optimistic and cache updates', () => {
    let syncService: IncrementalSyncService;

    beforeEach(() => {
      syncService = TestBed.inject(IncrementalSyncService);
      vi.mocked(syncService.upsertCachedEntry).mockClear();
      vi.mocked(syncService.deleteCachedEntry).mockClear();
    });

    it('updateVideoMetadata updates in-memory videos and syncs cache', async () => {
      const v: VideoItem = {
        ...initVideoItem(),
        docId: 'v-meta-1',
        title: 'Original Title',
        isPublished: true,
      };
      service.videos.setEntries([v]);

      await service.updateVideoMetadata('v-meta-1', {
        title: 'Updated Title',
        isPublished: false,
      });

      const updated = service.videos.get('v-meta-1');
      expect(updated?.title).toBe('Updated Title');
      expect(updated?.isPublished).toBe(false);

      expect(syncService.upsertCachedEntry).toHaveBeenCalledWith(
        'admin_videos',
        'docId',
        expect.objectContaining({ docId: 'v-meta-1', title: 'Updated Title' }),
      );
      expect(syncService.deleteCachedEntry).toHaveBeenCalledWith(
        'public_videos',
        'docId',
        'v-meta-1',
      );
    });

    it('updateVideoMetadata converts undefined values to deleteField() and removes them in-memory', async () => {
      const v: VideoItem = {
        ...initVideoItem(),
        docId: 'v-meta-undef',
        title: 'With Stripe Price',
        stripePriceId: 'price_test_123',
        priceCents: 1500,
        isBuyable: true,
      };
      service.videos.setEntries([v]);

      await service.updateVideoMetadata('v-meta-undef', {
        title: 'Without Stripe Price',
        stripePriceId: undefined,
        priceCents: undefined,
      });

      const updated = service.videos.get('v-meta-undef');
      expect(updated?.title).toBe('Without Stripe Price');
      expect(updated?.stripePriceId).toBeUndefined();
      expect(updated?.priceCents).toBeUndefined();

      expect(updateDoc).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          title: 'Without Stripe Price',
          stripePriceId: expect.objectContaining({ _methodName: 'deleteField' }),
          priceCents: expect.objectContaining({ _methodName: 'deleteField' }),
        }),
      );
    });

    it('updateVideoSeries updates seriesTitle, forVodSeriesTitle, part index, in-memory videos, and cache', async () => {
      const v1: VideoItem = {
        ...initVideoItem(),
        docId: 'v-series-1',
        title: 'Part 1',
        seriesId: 'series-xyz',
        seriesTitle: 'Old Title',
        forVodSeriesTitle: 'Old Title',
        seriesPartIndex: 1,
        isPublished: true,
      };
      const v2: VideoItem = {
        ...initVideoItem(),
        docId: 'v-series-2',
        title: 'Part 2',
        seriesId: 'series-xyz',
        seriesTitle: 'Old Title',
        forVodSeriesTitle: 'Old Title',
        seriesPartIndex: 2,
        isPublished: true,
      };
      service.videos.setEntries([v1, v2]);

      // Reorder and rename series
      await service.updateVideoSeries(
        'series-xyz',
        {
          title: 'New Series Name',
          description: 'New Description',
          priceCents: 4900,
        },
        ['v-series-2', 'v-series-1'], // Reversed order
      );

      const updatedV1 = service.videos.get('v-series-1');
      const updatedV2 = service.videos.get('v-series-2');

      expect(updatedV2?.seriesPartIndex).toBe(1);
      expect(updatedV2?.seriesTitle).toBe('New Series Name');
      expect(updatedV2?.forVodSeriesTitle).toBe('New Series Name');
      expect(updatedV2?.seriesDescription).toBe('New Description');
      expect(updatedV2?.priceCents).toBe(4900);
      expect(updatedV2?.isBuyable).toBe(true);

      expect(updatedV1?.seriesPartIndex).toBe(2);
      expect(updatedV1?.seriesTitle).toBe('New Series Name');
      expect(updatedV1?.forVodSeriesTitle).toBe('New Series Name');

      // Check series list grouping immediately reflects new title
      const seriesList = service.getVideoSeriesList();
      const series = seriesList.find((s) => s.seriesId === 'series-xyz');
      expect(series).toBeDefined();
      expect(series?.title).toBe('New Series Name');
      expect(series?.videos[0].docId).toBe('v-series-2');
      expect(series?.videos[1].docId).toBe('v-series-1');

      // Verify cache updates
      expect(syncService.upsertCachedEntry).toHaveBeenCalledWith(
        'admin_videos',
        'docId',
        expect.objectContaining({ docId: 'v-series-1', seriesTitle: 'New Series Name' }),
      );
      expect(syncService.upsertCachedEntry).toHaveBeenCalledWith(
        'public_videos',
        'docId',
        expect.objectContaining({ docId: 'v-series-1', seriesTitle: 'New Series Name' }),
      );
    });

    it('addVideosToSeries appends videos, updates in-memory videos, and syncs cache', async () => {
      const v1: VideoItem = {
        ...initVideoItem(),
        docId: 'v-add-1',
        title: 'Part 1',
        seriesId: 'series-abc',
        seriesTitle: 'Existing Series',
        seriesPartIndex: 1,
        isPublished: true,
      };
      const v2: VideoItem = {
        ...initVideoItem(),
        docId: 'v-add-2',
        title: 'Standalone Video',
        isPublished: true,
      };
      service.videos.setEntries([v1, v2]);

      await service.addVideosToSeries('series-abc', ['v-add-2']);

      const updatedV2 = service.videos.get('v-add-2');
      expect(updatedV2?.seriesId).toBe('series-abc');
      expect(updatedV2?.seriesPartIndex).toBe(2);
      expect(updatedV2?.seriesTitle).toBe('Existing Series');
      expect(updatedV2?.forVodSeriesTitle).toBe('Existing Series');

      expect(syncService.upsertCachedEntry).toHaveBeenCalledWith(
        'admin_videos',
        'docId',
        expect.objectContaining({ docId: 'v-add-2', seriesId: 'series-abc' }),
      );
    });

    it('renameVideoTag renames tag in affected videos in-memory and syncs cache', async () => {
      const v1: VideoItem = {
        ...initVideoItem(),
        docId: 'v-tag-1',
        tags: ['old-tag', 'other-tag'],
        isPublished: true,
      };
      const v2: VideoItem = {
        ...initVideoItem(),
        docId: 'v-tag-2',
        tags: ['different-tag'],
        isPublished: true,
      };
      service.videos.setEntries([v1, v2]);

      const res = await service.renameVideoTag('old-tag', 'new-tag');
      expect(res.updatedVideos).toBe(1);

      const updatedV1 = service.videos.get('v-tag-1');
      expect(updatedV1?.tags).toEqual(['new-tag', 'other-tag']);

      const updatedV2 = service.videos.get('v-tag-2');
      expect(updatedV2?.tags).toEqual(['different-tag']);

      expect(syncService.upsertCachedEntry).toHaveBeenCalledWith(
        'admin_videos',
        'docId',
        expect.objectContaining({ docId: 'v-tag-1', tags: ['new-tag', 'other-tag'] }),
      );
    });

    it('getSeriesGrants retrieves grants matching targetIds', async () => {
      const getDocsMock = vi.mocked(getDocs);
      const mockGrantDoc = {
        id: 'mem_1_series_1',
        data: () => ({
          videoId: 'series_1',
          memberDocId: 'mem_1',
          memberEmail: 'alice@example.com',
          grantKind: 'stripe_purchase',
        }),
      };
      getDocsMock.mockResolvedValueOnce({ docs: [mockGrantDoc] } as never);

      const res = await service.getSeriesGrants(['series_1', 'vid_1']);
      expect(res.length).toBe(1);
      expect(res[0].videoId).toBe('series_1');
      expect(res[0].memberEmail).toBe('alice@example.com');
    });

    it('revokeVideoGrant deletes from both global video_grants and member subcollection', async () => {
      const batchMock = {
        delete: vi.fn(),
        commit: vi.fn().mockResolvedValue(undefined),
      };
      vi.mocked(writeBatch).mockReturnValue(batchMock as never);

      await service.revokeVideoGrant({
        docId: 'mem_1_vid_1',
        videoId: 'vid_1',
        memberDocId: 'mem_1',
        memberEmail: 'alice@example.com',
        grantKind: 'admin_grant' as never,
        grantedAt: '2026-09-28T00:00:00Z',
      });

      expect(batchMock.delete).toHaveBeenCalledTimes(2);
      expect(batchMock.commit).toHaveBeenCalledTimes(1);
    });
  });

  describe('my video grants (member subcollection + email-matched global grants)', () => {
    type SnapshotDoc = { id: string; data: () => Record<string, unknown> };
    type Listener = {
      target: string;
      next: (snap: { docs: SnapshotDoc[] }) => void;
      error: (err: Error) => void;
      unsubscribe: ReturnType<typeof vi.fn>;
    };
    let listeners: Listener[];

    const grantDoc = (id: string, data: Record<string, unknown>): SnapshotDoc => ({ id, data: () => data });
    const listenerFor = (target: string): Listener => {
      const l = listeners.filter((x) => x.target === target).at(-1);
      if (!l) throw new Error(`no listener for ${target}`);
      return l;
    };

    beforeEach(() => {
      listeners = [];
      vi.mocked(collection).mockImplementation(((_db: unknown, ...segments: string[]) => ({
        path: segments.join('/'),
      })) as never);
      vi.mocked(where).mockImplementation(((field: string, _op: string, value: string) => ({
        clause: `${field}==${value}`,
      })) as never);
      vi.mocked(query).mockImplementation(((ref: { path: string }, w: { clause: string }) => ({
        path: `${ref.path}?${w.clause}`,
      })) as never);
      vi.mocked(onSnapshot).mockImplementation(((
        target: { path: string },
        next: Listener['next'],
        error: Listener['error'],
      ) => {
        const unsubscribe = vi.fn();
        listeners.push({ target: target.path, next, error, unsubscribe });
        return unsubscribe;
      }) as never);
    });

    afterEach(() => {
      vi.mocked(collection).mockReset();
      vi.mocked(where).mockReset();
      vi.mocked(query).mockReset();
      vi.mocked(onSnapshot).mockReset();
      vi.mocked(onSnapshot).mockImplementation((() => () => {}) as never);
    });

    const MEMBER_PATH = `${FirestoreCollection.Members}/mem_1/videoGrants`;
    const EMAIL_PATH = `${FirestoreCollection.VideoGrants}?memberEmail==alice@example.com`;

    it('merges member and email grants, de-duplicated by target with member record preferred', () => {
      service.listenToMemberVideoGrants('mem_1', 'Alice@Example.com');

      listenerFor(MEMBER_PATH).next({
        docs: [grantDoc('vid_1', { videoId: 'vid_1', memberDocId: 'mem_1', orderDocId: 'member-order' })],
      });
      listenerFor(EMAIL_PATH).next({
        docs: [
          grantDoc('mem_1_vid_1', { videoId: 'vid_1', memberEmail: 'alice@example.com', orderDocId: 'global-order' }),
          grantDoc('alice@example.com_series_1', { videoId: 'series_1', memberEmail: 'alice@example.com' }),
        ],
      });

      const entries = service.myVideoGrants.entries();
      expect(entries.map((g) => g.docId).sort()).toEqual(['series_1', 'vid_1']);
      expect(service.myVideoGrants.get('vid_1')?.orderDocId).toBe('member-order');
      expect(service.myVideoGrants.get('series_1')?.videoId).toBe('series_1');
    });

    it('shows email-only grants for a signed-in user without a member record', () => {
      service.listenToMemberVideoGrants('', 'alice@example.com');

      expect(listeners.some((l) => l.target.startsWith(FirestoreCollection.Members))).toBe(false);
      listenerFor(EMAIL_PATH).next({
        docs: [grantDoc('alice@example.com_vid_9', { videoId: 'vid_9', memberDocId: '', memberEmail: 'alice@example.com' })],
      });

      expect(service.myVideoGrants.entries().map((g) => g.docId)).toEqual(['vid_9']);
      const syncService = TestBed.inject(IncrementalSyncService);
      expect(syncService.loadCachedData).toHaveBeenCalledWith(
        'my_video_grants_no-member_alice@example.com',
        service.myVideoGrants,
      );
    });

    it('a permission error on the email query does not wipe member grants', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      service.listenToMemberVideoGrants('mem_1', 'alice@example.com');

      listenerFor(MEMBER_PATH).next({ docs: [grantDoc('vid_1', { videoId: 'vid_1', memberDocId: 'mem_1' })] });
      listenerFor(EMAIL_PATH).error(new Error('Missing or insufficient permissions.'));

      expect(service.myVideoGrants.entries().map((g) => g.docId)).toEqual(['vid_1']);
      expect(service.myVideoGrants.error()).toBeNull();
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('unsubscribes both listeners on user change and on sign-out', () => {
      service.listenToMemberVideoGrants('mem_1', 'alice@example.com');
      const first = [listenerFor(MEMBER_PATH), listenerFor(EMAIL_PATH)];

      service.listenToMemberVideoGrants('', 'bob@example.com');
      first.forEach((l) => expect(l.unsubscribe).toHaveBeenCalledTimes(1));
      const bob = listenerFor(`${FirestoreCollection.VideoGrants}?memberEmail==bob@example.com`);
      expect(bob.unsubscribe).not.toHaveBeenCalled();

      service.unsubscribeSnapshots();
      expect(bob.unsubscribe).toHaveBeenCalledTimes(1);

      service.listenToMemberVideoGrants('', '');
      expect(service.myVideoGrants.entries()).toEqual([]);
    });

    it('getMyVideoGrants merges member and email grants and tolerates email query errors', async () => {
      const firebaseState = TestBed.inject(FirebaseStateService);
      vi.mocked(firebaseState.user).mockReturnValue({
        member: { ...initMember(), docId: 'mem_1' },
        firebaseUser: { email: 'alice@example.com' },
      } as unknown as UserDetails);
      vi.mocked(getDocs).mockImplementation((async (target: { path: string }) => {
        if (target.path === MEMBER_PATH) {
          return { docs: [grantDoc('vid_1', { videoId: 'vid_1', memberDocId: 'mem_1' })] };
        }
        return {
          docs: [
            grantDoc('k1', { videoId: 'vid_1', memberEmail: 'alice@example.com' }),
            grantDoc('k2', { videoId: 'vid_2', memberEmail: 'alice@example.com' }),
          ],
        };
      }) as never);

      const res = await service.getMyVideoGrants();
      expect(res.map((g) => g.docId).sort()).toEqual(['vid_1', 'vid_2']);

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(getDocs).mockImplementation((async (target: { path: string }) => {
        if (target.path === MEMBER_PATH) {
          return { docs: [grantDoc('vid_1', { videoId: 'vid_1', memberDocId: 'mem_1' })] };
        }
        throw new Error('permission-denied');
      }) as never);
      const res2 = await service.getMyVideoGrants();
      expect(res2.map((g) => g.docId)).toEqual(['vid_1']);
      warnSpy.mockRestore();
      vi.mocked(getDocs).mockReset();
    });
  });

  describe('getOrderByIdOrRef', () => {
    it('finds orders by docId in-memory when orders are loaded', async () => {
      service.orders.setEntries([
        {
          docId: 'DQJCygchO8qG71QaEDPK',
          ilcAppOrderKind: OrderKind.Stripe,
          ilcAppOrderStatus: OrderStatus.Processed,
          customerEmail: 'pietro.n.roselli.lorenzini@gmail.com',
          created: '2026-10-06T14:04:37.000Z',
          lastUpdated: '2026-10-06T14:04:37.000Z',
        } as never,
        {
          docId: 'other_order_doc',
          ilcAppOrderKind: OrderKind.Stripe,
          ilcAppOrderStatus: OrderStatus.Processed,
          customerEmail: 'other@example.com',
          created: '2026-10-05T14:04:37.000Z',
          lastUpdated: '2026-10-05T14:04:37.000Z',
        } as never,
      ]);

      const result = await service.getOrderByIdOrRef('DQJCygchO8qG71QaEDPK');
      expect(result?.docId).toBe('DQJCygchO8qG71QaEDPK');
    });

    it('falls back to Firestore getDoc when in-memory cache is empty', async () => {
      service.orders.setEntries([]);

      const mockOrderDoc = {
        id: 'DQJCygchO8qG71QaEDPK',
        exists: () => true,
        data: () => ({
          ilcAppOrderKind: 'stripe',
          ilcAppOrderStatus: 'processed',
          customerEmail: 'pietro.n.roselli.lorenzini@gmail.com',
          created: '2026-10-06T14:04:37.000Z',
          lastUpdated: { toDate: () => new Date('2026-10-06T14:04:37.000Z') },
        }),
      };
      vi.mocked(getDoc).mockResolvedValueOnce(mockOrderDoc as never);

      const result = await service.getOrderByIdOrRef('DQJCygchO8qG71QaEDPK');
      expect(result?.docId).toBe('DQJCygchO8qG71QaEDPK');
    });
  });

  describe('updateMyGradingsAssessedSync', () => {
    interface AssessedListener {
      target: string;
      next: (snap: { docs: Array<{ id: string; data: () => Record<string, unknown> }> }) => void;
      error: (err: Error) => void;
      unsubscribe: ReturnType<typeof vi.fn>;
    }
    let listeners: AssessedListener[];

    beforeEach(() => {
      listeners = [];
      vi.mocked(collection).mockImplementation(((_db: unknown, ...segments: string[]) => ({
        path: segments.join('/'),
      })) as never);
      vi.mocked(orderBy).mockImplementation(((field: string, dir: string) => ({
        clause: `orderBy:${field}:${dir}`,
      })) as never);
      vi.mocked(query).mockImplementation(((ref: { path?: string }, ...rest: Array<{ clause?: string }>) => ({
        path: `${ref?.path ?? ''}?${rest.map((r) => r?.clause ?? '').join('&')}`,
      })) as never);
      vi.mocked(onSnapshot).mockImplementation(((
        target: { path?: string },
        next: AssessedListener['next'],
        error: AssessedListener['error'],
      ) => {
        const unsubscribe = vi.fn();
        listeners.push({ target: target?.path ?? '', next, error, unsubscribe });
        return unsubscribe;
      }) as never);
    });

    afterEach(() => {
      vi.mocked(collection).mockReset();
      vi.mocked(orderBy).mockReset();
      vi.mocked(query).mockReset();
      vi.mocked(onSnapshot).mockReset();
      vi.mocked(onSnapshot).mockImplementation((() => () => {}) as never);
    });

    const makeInstructorUser = (docId: string, instructorId = '197'): UserDetails =>
      ({
        member: { ...initMember(), docId, instructorId },
        memberProfiles: [],
        firebaseUser: { uid: 'u1', email: 'inst@example.com' },
        isAdmin: false,
        schoolsManaged: [],
      }) as unknown as UserDetails;

    it('skips redundant re-subscribes for the same instructor docId and unsubscribes on null', () => {
      service.updateMyGradingsAssessedSync(makeInstructorUser('inst_doc_1'));
      const assessedListeners = () =>
        listeners.filter((l) => l.target.startsWith('instructors/'));
      expect(assessedListeners()).toHaveLength(1);
      const first = assessedListeners()[0];

      // Calling again with a fresh UserDetails object for the same member docId must not re-subscribe.
      service.updateMyGradingsAssessedSync(makeInstructorUser('inst_doc_1'));
      expect(assessedListeners()).toHaveLength(1);
      expect(first.unsubscribe).not.toHaveBeenCalled();

      // Switching profile unsubscribes the old listener and attaches the new one.
      service.updateMyGradingsAssessedSync(makeInstructorUser('inst_doc_2'));
      expect(first.unsubscribe).toHaveBeenCalledTimes(1);
      expect(assessedListeners()).toHaveLength(2);
      const second = assessedListeners()[1];

      // Signing out (user === null) unsubscribes immediately and clears entries.
      service.updateMyGradingsAssessedSync(null);
      expect(second.unsubscribe).toHaveBeenCalledTimes(1);
      expect(service.myGradingsAssessed.entries()).toEqual([]);
    });

    it('re-subscribes cleanly after a listener error', () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      service.updateMyGradingsAssessedSync(makeInstructorUser('inst_doc_1'));
      const first = listeners.find((l) => l.target.startsWith('instructors/'))!;
      first.error(new Error('Missing or insufficient permissions.'));
      expect(service.myGradingsAssessed.error()).toBe('Missing or insufficient permissions.');

      // Subsequent auth/profile refresh for the same docId re-attaches a fresh listener.
      service.updateMyGradingsAssessedSync(makeInstructorUser('inst_doc_1'));
      const matching = listeners.filter((l) => l.target.startsWith('instructors/inst_doc_1/gradings'));
      expect(matching).toHaveLength(2);
      errSpy.mockRestore();
    });

    it('reactive user effect tears down myGradingsAssessed listener when user becomes null on logout', () => {
      TestBed.resetTestingModule();
      const userSignal = signal<UserDetails | null>(makeInstructorUser('inst_doc_logout'));
      const mockFirebaseState = {
        ...createFirebaseStateServiceMock(),
        app,
        user: userSignal,
        isAuthReady: signal(true),
        updateCachedMemberProfile: vi.fn().mockResolvedValue(undefined),
      };
      const mockSyncService = {
        loadCachedData: vi.fn().mockResolvedValue(true),
        syncCollection: vi.fn().mockResolvedValue(undefined),
        saveCachedBundle: vi.fn().mockResolvedValue(undefined),
        upsertCachedEntry: vi.fn().mockResolvedValue(undefined),
        deleteCachedEntry: vi.fn().mockResolvedValue(undefined),
        clearCache: vi.fn().mockResolvedValue(undefined),
        clearAllCaches: vi.fn().mockResolvedValue(undefined),
      };
      TestBed.configureTestingModule({
        providers: [
          { provide: FirebaseStateService, useValue: mockFirebaseState },
          { provide: FIREBASE_APP, useValue: app },
          { provide: IncrementalSyncService, useValue: mockSyncService },
          DataManagerService,
          IdbStorageService,
        ],
      });

      TestBed.inject(DataManagerService);
      TestBed.flushEffects();

      const assessed = listeners.find((l) =>
        l.target.startsWith('instructors/inst_doc_logout/gradings'),
      );
      expect(assessed).toBeDefined();
      expect(assessed!.unsubscribe).not.toHaveBeenCalled();

      userSignal.set(null);
      TestBed.flushEffects();

      expect(assessed!.unsubscribe).toHaveBeenCalledTimes(1);
    });
  });

  describe('system and admin gradings listener deduplication', () => {
    interface DocOrQueryListener {
      target: string;
      next: (snap: {
        exists?: () => boolean;
        data?: () => Record<string, unknown>;
        metadata?: { fromCache: boolean };
        docs?: Array<{ id: string; data: () => Record<string, unknown> }>;
      }) => void;
      error: (err: Error) => void;
      unsubscribe: ReturnType<typeof vi.fn>;
    }
    let listeners: DocOrQueryListener[];

    beforeEach(() => {
      listeners = [];
      vi.mocked(doc).mockImplementation(((_db: unknown, ...segments: string[]) => ({
        id: segments[segments.length - 1] ?? 'mock-doc-ref',
        path: segments.join('/'),
      })) as never);
      vi.mocked(collection).mockImplementation(((_db: unknown, ...segments: string[]) => ({
        path: segments.join('/'),
      })) as never);
      vi.mocked(orderBy).mockImplementation(((field: string, dir: string) => ({
        clause: `orderBy:${field}:${dir}`,
      })) as never);
      vi.mocked(limit).mockImplementation(((n: number) => ({
        clause: `limit:${n}`,
      })) as never);
      vi.mocked(query).mockImplementation(((ref: { path?: string }, ...rest: Array<{ clause?: string }>) => ({
        path: `${ref?.path ?? ''}?${rest.map((r) => r?.clause ?? '').join('&')}`,
      })) as never);
      vi.mocked(onSnapshot).mockImplementation(((
        target: { path?: string },
        next: DocOrQueryListener['next'],
        error: DocOrQueryListener['error'],
      ) => {
        const unsubscribe = vi.fn();
        listeners.push({ target: target?.path ?? '', next, error, unsubscribe });
        return unsubscribe;
      }) as never);
    });

    afterEach(() => {
      vi.mocked(doc).mockReset();
      vi.mocked(doc).mockReturnValue({ id: 'mock-doc-ref' } as never);
      vi.mocked(collection).mockReset();
      vi.mocked(orderBy).mockReset();
      vi.mocked(limit).mockReset();
      vi.mocked(query).mockReset();
      vi.mocked(onSnapshot).mockReset();
      vi.mocked(onSnapshot).mockImplementation((() => () => {}) as never);
    });

    it('does not tear down system or gradings listeners on unrelated user() emissions', async () => {
      TestBed.resetTestingModule();
      const makeAdminUser = (name: string): UserDetails =>
        ({
          member: { ...initMember(), docId: 'admin_doc', name },
          memberProfiles: [],
          firebaseUser: { uid: 'u_admin', email: 'admin@example.com' },
          isAdmin: true,
          schoolsManaged: [],
        }) as unknown as UserDetails;

      const userSignal = signal<UserDetails | null>(makeAdminUser('Admin v1'));
      const mockFirebaseState = {
        ...createFirebaseStateServiceMock(),
        app,
        user: userSignal,
        loginStatus: signal(LoginStatus.SignedIn),
        isAuthReady: signal(true),
        updateCachedMemberProfile: vi.fn().mockResolvedValue(undefined),
      };
      const mockSyncService = {
        loadCachedData: vi.fn().mockResolvedValue(true),
        syncCollection: vi.fn().mockResolvedValue(undefined),
        saveCachedBundle: vi.fn().mockResolvedValue(undefined),
        upsertCachedEntry: vi.fn().mockResolvedValue(undefined),
        deleteCachedEntry: vi.fn().mockResolvedValue(undefined),
        clearCache: vi.fn().mockResolvedValue(undefined),
        clearAllCaches: vi.fn().mockResolvedValue(undefined),
        stopDeltaWatcher: vi.fn(),
        isDeltaWatcherHealthy: vi.fn().mockReturnValue(true),
      };

      TestBed.configureTestingModule({
        providers: [
          { provide: FirebaseStateService, useValue: mockFirebaseState },
          { provide: FIREBASE_APP, useValue: app },
          { provide: IncrementalSyncService, useValue: mockSyncService },
          DataManagerService,
          IdbStorageService,
        ],
      });

      const dm = TestBed.inject(DataManagerService);
      const stopGradingsSpy = vi.spyOn(dm.gradings, 'stopRealtimeSync');
      TestBed.flushEffects();
      await Promise.resolve();
      await Promise.resolve();

      const byPrefix = (prefix: string) => listeners.filter((l) => l.target.startsWith(prefix));
      expect(byPrefix('system/counters')).toHaveLength(1);
      expect(byPrefix('system/email-templates')).toHaveLength(1);
      expect(byPrefix('system/mail-settings')).toHaveLength(1);
      expect(mockSyncService.syncCollection).toHaveBeenCalledWith(
        expect.objectContaining({ cacheKey: 'admin_gradings', collectionPath: 'gradings' }),
      );

      const countersL = byPrefix('system/counters')[0];
      const templatesL = byPrefix('system/email-templates')[0];
      const mailSettingsL = byPrefix('system/mail-settings')[0];

      // Simulate setupMemberSnapshotListener emitting an updated UserDetails reference.
      userSignal.set(makeAdminUser('Admin v2'));
      TestBed.flushEffects();

      expect(byPrefix('system/counters')).toHaveLength(1);
      expect(byPrefix('system/email-templates')).toHaveLength(1);
      expect(byPrefix('system/mail-settings')).toHaveLength(1);
      expect(countersL.unsubscribe).not.toHaveBeenCalled();
      expect(templatesL.unsubscribe).not.toHaveBeenCalled();
      expect(mailSettingsL.unsubscribe).not.toHaveBeenCalled();
      expect(stopGradingsSpy).not.toHaveBeenCalled();

      // Signing out tears down admin-only listeners and stops admin gradings realtime sync
      // while keeping public mail-settings active.
      userSignal.set(null);
      TestBed.flushEffects();
      expect(countersL.unsubscribe).toHaveBeenCalledTimes(1);
      expect(templatesL.unsubscribe).toHaveBeenCalledTimes(1);
      expect(stopGradingsSpy).toHaveBeenCalledTimes(1);
      expect(mailSettingsL.unsubscribe).not.toHaveBeenCalled();
    });

    it('suppresses console.warn for cached misses on system/email-templates while still applying defaults', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      service.updateEmailTemplatesSync({ isAdmin: true } as UserDetails);
      const templatesL = listeners.find((l) => l.target === 'system/email-templates')!;

      templatesL.next({
        exists: () => false,
        metadata: { fromCache: true },
      });
      expect(service.emailTemplates()).not.toBeNull();
      expect(warnSpy).not.toHaveBeenCalled();

      templatesL.next({
        exists: () => false,
        metadata: { fromCache: false },
      });
      expect(warnSpy).toHaveBeenCalledWith(
        'system/email-templates document does not exist, using defaults.',
      );
      warnSpy.mockRestore();
    });
  });

  describe('mergeMembers cache updates and ordering', () => {
    it('upserts mergedMember with localUpdatedAt BEFORE onBeforeRemove and BEFORE removing removedMemberDocId, and refreshes affected caches', async () => {
      const syncService = TestBed.inject(IncrementalSyncService);
      const firebaseState = TestBed.inject(FirebaseStateService);
      const findInstructorsService = TestBed.inject(FindInstructorsService);

      const adminUser: UserDetails = {
        firebaseUser: { uid: 'admin-uid-1', email: 'admin@example.com' } as UserDetails['firebaseUser'],
        member: { ...initMember(), docId: 'admin-doc', instructorId: '99' },
        memberProfiles: [],
        schoolsManaged: [],
        isAdmin: true,
      };
      vi.mocked(firebaseState.user).mockReturnValue(adminUser);

      const keepMember: Member = {
        ...initMember(),
        docId: 'keep-doc',
        memberId: 'DE146',
        name: 'Alexander S',
        emails: ['a@gmail.com'],
        primarySchoolDocId: 'school-doc-old',
        primarySchoolId: 'SCH-OLD',
      };
      const removeMember: Member = {
        ...initMember(),
        docId: 'remove-doc',
        memberId: '',
        name: 'Alexander S',
        emails: ['a@googlemail.com'],
        primarySchoolDocId: 'school-doc-rem',
        primarySchoolId: 'SCH-REM',
        instructorId: 'INST-OLD',
      };
      service.members.setEntries([keepMember, removeMember]);
      findInstructorsService.instructors.setEntries([
        {
          docId: 'remove-doc',
          instructorId: 'INST-OLD',
          memberId: '',
          name: 'Alexander S',
          country: 'Germany',
          studentLevel: '',
          applicationLevel: '',
          mastersLevels: [],
          publicEmail: '',
          publicPhone: '',
          publicRegionOrCity: '',
          publicCountyOrState: '',
          instructorWebsite: '',
          publicClassGoogleCalendarId: '',
          publicProfileImageUrl: '',
          publicProfileImageThumbUrl: '',
          publicProfileImageOriginalUrl: '',
          publicCoverImageUrl: '',
          publicCoverImageOriginalUrl: '',
          publicBioMarkdown: '',
          instructorLicenseType: 'None',
          instructorLicenseExpires: '',
          tags: [],
          lastUpdated: '2026-01-01T00:00:00.000Z',
        } as never,
      ]);

      const mergedMember: Member = {
        ...keepMember,
        emails: ['a@gmail.com', 'a@googlemail.com'],
        primarySchoolDocId: 'school-doc-new',
        primarySchoolId: 'SCH-NEW',
        lastUpdated: '2026-11-29T12:00:00.000Z',
      };
      const mockResponse: MergeMembersResponse = {
        success: true,
        keptMemberDocId: 'keep-doc',
        removedMemberDocId: 'remove-doc',
        mergedMember,
        stats: {
          videoGrantsTransferred: 1,
          videoGrantsTotal: 1,
          videoProgressTransferred: 0,
          videoTimeRangesTransferred: 0,
          gradingsTransferred: 0,
          registrationsTransferred: 0,
          ordersTransferred: 0,
          globalOrdersUpdated: 2,
          uploadsTransferred: 0,
          notificationsTransferred: 0,
          pushSubscriptionsTransferred: 0,
          schoolsUpdated: 1,
          eventsUpdated: 1,
          videosUpdated: 1,
          studentsReassigned: 1,
        },
      };
      vi.mocked(httpsCallable).mockReturnValue(
        vi.fn().mockResolvedValue({ data: mockResponse }) as never,
      );

      vi.mocked(syncService.upsertCachedEntry).mockClear();
      vi.mocked(syncService.deleteCachedEntry).mockClear();
      const updateMembersSpy = vi.spyOn(service, 'updateMembersSync').mockResolvedValue();
      const updateStudentsSpy = vi.spyOn(service, 'updateMyStudentsSync').mockResolvedValue();
      const updateSchoolsSpy = vi.spyOn(service, 'updateSchoolsSync').mockResolvedValue(service.schools);
      const updateOrdersSpy = vi.spyOn(service, 'updateOrdersSync').mockResolvedValue(service.orders);
      const updateEventsSpy = vi.spyOn(service, 'updateEventsSync').mockResolvedValue(service.events);
      const updateVideosSpy = vi.spyOn(service, 'updateVideosSync').mockResolvedValue(service.videos);
      const updateInstructorsSpy = vi
        .spyOn(findInstructorsService, 'updateInstructorsSync')
        .mockResolvedValue();

      let keptPresentDuringHook = false;
      let removedStillPresentDuringHook = false;

      const res = await service.mergeMembers(
        {
          keepMemberDocId: 'keep-doc',
          removeMemberDocId: 'remove-doc',
          choices: {},
        },
        {
          onBeforeRemove: () => {
            keptPresentDuringHook = Boolean(service.members.get('keep-doc')?.emails.includes('a@googlemail.com'));
            removedStillPresentDuringHook = Boolean(service.members.get('remove-doc'));
          },
        },
      );

      expect(res.success).toBe(true);
      // Critical ordering: kept member updated BEFORE hook, removed member still present during hook
      expect(keptPresentDuringHook).toBe(true);
      expect(removedStillPresentDuringHook).toBe(true);
      // After mergeMembers completes, removed member is evicted from memory & instructor catalog
      expect(service.members.get('keep-doc')?.emails).toEqual(['a@gmail.com', 'a@googlemail.com']);
      expect(service.members.get('remove-doc')).toBeUndefined();
      expect(findInstructorsService.instructors.get('INST-OLD')).toBeUndefined();

      // Upsert must include localUpdatedAt so lastSyncTimestamp is not skewed ahead of server triggers
      expect(syncService.upsertCachedEntry).toHaveBeenCalledWith(
        'members_admin_admin-uid-1',
        'docId',
        expect.objectContaining({
          docId: 'keep-doc',
          localUpdatedAt: expect.any(String),
        }),
      );
      // Old school caches for both keep (changed school) and remove (both docId & schoolId) are cleaned up
      expect(syncService.deleteCachedEntry).toHaveBeenCalledWith('school_members_school-doc-old', 'docId', 'keep-doc');
      expect(syncService.deleteCachedEntry).toHaveBeenCalledWith('school_members_SCH-OLD', 'docId', 'keep-doc');
      expect(syncService.deleteCachedEntry).toHaveBeenCalledWith('members_admin_admin-uid-1', 'docId', 'remove-doc');
      expect(syncService.deleteCachedEntry).toHaveBeenCalledWith('school_members_school-doc-rem', 'docId', 'remove-doc');
      expect(syncService.deleteCachedEntry).toHaveBeenCalledWith('school_members_SCH-REM', 'docId', 'remove-doc');
      expect(syncService.deleteCachedEntry).toHaveBeenCalledWith('public_instructors', 'instructorId', 'INST-OLD', 'remove-doc');

      // Background delta syncs triggered for all affected collections
      expect(updateMembersSpy).toHaveBeenCalledWith(adminUser);
      expect(updateStudentsSpy).toHaveBeenCalledWith(adminUser);
      expect(updateInstructorsSpy).toHaveBeenCalled();
      expect(updateSchoolsSpy).toHaveBeenCalled();
      expect(updateOrdersSpy).toHaveBeenCalled();
      expect(updateEventsSpy).toHaveBeenCalled();
      expect(updateVideosSpy).toHaveBeenCalledWith(adminUser);
    });
  });

  describe('public instructors synchronization on member mutations', () => {
    it('immediately reflects Life instructor license update in FindInstructorsService memory and IndexedDB cache', async () => {
      const findInstructorsService = TestBed.inject(FindInstructorsService);
      const syncService = TestBed.inject(IncrementalSyncService);
      const originalMember: Member = {
        ...initMember(),
        docId: 'member-richard',
        memberId: 'US14',
        name: 'Richard Kelly',
        instructorId: '20',
        instructorLicenseType: InstructorLicenseType.None,
        instructorLicenseExpires: '',
        country: 'United States',
        publicEmail: 'richkellymusic@gmail.com',
      };
      service.members.setEntries([originalMember]);
      findInstructorsService.instructors.setEntries([
        {
          ...initInstructor(),
          docId: 'member-richard',
          memberId: 'US14',
          name: 'Richard Kelly',
          instructorId: '20',
          instructorLicenseType: InstructorLicenseType.None,
          instructorLicenseExpires: '',
          country: 'United States',
        },
      ]);

      vi.mocked(syncService.upsertCachedEntry).mockClear();

      const updatedMember: Member = {
        ...originalMember,
        instructorLicenseType: InstructorLicenseType.Life,
      };
      await service.updateMember('member-richard', updatedMember, originalMember);

      // Immediately visible in FindInstructorsService with Life license & 9999-12-31 expiry
      const publicInst = findInstructorsService.instructors.get('20');
      expect(publicInst?.instructorLicenseType).toBe(InstructorLicenseType.Life);
      expect(publicInst?.instructorLicenseExpires).toBe('9999-12-31');

      // Persisted to IndexedDB public_instructors cache
      expect(syncService.upsertCachedEntry).toHaveBeenCalledWith(
        'public_instructors',
        'instructorId',
        expect.objectContaining({
          docId: 'member-richard',
          instructorId: '20',
          instructorLicenseType: InstructorLicenseType.Life,
          instructorLicenseExpires: '9999-12-31',
        }),
      );

      // Deleting the member also evicts them from FindInstructorsService
      vi.mocked(syncService.deleteCachedEntry).mockClear();
      await service.deleteMember('member-richard');
      expect(findInstructorsService.instructors.get('20')).toBeUndefined();
      expect(syncService.deleteCachedEntry).toHaveBeenCalledWith(
        'public_instructors',
        'instructorId',
        '20',
        'member-richard',
      );
    });
  });

  describe('foreground/reconnect sync recovery and watchMember', () => {
    it('re-syncs active collections and restarts errored onSnapshot listeners on resumeSync and online reconnect', async () => {
      const firebaseService = TestBed.inject(FirebaseStateService);
      const adminUser: UserDetails = {
        isAdmin: true,
        schoolsManaged: [],
        member: { ...initMember(), docId: 'admin-doc', memberId: 'US1', name: 'Lucas' },
        memberProfiles: [],
        firebaseUser: { uid: 'uid-lucas', email: 'lucas@iliqchuan.com' } as any,
      };
      firebaseService.isAuthReady.set(true);
      vi.mocked(firebaseService.user as unknown as ReturnType<typeof vi.fn>).mockReturnValue(adminUser);

      // Simulate counters listener erroring out (nulling its handle)
      let countersErrCb: ((err: Error) => void) | undefined;
      vi.mocked(onSnapshot).mockImplementationOnce((_ref: any, _next: any, errCb: any) => {
        countersErrCb = errCb;
        return () => {};
      });
      service.updateCountersSync(adminUser);
      expect(countersErrCb).toBeDefined();
      countersErrCb!(new Error('transport dropped'));

      const updateMembersSpy = vi.spyOn(service, 'updateMembersSync').mockResolvedValue();
      const updateSchoolsSpy = vi.spyOn(service, 'updateSchoolsSync').mockResolvedValue(service.schools);
      const updateOrdersSpy = vi.spyOn(service, 'updateOrdersSync').mockResolvedValue(service.orders);
      const updateCountersSpy = vi.spyOn(service, 'updateCountersSync');

      await service.resumeSync({ force: true });

      expect(updateMembersSpy).toHaveBeenCalledWith(adminUser);
      expect(updateSchoolsSpy).toHaveBeenCalled();
      expect(updateOrdersSpy).toHaveBeenCalled();
      expect(updateCountersSpy).toHaveBeenCalledWith({ isAdmin: true });
    });

    it('watchMember subscribes to the canonical member doc, ignores fromCache snapshots, and merges server updates', async () => {
      const firebaseService = TestBed.inject(FirebaseStateService);
      const syncService = TestBed.inject(IncrementalSyncService);
      const adminUser: UserDetails = {
        isAdmin: true,
        schoolsManaged: [],
        member: { ...initMember(), docId: 'admin-doc', memberId: 'US1', name: 'Lucas' },
        memberProfiles: [],
        firebaseUser: { uid: 'uid-lucas', email: 'lucas@iliqchuan.com' } as any,
      };
      firebaseService.isAuthReady.set(true);
      vi.mocked(firebaseService.user as unknown as ReturnType<typeof vi.fn>).mockReturnValue(adminUser);

      const staleMember: Member = {
        ...initMember(),
        docId: 'tom-doc',
        memberId: 'DE38',
        name: 'Tom-Tom Steiner',
      };
      service.members.setEntries([staleMember]);

      let snapNext: ((snap: any) => void) | undefined;
      const unsubSpy = vi.fn();
      vi.mocked(onSnapshot).mockImplementationOnce((_ref: any, _opts: any, next: any) => {
        snapNext = next;
        return unsubSpy;
      });

      const unsub = service.watchMember('tom-doc');
      expect(snapNext).toBeDefined();

      // Cached snapshot is ignored
      snapNext!({
        id: 'tom-doc',
        exists: () => true,
        metadata: { fromCache: true },
        data: () => ({ memberId: 'DE38', name: 'Stale Cache Name' }),
      });
      expect(service.members.get('tom-doc')?.name).toBe('Tom-Tom Steiner');

      // Server-confirmed snapshot updates memory and IndexedDB immediately
      vi.mocked(syncService.upsertCachedEntry).mockClear();
      snapNext!({
        id: 'tom-doc',
        exists: () => true,
        metadata: { fromCache: false },
        data: () => ({
          memberId: 'DE38',
          name: 'Tom-Tom Steiner',
          studentLevel: '4',
          applicationLevel: '1',
        }),
      });
      await new Promise((r) => setTimeout(r, 10));

      expect(service.members.get('tom-doc')?.studentLevel).toBe('4');
      expect(service.members.get('tom-doc')?.applicationLevel).toBe('1');
      expect(syncService.upsertCachedEntry).toHaveBeenCalledWith(
        'members_admin_uid-lucas',
        'docId',
        expect.objectContaining({
          docId: 'tom-doc',
          studentLevel: '4',
          applicationLevel: '1',
        }),
      );

      unsub();
      expect(unsubSpy).toHaveBeenCalledTimes(1);
    });

    it('watchMember and watchSchool do not trigger unsubscribe/resubscribe cycles when called inside an Angular effect', async () => {
      const firebaseService = TestBed.inject(FirebaseStateService);
      const syncService = TestBed.inject(IncrementalSyncService);
      const adminUser: UserDetails = {
        isAdmin: true,
        schoolsManaged: [],
        member: { ...initMember(), docId: 'admin-doc', memberId: 'US1', name: 'Lucas' },
        memberProfiles: [],
        firebaseUser: { uid: 'uid-lucas', email: 'lucas@iliqchuan.com' } as any,
      };
      firebaseService.isAuthReady.set(true);
      vi.mocked(firebaseService.user as unknown as ReturnType<typeof vi.fn>).mockReturnValue(adminUser);

      const initialMember: Member = {
        ...initMember(),
        docId: 'cycle-member',
        memberId: 'US524',
        name: 'Nikolay',
      };
      service.members.setEntries([initialMember]);

      const initialSchool: School = {
        ...initSchool(),
        docId: 'cycle-school',
        schoolId: 'US-01',
        schoolName: 'Charlottesville',
      };
      service.schools.setEntries([initialSchool]);

      const callbacks: Array<(snap: any) => void> = [];
      const unsubSpies: Array<ReturnType<typeof vi.fn>> = [];
      // Flush DataManagerService's own auth/init effects before capturing watch* subscriptions
      TestBed.tick();
      vi.mocked(onSnapshot).mockClear();
      vi.mocked(onSnapshot).mockImplementation((_ref: any, _opts: any, next: any) => {
        callbacks.push(next);
        const u = vi.fn();
        unsubSpies.push(u);
        return u;
      });

      const memberEffectRef = TestBed.runInInjectionContext(() =>
        effect((onCleanup) => {
          const unsub = service.watchMember('cycle-member');
          onCleanup(() => unsub());
        }),
      );
      const schoolEffectRef = TestBed.runInInjectionContext(() =>
        effect((onCleanup) => {
          const unsub = service.watchSchool('cycle-school');
          onCleanup(() => unsub());
        }),
      );
      TestBed.tick();

      expect(callbacks).toHaveLength(2);
      const [memberSnapNext, schoolSnapNext] = callbacks;

      // Deliver a server update to both — neither effect may tear down or resubscribe!
      memberSnapNext({
        id: 'cycle-member',
        exists: () => true,
        metadata: { fromCache: false },
        data: () => ({
          memberId: 'US524',
          name: 'Nikolay Updated',
          lastUpdated: '2026-12-23T15:00:00.000Z',
        }),
      });
      schoolSnapNext({
        id: 'cycle-school',
        exists: () => true,
        metadata: { fromCache: false },
        data: () => ({
          schoolId: 'US-01',
          schoolName: 'Charlottesville Updated',
          lastUpdated: '2026-12-23T15:00:00.000Z',
        }),
      });
      TestBed.tick();
      await new Promise((r) => setTimeout(r, 10));
      TestBed.tick();

      expect(callbacks).toHaveLength(2);
      expect(unsubSpies[0]).not.toHaveBeenCalled();
      expect(unsubSpies[1]).not.toHaveBeenCalled();
      expect(service.members.get('cycle-member')?.name).toBe('Nikolay Updated');
      expect(service.schools.get('US-01')?.schoolName).toBe('Charlottesville Updated');

      // Delivering an identical server snapshot skips redundant IndexedDB writes.
      vi.mocked(syncService.upsertCachedEntry).mockClear();
      memberSnapNext({
        id: 'cycle-member',
        exists: () => true,
        metadata: { fromCache: false },
        data: () => ({
          memberId: 'US524',
          name: 'Nikolay Updated',
          lastUpdated: '2026-12-23T15:00:00.000Z',
        }),
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(syncService.upsertCachedEntry).not.toHaveBeenCalled();

      memberEffectRef.destroy();
      schoolEffectRef.destroy();
      expect(unsubSpies[0]).toHaveBeenCalledTimes(1);
      expect(unsubSpies[1]).toHaveBeenCalledTimes(1);
    });
  });
});



