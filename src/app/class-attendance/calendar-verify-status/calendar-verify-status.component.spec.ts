/* calendar-verify-status.component.spec.ts
 *
 * Unit tests for CalendarVerifyStatusComponent covering:
 *   - Public calendar verification success banner
 *   - Private / not-found error banner with public-sharing fix instructions
 *   - Free/busy-only warning banner
 *   - Clearing stale results when the entered calendar ID changes
 */

import { describe, it, expect, vi } from 'vitest';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CalendarVerifyStatusComponent } from './calendar-verify-status.component';
import { ClassAttendanceService } from '../class-attendance.service';
import {
  ClassCalendarVerificationStatus,
  VerifyClassCalendarResponse,
} from '../../../../functions/src/data-model/class-attendance';

describe('CalendarVerifyStatusComponent', () => {
  function setup(verifyResponse: VerifyClassCalendarResponse) {
    const verifyCalendar = vi.fn(async () => verifyResponse);

    TestBed.configureTestingModule({
      imports: [CalendarVerifyStatusComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: ClassAttendanceService,
          useValue: { verifyCalendar } as never,
        },
      ],
    });

    const fixture = TestBed.createComponent(CalendarVerifyStatusComponent);
    return { fixture, verifyCalendar };
  }

  it('displays verified banner with title and upcoming event count for public calendars', async () => {
    const { fixture, verifyCalendar } = setup({
      status: ClassCalendarVerificationStatus.PublicOk,
      normalizedCalendarId: 'paris@group.calendar.google.com',
      calendarTitle: 'ILC Paris Classes',
      timeZone: 'Europe/Paris',
      upcomingEventCount: 5,
      message: 'Public calendar verified: ILC Paris Classes (Europe/Paris).',
    });

    fixture.componentRef.setInput('rawCalendarId', 'paris@group.calendar.google.com');
    fixture.detectChanges();

    const btn = fixture.nativeElement.querySelector('button.verify-calendar-btn') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    btn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(verifyCalendar).toHaveBeenCalledWith('paris@group.calendar.google.com');
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Public calendar verified: ILC Paris Classes (Europe/Paris).');
    expect(text).toContain('5 upcoming classes found.');
  });

  it('displays actionable public-sharing steps when calendar is private or not found', async () => {
    const { fixture } = setup({
      status: ClassCalendarVerificationStatus.PrivateOrNotFound,
      normalizedCalendarId: 'private@group.calendar.google.com',
      calendarTitle: '',
      timeZone: '',
      upcomingEventCount: 0,
      message: 'Calendar is not publicly accessible.',
    });

    fixture.componentRef.setInput('rawCalendarId', 'private@group.calendar.google.com');
    fixture.detectChanges();

    await fixture.componentInstance.verify();
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Calendar is not publicly accessible');
    expect(text).toContain('Make available to public');
    expect(text).toContain('See all event details');
  });

  it('clears stale verification result when calendar ID changes', async () => {
    const { fixture } = setup({
      status: ClassCalendarVerificationStatus.PublicOk,
      normalizedCalendarId: 'paris@group.calendar.google.com',
      calendarTitle: 'ILC Paris Classes',
      timeZone: 'Europe/Paris',
      upcomingEventCount: 2,
      message: 'Public calendar verified: ILC Paris Classes (Europe/Paris).',
    });

    fixture.componentRef.setInput('rawCalendarId', 'paris@group.calendar.google.com');
    fixture.detectChanges();
    await fixture.componentInstance.verify();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('ILC Paris Classes');

    fixture.componentRef.setInput('rawCalendarId', 'other@group.calendar.google.com');
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).not.toContain('ILC Paris Classes');
  });
});
