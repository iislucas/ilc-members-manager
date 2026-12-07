/* chat-message-item.ts
 *
 * Reusable chat message component supporting Markdown rendering, image
 * attachments, multi-emoji reactions per person, inline retrospective editing,
 * and author/manager soft-deletion. Designed to be shared across School Chat
 * channels, private student-to-managers DMs, and future 1:1 Instructor DMs.
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  input,
  output,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { IconComponent } from '../../icons/icon.component';
import { ActivityBarComponent } from '../../activity-bar/activity-bar.component';
import { MarkdownEditor, MarkdownFeature } from '../../markdown-editor/markdown-editor';
import { MarkdownViewer } from '../../markdown-editor/markdown-viewer';
import {
  DEFAULT_CHAT_QUICK_EMOJIS,
  SchoolChatAttachment,
  SchoolChatAuthorRole,
  SchoolChatMessage,
  SchoolChatReactionUser,
} from '../../../../functions/src/data-model/school-chat';

export interface ChatMessageEditEvent {
  messageId: string;
  bodyText: string;
}

export interface ChatReactionToggleEvent {
  messageId: string;
  emoji: string;
}

export interface ChatReactionPill {
  emoji: string;
  count: number;
  reactedByMe: boolean;
  tooltip: string;
}

@Component({
  selector: 'app-chat-message-item',
  standalone: true,
  imports: [CommonModule, IconComponent, ActivityBarComponent, MarkdownEditor, MarkdownViewer],
  templateUrl: './chat-message-item.html',
  styleUrl: './chat-message-item.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChatMessageItemComponent {
  readonly message = input.required<SchoolChatMessage>();
  readonly myMemberDocIds = input<readonly string[]>([]);
  readonly isOwnMessage = input<boolean>(false);
  readonly canEdit = input<boolean>(false);
  readonly canDelete = input<boolean>(false);
  readonly isPending = input<boolean>(false);
  readonly isSavingEdit = input<boolean>(false);
  readonly isDeleting = input<boolean>(false);
  readonly attachmentUrls = input<Record<string, string>>({});

  readonly toggleReaction = output<ChatReactionToggleEvent>();
  readonly saveEdit = output<ChatMessageEditEvent>();
  readonly deleteMessage = output<string>();
  readonly openImage = output<{ url: string; fileName: string }>();

  readonly SchoolChatAuthorRole = SchoolChatAuthorRole;
  readonly quickEmojis = DEFAULT_CHAT_QUICK_EMOJIS;
  readonly editorFeatures: MarkdownFeature[] = [
    'bold',
    'italic',
    'bulletList',
    'orderedList',
    'link',
  ];

  readonly isEditing = signal(false);
  readonly editDraft = signal('');
  readonly editSessionKey = signal(0);
  readonly pickerOpen = signal(false);
  readonly confirmingDelete = signal(false);

  private wasSavingEdit = false;

  constructor() {
    effect(() => {
      const saving = this.isSavingEdit();
      if (this.wasSavingEdit && !saving && this.isEditing()) {
        this.isEditing.set(false);
      }
      this.wasSavingEdit = saving;
    });
  }

  readonly authorInitials = computed(() => {
    const name = (this.message().authorName || '?').trim();
    const parts = name.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    }
    return name.slice(0, 2).toUpperCase();
  });

  readonly formattedTime = computed(() => {
    const iso = this.message().createdAt;
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  });

  readonly roleBadgeLabel = computed(() => {
    switch (this.message().authorRole) {
      case SchoolChatAuthorRole.Manager:
        return 'Instructor';
      case SchoolChatAuthorRole.Admin:
        return 'HQ Admin';
      default:
        return '';
    }
  });

  readonly reactionPills = computed<ChatReactionPill[]>(() => {
    const reactions = this.message().reactions || {};
    const myIds = new Set(this.myMemberDocIds());
    const pills: ChatReactionPill[] = [];
    for (const [emoji, users] of Object.entries(reactions)) {
      if (!Array.isArray(users) || users.length === 0) continue;
      const reactedByMe = users.some((u) => myIds.has(u.memberDocId));
      pills.push({
        emoji,
        count: users.length,
        reactedByMe,
        tooltip: this.formatReactorsTooltip(users),
      });
    }
    return pills;
  });

  readonly myReactedEmojis = computed<ReadonlySet<string>>(() => {
    const set = new Set<string>();
    for (const pill of this.reactionPills()) {
      if (pill.reactedByMe) set.add(pill.emoji);
    }
    return set;
  });

  readonly canSaveEdit = computed(
    () => !this.isSavingEdit() && this.editDraft().trim().length > 0,
  );

  private formatReactorsTooltip(users: SchoolChatReactionUser[]): string {
    const names = users.map((u) => u.name || 'Member');
    if (names.length <= 4) return names.join(', ');
    return `${names.slice(0, 4).join(', ')} and ${names.length - 4} more`;
  }

  onToggleEmoji(emoji: string): void {
    if (this.isPending() || this.message().deleted) return;
    this.pickerOpen.set(false);
    this.toggleReaction.emit({ messageId: this.message().docId, emoji });
  }

  togglePicker(): void {
    this.confirmingDelete.set(false);
    this.pickerOpen.update((v) => !v);
  }

  closePicker(): void {
    this.pickerOpen.set(false);
  }

  startEdit(): void {
    if (!this.canEdit() || this.message().deleted) return;
    this.pickerOpen.set(false);
    this.confirmingDelete.set(false);
    this.editDraft.set(this.message().bodyText || '');
    this.editSessionKey.update((k) => k + 1);
    this.isEditing.set(true);
  }

  cancelEdit(): void {
    this.isEditing.set(false);
  }

  submitEdit(): void {
    const text = this.editDraft().trim();
    if (!text || this.isSavingEdit()) return;
    if (text === (this.message().bodyText || '').trim()) {
      this.isEditing.set(false);
      return;
    }
    this.saveEdit.emit({ messageId: this.message().docId, bodyText: text });
  }

  requestDelete(): void {
    this.pickerOpen.set(false);
    this.confirmingDelete.set(true);
  }

  cancelDelete(): void {
    this.confirmingDelete.set(false);
  }

  confirmDelete(): void {
    this.confirmingDelete.set(false);
    this.deleteMessage.emit(this.message().docId);
  }

  getAttachmentUrl(att: SchoolChatAttachment): string | null {
    return this.attachmentUrls()[att.storagePath] || null;
  }

  onImageClick(att: SchoolChatAttachment): void {
    const url = this.getAttachmentUrl(att);
    if (url) {
      this.openImage.emit({ url, fileName: att.fileName });
    }
  }
}
