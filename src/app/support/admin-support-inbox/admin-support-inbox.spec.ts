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
    suggestMergeCandidates: ReturnType<typeof vi.fn>;
    mergeThreads: ReturnType<typeof vi.fn>;
    getAiSkill: ReturnType<typeof vi.fn>;
    saveAiSkill: ReturnType<typeof vi.fn>;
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
      suggestMergeCandidates: vi.fn().mockResolvedValue({
        success: true,
        sourceThreadId: 'thr_open',
        candidates: [],
        usedAi: false,
        activeCount: 0,
        completedCount: 0,
      }),
      mergeThreads: vi.fn().mockResolvedValue({
        success: true,
        sourceThreadId: 'thr_open',
        targetThreadId: 'thr_target',
        movedMessageCount: 1,
        movedNoteCount: 0,
        targetStatus: SupportThreadStatus.Assigned,
      }),
      getAiSkill: vi.fn().mockResolvedValue({
        success: true,
        baseSkillMarkdown: '# Built-in ILC Support Skill\nAlways be warm and clear.',
        additionalInstructions: 'Current retreat info.',
        updatedAt: '2026-12-10T10:00:00.000Z',
        updatedByName: 'Lucas Dixon',
      }),
      saveAiSkill: vi.fn().mockResolvedValue({
        success: true,
        additionalInstructions: 'Updated retreat info for 2027.',
        updatedAt: '2026-12-12T10:00:00.000Z',
        updatedByEmail: 'lucas.dixon@iliqchuan.com',
        updatedByName: 'Lucas Dixon',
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

  it('computes queue counts with Completed and Deleted tabs, omits Sync Email button, and uses standard search input', () => {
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
        docId: 'thr_deleted_spam',
        requesterSpecifiedSubject: 'Spam newsletter',
        status: SupportThreadStatus.Deleted,
        isSpam: true,
        deletedAt: '2026-12-09T00:00:00.000Z',
        purgeAfterAt: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString(),
      }),
      makeThread({
        docId: 'thr_legacy_archived',
        requesterSpecifiedSubject: 'Old archived thread',
        status: SupportThreadStatus.Archived,
      }),
    ]);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    // Sync Email button and Archived tab are removed; Completed & Deleted tabs exist
    expect(el.textContent).not.toContain('Sync Email');
    expect(el.querySelector('.pill-tab[data-label="Archived"]')).toBeNull();
    expect(el.querySelector('.pill-tab[data-label="Completed"]')).toBeTruthy();
    expect(el.querySelector('.pill-tab[data-label="Deleted"]')).toBeTruthy();
    // Standard text input inside .list-search-header .search-box
    expect(el.querySelector('.list-search-header .search-box input[type="text"]')).toBeTruthy();

    expect(component.unassignedCount()).toBe(1);
    expect(component.mineCount()).toBe(1);
    expect(component.allOpenCount()).toBe(2);
    expect(component.completedCount()).toBe(1);
    expect(component.deletedCount()).toBe(2);

    // Default tab is unassigned
    expect(component.filteredThreads().map((t) => t.docId)).toEqual(['thr_open']);

    component.selectTab('mine');
    fixture.detectChanges();
    expect(component.filteredThreads().map((t) => t.docId)).toEqual(['thr_mine']);
    expect(el.textContent).toContain('HK10 Student Level 3 Grading');
    expect(el.textContent).toContain('User subject: Grading question');

    component.selectTab('all');
    expect(component.filteredThreads().length).toBe(2);

    // Completed tab holds Completed threads
    component.selectTab('completed');
    fixture.detectChanges();
    expect(component.filteredThreads().map((t) => t.docId)).toEqual(['thr_done']);

    // Deleted tab holds Deleted (including Spam) and legacy Archived threads
    component.selectTab('deleted');
    fixture.detectChanges();
    expect(component.filteredThreads().map((t) => t.docId)).toEqual([
      'thr_deleted_spam',
      'thr_legacy_archived',
    ]);
    expect(el.querySelector('.spam-chip')?.textContent?.trim()).toBe('Spam');
    expect(el.textContent).toContain('Deletes in 20 days');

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

  it('maps legacy ?tab=archived URL param to the Completed tab', () => {
    mockRouting.signals[Views.AdminSupportInbox].urlParams.tab.set('archived');
    const secondFixture = TestBed.createComponent(AdminSupportInboxComponent);
    secondFixture.detectChanges();
    expect(secondFixture.componentInstance.activeTab()).toBe('completed');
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

  it('exposes Mark as Spam, Delete, Mark Complete, and Reopen in the vertical "..." menu across tabs', async () => {
    const completedThread = makeThread({
      docId: 'thr_done',
      status: SupportThreadStatus.Completed,
    });
    emitThreads([completedThread]);
    component.selectTab('completed');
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
    expect(labels).toContain('Reopen');
    expect(labels).toContain('Mark as Spam');
    expect(labels).toContain('Delete');

    // Mark as Spam moves it to Deleted with Spam label
    const spamBtn = menuItems.find((b) => b.textContent?.includes('Mark as Spam'))!;
    spamBtn.click();
    await Promise.resolve();
    fixture.detectChanges();

    expect(mockSupportService.updateStatus).toHaveBeenCalledWith({
      threadId: 'thr_done',
      action: 'mark_spam',
    });
    expect(component.openMenuThreadId()).toBeNull();
    expect(component.statusMessage()).toContain('as spam and moved to Deleted');
    expect(mockRouting.navigateTo).not.toHaveBeenCalled();

    // Once Firestore updates thread to Deleted + isSpam, it moves from Completed to Deleted
    emitThreads([
      {
        ...completedThread,
        status: SupportThreadStatus.Deleted,
        isSpam: true,
        purgeAfterAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      },
    ]);
    fixture.detectChanges();
    expect(component.completedCount()).toBe(0);
    expect(component.deletedCount()).toBe(1);
    component.selectTab('deleted');
    fixture.detectChanges();
    expect(component.filteredThreads().map((t) => t.docId)).toEqual(['thr_done']);
    expect(el.querySelector('.spam-chip')?.textContent?.trim()).toBe('Spam');

    // Inside Deleted, "..." menu exposes Reopen (and hides redundant Delete / Mark as Spam)
    const deletedTrigger = el.querySelector('.thread-menu-trigger') as HTMLButtonElement;
    deletedTrigger.click();
    fixture.detectChanges();
    const deletedLabels = Array.from(
      el.querySelectorAll('.thread-actions-menu button.menu-item'),
    ).map((b) => b.textContent?.trim());
    expect(deletedLabels).toContain('Reopen');
    expect(deletedLabels).not.toContain('Mark as Spam');
    expect(deletedLabels).not.toContain('Delete');
    expect(deletedLabels).not.toContain('Merge into…');
  });

  it('opens the Merge modal from the inbox vertical "..." menu for active threads', async () => {
    const openThread = makeThread({ docId: 'thr_open', status: SupportThreadStatus.Open });
    emitThreads([openThread]);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const trigger = el.querySelector('.thread-menu-trigger') as HTMLButtonElement;
    trigger.click();
    fixture.detectChanges();

    const mergeItem = Array.from(
      el.querySelectorAll('.thread-actions-menu button.menu-item'),
    ).find((b) => b.textContent?.includes('Merge into…')) as HTMLButtonElement;
    expect(mergeItem).toBeTruthy();

    mergeItem.click();
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(component.mergeModalThread()?.docId).toBe('thr_open');
    expect(mockSupportService.suggestMergeCandidates).toHaveBeenCalledWith({
      sourceThreadId: 'thr_open',
      includeCompleted: false,
      completedLimit: 20,
      useAi: false,
    });
    expect(el.querySelector('#merge-modal-title')?.textContent).toContain('Merge Support Request');
  });

  it('opens the AI Guidelines modal from the inbox header, loads/saves live guidelines, and indexes participantEmails in search', async () => {
    emitThreads([
      makeThread({
        docId: 'thr_multi',
        status: SupportThreadStatus.Open,
        requesterEmail: 'alice@example.com',
        participantEmails: ['alice@example.com', 'partner@example.com'],
      }),
    ]);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('+1 email');

    // Search matches additional participant email
    component.searchQuery.set('partner@example.com');
    expect(component.filteredThreads().map((t) => t.docId)).toEqual(['thr_multi']);

    // Click AI Guidelines button -> opens modal and fetches skill
    const guidelinesBtn = el.querySelector('.inbox-ai-guidelines-btn') as HTMLButtonElement;
    expect(guidelinesBtn).toBeTruthy();
    guidelinesBtn.click();
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(mockSupportService.getAiSkill).toHaveBeenCalled();
    expect(el.querySelector('#ai-skill-modal-title')?.textContent).toContain(
      'AI Reply Drafting Guidelines',
    );
    const textarea = el.querySelector('#ai-skill-addendum') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    textarea.value = 'Updated retreat info for 2027.';
    textarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const saveBtn = Array.from(el.querySelectorAll('.support-modal-footer button')).find((b) =>
      b.textContent?.includes('Save Guidelines'),
    ) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    saveBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(mockSupportService.saveAiSkill).toHaveBeenCalledWith({
      additionalInstructions: 'Updated retreat info for 2027.',
    });
  });
});
