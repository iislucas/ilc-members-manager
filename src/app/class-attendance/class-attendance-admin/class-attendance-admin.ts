/* class-attendance-admin.ts
 *
 * Separate QR Codes and Attendance & Balances management views for school
 * owners/managers, instructors, and admins:
 *   - /schools/:schoolId/qr-codes       (pageMode = QrCodes)
 *   - /instructors/:instructorId/qr-codes
 *   - /schools/:schoolId/attendance     (pageMode = Attendance)
 *   - /instructors/:instructorId/attendance
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { AppPathPatterns, Views } from '../../app.config';
import { RoutingService } from '../../routing.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { FeatureFlagsService } from '../../feature-flags.service';
import { DataManagerService } from '../../data-manager.service';
import { FindInstructorsService } from '../../find-instructors.service';
import {
  BalanceBadgeTone,
  CalendarOwnerMetadata,
  ClassAttendanceService,
} from '../class-attendance.service';
import { QrCodeComponent } from '../qr-code/qr-code.component';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { MemberSelectorComponent } from '../../member-selector/member-selector';
import { PasswordSetupComponent } from '../../inline-auth/password-setup.component';
import { SearchableSet } from '../../searchable-set';
import { initMember, Member } from '../../../../functions/src/data-model/members';
import { extractGoogleCalendarId } from '../../../../functions/src/calendar.types';
import {
  addMonthsToYmdInclusive,
  ClassBalanceStatus,
  ClassCalendarOwnerType,
  ClassCalendarSettings,
  ClassCalendarSyncStatus,
  ClassCheckIn,
  ClassCheckInMethod,
  ClassCheckInStatus,
  ClassGrantType,
  ClassIndexEntry,
  ClassPaymentModel,
  ClassTimeProximity,
  findLinkedSchoolForInstructorCalendar,
  initClassCalendarSettings,
  isBalanceNeedsAttention,
  isTooEarlyForCheckIn,
  rankCalendarClassesByTime,
  RankedClassProposal,
  StudentCalendarAttendanceSummary,
  toUtcYmd,
} from '../../../../functions/src/data-model/class-attendance';

export enum AttendanceAdminPageMode {
  Attendance = 'attendance',
  QrCodes = 'qr',
}

export enum AttendanceAdminTab {
  QrCodes = 'qr',
  Roster = 'roster',
  Students = 'students',
  Settings = 'settings',
}

export enum QrCodeSubTab {
  Calendar = 'calendar',
  Today = 'today',
  Forthcoming = 'forthcoming',
}

export enum StudentBalanceFilter {
  All = 'all',
  NeedsAttention = 'attention',
  Monthly = 'monthly',
  PerClass = 'per_class',
}

const METHOD_LABELS: Record<ClassCheckInMethod, string> = {
  [ClassCheckInMethod.ClassQr]: 'Class QR',
  [ClassCheckInMethod.CalendarQr]: 'Calendar QR',
  [ClassCheckInMethod.NearbyIndex]: 'Nearby',
  [ClassCheckInMethod.Favorite]: 'Favorite',
  [ClassCheckInMethod.ManualInstructor]: 'Manual',
};

@Component({
  selector: 'app-class-attendance-admin',
  standalone: true,
  imports: [
    DatePipe,
    FormsModule,
    QrCodeComponent,
    IconComponent,
    SpinnerComponent,
    MemberSelectorComponent,
    PasswordSetupComponent,
  ],
  templateUrl: './class-attendance-admin.html',
  styleUrl: './class-attendance-admin.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ClassAttendanceAdminComponent {
  protected routingService: RoutingService<AppPathPatterns> = inject(RoutingService);
  protected firebaseState = inject(FirebaseStateService);
  protected featureFlags = inject(FeatureFlagsService);
  protected dataService = inject(DataManagerService);
  protected findInstructorsService = inject(FindInstructorsService);
  protected attendanceService = inject(ClassAttendanceService);

  ownerType = input.required<ClassCalendarOwnerType>();
  ownerId = input.required<string>();
  pageMode = input<AttendanceAdminPageMode>(AttendanceAdminPageMode.Attendance);
  titleLoaded = output<string>();

  protected readonly Views = Views;
  protected readonly AttendanceAdminPageMode = AttendanceAdminPageMode;
  protected readonly AttendanceAdminTab = AttendanceAdminTab;
  protected readonly QrCodeSubTab = QrCodeSubTab;
  protected readonly StudentBalanceFilter = StudentBalanceFilter;
  protected readonly ClassCalendarOwnerType = ClassCalendarOwnerType;
  protected readonly ClassCalendarSyncStatus = ClassCalendarSyncStatus;
  protected readonly ClassTimeProximity = ClassTimeProximity;
  protected readonly ClassCheckInStatus = ClassCheckInStatus;
  protected readonly ClassBalanceStatus = ClassBalanceStatus;
  protected readonly ClassGrantType = ClassGrantType;
  protected readonly ClassPaymentModel = ClassPaymentModel;
  protected readonly BalanceBadgeTone = BalanceBadgeTone;
  protected readonly quickMonthPresets = [1, 2, 3, 6, 12];
  protected readonly isTooEarlyForCheckIn = isTooEarlyForCheckIn;

  protected readonly user = this.firebaseState.user;

  // Resolve owner metadata from DataManagerService / FindInstructorsService.
  protected readonly ownerMeta = computed<CalendarOwnerMetadata | null>(() => {
    const type = this.ownerType();
    const id = this.ownerId().trim();
    if (!id) return null;

    if (type === ClassCalendarOwnerType.School) {
      const school =
        this.dataService.schools.get(id) ??
        this.dataService.schools.entries().find((s) => s.schoolId === id || s.docId === id);
      if (!school) return null;
      return {
        ownerType: ClassCalendarOwnerType.School,
        ownerId: school.schoolId || school.docId,
        ownerDocId: school.docId,
        ownerName: school.schoolName || school.schoolId,
        calendarId: extractGoogleCalendarId(school.schoolClassGoogleCalendarId || ''),
        defaultLocation: [
          school.schoolAddress,
          school.schoolCity,
          school.schoolCountyOrState,
          school.schoolCountry,
        ]
          .filter(Boolean)
          .join(', '),
        city: school.schoolCity || '',
        country: school.schoolCountry || '',
      };
    }

    const inst =
      this.findInstructorsService.instructors.get(id) ??
      this.findInstructorsService.instructors
        .entries()
        .find((i) => i.instructorId === id || i.docId === id);
    if (!inst) return null;

    const linkedSchool = findLinkedSchoolForInstructorCalendar(
      inst,
      this.dataService.schools?.entries?.() ?? [],
      { requireCheckInEnabled: true },
    );
    if (linkedSchool?.schoolId) {
      return {
        ownerType: ClassCalendarOwnerType.School,
        ownerId: linkedSchool.schoolId || linkedSchool.docId,
        ownerDocId: linkedSchool.docId,
        ownerName: linkedSchool.schoolName || linkedSchool.schoolId,
        calendarId: extractGoogleCalendarId(linkedSchool.schoolClassGoogleCalendarId || ''),
        defaultLocation: [
          linkedSchool.schoolAddress,
          linkedSchool.schoolCity,
          linkedSchool.schoolCountyOrState,
          linkedSchool.schoolCountry,
        ]
          .filter(Boolean)
          .join(', '),
        city: linkedSchool.schoolCity || '',
        country: linkedSchool.schoolCountry || '',
      };
    }

    return {
      ownerType: ClassCalendarOwnerType.Instructor,
      ownerId: inst.instructorId || inst.docId,
      ownerDocId: inst.docId,
      ownerName: inst.name || inst.instructorId,
      calendarId: extractGoogleCalendarId(inst.publicClassGoogleCalendarId || ''),
      defaultLocation: [
        inst.publicRegionOrCity,
        inst.publicCountyOrState,
        inst.country,
      ]
        .filter(Boolean)
        .join(', '),
      city: inst.publicRegionOrCity || '',
      country: inst.country || '',
    };
  });

  protected readonly canManage = computed(() => {
    const u = this.user();
    const meta = this.ownerMeta();
    if (!u || !meta) return false;
    if (u.isAdmin) return true;
    if (meta.ownerType === ClassCalendarOwnerType.School) {
      return (
        u.schoolsManaged.includes(meta.ownerDocId) ||
        u.schoolsManaged.includes(meta.ownerId)
      );
    }
    return (
      u.member.docId === meta.ownerDocId ||
      u.member.instructorId === meta.ownerId
    );
  });

  private attendanceRouteView = computed(() =>
    this.ownerType() === ClassCalendarOwnerType.School
      ? Views.SchoolAttendance
      : Views.InstructorAttendance,
  );

  private qrRouteView = computed(() =>
    this.ownerType() === ClassCalendarOwnerType.School
      ? Views.SchoolQrCodes
      : Views.InstructorQrCodes,
  );

  protected readonly activeTab = computed<AttendanceAdminTab>(() => {
    const view = this.attendanceRouteView();
    const urlTab = this.routingService.signals[view]?.urlParams?.tab?.();
    if (urlTab === AttendanceAdminTab.Students) return AttendanceAdminTab.Students;
    if (urlTab === AttendanceAdminTab.Settings) return AttendanceAdminTab.Settings;
    return AttendanceAdminTab.Roster;
  });

  // Header "..." action menu state.
  protected readonly headerMenuOpen = signal(false);

  protected toggleHeaderMenu(): void {
    this.headerMenuOpen.update((open) => !open);
  }

  protected closeHeaderMenu(): void {
    this.headerMenuOpen.set(false);
  }

  protected syncFromMenu(): void {
    this.closeHeaderMenu();
    void this.syncIndexNow();
  }

  protected readonly classCalendarHref = computed<string | null>(() => {
    const meta = this.ownerMeta();
    if (!meta?.calendarId) return null;
    if (meta.ownerType === ClassCalendarOwnerType.School) {
      return typeof this.routingService.hrefForView === 'function'
        ? this.routingService.hrefForView(Views.SchoolCalendarView, {
            schoolId: meta.ownerId,
          })
        : `/calendar/school/${encodeURIComponent(meta.ownerId)}`;
    }
    return typeof this.routingService.hrefForView === 'function'
      ? this.routingService.hrefForView(Views.ClassCalendarView, {
          instructorId: meta.ownerId,
        })
      : `/calendar/instructor/${encodeURIComponent(meta.ownerId)}`;
  });

  protected readonly qrCodesPageHref = computed<string | null>(() => {
    const meta = this.ownerMeta();
    if (!meta) return null;
    return typeof this.attendanceService.qrCodesPath === 'function'
      ? this.attendanceService.qrCodesPath(meta.ownerType, meta.ownerId)
      : `/${meta.ownerType === ClassCalendarOwnerType.School ? 'schools' : 'instructors'}/${encodeURIComponent(meta.ownerId)}/qr-codes`;
  });

  protected readonly attendancePageHref = computed<string | null>(() => {
    const meta = this.ownerMeta();
    if (!meta) return null;
    return typeof this.attendanceService.attendanceAdminPath === 'function'
      ? this.attendanceService.attendanceAdminPath(meta.ownerType, meta.ownerId)
      : `/${meta.ownerType === ClassCalendarOwnerType.School ? 'schools' : 'instructors'}/${encodeURIComponent(meta.ownerId)}/attendance`;
  });

  protected readonly settingsPageHref = computed<string | null>(() => {
    const base = this.attendancePageHref();
    return base ? `${base}?tab=${AttendanceAdminTab.Settings}` : null;
  });

  protected readonly schoolStudentsHref = computed<string | null>(() => {
    const meta = this.ownerMeta();
    if (!meta || meta.ownerType !== ClassCalendarOwnerType.School) return null;
    return typeof this.routingService.hrefForView === 'function'
      ? this.routingService.hrefForView(Views.SchoolMembers, {
          schoolId: meta.ownerId,
        })
      : `/school/${encodeURIComponent(meta.ownerId)}/members`;
  });

  protected readonly editSchoolHref = computed<string | null>(() => {
    const meta = this.ownerMeta();
    const u = this.user();
    if (!meta || !u || meta.ownerType !== ClassCalendarOwnerType.School) return null;
    const managesSchool =
      u.schoolsManaged.includes(meta.ownerDocId) ||
      u.schoolsManaged.includes(meta.ownerId);
    const targetView = managesSchool ? Views.MySchoolEdit : Views.ManageSchoolEdit;
    return typeof this.routingService.hrefForView === 'function'
      ? this.routingService.hrefForView(targetView, { schoolId: meta.ownerId })
      : `/${managesSchool ? 'my-schools' : 'schools'}/${encodeURIComponent(meta.ownerId)}`;
  });

  protected readonly ownerPublicProfileHref = computed<string | null>(() => {
    const meta = this.ownerMeta();
    if (!meta) return null;
    if (meta.ownerType === ClassCalendarOwnerType.School) {
      return typeof this.routingService.hrefForView === 'function'
        ? this.routingService.hrefForView(Views.SchoolView, {
            schoolId: meta.ownerId,
          })
        : `/school/${encodeURIComponent(meta.ownerId)}`;
    }
    return typeof this.routingService.hrefForView === 'function'
      ? this.routingService.hrefForView(Views.InstructorView, {
          instructorId: meta.ownerId,
        })
      : `/instructor/${encodeURIComponent(meta.ownerId)}`;
  });

  protected readonly selectedEventId = signal('');
  protected readonly fromDate = signal('');
  protected readonly toDate = signal('');
  protected readonly searchQuery = signal('');

  protected readonly classes = signal<ClassIndexEntry[]>([]);
  protected readonly classesLoading = signal(false);
  protected readonly classesError = signal<string | null>(null);

  protected readonly checkIns = signal<ClassCheckIn[]>([]);
  protected readonly checkInsLoading = signal(false);
  protected readonly checkInsError = signal<string | null>(null);

  // Per-student cached attendance & balance summaries + calendar defaults.
  protected readonly summaries = signal<StudentCalendarAttendanceSummary[]>([]);
  protected readonly summariesLoading = signal(false);
  protected readonly summariesError = signal<string | null>(null);
  protected readonly studentSearch = signal('');
  protected readonly studentFilter = signal<StudentBalanceFilter>(
    StudentBalanceFilter.All,
  );

  // Inline Grant Classes / Monthly Pass form state.
  protected readonly showGrantForm = signal(false);
  protected readonly grantMember = signal<Member | null>(null);
  protected readonly grantMemberQuery = signal('');
  protected readonly grantTargetSummary = signal<StudentCalendarAttendanceSummary | null>(null);
  protected readonly grantType = signal<ClassGrantType>(ClassGrantType.ClassCredits);
  protected readonly grantCredits = signal<number>(10);
  protected readonly grantMonths = signal<number>(1);
  protected readonly grantValidFrom = signal<string>(this.firstDayOfCurrentMonth());
  protected readonly grantValidUntil = signal<string>(
    addMonthsToYmdInclusive(this.firstDayOfCurrentMonth(), 1),
  );
  protected readonly grantNotes = signal('');
  protected readonly grantSubmitting = signal(false);

  // Calendar payment & warning defaults form state.
  protected readonly calendarSettings = signal<ClassCalendarSettings>(
    initClassCalendarSettings(),
  );
  protected readonly settingsPaymentModel = signal<ClassPaymentModel>(
    ClassPaymentModel.Both,
  );
  protected readonly settingsDefaultPackSize = signal<number>(10);
  protected readonly settingsLowBalanceThreshold = signal<number>(2);
  protected readonly settingsMonthlyWarningDays = signal<number>(7);
  protected readonly settingsAllowEmptyCheckIn = signal<boolean>(true);
  protected readonly settingsSaving = signal(false);
  protected readonly recomputingSummaries = signal(false);

  // Active QR sub-tab (School/Instructor QR vs Today vs Forthcoming)
  // and currently expanded forthcoming class event ID.
  protected readonly qrSubTabLocal = signal<QrCodeSubTab>(QrCodeSubTab.Calendar);
  protected readonly qrSubTab = computed<QrCodeSubTab>(() => {
    const view = this.qrRouteView();
    const urlTab = this.routingService.signals[view]?.urlParams?.tab?.();
    if (urlTab === QrCodeSubTab.Today) return QrCodeSubTab.Today;
    if (urlTab === QrCodeSubTab.Forthcoming) return QrCodeSubTab.Forthcoming;
    if (urlTab === QrCodeSubTab.Calendar) return QrCodeSubTab.Calendar;
    return this.qrSubTabLocal();
  });
  protected readonly expandedForthcomingEventId = signal<string | null>(null);

  // Manual check-in state.
  protected readonly manualMember = signal<Member | null>(null);
  protected readonly manualMemberQuery = signal('');
  protected readonly manualSubmitting = signal(false);
  protected readonly syncingIndex = signal(false);
  protected readonly confirmCancelDocId = signal<string | null>(null);

  protected readonly statusMessage = signal<string | null>(null);
  protected readonly errorMessage = signal<string | null>(null);

  // SearchableSet of the school's or instructor's students for manual check-in and balance grants.
  protected readonly selectableMembersSet = new SearchableSet<'docId', Member>(
    ['memberId', 'name', 'emails', 'publicEmail'],
    'docId',
  );

  protected readonly rankedClasses = computed<RankedClassProposal[]>(() =>
    rankCalendarClassesByTime(this.classes()),
  );

  /** Classes happening today (local calendar day) or currently in progress, sorted chronologically. */
  protected readonly todayClasses = computed<RankedClassProposal[]>(() => {
    const now = new Date();
    const nowMs = now.getTime();
    const startOfTodayMs = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    ).getTime();
    const startOfTomorrowMs = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + 1,
    ).getTime();

    return this.rankedClasses()
      .filter((p) => {
        const start = p.entry.startMs;
        const end = p.entry.endMs;
        return (
          (start >= startOfTodayMs && start < startOfTomorrowMs) ||
          (start < startOfTodayMs && end > nowMs)
        );
      })
      .sort((a, b) => a.entry.startMs - b.entry.startMs);
  });

  /** Upcoming classes starting after today (tomorrow onward), sorted chronologically. */
  protected readonly forthcomingClasses = computed<RankedClassProposal[]>(() => {
    const now = new Date();
    const startOfTomorrowMs = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + 1,
    ).getTime();

    return this.rankedClasses()
      .filter((p) => p.entry.startMs >= startOfTomorrowMs)
      .sort((a, b) => a.entry.startMs - b.entry.startMs);
  });

  protected readonly calendarQrUrl = computed(() => {
    const meta = this.ownerMeta();
    if (!meta) return '';
    return this.attendanceService.toAbsoluteUrl(
      this.attendanceService.calendarCheckInPath(meta.ownerType, meta.ownerId),
    );
  });

  protected classQrUrl(cls: ClassIndexEntry): string {
    const meta = this.ownerMeta();
    if (!meta) return '';
    return this.attendanceService.toAbsoluteUrl(
      this.attendanceService.classCheckInPath(
        meta.ownerType,
        meta.ownerId,
        cls.calendarEventId,
      ),
    );
  }

  protected classRosterHref(cls: ClassIndexEntry): string {
    const base = this.attendancePageHref();
    if (!base) return '';
    return `${base}?tab=${AttendanceAdminTab.Roster}&eventId=${encodeURIComponent(cls.calendarEventId)}`;
  }

  protected setQrSubTab(tab: QrCodeSubTab): void {
    this.qrSubTabLocal.set(tab);
    const view = this.qrRouteView();
    this.routingService.signals[view]?.urlParams?.tab?.set(tab);
  }

  protected toggleForthcomingQr(eventId: string): void {
    this.expandedForthcomingEventId.update((current) =>
      current === eventId ? null : eventId,
    );
  }

  // Active (non-cancelled) check-ins indexed by calendarEventId for quick counts.
  protected readonly checkInCountByEventId = computed(() => {
    const counts = new Map<string, number>();
    for (const c of this.checkIns()) {
      if (c.status !== ClassCheckInStatus.CheckedIn) continue;
      counts.set(c.calendarEventId, (counts.get(c.calendarEventId) ?? 0) + 1);
    }
    return counts;
  });

  // Filtered active check-ins for the Roster tab.
  protected readonly filteredCheckIns = computed(() => {
    const eventFilter = this.selectedEventId().trim();
    const from = this.fromDate().trim();
    const to = this.toDate().trim();
    const q = this.searchQuery().trim().toLowerCase();

    return this.checkIns().filter((c) => {
      if (c.status !== ClassCheckInStatus.CheckedIn) return false;
      if (eventFilter && c.calendarEventId !== eventFilter) return false;
      if (from && c.classDate && c.classDate < from) return false;
      if (to && c.classDate && c.classDate > to) return false;
      if (q) {
        const hay =
          `${c.memberName} ${c.memberId} ${c.memberEmail} ${c.classSummary}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  // Distinct class options from both live calendar and recorded check-ins for roster filtering & manual check-in.
  protected readonly classOptions = computed(() => {
    const map = new Map<
      string,
      {
        calendarEventId: string;
        summary: string;
        startTime: string;
        endTime: string;
        location: string;
        startMs: number;
      }
    >();
    for (const c of this.classes()) {
      map.set(c.calendarEventId, {
        calendarEventId: c.calendarEventId,
        summary: c.summary,
        startTime: c.startTime,
        endTime: c.endTime,
        location: c.location,
        startMs: c.startMs,
      });
    }
    for (const ci of this.checkIns()) {
      if (!map.has(ci.calendarEventId)) {
        map.set(ci.calendarEventId, {
          calendarEventId: ci.calendarEventId,
          summary: ci.classSummary,
          startTime: ci.classStartTime,
          endTime: ci.classEndTime,
          location: ci.classLocation,
          startMs: ci.classStartMs,
        });
      }
    }
    return [...map.values()].sort((a, b) => b.startMs - a.startMs);
  });

  protected readonly rosterStats = computed(() => {
    const list = this.filteredCheckIns();
    const uniqueStudents = new Set(list.map((c) => c.memberDocId)).size;
    const uniqueClasses = new Set(list.map((c) => c.calendarEventId)).size;
    return {
      totalCheckIns: list.length,
      uniqueStudents,
      uniqueClasses,
    };
  });

  protected readonly summaryByMemberDocId = computed(() => {
    const map = new Map<string, StudentCalendarAttendanceSummary>();
    for (const s of this.summaries()) {
      map.set(s.memberDocId, s);
    }
    return map;
  });

  protected readonly balanceStats = computed(() => {
    const list = this.summaries();
    let needsAttention = 0;
    let lowOrExpiring = 0;
    let emptyOrOwed = 0;
    let monthlyActive = 0;
    for (const s of list) {
      if (isBalanceNeedsAttention(s.balanceStatus)) needsAttention += 1;
      if (
        s.balanceStatus === ClassBalanceStatus.CreditsLow ||
        s.balanceStatus === ClassBalanceStatus.MonthlyExpiringSoon
      ) {
        lowOrExpiring += 1;
      }
      if (
        s.balanceStatus === ClassBalanceStatus.CreditsEmpty ||
        s.balanceStatus === ClassBalanceStatus.CreditsOwed ||
        s.balanceStatus === ClassBalanceStatus.MonthlyExpired
      ) {
        emptyOrOwed += 1;
      }
      if (
        s.balanceStatus === ClassBalanceStatus.MonthlyActive ||
        s.balanceStatus === ClassBalanceStatus.MonthlyExpiringSoon
      ) {
        monthlyActive += 1;
      }
    }
    return {
      totalStudents: list.length,
      needsAttention,
      lowOrExpiring,
      emptyOrOwed,
      monthlyActive,
    };
  });

  protected readonly filteredSummaries = computed(() => {
    const filter = this.studentFilter();
    const q = this.studentSearch().trim().toLowerCase();
    return this.summaries().filter((s) => {
      if (filter === StudentBalanceFilter.NeedsAttention && !isBalanceNeedsAttention(s.balanceStatus)) {
        return false;
      }
      if (
        filter === StudentBalanceFilter.Monthly &&
        s.balanceStatus !== ClassBalanceStatus.MonthlyActive &&
        s.balanceStatus !== ClassBalanceStatus.MonthlyExpiringSoon &&
        s.balanceStatus !== ClassBalanceStatus.MonthlyExpired
      ) {
        return false;
      }
      if (
        filter === StudentBalanceFilter.PerClass &&
        s.totalClassesGranted <= 0 &&
        s.remainingClassCredits === 0 &&
        s.balanceStatus !== ClassBalanceStatus.CreditsLow &&
        s.balanceStatus !== ClassBalanceStatus.CreditsEmpty &&
        s.balanceStatus !== ClassBalanceStatus.CreditsOwed &&
        s.balanceStatus !== ClassBalanceStatus.CreditsHealthy
      ) {
        return false;
      }
      if (q) {
        const hay = `${s.memberName} ${s.memberId} ${s.memberEmail}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  protected readonly quickCreditPresets = computed(() => {
    const def = this.calendarSettings().defaultClassPackSize || 10;
    return Array.from(new Set([1, 5, 10, def])).sort((a, b) => a - b);
  });

  constructor() {
    // Sync URL eventId filter when landing directly on a class roster link.
    effect(() => {
      if (this.pageMode() !== AttendanceAdminPageMode.Attendance) return;
      const view = this.attendanceRouteView();
      const urlEventId = this.routingService.signals[view]?.urlParams?.eventId?.();
      if (urlEventId) {
        this.selectedEventId.set(urlEventId);
      }
    });

    // Backward-compatibility redirect: legacy /attendance?tab=qr links redirect
    // to the dedicated QR Codes page (/schools/:id/qr-codes or /instructors/:id/qr-codes).
    effect(() => {
      if (this.pageMode() !== AttendanceAdminPageMode.Attendance) return;
      const meta = this.ownerMeta();
      const view = this.attendanceRouteView();
      const urlTab = this.routingService.signals[view]?.urlParams?.tab?.();
      if (
        meta?.ownerId &&
        urlTab === AttendanceAdminTab.QrCodes &&
        typeof this.routingService.navigateTo === 'function'
      ) {
        const target = this.qrCodesPageHref();
        if (target) {
          this.routingService.navigateTo(target, { replaceState: true });
        }
      }
    });

    // Populate selectable students scoped to the current school or instructor
    // (plus any student already tracked in this calendar's summaries or check-ins).
    effect(() => {
      const meta = this.ownerMeta();
      if (!meta) {
        this.selectableMembersSet.setEntries([]);
        return;
      }

      const candidates = new Map<string, Member>();
      for (const m of this.dataService.members.entries()) {
        candidates.set(m.docId, m);
      }
      for (const m of this.dataService.myStudents.entries()) {
        candidates.set(m.docId, m);
      }

      const scoped = new Map<string, Member>();
      const ownerIdUpper = meta.ownerId.trim().toUpperCase();
      const ownerDocId = meta.ownerDocId.trim();

      for (const m of candidates.values()) {
        if (meta.ownerType === ClassCalendarOwnerType.School) {
          const mSchoolId = (m.primarySchoolId || '').trim().toUpperCase();
          const mSchoolDocId = (m.primarySchoolDocId || '').trim();
          if (
            (ownerIdUpper && mSchoolId === ownerIdUpper) ||
            (ownerDocId && mSchoolDocId === ownerDocId)
          ) {
            scoped.set(m.docId, m);
          }
        } else {
          const mInstId = (m.primaryInstructorId || '').trim().toUpperCase();
          if (ownerIdUpper && mInstId === ownerIdUpper) {
            scoped.set(m.docId, m);
          }
        }
      }

      // Always include students who already have an attendance summary or check-in
      // on this calendar (e.g., visiting students from another school).
      for (const s of this.summaries()) {
        if (!s.memberDocId || scoped.has(s.memberDocId)) continue;
        const existing = candidates.get(s.memberDocId);
        if (existing) {
          scoped.set(existing.docId, existing);
        } else {
          scoped.set(s.memberDocId, {
            ...initMember(),
            docId: s.memberDocId,
            memberId: s.memberId || '',
            name: s.memberName || s.memberId || s.memberDocId,
            emails: s.memberEmail ? [s.memberEmail] : [],
          });
        }
      }
      for (const ci of this.checkIns()) {
        if (!ci.memberDocId || scoped.has(ci.memberDocId)) continue;
        const existing = candidates.get(ci.memberDocId);
        if (existing) {
          scoped.set(existing.docId, existing);
        } else {
          scoped.set(ci.memberDocId, {
            ...initMember(),
            docId: ci.memberDocId,
            memberId: ci.memberId || '',
            name: ci.memberName || ci.memberId || ci.memberDocId,
            emails: ci.memberEmail ? [ci.memberEmail] : [],
          });
        }
      }

      this.selectableMembersSet.setEntries([...scoped.values()]);
    });

    // Auto-redirect /instructors/:id/{attendance,qr-codes} to /schools/:schoolId/{attendance,qr-codes}
    // when the instructor shares a calendar with an associated school.
    effect(() => {
      const meta = this.ownerMeta();
      const mode = this.pageMode();
      if (
        this.ownerType() === ClassCalendarOwnerType.Instructor &&
        meta?.ownerType === ClassCalendarOwnerType.School &&
        meta.ownerId &&
        typeof this.routingService.navigateTo === 'function'
      ) {
        const params = new URLSearchParams();
        if (mode === AttendanceAdminPageMode.QrCodes) {
          const urlTab = this.routingService.signals[Views.InstructorQrCodes]?.urlParams?.tab?.();
          if (urlTab) params.set('tab', urlTab);
          const queryStr = params.toString();
          const basePath = `/schools/${encodeURIComponent(meta.ownerId)}/qr-codes`;
          this.routingService.navigateTo(queryStr ? `${basePath}?${queryStr}` : basePath, {
            replaceState: true,
          });
          return;
        }
        const urlTab = this.routingService.signals[Views.InstructorAttendance]?.urlParams?.tab?.();
        const urlEventId =
          this.routingService.signals[Views.InstructorAttendance]?.urlParams?.eventId?.();
        if (urlTab === AttendanceAdminTab.QrCodes) {
          this.routingService.navigateTo(
            `/schools/${encodeURIComponent(meta.ownerId)}/qr-codes`,
            { replaceState: true },
          );
          return;
        }
        if (urlTab) params.set('tab', urlTab);
        if (urlEventId) params.set('eventId', urlEventId);
        const queryStr = params.toString();
        const basePath = `/schools/${encodeURIComponent(meta.ownerId)}/attendance`;
        this.routingService.navigateTo(queryStr ? `${basePath}?${queryStr}` : basePath, {
          replaceState: true,
        });
      }
    });

    // Watch indexed classes, check-ins, summaries, and calendar settings in real time
    // (hydrated immediately from IndexedDB via IncrementalSyncService.watchCachedRealtime).
    effect((onCleanup) => {
      const meta = this.ownerMeta();
      const allowed = this.canManage();
      const mode = this.pageMode();
      if (!meta) return;
      this.titleLoaded.emit(
        mode === AttendanceAdminPageMode.QrCodes
          ? `${meta.ownerName} – QR Codes`
          : `${meta.ownerName} – Attendance & Balances`,
      );
      if (!allowed) return;

      const ownerKey = `${meta.ownerType}:${meta.ownerId}:${meta.ownerDocId}`;
      const unsubs: Array<() => void> = [];

      untracked(() => {
        this.expandedForthcomingEventId.set(null);

        if (!meta.calendarId) {
          this.classes.set([]);
          this.classesLoading.set(false);
          this.classesError.set(null);
        } else {
          this.classesLoading.set(true);
          this.classesError.set(null);
          unsubs.push(
            this.attendanceService.watchIndexedClassesForOwner(meta.ownerType, meta.ownerId, {
              onData: (entries, watchMeta) => {
                this.classes.set(entries);
                this.classesLoading.set(false);
                this.classesError.set(null);
                // Auto-seed `/class_index` once if this calendar has not been indexed yet.
                if (
                  !watchMeta.fromCache &&
                  entries.length === 0 &&
                  !this.autoSyncedCalendarKeys.has(ownerKey) &&
                  typeof this.attendanceService.syncCalendarIndex === 'function'
                ) {
                  this.autoSyncedCalendarKeys.add(ownerKey);
                  void this.attendanceService
                    .syncCalendarIndex({ ownerType: meta.ownerType, ownerId: meta.ownerId })
                    .catch(() => {
                      // Non-fatal; user can still trigger "Sync Google Calendar" manually.
                    });
                }
              },
              onError: (err) => {
                this.classesError.set(
                  err instanceof Error ? err.message : 'Could not load class calendar.',
                );
                this.classesLoading.set(false);
              },
            }),
          );
        }

        this.checkInsLoading.set(true);
        this.checkInsError.set(null);
        unsubs.push(
          this.attendanceService.watchOwnerCheckIns(meta.ownerType, meta.ownerDocId, {
            onData: (rows) => {
              this.checkIns.set(rows);
              this.checkInsLoading.set(false);
              this.checkInsError.set(null);
            },
            onError: (err) => {
              this.checkInsError.set(
                err instanceof Error ? err.message : 'Could not load attendance records.',
              );
              this.checkInsLoading.set(false);
            },
          }),
        );

        this.summariesLoading.set(true);
        this.summariesError.set(null);
        unsubs.push(
          this.attendanceService.watchOwnerAttendanceSummaries(meta.ownerType, meta.ownerDocId, {
            onData: (rows) => {
              this.summaries.set(rows);
              this.summariesLoading.set(false);
              this.summariesError.set(null);
            },
            onError: (err) => {
              this.summariesError.set(
                err instanceof Error ? err.message : 'Could not load student balance summaries.',
              );
              this.summariesLoading.set(false);
            },
          }),
        );

        unsubs.push(
          this.attendanceService.watchCalendarSettings(
            meta.ownerType,
            meta.ownerId,
            meta.ownerDocId,
            meta.ownerName,
            {
              onData: (s) => {
                this.applyCalendarSettings(s);
              },
            },
          ),
        );
      });

      onCleanup(() => {
        for (const unsub of unsubs) {
          unsub();
        }
      });
    });
  }

  private readonly autoSyncedCalendarKeys = new Set<string>();

  protected setActiveTab(tab: AttendanceAdminTab): void {
    const view = this.attendanceRouteView();
    this.routingService.signals[view]?.urlParams?.tab?.set(tab);
  }

  protected selectEventFilter(eventId: string): void {
    this.selectedEventId.set(eventId);
    const view = this.attendanceRouteView();
    this.routingService.signals[view]?.urlParams?.eventId?.set(eventId);
  }

  private applyCalendarSettings(s: ClassCalendarSettings): void {
    this.calendarSettings.set(s);
    this.settingsPaymentModel.set(s.defaultPaymentModel);
    this.settingsDefaultPackSize.set(s.defaultClassPackSize);
    this.settingsLowBalanceThreshold.set(s.lowBalanceWarningThreshold);
    this.settingsMonthlyWarningDays.set(s.monthlyExpiryWarningDays);
    this.settingsAllowEmptyCheckIn.set(s.allowCheckInWhenBalanceEmpty);
    if (s.defaultPaymentModel === ClassPaymentModel.Monthly) {
      this.grantType.set(ClassGrantType.MonthlyPass);
    } else {
      this.grantCredits.set(s.defaultClassPackSize || 10);
    }
  }

  protected openClassRoster(entry: ClassIndexEntry): void {
    if (this.pageMode() === AttendanceAdminPageMode.QrCodes) {
      const target = this.classRosterHref(entry);
      if (target && typeof this.routingService.navigateTo === 'function') {
        this.routingService.navigateTo(target);
      }
      return;
    }
    this.selectEventFilter(entry.calendarEventId);
    this.setActiveTab(AttendanceAdminTab.Roster);
  }

  protected openGrantForStudent(summary?: StudentCalendarAttendanceSummary): void {
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    if (summary) {
      this.grantTargetSummary.set(summary);
      this.grantMember.set(null);
      this.grantMemberQuery.set('');
    } else {
      this.grantTargetSummary.set(null);
      this.grantMember.set(null);
      this.grantMemberQuery.set('');
    }
    const def = this.calendarSettings();
    if (def.defaultPaymentModel === ClassPaymentModel.Monthly) {
      this.grantType.set(ClassGrantType.MonthlyPass);
    } else {
      this.grantType.set(ClassGrantType.ClassCredits);
      this.grantCredits.set(def.defaultClassPackSize || 10);
    }
    this.grantNotes.set('');
    this.showGrantForm.set(true);
  }

  protected clearGrantTargetSummary(): void {
    this.grantTargetSummary.set(null);
    this.grantMember.set(null);
    this.grantMemberQuery.set('');
  }

  protected readonly selectedClassTooEarly = computed(() => {
    const eventId = this.selectedEventId().trim();
    if (!eventId) return false;
    const opt = this.classOptions().find((c) => c.calendarEventId === eventId);
    return opt ? isTooEarlyForCheckIn(opt.startMs) : false;
  });

  protected setGrantMonths(rawMonths: number | string): void {
    const parsed = Math.max(1, Math.min(36, Math.round(Number(rawMonths) || 1)));
    this.grantMonths.set(parsed);
    const start = this.grantValidFrom();
    if (start) {
      this.grantValidUntil.set(addMonthsToYmdInclusive(start, parsed));
    }
  }

  protected onGrantStartDateChange(ymd: string): void {
    this.grantValidFrom.set(ymd);
    if (ymd) {
      this.grantValidUntil.set(addMonthsToYmdInclusive(ymd, this.grantMonths()));
    }
  }

  protected setStartDatePreset(
    preset: 'first_of_month' | 'today' | 'first_of_next_month',
  ): void {
    const now = new Date();
    let startYmd: string;
    if (preset === 'first_of_month') {
      startYmd = this.firstDayOfMonth(now.getUTCFullYear(), now.getUTCMonth());
    } else if (preset === 'first_of_next_month') {
      const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      startYmd = this.firstDayOfMonth(next.getUTCFullYear(), next.getUTCMonth());
    } else {
      startYmd = toUtcYmd(Date.now());
    }
    this.onGrantStartDateChange(startYmd);
  }

  protected async submitGrant(): Promise<void> {
    const meta = this.ownerMeta();
    const targetDocId =
      this.grantTargetSummary()?.memberDocId || this.grantMember()?.docId || '';
    const targetName =
      this.grantTargetSummary()?.memberName || this.grantMember()?.name || 'student';
    if (!meta || !targetDocId) return;

    this.grantSubmitting.set(true);
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    try {
      const isMonthly = this.grantType() === ClassGrantType.MonthlyPass;
      await this.attendanceService.grantClassBalance({
        ownerType: meta.ownerType,
        ownerId: meta.ownerId,
        memberDocId: targetDocId,
        grantType: this.grantType(),
        classesGranted: isMonthly ? 0 : Number(this.grantCredits()),
        validFrom: isMonthly ? this.grantValidFrom() : '',
        validUntil: isMonthly ? this.grantValidUntil() : '',
        notes: this.grantNotes().trim(),
      });
      this.statusMessage.set(
        isMonthly
          ? `Granted monthly pass (${this.grantValidFrom()} – ${this.grantValidUntil()}) to ${targetName}.`
          : `Granted ${this.grantCredits()} class credits to ${targetName}.`,
      );
      this.showGrantForm.set(false);
      this.grantMember.set(null);
      this.grantMemberQuery.set('');
      this.grantTargetSummary.set(null);
      this.grantNotes.set('');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to grant balance.';
      this.errorMessage.set(msg);
    } finally {
      this.grantSubmitting.set(false);
    }
  }

  protected async saveCalendarSettings(): Promise<void> {
    const meta = this.ownerMeta();
    if (!meta) return;

    this.settingsSaving.set(true);
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    try {
      const res = await this.attendanceService.updateCalendarSettings({
        ownerType: meta.ownerType,
        ownerId: meta.ownerId,
        defaultPaymentModel: this.settingsPaymentModel(),
        defaultClassPackSize: Math.max(1, Math.round(Number(this.settingsDefaultPackSize()) || 10)),
        lowBalanceWarningThreshold: Math.max(
          0,
          Math.round(Number(this.settingsLowBalanceThreshold()) || 0),
        ),
        monthlyExpiryWarningDays: Math.max(
          0,
          Math.round(Number(this.settingsMonthlyWarningDays()) || 0),
        ),
        allowCheckInWhenBalanceEmpty: this.settingsAllowEmptyCheckIn(),
      });
      this.calendarSettings.set(res.settings);
      this.statusMessage.set(
        'Saved calendar balance defaults and updated student summary statuses.',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save balance settings.';
      this.errorMessage.set(msg);
    } finally {
      this.settingsSaving.set(false);
    }
  }

  protected async recomputeAllSummaries(): Promise<void> {
    const meta = this.ownerMeta();
    if (!meta) return;

    this.recomputingSummaries.set(true);
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    try {
      const res = await this.attendanceService.recomputeCalendarSummaries({
        ownerType: meta.ownerType,
        ownerId: meta.ownerId,
      });
      this.statusMessage.set(
        `Recalculated ${res.summariesUpdated} student attendance summaries from check-ins and grants.`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to recalculate summaries.';
      this.errorMessage.set(msg);
    } finally {
      this.recomputingSummaries.set(false);
    }
  }

  protected async syncIndexNow(): Promise<void> {
    const meta = this.ownerMeta();
    if (!meta) return;
    this.syncingIndex.set(true);
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    try {
      const res = await this.attendanceService.syncCalendarIndex({
        ownerType: meta.ownerType,
        ownerId: meta.ownerId,
      });
      this.statusMessage.set(
        `Synced Google Calendar (${res.entriesUpserted} classes updated).`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to sync Google Calendar.';
      this.errorMessage.set(msg);
    } finally {
      this.syncingIndex.set(false);
    }
  }

  protected async recordManualCheckIn(): Promise<void> {
    const meta = this.ownerMeta();
    const member = this.manualMember();
    const eventId = this.selectedEventId().trim();
    if (!meta || !member || !eventId) return;

    const classOpt = this.classOptions().find((c) => c.calendarEventId === eventId);
    if (!classOpt) return;

    this.manualSubmitting.set(true);
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    try {
      const res = await this.attendanceService.manualCheckIn({
        ownerType: meta.ownerType,
        ownerId: meta.ownerId,
        calendarEventId: classOpt.calendarEventId,
        classSummary: classOpt.summary,
        classStartTime: classOpt.startTime,
        classEndTime: classOpt.endTime,
        classLocation: classOpt.location,
        memberDocId: member.docId,
      });
      this.manualMember.set(null);
      this.manualMemberQuery.set('');
      this.statusMessage.set(
        res.alreadyCheckedIn
          ? `${member.name} was already checked in to "${classOpt.summary}".`
          : `Checked in ${member.name} to "${classOpt.summary}".`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Manual check-in failed.';
      this.errorMessage.set(msg);
    } finally {
      this.manualSubmitting.set(false);
    }
  }

  protected async cancelCheckIn(ci: ClassCheckIn): Promise<void> {
    this.confirmCancelDocId.set(null);
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    try {
      await this.attendanceService.cancelCheckIn(ci.docId);
      this.statusMessage.set(`Removed check-in for ${ci.memberName}.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to remove check-in.';
      this.errorMessage.set(msg);
    }
  }

  protected methodLabel(method: ClassCheckInMethod): string {
    return METHOD_LABELS[method] || method;
  }

  protected exportCsv(): void {
    const rows = this.filteredCheckIns();
    const meta = this.ownerMeta();
    if (!rows.length || typeof document === 'undefined') return;

    const escape = (val: string) => `"${(val || '').replace(/"/g, '""')}"`;
    const headers = [
      'Class Date',
      'Class Start',
      'Class Name',
      'Member ID',
      'Member Name',
      'Email',
      'Checked In At',
      'Method',
      'Recorded By',
    ];
    const lines = [
      headers.map(escape).join(','),
      ...rows.map((r) =>
        [
          r.classDate,
          r.classStartTime,
          r.classSummary,
          r.memberId,
          r.memberName,
          r.memberEmail,
          r.checkedInAt,
          this.methodLabel(r.method),
          r.checkedInByName,
        ]
          .map(escape)
          .join(','),
      ),
    ];

    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const slug = (meta?.ownerId || 'attendance').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
    a.download = `${slug}-class-attendance.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  private firstDayOfCurrentMonth(): string {
    const now = new Date();
    return this.firstDayOfMonth(now.getUTCFullYear(), now.getUTCMonth());
  }

  private lastDayOfCurrentMonth(): string {
    const now = new Date();
    return this.lastDayOfMonth(now.getUTCFullYear(), now.getUTCMonth());
  }

  private firstDayOfMonth(year: number, monthIndex: number): string {
    return toUtcYmd(Date.UTC(year, monthIndex, 1));
  }

  private lastDayOfMonth(year: number, monthIndex: number): string {
    return toUtcYmd(Date.UTC(year, monthIndex + 1, 0));
  }
}
