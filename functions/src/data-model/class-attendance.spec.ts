/* class-attendance.spec.ts
 *
 * Unit tests for class attendance data model helpers, deterministic ID builders,
 * Haversine distance calculations, time proximity classification, and ranking.
 */

import { describe, it, expect } from 'vitest';
import {
  addMonthsToYmdInclusive,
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
  isTooEarlyForCheckIn,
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

import {
  buildStudentCalendarSummaryDocId,
  ClassBalanceGrant,
  ClassBalanceStatus,
  ClassCheckIn,
  ClassGrantStatus,
  ClassGrantType,
  ClassPaymentModel,
  computeStudentCalendarSummary,
  initClassBalanceGrant,
  initClassCheckIn,
  isBalanceNeedsAttention,
} from './class-attendance';

describe('computeStudentCalendarSummary', () => {
  const identity = {
    ownerType: ClassCalendarOwnerType.School,
    ownerId: 'SCH-PARIS',
    ownerDocId: 'school-doc-1',
    ownerName: 'ILC Paris',
    calendarId: 'paris@group.calendar.google.com',
    memberDocId: 'mem-1',
    memberId: 'FR101',
    memberName: 'Alice Martin',
    memberEmail: 'alice@example.com',
  };

  function makeCheckIn(eventId: string, classDate: string, status = ClassCheckInStatus.CheckedIn): ClassCheckIn {
    return {
      ...initClassCheckIn(),
      docId: `school__SCH-PARIS__${eventId}__mem-1`,
      ...identity,
      calendarEventId: eventId,
      classSummary: `Class ${eventId}`,
      classDate,
      classStartTime: `${classDate}T18:00:00Z`,
      classStartMs: Date.parse(`${classDate}T18:00:00Z`),
      checkedInAt: `${classDate}T17:55:00Z`,
      status,
    };
  }

  function makeCreditGrant(
    docId: string,
    classesGranted: number,
    status = ClassGrantStatus.Active,
  ): ClassBalanceGrant {
    return {
      ...initClassBalanceGrant(),
      docId,
      ...identity,
      grantType: ClassGrantType.ClassCredits,
      classesGranted,
      status,
      grantedAt: '2026-12-01T10:00:00Z',
    };
  }

  function makeMonthlyGrant(
    docId: string,
    validFrom: string,
    validUntil: string,
    status = ClassGrantStatus.Active,
  ): ClassBalanceGrant {
    return {
      ...initClassBalanceGrant(),
      docId,
      ...identity,
      grantType: ClassGrantType.MonthlyPass,
      classesGranted: 0,
      validFrom,
      validUntil,
      status,
      grantedAt: `${validFrom}T09:00:00Z`,
    };
  }

  it('tracks per-class credits through healthy, low, empty, and owed states while ignoring cancelled check-ins and revoked grants', () => {
    const grants = [
      makeCreditGrant('g1', 5),
      makeCreditGrant('g2', 10, ClassGrantStatus.Revoked),
    ];

    const sHealthy = computeStudentCalendarSummary(
      identity,
      [makeCheckIn('e1', '2026-12-02'), makeCheckIn('e2', '2026-12-03', ClassCheckInStatus.Cancelled)],
      grants,
      { lowBalanceWarningThreshold: 2 },
      '2026-12-06',
    );
    expect(sHealthy.docId).toBe(buildStudentCalendarSummaryDocId(ClassCalendarOwnerType.School, 'SCH-PARIS', 'mem-1'));
    expect(sHealthy.totalClassesAttended).toBe(1);
    expect(sHealthy.totalClassesGranted).toBe(5);
    expect(sHealthy.remainingClassCredits).toBe(4);
    expect(sHealthy.activePaymentModel).toBe(ClassPaymentModel.PerClass);
    expect(sHealthy.balanceStatus).toBe(ClassBalanceStatus.CreditsHealthy);
    expect(isBalanceNeedsAttention(sHealthy.balanceStatus)).toBe(false);

    const sLow = computeStudentCalendarSummary(
      identity,
      [
        makeCheckIn('e1', '2026-12-01'),
        makeCheckIn('e2', '2026-12-03'),
        makeCheckIn('e3', '2026-12-05'),
      ],
      grants,
      { lowBalanceWarningThreshold: 2 },
      '2026-12-06',
    );
    expect(sLow.remainingClassCredits).toBe(2);
    expect(sLow.balanceStatus).toBe(ClassBalanceStatus.CreditsLow);
    expect(isBalanceNeedsAttention(sLow.balanceStatus)).toBe(true);

    const sOwed = computeStudentCalendarSummary(
      identity,
      [
        makeCheckIn('e1', '2026-12-01'),
        makeCheckIn('e2', '2026-12-02'),
        makeCheckIn('e3', '2026-12-03'),
        makeCheckIn('e4', '2026-12-04'),
        makeCheckIn('e5', '2026-12-05'),
        makeCheckIn('e6', '2026-12-06'),
      ],
      grants,
      { lowBalanceWarningThreshold: 2 },
      '2026-12-06',
    );
    expect(sOwed.remainingClassCredits).toBe(-1);
    expect(sOwed.balanceStatus).toBe(ClassBalanceStatus.CreditsOwed);
  });

  it('supports monthly passes (active, expiring soon, expired) and does not burn per-class credits on dates covered by a monthly pass', () => {
    const monthly = makeMonthlyGrant('m1', '2026-12-01', '2026-12-31');
    const credits = makeCreditGrant('c1', 3);
    const checkIns = [
      makeCheckIn('nov', '2026-11-28'), // outside monthly pass -> uses 1 credit
      makeCheckIn('dec1', '2026-12-02'), // inside monthly pass -> covered
      makeCheckIn('dec2', '2026-12-05'), // inside monthly pass -> covered
    ];

    const sActive = computeStudentCalendarSummary(
      identity,
      checkIns,
      [monthly, credits],
      { monthlyExpiryWarningDays: 7, lowBalanceWarningThreshold: 2 },
      '2026-12-06',
    );
    expect(sActive.activePaymentModel).toBe(ClassPaymentModel.Both);
    expect(sActive.totalClassesAttended).toBe(3);
    expect(sActive.classesAttendedThisMonth).toBe(2);
    expect(sActive.monthlyPassCoveredClasses).toBe(2);
    expect(sActive.classesUsedFromCredits).toBe(1);
    expect(sActive.remainingClassCredits).toBe(2);
    expect(sActive.balanceStatus).toBe(ClassBalanceStatus.MonthlyActive);

    const sExpiring = computeStudentCalendarSummary(
      identity,
      checkIns,
      [monthly],
      { monthlyExpiryWarningDays: 7 },
      '2026-12-27',
    );
    expect(sExpiring.balanceStatus).toBe(ClassBalanceStatus.MonthlyExpiringSoon);
    expect(isBalanceNeedsAttention(sExpiring.balanceStatus)).toBe(true);

    const sExpired = computeStudentCalendarSummary(
      identity,
      checkIns,
      [monthly],
      { monthlyExpiryWarningDays: 7 },
      '2027-01-02',
    );
    expect(sExpired.balanceStatus).toBe(ClassBalanceStatus.MonthlyExpired);
  });

  it('marks students with check-ins but no grants as Untracked', () => {
    const s = computeStudentCalendarSummary(
      identity,
      [makeCheckIn('e1', '2026-12-05')],
      [],
      {},
      '2026-12-06',
    );
    expect(s.totalClassesAttended).toBe(1);
    expect(s.activePaymentModel).toBe(ClassPaymentModel.None);
    expect(s.balanceStatus).toBe(ClassBalanceStatus.Untracked);
  });

  it('computes inclusive end dates for N-month time-based passes', () => {
    expect(addMonthsToYmdInclusive('2026-12-01', 1)).toBe('2026-12-31');
    expect(addMonthsToYmdInclusive('2026-12-01', 3)).toBe('2027-02-28');
    expect(addMonthsToYmdInclusive('2026-12-01', 12)).toBe('2027-11-30');
    expect(addMonthsToYmdInclusive('2026-01-15', 1)).toBe('2026-02-14');
    expect(addMonthsToYmdInclusive('2026-01-31', 1)).toBe('2026-02-28');
  });

  it('blocks check-ins more than 1 hour in the future while permitting retrospective check-ins', () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    // More than 1 hour in the future -> blocked
    expect(isTooEarlyForCheckIn(now + 61 * 60 * 1000, now)).toBe(true);
    // Exactly 1 hour in the future -> allowed
    expect(isTooEarlyForCheckIn(now + 60 * 60 * 1000, now)).toBe(false);
    // Happening now -> allowed
    expect(isTooEarlyForCheckIn(now - 15 * 60 * 1000, now)).toBe(false);
    // Retrospective (days ago) -> allowed
    expect(isTooEarlyForCheckIn(now - 5 * 24 * 60 * 60 * 1000, now)).toBe(false);
  });
});

