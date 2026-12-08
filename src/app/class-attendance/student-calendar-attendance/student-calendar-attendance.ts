/* student-calendar-attendance.ts
 *
 * Shared per-student × calendar attendance & class balance ledger view.
 * Accessible by BOTH the student (for their own member profile) AND the
 * school owner/managers, instructor, or admin — serving as the single source
 * of truth for:
 *   - Cached attendance & balance summary (/class_attendance_summaries)
 *   - Running-low / expiring / owed balance alerts
 *   - Separate attended classes ledger (/class_checkins)
 *   - Separate class grants & monthly passes ledger (/class_balance_grants)
 *   - Manual class credit & monthly pass grants (for managers/instructors/admins)
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  Injector,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { AppPathPatterns } from '../../app.config';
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
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { extractGoogleCalendarId } from '../../../../functions/src/calendar.types';
import {
  addMonthsToYmdInclusive,
  ClassBalanceGrant,
  ClassBalanceStatus,
  ClassCalendarOwnerType,
  ClassCalendarSettings,
  ClassCheckIn,
  ClassCheckInMethod,
  ClassCheckInStatus,
  ClassGrantSource,
  ClassGrantStatus,
  ClassGrantType,
  ClassPaymentModel,
  findLinkedSchoolForInstructorCalendar,
  initClassCalendarSettings,
  isBalanceNeedsAttention,
  isDateCoveredByMonthlyPass,
  StudentCalendarAttendanceSummary,
  toUtcYmd,
} from '../../../../functions/src/data-model/class-attendance';

export enum StudentLedgerTab {
  Classes = 'classes',
  Grants = 'grants',
}

@Component({
  selector: 'app-student-calendar-attendance',
  standalone: true,
  imports: [DatePipe, FormsModule, IconComponent, SpinnerComponent],
  templateUrl: './student-calendar-attendance.html',
  styleUrl: './student-calendar-attendance.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StudentCalendarAttendanceComponent {
  private injector = inject(Injector);
  private routingService: RoutingService<AppPathPatterns> | null = (() => {
    try {
      return this.injector.get(RoutingService, null);
    } catch {
      return null;
    }
  })();
  protected firebaseState = inject(FirebaseStateService);
  protected featureFlags = inject(FeatureFlagsService);
  protected dataService = inject(DataManagerService);
  protected findInstructorsService = inject(FindInstructorsService);
  protected attendanceService = inject(ClassAttendanceService);

  ownerType = input.required<ClassCalendarOwnerType>();
  ownerId = input.required<string>();
  memberDocId = input.required<string>();
  titleLoaded = output<string>();

  protected readonly Math = Math;
  protected readonly ClassCalendarOwnerType = ClassCalendarOwnerType;
  protected readonly ClassGrantType = ClassGrantType;
  protected readonly ClassGrantStatus = ClassGrantStatus;
  protected readonly ClassGrantSource = ClassGrantSource;
  protected readonly ClassCheckInStatus = ClassCheckInStatus;
  protected readonly ClassBalanceStatus = ClassBalanceStatus;
  protected readonly BalanceBadgeTone = BalanceBadgeTone;
  protected readonly StudentLedgerTab = StudentLedgerTab;
  protected readonly quickMonthPresets = [1, 2, 3, 6, 12];

  protected activeTab = signal<StudentLedgerTab>(StudentLedgerTab.Classes);
  protected loading = signal(false);
  protected errorMessage = signal<string | null>(null);
  protected statusMessage = signal<string | null>(null);

  protected summary = signal<StudentCalendarAttendanceSummary | null>(null);
  protected settings = signal<ClassCalendarSettings>(initClassCalendarSettings());
  protected checkIns = signal<ClassCheckIn[]>([]);
  protected grants = signal<ClassBalanceGrant[]>([]);

  // Grant form state (visible to school owners/managers, instructors, and admins)
  protected showGrantForm = signal(false);
  protected grantType = signal<ClassGrantType>(ClassGrantType.ClassCredits);
  protected grantCredits = signal<number>(10);
  protected grantMonths = signal<number>(1);
  protected grantValidFrom = signal<string>(this.firstDayOfCurrentMonth());
  protected grantValidUntil = signal<string>(
    addMonthsToYmdInclusive(this.firstDayOfCurrentMonth(), 1),
  );
  protected grantNotes = signal<string>('');
  protected grantSubmitting = signal(false);

  protected confirmRevokeGrantId = signal<string | null>(null);
  protected confirmCancelCheckInId = signal<string | null>(null);
  protected busyDocId = signal<string | null>(null);

  protected user = this.firebaseState.user;

  protected ownerMeta = computed<CalendarOwnerMetadata | null>(() => {
    const type = this.ownerType();
    const id = this.ownerId();
    if (!id) return null;

    if (type === ClassCalendarOwnerType.School) {
      const schools = this.dataService.schools.entries();
      const found = schools.find((s) => s.schoolId === id || s.docId === id);
      if (!found) return null;
      return {
        ownerType: ClassCalendarOwnerType.School,
        ownerId: found.schoolId || found.docId,
        ownerDocId: found.docId,
        ownerName: found.schoolName || found.schoolId,
        calendarId: extractGoogleCalendarId(found.schoolClassGoogleCalendarId),
        defaultLocation: [found.schoolAddress, found.schoolCity, found.schoolCountry]
          .filter(Boolean)
          .join(', '),
        city: found.schoolCity || '',
        country: found.schoolCountry || '',
      };
    }

    const instructors = this.findInstructorsService.instructors.entries();
    const found = instructors.find((i) => i.instructorId === id || i.docId === id);
    if (!found) return null;

    const linkedSchool = findLinkedSchoolForInstructorCalendar(
      found,
      this.dataService.schools?.entries?.() ?? [],
      { requireCheckInEnabled: true },
    );
    if (linkedSchool?.schoolId) {
      return {
        ownerType: ClassCalendarOwnerType.School,
        ownerId: linkedSchool.schoolId || linkedSchool.docId,
        ownerDocId: linkedSchool.docId,
        ownerName: linkedSchool.schoolName || linkedSchool.schoolId,
        calendarId: extractGoogleCalendarId(linkedSchool.schoolClassGoogleCalendarId),
        defaultLocation: [
          linkedSchool.schoolAddress,
          linkedSchool.schoolCity,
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
      ownerId: found.instructorId || found.docId,
      ownerDocId: found.docId,
      ownerName: found.name || found.instructorId,
      calendarId: extractGoogleCalendarId(found.publicClassGoogleCalendarId),
      defaultLocation: [found.publicRegionOrCity, found.country].filter(Boolean).join(', '),
      city: found.publicRegionOrCity || '',
      country: found.country || '',
    };
  });

  protected canManage = computed(() => {
    const u = this.user();
    const owner = this.ownerMeta();
    if (!u || !owner) return false;
    if (u.isAdmin) return true;
    if (owner.ownerType === ClassCalendarOwnerType.School) {
      const school = this.dataService.schools
        .entries()
        .find((s) => s.docId === owner.ownerDocId || s.schoolId === owner.ownerId);
      if (!school) return false;
      const myInstId = u.member.instructorId;
      return (
        school.ownerMemberDocId === u.member.docId ||
        (Boolean(myInstId) &&
          (school.ownerInstructorId === myInstId ||
            (school.managerInstructorIds || []).includes(myInstId)))
      );
    }
    return (
      u.member.docId === owner.ownerDocId ||
      (Boolean(u.member.instructorId) && u.member.instructorId === owner.ownerId)
    );
  });

  protected isSelf = computed(() => {
    const u = this.user();
    const targetDocId = this.memberDocId();
    if (!u || !targetDocId) return false;
    return u.member.docId === targetDocId;
  });

  protected canView = computed(() => this.canManage() || this.isSelf());

  protected studentDisplayName = computed(() => {
    const s = this.summary();
    if (s?.memberName) return s.memberName;
    const firstCi = this.checkIns()[0];
    if (firstCi?.memberName) return firstCi.memberName;
    const firstGrant = this.grants()[0];
    if (firstGrant?.memberName) return firstGrant.memberName;
    const targetDocId = this.memberDocId();
    if (this.isSelf()) {
      return this.user()?.member.name || targetDocId;
    }
    const member = this.dataService.members
      .entries()
      .find((m) => m.docId === targetDocId);
    return member?.name || targetDocId;
  });

  protected studentMemberId = computed(() => {
    const s = this.summary();
    if (s?.memberId) return s.memberId;
    const targetDocId = this.memberDocId();
    if (this.isSelf()) return this.user()?.member.memberId || '';
    const member = this.dataService.members
      .entries()
      .find((m) => m.docId === targetDocId);
    return member?.memberId || '';
  });

  protected activeCheckIns = computed(() =>
    this.checkIns().filter((c) => c.status === ClassCheckInStatus.CheckedIn),
  );

  protected activeGrants = computed(() =>
    this.grants().filter((g) => g.status === ClassGrantStatus.Active),
  );

  protected needsAttention = computed(() => {
    const s = this.summary();
    return s ? isBalanceNeedsAttention(s.balanceStatus) : false;
  });

  protected balanceTone = computed<BalanceBadgeTone>(() => {
    const s = this.summary();
    return s
      ? this.attendanceService.balanceStatusTone(s.balanceStatus)
      : BalanceBadgeTone.Neutral;
  });

  protected balanceLabel = computed(() => {
    const s = this.summary();
    return s ? this.attendanceService.balanceStatusLabel(s) : 'No balance tracked yet';
  });

  protected quickCreditPresets = computed(() => {
    const def = this.settings().defaultClassPackSize || 10;
    return Array.from(new Set([1, 5, 10, def])).sort((a, b) => a - b);
  });

  constructor() {
    effect(() => {
      const owner = this.ownerMeta();
      const targetDocId = this.memberDocId();
      if (
        this.ownerType() === ClassCalendarOwnerType.Instructor &&
        owner?.ownerType === ClassCalendarOwnerType.School &&
        owner.ownerId &&
        targetDocId &&
        typeof this.routingService?.navigateTo === 'function'
      ) {
        this.routingService.navigateTo(
          `/schools/${encodeURIComponent(owner.ownerId)}/attendance/student/${encodeURIComponent(targetDocId)}`,
          { replaceState: true },
        );
      }
    });

    effect(() => {
      const owner = this.ownerMeta();
      const student = this.studentDisplayName();
      if (owner && student) {
        this.titleLoaded.emit(`${student} · ${owner.ownerName}`);
      }
    });

    effect((onCleanup) => {
      const owner = this.ownerMeta();
      const targetDocId = this.memberDocId();
      const allowed = this.canView();
      if (!owner || !targetDocId || !allowed || !this.featureFlags.classCheckInEnabled()) {
        return;
      }

      const unsubs: Array<() => void> = [];
      let pendingInitialStreams = 3;
      const seenSummary = { done: false };
      const seenCheckIns = { done: false };
      const seenGrants = { done: false };
      const markReady = (flag: { done: boolean }) => {
        if (!flag.done) {
          flag.done = true;
          pendingInitialStreams = Math.max(0, pendingInitialStreams - 1);
          if (pendingInitialStreams === 0) {
            this.loading.set(false);
          }
        }
      };

      untracked(() => {
        this.loading.set(true);
        this.errorMessage.set(null);

        unsubs.push(
          this.attendanceService.watchStudentCalendarSummary(
            owner.ownerType,
            owner.ownerId,
            targetDocId,
            {
              onData: (summaryDoc) => {
                this.summary.set(summaryDoc);
                markReady(seenSummary);
              },
              onError: (err) => {
                this.errorMessage.set(
                  err instanceof Error
                    ? err.message
                    : 'Failed to load student attendance and balance.',
                );
                markReady(seenSummary);
              },
            },
          ),
        );

        unsubs.push(
          this.attendanceService.watchCalendarSettings(
            owner.ownerType,
            owner.ownerId,
            owner.ownerDocId,
            owner.ownerName,
            {
              onData: (calSettings) => {
                this.settings.set(calSettings);
                this.grantCredits.set(calSettings.defaultClassPackSize || 10);
                if (calSettings.defaultPaymentModel === ClassPaymentModel.Monthly) {
                  this.grantType.set(ClassGrantType.MonthlyPass);
                } else {
                  this.grantType.set(ClassGrantType.ClassCredits);
                }
              },
            },
          ),
        );

        unsubs.push(
          this.attendanceService.watchStudentCalendarCheckIns(
            owner.ownerType,
            owner.ownerDocId,
            targetDocId,
            {
              onData: (ciList) => {
                this.checkIns.set(ciList);
                markReady(seenCheckIns);
              },
              onError: (err) => {
                this.errorMessage.set(
                  err instanceof Error
                    ? err.message
                    : 'Failed to load student attendance records.',
                );
                markReady(seenCheckIns);
              },
            },
          ),
        );

        unsubs.push(
          this.attendanceService.watchStudentCalendarGrants(
            owner.ownerType,
            owner.ownerDocId,
            targetDocId,
            {
              onData: (grantList) => {
                this.grants.set(grantList);
                markReady(seenGrants);
              },
              onError: (err) => {
                this.errorMessage.set(
                  err instanceof Error ? err.message : 'Failed to load student class grants.',
                );
                markReady(seenGrants);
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

  protected isCoveredByMonthlyPass(ci: ClassCheckIn): boolean {
    return isDateCoveredByMonthlyPass(ci.classDate, this.activeGrants());
  }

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
      const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      startYmd = this.firstDayOfMonth(nextMonth.getUTCFullYear(), nextMonth.getUTCMonth());
    } else {
      startYmd = toUtcYmd(Date.now());
    }
    this.onGrantStartDateChange(startYmd);
  }

  protected async submitGrant(): Promise<void> {
    const owner = this.ownerMeta();
    const targetDocId = this.memberDocId();
    if (!owner || !targetDocId || !this.canManage()) return;

    this.grantSubmitting.set(true);
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    try {
      const type = this.grantType();
      const res = await this.attendanceService.grantClassBalance({
        ownerType: owner.ownerType,
        ownerId: owner.ownerId,
        memberDocId: targetDocId,
        grantType: type,
        classesGranted:
          type === ClassGrantType.ClassCredits ? Math.trunc(Number(this.grantCredits())) : 0,
        validFrom: type === ClassGrantType.MonthlyPass ? this.grantValidFrom() : '',
        validUntil: type === ClassGrantType.MonthlyPass ? this.grantValidUntil() : '',
        notes: this.grantNotes().trim(),
      });
      this.summary.set(res.summary);
      this.grants.set([res.grant, ...this.grants()]);
      this.grantNotes.set('');
      this.showGrantForm.set(false);
      this.statusMessage.set(
        type === ClassGrantType.MonthlyPass
          ? `Granted monthly pass (${res.grant.validFrom} to ${res.grant.validUntil}).`
          : `Granted ${res.grant.classesGranted > 0 ? '+' : ''}${res.grant.classesGranted} classes.`,
      );
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to save class balance grant.',
      );
    } finally {
      this.grantSubmitting.set(false);
    }
  }

  protected async revokeGrant(grant: ClassBalanceGrant): Promise<void> {
    this.busyDocId.set(grant.docId);
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    try {
      const res = await this.attendanceService.revokeClassBalanceGrant(grant.docId);
      this.summary.set(res.summary);
      this.grants.set(
        this.grants().map((g) =>
          g.docId === grant.docId ? { ...g, status: ClassGrantStatus.Revoked } : g,
        ),
      );
      this.confirmRevokeGrantId.set(null);
      this.statusMessage.set('Grant revoked and balance recalculated.');
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to revoke grant.');
    } finally {
      this.busyDocId.set(null);
    }
  }

  protected async cancelCheckIn(ci: ClassCheckIn): Promise<void> {
    this.busyDocId.set(ci.docId);
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    try {
      await this.attendanceService.cancelCheckIn(ci.docId);
      this.confirmCancelCheckInId.set(null);
      this.statusMessage.set(`Removed attendance for "${ci.classSummary}".`);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to remove attendance.');
    } finally {
      this.busyDocId.set(null);
    }
  }

  protected methodLabel(method: ClassCheckInMethod): string {
    switch (method) {
      case ClassCheckInMethod.ClassQr:
        return 'Class QR';
      case ClassCheckInMethod.CalendarQr:
        return 'Calendar QR';
      case ClassCheckInMethod.NearbyIndex:
        return 'Nearby Index';
      case ClassCheckInMethod.Favorite:
        return 'Favorites';
      case ClassCheckInMethod.ManualInstructor:
        return 'Manual';
      default:
        return method;
    }
  }

  private firstDayOfCurrentMonth(): string {
    const now = new Date();
    return this.firstDayOfMonth(now.getUTCFullYear(), now.getUTCMonth());
  }

  private lastDayOfCurrentMonth(): string {
    const now = new Date();
    return this.lastDayOfMonth(now.getUTCFullYear(), now.getUTCMonth());
  }

  private firstDayOfMonth(year: number, monthZeroBased: number): string {
    return toUtcYmd(Date.UTC(year, monthZeroBased, 1));
  }

  private lastDayOfMonth(year: number, monthZeroBased: number): string {
    return toUtcYmd(Date.UTC(year, monthZeroBased + 1, 0));
  }
}
