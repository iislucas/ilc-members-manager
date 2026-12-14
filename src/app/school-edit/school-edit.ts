/* school-edit.ts
 *
 * Standalone school edit page, accessible via a dedicated URL like
 * /schools/:schoolId/edit or /my-schools/:schoolId/edit.
 * Loads the school by its schoolId or docId from the data service.
 * Follows the same page-edit pattern as event-edit.
 */

import {
  Component,
  input,
  output,
  effect,
  inject,
  signal,
  computed,
  linkedSignal,
  viewChild,
  ChangeDetectionStrategy,
} from '@angular/core';
import { Member, InstructorPublicData, ExpiryStatus } from '../../../functions/src/data-model/members';
import { School, initSchool } from '../../../functions/src/data-model/schools';
import { extractGoogleCalendarId } from '../../../functions/src/calendar.types';
import {
  ClassCalendarVerificationStatus,
  VerifyClassCalendarResponse,
} from '../../../functions/src/data-model/class-attendance';
import {
  form,
  FormField,
  required,
  FieldTree,
  disabled,
} from '@angular/forms/signals';
import { IconComponent } from '../icons/icon.component';
import { DataManagerService } from '../data-manager.service';
import { SpinnerComponent } from '../spinner/spinner.component';
import { RoutingService } from '../routing.service';
import { NavigationTreeService } from '../navigation-tree';
import { AppPathPatterns, Views, FIREBASE_APP } from '../app.config';
import { getStorage, ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { ImageUploadPreviewComponent } from '../image-upload-preview/image-upload-preview';
import { MarkdownEditor } from '../markdown-editor/markdown-editor';
import { ConfirmDeleteModalComponent } from '../confirm-delete-modal/confirm-delete-modal.component';
import { deepObjEq } from '../utils';
import { AutocompleteComponent } from '../autocomplete/autocomplete';
import {
  AssignKind,
  Assignment,
  IdAssignmentComponent,
} from '../id-assignment/id-assignment';
import { FirebaseStateService } from '../firebase-state.service';
import { FeatureFlagsService } from '../feature-flags.service';
import { SchoolChatService } from '../school-chat/school-chat.service';
import { ActivityBarComponent } from '../activity-bar/activity-bar.component';
import { CalendarVerifyStatusComponent } from '../class-attendance/calendar-verify-status/calendar-verify-status.component';
import { createLiveFormSync } from '../live-form-sync';
import { RemoteUpdateBannerComponent } from '../remote-update-banner/remote-update-banner';

@Component({
  selector: 'app-school-edit',
  standalone: true,
  imports: [
    FormField,
    IconComponent,
    SpinnerComponent,
    ActivityBarComponent,
    AutocompleteComponent,
    IdAssignmentComponent,
    ImageUploadPreviewComponent,
    MarkdownEditor,
    ConfirmDeleteModalComponent,
    CalendarVerifyStatusComponent,
    RemoteUpdateBannerComponent,
  ],
  templateUrl: './school-edit.html',
  styleUrl: './school-edit.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SchoolEditComponent {
  membersService = inject(DataManagerService);
  stateService = inject(FirebaseStateService);
  protected featureFlags = inject(FeatureFlagsService);
  private schoolChatService = inject(SchoolChatService);
  private firebaseApp = inject(FIREBASE_APP);
  private routingService: RoutingService<AppPathPatterns> =
    inject(RoutingService);
  private navTree = inject(NavigationTreeService);

  // The schoolId comes from the route path variable, passed in by app.html.
  schoolId = input.required<string>();
  titleLoaded = output<string>();
  showDeleteConfirmModal = signal<boolean>(false);

  // Constants
  AssignKind = AssignKind;
  ExpiryStatus = ExpiryStatus;

  // Resolve the school from the data service using the URL's schoolId.
  school = computed<School | null>(() => {
    const id = this.schoolId();
    if (!id || id === 'new') return null;
    // Try by schoolId first (e.g. SCH-123), then by docId
    const bySchoolId = this.membersService.schools.get(id);
    if (bySchoolId) return bySchoolId;
    // Search by docId among all schools
    const all = this.membersService.schools.entries();
    return all.find(s => s.docId === id) || null;
  });

  isNewSchool = computed(() => {
    const id = this.schoolId();
    return !id || id === 'new';
  });

  // Subscribe live to the school document while editing so remote updates arrive immediately.
  private watchedSchoolDocId = computed(() => this.school()?.docId || '');
  private _watchSchool = effect((onCleanup) => {
    const docId = this.watchedSchoolDocId();
    if (!docId || typeof this.membersService.watchSchool !== 'function') {
      return;
    }
    const unsub = this.membersService.watchSchool(docId);
    onCleanup(() => unsub());
  });

  // Emit the title when the school is loaded (for breadcrumbs).
  private _emitTitle = effect(() => {
    const s = this.school();
    if (s) {
      this.titleLoaded.emit(s.schoolName || s.schoolId || 'School');
    } else if (this.isNewSchool()) {
      this.titleLoaded.emit('New School');
    }
  });

  // The signal holding the data model for the form.
  schoolFormModel = signal<School>(initSchool());

  formSync = createLiveFormSync<School>({
    source: () => this.school(),
    getId: (s) => s.docId || s.schoolId,
    hasLocalEdits: (base) => {
      if (this.form().dirty()) return true;
      const curManagers = this.schoolFormModel().managerInstructorIds || [];
      const baseManagers = base.managerInstructorIds || [];
      if (
        curManagers.length !== baseManagers.length ||
        curManagers.some((m, i) => m !== baseManagers[i])
      ) {
        return true;
      }
      return this.schoolIdAssignment().kind !== AssignKind.UnchangedExistingId;
    },
    isSaving: () => this.isSaving(),
    apply: (s) => this.schoolFormModel.set(s),
    currentModel: () => this.schoolFormModel(),
    onEmpty: () => {
      if (this.isNewSchool()) {
        this.schoolFormModel.set(initSchool());
      }
    },
  });
  remoteUpdateAvailable = this.formSync.remoteUpdateAvailable;

  applyLatestRemoteUpdate(): void {
    this.formSync.applyLatest();
    this.form().reset();
  }

  // Use form() to create a FieldTree for validation and state tracking.
  form: FieldTree<School> = form(this.schoolFormModel, (schema) => {
    required(schema.schoolName, { message: 'School Name is required.' });
    required(schema.ownerInstructorId, {
      message: 'School must have an owner.',
      when: () => !this.editableSchool().ownerMemberDocId,
    });
    required(schema.schoolId, {
      message: 'School ID is required.',
      when: () =>
        this.schoolIdAssignment().kind !== AssignKind.AssignNewAutoId,
    });

    disabled(schema.schoolName, () => !this.userIsAdmin() && !this.userIsSchoolManager());
    disabled(schema.schoolId, () => !this.userIsAdmin());
    disabled(schema.schoolCity, () => !this.userIsAdmin() && !this.userIsSchoolManager());
    disabled(schema.schoolCountry, () => !this.userIsAdmin() && !this.userIsSchoolManager());
    disabled(
      schema.schoolAddress,
      () => !this.userIsAdmin() && !this.userIsSchoolManager(),
    );
    disabled(
      schema.schoolZipCode,
      () => !this.userIsAdmin() && !this.userIsSchoolManager(),
    );
    disabled(
      schema.schoolCountyOrState,
      () => !this.userIsAdmin() && !this.userIsSchoolManager(),
    );
    disabled(
      schema.schoolWebsite,
      () => !this.userIsAdmin() && !this.userIsSchoolManager(),
    );
    disabled(
      schema.schoolClassGoogleCalendarId,
      () => !this.userIsAdmin() && !this.userIsSchoolManager(),
    );
    disabled(
      schema.classCheckInEnabled,
      () =>
        (!this.userIsAdmin() && !this.userIsSchoolManager()) ||
        !this.hasEditableClassCalendar(),
    );
    disabled(schema.ownerInstructorId, () => !this.userIsAdmin());
    disabled(
      schema.managerInstructorIds,
      () => !this.userIsAdmin() && !this.userIsSchoolManager(),
    );
    disabled(schema.schoolLicenseRenewalDate, () => !this.userIsAdmin());
    disabled(schema.schoolLicenseExpires, () => !this.userIsAdmin());
    disabled(
      schema.publicProfileImageUrl,
      () => !this.userIsAdmin() && !this.userIsSchoolManager(),
    );
    disabled(
      schema.publicProfileImageThumbUrl,
      () => !this.userIsAdmin() && !this.userIsSchoolManager(),
    );
    disabled(
      schema.publicProfileImageOriginalUrl,
      () => !this.userIsAdmin() && !this.userIsSchoolManager(),
    );
    disabled(
      schema.publicCoverImageUrl,
      () => !this.userIsAdmin() && !this.userIsSchoolManager(),
    );
    disabled(
      schema.publicCoverImageOriginalUrl,
      () => !this.userIsAdmin() && !this.userIsSchoolManager(),
    );
    disabled(
      schema.publicBioMarkdown,
      () => !this.userIsAdmin() && !this.userIsSchoolManager(),
    );
  });

  // Get an editable version of the school for save (it's the same as the model).
  editableSchool = computed<School>(() => this.schoolFormModel());

  todayIsoString = signal(new Date().toISOString().split('T')[0]);

  isSchoolLicenseExpired = computed((): ExpiryStatus => {
    const s = this.school();
    if (!s) return ExpiryStatus.Valid;
    const expires = s.schoolLicenseExpires;
    if (!expires || expires >= this.todayIsoString()) return ExpiryStatus.Valid;

    const expireDate = new Date(expires);
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
    return expireDate >= sixMonthsAgo ? ExpiryStatus.Recent : ExpiryStatus.Expired;
  });

  /** Warn when school license expiration doesn't match renewalDate + 1 year. */
  schoolLicenseDateMismatch = computed(() => {
    const s = this.editableSchool();
    if (!s.schoolLicenseRenewalDate || !s.schoolLicenseExpires) return null;
    const expected = this.addYears(s.schoolLicenseRenewalDate, 1);
    if (s.schoolLicenseExpires === expected) return null;
    return `Expected expiration ${expected} (1 year after renewal ${s.schoolLicenseRenewalDate}), but got ${s.schoolLicenseExpires}.`;
  });

  /** Add N years to a YYYY-MM-DD date string, returning a YYYY-MM-DD string. */
  private addYears(dateStr: string, years: number): string {
    const d = new Date(dateStr + 'T00:00:00Z');
    d.setUTCFullYear(d.getUTCFullYear() + years);
    return d.toISOString().substring(0, 10);
  }

  isOwnerLicenseExpired = computed((): ExpiryStatus => {
    const o = this.owner();
    if (!o) return ExpiryStatus.Valid;
    const expires = o.instructorLicenseExpires;
    if (!expires || o.instructorLicenseType === 'Life' || expires >= this.todayIsoString()) return ExpiryStatus.Valid;

    const expireDate = new Date(expires);
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
    return expireDate >= sixMonthsAgo ? ExpiryStatus.Recent : ExpiryStatus.Expired;
  });

  isSaving = signal(false);
  isDeleting = signal(false);
  deleteProgress = signal('');
  isDirty = computed(
    () =>
      this.form().dirty() ||
      this.schoolIdAssignment().kind !== AssignKind.UnchangedExistingId,
  );

  updateStudentsCheckbox = signal<boolean>(true);
  studentsToUpdateCount = signal<number>(0);

  userIsAdmin = computed(() => this.stateService.user()?.isAdmin ?? false);
  userIsSchoolManager = computed(() => {
    const user = this.stateService.user();
    if (!user) return false;
    const school = this.school();
    if (!school) return false;
    const member = user.member;
    const insId = member.instructorId;
    if (
      insId &&
      (insId === school.ownerInstructorId ||
        school.managerInstructorIds.includes(insId))
    ) {
      return true;
    }
    if (member.docId && member.docId === school.ownerMemberDocId) {
      return true;
    }
    const managed = user.schoolsManaged;
    return (
      (!!school.docId && managed.includes(school.docId)) ||
      (!!school.schoolId && managed.includes(school.schoolId))
    );
  });

  allSchools = computed(() => this.membersService.schools.entries());

  expectedNextSchoolId = computed(() => {
    const counters = this.membersService.counters();
    if (!counters) return '';
    return `SCH-${counters.schoolIdCounter + 1}`;
  });

  initSchoolIdAssignment(): Assignment {
    const s = this.school();
    if (!s || s.schoolId.trim() === '') {
      return {
        kind: AssignKind.AssignNewAutoId,
        curId: '',
      };
    } else {
      return {
        kind: AssignKind.UnchangedExistingId,
        curId: s.schoolId,
      };
    }
  }
  schoolIdAssignment = linkedSignal<Assignment>(() =>
    this.initSchoolIdAssignment(),
  );

  owner = computed(() => {
    const ownerMemId = this.editableSchool().ownerInstructorId;
    const owner = this.membersService.instructors.get(ownerMemId);
    return owner || null;
  });
  managers = computed(() => {
    const managerMemIds = this.editableSchool().managerInstructorIds;
    return managerMemIds.map(
      (memberDocId) =>
        this.membersService.instructors.get(memberDocId) || null,
    );
  });

  /** Returns true when a given manager ID is the same as the owner ID. */
  isManagerAlsoOwner(managerId: string): boolean {
    const ownerId = this.editableSchool().ownerInstructorId;
    return ownerId !== '' && managerId !== '' && managerId === ownerId;
  }

  /** Computed: true when any manager in the list is also the owner. */
  hasOwnerAsManager = computed(() => {
    const school = this.editableSchool();
    return school.managerInstructorIds.some((id) => this.isManagerAlsoOwner(id));
  });

  instructorDisplayFns = {
    toChipId: (i: InstructorPublicData) => i.instructorId,
    toName: (i: InstructorPublicData) => i.instructorId ? `${i.name} [${i.instructorId}]` : i.name,
  };

  // --- Public profile page: images and description ---
  readonly profileLargeDimensions = { width: 400, height: 400 };
  readonly profileThumbDimensions = { width: 96, height: 96 };
  readonly coverLargeDimensions = { width: 1200, height: 450 };
  readonly coverThumbDimensions = { width: 400, height: 150 };

  isEditingProfileCrop = signal(false);
  isEditingCoverCrop = signal(false);
  isUploadingProfileImage = signal(false);
  isUploadingCoverImage = signal(false);
  profileImageError = signal<string | null>(null);
  coverImageError = signal<string | null>(null);

  editProfileCrop() {
    this.isEditingProfileCrop.set(true);
  }
  cancelProfileCrop() {
    this.isEditingProfileCrop.set(false);
  }
  editCoverCrop() {
    this.isEditingCoverCrop.set(true);
  }
  cancelCoverCrop() {
    this.isEditingCoverCrop.set(false);
  }

  async onProfileImageCropped(event: {
    thumbBlob: Blob;
    largeBlob: Blob;
    originalFile?: File;
  }) {
    const docId = this.editableSchool().docId;
    if (!docId) {
      this.profileImageError.set('Please save the school before uploading images.');
      return;
    }
    this.isUploadingProfileImage.set(true);
    this.profileImageError.set(null);
    try {
      const storage = getStorage(this.firebaseApp);
      const largeRef = ref(storage, `schools/${docId}/images/profile_large`);
      await uploadBytes(largeRef, event.largeBlob, { contentType: event.largeBlob.type || 'image/png' });
      const largeUrl = await getDownloadURL(largeRef);

      const thumbRef = ref(storage, `schools/${docId}/images/profile_thumb`);
      await uploadBytes(thumbRef, event.thumbBlob, { contentType: event.thumbBlob.type || 'image/png' });
      const thumbUrl = await getDownloadURL(thumbRef);

      if (event.originalFile) {
        const origRef = ref(storage, `schools/${docId}/images/profile_original`);
        await uploadBytes(origRef, event.originalFile, {
          contentType: event.originalFile.type || 'application/octet-stream',
        });
        const origUrl = await getDownloadURL(origRef);
        this.form.publicProfileImageOriginalUrl().value.set(origUrl);
        this.form.publicProfileImageOriginalUrl().markAsDirty();
      }

      this.form.publicProfileImageUrl().value.set(largeUrl);
      this.form.publicProfileImageUrl().markAsDirty();
      this.form.publicProfileImageThumbUrl().value.set(thumbUrl);
      this.form.publicProfileImageThumbUrl().markAsDirty();
      this.isEditingProfileCrop.set(false);
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : 'Unknown error';
      console.error('Error uploading school profile image:', e);
      this.profileImageError.set('Failed to upload image: ' + message);
    } finally {
      this.isUploadingProfileImage.set(false);
    }
  }

  async onCoverImageCropped(event: { largeBlob: Blob; originalFile?: File }) {
    const docId = this.editableSchool().docId;
    if (!docId) {
      this.coverImageError.set('Please save the school before uploading images.');
      return;
    }
    this.isUploadingCoverImage.set(true);
    this.coverImageError.set(null);
    try {
      const storage = getStorage(this.firebaseApp);
      const coverRef = ref(storage, `schools/${docId}/images/cover_large`);
      await uploadBytes(coverRef, event.largeBlob, { contentType: event.largeBlob.type || 'image/png' });
      const coverUrl = await getDownloadURL(coverRef);

      if (event.originalFile) {
        const origRef = ref(storage, `schools/${docId}/images/cover_original`);
        await uploadBytes(origRef, event.originalFile, {
          contentType: event.originalFile.type || 'application/octet-stream',
        });
        const origUrl = await getDownloadURL(origRef);
        this.form.publicCoverImageOriginalUrl().value.set(origUrl);
        this.form.publicCoverImageOriginalUrl().markAsDirty();
      }

      this.form.publicCoverImageUrl().value.set(coverUrl);
      this.form.publicCoverImageUrl().markAsDirty();
      this.isEditingCoverCrop.set(false);
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : 'Unknown error';
      console.error('Error uploading school cover image:', e);
      this.coverImageError.set('Failed to upload image: ' + message);
    } finally {
      this.isUploadingCoverImage.set(false);
    }
  }

  removeProfileImage() {
    this.form.publicProfileImageUrl().value.set('');
    this.form.publicProfileImageUrl().markAsDirty();
    this.form.publicProfileImageThumbUrl().value.set('');
    this.form.publicProfileImageThumbUrl().markAsDirty();
    this.form.publicProfileImageOriginalUrl().value.set('');
    this.form.publicProfileImageOriginalUrl().markAsDirty();
  }

  removeCoverImage() {
    this.form.publicCoverImageUrl().value.set('');
    this.form.publicCoverImageUrl().markAsDirty();
    this.form.publicCoverImageOriginalUrl().value.set('');
    this.form.publicCoverImageOriginalUrl().markAsDirty();
  }

  onBioChanged(markdown: string) {
    if ((this.form.publicBioMarkdown().value() ?? '') === markdown) {
      return;
    }
    this.form.publicBioMarkdown().value.set(markdown);
    this.form.publicBioMarkdown().markAsDirty();
  }

  // Link to this school's public profile page. Only available for an existing,
  // saved school that has a human-readable schoolId.
  publicListingHref = computed(() => {
    if (this.isNewSchool()) return '';
    const schoolId = this.editableSchool()?.schoolId;
    if (!schoolId) return '';
    return this.routingService.hrefForView(Views.SchoolView, { schoolId });
  });

  // True when the saved school has a linked Google Class Calendar ID or URL.
  hasClassCalendar = computed(() => {
    if (this.isNewSchool()) return false;
    return Boolean(extractGoogleCalendarId(this.school()?.schoolClassGoogleCalendarId || ''));
  });

  // True when the current form value has a valid Google Class Calendar link.
  hasEditableClassCalendar = computed(() =>
    Boolean(extractGoogleCalendarId(this.editableSchool().schoolClassGoogleCalendarId || '')),
  );

  // True when the saved school has both a linked Class Calendar and Class Check-In opted in.
  hasCheckInEnabled = computed(
    () => this.hasClassCalendar() && this.school()?.classCheckInEnabled === true,
  );

  // Route identifier used for calendar and check-in links (prefers human-readable schoolId, falls back to docId).
  private calendarRouteSchoolId = computed(() => {
    if (this.isNewSchool()) return '';
    const s = this.school() ?? this.editableSchool();
    return (s?.schoolId || s?.docId || '').trim();
  });

  private canManageCheckIn = computed(
    () =>
      (this.userIsAdmin() || this.userIsSchoolManager()) &&
      this.featureFlags.classCheckInAvailable(),
  );

  // Public class schedule calendar for this school (when a calendar is linked).
  classCalendarHref = computed(() => {
    const schoolId = this.calendarRouteSchoolId();
    if (!schoolId || !this.hasClassCalendar()) return '';
    return this.routingService.hrefForView(Views.SchoolCalendarView, { schoolId });
  });

  // Student check-in page for this school's class calendar.
  classCheckInHref = computed(() => {
    const schoolId = this.calendarRouteSchoolId();
    if (
      !schoolId ||
      !this.hasCheckInEnabled() ||
      !this.featureFlags.classCheckInAvailable()
    ) {
      return '';
    }
    return this.routingService.hrefForView(Views.SchoolCalendarCheckIn, { schoolId });
  });

  // Check-in & balance defaults settings tab for this school's class calendar.
  checkInSettingsHref = computed(() => {
    const schoolId = this.calendarRouteSchoolId();
    if (!schoolId || !this.hasCheckInEnabled() || !this.canManageCheckIn()) return '';
    return this.routingService.hrefForView(
      Views.SchoolAttendance,
      { schoolId },
      { tab: 'settings' },
    );
  });

  // Dedicated QR codes page for this school's class calendar.
  checkInQrHref = computed(() => {
    const schoolId = this.calendarRouteSchoolId();
    if (!schoolId || !this.hasCheckInEnabled() || !this.canManageCheckIn()) return '';
    return this.routingService.hrefForView(Views.SchoolQrCodes, { schoolId });
  });

  // Attendance roster tab for this school's class calendar.
  attendanceRosterHref = computed(() => {
    const schoolId = this.calendarRouteSchoolId();
    if (!schoolId || !this.hasCheckInEnabled() || !this.canManageCheckIn()) return '';
    return this.routingService.hrefForView(
      Views.SchoolAttendance,
      { schoolId },
      { tab: 'roster' },
    );
  });

  // Students & class balances tab for this school's class calendar.
  studentBalancesHref = computed(() => {
    const schoolId = this.calendarRouteSchoolId();
    if (!schoolId || !this.hasCheckInEnabled() || !this.canManageCheckIn()) return '';
    return this.routingService.hrefForView(
      Views.SchoolAttendance,
      { schoolId },
      { tab: 'students' },
    );
  });

  // Link for school managers to the license purchase page with this school
  // pre-selected for renewal; '' when not applicable (non-managers, new schools,
  // or life licenses — an empty schoolLicenseExpires means a life license, as in
  // the ACL builder in on-member-update.ts — which never need renewing).
  licenseRenewalHref = computed(() => {
    const school = this.school();
    if (!school?.schoolId || !school.schoolLicenseExpires || !this.userIsSchoolManager()) {
      return '';
    }
    return this.routingService.hrefForView(Views.SchoolLicensePurchase, {
      schoolId: school.schoolId,
    });
  });

  // Short human-readable license status shown on the renewal link, e.g.
  // "License valid until 2027-01-01" or "License expired 2025-03-01".
  licenseStatusText = computed(() => {
    const expires = this.school()?.schoolLicenseExpires;
    if (!expires) return 'Life license';
    return expires >= this.todayIsoString()
      ? `License valid until ${expires}`
      : `License expired ${expires}`;
  });

  constructor() {
    effect(async () => {
      const s = this.school();
      const current = this.editableSchool()?.schoolId;
      const orig = s?.schoolId;
      if (orig && current && orig !== current) {
        const count = await this.membersService.countMembersWithSchoolId(orig);
        this.studentsToUpdateCount.set(count);
      } else {
        this.studentsToUpdateCount.set(0);
      }
    });
  }

  updateSchool() {
    // No longer needed with Signal Forms as it's reactive
  }

  handleSchoolIdAssignmentChange(assignment: Assignment) {
    this.schoolIdAssignment.set(assignment);
    if (
      assignment.kind === AssignKind.UnchangedExistingId ||
      assignment.kind === AssignKind.AssignNewAutoId
    ) {
      return;
    }

    if (assignment.kind === AssignKind.AssignNewManualId) {
      this.form.schoolId().value.set(assignment.newId);
    } else if (assignment.kind === AssignKind.RemoveId) {
      this.form.schoolId().value.set('');
    }
  }

  removeManager(index: number) {
    const currentManagers = this.managers();
    const newManagers = [...currentManagers];
    newManagers.splice(index, 1);
    this.form.managerInstructorIds().value.update((managers: string[]) => {
      const newManagers = [...managers];
      newManagers.splice(index, 1);
      return newManagers;
    });
    this.form.managerInstructorIds().markAsDirty();
  }

  updateManagerId(index: number, value: string) {
    const match = value.match(/\[([^\]]+)\]$/);
    const rawId = match ? match[1] : value;
    this.form.managerInstructorIds().value.update((managers: string[]) => {
      const newManagers = [...managers];
      newManagers[index] = rawId;
      return newManagers;
    });
    this.form.managerInstructorIds().markAsDirty();
  }

  addManager() {
    this.form.managerInstructorIds().value.update((m) => [...m, '']);
    this.form.managerInstructorIds().markAsDirty();
  }

  updateOwner(value: string) {
    const match = value.match(/\[([^\]]+)\]$/);
    const rawId = match ? match[1] : value;
    this.form.ownerInstructorId().value.set(rawId);
    this.form.ownerInstructorId().markAsDirty();
  }

  cancel($event: Event) {
    this.form().reset();
    this.schoolIdAssignment.set(this.initSchoolIdAssignment());
    $event.preventDefault();
    $event.stopPropagation();
    this.navigateBack();
  }

  // Leaving the editor goes where the back link goes: one level up the
  // navigation tree (the schools list this school was opened from).
  private navigateBack() {
    this.routingService.navigateTo(this.navTree.parent()?.url ?? '/');
  }

  isDupSchoolId = computed(() => {
    const school = this.editableSchool();
    if (!school) {
      return false;
    }
    return this.allSchools().some(
      (s) =>
        s.schoolId?.toLowerCase() === school.schoolId?.toLowerCase() &&
        s.docId !== school.docId,
    );
  });

  protected calendarVerifyRef = viewChild(CalendarVerifyStatusComponent);
  protected calendarVerifyResult = signal<VerifyClassCalendarResponse | null>(null);

  async saveSchool(event: Event) {
    event.preventDefault();
    this.isSaving.set(true);
    this.asyncError.set(null);
    try {
      const school = this.editableSchool()!;
      const normalizedCalendarId = extractGoogleCalendarId(
        school.schoolClassGoogleCalendarId,
      );
      school.schoolClassGoogleCalendarId = normalizedCalendarId;
      this.form.schoolClassGoogleCalendarId().value.set(normalizedCalendarId);
      const checkInEnabled = Boolean(normalizedCalendarId && school.classCheckInEnabled);
      school.classCheckInEnabled = checkInEnabled;
      this.form.classCheckInEnabled().value.set(checkInEnabled);

      const origSchool = this.school();
      const origCalendarId = extractGoogleCalendarId(
        origSchool?.schoolClassGoogleCalendarId || '',
      );
      if (normalizedCalendarId && (checkInEnabled || normalizedCalendarId !== origCalendarId)) {
        const verified =
          this.calendarVerifyResult() ?? (await this.calendarVerifyRef()?.verify());
        if (
          verified &&
          (verified.status === ClassCalendarVerificationStatus.PrivateOrNotFound ||
            verified.status === ClassCalendarVerificationStatus.FreeBusyOnly ||
            verified.status === ClassCalendarVerificationStatus.InvalidFormat)
        ) {
          throw new Error(verified.message);
        }
      }

      const schoolIdAssignment = this.schoolIdAssignment().kind;
      if (schoolIdAssignment === AssignKind.AssignNewAutoId) {
        school.schoolId = await this.membersService.createNextSchoolId();
      } else if (school.schoolId === '') {
        throw new Error(`School ID cannot be empty.`);
      }

      const origId = origSchool?.schoolId || '';

      if (this.updateStudentsCheckbox() && this.studentsToUpdateCount() > 0 && origId && school.schoolId && origId !== school.schoolId) {
        await this.membersService.setSchoolAndUpdateMembers(school, origId);
      } else {
        if (origId && school.schoolId && origId !== school.schoolId && school.docId) {
          await this.membersService.clearSchoolMembers(school.docId);
        }
        // For admins, skip the diff optimization (don't pass oldSchool) so that
        // all initSchool() defaults get written to Firestore, backfilling any
        // missing fields. Non-admins (school managers) need the diff to stay
        // within the Firestore rules' affectedKeys().hasOnly(...) constraint.
        const oldSchoolForDiff = this.userIsAdmin() ? undefined : origSchool || undefined;
        await this.membersService.setSchool(school, oldSchoolForDiff);
      }

      this.form().reset();
      this.isSaving.set(false);
      this.navigateBack();
    } catch (e: unknown) {
      console.error(e);
      this.asyncError.set(e as Error);
      this.isSaving.set(false);
    }
  }

  deleteSchool($event: Event) {
    $event.preventDefault();
    $event.stopPropagation();
    this.asyncError.set(null);
    this.showDeleteConfirmModal.set(true);
  }

  async confirmDeleteSchool(): Promise<void> {
    if (this.editableSchool().docId) {
      try {
        this.isDeleting.set(true);
        await this.membersService.deleteSchool(
          this.editableSchool().docId,
          (msg) => this.deleteProgress.set(msg)
        );
        this.showDeleteConfirmModal.set(false);
        this.navigateBack();
      } catch (e: unknown) {
        console.error(e);
        this.asyncError.set(e as Error);
        this.showDeleteConfirmModal.set(false);
      } finally {
        this.isDeleting.set(false);
        this.deleteProgress.set('');
      }
    }
  }

  isTogglingChat = signal(false);
  chatToggleError = signal<string | null>(null);

  schoolChatHref = computed<string | null>(() => {
    const s = this.editableSchool();
    if (!s?.docId || !s.chatEnabled) return null;
    return this.routingService.hrefForView(Views.SchoolChatChannel, {
      schoolDocId: s.docId,
      channelId: 'class-updates',
    });
  });

  async onToggleSchoolChat(enabled: boolean): Promise<void> {
    const s = this.editableSchool();
    if (!s?.docId || this.isTogglingChat()) return;
    this.isTogglingChat.set(true);
    this.chatToggleError.set(null);
    try {
      await this.schoolChatService.setSchoolChatEnabled({
        schoolDocId: s.docId,
        enabled,
      });
      const updated: School = { ...s, chatEnabled: enabled };
      this.schoolFormModel.set(updated);
      this.membersService.schools.upsert(updated);
    } catch (e: unknown) {
      this.chatToggleError.set(
        e instanceof Error ? e.message : 'Failed to update School Chat setting.',
      );
    } finally {
      this.isTogglingChat.set(false);
    }
  }

  closeErrors() {
    this.asyncError.set(null);
  }

  asyncError = signal<Error | null>(null);
  errorMessage = computed(() => {
    const errors: string[] = [];
    const school = this.editableSchool();
    if (!school) {
      return [];
    }
    if (this.isDupSchoolId()) {
      errors.push('This school ID is already in use.');
    }
    const schoolNameErrors = this.form.schoolName().errors();
    if (
      schoolNameErrors &&
      schoolNameErrors.length > 0 &&
      schoolNameErrors[0]
    ) {
      errors.push(schoolNameErrors[0].message ?? 'School Name is invalid.');
    }
    if (
      this.form.ownerInstructorId().value().trim() === '' &&
      !school.ownerMemberDocId
    ) {
      errors.push('School must have an owner.');
    }
    if (
      this.form.schoolId().value().trim() === '' &&
      this.schoolIdAssignment().kind !== AssignKind.AssignNewAutoId
    ) {
      errors.push('School ID cannot be empty for a new school.');
    }
    if (this.hasOwnerAsManager()) {
      errors.push('The owner is already considered a manager — no need to list them as a manager too.');
    }
    const asyncError = this.asyncError();
    if (asyncError) {
      errors.push(asyncError.message);
    }
    return errors;
  });
}
