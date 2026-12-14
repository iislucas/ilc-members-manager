/* grading-progress.ts
 *
 * Displays the grading workflow as a 3-step progress indicator with
 * role-aware, editable inline forms. Each viewer (student, grading
 * instructor, assigned instructor, admin) sees a contextual message
 * plus the form fields they need to fill in for the current step.
 *
 * Steps:
 *   1. Request — student selects an instructor, adds notes and optionally
 *      picks a grading event/date.
 *   2. Accept — instructor accepts, optionally assigning a delegate and
 *      setting the grading event/date.
 *   3. Grading — grading/assigned instructor records Passed/NotPassed
 *      with result notes and confirms the date.
 */

import {
  Component,
  ChangeDetectionStrategy,
  input,
  output,
  inject,
  computed,
  signal,
  effect,
} from '@angular/core';
import { nextGradingLevel, previousGradingLevel, normalizeGradingLevel, instructorCanAssessLevel, studentLevelLabel, applicationLevelLabel } from '../../../functions/src/data-model/curriculum';
import { IlcEvent } from '../../../functions/src/data-model/events';
import { Grading, GradingStatus, gradingManagerIdsOf, isGradingPaid, gradingDisplayId, levelsBlockingResult, PaymentStatus, PAYMENT_STATUSES, PAYMENT_STATUS_LABELS } from '../../../functions/src/data-model/gradings';
import { InstructorPublicData, Member } from '../../../functions/src/data-model/members';
import { NgTemplateOutlet } from '@angular/common';
import { IconComponent } from '../icons/icon.component';
import {
  StepTrackComponent,
  StepState,
  StepTrackItem,
} from '../step-track/step-track';
import { SpinnerComponent } from '../spinner/spinner.component';
import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService } from '../firebase-state.service';
import { InstructorSelectorComponent } from '../instructor-selector/instructor-selector';
import { RoutingService } from '../routing.service';
import { AppPathPatterns, Views } from '../app.config';
import { GradingEventInputComponent, GradingEventDetails } from '../grading-event-input/grading-event-input';
import { MemberProfileLinkService } from '../member-profile-link.service';
import { environment } from '../../environments/environment';
import { createLiveFormSync } from '../live-form-sync';
import { RemoteUpdateBannerComponent } from '../remote-update-banner/remote-update-banner';



@Component({
  selector: 'app-grading-progress',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    NgTemplateOutlet,
    IconComponent,
    SpinnerComponent,
    InstructorSelectorComponent,
    GradingEventInputComponent,
    StepTrackComponent,
    RemoteUpdateBannerComponent,
  ],
  templateUrl: './grading-progress.html',
  styleUrl: './grading-progress.scss',
})
export class GradingProgressComponent {
  Views = Views;
  private firebaseState = inject(FirebaseStateService);
  public dataService = inject(DataManagerService);
  public routingService = inject(RoutingService<AppPathPatterns>);
  private profileLinks = inject(MemberProfileLinkService);

  grading = input.required<Grading>();
  /** Live async save state from parent (e.g. GradingViewComponent). */
  saving = input<boolean>(false);
  /** Error message from parent if the last save failed. */
  saveError = input<string | null>(null);
  gradingUpdated = output<Partial<Grading>>();

  GradingStatus = GradingStatus;

  /**
   * The 1—2—3 track at the top of the workflow. A step already completed stays
   * "done" even while a later one is stalled; a status flagged for admin review
   * shows every unfinished step as "review" rather than inviting action on it.
   */
  gradingSteps = computed<StepTrackItem[]>(() => {
    const status = this.grading().status;
    const requiresReview = status === GradingStatus.RequiresReview;
    const stateOf = (done: boolean, current: boolean): StepState => {
      if (done) return 'done';
      if (requiresReview) return 'review';
      return current ? 'current' : 'todo';
    };

    const accepted =
      status === GradingStatus.AwaitingGrading ||
      status === GradingStatus.Passed ||
      status === GradingStatus.NotPassed;
    const graded =
      status === GradingStatus.Passed || status === GradingStatus.NotPassed;

    return [
      {
        label: 'Request',
        state: stateOf(
          accepted || status === GradingStatus.AwaitingAcceptance,
          status === GradingStatus.AwaitingRequest ||
            status === GradingStatus.Declined,
        ),
      },
      {
        label: 'Accepted',
        state: stateOf(accepted, status === GradingStatus.AwaitingAcceptance),
      },
      {
        label: 'Grading',
        state: stateOf(graded, status === GradingStatus.AwaitingGrading),
      },
    ];
  });



  // --- User role checks ---
  userIsAdmin = computed(() => this.firebaseState.user()?.isAdmin ?? false);

  userIsStudent = computed(() => {
    const user = this.firebaseState.user();
    if (!user) return false;
    return this.grading().studentMemberDocId === user.member.docId;
  });

  // The event this grading is linked to (if any), loaded live by gradingEventDocId.
  // Used to derive event-organizer/manager grading-manager status.
  private linkedEvent = signal<IlcEvent | undefined>(undefined);
  private _loadLinkedEvent = effect(async () => {
    const docId = this.grading().gradingEventDocId;
    if (!docId) {
      this.linkedEvent.set(undefined);
      return;
    }
    this.linkedEvent.set(await this.dataService.getEventById(docId));
  });

  // True when the current user is the organizer or a manager of the linked
  // event. Such users become managers of the grading (derived live from the
  // link, never cached on the grading).
  userIsEventManager = computed(() => {
    const user = this.firebaseState.user();
    const event = this.linkedEvent();
    if (!user || !event) return false;
    const docId = user.member.docId;
    return event.ownerDocId === docId || (event.managerDocIds || []).includes(docId);
  });

  // Returns true for the primary instructor, for grading managers (stored in
  // `gradingManagerIds`), and for the organizer/managers of a linked event. All
  // share the same edit permissions.
  userIsGradingInstructor = computed(() => {
    const user = this.firebaseState.user();
    if (!user) return false;
    if (this.userIsEventManager()) return true;
    if (!user.member.instructorId) return false;
    return user.member.instructorId === this.grading().gradingInstructorId ||
      gradingManagerIdsOf(this.grading()).includes(user.member.instructorId);
  });

  // Can the current user record a result?
  canRecordResult = computed(
    () => this.userIsGradingInstructor(),
  );

  // Can the current user accept the request (grading instructor)?
  canAccept = computed(
    () => this.userIsGradingInstructor() && (this.grading().status === GradingStatus.AwaitingAcceptance || this.grading().status === GradingStatus.Declined),
  );

  // The student's member record, looked up by docId. Available to admins/school
  // The student's member record, looked up by docId. Available to the logged-in
  // student themselves, to admins/school managers (via `members`), and to the
  // grading instructor for their own students (via `myStudents`).
  private studentMember = computed<Member | undefined>(() => {
    const docId = this.grading().studentMemberDocId;
    if (!docId) return undefined;
    const user = this.firebaseState.user();
    if (user && user.member.docId === docId) {
      return user.member;
    }
    return (
      this.dataService.getMemberByDocId(docId) ??
      this.dataService.getMyStudent(docId)
    );
  });

  // Whether a result (passed / not passed) has been recorded.
  isFinalised = computed(() => {
    const status = this.grading().status;
    return status === GradingStatus.Passed || status === GradingStatus.NotPassed;
  });

  // The student/application levels that the grading-out-of-order check is
  // measured against.
  //
  // Once a result is recorded we use the snapshot on the grading
  // (`studentLevelAtAcceptance` / `applicationLevelAtAcceptance`, refreshed
  // server-side when the result is recorded) so a completed grading isn't
  // flagged "out of order" just because the student has since levelled up.
  // While the grading is in flight, the student's live member levels are used
  // when known: a grading accepted ahead was snapshotted before its earlier
  // levels were passed, so its snapshot is stale. undefined when neither is
  // available.
  orderBasisLevels = computed<
    { studentLevel: string; applicationLevel: string } | undefined
  >(() => {
    const g = this.grading();
    const hasSnapshot = !!(g.studentLevelAtAcceptance || g.applicationLevelAtAcceptance);
    const m = this.studentMember();
    if (m && !this.isFinalised()) {
      return {
        studentLevel: m.studentLevel || '',
        applicationLevel: m.applicationLevel || '',
      };
    }
    if (hasSnapshot) {
      return {
        studentLevel: g.studentLevelAtAcceptance || '',
        applicationLevel: g.applicationLevelAtAcceptance || '',
      };
    }
    if (!m) return undefined;
    return {
      studentLevel: m.studentLevel || '',
      applicationLevel: m.applicationLevel || '',
    };
  });

  // For a grading still in flight: the earlier levels in the progression the
  // student has not yet achieved, from their live member record. Gradings may
  // be bought, requested and accepted ahead, but a result can only be recorded
  // once this is empty. [] when the grading is finalised or the member record
  // isn't readable by this viewer — the acceptance snapshot may be stale, so it
  // is never used to block; the server enforces the rule regardless.
  earlierLevelsToPass = computed<string[]>(() => {
    if (this.isFinalised()) return [];
    const m = this.studentMember();
    if (!m) return [];
    return levelsBlockingResult(
      this.grading().level,
      m.studentLevel || '',
      m.applicationLevel || '',
      this.studentGradingsVisibleToViewer(),
    );
  });

  // The student's other gradings this viewer can see (their own gradings for a
  // student, the gradings they manage for an instructor, all for an admin).
  // An earlier level passed and paid here counts straight away, before its
  // trigger has updated the member record — the same rule the server applies.
  private studentGradingsVisibleToViewer = computed<Grading[]>(() => {
    const g = this.grading();
    const byId = new Map<string, Grading>();
    for (const set of [
      this.dataService.gradings,
      this.dataService.myGradings,
      this.dataService.myGradingsAssessed,
    ]) {
      for (const other of set.entries()) {
        if (other.docId !== g.docId && other.studentMemberDocId === g.studentMemberDocId) {
          byId.set(other.docId, other);
        }
      }
    }
    return [...byId.values()];
  });

  // Recording a result waits for earlier levels to be achieved. Admins are
  // exempt (matching the server-side check in onGradingUpdated).
  resultBlockedByEarlierLevels = computed(
    () => !this.userIsAdmin() && this.earlierLevelsToPass().length > 0,
  );

  // Tooltip for the Mark as Passed / Not Passed buttons: why they are disabled,
  // or '' when they are enabled.
  resultButtonTitle = computed(() => {
    if (this.isDirty()) return 'Save or discard your changes first';
    if (this.gradingDateMissing()) return 'Set the grading date first';
    if (this.resultBlockedByEarlierLevels()) {
      return `${this.earlierLevelsToPass().join(', ')} must be passed first`;
    }
    return '';
  });

  // Formatted student level from orderBasisLevels, e.g. 'Student 3'.
  formattedBasisStudentLevel = computed(
    () => studentLevelLabel(this.orderBasisLevels()?.studentLevel) || 'Student None',
  );

  // Formatted application level from orderBasisLevels (empty string if none)
  formattedBasisApplicationLevel = computed(() =>
    applicationLevelLabel(this.orderBasisLevels()?.applicationLevel),
  );

  // e.g. "from: Student 1" or "from: Student 5, Application 1"
  fromLevelsDisplay = computed(() => {
    const s = this.formattedBasisStudentLevel();
    const a = this.formattedBasisApplicationLevel();
    if (a) {
      return `from: ${s}, ${a}`;
    }
    return `from: ${s}`;
  });

  // The level the student should grade for next, from the progression. '' when
  // the basis levels aren't known (no snapshot and member record not loaded).
  studentNextGradingLevel = computed(() => {
    const basis = this.orderBasisLevels();
    if (!basis) return '';
    return nextGradingLevel(basis.studentLevel, basis.applicationLevel);
  });

  // Whether this grading is the student's next grading in the progression. A
  // grading may only be accepted or requested when it is. When the basis levels
  // aren't known we can't verify, so we don't block (returns true).
  isNextGrading = computed(() => {
    const next = this.studentNextGradingLevel();
    if (!next) return true;
    return (
      normalizeGradingLevel(this.grading().level) ===
      normalizeGradingLevel(next)
    );
  });

  // True only when this grading is the current active (in-progress/unfinalized)
  // next grading for the member.
  isActiveNextGrading = computed(() => {
    const g = this.grading();
    if (
      g.status === GradingStatus.Passed ||
      g.status === GradingStatus.NotPassed
    ) {
      return false;
    }
    return this.isNextGrading();
  });

  // If the student already has an open/pending grading for their next level,
  // find its docId so we can link directly to it.
  nextGradingDocId = computed(() => {
    const next = this.studentNextGradingLevel();
    if (!next) return null;
    const nextNorm = normalizeGradingLevel(next);
    const gradings = this.dataService.myGradings.entries();
    const match = gradings.find(
      (g) =>
        normalizeGradingLevel(g.level) === nextNorm &&
        g.status !== GradingStatus.Passed &&
        g.status !== GradingStatus.NotPassed,
    );
    return match ? match.docId : null;
  });

  // Href link to the student's next grading (either their existing grading view
  // or the purchase next grading page).
  nextGradingHref = computed(() => {
    const docId = this.nextGradingDocId();
    if (docId) {
      return this.routingService.hrefForView(Views.GradingView, {
        gradingId: docId,
      });
    }
    return this.routingService.hrefForView(Views.NextGrading, {});
  });

  // Retake creation state for students on Not-Passed gradings
  isCreatingRetake = signal(false);
  retakeError = signal<string | null>(null);

  // Active in-progress retake for this grading level (if already created)
  activeRetakeDocId = computed(() => {
    const g = this.grading();
    if (g.status !== GradingStatus.NotPassed) return null;
    const gradings = this.dataService.myGradings.entries();
    const match = gradings.find(
      (other) =>
        other.docId !== g.docId &&
        normalizeGradingLevel(other.level) === normalizeGradingLevel(g.level) &&
        other.status !== GradingStatus.Passed &&
        other.status !== GradingStatus.NotPassed,
    );
    return match ? match.docId : null;
  });

  // Whether the student has passed this level in a subsequent attempt
  hasPassedLevelSince = computed(() => {
    const g = this.grading();
    if (g.status !== GradingStatus.NotPassed) return false;
    const gradings = this.dataService.myGradings.entries();
    return gradings.some(
      (other) =>
        other.docId !== g.docId &&
        normalizeGradingLevel(other.level) === normalizeGradingLevel(g.level) &&
        other.status === GradingStatus.Passed,
    );
  });

  // Student can initiate a free retake directly from this Not-Passed grading
  canRequestRetake = computed(() => {
    const g = this.grading();
    return (
      this.userIsStudent() &&
      g.status === GradingStatus.NotPassed &&
      !this.activeRetakeDocId() &&
      !this.hasPassedLevelSince()
    );
  });

  async requestRetake(): Promise<void> {
    const g = this.grading();
    const mDocId = g.studentMemberDocId;
    if (!mDocId || !g.level) return;
    this.isCreatingRetake.set(true);
    this.retakeError.set(null);
    try {
      const newDocId = await this.dataService.requestGradingRetake(
        mDocId,
        g.level,
      );
      this.routingService.navigateToParts(['gradings', newDocId]);
    } catch (err) {
      this.retakeError.set(
        err instanceof Error ? err.message : 'Failed to create retake grading.',
      );
    } finally {
      this.isCreatingRetake.set(false);
    }
  }

  // Whether to surface the grading "out of order" warning. Only for a recorded
  // result graded out of sequence (e.g. historical data entered by an admin),
  // measured against the snapshot on the grading. In-flight gradings booked
  // ahead are normal and get the `showBookedAheadNotice` instead.
  showGradingOutOfOrderWarning = computed(() => {
    if (!this.isFinalised()) return false;
    if (this.isNextGrading()) return false;
    const g = this.grading();
    return !!(g.studentLevelAtAcceptance || g.applicationLevelAtAcceptance);
  });

  // Whether to tell viewers this grading was booked ahead: it can be requested
  // and accepted now, but its result waits for the earlier levels.
  showBookedAheadNotice = computed(() => this.earlierLevelsToPass().length > 0);

  // The level the student holds just before this grading (the preceding entry in
  // the canonical progression). '' when grading for the first progression entry.
  previousLevel = computed(() => previousGradingLevel(this.grading().level));

  // Other completed (passed/not-passed) gradings of this student that are not yet
  // paid. While any exist the student may not request a new grading from an
  // instructor — they must settle payment first. Read from the logged-in user's
  // own gradings, so it only applies when the student views their own grading.
  outstandingUnpaidGradings = computed(() => {
    const g = this.grading();
    return this.dataService.myGradings.entries().filter(
      (other) =>
        other.docId !== g.docId &&
        other.studentMemberDocId === g.studentMemberDocId &&
        (other.status === GradingStatus.Passed || other.status === GradingStatus.NotPassed) &&
        !isGradingPaid(other),
    );
  });

  // A non-admin student is blocked from submitting a new request while they have
  // outstanding unpaid completed gradings. Admins are exempt (and the server
  // trigger enforces the same rule, exempting admins).
  requestBlockedByUnpaid = computed(
    () => this.userIsStudent() && !this.userIsAdmin() && this.outstandingUnpaidGradings().length > 0,
  );

  // Admin, grading instructor, or any grading manager can edit event/instructor/managers.
  canEditGradingDetails = computed(() => this.userIsAdmin() || this.userIsGradingInstructor());

  // Can the current user edit the student fields?
  canEditStudentFields = computed(
    () => this.userIsStudent(),
  );

  // Name of whoever accepted the grading, for the "Accepted by X" display.
  acceptedByName = computed(() => this.grading().acceptedByName);

  // Name of whoever last changed the status, for the "Declined by X" display.
  statusActorName = computed(() => this.grading().statusChangedByName);

  // A grading is "accepted" once a grading manager has accepted the request
  // (status moves to AwaitingGrading) or it has progressed beyond that. From
  // this point the linked event becomes the grading managers' responsibility.
  gradingAccepted = computed(() => {
    const status = this.grading().status;
    return (
      status === GradingStatus.AwaitingGrading ||
      status === GradingStatus.Passed ||
      status === GradingStatus.NotPassed ||
      status === GradingStatus.RequiresReview
    );
  });

  // Grading managers/admins can edit the linked event at any time. The student
  // may edit it only until a grading manager has accepted the request; after
  // acceptance they can still see it but the grading manager owns it. This is
  // mirrored in firestore.rules so the restriction is enforced server-side.
  canEditEvent = computed(() => {
    if (this.canEditGradingDetails()) return true;
    return this.userIsStudent() && !this.gradingAccepted();
  });

  // --- Display helpers ---
  // Always render students in the standard "(MemberId) Student Name" form.
  studentName = computed(() => {
    const g = this.grading();
    return this.dataService.memberDisplayName(
      g.studentMemberDocId,
      g.studentMemberId,
      g.studentName,
    );
  });

  // Link to the student's profile, present only for viewers permitted to see it
  // (admins, the student's primary instructor, or a manager of their primary
  // school). Null otherwise — the name then renders as plain text.
  studentProfileLink = computed(() => this.profileLinks.profileLink(this.studentMember()));

  gradingInstructor = computed(() => {
    const id = this.grading().gradingInstructorId;
    if (!id) return null;
    return this.dataService.instructors.get(id) ?? null;
  });

  // The instructor the student is currently selecting in the request form, and
  // whether they are unqualified to assess this grading's level. Used to warn
  // the student before they submit. Only flags when the instructor's public
  // data is loaded (otherwise we can't tell, so we don't warn).
  selectedInstructorUnqualified = computed(() => {
    const id = this.editInstructorId();
    if (!id) return false;
    const instr = this.dataService.instructors.get(id);
    if (!instr) return false;
    return !instructorCanAssessLevel(instr.studentLevel, this.grading().level, {
      mastersLevels: instr.mastersLevels,
      tags: instr.tags,
    });
  });

  // Display label for the primary grading instructor when their public profile
  // isn't loaded (e.g. non-admin viewers). Falls back to the cached name
  // snapshot on the grading, then the raw instructorId.
  gradingInstructorLabel = computed(() =>
    this.dataService.instructorDisplayName(
      this.grading().gradingInstructorId,
      this.grading().gradingInstructorName,
    ),
  );

  // Grading managers — displayed as "Grading Managers" in the UI. Backed by
  // `gradingManagerIds`.
  gradingManagers = computed<Array<{ id: string; data: InstructorPublicData | null }>>(() => {
    const ids = gradingManagerIdsOf(this.grading());
    return ids.map((id) => ({
      id,
      data: this.dataService.instructors.get(id) ?? null,
    }));
  });

  eventLink = computed(() => {
    const docId = this.grading().gradingEventDocId;
    if (!docId) return '';
    return this.routingService.hrefForView(Views.EventView, { eventId: docId });
  });

  // Label for the connected-event link — just the event name. The grading date
  // is shown on its own row above the event, so it isn't repeated here.
  eventLinkLabel = computed(() => this.grading().gradingEvent);

  // --- Editable fields (local signals synced from grading input) ---
  protected editInstructorId = signal('');
  protected editStudentNotes = signal('');
  protected editGradingEvent = signal('');
  protected editGradingEventDate = signal('');
  protected editGradingEventDocId = signal('');
  // Local edit signal for grading managers (backed by `gradingManagerIds`).
  protected editGradingManagerIds = signal<string[]>([]);
  protected editResultNotes = signal('');
  // Internal administrative notes (the grading's `notes` field) — visible to
  // grading managers/instructors/admins only, never the student.
  protected editInternalNotes = signal('');
  protected editDeclineNotes = signal('');
  protected editPaymentStatus = signal<PaymentStatus>(PaymentStatus.PaidOther);
  protected editPaymentNote = signal('');
  protected showDeclineForm = signal(false);
  protected isEditingRequest = signal(false);
  protected isSaving = signal(false);

  // Result confirmation state (two-step confirmation before marking Passed or Not Passed)
  protected confirmingResult = signal<GradingStatus.Passed | GradingStatus.NotPassed | null>(null);

  // Inline edit toggles for detail fields (admin / grading instructor / managers).
  protected isEditingEvent = signal(false);
  protected isEditingInstructor = signal(false);
  protected isEditingManagers = signal(false);
  protected isEditingPayment = signal(false);
  protected isEditingResultNotes = signal(false);
  protected isEditingInternalNotes = signal(false);

  // Payment-status selector options for the template.
  protected PaymentStatus = PaymentStatus;
  protected paymentStatuses = PAYMENT_STATUSES;
  paymentStatusLabel = (s: string) =>
    PAYMENT_STATUS_LABELS[s as PaymentStatus] ?? s;

  // Short, human-friendly id for this grading (e.g. '202608-A5b1'). Derived
  // from the grading document, so everyone who can see the grading can see the
  // id — including instructors, who cannot read the order behind it.
  gradingId = computed(() => gradingDisplayId(this.grading()));

  // The grading's current payment status label + whether it counts as unpaid.
  currentPaymentLabel = computed(() => this.paymentStatusLabel(this.grading().paymentStatus));
  isUnpaid = computed(() => !isGradingPaid(this.grading()));

  // Navigate to the dedicated in-app Next Grading purchase page.
  purchaseGrading() {
    this.routingService.navigateToParts(['next-grading']);
  }

  private applyGradingToEditSignals(g: Grading): void {
    this.editInstructorId.set(g.gradingInstructorId);
    this.editStudentNotes.set(g.studentNotes);
    this.editGradingEvent.set(g.gradingEvent);
    this.editGradingEventDate.set(g.gradingEventDate);
    this.editGradingEventDocId.set(g.gradingEventDocId);
    this.editGradingManagerIds.set(gradingManagerIdsOf(g));
    this.editResultNotes.set(g.resultNotes);
    this.editInternalNotes.set(g.notes || '');
    this.editDeclineNotes.set(g.declineNotes || '');
    this.editPaymentStatus.set(g.paymentStatus);
    this.editPaymentNote.set(g.paymentNote || '');
  }

  private hasInlineEditsRelativeTo(g: Grading): boolean {
    return (
      this.editGradingEvent() !== g.gradingEvent ||
      this.editGradingEventDate() !== g.gradingEventDate ||
      this.editGradingEventDocId() !== g.gradingEventDocId ||
      this.editResultNotes() !== g.resultNotes ||
      this.editInternalNotes() !== (g.notes || '') ||
      this.editStudentNotes() !== g.studentNotes ||
      this.editDeclineNotes() !== (g.declineNotes || '') ||
      this.editInstructorId() !== g.gradingInstructorId ||
      this.editPaymentStatus() !== g.paymentStatus ||
      this.editPaymentNote() !== (g.paymentNote || '') ||
      JSON.stringify(this.editGradingManagerIds()) !== JSON.stringify(gradingManagerIdsOf(g))
    );
  }

  // Sync local editing signals from grading input without clobbering unsaved edits.
  formSync = createLiveFormSync<Grading>({
    source: () => this.grading(),
    getId: (g) => g.docId,
    hasLocalEdits: (base) => this.hasInlineEditsRelativeTo(base),
    isSaving: () => this.saving() || this.isSaving(),
    apply: (g) => this.applyGradingToEditSignals(g),
  });
  remoteUpdateAvailable = this.formSync.remoteUpdateAvailable;

  // The grading-manager update written on save.
  private managerIdsUpdate(): Partial<Grading> {
    return { gradingManagerIds: this.editGradingManagerIds().filter((id) => id !== '') };
  }

  isDirty = computed(() => {
    const g = this.formSync.baseline() ?? this.grading();
    return (
      this.editGradingEvent() !== g.gradingEvent ||
      this.editGradingEventDate() !== g.gradingEventDate ||
      this.editResultNotes() !== g.resultNotes ||
      this.editInternalNotes() !== (g.notes || '') ||
      this.editInstructorId() !== g.gradingInstructorId ||
      this.editPaymentStatus() !== g.paymentStatus ||
      this.editPaymentNote() !== (g.paymentNote || '') ||
      JSON.stringify(this.editGradingManagerIds()) !== JSON.stringify(gradingManagerIdsOf(g))
    );
  });

  // Free-text event info that isn't linked to a listed event and isn't marked
  // "not at a listed event" — an ambiguous state the grading can't be saved in
  // (mirrors the warning shown by the event input). Ticking the checkbox clears
  // the event text and linking sets the docId, so either resolves it.
  eventInputInvalid = computed(
    () => this.editGradingEvent().trim() !== '' && !this.editGradingEventDocId(),
  );

  // Whether the event fields have been changed from the saved grading.
  private eventDirty = computed(() => {
    const g = this.formSync.baseline() ?? this.grading();
    return (
      this.editGradingEvent() !== g.gradingEvent ||
      this.editGradingEventDate() !== g.gradingEventDate ||
      this.editGradingEventDocId() !== g.gradingEventDocId
    );
  });

  // Whether an invalid event should block a save. Only blocks when the user is
  // actually setting/changing the event into the ambiguous "free text, not
  // linked" state. A pre-existing unlinked event (legacy data from before event
  // linking) that the user isn't touching must NOT block saving other fields
  // such as grading managers — otherwise those edits silently fail. To fix the
  // event itself, edit it: link a listed event, or untick "This grading was at a
  // listed workshop/event".
  eventBlocksSave = computed(() => this.eventDirty() && this.eventInputInvalid());

  // Every grading needs a date, whether or not it happened at a listed event. A
  // linked event supplies its own date; otherwise a manager/instructor must set
  // one before a result can be recorded. When missing we warn and disable the
  // grading result buttons.
  gradingDateMissing = computed(() => !this.editGradingEventDate().trim());

  // Feedback shown next to the Save button after an explicit save.
  saveStatus = signal<'' | 'saving...' | 'saved'>('');
  private awaitingParentSave = false;
  private sawParentSaving = false;

  // Transition saveStatus to 'saved' only once the parent async save actually finishes
  // without error (never falsely flashing 'saved' if Firestore rejects the write).
  private _saveStatusEffect = effect(() => {
    const parentSaving = this.saving();
    const err = this.saveError();
    if (!this.awaitingParentSave) {
      return;
    }
    if (parentSaving) {
      this.sawParentSaving = true;
      return;
    }
    if (err) {
      this.awaitingParentSave = false;
      this.sawParentSaving = false;
      this.saveStatus.set('');
      return;
    }
    if (this.sawParentSaving) {
      this.awaitingParentSave = false;
      this.sawParentSaving = false;
      this.saveStatus.set('saved');
      setTimeout(() => {
        if (this.saveStatus() === 'saved') this.saveStatus.set('');
      }, 3000);
    }
  });

  // Persist the inline detail edits (event/date/result notes/instructor/managers)
  // explicitly. The component no longer auto-saves — the user must click Save (or
  // Discard) so changes are intentional and clearly visible.
  saveEdits() {
    if (!this.isDirty() || this.eventBlocksSave()) return;
    this.saveStatus.set('saving...');
    this.awaitingParentSave = true;
    this.sawParentSaving = false;
    this.gradingUpdated.emit({
      gradingEvent: this.editGradingEvent(),
      gradingEventDate: this.editGradingEventDate(),
      gradingEventDocId: this.editGradingEventDocId(),
      resultNotes: this.editResultNotes(),
      notes: this.editInternalNotes(),
      gradingInstructorId: this.editInstructorId(),
      paymentStatus: this.editPaymentStatus(),
      paymentNote: this.editPaymentNote(),
      ...this.managerIdsUpdate(),
    });
    this.confirmingResult.set(null);
  }

  // Revert the inline detail edits back to the saved grading.
  discardEdits() {
    this.formSync.applyLatest();
    this.awaitingParentSave = false;
    this.sawParentSaving = false;
    this.saveStatus.set('');
    this.confirmingResult.set(null);
    this.showDeclineForm.set(false);
  }

  // --- Step 1 dirty check: has the student changed anything? ---
  step1Dirty = computed(() => {
    const g = this.grading();
    return (
      this.editInstructorId() !== g.gradingInstructorId ||
      this.editStudentNotes() !== g.studentNotes ||
      this.editGradingEvent() !== g.gradingEvent ||
      this.editGradingEventDate() !== g.gradingEventDate
    );
  });

  // Step 1: Save student request fields. Gradings booked ahead may be requested
  // before earlier levels are passed; only recording the result waits for them.
  saveRequestFields() {
    const instructorId = this.editInstructorId();
    // Block requesting a grading from an instructor while the student has
    // outstanding unpaid completed gradings (non-admins only; mirrored server-side).
    if (instructorId && this.requestBlockedByUnpaid()) return;
    this.isSaving.set(true);
    const update: Partial<Grading> = {
      gradingInstructorId: instructorId,
      studentNotes: this.editStudentNotes(),
      gradingEvent: this.editGradingEvent(),
      gradingEventDate: this.editGradingEventDate(),
      status: instructorId ? GradingStatus.AwaitingAcceptance : GradingStatus.AwaitingRequest,
      ...this.statusActorFields(),
    };

    if (this.grading().status === GradingStatus.Declined) {
      update.declineNotes = '';
    }

    this.gradingUpdated.emit(update);
    this.isEditingRequest.set(false);
    this.isSaving.set(false);
  }

  onEventInputChange(details: GradingEventDetails) {
    this.editGradingEvent.set(details.gradingEvent);
    this.editGradingEventDate.set(details.gradingEventDate);
    this.editGradingEventDocId.set(details.gradingEventDocId);
  }

  saveEventDetails() {
    if (this.eventInputInvalid()) return;
    this.gradingUpdated.emit({
      gradingEvent: this.editGradingEvent(),
      gradingEventDate: this.editGradingEventDate(),
      gradingEventDocId: this.editGradingEventDocId(),
    });
    this.isEditingEvent.set(false);
  }

  cancelEventEdit() {
    const g = this.grading();
    this.editGradingEvent.set(g.gradingEvent);
    this.editGradingEventDate.set(g.gradingEventDate);
    this.editGradingEventDocId.set(g.gradingEventDocId);
    this.isEditingEvent.set(false);
  }

  saveGradingInstructor() {
    this.gradingUpdated.emit({ gradingInstructorId: this.editInstructorId() });
    this.isEditingInstructor.set(false);
  }

  saveManagers() {
    this.gradingUpdated.emit({
      ...this.managerIdsUpdate(),
    });
    this.isEditingManagers.set(false);
  }

  cancelManagerEdit() {
    this.editGradingManagerIds.set(gradingManagerIdsOf(this.grading()));
    this.isEditingManagers.set(false);
  }

  // Open the grading-managers editor. When there are no managers yet, start with
  // one empty input row rather than a lone "+" so the user can type straight
  // away.
  openManagersEditor() {
    if (this.editGradingManagerIds().length === 0) {
      this.editGradingManagerIds.set(['']);
    }
    this.isEditingManagers.set(true);
  }

  // Remove a manager row while editing. If this empties a list that had no saved
  // managers to begin with (i.e. the user opened the editor to add one, then
  // removed it), close the editor — same effect as Cancel.
  removeManagerInEditor(index: number) {
    this.removeGradingManager(index);
    if (
      this.editGradingManagerIds().length === 0 &&
      gradingManagerIdsOf(this.grading()).length === 0
    ) {
      this.cancelManagerEdit();
    }
  }

  savePaymentDetails() {
    this.gradingUpdated.emit({
      paymentStatus: this.editPaymentStatus(),
      paymentNote: this.editPaymentNote(),
    });
    this.isEditingPayment.set(false);
  }

  cancelPaymentEdit() {
    const g = this.grading();
    this.editPaymentStatus.set(g.paymentStatus);
    this.editPaymentNote.set(g.paymentNote || '');
    this.isEditingPayment.set(false);
  }

  saveResultNotes() {
    this.gradingUpdated.emit({ resultNotes: this.editResultNotes() });
    this.isEditingResultNotes.set(false);
  }

  cancelResultNotesEdit() {
    this.editResultNotes.set(this.grading().resultNotes);
    this.isEditingResultNotes.set(false);
  }

  saveInternalNotes() {
    this.gradingUpdated.emit({ notes: this.editInternalNotes() });
    this.isEditingInternalNotes.set(false);
  }

  cancelInternalNotesEdit() {
    this.editInternalNotes.set(this.grading().notes || '');
    this.isEditingInternalNotes.set(false);
  }

  cancelRequest() {
    this.isSaving.set(true);
    this.gradingUpdated.emit({
      gradingInstructorId: '',
      studentNotes: '',
      gradingEvent: '',
      gradingEventDate: '',
      status: GradingStatus.AwaitingRequest,
      ...this.statusActorFields(),
    });
    this.isEditingRequest.set(false);
    this.isSaving.set(false);
  }

  // Step 2: Instructor accepts and will grade themselves

  addGradingManager() {
    this.editGradingManagerIds.update((ids) => [...ids, '']);
  }

  removeGradingManager(index: number) {
    this.editGradingManagerIds.update((ids) => ids.filter((_, i) => i !== index));
  }

  updateGradingManagerId(index: number, value: string) {
    const managers = [...this.editGradingManagerIds()];
    managers[index] = value;
    this.editGradingManagerIds.set(managers);
  }

  declineRequest() {
    this.isSaving.set(true);
    this.gradingUpdated.emit({
      status: GradingStatus.Declined,
      declineNotes: this.editDeclineNotes(),
      // Declining undoes the acceptance, so clear the acceptance milestone.
      instructorAcceptedDate: '',
      acceptedByMemberDocId: '',
      acceptedByName: '',
      ...this.statusActorFields(),
    });
    this.isSaving.set(false);
  }

  // The current logged-in user's member docId + display name.
  private currentActor(): { docId: string; name: string } {
    const member = this.firebaseState.user()?.member;
    return { docId: member?.docId ?? '', name: member?.name ?? '' };
  }

  // The "who last changed the status" fields, stamped with the current user on
  // every workflow status transition so the UI can show "Declined by X" and
  // co-managers can be told who acted.
  private statusActorFields(): Partial<Grading> {
    const actor = this.currentActor();
    return {
      statusChangedByMemberDocId: actor.docId,
      statusChangedByName: actor.name,
    };
  }

  acceptAndGradeMyself() {
    // A grading booked ahead may be accepted before earlier levels are passed
    // (only its result waits for them), but not while the event input is in an
    // invalid (unlinked free-text) state.
    if (this.eventBlocksSave()) return;
    this.isSaving.set(true);
    const today = new Date().toISOString().split('T')[0];
    const actor = this.currentActor();
    this.gradingUpdated.emit({
      status: GradingStatus.AwaitingGrading,
      instructorAcceptedDate: today,
      // Record both the acceptance milestone and the latest status actor.
      acceptedByMemberDocId: actor.docId,
      acceptedByName: actor.name,
      ...this.statusActorFields(),
      gradingEvent: this.editGradingEvent(),
      gradingEventDate: this.editGradingEventDate(),
    });
    this.showDeclineForm.set(false);
    this.isSaving.set(false);
  }



  // Step 3: Mark result
  initiateMarkResult(status: GradingStatus.Passed | GradingStatus.NotPassed) {
    if (
      this.eventBlocksSave() ||
      this.gradingDateMissing() ||
      this.resultBlockedByEarlierLevels()
    ) {
      return;
    }
    this.showDeclineForm.set(false);
    this.confirmingResult.set(status);
  }

  cancelMarkResult() {
    this.confirmingResult.set(null);
  }

  confirmMarkResult() {
    const status = this.confirmingResult();
    if (!status) return;
    this.confirmingResult.set(null);
    this.markResult(status);
  }

  markResult(status: GradingStatus.Passed | GradingStatus.NotPassed) {
    // A grading date is mandatory, and earlier levels must be achieved first
    // (guarded here as well as in the template, and enforced server-side).
    if (
      this.eventBlocksSave() ||
      this.gradingDateMissing() ||
      this.resultBlockedByEarlierLevels()
    ) {
      return;
    }
    this.isSaving.set(true);
    const update: Partial<Grading> = {
      status,
      gradingEventDate: this.editGradingEventDate(),
      resultNotes: this.editResultNotes(),
      gradingInstructorId: this.editInstructorId(),
      ...this.managerIdsUpdate(),
      ...this.statusActorFields(),
    };
    this.gradingUpdated.emit(update);
    this.isSaving.set(false);
  }
}
