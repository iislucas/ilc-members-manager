import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { IconComponent } from '../../icons/icon.component';
import { environment } from '../../../environments/environment';
import { MailSendingStatus } from '../../../../functions/src/data-model/mail';
import {
  SupportAttachment,
  SupportEmailQuoteMode,
  SupportMessage,
  SupportThread,
} from '../../../../functions/src/data-model/support';
import {
  BuiltSupportReplyEmail,
  buildSupportReplyEmail,
  findLastRequesterMessage,
  getQuotableConversationMessages,
  selectQuotedMessagesForEmail,
  toSupportQuotedMessageInput,
} from '../../../../functions/src/data-model/support-reply-email';

@Component({
  selector: 'app-support-email-preview-modal',
  standalone: true,
  imports: [CommonModule, FormsModule, IconComponent],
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
  readonly messages = input<SupportMessage[]>([]);
  readonly quoteMode = input<SupportEmailQuoteMode>('last');
  readonly mailSendingStatus = input<MailSendingStatus>(MailSendingStatus.Active);
  readonly sendDisabled = input<boolean>(false);

  readonly closed = output<void>();
  readonly quoteModeChange = output<SupportEmailQuoteMode>();
  readonly sendRequested = output<void>();

  readonly MailSendingStatus = MailSendingStatus;
  readonly previewFormat = signal<'html' | 'text'>('html');

  readonly hasDraftBody = computed(() => Boolean(this.draftBody().trim()));
  readonly lastRequesterMessage = computed(() => findLastRequesterMessage(this.messages()));
  readonly quotableMessages = computed(() => getQuotableConversationMessages(this.messages()));

  readonly preview = computed<BuiltSupportReplyEmail | null>(() => {
    const t = this.thread();
    if (!t) return null;
    const selectedQuotes = selectQuotedMessagesForEmail(this.messages(), this.quoteMode()).map(
      toSupportQuotedMessageInput,
    );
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
      quotedMessages: selectedQuotes,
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

  onQuoteModeSelect(mode: SupportEmailQuoteMode): void {
    this.quoteModeChange.emit(mode);
  }

  onSendClick(): void {
    if (this.sendDisabled() || !this.hasDraftBody()) return;
    this.sendRequested.emit();
  }
}
