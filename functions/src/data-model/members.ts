import { FsTimestamp, GenericFsDoc, normalizeLastUpdated } from './base';
import {
  StudentLevel,
  ApplicationLevel,
  MasterLevel,
  InstructorLicenseType,
  toStudentLevel,
  toApplicationLevel,
  normalizeMasterLevels,
} from './curriculum';
import { MemberNotificationSettings } from './notifications';
import { extractGoogleCalendarId } from '../calendar.types';

export * from './member-status';
import { MembershipType } from './member-status';


// A single Web Push subscription for one of a member's devices/browsers.
// Firestore path: /members/{memberDocId}/pushSubscriptions/{subId}
// The {subId} is a SHA-256 hash of the endpoint so the same device re-subscribing
// overwrites its entry rather than creating duplicates. Written by the client
// (via SwPush) and read/pruned by the push-sending Cloud Function.
export type PushSubscriptionDoc = {
  docId: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: string; // ISO string
  userAgent?: string;
};

export enum SubscriptionItemType {
  Membership = 'membership',
  InstructorLicense = 'instructor_license',
  SchoolLicense = 'school_license',
  VideoLibrary = 'video_library',
  Vod = 'vod',
}

export enum SubscriptionStatus {
  Active = 'active',
  Trialing = 'trialing',
  PastDue = 'past_due',
  Canceled = 'canceled',
  Unpaid = 'unpaid',
  Incomplete = 'incomplete',
}

export enum SubscriptionInterval {
  Month = 'month',
  Year = 'year',
}

export interface MemberSubscriptionItem {
  subscriptionId: string; // Stripe sub_... ID
  type: SubscriptionItemType;
  status: SubscriptionStatus;
  planName: string; // e.g. "Annual Membership", "Class Video Library"
  amount: number; // Recurring payment amount in currency minor units (cents)
  currency: string; // e.g. 'usd'
  interval: SubscriptionInterval;
  currentPeriodStart: string; // YYYY-MM-DD (start of current Stripe billing cycle)
  currentPeriodEnd: string; // YYYY-MM-DD (end of current Stripe billing cycle; distinct from stacked access expiration)
  nextAutoRenewDate: string; // YYYY-MM-DD when Stripe will next charge, or '' if cancelled
  cancelAtPeriodEnd: boolean; // true if renewal was cancelled
  canceledAt?: string; // YYYY-MM-DD or ISO string if cancelled
  stripePriceId?: string;
  stripeProductId?: string;
  schoolDocId?: string; // Linked school document ID when type === SubscriptionItemType.SchoolLicense
  schoolId?: string; // Linked human-readable school ID (e.g. 'SCH-100')
  schoolName?: string; // Linked school name
  paymentMethodBrand?: string; // Strictly masked card/method brand (e.g. 'visa', 'mastercard')
  paymentMethodLast4?: string; // Strictly masked last 4 digits (e.g. '4242')
}

export type StripeSubscriptions = Record<string, MemberSubscriptionItem>;

// Members are in firestore path /member/{email} (they use email as the doc id).
export type Member = {
  // Note this is needed by SearchableSet.
  docId: string; // Firestore document ID, UNIQUE, auto-generated.

  lastUpdated: string; // ISO string: YYYY-MM-DD ; Converted from server Timestamp;
  localUpdatedAt?: string; // Client-side timestamp for optimistic updates and conflict resolution

  /**
   * @deprecated Admin privilege is a property of the login email in `/acl/{email}`, not the member profile.
   * Kept optional for backwards compatibility.
   */
  isAdmin?: boolean;

  // Internal ILC HQ Information
  memberId: string; // ILC Member Id (human readable): UNIQUE
  // Note: This is NOT the document ID.

  primaryInstructorId: string; // ILC issues Instructor ID of the member's Sifu
  // SchoolID managing this member. If empty, managed by HQ.
  primarySchoolId: string;
  // School document ID managing this member. Used for firestore.rules and structured lookups.
  // Set programmatically whenever the primarySchoolId is changed.
  primarySchoolDocId: string;

  membershipType: MembershipType;
  firstMembershipStarted: string; // YYYY-MM-DD, or empty if unknown.
  lastRenewalDate: string; // YYYY-MM-DD, or empty if none.
  currentMembershipExpires: string; // Date membership expires
  membershipNextAutoRenewDate: string; // YYYY-MM-DD, or empty if not auto-renewing
  membershipSubscriptionId: string; // Active Stripe subscription ID or empty

  // Personal & Contact information
  name: string; // Full name
  address: string; // Mailing address
  city: string; // Country of residence
  zipCode: string; // Country of residence
  countyOrState: string; // County or State
  country: string; // Country of residence
  phone: string; // Phone number
  emails: string[]; // List of contact email addresses, UNIQUE across members? (Business rule: each email maps to one member? No, one email can manage multiple. But a member has multiple emails)

  gender: string; // Male/Female/whatever string they choose.
  dateOfBirth: string; // Date of birth

  publicEmail: string; // publicly listed email address for contacting them
  publicPhone: string; // publicly listed phone number for contacting them
  publicRegionOrCity: string; // publicly listed area/city
  publicCountyOrState: string; // publicly listed county or state
  instructorWebsite: string; // Optional website URL
  publicClassGoogleCalendarId: string; // Optional Google Calendar ID for public class schedule
  classCheckInEnabled: boolean; // Opt-in toggle for Class Check-In & Attendance (requires publicClassGoogleCalendarId)
  classCheckInSeparateFromSchool: boolean; // When true, keep instructor calendar/check-in/balances separate even if sharing a calendar with an associated school

  // Public instructor profile media (shown on the instructor's public page).
  // URLs point to Firebase Storage under instructors/{docId}/images/.
  publicProfileImageUrl: string; // Square profile picture (large, e.g. 400x400).
  publicProfileImageThumbUrl: string; // Square profile thumbnail (e.g. 96x96), used in cards.
  publicProfileImageOriginalUrl: string; // Uncropped original profile picture, used when re-editing crop.
  publicCoverImageUrl: string; // Cover/banner image (e.g. 1200x450).
  publicCoverImageOriginalUrl: string; // Uncropped original cover image, used when re-editing crop.
  // Markdown self-description shown on the instructor's public profile page.
  publicBioMarkdown: string;

  // Level information
  // Position on each track: always a `StudentLevel` / `ApplicationLevel` value
  // ('3', 'Entry', ''); legacy spellings are normalised on read.
  studentLevel: StudentLevel;
  applicationLevel: ApplicationLevel;
  // Saved as a string list to allow search within these.
  mastersLevels: MasterLevel[];

  // Instructor information.
  //
  // ILC HQ issued a unique instructor ID, empty = not instructor.
  instructorId: string;
  // Date instructor license expires; string version of Date, YYYY-MM-DD; We
  // use strings not Timestmp because this allows a null value of empty
  // string.
  instructorLicenseExpires: string; // YYYY-MM-DD, or empty if none.
  instructorLicenseType: InstructorLicenseType;
  instructorLicenseRenewalDate: string; // YYYY-MM-DD, or empty if none.
  instructorLicenseNextAutoRenewDate: string; // YYYY-MM-DD, or empty if not auto-renewing
  instructorLicenseSubscriptionId: string; // Active Stripe subscription ID or empty

  // A list of tags for the member.
  tags: string[];

  // A list of grading document IDs for gradings the student has purchased.
  gradingDocIds: string[];

  // Class Video Library
  classVideoLibrarySubscription: boolean;
  classVideoLibraryLastRenewalDate: string; // YYYY-MM-DD
  classVideoLibraryExpirationDate: string; // YYYY-MM-DD or empty if never expires
  classVideoLibraryNextAutoRenewDate: string; // YYYY-MM-DD, or empty if not auto-renewing
  classVideoLibrarySubscriptionId: string; // Active Stripe subscription ID or empty

  // Stripe customer identity
  stripeCustomerId: string; // Stripe cus_... ID or empty

  // Structured active subscriptions map
  stripeSubscriptions?: StripeSubscriptions;

  // Notes only for ILC HQ.
  notes: string;

  // Scheduled Deletion Date (YYYY-MM-DD), empty if not scheduled.
  scheduledDeletionDate: string;

  notificationSettings?: MemberNotificationSettings;
};

export type MemberFsDoc = Omit<Member, 'lastUpdated' | 'docId'> & {
  lastUpdated: FsTimestamp;
};

export type MemberUpdates = Omit<Partial<Member>, 'lastUpdated' | 'docId'> & {
  lastUpdated?: FsTimestamp;
};

export function initMember(): Member {
  return {
    docId: '',
    lastUpdated: new Date().toISOString(),
    isAdmin: false,
    name: '',
    address: '',
    city: '',
    zipCode: '',
    countyOrState: '',
    country: '',
    phone: '',
    emails: [],
    gender: '',
    dateOfBirth: '',
    publicEmail: '',
    publicPhone: '',
    publicRegionOrCity: '',
    publicCountyOrState: '',
    instructorWebsite: '',
    publicClassGoogleCalendarId: '',
    classCheckInEnabled: false,
    classCheckInSeparateFromSchool: false,
    publicProfileImageUrl: '',
    publicProfileImageThumbUrl: '',
    publicProfileImageOriginalUrl: '',
    publicCoverImageUrl: '',
    publicCoverImageOriginalUrl: '',
    publicBioMarkdown: '',
    memberId: '',
    primaryInstructorId: '',
    primarySchoolId: '',
    primarySchoolDocId: '',
    membershipType: MembershipType.Annual,
    firstMembershipStarted: '',
    lastRenewalDate: '',
    currentMembershipExpires: '',
    membershipNextAutoRenewDate: '',
    membershipSubscriptionId: '',
    instructorId: '',
    instructorLicenseExpires: '',
    instructorLicenseType: InstructorLicenseType.None,
    instructorLicenseRenewalDate: '',
    instructorLicenseNextAutoRenewDate: '',
    instructorLicenseSubscriptionId: '',
    studentLevel: StudentLevel.None,
    applicationLevel: ApplicationLevel.None,
    mastersLevels: [],
    tags: [],
    gradingDocIds: [],
    classVideoLibrarySubscription: false,
    classVideoLibraryLastRenewalDate: '',
    classVideoLibraryExpirationDate: '',
    classVideoLibraryNextAutoRenewDate: '',
    classVideoLibrarySubscriptionId: '',
    stripeCustomerId: '',
    stripeSubscriptions: {},
    notes: '',
    scheduledDeletionDate: '',
    notificationSettings: {
      pushEnabled: {},
      homeEnabled: {},
    },
  };
}

export function firestoreDocToMember(doc: GenericFsDoc): Member {
  const docData = (doc.data() || {}) as Partial<MemberFsDoc>;
  const lastUpdated = normalizeLastUpdated(docData.lastUpdated);

  return {
    ...initMember(),
    ...docData,
    classCheckInEnabled: Boolean(docData.classCheckInEnabled),
    classCheckInSeparateFromSchool: Boolean(docData.classCheckInSeparateFromSchool),
    emails: Array.isArray(docData.emails) ? docData.emails : [],
    // Older/imported records may spell levels as 'Student 2', 'Level 2', …
    studentLevel: toStudentLevel(docData.studentLevel),
    applicationLevel: toApplicationLevel(docData.applicationLevel),
    mastersLevels: normalizeMasterLevels(docData.mastersLevels),
    lastUpdated,
    docId: doc.id,
  };
}

/** A member level field holding a value that isn't any known spelling. */
export type UnrecognisedMemberLevel = {
  field: 'studentLevel' | 'applicationLevel';
  // The value as stored.
  value: string;
};

// How to put a stored member's level fields into canonical form. A recognised
// legacy spelling ('Student 2', 'Level 2', 'Entry Level') gets a patch to the
// canonical value ('2', 'Entry'). A non-empty value that isn't any known
// spelling is NOT patched (it may mean something to a human) but is returned
// in `unrecognised`, so an admin can be told to correct it. Takes the raw
// stored document, not one read through `firestoreDocToMember`.
export function memberLevelNormalization(stored: Partial<Member>): {
  patch: Partial<Member>;
  unrecognised: UnrecognisedMemberLevel[];
} {
  const patch: Partial<Member> = {};
  const unrecognised: UnrecognisedMemberLevel[] = [];
  const rawStudent = String(stored.studentLevel ?? '').trim();
  if (rawStudent) {
    const canonical = toStudentLevel(rawStudent);
    if (canonical === StudentLevel.None) {
      unrecognised.push({ field: 'studentLevel', value: rawStudent });
    } else if (canonical !== stored.studentLevel) {
      patch.studentLevel = canonical;
    }
  }
  const rawApplication = String(stored.applicationLevel ?? '').trim();
  if (rawApplication) {
    const canonical = toApplicationLevel(rawApplication);
    if (canonical === ApplicationLevel.None) {
      unrecognised.push({ field: 'applicationLevel', value: rawApplication });
    } else if (canonical !== stored.applicationLevel) {
      patch.applicationLevel = canonical;
    }
  }
  return { patch, unrecognised };
}

// A member with its level fields in canonical form, for member objects that
// didn't come through `firestoreDocToMember` (e.g. a cached or callable copy).
export function normalizeMemberLevels<T extends Member>(member: T): T {
  return {
    ...member,
    studentLevel: toStudentLevel(member.studentLevel),
    applicationLevel: toApplicationLevel(member.applicationLevel),
    mastersLevels: normalizeMasterLevels(member.mastersLevels),
  };
}

/**
 * True when `id` is a valid ILC Instructor ID (strictly numerical digits, e.g. "1", "249").
 * Instructor IDs live in a separate numeric namespace from Member IDs (e.g. "US23", "DE62").
 */
export function isValidInstructorId(id: string): boolean {
  return /^\d+$/.test(id.trim());
}

/**
 * True when `id` is empty (no primary instructor set) or a valid numeric Instructor ID.
 */
export function isValidPrimaryInstructorId(id: string): boolean {
  const trimmed = id.trim();
  return trimmed === '' || isValidInstructorId(trimmed);
}

/**
 * True when an instructor has opted into Class Check-In & Attendance and has
 * a valid Google Class Calendar configured.
 */
export function isInstructorClassCheckInEnabled(
  instructor:
    | Partial<Pick<Member, 'publicClassGoogleCalendarId' | 'classCheckInEnabled'>>
    | null
    | undefined,
): boolean {
  if (!instructor || instructor.classCheckInEnabled !== true) return false;
  return Boolean(extractGoogleCalendarId(instructor.publicClassGoogleCalendarId || ''));
}

// Public information about instructors; mirrored from the member data into
// firestore path /instructors/{instructorId}
export type InstructorPublicData = {
  docId: string; // Firebase document ID. Unique. This is not the same as instructorId.
  name: string; // Full name
  memberId: string; // ILC Member Id: UNIQUE
  instructorWebsite: string; // Optional website URL
  publicClassGoogleCalendarId: string; // Optional Google Calendar ID for public class schedule
  classCheckInEnabled: boolean; // Opt-in toggle for Class Check-In & Attendance (requires publicClassGoogleCalendarId)
  classCheckInSeparateFromSchool?: boolean; // When true, keep instructor calendar/check-in/balances separate from associated school
  primarySchoolId?: string; // Optional primary school ID (used to detect shared school calendars)
  publicProfileImageUrl: string; // Square profile picture (large).
  publicProfileImageThumbUrl: string; // Square profile thumbnail, used in cards.
  publicCoverImageUrl: string; // Cover/banner image (e.g. 1200x450).
  publicBioMarkdown: string; // Markdown self-description.
  // Position on each track: always a `StudentLevel` / `ApplicationLevel` value
  // ('3', 'Entry', ''); legacy spellings are normalised on read.
  studentLevel: StudentLevel;
  applicationLevel: ApplicationLevel;
  mastersLevels: MasterLevel[];
  instructorId: string;
  instructorLicenseType: InstructorLicenseType;
  instructorLicenseExpires: string; // YYYY-MM-DD or '9999-12-31' for Life
  publicRegionOrCity: string;
  publicCountyOrState: string;
  country: string;
  publicEmail: string;
  publicPhone: string;
  tags: string[];
  lastUpdated: string; // ISO 8601 UTC string (YYYY-MM-DDTHH:mm:ss.sssZ)
};

export type InstructorPublicDataFsDoc = Omit<InstructorPublicData, 'lastUpdated' | 'docId'> & {
  lastUpdated: FsTimestamp;
};

export function initInstructor(): InstructorPublicData {
  return {
    docId: '',
    name: '',
    memberId: '',
    instructorWebsite: '',
    publicClassGoogleCalendarId: '',
    classCheckInEnabled: false,
    classCheckInSeparateFromSchool: false,
    primarySchoolId: '',
    publicProfileImageUrl: '',
    publicProfileImageThumbUrl: '',
    publicCoverImageUrl: '',
    publicBioMarkdown: '',
    studentLevel: StudentLevel.None,
    applicationLevel: ApplicationLevel.None,
    mastersLevels: [],
    instructorId: '',
    instructorLicenseType: InstructorLicenseType.None,
    instructorLicenseExpires: '',
    publicRegionOrCity: '',
    publicCountyOrState: '',
    country: '',
    publicEmail: '',
    publicPhone: '',
    tags: [],
    lastUpdated: new Date().toISOString(),
  };
}

export function firestoreDocToInstructorPublicData(
  doc: GenericFsDoc,
): InstructorPublicData {
  const docData = (doc.data() || {}) as Partial<InstructorPublicDataFsDoc> & { lastUpdated?: unknown };
  const lastUpdated = normalizeLastUpdated(docData?.lastUpdated);
  return {
    ...initInstructor(),
    ...docData,
    classCheckInEnabled: Boolean(docData.classCheckInEnabled),
    classCheckInSeparateFromSchool: Boolean(docData.classCheckInSeparateFromSchool),
    primarySchoolId: (docData.primarySchoolId || '').trim(),
    studentLevel: toStudentLevel(docData.studentLevel),
    applicationLevel: toApplicationLevel(docData.applicationLevel),
    mastersLevels: normalizeMasterLevels(docData.mastersLevels),
    lastUpdated,
    docId: doc.id,
  };
}

/**
 * Canonical projection from a Member record to its public /instructors document.
 * Used both by the Cloud Function mirror and by client-side optimistic cache updates
 * so client and server representations stay identical.
 */
export function memberToInstructorPublicData(member: Member): InstructorPublicData {
  const normalizedInstructorId = member.instructorId
    ? member.instructorId.trim().toUpperCase()
    : '';
  return {
    docId: member.docId,
    name: member.name || '',
    memberId: member.memberId || '',
    studentLevel: toStudentLevel(member.studentLevel),
    applicationLevel: toApplicationLevel(member.applicationLevel),
    mastersLevels: normalizeMasterLevels(member.mastersLevels),
    instructorId: normalizedInstructorId,
    instructorLicenseType: member.instructorLicenseType || InstructorLicenseType.None,
    instructorLicenseExpires:
      member.instructorLicenseType === InstructorLicenseType.Life
        ? '9999-12-31'
        : member.instructorLicenseExpires || '',
    publicRegionOrCity: member.publicRegionOrCity || '',
    publicCountyOrState: member.publicCountyOrState || '',
    country: member.country || '',
    publicEmail: member.publicEmail || '',
    publicPhone: member.publicPhone || '',
    instructorWebsite: member.instructorWebsite || '',
    publicClassGoogleCalendarId: member.publicClassGoogleCalendarId || '',
    classCheckInEnabled: Boolean(member.classCheckInEnabled),
    classCheckInSeparateFromSchool: Boolean(member.classCheckInSeparateFromSchool),
    primarySchoolId: (member.primarySchoolId || '').trim(),
    publicProfileImageUrl: member.publicProfileImageUrl || '',
    publicProfileImageThumbUrl: member.publicProfileImageThumbUrl || '',
    publicCoverImageUrl: member.publicCoverImageUrl || '',
    publicBioMarkdown: member.publicBioMarkdown || '',
    tags: member.tags ? [...member.tags] : [],
    lastUpdated: member.lastUpdated || new Date().toISOString(),
  };
}

