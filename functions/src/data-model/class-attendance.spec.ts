/* class-attendance.spec.ts
 *
 * Unit tests for class attendance data model helpers, deterministic ID builders,
 * Haversine distance calculations, time proximity classification, and ranking.
 */

import { describe, it, expect } from 'vitest';
import {
  buildClassCheckInDocId,
  buildClassIndexDocId,
  buildFavoriteKey,
  ClassCalendarOwnerType,
  ClassCheckInMethod,
  ClassCheckInStatus,
  ClassIndexEntry,
  ClassTimeProximity,
  describeClassTimeProximity,
  firestoreDocToCheckInPreferences,
  firestoreDocToClassCheckIn,
  firestoreDocToClassIndexEntry,
  formatDistanceKm,
  googleEventToClassIndexEntry,
  haversineDistanceKm,
  initClassIndexEntry,
  rankCalendarClassesByTime,
  rankClassesForCheckIn,
  tryParseExplicitCoordinates,
} from './class-attendance';
import { GenericFsDoc } from './base';

function mockDoc(id: string, data: Record<string, unknown>): GenericFsDoc {
  return { id, data: () => data };
}

describe('class-attendance data model', () => {
  it('builds deterministic doc IDs and favorite keys', () => {
    expect(buildFavoriteKey(ClassCalendarOwnerType.School, ' SCH-101 ')).toBe('school:SCH-101');
    expect(buildFavoriteKey(ClassCalendarOwnerType.Instructor, '42')).toBe('instructor:42');

    expect(
      buildClassIndexDocId(ClassCalendarOwnerType.School, 'SCH-101', 'evt_20261205T180000Z'),
    ).toBe('school__SCH-101__evt_20261205T180000Z');

    expect(
      buildClassCheckInDocId(
        ClassCalendarOwnerType.School,
        'SCH-101',
        'evt/with spaces@1',
        'memDoc123',
      ),
    ).toBe('school__SCH-101__evt_with_spaces_1__memDoc123');
  });

  it('converts Firestore docs over defaults safely', () => {
    const idx = firestoreDocToClassIndexEntry(
      mockDoc('doc-1', {
        ownerType: ClassCalendarOwnerType.School,
        ownerId: 'SCH-001',
        summary: 'Evening Push Hands',
        startMs: 1700000000000,
        lat: 48.8566,
        lng: 2.3522,
      }),
    );
    expect(idx.docId).toBe('doc-1');
    expect(idx.summary).toBe('Evening Push Hands');
    expect(idx.lat).toBe(48.8566);
    expect(idx.lng).toBe(2.3522);
    expect(idx.location).toBe('');

    const checkIn = firestoreDocToClassCheckIn(
      mockDoc('chk-1', {
        memberDocId: 'm1',
        memberName: 'Alice',
        status: ClassCheckInStatus.CheckedIn,
        method: ClassCheckInMethod.ClassQr,
      }),
    );
    expect(checkIn.docId).toBe('chk-1');
    expect(checkIn.memberName).toBe('Alice');
    expect(checkIn.notes).toBe('');

    const prefs = firestoreDocToCheckInPreferences(
      mockDoc('default', { useGeolocation: false }),
    );
    expect(prefs.useGeolocation).toBe(false);
    expect(prefs.favorites).toEqual([]);
  });

  it('maps Google Calendar events into ClassIndexEntry with default 60-minute duration fallback', () => {
    const entry = googleEventToClassIndexEntry(
      {
        id: 'evt-1',
        summary: 'Morning Foundations',
        start: { dateTime: '2026-12-05T10:00:00Z' },
        htmlLink: 'https://calendar.google.com/event?eid=1',
      },
      {
        ownerType: ClassCalendarOwnerType.School,
        ownerId: 'SCH-PARIS',
        ownerDocId: 'school-doc-1',
        ownerName: 'ILC Paris',
        calendarId: 'paris@group.calendar.google.com',
        defaultLocation: '42 Rue de Rivoli, Paris, France',
        city: 'Paris',
        country: 'France',
      },
      { lat: 48.8566, lng: 2.3522 },
    );

    expect(entry.docId).toBe('school__SCH-PARIS__evt-1');
    expect(entry.classDate).toBe('2026-12-05');
    expect(entry.location).toBe('42 Rue de Rivoli, Paris, France');
    expect(entry.endMs - entry.startMs).toBe(60 * 60 * 1000);
    expect(entry.lat).toBe(48.8566);
  });

  it('calculates Haversine distances and formats them cleanly', () => {
    // Paris to London is ~344 km
    const paris = { lat: 48.8566, lng: 2.3522 };
    const london = { lat: 51.5074, lng: -0.1278 };
    const km = haversineDistanceKm(paris, london);
    expect(km).toBeGreaterThan(330);
    expect(km).toBeLessThan(360);

    expect(formatDistanceKm(0.05)).toBe('Right here (< 200m)');
    expect(formatDistanceKm(0.45)).toBe('450 m away');
    expect(formatDistanceKm(2.34)).toBe('2.3 km away');
    expect(formatDistanceKm(42.8)).toBe('43 km away');
    expect(formatDistanceKm(null)).toBe('');
  });

  it('parses explicit coordinate strings safely', () => {
    expect(tryParseExplicitCoordinates('48.8566, 2.3522')).toEqual({
      lat: 48.8566,
      lng: 2.3522,
    });
    expect(tryParseExplicitCoordinates('95, 2.35')).toBeNull();
    expect(tryParseExplicitCoordinates('42 Rue de Rivoli, Paris')).toBeNull();
  });

  it('classifies time proximity relative to now', () => {
    const now = Date.parse('2026-12-05T18:15:00Z');
    const happening = describeClassTimeProximity(
      Date.parse('2026-12-05T18:00:00Z'),
      Date.parse('2026-12-05T19:30:00Z'),
      now,
    );
    expect(happening.proximity).toBe(ClassTimeProximity.HappeningNow);
    expect(happening.label).toBe('Happening now');

    const soon = describeClassTimeProximity(
      Date.parse('2026-12-05T18:45:00Z'),
      Date.parse('2026-12-05T20:00:00Z'),
      now,
    );
    expect(soon.proximity).toBe(ClassTimeProximity.StartingSoon);
    expect(soon.label).toBe('Starts in 30 min');

    const recent = describeClassTimeProximity(
      Date.parse('2026-12-05T16:30:00Z'),
      Date.parse('2026-12-05T17:45:00Z'),
      now,
    );
    expect(recent.proximity).toBe(ClassTimeProximity.RecentlyEnded);
    expect(recent.label).toBe('Ended 30 min ago');
  });

  it('ranks classes by location + time relevance, surfacing nearby live class first', () => {
    const now = Date.parse('2026-12-05T18:10:00Z');
    const makeEntry = (overrides: Partial<ClassIndexEntry>): ClassIndexEntry => ({
      ...initClassIndexEntry(),
      ownerType: ClassCalendarOwnerType.School,
      ownerId: 'SCH-1',
      ownerName: 'School',
      summary: 'Class',
      startMs: now,
      endMs: now + 3600000,
      ...overrides,
    });

    const farLive = makeEntry({
      docId: 'far-live',
      ownerId: 'SCH-NY',
      ownerName: 'New York School',
      summary: 'NYC Live Class',
      startMs: now - 10 * 60000,
      endMs: now + 50 * 60000,
      lat: 40.7128,
      lng: -74.006,
      city: 'New York',
      country: 'USA',
    });

    const nearbyStartingSoon = makeEntry({
      docId: 'nearby-soon',
      ownerId: 'SCH-PARIS',
      ownerName: 'Paris School',
      summary: 'Paris Evening Class',
      startMs: now + 15 * 60000,
      endMs: now + 75 * 60000,
      lat: 48.857,
      lng: 2.352,
      city: 'Paris',
      country: 'France',
    });

    const nearbyTomorrow = makeEntry({
      docId: 'nearby-tomorrow',
      ownerId: 'SCH-PARIS',
      ownerName: 'Paris School',
      summary: 'Paris Sunday Workshop',
      startMs: now + 24 * 3600000,
      endMs: now + 26 * 3600000,
      lat: 48.857,
      lng: 2.352,
      city: 'Paris',
      country: 'France',
    });

    const ranked = rankClassesForCheckIn([farLive, nearbyTomorrow, nearbyStartingSoon], {
      nowMs: now,
      userCoords: { lat: 48.8566, lng: 2.3522 }, // In Paris
    });

    expect(ranked[0].entry.docId).toBe('nearby-soon');
    expect(ranked[0].distanceKm).toBeLessThan(0.5);
    expect(ranked[1].entry.docId).toBe('nearby-tomorrow');
    expect(ranked[2].entry.docId).toBe('far-live');
  });

  it('uses city fallback and favorites when geolocation is unavailable', () => {
    const now = Date.parse('2026-12-05T18:00:00Z');
    const localClass: ClassIndexEntry = {
      ...initClassIndexEntry(),
      docId: 'local',
      ownerType: ClassCalendarOwnerType.School,
      ownerId: 'SCH-PARIS',
      summary: 'Paris Class',
      startMs: now + 20 * 60000,
      endMs: now + 80 * 60000,
      city: 'Paris',
      country: 'France',
    };
    const otherClass: ClassIndexEntry = {
      ...initClassIndexEntry(),
      docId: 'other',
      ownerType: ClassCalendarOwnerType.School,
      ownerId: 'SCH-BERLIN',
      summary: 'Berlin Class',
      startMs: now + 20 * 60000,
      endMs: now + 80 * 60000,
      city: 'Berlin',
      country: 'Germany',
    };

    const ranked = rankClassesForCheckIn([otherClass, localClass], {
      nowMs: now,
      userCoords: null,
      userCity: 'Paris',
      userCountry: 'France',
    });
    expect(ranked[0].entry.docId).toBe('local');
    expect(ranked[0].matchesCity).toBe(true);
  });

  it('ranks single-calendar classes strictly by time proximity', () => {
    const now = Date.parse('2026-12-05T18:10:00Z');
    const pastClass: ClassIndexEntry = {
      ...initClassIndexEntry(),
      docId: 'past',
      startMs: now - 5 * 3600000,
      endMs: now - 4 * 3600000,
    };
    const liveClass: ClassIndexEntry = {
      ...initClassIndexEntry(),
      docId: 'live',
      startMs: now - 10 * 60000,
      endMs: now + 50 * 60000,
    };
    const nextClass: ClassIndexEntry = {
      ...initClassIndexEntry(),
      docId: 'next',
      startMs: now + 30 * 60000,
      endMs: now + 90 * 60000,
    };
    const ranked = rankCalendarClassesByTime([pastClass, nextClass, liveClass], now);
    expect(ranked.map((r) => r.entry.docId)).toEqual(['live', 'next', 'past']);
  });
});
