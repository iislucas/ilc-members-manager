import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { SupportService } from '../support.service';
import { IconComponent } from '../../icons/icon.component';
import { ActivityBarComponent } from '../../activity-bar/activity-bar.component';
import {
  SUPPORT_CATEGORY_LABELS,
  SplitSupportThreadResponse,
  SupportCategory,
  SupportMessage,
  SupportMessageAuthorRole,
  SupportSplitMode,
  SupportThread,
  getAdminDisplaySubject,
  makeSupportPreview,
} from '../../../../functions/src/data-model/support';

@Component({
  selector: 'app-support-split-modal',
  standalone: true,
  imports: [CommonModule, FormsModule, IconComponent, ActivityBarComponent],
  templateUrl: './support-split-modal.html',
  styleUrl: './support-split-modal.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'onEscape()',
  },
})
export class SupportSplitModalComponent {
  private supportService = inject(SupportService);

  readonly sourceThread = input<SupportThread | null>(null);
  readonly messages = input<readonly SupportMessage[]>([]);
  readonly closed = output<void>();
  readonly splitCompleted = output<SplitSupportThreadResponse>();

  readonly adminDisplaySubject = getAdminDisplaySubject;
  readonly previewText = makeSupportPreview;
  readonly SupportMessageAuthorRole = SupportMessageAuthorRole;
  readonly categoryOptions = Object.values(SupportCategory).map((value) => ({
    value,
    label: SUPPORT_CATEGORY_LABELS[value],
  }));

  readonly mode = signal<SupportSplitMode>('extract_followup');
  readonly newSubject = signal('');
  readonly category = signal<SupportCategory>(SupportCategory.Other);
  readonly selectedMessageIds = signal<string[]>([]);
  readonly openingText = signal('');
  readonly assignToSelf = signal(true);
  readonly aiRationale = signal('');

  readonly isAiLoading = signal(false);
  readonly isSubmitting = signal(false);
  readonly errorMessage = signal('');

  readonly canMoveMessages = computed(() => this.messages().length >= 2);
  readonly remainingMessageCount = computed(
    () => this.messages().length - this.selectedMessageIds().length,
  );

  readonly canSubmit = computed(() => {
    if (this.isSubmitting() || this.isAiLoading()) return false;
    const subj = this.newSubject().trim();
    if (subj.length < 2) return false;
    if (this.mode() === 'move_messages') {
      const sel = this.selectedMessageIds().length;
      return sel >= 1 && sel < this.messages().length;
    }
    return this.openingText().trim().length > 0;
  });

  constructor() {
    effect(() => {
      const src = this.sourceThread();
      const msgs = this.messages();
      if (!src) {
        this.errorMessage.set('');
        this.aiRationale.set('');
        return;
      }
      this.errorMessage.set('');
      this.aiRationale.set('');
      this.category.set(src.category || SupportCategory.Other);
      this.assignToSelf.set(true);
      this.selectedMessageIds.set([]);
      this.newSubject.set(`Follow-up: ${getAdminDisplaySubject(src)}`.slice(0, 200));
      // Default to moving messages if there are >= 2 messages; otherwise extract_followup
      this.mode.set(msgs.length >= 2 ? 'move_messages' : 'extract_followup');
      // Seed openingText with the latest requester message (or latest message) so admin can trim to part 2
      const requesterMsgs = msgs.filter(
        (m) =>
          m.authorRole === SupportMessageAuthorRole.Member ||
          m.authorRole === SupportMessageAuthorRole.Guest,
      );
      const seedMsg = requesterMsgs[requesterMsgs.length - 1] ?? msgs[msgs.length - 1];
      this.openingText.set(seedMsg?.bodyText || '');
    });
  }

  onEscape(): void {
    if (this.sourceThread() && !this.isSubmitting()) {
      this.closed.emit();
    }
  }

  onBackdropClick(): void {
    if (!this.isSubmitting()) {
      this.closed.emit();
    }
  }

  setMode(next: SupportSplitMode): void {
    if (next === 'move_messages' && !this.canMoveMessages()) return;
    this.mode.set(next);
  }

  isMessageSelected(messageId: string): boolean {
    return this.selectedMessageIds().includes(messageId);
  }

  toggleMessageSelection(messageId: string): void {
    this.selectedMessageIds.update((prev) =>
      prev.includes(messageId) ? prev.filter((id) => id !== messageId) : [...prev, messageId],
    );
  }

  async suggestWithAi(): Promise<void> {
    const src = this.sourceThread();
    if (!src || this.isAiLoading() || this.isSubmitting()) return;

    this.isAiLoading.set(true);
    this.errorMessage.set('');
    try {
      const res = await this.supportService.suggestSplit({ threadId: src.docId });
      this.newSubject.set(res.suggestedSubject);
      this.category.set(res.suggestedCategory);
      this.aiRationale.set(res.rationale);
      if (res.suggestedMode === 'move_messages' && this.canMoveMessages()) {
        this.mode.set('move_messages');
        this.selectedMessageIds.set(res.suggestedMessageIds || []);
      } else {
        this.mode.set('extract_followup');
        if (res.suggestedOpeningText) {
          this.openingText.set(res.suggestedOpeningText);
        }
      }
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to suggest split with AI.',
      );
    } finally {
      this.isAiLoading.set(false);
    }
  }

  async submitSplit(): Promise<void> {
    const src = this.sourceThread();
    if (!src || !this.canSubmit()) return;

    this.isSubmitting.set(true);
    this.errorMessage.set('');
    try {
      const currentMode = this.mode();
      const res = await this.supportService.splitThread({
        sourceThreadId: src.docId,
        mode: currentMode,
        newSubject: this.newSubject().trim(),
        category: this.category(),
        ...(currentMode === 'move_messages'
          ? { messageIds: this.selectedMessageIds() }
          : { openingText: this.openingText().trim() }),
        assignToSelf: this.assignToSelf(),
      });
      this.splitCompleted.emit(res);
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to split conversation.',
      );
    } finally {
      this.isSubmitting.set(false);
    }
  }
}
