/* calendar-verify-status.component.ts
 *
 * Inline Google Calendar public-visibility verifier shared by School Edit
 * and Instructor Profile Edit. Calls `verifyClassCalendar` on demand or on
 * blur and displays clear status + public-sharing fix instructions when a
 * calendar is private or restricted to free/busy details.
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  Injector,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { ClassAttendanceService } from '../class-attendance.service';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { extractGoogleCalendarId } from '../../../../functions/src/calendar.types';
import {
  ClassCalendarVerificationStatus,
  VerifyClassCalendarResponse,
} from '../../../../functions/src/data-model/class-attendance';

@Component({
  selector: 'app-calendar-verify-status',
  standalone: true,
  imports: [IconComponent, SpinnerComponent],
  templateUrl: './calendar-verify-status.component.html',
  styleUrl: './calendar-verify-status.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CalendarVerifyStatusComponent {
  private injector = inject(Injector);

  private get attendanceService(): ClassAttendanceService | null {
    try {
      return this.injector.get(ClassAttendanceService, null);
    } catch {
      return null;
    }
  }

  rawCalendarId = input<string>('');
  verificationChange = output<VerifyClassCalendarResponse | null>();

  protected readonly ClassCalendarVerificationStatus = ClassCalendarVerificationStatus;

  protected readonly normalizedId = computed(() =>
    extractGoogleCalendarId(this.rawCalendarId() || ''),
  );

  protected readonly checking = signal(false);
  protected readonly result = signal<VerifyClassCalendarResponse | null>(null);
  private lastVerifiedId = '';
  private verifySeq = 0;

  constructor() {
    // Clear stale verification state whenever the normalized calendar ID changes.
    effect(() => {
      const nextId = this.normalizedId();
      if (nextId !== this.lastVerifiedId) {
        untracked(() => {
          if (this.result() !== null) {
            this.result.set(null);
            this.verificationChange.emit(null);
          }
        });
      }
    });
  }

  /**
   * Verifies the currently entered calendar ID against Google Calendar public access.
   * Safe to call on input blur or before saving; skips redundant calls if the same
   * normalized ID was already verified and `force` is false.
   */
  async verify(force = false): Promise<VerifyClassCalendarResponse | null> {
    const raw = (this.rawCalendarId() || '').trim();
    const normalized = this.normalizedId();
    if (!raw) {
      this.lastVerifiedId = '';
      this.result.set(null);
      this.verificationChange.emit(null);
      return null;
    }

    if (!force && normalized && normalized === this.lastVerifiedId && this.result()) {
      return this.result();
    }

    if (!this.attendanceService || typeof this.attendanceService.verifyCalendar !== 'function') {
      return null;
    }

    const seq = ++this.verifySeq;
    this.checking.set(true);
    try {
      const res = await this.attendanceService.verifyCalendar(raw);
      if (seq !== this.verifySeq) return null;
      this.lastVerifiedId = res.normalizedCalendarId || normalized;
      this.result.set(res);
      this.verificationChange.emit(res);
      return res;
    } catch {
      if (seq !== this.verifySeq) return null;
      const fallback: VerifyClassCalendarResponse = {
        status: ClassCalendarVerificationStatus.Error,
        normalizedCalendarId: normalized,
        calendarTitle: '',
        timeZone: '',
        upcomingEventCount: 0,
        message: 'Could not reach Google Calendar to verify right now. Please try again.',
      };
      this.result.set(fallback);
      this.verificationChange.emit(fallback);
      return fallback;
    } finally {
      if (seq === this.verifySeq) {
        this.checking.set(false);
      }
    }
  }
}
