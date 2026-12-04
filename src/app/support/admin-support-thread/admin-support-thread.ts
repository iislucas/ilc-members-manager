import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Unsubscribe } from 'firebase/firestore';
import { SupportAdminOption, SupportService } from '../support.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { DataManagerService } from '../../data-manager.service';
import { RoutingService } from '../../routing.service';
import { AppPathPatterns, Views } from '../../app.config';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { MemberSelectorComponent } from '../../member-selector/member-selector';
import { MarkdownEditor, MarkdownFeature } from '../../markdown-editor/markdown-editor';
import { MarkdownViewer } from '../../markdown-editor/markdown-viewer';
import { Member } from '../../../../functions/src/data-model/members';
import {
  SUPPORT_CATEGORY_LABELS,
  SupportAttachment,
  SupportChannel,
  SupportInternalNote,
  SupportInternalNoteKind,
  SupportMessage,
  SupportMessageAuthorRole,
  SupportStatusAction,
  SupportThread,
  SupportThreadStatus,
} from '../../../../functions/src/data-model/support';

export type SupportTimelineItem =
  | { kind: 'message'; createdAt: string; id: string; message: SupportMessage }
  | { kind: 'internal_note'; createdAt: string; id: string; note: SupportInternalNote };

@Component({
  selector: 'app-admin-support-thread',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    IconComponent,
    SpinnerComponent,
    MemberSelectorComponent,
    MarkdownEditor,
    MarkdownViewer,
  ],
  templateUrl: './admin-support-thread.html',
  styleUrl: './admin-support-thread.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AdminSupportThreadComponent {
  private supportService = inject(SupportService);
  private firebaseState = inject(FirebaseStateService);
  public dataManager = inject(DataManagerService);
  public routingService: RoutingService<AppPathPatterns> = inject(RoutingService);
  private destroyRef = inject(DestroyRef);

  readonly threadId = input.required<string>();
  readonly titleLoaded = output<string>();

  readonly Views = Views;
  readonly SupportThreadStatus = SupportThreadStatus;
  readonly SupportChannel = SupportChannel;
  readonly SupportMessageAuthorRole = SupportMessageAuthorRole;
  readonly SupportInternalNoteKind = SupportInternalNoteKind;
  readonly categoryLabels = SUPPORT_CATEGORY_LABELS;
  readonly editorFeatures: MarkdownFeature[] = [
    'bold',
    'italic',
    'heading',
    'bulletList',
    'orderedList',
    'indent',
    'link',
  ];

  readonly thread = signal<SupportThread | null>(null);
  readonly messages = signal<SupportMessage[]>([]);
  readonly internalNotes = signal<SupportInternalNote[]>([]);
  readonly admins = signal<SupportAdminOption[]>([]);
  readonly attachmentUrls = signal<Record<string, string>>({});

  readonly isLoading = signal(true);
  readonly isBusy = signal(false);
  readonly errorMessage = signal('');
  readonly statusMessage = signal('');

  // Composer state
  readonly composerMode = signal<'reply' | 'note'>('reply');
  readonly draftText = signal('');
  readonly draftResetKey = signal(0);
  readonly sendEmailCopy = signal(true);
  readonly pendingAttachments = signal<SupportAttachment[]>([]);
  readonly isUploading = signal(false);

  // Handoff state
  readonly showHandoffPanel = signal(false);
  readonly handoffTargetEmail = signal('');
  readonly handoffNote = signal('');

  // Link member state
  readonly linkMemberQuery = signal('');

  readonly currentAdminEmail = computed(() =>
    (this.firebaseState.user()?.firebaseUser.email || '').trim().toLowerCase(),
  );

  readonly linkedMember = computed<Member | null>(() => {
    const t = this.thread();
    if (!t?.memberDocId) return null;
    return this.dataManager.members.get(t.memberDocId) ?? null;
  });

  readonly otherAdmins = computed(() => {
    const t = this.thread();
    return this.admins().filter((a) => a.email !== t?.assigneeEmail);
  });

  readonly timeline = computed<SupportTimelineItem[]>(() => {
    const items: SupportTimelineItem[] = [
      ...this.messages().map((m) => ({
        kind: 'message' as const,
        createdAt: m.createdAt,
        id: `m_${m.docId}`,
        message: m,
      })),
      ...this.internalNotes().map((n) => ({
        kind: 'internal_note' as const,
        createdAt: n.createdAt,
        id: `n_${n.docId}`,
        note: n,
      })),
    ];
    return items.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  });

  private unsubs: Unsubscribe[] = [];

  constructor() {
    const adminsUnsub = this.supportService.watchAdminsDirectory((list) => {
      this.admins.set(list);
    });
    this.destroyRef.onDestroy(() => {
      adminsUnsub();
      this.clearThreadListeners();
    });

    effect(() => {
      const id = this.threadId();
      this.clearThreadListeners();
      if (!id) return;

      this.isLoading.set(true);
      this.errorMessage.set('');
      this.statusMessage.set('');
      this.showHandoffPanel.set(false);

      this.unsubs.push(
        this.supportService.watchThread(
          id,
          (t) => {
            this.thread.set(t);
            this.isLoading.set(false);
            if (t?.subject) {
              this.titleLoaded.emit(t.subject);
            }
            if (t?.unreadByAdmin) {
              this.supportService.markRead({ threadId: id }).catch(() => {});
            }
          },
          (err) => {
            this.errorMessage.set(`Failed to load conversation: ${err.message}`);
            this.isLoading.set(false);
          },
        ),
        this.supportService.watchMessages(id, (msgs) => {
          this.messages.set(msgs);
          this.resolveAttachmentUrls(msgs);
        }),
        this.supportService.watchInternalNotes(id, (notes) => {
          this.internalNotes.set(notes);
        }),
      );
    });
  }

  private clearThreadListeners(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
  }

  private async resolveAttachmentUrls(msgs: SupportMessage[]): Promise<void> {
    const current = this.attachmentUrls();
    const toFetch: SupportAttachment[] = [];
    for (const m of msgs) {
      for (const att of m.attachments || []) {
        if (att.storagePath && !current[att.storagePath]) {
          toFetch.push(att);
        }
      }
    }
    if (toFetch.length === 0) return;

    const updates: Record<string, string> = {};
    await Promise.all(
      toFetch.map(async (att) => {
        try {
          updates[att.storagePath] = await this.supportService.getAttachmentDownloadUrl(
            att.storagePath,
          );
        } catch {
          // Ignore individual download URL failures
        }
      }),
    );
    if (Object.keys(updates).length > 0) {
      this.attachmentUrls.update((prev) => ({ ...prev, ...updates }));
    }
  }

  backHref(): string {
    return this.routingService.hrefForView(Views.AdminSupportInbox);
  }

  memberProfileHref(m: Member): string {
    return this.routingService.hrefForView(Views.ManageMemberView, {
      memberId: m.memberId || m.docId,
    });
  }

  memberOrdersHref(email: string): string {
    return this.routingService.hrefForView(Views.ManageOrders, { q: email });
  }

  memberGradingsHref(memberDocId: string): string {
    return this.routingService.hrefForView(Views.ManageGradings, {
      studentMemberDocId: memberDocId,
    });
  }

  manageVodHref(): string {
    return this.routingService.hrefForView(Views.ManageVod);
  }

  isImageAttachment(att: SupportAttachment): boolean {
    return (att.contentType || '').startsWith('image/');
  }

  async acceptThread(force = false): Promise<void> {
    const t = this.thread();
    if (!t) return;
    this.isBusy.set(true);
    this.errorMessage.set('');
    this.statusMessage.set('');
    try {
      const res = await this.supportService.claimThread({ threadId: t.docId, force });
      this.statusMessage.set(`Accepted — assigned to ${res.assigneeName}.`);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to accept conversation.');
    } finally {
      this.isBusy.set(false);
    }
  }

  toggleHandoffPanel(): void {
    const next = !this.showHandoffPanel();
    this.showHandoffPanel.set(next);
    if (next && !this.handoffTargetEmail() && this.otherAdmins().length > 0) {
      this.handoffTargetEmail.set(this.otherAdmins()[0].email);
    }
  }

  async submitHandoff(): Promise<void> {
    const t = this.thread();
    const targetEmail = this.handoffTargetEmail().trim();
    if (!t || !targetEmail) return;
    this.isBusy.set(true);
    this.errorMessage.set('');
    this.statusMessage.set('');
    try {
      const res = await this.supportService.handoffThread({
        threadId: t.docId,
        targetAdminEmail: targetEmail,
        note: this.handoffNote().trim() || undefined,
      });
      this.statusMessage.set(`Handed off to ${res.assigneeName}.`);
      this.handoffNote.set('');
      this.showHandoffPanel.set(false);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Handoff failed.');
    } finally {
      this.isBusy.set(false);
    }
  }

  async runStatusAction(action: SupportStatusAction): Promise<void> {
    const t = this.thread();
    if (!t) return;
    this.isBusy.set(true);
    this.errorMessage.set('');
    this.statusMessage.set('');
    try {
      await this.supportService.updateStatus({ threadId: t.docId, action });
      const labels: Record<SupportStatusAction, string> = {
        complete: 'Marked conversation as complete.',
        reopen: 'Reopened conversation.',
        release: 'Released back to the unassigned queue.',
        archive: 'Archived conversation.',
      };
      this.statusMessage.set(labels[action]);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to update status.');
    } finally {
      this.isBusy.set(false);
    }
  }

  async onFileSelected(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const files = Array.from(inputEl.files || []);
    inputEl.value = '';
    const t = this.thread();
    if (!t || files.length === 0) return;

    this.isUploading.set(true);
    this.errorMessage.set('');
    try {
      const uploaded: SupportAttachment[] = [];
      for (const file of files) {
        uploaded.push(await this.supportService.uploadAttachment(file, { threadId: t.docId }));
      }
      this.pendingAttachments.update((prev) => [...prev, ...uploaded]);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Attachment upload failed.');
    } finally {
      this.isUploading.set(false);
    }
  }

  removePendingAttachment(id: string): void {
    this.pendingAttachments.update((prev) => prev.filter((a) => a.id !== id));
  }

  async submitComposer(): Promise<void> {
    const t = this.thread();
    const text = this.draftText().trim();
    if (!t || !text) return;

    this.isBusy.set(true);
    this.errorMessage.set('');
    this.statusMessage.set('');
    try {
      if (this.composerMode() === 'note') {
        await this.supportService.addInternalNote({
          threadId: t.docId,
          bodyText: text,
        });
        this.statusMessage.set('Internal admin note added.');
      } else {
        const res = await this.supportService.replyToThread({
          threadId: t.docId,
          bodyText: text,
          attachments: this.pendingAttachments(),
          sendEmail: this.sendEmailCopy(),
        });
        this.pendingAttachments.set([]);
        this.statusMessage.set(
          res.mailQueueDocId
            ? 'Reply sent to portal chat and queued for email delivery.'
            : 'Reply posted to portal chat.',
        );
      }
      this.draftText.set('');
      this.draftResetKey.update((k) => k + 1);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to send message.');
    } finally {
      this.isBusy.set(false);
    }
  }

  async onLinkMemberSelected(member: Member | null): Promise<void> {
    const t = this.thread();
    if (!t || !member) return;
    this.isBusy.set(true);
    this.errorMessage.set('');
    try {
      await this.supportService.linkMember({
        threadId: t.docId,
        memberDocId: member.docId,
      });
      this.linkMemberQuery.set('');
      this.statusMessage.set(`Linked thread to ${member.name || member.memberId}.`);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to link member.');
    } finally {
      this.isBusy.set(false);
    }
  }

  async unlinkMember(): Promise<void> {
    const t = this.thread();
    if (!t) return;
    this.isBusy.set(true);
    this.errorMessage.set('');
    try {
      await this.supportService.linkMember({ threadId: t.docId, memberDocId: '' });
      this.statusMessage.set('Unlinked member profile.');
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to unlink member.');
    } finally {
      this.isBusy.set(false);
    }
  }
}
