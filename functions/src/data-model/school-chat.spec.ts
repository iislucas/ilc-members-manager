/* school-chat.spec.ts
 *
 * Unit tests for 3-level School Chat pure data model helpers and Firestore mappers.
 */

import { describe, it, expect } from 'vitest';
import {
  SchoolChatAuthorRole,
  SchoolChatChannelKind,
  SchoolChatPostingPolicy,
  buildDirectDmChannelId,
  buildSchoolChatNotificationDocId,
  buildStudentDmChannelId,
  buildThreadReadKey,
  deriveThreadTitleFromBody,
  firestoreDocToSchoolChatChannel,
  firestoreDocToSchoolChatMessage,
  firestoreDocToSchoolChatThread,
  formatSchoolChatNotificationMarkdown,
  formatSchoolChatPushTitle,
  getDmCounterpartName,
  isChannelSubscribed,
  isChannelUnread,
  isThreadUnread,
  makeChatPreview,
  slugifyChannelName,
  toggleReactionInMap,
} from './school-chat';

describe('School Chat data-model helpers', () => {
  it('slugifies channel names cleanly', () => {
    expect(slugifyChannelName('#Class Updates!')).toBe('class-updates');
    expect(slugifyChannelName('  Saturday   Practice_Group  ')).toBe('saturday-practice-group');
    expect(slugifyChannelName('---')).toBe('');
  });

  it('builds deterministic 1:1 DM, thread read key, and notification IDs', () => {
    expect(buildStudentDmChannelId('mem_123')).toBe('dm_mem_123');
    expect(buildDirectDmChannelId('mem_b', 'mem_a')).toBe('dm_mem_a__mem_b');
    expect(buildDirectDmChannelId('mem_a', 'mem_b')).toBe('dm_mem_a__mem_b');
    expect(
      getDmCounterpartName(
        {
          name: 'Alice & Lucas',
          participantMemberDocIds: ['m_alice', 'm_lucas'],
          participantNames: { m_alice: 'Alice', m_lucas: 'Lucas Dixon' },
        },
        ['m_alice'],
      ),
    ).toBe('Lucas Dixon');
    expect(
      getDmCounterpartName(
        {
          name: 'Alice & Lucas',
          participantMemberDocIds: ['m_alice', 'm_lucas'],
          participantNames: { m_alice: 'Alice', m_lucas: 'Lucas Dixon' },
        },
        ['m_lucas'],
      ),
    ).toBe('Alice');
    expect(buildThreadReadKey('class-updates', 'thr_1')).toBe('class-updates/thr_1');
    expect(buildSchoolChatNotificationDocId('sch_1', 'class-updates', 'thr_1')).toBe(
      'sch_1_class-updates_thr_1_school_chat',
    );
    expect(buildSchoolChatNotificationDocId('sch_1', 'class-updates')).toBe(
      'sch_1_class-updates_school_chat',
    );
  });

  it('auto-derives clean topic titles from opening message text or attachments', () => {
    expect(deriveThreadTitleFromBody('**Tonight**: meet at North Gate\nSecond line')).toBe(
      'Tonight: meet at North Gate',
    );
    expect(deriveThreadTitleFromBody('', 1)).toBe('Shared photo');
    expect(deriveThreadTitleFromBody('', 3)).toBe('Shared 3 photos');
    expect(deriveThreadTitleFromBody('   ', 0)).toBe('New topic');
  });

  it('evaluates channel subscriptions with default fallback and explicit overrides', () => {
    const defaultSubChannel = { docId: 'class-updates', defaultSubscribed: true };
    const optInChannel = { docId: 'off-topic', defaultSubscribed: false };

    expect(isChannelSubscribed(defaultSubChannel, null)).toBe(true);
    expect(isChannelSubscribed(optInChannel, null)).toBe(false);
    expect(
      isChannelSubscribed(defaultSubChannel, { channelSubscriptions: { 'class-updates': false } }),
    ).toBe(false);
    expect(
      isChannelSubscribed(optInChannel, { channelSubscriptions: { 'off-topic': true } }),
    ).toBe(true);
  });

  it('computes thread and channel unread state ignoring own messages', () => {
    const thread = {
      docId: 'thr_1',
      channelId: 'general',
      lastMessageAt: '2026-12-06T12:00:00.000Z',
      lastMessageAuthorMemberDocId: 'mem-other',
    };
    expect(isThreadUnread(thread, ['mem-me'], null)).toBe(true);
    expect(
      isThreadUnread(thread, ['mem-me'], {
        lastReadAtByThread: { 'general/thr_1': '2026-12-06T11:59:00.000Z' },
        lastReadAtByChannel: {},
      }),
    ).toBe(true);
    expect(
      isThreadUnread(thread, ['mem-me'], {
        lastReadAtByThread: { 'general/thr_1': '2026-12-06T12:00:00.000Z' },
        lastReadAtByChannel: {},
      }),
    ).toBe(false);
    expect(isThreadUnread(thread, ['mem-other'], null)).toBe(false);

    const channel = {
      docId: 'general',
      lastThreadId: 'thr_1',
      lastMessageAt: '2026-12-06T12:00:00.000Z',
      lastMessageAuthorMemberDocId: 'mem-other',
    };
    expect(
      isChannelUnread(channel, ['mem-me'], {
        lastReadAtByThread: { 'general/thr_1': '2026-12-06T12:00:00.000Z' },
        lastReadAtByChannel: {},
      }),
    ).toBe(false);
    expect(isChannelUnread(channel, ['mem-other'], null)).toBe(false);
  });

  it('supports multiple distinct emoji reactions per person and toggles cleanly', () => {
    const alice = { memberDocId: 'm-alice', name: 'Alice' };
    const bob = { memberDocId: 'm-bob', name: 'Bob' };

    const r1 = toggleReactionInMap({}, '👍', alice);
    expect(r1.added).toBe(true);
    expect(r1.reactions).toEqual({ '👍': [alice] });

    const r2 = toggleReactionInMap(r1.reactions, '🙏', alice);
    expect(r2.added).toBe(true);
    expect(r2.reactions).toEqual({ '👍': [alice], '🙏': [alice] });

    const r3 = toggleReactionInMap(r2.reactions, '👍', bob);
    expect(r3.reactions).toEqual({ '👍': [alice, bob], '🙏': [alice] });

    const r4 = toggleReactionInMap(r3.reactions, '🙏', alice);
    expect(r4.added).toBe(false);
    expect(r4.reactions).toEqual({ '👍': [alice, bob] });
  });

  it('formats channel, thread, and 1:1 DM push titles & notification markdown clearly', () => {
    expect(
      formatSchoolChatPushTitle({
        schoolName: 'Paris ILC',
        channelName: 'class-updates',
        channelKind: SchoolChatChannelKind.Channel,
      }),
    ).toBe('Paris ILC · #class-updates');

    expect(
      formatSchoolChatPushTitle({
        schoolName: 'Paris ILC',
        channelName: 'Alice & Lucas',
        channelKind: SchoolChatChannelKind.StudentDm,
        authorName: 'Alice',
      }),
    ).toBe('Paris ILC · DM from Alice');

    expect(
      formatSchoolChatPushTitle({
        schoolName: 'Paris ILC',
        channelName: 'Alice & Lucas',
        channelKind: SchoolChatChannelKind.StudentDm,
        authorName: 'Lucas Dixon',
      }),
    ).toBe('Paris ILC · DM from Lucas Dixon');

    const md = formatSchoolChatNotificationMarkdown({
      schoolDocId: 'sch_paris',
      schoolName: 'Paris ILC',
      channelId: 'class-updates',
      channelName: 'class-updates',
      channelKind: SchoolChatChannelKind.Channel,
      threadId: 'thr_1',
      threadTitle: 'Venue change',
      authorName: 'Lucas',
      preview: 'Park entrance B tonight',
      unreadCount: 3,
    });
    expect(md).toContain('**Paris ILC · #class-updates · Venue change**');
    expect(md).toContain('(3 new messages)');
    expect(md).toContain('/chat/sch_paris/class-updates/thr_1');
  });

  it('generates clean previews for text and image-only messages', () => {
    expect(makeChatPreview('**Class** moved to [Park](https://example.com)', 0)).toBe(
      'Class moved to Park',
    );
    expect(makeChatPreview('', 1)).toBe('📷 Photo');
    expect(makeChatPreview('', 3)).toBe('📷 3 photos');
  });

  it('maps Firestore channel, thread, and message docs safely (including replyTo and soft-deleted)', () => {
    const ch = firestoreDocToSchoolChatChannel({
      id: 'class-updates',
      data: () => ({
        schoolDocId: 'sch_1',
        name: 'class-updates',
        postingPolicy: SchoolChatPostingPolicy.ManagersOnly,
        threadCount: 2,
        lastThreadId: 'thr_2',
        lastThreadTitle: 'Saturday schedule',
      }),
    });
    expect(ch.kind).toBe(SchoolChatChannelKind.Channel);
    expect(ch.postingPolicy).toBe(SchoolChatPostingPolicy.ManagersOnly);
    expect(ch.threadCount).toBe(2);
    expect(ch.lastThreadTitle).toBe('Saturday schedule');

    const thr = firestoreDocToSchoolChatThread({
      id: 'thr_2',
      data: () => ({
        schoolDocId: 'sch_1',
        channelId: 'class-updates',
        title: 'Saturday schedule',
        starterMemberDocId: 'm1',
        starterName: 'Lucas',
        starterRole: SchoolChatAuthorRole.Manager,
        messageCount: 4,
      }),
    });
    expect(thr.docId).toBe('thr_2');
    expect(thr.title).toBe('Saturday schedule');
    expect(thr.starterRole).toBe(SchoolChatAuthorRole.Manager);
    expect(thr.messageCount).toBe(4);

    const replyMsg = firestoreDocToSchoolChatMessage({
      id: 'msg_2',
      data: () => ({
        threadId: 'thr_2',
        authorMemberDocId: 'm2',
        authorName: 'Alice',
        authorRole: SchoolChatAuthorRole.Student,
        bodyText: 'Sounds great!',
        replyTo: {
          messageId: 'msg_1',
          authorName: 'Lucas',
          snippet: 'Meet at 10am near the pond',
          quotedText: '10am near the pond',
        },
      }),
    });
    expect(replyMsg.replyTo).toEqual({
      messageId: 'msg_1',
      authorName: 'Lucas',
      snippet: 'Meet at 10am near the pond',
      quotedText: '10am near the pond',
    });

    const deletedMsg = firestoreDocToSchoolChatMessage({
      id: 'msg_3',
      data: () => ({
        authorMemberDocId: 'm1',
        authorName: 'Alice',
        authorRole: SchoolChatAuthorRole.Student,
        bodyText: 'Secret text',
        deleted: true,
        attachments: [
          {
            id: 'a1',
            fileName: 'x.jpg',
            contentType: 'image/jpeg',
            sizeBytes: 10,
            storagePath: 'p',
          },
        ],
      }),
    });
    expect(deletedMsg.deleted).toBe(true);
    expect(deletedMsg.bodyText).toBe('');
    expect(deletedMsg.attachments).toEqual([]);
  });
});
