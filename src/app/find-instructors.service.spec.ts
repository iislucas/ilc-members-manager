import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { FindInstructorsService, sortInstructors } from './find-instructors.service';
import { IncrementalSyncService } from './incremental-sync.service';
import { NetworkStateService } from './network-state.service';
import {
  ApplicationLevel,
  InstructorLicenseType,
  StudentLevel,
} from '../../functions/src/data-model/curriculum';
import {
  initInstructor,
  initMember,
  InstructorPublicData,
  Member,
} from '../../functions/src/data-model/members';

describe('FindInstructorsService', () => {
  let service: FindInstructorsService;
  let mockSyncService: {
    loadCachedData: ReturnType<typeof vi.fn>;
    syncCollection: ReturnType<typeof vi.fn>;
    upsertCachedEntry: ReturnType<typeof vi.fn>;
    deleteCachedEntry: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockSyncService = {
      loadCachedData: vi.fn().mockResolvedValue(true),
      syncCollection: vi.fn().mockResolvedValue(undefined),
      upsertCachedEntry: vi.fn().mockResolvedValue(undefined),
      deleteCachedEntry: vi.fn().mockResolvedValue(undefined),
    };

    TestBed.configureTestingModule({
      providers: [
        FindInstructorsService,
        { provide: IncrementalSyncService, useValue: mockSyncService },
      ],
    });

    service = TestBed.inject(FindInstructorsService);
  });

  it('initializes and attempts to load cached data', () => {
    expect(mockSyncService.loadCachedData).toHaveBeenCalledWith(
      'public_instructors',
      service.instructors,
      sortInstructors,
    );
  });

  it('sorts instructors correctly by country, application level, student level', () => {
    const inst1: InstructorPublicData = {
      ...initInstructor(),
      docId: '1',
      instructorId: '1',
      name: 'Alpha',
      country: 'France',
      applicationLevel: ApplicationLevel.Level1,
      studentLevel: StudentLevel.Level1,
    };
    const inst2: InstructorPublicData = {
      ...initInstructor(),
      docId: '2',
      instructorId: '2',
      name: 'Beta',
      country: 'France',
      applicationLevel: ApplicationLevel.Level2,
      studentLevel: StudentLevel.Level2,
    };
    const inst3: InstructorPublicData = {
      ...initInstructor(),
      docId: '3',
      instructorId: '3',
      name: 'Gamma',
      country: 'Australia',
      applicationLevel: ApplicationLevel.Level1,
      studentLevel: StudentLevel.Level1,
    };

    const list = [inst1, inst2, inst3].sort(sortInstructors);
    expect(list[0].country).toBe('Australia');
    expect(list[1].name).toBe('Beta'); // Higher applicationLevel in France
    expect(list[2].name).toBe('Alpha');
  });

  it('re-syncs instructors when NetworkStateService reconnects online', async () => {
    const networkState = TestBed.inject(NetworkStateService);
    mockSyncService.syncCollection.mockClear();

    window.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(networkState.isOnline()).toBe(true);
    expect(mockSyncService.syncCollection).toHaveBeenCalled();
  });

  it('upsertInstructorFromMember immediately updates memory & IndexedDB with Life expiry', async () => {
    const richard: Member = {
      ...initMember(),
      docId: 'member-richard',
      memberId: 'US14',
      name: 'Richard Kelly',
      instructorId: '20',
      instructorLicenseType: InstructorLicenseType.Life,
      instructorLicenseExpires: '',
      country: 'United States',
    };

    await service.upsertInstructorFromMember(richard);

    const cached = service.instructors.get('20');
    expect(cached).toBeDefined();
    expect(cached?.name).toBe('Richard Kelly');
    expect(cached?.instructorLicenseType).toBe(InstructorLicenseType.Life);
    expect(cached?.instructorLicenseExpires).toBe('9999-12-31');
    expect(mockSyncService.upsertCachedEntry).toHaveBeenCalledWith(
      'public_instructors',
      'instructorId',
      expect.objectContaining({
        docId: 'member-richard',
        instructorId: '20',
        instructorLicenseType: InstructorLicenseType.Life,
        instructorLicenseExpires: '9999-12-31',
      }),
    );
  });

  it('upsertInstructorFromMember evicts stale instructorId when renamed or cleared', async () => {
    service.instructors.setEntries([
      {
        ...initInstructor(),
        docId: 'member-1',
        instructorId: '20',
        name: 'Richard Kelly',
        instructorLicenseType: InstructorLicenseType.Life,
      },
    ]);

    await service.upsertInstructorFromMember(
      {
        ...initMember(),
        docId: 'member-1',
        instructorId: '200',
        name: 'Richard Kelly',
        instructorLicenseType: InstructorLicenseType.Life,
      },
      '20',
    );

    expect(service.instructors.get('20')).toBeUndefined();
    expect(service.instructors.get('200')?.name).toBe('Richard Kelly');
    expect(mockSyncService.deleteCachedEntry).toHaveBeenCalledWith(
      'public_instructors',
      'instructorId',
      '20',
      'member-1',
    );

    // Clearing instructorId evicts '200' as well
    await service.upsertInstructorFromMember(
      {
        ...initMember(),
        docId: 'member-1',
        instructorId: '',
        name: 'Richard Kelly',
        instructorLicenseType: InstructorLicenseType.None,
      },
      '200',
    );
    expect(service.instructors.get('200')).toBeUndefined();
  });

  it('removeInstructorLocally removes instructor by docId and instructorId', async () => {
    service.instructors.setEntries([
      {
        ...initInstructor(),
        docId: 'member-del',
        instructorId: '55',
        name: 'Deleted Instructor',
        instructorLicenseType: InstructorLicenseType.Annual,
      },
    ]);

    await service.removeInstructorLocally('member-del', '55');
    expect(service.instructors.get('55')).toBeUndefined();
    expect(mockSyncService.deleteCachedEntry).toHaveBeenCalledWith(
      'public_instructors',
      'instructorId',
      '55',
      'member-del',
    );
  });
});

