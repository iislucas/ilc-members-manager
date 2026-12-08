/* class-check-in.ts
 *
 * Main Class Check-In hub (/check-in) linked from the Home "Train" tab.
 * Features three pill-tabs:
 *   - Favorites: sub-cards for favorited schools & instructors with live/next classes
 *   - Check-In Now: location + time ranked proposals from `/class_index`
 *   - Settings: add/remove favorite schools & instructors, location toggle, PWA install
 *
 * Defaults to "Favorites" when the student has at least one favorite saved,
 * and to "Check-In Now" otherwise (unless an explicit `?tab=` param is set).
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  OnDestroy,
  OnInit,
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
  ClassAttendanceService,
  GeolocationStatus,
} from '../class-attendance.service';
import { PwaManifestService } from '../pwa-manifest.service';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { AutocompleteComponent, DisplayFns } from '../../autocomplete/autocomplete';
import { PasswordSetupComponent } from '../../inline-auth/password-setup.component';
import { SearchableSet } from '../../searchable-set';
import { School } from '../../../../functions/src/data-model/schools';
import { InstructorPublicData } from '../../../../functions/src/data-model/members';
import { extractGoogleCalendarId } from '../../../../functions/src/calendar.types';
import {
  buildFavoriteKey,
  CheckInFavorite,
  ClassCalendarOwnerType,
  ClassCheckInMethod,
  ClassCheckInStatus,
  ClassIndexEntry,
  ClassTimeProximity,
  findLinkedSchoolForInstructorCalendar,
  isBalanceNeedsAttention,
  isTooEarlyForCheckIn,
  rankCalendarClassesByTime,
  rankClassesForCheckIn,
  RankedClassProposal,
} from '../../../../functions/src/data-model/class-attendance';

export enum ClassCheckInTab {
  Favorites = 'favorites',
  Now = 'now',
  History = 'history',
  Settings = 'settings',
}

interface FavoriteCalendarPreview {
  favorite: CheckInFavorite;
  loading: boolean;
  topProposal: RankedClassProposal | null;
  upcomingCount: number;
}

@Component({
  selector: 'app-class-check-in',
  standalone: true,
  imports: [
    DatePipe,
    FormsModule,
    IconComponent,
    SpinnerComponent,
    AutocompleteComponent,
    PasswordSetupComponent,
  ],
  templateUrl: './class-check-in.html',
  styleUrl: './class-check-in.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ClassCheckInComponent implements OnInit, OnDestroy {
  protected routingService: RoutingService<AppPathPatterns> = inject(RoutingService);
  protected firebaseState = inject(FirebaseStateService);
  protected featureFlags = inject(FeatureFlagsService);
  protected dataService = inject(DataManagerService);
  protected findInstructorsService = inject(FindInstructorsService);
  protected attendanceService = inject(ClassAttendanceService);
  protected pwaManifest = inject(PwaManifestService);

  protected readonly Views = Views;
  protected readonly ClassCheckInTab = ClassCheckInTab;
  protected readonly ClassCalendarOwnerType = ClassCalendarOwnerType;
  protected readonly ClassCheckInMethod = ClassCheckInMethod;
  protected readonly ClassTimeProximity = ClassTimeProximity;
  protected readonly ClassCheckInStatus = ClassCheckInStatus;
  protected readonly GeolocationStatus = GeolocationStatus;
  protected readonly BalanceBadgeTone = BalanceBadgeTone;
  protected readonly isBalanceNeedsAttention = isBalanceNeedsAttention;
  protected readonly isTooEarlyForCheckIn = isTooEarlyForCheckIn;

  protected readonly user = this.firebaseState.user;
  protected readonly isSignedIn = computed(() => Boolean(this.user()));

  // Track whether user explicitly picked a tab; otherwise apply smart default.
  private explicitTab = signal<ClassCheckInTab | null>(null);

  protected readonly activeTab = computed<ClassCheckInTab>(() => {
    const urlTab = this.routingService.signals[Views.ClassCheckIn].urlParams.tab();
    if (
      urlTab === ClassCheckInTab.Favorites ||
      urlTab === ClassCheckInTab.Now ||
      urlTab === ClassCheckInTab.History ||
      urlTab === ClassCheckInTab.Settings
    ) {
      return urlTab;
    }
    const chosen = this.explicitTab();
    if (chosen) return chosen;
    return this.attendanceService.preferences().favorites.length > 0
      ? ClassCheckInTab.Favorites
      : ClassCheckInTab.Now;
  });

  // Indexed classes for Check-In Now and Favorites previews.
  protected readonly indexedClasses = signal<ClassIndexEntry[]>([]);
  protected readonly indexLoading = signal(false);
  protected readonly indexError = signal<string | null>(null);
  protected readonly searchFilter = signal('');
  protected readonly showRecentCheckIns = signal(false);

  // My Attendance tab filters.
  protected readonly historyOwnerFilter = signal('');
  protected readonly historySearch = signal('');

  // Per-class action state.
  protected readonly busyClassKey = signal<string | null>(null);
  protected readonly confirmUndoDocId = signal<string | null>(null);
  protected readonly actionError = signal<string | null>(null);
  protected readonly actionSuccess = signal<string | null>(null);

  // Settings autocomplete search sets (filtered to schools/instructors with a class calendar).
  protected readonly schoolsWithCalendarSet = new SearchableSet<'schoolId', School>(
    ['schoolName', 'schoolId', 'schoolCity', 'schoolCountry'],
    'schoolId',
  );
  protected readonly instructorsWithCalendarSet = new SearchableSet<
    'instructorId',
    InstructorPublicData
  >(['name', 'instructorId', 'publicRegionOrCity', 'country'], 'instructorId');

  protected readonly schoolDisplayFns: DisplayFns<School> = {
    toChipId: (s) => s.schoolId,
    toName: (s) =>
      s.schoolCity ? `${s.schoolName} (${s.schoolCity})` : s.schoolName,
  };

  protected readonly instructorDisplayFns: DisplayFns<InstructorPublicData> = {
    toChipId: (i) => i.instructorId,
    toName: (i) => `${i.name} [${i.instructorId}]`,
  };

  protected schoolPickerReset = signal('');
  protected instructorPickerReset = signal('');

  protected readonly primaryOwnerKeys = computed(() => {
    const keys = new Set<string>();
    const member = this.user()?.member;
    const schools = this.dataService.schools.entries();
    if (member?.primarySchoolId) {
      keys.add(buildFavoriteKey(ClassCalendarOwnerType.School, member.primarySchoolId));
    }
    if (member?.primaryInstructorId) {
      const inst = this.findInstructorsService.instructors
        .entries()
        .find((i) => i.instructorId === member.primaryInstructorId);
      const linkedSchool = inst
        ? findLinkedSchoolForInstructorCalendar(inst, schools, { requireCheckInEnabled: true })
        : null;
      if (linkedSchool?.schoolId) {
        keys.add(buildFavoriteKey(ClassCalendarOwnerType.School, linkedSchool.schoolId));
      } else {
        keys.add(buildFavoriteKey(ClassCalendarOwnerType.Instructor, member.primaryInstructorId));
      }
    }
    return keys;
  });

  // Suggested primary school / primary instructor that have check-in enabled and aren't favorited yet.
  protected readonly suggestedPrimarySchool = computed<School | null>(() => {
    const member = this.user()?.member;
    const schools = this.dataService.schools.entries();
    const primarySchoolId = member?.primarySchoolId;
    if (primarySchoolId) {
      if (!this.attendanceService.isFavorite(ClassCalendarOwnerType.School, primarySchoolId)) {
        const school = schools.find(
          (s) =>
            s.schoolId === primarySchoolId &&
            s.classCheckInEnabled === true &&
            Boolean(extractGoogleCalendarId(s.schoolClassGoogleCalendarId || '')),
        );
        if (school) return school;
      }
    }
    // If the student's primary instructor shares a calendar with a check-in-enabled
    // school, suggest that school instead of the instructor.
    const primaryInstId = member?.primaryInstructorId;
    if (!primaryInstId) return null;
    const inst = this.findInstructorsService.instructors
      .entries()
      .find((i) => i.instructorId === primaryInstId);
    const linkedSchool = inst
      ? findLinkedSchoolForInstructorCalendar(inst, schools, { requireCheckInEnabled: true })
      : null;
    if (
      linkedSchool?.schoolId &&
      !this.attendanceService.isFavorite(ClassCalendarOwnerType.School, linkedSchool.schoolId)
    ) {
      return linkedSchool;
    }
    return null;
  });

  protected readonly suggestedPrimaryInstructor = computed<InstructorPublicData | null>(() => {
    const primaryInstId = this.user()?.member?.primaryInstructorId;
    if (!primaryInstId) return null;
    if (this.attendanceService.isFavorite(ClassCalendarOwnerType.Instructor, primaryInstId)) {
      return null;
    }
    const schools = this.dataService.schools.entries();
    const inst = this.findInstructorsService.instructors
      .entries()
      .find(
        (i) =>
          i.instructorId === primaryInstId &&
          i.classCheckInEnabled === true &&
          Boolean(extractGoogleCalendarId(i.publicClassGoogleCalendarId || '')) &&
          !findLinkedSchoolForInstructorCalendar(i, schools, { requireCheckInEnabled: true }),
      );
    return inst ?? null;
  });

  // Ranked proposals for the "Check-In Now" tab.
  protected readonly rankedProposals = computed<RankedClassProposal[]>(() => {
    const member = this.user()?.member;
    const all = rankClassesForCheckIn(this.indexedClasses(), {
      userCoords: this.attendanceService.userCoords(),
      userCity: member?.city || '',
      userCountry: member?.country || '',
      favoriteKeys: this.attendanceService.favoriteKeys(),
      primaryOwnerKeys: this.primaryOwnerKeys(),
    });
    const term = this.searchFilter().trim().toLowerCase();
    if (!term) return all;
    return all.filter((p) => {
      const e = p.entry;
      return (
        e.summary.toLowerCase().includes(term) ||
        e.ownerName.toLowerCase().includes(term) ||
        e.location.toLowerCase().includes(term) ||
        e.city.toLowerCase().includes(term) ||
        e.country.toLowerCase().includes(term)
      );
    });
  });

  // Favorite sub-cards enriched with the most relevant class from `/class_index`.
  protected readonly favoritePreviews = computed<FavoriteCalendarPreview[]>(() => {
    const favs = this.attendanceService.preferences().favorites;
    const indexed = this.indexedClasses();
    const loading = this.indexLoading();
    return favs.map((favorite) => {
      const matching = indexed.filter(
        (e) => e.ownerType === favorite.ownerType && e.ownerId === favorite.ownerId,
      );
      const ranked = rankCalendarClassesByTime(matching);
      return {
        favorite,
        loading,
        topProposal: ranked[0] ?? null,
        upcomingCount: ranked.length,
      };
    });
  });

  protected readonly activeRecentCheckIns = computed(() =>
    this.attendanceService
      .myRecentCheckIns()
      .filter((c) => c.status === ClassCheckInStatus.CheckedIn),
  );

  protected readonly historyCalendarOptions = computed(() => {
    const map = new Map<string, string>();
    for (const s of this.attendanceService.myAttendanceSummaries()) {
      map.set(`${s.ownerType}:${s.ownerId}`, s.ownerName || s.ownerId);
    }
    for (const ci of this.activeRecentCheckIns()) {
      const key = `${ci.ownerType}:${ci.ownerId}`;
      if (!map.has(key)) {
        map.set(key, ci.ownerName || ci.ownerId);
      }
    }
    return [...map.entries()]
      .map(([key, name]) => ({ key, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  });

  protected readonly filteredHistoryCheckIns = computed(() => {
    const ownerFilter = this.historyOwnerFilter();
    const q = this.historySearch().trim().toLowerCase();
    return this.activeRecentCheckIns().filter((ci) => {
      if (ownerFilter && `${ci.ownerType}:${ci.ownerId}` !== ownerFilter) {
        return false;
      }
      if (q) {
        const hay = `${ci.classSummary} ${ci.ownerName} ${ci.classDate} ${ci.classLocation}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  constructor() {
    // Keep autocomplete sets synced with loaded schools and instructors that have check-in enabled.
    effect(() => {
      const schools = this.dataService.schools
        .entries()
        .filter(
          (s) =>
            s.classCheckInEnabled === true &&
            Boolean(extractGoogleCalendarId(s.schoolClassGoogleCalendarId || '')),
        );
      this.schoolsWithCalendarSet.setEntries(schools);
    });

    effect(() => {
      const schools = this.dataService.schools.entries();
      const instructors = this.findInstructorsService.instructors
        .entries()
        .filter(
          (i) =>
            i.classCheckInEnabled === true &&
            Boolean(extractGoogleCalendarId(i.publicClassGoogleCalendarId || '')) &&
            !findLinkedSchoolForInstructorCalendar(i, schools, { requireCheckInEnabled: true }),
        );
      this.instructorsWithCalendarSet.setEntries(instructors);
    });

    // Request browser geolocation once when entering the "now" tab with geolocation enabled.
    effect(() => {
      const tab = this.activeTab();
      const useGeo = this.attendanceService.preferences().useGeolocation;
      const geoStatus = untracked(() => this.attendanceService.geolocationStatus());
      if (
        tab === ClassCheckInTab.Now &&
        useGeo &&
        geoStatus === GeolocationStatus.Idle &&
        this.featureFlags.classCheckInEnabled()
      ) {
        this.attendanceService.requestUserLocation();
      }
    });
  }

  private unsubIndex: (() => void) | null = null;

  ngOnInit(): void {
    this.pwaManifest.setCheckInManifest();
    this.startIndexWatcher();
  }

  ngOnDestroy(): void {
    if (this.unsubIndex) {
      this.unsubIndex();
      this.unsubIndex = null;
    }
    this.pwaManifest.resetToDefaultManifest();
  }

  protected setActiveTab(tab: ClassCheckInTab): void {
    this.explicitTab.set(tab);
    this.routingService.signals[Views.ClassCheckIn].urlParams.tab.set(tab);
  }

  private startIndexWatcher(): void {
    if (this.unsubIndex) {
      this.unsubIndex();
      this.unsubIndex = null;
    }
    this.indexLoading.set(true);
    this.indexError.set(null);
    this.unsubIndex = this.attendanceService.watchIndexedClassesWindow({
      lookbackHours: 6,
      lookaheadDays: 7,
      onData: (entries) => {
        this.indexedClasses.set(entries);
        this.indexLoading.set(false);
        this.indexError.set(null);
      },
      onError: (err) => {
        const msg = err instanceof Error ? err.message : 'Could not load class schedule index.';
        this.indexError.set(msg);
        this.indexLoading.set(false);
      },
    });
  }

  protected async refreshLocation(): Promise<void> {
    await this.attendanceService.requestUserLocation();
  }

  protected isCheckedIn(entry: ClassIndexEntry): boolean {
    const key = this.attendanceService.classLookupKey(
      entry.ownerType,
      entry.ownerId,
      entry.calendarEventId,
    );
    return this.attendanceService.activeCheckInByClassKey().has(key);
  }

  protected async quickCheckIn(
    entry: ClassIndexEntry,
    method: ClassCheckInMethod,
  ): Promise<void> {
    if (!this.isSignedIn()) {
      this.routingService.navigateTo(
        this.attendanceService.classCheckInPath(
          entry.ownerType,
          entry.ownerId,
          entry.calendarEventId,
        ),
      );
      return;
    }

    const key = this.attendanceService.classLookupKey(
      entry.ownerType,
      entry.ownerId,
      entry.calendarEventId,
    );
    this.busyClassKey.set(key);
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
        method,
      });
      this.actionSuccess.set(
        res.alreadyCheckedIn
          ? `Already checked in to "${entry.summary}".`
          : `Checked in to "${entry.summary}"!`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Check-in failed. Please try again.';
      this.actionError.set(msg);
    } finally {
      this.busyClassKey.set(null);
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

  protected async addSchoolFavorite(school: School | null): Promise<void> {
    if (!school || !school.schoolClassGoogleCalendarId) return;
    await this.attendanceService.addFavorite({
      ownerType: ClassCalendarOwnerType.School,
      ownerId: school.schoolId || school.docId,
      ownerDocId: school.docId,
      ownerName: school.schoolName || school.schoolId,
      calendarId: extractGoogleCalendarId(school.schoolClassGoogleCalendarId),
    });
    this.schoolPickerReset.set('');
    this.actionSuccess.set(`Added "${school.schoolName}" to your check-in favorites.`);
  }

  protected async addInstructorFavorite(instructor: InstructorPublicData | null): Promise<void> {
    if (!instructor || !instructor.publicClassGoogleCalendarId) return;
    await this.attendanceService.addFavorite({
      ownerType: ClassCalendarOwnerType.Instructor,
      ownerId: instructor.instructorId || instructor.docId,
      ownerDocId: instructor.docId,
      ownerName: instructor.name || instructor.instructorId,
      calendarId: extractGoogleCalendarId(instructor.publicClassGoogleCalendarId),
    });
    this.instructorPickerReset.set('');
    this.actionSuccess.set(`Added "${instructor.name}" to your check-in favorites.`);
  }

  protected async removeFavorite(fav: CheckInFavorite): Promise<void> {
    await this.attendanceService.removeFavorite(fav.key);
    this.actionSuccess.set(`Removed "${fav.ownerName}" from favorites.`);
  }

  protected async toggleGeolocation(event: Event): Promise<void> {
    const checked = (event.target as HTMLInputElement).checked;
    await this.attendanceService.setUseGeolocation(checked);
    if (checked) {
      await this.attendanceService.requestUserLocation();
    }
  }

  protected async installPwa(): Promise<void> {
    await this.pwaManifest.promptInstall();
  }

  protected loginHref(): string {
    return this.routingService.hrefForView(Views.Login, { returnUrl: '/check-in' });
  }

  protected googleMapsUrl(location: string): string {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(location)}`;
  }

  protected classKey(entry: ClassIndexEntry): string {
    return this.attendanceService.classLookupKey(
      entry.ownerType,
      entry.ownerId,
      entry.calendarEventId,
    );
  }
}
