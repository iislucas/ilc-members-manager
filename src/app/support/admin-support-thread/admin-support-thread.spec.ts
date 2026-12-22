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
  SupportReplyDraft,
  SupportThread,
  SupportThreadStatus,
} from '../../../../functions/src/data-model/support';
import { Member } from '../../../../functions/src/data-model/members';
import {
  MailSendingStatus,
  MailSettings,
  TransactionalEmailKey,
} from '../../../../functions/src/data-model/mail';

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
  let emitDraft: ((draft: SupportReplyDraft | null) => void) | undefined;
  let claimThreadSpy: ReturnType<typeof vi.fn>;
  let replyToThreadSpy: ReturnType<typeof vi.fn>;
  let saveReplyDraftSpy: ReturnType<typeof vi.fn>;
  let deleteReplyDraftSpy: ReturnType<typeof vi.fn>;
  let analyzeThreadWithAiSpy: ReturnType<typeof vi.fn>;
  let suggestMergeCandidatesSpy: ReturnType<typeof vi.fn>;
  let mergeThreadsSpy: ReturnType<typeof vi.fn>;
  let suggestSplitSpy: ReturnType<typeof vi.fn>;
  let splitThreadSpy: ReturnType<typeof vi.fn>;
  let updateParticipantsSpy: ReturnType<typeof vi.fn>;
  let updateReplyByEmailSpy: ReturnType<typeof vi.fn>;
  let getAiSkillSpy: ReturnType<typeof vi.fn>;
  let saveAiSkillSpy: ReturnType<typeof vi.fn>;
  let navigateToSpy: ReturnType<typeof vi.fn>;
  let mailSettingsSignal: ReturnType<typeof signal<MailSettings>>;

  beforeEach(async () => {
    claimThreadSpy = vi.fn().mockResolvedValue({ success: true });
    replyToThreadSpy = vi.fn().mockResolvedValue(undefined);
    saveReplyDraftSpy = vi.fn().mockImplementation(async (req: { bodyText: string; emailQuoteMode?: 'last' | 'all' | 'none' }) => ({
      success: true,
      threadId: 'thr_1',
      draft: {
        docId: 'reply',
        threadId: 'thr_1',
        bodyText: req.bodyText,
        emailQuoteMode: req.emailQuoteMode ?? 'last',
        source: 'admin',
        authorEmail: 'admin@iliqchuan.com',
        authorName: 'Admin One',
        createdAt: '2026-12-22T20:00:00.000Z',
        updatedAt: '2026-12-22T20:05:00.000Z',
      } as SupportReplyDraft,
    }));
    deleteReplyDraftSpy = vi.fn().mockResolvedValue({ success: true, threadId: 'thr_1' });
    analyzeThreadWithAiSpy = vi.fn().mockResolvedValue({
      success: true,
      threadId: 'thr_1',
      model: 'gemini-4-hydrogen',
      summary: 'Requester needs help accessing purchased Vimeo videos.',
      analysisPoints: ['Member US402 has an active Annual membership.'],
      suggestedActions: ['Verify video grants in Manage VOD.'],
      draftReply: 'Hi Lucas,\n\nThanks for reaching out! I have checked your account.',
      memberContextUsed: true,
    });
    suggestMergeCandidatesSpy = vi.fn().mockResolvedValue({
      success: true,
      sourceThreadId: 'thr_1',
      candidates: [
        {
          threadId: 'thr_target',
          subject: 'Earlier Vimeo video access request',
          requesterName: 'Lucas Dixon',
          requesterEmail: 'lucas.dixon@iliqchuan.com',
          status: SupportThreadStatus.Assigned,
          channel: SupportChannel.Email,
          lastMessageAt: '2026-12-07T10:00:00.000Z',
          lastMessagePreview: 'Previous message about Vimeo',
          messageCount: 2,
          matchReasons: ['Same requester email'],
          matchScore: 60,
        },
      ],
      usedAi: false,
      activeCount: 1,
      completedCount: 0,
    });
    mergeThreadsSpy = vi.fn().mockResolvedValue({
      success: true,
      sourceThreadId: 'thr_1',
      targetThreadId: 'thr_target',
      movedMessageCount: 1,
      movedNoteCount: 0,
      targetStatus: SupportThreadStatus.Assigned,
    });
    suggestSplitSpy = vi.fn().mockResolvedValue({
      success: true,
      threadId: 'thr_1',
      model: 'gemini-4-hydrogen',
      suggestedSubject: 'Separate Membership Question',
      suggestedCategory: SupportCategory.Membership,
      suggestedMode: 'extract_followup',
      suggestedMessageIds: [],
      suggestedOpeningText: 'Follow-up regarding annual membership renewal.',
      rationale: 'Contains a separate membership inquiry.',
    });
    splitThreadSpy = vi.fn().mockResolvedValue({
      success: true,
      sourceThreadId: 'thr_1',
      newThreadId: 'thr_split_2',
      movedMessageCount: 1,
      mode: 'extract_followup',
    });
    updateParticipantsSpy = vi.fn().mockResolvedValue({
      success: true,
      threadId: 'thr_1',
      requesterEmail: 'lucas.dixon@iliqchuan.com',
      participantEmails: ['lucas.dixon@iliqchuan.com', 'helper@iliqchuan.com', 'partner@example.com'],
    });
    updateReplyByEmailSpy = vi.fn().mockResolvedValue({
      success: true,
      threadId: 'thr_1',
      replyByEmail: false,
    });
    getAiSkillSpy = vi.fn().mockResolvedValue({
      success: true,
      baseSkillMarkdown: '# Built-in ILC Support Skill',
      additionalInstructions: 'Mention Paris workshop dates.',
      updatedAt: '2026-12-10T10:00:00.000Z',
      updatedByName: 'Admin One',
    });
    saveAiSkillSpy = vi.fn().mockResolvedValue({
      success: true,
      additionalInstructions: 'Updated guidance.',
      updatedAt: '2026-12-12T10:00:00.000Z',
      updatedByEmail: 'admin@iliqchuan.com',
      updatedByName: 'Admin One',
    });
    navigateToSpy = vi.fn();
    mailSettingsSignal = signal<MailSettings>({
      status: MailSendingStatus.Off,
      notificationStatus: {
        [TransactionalEmailKey.SupportAdminReply]: MailSendingStatus.Active,
      },
    });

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
      watchReplyDraft: vi.fn((_id: string, cb: (draft: SupportReplyDraft | null) => void) => {
        emitDraft = cb;
        return () => {};
      }),
      markRead: vi.fn().mockResolvedValue(undefined),
      claimThread: claimThreadSpy,
      handoffThread: vi.fn().mockResolvedValue(undefined),
      updateStatus: vi.fn().mockResolvedValue(undefined),
      updateSubject: vi.fn().mockResolvedValue(undefined),
      replyToThread: replyToThreadSpy,
      addInternalNote: vi.fn().mockResolvedValue(undefined),
      saveReplyDraft: saveReplyDraftSpy,
      deleteReplyDraft: deleteReplyDraftSpy,
      analyzeThreadWithAi: analyzeThreadWithAiSpy,
      suggestMergeCandidates: suggestMergeCandidatesSpy,
      mergeThreads: mergeThreadsSpy,
      suggestSplit: suggestSplitSpy,
      splitThread: splitThreadSpy,
      updateParticipants: updateParticipantsSpy,
      updateReplyByEmail: updateReplyByEmailSpy,
      getAiSkill: getAiSkillSpy,
      saveAiSkill: saveAiSkillSpy,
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
      mailSettings: mailSettingsSignal,
    };

    const routingServiceMock = {
      hrefForView: vi.fn((_view: unknown, params?: { threadId?: string }) =>
        params?.threadId ? `/admin/support/${params.threadId}` : '#',
      ),
      navigateTo: navigateToSpy,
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

  it('analyzes thread with Gemini 4 Hydrogen AI and pre-fills the reply composer draft', async () => {
    const el = fixture.nativeElement as HTMLElement;
    const aiBtn = Array.from(el.querySelectorAll('.thread-bottom-actions button')).find((b) =>
      b.textContent?.includes('AI Draft'),
    ) as HTMLButtonElement;
    expect(aiBtn).toBeTruthy();

    aiBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(analyzeThreadWithAiSpy).toHaveBeenCalledWith({ threadId: 'thr_1' });
    const panel = el.querySelector('.ai-analysis-panel') as HTMLElement;
    expect(panel).toBeTruthy();
    expect(panel.textContent).toContain('gemini-4-hydrogen');
    expect(panel.textContent).toContain('Requester needs help accessing purchased Vimeo videos.');
    expect(panel.textContent).toContain('Verify video grants in Manage VOD.');
    // Composer automatically opened and pre-filled with the AI draft
    expect(component.composerOpen()).toBe(true);
    expect(component.draftText()).toContain('Hi Lucas');
  });

  it('opens the Merge modal, queries active candidates, supports including recent 20 completed + AI suggestions, and merges into target', async () => {
    const el = fixture.nativeElement as HTMLElement;
    const mergeBtn = Array.from(el.querySelectorAll('.thread-bottom-actions button')).find((b) =>
      b.textContent?.includes('Merge'),
    ) as HTMLButtonElement;
    expect(mergeBtn).toBeTruthy();

    mergeBtn.click();
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(suggestMergeCandidatesSpy).toHaveBeenCalledWith({
      sourceThreadId: 'thr_1',
      includeCompleted: false,
      completedLimit: 20,
      useAi: false,
    });

    const candidateBtn = el.querySelector('.merge-candidate-item') as HTMLButtonElement;
    expect(candidateBtn).toBeTruthy();
    expect(candidateBtn.textContent).toContain('Earlier Vimeo video access request');
    candidateBtn.click();
    fixture.detectChanges();

    const confirmBtn = Array.from(el.querySelectorAll('.support-modal-footer button')).find((b) =>
      b.textContent?.includes('Merge Into Selected'),
    ) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    confirmBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(mergeThreadsSpy).toHaveBeenCalledWith({
      sourceThreadId: 'thr_1',
      targetThreadId: 'thr_target',
      reopenTargetIfCompleted: true,
    });
    expect(navigateToSpy).toHaveBeenCalledWith('admin/support/thr_target');
  });

  it('opens the Split modal, supports AI split suggestion, and creates a split follow-up thread', async () => {
    const el = fixture.nativeElement as HTMLElement;
    const splitBtn = Array.from(el.querySelectorAll('.thread-bottom-actions button')).find((b) =>
      b.textContent?.includes('Split'),
    ) as HTMLButtonElement;
    expect(splitBtn).toBeTruthy();

    splitBtn.click();
    fixture.detectChanges();

    const aiSplitBtn = Array.from(el.querySelectorAll('.split-toolbar button')).find((b) =>
      b.textContent?.includes('Suggest with AI'),
    ) as HTMLButtonElement;
    expect(aiSplitBtn).toBeTruthy();
    aiSplitBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(suggestSplitSpy).toHaveBeenCalledWith({ threadId: 'thr_1' });
    expect(el.textContent).toContain('Contains a separate membership inquiry.');

    const submitBtn = Array.from(el.querySelectorAll('.support-modal-footer button')).find((b) =>
      b.textContent?.includes('Create Split Conversation'),
    ) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    submitBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(splitThreadSpy).toHaveBeenCalledWith({
      sourceThreadId: 'thr_1',
      mode: 'extract_followup',
      newSubject: 'Separate Membership Question',
      category: SupportCategory.Membership,
      openingText: 'Follow-up regarding annual membership renewal.',
      assignToSelf: true,
    });
    expect(el.textContent).toContain('Open Split Conversation');
  });

  it('displays additional participant emails, adds/removes them, and reflects CC recipients in the reply toggle', async () => {
    const el = fixture.nativeElement as HTMLElement;

    // Initial thread has emailCc: ['helper@iliqchuan.com'] -> rendered as removable chip
    expect(el.querySelectorAll('.participant-email-chip')).toHaveLength(1);
    expect(el.querySelector('.participant-email-chip')?.textContent).toContain('helper@iliqchuan.com');

    // Open composer -> email toggle shows CC recipient
    component.openComposer('reply');
    fixture.detectChanges();
    expect(el.querySelector('.email-toggle')?.textContent).toContain(
      'Also email lucas.dixon@iliqchuan.com (CC: helper@iliqchuan.com)',
    );

    // Click "+ Add email" and submit partner@example.com
    const addBtn = el.querySelector('.add-participant-btn') as HTMLButtonElement;
    addBtn.click();
    fixture.detectChanges();
    component.newParticipantEmail.set('partner@example.com');
    await component.addParticipantEmail();
    fixture.detectChanges();

    expect(updateParticipantsSpy).toHaveBeenCalledWith({
      threadId: 'thr_1',
      participantEmails: [
        'lucas.dixon@iliqchuan.com',
        'helper@iliqchuan.com',
        'partner@example.com',
      ],
    });

    // Click remove on helper@iliqchuan.com
    const removeBtn = el.querySelector('.participant-remove-btn') as HTMLButtonElement;
    removeBtn.click();
    await Promise.resolve();
    expect(updateParticipantsSpy).toHaveBeenLastCalledWith({
      threadId: 'thr_1',
      participantEmails: ['lucas.dixon@iliqchuan.com'],
    });
  });

  it('shows clickable reply-by-email chip, warns when replying portal-only on an email thread, disables when no email is linked, and flags Off mail settings', async () => {
    const el = fixture.nativeElement as HTMLElement;

    // 1. Email thread defaults to Replies via Email + Portal; clicking toggles to false
    const emailActiveChip = el.querySelector('.reply-mode-chip.email-active') as HTMLButtonElement;
    expect(emailActiveChip).toBeTruthy();
    expect(emailActiveChip.textContent).toContain('Replies via Email + Portal');
    emailActiveChip.click();
    await Promise.resolve();
    expect(updateReplyByEmailSpy).toHaveBeenCalledWith({
      threadId: 'thr_1',
      replyByEmail: false,
    });

    // 2. When persisted replyByEmail is false on a thread with email messages -> clickable warning chip
    emitThread?.(makeThread({ replyByEmail: false }));
    fixture.detectChanges();
    const warningChip = el.querySelector('button.reply-mode-chip.warning-chip') as HTMLButtonElement;
    expect(warningChip).toBeTruthy();
    expect(warningChip.textContent).toContain('Portal only (email received)');
    warningChip.click();
    await Promise.resolve();
    expect(updateReplyByEmailSpy).toHaveBeenLastCalledWith({
      threadId: 'thr_1',
      replyByEmail: true,
    });

    // 3. When Mail Settings has supportAdminReply Off -> warning link chip appears
    emitThread?.(makeThread({ replyByEmail: true }));
    mailSettingsSignal.set({ status: MailSendingStatus.Off, notificationStatus: {} });
    fixture.detectChanges();
    const mailOffChip = el.querySelector('.reply-mode-chip.mail-disabled-link') as HTMLAnchorElement;
    expect(mailOffChip).toBeTruthy();
    expect(mailOffChip.textContent).toContain('Mail Off in Settings');

    // 4. When thread has no associated email address -> disabled No email chip & disabled composer checkbox
    mailSettingsSignal.set({
      status: MailSendingStatus.Off,
      notificationStatus: { [TransactionalEmailKey.SupportAdminReply]: MailSendingStatus.Active },
    });
    emitThread?.(
      makeThread({
        channel: SupportChannel.InApp,
        requesterEmail: '',
        participantEmails: [],
        emailCc: [],
      }),
    );
    fixture.detectChanges();
    expect(el.querySelector('.reply-mode-chip.no-email')?.textContent).toContain(
      'No email · Portal only',
    );
    component.openComposer('reply');
    fixture.detectChanges();
    const emailCheckbox = el.querySelector('.email-toggle input[type="checkbox"]') as HTMLInputElement;
    expect(emailCheckbox.disabled).toBe(true);
    expect(emailCheckbox.checked).toBe(false);
  });

  it('defaults Quote mode to Their last message, supports All past messages and None, and opens quick Email Preview modal with send support', async () => {
    const el = fixture.nativeElement as HTMLElement;

    // Emit a multi-turn conversation so both "Their last message" and "All past messages (3)" are available
    emitMessages?.([
      makeMessage({
        docId: 'm_member_first',
        authorRole: SupportMessageAuthorRole.Member,
        authorName: 'Lucas Dixon',
        authorEmail: 'lucas.dixon@iliqchuan.com',
        bodyText: 'Initial question about Butterfly Form.',
        createdAt: '2026-05-30T10:00:00.000Z',
      }),
      makeMessage({
        docId: 'm_admin_mid',
        authorRole: SupportMessageAuthorRole.Admin,
        authorName: 'Admin One',
        authorEmail: 'admin@iliqchuan.com',
        bodyText: 'Could you share your receipt number?',
        createdAt: '2026-05-31T10:00:00.000Z',
      }),
      makeMessage({
        docId: 'm_member_latest',
        authorRole: SupportMessageAuthorRole.Member,
        authorName: 'Lucas Dixon',
        authorEmail: 'lucas.dixon@iliqchuan.com',
        bodyText: 'Please check my Butterfly Form purchase.',
        createdAt: '2026-06-01T12:00:00.000Z',
      }),
    ]);
    fixture.detectChanges();

    component.openComposer('reply');
    component.draftText.set('Hi Lucas, all granted!');
    fixture.detectChanges();

    // Composer shows email checkbox + Quote select defaulting to 'last'
    const quoteSelect = el.querySelector('.email-quote-select') as HTMLSelectElement;
    expect(quoteSelect).toBeTruthy();
    expect(component.emailQuoteMode()).toBe('last');
    expect(quoteSelect.textContent).toContain('Their last message');
    expect(quoteSelect.textContent).toContain('All past messages (3)');
    expect(quoteSelect.textContent).toContain('None');

    // Click "Preview Email" button -> opens popup modal showing draft + ONLY their last message
    const previewBtn = el.querySelector('.email-preview-trigger') as HTMLButtonElement;
    expect(previewBtn).toBeTruthy();
    previewBtn.click();
    fixture.detectChanges();

    const modal = el.querySelector('.email-preview-modal') as HTMLElement;
    expect(modal).toBeTruthy();
    expect(modal.textContent).toContain('Hi Lucas, all granted!');
    expect(modal.textContent).toContain('Please check my Butterfly Form purchase.');
    expect(modal.textContent).not.toContain('Initial question about Butterfly Form.');

    // Switching to 'all' inside the preview modal updates composer state & shows full history
    const modalQuoteSelect = modal.querySelector('.preview-quote-select') as HTMLSelectElement;
    modalQuoteSelect.value = 'all';
    modalQuoteSelect.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(component.emailQuoteMode()).toBe('all');
    expect(modal.textContent).toContain('Initial question about Butterfly Form.');
    expect(modal.textContent).toContain('Could you share your receipt number?');

    // Clicking Send Reply inside the preview modal sends with emailQuoteMode: 'all' and closes modal
    const modalSendBtn = modal.querySelector('.support-modal-footer .primary-button') as HTMLButtonElement;
    modalSendBtn.click();
    await Promise.resolve();
    fixture.detectChanges();

    expect(component.showEmailPreview()).toBe(false);
    expect(replyToThreadSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thr_1',
        bodyText: 'Hi Lucas, all granted!',
        sendEmail: true,
        emailQuoteMode: 'all',
        asRole: 'admin',
      }),
    );

    // Switching back to 'none' sends emailQuoteMode: 'none'
    component.openComposer('reply');
    component.emailQuoteMode.set('none');
    component.draftText.set('Short follow-up');
    await component.submitComposer();
    expect(replyToThreadSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        bodyText: 'Short follow-up',
        sendEmail: true,
        emailQuoteMode: 'none',
      }),
    );
  });

  it('displays a saved reply draft banner, supports Edit Draft, Preview Email, Save/Update Draft, and Discard Draft', async () => {
    const el = fixture.nativeElement as HTMLElement;

    // 1. Emit an assistant-prepared saved draft -> .saved-draft-panel renders while composer is closed
    emitDraft?.({
      docId: 'reply',
      threadId: 'thr_1',
      bodyText: 'Hi Lucas,\n\nYour two video series have been added to My Videos!',
      emailQuoteMode: 'last',
      source: 'assistant',
      note: 'Prepared after granting series 485500 and 35945',
      authorEmail: 'admin@iliqchuan.com',
      authorName: 'Admin One',
      createdAt: '2026-12-22T20:00:00.000Z',
      updatedAt: '2026-12-22T20:01:00.000Z',
    });
    fixture.detectChanges();

    const draftPanel = el.querySelector('.saved-draft-panel') as HTMLElement;
    expect(draftPanel).toBeTruthy();
    expect(draftPanel.textContent).toContain('Saved Reply Draft');
    expect(draftPanel.textContent).toContain('Prepared by Assistant');
    expect(draftPanel.textContent).toContain('Prepared after granting series 485500 and 35945');
    expect(draftPanel.textContent).toContain('Your two video series have been added to My Videos!');

    // 2. Clicking "Preview Email" on the saved draft opens the Email Preview modal directly
    const previewDraftBtn = Array.from(draftPanel.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Preview Email'),
    ) as HTMLButtonElement;
    expect(previewDraftBtn).toBeTruthy();
    previewDraftBtn.click();
    fixture.detectChanges();

    expect(component.showEmailPreview()).toBe(true);
    expect(component.draftText()).toContain('Your two video series have been added to My Videos!');
    component.closeEmailPreview();
    fixture.detectChanges();

    // 3. Clicking "Edit Draft" opens the composer with the saved draft loaded
    const editDraftBtn = Array.from(draftPanel.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Edit Draft'),
    ) as HTMLButtonElement;
    expect(editDraftBtn).toBeTruthy();
    editDraftBtn.click();
    fixture.detectChanges();
    expect(component.composerOpen()).toBe(true);

    // 4. Modifying draft text enables "Update Draft" and saves via SupportService.saveReplyDraft
    const saveDraftBtn = el.querySelector('.save-draft-btn') as HTMLButtonElement;
    expect(saveDraftBtn).toBeTruthy();
    expect(saveDraftBtn.disabled).toBe(true); // unchanged so not dirty

    component.onDraftTextChange('Hi Lucas,\n\nUpdated reply text with extra details!');
    fixture.detectChanges();
    expect(saveDraftBtn.disabled).toBe(false);
    expect(saveDraftBtn.textContent).toContain('Update Draft');

    saveDraftBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(saveReplyDraftSpy).toHaveBeenCalledWith({
      threadId: 'thr_1',
      bodyText: 'Hi Lucas,\n\nUpdated reply text with extra details!',
      emailQuoteMode: 'last',
      source: 'admin',
    });
    expect(component.draftSavedMessage()).toBe('Draft saved');

    // 4. Closing composer and clicking "Discard Draft" deletes the saved draft
    component.closeComposer();
    fixture.detectChanges();
    const discardBtn = el.querySelector('.saved-draft-discard-btn') as HTMLButtonElement;
    expect(discardBtn).toBeTruthy();
    discardBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(deleteReplyDraftSpy).toHaveBeenCalledWith({ threadId: 'thr_1' });
    expect(component.savedDraft()).toBeNull();
    expect(el.querySelector('.saved-draft-panel')).toBeNull();
  });

  it('collapses messages older than the last two speaker exchanges by default and toggles Show/Hide', () => {
    const el = fixture.nativeElement as HTMLElement;

    emitMessages?.([
      makeMessage({
        docId: 'm1',
        authorRole: SupportMessageAuthorRole.Member,
        bodyText: 'First member message (should be collapsed)',
        createdAt: '2026-12-01T10:00:00.000Z',
      }),
      makeMessage({
        docId: 'a1',
        authorRole: SupportMessageAuthorRole.Admin,
        authorName: 'Admin One',
        authorEmail: 'admin@iliqchuan.com',
        bodyText: 'First admin reply (should be collapsed)',
        createdAt: '2026-12-02T10:00:00.000Z',
      }),
      makeMessage({
        docId: 'm2',
        authorRole: SupportMessageAuthorRole.Member,
        bodyText: 'Second member message part 1',
        createdAt: '2026-12-03T10:00:00.000Z',
      }),
      makeMessage({
        docId: 'm3',
        authorRole: SupportMessageAuthorRole.Member,
        bodyText: 'Second member message part 2',
        createdAt: '2026-12-03T10:05:00.000Z',
      }),
      makeMessage({
        docId: 'a2',
        authorRole: SupportMessageAuthorRole.Admin,
        authorName: 'Admin One',
        authorEmail: 'admin@iliqchuan.com',
        bodyText: 'Latest admin reply',
        createdAt: '2026-12-04T10:00:00.000Z',
      }),
    ]);
    fixture.detectChanges();

    // Only the last 2 exchanges ([m2, m3] and [a2]) render by default
    const timelineEl = el.querySelector('.support-timeline') as HTMLElement;
    expect(timelineEl.textContent).not.toContain('First member message (should be collapsed)');
    expect(timelineEl.textContent).not.toContain('First admin reply (should be collapsed)');
    expect(timelineEl.textContent).toContain('Second member message part 1');
    expect(timelineEl.textContent).toContain('Second member message part 2');
    expect(timelineEl.textContent).toContain('Latest admin reply');

    // Toggle button shows "Show 2 previous messages"
    const toggleBtn = el.querySelector('.earlier-messages-toggle') as HTMLButtonElement;
    expect(toggleBtn).toBeTruthy();
    expect(toggleBtn.textContent).toContain('Show 2 previous messages');

    // Clicking expands all earlier messages and switches label to "Hide 2 previous messages"
    toggleBtn.click();
    fixture.detectChanges();
    expect(timelineEl.textContent).toContain('First member message (should be collapsed)');
    expect(timelineEl.textContent).toContain('First admin reply (should be collapsed)');
    expect(toggleBtn.textContent).toContain('Hide 2 previous messages');

    // Clicking again collapses them back
    toggleBtn.click();
    fixture.detectChanges();
    expect(timelineEl.textContent).not.toContain('First member message (should be collapsed)');
    expect(toggleBtn.textContent).toContain('Show 2 previous messages');
  });
});
