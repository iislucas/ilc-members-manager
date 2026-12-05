/* class-attendance-admin.ts
 *
 * Attendance & QR Code management page for school owners/managers, instructors,
 * and admins:
 *   - /schools/:schoolId/attendance
 *   - /instructors/:instructorId/attendance
 *
 * Tabs (`.pill-tabs`):
 *   - QR Codes (`qr`): Permanent Calendar QR poster + per-class QR codes + Sync Index button
 *   - Attendance Roster (`roster`): Attendance log by class or date range, manual check-in,
 *     cancellation, summary stats, and CSV export.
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
  CalendarOwnerMetadata,
  ClassAttendanceService,
} from '../class-attendance.service';
import { QrCodeComponent } from '../qr-code/qr-code.component';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { AutocompleteComponent, DisplayFns } from '../../autocomplete/autocomplete';
import { SearchableSet } from '../../searchable-set';
import { Member } from '../../../../functions/src/data-model/members';
import { extractGoogleCalendarId } from '../../../../functions/src/calendar.types';
import {
  ClassCalendarOwnerType,
  ClassCheckIn,
  ClassCheckInMethod,
  ClassCheckInStatus,
  ClassIndexEntry,
  ClassTimeProximity,
  rankCalendarClassesByTime,
  RankedClassProposal,
} from '../../../../functions/src/data-model/class-attendance';

export enum AttendanceAdminTab {
  QrCodes = 'qr',
  Roster = 'roster',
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
    AutocompleteComponent,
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
  titleLoaded = output<string>();

  protected readonly Views = Views;
  protected readonly AttendanceAdminTab = AttendanceAdminTab;
  protected readonly ClassCalendarOwnerType = ClassCalendarOwnerType;
  protected readonly ClassTimeProximity = ClassTimeProximity;
  protected readonly ClassCheckInStatus = ClassCheckInStatus;

  protected readonly user = this.firebaseState.user;

  // Resolve owner metadata from DataManagerService / FindInstructorsService.
  protected readonly ownerMeta = computed<CalendarOwnerMetadata | null>(() => {
    const type = this.ownerType();
    const id = this.ownerId().trim();
    if (!id) return null;

    if (type === ClassCalendarOwnerType.School) {
      const school =
        this.dataService.schools.get(id) ??
        this.dataService.schools.entries().find((s) => s.schoolId === id);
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
      this.findInstructorsService.instructors.entries().find((i) => i.instructorId === id);
    if (!inst) return null;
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

  private routeView = computed(() =>
    this.ownerType() === ClassCalendarOwnerType.School
      ? Views.SchoolAttendance
      : Views.InstructorAttendance,
  );

  protected readonly activeTab = computed<AttendanceAdminTab>(() => {
    const view = this.routeView();
    const urlTab = this.routingService.signals[view].urlParams.tab();
    return urlTab === AttendanceAdminTab.Roster
      ? AttendanceAdminTab.Roster
      : AttendanceAdminTab.QrCodes;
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

  // Selected class for class-specific QR display on the QR Codes tab.
  protected readonly activeQrClass = signal<ClassIndexEntry | null>(null);

  // Manual check-in state.
  protected readonly manualMember = signal<Member | null>(null);
  protected readonly manualSubmitting = signal(false);
  protected readonly syncingIndex = signal(false);
  protected readonly confirmCancelDocId = signal<string | null>(null);

  protected readonly statusMessage = signal<string | null>(null);
  protected readonly errorMessage = signal<string | null>(null);

  // SearchableSet of members available for manual check-in.
  protected readonly selectableMembersSet = new SearchableSet<'docId', Member>(
    ['name', 'memberId', 'emails'],
    'docId',
  );

  protected readonly memberDisplayFns: DisplayFns<Member> = {
    toChipId: (m) => m.memberId || m.docId,
    toName: (m) => `(${m.memberId || 'Guest'}) ${m.name}`,
  };

  protected readonly rankedClasses = computed<RankedClassProposal[]>(() =>
    rankCalendarClassesByTime(this.classes()),
  );

  protected readonly calendarQrUrl = computed(() => {
    const meta = this.ownerMeta();
    if (!meta) return '';
    return this.attendanceService.toAbsoluteUrl(
      this.attendanceService.calendarCheckInPath(meta.ownerType, meta.ownerId),
    );
  });

  protected readonly selectedClassQrUrl = computed(() => {
    const meta = this.ownerMeta();
    const cls = this.activeQrClass();
    if (!meta || !cls) return '';
    return this.attendanceService.toAbsoluteUrl(
      this.attendanceService.classCheckInPath(
        meta.ownerType,
        meta.ownerId,
        cls.calendarEventId,
      ),
    );
  });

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

  constructor() {
    // Sync URL eventId filter when landing directly on a class roster link.
    effect(() => {
      const view = this.routeView();
      const urlEventId = this.routingService.signals[view].urlParams.eventId();
      if (urlEventId) {
        this.selectedEventId.set(urlEventId);
      }
    });

    // Populate selectable members for manual check-in.
    effect(() => {
      const byDocId = new Map<string, Member>();
      for (const m of this.dataService.members.entries()) {
        byDocId.set(m.docId, m);
      }
      for (const m of this.dataService.myStudents.entries()) {
        byDocId.set(m.docId, m);
      }
      this.selectableMembersSet.setEntries([...byDocId.values()]);
    });

    // Load calendar classes and check-ins whenever owner metadata resolves.
    effect(() => {
      const meta = this.ownerMeta();
      const allowed = this.canManage();
      if (!meta) return;
      this.titleLoaded.emit(`${meta.ownerName} – Attendance & QR`);
      if (!allowed) return;
      untracked(() => {
        this.loadData(meta);
      });
    });
  }

  protected setActiveTab(tab: AttendanceAdminTab): void {
    const view = this.routeView();
    this.routingService.signals[view].urlParams.tab.set(tab);
  }

  protected selectEventFilter(eventId: string): void {
    this.selectedEventId.set(eventId);
    const view = this.routeView();
    this.routingService.signals[view].urlParams.eventId.set(eventId);
  }

  protected async loadData(metaArg?: CalendarOwnerMetadata): Promise<void> {
    const meta = metaArg ?? this.ownerMeta();
    if (!meta) return;

    await Promise.all([this.loadClasses(meta), this.loadCheckIns(meta)]);
  }

  private async loadClasses(meta: CalendarOwnerMetadata): Promise<void> {
    if (!meta.calendarId) {
      this.classes.set([]);
      return;
    }
    this.classesLoading.set(true);
    this.classesError.set(null);
    try {
      const entries = await this.attendanceService.loadLiveCalendarClasses(meta, {
        lookbackHours: 7 * 24,
        lookaheadDays: 30,
        maxResults: 50,
      });
      this.classes.set(entries);
      const ranked = rankCalendarClassesByTime(entries);
      if (!this.activeQrClass() && ranked.length > 0) {
        this.activeQrClass.set(ranked[0].entry);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not load class calendar.';
      this.classesError.set(msg);
    } finally {
      this.classesLoading.set(false);
    }
  }

  private async loadCheckIns(meta: CalendarOwnerMetadata): Promise<void> {
    this.checkInsLoading.set(true);
    this.checkInsError.set(null);
    try {
      const rows = await this.attendanceService.loadOwnerCheckIns(
        meta.ownerType,
        meta.ownerDocId,
      );
      this.checkIns.set(rows);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not load attendance records.';
      this.checkInsError.set(msg);
    } finally {
      this.checkInsLoading.set(false);
    }
  }

  protected openClassRoster(entry: ClassIndexEntry): void {
    this.selectEventFilter(entry.calendarEventId);
    this.setActiveTab(AttendanceAdminTab.Roster);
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
        `Class index refreshed (${res.entriesUpserted} classes indexed for nearby check-in).`,
      );
      await this.loadClasses(meta);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to refresh class index.';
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
      this.statusMessage.set(
        res.alreadyCheckedIn
          ? `${member.name} was already checked in to "${classOpt.summary}".`
          : `Checked in ${member.name} to "${classOpt.summary}".`,
      );
      await this.loadCheckIns(meta);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Manual check-in failed.';
      this.errorMessage.set(msg);
    } finally {
      this.manualSubmitting.set(false);
    }
  }

  protected async cancelCheckIn(ci: ClassCheckIn): Promise<void> {
    const meta = this.ownerMeta();
    this.confirmCancelDocId.set(null);
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    try {
      await this.attendanceService.cancelCheckIn(ci.docId);
      this.statusMessage.set(`Removed check-in for ${ci.memberName}.`);
      if (meta) {
        await this.loadCheckIns(meta);
      }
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
}
