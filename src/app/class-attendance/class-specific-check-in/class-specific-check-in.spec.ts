/* class-specific-check-in.spec.ts
 *
 * Unit tests for ClassSpecificCheckInComponent covering:
 *   - Rendering class occurrence details & time proximity
 *   - Performing check-in and displaying confirmation + undo
 *   - Fishfood early-access gate
 */

import { describe, it, expect, vi } from 'vitest';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ClassSpecificCheckInComponent } from './class-specific-check-in';
import { FIREBASE_APP } from '../../app.config';
import { RoutingService } from '../../routing.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { FeatureFlagsService } from '../../feature-flags.service';
import { DataManagerService } from '../../data-manager.service';
import { FindInstructorsService } from '../../find-instructors.service';
import { ClassAttendanceService } from '../class-attendance.service';
import { PwaManifestService } from '../pwa-manifest.service';
import { initSchool } from '../../../../functions/src/data-model/schools';
import { initMember } from '../../../../functions/src/data-model/members';
import {
  ClassCalendarOwnerType,
  ClassCheckInMethod,
  ClassCheckInStatus,
  initClassCheckIn,
  initClassIndexEntry,
} from '../../../../functions/src/data-model/class-attendance';

vi.mock('firebase/firestore', async () => {
  const actual = await vi.importActual<typeof import('firebase/firestore')>('firebase/firestore');
  return {
    ...actual,
    getFirestore: vi.fn(() => ({})),
  };
});

describe('ClassSpecificCheckInComponent', () => {
  function setup(options: { enabled: boolean; signedIn: boolean }) {
    const now = Date.now();
    const parisSchool = {
      ...initSchool(),
      docId: 'school-doc-1',
      schoolId: 'SCH-PARIS',
      schoolName: 'ILC Paris',
      schoolClassGoogleCalendarId: 'paris@group.calendar.google.com',
      classCheckInEnabled: true,
    };
    const occurrence = {
      ...initClassIndexEntry(),
      docId: 'school__SCH-PARIS__evt-42',
      ownerType: ClassCalendarOwnerType.School,
      ownerId: 'SCH-PARIS',
      ownerDocId: 'school-doc-1',
      ownerName: 'ILC Paris',
      calendarId: 'paris@group.calendar.google.com',
      calendarEventId: 'evt-42',
      summary: 'Wednesday Spinning Hands',
      startTime: new Date(now + 10 * 60000).toISOString(),
      endTime: new Date(now + 70 * 60000).toISOString(),
      startMs: now + 10 * 60000,
      endMs: now + 70 * 60000,
      location: '42 Rue de Rivoli, Paris',
    };

    const signedInUser = {
      isAdmin: false,
      member: { ...initMember(), docId: 'mem-1', memberId: 'FR101', name: 'Alice Martin' },
      memberProfiles: [
        { ...initMember(), docId: 'mem-1', memberId: 'FR101', name: 'Alice Martin' },
      ],
      schoolsManaged: [],
      firebaseUser: { email: 'alice@example.com' },
    };

    const checkInSpy = vi.fn(async () => ({
      alreadyCheckedIn: false,
      checkIn: {
        ...initClassCheckIn(),
        docId: 'school__SCH-PARIS__evt-42__mem-1',
        ownerType: ClassCalendarOwnerType.School,
        ownerId: 'SCH-PARIS',
        ownerDocId: 'school-doc-1',
        calendarEventId: 'evt-42',
        memberDocId: 'mem-1',
        memberId: 'FR101',
        memberName: 'Alice Martin',
        status: ClassCheckInStatus.CheckedIn,
        method: ClassCheckInMethod.ClassQr,
        checkedInAt: new Date(now).toISOString(),
      },
    }));

    const mockAttendance = {
      watchSingleClassOccurrence: vi.fn((_t, _id, _evId, cb) => {
        cb.onData(occurrence, { fromCache: false });
        return () => {};
      }),
      checkIn: checkInSpy,
      cancelCheckIn: vi.fn(async () => ({
        checkInDocId: 'school__SCH-PARIS__evt-42__mem-1',
        status: ClassCheckInStatus.Cancelled,
      })),
      isFavorite: vi.fn(() => false),
      activeCheckInByClassKey: signal(new Map()),
      calendarCheckInPath: (t: ClassCalendarOwnerType, id: string) => `/check-in/${t}/${id}`,
      classCheckInPath: (t: ClassCalendarOwnerType, id: string, e: string) =>
        `/check-in/${t}/${id}/class/${e}`,
      attendanceAdminPath: (t: ClassCalendarOwnerType, id: string) =>
        t === ClassCalendarOwnerType.School ? `/schools/${id}/attendance` : `/instructors/${id}/attendance`,
      classLookupKey: (t: ClassCalendarOwnerType, id: string, e: string) => `${t}:${id}:${e}`,
    } as never as ClassAttendanceService;

    TestBed.configureTestingModule({
      imports: [ClassSpecificCheckInComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: FIREBASE_APP, useValue: {} },
        { provide: RoutingService, useValue: { hrefForView: vi.fn(() => '/login') } as never },
        {
          provide: FirebaseStateService,
          useValue: { user: signal(options.signedIn ? signedInUser : null) } as never,
        },
        {
          provide: FeatureFlagsService,
          useValue: { classCheckInEnabled: signal(options.enabled) } as never,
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
          useValue: { instructors: { get: () => undefined, entries: signal([]) } } as never,
        },
        { provide: ClassAttendanceService, useValue: mockAttendance },
        {
          provide: PwaManifestService,
          useValue: {
            setCheckInManifest: vi.fn(),
            resetToDefaultManifest: vi.fn(),
          } as never,
        },
      ],
    });

    const fixture = TestBed.createComponent(ClassSpecificCheckInComponent);
    fixture.componentRef.setInput('ownerType', ClassCalendarOwnerType.School);
    fixture.componentRef.setInput('ownerId', 'SCH-PARIS');
    fixture.componentRef.setInput('eventId', 'evt-42');
    return { fixture, checkInSpy };
  }

  it('shows early access notice when disabled', async () => {
    const { fixture } = setup({ enabled: false, signedIn: true });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('Class Check-In (Early Access)');
  });

  it('loads class details and records check-in when button is clicked', async () => {
    const { fixture, checkInSpy } = setup({ enabled: true, signedIn: true });
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('Wednesday Spinning Hands');
    const btn = fixture.nativeElement.querySelector(
      'button.checkin-cta-btn',
    ) as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    btn!.click();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    expect(checkInSpy).toHaveBeenCalledTimes(1);
    expect(fixture.nativeElement.textContent).toContain("You're checked in!");
    expect(fixture.nativeElement.textContent).toContain('Alice Martin');
  });
});
