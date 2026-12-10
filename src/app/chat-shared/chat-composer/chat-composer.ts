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

/** Height threshold (px) above which a 1-line compact editor (~38px) is considered multiline. */
const MULTILINE_ENTER_HEIGHT_PX = 46;
/** Height threshold (px) at or below which the editor is back to a single line. */
const MULTILINE_EXIT_HEIGHT_PX = 44;

/**
 * Shared pinned-bottom chat composer used across School Chat and Support Chat
 * (both Member Support and Admin Support Thread).
 *
 * Wraps `<app-markdown-editor [compactChat]="true" [hideInlineFormatToggle]="true">`
 * so the input starts at the exact same 1-line height as the Send button, expands
 * smoothly up to half the screen height, and keeps attachment upload + text formatting
 * inside a subtle vertical-dots menu that sits beside Send on 1 line and stacks above
 * Send when the input spans multiple lines.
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
  readonly editorSlotRef = viewChild<ElementRef<HTMLElement>>('editorSlot');
  readonly fileInputRef = viewChild<ElementRef<HTMLInputElement>>('fileInput');
  readonly moreMenuWrapRef = viewChild<ElementRef<HTMLElement>>('moreMenuWrap');

  readonly moreMenuOpen = signal<boolean>(false);
  readonly isFormattingOpen = computed<boolean>(() => {
    const ed = this.editorRef();
    return Boolean(ed && (ed.menuOpen() || ed.isRawMode()));
  });
  readonly currentDraftText = signal<string>('');
  readonly isMultiline = signal<boolean>(false);
  readonly isStacked = computed<boolean>(() => this.isMultiline() || this.isFormattingOpen());

  private lastHandledResetKey: number | null = null;
  private lastObservedEditorHeight = 0;
  private stackedAtTextLength: number | null = null;

  constructor() {
    effect(() => {
      const key = this.resetKey();
      const ed = this.editorRef();
      if (!ed) return;
      if (this.lastHandledResetKey === null) {
        this.lastHandledResetKey = key;
        untracked(() => {
          const initial = this.initialValue();
          this.currentDraftText.set(initial);
          this.isMultiline.set(this.hasExplicitLineBreak(initial));
        });
        return;
      }
      if (key !== this.lastHandledResetKey) {
        this.lastHandledResetKey = key;
        untracked(() => {
          const initial = this.initialValue();
          ed.resetContent(initial);
          this.currentDraftText.set(initial);
          this.stackedAtTextLength = null;
          this.lastObservedEditorHeight = 0;
          this.isMultiline.set(this.hasExplicitLineBreak(initial));
        });
      }
    });

    effect((onCleanup) => {
      const slotEl = this.editorSlotRef()?.nativeElement;
      if (!slotEl || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver((entries) => {
        const entry = entries[entries.length - 1];
        const height = entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height ?? slotEl.offsetHeight;
        this.handleEditorSlotHeight(height);
      });
      observer.observe(slotEl);
      onCleanup(() => observer.disconnect());
    });
  }

  onDraftChange(value: string) {
    this.currentDraftText.set(value);
    this.reconcileMultilineState();
    this.draftChange.emit(value);
  }

  /**
   * Updates multiline layout state from the observed height of the editor slot,
   * using length-based hysteresis so widening the input after stacking does not
   * cause a borderline wrapped line to oscillate between 1 and 2 lines.
   */
  handleEditorSlotHeight(height: number) {
    if (!Number.isFinite(height) || height <= 0) return;
    // Ignore toolbar-inflated height while the formatting toolbar is open;
    // `isStacked()` already stacks the controls via `isFormattingOpen()`.
    if (this.isFormattingOpen()) return;
    this.lastObservedEditorHeight = height;
    if (height > MULTILINE_ENTER_HEIGHT_PX) {
      if (!this.isMultiline()) {
        this.stackedAtTextLength = this.currentDraftText().length;
      }
      this.isMultiline.set(true);
      return;
    }
    this.reconcileMultilineState();
  }

  private reconcileMultilineState() {
    const text = this.currentDraftText();
    if (this.hasExplicitLineBreak(text)) {
      this.isMultiline.set(true);
      return;
    }
    if (this.lastObservedEditorHeight > MULTILINE_ENTER_HEIGHT_PX) {
      if (!this.isMultiline()) {
        this.stackedAtTextLength = text.length;
      }
      this.isMultiline.set(true);
      return;
    }
    if (this.lastObservedEditorHeight <= MULTILINE_EXIT_HEIGHT_PX) {
      const canUnstack =
        text.length === 0 ||
        this.stackedAtTextLength === null ||
        text.length < this.stackedAtTextLength;
      if (canUnstack) {
        this.stackedAtTextLength = null;
        this.isMultiline.set(false);
      }
    }
  }

  private hasExplicitLineBreak(text: string): boolean {
    if (!text) return false;
    // Remark/Milkdown appends a single trailing newline to serialized blocks;
    // strip at most one trailing newline before checking for multi-line breaks.
    const withoutSingleTrailingNewline = text.replace(/\r?\n$/, '');
    return /\r|\n/.test(withoutSingleTrailingNewline);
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
