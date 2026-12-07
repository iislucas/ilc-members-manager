/* chat-message-item.spec.ts
 *
 * Unit tests for ChatMessageItemComponent (multi-emoji reactions,
 * retrospective editing, author/manager delete confirmation, and soft-delete display).
 */

import { ComponentFixture, TestBed } from '@angular/core/testing';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ChatMessageItemComponent } from './chat-message-item';
import {
  SchoolChatAuthorRole,
  SchoolChatMessage,
} from '../../../../functions/src/data-model/school-chat';

describe('ChatMessageItemComponent', () => {
  let fixture: ComponentFixture<ChatMessageItemComponent>;
  let component: ChatMessageItemComponent;

  const baseMessage: SchoolChatMessage = {
    docId: 'msg_1',
    schoolDocId: 'sch_paris',
    channelId: 'general',
    authorMemberDocId: 'm_alice',
    authorName: 'Alice Student',
    authorRole: SchoolChatAuthorRole.Student,
    bodyText: 'Hello **everyone**!',
    attachments: [],
    reactions: {
      '👍': [
        { memberDocId: 'm_alice', name: 'Alice Student' },
        { memberDocId: 'm_bob', name: 'Bob Student' },
      ],
      '🙏': [{ memberDocId: 'm_alice', name: 'Alice Student' }],
    },
    createdAt: '2026-12-06T18:30:00.000Z',
    editedAt: '2026-12-06T18:32:00.000Z',
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ChatMessageItemComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(ChatMessageItemComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('message', baseMessage);
    fixture.componentRef.setInput('myMemberDocIds', ['m_alice']);
    fixture.componentRef.setInput('isOwnMessage', true);
    fixture.componentRef.setInput('canEdit', true);
    fixture.componentRef.setInput('canDelete', true);
    fixture.detectChanges();
  });

  it('renders multiple emoji reaction pills per person and edited indicator', () => {
    const el = fixture.nativeElement as HTMLElement;
    const pills = el.querySelectorAll('.reaction-pill:not(.add-more-pill)');
    expect(pills.length).toBe(2);
    expect(el.textContent).toContain('(edited)');
    expect(component.myReactedEmojis().has('👍')).toBe(true);
    expect(component.myReactedEmojis().has('🙏')).toBe(true);
  });

  it('emits toggleReaction when clicking an emoji pill or picker emoji', () => {
    const spy = vi.fn();
    component.toggleReaction.subscribe(spy);

    component.onToggleEmoji('🎉');
    expect(spy).toHaveBeenCalledWith({ messageId: 'msg_1', emoji: '🎉' });
  });

  it('supports inline retrospective editing and emits saveEdit', () => {
    const spy = vi.fn();
    component.saveEdit.subscribe(spy);

    component.startEdit();
    expect(component.isEditing()).toBe(true);
    component.editDraft.set('Updated message body');
    component.submitEdit();

    expect(spy).toHaveBeenCalledWith({
      messageId: 'msg_1',
      bodyText: 'Updated message body',
    });
  });

  it('requires confirmation before emitting deleteMessage and renders deleted placeholder', () => {
    const spy = vi.fn();
    component.deleteMessage.subscribe(spy);

    component.requestDelete();
    expect(component.confirmingDelete()).toBe(true);
    expect(spy).not.toHaveBeenCalled();

    component.confirmDelete();
    expect(spy).toHaveBeenCalledWith('msg_1');

    fixture.componentRef.setInput('message', {
      ...baseMessage,
      deleted: true,
      bodyText: '',
      deletedByName: 'Lucas Manager',
      deletedByRole: SchoolChatAuthorRole.Manager,
    });
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Message removed by Lucas Manager');
  });
});
