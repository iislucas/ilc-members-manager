import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { MemberSupportComponent } from './member-support';
import { SupportService } from '../support.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { FeatureFlagsService } from '../../feature-flags.service';
import { RoutingService } from '../../routing.service';
import { Views } from '../../app.config';
import { FeatureRolloutStage } from '../../../../functions/src/data-model/feature-flags';
import {
  SupportCategory,
  SupportChannel,
  SupportMessageAuthorRole,
  SupportThread,
  SupportThreadStatus,
} from '../../../../functions/src/data-model/support';

describe('MemberSupportComponent', () => {
  let fixture: ComponentFixture<MemberSupportComponent>;
  let component: MemberSupportComponent;
  let userSignal: ReturnType<typeof signal<unknown>>;
  let supportEnabledSignal: ReturnType<typeof signal<boolean>>;
  let supportBadgeSignal: ReturnType<typeof signal<string | null>>;
  let mockSupportService: {
    watchMyThreads: ReturnType<typeof vi.fn>;
    watchThread: ReturnType<typeof vi.fn>;
    watchMessages: ReturnType<typeof vi.fn>;
    createThread: ReturnType<typeof vi.fn>;
    replyToThread: ReturnType<typeof vi.fn>;
    editMessage: ReturnType<typeof vi.fn>;
    markMessagesViewed: ReturnType<typeof vi.fn>;
    updateSubject: ReturnType<typeof vi.fn>;
    markRead: ReturnType<typeof vi.fn>;
    uploadAttachment: ReturnType<typeof vi.fn>;
    getAttachmentDownloadUrl: ReturnType<typeof vi.fn>;
  };
  let mockRouting: {
    hrefForView: ReturnType<typeof vi.fn>;
    navigateTo: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    userSignal = signal<unknown>(null);
    supportEnabledSignal = signal<boolean>(true);
    supportBadgeSignal = signal<string | null>(null);
    mockSupportService = {
      watchMyThreads: vi.fn((_e, _m, cb: (list: SupportThread[]) => void) => {
        cb([]);
        return () => {};
      }),
      watchThread: vi.fn(() => () => {}),
      watchMessages: vi.fn(() => () => {}),
      createThread: vi.fn().mockResolvedValue({
        success: true,
        threadId: 'thr_new',
        messageId: 'msg_1',
        status: SupportThreadStatus.Open,
      }),
      replyToThread: vi.fn().mockResolvedValue({
        success: true,
        threadId: 'thr_1',
        messageId: 'msg_2',
        status: SupportThreadStatus.Assigned,
      }),
      editMessage: vi.fn().mockResolvedValue({
        success: true,
        threadId: 'thr_1',
        messageId: 'msg_1',
        recordedHistory: false,
      }),
      markMessagesViewed: vi.fn().mockResolvedValue({
        success: true,
        markedCount: 1,
        viewedAt: '2026-12-05T10:00:00.000Z',
      }),
      updateSubject: vi.fn().mockResolvedValue({
        success: true,
        threadId: 'thr_1',
        requesterSpecifiedSubject: 'Renamed subject',
      }),
      markRead: vi.fn().mockResolvedValue({ success: true }),
      uploadAttachment: vi.fn(),
      getAttachmentDownloadUrl: vi.fn(),
    };
    mockRouting = {
      hrefForView: vi.fn((view: Views) => (view === Views.Login ? '/login' : '/support')),
      navigateTo: vi.fn(),
    };

    await TestBed.configureTestingModule({
      imports: [MemberSupportComponent],
      providers: [
        { provide: SupportService, useValue: mockSupportService },
        {
          provide: FirebaseStateService,
          useValue: {
            user: userSignal,
            offerPasswordSetup: signal(false),
            passwordSavedNotice: signal(false),
            completedEmailLinkSignIn: signal<string | null>(null),
          },
        },
        {
          provide: FeatureFlagsService,
          useValue: {
            supportChatEnabled: supportEnabledSignal,
            supportChatBadge: supportBadgeSignal,
            supportChatStage: signal(FeatureRolloutStage.Public),
          },
        },
        { provide: RoutingService, useValue: mockRouting },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(MemberSupportComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('shows early-access email fallback when supportChat is disabled for the current user', () => {
    supportEnabledSignal.set(false);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.early-access-card')).toBeTruthy();
    expect(el.textContent).toContain('early access');
    expect(el.textContent).toContain('web-helper-team@iliqchuan.com');
  });

  it('validates guest email format and submits a signed-out support message', async () => {
    component.guestName.set('Ottavio');
    component.guestEmail.set('invalid-email');
    component.newSubject.set('Cannot log in');
    component.newBody.set('Need help accessing my video.');
    expect(component.canSubmitGuest()).toBe(false);

    component.guestEmail.set('ottavio@example.com');
    expect(component.canSubmitGuest()).toBe(true);

    await component.submitGuestRequest();
    expect(mockSupportService.createThread).toHaveBeenCalledWith(
      expect.objectContaining({
        guestName: 'Ottavio',
        guestEmail: 'ottavio@example.com',
        subject: 'Cannot log in',
        bodyText: 'Need help accessing my video.',
      }),
    );
    expect(component.guestSubmittedEmail()).toBe('ottavio@example.com');
  });

  it('creates a new thread for a signed-in member using MarkdownEditor without a topic selector', async () => {
    userSignal.set({
      isAdmin: false,
      firebaseUser: { email: 'me@nik-orlov.com' },
      member: { docId: 'mem_nik', name: 'Nik Orlov' },
    });
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('select[name="category"]')).toBeNull();
    expect(el.querySelector('app-markdown-editor')).toBeTruthy();

    component.newSubject.set('Missing videos');
    component.newBody.set('Please add **Phoenix Eye**.');
    expect(component.canSubmitMemberNew()).toBe(true);

    await component.submitMemberNewThread();
    expect(mockSupportService.createThread).toHaveBeenCalledWith(
      expect.objectContaining({
        category: SupportCategory.Other,
        subject: 'Missing videos',
        bodyText: 'Please add **Phoenix Eye**.',
      }),
    );
    expect(mockRouting.navigateTo).toHaveBeenCalledWith('support/thr_new');
  });

  it('formats status label and last-update replier cleanly for admin and member replies', () => {
    const adminRepliedThread: SupportThread = {
      docId: 'thr_1',
      requesterSpecifiedSubject: 'Test',
      status: SupportThreadStatus.WaitingOnMember,
      channel: SupportChannel.InApp,
      category: SupportCategory.Other,
      requesterEmail: 'me@nik-orlov.com',
      requesterName: 'Nik Orlov',
      assigneeName: 'Lucas Dixon',
      lastMessagePreview: 'Hi',
      lastMessageAt: '2026-11-29T12:00:00.000Z',
      lastMessageRole: SupportMessageAuthorRole.Admin,
      messageCount: 2,
      internalNoteCount: 0,
      hasAttachments: false,
      unreadByAdmin: false,
      unreadByMember: true,
      createdAt: '2026-11-28T10:00:00.000Z',
    };
    expect(component.memberStatusLabel(adminRepliedThread)).toBe('Waiting for your reply');
    expect(component.lastReplyAuthorName(adminRepliedThread)).toBe('Lucas Dixon');
    expect(component.lastUpdateAt(adminRepliedThread)).toBe('2026-11-29T12:00:00.000Z');

    const memberRepliedThread: SupportThread = {
      ...adminRepliedThread,
      status: SupportThreadStatus.Open,
      lastMessageRole: SupportMessageAuthorRole.Member,
    };
    expect(component.memberStatusLabel(memberRepliedThread)).toBe('Waiting for an admin');
    expect(component.lastReplyAuthorName(memberRepliedThread)).toBeNull();
  });

  it('sends member replies with explicit asRole: member', async () => {
    const thread: SupportThread = {
      docId: 'thr_self',
      requesterSpecifiedSubject: 'Self test',
      status: SupportThreadStatus.WaitingOnMember,
      channel: SupportChannel.InApp,
      category: SupportCategory.Other,
      requesterEmail: 'lucas.dixon@iliqchuan.com',
      requesterName: 'Lucas Dixon',
      assigneeName: 'Lucas Dixon',
      lastMessagePreview: 'Admin reply',
      lastMessageAt: '2026-12-04T12:00:00.000Z',
      lastMessageRole: SupportMessageAuthorRole.Admin,
      messageCount: 2,
      internalNoteCount: 0,
      hasAttachments: false,
      unreadByAdmin: false,
      unreadByMember: true,
      createdAt: '2026-12-04T10:00:00.000Z',
    };
    component.activeThread.set(thread);
    component.replyText.set('Replying in user role');

    await component.submitReply();
    expect(mockSupportService.replyToThread).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thr_self',
        bodyText: 'Replying in user role',
        attachments: [],
        asRole: 'member',
        clientMessageId: expect.any(String),
      }),
    );
  });

  it('separates New Request form and Past Requests list into top-level header-extension pill-tabs without redundant Ask the Admin Team heading', () => {
    const pastThread: SupportThread = {
      docId: 'thr_old',
      requesterSpecifiedSubject: 'Previous issue',
      adminThreadSubject: 'Billing refund #42',
      status: SupportThreadStatus.Completed,
      channel: SupportChannel.InApp,
      category: SupportCategory.Other,
      requesterEmail: 'me@nik-orlov.com',
      requesterName: 'Nik Orlov',
      lastMessagePreview: 'All sorted!',
      lastMessageAt: '2026-12-01T10:00:00.000Z',
      lastMessageRole: SupportMessageAuthorRole.Admin,
      messageCount: 2,
      internalNoteCount: 0,
      hasAttachments: false,
      unreadByAdmin: false,
      unreadByMember: false,
      createdAt: '2026-12-01T09:00:00.000Z',
    };
    mockSupportService.watchMyThreads.mockImplementation(
      (_e: string, _m: string | undefined, cb: (list: SupportThread[]) => void) => {
        cb([pastThread]);
        return () => {};
      },
    );

    userSignal.set({
      isAdmin: false,
      firebaseUser: { email: 'me@nik-orlov.com' },
      member: { docId: 'mem_nik', name: 'Nik Orlov' },
    });
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const tabs = Array.from(el.querySelectorAll('.header-extension-tabs .pill-tab')) as HTMLButtonElement[];
    expect(tabs.length).toBe(2);
    expect(tabs[0].textContent?.trim()).toBe('New Request');
    expect(tabs[1].textContent?.trim()).toContain('Past Requests (1)');

    // Redundant heading removed
    expect(el.textContent).not.toContain('Ask the Admin Team');

    // Default tab ('new'): form is visible, past threads list is NOT rendered underneath
    expect(el.querySelector('form.support-form')).toBeTruthy();
    expect(el.querySelector('.support-thread-list')).toBeNull();

    // Switch to 'Past Requests': form is hidden, past threads list shows user subject + small admin reference title
    tabs[1].click();
    fixture.detectChanges();
    expect(el.querySelector('form.support-form')).toBeNull();
    expect(el.querySelector('.support-thread-list')).toBeTruthy();
    expect(el.textContent).toContain('Previous issue');
    expect(el.textContent).toContain('Support team title: Billing refund #42');
  });

  it('shows a loading spinner while messages load, shows admin reference title, and lets member rename their subject', async () => {
    const thread: SupportThread = {
      docId: 'thr_loading',
      requesterSpecifiedSubject: 'Thread under load',
      adminThreadSubject: 'Internal VOD Case #9',
      status: SupportThreadStatus.Open,
      channel: SupportChannel.InApp,
      category: SupportCategory.Other,
      requesterEmail: 'me@nik-orlov.com',
      requesterName: 'Nik Orlov',
      lastMessagePreview: 'Initial question',
      lastMessageAt: '2026-12-05T10:00:00.000Z',
      lastMessageRole: SupportMessageAuthorRole.Member,
      messageCount: 1,
      internalNoteCount: 0,
      hasAttachments: false,
      unreadByAdmin: true,
      unreadByMember: false,
      createdAt: '2026-12-05T10:00:00.000Z',
    };
    let emitMessages: ((msgs: unknown[]) => void) | null = null;
    mockSupportService.watchThread.mockImplementation(
      (_id: string, cb: (t: SupportThread | null) => void) => {
        cb(thread);
        return () => {};
      },
    );
    mockSupportService.watchMessages.mockImplementation(
      (_id: string, cb: (msgs: unknown[]) => void) => {
        emitMessages = cb;
        return () => {};
      },
    );

    userSignal.set({
      isAdmin: false,
      firebaseUser: { email: 'me@nik-orlov.com' },
      member: { docId: 'mem_nik', name: 'Nik Orlov' },
    });
    fixture.componentRef.setInput('threadId', 'thr_loading');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Loading messages...');
    expect(el.querySelector('app-chat-composer')).toBeTruthy();
    expect(el.querySelector('.thread-subject-title')?.textContent?.trim()).toBe('Thread under load');
    expect(el.textContent).toContain('Support team title: Internal VOD Case #9');

    // Member edits their own subject inline
    component.startEditSubject();
    component.subjectDraft.set('Clarified member title');
    await component.saveSubject();
    expect(mockSupportService.updateSubject).toHaveBeenCalledWith({
      threadId: 'thr_loading',
      subject: 'Clarified member title',
      asRole: 'member',
    });

    emitMessages!([]);
    fixture.detectChanges();
    expect(el.textContent).not.toContain('Loading messages...');
  });

  it('shows only the last two speaker exchanges by default in a member thread and toggles earlier messages', () => {
    const thread: SupportThread = {
      docId: 'thr_long',
      requesterSpecifiedSubject: 'Long conversation',
      status: SupportThreadStatus.WaitingOnMember,
      channel: SupportChannel.InApp,
      category: SupportCategory.Other,
      requesterEmail: 'me@nik-orlov.com',
      requesterName: 'Nik Orlov',
      lastMessagePreview: 'Latest reply',
      lastMessageAt: '2026-12-05T14:00:00.000Z',
      lastMessageRole: SupportMessageAuthorRole.Member,
      messageCount: 4,
      internalNoteCount: 0,
      hasAttachments: false,
      unreadByAdmin: false,
      unreadByMember: false,
      createdAt: '2026-12-01T10:00:00.000Z',
    };

    mockSupportService.watchThread.mockImplementation(
      (_id: string, cb: (t: SupportThread | null) => void) => {
        cb(thread);
        return () => {};
      },
    );
    mockSupportService.watchMessages.mockImplementation(
      (_id: string, cb: (msgs: unknown[]) => void) => {
        cb([
          {
            docId: 'm1',
            threadId: 'thr_long',
            schemaVersion: 2,
            authorRole: SupportMessageAuthorRole.Member,
            authorEmail: 'me@nik-orlov.com',
            authorName: 'Nik Orlov',
            channel: SupportChannel.InApp,
            bodyText: 'Oldest member message',
            attachments: [],
            createdAt: '2026-12-01T10:00:00.000Z',
            editHistory: [],
          },
          {
            docId: 'a1',
            threadId: 'thr_long',
            schemaVersion: 2,
            authorRole: SupportMessageAuthorRole.Admin,
            authorEmail: 'lucas.dixon@iliqchuan.com',
            authorName: 'Lucas Dixon',
            channel: SupportChannel.InApp,
            bodyText: 'Admin middle reply',
            attachments: [],
            createdAt: '2026-12-02T10:00:00.000Z',
            editHistory: [],
          },
          {
            docId: 'm2',
            threadId: 'thr_long',
            schemaVersion: 2,
            authorRole: SupportMessageAuthorRole.Member,
            authorEmail: 'me@nik-orlov.com',
            authorName: 'Nik Orlov',
            channel: SupportChannel.InApp,
            bodyText: 'Recent member message 1',
            attachments: [],
            createdAt: '2026-12-03T10:00:00.000Z',
            editHistory: [],
          },
          {
            docId: 'm3',
            threadId: 'thr_long',
            schemaVersion: 2,
            authorRole: SupportMessageAuthorRole.Member,
            authorEmail: 'me@nik-orlov.com',
            authorName: 'Nik Orlov',
            channel: SupportChannel.InApp,
            bodyText: 'Recent member message 2',
            attachments: [],
            createdAt: '2026-12-03T10:05:00.000Z',
            editHistory: [],
          },
        ]);
        return () => {};
      },
    );

    userSignal.set({
      isAdmin: false,
      firebaseUser: { email: 'me@nik-orlov.com' },
      member: { docId: 'mem_nik', name: 'Nik Orlov' },
    });
    fixture.componentRef.setInput('threadId', 'thr_long');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const timelineEl = el.querySelector('.support-timeline') as HTMLElement;
    expect(timelineEl.textContent).not.toContain('Oldest member message');
    expect(timelineEl.textContent).toContain('Admin middle reply');
    expect(timelineEl.textContent).toContain('Recent member message 1');
    expect(timelineEl.textContent).toContain('Recent member message 2');

    const toggleBtn = el.querySelector('.earlier-messages-toggle') as HTMLButtonElement;
    expect(toggleBtn).toBeTruthy();
    expect(toggleBtn.textContent).toContain('Show 1 previous message');

    toggleBtn.click();
    fixture.detectChanges();
    expect(timelineEl.textContent).toContain('Oldest member message');
    expect(toggleBtn.textContent).toContain('Hide 1 previous message');
  });
});
