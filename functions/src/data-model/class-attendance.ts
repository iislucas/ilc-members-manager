/* class-attendance.ts
 *
 * Domain types, Firestore converters, deterministic ID builders, and pure
 * time/location relevance ranking helpers for school & instructor class
 * check-in and attendance tracking.
 *
 * Firestore collections:
 *   - /class_index/{entryId}         Public read, server write (indexed upcoming/recent classes)
 *   - /class_checkins/{checkInId}    Student / school manager / instructor / admin read; server write
 *   - /class_geocode_cache/{hash}    Server-only geocode cache for venue addresses
 *   - /members/{docId}/checkInPreferences/default  Owner/admin read & write
 */

import { FsTimestamp, GenericFsDoc, normalizeLastUpdated } from './base';
import { GoogleCalendarEventItem } from '../calendar.types';

export const CHECK_IN_PREFERENCES_DOC_ID = 'default';

export enum ClassCalendarOwnerType {
  School = 'school',
  Instructor = 'instructor',
}

export enum ClassCheckInStatus {
  CheckedIn = 'checked_in',
  Cancelled = 'cancelled',
}

export enum ClassCheckInMethod {
  ClassQr = 'class_qr',
  CalendarQr = 'calendar_qr',
  NearbyIndex = 'nearby_index',
  Favorite = 'favorite',
  ManualInstructor = 'manual_instructor',
}

export enum ClassTimeProximity {
  HappeningNow = 'happening_now',
  StartingSoon = 'starting_soon',
  RecentlyEnded = 'recently_ended',
  Today = 'today',
  Upcoming = 'upcoming',
  Past = 'past',
}

// Indexed class occurrence stored in /class_index/{docId}.
export interface ClassIndexEntry {
  docId: string;
  ownerType: ClassCalendarOwnerType;
  ownerId: string; // Human-readable schoolId or instructorId
  ownerDocId: string; // Firestore docId of /schools/{id} or /members/{id}
  ownerName: string;
  calendarId: string;
  calendarEventId: string;
  summary: string;
  description: string;
  startTime: string; // ISO dateTime or YYYY-MM-DD
  endTime: string; // ISO dateTime or YYYY-MM-DD
  startMs: number; // UTC epoch ms for Firestore range queries
  endMs: number; // UTC epoch ms
  classDate: string; // YYYY-MM-DD
  location: string;
  city: string;
  country: string;
  lat: number | null;
  lng: number | null;
  htmlLink: string;
  lastUpdated: string;
}

export type ClassIndexEntryFsDoc = Omit<ClassIndexEntry, 'lastUpdated' | 'docId'> & {
  lastUpdated: FsTimestamp;
};

// Recorded student attendance check-in stored in /class_checkins/{docId}.
export interface ClassCheckIn {
  docId: string;
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
  ownerDocId: string;
  ownerName: string;
  calendarId: string;
  calendarEventId: string;
  classSummary: string;
  classStartTime: string;
  classEndTime: string;
  classStartMs: number;
  classDate: string; // YYYY-MM-DD
  classLocation: string;
  memberDocId: string;
  memberId: string;
  memberName: string;
  memberEmail: string;
  status: ClassCheckInStatus;
  method: ClassCheckInMethod;
  checkedInAt: string; // ISO timestamp
  checkedInByMemberDocId: string;
  checkedInByName: string;
  notes: string;
  lastUpdated: string;
}

export type ClassCheckInFsDoc = Omit<ClassCheckIn, 'lastUpdated' | 'docId'> & {
  lastUpdated: FsTimestamp;
};

// A single favorited school or instructor calendar saved by a student.
export interface CheckInFavorite {
  key: string; // e.g. 'school:SCH-001' or 'instructor:12'
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
  ownerDocId: string;
  ownerName: string;
  calendarId: string;
  addedAt: string;
}

// Per-member check-in preferences stored in /members/{docId}/checkInPreferences/default.
export interface CheckInPreferences {
  docId: string;
  favorites: CheckInFavorite[];
  useGeolocation: boolean;
  lastUpdated: string;
}

export type CheckInPreferencesFsDoc = Omit<CheckInPreferences, 'lastUpdated' | 'docId'> & {
  lastUpdated: FsTimestamp;
};

// Cached geocoding lookup result stored in /class_geocode_cache/{key}.
export interface GeocodeCacheEntry {
  docId: string;
  normalizedQuery: string;
  lat: number | null;
  lng: number | null;
  resolvedLabel: string;
  lastUpdated: string;
}

// Callable request & response contracts shared between Angular client and Cloud Functions.
export interface CheckInToClassRequest {
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
  calendarEventId: string;
  classSummary: string;
  classStartTime: string;
  classEndTime: string;
  classLocation: string;
  method: ClassCheckInMethod;
  memberDocId?: string; // Optional when caller manages multiple linked profiles
  notes?: string;
}

export interface CheckInToClassResponse {
  checkIn: ClassCheckIn;
  alreadyCheckedIn: boolean;
}

export interface CancelClassCheckInRequest {
  checkInDocId: string;
}

export interface CancelClassCheckInResponse {
  checkInDocId: string;
  status: ClassCheckInStatus;
}

export interface ManualCheckInStudentRequest {
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
  calendarEventId: string;
  classSummary: string;
  classStartTime: string;
  classEndTime: string;
  classLocation: string;
  memberDocId: string;
  notes?: string;
}

export interface ManualCheckInStudentResponse {
  checkIn: ClassCheckIn;
  alreadyCheckedIn: boolean;
}

export interface SyncClassCalendarIndexRequest {
  ownerType?: ClassCalendarOwnerType;
  ownerId?: string;
}

export interface SyncClassCalendarIndexResponse {
  calendarsSynced: number;
  entriesUpserted: number;
  entriesRemoved: number;
  errors: string[];
}

export interface GeoCoordinates {
  lat: number;
  lng: number;
}

export interface RankedClassProposal {
  entry: ClassIndexEntry;
  score: number;
  proximity: ClassTimeProximity;
  timeLabel: string;
  distanceKm: number | null;
  distanceLabel: string;
  isFavorite: boolean;
  matchesCity: boolean;
}

export function initClassIndexEntry(): ClassIndexEntry {
  return {
    docId: '',
    ownerType: ClassCalendarOwnerType.School,
    ownerId: '',
    ownerDocId: '',
    ownerName: '',
    calendarId: '',
    calendarEventId: '',
    summary: '',
    description: '',
    startTime: '',
    endTime: '',
    startMs: 0,
    endMs: 0,
    classDate: '',
    location: '',
    city: '',
    country: '',
    lat: null,
    lng: null,
    htmlLink: '',
    lastUpdated: new Date().toISOString(),
  };
}

export function firestoreDocToClassIndexEntry(doc: GenericFsDoc): ClassIndexEntry {
  const data = doc.data() as Partial<ClassIndexEntryFsDoc>;
  return {
    ...initClassIndexEntry(),
    ...data,
    lat: typeof data.lat === 'number' && Number.isFinite(data.lat) ? data.lat : null,
    lng: typeof data.lng === 'number' && Number.isFinite(data.lng) ? data.lng : null,
    startMs: typeof data.startMs === 'number' ? data.startMs : 0,
    endMs: typeof data.endMs === 'number' ? data.endMs : 0,
    lastUpdated: normalizeLastUpdated(data.lastUpdated),
    docId: doc.id,
  };
}

export function initClassCheckIn(): ClassCheckIn {
  return {
    docId: '',
    ownerType: ClassCalendarOwnerType.School,
    ownerId: '',
    ownerDocId: '',
    ownerName: '',
    calendarId: '',
    calendarEventId: '',
    classSummary: '',
    classStartTime: '',
    classEndTime: '',
    classStartMs: 0,
    classDate: '',
    classLocation: '',
    memberDocId: '',
    memberId: '',
    memberName: '',
    memberEmail: '',
    status: ClassCheckInStatus.CheckedIn,
    method: ClassCheckInMethod.ClassQr,
    checkedInAt: '',
    checkedInByMemberDocId: '',
    checkedInByName: '',
    notes: '',
    lastUpdated: new Date().toISOString(),
  };
}

export function firestoreDocToClassCheckIn(doc: GenericFsDoc): ClassCheckIn {
  const data = doc.data() as Partial<ClassCheckInFsDoc>;
  return {
    ...initClassCheckIn(),
    ...data,
    classStartMs: typeof data.classStartMs === 'number' ? data.classStartMs : 0,
    lastUpdated: normalizeLastUpdated(data.lastUpdated),
    docId: doc.id,
  };
}

export function initCheckInPreferences(): CheckInPreferences {
  return {
    docId: CHECK_IN_PREFERENCES_DOC_ID,
    favorites: [],
    useGeolocation: true,
    lastUpdated: new Date().toISOString(),
  };
}

export function firestoreDocToCheckInPreferences(doc: GenericFsDoc): CheckInPreferences {
  const data = doc.data() as Partial<CheckInPreferencesFsDoc>;
  return {
    ...initCheckInPreferences(),
    ...data,
    favorites: Array.isArray(data.favorites) ? data.favorites : [],
    useGeolocation: typeof data.useGeolocation === 'boolean' ? data.useGeolocation : true,
    lastUpdated: normalizeLastUpdated(data.lastUpdated),
    docId: doc.id,
  };
}

// Sanitizes a segment so it is safe and deterministic as part of a Firestore doc ID.
export function sanitizeDocIdSegment(raw: string): string {
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 160);
}

// Builds the canonical key for a favorited calendar owner (e.g. 'school:SCH-001').
export function buildFavoriteKey(ownerType: ClassCalendarOwnerType, ownerId: string): string {
  return `${ownerType}:${ownerId.trim()}`;
}

// Deterministic doc ID for /class_index/{docId}.
export function buildClassIndexDocId(
  ownerType: ClassCalendarOwnerType,
  ownerId: string,
  calendarEventId: string,
): string {
  return `${ownerType}__${sanitizeDocIdSegment(ownerId)}__${sanitizeDocIdSegment(calendarEventId)}`;
}

// Deterministic doc ID for /class_checkins/{docId} so repeated check-ins are idempotent.
export function buildClassCheckInDocId(
  ownerType: ClassCalendarOwnerType,
  ownerId: string,
  calendarEventId: string,
  memberDocId: string,
): string {
  return `${ownerType}__${sanitizeDocIdSegment(ownerId)}__${sanitizeDocIdSegment(calendarEventId)}__${sanitizeDocIdSegment(memberDocId)}`;
}

// Parses a Google Calendar start/end time string (ISO dateTime or YYYY-MM-DD) into epoch ms.
// Returns 0 if unparseable.
export function parseCalendarTimeMs(raw: string | undefined, isAllDayEnd = false): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  // Bare YYYY-MM-DD date (all-day event).
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ms = Date.parse(`${trimmed}T00:00:00Z`);
    if (Number.isNaN(ms)) return 0;
    return isAllDayEnd ? ms : ms;
  }
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? 0 : ms;
}

// Extracts YYYY-MM-DD from an ISO dateTime or bare YYYY-MM-DD string.
export function extractClassDateYmd(startTime: string | undefined): string {
  if (!startTime) return '';
  const match = startTime.trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : '';
}

// Converts a GoogleCalendarEventItem and owner metadata into a typed ClassIndexEntry.
export function googleEventToClassIndexEntry(
  event: GoogleCalendarEventItem,
  owner: {
    ownerType: ClassCalendarOwnerType;
    ownerId: string;
    ownerDocId: string;
    ownerName: string;
    calendarId: string;
    defaultLocation: string;
    city: string;
    country: string;
  },
  coords: GeoCoordinates | null = null,
): ClassIndexEntry {
  const startTime = event.start?.dateTime || event.start?.date || '';
  const endTime = event.end?.dateTime || event.end?.date || '';
  const startMs = parseCalendarTimeMs(startTime);
  let endMs = parseCalendarTimeMs(endTime, Boolean(event.end?.date && !event.end?.dateTime));
  // Default to a 60-minute class if end time is missing or invalid.
  if (startMs > 0 && (endMs <= startMs || endMs === 0)) {
    endMs = startMs + 60 * 60 * 1000;
  }
  const location = (event.location || '').trim() || owner.defaultLocation.trim();
  return {
    ...initClassIndexEntry(),
    docId: buildClassIndexDocId(owner.ownerType, owner.ownerId, event.id),
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    ownerDocId: owner.ownerDocId,
    ownerName: owner.ownerName,
    calendarId: owner.calendarId,
    calendarEventId: event.id,
    summary: (event.summary || 'Class').trim(),
    description: (event.description || '').trim().slice(0, 1000),
    startTime,
    endTime,
    startMs,
    endMs,
    classDate: extractClassDateYmd(startTime),
    location,
    city: owner.city.trim(),
    country: owner.country.trim(),
    lat: coords ? coords.lat : null,
    lng: coords ? coords.lng : null,
    htmlLink: event.htmlLink || '',
  };
}

// Computes great-circle distance in kilometers between two lat/lng coordinates (Haversine formula).
export function haversineDistanceKm(a: GeoCoordinates, b: GeoCoordinates): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Formats a distance in km into a concise human-readable label.
export function formatDistanceKm(distanceKm: number | null): string {
  if (distanceKm === null || !Number.isFinite(distanceKm)) return '';
  if (distanceKm < 0.2) return 'Right here (< 200m)';
  if (distanceKm < 1) return `${Math.round(distanceKm * 1000)} m away`;
  if (distanceKm < 10) return `${distanceKm.toFixed(1)} km away`;
  return `${Math.round(distanceKm)} km away`;
}

// Classifies a class's start/end timestamps relative to `nowMs` and returns a short display label.
export function describeClassTimeProximity(
  startMs: number,
  endMs: number,
  nowMs: number,
): { proximity: ClassTimeProximity; label: string } {
  const effectiveEndMs = endMs > startMs ? endMs : startMs + 60 * 60 * 1000;
  const msUntilStart = startMs - nowMs;
  const msSinceEnd = nowMs - effectiveEndMs;
  const minUntilStart = Math.round(msUntilStart / 60000);
  const minSinceEnd = Math.round(msSinceEnd / 60000);

  if (nowMs >= startMs && nowMs <= effectiveEndMs) {
    return { proximity: ClassTimeProximity.HappeningNow, label: 'Happening now' };
  }
  if (msUntilStart > 0 && msUntilStart <= 90 * 60 * 1000) {
    const label =
      minUntilStart <= 1 ? 'Starting in 1 min' : `Starts in ${minUntilStart} min`;
    return { proximity: ClassTimeProximity.StartingSoon, label };
  }
  if (msSinceEnd > 0 && msSinceEnd <= 90 * 60 * 1000) {
    const label =
      minSinceEnd <= 1 ? 'Ended 1 min ago' : `Ended ${minSinceEnd} min ago`;
    return { proximity: ClassTimeProximity.RecentlyEnded, label };
  }

  const nowDate = new Date(nowMs);
  const startDate = new Date(startMs);
  const sameDay =
    nowDate.getFullYear() === startDate.getFullYear() &&
    nowDate.getMonth() === startDate.getMonth() &&
    nowDate.getDate() === startDate.getDate();

  if (sameDay && msUntilStart > 0) {
    const hrs = Math.round(msUntilStart / 3600000);
    return {
      proximity: ClassTimeProximity.Today,
      label: hrs <= 1 ? 'Today (in ~1 hr)' : `Today (in ${hrs} hrs)`,
    };
  }
  if (msUntilStart > 0) {
    const days = Math.ceil(msUntilStart / (24 * 3600000));
    return {
      proximity: ClassTimeProximity.Upcoming,
      label: days === 1 ? 'Tomorrow' : `In ${days} days`,
    };
  }
  return { proximity: ClassTimeProximity.Past, label: 'Past class' };
}

export interface RankClassesOptions {
  nowMs?: number;
  userCoords?: GeoCoordinates | null;
  userCity?: string;
  userCountry?: string;
  favoriteKeys?: ReadonlySet<string>;
  primaryOwnerKeys?: ReadonlySet<string>;
}

// Scores and sorts indexed classes by time relevance, geographic proximity,
// city/country match, and user favorites/primary school affiliation.
export function rankClassesForCheckIn(
  entries: readonly ClassIndexEntry[],
  options: RankClassesOptions = {},
): RankedClassProposal[] {
  const nowMs = options.nowMs ?? Date.now();
  const userCoords = options.userCoords ?? null;
  const normalizedCity = (options.userCity || '').trim().toLowerCase();
  const normalizedCountry = (options.userCountry || '').trim().toLowerCase();
  const favoriteKeys = options.favoriteKeys ?? new Set<string>();
  const primaryOwnerKeys = options.primaryOwnerKeys ?? new Set<string>();

  const proposals: RankedClassProposal[] = entries
    .filter((entry) => entry.startMs > 0)
    .map((entry) => {
      const { proximity, label: timeLabel } = describeClassTimeProximity(
        entry.startMs,
        entry.endMs,
        nowMs,
      );

      // 1. Time relevance score (0 - 120)
      let timeScore = 0;
      const msUntilStart = entry.startMs - nowMs;
      const effectiveEndMs = entry.endMs > entry.startMs ? entry.endMs : entry.startMs + 3600000;
      const msSinceEnd = nowMs - effectiveEndMs;

      switch (proximity) {
        case ClassTimeProximity.HappeningNow:
          timeScore = 120;
          break;
        case ClassTimeProximity.StartingSoon: {
          // 90 -> 115 as start approaches
          const minutes = Math.max(0, msUntilStart / 60000);
          timeScore = 115 - (minutes / 90) * 25;
          break;
        }
        case ClassTimeProximity.RecentlyEnded: {
          // 95 -> 65 as time since end grows up to 90 min
          const minutes = Math.max(0, msSinceEnd / 60000);
          timeScore = 95 - (minutes / 90) * 30;
          break;
        }
        case ClassTimeProximity.Today: {
          const hours = Math.max(0, msUntilStart / 3600000);
          timeScore = Math.max(40, 80 - hours * 3);
          break;
        }
        case ClassTimeProximity.Upcoming: {
          const days = Math.max(0, msUntilStart / (24 * 3600000));
          timeScore = Math.max(5, 40 - days * 3);
          break;
        }
        case ClassTimeProximity.Past: {
          const hoursPast = Math.max(0, msSinceEnd / 3600000);
          timeScore = Math.max(-50, 20 - hoursPast * 5);
          break;
        }
      }

      // 2. Location relevance score (0 - 100)
      let distanceKm: number | null = null;
      let locationScore = 0;
      if (userCoords && entry.lat !== null && entry.lng !== null) {
        distanceKm = haversineDistanceKm(userCoords, { lat: entry.lat, lng: entry.lng });
        if (distanceKm <= 0.5) {
          locationScore = 100;
        } else if (distanceKm <= 2) {
          locationScore = 85;
        } else if (distanceKm <= 10) {
          locationScore = 65;
        } else if (distanceKm <= 30) {
          locationScore = 40;
        } else if (distanceKm <= 100) {
          locationScore = 15;
        } else {
          // Far away classes are penalized slightly so nearby classes always surface first
          locationScore = -15;
        }
      }

      const entryCity = entry.city.trim().toLowerCase();
      const entryLocationLower = entry.location.trim().toLowerCase();
      const entryCountry = entry.country.trim().toLowerCase();
      const matchesCity =
        Boolean(normalizedCity) &&
        (entryCity === normalizedCity || entryLocationLower.includes(normalizedCity));
      const matchesCountry =
        Boolean(normalizedCountry) && entryCountry === normalizedCountry;

      if (distanceKm === null) {
        if (matchesCity) {
          locationScore = 45;
        } else if (matchesCountry) {
          locationScore = 15;
        }
      }

      // 3. Personal relevance boost (favorites + primary school/instructor)
      const ownerKey = buildFavoriteKey(entry.ownerType, entry.ownerId);
      const isFavorite = favoriteKeys.has(ownerKey);
      const isPrimary = primaryOwnerKeys.has(ownerKey);
      const affinityScore = (isFavorite ? 25 : 0) + (isPrimary ? 15 : 0);

      const score = Math.round((timeScore + locationScore + affinityScore) * 10) / 10;

      return {
        entry,
        score,
        proximity,
        timeLabel,
        distanceKm,
        distanceLabel: formatDistanceKm(distanceKm),
        isFavorite,
        matchesCity,
      };
    });

  proposals.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return Math.abs(a.entry.startMs - nowMs) - Math.abs(b.entry.startMs - nowMs);
  });

  return proposals;
}

// Ranks classes on a single calendar strictly by relevance w.r.t. current time
// (happening now -> starting soon -> recently ended -> later today -> upcoming -> older past).
export function rankCalendarClassesByTime(
  entries: readonly ClassIndexEntry[],
  nowMs: number = Date.now(),
): RankedClassProposal[] {
  return rankClassesForCheckIn(entries, { nowMs });
}

// Parses raw "lat, lng" coordinate strings (e.g. "48.8566, 2.3522") if present.
export function tryParseExplicitCoordinates(raw: string): GeoCoordinates | null {
  if (!raw) return null;
  const match = raw.trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/);
  if (!match) return null;
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}
