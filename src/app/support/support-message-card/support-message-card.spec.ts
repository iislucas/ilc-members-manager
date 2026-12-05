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
});
