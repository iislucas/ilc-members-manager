import { FsTimestamp, GenericFsDoc, normalizeLastUpdated } from './base';
import {
  ApplicationLevel,
  GradingLevel,
  StudentLevel,
  toApplicationLevel,
  toStudentLevel,
  gradingProgression,
  progressionIndex,
  achievedGradingLevels,
  normalizeGradingLevel,
  toGradingLevel,
  unachievedEarlierLevels,
  studentLevelOf,
  applicationLevelOf,
  studentLevelRank,
  applicationLevelRank,
} from './curriculum';

export enum GradingStatus {
  /** Flagged for admin review (e.g. mismatch in automated processing). */
  RequiresReview = 'in-review',
  /** Initial state when purchased, waiting for student to select an instructor. */
  AwaitingRequest = 'pending',
  /** Student has requested grading, waiting for instructor to accept or decline. */
  AwaitingAcceptance = 'awaiting-instructor-acceptance',
  /** Instructor declined the request. Student should select a different instructor. */
  Declined = 'declined',
  /** Instructor has accepted, waiting for grading to happen and result to be recorded. */
  AwaitingGrading = 'awaiting-instructor-grading',
  /** Student passed the grading. */
  Passed = 'passed',
  /** Student did not pass the grading. */
  NotPassed = 'not-passed',
}

/** How a grading was paid for. A grading only updates the student's level once
 * it is paid (i.e. not `NotYetPaid`). */
export enum PaymentStatus {
  NotYetPaid = 'not-yet-paid',
  PaidBySquarespace = 'paid-by-squarespace',
  PaidByStripe = 'paid-by-stripe',
  PaidByCash = 'paid-by-cash',
  PaidOther = 'paid-other',
}

/** All payment statuses, for building selectors. */
export const PAYMENT_STATUSES = Object.values(PaymentStatus);

/** Human-readable labels for each payment status. */
export const PAYMENT_STATUS_LABELS: Record<PaymentStatus, string> = {
  [PaymentStatus.NotYetPaid]: 'Not yet paid',
  [PaymentStatus.PaidBySquarespace]: 'Paid online (Squarespace)',
  [PaymentStatus.PaidByStripe]: 'Paid online (Stripe)',
  [PaymentStatus.PaidByCash]: 'Paid (cash)',
  [PaymentStatus.PaidOther]: 'Paid (other)',
};

// Whether a grading counts as paid. Anything other than NotYetPaid is paid;
// undefined (un-backfilled docs) is treated as paid. Reads tolerate the raw
// string so it works on docs not run through firestoreDocToGrading (e.g. inside
// Cloud Function triggers).
export function isGradingPaid(g: { paymentStatus?: PaymentStatus | string }): boolean {
  return (g.paymentStatus ?? '') !== PaymentStatus.NotYetPaid;
}

/** The minimum shape needed to decide whether a grading still owes its HQ fee. */
export type UnpaidGradingCandidate = {
  level: string;
  status: GradingStatus | string;
  paymentStatus?: PaymentStatus | string;
};

// The gradings a member still owes the HQ fee for, earliest in
// `gradingProgression` first. See `nextGradingPayment` for how a payment picks
// among them.
//
// `NotPassed` attempts are excluded: that level is governed by the free-retake
// flow, and a payment must never be swallowed by a closed, failed attempt.
// Levels missing from `gradingProgression` sort last.
export function unpaidGradingsInProgressionOrder<T extends UnpaidGradingCandidate>(
  gradings: T[],
): T[] {
  return gradings
    .filter(
      (g) =>
        !!g.level && !isGradingPaid(g) && g.status !== GradingStatus.NotPassed,
    )
    .sort((a, b) => {
      const idxA = progressionIndex(a.level);
      const idxB = progressionIndex(b.level);
      return (idxA === -1 ? 999 : idxA) - (idxB === -1 ? 999 : idxB);
    });
}

/** What a grading payment applies to: a level, and the unpaid grading record at
 * that level when one already exists (otherwise the record must be created). */
export type NextGradingPayment<T> = {
  /** The level being paid for. '' when the whole progression is complete. */
  level: GradingLevel | '';
  /** The existing unpaid grading this payment settles, or null if none exists. */
  grading: T | null;
};

// The next grading a member owes a fee for, walking `gradingProgression` in
// order. This is the single rule behind both what the purchase page offers and
// what an incoming payment is applied to, so the level on the receipt and the
// grading that gets paid can never disagree.
//
// At each level, in order:
//   - an unpaid grading record means the fee is still owed → settle that record;
//   - an achieved level is done and paid for → keep walking;
//   - a paid, still-open grading has been bought already → keep walking, which
//     is what lets a student buy their following level in advance;
//   - `skipLevel` (a free retake the caller handles separately) → keep walking;
//   - otherwise this is the next level to buy, and no record exists for it yet.
//
// Returns `{ level: '', grading: null }` once every level has been achieved.
export function nextGradingPayment<T extends UnpaidGradingCandidate>(
  studentLevel: string,
  applicationLevel: string,
  gradings: T[],
  skipLevel = '',
): NextGradingPayment<T> {
  const achieved = achievedGradingLevels(studentLevel, applicationLevel);

  // Earliest-first, so a level with several unpaid records settles the oldest.
  const unpaidByLevel = new Map<GradingLevel, T>();
  for (const g of unpaidGradingsInProgressionOrder(gradings)) {
    const lvl = toGradingLevel(g.level);
    if (lvl && !unpaidByLevel.has(lvl)) unpaidByLevel.set(lvl, g);
  }

  const paidAndOpen = new Set<GradingLevel | null>(
    gradings
      .filter(
        (g) =>
          isGradingPaid(g) &&
          g.status !== GradingStatus.Passed &&
          g.status !== GradingStatus.NotPassed,
      )
      .map((g) => toGradingLevel(g.level)),
  );
  const skip = toGradingLevel(skipLevel);

  for (const level of gradingProgression) {
    const unpaid = unpaidByLevel.get(level);
    if (achieved.has(level)) {
      // An already-conducted (Passed) unpaid grading still owes its HQ fee even if
      // the member's level is already recorded; an unconducted open request at a
      // level the member already holds (e.g. after an admin corrected their level)
      // is superseded by the achieved level and does not owe another fee.
      if (unpaid && unpaid.status === GradingStatus.Passed) {
        return { level, grading: unpaid };
      }
      continue;
    }
    if (unpaid) return { level, grading: unpaid };
    if (paidAndOpen.has(level)) continue;
    if (level === skip) continue;
    return { level, grading: null };
  }
  return { level: '', grading: null };
}

// The level a member can retake for free, or '' if none: the earliest level
// along the progression that isn't achieved, has no open grading, and has a
// paid NotPassed attempt (the fee is charged once per level). An unpaid failed
// attempt still owes its fee, so it doesn't count.
export function freeRetakeLevel<T extends UnpaidGradingCandidate>(
  studentLevel: string,
  applicationLevel: string,
  gradings: T[],
): GradingLevel | '' {
  const achieved = achievedGradingLevels(studentLevel, applicationLevel);
  const atLevel = (level: GradingLevel) =>
    gradings.filter((g) => toGradingLevel(g.level) === level);
  for (const level of gradingProgression) {
    if (achieved.has(level)) continue;
    const here = atLevel(level);
    const open = here.some(
      (g) => g.status !== GradingStatus.Passed && g.status !== GradingStatus.NotPassed,
    );
    if (open) continue;
    if (here.some((g) => g.status === GradingStatus.NotPassed && isGradingPaid(g))) {
      return level;
    }
  }
  return '';
}

// The earlier levels that still block recording a result (passed / not
// passed) for a grading at `level`, in progression order; [] when it may be
// recorded. Gradings can be bought, requested and accepted ahead, but they are
// graded in order. An earlier level is satisfied when it is achieved on the
// member record, or when one of the member's gradings for it is passed and
// paid — the member record is only updated by a trigger after that, so
// counting the grading itself avoids a race when two levels are graded at the
// same event.
//
// A member whose record is out of sync with the progression (e.g. Student 5
// with no application levels) is therefore always able to grade their next
// level in the normal progression (here Application 1), and catches up level
// by level until back in sync.
export function levelsBlockingResult<T extends UnpaidGradingCandidate>(
  level: string,
  studentLevel: string,
  applicationLevel: string,
  gradings: T[],
): GradingLevel[] {
  const passedAndPaid = new Set(
    gradings
      .filter((g) => g.status === GradingStatus.Passed && isGradingPaid(g))
      .map((g) => toGradingLevel(g.level)),
  );
  return unachievedEarlierLevels(level, studentLevel, applicationLevel).filter(
    (earlier) => !passedAndPaid.has(earlier),
  );
}

// The member's levels on each track, raised by any of `gradings` that is
// passed and paid — i.e. the levels they effectively hold even if the trigger
// that updates the member record hasn't run yet. Returned in canonical form.
export function levelsIncludingPassedGradings<T extends UnpaidGradingCandidate>(
  studentLevel: string,
  applicationLevel: string,
  gradings: T[],
): { studentLevel: StudentLevel; applicationLevel: ApplicationLevel } {
  let student = toStudentLevel(studentLevel);
  let application = toApplicationLevel(applicationLevel);
  for (const g of gradings) {
    const level = toGradingLevel(g.level);
    if (!level || g.status !== GradingStatus.Passed || !isGradingPaid(g)) continue;
    const s = studentLevelOf(level);
    const a = applicationLevelOf(level);
    if (s !== StudentLevel.None && studentLevelRank(s) > studentLevelRank(student)) student = s;
    if (a !== ApplicationLevel.None && applicationLevelRank(a) > applicationLevelRank(application)) {
      application = a;
    }
  }
  return { studentLevel: student, applicationLevel: application };
}

// Every grading payment a member could still make, in the order they would be
// applied: the first entry is `nextGradingPayment`, the second is what would be
// next once the first is paid, and so on to the end of the progression. This is
// what lets a member buy several levels ahead in one checkout — each level
// offered is exactly the level that payment will settle or create.
//
// `skipLevel` is passed through to `nextGradingPayment` (a free retake the
// caller handles separately). Returns [] once every level has been achieved.
export function upcomingGradingPayments<T extends UnpaidGradingCandidate>(
  studentLevel: string,
  applicationLevel: string,
  gradings: T[],
  skipLevel = '',
): NextGradingPayment<T>[] {
  const result: NextGradingPayment<T>[] = [];
  // The member's gradings as they would be after paying for each level so far:
  // a settled unpaid grading is replaced by a paid one, and a new level gains a
  // paid, open grading — exactly what fulfillment would leave behind.
  let working: UnpaidGradingCandidate[] = [...gradings];
  for (;;) {
    const next = nextGradingPayment(studentLevel, applicationLevel, working, skipLevel);
    if (!next.level) break;
    // Simulated purchases are always paid, so an unpaid match is one of `gradings`.
    const settled = gradings.find((g) => g === next.grading) ?? null;
    result.push({ level: next.level, grading: settled });
    working = working.filter((g) => g !== next.grading);
    working.push({
      level: next.level,
      status: GradingStatus.AwaitingRequest,
      paymentStatus: PaymentStatus.PaidByStripe,
    });
  }
  return result;
}

// 32-bit FNV-1a. Deterministic across node and the browser, and good enough to
// spread order references evenly over the four digits below.
function fnv1aHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    // hash * 16777619, kept in 32-bit range without overflowing to a float.
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
  }
  return hash >>> 0;
}

// An order's reference ("Order Ref #" in the UI): the date the order was placed,
// then four digits derived from the real order reference (the Stripe invoice or
// session id, or the Squarespace order number).
//
//   orderDisplayNumber('2026-08-13T05:35:27Z', 'cs_live_a1b2') → '20260813-4713'
//
// It is stable for a given order, short enough to read out loud, and carries no
// information about the underlying account. The four digits are not unique on
// their own; the date is what separates two orders that happen to collide.
//
// Returns '' when there is no source reference, i.e. nothing was purchased —
// for example a grading an admin created by hand.
export function orderDisplayNumber(orderDate: string, sourceRef: string): string {
  const ref = (sourceRef || '').trim();
  if (!ref) return '';
  const date = (orderDate || '').trim();
  const day = /^\d{4}-\d{2}-\d{2}/.test(date)
    ? date.substring(0, 10).replace(/-/g, '')
    : '00000000';
  const digits = String(fnv1aHash(ref) % 10000).padStart(4, '0');
  return `${day}-${digits}`;
}

/** The minimum shape needed to derive a grading's reference. */
export type GradingIdCandidate = {
  docId: string;
  gradingEventDate?: string;
};

// A grading's reference ("Ref #" in the UI): the year and month the grading
// takes place, then the last four characters of its document id.
//
//   gradingDisplayId({ docId: 'k3Bq7ZmA5b1', gradingEventDate: '2026-08-13' })
//     → '202608-A5b1'
//
// It needs no order, so a grading paid for in cash — or created by an admin —
// has a reference like any other. The last four characters are lifted straight
// from the document id, so an admin can find the grading from a reference a
// student quotes. They are not unique on their own; the year and month are what
// separate two gradings whose ids end the same way.
//
// Returns '' until the grading event date is set, since the date is half the
// reference. A grading cannot be marked passed or not-passed without that date
// (see `onGradingUpdated`), so every finished grading has a reference.
export function gradingDisplayId(grading: GradingIdCandidate): string {
  const docId = (grading.docId || '').trim();
  const date = (grading.gradingEventDate || '').trim();
  if (!docId || !/^\d{4}-\d{2}/.test(date)) return '';
  return `${date.substring(0, 7).replace('-', '')}-${docId.slice(-4)}`;
}

export function getPrettyGradingStatus(status: GradingStatus): string {
  switch (status) {
    case GradingStatus.AwaitingRequest:
      return '(1) Awaiting instructor selection';
    case GradingStatus.AwaitingAcceptance:
      return '(2) Awaiting instructor acceptance';
    case GradingStatus.AwaitingGrading:
      return '(3) Awaiting grading & instructor notes';
    case GradingStatus.Declined:
      return '(1b) (Declined) Awaiting instructor re-selection';
    case GradingStatus.Passed:
      return '(4a) Passed';
    case GradingStatus.NotPassed:
      return '(4b) Not passed this time';
    case GradingStatus.RequiresReview:
      return '(0) Required admin review';
    default:
      return status;
  }
}

// Firestore path: /gradings/{doc-id}
export type Grading = {
  docId: string; // Firestore document ID, UNIQUE, auto-generated.
  lastUpdated: string; // ISO string: YYYY-MM-DD; Converted from server Timestamp.

  gradingPurchaseDate: string; // YYYY-MM-DD, the date the grading was purchased.
  orderId: string; // The order ID that created this grading, or '' if manual.
  // The level the grading is aimed for: a `GradingLevel` ('Student Entry',
  // 'Student 3', 'Application 2', …) for every syllabus grading — normalised on
  // read and write (see `normalizeGradingLevel`). Typed as string only because
  // a grading for something outside the syllabus keeps its own label; use
  // `toGradingLevel(level)` wherever the syllabus level matters.
  level: string;
  gradingInstructorId: string; // The instructorId (human readable) of the grading instructor.
  // The instructorIds (human readable) of the grading managers. Grading managers
  // have the same edit permissions as the primary instructor (they can accept,
  // record results, and re-assign the primary instructor). In the UI this is
  // displayed as "Grading Managers".
  gradingManagerIds: string[];
  // How the grading was paid for. Order-created gradings are PaidBySquarespace; a
  // grading only updates the student's level once paid (anything but NotYetPaid).
  // Editable by grading managers/instructors/admins (not the student). Undefined
  // (un-backfilled docs) is treated as paid. See `isGradingPaid`.
  paymentStatus: PaymentStatus;
  // Free-form note about payment (e.g. who collected cash, reference). Visible to
  // managers/instructors/admins only.
  paymentNote: string;
  // Snapshot of the student's student/application levels at the moment the
  // grading was accepted (status → AwaitingGrading), refreshed when the result
  // is recorded (a grading accepted ahead is graded only once earlier levels
  // are achieved, so the levels held at result time are what it went in with).
  // Lets us show/validate the level the student held going in without
  // re-inferring it from `level`. '' when not yet captured.
  studentLevelAtAcceptance: StudentLevel;
  applicationLevelAtAcceptance: ApplicationLevel;
  schoolId: string; // The human-readable schoolId where the grading was conducted. Optional.
  schoolDocId: string; // The Firestore doc ID of the school where the grading was conducted.
  studentMemberId: string; // The human-readable memberId of the student being graded.
  studentMemberDocId: string; // The Firestore doc ID of the student member document.
  // Denormalized display-name snapshots, kept in sync by the grading triggers
  // (see on-grading-update.ts) on every create/update. They let non-admin
  // viewers — who cannot read the members/instructors collections — see the
  // student and primary instructor names instead of bare IDs. Plain `name`
  // values; the UI still formats them with the IDs it already has on the
  // grading. '' until first resolved (e.g. the member doc isn't found).
  studentName: string; // Display name of the student at the last create/update.
  gradingInstructorName: string; // Display name of the primary grading instructor.
  status: GradingStatus; // See GradingStatus enum for details.
  gradingEventDate: string; // YYYY-MM-DD, set when grading is conducted.
  gradingEvent: string; // Text string for event/location/date of the grading.
  gradingEventDocId: string; // Firestore doc ID of the linked IlcEvent, or '' if not linked.
  notes: string; // Any notes about the grading.
  studentNotes: string; // Optional note from the student when requesting the grading.
  instructorAcceptedDate: string; // YYYY-MM-DD, date the instructor accepted.
  // Who accepted the grading request (a distinct milestone — the manager who
  // took it on). Set when the status moves to AwaitingGrading; cleared if it is
  // later declined. '' if never accepted. The name is a denormalized snapshot so
  // it displays without a member lookup.
  acceptedByMemberDocId: string; // Firestore doc ID of the accepting member.
  acceptedByName: string; // Display name of the accepting member at the time.
  // Who most recently changed the grading's status via the workflow (accept,
  // decline, revert, record result). Used to show "Declined by X" and to tell
  // co-managers who acted. Distinct from acceptedBy*: this tracks the latest
  // status transition regardless of kind. '' until the first status change.
  statusChangedByMemberDocId: string; // Firestore doc ID of the member who acted.
  statusChangedByName: string; // Display name of that member at the time.
  resultNotes: string; // Notes from the grading/assigned instructor to the student after grading.
  declineNotes: string; // Notes from the instructor explaining why they declined.
  reviewIssue: string; // Store the issue/reason when grading processing requires admin review.
};

export type GradingFsDoc = Omit<Grading, 'lastUpdated' | 'docId'> & {
  lastUpdated: FsTimestamp;
};

export function initGrading(): Grading {
  return {
    docId: '',
    lastUpdated: new Date().toISOString(),
    gradingPurchaseDate: '',
    orderId: '',
    level: '',
    gradingInstructorId: '',
    gradingManagerIds: [],
    paymentStatus: PaymentStatus.PaidOther,
    paymentNote: '',
    studentLevelAtAcceptance: StudentLevel.None,
    applicationLevelAtAcceptance: ApplicationLevel.None,
    schoolId: '',
    schoolDocId: '',
    studentMemberId: '',
    studentMemberDocId: '',
    studentName: '',
    gradingInstructorName: '',
    status: GradingStatus.AwaitingRequest,
    gradingEventDate: '',
    gradingEvent: '',
    gradingEventDocId: '',
    notes: '',
    studentNotes: '',
    instructorAcceptedDate: '',
    acceptedByMemberDocId: '',
    acceptedByName: '',
    statusChangedByMemberDocId: '',
    statusChangedByName: '',
    resultNotes: '',
    declineNotes: '',
    reviewIssue: '',
  };
}

export function firestoreDocToGrading(doc: GenericFsDoc): Grading {
  const docData = doc.data() as GradingFsDoc;
  const lastUpdated = normalizeLastUpdated(docData.lastUpdated);
  const grading = { ...initGrading(), ...docData, lastUpdated, docId: doc.id };
  // Legacy spellings ('Entry Level', 'Student Level 3', '3', …) read as the
  // canonical `GradingLevel`.
  grading.level = normalizeGradingLevel(grading.level || '');
  grading.studentLevelAtAcceptance = toStudentLevel(grading.studentLevelAtAcceptance);
  grading.applicationLevelAtAcceptance = toApplicationLevel(grading.applicationLevelAtAcceptance);
  const rawData = docData as unknown as Partial<Grading>;
  grading.gradingManagerIds = rawData.gradingManagerIds ?? [];
  // Undefined `paymentStatus` (un-backfilled docs) is treated as paid (PaidOther).
  grading.paymentStatus = rawData.paymentStatus ?? PaymentStatus.PaidOther;
  return grading;
}

// Read a grading's grading-manager instructorIds. A thin accessor kept for call
// sites that work with raw/partial grading data and need the default-[] guard.
export function gradingManagerIdsOf(
  g: { gradingManagerIds?: string[] },
): string[] {
  return g.gradingManagerIds ?? [];
}

/**
 * Shared validation message when trying to save a finalised grading result
 * (`Passed` or `NotPassed`) without a `gradingEventDate`. Mirrors the server-side
 * guard in `onGradingUpdated` so forms prevent silent reverts before saving.
 */
export const GRADING_EVENT_DATE_REQUIRED_ERROR =
  'A grading event date is required before marking a grading as Passed or Not Passed. ' +
  'Select a listed event or set the date under Event, then save again.';

/**
 * Returns true when `status` is a finalised result (`Passed` or `NotPassed`)
 * and `gradingEventDate` is empty/whitespace.
 */
export function gradingMissingEventDateForResult(
  status: GradingStatus | string | undefined,
  gradingEventDate: string | undefined,
): boolean {
  const isFinalResult =
    status === GradingStatus.Passed || status === GradingStatus.NotPassed;
  return isFinalResult && !(gradingEventDate || '').trim();
}

