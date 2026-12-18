/*
  Full notifications history view. Unlike the home feed (app-notifications-list)
  which only shows unread (dismissed === false) notifications, this view lists the
  member's entire notification history and lets them:
    - mark a notification read / unread (toggles `dismissed`)
    - permanently delete a notification
  It also cross-links with the Notification Settings page.

  Usage (routed):
    <app-notifications-view></app-notifications-view>
*/

import {
  Component,
  ChangeDetectionStrategy,
  inject,
  computed,
  signal,
  OnDestroy,
} from '@angular/core';
import { DatePipe, NgTemplateOutlet } from '@angular/common';
import {
  MemberNotification,
  NotificationAudience,
  NotificationStyle,
  notificationAudience,
  notificationStyle,
} from '../../../functions/src/data-model/notifications';
import { NotificationService } from '../notification.service';
import { FirebaseStateService } from '../firebase-state.service';
import { RoutingService } from '../routing.service';
import { AppPathPatterns, Views } from '../app.config';
import { IconComponent } from '../icons/icon.component';
import { MarkdownViewer } from '../markdown-editor/markdown-viewer';
import { PasswordSetupComponent } from '../inline-auth/password-setup.component';

type NotificationFilter = 'all' | 'unread';
const VALID_FILTERS: NotificationFilter[] = ['all', 'unread'];
const DEFAULT_FILTER: NotificationFilter = 'all';

@Component({
  selector: 'app-notifications-view',
  standalone: true,
  imports: [DatePipe, NgTemplateOutlet, IconComponent, MarkdownViewer, PasswordSetupComponent],
  templateUrl: './notifications-view.html',
  styleUrl: './notifications-view.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(window:resize)': 'closeMenu()',
    '(window:scroll)': 'closeMenu()',
  },
})
export class NotificationsViewComponent implements OnDestroy {
  private notificationService = inject(NotificationService);
  private firebaseService = inject(FirebaseStateService);
  private routingService: RoutingService<AppPathPatterns> = inject(RoutingService);

  // Id of the notification awaiting delete confirmation (inline two-step).
  confirmingDeleteId = signal<string | null>(null);

  // Id of the notification whose "..." actions dropdown is currently open.
  openMenuId = signal<string | null>(null);
  menuStyle = signal<{
    top?: string;
    bottom?: string;
    right?: string;
    left?: string;
    maxHeight?: string;
  }>({});

  // Set of notification IDs currently undergoing the delete collapse animation.
  protected deletingIds = signal<Set<string>>(new Set());

  // Brief confirmation notice (e.g. after marking an admin item done for all).
  actionNotice = signal<string | null>(null);
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;

  protected syncError = this.notificationService.syncError;
  protected settingsHref = this.routingService.hrefForView(Views.UserNotificationSettings);

  isAdmin = computed(() => Boolean(this.firebaseService.user()?.isAdmin));

  protected onDismissError() {
    this.notificationService.dismissSyncError();
  }

  constructor() {
    this.notificationService.subscribeToAllNotifications();
  }

  ngOnDestroy() {
    if (this.noticeTimer !== null) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
    this.notificationService.unsubscribeFromAllNotifications();
  }

  // The active All / Unread filter, derived from the `filter` URL param.
  activeFilter = computed<NotificationFilter>(() => {
    const param = this.routingService.signals[Views.Notifications].urlParams.filter();
    if (param && VALID_FILTERS.includes(param as NotificationFilter)) {
      return param as NotificationFilter;
    }
    return DEFAULT_FILTER;
  });

  allNotifications = this.notificationService.allNotifications;

  unreadCount = computed(
    () => this.allNotifications().filter((n) => !n.dismissed).length,
  );

  // Read-state filter (All / Unread).
  visibleNotifications = computed(() => {
    const list = this.allNotifications();
    if (this.activeFilter() === 'unread') {
      return list.filter((n) => !n.dismissed);
    }
    return list;
  });

  // Style filter (All / To do / FYI), derived from the `style` URL param.
  styleFilter = computed<'all' | 'action' | 'info'>(() => {
    const param = this.routingService.signals[Views.Notifications].urlParams.style();
    if (param === 'action' || param === 'info') {
      return param;
    }
    return 'all';
  });

  actionCount = computed(
    () => this.visibleNotifications().filter((n) => this.styleOf(n) === 'action').length,
  );
  infoCount = computed(
    () => this.visibleNotifications().filter((n) => this.styleOf(n) === 'info').length,
  );

  filteredNotifications = computed(() => {
    const style = this.styleFilter();
    const list = this.visibleNotifications();
    if (style === 'all') return list;
    return list.filter((n) => this.styleOf(n) === style);
  });

  setStyleFilter(style: 'all' | 'action' | 'info') {
    this.routingService.signals[Views.Notifications].urlParams.style.set(
      style === 'all' ? '' : style,
    );
  }

  styleOf(n: MemberNotification): NotificationStyle {
    return notificationStyle(n.kind);
  }

  audienceOf(n: MemberNotification): NotificationAudience {
    return notificationAudience(n);
  }

  canMarkDoneForAll(n: MemberNotification): boolean {
    return this.isAdmin() && this.audienceOf(n) === NotificationAudience.Admin;
  }

  setFilter(filter: NotificationFilter) {
    this.routingService.signals[Views.Notifications].urlParams.filter.set(filter);
  }

  closeMenu() {
    if (this.openMenuId() !== null) {
      this.openMenuId.set(null);
    }
  }

  toggleMenu(id: string, event: Event) {
    event.stopPropagation();
    if (this.openMenuId() === id) {
      this.openMenuId.set(null);
      return;
    }

    const trigger = event.currentTarget as HTMLElement | null;
    const rect = trigger?.getBoundingClientRect();
    const estimatedMenuHeight = 220;
    const margin = 8;
    const gap = 4;
    const viewportH = typeof window !== 'undefined' ? window.innerHeight : 800;
    const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1024;

    if (rect && (rect.width > 0 || rect.height > 0)) {
      const spaceBelow = viewportH - rect.bottom - gap - margin;
      const spaceAbove = rect.top - gap - margin;
      const openUpward = spaceBelow < estimatedMenuHeight && spaceAbove > spaceBelow;
      const right = Math.max(margin, Math.round(viewportW - rect.right));
      const maxHeight = Math.max(120, Math.floor(openUpward ? spaceAbove : spaceBelow));

      this.menuStyle.set(
        openUpward
          ? {
              top: 'auto',
              bottom: `${Math.max(margin, Math.round(viewportH - rect.top + gap))}px`,
              right: `${right}px`,
              left: 'auto',
              maxHeight: `${maxHeight}px`,
            }
          : {
              top: `${Math.max(margin, Math.round(rect.bottom + gap))}px`,
              bottom: 'auto',
              right: `${right}px`,
              left: 'auto',
              maxHeight: `${maxHeight}px`,
            },
      );
    } else {
      this.menuStyle.set({});
    }

    this.openMenuId.set(id);
  }

  private showActionNotice(message: string) {
    if (this.noticeTimer !== null) {
      clearTimeout(this.noticeTimer);
    }
    this.actionNotice.set(message);
    this.noticeTimer = setTimeout(() => {
      this.actionNotice.set(null);
      this.noticeTimer = null;
    }, 4000);
  }

  dismissActionNotice() {
    if (this.noticeTimer !== null) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
    this.actionNotice.set(null);
  }

  // A notification relates to a grading whenever its data carries a
  // gradingDocId. We detect by that field rather than an allow-list of kinds so
  // every grading-related notification (current or future) links correctly.
  private gradingDocIdOf(n: MemberNotification): string | null {
    const data = n.data as { gradingDocId?: string } | undefined;
    return data?.gradingDocId || null;
  }

  isGradingNotification(n: MemberNotification): boolean {
    return this.gradingDocIdOf(n) !== null;
  }

  // Href to the grading detail view for grading notifications, else null.
  gradingHref(n: MemberNotification): string | null {
    const gradingDocId = this.gradingDocIdOf(n);
    if (!gradingDocId) {
      return null;
    }
    return this.routingService.hrefForView(Views.GradingView, {
      gradingId: gradingDocId,
    });
  }

  async onMarkRead(id: string) {
    this.closeMenu();
    try {
      await this.notificationService.dismissNotification(id);
    } catch (e) {
      console.error('Failed to mark notification read', e);
    }
  }

  async onMarkDoneForAll(n: MemberNotification) {
    this.closeMenu();
    if (!this.canMarkDoneForAll(n)) return;
    try {
      await this.notificationService.dismissNotificationForAll(n);
      this.showActionNotice('Marked as done for all admins.');
    } catch (e) {
      console.error('Failed to mark notification done for all admins', e);
    }
  }

  async onMarkUnread(id: string) {
    this.closeMenu();
    try {
      await this.notificationService.markUnread(id);
    } catch (e) {
      console.error('Failed to mark notification unread', e);
    }
  }

  async onMarkAllRead() {
    try {
      await this.notificationService.dismissAll();
    } catch (e) {
      console.error('Failed to mark all notifications read', e);
    }
  }

  requestDelete(id: string) {
    this.closeMenu();
    this.confirmingDeleteId.set(id);
  }

  cancelDelete() {
    this.confirmingDeleteId.set(null);
  }

  async confirmDelete(id: string) {
    try {
      // Add to the deleting set to trigger CSS collapse/shrink animation
      this.deletingIds.update((set) => {
        const newSet = new Set(set);
        newSet.add(id);
        return newSet;
      });

      // Wait 300ms for the animation to complete before removal
      await new Promise((resolve) => setTimeout(resolve, 300));

      await this.notificationService.deleteNotification(id);
    } catch (e) {
      console.error('Failed to delete notification', e);
    } finally {
      this.deletingIds.update((set) => {
        const newSet = new Set(set);
        newSet.delete(id);
        return newSet;
      });
      this.confirmingDeleteId.set(null);
    }
  }
}
