import {
  onDocumentCreated,
  onDocumentUpdated,
  onDocumentDeleted,
} from 'firebase-functions/v2/firestore';
import * as admin from 'firebase-admin';
// Use the modular FieldValue export rather than `admin.firestore.FieldValue`:
// the namespaced accessor is `undefined` inside the Functions emulator runtime,
// which crashes trigger writes that use serverTimestamp()/arrayUnion(). The
// named import works in both the emulator and production.
import { FieldValue } from 'firebase-admin/firestore';
import {
  normalizeGradingLevel,
  progressionIndex,
  toApplicationLevel,
  toGradingLevel,
  toStudentLevel,
} from './data-model/curriculum';
import { Grading, GradingFsDoc, GradingStatus, PaymentStatus, gradingManagerIdsOf, initGrading, isGradingPaid, levelsBlockingResult, levelsIncludingPassedGradings } from './data-model/gradings';
import { awardGradingLevel } from './award-level';
import { NotificationKind, MemberNotification } from './data-model/notifications';
import { createMemberNotification } from './notifications';
import {
  DeletionSource,
  DeletionLogActor,
  DeletionTriggerKind,
  CascadeCase,
  CascadedDeletionTrigger,
} from './data-model/deletion-logs';
import { Member } from './data-model/members';
import { recordTombstone, recordDeletionLog } from './common';
import { sendTransactionalEmail, TransactionalEmailKey } from './email-dispatcher.js';
import * as logger from 'firebase-functions/logger';

const db = admin.firestore();

// Thin wrapper around the shared helper, binding the module-level db handle.
async function createNotification(
  memberDocId: string,
  notification: Omit<MemberNotification, 'docId'> & { docId?: string },
): Promise<void> {
  await createMemberNotification(db, memberDocId, notification);
}

async function sendGradingEmail(
  memberDocId: string | undefined,
  templateKey: TransactionalEmailKey,
  replacements: Record<string, string>,
): Promise<void> {
  if (!memberDocId) return;
  try {
    const memberSnap = await db.collection('members').doc(memberDocId).get();
    if (!memberSnap.exists) return;
    const memberData = memberSnap.data() as Member;
    const emails = (memberData.emails || []).filter((e) => e && e.includes('@'));
    if (emails.length === 0) return;

    await sendTransactionalEmail(db, {
      to: emails,
      templateKey,
      replacements: {
        name: memberData.name || 'ILC Member',
        ...replacements,
      },
      memberDocId,
    });
  } catch (err) {
    logger.error(`[on-grading-update] Error sending ${templateKey} email to ${memberDocId}:`, err);
  }
}

async function cancelAndDismissGradingNotifications(
  memberDocId: string,
  gradingDocId: string,
  kind?: NotificationKind,
): Promise<void> {
  let query: admin.firestore.Query = db
    .collection('members')
    .doc(memberDocId)
    .collection('notifications')
    .where('dismissed', '==', false)
    .where('data.gradingDocId', '==', gradingDocId);

  if (kind) {
    query = query.where('kind', '==', kind);
  }

  const snap = await query.get();
  if (snap.empty) return;

  const batch = db.batch();
  for (const doc of snap.docs) {
    const data = doc.data() as MemberNotification;
    const currentMarkdown = data.markdown;
    // Wrap in markdown strikethrough if not already wrapped
    const updatedMarkdown = currentMarkdown.startsWith('~~') ? currentMarkdown : `~~${currentMarkdown}~~ (Cancelled/Reassigned)`;
    batch.update(doc.ref, {
      markdown: updatedMarkdown,
      dismissed: true,
      lastUpdated: FieldValue.serverTimestamp(),
    });
  }
  await batch.commit();
}

/**
 * Given an instructorId (human-readable), find the member document that has
 * that instructorId and return its Firestore doc ID.
 */
async function findInstructorMemberDocId(
  instructorId: string,
): Promise<string | undefined> {
  const cleanId = String(instructorId || '').trim().toUpperCase();
  if (!cleanId) return undefined;
  const snap = await db
    .collection('members')
    .where('instructorId', '==', cleanId)
    .limit(1)
    .get();
  if (snap.empty) {
    return undefined;
  }
  return snap.docs[0].id;
}

/**
 * After a grading is not passed, the student may sit that level again without
 * paying the headquarters fee a second time, so a fresh grading is created for
 * them automatically. It is only created once the failed grading is paid for:
 * an unpaid attempt still owes its fee, and the follow-up appears when that is
 * settled (this function runs again on the payment).
 *
 * Idempotent: does nothing if the student already has an open grading for the
 * level, so re-firing the trigger — or a manually created retake — never
 * produces a duplicate.
 */
async function createFollowUpGradingAfterNotPassed(
  grading: Grading,
  gradingDocId: string,
  eventCreatedAt?: string,
): Promise<void> {
  if (!grading.studentMemberDocId || !grading.level) return;

  const existing = await db
    .collection('gradings')
    .where('studentMemberDocId', '==', grading.studentMemberDocId)
    .get();
  const alreadyOpen = existing.docs.some((doc) => {
    const g = doc.data() as Grading;
    return (
      doc.id !== gradingDocId &&
      normalizeGradingLevel(g.level) === normalizeGradingLevel(grading.level) &&
      g.status !== GradingStatus.Passed &&
      g.status !== GradingStatus.NotPassed
    );
  });
  if (alreadyOpen) {
    logger.info(
      `Grading ${gradingDocId}: student already has an open ${grading.level} grading; ` +
        `no follow-up created.`,
    );
    return;
  }

  const followUp: Grading = {
    ...initGrading(),
    studentMemberId: grading.studentMemberId,
    studentMemberDocId: grading.studentMemberDocId,
    level: grading.level,
    status: GradingStatus.AwaitingRequest,
    // The fee was paid for the failed attempt and is charged once per level.
    paymentStatus: PaymentStatus.PaidOther,
    paymentNote: 'Free retake after Not-Passed grading',
    orderId: '',
    gradingPurchaseDate: new Date().toISOString().split('T')[0],
  };

  const ref = db.collection('gradings').doc();
  followUp.docId = ref.id;
  await ref.set({ ...followUp, lastUpdated: FieldValue.serverTimestamp() });

  logger.info(
    `Grading ${gradingDocId} not passed and paid: created follow-up grading ${ref.id} ` +
      `for ${grading.level}.`,
  );

  await createNotification(grading.studentMemberDocId, {
    docId: `${ref.id}_grading_purchased`,
    markdown:
      `🥋 A new **${grading.level}** grading is ready for you to try again — no ` +
      `headquarters fee to pay. [Open your grading](/gradings/${ref.id}) to choose ` +
      `your instructor when you are ready.`,
    createdAt: eventCreatedAt || new Date().toISOString(),
    dismissed: false,
    kind: NotificationKind.GradingPurchased,
    data: { gradingDocId: ref.id, level: grading.level },
  });
}

/**
 * Mirror a grading document to an instructor's gradings sub-collection.
 * Path: /instructors/{instructorMemberDocId}/gradings/{gradingDocId}
 */
export async function mirrorGradingToInstructor(
  gradingDocId: string,
  grading: Grading,
  instructorId: string,
): Promise<void> {
  const instructorMemberDocId = await findInstructorMemberDocId(instructorId);
  if (!instructorMemberDocId) {
    logger.warn(
      `Could not find instructor member doc for instructorId ${instructorId} to mirror grading ${gradingDocId}`,
    );
    return;
  }
  const ref = db
    .collection('instructors')
    .doc(instructorMemberDocId)
    .collection('gradings')
    .doc(gradingDocId);
  await ref.set(grading);
}

/**
 * Remove a grading document from an instructor's gradings sub-collection.
 */
export async function removeGradingFromInstructor(
  gradingDocId: string,
  instructorId: string,
  trigger?: CascadedDeletionTrigger,
): Promise<void> {
  const instructorMemberDocId = await findInstructorMemberDocId(instructorId);
  if (!instructorMemberDocId) {
    logger.warn(
      `Could not find instructor member doc for instructorId ${instructorId} to remove grading ${gradingDocId}`,
    );
    return;
  }
  const ref = db
    .collection('instructors')
    .doc(instructorMemberDocId)
    .collection('gradings')
    .doc(gradingDocId);
  const snap = await ref.get();
  if (snap.exists) {
    const effectiveTrigger: CascadedDeletionTrigger = trigger || {
      kind: DeletionTriggerKind.Cascaded,
      cascadeCase: CascadeCase.GradingDeleted,
      sourceCollection: 'gradings',
      sourceDocId: gradingDocId,
    };
    await recordDeletionLog(
      db,
      `instructors_${instructorMemberDocId}_gradings`,
      gradingDocId,
      snap.data() as GradingFsDoc,
      effectiveTrigger,
      DeletionSource.CloudFunctionTrigger,
    );
  }
  await ref.delete();
}

/**
 * Mirror a grading document to a school's gradings sub-collection.
 * Path: /schools/{schoolId}/gradings/{gradingDocId}
 */
async function mirrorGradingToSchool(
  gradingDocId: string,
  grading: Grading,
  schoolId: string,
): Promise<void> {
  const ref = db
    .collection('schools')
    .doc(schoolId)
    .collection('gradings')
    .doc(gradingDocId);
  await ref.set(grading);
}

/**
 * Remove a grading document from a school's gradings sub-collection.
 */
async function removeGradingFromSchool(
  gradingDocId: string,
  schoolId: string,
  trigger?: CascadedDeletionTrigger,
): Promise<void> {
  const ref = db
    .collection('schools')
    .doc(schoolId)
    .collection('gradings')
    .doc(gradingDocId);
  const snap = await ref.get();
  if (snap.exists) {
    const effectiveTrigger: CascadedDeletionTrigger = trigger || {
      kind: DeletionTriggerKind.Cascaded,
      cascadeCase: CascadeCase.GradingDeleted,
      sourceCollection: 'gradings',
      sourceDocId: gradingDocId,
    };
    await recordDeletionLog(
      db,
      `schools_${schoolId}_gradings`,
      gradingDocId,
      snap.data() as GradingFsDoc,
      effectiveTrigger,
      DeletionSource.CloudFunctionTrigger,
    );
  }
  await ref.delete();
}

// The member docIds of an event's organizer + managers, plus the event title.
interface EventManagers {
  docIds: string[];
  title: string;
}

/**
 * Resolve the member docIds of the owner and managers of a linked event, plus
 * the event title (for notification messages). Returns an empty result when the
 * eventDocId is empty or the event document no longer exists. Grading-manager
 * status for event staff is derived live from these (never cached on the
 * grading), so unlinking/relinking automatically revokes/grants access.
 */
async function resolveEventManagers(
  eventDocId: string | undefined,
): Promise<EventManagers> {
  if (!eventDocId) return { docIds: [], title: '' };
  const snap = await db.collection('events').doc(eventDocId).get();
  if (!snap.exists) return { docIds: [], title: '' };
  const data = snap.data() || {};
  const docIds = [data.ownerDocId, ...(data.managerDocIds || [])].filter(
    (id) => id && id !== '',
  ) as string[];
  return { docIds: [...new Set(docIds)], title: data.title || '' };
}

/** Look up a member's display name by their Firestore doc ID. */
async function getMemberName(
  memberDocId: string | undefined,
  fallback: string,
): Promise<string> {
  if (!memberDocId) return fallback;
  const snap = await db.collection('members').doc(memberDocId).get();
  return snap.exists ? snap.data()?.name || fallback : fallback;
}

/**
 * Resolve a member's display name from a Firestore doc ID, falling back to the
 * human-readable memberId when the doc ID is missing or doesn't resolve. Some
 * gradings carry only a studentMemberId, so we look up by that too.
 */
async function getMemberNameByDocIdOrMemberId(
  memberDocId: string | undefined,
  memberId: string | undefined,
): Promise<string> {
  if (memberDocId) {
    const snap = await db.collection('members').doc(memberDocId).get();
    if (snap.exists && snap.data()?.name) return snap.data()!.name;
  }
  if (memberId) {
    const cleanMemberId = String(memberId || '').trim().toUpperCase();
    if (cleanMemberId) {
      const q = await db
        .collection('members')
        .where('memberId', '==', cleanMemberId)
        .limit(1)
        .get();
      if (!q.empty && q.docs[0].data()?.name) return q.docs[0].data().name;
    }
  }
  return '';
}

/**
 * Resolve the denormalized display-name snapshots cached on a grading: the
 * student's name and the primary grading instructor's name. Returns '' for
 * either when the referenced member can't be found. See the Grading.studentName
 * / gradingInstructorName fields for why these are cached.
 */
async function resolveGradingNames(
  grading: Grading,
): Promise<{ studentName: string; gradingInstructorName: string }> {
  const studentName = await getMemberNameByDocIdOrMemberId(
    grading.studentMemberDocId,
    grading.studentMemberId,
  );
  let gradingInstructorName = '';
  if (grading.gradingInstructorId) {
    const instructorMemberDocId = await findInstructorMemberDocId(
      grading.gradingInstructorId,
    );
    gradingInstructorName = await getMemberName(instructorMemberDocId, '');
  }
  return { studentName, gradingInstructorName };
}

/**
 * Whether the member with this doc ID is an admin member profile.
 *
 * Security Note: We check `snap.data()?.isAdmin === true` on the member document itself.
 * In Firestore security rules, non-admin owners and school managers are strictly denied
 * from setting or modifying `isAdmin` on member documents (only admins can write it).
 * We NEVER check `member.emails` against `/acl/{email}` here, because any member can add
 * contact aliases to their `emails` array, which must never confer administrative privileges.
 */
async function isMemberAdmin(memberDocId: string | undefined): Promise<boolean> {
  if (!memberDocId) return false;
  const snap = await db.collection('members').doc(memberDocId).get();
  return snap.exists ? snap.data()?.isAdmin === true : false;
}

/**
 * The student's member document for a grading: by `studentMemberDocId`, or —
 * for older gradings that only carry the human-readable id — by
 * `studentMemberId`. undefined when neither resolves.
 */
async function resolveStudentRef(
  grading: Grading,
): Promise<admin.firestore.DocumentReference | undefined> {
  if (grading.studentMemberDocId) {
    return db.collection('members').doc(grading.studentMemberDocId);
  }
  const memberId = String(grading.studentMemberId || '').trim().toUpperCase();
  if (!memberId) return undefined;
  const q = await db.collection('members').where('memberId', '==', memberId).limit(1).get();
  return q.empty ? undefined : q.docs[0].ref;
}

/**
 * Whether the student has any completed (passed/not-passed) gradings — other
 * than `excludeDocId` — that are not yet paid. Used to block requesting a new
 * grading until outstanding payments are settled.
 *
 * Queries by `studentMemberDocId` only (a single-field equality, served by the
 * automatic index — no composite index needed) and filters status + payment in
 * memory. A student has few gradings, so this is cheap. Filtering `paymentStatus`
 * in code (rather than adding it to the query) also keeps legacy docs that
 * predate the field treated as paid (see `isGradingPaid`), and avoids a 3-field
 * composite index.
 */
async function hasOutstandingUnpaidGradings(
  studentMemberDocId: string,
  excludeDocId: string,
): Promise<boolean> {
  if (!studentMemberDocId) return false;
  const snap = await db
    .collection('gradings')
    .where('studentMemberDocId', '==', studentMemberDocId)
    .get();
  return snap.docs.some((d) => {
    if (d.id === excludeDocId) return false;
    const g = d.data() as Grading;
    const completed =
      g.status === GradingStatus.Passed || g.status === GradingStatus.NotPassed;
    return completed && !isGradingPaid(g);
  });
}

async function getPrimaryInstructorId(memberDocId: string | undefined): Promise<string | undefined> {
  if (!memberDocId) return undefined;
  const snap = await db.collection('members').doc(memberDocId).get();
  if (snap.exists) {
    return snap.data()?.primaryInstructorId;
  }
  return undefined;
}

/**
 * Resolve the student's primary instructor (sifu) to notify about a grading
 * action, plus the student's display name. Returns undefined (i.e. don't
 * notify) when the student has no resolvable primary instructor, or when the
 * sifu is the member who performed the action (`actorMemberDocId`) or is the
 * student themselves. `actorMemberDocId` is who accepted or recorded the
 * result, so the sifu is never notified about their own action.
 *
 * story: docs/user-stories/grading-sifu-notifications.md
 */
async function resolvePrimaryInstructorToNotify(
  grading: Grading,
  actorMemberDocId: string,
): Promise<{ sifuMemberDocId: string; studentName: string } | undefined> {
  const primaryInstructorId = await getPrimaryInstructorId(grading.studentMemberDocId);
  if (!primaryInstructorId) return undefined;
  const sifuMemberDocId = await findInstructorMemberDocId(primaryInstructorId);
  if (!sifuMemberDocId) return undefined;
  if (sifuMemberDocId === actorMemberDocId) return undefined;
  if (sifuMemberDocId === grading.studentMemberDocId) return undefined;
  const studentName = await getMemberName(grading.studentMemberDocId, 'Your student');
  return { sifuMemberDocId, studentName };
}

/**
 * Mirror the grading to all relevant instructors (primary + managers + sifu).
 */
async function mirrorGradingToAllInstructors(
  gradingDocId: string,
  grading: Grading,
): Promise<void> {
  const primaryInstructor = await getPrimaryInstructorId(grading.studentMemberDocId);
  const instructorIds = new Set([
    grading.gradingInstructorId,
    ...gradingManagerIdsOf(grading),
    primaryInstructor
  ].filter((id) => id && id !== '') as string[]);

  for (const instructorId of instructorIds) {
    await mirrorGradingToInstructor(gradingDocId, grading, instructorId);
  }
}

/**
 * Remove the grading from all relevant instructors (primary + managers + sifu).
 */
async function removeGradingFromAllInstructors(
  gradingDocId: string,
  grading: Grading,
): Promise<void> {
  const primaryInstructor = await getPrimaryInstructorId(grading.studentMemberDocId);
  const instructorIds = new Set([
    grading.gradingInstructorId,
    ...gradingManagerIdsOf(grading),
    primaryInstructor
  ].filter((id) => id && id !== '') as string[]);

  const trigger: CascadedDeletionTrigger = {
    kind: DeletionTriggerKind.Cascaded,
    cascadeCase: CascadeCase.GradingDeleted,
    sourceCollection: 'gradings',
    sourceDocId: gradingDocId,
    sourceName: grading.studentName ? `${grading.studentName} (${grading.level})` : grading.level,
  };

  for (const instructorId of instructorIds) {
    await removeGradingFromInstructor(gradingDocId, instructorId, trigger);
  }
}

/**
 * Notify a set of event organizers/managers that they have been added as (or
 * removed as) managers of a grading because it was linked to (or unlinked from)
 * their event. Skips the student themselves.
 */
async function notifyEventManagers(
  memberDocIds: string[],
  added: boolean,
  grading: Grading,
  gradingDocId: string,
  studentName: string,
  event: EventManagers,
  eventDocId: string,
  eventCreatedAt?: string,
): Promise<void> {
  const gradingHref = `/gradings/${gradingDocId}`;
  const createdAt = eventCreatedAt || new Date().toISOString();
  for (const memberDocId of memberDocIds) {
    if (memberDocId === grading.studentMemberDocId) continue;
    const msg = added
      ? `You are now a manager of **${studentName}**'s grading for **${grading.level}**, ` +
        `linked to your event **${event.title}**. ` +
        `[Open the grading](${gradingHref}) to accept or record the result.`
      : `**${studentName}** has unlinked their grading for **${grading.level}** from your event ` +
        `**${event.title}**, so they are no longer requesting you as one of its grading managers.`;
    await createNotification(memberDocId, {
      markdown: msg,
      createdAt,
      dismissed: false,
      kind: added
        ? NotificationKind.GradingManagerAdded
        : NotificationKind.GradingManagerRemoved,
      data: {
        gradingDocId,
        studentName,
        level: grading.level,
        eventDocId,
        eventTitle: event.title,
      },
    });
  }
}

/**
 * Tells the student their grading(s) are ready, ONE notification per order:
 * an order that bought several levels creates several gradings (and fires this
 * once per grading), so the notification is keyed by the order and rewritten
 * each time to list every grading that order has created so far. Once all the
 * order's gradings exist, it lists them all. A grading not from an order gets
 * its own notification.
 */
async function notifyGradingsPurchased(
  grading: Grading,
  gradingDocId: string,
  eventCreatedAt?: string,
): Promise<void> {
  let gradings: Array<Grading & { docId: string }> = [{ ...grading, docId: gradingDocId }];
  if (grading.orderId) {
    const snap = await db
      .collection('gradings')
      .where('orderId', '==', grading.orderId)
      .get();
    gradings = snap.docs
      .map((d) => ({ ...(d.data() as Grading), docId: d.id }))
      .filter(
        (g) =>
          g.studentMemberDocId === grading.studentMemberDocId &&
          g.status !== GradingStatus.RequiresReview,
      )
      .sort((a, b) => progressionIndex(a.level) - progressionIndex(b.level));
    if (!gradings.some((g) => g.docId === gradingDocId)) {
      gradings.push({ ...grading, docId: gradingDocId });
    }
  }

  const awaitingInstructor = gradings.every((g) => g.status === GradingStatus.AwaitingRequest);
  const links = gradings
    .map((g) => `[${g.level}](/gradings/${g.docId})`)
    .join(', ');
  const single = gradings.length === 1;
  const msg = awaitingInstructor
    ? `🥋 Your ${single ? 'grading' : 'gradings'} for ${links} ${single ? 'is' : 'are'} ready! ` +
      `Next step: open ${single ? 'it' : 'each one'} to choose the instructor who will grade you and send your request.` +
      (single ? '' : ' Gradings bought ahead can be requested now; results are recorded in order.')
    : `🥋 Your ${single ? 'grading' : 'gradings'} for ${links} ${single ? 'has' : 'have'} been set up. ` +
      `Open ${single ? 'it' : 'each one'} to track progress.`;
  await createNotification(grading.studentMemberDocId, {
    // Keyed by the order (or grading docId for non-order gradings), so retries and
    // multi-level orders leave one notification.
    docId: grading.orderId
      ? `${grading.orderId}_grading_purchased`
      : `${gradingDocId}_grading_purchased`,
    markdown: msg,
    createdAt: eventCreatedAt || new Date().toISOString(),
    dismissed: false,
    kind: NotificationKind.GradingPurchased,
    data: {
      gradingDocId: gradings[0].docId,
      level: gradings.map((g) => g.level).join(', '),
    },
  });
}

// ---------------------------------------------------------------
// Firestore triggers
// ---------------------------------------------------------------

export const onGradingCreated = onDocumentCreated(
  'gradings/{gradingId}',
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const eventCreatedAt = event.time || new Date().toISOString();
    const grading = snap.data() as Grading;
    grading.docId = snap.id;
    const gradingDocId = snap.id;

    // Cache the student/instructor display names so non-admin viewers (who can't
    // read members/instructors) see names instead of IDs. Set on the in-memory
    // grading first so the mirrored copies below carry the names too, then write
    // them back to the source doc if they were missing/stale. The write-back
    // re-fires onGradingUpdated, which re-resolves and finds them unchanged.
    const resolvedNames = await resolveGradingNames(grading);
    grading.studentName = resolvedNames.studentName;
    grading.gradingInstructorName = resolvedNames.gradingInstructorName;

    // Mirror to all instructors (primary + managers)
    await mirrorGradingToAllInstructors(gradingDocId, grading);

    // Mirror to school if set
    if (grading.schoolId) {
      await mirrorGradingToSchool(gradingDocId, grading, grading.schoolId);
    }

    // Add grading to the student's gradingDocIds. A grading whose student
    // record doesn't exist (e.g. deleted, or a bad docId) is logged rather than
    // left to throw: an unhandled error kills the function instance, taking
    // any other in-flight trigger work down with it.
    if (grading.studentMemberDocId) {
      try {
        await db
          .collection('members')
          .doc(grading.studentMemberDocId)
          .update({
            gradingDocIds: FieldValue.arrayUnion(gradingDocId),
          });
      } catch (err) {
        logger.warn(
          `Grading ${gradingDocId}: could not add it to student ${grading.studentMemberDocId}'s gradingDocIds`,
          { err },
        );
      }
    }

    // Notify the student that their grading was purchased, guiding them to the
    // next step. Skipped when the grading still needs admin review (it isn't
    // yet actionable by the student), has no linked student, or is a free retake
    // (createFollowUpGradingAfterNotPassed already wrote the tailored retake notice).
    const isAutoRetake = grading.paymentNote === 'Free retake after Not-Passed grading';
    if (grading.studentMemberDocId && grading.status !== GradingStatus.RequiresReview && !isAutoRetake) {
      await notifyGradingsPurchased(grading, gradingDocId, eventCreatedAt);
    }

    // Notify the instructor of new request
    if (grading.status === GradingStatus.AwaitingAcceptance && grading.gradingInstructorId) {
      const instructorMemberDocId = await findInstructorMemberDocId(grading.gradingInstructorId);
      if (instructorMemberDocId) {
        const studentSnap = await db.collection('members').doc(grading.studentMemberDocId).get();
        const studentName = studentSnap.exists ? (studentSnap.data()?.name || 'A student') : 'A student';
        const msg = `**${studentName}** has requested you to grade them for **${grading.level}**.`;
        await createNotification(
          instructorMemberDocId,
          {
            markdown: msg,
            createdAt: eventCreatedAt,
            dismissed: false,
            kind: NotificationKind.GradingRequestsYouAsInstructor,
            data: {
              gradingDocId,
              studentName,
              level: grading.level,
            },
          }
        );
        await sendGradingEmail(instructorMemberDocId, TransactionalEmailKey.GradingRequestReceived, {
          studentName,
          gradingLevel: grading.level,
          gradingEventName: grading.gradingEvent || 'Individual Grading',
          gradingUrl: `https://app.iliqchuan.com/gradings/${gradingDocId}`,
        });
      }

      // Also notify the student's primary instructor (sifu), unless they are the
      // selected grading instructor (already notified above).
      const primaryInstructorId = await getPrimaryInstructorId(grading.studentMemberDocId);
      if (primaryInstructorId && primaryInstructorId !== grading.gradingInstructorId) {
        const sifu = await resolvePrimaryInstructorToNotify(
          grading,
          grading.statusChangedByMemberDocId,
        );
        if (sifu) {
          const gradingHref = `/gradings/${gradingDocId}`;
          const instructorName = await getMemberName(
            await findInstructorMemberDocId(grading.gradingInstructorId),
            'another instructor',
          );
          await createNotification(sifu.sifuMemberDocId, {
            markdown:
              `Your student **${sifu.studentName}** has requested a grading for **${grading.level}** ` +
              `from **${instructorName}**. [Open the grading](${gradingHref}).`,
            createdAt: eventCreatedAt,
            dismissed: false,
            kind: NotificationKind.GradingRequestsYouAsInstructor,
            data: {
              gradingDocId,
              studentName: sifu.studentName,
              level: grading.level,
            },
          });
        }
      }
    }

    // If the grading is created already linked to an event, notify the event's
    // organizer and managers that they are now managers of this grading.
    if (grading.gradingEventDocId) {
      const eventManagers = await resolveEventManagers(grading.gradingEventDocId);
      if (eventManagers.docIds.length > 0) {
        const studentName = await getMemberName(grading.studentMemberDocId, 'A student');
        await notifyEventManagers(
          eventManagers.docIds,
          true,
          grading,
          gradingDocId,
          studentName,
          eventManagers,
          grading.gradingEventDocId,
          eventCreatedAt,
        );
      }
    }

    // Persist the cached names to the source grading if they weren't already
    // stored (e.g. the client created the doc without them).
    const storedStudentName = (snap.data() as Grading).studentName || '';
    const storedInstructorName = (snap.data() as Grading).gradingInstructorName || '';
    if (
      storedStudentName !== grading.studentName ||
      storedInstructorName !== grading.gradingInstructorName
    ) {
      await snap.ref.update({
        studentName: grading.studentName,
        gradingInstructorName: grading.gradingInstructorName,
      });
    }

    logger.info(`Grading ${gradingDocId} created and mirrored.`);
  },
);

export const onGradingUpdated = onDocumentUpdated(
  'gradings/{gradingId}',
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const eventCreatedAt = event.time || new Date().toISOString();
    const grading = snap.after.data() as Grading;
    grading.docId = snap.after.id;
    const previous = snap.before.data() as Grading;
    previous.docId = snap.before.id;
    const gradingDocId = snap.after.id;

    // Enforce "settle outstanding payments before requesting again": a non-admin
    // student may not move a grading into AwaitingAcceptance (i.e. request an
    // instructor) while they have other completed gradings that aren't paid.
    // Revert such a request and notify the student. Admins are exempt. The revert
    // re-fires this trigger with a non-AwaitingAcceptance status, so it does not
    // loop. story: docs/user-stories/grading-unpaid-request-guard.md
    if (
      grading.status === GradingStatus.AwaitingAcceptance &&
      previous.status !== GradingStatus.AwaitingAcceptance &&
      grading.studentMemberDocId
    ) {
      const actorIsAdmin = await isMemberAdmin(grading.statusChangedByMemberDocId);
      if (!actorIsAdmin) {
        const blocked = await hasOutstandingUnpaidGradings(
          grading.studentMemberDocId,
          gradingDocId,
        );
        if (blocked) {
          await snap.after.ref.update({
            status: previous.status,
            gradingInstructorId: previous.gradingInstructorId,
            lastUpdated: FieldValue.serverTimestamp(),
          });
          await createNotification(grading.studentMemberDocId, {
            markdown:
              `Your grading request for **${grading.level}** could not be sent: you have a ` +
              `completed grading that hasn't been paid for yet. Please settle that first, ` +
              `then request again.`,
            createdAt: eventCreatedAt,
            dismissed: false,
            kind: NotificationKind.GradingUnpaid,
            data: { gradingDocId, level: grading.level },
          });
          logger.info(
            `Grading ${gradingDocId} request reverted: student ${grading.studentMemberId} ` +
              `has outstanding unpaid completed gradings.`,
          );
          return;
        }
      }
    }

    // A result cannot be recorded without the date the grading took place: that
    // date is half the grading's reference (see `gradingDisplayId`), and a
    // result with no date cannot be placed in the student's history. Revert and
    // tell whoever tried. The revert re-fires this trigger with a non-final
    // status, so it does not loop.
    const becameFinalised =
      (grading.status === GradingStatus.Passed ||
        grading.status === GradingStatus.NotPassed) &&
      previous.status !== grading.status;
    if (becameFinalised && !grading.gradingEventDate) {
      await snap.after.ref.update({
        status: previous.status,
        lastUpdated: FieldValue.serverTimestamp(),
      });
      const actorDocId =
        grading.statusChangedByMemberDocId || grading.studentMemberDocId;
      if (actorDocId) {
        await createNotification(actorDocId, {
          markdown:
            `The result for the **${grading.level}** grading could not be saved: ` +
            `the grading event date is missing. Please set the date the grading ` +
            `took place, then record the result again.`,
          createdAt: eventCreatedAt,
          dismissed: false,
          kind: NotificationKind.GradingNeedsEventDate,
          data: { gradingDocId, level: grading.level },
        });
      }
      logger.info(
        `Grading ${gradingDocId} result reverted to ${previous.status}: no gradingEventDate set.`,
      );
      return;
    }

    // Gradings may be bought, requested and accepted ahead, but they are graded
    // in sequence: a result can only be recorded once every earlier level in the
    // progression is achieved on the student's record. Revert otherwise and tell
    // whoever tried. Admins are exempt (e.g. entering historical gradings). The
    // student's levels read here are also the levels they held going into this
    // result, so they refresh the level snapshot below.
    let levelsAtResult:
      | { studentLevelAtAcceptance: string; applicationLevelAtAcceptance: string }
      | undefined;
    if (becameFinalised) {
      const studentRef = await resolveStudentRef(grading);
      const studentSnap = studentRef ? await studentRef.get() : undefined;
      const student = studentSnap?.data() as Member | undefined;
      if (studentRef && student) {
        // The member's other gradings: an earlier level passed and paid counts
        // even before its trigger has updated the member record (two levels
        // graded at the same event), see `levelsBlockingResult`.
        const otherGradings = (
          await db.collection('gradings').where('studentMemberDocId', '==', studentRef.id).get()
        ).docs
          .filter((d) => d.id !== gradingDocId)
          .map((d) => d.data() as Grading);
        const missing = levelsBlockingResult(
          grading.level,
          student.studentLevel || '',
          student.applicationLevel || '',
          otherGradings,
        );
        if (
          missing.length > 0 &&
          !(await isMemberAdmin(grading.statusChangedByMemberDocId))
        ) {
          await snap.after.ref.update({
            status: previous.status,
            lastUpdated: FieldValue.serverTimestamp(),
          });
          // Tell whoever recorded the result. A write with no recorded actor
          // (e.g. a misconfigured script) is only logged — the student did
          // nothing, so they are not notified.
          if (grading.statusChangedByMemberDocId) {
            await createNotification(grading.statusChangedByMemberDocId, {
              markdown:
                `The result for the **${grading.level}** grading could not be saved: ` +
                `**${missing.join(', ')}** must be passed first. Gradings can be ` +
                `booked ahead, but results are recorded in order.`,
              createdAt: eventCreatedAt,
              dismissed: false,
              kind: NotificationKind.GradingNeedsEarlierLevels,
              data: { gradingDocId, level: grading.level },
            });
          }
          logger.info(
            `Grading ${gradingDocId} result reverted to ${previous.status}: ` +
              `earlier levels not yet passed (${missing.join(', ')}); ` +
              `actor "${grading.statusChangedByMemberDocId || '(none)'}".`,
          );
          return;
        }
        // The levels the student held going into this result, counting earlier
        // gradings already passed and paid (their member update may still be
        // in flight).
        const held = levelsIncludingPassedGradings(
          student.studentLevel || '',
          student.applicationLevel || '',
          otherGradings,
        );
        levelsAtResult = {
          studentLevelAtAcceptance: held.studentLevel,
          applicationLevelAtAcceptance: held.applicationLevel,
        };
      }
    }

    // Re-resolve the cached display names from the current student/instructor so
    // they stay in sync on every update. Set on the in-memory grading first so
    // the sub-collection mirrors below carry the fresh names. Captured stored
    // values are compared at the end to decide whether a write-back is needed
    // (the write-back re-fires this trigger, which then finds them unchanged).
    const storedStudentName = grading.studentName || '';
    const storedInstructorName = grading.gradingInstructorName || '';
    const resolvedNames = await resolveGradingNames(grading);
    grading.studentName = resolvedNames.studentName;
    grading.gradingInstructorName = resolvedNames.gradingInstructorName;

    // Determine which instructor IDs changed
    const previousPrimaryInstructor = await getPrimaryInstructorId(previous.studentMemberDocId);
    const currentPrimaryInstructor = await getPrimaryInstructorId(grading.studentMemberDocId);

    const previousInstructorIds = new Set(
      [previous.gradingInstructorId, ...gradingManagerIdsOf(previous), previousPrimaryInstructor].filter(
        (id) => id && id !== '',
      ) as string[],
    );
    const currentInstructorIds = new Set(
      [grading.gradingInstructorId, ...gradingManagerIdsOf(grading), currentPrimaryInstructor].filter(
        (id) => id && id !== '',
      ) as string[],
    );

    // Remove from instructors no longer associated
    for (const id of previousInstructorIds) {
      if (!currentInstructorIds.has(id)) {
        const trigger: CascadedDeletionTrigger = {
          kind: DeletionTriggerKind.Cascaded,
          cascadeCase: CascadeCase.GradingInstructorChanged,
          sourceCollection: 'gradings',
          sourceDocId: gradingDocId,
          sourceName: grading.studentName ? `${grading.studentName} (${grading.level})` : grading.level,
        };
        await removeGradingFromInstructor(gradingDocId, id, trigger);
      }
    }
    // Mirror to all current instructors (update the cached copy)
    for (const id of currentInstructorIds) {
      await mirrorGradingToInstructor(gradingDocId, grading, id);
    }

    // Selected instructors notifications and de-duplication (excluding student's primary instructor)
    const previousSelected = new Set(
      [previous.gradingInstructorId, ...gradingManagerIdsOf(previous)].filter(
        (id) => id && id !== '',
      ) as string[],
    );
    const currentSelected = new Set(
      [grading.gradingInstructorId, ...gradingManagerIdsOf(grading)].filter(
        (id) => id && id !== '',
      ) as string[],
    );

    const addedSelected = [...currentSelected].filter((id) => !previousSelected.has(id));
    const removedSelected = [...previousSelected].filter((id) => !currentSelected.has(id));

    if (addedSelected.length > 0 || removedSelected.length > 0) {
      const studentSnap = await db.collection('members').doc(grading.studentMemberDocId).get();
      const studentName = studentSnap.exists ? (studentSnap.data()?.name || 'A student') : 'A student';

      for (const id of addedSelected) {
        const instructorMemberDocId = await findInstructorMemberDocId(id);
        if (instructorMemberDocId) {
          const isMain = grading.gradingInstructorId === id;
          const role = isMain ? 'grading instructor' : 'grading manager';
          const msg = `You have been assigned as the **${role}** to grade **${studentName}** for **${grading.level}**.`;
          await createNotification(
            instructorMemberDocId,
            {
              markdown: msg,
              createdAt: eventCreatedAt,
              dismissed: false,
              kind: NotificationKind.GradingManagerAdded,
              data: {
                gradingDocId,
                studentName,
                level: grading.level,
              },
            }
          );
        }
      }

      for (const id of removedSelected) {
        const instructorMemberDocId = await findInstructorMemberDocId(id);
        if (instructorMemberDocId) {
          const msg = `You have been removed as a grading manager for **${studentName}**'s grading for **${grading.level}**.`;
          await createNotification(
            instructorMemberDocId,
            {
              markdown: msg,
              createdAt: eventCreatedAt,
              dismissed: false,
              kind: NotificationKind.GradingManagerRemoved,
              data: {
                gradingDocId,
                studentName,
                level: grading.level,
              },
            }
          );
        }
      }
    }

    // Handle school change
    if (previous.schoolId && previous.schoolId !== grading.schoolId) {
      const trigger: CascadedDeletionTrigger = {
        kind: DeletionTriggerKind.Cascaded,
        cascadeCase: CascadeCase.GradingSchoolChanged,
        sourceCollection: 'gradings',
        sourceDocId: gradingDocId,
        sourceName: grading.studentName ? `${grading.studentName} (${grading.level})` : grading.level,
      };
      await removeGradingFromSchool(gradingDocId, previous.schoolId, trigger);
    }
    if (grading.schoolId) {
      await mirrorGradingToSchool(gradingDocId, grading, grading.schoolId);
    }

    // Update the student's level once a grading is BOTH passed and paid. This
    // fires when the grading just became passed (and is already paid) or when an
    // already-passed grading is later marked paid — so an unpaid pass does not
    // promote the student until payment is recorded.
    const isPaid = isGradingPaid(grading);
    const becamePassed =
      grading.status === GradingStatus.Passed && previous.status !== GradingStatus.Passed;
    const becamePaidWhilePassed =
      grading.status === GradingStatus.Passed && isPaid && !isGradingPaid(previous);
    if (
      grading.status === GradingStatus.Passed &&
      isPaid &&
      (becamePassed || becamePaidWhilePassed) &&
      grading.studentMemberId &&
      grading.level
    ) {
      // Backend defense (CRIT-1): Verify the student did not self-promote to Passed (unless admin)
      const actorIsAdmin = await isMemberAdmin(grading.statusChangedByMemberDocId);
      if (
        !actorIsAdmin &&
        grading.studentMemberDocId &&
        grading.statusChangedByMemberDocId &&
        grading.studentMemberDocId === grading.statusChangedByMemberDocId
      ) {
        logger.error(
          `Security violation: Student ${grading.studentMemberId} (${grading.studentMemberDocId}) attempted self-promotion to Passed on grading ${gradingDocId}. Level update blocked.`,
        );
        return;
      }

      // Look up the student by their human-readable memberId
      const cleanMemberId = String(grading.studentMemberId || '').trim().toUpperCase();
      const studentQuery = cleanMemberId
        ? await db
            .collection('members')
            .where('memberId', '==', cleanMemberId)
            .limit(1)
            .get()
        : null;
      if (studentQuery && !studentQuery.empty) {
        const studentDoc = studentQuery.docs[0];
        // Member level fields hold the track position ('3', 'Entry'), never the
        // grading's label. The award is transactional and only ever raises the
        // level, so two gradings passed close together can't pull it down.
        const level = toGradingLevel(grading.level);
        if (level) {
          const outcome = await awardGradingLevel(db, studentDoc.ref, level);
          logger.info(
            `Student ${grading.studentMemberId} awarded ${level} from grading ${gradingDocId}: ${outcome}.`,
          );
        } else {
          logger.warn(
            `Grading ${gradingDocId} passed for "${grading.level}", which is not a syllabus level; ` +
              `student ${grading.studentMemberId} level not changed.`,
          );
        }
      } else {
        logger.warn(
          `Could not find student with memberId ${grading.studentMemberId} to update level.`,
        );
      }
    } else if (becamePassed && !isPaid) {
      logger.info(
        `Grading ${gradingDocId} passed but not paid (status ${grading.paymentStatus}); ` +
          `student ${grading.studentMemberId} level NOT updated until payment is recorded.`,
      );
    }

    // Not passed: give the student a fresh grading for the same level so they
    // can try again. Only once the failed attempt is paid for — either it was
    // already paid when the result was recorded, or the payment lands later.
    const becameNotPassed =
      grading.status === GradingStatus.NotPassed &&
      previous.status !== GradingStatus.NotPassed;
    const becamePaidWhileNotPassed =
      grading.status === GradingStatus.NotPassed && isPaid && !isGradingPaid(previous);
    if (isPaid && (becameNotPassed || becamePaidWhileNotPassed)) {
      await createFollowUpGradingAfterNotPassed(grading, gradingDocId, eventCreatedAt);
    } else if (becameNotPassed && !isPaid) {
      logger.info(
        `Grading ${gradingDocId} not passed but not paid (status ${grading.paymentStatus}); ` +
          `follow-up grading for ${grading.level} deferred until payment is recorded.`,
      );
    }

    // Notify the student when their grading result is recorded.
    if (grading.studentMemberDocId) {
      const gradingHref = `/gradings/${gradingDocId}`;
      if (
        grading.status === GradingStatus.Passed &&
        previous.status !== GradingStatus.Passed
      ) {
        await createNotification(
          grading.studentMemberDocId,
          {
            markdown:
              `🎉 Congratulations! You passed your grading for **${grading.level}**. ` +
              `Wonderful work — savour the moment, and enjoy the journey ahead. ` +
              `[See your instructor's notes](${gradingHref}).`,
            createdAt: eventCreatedAt,
            dismissed: false,
            kind: NotificationKind.GradingPassed,
            data: {
              gradingDocId,
              level: grading.level,
            },
          }
        );
        await sendGradingEmail(grading.studentMemberDocId, TransactionalEmailKey.GradingPassed, {
          gradingLevel: grading.level,
          gradingEventName: grading.gradingEvent || 'Individual Grading',
          notes: grading.resultNotes || '',
          gradingUrl: `https://app.iliqchuan.com/gradings/${gradingDocId}`,
        });
        // Also notify the student's primary instructor (sifu), unless they are
        // the one who recorded the result.
        // story: docs/user-stories/grading-sifu-notifications.md
        const sifu = await resolvePrimaryInstructorToNotify(
          grading,
          grading.statusChangedByMemberDocId,
        );
        if (sifu) {
          await createNotification(sifu.sifuMemberDocId, {
            markdown:
              `🎉 Your student **${sifu.studentName}** passed their grading for **${grading.level}**. ` +
              `[See the result](${gradingHref}).`,
            createdAt: eventCreatedAt,
            dismissed: false,
            kind: NotificationKind.GradingPassed,
            data: {
              gradingDocId,
              level: grading.level,
            },
          });
        }
      } else if (
        grading.status === GradingStatus.NotPassed &&
        previous.status !== GradingStatus.NotPassed
      ) {
        await createNotification(
          grading.studentMemberDocId,
          {
            markdown:
              `🙏 Your grading result for **${grading.level}** is in. Not quite this time — ` +
              `but every grading is a step forward, and your instructor's notes will help guide your practice. ` +
              `You will be able to try again without having to repay the headquarters grading registration fee. ` +
              `[Read your feedback](${gradingHref}) and keep going!`,
            createdAt: eventCreatedAt,
            dismissed: false,
            kind: NotificationKind.GradingNotPassed,
            data: {
              gradingDocId,
              level: grading.level,
            },
          }
        );
        await sendGradingEmail(grading.studentMemberDocId, TransactionalEmailKey.GradingNotPassed, {
          gradingLevel: grading.level,
          gradingEventName: grading.gradingEvent || 'Individual Grading',
          notes: grading.resultNotes || '',
          gradingUrl: `https://app.iliqchuan.com/gradings/${gradingDocId}`,
        });
        // Also notify the student's primary instructor (sifu), unless they are
        // the one who recorded the result.
        // story: docs/user-stories/grading-sifu-notifications.md
        const sifu = await resolvePrimaryInstructorToNotify(
          grading,
          grading.statusChangedByMemberDocId,
        );
        if (sifu) {
          await createNotification(sifu.sifuMemberDocId, {
            markdown:
              `Your student **${sifu.studentName}**'s grading result for **${grading.level}** is in: ` +
              `not passed this time. The student will be able to try again without having to repay the headquarters grading registration fee. [See the result](${gradingHref}).`,
            createdAt: eventCreatedAt,
            dismissed: false,
            kind: NotificationKind.GradingNotPassed,
            data: {
              gradingDocId,
              level: grading.level,
            },
          });
        }
      }
    }

    // Handle student change: update gradingDocIds on member docs
    if (previous.studentMemberDocId !== grading.studentMemberDocId) {
      // Remove from previous student
      if (previous.studentMemberDocId) {
        await db
          .collection('members')
          .doc(previous.studentMemberDocId)
          .update({
            gradingDocIds:
              FieldValue.arrayRemove(gradingDocId),
          });
      }
      // Add to new student
      if (grading.studentMemberDocId) {
        await db
          .collection('members')
          .doc(grading.studentMemberDocId)
          .update({
            gradingDocIds:
              FieldValue.arrayUnion(gradingDocId),
          });
      }
    }

    // Notify student if instructor accepted grading request
    if (
      grading.status === GradingStatus.AwaitingGrading &&
      previous.status === GradingStatus.AwaitingAcceptance &&
      grading.studentMemberDocId
    ) {
      const instructorMemberDocId = await findInstructorMemberDocId(grading.gradingInstructorId);
      let instructorName = 'Your instructor';
      if (instructorMemberDocId) {
        const instSnap = await db.collection('members').doc(instructorMemberDocId).get();
        instructorName = instSnap.exists ? (instSnap.data()?.name || 'Your instructor') : 'Your instructor';
      }
      const msg = `Sifu **${instructorName}** has accepted your grading request for **${grading.level}**!`;
      await createNotification(
        grading.studentMemberDocId,
        {
          markdown: msg,
          createdAt: eventCreatedAt,
          dismissed: false,
          kind: NotificationKind.GradingRequestAccepted,
          data: {
            gradingDocId,
            level: grading.level,
          },
        }
      );
      await sendGradingEmail(grading.studentMemberDocId, TransactionalEmailKey.GradingRequestAccepted, {
        instructorName,
        gradingLevel: grading.level,
        gradingEventName: grading.gradingEvent || 'Individual Grading',
        gradingDate: grading.gradingEventDate || 'TBD',
        gradingUrl: `https://app.iliqchuan.com/gradings/${gradingDocId}`,
      });

      // Also notify the student's primary instructor (sifu) that their
      // student's grading request was accepted, unless the sifu is the one who
      // accepted it. story: docs/user-stories/grading-sifu-notifications.md
      const sifu = await resolvePrimaryInstructorToNotify(
        grading,
        grading.acceptedByMemberDocId,
      );
      if (sifu) {
        const gradingHref = `/gradings/${gradingDocId}`;
        const acceptorName = grading.acceptedByName || 'a grading manager';
        await createNotification(sifu.sifuMemberDocId, {
          markdown:
            `Your student **${sifu.studentName}**'s grading request for **${grading.level}** ` +
            `has been accepted by **${acceptorName}**. [Open the grading](${gradingHref}).`,
          createdAt: eventCreatedAt,
          dismissed: false,
          kind: NotificationKind.GradingRequestAccepted,
          data: {
            gradingDocId,
            level: grading.level,
          },
        });
      }
    }

    // Notify student if instructor declined grading request
    if (
      grading.status === GradingStatus.Declined &&
      previous.status === GradingStatus.AwaitingAcceptance &&
      grading.studentMemberDocId
    ) {
      const instructorMemberDocId = await findInstructorMemberDocId(grading.gradingInstructorId);
      let instructorName = 'Your instructor';
      if (instructorMemberDocId) {
        const instSnap = await db.collection('members').doc(instructorMemberDocId).get();
        instructorName = instSnap.exists ? (instSnap.data()?.name || 'Your instructor') : 'Your instructor';
        // Cancel the declined instructor's notifications if any
        await cancelAndDismissGradingNotifications(
          instructorMemberDocId,
          gradingDocId,
          NotificationKind.GradingRequestsYouAsInstructor
        );
      }
      const msg = `Sifu **${instructorName}** has declined your grading request for **${grading.level}**. Please select a different instructor.`;
      await createNotification(
        grading.studentMemberDocId,
        {
          markdown: msg,
          createdAt: eventCreatedAt,
          dismissed: false,
          kind: NotificationKind.GradingRequestDeclined,
          data: {
            gradingDocId,
            level: grading.level,
          },
        }
      );
      await sendGradingEmail(grading.studentMemberDocId, TransactionalEmailKey.GradingRequestDeclined, {
        instructorName,
        gradingLevel: grading.level,
        notes: grading.declineNotes || '',
        gradingUrl: `https://app.iliqchuan.com/gradings/${gradingDocId}`,
      });
    }

    // Notify instructor if assigned/reassigned and is AwaitingAcceptance
    if (
      grading.status === GradingStatus.AwaitingAcceptance &&
      (previous.status !== GradingStatus.AwaitingAcceptance || previous.gradingInstructorId !== grading.gradingInstructorId) &&
      grading.gradingInstructorId
    ) {
      // Cancel previous instructor's notifications if any
      if (previous.gradingInstructorId && previous.gradingInstructorId !== grading.gradingInstructorId) {
        const oldInstructorMemberDocId = await findInstructorMemberDocId(previous.gradingInstructorId);
        if (oldInstructorMemberDocId) {
          await cancelAndDismissGradingNotifications(
            oldInstructorMemberDocId,
            gradingDocId,
            NotificationKind.GradingRequestsYouAsInstructor
          );
        }
      }

      const instructorMemberDocId = await findInstructorMemberDocId(grading.gradingInstructorId);
      if (instructorMemberDocId) {
        const studentSnap = await db.collection('members').doc(grading.studentMemberDocId).get();
        const studentName = studentSnap.exists ? (studentSnap.data()?.name || 'A student') : 'A student';
        const msg = `**${studentName}** has requested you to grade them for **${grading.level}**.`;
        await createNotification(
          instructorMemberDocId,
          {
            markdown: msg,
            createdAt: eventCreatedAt,
            dismissed: false,
            kind: NotificationKind.GradingRequestsYouAsInstructor,
            data: {
              gradingDocId,
              studentName,
              level: grading.level,
            },
          }
        );
        await sendGradingEmail(instructorMemberDocId, TransactionalEmailKey.GradingRequestReceived, {
          studentName,
          gradingLevel: grading.level,
          gradingEventName: grading.gradingEvent || 'Individual Grading',
          gradingUrl: `https://app.iliqchuan.com/gradings/${gradingDocId}`,
        });
      }
    }

    // Notify the student's primary instructor (sifu) when their student makes a
    // grading request — only on a fresh request (not reassignment), and not when
    // the sifu is the selected grading instructor (they already get the request
    // notification above). story: docs/user-stories/grading-sifu-notifications.md
    if (
      grading.status === GradingStatus.AwaitingAcceptance &&
      previous.status !== GradingStatus.AwaitingAcceptance &&
      grading.gradingInstructorId
    ) {
      const primaryInstructorId = await getPrimaryInstructorId(grading.studentMemberDocId);
      if (primaryInstructorId && primaryInstructorId !== grading.gradingInstructorId) {
        const sifu = await resolvePrimaryInstructorToNotify(
          grading,
          grading.statusChangedByMemberDocId,
        );
        if (sifu) {
          const gradingHref = `/gradings/${gradingDocId}`;
          const instructorName = await getMemberName(
            await findInstructorMemberDocId(grading.gradingInstructorId),
            'another instructor',
          );
          await createNotification(sifu.sifuMemberDocId, {
            markdown:
              `Your student **${sifu.studentName}** has requested a grading for **${grading.level}** ` +
              `from **${instructorName}**. [Open the grading](${gradingHref}).`,
            createdAt: eventCreatedAt,
            dismissed: false,
            kind: NotificationKind.GradingRequestsYouAsInstructor,
            data: {
              gradingDocId,
              studentName: sifu.studentName,
              level: grading.level,
            },
          });
        }
      }
    }

    // Handle event-link change: notify event organizers/managers that they have
    // gained or lost grading-manager status. Status is derived live from the
    // link (no cached field), so we only need to notify on the transition.
    if (previous.gradingEventDocId !== grading.gradingEventDocId) {
      const beforeEvent = await resolveEventManagers(previous.gradingEventDocId);
      const afterEvent = await resolveEventManagers(grading.gradingEventDocId);
      const added = afterEvent.docIds.filter((id) => !beforeEvent.docIds.includes(id));
      const removed = beforeEvent.docIds.filter((id) => !afterEvent.docIds.includes(id));
      if (added.length > 0 || removed.length > 0) {
        const studentName = await getMemberName(grading.studentMemberDocId, 'A student');
        await notifyEventManagers(
          added, true, grading, gradingDocId, studentName, afterEvent, grading.gradingEventDocId, eventCreatedAt,
        );
        await notifyEventManagers(
          removed, false, grading, gradingDocId, studentName, beforeEvent, previous.gradingEventDocId, eventCreatedAt,
        );
      }
    }

    // When a grading manager accepts the request, update the other managers'
    // "you are now a manager" notifications to say who accepted it.
    if (
      grading.status === GradingStatus.AwaitingGrading &&
      previous.status === GradingStatus.AwaitingAcceptance
    ) {
      await annotateManagerNotificationsWithAcceptor(grading, gradingDocId);
    }

    // Capture the student's level snapshot when the grading is accepted (moves
    // to AwaitingGrading), if not already captured. This is the authoritative
    // record of the level the student held going in, so we no longer infer it
    // from `grading.level`.
    const acceptedNow =
      grading.status === GradingStatus.AwaitingGrading &&
      previous.status !== GradingStatus.AwaitingGrading;
    const snapshotMissing =
      !grading.studentLevelAtAcceptance && !grading.applicationLevelAtAcceptance;
    let snapshotUpdate:
      | { studentLevelAtAcceptance: string; applicationLevelAtAcceptance: string }
      | undefined;
    if (acceptedNow && snapshotMissing && grading.studentMemberDocId) {
      const studentSnap = await db
        .collection('members')
        .doc(grading.studentMemberDocId)
        .get();
      if (studentSnap.exists) {
        const d = studentSnap.data() || {};
        snapshotUpdate = {
          studentLevelAtAcceptance: toStudentLevel(d.studentLevel as string),
          applicationLevelAtAcceptance: toApplicationLevel(d.applicationLevel as string),
        };
      }
    }

    // Write the refreshed cached names (and any acceptance level snapshot) back
    // to the source grading. Skipping the write when nothing changed stops the
    // trigger re-firing in a loop.
    const writeBack: Record<string, unknown> = {};
    if (storedStudentName !== grading.studentName) {
      writeBack.studentName = grading.studentName;
    }
    if (storedInstructorName !== grading.gradingInstructorName) {
      writeBack.gradingInstructorName = grading.gradingInstructorName;
    }
    if (snapshotUpdate) {
      writeBack.studentLevelAtAcceptance = snapshotUpdate.studentLevelAtAcceptance;
      writeBack.applicationLevelAtAcceptance = snapshotUpdate.applicationLevelAtAcceptance;
    }
    // A grading accepted ahead was snapshotted before its earlier levels were
    // passed; once its result is recorded, the levels held at that moment are
    // the meaningful "going in" levels, so they replace the acceptance snapshot.
    if (
      levelsAtResult &&
      (levelsAtResult.studentLevelAtAcceptance !== grading.studentLevelAtAcceptance ||
        levelsAtResult.applicationLevelAtAcceptance !== grading.applicationLevelAtAcceptance)
    ) {
      writeBack.studentLevelAtAcceptance = levelsAtResult.studentLevelAtAcceptance;
      writeBack.applicationLevelAtAcceptance = levelsAtResult.applicationLevelAtAcceptance;
    }
    if (Object.keys(writeBack).length > 0) {
      await snap.after.ref.update(writeBack);
    }

    logger.info(`Grading ${gradingDocId} updated and re-mirrored.`);
  },
);

/**
 * After a grading is accepted, find the other managers' GradingManagerAdded
 * notifications for this grading and append a note naming who accepted it.
 * Managers are: the event organizer/managers (derived live from the linked
 * event) plus the primary grading instructor and grading managers. The acceptor
 * (grading.acceptedByMemberDocId) is skipped.
 */
async function annotateManagerNotificationsWithAcceptor(
  grading: Grading,
  gradingDocId: string,
): Promise<void> {
  const acceptorName =
    grading.acceptedByName ||
    (await getMemberName(grading.acceptedByMemberDocId, 'A grading manager'));

  const managerDocIds = new Set<string>();
  const event = await resolveEventManagers(grading.gradingEventDocId);
  for (const id of event.docIds) managerDocIds.add(id);
  const instructorIds = [grading.gradingInstructorId, ...gradingManagerIdsOf(grading)].filter(
    (id) => id && id !== '',
  ) as string[];
  for (const instructorId of instructorIds) {
    const docId = await findInstructorMemberDocId(instructorId);
    if (docId) managerDocIds.add(docId);
  }
  managerDocIds.delete(grading.acceptedByMemberDocId);

  for (const memberDocId of managerDocIds) {
    const snap = await db
      .collection('members')
      .doc(memberDocId)
      .collection('notifications')
      .where('kind', '==', NotificationKind.GradingManagerAdded)
      .where('data.gradingDocId', '==', gradingDocId)
      .get();
    if (snap.empty) continue;
    const batch = db.batch();
    for (const doc of snap.docs) {
      const data = doc.data() as MemberNotification;
      if (data.markdown.includes('accepted by')) continue;
      batch.update(doc.ref, {
        markdown: `${data.markdown}\n\n_Accepted by **${acceptorName}**._`,
        lastUpdated: FieldValue.serverTimestamp(),
      });
    }
    await batch.commit();
  }
}

export const onGradingDeleted = onDocumentDeleted(
  'gradings/{gradingId}',
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const grading = snap.data() as Grading;
    grading.docId = snap.id;
    const gradingDocId = snap.id;

    // Remove from all instructors
    await removeGradingFromAllInstructors(gradingDocId, grading);

    // Remove from school if set
    if (grading.schoolId) {
      const trigger: CascadedDeletionTrigger = {
        kind: DeletionTriggerKind.Cascaded,
        cascadeCase: CascadeCase.GradingDeleted,
        sourceCollection: 'gradings',
        sourceDocId: gradingDocId,
        sourceName: grading.studentName ? `${grading.studentName} (${grading.level})` : grading.level,
      };
      await removeGradingFromSchool(gradingDocId, grading.schoolId, trigger);
    }

    // Remove grading from the student's gradingDocIds
    if (grading.studentMemberDocId) {
      await db
        .collection('members')
        .doc(grading.studentMemberDocId)
        .update({
          gradingDocIds: FieldValue.arrayRemove(gradingDocId),
        });
      // Cancel and dismiss the student's grading notifications
      await cancelAndDismissGradingNotifications(grading.studentMemberDocId, gradingDocId);
    }

    // Cancel and dismiss the instructors' grading notifications
    const instructorIds = new Set([
      grading.gradingInstructorId,
      ...gradingManagerIdsOf(grading),
    ].filter((id) => id && id !== '') as string[]);

    for (const id of instructorIds) {
      const instructorMemberDocId = await findInstructorMemberDocId(id);
      if (instructorMemberDocId) {
        await cancelAndDismissGradingNotifications(instructorMemberDocId, gradingDocId);
      }
    }

    // Cancel and dismiss event organizers'/managers' grading notifications.
    const linkedEvent = await resolveEventManagers(grading.gradingEventDocId);
    for (const memberDocId of linkedEvent.docIds) {
      await cancelAndDismissGradingNotifications(memberDocId, gradingDocId);
    }

    let actorInfo: DeletionLogActor = { email: 'unknown' };
    try {
      const existingTombstone = await db
        .collection('system')
        .doc('deletions')
        .collection('gradings')
        .doc(gradingDocId)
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
      logger.warn(`Could not read existing grading tombstone: ${e}`);
    }

    // 1. Audit log full document data snapshot to /deletion_logs
    await recordDeletionLog(
      db,
      'gradings',
      gradingDocId,
      snap.data() as GradingFsDoc,
      actorInfo,
      DeletionSource.CloudFunctionTrigger,
    );

    // 2. Tombstone
    await recordTombstone(db, 'gradings', gradingDocId, actorInfo);

    logger.info(`Grading ${gradingDocId} deleted, audit logged, and mirrors removed.`);
  },
);
