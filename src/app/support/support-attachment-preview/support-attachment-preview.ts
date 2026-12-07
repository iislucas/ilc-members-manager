import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  HostListener,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { IconComponent } from '../../icons/icon.component';
import { SupportAttachment } from '../../../../functions/src/data-model/support';
import {
  formatAttachmentSize,
  isImageAttachment,
  isPdfAttachment,
} from '../support-message-utils';

/**
 * Clean, accessible lightbox modal for previewing support attachments
 * (images and PDFs) directly inside the portal with Open in New Tab,
 * Download, and optional admin-only Delete controls.
 */
@Component({
  selector: 'app-support-attachment-preview',
  standalone: true,
  imports: [CommonModule, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (attachment(); as att) {
      <div
        class="attachment-preview-backdrop"
        role="dialog"
        aria-modal="true"
        [attr.aria-label]="'Attachment preview: ' + att.fileName"
        (click)="onBackdropClick($event)"
      >
        <div class="attachment-preview-dialog" (click)="$event.stopPropagation()">
          <div class="preview-header">
            <div class="preview-title-group">
              <app-icon
                [name]="isImage(att) ? 'image' : 'book'"
                width="18px"
                height="18px"
              ></app-icon>
              <span class="preview-filename" [title]="att.fileName">{{ att.fileName }}</span>
              @if (formattedSize()) {
                <span class="preview-size">{{ formattedSize() }}</span>
              }
            </div>

            <div class="preview-actions">
              @if (url()) {
                <a
                  class="button subtle-button preview-action-btn"
                  [href]="url()"
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Open in new tab"
                >
                  <app-icon name="launch" width="16px" height="16px"></app-icon>
                  <span>Open</span>
                </a>
                <a
                  class="button subtle-button preview-action-btn"
                  [href]="url()"
                  [attr.download]="att.fileName"
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Download file"
                >
                  <app-icon name="download" width="16px" height="16px"></app-icon>
                  <span>Download</span>
                </a>
              }
              @if (canDelete()) {
                @if (confirmingDelete()) {
                  <button
                    type="button"
                    class="delete-button preview-action-btn"
                    [disabled]="isDeleting()"
                    (click)="confirmDelete()"
                  >
                    {{ isDeleting() ? 'Removing...' : 'Confirm Remove' }}
                  </button>
                  <button
                    type="button"
                    class="subtle-button preview-action-btn"
                    [disabled]="isDeleting()"
                    (click)="confirmingDelete.set(false)"
                  >
                    Cancel
                  </button>
                } @else {
                  <button
                    type="button"
                    class="delete-button preview-action-btn"
                    [disabled]="isDeleting()"
                    title="Remove attachment"
                    (click)="confirmingDelete.set(true)"
                  >
                    <app-icon name="delete" width="16px" height="16px"></app-icon>
                    <span>Remove</span>
                  </button>
                }
              }
              <button
                type="button"
                class="icon-only-button preview-close-btn"
                aria-label="Close preview"
                title="Close (Esc)"
                (click)="close()"
              >
                <app-icon name="close" width="20px" height="20px"></app-icon>
              </button>
            </div>
          </div>

          <div class="preview-body">
            @if (!url()) {
              <div class="preview-empty">
                <p>Preview is unavailable for this attachment.</p>
              </div>
            } @else if (isImage(att)) {
              <img class="preview-image" [src]="url()" [alt]="att.fileName" />
            } @else if (isPdf(att) && safePdfUrl()) {
              <iframe
                class="preview-pdf"
                [src]="safePdfUrl()!"
                [title]="att.fileName"
              ></iframe>
            } @else {
              <div class="preview-empty">
                <p>In-browser preview is not available for this file type.</p>
                <a
                  class="button primary-button"
                  [href]="url()"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <app-icon name="download" width="16px" height="16px"></app-icon>
                  <span>Download {{ att.fileName }}</span>
                </a>
              </div>
            }
          </div>
        </div>
      </div>
    }
  `,
  styles: `
    .attachment-preview-backdrop {
      position: fixed;
      inset: 0;
      z-index: 2000;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1rem;
      background-color: rgba(15, 23, 42, 0.72);
      backdrop-filter: blur(2px);
    }

    .attachment-preview-dialog {
      display: flex;
      flex-direction: column;
      width: min(960px, 96vw);
      max-height: 92vh;
      border-radius: 10px;
      overflow: hidden;
      background-color: var(--theme-bg-color, #ffffff);
      color: var(--text-primary, #1f2937);
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.35);
    }

    .preview-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.7rem 1rem;
      border-bottom: 1px solid var(--border-color-light, #e5e7eb);
      flex-wrap: wrap;
    }

    .preview-title-group {
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
      min-width: 0;
      flex: 1 1 200px;
    }

    .preview-filename {
      font-weight: 600;
      font-size: 0.92rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .preview-size {
      font-size: 0.78rem;
      color: var(--text-muted, #6b7280);
      white-space: nowrap;
      flex-shrink: 0;
    }

    .preview-actions {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      flex-wrap: wrap;
    }

    .preview-action-btn {
      font-size: 0.82rem;
      padding: 0.3rem 0.6rem;
    }

    .preview-close-btn {
      padding: 0.25rem;
    }

    .preview-body {
      flex: 1 1 auto;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: auto;
      background-color: rgba(0, 0, 0, 0.04);
      min-height: 260px;
      padding: 0.75rem;
    }

    .preview-image {
      max-width: 100%;
      max-height: calc(92vh - 90px);
      object-fit: contain;
      border-radius: 4px;
    }

    .preview-pdf {
      width: 100%;
      height: min(76vh, 720px);
      border: none;
      border-radius: 4px;
      background-color: #ffffff;
    }

    .preview-empty {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.75rem;
      padding: 2rem 1rem;
      text-align: center;
      color: var(--text-secondary, #4b5563);
    }
  `,
})
export class SupportAttachmentPreviewComponent {
  private sanitizer = inject(DomSanitizer);

  readonly attachment = input<SupportAttachment | null>(null);
  readonly url = input<string>('');
  readonly canDelete = input<boolean>(false);
  readonly isDeleting = input<boolean>(false);

  readonly closed = output<void>();
  readonly deleteRequested = output<SupportAttachment>();

  readonly confirmingDelete = signal(false);

  readonly formattedSize = computed(() => formatAttachmentSize(this.attachment()?.sizeBytes));

  readonly safePdfUrl = computed<SafeResourceUrl | null>(() => {
    const att = this.attachment();
    const rawUrl = (this.url() || '').trim();
    if (!att || !rawUrl || !isPdfAttachment(att)) return null;
    // Only trust verified HTTPS Firebase Storage URLs, local blob URLs, or emulator localhost
    if (!/^(https:\/\/|blob:|http:\/\/localhost[:/]|http:\/\/127\.0\.0\.1[:/])/i.test(rawUrl)) {
      return null;
    }
    return this.sanitizer.bypassSecurityTrustResourceUrl(rawUrl);
  });

  constructor() {
    effect(() => {
      // Reset delete confirmation whenever the previewed attachment changes
      this.attachment();
      this.confirmingDelete.set(false);
    });
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    if (this.attachment()) {
      this.close();
    }
  }

  isImage(att: SupportAttachment): boolean {
    return isImageAttachment(att);
  }

  isPdf(att: SupportAttachment): boolean {
    return isPdfAttachment(att);
  }

  onBackdropClick(event: MouseEvent): void {
    if (event.target === event.currentTarget) {
      this.close();
    }
  }

  close(): void {
    this.confirmingDelete.set(false);
    this.closed.emit();
  }

  confirmDelete(): void {
    const att = this.attachment();
    if (!att || this.isDeleting()) return;
    this.deleteRequested.emit(att);
  }
}
