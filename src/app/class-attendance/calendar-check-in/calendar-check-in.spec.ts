/* calendar-check-in.spec.ts
 *
 * Unit tests for CalendarCheckInComponent covering:
 *   - Dynamic PWA manifest setup on load and reset on destroy
 *   - Rendering ranked calendar classes with links to class-specific check-in URLs
 *   - Fishfood early-access gate when disabled
 */

import { describe, it, expect, vi } from 'vitest';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CalendarCheckInComponent, CalendarCheckInTab } from './calendar-check-in';
import { FIREBASE_APP, Views } from '../../app.config';
import { RoutingService } from '../../routing.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { FeatureFlagsService } from '../../feature-flags.service';
import { DataManagerService } from '../../data-manager.service';
import { FindInstructorsService } from '../../find-instructors.service';
import { ClassAttendanceService } from '../class-attendance.service';
import { PwaManifestService } from '../pwa-manifest.service';
import { initSchool } from '../../../../functions/src/data-model/schools';
import { initInstructor } from '../../../../functions/src/data-model/members';
import {
  ClassCalendarOwnerType,
  ClassIndexEntry,
  initClassIndexEntry,
} from '../../../../functions/src/data-model/class-attendance';

vi.mock('firebase/firestore', async () => {
  const actual = await vi.importActual<typeof import('firebase/firestore')>('firebase/firestore');
  return {
    ...actual,
    getFirestore: vi.fn(() => ({})),
  };
});

describe('CalendarCheckInComponent', () => {
  function setup(
    enabled: boolean,
    options?: {
      initialTab?: string;
      ownerType?: ClassCalendarOwnerType;
      ownerId?: string;
      separateFromSchool?: boolean;
    },
  ) {
    const now = Date.now();
    const tabSignal = signal(options?.initialTab ?? '');
    const navigateTo = vi.fn();
    const parisSchool = {
      ...initSchool(),
      docId: 'school-doc-1',
      schoolId: 'SCH-PARIS',
      schoolName: 'ILC Paris',
      schoolCity: 'Paris',
      schoolCountry: 'France',
      schoolClassGoogleCalendarId: 'paris@group.calendar.google.com',
      classCheckInEnabled: true,
      ownerInstructorId: '197',
    };

    const instructorLucas = {
      ...initInstructor(),
      docId: 'inst-doc-197',
      instructorId: '197',
      name: 'Lucas Dixon',
      publicClassGoogleCalendarId: 'paris@group.calendar.google.com',
      classCheckInEnabled: true,
      classCheckInSeparateFromSchool: options?.separateFromSchool ?? false,
    };

    const sampleClasses: ClassIndexEntry[] = [
      {
        ...initClassIndexEntry(),
        docId: 'school__SCH-PARIS__evt-now',
        ownerType: ClassCalendarOwnerType.School,
        ownerId: 'SCH-PARIS',
        ownerDocId: 'school-doc-1',
        ownerName: 'ILC Paris',
        calendarId: 'paris@group.calendar.google.com',
        calendarEventId: 'evt-now',
        summary: 'Evening Push Hands',
        startTime: new Date(now - 10 * 60000).toISOString(),
        endTime: new Date(now + 50 * 60000).toISOString(),
        startMs: now - 10 * 60000,
        endMs: now + 50 * 60000,
        location: '42 Rue de Rivoli, Paris',
      },
      {
        ...initClassIndexEntry(),
        docId: 'school__SCH-PARIS__evt-past',
        ownerType: ClassCalendarOwnerType.School,
        ownerId: 'SCH-PARIS',
        ownerDocId: 'school-doc-1',
        ownerName: 'ILC Paris',
        calendarId: 'paris@group.calendar.google.com',
        calendarEventId: 'evt-past',
        summary: 'Yesterday Forms',
        startTime: new Date(now - 26 * 3600000).toISOString(),
        endTime: new Date(now - 25 * 3600000).toISOString(),
        startMs: now - 26 * 3600000,
        endMs: now - 25 * 3600000,
        location: '42 Rue de Rivoli, Paris',
      },
    ];

    const mockPwa = {
      setCheckInManifest: vi.fn(),
      resetToDefaultManifest: vi.fn(),
      isStandalone: signal(false),
      canPromptInstall: signal(false),
      isIosSafari: signal(false),
    } as never as PwaManifestService;

    const mockAttendance = {
      watchIndexedClassesForOwner: vi.fn((_t, _id, cb) => {
        cb.onData(sampleClasses, { fromCache: false });
        return () => {};
      }),
      loadLiveCalendarClasses: vi.fn(async () => sampleClasses),
      isFavorite: vi.fn(() => false),
      activeCheckInByClassKey: signal(new Map()),
      mySummaryByOwnerKey: signal(new Map()),
      calendarCheckInPath: (t: ClassCalendarOwnerType, id: string) => `/check-in/${t}/${id}`,
      classCheckInPath: (t: ClassCalendarOwnerType, id: string, e: string) =>
        `/check-in/${t}/${id}/class/${e}`,
      attendanceAdminPath: (t: ClassCalendarOwnerType, id: string) =>
        t === ClassCalendarOwnerType.School ? `/schools/${id}/attendance` : `/instructors/${id}/attendance`,
      studentAttendancePath: (t: ClassCalendarOwnerType, id: string, m: string) =>
        `/${t === ClassCalendarOwnerType.School ? 'schools' : 'instructors'}/${id}/attendance/student/${m}`,
      balanceStatusLabel: () => 'No balance tracked',
      balanceStatusTone: () => 'neutral',
      classLookupKey: (t: ClassCalendarOwnerType, id: string, e: string) => `${t}:${id}:${e}`,
    } as never as ClassAttendanceService;

    TestBed.configureTestingModule({
      imports: [CalendarCheckInComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: FIREBASE_APP, useValue: {} },
        {
          provide: RoutingService,
          useValue: {
            signals: {
              [Views.SchoolCalendarCheckIn]: { urlParams: { tab: tabSignal } },
              [Views.InstructorCalendarCheckIn]: { urlParams: { tab: tabSignal } },
            },
            hrefForView: vi.fn(() => '/login'),
            navigateTo,
          } as never,
        },
        {
          provide: FirebaseStateService,
          useValue: {
            user: signal(null),
            offerPasswordSetup: signal(false),
            passwordSavedNotice: signal(false),
            completedEmailLinkSignIn: signal(null),
          } as never,
        },
        {
          provide: FeatureFlagsService,
          useValue: { classCheckInEnabled: signal(enabled) } as never,
        },
        {
          provide: DataManagerService,
          useValue: {
            schools: {
              get: (id: string) => (id === 'SCH-PARIS' ? parisSchool : undefined),
              entries: signal([parisSchool]),
            },
          } as never,
        },
        {
          provide: FindInstructorsService,
          useValue: {
            instructors: {
              get: (id: string) => (id === '197' ? instructorLucas : undefined),
              entries: signal([instructorLucas]),
            },
          } as never,
        },
        { provide: ClassAttendanceService, useValue: mockAttendance },
        { provide: PwaManifestService, useValue: mockPwa },
      ],
    });

    const fixture = TestBed.createComponent(CalendarCheckInComponent);
    fixture.componentRef.setInput(
      'ownerType',
      options?.ownerType ?? ClassCalendarOwnerType.School,
    );
    fixture.componentRef.setInput('ownerId', options?.ownerId ?? 'SCH-PARIS');
    return { fixture, mockPwa, mockAttendance, tabSignal, navigateTo };
  }

  it('shows early access notice when disabled', async () => {
    const { fixture } = setup(false);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('Class Check-In (Early Access)');
  });

  it('sets calendar-specific PWA manifest and separates Forthcoming Classes from Past Classes in the top pill bar', async () => {
    const { fixture, mockPwa, tabSignal } = setup(true);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    expect(mockPwa.setCheckInManifest).toHaveBeenCalledWith({
      ownerType: ClassCalendarOwnerType.School,
      ownerId: 'SCH-PARIS',
      ownerName: 'ILC Paris',
    });

    // Default tab shows Forthcoming Classes only
    const forthcomingHtml = fixture.nativeElement.innerHTML as string;
    expect(forthcomingHtml).toContain('Forthcoming Classes');
    expect(forthcomingHtml).toContain('Past Classes');
    expect(forthcomingHtml).toContain('Evening Push Hands');
    expect(forthcomingHtml).toContain('/check-in/school/SCH-PARIS/class/evt-now');
    expect(forthcomingHtml).toContain('Happening now');
    expect(forthcomingHtml).not.toContain('Yesterday Forms');

    // Switching to Past Classes tab shows past classes only
    tabSignal.set(CalendarCheckInTab.Past);
    fixture.detectChanges();
    const pastHtml = fixture.nativeElement.innerHTML as string;
    expect(pastHtml).toContain('Yesterday Forms');
    expect(pastHtml).not.toContain('Evening Push Hands');

    fixture.destroy();
    expect(mockPwa.resetToDefaultManifest).toHaveBeenCalled();
  });

  it('auto-redirects instructor check-in to the shared managed school unless classCheckInSeparateFromSchool is true', async () => {
    const { fixture, navigateTo, mockPwa } = setup(true, {
      ownerType: ClassCalendarOwnerType.Instructor,
      ownerId: '197',
      separateFromSchool: false,
    });
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    expect(navigateTo).toHaveBeenCalledWith('/check-in/school/SCH-PARIS', {
      replaceState: true,
    });
    expect(mockPwa.setCheckInManifest).toHaveBeenCalledWith({
      ownerType: ClassCalendarOwnerType.School,
      ownerId: 'SCH-PARIS',
      ownerName: 'ILC Paris',
    });
  });

  it('keeps instructor check-in separate when classCheckInSeparateFromSchool is true', async () => {
    const { fixture, navigateTo, mockPwa } = setup(true, {
      ownerType: ClassCalendarOwnerType.Instructor,
      ownerId: '197',
      separateFromSchool: true,
    });
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    expect(navigateTo).not.toHaveBeenCalled();
    expect(mockPwa.setCheckInManifest).toHaveBeenCalledWith({
      ownerType: ClassCalendarOwnerType.Instructor,
      ownerId: '197',
      ownerName: 'Lucas Dixon',
    });
  });
});
