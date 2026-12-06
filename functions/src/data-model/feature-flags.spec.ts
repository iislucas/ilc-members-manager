import { describe, expect, it } from 'vitest';
import {
  FeatureEvaluationContext,
  FeatureKey,
  FeatureRolloutStage,
  getFeatureRolloutBadge,
  isAclActiveInstructor,
  isAclActiveMember,
  isFeatureEnabled,
  resolveFeatureStage,
} from './feature-flags';

function makeCtx(overrides: Partial<FeatureEvaluationContext> = {}): FeatureEvaluationContext {
  return {
    isSignedIn: false,
    isAdmin: false,
    isActiveInstructor: false,
    isActiveMember: false,
    isAllowlisted: false,
    ...overrides,
  };
}

describe('feature-flags', () => {
  it('defaults supportChat to Fishfood when no Firestore doc exists', () => {
    expect(resolveFeatureStage(FeatureKey.SupportChat, null)).toBe(FeatureRolloutStage.Fishfood);
    expect(resolveFeatureStage(FeatureKey.SupportChat, { flags: {} })).toBe(
      FeatureRolloutStage.Fishfood,
    );
  });

  it('enforces Off as a strict kill switch even for admins and allowlisted users', () => {
    const doc = { flags: { [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.Off } } };
    expect(
      isFeatureEnabled(
        FeatureKey.SupportChat,
        doc,
        makeCtx({ isSignedIn: true, isAdmin: true, isAllowlisted: true }),
      ),
    ).toBe(false);
  });

  it('grants Fishfood access only to admins and manually allowlisted emails', () => {
    const doc = { flags: { [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.Fishfood } } };
    expect(isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx({ isSignedIn: true, isAdmin: true }))).toBe(true);
    expect(isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx({ isSignedIn: true, isAllowlisted: true }))).toBe(true);
    expect(
      isFeatureEnabled(
        FeatureKey.SupportChat,
        doc,
        makeCtx({ isSignedIn: true, isActiveInstructor: true, isActiveMember: true }),
      ),
    ).toBe(false);
    expect(isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx())).toBe(false);
  });

  it('grants TrustedTesters access to admins, active instructors, and allowlisted emails', () => {
    const doc = {
      flags: { [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.TrustedTesters } },
    };
    expect(isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx({ isSignedIn: true, isAdmin: true }))).toBe(true);
    expect(
      isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx({ isSignedIn: true, isActiveInstructor: true })),
    ).toBe(true);
    expect(isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx({ isSignedIn: true, isAllowlisted: true }))).toBe(true);
    expect(isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx({ isSignedIn: true, isActiveMember: true }))).toBe(false);
    expect(isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx())).toBe(false);
  });

  it('grants ActiveMembers access to admins, active instructors, active members, and allowlisted emails', () => {
    const doc = {
      flags: { [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.ActiveMembers } },
    };
    expect(isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx({ isSignedIn: true, isActiveMember: true }))).toBe(true);
    expect(isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx({ isSignedIn: true, isAllowlisted: true }))).toBe(true);
    expect(isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx({ isSignedIn: true }))).toBe(false);
    expect(isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx())).toBe(false);
  });

  it('grants SignedIn access to all signed-in accounts but not signed-out visitors', () => {
    const doc = { flags: { [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.SignedIn } } };
    expect(isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx({ isSignedIn: true }))).toBe(true);
    expect(isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx())).toBe(false);
  });

  it('grants Public access to everyone including signed-out visitors', () => {
    const doc = { flags: { [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.Public } } };
    expect(isFeatureEnabled(FeatureKey.SupportChat, doc, makeCtx())).toBe(true);
  });

  it('evaluates ACL active member and active instructor cohorts accurately', () => {
    const today = '2026-12-04';
    expect(isAclActiveMember({ membershipExpires: 'life' }, today)).toBe(true);
    expect(isAclActiveMember({ membershipExpires: '2026-12-31' }, today)).toBe(true);
    expect(isAclActiveMember({ membershipExpires: '2026-11-01' }, today)).toBe(false);

    expect(
      isAclActiveInstructor(
        { membershipExpires: '2026-12-31', instructorLicenseExpires: '2027-01-01' },
        today,
      ),
    ).toBe(true);
    // Expired membership blocks active instructor status even with valid license
    expect(
      isAclActiveInstructor(
        { membershipExpires: '2026-01-01', instructorLicenseExpires: '2027-01-01' },
        today,
      ),
    ).toBe(false);
  });

  it('returns rollout badge labels for pre-public stages only', () => {
    expect(getFeatureRolloutBadge(FeatureRolloutStage.Fishfood)).toBe('Fishfood');
    expect(getFeatureRolloutBadge(FeatureRolloutStage.TrustedTesters)).toBe('Trusted Testers');
    expect(getFeatureRolloutBadge(FeatureRolloutStage.ActiveMembers)).toBe('Members Beta');
    expect(getFeatureRolloutBadge(FeatureRolloutStage.SignedIn)).toBe('Early Access');
    expect(getFeatureRolloutBadge(FeatureRolloutStage.Public)).toBeNull();
    expect(getFeatureRolloutBadge(FeatureRolloutStage.Off)).toBeNull();
  });

  it('auto-enables ClassCheckIn (and only ClassCheckIn) when hasLinkedClassCalendar is true unless stage is Off', () => {
    const fishfoodDoc = {
      flags: {
        [FeatureKey.ClassCheckIn]: { stage: FeatureRolloutStage.Fishfood },
        [FeatureKey.SupportChat]: { stage: FeatureRolloutStage.Fishfood },
      },
    };
    const linkedCtx = makeCtx({ isSignedIn: true, hasLinkedClassCalendar: true });

    expect(isFeatureEnabled(FeatureKey.ClassCheckIn, fishfoodDoc, linkedCtx)).toBe(true);
    expect(isFeatureEnabled(FeatureKey.SupportChat, fishfoodDoc, linkedCtx)).toBe(false);

    // Off remains a strict kill switch even with a linked class calendar
    const offDoc = {
      flags: { [FeatureKey.ClassCheckIn]: { stage: FeatureRolloutStage.Off } },
    };
    expect(isFeatureEnabled(FeatureKey.ClassCheckIn, offDoc, linkedCtx)).toBe(false);
  });
});
