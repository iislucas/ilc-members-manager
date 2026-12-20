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
    lastMessagePreview: 'Could you migrate my videos?',
    lastMessageAt: '2026-12-14T14:15:00.000Z',
    lastMessageRole: SupportMessageAuthorRole.Member,
    messageCount: 1,
    internalNoteCount: 0,
    hasAttachments: false,
    unreadByAdmin: true,
    unreadByMember: false,
    createdAt: '2026-12-14T14:15:00.000Z',
  };
}

function makeRequesterMessage(): SupportMessage {
  return {
    docId: 'msg_req_1',
    threadId: 'thr_preview_1',
    schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
    authorRole: SupportMessageAuthorRole.Member,
    authorEmail: 'student@example.com',
    authorName: 'Alice Student',
    channel: SupportChannel.Email,
    bodyText: 'Could you migrate my videos?\nThanks!',
    attachments: [],
    createdAt: '2026-12-14T14:15:00.000Z',
    editHistory: [],
  };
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
    fixture.componentRef.setInput('quotedMessage', makeRequesterMessage());
    fixture.componentRef.setInput('includeLastMessage', true);
    fixture.detectChanges();
  });

  it('renders envelope headers, HTML reply body, and quoted last message by default', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Lucas Dixon — ILC Support');
    expect(el.textContent).toContain('student@example.com');
    expect(el.textContent).toContain('coach@example.com');
    expect(el.textContent).toContain('Re: Need help with Vimeo videos [Ref: #thr_preview_1]');

    const htmlRender = el.querySelector('.email-html-render') as HTMLElement;
    expect(htmlRender.innerHTML).toContain('<strong>granted</strong>');
    expect(htmlRender.innerHTML).toContain('gmail_quote');
    expect(htmlRender.textContent).toContain('On Mon, Dec 14, 2026 at 2:15 PM UTC, Alice Student <student@example.com> wrote:');
    expect(htmlRender.textContent).toContain('Could you migrate my videos?');
  });

  it('switches to Plain Text view showing > quoted lines and hides quote when includeLastMessage is false', () => {
    const el = fixture.nativeElement as HTMLElement;
    const formatButtons = Array.from(
      el.querySelectorAll('.format-toggle-btn'),
    ) as HTMLButtonElement[];
    formatButtons[1].click();
    fixture.detectChanges();

    const pre = el.querySelector('.email-text-render') as HTMLElement;
    expect(pre).toBeTruthy();
    expect(pre.textContent).toContain('> Could you migrate my videos?');
    expect(pre.textContent).toContain('> Thanks!');

    fixture.componentRef.setInput('includeLastMessage', false);
    fixture.detectChanges();
    expect(pre.textContent).not.toContain('> Could you migrate my videos?');
  });

  it('emits includeLastMessageChange, sendRequested, and closed appropriately', () => {
    const includeSpy = vi.fn();
    const sendSpy = vi.fn();
    const closeSpy = vi.fn();
    component.includeLastMessageChange.subscribe(includeSpy);
    component.sendRequested.subscribe(sendSpy);
    component.closed.subscribe(closeSpy);

    const el = fixture.nativeElement as HTMLElement;
    const quoteCheckbox = el.querySelector('.preview-quote-toggle input') as HTMLInputElement;
    quoteCheckbox.checked = false;
    quoteCheckbox.dispatchEvent(new Event('change'));
    expect(includeSpy).toHaveBeenCalledWith(false);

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
