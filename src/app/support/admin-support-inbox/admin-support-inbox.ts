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
import {
  FEATURE_ROLLOUT_STAGE_LABELS,
  FeatureRolloutStage,
} from '../../../../functions/src/data-model/feature-flags';
import {
  SUPPORT_CATEGORY_LABELS,
  SupportChannel,
  SupportThread,
  SupportThreadStatus,
  getAdminDisplaySubject,
  getAdminReferenceSubject,
} from '../../../../functions/src/data-model/support';

export type SupportInboxTab = 'unassigned' | 'mine' | 'all' | 'completed' | 'archived';

@Component({
  selector: 'app-admin-support-inbox',
  standalone: true,
  imports: [CommonModule, FormsModule, IconComponent, SpinnerComponent, ActivityBarComponent],
  templateUrl: './admin-support-inbox.html',
  styleUrl: './admin-support-inbox.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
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

  readonly featureSettingsHref = computed(() =>
    this.routingService.hrefForView(Views.Settings, { tab: 'features' }),
  );

  readonly threads = signal<SupportThread[]>([]);
  readonly isLoading = signal(true);
  readonly errorMessage = signal('');
  readonly statusMessage = signal('');
  readonly isSyncing = signal(false);
  readonly claimingThreadId = signal<string | null>(null);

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

  readonly archivedCount = computed(
    () => this.threads().filter((t) => t.status === SupportThreadStatus.Archived).length,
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
      if (tab === 'archived' && t.status !== SupportThreadStatus.Archived) return false;

      if (ch !== 'all' && t.channel !== ch) return false;

      if (q) {
        const hay = [
          t.adminThreadSubject || '',
          t.requesterSpecifiedSubject,
          t.requesterName,
          t.requesterEmail,
          t.memberId || '',
          t.assigneeName || '',
          t.lastMessagePreview,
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
      urlTab === 'archived'
    ) {
      this.activeTab.set(urlTab);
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
    this.activeTab.set(tab);
    this.routingService.signals[Views.AdminSupportInbox]?.urlParams?.tab?.set(tab);
  }

  threadHref(threadId: string): string {
    return this.routingService.hrefForView(Views.AdminSupportThread, { threadId });
  }

  openThread(threadId: string): void {
    this.routingService.navigateTo(`admin/support/${threadId}`);
  }

  async quickAccept(event: Event, thread: SupportThread): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    this.claimingThreadId.set(thread.docId);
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
      this.claimingThreadId.set(null);
    }
  }

  async syncEmailNow(): Promise<void> {
    this.isSyncing.set(true);
    this.errorMessage.set('');
    this.statusMessage.set('');
    try {
      const res = await this.supportService.manualSyncEmails();
      if (!res.configured) {
        this.statusMessage.set(
          res.message ||
            'Inbound email sync is ready once GMAIL_SUPPORT_CREDENTIALS secret is configured.',
        );
      } else {
        this.statusMessage.set(
          `Email sync complete: ${res.processedCount} new message(s), ${res.skippedCount} skipped.`,
        );
      }
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Email sync failed.');
    } finally {
      this.isSyncing.set(false);
    }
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
      case SupportThreadStatus.Archived:
        return 'Archived';
      default:
        return thread.status;
    }
  }
}
