import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  Injector,
  input,
} from '@angular/core';
import { InstructorPublicData, Member } from '../../../functions/src/data-model/members';
import { extractGoogleCalendarId } from '../../../functions/src/calendar.types';
import { findLinkedSchoolForInstructorCalendar } from '../../../functions/src/data-model/class-attendance';
import { CommonModule } from '@angular/common';
import { IconComponent } from '../icons/icon.component';
import { FeatureFlagsService } from '../feature-flags.service';
import { DataManagerService } from '../data-manager.service';

@Component({
  selector: 'app-instructor-card',
  standalone: true,
  imports: [CommonModule, IconComponent],
  templateUrl: './instructor-card.html',
  styleUrl: './instructor-card.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InstructorCardComponent {
  private injector = inject(Injector);
  private featureFlags: FeatureFlagsService | null = (() => {
    try {
      return this.injector.get(FeatureFlagsService, null);
    } catch {
      return null;
    }
  })();
  private dataService: DataManagerService | null = (() => {
    try {
      return this.injector.get(DataManagerService, null);
    } catch {
      return null;
    }
  })();

  instructor = input.required<InstructorPublicData>();

  // Link to the instructor's dedicated public profile page (hash route).
  profileHref = computed(() => `/instructors/${this.instructor().instructorId}`);

  hasClassCalendar = computed(() =>
    Boolean(extractGoogleCalendarId(this.instructor().publicClassGoogleCalendarId || '')),
  );

  linkedSchoolForCalendar = computed(() => {
    const schools = this.dataService?.schools?.entries?.() ?? [];
    return findLinkedSchoolForInstructorCalendar(this.instructor(), schools);
  });

  classCalendarHref = computed(() => {
    if (!this.hasClassCalendar()) return '';
    const linked = this.linkedSchoolForCalendar();
    if (linked?.schoolId) {
      return `/calendar/school/${encodeURIComponent(linked.schoolId)}`;
    }
    const id = this.instructor().instructorId;
    return id ? `/calendar/instructor/${encodeURIComponent(id)}` : '';
  });

  classCheckInHref = computed(() => {
    if (!this.classCheckInAvailable() || !this.hasClassCalendar()) return '';
    const linked = this.linkedSchoolForCalendar();
    if (linked?.schoolId && linked.classCheckInEnabled === true) {
      return `/check-in/school/${encodeURIComponent(linked.schoolId)}`;
    }
    const inst = this.instructor();
    if (inst.classCheckInEnabled === true && inst.instructorId) {
      return `/check-in/instructor/${encodeURIComponent(inst.instructorId)}`;
    }
    return '';
  });

  isCheckInEnabled = computed(() => Boolean(this.classCheckInHref()));

  classCheckInAvailable = computed(() =>
    this.featureFlags ? this.featureFlags.classCheckInAvailable() : true,
  );

  // Whether the instructor holds the Grandmaster tag, in which case individual
  // student/application level chips are suppressed in the listing.
  isGrandmaster = computed(() =>
    (this.instructor().tags ?? []).some((tag) => tag.trim().toLowerCase() === 'grandmaster'),
  );

  ensureUrl(url: string | undefined): string {
    if (!url) {
      return '';
    }
    if (url.startsWith('http')) {
      return url;
    }
    return 'https://' + url;
  }

  getSearchUrl(): string {
    const query = encodeURIComponent(`${this.instructor().name} "I Liq Chuan"`);
    return `https://www.google.com/search?q=${query}`;
  }

  getMapsUrl(): string | undefined {
    const i = this.instructor();
    // Use the map only if we have more specific location info than just the country.
    if (!i.publicRegionOrCity && !i.publicCountyOrState) {
      return undefined;
    }

    const parts = [
      i.publicRegionOrCity,
      i.publicCountyOrState,
      i.country,
    ].filter((p) => !!p);

    if (parts.length === 0) {
      return undefined;
    }

    const query = encodeURIComponent(parts.join(', '));
    return `https://www.google.com/maps/search/?api=1&query=${query}`;
  }

  stripUrlPrefix(url: string): string {
    if (url.startsWith('https://')) {
      return url.substring(8);
    }
    if (url.startsWith('http://')) {
      return url.substring(7);
    }
    return url;
  }
}
