import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { SupportService } from '../support.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { FeatureFlagsService } from '../../feature-flags.service';
import { RoutingService } from '../../routing.service';
import { AppPathPatterns, Views } from '../../app.config';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { ActivityBarComponent } from '../../activity-bar/activity-bar.component';
import { SupportMergeModalComponent } from '../support-merge-modal/support-merge-modal';
import { SupportAiSkillModalComponent } from '../support-ai-skill-modal/support-ai-skill-modal';
import {
  FEATURE_ROLLOUT_STAGE_LABELS,
  FeatureRolloutStage,
} from '../../../../functions/src/data-model/feature-flags';
import {
  MergeSupportThreadsResponse,
  SUPPORT_CATEGORY_LABELS,
  SupportChannel,
  SupportStatusAction,
  SupportThread,
  SupportThreadStatus,
  getAdditionalParticipantEmails,
  getAdminDisplaySubject,
  getAdminReferenceSubject,
  supportDaysUntilPurge,
} from '../../../../functions/src/data-model/support';

export type SupportInboxTab = 'unassigned' | 'mine' | 'all' | 'completed' | 'deleted';

@Component({
  selector: 'app-admin-support-inbox',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    IconComponent,
    SpinnerComponent,
    ActivityBarComponent,
    SupportMergeModalComponent,
    SupportAiSkillModalComponent,
  ],
  templateUrl: './admin-support-inbox.html',
  styleUrl: './admin-support-inbox.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'closeThreadMenu()',
  },
})
export class AdminSupportInboxComponent implements OnInit {
  private supportService = inject(SupportService);
  private firebaseState = inject(FirebaseStateService);
  public featureFlags = inject(FeatureFlagsService);
  public routingService: RoutingService<AppPathPatterns> = inject(RoutingService);
  private destroyRef = inject(DestroyRef);

  readonly Views = Views;
  readonly FeatureRolloutStage = FeatureRolloutStage;
  readonly SupportThreadStatus = SupportThreadStatus;
  readonly SupportChannel = SupportChannel;
  readonly categoryLabels = SUPPORT_CATEGORY_LABELS;
  readonly rolloutStageLabels = FEATURE_ROLLOUT_STAGE_LABELS;
  readonly adminDisplaySubject = getAdminDisplaySubject;
  readonly adminReferenceSubject = getAdminReferenceSubject;
  readonly additionalParticipantEmails = getAdditionalParticipantEmails;
  readonly daysUntilPurge = supportDaysUntilPurge;

  readonly featureSettingsHref = computed(() =>
    this.routingService.hrefForView(Views.Settings, { tab: 'features' }),
  );

  readonly threads = signal<SupportThread[]>([]);
  readonly isLoading = signal(true);
  readonly errorMessage = signal('');
  readonly statusMessage = signal('');
  readonly openMenuThreadId = signal<string | null>(null);
  readonly busyThreadId = signal<string | null>(null);
  readonly busyActionLabel = signal('Updating conversation...');
  readonly mergeModalThread = signal<SupportThread | null>(null);
  readonly showAiSkillModal = signal(false);

  readonly activeTab = signal<SupportInboxTab>('unassigned');
  readonly searchQuery = signal('');
  readonly channelFilter = signal<'all' | SupportChannel>('all');

  readonly currentAdminEmail = computed(() =>
    (this.firebaseState.user()?.firebaseUser.email || '').trim().toLowerCase(),
  );

  readonly unassignedCount = computed(
    () => this.threads().filter((t) => t.status === SupportThreadStatus.Open).length,
  );

  readonly mineCount = computed(() => {
    const me = this.currentAdminEmail();
    return this.threads().filter(
      (t) =>
        t.assigneeEmail === me &&
        (t.status === SupportThreadStatus.Assigned ||
          t.status === SupportThreadStatus.WaitingOnMember),
    ).length;
  });

  readonly allOpenCount = computed(
    () =>
      this.threads().filter(
        (t) =>
          t.status === SupportThreadStatus.Open ||
          t.status === SupportThreadStatus.Assigned ||
          t.status === SupportThreadStatus.WaitingOnMember,
      ).length,
  );

  readonly completedCount = computed(
    () => this.threads().filter((t) => t.status === SupportThreadStatus.Completed).length,
  );

  readonly deletedCount = computed(
    () =>
      this.threads().filter(
        (t) =>
          t.status === SupportThreadStatus.Deleted ||
          t.status === SupportThreadStatus.Archived,
      ).length,
  );

  readonly filteredThreads = computed(() => {
    const tab = this.activeTab();
    const q = this.searchQuery().trim().toLowerCase();
    const ch = this.channelFilter();
    const me = this.currentAdminEmail();

    return this.threads().filter((t) => {
      if (tab === 'unassigned' && t.status !== SupportThreadStatus.Open) return false;
      if (
        tab === 'mine' &&
        !(
          t.assigneeEmail === me &&
          (t.status === SupportThreadStatus.Assigned ||
            t.status === SupportThreadStatus.WaitingOnMember)
        )
      ) {
        return false;
      }
      if (
        tab === 'all' &&
        t.status !== SupportThreadStatus.Open &&
        t.status !== SupportThreadStatus.Assigned &&
        t.status !== SupportThreadStatus.WaitingOnMember
      ) {
        return false;
      }
      if (tab === 'completed' && t.status !== SupportThreadStatus.Completed) return false;
      if (
        tab === 'deleted' &&
        t.status !== SupportThreadStatus.Deleted &&
        t.status !== SupportThreadStatus.Archived
      ) {
        return false;
      }

      if (ch !== 'all' && t.channel !== ch) return false;

      if (q) {
        const hay = [
          t.adminThreadSubject || '',
          t.requesterSpecifiedSubject,
          t.requesterName,
          t.requesterEmail,
          ...(t.participantEmails || []),
          t.memberId || '',
          t.assigneeName || '',
          t.lastMessagePreview,
          t.isSpam ? 'spam' : '',
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  ngOnInit(): void {
    const urlTab = this.routingService.signals[Views.AdminSupportInbox]?.urlParams?.tab?.();
    if (
      urlTab === 'unassigned' ||
      urlTab === 'mine' ||
      urlTab === 'all' ||
      urlTab === 'completed' ||
      urlTab === 'deleted'
    ) {
      this.activeTab.set(urlTab);
    } else if (urlTab === 'archived') {
      // Legacy ?tab=archived links map cleanly to Completed
      this.activeTab.set('completed');
    }

    const unsub = this.supportService.watchAdminThreads(
      (list) => {
        this.threads.set(list);
        this.isLoading.set(false);
        this.errorMessage.set('');
      },
      (err) => {
        this.errorMessage.set(`Failed to load support inbox: ${err.message}`);
        this.isLoading.set(false);
      },
    );
    this.destroyRef.onDestroy(() => unsub());
  }

  selectTab(tab: SupportInboxTab): void {
    this.openMenuThreadId.set(null);
    this.activeTab.set(tab);
    this.routingService.signals[Views.AdminSupportInbox]?.urlParams?.tab?.set(tab);
  }

  threadHref(threadId: string): string {
    return this.routingService.hrefForView(Views.AdminSupportThread, { threadId });
  }

  openThread(threadId: string): void {
    this.routingService.navigateTo(`admin/support/${threadId}`);
  }

  toggleThreadMenu(event: Event, threadId: string): void {
    event.preventDefault();
    event.stopPropagation();
    this.openMenuThreadId.update((current) => (current === threadId ? null : threadId));
  }

  closeThreadMenu(): void {
    if (this.openMenuThreadId() !== null) {
      this.openMenuThreadId.set(null);
    }
  }

  async quickAccept(event: Event, thread: SupportThread): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    this.openMenuThreadId.set(null);
    this.busyThreadId.set(thread.docId);
    this.busyActionLabel.set('Assigning conversation...');
    this.errorMessage.set('');
    this.statusMessage.set('');
    try {
      await this.supportService.claimThread({ threadId: thread.docId });
      this.statusMessage.set(`Accepted "${this.adminDisplaySubject(thread)}".`);
      this.openThread(thread.docId);
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to accept conversation.',
      );
    } finally {
      this.busyThreadId.set(null);
    }
  }

  async acceptThreadFromMenu(event: Event, thread: SupportThread, force = false): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    this.openMenuThreadId.set(null);
    this.busyThreadId.set(thread.docId);
    this.busyActionLabel.set(force ? 'Taking over conversation...' : 'Assigning conversation...');
    this.errorMessage.set('');
    this.statusMessage.set('');
    try {
      await this.supportService.claimThread({ threadId: thread.docId, force });
      this.statusMessage.set(
        force
          ? `Took over "${this.adminDisplaySubject(thread)}".`
          : `Accepted "${this.adminDisplaySubject(thread)}".`,
      );
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to assign conversation.',
      );
    } finally {
      this.busyThreadId.set(null);
    }
  }

  async runThreadStatusAction(
    event: Event,
    thread: SupportThread,
    action: SupportStatusAction,
  ): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    this.openMenuThreadId.set(null);
    this.busyThreadId.set(thread.docId);
    this.busyActionLabel.set(
      action === 'complete'
        ? 'Marking complete...'
        : action === 'mark_spam'
          ? 'Marking as spam...'
          : action === 'delete' || action === 'archive'
            ? 'Moving to Deleted...'
            : action === 'reopen'
              ? 'Reopening conversation...'
              : 'Releasing to queue...',
    );
    this.errorMessage.set('');
    this.statusMessage.set('');
    try {
      await this.supportService.updateStatus({ threadId: thread.docId, action });
      const title = this.adminDisplaySubject(thread);
      if (action === 'complete') {
        this.statusMessage.set(`Marked "${title}" complete.`);
      } else if (action === 'mark_spam') {
        this.statusMessage.set(
          `Marked "${title}" as spam and moved to Deleted (auto-deletes in 30 days).`,
        );
      } else if (action === 'delete' || action === 'archive') {
        this.statusMessage.set(`Moved "${title}" to Deleted (auto-deletes in 30 days).`);
      } else if (action === 'reopen') {
        this.statusMessage.set(`Reopened "${title}".`);
      } else {
        this.statusMessage.set(`Released "${title}" back to the unassigned queue.`);
      }
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to update conversation status.',
      );
    } finally {
      this.busyThreadId.set(null);
    }
  }

  openMergeFromMenu(event: Event, thread: SupportThread): void {
    event.preventDefault();
    event.stopPropagation();
    this.openMenuThreadId.set(null);
    this.errorMessage.set('');
    this.statusMessage.set('');
    this.mergeModalThread.set(thread);
  }

  onMergedFromInbox(res: MergeSupportThreadsResponse): void {
    this.mergeModalThread.set(null);
    this.statusMessage.set(
      `Merged ${res.movedMessageCount} message${res.movedMessageCount === 1 ? '' : 's'} into target conversation.`,
    );
    this.openThread(res.targetThreadId);
  }

  isDeletedStatus(status: SupportThreadStatus): boolean {
    return status === SupportThreadStatus.Deleted || status === SupportThreadStatus.Archived;
  }

  statusLabel(thread: SupportThread): string {
    switch (thread.status) {
      case SupportThreadStatus.Open:
        return 'Unassigned';
      case SupportThreadStatus.Assigned:
        return thread.assigneeName ? `Being handled by: ${thread.assigneeName}` : 'In progress';
      case SupportThreadStatus.WaitingOnMember:
        return thread.assigneeName
          ? `Waiting on reply · Being handled by: ${thread.assigneeName}`
          : 'Waiting on reply';
      case SupportThreadStatus.Completed:
        return 'Completed';
      case SupportThreadStatus.Deleted:
      case SupportThreadStatus.Archived:
        return 'Deleted';
      default:
        return thread.status;
    }
  }
}
