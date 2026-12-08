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
import { extractGoogleCalendarId, GoogleCalendarEventItem } from '../calendar.types';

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

// ============================================================================
// Class Balances, Grants, Calendar Defaults & Student Attendance Summaries
// ============================================================================

export enum ClassPaymentModel {
  PerClass = 'per_class',
  Monthly = 'monthly',
  Both = 'both',
  None = 'none',
}

export enum ClassGrantType {
  ClassCredits = 'class_credits',
  MonthlyPass = 'monthly_pass',
}

export enum ClassGrantStatus {
  Active = 'active',
  Revoked = 'revoked',
}

export enum ClassGrantSource {
  Manual = 'manual',
  StripeOrder = 'stripe_order',
}

export enum ClassBalanceStatus {
  MonthlyActive = 'monthly_active',
  MonthlyExpiringSoon = 'monthly_expiring_soon',
  MonthlyExpired = 'monthly_expired',
  CreditsHealthy = 'credits_healthy',
  CreditsLow = 'credits_low',
  CreditsEmpty = 'credits_empty',
  CreditsOwed = 'credits_owed',
  Untracked = 'untracked',
}

export const DEFAULT_CLASS_PACK_SIZE = 10;
export const DEFAULT_LOW_BALANCE_WARNING_THRESHOLD = 2;
export const DEFAULT_MONTHLY_EXPIRY_WARNING_DAYS = 7;

export enum ClassCalendarVerificationStatus {
  PublicOk = 'public_ok',
  FreeBusyOnly = 'free_busy_only',
  PrivateOrNotFound = 'private_or_not_found',
  InvalidFormat = 'invalid_format',
  Error = 'error',
}

export interface VerifyClassCalendarRequest {
  rawCalendarId: string;
}

export interface VerifyClassCalendarResponse {
  status: ClassCalendarVerificationStatus;
  normalizedCalendarId: string;
  calendarTitle: string;
  timeZone: string;
  upcomingEventCount: number;
  message: string;
}

export enum ClassCalendarSyncStatus {
  Ok = 'ok',
  PrivateOrNotFound = 'private_or_not_found',
  FreeBusyOnly = 'free_busy_only',
  Error = 'error',
}

export interface ClassCalendarWatchOwnerRef {
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
}

export interface ClassCalendarWatch {
  docId: string;
  calendarId: string;
  channelId: string;
  resourceId: string;
  expirationMs: number;
  ownerRefs: ClassCalendarWatchOwnerRef[];
  lastPushAt: string;
  lastPushSyncedAtMs: number;
  lastError: string;
  lastUpdated: string;
}

export type ClassCalendarWatchFsDoc = Omit<ClassCalendarWatch, 'docId' | 'lastUpdated'> & {
  lastUpdated: FsTimestamp;
};

// Calendar-level attendance & class balance defaults stored in /class_calendar_settings/{docId}.
export interface ClassCalendarSettings {
  docId: string;
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
  ownerDocId: string;
  ownerName: string;
  defaultPaymentModel: ClassPaymentModel;
  defaultClassPackSize: number;
  lowBalanceWarningThreshold: number;
  monthlyExpiryWarningDays: number;
  allowCheckInWhenBalanceEmpty: boolean;
  calendarSyncStatus?: ClassCalendarSyncStatus;
  calendarSyncError?: string;
  calendarLastSyncedAt?: string;
  lastUpdated: string;
}

export type ClassCalendarSettingsFsDoc = Omit<ClassCalendarSettings, 'lastUpdated' | 'docId'> & {
  lastUpdated: FsTimestamp;
};

// Separate ledger entry recording a manual (or future automated) grant of classes
// or a monthly pass to a student on a calendar. Stored in /class_balance_grants/{docId}.
export interface ClassBalanceGrant {
  docId: string;
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
  ownerDocId: string;
  ownerName: string;
  calendarId: string;
  memberDocId: string;
  memberId: string;
  memberName: string;
  memberEmail: string;
  grantType: ClassGrantType;
  // Number of classes granted (positive for class packs, may be negative for manual correction,
  // 0 for monthly passes).
  classesGranted: number;
  // Validity window (YYYY-MM-DD, inclusive) — required for MonthlyPass, optional for ClassCredits.
  validFrom: string;
  validUntil: string;
  status: ClassGrantStatus;
  source: ClassGrantSource;
  orderDocId: string;
  notes: string;
  grantedAt: string; // ISO timestamp
  grantedByMemberDocId: string;
  grantedByName: string;
  revokedAt: string;
  revokedByMemberDocId: string;
  revokedByName: string;
  lastUpdated: string;
}

export type ClassBalanceGrantFsDoc = Omit<ClassBalanceGrant, 'lastUpdated' | 'docId'> & {
  lastUpdated: FsTimestamp;
};

// Cached per-student × calendar attendance & balance summary stored in
// /class_attendance_summaries/{ownerType}__{ownerId}__{memberDocId}.
// Serves as the single source of truth shared by both the student and the
// school owner/managers/instructor.
export interface StudentCalendarAttendanceSummary {
  docId: string;
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
  ownerDocId: string;
  ownerName: string;
  calendarId: string;
  memberDocId: string;
  memberId: string;
  memberName: string;
  memberEmail: string;
  // Cached attendance totals
  totalClassesAttended: number;
  classesAttendedThisMonth: number;
  classesAttendedLast30Days: number;
  firstAttendedDate: string; // YYYY-MM-DD
  lastAttendedDate: string; // YYYY-MM-DD
  lastAttendedAt: string; // ISO timestamp
  lastAttendedClassSummary: string;
  // Cached grant & balance totals
  activePaymentModel: ClassPaymentModel;
  totalClassesGranted: number;
  classesUsedFromCredits: number;
  remainingClassCredits: number;
  monthlyPassCoveredClasses: number;
  activeMonthlyPassFrom: string; // YYYY-MM-DD
  activeMonthlyPassUntil: string; // YYYY-MM-DD
  balanceStatus: ClassBalanceStatus;
  lowBalanceThreshold: number;
  monthlyExpiryWarningDays: number;
  totalActiveGrants: number;
  lastGrantAt: string; // ISO timestamp
  lastUpdated: string;
}

export type StudentCalendarAttendanceSummaryFsDoc = Omit<
  StudentCalendarAttendanceSummary,
  'lastUpdated' | 'docId'
> & {
  lastUpdated: FsTimestamp;
};

// Callable request & response contracts for grants, settings, and summary recompute.
export interface GrantClassBalanceRequest {
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
  memberDocId: string;
  grantType: ClassGrantType;
  classesGranted?: number; // Required (non-zero integer) for ClassCredits
  validFrom?: string; // YYYY-MM-DD (required for MonthlyPass)
  validUntil?: string; // YYYY-MM-DD (required for MonthlyPass)
  notes?: string;
}

export interface GrantClassBalanceResponse {
  grant: ClassBalanceGrant;
  summary: StudentCalendarAttendanceSummary;
}

export interface RevokeClassBalanceGrantRequest {
  grantDocId: string;
  reason?: string;
}

export interface RevokeClassBalanceGrantResponse {
  grantDocId: string;
  status: ClassGrantStatus;
  summary: StudentCalendarAttendanceSummary;
}

export interface UpdateClassCalendarSettingsRequest {
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
  defaultPaymentModel: ClassPaymentModel;
  defaultClassPackSize: number;
  lowBalanceWarningThreshold: number;
  monthlyExpiryWarningDays: number;
  allowCheckInWhenBalanceEmpty: boolean;
}

export interface UpdateClassCalendarSettingsResponse {
  settings: ClassCalendarSettings;
  summariesUpdated: number;
}

export interface RecomputeCalendarSummariesRequest {
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
  memberDocId?: string;
}

export interface RecomputeCalendarSummariesResponse {
  summariesUpdated: number;
}

export function buildClassCalendarSettingsDocId(
  ownerType: ClassCalendarOwnerType,
  ownerId: string,
): string {
  return `${ownerType}__${sanitizeDocIdSegment(ownerId)}`;
}

export function buildStudentCalendarSummaryDocId(
  ownerType: ClassCalendarOwnerType,
  ownerId: string,
  memberDocId: string,
): string {
  return `${ownerType}__${sanitizeDocIdSegment(ownerId)}__${sanitizeDocIdSegment(memberDocId)}`;
}

export function initClassCalendarSettings(): ClassCalendarSettings {
  return {
    docId: '',
    ownerType: ClassCalendarOwnerType.School,
    ownerId: '',
    ownerDocId: '',
    ownerName: '',
    defaultPaymentModel: ClassPaymentModel.Both,
    defaultClassPackSize: DEFAULT_CLASS_PACK_SIZE,
    lowBalanceWarningThreshold: DEFAULT_LOW_BALANCE_WARNING_THRESHOLD,
    monthlyExpiryWarningDays: DEFAULT_MONTHLY_EXPIRY_WARNING_DAYS,
    allowCheckInWhenBalanceEmpty: true,
    lastUpdated: new Date().toISOString(),
  };
}

export function firestoreDocToClassCalendarSettings(doc: GenericFsDoc): ClassCalendarSettings {
  const data = doc.data() as Partial<ClassCalendarSettingsFsDoc>;
  const defaults = initClassCalendarSettings();
  return {
    ...defaults,
    ...data,
    defaultClassPackSize:
      typeof data.defaultClassPackSize === 'number' && data.defaultClassPackSize >= 1
        ? Math.floor(data.defaultClassPackSize)
        : defaults.defaultClassPackSize,
    lowBalanceWarningThreshold:
      typeof data.lowBalanceWarningThreshold === 'number' && data.lowBalanceWarningThreshold >= 0
        ? Math.floor(data.lowBalanceWarningThreshold)
        : defaults.lowBalanceWarningThreshold,
    monthlyExpiryWarningDays:
      typeof data.monthlyExpiryWarningDays === 'number' && data.monthlyExpiryWarningDays >= 0
        ? Math.floor(data.monthlyExpiryWarningDays)
        : defaults.monthlyExpiryWarningDays,
    allowCheckInWhenBalanceEmpty:
      typeof data.allowCheckInWhenBalanceEmpty === 'boolean'
        ? data.allowCheckInWhenBalanceEmpty
        : defaults.allowCheckInWhenBalanceEmpty,
    lastUpdated: normalizeLastUpdated(data.lastUpdated),
    docId: doc.id,
  };
}

export function initClassBalanceGrant(): ClassBalanceGrant {
  return {
    docId: '',
    ownerType: ClassCalendarOwnerType.School,
    ownerId: '',
    ownerDocId: '',
    ownerName: '',
    calendarId: '',
    memberDocId: '',
    memberId: '',
    memberName: '',
    memberEmail: '',
    grantType: ClassGrantType.ClassCredits,
    classesGranted: 0,
    validFrom: '',
    validUntil: '',
    status: ClassGrantStatus.Active,
    source: ClassGrantSource.Manual,
    orderDocId: '',
    notes: '',
    grantedAt: '',
    grantedByMemberDocId: '',
    grantedByName: '',
    revokedAt: '',
    revokedByMemberDocId: '',
    revokedByName: '',
    lastUpdated: new Date().toISOString(),
  };
}

export function firestoreDocToClassBalanceGrant(doc: GenericFsDoc): ClassBalanceGrant {
  const data = doc.data() as Partial<ClassBalanceGrantFsDoc>;
  return {
    ...initClassBalanceGrant(),
    ...data,
    classesGranted: typeof data.classesGranted === 'number' ? data.classesGranted : 0,
    lastUpdated: normalizeLastUpdated(data.lastUpdated),
    docId: doc.id,
  };
}

export function initStudentCalendarAttendanceSummary(): StudentCalendarAttendanceSummary {
  return {
    docId: '',
    ownerType: ClassCalendarOwnerType.School,
    ownerId: '',
    ownerDocId: '',
    ownerName: '',
    calendarId: '',
    memberDocId: '',
    memberId: '',
    memberName: '',
    memberEmail: '',
    totalClassesAttended: 0,
    classesAttendedThisMonth: 0,
    classesAttendedLast30Days: 0,
    firstAttendedDate: '',
    lastAttendedDate: '',
    lastAttendedAt: '',
    lastAttendedClassSummary: '',
    activePaymentModel: ClassPaymentModel.None,
    totalClassesGranted: 0,
    classesUsedFromCredits: 0,
    remainingClassCredits: 0,
    monthlyPassCoveredClasses: 0,
    activeMonthlyPassFrom: '',
    activeMonthlyPassUntil: '',
    balanceStatus: ClassBalanceStatus.Untracked,
    lowBalanceThreshold: DEFAULT_LOW_BALANCE_WARNING_THRESHOLD,
    monthlyExpiryWarningDays: DEFAULT_MONTHLY_EXPIRY_WARNING_DAYS,
    totalActiveGrants: 0,
    lastGrantAt: '',
    lastUpdated: new Date().toISOString(),
  };
}

export function firestoreDocToStudentCalendarAttendanceSummary(
  doc: GenericFsDoc,
): StudentCalendarAttendanceSummary {
  const data = doc.data() as Partial<StudentCalendarAttendanceSummaryFsDoc>;
  const defaults = initStudentCalendarAttendanceSummary();
  return {
    ...defaults,
    ...data,
    totalClassesAttended:
      typeof data.totalClassesAttended === 'number' ? data.totalClassesAttended : 0,
    classesAttendedThisMonth:
      typeof data.classesAttendedThisMonth === 'number' ? data.classesAttendedThisMonth : 0,
    classesAttendedLast30Days:
      typeof data.classesAttendedLast30Days === 'number' ? data.classesAttendedLast30Days : 0,
    totalClassesGranted:
      typeof data.totalClassesGranted === 'number' ? data.totalClassesGranted : 0,
    classesUsedFromCredits:
      typeof data.classesUsedFromCredits === 'number' ? data.classesUsedFromCredits : 0,
    remainingClassCredits:
      typeof data.remainingClassCredits === 'number' ? data.remainingClassCredits : 0,
    monthlyPassCoveredClasses:
      typeof data.monthlyPassCoveredClasses === 'number' ? data.monthlyPassCoveredClasses : 0,
    lowBalanceThreshold:
      typeof data.lowBalanceThreshold === 'number'
        ? data.lowBalanceThreshold
        : defaults.lowBalanceThreshold,
    monthlyExpiryWarningDays:
      typeof data.monthlyExpiryWarningDays === 'number'
        ? data.monthlyExpiryWarningDays
        : defaults.monthlyExpiryWarningDays,
    totalActiveGrants: typeof data.totalActiveGrants === 'number' ? data.totalActiveGrants : 0,
    lastUpdated: normalizeLastUpdated(data.lastUpdated),
    docId: doc.id,
  };
}

// Validates a strict YYYY-MM-DD date string.
export function isValidYmdDate(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

// Returns UTC calendar days between two YYYY-MM-DD strings (b - a).
export function diffYmdDays(fromYmd: string, toYmd: string): number {
  const fromMs = Date.parse(`${fromYmd}T00:00:00Z`);
  const toMs = Date.parse(`${toYmd}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return 0;
  return Math.round((toMs - fromMs) / (24 * 60 * 60 * 1000));
}

// Formats a UTC Date (or epoch ms) as YYYY-MM-DD.
export function toUtcYmd(ms: number = Date.now()): string {
  return new Date(ms).toISOString().slice(0, 10);
}

// Returns true when `classDate` (YYYY-MM-DD) falls inside any active MonthlyPass grant.
export function isDateCoveredByMonthlyPass(
  classDate: string,
  grants: readonly ClassBalanceGrant[],
): boolean {
  if (!classDate) return false;
  return grants.some(
    (g) =>
      g.status === ClassGrantStatus.Active &&
      g.grantType === ClassGrantType.MonthlyPass &&
      Boolean(g.validFrom) &&
      Boolean(g.validUntil) &&
      classDate >= g.validFrom &&
      classDate <= g.validUntil,
  );
}

export interface StudentCalendarSummaryIdentity {
  ownerType: ClassCalendarOwnerType;
  ownerId: string;
  ownerDocId: string;
  ownerName: string;
  calendarId: string;
  memberDocId: string;
  memberId: string;
  memberName: string;
  memberEmail: string;
}

// Pure deterministic computation of a student's cached attendance & balance summary
// for one calendar from the two separate ledgers (check-ins + balance grants).
export function computeStudentCalendarSummary(
  identity: StudentCalendarSummaryIdentity,
  checkIns: readonly ClassCheckIn[],
  grants: readonly ClassBalanceGrant[],
  settings: Partial<ClassCalendarSettings> = {},
  todayYmd: string = toUtcYmd(),
): StudentCalendarAttendanceSummary {
  const lowBalanceThreshold =
    typeof settings.lowBalanceWarningThreshold === 'number' &&
    settings.lowBalanceWarningThreshold >= 0
      ? Math.floor(settings.lowBalanceWarningThreshold)
      : DEFAULT_LOW_BALANCE_WARNING_THRESHOLD;
  const monthlyExpiryWarningDays =
    typeof settings.monthlyExpiryWarningDays === 'number' &&
    settings.monthlyExpiryWarningDays >= 0
      ? Math.floor(settings.monthlyExpiryWarningDays)
      : DEFAULT_MONTHLY_EXPIRY_WARNING_DAYS;

  const activeCheckIns = checkIns
    .filter((ci) => ci.status === ClassCheckInStatus.CheckedIn)
    .slice()
    .sort((a, b) => (a.classStartMs || 0) - (b.classStartMs || 0));

  const activeGrants = grants
    .filter((g) => g.status === ClassGrantStatus.Active)
    .slice()
    .sort((a, b) => (a.grantedAt || '').localeCompare(b.grantedAt || ''));

  const activeMonthlyGrants = activeGrants.filter(
    (g) => g.grantType === ClassGrantType.MonthlyPass && g.validFrom && g.validUntil,
  );
  const activeCreditGrants = activeGrants.filter(
    (g) => g.grantType === ClassGrantType.ClassCredits,
  );

  // Attendance counts & date bounds
  const thisMonthPrefix = todayYmd.slice(0, 7); // YYYY-MM
  const thirtyDaysAgoMs = Date.parse(`${todayYmd}T00:00:00Z`) - 30 * 24 * 60 * 60 * 1000;

  let classesAttendedThisMonth = 0;
  let classesAttendedLast30Days = 0;
  let monthlyPassCoveredClasses = 0;
  let classesUsedFromCredits = 0;

  for (const ci of activeCheckIns) {
    const classDate = ci.classDate || (ci.classStartTime ? ci.classStartTime.slice(0, 10) : '');
    if (classDate && classDate.startsWith(thisMonthPrefix)) {
      classesAttendedThisMonth++;
    }
    const ciDateMs = classDate ? Date.parse(`${classDate}T00:00:00Z`) : ci.classStartMs;
    if (Number.isFinite(ciDateMs) && ciDateMs >= thirtyDaysAgoMs) {
      classesAttendedLast30Days++;
    }
    if (isDateCoveredByMonthlyPass(classDate, activeMonthlyGrants)) {
      monthlyPassCoveredClasses++;
    } else {
      classesUsedFromCredits++;
    }
  }

  const firstCi = activeCheckIns[0] ?? null;
  const lastCi = activeCheckIns.length > 0 ? activeCheckIns[activeCheckIns.length - 1] : null;

  // Per-class credits balance
  const totalClassesGranted = activeCreditGrants.reduce(
    (sum, g) => sum + (Number.isFinite(g.classesGranted) ? g.classesGranted : 0),
    0,
  );
  const remainingClassCredits = totalClassesGranted - classesUsedFromCredits;

  // Monthly pass window: prefer a pass covering today (or starting in future), else latest past pass
  const currentOrUpcomingMonthly = activeMonthlyGrants
    .filter((g) => g.validUntil >= todayYmd)
    .sort((a, b) => b.validUntil.localeCompare(a.validUntil));
  const latestMonthly =
    currentOrUpcomingMonthly[0] ??
    activeMonthlyGrants.slice().sort((a, b) => b.validUntil.localeCompare(a.validUntil))[0] ??
    null;

  const activeMonthlyPassFrom = latestMonthly?.validFrom ?? '';
  const activeMonthlyPassUntil = latestMonthly?.validUntil ?? '';
  const hasCurrentlyActiveMonthlyPass = Boolean(
    latestMonthly && latestMonthly.validFrom <= todayYmd && latestMonthly.validUntil >= todayYmd,
  );
  const hasUpcomingMonthlyPass = Boolean(
    latestMonthly && latestMonthly.validFrom > todayYmd && latestMonthly.validUntil >= todayYmd,
  );
  const hasAnyMonthlyGrants = activeMonthlyGrants.length > 0;
  const hasAnyCreditGrants = activeCreditGrants.length > 0;

  // Payment model reflects what active grants exist for this student on this calendar
  let activePaymentModel = ClassPaymentModel.None;
  if (hasAnyMonthlyGrants && hasAnyCreditGrants) {
    activePaymentModel = ClassPaymentModel.Both;
  } else if (hasAnyMonthlyGrants) {
    activePaymentModel = ClassPaymentModel.Monthly;
  } else if (hasAnyCreditGrants) {
    activePaymentModel = ClassPaymentModel.PerClass;
  }

  // Balance status: active monthly pass takes precedence when covering today/upcoming;
  // otherwise evaluate per-class credits (or expired monthly pass if no credits).
  let balanceStatus = ClassBalanceStatus.Untracked;
  if (hasCurrentlyActiveMonthlyPass || hasUpcomingMonthlyPass) {
    const daysLeft = diffYmdDays(todayYmd, activeMonthlyPassUntil);
    balanceStatus =
      daysLeft <= monthlyExpiryWarningDays
        ? ClassBalanceStatus.MonthlyExpiringSoon
        : ClassBalanceStatus.MonthlyActive;
  } else if (hasAnyCreditGrants) {
    if (remainingClassCredits < 0) {
      balanceStatus = ClassBalanceStatus.CreditsOwed;
    } else if (remainingClassCredits === 0) {
      balanceStatus = ClassBalanceStatus.CreditsEmpty;
    } else if (remainingClassCredits <= lowBalanceThreshold) {
      balanceStatus = ClassBalanceStatus.CreditsLow;
    } else {
      balanceStatus = ClassBalanceStatus.CreditsHealthy;
    }
  } else if (hasAnyMonthlyGrants) {
    balanceStatus = ClassBalanceStatus.MonthlyExpired;
  } else {
    balanceStatus = ClassBalanceStatus.Untracked;
  }

  const lastGrant = activeGrants.length > 0 ? activeGrants[activeGrants.length - 1] : null;

  return {
    ...initStudentCalendarAttendanceSummary(),
    docId: buildStudentCalendarSummaryDocId(
      identity.ownerType,
      identity.ownerId,
      identity.memberDocId,
    ),
    ownerType: identity.ownerType,
    ownerId: identity.ownerId,
    ownerDocId: identity.ownerDocId,
    ownerName: identity.ownerName,
    calendarId: identity.calendarId,
    memberDocId: identity.memberDocId,
    memberId: identity.memberId,
    memberName: identity.memberName,
    memberEmail: identity.memberEmail,
    totalClassesAttended: activeCheckIns.length,
    classesAttendedThisMonth,
    classesAttendedLast30Days,
    firstAttendedDate: firstCi?.classDate || '',
    lastAttendedDate: lastCi?.classDate || '',
    lastAttendedAt: lastCi?.checkedInAt || lastCi?.classStartTime || '',
    lastAttendedClassSummary: lastCi?.classSummary || '',
    activePaymentModel,
    totalClassesGranted,
    classesUsedFromCredits,
    remainingClassCredits,
    monthlyPassCoveredClasses,
    activeMonthlyPassFrom,
    activeMonthlyPassUntil,
    balanceStatus,
    lowBalanceThreshold,
    monthlyExpiryWarningDays,
    totalActiveGrants: activeGrants.length,
    lastGrantAt: lastGrant?.grantedAt || '',
    lastUpdated: new Date().toISOString(),
  };
}

// Returns true when a balance summary warrants a visual warning to student & instructor.
export function isBalanceNeedsAttention(status: ClassBalanceStatus): boolean {
  return (
    status === ClassBalanceStatus.CreditsLow ||
    status === ClassBalanceStatus.CreditsEmpty ||
    status === ClassBalanceStatus.CreditsOwed ||
    status === ClassBalanceStatus.MonthlyExpiringSoon ||
    status === ClassBalanceStatus.MonthlyExpired
  );
}

// Check-in opens 1 hour before a class starts; retrospective check-in for past classes is allowed.
export const MAX_EARLY_CHECKIN_MS = 60 * 60 * 1000;

export function isTooEarlyForCheckIn(
  classStartMs: number,
  nowMs: number = Date.now(),
): boolean {
  if (!Number.isFinite(classStartMs) || classStartMs <= 0) return false;
  return classStartMs - nowMs > MAX_EARLY_CHECKIN_MS;
}

// Computes the inclusive YYYY-MM-DD end date for an N-month time-based pass starting on `startYmd`.
// Examples:
//   - ('2026-12-01', 1)  -> '2026-12-31'
//   - ('2026-12-01', 3)  -> '2027-02-28'
//   - ('2026-01-15', 1)  -> '2026-02-14'
//   - ('2026-01-31', 1)  -> '2026-02-28'
export function addMonthsToYmdInclusive(startYmd: string, months: number): string {
  if (!isValidYmdDate(startYmd) || !Number.isFinite(months) || months < 1) {
    return startYmd;
  }
  const [y, m, d] = startYmd.split('-').map(Number);
  const wholeMonths = Math.max(1, Math.round(months));
  const totalMonths = m - 1 + wholeMonths;
  const targetYear = y + Math.floor(totalMonths / 12);
  const targetMonthIndex = totalMonths % 12;
  const daysInTargetMonth = new Date(
    Date.UTC(targetYear, targetMonthIndex + 1, 0),
  ).getUTCDate();
  if (d > daysInTargetMonth) {
    return toUtcYmd(Date.UTC(targetYear, targetMonthIndex, daysInTargetMonth));
  }
  return toUtcYmd(Date.UTC(targetYear, targetMonthIndex, d - 1));
}

// ============================================================================
// Shared School / Instructor Calendar Redirect Resolution
// ============================================================================

export interface SharedCalendarInstructorRef {
  docId?: string;
  instructorId?: string;
  primarySchoolId?: string;
  primarySchoolDocId?: string;
  publicClassGoogleCalendarId?: string;
  classCheckInSeparateFromSchool?: boolean;
}

export interface SharedCalendarSchoolRef {
  docId: string;
  schoolId: string;
  schoolName: string;
  schoolClassGoogleCalendarId: string;
  classCheckInEnabled?: boolean;
  ownerInstructorId?: string;
  ownerMemberDocId?: string;
  managerInstructorIds?: string[];
}

/**
 * Finds the associated school that shares the exact same Google Class Calendar
 * ID as an instructor, unless the instructor has explicitly opted to keep their
 * calendar, QR codes, and balances separate (`classCheckInSeparateFromSchool`).
 *
 * Matching priority:
 *   1. Schools the instructor owns or manages (`ownerInstructorId`,
 *      `ownerMemberDocId`, or `managerInstructorIds`).
 *   2. The instructor's primary school (`primarySchoolId` / `primarySchoolDocId`).
 *
 * Options:
 *   - `requireCheckInEnabled`: when true, only returns schools where
 *     `classCheckInEnabled === true` (used for check-in, QR, and balance routing).
 *   - `ignoreSeparateFlag`: when true, still returns the matching school even if
 *     `classCheckInSeparateFromSchool` is true (used in profile edit UI so the
 *     opt-out checkbox stays visible while toggled on).
 */
export function findLinkedSchoolForInstructorCalendar<
  T extends SharedCalendarSchoolRef,
>(
  instructor: SharedCalendarInstructorRef | null | undefined,
  schools: readonly T[],
  options?: {
    requireCheckInEnabled?: boolean;
    ignoreSeparateFlag?: boolean;
  },
): T | null {
  if (!instructor) return null;
  if (!options?.ignoreSeparateFlag && instructor.classCheckInSeparateFromSchool === true) {
    return null;
  }

  const instCalId = extractGoogleCalendarId(
    instructor.publicClassGoogleCalendarId || '',
  ).toLowerCase();
  if (!instCalId) return null;

  const instIdUpper = (instructor.instructorId || '').trim().toUpperCase();
  const instDocId = (instructor.docId || '').trim();
  const primarySchoolIdUpper = (instructor.primarySchoolId || '').trim().toUpperCase();
  const primarySchoolDocId = (instructor.primarySchoolDocId || '').trim();

  const managedMatches: T[] = [];
  const primaryMatches: T[] = [];

  for (const school of schools) {
    if (!school) continue;
    if (options?.requireCheckInEnabled && school.classCheckInEnabled !== true) {
      continue;
    }
    const schoolCalId = extractGoogleCalendarId(
      school.schoolClassGoogleCalendarId || '',
    ).toLowerCase();
    if (!schoolCalId || schoolCalId !== instCalId) continue;

    const ownerInstUpper = (school.ownerInstructorId || '').trim().toUpperCase();
    const ownerDocId = (school.ownerMemberDocId || '').trim();
    const managerIds = Array.isArray(school.managerInstructorIds)
      ? school.managerInstructorIds.map((id) => (id || '').trim().toUpperCase()).filter(Boolean)
      : [];

    const isManaged =
      (Boolean(instDocId) && ownerDocId === instDocId) ||
      (Boolean(instIdUpper) &&
        (ownerInstUpper === instIdUpper || managerIds.includes(instIdUpper)));

    if (isManaged) {
      managedMatches.push(school);
      continue;
    }

    const schoolIdUpper = (school.schoolId || '').trim().toUpperCase();
    const schoolDocId = (school.docId || '').trim();
    const isPrimary =
      (Boolean(primarySchoolDocId) && schoolDocId === primarySchoolDocId) ||
      (Boolean(primarySchoolIdUpper) &&
        (schoolIdUpper === primarySchoolIdUpper ||
          schoolDocId.toUpperCase() === primarySchoolIdUpper));

    if (isPrimary) {
      primaryMatches.push(school);
    }
  }

  const pool = managedMatches.length > 0 ? managedMatches : primaryMatches;
  if (pool.length === 0) return null;

  pool.sort((a, b) => {
    const aEnabled = a.classCheckInEnabled === true ? 1 : 0;
    const bEnabled = b.classCheckInEnabled === true ? 1 : 0;
    if (bEnabled !== aEnabled) return bEnabled - aEnabled;
    return (a.schoolId || a.docId).localeCompare(b.schoolId || b.docId);
  });

  return pool[0];
}

