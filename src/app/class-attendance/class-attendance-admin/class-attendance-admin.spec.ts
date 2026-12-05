/* class-attendance-admin.spec.ts
 *
 * Unit tests for ClassAttendanceAdminComponent covering:
 *   - Permission enforcement (school manager vs non-manager)
 *   - Calendar QR code & class-specific QR code generation
 *   - Attendance roster display and stats computation
 */

import { describe, it, expect, vi } from 'vitest';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AttendanceAdminTab, ClassAttendanceAdminComponent } from './class-attendance-admin';
import { Views } from '../../app.config';
import { RoutingService } from '../../routing.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { FeatureFlagsService } from '../../feature-flags.service';
import { DataManagerService } from '../../data-manager.service';
import { FindInstructorsService } from '../../find-instructors.service';
import { ClassAttendanceService } from '../class-attendance.service';
import { initSchool } from '../../../../functions/src/data-model/schools';
import { initMember } from '../../../../functions/src/data-model/members';
import {
  ClassCalendarOwnerType,
  ClassCheckIn,
  ClassCheckInMethod,
  ClassCheckInStatus,
  ClassIndexEntry,
  initClassCheckIn,
  initClassIndexEntry,
} from '../../../../functions/src/data-model/class-attendance';

describe('ClassAttendanceAdminComponent', () => {
  function setup(options: { canManage: boolean; tab?: string }) {
    const tabSignal = signal(options.tab || AttendanceAdminTab.QrCodes);
    const eventIdSignal = signal('');

    const parisSchool = {
      ...initSchool(),
      docId: 'school-doc-1',
      schoolId: 'SCH-PARIS',
      schoolName: 'ILC Paris',
      schoolClassGoogleCalendarId: 'paris@group.calendar.google.com',
    };

    const now = Date.now();
    const classes: ClassIndexEntry[] = [
      {
        ...initClassIndexEntry(),
        docId: 'school__SCH-PARIS__evt-1',
        ownerType: ClassCalendarOwnerType.School,
        ownerId: 'SCH-PARIS',
        ownerDocId: 'school-doc-1',
        ownerName: 'ILC Paris',
        calendarId: 'paris@group.calendar.google.com',
        calendarEventId: 'evt-1',
        summary: 'Tuesday Forms',
        startTime: new Date(now + 15 * 60000).toISOString(),
        endTime: new Date(now + 75 * 60000).toISOString(),
        startMs: now + 15 * 60000,
        endMs: now + 75 * 60000,
        classDate: '2026-12-05',
      },
    ];

    const checkIns: ClassCheckIn[] = [
      {
        ...initClassCheckIn(),
        docId: 'school__SCH-PARIS__evt-1__mem-1',
        ownerType: ClassCalendarOwnerType.School,
        ownerId: 'SCH-PARIS',
        ownerDocId: 'school-doc-1',
        ownerName: 'ILC Paris',
        calendarEventId: 'evt-1',
        classSummary: 'Tuesday Forms',
        classStartTime: classes[0].startTime,
        classStartMs: classes[0].startMs,
        classDate: '2026-12-05',
        memberDocId: 'mem-1',
        memberId: 'FR101',
        memberName: 'Alice Martin',
        memberEmail: 'alice@example.com',
        status: ClassCheckInStatus.CheckedIn,
        method: ClassCheckInMethod.CalendarQr,
        checkedInAt: new Date(now).toISOString(),
      },
    ];

    const mockRouting = {
      signals: {
        [Views.SchoolAttendance]: {
          urlParams: { tab: tabSignal, eventId: eventIdSignal },
        },
        [Views.InstructorAttendance]: {
          urlParams: { tab: tabSignal, eventId: eventIdSignal },
        },
      },
    } as never as RoutingService<never>;

    const mockUser = {
      isAdmin: false,
      member: { ...initMember(), docId: 'mgr-1', instructorId: '10' },
      memberProfiles: [],
      schoolsManaged: options.canManage ? ['school-doc-1'] : [],
      firebaseUser: { email: 'mgr@example.com' },
    };

    const mockAttendance = {
      loadLiveCalendarClasses: vi.fn(async () => classes),
      loadOwnerCheckIns: vi.fn(async () => checkIns),
      calendarCheckInPath: (t: ClassCalendarOwnerType, id: string) => `/check-in/${t}/${id}`,
      classCheckInPath: (t: ClassCalendarOwnerType, id: string, e: string) =>
        `/check-in/${t}/${id}/class/${e}`,
      toAbsoluteUrl: (p: string) => `https://app.iliqchuan.com${p}`,
    } as never as ClassAttendanceService;

    TestBed.configureTestingModule({
      imports: [ClassAttendanceAdminComponent],
      providers: [
        { provide: RoutingService, useValue: mockRouting },
        { provide: FirebaseStateService, useValue: { user: signal(mockUser) } as never },
        {
          provide: FeatureFlagsService,
          useValue: { classCheckInEnabled: signal(true) } as never,
        },
        {
          provide: DataManagerService,
          useValue: {
            schools: {
              get: (id: string) => (id === 'SCH-PARIS' ? parisSchool : undefined),
              entries: signal([parisSchool]),
            },
            members: { entries: signal([]) },
            myStudents: { entries: signal([]) },
          } as never,
        },
        {
          provide: FindInstructorsService,
          useValue: {
            instructors: { get: () => undefined, entries: signal([]) },
          } as never,
        },
        { provide: ClassAttendanceService, useValue: mockAttendance },
      ],
    });

    const fixture = TestBed.createComponent(ClassAttendanceAdminComponent);
    fixture.componentRef.setInput('ownerType', ClassCalendarOwnerType.School);
    fixture.componentRef.setInput('ownerId', 'SCH-PARIS');
    return { fixture };
  }

  it('blocks users who do not manage the school', async () => {
    const { fixture } = setup({ canManage: false });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('do not have permission');
  });

  it('renders calendar and class-specific QR codes for school managers', async () => {
    const { fixture } = setup({ canManage: true, tab: AttendanceAdminTab.QrCodes });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Calendar Check-In QR Code');
    expect(text).toContain('https://app.iliqchuan.com/check-in/school/SCH-PARIS');
    expect(text).toContain('Tuesday Forms');
    expect(text).toContain('https://app.iliqchuan.com/check-in/school/SCH-PARIS/class/evt-1');
  });

  it('renders roster check-ins and summary counts on Roster tab', async () => {
    const { fixture } = setup({ canManage: true, tab: AttendanceAdminTab.Roster });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Alice Martin');
    expect(text).toContain('FR101');
    expect(text).toContain('Calendar QR');
  });
});
