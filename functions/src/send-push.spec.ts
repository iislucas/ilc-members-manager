import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSendNotification = vi.fn();
const mockSetVapidDetails = vi.fn();

vi.mock('web-push', () => ({
  default: {
    setVapidDetails: (...args: unknown[]) => mockSetVapidDetails(...args),
    sendNotification: (...args: unknown[]) => mockSendNotification(...args),
  },
}));

vi.mock('./environment/environment', () => ({
  environment: {
    vapidPublicKey: 'B' + 'a'.repeat(86),
    pushContactEmail: 'mailto:support@iliqchuan.com',
  },
}));

vi.mock('./common', () => ({
  recordDeletionLog: vi.fn().mockResolvedValue(undefined),
}));

import { sendWebPushForNotification } from './send-push';
import { NotificationKind } from './data-model/notifications';

function makeMockDb(memberData: Record<string, unknown>, subscriptions: Array<{ id: string; endpoint: string; keys: { p256dh: string; auth: string } }>) {
  const subsDocs = subscriptions.map((s) => ({
    id: s.id,
    data: () => s,
    ref: { delete: vi.fn().mockResolvedValue(undefined) },
  }));

  return {
    collection: (name: string) => {
      if (name !== 'members') throw new Error(`Unexpected collection ${name}`);
      return {
        doc: () => ({
          get: vi.fn().mockResolvedValue({ data: () => memberData }),
          collection: (subName: string) => {
            if (subName !== 'pushSubscriptions') throw new Error(`Unexpected subcollection ${subName}`);
            return {
              get: vi.fn().mockResolvedValue({
                empty: subsDocs.length === 0,
                size: subsDocs.length,
                docs: subsDocs,
              }),
            };
          },
        }),
      };
    },
  } as any;
}

describe('sendWebPushForNotification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendNotification.mockResolvedValue({});
  });

  it('includes shared push title, crisp icon/badge, and defaults tag to notifId for OS deduplication', async () => {
    const db = makeMockDb(
      { notificationSettings: { globalPushEnabled: true, pushEnabled: {}, homeEnabled: {} } },
      [{ id: 'sub1', endpoint: 'https://push.example/1', keys: { p256dh: 'k1', auth: 'a1' } }],
    );

    const sent = await sendWebPushForNotification(
      db,
      'mem-1',
      'notif-123',
      {
        kind: NotificationKind.SupportThreadNew,
        markdown: 'New support email: [quick one](/admin/support/t1) — **Lisa Miller**',
      },
      'priv-key',
    );

    expect(sent).toBe(1);
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(mockSendNotification.mock.calls[0][1]);
    expect(payload.notification).toMatchObject({
      title: 'New support message 💬',
      body: 'New support email: quick one — Lisa Miller',
      icon: '/icons/icon-192x192.png',
      badge: '/icons/icon-192x192.png',
      tag: 'notif-123',
    });
  });

  it('honors explicit options.tag override (e.g. per-channel school chat coalescing)', async () => {
    const db = makeMockDb(
      { notificationSettings: { globalPushEnabled: true, pushEnabled: {}, homeEnabled: {} } },
      [{ id: 'sub1', endpoint: 'https://push.example/1', keys: { p256dh: 'k1', auth: 'a1' } }],
    );

    await sendWebPushForNotification(
      db,
      'mem-1',
      'notif-chat',
      { kind: NotificationKind.SchoolChatMessage, markdown: 'Hello!' },
      'priv-key',
      { title: 'Paris ILC · #general', tag: 'school-chat-ch1', url: '/school/chat/ch1' },
    );

    const payload = JSON.parse(mockSendNotification.mock.calls[0][1]);
    expect(payload.notification.title).toBe('Paris ILC · #general');
    expect(payload.notification.tag).toBe('school-chat-ch1');
    expect(payload.notification.data.onActionClick.default.url).toBe('/school/chat/ch1');
  });

  it('skips sending when globalPushEnabled is not true or kind is muted', async () => {
    const dbDisabled = makeMockDb(
      { notificationSettings: { globalPushEnabled: false, pushEnabled: {}, homeEnabled: {} } },
      [{ id: 'sub1', endpoint: 'https://push.example/1', keys: { p256dh: 'k1', auth: 'a1' } }],
    );
    expect(
      await sendWebPushForNotification(
        dbDisabled,
        'mem-1',
        'notif-1',
        { kind: NotificationKind.SupportThreadNew, markdown: 'Hi' },
        'priv-key',
      ),
    ).toBe(0);

    const dbMuted = makeMockDb(
      {
        notificationSettings: {
          globalPushEnabled: true,
          pushEnabled: { [NotificationKind.SupportThreadNew]: false },
          homeEnabled: {},
        },
      },
      [{ id: 'sub1', endpoint: 'https://push.example/1', keys: { p256dh: 'k1', auth: 'a1' } }],
    );
    expect(
      await sendWebPushForNotification(
        dbMuted,
        'mem-1',
        'notif-2',
        { kind: NotificationKind.SupportThreadNew, markdown: 'Hi' },
        'priv-key',
      ),
    ).toBe(0);
    expect(mockSendNotification).not.toHaveBeenCalled();
  });
});
