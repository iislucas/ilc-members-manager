/* school-chat.ts
 *
 * Real-time School Chat workspace with:
 * - Shared school channels (#class-updates, #general, plus custom channels)
 * - Private 1-to-managers student DMs ("Message Instructors")
 * - Per-channel Subscribe / Mute notification controls
 * - Multi-emoji reactions per person, retrospective editing, moderation deletion,
 *   Markdown formatting, and image attachments
 * - Responsive desktop two-pane / mobile switchable layout
 */

import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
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
import { FirebaseStateService } from '../../firebase-state.service';
import { DataManagerService } from '../../data-manager.service';
import { RoutingService } from '../../routing.service';
import { AppPathPatterns, Views } from '../../app.config';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { ActivityBarComponent } from '../../activity-bar/activity-bar.component';
import { MarkdownEditor, MarkdownFeature } from '../../markdown-editor/markdown-editor';
import {
  ChatMessageEditEvent,
  ChatMessageItemComponent,
  ChatReactionToggleEvent,
} from '../chat-message-item/chat-message-item';
import { SchoolChatService } from '../school-chat.service';
import { School } from '../../../../functions/src/data-model/schools';
import { Member } from '../../../../functions/src/data-model/members';
import {
  SchoolChatAttachment,
  SchoolChatAuthorRole,
  SchoolChatChannel,
  SchoolChatChannelKind,
  SchoolChatMemberState,
  SchoolChatMessage,
  SchoolChatPostingPolicy,
  buildStudentDmChannelId,
  isChannelSubscribed,
  isChannelUnread,
  toggleReactionInMap,
} from '../../../../functions/src/data-model/school-chat';

export interface ChatTimelineEntry {
  dateLabel: string;
  showDateDivider: boolean;
  message: SchoolChatMessage;
  isPending: boolean;
}

@Component({
  selector: 'app-school-chat',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    IconComponent,
    SpinnerComponent,
    ActivityBarComponent,
    MarkdownEditor,
    ChatMessageItemComponent,
  ],
  templateUrl: './school-chat.html',
  styleUrl: './school-chat.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SchoolChatComponent {
  protected chatService = inject(SchoolChatService);
  protected firebaseState = inject(FirebaseStateService);
  protected dataManager = inject(DataManagerService);
  protected routingService: RoutingService<AppPathPatterns> = inject(RoutingService);
  private destroyRef = inject(DestroyRef);

  readonly routeSchoolDocId = input<string>('');
  readonly routeChannelId = input<string>('');
  readonly titleLoaded = output<string>();

  readonly messagesScrollEl = viewChild<ElementRef<HTMLElement>>('messagesScroll');

  readonly Views = Views;
  readonly SchoolChatChannelKind = SchoolChatChannelKind;
  readonly SchoolChatPostingPolicy = SchoolChatPostingPolicy;

  readonly composerFeatures: MarkdownFeature[] = [
    'bold',
    'italic',
    'bulletList',
    'orderedList',
    'link',
  ];

  // Active school & channel selection
  readonly selectedSchoolDocId = signal<string>('');
  readonly selectedChannelId = signal<string>('');
  readonly mobileShowingMessages = signal<boolean>(false);

  // Live Firestore streams
  readonly channels = signal<SchoolChatChannel[]>([]);
  readonly channelsLoading = signal<boolean>(true);
  readonly memberState = signal<SchoolChatMemberState | null>(null);
  readonly serverMessages = signal<SchoolChatMessage[]>([]);
  readonly messagesLoading = signal<boolean>(false);
  readonly pendingMessages = signal<SchoolChatMessage[]>([]);
  readonly attachmentUrls = signal<Record<string, string>>({});

  // Composer state
  readonly composerDraft = signal<string>('');
  readonly composerResetKey = signal<number>(0);
  readonly pendingUploads = signal<SchoolChatAttachment[]>([]);
  readonly isUploadingImage = signal<boolean>(false);
  readonly isSending = signal<boolean>(false);
  readonly errorMessage = signal<string | null>(null);

  // Per-message action states
  readonly savingEditMessageId = signal<string | null>(null);
  readonly deletingMessageId = signal<string | null>(null);
  readonly togglingSubscription = signal<boolean>(false);
  readonly startingDm = signal<boolean>(false);

  // Channel management modal (managers/admins)
  readonly channelModalOpen = signal<boolean>(false);
  readonly editingChannelId = signal<string | null>(null);
  readonly channelNameInput = signal<string>('');
  readonly channelDescInput = signal<string>('');
  readonly channelPolicyInput = signal<SchoolChatPostingPolicy>(SchoolChatPostingPolicy.Everyone);
  readonly channelDefaultSubInput = signal<boolean>(true);
  readonly channelArchivedInput = signal<boolean>(false);
  readonly isSavingChannel = signal<boolean>(false);
  readonly channelModalError = signal<string | null>(null);
  readonly showArchivedChannels = signal<boolean>(false);

  // Manager "+ New DM" student picker modal
  readonly dmPickerOpen = signal<boolean>(false);
  readonly schoolStudents = signal<Member[]>([]);
  readonly loadingStudents = signal<boolean>(false);
  readonly studentFilterQuery = signal<string>('');

  // Image lightbox
  readonly lightboxImage = signal<{ url: string; fileName: string } | null>(null);

  private channelsUnsub: Unsubscribe | null = null;
  private stateUnsub: Unsubscribe | null = null;
  private messagesUnsub: Unsubscribe | null = null;
  private lastMarkedReadKey = '';
  private lastMarkedReadAt = '';

  // Accessible schools + active school resolution
  readonly accessibleSchools = this.chatService.accessibleChatSchools;

  readonly activeSchool = computed<School | null>(() => {
    const requestedId = this.routeSchoolDocId() || this.selectedSchoolDocId();
    if (requestedId) {
      const fromAccessible = this.accessibleSchools().find((e) => e.school.docId === requestedId);
      if (fromAccessible) return fromAccessible.school;
      // Allow admins or direct links to resolve any enabled school
      const all = this.dataManager.schools.entries();
      const found = all.find((s) => s.docId === requestedId || s.schoolId === requestedId);
      if (found) return found;
    }
    return this.accessibleSchools()[0]?.school ?? null;
  });

  readonly myMemberDocIds = computed<string[]>(() => {
    const u = this.firebaseState.user();
    if (!u) return [];
    const ids = (u.memberProfiles || []).map((m) => m.docId).filter(Boolean);
    if (u.member?.docId && !ids.includes(u.member.docId)) {
      ids.unshift(u.member.docId);
    }
    return ids;
  });

  readonly activeMemberDocId = computed<string>(() => {
    const school = this.activeSchool();
    if (school) {
      const access = this.accessibleSchools().find((a) => a.school.docId === school.docId);
      if (access?.memberDocId) return access.memberDocId;
    }
    return this.firebaseState.user()?.member?.docId || this.myMemberDocIds()[0] || '';
  });

  readonly isManagerOrAdmin = computed<boolean>(() => {
    const u = this.firebaseState.user();
    const school = this.activeSchool();
    if (!u || !school) return false;
    return u.isAdmin || (u.schoolsManaged || []).includes(school.docId);
  });

  readonly sharedChannels = computed<SchoolChatChannel[]>(() => {
    const showArch = this.showArchivedChannels() && this.isManagerOrAdmin();
    return this.channels().filter(
      (c) => c.kind === SchoolChatChannelKind.Channel && (showArch || !c.archived),
    );
  });

  readonly archivedChannelCount = computed<number>(() => {
    return this.channels().filter((c) => c.kind === SchoolChatChannelKind.Channel && c.archived)
      .length;
  });

  readonly dmChannels = computed<SchoolChatChannel[]>(() => {
    return this.channels().filter((c) => c.kind === SchoolChatChannelKind.StudentDm);
  });

  readonly myStudentDmChannel = computed<SchoolChatChannel | null>(() => {
    const myIds = new Set(this.myMemberDocIds());
    return (
      this.dmChannels().find(
        (c) => c.studentMemberDocId && myIds.has(c.studentMemberDocId),
      ) ?? null
    );
  });

  readonly activeChannel = computed<SchoolChatChannel | null>(() => {
    const targetId = this.selectedChannelId();
    if (!targetId) return null;
    return this.channels().find((c) => c.docId === targetId) ?? null;
  });

  readonly activeChannelSubscribed = computed<boolean>(() => {
    const ch = this.activeChannel();
    if (!ch) return true;
    return isChannelSubscribed(ch, this.memberState());
  });

  readonly canPostInActiveChannel = computed<boolean>(() => {
    const ch = this.activeChannel();
    if (!ch || ch.archived) return false;
    if (ch.kind === SchoolChatChannelKind.StudentDm) return true;
    if (ch.postingPolicy === SchoolChatPostingPolicy.ManagersOnly) {
      return this.isManagerOrAdmin();
    }
    return true;
  });

  readonly canSendNow = computed<boolean>(() => {
    return (
      this.canPostInActiveChannel() &&
      !this.isSending() &&
      !this.isUploadingImage() &&
      (this.composerDraft().trim().length > 0 || this.pendingUploads().length > 0)
    );
  });

  readonly timelineEntries = computed<ChatTimelineEntry[]>(() => {
    const server = this.serverMessages();
    const serverClientIds = new Set(
      server.map((m) => m.clientMessageId).filter((id): id is string => Boolean(id)),
    );
    const pending = this.pendingMessages().filter(
      (p) => !p.clientMessageId || !serverClientIds.has(p.clientMessageId),
    );
    const combined: Array<{ msg: SchoolChatMessage; isPending: boolean }> = [
      ...server.map((msg) => ({ msg, isPending: false })),
      ...pending.map((msg) => ({ msg, isPending: true })),
    ];

    const entries: ChatTimelineEntry[] = [];
    let prevDateLabel = '';
    for (const item of combined) {
      const dateLabel = this.formatDateDivider(item.msg.createdAt);
      const showDateDivider = dateLabel !== prevDateLabel;
      prevDateLabel = dateLabel;
      entries.push({
        dateLabel,
        showDateDivider,
        message: item.msg,
        isPending: item.isPending,
      });
    }
    return entries;
  });

  readonly filteredStudents = computed<Member[]>(() => {
    const q = this.studentFilterQuery().trim().toLowerCase();
    const all = this.schoolStudents();
    if (!q) return all;
    return all.filter(
      (s) =>
        (s.name || '').toLowerCase().includes(q) ||
        (s.memberId || '').toLowerCase().includes(q) ||
        (s.emails || []).some((e) => e.toLowerCase().includes(q)),
    );
  });

  constructor() {
    // 1. Sync route inputs to selection signals
    effect(() => {
      const rSchool = this.routeSchoolDocId();
      const rChannel = this.routeChannelId();
      if (rSchool) {
        this.selectedSchoolDocId.set(rSchool);
      }
      if (rChannel) {
        this.selectedChannelId.set(rChannel);
        this.mobileShowingMessages.set(true);
      }
    });

    // 2. Subscribe to active school's channels & current member's subscription/read state
    effect(() => {
      const school = this.activeSchool();
      const isMgr = this.isManagerOrAdmin();
      const memberIds = this.myMemberDocIds();
      const activeMemId = this.activeMemberDocId();

      this.channelsUnsub?.();
      this.channelsUnsub = null;
      this.stateUnsub?.();
      this.stateUnsub = null;

      if (!school || !school.chatEnabled) {
        this.channels.set([]);
        this.channelsLoading.set(false);
        this.memberState.set(null);
        return;
      }

      this.channelsLoading.set(true);
      this.channelsUnsub = this.chatService.watchSchoolChannels(
        school.docId,
        isMgr,
        memberIds,
        (list) => {
          this.channels.set(list);
          this.channelsLoading.set(false);
          // Auto-select first channel on desktop or when no channel is selected yet
          const curId = this.selectedChannelId();
          if (!curId || !list.some((c) => c.docId === curId)) {
            const defaultCh =
              list.find((c) => c.kind === SchoolChatChannelKind.Channel && !c.archived) || list[0];
            if (defaultCh) {
              this.selectedChannelId.set(defaultCh.docId);
            }
          }
        },
        (err) => {
          console.error('School chat channels listener error:', err);
          this.channelsLoading.set(false);
          this.errorMessage.set('Could not load chat channels for this school.');
        },
      );

      this.stateUnsub = this.chatService.watchMemberState(
        school.docId,
        activeMemId,
        (state) => this.memberState.set(state),
        () => {},
      );
    });

    // 3. Subscribe to messages in the active channel
    effect(() => {
      const school = this.activeSchool();
      const channel = this.activeChannel();

      this.messagesUnsub?.();
      this.messagesUnsub = null;
      this.pendingMessages.set([]);
      this.pendingUploads.set([]);
      this.errorMessage.set(null);

      if (!school || !channel) {
        this.serverMessages.set([]);
        this.messagesLoading.set(false);
        return;
      }

      this.messagesLoading.set(true);
      this.messagesUnsub = this.chatService.watchChannelMessages(
        school.docId,
        channel.docId,
        (msgs) => {
          this.serverMessages.set(msgs);
          this.messagesLoading.set(false);
          this.resolveAttachmentUrls(msgs);
          this.scrollToBottomSoon();
          this.markActiveChannelReadIfNeeded(school.docId, channel);
        },
        (err) => {
          console.error('School chat messages listener error:', err);
          this.messagesLoading.set(false);
          this.errorMessage.set('Could not load messages for this channel.');
        },
      );
    });

    // 4. Emit header breadcrumb title
    effect(() => {
      const school = this.activeSchool();
      const channel = this.activeChannel();
      if (school && channel) {
        const chLabel =
          channel.kind === SchoolChatChannelKind.StudentDm
            ? this.isManagerOrAdmin()
              ? `DM · ${channel.name}`
              : 'Message Instructors'
            : `#${channel.name}`;
        this.titleLoaded.emit(`${school.schoolName} · ${chLabel}`);
      } else if (school) {
        this.titleLoaded.emit(`${school.schoolName} Chat`);
      }
    });

    this.destroyRef.onDestroy(() => {
      this.channelsUnsub?.();
      this.stateUnsub?.();
      this.messagesUnsub?.();
    });
  }

  // -------------------------------------------------------------------------
  // Navigation & Selection
  // -------------------------------------------------------------------------

  onSelectSchool(schoolDocId: string): void {
    this.selectedSchoolDocId.set(schoolDocId);
    this.selectedChannelId.set('');
    this.mobileShowingMessages.set(false);
    this.routingService.navigateTo(this.routingService.hrefForView(Views.SchoolChat));
  }

  selectChannel(channel: SchoolChatChannel): void {
    const school = this.activeSchool();
    this.selectedChannelId.set(channel.docId);
    this.mobileShowingMessages.set(true);
    if (school) {
      this.routingService.navigateTo(
        this.routingService.hrefForView(Views.SchoolChatChannel, {
          schoolDocId: school.docId,
          channelId: channel.docId,
        }),
      );
    }
  }

  backToChannelList(): void {
    this.mobileShowingMessages.set(false);
  }

  isChannelUnreadForMe(channel: SchoolChatChannel): boolean {
    return isChannelUnread(channel, this.myMemberDocIds(), this.memberState());
  }

  isChannelSubscribedForMe(channel: SchoolChatChannel): boolean {
    return isChannelSubscribed(channel, this.memberState());
  }

  async openMyInstructorDm(): Promise<void> {
    const school = this.activeSchool();
    if (!school || this.startingDm()) return;
    const existing = this.myStudentDmChannel();
    if (existing) {
      this.selectChannel(existing);
      return;
    }
    this.startingDm.set(true);
    this.errorMessage.set(null);
    try {
      const res = await this.chatService.ensureStudentDm({
        schoolDocId: school.docId,
        studentMemberDocId: this.activeMemberDocId(),
      });
      this.selectChannel(res.channel);
    } catch (err) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Could not start conversation with instructors.',
      );
    } finally {
      this.startingDm.set(false);
    }
  }

  // -------------------------------------------------------------------------
  // Sending, Editing, Deleting, Reactions, Attachments
  // -------------------------------------------------------------------------

  async onImageFilesSelected(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const files = inputEl.files ? Array.from(inputEl.files) : [];
    inputEl.value = '';
    const school = this.activeSchool();
    const channel = this.activeChannel();
    if (!files.length || !school || !channel) return;

    this.isUploadingImage.set(true);
    this.errorMessage.set(null);
    try {
      const uploaded: SchoolChatAttachment[] = [];
      for (const file of files.slice(0, 6 - this.pendingUploads().length)) {
        const att = await this.chatService.uploadChatImage(school.docId, channel.docId, file);
        const url = await this.chatService.getAttachmentUrl(att.storagePath);
        this.attachmentUrls.update((map) => ({ ...map, [att.storagePath]: url }));
        uploaded.push(att);
      }
      this.pendingUploads.update((curr) => [...curr, ...uploaded]);
    } catch (err) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to upload image.');
    } finally {
      this.isUploadingImage.set(false);
    }
  }

  removePendingUpload(id: string): void {
    this.pendingUploads.update((list) => list.filter((a) => a.id !== id));
  }

  onComposerKeydown(event: KeyboardEvent): void {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && this.canSendNow()) {
      event.preventDefault();
      this.sendMessage();
    }
  }

  async sendMessage(): Promise<void> {
    const school = this.activeSchool();
    const channel = this.activeChannel();
    const bodyText = this.composerDraft().trim();
    const attachments = this.pendingUploads();
    if (!school || !channel || (!bodyText && attachments.length === 0) || this.isSending()) {
      return;
    }

    const clientMessageId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const u = this.firebaseState.user();
    const optimisticMsg: SchoolChatMessage = {
      docId: `pending_${clientMessageId}`,
      schoolDocId: school.docId,
      channelId: channel.docId,
      clientMessageId,
      authorMemberDocId: this.activeMemberDocId(),
      authorName: u?.member?.name || u?.firebaseUser?.email || 'Me',
      authorRole: this.isManagerOrAdmin()
        ? SchoolChatAuthorRole.Manager
        : SchoolChatAuthorRole.Student,
      bodyText,
      attachments: [...attachments],
      reactions: {},
      createdAt: new Date().toISOString(),
    };

    this.pendingMessages.update((list) => [...list, optimisticMsg]);
    this.composerDraft.set('');
    this.pendingUploads.set([]);
    this.composerResetKey.update((k) => k + 1);
    this.isSending.set(true);
    this.errorMessage.set(null);
    this.scrollToBottomSoon();

    try {
      await this.chatService.sendMessage({
        schoolDocId: school.docId,
        channelId: channel.docId,
        bodyText,
        attachments,
        clientMessageId,
        memberDocId: this.activeMemberDocId(),
      });
    } catch (err) {
      // Remove optimistic message and restore draft so the user never loses text
      this.pendingMessages.update((list) =>
        list.filter((m) => m.clientMessageId !== clientMessageId),
      );
      this.composerDraft.set(bodyText);
      this.pendingUploads.set(attachments);
      this.composerResetKey.update((k) => k + 1);
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to send message.');
    } finally {
      this.isSending.set(false);
    }
  }

  async onSaveMessageEdit(ev: ChatMessageEditEvent): Promise<void> {
    const school = this.activeSchool();
    const channel = this.activeChannel();
    if (!school || !channel) return;
    this.savingEditMessageId.set(ev.messageId);
    this.errorMessage.set(null);
    try {
      await this.chatService.editMessage({
        schoolDocId: school.docId,
        channelId: channel.docId,
        messageId: ev.messageId,
        bodyText: ev.bodyText,
      });
    } catch (err) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to edit message.');
    } finally {
      this.savingEditMessageId.set(null);
    }
  }

  async onDeleteMessage(messageId: string): Promise<void> {
    const school = this.activeSchool();
    const channel = this.activeChannel();
    if (!school || !channel) return;
    this.deletingMessageId.set(messageId);
    this.errorMessage.set(null);
    try {
      await this.chatService.deleteMessage({
        schoolDocId: school.docId,
        channelId: channel.docId,
        messageId,
      });
    } catch (err) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to delete message.');
    } finally {
      this.deletingMessageId.set(null);
    }
  }

  async onToggleReaction(ev: ChatReactionToggleEvent): Promise<void> {
    const school = this.activeSchool();
    const channel = this.activeChannel();
    if (!school || !channel) return;

    const myId = this.activeMemberDocId();
    const myName = this.firebaseState.user()?.member?.name || 'Member';
    // Optimistically update the reaction map in memory for instant feel
    this.serverMessages.update((list) =>
      list.map((m) => {
        if (m.docId !== ev.messageId) return m;
        const { reactions } = toggleReactionInMap(m.reactions, ev.emoji, {
          memberDocId: myId,
          name: myName,
        });
        return { ...m, reactions };
      }),
    );

    try {
      await this.chatService.toggleReaction({
        schoolDocId: school.docId,
        channelId: channel.docId,
        messageId: ev.messageId,
        emoji: ev.emoji,
        memberDocId: myId,
      });
    } catch (err) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to update reaction.');
    }
  }

  async toggleActiveChannelSubscription(): Promise<void> {
    const school = this.activeSchool();
    const channel = this.activeChannel();
    if (!school || !channel || this.togglingSubscription()) return;
    const next = !this.activeChannelSubscribed();
    this.togglingSubscription.set(true);
    this.errorMessage.set(null);
    try {
      await this.chatService.updateSubscription({
        schoolDocId: school.docId,
        channelId: channel.docId,
        subscribed: next,
        memberDocId: this.activeMemberDocId(),
      });
    } catch (err) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Could not update channel notification preference.',
      );
    } finally {
      this.togglingSubscription.set(false);
    }
  }

  // -------------------------------------------------------------------------
  // Manager Modals: Channel Management & Student DM Picker
  // -------------------------------------------------------------------------

  openCreateChannelModal(): void {
    this.editingChannelId.set(null);
    this.channelNameInput.set('');
    this.channelDescInput.set('');
    this.channelPolicyInput.set(SchoolChatPostingPolicy.Everyone);
    this.channelDefaultSubInput.set(true);
    this.channelArchivedInput.set(false);
    this.channelModalError.set(null);
    this.channelModalOpen.set(true);
  }

  openEditChannelModal(channel: SchoolChatChannel): void {
    this.editingChannelId.set(channel.docId);
    this.channelNameInput.set(channel.name);
    this.channelDescInput.set(channel.description || '');
    this.channelPolicyInput.set(channel.postingPolicy);
    this.channelDefaultSubInput.set(channel.defaultSubscribed);
    this.channelArchivedInput.set(channel.archived);
    this.channelModalError.set(null);
    this.channelModalOpen.set(true);
  }

  closeChannelModal(): void {
    this.channelModalOpen.set(false);
  }

  async saveChannelModal(): Promise<void> {
    const school = this.activeSchool();
    if (!school || this.isSavingChannel()) return;
    if (!this.channelNameInput().trim()) {
      this.channelModalError.set('Please enter a channel name.');
      return;
    }

    this.isSavingChannel.set(true);
    this.channelModalError.set(null);
    try {
      const res = await this.chatService.saveChannel({
        schoolDocId: school.docId,
        channelId: this.editingChannelId() || undefined,
        name: this.channelNameInput().trim(),
        description: this.channelDescInput().trim(),
        postingPolicy: this.channelPolicyInput(),
        defaultSubscribed: this.channelDefaultSubInput(),
        archived: this.channelArchivedInput(),
      });
      this.channelModalOpen.set(false);
      if (!res.channel.archived) {
        this.selectChannel(res.channel);
      }
    } catch (err) {
      this.channelModalError.set(
        err instanceof Error ? err.message : 'Could not save channel settings.',
      );
    } finally {
      this.isSavingChannel.set(false);
    }
  }

  async openStudentDmPicker(): Promise<void> {
    const school = this.activeSchool();
    if (!school) return;
    this.studentFilterQuery.set('');
    this.dmPickerOpen.set(true);
    this.loadingStudents.set(true);
    try {
      const students = await this.chatService.getSchoolStudents(school.docId);
      this.schoolStudents.set(students);
    } catch (err) {
      console.error('Failed to load school students:', err);
      this.schoolStudents.set([]);
    } finally {
      this.loadingStudents.set(false);
    }
  }

  closeStudentDmPicker(): void {
    this.dmPickerOpen.set(false);
  }

  async startDmWithStudent(student: Member): Promise<void> {
    const school = this.activeSchool();
    if (!school || this.startingDm()) return;
    this.startingDm.set(true);
    this.dmPickerOpen.set(false);
    try {
      const dmId = buildStudentDmChannelId(student.docId);
      const existing = this.dmChannels().find((c) => c.docId === dmId);
      if (existing) {
        this.selectChannel(existing);
      } else {
        const res = await this.chatService.ensureStudentDm({
          schoolDocId: school.docId,
          studentMemberDocId: student.docId,
        });
        this.selectChannel(res.channel);
      }
    } catch (err) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Could not open direct message.',
      );
    } finally {
      this.startingDm.set(false);
    }
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  isOwnMessage(msg: SchoolChatMessage): boolean {
    return this.myMemberDocIds().includes(msg.authorMemberDocId);
  }

  canEditMessage(msg: SchoolChatMessage): boolean {
    return !msg.deleted && this.isOwnMessage(msg);
  }

  canDeleteMessage(msg: SchoolChatMessage): boolean {
    return !msg.deleted && (this.isOwnMessage(msg) || this.isManagerOrAdmin());
  }

  private resolveAttachmentUrls(messages: SchoolChatMessage[]): void {
    const current = this.attachmentUrls();
    for (const msg of messages) {
      for (const att of msg.attachments || []) {
        if (!current[att.storagePath]) {
          this.chatService
            .getAttachmentUrl(att.storagePath)
            .then((url) => {
              this.attachmentUrls.update((map) => ({ ...map, [att.storagePath]: url }));
            })
            .catch(() => {});
        }
      }
    }
  }

  private markActiveChannelReadIfNeeded(schoolDocId: string, channel: SchoolChatChannel): void {
    const lastMsgAt = channel.lastMessageAt || '';
    const key = `${schoolDocId}/${channel.docId}`;
    if (!this.isChannelUnreadForMe(channel) && this.lastMarkedReadKey === key) {
      return;
    }
    if (this.lastMarkedReadKey === key && this.lastMarkedReadAt === lastMsgAt && lastMsgAt) {
      return;
    }
    this.lastMarkedReadKey = key;
    this.lastMarkedReadAt = lastMsgAt;
    this.chatService
      .markRead({
        schoolDocId,
        channelId: channel.docId,
        memberDocId: this.activeMemberDocId(),
      })
      .catch(() => {});
  }

  private scrollToBottomSoon(): void {
    setTimeout(() => {
      const el = this.messagesScrollEl()?.nativeElement;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    }, 30);
  }

  private formatDateDivider(iso: string): string {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const today = new Date();
    const yesterday = new Date();
    yesterday.setDate(today.getDate() - 1);
    const sameDay = (a: Date, b: Date) =>
      a.getFullYear() === b.getFullYear() &&
      a.getMonth() === b.getMonth() &&
      a.getDate() === b.getDate();
    if (sameDay(d, today)) return 'Today';
    if (sameDay(d, yesterday)) return 'Yesterday';
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  }
}
