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
  viewChild,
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
import { ActivityBarComponent } from '../../activity-bar/activity-bar.component';
import { MemberSelectorComponent } from '../../member-selector/member-selector';
import { MarkdownFeature } from '../../markdown-editor/markdown-editor';
import { MarkdownViewer } from '../../markdown-editor/markdown-viewer';
import {
  ChatComposerAttachmentChip,
  ChatComposerComponent,
} from '../../chat-shared/chat-composer/chat-composer';
import {
  SupportMessageAttachmentEvent,
  SupportMessageCardComponent,
  SupportMessageEditSubmit,
} from '../support-message-card/support-message-card';
import { SupportAttachmentPreviewComponent } from '../support-attachment-preview/support-attachment-preview';
import { SupportMergeModalComponent } from '../support-merge-modal/support-merge-modal';
import { SupportSplitModalComponent } from '../support-split-modal/support-split-modal';
import { SupportAiSkillModalComponent } from '../support-ai-skill-modal/support-ai-skill-modal';
import { SupportEmailPreviewModalComponent } from '../support-email-preview-modal/support-email-preview-modal';
import {
  createClientMessageId,
  formatEarlierMessagesToggleLabel,
  mergeDisplayedMessages,
  PendingSupportMessage,
  splitTimelineByLastExchanges,
} from '../support-message-utils';
import { Member } from '../../../../functions/src/data-model/members';
import {
  MailSendingStatus,
  TransactionalEmailKey,
  resolveNotificationStatus,
} from '../../../../functions/src/data-model/mail';
import {
  AnalyzeSupportThreadResponse,
  MergeSupportThreadsResponse,
  MessageDeliveryState,
  SUPPORT_CATEGORY_LABELS,
  SUPPORT_MESSAGE_SCHEMA_VERSION,
  SplitSupportThreadResponse,
  SupportAttachment,
  SupportChannel,
  SupportEmailQuoteMode,
  SupportInternalNote,
  SupportInternalNoteKind,
  SupportMessage,
  SupportMessageAuthorRole,
  SupportReplyDraft,
  SupportStatusAction,
  SupportThread,
  SupportThreadStatus,
  getAdditionalParticipantEmails,
  getAdminDisplaySubject,
  getAdminReferenceSubject,
  getThreadParticipantEmails,
  hasThreadEmailMessages,
  hasThreadReplyableEmail,
  resolveThreadReplyByEmail,
  supportDaysUntilPurge,
} from '../../../../functions/src/data-model/support';
import {
  findLastRequesterMessage,
  getQuotableConversationMessages,
} from '../../../../functions/src/data-model/support-reply-email';

export type SupportTimelineItem =
  | {
      kind: 'message';
      createdAt: string;
      id: string;
      message: SupportMessage;
      deliveryState: MessageDeliveryState;
    }
  | { kind: 'internal_note'; createdAt: string; id: string; note: SupportInternalNote };

@Component({
  selector: 'app-admin-support-thread',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    IconComponent,
    SpinnerComponent,
    ActivityBarComponent,
    MemberSelectorComponent,
    MarkdownViewer,
    ChatComposerComponent,
    SupportMessageCardComponent,
    SupportAttachmentPreviewComponent,
    SupportMergeModalComponent,
    SupportSplitModalComponent,
    SupportAiSkillModalComponent,
    SupportEmailPreviewModalComponent,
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
  readonly MailSendingStatus = MailSendingStatus;
  readonly categoryLabels = SUPPORT_CATEGORY_LABELS;
  readonly adminDisplaySubject = getAdminDisplaySubject;
  readonly adminReferenceSubject = getAdminReferenceSubject;
  readonly daysUntilPurge = supportDaysUntilPurge;

  isDeletedStatus(status: SupportThreadStatus): boolean {
    return status === SupportThreadStatus.Deleted || status === SupportThreadStatus.Archived;
  }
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
  readonly pendingMessages = signal<PendingSupportMessage[]>([]);
  readonly messageDocMeta = signal<
    Record<string, { fromCache: boolean; hasPendingWrites: boolean }>
  >({});
  readonly internalNotes = signal<SupportInternalNote[]>([]);
  readonly admins = signal<SupportAdminOption[]>([]);
  readonly attachmentUrls = signal<Record<string, string>>({});
  readonly attachmentLoadErrors = signal<Record<string, boolean>>({});
  readonly previewedAttachment = signal<{
    attachment: SupportAttachment;
    messageId?: string;
  } | null>(null);
  readonly deletingAttachmentId = signal<string | null>(null);

  readonly isLoading = signal(true);
  readonly isLoadingMessages = signal(true);
  readonly isLoadingNotes = signal(true);
  readonly isToolbarActionBusy = signal(false);
  readonly isHandoffBusy = signal(false);
  readonly isMemberLinkBusy = signal(false);
  readonly isSavingNote = signal(false);
  readonly isBusy = computed(
    () =>
      this.isToolbarActionBusy() ||
      this.isHandoffBusy() ||
      this.isMemberLinkBusy() ||
      this.isSavingNote(),
  );
  readonly savingEditMessageId = signal<string | null>(null);
  readonly errorMessage = signal('');

  // Admin subject editing state
  readonly isEditingSubject = signal(false);
  readonly subjectDraft = signal('');
  readonly isSavingSubject = signal(false);

  // Persistent admin-only reply draft state (`support_threads/{threadId}/drafts/reply`)
  readonly savedDraft = signal<SupportReplyDraft | null>(null);
  readonly isSavingDraft = signal(false);
  readonly isDeletingDraft = signal(false);
  readonly draftSavedMessage = signal('');

  readonly isDraftDirty = computed(() => {
    const trimmed = this.draftText().trim();
    if (!trimmed) return false;
    const saved = this.savedDraft();
    if (!saved) return true;
    const savedMode = saved.emailQuoteMode || 'last';
    return trimmed !== (saved.bodyText || '').trim() || this.emailQuoteMode() !== savedMode;
  });

  // Composer state (collapsed by default so the full support request is readable)
  readonly composerOpen = signal(false);
  readonly composerMode = signal<'reply' | 'note'>('reply');
  readonly draftInitialValue = signal('');
  readonly draftText = signal('');
  readonly draftResetKey = signal(0);
  readonly pendingAttachments = signal<SupportAttachment[]>([]);
  readonly isUploading = signal(false);
  readonly chatComposerRef = viewChild(ChatComposerComponent);

  // AI analysis & draft reply state (Gemini 4 Hydrogen)
  readonly aiAnalysis = signal<AnalyzeSupportThreadResponse | null>(null);
  readonly isAiAnalyzing = signal(false);
  readonly aiCustomInstructions = signal('');
  readonly showAiSkillModal = signal(false);

  // Merge & split modal state
  readonly showMergeModal = signal(false);
  readonly showSplitModal = signal(false);
  readonly recentSplitNotice = signal<{ newThreadId: string; movedMessageCount: number } | null>(
    null,
  );

  // Additional participant emails & per-thread reply-by-email setting
  readonly showAddParticipant = signal(false);
  readonly newParticipantEmail = signal('');
  readonly isUpdatingParticipants = signal(false);
  readonly isUpdatingReplyByEmail = signal(false);
  readonly emailQuoteMode = signal<SupportEmailQuoteMode>('last');
  readonly showEmailPreview = signal(false);

  readonly lastRequesterMessage = computed<SupportMessage | null>(() =>
    findLastRequesterMessage(this.messages()),
  );

  readonly quotableMessages = computed<SupportMessage[]>(() =>
    getQuotableConversationMessages(this.messages()),
  );

  readonly additionalParticipantEmails = computed<string[]>(() => {
    const t = this.thread();
    return t ? getAdditionalParticipantEmails(t) : [];
  });

  readonly hasReplyableEmail = computed<boolean>(() => {
    const t = this.thread();
    return t ? hasThreadReplyableEmail(t) : false;
  });

  readonly hasEmailMessages = computed<boolean>(() => {
    const t = this.thread();
    return t ? hasThreadEmailMessages(t, this.messages()) : false;
  });

  readonly effectiveReplyByEmail = computed<boolean>(() => {
    const t = this.thread();
    return t ? resolveThreadReplyByEmail(t) : false;
  });

  readonly showEmailReceivedPortalOnlyWarning = computed<boolean>(
    () => this.hasEmailMessages() && !this.effectiveReplyByEmail(),
  );

  readonly supportReplyMailStatus = computed<MailSendingStatus>(() => {
    const settingsSignal = this.dataManager.mailSettings;
    if (!settingsSignal) return MailSendingStatus.Active;
    return resolveNotificationStatus(settingsSignal(), TransactionalEmailKey.SupportAdminReply);
  });

  readonly mailSettingsHref = computed<string>(() =>
    this.routingService.hrefForView(Views.AppNotificationSettings),
  );

  readonly replyEmailRecipientsLabel = computed<string>(() => {
    const t = this.thread();
    if (!t) return '';
    const recipients = getThreadParticipantEmails(t);
    if (recipients.length === 0) return 'No email linked — replies stay in portal';
    const primary = recipients[0];
    const extra = recipients.slice(1);
    if (extra.length === 0) return `Also email ${primary}`;
    if (extra.length === 1) return `Also email ${primary} (CC: ${extra[0]})`;
    return `Also email ${primary} (+${extra.length} CC)`;
  });

  readonly replyEmailRecipientsTitle = computed<string>(() => {
    const t = this.thread();
    if (!t) return '';
    const recipients = getThreadParticipantEmails(t);
    if (recipients.length === 0) return 'Add an email address to this thread to reply by email';
    const primary = recipients[0];
    const extra = recipients.slice(1);
    if (extra.length === 0) return `To: ${primary}`;
    return `To: ${primary}\nCC: ${extra.join(', ')}`;
  });

  readonly composerAttachmentChips = computed<ChatComposerAttachmentChip[]>(() => {
    const urls = this.attachmentUrls();
    return this.pendingAttachments().map((a) => ({
      id: a.id,
      fileName: a.fileName,
      contentType: a.contentType,
      sizeBytes: a.sizeBytes,
      previewUrl: urls[a.storagePath],
    }));
  });

  readonly previewedAttachmentUrl = computed(() => {
    const item = this.previewedAttachment();
    if (!item) return '';
    return this.attachmentUrls()[item.attachment.storagePath] || '';
  });

  readonly hasSendingMessages = computed(() =>
    this.pendingMessages().some((p) => p.state === 'sending'),
  );
  readonly isComposerWorking = computed(
    () => this.isSavingNote() || this.isSavingDraft() || this.isUploading(),
  );

  // Handoff & inline Member Context panel state
  readonly showHandoffPanel = signal(false);
  readonly handoffTargetEmail = signal('');
  readonly handoffNote = signal('');
  readonly showMemberContext = signal(false);

  // Link member state
  readonly linkMemberQuery = signal('');

  openComposer(mode: 'reply' | 'note'): void {
    this.composerMode.set(mode);
    if (mode === 'reply' && !this.draftText().trim()) {
      const saved = this.savedDraft();
      if (saved?.bodyText?.trim()) {
        this.loadSavedDraftIntoState(saved, false);
      }
    }
    this.composerOpen.set(true);
    setTimeout(() => {
      this.chatComposerRef()?.focus();
    }, 0);
  }

  closeComposer(): void {
    this.composerOpen.set(false);
  }

  onDraftTextChange(text: string): void {
    this.draftText.set(text);
    if (this.draftSavedMessage()) {
      this.draftSavedMessage.set('');
    }
  }

  private loadSavedDraftIntoState(draft: SupportReplyDraft, bumpResetKey: boolean): void {
    const body = draft.bodyText || '';
    this.draftInitialValue.set(body);
    this.draftText.set(body);
    if (draft.emailQuoteMode) {
      this.emailQuoteMode.set(draft.emailQuoteMode);
    }
    if (bumpResetKey) {
      this.draftResetKey.update((k) => k + 1);
    }
  }

  editSavedDraft(): void {
    const draft = this.savedDraft();
    if (!draft) return;
    const wasOpen = this.composerOpen();
    this.composerMode.set('reply');
    this.loadSavedDraftIntoState(draft, wasOpen);
    this.draftSavedMessage.set('');
    this.composerOpen.set(true);
    setTimeout(() => {
      this.chatComposerRef()?.focus();
    }, 0);
  }

  previewSavedDraftEmail(): void {
    const draft = this.savedDraft();
    if (!draft) return;
    this.composerMode.set('reply');
    this.loadSavedDraftIntoState(draft, this.composerOpen());
    this.showEmailPreview.set(true);
  }

  async saveReplyDraft(): Promise<void> {
    const t = this.thread();
    const text = this.draftText().trim();
    if (!t || !text || this.isSavingDraft()) return;
    this.isSavingDraft.set(true);
    this.errorMessage.set('');
    this.draftSavedMessage.set('');
    try {
      const res = await this.supportService.saveReplyDraft({
        threadId: t.docId,
        bodyText: text,
        emailQuoteMode: this.emailQuoteMode(),
        source: 'admin',
      });
      if (res?.draft) {
        this.savedDraft.set(res.draft);
      }
      this.draftSavedMessage.set('Draft saved');
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to save reply draft.');
    } finally {
      this.isSavingDraft.set(false);
    }
  }

  async discardSavedDraft(): Promise<void> {
    const t = this.thread();
    const currentSaved = this.savedDraft();
    if (!t || this.isDeletingDraft()) return;
    this.isDeletingDraft.set(true);
    this.errorMessage.set('');
    this.draftSavedMessage.set('');
    try {
      await this.supportService.deleteReplyDraft({ threadId: t.docId });
      this.savedDraft.set(null);
      if (currentSaved && this.draftText().trim() === (currentSaved.bodyText || '').trim()) {
        this.draftInitialValue.set('');
        this.draftText.set('');
        this.draftResetKey.update((k) => k + 1);
      }
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to discard reply draft.');
    } finally {
      this.isDeletingDraft.set(false);
    }
  }

  async analyzeWithAi(useCustomInstructions = false): Promise<void> {
    const t = this.thread();
    if (!t || this.isAiAnalyzing()) return;
    this.isAiAnalyzing.set(true);
    this.errorMessage.set('');
    try {
      const instructions = useCustomInstructions ? this.aiCustomInstructions().trim() : '';
      const res = await this.supportService.analyzeThreadWithAi({
        threadId: t.docId,
        ...(instructions ? { customInstructions: instructions } : {}),
      });
      this.aiAnalysis.set(res);
      // Automatically open and pre-fill the Reply composer if no draft has been typed yet
      // (or when the admin explicitly asked AI to regenerate with instructions).
      if (res.draftReply && (useCustomInstructions || !this.draftText().trim())) {
        this.applyAiDraftToComposer();
      }
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to analyze conversation with AI.',
      );
    } finally {
      this.isAiAnalyzing.set(false);
    }
  }

  applyAiDraftToComposer(): void {
    const draft = this.aiAnalysis()?.draftReply?.trim();
    if (!draft) return;
    const wasOpen = this.composerOpen();
    this.composerMode.set('reply');
    this.draftInitialValue.set(draft);
    this.draftText.set(draft);
    this.composerOpen.set(true);
    if (wasOpen) {
      this.draftResetKey.update((k) => k + 1);
    }
    setTimeout(() => {
      this.chatComposerRef()?.focus();
    }, 0);
  }

  dismissAiAnalysis(): void {
    this.aiAnalysis.set(null);
    this.aiCustomInstructions.set('');
  }

  openMergeModal(): void {
    this.showMergeModal.set(true);
  }

  onThreadMerged(res: MergeSupportThreadsResponse): void {
    this.showMergeModal.set(false);
    this.routingService.navigateTo(`admin/support/${res.targetThreadId}`);
  }

  openSplitModal(): void {
    this.showSplitModal.set(true);
  }

  openAiSkillModal(): void {
    this.showAiSkillModal.set(true);
  }

  toggleAddParticipant(): void {
    this.showAddParticipant.update((open) => !open);
    if (!this.showAddParticipant()) {
      this.newParticipantEmail.set('');
    }
  }

  async addParticipantEmail(): Promise<void> {
    const t = this.thread();
    const candidate = this.newParticipantEmail().trim().toLowerCase();
    if (!t || !candidate || this.isUpdatingParticipants()) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(candidate)) {
      this.errorMessage.set('Please enter a valid email address.');
      return;
    }
    const existing = [t.requesterEmail.trim().toLowerCase(), ...this.additionalParticipantEmails()];
    if (existing.includes(candidate)) {
      this.newParticipantEmail.set('');
      this.showAddParticipant.set(false);
      return;
    }
    this.isUpdatingParticipants.set(true);
    this.errorMessage.set('');
    try {
      await this.supportService.updateParticipants({
        threadId: t.docId,
        participantEmails: [...existing, candidate],
      });
      this.newParticipantEmail.set('');
      this.showAddParticipant.set(false);
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to add email to conversation.',
      );
    } finally {
      this.isUpdatingParticipants.set(false);
    }
  }

  async removeParticipantEmail(emailToRemove: string): Promise<void> {
    const t = this.thread();
    if (!t || this.isUpdatingParticipants()) return;
    const remaining = [
      t.requesterEmail.trim().toLowerCase(),
      ...this.additionalParticipantEmails().filter((e) => e !== emailToRemove),
    ];
    this.isUpdatingParticipants.set(true);
    this.errorMessage.set('');
    try {
      await this.supportService.updateParticipants({
        threadId: t.docId,
        participantEmails: remaining,
      });
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to remove email from conversation.',
      );
    } finally {
      this.isUpdatingParticipants.set(false);
    }
  }

  async toggleReplyByEmail(): Promise<void> {
    await this.setReplyByEmail(!this.effectiveReplyByEmail());
  }

  async setReplyByEmail(enabled: boolean): Promise<void> {
    const t = this.thread();
    if (!t || this.isUpdatingReplyByEmail()) return;
    if (enabled && !this.hasReplyableEmail()) {
      this.errorMessage.set(
        'Cannot enable email replies because this conversation has no associated email address.',
      );
      return;
    }
    this.isUpdatingReplyByEmail.set(true);
    this.errorMessage.set('');
    try {
      await this.supportService.updateReplyByEmail({
        threadId: t.docId,
        replyByEmail: enabled,
      });
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to update email reply setting.',
      );
    } finally {
      this.isUpdatingReplyByEmail.set(false);
    }
  }

  onThreadSplit(res: SplitSupportThreadResponse): void {
    this.showSplitModal.set(false);
    this.recentSplitNotice.set({
      newThreadId: res.newThreadId,
      movedMessageCount: res.movedMessageCount,
    });
  }

  threadHref(threadId: string): string {
    return this.routingService.hrefForView(Views.AdminSupportThread, { threadId });
  }

  toggleMemberContext(): void {
    this.showMemberContext.update((open) => !open);
  }

  startEditSubject(): void {
    const t = this.thread();
    if (!t) return;
    this.subjectDraft.set(t.adminThreadSubject || t.requesterSpecifiedSubject || '');
    this.isEditingSubject.set(true);
  }

  cancelEditSubject(): void {
    this.isEditingSubject.set(false);
  }

  async saveSubject(clearOverride = false): Promise<void> {
    const t = this.thread();
    if (!t) return;
    const nextSubject = clearOverride ? '' : this.subjectDraft().trim();
    this.isSavingSubject.set(true);
    this.errorMessage.set('');
    try {
      await this.supportService.updateSubject({
        threadId: t.docId,
        subject: nextSubject,
        asRole: 'admin',
      });
      this.isEditingSubject.set(false);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to update subject.');
    } finally {
      this.isSavingSubject.set(false);
    }
  }

  openEmailPreview(): void {
    this.showEmailPreview.set(true);
  }

  closeEmailPreview(): void {
    this.showEmailPreview.set(false);
  }

  async sendFromEmailPreview(): Promise<void> {
    this.showEmailPreview.set(false);
    await this.submitComposer();
  }

  readonly currentAdminEmail = computed(() =>
    (this.firebaseState.user()?.firebaseUser.email || '').trim().toLowerCase(),
  );

  readonly currentAdminDisplayName = computed(() => {
    const u = this.firebaseState.user();
    return (
      u?.member?.name?.trim() ||
      u?.firebaseUser.displayName?.trim() ||
      this.currentAdminEmail() ||
      'Admin'
    );
  });

  readonly linkedMember = computed<Member | null>(() => {
    const t = this.thread();
    if (!t?.memberDocId) return null;
    return this.dataManager.members.get(t.memberDocId) ?? null;
  });

  readonly otherAdmins = computed(() => {
    const t = this.thread();
    return this.admins().filter((a) => a.email !== t?.assigneeEmail);
  });

  readonly showEarlierMessages = signal(false);

  readonly timeline = computed<SupportTimelineItem[]>(() => {
    const displayedMsgs = mergeDisplayedMessages(
      this.messages(),
      this.pendingMessages(),
      this.messageDocMeta(),
    );
    const items: SupportTimelineItem[] = [
      ...displayedMsgs.map((item) => ({
        kind: 'message' as const,
        createdAt: item.message.createdAt,
        id: `m_${item.message.clientMessageId || item.message.docId}`,
        message: item.message,
        deliveryState: item.deliveryState,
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

  readonly timelineSplit = computed(() =>
    splitTimelineByLastExchanges(this.timeline(), (item) => {
      if (item.kind !== 'message') return null;
      return item.message.authorRole === SupportMessageAuthorRole.Admin ? 'admin' : 'requester';
    }),
  );

  readonly hiddenMessageCount = computed(() => this.timelineSplit().hiddenMessageCount);

  readonly hiddenInternalNoteCount = computed(
    () =>
      this.timelineSplit().hiddenItems.filter(
        (item) =>
          item.kind === 'internal_note' &&
          item.note.kind !== SupportInternalNoteKind.StatusChange,
      ).length,
  );

  readonly displayedTimeline = computed<SupportTimelineItem[]>(() =>
    this.showEarlierMessages() ? this.timeline() : this.timelineSplit().visibleItems,
  );

  readonly earlierMessagesToggleLabel = computed(() =>
    formatEarlierMessagesToggleLabel(
      this.showEarlierMessages(),
      this.hiddenMessageCount(),
      this.hiddenInternalNoteCount(),
    ),
  );

  toggleEarlierMessages(): void {
    this.showEarlierMessages.update((open) => !open);
  }

  private unsubs: Unsubscribe[] = [];
  private inFlightViewedIds = new Set<string>();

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
      this.inFlightViewedIds.clear();
      if (!id) return;

      this.isLoading.set(true);
      this.isLoadingMessages.set(true);
      this.isLoadingNotes.set(true);
      this.isEditingSubject.set(false);
      this.showEarlierMessages.set(false);
      this.pendingMessages.set([]);
      this.messageDocMeta.set({});
      this.attachmentLoadErrors.set({});
      this.previewedAttachment.set(null);
      this.errorMessage.set('');
      this.showHandoffPanel.set(false);
      this.showMemberContext.set(false);
      this.composerOpen.set(false);
      this.draftInitialValue.set('');
      this.draftText.set('');
      this.savedDraft.set(null);
      this.draftSavedMessage.set('');
      this.aiAnalysis.set(null);
      this.aiCustomInstructions.set('');
      this.showMergeModal.set(false);
      this.showSplitModal.set(false);
      this.showAiSkillModal.set(false);
      this.showEmailPreview.set(false);
      this.emailQuoteMode.set('last');
      this.showAddParticipant.set(false);
      this.newParticipantEmail.set('');
      this.recentSplitNotice.set(null);

      this.unsubs.push(
        this.supportService.watchThread(
          id,
          (t) => {
            this.thread.set(t);
            this.isLoading.set(false);
            if (t) {
              this.titleLoaded.emit(getAdminDisplaySubject(t));
            }
            if (t?.unreadByAdmin) {
              this.supportService.markRead({ threadId: id, asRole: 'admin' }).catch(() => {});
            }
          },
          (err) => {
            this.errorMessage.set(`Failed to load conversation: ${err.message}`);
            this.isLoading.set(false);
          },
        ),
        this.supportService.watchMessages(
          id,
          (msgs, meta) => {
            this.messages.set(msgs);
            this.isLoadingMessages.set(false);
            if (meta?.docMeta) {
              this.messageDocMeta.set(meta.docMeta);
            }
            const confirmedClientIds = new Set(
              msgs.map((m) => m.clientMessageId).filter((cid): cid is string => Boolean(cid)),
            );
            if (confirmedClientIds.size > 0) {
              this.pendingMessages.update((prev) =>
                prev.filter(
                  (p) =>
                    !p.message.clientMessageId || !confirmedClientIds.has(p.message.clientMessageId),
                ),
              );
            }
            this.resolveAttachmentUrls(msgs);
          },
          () => {
            this.isLoadingMessages.set(false);
          },
        ),
        this.supportService.watchInternalNotes(
          id,
          (notes) => {
            this.internalNotes.set(notes);
            this.isLoadingNotes.set(false);
          },
          () => {
            this.isLoadingNotes.set(false);
          },
        ),
      );
      if (this.supportService.watchReplyDraft) {
        this.unsubs.push(
          this.supportService.watchReplyDraft(
            id,
            (draft) => {
              this.savedDraft.set(draft);
            },
            () => {},
          ),
        );
      }
    });
  }

  private clearThreadListeners(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
  }

  private async resolveAttachmentUrls(msgs: SupportMessage[]): Promise<void> {
    const current = this.attachmentUrls();
    const errors = this.attachmentLoadErrors();
    const toFetch: SupportAttachment[] = [];
    for (const m of msgs) {
      for (const att of m.attachments || []) {
        if (att.storagePath && !current[att.storagePath] && !errors[att.storagePath]) {
          toFetch.push(att);
        }
      }
    }
    if (toFetch.length === 0) return;

    const updates: Record<string, string> = {};
    const failed: Record<string, boolean> = {};
    await Promise.all(
      toFetch.map(async (att) => {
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
    this.isToolbarActionBusy.set(true);
    this.errorMessage.set('');
    try {
      await this.supportService.claimThread({ threadId: t.docId, force });
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to accept conversation.');
    } finally {
      this.isToolbarActionBusy.set(false);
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
    this.isHandoffBusy.set(true);
    this.errorMessage.set('');
    try {
      await this.supportService.handoffThread({
        threadId: t.docId,
        targetAdminEmail: targetEmail,
        note: this.handoffNote().trim() || undefined,
      });
      this.handoffNote.set('');
      this.showHandoffPanel.set(false);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Handoff failed.');
    } finally {
      this.isHandoffBusy.set(false);
    }
  }

  async runStatusAction(action: SupportStatusAction): Promise<void> {
    const t = this.thread();
    if (!t) return;
    this.isToolbarActionBusy.set(true);
    this.errorMessage.set('');
    try {
      await this.supportService.updateStatus({ threadId: t.docId, action });
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to update status.');
    } finally {
      this.isToolbarActionBusy.set(false);
    }
  }

  async onFileSelected(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const files = Array.from(inputEl.files || []);
    inputEl.value = '';
    await this.uploadFiles(files);
  }

  async onFilesSelected(fileList: FileList): Promise<void> {
    await this.uploadFiles(Array.from(fileList));
  }

  private async uploadFiles(files: File[]): Promise<void> {
    const t = this.thread();
    if (!t || files.length === 0) return;

    this.isUploading.set(true);
    this.errorMessage.set('');
    try {
      const uploaded: SupportAttachment[] = [];
      const newUrls: Record<string, string> = {};
      for (const file of files) {
        const att = await this.supportService.uploadAttachment(file, { threadId: t.docId });
        uploaded.push(att);
        const cached = this.supportService.getCachedAttachmentUrl(att.storagePath);
        if (cached) {
          newUrls[att.storagePath] = cached;
        }
      }
      if (Object.keys(newUrls).length > 0) {
        this.attachmentUrls.update((prev) => ({ ...prev, ...newUrls }));
      }
      this.pendingAttachments.update((prev) => [...prev, ...uploaded]);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Attachment upload failed.');
    } finally {
      this.isUploading.set(false);
    }
  }

  removePendingAttachment(id: string): void {
    const removed = this.pendingAttachments().find((a) => a.id === id);
    this.pendingAttachments.update((prev) => prev.filter((a) => a.id !== id));
    if (removed) {
      if (this.previewedAttachment()?.attachment.id === removed.id) {
        this.previewedAttachment.set(null);
      }
      void this.supportService.deleteStorageFile(removed.storagePath);
    }
  }

  openAttachmentPreview(ev: SupportMessageAttachmentEvent): void {
    this.previewedAttachment.set({ attachment: ev.attachment, messageId: ev.messageId });
  }

  openPendingAttachmentPreview(chip: ChatComposerAttachmentChip): void {
    const att = this.pendingAttachments().find((a) => a.id === chip.id);
    if (att) {
      this.previewedAttachment.set({ attachment: att });
    }
  }

  closeAttachmentPreview(): void {
    this.previewedAttachment.set(null);
  }

  async onDeleteAttachment(ev: SupportMessageAttachmentEvent): Promise<void> {
    const t = this.thread();
    if (!t || !ev.messageId) return;
    this.deletingAttachmentId.set(ev.attachment.id);
    this.errorMessage.set('');
    try {
      await this.supportService.deleteAttachment({
        threadId: t.docId,
        messageId: ev.messageId,
        attachmentId: ev.attachment.id,
      });
      if (this.previewedAttachment()?.attachment.id === ev.attachment.id) {
        this.previewedAttachment.set(null);
      }
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Failed to remove attachment.',
      );
    } finally {
      this.deletingAttachmentId.set(null);
    }
  }

  onPreviewDeleteRequested(att: SupportAttachment): void {
    const current = this.previewedAttachment();
    if (!current) return;
    if (current.messageId) {
      void this.onDeleteAttachment({ messageId: current.messageId, attachment: att });
    } else {
      this.removePendingAttachment(att.id);
    }
  }

  async submitComposer(): Promise<void> {
    const t = this.thread();
    const text = this.draftText().trim();
    if (!t || !text) return;

    if (this.composerMode() === 'note') {
      this.isSavingNote.set(true);
      this.errorMessage.set('');
      try {
        await this.supportService.addInternalNote({
          threadId: t.docId,
          bodyText: text,
        });
        this.draftInitialValue.set('');
        this.draftText.set('');
        this.draftResetKey.update((k) => k + 1);
        this.composerOpen.set(false);
      } catch (err: unknown) {
        this.errorMessage.set(err instanceof Error ? err.message : 'Failed to add internal note.');
      } finally {
        this.isSavingNote.set(false);
      }
      return;
    }

    const attachments = [...this.pendingAttachments()];
    const sendEmail = this.effectiveReplyByEmail();
    const emailQuoteMode = this.emailQuoteMode();
    const clientMessageId = createClientMessageId();
    const authorEmail = this.currentAdminEmail();
    const authorName = this.currentAdminDisplayName();

    const optimisticMsg: SupportMessage = {
      docId: `pending_${clientMessageId}`,
      threadId: t.docId,
      schemaVersion: SUPPORT_MESSAGE_SCHEMA_VERSION,
      clientMessageId,
      authorRole: SupportMessageAuthorRole.Admin,
      authorEmail,
      authorName,
      channel: SupportChannel.InApp,
      bodyText: text,
      attachments,
      createdAt: new Date().toISOString(),
      editHistory: [],
    };

    this.pendingMessages.update((prev) => [
      ...prev,
      {
        message: optimisticMsg,
        state: 'sending',
        attachments,
        sendEmail,
        emailQuoteMode,
      },
    ]);
    this.draftInitialValue.set('');
    this.draftText.set('');
    this.draftResetKey.update((k) => k + 1);
    this.pendingAttachments.set([]);
    this.savedDraft.set(null);
    this.draftSavedMessage.set('');
    this.composerOpen.set(false);
    this.showEmailPreview.set(false);
    this.errorMessage.set('');

    await this.dispatchPendingReply(
      t.docId,
      clientMessageId,
      text,
      attachments,
      sendEmail,
      emailQuoteMode,
    );
  }

  async retryPendingMessage(msg: SupportMessage): Promise<void> {
    const t = this.thread();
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
    await this.dispatchPendingReply(
      t.docId,
      clientMessageId,
      entry.message.bodyText,
      entry.attachments,
      entry.sendEmail ?? true,
      entry.emailQuoteMode ?? 'last',
    );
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
    sendEmail: boolean,
    emailQuoteMode: SupportEmailQuoteMode,
  ): Promise<void> {
    try {
      await this.supportService.replyToThread({
        threadId,
        bodyText,
        attachments,
        sendEmail,
        ...(sendEmail ? { emailQuoteMode } : {}),
        asRole: 'admin',
        clientMessageId,
      });
      this.pendingMessages.update((prev) =>
        prev.filter((p) => p.message.clientMessageId !== clientMessageId),
      );
    } catch (err: unknown) {
      this.pendingMessages.update((prev) =>
        prev.map((p) =>
          p.message.clientMessageId === clientMessageId ? { ...p, state: 'failed' as const } : p,
        ),
      );
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to send reply.');
    }
  }

  async onSaveMessageEdit(ev: SupportMessageEditSubmit): Promise<void> {
    const t = this.thread();
    if (!t) return;
    this.savingEditMessageId.set(ev.messageId);
    this.errorMessage.set('');
    try {
      await this.supportService.editMessage({
        threadId: t.docId,
        messageId: ev.messageId,
        bodyText: ev.bodyText,
        asRole: 'admin',
      });
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to update message.');
    } finally {
      this.savingEditMessageId.set(null);
    }
  }

  onMessageViewed(messageId: string): void {
    const t = this.thread();
    if (!t || !messageId || this.inFlightViewedIds.has(messageId)) return;
    this.inFlightViewedIds.add(messageId);
    this.supportService
      .markMessagesViewed({
        threadId: t.docId,
        messageIds: [messageId],
        asRole: 'admin',
      })
      .catch(() => {
        this.inFlightViewedIds.delete(messageId);
      });
  }

  async onLinkMemberSelected(member: Member | null): Promise<void> {
    const t = this.thread();
    if (!t || !member) return;
    this.isMemberLinkBusy.set(true);
    this.errorMessage.set('');
    try {
      await this.supportService.linkMember({
        threadId: t.docId,
        memberDocId: member.docId,
      });
      this.linkMemberQuery.set('');
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to link member.');
    } finally {
      this.isMemberLinkBusy.set(false);
    }
  }

  async unlinkMember(): Promise<void> {
    const t = this.thread();
    if (!t) return;
    this.isMemberLinkBusy.set(true);
    this.errorMessage.set('');
    try {
      await this.supportService.linkMember({ threadId: t.docId, memberDocId: '' });
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to unlink member.');
    } finally {
      this.isMemberLinkBusy.set(false);
    }
  }
}
