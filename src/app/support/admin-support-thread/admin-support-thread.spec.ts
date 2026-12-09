import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { AdminSupportThreadComponent } from './admin-support-thread';
import { SupportService } from '../support.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { DataManagerService } from '../../data-manager.service';
import { RoutingService } from '../../routing.service';
import {
  SUPPORT_MESSAGE_SCHEMA_VERSION,
  SupportCategory,
  SupportChannel,
  SupportInternalNote,
  SupportMessage,
  SupportMessageAuthorRole,
  SupportThread,
  SupportThreadStatus,
} from '../../../../functions/src/data-model/support';
import { Member } from '../../../../functions/src/data-model/members';

function makeThread(overrides: Partial<SupportThread> = {}): SupportThread {
  return {
    docId: 'thr_1',
    requesterSpecifiedSubject: 'Re: Urgent: Access to Purchased Videos on Vimeo',
    status: SupportThreadStatus.Open,
    channel: SupportChannel.Email,
    category: SupportCategory.Videos,
    requesterEmail: 'lucas.dixon@iliqchuan.com',
    requesterName: 'Lucas Dixon',
    memberDocId: 'mem_lucas',
    memberId: 'US402',
    lastMessagePreview: 'Please check my videos',
    lastMessageAt: '2026-12-08T19:00:00.000Z',
    lastMessageRole: SupportMessageAuthorRole.Member,
    messageCount: 1,
    internalNoteCount: 0,
    hasAttachments: false,
    unreadByAdmin: false,
    unreadByMember: false,
    emailTo: 'web-helper-team@iliqchuan.com',
    emailCc: ['helper@iliqchuan.com'],
    createdAt: '2026-12-08T19:00:00.000Z',
    ...overrides,
  };
}

function makeMessage(overrides: Partial<SupportMessage> = {}): SupportMessage {
  return {
    docId: 'msg_1',
    threadId: 'thr_1',
    schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
    authorRole: SupportMessageAuthorRole.Member,
    authorEmail: 'lucas.dixon@iliqchuan.com',
    authorName: 'Lucas Dixon',
    channel: SupportChannel.Email,
    bodyText: 'Hello support team, could you help with my purchased videos?',
    emailMetadata: {
      from: 'Lucas Dixon <lucas.dixon@iliqchuan.com>',
      to: 'web-helper-team@iliqchuan.com',
      cc: 'helper@iliqchuan.com',
      subject: 'Re: Urgent: Access to Purchased Videos on Vimeo',
    },
    attachments: [],
    createdAt: '2026-12-08T19:00:00.000Z',
    editHistory: [],
    ...overrides,
  };
}

describe('AdminSupportThreadComponent', () => {
  let fixture: ComponentFixture<AdminSupportThreadComponent>;
  let component: AdminSupportThreadComponent;
  let emitThread: ((t: SupportThread | null) => void) | undefined;
  let emitMessages: ((msgs: SupportMessage[]) => void) | undefined;
  let emitNotes: ((notes: SupportInternalNote[]) => void) | undefined;
  let claimThreadSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    claimThreadSpy = vi.fn().mockResolvedValue({ success: true });

    const supportServiceMock = {
      watchAdminsDirectory: vi.fn((cb: (list: unknown[]) => void) => {
        cb([
          { email: 'admin@iliqchuan.com', name: 'Admin One' },
          { email: 'other@iliqchuan.com', name: 'Admin Two' },
        ]);
        return () => {};
      }),
      watchThread: vi.fn((_id: string, cb: (t: SupportThread | null) => void) => {
        emitThread = cb;
        return () => {};
      }),
      watchMessages: vi.fn((_id: string, cb: (msgs: SupportMessage[]) => void) => {
        emitMessages = cb;
        return () => {};
      }),
      watchInternalNotes: vi.fn((_id: string, cb: (notes: SupportInternalNote[]) => void) => {
        emitNotes = cb;
        return () => {};
      }),
      markRead: vi.fn().mockResolvedValue(undefined),
      claimThread: claimThreadSpy,
      handoffThread: vi.fn().mockResolvedValue(undefined),
      updateStatus: vi.fn().mockResolvedValue(undefined),
      updateSubject: vi.fn().mockResolvedValue(undefined),
      replyToThread: vi.fn().mockResolvedValue(undefined),
      addInternalNote: vi.fn().mockResolvedValue(undefined),
    };

    const firebaseStateMock = {
      user: signal({
        firebaseUser: { email: 'admin@iliqchuan.com', displayName: 'Admin One' },
        member: { name: 'Admin One' },
      }),
    };

    const memberRecord = {
      docId: 'mem_lucas',
      memberId: 'US402',
      name: 'Lucas Dixon',
      membershipType: 'Annual',
      emails: ['lucas.dixon@iliqchuan.com'],
    } as unknown as Member;

    const dataManagerMock = {
      members: {
        get: vi.fn((id: string) => (id === 'mem_lucas' ? memberRecord : undefined)),
      },
    };

    const routingServiceMock = {
      hrefForView: vi.fn(() => '#'),
    };

    await TestBed.configureTestingModule({
      imports: [AdminSupportThreadComponent],
      providers: [
        { provide: SupportService, useValue: supportServiceMock },
        { provide: FirebaseStateService, useValue: firebaseStateMock },
        { provide: DataManagerService, useValue: dataManagerMock },
        { provide: RoutingService, useValue: routingServiceMock },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(AdminSupportThreadComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('threadId', 'thr_1');
    fixture.detectChanges();

    emitThread?.(makeThread());
    emitMessages?.([makeMessage()]);
    emitNotes?.([]);
    fixture.detectChanges();
  });

  it('starts with composer collapsed, keeps edit icon inline with subject, and shows compact From + Member Context fold', () => {
    const el = fixture.nativeElement as HTMLElement;

    // 1. Composer starts closed so the full support request is immediately readable
    expect(component.composerOpen()).toBe(false);
    expect(el.querySelector('app-chat-composer')).toBeNull();

    // 2. Subject edit button is inside .subject-display-row right beside the subject heading
    const subjectRow = el.querySelector('.subject-display-row') as HTMLElement;
    expect(subjectRow).toBeTruthy();
    expect(subjectRow.querySelector('.thread-subject-title')?.textContent).toContain(
      'Re: Urgent: Access to Purchased Videos on Vimeo',
    );
    expect(subjectRow.querySelector('.subject-edit-btn')).toBeTruthy();

    // 3. Compact From line includes fold button with NO "Member Context" label or memberId badge before it
    const fromRow = el.querySelector('.from-context-row') as HTMLElement;
    expect(fromRow).toBeTruthy();
    expect(fromRow.textContent).toContain('Lucas Dixon');
    expect(fromRow.textContent).toContain('lucas.dixon@iliqchuan.com');
    expect(fromRow.textContent).not.toContain('Member Context');
    expect(fromRow.textContent).not.toContain('US402');

    // Clicking the inline fold button reveals member details (including US402)
    const foldBtn = fromRow.querySelector('.member-context-fold-btn') as HTMLButtonElement;
    expect(foldBtn).toBeTruthy();
    expect(el.querySelector('#member-context-panel')).toBeNull();
    foldBtn.click();
    fixture.detectChanges();
    expect(el.querySelector('#member-context-panel')?.textContent).toContain('US402');

    // 4. Email metadata (From, To, Cc, Subject) is visible on the email message card
    const emailMeta = el.querySelector('.email-metadata-list') as HTMLElement;
    expect(emailMeta).toBeTruthy();
    expect(emailMeta.textContent).toContain('web-helper-team@iliqchuan.com');
    expect(emailMeta.textContent).toContain('helper@iliqchuan.com');
  });

  it('places response actions at the bottom and promotes Reply to the first primary button after accepting', async () => {
    const el = fixture.nativeElement as HTMLElement;

    // Top header has no workflow action buttons; they live in .thread-bottom-actions
    const topHeader = el.querySelector('.thread-toolbar-header') as HTMLElement;
    expect(topHeader.querySelector('.thread-action-row')).toBeNull();

    const bottomActions = el.querySelector('.thread-bottom-actions .thread-action-row') as HTMLElement;
    expect(bottomActions).toBeTruthy();

    // While Open/Unassigned, "I'll handle this" is the first primary button
    const openButtons = Array.from(bottomActions.querySelectorAll('button'));
    expect(openButtons[0].textContent).toContain("I'll handle this");
    expect(openButtons[0].classList.contains('primary-button')).toBe(true);

    // Click "I'll handle this" -> simulates Firestore updating thread to Assigned
    openButtons[0].click();
    expect(claimThreadSpy).toHaveBeenCalledWith({ threadId: 'thr_1', force: false });
    await Promise.resolve();

    emitThread?.(
      makeThread({
        status: SupportThreadStatus.Assigned,
        assigneeEmail: 'admin@iliqchuan.com',
        assigneeName: 'Admin One',
      }),
    );
    fixture.detectChanges();

    // Assignee is shown in the top header
    expect(topHeader.textContent).toContain('Assigned to: Admin One');

    // Reply is now the first primary button in bottom actions
    const assignedButtons = Array.from(bottomActions.querySelectorAll('button'));
    expect(assignedButtons[0].textContent).toContain('Reply');
    expect(assignedButtons[0].classList.contains('primary-button')).toBe(true);

    // Clicking Reply opens the composer; clicking Close collapses it again
    assignedButtons[0].click();
    fixture.detectChanges();
    expect(component.composerOpen()).toBe(true);
    expect(el.querySelector('app-chat-composer')).toBeTruthy();

    const closeBtn = el.querySelector('.composer-close-btn') as HTMLButtonElement;
    expect(closeBtn).toBeTruthy();
    closeBtn.click();
    fixture.detectChanges();
    expect(component.composerOpen()).toBe(false);
    expect(el.querySelector('app-chat-composer')).toBeNull();
  });
});
