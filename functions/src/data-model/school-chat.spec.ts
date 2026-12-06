/* school-chat.spec.ts
 *
 * Unit tests for School Chat pure data model helpers and Firestore mappers.
 */

import { describe, it, expect } from 'vitest';
import {
  SchoolChatAuthorRole,
  SchoolChatChannelKind,
  SchoolChatPostingPolicy,
  buildSchoolChatNotificationDocId,
  buildStudentDmChannelId,
  firestoreDocToSchoolChatChannel,
  firestoreDocToSchoolChatMessage,
  formatSchoolChatNotificationMarkdown,
  formatSchoolChatPushTitle,
  isChannelSubscribed,
  isChannelUnread,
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

  it('builds deterministic DM and notification IDs', () => {
    expect(buildStudentDmChannelId('mem_123')).toBe('dm_mem_123');
    expect(buildSchoolChatNotificationDocId('sch_1', 'class-updates')).toBe(
      'sch_1_class-updates_school_chat',
    );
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

  it('computes unread state ignoring own messages and comparing timestamps', () => {
    const channel = {
      docId: 'general',
      lastMessageAt: '2026-12-06T12:00:00.000Z',
      lastMessageAuthorMemberDocId: 'mem-other',
    };
    expect(isChannelUnread(channel, ['mem-me'], null)).toBe(true);
    expect(
      isChannelUnread(channel, ['mem-me'], {
        lastReadAtByChannel: { general: '2026-12-06T11:59:00.000Z' },
      }),
    ).toBe(true);
    expect(
      isChannelUnread(channel, ['mem-me'], {
        lastReadAtByChannel: { general: '2026-12-06T12:00:00.000Z' },
      }),
    ).toBe(false);
    // Own message is never unread
    expect(isChannelUnread(channel, ['mem-other'], null)).toBe(false);
  });

  it('supports multiple distinct emoji reactions per person and toggles cleanly', () => {
    const alice = { memberDocId: 'm-alice', name: 'Alice' };
    const bob = { memberDocId: 'm-bob', name: 'Bob' };

    const r1 = toggleReactionInMap({}, '👍', alice);
    expect(r1.added).toBe(true);
    expect(r1.reactions).toEqual({ '👍': [alice] });

    // Same user adds a second distinct emoji
    const r2 = toggleReactionInMap(r1.reactions, '🙏', alice);
    expect(r2.added).toBe(true);
    expect(r2.reactions).toEqual({ '👍': [alice], '🙏': [alice] });

    // Another user also reacts with thumbs up
    const r3 = toggleReactionInMap(r2.reactions, '👍', bob);
    expect(r3.reactions).toEqual({ '👍': [alice, bob], '🙏': [alice] });

    // Alice toggles off 🙏 (key removed when empty) while keeping 👍
    const r4 = toggleReactionInMap(r3.reactions, '🙏', alice);
    expect(r4.added).toBe(false);
    expect(r4.reactions).toEqual({ '👍': [alice, bob] });
  });

  it('formats channel and DM push titles & notification markdown clearly', () => {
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
        channelName: 'Alice',
        channelKind: SchoolChatChannelKind.StudentDm,
        isRecipientStudent: false,
      }),
    ).toBe('Paris ILC · DM (Alice)');

    expect(
      formatSchoolChatPushTitle({
        schoolName: 'Paris ILC',
        channelName: 'Alice',
        channelKind: SchoolChatChannelKind.StudentDm,
        isRecipientStudent: true,
      }),
    ).toBe('Paris ILC · Message from Instructors');

    const md = formatSchoolChatNotificationMarkdown({
      schoolDocId: 'sch_paris',
      schoolName: 'Paris ILC',
      channelId: 'class-updates',
      channelName: 'class-updates',
      channelKind: SchoolChatChannelKind.Channel,
      authorName: 'Lucas',
      preview: 'Park entrance B tonight',
      unreadCount: 3,
    });
    expect(md).toContain('**Paris ILC · #class-updates**');
    expect(md).toContain('(3 new messages)');
    expect(md).toContain('/chat/sch_paris/class-updates');
  });

  it('generates clean previews for text and image-only messages', () => {
    expect(makeChatPreview('**Class** moved to [Park](https://example.com)', 0)).toBe(
      'Class moved to Park',
    );
    expect(makeChatPreview('', 1)).toBe('📷 Photo');
    expect(makeChatPreview('', 3)).toBe('📷 3 photos');
  });

  it('maps Firestore docs safely including soft-deleted messages', () => {
    const ch = firestoreDocToSchoolChatChannel({
      id: 'class-updates',
      data: () => ({
        schoolDocId: 'sch_1',
        name: 'class-updates',
        postingPolicy: SchoolChatPostingPolicy.ManagersOnly,
      }),
    });
    expect(ch.kind).toBe(SchoolChatChannelKind.Channel);
    expect(ch.postingPolicy).toBe(SchoolChatPostingPolicy.ManagersOnly);
    expect(ch.defaultSubscribed).toBe(true);

    const msg = firestoreDocToSchoolChatMessage({
      id: 'msg_1',
      data: () => ({
        authorMemberDocId: 'm1',
        authorName: 'Alice',
        authorRole: SchoolChatAuthorRole.Student,
        bodyText: 'Secret text',
        deleted: true,
        attachments: [{ id: 'a1', fileName: 'x.jpg', contentType: 'image/jpeg', sizeBytes: 10, storagePath: 'p' }],
      }),
    });
    expect(msg.deleted).toBe(true);
    expect(msg.bodyText).toBe('');
    expect(msg.attachments).toEqual([]);
  });
});
