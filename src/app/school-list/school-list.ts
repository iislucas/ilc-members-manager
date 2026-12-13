/* school-list.ts
 *
 * Displays a searchable list of schools with links to individual school
 * edit pages. Follows the same navigation pattern as manage-events:
 * each school row is a clickable <a> that navigates to a dedicated
 * edit page at /schools/:schoolId/edit (or /my-schools/:schoolId/edit).
 */

import { Component, computed, inject, signal, Input, ChangeDetectionStrategy } from '@angular/core';
import { DataManagerService } from '../data-manager.service';
import { AppPathPatterns, Views } from '../app.config';
import { RoutingService } from '../routing.service';
import { SearchableSet } from '../searchable-set';
import { ExpiryStatus } from '../../../functions/src/data-model/members';
import { School } from '../../../functions/src/data-model/schools';
import { extractGoogleCalendarId } from '../../../functions/src/calendar.types';
import { IconComponent } from '../icons/icon.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import { FirebaseStateService } from '../firebase-state.service';
import { FeatureFlagsService } from '../feature-flags.service';

@Component({
  selector: 'app-school-list',
  standalone: true,
  imports: [IconComponent, SpinnerComponent],
  templateUrl: './school-list.html',
  styleUrls: ['./school-list.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SchoolListComponent {
  routingService: RoutingService<AppPathPatterns> = inject(RoutingService<AppPathPatterns>);
  stateService = inject(FirebaseStateService);
  membersService = inject(DataManagerService);
  protected featureFlags = inject(FeatureFlagsService);

  // Constants
  ExpiryStatus = ExpiryStatus;

  openMenuSchoolKey = signal<string | null>(null);

  isMySchools = computed(() => this.routingService.matchedPatternId() === Views.MySchools);

  searchTerm = computed(() => {
    if (this.isMySchools()) {
      return this.routingService.signals[Views.MySchools].urlParams.q();
    }
    return this.routingService.signals[Views.ManageSchools].urlParams.q();
  });

  instructorIdParam = computed(() =>
    this.isMySchools()
      ? ''
      : this.routingService.signals[Views.ManageSchools].urlParams.instructorId(),
  );

  memberDocIdParam = computed(() =>
    this.isMySchools()
      ? ''
      : this.routingService.signals[Views.ManageSchools].urlParams.memberDocId(),
  );

  // Label for the active owner/manager filter chip when filtering /schools by a member.
  managerFilterLabel = computed(() => {
    const insId = this.instructorIdParam();
    const memDocId = this.memberDocIdParam();
    if (!insId && !memDocId) return '';
    if (insId) {
      const instructor = this.membersService.instructors.get(insId);
      return instructor
        ? `Managed by ${instructor.name} [${insId}]`
        : `Managed by Instructor [${insId}]`;
    }
    const member = this.membersService.members.get(memDocId);
    if (member) {
      return member.memberId
        ? `Managed by (${member.memberId}) ${member.name}`
        : `Managed by ${member.name}`;
    }
    return `Managed by ${memDocId}`;
  });

  clearManagerFilter() {
    if (this.isMySchools()) return;
    const urlParams = this.routingService.signals[Views.ManageSchools].urlParams;
    urlParams.instructorId.set('');
    urlParams.memberDocId.set('');
  }

  // Expose signals from the service to the template
  @Input() schoolSet: SearchableSet<'schoolId', School> | null = null;

  targetSchoolSet = computed<SearchableSet<'schoolId', School>>(() => this.schoolSet || this.membersService.schools);

  limit = signal(50);
  private filteredSchools = computed(() => {
    let list = this.targetSchoolSet().search(this.searchTerm());
    const insId = this.instructorIdParam();
    const memDocId = this.memberDocIdParam();
    if (insId || memDocId) {
      const resolvedMember = memDocId
        ? this.membersService.members.get(memDocId)
        : insId
          ? this.membersService.members
              .entries()
              .find((m) => m.instructorId === insId)
          : undefined;
      const effectiveInsId = insId || resolvedMember?.instructorId || '';
      const effectiveDocId = memDocId || resolvedMember?.docId || '';

      list = list.filter(
        (s) =>
          (!!effectiveInsId &&
            (s.ownerInstructorId === effectiveInsId ||
              s.managerInstructorIds.includes(effectiveInsId))) ||
          (!!effectiveDocId && s.ownerMemberDocId === effectiveDocId),
      );
    }
    return list;
  });

  schools = computed(() => this.filteredSchools().slice(0, this.limit()));
  totalSchools = computed(() => this.filteredSchools().length);

  duplicateEntries = computed(() => this.targetSchoolSet().duplicateEntries().sort((a, b) => a.schoolId.localeCompare(b.schoolId)));
  errorsExist = computed(() => this.duplicateEntries().length > 0);
  showErrors = signal(false);
  loading = computed(() => this.targetSchoolSet().loading());
  error = computed(() => this.targetSchoolSet().error());
  todayIsoString = signal(new Date().toISOString().split('T')[0]);

  toggleErrors() {
    this.showErrors.set(!this.showErrors());
  }

  showAll() {
    this.limit.set(Infinity);
  }

  onSearch(event: Event) {
    const value = (event.target as HTMLInputElement).value;
    if (this.isMySchools()) {
      this.routingService.signals[Views.MySchools].urlParams.q.set(value);
    } else {
      this.routingService.signals[Views.ManageSchools].urlParams.q.set(value);
    }
    this.limit.set(50);
  }

  schoolKey(school: School): string {
    return school.docId || school.schoolId;
  }

  toggleSchoolMenu(event: MouseEvent, key: string): void {
    event.stopPropagation();
    event.preventDefault();
    this.openMenuSchoolKey.update((current) => (current === key ? null : key));
  }

  closeSchoolMenu(): void {
    this.openMenuSchoolKey.set(null);
  }

  // Build the edit link for a school, using the correct base path.
  editLink(school: School): string {
    const id = school.docId || school.schoolId;
    if (this.isMySchools()) {
      return `/my-schools/${encodeURIComponent(id)}/edit`;
    }
    return `/schools/${encodeURIComponent(id)}/edit`;
  }

  userIsSchoolManager(school: School): boolean {
    const u = this.stateService.user();
    if (!u) return false;
    const managed = u.schoolsManaged || [];
    if (
      (school.schoolId && managed.includes(school.schoolId)) ||
      (school.docId && managed.includes(school.docId))
    ) {
      return true;
    }
    const memberDocId = u.member?.docId;
    if (memberDocId && school.ownerMemberDocId === memberDocId) return true;
    const insId = u.member?.instructorId;
    if (
      insId &&
      (school.ownerInstructorId === insId ||
        (school.managerInstructorIds || []).includes(insId))
    ) {
      return true;
    }
    return false;
  }

  canManageSchool(school: School): boolean {
    const u = this.stateService.user();
    return Boolean(u && (u.isAdmin || this.userIsSchoolManager(school)));
  }

  hasClassCalendar(school: School): boolean {
    return Boolean(extractGoogleCalendarId(school.schoolClassGoogleCalendarId || ''));
  }

  hasCheckInEnabled(school: School): boolean {
    return (
      this.hasClassCalendar(school) &&
      school.classCheckInEnabled === true &&
      this.featureFlags.classCheckInAvailable() &&
      Boolean(this.calendarRouteSchoolId(school))
    );
  }

  private calendarRouteSchoolId(school: School): string {
    return (school.schoolId || school.docId || '').trim();
  }

  classCalendarHref(school: School): string {
    const schoolId = this.calendarRouteSchoolId(school);
    if (!schoolId || !this.hasClassCalendar(school)) return '';
    return `/calendar/school/${encodeURIComponent(schoolId)}`;
  }

  classCheckInHref(school: School): string {
    const schoolId = this.calendarRouteSchoolId(school);
    if (!schoolId || !this.hasCheckInEnabled(school)) return '';
    return `/check-in/school/${encodeURIComponent(schoolId)}`;
  }

  studentsHref(school: School): string {
    if (!school.schoolId || !this.canManageSchool(school)) return '';
    return `/school/${encodeURIComponent(school.schoolId)}/members`;
  }

  schoolChatHref(school: School): string {
    if (!school.docId || !school.chatEnabled || !this.canManageSchool(school)) return '';
    return (
      this.routingService.hrefForView(Views.SchoolChatChannel, {
        schoolDocId: school.docId,
        channelId: 'class-updates',
      }) || `/chat/${encodeURIComponent(school.docId)}/class-updates`
    );
  }

  qrCodesHref(school: School): string {
    const schoolId = this.calendarRouteSchoolId(school);
    if (!schoolId || !this.hasCheckInEnabled(school) || !this.canManageSchool(school)) return '';
    return `/schools/${encodeURIComponent(schoolId)}/qr-codes`;
  }

  attendanceHref(school: School): string {
    const schoolId = this.calendarRouteSchoolId(school);
    if (!schoolId || !this.hasCheckInEnabled(school) || !this.canManageSchool(school)) return '';
    return `/schools/${encodeURIComponent(schoolId)}/attendance`;
  }

  checkInSettingsHref(school: School): string {
    const base = this.attendanceHref(school);
    return base ? `${base}?tab=settings` : '';
  }

  licenseRenewalHref(school: School): string {
    if (!school.schoolId || !school.schoolLicenseExpires || !this.userIsSchoolManager(school)) {
      return '';
    }
    return (
      this.routingService.hrefForView(Views.SchoolLicensePurchase, {
        schoolId: school.schoolId,
      }) || `/school-license/${encodeURIComponent(school.schoolId)}`
    );
  }

  publicListingHref(school: School): string {
    if (!school.schoolId) return '';
    return (
      this.routingService.hrefForView(Views.SchoolView, {
        schoolId: school.schoolId,
      }) || `/school/${encodeURIComponent(school.schoolId)}`
    );
  }

  // Ensure a URL has a protocol prefix.
  ensureHttps(url: string): string {
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      return 'https://' + url;
    }
    return url;
  }

  // Check school license expiry status.
  schoolLicenseStatus(school: School): ExpiryStatus {
    const expires = school.schoolLicenseExpires;
    if (!expires || expires >= this.todayIsoString()) return ExpiryStatus.Valid;

    const expireDate = new Date(expires);
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
    return expireDate >= sixMonthsAgo ? ExpiryStatus.Recent : ExpiryStatus.Expired;
  }

  onNewSchool() {
    // Navigate to the edit page with a special 'new' placeholder ID
    if (this.isMySchools()) {
      this.routingService.navigateTo('/my-schools/new/edit');
    } else {
      this.routingService.navigateTo('/schools/new/edit');
    }
  }

  // Prevent navigation when the user is selecting text by drag.
  onCardClick(event: MouseEvent) {
    const selection = window.getSelection();
    if (selection && selection.toString().length > 0) {
      event.preventDefault();
    }
  }
}
