import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { SupportService } from '../support.service';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { ActivityBarComponent } from '../../activity-bar/activity-bar.component';
import { MarkdownViewer } from '../../markdown-editor/markdown-viewer';

@Component({
  selector: 'app-support-ai-skill-modal',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    IconComponent,
    SpinnerComponent,
    ActivityBarComponent,
    MarkdownViewer,
  ],
  templateUrl: './support-ai-skill-modal.html',
  styleUrl: './support-ai-skill-modal.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'onEscape()',
  },
})
export class SupportAiSkillModalComponent {
  private supportService = inject(SupportService);

  readonly open = input<boolean>(false);
  readonly closed = output<void>();

  readonly isLoading = signal(false);
  readonly isSaving = signal(false);
  readonly errorMessage = signal('');
  readonly savedMessage = signal('');

  readonly baseSkillMarkdown = signal('');
  readonly additionalInstructions = signal('');
  readonly savedInstructions = signal('');
  readonly updatedAt = signal('');
  readonly updatedByName = signal('');
  readonly showBaseSkill = signal(false);

  readonly isDirty = computed(
    () => this.additionalInstructions().trim() !== this.savedInstructions().trim(),
  );

  constructor() {
    effect(() => {
      const isOpen = this.open();
      if (!isOpen) return;
      this.errorMessage.set('');
      this.savedMessage.set('');
      void this.loadSkill();
    });
  }

  async loadSkill(): Promise<void> {
    this.isLoading.set(true);
    this.errorMessage.set('');
    try {
      const res = await this.supportService.getAiSkill();
      this.baseSkillMarkdown.set(res.baseSkillMarkdown || '');
      const additional = res.additionalInstructions || '';
      this.additionalInstructions.set(additional);
      this.savedInstructions.set(additional);
      this.updatedAt.set(res.updatedAt || '');
      this.updatedByName.set(res.updatedByName || res.updatedByEmail || '');
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to load AI drafting guidelines.',
      );
    } finally {
      this.isLoading.set(false);
    }
  }

  async save(): Promise<void> {
    if (this.isSaving()) return;
    this.isSaving.set(true);
    this.errorMessage.set('');
    this.savedMessage.set('');
    try {
      const res = await this.supportService.saveAiSkill({
        additionalInstructions: this.additionalInstructions().trim(),
      });
      this.additionalInstructions.set(res.additionalInstructions);
      this.savedInstructions.set(res.additionalInstructions);
      this.updatedAt.set(res.updatedAt);
      this.updatedByName.set(res.updatedByName || res.updatedByEmail);
      this.savedMessage.set(
        'Saved! All future AI Drafts will immediately include these guidelines.',
      );
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to save AI drafting guidelines.',
      );
    } finally {
      this.isSaving.set(false);
    }
  }

  toggleBaseSkill(): void {
    this.showBaseSkill.update((v) => !v);
  }

  onEscape(): void {
    if (this.open() && !this.isSaving()) {
      this.closed.emit();
    }
  }

  onBackdropClick(event: MouseEvent): void {
    if (event.target === event.currentTarget && !this.isSaving()) {
      this.closed.emit();
    }
  }
}
