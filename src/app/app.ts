import { Component, computed, inject, signal, effect, HostListener, Signal } from '@angular/core';
import { FirebaseStateService, LoginStatus } from './firebase-state.service';
import { FormsModule, ReactiveFormsModule } from '@angular/forms';
import { CommonModule } from '@angular/common';
import { FooterComponent } from './footer/footer';
import { IconComponent } from './icons/icon.component';
import { ImportExportComponent } from './import-export/import-export';
import { SpinnerComponent } from './spinner/spinner.component';
import { RoutingService } from './routing.service';
import { AppPathPatterns, Views, PUBLIC_VIEWS } from './app.config';
import {
  clearPendingLoginRedirect,
  consumePendingLoginRedirect,
  sanitizeInternalReturnPath,
  savePendingLoginRedirect,
} from './inline-auth/auth-link-return';
import { FindAnInstructorComponent } from './find-an-instructor/find-an-instructor';
import { InstructorViewComponent } from './instructor-view/instructor-view';
import { FindInstructorsService } from './find-instructors.service';
import { FeatureFlagsService } from './feature-flags.service';
import { SchoolListComponent } from './school-list/school-list';
import { SchoolEditComponent } from './school-edit/school-edit';
import { DataManagerService, DataServiceState } from './data-manager.service';
import { SchoolMembersComponent } from './school-members/school-members';
import { InstructorStudentsComponent } from './instructor-students/instructor-students';
import { FilteredMembersComponent } from './filtered-members/filtered-members';
import { MemberDetailsComponent } from './member-details/member-details';
import { FindSchoolComponent } from './find-school/find-school';
import { SchoolViewComponent } from './school-view/school-view';
import { HomeComponent } from './home/home';
import { ClassCalendarComponent } from './class-calendar/class-calendar';
import { SquarespaceContentComponent } from './squarespace/squarespace-content.component';
import { SquarespaceArticleComponent } from './squarespace/squarespace-article.component';
import { SquarespaceArticleEditComponent } from './squarespace/squarespace-article-edit.component';
import { GradingListComponent } from './grading-list/grading-list';
import { GradingViewComponent } from './grading-view/grading-view';
import { SettingsComponent } from './settings/settings.component';
import { EmailNotificationsComponent } from './email-notifications/email-notifications.component';
import { LoginComponent } from './login/login';
import { NavigationMenuComponent } from './navigation-menu/navigation-menu.component';
import { MemberGradingsComponent } from './member-gradings/member-gradings';
import { ClassVideoLibraryComponent } from './class-video-library/class-video-library';
import { OrderList } from './order-list/order-list';
import { OrderView } from './order-view/order-view';
import { OrderRefundComponent } from './order-view/order-refund/order-refund';
import { HeaderComponent, Breadcrumb } from './header/header.component';
import { MemberViewComponent } from './member-view/member-view';
import { MemberCreateComponent } from './member-create/member-create';
import { StatisticsComponent } from './statistics/statistics';
import { EventListComponent } from './events-calendar/event-list/event-list';
import { EventViewComponent } from './events-calendar/event-view/event-view';
import { ManageEventsComponent } from './manage-events/manage-events';
import { EventEditComponent } from './event-edit/event-edit';
import { ProposeEventComponent } from './organise-events/organise-event/organise-event';
import { CompleteProfileComponent } from './complete-profile/complete-profile';
import { DownloadResourceComponent } from './download-resource/download-resource';
import { NotificationSettingsComponent } from './settings/notification-settings/notification-settings.component';
import { NotificationsViewComponent } from './notifications-view/notifications-view';
import { OrderCompleteComponent } from './order-complete/order-complete';
import { MyMaterialsComponent } from './my-materials/my-materials';
import { ManageMaterialsComponent } from './manage-materials/manage-materials';
import { VideosCatalogComponent } from './videos-catalog/videos-catalog';
import { VideoViewComponent } from './video-view/video-view';
import { ManageVodComponent } from './manage-vod/manage-vod';
import { ManageVodUploadComponent } from './manage-vod-upload/manage-vod-upload';
import { ManageVodVideoPageComponent } from './manage-vod-video-page/manage-vod-video-page';
import { ManageVodSeriesPageComponent } from './manage-vod-series-page/manage-vod-series-page';
import { ManageVodGrantPageComponent } from './manage-vod-grant-page/manage-vod-grant-page';
import { ManageVideoTagsComponent } from './manage-video-tags/manage-video-tags';
import { MemberOrdersComponent } from './member-orders/member-orders';
import { MemberOrderViewComponent } from './member-order-view/member-order-view';
import { MemberVideoGrantsComponent } from './member-video-grants/member-video-grants';
import { NotFoundComponent } from './not-found/not-found';
import { BecomeAMemberComponent } from './become-a-member/become-a-member';
import { NextGradingComponent } from './next-grading/next-grading';
import { InstructorLicensePurchaseComponent } from './instructor-license-purchase/instructor-license-purchase';
import { SchoolLicensePurchaseComponent } from './school-license-purchase/school-license-purchase';
import { ClassVideoLibraryPurchaseComponent } from './class-video-library-purchase/class-video-library-purchase';
import { ProductViewComponent } from './product-view/product-view';
import { ProductEditComponent } from './product-edit/product-edit';
import { ManageProductsComponent } from './manage-products/manage-products';
import { EventRegistrationsComponent } from './event-registrations/event-registrations';
import { EventRegistrationViewComponent } from './event-registration-view/event-registration-view';
import { MembershipType } from '../../functions/src/data-model/members';
import { APP_VERSION } from './version';
import { NavigationTreeService } from './navigation-tree';
import { AppUpdateService } from './app-update.service';
import { UpdateNotificationComponent } from './update-notification/update-notification.component';
import { ActionQueueDialogComponent } from './action-queue-dialog/action-queue-dialog.component';
import { ActionQueueService } from './action-queue.service';
import { PasswordSetupComponent } from './inline-auth/password-setup.component';
import { AuthCompleteComponent } from './auth-complete/auth-complete';
import { AdminSupportInboxComponent } from './support/admin-support-inbox/admin-support-inbox';
import { AdminSupportThreadComponent } from './support/admin-support-thread/admin-support-thread';
import { MemberSupportComponent } from './support/member-support/member-support';
import { SchoolChatComponent } from './school-chat/school-chat/school-chat';
import { ClassCheckInComponent } from './class-attendance/class-check-in/class-check-in';
import { CalendarCheckInComponent } from './class-attendance/calendar-check-in/calendar-check-in';
import { ClassSpecificCheckInComponent } from './class-attendance/class-specific-check-in/class-specific-check-in';
import {
  AttendanceAdminPageMode,
  ClassAttendanceAdminComponent,
} from './class-attendance/class-attendance-admin/class-attendance-admin';
import { StudentCalendarAttendanceComponent } from './class-attendance/student-calendar-attendance/student-calendar-attendance';
import {
  ClassCalendarOwnerType,
  findLinkedSchoolForInstructorCalendar,
} from '../../functions/src/data-model/class-attendance';
import { AnalyticsService } from './analytics.service';
import { environment } from '../environments/environment';

/**
 * Views that render `<app-password-setup>` themselves: either inside
 * `<app-inline-auth>` (purchase/registration flows) or directly underneath
 * their top `.pill-tabs` / `.header-extension-tabs` bar so the prompt and
 * saved notice never sit above the pill navigation bar.
 */
const VIEWS_WITH_OWN_PASSWORD_SETUP: ReadonlySet<Views> = new Set([
  Views.AuthComplete,
  Views.BecomeAMember,
  Views.NextGrading,
  Views.InstructorLicensePurchase,
  Views.SchoolLicensePurchase,
  Views.ClassVideoLibraryPurchase,
  Views.EventRegister,
  Views.EventView,
  Views.Home,
  Views.MembersArea,
  Views.MembersAreaCategory,
  Views.InstructorsArea,
  Views.InstructorsAreaCategory,
  Views.Articles,
  Views.ArticlesCategory,
  Views.Videos,
  Views.ClassVideoLibrary,
  Views.MemberGradings,
  Views.Notifications,
  Views.ManageVodVideo,
  Views.ManageVodSeries,
  Views.AppNotificationSettings,
  Views.Settings,
  Views.ImportExport,
  Views.MySupport,
  Views.ClassCheckIn,
  Views.SchoolCalendarCheckIn,
  Views.InstructorCalendarCheckIn,
  Views.SchoolAttendance,
  Views.InstructorAttendance,
  Views.SchoolQrCodes,
  Views.InstructorQrCodes,
  Views.ManageOrders,
]);

@Component({
  selector: 'app-root',
  imports: [
    CommonModule,
    FormsModule,
    ReactiveFormsModule,
    FooterComponent,
    IconComponent,
    ImportExportComponent,
    SpinnerComponent,
    FindAnInstructorComponent,
    InstructorViewComponent,
    SchoolListComponent,
    SchoolEditComponent,
    SchoolMembersComponent,
    InstructorStudentsComponent,
    FilteredMembersComponent,
    MemberDetailsComponent,
    FindSchoolComponent,
    SchoolViewComponent,
    HomeComponent,
    ClassCalendarComponent,
    SquarespaceContentComponent,
    SquarespaceArticleComponent,
    SquarespaceArticleEditComponent,
    GradingListComponent,
    GradingViewComponent,
    SettingsComponent,
    EmailNotificationsComponent,
    LoginComponent,
    ClassVideoLibraryComponent,
    MemberGradingsComponent,
    MemberOrdersComponent,
    MemberOrderViewComponent,
    MemberVideoGrantsComponent,
    OrderList,
    OrderView,
    OrderRefundComponent,
    HeaderComponent,
    MemberViewComponent,
    MemberCreateComponent,
    StatisticsComponent,
    EventListComponent,
    EventViewComponent,
    ManageEventsComponent,
    EventEditComponent,
    ProposeEventComponent,
    CompleteProfileComponent,
    DownloadResourceComponent,
    NotificationSettingsComponent,
    NotificationsViewComponent,
    OrderCompleteComponent,
    MyMaterialsComponent,
    ManageMaterialsComponent,
    VideosCatalogComponent,
    VideoViewComponent,
    ManageVodComponent,
    ManageVodUploadComponent,
    ManageVodVideoPageComponent,
    ManageVodSeriesPageComponent,
    ManageVodGrantPageComponent,
    ManageVideoTagsComponent,
    NotFoundComponent,
    BecomeAMemberComponent,
    NextGradingComponent,
    InstructorLicensePurchaseComponent,
    SchoolLicensePurchaseComponent,
    ClassVideoLibraryPurchaseComponent,
    ProductViewComponent,
    ProductEditComponent,
    ManageProductsComponent,
    EventRegistrationsComponent,
    EventRegistrationViewComponent,
    UpdateNotificationComponent,
    ActionQueueDialogComponent,
    PasswordSetupComponent,
    AuthCompleteComponent,
    AdminSupportInboxComponent,
    AdminSupportThreadComponent,
    MemberSupportComponent,
    ClassCheckInComponent,
    CalendarCheckInComponent,
    ClassSpecificCheckInComponent,
    ClassAttendanceAdminComponent,
    StudentCalendarAttendanceComponent,
    SchoolChatComponent,
  ],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App {
  protected title = 'ilc-members-manager';
  protected readonly appVersion = APP_VERSION;
  protected readonly links = environment.links;
  protected readonly ClassCalendarOwnerType = ClassCalendarOwnerType;
  protected readonly AttendanceAdminPageMode = AttendanceAdminPageMode;
  public updateService = inject(AppUpdateService);
  private analyticsService = inject(AnalyticsService);
  public firebaseService = inject(FirebaseStateService);
  public dataService = inject(DataManagerService);
  public findInstructorsService = inject(FindInstructorsService);
  public featureFlags = inject(FeatureFlagsService);
  public actionQueue = inject(ActionQueueService);
  public routingService: RoutingService<AppPathPatterns> =
    inject(RoutingService);
  public navTree = inject(NavigationTreeService);
  public menuOpen = signal(false);

  public isNotFound = computed(() => this.currentView() === null);

  public isPublicPage = computed(() => {
    const view = this.currentView();
    return !!view && PUBLIC_VIEWS.has(view);
  });

  public isMinimalAuthShell = computed(
    () => this.currentView() === Views.AuthComplete,
  );

  public viewRendersOwnPasswordSetup = computed(() => {
    const view = this.currentView();
    return !!view && VIEWS_WITH_OWN_PASSWORD_SETUP.has(view);
  });

  public isLoginPage = computed(() => {
    const view = this.currentView();
    return view === Views.Login || view === Views.Home;
  });

  public isOfflineQueueOpen = computed(() => {
    return this.actionQueue.isDialogOpen() || this.currentView() === Views.OfflineActionQueue;
  });

  /**
   * Chat conversation views lock the outer shell to `100dvh` with no page footer
   * or extra mobile bottom padding so the message timeline scrolls cleanly inside
   * the viewport and the composer stays pinned flush to the bottom.
   * Only active when signed in so the logged-out login screen on `/chat/...` or
   * `/support/...` stays freely scrollable and is never clipped.
   */
  public isChatViewportView = computed(() => {
    if (!this.firebaseService.user()) {
      return false;
    }
    const view = this.currentView();
    return (
      view === Views.SchoolChat ||
      view === Views.SchoolChatChannel ||
      view === Views.SchoolChatThread ||
      view === Views.MySupportThread
    );
  });

  /**
   * Keeps a single `<app-school-chat>` instance mounted across `/chat`,
   * `/chat/:schoolDocId/:channelId`, and `/chat/:schoolDocId/:channelId/:threadId`
   * so switching channels or threads never destroys Firestore listeners or
   * flashes the `@defer` loading spinner.
   */
  public isSchoolChatView = computed(() => {
    const view = this.currentView();
    return (
      view === Views.SchoolChat ||
      view === Views.SchoolChatChannel ||
      view === Views.SchoolChatThread
    );
  });

  public schoolChatRouteSchoolDocId = computed(() => {
    const view = this.currentView();
    if (view === Views.SchoolChatChannel) {
      return this.routingService.signals[Views.SchoolChatChannel].pathVars.schoolDocId();
    }
    if (view === Views.SchoolChatThread) {
      return this.routingService.signals[Views.SchoolChatThread].pathVars.schoolDocId();
    }
    return '';
  });

  public schoolChatRouteChannelId = computed(() => {
    const view = this.currentView();
    if (view === Views.SchoolChatChannel) {
      return this.routingService.signals[Views.SchoolChatChannel].pathVars.channelId();
    }
    if (view === Views.SchoolChatThread) {
      return this.routingService.signals[Views.SchoolChatThread].pathVars.channelId();
    }
    return '';
  });

  public schoolChatRouteThreadId = computed(() => {
    const view = this.currentView();
    if (view === Views.SchoolChatThread) {
      return this.routingService.signals[Views.SchoolChatThread].pathVars.threadId();
    }
    return '';
  });

  onEventTitleLoaded(title: string) {
    this.navTree.loadedEventTitle.set(title);
  }

  onSupportTitleLoaded(title: string) {
    this.navTree.loadedSupportTitle.set(title);
  }

  onChatTitleLoaded(title: string) {
    this.navTree.loadedChatTitle.set(title);
  }

  onCheckInTitleLoaded(title: string) {
    this.navTree.loadedCheckInTitle.set(title);
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent) {
    if (event.defaultPrevented) return;
    const target = event.target as HTMLElement;
    const anchor = target.closest('a');
    if (!anchor) return;

    const href = anchor.getAttribute('href');
    if (!href) return;

    // Legacy hash-routing links (`/#/resources/...`, `#/notifications`) name an
    // app route, not an in-page anchor — they still turn up in older emails and
    // notifications. main.ts rewrites them to their path equivalent, but only on
    // a cold load; a click from inside the app is handled here and never
    // reloads, so without the same rewrite we would `preventDefault` and push
    // `/#/resources/...`, leaving the user on Home with the fragment stuck in
    // the URL.
    const linkPath = href.startsWith('/#/')
      ? href.substring(2)
      : href.startsWith('#/')
        ? href.substring(1)
        : href;

    if (
      !linkPath.startsWith('http') &&
      !linkPath.startsWith('//') &&
      !linkPath.startsWith('#') &&
      !linkPath.startsWith('mailto:') &&
      !linkPath.startsWith('tel:') &&
      !anchor.hasAttribute('download') &&
      anchor.getAttribute('target') !== '_blank' &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      event.button === 0
    ) {
      event.preventDefault();
      let path = linkPath;
      if (path.startsWith('/')) {
        path = path.substring(1);
      }
      const isBack =
        anchor.classList.contains('header-back-btn') ||
        anchor.classList.contains('back-link');
      if (isBack) {
        this.routingService.navigateTo(path, { isBackNavigation: true });
      } else {
        this.routingService.saveCurrentScrollPosition(linkPath);
        this.routingService.navigateTo(path);
      }
    }
  }

  onOrderTitleLoaded(title: string) {
    this.navTree.loadedOrderTitle.set(title);
  }

  onSchoolTitleLoaded(title: string) {
    this.navTree.loadedSchoolTitle.set(title);
  }
  onGradingTitleLoaded(title: string) {
    this.navTree.loadedGradingTitle.set(title);
  }
  onInstructorTitleLoaded(title: string) {
    this.navTree.loadedInstructorTitle.set(title);
  }
  onVideoTitleLoaded(title: string) {
    this.navTree.loadedVideoTitle.set(title);
  }
  onRegistrationTitleLoaded(title: string) {
    this.navTree.loadedRegistrationTitle.set(title);
  }
  // Breadcrumbs, the current view and its title all come from the navigation
  // tree, which the in-page back links are derived from too — see
  // NavigationTreeService. That is what keeps the two in step.
  public breadcrumbs: Signal<Breadcrumb[]> = this.navTree.breadcrumbs;
  public currentView = this.navTree.currentView;
  public currentViewTitle = this.navTree.currentTitle;


  /** Resolved calendar ID for instructor calendar view. */
  instructorCalendarId = computed(() => {
    const instructorId = this.routingService.signals[Views.ClassCalendarView].pathVars.instructorId();
    if (!instructorId) return '';
    const instructor = this.findInstructorsService.instructors.get(instructorId);
    return instructor?.publicClassGoogleCalendarId || '';
  });

  /** Resolved instructor name for the calendar view title. */
  instructorCalendarOwnerName = computed(() => {
    const instructorId = this.routingService.signals[Views.ClassCalendarView].pathVars.instructorId();
    if (!instructorId) return '';
    const instructor = this.findInstructorsService.instructors.get(instructorId);
    return instructor?.name || '';
  });

  /** True when the viewed instructor has opted into Class Check-In. */
  instructorCalendarCheckInEnabled = computed(() => {
    const instructorId = this.routingService.signals[Views.ClassCalendarView].pathVars.instructorId();
    if (!instructorId) return false;
    const instructor = this.findInstructorsService.instructors.get(instructorId);
    return instructor?.classCheckInEnabled === true;
  });

  /** Resolved calendar ID for school calendar view. */
  schoolCalendarId = computed(() => {
    const schoolId = this.routingService.signals[Views.SchoolCalendarView].pathVars.schoolId();
    if (!schoolId) return '';
    const school = this.dataService.schools.get(schoolId);
    return school?.schoolClassGoogleCalendarId || '';
  });

  /** Resolved school name for the calendar view title. */
  schoolCalendarOwnerName = computed(() => {
    const schoolId = this.routingService.signals[Views.SchoolCalendarView].pathVars.schoolId();
    if (!schoolId) return '';
    const school = this.dataService.schools.get(schoolId);
    return school?.schoolName || '';
  });

  /** True when the viewed school has opted into Class Check-In. */
  schoolCalendarCheckInEnabled = computed(() => {
    const schoolId = this.routingService.signals[Views.SchoolCalendarView].pathVars.schoolId();
    if (!schoolId) return false;
    const school = this.dataService.schools.get(schoolId);
    return school?.classCheckInEnabled === true;
  });
  public Views = Views;
  public LoginStatus = LoginStatus;
  public DataServiceState = DataServiceState;
  public jumpToMemberInUrlParams = computed(() => {
    const patternId = this.routingService.matchedPatternId();
    if (
      patternId === Views.SchoolMembers ||
      patternId === Views.ManageMembers ||
      patternId === Views.InstructorStudents ||
      patternId === Views.MyStudents
    ) {
      return this.routingService.signals[patternId].urlParams.jumpTo();
    }
    return '';
  });

  private sawLoggedOutSession = false;

  constructor() {
    this.analyticsService.setAppVersion(this.appVersion);

    effect(() => {
      const loginStatus = this.firebaseService.loginStatus();
      const isLoggedOut = loginStatus === LoginStatus.SignedOut;
      const isLoggedIn = loginStatus === LoginStatus.SignedIn;
      const view = this.routingService.matchedPatternId();
      const currentHref = this.routingService.currentUrl();

      if (view === Views.Articles) {
        this.routingService.navigateToParts(['articles', 'category', 'All']);
        return;
      }

      const isOnPublicPage = !!view && PUBLIC_VIEWS.has(view);
      if (isLoggedOut) {
        this.sawLoggedOutSession = true;
        if (view && !isOnPublicPage && view !== Views.Home && view !== Views.Login) {
          // Remember the exact restricted page the logged-out user tried to visit
          // so any login path (inline auth, /login, or /auth/complete) returns them here.
          let targetPath = '';
          if (currentHref) {
            try {
              const parsed = new URL(currentHref);
              targetPath = `${parsed.pathname}${parsed.search}`;
            } catch {
              targetPath = currentHref;
            }
          } else if (typeof window !== 'undefined') {
            targetPath = `${window.location.pathname}${window.location.search}`;
          }
          if (targetPath) {
            savePendingLoginRedirect(targetPath);
          }
        } else if (isOnPublicPage && view !== Views.AuthComplete) {
          // User intentionally browsed to a public discovery page; drop any earlier restricted redirect.
          clearPendingLoginRedirect();
        }
      } else if (isLoggedIn) {
        const justSignedIn = this.sawLoggedOutSession;
        this.sawLoggedOutSession = false;

        if (view === Views.Login) {
          // After login, redirect to the returnUrl if one was provided
          // (or any remembered restricted page), otherwise go Home.
          // Note: we do NOT clear returnUrl here — mutating a signal inside
          // an effect would re-trigger it before the navigation completes.
          const rawReturnUrl = this.routingService.signals[Views.Login].urlParams.returnUrl();
          const sanitizedReturnUrl = sanitizeInternalReturnPath(rawReturnUrl);
          const pendingRedirect = consumePendingLoginRedirect();
          const target = sanitizedReturnUrl || pendingRedirect;
          if (target) {
            this.routingService.navigateTo(target, { clearUrlParams: true });
          } else {
            this.routingService.navigateToParts(['']);
          }
        } else if (view === Views.Home && justSignedIn) {
          // If the user landed on Home right after signing in from a restricted deep link
          // (e.g. a login bounce or link flow that omitted returnUrl), restore their intended page.
          const pendingRedirect = consumePendingLoginRedirect();
          if (pendingRedirect) {
            this.routingService.navigateTo(pendingRedirect, {
              clearUrlParams: true,
              replaceState: true,
            });
          }
        } else if (view === Views.MembersArea) {
          clearPendingLoginRedirect();
          this.routingService.navigateToParts(['members-area', 'category', 'All']);
        } else if (view === Views.InstructorsArea) {
          clearPendingLoginRedirect();
          this.routingService.navigateToParts(['instructors-area', 'category', 'All']);
        } else if (view && view !== Views.AuthComplete) {
          // Already landed on the requested destination (e.g. inline login right on `/chat/...`).
          clearPendingLoginRedirect();
        }
      }
    });

    // Auto-redirect /calendar/instructor/:id to /calendar/school/:schoolId when
    // the instructor shares the exact same class calendar with a school they
    // manage or are associated with (unless they opted to keep them separate).
    effect(() => {
      if (this.routingService.matchedPatternId() !== Views.ClassCalendarView) return;
      const instructorId =
        this.routingService.signals[Views.ClassCalendarView].pathVars.instructorId();
      if (!instructorId) return;
      const instructor =
        this.findInstructorsService.instructors.get(instructorId) ??
        this.findInstructorsService.instructors
          .entries()
          .find((i) => i.instructorId === instructorId || i.docId === instructorId);
      if (!instructor) return;
      const schools = this.dataService.schools?.entries?.() ?? [];
      const linkedSchool = findLinkedSchoolForInstructorCalendar(instructor, schools);
      if (linkedSchool?.schoolId) {
        this.routingService.navigateTo(
          `/calendar/school/${encodeURIComponent(linkedSchool.schoolId)}`,
          { replaceState: true },
        );
      }
    });

    effect(() => {
      const title = this.currentViewTitle();
      document.title = title ? `${title} | I Liq Chuan Members Portal App` : 'I Liq Chuan Members Portal App';
    });
  }

  public incompleteProfile = computed(() => {
    const user = this.firebaseService.user();
    if (!user || !user.member) return false;
    return (
      (!user.member.name ||
        !user.member.dateOfBirth ||
        !user.member.country)
    );
  });


  public logoutError = signal<string | null>(null);

  public async logout() {
    this.dismissMessages();
    clearPendingLoginRedirect();
    this.routingService.navigateTo('', { clearUrlParams: true });
    const result = await this.firebaseService.logout();
    if (!result.success) {
      console.warn(result.errorCode);
      this.logoutError.set(result.errorCode);
    }
  }

  public currentUrl = computed(() => this.routingService.currentUrl());
  public shareCopied = signal(false);
  private shareTimeout: ReturnType<typeof setTimeout> | null = null;

  public async onSharePage(event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    const url =
      typeof window !== 'undefined'
        ? window.location.href
        : this.currentUrl();
    const title =
      typeof document !== 'undefined' && document.title
        ? document.title
        : 'I Liq Chuan Members Portal App';

    if (typeof navigator !== 'undefined' && navigator.share) {
      try {
        await navigator.share({
          title,
          url,
        });
        this.triggerShareCopied();
        return;
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
      }
    }

    await this.copyUrlToClipboard(url);
  }

  public async copyUrlToClipboard(url: string) {
    let copied = false;
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      navigator.clipboard.writeText
    ) {
      try {
        await navigator.clipboard.writeText(url);
        copied = true;
      } catch {
        copied = false;
      }
    }

    if (!copied && typeof document !== 'undefined') {
      try {
        const textArea = document.createElement('textarea');
        textArea.value = url;
        textArea.style.position = 'fixed';
        textArea.style.opacity = '0';
        document.body.appendChild(textArea);
        textArea.focus();
        textArea.select();
        copied = document.execCommand('copy');
        document.body.removeChild(textArea);
      } catch {
        copied = false;
      }
    }

    if (copied) {
      this.triggerShareCopied();
    }
  }

  private triggerShareCopied() {
    this.shareCopied.set(true);
    if (this.shareTimeout) {
      clearTimeout(this.shareTimeout);
    }
    this.shareTimeout = setTimeout(() => {
      this.shareCopied.set(false);
    }, 2000);
  }

  public dismissMessages() {
    this.logoutError.set(null);
    this.firebaseService.loginError.set(null);
  }

  public reloadPage() {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  }
}
