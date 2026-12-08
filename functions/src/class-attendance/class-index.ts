/* class-index.ts
 *
 * Maintains the `/class_index` Firestore collection so students can discover
 * and check in to nearby/current classes without scanning a QR code.
 *
 * - `refreshClassIndex`: Hourly scheduled function indexing all schools with
 *   `schoolClassGoogleCalendarId` and instructors with `publicClassGoogleCalendarId`.
 * - `syncClassCalendarIndex`: Callable function allowing admins (all or single
 *   calendar) or school managers / instructors (their own calendar) to refresh
 *   the index on demand.
 * - Uses `/class_geocode_cache` to cache venue geocoding lookups so each venue
 *   address is resolved at most once per 90 days.
 */

import * as crypto from 'crypto';
import * as admin from 'firebase-admin';
import * as logger from 'firebase-functions/logger';
import axios from 'axios';
import { onCall, HttpsError, CallableRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import { FieldValue } from 'firebase-admin/firestore';
import { allowedOrigins, verifiedAuthEmail } from '../common';
import { FirestoreCollection } from '../data-model/collections';
import { School } from '../data-model/schools';
import { InstructorPublicData } from '../data-model/members';
import {
  extractGoogleCalendarId,
  GoogleCalendarEventItem,
  GoogleCalendarResponse,
} from '../calendar.types';
import {
  buildClassCalendarSettingsDocId,
  ClassCalendarOwnerType,
  ClassCalendarSyncStatus,
  ClassIndexEntryFsDoc,
  findLinkedSchoolForInstructorCalendar,
  GeoCoordinates,
  GeocodeCacheEntry,
  googleEventToClassIndexEntry,
  SharedCalendarSchoolRef,
  SyncClassCalendarIndexRequest,
  SyncClassCalendarIndexResponse,
  tryParseExplicitCoordinates,
} from '../data-model/class-attendance';
import {
  assertClassCheckInEnabled,
  callerManagesCalendarOwner,
  loadCallerAclContext,
} from './class-attendance-actions';

const calendarApiKey = defineSecret('GOOGLE_CALENDAR_API_KEY');

const INDEX_LOOKBACK_HOURS = 7 * 24;
const INDEX_LOOKAHEAD_DAYS = 30;
const STALE_CUTOFF_HOURS = 7 * 24;
const GEOCODE_CACHE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export interface IndexableCalendarOwner {
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
  ownerDocId: string;
  ownerName: string;
  calendarId: string;
  defaultLocation: string;
  city: string;
  country: string;
}

export type FetchCalendarEventsFn = (
  calendarId: string,
  timeMin: string,
  timeMax: string,
  apiKey: string,
) => Promise<GoogleCalendarEventItem[]>;

export type GeocodeLookupFn = (query: string) => Promise<{
  lat: number;
  lng: number;
  label: string;
} | null>;

// Default Google Calendar v3 event fetcher for a time range.
export async function defaultFetchCalendarEvents(
  calendarId: string,
  timeMin: string,
  timeMax: string,
  apiKey: string,
): Promise<GoogleCalendarEventItem[]> {
  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(
    calendarId,
  )}/events`;
  const response = await axios.get<GoogleCalendarResponse>(url, {
    params: {
      key: apiKey,
      singleEvents: true,
      orderBy: 'startTime',
      timeMin,
      timeMax,
      maxResults: 100,
    },
    timeout: 10000,
  });
  return response.data.items || [];
}

// Default OpenStreetMap Nominatim geocoder (used only on cache misses).
export async function defaultNominatimGeocode(
  query: string,
): Promise<{ lat: number; lng: number; label: string } | null> {
  try {
    const response = await axios.get<
      Array<{ lat?: string; lon?: string; display_name?: string }>
    >('https://nominatim.openstreetmap.org/search', {
      params: { format: 'json', limit: 1, q: query },
      headers: {
        'User-Agent': 'ILCMembersPortal/1.0 (class-check-in-index)',
      },
      timeout: 5000,
    });
    const first = Array.isArray(response.data) ? response.data[0] : undefined;
    if (!first?.lat || !first?.lon) return null;
    const lat = Number(first.lat);
    const lng = Number(first.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return { lat, lng, label: first.display_name || query };
  } catch (err) {
    logger.warn('Geocode lookup failed (gracefully continuing without coords):', {
      query,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

// Returns true for strings that look like online meeting links rather than physical venues.
export function isOnlineOnlyLocation(location: string): boolean {
  const lower = location.trim().toLowerCase();
  if (!lower) return true;
  return (
    /^https?:\/\//.test(lower) ||
    lower === 'online' ||
    lower === 'zoom' ||
    lower.includes('zoom.us') ||
    lower.includes('meet.google.com') ||
    lower.includes('teams.microsoft.com')
  );
}

export function buildGeocodeCacheDocId(normalizedQuery: string): string {
  return crypto.createHash('sha256').update(normalizedQuery).digest('hex').slice(0, 32);
}

// Resolves coordinates for a venue address, consulting `/class_geocode_cache` first.
export async function geocodeLocationCached(
  db: admin.firestore.Firestore,
  rawLocation: string,
  lookupFn: GeocodeLookupFn = defaultNominatimGeocode,
  nowMs: number = Date.now(),
): Promise<GeoCoordinates | null> {
  const trimmed = (rawLocation || '').trim();
  if (!trimmed || isOnlineOnlyLocation(trimmed)) {
    return null;
  }

  const explicit = tryParseExplicitCoordinates(trimmed);
  if (explicit) {
    return explicit;
  }

  const normalizedQuery = trimmed.toLowerCase().replace(/\s+/g, ' ');
  const cacheId = buildGeocodeCacheDocId(normalizedQuery);
  const cacheRef = db.collection(FirestoreCollection.ClassGeocodeCache).doc(cacheId);

  try {
    const snap = await cacheRef.get();
    if (snap.exists) {
      const cached = snap.data() as Partial<GeocodeCacheEntry>;
      const updatedMs = cached.lastUpdated ? Date.parse(cached.lastUpdated) : 0;
      if (updatedMs > 0 && nowMs - updatedMs < GEOCODE_CACHE_TTL_MS) {
        if (typeof cached.lat === 'number' && typeof cached.lng === 'number') {
          return { lat: cached.lat, lng: cached.lng };
        }
        return null;
      }
    }
  } catch (err) {
    logger.warn('Geocode cache read failed:', err);
  }

  const resolved = await lookupFn(trimmed);
  const cacheEntry: Omit<GeocodeCacheEntry, 'docId'> = {
    normalizedQuery,
    lat: resolved ? resolved.lat : null,
    lng: resolved ? resolved.lng : null,
    resolvedLabel: resolved ? resolved.label : '',
    lastUpdated: new Date(nowMs).toISOString(),
  };

  try {
    await cacheRef.set(cacheEntry);
  } catch (err) {
    logger.warn('Geocode cache write failed:', err);
  }

  return resolved ? { lat: resolved.lat, lng: resolved.lng } : null;
}

// Builds a human-readable default address string from a School document.
export function buildSchoolLocationString(school: Partial<School>): string {
  return [
    school.schoolAddress,
    school.schoolCity,
    school.schoolCountyOrState,
    school.schoolCountry,
  ]
    .map((s) => (s || '').trim())
    .filter(Boolean)
    .join(', ');
}

// Builds a human-readable default location string from an InstructorPublicData document.
export function buildInstructorLocationString(instructor: Partial<InstructorPublicData>): string {
  return [
    instructor.publicRegionOrCity,
    instructor.publicCountyOrState,
    instructor.country,
  ]
    .map((s) => (s || '').trim())
    .filter(Boolean)
    .join(', ');
}

// Collects all schools and instructors that have a configured public class calendar.
export async function listIndexableCalendarOwners(
  db: admin.firestore.Firestore,
  filter?: { ownerType?: ClassCalendarOwnerType; ownerId?: string },
): Promise<IndexableCalendarOwner[]> {
  const owners: IndexableCalendarOwner[] = [];
  const filterType = filter?.ownerType;
  const filterId = (filter?.ownerId || '').trim();

  // Always load schools so instructor calendars sharing a school's calendar ID
  // can be deduplicated (or redirected to the school on single-owner sync).
  const allSchoolsSnap = await db.collection(FirestoreCollection.Schools).get();
  const schoolRefs: SharedCalendarSchoolRef[] = [];
  const enabledSchoolOwnerByDocId = new Map<string, IndexableCalendarOwner>();

  for (const docSnap of allSchoolsSnap.docs) {
    const school = docSnap.data() as Partial<School>;
    const ownerId = (school.schoolId || docSnap.id).trim();
    const calendarId = extractGoogleCalendarId(school.schoolClassGoogleCalendarId || '');
    schoolRefs.push({
      docId: docSnap.id,
      schoolId: ownerId,
      schoolName: (school.schoolName || ownerId).trim(),
      schoolClassGoogleCalendarId: school.schoolClassGoogleCalendarId || '',
      classCheckInEnabled: school.classCheckInEnabled === true,
      ownerInstructorId: school.ownerInstructorId || '',
      ownerMemberDocId: school.ownerMemberDocId || '',
      managerInstructorIds: Array.isArray(school.managerInstructorIds)
        ? school.managerInstructorIds
        : [],
    });

    if (school.classCheckInEnabled === true && calendarId && ownerId) {
      const indexable: IndexableCalendarOwner = {
        ownerType: ClassCalendarOwnerType.School,
        ownerId,
        ownerDocId: docSnap.id,
        ownerName: (school.schoolName || ownerId).trim(),
        calendarId,
        defaultLocation: buildSchoolLocationString(school),
        city: (school.schoolCity || '').trim(),
        country: (school.schoolCountry || '').trim(),
      };
      enabledSchoolOwnerByDocId.set(docSnap.id, indexable);
      if (
        (!filterType || filterType === ClassCalendarOwnerType.School) &&
        (!filterId || ownerId === filterId || docSnap.id === filterId)
      ) {
        owners.push(indexable);
      }
    }
  }

  if (!filterType || filterType === ClassCalendarOwnerType.Instructor) {
    const instructorsSnap = filterId
      ? await db
          .collection(FirestoreCollection.Instructors)
          .where('instructorId', '==', filterId)
          .get()
      : await db.collection(FirestoreCollection.Instructors).get();

    for (const docSnap of instructorsSnap.docs) {
      const instructor = docSnap.data() as Partial<InstructorPublicData>;
      const calendarId = extractGoogleCalendarId(instructor.publicClassGoogleCalendarId || '');
      const ownerId = (instructor.instructorId || docSnap.id).trim();
      if (!calendarId || !ownerId) continue;

      const linkedSchool = findLinkedSchoolForInstructorCalendar(
        {
          docId: docSnap.id,
          instructorId: ownerId,
          primarySchoolId: instructor.primarySchoolId || '',
          publicClassGoogleCalendarId: instructor.publicClassGoogleCalendarId || '',
          classCheckInSeparateFromSchool: instructor.classCheckInSeparateFromSchool === true,
        },
        schoolRefs,
        { requireCheckInEnabled: true },
      );

      if (linkedSchool) {
        // On a targeted instructor sync, redirect to the linked school owner;
        // on a full refresh, skip so we never duplicate the school's classes.
        if (filterType === ClassCalendarOwnerType.Instructor) {
          const schoolOwner = enabledSchoolOwnerByDocId.get(linkedSchool.docId);
          if (schoolOwner) {
            owners.push(schoolOwner);
          }
        }
        continue;
      }

      if (instructor.classCheckInEnabled !== true) continue;
      owners.push({
        ownerType: ClassCalendarOwnerType.Instructor,
        ownerId,
        ownerDocId: docSnap.id,
        ownerName: (instructor.name || ownerId).trim(),
        calendarId,
        defaultLocation: buildInstructorLocationString(instructor),
        city: (instructor.publicRegionOrCity || '').trim(),
        country: (instructor.country || '').trim(),
      });
    }
  }

  return owners;
}

// Syncs one calendar owner's upcoming/recent events into `/class_index`, removing stale entries.
export async function syncSingleCalendarToIndex(
  db: admin.firestore.Firestore,
  owner: IndexableCalendarOwner,
  apiKey: string,
  deps: {
    fetchEvents?: FetchCalendarEventsFn;
    geocodeLookup?: GeocodeLookupFn;
    nowMs?: number;
  } = {},
): Promise<{ entriesUpserted: number; entriesRemoved: number }> {
  const nowMs = deps.nowMs ?? Date.now();
  const fetchEvents = deps.fetchEvents ?? defaultFetchCalendarEvents;
  const geocodeLookup = deps.geocodeLookup ?? defaultNominatimGeocode;

  const timeMin = new Date(nowMs - INDEX_LOOKBACK_HOURS * 3600 * 1000).toISOString();
  const timeMax = new Date(nowMs + INDEX_LOOKAHEAD_DAYS * 24 * 3600 * 1000).toISOString();

  const items = await fetchEvents(owner.calendarId, timeMin, timeMax, apiKey);

  // Resolve coordinates per distinct venue string to avoid redundant cache reads.
  const coordsByLocation = new Map<string, GeoCoordinates | null>();
  const resolveCoords = async (loc: string): Promise<GeoCoordinates | null> => {
    const key = loc.trim();
    if (coordsByLocation.has(key)) {
      return coordsByLocation.get(key) ?? null;
    }
    const coords = await geocodeLocationCached(db, key, geocodeLookup, nowMs);
    coordsByLocation.set(key, coords);
    return coords;
  };

  const activeDocIds = new Set<string>();
  let entriesUpserted = 0;

  for (const item of items) {
    if (!item.id) continue;
    const loc = (item.location || '').trim() || owner.defaultLocation;
    const coords = await resolveCoords(loc);
    const entry = googleEventToClassIndexEntry(item, owner, coords);
    if (entry.startMs <= 0) continue;

    activeDocIds.add(entry.docId);
    const { docId, ...withoutDocId } = entry;
    const fsDoc: ClassIndexEntryFsDoc = {
      ...withoutDocId,
      lastUpdated: FieldValue.serverTimestamp(),
    };
    await db.collection(FirestoreCollection.ClassIndex).doc(docId).set(fsDoc);
    entriesUpserted++;
  }

  // Prune stale or cancelled events for this owner.
  const existingSnap = await db
    .collection(FirestoreCollection.ClassIndex)
    .where('ownerType', '==', owner.ownerType)
    .where('ownerId', '==', owner.ownerId)
    .get();

  const staleCutoffMs = nowMs - STALE_CUTOFF_HOURS * 3600 * 1000;
  let entriesRemoved = 0;
  for (const existingDoc of existingSnap.docs) {
    const data = existingDoc.data() as { startMs?: number };
    const startMs = typeof data.startMs === 'number' ? data.startMs : 0;
    if (!activeDocIds.has(existingDoc.id) || startMs < staleCutoffMs) {
      await existingDoc.ref.delete();
      entriesRemoved++;
    }
  }

  return { entriesUpserted, entriesRemoved };
}

// Persists sync/visibility health onto /class_calendar_settings/{ownerType}__{ownerId}
// using merge so user-configured balance defaults are always preserved.
export async function recordCalendarSyncHealth(
  db: admin.firestore.Firestore,
  owner: IndexableCalendarOwner,
  status: ClassCalendarSyncStatus,
  errorMessage = '',
  nowMs: number = Date.now(),
): Promise<void> {
  const settingsDocId = buildClassCalendarSettingsDocId(owner.ownerType, owner.ownerId);
  try {
    await db
      .collection(FirestoreCollection.ClassCalendarSettings)
      .doc(settingsDocId)
      .set(
        {
          ownerType: owner.ownerType,
          ownerId: owner.ownerId,
          ownerDocId: owner.ownerDocId,
          ownerName: owner.ownerName,
          calendarSyncStatus: status,
          calendarSyncError: errorMessage,
          calendarLastSyncedAt: new Date(nowMs).toISOString(),
          lastUpdated: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
  } catch (err) {
    logger.warn('Failed to persist calendar sync health:', {
      settingsDocId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// Removes all /class_index entries belonging to a single owner (used when check-in
// is disabled or a calendar ID is cleared).
export async function pruneOwnerIndexEntries(
  db: admin.firestore.Firestore,
  ownerType: ClassCalendarOwnerType,
  ownerId: string,
): Promise<number> {
  const snap = await db
    .collection(FirestoreCollection.ClassIndex)
    .where('ownerType', '==', ownerType)
    .where('ownerId', '==', ownerId)
    .get();
  let removed = 0;
  for (const d of snap.docs) {
    await d.ref.delete();
    removed++;
  }
  return removed;
}

// Syncs all matching calendar owners and aggregates totals/errors.
export async function syncCalendarsToIndex(
  db: admin.firestore.Firestore,
  apiKey: string,
  options: {
    ownerType?: ClassCalendarOwnerType;
    ownerId?: string;
    fetchEvents?: FetchCalendarEventsFn;
    geocodeLookup?: GeocodeLookupFn;
    nowMs?: number;
  } = {},
): Promise<SyncClassCalendarIndexResponse> {
  const owners = await listIndexableCalendarOwners(db, {
    ownerType: options.ownerType,
    ownerId: options.ownerId,
  });

  let calendarsSynced = 0;
  let entriesUpserted = 0;
  let entriesRemoved = 0;
  const errors: string[] = [];

  for (const owner of owners) {
    try {
      const result = await syncSingleCalendarToIndex(db, owner, apiKey, {
        fetchEvents: options.fetchEvents,
        geocodeLookup: options.geocodeLookup,
        nowMs: options.nowMs,
      });
      calendarsSynced++;
      entriesUpserted += result.entriesUpserted;
      entriesRemoved += result.entriesRemoved;
      await recordCalendarSyncHealth(
        db,
        owner,
        ClassCalendarSyncStatus.Ok,
        '',
        options.nowMs,
      );
    } catch (err) {
      const statusCode = axios.isAxiosError(err) ? err.response?.status : undefined;
      const isPrivateOrMissing = statusCode === 403 || statusCode === 404;
      const syncStatus = isPrivateOrMissing
        ? ClassCalendarSyncStatus.PrivateOrNotFound
        : ClassCalendarSyncStatus.Error;
      const friendlyError = isPrivateOrMissing
        ? 'Google Calendar is private or could not be found. Make the calendar public ("See all event details") in Google Calendar settings.'
        : err instanceof Error
          ? err.message
          : String(err);

      await recordCalendarSyncHealth(db, owner, syncStatus, friendlyError, options.nowMs);

      const msg = `${owner.ownerType}:${owner.ownerId}: ${
        err instanceof Error ? err.message : String(err)
      }`;
      logger.warn('Failed to sync calendar to class_index:', msg);
      errors.push(msg);
    }
  }

  // During a full refresh, remove stale index entries belonging to owners that
  // disabled check-in or now redirect to an associated school calendar.
  if (!options.ownerType && !options.ownerId && errors.length === 0) {
    const activeOwnerKeys = new Set(owners.map((o) => `${o.ownerType}:${o.ownerId}`));
    const allIndexedSnap = await db.collection(FirestoreCollection.ClassIndex).get();
    for (const docSnap of allIndexedSnap.docs) {
      const data = docSnap.data() as { ownerType?: string; ownerId?: string };
      const key = `${data.ownerType || ''}:${data.ownerId || ''}`;
      if (!activeOwnerKeys.has(key)) {
        await docSnap.ref.delete();
        entriesRemoved++;
      }
    }
  }

  return { calendarsSynced, entriesUpserted, entriesRemoved, errors };
}

// Core callable handler for on-demand index sync (exported for unit testing).
export async function handleSyncClassCalendarIndex(
  db: admin.firestore.Firestore,
  request: Pick<CallableRequest<SyncClassCalendarIndexRequest | undefined>, 'auth' | 'data'>,
  apiKey: string,
  deps: {
    fetchEvents?: FetchCalendarEventsFn;
    geocodeLookup?: GeocodeLookupFn;
    nowMs?: number;
  } = {},
): Promise<SyncClassCalendarIndexResponse> {
  if (!apiKey) {
    throw new HttpsError(
      'failed-precondition',
      'Google Calendar API key is not configured.',
    );
  }
  const email = verifiedAuthEmail(request);
  if (!email) {
    throw new HttpsError(
      'unauthenticated',
      'Please sign in with a verified email address.',
    );
  }
  const caller = await loadCallerAclContext(db, email);
  await assertClassCheckInEnabled(db, caller);

  const ownerType = request.data?.ownerType;
  const ownerId = (request.data?.ownerId || '').trim();

  if (!ownerType || !ownerId) {
    if (!caller.isAdmin) {
      throw new HttpsError(
        'permission-denied',
        'Only admins can trigger a full index refresh. Specify a school or instructor ID.',
      );
    }
    return syncCalendarsToIndex(db, apiKey, deps);
  }

  const owners = await listIndexableCalendarOwners(db, { ownerType, ownerId });
  if (owners.length === 0) {
    throw new HttpsError(
      'not-found',
      'No class calendar is configured for this school or instructor.',
    );
  }
  const target = owners[0];
  if (!callerManagesCalendarOwner(caller, target.ownerType, target.ownerDocId, target.ownerId)) {
    throw new HttpsError(
      'permission-denied',
      'You do not have permission to refresh this calendar index.',
    );
  }

  return syncCalendarsToIndex(db, apiKey, {
    ownerType: target.ownerType,
    ownerId: target.ownerId,
    ...deps,
  });
}

export const refreshClassIndex = onSchedule(
  {
    schedule: 'every 60 minutes',
    secrets: [calendarApiKey],
  },
  async () => {
    const apiKey = calendarApiKey.value();
    if (!apiKey) {
      logger.warn('Skipping refreshClassIndex: GOOGLE_CALENDAR_API_KEY not configured.');
      return;
    }
    const result = await syncCalendarsToIndex(admin.firestore(), apiKey);
    logger.info('Completed scheduled refreshClassIndex', result);
  },
);

export const syncClassCalendarIndex = onCall(
  { secrets: [calendarApiKey], cors: allowedOrigins },
  async (request: CallableRequest<SyncClassCalendarIndexRequest | undefined>) => {
    return handleSyncClassCalendarIndex(admin.firestore(), request, calendarApiKey.value());
  },
);
