/* class-calendar-watch.ts
 *
 * Public Google Calendar verification + Push Notifications (`events.watch`)
 * for class attendance calendars:
 *
 * 1. `verifyClassCalendar` (onCall):
 *    Checks whether an entered Google Calendar ID / link is publicly readable
 *    with full event details (vs private/not-found or free/busy-only) and returns
 *    clear status + metadata for immediate UI feedback.
 *
 * 2. `googleCalendarWebhook` (onRequest via `/api/google-calendar-webhook`):
 *    Receives Google Calendar push notifications, verifies HMAC channel token,
 *    debounces rapid pings, and triggers `syncSingleCalendarToIndex` so `/class_index`
 *    updates live for all connected clients within seconds.
 *
 * 3. `onSchoolCalendarConfigWritten` & `onMemberCalendarConfigWritten` (Firestore triggers):
 *    Immediately syncs `/class_index` (or prunes stale entries) and reconciles
 *    Google Calendar push watch channels whenever a school or instructor saves
 *    calendar or Class Check-In settings.
 *
 * 4. `renewCalendarWatches` (daily cron):
 *    Renews expiring Google Calendar watch channels (< 48h remaining) and stops
 *    orphaned channels for calendars no longer actively indexed.
 */

import * as crypto from 'node:crypto';
import * as admin from 'firebase-admin';
import * as logger from 'firebase-functions/logger';
import axios from 'axios';
import { onCall, onRequest, HttpsError, CallableRequest } from 'firebase-functions/v2/https';
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import { FieldValue } from 'firebase-admin/firestore';
import { allowedOrigins, verifiedAuthEmail } from '../common';
import { environment } from '../environment/environment';
import { FirestoreCollection } from '../data-model/collections';
import {
  extractGoogleCalendarId,
  GoogleCalendarEventItem,
  GoogleCalendarResponse,
} from '../calendar.types';
import {
  ClassCalendarOwnerType,
  ClassCalendarVerificationStatus,
  ClassCalendarWatch,
  ClassCalendarWatchFsDoc,
  ClassCalendarWatchOwnerRef,
  VerifyClassCalendarRequest,
  VerifyClassCalendarResponse,
} from '../data-model/class-attendance';
import {
  FetchCalendarEventsFn,
  GeocodeLookupFn,
  IndexableCalendarOwner,
  listIndexableCalendarOwners,
  pruneOwnerIndexEntries,
  syncCalendarsToIndex,
} from './class-index';

const calendarApiKey = defineSecret('GOOGLE_CALENDAR_API_KEY');
const calendarWebhookSecret = defineSecret('GOOGLE_CALENDAR_WEBHOOK_SECRET');

const CALENDAR_READONLY_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';
const WATCH_RENEW_BUFFER_MS = 48 * 3600 * 1000;
const PUSH_DEBOUNCE_MS = 3000;
const WEBHOOK_PATH = '/api/google-calendar-webhook';

export interface CalendarMetadataProbe {
  summary?: string;
  timeZone?: string;
  accessRole?: string;
}

export interface CalendarEventsProbe {
  accessRole?: string;
  summary?: string;
  timeZone?: string;
  items: GoogleCalendarEventItem[];
}

export type ProbeCalendarFn = (
  calendarId: string,
  apiKey: string,
) => Promise<{
  metadata: CalendarMetadataProbe;
  events: CalendarEventsProbe;
}>;

export type GetAccessTokenFn = () => Promise<string>;

export type RegisterWatchFn = (
  calendarId: string,
  channelId: string,
  webhookUrl: string,
  token: string,
  accessToken: string,
) => Promise<{ resourceId: string; expirationMs: number }>;

export type StopWatchFn = (
  channelId: string,
  resourceId: string,
  accessToken: string,
) => Promise<void>;

export function buildCalendarWatchDocId(normalizedCalendarId: string): string {
  return crypto.createHash('sha256').update(normalizedCalendarId.toLowerCase()).digest('hex').slice(0, 32);
}

export function buildWebhookUrl(): string {
  const base = (environment.links?.appBase || 'https://app.iliqchuan.com').replace(/\/+$/, '');
  return `${base}${WEBHOOK_PATH}`;
}

export function computeWatchChannelToken(
  secret: string,
  channelId: string,
  calendarHash: string,
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${channelId}:${calendarHash}`)
    .digest('hex');
}

export function verifyWatchChannelToken(
  secret: string,
  channelId: string,
  calendarHash: string,
  providedToken: string,
): boolean {
  if (!secret || !channelId || !calendarHash || !providedToken) return false;
  const expected = computeWatchChannelToken(secret, channelId, calendarHash);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(providedToken.trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Probes a public Google Calendar via API key (guarantees the calendar is genuinely
// publicly accessible rather than only shared with a specific service account).
export async function defaultProbePublicCalendar(
  calendarId: string,
  apiKey: string,
): Promise<{ metadata: CalendarMetadataProbe; events: CalendarEventsProbe }> {
  const encodedId = encodeURIComponent(calendarId);
  const nowIso = new Date().toISOString();

  const [metaResp, eventsResp] = await Promise.all([
    axios.get<CalendarMetadataProbe>(
      `https://www.googleapis.com/calendar/v3/calendars/${encodedId}`,
      {
        params: { key: apiKey },
        timeout: 8000,
      },
    ),
    axios.get<GoogleCalendarResponse & { accessRole?: string; summary?: string; timeZone?: string }>(
      `https://www.googleapis.com/calendar/v3/calendars/${encodedId}/events`,
      {
        params: {
          key: apiKey,
          singleEvents: true,
          orderBy: 'startTime',
          timeMin: nowIso,
          maxResults: 10,
        },
        timeout: 8000,
      },
    ),
  ]);

  return {
    metadata: metaResp.data || {},
    events: {
      accessRole: eventsResp.data?.accessRole,
      summary: eventsResp.data?.summary,
      timeZone: eventsResp.data?.timeZone,
      items: eventsResp.data?.items || [],
    },
  };
}

// Core testable handler for verifying whether an entered calendar ID is public and readable.
export async function handleVerifyClassCalendar(
  request: Pick<CallableRequest<VerifyClassCalendarRequest | undefined>, 'auth' | 'data'>,
  apiKey: string,
  deps: { probeCalendar?: ProbeCalendarFn } = {},
): Promise<VerifyClassCalendarResponse> {
  const email = verifiedAuthEmail(request);
  if (!email) {
    throw new HttpsError('unauthenticated', 'Please sign in with a verified email address.');
  }
  if (!apiKey) {
    throw new HttpsError('failed-precondition', 'Google Calendar API key is not configured.');
  }

  const raw = (request.data?.rawCalendarId || '').trim();
  const normalizedCalendarId = extractGoogleCalendarId(raw);
  if (!normalizedCalendarId || normalizedCalendarId.length > 512 || !normalizedCalendarId.includes('@')) {
    return {
      status: ClassCalendarVerificationStatus.InvalidFormat,
      normalizedCalendarId,
      calendarTitle: '',
      timeZone: '',
      upcomingEventCount: 0,
      message:
        'Enter a valid Google Calendar ID (for example, abc123@group.calendar.google.com) or paste a public Google Calendar link.',
    };
  }

  const probeCalendar = deps.probeCalendar ?? defaultProbePublicCalendar;
  try {
    const { metadata, events } = await probeCalendar(normalizedCalendarId, apiKey);
    const accessRole = (events.accessRole || metadata.accessRole || '').toLowerCase();
    const items = events.items || [];
    const calendarTitle = (metadata.summary || events.summary || '').trim();
    const timeZone = (metadata.timeZone || events.timeZone || '').trim();

    const allSummariesRedacted =
      items.length > 0 && items.every((item) => !(item.summary || '').trim());

    if (accessRole === 'freebusyreader' || allSummariesRedacted) {
      return {
        status: ClassCalendarVerificationStatus.FreeBusyOnly,
        normalizedCalendarId,
        calendarTitle,
        timeZone,
        upcomingEventCount: items.length,
        message:
          'This calendar is public, but set to "See only free/busy (hide details)". In Google Calendar → Settings and sharing → Access permissions for events, switch it to "See all event details" so class titles and times can be shown.',
      };
    }

    return {
      status: ClassCalendarVerificationStatus.PublicOk,
      normalizedCalendarId,
      calendarTitle,
      timeZone,
      upcomingEventCount: items.length,
      message: calendarTitle
        ? `Public calendar verified: ${calendarTitle}${timeZone ? ` (${timeZone})` : ''}.`
        : 'Public Google Calendar verified.',
    };
  } catch (err) {
    const statusCode = axios.isAxiosError(err) ? err.response?.status : undefined;
    if (statusCode === 404 || statusCode === 403) {
      return {
        status: ClassCalendarVerificationStatus.PrivateOrNotFound,
        normalizedCalendarId,
        calendarTitle: '',
        timeZone: '',
        upcomingEventCount: 0,
        message:
          'This calendar could not be accessed publicly (it is either private or the Calendar ID is incorrect). In Google Calendar → Settings and sharing → Access permissions for events, enable "Make available to public" and choose "See all event details".',
      };
    }
    logger.warn('verifyClassCalendar probe error:', {
      normalizedCalendarId,
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      status: ClassCalendarVerificationStatus.Error,
      normalizedCalendarId,
      calendarTitle: '',
      timeZone: '',
      upcomingEventCount: 0,
      message: 'Could not reach Google Calendar to verify right now. Please try again in a moment.',
    };
  }
}

// Obtains an OAuth 2.0 Bearer token for Google Calendar API `events.watch` / `channels.stop`.
// On Cloud Functions Gen 2 (Cloud Run), requests a scoped token directly from the GCE/Cloud Run
// metadata server; falls back to Firebase Admin ADC credential for local service-account runs.
export async function defaultGetCalendarAccessToken(): Promise<string> {
  try {
    const resp = await axios.get<{ access_token?: string }>(
      `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token?scopes=${encodeURIComponent(
        CALENDAR_READONLY_SCOPE,
      )}`,
      {
        headers: { 'Metadata-Flavor': 'Google' },
        timeout: 3000,
      },
    );
    if (resp.data?.access_token) {
      return resp.data.access_token;
    }
  } catch {
    // Fall back to Application Default Credentials when outside Cloud Run.
  }

  const tokenResult = await admin.credential.applicationDefault().getAccessToken();
  if (!tokenResult?.access_token) {
    throw new Error('Could not obtain Google OAuth access token for Calendar watch API.');
  }
  return tokenResult.access_token;
}

export async function defaultRegisterWatch(
  calendarId: string,
  channelId: string,
  webhookUrl: string,
  token: string,
  accessToken: string,
): Promise<{ resourceId: string; expirationMs: number }> {
  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(
    calendarId,
  )}/events/watch`;
  const resp = await axios.post<{
    id?: string;
    resourceId?: string;
    expiration?: string | number;
  }>(
    url,
    {
      id: channelId,
      type: 'web_hook',
      address: webhookUrl,
      token,
    },
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      timeout: 10000,
    },
  );
  const resourceId = resp.data?.resourceId || '';
  const expirationMs = Number(resp.data?.expiration || 0);
  if (!resourceId) {
    throw new Error('Google Calendar events.watch response omitted resourceId.');
  }
  return {
    resourceId,
    expirationMs: Number.isFinite(expirationMs) && expirationMs > 0
      ? expirationMs
      : Date.now() + 7 * 24 * 3600 * 1000,
  };
}

export async function defaultStopWatch(
  channelId: string,
  resourceId: string,
  accessToken: string,
): Promise<void> {
  if (!channelId || !resourceId) return;
  try {
    await axios.post(
      'https://www.googleapis.com/calendar/v3/channels/stop',
      { id: channelId, resourceId },
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        timeout: 8000,
      },
    );
  } catch (err) {
    // Stopping an already-expired or unknown channel returns 404; safe to ignore.
    logger.debug('channels.stop non-fatal error:', {
      channelId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function ensureWatchForCalendar(
  db: admin.firestore.Firestore,
  calendarId: string,
  ownerRefs: ClassCalendarWatchOwnerRef[],
  webhookUrl: string,
  webhookSecret: string,
  deps: {
    getAccessToken?: GetAccessTokenFn;
    registerWatch?: RegisterWatchFn;
    stopWatch?: StopWatchFn;
    nowMs?: number;
    generateChannelId?: () => string;
  } = {},
): Promise<{ status: 'reused' | 'registered' | 'skipped' | 'error'; error?: string }> {
  if (!calendarId || !webhookSecret || !webhookUrl) {
    return { status: 'skipped' };
  }

  const nowMs = deps.nowMs ?? Date.now();
  const watchDocId = buildCalendarWatchDocId(calendarId);
  const watchRef = db.collection(FirestoreCollection.ClassCalendarWatches).doc(watchDocId);
  const existingSnap = await watchRef.get();
  const existing = existingSnap.exists ? (existingSnap.data() as Partial<ClassCalendarWatch>) : null;

  // Reuse an active channel if it has more than 48h left before expiry.
  if (
    existing?.channelId &&
    existing?.resourceId &&
    typeof existing.expirationMs === 'number' &&
    existing.expirationMs > nowMs + WATCH_RENEW_BUFFER_MS
  ) {
    await watchRef.set(
      {
        ownerRefs,
        lastUpdated: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    return { status: 'reused' };
  }

  const getAccessToken = deps.getAccessToken ?? defaultGetCalendarAccessToken;
  const registerWatch = deps.registerWatch ?? defaultRegisterWatch;
  const stopWatch = deps.stopWatch ?? defaultStopWatch;
  const channelId = deps.generateChannelId ? deps.generateChannelId() : crypto.randomUUID();
  const token = computeWatchChannelToken(webhookSecret, channelId, watchDocId);

  try {
    const accessToken = await getAccessToken();
    const { resourceId, expirationMs } = await registerWatch(
      calendarId,
      channelId,
      webhookUrl,
      token,
      accessToken,
    );

    if (existing?.channelId && existing?.resourceId) {
      await stopWatch(existing.channelId, existing.resourceId, accessToken);
    }

    const fsDoc: ClassCalendarWatchFsDoc = {
      calendarId,
      channelId,
      resourceId,
      expirationMs,
      ownerRefs,
      lastPushAt: existing?.lastPushAt || '',
      lastPushSyncedAtMs: existing?.lastPushSyncedAtMs || 0,
      lastError: '',
      lastUpdated: FieldValue.serverTimestamp(),
    };
    await watchRef.set(fsDoc);
    return { status: 'registered' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn('Failed to register Google Calendar watch channel:', {
      calendarId,
      error: message,
    });
    await watchRef.set(
      {
        calendarId,
        ownerRefs,
        lastError: message,
        lastUpdated: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    return { status: 'error', error: message };
  }
}

// Reconciles Google Calendar watch channels against all currently active indexable owners:
// ensures every active calendar has a live channel (renewing within 48h of expiry) and
// stops/removes channels for calendars no longer referenced by any active owner.
export async function reconcileCalendarWatches(
  db: admin.firestore.Firestore,
  webhookUrl: string,
  webhookSecret: string,
  deps: {
    getAccessToken?: GetAccessTokenFn;
    registerWatch?: RegisterWatchFn;
    stopWatch?: StopWatchFn;
    nowMs?: number;
    generateChannelId?: () => string;
  } = {},
): Promise<{
  registered: number;
  reused: number;
  removed: number;
  errors: string[];
}> {
  if (!webhookSecret || !webhookUrl) {
    return { registered: 0, reused: 0, removed: 0, errors: [] };
  }

  const owners = await listIndexableCalendarOwners(db);
  const byCalendarId = new Map<string, ClassCalendarWatchOwnerRef[]>();
  for (const o of owners) {
    const existing = byCalendarId.get(o.calendarId) ?? [];
    existing.push({ ownerType: o.ownerType, ownerId: o.ownerId });
    byCalendarId.set(o.calendarId, existing);
  }

  let registered = 0;
  let reused = 0;
  let removed = 0;
  const errors: string[] = [];

  const activeWatchDocIds = new Set<string>();
  for (const [calendarId, ownerRefs] of byCalendarId.entries()) {
    activeWatchDocIds.add(buildCalendarWatchDocId(calendarId));
    const res = await ensureWatchForCalendar(
      db,
      calendarId,
      ownerRefs,
      webhookUrl,
      webhookSecret,
      deps,
    );
    if (res.status === 'registered') registered++;
    else if (res.status === 'reused') reused++;
    else if (res.status === 'error' && res.error) errors.push(`${calendarId}: ${res.error}`);
  }

  // Stop and delete orphaned watch channels.
  const allWatchesSnap = await db.collection(FirestoreCollection.ClassCalendarWatches).get();
  let cachedToken: string | null = null;
  const getAccessToken = deps.getAccessToken ?? defaultGetCalendarAccessToken;
  const stopWatch = deps.stopWatch ?? defaultStopWatch;

  for (const docSnap of allWatchesSnap.docs) {
    if (activeWatchDocIds.has(docSnap.id)) continue;
    const data = docSnap.data() as Partial<ClassCalendarWatch>;
    if (data.channelId && data.resourceId) {
      try {
        if (!cachedToken) cachedToken = await getAccessToken();
        await stopWatch(data.channelId, data.resourceId, cachedToken);
      } catch {
        // Ignore stop errors when pruning orphaned watch channels.
      }
    }
    await docSnap.ref.delete();
    removed++;
  }

  return { registered, reused, removed, errors };
}

export interface WebhookRequestLike {
  headers: Record<string, string | string[] | undefined>;
}

export interface WebhookResult {
  statusCode: number;
  body: string;
  syncedCalendars?: number;
}

function getHeader(headers: Record<string, string | string[] | undefined>, name: string): string {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? (v[0] || '') : (v || '');
    }
  }
  return '';
}

// Core testable handler for incoming Google Calendar push notifications.
export async function handleGoogleCalendarWebhook(
  db: admin.firestore.Firestore,
  req: WebhookRequestLike,
  apiKey: string,
  webhookSecret: string,
  deps: {
    fetchEvents?: FetchCalendarEventsFn;
    geocodeLookup?: GeocodeLookupFn;
    nowMs?: number;
  } = {},
): Promise<WebhookResult> {
  if (!webhookSecret) {
    return { statusCode: 503, body: 'Webhook secret not configured' };
  }

  const channelId = getHeader(req.headers, 'x-goog-channel-id').trim();
  const resourceId = getHeader(req.headers, 'x-goog-resource-id').trim();
  const resourceState = getHeader(req.headers, 'x-goog-resource-state').trim().toLowerCase();
  const channelToken = getHeader(req.headers, 'x-goog-channel-token').trim();

  if (!channelId || !resourceId || !channelToken) {
    return { statusCode: 400, body: 'Missing Google Calendar notification headers' };
  }

  const snap = await db
    .collection(FirestoreCollection.ClassCalendarWatches)
    .where('channelId', '==', channelId)
    .limit(1)
    .get();

  if (snap.empty) {
    return { statusCode: 404, body: 'Unknown watch channel' };
  }

  const watchDoc = snap.docs[0];
  const watchData = watchDoc.data() as Partial<ClassCalendarWatch>;

  if (
    watchData.resourceId !== resourceId ||
    !verifyWatchChannelToken(webhookSecret, channelId, watchDoc.id, channelToken)
  ) {
    return { statusCode: 403, body: 'Invalid channel token or resource ID' };
  }

  const nowMs = deps.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Initial Google handshake ping: acknowledge without running a redundant sync.
  if (resourceState === 'sync') {
    await watchDoc.ref.set(
      { lastPushAt: nowIso, lastUpdated: FieldValue.serverTimestamp() },
      { merge: true },
    );
    return { statusCode: 200, body: 'ok (sync)' };
  }

  // Debounce burst notifications arriving within 3 seconds of the last push sync.
  const lastPushSyncedAtMs = typeof watchData.lastPushSyncedAtMs === 'number' ? watchData.lastPushSyncedAtMs : 0;
  if (nowMs - lastPushSyncedAtMs < PUSH_DEBOUNCE_MS) {
    return { statusCode: 200, body: 'ok (debounced)', syncedCalendars: 0 };
  }

  const ownerRefs = Array.isArray(watchData.ownerRefs) ? watchData.ownerRefs : [];
  let syncedCalendars = 0;

  if (apiKey && ownerRefs.length > 0) {
    for (const ref of ownerRefs) {
      const res = await syncCalendarsToIndex(db, apiKey, {
        ownerType: ref.ownerType,
        ownerId: ref.ownerId,
        fetchEvents: deps.fetchEvents,
        geocodeLookup: deps.geocodeLookup,
        nowMs,
      });
      syncedCalendars += res.calendarsSynced;
    }
  }

  await watchDoc.ref.set(
    {
      lastPushAt: nowIso,
      lastPushSyncedAtMs: nowMs,
      lastUpdated: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );

  return { statusCode: 200, body: 'ok', syncedCalendars };
}

// Helper shared by Firestore document triggers to react only when calendar/check-in fields change.
function hasSchoolCalendarConfigChanged(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
): boolean {
  const bCal = extractGoogleCalendarId(String(before?.['schoolClassGoogleCalendarId'] || ''));
  const aCal = extractGoogleCalendarId(String(after?.['schoolClassGoogleCalendarId'] || ''));
  const bEnabled = before?.['classCheckInEnabled'] === true;
  const aEnabled = after?.['classCheckInEnabled'] === true;
  const bId = String(before?.['schoolId'] || '').trim();
  const aId = String(after?.['schoolId'] || '').trim();
  return bCal !== aCal || bEnabled !== aEnabled || bId !== aId;
}

function hasMemberCalendarConfigChanged(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
): boolean {
  const bCal = extractGoogleCalendarId(String(before?.['publicClassGoogleCalendarId'] || ''));
  const aCal = extractGoogleCalendarId(String(after?.['publicClassGoogleCalendarId'] || ''));
  const bEnabled = before?.['classCheckInEnabled'] === true;
  const aEnabled = after?.['classCheckInEnabled'] === true;
  const bSep = before?.['classCheckInSeparateFromSchool'] === true;
  const aSep = after?.['classCheckInSeparateFromSchool'] === true;
  const bInstId = String(before?.['instructorId'] || '').trim();
  const aInstId = String(after?.['instructorId'] || '').trim();
  return bCal !== aCal || bEnabled !== aEnabled || bSep !== aSep || bInstId !== aInstId;
}

export const verifyClassCalendar = onCall(
  { secrets: [calendarApiKey], cors: allowedOrigins },
  async (request: CallableRequest<VerifyClassCalendarRequest | undefined>) => {
    return handleVerifyClassCalendar(request, calendarApiKey.value());
  },
);

export const googleCalendarWebhook = onRequest(
  { secrets: [calendarApiKey, calendarWebhookSecret] },
  async (req, res) => {
    if (req.method !== 'POST') {
      res.status(405).send('Method Not Allowed');
      return;
    }
    const result = await handleGoogleCalendarWebhook(
      admin.firestore(),
      { headers: req.headers },
      calendarApiKey.value(),
      calendarWebhookSecret.value(),
    );
    res.status(result.statusCode).send(result.body);
  },
);

export const renewCalendarWatches = onSchedule(
  {
    schedule: 'every 24 hours',
    secrets: [calendarWebhookSecret],
  },
  async () => {
    const secret = calendarWebhookSecret.value();
    if (!secret) {
      logger.info('Skipping renewCalendarWatches: GOOGLE_CALENDAR_WEBHOOK_SECRET not configured.');
      return;
    }
    const result = await reconcileCalendarWatches(admin.firestore(), buildWebhookUrl(), secret);
    logger.info('Completed renewCalendarWatches', result);
  },
);

export const onSchoolCalendarConfigWritten = onDocumentWritten(
  {
    document: `${FirestoreCollection.Schools}/{schoolDocId}`,
    secrets: [calendarApiKey, calendarWebhookSecret],
  },
  async (event) => {
    const before = event.data?.before.data() as Record<string, unknown> | undefined;
    const after = event.data?.after.data() as Record<string, unknown> | undefined;
    if (!hasSchoolCalendarConfigChanged(before, after)) return;

    const db = admin.firestore();
    const apiKey = calendarApiKey.value();
    const ownerId = String(
      after?.['schoolId'] || before?.['schoolId'] || event.params.schoolDocId || '',
    ).trim();
    const calId = extractGoogleCalendarId(String(after?.['schoolClassGoogleCalendarId'] || ''));
    const enabled = after?.['classCheckInEnabled'] === true;

    if (ownerId) {
      if (enabled && calId && apiKey) {
        await syncCalendarsToIndex(db, apiKey, {
          ownerType: ClassCalendarOwnerType.School,
          ownerId,
        });
      } else {
        await pruneOwnerIndexEntries(db, ClassCalendarOwnerType.School, ownerId);
      }
    }

    const secret = calendarWebhookSecret.value();
    if (secret) {
      await reconcileCalendarWatches(db, buildWebhookUrl(), secret);
    }
  },
);

export const onMemberCalendarConfigWritten = onDocumentWritten(
  {
    document: `${FirestoreCollection.Members}/{memberDocId}`,
    secrets: [calendarApiKey, calendarWebhookSecret],
  },
  async (event) => {
    const before = event.data?.before.data() as Record<string, unknown> | undefined;
    const after = event.data?.after.data() as Record<string, unknown> | undefined;
    if (!hasMemberCalendarConfigChanged(before, after)) return;

    const db = admin.firestore();
    const apiKey = calendarApiKey.value();
    const ownerId = String(
      after?.['instructorId'] || before?.['instructorId'] || event.params.memberDocId || '',
    ).trim();
    const calId = extractGoogleCalendarId(String(after?.['publicClassGoogleCalendarId'] || ''));
    const enabled = after?.['classCheckInEnabled'] === true;

    if (ownerId) {
      // If the instructor shares a school calendar (and isn't keeping it separate),
      // listIndexableCalendarOwners automatically redirects sync to the linked school
      // while pruning any leftover instructor-scoped index docs.
      const activeOwners: IndexableCalendarOwner[] = await listIndexableCalendarOwners(db, {
        ownerType: ClassCalendarOwnerType.Instructor,
        ownerId,
      });
      if (enabled && calId && apiKey && activeOwners.length > 0) {
        await syncCalendarsToIndex(db, apiKey, {
          ownerType: ClassCalendarOwnerType.Instructor,
          ownerId,
        });
        if (activeOwners[0].ownerType === ClassCalendarOwnerType.School) {
          await pruneOwnerIndexEntries(db, ClassCalendarOwnerType.Instructor, ownerId);
        }
      } else {
        await pruneOwnerIndexEntries(db, ClassCalendarOwnerType.Instructor, ownerId);
      }
    }

    const secret = calendarWebhookSecret.value();
    if (secret) {
      await reconcileCalendarWatches(db, buildWebhookUrl(), secret);
    }
  },
);
