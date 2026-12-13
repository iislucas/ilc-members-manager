/* instructor-view.ts
 *
 * Public page showing a single instructor's profile: cover image, profile
 * picture, name, level, location, contact details, a markdown self-description,
 * and the forthcoming events they are organising / managing / instructing at.
 *
 * The instructor is identified by the human-readable `instructorId` from the
 * route. Profile data comes from the public /instructors collection (loaded by
 * FindInstructorsService, with a direct Firestore fallback for deep links);
 * upcoming events are fetched on demand from DataManagerService.
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  OnInit,
  output,
  signal,
} from '@angular/core';
import { IlcEvent } from '../../../functions/src/data-model/events';
import { masterLevelLabel } from '../../../functions/src/data-model/curriculum';
import { InstructorPublicData, firestoreDocToInstructorPublicData } from '../../../functions/src/data-model/members';
import { School } from '../../../functions/src/data-model/schools';
import { extractGoogleCalendarId } from '../../../functions/src/calendar.types';
import { findLinkedSchoolForInstructorCalendar } from '../../../functions/src/data-model/class-attendance';
import { collection, getDocs, getFirestore, query, where, limit } from 'firebase/firestore';
import { FIREBASE_APP, AppPathPatterns, Views } from '../app.config';
import { FindInstructorsService } from '../find-instructors.service';
import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService } from '../firebase-state.service';
import { FeatureFlagsService } from '../feature-flags.service';
import { RoutingService } from '../routing.service';
import { IconComponent } from '../icons/icon.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import { MarkdownViewer } from '../markdown-editor/markdown-viewer';
import { EventItemComponent } from '../events-calendar/event-item/event-item';

@Component({
  selector: 'app-instructor-view',
  standalone: true,
  imports: [
    IconComponent,
    SpinnerComponent,
    MarkdownViewer,
    EventItemComponent,
  ],
  templateUrl: './instructor-view.html',
  styleUrl: './instructor-view.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'closeMenu()',
  },
})
export class InstructorViewComponent implements OnInit {
  private findInstructorsService = inject(FindInstructorsService);
  private dataService = inject(DataManagerService);
  private firebaseState = inject(FirebaseStateService);
  protected featureFlags = inject(FeatureFlagsService);
  private firebaseApp = inject(FIREBASE_APP);
  private db = getFirestore(this.firebaseApp);
  routingService = inject(RoutingService<AppPathPatterns>);

  // Human-readable instructor ID from the route.
  instructorId = input.required<string>();
  titleLoaded = output<string>();
  masterLevelLabel = masterLevelLabel;

  private directLoadedInstructor = signal<InstructorPublicData | null>(null);
  instructor = computed<InstructorPublicData | null>(() => {
    const rawId = this.instructorId();
    const id = rawId ? rawId.trim().toUpperCase() : '';
    return (
      (id ? this.findInstructorsService.instructors.get(id) : null) ??
      (rawId ? this.findInstructorsService.instructors.get(rawId) : null) ??
      this.directLoadedInstructor()
    );
  });
  isLoading = signal(true);
  errorMessage = signal<string | null>(null);

  upcomingEvents = signal<IlcEvent[]>([]);
  eventsLoading = signal(false);

  schools = signal<School[]>([]);
  schoolsLoading = signal(false);

  menuOpen = signal(false);

  // Edit route for the instructor profile when the signed-in user is this instructor or an admin.
  editInstructorHref = computed<string | null>(() => {
    const user = this.firebaseState.user();
    const i = this.instructor();
    if (!user || !i) return null;

    const isOwnInstructorProfile =
      (!!i.docId && user.member.docId === i.docId) ||
      (!!i.instructorId && user.member.instructorId === i.instructorId);

    if (isOwnInstructorProfile) {
      return this.routingService.hrefForView(Views.MyProfile, {});
    }

    if (user.isAdmin) {
      const memberId = i.memberId || i.docId;
      if (!memberId) return null;
      return this.routingService.hrefForView(Views.ManageMemberView, {
        memberId,
      });
    }

    return null;
  });

  // Associated/managed school sharing the same class calendar ID (unless instructor opted to keep separate).
  linkedSchoolForCalendar = computed<School | null>(() => {
    const i = this.instructor();
    if (!i) return null;
    const schools = this.dataService.schools?.entries?.() ?? [];
    return findLinkedSchoolForInstructorCalendar(i, schools);
  });

  // Public class calendar route (redirects to shared school calendar when linked).
  classCalendarHref = computed<string>(() => {
    const i = this.instructor();
    if (!i || !extractGoogleCalendarId(i.publicClassGoogleCalendarId || '')) return '';
    const linked = this.linkedSchoolForCalendar();
    if (linked?.schoolId) {
      return `/calendar/school/${encodeURIComponent(linked.schoolId)}`;
    }
    if (!i.instructorId) return '';
    return `/calendar/instructor/${encodeURIComponent(i.instructorId)}`;
  });

  // Dedicated QR Codes route for this instructor (or linked school) when check-in is opted in.
  instructorQrCodesHref = computed<string | null>(() => {
    const user = this.firebaseState.user();
    const i = this.instructor();
    if (!user || !i || !this.featureFlags.classCheckInAvailable()) return null;

    const linked = this.linkedSchoolForCalendar();
    if (linked?.schoolId && linked.classCheckInEnabled === true) {
      const managesSchool =
        user.isAdmin ||
        user.schoolsManaged.includes(linked.docId) ||
        user.schoolsManaged.includes(linked.schoolId) ||
        (!!linked.ownerMemberDocId && user.member.docId === linked.ownerMemberDocId) ||
        (!!user.member.instructorId &&
          (linked.ownerInstructorId === user.member.instructorId ||
            (linked.managerInstructorIds || []).includes(user.member.instructorId)));
      if (!managesSchool) return null;
      return this.routingService.hrefForView(Views.SchoolQrCodes, {
        schoolId: linked.schoolId,
      });
    }

    if (
      !i.instructorId ||
      i.classCheckInEnabled !== true ||
      !extractGoogleCalendarId(i.publicClassGoogleCalendarId || '')
    ) {
      return null;
    }
    const isOwnInstructorProfile =
      (!!i.docId && user.member.docId === i.docId) ||
      (!!i.instructorId && user.member.instructorId === i.instructorId);
    if (!isOwnInstructorProfile && !user.isAdmin) return null;
    return this.routingService.hrefForView(Views.InstructorQrCodes, {
      instructorId: i.instructorId,
    });
  });

  // Attendance & Balances management route for this instructor (or linked school) when check-in is opted in.
  instructorAttendanceHref = computed<string | null>(() => {
    const user = this.firebaseState.user();
    const i = this.instructor();
    if (!user || !i || !this.featureFlags.classCheckInAvailable()) return null;

    const linked = this.linkedSchoolForCalendar();
    if (linked?.schoolId && linked.classCheckInEnabled === true) {
      const managesSchool =
        user.isAdmin ||
        user.schoolsManaged.includes(linked.docId) ||
        user.schoolsManaged.includes(linked.schoolId) ||
        (!!linked.ownerMemberDocId && user.member.docId === linked.ownerMemberDocId) ||
        (!!user.member.instructorId &&
          (linked.ownerInstructorId === user.member.instructorId ||
            (linked.managerInstructorIds || []).includes(user.member.instructorId)));
      if (!managesSchool) return null;
      return this.routingService.hrefForView(Views.SchoolAttendance, {
        schoolId: linked.schoolId,
      });
    }

    if (
      !i.instructorId ||
      i.classCheckInEnabled !== true ||
      !extractGoogleCalendarId(i.publicClassGoogleCalendarId || '')
    ) {
      return null;
    }
    const isOwnInstructorProfile =
      (!!i.docId && user.member.docId === i.docId) ||
      (!!i.instructorId && user.member.instructorId === i.instructorId);
    if (!isOwnInstructorProfile && !user.isAdmin) return null;
    return this.routingService.hrefForView(Views.InstructorAttendance, {
      instructorId: i.instructorId,
    });
  });

  // Check-in settings route for this instructor (or linked school) when check-in is opted in.
  instructorCheckInSettingsHref = computed<string | null>(() => {
    const user = this.firebaseState.user();
    const i = this.instructor();
    if (!user || !i || !this.featureFlags.classCheckInAvailable()) return null;

    const linked = this.linkedSchoolForCalendar();
    if (linked?.schoolId && linked.classCheckInEnabled === true) {
      const managesSchool =
        user.isAdmin ||
        user.schoolsManaged.includes(linked.docId) ||
        user.schoolsManaged.includes(linked.schoolId) ||
        (!!linked.ownerMemberDocId && user.member.docId === linked.ownerMemberDocId) ||
        (!!user.member.instructorId &&
          (linked.ownerInstructorId === user.member.instructorId ||
            (linked.managerInstructorIds || []).includes(user.member.instructorId)));
      if (!managesSchool) return null;
      return this.routingService.hrefForView(
        Views.SchoolAttendance,
        { schoolId: linked.schoolId },
        { tab: 'settings' },
      );
    }

    if (
      !i.instructorId ||
      i.classCheckInEnabled !== true ||
      !extractGoogleCalendarId(i.publicClassGoogleCalendarId || '')
    ) {
      return null;
    }
    const isOwnInstructorProfile =
      (!!i.docId && user.member.docId === i.docId) ||
      (!!i.instructorId && user.member.instructorId === i.instructorId);
    if (!isOwnInstructorProfile && !user.isAdmin) return null;
    return this.routingService.hrefForView(
      Views.InstructorAttendance,
      { instructorId: i.instructorId },
      { tab: 'settings' },
    );
  });

  // Link to the class check-in page (redirects to linked school when sharing a calendar ID).
  classCheckInHref = computed(() => {
    const i = this.instructor();
    if (!i || !this.featureFlags.classCheckInAvailable()) return '';

    const linked = this.linkedSchoolForCalendar();
    if (linked?.schoolId && linked.classCheckInEnabled === true) {
      return `/check-in/school/${encodeURIComponent(linked.schoolId)}`;
    }

    if (
      i.classCheckInEnabled !== true ||
      !extractGoogleCalendarId(i.publicClassGoogleCalendarId || '') ||
      !i.instructorId
    ) {
      return '';
    }
    return `/check-in/instructor/${encodeURIComponent(i.instructorId)}`;
  });

  toggleMenu() {
    this.menuOpen.update((v) => !v);
  }

  closeMenu() {
    if (this.menuOpen()) {
      this.menuOpen.set(false);
    }
  }


  // Link to the events search page, pre-filtered to this instructor.
  allEventsHref = computed(() => {
    const i = this.instructor();
    if (!i) return '';
    return `/events?instructorId=${encodeURIComponent(i.instructorId)}`;
  });

  // A short location summary line (region/city, county/state, country).
  locationLine = computed(() => {
    const i = this.instructor();
    if (!i) return '';
    return [i.publicRegionOrCity, i.publicCountyOrState, i.country]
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

  eventHref(ev: IlcEvent): string {
    return this.routingService.hrefForView(Views.EventView, { eventId: ev.docId });
  }

  ngOnInit() {
    window.scrollTo(0, 0);
    this.loadInstructor();
    void this.findInstructorsService.updateInstructorsSync();
  }

  private async loadInstructor() {
    this.isLoading.set(true);
    this.errorMessage.set(null);
    const rawId = this.instructorId();
    const id = rawId ? rawId.trim().toUpperCase() : '';
    try {
      let instructor = this.instructor();
      if (!instructor && id) {
        // Direct query for deep links before the public set finishes initial sync.
        const q = query(
          collection(this.db, 'instructors'),
          where('instructorId', '==', id),
          limit(1),
        );
        const snap = await getDocs(q);
        if (!snap.empty) {
          instructor = firestoreDocToInstructorPublicData(snap.docs[0]);
          this.directLoadedInstructor.set(instructor);
        }
      }

      if (instructor) {
        this.titleLoaded.emit(instructor.name);
        this.loadUpcomingEvents(instructor);
        this.loadSchools(instructor);
      } else {
        this.errorMessage.set('Instructor not found.');
        this.titleLoaded.emit('Instructor Not Found');
      }
    } catch (error) {
      console.error('Error loading instructor:', error);
      this.errorMessage.set('Failed to load instructor profile.');
    } finally {
      this.isLoading.set(false);
    }
  }

  private async loadUpcomingEvents(instructor: InstructorPublicData) {
    this.eventsLoading.set(true);
    try {
      const events = await this.dataService.getUpcomingEventsForInstructor(
        instructor.instructorId,
        instructor.docId,
      );
      this.upcomingEvents.set(events);
    } finally {
      this.eventsLoading.set(false);
    }
  }

  private async loadSchools(instructor: InstructorPublicData) {
    if (!instructor.instructorId) return;
    this.schoolsLoading.set(true);
    try {
      const schools = await this.dataService.getSchoolsForInstructor(instructor.instructorId);
      this.schools.set(schools);
    } finally {
      this.schoolsLoading.set(false);
    }
  }

  // A short location summary line for a school.
  schoolLocation(school: School): string {
    return [school.schoolCity, school.schoolCountyOrState, school.schoolCountry]
      .filter((p) => !!p)
      .join(', ');
  }

  schoolHref(school: School): string {
    return this.routingService.hrefForView(Views.SchoolView, { schoolId: school.schoolId });
  }
}
