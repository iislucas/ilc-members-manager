import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { IconComponent } from '../../icons/icon.component';
import { ActivityBarComponent } from '../../activity-bar/activity-bar.component';
import { MarkdownEditor, MarkdownFeature } from '../../markdown-editor/markdown-editor';

export interface ChatComposerAttachmentChip {
  id: string;
  fileName: string;
  contentType?: string;
  sizeBytes?: number;
  previewUrl?: string;
}

export interface ChatComposerReplyPreview {
  authorName: string;
  snippet: string;
  quotedText?: string;
}

/**
 * Shared pinned-bottom chat composer used across School Chat and Support Chat
 * (both Member Support and Admin Support Thread).
 *
 * Wraps `<app-markdown-editor [compactChat]="true" [hideInlineFormatToggle]="true">`
 * so the input starts at the exact same 1-line height as the Send button, expands
 * smoothly up to 4 lines max, and keeps attachment upload + text formatting toggle
 * inside a vertical-dots menu between the input and Send button.
 */
@Component({
  selector: 'app-chat-composer',
  imports: [IconComponent, ActivityBarComponent, MarkdownEditor],
  templateUrl: './chat-composer.html',
  styleUrl: './chat-composer.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:click)': 'onDocumentClick($event)',
    '(document:keydown.escape)': 'closeMoreMenu()',
  },
})
export class ChatComposerComponent {
  readonly resetKey = input<number>(0);
  readonly initialValue = input<string>('');
  readonly enabledFeatures = input<MarkdownFeature[] | null>(null);
  readonly placeholder = input<string>('Write a message...');
  readonly sendLabel = input<string>('Send');
  readonly sendButtonClass = input<string>('primary-button');
  readonly sendDisabled = input<boolean>(false);
  readonly isWorking = input<boolean>(false);
  readonly workingLabel = input<string>('Sending...');
  readonly isUploading = input<boolean>(false);
  readonly showAttachments = input<boolean>(true);
  readonly attachmentAccept = input<string>('image/png,image/jpeg,image/webp,image/gif');
  readonly attachmentTitle = input<string>('Attach image');
  readonly attachments = input<readonly ChatComposerAttachmentChip[]>([]);
  readonly replyTo = input<ChatComposerReplyPreview | null>(null);
  readonly accentVariant = input<'default' | 'note'>('default');

  readonly draftChange = output<string>();
  readonly sendSubmit = output<void>();
  readonly filesSelected = output<FileList>();
  readonly removeAttachment = output<string>();
  readonly previewAttachment = output<ChatComposerAttachmentChip>();
  readonly clearReplyTo = output<void>();

  readonly editorRef = viewChild(MarkdownEditor);
  readonly fileInputRef = viewChild<ElementRef<HTMLInputElement>>('fileInput');
  readonly moreMenuWrapRef = viewChild<ElementRef<HTMLElement>>('moreMenuWrap');

  readonly moreMenuOpen = signal<boolean>(false);
  readonly isFormattingOpen = computed<boolean>(() => {
    const ed = this.editorRef();
    return Boolean(ed && (ed.menuOpen() || ed.isRawMode()));
  });

  private lastHandledResetKey: number | null = null;

  constructor() {
    effect(() => {
      const key = this.resetKey();
      const ed = this.editorRef();
      if (!ed) return;
      if (this.lastHandledResetKey === null) {
        this.lastHandledResetKey = key;
        return;
      }
      if (key !== this.lastHandledResetKey) {
        this.lastHandledResetKey = key;
        untracked(() => ed.resetContent(this.initialValue()));
      }
    });
  }

  focus() {
    this.editorRef()?.focus();
  }

  toggleMoreMenu(event: Event) {
    event.stopPropagation();
    this.moreMenuOpen.update((open) => !open);
  }

  closeMoreMenu() {
    if (this.moreMenuOpen()) {
      this.moreMenuOpen.set(false);
    }
  }

  onDocumentClick(event: Event) {
    if (!this.moreMenuOpen()) return;
    const wrap = this.moreMenuWrapRef()?.nativeElement;
    const target = event.target as Node | null;
    if (wrap && target && wrap.contains(target)) return;
    this.moreMenuOpen.set(false);
  }

  triggerFilePicker() {
    this.moreMenuOpen.set(false);
    if (this.isUploading()) return;
    this.fileInputRef()?.nativeElement.click();
  }

  toggleFormattingToolbar() {
    this.moreMenuOpen.set(false);
    const ed = this.editorRef();
    if (!ed) return;
    if (ed.isRawMode()) {
      ed.toggleRawMode();
      if (ed.menuOpen()) {
        ed.toggleMenu();
      }
    } else {
      ed.toggleMenu();
    }
  }

  isImageChip(att: ChatComposerAttachmentChip): boolean {
    return (att.contentType || '').toLowerCase().startsWith('image/');
  }

  attachmentTooltip(att: ChatComposerAttachmentChip): string {
    const size = this.formatSize(att.sizeBytes);
    return size ? `${att.fileName} (${size})` : att.fileName;
  }

  formatSize(bytes?: number): string {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
  }

  onFileInputChange(event: Event) {
    const inputEl = event.target as HTMLInputElement | null;
    if (inputEl?.files && inputEl.files.length > 0) {
      this.filesSelected.emit(inputEl.files);
      inputEl.value = '';
    }
  }
}
