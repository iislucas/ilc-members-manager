import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { AdminSupportInboxComponent } from './admin-support-inbox';
import { SupportService } from '../support.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { RoutingService } from '../../routing.service';
import { Views } from '../../app.config';
import {
  SupportCategory,
  SupportChannel,
  SupportMessageAuthorRole,
  SupportThread,
  SupportThreadStatus,
} from '../../../../functions/src/data-model/support';

function makeThread(overrides: Partial<SupportThread>): SupportThread {
  return {
    docId: 'thr_1',
    requesterSpecifiedSubject: 'Missing Vimeo Video',
    status: SupportThreadStatus.Open,
    channel: SupportChannel.Email,
    category: SupportCategory.Videos,
    requesterEmail: 'member@example.com',
    requesterName: 'Nik Orlov',
    memberId: 'HK10',
    lastMessagePreview: 'I am missing 13 titles.',
    lastMessageAt: '2026-11-29T12:00:00.000Z',
    lastMessageRole: SupportMessageAuthorRole.Member,
    messageCount: 1,
    internalNoteCount: 0,
    hasAttachments: true,
    unreadByAdmin: true,
    unreadByMember: false,
    createdAt: '2026-11-29T12:00:00.000Z',
    ...overrides,
  };
}

describe('AdminSupportInboxComponent', () => {
  let fixture: ComponentFixture<AdminSupportInboxComponent>;
  let component: AdminSupportInboxComponent;
  let emitThreads: (list: SupportThread[]) => void;
  let mockSupportService: {
    watchAdminThreads: ReturnType<typeof vi.fn>;
    claimThread: ReturnType<typeof vi.fn>;
    updateStatus: ReturnType<typeof vi.fn>;
  };
  let mockRouting: {
    signals: Record<string, { urlParams: { tab: ReturnType<typeof signal<string>> } }>;
    hrefForView: ReturnType<typeof vi.fn>;
    navigateTo: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    mockSupportService = {
      watchAdminThreads: vi.fn((cb: (list: SupportThread[]) => void) => {
        emitThreads = cb;
        return () => {};
      }),
      claimThread: vi.fn().mockResolvedValue({
        success: true,
        threadId: 'thr_open',
        assigneeEmail: 'lucas.dixon@iliqchuan.com',
        assigneeName: 'Lucas Dixon',
        status: SupportThreadStatus.Assigned,
      }),
      updateStatus: vi.fn().mockResolvedValue({
        success: true,
        threadId: 'thr_open',
        status: SupportThreadStatus.Completed,
      }),
    };

    mockRouting = {
      signals: {
        [Views.AdminSupportInbox]: {
          urlParams: { tab: signal('') },
        },
      },
      hrefForView: vi.fn((_view: Views, params?: { threadId?: string }) =>
        params?.threadId ? `/admin/support/${params.threadId}` : '/admin/support',
      ),
      navigateTo: vi.fn(),
    };

    await TestBed.configureTestingModule({
      imports: [AdminSupportInboxComponent],
      providers: [
        { provide: SupportService, useValue: mockSupportService },
        {
          provide: FirebaseStateService,
          useValue: {
            user: signal({
              isAdmin: true,
              firebaseUser: { email: 'lucas.dixon@iliqchuan.com' },
            }),
          },
        },
        { provide: RoutingService, useValue: mockRouting },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(AdminSupportInboxComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('computes queue counts, merges Completed into Archived, omits Sync Email button, and uses standard search input', () => {
    emitThreads([
      makeThread({ docId: 'thr_open', status: SupportThreadStatus.Open, channel: SupportChannel.Email }),
      makeThread({
        docId: 'thr_mine',
        requesterSpecifiedSubject: 'Grading question',
        adminThreadSubject: 'HK10 Student Level 3 Grading',
        status: SupportThreadStatus.Assigned,
        channel: SupportChannel.InApp,
        assigneeEmail: 'lucas.dixon@iliqchuan.com',
        assigneeName: 'Lucas Dixon',
      }),
      makeThread({
        docId: 'thr_done',
        requesterSpecifiedSubject: 'Resolved ticket',
        status: SupportThreadStatus.Completed,
        assigneeEmail: 'yen@iliqchuan.com',
      }),
      makeThread({
        docId: 'thr_archived',
        requesterSpecifiedSubject: 'Spam newsletter',
        status: SupportThreadStatus.Archived,
      }),
    ]);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    // Sync Email button and separate Completed tab are removed
    expect(el.textContent).not.toContain('Sync Email');
    expect(el.querySelector('.pill-tab[data-label="Completed"]')).toBeNull();
    // Standard text input inside .list-search-header .search-box
    expect(el.querySelector('.list-search-header .search-box input[type="text"]')).toBeTruthy();

    expect(component.unassignedCount()).toBe(1);
    expect(component.mineCount()).toBe(1);
    expect(component.allOpenCount()).toBe(2);
    expect(component.archivedCount()).toBe(2);

    // Default tab is unassigned
    expect(component.filteredThreads().map((t) => t.docId)).toEqual(['thr_open']);

    component.selectTab('mine');
    fixture.detectChanges();
    expect(component.filteredThreads().map((t) => t.docId)).toEqual(['thr_mine']);
    expect(el.textContent).toContain('HK10 Student Level 3 Grading');
    expect(el.textContent).toContain('User subject: Grading question');

    component.selectTab('all');
    expect(component.filteredThreads().length).toBe(2);

    // Archived tab holds both Completed and Archived threads
    component.selectTab('archived');
    fixture.detectChanges();
    expect(component.filteredThreads().map((t) => t.docId)).toEqual(['thr_done', 'thr_archived']);

    component.selectTab('all');
    component.channelFilter.set(SupportChannel.Email);
    expect(component.filteredThreads().map((t) => t.docId)).toEqual(['thr_open']);

    component.channelFilter.set('all');
    // Search matches requesterSpecifiedSubject AND adminThreadSubject
    component.searchQuery.set('grading');
    expect(component.filteredThreads().map((t) => t.docId)).toEqual(['thr_mine']);
    component.searchQuery.set('student level 3');
    expect(component.filteredThreads().map((t) => t.docId)).toEqual(['thr_mine']);
  });

  it('maps legacy ?tab=completed URL param to the Archived tab', () => {
    mockRouting.signals[Views.AdminSupportInbox].urlParams.tab.set('completed');
    const secondFixture = TestBed.createComponent(AdminSupportInboxComponent);
    secondFixture.detectChanges();
    expect(secondFixture.componentInstance.activeTab()).toBe('archived');
  });

  it('quick-accepts an unassigned thread and navigates into it', async () => {
    const openThread = makeThread({ docId: 'thr_open', status: SupportThreadStatus.Open });
    emitThreads([openThread]);
    fixture.detectChanges();

    const ev = new MouseEvent('click');
    await component.quickAccept(ev, openThread);

    expect(mockSupportService.claimThread).toHaveBeenCalledWith({ threadId: 'thr_open' });
    expect(mockRouting.navigateTo).toHaveBeenCalledWith('admin/support/thr_open');
  });

  it('opens the vertical "..." menu on a thread row and runs Mark Complete directly from the inbox', async () => {
    const openThread = makeThread({ docId: 'thr_open', status: SupportThreadStatus.Open });
    emitThreads([openThread]);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const menuTrigger = el.querySelector('.thread-menu-trigger') as HTMLButtonElement;
    expect(menuTrigger).toBeTruthy();

    menuTrigger.click();
    fixture.detectChanges();

    const menuItems = Array.from(
      el.querySelectorAll('.thread-actions-menu button.menu-item'),
    ) as HTMLButtonElement[];
    const labels = menuItems.map((b) => b.textContent?.trim());
    expect(labels).toContain("I'll handle this");
    expect(labels).toContain('Mark Complete');
    expect(labels).toContain('Archive / Spam');

    const completeBtn = menuItems.find((b) => b.textContent?.includes('Mark Complete'))!;
    completeBtn.click();
    await Promise.resolve();
    fixture.detectChanges();

    expect(mockSupportService.updateStatus).toHaveBeenCalledWith({
      threadId: 'thr_open',
      action: 'complete',
    });
    expect(component.openMenuThreadId()).toBeNull();
    expect(component.statusMessage()).toContain('moved to Archived');
    expect(mockRouting.navigateTo).not.toHaveBeenCalled();

    // Once Firestore updates thread to Completed, it leaves Unassigned and appears in Archived
    emitThreads([{ ...openThread, status: SupportThreadStatus.Completed }]);
    fixture.detectChanges();
    expect(component.unassignedCount()).toBe(0);
    expect(component.archivedCount()).toBe(1);
    component.selectTab('archived');
    fixture.detectChanges();
    expect(component.filteredThreads().map((t) => t.docId)).toEqual(['thr_open']);

    // Inside Archived, the "..." menu exposes Reopen
    const archivedTrigger = el.querySelector('.thread-menu-trigger') as HTMLButtonElement;
    archivedTrigger.click();
    fixture.detectChanges();
    const archivedLabels = Array.from(
      el.querySelectorAll('.thread-actions-menu button.menu-item'),
    ).map((b) => b.textContent?.trim());
    expect(archivedLabels).toContain('Reopen');
  });
});
