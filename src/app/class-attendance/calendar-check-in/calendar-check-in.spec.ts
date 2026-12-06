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
import { CalendarCheckInComponent } from './calendar-check-in';
import { FIREBASE_APP, Views } from '../../app.config';
import { RoutingService } from '../../routing.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { FeatureFlagsService } from '../../feature-flags.service';
import { DataManagerService } from '../../data-manager.service';
import { FindInstructorsService } from '../../find-instructors.service';
import { ClassAttendanceService } from '../class-attendance.service';
import { PwaManifestService } from '../pwa-manifest.service';
import { initSchool } from '../../../../functions/src/data-model/schools';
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
  function setup(enabled: boolean) {
    const now = Date.now();
    const parisSchool = {
      ...initSchool(),
      docId: 'school-doc-1',
      schoolId: 'SCH-PARIS',
      schoolName: 'ILC Paris',
      schoolCity: 'Paris',
      schoolCountry: 'France',
      schoolClassGoogleCalendarId: 'paris@group.calendar.google.com',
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
    ];

    const mockPwa = {
      setCheckInManifest: vi.fn(),
      resetToDefaultManifest: vi.fn(),
      isStandalone: signal(false),
      canPromptInstall: signal(false),
      isIosSafari: signal(false),
    } as never as PwaManifestService;

    const mockAttendance = {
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
          useValue: { hrefForView: vi.fn(() => '/login') } as never,
        },
        { provide: FirebaseStateService, useValue: { user: signal(null) } as never },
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
            instructors: { get: () => undefined, entries: signal([]) },
          } as never,
        },
        { provide: ClassAttendanceService, useValue: mockAttendance },
        { provide: PwaManifestService, useValue: mockPwa },
      ],
    });

    const fixture = TestBed.createComponent(CalendarCheckInComponent);
    fixture.componentRef.setInput('ownerType', ClassCalendarOwnerType.School);
    fixture.componentRef.setInput('ownerId', 'SCH-PARIS');
    return { fixture, mockPwa, mockAttendance };
  }

  it('shows early access notice when disabled', async () => {
    const { fixture } = setup(false);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('Class Check-In (Early Access)');
  });

  it('sets calendar-specific PWA manifest and links each class to its class-specific check-in URL', async () => {
    const { fixture, mockPwa } = setup(true);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    expect(mockPwa.setCheckInManifest).toHaveBeenCalledWith({
      ownerType: ClassCalendarOwnerType.School,
      ownerId: 'SCH-PARIS',
      ownerName: 'ILC Paris',
    });

    const html = fixture.nativeElement.innerHTML as string;
    expect(html).toContain('Evening Push Hands');
    expect(html).toContain('/check-in/school/SCH-PARIS/class/evt-now');
    expect(html).toContain('Happening now');

    fixture.destroy();
    expect(mockPwa.resetToDefaultManifest).toHaveBeenCalled();
  });
});
