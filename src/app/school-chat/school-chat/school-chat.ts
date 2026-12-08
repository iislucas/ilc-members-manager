/* school-chat.ts
 *
 * Full-viewport 3-level School Chat workspace:
 *   Level 1 — Channels & Direct Messages sidebar
 *   Level 2 — Channel Topics / Threads list (styled like Support Chat)
 *   Level 3 — Active Thread timeline with reply/quote backlink highlighting
 *             and shared pinned-bottom ChatComposerComponent.
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  output,
  signal,
  untracked,
  ViewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Unsubscribe } from 'firebase/firestore';
import { SchoolChatInstructorEntry, SchoolChatService } from '../school-chat.service';
import {
  SchoolChatOutboxService,
  outboxItemToOptimisticMessage,
} from '../school-chat-outbox.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { RoutingService } from '../../routing.service';
import { AppPathPatterns, Views } from '../../app.config';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { ActivityBarComponent } from '../../activity-bar/activity-bar.component';
import { MarkdownEditor, MarkdownFeature } from '../../markdown-editor/markdown-editor';
import {
  ChatComposerAttachmentChip,
  ChatComposerComponent,
  ChatComposerReplyPreview,
} from '../../chat-shared/chat-composer/chat-composer';
import {
  ChatJumpToMessageEvent,
  ChatMessageDeliveryState,
  ChatMessageEditEvent,
  ChatMessageItemComponent,
  ChatReactionToggleEvent,
  ChatReplyRequestEvent,
} from '../chat-message-item/chat-message-item';
import { Member } from '../../../../functions/src/data-model/members';
import {
  SchoolChatAttachment,
  SchoolChatAuthorRole,
  SchoolChatChannel,
  SchoolChatChannelKind,
  SchoolChatDeletedSnapshot,
  SchoolChatMemberState,
  SchoolChatMessage,
  SchoolChatPostingPolicy,
  SchoolChatReplyRef,
  SchoolChatThread,
  buildDirectDmChannelId,
  buildThreadReadKey,
  getDmCounterpartName,
  isChannelSubscribed,
  isChannelUnread,
  isThreadUnread,
  makeChatPreview,
} from '../../../../functions/src/data-model/school-chat';

export interface PendingChatReply {
  messageId: string;
  authorName: string;
  snippet: string;
  quotedText?: string;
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
    ChatComposerComponent,
    ChatMessageItemComponent,
  ],
  templateUrl: './school-chat.html',
  styleUrl: './school-chat.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SchoolChatComponent {
  private chatService = inject(SchoolChatService);
  private outbox = inject(SchoolChatOutboxService);
  public firebaseState = inject(FirebaseStateService);
  public routingService: RoutingService<AppPathPatterns> = inject(RoutingService);
  private destroyRef = inject(DestroyRef);

  readonly routeSchoolDocId = input<string>('');
  readonly routeChannelId = input<string>('');
  readonly routeThreadId = input<string>('');
  readonly titleLoaded = output<string>();

  @ViewChild('messageListEl') messageListEl?: ElementRef<HTMLDivElement>;
  @ViewChild(ChatComposerComponent) composerRef?: ChatComposerComponent;

  readonly Views = Views;
  readonly SchoolChatChannelKind = SchoolChatChannelKind;
  readonly SchoolChatPostingPolicy = SchoolChatPostingPolicy;
  readonly editorFeatures: MarkdownFeature[] = [
    'bold',
    'italic',
    'bulletList',
    'orderedList',
    'link',
  ];

  readonly accessibleSchools = this.chatService.accessibleChatSchools;

  readonly selectedSchoolDocId = signal<string>('');
  readonly selectedChannelId = signal<string>('');
  readonly selectedThreadId = signal<string>('');
  readonly mobilePane = signal<'channels' | 'threads' | 'messages'>('channels');

  // Level 1: Channels & member state
  readonly channels = signal<SchoolChatChannel[]>([]);
  readonly memberState = signal<SchoolChatMemberState | null>(null);
  readonly isLoadingChannels = signal<boolean>(true);

  // Level 2: Threads in active channel
  readonly threads = signal<SchoolChatThread[]>([]);
  readonly isLoadingThreads = signal<boolean>(false);

  // Level 3: Messages in active thread (windowed rendering over up to 1,000 cached messages)
  static readonly INITIAL_VISIBLE_MESSAGES = 50;
  readonly messages = signal<SchoolChatMessage[]>([]);
  readonly visibleMessageLimit = signal<number>(SchoolChatComponent.INITIAL_VISIBLE_MESSAGES);
  readonly isLoadingMessages = signal<boolean>(false);
  readonly attachmentUrls = signal<Record<string, string>>({});
  readonly deletedSnapshots = signal<Record<string, SchoolChatDeletedSnapshot | null>>({});

  // Composer state (Level 3)
  readonly draftText = signal<string>('');
  readonly draftResetKey = signal<number>(0);
  readonly pendingAttachments = signal<SchoolChatAttachment[]>([]);
  readonly pendingAttachmentChips = computed<ChatComposerAttachmentChip[]>(() => {
    const urls = this.attachmentUrls();
    return this.pendingAttachments().map((a) => ({
      id: a.id,
      fileName: a.fileName,
      contentType: a.contentType,
      sizeBytes: a.sizeBytes,
      previewUrl: urls[a.storagePath],
    }));
  });
  readonly replyingTo = signal<PendingChatReply | null>(null);
  readonly isSending = signal<boolean>(false);
  readonly isUploading = signal<boolean>(false);

  // Backlink jump & quote highlight state
  readonly highlightedMessageId = signal<string>('');
  readonly highlightedQuoteText = signal<string>('');
  private highlightTimer: ReturnType<typeof setTimeout> | null = null;

  // Message edit / delete / restore / subscription state
  readonly savingEditMessageId = signal<string>('');
  readonly deletingMessageId = signal<string>('');
  readonly restoringMessageId = signal<string>('');
  readonly isTogglingSubscription = signal<boolean>(false);
  readonly errorMessage = signal<string>('');

  // Inline topic title editing (Level 3)
  readonly isEditingThreadTitle = signal<boolean>(false);
  readonly threadTitleDraft = signal<string>('');
  readonly isSavingThreadTitle = signal<boolean>(false);

  // New Topic modal (Level 2)
  readonly newTopicModalOpen = signal<boolean>(false);
  readonly newTopicTitle = signal<string>('');
  readonly newTopicBody = signal<string>('');
  readonly newTopicBodyResetKey = signal<number>(0);
  readonly newTopicAttachments = signal<SchoolChatAttachment[]>([]);
  readonly isCreatingTopic = signal<boolean>(false);

  // Channel create/edit modal (Level 1 — managers/admins)
  readonly channelModalOpen = signal<boolean>(false);
  readonly editingChannelId = signal<string>('');
  readonly channelNameInput = signal<string>('');
  readonly channelDescInput = signal<string>('');
  readonly channelPolicyInput = signal<SchoolChatPostingPolicy>(SchoolChatPostingPolicy.Everyone);
  readonly channelDefaultSubInput = signal<boolean>(true);
  readonly isSavingChannel = signal<boolean>(false);

  // Student DM picker modal (managers)
  readonly dmPickerOpen = signal<boolean>(false);
  readonly dmStudentSearch = signal<string>('');
  readonly schoolStudents = signal<Member[]>([]);
  readonly isLoadingStudents = signal<boolean>(false);
  readonly isStartingDm = signal<boolean>(false);

  // Image lightbox
  readonly lightboxImage = signal<{ url: string; fileName: string } | null>(null);

  private channelsUnsub: Unsubscribe | null = null;
  private memberStateUnsub: Unsubscribe | null = null;
  private threadsUnsub: Unsubscribe | null = null;
  private messagesUnsub: Unsubscribe | null = null;
  private lastMarkedReadKey = '';

  readonly activeSchoolEntry = computed(() => {
    const schools = this.accessibleSchools();
    if (schools.length === 0) return null;
    const targetId = this.selectedSchoolDocId() || this.routeSchoolDocId();
    return schools.find((s) => s.school.docId === targetId) || schools[0];
  });

  // Primitive keys so effects never tear down & re-subscribe Firestore listeners
  // when object references inside `accessibleSchools()` or `channels()` refresh.
  readonly activeSchoolDocId = computed(() => this.activeSchoolEntry()?.school.docId || '');
  readonly activeMemberDocId = computed(() => this.activeSchoolEntry()?.memberDocId || '');

  readonly isAdmin = computed(() => Boolean(this.firebaseState.user()?.isAdmin));
  readonly isManagerOrAdmin = computed(
    () => Boolean(this.activeSchoolEntry()?.isManager) || this.isAdmin(),
  );

  readonly myMemberDocIds = computed<string[]>(() => {
    const user = this.firebaseState.user();
    if (!user) return [];
    const ids = new Set<string>();
    if (user.member?.docId) ids.add(user.member.docId);
    for (const p of user.memberProfiles || []) {
      if (p.docId) ids.add(p.docId);
    }
    const entryId = this.activeMemberDocId();
    if (entryId) ids.add(entryId);
    return Array.from(ids).sort();
  });

  readonly myMemberDocIdsKey = computed(() => this.myMemberDocIds().join(','));

  readonly sharedChannels = computed(() =>
    this.channels().filter((c) => c.kind === SchoolChatChannelKind.Channel && !c.archived),
  );

  readonly dmChannels = computed(() =>
    this.channels().filter((c) => c.kind === SchoolChatChannelKind.StudentDm && !c.archived),
  );

  /** Unique instructors & managers of the active school (excluding the signed-in user). */
  readonly schoolInstructors = computed<SchoolChatInstructorEntry[]>(() => {
    const school = this.activeSchoolEntry()?.school;
    if (!school) return [];
    const myIds = new Set(this.myMemberDocIds());
    return this.chatService
      .getSchoolInstructors(school)
      .filter((inst) => !myIds.has(inst.memberDocId));
  });

  /** One DM sidebar entry per unique school instructor/manager, paired with any existing 1:1 DM channel. */
  readonly instructorDmItems = computed(() => {
    const dms = this.dmChannels();
    const myIds = this.myMemberDocIds();
    return this.schoolInstructors().map((instructor) => {
      const existing =
        dms.find(
          (ch) =>
            ch.participantMemberDocIds?.includes(instructor.memberDocId) ||
            ch.instructorMemberDocId === instructor.memberDocId ||
            myIds.some((myId) => ch.docId === buildDirectDmChannelId(myId, instructor.memberDocId)),
        ) || null;
      return { instructor, channel: existing };
    });
  });

  /** Additional existing 1:1 DM channels not already represented in `instructorDmItems` (e.g. student DMs for instructors). */
  readonly otherDmChannels = computed(() => {
    const listedIds = new Set(
      this.instructorDmItems()
        .map((item) => item.channel?.docId)
        .filter((id): id is string => Boolean(id)),
    );
    return this.dmChannels().filter((ch) => !listedIds.has(ch.docId));
  });

  // Optimistically retained newly created channels/DMs so activeChannel() stays resolved
  // even if a partial snapshot from Firestore arrives before the secondary DM query settles.
  private readonly optimisticChannels = signal<Record<string, SchoolChatChannel>>({});

  readonly activeChannel = computed<SchoolChatChannel | null>(() => {
    const id = this.selectedChannelId();
    if (!id) return null;
    return this.channels().find((c) => c.docId === id) || this.optimisticChannels()[id] || null;
  });

  readonly activeThread = computed<SchoolChatThread | null>(() => {
    const id = this.selectedThreadId();
    if (!id) return null;
    return this.threads().find((t) => t.docId === id) || null;
  });

  readonly activeChannelSubscribed = computed(() => {
    const ch = this.activeChannel();
    if (!ch) return true;
    return isChannelSubscribed(ch, this.memberState());
  });

  readonly canPostInActiveChannel = computed(() => {
    const ch = this.activeChannel();
    if (!ch || ch.archived) return false;
    if (ch.kind === SchoolChatChannelKind.StudentDm) return true;
    if (ch.postingPolicy === SchoolChatPostingPolicy.ManagersOnly) {
      return this.isManagerOrAdmin();
    }
    return true;
  });

  readonly canRenameActiveThread = computed(() => {
    const thr = this.activeThread();
    if (!thr) return false;
    if (this.isManagerOrAdmin()) return true;
    return this.myMemberDocIds().includes(thr.starterMemberDocId);
  });

  readonly composerReplyPreview = computed<ChatComposerReplyPreview | null>(() => {
    const rep = this.replyingTo();
    if (!rep) return null;
    return {
      authorName: rep.authorName,
      snippet: rep.snippet,
      quotedText: rep.quotedText,
    };
  });

  /**
   * Server messages visible to the current viewer:
   * - Active (non-deleted) messages are visible to everyone in the channel.
   * - Soft-deleted tombstones are HIDDEN from other users; only the message
   *   author (for 30-day undelete) and school managers / HQ admins see them.
   */
  readonly visibleServerMessages = computed<SchoolChatMessage[]>(() => {
    const server = this.messages();
    const isMgrOrAdmin = this.isManagerOrAdmin();
    const myIds = new Set(this.myMemberDocIds());
    return server.filter((msg) => {
      if (!msg.deleted) return true;
      return isMgrOrAdmin || myIds.has(msg.authorMemberDocId);
    });
  });

  readonly hiddenOlderCount = computed(() =>
    Math.max(0, this.visibleServerMessages().length - this.visibleMessageLimit()),
  );

  readonly displayedMessages = computed<
    Array<{
      msg: SchoolChatMessage;
      isPending: boolean;
      deliveryState: ChatMessageDeliveryState;
      deliveryError: string;
    }>
  >(() => {
    const visible = this.visibleServerMessages();
    const limit = this.visibleMessageLimit();
    const windowed = visible.length > limit ? visible.slice(visible.length - limit) : visible;

    const schoolDocId = this.activeSchoolDocId();
    const channelId = this.selectedChannelId();
    const threadId = this.selectedThreadId();
    const allServerClientIds = new Set(
      this.messages()
        .map((m) => m.clientMessageId)
        .filter((id): id is string => Boolean(id)),
    );

    const outboxItems =
      schoolDocId && channelId && threadId
        ? this.outbox
            .getThreadItems(schoolDocId, channelId, threadId)
            .filter((item) => !allServerClientIds.has(item.clientMessageId))
        : [];

    return [
      ...windowed.map((msg) => ({
        msg,
        isPending: false,
        deliveryState: 'sent' as ChatMessageDeliveryState,
        deliveryError: '',
      })),
      ...outboxItems.map((item) => ({
        msg: outboxItemToOptimisticMessage(item),
        isPending: item.status === 'sending',
        deliveryState: item.status as ChatMessageDeliveryState,
        deliveryError: item.lastError || '',
      })),
    ];
  });

  /** Queued/sending opening messages for an empty 1:1 DM (e.g. sent while offline). */
  readonly pendingChannelDmMessages = computed(() => {
    const schoolDocId = this.activeSchoolDocId();
    const channelId = this.selectedChannelId();
    if (!schoolDocId || !channelId) return [];
    return this.outbox.getChannelNewThreadItems(schoolDocId, channelId).map((item) => ({
      msg: outboxItemToOptimisticMessage(item),
      isPending: item.status === 'sending',
      deliveryState: item.status as ChatMessageDeliveryState,
      deliveryError: item.lastError || '',
    }));
  });

  readonly filteredStudentsForDm = computed(() => {
    const q = this.dmStudentSearch().trim().toLowerCase();
    const list = this.schoolStudents();
    if (!q) return list;
    return list.filter(
      (m) =>
        (m.name || '').toLowerCase().includes(q) ||
        (m.memberId || '').toLowerCase().includes(q) ||
        (m.emails || []).some((e) => e.toLowerCase().includes(q)),
    );
  });

  readonly canSubmitNewTopic = computed(
    () =>
      !this.isCreatingTopic() &&
      !this.isUploading() &&
      (this.newTopicBody().trim().length > 0 || this.newTopicAttachments().length > 0),
  );

  constructor() {
    // Sync URL route params -> selected school / channel / thread / mobile pane
    effect(() => {
      const rSchool = this.routeSchoolDocId();
      const rChannel = this.routeChannelId();
      const rThread = this.routeThreadId();
      if (rSchool) {
        this.selectedSchoolDocId.set(rSchool);
      }
      if (rChannel) {
        this.selectedChannelId.set(rChannel);
      }
      if (rThread) {
        this.selectedThreadId.set(rThread);
        this.mobilePane.set('messages');
      } else if (rChannel) {
        this.selectedThreadId.set('');
        this.mobilePane.set('threads');
      } else {
        this.selectedThreadId.set('');
        this.mobilePane.set('channels');
      }
    });

    // Ensure a default school is selected when accessibleSchools loads
    effect(() => {
      const schoolDocId = this.activeSchoolDocId();
      if (schoolDocId && !this.selectedSchoolDocId()) {
        this.selectedSchoolDocId.set(schoolDocId);
      }
    });

    // Level 1: Watch channels & member state for active school (keyed strictly on primitive IDs)
    effect(() => {
      const schoolDocId = this.activeSchoolDocId();
      const isMgr = this.isManagerOrAdmin();
      const memberIdsKey = this.myMemberDocIdsKey();
      const memberDocId = this.activeMemberDocId();

      untracked(() => {
        this.channelsUnsub?.();
        this.channelsUnsub = null;
        this.memberStateUnsub?.();
        this.memberStateUnsub = null;

        if (!schoolDocId) {
          this.channels.set([]);
          this.memberState.set(null);
          this.isLoadingChannels.set(false);
          return;
        }

        const memberIds = memberIdsKey ? memberIdsKey.split(',') : [];
        this.isLoadingChannels.set(true);

        this.channelsUnsub = this.chatService.watchSchoolChannels(
          schoolDocId,
          isMgr,
          memberIds,
          (list) => {
            this.channels.set(list);
            this.isLoadingChannels.set(false);

            // Only pick a default channel when NO channel is selected yet.
            // Never clobber an explicit selection (e.g. a newly opened DM or deep-linked channel)
            // while secondary DM queries are still settling.
            const currentId = this.selectedChannelId();
            if (!currentId) {
              const routeCh = this.routeChannelId();
              const preferred =
                (routeCh && list.find((c) => c.docId === routeCh)) ||
                list.find((c) => c.docId === 'general' && !c.archived) ||
                list.find((c) => c.kind === SchoolChatChannelKind.Channel && !c.archived) ||
                list[0];
              if (preferred) {
                this.selectedChannelId.set(preferred.docId);
              }
            }
          },
          (err) => {
            this.isLoadingChannels.set(false);
            this.errorMessage.set(err.message || 'Could not load chat channels.');
          },
        );

        if (memberDocId) {
          this.memberStateUnsub = this.chatService.watchMemberState(
            schoolDocId,
            memberDocId,
            (state) => this.memberState.set(state),
          );
        }
      });
    });

    // Level 2: Watch threads in the active channel (keyed strictly on primitive IDs)
    effect(() => {
      const schoolDocId = this.activeSchoolDocId();
      const channelId = this.selectedChannelId();

      untracked(() => {
        this.threadsUnsub?.();
        this.threadsUnsub = null;

        if (!schoolDocId || !channelId) {
          this.threads.set([]);
          this.isLoadingThreads.set(false);
          return;
        }

        this.isLoadingThreads.set(true);
        this.threadsUnsub = this.chatService.watchChannelThreads(
          schoolDocId,
          channelId,
          (list) => {
            this.threads.set(list);
            this.isLoadingThreads.set(false);
          },
          (err) => {
            this.isLoadingThreads.set(false);
            this.errorMessage.set(err.message || 'Could not load topics.');
          },
        );
      });
    });

    // Auto-select newly created thread when a queued/in-flight empty-DM message finishes sending
    const unsubThreadCreated = this.outbox.onThreadCreated((thread) => {
      if (
        thread.schoolDocId === this.activeSchoolDocId() &&
        thread.channelId === this.selectedChannelId()
      ) {
        this.threads.update((prev) =>
          prev.some((t) => t.docId === thread.docId) ? prev : [thread, ...prev],
        );
        if (!this.selectedThreadId()) {
          this.selectThread(thread);
        }
      }
    });

    // Level 3: Watch messages in the active thread (keyed strictly on primitive IDs)
    effect(() => {
      const schoolDocId = this.activeSchoolDocId();
      const channelId = this.selectedChannelId();
      const threadId = this.selectedThreadId();

      untracked(() => {
        this.messagesUnsub?.();
        this.messagesUnsub = null;
        this.visibleMessageLimit.set(SchoolChatComponent.INITIAL_VISIBLE_MESSAGES);
        this.replyingTo.set(null);
        this.isEditingThreadTitle.set(false);

        if (!schoolDocId || !channelId || !threadId) {
          this.messages.set([]);
          this.isLoadingMessages.set(false);
          return;
        }

        this.isLoadingMessages.set(true);
        this.messagesUnsub = this.chatService.watchThreadMessages(
          schoolDocId,
          channelId,
          threadId,
          (list) => {
            const prevCount = this.messages().length;
            this.messages.set(list);
            this.isLoadingMessages.set(false);
            this.outbox.reconcileWithServerMessages(schoolDocId, channelId, threadId, list);
            this.resolveAttachmentUrls(list);
            this.resolveDeletedSnapshots(schoolDocId, channelId, threadId, list);
            if (list.length > prevCount) {
              this.scrollToBottom();
            }
            this.markActiveThreadReadIfNeeded(schoolDocId, channelId, threadId, list);
          },
          (err) => {
            this.isLoadingMessages.set(false);
            this.errorMessage.set(err.message || 'Could not load messages.');
          },
        );
      });
    });

    // Update page header title
    effect(() => {
      const entry = this.activeSchoolEntry();
      const channel = this.activeChannel();
      const thread = this.activeThread();
      if (entry && channel && thread) {
        const chLabel = this.channelDisplayTitle(channel);
        this.titleLoaded.emit(`${chLabel} · ${thread.title}`);
      } else if (entry && channel) {
        this.titleLoaded.emit(`${entry.school.schoolName} · ${this.channelDisplayTitle(channel)}`);
      } else if (entry) {
        this.titleLoaded.emit(`${entry.school.schoolName} Chat`);
      } else {
        this.titleLoaded.emit('School Chat');
      }
    });

    this.destroyRef.onDestroy(() => {
      unsubThreadCreated();
      this.channelsUnsub?.();
      this.memberStateUnsub?.();
      this.threadsUnsub?.();
      this.messagesUnsub?.();
      if (this.highlightTimer) clearTimeout(this.highlightTimer);
    });
  }

  loadOlderMessages(): void {
    this.visibleMessageLimit.update((n) => n + SchoolChatComponent.INITIAL_VISIBLE_MESSAGES);
  }

  channelDisplayTitle(channel: SchoolChatChannel): string {
    if (channel.kind === SchoolChatChannelKind.StudentDm) {
      return getDmCounterpartName(channel, this.myMemberDocIds());
    }
    return `#${channel.name}`;
  }

  onSchoolChange(schoolDocId: string): void {
    this.selectedSchoolDocId.set(schoolDocId);
    this.selectedChannelId.set('');
    this.selectedThreadId.set('');
    this.mobilePane.set('channels');
    this.routingService.navigateTo(this.routingService.hrefForView(Views.SchoolChat));
  }

  selectChannel(channel: SchoolChatChannel): void {
    this.selectedChannelId.set(channel.docId);
    this.selectedThreadId.set('');
    this.mobilePane.set('threads');
    this.errorMessage.set('');
    const schoolDocId = this.activeSchoolEntry()?.school.docId;
    if (schoolDocId) {
      this.routingService.navigateTo(
        this.routingService.hrefForView(Views.SchoolChatChannel, {
          schoolDocId,
          channelId: channel.docId,
        }),
      );
    }
  }

  selectThread(thread: SchoolChatThread): void {
    this.selectedThreadId.set(thread.docId);
    this.mobilePane.set('messages');
    this.errorMessage.set('');
    const schoolDocId = this.activeSchoolEntry()?.school.docId;
    const channel = this.activeChannel();
    if (schoolDocId && channel) {
      this.routingService.navigateTo(
        this.routingService.hrefForView(Views.SchoolChatThread, {
          schoolDocId,
          channelId: channel.docId,
          threadId: thread.docId,
        }),
      );
    }
  }

  backToThreadsList(): void {
    this.selectedThreadId.set('');
    this.mobilePane.set('threads');
    this.errorMessage.set('');
    const schoolDocId = this.activeSchoolEntry()?.school.docId;
    const channel = this.activeChannel();
    if (schoolDocId && channel) {
      this.routingService.navigateTo(
        this.routingService.hrefForView(Views.SchoolChatChannel, {
          schoolDocId,
          channelId: channel.docId,
        }),
      );
    }
  }

  backToChannelsList(): void {
    this.mobilePane.set('channels');
  }

  isChannelUnreadForMe(channel: SchoolChatChannel): boolean {
    return isChannelUnread(channel, this.myMemberDocIds(), this.memberState());
  }

  isThreadUnreadForMe(thread: SchoolChatThread): boolean {
    return isThreadUnread(thread, this.myMemberDocIds(), this.memberState());
  }

  isChannelSubscribedForMe(channel: SchoolChatChannel): boolean {
    return isChannelSubscribed(channel, this.memberState());
  }

  // -------------------------------------------------------------------------
  // Level 2: Create New Topic / Thread
  // -------------------------------------------------------------------------

  openNewTopicModal(): void {
    if (!this.canPostInActiveChannel()) return;
    this.newTopicTitle.set('');
    this.newTopicBody.set('');
    this.newTopicBodyResetKey.update((k) => k + 1);
    this.newTopicAttachments.set([]);
    this.errorMessage.set('');
    this.newTopicModalOpen.set(true);
  }

  closeNewTopicModal(): void {
    this.newTopicModalOpen.set(false);
  }

  async onNewTopicFileSelected(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const files = Array.from(inputEl.files || []);
    inputEl.value = '';
    const entry = this.activeSchoolEntry();
    const channel = this.activeChannel();
    if (!entry || !channel || files.length === 0) return;

    this.isUploading.set(true);
    this.errorMessage.set('');
    try {
      const uploaded: SchoolChatAttachment[] = [];
      const newUrls: Record<string, string> = {};
      for (const file of files) {
        const att = await this.chatService.uploadChatImage(entry.school.docId, channel.docId, file);
        uploaded.push(att);
        const previewUrl = await this.resolveUploadedPreviewUrl(att, file);
        if (previewUrl) newUrls[att.storagePath] = previewUrl;
      }
      if (Object.keys(newUrls).length > 0) {
        this.attachmentUrls.update((prev) => ({ ...prev, ...newUrls }));
      }
      this.newTopicAttachments.update((prev) => [...prev, ...uploaded]);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Image upload failed.');
    } finally {
      this.isUploading.set(false);
    }
  }

  removeNewTopicAttachment(id: string): void {
    this.newTopicAttachments.update((prev) => prev.filter((a) => a.id !== id));
  }

  async submitNewTopic(): Promise<void> {
    const entry = this.activeSchoolEntry();
    const channel = this.activeChannel();
    if (!entry || !channel || !this.canSubmitNewTopic()) return;

    this.isCreatingTopic.set(true);
    this.errorMessage.set('');
    try {
      const res = await this.chatService.createThread({
        schoolDocId: entry.school.docId,
        channelId: channel.docId,
        title: this.newTopicTitle().trim() || undefined,
        bodyText: this.newTopicBody().trim(),
        attachments: this.newTopicAttachments(),
        memberDocId: entry.memberDocId || undefined,
      });
      this.newTopicModalOpen.set(false);
      this.selectThread(res.thread);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Could not start topic.');
    } finally {
      this.isCreatingTopic.set(false);
    }
  }

  // -------------------------------------------------------------------------
  // Level 3: Inline Topic Rename
  // -------------------------------------------------------------------------

  startEditThreadTitle(): void {
    const thr = this.activeThread();
    if (!thr || !this.canRenameActiveThread()) return;
    this.threadTitleDraft.set(thr.title);
    this.isEditingThreadTitle.set(true);
  }

  cancelEditThreadTitle(): void {
    this.isEditingThreadTitle.set(false);
  }

  async saveThreadTitle(): Promise<void> {
    const entry = this.activeSchoolEntry();
    const channel = this.activeChannel();
    const thr = this.activeThread();
    const nextTitle = this.threadTitleDraft().trim();
    if (!entry || !channel || !thr || !nextTitle) return;
    if (nextTitle === thr.title) {
      this.isEditingThreadTitle.set(false);
      return;
    }

    this.isSavingThreadTitle.set(true);
    this.errorMessage.set('');
    try {
      await this.chatService.updateThreadTitle({
        schoolDocId: entry.school.docId,
        channelId: channel.docId,
        threadId: thr.docId,
        title: nextTitle,
      });
      this.isEditingThreadTitle.set(false);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Could not rename topic.');
    } finally {
      this.isSavingThreadTitle.set(false);
    }
  }

  // -------------------------------------------------------------------------
  // Level 3: Reply, Quote, Backlink Jump & Message Sending
  // -------------------------------------------------------------------------

  onReplyToMessage(ev: ChatReplyRequestEvent): void {
    if (!this.canPostInActiveChannel()) return;
    this.replyingTo.set({
      messageId: ev.message.docId,
      authorName: ev.message.authorName || 'Member',
      snippet: makeChatPreview(ev.message.bodyText, ev.message.attachments.length, 140),
      quotedText: ev.quotedText,
    });
    setTimeout(() => this.composerRef?.focus(), 0);
  }

  clearReplyTo(): void {
    this.replyingTo.set(null);
  }

  onJumpToMessage(ev: ChatJumpToMessageEvent): void {
    if (!ev.messageId) return;
    if (this.highlightTimer) clearTimeout(this.highlightTimer);

    // If the referenced message is above the current render window, expand the window to include it
    const visible = this.visibleServerMessages();
    const targetIdx = visible.findIndex((m) => m.docId === ev.messageId);
    if (targetIdx >= 0) {
      const needed = visible.length - targetIdx;
      if (needed > this.visibleMessageLimit()) {
        this.visibleMessageLimit.set(needed + 10);
      }
    }

    this.highlightedMessageId.set(ev.messageId);
    this.highlightedQuoteText.set(ev.quotedText || '');

    const scrollNow = () => {
      const container = this.messageListEl?.nativeElement;
      const target = container?.querySelector(`[data-message-id="${ev.messageId}"]`);
      if (target && typeof target.scrollIntoView === 'function') {
        try {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } catch {
          // Ignore in jsdom
        }
      }
    };
    scrollNow();
    setTimeout(scrollNow, 40);

    this.highlightTimer = setTimeout(() => {
      this.highlightedMessageId.set('');
      this.highlightedQuoteText.set('');
    }, 3800);
  }

  private async resolveUploadedPreviewUrl(
    att: SchoolChatAttachment,
    file: File,
  ): Promise<string> {
    const cached =
      typeof this.chatService.getCachedAttachmentUrl === 'function'
        ? this.chatService.getCachedAttachmentUrl(att.storagePath)
        : undefined;
    if (cached) return cached;
    if (typeof this.chatService.getAttachmentUrl === 'function') {
      try {
        const fetched = await this.chatService.getAttachmentUrl(att.storagePath);
        if (fetched) return fetched;
      } catch {
        // Fall through to local object URL
      }
    }
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try {
        return URL.createObjectURL(file);
      } catch {
        // Ignore in environments without object URL support
      }
    }
    return '';
  }

  async onFilesSelected(fileList: FileList): Promise<void> {
    const files = Array.from(fileList);
    const entry = this.activeSchoolEntry();
    const channel = this.activeChannel();
    if (!entry || !channel || files.length === 0) return;

    this.isUploading.set(true);
    this.errorMessage.set('');
    try {
      const uploaded: SchoolChatAttachment[] = [];
      const newUrls: Record<string, string> = {};
      for (const file of files) {
        const att = await this.chatService.uploadChatImage(entry.school.docId, channel.docId, file);
        uploaded.push(att);
        const previewUrl = await this.resolveUploadedPreviewUrl(att, file);
        if (previewUrl) newUrls[att.storagePath] = previewUrl;
      }
      if (Object.keys(newUrls).length > 0) {
        this.attachmentUrls.update((prev) => ({ ...prev, ...newUrls }));
      }
      this.pendingAttachments.update((prev) => [...prev, ...uploaded]);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Image upload failed.');
    } finally {
      this.isUploading.set(false);
    }
  }

  removePendingAttachment(id: string): void {
    this.pendingAttachments.update((prev) => prev.filter((a) => a.id !== id));
  }

  onPreviewPendingAttachment(chip: ChatComposerAttachmentChip): void {
    const att = this.pendingAttachments().find((a) => a.id === chip.id);
    const url = chip.previewUrl || (att ? this.attachmentUrls()[att.storagePath] : '');
    if (url) {
      this.lightboxImage.set({ url, fileName: chip.fileName });
    }
  }

  async sendMessage(): Promise<void> {
    const entry = this.activeSchoolEntry();
    const channel = this.activeChannel();
    const threadId = this.selectedThreadId();
    if (!entry || !channel || !threadId || !this.canPostInActiveChannel()) return;

    const bodyText = this.draftText().trim();
    const attachments = this.pendingAttachments();
    if (!bodyText && attachments.length === 0) return;

    const replyTarget = this.replyingTo();
    const user = this.firebaseState.user();
    const optimisticReplyRef: SchoolChatReplyRef | undefined = replyTarget
      ? {
          messageId: replyTarget.messageId,
          authorName: replyTarget.authorName,
          snippet: replyTarget.snippet,
          ...(replyTarget.quotedText ? { quotedText: replyTarget.quotedText } : {}),
        }
      : undefined;

    this.draftText.set('');
    this.draftResetKey.update((k) => k + 1);
    this.pendingAttachments.set([]);
    this.replyingTo.set(null);
    this.errorMessage.set('');
    this.scrollToBottom();

    await this.outbox.enqueueReply({
      schoolDocId: entry.school.docId,
      channelId: channel.docId,
      threadId,
      bodyText,
      attachments,
      ...(optimisticReplyRef ? { replyTo: optimisticReplyRef } : {}),
      memberDocId: entry.memberDocId || undefined,
      authorMemberDocId: entry.memberDocId || user?.member?.docId || '',
      authorName: user?.member?.name || user?.firebaseUser?.email || 'You',
      authorRole: this.isManagerOrAdmin()
        ? SchoolChatAuthorRole.Manager
        : SchoolChatAuthorRole.Student,
    });
  }

  async onRetryPendingMessage(clientMessageId: string): Promise<void> {
    this.errorMessage.set('');
    await this.outbox.retryItem(clientMessageId);
  }

  async onDiscardPendingMessage(clientMessageId: string): Promise<void> {
    await this.outbox.discardItem(clientMessageId);
  }

  async onToggleReaction(ev: ChatReactionToggleEvent): Promise<void> {
    const entry = this.activeSchoolEntry();
    const channel = this.activeChannel();
    const threadId = this.selectedThreadId();
    if (!entry || !channel || !threadId) return;
    try {
      await this.chatService.toggleReaction({
        schoolDocId: entry.school.docId,
        channelId: channel.docId,
        threadId,
        messageId: ev.messageId,
        emoji: ev.emoji,
        memberDocId: entry.memberDocId || undefined,
      });
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to update reaction.');
    }
  }

  async onSaveMessageEdit(ev: ChatMessageEditEvent): Promise<void> {
    const entry = this.activeSchoolEntry();
    const channel = this.activeChannel();
    const threadId = this.selectedThreadId();
    if (!entry || !channel || !threadId) return;
    this.savingEditMessageId.set(ev.messageId);
    this.errorMessage.set('');
    try {
      await this.chatService.editMessage({
        schoolDocId: entry.school.docId,
        channelId: channel.docId,
        threadId,
        messageId: ev.messageId,
        bodyText: ev.bodyText,
      });
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to edit message.');
    } finally {
      this.savingEditMessageId.set('');
    }
  }

  async onDeleteMessage(messageId: string): Promise<void> {
    const entry = this.activeSchoolEntry();
    const channel = this.activeChannel();
    const threadId = this.selectedThreadId();
    if (!entry || !channel || !threadId) return;
    this.deletingMessageId.set(messageId);
    this.errorMessage.set('');
    try {
      await this.chatService.deleteMessage({
        schoolDocId: entry.school.docId,
        channelId: channel.docId,
        threadId,
        messageId,
      });
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to delete message.');
    } finally {
      this.deletingMessageId.set('');
    }
  }

  async onRestoreMessage(messageId: string): Promise<void> {
    const entry = this.activeSchoolEntry();
    const channel = this.activeChannel();
    const threadId = this.selectedThreadId();
    if (!entry || !channel || !threadId) return;
    this.restoringMessageId.set(messageId);
    this.errorMessage.set('');
    try {
      await this.chatService.restoreMessage({
        schoolDocId: entry.school.docId,
        channelId: channel.docId,
        threadId,
        messageId,
      });
      this.deletedSnapshots.update((prev) => {
        const next = { ...prev };
        delete next[messageId];
        return next;
      });
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Failed to restore message.');
    } finally {
      this.restoringMessageId.set('');
    }
  }

  async toggleActiveChannelSubscription(): Promise<void> {
    const entry = this.activeSchoolEntry();
    const channel = this.activeChannel();
    if (!entry || !channel || this.isTogglingSubscription()) return;
    const next = !this.activeChannelSubscribed();
    this.isTogglingSubscription.set(true);
    this.errorMessage.set('');
    try {
      await this.chatService.updateSubscription({
        schoolDocId: entry.school.docId,
        channelId: channel.docId,
        subscribed: next,
        memberDocId: entry.memberDocId || undefined,
      });
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Could not update notifications.');
    } finally {
      this.isTogglingSubscription.set(false);
    }
  }

  /** Sends the opening message directly from the pinned composer inside an empty 1:1 DM (outbox-backed). */
  async sendFirstDmMessage(): Promise<void> {
    const entry = this.activeSchoolEntry();
    const channel = this.activeChannel();
    if (!entry || !channel || !this.canPostInActiveChannel()) return;

    const bodyText = this.draftText().trim();
    const attachments = this.pendingAttachments();
    if (!bodyText && attachments.length === 0) return;

    const user = this.firebaseState.user();
    this.draftText.set('');
    this.draftResetKey.update((k) => k + 1);
    this.pendingAttachments.set([]);
    this.errorMessage.set('');

    await this.outbox.enqueueNewThread({
      schoolDocId: entry.school.docId,
      channelId: channel.docId,
      bodyText,
      attachments,
      memberDocId: entry.memberDocId || undefined,
      authorMemberDocId: entry.memberDocId || user?.member?.docId || '',
      authorName: user?.member?.name || user?.firebaseUser?.email || 'You',
      authorRole: this.isManagerOrAdmin()
        ? SchoolChatAuthorRole.Manager
        : SchoolChatAuthorRole.Student,
    });
  }

  // -------------------------------------------------------------------------
  // Level 1: Direct Messages & Channel Management
  // -------------------------------------------------------------------------

  private upsertLocalChannel(channel: SchoolChatChannel): void {
    this.optimisticChannels.update((prev) => ({ ...prev, [channel.docId]: channel }));
    this.channels.update((prev) => {
      if (prev.some((c) => c.docId === channel.docId)) {
        return prev.map((c) => (c.docId === channel.docId ? channel : c));
      }
      return [...prev, channel];
    });
  }

  async openDmWithInstructor(
    instructor: SchoolChatInstructorEntry,
    existingChannel: SchoolChatChannel | null,
  ): Promise<void> {
    if (existingChannel) {
      this.selectChannel(existingChannel);
      return;
    }
    const entry = this.activeSchoolEntry();
    if (!entry) return;
    this.isStartingDm.set(true);
    this.errorMessage.set('');
    try {
      const res = await this.chatService.ensureStudentDm({
        schoolDocId: entry.school.docId,
        instructorMemberDocId: instructor.memberDocId,
        memberDocId: entry.memberDocId || undefined,
      });
      this.upsertLocalChannel(res.channel);
      this.selectChannel(res.channel);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Could not start direct message.');
    } finally {
      this.isStartingDm.set(false);
    }
  }

  async openManagerDmPicker(): Promise<void> {
    const entry = this.activeSchoolEntry();
    if (!entry) return;
    this.dmPickerOpen.set(true);
    this.dmStudentSearch.set('');
    this.isLoadingStudents.set(true);
    try {
      const list = await this.chatService.getSchoolStudents(entry.school.docId);
      this.schoolStudents.set(list);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Could not load students.');
    } finally {
      this.isLoadingStudents.set(false);
    }
  }

  closeManagerDmPicker(): void {
    this.dmPickerOpen.set(false);
  }

  async startDmWithStudent(student: Member): Promise<void> {
    const entry = this.activeSchoolEntry();
    if (!entry) return;
    this.isStartingDm.set(true);
    this.errorMessage.set('');
    try {
      const res = await this.chatService.ensureStudentDm({
        schoolDocId: entry.school.docId,
        studentMemberDocId: student.docId,
        memberDocId: entry.memberDocId || undefined,
      });
      this.dmPickerOpen.set(false);
      this.upsertLocalChannel(res.channel);
      this.selectChannel(res.channel);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Could not open direct message.');
    } finally {
      this.isStartingDm.set(false);
    }
  }

  openNewChannelModal(): void {
    this.editingChannelId.set('');
    this.channelNameInput.set('');
    this.channelDescInput.set('');
    this.channelPolicyInput.set(SchoolChatPostingPolicy.Everyone);
    this.channelDefaultSubInput.set(true);
    this.channelModalOpen.set(true);
  }

  openEditChannelModal(channel: SchoolChatChannel): void {
    this.editingChannelId.set(channel.docId);
    this.channelNameInput.set(channel.name);
    this.channelDescInput.set(channel.description || '');
    this.channelPolicyInput.set(channel.postingPolicy);
    this.channelDefaultSubInput.set(channel.defaultSubscribed);
    this.channelModalOpen.set(true);
  }

  closeChannelModal(): void {
    this.channelModalOpen.set(false);
  }

  async submitChannelModal(): Promise<void> {
    const entry = this.activeSchoolEntry();
    const name = this.channelNameInput().trim();
    if (!entry || !name) return;
    this.isSavingChannel.set(true);
    this.errorMessage.set('');
    try {
      const res = await this.chatService.saveChannel({
        schoolDocId: entry.school.docId,
        channelId: this.editingChannelId() || undefined,
        name,
        description: this.channelDescInput().trim(),
        postingPolicy: this.channelPolicyInput(),
        defaultSubscribed: this.channelDefaultSubInput(),
      });
      this.channelModalOpen.set(false);
      this.upsertLocalChannel(res.channel);
      this.selectChannel(res.channel);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Could not save channel.');
    } finally {
      this.isSavingChannel.set(false);
    }
  }

  isOwnMessage(msg: SchoolChatMessage): boolean {
    return this.myMemberDocIds().includes(msg.authorMemberDocId);
  }

  canEditMessage(msg: SchoolChatMessage): boolean {
    return !msg.deleted && this.isOwnMessage(msg);
  }

  canDeleteMessage(msg: SchoolChatMessage): boolean {
    return !msg.deleted && (this.isOwnMessage(msg) || this.isManagerOrAdmin());
  }

  canRestoreMessage(msg: SchoolChatMessage): boolean {
    if (!msg.deleted) return false;
    if (msg.purgeAfterAt && msg.purgeAfterAt <= new Date().toISOString()) {
      return false;
    }
    if (this.isManagerOrAdmin()) return true;
    if (!this.isOwnMessage(msg)) return false;
    return !msg.deletedByMemberDocId || this.myMemberDocIds().includes(msg.deletedByMemberDocId);
  }

  private resolveAttachmentUrls(messages: SchoolChatMessage[]): void {
    const existing = this.attachmentUrls();
    const syncHits: Record<string, string> = {};
    const toFetch: string[] = [];
    const seen = new Set<string>();

    for (const msg of messages) {
      for (const att of msg.attachments || []) {
        const path = att.storagePath;
        if (!path || existing[path] || seen.has(path)) continue;
        seen.add(path);
        const cached =
          typeof this.chatService.getCachedAttachmentUrl === 'function'
            ? this.chatService.getCachedAttachmentUrl(path)
            : undefined;
        if (cached) {
          syncHits[path] = cached;
        } else {
          toFetch.push(path);
        }
      }
    }

    if (Object.keys(syncHits).length > 0) {
      this.attachmentUrls.update((prev) => ({ ...prev, ...syncHits }));
    }

    if (toFetch.length === 0) return;

    void Promise.allSettled(
      toFetch.map(async (path) => ({
        path,
        url: await this.chatService.getAttachmentUrl(path),
      })),
    ).then((results) => {
      const batch: Record<string, string> = {};
      for (const r of results) {
        if (r.status === 'fulfilled' && r.value.url) {
          batch[r.value.path] = r.value.url;
        }
      }
      if (Object.keys(batch).length > 0) {
        this.attachmentUrls.update((prev) => ({ ...prev, ...batch }));
      }
    });
  }

  private resolveDeletedSnapshots(
    schoolDocId: string,
    channelId: string,
    threadId: string,
    messages: SchoolChatMessage[],
  ): void {
    if (typeof this.chatService.getDeletedMessageSnapshot !== 'function') return;
    const isMgrOrAdmin = this.isManagerOrAdmin();
    const myIds = new Set(this.myMemberDocIds());
    const existing = this.deletedSnapshots();
    const targets = messages.filter(
      (m) =>
        m.deleted &&
        !(m.docId in existing) &&
        (isMgrOrAdmin || myIds.has(m.authorMemberDocId)),
    );
    if (targets.length === 0) return;

    void Promise.allSettled(
      targets.map(async (m) => ({
        id: m.docId,
        snap: await this.chatService.getDeletedMessageSnapshot(
          schoolDocId,
          channelId,
          threadId,
          m.docId,
        ),
      })),
    ).then((results) => {
      const patch: Record<string, SchoolChatDeletedSnapshot | null> = {};
      const snapMsgs: SchoolChatMessage[] = [];
      for (const r of results) {
        if (r.status === 'fulfilled') {
          patch[r.value.id] = r.value.snap;
          if (r.value.snap?.attachments?.length) {
            snapMsgs.push({ attachments: r.value.snap.attachments } as SchoolChatMessage);
          }
        }
      }
      if (Object.keys(patch).length > 0) {
        this.deletedSnapshots.update((prev) => ({ ...prev, ...patch }));
      }
      if (snapMsgs.length > 0) {
        this.resolveAttachmentUrls(snapMsgs);
      }
    });
  }

  private markActiveThreadReadIfNeeded(
    schoolDocId: string,
    channelId: string,
    threadId: string,
    messages: SchoolChatMessage[],
  ): void {
    const latest = messages[messages.length - 1];
    if (!latest?.createdAt) return;
    // Skip redundant Cloud Function calls when the latest message is ours or already read
    if (this.myMemberDocIds().includes(latest.authorMemberDocId)) return;
    const state = this.memberState();
    const threadKey = buildThreadReadKey(channelId, threadId);
    const lastReadAt =
      state?.lastReadAtByThread?.[threadKey] || state?.lastReadAtByChannel?.[channelId];
    if (lastReadAt && latest.createdAt <= lastReadAt) return;

    const key = `${schoolDocId}/${channelId}/${threadId}/${latest.createdAt}`;
    if (this.lastMarkedReadKey === key) return;
    this.lastMarkedReadKey = key;

    const memberDocId = this.activeMemberDocId();
    void this.chatService
      .markRead({
        schoolDocId,
        channelId,
        threadId,
        memberDocId: memberDocId || undefined,
      })
      .catch(() => {
        // Non-critical background read-receipt update
      });
  }

  private scrollToBottom(): void {
    setTimeout(() => {
      const el = this.messageListEl?.nativeElement;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    }, 30);
  }
}
