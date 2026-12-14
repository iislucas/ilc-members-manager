import {
  Component,
  input,
  output,
  inject,
  signal,
  HostBinding,
  ElementRef,
  computed,
  linkedSignal,
  effect,
} from '@angular/core';
import { StudentLevel, ApplicationLevel, normalizeGradingLevel, gradingProgression, trackOf, LevelTrack } from '../../../functions/src/data-model/curriculum';
import { IlcEvent } from '../../../functions/src/data-model/events';
import {
  Grading,
  GradingStatus,
  getPrettyGradingStatus,
  initGrading,
  gradingManagerIdsOf,
  PaymentStatus,
  PAYMENT_STATUSES,
  PAYMENT_STATUS_LABELS,
  GRADING_EVENT_DATE_REQUIRED_ERROR,
  gradingMissingEventDateForResult,
} from '../../../functions/src/data-model/gradings';
import { Member, InstructorPublicData } from '../../../functions/src/data-model/members';
import { School } from '../../../functions/src/data-model/schools';
import {
  form,
  FormField,
  required,
  disabled,
  FieldTree,
} from '@angular/forms/signals';
import { IconComponent } from '../icons/icon.component';
import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService } from '../firebase-state.service';
import { SpinnerComponent } from '../spinner/spinner.component';
import { InstructorSelectorComponent } from '../instructor-selector/instructor-selector';
import { MemberSelectorComponent } from '../member-selector/member-selector';
import { AutocompleteComponent } from '../autocomplete/autocomplete';
import { deepObjEq } from '../utils';
import { GradingEventInputComponent, GradingEventDetails } from '../grading-event-input/grading-event-input';
import { ConfirmDeleteModalComponent } from '../confirm-delete-modal/confirm-delete-modal.component';
import { createLiveFormSync } from '../live-form-sync';
import { RemoteUpdateBannerComponent } from '../remote-update-banner/remote-update-banner';

@Component({
  selector: 'app-grading-edit',
  standalone: true,
  imports: [
    FormField,
    IconComponent,
    SpinnerComponent,
    InstructorSelectorComponent,
    MemberSelectorComponent,
    AutocompleteComponent,
    GradingEventInputComponent,
    ConfirmDeleteModalComponent,
    RemoteUpdateBannerComponent,
  ],
  templateUrl: './grading-edit.html',
  styleUrl: './grading-edit.scss',
})
export class GradingEditComponent {
  private elementRef = inject(ElementRef);
  private firebaseState = inject(FirebaseStateService);
  public dataService = inject(DataManagerService);
  // Constants
  GradingStatus = GradingStatus;
  gradingStatuses = Object.values(GradingStatus);
  getPrettyGradingStatus = getPrettyGradingStatus;
  studentLevels = Object.values(StudentLevel);
  applicationLevels = Object.values(ApplicationLevel);
  // The grading levels on each track, for the "level the student is grading
  // for" picker (values are canonical `GradingLevel`s).
  studentGradingLevels = gradingProgression.filter((l) => trackOf(l) === LevelTrack.Student);
  applicationGradingLevels = gradingProgression.filter(
    (l) => trackOf(l) === LevelTrack.Application,
  );
  paymentStatuses = PAYMENT_STATUSES;
  paymentStatusLabel = (s: string) => PAYMENT_STATUS_LABELS[s as PaymentStatus] ?? s;

  // The core object of interest.
  grading = input.required<Grading>();
  showDeleteConfirmModal = signal<boolean>(false);

  // The signal holding the data model for the form.
  gradingFormModel = signal<Grading>(initGrading());

  // Use form() to create a FieldTree for validation and state tracking.
  form: FieldTree<Grading> = form(this.gradingFormModel, (schema) => {
    required(schema.studentMemberId, { message: 'Student Member ID is required.' });
    required(schema.level, { message: 'Level is required.' });

    // Non-admin, non-instructor fields are disabled
    disabled(schema.gradingPurchaseDate, () => !this.userIsAdmin());
    disabled(schema.orderId, () => !this.userIsAdmin());
    disabled(schema.level, () => !this.userIsAdmin());
    disabled(schema.gradingInstructorId, () => !this.userIsAdmin() && !this.userIsStudent() && !this.userIsGradingInstructor());
    // `gradingManagerIds` is displayed as "Grading Managers" in the UI.
    disabled(schema.gradingManagerIds, () => !this.userIsAdmin() && !this.userIsGradingInstructor());
    // Payment is editable by admins and grading managers/instructors (not students).
    disabled(schema.paymentStatus, () => !this.userIsAdmin() && !this.userIsGradingInstructor());
    disabled(schema.paymentNote, () => !this.userIsAdmin() && !this.userIsGradingInstructor());
    disabled(schema.schoolId, () => !this.userIsAdmin());
    disabled(schema.studentMemberId, () => !this.userIsAdmin());
    disabled(schema.studentMemberDocId, () => !this.userIsAdmin());
    disabled(schema.reviewIssue, () => !this.userIsAdmin());

    // Instructor can edit status, gradingEventDate, notes
    disabled(
      schema.status,
      () => !this.userIsAdmin() && !this.userIsGradingInstructor(),
    );
    disabled(
      schema.gradingEventDate,
      () => !this.userIsAdmin() && !this.userIsGradingInstructor(),
    );
    disabled(
      schema.notes,
      () => !this.userIsAdmin() && !this.userIsGradingInstructor(),
    );
    // Instructor or student can edit gradingEvent and gradingEventDocId
    disabled(
      schema.gradingEvent,
      () => !this.userIsAdmin() && !this.userIsGradingInstructor() && !this.userIsStudent(),
    );
    disabled(
      schema.gradingEventDocId,
      () => !this.userIsAdmin() && !this.userIsGradingInstructor() && !this.userIsStudent(),
    );

    // Student can edit their own notes
    disabled(
      schema.studentNotes,
      () => !this.userIsAdmin() && !this.userIsStudent(),
    );

    // Instructor acceptance fields
    disabled(
      schema.instructorAcceptedDate,
      () => !this.userIsAdmin() && !this.userIsGradingInstructor(),
    );

    disabled(
      schema.resultNotes,
      () => !this.userIsAdmin() && !this.userIsGradingInstructor(),
    );

    // Reason the instructor declined the request.
    disabled(
      schema.declineNotes,
      () => !this.userIsAdmin() && !this.userIsGradingInstructor(),
    );

    // Snapshots of the student's levels captured at acceptance — admin only.
    disabled(schema.studentLevelAtAcceptance, () => !this.userIsAdmin());
    disabled(schema.applicationLevelAtAcceptance, () => !this.userIsAdmin());
  });

  // Sync input grading to the form model without clobbering unsaved local edits.
  private hasEditsRelativeTo(original: Grading): boolean {
    return (
      this.form.gradingPurchaseDate().value() !== original.gradingPurchaseDate ||
      this.form.orderId().value() !== original.orderId ||
      this.form.level().value() !== original.level ||
      this.form.gradingInstructorId().value() !== original.gradingInstructorId ||
      !deepObjEq(this.form.gradingManagerIds().value(), original.gradingManagerIds) ||
      this.form.schoolId().value() !== original.schoolId ||
      this.form.studentMemberId().value() !== original.studentMemberId ||
      this.form.studentMemberDocId().value() !== original.studentMemberDocId ||
      this.form.status().value() !== original.status ||
      this.form.gradingEventDate().value() !== original.gradingEventDate ||
      this.form.gradingEvent().value() !== original.gradingEvent ||
      this.form.gradingEventDocId().value() !== original.gradingEventDocId ||
      this.form.notes().value() !== original.notes ||
      this.form.studentNotes().value() !== original.studentNotes ||
      this.form.instructorAcceptedDate().value() !== original.instructorAcceptedDate ||
      this.form.resultNotes().value() !== original.resultNotes ||
      this.form.paymentStatus().value() !== original.paymentStatus ||
      this.form.paymentNote().value() !== original.paymentNote ||
      this.form.reviewIssue().value() !== original.reviewIssue ||
      this.form.declineNotes().value() !== original.declineNotes ||
      this.form.studentLevelAtAcceptance().value() !== original.studentLevelAtAcceptance ||
      this.form.applicationLevelAtAcceptance().value() !== original.applicationLevelAtAcceptance
    );
  }

  formSync = createLiveFormSync<Grading>({
    source: () => this.grading(),
    getId: (g) => g.docId,
    hasLocalEdits: (base) => this.hasEditsRelativeTo(base),
    isSaving: () => this.isSaving(),
    apply: (g) => this.gradingFormModel.set(g),
    currentModel: () => this.gradingFormModel(),
  });
  remoteUpdateAvailable = this.formSync.remoteUpdateAvailable;

  applyLatestRemoteUpdate(): void {
    this.formSync.applyLatest();
    this.form().reset();
  }

  // Get an editable version of the grading.
  editableGrading = computed<Grading>(() => this.gradingFormModel());

  // Visual state
  close = output();
  canDelete = input<boolean>(true);

  isDirty = computed(() => {
    const original = this.formSync.baseline() ?? this.grading();
    // Read directly from form field values rather than the model signal,
    // because Angular signal forms don't always write back to the model
    // for programmatically-set fields (e.g. autocomplete .value.set()).
    return this.hasEditsRelativeTo(original);
  });
  isSaving = signal(false);
  asyncError = signal<Error | null>(null);
  protected showStatusGuide = signal(false);
  readonly missingEventDateErrorText = GRADING_EVENT_DATE_REQUIRED_ERROR;

  // Mirrors the server-side guard in `onGradingUpdated`: marking a grading as
  // Passed or Not Passed requires `gradingEventDate` (otherwise the trigger
  // reverts `status` back to its previous value).
  missingEventDateForResult = computed(() =>
    gradingMissingEventDateForResult(
      this.form.status().value(),
      this.form.gradingEventDate().value(),
    ),
  );

  // Free-text event info that isn't linked to a listed event — the grading must
  // either link an event or be marked "not at a listed event" (date only). The
  // event input shows the warning; the form's Save is disabled while invalid.
  eventInputInvalid = computed(
    () =>
      this.form.gradingEvent().value().trim() !== '' &&
      !this.form.gradingEventDocId().value(),
  );

  // User permissions
  userIsAdmin = computed(() => {
    const user = this.firebaseState.user();
    return user?.isAdmin ?? false;
  });

  // The event the grading is linked to (if any), loaded live by gradingEventDocId.
  private linkedEvent = signal<IlcEvent | undefined>(undefined);
  private _loadLinkedEvent = effect(async () => {
    const docId = this.editableGrading().gradingEventDocId;
    if (!docId) {
      this.linkedEvent.set(undefined);
      return;
    }
    this.linkedEvent.set(await this.dataService.getEventById(docId));
  });

  // True when the current user is the organizer or a manager of the linked event.
  // Such users become managers of the grading (derived live from the link).
  userIsEventManager = computed(() => {
    const user = this.firebaseState.user();
    const event = this.linkedEvent();
    if (!user || !event) return false;
    const docId = user.member.docId;
    return event.ownerDocId === docId || (event.managerDocIds || []).includes(docId);
  });

  // Returns true for the primary instructor, grading managers (stored in
  // `gradingManagerIds`), and the organizer/managers of a linked event. All
  // share the same edit permissions.
  userIsGradingInstructor = computed(() => {
    const user = this.firebaseState.user();
    if (!user) return false;
    if (this.userIsEventManager()) return true;
    const grading = this.editableGrading();
    return user.member.instructorId === grading.gradingInstructorId ||
      gradingManagerIdsOf(grading).includes(user.member.instructorId);
  });

  userIsStudent = computed(() => {
    const user = this.firebaseState.user();
    if (!user) return false;
    const grading = this.editableGrading();
    return grading.studentMemberDocId === user.member.docId;
  });



  canEdit = computed(
    () =>
      this.userIsAdmin() ||
      this.userIsGradingInstructor() ||
      this.userIsStudent(),
  );

  // Resolve names for display
  schoolDisplayFns = {
    toChipId: (s: School) => s.schoolId,
    toName: (s: School) => s.schoolName,
  };

  // Display form of a grading level: canonical `GradingLevel` for syllabus
  // levels (whatever spelling is stored), otherwise the label as stored.
  formatLevel(lvl: string): string {
    return normalizeGradingLevel(lvl);
  }

  selectedInstructor = computed(() => {
    const id = this.form.gradingInstructorId().value();
    if (!id) return null;
    return this.dataService.instructors
      .entries()
      .find((i) => i.instructorId === id) ?? null;
  });

  instructorAutocompleteSearchTerm = computed(() => {
    const id = this.form.gradingInstructorId().value();
    if (!id) return '';
    const inst = this.dataService.instructors
      .entries()
      .find((i) => i.instructorId === id);
    return inst ? `${inst.name} [${inst.instructorId}]` : id;
  });

  onEventInputChange(details: GradingEventDetails) {
    this.form.gradingEvent().value.set(details.gradingEvent);
    this.form.gradingEvent().markAsDirty();
    this.form.gradingEventDate().value.set(details.gradingEventDate);
    this.form.gradingEventDate().markAsDirty();
    this.form.gradingEventDocId().value.set(details.gradingEventDocId);
    this.form.gradingEventDocId().markAsDirty();
  }

  cancel($event: Event) {
    $event.preventDefault();
    $event.stopPropagation();
    this.form().reset();
    this.formSync.applyLatest();
    this.close.emit();
  }

  updateStudentMemberId(value: string) {
    const match = value.match(/^\(([^)]+)\)/);
    const rawId = match ? match[1] : value;
    this.form.studentMemberId().value.set(rawId);
    this.form.studentMemberId().markAsDirty();
  }

  updateStudentMember(member: Member | null) {
    this.form.studentMemberDocId().value.set(member ? member.docId : '');
    this.form.studentMemberDocId().markAsDirty();
  }

  updateGradingInstructorId(value: string) {
    // Extract the raw ID from "Name [ID]" if it matches that format
    const match = value.match(/\[([^\]]+)\]$/);
    const rawId = match ? match[1] : value;
    this.form.gradingInstructorId().value.set(rawId);
    this.form.gradingInstructorId().markAsDirty();
  }

  updateSchoolId(value: string) {
    this.form.schoolId().value.set(value);
    this.form.schoolId().markAsDirty();
  }

  resolveGradingManagerName(instructorId: string): string {
    if (!instructorId) return '';
    const instructor = this.dataService.instructors
      .entries()
      .find((i) => i.instructorId === instructorId);
    return instructor
      ? `${instructor.name} [${instructor.instructorId}]`
      : instructorId;
  }

  resolveGradingManager(instructorId: string): InstructorPublicData | null {
    if (!instructorId) return null;
    return this.dataService.instructors.get(instructorId) ?? null;
  }

  updateGradingManagerId(index: number, value: string) {
    const match = value.match(/\[([^\]]+)\]$/);
    const rawId = match ? match[1] : value;
    const managers = [...this.form.gradingManagerIds().value()];
    managers[index] = rawId;
    this.form.gradingManagerIds().value.set(managers);
    this.form.gradingManagerIds().markAsDirty();
  }

  removeGradingManager(index: number) {
    const managers = [...this.form.gradingManagerIds().value()];
    managers.splice(index, 1);
    this.form.gradingManagerIds().value.set(managers);
    this.form.gradingManagerIds().markAsDirty();
  }

  addGradingManager() {
    const managers = [...this.form.gradingManagerIds().value()];
    this.form.gradingManagerIds().value.set([...managers, '']);
    this.form.gradingManagerIds().markAsDirty();
  }

  async saveGrading(event: Event) {
    event.preventDefault();
    if (this.eventInputInvalid()) {
      this.asyncError.set(
        new Error(
          'The event isn\'t linked to a listed ILC event. Search and select it, ' +
            'or untick "This grading was at a listed workshop/event".',
        ),
      );
      return;
    }
    if (this.missingEventDateForResult()) {
      this.asyncError.set(new Error(GRADING_EVENT_DATE_REQUIRED_ERROR));
      return;
    }
    this.isSaving.set(true);
    this.asyncError.set(null);
    try {
      // Build from the original grading, overriding with current form field
      // values. We use the original as the base (not the model signal) to
      // ensure no unexpected transformed fields leak into the diff.
      const baseGrading = this.formSync.baseline() ?? this.grading();
      const grading: Grading = {
        ...baseGrading,
        gradingPurchaseDate: this.form.gradingPurchaseDate().value(),
        orderId: this.form.orderId().value(),
        level: this.form.level().value(),
        gradingInstructorId: this.form.gradingInstructorId().value(),
        gradingManagerIds: this.form.gradingManagerIds().value(),
        schoolId: this.form.schoolId().value(),
        studentMemberId: this.form.studentMemberId().value(),
        studentMemberDocId: this.form.studentMemberDocId().value(),
        status: this.form.status().value(),
        gradingEventDate: this.form.gradingEventDate().value(),
        gradingEvent: this.form.gradingEvent().value(),
        gradingEventDocId: this.form.gradingEventDocId().value(),
        notes: this.form.notes().value(),
        studentNotes: this.form.studentNotes().value(),
        instructorAcceptedDate: this.form.instructorAcceptedDate().value(),
        resultNotes: this.form.resultNotes().value(),
        paymentStatus: this.form.paymentStatus().value(),
        paymentNote: this.form.paymentNote().value(),
        reviewIssue: this.form.reviewIssue().value(),
        declineNotes: this.form.declineNotes().value(),
        studentLevelAtAcceptance: this.form.studentLevelAtAcceptance().value(),
        applicationLevelAtAcceptance: this.form.applicationLevelAtAcceptance().value(),
      };
      if (grading.status !== baseGrading.status) {
        const actor = this.firebaseState.user()?.member;
        grading.statusChangedByMemberDocId = actor?.docId ?? '';
        grading.statusChangedByName = actor?.name ?? '';
      }
      if (grading.docId) {
        // Pass original grading for diff-based update so only changed
        // fields are sent. This is critical for non-admin users whose
        // Firestore rules restrict updates to certain fields.
        await this.dataService.updateGrading(grading.docId, grading, baseGrading);
      } else {
        await this.dataService.addGrading(grading);
      }
      this.formSync.resetBaseline(grading);
      this.form().reset();
      this.isSaving.set(false);
      this.close.emit();
    } catch (e: unknown) {
      console.error(e);
      this.asyncError.set(e as Error);
      this.isSaving.set(false);
    }
  }

  deleteGrading($event: Event) {
    $event.preventDefault();
    $event.stopPropagation();
    this.asyncError.set(null);
    this.showDeleteConfirmModal.set(true);
  }

  async confirmDeleteGrading(): Promise<void> {
    const grading = this.editableGrading();
    if (grading.docId) {
      try {
        await this.dataService.deleteGrading(grading.docId);
        this.showDeleteConfirmModal.set(false);
        this.close.emit();
      } catch (e: unknown) {
        console.error(e);
        this.asyncError.set(e as Error);
        this.showDeleteConfirmModal.set(false);
      }
    }
  }

  closeErrors() {
    this.asyncError.set(null);
  }

  errorMessage = computed(() => {
    const errors: string[] = [];
    if (this.form.studentMemberId().value().trim() === '') {
      errors.push('Student Member ID is required.');
    }
    const asyncError = this.asyncError();
    if (asyncError) {
      errors.push(asyncError.message);
    }
    return errors;
  });

}
