import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { describe, expect, it, beforeEach } from 'vitest';
import { FeatureFlagsService } from './feature-flags.service';
import { FirebaseStateService, UserDetails } from './firebase-state.service';
import { FeatureKey, FeatureRolloutStage } from '../../functions/src/data-model/feature-flags';
import { initMember, MembershipType } from '../../functions/src/data-model/members';
import { InstructorLicenseType } from '../../functions/src/data-model/curriculum';

describe('FeatureFlagsService', () => {
  let service: FeatureFlagsService;
  let userSignal: ReturnType<typeof signal<UserDetails | null>>;

  function makeUser(opts: {
    email?: string;
    isAdmin?: boolean;
    activeMember?: boolean;
    activeInstructor?: boolean;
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
    return {
      member: m,
      memberProfiles: [m],
      isAdmin: Boolean(opts.isAdmin),
      schoolsManaged: [],
      firebaseUser: { email: opts.email || 'user@example.com' } as UserDetails['firebaseUser'],
    };
  }

  beforeEach(() => {
    userSignal = signal<UserDetails | null>(null);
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
});
