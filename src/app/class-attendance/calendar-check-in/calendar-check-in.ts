/* calendar-check-in.ts
 *
 * Calendar-level Class Check-In page:
 *   - /check-in/school/:schoolId
 *   - /check-in/instructor/:instructorId
 *
 * Target of the permanent Calendar QR code and installable as a dedicated
 * standalone PWA (`start_url` points directly back to this calendar).
 * Displays the calendar's most relevant classes with respect to current time,
 * linking each option to its class-specific check-in URL and supporting 1-tap check-in.
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  OnDestroy,
  output,
  signal,
  untracked,
} from '@angular/core';
import { DatePipe } from '@angular/common';
import {
  collection,
  getDocs,
  getFirestore,
  limit,
  query,
  where,
} from 'firebase/firestore';
import { AppPathPatterns, FIREBASE_APP, Views } from '../../app.config';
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
import { PwaManifestService } from '../pwa-manifest.service';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { InlineAuthComponent } from '../../inline-auth/inline-auth.component';
import { PasswordSetupComponent } from '../../inline-auth/password-setup.component';
import { FirestoreCollection } from '../../../../functions/src/data-model/collections';
import {
  firestoreDocToSchool,
  School,
} from '../../../../functions/src/data-model/schools';
import {
  firestoreDocToInstructorPublicData,
  InstructorPublicData,
} from '../../../../functions/src/data-model/members';
import { extractGoogleCalendarId } from '../../../../functions/src/calendar.types';
import {
  buildFavoriteKey,
  ClassCalendarOwnerType,
  ClassCheckInMethod,
  ClassIndexEntry,
  ClassTimeProximity,
  findLinkedSchoolForInstructorCalendar,
  isTooEarlyForCheckIn,
  rankCalendarClassesByTime,
  RankedClassProposal,
} from '../../../../functions/src/data-model/class-attendance';

export enum CalendarCheckInTab {
  Forthcoming = 'forthcoming',
  Past = 'past',
}

@Component({
  selector: 'app-calendar-check-in',
  standalone: true,
  imports: [DatePipe, IconComponent, SpinnerComponent, InlineAuthComponent, PasswordSetupComponent],
  templateUrl: './calendar-check-in.html',
  styleUrl: './calendar-check-in.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CalendarCheckInComponent implements OnDestroy {
  private firebaseApp = inject(FIREBASE_APP);
  private db = getFirestore(this.firebaseApp);
  protected routingService: RoutingService<AppPathPatterns> = inject(RoutingService);
  protected firebaseState = inject(FirebaseStateService);
  protected featureFlags = inject(FeatureFlagsService);
  private dataService = inject(DataManagerService);
  private findInstructorsService = inject(FindInstructorsService);
  protected attendanceService = inject(ClassAttendanceService);
  protected pwaManifest = inject(PwaManifestService);

  ownerType = input.required<ClassCalendarOwnerType>();
  ownerId = input.required<string>();
  titleLoaded = output<string>();

  protected readonly Views = Views;
  protected readonly CalendarCheckInTab = CalendarCheckInTab;
  protected readonly ClassCalendarOwnerType = ClassCalendarOwnerType;
  protected readonly ClassTimeProximity = ClassTimeProximity;
  protected readonly ClassCheckInMethod = ClassCheckInMethod;
  protected readonly BalanceBadgeTone = BalanceBadgeTone;
  protected readonly isTooEarlyForCheckIn = isTooEarlyForCheckIn;

  protected readonly user = this.firebaseState.user;
  protected readonly isSignedIn = computed(() => Boolean(this.user()));
  protected readonly isCheckInEnabled = computed(() =>
    typeof this.featureFlags.classCheckInAvailable === 'function'
      ? this.featureFlags.classCheckInAvailable()
      : this.featureFlags.classCheckInEnabled(),
  );

  protected readonly ownerMeta = signal<CalendarOwnerMetadata | null>(null);
  protected readonly ownerLoading = signal(true);
  protected readonly ownerError = signal<string | null>(null);

  protected readonly classes = signal<ClassIndexEntry[]>([]);
  protected readonly classesLoading = signal(false);
  protected readonly classesError = signal<string | null>(null);

  protected readonly busyEventId = signal<string | null>(null);
  protected readonly confirmUndoDocId = signal<string | null>(null);
  protected readonly actionError = signal<string | null>(null);
  protected readonly actionSuccess = signal<string | null>(null);
  protected readonly showIosInstallTip = signal(false);
  protected readonly showInlineSignIn = signal(false);

  private readonly routeView = computed(() =>
    this.ownerType() === ClassCalendarOwnerType.School
      ? Views.SchoolCalendarCheckIn
      : Views.InstructorCalendarCheckIn,
  );

  protected readonly activeTab = computed<CalendarCheckInTab>(() => {
    const view = this.routeView();
    const urlTab = this.routingService.signals?.[view]?.urlParams?.tab?.();
    return urlTab === CalendarCheckInTab.Past
      ? CalendarCheckInTab.Past
      : CalendarCheckInTab.Forthcoming;
  });

  protected readonly rankedClasses = computed<RankedClassProposal[]>(() =>
    rankCalendarClassesByTime(this.classes()),
  );

  // Forthcoming classes: happening now, starting soon, today, or upcoming — chronological ascending.
  protected readonly forthcomingClasses = computed<RankedClassProposal[]>(() =>
    this.rankedClasses()
      .filter(
        (p) =>
          p.proximity === ClassTimeProximity.HappeningNow ||
          p.proximity === ClassTimeProximity.StartingSoon ||
          p.proximity === ClassTimeProximity.Today ||
          p.proximity === ClassTimeProximity.Upcoming,
      )
      .sort((a, b) => a.entry.startMs - b.entry.startMs),
  );

  // Past classes: recently ended or earlier in the lookback window — most recent first.
  protected readonly pastClasses = computed<RankedClassProposal[]>(() =>
    this.rankedClasses()
      .filter(
        (p) =>
          p.proximity === ClassTimeProximity.RecentlyEnded ||
          p.proximity === ClassTimeProximity.Past,
      )
      .sort((a, b) => b.entry.startMs - a.entry.startMs),
  );

  protected readonly visibleClasses = computed<RankedClassProposal[]>(() =>
    this.activeTab() === CalendarCheckInTab.Past
      ? this.pastClasses()
      : this.forthcomingClasses(),
  );

  protected setActiveTab(tab: CalendarCheckInTab): void {
    const view = this.routeView();
    this.routingService.signals?.[view]?.urlParams?.tab?.set(tab);
  }

  protected readonly isFavorited = computed(() => {
    const meta = this.ownerMeta();
    if (!meta) return false;
    return this.attendanceService.isFavorite(meta.ownerType, meta.ownerId);
  });

  protected readonly myCalendarSummary = computed(() => {
    const meta = this.ownerMeta();
    if (!meta || !this.isSignedIn()) return null;
    const key = buildFavoriteKey(meta.ownerType, meta.ownerId);
    return this.attendanceService.mySummaryByOwnerKey().get(key) ?? null;
  });

  protected readonly myLedgerPath = computed(() => {
    const meta = this.ownerMeta();
    const docId = this.user()?.member.docId;
    if (!meta || !docId) return null;
    return this.attendanceService.studentAttendancePath(
      meta.ownerType,
      meta.ownerId,
      docId,
    );
  });

  protected readonly canManageAttendance = computed(() => {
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

  private unsubClasses: (() => void) | null = null;
  private loadSeq = 0;

  constructor() {
    effect(() => {
      const type = this.ownerType();
      const id = this.ownerId();
      if (!id) return;
      untracked(() => this.loadOwnerAndClasses(type, id));
    });
  }

  ngOnDestroy(): void {
    this.stopClassesWatcher();
    this.pwaManifest.resetToDefaultManifest();
  }

  private stopClassesWatcher(): void {
    if (this.unsubClasses) {
      this.unsubClasses();
      this.unsubClasses = null;
    }
  }

  protected async loadOwnerAndClasses(
    ownerType: ClassCalendarOwnerType,
    rawOwnerId: string,
  ): Promise<void> {
    const seq = ++this.loadSeq;
    this.stopClassesWatcher();
    this.ownerLoading.set(true);
    this.ownerError.set(null);
    this.classesError.set(null);

    try {
      const meta = await this.resolveOwner(ownerType, rawOwnerId);
      if (seq !== this.loadSeq) return;
      if (!meta) {
        this.ownerMeta.set(null);
        this.ownerError.set(
          ownerType === ClassCalendarOwnerType.School
            ? `School "${rawOwnerId}" was not found.`
            : `Instructor "${rawOwnerId}" was not found.`,
        );
        return;
      }

      this.ownerMeta.set(meta);
      this.titleLoaded.emit(`${meta.ownerName} Check-In`);
      this.pwaManifest.setCheckInManifest({
        ownerType: meta.ownerType,
        ownerId: meta.ownerId,
        ownerName: meta.ownerName,
      });

      if (!meta.calendarId) {
        this.classes.set([]);
        return;
      }

      if (meta.classCheckInEnabled !== true) {
        this.classes.set([]);
        this.ownerError.set(
          `Class check-in is not enabled for ${meta.ownerName}.`,
        );
        return;
      }

      this.startClassesWatcher(meta, seq);
    } catch (err) {
      if (seq !== this.loadSeq) return;
      const msg = err instanceof Error ? err.message : 'Failed to load class calendar.';
      this.ownerError.set(msg);
    } finally {
      if (seq === this.loadSeq) {
        this.ownerLoading.set(false);
      }
    }
  }

  private startClassesWatcher(meta: CalendarOwnerMetadata, seq: number): void {
    this.stopClassesWatcher();
    this.classesLoading.set(true);
    this.classesError.set(null);
    let fallbackAttempted = false;

    this.unsubClasses = this.attendanceService.watchIndexedClassesForOwner(
      meta.ownerType,
      meta.ownerId,
      {
        onData: (items, watchMeta) => {
          if (seq !== this.loadSeq) return;
          if (items.length > 0 || watchMeta.fromCache) {
            this.classes.set(items);
            this.classesLoading.set(false);
            this.classesError.set(null);
            return;
          }

          // Server confirmed `/class_index` is empty for this owner; fall back once
          // to live Google Calendar so newly enabled calendars still work immediately.
          if (!fallbackAttempted && typeof this.attendanceService.loadLiveCalendarClasses === 'function') {
            fallbackAttempted = true;
            void this.attendanceService
              .loadLiveCalendarClasses(meta, {
                lookbackHours: 7 * 24,
                lookaheadDays: 30,
                maxResults: 50,
              })
              .then((liveItems) => {
                if (seq !== this.loadSeq) return;
                this.classes.set(liveItems);
                this.classesLoading.set(false);
                this.classesError.set(null);
              })
              .catch((err) => {
                if (seq !== this.loadSeq) return;
                this.classes.set([]);
                this.classesError.set(
                  err instanceof Error ? err.message : 'Could not load upcoming classes.',
                );
                this.classesLoading.set(false);
              });
            return;
          }

          this.classes.set([]);
          this.classesLoading.set(false);
        },
        onError: (err) => {
          if (seq !== this.loadSeq) return;
          this.classesError.set(
            err instanceof Error ? err.message : 'Could not load upcoming classes.',
          );
          this.classesLoading.set(false);
        },
      },
    );
  }

  private async resolveOwner(
    ownerType: ClassCalendarOwnerType,
    rawOwnerId: string,
  ): Promise<CalendarOwnerMetadata | null> {
    const ownerId = rawOwnerId.trim();
    if (ownerType === ClassCalendarOwnerType.School) {
      let school: School | null =
        this.dataService.schools.get(ownerId) ??
        this.dataService.schools.entries().find((s) => s.schoolId === ownerId || s.docId === ownerId) ??
        null;
      if (!school) {
        const snap = await getDocs(
          query(
            collection(this.db, FirestoreCollection.Schools),
            where('schoolId', '==', ownerId),
            limit(1),
          ),
        );
        if (!snap.empty) {
          school = firestoreDocToSchool(snap.docs[0]);
        }
      }
      if (!school) return null;
      return {
        ownerType: ClassCalendarOwnerType.School,
        ownerId: school.schoolId || school.docId,
        ownerDocId: school.docId,
        ownerName: school.schoolName || school.schoolId,
        calendarId: extractGoogleCalendarId(school.schoolClassGoogleCalendarId || ''),
        classCheckInEnabled: school.classCheckInEnabled === true,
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

    let instructor: InstructorPublicData | null =
      this.findInstructorsService.instructors.get(ownerId) ??
      this.findInstructorsService.instructors
        .entries()
        .find((i) => i.instructorId === ownerId || i.docId === ownerId) ??
      null;
    if (!instructor) {
      const snap = await getDocs(
        query(
          collection(this.db, FirestoreCollection.Instructors),
          where('instructorId', '==', ownerId),
          limit(1),
        ),
      );
      if (!snap.empty) {
        instructor = firestoreDocToInstructorPublicData(snap.docs[0]);
      }
    }
    if (!instructor) return null;

    // Auto-redirect to the associated school when this instructor shares the
    // exact same class calendar ID (unless they opted to keep them separate).
    if (instructor.classCheckInSeparateFromSchool !== true && instructor.publicClassGoogleCalendarId) {
      let schools: School[] = this.dataService.schools?.entries?.() ?? [];
      if (schools.length === 0) {
        try {
          const allSchoolsSnap = await getDocs(collection(this.db, FirestoreCollection.Schools));
          schools = allSchoolsSnap.docs.map((d) => firestoreDocToSchool(d));
        } catch {
          // Non-fatal fallback
        }
      }
      const linkedSchool = findLinkedSchoolForInstructorCalendar(instructor, schools, {
        requireCheckInEnabled: true,
      });
      if (linkedSchool?.schoolId) {
        if (typeof this.routingService.navigateTo === 'function') {
          const tabParam =
            this.routingService.signals[Views.InstructorCalendarCheckIn]?.urlParams?.tab?.() || '';
          const targetPath = `/check-in/school/${encodeURIComponent(linkedSchool.schoolId)}`;
          const targetUrl = tabParam ? `${targetPath}?tab=${encodeURIComponent(tabParam)}` : targetPath;
          this.routingService.navigateTo(targetUrl, { replaceState: true });
        }
        return {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: linkedSchool.schoolId || linkedSchool.docId,
          ownerDocId: linkedSchool.docId,
          ownerName: linkedSchool.schoolName || linkedSchool.schoolId,
          calendarId: extractGoogleCalendarId(linkedSchool.schoolClassGoogleCalendarId || ''),
          classCheckInEnabled: linkedSchool.classCheckInEnabled === true,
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
    }

    return {
      ownerType: ClassCalendarOwnerType.Instructor,
      ownerId: instructor.instructorId || instructor.docId,
      ownerDocId: instructor.docId,
      ownerName: instructor.name || instructor.instructorId,
      calendarId: extractGoogleCalendarId(instructor.publicClassGoogleCalendarId || ''),
      classCheckInEnabled: instructor.classCheckInEnabled === true,
      defaultLocation: [
        instructor.publicRegionOrCity,
        instructor.publicCountyOrState,
        instructor.country,
      ]
        .filter(Boolean)
        .join(', '),
      city: instructor.publicRegionOrCity || '',
      country: instructor.country || '',
    };
  }

  protected async toggleFavorite(): Promise<void> {
    const meta = this.ownerMeta();
    if (!meta || !meta.calendarId) return;
    const key = buildFavoriteKey(meta.ownerType, meta.ownerId);
    if (this.isFavorited()) {
      await this.attendanceService.removeFavorite(key);
      this.actionSuccess.set(`Removed "${meta.ownerName}" from your favorites.`);
    } else {
      await this.attendanceService.addFavorite({
        ownerType: meta.ownerType,
        ownerId: meta.ownerId,
        ownerDocId: meta.ownerDocId,
        ownerName: meta.ownerName,
        calendarId: meta.calendarId,
      });
      this.actionSuccess.set(`Saved "${meta.ownerName}" to your check-in favorites.`);
    }
  }

  protected async installAsPwa(): Promise<void> {
    if (this.pwaManifest.canPromptInstall()) {
      await this.pwaManifest.promptInstall();
    } else {
      this.showIosInstallTip.update((v) => !v);
    }
  }

  protected activeCheckInFor(entry: ClassIndexEntry) {
    const key = this.attendanceService.classLookupKey(
      entry.ownerType,
      entry.ownerId,
      entry.calendarEventId,
    );
    return this.attendanceService.activeCheckInByClassKey().get(key) ?? null;
  }

  protected async checkInTo(entry: ClassIndexEntry): Promise<void> {
    if (!this.isSignedIn()) {
      this.showInlineSignIn.set(true);
      return;
    }
    this.busyEventId.set(entry.calendarEventId);
    this.actionError.set(null);
    this.actionSuccess.set(null);
    try {
      const res = await this.attendanceService.checkIn({
        ownerType: entry.ownerType,
        ownerId: entry.ownerId,
        calendarEventId: entry.calendarEventId,
        classSummary: entry.summary,
        classStartTime: entry.startTime,
        classEndTime: entry.endTime,
        classLocation: entry.location,
        method: ClassCheckInMethod.CalendarQr,
      });
      this.actionSuccess.set(
        res.alreadyCheckedIn
          ? `You are already checked in to "${entry.summary}".`
          : `Checked in to "${entry.summary}"!`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Check-in failed.';
      this.actionError.set(msg);
    } finally {
      this.busyEventId.set(null);
    }
  }

  protected async undoCheckIn(checkInDocId: string, summary: string): Promise<void> {
    this.confirmUndoDocId.set(null);
    this.actionError.set(null);
    this.actionSuccess.set(null);
    try {
      await this.attendanceService.cancelCheckIn(checkInDocId);
      this.actionSuccess.set(`Cancelled check-in for "${summary}".`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not cancel check-in.';
      this.actionError.set(msg);
    }
  }

  protected loginHref(): string {
    const returnUrl = this.attendanceService.calendarCheckInPath(
      this.ownerType(),
      this.ownerId(),
    );
    return this.routingService.hrefForView(Views.Login, { returnUrl });
  }

  protected googleMapsUrl(location: string): string {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(location)}`;
  }
}
