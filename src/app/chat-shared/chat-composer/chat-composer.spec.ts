import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { ChatComposerComponent } from './chat-composer';

describe('ChatComposerComponent', () => {
  it('renders compact MarkdownEditor with formatting collapsed by default and emits sendSubmit', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposerComponent],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposerComponent);
    fixture.componentRef.setInput('placeholder', 'Write a message...');
    fixture.componentRef.setInput('sendLabel', 'Send');
    fixture.componentRef.setInput('sendDisabled', false);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const formatBtn = el.querySelector('.format-btn') as HTMLButtonElement | null;
    expect(formatBtn).toBeTruthy();
    // Formatting toolbar starts collapsed in compact chat mode
    expect(formatBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(el.querySelector('.toolbar-wrapper')).toBeNull();

    // Clicking the top-right format toggle unfolds the formatting toolbar
    formatBtn?.click();
    fixture.detectChanges();
    expect(formatBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(el.querySelector('.toolbar-wrapper')).toBeTruthy();

    const submitSpy = vi.fn();
    fixture.componentInstance.sendSubmit.subscribe(submitSpy);
    const sendBtn = el.querySelector('.composer-send-btn') as HTMLButtonElement | null;
    sendBtn?.click();
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  it('displays replyTo quote banner and clears it when close is clicked', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposerComponent],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposerComponent);
    fixture.componentRef.setInput('replyTo', {
      authorName: 'Lucas',
      snippet: 'Meet at north gate at 7pm',
      quotedText: 'north gate at 7pm',
    });
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Replying to');
    expect(el.textContent).toContain('Lucas');
    expect(el.textContent).toContain('north gate at 7pm');

    const clearSpy = vi.fn();
    fixture.componentInstance.clearReplyTo.subscribe(clearSpy);
    const closeBtn = el.querySelector('.reply-banner-close') as HTMLButtonElement | null;
    closeBtn?.click();
    expect(clearSpy).toHaveBeenCalledTimes(1);
  });
});
