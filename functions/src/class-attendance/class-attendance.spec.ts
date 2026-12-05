/* class-attendance.spec.ts
 *
 * Unit tests for class attendance Cloud Function handlers:
 *   - handleCheckInToClass (auth, fishfood rollout gate, idempotency, linked profiles)
 *   - handleCancelClassCheckIn (student vs school manager vs unauthorized)
 *   - handleManualCheckInStudent (authorization, idempotency)
 *   - syncSingleCalendarToIndex / geocodeLocationCached / handleSyncClassCalendarIndex
 *   - buildCheckInManifest (standalone PWA manifest generation & input sanitization)
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as admin from 'firebase-admin';
import {
  handleCancelClassCheckIn,
  handleCheckInToClass,
  handleManualCheckInStudent,
} from './class-attendance-actions';
import {
  geocodeLocationCached,
  handleSyncClassCalendarIndex,
  syncCalendarsToIndex,
} from './class-index';
import { buildCheckInManifest } from './checkin-manifest';
import {
  ClassCalendarOwnerType,
  ClassCheckInMethod,
  ClassCheckInStatus,
} from '../data-model/class-attendance';
import {
  FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION,
  FEATURE_FLAGS_DOC_PATH,
  FeatureKey,
  FeatureRolloutStage,
} from '../data-model/feature-flags';

type DocData = Record<string, unknown>;

class PathMemFirestore {
  readonly docs = new Map<string, DocData>();

  seed(path: string, data: DocData): void {
    this.docs.set(path, { ...data });
  }

  doc(path: string) {
    const clean = path.replace(/^\/+/, '');
    const parts = clean.split('/');
    const id = parts[parts.length - 1];
    const self = this;
    const ref = {
      id,
      path: clean,
      collection(sub: string) {
        return self.collection(`${clean}/${sub}`);
      },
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
      async update(patch: DocData) {
        const prev = self.docs.get(clean);
        if (!prev) throw new Error(`Document does not exist: ${clean}`);
        self.docs.set(clean, { ...prev, ...patch });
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
      where(field: string, op: string, value: unknown) {
        if (op !== '==') throw new Error(`Unsupported operator in test fake: ${op}`);
        return buildQuery([...filters, { field, value }], max);
      },
      limit(n: number) {
        return buildQuery(filters, n);
      },
      async get() {
        const prefix = `${cleanColl}/`;
        const matches: Array<{ id: string; data: DocData; path: string }> = [];
        for (const [docPath, data] of self.docs.entries()) {
          if (!docPath.startsWith(prefix)) continue;
          const remainder = docPath.slice(prefix.length);
          if (remainder.includes('/')) continue;
          const ok = filters.every((f) => data[f.field] === f.value);
          if (ok) {
            matches.push({ id: remainder, data, path: docPath });
          }
        }
        const sliced = typeof max === 'number' ? matches.slice(0, max) : matches;
        const docs = sliced.map((m) => ({
          id: m.id,
          exists: true,
          ref: self.doc(m.path),
          data: () => ({ ...m.data }),
        }));
        return { empty: docs.length === 0, docs };
      },
    });

    return {
      doc(id: string) {
        return self.doc(`${cleanColl}/${id}`);
      },
      ...buildQuery([]),
    };
  }

  asFirestore(): admin.firestore.Firestore {
    return this as never as admin.firestore.Firestore;
  }
}

function makeAuth(email: string, emailVerified = true) {
  return {
    uid: `uid-${email}`,
    token: {
      email,
      email_verified: emailVerified,
    },
  } as never;
}

describe('class-attendance Cloud Functions', () => {
  let db: PathMemFirestore;

  beforeEach(() => {
    db = new PathMemFirestore();

    // Seed school with calendar
    db.seed('schools/school-doc-1', {
      schoolId: 'SCH-PARIS',
      schoolName: 'ILC Paris',
      schoolAddress: '42 Rue de Rivoli',
      schoolCity: 'Paris',
      schoolCountry: 'France',
      schoolClassGoogleCalendarId: 'paris-classes@group.calendar.google.com',
      ownerInstructorId: '10',
      ownerMemberDocId: 'inst-doc-10',
      managerInstructorIds: ['10'],
    });

    // Seed instructor with calendar
    db.seed('instructors/inst-doc-10', {
      instructorId: '10',
      name: 'Sifu Jean',
      publicRegionOrCity: 'Paris',
      country: 'France',
      publicClassGoogleCalendarId: 'sifu-jean@group.calendar.google.com',
    });

    // Seed members & ACLs
    db.seed('members/student-doc-1', {
      memberId: 'FR101',
      name: 'Alice Martin',
      emails: ['alice@example.com'],
    });
    db.seed('acl/alice@example.com', {
      isAdmin: false,
      memberDocIds: ['student-doc-1'],
      schoolDocIds: [],
      instructorIds: [],
      membershipExpires: '2099-12-31',
    });

    db.seed('members/inst-doc-10', {
      memberId: 'FR010',
      name: 'Sifu Jean',
      emails: ['jean@example.com'],
    });
    db.seed('acl/jean@example.com', {
      isAdmin: false,
      memberDocIds: ['inst-doc-10'],
      schoolDocIds: ['school-doc-1'],
      instructorIds: ['10'],
      membershipExpires: '2099-12-31',
      instructorLicenseExpires: '2099-12-31',
    });

    db.seed('members/admin-doc-1', {
      memberId: 'US001',
      name: 'Admin User',
      emails: ['admin@example.com'],
    });
    db.seed('acl/admin@example.com', {
      isAdmin: true,
      memberDocIds: ['admin-doc-1'],
      schoolDocIds: [],
      instructorIds: [],
    });
  });

  describe('Fishfood feature flag enforcement', () => {
    it('blocks non-admin regular students when stage defaults to Fishfood', async () => {
      await expect(
        handleCheckInToClass(db.asFirestore(), {
          auth: makeAuth('alice@example.com'),
          data: {
            ownerType: ClassCalendarOwnerType.School,
            ownerId: 'SCH-PARIS',
            calendarEventId: 'evt-1',
            classSummary: 'Evening Class',
            classStartTime: '2026-12-05T18:00:00Z',
            classEndTime: '2026-12-05T19:30:00Z',
            classLocation: 'Paris Dojo',
            method: ClassCheckInMethod.ClassQr,
          },
        }),
      ).rejects.toThrow(/early access/i);
    });

    it('allows allowlisted student even in Fishfood stage', async () => {
      db.seed(
        `${FEATURE_FLAGS_DOC_PATH}/${FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION}/alice@example.com`,
        {
          email: 'alice@example.com',
          features: [FeatureKey.ClassCheckIn],
        },
      );

      const res = await handleCheckInToClass(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
          calendarEventId: 'evt-1',
          classSummary: 'Evening Class',
          classStartTime: '2026-12-05T18:00:00Z',
          classEndTime: '2026-12-05T19:30:00Z',
          classLocation: 'Paris Dojo',
          method: ClassCheckInMethod.ClassQr,
        },
      });

      expect(res.alreadyCheckedIn).toBe(false);
      expect(res.checkIn.memberDocId).toBe('student-doc-1');
      expect(res.checkIn.ownerDocId).toBe('school-doc-1');
      expect(res.checkIn.status).toBe(ClassCheckInStatus.CheckedIn);
    });

    it('blocks unverified auth emails', async () => {
      await expect(
        handleCheckInToClass(db.asFirestore(), {
          auth: makeAuth('admin@example.com', false),
          data: {
            ownerType: ClassCalendarOwnerType.School,
            ownerId: 'SCH-PARIS',
            calendarEventId: 'evt-1',
            classSummary: 'Evening Class',
            classStartTime: '2026-12-05T18:00:00Z',
            classEndTime: '2026-12-05T19:30:00Z',
            classLocation: 'Paris Dojo',
            method: ClassCheckInMethod.ClassQr,
          },
        }),
      ).rejects.toThrow(/verified email/i);
    });
  });

  describe('checkInToClass & cancelClassCheckIn', () => {
    beforeEach(() => {
      db.seed(FEATURE_FLAGS_DOC_PATH, {
        flags: {
          [FeatureKey.ClassCheckIn]: { stage: FeatureRolloutStage.Public },
        },
      });
    });

    it('is idempotent on repeated check-in and supports cancellation + re-check-in', async () => {
      const first = await handleCheckInToClass(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
          calendarEventId: 'evt-1',
          classSummary: 'Evening Class',
          classStartTime: '2026-12-05T18:00:00Z',
          classEndTime: '2026-12-05T19:30:00Z',
          classLocation: 'Paris Dojo',
          method: ClassCheckInMethod.CalendarQr,
        },
      });
      expect(first.alreadyCheckedIn).toBe(false);

      const second = await handleCheckInToClass(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
          calendarEventId: 'evt-1',
          classSummary: 'Evening Class',
          classStartTime: '2026-12-05T18:00:00Z',
          classEndTime: '2026-12-05T19:30:00Z',
          classLocation: 'Paris Dojo',
          method: ClassCheckInMethod.ClassQr,
        },
      });
      expect(second.alreadyCheckedIn).toBe(true);
      expect(second.checkIn.docId).toBe(first.checkIn.docId);

      // Cancel by student
      const cancelled = await handleCancelClassCheckIn(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: { checkInDocId: first.checkIn.docId },
      });
      expect(cancelled.status).toBe(ClassCheckInStatus.Cancelled);

      // Re-checking in restores CheckedIn status
      const third = await handleCheckInToClass(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
          calendarEventId: 'evt-1',
          classSummary: 'Evening Class',
          classStartTime: '2026-12-05T18:00:00Z',
          classEndTime: '2026-12-05T19:30:00Z',
          classLocation: 'Paris Dojo',
          method: ClassCheckInMethod.NearbyIndex,
        },
      });
      expect(third.alreadyCheckedIn).toBe(false);
      expect(third.checkIn.status).toBe(ClassCheckInStatus.CheckedIn);
    });

    it('rejects checking in on behalf of an unlinked member profile', async () => {
      await expect(
        handleCheckInToClass(db.asFirestore(), {
          auth: makeAuth('alice@example.com'),
          data: {
            ownerType: ClassCalendarOwnerType.School,
            ownerId: 'SCH-PARIS',
            calendarEventId: 'evt-1',
            classSummary: 'Evening Class',
            classStartTime: '2026-12-05T18:00:00Z',
            classEndTime: '2026-12-05T19:30:00Z',
            classLocation: 'Paris Dojo',
            method: ClassCheckInMethod.ClassQr,
            memberDocId: 'inst-doc-10',
          },
        }),
      ).rejects.toThrow(/own linked member profile/i);
    });
  });

  describe('manualCheckInStudent', () => {
    beforeEach(() => {
      db.seed(FEATURE_FLAGS_DOC_PATH, {
        flags: {
          [FeatureKey.ClassCheckIn]: { stage: FeatureRolloutStage.Public },
        },
      });
    });

    it('allows school manager to check in a student manually', async () => {
      const res = await handleManualCheckInStudent(db.asFirestore(), {
        auth: makeAuth('jean@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
          calendarEventId: 'evt-2',
          classSummary: 'Saturday Seminar',
          classStartTime: '2026-12-06T10:00:00Z',
          classEndTime: '2026-12-06T12:00:00Z',
          classLocation: 'Paris Dojo',
          memberDocId: 'student-doc-1',
        },
      });
      expect(res.alreadyCheckedIn).toBe(false);
      expect(res.checkIn.method).toBe(ClassCheckInMethod.ManualInstructor);
      expect(res.checkIn.checkedInByMemberDocId).toBe('inst-doc-10');
      expect(res.checkIn.memberName).toBe('Alice Martin');
    });

    it('forbids regular students from calling manualCheckInStudent', async () => {
      await expect(
        handleManualCheckInStudent(db.asFirestore(), {
          auth: makeAuth('alice@example.com'),
          data: {
            ownerType: ClassCalendarOwnerType.School,
            ownerId: 'SCH-PARIS',
            calendarEventId: 'evt-2',
            classSummary: 'Saturday Seminar',
            classStartTime: '2026-12-06T10:00:00Z',
            classEndTime: '2026-12-06T12:00:00Z',
            classLocation: 'Paris Dojo',
            memberDocId: 'student-doc-1',
          },
        }),
      ).rejects.toThrow(/manual check-ins/i);
    });
  });

  describe('class-index syncing & geocode caching', () => {
    it('caches geocode lookups and skips online-only locations', async () => {
      const lookup = vi.fn(async () => ({ lat: 48.8566, lng: 2.3522, label: 'Paris, France' }));
      const first = await geocodeLocationCached(
        db.asFirestore(),
        '42 Rue de Rivoli, Paris',
        lookup,
        1_700_000_000_000,
      );
      const second = await geocodeLocationCached(
        db.asFirestore(),
        '42 Rue de Rivoli,  Paris',
        lookup,
        1_700_000_010_000,
      );
      expect(first).toEqual({ lat: 48.8566, lng: 2.3522 });
      expect(second).toEqual({ lat: 48.8566, lng: 2.3522 });
      expect(lookup).toHaveBeenCalledTimes(1);

      const online = await geocodeLocationCached(
        db.asFirestore(),
        'https://zoom.us/j/12345',
        lookup,
      );
      expect(online).toBeNull();
      expect(lookup).toHaveBeenCalledTimes(1);
    });

    it('indexes school and instructor calendars and prunes removed/stale entries', async () => {
      const nowMs = Date.parse('2026-12-05T17:00:00Z');
      // Pre-seed a stale entry for SCH-PARIS
      db.seed('class_index/school__SCH-PARIS__old-evt', {
        ownerType: ClassCalendarOwnerType.School,
        ownerId: 'SCH-PARIS',
        startMs: nowMs - 48 * 3600 * 1000,
      });

      const fetchEvents = vi.fn(async (calId: string) => {
        if (calId.startsWith('paris-classes')) {
          return [
            {
              id: 'live-evt',
              summary: 'Spinning Hands',
              start: { dateTime: '2026-12-05T18:00:00Z' },
              end: { dateTime: '2026-12-05T19:30:00Z' },
              location: '42 Rue de Rivoli, Paris, France',
              htmlLink: 'https://calendar.google.com/event?eid=live',
            },
          ];
        }
        return [];
      });
      const geocodeLookup = vi.fn(async () => ({
        lat: 48.8566,
        lng: 2.3522,
        label: '42 Rue de Rivoli, Paris',
      }));

      const result = await syncCalendarsToIndex(db.asFirestore(), 'fake-key', {
        fetchEvents,
        geocodeLookup,
        nowMs,
      });

      expect(result.calendarsSynced).toBe(2);
      expect(result.entriesUpserted).toBe(1);
      expect(result.entriesRemoved).toBe(1);
      expect(db.docs.has('class_index/school__SCH-PARIS__live-evt')).toBe(true);
      expect(db.docs.has('class_index/school__SCH-PARIS__old-evt')).toBe(false);
    });

    it('permits school manager to sync only their own school calendar on demand', async () => {
      db.seed(FEATURE_FLAGS_DOC_PATH, {
        flags: { [FeatureKey.ClassCheckIn]: { stage: FeatureRolloutStage.Public } },
      });

      // Full sync rejected for non-admin
      await expect(
        handleSyncClassCalendarIndex(
          db.asFirestore(),
          { auth: makeAuth('jean@example.com'), data: {} },
          'fake-key',
          { fetchEvents: async () => [] },
        ),
      ).rejects.toThrow(/only admins/i);

      // Own school sync allowed
      const res = await handleSyncClassCalendarIndex(
        db.asFirestore(),
        {
          auth: makeAuth('jean@example.com'),
          data: { ownerType: ClassCalendarOwnerType.School, ownerId: 'SCH-PARIS' },
        },
        'fake-key',
        { fetchEvents: async () => [] },
      );
      expect(res.calendarsSynced).toBe(1);
    });
  });

  describe('buildCheckInManifest', () => {
    it('builds a calendar-specific standalone PWA manifest for a school', () => {
      const m = buildCheckInManifest({
        ownerType: ClassCalendarOwnerType.School,
        ownerId: 'SCH-PARIS',
        ownerName: 'ILC Paris',
      });
      expect(m.start_url).toBe('/check-in/school/SCH-PARIS');
      expect(m.id).toBe('/check-in/school/SCH-PARIS');
      expect(m.display).toBe('standalone');
      expect(m.name).toBe('ILC Paris – Class Check-In');
    });

    it('sanitizes unsafe ownerId values and falls back to /check-in', () => {
      const m = buildCheckInManifest({
        ownerType: ClassCalendarOwnerType.School,
        ownerId: '../../evil.com',
        ownerName: 'Evil',
      });
      expect(m.start_url).toBe('/check-in');
      expect(m.name).toBe('ILC Class Check-In');
    });
  });
});
