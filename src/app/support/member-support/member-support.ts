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
import { environment } from '../../../environments/environment';
import { SupportService } from '../support.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { FeatureFlagsService } from '../../feature-flags.service';
import { RoutingService } from '../../routing.service';
import { AppPathPatterns, Views } from '../../app.config';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { ActivityBarComponent } from '../../activity-bar/activity-bar.component';
import { MarkdownEditor, MarkdownFeature } from '../../markdown-editor/markdown-editor';
import {
  ChatComposerAttachmentChip,
  ChatComposerComponent,
} from '../../chat-shared/chat-composer/chat-composer';
import { PasswordSetupComponent } from '../../inline-auth/password-setup.component';
import {
  SupportMessageAttachmentEvent,
  SupportMessageCardComponent,
  SupportMessageEditSubmit,
} from '../support-message-card/support-message-card';
import { SupportAttachmentPreviewComponent } from '../support-attachment-preview/support-attachment-preview';
import {
  createClientMessageId,
  DisplayedSupportMessage,
  formatAttachmentSize,
  formatEarlierMessagesToggleLabel,
  mergeDisplayedMessages,
  PendingSupportMessage,
  splitTimelineByLastExchanges,
} from '../support-message-utils';
import {
  SUPPORT_MESSAGE_SCHEMA_VERSION,
  SupportAttachment,
  SupportCategory,
  SupportChannel,
  SupportMessage,
  SupportMessageAuthorRole,
  SupportThread,
  SupportThreadStatus,
  getAdditionalParticipantEmails,
  getMemberDisplaySubject,
  getMemberReferenceSubject,
  getThreadParticipantEmails,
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
    ActivityBarComponent,
    MarkdownEditor,
    ChatComposerComponent,
    PasswordSetupComponent,
    SupportMessageCardComponent,
    SupportAttachmentPreviewComponent,
  ],
  templateUrl: './member-support.html',
  styleUrl: './member-support.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.is-thread-view]': '!!threadId()',
  },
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
  readonly memberDisplaySubject = getMemberDisplaySubject;
  readonly memberReferenceSubject = getMemberReferenceSubject;
  readonly threadParticipantEmails = getThreadParticipantEmails;
  readonly additionalParticipantEmails = getAdditionalParticipantEmails;
  readonly formatSize = formatAttachmentSize;
  readonly supportEmail = environment.adminEmail || 'support@iliqchuan.com';

  canEditMessage(thread: SupportThread, msg: SupportMessage): boolean {
    if (msg.authorRole === SupportMessageAuthorRole.Admin) return false;
    const myEmail = (this.user()?.firebaseUser.email || '').trim().toLowerCase();
    if (!myEmail) return false;
    return (
      (msg.authorEmail || '').trim().toLowerCase() === myEmail ||
      (thread.requesterEmail || '').trim().toLowerCase() === myEmail
    );
  }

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
  readonly pendingMessages = signal<PendingSupportMessage[]>([]);
  readonly messageDocMeta = signal<
    Record<string, { fromCache: boolean; hasPendingWrites: boolean }>
  >({});
  readonly isLoadingThread = signal(false);
  readonly isLoadingMessages = signal(false);
  readonly savingEditMessageId = signal<string | null>(null);
  readonly attachmentUrls = signal<Record<string, string>>({});
  readonly attachmentLoadErrors = signal<Record<string, boolean>>({});
  readonly previewedAttachment = signal<SupportAttachment | null>(null);

  // Member subject editing state
  readonly isEditingSubject = signal(false);
  readonly subjectDraft = signal('');
  readonly isSavingSubject = signal(false);

  readonly showEarlierMessages = signal(false);

  readonly displayedMessages = computed<DisplayedSupportMessage[]>(() =>
    mergeDisplayedMessages(this.messages(), this.pendingMessages(), this.messageDocMeta()),
  );

  readonly displayedMessagesSplit = computed(() =>
    splitTimelineByLastExchanges(this.displayedMessages(), (item) =>
      item.message.authorRole === SupportMessageAuthorRole.Admin ? 'admin' : 'requester',
    ),
  );

  readonly hiddenMessageCount = computed(() => this.displayedMessagesSplit().hiddenMessageCount);

  readonly visibleDisplayedMessages = computed<DisplayedSupportMessage[]>(() =>
    this.showEarlierMessages()
      ? this.displayedMessages()
      : this.displayedMessagesSplit().visibleItems,
  );

  readonly earlierMessagesToggleLabel = computed(() =>
    formatEarlierMessagesToggleLabel(this.showEarlierMessages(), this.hiddenMessageCount()),
  );

  toggleEarlierMessages(): void {
    this.showEarlierMessages.update((open) => !open);
  }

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

  readonly replyAttachmentChips = computed<ChatComposerAttachmentChip[]>(() => {
    const urls = this.attachmentUrls();
    return this.replyAttachments().map((a) => ({
      id: a.id,
      fileName: a.fileName,
      contentType: a.contentType,
      sizeBytes: a.sizeBytes,
      previewUrl: urls[a.storagePath],
    }));
  });

  readonly previewedAttachmentUrl = computed(() => {
    const att = this.previewedAttachment();
    if (!att) return '';
    return this.attachmentUrls()[att.storagePath] || '';
  });

  // UI feedback
  readonly isSubmitting = signal(false);
  readonly isUploading = signal(false);
  readonly errorMessage = signal('');
  readonly successMessage = signal('');

  readonly hasSendingMessages = computed(() =>
    this.pendingMessages().some((p) => p.state === 'sending'),
  );
  readonly isComposerWorking = computed(() => this.isUploading());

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
  private inFlightViewedIds = new Set<string>();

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
      this.inFlightViewedIds.clear();

      const u = this.user();
      const tid = this.threadId();
      if (!u || !tid) {
        this.activeThread.set(null);
        this.messages.set([]);
        this.pendingMessages.set([]);
        this.messageDocMeta.set({});
        this.isLoadingThread.set(false);
        this.isLoadingMessages.set(false);
        return;
      }

      this.isLoadingThread.set(true);
      this.isLoadingMessages.set(true);
      this.isEditingSubject.set(false);
      this.showEarlierMessages.set(false);
      this.pendingMessages.set([]);
      this.messageDocMeta.set({});
      this.attachmentLoadErrors.set({});
      this.previewedAttachment.set(null);
      this.errorMessage.set('');

      this.unsubThread = this.supportService.watchThread(
        tid,
        (t) => {
          this.activeThread.set(t);
          this.isLoadingThread.set(false);
          if (t) {
            this.titleLoaded.emit(getMemberDisplaySubject(t));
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
        (msgs, meta) => {
          this.messages.set(msgs);
          this.isLoadingMessages.set(false);
          if (meta?.docMeta) {
            this.messageDocMeta.set(meta.docMeta);
          }
          // Prune reconciled optimistic sends once confirmed by server snapshot
          const confirmedClientIds = new Set(
            msgs.map((m) => m.clientMessageId).filter((id): id is string => Boolean(id)),
          );
          if (confirmedClientIds.size > 0) {
            this.pendingMessages.update((prev) =>
              prev.filter(
                (p) => !p.message.clientMessageId || !confirmedClientIds.has(p.message.clientMessageId),
              ),
            );
          }
          this.resolveAttachmentUrls(msgs);
        },
        (err) => {
          this.errorMessage.set(`Could not load messages: ${err.message}`);
          this.isLoadingMessages.set(false);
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
    const errors = this.attachmentLoadErrors();
    const missing = msgs
      .flatMap((m) => m.attachments || [])
      .filter((a) => a.storagePath && !existing[a.storagePath] && !errors[a.storagePath]);
    if (missing.length === 0) return;

    const updates: Record<string, string> = {};
    const failed: Record<string, boolean> = {};
    await Promise.all(
      missing.map(async (att) => {
        try {
          updates[att.storagePath] = await this.supportService.getAttachmentDownloadUrl(
            att.storagePath,
          );
        } catch {
          failed[att.storagePath] = true;
        }
      }),
    );
    if (Object.keys(updates).length > 0) {
      this.attachmentUrls.update((prev) => ({ ...prev, ...updates }));
    }
    if (Object.keys(failed).length > 0) {
      this.attachmentLoadErrors.update((prev) => ({ ...prev, ...failed }));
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
      const newUrls: Record<string, string> = {};
      for (const file of files) {
        const att = await this.supportService.uploadAttachment(file, { pendingOwnerEmail: email });
        uploaded.push(att);
        const cached = this.supportService.getCachedAttachmentUrl(att.storagePath);
        if (cached) {
          newUrls[att.storagePath] = cached;
        }
      }
      if (Object.keys(newUrls).length > 0) {
        this.attachmentUrls.update((prev) => ({ ...prev, ...newUrls }));
      }
      this.newAttachments.update((prev) => [...prev, ...uploaded]);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Attachment upload failed.');
    } finally {
      this.isUploading.set(false);
    }
  }

  removeNewAttachment(id: string): void {
    const removed = this.newAttachments().find((a) => a.id === id);
    this.newAttachments.update((prev) => prev.filter((a) => a.id !== id));
    if (removed) {
      if (this.previewedAttachment()?.id === removed.id) {
        this.previewedAttachment.set(null);
      }
      void this.supportService.deleteStorageFile(removed.storagePath);
    }
  }

  async onReplyFileSelected(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const files = Array.from(inputEl.files || []);
    inputEl.value = '';
    await this.uploadReplyFiles(files);
  }

  async onReplyFilesSelected(fileList: FileList): Promise<void> {
    await this.uploadReplyFiles(Array.from(fileList));
  }

  private async uploadReplyFiles(files: File[]): Promise<void> {
    const id = this.activeThread()?.docId;
    if (!id || files.length === 0) return;

    // Upload member pending reply files to their own pending folder so they can
    // cleanly delete them from Storage if removed before sending (storage.rules allows
    // pending owner delete, and replyToSupportThreadCore accepts pendingOwnerEmail paths).
    const email = (this.user()?.firebaseUser.email || '').trim().toLowerCase();
    const target = email ? { pendingOwnerEmail: email } : { threadId: id };

    this.isUploading.set(true);
    this.errorMessage.set('');
    try {
      const uploaded: SupportAttachment[] = [];
      const newUrls: Record<string, string> = {};
      for (const file of files) {
        const att = await this.supportService.uploadAttachment(file, target);
        uploaded.push(att);
        const cached = this.supportService.getCachedAttachmentUrl(att.storagePath);
        if (cached) {
          newUrls[att.storagePath] = cached;
        }
      }
      if (Object.keys(newUrls).length > 0) {
        this.attachmentUrls.update((prev) => ({ ...prev, ...newUrls }));
      }
      this.replyAttachments.update((prev) => [...prev, ...uploaded]);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Attachment upload failed.');
    } finally {
      this.isUploading.set(false);
    }
  }

  removeReplyAttachment(id: string): void {
    const removed = this.replyAttachments().find((a) => a.id === id);
    this.replyAttachments.update((prev) => prev.filter((a) => a.id !== id));
    if (removed) {
      if (this.previewedAttachment()?.id === removed.id) {
        this.previewedAttachment.set(null);
      }
      void this.supportService.deleteStorageFile(removed.storagePath);
    }
  }

  openAttachmentPreview(ev: SupportMessageAttachmentEvent): void {
    this.previewedAttachment.set(ev.attachment);
  }

  openPendingReplyAttachmentPreview(chip: ChatComposerAttachmentChip): void {
    const att = this.replyAttachments().find((a) => a.id === chip.id);
    if (att) {
      this.previewedAttachment.set(att);
    }
  }

  openNewAttachmentPreview(att: SupportAttachment): void {
    this.previewedAttachment.set(att);
  }

  closeAttachmentPreview(): void {
    this.previewedAttachment.set(null);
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

    const u = this.user();
    const attachments = [...this.replyAttachments()];
    const clientMessageId = createClientMessageId();
    const authorEmail = (u?.firebaseUser.email || t.requesterEmail || '').trim().toLowerCase();
    const authorName = u?.member?.name?.trim() || t.requesterName || authorEmail || 'You';
    const optimisticMsg: SupportMessage = {
      docId: `pending_${clientMessageId}`,
      threadId: t.docId,
      schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
      clientMessageId,
      authorRole: SupportMessageAuthorRole.Member,
      authorEmail,
      authorName,
      channel: SupportChannel.InApp,
      bodyText,
      attachments,
      createdAt: new Date().toISOString(),
      editHistory: [],
    };

    // Show immediately on client as "Sending" and clear composer
    this.pendingMessages.update((prev) => [
      ...prev,
      { message: optimisticMsg, state: 'sending', attachments },
    ]);
    this.replyText.set('');
    this.replyResetKey.update((k) => k + 1);
    this.replyAttachments.set([]);
    this.errorMessage.set('');

    await this.dispatchPendingReply(t.docId, clientMessageId, bodyText, attachments);
  }

  async retryPendingMessage(msg: SupportMessage): Promise<void> {
    const t = this.activeThread();
    const clientMessageId = msg.clientMessageId;
    if (!t || !clientMessageId) return;
    const entry = this.pendingMessages().find((p) => p.message.clientMessageId === clientMessageId);
    if (!entry) return;

    this.pendingMessages.update((prev) =>
      prev.map((p) =>
        p.message.clientMessageId === clientMessageId ? { ...p, state: 'sending' as const } : p,
      ),
    );
    this.errorMessage.set('');
    await this.dispatchPendingReply(t.docId, clientMessageId, entry.message.bodyText, entry.attachments);
  }

  discardPendingMessage(msg: SupportMessage): void {
    const clientMessageId = msg.clientMessageId;
    if (!clientMessageId) return;
    this.pendingMessages.update((prev) =>
      prev.filter((p) => p.message.clientMessageId !== clientMessageId),
    );
  }

  private async dispatchPendingReply(
    threadId: string,
    clientMessageId: string,
    bodyText: string,
    attachments: SupportAttachment[],
  ): Promise<void> {
    try {
      await this.supportService.replyToThread({
        threadId,
        bodyText,
        attachments,
        asRole: 'member',
        clientMessageId,
      });
      // Remove once server acknowledges (snapshot listener will also prune by clientMessageId)
      this.pendingMessages.update((prev) =>
        prev.filter((p) => p.message.clientMessageId !== clientMessageId),
      );
    } catch (err: unknown) {
      this.pendingMessages.update((prev) =>
        prev.map((p) =>
          p.message.clientMessageId === clientMessageId ? { ...p, state: 'failed' as const } : p,
        ),
      );
      this.errorMessage.set(err instanceof Error ? err.message : 'Could not send reply.');
    }
  }

  async onSaveMessageEdit(ev: SupportMessageEditSubmit): Promise<void> {
    const t = this.activeThread();
    if (!t) return;
    this.savingEditMessageId.set(ev.messageId);
    this.errorMessage.set('');
    try {
      await this.supportService.editMessage({
        threadId: t.docId,
        messageId: ev.messageId,
        bodyText: ev.bodyText,
        asRole: 'member',
      });
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Could not update message.');
    } finally {
      this.savingEditMessageId.set(null);
    }
  }

  onMessageViewed(messageId: string): void {
    const t = this.activeThread();
    if (!t || !messageId || this.inFlightViewedIds.has(messageId)) return;
    this.inFlightViewedIds.add(messageId);
    this.supportService
      .markMessagesViewed({
        threadId: t.docId,
        messageIds: [messageId],
        asRole: 'member',
      })
      .catch(() => {
        this.inFlightViewedIds.delete(messageId);
      });
  }

  startEditSubject(): void {
    const t = this.activeThread();
    if (!t) return;
    this.subjectDraft.set(getMemberDisplaySubject(t));
    this.isEditingSubject.set(true);
  }

  cancelEditSubject(): void {
    this.isEditingSubject.set(false);
  }

  async saveSubject(): Promise<void> {
    const t = this.activeThread();
    const nextSubject = this.subjectDraft().trim();
    if (!t || nextSubject.length < 2) return;
    this.isSavingSubject.set(true);
    this.errorMessage.set('');
    try {
      await this.supportService.updateSubject({
        threadId: t.docId,
        subject: nextSubject,
        asRole: 'member',
      });
      this.isEditingSubject.set(false);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Could not update subject.');
    } finally {
      this.isSavingSubject.set(false);
    }
  }
}
