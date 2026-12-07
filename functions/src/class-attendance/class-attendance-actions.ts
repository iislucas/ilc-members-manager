/* class-attendance-actions.ts
 *
 * Server-validated Callable Cloud Functions for class attendance check-ins:
 *   - checkInToClass: Student self check-in (idempotent per class occurrence + member)
 *   - cancelClassCheckIn: Student or school/instructor owner cancels a check-in
 *   - manualCheckInStudent: School owner/manager, instructor, or admin checks in a student
 *
 * Security model:
 * - Direct client writes to `/class_checkins` are denied in firestore.rules.
 * - All callables verify `verifiedAuthEmail(request)`, check `/acl/{email}` for
 *   authoritative roles, and enforce the `FeatureKey.ClassCheckIn` rollout flag.
 */

import { onCall, HttpsError, CallableRequest } from 'firebase-functions/v2/https';
import * as logger from 'firebase-functions/logger';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { allowedOrigins, verifiedAuthEmail } from '../common';
import { createMemberNotification } from '../notifications';
import { NotificationKind } from '../data-model/notifications';
import { FirestoreCollection } from '../data-model/collections';
import { normalizeEmail } from '../data-model/email';
import { Member } from '../data-model/members';
import { School } from '../data-model/schools';
import { ACL } from '../data-model/system';
import { extractGoogleCalendarId } from '../calendar.types';
import {
  FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION,
  FEATURE_FLAGS_DOC_PATH,
  FeatureFlagAllowlistEntry,
  FeatureFlagsDoc,
  FeatureKey,
  FeatureRolloutStage,
  isAclActiveInstructor,
  isAclActiveMember,
  isFeatureEnabled,
  resolveFeatureStage,
} from '../data-model/feature-flags';
import { randomBytes } from 'node:crypto';
import {
  buildClassCalendarSettingsDocId,
  buildClassCheckInDocId,
  buildStudentCalendarSummaryDocId,
  CancelClassCheckInRequest,
  CancelClassCheckInResponse,
  CheckInToClassRequest,
  CheckInToClassResponse,
  ClassBalanceGrant,
  ClassBalanceGrantFsDoc,
  ClassBalanceStatus,
  ClassCalendarOwnerType,
  ClassCalendarSettings,
  ClassCalendarSettingsFsDoc,
  ClassCheckIn,
  ClassCheckInFsDoc,
  ClassCheckInMethod,
  ClassCheckInStatus,
  ClassGrantSource,
  ClassGrantStatus,
  ClassGrantType,
  ClassPaymentModel,
  computeStudentCalendarSummary,
  extractClassDateYmd,
  findLinkedSchoolForInstructorCalendar,
  firestoreDocToClassBalanceGrant,
  firestoreDocToClassCalendarSettings,
  firestoreDocToClassCheckIn,
  SharedCalendarSchoolRef,
  GrantClassBalanceRequest,
  GrantClassBalanceResponse,
  initClassBalanceGrant,
  initClassCalendarSettings,
  initClassCheckIn,
  isTooEarlyForCheckIn,
  isValidYmdDate,
  ManualCheckInStudentRequest,
  ManualCheckInStudentResponse,
  parseCalendarTimeMs,
  RecomputeCalendarSummariesRequest,
  RecomputeCalendarSummariesResponse,
  RevokeClassBalanceGrantRequest,
  RevokeClassBalanceGrantResponse,
  sanitizeDocIdSegment,
  StudentCalendarAttendanceSummary,
  StudentCalendarAttendanceSummaryFsDoc,
  StudentCalendarSummaryIdentity,
  UpdateClassCalendarSettingsRequest,
  UpdateClassCalendarSettingsResponse,
} from '../data-model/class-attendance';

const MAX_SUMMARY_LEN = 300;
const MAX_LOCATION_LEN = 500;
const MAX_NOTES_LEN = 1000;
const MAX_EVENT_ID_LEN = 256;

export interface ResolvedCalendarOwner {
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
  ownerDocId: string;
  ownerName: string;
  calendarId: string;
}

export interface CallerAclContext {
  email: string;
  isAdmin: boolean;
  memberDocIds: string[];
  schoolDocIds: string[];
  instructorIds: string[];
  acl: Partial<ACL> | null;
}

// Loads the caller's authoritative ACL from `/acl/{email}`.
export async function loadCallerAclContext(
  db: admin.firestore.Firestore,
  email: string,
): Promise<CallerAclContext> {
  const normalized = normalizeEmail(email);
  if (!normalized) {
    throw new HttpsError(
      'unauthenticated',
      'You must be signed in with a verified email address.',
    );
  }
  const aclSnap = await db.collection(FirestoreCollection.Acl).doc(normalized).get();
  const acl = aclSnap.exists ? (aclSnap.data() as Partial<ACL>) : null;
  return {
    email: normalized,
    isAdmin: acl?.isAdmin === true,
    memberDocIds: Array.isArray(acl?.memberDocIds) ? acl.memberDocIds : [],
    schoolDocIds: Array.isArray(acl?.schoolDocIds) ? acl.schoolDocIds : [],
    instructorIds: Array.isArray(acl?.instructorIds) ? acl.instructorIds : [],
    acl,
  };
}

async function schoolHasLinkedCalendar(
  db: admin.firestore.Firestore,
  idOrDocId: string,
): Promise<boolean> {
  const trimmed = (idOrDocId || '').trim();
  if (!trimmed) return false;
  const direct = await db.collection(FirestoreCollection.Schools).doc(trimmed).get();
  if (direct.exists) {
    const data = direct.data() as Partial<School>;
    if (
      data.classCheckInEnabled === true &&
      extractGoogleCalendarId(data.schoolClassGoogleCalendarId || '')
    ) {
      return true;
    }
  }
  const bySchoolId = await db
    .collection(FirestoreCollection.Schools)
    .where('schoolId', '==', trimmed)
    .limit(1)
    .get();
  if (!bySchoolId.empty) {
    const data = bySchoolId.docs[0].data() as Partial<School>;
    if (
      data.classCheckInEnabled === true &&
      extractGoogleCalendarId(data.schoolClassGoogleCalendarId || '')
    ) {
      return true;
    }
  }
  return false;
}

async function loadLinkedSchoolForInstructor(
  db: admin.firestore.Firestore,
  instructorDocId: string,
  instructor: Partial<Member>,
  requireCheckInEnabled = true,
): Promise<SharedCalendarSchoolRef | null> {
  if (instructor.classCheckInSeparateFromSchool === true) return null;
  const calendarId = extractGoogleCalendarId(instructor.publicClassGoogleCalendarId || '');
  if (!calendarId) return null;

  let primarySchoolId = (instructor.primarySchoolId || '').trim();
  let primarySchoolDocId = (instructor.primarySchoolDocId || '').trim();
  if (!primarySchoolId && !primarySchoolDocId && instructorDocId) {
    try {
      const memberSnap = await db
        .collection(FirestoreCollection.Members)
        .doc(instructorDocId)
        .get();
      if (memberSnap.exists) {
        const memberData = memberSnap.data() as Partial<Member>;
        primarySchoolId = (memberData.primarySchoolId || '').trim();
        primarySchoolDocId = (memberData.primarySchoolDocId || '').trim();
      }
    } catch {
      // Non-fatal; school manager/owner matching still runs below.
    }
  }

  const schoolsSnap = await db.collection(FirestoreCollection.Schools).get();
  const schools: SharedCalendarSchoolRef[] = schoolsSnap.docs.map((d) => {
    const s = d.data() as Partial<School>;
    return {
      docId: d.id,
      schoolId: (s.schoolId || d.id).trim(),
      schoolName: (s.schoolName || s.schoolId || d.id).trim(),
      schoolClassGoogleCalendarId: s.schoolClassGoogleCalendarId || '',
      classCheckInEnabled: s.classCheckInEnabled === true,
      ownerInstructorId: s.ownerInstructorId || '',
      ownerMemberDocId: s.ownerMemberDocId || '',
      managerInstructorIds: Array.isArray(s.managerInstructorIds) ? s.managerInstructorIds : [],
    };
  });

  return findLinkedSchoolForInstructorCalendar(
    {
      docId: instructorDocId,
      instructorId: instructor.instructorId || '',
      primarySchoolId,
      primarySchoolDocId,
      publicClassGoogleCalendarId: instructor.publicClassGoogleCalendarId || '',
      classCheckInSeparateFromSchool: false,
    },
    schools,
    { requireCheckInEnabled },
  );
}

async function instructorHasLinkedCalendar(
  db: admin.firestore.Firestore,
  instructorIdOrDocId: string,
): Promise<boolean> {
  const trimmed = (instructorIdOrDocId || '').trim();
  if (!trimmed) return false;
  const byInstId = await db
    .collection(FirestoreCollection.Instructors)
    .where('instructorId', '==', trimmed)
    .limit(1)
    .get();
  if (!byInstId.empty) {
    const docSnap = byInstId.docs[0];
    const data = docSnap.data() as Partial<Member>;
    if (
      data.classCheckInEnabled === true &&
      extractGoogleCalendarId(data.publicClassGoogleCalendarId || '')
    ) {
      return true;
    }
    if (await loadLinkedSchoolForInstructor(db, docSnap.id, data, true)) {
      return true;
    }
  }
  const direct = await db.collection(FirestoreCollection.Instructors).doc(trimmed).get();
  if (direct.exists) {
    const data = direct.data() as Partial<Member>;
    if (
      data.classCheckInEnabled === true &&
      extractGoogleCalendarId(data.publicClassGoogleCalendarId || '')
    ) {
      return true;
    }
    if (await loadLinkedSchoolForInstructor(db, direct.id, data, true)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when the caller has a primary school, primary instructor,
 * managed school, or own instructor profile with Class Check-In enabled and a
 * linked Google Class Calendar.
 */
export async function callerHasLinkedClassCalendar(
  db: admin.firestore.Firestore,
  caller: CallerAclContext,
): Promise<boolean> {
  const schoolIdsToCheck = new Set<string>(
    caller.schoolDocIds.map((id) => id.trim()).filter(Boolean),
  );
  const instructorIdsToCheck = new Set<string>(
    caller.instructorIds.map((id) => id.trim()).filter(Boolean),
  );

  // Check caller's linked member profiles for own calendar and primary school/instructor.
  if (caller.memberDocIds.length > 0) {
    const memberSnaps = await Promise.all(
      caller.memberDocIds
        .map((id) => id.trim())
        .filter(Boolean)
        .map((id) => db.collection(FirestoreCollection.Members).doc(id).get()),
    );
    for (const snap of memberSnaps) {
      if (!snap.exists) continue;
      const member = snap.data() as Partial<Member>;
      if (
        member.classCheckInEnabled === true &&
        extractGoogleCalendarId(member.publicClassGoogleCalendarId || '')
      ) {
        return true;
      }
      if (member.primarySchoolDocId?.trim()) {
        schoolIdsToCheck.add(member.primarySchoolDocId.trim());
      }
      if (member.primarySchoolId?.trim()) {
        schoolIdsToCheck.add(member.primarySchoolId.trim());
      }
      if (member.primaryInstructorId?.trim()) {
        instructorIdsToCheck.add(member.primaryInstructorId.trim());
      }
      if (member.instructorId?.trim()) {
        instructorIdsToCheck.add(member.instructorId.trim());
      }
    }
  }

  for (const schoolId of schoolIdsToCheck) {
    if (await schoolHasLinkedCalendar(db, schoolId)) {
      return true;
    }
  }

  for (const instId of instructorIdsToCheck) {
    if (await instructorHasLinkedCalendar(db, instId)) {
      return true;
    }
  }

  return false;
}

// Verifies that FeatureKey.ClassCheckIn is enabled for the caller.
// Since ClassCheckIn has graduated out of testing, any signed-in verified caller
// interacting with a configured class calendar is allowed unless `/system/feature-flags`
// explicitly configures a restricted rollout stage (or `Off` as an emergency kill switch).
export async function assertClassCheckInEnabled(
  db: admin.firestore.Firestore,
  caller: CallerAclContext,
): Promise<void> {
  const [flagsSnap, allowSnap] = await Promise.all([
    db.doc(FEATURE_FLAGS_DOC_PATH).get(),
    db
      .doc(FEATURE_FLAGS_DOC_PATH)
      .collection(FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION)
      .doc(caller.email)
      .get(),
  ]);

  const flagsDoc = flagsSnap.exists ? (flagsSnap.data() as Partial<FeatureFlagsDoc>) : null;
  const configuredStage = flagsDoc?.flags?.[FeatureKey.ClassCheckIn]?.stage;
  if (!configuredStage) {
    // Graduated default: allowed for configured calendars unless explicitly restricted/Off.
    return;
  }

  const stage = resolveFeatureStage(FeatureKey.ClassCheckIn, flagsDoc);
  if (stage === FeatureRolloutStage.Off) {
    throw new HttpsError(
      'permission-denied',
      'Class check-in is currently disabled.',
    );
  }

  const allow = allowSnap.exists
    ? (allowSnap.data() as Partial<FeatureFlagAllowlistEntry>)
    : null;

  const baseCtx = {
    isSignedIn: true,
    isAdmin: caller.isAdmin,
    isActiveInstructor: isAclActiveInstructor(caller.acl),
    isActiveMember: isAclActiveMember(caller.acl),
    isAllowlisted:
      Array.isArray(allow?.features) && allow.features.includes(FeatureKey.ClassCheckIn),
  };

  let allowed = isFeatureEnabled(FeatureKey.ClassCheckIn, flagsDoc, baseCtx);
  if (!allowed) {
    const hasLinkedClassCalendar = await callerHasLinkedClassCalendar(db, caller);
    allowed = isFeatureEnabled(FeatureKey.ClassCheckIn, flagsDoc, {
      ...baseCtx,
      hasLinkedClassCalendar,
    });
  }

  if (!allowed) {
    throw new HttpsError(
      'permission-denied',
      'Class check-in is currently in early access.',
    );
  }
}

// Resolves a school or instructor calendar owner from Firestore by ownerType and ownerId.
export async function resolveCalendarOwner(
  db: admin.firestore.Firestore,
  ownerType: ClassCalendarOwnerType,
  rawOwnerId: string,
): Promise<ResolvedCalendarOwner> {
  const ownerId = (rawOwnerId || '').trim();
  if (!ownerId) {
    throw new HttpsError('invalid-argument', 'A valid school or instructor ID is required.');
  }

  if (ownerType === ClassCalendarOwnerType.School) {
    const bySchoolId = await db
      .collection(FirestoreCollection.Schools)
      .where('schoolId', '==', ownerId)
      .limit(1)
      .get();

    let docSnap = bySchoolId.empty ? null : bySchoolId.docs[0];
    if (!docSnap) {
      const direct = await db.collection(FirestoreCollection.Schools).doc(ownerId).get();
      if (direct.exists) {
        docSnap = direct as admin.firestore.QueryDocumentSnapshot;
      }
    }
    if (!docSnap) {
      throw new HttpsError('not-found', `School "${ownerId}" was not found.`);
    }
    const school = docSnap.data() as Partial<School>;
    const calendarId = extractGoogleCalendarId(school.schoolClassGoogleCalendarId || '');
    if (!calendarId) {
      throw new HttpsError(
        'failed-precondition',
        'This school does not have a class calendar configured.',
      );
    }
    if (school.classCheckInEnabled !== true) {
      throw new HttpsError(
        'failed-precondition',
        'Class check-in is not enabled for this school.',
      );
    }
    return {
      ownerType: ClassCalendarOwnerType.School,
      ownerId: (school.schoolId || docSnap.id).trim(),
      ownerDocId: docSnap.id,
      ownerName: (school.schoolName || school.schoolId || docSnap.id).trim(),
      calendarId,
    };
  }

  if (ownerType === ClassCalendarOwnerType.Instructor) {
    const byInstructorId = await db
      .collection(FirestoreCollection.Instructors)
      .where('instructorId', '==', ownerId)
      .limit(1)
      .get();

    let docSnap = byInstructorId.empty ? null : byInstructorId.docs[0];
    if (!docSnap) {
      const direct = await db.collection(FirestoreCollection.Instructors).doc(ownerId).get();
      if (direct.exists) {
        docSnap = direct as admin.firestore.QueryDocumentSnapshot;
      }
    }
    if (!docSnap) {
      throw new HttpsError('not-found', `Instructor "${ownerId}" was not found.`);
    }
    const instructor = docSnap.data() as Partial<Member>;
    const calendarId = extractGoogleCalendarId(instructor.publicClassGoogleCalendarId || '');
    if (!calendarId) {
      throw new HttpsError(
        'failed-precondition',
        'This instructor does not have a class calendar configured.',
      );
    }
    // If this instructor shares the exact same class calendar with a school they
    // manage or are associated with (and has not opted to keep them separate),
    // automatically resolve check-ins, QR codes, and balances to that school.
    const linkedSchool = await loadLinkedSchoolForInstructor(db, docSnap.id, instructor, true);
    if (linkedSchool) {
      return {
        ownerType: ClassCalendarOwnerType.School,
        ownerId: linkedSchool.schoolId,
        ownerDocId: linkedSchool.docId,
        ownerName: linkedSchool.schoolName,
        calendarId: extractGoogleCalendarId(linkedSchool.schoolClassGoogleCalendarId || '') || calendarId,
      };
    }
    if (instructor.classCheckInEnabled !== true) {
      throw new HttpsError(
        'failed-precondition',
        'Class check-in is not enabled for this instructor.',
      );
    }
    return {
      ownerType: ClassCalendarOwnerType.Instructor,
      ownerId: (instructor.instructorId || docSnap.id).trim(),
      ownerDocId: docSnap.id,
      ownerName: (instructor.name || instructor.instructorId || docSnap.id).trim(),
      calendarId,
    };
  }

  throw new HttpsError('invalid-argument', 'Invalid calendar owner type.');
}

// Checks whether the caller has management rights for the given calendar owner.
export function callerManagesCalendarOwner(
  caller: CallerAclContext,
  ownerType: ClassCalendarOwnerType,
  ownerDocId: string,
  ownerId: string,
): boolean {
  if (caller.isAdmin) return true;
  if (ownerType === ClassCalendarOwnerType.School) {
    return caller.schoolDocIds.includes(ownerDocId);
  }
  if (ownerType === ClassCalendarOwnerType.Instructor) {
    return (
      caller.memberDocIds.includes(ownerDocId) ||
      (Boolean(ownerId) && caller.instructorIds.includes(ownerId))
    );
  }
  return false;
}

// Resolves a member document and returns normalized identity metadata.
async function loadMemberIdentity(
  db: admin.firestore.Firestore,
  memberDocId: string,
  fallbackEmail: string,
): Promise<{
  memberDocId: string;
  memberId: string;
  memberName: string;
  memberEmail: string;
}> {
  const snap = await db.collection(FirestoreCollection.Members).doc(memberDocId).get();
  if (!snap.exists) {
    throw new HttpsError('not-found', 'Member profile not found.');
  }
  const member = snap.data() as Partial<Member>;
  const memberEmail =
    normalizeEmail(member.emails?.[0] || '') || normalizeEmail(fallbackEmail);
  return {
    memberDocId: snap.id,
    memberId: (member.memberId || '').trim(),
    memberName: (member.name || memberEmail || snap.id).trim(),
    memberEmail,
  };
}

function validateEventPayload(data: {
  calendarEventId?: string;
  classSummary?: string;
  classStartTime?: string;
  classEndTime?: string;
  classLocation?: string;
  notes?: string;
}): {
  calendarEventId: string;
  classSummary: string;
  classStartTime: string;
  classEndTime: string;
  classStartMs: number;
  classDate: string;
  classLocation: string;
  notes: string;
} {
  const calendarEventId = (data.calendarEventId || '').trim();
  if (!calendarEventId || calendarEventId.length > MAX_EVENT_ID_LEN) {
    throw new HttpsError('invalid-argument', 'A valid class event ID is required.');
  }
  const classSummary = ((data.classSummary || 'Class').trim() || 'Class').slice(
    0,
    MAX_SUMMARY_LEN,
  );
  const classStartTime = (data.classStartTime || '').trim();
  const classEndTime = (data.classEndTime || '').trim();
  const classStartMs = parseCalendarTimeMs(classStartTime);
  if (!classStartTime || classStartMs <= 0) {
    throw new HttpsError('invalid-argument', 'A valid class start time is required.');
  }
  if (isTooEarlyForCheckIn(classStartMs)) {
    throw new HttpsError(
      'failed-precondition',
      'Check-in opens 1 hour before class starts. You can also check in retrospectively after a class has started.',
    );
  }
  const classDate = extractClassDateYmd(classStartTime);
  const classLocation = (data.classLocation || '').trim().slice(0, MAX_LOCATION_LEN);
  const notes = (data.notes || '').trim().slice(0, MAX_NOTES_LEN);
  return {
    calendarEventId,
    classSummary,
    classStartTime,
    classEndTime,
    classStartMs,
    classDate,
    classLocation,
    notes,
  };
}

// Loads calendar attendance/balance settings, falling back to sensible defaults.
export async function loadCalendarSettings(
  db: admin.firestore.Firestore,
  owner: ResolvedCalendarOwner,
): Promise<ClassCalendarSettings> {
  const settingsDocId = buildClassCalendarSettingsDocId(owner.ownerType, owner.ownerId);
  const snap = await db
    .collection(FirestoreCollection.ClassCalendarSettings)
    .doc(settingsDocId)
    .get();
  if (snap.exists) {
    return firestoreDocToClassCalendarSettings(snap);
  }
  return {
    ...initClassCalendarSettings(),
    docId: settingsDocId,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    ownerDocId: owner.ownerDocId,
    ownerName: owner.ownerName,
  };
}

// Recomputes and persists the cached StudentCalendarAttendanceSummary doc from
// the two authoritative ledgers (/class_checkins + /class_balance_grants).
export async function recomputeAndSaveStudentCalendarSummary(
  db: admin.firestore.Firestore,
  identity: StudentCalendarSummaryIdentity,
  settingsOverride?: ClassCalendarSettings,
): Promise<StudentCalendarAttendanceSummary> {
  const settings =
    settingsOverride ??
    (await loadCalendarSettings(db, {
      ownerType: identity.ownerType,
      ownerId: identity.ownerId,
      ownerDocId: identity.ownerDocId,
      ownerName: identity.ownerName,
      calendarId: identity.calendarId,
    }));

  const [checkInsSnap, grantsSnap] = await Promise.all([
    db
      .collection(FirestoreCollection.ClassCheckIns)
      .where('ownerType', '==', identity.ownerType)
      .where('ownerDocId', '==', identity.ownerDocId)
      .where('memberDocId', '==', identity.memberDocId)
      .get(),
    db
      .collection(FirestoreCollection.ClassBalanceGrants)
      .where('ownerType', '==', identity.ownerType)
      .where('ownerDocId', '==', identity.ownerDocId)
      .where('memberDocId', '==', identity.memberDocId)
      .get(),
  ]);

  const checkIns = checkInsSnap.docs.map((d) => firestoreDocToClassCheckIn(d));
  const grants = grantsSnap.docs.map((d) => firestoreDocToClassBalanceGrant(d));

  const summary = computeStudentCalendarSummary(identity, checkIns, grants, settings);
  const summaryDocId = buildStudentCalendarSummaryDocId(
    identity.ownerType,
    identity.ownerId,
    identity.memberDocId,
  );
  const { docId: _ignored, ...withoutDocId } = summary;
  const fsDoc: StudentCalendarAttendanceSummaryFsDoc = {
    ...withoutDocId,
    lastUpdated: FieldValue.serverTimestamp(),
  };
  await db
    .collection(FirestoreCollection.ClassAttendanceSummaries)
    .doc(summaryDocId)
    .set(fsDoc);

  return summary;
}

async function resolveActorIdentity(
  db: admin.firestore.Firestore,
  caller: CallerAclContext,
): Promise<{ actorMemberDocId: string; actorName: string }> {
  const actorMemberDocId = caller.memberDocIds[0] || '';
  let actorName = caller.email;
  if (actorMemberDocId) {
    const actorSnap = await db.collection(FirestoreCollection.Members).doc(actorMemberDocId).get();
    if (actorSnap.exists) {
      const actorMember = actorSnap.data() as Partial<Member>;
      actorName = (actorMember.name || caller.email).trim();
    }
  }
  return { actorMemberDocId, actorName };
}

// Core handler for student self check-in (exported for unit testing).
export async function handleCheckInToClass(
  db: admin.firestore.Firestore,
  request: Pick<CallableRequest<CheckInToClassRequest>, 'auth' | 'data'>,
): Promise<CheckInToClassResponse> {
  const email = verifiedAuthEmail(request);
  if (!email) {
    throw new HttpsError(
      'unauthenticated',
      'Please sign in with a verified email address to check in.',
    );
  }
  const caller = await loadCallerAclContext(db, email);
  await assertClassCheckInEnabled(db, caller);

  const data = request.data;
  if (!data || !data.ownerType || !data.ownerId) {
    throw new HttpsError('invalid-argument', 'Calendar owner details are required.');
  }

  const validMethods = Object.values(ClassCheckInMethod);
  const method = validMethods.includes(data.method) ? data.method : ClassCheckInMethod.ClassQr;
  if (method === ClassCheckInMethod.ManualInstructor && !caller.isAdmin) {
    throw new HttpsError('invalid-argument', 'Use manualCheckInStudent for instructor check-ins.');
  }

  const eventInfo = validateEventPayload(data);
  const owner = await resolveCalendarOwner(db, data.ownerType, data.ownerId);

  // Determine which linked member profile is checking in.
  let targetMemberDocId = (data.memberDocId || '').trim();
  if (targetMemberDocId) {
    if (!caller.isAdmin && !caller.memberDocIds.includes(targetMemberDocId)) {
      throw new HttpsError(
        'permission-denied',
        'You can only check in for your own linked member profile.',
      );
    }
  } else {
    targetMemberDocId = caller.memberDocIds[0] || '';
  }
  if (!targetMemberDocId) {
    throw new HttpsError(
      'failed-precondition',
      'No member profile is linked to your account yet. Please complete your profile first.',
    );
  }

  const memberIdentity = await loadMemberIdentity(db, targetMemberDocId, caller.email);
  const checkInDocId = buildClassCheckInDocId(
    owner.ownerType,
    owner.ownerId,
    eventInfo.calendarEventId,
    memberIdentity.memberDocId,
  );

  const docRef = db.collection(FirestoreCollection.ClassCheckIns).doc(checkInDocId);
  const existingSnap = await docRef.get();
  if (existingSnap.exists) {
    const existing = firestoreDocToClassCheckIn(existingSnap);
    if (existing.status === ClassCheckInStatus.CheckedIn) {
      return { checkIn: existing, alreadyCheckedIn: true };
    }
  }

  const settings = await loadCalendarSettings(db, owner);
  const summaryIdentity: StudentCalendarSummaryIdentity = {
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    ownerDocId: owner.ownerDocId,
    ownerName: owner.ownerName,
    calendarId: owner.calendarId,
    memberDocId: memberIdentity.memberDocId,
    memberId: memberIdentity.memberId,
    memberName: memberIdentity.memberName,
    memberEmail: memberIdentity.memberEmail,
  };

  // Optional strict balance enforcement when the school/instructor disables check-in at 0 balance.
  if (!settings.allowCheckInWhenBalanceEmpty) {
    const currentSummary = await recomputeAndSaveStudentCalendarSummary(
      db,
      summaryIdentity,
      settings,
    );
    const blockedStatuses: ReadonlySet<ClassBalanceStatus> = new Set([
      ClassBalanceStatus.CreditsEmpty,
      ClassBalanceStatus.CreditsOwed,
      ClassBalanceStatus.MonthlyExpired,
    ]);
    if (blockedStatuses.has(currentSummary.balanceStatus)) {
      throw new HttpsError(
        'failed-precondition',
        'Your class balance for this calendar is empty. Please ask your instructor to top up your balance.',
      );
    }
  }

  const nowIso = new Date().toISOString();
  const record: ClassCheckIn = {
    ...initClassCheckIn(),
    docId: checkInDocId,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    ownerDocId: owner.ownerDocId,
    ownerName: owner.ownerName,
    calendarId: owner.calendarId,
    calendarEventId: eventInfo.calendarEventId,
    classSummary: eventInfo.classSummary,
    classStartTime: eventInfo.classStartTime,
    classEndTime: eventInfo.classEndTime,
    classStartMs: eventInfo.classStartMs,
    classDate: eventInfo.classDate,
    classLocation: eventInfo.classLocation,
    memberDocId: memberIdentity.memberDocId,
    memberId: memberIdentity.memberId,
    memberName: memberIdentity.memberName,
    memberEmail: memberIdentity.memberEmail,
    status: ClassCheckInStatus.CheckedIn,
    method,
    checkedInAt: nowIso,
    checkedInByMemberDocId: memberIdentity.memberDocId,
    checkedInByName: memberIdentity.memberName,
    notes: eventInfo.notes,
    lastUpdated: nowIso,
  };

  const { docId: _ignored, ...withoutDocId } = record;
  const fsDoc: ClassCheckInFsDoc = {
    ...withoutDocId,
    lastUpdated: FieldValue.serverTimestamp(),
  };
  await docRef.set(fsDoc);
  await recomputeAndSaveStudentCalendarSummary(db, summaryIdentity, settings);

  return { checkIn: record, alreadyCheckedIn: false };
}

// Core handler for cancelling a check-in (student or calendar owner/admin).
export async function handleCancelClassCheckIn(
  db: admin.firestore.Firestore,
  request: Pick<CallableRequest<CancelClassCheckInRequest>, 'auth' | 'data'>,
): Promise<CancelClassCheckInResponse> {
  const email = verifiedAuthEmail(request);
  if (!email) {
    throw new HttpsError(
      'unauthenticated',
      'Please sign in with a verified email address.',
    );
  }
  const caller = await loadCallerAclContext(db, email);
  await assertClassCheckInEnabled(db, caller);

  const checkInDocId = (request.data?.checkInDocId || '').trim();
  if (!checkInDocId) {
    throw new HttpsError('invalid-argument', 'A check-in ID is required.');
  }

  const docRef = db.collection(FirestoreCollection.ClassCheckIns).doc(checkInDocId);
  const snap = await docRef.get();
  if (!snap.exists) {
    throw new HttpsError('not-found', 'Check-in record not found.');
  }

  const existing = firestoreDocToClassCheckIn(snap);
  const isStudentOwner =
    caller.memberDocIds.includes(existing.memberDocId) ||
    normalizeEmail(existing.memberEmail) === caller.email;
  const isCalendarManager = callerManagesCalendarOwner(
    caller,
    existing.ownerType,
    existing.ownerDocId,
    existing.ownerId,
  );

  if (!isStudentOwner && !isCalendarManager) {
    throw new HttpsError(
      'permission-denied',
      'You do not have permission to cancel this check-in.',
    );
  }

  const wasActive = existing.status === ClassCheckInStatus.CheckedIn;

  const updates: Partial<ClassCheckInFsDoc> = {
    status: ClassCheckInStatus.Cancelled,
    lastUpdated: FieldValue.serverTimestamp(),
  };
  await docRef.update(updates);

  await recomputeAndSaveStudentCalendarSummary(db, {
    ownerType: existing.ownerType,
    ownerId: existing.ownerId,
    ownerDocId: existing.ownerDocId,
    ownerName: existing.ownerName,
    calendarId: existing.calendarId,
    memberDocId: existing.memberDocId,
    memberId: existing.memberId,
    memberName: existing.memberName,
    memberEmail: existing.memberEmail,
  });

  // Notify the calendar's instructor or school owner/managers whenever a student
  // undoes their own active class attendance (non-blocking so cancellation still succeeds).
  if (wasActive && isStudentOwner && !isCalendarManager) {
    try {
      const recipients = await resolveCalendarLeaderMemberDocIds(
        db,
        existing.ownerType,
        existing.ownerDocId,
      );
      const nowIso = new Date().toISOString();
      const studentLabel = existing.memberId
        ? `**${existing.memberName}** (${existing.memberId})`
        : `**${existing.memberName}**`;
      const ledgerPath =
        existing.ownerType === ClassCalendarOwnerType.School
          ? `/schools/${existing.ownerId}/attendance/student/${existing.memberDocId}`
          : `/instructors/${existing.ownerId}/attendance/student/${existing.memberDocId}`;
      const dateSegment = existing.classDate ? ` (${existing.classDate})` : '';
      const markdown = `${studentLabel} undid their class attendance for **${existing.classSummary}**${dateSegment} on **${existing.ownerName}**. [View student attendance](${ledgerPath})`;

      for (const recipientDocId of recipients) {
        if (!recipientDocId || caller.memberDocIds.includes(recipientDocId)) continue;
        await createMemberNotification(db, recipientDocId, {
          kind: NotificationKind.ClassCheckInUndone,
          markdown,
          createdAt: nowIso,
          dismissed: false,
          data: {
            checkInDocId: existing.docId,
            ownerType: existing.ownerType,
            ownerId: existing.ownerId,
            ownerDocId: existing.ownerDocId,
            ownerName: existing.ownerName,
            studentMemberDocId: existing.memberDocId,
            studentMemberId: existing.memberId || '',
            studentName: existing.memberName,
            classSummary: existing.classSummary,
            classDate: existing.classDate,
            classStartTime: existing.classStartTime,
          },
        });
      }
    } catch (err) {
      logger.error('Failed to send ClassCheckInUndone notification', {
        err,
        checkInDocId,
        ownerType: existing.ownerType,
        ownerDocId: existing.ownerDocId,
      });
    }
  }

  return {
    checkInDocId,
    status: ClassCheckInStatus.Cancelled,
  };
}

// Resolves deduplicated member doc IDs of the instructor or school owner/managers
// responsible for a class calendar.
async function resolveCalendarLeaderMemberDocIds(
  db: admin.firestore.Firestore,
  ownerType: ClassCalendarOwnerType,
  ownerDocId: string,
): Promise<string[]> {
  if (!ownerDocId) return [];
  if (ownerType === ClassCalendarOwnerType.Instructor) {
    return [ownerDocId];
  }
  if (ownerType === ClassCalendarOwnerType.School) {
    const schoolSnap = await db
      .collection(FirestoreCollection.Schools)
      .doc(ownerDocId)
      .get();
    if (!schoolSnap.exists) return [];
    const school = schoolSnap.data() as Partial<School>;
    const recipientIds = new Set<string>();
    if (school.ownerMemberDocId) {
      recipientIds.add(school.ownerMemberDocId);
    }
    const instructorIds = new Set<string>();
    if (school.ownerInstructorId) instructorIds.add(school.ownerInstructorId.trim());
    for (const id of school.managerInstructorIds || []) {
      const clean = (id || '').trim();
      if (clean) instructorIds.add(clean);
    }
    for (const instId of instructorIds) {
      const snap = await db
        .collection(FirestoreCollection.Members)
        .where('instructorId', '==', instId)
        .limit(1)
        .get();
      if (!snap.empty) {
        recipientIds.add(snap.docs[0].id);
      }
    }
    return [...recipientIds];
  }
  return [];
}

// Core handler for manual check-in by a school owner/manager, instructor, or admin.
export async function handleManualCheckInStudent(
  db: admin.firestore.Firestore,
  request: Pick<CallableRequest<ManualCheckInStudentRequest>, 'auth' | 'data'>,
): Promise<ManualCheckInStudentResponse> {
  const email = verifiedAuthEmail(request);
  if (!email) {
    throw new HttpsError(
      'unauthenticated',
      'Please sign in with a verified email address.',
    );
  }
  const caller = await loadCallerAclContext(db, email);
  await assertClassCheckInEnabled(db, caller);

  const data = request.data;
  if (!data || !data.ownerType || !data.ownerId || !data.memberDocId) {
    throw new HttpsError(
      'invalid-argument',
      'Calendar owner and student memberDocId are required.',
    );
  }

  const eventInfo = validateEventPayload(data);
  const owner = await resolveCalendarOwner(db, data.ownerType, data.ownerId);

  if (!callerManagesCalendarOwner(caller, owner.ownerType, owner.ownerDocId, owner.ownerId)) {
    throw new HttpsError(
      'permission-denied',
      'Only school managers, the class instructor, or admins can record manual check-ins.',
    );
  }

  const studentIdentity = await loadMemberIdentity(db, data.memberDocId.trim(), '');
  const { actorMemberDocId, actorName } = await resolveActorIdentity(db, caller);

  const checkInDocId = buildClassCheckInDocId(
    owner.ownerType,
    owner.ownerId,
    eventInfo.calendarEventId,
    studentIdentity.memberDocId,
  );
  const docRef = db.collection(FirestoreCollection.ClassCheckIns).doc(checkInDocId);
  const existingSnap = await docRef.get();
  if (existingSnap.exists) {
    const existing = firestoreDocToClassCheckIn(existingSnap);
    if (existing.status === ClassCheckInStatus.CheckedIn) {
      return { checkIn: existing, alreadyCheckedIn: true };
    }
  }

  const nowIso = new Date().toISOString();
  const record: ClassCheckIn = {
    ...initClassCheckIn(),
    docId: checkInDocId,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    ownerDocId: owner.ownerDocId,
    ownerName: owner.ownerName,
    calendarId: owner.calendarId,
    calendarEventId: eventInfo.calendarEventId,
    classSummary: eventInfo.classSummary,
    classStartTime: eventInfo.classStartTime,
    classEndTime: eventInfo.classEndTime,
    classStartMs: eventInfo.classStartMs,
    classDate: eventInfo.classDate,
    classLocation: eventInfo.classLocation,
    memberDocId: studentIdentity.memberDocId,
    memberId: studentIdentity.memberId,
    memberName: studentIdentity.memberName,
    memberEmail: studentIdentity.memberEmail,
    status: ClassCheckInStatus.CheckedIn,
    method: ClassCheckInMethod.ManualInstructor,
    checkedInAt: nowIso,
    checkedInByMemberDocId: actorMemberDocId,
    checkedInByName: actorName,
    notes: eventInfo.notes,
    lastUpdated: nowIso,
  };

  const { docId: _ignored, ...withoutDocId } = record;
  const fsDoc: ClassCheckInFsDoc = {
    ...withoutDocId,
    lastUpdated: FieldValue.serverTimestamp(),
  };
  await docRef.set(fsDoc);
  await recomputeAndSaveStudentCalendarSummary(db, {
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    ownerDocId: owner.ownerDocId,
    ownerName: owner.ownerName,
    calendarId: owner.calendarId,
    memberDocId: studentIdentity.memberDocId,
    memberId: studentIdentity.memberId,
    memberName: studentIdentity.memberName,
    memberEmail: studentIdentity.memberEmail,
  });

  return { checkIn: record, alreadyCheckedIn: false };
}

// Core handler for granting per-class credits or a monthly pass to a student on a calendar.
export async function handleGrantClassBalance(
  db: admin.firestore.Firestore,
  request: Pick<CallableRequest<GrantClassBalanceRequest>, 'auth' | 'data'>,
): Promise<GrantClassBalanceResponse> {
  const email = verifiedAuthEmail(request);
  if (!email) {
    throw new HttpsError('unauthenticated', 'Please sign in with a verified email address.');
  }
  const caller = await loadCallerAclContext(db, email);
  await assertClassCheckInEnabled(db, caller);

  const data = request.data;
  if (!data || !data.ownerType || !data.ownerId || !data.memberDocId || !data.grantType) {
    throw new HttpsError(
      'invalid-argument',
      'Calendar owner, student memberDocId, and grantType are required.',
    );
  }
  const validTypes = Object.values(ClassGrantType);
  if (!validTypes.includes(data.grantType)) {
    throw new HttpsError('invalid-argument', 'Invalid grant type.');
  }

  let classesGranted = 0;
  let validFrom = (data.validFrom || '').trim();
  let validUntil = (data.validUntil || '').trim();

  if (data.grantType === ClassGrantType.ClassCredits) {
    const rawCount = Number(data.classesGranted);
    if (!Number.isInteger(rawCount) || rawCount === 0 || Math.abs(rawCount) > 500) {
      throw new HttpsError(
        'invalid-argument',
        'classesGranted must be a non-zero whole number between -500 and 500.',
      );
    }
    classesGranted = rawCount;
    if (validFrom && !isValidYmdDate(validFrom)) {
      throw new HttpsError('invalid-argument', 'validFrom must be a valid YYYY-MM-DD date.');
    }
    if (validUntil && !isValidYmdDate(validUntil)) {
      throw new HttpsError('invalid-argument', 'validUntil must be a valid YYYY-MM-DD date.');
    }
  } else {
    if (!isValidYmdDate(validFrom) || !isValidYmdDate(validUntil)) {
      throw new HttpsError(
        'invalid-argument',
        'Monthly passes require valid YYYY-MM-DD validFrom and validUntil dates.',
      );
    }
    if (validUntil < validFrom) {
      throw new HttpsError('invalid-argument', 'validUntil must be on or after validFrom.');
    }
    classesGranted = 0;
  }

  const owner = await resolveCalendarOwner(db, data.ownerType, data.ownerId);
  if (!callerManagesCalendarOwner(caller, owner.ownerType, owner.ownerDocId, owner.ownerId)) {
    throw new HttpsError(
      'permission-denied',
      'Only school managers, the class instructor, or admins can grant class balances.',
    );
  }

  const studentIdentity = await loadMemberIdentity(db, data.memberDocId.trim(), '');
  const { actorMemberDocId, actorName } = await resolveActorIdentity(db, caller);

  const nowIso = new Date().toISOString();
  const suffix = randomBytes(4).toString('hex');
  const grantDocId = `${owner.ownerType}__${sanitizeDocIdSegment(owner.ownerId)}__${sanitizeDocIdSegment(studentIdentity.memberDocId)}__${Date.now()}_${suffix}`;

  const grant: ClassBalanceGrant = {
    ...initClassBalanceGrant(),
    docId: grantDocId,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    ownerDocId: owner.ownerDocId,
    ownerName: owner.ownerName,
    calendarId: owner.calendarId,
    memberDocId: studentIdentity.memberDocId,
    memberId: studentIdentity.memberId,
    memberName: studentIdentity.memberName,
    memberEmail: studentIdentity.memberEmail,
    grantType: data.grantType,
    classesGranted,
    validFrom,
    validUntil,
    status: ClassGrantStatus.Active,
    source: ClassGrantSource.Manual,
    orderDocId: '',
    notes: (data.notes || '').trim().slice(0, MAX_NOTES_LEN),
    grantedAt: nowIso,
    grantedByMemberDocId: actorMemberDocId,
    grantedByName: actorName,
    lastUpdated: nowIso,
  };

  const { docId: _ignored, ...withoutDocId } = grant;
  const fsDoc: ClassBalanceGrantFsDoc = {
    ...withoutDocId,
    lastUpdated: FieldValue.serverTimestamp(),
  };
  await db.collection(FirestoreCollection.ClassBalanceGrants).doc(grantDocId).set(fsDoc);

  const summary = await recomputeAndSaveStudentCalendarSummary(db, {
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    ownerDocId: owner.ownerDocId,
    ownerName: owner.ownerName,
    calendarId: owner.calendarId,
    memberDocId: studentIdentity.memberDocId,
    memberId: studentIdentity.memberId,
    memberName: studentIdentity.memberName,
    memberEmail: studentIdentity.memberEmail,
  });

  return { grant, summary };
}

// Core handler for revoking a previously issued balance grant while preserving the audit trail.
export async function handleRevokeClassBalanceGrant(
  db: admin.firestore.Firestore,
  request: Pick<CallableRequest<RevokeClassBalanceGrantRequest>, 'auth' | 'data'>,
): Promise<RevokeClassBalanceGrantResponse> {
  const email = verifiedAuthEmail(request);
  if (!email) {
    throw new HttpsError('unauthenticated', 'Please sign in with a verified email address.');
  }
  const caller = await loadCallerAclContext(db, email);
  await assertClassCheckInEnabled(db, caller);

  const grantDocId = (request.data?.grantDocId || '').trim();
  if (!grantDocId) {
    throw new HttpsError('invalid-argument', 'A grantDocId is required.');
  }

  const docRef = db.collection(FirestoreCollection.ClassBalanceGrants).doc(grantDocId);
  const snap = await docRef.get();
  if (!snap.exists) {
    throw new HttpsError('not-found', 'Class balance grant not found.');
  }

  const existing = firestoreDocToClassBalanceGrant(snap);
  if (
    !callerManagesCalendarOwner(caller, existing.ownerType, existing.ownerDocId, existing.ownerId)
  ) {
    throw new HttpsError(
      'permission-denied',
      'Only school managers, the class instructor, or admins can revoke class balance grants.',
    );
  }

  const { actorMemberDocId, actorName } = await resolveActorIdentity(db, caller);
  const nowIso = new Date().toISOString();
  const reason = (request.data?.reason || '').trim().slice(0, MAX_NOTES_LEN);

  const updates: Partial<ClassBalanceGrantFsDoc> = {
    status: ClassGrantStatus.Revoked,
    revokedAt: nowIso,
    revokedByMemberDocId: actorMemberDocId,
    revokedByName: actorName,
    notes: reason ? (existing.notes ? `${existing.notes} · Revoked: ${reason}` : `Revoked: ${reason}`) : existing.notes,
    lastUpdated: FieldValue.serverTimestamp(),
  };
  await docRef.update(updates);

  const summary = await recomputeAndSaveStudentCalendarSummary(db, {
    ownerType: existing.ownerType,
    ownerId: existing.ownerId,
    ownerDocId: existing.ownerDocId,
    ownerName: existing.ownerName,
    calendarId: existing.calendarId,
    memberDocId: existing.memberDocId,
    memberId: existing.memberId,
    memberName: existing.memberName,
    memberEmail: existing.memberEmail,
  });

  return {
    grantDocId,
    status: ClassGrantStatus.Revoked,
    summary,
  };
}

// Rebuilds cached summaries for all students (or one specific student) who have
// check-ins or grants on a given calendar.
async function recomputeAllCalendarSummaries(
  db: admin.firestore.Firestore,
  owner: ResolvedCalendarOwner,
  settings: ClassCalendarSettings,
  targetMemberDocId?: string,
): Promise<number> {
  if (targetMemberDocId) {
    const memberIdentity = await loadMemberIdentity(db, targetMemberDocId, '');
    await recomputeAndSaveStudentCalendarSummary(
      db,
      {
        ownerType: owner.ownerType,
        ownerId: owner.ownerId,
        ownerDocId: owner.ownerDocId,
        ownerName: owner.ownerName,
        calendarId: owner.calendarId,
        ...memberIdentity,
      },
      settings,
    );
    return 1;
  }

  const [checkInsSnap, grantsSnap] = await Promise.all([
    db
      .collection(FirestoreCollection.ClassCheckIns)
      .where('ownerType', '==', owner.ownerType)
      .where('ownerDocId', '==', owner.ownerDocId)
      .get(),
    db
      .collection(FirestoreCollection.ClassBalanceGrants)
      .where('ownerType', '==', owner.ownerType)
      .where('ownerDocId', '==', owner.ownerDocId)
      .get(),
  ]);

  const byMember = new Map<
    string,
    {
      identity: StudentCalendarSummaryIdentity;
      checkIns: ClassCheckIn[];
      grants: ClassBalanceGrant[];
    }
  >();

  for (const doc of checkInsSnap.docs) {
    const ci = firestoreDocToClassCheckIn(doc);
    if (!ci.memberDocId) continue;
    let bucket = byMember.get(ci.memberDocId);
    if (!bucket) {
      bucket = {
        identity: {
          ownerType: owner.ownerType,
          ownerId: owner.ownerId,
          ownerDocId: owner.ownerDocId,
          ownerName: owner.ownerName,
          calendarId: owner.calendarId,
          memberDocId: ci.memberDocId,
          memberId: ci.memberId,
          memberName: ci.memberName,
          memberEmail: ci.memberEmail,
        },
        checkIns: [],
        grants: [],
      };
      byMember.set(ci.memberDocId, bucket);
    }
    bucket.checkIns.push(ci);
  }

  for (const doc of grantsSnap.docs) {
    const g = firestoreDocToClassBalanceGrant(doc);
    if (!g.memberDocId) continue;
    let bucket = byMember.get(g.memberDocId);
    if (!bucket) {
      bucket = {
        identity: {
          ownerType: owner.ownerType,
          ownerId: owner.ownerId,
          ownerDocId: owner.ownerDocId,
          ownerName: owner.ownerName,
          calendarId: owner.calendarId,
          memberDocId: g.memberDocId,
          memberId: g.memberId,
          memberName: g.memberName,
          memberEmail: g.memberEmail,
        },
        checkIns: [],
        grants: [],
      };
      byMember.set(g.memberDocId, bucket);
    }
    bucket.grants.push(g);
  }

  let updated = 0;
  for (const bucket of byMember.values()) {
    const summary = computeStudentCalendarSummary(
      bucket.identity,
      bucket.checkIns,
      bucket.grants,
      settings,
    );
    const { docId: _ignored, ...withoutDocId } = summary;
    const fsDoc: StudentCalendarAttendanceSummaryFsDoc = {
      ...withoutDocId,
      lastUpdated: FieldValue.serverTimestamp(),
    };
    await db
      .collection(FirestoreCollection.ClassAttendanceSummaries)
      .doc(summary.docId)
      .set(fsDoc);
    updated++;
  }
  return updated;
}

// Core handler for updating a school or instructor calendar's attendance & balance defaults.
export async function handleUpdateClassCalendarSettings(
  db: admin.firestore.Firestore,
  request: Pick<CallableRequest<UpdateClassCalendarSettingsRequest>, 'auth' | 'data'>,
): Promise<UpdateClassCalendarSettingsResponse> {
  const email = verifiedAuthEmail(request);
  if (!email) {
    throw new HttpsError('unauthenticated', 'Please sign in with a verified email address.');
  }
  const caller = await loadCallerAclContext(db, email);
  await assertClassCheckInEnabled(db, caller);

  const data = request.data;
  if (!data || !data.ownerType || !data.ownerId) {
    throw new HttpsError('invalid-argument', 'Calendar owner details are required.');
  }

  const owner = await resolveCalendarOwner(db, data.ownerType, data.ownerId);
  if (!callerManagesCalendarOwner(caller, owner.ownerType, owner.ownerDocId, owner.ownerId)) {
    throw new HttpsError(
      'permission-denied',
      'Only school managers, the class instructor, or admins can update calendar settings.',
    );
  }

  const validModels = Object.values(ClassPaymentModel);
  const defaultPaymentModel = validModels.includes(data.defaultPaymentModel)
    ? data.defaultPaymentModel
    : ClassPaymentModel.Both;
  const defaultClassPackSize = Math.min(
    200,
    Math.max(1, Math.floor(Number(data.defaultClassPackSize) || 10)),
  );
  const lowBalanceWarningThreshold = Math.min(
    50,
    Math.max(0, Math.floor(Number(data.lowBalanceWarningThreshold ?? 2))),
  );
  const monthlyExpiryWarningDays = Math.min(
    30,
    Math.max(0, Math.floor(Number(data.monthlyExpiryWarningDays ?? 7))),
  );
  const allowCheckInWhenBalanceEmpty = data.allowCheckInWhenBalanceEmpty !== false;

  const settingsDocId = buildClassCalendarSettingsDocId(owner.ownerType, owner.ownerId);
  const nowIso = new Date().toISOString();
  const settings: ClassCalendarSettings = {
    ...initClassCalendarSettings(),
    docId: settingsDocId,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    ownerDocId: owner.ownerDocId,
    ownerName: owner.ownerName,
    defaultPaymentModel,
    defaultClassPackSize,
    lowBalanceWarningThreshold,
    monthlyExpiryWarningDays,
    allowCheckInWhenBalanceEmpty,
    lastUpdated: nowIso,
  };

  const { docId: _ignored, ...withoutDocId } = settings;
  const fsDoc: ClassCalendarSettingsFsDoc = {
    ...withoutDocId,
    lastUpdated: FieldValue.serverTimestamp(),
  };
  await db.collection(FirestoreCollection.ClassCalendarSettings).doc(settingsDocId).set(fsDoc);

  const summariesUpdated = await recomputeAllCalendarSummaries(db, owner, settings);
  return { settings, summariesUpdated };
}

// Core handler for manually recomputing cached attendance summaries for a calendar (backfill/sync).
export async function handleRecomputeCalendarAttendanceSummaries(
  db: admin.firestore.Firestore,
  request: Pick<CallableRequest<RecomputeCalendarSummariesRequest>, 'auth' | 'data'>,
): Promise<RecomputeCalendarSummariesResponse> {
  const email = verifiedAuthEmail(request);
  if (!email) {
    throw new HttpsError('unauthenticated', 'Please sign in with a verified email address.');
  }
  const caller = await loadCallerAclContext(db, email);
  await assertClassCheckInEnabled(db, caller);

  const data = request.data;
  if (!data || !data.ownerType || !data.ownerId) {
    throw new HttpsError('invalid-argument', 'Calendar owner details are required.');
  }

  const owner = await resolveCalendarOwner(db, data.ownerType, data.ownerId);
  if (!callerManagesCalendarOwner(caller, owner.ownerType, owner.ownerDocId, owner.ownerId)) {
    throw new HttpsError(
      'permission-denied',
      'Only school managers, the class instructor, or admins can recompute attendance summaries.',
    );
  }

  const settings = await loadCalendarSettings(db, owner);
  const summariesUpdated = await recomputeAllCalendarSummaries(
    db,
    owner,
    settings,
    data.memberDocId ? data.memberDocId.trim() : undefined,
  );
  return { summariesUpdated };
}

export const checkInToClass = onCall(
  { cors: allowedOrigins },
  async (request: CallableRequest<CheckInToClassRequest>) => {
    return handleCheckInToClass(admin.firestore(), request);
  },
);

export const cancelClassCheckIn = onCall(
  { cors: allowedOrigins },
  async (request: CallableRequest<CancelClassCheckInRequest>) => {
    return handleCancelClassCheckIn(admin.firestore(), request);
  },
);

export const manualCheckInStudent = onCall(
  { cors: allowedOrigins },
  async (request: CallableRequest<ManualCheckInStudentRequest>) => {
    return handleManualCheckInStudent(admin.firestore(), request);
  },
);

export const grantClassBalance = onCall(
  { cors: allowedOrigins },
  async (request: CallableRequest<GrantClassBalanceRequest>) => {
    return handleGrantClassBalance(admin.firestore(), request);
  },
);

export const revokeClassBalanceGrant = onCall(
  { cors: allowedOrigins },
  async (request: CallableRequest<RevokeClassBalanceGrantRequest>) => {
    return handleRevokeClassBalanceGrant(admin.firestore(), request);
  },
);

export const updateClassCalendarSettings = onCall(
  { cors: allowedOrigins },
  async (request: CallableRequest<UpdateClassCalendarSettingsRequest>) => {
    return handleUpdateClassCalendarSettings(admin.firestore(), request);
  },
);

export const recomputeCalendarAttendanceSummaries = onCall(
  { cors: allowedOrigins },
  async (request: CallableRequest<RecomputeCalendarSummariesRequest>) => {
    return handleRecomputeCalendarAttendanceSummaries(admin.firestore(), request);
  },
);
