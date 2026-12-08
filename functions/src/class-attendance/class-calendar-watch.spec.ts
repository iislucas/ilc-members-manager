/* class-calendar-watch.spec.ts
 *
 * Unit tests for Google Calendar public-visibility verification, push watch
 * channel registration/renewal/pruning, webhook HMAC validation & debouncing,
 * and sync health recording.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as admin from 'firebase-admin';
import axios from 'axios';
import {
  buildCalendarWatchDocId,
  computeWatchChannelToken,
  ensureWatchForCalendar,
  handleGoogleCalendarWebhook,
  handleVerifyClassCalendar,
  reconcileCalendarWatches,
  verifyWatchChannelToken,
} from './class-calendar-watch';
import { syncCalendarsToIndex } from './class-index';
import {
  buildClassCalendarSettingsDocId,
  ClassCalendarOwnerType,
  ClassCalendarSyncStatus,
  ClassCalendarVerificationStatus,
} from '../data-model/class-attendance';

type DocData = Record<string, unknown>;

class MemFirestore {
  readonly docs = new Map<string, DocData>();

  seed(path: string, data: DocData): void {
    this.docs.set(path, { ...data });
  }

  doc(path: string) {
    const clean = path.replace(/^\/+/, '');
    const id = clean.split('/').pop() || '';
    const self = this;
    const ref = {
      id,
      path: clean,
      async get() {
        const val = self.docs.get(clean);
        return {
          id,
          exists: val !== undefined,
          ref,
          data: () => (val ? { ...val } : undefined),
        };
      },
      async set(data: DocData, opts?: { merge?: boolean }) {
        const prev = opts?.merge ? self.docs.get(clean) ?? {} : {};
        self.docs.set(clean, { ...prev, ...data });
      },
      async delete() {
        self.docs.delete(clean);
      },
    };
    return ref;
  }

  collection(collPath: string) {
    const cleanColl = collPath.replace(/^\/+/, '');
    const self = this;
    const buildQuery = (filters: Array<{ field: string; value: unknown }>, max?: number) => ({
      where(field: string, _op: string, value: unknown) {
        return buildQuery([...filters, { field, value }], max);
      },
      limit(n: number) {
        return buildQuery(filters, n);
      },
      async get() {
        const matches: Array<{
          id: string;
          ref: ReturnType<MemFirestore['doc']>;
          data: () => DocData;
        }> = [];
        for (const [fullPath, data] of self.docs.entries()) {
          const prefix = `${cleanColl}/`;
          if (!fullPath.startsWith(prefix)) continue;
          const rest = fullPath.slice(prefix.length);
          if (rest.includes('/')) continue;
          const ok = filters.every((f) => data[f.field] === f.value);
          if (ok) {
            matches.push({ id: rest, ref: self.doc(fullPath), data: () => ({ ...data }) });
          }
        }
        const docs = typeof max === 'number' ? matches.slice(0, max) : matches;
        return { empty: docs.length === 0, size: docs.length, docs };
      },
    });
    return {
      doc: (id: string) => self.doc(`${cleanColl}/${id}`),
      ...buildQuery([]),
    };
  }
}

describe('Google Calendar Verification & Push Watch Channels', () => {
  let memDb: MemFirestore;
  let db: admin.firestore.Firestore;

  beforeEach(() => {
    memDb = new MemFirestore();
    db = memDb as unknown as admin.firestore.Firestore;
  });

  describe('handleVerifyClassCalendar', () => {
    const authedReq = (rawCalendarId: string) => ({
      auth: { uid: 'u1', token: { email: 'mgr@example.com', email_verified: true } } as never,
      data: { rawCalendarId },
    });

    it('rejects unauthenticated callers', async () => {
      await expect(
        handleVerifyClassCalendar({ auth: undefined, data: { rawCalendarId: 'abc@group.calendar.google.com' } }, 'api-key'),
      ).rejects.toThrow(/verified email/i);
    });

    it('returns InvalidFormat for malformed IDs', async () => {
      const res = await handleVerifyClassCalendar(authedReq('not-a-calendar-id'), 'api-key');
      expect(res.status).toBe(ClassCalendarVerificationStatus.InvalidFormat);
    });

    it('returns PublicOk with calendar title, timezone, and upcoming count for public calendars', async () => {
      const res = await handleVerifyClassCalendar(
        authedReq('https://calendar.google.com/calendar/embed?src=paris%40group.calendar.google.com'),
        'api-key',
        {
          probeCalendar: async () => ({
            metadata: { summary: 'ILC Paris Classes', timeZone: 'Europe/Paris' },
            events: {
              accessRole: 'reader',
              items: [
                { id: 'e1', summary: 'Tuesday Forms', htmlLink: '', start: { dateTime: '2026-12-09T19:00:00Z' } },
                { id: 'e2', summary: 'Thursday Spinning Hands', htmlLink: '', start: { dateTime: '2026-12-11T19:00:00Z' } },
              ],
            },
          }),
        },
      );
      expect(res.status).toBe(ClassCalendarVerificationStatus.PublicOk);
      expect(res.normalizedCalendarId).toBe('paris@group.calendar.google.com');
      expect(res.calendarTitle).toBe('ILC Paris Classes');
      expect(res.timeZone).toBe('Europe/Paris');
      expect(res.upcomingEventCount).toBe(2);
    });

    it('returns FreeBusyOnly when accessRole is freeBusyReader or event summaries are redacted', async () => {
      const res = await handleVerifyClassCalendar(
        authedReq('freebusy@group.calendar.google.com'),
        'api-key',
        {
          probeCalendar: async () => ({
            metadata: { summary: 'Secret Classes', timeZone: 'UTC' },
            events: {
              accessRole: 'freeBusyReader',
              items: [{ id: 'e1', summary: '', htmlLink: '' }],
            },
          }),
        },
      );
      expect(res.status).toBe(ClassCalendarVerificationStatus.FreeBusyOnly);
      expect(res.message).toContain('See all event details');
    });

    it('returns PrivateOrNotFound when Google Calendar returns 404 or 403', async () => {
      const axios404 = Object.assign(new Error('Request failed with status code 404'), {
        isAxiosError: true,
        response: { status: 404 },
      });
      vi.spyOn(axios, 'isAxiosError').mockReturnValueOnce(true);

      const res = await handleVerifyClassCalendar(
        authedReq('private@group.calendar.google.com'),
        'api-key',
        {
          probeCalendar: async () => {
            throw axios404;
          },
        },
      );
      expect(res.status).toBe(ClassCalendarVerificationStatus.PrivateOrNotFound);
      expect(res.message).toContain('Make available to public');
    });
  });

  describe('ensureWatchForCalendar & reconcileCalendarWatches', () => {
    const secret = 'test-webhook-secret-123';
    const webhookUrl = 'https://app.iliqchuan.com/api/google-calendar-webhook';

    it('registers a new watch channel, reuses it while fresh, and renews + stops old channel when expiring', async () => {
      const nowMs = Date.parse('2026-12-08T12:00:00Z');
      const registerWatch = vi.fn(async (_calId, chId) => ({
        resourceId: `res-${chId}`,
        expirationMs: nowMs + 7 * 24 * 3600 * 1000,
      }));
      const stopWatch = vi.fn(async () => {});
      const getAccessToken = vi.fn(async () => 'oauth-token-1');

      const calId = 'paris@group.calendar.google.com';
      const ownerRefs = [{ ownerType: ClassCalendarOwnerType.School, ownerId: 'SCH-PARIS' }];

      // 1. Initial registration
      const r1 = await ensureWatchForCalendar(db, calId, ownerRefs, webhookUrl, secret, {
        nowMs,
        getAccessToken,
        registerWatch,
        stopWatch,
        generateChannelId: () => 'chan-1',
      });
      expect(r1.status).toBe('registered');
      expect(registerWatch).toHaveBeenCalledTimes(1);
      expect(stopWatch).not.toHaveBeenCalled();

      // 2. Reuse while > 48h left
      const r2 = await ensureWatchForCalendar(db, calId, ownerRefs, webhookUrl, secret, {
        nowMs: nowMs + 24 * 3600 * 1000,
        getAccessToken,
        registerWatch,
        stopWatch,
        generateChannelId: () => 'chan-2',
      });
      expect(r2.status).toBe('reused');
      expect(registerWatch).toHaveBeenCalledTimes(1);

      // 3. Renew when < 48h left and stop old channel
      const r3 = await ensureWatchForCalendar(db, calId, ownerRefs, webhookUrl, secret, {
        nowMs: nowMs + 6 * 24 * 3600 * 1000,
        getAccessToken,
        registerWatch,
        stopWatch,
        generateChannelId: () => 'chan-2',
      });
      expect(r3.status).toBe('registered');
      expect(registerWatch).toHaveBeenCalledTimes(2);
      expect(stopWatch).toHaveBeenCalledWith('chan-1', 'res-chan-1', 'oauth-token-1');
    });

    it('reconciles active calendars and stops/removes orphaned watches', async () => {
      memDb.seed('schools/sch-1', {
        schoolId: 'SCH-PARIS',
        schoolName: 'ILC Paris',
        schoolClassGoogleCalendarId: 'paris@group.calendar.google.com',
        classCheckInEnabled: true,
      });
      memDb.seed('class_calendar_watches/orphan-hash', {
        calendarId: 'old@group.calendar.google.com',
        channelId: 'old-chan',
        resourceId: 'old-res',
        expirationMs: Date.now() + 999999,
      });

      const registerWatch = vi.fn(async () => ({
        resourceId: 'new-res',
        expirationMs: Date.now() + 7 * 24 * 3600 * 1000,
      }));
      const stopWatch = vi.fn(async () => {});

      const result = await reconcileCalendarWatches(db, webhookUrl, secret, {
        getAccessToken: async () => 'tok',
        registerWatch,
        stopWatch,
        generateChannelId: () => 'new-chan',
      });

      expect(result.registered).toBe(1);
      expect(result.removed).toBe(1);
      expect(stopWatch).toHaveBeenCalledWith('old-chan', 'old-res', 'tok');
      expect(memDb.docs.has('class_calendar_watches/orphan-hash')).toBe(false);
    });
  });

  describe('handleGoogleCalendarWebhook & sync health tracking', () => {
    const secret = 'webhook-signing-secret';
    const calId = 'paris@group.calendar.google.com';
    const watchDocId = buildCalendarWatchDocId(calId);

    beforeEach(() => {
      memDb.seed('schools/sch-1', {
        schoolId: 'SCH-PARIS',
        schoolName: 'ILC Paris',
        schoolClassGoogleCalendarId: calId,
        classCheckInEnabled: true,
      });
      memDb.seed(`class_calendar_watches/${watchDocId}`, {
        calendarId: calId,
        channelId: 'chan-abc',
        resourceId: 'res-xyz',
        expirationMs: Date.now() + 5 * 24 * 3600 * 1000,
        ownerRefs: [{ ownerType: ClassCalendarOwnerType.School, ownerId: 'SCH-PARIS' }],
        lastPushSyncedAtMs: 0,
      });
    });

    it('verifies HMAC tokens strictly and rejects invalid tokens with 403', async () => {
      expect(verifyWatchChannelToken(secret, 'chan-abc', watchDocId, 'wrong-token')).toBe(false);

      const res = await handleGoogleCalendarWebhook(
        db,
        {
          headers: {
            'x-goog-channel-id': 'chan-abc',
            'x-goog-resource-id': 'res-xyz',
            'x-goog-resource-state': 'exists',
            'x-goog-channel-token': 'forged-token',
          },
        },
        'api-key',
        secret,
      );
      expect(res.statusCode).toBe(403);
    });

    it('acknowledges sync handshake without fetching events, syncs on exists, and debounces rapid bursts', async () => {
      const validToken = computeWatchChannelToken(secret, 'chan-abc', watchDocId);
      const fetchEvents = vi.fn(async () => [
        {
          id: 'evt-live-1',
          summary: 'Updated Forms Class',
          htmlLink: '',
          start: { dateTime: '2026-12-08T19:00:00Z' },
          end: { dateTime: '2026-12-08T20:00:00Z' },
        },
      ]);
      const nowMs = Date.parse('2026-12-08T12:00:00Z');

      // 1. Handshake ping
      const syncRes = await handleGoogleCalendarWebhook(
        db,
        {
          headers: {
            'x-goog-channel-id': 'chan-abc',
            'x-goog-resource-id': 'res-xyz',
            'x-goog-resource-state': 'sync',
            'x-goog-channel-token': validToken,
          },
        },
        'api-key',
        secret,
        { fetchEvents, geocodeLookup: async () => null, nowMs },
      );
      expect(syncRes.statusCode).toBe(200);
      expect(fetchEvents).not.toHaveBeenCalled();

      // 2. Exists notification triggers immediate sync into /class_index
      const existsRes = await handleGoogleCalendarWebhook(
        db,
        {
          headers: {
            'x-goog-channel-id': 'chan-abc',
            'x-goog-resource-id': 'res-xyz',
            'x-goog-resource-state': 'exists',
            'x-goog-channel-token': validToken,
          },
        },
        'api-key',
        secret,
        { fetchEvents, geocodeLookup: async () => null, nowMs: nowMs + 10_000 },
      );
      expect(existsRes.statusCode).toBe(200);
      expect(existsRes.syncedCalendars).toBe(1);
      expect(fetchEvents).toHaveBeenCalledTimes(1);
      expect(memDb.docs.has('class_index/school__SCH-PARIS__evt-live-1')).toBe(true);

      const settingsDocId = buildClassCalendarSettingsDocId(ClassCalendarOwnerType.School, 'SCH-PARIS');
      expect(memDb.docs.get(`class_calendar_settings/${settingsDocId}`)?.calendarSyncStatus).toBe(
        ClassCalendarSyncStatus.Ok,
      );

      // 3. Burst ping 1s later is debounced
      const burstRes = await handleGoogleCalendarWebhook(
        db,
        {
          headers: {
            'x-goog-channel-id': 'chan-abc',
            'x-goog-resource-id': 'res-xyz',
            'x-goog-resource-state': 'exists',
            'x-goog-channel-token': validToken,
          },
        },
        'api-key',
        secret,
        { fetchEvents, geocodeLookup: async () => null, nowMs: nowMs + 11_000 },
      );
      expect(burstRes.statusCode).toBe(200);
      expect(burstRes.syncedCalendars).toBe(0);
      expect(fetchEvents).toHaveBeenCalledTimes(1);
    });

    it('records PrivateOrNotFound sync health on /class_calendar_settings when sync hits 404', async () => {
      const settingsDocId = buildClassCalendarSettingsDocId(ClassCalendarOwnerType.School, 'SCH-PARIS');
      memDb.seed(`class_calendar_settings/${settingsDocId}`, {
        defaultClassPackSize: 12,
      });

      const axios404 = Object.assign(new Error('404'), {
        isAxiosError: true,
        response: { status: 404 },
      });
      vi.spyOn(axios, 'isAxiosError').mockReturnValueOnce(true);

      const res = await syncCalendarsToIndex(db, 'api-key', {
        ownerType: ClassCalendarOwnerType.School,
        ownerId: 'SCH-PARIS',
        fetchEvents: async () => {
          throw axios404;
        },
      });
      expect(res.errors.length).toBe(1);

      const settings = memDb.docs.get(`class_calendar_settings/${settingsDocId}`);
      expect(settings?.calendarSyncStatus).toBe(ClassCalendarSyncStatus.PrivateOrNotFound);
      // Preserves existing balance settings via merge
      expect(settings?.defaultClassPackSize).toBe(12);
    });
  });
});
