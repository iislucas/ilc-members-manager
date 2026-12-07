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
  handleGrantClassBalance,
  handleManualCheckInStudent,
  handleRecomputeCalendarAttendanceSummaries,
  handleRevokeClassBalanceGrant,
  handleUpdateClassCalendarSettings,
} from './class-attendance-actions';
import {
  geocodeLocationCached,
  handleSyncClassCalendarIndex,
  listIndexableCalendarOwners,
  syncCalendarsToIndex,
} from './class-index';
import { buildCheckInManifest } from './checkin-manifest';
import {
  buildStudentCalendarSummaryDocId,
  ClassBalanceStatus,
  ClassCalendarOwnerType,
  ClassCheckInMethod,
  ClassCheckInStatus,
  ClassGrantStatus,
  ClassGrantType,
  ClassPaymentModel,
  findLinkedSchoolForInstructorCalendar,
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
      doc(id?: string) {
        const resolvedId = id || `auto_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        return self.doc(`${cleanColl}/${resolvedId}`);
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

    // Seed school with calendar and check-in enabled
    db.seed('schools/school-doc-1', {
      schoolId: 'SCH-PARIS',
      schoolName: 'ILC Paris',
      schoolAddress: '42 Rue de Rivoli',
      schoolCity: 'Paris',
      schoolCountry: 'France',
      schoolClassGoogleCalendarId: 'paris-classes@group.calendar.google.com',
      classCheckInEnabled: true,
      ownerInstructorId: '10',
      ownerMemberDocId: 'inst-doc-10',
      managerInstructorIds: ['10'],
    });

    // Seed instructor with calendar and check-in enabled
    db.seed('instructors/inst-doc-10', {
      instructorId: '10',
      name: 'Sifu Jean',
      publicRegionOrCity: 'Paris',
      country: 'France',
      publicClassGoogleCalendarId: 'sifu-jean@group.calendar.google.com',
      classCheckInEnabled: true,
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

  describe('Feature flag enforcement (graduated default + explicit Fishfood/Off)', () => {
    it('allows verified students to check in to a configured calendar by default when no stage override exists', async () => {
      const res = await handleCheckInToClass(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
          calendarEventId: 'evt-graduated-default',
          classSummary: 'Evening Class',
          classStartTime: '2026-12-05T18:00:00Z',
          classEndTime: '2026-12-05T19:30:00Z',
          classLocation: 'Paris Dojo',
          method: ClassCheckInMethod.ClassQr,
        },
      });
      expect(res.alreadyCheckedIn).toBe(false);
      expect(res.checkIn.memberDocId).toBe('student-doc-1');
    });

    it('rejects check-in when a school has a class calendar link but has not enabled classCheckInEnabled', async () => {
      db.seed('schools/school-opt-out', {
        schoolId: 'SCH-OPTOUT',
        schoolName: 'Calendar Only School',
        schoolClassGoogleCalendarId: 'cal-only@group.calendar.google.com',
        classCheckInEnabled: false,
      });

      await expect(
        handleCheckInToClass(db.asFirestore(), {
          auth: makeAuth('alice@example.com'),
          data: {
            ownerType: ClassCalendarOwnerType.School,
            ownerId: 'SCH-OPTOUT',
            calendarEventId: 'evt-opt-out',
            classSummary: 'Evening Class',
            classStartTime: '2026-12-05T18:00:00Z',
            classEndTime: '2026-12-05T19:30:00Z',
            classLocation: 'Dojo',
            method: ClassCheckInMethod.ClassQr,
          },
        }),
      ).rejects.toThrow(/not enabled/i);
    });

    it('blocks non-admin regular students without a linked calendar when stage is explicitly set to Fishfood', async () => {
      db.seed(FEATURE_FLAGS_DOC_PATH, {
        flags: { [FeatureKey.ClassCheckIn]: { stage: FeatureRolloutStage.Fishfood } },
      });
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

    it('allows allowlisted student even in explicit Fishfood stage', async () => {
      db.seed(FEATURE_FLAGS_DOC_PATH, {
        flags: { [FeatureKey.ClassCheckIn]: { stage: FeatureRolloutStage.Fishfood } },
      });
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

    it('allows a regular student in Fishfood when their primary school has a linked Google Calendar', async () => {
      db.seed('members/student-doc-1', {
        memberId: 'FR101',
        name: 'Alice Martin',
        emails: ['alice@example.com'],
        primarySchoolId: 'SCH-PARIS',
        primarySchoolDocId: 'school-doc-1',
      });

      const res = await handleCheckInToClass(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
          calendarEventId: 'evt-primary-school',
          classSummary: 'Evening Class',
          classStartTime: '2026-12-05T18:00:00Z',
          classEndTime: '2026-12-05T19:30:00Z',
          classLocation: 'Paris Dojo',
          method: ClassCheckInMethod.CalendarQr,
        },
      });

      expect(res.alreadyCheckedIn).toBe(false);
      expect(res.checkIn.memberDocId).toBe('student-doc-1');
    });

    it('allows a regular student in Fishfood when their primary instructor has a linked Google Calendar', async () => {
      db.seed('members/student-doc-1', {
        memberId: 'FR101',
        name: 'Alice Martin',
        emails: ['alice@example.com'],
        primaryInstructorId: '10',
      });

      const res = await handleCheckInToClass(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.Instructor,
          ownerId: '10',
          calendarEventId: 'evt-primary-inst',
          classSummary: 'Sifu Jean Workshop',
          classStartTime: '2026-12-05T18:00:00Z',
          classEndTime: '2026-12-05T19:30:00Z',
          classLocation: 'Paris Dojo',
          method: ClassCheckInMethod.CalendarQr,
        },
      });

      expect(res.alreadyCheckedIn).toBe(false);
      expect(res.checkIn.ownerId).toBe('10');
    });

    it('keeps blocking students whose primary school has no linked Google Calendar in explicit Fishfood stage', async () => {
      db.seed(FEATURE_FLAGS_DOC_PATH, {
        flags: { [FeatureKey.ClassCheckIn]: { stage: FeatureRolloutStage.Fishfood } },
      });
      db.seed('schools/school-no-cal', {
        schoolId: 'SCH-NOCAL',
        schoolName: 'No Calendar School',
        schoolClassGoogleCalendarId: '',
      });
      db.seed('members/student-doc-1', {
        memberId: 'FR101',
        name: 'Alice Martin',
        emails: ['alice@example.com'],
        primarySchoolId: 'SCH-NOCAL',
        primarySchoolDocId: 'school-no-cal',
      });

      await expect(
        handleCheckInToClass(db.asFirestore(), {
          auth: makeAuth('alice@example.com'),
          data: {
            ownerType: ClassCalendarOwnerType.School,
            ownerId: 'SCH-PARIS',
            calendarEventId: 'evt-blocked',
            classSummary: 'Evening Class',
            classStartTime: '2026-12-05T18:00:00Z',
            classEndTime: '2026-12-05T19:30:00Z',
            classLocation: 'Paris Dojo',
            method: ClassCheckInMethod.ClassQr,
          },
        }),
      ).rejects.toThrow(/early access/i);
    });

    it('blocks linked-calendar students when feature stage is Off', async () => {
      db.seed(FEATURE_FLAGS_DOC_PATH, {
        flags: { [FeatureKey.ClassCheckIn]: { stage: FeatureRolloutStage.Off } },
      });
      db.seed('members/student-doc-1', {
        memberId: 'FR101',
        name: 'Alice Martin',
        emails: ['alice@example.com'],
        primarySchoolId: 'SCH-PARIS',
        primarySchoolDocId: 'school-doc-1',
      });

      await expect(
        handleCheckInToClass(db.asFirestore(), {
          auth: makeAuth('alice@example.com'),
          data: {
            ownerType: ClassCalendarOwnerType.School,
            ownerId: 'SCH-PARIS',
            calendarEventId: 'evt-off',
            classSummary: 'Evening Class',
            classStartTime: '2026-12-05T18:00:00Z',
            classEndTime: '2026-12-05T19:30:00Z',
            classLocation: 'Paris Dojo',
            method: ClassCheckInMethod.ClassQr,
          },
        }),
      ).rejects.toThrow(/disabled/i);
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

  describe('class balance grants, settings, and cached attendance summaries', () => {
    it('tracks separate grants and check-ins and keeps the cached summary doc in sync', async () => {
      db.seed(FEATURE_FLAGS_DOC_PATH, {
        flags: { [FeatureKey.ClassCheckIn]: { stage: FeatureRolloutStage.Public } },
      });

      // Unauthorized student cannot grant classes
      await expect(
        handleGrantClassBalance(db.asFirestore(), {
          auth: makeAuth('alice@example.com'),
          data: {
            ownerType: ClassCalendarOwnerType.School,
            ownerId: 'SCH-PARIS',
            memberDocId: 'student-doc-1',
            grantType: ClassGrantType.ClassCredits,
            classesGranted: 5,
          },
        }),
      ).rejects.toThrow(/only school managers/i);

      // School manager grants 3 per-class credits
      const granted = await handleGrantClassBalance(db.asFirestore(), {
        auth: makeAuth('jean@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
          memberDocId: 'student-doc-1',
          grantType: ClassGrantType.ClassCredits,
          classesGranted: 3,
          notes: 'Paid €45 cash',
        },
      });
      expect(granted.grant.classesGranted).toBe(3);
      expect(granted.summary.totalClassesGranted).toBe(3);
      expect(granted.summary.remainingClassCredits).toBe(3);
      expect(granted.summary.balanceStatus).toBe(ClassBalanceStatus.CreditsHealthy);

      // Student checks in to a class -> remaining drops to 2 (low threshold default = 2)
      const ciRes = await handleCheckInToClass(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
          calendarEventId: 'evt-bal-1',
          classSummary: 'Evening Class',
          classStartTime: '2026-12-05T18:00:00Z',
          classEndTime: '2026-12-05T19:30:00Z',
          classLocation: 'Paris',
          method: ClassCheckInMethod.ClassQr,
        },
      });

      const summaryDocId = buildStudentCalendarSummaryDocId(
        ClassCalendarOwnerType.School,
        'SCH-PARIS',
        'student-doc-1',
      );
      const savedSummary = db.docs.get(`class_attendance_summaries/${summaryDocId}`);
      expect(savedSummary?.totalClassesAttended).toBe(1);
      expect(savedSummary?.remainingClassCredits).toBe(2);
      expect(savedSummary?.balanceStatus).toBe(ClassBalanceStatus.CreditsLow);

      // Cancelling the check-in restores the balance back to 3 AND notifies the school owner/manager
      await handleCancelClassCheckIn(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: { checkInDocId: ciRes.checkIn.docId },
      });
      const restoredSummary = db.docs.get(`class_attendance_summaries/${summaryDocId}`);
      expect(restoredSummary?.totalClassesAttended).toBe(0);
      expect(restoredSummary?.remainingClassCredits).toBe(3);
      expect(restoredSummary?.balanceStatus).toBe(ClassBalanceStatus.CreditsHealthy);

      const schoolManagerNotifications = [...db.docs.entries()].filter(([path]) =>
        path.startsWith('members/inst-doc-10/notifications/'),
      );
      expect(schoolManagerNotifications.length).toBe(1);
      expect(schoolManagerNotifications[0][1]['kind']).toBe('ClassCheckInUndone');
      expect(String(schoolManagerNotifications[0][1]['markdown'])).toContain('Alice Martin');
      expect(String(schoolManagerNotifications[0][1]['markdown'])).toContain('Evening Class');
      expect(String(schoolManagerNotifications[0][1]['markdown'])).toContain(
        '/schools/SCH-PARIS/attendance/student/student-doc-1',
      );

      // Revoking the grant updates status & drops totalClassesGranted to 0
      const revoked = await handleRevokeClassBalanceGrant(db.asFirestore(), {
        auth: makeAuth('jean@example.com'),
        data: { grantDocId: granted.grant.docId, reason: 'Entered twice' },
      });
      expect(revoked.status).toBe(ClassGrantStatus.Revoked);
      expect(revoked.summary.totalClassesGranted).toBe(0);
      expect(revoked.summary.remainingClassCredits).toBe(0);
    });

    it('notifies the instructor when a student undoes an instructor-calendar check-in, and skips notification when manager removes it', async () => {
      db.seed(FEATURE_FLAGS_DOC_PATH, {
        flags: { [FeatureKey.ClassCheckIn]: { stage: FeatureRolloutStage.Public } },
      });

      const ci1 = await handleCheckInToClass(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.Instructor,
          ownerId: '10',
          calendarEventId: 'evt-inst-undo',
          classSummary: 'Morning Qigong',
          classStartTime: '2026-12-05T09:00:00Z',
          classEndTime: '2026-12-05T10:00:00Z',
          classLocation: 'Paris',
          method: ClassCheckInMethod.CalendarQr,
        },
      });

      await handleCancelClassCheckIn(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: { checkInDocId: ci1.checkIn.docId },
      });

      const instNotifs = [...db.docs.entries()].filter(([path]) =>
        path.startsWith('members/inst-doc-10/notifications/'),
      );
      expect(instNotifs.length).toBe(1);
      expect(instNotifs[0][1]['kind']).toBe('ClassCheckInUndone');
      expect(String(instNotifs[0][1]['markdown'])).toContain(
        '/instructors/10/attendance/student/student-doc-1',
      );

      // Manager removing another check-in should NOT send a student-undo notification
      const ci2 = await handleCheckInToClass(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.Instructor,
          ownerId: '10',
          calendarEventId: 'evt-inst-mgr-remove',
          classSummary: 'Afternoon Forms',
          classStartTime: '2026-12-05T14:00:00Z',
          classEndTime: '2026-12-05T15:00:00Z',
          classLocation: 'Paris',
          method: ClassCheckInMethod.CalendarQr,
        },
      });
      await handleCancelClassCheckIn(db.asFirestore(), {
        auth: makeAuth('jean@example.com'),
        data: { checkInDocId: ci2.checkIn.docId },
      });
      const instNotifsAfter = [...db.docs.entries()].filter(([path]) =>
        path.startsWith('members/inst-doc-10/notifications/'),
      );
      expect(instNotifsAfter.length).toBe(1);
    });

    it('rejects check-ins more than 1 hour in the future while allowing <=1 hour and retrospective check-ins', async () => {
      db.seed(FEATURE_FLAGS_DOC_PATH, {
        flags: { [FeatureKey.ClassCheckIn]: { stage: FeatureRolloutStage.Public } },
      });

      const now = Date.now();
      const twoHoursAhead = new Date(now + 2 * 60 * 60 * 1000).toISOString();
      const twoHoursAheadEnd = new Date(now + 3 * 60 * 60 * 1000).toISOString();

      await expect(
        handleCheckInToClass(db.asFirestore(), {
          auth: makeAuth('alice@example.com'),
          data: {
            ownerType: ClassCalendarOwnerType.School,
            ownerId: 'SCH-PARIS',
            calendarEventId: 'evt-future',
            classSummary: 'Future Class',
            classStartTime: twoHoursAhead,
            classEndTime: twoHoursAheadEnd,
            classLocation: 'Paris',
            method: ClassCheckInMethod.CalendarQr,
          },
        }),
      ).rejects.toThrow(/1 hour before class starts/i);

      await expect(
        handleManualCheckInStudent(db.asFirestore(), {
          auth: makeAuth('jean@example.com'),
          data: {
            ownerType: ClassCalendarOwnerType.School,
            ownerId: 'SCH-PARIS',
            calendarEventId: 'evt-future',
            classSummary: 'Future Class',
            classStartTime: twoHoursAhead,
            classEndTime: twoHoursAheadEnd,
            classLocation: 'Paris',
            memberDocId: 'student-doc-1',
          },
        }),
      ).rejects.toThrow(/1 hour before class starts/i);

      // Within 1 hour (30 minutes before start) -> allowed
      const thirtyMinAhead = new Date(now + 30 * 60 * 1000).toISOString();
      const soonRes = await handleCheckInToClass(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
          calendarEventId: 'evt-soon',
          classSummary: 'Starting Soon Class',
          classStartTime: thirtyMinAhead,
          classEndTime: new Date(now + 90 * 60 * 1000).toISOString(),
          classLocation: 'Paris',
          method: ClassCheckInMethod.CalendarQr,
        },
      });
      expect(soonRes.alreadyCheckedIn).toBe(false);

      // Retrospective (3 days ago) -> allowed
      const threeDaysAgo = new Date(now - 3 * 24 * 60 * 60 * 1000).toISOString();
      const retroRes = await handleCheckInToClass(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
          calendarEventId: 'evt-retro',
          classSummary: 'Past Class',
          classStartTime: threeDaysAgo,
          classEndTime: new Date(now - 3 * 24 * 60 * 60 * 1000 + 3600000).toISOString(),
          classLocation: 'Paris',
          method: ClassCheckInMethod.CalendarQr,
        },
      });
      expect(retroRes.alreadyCheckedIn).toBe(false);
    });

    it('supports monthly pass grants and updates existing summaries when calendar defaults change', async () => {
      db.seed(FEATURE_FLAGS_DOC_PATH, {
        flags: { [FeatureKey.ClassCheckIn]: { stage: FeatureRolloutStage.Public } },
      });

      const passRes = await handleGrantClassBalance(db.asFirestore(), {
        auth: makeAuth('jean@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
          memberDocId: 'student-doc-1',
          grantType: ClassGrantType.MonthlyPass,
          validFrom: '2026-12-01',
          validUntil: '2026-12-31',
          notes: 'December monthly tuition',
        },
      });
      expect(passRes.summary.activePaymentModel).toBe(ClassPaymentModel.Monthly);
      expect(passRes.summary.activeMonthlyPassUntil).toBe('2026-12-31');

      const settingsRes = await handleUpdateClassCalendarSettings(db.asFirestore(), {
        auth: makeAuth('jean@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
          defaultPaymentModel: ClassPaymentModel.Monthly,
          defaultClassPackSize: 8,
          lowBalanceWarningThreshold: 3,
          monthlyExpiryWarningDays: 5,
          allowCheckInWhenBalanceEmpty: true,
        },
      });
      expect(settingsRes.settings.defaultClassPackSize).toBe(8);
      expect(settingsRes.summariesUpdated).toBe(1);

      const recomputeRes = await handleRecomputeCalendarAttendanceSummaries(db.asFirestore(), {
        auth: makeAuth('jean@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
        },
      });
      expect(recomputeRes.summariesUpdated).toBe(1);
    });
  });

  describe('shared school/instructor class calendar redirect', () => {
    it('findLinkedSchoolForInstructorCalendar matches managed or primary school with same calendar ID unless kept separate', () => {
      const parisSchool = {
        docId: 'school-paris',
        schoolId: 'SCH-PARIS',
        schoolName: 'ILC Paris',
        schoolClassGoogleCalendarId: 'https://calendar.google.com/calendar/embed?src=shared-cal%40group.calendar.google.com',
        classCheckInEnabled: true,
        ownerInstructorId: '42',
        ownerMemberDocId: 'inst-42',
        managerInstructorIds: ['77'],
      };

      const ownerInst = {
        docId: 'inst-42',
        instructorId: '42',
        publicClassGoogleCalendarId: 'shared-cal@group.calendar.google.com',
        classCheckInSeparateFromSchool: false,
      };

      // Managed/owned school with same calendar ID matches
      expect(findLinkedSchoolForInstructorCalendar(ownerInst, [parisSchool])?.schoolId).toBe(
        'SCH-PARIS',
      );

      // Manager listed in managerInstructorIds also matches
      expect(
        findLinkedSchoolForInstructorCalendar(
          {
            docId: 'inst-77',
            instructorId: '77',
            publicClassGoogleCalendarId: 'SHARED-CAL@group.calendar.google.com',
          },
          [parisSchool],
        )?.schoolId,
      ).toBe('SCH-PARIS');

      // Primary school match when instructor is associated via primarySchoolId
      expect(
        findLinkedSchoolForInstructorCalendar(
          {
            docId: 'inst-88',
            instructorId: '88',
            primarySchoolId: 'SCH-PARIS',
            publicClassGoogleCalendarId: 'shared-cal@group.calendar.google.com',
          },
          [parisSchool],
        )?.schoolId,
      ).toBe('SCH-PARIS');

      // Unrelated instructor with same calendar does not match
      expect(
        findLinkedSchoolForInstructorCalendar(
          {
            docId: 'inst-99',
            instructorId: '99',
            publicClassGoogleCalendarId: 'shared-cal@group.calendar.google.com',
          },
          [parisSchool],
        ),
      ).toBeNull();

      // Opt-out checkbox keeps them separate unless ignoreSeparateFlag is passed
      const separateInst = { ...ownerInst, classCheckInSeparateFromSchool: true };
      expect(findLinkedSchoolForInstructorCalendar(separateInst, [parisSchool])).toBeNull();
      expect(
        findLinkedSchoolForInstructorCalendar(separateInst, [parisSchool], {
          ignoreSeparateFlag: true,
        })?.schoolId,
      ).toBe('SCH-PARIS');
    });

    it('redirects instructor QR check-ins and balance grants to the shared managed school, and respects classCheckInSeparateFromSchool', async () => {
      // Point instructor 10 (owner of school-doc-1) to the EXACT same calendar ID as SCH-PARIS
      db.seed('instructors/inst-doc-10', {
        instructorId: '10',
        name: 'Sifu Jean',
        publicRegionOrCity: 'Paris',
        country: 'France',
        publicClassGoogleCalendarId: 'paris-classes@group.calendar.google.com',
        classCheckInEnabled: true,
        classCheckInSeparateFromSchool: false,
      });

      // Grant 5 credits using the School owner
      await handleGrantClassBalance(db.asFirestore(), {
        auth: makeAuth('jean@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.School,
          ownerId: 'SCH-PARIS',
          memberDocId: 'student-doc-1',
          grantType: ClassGrantType.ClassCredits,
          classesGranted: 5,
        },
      });

      // Student scans an old Instructor QR code (`ownerType: Instructor, ownerId: '10'`)
      const checkInRes = await handleCheckInToClass(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.Instructor,
          ownerId: '10',
          calendarEventId: 'evt-shared-1',
          classSummary: 'Shared Tuesday Class',
          classStartTime: '2026-12-05T18:00:00Z',
          classEndTime: '2026-12-05T19:30:00Z',
          classLocation: '42 Rue de Rivoli, Paris',
          method: ClassCheckInMethod.CalendarQr,
        },
      });

      // Resolved transparently to the School and consumed the School credit balance!
      expect(checkInRes.checkIn.ownerType).toBe(ClassCalendarOwnerType.School);
      expect(checkInRes.checkIn.ownerId).toBe('SCH-PARIS');
      expect(checkInRes.checkIn.ownerDocId).toBe('school-doc-1');

      const schoolSummaryId = buildStudentCalendarSummaryDocId(
        ClassCalendarOwnerType.School,
        'SCH-PARIS',
        'student-doc-1',
      );
      const summaryData = db.docs.get(`class_attendance_summaries/${schoolSummaryId}`) as {
        remainingClassCredits: number;
        totalClassesAttended: number;
      };
      expect(summaryData.totalClassesAttended).toBe(1);
      expect(summaryData.remainingClassCredits).toBe(4);

      // Full index listing deduplicates instructor 10 while sharing calendar with school-doc-1
      const ownersShared = await listIndexableCalendarOwners(db.asFirestore());
      expect(
        ownersShared.some(
          (o) => o.ownerType === ClassCalendarOwnerType.School && o.ownerId === 'SCH-PARIS',
        ),
      ).toBe(true);
      expect(
        ownersShared.some(
          (o) => o.ownerType === ClassCalendarOwnerType.Instructor && o.ownerId === '10',
        ),
      ).toBe(false);

      // When instructor checks "keep separate", check-ins and index stay on Instructor 10
      db.seed('instructors/inst-doc-10', {
        instructorId: '10',
        name: 'Sifu Jean',
        publicRegionOrCity: 'Paris',
        country: 'France',
        publicClassGoogleCalendarId: 'paris-classes@group.calendar.google.com',
        classCheckInEnabled: true,
        classCheckInSeparateFromSchool: true,
      });

      const separateRes = await handleCheckInToClass(db.asFirestore(), {
        auth: makeAuth('alice@example.com'),
        data: {
          ownerType: ClassCalendarOwnerType.Instructor,
          ownerId: '10',
          calendarEventId: 'evt-separate-1',
          classSummary: 'Separate Instructor Class',
          classStartTime: '2026-12-06T18:00:00Z',
          classEndTime: '2026-12-06T19:30:00Z',
          classLocation: '42 Rue de Rivoli, Paris',
          method: ClassCheckInMethod.CalendarQr,
        },
      });
      expect(separateRes.checkIn.ownerType).toBe(ClassCalendarOwnerType.Instructor);
      expect(separateRes.checkIn.ownerId).toBe('10');

      const ownersSeparate = await listIndexableCalendarOwners(db.asFirestore());
      expect(
        ownersSeparate.some(
          (o) => o.ownerType === ClassCalendarOwnerType.Instructor && o.ownerId === '10',
        ),
      ).toBe(true);
    });
  });
});
