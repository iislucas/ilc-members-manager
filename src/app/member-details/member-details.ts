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
  resource,
  effect,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  MasterLevel,
  MASTER_LEVEL_ORDER,
  masterLevelLabel,
  highestMasterLevel,
  toMasterLevel,
  expectedMinStudentLevelForApplication,
  studentLevelRank,
  InstructorLicenseType,
  StudentLevel,
  ApplicationLevel,
} from '../../../functions/src/data-model/curriculum';
import {
  Member,
  MembershipType,
  AgeCategory,
  initMember,
  isValidPrimaryInstructorId,
} from '../../../functions/src/data-model/members';
import {
  VideoGrant,
  VideoItem,
  VideoSeries,
} from '../../../functions/src/data-model/vod';
import { NotificationKind } from '../../../functions/src/data-model/notifications';
import { School } from '../../../functions/src/data-model/schools';
import { normalizeEmails, emailListIncludes } from '../../../functions/src/data-model/email';
import { extractGoogleCalendarId } from '../../../functions/src/calendar.types';
import {
  form,
  FormField,
  required,
  email,
  debounce,
  FieldTree,
  disabled,
} from '@angular/forms/signals';
import { IconComponent } from '../icons/icon.component';
import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService } from '../firebase-state.service';
import { SpinnerComponent } from '../spinner/spinner.component';
import { deepObjEq } from '../utils';
import {
  AssignKind,
  Assignment,
  IdAssignmentComponent,
} from '../id-assignment/id-assignment';
import { AutocompleteComponent } from '../autocomplete/autocomplete';
import { PublicInstructorSelectorComponent } from '../public-instructor-selector/public-instructor-selector';
import { CountryCode } from '../country-codes';
import {
  Timestamp,
  collection,
  addDoc,
  getFirestore,
} from 'firebase/firestore';
import { getStorage, ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { RoutingService } from '../routing.service';
import { AppPathPatterns, Views, FIREBASE_APP } from '../app.config';
import { MemberRowHeaderComponent } from '../member-row-header/member-row-header';
import { ImageUploadPreviewComponent } from '../image-upload-preview/image-upload-preview';
import { MarkdownEditor } from '../markdown-editor/markdown-editor';
import { ConfirmDeleteModalComponent } from '../confirm-delete-modal/confirm-delete-modal.component';
import { MergeMembersModalComponent } from '../merge-members-modal/merge-members-modal';
import { MergeMembersResponse } from '../../../functions/src/data-model/member-merge';
import { PasswordSetupComponent } from '../inline-auth/password-setup.component';
import { environment } from '../../environments/environment';
import { NotificationService } from '../notification.service';
import { FeatureFlagsService } from '../feature-flags.service';

export interface GroupedGrantItem {
  videoId: string;
  title: string;
  partIndex?: number;
  durationSeconds?: number;
  isGranted: boolean;
  grant?: VideoGrant;
  grantKind?: string;
  grantedAt?: string;
  notes?: string;
  videoItem?: VideoItem;
}

export interface GroupedSeriesGrant {
  id: string;
  isSeries: boolean;
  seriesId?: string;
  title: string;
  subtitle?: string;
  description?: string;
  totalVideosCount: number;
  grantedVideosCount: number;
  isFullSeriesGranted: boolean;
  grantKind: string;
  latestGrantedAt?: string;
  notes?: string;
  items: GroupedGrantItem[];
}

@Component({
  selector: 'app-member-details',
  standalone: true,
  imports: [
    FormField,
    IconComponent,
    SpinnerComponent,
    IdAssignmentComponent,
    AutocompleteComponent,
    PublicInstructorSelectorComponent,
    MemberRowHeaderComponent,
    ImageUploadPreviewComponent,
    MarkdownEditor,
    ConfirmDeleteModalComponent,
    MergeMembersModalComponent,
    PasswordSetupComponent,
  ],
  templateUrl: './member-details.html',
  styleUrl: './member-details.scss',
})
export class MemberDetailsComponent {
  private firebaseState = inject(FirebaseStateService);
  public membersService = inject(DataManagerService);
  protected featureFlags = inject(FeatureFlagsService);
  public routingService: RoutingService<AppPathPatterns> =
    inject(RoutingService);
  private firebaseApp = inject(FIREBASE_APP);
  // all values from the member service, used for dup-checking...
  // Maybe we can use membersService.members? and not need this...?
  allMembers = input.required<Member[]>();
  basePath = input<string>('members');
  close = output();
  headerMenuOpen = signal<boolean>(false);
  showDeleteConfirmModal = signal<boolean>(false);
  showScheduleDeletionModal = signal<boolean>(false);
  showMergeModal = signal<boolean>(false);
  mergeSuccessMessage = signal<string | null>(null);

  // Constants
  environment = environment;
  AssignKind = AssignKind;
  MembershipType = MembershipType;
  membershipTypes = Object.values(MembershipType);
  InstructorLicenseType = InstructorLicenseType;
  instructorLicenseTypes = Object.values(InstructorLicenseType);
  studentLevels = Object.values(StudentLevel);
  applicationLevels = Object.values(ApplicationLevel);
  masterLevels = MASTER_LEVEL_ORDER;
  masterLevelLabel = masterLevelLabel;
  Views = Views;
  membershipLink = computed(() =>
    this.routingService.hrefForView(Views.BecomeAMember),
  );
  notificationService = inject(NotificationService);
  NotificationKind = NotificationKind;
  notificationKinds = Object.values(NotificationKind);

  getNotificationKindLabel(kind: NotificationKind): string {
    switch (kind) {
      case NotificationKind.GradingRequestAccepted:
        return 'Grading Request Accepted';
      case NotificationKind.GradingRequestsYouAsInstructor:
        return 'Grading Requests (You as Grading Manager)';
      case NotificationKind.GradingManagerAdded:
        return 'Added as Grading Manager';
      case NotificationKind.GradingManagerRemoved:
        return 'Removed as Grading Manager';
      case NotificationKind.GradingPurchased:
        return 'Grading Purchased';
      case NotificationKind.GradingPassed:
        return 'Grading Passed';
      case NotificationKind.GradingNotPassed:
        return 'Grading Result (Not Passed)';
      case NotificationKind.BlogPost:
        return 'New Blog Post / Update';
      case NotificationKind.NewEventPosted:
        return 'New Event Posted';
      case NotificationKind.EventProposalSubmitted:
        return 'Event Listing Request Submitted';
      case NotificationKind.PurchaseFulfilled:
        return 'Purchase Processed';
      case NotificationKind.ManualOrderFulfilled:
        return 'Manual Order Fulfilled';
      case NotificationKind.PrimaryInstructorRemoved:
        return 'Removed by Your Primary Instructor';
      case NotificationKind.MembershipMarkedInactive:
        return 'Membership Marked Inactive';
      case NotificationKind.StudentSelectedInstructor:
        return 'New Student Selected You as Instructor';
      case NotificationKind.StudentSelectedSchool:
        return 'New Student Joined Your School';
      case NotificationKind.StudentMembershipActivated:
        return 'Student Membership Activated';
      case NotificationKind.NewUpload:
        return 'New Uploaded Material (Admins)';
      case NotificationKind.NewUploadsSummary:
        return 'New Uploads Summary (Admins)';
      case NotificationKind.BlogPostsSummary:
        return 'New Blog Posts Summary';
      case NotificationKind.PendingEventsSummary:
        return 'Pending Events Summary (Admins)';
      case NotificationKind.OrderIssuesSummary:
        return 'Order Issues Summary (Admins)';
      case NotificationKind.UnpaidGradingsSummary:
        return 'Unpaid Gradings Summary';
      case NotificationKind.ClassCheckInUndone:
        return 'Student Undid Class Check-In';
      default:
        return kind;
    }
  }

  // The core object of interest.
  member = input.required<Member>();

  // The signal holding the data model for the form.
  memberFormModel = signal<Member>(initMember());

  // Use form() to create a FieldTree for validation and state tracking.
  form: FieldTree<Member> = form(this.memberFormModel, (schema) => {
    required(schema.name, { message: 'Name is required.' });
    // Email no longer required
    // TODO: email validation for array...
    required(schema.membershipType, {
      message: 'Membership type is required.',
    });

    disabled(schema.name, () => !this.userIsMemberSchoolManagerOrAdmin());
    disabled(schema.emails, () => !this.userIsMemberSchoolManagerOrAdmin());
    disabled(schema.address, () => !this.userIsMemberSchoolManagerOrAdmin());
    disabled(schema.city, () => !this.userIsMemberSchoolManagerOrAdmin());
    disabled(schema.zipCode, () => !this.userIsMemberSchoolManagerOrAdmin());
    disabled(
      schema.countyOrState,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(schema.country, () => !this.userIsMemberSchoolManagerOrAdmin());
    disabled(schema.phone, () => !this.userIsMemberSchoolManagerOrAdmin());
    disabled(schema.gender, () => !this.userIsMemberSchoolManagerOrAdmin());
    disabled(
      schema.dateOfBirth,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(
      schema.primaryInstructorId,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(schema.primarySchoolId, () => !this.userIsMemberOrAdmin());
    disabled(schema.membershipType, () => !this.userIsSchoolManagerOrAdmin());
    disabled(
      schema.firstMembershipStarted,
      () => !this.userIsSchoolManagerOrAdmin(),
    );
    disabled(schema.lastRenewalDate, () => !this.userIsSchoolManagerOrAdmin());
    disabled(
      schema.currentMembershipExpires,
      () => !this.userIsSchoolManagerOrAdmin(),
    );
    disabled(schema.studentLevel, () => !this.userIsSchoolManagerOrAdmin());
    disabled(schema.applicationLevel, () => !this.userIsSchoolManagerOrAdmin());
    disabled(
      schema.instructorLicenseExpires,
      () => !this.userIsSchoolManagerOrAdmin(),
    );
    disabled(
      schema.instructorLicenseRenewalDate,
      () => !this.userIsSchoolManagerOrAdmin(),
    );
    disabled(
      schema.instructorLicenseType,
      () => !this.userIsSchoolManagerOrAdmin(),
    );
    disabled(
      schema.instructorWebsite,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(
      schema.publicClassGoogleCalendarId,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(
      schema.classCheckInEnabled,
      () =>
        !this.userIsMemberSchoolManagerOrAdmin() ||
        !this.hasEditableInstructorClassCalendar(),
    );
    disabled(
      schema.publicEmail,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(
      schema.publicPhone,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(
      schema.publicRegionOrCity,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(
      schema.publicCountyOrState,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(
      schema.publicProfileImageUrl,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(
      schema.publicProfileImageThumbUrl,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(
      schema.publicProfileImageOriginalUrl,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(
      schema.publicCoverImageUrl,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(
      schema.publicCoverImageOriginalUrl,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(
      schema.publicBioMarkdown,
      () => !this.userIsMemberSchoolManagerOrAdmin(),
    );
    disabled(schema.classVideoLibrarySubscription, () => !this.userIsAdmin());
    disabled(
      schema.classVideoLibraryLastRenewalDate,
      () => !this.userIsAdmin(),
    );
    disabled(schema.classVideoLibraryExpirationDate, () => !this.userIsAdmin());
    disabled(schema.notes, () => !this.userIsSchoolManagerOrAdmin());
    disabled(schema.tags, () => !this.userIsAdmin());
  });

  // Sync input member to the form model.
  _sync = effect(() => {
    const m = this.member();
    // We deep clone to ensure the form model has its own copy.
    this.memberFormModel.set(structuredClone(m));
  });

  // Get an editable version of the member for save (it's the same as the model).
  editableMember = computed<Member>(() => this.memberFormModel());

  // --- Date-mismatch warnings (informational, do not block save) ---

  /** Warn when annual membership has no expiry date set. */
  missingExpiryWarning = computed(() => {
    const m = this.editableMember();
    if (m.membershipType !== MembershipType.Annual) return null;
    if (m.currentMembershipExpires && m.currentMembershipExpires.trim() !== '')
      return null;
    return 'Annual membership has no expiry date set.';
  });

  /** Warn when annual membership expiration doesn't match lastRenewalDate + 1 year. */
  membershipDateMismatch = computed(() => {
    const m = this.editableMember();
    if (m.membershipType !== MembershipType.Annual) return null;
    if (!m.lastRenewalDate || !m.currentMembershipExpires) return null;
    const expected = this.addYears(m.lastRenewalDate, 1);
    if (m.currentMembershipExpires === expected) return null;
    return `Expected expiration ${expected} (1 year after renewal ${m.lastRenewalDate}), but got ${m.currentMembershipExpires}.`;
  });

  /** Warn when annual instructor license expiration doesn't match renewal + 1 year. */
  instructorLicenseDateMismatch = computed(() => {
    const m = this.editableMember();
    if (m.instructorLicenseType !== InstructorLicenseType.Annual) return null;
    if (!m.instructorLicenseRenewalDate || !m.instructorLicenseExpires)
      return null;
    const expected = this.addYears(m.instructorLicenseRenewalDate, 1);
    if (m.instructorLicenseExpires === expected) return null;
    return `Expected expiration ${expected} (1 year after renewal ${m.instructorLicenseRenewalDate}), but got ${m.instructorLicenseExpires}.`;
  });

  /** Add N years to a YYYY-MM-DD date string, returning a YYYY-MM-DD string. */
  private addYears(dateStr: string, years: number): string {
    const d = new Date(dateStr + 'T00:00:00Z');
    d.setUTCFullYear(d.getUTCFullYear() + years);
    return d.toISOString().substring(0, 10);
  }

  showInstructorNotes = signal(false);
  showSchoolNotes = signal(false);

  /** Infer membership age category from date of birth. */
  membershipAgeCategory = computed((): AgeCategory => {
    const dob = this.editableMember().dateOfBirth;
    if (!dob) return AgeCategory.None;
    const birthDate = new Date(dob + 'T00:00:00Z');
    if (isNaN(birthDate.getTime())) return AgeCategory.None;
    const today = new Date();
    let age = today.getUTCFullYear() - birthDate.getUTCFullYear();
    const monthDiff = today.getUTCMonth() - birthDate.getUTCMonth();
    if (
      monthDiff < 0 ||
      (monthDiff === 0 && today.getUTCDate() < birthDate.getUTCDate())
    ) {
      age--;
    }
    if (age < 21) return AgeCategory.Under21;
    if (age >= 65) return AgeCategory.Senior;
    return AgeCategory.None;
  });

  // Check if emails have actually changed from the original
  emailsChanged = computed(() => {
    const currentEmails = this.form.emails().value();
    const originalEmails = this.member().emails || [];

    return (
      currentEmails.length !== originalEmails.length ||
      currentEmails.some((email, index) => email !== originalEmails[index])
    );
  });

  selectedMasterLevel = computed<MasterLevel | ''>(() =>
    highestMasterLevel(this.form.mastersLevels().value()),
  );

  mastersLevelsChanged = computed(() => {
    const current = highestMasterLevel(this.form.mastersLevels().value());
    const original = highestMasterLevel(this.member().mastersLevels);
    return current !== original;
  });

  levelTrackMismatchWarning = computed<string | null>(() => {
    const appLvl = this.form.applicationLevel().value();
    if (!appLvl) return null;
    const expectedMinStu = expectedMinStudentLevelForApplication(appLvl);
    if (!expectedMinStu) return null;
    const stuLvl = this.form.studentLevel().value();
    if (studentLevelRank(stuLvl) < studentLevelRank(expectedMinStu)) {
      return `Application ${appLvl} normally comes after Student ${expectedMinStu}. Check whether Application should also be updated or set to None.`;
    }
    return null;
  });

  isDirty = computed(
    () =>
      // For emails, tags, or master level, check if they've actually changed, not just if the field is dirty
      this.emailsChanged() ||
      this.tagsChanged() ||
      this.mastersLevelsChanged() ||
      // For other fields, use the standard dirty check
      (this.form().dirty() && this.hasNonArrayChanges()) ||
      this.memberIdAssignment().kind !== AssignKind.UnchangedExistingId ||
      this.instructorIdAssignment().kind !== AssignKind.UnchangedExistingId,
  );

  // Check if tags have actually changed from the original
  tagsChanged = computed(() => {
    const currentTags = this.form.tags().value();
    const originalTags = this.member().tags || [];

    if (currentTags.length !== originalTags.length) return true;
    // Check if contents are different (assuming order matters or mostly consistent)
    // If order doesn't matter, we should sort, but for now strict order is fine/better for UI.
    return currentTags.some((tag, index) => tag !== originalTags[index]);
  });

  // Helper to check if there are dirty fields other than emails/tags
  private hasNonArrayChanges(): boolean {
    // Simplified: if form is dirty and we're checking, assume non-array changes
    return true;
  }

  isSaving = signal(false);
  saveComplete = computed(() => {
    return this.isSaving() && !this.isDirty();
  });
  countryWithCode = computed<CountryCode | null>(() => {
    const countryName = this.editableMember().country?.trim();
    if (!countryName) return null;
    return (
      this.membersService.countries
        .entries()
        .find(
          (c) =>
            c.name.toLowerCase() === countryName.toLowerCase() ||
            c.id.toLowerCase() === countryName.toLowerCase(),
        ) || null
    );
  });

  // TODO: add error checking, expectedNextMemberId should not be empty!
  expectedNextMemberId = computed(() => {
    const counters = this.membersService.counters();
    if (!counters) return '...loading...';
    const code = this.countryWithCode()?.id;
    if (!code) return 'specified once valid country is selected above';
    const nextId = Math.max((counters.memberIdCounters[code] || 0) + 1, 100);
    return `${code}${nextId}`;
  });

  // TODO: add error checking, expectedNextMemberId should not be empty if
  // this.assignInstructorIdOnSave() is true.
  expectedNextInstructorId = computed(() => {
    const counters = this.membersService.counters();
    if (!counters) return '';
    return Math.max((counters.instructorIdCounter || 0) + 1, 100).toString();
  });

  // For auto-completes, how we show stuff
  countryDisplayFns = {
    toChipId: (c: { id: string; name: string }) => c.id,
    toName: (c: { id: string; name: string }) => c.name,
  };
  schoolDisplayFns = {
    toChipId: (s: School) => s.schoolId,
    toName: (s: School) => s.schoolName,
  };

  isInvalidPrimaryInstructorId = computed(
    () => !isValidPrimaryInstructorId(this.form.primaryInstructorId().value()),
  );

  updateStudentsCheckbox = signal<boolean>(true);
  studentsToUpdateCount = signal<number>(0);

  // Local state, for assigning new instructors...
  initInstructorIdAssignment(member: Member = this.member()): Assignment {
    return {
      kind: AssignKind.UnchangedExistingId,
      curId: member.instructorId,
    };
  }
  initMemberIdAssignment(member: Member = this.member()): Assignment {
    return {
      kind: AssignKind.UnchangedExistingId,
      curId: member.memberId,
    };
  }
  instructorIdAssignment = linkedSignal<Assignment>(() =>
    this.initInstructorIdAssignment(),
  );
  memberIdAssignment = linkedSignal<Assignment>(() =>
    this.initMemberIdAssignment(),
  );

  // User permissions state, for what can be shown.
  canDelete = input<boolean>(true);
  userIsSchoolManagerOrAdmin = computed(() => {
    const user = this.firebaseState.user();
    if (!user) return false;
    if (user.isAdmin) return true;
    const member = this.member();
    return (
      (!!member.primarySchoolId &&
        user.schoolsManaged.includes(member.primarySchoolId)) ||
      (!!member.primarySchoolDocId &&
        user.schoolsManaged.includes(member.primarySchoolDocId))
    );
  });
  userIsAdmin = computed(() => {
    const user = this.firebaseState.user();
    if (!user) return false;
    return user.isAdmin;
  });
  userIsMemberOrAdmin = computed(() => {
    const user = this.firebaseState.user();
    if (!user) return false;
    const emails = this.member().emails || [];
    return user.isAdmin || emailListIncludes(emails, user.firebaseUser.email);
  });
  userIsMemberSchoolManagerOrAdmin = computed(() => {
    const user = this.firebaseState.user();
    if (!user) return false;
    if (user.isAdmin) return true;
    const member = this.member();
    const emails = member.emails || [];
    return (
      emailListIncludes(emails, user.firebaseUser.email) ||
      (!!member.primarySchoolId &&
        user.schoolsManaged.includes(member.primarySchoolId)) ||
      (!!member.primarySchoolDocId &&
        user.schoolsManaged.includes(member.primarySchoolDocId))
    );
  });

  /** True when the member is viewing their own profile (MyProfile route). */
  isOwnProfile = computed(
    () => this.routingService.matchedPatternId() === Views.MyProfile,
  );

  /** True when the user is editing their own profile (by route, docId, or matching email). */
  isEditingSelf = computed(() => {
    if (this.isOwnProfile()) return true;
    const currentMember = this.editableMember();
    const user = this.firebaseState.user();
    if (!user || !currentMember) return false;
    if (currentMember.docId && user.member?.docId === currentMember.docId) return true;
    if (user.memberProfiles?.some((p) => p.docId === currentMember.docId)) return true;
    if (emailListIncludes(currentMember.emails, user.firebaseUser?.email)) return true;
    return false;
  });

  /** True when the signed-in user can set or change their own account password here. */
  canManageOwnPassword = computed(
    () => this.isEditingSelf() && !!this.firebaseState.user()?.firebaseUser?.email,
  );

  /** True when the admin can initiate a member merge from this member view. */
  canMergeMember = computed(
    () => this.userIsAdmin() && Boolean(this.editableMember().docId),
  );

  /** True when Delete (Admin) or Schedule Deletion should appear in the header actions menu. */
  canShowDeleteAction = computed(
    () =>
      !this.editableMember().scheduledDeletionDate &&
      this.canDelete() &&
      (this.userIsAdmin() || this.isEditingSelf()),
  );

  /** True when at least one action is available in the vertical dots header menu. */
  showHeaderActionsMenu = computed(
    () => this.canMergeMember() || this.canShowDeleteAction(),
  );

  /** Primary email for filtering orders / events. */
  memberPrimaryEmail = computed(() => {
    const emails = this.editableMember().emails;
    return emails && emails.length > 0 ? emails[0] : '';
  });

  /** Href to Manage Gradings filtered by this member. */
  memberGradingsLink = computed(() => {
    const m = this.editableMember();
    if (m.docId) {
      return this.routingService.hrefForView(Views.ManageGradings, {
        studentMemberDocId: m.docId,
      });
    }
    if (m.memberId) {
      return this.routingService.hrefForView(Views.ManageGradings, {
        studentMemberId: m.memberId,
      });
    }
    return this.routingService.hrefForView(Views.ManageGradings);
  });

  /** Href to Manage Orders filtered by this member's primary email. */
  memberOrdersLink = computed(() => {
    const email = this.memberPrimaryEmail();
    if (email) {
      return this.routingService.hrefForView(Views.ManageOrders, {
        searchMode: 'term',
        searchField: 'email',
        q: email,
      });
    }
    return this.routingService.hrefForView(Views.ManageOrders);
  });

  /** Href to Manage Events filtered by leading instructor ID or owner docId / email. */
  memberEventsLink = computed(() => {
    const m = this.editableMember();
    if (m.instructorId && m.instructorId.trim() !== '') {
      return this.routingService.hrefForView(Views.ManageEvents, {
        searchMode: 'term',
        searchField: 'leadingInstructorId',
        q: m.instructorId,
      });
    }
    if (m.docId) {
      return this.routingService.hrefForView(Views.ManageEvents, {
        searchMode: 'term',
        searchField: 'ownerDocId',
        q: m.docId,
      });
    }
    const email = this.memberPrimaryEmail();
    if (email) {
      return this.routingService.hrefForView(Views.ManageEvents, {
        searchMode: 'term',
        searchField: 'ownerEmails',
        q: email,
      });
    }
    return this.routingService.hrefForView(Views.ManageEvents);
  });

  /** Href to Manage Materials filtered by memberDocId or instructor ID. */
  memberMaterialsLink = computed(() => {
    const m = this.editableMember();
    if (m.instructorId && m.instructorId.trim() !== '') {
      return this.routingService.hrefForView(Views.ManageMaterials, {
        instructorId: m.instructorId,
      });
    }
    if (m.docId && m.docId.trim() !== '') {
      return this.routingService.hrefForView(Views.ManageMaterials, {
        memberDocId: m.docId,
      });
    }
    return this.routingService.hrefForView(Views.ManageMaterials);
  });

  /** Href to view students of this instructor. */
  memberStudentsLink = computed(() => {
    const m = this.editableMember();
    if (this.isOwnProfile()) {
      return this.routingService.hrefForView(Views.MyStudents);
    }
    return m.instructorId
      ? this.routingService.hrefForView(Views.InstructorStudents, {
          instructorId: m.instructorId,
        })
      : '';
  });

  /** Href to the public instructor profile page. */
  memberPublicProfileLink = computed(() => {
    const m = this.editableMember();
    return m.instructorId
      ? this.routingService.hrefForView(Views.InstructorView, {
          instructorId: m.instructorId,
        })
      : '';
  });

  /** True when the saved member is an instructor with a linked Google Class Calendar. */
  hasInstructorClassCalendar = computed(() => {
    const m = this.member();
    return Boolean(
      m?.instructorId?.trim() &&
        extractGoogleCalendarId(m.publicClassGoogleCalendarId || ''),
    );
  });

  /** True when the current form value has a valid Google Class Calendar link. */
  hasEditableInstructorClassCalendar = computed(() =>
    Boolean(extractGoogleCalendarId(this.editableMember().publicClassGoogleCalendarId || '')),
  );

  /** True when the saved instructor has both a linked Class Calendar and Class Check-In opted in. */
  hasInstructorCheckInEnabled = computed(
    () => this.hasInstructorClassCalendar() && this.member()?.classCheckInEnabled === true,
  );

  private instructorCalendarRouteId = computed(() => {
    const m = this.member();
    return (m?.instructorId || '').trim();
  });

  private canManageInstructorCheckIn = computed(
    () =>
      (this.userIsAdmin() || this.isOwnProfile()) &&
      this.featureFlags.classCheckInAvailable(),
  );

  /** Public class schedule calendar for this instructor (when configured). */
  instructorClassCalendarHref = computed(() => {
    const instructorId = this.instructorCalendarRouteId();
    if (!instructorId || !this.hasInstructorClassCalendar()) return '';
    return this.routingService.hrefForView(Views.ClassCalendarView, { instructorId });
  });

  /** Student check-in page for this instructor's class calendar. */
  instructorCheckInHref = computed(() => {
    const instructorId = this.instructorCalendarRouteId();
    if (
      !instructorId ||
      !this.hasInstructorCheckInEnabled() ||
      !this.featureFlags.classCheckInAvailable()
    ) {
      return '';
    }
    return this.routingService.hrefForView(Views.InstructorCalendarCheckIn, {
      instructorId,
    });
  });

  /** Check-in & balance defaults settings tab for this instructor's class calendar. */
  instructorCheckInSettingsHref = computed(() => {
    const instructorId = this.instructorCalendarRouteId();
    if (
      !instructorId ||
      !this.hasInstructorCheckInEnabled() ||
      !this.canManageInstructorCheckIn()
    ) {
      return '';
    }
    return this.routingService.hrefForView(
      Views.InstructorAttendance,
      { instructorId },
      { tab: 'settings' },
    );
  });

  /** QR codes tab for this instructor's class calendar. */
  instructorCheckInQrHref = computed(() => {
    const instructorId = this.instructorCalendarRouteId();
    if (
      !instructorId ||
      !this.hasInstructorCheckInEnabled() ||
      !this.canManageInstructorCheckIn()
    ) {
      return '';
    }
    return this.routingService.hrefForView(
      Views.InstructorAttendance,
      { instructorId },
      { tab: 'qr' },
    );
  });

  /** Attendance roster tab for this instructor's class calendar. */
  instructorAttendanceRosterHref = computed(() => {
    const instructorId = this.instructorCalendarRouteId();
    if (
      !instructorId ||
      !this.hasInstructorCheckInEnabled() ||
      !this.canManageInstructorCheckIn()
    ) {
      return '';
    }
    return this.routingService.hrefForView(
      Views.InstructorAttendance,
      { instructorId },
      { tab: 'roster' },
    );
  });

  /** Students & class balances tab for this instructor's class calendar. */
  instructorStudentBalancesHref = computed(() => {
    const instructorId = this.instructorCalendarRouteId();
    if (
      !instructorId ||
      !this.hasInstructorCheckInEnabled() ||
      !this.canManageInstructorCheckIn()
    ) {
      return '';
    }
    return this.routingService.hrefForView(
      Views.InstructorAttendance,
      { instructorId },
      { tab: 'students' },
    );
  });

  /** Whether this member owns or manages at least one school. */
  memberHasManagedSchools = computed(() => {
    const m = this.editableMember();
    if (this.isOwnProfile()) {
      const managed = this.firebaseState.user()?.schoolsManaged ?? [];
      if (managed.length > 0) return true;
    }
    const insId = m.instructorId?.trim();
    const docId = m.docId?.trim();
    if (!insId && !docId) return false;
    return this.membersService.schools.entries().some(
      (s) =>
        (!!insId &&
          (s.ownerInstructorId === insId ||
            s.managerInstructorIds.includes(insId))) ||
        (!!docId && s.ownerMemberDocId === docId),
    );
  });

  /** Href to view schools owned or managed by this member. */
  memberSchoolsLink = computed(() => {
    if (!this.memberHasManagedSchools()) return '';
    if (this.isOwnProfile()) {
      return this.routingService.hrefForView(Views.MySchools);
    }
    const m = this.editableMember();
    const insId = m.instructorId?.trim();
    if (insId) {
      return this.routingService.hrefForView(Views.ManageSchools, {
        instructorId: insId,
      });
    }
    if (m.docId) {
      return this.routingService.hrefForView(Views.ManageSchools, {
        memberDocId: m.docId,
      });
    }
    return '';
  });

  // Error handling.
  asyncError = signal<Error | null>(null);

  // VOD Video & Series Grants state (for admin inspection)
  memberVideoGrants = signal<VideoGrant[]>([]);
  isLoadingVideoGrants = signal<boolean>(false);
  showVideoGrantsFold = signal<boolean>(true);
  expandedSeriesIds = signal<Set<string>>(new Set());

  toggleSeriesFold(seriesId: string, event?: Event) {
    event?.stopPropagation();
    this.expandedSeriesIds.update((current) => {
      const next = new Set(current);
      if (next.has(seriesId)) {
        next.delete(seriesId);
      } else {
        next.add(seriesId);
      }
      return next;
    });
  }

  isSeriesExpanded(seriesId: string): boolean {
    return this.expandedSeriesIds().has(seriesId);
  }

  expandAllSeries() {
    const allIds = this.groupedVideoGrants().map((g) => g.id);
    this.expandedSeriesIds.set(new Set(allIds));
  }

  collapseAllSeries() {
    this.expandedSeriesIds.set(new Set());
  }

  groupedVideoGrants = computed<GroupedSeriesGrant[]>(() => {
    const grants = this.memberVideoGrants();
    if (!grants || grants.length === 0) return [];

    const seriesList =
      typeof this.membersService.getVideoSeriesList === 'function'
        ? this.membersService.getVideoSeriesList()
        : [];
    const allVideos = this.membersService.videos.entries();

    const videoMap = new Map<string, VideoItem>();
    for (const v of allVideos) {
      if (v.docId) videoMap.set(v.docId, v);
    }

    const seriesMap = new Map<string, VideoSeries>();
    for (const s of seriesList) {
      if (s.seriesId) seriesMap.set(s.seriesId, s);
    }

    // Map each video to its enclosing series (if any)
    const videoIdToSeriesMap = new Map<string, VideoSeries>();
    for (const s of seriesList) {
      for (const v of s.videos || []) {
        if (v.docId) videoIdToSeriesMap.set(v.docId, s);
      }
    }
    for (const v of allVideos) {
      if (v.seriesId && seriesMap.has(v.seriesId) && v.docId) {
        videoIdToSeriesMap.set(v.docId, seriesMap.get(v.seriesId)!);
      }
    }

    const seriesGrantBuckets = new Map<
      string,
      {
        series: VideoSeries;
        directSeriesGrant?: VideoGrant;
        videoGrants: Map<string, VideoGrant>;
      }
    >();

    const standaloneGrants: VideoGrant[] = [];

    for (const grant of grants) {
      const targetId = grant.videoId || grant.docId;
      if (!targetId) continue;

      if (seriesMap.has(targetId)) {
        const series = seriesMap.get(targetId)!;
        let bucket = seriesGrantBuckets.get(series.seriesId);
        if (!bucket) {
          bucket = { series, videoGrants: new Map() };
          seriesGrantBuckets.set(series.seriesId, bucket);
        }
        bucket.directSeriesGrant = grant;
      } else if (videoIdToSeriesMap.has(targetId)) {
        const series = videoIdToSeriesMap.get(targetId)!;
        let bucket = seriesGrantBuckets.get(series.seriesId);
        if (!bucket) {
          bucket = { series, videoGrants: new Map() };
          seriesGrantBuckets.set(series.seriesId, bucket);
        }
        bucket.videoGrants.set(targetId, grant);
      } else {
        standaloneGrants.push(grant);
      }
    }

    const result: GroupedSeriesGrant[] = [];

    // Process series buckets
    for (const [, bucket] of seriesGrantBuckets) {
      const { series, directSeriesGrant, videoGrants } = bucket;
      const isDirectSeriesGrant = !!directSeriesGrant;

      const constituentVideos = series.videos || [];
      const itemMap = new Map<string, GroupedGrantItem>();

      for (let i = 0; i < constituentVideos.length; i++) {
        const v = constituentVideos[i];
        const vGrant = videoGrants.get(v.docId);
        const isGranted = isDirectSeriesGrant || !!vGrant;
        const grantObj = vGrant || directSeriesGrant;

        itemMap.set(v.docId, {
          videoId: v.docId,
          title: v.title,
          partIndex: v.seriesPartIndex ?? i + 1,
          durationSeconds: v.durationSeconds,
          isGranted,
          grant: grantObj,
          grantKind: grantObj?.grantKind || 'admin_grant',
          grantedAt: grantObj?.grantedAt,
          notes: grantObj?.notes,
          videoItem: v,
        });
      }

      // Extra video grants not in series.videos:
      for (const [vId, vGrant] of videoGrants) {
        if (!itemMap.has(vId)) {
          const v = videoMap.get(vId);
          itemMap.set(vId, {
            videoId: vId,
            title: v?.title || vId,
            partIndex: v?.seriesPartIndex,
            durationSeconds: v?.durationSeconds,
            isGranted: true,
            grant: vGrant,
            grantKind: vGrant.grantKind || 'admin_grant',
            grantedAt: vGrant.grantedAt,
            notes: vGrant.notes,
            videoItem: v,
          });
        }
      }

      const items = Array.from(itemMap.values()).sort((a, b) => {
        const pA = a.partIndex ?? 9999;
        const pB = b.partIndex ?? 9999;
        if (pA !== pB) return pA - pB;
        return a.title.localeCompare(b.title);
      });

      const totalVideosCount = Math.max(
        series.videoCount || 0,
        items.length,
        1,
      );
      const grantedVideosCount = isDirectSeriesGrant
        ? totalVideosCount
        : items.filter((it) => it.isGranted).length;
      const isFullSeriesGranted =
        isDirectSeriesGrant ||
        (grantedVideosCount >= totalVideosCount && totalVideosCount > 0);

      const allDates = [
        directSeriesGrant?.grantedAt,
        ...Array.from(videoGrants.values()).map((g) => g.grantedAt),
      ].filter(Boolean) as string[];
      allDates.sort();
      const latestGrantedAt = allDates[allDates.length - 1];

      const grantKind =
        directSeriesGrant?.grantKind ||
        Array.from(videoGrants.values())[0]?.grantKind ||
        'admin_grant';

      const notes =
        directSeriesGrant?.notes ||
        Array.from(videoGrants.values()).find((g) => g.notes)?.notes;

      result.push({
        id: series.seriesId,
        isSeries: true,
        seriesId: series.seriesId,
        title: series.title,
        subtitle: isFullSeriesGranted
          ? `All ${totalVideosCount} videos granted`
          : `${grantedVideosCount} of ${totalVideosCount} videos granted`,
        description: series.description,
        totalVideosCount,
        grantedVideosCount,
        isFullSeriesGranted,
        grantKind,
        latestGrantedAt,
        notes,
        items,
      });
    }

    // Process standalone / uncataloged grants
    for (const grant of standaloneGrants) {
      const targetId = grant.videoId || grant.docId;
      const v = videoMap.get(targetId);

      result.push({
        id: targetId,
        isSeries: false,
        seriesId: undefined,
        title: v?.title || targetId,
        subtitle: v ? 'Single Video' : 'Target ID Grant',
        description: v?.description,
        totalVideosCount: 1,
        grantedVideosCount: 1,
        isFullSeriesGranted: true,
        grantKind: grant.grantKind || 'admin_grant',
        latestGrantedAt: grant.grantedAt,
        notes: grant.notes,
        items: [
          {
            videoId: targetId,
            title: v?.title || targetId,
            partIndex: v?.seriesPartIndex,
            durationSeconds: v?.durationSeconds,
            isGranted: true,
            grant,
            grantKind: grant.grantKind || 'admin_grant',
            grantedAt: grant.grantedAt,
            notes: grant.notes,
            videoItem: v,
          },
        ],
      });
    }

    return result.sort((a, b) => {
      const dateA = a.latestGrantedAt || '';
      const dateB = b.latestGrantedAt || '';
      if (dateA !== dateB) return dateB.localeCompare(dateA);
      return a.title.localeCompare(b.title);
    });
  });

  totalGrantedVideosCount = computed<number>(() => {
    return this.groupedVideoGrants().reduce(
      (sum, g) => sum + g.grantedVideosCount,
      0,
    );
  });

  formatDuration(seconds?: number): string {
    if (!seconds || seconds <= 0) return '0 min';
    const hours = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    if (hours > 0) {
      return `${hours}h ${mins > 0 ? mins + 'm' : ''}`.trim();
    }
    if (mins > 0) {
      return `${mins}m${secs > 0 && mins < 5 ? ` ${secs}s` : ''}`;
    }
    return `${secs}s`;
  }

  getGrantDisplayTitle(grant: VideoGrant): {
    title: string;
    subtitle?: string;
    isSeries: boolean;
  } {
    const targetId = grant.videoId || grant.docId;
    const seriesList =
      typeof this.membersService.getVideoSeriesList === 'function'
        ? this.membersService.getVideoSeriesList()
        : [];
    const matchedSeries = seriesList.find((s) => s.seriesId === targetId);
    if (matchedSeries) {
      return {
        title: matchedSeries.title,
        subtitle: `Series (${matchedSeries.videoCount} parts)`,
        isSeries: true,
      };
    }

    const allVideos = this.membersService.videos.entries();
    const matchedVideo = allVideos.find((v) => v.docId === targetId);
    if (matchedVideo) {
      const part = matchedVideo.seriesPartIndex
        ? `Part ${matchedVideo.seriesPartIndex}: `
        : '';
      const seriesInfo = matchedVideo.seriesTitle
        ? `Series: ${matchedVideo.seriesTitle}`
        : '';
      return {
        title: `${part}${matchedVideo.title}`,
        subtitle: seriesInfo || 'Individual Video',
        isSeries: false,
      };
    }

    return {
      title: targetId,
      subtitle: 'Target ID',
      isSeries: false,
    };
  }

  formatGrantDate(isoDate?: string): string {
    if (!isoDate) return '';
    return isoDate.split('T')[0] || isoDate;
  }

  openEmailMenuIndex = signal<number | null>(null);

  @HostBinding('class.is-dirty')
  get isDirtyClass() {
    return this.isDirty();
  }

  toggleEmailMenu(index: number, event?: Event) {
    event?.stopPropagation();
    this.openEmailMenuIndex.update((current) =>
      current === index ? null : index,
    );
  }

  addEmail() {
    this.form.emails().value.update((emails) => [...emails, '']);
    this.openEmailMenuIndex.set(null);
  }

  makePrimaryEmail(index: number) {
    this.form.emails().value.update((emails) => {
      if (index <= 0 || index >= emails.length) return emails;
      const target = emails[index];
      const others = emails.filter((_, i) => i !== index);
      return [target, ...others];
    });
    this.form.emails().dirty();
    this.openEmailMenuIndex.set(null);
  }

  removeEmail(index: number) {
    this.form
      .emails()
      .value.update((emails) => emails.filter((_, i) => i !== index));
    this.form.emails().dirty();
    this.openEmailMenuIndex.set(null);
  }

  updateEmail(index: number, event: Event) {
    const val = (event.target as HTMLInputElement).value;
    this.form.emails().value.update((emails) => {
      const newEmails = [...emails];
      newEmails[index] = val;
      return newEmails;
    });
  }

  addTag() {
    this.form.tags().value.update((tags) => [...tags, '']);
  }

  updateTag(index: number, event: Event) {
    const val = (event.target as HTMLInputElement).value;
    this.form.tags().value.update((tags) => {
      const newTags = [...tags];
      newTags[index] = val;
      return newTags;
    });
  }

  removeTag(index: number) {
    this.form.tags().value.update((tags) => tags.filter((_, i) => i !== index));
  }

  updateCountry(value: string) {
    this.form.country().value.set(value);
    this.form.country().markAsDirty();
  }

  updatePrimaryInstructorId(value: string) {
    const trimmed = value.trim();
    if (!isValidPrimaryInstructorId(trimmed)) {
      return;
    }
    this.form.primaryInstructorId().value.set(trimmed);
    this.form.primaryInstructorId().markAsDirty();
  }

  updatePrimarySchoolId(value: string) {
    this.form.primarySchoolId().value.set(value);
    this.form.primarySchoolId().markAsDirty();

    const school = this.membersService.schools.get(value);
    const docId = school ? school.docId : '';
    this.form.primarySchoolDocId().value.set(docId);
    this.form.primarySchoolDocId().markAsDirty();
  }

  // --- Instructor public profile media (profile picture, cover, bio) -------
  // Images are uploaded immediately to Cloud Storage under
  //   instructors/{memberDocId}/images/
  // and their download URLs are written into the form model; they persist to
  // Firestore (and on to the public instructor profile) when the member saves.

  // Output dimensions for the square profile picture and wide cover image.
  readonly profileLargeDimensions = { width: 400, height: 400 };
  readonly profileThumbDimensions = { width: 96, height: 96 };
  readonly coverLargeDimensions = { width: 1200, height: 450 };
  readonly coverThumbDimensions = { width: 400, height: 150 };

  // Prompt shown to instructors above the markdown bio editor.
  readonly bioPrompt =
    'Please say a bit about what most motivates your training ' +
    '(e.g. health, mindfulness, martial arts / fighting, etc?).';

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
    const docId = this.member().docId;
    if (!docId) {
      this.profileImageError.set(
        'Cannot upload image: member has no document ID.',
      );
      return;
    }
    this.isUploadingProfileImage.set(true);
    this.profileImageError.set(null);
    try {
      const storage = getStorage(this.firebaseApp);
      const largeRef = ref(
        storage,
        `instructors/${docId}/images/profile_large`,
      );
      await uploadBytes(largeRef, event.largeBlob, {
        contentType: event.largeBlob.type || 'image/png',
      });
      const largeUrl = await getDownloadURL(largeRef);

      const thumbRef = ref(
        storage,
        `instructors/${docId}/images/profile_thumb`,
      );
      await uploadBytes(thumbRef, event.thumbBlob, {
        contentType: event.thumbBlob.type || 'image/png',
      });
      const thumbUrl = await getDownloadURL(thumbRef);

      if (event.originalFile) {
        const origRef = ref(
          storage,
          `instructors/${docId}/images/profile_original`,
        );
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
      console.error('Error uploading profile image:', e);
      this.profileImageError.set('Failed to upload profile image: ' + message);
    } finally {
      this.isUploadingProfileImage.set(false);
    }
  }

  async onCoverImageCropped(event: { largeBlob: Blob; originalFile?: File }) {
    const docId = this.member().docId;
    if (!docId) {
      this.coverImageError.set(
        'Cannot upload image: member has no document ID.',
      );
      return;
    }
    this.isUploadingCoverImage.set(true);
    this.coverImageError.set(null);
    try {
      const storage = getStorage(this.firebaseApp);
      const coverRef = ref(storage, `instructors/${docId}/images/cover_large`);
      await uploadBytes(coverRef, event.largeBlob, {
        contentType: event.largeBlob.type || 'image/png',
      });
      const coverUrl = await getDownloadURL(coverRef);

      if (event.originalFile) {
        const origRef = ref(
          storage,
          `instructors/${docId}/images/cover_original`,
        );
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
      console.error('Error uploading cover image:', e);
      this.coverImageError.set('Failed to upload cover image: ' + message);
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

  constructor() {
    let lastInstructorCheck: { orig?: string; current?: string } | null = null;
    effect(async () => {
      const orig = this.member()?.instructorId;
      const current = this.form.instructorId().value();
      if (lastInstructorCheck?.orig === orig && lastInstructorCheck?.current === current) {
        return;
      }
      lastInstructorCheck = { orig, current };
      if (orig && current && orig !== current) {
        const count =
          await this.membersService.countMembersWithInstructorId(orig);
        this.studentsToUpdateCount.set(count);
      } else {
        this.studentsToUpdateCount.set(0);
      }
    });

    let lastLoadedGrantsDocId: string | null = null;
    effect(async () => {
      const docId = this.member()?.docId;
      const isAuthReady = this.firebaseState.isAuthReady();
      if (!isAuthReady) {
        return;
      }
      if (docId === lastLoadedGrantsDocId) {
        return;
      }
      lastLoadedGrantsDocId = docId || null;
      if (docId && this.userIsAdmin()) {
        this.isLoadingVideoGrants.set(true);
        try {
          const grants = await this.membersService.getMemberVideoGrants(docId);
          this.memberVideoGrants.set(grants);
        } catch (err) {
          console.error('Failed to load member video grants:', err);
          lastLoadedGrantsDocId = null;
          this.memberVideoGrants.set([]);
        } finally {
          this.isLoadingVideoGrants.set(false);
        }
      } else {
        this.memberVideoGrants.set([]);
      }
    });
  }

  handleInstructorIdAssignmentChange(assignment: Assignment) {
    this.instructorIdAssignment.set(assignment);
    if (
      assignment.kind === AssignKind.UnchangedExistingId ||
      assignment.kind === AssignKind.AssignNewAutoId
    ) {
      return;
    }

    if (assignment.kind === AssignKind.AssignNewManualId) {
      this.form.instructorId().value.set(assignment.newId);
    } else if (assignment.kind === AssignKind.RemoveId) {
      this.form.instructorId().value.set('');
    }
  }

  handleMemberIdAssignmentChange(assignment: Assignment) {
    this.memberIdAssignment.set(assignment);
    if (
      assignment.kind === AssignKind.UnchangedExistingId ||
      assignment.kind === AssignKind.AssignNewAutoId
    ) {
      return;
    }

    if (assignment.kind === AssignKind.AssignNewManualId) {
      this.form.memberId().value.set(assignment.newId);
    } else if (assignment.kind === AssignKind.RemoveId) {
      this.form.memberId().value.set('');
    }
  }

  cancel($event: Event) {
    $event.preventDefault();
    $event.stopPropagation();
    // If dirty, we show "undo changes"
    if (this.isDirty()) {
      // Reset the form model to a fresh clone of the original member
      // This will trigger the effect to sync all fields including emails and autocomplete values
      this.form().reset();
      this.memberFormModel.set(structuredClone(this.member()));
      this.instructorIdAssignment.set(this.initInstructorIdAssignment());
      this.memberIdAssignment.set(this.initMemberIdAssignment());
    } else {
      // if not dirty, we show "close"
      this.close.emit();
    }
  }

  duplicateMembersForEmail = computed(() => {
    const member = this.editableMember();
    if (!this.allMembers || !member) {
      return [];
    }
    const currentEmails = (member.emails || []).map((e) => e.toLowerCase());
    if (currentEmails.length === 0) return [];
    return this.allMembers().filter((m) => {
      if (m.docId === member.docId) return false;
      const otherEmails = (m.emails || []).map((e) => e.toLowerCase());
      return currentEmails.some((e) => otherEmails.includes(e));
    });
  });

  isDupEmail = computed(() => this.duplicateMembersForEmail().length > 0);

  duplicateMembersForMemberId = computed(() => {
    const member = this.editableMember();
    if (
      !this.allMembers ||
      !member ||
      !member.memberId ||
      member.memberId.trim() === ''
    ) {
      return [];
    }
    return this.allMembers().filter(
      (m) =>
        m.memberId.toLowerCase() === member.memberId.toLowerCase() &&
        m.docId !== member.docId,
    );
  });

  duplicateMembersForInstructorId = computed(() => {
    const member = this.editableMember();
    if (
      !this.allMembers ||
      !member ||
      !member.instructorId ||
      member.instructorId.trim() === ''
    ) {
      return [];
    }
    return this.allMembers().filter(
      (m) =>
        m.instructorId.toLowerCase() === member.instructorId.toLowerCase() &&
        m.docId !== member.docId,
    );
  });

  isDupMemberId = computed(() => this.duplicateMembersForMemberId().length > 0);

  private currentRouteMemberId(): string {
    const match = this.routingService.matchedPatternId();
    if (
      match === Views.ManageMemberView ||
      match === Views.SchoolMemberView ||
      match === Views.InstructorStudentView ||
      match === Views.MyStudentView
    ) {
      return this.routingService.signals[match].pathVars.memberId();
    }
    return '';
  }

  gotoMember(memberId: string, options?: { replaceState?: boolean }) {
    if (!memberId) return;
    const base = this.basePath().replace(/^\/+|\/+$/g, '') || 'members';
    this.routingService.navigateTo(`${base}/${encodeURIComponent(memberId)}`, {
      replaceState: options?.replaceState,
    });
  }

  async saveMember(event: Event) {
    event.preventDefault();
    this.isSaving.set(true);
    this.asyncError.set(null);
    try {
      const normalizedCalendarId = extractGoogleCalendarId(
        this.form.publicClassGoogleCalendarId().value(),
      );
      this.form.publicClassGoogleCalendarId().value.set(normalizedCalendarId);
      const checkInEnabled = Boolean(
        normalizedCalendarId && this.form.classCheckInEnabled().value(),
      );
      this.form.classCheckInEnabled().value.set(checkInEnabled);

      // Ensure we have a separate copy, and explicitly sync the array
      // fields which don't use conventional two-way bindings.
      const member = {
        ...this.editableMember(),
        publicClassGoogleCalendarId: normalizedCalendarId,
        classCheckInEnabled: checkInEnabled,
        // Emails are always stored normalised (trimmed, lower-cased, de-duplicated).
        emails: normalizeEmails(this.form.emails().value()),
        tags: this.form
          .tags()
          .value()
          .filter((t) => t.trim() !== ''),
        mastersLevels: this.selectedMasterLevel()
          ? [this.selectedMasterLevel() as MasterLevel]
          : [],
      };

      if (member.country?.trim() && !this.countryWithCode()) {
        const err = `Invalid country "${member.country}". Please select a valid country from the list, or contact ${environment.adminEmail}.`;
        console.error(err);
        this.asyncError.set(new Error(err));
        this.isSaving.set(false);
        return;
      }
      if (this.countryWithCode()) {
        member.country = this.countryWithCode()!.name;
      }

      const memberIdAssignment = this.memberIdAssignment().kind;
      if (memberIdAssignment === AssignKind.AssignNewAutoId) {
        const countryCode = this.countryWithCode()?.id;
        if (countryCode) {
          member.memberId =
            await this.membersService.createNextMemberId(countryCode);
        } else {
          throw new Error(
            `Invalid country code: ${countryCode}, please make sure the code exists before you save, otherwise we don't know how to assign an member ID (member IDs are of the form CCNNN where CC is the two character country code)`,
          );
        }
      }

      const instructorIdAssignment = this.instructorIdAssignment().kind;
      if (instructorIdAssignment === AssignKind.AssignNewAutoId) {
        member.instructorId = (
          await this.membersService.createNextInstructorId()
        ).toString();
      }

      if (member.primaryInstructorId) {
        member.primaryInstructorId = member.primaryInstructorId.trim();
        if (!isValidPrimaryInstructorId(member.primaryInstructorId)) {
          const err = `Invalid Primary Instructor ID "${member.primaryInstructorId}". Instructor IDs must be strictly numerical (not Member IDs or names).`;
          this.asyncError.set(new Error(err));
          this.isSaving.set(false);
          return;
        }
      }
      if (member.instructorId) {
        member.instructorId = member.instructorId.trim().toUpperCase();
      }

      if (member.docId) {
        const origId = this.member().instructorId;
        if (
          this.updateStudentsCheckbox() &&
          this.studentsToUpdateCount() > 0 &&
          origId &&
          member.instructorId &&
          origId !== member.instructorId
        ) {
          try {
            await this.membersService.updateMemberAndStudentInstructorIds(
              member.docId,
              member,
              origId,
            );
          } catch (e) {
            console.error(
              'Error updating member and student instructor IDs:',
              e,
            );
            throw new Error(
              `Failed to update member and move students to the new instructor: ${(e as Error).message}`,
            );
          }
        } else {
          if (
            origId &&
            member.instructorId &&
            origId !== member.instructorId &&
            member.docId
          ) {
            try {
              await this.membersService.clearInstructorMembers(member.docId);
            } catch (e) {
              console.error(
                'Error clearing old instructor members subcollection:',
                e,
              );
              throw new Error(
                `Failed to clean up the member's old instructor subcollection: ${(e as Error).message}`,
              );
            }
          }
          try {
            // Both admins and non-admins write efficient diffs to avoid overwriting concurrent updates
            await this.membersService.updateMember(
              member.docId,
              member,
              this.member(),
            );
          } catch (e) {
            console.error('Error updating member document:', e);
            throw new Error(
              `Failed to save updated member details: ${(e as Error).message}`,
            );
          }
        }
      } else {
        try {
          await this.membersService.addMember(member);
        } catch (e) {
          console.error('Error creating new member:', e);
          throw new Error(
            `Failed to create new member: ${(e as Error).message}`,
          );
        }
      }

      this.form().reset();
      // Shortcut so we don't need to wait for Firebase/firestore sync loop to
      // update the original member that will... also, now we use get-members, we don't directly

      // Object.assign(this.member(), member);
      // this.editableMember.set({ ...member });

      // Now we can update the isSaving state and close the being edited member.
      this.isSaving.set(false);
      this.close.emit();
    } catch (e: unknown) {
      console.error(e);
      this.asyncError.set(e as Error);
      this.isSaving.set(false);
    }
  }

  toggleHeaderMenu($event: Event) {
    $event.preventDefault();
    $event.stopPropagation();
    this.headerMenuOpen.update((open) => !open);
  }

  openMergeModal($event: Event) {
    $event.preventDefault();
    $event.stopPropagation();
    this.headerMenuOpen.set(false);
    if (!this.canMergeMember() || this.isDirty()) return;
    this.mergeSuccessMessage.set(null);
    this.showMergeModal.set(true);
  }

  onBeforeRemoveMergedMember(res: MergeMembersResponse): void {
    // Always redirect to the surviving member's canonical docId BEFORE the
    // removed member is evicted from local state so MemberViewComponent never
    // observes an undefined member and tears down this view.
    this.gotoMember(res.keptMemberDocId, { replaceState: true });
  }

  async onMemberMerged(res: MergeMembersResponse): Promise<void> {
    this.showMergeModal.set(false);
    // Guarantee the URL is on the surviving member's canonical docId even if
    // `onMemberMerged` was invoked without `beforeRemove`.
    if (this.currentRouteMemberId() !== res.keptMemberDocId) {
      this.gotoMember(res.keptMemberDocId, { replaceState: true });
    }

    this.form().reset();
    this.memberFormModel.set(structuredClone(res.mergedMember));
    this.instructorIdAssignment.set(this.initInstructorIdAssignment(res.mergedMember));
    this.memberIdAssignment.set(this.initMemberIdAssignment(res.mergedMember));

    if (res.keptMemberDocId && this.userIsAdmin()) {
      this.isLoadingVideoGrants.set(true);
      try {
        const grants = await this.membersService.getMemberVideoGrants(res.keptMemberDocId);
        this.memberVideoGrants.set(grants);
      } catch (err) {
        console.error('Failed to reload video grants after merge:', err);
      } finally {
        this.isLoadingVideoGrants.set(false);
      }
    }

    const parts: string[] = [];
    if (res.stats.videoGrantsTotal > 0) {
      parts.push(`${res.stats.videoGrantsTotal} video grant${res.stats.videoGrantsTotal === 1 ? '' : 's'}`);
    }
    if (res.stats.gradingsTransferred > 0) {
      parts.push(`${res.stats.gradingsTransferred} grading${res.stats.gradingsTransferred === 1 ? '' : 's'} transferred`);
    }
    const detail = parts.length > 0 ? ` (${parts.join(', ')})` : '';
    this.mergeSuccessMessage.set(`Members merged successfully${detail}.`);
  }

  async deleteMember($event: Event) {
    $event.preventDefault();
    $event.stopPropagation();
    this.headerMenuOpen.set(false);

    // Members cannot delete their own account directly; they can only schedule deletion.
    if (this.isEditingSelf() || !this.userIsAdmin()) {
      this.showScheduleDeletionModal.set(true);
      return;
    }

    // Administrators deleting another member's account:
    // Open safety confirmation modal to prevent accidental immediate deletion
    this.showDeleteConfirmModal.set(true);
  }

  async confirmScheduleDeletion(): Promise<void> {
    const member = this.editableMember();
    if (!member.docId) return;

    this.asyncError.set(null);
    try {
      const res = await this.membersService.scheduleAccountDeletion(
        member.docId,
      );
      if (res.success) {
        this.memberFormModel.update((m) => ({
          ...m,
          scheduledDeletionDate: res.scheduledDeletionDate,
        }));
      }
      this.showScheduleDeletionModal.set(false);
    } catch (e: unknown) {
      console.error(e);
      this.asyncError.set(e as Error);
      this.showScheduleDeletionModal.set(false);
    }
  }

  async confirmAdminDelete(): Promise<void> {
    const member = this.editableMember();
    if (!member.docId) return;

    this.asyncError.set(null);
    try {
      await this.membersService.deleteMember(member.docId);
      this.showDeleteConfirmModal.set(false);
      this.close.emit();
    } catch (e: unknown) {
      console.error(e);
      this.asyncError.set(e as Error);
      this.showDeleteConfirmModal.set(false);
    }
  }

  async cancelDeletion($event: Event) {
    $event.preventDefault();
    $event.stopPropagation();
    const member = this.editableMember();
    this.asyncError.set(null);
    if (member.docId) {
      try {
        const res = await this.membersService.cancelAccountDeletion(
          member.docId,
        );
        if (res.success) {
          this.memberFormModel.update((m) => ({
            ...m,
            scheduledDeletionDate: '',
          }));
        }
      } catch (e: unknown) {
        console.error(e);
        this.asyncError.set(e as Error);
      }
    }
  }

  onMasterLevelSelect(event: Event) {
    const rawValue = (event.target as HTMLSelectElement).value;
    const parsed = toMasterLevel(rawValue);
    this.form.mastersLevels().value.set(parsed ? [parsed] : []);
  }

  closeErrors() {
    this.asyncError.set(null);
  }

  errorMessage = computed(() => {
    const errors: string[] = [];
    const member = this.editableMember();
    // Duplicate email is now a warning, not an error (does not block save).
    // Removed email requirement
    if (this.isDupMemberId()) {
      errors.push('This member ID is already in use.');
    }
    if (this.form.name().value().trim() === '') {
      errors.push('Name cannot be empty.');
    }
    const asyncError = this.asyncError();
    if (asyncError) {
      errors.push(asyncError.message);
    }
    return errors;
  });
}
