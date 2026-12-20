import { ComponentFixture, TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SupportEmailPreviewModalComponent } from './support-email-preview-modal';
import {
  SUPPORT_MESSAGE_SCHEMA_VERSION,
  SupportCategory,
  SupportChannel,
  SupportMessage,
  SupportMessageAuthorRole,
  SupportThread,
  SupportThreadStatus,
} from '../../../../functions/src/data-model/support';
import { MailSendingStatus } from '../../../../functions/src/data-model/mail';

function makeThread(): SupportThread {
  return {
    docId: 'thr_preview_1',
    requesterSpecifiedSubject: 'Need help with Vimeo videos',
    status: SupportThreadStatus.Open,
    channel: SupportChannel.Email,
    category: SupportCategory.Videos,
    requesterEmail: 'student@example.com',
    requesterName: 'Alice Student',
    participantEmails: ['student@example.com', 'coach@example.com'],
    lastMessagePreview: 'Here is my receipt #5512.',
    lastMessageAt: '2026-12-15T14:15:00.000Z',
    lastMessageRole: SupportMessageAuthorRole.Member,
    messageCount: 3,
    internalNoteCount: 0,
    hasAttachments: false,
    unreadByAdmin: true,
    unreadByMember: false,
    createdAt: '2026-12-14T10:00:00.000Z',
  };
}

function makeConversationMessages(): SupportMessage[] {
  return [
    {
      docId: 'msg_1',
      threadId: 'thr_preview_1',
      schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
      authorRole: SupportMessageAuthorRole.Member,
      authorEmail: 'student@example.com',
      authorName: 'Alice Student',
      channel: SupportChannel.Email,
      bodyText: 'Could you migrate my videos?',
      attachments: [],
      createdAt: '2026-12-14T10:00:00.000Z',
      editHistory: [],
    },
    {
      docId: 'msg_2',
      threadId: 'thr_preview_1',
      schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
      authorRole: SupportMessageAuthorRole.Admin,
      authorEmail: 'lucas@iliqchuan.com',
      authorName: 'Lucas Dixon',
      channel: SupportChannel.InApp,
      bodyText: 'Sure! Can you send your Vimeo receipt number?',
      attachments: [],
      createdAt: '2026-12-14T16:00:00.000Z',
      editHistory: [],
    },
    {
      docId: 'msg_3',
      threadId: 'thr_preview_1',
      schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
      authorRole: SupportMessageAuthorRole.Member,
      authorEmail: 'student@example.com',
      authorName: 'Alice Student',
      channel: SupportChannel.Email,
      bodyText: 'Here is my receipt #5512.\nThanks!',
      attachments: [],
      createdAt: '2026-12-15T14:15:00.000Z',
      editHistory: [],
    },
  ];
}

describe('SupportEmailPreviewModalComponent', () => {
  let fixture: ComponentFixture<SupportEmailPreviewModalComponent>;
  let component: SupportEmailPreviewModalComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SupportEmailPreviewModalComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(SupportEmailPreviewModalComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('open', true);
    fixture.componentRef.setInput('thread', makeThread());
    fixture.componentRef.setInput('adminName', 'Lucas Dixon');
    fixture.componentRef.setInput('draftBody', 'Hi Alice,\n\nWe **granted** your access.');
    fixture.componentRef.setInput('messages', makeConversationMessages());
    fixture.componentRef.setInput('quoteMode', 'last');
    fixture.detectChanges();
  });

  it('renders envelope headers, HTML reply body, and ONLY the requester latest message by default', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Lucas Dixon — ILC Support');
    expect(el.textContent).toContain('student@example.com');
    expect(el.textContent).toContain('coach@example.com');
    expect(el.textContent).toContain('Re: Need help with Vimeo videos [Ref: #thr_preview_1]');

    const htmlRender = el.querySelector('.email-html-render') as HTMLElement;
    expect(htmlRender.innerHTML).toContain('<strong>granted</strong>');
    expect(htmlRender.innerHTML).toContain('gmail_quote');
    expect(htmlRender.textContent).toContain('Here is my receipt #5512.');
    expect(htmlRender.textContent).not.toContain('Could you migrate my videos?');
    expect(htmlRender.textContent).not.toContain('Vimeo receipt number');
  });

  it('switches between last, all past messages, and none in HTML and Plain Text views', () => {
    const el = fixture.nativeElement as HTMLElement;

    // Switch to All past messages
    fixture.componentRef.setInput('quoteMode', 'all');
    fixture.detectChanges();
    const htmlRender = el.querySelector('.email-html-render') as HTMLElement;
    expect(htmlRender.textContent).toContain('Here is my receipt #5512.');
    expect(htmlRender.textContent).toContain('Vimeo receipt number');
    expect(htmlRender.textContent).toContain('Could you migrate my videos?');

    // Switch to Plain Text view
    const formatButtons = Array.from(
      el.querySelectorAll('.format-toggle-btn'),
    ) as HTMLButtonElement[];
    formatButtons[1].click();
    fixture.detectChanges();

    const pre = el.querySelector('.email-text-render') as HTMLElement;
    expect(pre.textContent).toContain('> Here is my receipt #5512.');
    expect(pre.textContent).toContain('> Could you migrate my videos?');

    // Switch to None
    fixture.componentRef.setInput('quoteMode', 'none');
    fixture.detectChanges();
    expect(pre.textContent).not.toContain('> Here is my receipt #5512.');
  });

  it('emits quoteModeChange, sendRequested, and closed appropriately', () => {
    const modeSpy = vi.fn();
    const sendSpy = vi.fn();
    const closeSpy = vi.fn();
    component.quoteModeChange.subscribe(modeSpy);
    component.sendRequested.subscribe(sendSpy);
    component.closed.subscribe(closeSpy);

    const el = fixture.nativeElement as HTMLElement;
    const quoteSelect = el.querySelector('.preview-quote-select') as HTMLSelectElement;
    quoteSelect.value = 'all';
    quoteSelect.dispatchEvent(new Event('change'));
    expect(modeSpy).toHaveBeenCalledWith('all');

    const sendBtn = el.querySelector('.support-modal-footer .primary-button') as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
    sendBtn.click();
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // Shows warning when mail sending is Paused
    fixture.componentRef.setInput('mailSendingStatus', MailSendingStatus.Paused);
    fixture.detectChanges();
    expect(el.querySelector('.email-status-notice')?.textContent).toContain('Paused');

    // Disables Send when draft is blank
    fixture.componentRef.setInput('draftBody', '   ');
    fixture.detectChanges();
    expect(sendBtn.disabled).toBe(true);
    expect(el.querySelector('.empty-draft-placeholder')).toBeTruthy();

    component.onEscape();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
