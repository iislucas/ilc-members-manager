/* member-merge.ts
 *
 * Shared pure domain logic for merging two Member records (a "keep" primary
 * record and a "remove" duplicate record). Used by both the Angular merge UI
 * (to preview conflicts, smart defaults, and resulting values) and the
 * `mergeMembers` Cloud Function (to deterministically compute the merged
 * member document on the server from authoritative Firestore snapshots).
 */

import {
  ApplicationLevel,
  InstructorLicenseType,
  MASTER_LEVEL_ORDER,
  MasterLevel,
  StudentLevel,
  applicationLevelLabel,
  applicationLevelRank,
  highestMasterLevel,
  masterLevelLabel,
  studentLevelLabel,
  studentLevelRank,
  toApplicationLevel,
  toStudentLevel,
} from './curriculum';
import { normalizeEmail, normalizeEmails } from './email';
import {
  Member,
  MemberSubscriptionItem,
  MembershipType,
  StripeSubscriptions,
  SubscriptionStatus,
} from './members';
import { VideoGrant, VideoGrantKind } from './vod';

/** Which source to take for a single mergeable field or field group. */
export enum MergeChoice {
  Keep = 'keep',
  Remove = 'remove',
  Combine = 'combine',
}

/** Explains why a field's default choice was selected. */
export enum MergeFieldReason {
  Equal = 'equal',
  OnlyKeep = 'only_keep',
  OnlyRemove = 'only_remove',
  HigherLevel = 'higher_level',
  LaterDate = 'later_date',
  EarlierDate = 'earlier_date',
  HigherStatus = 'higher_status',
  ActiveAccess = 'active_access',
  Combined = 'combined',
  DefaultKeep = 'default_keep',
}

/** Logical UI sections for grouping merged member fields. */
export enum MergeFieldSection {
  IdentityAndContact = 'Identity & Contact',
  MembershipAndLevels = 'Membership & Levels',
  InstructorAndProfile = 'Instructor & Public Profile',
  ClassVideoLibrary = 'Class Video Library',
  AdminAndBilling = 'Admin & Billing',
}

/** All individually resolvable fields / field groups in a Member merge. */
export enum MergeFieldKey {
  Name = 'name',
  MemberId = 'memberId',
  Phone = 'phone',
  Address = 'address',
  City = 'city',
  ZipCode = 'zipCode',
  CountyOrState = 'countyOrState',
  Country = 'country',
  Gender = 'gender',
  DateOfBirth = 'dateOfBirth',
  PrimaryInstructorId = 'primaryInstructorId',
  PrimarySchool = 'primarySchool',
  MembershipType = 'membershipType',
  FirstMembershipStarted = 'firstMembershipStarted',
  LastRenewalDate = 'lastRenewalDate',
  CurrentMembershipExpires = 'currentMembershipExpires',
  MembershipNextAutoRenewDate = 'membershipNextAutoRenewDate',
  MembershipSubscriptionId = 'membershipSubscriptionId',
  StudentLevel = 'studentLevel',
  ApplicationLevel = 'applicationLevel',
  MastersLevels = 'mastersLevels',
  InstructorId = 'instructorId',
  InstructorLicenseType = 'instructorLicenseType',
  InstructorLicenseRenewalDate = 'instructorLicenseRenewalDate',
  InstructorLicenseExpires = 'instructorLicenseExpires',
  InstructorLicenseNextAutoRenewDate = 'instructorLicenseNextAutoRenewDate',
  InstructorLicenseSubscriptionId = 'instructorLicenseSubscriptionId',
  PublicEmail = 'publicEmail',
  PublicPhone = 'publicPhone',
  PublicRegionOrCity = 'publicRegionOrCity',
  PublicCountyOrState = 'publicCountyOrState',
  InstructorWebsite = 'instructorWebsite',
  PublicClassGoogleCalendarId = 'publicClassGoogleCalendarId',
  PublicProfileImage = 'publicProfileImage',
  PublicCoverImage = 'publicCoverImage',
  PublicBioMarkdown = 'publicBioMarkdown',
  ClassVideoLibrarySubscription = 'classVideoLibrarySubscription',
  ClassVideoLibraryLastRenewalDate = 'classVideoLibraryLastRenewalDate',
  ClassVideoLibraryExpirationDate = 'classVideoLibraryExpirationDate',
  ClassVideoLibraryNextAutoRenewDate = 'classVideoLibraryNextAutoRenewDate',
  ClassVideoLibrarySubscriptionId = 'classVideoLibrarySubscriptionId',
  StripeCustomerId = 'stripeCustomerId',
  Notes = 'notes',
  ScheduledDeletionDate = 'scheduledDeletionDate',
}

export type MergeChoicesMap = Partial<Record<MergeFieldKey, MergeChoice>>;

/** Plan and display metadata for a single field in a member merge. */
export interface MergeFieldPlan {
  key: MergeFieldKey;
  label: string;
  section: MergeFieldSection;
  keepDisplay: string;
  removeDisplay: string;
  keepEmpty: boolean;
  removeEmpty: boolean;
  isEqual: boolean;
  /** True when both records have non-empty, differing values (needs clear visibility / choice). */
  isConflict: boolean;
  /** True when keep was empty and remove supplies the value automatically. */
  isAutoFilledFromRemove: boolean;
  /** True when MergeChoice.Combine is supported for this field (e.g. admin notes). */
  allowCombine: boolean;
  combinedDisplay?: string;
  defaultChoice: MergeChoice;
  reason: MergeFieldReason;
}

/** Complete deterministic preview of merging `remove` into `keep`. */
export interface MemberMergePlan {
  fields: MergeFieldPlan[];
  conflicts: MergeFieldPlan[];
  autoFilledFromRemove: MergeFieldPlan[];
  defaultChoices: Record<MergeFieldKey, MergeChoice>;
  mergedEmails: string[];
  defaultPrimaryEmail: string;
  emailsHaveDifferentPrimaries: boolean;
  mergedTags: string[];
  mergedGradingDocIds: string[];
}

/** Request payload for the admin-only `mergeMembers` Cloud Function. */
export interface MergeMembersRequest {
  keepMemberDocId: string;
  removeMemberDocId: string;
  choices?: MergeChoicesMap;
  primaryEmail?: string;
}

/** Summary statistics returned after a successful server-side member merge. */
export interface MergeMembersStats {
  videoGrantsTransferred: number;
  videoGrantsTotal: number;
  videoProgressTransferred: number;
  videoTimeRangesTransferred: number;
  gradingsTransferred: number;
  registrationsTransferred: number;
  ordersTransferred: number;
  globalOrdersUpdated: number;
  uploadsTransferred: number;
  notificationsTransferred: number;
  pushSubscriptionsTransferred: number;
  schoolsUpdated: number;
  eventsUpdated: number;
  videosUpdated: number;
  studentsReassigned: number;
}

/** Response payload from the `mergeMembers` Cloud Function. */
export interface MergeMembersResponse {
  success: boolean;
  keptMemberDocId: string;
  removedMemberDocId: string;
  mergedMember: Member;
  stats: MergeMembersStats;
}

const MEMBERSHIP_TYPE_RANK: Record<MembershipType, number> = {
  [MembershipType.Life]: 4,
  [MembershipType.Annual]: 3,
  [MembershipType.Inactive]: 2,
  [MembershipType.Deceased]: 1,
  [MembershipType.NotYetAMember]: 0,
};

const INSTRUCTOR_LICENSE_RANK: Record<InstructorLicenseType, number> = {
  [InstructorLicenseType.Life]: 2,
  [InstructorLicenseType.Annual]: 1,
  [InstructorLicenseType.None]: 0,
};

function trimStr(val: string | undefined | null): string {
  return (val ?? '').trim();
}

/**
 * Returns the deduplicated union of both members' normalized emails.
 * Keeps `keepEmails` first (so `keep`'s primary email stays primary by default),
 * or moves `preferredPrimaryEmail` to index 0 when it is in the union.
 */
export function mergeEmails(
  keepEmails: readonly string[] | undefined,
  removeEmails: readonly string[] | undefined,
  preferredPrimaryEmail?: string,
): string[] {
  const union = normalizeEmails([...(keepEmails ?? []), ...(removeEmails ?? [])]);
  const preferred = normalizeEmail(preferredPrimaryEmail);
  if (preferred && union.includes(preferred)) {
    return [preferred, ...union.filter((e) => e !== preferred)];
  }
  return union;
}

/**
 * Returns the deduplicated union of non-empty tags (case-insensitive dedupe,
 * preserving first seen casing with `keep`'s tags first).
 */
export function mergeTags(
  keepTags: readonly string[] | undefined,
  removeTags: readonly string[] | undefined,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of [...(keepTags ?? []), ...(removeTags ?? [])]) {
    const cleaned = (raw ?? '').trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(cleaned);
    }
  }
  return result;
}

/** Returns the deduplicated union of grading document IDs. */
export function mergeGradingDocIds(
  keepIds: readonly string[] | undefined,
  removeIds: readonly string[] | undefined,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of [...(keepIds ?? []), ...(removeIds ?? [])]) {
    const id = (raw ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/** Combines non-empty notes from both members with a clear provenance divider. */
export function buildCombinedNotes(keep: Member, remove: Member): string {
  const keepNotes = trimStr(keep.notes);
  const removeNotes = trimStr(remove.notes);
  if (!keepNotes) return removeNotes;
  if (!removeNotes) return keepNotes;
  if (keepNotes === removeNotes) return keepNotes;
  const sourceLabel = remove.memberId
    ? `(${remove.memberId}) ${remove.name || remove.docId}`
    : remove.name || remove.docId;
  return `${keepNotes}\n\n--- Merged from ${sourceLabel} ---\n${removeNotes}`;
}

/** Merges Stripe subscriptions maps, preferring active entries on key collision. */
export function mergeStripeSubscriptions(
  keepSubs: StripeSubscriptions | undefined,
  removeSubs: StripeSubscriptions | undefined,
): StripeSubscriptions {
  const merged: StripeSubscriptions = {};
  const addEntry = (id: string, item: MemberSubscriptionItem, isKeep: boolean) => {
    const existing = merged[id];
    if (!existing) {
      merged[id] = { ...item };
      return;
    }
    const existingActive =
      existing.status === SubscriptionStatus.Active ||
      existing.status === SubscriptionStatus.Trialing;
    const itemActive =
      item.status === SubscriptionStatus.Active ||
      item.status === SubscriptionStatus.Trialing;
    if (!existingActive && itemActive) {
      merged[id] = { ...item };
    } else if (isKeep) {
      merged[id] = { ...item };
    }
  };

  for (const [id, item] of Object.entries(keepSubs ?? {})) {
    addEntry(id, item, true);
  }
  for (const [id, item] of Object.entries(removeSubs ?? {})) {
    addEntry(id, item, false);
  }
  return merged;
}

/**
 * Picks the better VideoGrant when both members have a grant for the same videoId.
 * Permanent grants (no expiresAt) beat expiring grants; later expiry beats earlier;
 * paid Stripe purchases beat manual/admin grants on tie; otherwise keep wins.
 */
export function pickBetterVideoGrant(
  keepGrant: VideoGrant | undefined,
  removeGrant: VideoGrant,
  keepMemberDocId: string,
  mergedPrimaryEmail: string,
): VideoGrant {
  const normalizeGrant = (grant: VideoGrant): VideoGrant => ({
    ...grant,
    memberDocId: keepMemberDocId,
    memberEmail: mergedPrimaryEmail || grant.memberEmail,
  });

  if (!keepGrant) {
    return normalizeGrant(removeGrant);
  }

  const keepHasExpiry = Boolean(keepGrant.expiresAt);
  const removeHasExpiry = Boolean(removeGrant.expiresAt);

  // No expiry (permanent) beats any finite expiry
  if (!keepHasExpiry && removeHasExpiry) {
    return normalizeGrant(keepGrant);
  }
  if (keepHasExpiry && !removeHasExpiry) {
    return normalizeGrant(removeGrant);
  }

  // Both have expiry: later expiry wins
  if (keepHasExpiry && removeHasExpiry) {
    const keepTime = Date.parse(keepGrant.expiresAt!);
    const removeTime = Date.parse(removeGrant.expiresAt!);
    if (!Number.isNaN(removeTime) && (Number.isNaN(keepTime) || removeTime > keepTime)) {
      return normalizeGrant(removeGrant);
    }
    if (!Number.isNaN(keepTime) && (Number.isNaN(removeTime) || keepTime > removeTime)) {
      return normalizeGrant(keepGrant);
    }
  }

  // Tied on expiry: prefer StripePurchase over non-purchase grants
  if (
    removeGrant.grantKind === VideoGrantKind.StripePurchase &&
    keepGrant.grantKind !== VideoGrantKind.StripePurchase
  ) {
    return normalizeGrant(removeGrant);
  }

  return normalizeGrant(keepGrant);
}

function planStringField(
  key: MergeFieldKey,
  label: string,
  section: MergeFieldSection,
  keepRaw: string | undefined,
  removeRaw: string | undefined,
  opts?: {
    datePreference?: 'later' | 'earlier';
    allowCombine?: boolean;
    combinedDisplay?: string;
    preferEmpty?: boolean;
  },
): MergeFieldPlan {
  const keepVal = trimStr(keepRaw);
  const removeVal = trimStr(removeRaw);
  const keepEmpty = keepVal === '';
  const removeEmpty = removeVal === '';
  const isEqual = keepVal === removeVal;

  if (isEqual) {
    return {
      key,
      label,
      section,
      keepDisplay: keepVal,
      removeDisplay: removeVal,
      keepEmpty,
      removeEmpty,
      isEqual: true,
      isConflict: false,
      isAutoFilledFromRemove: false,
      allowCombine: false,
      defaultChoice: MergeChoice.Keep,
      reason: MergeFieldReason.Equal,
    };
  }

  // Special case: fields where empty means "active / not scheduled for deletion"
  if (opts?.preferEmpty) {
    if (keepEmpty && !removeEmpty) {
      return {
        key,
        label,
        section,
        keepDisplay: 'Not scheduled',
        removeDisplay: removeVal,
        keepEmpty: false,
        removeEmpty: false,
        isEqual: false,
        isConflict: true,
        isAutoFilledFromRemove: false,
        allowCombine: false,
        defaultChoice: MergeChoice.Keep,
        reason: MergeFieldReason.ActiveAccess,
      };
    }
    if (!keepEmpty && removeEmpty) {
      return {
        key,
        label,
        section,
        keepDisplay: keepVal,
        removeDisplay: 'Not scheduled',
        keepEmpty: false,
        removeEmpty: false,
        isEqual: false,
        isConflict: true,
        isAutoFilledFromRemove: false,
        allowCombine: false,
        defaultChoice: MergeChoice.Remove,
        reason: MergeFieldReason.ActiveAccess,
      };
    }
  }

  if (keepEmpty && !removeEmpty) {
    return {
      key,
      label,
      section,
      keepDisplay: '',
      removeDisplay: removeVal,
      keepEmpty: true,
      removeEmpty: false,
      isEqual: false,
      isConflict: false,
      isAutoFilledFromRemove: true,
      allowCombine: false,
      defaultChoice: MergeChoice.Remove,
      reason: MergeFieldReason.OnlyRemove,
    };
  }

  if (!keepEmpty && removeEmpty) {
    return {
      key,
      label,
      section,
      keepDisplay: keepVal,
      removeDisplay: '',
      keepEmpty: false,
      removeEmpty: true,
      isEqual: false,
      isConflict: false,
      isAutoFilledFromRemove: false,
      allowCombine: false,
      defaultChoice: MergeChoice.Keep,
      reason: MergeFieldReason.OnlyKeep,
    };
  }

  // Both non-empty and different → conflict!
  let defaultChoice = MergeChoice.Keep;
  let reason = MergeFieldReason.DefaultKeep;

  if (opts?.allowCombine) {
    defaultChoice = MergeChoice.Combine;
    reason = MergeFieldReason.Combined;
  } else if (opts?.datePreference === 'later') {
    defaultChoice = removeVal > keepVal ? MergeChoice.Remove : MergeChoice.Keep;
    reason = MergeFieldReason.LaterDate;
  } else if (opts?.datePreference === 'earlier') {
    defaultChoice = removeVal < keepVal ? MergeChoice.Remove : MergeChoice.Keep;
    reason = MergeFieldReason.EarlierDate;
  }

  return {
    key,
    label,
    section,
    keepDisplay: keepVal,
    removeDisplay: removeVal,
    keepEmpty: false,
    removeEmpty: false,
    isEqual: false,
    isConflict: true,
    isAutoFilledFromRemove: false,
    allowCombine: Boolean(opts?.allowCombine),
    combinedDisplay: opts?.combinedDisplay,
    defaultChoice,
    reason,
  };
}

function planStudentLevel(keep: Member, remove: Member): MergeFieldPlan {
  const keepLvl = toStudentLevel(keep.studentLevel);
  const removeLvl = toStudentLevel(remove.studentLevel);
  const keepRank = studentLevelRank(keepLvl);
  const removeRank = studentLevelRank(removeLvl);
  const keepEmpty = keepLvl === StudentLevel.None;
  const removeEmpty = removeLvl === StudentLevel.None;
  const keepDisplay = studentLevelLabel(keepLvl);
  const removeDisplay = studentLevelLabel(removeLvl);

  if (keepLvl === removeLvl) {
    return {
      key: MergeFieldKey.StudentLevel,
      label: 'Student Level',
      section: MergeFieldSection.MembershipAndLevels,
      keepDisplay,
      removeDisplay,
      keepEmpty,
      removeEmpty,
      isEqual: true,
      isConflict: false,
      isAutoFilledFromRemove: false,
      allowCombine: false,
      defaultChoice: MergeChoice.Keep,
      reason: MergeFieldReason.Equal,
    };
  }

  if (keepEmpty && !removeEmpty) {
    return {
      key: MergeFieldKey.StudentLevel,
      label: 'Student Level',
      section: MergeFieldSection.MembershipAndLevels,
      keepDisplay: '',
      removeDisplay,
      keepEmpty: true,
      removeEmpty: false,
      isEqual: false,
      isConflict: false,
      isAutoFilledFromRemove: true,
      allowCombine: false,
      defaultChoice: MergeChoice.Remove,
      reason: MergeFieldReason.OnlyRemove,
    };
  }

  if (!keepEmpty && removeEmpty) {
    return {
      key: MergeFieldKey.StudentLevel,
      label: 'Student Level',
      section: MergeFieldSection.MembershipAndLevels,
      keepDisplay,
      removeDisplay: '',
      keepEmpty: false,
      removeEmpty: true,
      isEqual: false,
      isConflict: false,
      isAutoFilledFromRemove: false,
      allowCombine: false,
      defaultChoice: MergeChoice.Keep,
      reason: MergeFieldReason.OnlyKeep,
    };
  }

  return {
    key: MergeFieldKey.StudentLevel,
    label: 'Student Level',
    section: MergeFieldSection.MembershipAndLevels,
    keepDisplay,
    removeDisplay,
    keepEmpty: false,
    removeEmpty: false,
    isEqual: false,
    isConflict: true,
    isAutoFilledFromRemove: false,
    allowCombine: false,
    defaultChoice: removeRank > keepRank ? MergeChoice.Remove : MergeChoice.Keep,
    reason: MergeFieldReason.HigherLevel,
  };
}

function planApplicationLevel(keep: Member, remove: Member): MergeFieldPlan {
  const keepLvl = toApplicationLevel(keep.applicationLevel);
  const removeLvl = toApplicationLevel(remove.applicationLevel);
  const keepRank = applicationLevelRank(keepLvl);
  const removeRank = applicationLevelRank(removeLvl);
  const keepEmpty = keepLvl === ApplicationLevel.None;
  const removeEmpty = removeLvl === ApplicationLevel.None;
  const keepDisplay = applicationLevelLabel(keepLvl);
  const removeDisplay = applicationLevelLabel(removeLvl);

  if (keepLvl === removeLvl) {
    return {
      key: MergeFieldKey.ApplicationLevel,
      label: 'Application Level',
      section: MergeFieldSection.MembershipAndLevels,
      keepDisplay,
      removeDisplay,
      keepEmpty,
      removeEmpty,
      isEqual: true,
      isConflict: false,
      isAutoFilledFromRemove: false,
      allowCombine: false,
      defaultChoice: MergeChoice.Keep,
      reason: MergeFieldReason.Equal,
    };
  }

  if (keepEmpty && !removeEmpty) {
    return {
      key: MergeFieldKey.ApplicationLevel,
      label: 'Application Level',
      section: MergeFieldSection.MembershipAndLevels,
      keepDisplay: '',
      removeDisplay,
      keepEmpty: true,
      removeEmpty: false,
      isEqual: false,
      isConflict: false,
      isAutoFilledFromRemove: true,
      allowCombine: false,
      defaultChoice: MergeChoice.Remove,
      reason: MergeFieldReason.OnlyRemove,
    };
  }

  if (!keepEmpty && removeEmpty) {
    return {
      key: MergeFieldKey.ApplicationLevel,
      label: 'Application Level',
      section: MergeFieldSection.MembershipAndLevels,
      keepDisplay,
      removeDisplay: '',
      keepEmpty: false,
      removeEmpty: true,
      isEqual: false,
      isConflict: false,
      isAutoFilledFromRemove: false,
      allowCombine: false,
      defaultChoice: MergeChoice.Keep,
      reason: MergeFieldReason.OnlyKeep,
    };
  }

  return {
    key: MergeFieldKey.ApplicationLevel,
    label: 'Application Level',
    section: MergeFieldSection.MembershipAndLevels,
    keepDisplay,
    removeDisplay,
    keepEmpty: false,
    removeEmpty: false,
    isEqual: false,
    isConflict: true,
    isAutoFilledFromRemove: false,
    allowCombine: false,
    defaultChoice: removeRank > keepRank ? MergeChoice.Remove : MergeChoice.Keep,
    reason: MergeFieldReason.HigherLevel,
  };
}

function planMastersLevel(keep: Member, remove: Member): MergeFieldPlan {
  const keepMaster = highestMasterLevel(keep.mastersLevels);
  const removeMaster = highestMasterLevel(remove.mastersLevels);
  const keepRank = keepMaster ? MASTER_LEVEL_ORDER.indexOf(keepMaster) : -1;
  const removeRank = removeMaster ? MASTER_LEVEL_ORDER.indexOf(removeMaster) : -1;
  const keepEmpty = !keepMaster;
  const removeEmpty = !removeMaster;
  const keepDisplay = keepMaster ? masterLevelLabel(keepMaster) : '';
  const removeDisplay = removeMaster ? masterLevelLabel(removeMaster) : '';

  if (keepMaster === removeMaster) {
    return {
      key: MergeFieldKey.MastersLevels,
      label: 'Master Level',
      section: MergeFieldSection.MembershipAndLevels,
      keepDisplay,
      removeDisplay,
      keepEmpty,
      removeEmpty,
      isEqual: true,
      isConflict: false,
      isAutoFilledFromRemove: false,
      allowCombine: false,
      defaultChoice: MergeChoice.Keep,
      reason: MergeFieldReason.Equal,
    };
  }

  if (keepEmpty && !removeEmpty) {
    return {
      key: MergeFieldKey.MastersLevels,
      label: 'Master Level',
      section: MergeFieldSection.MembershipAndLevels,
      keepDisplay: '',
      removeDisplay,
      keepEmpty: true,
      removeEmpty: false,
      isEqual: false,
      isConflict: false,
      isAutoFilledFromRemove: true,
      allowCombine: false,
      defaultChoice: MergeChoice.Remove,
      reason: MergeFieldReason.OnlyRemove,
    };
  }

  if (!keepEmpty && removeEmpty) {
    return {
      key: MergeFieldKey.MastersLevels,
      label: 'Master Level',
      section: MergeFieldSection.MembershipAndLevels,
      keepDisplay,
      removeDisplay: '',
      keepEmpty: false,
      removeEmpty: true,
      isEqual: false,
      isConflict: false,
      isAutoFilledFromRemove: false,
      allowCombine: false,
      defaultChoice: MergeChoice.Keep,
      reason: MergeFieldReason.OnlyKeep,
    };
  }

  return {
    key: MergeFieldKey.MastersLevels,
    label: 'Master Level',
    section: MergeFieldSection.MembershipAndLevels,
    keepDisplay,
    removeDisplay,
    keepEmpty: false,
    removeEmpty: false,
    isEqual: false,
    isConflict: true,
    isAutoFilledFromRemove: false,
    allowCombine: false,
    defaultChoice: removeRank > keepRank ? MergeChoice.Remove : MergeChoice.Keep,
    reason: MergeFieldReason.HigherLevel,
  };
}

function planMembershipType(keep: Member, remove: Member): MergeFieldPlan {
  const keepType = keep.membershipType || MembershipType.NotYetAMember;
  const removeType = remove.membershipType || MembershipType.NotYetAMember;
  const keepRank = MEMBERSHIP_TYPE_RANK[keepType] ?? 0;
  const removeRank = MEMBERSHIP_TYPE_RANK[removeType] ?? 0;

  if (keepType === removeType) {
    return {
      key: MergeFieldKey.MembershipType,
      label: 'Membership Type',
      section: MergeFieldSection.MembershipAndLevels,
      keepDisplay: keepType,
      removeDisplay: removeType,
      keepEmpty: keepType === MembershipType.NotYetAMember,
      removeEmpty: removeType === MembershipType.NotYetAMember,
      isEqual: true,
      isConflict: false,
      isAutoFilledFromRemove: false,
      allowCombine: false,
      defaultChoice: MergeChoice.Keep,
      reason: MergeFieldReason.Equal,
    };
  }

  const keepIsPlaceholder = keepType === MembershipType.NotYetAMember;
  const removeIsPlaceholder = removeType === MembershipType.NotYetAMember;

  if (keepIsPlaceholder && !removeIsPlaceholder) {
    return {
      key: MergeFieldKey.MembershipType,
      label: 'Membership Type',
      section: MergeFieldSection.MembershipAndLevels,
      keepDisplay: keepType,
      removeDisplay: removeType,
      keepEmpty: true,
      removeEmpty: false,
      isEqual: false,
      isConflict: false,
      isAutoFilledFromRemove: true,
      allowCombine: false,
      defaultChoice: MergeChoice.Remove,
      reason: MergeFieldReason.HigherStatus,
    };
  }

  if (!keepIsPlaceholder && removeIsPlaceholder) {
    return {
      key: MergeFieldKey.MembershipType,
      label: 'Membership Type',
      section: MergeFieldSection.MembershipAndLevels,
      keepDisplay: keepType,
      removeDisplay: removeType,
      keepEmpty: false,
      removeEmpty: true,
      isEqual: false,
      isConflict: false,
      isAutoFilledFromRemove: false,
      allowCombine: false,
      defaultChoice: MergeChoice.Keep,
      reason: MergeFieldReason.HigherStatus,
    };
  }

  return {
    key: MergeFieldKey.MembershipType,
    label: 'Membership Type',
    section: MergeFieldSection.MembershipAndLevels,
    keepDisplay: keepType,
    removeDisplay: removeType,
    keepEmpty: false,
    removeEmpty: false,
    isEqual: false,
    isConflict: true,
    isAutoFilledFromRemove: false,
    allowCombine: false,
    defaultChoice: removeRank > keepRank ? MergeChoice.Remove : MergeChoice.Keep,
    reason: MergeFieldReason.HigherStatus,
  };
}

function planInstructorLicenseType(keep: Member, remove: Member): MergeFieldPlan {
  const keepType = keep.instructorLicenseType || InstructorLicenseType.None;
  const removeType = remove.instructorLicenseType || InstructorLicenseType.None;
  const keepEmpty = keepType === InstructorLicenseType.None;
  const removeEmpty = removeType === InstructorLicenseType.None;
  const keepRank = INSTRUCTOR_LICENSE_RANK[keepType] ?? 0;
  const removeRank = INSTRUCTOR_LICENSE_RANK[removeType] ?? 0;

  if (keepType === removeType) {
    return {
      key: MergeFieldKey.InstructorLicenseType,
      label: 'Instructor License Type',
      section: MergeFieldSection.InstructorAndProfile,
      keepDisplay: keepEmpty ? '' : keepType,
      removeDisplay: removeEmpty ? '' : removeType,
      keepEmpty,
      removeEmpty,
      isEqual: true,
      isConflict: false,
      isAutoFilledFromRemove: false,
      allowCombine: false,
      defaultChoice: MergeChoice.Keep,
      reason: MergeFieldReason.Equal,
    };
  }

  if (keepEmpty && !removeEmpty) {
    return {
      key: MergeFieldKey.InstructorLicenseType,
      label: 'Instructor License Type',
      section: MergeFieldSection.InstructorAndProfile,
      keepDisplay: '',
      removeDisplay: removeType,
      keepEmpty: true,
      removeEmpty: false,
      isEqual: false,
      isConflict: false,
      isAutoFilledFromRemove: true,
      allowCombine: false,
      defaultChoice: MergeChoice.Remove,
      reason: MergeFieldReason.OnlyRemove,
    };
  }

  if (!keepEmpty && removeEmpty) {
    return {
      key: MergeFieldKey.InstructorLicenseType,
      label: 'Instructor License Type',
      section: MergeFieldSection.InstructorAndProfile,
      keepDisplay: keepType,
      removeDisplay: '',
      keepEmpty: false,
      removeEmpty: true,
      isEqual: false,
      isConflict: false,
      isAutoFilledFromRemove: false,
      allowCombine: false,
      defaultChoice: MergeChoice.Keep,
      reason: MergeFieldReason.OnlyKeep,
    };
  }

  return {
    key: MergeFieldKey.InstructorLicenseType,
    label: 'Instructor License Type',
    section: MergeFieldSection.InstructorAndProfile,
    keepDisplay: keepType,
    removeDisplay: removeType,
    keepEmpty: false,
    removeEmpty: false,
    isEqual: false,
    isConflict: true,
    isAutoFilledFromRemove: false,
    allowCombine: false,
    defaultChoice: removeRank > keepRank ? MergeChoice.Remove : MergeChoice.Keep,
    reason: MergeFieldReason.HigherStatus,
  };
}

function planClassVideoSubscription(keep: Member, remove: Member): MergeFieldPlan {
  const keepSub = Boolean(keep.classVideoLibrarySubscription);
  const removeSub = Boolean(remove.classVideoLibrarySubscription);

  if (keepSub === removeSub) {
    return {
      key: MergeFieldKey.ClassVideoLibrarySubscription,
      label: 'Class Video Library Access',
      section: MergeFieldSection.ClassVideoLibrary,
      keepDisplay: keepSub ? 'Active' : 'No',
      removeDisplay: removeSub ? 'Active' : 'No',
      keepEmpty: !keepSub,
      removeEmpty: !removeSub,
      isEqual: true,
      isConflict: false,
      isAutoFilledFromRemove: false,
      allowCombine: false,
      defaultChoice: MergeChoice.Keep,
      reason: MergeFieldReason.Equal,
    };
  }

  if (!keepSub && removeSub) {
    return {
      key: MergeFieldKey.ClassVideoLibrarySubscription,
      label: 'Class Video Library Access',
      section: MergeFieldSection.ClassVideoLibrary,
      keepDisplay: 'No',
      removeDisplay: 'Active',
      keepEmpty: true,
      removeEmpty: false,
      isEqual: false,
      isConflict: false,
      isAutoFilledFromRemove: true,
      allowCombine: false,
      defaultChoice: MergeChoice.Remove,
      reason: MergeFieldReason.ActiveAccess,
    };
  }

  return {
    key: MergeFieldKey.ClassVideoLibrarySubscription,
    label: 'Class Video Library Access',
    section: MergeFieldSection.ClassVideoLibrary,
    keepDisplay: 'Active',
    removeDisplay: 'No',
    keepEmpty: false,
    removeEmpty: true,
    isEqual: false,
    isConflict: false,
    isAutoFilledFromRemove: false,
    allowCombine: false,
    defaultChoice: MergeChoice.Keep,
    reason: MergeFieldReason.ActiveAccess,
  };
}

function planClassVideoExpiration(keep: Member, remove: Member): MergeFieldPlan {
  const keepSub = Boolean(keep.classVideoLibrarySubscription);
  const removeSub = Boolean(remove.classVideoLibrarySubscription);
  const keepVal = trimStr(keep.classVideoLibraryExpirationDate);
  const removeVal = trimStr(remove.classVideoLibraryExpirationDate);

  // If both have active class video library subscriptions, empty means "never expires"
  if (keepSub && removeSub) {
    if (keepVal === removeVal) {
      return {
        key: MergeFieldKey.ClassVideoLibraryExpirationDate,
        label: 'Class Video Library Expires',
        section: MergeFieldSection.ClassVideoLibrary,
        keepDisplay: keepVal || 'Never expires',
        removeDisplay: removeVal || 'Never expires',
        keepEmpty: false,
        removeEmpty: false,
        isEqual: true,
        isConflict: false,
        isAutoFilledFromRemove: false,
        allowCombine: false,
        defaultChoice: MergeChoice.Keep,
        reason: MergeFieldReason.Equal,
      };
    }
    const defaultChoice =
      keepVal === ''
        ? MergeChoice.Keep
        : removeVal === ''
          ? MergeChoice.Remove
          : removeVal > keepVal
            ? MergeChoice.Remove
            : MergeChoice.Keep;
    return {
      key: MergeFieldKey.ClassVideoLibraryExpirationDate,
      label: 'Class Video Library Expires',
      section: MergeFieldSection.ClassVideoLibrary,
      keepDisplay: keepVal || 'Never expires',
      removeDisplay: removeVal || 'Never expires',
      keepEmpty: false,
      removeEmpty: false,
      isEqual: false,
      isConflict: true,
      isAutoFilledFromRemove: false,
      allowCombine: false,
      defaultChoice,
      reason: MergeFieldReason.LaterDate,
    };
  }

  // Otherwise fall back to standard date planning (non-empty wins, later date wins)
  return planStringField(
    MergeFieldKey.ClassVideoLibraryExpirationDate,
    'Class Video Library Expires',
    MergeFieldSection.ClassVideoLibrary,
    keepVal,
    removeVal,
    { datePreference: 'later' },
  );
}

/**
 * Computes the full merge plan between `keep` and `remove`, including all
 * conflicts, auto-filled fields, smart defaults, and unioned collections.
 */
export function computeMemberMergePlan(keep: Member, remove: Member): MemberMergePlan {
  const fields: MergeFieldPlan[] = [
    // Identity & Contact
    planStringField(MergeFieldKey.Name, 'Name', MergeFieldSection.IdentityAndContact, keep.name, remove.name),
    planStringField(MergeFieldKey.MemberId, 'Member ID', MergeFieldSection.IdentityAndContact, keep.memberId, remove.memberId),
    planStringField(MergeFieldKey.Phone, 'Phone', MergeFieldSection.IdentityAndContact, keep.phone, remove.phone),
    planStringField(MergeFieldKey.Address, 'Address', MergeFieldSection.IdentityAndContact, keep.address, remove.address),
    planStringField(MergeFieldKey.City, 'City', MergeFieldSection.IdentityAndContact, keep.city, remove.city),
    planStringField(MergeFieldKey.ZipCode, 'Zip Code', MergeFieldSection.IdentityAndContact, keep.zipCode, remove.zipCode),
    planStringField(MergeFieldKey.CountyOrState, 'County / State', MergeFieldSection.IdentityAndContact, keep.countyOrState, remove.countyOrState),
    planStringField(MergeFieldKey.Country, 'Country', MergeFieldSection.IdentityAndContact, keep.country, remove.country),
    planStringField(MergeFieldKey.Gender, 'Gender', MergeFieldSection.IdentityAndContact, keep.gender, remove.gender),
    planStringField(MergeFieldKey.DateOfBirth, 'Date of Birth', MergeFieldSection.IdentityAndContact, keep.dateOfBirth, remove.dateOfBirth),

    // Membership & Levels
    planStudentLevel(keep, remove),
    planApplicationLevel(keep, remove),
    planMastersLevel(keep, remove),
    planMembershipType(keep, remove),
    planStringField(
      MergeFieldKey.FirstMembershipStarted,
      'First Membership Started',
      MergeFieldSection.MembershipAndLevels,
      keep.firstMembershipStarted,
      remove.firstMembershipStarted,
      { datePreference: 'earlier' },
    ),
    planStringField(
      MergeFieldKey.LastRenewalDate,
      'Last Membership Renewal',
      MergeFieldSection.MembershipAndLevels,
      keep.lastRenewalDate,
      remove.lastRenewalDate,
      { datePreference: 'later' },
    ),
    planStringField(
      MergeFieldKey.CurrentMembershipExpires,
      'Membership Expires',
      MergeFieldSection.MembershipAndLevels,
      keep.currentMembershipExpires,
      remove.currentMembershipExpires,
      { datePreference: 'later' },
    ),
    planStringField(
      MergeFieldKey.MembershipNextAutoRenewDate,
      'Membership Next Auto-Renew',
      MergeFieldSection.MembershipAndLevels,
      keep.membershipNextAutoRenewDate,
      remove.membershipNextAutoRenewDate,
      { datePreference: 'later' },
    ),
    planStringField(
      MergeFieldKey.MembershipSubscriptionId,
      'Membership Subscription ID',
      MergeFieldSection.MembershipAndLevels,
      keep.membershipSubscriptionId,
      remove.membershipSubscriptionId,
    ),
    planStringField(
      MergeFieldKey.PrimaryInstructorId,
      'Primary Instructor ID',
      MergeFieldSection.MembershipAndLevels,
      keep.primaryInstructorId,
      remove.primaryInstructorId,
    ),
    planStringField(
      MergeFieldKey.PrimarySchool,
      'Primary School',
      MergeFieldSection.MembershipAndLevels,
      keep.primarySchoolId,
      remove.primarySchoolId,
    ),

    // Instructor & Public Profile
    planStringField(MergeFieldKey.InstructorId, 'Instructor ID', MergeFieldSection.InstructorAndProfile, keep.instructorId, remove.instructorId),
    planInstructorLicenseType(keep, remove),
    planStringField(
      MergeFieldKey.InstructorLicenseRenewalDate,
      'Instructor License Renewal',
      MergeFieldSection.InstructorAndProfile,
      keep.instructorLicenseRenewalDate,
      remove.instructorLicenseRenewalDate,
      { datePreference: 'later' },
    ),
    planStringField(
      MergeFieldKey.InstructorLicenseExpires,
      'Instructor License Expires',
      MergeFieldSection.InstructorAndProfile,
      keep.instructorLicenseExpires,
      remove.instructorLicenseExpires,
      { datePreference: 'later' },
    ),
    planStringField(
      MergeFieldKey.InstructorLicenseNextAutoRenewDate,
      'Instructor License Next Auto-Renew',
      MergeFieldSection.InstructorAndProfile,
      keep.instructorLicenseNextAutoRenewDate,
      remove.instructorLicenseNextAutoRenewDate,
      { datePreference: 'later' },
    ),
    planStringField(
      MergeFieldKey.InstructorLicenseSubscriptionId,
      'Instructor License Subscription ID',
      MergeFieldSection.InstructorAndProfile,
      keep.instructorLicenseSubscriptionId,
      remove.instructorLicenseSubscriptionId,
    ),
    planStringField(MergeFieldKey.PublicEmail, 'Public Email', MergeFieldSection.InstructorAndProfile, keep.publicEmail, remove.publicEmail),
    planStringField(MergeFieldKey.PublicPhone, 'Public Phone', MergeFieldSection.InstructorAndProfile, keep.publicPhone, remove.publicPhone),
    planStringField(MergeFieldKey.PublicRegionOrCity, 'Public Region / City', MergeFieldSection.InstructorAndProfile, keep.publicRegionOrCity, remove.publicRegionOrCity),
    planStringField(MergeFieldKey.PublicCountyOrState, 'Public County / State', MergeFieldSection.InstructorAndProfile, keep.publicCountyOrState, remove.publicCountyOrState),
    planStringField(MergeFieldKey.InstructorWebsite, 'Instructor Website', MergeFieldSection.InstructorAndProfile, keep.instructorWebsite, remove.instructorWebsite),
    planStringField(
      MergeFieldKey.PublicClassGoogleCalendarId,
      'Public Class Calendar ID',
      MergeFieldSection.InstructorAndProfile,
      keep.publicClassGoogleCalendarId,
      remove.publicClassGoogleCalendarId,
    ),
    planStringField(
      MergeFieldKey.PublicProfileImage,
      'Public Profile Picture',
      MergeFieldSection.InstructorAndProfile,
      keep.publicProfileImageUrl ? 'Uploaded image' : '',
      remove.publicProfileImageUrl ? 'Uploaded image' : '',
    ),
    planStringField(
      MergeFieldKey.PublicCoverImage,
      'Public Cover Image',
      MergeFieldSection.InstructorAndProfile,
      keep.publicCoverImageUrl ? 'Uploaded image' : '',
      remove.publicCoverImageUrl ? 'Uploaded image' : '',
    ),
    planStringField(
      MergeFieldKey.PublicBioMarkdown,
      'Public Bio',
      MergeFieldSection.InstructorAndProfile,
      keep.publicBioMarkdown,
      remove.publicBioMarkdown,
    ),

    // Class Video Library
    planClassVideoSubscription(keep, remove),
    planStringField(
      MergeFieldKey.ClassVideoLibraryLastRenewalDate,
      'Class Video Library Last Renewal',
      MergeFieldSection.ClassVideoLibrary,
      keep.classVideoLibraryLastRenewalDate,
      remove.classVideoLibraryLastRenewalDate,
      { datePreference: 'later' },
    ),
    planClassVideoExpiration(keep, remove),
    planStringField(
      MergeFieldKey.ClassVideoLibraryNextAutoRenewDate,
      'Class Video Library Next Auto-Renew',
      MergeFieldSection.ClassVideoLibrary,
      keep.classVideoLibraryNextAutoRenewDate,
      remove.classVideoLibraryNextAutoRenewDate,
      { datePreference: 'later' },
    ),
    planStringField(
      MergeFieldKey.ClassVideoLibrarySubscriptionId,
      'Class Video Library Subscription ID',
      MergeFieldSection.ClassVideoLibrary,
      keep.classVideoLibrarySubscriptionId,
      remove.classVideoLibrarySubscriptionId,
    ),

    // Admin & Billing
    planStringField(
      MergeFieldKey.StripeCustomerId,
      'Stripe Customer ID',
      MergeFieldSection.AdminAndBilling,
      keep.stripeCustomerId,
      remove.stripeCustomerId,
    ),
    planStringField(
      MergeFieldKey.Notes,
      'Internal Admin Notes',
      MergeFieldSection.AdminAndBilling,
      keep.notes,
      remove.notes,
      {
        allowCombine: true,
        combinedDisplay: buildCombinedNotes(keep, remove),
      },
    ),
    planStringField(
      MergeFieldKey.ScheduledDeletionDate,
      'Scheduled Deletion',
      MergeFieldSection.AdminAndBilling,
      keep.scheduledDeletionDate,
      remove.scheduledDeletionDate,
      { preferEmpty: true },
    ),
  ];

  // Fix up PublicProfileImage / PublicCoverImage conflict detection when BOTH have different URLs
  for (const field of fields) {
    if (field.key === MergeFieldKey.PublicProfileImage) {
      const kUrl = trimStr(keep.publicProfileImageUrl);
      const rUrl = trimStr(remove.publicProfileImageUrl);
      if (kUrl && rUrl && kUrl !== rUrl) {
        field.isEqual = false;
        field.isConflict = true;
        field.keepDisplay = 'Keep member photo';
        field.removeDisplay = 'Removed member photo';
        field.defaultChoice = MergeChoice.Keep;
        field.reason = MergeFieldReason.DefaultKeep;
      }
    } else if (field.key === MergeFieldKey.PublicCoverImage) {
      const kUrl = trimStr(keep.publicCoverImageUrl);
      const rUrl = trimStr(remove.publicCoverImageUrl);
      if (kUrl && rUrl && kUrl !== rUrl) {
        field.isEqual = false;
        field.isConflict = true;
        field.keepDisplay = 'Keep member cover';
        field.removeDisplay = 'Removed member cover';
        field.defaultChoice = MergeChoice.Keep;
        field.reason = MergeFieldReason.DefaultKeep;
      }
    }
  }

  const defaultChoices = {} as Record<MergeFieldKey, MergeChoice>;
  for (const field of fields) {
    defaultChoices[field.key] = field.defaultChoice;
  }

  const keepEmails = normalizeEmails(keep.emails);
  const removeEmails = normalizeEmails(remove.emails);
  const mergedEmails = mergeEmails(keepEmails, removeEmails);
  const defaultPrimaryEmail = mergedEmails[0] ?? '';
  const emailsHaveDifferentPrimaries =
    keepEmails.length > 0 &&
    removeEmails.length > 0 &&
    keepEmails[0] !== removeEmails[0];

  return {
    fields,
    conflicts: fields.filter((f) => f.isConflict),
    autoFilledFromRemove: fields.filter((f) => f.isAutoFilledFromRemove),
    defaultChoices,
    mergedEmails,
    defaultPrimaryEmail,
    emailsHaveDifferentPrimaries,
    mergedTags: mergeTags(keep.tags, remove.tags),
    mergedGradingDocIds: mergeGradingDocIds(keep.gradingDocIds, remove.gradingDocIds),
  };
}

/**
 * Deterministically builds the merged Member document from `keep`, `remove`,
 * optional explicit `choices` (falling back to smart defaults from
 * `computeMemberMergePlan`), and optional `primaryEmail`.
 */
export function applyMemberMergeChoices(
  keep: Member,
  remove: Member,
  choices: MergeChoicesMap = {},
  primaryEmail?: string,
): Member {
  const plan = computeMemberMergePlan(keep, remove);

  const pickChoice = (key: MergeFieldKey): MergeChoice =>
    choices[key] ?? plan.defaultChoices[key] ?? MergeChoice.Keep;

  const pickValue = <T>(key: MergeFieldKey, keepVal: T, removeVal: T): T =>
    pickChoice(key) === MergeChoice.Remove ? removeVal : keepVal;

  const notesChoice = pickChoice(MergeFieldKey.Notes);
  let mergedNotes: string;
  if (notesChoice === MergeChoice.Combine) {
    mergedNotes = buildCombinedNotes(keep, remove);
  } else if (notesChoice === MergeChoice.Remove) {
    mergedNotes = remove.notes;
  } else {
    mergedNotes = keep.notes;
  }

  const primarySchoolFromRemove = pickChoice(MergeFieldKey.PrimarySchool) === MergeChoice.Remove;
  const profileImgFromRemove = pickChoice(MergeFieldKey.PublicProfileImage) === MergeChoice.Remove;
  const coverImgFromRemove = pickChoice(MergeFieldKey.PublicCoverImage) === MergeChoice.Remove;

  const keepMaster = highestMasterLevel(keep.mastersLevels);
  const removeMaster = highestMasterLevel(remove.mastersLevels);
  const chosenMaster: MasterLevel | '' = pickValue(
    MergeFieldKey.MastersLevels,
    keepMaster,
    removeMaster,
  );

  const mergedEmails = mergeEmails(keep.emails, remove.emails, primaryEmail);

  const mergedNotificationSettings = {
    pushEnabled: {
      ...(remove.notificationSettings?.pushEnabled ?? {}),
      ...(keep.notificationSettings?.pushEnabled ?? {}),
    },
    homeEnabled: {
      ...(remove.notificationSettings?.homeEnabled ?? {}),
      ...(keep.notificationSettings?.homeEnabled ?? {}),
    },
  };

  return {
    ...keep,
    docId: keep.docId,
    isAdmin: Boolean(keep.isAdmin || remove.isAdmin),
    name: pickValue(MergeFieldKey.Name, keep.name, remove.name),
    memberId: pickValue(MergeFieldKey.MemberId, keep.memberId, remove.memberId).trim().toUpperCase(),
    phone: pickValue(MergeFieldKey.Phone, keep.phone, remove.phone),
    address: pickValue(MergeFieldKey.Address, keep.address, remove.address),
    city: pickValue(MergeFieldKey.City, keep.city, remove.city),
    zipCode: pickValue(MergeFieldKey.ZipCode, keep.zipCode, remove.zipCode),
    countyOrState: pickValue(MergeFieldKey.CountyOrState, keep.countyOrState, remove.countyOrState),
    country: pickValue(MergeFieldKey.Country, keep.country, remove.country),
    gender: pickValue(MergeFieldKey.Gender, keep.gender, remove.gender),
    dateOfBirth: pickValue(MergeFieldKey.DateOfBirth, keep.dateOfBirth, remove.dateOfBirth),
    emails: mergedEmails,

    primaryInstructorId: pickValue(
      MergeFieldKey.PrimaryInstructorId,
      keep.primaryInstructorId,
      remove.primaryInstructorId,
    ).trim(),
    primarySchoolId: primarySchoolFromRemove ? remove.primarySchoolId : keep.primarySchoolId,
    primarySchoolDocId: primarySchoolFromRemove ? remove.primarySchoolDocId : keep.primarySchoolDocId,

    membershipType: pickValue(MergeFieldKey.MembershipType, keep.membershipType, remove.membershipType),
    firstMembershipStarted: pickValue(
      MergeFieldKey.FirstMembershipStarted,
      keep.firstMembershipStarted,
      remove.firstMembershipStarted,
    ),
    lastRenewalDate: pickValue(
      MergeFieldKey.LastRenewalDate,
      keep.lastRenewalDate,
      remove.lastRenewalDate,
    ),
    currentMembershipExpires: pickValue(
      MergeFieldKey.CurrentMembershipExpires,
      keep.currentMembershipExpires,
      remove.currentMembershipExpires,
    ),
    membershipNextAutoRenewDate: pickValue(
      MergeFieldKey.MembershipNextAutoRenewDate,
      keep.membershipNextAutoRenewDate,
      remove.membershipNextAutoRenewDate,
    ),
    membershipSubscriptionId: pickValue(
      MergeFieldKey.MembershipSubscriptionId,
      keep.membershipSubscriptionId,
      remove.membershipSubscriptionId,
    ),

    studentLevel: pickValue(
      MergeFieldKey.StudentLevel,
      toStudentLevel(keep.studentLevel),
      toStudentLevel(remove.studentLevel),
    ),
    applicationLevel: pickValue(
      MergeFieldKey.ApplicationLevel,
      toApplicationLevel(keep.applicationLevel),
      toApplicationLevel(remove.applicationLevel),
    ),
    mastersLevels: chosenMaster ? [chosenMaster] : [],

    instructorId: pickValue(MergeFieldKey.InstructorId, keep.instructorId, remove.instructorId)
      .trim()
      .toUpperCase(),
    instructorLicenseType: pickValue(
      MergeFieldKey.InstructorLicenseType,
      keep.instructorLicenseType,
      remove.instructorLicenseType,
    ),
    instructorLicenseRenewalDate: pickValue(
      MergeFieldKey.InstructorLicenseRenewalDate,
      keep.instructorLicenseRenewalDate,
      remove.instructorLicenseRenewalDate,
    ),
    instructorLicenseExpires: pickValue(
      MergeFieldKey.InstructorLicenseExpires,
      keep.instructorLicenseExpires,
      remove.instructorLicenseExpires,
    ),
    instructorLicenseNextAutoRenewDate: pickValue(
      MergeFieldKey.InstructorLicenseNextAutoRenewDate,
      keep.instructorLicenseNextAutoRenewDate,
      remove.instructorLicenseNextAutoRenewDate,
    ),
    instructorLicenseSubscriptionId: pickValue(
      MergeFieldKey.InstructorLicenseSubscriptionId,
      keep.instructorLicenseSubscriptionId,
      remove.instructorLicenseSubscriptionId,
    ),

    publicEmail: pickValue(MergeFieldKey.PublicEmail, keep.publicEmail, remove.publicEmail),
    publicPhone: pickValue(MergeFieldKey.PublicPhone, keep.publicPhone, remove.publicPhone),
    publicRegionOrCity: pickValue(
      MergeFieldKey.PublicRegionOrCity,
      keep.publicRegionOrCity,
      remove.publicRegionOrCity,
    ),
    publicCountyOrState: pickValue(
      MergeFieldKey.PublicCountyOrState,
      keep.publicCountyOrState,
      remove.publicCountyOrState,
    ),
    instructorWebsite: pickValue(
      MergeFieldKey.InstructorWebsite,
      keep.instructorWebsite,
      remove.instructorWebsite,
    ),
    publicClassGoogleCalendarId: pickValue(
      MergeFieldKey.PublicClassGoogleCalendarId,
      keep.publicClassGoogleCalendarId,
      remove.publicClassGoogleCalendarId,
    ),
    publicProfileImageUrl: profileImgFromRemove
      ? remove.publicProfileImageUrl
      : keep.publicProfileImageUrl,
    publicProfileImageThumbUrl: profileImgFromRemove
      ? remove.publicProfileImageThumbUrl
      : keep.publicProfileImageThumbUrl,
    publicProfileImageOriginalUrl: profileImgFromRemove
      ? remove.publicProfileImageOriginalUrl
      : keep.publicProfileImageOriginalUrl,
    publicCoverImageUrl: coverImgFromRemove ? remove.publicCoverImageUrl : keep.publicCoverImageUrl,
    publicCoverImageOriginalUrl: coverImgFromRemove
      ? remove.publicCoverImageOriginalUrl
      : keep.publicCoverImageOriginalUrl,
    publicBioMarkdown: pickValue(
      MergeFieldKey.PublicBioMarkdown,
      keep.publicBioMarkdown,
      remove.publicBioMarkdown,
    ),

    tags: mergeTags(keep.tags, remove.tags),
    gradingDocIds: mergeGradingDocIds(keep.gradingDocIds, remove.gradingDocIds),

    classVideoLibrarySubscription: pickValue(
      MergeFieldKey.ClassVideoLibrarySubscription,
      Boolean(keep.classVideoLibrarySubscription),
      Boolean(remove.classVideoLibrarySubscription),
    ),
    classVideoLibraryLastRenewalDate: pickValue(
      MergeFieldKey.ClassVideoLibraryLastRenewalDate,
      keep.classVideoLibraryLastRenewalDate,
      remove.classVideoLibraryLastRenewalDate,
    ),
    classVideoLibraryExpirationDate: pickValue(
      MergeFieldKey.ClassVideoLibraryExpirationDate,
      keep.classVideoLibraryExpirationDate,
      remove.classVideoLibraryExpirationDate,
    ),
    classVideoLibraryNextAutoRenewDate: pickValue(
      MergeFieldKey.ClassVideoLibraryNextAutoRenewDate,
      keep.classVideoLibraryNextAutoRenewDate,
      remove.classVideoLibraryNextAutoRenewDate,
    ),
    classVideoLibrarySubscriptionId: pickValue(
      MergeFieldKey.ClassVideoLibrarySubscriptionId,
      keep.classVideoLibrarySubscriptionId,
      remove.classVideoLibrarySubscriptionId,
    ),

    stripeCustomerId: pickValue(
      MergeFieldKey.StripeCustomerId,
      keep.stripeCustomerId,
      remove.stripeCustomerId,
    ),
    stripeSubscriptions: mergeStripeSubscriptions(
      keep.stripeSubscriptions,
      remove.stripeSubscriptions,
    ),

    notes: mergedNotes,
    scheduledDeletionDate: pickValue(
      MergeFieldKey.ScheduledDeletionDate,
      keep.scheduledDeletionDate,
      remove.scheduledDeletionDate,
    ),
    notificationSettings: mergedNotificationSettings,
  };
}
