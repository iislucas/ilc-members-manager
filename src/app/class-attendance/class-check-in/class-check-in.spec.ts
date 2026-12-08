/* class-check-in.spec.ts
 *
 * Unit tests for ClassCheckInComponent covering:
 *   - Fishfood feature flag gate (early access notice when disabled)
 *   - Default tab selection (Favorites when favorites exist; Check-In Now when empty)
 *   - Explicit `?tab=` URL override
 */

import { describe, it, expect, vi } from 'vitest';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ClassCheckInComponent, ClassCheckInTab } from './class-check-in';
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
import { Views } from '../../app.config';
import { initMember } from '../../../../functions/src/data-model/members';
import {
  CheckInPreferences,
  ClassBalanceStatus,
  ClassCalendarOwnerType,
  ClassCheckInStatus,
  initCheckInPreferences,
  initClassCheckIn,
  initStudentCalendarAttendanceSummary,
  StudentCalendarAttendanceSummary,
} from '../../../../functions/src/data-model/class-attendance';

function setupComponent(options: {
  enabled: boolean;
  favoritesCount: number;
  urlTab?: string;
  signedIn?: boolean;
}) {
  const tabSignal = signal(options.urlTab || '');
  const prefs: CheckInPreferences = {
    ...initCheckInPreferences(),
    useGeolocation: false,
    favorites:
      options.favoritesCount > 0
        ? [
            {
              key: 'school:SCH-PARIS',
              ownerType: ClassCalendarOwnerType.School,
              ownerId: 'SCH-PARIS',
              ownerDocId: 'school-doc-1',
              ownerName: 'ILC Paris',
              calendarId: 'paris@group.calendar.google.com',
              addedAt: '2026-12-05T10:00:00Z',
            },
          ]
        : [],
  };

  const sampleSummary: StudentCalendarAttendanceSummary = {
    ...initStudentCalendarAttendanceSummary(),
    docId: 'school__SCH-PARIS__mem-1',
    ownerType: ClassCalendarOwnerType.School,
    ownerId: 'SCH-PARIS',
    ownerDocId: 'school-doc-1',
    ownerName: 'ILC Paris',
    memberDocId: 'mem-1',
    memberId: 'FR101',
    memberName: 'Alice Martin',
    totalClassesAttended: 4,
    totalClassesGranted: 5,
    classesUsedFromCredits: 4,
    remainingClassCredits: 1,
    balanceStatus: ClassBalanceStatus.CreditsLow,
    lastAttendedDate: '2026-12-05',
  };

  const sampleCheckIn = {
    ...initClassCheckIn(),
    docId: 'school__SCH-PARIS__evt-1__mem-1',
    ownerType: ClassCalendarOwnerType.School,
    ownerId: 'SCH-PARIS',
    ownerDocId: 'school-doc-1',
    ownerName: 'ILC Paris',
    calendarEventId: 'evt-1',
    classSummary: 'Tuesday Forms',
    classStartTime: '2026-12-05T18:00:00Z',
    classStartMs: Date.parse('2026-12-05T18:00:00Z'),
    classDate: '2026-12-05',
    memberDocId: 'mem-1',
    memberName: 'Alice Martin',
    status: ClassCheckInStatus.CheckedIn,
  };

  const mockRouting = {
    signals: {
      [Views.ClassCheckIn]: {
        urlParams: { tab: tabSignal },
      },
    },
    hrefForView: vi.fn(() => '/login'),
    navigateTo: vi.fn(),
  } as never as RoutingService<never>;

  const mockUser = options.signedIn
    ? {
        isAdmin: false,
        member: { ...initMember(), docId: 'mem-1', name: 'Alice Martin' },
        memberProfiles: [],
        schoolsManaged: [],
        firebaseUser: { email: 'alice@example.com' },
      }
    : null;

  const mockFirebaseState = {
    user: signal(mockUser),
    offerPasswordSetup: signal(false),
    passwordSavedNotice: signal(false),
    completedEmailLinkSignIn: signal(null),
  } as never as FirebaseStateService;

  const mockFeatureFlags = {
    classCheckInEnabled: signal(options.enabled),
    classCheckInRollout: signal({ icon: 'fishfood' as const, label: 'Fishfood' }),
  } as never as FeatureFlagsService;

  const mockDataService = {
    schools: { entries: signal([]), loading: signal(false) },
  } as never as DataManagerService;

  const mockFindInstructors = {
    instructors: { entries: signal([]), loading: signal(false) },
  } as never as FindInstructorsService;

  const summaries = options.signedIn ? [sampleSummary] : [];
  const summaryMap = new Map(summaries.map((s) => [`${s.ownerType}:${s.ownerId}`, s]));

  const mockAttendance = {
    preferences: signal(prefs),
    preferencesLoaded: signal(true),
    favoriteKeys: signal(new Set(prefs.favorites.map((f) => f.key))),
    myRecentCheckIns: signal(options.signedIn ? [sampleCheckIn] : []),
    myAttendanceSummaries: signal(summaries),
    mySummaryByOwnerKey: signal(summaryMap),
    myAttentionSummaries: signal(summaries),
    activeCheckInByClassKey: signal(new Map()),
    userCoords: signal(null),
    geolocationStatus: signal(GeolocationStatus.Idle),
    watchIndexedClassesWindow: vi.fn((opts) => {
      opts.onData([], { fromCache: false });
      return () => {};
    }),
    requestUserLocation: vi.fn(async () => null),
    isFavorite: vi.fn(() => false),
    calendarCheckInPath: (t: ClassCalendarOwnerType, id: string) => `/check-in/${t}/${id}`,
    classCheckInPath: (t: ClassCalendarOwnerType, id: string, e: string) =>
      `/check-in/${t}/${id}/class/${e}`,
    studentAttendancePath: (t: ClassCalendarOwnerType, id: string, m: string) =>
      `/${t === ClassCalendarOwnerType.School ? 'schools' : 'instructors'}/${id}/attendance/student/${m}`,
    balanceStatusLabel: (s: StudentCalendarAttendanceSummary) =>
      `${s.remainingClassCredits} class left (low)`,
    balanceStatusTone: () => BalanceBadgeTone.Warning,
    classLookupKey: (t: ClassCalendarOwnerType, id: string, e: string) => `${t}:${id}:${e}`,
  } as never as ClassAttendanceService;

  const mockPwaManifest = {
    setCheckInManifest: vi.fn(),
    resetToDefaultManifest: vi.fn(),
    isStandalone: signal(false),
    canPromptInstall: signal(false),
    isIosSafari: signal(false),
  } as never as PwaManifestService;

  TestBed.configureTestingModule({
    imports: [ClassCheckInComponent],
    providers: [
      { provide: RoutingService, useValue: mockRouting },
      { provide: FirebaseStateService, useValue: mockFirebaseState },
      { provide: FeatureFlagsService, useValue: mockFeatureFlags },
      { provide: DataManagerService, useValue: mockDataService },
      { provide: FindInstructorsService, useValue: mockFindInstructors },
      { provide: ClassAttendanceService, useValue: mockAttendance },
      { provide: PwaManifestService, useValue: mockPwaManifest },
    ],
  });

  const fixture = TestBed.createComponent(ClassCheckInComponent);
  fixture.detectChanges();
  return { fixture, component: fixture.componentInstance, mockPwaManifest };
}

describe('ClassCheckInComponent', () => {
  it('shows early access notice when ClassCheckIn fishfood flag is disabled', () => {
    const { fixture } = setupComponent({ enabled: false, favoritesCount: 0 });
    expect(fixture.nativeElement.textContent).toContain('Class Check-In (Early Access)');
    expect(fixture.nativeElement.querySelector('.pill-tabs')).toBeNull();
  });

  it('defaults to Check-In Now tab when the user has no favorites', () => {
    const { fixture } = setupComponent({ enabled: true, favoritesCount: 0 });
    const activeTab = fixture.nativeElement.querySelector('.pill-tab.active');
    expect(activeTab?.textContent?.trim()).toBe('Check-In Now');
  });

  it('defaults to Favorites tab when the user has at least one favorite', () => {
    const { fixture } = setupComponent({ enabled: true, favoritesCount: 1 });
    const activeTab = fixture.nativeElement.querySelector('.pill-tab.active');
    expect(activeTab?.textContent?.trim()).toContain('Favorites');
    expect(fixture.nativeElement.textContent).toContain('ILC Paris');
  });

  it('respects an explicit ?tab=settings URL parameter', () => {
    const { fixture } = setupComponent({
      enabled: true,
      favoritesCount: 1,
      urlTab: ClassCheckInTab.Settings,
    });
    const activeTab = fixture.nativeElement.querySelector('.pill-tab.active');
    expect(activeTab?.textContent?.trim()).toBe('Settings');
  });

  it('renders per-calendar balances and attended classes on the My Attendance tab', () => {
    const { fixture } = setupComponent({
      enabled: true,
      favoritesCount: 1,
      urlTab: ClassCheckInTab.History,
      signedIn: true,
    });
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('My Class Balances');
    expect(text).toContain('ILC Paris');
    expect(text).toContain('1 class left (low)');
    expect(text).toContain('Tuesday Forms');
    expect(text).not.toContain('ortTi');
    expect(text).toMatch(/\d{1,2}:\d{2}\s*(AM|PM)/i);
  });
});
