import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { IconComponent } from '../icons/icon.component';

@Component({
  selector: 'app-remote-update-banner',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (visible()) {
      <div class="note-box remote-update-banner" role="status">
        <app-icon name="info" />
        <span>{{ entityLabel() }} was updated elsewhere. Your unsaved edits are still intact.</span>
        <button
          type="button"
          class="subtle-button"
          (click)="loadLatest.emit()"
        >
          Load latest
        </button>
        <button
          type="button"
          class="icon-only-button"
          (click)="dismiss.emit()"
          aria-label="Dismiss remote update notice"
        >
          <app-icon name="close" />
        </button>
      </div>
    }
  `,
  styles: `
    .remote-update-banner {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
      margin-top: 0.75em;
      margin-bottom: 0.75em;
      padding: 10px 12px;

      span {
        flex-grow: 1;
        font-size: 0.9rem;
      }
    }
  `,
})
export class RemoteUpdateBannerComponent {
  visible = input.required<boolean>();
  entityLabel = input<string>('This record');
  loadLatest = output<void>();
  dismiss = output<void>();
}
