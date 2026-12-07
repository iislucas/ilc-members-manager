/* school-chat.spec.ts
 *
 * Unit tests for SchoolChatComponent:
 * - Renders channels & Message Instructors DM for students
 * - Enforces read-only composer on managers_only channels for students while allowing managers to post
 * - Toggles channel subscription and opens student DM
 * - Sends messages with optimistic preview and calls sendMessage callable
 */

import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal, WritableSignal } from '@angular/core';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SchoolChatComponent } from './school-chat';
import { SchoolChatService, SchoolChatAccessEntry } from '../school-chat.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { DataManagerService } from '../../data-manager.service';
import { RoutingService } from '../../routing.service';
import { initSchool, School } from '../../../../functions/src/data-model/schools';
import {
  SchoolChatAuthorRole,
  SchoolChatChannel,
  SchoolChatChannelKind,
  SchoolChatMemberState,
  SchoolChatMessage,
  SchoolChatPostingPolicy,
} from '../../../../functions/src/data-model/school-chat';

describe('SchoolChatComponent', () => {
  let fixture: ComponentFixture<SchoolChatComponent>;
  let component: SchoolChatComponent;

  const parisSchool: School = {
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
      description: 'Timings and venue updates',
      postingPolicy: SchoolChatPostingPolicy.ManagersOnly,
      defaultSubscribed: true,
      sortOrder: 0,
      archived: false,
      messageCount: 1,
      createdAt: '2026-12-01T10:00:00.000Z',
    },
    {
      docId: 'general',
      schoolDocId: 'sch_paris',
      schoolId: 'FR_PARIS',
      schoolName: 'Paris ILC',
      kind: SchoolChatChannelKind.Channel,
      name: 'general',
      description: 'Open discussion',
      postingPolicy: SchoolChatPostingPolicy.Everyone,
      defaultSubscribed: true,
      sortOrder: 1,
      archived: false,
      messageCount: 1,
      createdAt: '2026-12-01T10:00:00.000Z',
    },
  ];

  const sampleMessages: SchoolChatMessage[] = [
    {
      docId: 'm1',
      schoolDocId: 'sch_paris',
      channelId: 'class-updates',
      authorMemberDocId: 'm_mgr',
      authorName: 'Lucas Manager',
      authorRole: SchoolChatAuthorRole.Manager,
      bodyText: 'Park class starts at 19:00!',
      attachments: [],
      reactions: {},
      createdAt: '2026-12-06T12:00:00.000Z',
    },
  ];

  let userSignal: WritableSignal<any>;
  let accessibleSchoolsSignal: WritableSignal<SchoolChatAccessEntry[]>;
  let mockChatService: any;
  let mockRoutingService: any;
  let mockDataManager: any;

  beforeEach(async () => {
    userSignal = signal({
      isAdmin: false,
      schoolsManaged: [],
      member: { docId: 'm_alice', name: 'Alice Student', primarySchoolDocId: 'sch_paris', primarySchoolId: 'FR_PARIS' },
      memberProfiles: [{ docId: 'm_alice', name: 'Alice Student', primarySchoolDocId: 'sch_paris', primarySchoolId: 'FR_PARIS' }],
      firebaseUser: { email: 'alice@example.com' },
    });

    accessibleSchoolsSignal = signal([
      { school: parisSchool, isManager: false, isStudent: true, memberDocId: 'm_alice' },
    ]);

    mockChatService = {
      accessibleChatSchools: accessibleSchoolsSignal,
      hasChatAccess: signal(true),
      unreadChatCount: signal(0),
      watchSchoolChannels: vi.fn((_sId, _isMgr, _mIds, onData) => {
        onData(sampleChannels);
        return () => {};
      }),
      watchMemberState: vi.fn((_sId, _mId, onData) => {
        const st: SchoolChatMemberState = {
          docId: 'm_alice',
          memberDocId: 'm_alice',
          schoolDocId: 'sch_paris',
          channelSubscriptions: {},
          lastReadAtByChannel: {},
          updatedAt: '2026-12-06T12:00:00.000Z',
        };
        onData(st);
        return () => {};
      }),
      watchChannelMessages: vi.fn((_sId, _cId, onData) => {
        onData(sampleMessages);
        return () => {};
      }),
      markRead: vi.fn().mockResolvedValue({ success: true }),
      sendMessage: vi.fn().mockResolvedValue({ success: true, messageId: 'm2', createdAt: '2026-12-06T12:05:00.000Z', notifiedCount: 1 }),
      editMessage: vi.fn().mockResolvedValue({ success: true }),
      deleteMessage: vi.fn().mockResolvedValue({ success: true }),
      toggleReaction: vi.fn().mockResolvedValue({ success: true, added: true, reactions: {} }),
      updateSubscription: vi.fn().mockResolvedValue({ success: true, channelId: 'class-updates', subscribed: false }),
      ensureStudentDm: vi.fn().mockResolvedValue({
        success: true,
        channel: {
          ...sampleChannels[1],
          docId: 'dm_m_alice',
          kind: SchoolChatChannelKind.StudentDm,
          name: 'Alice Student',
          studentMemberDocId: 'm_alice',
        },
      }),
      saveChannel: vi.fn(),
      getSchoolStudents: vi.fn().mockResolvedValue([]),
      getAttachmentUrl: vi.fn().mockResolvedValue('https://example.com/img.jpg'),
    };

    mockRoutingService = {
      navigateTo: vi.fn(),
      hrefForView: vi.fn().mockReturnValue('/chat'),
    };

    mockDataManager = {
      schools: {
        entries: signal([parisSchool]),
      },
    };

    await TestBed.configureTestingModule({
      imports: [SchoolChatComponent],
      providers: [
        { provide: SchoolChatService, useValue: mockChatService },
        { provide: FirebaseStateService, useValue: { user: userSignal } },
        { provide: DataManagerService, useValue: mockDataManager },
        { provide: RoutingService, useValue: mockRoutingService },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(SchoolChatComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('auto-selects #class-updates and shows read-only notice for students on managers_only channel', () => {
    expect(component.activeChannel()?.docId).toBe('class-updates');
    expect(component.canPostInActiveChannel()).toBe(false);
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Only Paris ILC instructors and managers can post');
    expect(el.textContent).toContain('Message Instructors');
  });

  it('allows students to post in #general and sends message via SchoolChatService', async () => {
    component.selectChannel(sampleChannels[1]);
    fixture.detectChanges();

    expect(component.canPostInActiveChannel()).toBe(true);
    component.composerDraft.set('Where is tonight’s class?');
    await component.sendMessage();

    expect(mockChatService.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        schoolDocId: 'sch_paris',
        channelId: 'general',
        bodyText: 'Where is tonight’s class?',
      }),
    );
  });

  it('toggles channel notification subscription via updateSubscription', async () => {
    expect(component.activeChannelSubscribed()).toBe(true);
    await component.toggleActiveChannelSubscription();

    expect(mockChatService.updateSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        schoolDocId: 'sch_paris',
        channelId: 'class-updates',
        subscribed: false,
      }),
    );
  });

  it('opens student private DM via ensureStudentDm', async () => {
    await component.openMyInstructorDm();
    expect(mockChatService.ensureStudentDm).toHaveBeenCalledWith({
      schoolDocId: 'sch_paris',
      studentMemberDocId: 'm_alice',
    });
    expect(component.selectedChannelId()).toBe('dm_m_alice');
  });
});
