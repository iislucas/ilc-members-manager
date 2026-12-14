/* school-view.ts
 *
 * Public page showing a single school's profile: cover image, profile picture /
 * logo, name, location, contact details, a markdown description, and the
 * school's owner and managers (linking to their instructor profile pages).
 *
 * The school is identified by the human-readable `schoolId` from the route.
 * Profile data comes from the public /schools collection (loaded by
 * DataManagerService, with a direct Firestore fallback for deep links).
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  OnInit,
  output,
  signal,
  untracked,
} from '@angular/core';
import { IlcEvent } from '../../../functions/src/data-model/events';
import { InstructorPublicData } from '../../../functions/src/data-model/members';
import { School, firestoreDocToSchool } from '../../../functions/src/data-model/schools';
import { extractGoogleCalendarId } from '../../../functions/src/calendar.types';
import { collection, getDocs, getFirestore, query, where, limit } from 'firebase/firestore';
import { FIREBASE_APP, AppPathPatterns, Views } from '../app.config';
import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService } from '../firebase-state.service';
import { FeatureFlagsService } from '../feature-flags.service';
import { RoutingService } from '../routing.service';
import { IconComponent } from '../icons/icon.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import { MarkdownViewer } from '../markdown-editor/markdown-viewer';
import { EventItemComponent } from '../events-calendar/event-item/event-item';

@Component({
  selector: 'app-school-view',
  standalone: true,
  imports: [
    IconComponent,
    SpinnerComponent,
    MarkdownViewer,
    EventItemComponent,
  ],
  templateUrl: './school-view.html',
  styleUrl: './school-view.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'closeMenu()',
  },
})
export class SchoolViewComponent implements OnInit {
  private dataService = inject(DataManagerService);
  private firebaseState = inject(FirebaseStateService);
  protected featureFlags = inject(FeatureFlagsService);
  private firebaseApp = inject(FIREBASE_APP);
  private db = getFirestore(this.firebaseApp);
  routingService = inject(RoutingService<AppPathPatterns>);

  // Human-readable school ID from the route.
  schoolId = input.required<string>();
  titleLoaded = output<string>();

  school = signal<School | null>(null);
  isLoading = signal(true);
  errorMessage = signal<string | null>(null);

  // Mirror live collection updates into the viewed school signal automatically.
  private _syncLiveSchool = effect(() => {
    const id = this.schoolId();
    if (!id) return;
    const live = this.dataService.schools?.get?.(id);
    if (live) {
      this.school.set(live);
    }
  });

  // Subscribe to single-doc server updates for the open school profile.
  private watchedSchoolDocId = computed(() => this.school()?.docId || '');
  private _watchSchoolDoc = effect((onCleanup) => {
    const docId = this.watchedSchoolDocId();
    if (!docId || typeof this.dataService.watchSchool !== 'function') {
      return;
    }
    const unsub = this.dataService.watchSchool(docId, (live) => {
      if (live) {
        const prevTitle = untracked(() => this.school()?.schoolName);
        this.school.set(live);
        if (live.schoolName && live.schoolName !== prevTitle) {
          this.titleLoaded.emit(live.schoolName || live.schoolId || 'School');
        }
      }
    });
    onCleanup(() => unsub());
  });

  upcomingEvents = signal<IlcEvent[]>([]);
  pastEvents = signal<IlcEvent[]>([]);
  pastEventsTotal = signal(0);
  eventsLoading = signal(false);

  menuOpen = signal(false);

  // Whether the signed-in user is an admin or owns/manages this school.
  private canManageSchool = computed<boolean>(() => {
    const user = this.firebaseState.user();
    const s = this.school();
    if (!user || !s) return false;

    const insId = user.member.instructorId;
    const memberDocId = user.member.docId;
    const profileDocIds = user.memberProfiles.map((p) => p.docId);
    const managed = user.schoolsManaged;

    const isOwnerOrManager =
      (!!insId &&
        (s.ownerInstructorId === insId ||
          s.managerInstructorIds.includes(insId))) ||
      (!!s.ownerMemberDocId &&
        (memberDocId === s.ownerMemberDocId ||
          profileDocIds.includes(s.ownerMemberDocId))) ||
      (!!s.docId && managed.includes(s.docId)) ||
      (!!s.schoolId && managed.includes(s.schoolId));

    return user.isAdmin || isOwnerOrManager;
  });

  // Edit route for the school when the signed-in user is an admin or owns/manages it.
  editSchoolHref = computed<string | null>(() => {
    const user = this.firebaseState.user();
    const s = this.school();
    if (!user || !s || !this.canManageSchool()) return null;

    const targetId = s.schoolId || s.docId;
    if (!targetId) return null;

    const view = user.isAdmin ? Views.ManageSchoolEdit : Views.MySchoolEdit;
    return this.routingService.hrefForView(view, { schoolId: targetId });
  });

  // Students route for the school when the signed-in user is an admin or owns/manages it.
  schoolStudentsHref = computed<string | null>(() => {
    const s = this.school();
    if (!s || !s.schoolId || !this.canManageSchool()) return null;

    return this.routingService.hrefForView(Views.SchoolMembers, {
      schoolId: s.schoolId,
    });
  });

  // Dedicated QR Codes route for school owners/managers when check-in is opted in for this school.
  schoolQrCodesHref = computed<string | null>(() => {
    const s = this.school();
    if (
      !s ||
      !s.schoolId ||
      s.classCheckInEnabled !== true ||
      !extractGoogleCalendarId(s.schoolClassGoogleCalendarId || '') ||
      !this.canManageSchool() ||
      !this.featureFlags.classCheckInAvailable()
    ) {
      return null;
    }
    return this.routingService.hrefForView(Views.SchoolQrCodes, {
      schoolId: s.schoolId,
    });
  });

  // Attendance & Balances route for school owners/managers when check-in is opted in for this school.
  schoolAttendanceHref = computed<string | null>(() => {
    const s = this.school();
    if (
      !s ||
      !s.schoolId ||
      s.classCheckInEnabled !== true ||
      !extractGoogleCalendarId(s.schoolClassGoogleCalendarId || '') ||
      !this.canManageSchool() ||
      !this.featureFlags.classCheckInAvailable()
    ) {
      return null;
    }
    return this.routingService.hrefForView(Views.SchoolAttendance, {
      schoolId: s.schoolId,
    });
  });

  // Check-in settings route for school owners/managers when check-in is opted in for this school.
  schoolCheckInSettingsHref = computed<string | null>(() => {
    const s = this.school();
    if (
      !s ||
      !s.schoolId ||
      s.classCheckInEnabled !== true ||
      !extractGoogleCalendarId(s.schoolClassGoogleCalendarId || '') ||
      !this.canManageSchool() ||
      !this.featureFlags.classCheckInAvailable()
    ) {
      return null;
    }
    return this.routingService.hrefForView(
      Views.SchoolAttendance,
      { schoolId: s.schoolId },
      { tab: 'settings' },
    );
  });

  toggleMenu() {
    this.menuOpen.update((v) => !v);
  }

  closeMenu() {
    if (this.menuOpen()) {
      this.menuOpen.set(false);
    }
  }


  // Link to the school's public class calendar, when configured.
  classCalendarHref = computed(() => {
    const s = this.school();
    if (!s || !extractGoogleCalendarId(s.schoolClassGoogleCalendarId || '') || !s.schoolId) {
      return '';
    }
    return `/calendar/school/${encodeURIComponent(s.schoolId)}`;
  });

  // Link to the school's class check-in page when check-in is opted in and a calendar is configured.
  classCheckInHref = computed(() => {
    const s = this.school();
    if (
      !s ||
      s.classCheckInEnabled !== true ||
      !extractGoogleCalendarId(s.schoolClassGoogleCalendarId || '') ||
      !s.schoolId ||
      !this.featureFlags.classCheckInAvailable()
    ) {
      return '';
    }
    return `/check-in/school/${encodeURIComponent(s.schoolId)}`;
  });

  // Link to the events search page, pre-filtered to this school.
  allEventsHref = computed(() => {
    const s = this.school();
    if (!s) return '';
    return `/events?schoolId=${encodeURIComponent(s.schoolId)}`;
  });

  eventHref(ev: IlcEvent): string {
    return this.routingService.hrefForView(Views.EventView, { eventId: ev.docId });
  }

  // The school's owner, resolved to their public instructor data (if available).
  owner = computed<InstructorPublicData | null>(() => {
    const s = this.school();
    if (!s || !s.ownerInstructorId) return null;
    return this.dataService.instructors.get(s.ownerInstructorId) ?? null;
  });

  // The school's managers, resolved to their public instructor data. Excludes
  // the owner (who is implicitly also a manager).
  managers = computed(() => {
    const s = this.school();
    if (!s) return [];
    return s.managerInstructorIds
      .filter((id) => id && id !== s.ownerInstructorId)
      .map((id) => ({
        instructorId: id,
        instructor: this.dataService.instructors.get(id) ?? null,
      }));
  });

  // A short location summary line (city, county/state, country).
  locationLine = computed(() => {
    const s = this.school();
    if (!s) return '';
    return [s.schoolCity, s.schoolCountyOrState, s.schoolCountry]
      .filter((p) => !!p)
      .join(', ');
  });

  mapsUrl = computed(() => {
    const line = this.locationLine();
    if (!line) return '';
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(line)}`;
  });

  ensureUrl(url: string): string {
    if (!url) return '';
    return url.startsWith('http') ? url : 'https://' + url;
  }

  stripUrlPrefix(url: string): string {
    return url.replace(/^https?:\/\//, '');
  }

  instructorHref(instructorId: string): string {
    return this.routingService.hrefForView(Views.InstructorView, { instructorId });
  }

  ngOnInit() {
    window.scrollTo(0, 0);
    this.loadSchool();
  }

  private async loadSchool() {
    this.isLoading.set(true);
    this.errorMessage.set(null);
    const id = this.schoolId();
    try {
      let school = this.dataService.schools.get(id) ?? null;
      if (!school) {
        // Fallback: direct query for deep links before the public set loads.
        const q = query(
          collection(this.db, 'schools'),
          where('schoolId', '==', id),
          limit(1),
        );
        const snap = await getDocs(q);
        if (!snap.empty) {
          school = firestoreDocToSchool(snap.docs[0]);
        }
      }

      if (school) {
        this.school.set(school);
        this.titleLoaded.emit(school.schoolName || school.schoolId || 'School');
        this.loadEvents(school);
      } else {
        this.errorMessage.set('School not found.');
        this.titleLoaded.emit('School Not Found');
      }
    } catch (error) {
      console.error('Error loading school:', error);
      this.errorMessage.set('Failed to load school profile.');
    } finally {
      this.isLoading.set(false);
    }
  }

  private async loadEvents(school: School) {
    if (!school.schoolId) return;
    this.eventsLoading.set(true);
    try {
      const { upcoming, past, pastTotal } = await this.dataService.getEventsForSchool(
        school.schoolId,
      );
      this.upcomingEvents.set(upcoming);
      this.pastEvents.set(past);
      this.pastEventsTotal.set(pastTotal);
    } finally {
      this.eventsLoading.set(false);
    }
  }
}
