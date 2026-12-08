import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { SupportMessageCardComponent } from './support-message-card';
import {
  SUPPORT_MESSAGE_SCHEMA_VERSION,
  SupportChannel,
  SupportMessage,
  SupportMessageAuthorRole,
} from '../../../../functions/src/data-model/support';

function makeMessage(overrides: Partial<SupportMessage> = {}): SupportMessage {
  return {
    docId: 'msg_1',
    threadId: 'thr_1',
    schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
    authorRole: SupportMessageAuthorRole.Member,
    authorEmail: 'member@example.com',
    authorName: 'Member User',
    channel: SupportChannel.InApp,
    bodyText: 'Hello support team!',
    attachments: [],
    createdAt: '2026-12-05T10:00:00.000Z',
    editHistory: [],
    ...overrides,
  };
}

describe('SupportMessageCardComponent', () => {
  let fixture: ComponentFixture<SupportMessageCardComponent>;
  let component: SupportMessageCardComponent;
  let originalIntersectionObserver: typeof IntersectionObserver | undefined;
  let observerCallback: IntersectionObserverCallback | null = null;

  beforeEach(async () => {
    originalIntersectionObserver = globalThis.IntersectionObserver;
    observerCallback = null;

    class MockIntersectionObserver {
      constructor(cb: IntersectionObserverCallback) {
        observerCallback = cb;
      }
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
      takeRecords = vi.fn(() => []);
      root = null;
      rootMargin = '';
      thresholds = [0.5];
    }

    globalThis.IntersectionObserver =
      MockIntersectionObserver as unknown as typeof IntersectionObserver;

    await TestBed.configureTestingModule({
      imports: [SupportMessageCardComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(SupportMessageCardComponent);
    component = fixture.componentInstance;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalIntersectionObserver) {
      globalThis.IntersectionObserver = originalIntersectionObserver;
    }
  });

  it('renders client-vs-server delivery indicators and failed retry/discard controls', () => {
    const msg = makeMessage();
    fixture.componentRef.setInput('message', msg);
    fixture.componentRef.setInput('alignment', 'from-us');
    fixture.componentRef.setInput('deliveryState', 'sending');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.delivery-indicator.state-sending')).toBeTruthy();
    expect(el.textContent).toContain('Sending');

    fixture.componentRef.setInput('deliveryState', 'sent');
    fixture.detectChanges();
    expect(el.querySelector('.delivery-indicator.state-sent')).toBeTruthy();

    fixture.componentRef.setInput('deliveryState', 'viewed');
    fixture.detectChanges();
    expect(el.querySelector('.delivery-indicator.state-viewed')).toBeTruthy();

    const retrySpy = vi.fn();
    const discardSpy = vi.fn();
    component.retrySend.subscribe(retrySpy);
    component.discardFailed.subscribe(discardSpy);

    fixture.componentRef.setInput('deliveryState', 'failed');
    fixture.detectChanges();
    expect(el.querySelector('.failed-bar')).toBeTruthy();

    const buttons = Array.from(el.querySelectorAll('.failed-actions button')) as HTMLButtonElement[];
    buttons[0].click();
    buttons[1].click();
    expect(retrySpy).toHaveBeenCalledWith(msg);
    expect(discardSpy).toHaveBeenCalledWith(msg);
  });

  it('opens the three-dots menu to edit a message and emits saveEdit', () => {
    const msg = makeMessage({ bodyText: 'Original text' });
    fixture.componentRef.setInput('message', msg);
    fixture.componentRef.setInput('alignment', 'from-us');
    fixture.componentRef.setInput('canEdit', true);
    fixture.componentRef.setInput('deliveryState', 'sent');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const trigger = el.querySelector('.message-menu-trigger') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    trigger.click();
    fixture.detectChanges();

    const menuItems = Array.from(el.querySelectorAll('.message-actions-menu .menu-item')) as HTMLButtonElement[];
    expect(menuItems.some((b) => b.textContent?.includes('Edit message'))).toBe(true);
    menuItems[0].click();
    fixture.detectChanges();

    expect(component.isEditing()).toBe(true);
    expect(el.textContent).toContain('Not yet viewed — updates directly without adding an edit marker.');

    const saveSpy = vi.fn();
    component.saveEdit.subscribe(saveSpy);
    component.editDraft.set('Updated text');
    fixture.detectChanges();

    const saveBtn = el.querySelector('.inline-edit-buttons .primary-button') as HTMLButtonElement;
    saveBtn.click();
    expect(saveSpy).toHaveBeenCalledWith({ messageId: 'msg_1', bodyText: 'Updated text' });
  });

  it('shows a clickable Edited chip that toggles the message evolution panel', () => {
    const msg = makeMessage({
      bodyText: 'Latest version text',
      editedAt: '2026-12-05T11:00:00.000Z',
      editHistory: [
        {
          bodyText: 'Initial version text',
          versionCreatedAt: '2026-12-05T10:00:00.000Z',
          replacedAt: '2026-12-05T11:00:00.000Z',
          editedByEmail: 'member@example.com',
          editedByName: 'Member User',
        },
      ],
    });
    fixture.componentRef.setInput('message', msg);
    fixture.componentRef.setInput('alignment', 'from-us');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const editedChip = el.querySelector('.edited-chip') as HTMLButtonElement;
    expect(editedChip).toBeTruthy();
    expect(editedChip.textContent).toContain('Edited');
    expect(el.querySelector('.edit-history-panel')).toBeNull();

    editedChip.click();
    fixture.detectChanges();
    const panel = el.querySelector('.edit-history-panel');
    expect(panel).toBeTruthy();
    expect(panel?.textContent).toContain('Original (v1)');
    expect(panel?.textContent).toContain('Current (v2)');
    expect(panel?.textContent).toContain('Initial version text');
    expect(panel?.textContent).toContain('Latest version text');
  });

  it('emits viewedForThreshold once after 10 seconds of visibility for opposite-role messages', () => {
    vi.useFakeTimers();
    const adminMsg = makeMessage({
      docId: 'msg_admin_1',
      authorRole: SupportMessageAuthorRole.Admin,
      authorEmail: 'admin@iliqchuan.com',
      authorName: 'Lucas Dixon',
    });
    fixture.componentRef.setInput('message', adminMsg);
    fixture.componentRef.setInput('viewerRole', 'member');
    fixture.componentRef.setInput('alignment', 'from-them');
    fixture.componentRef.setInput('deliveryState', 'sent');

    const viewedSpy = vi.fn();
    component.viewedForThreshold.subscribe(viewedSpy);

    fixture.detectChanges();
    expect(observerCallback).toBeTruthy();

    // Simulate scrolling message into viewport (>50% visible)
    observerCallback!(
      [
        {
          isIntersecting: true,
          intersectionRatio: 0.9,
        } as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver,
    );

    vi.advanceTimersByTime(9_000);
    expect(viewedSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_500);
    expect(viewedSpy).toHaveBeenCalledTimes(1);
    expect(viewedSpy).toHaveBeenCalledWith('msg_admin_1');

    // Does not emit a second time
    vi.advanceTimersByTime(15_000);
    expect(viewedSpy).toHaveBeenCalledTimes(1);
  });

  it('renders inbound email messages as escaped plain text with safe auto-linked URLs', () => {
    const emailMsg = makeMessage({
      channel: SupportChannel.Email,
      bodyText:
        'Hi <galina@gmail.com>, check snake_case_var & <script>alert(1)</script> at https://app.iliqchuan.com/my-videos.',
    });
    fixture.componentRef.setInput('message', emailMsg);
    fixture.componentRef.setInput('alignment', 'from-them');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const plainBody = el.querySelector('.plain-email-body') as HTMLElement;
    expect(plainBody).toBeTruthy();
    expect(el.querySelector('app-markdown-viewer')).toBeNull();
    expect(plainBody.querySelector('script')).toBeNull();
    expect(plainBody.textContent).toContain('<galina@gmail.com>');
    expect(plainBody.textContent).toContain('snake_case_var');
    expect(plainBody.textContent).toContain('<script>alert(1)</script>');

    const link = plainBody.querySelector('a') as HTMLAnchorElement;
    expect(link).toBeTruthy();
    expect(link.getAttribute('href')).toBe('https://app.iliqchuan.com/my-videos');
  });

  it('renders preview buttons for image/PDF attachments, loading/unavailable states without href="#", and admin delete confirmation', () => {
    const imgAtt = {
      id: 'att_img',
      fileName: 'receipt.png',
      contentType: 'image/png',
      sizeBytes: 24576,
      storagePath: 'support/thr_1/attachments/att_img_receipt.png',
    };
    const pdfAtt = {
      id: 'att_pdf',
      fileName: 'invoice.pdf',
      contentType: 'application/pdf',
      sizeBytes: 1572864,
      storagePath: 'support/thr_1/attachments/att_pdf_invoice.pdf',
    };
    const loadingAtt = {
      id: 'att_loading',
      fileName: 'loading.png',
      contentType: 'image/png',
      sizeBytes: 1024,
      storagePath: 'support/thr_1/attachments/att_loading.png',
    };
    const brokenAtt = {
      id: 'att_broken',
      fileName: 'missing.pdf',
      contentType: 'application/pdf',
      sizeBytes: 512,
      storagePath: 'support/thr_1/attachments/att_broken.pdf',
    };

    const msg = makeMessage({
      docId: 'msg_att',
      attachments: [imgAtt, pdfAtt, loadingAtt, brokenAtt],
    });
    fixture.componentRef.setInput('message', msg);
    fixture.componentRef.setInput('alignment', 'from-them');
    fixture.componentRef.setInput('canDeleteAttachments', true);
    fixture.componentRef.setInput('attachmentUrls', {
      [imgAtt.storagePath]: 'https://firebasestorage.googleapis.com/v0/b/x/o/receipt.png',
      [pdfAtt.storagePath]: 'https://firebasestorage.googleapis.com/v0/b/x/o/invoice.pdf',
    });
    fixture.componentRef.setInput('attachmentLoadErrors', {
      [brokenAtt.storagePath]: true,
    });
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    // Never renders broken href="#"
    expect(el.querySelector('a[href="#"]')).toBeNull();

    // Status chips for loading and unavailable
    expect(el.querySelector('.attachment-status-chip.loading')?.textContent).toContain('Loading...');
    expect(el.querySelector('.attachment-status-chip.unavailable')?.textContent).toContain('Unavailable');

    // Formatted sizes appear on cards
    expect(el.textContent).toContain('24 KB');
    expect(el.textContent).toContain('1.5 MB');

    // Clicking image & PDF triggers emits previewAttachment
    const previewSpy = vi.fn();
    component.previewAttachment.subscribe(previewSpy);
    (el.querySelector('.attachment-image-btn') as HTMLButtonElement).click();
    (el.querySelector('.attachment-pdf-btn') as HTMLButtonElement).click();
    expect(previewSpy).toHaveBeenNthCalledWith(1, { messageId: 'msg_att', attachment: imgAtt });
    expect(previewSpy).toHaveBeenNthCalledWith(2, { messageId: 'msg_att', attachment: pdfAtt });

    // Admin inline delete confirmation emits deleteAttachment
    const deleteSpy = vi.fn();
    component.deleteAttachment.subscribe(deleteSpy);
    const deleteTrigger = el.querySelector('.attachment-delete-trigger') as HTMLButtonElement;
    deleteTrigger.click();
    fixture.detectChanges();
    const confirmBtn = el.querySelector('.inline-confirm-delete') as HTMLButtonElement;
    expect(confirmBtn).toBeTruthy();
    confirmBtn.click();
    expect(deleteSpy).toHaveBeenCalledWith({ messageId: 'msg_att', attachment: imgAtt });
  });

  it('displays email metadata (From, To, Cc, Reply-To, Subject) for email messages in admin view', () => {
    const emailMsg = makeMessage({
      docId: 'msg_email_meta',
      channel: SupportChannel.Email,
      authorRole: SupportMessageAuthorRole.Member,
      authorName: 'Lucas Dixon',
      authorEmail: 'lucas.dixon@iliqchuan.com',
      bodyText: 'Please check my Vimeo access.',
      emailMetadata: {
        from: 'Lucas Dixon <lucas.dixon@iliqchuan.com>',
        to: 'web-helper-team@iliqchuan.com',
        cc: 'helper@iliqchuan.com',
        replyTo: 'lucas-alt@iliqchuan.com',
        subject: 'Urgent: Access to Purchased Videos',
      },
    });
    fixture.componentRef.setInput('message', emailMsg);
    fixture.componentRef.setInput('alignment', 'from-them');
    fixture.componentRef.setInput('viewerRole', 'admin');
    fixture.detectChanges();

    const metaEl = fixture.nativeElement.querySelector('.email-metadata-list') as HTMLElement;
    expect(metaEl).toBeTruthy();
    expect(metaEl.textContent).toContain('From:');
    expect(metaEl.textContent).toContain('Lucas Dixon <lucas.dixon@iliqchuan.com>');
    expect(metaEl.textContent).toContain('To:');
    expect(metaEl.textContent).toContain('web-helper-team@iliqchuan.com');
    expect(metaEl.textContent).toContain('Cc:');
    expect(metaEl.textContent).toContain('helper@iliqchuan.com');
    expect(metaEl.textContent).toContain('Reply-To:');
    expect(metaEl.textContent).toContain('lucas-alt@iliqchuan.com');
    expect(metaEl.textContent).toContain('Subject:');
    expect(metaEl.textContent).toContain('Urgent: Access to Purchased Videos');

    // Member view does not render admin email headers block
    fixture.componentRef.setInput('viewerRole', 'member');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.email-metadata-list')).toBeNull();
  });

  it('falls back to thread/message fields for legacy email messages without stored emailMetadata', () => {
    const legacyEmailMsg = makeMessage({
      docId: 'msg_email_legacy',
      channel: SupportChannel.Email,
      authorRole: SupportMessageAuthorRole.Guest,
      authorName: 'Jens Papenfuss',
      authorEmail: 'jens@example.com',
      bodyText: 'Old email without emailMetadata.',
    });
    fixture.componentRef.setInput('message', legacyEmailMsg);
    fixture.componentRef.setInput('alignment', 'from-them');
    fixture.componentRef.setInput('viewerRole', 'admin');
    fixture.componentRef.setInput('threadSubject', 'Re: Vimeo Access');
    fixture.componentRef.setInput('threadEmailTo', 'support@iliqchuan.com');
    fixture.componentRef.setInput('threadEmailCc', ['cc1@example.com']);
    fixture.detectChanges();

    const metaEl = fixture.nativeElement.querySelector('.email-metadata-list') as HTMLElement;
    expect(metaEl).toBeTruthy();
    expect(metaEl.textContent).toContain('Jens Papenfuss <jens@example.com>');
    expect(metaEl.textContent).toContain('support@iliqchuan.com');
    expect(metaEl.textContent).toContain('cc1@example.com');
    expect(metaEl.textContent).toContain('Re: Vimeo Access');
  });
});
