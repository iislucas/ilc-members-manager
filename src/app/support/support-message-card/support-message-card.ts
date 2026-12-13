import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { IconComponent } from '../../icons/icon.component';
import { ActivityBarComponent } from '../../activity-bar/activity-bar.component';
import { MarkdownEditor, MarkdownFeature } from '../../markdown-editor/markdown-editor';
import { MarkdownViewer } from '../../markdown-editor/markdown-viewer';
import {
  MessageDeliveryState,
  SupportAttachment,
  SupportChannel,
  SupportMessage,
  SupportMessageAuthorRole,
} from '../../../../functions/src/data-model/support';
import {
  formatAttachmentSize,
  isImageAttachment,
  isPdfAttachment,
  PlainTextToken,
  tokenizePlainTextWithLinks,
} from '../support-message-utils';

export interface SupportMessageEditSubmit {
  messageId: string;
  bodyText: string;
}

export interface SupportMessageAttachmentEvent {
  messageId: string;
  attachment: SupportAttachment;
}

@Component({
  selector: 'app-support-message-card',
  standalone: true,
  imports: [CommonModule, IconComponent, ActivityBarComponent, MarkdownEditor, MarkdownViewer],
  templateUrl: './support-message-card.html',
  styleUrl: './support-message-card.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SupportMessageCardComponent implements AfterViewInit {
  private hostEl = inject(ElementRef<HTMLElement>);
  private destroyRef = inject(DestroyRef);

  readonly message = input.required<SupportMessage>();
  readonly deliveryState = input<MessageDeliveryState>('sent');
  readonly alignment = input<'from-us' | 'from-them'>('from-us');
  readonly viewerRole = input<'admin' | 'member'>('member');
  readonly canEdit = input<boolean>(false);
  readonly showChannel = input<boolean>(false);
  readonly requesterEmail = input<string>('');
  readonly threadSubject = input<string>('');
  readonly threadEmailTo = input<string>('');
  readonly threadEmailCc = input<readonly string[]>([]);
  readonly attachmentUrls = input<Record<string, string>>({});
  readonly attachmentLoadErrors = input<Record<string, boolean>>({});
  readonly canDeleteAttachments = input<boolean>(false);
  readonly deletingAttachmentId = input<string | null>(null);
  readonly isSavingEdit = input<boolean>(false);
  readonly viewThresholdMs = input<number>(10_000);

  readonly saveEdit = output<SupportMessageEditSubmit>();
  readonly viewedForThreshold = output<string>();
  readonly retrySend = output<SupportMessage>();
  readonly discardFailed = output<SupportMessage>();
  readonly previewAttachment = output<SupportMessageAttachmentEvent>();
  readonly deleteAttachment = output<SupportMessageAttachmentEvent>();

  readonly SupportMessageAuthorRole = SupportMessageAuthorRole;
  readonly SupportChannel = SupportChannel;

  readonly editorFeatures: MarkdownFeature[] = [
    'bold',
    'italic',
    'heading',
    'bulletList',
    'orderedList',
    'indent',
    'link',
  ];

  readonly menuOpen = signal(false);
  readonly isEditing = signal(false);
  readonly showHistory = signal(false);
  readonly editDraft = signal('');
  readonly editSessionKey = signal(0);
  readonly confirmingDeleteAttId = signal<string | null>(null);

  readonly isEmailMessage = computed(() => this.message().channel === SupportChannel.Email);
  readonly plainEmailTokens = computed<PlainTextToken[]>(() =>
    this.isEmailMessage() ? tokenizePlainTextWithLinks(this.message().bodyText) : [],
  );

  readonly emailHeaders = computed<Array<{ label: string; value: string }>>(() => {
    if (this.viewerRole() !== 'admin' || !this.isEmailMessage()) {
      return [];
    }
    const msg = this.message();
    const meta = msg.emailMetadata;
    const fallbackFrom =
      msg.authorName &&
      msg.authorEmail &&
      msg.authorName.toLowerCase() !== msg.authorEmail.toLowerCase()
        ? `${msg.authorName} <${msg.authorEmail}>`
        : msg.authorEmail || msg.authorName || '';
    const from = (meta?.from || fallbackFrom).trim();
    const defaultTo =
      msg.authorRole === SupportMessageAuthorRole.Admin
        ? this.requesterEmail()
        : this.threadEmailTo() || 'web-helper-team@iliqchuan.com';
    const to = (meta?.to || defaultTo || '').trim();
    const cc = (meta?.cc || this.threadEmailCc().join(', ') || '').trim();
    const replyTo = (meta?.replyTo || '').trim();
    const subject = (meta?.subject || this.threadSubject() || '').trim();

    const rows: Array<{ label: string; value: string }> = [];
    if (from) rows.push({ label: 'From', value: from });
    if (to) rows.push({ label: 'To', value: to });
    if (cc) rows.push({ label: 'Cc', value: cc });
    if (replyTo && replyTo.toLowerCase() !== from.toLowerCase()) {
      rows.push({ label: 'Reply-To', value: replyTo });
    }
    if (subject) rows.push({ label: 'Subject', value: subject });
    return rows;
  });

  readonly hasEditHistory = computed(() => (this.message().editHistory?.length ?? 0) > 0);
  readonly canShowMenu = computed(
    () =>
      (this.canEdit() &&
        this.deliveryState() !== 'sending' &&
        this.deliveryState() !== 'failed') ||
      this.hasEditHistory() ||
      Boolean(this.message().viewedByRecipient?.viewedAt),
  );
  readonly canSaveEdit = computed(
    () => !this.isSavingEdit() && this.editDraft().trim().length > 0,
  );

  readonly deliveryTooltip = computed(() => {
    const state = this.deliveryState();
    const msg = this.message();
    switch (state) {
      case 'sending':
        return 'Sending from this device (not on server yet)';
      case 'cached':
        return 'Cached locally — waiting for server sync';
      case 'failed':
        return 'Failed to reach server (saved only on this device)';
      case 'viewed': {
        const receipt = msg.viewedByRecipient;
        if (receipt?.viewedAt) {
          const formatted = new Date(receipt.viewedAt).toLocaleString();
          const who = receipt.viewerName || receipt.viewerEmail || 'recipient';
          return `Viewed by ${who} (${formatted})`;
        }
        return 'Viewed by recipient';
      }
      case 'sent':
      default:
        return 'Saved on server (not yet viewed)';
    }
  });

  private observer: IntersectionObserver | null = null;
  private isIntersecting = false;
  private visibleElapsedMs = 0;
  private tickHandle: ReturnType<typeof setInterval> | null = null;
  private emittedViewForDocId: string | null = null;
  private wasSavingEdit = false;

  constructor() {
    // Close inline editor automatically once a save completes
    effect(() => {
      const saving = this.isSavingEdit();
      if (this.wasSavingEdit && !saving && this.isEditing()) {
        this.isEditing.set(false);
      }
      this.wasSavingEdit = saving;
    });

    // Reset view timer if this card starts rendering a different message
    effect(() => {
      const msg = this.message();
      const needsTracking = this.shouldTrackView();
      if (!needsTracking) {
        this.stopTick();
      } else if (this.isIntersecting && this.emittedViewForDocId !== msg.docId) {
        this.startTick();
      }
    });

    this.destroyRef.onDestroy(() => {
      this.stopTick();
      this.observer?.disconnect();
      this.observer = null;
    });
  }

  ngAfterViewInit(): void {
    if (typeof IntersectionObserver === 'undefined') return;
    this.observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        this.isIntersecting = Boolean(entry?.isIntersecting && entry.intersectionRatio >= 0.5);
        if (this.isIntersecting && this.shouldTrackView()) {
          this.startTick();
        } else {
          this.stopTick();
        }
      },
      { threshold: [0, 0.5, 1] },
    );
    this.observer.observe(this.hostEl.nativeElement);
  }

  private shouldTrackView(): boolean {
    const msg = this.message();
    const state = this.deliveryState();
    return (
      this.alignment() === 'from-them' &&
      !msg.viewedByRecipient?.viewedAt &&
      Boolean(msg.docId) &&
      state !== 'sending' &&
      state !== 'failed' &&
      this.emittedViewForDocId !== msg.docId
    );
  }

  private startTick(): void {
    if (this.tickHandle !== null) return;
    const stepMs = 1000;
    this.tickHandle = setInterval(() => {
      if (!this.isIntersecting || !this.shouldTrackView()) {
        this.stopTick();
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      this.visibleElapsedMs += stepMs;
      if (this.visibleElapsedMs >= this.viewThresholdMs()) {
        const docId = this.message().docId;
        this.emittedViewForDocId = docId;
        this.stopTick();
        this.viewedForThreshold.emit(docId);
      }
    }, stepMs);
  }

  private stopTick(): void {
    if (this.tickHandle !== null) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
  }

  toggleMenu(): void {
    this.menuOpen.update((open) => !open);
  }

  closeMenu(): void {
    this.menuOpen.set(false);
  }

  startEdit(): void {
    this.menuOpen.set(false);
    this.editDraft.set(this.message().bodyText);
    this.editSessionKey.update((k) => k + 1);
    this.isEditing.set(true);
  }

  cancelEdit(): void {
    this.isEditing.set(false);
    this.editDraft.set('');
  }

  submitEdit(): void {
    const bodyText = this.editDraft().trim();
    if (!bodyText || this.isSavingEdit()) return;
    if (bodyText === this.message().bodyText.trim()) {
      this.isEditing.set(false);
      return;
    }
    this.saveEdit.emit({ messageId: this.message().docId, bodyText });
  }

  toggleHistory(): void {
    this.menuOpen.set(false);
    this.showHistory.update((open) => !open);
  }

  isImageAttachment(att: SupportAttachment): boolean {
    return isImageAttachment(att);
  }

  isPdfAttachment(att: SupportAttachment): boolean {
    return isPdfAttachment(att);
  }

  formatSize(bytes?: number): string {
    return formatAttachmentSize(bytes);
  }

  onPreviewAttachment(att: SupportAttachment): void {
    this.previewAttachment.emit({ messageId: this.message().docId, attachment: att });
  }

  requestDeleteAttachment(att: SupportAttachment): void {
    this.confirmingDeleteAttId.set(att.id);
  }

  cancelDeleteAttachment(): void {
    this.confirmingDeleteAttId.set(null);
  }

  confirmDeleteAttachment(att: SupportAttachment): void {
    this.confirmingDeleteAttId.set(null);
    this.deleteAttachment.emit({ messageId: this.message().docId, attachment: att });
  }
}
