/* class-specific-check-in.ts
 *
 * Class-specific Check-In page:
 *   - /check-in/school/:schoolId/class/:eventId
 *   - /check-in/instructor/:instructorId/class/:eventId
 *
 * Target of class-specific QR codes and linked from every class row on the
 * Calendar Check-In page and Check-In Now tab. Supports inline sign-in for
 * signed-out visitors, multi-profile member selection, 1-tap check-in, and undo.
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
import { FormsModule } from '@angular/forms';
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
  CalendarOwnerMetadata,
  ClassAttendanceService,
} from '../class-attendance.service';
import { PwaManifestService } from '../pwa-manifest.service';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { InlineAuthComponent } from '../../inline-auth/inline-auth.component';
import { FirestoreCollection } from '../../../../functions/src/data-model/collections';
import { firestoreDocToSchool, School } from '../../../../functions/src/data-model/schools';
import {
  firestoreDocToInstructorPublicData,
  InstructorPublicData,
} from '../../../../functions/src/data-model/members';
import { extractGoogleCalendarId } from '../../../../functions/src/calendar.types';
import {
  buildFavoriteKey,
  ClassCalendarOwnerType,
  ClassCheckIn,
  ClassCheckInMethod,
  ClassCheckInStatus,
  ClassIndexEntry,
  ClassTimeProximity,
  describeClassTimeProximity,
  findLinkedSchoolForInstructorCalendar,
  isTooEarlyForCheckIn,
  MAX_EARLY_CHECKIN_MS,
} from '../../../../functions/src/data-model/class-attendance';

@Component({
  selector: 'app-class-specific-check-in',
  standalone: true,
  imports: [DatePipe, FormsModule, IconComponent, SpinnerComponent, InlineAuthComponent],
  templateUrl: './class-specific-check-in.html',
  styleUrl: './class-specific-check-in.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ClassSpecificCheckInComponent implements OnDestroy {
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
  eventId = input.required<string>();
  titleLoaded = output<string>();

  protected readonly Views = Views;
  protected readonly ClassCalendarOwnerType = ClassCalendarOwnerType;
  protected readonly ClassTimeProximity = ClassTimeProximity;
  protected readonly ClassCheckInStatus = ClassCheckInStatus;

  protected readonly user = this.firebaseState.user;
  protected readonly isSignedIn = computed(() => Boolean(this.user()));
  protected readonly isCheckInEnabled = computed(() =>
    typeof this.featureFlags.classCheckInAvailable === 'function'
      ? this.featureFlags.classCheckInAvailable()
      : this.featureFlags.classCheckInEnabled(),
  );

  protected readonly ownerMeta = signal<CalendarOwnerMetadata | null>(null);
  protected readonly classEntry = signal<ClassIndexEntry | null>(null);
  protected readonly loading = signal(true);
  protected readonly loadError = signal<string | null>(null);

  protected readonly selectedMemberDocId = signal('');
  protected readonly submitting = signal(false);
  protected readonly confirmUndo = signal(false);
  protected readonly actionError = signal<string | null>(null);
  protected readonly localCheckIn = signal<ClassCheckIn | null>(null);

  protected readonly memberProfiles = computed(() => {
    const u = this.user();
    if (!u) return [];
    return u.memberProfiles.length > 0 ? u.memberProfiles : u.member ? [u.member] : [];
  });

  protected readonly effectiveMemberDocId = computed(() => {
    const selected = this.selectedMemberDocId();
    const profiles = this.memberProfiles();
    if (selected && profiles.some((p) => p.docId === selected)) {
      return selected;
    }
    return profiles[0]?.docId || '';
  });

  protected readonly activeCheckIn = computed<ClassCheckIn | null>(() => {
    const local = this.localCheckIn();
    const targetMemberDocId = this.effectiveMemberDocId();
    if (
      local &&
      local.status === ClassCheckInStatus.CheckedIn &&
      local.memberDocId === targetMemberDocId
    ) {
      return local;
    }
    const entry = this.classEntry();
    if (!entry) return null;
    const key = this.attendanceService.classLookupKey(
      entry.ownerType,
      entry.ownerId,
      entry.calendarEventId,
    );
    const fromStream = this.attendanceService.activeCheckInByClassKey().get(key) ?? null;
    if (fromStream && fromStream.memberDocId === targetMemberDocId) {
      return fromStream;
    }
    return null;
  });

  protected readonly timeStatus = computed(() => {
    const entry = this.classEntry();
    if (!entry || !entry.startMs) return null;
    return describeClassTimeProximity(entry.startMs, entry.endMs, Date.now());
  });

  protected readonly isTooEarly = computed(() => {
    const entry = this.classEntry();
    if (!entry || !entry.startMs) return false;
    return isTooEarlyForCheckIn(entry.startMs);
  });

  protected readonly checkInOpensAt = computed<Date | null>(() => {
    const entry = this.classEntry();
    if (!entry || !entry.startMs) return null;
    return new Date(entry.startMs - MAX_EARLY_CHECKIN_MS);
  });

  protected readonly isFavorited = computed(() => {
    const meta = this.ownerMeta();
    if (!meta) return false;
    return this.attendanceService.isFavorite(meta.ownerType, meta.ownerId);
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

  private unsubOccurrence: (() => void) | null = null;
  private loadSeq = 0;

  constructor() {
    effect(() => {
      const type = this.ownerType();
      const id = this.ownerId();
      const evId = this.eventId();
      if (!id || !evId) return;
      untracked(() => this.loadClass(type, id, evId));
    });
  }

  ngOnDestroy(): void {
    this.stopOccurrenceWatcher();
    this.pwaManifest.resetToDefaultManifest();
  }

  private stopOccurrenceWatcher(): void {
    if (this.unsubOccurrence) {
      this.unsubOccurrence();
      this.unsubOccurrence = null;
    }
  }

  private async loadClass(
    ownerType: ClassCalendarOwnerType,
    rawOwnerId: string,
    rawEventId: string,
  ): Promise<void> {
    const seq = ++this.loadSeq;
    this.stopOccurrenceWatcher();
    this.loading.set(true);
    this.loadError.set(null);
    this.localCheckIn.set(null);

    try {
      const meta = await this.resolveOwner(ownerType, rawOwnerId);
      if (seq !== this.loadSeq) return;
      if (!meta) {
        this.loadError.set('School or instructor not found.');
        this.loading.set(false);
        return;
      }
      this.ownerMeta.set(meta);
      this.pwaManifest.setCheckInManifest({
        ownerType: meta.ownerType,
        ownerId: meta.ownerId,
        ownerName: meta.ownerName,
      });

      if (!meta.calendarId) {
        this.loadError.set(`No class calendar is configured for ${meta.ownerName}.`);
        this.loading.set(false);
        return;
      }

      if (meta.classCheckInEnabled !== true) {
        this.loadError.set(`Class check-in is not enabled for ${meta.ownerName}.`);
        this.loading.set(false);
        return;
      }

      const trimmedEventId = rawEventId.trim();
      let fallbackAttempted = false;
      this.unsubOccurrence = this.attendanceService.watchSingleClassOccurrence(
        meta.ownerType,
        meta.ownerId,
        trimmedEventId,
        {
          onData: (occurrence, watchMeta) => {
            if (seq !== this.loadSeq) return;
            if (occurrence) {
              this.classEntry.set(occurrence);
              this.loadError.set(null);
              this.loading.set(false);
              this.titleLoaded.emit(`${occurrence.summary} – Check-In`);
              return;
            }
            if (watchMeta.fromCache) {
              return;
            }
            if (!fallbackAttempted && typeof this.attendanceService.loadLiveCalendarClasses === 'function') {
              fallbackAttempted = true;
              void this.attendanceService
                .loadLiveCalendarClasses(meta, {
                  lookbackHours: 30 * 24,
                  lookaheadDays: 90,
                  maxResults: 100,
                })
                .then((live) => {
                  if (seq !== this.loadSeq) return;
                  const found = live.find((entry) => entry.calendarEventId === trimmedEventId) ?? null;
                  if (!found) {
                    this.loadError.set(
                      'This class could not be found on the calendar. It may have been cancelled or rescheduled.',
                    );
                  } else {
                    this.classEntry.set(found);
                    this.loadError.set(null);
                    this.titleLoaded.emit(`${found.summary} – Check-In`);
                  }
                  this.loading.set(false);
                })
                .catch((err) => {
                  if (seq !== this.loadSeq) return;
                  this.loadError.set(
                    err instanceof Error ? err.message : 'Failed to load class details.',
                  );
                  this.loading.set(false);
                });
              return;
            }
            this.loadError.set(
              'This class could not be found on the calendar. It may have been cancelled or rescheduled.',
            );
            this.loading.set(false);
          },
          onError: (err) => {
            if (seq !== this.loadSeq) return;
            this.loadError.set(
              err instanceof Error ? err.message : 'Failed to load class details.',
            );
            this.loading.set(false);
          },
        },
      );
    } catch (err) {
      if (seq !== this.loadSeq) return;
      const msg = err instanceof Error ? err.message : 'Failed to load class details.';
      this.loadError.set(msg);
      this.loading.set(false);
    }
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
        if (!snap.empty) school = firestoreDocToSchool(snap.docs[0]);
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
      if (!snap.empty) instructor = firestoreDocToInstructorPublicData(snap.docs[0]);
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
        const evId = this.eventId().trim();
        if (evId && typeof this.routingService?.navigateTo === 'function') {
          this.routingService.navigateTo(
            `/check-in/school/${encodeURIComponent(linkedSchool.schoolId)}/class/${encodeURIComponent(evId)}`,
            { replaceState: true },
          );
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

  protected async performCheckIn(): Promise<void> {
    const entry = this.classEntry();
    if (!entry || !this.isSignedIn()) return;
    this.submitting.set(true);
    this.actionError.set(null);
    try {
      const res = await this.attendanceService.checkIn({
        ownerType: entry.ownerType,
        ownerId: entry.ownerId,
        calendarEventId: entry.calendarEventId,
        classSummary: entry.summary,
        classStartTime: entry.startTime,
        classEndTime: entry.endTime,
        classLocation: entry.location,
        method: ClassCheckInMethod.ClassQr,
        memberDocId: this.effectiveMemberDocId() || undefined,
      });
      this.localCheckIn.set(res.checkIn);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Check-in failed. Please try again.';
      this.actionError.set(msg);
    } finally {
      this.submitting.set(false);
    }
  }

  protected async undoCheckIn(): Promise<void> {
    const ci = this.activeCheckIn();
    if (!ci) return;
    this.confirmUndo.set(false);
    this.submitting.set(true);
    this.actionError.set(null);
    try {
      await this.attendanceService.cancelCheckIn(ci.docId);
      this.localCheckIn.set({ ...ci, status: ClassCheckInStatus.Cancelled });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not cancel check-in.';
      this.actionError.set(msg);
    } finally {
      this.submitting.set(false);
    }
  }

  protected async toggleFavorite(): Promise<void> {
    const meta = this.ownerMeta();
    if (!meta || !meta.calendarId) return;
    const key = buildFavoriteKey(meta.ownerType, meta.ownerId);
    if (this.isFavorited()) {
      await this.attendanceService.removeFavorite(key);
    } else {
      await this.attendanceService.addFavorite({
        ownerType: meta.ownerType,
        ownerId: meta.ownerId,
        ownerDocId: meta.ownerDocId,
        ownerName: meta.ownerName,
        calendarId: meta.calendarId,
      });
    }
  }

  protected loginHref(): string {
    const returnUrl = this.attendanceService.classCheckInPath(
      this.ownerType(),
      this.ownerId(),
      this.eventId(),
    );
    return this.routingService.hrefForView(Views.Login, { returnUrl });
  }

  protected rosterHref(): string {
    const meta = this.ownerMeta();
    const entry = this.classEntry();
    if (!meta) return '';
    const base = this.attendanceService.attendanceAdminPath(meta.ownerType, meta.ownerId);
    if (!entry) return base;
    return `${base}?tab=roster&eventId=${encodeURIComponent(entry.calendarEventId)}`;
  }

  protected googleMapsUrl(location: string): string {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(location)}`;
  }
}
