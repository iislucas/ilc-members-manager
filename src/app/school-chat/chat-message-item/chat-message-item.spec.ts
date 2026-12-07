import { ComponentFixture, TestBed } from '@angular/core/testing';
import { describe, it, expect, vi } from 'vitest';
import { ChatMessageItemComponent } from './chat-message-item';
import {
  SchoolChatAuthorRole,
  SchoolChatMessage,
} from '../../../../functions/src/data-model/school-chat';

describe('ChatMessageItemComponent', () => {
  const baseMessage: SchoolChatMessage = {
    docId: 'msg_1',
    schoolDocId: 'sch_paris',
    channelId: 'general',
    threadId: 'thr_1',
    authorMemberDocId: 'm_alice',
    authorName: 'Alice Student',
    authorRole: SchoolChatAuthorRole.Student,
    bodyText: 'Meet at the north park entrance at 7pm!',
    attachments: [],
    reactions: {
      '👍': [{ memberDocId: 'm_alice', name: 'Alice Student' }],
    },
    createdAt: '2026-12-06T12:00:00.000Z',
  };

  function setup(overrides: Partial<SchoolChatMessage> = {}): ComponentFixture<ChatMessageItemComponent> {
    TestBed.configureTestingModule({
      imports: [ChatMessageItemComponent],
    });
    const fixture = TestBed.createComponent(ChatMessageItemComponent);
    fixture.componentRef.setInput('message', { ...baseMessage, ...overrides });
    fixture.componentRef.setInput('myMemberDocIds', ['m_alice']);
    fixture.componentRef.setInput('isOwnMessage', true);
    fixture.componentRef.setInput('canEdit', true);
    fixture.componentRef.setInput('canDelete', true);
    fixture.detectChanges();
    return fixture;
  }

  it('supports custom Unicode emoji entry from keyboard inside the reaction picker', () => {
    const fixture = setup();
    const spy = vi.fn();
    fixture.componentInstance.toggleReaction.subscribe(spy);

    fixture.componentInstance.togglePicker();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const inputEl = el.querySelector('.custom-emoji-input') as HTMLInputElement | null;
    expect(inputEl).toBeTruthy();

    fixture.componentInstance.customEmoji.set('🐉');
    fixture.detectChanges();
    fixture.componentInstance.submitCustomEmoji();
    expect(spy).toHaveBeenCalledWith({ messageId: 'msg_1', emoji: '🐉' });
    expect(fixture.componentInstance.pickerOpen()).toBe(false);
  });

  it('renders a clickable reply backlink and highlights exact quoted substrings on highlightQuote', async () => {
    const fixture = setup({
      replyTo: {
        messageId: 'msg_0',
        authorName: 'Lucas',
        snippet: 'Class is in Parc Monceau',
        quotedText: 'Parc Monceau',
      },
    });
    const jumpSpy = vi.fn();
    fixture.componentInstance.jumpToMessage.subscribe(jumpSpy);

    const el = fixture.nativeElement as HTMLElement;
    const backlink = el.querySelector('.reply-backlink') as HTMLButtonElement | null;
    expect(backlink).toBeTruthy();
    expect(backlink?.textContent).toContain('Parc Monceau');

    backlink?.click();
    expect(jumpSpy).toHaveBeenCalledWith({
      messageId: 'msg_0',
      quotedText: 'Parc Monceau',
    });

    // Apply quote highlight on the message's own body
    fixture.componentRef.setInput('highlightQuote', 'north park entrance');
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 10));

    const mark = el.querySelector('mark.chat-quote-highlight');
    expect(mark?.textContent?.toLowerCase()).toBe('north park entrance');
  });

  it('renders horizontal line spinner (app-activity-bar) under a pending message while uploading', () => {
    const fixture = setup();
    fixture.componentRef.setInput('isPending', true);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('app-activity-bar')).toBeTruthy();
    expect(el.textContent).toContain('Sending...');
  });
});
