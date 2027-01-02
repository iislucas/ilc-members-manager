import {
  ApplicationConfig,
  ErrorHandler,
  InjectionToken,
  isDevMode,
  provideBrowserGlobalErrorListeners,
  provideZonelessChangeDetection,
} from '@angular/core';
import { provideServiceWorker } from '@angular/service-worker';
import { AnalyticsErrorHandler } from './analytics-error-handler';
import { FirebaseApp, initializeApp } from 'firebase/app';
import {
  browserLocalPersistence,
  browserPopupRedirectResolver,
  browserSessionPersistence,
  connectAuthEmulator,
  getAuth,
  indexedDBLocalPersistence,
  initializeAuth,
} from 'firebase/auth';
import {
  connectFirestoreEmulator,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'firebase/firestore';
import { connectFunctionsEmulator, getFunctions } from 'firebase/functions';
import { connectStorageEmulator, getStorage } from 'firebase/storage';
import { environment } from '../environments/environment';
import { provideHttpClient } from '@angular/common/http';
import { addUrlParams, pathPattern, pv } from './routing.utils';
import { RoutingConfig } from './routing.service';

export enum Views {
  ClassCalendarView = 'classCalendarView',
  SchoolCalendarView = 'schoolCalendarView',
  ClassVideoLibrary = 'classVideoLibrary',
  FindAnInstructor = 'findAnInstructor',
  InstructorView = 'instructorView',
  FindSchool = 'findSchool',
  SchoolView = 'schoolView',
  Home = 'home',
  ImportExport = 'importExport',
  InstructorsArea = 'instructorsArea',
  InstructorsAreaCategory = 'instructorsAreaCategory',
  InstructorsAreaPost = 'instructorsAreaPost',
  InstructorsAreaPostEdit = 'instructorsAreaPostEdit',
  InstructorsAreaPostNew = 'instructorsAreaPostNew',
  Articles = 'articles',
  ArticlesCategory = 'articlesCategory',
  ArticlesPost = 'articlesPost',
  ArticlesPostEdit = 'articlesPostEdit',
  ArticlesPostNew = 'articlesPostNew',
  InstructorStudents = 'instructorStudents',
  InstructorStudentView = 'instructorStudentView',
  Login = 'login',
  ManageGradings = 'manageGradings',
  GradingView = 'gradingView',
  ManageMembers = 'manageMembers',
  ManageMemberView = 'manageMemberView',
  ManageOrders = 'manageOrders',
  ManageSchools = 'schools',
  ManageSchoolEdit = 'manageSchoolEdit',
  MemberGradings = 'memberGradings',
  MembersArea = 'membersArea',
  MembersAreaCategory = 'membersAreaCategory',
  MembersAreaPost = 'membersAreaPost',
  MembersAreaPostEdit = 'membersAreaPostEdit',
  MembersAreaPostNew = 'membersAreaPostNew',
  MyProfile = 'myProfile',
  MySchools = 'mySchools',
  MySchoolEdit = 'mySchoolEdit',
  MyStudents = 'myStudents',
  MyStudentView = 'myStudentView',
  OrderView = 'orderView',
  OrderRefund = 'orderRefund',
  SchoolMembers = 'schoolMembers',
  SchoolMemberView = 'schoolMemberView',
  Settings = 'settings',
  Statistics = 'statistics',
  NewMember = 'newMember',
  EventsCalendar = 'eventsCalendar',
  EventView = 'eventView',
  EventEdit = 'eventEdit',
  ProposeEvent = 'proposeEvent',
  ManageEvents = 'manageEvents',
  MyEvents = 'myEvents',
  MyEventView = 'myEventView',
  ManageEventView = 'manageEventView',
  MyEventEdit = 'myEventEdit',
  ManageEventEdit = 'manageEventEdit',
  DownloadResource = 'downloadResource',
  UserNotificationSettings = 'userNotificationSettings',
  Notifications = 'notifications',
  OrderComplete = 'orderComplete',
  MyOrders = 'myOrders',
  MyOrderView = 'myOrderView',
  MyVideoGrants = 'myVideoGrants',
  MemberVideoGrants = 'memberVideoGrants',
  MyMaterials = 'myMaterials',
  ManageMaterials = 'manageMaterials',
  Videos = 'videos',
  VideoView = 'videoView',
  ManageVod = 'manageVod',
  ManageVodUpload = 'manageVodUpload',
  ManageVodVideo = 'manageVodVideo',
  ManageVodSeries = 'manageVodSeries',
  ManageVodVideoGrant = 'manageVodVideoGrant',
  ManageVodSeriesGrant = 'manageVodSeriesGrant',
  ManageVideoTags = 'manageVideoTags',
  BecomeAMember = 'becomeAMember',
  NextGrading = 'nextGrading',
  InstructorLicensePurchase = 'instructorLicensePurchase',
  SchoolLicensePurchase = 'schoolLicensePurchase',
  ClassVideoLibraryPurchase = 'classVideoLibraryPurchase',
  EventRegister = 'eventRegister',
  ManageEventRegistrations = 'manageEventRegistrations',
  ManageEventRegistrationsEdit = 'manageEventRegistrationsEdit',
  ManageEventRegistration = 'manageEventRegistration',
  EventRegistrations = 'eventRegistrations',
  EventRegistrationView = 'eventRegistrationView',
  AppNotificationSettings = 'appNotificationSettings',
  OfflineActionQueue = 'offlineActionQueue',
  AuthComplete = 'authComplete',
  MySupport = 'mySupport',
  MySupportThread = 'mySupportThread',
  AdminSupportInbox = 'adminSupportInbox',
  AdminSupportThread = 'adminSupportThread',
  ClassCheckIn = 'classCheckIn',
  SchoolCalendarCheckIn = 'schoolCalendarCheckIn',
  InstructorCalendarCheckIn = 'instructorCalendarCheckIn',
  SchoolClassCheckIn = 'schoolClassCheckIn',
  InstructorClassCheckIn = 'instructorClassCheckIn',
  SchoolAttendance = 'schoolAttendance',
  InstructorAttendance = 'instructorAttendance',
  SchoolQrCodes = 'schoolQrCodes',
  InstructorQrCodes = 'instructorQrCodes',
  SchoolStudentAttendance = 'schoolStudentAttendance',
  InstructorStudentAttendance = 'instructorStudentAttendance',
  SchoolChat = 'schoolChat',
  SchoolChatChannel = 'schoolChatChannel',
  SchoolChatThread = 'schoolChatThread',
}

// Views that are accessible without login.
export const PUBLIC_VIEWS: ReadonlySet<Views> = new Set([
  Views.AuthComplete,
  Views.OfflineActionQueue,
  Views.MySupport,
  Views.ClassCheckIn,
  Views.SchoolCalendarCheckIn,
  Views.InstructorCalendarCheckIn,
  Views.SchoolClassCheckIn,
  Views.InstructorClassCheckIn,
  Views.FindAnInstructor,
  Views.InstructorView,
  Views.FindSchool,
  Views.SchoolView,
  Views.EventsCalendar,
  Views.EventView,
  Views.ClassCalendarView,
  Views.SchoolCalendarView,
  Views.DownloadResource,
  Views.OrderComplete,
  Views.Videos,
  Views.VideoView,
  Views.ClassVideoLibrary,
  Views.BecomeAMember,
  Views.NextGrading,
  Views.InstructorLicensePurchase,
  Views.SchoolLicensePurchase,
  Views.ClassVideoLibraryPurchase,
  Views.EventRegister,
  Views.Articles,
  Views.ArticlesCategory,
  Views.ArticlesPost,
]);

export const memberListPathPatterns = {
  [Views.MyStudents]: addUrlParams(pathPattern`my-students`, [
    { name: 'jumpTo', ephemeral: true }, 'q', 'tag',
    { name: 'sortBy', default: 'lastUpdated' },
    { name: 'sortDir', default: 'desc' },
  ]),
  [Views.SchoolMembers]: addUrlParams(
    pathPattern`school/${pv('schoolId')}/members`,
    [
      { name: 'jumpTo', ephemeral: true }, 'q', 'tag',
      { name: 'sortBy', default: 'lastUpdated' },
      { name: 'sortDir', default: 'desc' },
    ],
  ),
  [Views.InstructorStudents]: addUrlParams(
    pathPattern`instructor/${pv('instructorId')}/students`,
    [
      { name: 'jumpTo', ephemeral: true }, 'q', 'tag',
      { name: 'sortBy', default: 'lastUpdated' },
      { name: 'sortDir', default: 'desc' },
    ],
  ),
};

export type MemberListPathPatterns = typeof memberListPathPatterns;
export type MemberListPathPatternsIds = keyof MemberListPathPatterns;

export const initPathPatterns = {
  ...memberListPathPatterns,
  [Views.Home]: addUrlParams(pathPattern``, [
    'tab',
    { name: 'session_id', ephemeral: true },
    { name: 'welcome', ephemeral: true },
  ]),
  [Views.Login]: addUrlParams(pathPattern`login`, [{ name: 'returnUrl', ephemeral: true }]),
  [Views.AuthComplete]: addUrlParams(pathPattern`auth/complete`, [
    { name: 'returnTo', ephemeral: true },
    { name: 'intent', ephemeral: true },
  ]),
  [Views.ClassCalendarView]: pathPattern`calendar/instructor/${pv('instructorId')}`,
  [Views.SchoolCalendarView]: pathPattern`calendar/school/${pv('schoolId')}`,
  [Views.ImportExport]: addUrlParams(pathPattern`import-export`, ['tab']),
  [Views.FindAnInstructor]: addUrlParams(pathPattern`find-an-instructor`, ['instructorId', 'q']),
  [Views.InstructorView]: pathPattern`instructors/${pv('instructorId')}`,
  [Views.FindSchool]: addUrlParams(pathPattern`find-school`, ['schoolId', 'q']),
  [Views.ManageSchools]: addUrlParams(pathPattern`schools`, [
    'q',
    'instructorId',
    'memberDocId',
  ]),
  [Views.SchoolView]: pathPattern`school-profile/${pv('schoolId')}`,
  [Views.ManageSchoolEdit]: pathPattern`schools/${pv('schoolId')}/edit`,
  [Views.MyProfile]: pathPattern`myProfile`,
  [Views.MyVideoGrants]: pathPattern`my-video-grants`,
  [Views.ManageMembers]: addUrlParams(pathPattern`members`, [
    { name: 'jumpTo', ephemeral: true }, 'q', 'tag',
    { name: 'sortBy', default: 'lastUpdated' },
    { name: 'sortDir', default: 'desc' },
  ]),
  [Views.MemberVideoGrants]: pathPattern`members/${pv('memberId')}/video-grants`,
  [Views.ManageMemberView]: pathPattern`members/${pv('memberId')}`,
  [Views.SchoolMemberView]: pathPattern`school/${pv('schoolId')}/members/${pv('memberId')}`,
  [Views.InstructorStudentView]: pathPattern`instructor/${pv('instructorId')}/students/${pv('memberId')}`,
  [Views.MyStudentView]: pathPattern`my-students/${pv('memberId')}`,
  [Views.MySchools]: addUrlParams(pathPattern`my-schools`, ['q']),
  [Views.MySchoolEdit]: pathPattern`my-schools/${pv('schoolId')}/edit`,
  [Views.MembersArea]: addUrlParams(pathPattern`members-area`, ['category']),
  [Views.MembersAreaCategory]: pathPattern`members-area/category/${pv('category')}`,
  [Views.InstructorsArea]: addUrlParams(pathPattern`instructors-area`, ['category']),
  [Views.InstructorsAreaCategory]: pathPattern`instructors-area/category/${pv('category')}`,
  [Views.Articles]: addUrlParams(pathPattern`articles`, ['category']),
  [Views.ArticlesCategory]: pathPattern`articles/category/${pv('category')}`,
  [Views.ManageGradings]: addUrlParams(pathPattern`gradings`, [
    'tab',
    'event',
    'groupDate',
    'groupInstructor',
    'q',
    'startDate',
    'endDate',
    'status',
    'studentMemberDocId',
    'studentMemberId',
    'instructorId',
    'orderId',
    'unpaid',
    { name: 'sortBy', default: 'lastUpdated' },
    { name: 'sortDir', default: 'desc' },
  ]),
  [Views.GradingView]: addUrlParams(pathPattern`gradings/${pv('gradingId')}`, [{ name: 'from', ephemeral: true }]),
  [Views.MemberGradings]: addUrlParams(pathPattern`my-gradings`, [
    'tab',
    'event',
    'groupDate',
    'groupInstructor',
    'q',
    'startDate',
    'endDate',
    'status',
    'studentMemberDocId',
    'studentMemberId',
    'instructorId',
    'orderId',
    'unpaid',
  ]),
  [Views.Settings]: addUrlParams(pathPattern`settings`, ['tab']),
  [Views.AppNotificationSettings]: addUrlParams(pathPattern`app-notifications`, ['tab', 'subtab', 'mailId']),
  [Views.UserNotificationSettings]: pathPattern`notifications/settings`,
  [Views.Notifications]: addUrlParams(pathPattern`notifications`, ['filter', 'style']),
  [Views.ClassVideoLibrary]: addUrlParams(pathPattern`class-video-library`, [
    'q', 'tag', 'instructorId',
    { name: 'sortBy', default: 'recordedDate' },
    { name: 'sortDir', default: 'desc' },
  ]),
  [Views.ManageOrders]: addUrlParams(pathPattern`orders`, [
    'orderId', 'q', 'startDate', 'endDate', 'status', 'kind',
    { name: 'searchMode', default: 'recent' },
    { name: 'searchField', default: 'email' },
    { name: 'sortBy', default: 'default' },
    { name: 'sortDir', default: 'desc' },
  ]),
  [Views.OrderView]: pathPattern`order-view/${pv('orderId')}`,
  [Views.OrderRefund]: pathPattern`order-view/${pv('orderId')}/refund`,
  [Views.MembersAreaPost]: pathPattern`members-area/post/${pv('blogPostPath')}`,
  [Views.MembersAreaPostEdit]: pathPattern`members-area/post/${pv('blogPostPath')}/edit`,
  [Views.MembersAreaPostNew]: pathPattern`members-area/new`,
  [Views.InstructorsAreaPost]: pathPattern`instructors-area/post/${pv('blogPostPath')}`,
  [Views.InstructorsAreaPostEdit]: pathPattern`instructors-area/post/${pv('blogPostPath')}/edit`,
  [Views.InstructorsAreaPostNew]: pathPattern`instructors-area/new`,
  [Views.ArticlesPost]: pathPattern`articles/post/${pv('blogPostPath')}`,
  [Views.ArticlesPostEdit]: pathPattern`articles/post/${pv('blogPostPath')}/edit`,
  [Views.ArticlesPostNew]: pathPattern`articles/new`,
  [Views.NewMember]: addUrlParams(pathPattern`new-member`, [{ name: 'basePath', ephemeral: true }]),
  [Views.Statistics]: pathPattern`statistics`,
  [Views.EventsCalendar]: addUrlParams(pathPattern`events`, ['q', 'fromDate', 'schoolId', 'instructorId']),
  [Views.EventView]: pathPattern`events/${pv('eventId')}`,
  [Views.MyEventView]: pathPattern`my-events/${pv('eventId')}`,
  [Views.ManageEventView]: pathPattern`manage-events/${pv('eventId')}`,
  [Views.EventEdit]: pathPattern`events/${pv('eventId')}/edit`,
  [Views.MyEventEdit]: pathPattern`my-events/${pv('eventId')}/edit`,
  [Views.ManageEventEdit]: pathPattern`manage-events/${pv('eventId')}/edit`,
  [Views.ProposeEvent]: pathPattern`organise-event`,
  [Views.ManageEvents]: addUrlParams(pathPattern`manage-events`, [
    'q', 'status', 'startDate', 'endDate',
    { name: 'sortBy', default: 'start' },
    { name: 'sortDir', default: 'asc' },
    { name: 'searchMode', default: 'date' },
    { name: 'searchField', default: 'title' },
  ]),
  [Views.MyEvents]: addUrlParams(pathPattern`my-events`, ['q', 'fromDate', 'status', 'sortBy', 'sortDir']),
  [Views.DownloadResource]: pathPattern`resources/${pv('accessLevel')}/${pv('fileName')}`,
  // Standalone Stripe purchase flow. Intentionally not linked from the home
  // page or navigation — reachable directly via its URL.
  [Views.OrderComplete]: addUrlParams(pathPattern`order-complete`, [{ name: 'session_id', ephemeral: true }]),
  [Views.MyOrders]: addUrlParams(pathPattern`my-orders`, ['tab']),
  [Views.MyOrderView]: pathPattern`my-orders/${pv('orderId')}`,
  [Views.MyMaterials]: addUrlParams(pathPattern`my-materials`, [
    'q', 'tag', 'date', 'eventId', 'type', 'location',
  ]),
  [Views.ManageMaterials]: addUrlParams(pathPattern`manage-materials`, [
    'q', 'tag', 'date', 'startDate', 'endDate', 'eventId', 'type', 'instructorId', 'memberId', 'memberDocId', 'location',
  ]),
  [Views.BecomeAMember]: addUrlParams(pathPattern`become-a-member`, [
    { name: 'session_id', ephemeral: true },
    { name: 'step', ephemeral: true },
  ]),
  [Views.NextGrading]: addUrlParams(pathPattern`next-grading`, [
    { name: 'session_id', ephemeral: true },
  ]),
  [Views.InstructorLicensePurchase]: addUrlParams(pathPattern`instructor-license`, [
    { name: 'session_id', ephemeral: true },
  ]),
  [Views.SchoolLicensePurchase]: addUrlParams(pathPattern`school-license`, [
    { name: 'session_id', ephemeral: true },
    'schoolId',
    'tab',
  ]),
  [Views.ClassVideoLibraryPurchase]: addUrlParams(pathPattern`class-video-library-subscription`, [
    { name: 'session_id', ephemeral: true },
  ]),
  [Views.Videos]: addUrlParams(pathPattern`videos`, [
    { name: 'tab', default: 'all' },
    'q', 'tag', 'instructorId', 'tier',
    { name: 'sortBy', default: 'recordedDate' },
    { name: 'sortDir', default: 'desc' },
  ]),
  [Views.VideoView]: addUrlParams(pathPattern`videos/${pv('videoId')}`, [
    { name: 'purchase_success', ephemeral: true },
    { name: 'source', ephemeral: true },
  ]),
  [Views.ManageVod]: addUrlParams(pathPattern`manage-vod`, [
    'q', 'status', 'featured', 'accessTier', 'listing', 'year', 'instructorId', 'videoId',
    { name: 'tab', default: 'series_collections' },
  ]),
  [Views.ManageVodUpload]: pathPattern`manage-vod/upload`,
  [Views.ManageVodVideo]: addUrlParams(pathPattern`manage-vod/video/${pv('videoId')}`, [
    { name: 'tab', default: 'overview' },
  ]),
  [Views.ManageVodSeries]: addUrlParams(pathPattern`manage-vod/series/${pv('seriesId')}`, [
    { name: 'tab', default: 'overview' },
  ]),
  [Views.ManageVodVideoGrant]: pathPattern`manage-vod/video/${pv('videoId')}/grant`,
  [Views.ManageVodSeriesGrant]: pathPattern`manage-vod/series/${pv('seriesId')}/grant`,
  [Views.ManageVideoTags]: pathPattern`manage-video-tags`,
  [Views.EventRegister]: pathPattern`events/${pv('eventId')}/register`,
  [Views.ManageEventRegistrations]: addUrlParams(pathPattern`manage-event-registrations`, ['q']),
  [Views.ManageEventRegistrationsEdit]: pathPattern`manage-event-registrations/${pv('eventId')}`,
  [Views.ManageEventRegistration]: pathPattern`manage-events/${pv('eventId')}/registration`,
  [Views.EventRegistrations]: addUrlParams(pathPattern`events/${pv('eventId')}/registrations`, ['q', 'filter']),
  [Views.EventRegistrationView]: pathPattern`events/${pv('eventId')}/registrations/${pv('registrationId')}`,
  [Views.OfflineActionQueue]: pathPattern`offline-queue`,
  [Views.MySupport]: addUrlParams(pathPattern`support`, ['tab', 'new', 'page', 'subject']),
  [Views.MySupportThread]: pathPattern`support/${pv('threadId')}`,
  [Views.AdminSupportInbox]: addUrlParams(pathPattern`admin/support`, ['tab', 'q']),
  [Views.AdminSupportThread]: pathPattern`admin/support/${pv('threadId')}`,
  [Views.ClassCheckIn]: addUrlParams(pathPattern`check-in`, ['tab']),
  [Views.SchoolCalendarCheckIn]: addUrlParams(pathPattern`check-in/school/${pv('schoolId')}`, ['tab']),
  [Views.InstructorCalendarCheckIn]: addUrlParams(pathPattern`check-in/instructor/${pv('instructorId')}`, ['tab']),
  [Views.SchoolClassCheckIn]: pathPattern`check-in/school/${pv('schoolId')}/class/${pv('eventId')}`,
  [Views.InstructorClassCheckIn]: pathPattern`check-in/instructor/${pv('instructorId')}/class/${pv('eventId')}`,
  [Views.SchoolAttendance]: addUrlParams(pathPattern`schools/${pv('schoolId')}/attendance`, ['tab', 'eventId']),
  [Views.InstructorAttendance]: addUrlParams(pathPattern`instructors/${pv('instructorId')}/attendance`, ['tab', 'eventId']),
  [Views.SchoolQrCodes]: addUrlParams(pathPattern`schools/${pv('schoolId')}/qr-codes`, ['tab']),
  [Views.InstructorQrCodes]: addUrlParams(pathPattern`instructors/${pv('instructorId')}/qr-codes`, ['tab']),
  [Views.SchoolStudentAttendance]: pathPattern`schools/${pv('schoolId')}/attendance/student/${pv('memberDocId')}`,
  [Views.InstructorStudentAttendance]: pathPattern`instructors/${pv('instructorId')}/attendance/student/${pv('memberDocId')}`,
  [Views.SchoolChat]: pathPattern`chat`,
  [Views.SchoolChatChannel]: pathPattern`chat/${pv('schoolDocId')}/${pv('channelId')}`,
  [Views.SchoolChatThread]: pathPattern`chat/${pv('schoolDocId')}/${pv('channelId')}/${pv('threadId')}`,
};

// Santiy check for type correctness...
addUrlParams(pathPattern`school/${pv('schoolId')}/members`, []).pathVars
  .schoolId;
addUrlParams(pathPattern`school/${pv('schoolId')}/members`, ['jumpTo'])
  .urlParams.jumpTo;
addUrlParams(pathPattern`school/${pv('schoolId')}/members`, [{ name: 'jumpTo', ephemeral: true }])
  .urlParams.jumpTo;
addUrlParams(pathPattern`school/${pv('schoolId')}/members`, ['jumpTo'])
  .pathVars.schoolId;

export type AppPathPatterns = typeof initPathPatterns;
export type PathPatternsIds = keyof typeof initPathPatterns;

// Defines the injection tag (global namespace)
export const ROUTING_CONFIG = new InjectionToken<
  RoutingConfig<AppPathPatterns>
>('routing.config');

export const FIREBASE_APP = new InjectionToken<FirebaseApp>('firebase.app');

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    { provide: ErrorHandler, useClass: AnalyticsErrorHandler },
    provideZonelessChangeDetection(),
    provideHttpClient(),
    {
      provide: ROUTING_CONFIG,
      useValue: { validPathPatterns: initPathPatterns },
    },
    {
      provide: FIREBASE_APP,
      // Eager IIFE: initializeApp registers the default Firebase app at module-load
      // time, which is required by services that call getFirestore() with no arguments.
      // Emulator connections are also set up here, before any service accesses Firestore.
      useValue: (() => {
        const app = initializeApp(environment.firebase);
        // Register Firebase Auth on `app` BEFORE `initializeFirestore(..., persistentMultipleTabManager())`.
        // Otherwise `@firebase/firestore`'s `FirebaseAuthCredentialsProvider` may start its multi-tab
        // primary Watch stream in unauthenticated mode before Angular instantiates `FirebaseStateService`,
        // causing secondary tabs to receive spurious `Missing or insufficient permissions` rejections.
        // Configuring `browserLocalPersistence` upfront also syncs auth state across tabs via `localStorage`
        // without an async post-init `setPersistence()` swap.
        let auth: ReturnType<typeof getAuth> | undefined;
        try {
          if (
            typeof browserLocalPersistence === 'function' &&
            typeof browserPopupRedirectResolver === 'function'
          ) {
            const persistence = [
              browserLocalPersistence,
              indexedDBLocalPersistence,
              browserSessionPersistence,
            ].filter((p) => typeof p === 'function');
            auth = initializeAuth(app, {
              persistence,
              popupRedirectResolver: browserPopupRedirectResolver,
            });
          } else {
            auth = getAuth(app);
          }
        } catch {
          try {
            auth = getAuth(app);
          } catch {
            auth = undefined;
          }
        }

        let firestore: ReturnType<typeof getFirestore>;
        if (environment.useEmulator) {
          // Keep emulator Firestore state in memory so `pnpm start:emulator` never shares or
          // pollutes the persistent `firestore/[DEFAULT]/<projectId>/main` IndexedDB cache
          // used by `pnpm start` against live Firestore on `localhost:4200`.
          firestore = getFirestore(app);
        } else {
          try {
            firestore = initializeFirestore(app, {
              localCache: persistentLocalCache({
                tabManager: persistentMultipleTabManager(),
              }),
            });
          } catch {
            firestore = getFirestore(app);
          }
        }

        if (environment.useEmulator) {
          connectFirestoreEmulator(firestore, 'localhost', 8080);
          connectAuthEmulator(auth ?? getAuth(app), 'http://127.0.0.1:9099', { disableWarnings: true });
          connectFunctionsEmulator(getFunctions(app), 'localhost', 5001);
          connectStorageEmulator(getStorage(app), 'localhost', 9199);
        }
        return app;
      })(),
    },
    provideServiceWorker('ngsw-worker.js', {
      enabled: !isDevMode(),
      registrationStrategy: 'registerWhenStable:30000',
    }),
  ],
};
