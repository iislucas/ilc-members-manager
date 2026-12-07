import {
  ChangeDetectionStrategy,
  Component,
  ViewChild,
  input,
  output,
} from '@angular/core';
import { IconComponent } from '../../icons/icon.component';
import { ActivityBarComponent } from '../../activity-bar/activity-bar.component';
import { MarkdownEditor, MarkdownFeature } from '../../markdown-editor/markdown-editor';

export interface ChatComposerAttachmentChip {
  id: string;
  fileName: string;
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
 * Wraps `<app-markdown-editor [compactChat]="true">` so the input starts at
 * 1-line height, expands smoothly up to 4 lines max, and keeps formatting
 * controls collapsed behind a top-right fold/unfold toggle.
 */
@Component({
  selector: 'app-chat-composer',
  imports: [IconComponent, ActivityBarComponent, MarkdownEditor],
  templateUrl: './chat-composer.html',
  styleUrl: './chat-composer.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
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
  readonly clearReplyTo = output<void>();

  @ViewChild(MarkdownEditor) editorRef?: MarkdownEditor;

  focus() {
    this.editorRef?.focus();
  }

  onFileInputChange(event: Event) {
    const inputEl = event.target as HTMLInputElement | null;
    if (inputEl?.files && inputEl.files.length > 0) {
      this.filesSelected.emit(inputEl.files);
      inputEl.value = '';
    }
  }
}
