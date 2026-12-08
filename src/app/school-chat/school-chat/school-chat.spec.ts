/* school-chat.spec.ts
 *
 * Unit tests for 3-level SchoolChatComponent:
 * - Level 1 channels -> Level 2 topics list -> Level 3 messages timeline
 * - Starting a new topic, replying with a quote, jumping to backlinks, and toggling subscriptions
 * - Enforcing managers_only channels vs everyone channels
 */

import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal, WritableSignal } from '@angular/core';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SchoolChatComponent } from './school-chat';
import { SchoolChatService, SchoolChatAccessEntry } from '../school-chat.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { IdbStorageService } from '../../idb-storage.service';
import { NetworkStateService } from '../../network-state.service';
import { RoutingService } from '../../routing.service';
import { Views } from '../../app.config';
import { initSchool } from '../../../../functions/src/data-model/schools';
import {
  SchoolChatAuthorRole,
  SchoolChatChannel,
  SchoolChatChannelKind,
  SchoolChatMemberState,
  SchoolChatMessage,
  SchoolChatPostingPolicy,
  SchoolChatThread,
} from '../../../../functions/src/data-model/school-chat';

describe('SchoolChatComponent (3-level hierarchy)', () => {
  let fixture: ComponentFixture<SchoolChatComponent>;
  let component: SchoolChatComponent;

  const parisSchool = {
    ...initSchool(),
    docId: 'sch_paris',
    schoolId: 'FR_PARIS',
    schoolName: 'Paris ILC',
    chatEnabled: true,
  };

  const sampleChannels: SchoolChatChannel[] = [
    {
      docId: 'class-updates',
      schoolDocId: 'sch_paris',
      schoolId: 'FR_PARIS',
      schoolName: 'Paris ILC',
      kind: SchoolChatChannelKind.Channel,
      name: 'class-updates',
      description: 'Official instructor updates',
      postingPolicy: SchoolChatPostingPolicy.ManagersOnly,
      defaultSubscribed: true,
      sortOrder: 0,
      archived: false,
      threadCount: 1,
      messageCount: 1,
      createdAt: '2026-12-06T10:00:00.000Z',
    },
    {
      docId: 'general',
      schoolDocId: 'sch_paris',
      schoolId: 'FR_PARIS',
      schoolName: 'Paris ILC',
      kind: SchoolChatChannelKind.Channel,
      name: 'general',
      description: 'General discussion',
      postingPolicy: SchoolChatPostingPolicy.Everyone,
      defaultSubscribed: true,
      sortOrder: 1,
      archived: false,
      threadCount: 1,
      messageCount: 2,
      createdAt: '2026-12-06T10:00:00.000Z',
    },
  ];

  const sampleThreads: SchoolChatThread[] = [
    {
      docId: 'thr_1',
      schoolDocId: 'sch_paris',
      channelId: 'general',
      title: 'Where is tonight class?',
      starterMemberDocId: 'm_alice',
      starterName: 'Alice Student',
      starterRole: SchoolChatAuthorRole.Student,
      firstMessagePreview: 'Meet at North Gate?',
      lastMessageAt: '2026-12-06T12:00:00.000Z',
      lastMessagePreview: 'Yes, north gate at 7pm!',
      lastMessageAuthorName: 'Lucas Manager',
      lastMessageAuthorMemberDocId: 'm_mgr',
      messageCount: 2,
      archived: false,
      createdAt: '2026-12-06T11:30:00.000Z',
    },
  ];

  const sampleMessages: SchoolChatMessage[] = [
    {
      docId: 'msg_1',
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: 'thr_1',
      authorMemberDocId: 'm_mgr',
      authorName: 'Lucas Manager',
      authorRole: SchoolChatAuthorRole.Manager,
      bodyText: 'Yes, meet at the north gate at 7pm!',
      attachments: [],
      reactions: {},
      createdAt: '2026-12-06T12:00:00.000Z',
    },
  ];

  let accessibleSchoolsSignal: WritableSignal<SchoolChatAccessEntry[]>;
  let channelsEmitCb: ((channels: SchoolChatChannel[]) => void) | null;
  let threadsEmitCb: ((threads: SchoolChatThread[]) => void) | null;
  let messagesEmitCb: ((msgs: SchoolChatMessage[]) => void) | null;
  let mockNetwork: {
    isOffline: WritableSignal<boolean>;
    isOnline: WritableSignal<boolean>;
    registerOnlineHandler: (cb: () => Promise<void> | void) => () => void;
    goOffline: () => void;
    goOnline: () => Promise<void>;
  };
  let mockChatService: {
    accessibleChatSchools: WritableSignal<SchoolChatAccessEntry[]>;
    getSchoolInstructors: ReturnType<typeof vi.fn>;
    watchSchoolChannels: ReturnType<typeof vi.fn>;
    watchMemberState: ReturnType<typeof vi.fn>;
    watchChannelThreads: ReturnType<typeof vi.fn>;
    watchThreadMessages: ReturnType<typeof vi.fn>;
    createThread: ReturnType<typeof vi.fn>;
    updateThreadTitle: ReturnType<typeof vi.fn>;
    sendMessage: ReturnType<typeof vi.fn>;
    editMessage: ReturnType<typeof vi.fn>;
    deleteMessage: ReturnType<typeof vi.fn>;
    restoreMessage: ReturnType<typeof vi.fn>;
    getDeletedMessageSnapshot: ReturnType<typeof vi.fn>;
    toggleReaction: ReturnType<typeof vi.fn>;
    updateSubscription: ReturnType<typeof vi.fn>;
    markRead: ReturnType<typeof vi.fn>;
    ensureStudentDm: ReturnType<typeof vi.fn>;
    saveChannel: ReturnType<typeof vi.fn>;
    getSchoolStudents: ReturnType<typeof vi.fn>;
    uploadChatImage: ReturnType<typeof vi.fn>;
    getAttachmentUrl: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    channelsEmitCb = null;
    threadsEmitCb = null;
    messagesEmitCb = null;
    const onlineHandlers: Array<() => Promise<void> | void> = [];
    const isOfflineSig = signal(false);
    const isOnlineSig = signal(true);
    mockNetwork = {
      isOffline: isOfflineSig,
      isOnline: isOnlineSig,
      registerOnlineHandler: (cb) => {
        onlineHandlers.push(cb);
        return () => {
          const idx = onlineHandlers.indexOf(cb);
          if (idx >= 0) onlineHandlers.splice(idx, 1);
        };
      },
      goOffline: () => {
        isOfflineSig.set(true);
        isOnlineSig.set(false);
      },
      goOnline: async () => {
        isOfflineSig.set(false);
        isOnlineSig.set(true);
        for (const h of [...onlineHandlers]) {
          await h();
        }
      },
    };
    const idbStore = new Map<string, unknown>();
    const mockIdb = {
      get: vi.fn(async (key: string) => idbStore.get(key)),
      set: vi.fn(async (key: string, val: unknown) => {
        idbStore.set(key, structuredClone(val));
      }),
      delete: vi.fn(async (key: string) => {
        idbStore.delete(key);
      }),
    };

    accessibleSchoolsSignal = signal<SchoolChatAccessEntry[]>([
      {
        school: parisSchool,
        isManager: false,
        isStudent: true,
        memberDocId: 'm_alice',
      },
    ]);

    mockChatService = {
      accessibleChatSchools: accessibleSchoolsSignal,
      getSchoolInstructors: vi.fn().mockReturnValue([
        { memberDocId: 'm_mgr', instructorId: '15', name: 'Lucas Dixon', isOwner: true },
        { memberDocId: 'm_mgr2', instructorId: '22', name: 'Claire Instructor', isOwner: false },
      ]),
      watchSchoolChannels: vi.fn((_s, _m, _ids, cb) => {
        channelsEmitCb = cb;
        cb(sampleChannels);
        return () => {};
      }),
      watchMemberState: vi.fn((_s, _m, cb) => {
        const st: SchoolChatMemberState = {
          docId: 'm_alice',
          memberDocId: 'm_alice',
          schoolDocId: 'sch_paris',
          channelSubscriptions: {},
          lastReadAtByThread: {},
          lastReadAtByChannel: {},
          updatedAt: '2026-12-06T10:00:00.000Z',
        };
        cb(st);
        return () => {};
      }),
      watchChannelThreads: vi.fn((_s, chId, cb) => {
        threadsEmitCb = cb;
        cb(chId.startsWith('dm_') ? [] : sampleThreads);
        return () => {};
      }),
      watchThreadMessages: vi.fn((_s, _ch, _thr, cb) => {
        messagesEmitCb = cb;
        cb(sampleMessages);
        return () => {};
      }),
      createThread: vi.fn().mockResolvedValue({
        success: true,
        thread: sampleThreads[0],
        messageId: 'msg_new',
        notifiedCount: 1,
      }),
      updateThreadTitle: vi.fn().mockResolvedValue({ success: true, threadId: 'thr_1', title: 'Updated' }),
      sendMessage: vi.fn().mockResolvedValue({ success: true, messageId: 'msg_2', notifiedCount: 1 }),
      editMessage: vi.fn().mockResolvedValue({ success: true, messageId: 'msg_1', editedAt: '2026-12-06T12:05:00.000Z' }),
      deleteMessage: vi.fn().mockResolvedValue({
        success: true,
        messageId: 'msg_1',
        deletedAt: '2026-12-08T10:00:00.000Z',
        purgeAfterAt: '2027-01-07T10:00:00.000Z',
      }),
      restoreMessage: vi.fn().mockResolvedValue({
        success: true,
        messageId: 'msg_deleted_mine',
        restoredAt: '2026-12-08T10:05:00.000Z',
      }),
      getDeletedMessageSnapshot: vi.fn().mockResolvedValue(null),
      toggleReaction: vi.fn().mockResolvedValue({ success: true, messageId: 'msg_1', emoji: '🐉', added: true, reactions: {} }),
      updateSubscription: vi.fn().mockResolvedValue({ success: true, channelId: 'class-updates', subscribed: false }),
      markRead: vi.fn().mockResolvedValue({ success: true, lastReadAt: '2026-12-06T12:01:00.000Z' }),
      ensureStudentDm: vi.fn().mockResolvedValue({
        success: true,
        channel: {
          ...sampleChannels[1],
          docId: 'dm_m_alice__m_mgr',
          kind: SchoolChatChannelKind.StudentDm,
          name: 'Alice Student & Lucas Dixon',
          participantMemberDocIds: ['m_alice', 'm_mgr'],
          participantNames: { m_alice: 'Alice Student', m_mgr: 'Lucas Dixon' },
          instructorMemberDocId: 'm_mgr',
          instructorName: 'Lucas Dixon',
          studentMemberDocId: 'm_alice',
          studentMemberName: 'Alice Student',
        },
      }),
      saveChannel: vi.fn(),
      getSchoolStudents: vi.fn().mockResolvedValue([]),
      uploadChatImage: vi.fn(),
      getAttachmentUrl: vi.fn(),
    };

    await TestBed.configureTestingModule({
      imports: [SchoolChatComponent],
      providers: [
        { provide: SchoolChatService, useValue: mockChatService },
        { provide: IdbStorageService, useValue: mockIdb },
        { provide: NetworkStateService, useValue: mockNetwork },
        {
          provide: FirebaseStateService,
          useValue: {
            user: signal({
              isAdmin: false,
              firebaseUser: { email: 'alice@example.com' },
              member: { docId: 'm_alice', name: 'Alice Student' },
              memberProfiles: [{ docId: 'm_alice', name: 'Alice Student' }],
            }),
          },
        },
        {
          provide: RoutingService,
          useValue: {
            hrefForView: vi.fn((view: Views) => `/chat/${view}`),
            navigateTo: vi.fn(),
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(SchoolChatComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('defaults to #general, lists topics, and creates a new topic via SchoolChatService', async () => {
    expect(component.selectedChannelId()).toBe('general');
    expect(component.canPostInActiveChannel()).toBe(true);
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Where is tonight class?');

    component.openNewTopicModal();
    component.newTopicTitle.set('Carpool for Saturday');
    component.newTopicBody.set('Anyone driving from Metro Line 2?');
    await component.submitNewTopic();

    expect(mockChatService.createThread).toHaveBeenCalledWith(
      expect.objectContaining({
        schoolDocId: 'sch_paris',
        channelId: 'general',
        title: 'Carpool for Saturday',
        bodyText: 'Anyone driving from Metro Line 2?',
      }),
    );
  });

  it('opens a Level 3 thread, sends a quoted reply via pinned ChatComposer, and highlights jumped backlink', async () => {
    component.selectChannel(sampleChannels[1]);
    component.selectThread(sampleThreads[0]);
    fixture.detectChanges();

    // Reply quoting a specific phrase
    component.onReplyToMessage({
      message: sampleMessages[0],
      quotedText: 'north gate at 7pm',
    });
    component.draftText.set('Got it, see you there!');
    await component.sendMessage();

    expect(mockChatService.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        schoolDocId: 'sch_paris',
        channelId: 'general',
        threadId: 'thr_1',
        bodyText: 'Got it, see you there!',
        replyTo: {
          messageId: 'msg_1',
          quotedText: 'north gate at 7pm',
        },
      }),
    );

    // Clicking a backlink sets highlighted message & quoted substring
    component.onJumpToMessage({ messageId: 'msg_1', quotedText: 'north gate' });
    expect(component.highlightedMessageId()).toBe('msg_1');
    expect(component.highlightedQuoteText()).toBe('north gate');
  });

  it('enforces read-only posting for students in managers_only #class-updates', () => {
    component.selectChannel(sampleChannels[0]); // #class-updates
    component.selectThread(sampleThreads[0]);
    fixture.detectChanges();

    expect(component.canPostInActiveChannel()).toBe(false);
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.chat-readonly-footer')).toBeTruthy();
    expect(el.querySelector('app-chat-composer')).toBeNull();
  });

  it('lists each unique school instructor in Direct Messages and lets a student post immediately in an empty 1:1 DM', async () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Lucas Dixon');
    expect(el.textContent).toContain('Claire Instructor');
    expect(el.textContent).not.toContain('Message Instructors');

    const lucasItem = component.instructorDmItems()[0];
    await component.openDmWithInstructor(lucasItem.instructor, lucasItem.channel);
    fixture.detectChanges();

    expect(mockChatService.ensureStudentDm).toHaveBeenCalledWith(
      expect.objectContaining({
        schoolDocId: 'sch_paris',
        instructorMemberDocId: 'm_mgr',
      }),
    );
    expect(component.selectedChannelId()).toBe('dm_m_alice__m_mgr');
    expect(component.canPostInActiveChannel()).toBe(true);
    // Pinned composer is immediately available even before any thread exists in the DM
    expect(el.querySelector('app-chat-composer')).toBeTruthy();

    // Even if a partial channels snapshot arrives without the DM yet, it must NOT clobber the active DM!
    channelsEmitCb?.(sampleChannels);
    fixture.detectChanges();
    expect(component.selectedChannelId()).toBe('dm_m_alice__m_mgr');

    // Sending directly from the empty DM composer creates the first thread
    component.draftText.set('Hi Lucas, quick question about Saturday class!');
    await component.sendFirstDmMessage();
    expect(mockChatService.createThread).toHaveBeenCalledWith(
      expect.objectContaining({
        schoolDocId: 'sch_paris',
        channelId: 'dm_m_alice__m_mgr',
        bodyText: 'Hi Lucas, quick question about Saturday class!',
      }),
    );
  });

  it('does not tear down Level 2 thread listener when channels snapshot emits updated objects for the same channel', () => {
    const initialCalls = mockChatService.watchChannelThreads.mock.calls.length;
    // Emit fresh channel object references with the same channel IDs
    channelsEmitCb?.(sampleChannels.map((c) => ({ ...c, messageCount: c.messageCount + 1 })));
    fixture.detectChanges();
    expect(mockChatService.watchChannelThreads.mock.calls.length).toBe(initialCalls);
    expect(threadsEmitCb).toBeTruthy();
  });

  it('shows sending spinner only under the pending message (not under composer) and previews attached images', async () => {
    component.selectChannel(sampleChannels[1]); // #general
    component.selectThread(sampleThreads[0]);
    fixture.detectChanges();

    mockChatService.uploadChatImage.mockResolvedValue({
      id: 'att_1',
      fileName: 'gym.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 42000,
      storagePath: 'schools/sch_paris/chat/general/att_1_gym.jpg',
    });
    mockChatService.getAttachmentUrl.mockResolvedValue('https://example.com/gym.jpg');

    const file = new File(['img'], 'gym.jpg', { type: 'image/jpeg' });
    await component.onFilesSelected([file] as unknown as FileList);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const previewImg = el.querySelector(
      'app-chat-composer .composer-attachment-preview-img',
    ) as HTMLImageElement | null;
    expect(previewImg).toBeTruthy();
    expect(previewImg?.getAttribute('src')).toBe('https://example.com/gym.jpg');

    // Keep sendMessage unresolved while inspecting active spinners
    let resolveSend!: () => void;
    mockChatService.sendMessage.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveSend = resolve;
      }),
    );

    component.draftText.set('Photo from the gym');
    const sendPromise = component.sendMessage();
    fixture.detectChanges();

    // Pending message item shows the active activity bar; the composer does NOT
    expect(el.querySelector('app-chat-message-item .activity-bar-track.active')).toBeTruthy();
    expect(el.querySelector('app-chat-composer .activity-bar-track.active')).toBeNull();

    resolveSend();
    await sendPromise;
  });

  it('queues message locally when offline, shows retry/discard UI without losing text, and auto-sends when connectivity returns', async () => {
    component.selectChannel(sampleChannels[1]); // #general
    component.selectThread(sampleThreads[0]);
    fixture.detectChanges();

    mockNetwork.goOffline();
    component.draftText.set('Saved safely while offline');
    await component.sendMessage();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(mockChatService.sendMessage).not.toHaveBeenCalled();
    expect(el.textContent).toContain('Saved safely while offline');
    expect(el.querySelector('.delivery-retry-bar.is-queued')).toBeTruthy();

    // Connectivity returns -> automatically delivers queued message
    await mockNetwork.goOnline();
    fixture.detectChanges();
    expect(mockChatService.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        bodyText: 'Saved safely while offline',
        threadId: 'thr_1',
      }),
    );
  });

  it('hides other users deleted tombstones from regular students while showing author own tombstone with Undelete button', async () => {
    component.selectChannel(sampleChannels[1]); // #general
    component.selectThread(sampleThreads[0]);
    fixture.detectChanges();

    const futurePurge = new Date(Date.now() + 29 * 24 * 60 * 60 * 1000).toISOString();
    mockChatService.getDeletedMessageSnapshot.mockResolvedValue({
      authorMemberDocId: 'm_alice',
      bodyText: 'My deleted draft text',
      attachments: [],
      reactions: {},
      deletedAt: new Date().toISOString(),
      deletedByMemberDocId: 'm_alice',
      deletedByName: 'Alice Student',
      deletedByRole: SchoolChatAuthorRole.Student,
      purgeAfterAt: futurePurge,
    });

    messagesEmitCb?.([
      ...sampleMessages,
      {
        docId: 'msg_deleted_other',
        schoolDocId: 'sch_paris',
        channelId: 'general',
        threadId: 'thr_1',
        authorMemberDocId: 'm_bob',
        authorName: 'Bob Student',
        authorRole: SchoolChatAuthorRole.Student,
        bodyText: '',
        attachments: [],
        reactions: {},
        createdAt: '2026-12-06T12:02:00.000Z',
        deleted: true,
        deletedAt: '2026-12-06T12:03:00.000Z',
        deletedByMemberDocId: 'm_bob',
        deletedByName: 'Bob Student',
        purgeAfterAt: futurePurge,
      },
      {
        docId: 'msg_deleted_mine',
        schoolDocId: 'sch_paris',
        channelId: 'general',
        threadId: 'thr_1',
        authorMemberDocId: 'm_alice',
        authorName: 'Alice Student',
        authorRole: SchoolChatAuthorRole.Student,
        bodyText: '',
        attachments: [],
        reactions: {},
        createdAt: '2026-12-06T12:04:00.000Z',
        deleted: true,
        deletedAt: '2026-12-06T12:05:00.000Z',
        deletedByMemberDocId: 'm_alice',
        deletedByName: 'Alice Student',
        purgeAfterAt: futurePurge,
      },
    ]);
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    // Bob's deleted message is completely hidden from Alice!
    expect(el.querySelector('[data-message-id="msg_deleted_other"]')).toBeNull();
    // Alice's own deleted message IS shown with Deleted note, vault preview, and Undelete button
    const ownTombstone = el.querySelector('[data-message-id="msg_deleted_mine"]');
    expect(ownTombstone).toBeTruthy();
    expect(ownTombstone?.textContent).toContain('Deleted');
    expect(ownTombstone?.textContent).toContain('My deleted draft text');
    const undeleteBtn = ownTombstone?.querySelector('.undelete-btn') as HTMLButtonElement | null;
    expect(undeleteBtn).toBeTruthy();
    undeleteBtn?.click();
    fixture.detectChanges();

    expect(mockChatService.restoreMessage).toHaveBeenCalledWith({
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: 'thr_1',
      messageId: 'msg_deleted_mine',
    });

    // When viewer is a school manager/admin, Bob's deleted tombstone IS visible with Deleted note
    accessibleSchoolsSignal.set([
      {
        school: parisSchool,
        isManager: true,
        isStudent: false,
        memberDocId: 'm_mgr',
      },
    ]);
    fixture.detectChanges();
    expect(el.querySelector('[data-message-id="msg_deleted_other"]')).toBeTruthy();
  });

  it('windows large threads to the latest 50 messages initially and loads older messages on demand', () => {
    component.selectChannel(sampleChannels[1]); // #general
    component.selectThread(sampleThreads[0]);
    fixture.detectChanges();

    const manyMessages: SchoolChatMessage[] = Array.from({ length: 75 }, (_, i) => ({
      docId: `msg_${i + 1}`,
      schoolDocId: 'sch_paris',
      channelId: 'general',
      threadId: 'thr_1',
      authorMemberDocId: 'm_mgr',
      authorName: 'Lucas',
      authorRole: SchoolChatAuthorRole.Manager,
      bodyText: `Message number ${i + 1}`,
      attachments: [],
      reactions: {},
      createdAt: new Date(Date.UTC(2026, 11, 6, 10, i)).toISOString(),
    }));
    messagesEmitCb?.(manyMessages);
    fixture.detectChanges();

    expect(component.displayedMessages().length).toBe(50);
    expect(component.hiddenOlderCount()).toBe(25);
    const el = fixture.nativeElement as HTMLElement;
    const loadOlderBtn = el.querySelector('.load-older-btn') as HTMLButtonElement | null;
    expect(loadOlderBtn?.textContent).toContain('25 more');

    loadOlderBtn?.click();
    fixture.detectChanges();
    expect(component.displayedMessages().length).toBe(75);
    expect(component.hiddenOlderCount()).toBe(0);
  });
});
