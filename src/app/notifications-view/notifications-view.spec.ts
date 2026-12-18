import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { vi } from 'vitest';
import { NotificationsViewComponent } from './notifications-view';
import { MemberNotification, NotificationKind } from '../../../functions/src/data-model/notifications';
import { NotificationService } from '../notification.service';
import { FirebaseStateService, createFirebaseStateServiceMock } from '../firebase-state.service';
import { RoutingService } from '../routing.service';
import { Views } from '../app.config';

describe('NotificationsViewComponent', () => {
  let component: NotificationsViewComponent;
  let fixture: ComponentFixture<NotificationsViewComponent>;

  let mockNotificationService: any;
  let mockRoutingService: any;
  let filterSignal: any;
  let styleSignal: any;

  const unreadNotif: MemberNotification = {
    docId: 'id1',
    markdown: 'Welcome Student!',
    createdAt: '2026-05-14T12:00:00Z',
    dismissed: false,
    kind: NotificationKind.GradingRequestsYouAsInstructor,
    data: { gradingDocId: 'grading-1', level: 'Student 1', studentName: 'Test Student' },
  };

  const readNotif: MemberNotification = {
    docId: 'id2',
    markdown: 'An old blog post',
    createdAt: '2026-05-10T12:00:00Z',
    dismissed: true,
    kind: NotificationKind.BlogPost,
    data: { blogPath: 'blog', blogCategory: '', lastSeenDateStr: '' },
  };

  beforeEach(async () => {
    filterSignal = signal<string | undefined>(undefined);
    styleSignal = signal<string | undefined>(undefined);

    mockNotificationService = {
      allNotifications: signal([unreadNotif, readNotif]),
      syncError: signal<string | null>(null),
      dismissSyncError: vi.fn(),
      subscribeToAllNotifications: vi.fn(),
      unsubscribeFromAllNotifications: vi.fn(),
      dismissNotification: vi.fn().mockResolvedValue(undefined),
      dismissNotificationForAll: vi.fn().mockResolvedValue(2),
      markUnread: vi.fn().mockResolvedValue(undefined),
      deleteNotification: vi.fn().mockResolvedValue(undefined),
      dismissAll: vi.fn().mockResolvedValue(undefined),
    };

    mockRoutingService = {
      hrefForView: vi.fn().mockReturnValue('#/gradings/grading-1'),
      signals: {
        [Views.Notifications]: {
          urlParams: {
            filter: filterSignal,
            style: styleSignal,
          },
        },
      },
    };

    await TestBed.configureTestingModule({
      imports: [NotificationsViewComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: FirebaseStateService, useValue: createFirebaseStateServiceMock() },
        { provide: NotificationService, useValue: mockNotificationService },
        { provide: RoutingService, useValue: mockRoutingService },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(NotificationsViewComponent);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create and subscribe to all notifications', () => {
    expect(component).toBeTruthy();
    expect(mockNotificationService.subscribeToAllNotifications).toHaveBeenCalled();
  });

  it('should render header-extension-tabs with All and Unread pill-tabs', () => {
    const headerTabs = fixture.nativeElement.querySelector('.header-extension-tabs');
    expect(headerTabs).toBeTruthy();
    const tabs = headerTabs.querySelectorAll('.pill-tab');
    expect(tabs.length).toBe(2);
    expect(tabs[0].textContent).toContain('All (2)');
    expect(tabs[1].textContent).toContain('Unread (1)');
  });

  it('should render style filter pill-tabs with All, To do, and FYI options', () => {
    const controls = fixture.nativeElement.querySelector('.view-controls');
    expect(controls).toBeTruthy();
    const styleTabs = controls.querySelectorAll('.pill-tabs .pill-tab');
    expect(styleTabs.length).toBe(3);
    expect(styleTabs[0].textContent).toContain('All (2)');
    expect(styleTabs[1].textContent).toContain('To do');
    expect(styleTabs[2].textContent).toContain('FYI');

    // Clicking 'action' style tab filters notifications
    styleTabs[1].click();
    fixture.detectChanges();
    expect(component.styleFilter()).toBe('action');

    // id1 is GradingRequestAccepted (action style)
    expect(component.filteredNotifications().length).toBe(1);
    expect(component.filteredNotifications()[0].docId).toBe('id1');

    // Clicking 'info' style tab
    styleTabs[2].click();
    fixture.detectChanges();
    expect(component.styleFilter()).toBe('info');

    // id2 is BlogPost (info style)
    expect(component.filteredNotifications().length).toBe(1);
    expect(component.filteredNotifications()[0].docId).toBe('id2');
  });

  it('should render both read and unread notifications under the "all" filter', () => {
    const cards = fixture.nativeElement.querySelectorAll('.notification-card');
    expect(cards.length).toBe(2);
  });

  it('should show only unread notifications under the "unread" filter', () => {
    filterSignal.set('unread');
    fixture.detectChanges();
    expect(component.visibleNotifications().length).toBe(1);
    expect(component.visibleNotifications()[0].docId).toBe('id1');
  });

  it('should render audience chip on notification cards', () => {
    const chips = fixture.nativeElement.querySelectorAll('.audience-chip');
    expect(chips.length).toBe(2);
    // unreadNotif is GradingRequestsYouAsInstructor -> 'you'
    expect(chips[0].textContent?.trim()).toBe('you');
    expect(chips[0].classList.contains('audience-you')).toBe(true);
    // readNotif is BlogPost (general) -> 'members'
    expect(chips[1].textContent?.trim()).toBe('members');
    expect(chips[1].classList.contains('audience-members')).toBe(true);
  });

  it('should link any notification carrying a gradingDocId, regardless of kind', () => {
    // e.g. an "assigned as grading manager" notification whose kind is not one
    // of the original grading-request kinds.
    const assignedNotif = {
      docId: 'id3',
      markdown: 'You have been assigned as the grading manager to grade X for Application 1',
      createdAt: '2026-05-12T12:00:00Z',
      dismissed: false,
      kind: 'GradingManagerAssigned',
      data: { gradingDocId: 'grading-9', level: 'Application 1' },
    } as unknown as MemberNotification;

    expect(component.isGradingNotification(assignedNotif)).toBe(true);
    expect(component.gradingHref(assignedNotif)).toBe('#/gradings/grading-1');
    expect(mockRoutingService.hrefForView).toHaveBeenCalledWith(Views.GradingView, {
      gradingId: 'grading-9',
    });
  });

  it('should not link notifications without a gradingDocId', () => {
    expect(component.isGradingNotification(readNotif)).toBe(false);
    expect(component.gradingHref(readNotif)).toBeNull();
  });

  it('should mark an unread notification read', async () => {
    await component.onMarkRead('id1');
    expect(mockNotificationService.dismissNotification).toHaveBeenCalledWith('id1');
  });

  it('should mark a read notification unread', async () => {
    await component.onMarkUnread('id2');
    expect(mockNotificationService.markUnread).toHaveBeenCalledWith('id2');
  });

  it('should require confirmation before deleting', async () => {
    component.requestDelete('id1');
    expect(component.confirmingDeleteId()).toBe('id1');
    expect(mockNotificationService.deleteNotification).not.toHaveBeenCalled();

    await component.confirmDelete('id1');
    expect(mockNotificationService.deleteNotification).toHaveBeenCalledWith('id1');
    expect(component.confirmingDeleteId()).toBeNull();
  });

  it('should unsubscribe on destroy', () => {
    fixture.destroy();
    expect(mockNotificationService.unsubscribeFromAllNotifications).toHaveBeenCalled();
  });

  it('renders sync error banner and calls dismissSyncError when clicked', async () => {
    mockNotificationService.syncError.set('Error querying uploads: index missing');
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 20));
    fixture.detectChanges();
    await fixture.whenStable();

    const banner = fixture.nativeElement.querySelector('.notification-error-banner');
    expect(banner).toBeTruthy();
    expect(banner.textContent).toContain('Error querying uploads: index missing');

    const dismissBtn = banner.querySelector('.dismiss-error-btn') as HTMLButtonElement;
    dismissBtn.click();
    expect(mockNotificationService.dismissSyncError).toHaveBeenCalled();
  });

  it('renders a ... menu button above the quick tick button and clarifies per-user read behavior', () => {
    const legend = fixture.nativeElement.querySelector('.actions-legend');
    expect(legend?.textContent).toContain('Marks as read/done for you only');

    const actions = fixture.nativeElement.querySelector('.notification-card .notification-actions') as HTMLElement;
    const moreBtn = actions.querySelector('.card-more-btn') as HTMLButtonElement;
    const quickBtn = actions.querySelector('.quick-status-btn') as HTMLButtonElement;
    expect(moreBtn).toBeTruthy();
    expect(quickBtn).toBeTruthy();
    expect(quickBtn.getAttribute('title')).toContain('only for you');
    expect(moreBtn.compareDocumentPosition(quickBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows Mark as done for all in the ... menu only for admins on admin-audience notifications', async () => {
    const firebaseState = TestBed.inject(FirebaseStateService) as any;
    const adminNotif: MemberNotification = {
      docId: 'thr_admin_1_support',
      markdown: 'New support message: Order #62071',
      createdAt: '2026-12-16T22:04:00Z',
      dismissed: false,
      kind: NotificationKind.SupportThreadNew,
      data: { threadId: 'thr_admin_1', subject: 'Order #62071' },
    };
    mockNotificationService.allNotifications.set([adminNotif, unreadNotif]);
    firebaseState.user.set({ isAdmin: true, member: { docId: 'admin-1' } });
    fixture.detectChanges();

    // Open ... menu on admin notification (first card)
    const moreBtns = fixture.nativeElement.querySelectorAll('.card-more-btn') as NodeListOf<HTMLButtonElement>;
    moreBtns[0].click();
    fixture.detectChanges();

    const adminMenu = fixture.nativeElement.querySelector('.card-action-menu') as HTMLElement;
    expect(adminMenu).toBeTruthy();
    expect(adminMenu.textContent).toContain('Mark as not needing my attention');
    expect(adminMenu.textContent).toContain('Mark as done for all');
    expect(adminMenu.textContent).toContain('Delete');

    // Click "Mark as done for all"
    const doneForAllBtn = Array.from(adminMenu.querySelectorAll('.card-menu-item')).find((el) =>
      el.textContent?.includes('Mark as done for all'),
    ) as HTMLButtonElement;
    doneForAllBtn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(mockNotificationService.dismissNotificationForAll).toHaveBeenCalledWith(adminNotif);
    expect(component.openMenuId()).toBeNull();
    expect(component.actionNotice()).toContain('Marked as done for all admins');

    // Open ... menu on personal ('you') notification (second card): no "Mark as done for all"
    moreBtns[1].click();
    fixture.detectChanges();
    const personalMenu = fixture.nativeElement.querySelector('.card-action-menu') as HTMLElement;
    expect(personalMenu.textContent).toContain('Mark as not needing my attention');
    expect(personalMenu.textContent).not.toContain('Mark as done for all');
    expect(personalMenu.textContent).toContain('Delete');
  });
});
