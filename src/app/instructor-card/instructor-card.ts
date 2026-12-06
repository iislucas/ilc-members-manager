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
import { CommonModule } from '@angular/common';
import { IconComponent } from '../icons/icon.component';
import { FeatureFlagsService } from '../feature-flags.service';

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

  instructor = input.required<InstructorPublicData>();

  // Link to the instructor's dedicated public profile page (hash route).
  profileHref = computed(() => `/instructors/${this.instructor().instructorId}`);

  hasClassCalendar = computed(() =>
    Boolean(extractGoogleCalendarId(this.instructor().publicClassGoogleCalendarId || '')),
  );

  isCheckInEnabled = computed(
    () => this.instructor().classCheckInEnabled === true && this.hasClassCalendar(),
  );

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
