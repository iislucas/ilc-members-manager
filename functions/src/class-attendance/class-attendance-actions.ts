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
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { allowedOrigins, verifiedAuthEmail } from '../common';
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
  isAclActiveInstructor,
  isAclActiveMember,
  isFeatureEnabled,
} from '../data-model/feature-flags';
import {
  buildClassCheckInDocId,
  CancelClassCheckInRequest,
  CancelClassCheckInResponse,
  CheckInToClassRequest,
  CheckInToClassResponse,
  ClassCalendarOwnerType,
  ClassCheckIn,
  ClassCheckInFsDoc,
  ClassCheckInMethod,
  ClassCheckInStatus,
  extractClassDateYmd,
  firestoreDocToClassCheckIn,
  initClassCheckIn,
  ManualCheckInStudentRequest,
  ManualCheckInStudentResponse,
  parseCalendarTimeMs,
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

// Verifies that FeatureKey.ClassCheckIn is enabled for the caller. Fails closed.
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
  const allow = allowSnap.exists
    ? (allowSnap.data() as Partial<FeatureFlagAllowlistEntry>)
    : null;

  const allowed = isFeatureEnabled(FeatureKey.ClassCheckIn, flagsDoc, {
    isSignedIn: true,
    isAdmin: caller.isAdmin,
    isActiveInstructor: isAclActiveInstructor(caller.acl),
    isActiveMember: isAclActiveMember(caller.acl),
    isAllowlisted:
      Array.isArray(allow?.features) && allow.features.includes(FeatureKey.ClassCheckIn),
  });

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

  const updates: Partial<ClassCheckInFsDoc> = {
    status: ClassCheckInStatus.Cancelled,
    lastUpdated: FieldValue.serverTimestamp(),
  };
  await docRef.update(updates);

  return {
    checkInDocId,
    status: ClassCheckInStatus.Cancelled,
  };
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
  let actorMemberDocId = caller.memberDocIds[0] || '';
  let actorName = caller.email;
  if (actorMemberDocId) {
    const actorSnap = await db.collection(FirestoreCollection.Members).doc(actorMemberDocId).get();
    if (actorSnap.exists) {
      const actorMember = actorSnap.data() as Partial<Member>;
      actorName = (actorMember.name || caller.email).trim();
    }
  }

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

  return { checkIn: record, alreadyCheckedIn: false };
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
