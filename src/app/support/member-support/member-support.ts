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
import { SupportService } from '../support.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { FeatureFlagsService } from '../../feature-flags.service';
import { RoutingService } from '../../routing.service';
import { AppPathPatterns, Views } from '../../app.config';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { MarkdownEditor, MarkdownFeature } from '../../markdown-editor/markdown-editor';
import { MarkdownViewer } from '../../markdown-editor/markdown-viewer';
import { PasswordSetupComponent } from '../../inline-auth/password-setup.component';
import {
  SupportAttachment,
  SupportCategory,
  SupportMessage,
  SupportMessageAuthorRole,
  SupportThread,
  SupportThreadStatus,
} from '../../../../functions/src/data-model/support';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export type MemberSupportTab = 'new' | 'past';

@Component({
  selector: 'app-member-support',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    IconComponent,
    SpinnerComponent,
    MarkdownEditor,
    MarkdownViewer,
    PasswordSetupComponent,
  ],
  templateUrl: './member-support.html',
  styleUrl: './member-support.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MemberSupportComponent {
  private supportService = inject(SupportService);
  public firebaseState = inject(FirebaseStateService);
  public featureFlags = inject(FeatureFlagsService);
  public routingService: RoutingService<AppPathPatterns> = inject(RoutingService);
  private destroyRef = inject(DestroyRef);

  // Optional: when provided, renders the single conversation view; otherwise tabbed list/new form
  readonly threadId = input<string>('');
  readonly titleLoaded = output<string>();

  readonly Views = Views;
  readonly SupportThreadStatus = SupportThreadStatus;
  readonly SupportMessageAuthorRole = SupportMessageAuthorRole;

  // Standard rich-text subset for support messages (file attachments use the
  // dedicated Storage uploader below the editor).
  readonly editorFeatures: MarkdownFeature[] = [
    'bold',
    'italic',
    'heading',
    'bulletList',
    'orderedList',
    'indent',
    'link',
  ];

  readonly user = this.firebaseState.user;
  readonly isSignedIn = computed(() => Boolean(this.user()));

  // List & top-level tab state ('new' = New Request, 'past' = Past Requests)
  readonly threads = signal<SupportThread[]>([]);
  readonly isLoadingList = signal(false);
  readonly activeTab = signal<MemberSupportTab>('new');
  readonly hasUnreadThreads = computed(() => this.threads().some((t) => t.unreadByMember));

  // Single thread state
  readonly activeThread = signal<SupportThread | null>(null);
  readonly messages = signal<SupportMessage[]>([]);
  readonly isLoadingThread = signal(false);
  readonly attachmentUrls = signal<Record<string, string>>({});

  // New message / Guest contact form state
  readonly guestName = signal('');
  readonly guestEmail = signal('');
  readonly guestWebsite = signal(''); // Honeypot
  readonly newSubject = signal('');
  readonly newBody = signal('');
  readonly newBodyInitial = signal('');
  readonly newBodyResetKey = signal(0);
  readonly newAttachments = signal<SupportAttachment[]>([]);
  readonly guestSubmittedEmail = signal('');

  // Reply state
  readonly replyText = signal('');
  readonly replyResetKey = signal(0);
  readonly replyAttachments = signal<SupportAttachment[]>([]);

  // UI feedback
  readonly isSubmitting = signal(false);
  readonly isUploading = signal(false);
  readonly errorMessage = signal('');
  readonly successMessage = signal('');

  readonly guestEmailValid = computed(() => EMAIL_RE.test(this.guestEmail().trim()));
  readonly canSubmitGuest = computed(
    () =>
      !this.isSubmitting() &&
      this.guestName().trim().length >= 1 &&
      this.guestEmailValid() &&
      this.newSubject().trim().length >= 2 &&
      this.newBody().trim().length >= 1,
  );
  readonly canSubmitMemberNew = computed(
    () =>
      !this.isSubmitting() &&
      !this.isUploading() &&
      this.newSubject().trim().length >= 2 &&
      this.newBody().trim().length >= 1,
  );

  private unsubList: Unsubscribe | null = null;
  private unsubThread: Unsubscribe | null = null;
  private unsubMessages: Unsubscribe | null = null;
  private lastPrefillKey = '';

  constructor() {
    // Sync active tab and pre-fill "New Request" when navigated via URL params
    // (e.g., `?tab=past`, `?tab=new`, or footer's `?new=1&page=...&subject=...`).
    effect(() => {
      const params = this.routingService.signals?.[Views.MySupport]?.urlParams;
      if (!params) return;
      const tabParam = (params.tab?.() || '').trim().toLowerCase();
      const openNew = params.new?.() || '';
      const page = (params.page?.() || '').trim();
      const subject = (params.subject?.() || '').trim();

      if (tabParam === 'past' && !openNew && !page && !subject) {
        this.activeTab.set('past');
        return;
      }
      if (tabParam === 'new' || openNew || page || subject) {
        this.activeTab.set('new');
      }

      if (!openNew && !page && !subject) return;

      const key = `${openNew}|${page}|${subject}`;
      if (key === this.lastPrefillKey) return;
      this.lastPrefillKey = key;

      if (subject) {
        this.newSubject.set(subject);
      }
      if (page) {
        const prefill = `**Page:** ${page}\n\n`;
        this.newBodyInitial.set(prefill);
        this.newBody.set(prefill);
        this.newBodyResetKey.update((k) => k + 1);
      }
    });

    // Watch signed-in member's own threads
    effect(() => {
      this.unsubList?.();
      this.unsubList = null;

      const u = this.user();
      const tid = this.threadId();
      if (!u || tid) {
        this.isLoadingList.set(false);
        return;
      }

      const email = (u.firebaseUser.email || '').trim().toLowerCase();
      const memberDocId = u.member?.docId;
      this.isLoadingList.set(true);
      this.unsubList = this.supportService.watchMyThreads(
        email,
        memberDocId,
        (list) => {
          this.threads.set(list);
          this.isLoadingList.set(false);
        },
        (err) => {
          this.errorMessage.set(`Failed to load conversations: ${err.message}`);
          this.isLoadingList.set(false);
        },
      );
    });

    // Watch active thread & messages when viewing /support/:threadId
    effect(() => {
      this.unsubThread?.();
      this.unsubMessages?.();
      this.unsubThread = null;
      this.unsubMessages = null;

      const u = this.user();
      const tid = this.threadId();
      if (!u || !tid) {
        this.activeThread.set(null);
        this.messages.set([]);
        this.isLoadingThread.set(false);
        return;
      }

      this.isLoadingThread.set(true);
      this.errorMessage.set('');

      this.unsubThread = this.supportService.watchThread(
        tid,
        (t) => {
          this.activeThread.set(t);
          this.isLoadingThread.set(false);
          if (t) {
            this.titleLoaded.emit(t.subject);
            if (t.unreadByMember) {
              this.supportService.markRead({ threadId: t.docId, asRole: 'member' }).catch(() => {});
            }
          }
        },
        (err) => {
          this.errorMessage.set(`Could not open conversation: ${err.message}`);
          this.isLoadingThread.set(false);
        },
      );

      this.unsubMessages = this.supportService.watchMessages(
        tid,
        (msgs) => {
          this.messages.set(msgs);
          this.resolveAttachmentUrls(msgs);
        },
        (err) => {
          this.errorMessage.set(`Could not load messages: ${err.message}`);
        },
      );
    });

    this.destroyRef.onDestroy(() => {
      this.unsubList?.();
      this.unsubThread?.();
      this.unsubMessages?.();
    });
  }

  private async resolveAttachmentUrls(msgs: SupportMessage[]): Promise<void> {
    const existing = this.attachmentUrls();
    const missing = msgs
      .flatMap((m) => m.attachments || [])
      .filter((a) => a.storagePath && !existing[a.storagePath]);
    if (missing.length === 0) return;

    const updates: Record<string, string> = {};
    await Promise.all(
      missing.map(async (att) => {
        try {
          updates[att.storagePath] = await this.supportService.getAttachmentDownloadUrl(
            att.storagePath,
          );
        } catch {
          // Ignore individual download URL errors
        }
      }),
    );
    if (Object.keys(updates).length > 0) {
      this.attachmentUrls.update((prev) => ({ ...prev, ...updates }));
    }
  }

  loginHref(): string {
    return this.routingService.hrefForView(Views.Login, { returnUrl: '/support' });
  }

  listHref(): string {
    return this.routingService.hrefForView(Views.MySupport);
  }

  threadHref(threadId: string): string {
    return this.routingService.hrefForView(Views.MySupportThread, { threadId });
  }

  isImageAttachment(att: SupportAttachment): boolean {
    return (att.contentType || '').startsWith('image/');
  }

  memberStatusLabel(t: SupportThread): string {
    switch (t.status) {
      case SupportThreadStatus.Open:
        return 'Waiting for an admin';
      case SupportThreadStatus.Assigned:
        return t.assigneeName ? `In progress · ${t.assigneeName}` : 'In progress';
      case SupportThreadStatus.WaitingOnMember:
        return 'Waiting for your reply';
      case SupportThreadStatus.Completed:
        return 'Resolved';
      default:
        return 'Closed';
    }
  }

  lastUpdateAt(t: SupportThread): string {
    if (this.activeThread()?.docId === t.docId) {
      const msgs = this.messages();
      if (msgs.length > 0) {
        return msgs[msgs.length - 1].createdAt || t.lastMessageAt || t.createdAt;
      }
    }
    return t.lastMessageAt || t.createdAt;
  }

  /**
   * Returns the admin's display name when the most recent message was sent by an admin,
   * or null when the member sent the most recent message ("you replied").
   */
  lastReplyAuthorName(t: SupportThread): string | null {
    if (this.activeThread()?.docId === t.docId) {
      const msgs = this.messages();
      if (msgs.length > 0) {
        const last = msgs[msgs.length - 1];
        if (last.authorRole === SupportMessageAuthorRole.Admin) {
          return last.authorName || t.assigneeName || 'ILC Support';
        }
        return null;
      }
    }
    if (t.lastMessageRole === SupportMessageAuthorRole.Admin) {
      return t.assigneeName || 'ILC Support';
    }
    return null;
  }

  async onNewFileSelected(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const files = Array.from(inputEl.files || []);
    inputEl.value = '';
    const email = (this.user()?.firebaseUser.email || '').trim().toLowerCase();
    if (!email || files.length === 0) return;

    this.isUploading.set(true);
    this.errorMessage.set('');
    try {
      const uploaded: SupportAttachment[] = [];
      for (const file of files) {
        uploaded.push(
          await this.supportService.uploadAttachment(file, { pendingOwnerEmail: email }),
        );
      }
      this.newAttachments.update((prev) => [...prev, ...uploaded]);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Attachment upload failed.');
    } finally {
      this.isUploading.set(false);
    }
  }

  removeNewAttachment(id: string): void {
    this.newAttachments.update((prev) => prev.filter((a) => a.id !== id));
  }

  async onReplyFileSelected(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const files = Array.from(inputEl.files || []);
    inputEl.value = '';
    const id = this.activeThread()?.docId;
    if (!id || files.length === 0) return;

    this.isUploading.set(true);
    this.errorMessage.set('');
    try {
      const uploaded: SupportAttachment[] = [];
      for (const file of files) {
        uploaded.push(await this.supportService.uploadAttachment(file, { threadId: id }));
      }
      this.replyAttachments.update((prev) => [...prev, ...uploaded]);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Attachment upload failed.');
    } finally {
      this.isUploading.set(false);
    }
  }

  removeReplyAttachment(id: string): void {
    this.replyAttachments.update((prev) => prev.filter((a) => a.id !== id));
  }

  async submitGuestRequest(): Promise<void> {
    if (!this.canSubmitGuest()) return;
    this.isSubmitting.set(true);
    this.errorMessage.set('');
    this.successMessage.set('');
    try {
      const email = this.guestEmail().trim().toLowerCase();
      await this.supportService.createThread({
        guestName: this.guestName().trim(),
        guestEmail: email,
        website: this.guestWebsite(),
        category: SupportCategory.Other,
        subject: this.newSubject().trim(),
        bodyText: this.newBody().trim(),
      });
      this.guestSubmittedEmail.set(email);
      this.newSubject.set('');
      this.newBody.set('');
      this.newBodyInitial.set('');
      this.newBodyResetKey.update((k) => k + 1);
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Could not send message. Please try again.',
      );
    } finally {
      this.isSubmitting.set(false);
    }
  }

  async submitMemberNewThread(): Promise<void> {
    if (!this.canSubmitMemberNew()) return;
    this.isSubmitting.set(true);
    this.errorMessage.set('');
    this.successMessage.set('');
    try {
      const res = await this.supportService.createThread({
        category: SupportCategory.Other,
        subject: this.newSubject().trim(),
        bodyText: this.newBody().trim(),
        attachments: this.newAttachments(),
      });
      this.newSubject.set('');
      this.newBody.set('');
      this.newBodyInitial.set('');
      this.newBodyResetKey.update((k) => k + 1);
      this.newAttachments.set([]);
      this.routingService.navigateTo(`support/${res.threadId}`);
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Could not create conversation.',
      );
    } finally {
      this.isSubmitting.set(false);
    }
  }

  selectTab(tab: MemberSupportTab): void {
    this.activeTab.set(tab);
    const params = this.routingService.signals?.[Views.MySupport]?.urlParams;
    if (params) {
      params.tab?.set(tab);
      if (tab === 'past') {
        params.new?.set('');
        params.page?.set('');
        params.subject?.set('');
      }
    }
  }

  async submitReply(): Promise<void> {
    const t = this.activeThread();
    const bodyText = this.replyText().trim();
    if (!t || !bodyText) return;
    this.isSubmitting.set(true);
    this.errorMessage.set('');
    try {
      await this.supportService.replyToThread({
        threadId: t.docId,
        bodyText,
        attachments: this.replyAttachments(),
        asRole: 'member',
      });
      this.replyText.set('');
      this.replyResetKey.update((k) => k + 1);
      this.replyAttachments.set([]);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Could not send reply.');
    } finally {
      this.isSubmitting.set(false);
    }
  }
}
