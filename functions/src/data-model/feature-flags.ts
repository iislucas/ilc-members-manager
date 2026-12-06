/* feature-flags.ts
 *
 * Shared feature rollout flags domain model and pure evaluation helpers.
 *
 * Firestore layout (privacy-preserving split):
 *   - `/system/feature-flags` (public read, admin write; zero PII):
 *       Stores the rollout stage for each feature (`off` | `fishfood` |
 *       `trusted_testers` | `active_members` | `signed_in` | `public`).
 *   - `/system/feature-flags/allowlists/{email}` (read by that user or admin, admin write):
 *       Stores additional manually allowed emails per feature so testers can be
 *       enrolled without exposing email lists publicly.
 */

import { ACL } from './system';
import { normalizeEmail } from './email';

export const FEATURE_FLAGS_DOC_PATH = 'system/feature-flags';
export const FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION = 'allowlists';

export enum FeatureKey {
  SupportChat = 'supportChat',
  ClassCheckIn = 'classCheckIn',
}

export enum FeatureRolloutStage {
  Off = 'off',
  Fishfood = 'fishfood',
  TrustedTesters = 'trusted_testers',
  ActiveMembers = 'active_members',
  SignedIn = 'signed_in',
  Public = 'public',
}

export const ALL_FEATURE_ROLLOUT_STAGES: readonly FeatureRolloutStage[] = [
  FeatureRolloutStage.Off,
  FeatureRolloutStage.Fishfood,
  FeatureRolloutStage.TrustedTesters,
  FeatureRolloutStage.ActiveMembers,
  FeatureRolloutStage.SignedIn,
  FeatureRolloutStage.Public,
];

export interface FeatureFlagConfig {
  stage: FeatureRolloutStage;
  updatedAt?: string;
  updatedBy?: string;
}

export interface FeatureFlagsDoc {
  flags: Partial<Record<FeatureKey, FeatureFlagConfig>>;
  updatedAt?: string;
}

export interface FeatureFlagAllowlistEntry {
  email: string;
  features: FeatureKey[];
  updatedAt?: string;
  updatedBy?: string;
}

export interface FeatureDefinition {
  key: FeatureKey;
  label: string;
  description: string;
  defaultStage: FeatureRolloutStage;
  /**
   * When true, the feature has graduated out of "in testing" rollout: it is
   * hidden from the admin Settings -> Features testing panel and shows no
   * pre-public rollout/fishfood badge, while still honoring an explicit `Off`
   * kill switch in `/system/feature-flags`.
   */
  graduated?: boolean;
}

export const FEATURE_DEFINITIONS: readonly FeatureDefinition[] = [
  {
    key: FeatureKey.SupportChat,
    label: 'Support Inbox & In-App Chat',
    description:
      'Allows anyone to message the admin team via /support and lets admins manage conversations in /admin/support.',
    defaultStage: FeatureRolloutStage.Public,
  },
  {
    key: FeatureKey.ClassCheckIn,
    label: 'Class Check-In & Attendance',
    description:
      'Enables QR-code and location-aware class check-in for students (/check-in), standalone check-in PWAs, and attendance rosters for school owners and instructors. Whenever not Off, also automatically enabled for members whose primary school, primary instructor, managed school, or own instructor profile has a linked Google Class Calendar.',
    defaultStage: FeatureRolloutStage.Fishfood,
    graduated: true,
  },
];

export const FEATURE_ROLLOUT_STAGE_LABELS: Record<FeatureRolloutStage, string> = {
  [FeatureRolloutStage.Off]: 'Off',
  [FeatureRolloutStage.Fishfood]: 'Fishfood (Admins)',
  [FeatureRolloutStage.TrustedTesters]: 'Trusted Testers (Active Instructors)',
  [FeatureRolloutStage.ActiveMembers]: 'Active Members',
  [FeatureRolloutStage.SignedIn]: 'All Signed-In Users',
  [FeatureRolloutStage.Public]: 'Public (Everyone)',
};

export const FEATURE_ROLLOUT_STAGE_DESCRIPTIONS: Record<FeatureRolloutStage, string> = {
  [FeatureRolloutStage.Off]: 'Disabled for everyone (emergency kill switch).',
  [FeatureRolloutStage.Fishfood]: 'Admins only (+ any manually added emails below).',
  [FeatureRolloutStage.TrustedTesters]:
    'Admins and all active instructors (+ any manually added emails below).',
  [FeatureRolloutStage.ActiveMembers]:
    'Admins, active instructors, and all active members (+ any manually added emails below).',
  [FeatureRolloutStage.SignedIn]:
    'All signed-in portal accounts, including lapsed/guest accounts (signed-out visitors excluded).',
  [FeatureRolloutStage.Public]:
    'Available to everyone, including signed-out visitors.',
};

export interface FeatureEvaluationContext {
  isSignedIn: boolean;
  isAdmin: boolean;
  isActiveInstructor: boolean;
  isActiveMember: boolean;
  isAllowlisted: boolean;
  /**
   * For FeatureKey.ClassCheckIn: true when the signed-in user has a primary
   * school, primary instructor, managed school, or own instructor profile with
   * a linked Google Class Calendar. Ignored when stage is Off.
   */
  hasLinkedClassCalendar?: boolean;
}

export function getFeatureDefinition(key: FeatureKey): FeatureDefinition | undefined {
  return FEATURE_DEFINITIONS.find((d) => d.key === key);
}

export function resolveFeatureStage(
  key: FeatureKey,
  doc?: Partial<FeatureFlagsDoc> | null,
): FeatureRolloutStage {
  const configured = doc?.flags?.[key]?.stage;
  if (configured && ALL_FEATURE_ROLLOUT_STAGES.includes(configured)) {
    return configured;
  }
  return getFeatureDefinition(key)?.defaultStage ?? FeatureRolloutStage.Off;
}

/**
 * Pure rollout evaluation shared identically between the Angular client and
 * Cloud Functions.
 */
export function isFeatureEnabledForStage(
  stage: FeatureRolloutStage,
  ctx: FeatureEvaluationContext,
): boolean {
  switch (stage) {
    case FeatureRolloutStage.Off:
      return false;
    case FeatureRolloutStage.Public:
      return true;
    case FeatureRolloutStage.SignedIn:
      return ctx.isSignedIn || ctx.isAdmin || ctx.isAllowlisted;
    case FeatureRolloutStage.ActiveMembers:
      return ctx.isAdmin || ctx.isActiveInstructor || ctx.isActiveMember || ctx.isAllowlisted;
    case FeatureRolloutStage.TrustedTesters:
      return ctx.isAdmin || ctx.isActiveInstructor || ctx.isAllowlisted;
    case FeatureRolloutStage.Fishfood:
      return ctx.isAdmin || ctx.isAllowlisted;
    default:
      return false;
  }
}

/**
 * Feature-aware rollout evaluation shared identically between the Angular client
 * and Cloud Functions. Enforces `Off` as a strict kill switch and applies
 * feature-specific eligibility rules (such as linked Google Class Calendars for
 * `FeatureKey.ClassCheckIn`).
 */
export function isFeatureEnabledForKeyAndStage(
  key: FeatureKey,
  stage: FeatureRolloutStage,
  ctx: FeatureEvaluationContext,
): boolean {
  if (stage === FeatureRolloutStage.Off) {
    return false;
  }
  if (key === FeatureKey.ClassCheckIn && ctx.hasLinkedClassCalendar) {
    return true;
  }
  return isFeatureEnabledForStage(stage, ctx);
}

export function isFeatureEnabled(
  key: FeatureKey,
  doc: Partial<FeatureFlagsDoc> | null | undefined,
  ctx: FeatureEvaluationContext,
): boolean {
  return isFeatureEnabledForKeyAndStage(key, resolveFeatureStage(key, doc), ctx);
}

export type FeatureRolloutIcon = 'fishfood' | 'science';

/**
 * Returns a short badge label shown in the UI while a feature is in pre-public
 * rollout, or null once it is Public or Off.
 */
export function getFeatureRolloutBadge(stage: FeatureRolloutStage): string | null {
  switch (stage) {
    case FeatureRolloutStage.Fishfood:
      return 'Fishfood';
    case FeatureRolloutStage.TrustedTesters:
      return 'Trusted Testers';
    case FeatureRolloutStage.ActiveMembers:
      return 'Members Beta';
    case FeatureRolloutStage.SignedIn:
      return 'Early Access';
    case FeatureRolloutStage.Public:
    case FeatureRolloutStage.Off:
    default:
      return null;
  }
}

/**
 * Returns the compact icon name representing a pre-public rollout stage
 * (`fishfood` for Fishfood, `science` for Trusted Testers / Beta / Early Access),
 * or null once a feature is Public or Off.
 */
export function getFeatureRolloutIcon(stage: FeatureRolloutStage): FeatureRolloutIcon | null {
  switch (stage) {
    case FeatureRolloutStage.Fishfood:
      return 'fishfood';
    case FeatureRolloutStage.TrustedTesters:
    case FeatureRolloutStage.ActiveMembers:
    case FeatureRolloutStage.SignedIn:
      return 'science';
    case FeatureRolloutStage.Public:
    case FeatureRolloutStage.Off:
    default:
      return null;
  }
}

function isExpiryActive(expiry: string | undefined, today: string): boolean {
  const val = (expiry || '').trim().toLowerCase();
  if (!val) return false;
  if (val === 'life') return true;
  return val >= today;
}

/**
 * Evaluates active membership directly from an `/acl/{email}` record (used in
 * Cloud Functions without needing extra `/members` queries).
 */
export function isAclActiveMember(
  acl: Partial<ACL> | null | undefined,
  today: string = new Date().toISOString().slice(0, 10),
): boolean {
  if (!acl) return false;
  return isExpiryActive(acl.membershipExpires, today);
}

/**
 * Evaluates active instructor status directly from an `/acl/{email}` record
 * (requires both an active instructor license and an active membership, matching
 * `isActiveInstructor` in `member-status.ts`).
 */
export function isAclActiveInstructor(
  acl: Partial<ACL> | null | undefined,
  today: string = new Date().toISOString().slice(0, 10),
): boolean {
  if (!acl) return false;
  return (
    isExpiryActive(acl.instructorLicenseExpires, today) &&
    isExpiryActive(acl.membershipExpires, today)
  );
}

export function normalizeAllowlistEmail(email: string): string {
  return normalizeEmail(email);
}
