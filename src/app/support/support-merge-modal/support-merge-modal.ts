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
import { SpinnerComponent } from '../../spinner/spinner.component';
import {
  MergeSupportThreadsResponse,
  SupportChannel,
  SupportMergeCandidate,
  SupportThread,
  SupportThreadStatus,
  getAdminDisplaySubject,
} from '../../../../functions/src/data-model/support';

@Component({
  selector: 'app-support-merge-modal',
  standalone: true,
  imports: [CommonModule, FormsModule, IconComponent, ActivityBarComponent, SpinnerComponent],
  templateUrl: './support-merge-modal.html',
  styleUrl: './support-merge-modal.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'onEscape()',
  },
})
export class SupportMergeModalComponent {
  private supportService = inject(SupportService);

  readonly sourceThread = input<SupportThread | null>(null);
  readonly closed = output<void>();
  readonly merged = output<MergeSupportThreadsResponse>();

  readonly SupportThreadStatus = SupportThreadStatus;
  readonly SupportChannel = SupportChannel;
  readonly adminDisplaySubject = getAdminDisplaySubject;

  readonly candidates = signal<SupportMergeCandidate[]>([]);
  readonly activeCount = signal(0);
  readonly completedCount = signal(0);
  readonly includeCompleted = signal(false);
  readonly searchQuery = signal('');
  readonly selectedTargetId = signal<string | null>(null);
  readonly reopenTargetIfCompleted = signal(true);
  readonly usedAi = signal(false);
  readonly aiModel = signal('');

  readonly isLoading = signal(false);
  readonly isAiLoading = signal(false);
  readonly isMerging = signal(false);
  readonly errorMessage = signal('');

  readonly selectedCandidate = computed(() => {
    const id = this.selectedTargetId();
    if (!id) return null;
    return this.candidates().find((c) => c.threadId === id) ?? null;
  });

  readonly selectedTargetIsCompleted = computed(() => {
    const c = this.selectedCandidate();
    return Boolean(
      c &&
        (c.status === SupportThreadStatus.Completed || c.status === SupportThreadStatus.Archived),
    );
  });

  readonly filteredCandidates = computed(() => {
    const q = this.searchQuery().trim().toLowerCase();
    const list = this.candidates();
    if (!q) return list;
    return list.filter((c) =>
      [c.subject, c.requesterName, c.requesterEmail, c.lastMessagePreview, c.assigneeName || '']
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  });

  readonly aiMatchCount = computed(() => this.candidates().filter((c) => c.aiRecommended).length);

  private loadSeq = 0;

  constructor() {
    effect(() => {
      const src = this.sourceThread();
      if (!src) {
        this.candidates.set([]);
        this.selectedTargetId.set(null);
        this.errorMessage.set('');
        this.searchQuery.set('');
        this.includeCompleted.set(false);
        this.usedAi.set(false);
        this.aiModel.set('');
        return;
      }
      this.selectedTargetId.set(null);
      this.searchQuery.set('');
      this.includeCompleted.set(false);
      this.reopenTargetIfCompleted.set(true);
      this.usedAi.set(false);
      this.aiModel.set('');
      this.errorMessage.set('');
      void this.loadCandidates(src.docId, false, false);
    });
  }

  onEscape(): void {
    if (this.sourceThread() && !this.isMerging()) {
      this.closed.emit();
    }
  }

  onBackdropClick(): void {
    if (!this.isMerging()) {
      this.closed.emit();
    }
  }

  onIncludeCompletedChange(checked: boolean): void {
    const src = this.sourceThread();
    this.includeCompleted.set(checked);
    if (src) {
      void this.loadCandidates(src.docId, checked, false);
    }
  }

  runAiSuggest(): void {
    const src = this.sourceThread();
    if (!src || this.isAiLoading() || this.isMerging()) return;
    void this.loadCandidates(src.docId, this.includeCompleted(), true);
  }

  private async loadCandidates(
    sourceThreadId: string,
    includeCompleted: boolean,
    useAi: boolean,
  ): Promise<void> {
    const seq = ++this.loadSeq;
    if (useAi) {
      this.isAiLoading.set(true);
    } else {
      this.isLoading.set(true);
    }
    this.errorMessage.set('');
    try {
      const res = await this.supportService.suggestMergeCandidates({
        sourceThreadId,
        includeCompleted,
        completedLimit: 20,
        useAi,
      });
      if (seq !== this.loadSeq) return;
      this.candidates.set(res.candidates || []);
      this.activeCount.set(res.activeCount ?? 0);
      this.completedCount.set(res.completedCount ?? 0);
      this.usedAi.set(Boolean(res.usedAi));
      this.aiModel.set(res.model || '');

      // Auto-select the top AI match if user hasn't picked one yet
      if (useAi && !this.selectedTargetId()) {
        const topAi = (res.candidates || []).find((c) => c.aiRecommended);
        if (topAi) {
          this.selectedTargetId.set(topAi.threadId);
        }
      }
    } catch (err: unknown) {
      if (seq !== this.loadSeq) return;
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to load merge candidates.',
      );
    } finally {
      if (seq === this.loadSeq) {
        this.isLoading.set(false);
        this.isAiLoading.set(false);
      }
    }
  }

  selectCandidate(threadId: string): void {
    this.selectedTargetId.set(threadId);
  }

  statusLabel(status: SupportThreadStatus): string {
    switch (status) {
      case SupportThreadStatus.Open:
        return 'Unassigned';
      case SupportThreadStatus.Assigned:
        return 'Accepted';
      case SupportThreadStatus.WaitingOnMember:
        return 'Waiting';
      case SupportThreadStatus.Completed:
        return 'Completed';
      case SupportThreadStatus.Archived:
        return 'Archived';
      default:
        return status;
    }
  }

  async confirmMerge(): Promise<void> {
    const src = this.sourceThread();
    const targetId = this.selectedTargetId();
    if (!src || !targetId || this.isMerging()) return;

    this.isMerging.set(true);
    this.errorMessage.set('');
    try {
      const res = await this.supportService.mergeThreads({
        sourceThreadId: src.docId,
        targetThreadId: targetId,
        reopenTargetIfCompleted: this.reopenTargetIfCompleted(),
      });
      this.merged.emit(res);
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to merge conversations.',
      );
    } finally {
      this.isMerging.set(false);
    }
  }
}
