import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { describe, expect, it, beforeEach } from 'vitest';
import { FeatureFlagsService } from './feature-flags.service';
import { FirebaseStateService, UserDetails } from './firebase-state.service';
import { DataManagerService } from './data-manager.service';
import { SearchableSet } from './searchable-set';
import { FeatureKey, FeatureRolloutStage } from '../../functions/src/data-model/feature-flags';
import {
  initInstructor,
  initMember,
  InstructorPublicData,
  MembershipType,
} from '../../functions/src/data-model/members';
import { initSchool, School } from '../../functions/src/data-model/schools';
import { InstructorLicenseType } from '../../functions/src/data-model/curriculum';

describe('FeatureFlagsService', () => {
  let service: FeatureFlagsService;
  let userSignal: ReturnType<typeof signal<UserDetails | null>>;
  let schoolsSet: SearchableSet<'schoolId', School>;
  let instructorsSet: SearchableSet<'instructorId', InstructorPublicData>;

  function makeUser(opts: {
    email?: string;
    isAdmin?: boolean;
    activeMember?: boolean;
    activeInstructor?: boolean;
    primarySchoolId?: string;
    primarySchoolDocId?: string;
    primaryInstructorId?: string;
    publicClassGoogleCalendarId?: string;
    schoolsManaged?: string[];
  }): UserDetails {
    const m = initMember();
    m.docId = 'doc-1';
    m.emails = [opts.email || 'user@example.com'];
    if (opts.activeMember || opts.activeInstructor) {
      m.membershipType = MembershipType.Annual;
      m.currentMembershipExpires = '2099-12-31';
    }
    if (opts.activeInstructor) {
      m.instructorId = '101';
      m.instructorLicenseType = InstructorLicenseType.Annual;
      m.instructorLicenseExpires = '2099-12-31';
    }
    if (opts.primarySchoolId) m.primarySchoolId = opts.primarySchoolId;
    if (opts.primarySchoolDocId) m.primarySchoolDocId = opts.primarySchoolDocId;
    if (opts.primaryInstructorId) m.primaryInstructorId = opts.primaryInstructorId;
    if (opts.publicClassGoogleCalendarId) {
      m.publicClassGoogleCalendarId = opts.publicClassGoogleCalendarId;
    }
    return {
      member: m,
      memberProfiles: [m],
      isAdmin: Boolean(opts.isAdmin),
      schoolsManaged: opts.schoolsManaged ?? [],
      firebaseUser: { email: opts.email || 'user@example.com' } as UserDetails['firebaseUser'],
    };
  }

  beforeEach(() => {
    userSignal = signal<UserDetails | null>(null);
    schoolsSet = new SearchableSet<'schoolId', School>(['schoolName'], 'schoolId', []);
    instructorsSet = new SearchableSet<'instructorId', InstructorPublicData>(
      ['name'],
      'instructorId',
      [],
    );
    TestBed.configureTestingModule({
      providers: [
        FeatureFlagsService,
        {
          provide: FirebaseStateService,
          useValue: {
            app: null,
            user: userSignal,
          },
        },
        {
          provide: DataManagerService,
          useValue: {
            schools: schoolsSet,
            instructors: instructorsSet,
          },
        },
      ],
    });
    service = TestBed.inject(FeatureFlagsService);
  });

  it('defaults supportChat to Fishfood (admins and allowlisted emails only)', () => {
    expect(service.supportChatStage()).toBe(FeatureRolloutStage.Fishfood);
    expect(service.supportChatBadge()).toBe('Fishfood');
    expect(service.supportChatRollout()).toEqual({ icon: 'fishfood', label: 'Fishfood' });

    // Signed-out visitor -> false
    expect(service.supportChatEnabled()).toBe(false);

    // Active instructor (non-admin) -> false in Fishfood
    userSignal.set(makeUser({ activeInstructor: true }));
    expect(service.supportChatEnabled()).toBe(false);

    // Admin -> true in Fishfood
    userSignal.set(makeUser({ isAdmin: true }));
    expect(service.supportChatEnabled()).toBe(true);
    expect(service.supportChatAdminEnabled()).toBe(true);

    // Manually allowlisted regular user -> true even in Fishfood
    userSignal.set(makeUser({ email: 'tester@example.com' }));
    service.userAllowlistedFeatures.set([FeatureKey.SupportChat]);
    expect(service.supportChatEnabled()).toBe(true);
  });

  it('unlocks supportChat progressively across TrustedTesters, ActiveMembers, SignedIn, and Public', () => {
    // TrustedTesters: active instructors allowed, regular active members blocked
    service.flagsDoc.set({
      flags: { [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.TrustedTesters } },
    });
    userSignal.set(makeUser({ activeMember: true }));
    expect(service.supportChatEnabled()).toBe(false);
    userSignal.set(makeUser({ activeInstructor: true }));
    expect(service.supportChatEnabled()).toBe(true);
    expect(service.supportChatBadge()).toBe('Trusted Testers');
    expect(service.supportChatRollout()).toEqual({ icon: 'science', label: 'Trusted Testers' });

    // ActiveMembers: active members allowed, lapsed/guest signed-in users blocked
    service.flagsDoc.set({
      flags: { [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.ActiveMembers } },
    });
    userSignal.set(makeUser({}));
    expect(service.supportChatEnabled()).toBe(false);
    userSignal.set(makeUser({ activeMember: true }));
    expect(service.supportChatEnabled()).toBe(true);

    // SignedIn: any signed-in user allowed, signed-out blocked
    service.flagsDoc.set({
      flags: { [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.SignedIn } },
    });
    userSignal.set(null);
    expect(service.supportChatEnabled()).toBe(false);
    userSignal.set(makeUser({}));
    expect(service.supportChatEnabled()).toBe(true);

    // Public: signed-out visitors allowed and badge hidden
    service.flagsDoc.set({
      flags: { [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.Public } },
    });
    userSignal.set(null);
    expect(service.supportChatEnabled()).toBe(true);
    expect(service.supportChatBadge()).toBeNull();
    expect(service.supportChatRollout()).toBeNull();

    // Off: disabled even for admins and allowlisted testers
    service.flagsDoc.set({
      flags: { [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.Off } },
    });
    userSignal.set(makeUser({ isAdmin: true }));
    service.userAllowlistedFeatures.set([FeatureKey.SupportChat]);
    expect(service.supportChatEnabled()).toBe(false);
    expect(service.supportChatAdminEnabled()).toBe(false);
  });

  it('defaults classCheckIn to Fishfood and unlocks for admins and allowlisted testers', () => {
    expect(service.classCheckInStage()).toBe(FeatureRolloutStage.Fishfood);
    expect(service.classCheckInRollout()).toEqual({ icon: 'fishfood', label: 'Fishfood' });

    userSignal.set(makeUser({ activeMember: true }));
    expect(service.classCheckInEnabled()).toBe(false);

    userSignal.set(makeUser({ isAdmin: true }));
    expect(service.classCheckInEnabled()).toBe(true);

    userSignal.set(makeUser({ email: 'student@example.com' }));
    service.userAllowlistedFeatures.set([FeatureKey.ClassCheckIn]);
    expect(service.classCheckInEnabled()).toBe(true);
  });

  it('unlocks classCheckIn for members whose primary school or primary instructor has a linked Google Calendar', () => {
    const linkedSchool: School = {
      ...initSchool(),
      docId: '8JbQZ3KbNDQPfI5QpbC2',
      schoolId: 'SCH-042',
      schoolName: 'Linked Calendar School',
      schoolClassGoogleCalendarId:
        'https://calendar.google.com/calendar/embed?src=school42%40group.calendar.google.com',
    };
    const unlinkedSchool: School = {
      ...initSchool(),
      docId: 'school-doc-unlinked',
      schoolId: 'SCH-099',
      schoolName: 'No Calendar School',
      schoolClassGoogleCalendarId: '',
    };
    schoolsSet.setEntries([linkedSchool, unlinkedSchool]);

    const linkedInstructor: InstructorPublicData = {
      ...initInstructor(),
      docId: 'inst-doc-197',
      instructorId: '197',
      name: 'Sifu Lucas',
      publicClassGoogleCalendarId: 'lucas@group.calendar.google.com',
    };
    instructorsSet.setEntries([linkedInstructor]);

    // Primary school without calendar -> false
    userSignal.set(makeUser({ primarySchoolId: 'SCH-099', primarySchoolDocId: 'school-doc-unlinked' }));
    expect(service.userHasLinkedClassCalendar()).toBe(false);
    expect(service.classCheckInEnabled()).toBe(false);

    // Primary school WITH calendar (by schoolId or docId) -> true for ClassCheckIn, false for SupportChat
    userSignal.set(makeUser({ primarySchoolId: 'SCH-042' }));
    expect(service.userHasLinkedClassCalendar()).toBe(true);
    expect(service.classCheckInEnabled()).toBe(true);
    expect(service.supportChatEnabled()).toBe(false);

    userSignal.set(makeUser({ primarySchoolDocId: '8JbQZ3KbNDQPfI5QpbC2' }));
    expect(service.classCheckInEnabled()).toBe(true);

    // Primary instructor WITH calendar -> true
    userSignal.set(makeUser({ primaryInstructorId: '197' }));
    expect(service.classCheckInEnabled()).toBe(true);

    // School manager of a school WITH calendar -> true
    userSignal.set(makeUser({ schoolsManaged: ['8JbQZ3KbNDQPfI5QpbC2'] }));
    expect(service.classCheckInEnabled()).toBe(true);

    // Instructor with their own calendar -> true
    userSignal.set(makeUser({ publicClassGoogleCalendarId: 'my-classes@group.calendar.google.com' }));
    expect(service.classCheckInEnabled()).toBe(true);

    // Off stage remains a strict kill switch
    service.flagsDoc.set({
      flags: { [FeatureKey.ClassCheckIn]: { stage: FeatureRolloutStage.Off } },
    });
    expect(service.classCheckInEnabled()).toBe(false);
  });
});
