/* chat-message-item.ts
 *
 * Reusable chat message card styled consistently with Support Chat (`from-us` /
 * `from-them`), supporting:
 * - Markdown rendering & image attachments
 * - Multi-emoji reactions per person + custom keyboard Unicode emoji entry
 * - Reply-to references & partial text-selection quoting ("Quote & Reply")
 * - Clickable backlink jump + card pulse + exact quoted substring <mark> highlight
 * - Horizontal line spinner (<app-activity-bar>) under messages while uploading
 * - Inline retrospective editing & author/manager soft-deletion
 */

import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  ViewChild,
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
  SchoolChatDeletedSnapshot,
  SchoolChatMessage,
  SchoolChatReactionUser,
  daysUntilPurge,
} from '../../../../functions/src/data-model/school-chat';

export type ChatMessageDeliveryState = 'sent' | 'sending' | 'queued' | 'failed';

export interface ChatMessageEditEvent {
  messageId: string;
  bodyText: string;
}

export interface ChatReactionToggleEvent {
  messageId: string;
  emoji: string;
}

export interface ChatReplyRequestEvent {
  message: SchoolChatMessage;
  quotedText?: string;
}

export interface ChatJumpToMessageEvent {
  messageId: string;
  quotedText?: string;
}

export interface ChatReactionPill {
  emoji: string;
  count: number;
  reactedByMe: boolean;
  tooltip: string;
}

const MAX_CUSTOM_EMOJI_LEN = 16;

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
  readonly canReply = input<boolean>(true);
  readonly canEdit = input<boolean>(false);
  readonly canDelete = input<boolean>(false);
  readonly canRestore = input<boolean>(false);
  readonly isPending = input<boolean>(false);
  readonly deliveryState = input<ChatMessageDeliveryState>('sent');
  readonly deliveryError = input<string>('');
  readonly isSavingEdit = input<boolean>(false);
  readonly isDeleting = input<boolean>(false);
  readonly isRestoring = input<boolean>(false);
  readonly deletedSnapshot = input<SchoolChatDeletedSnapshot | null>(null);
  readonly highlighted = input<boolean>(false);
  readonly highlightQuote = input<string>('');
  readonly attachmentUrls = input<Record<string, string>>({});

  readonly toggleReaction = output<ChatReactionToggleEvent>();
  readonly replyToMessage = output<ChatReplyRequestEvent>();
  readonly jumpToMessage = output<ChatJumpToMessageEvent>();
  readonly saveEdit = output<ChatMessageEditEvent>();
  readonly deleteMessage = output<string>();
  readonly restoreMessage = output<string>();
  readonly retrySend = output<string>();
  readonly discardPending = output<string>();
  readonly openImage = output<{ url: string; fileName: string }>();

  @ViewChild('messageBodyEl') messageBodyEl?: ElementRef<HTMLElement>;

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
  readonly customEmoji = signal('');
  readonly confirmingDelete = signal(false);
  readonly selectedQuote = signal('');

  private wasSavingEdit = false;
  private hasHighlightMarks = false;

  readonly effectiveDeliveryState = computed<ChatMessageDeliveryState>(() => {
    const state = this.deliveryState();
    if (state !== 'sent') return state;
    return this.isPending() ? 'sending' : 'sent';
  });

  readonly isUnsent = computed(() => this.effectiveDeliveryState() !== 'sent');

  readonly purgeDaysRemaining = computed(() => daysUntilPurge(this.message().purgeAfterAt));

  constructor() {
    effect(() => {
      const saving = this.isSavingEdit();
      if (this.wasSavingEdit && !saving && this.isEditing()) {
        this.isEditing.set(false);
      }
      this.wasSavingEdit = saving;
    });

    // Apply or clear <mark class="chat-quote-highlight"> inside rendered Markdown body.
    // Fast-path: skip scheduling any microtask or DOM walk when no quote highlight is active.
    effect(() => {
      const quote = (this.highlightQuote() || '').trim();
      const bodyText = this.message().bodyText;
      void bodyText;
      if (!quote && !this.hasHighlightMarks) {
        return;
      }
      if (typeof queueMicrotask === 'function') {
        queueMicrotask(() => this.syncQuoteHighlight(quote));
      } else {
        setTimeout(() => this.syncQuoteHighlight(quote), 0);
      }
    });
  }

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

  readonly isEditClearedToEmpty = computed(
    () =>
      this.isEditing() &&
      this.editDraft().trim().length === 0 &&
      (this.message().attachments?.length ?? 0) === 0,
  );

  private formatReactorsTooltip(users: SchoolChatReactionUser[]): string {
    const names = users.map((u) => u.name || 'Member');
    if (names.length <= 4) return names.join(', ');
    return `${names.slice(0, 4).join(', ')} and ${names.length - 4} more`;
  }

  onToggleEmoji(emoji: string): void {
    const trimmed = (emoji || '').trim();
    if (!trimmed || trimmed.length > MAX_CUSTOM_EMOJI_LEN || this.isUnsent() || this.message().deleted) {
      return;
    }
    this.pickerOpen.set(false);
    this.customEmoji.set('');
    this.toggleReaction.emit({ messageId: this.message().docId, emoji: trimmed });
  }

  submitCustomEmoji(event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    const val = this.customEmoji().trim();
    if (!val || val.length > MAX_CUSTOM_EMOJI_LEN) return;
    this.onToggleEmoji(val);
  }

  togglePicker(): void {
    this.confirmingDelete.set(false);
    this.pickerOpen.update((v) => !v);
    if (!this.pickerOpen()) {
      this.customEmoji.set('');
    }
  }

  closePicker(): void {
    this.pickerOpen.set(false);
    this.customEmoji.set('');
  }

  onReplyClick(): void {
    if (this.isUnsent() || this.message().deleted || !this.canReply()) return;
    const quote = this.selectedQuote().trim();
    this.selectedQuote.set('');
    this.replyToMessage.emit({
      message: this.message(),
      ...(quote ? { quotedText: quote } : {}),
    });
  }

  onQuoteSelectionClick(): void {
    const quote = this.selectedQuote().trim();
    if (!quote || !this.canReply() || this.isUnsent() || this.message().deleted) return;
    this.selectedQuote.set('');
    if (typeof window !== 'undefined') {
      window.getSelection()?.removeAllRanges();
    }
    this.replyToMessage.emit({
      message: this.message(),
      quotedText: quote,
    });
  }

  onBodySelectionChange(): void {
    if (!this.canReply() || this.isUnsent() || this.message().deleted || this.isEditing()) {
      this.selectedQuote.set('');
      return;
    }
    const container = this.messageBodyEl?.nativeElement;
    if (!container || typeof window === 'undefined') {
      this.selectedQuote.set('');
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      this.selectedQuote.set('');
      return;
    }
    const range = sel.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) {
      this.selectedQuote.set('');
      return;
    }
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (text.length >= 2) {
      this.selectedQuote.set(text.slice(0, 400));
    } else {
      this.selectedQuote.set('');
    }
  }

  onJumpToReply(): void {
    const rep = this.message().replyTo;
    if (!rep?.messageId) return;
    this.jumpToMessage.emit({
      messageId: rep.messageId,
      quotedText: rep.quotedText,
    });
  }

  startEdit(): void {
    if (!this.canEdit() || this.message().deleted) return;
    this.pickerOpen.set(false);
    this.confirmingDelete.set(false);
    this.selectedQuote.set('');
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

  deleteFromEmptyEdit(): void {
    this.isEditing.set(false);
    this.confirmingDelete.set(true);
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

  onRestoreClick(): void {
    if (!this.canRestore() || this.isRestoring()) return;
    this.restoreMessage.emit(this.message().docId);
  }

  onRetrySendClick(): void {
    const id = this.message().clientMessageId || this.message().docId;
    if (id) this.retrySend.emit(id);
  }

  onDiscardPendingClick(): void {
    const id = this.message().clientMessageId || this.message().docId;
    if (id) this.discardPending.emit(id);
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

  private syncQuoteHighlight(quote: string): void {
    const container = this.messageBodyEl?.nativeElement;
    if (!container || typeof document === 'undefined') return;

    // 1. Unwrap any previous highlight marks
    if (this.hasHighlightMarks) {
      const existingMarks = container.querySelectorAll('mark.chat-quote-highlight');
      existingMarks.forEach((mark) => {
        const parent = mark.parentNode;
        if (!parent) return;
        while (mark.firstChild) {
          parent.insertBefore(mark.firstChild, mark);
        }
        parent.removeChild(mark);
      });
      container.normalize();
      this.hasHighlightMarks = false;
    }

    if (!quote) return;

    // 2. Build a flat text map across all text nodes (supports quotes crossing bold/italic spans)
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const segments: Array<{ node: Text; start: number; end: number }> = [];
    let fullText = '';
    let current = walker.nextNode();
    while (current) {
      const textNode = current as Text;
      const val = textNode.nodeValue || '';
      if (val.length > 0) {
        segments.push({ node: textNode, start: fullText.length, end: fullText.length + val.length });
        fullText += val;
      }
      current = walker.nextNode();
    }

    if (!fullText) return;
    const matchStart = fullText.toLowerCase().indexOf(quote.toLowerCase());
    if (matchStart < 0) return;
    const matchEnd = matchStart + quote.length;

    // 3. Wrap overlapping text node slices (reverse order keeps indices stable)
    let firstMark: HTMLElement | null = null;
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i];
      if (seg.end <= matchStart || seg.start >= matchEnd) continue;
      const localStart = Math.max(0, matchStart - seg.start);
      const localEnd = Math.min(seg.node.length, matchEnd - seg.start);
      if (localEnd <= localStart) continue;

      const targetNode = localStart > 0 ? seg.node.splitText(localStart) : seg.node;
      if (localEnd - localStart < targetNode.length) {
        targetNode.splitText(localEnd - localStart);
      }
      const mark = document.createElement('mark');
      mark.className = 'chat-quote-highlight';
      targetNode.parentNode?.insertBefore(mark, targetNode);
      mark.appendChild(targetNode);
      firstMark = mark;
    }

    if (firstMark) {
      this.hasHighlightMarks = true;
      if (typeof firstMark.scrollIntoView === 'function') {
        try {
          firstMark.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } catch {
          // Ignore in jsdom
        }
      }
    }
  }
}
