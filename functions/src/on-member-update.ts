import {
  onDocumentCreated,
  onDocumentUpdated,
  onDocumentDeleted,
} from 'firebase-functions/v2/firestore';
import * as admin from 'firebase-admin';
// Use the modular FieldValue export rather than `admin.firestore.FieldValue`:
// the namespaced accessor is `undefined` inside the Functions emulator runtime,
// which crashes trigger writes that use serverTimestamp()/arrayUnion(). The
// named import works in both the emulator and production. (Same fix as
// on-grading-update.ts.)
import { FieldValue } from 'firebase-admin/firestore';
import { Grading, gradingManagerIdsOf } from './data-model/gradings';
import { Member, MembershipType, UnrecognisedMemberLevel, memberLevelNormalization } from './data-model/members';
import { NotificationKind } from './data-model/notifications';
import { ACL } from './data-model/system';
import { normalizeEmail, normalizeEmails } from './data-model/email';
import { mirrorGradingToInstructor, removeGradingFromInstructor } from './on-grading-update';
import { createMemberNotification } from './notifications';
import { updateMemberViewForSchoolAndInstrucor } from './mirror-members-to-school-and-instructor-views';
import { updateInstructorPublicProfile } from './mirror-instructors-to-public-profile';
import { ensureCountersAreAtLeast } from './counters';
import { FirestoreUpdate, recordTombstone, recordDeletionLog } from './common';
import {
  DeletionSource,
  DeletionLogActor,
  DeletionTriggerKind,
  CascadeCase,
  CascadedDeletionTrigger,
} from './data-model/deletion-logs';
import * as logger from 'firebase-functions/logger';
import { environment } from './environment/environment.js';
import { sendTransactionalEmail, TransactionalEmailKey } from './email-dispatcher.js';

const getDb = () => admin.firestore();

export async function updateACL(aclUpdate: {
  previous?: Member;
  member?: Member;
}) {
  const { previous, member } = aclUpdate;
  if (!previous && !member) {
    logger.error(`updateACL called without member or previous member`);
    return;
  }
  const memberDocId = member?.docId || previous?.docId;

  // ACL doc ids are always the normalised (trimmed, lower-cased) email.
  const emails = normalizeEmails(member?.emails);
  const instructorId = member?.instructorId;

  const previousEmails = normalizeEmails(previous?.emails);
  const previousInstructorId = previous?.instructorId;
  const added = emails.filter((e) => !previousEmails.includes(e));
  const removed = previousEmails.filter((e) => !emails.includes(e));

  const instructorIdChanged = instructorId !== previousInstructorId;
  const membershipTypeChanged = member?.membershipType !== previous?.membershipType;
  const membershipExpiresChanged = member?.currentMembershipExpires !== previous?.currentMembershipExpires;
  const instructorLicenseTypeChanged = member?.instructorLicenseType !== previous?.instructorLicenseType;
  const instructorLicenseExpiresChanged = member?.instructorLicenseExpires !== previous?.instructorLicenseExpires;

  if (
    added.length === 0 &&
    removed.length === 0 &&
    !instructorIdChanged &&
    !membershipTypeChanged &&
    !membershipExpiresChanged &&
    !instructorLicenseTypeChanged &&
    !instructorLicenseExpiresChanged
  ) {
    return;
  }

  const batch = getDb().batch();

  for (const email of added) {
    if (!email) continue;
    const aclRef = getDb().collection('acl').doc(email);
    const update: FirestoreUpdate<ACL> = {
      memberDocIds: FieldValue.arrayUnion(memberDocId),
    };
    batch.set(aclRef, update, { merge: true });
  }

  for (const email of removed) {
    if (!email) continue;
    const aclRef = getDb().collection('acl').doc(email);
    const update: FirestoreUpdate<ACL> = {
      memberDocIds: FieldValue.arrayRemove(memberDocId),
    };
    batch.update(aclRef, update);
  }

  if (added.length > 0 || removed.length > 0) {
    await batch.commit();
  }

  // Recalculate isAdmin and instructorIds for all affected emails
  const allAffected = [...new Set([...emails, ...previousEmails])];
  for (const email of allAffected) {
    if (email) {
      await refreshACLAdminStatus(email);
    }
  }
}

// Returns the membership expiry string for a member profile:
// "life" for Life members, the YYYY-MM-DD expiry date for Annual,
// or "" for anything else (Inactive, Deceased, NotYetAMember, etc.).
function getMembershipExpiry(data: FirebaseFirestore.DocumentData): string {
  const type = data.membershipType;
  if (type === 'Life') return 'life';
  if (type === 'Annual') return data.currentMembershipExpires || '';
  return '';
}

// Returns the instructor license expiry string for a member profile:
// "life" for Life license, the YYYY-MM-DD expiry date for Annual,
// or "" if not an instructor or no license.
function getInstructorLicenseExpiry(data: FirebaseFirestore.DocumentData): string {
  if (!data.instructorId) return '';
  const type = data.instructorLicenseType;
  if (type === 'Life') return 'life';
  if (type === 'Annual') return data.instructorLicenseExpires || '';
  return '';
}

// Returns the "best" (latest / most permissive) expiry across values.
// "life" always wins, then the latest YYYY-MM-DD string, then "".
export function bestExpiry(values: string[]): string {
  let best = '';
  for (const v of values) {
    if (v === 'life') return 'life';
    // YYYY-MM-DD strings sort lexicographically by date, so > works.
    if (v && v > best) best = v;
  }
  return best;
}

// Returns the school document IDs and best school license expiry
// across all schools the user owns or manages, identified by their instructorIds
// and memberDocIds.
async function getSchoolInfo(
  instructorIds: string[],
  memberDocIds: string[] = [],
): Promise<{ docIds: string[]; expiry: string }> {
  const validInstructorIds = instructorIds
    .map((id) => String(id || '').trim().toUpperCase())
    .filter((id) => !!id);
  const validMemberDocIds = memberDocIds.filter((id) => !!id);
  if (validInstructorIds.length === 0 && validMemberDocIds.length === 0) {
    return { docIds: [], expiry: '' };
  }

  const docIdSet = new Set<string>();
  const expiries: string[] = [];

  // Query schools where this user is the owner by instructorId.
  for (const instId of validInstructorIds) {
    const ownerSnap = await getDb()
      .collection('schools')
      .where('ownerInstructorId', '==', instId)
      .get();
    for (const doc of ownerSnap.docs) {
      docIdSet.add(doc.id);
      expiries.push(doc.data().schoolLicenseExpires || 'life');
    }
  }

  // Query schools where this user is the owner by ownerMemberDocId.
  for (const mDocId of validMemberDocIds) {
    const ownerSnap = await getDb()
      .collection('schools')
      .where('ownerMemberDocId', '==', mDocId)
      .get();
    for (const doc of ownerSnap.docs) {
      docIdSet.add(doc.id);
      expiries.push(doc.data().schoolLicenseExpires || 'life');
    }
  }

  // Query schools where this user is a manager.
  for (const instId of validInstructorIds) {
    const managerSnap = await getDb()
      .collection('schools')
      .where('managerInstructorIds', 'array-contains', instId)
      .get();
    for (const doc of managerSnap.docs) {
      docIdSet.add(doc.id);
      expiries.push(doc.data().schoolLicenseExpires || 'life');
    }
  }

  return { docIds: Array.from(docIdSet), expiry: bestExpiry(expiries) };
}

export async function refreshACLAdminStatus(email: string) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail) return;
  const aclRef = getDb().collection('acl').doc(cleanEmail);
  const aclSnap = await aclRef.get();

  if (!aclSnap.exists) return;

  const data = aclSnap.data() as ACL;
  if (!data.memberDocIds || data.memberDocIds.length === 0) {
    if (data.isAdmin === true) {
      await aclRef.update({
        instructorIds: [],
        schoolDocIds: [],
        notYetLinkedToMember: true,
        membershipExpires: '',
        instructorLicenseExpires: '',
        schoolLicenseExpires: '',
      });
      return;
    }
    const trigger: CascadedDeletionTrigger = {
      kind: DeletionTriggerKind.Cascaded,
      cascadeCase: CascadeCase.MemberDeletedToAcl,
      sourceCollection: 'members',
      sourceDocId: cleanEmail,
      sourceName: cleanEmail,
    };
    await recordDeletionLog(
      getDb(),
      'acl',
      cleanEmail,
      data,
      trigger,
      DeletionSource.CloudFunctionTrigger,
    );
    await recordTombstone(getDb(), 'acl', cleanEmail, trigger);
    await aclRef.delete();
    return;
  }

  const memberRefs = data.memberDocIds.map((memberDocId: string) =>
    getDb().collection('members').doc(memberDocId),
  );
  let memberSnaps: admin.firestore.DocumentSnapshot[] = [];
  if (memberRefs.length > 0) {
    memberSnaps = await getDb().getAll(...memberRefs);
  }

  const anyFullMember = memberSnaps.some(
    (snap: admin.firestore.DocumentSnapshot) =>
      snap.exists && snap.data()?.membershipType !== 'NotYetAMember',
  );

  // Compute the best (latest / most permissive) expiry dates across
  // all linked member profiles.
  const membershipExpiries: string[] = [];
  const instructorExpiries: string[] = [];
  const newInstructorIds = new Set<string>();

  for (const snap of memberSnaps) {
    if (!snap.exists) continue;
    const d = snap.data()!;
    membershipExpiries.push(getMembershipExpiry(d));
    instructorExpiries.push(getInstructorLicenseExpiry(d));
    if (d.instructorId) {
      newInstructorIds.add(d.instructorId);
    }
  }

  // Look up school info (docIds + license expiry) for all instructor IDs and memberDocIds this user has.
  const schoolInfo = await getSchoolInfo(
    Array.from(newInstructorIds),
    data.memberDocIds || [],
  );

  await aclRef.update({
    instructorIds: Array.from(newInstructorIds),
    schoolDocIds: schoolInfo.docIds,
    notYetLinkedToMember: !anyFullMember,
    membershipExpires: bestExpiry(membershipExpiries),
    instructorLicenseExpires: bestExpiry(instructorExpiries),
    schoolLicenseExpires: schoolInfo.expiry,
  });
}

async function mirrorGradingsForSifuChange(
  memberDocId: string,
  previousSifu: string | undefined,
  currentSifu: string | undefined,
) {
  const cleanPrevSifu = previousSifu ? previousSifu.trim().toUpperCase() : undefined;
  const cleanCurrSifu = currentSifu ? currentSifu.trim().toUpperCase() : undefined;
  if (cleanPrevSifu === cleanCurrSifu) return;
  if (!cleanPrevSifu && !cleanCurrSifu) return;

  const gradingsSnap = await getDb().collection('gradings')
    .where('studentMemberDocId', '==', memberDocId)
    .get();

  if (gradingsSnap.empty) return;

  const gradings = gradingsSnap.docs.map(d => {
    const data = d.data() as Grading;
    data.docId = d.id;
    return data;
  });

  for (const grading of gradings) {
    if (cleanPrevSifu) {
      const assessors = [grading.gradingInstructorId, ...gradingManagerIdsOf(grading)];
      if (!assessors.includes(cleanPrevSifu)) {
        const trigger: CascadedDeletionTrigger = {
          kind: DeletionTriggerKind.Cascaded,
          cascadeCase: CascadeCase.MemberInstructorChanged,
          sourceCollection: 'members',
          sourceDocId: memberDocId,
          sourceName: grading.studentName || memberDocId,
        };
        await removeGradingFromInstructor(grading.docId, cleanPrevSifu, trigger);
      }
    }
    if (cleanCurrSifu) {
      await mirrorGradingToInstructor(grading.docId, grading, cleanCurrSifu);
    }
  }
}

async function populateInstructorMembers(instructorDocId: string, instructorId: string) {
  const cleanId = String(instructorId || '').trim().toUpperCase();
  if (!cleanId) return;
  const snapshot = await getDb().collection('members').where('primaryInstructorId', '==', cleanId).get();

  const chunks: admin.firestore.WriteBatch[] = [];
  let i = 0;
  snapshot.docs.forEach((doc) => {
    if (i % 500 === 0) chunks.push(getDb().batch());
    const batch = chunks[chunks.length - 1];
    const ref = getDb().collection('instructors').doc(instructorDocId).collection('members').doc(doc.id);
    batch.set(ref, doc.data());
    i++;
  });

  for (const batch of chunks) {
    await batch.commit();
  }
}



export async function cleanUpPendingNotifications(
  db: admin.firestore.Firestore,
  memberDocId: string,
  kinds: NotificationKind[]
) {
  const notifications = db
    .collection('members')
    .doc(memberDocId)
    .collection('notifications');

  for (const kind of kinds) {
    const snap = await notifications.where('kind', '==', kind).get();
    if (!snap.empty) {
      const batch = db.batch();
      for (const doc of snap.docs) {
        batch.delete(doc.ref);
      }
      await batch.commit();
    }
  }
}

export async function sendTemplateEmail(
  db: admin.firestore.Firestore,
  toEmails: string[],
  templateKey: TransactionalEmailKey.MembershipActivated | TransactionalEmailKey.InstructorLicenseActivated,
  replacements: Record<string, string>,
) {
  await sendTransactionalEmail(db, {
    to: toEmails,
    templateKey,
    replacements,
  });
}

export async function handleMembershipActivation(
  db: admin.firestore.Firestore,
  member: Member,
  previous?: Member
) {
  const isNowActive =
    (member.membershipType === MembershipType.Annual || member.membershipType === MembershipType.Life) &&
    (!previous || (previous.membershipType !== MembershipType.Annual && previous.membershipType !== MembershipType.Life));

  if (isNowActive) {
    await cleanUpPendingNotifications(db, member.docId, [NotificationKind.MembershipPending]);

    const activationKey = (
      member.lastRenewalDate ||
      member.currentMembershipExpires ||
      'active'
    ).replace(/[^a-zA-Z0-9_-]/g, '-');
    await createMemberNotification(db, member.docId, {
      docId: `${member.docId}_membership_activated_${activationKey}`,
      kind: NotificationKind.MembershipActivated,
      markdown: `Welcome to the I Liq Chuan family! Your membership is now active. You can now access the [Active Members Area](/members-area) to read the blog, view classes, and more.`,
      createdAt: new Date().toISOString(),
      dismissed: false,
      data: {}
    });

    try {
      await sendTemplateEmail(db, member.emails || [], TransactionalEmailKey.MembershipActivated, {
        name: member.name || 'ILC Member',
        memberId: member.memberId || '',
        email: (member.emails || [])[0] || '',
        appBase: environment.links.appBase,
      });
    } catch (error) {
      logger.error(`Failed to enqueue welcome email for member ${member.docId}:`, error);
    }
  }
}

export async function handleInstructorActivation(
  db: admin.firestore.Firestore,
  member: Member,
  previous?: Member
) {
  const isNowInstructor = member.instructorId && (!previous || !previous.instructorId);

  if (isNowInstructor) {
    await cleanUpPendingNotifications(db, member.docId, [NotificationKind.InstructorLicensePending]);

    await createMemberNotification(db, member.docId, {
      docId: `${member.docId}_instructor_license_activated_${member.instructorId}`,
      kind: NotificationKind.InstructorLicenseActivated,
      markdown: `Congratulations on getting your Instructor ID **${member.instructorId}**! Please [update your public instructor profile](/myProfile) with a bio, photos, and links, and make sure to review the [Instructor Standard Operating Procedures (SOP)](${environment.links.instructorSopPath}) in the Instructors Area.`,
      createdAt: new Date().toISOString(),
      dismissed: false,
      data: {
        instructorId: member.instructorId
      }
    });

    try {
      await sendTemplateEmail(db, member.emails || [], TransactionalEmailKey.InstructorLicenseActivated, {
        name: member.name || 'ILC Instructor',
        memberId: member.memberId || '',
        instructorId: member.instructorId || '',
        email: (member.emails || [])[0] || '',
        appBase: environment.links.appBase,
        instructorSopUrl: `${environment.links.appBase}${environment.links.instructorSopPath}`,
      });
    } catch (error) {
      logger.error(`Failed to enqueue welcome email for instructor ${member.docId}:`, error);
    }
  }
}

/**
 * Tells every admin that a member record holds a level value that isn't any
 * known spelling (it reads as "no level" everywhere in the app). Keyed by the
 * member and field, so repeated saves update one notification per admin.
 */
async function notifyAdminsOfUnrecognisedLevels(
  member: Member,
  unrecognised: UnrecognisedMemberLevel[],
): Promise<void> {
  if (unrecognised.length === 0) return;
  const db = getDb();
  const admins = await db.collection('members').where('isAdmin', '==', true).get();
  const who = member.memberId ? `(${member.memberId}) ${member.name}` : member.name || member.docId;
  for (const u of unrecognised) {
    const label = u.field === 'studentLevel' ? 'student level' : 'application level';
    logger.warn(`Member ${member.docId} has an unrecognised ${label}: "${u.value}"`);
    for (const adminDoc of admins.docs) {
      try {
        await createMemberNotification(db, adminDoc.id, {
          docId: `${member.docId}_${u.field}_unrecognised`,
          kind: NotificationKind.MemberLevelUnrecognised,
          markdown:
            `⚠️ **${who}** has a ${label} of **"${u.value}"**, which isn't a recognised level ` +
            `(expected e.g. "Entry" or "3"). The app treats it as no ${label}, so it can't be ` +
            `used for gradings. [Open the member](/members/${member.docId}) to correct it.`,
          createdAt: new Date().toISOString(),
          dismissed: false,
          data: {
            memberDocId: member.docId,
            memberId: member.memberId || '',
            field: u.field,
            value: u.value,
          },
        });
      } catch (err) {
        logger.error('Failed to notify admin of unrecognised member level', {
          err,
          adminDocId: adminDoc.id,
          memberDocId: member.docId,
        });
      }
    }
  }
}

function formatStudentMembershipStatus(member: Member): string {
  if (member.membershipType === MembershipType.Life) {
    return 'Life Member';
  }
  if (member.membershipType === MembershipType.Annual) {
    return member.currentMembershipExpires
      ? `Annual Member (expires ${member.currentMembershipExpires})`
      : 'Annual Member';
  }
  if (member.membershipType === MembershipType.NotYetAMember) {
    return 'Not yet a member';
  }
  return member.membershipType || 'Inactive';
}

async function findMemberDocByInstructorId(
  db: admin.firestore.Firestore,
  instructorId: string,
): Promise<Member | null> {
  const cleanId = (instructorId || '').trim().toUpperCase();
  if (!cleanId) return null;
  const snap = await db
    .collection('members')
    .where('instructorId', '==', cleanId)
    .limit(1)
    .get();
  if (snap.empty) return null;
  const doc = snap.docs[0];
  return { ...(doc.data() as Member), docId: doc.id };
}

async function resolveSchoolAndLeaders(
  db: admin.firestore.Firestore,
  schoolId: string,
): Promise<{ schoolDocId: string; schoolName: string; leaders: Member[] } | null> {
  const cleanSchoolId = (schoolId || '').trim();
  if (!cleanSchoolId) return null;
  const schoolSnap = await db
    .collection('schools')
    .where('schoolId', '==', cleanSchoolId)
    .limit(1)
    .get();
  if (schoolSnap.empty) return null;

  const schoolDoc = schoolSnap.docs[0];
  const schoolData = schoolDoc.data() as {
    name?: string;
    schoolId?: string;
    ownerMemberDocId?: string;
    ownerInstructorId?: string;
    managerInstructorIds?: string[];
  };
  const schoolName = schoolData.name || schoolData.schoolId || cleanSchoolId;

  const leaderMap = new Map<string, Member>();
  const addLeader = (m: Member | null) => {
    if (m && m.docId && !leaderMap.has(m.docId)) {
      leaderMap.set(m.docId, m);
    }
  };

  if (schoolData.ownerMemberDocId) {
    const ownerDoc = await db.collection('members').doc(schoolData.ownerMemberDocId).get();
    if (ownerDoc.exists) {
      addLeader({ ...(ownerDoc.data() as Member), docId: ownerDoc.id });
    }
  } else if (schoolData.ownerInstructorId) {
    addLeader(await findMemberDocByInstructorId(db, schoolData.ownerInstructorId));
  }

  for (const mgrInstId of schoolData.managerInstructorIds || []) {
    addLeader(await findMemberDocByInstructorId(db, mgrInstId));
  }

  return {
    schoolDocId: schoolDoc.id,
    schoolName,
    leaders: Array.from(leaderMap.values()),
  };
}

/**
 * Notifies instructors, school owners, and school managers (in-app + email) when:
 *  1. A student newly selects an instructor (`primaryInstructorId` changed to non-empty).
 *  2. A student newly selects a school (`primarySchoolId` changed to non-empty).
 *  3. An existing student linked to an instructor/school newly activates membership.
 *
 * Deduplicates recipients within a single save so someone who is both the chosen
 * primary instructor and the school owner/manager does not receive duplicate emails.
 */
export async function notifyInstructorAndSchoolOnStudentChanges(
  db: admin.firestore.Firestore,
  member: Member,
  previous?: Member,
): Promise<void> {
  const newInstructorId = (member.primaryInstructorId || '').trim().toUpperCase();
  const prevInstructorId = (previous?.primaryInstructorId || '').trim().toUpperCase();
  const newSchoolId = (member.primarySchoolId || '').trim();
  const prevSchoolId = (previous?.primarySchoolId || '').trim();

  const instructorChanged = Boolean(newInstructorId && newInstructorId !== prevInstructorId);
  const schoolChanged = Boolean(newSchoolId && newSchoolId !== prevSchoolId);
  const isNowActive =
    (member.membershipType === MembershipType.Annual || member.membershipType === MembershipType.Life) &&
    (!previous ||
      (previous.membershipType !== MembershipType.Annual &&
        previous.membershipType !== MembershipType.Life));

  if (!instructorChanged && !schoolChanged && !(isNowActive && (newInstructorId || newSchoolId))) {
    return;
  }

  const appBase = environment.links.appBase || 'https://app.iliqchuan.com';
  const studentName = member.name || member.memberId || 'A student';
  const studentMemberId = member.memberId || 'Not yet assigned';
  const studentEmail = (member.emails || [])[0] || 'Not provided';
  const membershipStatus = formatStudentMembershipStatus(member);
  const studentUrl = `${appBase}/members/${member.docId}`;
  const nowIso = new Date().toISOString();

  // Track recipients already notified / emailed during this write to avoid duplicates
  // (e.g. when a student's primary instructor is also a leader of their chosen school).
  const notifiedRecipientDocIds = new Set<string>();
  const emailedRecipientDocIds = new Set<string>();

  // 1. Primary instructor newly selected
  if (instructorChanged) {
    try {
      const instructor = await findMemberDocByInstructorId(db, newInstructorId);
      if (instructor && instructor.docId !== member.docId) {
        await createMemberNotification(db, instructor.docId, {
          docId: `${member.docId}_selected_instructor_${newInstructorId}`,
          kind: NotificationKind.StudentSelectedInstructor,
          markdown: `**${studentName}** (${membershipStatus}) selected you as their primary instructor. [View student profile](/members/${member.docId})`,
          createdAt: nowIso,
          dismissed: false,
          data: {
            studentMemberDocId: member.docId,
            studentName,
            studentMemberId: member.memberId || '',
            membershipStatus,
          },
        });
        notifiedRecipientDocIds.add(instructor.docId);

        const toEmail = (instructor.emails || [])[0];
        if (toEmail) {
          await sendTransactionalEmail(db, {
            to: toEmail,
            memberDocId: instructor.docId,
            templateKey: TransactionalEmailKey.StudentSelectedInstructor,
            replacements: {
              name: instructor.name || 'ILC Instructor',
              studentName,
              studentMemberId,
              studentEmail,
              membershipStatus,
              studentUrl,
              appBase,
            },
          });
          emailedRecipientDocIds.add(instructor.docId);
        }
      }
    } catch (err) {
      logger.error('Failed to notify instructor on primaryInstructorId selection', {
        err,
        memberDocId: member.docId,
        newInstructorId,
      });
    }
  }

  // 2. Primary school newly selected
  let resolvedSchool: { schoolDocId: string; schoolName: string; leaders: Member[] } | null = null;
  if (schoolChanged) {
    try {
      resolvedSchool = await resolveSchoolAndLeaders(db, newSchoolId);
      if (resolvedSchool) {
        const schoolUrl = `${appBase}/schools/${resolvedSchool.schoolDocId}`;
        for (const leader of resolvedSchool.leaders) {
          if (leader.docId === member.docId) continue;

          if (!notifiedRecipientDocIds.has(leader.docId)) {
            await createMemberNotification(db, leader.docId, {
              docId: `${member.docId}_selected_school_${resolvedSchool.schoolDocId}`,
              kind: NotificationKind.StudentSelectedSchool,
              markdown: `**${studentName}** (${membershipStatus}) selected **${resolvedSchool.schoolName}** as their primary school. [View student profile](/members/${member.docId})`,
              createdAt: nowIso,
              dismissed: false,
              data: {
                studentMemberDocId: member.docId,
                studentName,
                studentMemberId: member.memberId || '',
                membershipStatus,
                schoolDocId: resolvedSchool.schoolDocId,
                schoolId: newSchoolId,
                schoolName: resolvedSchool.schoolName,
              },
            });
            notifiedRecipientDocIds.add(leader.docId);
          }

          const toEmail = (leader.emails || [])[0];
          if (toEmail && !emailedRecipientDocIds.has(leader.docId)) {
            await sendTransactionalEmail(db, {
              to: toEmail,
              memberDocId: leader.docId,
              templateKey: TransactionalEmailKey.StudentSelectedSchool,
              replacements: {
                name: leader.name || 'School Leader',
                studentName,
                studentMemberId,
                studentEmail,
                membershipStatus,
                studentUrl,
                schoolName: resolvedSchool.schoolName,
                schoolUrl,
                appBase,
              },
            });
            emailedRecipientDocIds.add(leader.docId);
          }
        }
      }
    } catch (err) {
      logger.error('Failed to notify school leaders on primarySchoolId selection', {
        err,
        memberDocId: member.docId,
        newSchoolId,
      });
    }
  }

  // 3. Existing student newly activated membership -> notify primary instructor & school leaders
  if (isNowActive && (newInstructorId || newSchoolId)) {
    try {
      const recipients = new Map<string, { member: Member; contexts: string[]; school?: { docId: string; id: string; name: string } }>();
      const addRecipient = (
        recipient: Member | null,
        contextLabel: string,
        school?: { docId: string; id: string; name: string },
      ) => {
        if (!recipient || recipient.docId === member.docId) return;
        const existing = recipients.get(recipient.docId);
        if (existing) {
          if (!existing.contexts.includes(contextLabel)) {
            existing.contexts.push(contextLabel);
          }
          if (school && !existing.school) {
            existing.school = school;
          }
        } else {
          recipients.set(recipient.docId, {
            member: recipient,
            contexts: [contextLabel],
            school,
          });
        }
      };

      if (newInstructorId) {
        const inst = await findMemberDocByInstructorId(db, newInstructorId);
        addRecipient(inst, 'Primary Student');
      }

      if (newSchoolId) {
        const schoolInfo = resolvedSchool || (await resolveSchoolAndLeaders(db, newSchoolId));
        if (schoolInfo) {
          for (const leader of schoolInfo.leaders) {
            addRecipient(leader, schoolInfo.schoolName, {
              docId: schoolInfo.schoolDocId,
              id: newSchoolId,
              name: schoolInfo.schoolName,
            });
          }
        }
      }

      const activationKey = (
        member.lastRenewalDate ||
        member.currentMembershipExpires ||
        'active'
      ).replace(/[^a-zA-Z0-9_-]/g, '-');

      for (const [recipientDocId, entry] of recipients.entries()) {
        // If this person was already notified in this exact write about the new selection
        // (which already included the active membership status), don't double-notify.
        if (notifiedRecipientDocIds.has(recipientDocId) || emailedRecipientDocIds.has(recipientDocId)) continue;

        const affiliationContext = entry.contexts.join(' · ');
        await createMemberNotification(db, recipientDocId, {
          docId: `${member.docId}_student_membership_activated_${activationKey}`,
          kind: NotificationKind.StudentMembershipActivated,
          markdown: `Your student **${studentName}** (${affiliationContext}) now has an active membership (**${membershipStatus}**). [View student profile](/members/${member.docId})`,
          createdAt: nowIso,
          dismissed: false,
          data: {
            studentMemberDocId: member.docId,
            studentName,
            studentMemberId: member.memberId || '',
            membershipStatus,
            ...(entry.school
              ? {
                  schoolDocId: entry.school.docId,
                  schoolId: entry.school.id,
                  schoolName: entry.school.name,
                }
              : {}),
          },
        });

        const toEmail = (entry.member.emails || [])[0];
        if (toEmail) {
          await sendTransactionalEmail(db, {
            to: toEmail,
            memberDocId: recipientDocId,
            templateKey: TransactionalEmailKey.StudentMembershipActivated,
            replacements: {
              name: entry.member.name || 'ILC Instructor',
              studentName,
              studentMemberId,
              studentEmail,
              membershipStatus,
              studentUrl,
              affiliationContext,
              appBase,
            },
          });
          emailedRecipientDocIds.add(recipientDocId);
        }
      }
    } catch (err) {
      logger.error('Failed to notify instructor/school leaders on student membership activation', {
        err,
        memberDocId: member.docId,
      });
    }
  }
}

export const onMemberCreated = onDocumentCreated(
  'members/{memberId}',
  async (event) => {
    const snap = event.data;
    if (!snap) {
      return;
    }
    const member = snap.data() as Member;
    member.docId = snap.id; // Ensure ID is present

    // Normalize IDs to uppercase in the document if they contain lowercase letters or surrounding whitespace
    const cleanMemberId = member.memberId ? member.memberId.trim().toUpperCase() : undefined;
    const cleanInstructorId = member.instructorId ? member.instructorId.trim().toUpperCase() : undefined;
    const cleanPrimaryInstructorId = member.primaryInstructorId ? member.primaryInstructorId.trim().toUpperCase() : undefined;
    // Emails are stored normalised (trimmed, lower-cased, de-duplicated). This
    // catches any writer (client, import, script) that did not normalise.
    const cleanEmails = Array.isArray(member.emails) ? normalizeEmails(member.emails) : undefined;
    const emailsNeedNormalization =
      cleanEmails !== undefined && JSON.stringify(cleanEmails) !== JSON.stringify(member.emails);

    // Levels stored in canonical form; unrecognised values reported to admins.
    const levels = memberLevelNormalization(member);

    const needsNormalization =
      (member.memberId && member.memberId !== cleanMemberId) ||
      (member.instructorId && member.instructorId !== cleanInstructorId) ||
      (member.primaryInstructorId && member.primaryInstructorId !== cleanPrimaryInstructorId) ||
      emailsNeedNormalization ||
      Object.keys(levels.patch).length > 0;

    if (needsNormalization) {
      const normalizationPatch: Partial<Member> = { ...levels.patch };
      if (cleanMemberId !== undefined && member.memberId !== cleanMemberId) normalizationPatch.memberId = cleanMemberId;
      if (cleanInstructorId !== undefined && member.instructorId !== cleanInstructorId) normalizationPatch.instructorId = cleanInstructorId;
      if (cleanPrimaryInstructorId !== undefined && member.primaryInstructorId !== cleanPrimaryInstructorId) normalizationPatch.primaryInstructorId = cleanPrimaryInstructorId;
      if (emailsNeedNormalization && cleanEmails) normalizationPatch.emails = cleanEmails;
      await getDb().collection('members').doc(snap.id).update(normalizationPatch);
      if (cleanMemberId !== undefined) member.memberId = cleanMemberId;
      if (cleanInstructorId !== undefined) member.instructorId = cleanInstructorId;
      if (cleanPrimaryInstructorId !== undefined) member.primaryInstructorId = cleanPrimaryInstructorId;
      if (cleanEmails !== undefined) member.emails = cleanEmails;
      Object.assign(member, levels.patch);
    }

    await notifyAdminsOfUnrecognisedLevels(member, levels.unrecognised);

    await updateMemberViewForSchoolAndInstrucor(snap.id, member);
    await updateInstructorPublicProfile({ previous: undefined, member });
    await ensureCountersAreAtLeast(member);
    await updateACL({ previous: undefined, member: member });

    if (member.instructorId) {
      await populateInstructorMembers(snap.id, member.instructorId);
    }

    await handleMembershipActivation(getDb(), member);
    await handleInstructorActivation(getDb(), member);
    await notifyInstructorAndSchoolOnStudentChanges(getDb(), member);
  },
);

export const onMemberUpdated = onDocumentUpdated(
  'members/{memberId}',
  async (event) => {
    const snap = event.data;
    if (!snap) {
      return;
    }
    const member = snap.after.data() as Member;
    member.docId = snap.after.id;

    const previous = snap.before.data() as Member;
    previous.docId = snap.before.id;

    // Normalize IDs to uppercase in the document if they contain lowercase letters or surrounding whitespace
    const cleanMemberId = member.memberId ? member.memberId.trim().toUpperCase() : undefined;
    const cleanInstructorId = member.instructorId ? member.instructorId.trim().toUpperCase() : undefined;
    const cleanPrimaryInstructorId = member.primaryInstructorId ? member.primaryInstructorId.trim().toUpperCase() : undefined;
    // Emails are stored normalised (trimmed, lower-cased, de-duplicated). This
    // catches any writer (client, import, script) that did not normalise.
    const cleanEmails = Array.isArray(member.emails) ? normalizeEmails(member.emails) : undefined;
    const emailsNeedNormalization =
      cleanEmails !== undefined && JSON.stringify(cleanEmails) !== JSON.stringify(member.emails);

    // Levels stored in canonical form; unrecognised values reported to admins.
    const levels = memberLevelNormalization(member);

    const needsNormalization =
      (member.memberId && member.memberId !== cleanMemberId) ||
      (member.instructorId && member.instructorId !== cleanInstructorId) ||
      (member.primaryInstructorId && member.primaryInstructorId !== cleanPrimaryInstructorId) ||
      emailsNeedNormalization ||
      Object.keys(levels.patch).length > 0;

    if (needsNormalization) {
      const normalizationPatch: Partial<Member> = { ...levels.patch };
      if (cleanMemberId !== undefined && member.memberId !== cleanMemberId) normalizationPatch.memberId = cleanMemberId;
      if (cleanInstructorId !== undefined && member.instructorId !== cleanInstructorId) normalizationPatch.instructorId = cleanInstructorId;
      if (cleanPrimaryInstructorId !== undefined && member.primaryInstructorId !== cleanPrimaryInstructorId) normalizationPatch.primaryInstructorId = cleanPrimaryInstructorId;
      if (emailsNeedNormalization && cleanEmails) normalizationPatch.emails = cleanEmails;
      await getDb().collection('members').doc(snap.after.id).update(normalizationPatch);
      if (cleanMemberId !== undefined) member.memberId = cleanMemberId;
      if (cleanInstructorId !== undefined) member.instructorId = cleanInstructorId;
      if (cleanPrimaryInstructorId !== undefined) member.primaryInstructorId = cleanPrimaryInstructorId;
      if (cleanEmails !== undefined) member.emails = cleanEmails;
      Object.assign(member, levels.patch);
    }

    // Only when the unrecognised value is new (not on every unrelated save).
    await notifyAdminsOfUnrecognisedLevels(
      member,
      levels.unrecognised.filter((u) => String(previous[u.field] ?? '').trim() !== u.value),
    );

    await updateMemberViewForSchoolAndInstrucor(snap.after.id, member, previous);
    await updateInstructorPublicProfile({ previous, member });

    // Move grading mirrors if Sifu changed
    await mirrorGradingsForSifuChange(snap.after.id, previous.primaryInstructorId, member.primaryInstructorId);

    // Only update counters if IDs have changed/added
    if (
      member.memberId !== previous.memberId ||
      member.instructorId !== previous.instructorId
    ) {
      await ensureCountersAreAtLeast(member);
    }

    await updateACL({ previous, member });

    await handleMembershipActivation(getDb(), member, previous);
    await handleInstructorActivation(getDb(), member, previous);
    await notifyInstructorAndSchoolOnStudentChanges(getDb(), member, previous);
  },
);

export const onMemberDeleted = onDocumentDeleted(
  'members/{memberId}',
  async (event) => {
    const snap = event.data;
    if (!snap) {
      return;
    }
    const member = snap.data() as Member;
    member.docId = snap.id;

    // Check if the deletion tombstone already has actor information written by the client
    let actorInfo: DeletionLogActor = { email: 'unknown' };
    try {
      const existingTombstone = await getDb()
        .collection('system')
        .doc('deletions')
        .collection('members')
        .doc(snap.id)
        .get();
      if (existingTombstone.exists) {
        const tData = existingTombstone.data();
        if (tData?.deletedBy) {
          actorInfo = {
            email: tData.deletedBy,
            name: tData.deletedByName || '',
            uid: tData.deletedByUid || '',
          };
        }
      }
    } catch (e) {
      logger.warn(`Could not read existing tombstone for actor info: ${e}`);
    }

    // 1. Audit log full document data snapshot to /deletion_logs
    await recordDeletionLog(
      getDb(),
      'members',
      snap.id,
      member,
      actorInfo,
      DeletionSource.CloudFunctionTrigger,
    );

    // 2. Cascade mirrors and permissions
    await updateMemberViewForSchoolAndInstrucor(snap.id, undefined, member);
    await updateInstructorPublicProfile({ previous: member, member: undefined });
    await updateACL({ previous: member, member: undefined });
    await recordTombstone(getDb(), 'members', snap.id, actorInfo);
    if (member.instructorId) {
      await recordTombstone(getDb(), 'instructors', snap.id, {
        kind: DeletionTriggerKind.Cascaded,
        cascadeCase: CascadeCase.MemberDeletedToInstructorProfile,
        sourceCollection: 'members',
        sourceDocId: snap.id,
        sourceName: member.name,
        initiatingUserEmail: actorInfo.email && actorInfo.email !== 'unknown' ? actorInfo.email : undefined,
      });
    }
  },
);
