/* merge-members.ts
 *
 * Admin-only Callable Cloud Function to merge a duplicate member record
 * (`removeMemberDocId`) into a surviving primary member record
 * (`keepMemberDocId`).
 *
 * Security & Integrity:
 * - Strictly requires a verified admin caller (`assertAdmin` via `/acl/{email}`).
 * - Validates document IDs and choice keys against strict allow-lists.
 * - Computes the merged Member document server-side from authoritative
 *   Firestore snapshots using `applyMemberMergeChoices`.
 * - Transfers all associated records (VOD video grants + global `/video_grants`,
 *   video progress, video time ranges, gradings, event registrations, member
 *   orders, uploads, notifications, push subscriptions, owned schools,
 *   owned/managed events, catalog video credits, and instructor students).
 * - Updates the kept member and ensures `/acl/{email}` references the kept
 *   member BEFORE deleting the removed member so ACLs never drop to empty.
 * - Writes an admin deletion tombstone before deleting the removed member so
 *   `onMemberDeleted` records a full pre-deletion snapshot in `/deletion_logs`.
 */

import { CallableRequest, HttpsError, onCall } from 'firebase-functions/v2/https';
import * as admin from 'firebase-admin';
import * as logger from 'firebase-functions/logger';
import { FieldValue } from 'firebase-admin/firestore';
import { FirestoreUpdate, allowedOrigins, assertAdmin, sanitizeForFirestore } from './common';
import { FirestoreCollection, FirestoreSubcollection } from './data-model/collections';
import { normalizeEmail } from './data-model/email';
import {
  Member,
  MemberUpdates,
  firestoreDocToMember,
} from './data-model/members';
import {
  MergeChoice,
  MergeChoicesMap,
  MergeFieldKey,
  MergeMembersRequest,
  MergeMembersResponse,
  MergeMembersStats,
  applyMemberMergeChoices,
  mergeGradingDocIds,
  pickBetterVideoGrant,
} from './data-model/member-merge';
import {
  MemberVideoTimeRanges,
  VideoGrant,
  VideoProgress,
  buildVideoInstructorFields,
  firestoreDocToMemberVideoTimeRanges,
  firestoreDocToVideoGrant,
  firestoreDocToVideoProgress,
  getVideoInstructors,
} from './data-model/vod';
import { EventRegistration } from './data-model/events';
import { Grading } from './data-model/gradings';
import { MemberOrder } from './data-model/orders';
import { School } from './data-model/schools';
import { DeletionTriggerKind } from './data-model/deletion-logs';

const VALID_FIELD_KEYS = new Set<string>(Object.values(MergeFieldKey));
const VALID_CHOICES = new Set<string>(Object.values(MergeChoice));
const MAX_BATCH_OPS = 400;

type BatchOp = (batch: admin.firestore.WriteBatch) => void;

/** Commits an arbitrary list of write operations in safe Firestore batch chunks. */
async function commitBatchOps(
  db: admin.firestore.Firestore,
  ops: BatchOp[],
): Promise<void> {
  for (let i = 0; i < ops.length; i += MAX_BATCH_OPS) {
    const batch = db.batch();
    const slice = ops.slice(i, i + MAX_BATCH_OPS);
    for (const op of slice) {
      op(batch);
    }
    await batch.commit();
  }
}

function validateDocId(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string') {
    throw new HttpsError('invalid-argument', `${fieldName} must be a non-empty string.`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('..')) {
    throw new HttpsError('invalid-argument', `${fieldName} is not a valid document ID.`);
  }
  return trimmed;
}

function validateChoices(raw: unknown): MergeChoicesMap {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpsError('invalid-argument', 'choices must be an object.');
  }
  const validated: MergeChoicesMap = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_FIELD_KEYS.has(key)) {
      throw new HttpsError('invalid-argument', `Unknown merge field key: ${key}`);
    }
    if (typeof val !== 'string' || !VALID_CHOICES.has(val)) {
      throw new HttpsError('invalid-argument', `Invalid merge choice for ${key}.`);
    }
    validated[key as MergeFieldKey] = val as MergeChoice;
  }
  return validated;
}

export async function mergeMembersHandler(
  request: CallableRequest<MergeMembersRequest>,
  dbOverride?: admin.firestore.Firestore,
): Promise<MergeMembersResponse> {
  const adminMember = await assertAdmin(request);
  const adminEmail = normalizeEmail(request.auth?.token?.email);
  const adminUid = request.auth?.uid || '';

  const keepMemberDocId = validateDocId(request.data?.keepMemberDocId, 'keepMemberDocId');
  const removeMemberDocId = validateDocId(request.data?.removeMemberDocId, 'removeMemberDocId');
  if (keepMemberDocId === removeMemberDocId) {
    throw new HttpsError('invalid-argument', 'Cannot merge a member with themselves.');
  }

  const choices = validateChoices(request.data?.choices);
  const rawPrimaryEmail =
    typeof request.data?.primaryEmail === 'string'
      ? normalizeEmail(request.data.primaryEmail)
      : undefined;

  const db = dbOverride ?? admin.firestore();
  const membersCol = db.collection(FirestoreCollection.Members);
  const keepRef = membersCol.doc(keepMemberDocId);
  const removeRef = membersCol.doc(removeMemberDocId);

  const [keepSnap, removeSnap] = await Promise.all([keepRef.get(), removeRef.get()]);
  if (!keepSnap.exists) {
    throw new HttpsError('not-found', `Target member "${keepMemberDocId}" not found.`);
  }
  if (!removeSnap.exists) {
    throw new HttpsError('not-found', `Source member "${removeMemberDocId}" not found.`);
  }

  const keepMember = firestoreDocToMember(keepSnap);
  const removeMember = firestoreDocToMember(removeSnap);

  const mergedMember = applyMemberMergeChoices(
    keepMember,
    removeMember,
    choices,
    rawPrimaryEmail,
  );
  const mergedPrimaryEmail = mergedMember.emails[0] || '';

  const stats: MergeMembersStats = {
    videoGrantsTransferred: 0,
    videoGrantsTotal: 0,
    videoProgressTransferred: 0,
    videoTimeRangesTransferred: 0,
    gradingsTransferred: 0,
    registrationsTransferred: 0,
    ordersTransferred: 0,
    globalOrdersUpdated: 0,
    uploadsTransferred: 0,
    notificationsTransferred: 0,
    pushSubscriptionsTransferred: 0,
    schoolsUpdated: 0,
    eventsUpdated: 0,
    videosUpdated: 0,
    studentsReassigned: 0,
  };

  const ops: BatchOp[] = [];

  // 1. Merge VOD Video Grants (union across subcollections and global /video_grants)
  const [keepGrantsSnap, removeGrantsSnap, removeGlobalGrantsSnap] = await Promise.all([
    keepRef.collection(FirestoreSubcollection.VideoGrants).get(),
    removeRef.collection(FirestoreSubcollection.VideoGrants).get(),
    db
      .collection(FirestoreCollection.VideoGrants)
      .where('memberDocId', '==', removeMemberDocId)
      .get(),
  ]);

  const keepGrantsMap = new Map<string, VideoGrant>();
  for (const doc of keepGrantsSnap.docs) {
    const grant = firestoreDocToVideoGrant(doc);
    keepGrantsMap.set(grant.videoId || doc.id, grant);
  }

  const removeGrantsMap = new Map<string, VideoGrant>();
  for (const doc of removeGrantsSnap.docs) {
    const grant = firestoreDocToVideoGrant(doc);
    removeGrantsMap.set(grant.videoId || doc.id, grant);
  }
  for (const doc of removeGlobalGrantsSnap.docs) {
    const grant = firestoreDocToVideoGrant(doc);
    const vid = grant.videoId || doc.id;
    if (!removeGrantsMap.has(vid)) {
      removeGrantsMap.set(vid, grant);
    }
  }

  const finalGrantIds = new Set<string>(keepGrantsMap.keys());
  for (const [videoId, removeGrant] of removeGrantsMap.entries()) {
    const existingKeep = keepGrantsMap.get(videoId);
    const winningGrant = pickBetterVideoGrant(
      existingKeep,
      removeGrant,
      keepMemberDocId,
      mergedPrimaryEmail,
    );
    const grantPayload = sanitizeForFirestore({
      ...winningGrant,
      docId: videoId,
      videoId,
      memberDocId: keepMemberDocId,
      memberEmail: mergedPrimaryEmail || winningGrant.memberEmail,
    });

    const keepGrantRef = keepRef.collection(FirestoreSubcollection.VideoGrants).doc(videoId);
    const keepGlobalRef = db
      .collection(FirestoreCollection.VideoGrants)
      .doc(`${keepMemberDocId}_${videoId}`);

    ops.push((batch) => batch.set(keepGrantRef, grantPayload));
    ops.push((batch) => batch.set(keepGlobalRef, grantPayload));

    finalGrantIds.add(videoId);
    stats.videoGrantsTransferred++;
  }
  stats.videoGrantsTotal = finalGrantIds.size;

  for (const doc of removeGrantsSnap.docs) {
    ops.push((batch) => batch.delete(doc.ref));
  }
  for (const doc of removeGlobalGrantsSnap.docs) {
    ops.push((batch) => batch.delete(doc.ref));
  }

  // 2. Merge Video Progress
  const [keepProgressSnap, removeProgressSnap] = await Promise.all([
    keepRef.collection(FirestoreSubcollection.VideoProgress).get(),
    removeRef.collection(FirestoreSubcollection.VideoProgress).get(),
  ]);
  const keepProgressMap = new Map<string, VideoProgress>();
  for (const doc of keepProgressSnap.docs) {
    keepProgressMap.set(doc.id, firestoreDocToVideoProgress(doc));
  }
  for (const doc of removeProgressSnap.docs) {
    const remProg = firestoreDocToVideoProgress(doc);
    const keepProg = keepProgressMap.get(doc.id);
    const takeRemove =
      !keepProg ||
      (remProg.completed && !keepProg.completed) ||
      (remProg.completed === keepProg.completed &&
        (remProg.lastWatchedAt || '') > (keepProg.lastWatchedAt || ''));
    if (takeRemove) {
      const payload = sanitizeForFirestore({
        ...remProg,
        memberDocId: keepMemberDocId,
      });
      delete (payload as { docId?: string }).docId;
      const targetRef = keepRef.collection(FirestoreSubcollection.VideoProgress).doc(doc.id);
      ops.push((batch) => batch.set(targetRef, payload));
      stats.videoProgressTransferred++;
    }
    ops.push((batch) => batch.delete(doc.ref));
  }

  // 3. Merge Video Time Ranges
  const [keepRangesSnap, removeRangesSnap] = await Promise.all([
    keepRef.collection(FirestoreSubcollection.VideoTimeRanges).get(),
    removeRef.collection(FirestoreSubcollection.VideoTimeRanges).get(),
  ]);
  const keepRangesMap = new Map<string, MemberVideoTimeRanges>();
  for (const doc of keepRangesSnap.docs) {
    keepRangesMap.set(doc.id, firestoreDocToMemberVideoTimeRanges(doc));
  }
  for (const doc of removeRangesSnap.docs) {
    const remRanges = firestoreDocToMemberVideoTimeRanges(doc);
    const keepRanges = keepRangesMap.get(doc.id);
    const seenIds = new Set<string>((keepRanges?.ranges ?? []).map((r) => r.id));
    const combinedRanges = [...(keepRanges?.ranges ?? [])];
    for (const r of remRanges.ranges) {
      if (!seenIds.has(r.id)) {
        seenIds.add(r.id);
        combinedRanges.push(r);
      }
    }
    const payload = sanitizeForFirestore({
      videoId: remRanges.videoId || doc.id,
      memberDocId: keepMemberDocId,
      ranges: combinedRanges,
      lastUpdated: new Date().toISOString(),
    });
    const targetRef = keepRef.collection(FirestoreSubcollection.VideoTimeRanges).doc(doc.id);
    ops.push((batch) => batch.set(targetRef, payload));
    ops.push((batch) => batch.delete(doc.ref));
    stats.videoTimeRangesTransferred++;
  }

  // 4. Reassign Gradings (as student, acceptor, or last status actor)
  const [studentGradingsSnap, acceptedGradingsSnap, actorGradingsSnap] = await Promise.all([
    db
      .collection(FirestoreCollection.Gradings)
      .where('studentMemberDocId', '==', removeMemberDocId)
      .get(),
    db
      .collection(FirestoreCollection.Gradings)
      .where('acceptedByMemberDocId', '==', removeMemberDocId)
      .get(),
    db
      .collection(FirestoreCollection.Gradings)
      .where('statusChangedByMemberDocId', '==', removeMemberDocId)
      .get(),
  ]);

  const discoveredGradingIds: string[] = [];
  for (const doc of studentGradingsSnap.docs) {
    discoveredGradingIds.push(doc.id);
    const patch: FirestoreUpdate<Grading> = {
      studentMemberDocId: keepMemberDocId,
      studentMemberId: mergedMember.memberId,
      studentName: mergedMember.name,
      lastUpdated: FieldValue.serverTimestamp(),
    };
    ops.push((batch) => batch.update(doc.ref, patch));
    stats.gradingsTransferred++;
  }
  for (const doc of acceptedGradingsSnap.docs) {
    ops.push((batch) =>
      batch.update(doc.ref, {
        acceptedByMemberDocId: keepMemberDocId,
        lastUpdated: FieldValue.serverTimestamp(),
      }),
    );
  }
  for (const doc of actorGradingsSnap.docs) {
    ops.push((batch) =>
      batch.update(doc.ref, {
        statusChangedByMemberDocId: keepMemberDocId,
        lastUpdated: FieldValue.serverTimestamp(),
      }),
    );
  }
  mergedMember.gradingDocIds = mergeGradingDocIds(
    mergedMember.gradingDocIds,
    discoveredGradingIds,
  );

  // 5. Transfer Member Event Registrations & update source /events/{eventId}/registrations/{regId}
  const [keepRegsSnap, removeRegsSnap] = await Promise.all([
    keepRef.collection(FirestoreSubcollection.Registrations).get(),
    removeRef.collection(FirestoreSubcollection.Registrations).get(),
  ]);
  const keepRegIds = new Set(keepRegsSnap.docs.map((d) => d.id));
  for (const doc of removeRegsSnap.docs) {
    const regData = doc.data() as EventRegistration;
    if (!keepRegIds.has(doc.id)) {
      const updatedReg = sanitizeForFirestore({
        ...regData,
        memberDocId: keepMemberDocId,
        memberId: mergedMember.memberId || regData.memberId,
      });
      const targetRegRef = keepRef.collection(FirestoreSubcollection.Registrations).doc(doc.id);
      ops.push((batch) => batch.set(targetRegRef, updatedReg));
    }
    if (regData.eventDocId) {
      const eventRegRef = db
        .collection(FirestoreCollection.Events)
        .doc(regData.eventDocId)
        .collection(FirestoreSubcollection.Registrations)
        .doc(doc.id);
      ops.push((batch) =>
        batch.set(
          eventRegRef,
          {
            memberDocId: keepMemberDocId,
            memberId: mergedMember.memberId || regData.memberId,
            lastUpdated: FieldValue.serverTimestamp(),
          },
          { merge: true },
        ),
      );
    }
    ops.push((batch) => batch.delete(doc.ref));
    stats.registrationsTransferred++;
  }

  // 6. Transfer Member Orders Subcollection & re-point Global /orders references
  const [
    keepOrdersSnap,
    removeOrdersSnap,
    globalOrdersByMetaSnap,
    globalOrdersByClientRefSnap,
    globalOrdersByAppDocIdSnap,
  ] = await Promise.all([
    keepRef.collection(FirestoreSubcollection.Orders).get(),
    removeRef.collection(FirestoreSubcollection.Orders).get(),
    db
      .collection(FirestoreCollection.Orders)
      .where('metadata.memberDocId', '==', removeMemberDocId)
      .get(),
    db
      .collection(FirestoreCollection.Orders)
      .where('clientReferenceId', '==', removeMemberDocId)
      .get(),
    db
      .collection(FirestoreCollection.Orders)
      .where('ilcAppMemberDocId', '==', removeMemberDocId)
      .get(),
  ]);
  const keepOrderIds = new Set(keepOrdersSnap.docs.map((d) => d.id));
  for (const doc of removeOrdersSnap.docs) {
    if (!keepOrderIds.has(doc.id)) {
      const orderData = doc.data() as Partial<MemberOrder>;
      const payload = sanitizeForFirestore({
        ...orderData,
        memberDocId: keepMemberDocId,
        memberId: mergedMember.memberId || orderData.memberId || '',
      });
      const targetRef = keepRef.collection(FirestoreSubcollection.Orders).doc(doc.id);
      ops.push((batch) => batch.set(targetRef, payload));
    }
    ops.push((batch) => batch.delete(doc.ref));
    stats.ordersTransferred++;
  }

  // Re-point global /orders docs that reference removeMemberDocId without touching
  // `lastUpdated` (which stores the original transaction timestamp for sorting).
  const globalOrderUpdates = new Map<
    string,
    { ref: admin.firestore.DocumentReference; patch: Record<string, unknown> }
  >();
  for (const doc of globalOrdersByMetaSnap.docs) {
    const entry = globalOrderUpdates.get(doc.id) ?? { ref: doc.ref, patch: {} };
    entry.patch['metadata.memberDocId'] = keepMemberDocId;
    if (mergedMember.memberId) {
      entry.patch['metadata.memberId'] = mergedMember.memberId;
    }
    globalOrderUpdates.set(doc.id, entry);
  }
  for (const doc of globalOrdersByClientRefSnap.docs) {
    const entry = globalOrderUpdates.get(doc.id) ?? { ref: doc.ref, patch: {} };
    entry.patch['clientReferenceId'] = keepMemberDocId;
    globalOrderUpdates.set(doc.id, entry);
  }
  for (const doc of globalOrdersByAppDocIdSnap.docs) {
    const entry = globalOrderUpdates.get(doc.id) ?? { ref: doc.ref, patch: {} };
    entry.patch['ilcAppMemberDocId'] = keepMemberDocId;
    globalOrderUpdates.set(doc.id, entry);
  }
  for (const { ref, patch } of globalOrderUpdates.values()) {
    ops.push((batch) => batch.update(ref, patch));
    stats.globalOrdersUpdated++;
  }

  // 7. Transfer Member Uploads Subcollection & Update Catalog Videos referencing removeMemberDocId
  const [
    keepUploadsSnap,
    removeUploadsSnap,
    sourceVideosSnap,
    instructorVideosSnap,
    multiInstructorVideosSnap,
  ] = await Promise.all([
    keepRef.collection(FirestoreSubcollection.Uploads).get(),
    removeRef.collection(FirestoreSubcollection.Uploads).get(),
    db
      .collection(FirestoreCollection.Videos)
      .where('sourceMemberDocId', '==', removeMemberDocId)
      .get(),
    db
      .collection(FirestoreCollection.Videos)
      .where('instructorDocId', '==', removeMemberDocId)
      .get(),
    db
      .collection(FirestoreCollection.Videos)
      .where('instructorDocIds', 'array-contains', removeMemberDocId)
      .get(),
  ]);
  const keepUploadIds = new Set(keepUploadsSnap.docs.map((d) => d.id));
  for (const doc of removeUploadsSnap.docs) {
    if (!keepUploadIds.has(doc.id)) {
      const payload = sanitizeForFirestore({
        ...doc.data(),
        memberDocId: keepMemberDocId,
      });
      const targetRef = keepRef.collection(FirestoreSubcollection.Uploads).doc(doc.id);
      ops.push((batch) => batch.set(targetRef, payload));
    }
    ops.push((batch) => batch.delete(doc.ref));
    stats.uploadsTransferred++;
  }

  const updatedVideoIds = new Set<string>();
  for (const doc of sourceVideosSnap.docs) {
    ops.push((batch) =>
      batch.update(doc.ref, {
        sourceMemberDocId: keepMemberDocId,
        lastUpdated: FieldValue.serverTimestamp(),
      }),
    );
    updatedVideoIds.add(doc.id);
  }
  const instructorVideoDocs = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
  for (const doc of [...instructorVideosSnap.docs, ...multiInstructorVideosSnap.docs]) {
    instructorVideoDocs.set(doc.id, doc);
  }
  for (const doc of instructorVideoDocs.values()) {
    const data = doc.data() as Record<string, unknown>;
    const rewrittenRefs = getVideoInstructors(data).map((ref) =>
      ref.memberDocId === removeMemberDocId
        ? {
            memberDocId: keepMemberDocId,
            instructorId: mergedMember.instructorId || ref.instructorId,
            name: mergedMember.name || ref.name,
          }
        : ref,
    );
    const instructorFields = buildVideoInstructorFields(rewrittenRefs);
    ops.push((batch) =>
      batch.update(doc.ref, {
        ...instructorFields,
        lastUpdated: FieldValue.serverTimestamp(),
      }),
    );
    updatedVideoIds.add(doc.id);
  }
  stats.videosUpdated = updatedVideoIds.size;

  // 8. Transfer Notifications & Push Subscriptions
  const [keepNotifsSnap, removeNotifsSnap, keepPushSnap, removePushSnap] = await Promise.all([
    keepRef.collection(FirestoreSubcollection.Notifications).get(),
    removeRef.collection(FirestoreSubcollection.Notifications).get(),
    keepRef.collection(FirestoreSubcollection.PushSubscriptions).get(),
    removeRef.collection(FirestoreSubcollection.PushSubscriptions).get(),
  ]);
  const keepNotifIds = new Set(keepNotifsSnap.docs.map((d) => d.id));
  for (const doc of removeNotifsSnap.docs) {
    if (!keepNotifIds.has(doc.id)) {
      const targetRef = keepRef.collection(FirestoreSubcollection.Notifications).doc(doc.id);
      ops.push((batch) => batch.set(targetRef, doc.data()));
      stats.notificationsTransferred++;
    }
    ops.push((batch) => batch.delete(doc.ref));
  }
  const keepPushIds = new Set(keepPushSnap.docs.map((d) => d.id));
  for (const doc of removePushSnap.docs) {
    if (!keepPushIds.has(doc.id)) {
      const targetRef = keepRef.collection(FirestoreSubcollection.PushSubscriptions).doc(doc.id);
      ops.push((batch) => batch.set(targetRef, doc.data()));
      stats.pushSubscriptionsTransferred++;
    }
    ops.push((batch) => batch.delete(doc.ref));
  }

  // Clean up any mirrored events subcollection on the removed member
  const removeMemberEventsSnap = await removeRef.collection(FirestoreSubcollection.Events).get();
  for (const doc of removeMemberEventsSnap.docs) {
    ops.push((batch) => batch.delete(doc.ref));
  }

  // 9. Update Schools referencing removeMemberDocId (or replaced instructorId)
  type SchoolUpdateEntry = {
    ref: admin.firestore.DocumentReference;
    patch: FirestoreUpdate<School>;
  };
  const schoolUpdatesMap = new Map<string, SchoolUpdateEntry>();
  const ownedSchoolsSnap = await db
    .collection(FirestoreCollection.Schools)
    .where('ownerMemberDocId', '==', removeMemberDocId)
    .get();
  for (const doc of ownedSchoolsSnap.docs) {
    schoolUpdatesMap.set(doc.id, {
      ref: doc.ref,
      patch: {
        ownerMemberDocId: keepMemberDocId,
        lastUpdated: FieldValue.serverTimestamp(),
      },
    });
  }

  const removeInstId = removeMember.instructorId.trim().toUpperCase();
  const mergedInstId = mergedMember.instructorId.trim().toUpperCase();
  if (removeInstId && mergedInstId && removeInstId !== mergedInstId) {
    const [instOwnedSchoolsSnap, instManagedSchoolsSnap] = await Promise.all([
      db
        .collection(FirestoreCollection.Schools)
        .where('ownerInstructorId', '==', removeInstId)
        .get(),
      db
        .collection(FirestoreCollection.Schools)
        .where('managerInstructorIds', 'array-contains', removeInstId)
        .get(),
    ]);
    for (const doc of instOwnedSchoolsSnap.docs) {
      const entry: SchoolUpdateEntry = schoolUpdatesMap.get(doc.id) ?? {
        ref: doc.ref,
        patch: { lastUpdated: FieldValue.serverTimestamp() },
      };
      entry.patch.ownerInstructorId = mergedInstId;
      schoolUpdatesMap.set(doc.id, entry);
    }
    for (const doc of instManagedSchoolsSnap.docs) {
      const school = doc.data() as School;
      const nextManagers = Array.from(
        new Set(
          (school.managerInstructorIds || []).map((id) =>
            id.trim().toUpperCase() === removeInstId ? mergedInstId : id,
          ),
        ),
      );
      const entry: SchoolUpdateEntry = schoolUpdatesMap.get(doc.id) ?? {
        ref: doc.ref,
        patch: { lastUpdated: FieldValue.serverTimestamp() },
      };
      entry.patch.managerInstructorIds = nextManagers;
      schoolUpdatesMap.set(doc.id, entry);
    }
  }
  for (const { ref, patch } of schoolUpdatesMap.values()) {
    ops.push((batch) => batch.update(ref, patch));
    stats.schoolsUpdated++;
  }

  // 10. Update Events owned or managed by removeMemberDocId
  const [ownedEventsSnap, managedEventsSnap] = await Promise.all([
    db.collection(FirestoreCollection.Events).where('ownerDocId', '==', removeMemberDocId).get(),
    db
      .collection(FirestoreCollection.Events)
      .where('managerDocIds', 'array-contains', removeMemberDocId)
      .get(),
  ]);
  const updatedEventIds = new Set<string>();
  for (const doc of ownedEventsSnap.docs) {
    ops.push((batch) =>
      batch.update(doc.ref, {
        ownerDocId: keepMemberDocId,
        lastUpdated: FieldValue.serverTimestamp(),
      }),
    );
    updatedEventIds.add(doc.id);
  }
  for (const doc of managedEventsSnap.docs) {
    const data = doc.data() as { managerDocIds?: string[] };
    const nextManagers = Array.from(
      new Set(
        (data.managerDocIds || []).map((id) =>
          id === removeMemberDocId ? keepMemberDocId : id,
        ),
      ),
    );
    ops.push((batch) =>
      batch.update(doc.ref, {
        managerDocIds: nextManagers,
        lastUpdated: FieldValue.serverTimestamp(),
      }),
    );
    updatedEventIds.add(doc.id);
  }
  stats.eventsUpdated = updatedEventIds.size;

  // 11. Reassign students if removeMember had a different instructorId than mergedMember
  if (removeInstId && mergedInstId && removeInstId !== mergedInstId) {
    const studentsSnap = await membersCol
      .where('primaryInstructorId', '==', removeInstId)
      .get();
    for (const doc of studentsSnap.docs) {
      if (doc.id === removeMemberDocId) continue;
      ops.push((batch) =>
        batch.update(doc.ref, {
          primaryInstructorId: mergedInstId,
          lastUpdated: FieldValue.serverTimestamp(),
        }),
      );
      stats.studentsReassigned++;
    }
  }

  // Commit all subcollection & cross-collection transfers first
  await commitBatchOps(db, ops);

  // 12. Write the updated kept member document
  const memberUpdatePayload: MemberUpdates = sanitizeForFirestore({
    ...mergedMember,
    lastUpdated: FieldValue.serverTimestamp(),
  });
  delete (memberUpdatePayload as { docId?: string }).docId;
  await keepRef.set(memberUpdatePayload, { merge: true });

  // 13. Ensure every merged email's ACL points to keepMemberDocId BEFORE deleting removeMemberDocId
  // so `onMemberDeleted` never observes an empty `memberDocIds` array and deletes an ACL entry.
  if (mergedMember.emails.length > 0) {
    const aclOps: BatchOp[] = mergedMember.emails.map((email) => (batch) => {
      const aclRef = db.collection(FirestoreCollection.Acl).doc(email);
      batch.set(
        aclRef,
        {
          memberDocIds: FieldValue.arrayUnion(keepMemberDocId),
        },
        { merge: true },
      );
    });
    await commitBatchOps(db, aclOps);
  }

  // 14. Record admin tombstone for audit attribution, then delete the removed member document
  const tombstoneRef = db
    .collection(FirestoreCollection.System)
    .doc(FirestoreSubcollection.Deletions)
    .collection(FirestoreCollection.Members)
    .doc(removeMemberDocId);
  await tombstoneRef.set(
    {
      docId: removeMemberDocId,
      collection: FirestoreCollection.Members,
      deletedAt: FieldValue.serverTimestamp(),
      deletedBy: adminEmail || 'unknown',
      deletedByName: adminMember.name || '',
      deletedByUid: adminUid,
      triggerKind: DeletionTriggerKind.DirectUser,
      mergedIntoMemberDocId: keepMemberDocId,
    },
    { merge: true },
  );

  await removeRef.delete();

  logger.info('Merged member records', {
    adminEmail,
    keepMemberDocId,
    removeMemberDocId,
    stats,
  });

  return {
    success: true,
    keptMemberDocId: keepMemberDocId,
    removedMemberDocId: removeMemberDocId,
    mergedMember: {
      ...mergedMember,
      lastUpdated: new Date().toISOString(),
    },
    stats,
  };
}

export const mergeMembers = onCall<MergeMembersRequest, Promise<MergeMembersResponse>>(
  { cors: allowedOrigins },
  (request) => mergeMembersHandler(request),
);
