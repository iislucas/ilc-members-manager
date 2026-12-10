import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { ChatComposerComponent } from './chat-composer';

describe('ChatComposerComponent', () => {
  it('hides inline format toggle by default, exposes attach + formatting in the vertical-dots menu, and emits sendSubmit', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposerComponent],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposerComponent);
    fixture.componentRef.setInput('placeholder', 'Write a message...');
    fixture.componentRef.setInput('sendLabel', 'Send');
    fixture.componentRef.setInput('sendDisabled', false);
    fixture.componentRef.setInput('attachmentTitle', 'Attach photo');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    // Inline floating format button & toolbar start hidden in composer mode
    expect(el.querySelector('.format-btn')).toBeNull();
    expect(el.querySelector('.toolbar-wrapper')).toBeNull();
    expect(el.querySelector('.composer-more-menu')).toBeNull();

    // Actions container holds vertical-dots menu before Send button, unstacked on 1 line
    const rowChildren = Array.from(el.querySelector('.chat-composer-row')?.children ?? []);
    expect(rowChildren.map((c) => c.className)).toEqual([
      'composer-editor-slot',
      'composer-actions',
    ]);
    const actionsEl = el.querySelector('.composer-actions') as HTMLElement | null;
    expect(actionsEl?.classList.contains('stacked')).toBe(false);
    const actionChildren = Array.from(actionsEl?.children ?? []);
    expect(actionChildren.map((c) => c.className)).toEqual([
      'composer-more-wrap',
      expect.stringContaining('composer-send-btn'),
    ]);

    // Opening vertical-dots menu reveals Attach photo and Text formatting
    const moreBtn = el.querySelector('.composer-more-btn') as HTMLButtonElement | null;
    expect(moreBtn).toBeTruthy();
    moreBtn?.click();
    fixture.detectChanges();

    const menuItems = Array.from(el.querySelectorAll('.composer-more-item')) as HTMLButtonElement[];
    expect(menuItems.length).toBe(2);
    expect(menuItems[0].textContent).toContain('Attach photo');
    expect(menuItems[1].textContent).toContain('Text formatting');

    // Clicking Text formatting unfolds the formatting toolbar, stacks actions, and closes the popover
    menuItems[1].click();
    fixture.detectChanges();
    expect(el.querySelector('.toolbar-wrapper')).toBeTruthy();
    expect(el.querySelector('.composer-more-menu')).toBeNull();
    expect(actionsEl?.classList.contains('stacked')).toBe(true);

    // Opening the menu again offers "Hide formatting", collapses the toolbar, and unstacks actions
    moreBtn?.click();
    fixture.detectChanges();
    const updatedItems = Array.from(
      el.querySelectorAll('.composer-more-item'),
    ) as HTMLButtonElement[];
    expect(updatedItems[1].textContent).toContain('Hide formatting');
    updatedItems[1].click();
    fixture.detectChanges();
    expect(el.querySelector('.toolbar-wrapper')).toBeNull();
    expect(actionsEl?.classList.contains('stacked')).toBe(false);

    const submitSpy = vi.fn();
    fixture.componentInstance.sendSubmit.subscribe(submitSpy);
    const sendBtn = el.querySelector('.composer-send-btn') as HTMLButtonElement | null;
    sendBtn?.click();
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  it('stacks the vertical-dots menu above Send on multiline input with hysteresis and resets on resetKey', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposerComponent],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposerComponent);
    fixture.detectChanges();

    const comp = fixture.componentInstance;
    const el = fixture.nativeElement as HTMLElement;
    const actionsEl = el.querySelector('.composer-actions') as HTMLElement;

    // Single line (including Milkdown's trailing newline) stays unstacked
    comp.onDraftChange('Hello world\n');
    fixture.detectChanges();
    expect(comp.isStacked()).toBe(false);
    expect(actionsEl.classList.contains('stacked')).toBe(false);

    // Explicit multi-line draft stacks the menu above Send
    comp.onDraftChange('Line 1\nLine 2\n');
    fixture.detectChanges();
    expect(comp.isStacked()).toBe(true);
    expect(actionsEl.classList.contains('stacked')).toBe(true);

    // Removing the newline returns to single-line layout
    comp.onDraftChange('Line 1\n');
    fixture.detectChanges();
    expect(comp.isStacked()).toBe(false);
    expect(actionsEl.classList.contains('stacked')).toBe(false);

    // Soft-wrapped text (height > 46px) stacks and applies hysteresis so widening doesn't flicker
    const wrappedDraft = 'A long single-paragraph message that wraps onto a second line';
    comp.onDraftChange(wrappedDraft);
    comp.handleEditorSlotHeight(60);
    fixture.detectChanges();
    expect(comp.isStacked()).toBe(true);
    expect(actionsEl.classList.contains('stacked')).toBe(true);

    // Even if widening the input unwraps the text back to 38px at the same length, stay stacked
    comp.handleEditorSlotHeight(38);
    fixture.detectChanges();
    expect(comp.isStacked()).toBe(true);

    // Deleting characters below the wrap length cleanly unstacks
    comp.onDraftChange(wrappedDraft.slice(0, -1));
    fixture.detectChanges();
    expect(comp.isStacked()).toBe(false);
    expect(actionsEl.classList.contains('stacked')).toBe(false);

    // Resetting the composer (e.g. after send) clears stacked state
    comp.onDraftChange('First\nSecond');
    fixture.detectChanges();
    expect(comp.isStacked()).toBe(true);

    fixture.componentRef.setInput('resetKey', 1);
    fixture.detectChanges();
    expect(comp.isStacked()).toBe(false);
    expect(actionsEl.classList.contains('stacked')).toBe(false);
  });

  it('renders attached images as visual thumbnail preview cards and non-images as file chips', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposerComponent],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposerComponent);
    fixture.componentRef.setInput('attachments', [
      {
        id: 'img-1',
        fileName: 'dojo.jpg',
        contentType: 'image/jpeg',
        sizeBytes: 204800,
        previewUrl: 'https://example.com/dojo.jpg',
      },
      {
        id: 'pdf-1',
        fileName: 'receipt.pdf',
        contentType: 'application/pdf',
        sizeBytes: 10240,
        previewUrl: 'https://example.com/receipt.pdf',
      },
    ]);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const previewImg = el.querySelector('.composer-attachment-preview-img') as HTMLImageElement | null;
    expect(previewImg).toBeTruthy();
    expect(previewImg?.getAttribute('src')).toBe('https://example.com/dojo.jpg');
    expect(previewImg?.getAttribute('alt')).toBe('dojo.jpg');

    // Non-image PDF stays as a file chip
    const fileChip = el.querySelector('.composer-attachment-chip');
    expect(fileChip?.textContent).toContain('receipt.pdf');

    const previewSpy = vi.fn();
    const removeSpy = vi.fn();
    fixture.componentInstance.previewAttachment.subscribe(previewSpy);
    fixture.componentInstance.removeAttachment.subscribe(removeSpy);

    const previewBtn = el.querySelector('.attachment-image-preview-btn') as HTMLButtonElement | null;
    previewBtn?.click();
    expect(previewSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 'img-1' }));

    const removeBtn = el.querySelector('.attachment-image-remove-btn') as HTMLButtonElement | null;
    removeBtn?.click();
    expect(removeSpy).toHaveBeenCalledWith('img-1');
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
