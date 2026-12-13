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
import {
  AttendanceAdminPageMode,
  AttendanceAdminTab,
  ClassAttendanceAdminComponent,
} from './class-attendance-admin';
import { Views } from '../../app.config';
import { RoutingService } from '../../routing.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { FeatureFlagsService } from '../../feature-flags.service';
import { DataManagerService } from '../../data-manager.service';
import { FindInstructorsService } from '../../find-instructors.service';
import {
  BalanceBadgeTone,
  ClassAttendanceService,
} from '../class-attendance.service';
import { initSchool } from '../../../../functions/src/data-model/schools';
import {
  initInstructor,
  initMember,
  Member,
} from '../../../../functions/src/data-model/members';
import {
  ClassBalanceStatus,
  ClassCalendarOwnerType,
  ClassCalendarSettings,
  ClassCheckIn,
  ClassCheckInMethod,
  ClassCheckInStatus,
  ClassIndexEntry,
  ClassPaymentModel,
  initClassCalendarSettings,
  initClassCheckIn,
  initClassIndexEntry,
  initStudentCalendarAttendanceSummary,
  StudentCalendarAttendanceSummary,
} from '../../../../functions/src/data-model/class-attendance';

describe('ClassAttendanceAdminComponent', () => {
  function setup(options: {
    canManage: boolean;
    pageMode?: AttendanceAdminPageMode;
    tab?: string;
    ownerType?: ClassCalendarOwnerType;
    ownerId?: string;
    settings?: Partial<ClassCalendarSettings>;
    allMembers?: Member[];
    myStudents?: Member[];
  }) {
    const tabSignal = signal(options.tab || '');
    const eventIdSignal = signal('');
    const navigateTo = vi.fn();

    const parisSchool = {
      ...initSchool(),
      docId: 'school-doc-1',
      schoolId: 'SCH-PARIS',
      schoolName: 'ILC Paris',
      schoolClassGoogleCalendarId: 'paris@group.calendar.google.com',
    };

    const instructorLucas = {
      ...initInstructor(),
      docId: 'inst-doc-197',
      instructorId: '197',
      name: 'Lucas Dixon',
      publicClassGoogleCalendarId: 'lucas@group.calendar.google.com',
    };

    const now = Date.now();
    const todayDate = new Date(now);
    const todayStartMs = new Date(
      todayDate.getFullYear(),
      todayDate.getMonth(),
      todayDate.getDate(),
      19,
      0,
      0,
    ).getTime();
    const tomorrowStartMs = new Date(
      todayDate.getFullYear(),
      todayDate.getMonth(),
      todayDate.getDate() + 1,
      19,
      0,
      0,
    ).getTime();
    const todayYmd = `${todayDate.getFullYear()}-${String(todayDate.getMonth() + 1).padStart(2, '0')}-${String(todayDate.getDate()).padStart(2, '0')}`;
    const tomorrowDate = new Date(tomorrowStartMs);
    const tomorrowYmd = `${tomorrowDate.getFullYear()}-${String(tomorrowDate.getMonth() + 1).padStart(2, '0')}-${String(tomorrowDate.getDate()).padStart(2, '0')}`;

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
        startTime: new Date(todayStartMs).toISOString(),
        endTime: new Date(todayStartMs + 60 * 60000).toISOString(),
        startMs: todayStartMs,
        endMs: todayStartMs + 60 * 60000,
        classDate: todayYmd,
      },
      {
        ...initClassIndexEntry(),
        docId: 'school__SCH-PARIS__evt-2',
        ownerType: ClassCalendarOwnerType.School,
        ownerId: 'SCH-PARIS',
        ownerDocId: 'school-doc-1',
        ownerName: 'ILC Paris',
        calendarId: 'paris@group.calendar.google.com',
        calendarEventId: 'evt-2',
        summary: 'Wednesday Spinning Hands',
        startTime: new Date(tomorrowStartMs).toISOString(),
        endTime: new Date(tomorrowStartMs + 60 * 60000).toISOString(),
        startMs: tomorrowStartMs,
        endMs: tomorrowStartMs + 60 * 60000,
        classDate: tomorrowYmd,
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
        classDate: todayYmd,
        memberDocId: 'mem-1',
        memberId: 'FR101',
        memberName: 'Alice Martin',
        memberEmail: 'alice@example.com',
        status: ClassCheckInStatus.CheckedIn,
        method: ClassCheckInMethod.CalendarQr,
        checkedInAt: new Date(now).toISOString(),
      },
    ];

    const summaries: StudentCalendarAttendanceSummary[] = [
      {
        ...initStudentCalendarAttendanceSummary(),
        docId: 'school__SCH-PARIS__mem-1',
        ownerType: ClassCalendarOwnerType.School,
        ownerId: 'SCH-PARIS',
        ownerDocId: 'school-doc-1',
        ownerName: 'ILC Paris',
        memberDocId: 'mem-1',
        memberId: 'FR101',
        memberName: 'Alice Martin',
        memberEmail: 'alice@example.com',
        totalClassesAttended: 9,
        totalClassesGranted: 10,
        classesUsedFromCredits: 9,
        remainingClassCredits: 1,
        balanceStatus: ClassBalanceStatus.CreditsLow,
        lastAttendedDate: todayYmd,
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
        [Views.SchoolQrCodes]: {
          urlParams: { tab: tabSignal },
        },
        [Views.InstructorQrCodes]: {
          urlParams: { tab: tabSignal },
        },
      },
      navigateTo,
    } as never as RoutingService<never>;

    const mockUser = {
      isAdmin: false,
      member: { ...initMember(), docId: 'inst-doc-197', instructorId: '197' },
      memberProfiles: [],
      schoolsManaged: options.canManage ? ['school-doc-1'] : [],
      firebaseUser: { email: 'mgr@example.com' },
    };

    const resolvedSettings: ClassCalendarSettings = {
      ...initClassCalendarSettings(),
      ...(options.settings ?? {}),
    };

    const mockAttendance = {
      watchIndexedClassesForOwner: vi.fn((_t, _id, cb) => {
        cb.onData(classes, { fromCache: false });
        return () => {};
      }),
      watchOwnerCheckIns: vi.fn((_t, _docId, opts) => {
        opts.onData(checkIns, { fromCache: false });
        return () => {};
      }),
      watchOwnerAttendanceSummaries: vi.fn((_t, _docId, opts) => {
        opts.onData(summaries, { fromCache: false });
        return () => {};
      }),
      watchCalendarSettings: vi.fn((_t, _id, _docId, _name, cb) => {
        cb.onData(resolvedSettings, { fromCache: false });
        return () => {};
      }),
      syncCalendarIndex: vi.fn(async () => ({
        calendarsSynced: 1,
        entriesUpserted: classes.length,
        entriesRemoved: 0,
        errors: [],
      })),
      calendarCheckInPath: (t: ClassCalendarOwnerType, id: string) => `/check-in/${t}/${id}`,
      classCheckInPath: (t: ClassCalendarOwnerType, id: string, e: string) =>
        `/check-in/${t}/${id}/class/${e}`,
      attendanceAdminPath: (t: ClassCalendarOwnerType, id: string) =>
        `/${t === ClassCalendarOwnerType.School ? 'schools' : 'instructors'}/${id}/attendance`,
      qrCodesPath: (t: ClassCalendarOwnerType, id: string) =>
        `/${t === ClassCalendarOwnerType.School ? 'schools' : 'instructors'}/${id}/qr-codes`,
      studentAttendancePath: (t: ClassCalendarOwnerType, id: string, m: string) =>
        `/${t === ClassCalendarOwnerType.School ? 'schools' : 'instructors'}/${id}/attendance/student/${m}`,
      balanceStatusLabel: (s: StudentCalendarAttendanceSummary) =>
        s.balanceStatus === ClassBalanceStatus.CreditsLow
          ? `${s.remainingClassCredits} class left (low)`
          : `${s.remainingClassCredits} left`,
      balanceStatusTone: (status: ClassBalanceStatus) =>
        status === ClassBalanceStatus.CreditsLow
          ? BalanceBadgeTone.Warning
          : BalanceBadgeTone.Healthy,
      toAbsoluteUrl: (p: string) => `https://app.iliqchuan.com${p}`,
    } as never as ClassAttendanceService;

    TestBed.configureTestingModule({
      imports: [ClassAttendanceAdminComponent],
      providers: [
        { provide: RoutingService, useValue: mockRouting },
        {
          provide: FirebaseStateService,
          useValue: {
            user: signal(mockUser),
            offerPasswordSetup: signal(false),
            passwordSavedNotice: signal(false),
            completedEmailLinkSignIn: signal(null),
          } as never,
        },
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
            members: { entries: signal(options.allMembers ?? []) },
            myStudents: { entries: signal(options.myStudents ?? []) },
            getMember: vi.fn(),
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
      ],
    });

    const fixture = TestBed.createComponent(ClassAttendanceAdminComponent);
    fixture.componentRef.setInput(
      'ownerType',
      options.ownerType ?? ClassCalendarOwnerType.School,
    );
    fixture.componentRef.setInput('ownerId', options.ownerId ?? 'SCH-PARIS');
    if (options.pageMode) {
      fixture.componentRef.setInput('pageMode', options.pageMode);
    }
    return { fixture, navigateTo, mockAttendance };
  }

  it('blocks users who do not manage the school', async () => {
    const { fixture } = setup({ canManage: false });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('do not have permission');
  });

  it('renders dedicated QR Codes page with flush top pill-tabs (School QR, Today, Forthcoming) and header ... menu', async () => {
    const { fixture } = setup({
      canManage: true,
      pageMode: AttendanceAdminPageMode.QrCodes,
    });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    const page = host.querySelector('.attendance-admin-page') as HTMLElement;
    expect(page.classList.contains('has-header-tabs')).toBe(true);
    expect(page.firstElementChild?.classList.contains('header-extension-tabs')).toBe(true);
    expect(host.querySelector('.qr-subtabs-bar')).toBeNull();

    // Top flush pill-tabs are School QR, Today, Forthcoming (without "Code" or "Classes").
    const qrTabs = Array.from(
      host.querySelectorAll('.header-extension-tabs .pill-tab'),
    ) as HTMLButtonElement[];
    expect(qrTabs.length).toBe(3);
    expect(qrTabs[0].textContent?.trim()).toBe('School QR');
    expect(qrTabs[1].textContent?.replace(/\s+/g, ' ').trim()).toBe('Today (1)');
    expect(qrTabs[2].textContent?.replace(/\s+/g, ' ').trim()).toBe('Forthcoming (1)');

    // Sync Google Calendar and Preview Student Check-In are moved into the header ... menu.
    const headerText = host.querySelector('.admin-owner-header')?.textContent || '';
    expect(headerText).not.toContain('Sync Google Calendar');
    expect(headerText).not.toContain('Preview Student Check-In');

    const menuTrigger = host.querySelector('.admin-menu-trigger') as HTMLButtonElement;
    expect(menuTrigger).toBeTruthy();
    menuTrigger.click();
    fixture.detectChanges();

    const menuText = host.querySelector('.admin-actions-menu')?.textContent || '';
    expect(menuText).toContain('Sync Google Calendar');
    expect(menuText).toContain('Preview Student Check-In');
    expect(menuText).toContain('Class Calendar');
    expect(menuText).toContain('Attendance & Balances');
    expect(menuText).toContain('Check-In Settings');

    // Close menu and verify School QR poster.
    menuTrigger.click();
    fixture.detectChanges();

    expect(host.textContent).toContain('Calendar Check-In QR Code');
    expect(host.textContent).toContain('https://app.iliqchuan.com/check-in/school/SCH-PARIS');
    expect(host.querySelector('.today-class-qr-card')).toBeNull();

    // Switch to Today: today's class renders with its QR directly inside the same card.
    qrTabs[1].click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const todayCards = host.querySelectorAll('.today-class-qr-card');
    expect(todayCards.length).toBe(1);
    const todayCardText = todayCards[0].textContent || '';
    expect(todayCardText).toContain('Tuesday Forms');
    expect(todayCardText).toContain('https://app.iliqchuan.com/check-in/school/SCH-PARIS/class/evt-1');
    expect(todayCards[0].querySelector('.inline-class-qr-panel app-qr-code')).toBeTruthy();
    expect(host.textContent).not.toContain('Wednesday Spinning Hands');

    // Switch to Forthcoming: tomorrow's class renders and expands its QR directly underneath.
    qrTabs[2].click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const forthcomingCards = host.querySelectorAll('.forthcoming-class-card');
    expect(forthcomingCards.length).toBe(1);
    expect(forthcomingCards[0].textContent).toContain('Wednesday Spinning Hands');
    expect(forthcomingCards[0].querySelector('.inline-class-qr-panel')).toBeNull();

    const expandTrigger = forthcomingCards[0].querySelector(
      '.forthcoming-class-trigger',
    ) as HTMLButtonElement;
    expandTrigger.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const expandedPanel = forthcomingCards[0].querySelector('.inline-class-qr-panel');
    expect(expandedPanel).toBeTruthy();
    expect(expandedPanel?.textContent).toContain(
      'https://app.iliqchuan.com/check-in/school/SCH-PARIS/class/evt-2',
    );
  });

  it('renders Attendance & Balances page with Attendance, Balances, and Settings pill-tabs and redirects legacy ?tab=qr', async () => {
    const { fixture } = setup({ canManage: true, tab: AttendanceAdminTab.Roster });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    const tabs = Array.from(
      host.querySelectorAll('.header-extension-tabs .pill-tab'),
    ) as HTMLButtonElement[];
    expect(tabs.length).toBe(3);
    expect(tabs[0].textContent?.trim()).toBe('Attendance');
    expect(tabs[1].textContent).toContain('Balances');
    expect(tabs[2].textContent?.trim()).toBe('Settings');

    const text = host.textContent as string;
    expect(text).toContain('Alice Martin');
    expect(text).toContain('FR101');
    expect(text).toContain('Calendar QR');
    expect(text).toContain('1 class left (low)');

    // Header ... menu links to dedicated QR Codes page.
    const menuTrigger = host.querySelector('.admin-menu-trigger') as HTMLButtonElement;
    menuTrigger.click();
    fixture.detectChanges();
    const qrLink = Array.from(
      host.querySelectorAll('.admin-actions-menu a.menu-item'),
    ).find((a) => a.textContent?.includes('QR Codes'));
    expect(qrLink?.getAttribute('href')).toBe('/schools/SCH-PARIS/qr-codes');
  });

  it('redirects legacy /attendance?tab=qr links to the dedicated QR Codes page', async () => {
    const { fixture, navigateTo } = setup({
      canManage: true,
      pageMode: AttendanceAdminPageMode.Attendance,
      tab: AttendanceAdminTab.QrCodes,
    });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(navigateTo).toHaveBeenCalledWith('/schools/SCH-PARIS/qr-codes', {
      replaceState: true,
    });
  });

  it('renders student balance summaries and low-balance counts on Balances tab', async () => {
    const { fixture } = setup({ canManage: true, tab: AttendanceAdminTab.Students });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Alice Martin');
    expect(text).toContain('1 class left (low)');
    expect(text).toContain('9 attended');
    expect(text).toContain('Grant Classes / Pass');
  });

  it('renders balance defaults form on Settings tab and shows all fields for Both', async () => {
    const { fixture } = setup({
      canManage: true,
      tab: AttendanceAdminTab.Settings,
      settings: { defaultPaymentModel: ClassPaymentModel.Both },
    });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Class Balance & Payment Defaults');
    expect(text).toContain('Default Class Pack Size');
    expect(text).toContain('Low Balance Warning Threshold (classes)');
    expect(text).toContain('Monthly Pass Expiry Warning (days)');
    expect(text).toContain('Recalculate All Student Summaries');
  });

  it('hides Monthly Pass Expiry Warning when Default Payment Model is Per-Class Credits', async () => {
    const { fixture } = setup({
      canManage: true,
      tab: AttendanceAdminTab.Settings,
      settings: { defaultPaymentModel: ClassPaymentModel.PerClass },
    });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Default Class Pack Size');
    expect(text).toContain('Low Balance Warning Threshold (classes)');
    expect(text).not.toContain('Monthly Pass Expiry Warning (days)');
  });

  it('hides per-class fields when Default Payment Model is Monthly Pass', async () => {
    const { fixture } = setup({
      canManage: true,
      tab: AttendanceAdminTab.Settings,
      settings: { defaultPaymentModel: ClassPaymentModel.Monthly },
    });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).not.toContain('Default Class Pack Size');
    expect(text).not.toContain('Low Balance Warning Threshold (classes)');
    expect(text).toContain('Monthly Pass Expiry Warning (days)');
  });

  it('scopes the standard student autocomplete to the current school students plus tracked attendees', async () => {
    const parisStudent: Member = {
      ...initMember(),
      docId: 'mem-paris-2',
      memberId: 'FR202',
      name: 'Claire Bernard',
      primarySchoolId: 'SCH-PARIS',
    };
    const otherSchoolStudent: Member = {
      ...initMember(),
      docId: 'mem-other-1',
      memberId: 'US999',
      name: 'Other School Member',
      primarySchoolId: 'SCH-NYC',
    };

    const { fixture } = setup({
      canManage: true,
      tab: AttendanceAdminTab.Students,
      allMembers: [parisStudent, otherSchoolStudent],
    });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const comp = fixture.componentInstance as unknown as {
      selectableMembersSet: { entries: () => Member[] };
      openGrantForStudent: () => void;
    };
    const ids = comp.selectableMembersSet.entries().map((m) => m.docId);
    expect(ids).toContain('mem-paris-2');
    // Alice Martin is tracked via summaries/check-ins for SCH-PARIS
    expect(ids).toContain('mem-1');
    expect(ids).not.toContain('mem-other-1');

    // Opening the grant form renders the standard <app-member-selector>
    comp.openGrantForStudent();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-member-selector')).toBeTruthy();
  });

  it('scopes the student autocomplete to the current instructor students on instructor attendance', async () => {
    const lucasStudent: Member = {
      ...initMember(),
      docId: 'mem-inst-1',
      memberId: 'FR303',
      name: 'Marc Dupont',
      primaryInstructorId: '197',
    };
    const otherInstructorStudent: Member = {
      ...initMember(),
      docId: 'mem-inst-2',
      memberId: 'DE404',
      name: 'Other Instructor Student',
      primaryInstructorId: '999',
    };

    const { fixture } = setup({
      canManage: true,
      tab: AttendanceAdminTab.Students,
      ownerType: ClassCalendarOwnerType.Instructor,
      ownerId: '197',
      allMembers: [lucasStudent, otherInstructorStudent],
    });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const comp = fixture.componentInstance as unknown as {
      selectableMembersSet: { entries: () => Member[] };
    };
    const ids = comp.selectableMembersSet.entries().map((m) => m.docId);
    expect(ids).toContain('mem-inst-1');
    expect(ids).not.toContain('mem-inst-2');
  });

  it('displays a warning banner when calendar sync health reports the calendar is private', async () => {
    const { fixture } = setup({
      canManage: true,
      tab: AttendanceAdminTab.QrCodes,
      settings: {
        calendarSyncStatus: 'private_or_not_found' as never,
        calendarSyncError:
          'Google Calendar is private or could not be found. Make the calendar public ("See all event details") in Google Calendar settings.',
      },
    });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Google Calendar is not publicly readable');
    expect(text).toContain('Make the calendar public');
  });
});
