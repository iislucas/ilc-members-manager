/* member-merge.spec.ts
 *
 * Unit tests for shared pure member merge planning, smart defaults,
 * conflict resolution, email/tag/video-grant merging, and choice application.
 */

import { describe, it, expect } from 'vitest';
import {
  ApplicationLevel,
  InstructorLicenseType,
  MasterLevel,
  StudentLevel,
} from './curriculum';
import {
  MembershipType,
  SubscriptionInterval,
  SubscriptionItemType,
  SubscriptionStatus,
  initMember,
} from './members';
import {
  MergeChoice,
  MergeFieldKey,
  MergeFieldReason,
  applyMemberMergeChoices,
  computeMemberMergePlan,
  mergeEmails,
  mergeTags,
  pickBetterVideoGrant,
} from './member-merge';
import { VideoGrant, VideoGrantKind } from './vod';

describe('member-merge', () => {
  describe('mergeEmails', () => {
    it('returns deduplicated normalized union keeping target primary first', () => {
      expect(
        mergeEmails(
          ['Alice@Example.com', 'alice.old@example.com'],
          ['alice@example.com', 'ALICE.WORK@example.com'],
        ),
      ).toEqual([
        'alice@example.com',
        'alice.old@example.com',
        'alice.work@example.com',
      ]);
    });

    it('moves preferredPrimaryEmail to index 0 when present in union', () => {
      expect(
        mergeEmails(
          ['a@example.com'],
          ['b@example.com'],
          'B@example.com',
        ),
      ).toEqual(['b@example.com', 'a@example.com']);
    });

    it('ignores preferredPrimaryEmail if not in the union', () => {
      expect(
        mergeEmails(['a@example.com'], ['b@example.com'], 'evil@example.com'),
      ).toEqual(['a@example.com', 'b@example.com']);
    });
  });

  describe('mergeTags', () => {
    it('unions tags case-insensitively preserving first casing', () => {
      expect(mergeTags(['Paris', 'Founding'], ['paris', 'Instructor', ''])).toEqual([
        'Paris',
        'Founding',
        'Instructor',
      ]);
    });
  });

  describe('computeMemberMergePlan', () => {
    it('auto-fills empty keep fields from non-empty remove fields without flagging as conflicts', () => {
      const keep = {
        ...initMember(),
        docId: 'keep1',
        name: 'Alice Smith',
        memberId: 'US101',
        city: '',
        phone: '',
        studentLevel: StudentLevel.None,
        emails: ['alice@example.com'],
      };
      const remove = {
        ...initMember(),
        docId: 'rem1',
        name: 'Alice Smith',
        memberId: '',
        city: 'Paris',
        phone: '+33123456789',
        studentLevel: StudentLevel.Level3,
        emails: ['alice.paris@example.com'],
      };

      const plan = computeMemberMergePlan(keep, remove);
      expect(plan.conflicts).toHaveLength(0);
      expect(plan.autoFilledFromRemove.map((f) => f.key)).toEqual(
        expect.arrayContaining([
          MergeFieldKey.Phone,
          MergeFieldKey.City,
          MergeFieldKey.StudentLevel,
        ]),
      );
      expect(plan.defaultChoices[MergeFieldKey.City]).toBe(MergeChoice.Remove);
      expect(plan.defaultChoices[MergeFieldKey.MemberId]).toBe(MergeChoice.Keep);
      expect(plan.mergedEmails).toEqual(['alice@example.com', 'alice.paris@example.com']);
    });

    it('picks the higher student, application, and master level by default when both differ', () => {
      const keep = {
        ...initMember(),
        docId: 'keep1',
        studentLevel: StudentLevel.Level2,
        applicationLevel: ApplicationLevel.Level3,
        mastersLevels: [MasterLevel.Good],
      };
      const remove = {
        ...initMember(),
        docId: 'rem1',
        studentLevel: StudentLevel.Level5,
        applicationLevel: ApplicationLevel.Level1,
        mastersLevels: [MasterLevel.Mystery],
      };

      const plan = computeMemberMergePlan(keep, remove);
      const stu = plan.conflicts.find((f) => f.key === MergeFieldKey.StudentLevel);
      const app = plan.conflicts.find((f) => f.key === MergeFieldKey.ApplicationLevel);
      const mas = plan.conflicts.find((f) => f.key === MergeFieldKey.MastersLevels);

      expect(stu?.defaultChoice).toBe(MergeChoice.Remove);
      expect(stu?.reason).toBe(MergeFieldReason.HigherLevel);
      expect(app?.defaultChoice).toBe(MergeChoice.Keep);
      expect(app?.reason).toBe(MergeFieldReason.HigherLevel);
      expect(mas?.defaultChoice).toBe(MergeChoice.Remove);
      expect(mas?.reason).toBe(MergeFieldReason.HigherLevel);

      // Verify all three dimensions resolve independently when applied
      const merged = applyMemberMergeChoices(keep, remove);
      expect(merged.studentLevel).toBe(StudentLevel.Level5);
      expect(merged.applicationLevel).toBe(ApplicationLevel.Level3);
      expect(merged.mastersLevels).toEqual([MasterLevel.Mystery]);
    });

    it('picks Student Level 1 over Student Entry as higher level', () => {
      const keep = { ...initMember(), docId: 'k', studentLevel: StudentLevel.Entry };
      const remove = { ...initMember(), docId: 'r', studentLevel: StudentLevel.Level1 };
      const plan = computeMemberMergePlan(keep, remove);
      expect(plan.defaultChoices[MergeFieldKey.StudentLevel]).toBe(MergeChoice.Remove);
    });

    it('picks earlier firstMembershipStarted and later expiry/renewal dates by default', () => {
      const keep = {
        ...initMember(),
        docId: 'k',
        firstMembershipStarted: '2022-05-01',
        lastRenewalDate: '2025-01-01',
        currentMembershipExpires: '2026-01-01',
      };
      const remove = {
        ...initMember(),
        docId: 'r',
        firstMembershipStarted: '2019-03-15',
        lastRenewalDate: '2026-02-01',
        currentMembershipExpires: '2027-02-01',
      };

      const plan = computeMemberMergePlan(keep, remove);
      expect(plan.defaultChoices[MergeFieldKey.FirstMembershipStarted]).toBe(MergeChoice.Remove);
      expect(plan.defaultChoices[MergeFieldKey.LastRenewalDate]).toBe(MergeChoice.Remove);
      expect(plan.defaultChoices[MergeFieldKey.CurrentMembershipExpires]).toBe(MergeChoice.Remove);
    });

    it('prefers Life over Annual and Annual over NotYetAMember', () => {
      const keep = {
        ...initMember(),
        docId: 'k',
        membershipType: MembershipType.NotYetAMember,
        instructorLicenseType: InstructorLicenseType.Annual,
      };
      const remove = {
        ...initMember(),
        docId: 'r',
        membershipType: MembershipType.Annual,
        instructorLicenseType: InstructorLicenseType.Life,
      };
      const plan = computeMemberMergePlan(keep, remove);
      expect(plan.defaultChoices[MergeFieldKey.MembershipType]).toBe(MergeChoice.Remove);
      expect(plan.defaultChoices[MergeFieldKey.InstructorLicenseType]).toBe(MergeChoice.Remove);
    });

    it('defaults to combining admin notes when both members have different notes', () => {
      const keep = { ...initMember(), docId: 'k', name: 'Alice', notes: 'Paid cash in Paris' };
      const remove = {
        ...initMember(),
        docId: 'r',
        name: 'Alice Dup',
        memberId: 'FR200',
        notes: 'Attended seminar 2025',
      };
      const plan = computeMemberMergePlan(keep, remove);
      const notesPlan = plan.conflicts.find((f) => f.key === MergeFieldKey.Notes);
      expect(notesPlan?.allowCombine).toBe(true);
      expect(notesPlan?.defaultChoice).toBe(MergeChoice.Combine);
      expect(notesPlan?.combinedDisplay).toContain('Paid cash in Paris');
      expect(notesPlan?.combinedDisplay).toContain('Attended seminar 2025');
      expect(notesPlan?.combinedDisplay).toContain('(FR200) Alice Dup');
    });

    it('does not auto-fill scheduledDeletionDate from remove onto an active keep member', () => {
      const keep = { ...initMember(), docId: 'k', scheduledDeletionDate: '' };
      const remove = { ...initMember(), docId: 'r', scheduledDeletionDate: '2026-12-31' };
      const plan = computeMemberMergePlan(keep, remove);
      expect(plan.defaultChoices[MergeFieldKey.ScheduledDeletionDate]).toBe(MergeChoice.Keep);
    });

    it('preserves active classVideoLibrarySubscription from remove by default', () => {
      const keep = {
        ...initMember(),
        docId: 'k',
        classVideoLibrarySubscription: false,
        classVideoLibraryExpirationDate: '',
      };
      const remove = {
        ...initMember(),
        docId: 'r',
        classVideoLibrarySubscription: true,
        classVideoLibraryExpirationDate: '2027-06-01',
      };
      const plan = computeMemberMergePlan(keep, remove);
      expect(plan.defaultChoices[MergeFieldKey.ClassVideoLibrarySubscription]).toBe(MergeChoice.Remove);
      expect(plan.defaultChoices[MergeFieldKey.ClassVideoLibraryExpirationDate]).toBe(MergeChoice.Remove);
    });
  });

  describe('applyMemberMergeChoices', () => {
    it('applies defaults and explicit overrides cleanly, keeping paired fields synchronized', () => {
      const keep = {
        ...initMember(),
        docId: 'keep-doc',
        name: 'Alice Keep',
        memberId: 'US100',
        primarySchoolId: 'SCH-1',
        primarySchoolDocId: 'school-doc-1',
        studentLevel: StudentLevel.Level2,
        emails: ['keep@example.com'],
        tags: ['tagA'],
        gradingDocIds: ['g1'],
        stripeSubscriptions: {
          sub_1: {
            subscriptionId: 'sub_1',
            type: SubscriptionItemType.Membership,
            status: SubscriptionStatus.Active,
            planName: 'Annual',
            amount: 5000,
            currency: 'usd',
            interval: SubscriptionInterval.Year,
            currentPeriodStart: '2026-01-01',
            currentPeriodEnd: '2027-01-01',
            nextAutoRenewDate: '2027-01-01',
            cancelAtPeriodEnd: false,
          },
        },
      };
      const remove = {
        ...initMember(),
        docId: 'rem-doc',
        name: 'Alice Remove',
        memberId: 'US200',
        primarySchoolId: 'SCH-2',
        primarySchoolDocId: 'school-doc-2',
        studentLevel: StudentLevel.Level5,
        emails: ['rem@example.com'],
        tags: ['tagB'],
        gradingDocIds: ['g2'],
        stripeSubscriptions: {
          sub_2: {
            subscriptionId: 'sub_2',
            type: SubscriptionItemType.VideoLibrary,
            status: SubscriptionStatus.Active,
            planName: 'Class Videos',
            amount: 2000,
            currency: 'usd',
            interval: SubscriptionInterval.Month,
            currentPeriodStart: '2026-01-01',
            currentPeriodEnd: '2026-02-01',
            nextAutoRenewDate: '2026-02-01',
            cancelAtPeriodEnd: false,
          },
        },
      };

      const merged = applyMemberMergeChoices(
        keep,
        remove,
        {
          [MergeFieldKey.Name]: MergeChoice.Remove,
          [MergeFieldKey.PrimarySchool]: MergeChoice.Remove,
          [MergeFieldKey.StudentLevel]: MergeChoice.Keep, // Override higher-level default
        },
        'rem@example.com',
      );

      expect(merged.docId).toBe('keep-doc');
      expect(merged.name).toBe('Alice Remove');
      expect(merged.memberId).toBe('US100'); // Default Keep
      expect(merged.primarySchoolId).toBe('SCH-2');
      expect(merged.primarySchoolDocId).toBe('school-doc-2'); // Synced with schoolId
      expect(merged.studentLevel).toBe(StudentLevel.Level2); // Explicit override respected
      expect(merged.emails).toEqual(['rem@example.com', 'keep@example.com']);
      expect(merged.tags).toEqual(['tagA', 'tagB']);
      expect(merged.gradingDocIds).toEqual(['g1', 'g2']);
      expect(Object.keys(merged.stripeSubscriptions ?? {})).toEqual(['sub_1', 'sub_2']);
    });
  });

  describe('pickBetterVideoGrant', () => {
    const baseGrant: VideoGrant = {
      docId: 'vid1',
      videoId: 'vid1',
      memberDocId: 'rem',
      memberEmail: 'rem@example.com',
      grantKind: VideoGrantKind.AdminGrant,
      grantedAt: '2026-01-01T00:00:00Z',
    };

    it('transfers removeGrant when keep has no grant for that video', () => {
      const res = pickBetterVideoGrant(undefined, baseGrant, 'keep', 'keep@example.com');
      expect(res.memberDocId).toBe('keep');
      expect(res.memberEmail).toBe('keep@example.com');
      expect(res.videoId).toBe('vid1');
    });

    it('prefers permanent grant (no expiry) over expiring grant', () => {
      const keepExpiring: VideoGrant = {
        ...baseGrant,
        memberDocId: 'keep',
        expiresAt: '2027-01-01T00:00:00Z',
      };
      const removePermanent: VideoGrant = {
        ...baseGrant,
        memberDocId: 'rem',
        notes: 'Lifetime access',
      };
      const res = pickBetterVideoGrant(keepExpiring, removePermanent, 'keep', 'keep@example.com');
      expect(res.expiresAt).toBeUndefined();
      expect(res.notes).toBe('Lifetime access');
    });

    it('prefers later expiry when both grants expire', () => {
      const keepEarly: VideoGrant = {
        ...baseGrant,
        memberDocId: 'keep',
        expiresAt: '2026-06-01T00:00:00Z',
      };
      const removeLate: VideoGrant = {
        ...baseGrant,
        memberDocId: 'rem',
        expiresAt: '2028-06-01T00:00:00Z',
      };
      const res = pickBetterVideoGrant(keepEarly, removeLate, 'keep', 'keep@example.com');
      expect(res.expiresAt).toBe('2028-06-01T00:00:00Z');
    });

    it('prefers StripePurchase over AdminGrant when expiry is tied', () => {
      const keepAdmin: VideoGrant = {
        ...baseGrant,
        memberDocId: 'keep',
        grantKind: VideoGrantKind.AdminGrant,
      };
      const removePurchase: VideoGrant = {
        ...baseGrant,
        memberDocId: 'rem',
        grantKind: VideoGrantKind.StripePurchase,
        orderDocId: 'ord_123',
      };
      const res = pickBetterVideoGrant(keepAdmin, removePurchase, 'keep', 'keep@example.com');
      expect(res.grantKind).toBe(VideoGrantKind.StripePurchase);
      expect(res.orderDocId).toBe('ord_123');
    });
  });
});
