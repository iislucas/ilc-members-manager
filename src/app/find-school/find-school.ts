import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  Injector,
  signal,
  ViewEncapsulation,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CommonModule } from '@angular/common';
import { IconComponent } from '../icons/icon.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import { DataManagerService } from '../data-manager.service';
import { FeatureFlagsService } from '../feature-flags.service';
import { School } from '../../../functions/src/data-model/schools';
import { extractGoogleCalendarId } from '../../../functions/src/calendar.types';

@Component({
  selector: 'app-find-school',
  standalone: true,
  imports: [
    FormsModule,
    CommonModule,
    IconComponent,
    SpinnerComponent,
  ],
  templateUrl: './find-school.html',
  styleUrl: './find-school.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.ShadowDom,
})
export class FindSchoolComponent {
  dataManager = inject(DataManagerService);
  private injector = inject(Injector);
  private featureFlags: FeatureFlagsService | null = (() => {
    try {
      return this.injector.get(FeatureFlagsService, null);
    } catch {
      return null;
    }
  })();

  searchTerm = signal('');

  filteredSchools = computed(() => {
    return this.dataManager.schools.search(this.searchTerm());
  });

  classCheckInAvailable = computed(() =>
    this.featureFlags ? this.featureFlags.classCheckInAvailable() : true,
  );

  hasClassCalendar(school: School): boolean {
    return Boolean(extractGoogleCalendarId(school.schoolClassGoogleCalendarId || ''));
  }

  isCheckInEnabledForSchool(school: School): boolean {
    return school.classCheckInEnabled === true && this.hasClassCalendar(school);
  }

  ensureHttps(url: string): string {
    return url.match(/^https?:\/\//) ? url : `https://${url}`;
  }
}
