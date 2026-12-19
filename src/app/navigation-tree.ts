/*
NavigationTreeService: the single source of truth for "where am I, and what is
above me?".

The app is a tree: every page has at most one parent page, and the URL path
mirrors that shape (`/events/:id/edit` sits under `/events/:id`, which sits
under `/events`). Two things have to agree with that tree:

  - the breadcrumbs in the header, which show the whole trail from the root, and
  - the in-page "Back to ..." link, which goes exactly one level up.

They used to be derived separately — breadcrumbs centrally in `App`, back links
hand-rolled in each page component — and drifted apart. Now both come from
`ancestors()` here: the breadcrumb trail is the ancestors plus the current page,
and the back link is simply the last ancestor. They cannot disagree.

Ancestor URLs are built with the routing service, so a parent's list state
(search text, sort order, tag filter) is preserved when you go back up.
*/
import { computed, effect, inject, Injectable, signal } from '@angular/core';
import { RoutingService } from './routing.service';
import { AppPathPatterns, Views, PUBLIC_VIEWS } from './app.config';
import { DataManagerService } from './data-manager.service';
import { FirebaseStateService } from './firebase-state.service';
import { FindInstructorsService } from './find-instructors.service';
import { FeatureFlagsService } from './feature-flags.service';
import { IconName } from './icons/icon.component';
import { VideoSeries, findSeriesForVideo } from '../../functions/src/data-model/vod';

/** A single item in the breadcrumbs trail. */
export interface BreadcrumbNode {
  label: string;
  url?: string;
  shortLabel?: string;
  isLoading?: boolean;
  badgeIcon?: IconName;
  badgeTitle?: string;
}

/** One page in the tree, as linked to from a descendant. */
export interface NavNode {
  /** Shown as a breadcrumb, and after "Back to " in a back link. */
  label: string;
  /** Absolute href, with the target page's own URL params preserved. */
  url: string;
  shortLabel?: string;
  isLoading?: boolean;
  badgeIcon?: IconName;
  badgeTitle?: string;
}

@Injectable({ providedIn: 'root' })
export class NavigationTreeService {
  private routing: RoutingService<AppPathPatterns> = inject(RoutingService);
  private dataService = inject(DataManagerService);
  private firebaseState = inject(FirebaseStateService);
  private findInstructors = inject(FindInstructorsService);
  private featureFlags = inject(FeatureFlagsService, { optional: true });

  /*
  Titles that are only known once the page has fetched its record. Pages report
  them via their `titleLoaded` output; they live here because an ancestor node
  needs them too (the parent of `/events/:id/edit` is the event itself), and
  because the trailing breadcrumb shows a loading bar until they arrive.
  */
  public loadedEventTitle = signal<string | null>(null);
  public loadedOrderTitle = signal<string | null>(null);
  public loadedSchoolTitle = signal<string | null>(null);
  public loadedGradingTitle = signal<string | null>(null);
  public loadedInstructorTitle = signal<string | null>(null);
  public loadedVideoTitle = signal<string | null>(null);
  public loadedRegistrationTitle = signal<string | null>(null);
  public loadedSupportTitle = signal<string | null>(null);
  public loadedCheckInTitle = signal<string | null>(null);
  public loadedChatTitle = signal<string | null>(null);

  /** The matched route, with the two "index" routes mapped to what they render. */
  public currentView = computed(() => {
    const view = this.routing.matchedPatternId() as Views | null;
    if (view === Views.MembersArea) return Views.MembersAreaCategory;
    if (view === Views.InstructorsArea) return Views.InstructorsAreaCategory;
    if (view === Views.Articles) return Views.ArticlesCategory;
    return view;
  });

  constructor() {
    // Drop a loaded title as soon as we leave the pages that can show it, so a
    // stale name never appears in the breadcrumb of the next page.
    effect(() => {
      const view = this.currentView();
      if (!view || (!EVENT_VIEWS.has(view) && !EVENT_ANCESTOR_TITLE_VIEWS.has(view))) {
        this.loadedEventTitle.set(null);
      }
      if (view !== Views.OrderView && view !== Views.OrderRefund && view !== Views.MyOrderView) {
        this.loadedOrderTitle.set(null);
      }
      if (!view || !SCHOOL_TITLE_VIEWS.has(view)) this.loadedSchoolTitle.set(null);
      if (view !== Views.GradingView) this.loadedGradingTitle.set(null);
      if (view !== Views.InstructorView) this.loadedInstructorTitle.set(null);
      if (view !== Views.VideoView) this.loadedVideoTitle.set(null);
      if (view !== Views.EventRegistrationView) this.loadedRegistrationTitle.set(null);
      if (view !== Views.MySupportThread && view !== Views.AdminSupportThread) {
        this.loadedSupportTitle.set(null);
      }
      if (
        view !== Views.SchoolChat &&
        view !== Views.SchoolChatChannel &&
        view !== Views.SchoolChatThread
      ) {
        this.loadedChatTitle.set(null);
      }
      if (
        view !== Views.SchoolCalendarCheckIn &&
        view !== Views.InstructorCalendarCheckIn &&
        view !== Views.SchoolClassCheckIn &&
        view !== Views.InstructorClassCheckIn &&
        view !== Views.SchoolAttendance &&
        view !== Views.InstructorAttendance &&
        view !== Views.SchoolQrCodes &&
        view !== Views.InstructorQrCodes &&
        view !== Views.SchoolStudentAttendance &&
        view !== Views.InstructorStudentAttendance
      ) {
        this.loadedCheckInTitle.set(null);
      }
    });
  }

  /** Title of the page being viewed, also used as the document title. */
  public currentTitle = computed(() => {
    const view = this.currentView();
    if (view === Views.Home && !this.firebaseState.user()) {
      return 'Welcome';
    }
    return this.titleOf(view);
  });

  /**
   * The pages above the current one, root-first, excluding Home. Empty for a
   * top-level page — those are reached from the menu and have no "up" in the
   * tree above Home.
   */
  public ancestors = computed<NavNode[]>(() => this.ancestorsOf(this.currentView()));

  /**
   * The page one level up, or null at the top level. This is what a back link
   * points at.
   */
  public parent = computed<NavNode | null>(() => {
    const chain = this.ancestors();
    return chain.length > 0 ? chain[chain.length - 1] : null;
  });

  /** Whether the current view is the root page (Home of the Members Portal). */
  public isHome = computed(
    () => this.currentView() === Views.Home || this.currentView() === Views.Login,
  );

  /**
   * Target for the back button in the header. Returns null at the root (Home),
   * the immediate ancestor when one exists in the tree, or the app root for
   * top-level pages.
   */
  public upNode = computed<NavNode | null>(() => {
    if (this.isHome()) return null;
    return this.parent() ?? { label: 'Members Portal', url: '/' };
  });

  /** True while the current page is still fetching the record it is named after. */
  public currentTitleIsLoading = computed(() => {
    const view = this.currentView();
    if (!view) return false;
    // If not logged in and not a public page, the page component is not rendered,
    // so we cannot load dynamic titles yet. Show the fallback title without spinning.
    const isPublic = PUBLIC_VIEWS.has(view);
    const isLoggedIn = !!this.firebaseState.user();
    if (!isPublic && !isLoggedIn) {
      return false;
    }
    if (EVENT_VIEWS.has(view)) return !this.loadedEventTitle();
    if (view === Views.OrderView || view === Views.MyOrderView) return !this.loadedOrderTitle();
    if (
      view === Views.ManageSchoolEdit ||
      view === Views.MySchoolEdit ||
      view === Views.SchoolView
    ) {
      return !this.loadedSchoolTitle();
    }
    if (view === Views.InstructorView) return !this.loadedInstructorTitle();
    if (view === Views.GradingView) return !this.loadedGradingTitle();
    if (view === Views.VideoView) return !this.loadedVideoTitle();
    if (view === Views.EventRegistrationView) return !this.loadedRegistrationTitle();
    return false;
  });

  public homeTabLabel = computed(() => {
    const tab = this.routing.signals[Views.Home].urlParams.tab();
    if (tab === 'practice') return 'Train';
    if (tab === 'buy') return 'Buy';
    if (tab === 'me') return 'Me';
    if (tab === 'admin' && this.firebaseState.user()?.isAdmin) return 'Admin';
    return 'Read & Watch';
  });

  /** Full breadcrumb trail: app root, ancestors, current page. */
  public breadcrumbs = computed<BreadcrumbNode[]>(() => {
    const view = this.currentView();
    const isLoggedIn = !!this.firebaseState.user();
    const appRoot: NavNode & { shortLabel?: string } = {
      label: 'ILC Portal',
      shortLabel: 'ILC Portal',
      url: '/',
    };
    if (view === Views.Home) {
      if (!isLoggedIn) {
        return [appRoot, { label: 'Welcome' }];
      }
      return [appRoot, { label: this.currentTitle() }];
    }
    if (view === Views.Login) {
      return [appRoot, { label: 'Welcome' }];
    }
    if (!view) {
      return [
        appRoot,
        { label: 'Page Not Found', isLoading: false },
      ];
    }
    const rollout =
      view === Views.MySupport || view === Views.AdminSupportInbox
        ? this.featureFlags?.supportChatRollout() ?? null
        : view === Views.ClassCheckIn ||
            view === Views.SchoolAttendance ||
            view === Views.InstructorAttendance ||
            view === Views.SchoolQrCodes ||
            view === Views.InstructorQrCodes ||
            view === Views.SchoolStudentAttendance ||
            view === Views.InstructorStudentAttendance
          ? this.featureFlags?.classCheckInRollout() ?? null
          : null;
    return [
      appRoot,
      ...this.ancestors(),
      {
        label: this.currentTitle(),
        isLoading: this.currentTitleIsLoading(),
        ...(rollout ? { badgeIcon: rollout.icon, badgeTitle: rollout.label } : {}),
      },
    ];
  });

  // ---------------------------------------------------------------------------
  // The tree itself.
  // ---------------------------------------------------------------------------

  private areaNode(area: 'learn' | 'practice' | 'buy' | 'me' | 'admin'): NavNode {
    switch (area) {
      case 'learn':
        return { label: 'Read & Watch', url: '/?tab=learn' };
      case 'practice':
        return { label: 'Train', url: '/?tab=practice' };
      case 'buy':
        return { label: 'Buy', url: '/?tab=buy' };
      case 'me':
        return { label: 'Me', url: '/?tab=me' };
      case 'admin':
        return { label: 'Admin', url: '/?tab=admin' };
    }
  }

  public areaOf(view: Views | null): 'learn' | 'practice' | 'me' | 'admin' | null {
    if (!view) return null;
    // Learn
    if (
      view === Views.Articles ||
      view === Views.ArticlesCategory ||
      view === Views.ArticlesPost ||
      view === Views.ArticlesPostEdit ||
      view === Views.ArticlesPostNew ||
      view === Views.MembersArea ||
      view === Views.MembersAreaCategory ||
      view === Views.MembersAreaPost ||
      view === Views.MembersAreaPostEdit ||
      view === Views.MembersAreaPostNew ||
      view === Views.InstructorsArea ||
      view === Views.InstructorsAreaCategory ||
      view === Views.InstructorsAreaPost ||
      view === Views.InstructorsAreaPostEdit ||
      view === Views.InstructorsAreaPostNew ||
      view === Views.ClassVideoLibrary ||
      view === Views.Videos ||
      view === Views.VideoView
    ) {
      return 'learn';
    }
    // Practice
    if (
      view === Views.ClassCheckIn ||
      view === Views.SchoolCalendarCheckIn ||
      view === Views.InstructorCalendarCheckIn ||
      view === Views.SchoolClassCheckIn ||
      view === Views.InstructorClassCheckIn ||
      view === Views.SchoolAttendance ||
      view === Views.InstructorAttendance ||
      view === Views.SchoolQrCodes ||
      view === Views.InstructorQrCodes ||
      view === Views.SchoolStudentAttendance ||
      view === Views.InstructorStudentAttendance ||
      view === Views.EventsCalendar ||
      view === Views.EventView ||
      view === Views.EventEdit ||
      view === Views.EventRegister ||
      view === Views.EventRegistrations ||
      view === Views.EventRegistrationView ||
      view === Views.FindSchool ||
      view === Views.SchoolView ||
      view === Views.SchoolCalendarView ||
      view === Views.FindAnInstructor ||
      view === Views.InstructorView ||
      view === Views.ClassCalendarView
    ) {
      return 'practice';
    }
    // Me
    if (
      view === Views.MyProfile ||
      view === Views.MyVideoGrants ||
      view === Views.MyOrders ||
      view === Views.MyOrderView ||
      view === Views.MemberGradings ||
      view === Views.NextGrading ||
      view === Views.BecomeAMember ||
      view === Views.InstructorLicensePurchase ||
      view === Views.SchoolLicensePurchase ||
      view === Views.ClassVideoLibraryPurchase ||
      view === Views.OrderComplete ||
      view === Views.MyEvents ||
      view === Views.MyEventView ||
      view === Views.MyEventEdit ||
      view === Views.ProposeEvent ||
      view === Views.MyMaterials ||
      view === Views.MyStudents ||
      view === Views.MyStudentView ||
      view === Views.MySchools ||
      view === Views.MySchoolEdit ||
      view === Views.Notifications ||
      view === Views.UserNotificationSettings ||
      view === Views.MySupport ||
      view === Views.MySupportThread ||
      view === Views.SchoolChat ||
      view === Views.SchoolChatChannel ||
      view === Views.SchoolChatThread
    ) {
      return 'me';
    }
    if (view === Views.GradingView && this.gradingReturnsToMyGradings()) {
      return 'me';
    }
    if (view === Views.SchoolMembers) {
      const schoolId = this.routing.signals[Views.SchoolMembers].pathVars.schoolId();
      const school = this.dataService.schools.entries().find((s) => s.schoolId === schoolId);
      const user = this.firebaseState.user();
      const isMine = !user?.isAdmin && !!school && (user?.schoolsManaged ?? []).includes(schoolId);
      if (isMine) return 'me';
    }
    // Admin
    if (
      view === Views.ManageMembers ||
      view === Views.ManageMemberView ||
      view === Views.MemberVideoGrants ||
      view === Views.NewMember ||
      view === Views.SchoolMembers ||
      view === Views.SchoolMemberView ||
      view === Views.InstructorStudents ||
      view === Views.InstructorStudentView ||
      view === Views.ManageSchools ||
      view === Views.ManageSchoolEdit ||
      view === Views.ManageGradings ||
      view === Views.GradingView ||
      view === Views.ManageOrders ||
      view === Views.OrderView ||
      view === Views.OrderRefund ||
      view === Views.ManageEvents ||
      view === Views.ManageEventView ||
      view === Views.ManageEventEdit ||
      view === Views.ManageEventRegistrations ||
      view === Views.ManageEventRegistrationsEdit ||
      view === Views.ManageEventRegistration ||
      view === Views.ManageMaterials ||
      view === Views.ManageVod ||
      view === Views.ManageVodUpload ||
      view === Views.ManageVodVideo ||
      view === Views.ManageVodSeries ||
      view === Views.ManageVodVideoGrant ||
      view === Views.ManageVodSeriesGrant ||
      view === Views.ManageVideoTags ||
      view === Views.Statistics ||
      view === Views.ImportExport ||
      view === Views.AppNotificationSettings ||
      view === Views.Settings ||
      view === Views.AdminSupportInbox ||
      view === Views.AdminSupportThread
    ) {
      return 'admin';
    }
    return null;
  }

  private ancestorsOf(view: Views | null): NavNode[] {
    if (!view) return [];
    const area = this.areaOf(view);
    const subAncestors = this.subAncestorsOf(view);
    if (area) {
      return [this.areaNode(area), ...subAncestors];
    }
    return subAncestors;
  }

  private subAncestorsOf(view: Views | null): NavNode[] {
    if (!view) return [];
    switch (view) {
      // --- Public: instructors and schools ---
      case Views.InstructorView:
        return [this.node(Views.FindAnInstructor, 'Instructors')];
      case Views.ClassCalendarView: {
        const instructorId =
          this.routing.signals[Views.ClassCalendarView].pathVars.instructorId();
        const instructor = this.findInstructors.instructors.get(instructorId);
        return [
          this.node(Views.FindAnInstructor, 'Instructors'),
          this.node(Views.InstructorView, instructor?.name || instructorId, {
            instructorId,
          }),
        ];
      }
      case Views.SchoolView:
        return [this.node(Views.FindSchool, 'Schools')];
      case Views.SchoolCalendarView: {
        const schoolId =
          this.routing.signals[Views.SchoolCalendarView].pathVars.schoolId();
        const school = this.dataService.schools.get(schoolId);
        return [
          this.node(Views.FindSchool, 'Schools'),
          this.node(Views.SchoolView, school?.schoolName || schoolId, { schoolId }),
        ];
      }

      // --- Events. Three parallel subtrees: public, mine, and admin. ---
      case Views.EventView:
        return [this.node(Views.EventsCalendar, 'Events & Workshops')];
      case Views.MyEventView:
        return [this.node(Views.MyEvents, 'Events')];
      case Views.ProposeEvent:
        return [this.node(Views.MyEvents, 'Events')];
      case Views.ManageEventView:
        return [this.node(Views.ManageEvents, 'Events')];
      case Views.EventEdit:
      case Views.MyEventEdit:
      case Views.ManageEventEdit: {
        // An edit page hangs off the event it edits, not off the list.
        const parentView = EVENT_EDIT_PARENT[view];
        const eventId = this.routing.signals[view].pathVars.eventId();
        return [
          ...this.subAncestorsOf(parentView),
          this.node(parentView, this.loadedEventTitle() || 'Event Details', {
            eventId,
          }),
        ];
      }

      case Views.EventRegistrations: {
        const eventId = this.routing.signals[Views.EventRegistrations].pathVars.eventId();
        return [
          this.node(Views.EventsCalendar, 'Events & Workshops'),
          this.node(Views.EventView, this.loadedEventTitle() || 'Event Details', { eventId }),
        ];
      }

      case Views.EventRegistrationView: {
        const eventId = this.routing.signals[Views.EventRegistrationView].pathVars.eventId();
        return [
          this.node(Views.EventsCalendar, 'Events & Workshops'),
          this.node(Views.EventView, this.loadedEventTitle() || 'Event Details', { eventId }),
          this.node(Views.EventRegistrations, 'Registered Attendees', { eventId }),
        ];
      }

      case Views.EventRegister:
        return [this.node(Views.EventsCalendar, 'Events & Workshops')];

      case Views.ManageEventRegistrations:
        return [];

      case Views.ManageEventRegistration: {
        const eventId = this.routing.signals[Views.ManageEventRegistration].pathVars.eventId();
        return [
          ...this.subAncestorsOf(Views.ManageEventView),
          this.node(Views.ManageEventView, this.loadedEventTitle() || 'Event Details', {
            eventId,
          }),
        ];
      }

      case Views.ManageEventRegistrationsEdit:
        return [this.node(Views.ManageEventRegistrations, 'Registration Setups')];

      // --- Members, students and schools ---
      case Views.MyVideoGrants:
        return [this.node(Views.MyProfile, 'Profile')];
      case Views.MemberVideoGrants: {
        const memberId =
          this.routing.signals[Views.MemberVideoGrants].pathVars.memberId();
        const m = this.dataService.getMember(memberId);
        const label = m
          ? m.name.trim() && m.memberId
            ? `${m.name} (${m.memberId})`
            : m.name.trim() || `Member (${memberId})`
          : `Member (${memberId})`;
        return [
          ...this.memberListChain('members', memberId),
          this.node(Views.ManageMemberView, label, { memberId }),
        ];
      }
      case Views.ManageMemberView:
        return this.memberListChain(
          'members',
          this.routing.signals[Views.ManageMemberView].pathVars.memberId(),
        );
      case Views.MyStudentView:
        return this.memberListChain(
          'my-students',
          this.routing.signals[Views.MyStudentView].pathVars.memberId(),
        );
      case Views.SchoolMemberView: {
        const s = this.routing.signals[Views.SchoolMemberView];
        return this.memberListChain(
          `school/${s.pathVars.schoolId()}/members`,
          s.pathVars.memberId(),
        );
      }
      case Views.InstructorStudentView: {
        const s = this.routing.signals[Views.InstructorStudentView];
        return this.memberListChain(
          `instructor/${s.pathVars.instructorId()}/students`,
          s.pathVars.memberId(),
        );
      }
      case Views.NewMember:
        return this.memberListChain(
          this.routing.signals[Views.NewMember].urlParams.basePath() || 'members',
        );
      case Views.SchoolMembers:
        return this.schoolChain(
          this.routing.signals[Views.SchoolMembers].pathVars.schoolId(),
        );
      case Views.InstructorStudents:
        return this.instructorChain(
          this.routing.signals[Views.InstructorStudents].pathVars.instructorId(),
        );
      case Views.ManageSchoolEdit:
        return [this.node(Views.ManageSchools, 'Schools')];
      case Views.MySchoolEdit:
        return [this.node(Views.MySchools, 'Schools')];

      // --- Gradings ---
      case Views.GradingView:
        return this.gradingReturnsToMyGradings()
          ? [this.node(Views.MemberGradings, 'Gradings')]
          : [this.node(Views.ManageGradings, 'Gradings')];

      // --- Licenses, Subscriptions & Orders ---
      case Views.BecomeAMember:
      case Views.InstructorLicensePurchase:
      case Views.SchoolLicensePurchase:
      case Views.ClassVideoLibraryPurchase:
      case Views.NextGrading:
      case Views.OrderComplete:
      case Views.MyOrderView:
        return [this.node(Views.MyOrders, 'Orders')];

      // --- Orders, support, articles, settings ---
      case Views.OrderView:
        return [this.node(Views.ManageOrders, 'Orders')];
      case Views.OrderRefund: {
        const orderId = this.routing.signals[Views.OrderRefund].pathVars['orderId']();
        return [
          this.node(Views.ManageOrders, 'Orders'),
          this.node(
            Views.OrderView,
            this.loadedOrderTitle() || 'Order Details',
            orderId ? { orderId } : undefined,
          ),
        ];
      }
      case Views.MySupportThread: {
        const rollout = this.featureFlags?.supportChatRollout() ?? null;
        return [
          {
            ...this.node(Views.MySupport, 'Help & Support'),
            ...(rollout ? { badgeIcon: rollout.icon, badgeTitle: rollout.label } : {}),
          },
        ];
      }
      case Views.AdminSupportThread: {
        const rollout = this.featureFlags?.supportChatRollout() ?? null;
        return [
          {
            ...this.node(Views.AdminSupportInbox, 'Support Inbox'),
            ...(rollout ? { badgeIcon: rollout.icon, badgeTitle: rollout.label } : {}),
          },
        ];
      }
      case Views.SchoolChatChannel:
      case Views.SchoolChatThread:
        return [this.node(Views.SchoolChat, 'School Chat')];
      case Views.SchoolCalendarCheckIn:
      case Views.InstructorCalendarCheckIn: {
        const rollout = this.featureFlags?.classCheckInRollout() ?? null;
        return [
          {
            ...this.node(Views.ClassCheckIn, 'Class Check-In'),
            ...(rollout ? { badgeIcon: rollout.icon, badgeTitle: rollout.label } : {}),
          },
        ];
      }
      case Views.SchoolClassCheckIn: {
        const schoolId = this.routing.signals[Views.SchoolClassCheckIn].pathVars.schoolId();
        const school = this.dataService.schools.get(schoolId);
        const rollout = this.featureFlags?.classCheckInRollout() ?? null;
        return [
          {
            ...this.node(Views.ClassCheckIn, 'Class Check-In'),
            ...(rollout ? { badgeIcon: rollout.icon, badgeTitle: rollout.label } : {}),
          },
          this.node(
            Views.SchoolCalendarCheckIn,
            school?.schoolName || schoolId,
            { schoolId },
          ),
        ];
      }
      case Views.InstructorClassCheckIn: {
        const instructorId =
          this.routing.signals[Views.InstructorClassCheckIn].pathVars.instructorId();
        const inst = this.findInstructors.instructors.get(instructorId);
        const rollout = this.featureFlags?.classCheckInRollout() ?? null;
        return [
          {
            ...this.node(Views.ClassCheckIn, 'Class Check-In'),
            ...(rollout ? { badgeIcon: rollout.icon, badgeTitle: rollout.label } : {}),
          },
          this.node(
            Views.InstructorCalendarCheckIn,
            inst?.name || instructorId,
            { instructorId },
          ),
        ];
      }
      case Views.SchoolAttendance:
      case Views.SchoolQrCodes: {
        const schoolId =
          view === Views.SchoolQrCodes
            ? this.routing.signals[Views.SchoolQrCodes].pathVars.schoolId()
            : this.routing.signals[Views.SchoolAttendance].pathVars.schoolId();
        const school = this.dataService.schools.get(schoolId);
        return [
          this.node(Views.FindSchool, 'Schools'),
          this.node(Views.SchoolView, school?.schoolName || schoolId, { schoolId }),
        ];
      }
      case Views.InstructorAttendance:
      case Views.InstructorQrCodes: {
        const instructorId =
          view === Views.InstructorQrCodes
            ? this.routing.signals[Views.InstructorQrCodes].pathVars.instructorId()
            : this.routing.signals[Views.InstructorAttendance].pathVars.instructorId();
        const inst = this.findInstructors.instructors.get(instructorId);
        return [
          this.node(Views.FindAnInstructor, 'Instructors'),
          this.node(Views.InstructorView, inst?.name || instructorId, { instructorId }),
        ];
      }
      case Views.SchoolStudentAttendance: {
        const schoolId =
          this.routing.signals[Views.SchoolStudentAttendance].pathVars.schoolId();
        const school = this.dataService.schools
          .entries()
          .find((s) => s.schoolId === schoolId || s.docId === schoolId);
        const user = this.firebaseState.user();
        const isManager =
          !!user &&
          (user.isAdmin ||
            (!!school &&
              (school.ownerMemberDocId === user.member.docId ||
                (Boolean(user.member.instructorId) &&
                  (school.ownerInstructorId === user.member.instructorId ||
                    (school.managerInstructorIds || []).includes(
                      user.member.instructorId,
                    ))))));
        if (isManager) {
          return [
            this.node(Views.FindSchool, 'Schools'),
            this.node(Views.SchoolView, school?.schoolName || schoolId, { schoolId }),
            this.node(
              Views.SchoolAttendance,
              'Attendance & Balances',
              { schoolId },
              { tab: 'students' },
            ),
          ];
        }
        const rollout = this.featureFlags?.classCheckInRollout() ?? null;
        return [
          {
            label: 'My Attendance',
            url: withParam(this.hrefFor(Views.ClassCheckIn, {}), 'tab', 'history'),
            ...(rollout ? { badgeIcon: rollout.icon, badgeTitle: rollout.label } : {}),
          },
        ];
      }
      case Views.InstructorStudentAttendance: {
        const instructorId =
          this.routing.signals[Views.InstructorStudentAttendance].pathVars.instructorId();
        const inst = this.findInstructors.instructors
          .entries()
          .find((i) => i.instructorId === instructorId || i.docId === instructorId);
        const user = this.firebaseState.user();
        const isManager =
          !!user &&
          (user.isAdmin ||
            user.member.docId === inst?.docId ||
            (Boolean(user.member.instructorId) &&
              user.member.instructorId === instructorId));
        if (isManager) {
          return [
            this.node(Views.FindAnInstructor, 'Instructors'),
            this.node(Views.InstructorView, inst?.name || instructorId, { instructorId }),
            this.node(
              Views.InstructorAttendance,
              'Attendance & Balances',
              { instructorId },
              { tab: 'students' },
            ),
          ];
        }
        const rollout = this.featureFlags?.classCheckInRollout() ?? null;
        return [
          {
            label: 'My Attendance',
            url: withParam(this.hrefFor(Views.ClassCheckIn, {}), 'tab', 'history'),
            ...(rollout ? { badgeIcon: rollout.icon, badgeTitle: rollout.label } : {}),
          },
        ];
      }
      case Views.MembersAreaPost: {
        const cat = this.routing.signals[Views.MembersAreaCategory].pathVars.category() || 'All';
        return [{ label: 'Members Area', url: `/members-area/category/${encodeURIComponent(cat)}` }];
      }
      case Views.InstructorsAreaPost: {
        const cat = this.routing.signals[Views.InstructorsAreaCategory].pathVars.category() || 'All';
        return [
          { label: 'Instructors Area', url: `/instructors-area/category/${encodeURIComponent(cat)}` },
        ];
      }
      case Views.ArticlesPost: {
        const cat = this.routing.signals[Views.ArticlesCategory].pathVars.category() || 'All';
        return [
          { label: 'Articles & Guides', url: `/articles/category/${encodeURIComponent(cat)}` },
        ];
      }
      case Views.MembersAreaPostNew:
        return [
          { label: 'Members Area', url: '/members-area/category/All' },
        ];
      case Views.InstructorsAreaPostNew:
        return [
          { label: 'Instructors Area', url: '/instructors-area/category/All' },
        ];
      case Views.ArticlesPostNew:
        return [
          { label: 'Articles & Guides', url: '/articles/category/All' },
        ];
      case Views.MembersAreaPostEdit:
      case Views.InstructorsAreaPostEdit:
      case Views.ArticlesPostEdit: {
        const parentView = POST_EDIT_PARENT[view];
        const blogPostPath = this.routing.signals[view].pathVars.blogPostPath();
        return [
          ...this.subAncestorsOf(parentView),
          this.node(parentView, 'Article', {
            blogPostPath,
          }),
        ];
      }
      case Views.VideoView:
        return [this.node(Views.Videos, 'Video on Demand')];
      case Views.Videos: {
        const tab = this.routing.signals[Views.Videos].urlParams.tab();
        if (tab === 'my-videos') {
          return [{ label: 'Video on Demand', url: '/videos' }];
        }
        return [];
      }
      case Views.ManageVodUpload:
      case Views.ManageVodSeries:
      case Views.ManageVideoTags:
        return [this.node(Views.ManageVod, 'Manage VOD')];
      case Views.ManageVodSeriesGrant: {
        const seriesId = this.routing.signals[Views.ManageVodSeriesGrant].pathVars.seriesId();
        const series = this.dataService.getVideoSeriesList().find((s) => s.seriesId === seriesId);
        return [
          this.node(Views.ManageVod, 'Manage VOD'),
          this.node(Views.ManageVodSeries, series?.title || 'Series', { seriesId }, { tab: 'access' }),
        ];
      }
      case Views.ManageVodVideoGrant: {
        const videoId = this.routing.signals[Views.ManageVodVideoGrant].pathVars.videoId();
        const video = this.dataService.videos.get(videoId);
        const series = video ? findSeriesForVideo(this.dataService.getVideoSeriesList(), video) : null;
        return [
          this.node(Views.ManageVod, 'Manage VOD'),
          ...(series
            ? [this.node(Views.ManageVodSeries, series.title, { seriesId: series.seriesId }, { tab: 'overview' })]
            : []),
          this.node(Views.ManageVodVideo, video?.title || 'Video', { videoId }, { tab: 'access' }),
        ];
      }
      case Views.ManageVodVideo: {
        // Episodes sit under their series page; standalone videos directly under Manage VOD.
        const series = this.manageVodVideoSeries();
        return series
          ? [
              this.node(Views.ManageVod, 'Manage VOD'),
              this.node(Views.ManageVodSeries, series.title, { seriesId: series.seriesId }, { tab: 'overview' }),
            ]
          : [this.node(Views.ManageVod, 'Manage VOD')];
      }
      case Views.ManageVod: {
        const tab = this.routing.signals[Views.ManageVod].urlParams.tab();
        if (tab === 'all_videos') {
          return [{ label: 'Manage VOD', url: '/manage-vod' }];
        }
        return [];
      }
      case Views.Settings: {
        const tab = this.routing.signals[Views.Settings].urlParams.tab();
        if (tab && tab !== 'admins' && SETTINGS_TAB_LABELS[tab]) {
          return [{ label: 'Settings', url: '/settings' }];
        }
        return [];
      }
      case Views.ImportExport: {
        const tab = this.routing.signals[Views.ImportExport].urlParams.tab();
        if (tab && tab !== 'members' && IMPORT_EXPORT_TAB_LABELS[tab]) {
          return [{ label: 'Import/Export', url: '/import-export' }];
        }
        return [];
      }
      case Views.MemberGradings: {
        const tab = this.routing.signals[Views.MemberGradings].urlParams.tab();
        if (tab === 'students' || tab === 'examined') {
          return [{ label: 'Gradings', url: '/my-gradings' }];
        }
        return [];
      }
      case Views.AppNotificationSettings: {
        const tab = this.routing.signals[Views.AppNotificationSettings].urlParams.tab();
        if (tab && tab !== 'settings' && APP_NOTIF_TAB_LABELS[tab]) {
          return [{ label: 'App Notification Settings', url: '/app-notifications' }];
        }
        return [];
      }

      default:
        return [];
    }
  }

  /**
   * The chain down to (and including) a member list, given the list's base path
   * — the same `basePath` the member pages are rendered with. When `jumpToId`
   * is given, the list link scrolls to that member on arrival.
   */
  private memberListChain(basePath: string, jumpToId?: string): NavNode[] {
    const chain = this.memberListChainWithoutJump(basePath);
    const last = chain[chain.length - 1];
    if (jumpToId && last) {
      chain[chain.length - 1] = { ...last, url: withParam(last.url, 'jumpTo', jumpToId) };
    }
    return chain;
  }

  private memberListChainWithoutJump(basePath: string): NavNode[] {
    if (basePath === 'my-students') {
      return [this.node(Views.MyStudents, 'Students')];
    }
    const schoolMatch = /^school\/([^/]+)\/members$/.exec(basePath);
    if (schoolMatch) {
      const schoolId = decodeURIComponent(schoolMatch[1]);
      const school = this.dataService.schools
        .entries()
        .find((s) => s.schoolId === schoolId);
      return [
        ...this.schoolChain(schoolId),
        this.node(
          Views.SchoolMembers,
          school ? `Members of ${school.schoolName}` : `School ${schoolId} Members`,
          { schoolId },
        ),
      ];
    }
    const instructorMatch = /^instructor\/([^/]+)\/students$/.exec(basePath);
    if (instructorMatch) {
      const instructorId = decodeURIComponent(instructorMatch[1]);
      const instructor = this.dataService.instructors.get(instructorId);
      return [
        ...this.instructorChain(instructorId),
        this.node(
          Views.InstructorStudents,
          instructor
            ? `Students of ${instructor.name} [${instructorId}]`
            : `Students of ${instructorId}`,
          { instructorId },
        ),
      ];
    }
    return [this.node(Views.ManageMembers, 'Members')];
  }

  /**
   * The chain above a school's member list: the schools list the viewer can
   * actually use, then that school's edit page (which is where the members link
   * lives).
   */
  private schoolChain(schoolId: string): NavNode[] {
    const school = this.dataService.schools
      .entries()
      .find((s) => s.schoolId === schoolId);
    const user = this.firebaseState.user();
    const isMine =
      !user?.isAdmin && !!school && (user?.schoolsManaged ?? []).includes(schoolId);
    const listNode = isMine
      ? this.node(Views.MySchools, 'Schools')
      : this.node(Views.ManageSchools, 'Schools');
    if (!school) return [listNode];
    const editView = isMine ? Views.MySchoolEdit : Views.ManageSchoolEdit;
    return [
      listNode,
      this.node(editView, `${school.schoolName} (${schoolId})`, {
        schoolId: school.docId || schoolId,
      }),
    ];
  }

  /** The chain above an instructor's student list: their member record. */
  private instructorChain(instructorId: string): NavNode[] {
    const membersNode = this.node(Views.ManageMembers, 'Members');
    const instructor = this.dataService.instructors.get(instructorId);
    if (!instructor) return [membersNode];
    return [
      membersNode,
      this.node(Views.ManageMemberView, `${instructor.name} [${instructorId}]`, {
        memberId: instructor.memberId,
      }),
    ];
  }

  /**
   * Whether a grading detail page belongs to the member-facing "My Gradings"
   * subtree rather than the admin "Gradings" one: when it was opened
   * from there (tagged with `?from=my-gradings`), when it is the viewer's own
   * grading, or when the viewer is not an admin and so has no other list.
   */
  public gradingReturnsToMyGradings = computed(() => {
    if (this.routing.signals[Views.GradingView].urlParams.from() === 'my-gradings') {
      return true;
    }
    if (!this.firebaseState.user()?.isAdmin) return true;
    const gradingId = this.routing.signals[Views.GradingView].pathVars.gradingId();
    if (!gradingId) return false;
    const grading =
      this.dataService.gradings.get(gradingId) ??
      this.dataService.myGradings.get(gradingId) ??
      this.dataService.myGradingsAssessed.get(gradingId);
    if (!grading) return false;
    const profiles = this.firebaseState.user()?.memberProfiles ?? [];
    return profiles.some((p) => p.docId === grading.studentMemberDocId);
  });

  /** The multi-part series containing the video shown on the ManageVodVideo page, if any. */
  private manageVodVideoSeries(): VideoSeries | null {
    const videoId = this.routing.signals[Views.ManageVodVideo].pathVars.videoId();
    const video = this.dataService.videos.get(videoId);
    return video ? findSeriesForVideo(this.dataService.getVideoSeriesList(), video) : null;
  }

  /**
   * An ancestor link, with the target's own URL params carried forward unless
   * explicitly overridden by `urlParams`.
   */
  private node(view: Views, label: string, pathVars: PathVars = {}, urlParams?: PathVars): NavNode {
    return { label, url: this.hrefFor(view, pathVars, urlParams) };
  }

  private hrefFor(view: Views, pathVars: PathVars, urlParams?: PathVars): string {
    // `hrefForView` is precisely typed per view; this service dispatches over
    // all views at once, so the path variables are only known dynamically.
    // Called on the service (not via a detached reference) so `this` binds.
    const routing = this.routing as unknown as {
      hrefForView(view: string, pathVars?: PathVars, urlParams?: PathVars): string;
    };
    return urlParams ? routing.hrefForView(view, pathVars, urlParams) : routing.hrefForView(view, pathVars);
  }

  public titleOf(viewId: Views | null): string {
    switch (viewId) {
      case Views.ManageMembers:
        return 'Members';
      case Views.FindAnInstructor:
        return 'Instructors';
      case Views.InstructorView:
        return this.loadedInstructorTitle() || 'Instructor';
      case Views.ManageSchools:
        return 'Schools';
      case Views.ManageSchoolEdit:
        return this.loadedSchoolTitle()
          ? `Edit: ${this.loadedSchoolTitle()}`
          : 'Edit School';
      case Views.MySchoolEdit:
        return this.loadedSchoolTitle() || 'School';
      case Views.FindSchool:
        return 'Schools';
      case Views.SchoolView:
        return this.loadedSchoolTitle() || 'School';
      case Views.ClassCalendarView: {
        const calInstructorId =
          this.routing.signals[Views.ClassCalendarView].pathVars.instructorId();
        const calInstructor = calInstructorId
          ? this.findInstructors.instructors.get(calInstructorId)
          : undefined;
        return calInstructor
          ? `${calInstructor.name} (${calInstructorId})'s Class Calendar`
          : 'Class Calendar';
      }
      case Views.SchoolCalendarView: {
        const calSchoolId =
          this.routing.signals[Views.SchoolCalendarView].pathVars.schoolId();
        const calSchool = calSchoolId
          ? this.dataService.schools.get(calSchoolId)
          : undefined;
        return calSchool
          ? `${calSchool.schoolName}'s Class Calendar`
          : 'School Class Calendar';
      }
      case Views.SchoolMembers: {
        const schoolId = this.routing.signals[viewId].pathVars.schoolId();
        const school = this.dataService.schools
          .entries()
          .find((s) => s.schoolId === schoolId);
        return school
          ? `Members of ${school.schoolName}`
          : `School ${schoolId} Members`;
      }
      case Views.InstructorStudents: {
        const instructorId = this.routing.signals[viewId].pathVars.instructorId();
        const instructor = this.dataService.instructors.get(instructorId);
        return instructor
          ? `Students of ${instructor.name} [${instructorId}]`
          : `Students of ${instructorId}`;
      }
      case Views.ImportExport: {
        const tab = this.routing.signals[Views.ImportExport].urlParams.tab();
        if (tab && tab !== 'members' && IMPORT_EXPORT_TAB_LABELS[tab]) {
          return IMPORT_EXPORT_TAB_LABELS[tab];
        }
        return 'Import/Export';
      }
      case Views.Home:
        return this.homeTabLabel();
      case Views.MyProfile:
        return 'Profile';
      case Views.MyVideoGrants:
      case Views.MemberVideoGrants:
        return 'Video Grants';
      case Views.MyStudents:
        return 'Students';
      case Views.MyEvents:
        return 'Events';
      case Views.MySchools:
        return 'Schools';
      case Views.MembersArea:
      case Views.MembersAreaCategory:
        return 'Members Area';
      case Views.InstructorsArea:
      case Views.InstructorsAreaCategory:
        return 'Instructors Area';
      case Views.Articles:
      case Views.ArticlesCategory:
        return 'Articles & Guides';
      case Views.ManageGradings:
        return 'Gradings';
      case Views.MemberGradings: {
        const tab = this.routing.signals[Views.MemberGradings].urlParams.tab();
        if (tab === 'students') return 'Student Gradings';
        if (tab === 'examined') return 'Assessed Gradings';
        const member = this.firebaseState.user()?.member;
        if (member) {
          return `Gradings: (${member.memberId || 'No ID'}) ${member.name}`;
        }
        return 'Gradings';
      }
      case Views.MyOrders:
        return 'Orders';
      case Views.GradingView:
        return this.loadedGradingTitle() || 'Grading Details';
      case Views.Settings: {
        const tab = this.routing.signals[Views.Settings].urlParams.tab();
        if (tab && tab !== 'admins' && SETTINGS_TAB_LABELS[tab]) {
          return SETTINGS_TAB_LABELS[tab];
        }
        return 'Settings';
      }
      case Views.AppNotificationSettings: {
        const tab = this.routing.signals[Views.AppNotificationSettings].urlParams.tab();
        if (tab && tab !== 'settings' && APP_NOTIF_TAB_LABELS[tab]) {
          return APP_NOTIF_TAB_LABELS[tab];
        }
        return 'App Notification Settings';
      }
      case Views.UserNotificationSettings:
        return 'Notification Settings';
      case Views.Notifications:
        return 'Notifications';
      case Views.Statistics:
        return 'Statistics';
      case Views.EventsCalendar:
        return 'Events & Workshops';
      case Views.EventView:
      case Views.MyEventView:
      case Views.ManageEventView:
        return this.loadedEventTitle() || 'Event Details';
      case Views.EventEdit:
      case Views.MyEventEdit:
      case Views.ManageEventEdit:
        return this.loadedEventTitle()
          ? `Edit: ${this.loadedEventTitle()}`
          : 'Edit Event';
      case Views.ProposeEvent:
        return 'Organise or List an Event';
      case Views.ManageEvents:
        return 'Events';
      case Views.ClassVideoLibrary:
        return 'Class Video Library';
      case Views.ManageOrders:
        return 'Orders';
      case Views.OrderView:
      case Views.MyOrderView:
        return this.loadedOrderTitle() || 'Order Details';
      case Views.OrderRefund:
        return 'Refund';
      case Views.MembersAreaPost:
      case Views.InstructorsAreaPost:
      case Views.ArticlesPost:
        return 'Article';
      case Views.MembersAreaPostEdit:
      case Views.InstructorsAreaPostEdit:
      case Views.ArticlesPostEdit:
        return 'Edit Article';
      case Views.MembersAreaPostNew:
      case Views.InstructorsAreaPostNew:
      case Views.ArticlesPostNew:
        return 'New Article';
      case Views.DownloadResource:
        return 'Download Resource';
      case Views.OrderComplete:
        return 'Order Complete';
      case Views.BecomeAMember:
        return 'Become a Member';
      case Views.NextGrading:
        return 'Purchase Next Grading';
      case Views.InstructorLicensePurchase:
        return 'Instructor & Group Leader License';
      case Views.SchoolLicensePurchase:
        return 'School License';
      case Views.ClassVideoLibraryPurchase:
        return 'Class Video Library Subscription';
      case Views.EventRegister:
        return 'Event Registration';
      case Views.ManageEventRegistrations:
        return 'Registration Setups';
      case Views.ManageEventRegistration:
      case Views.ManageEventRegistrationsEdit:
        return 'Edit Registration Setup';
      case Views.EventRegistrations:
        return 'Registered Attendees';
      case Views.EventRegistrationView:
        return this.loadedRegistrationTitle() || 'Registration Details';
      case Views.MyMaterials:
        return 'Uploads';
      case Views.ManageMaterials:
        return 'Materials';
      case Views.Videos: {
        const tab = this.routing.signals[Views.Videos].urlParams.tab();
        if (tab === 'my-videos') {
          return 'My Library';
        }
        return 'Video on Demand';
      }
      case Views.VideoView:
        return this.loadedVideoTitle() || 'Watch Video';
      case Views.ManageVod: {
        const tab = this.routing.signals[Views.ManageVod].urlParams.tab();
        if (tab === 'all_videos') {
          return 'All Videos';
        }
        return 'Manage VOD';
      }
      case Views.ManageVodUpload:
        return 'Upload VOD & Series';
      case Views.ManageVodVideo: {
        const videoId = this.routing.signals[Views.ManageVodVideo].pathVars.videoId();
        return this.dataService.videos.get(videoId)?.title || 'Video';
      }
      case Views.ManageVodVideoGrant:
      case Views.ManageVodSeriesGrant:
        return 'Grant access';
      case Views.ManageVodSeries: {
        const seriesId = this.routing.signals[Views.ManageVodSeries].pathVars.seriesId();
        return this.dataService.getVideoSeriesList().find((s) => s.seriesId === seriesId)?.title || 'Series';
      }
      case Views.ManageVideoTags:
        return 'Video Tags';
      case Views.Login:
        return 'Welcome';
      case Views.AuthComplete:
        return 'Sign In';
      case Views.OfflineActionQueue:
        return 'Offline Action Queue';
      case Views.MySupport:
        return 'Help & Support';
      case Views.MySupportThread:
        return this.loadedSupportTitle() || 'Support Conversation';
      case Views.AdminSupportInbox:
        return 'Support Inbox';
      case Views.AdminSupportThread:
        return this.loadedSupportTitle() || 'Support Conversation';
      case Views.SchoolChat:
      case Views.SchoolChatChannel:
      case Views.SchoolChatThread:
        return this.loadedChatTitle() || 'School Chat';
      case Views.ClassCheckIn:
        return 'Class Check-In';
      case Views.SchoolCalendarCheckIn: {
        if (this.loadedCheckInTitle()) return this.loadedCheckInTitle()!;
        const schoolId =
          this.routing.signals[Views.SchoolCalendarCheckIn].pathVars.schoolId();
        const school = schoolId ? this.dataService.schools.get(schoolId) : undefined;
        return school ? `${school.schoolName} Check-In` : 'School Class Check-In';
      }
      case Views.InstructorCalendarCheckIn: {
        if (this.loadedCheckInTitle()) return this.loadedCheckInTitle()!;
        const instId =
          this.routing.signals[Views.InstructorCalendarCheckIn].pathVars.instructorId();
        const inst = instId ? this.findInstructors.instructors.get(instId) : undefined;
        return inst ? `${inst.name} Check-In` : 'Instructor Class Check-In';
      }
      case Views.SchoolClassCheckIn:
      case Views.InstructorClassCheckIn:
        return this.loadedCheckInTitle() || 'Class Check-In';
      case Views.SchoolAttendance:
      case Views.InstructorAttendance:
        return this.loadedCheckInTitle() || 'Attendance & Balances';
      case Views.SchoolQrCodes:
      case Views.InstructorQrCodes:
        return this.loadedCheckInTitle() || 'QR Codes';
      case Views.SchoolStudentAttendance:
      case Views.InstructorStudentAttendance:
        return this.loadedCheckInTitle() || 'Student Attendance & Balance';
      case Views.NewMember:
        return 'New Member';
      case Views.MyStudentView: {
        const mIdOrDocId = this.routing.signals[viewId].pathVars.memberId();
        const m = this.dataService.getMyStudent(mIdOrDocId);
        if (!m) {
          return `Unknown student of yours (${mIdOrDocId})`;
        }
        if (m.name?.trim() && m.memberId) {
          return `${m.name} (${m.memberId})`;
        }
        if (m.name?.trim()) {
          return `${m.name} (Not yet a Member)`;
        }
        return `Unknown student of yours (doc:${m.docId})`;
      }
      case Views.ManageMemberView:
      case Views.SchoolMemberView:
      case Views.InstructorStudentView: {
        const mIdOrDocId = this.routing.signals[viewId].pathVars.memberId();
        const m = this.dataService.getMember(mIdOrDocId);
        if (!m) {
          return `Unknown (${mIdOrDocId})`;
        }
        if (m.name.trim() && m.memberId) {
          return `${m.name} (${m.memberId})`;
        }
        if (m.name.trim() && !m.memberId) {
          return `${m.name} (Not yet a Member)`;
        }
        return `Unnamed and not yet a Member (doc:${m.docId})`;
      }
      default:
        return 'Page Not Found';
    }
  }
}

type PathVars = { [key: string]: string };

/** Every page whose title is the event it shows. */
const EVENT_VIEWS: ReadonlySet<Views> = new Set([
  Views.EventView,
  Views.MyEventView,
  Views.ManageEventView,
  Views.EventEdit,
  Views.MyEventEdit,
  Views.ManageEventEdit,
]);

/** Subpages under an event whose ancestor breadcrumb shows the loaded event title. */
const EVENT_ANCESTOR_TITLE_VIEWS: ReadonlySet<Views> = new Set([
  Views.ManageEventRegistration,
  Views.EventRegistrations,
  Views.EventRegistrationView,
]);

/** Every page whose title is the school it shows. */
const SCHOOL_TITLE_VIEWS: ReadonlySet<Views> = new Set([
  Views.ManageSchoolEdit,
  Views.MySchoolEdit,
  Views.SchoolView,
]);

/** The event page each edit page hangs off, staying within the same subtree. */
const EVENT_EDIT_PARENT: {
  [key in Views.EventEdit | Views.MyEventEdit | Views.ManageEventEdit]: Views;
} = {
  [Views.EventEdit]: Views.EventView,
  [Views.MyEventEdit]: Views.MyEventView,
  [Views.ManageEventEdit]: Views.ManageEventView,
};

/** The post page each edit page hangs off, staying within the same subtree. */
const POST_EDIT_PARENT: {
  [key in Views.ArticlesPostEdit | Views.MembersAreaPostEdit | Views.InstructorsAreaPostEdit]: Views;
} = {
  [Views.ArticlesPostEdit]: Views.ArticlesPost,
  [Views.MembersAreaPostEdit]: Views.MembersAreaPost,
  [Views.InstructorsAreaPostEdit]: Views.InstructorsAreaPost,
};

const SETTINGS_TAB_LABELS: Record<string, string> = {
  admins: 'Admins',
  counters: 'Counters',
  'country-codes': 'Country Codes',
  backups: 'Backups',
  'content-cache': 'Content Cache',
  resources: 'Resources',
  'local-cache': 'Local Cache',
  'app-version': 'Version & Updates',
};

const IMPORT_EXPORT_TAB_LABELS: Record<string, string> = {
  members: 'Members',
  schools: 'Schools',
  orders: 'Orders',
};

const APP_NOTIF_TAB_LABELS: Record<string, string> = {
  settings: 'Settings',
  logs: 'Delivery Logs',
  system: 'System Notifications',
  account: 'Account Notifications',
  purchase: 'Purchase Notifications',
  onboarding: 'Onboarding Notifications',
};

/** Add (or replace) one query parameter on an already-built href. */
function withParam(href: string, key: string, value: string): string {
  const [path, query] = href.split('?');
  const params = new URLSearchParams(query ?? '');
  params.set(key, value);
  return `${path}?${params.toString()}`;
}
