/* merge-members-modal.spec.ts
 *
 * Unit tests for MergeMembersModalComponent: member search/autocomplete,
 * duplicate suggestions, Keep/Remove swapping, conflict overrides, video grant
 * union summary, confirmation guard, and calling DataManagerService.mergeMembers.
 */

import { ComponentFixture, TestBed } from '@angular/core/testing';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MergeMembersModalComponent } from './merge-members-modal';
import { DataManagerService } from '../data-manager.service';
import { initMember, Member, MembershipType } from '../../../functions/src/data-model/members';
import { StudentLevel } from '../../../functions/src/data-model/curriculum';
import { MergeChoice, MergeFieldKey, MergeMembersResponse } from '../../../functions/src/data-model/member-merge';
import { VideoGrant, VideoGrantKind } from '../../../functions/src/data-model/vod';

describe('MergeMembersModalComponent', () => {
  let component: MergeMembersModalComponent;
  let fixture: ComponentFixture<MergeMembersModalComponent>;
  let dataManagerMock: {
    getMemberVideoGrants: ReturnType<typeof vi.fn>;
    mergeMembers: ReturnType<typeof vi.fn>;
    videos: { get: ReturnType<typeof vi.fn> };
    getVideoSeriesList: ReturnType<typeof vi.fn>;
  };

  const memberA: Member = {
    ...initMember(),
    docId: 'doc-a',
    name: 'Alice Primary',
    memberId: 'US101',
    city: '',
    studentLevel: StudentLevel.Level2,
    membershipType: MembershipType.Annual,
    currentMembershipExpires: '2026-06-01',
    emails: ['alice@example.com'],
    tags: ['founding'],
  };

  const memberB: Member = {
    ...initMember(),
    docId: 'doc-b',
    name: 'Alice Duplicate',
    memberId: 'US202',
    city: 'Paris',
    studentLevel: StudentLevel.Level5,
    membershipType: MembershipType.Annual,
    currentMembershipExpires: '2027-06-01',
    emails: ['alice@example.com', 'alice.paris@example.com'],
    tags: ['paris'],
  };

  const memberC: Member = {
    ...initMember(),
    docId: 'doc-c',
    name: 'Bob Unrelated',
    memberId: 'GB300',
    emails: ['bob@example.com'],
  };

  beforeEach(async () => {
    dataManagerMock = {
      getMemberVideoGrants: vi.fn().mockImplementation(async (docId: string): Promise<VideoGrant[]> => {
        if (docId === 'doc-a') {
          return [
            {
              docId: 'v1',
              videoId: 'v1',
              memberDocId: 'doc-a',
              memberEmail: 'alice@example.com',
              grantKind: VideoGrantKind.StripePurchase,
              grantedAt: '2025-01-01T00:00:00Z',
            },
          ];
        }
        if (docId === 'doc-b') {
          return [
            {
              docId: 'v1',
              videoId: 'v1',
              memberDocId: 'doc-b',
              memberEmail: 'alice.paris@example.com',
              grantKind: VideoGrantKind.AdminGrant,
              grantedAt: '2025-02-01T00:00:00Z',
            },
            {
              docId: 'v2',
              videoId: 'v2',
              memberDocId: 'doc-b',
              memberEmail: 'alice.paris@example.com',
              grantKind: VideoGrantKind.AdminGrant,
              grantedAt: '2025-03-01T00:00:00Z',
            },
          ];
        }
        return [];
      }),
      mergeMembers: vi.fn(),
      videos: { get: vi.fn().mockReturnValue(undefined) },
      getVideoSeriesList: vi.fn().mockReturnValue([]),
    };

    await TestBed.configureTestingModule({
      imports: [MergeMembersModalComponent],
      providers: [
        { provide: DataManagerService, useValue: dataManagerMock as never as DataManagerService },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(MergeMembersModalComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('member', memberA);
    fixture.componentRef.setInput('allMembers', [memberA, memberB, memberC]);
    fixture.detectChanges();
  });

  it('suggests likely duplicates matching email and excludes self from search', () => {
    expect(component.suggestedDuplicates().map((m) => m.docId)).toEqual(['doc-b']);

    component.searchTerm.set('alice.paris');
    expect(component.searchMatches().items.map((m) => m.docId)).toEqual(['doc-b']);

    component.searchTerm.set('alice@example.com');
    expect(component.searchMatches().items.map((m) => m.docId)).toEqual(['doc-b']);
  });

  it('computes smart defaults (higher level, auto-fill empty city, union of videos) when a second member is selected', async () => {
    component.selectOtherMember(memberB);
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    const plan = component.mergePlan();
    expect(plan).not.toBeNull();
    expect(plan!.defaultChoices[MergeFieldKey.StudentLevel]).toBe(MergeChoice.Remove);
    expect(plan!.defaultChoices[MergeFieldKey.City]).toBe(MergeChoice.Remove);
    expect(plan!.defaultChoices[MergeFieldKey.Name]).toBe(MergeChoice.Keep);
    expect(plan!.mergedEmails).toEqual(['alice@example.com', 'alice.paris@example.com']);
    expect(component.isEmailAddedFromRemove('alice@example.com')).toBe(false);
    expect(component.isEmailAddedFromRemove('alice.paris@example.com')).toBe(true);
    expect(component.videoGrantsSummary().totalUnique).toBe(2);
    expect(component.videoGrantsSummary().sharedCount).toBe(1);
    expect(component.videoGrantsSummary().addedFromRemove).toHaveLength(1);
  });

  it('swaps keep and remove members and resets choice overrides', () => {
    component.selectOtherMember(memberB);
    component.setFieldChoice(MergeFieldKey.Name, MergeChoice.Remove);
    expect(component.keepMember().docId).toBe('doc-a');
    expect(component.removeMember()?.docId).toBe('doc-b');

    component.swapMembers();
    expect(component.keepMember().docId).toBe('doc-b');
    expect(component.removeMember()?.docId).toBe('doc-a');
    expect(component.choiceOverrides()).toEqual({});
  });

  it('requires confirmation checkbox before calling mergeMembers and emits merged result', async () => {
    component.selectOtherMember(memberB);
    expect(component.canConfirmMerge()).toBe(false);

    const mockResponse: MergeMembersResponse = {
      success: true,
      keptMemberDocId: 'doc-a',
      removedMemberDocId: 'doc-b',
      mergedMember: { ...memberA, city: 'Paris', studentLevel: StudentLevel.Level5 },
      stats: {
        videoGrantsTransferred: 2,
        videoGrantsTotal: 2,
        videoProgressTransferred: 0,
        videoTimeRangesTransferred: 0,
        gradingsTransferred: 0,
        registrationsTransferred: 0,
        ordersTransferred: 0,
        globalOrdersUpdated: 0,
        uploadsTransferred: 0,
        notificationsTransferred: 0,
        pushSubscriptionsTransferred: 0,
        schoolsUpdated: 0,
        eventsUpdated: 0,
        videosUpdated: 0,
        studentsReassigned: 0,
      },
    };
    dataManagerMock.mergeMembers.mockImplementation(
      async (
        _req: unknown,
        opts?: { onBeforeRemove?: (res: MergeMembersResponse) => void },
      ) => {
        opts?.onBeforeRemove?.(mockResponse);
        return mockResponse;
      },
    );

    const beforeRemoveSpy = vi.spyOn(component.beforeRemove, 'emit');
    const emitSpy = vi.spyOn(component.merged, 'emit');
    component.understoodRisk.set(true);
    expect(component.canConfirmMerge()).toBe(true);

    await component.confirmMerge();
    expect(dataManagerMock.mergeMembers).toHaveBeenCalledWith(
      expect.objectContaining({
        keepMemberDocId: 'doc-a',
        removeMemberDocId: 'doc-b',
        primaryEmail: 'alice@example.com',
      }),
      expect.objectContaining({
        onBeforeRemove: expect.any(Function),
      }),
    );
    expect(beforeRemoveSpy).toHaveBeenCalledWith(mockResponse);
    expect(emitSpy).toHaveBeenCalledWith(mockResponse);
  });

  it('does not re-fetch video grants when the same member pair receives unrelated field updates', async () => {
    component.selectOtherMember(memberB);
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    const callsBefore = dataManagerMock.getMemberVideoGrants.mock.calls.length;
    expect(callsBefore).toBeGreaterThan(0);
    expect(component.isLoadingVideoGrants()).toBe(false);

    // Emit a fresh object reference for memberA with the same docId
    fixture.componentRef.setInput('member', { ...memberA, notes: 'updated note' });
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    expect(dataManagerMock.getMemberVideoGrants.mock.calls.length).toBe(callsBefore);
    expect(component.isLoadingVideoGrants()).toBe(false);
  });

  it('cancels stale in-flight video grant fetches via onCleanup when switching removeMember', async () => {
    let resolveSlowB!: (grants: VideoGrant[]) => void;
    const slowBPromise = new Promise<VideoGrant[]>((resolve) => {
      resolveSlowB = resolve;
    });

    dataManagerMock.getMemberVideoGrants.mockImplementation((docId: string) => {
      if (docId === 'doc-b') return slowBPromise;
      if (docId === 'doc-c') {
        return Promise.resolve([
          {
            docId: 'v-c',
            videoId: 'v-c',
            memberDocId: 'doc-c',
            memberEmail: 'bob@example.com',
            grantKind: VideoGrantKind.AdminGrant,
            grantedAt: '2025-05-01T00:00:00Z',
          },
        ]);
      }
      return Promise.resolve([]);
    });

    component.selectOtherMember(memberB);
    fixture.detectChanges();
    expect(component.isLoadingVideoGrants()).toBe(true);

    // Switch to memberC before memberB resolves
    component.selectOtherMember(memberC);
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    expect(component.isLoadingVideoGrants()).toBe(false);
    expect(component.removeVideoGrants().map((g) => g.videoId)).toEqual(['v-c']);

    // Now resolve the stale memberB fetch — it must be ignored
    resolveSlowB([
      {
        docId: 'v-stale',
        videoId: 'v-stale',
        memberDocId: 'doc-b',
        memberEmail: 'alice.paris@example.com',
        grantKind: VideoGrantKind.AdminGrant,
        grantedAt: '2025-02-01T00:00:00Z',
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    expect(component.removeVideoGrants().map((g) => g.videoId)).toEqual(['v-c']);
  });
});
