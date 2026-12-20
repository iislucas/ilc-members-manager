import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { IconComponent } from '../../icons/icon.component';
import { environment } from '../../../environments/environment';
import { MailSendingStatus } from '../../../../functions/src/data-model/mail';
import {
  SupportAttachment,
  SupportMessage,
  SupportThread,
} from '../../../../functions/src/data-model/support';
import {
  BuiltSupportReplyEmail,
  buildSupportReplyEmail,
} from '../../../../functions/src/data-model/support-reply-email';

@Component({
  selector: 'app-support-email-preview-modal',
  standalone: true,
  imports: [CommonModule, IconComponent],
  templateUrl: './support-email-preview-modal.html',
  styleUrl: './support-email-preview-modal.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'onEscape()',
  },
})
export class SupportEmailPreviewModalComponent {
  private sanitizer = inject(DomSanitizer);

  readonly open = input<boolean>(false);
  readonly thread = input<SupportThread | null>(null);
  readonly adminName = input<string>('Admin');
  readonly draftBody = input<string>('');
  readonly attachments = input<SupportAttachment[]>([]);
  readonly quotedMessage = input<SupportMessage | null>(null);
  readonly includeLastMessage = input<boolean>(true);
  readonly mailSendingStatus = input<MailSendingStatus>(MailSendingStatus.Active);
  readonly sendDisabled = input<boolean>(false);

  readonly closed = output<void>();
  readonly includeLastMessageChange = output<boolean>();
  readonly sendRequested = output<void>();

  readonly MailSendingStatus = MailSendingStatus;
  readonly previewFormat = signal<'html' | 'text'>('html');

  readonly hasDraftBody = computed(() => Boolean(this.draftBody().trim()));

  readonly preview = computed<BuiltSupportReplyEmail | null>(() => {
    const t = this.thread();
    if (!t) return null;
    const quoted = this.includeLastMessage() ? this.quotedMessage() : null;
    const appBaseUrl =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'https://app.iliqchuan.com';
    return buildSupportReplyEmail({
      thread: t,
      adminName: this.adminName() || 'Admin',
      bodyText: this.draftBody(),
      attachments: this.attachments(),
      fromAddress: environment.passwordResetEmailSender || 'noreply@app.iliqchuan.com',
      contactEmail: environment.adminEmail || 'web-helper-team@iliqchuan.com',
      appBaseUrl,
      quotedMessage: quoted
        ? {
            authorName: quoted.authorName,
            authorEmail: quoted.authorEmail,
            createdAt: quoted.createdAt,
            bodyText: quoted.bodyText,
            channel: quoted.channel,
            attachments: quoted.attachments,
          }
        : null,
    });
  });

  readonly safePreviewHtml = computed<SafeHtml>(() => {
    const p = this.preview();
    if (!p) return '';
    // `buildSupportReplyEmail` HTML-escapes all untrusted text via `escapeHtml`
    // and sanitizes every link href via `sanitizeEmailHref` (http/https/mailto only).
    return this.sanitizer.bypassSecurityTrustHtml(p.html);
  });

  onEscape(): void {
    if (this.open()) {
      this.closed.emit();
    }
  }

  onBackdropClick(event: MouseEvent): void {
    if (event.target === event.currentTarget) {
      this.closed.emit();
    }
  }

  onToggleIncludeLastMessage(checked: boolean): void {
    this.includeLastMessageChange.emit(checked);
  }

  onSendClick(): void {
    if (this.sendDisabled() || !this.hasDraftBody()) return;
    this.sendRequested.emit();
  }
}
