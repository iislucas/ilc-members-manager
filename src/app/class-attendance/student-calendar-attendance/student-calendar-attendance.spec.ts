/* student-calendar-attendance.spec.ts
 *
 * Unit tests for StudentCalendarAttendanceComponent verifying:
 *   - Access control (student self vs school manager vs unauthorized user)
 *   - Summary card & running-low balance callout rendering
 *   - Separate attended classes and grants ledgers
 */

import { describe, it, expect, vi } from 'vitest';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  StudentCalendarAttendanceComponent,
  StudentLedgerTab,
} from './student-calendar-attendance';
import { FirebaseStateService } from '../../firebase-state.service';
import { FeatureFlagsService } from '../../feature-flags.service';
import { DataManagerService } from '../../data-manager.service';
import { FindInstructorsService } from '../../find-instructors.service';
import {
  BalanceBadgeTone,
  ClassAttendanceService,
} from '../class-attendance.service';
import {
  ClassBalanceStatus,
  ClassCalendarOwnerType,
  ClassCheckInStatus,
  ClassGrantStatus,
  ClassGrantType,
  initClassBalanceGrant,
  initClassCalendarSettings,
  initClassCheckIn,
  initStudentCalendarAttendanceSummary,
} from '../../../../functions/src/data-model/class-attendance';

describe('StudentCalendarAttendanceComponent', () => {
  async function create(options: {
    userDocId: string;
    isAdmin?: boolean;
    ownerMemberDocId?: string;
    targetMemberDocId: string;
  }) {
    const summary = {
      ...initStudentCalendarAttendanceSummary(),
      docId: 'school__SCH-PARIS__student-1',
      ownerType: ClassCalendarOwnerType.School,
      ownerId: 'SCH-PARIS',
      ownerDocId: 'school-doc-1',
      ownerName: 'ILC Paris',
      memberDocId: 'student-1',
      memberId: 'FR101',
      memberName: 'Alice Martin',
      totalClassesAttended: 3,
      totalClassesGranted: 5,
      remainingClassCredits: 2,
      balanceStatus: ClassBalanceStatus.CreditsLow,
    };

    const mockAttendance = {
      watchStudentCalendarSummary: vi.fn((_t, _id, _m, cb) => {
        cb.onData(summary, { fromCache: false });
        return () => {};
      }),
      watchCalendarSettings: vi.fn((_t, _id, _docId, _name, cb) => {
        cb.onData(initClassCalendarSettings(), { fromCache: false });
        return () => {};
      }),
      watchStudentCalendarCheckIns: vi.fn((_t, _docId, _m, opts) => {
        opts.onData(
          [
            {
              ...initClassCheckIn(),
              docId: 'ci-1',
              classSummary: 'Evening Form',
              classDate: '2026-12-05',
              classStartTime: '2026-12-05T18:00:00Z',
              checkedInAt: '2026-12-05T17:58:00Z',
              status: ClassCheckInStatus.CheckedIn,
            },
          ],
          { fromCache: false },
        );
        return () => {};
      }),
      watchStudentCalendarGrants: vi.fn((_t, _docId, _m, opts) => {
        opts.onData(
          [
            {
              ...initClassBalanceGrant(),
              docId: 'g-1',
              grantType: ClassGrantType.ClassCredits,
              classesGranted: 5,
              status: ClassGrantStatus.Active,
              grantedAt: '2026-12-01T10:00:00Z',
              grantedByName: 'Sifu Jean',
            },
          ],
          { fromCache: false },
        );
        return () => {};
      }),
      grantClassBalance: vi.fn(),
      revokeClassBalanceGrant: vi.fn(),
      cancelCheckIn: vi.fn(),
      calendarCheckInPath: (t: ClassCalendarOwnerType, id: string) => `/check-in/${t}/${id}`,
      balanceStatusLabel: () => 'Running low · 2 classes left',
      balanceStatusTone: () => BalanceBadgeTone.Warning,
    } as never as ClassAttendanceService;

    TestBed.configureTestingModule({
      imports: [StudentCalendarAttendanceComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: FirebaseStateService,
          useValue: {
            user: signal({
              isAdmin: Boolean(options.isAdmin),
              member: {
                docId: options.userDocId,
                name: 'Test User',
                memberId: 'FR101',
                instructorId: '',
              },
            }),
          },
        },
        {
          provide: FeatureFlagsService,
          useValue: { classCheckInEnabled: signal(true) },
        },
        {
          provide: DataManagerService,
          useValue: {
            schools: {
              entries: signal([
                {
                  docId: 'school-doc-1',
                  schoolId: 'SCH-PARIS',
                  schoolName: 'ILC Paris',
                  schoolClassGoogleCalendarId: 'paris@group.calendar.google.com',
                  ownerMemberDocId: options.ownerMemberDocId || 'owner-doc-1',
                  ownerInstructorId: '10',
                  managerInstructorIds: ['10'],
                },
              ]),
            },
            members: { entries: signal([]) },
          },
        },
        {
          provide: FindInstructorsService,
          useValue: { instructors: { entries: signal([]) } },
        },
        { provide: ClassAttendanceService, useValue: mockAttendance },
      ],
    });

    const fixture = TestBed.createComponent(StudentCalendarAttendanceComponent);
    fixture.componentRef.setInput('ownerType', ClassCalendarOwnerType.School);
    fixture.componentRef.setInput('ownerId', 'SCH-PARIS');
    fixture.componentRef.setInput('memberDocId', options.targetMemberDocId);
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
    return fixture;
  }

  it('denies access to unrelated students', async () => {
    const fixture = await create({
      userDocId: 'other-student',
      targetMemberDocId: 'student-1',
    });
    expect(fixture.nativeElement.textContent).toContain('do not have permission');
  });

  it('shows summary, running-low warning, and attended classes to the student themselves (without grant button)', async () => {
    const fixture = await create({
      userDocId: 'student-1',
      targetMemberDocId: 'student-1',
    });
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Alice Martin');
    expect(text).toContain('Running low');
    expect(text).toContain('Evening Form');
    expect(text).not.toContain('Grant Classes / Pass');
  });

  it('shows Grant Classes / Pass button and separate grants ledger to the school owner', async () => {
    const fixture = await create({
      userDocId: 'owner-doc-1',
      ownerMemberDocId: 'owner-doc-1',
      targetMemberDocId: 'student-1',
    });
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Grant Classes / Pass');
    (fixture.componentInstance as unknown as { activeTab: { set: (v: StudentLedgerTab) => void } }).activeTab.set(
      StudentLedgerTab.Grants,
    );
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('+5');
    expect(fixture.nativeElement.textContent).toContain('Sifu Jean');
  });
});
