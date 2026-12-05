import { ChangeDetectionStrategy, Component, input } from '@angular/core';

/**
 * Slim indeterminate horizontal progress bar ("slider") for in-flight async actions.
 * Always reserves a 3px track height to avoid vertical layout shift when toggling
 * between idle and active states.
 */
@Component({
  selector: 'app-activity-bar',
  standalone: true,
  template: `
    <div
      class="activity-bar-track"
      [class.active]="active()"
      [attr.role]="active() ? 'progressbar' : null"
      [attr.aria-busy]="active() ? 'true' : null"
      [attr.aria-label]="active() ? label() : null"
    >
      @if (active()) {
        <div class="activity-bar-segment primary"></div>
        <div class="activity-bar-segment secondary"></div>
      }
    </div>
  `,
  styleUrl: './activity-bar.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.sticky]': 'sticky()',
  },
})
export class ActivityBarComponent {
  readonly active = input<boolean>(false);
  readonly label = input<string>('Working...');
  readonly sticky = input<boolean>(false);
}
