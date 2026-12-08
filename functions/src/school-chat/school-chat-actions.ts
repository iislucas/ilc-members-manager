/* school-chat-actions.ts
 *
 * Server-validated Callable Cloud Functions and injectable core handlers for
 * 3-level School Chat:
 *   Level 1: Channel (`/schools/{schoolDocId}/chat_channels/{channelId}`)
 *   Level 2: Thread  (`.../chat_channels/{channelId}/threads/{threadId}`)
 *   Level 3: Message (`.../threads/{threadId}/messages/{messageId}`)
 *
 * Includes reply-to references & partial quote excerpts (`replyTo`),
 * multi-emoji transactional reactions, retrospective editing, moderation
 * soft-deletion, per-channel notification subscriptions, and live per-thread
 * In-App + Web Push notifications clearly labelled with School & Channel.
 */

import { onCall, HttpsError, CallableRequest } from 'firebase-functions/v2/https';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { allowedOrigins, verifiedAuthEmail } from '../common';
import { FirestoreCollection, FirestoreSubcollection } from '../data-model/collections';
import { Member } from '../data-model/members';
import {
  MemberNotification,
  NotificationAudience,
  NotificationKind,
  NotificationSchoolChatData,
} from '../data-model/notifications';
import { School, firestoreDocToSchool } from '../data-model/schools';
import { ACL } from '../data-model/system';
import {
  CreateSchoolChatThreadRequest,
  CreateSchoolChatThreadResponse,
  DEFAULT_SCHOOL_CHAT_CHANNELS,
  DELETED_VAULT_DOC_ID,
  DELETED_VAULT_SUBCOLLECTION,
  DeleteSchoolChatMessageRequest,
  DeleteSchoolChatMessageResponse,
  EditSchoolChatMessageRequest,
  EditSchoolChatMessageResponse,
  EnsureSchoolStudentDmRequest,
  EnsureSchoolStudentDmResponse,
  MarkSchoolChatReadRequest,
  MarkSchoolChatReadResponse,
  RestoreSchoolChatMessageRequest,
  RestoreSchoolChatMessageResponse,
  SaveSchoolChatChannelRequest,
  SaveSchoolChatChannelResponse,
  SchoolChatAttachment,
  SchoolChatAuthorRole,
  SchoolChatChannel,
  SchoolChatChannelKind,
  SchoolChatDeletedSnapshot,
  SchoolChatMemberState,
  SchoolChatMessage,
  SchoolChatPostingPolicy,
  SchoolChatReplyRef,
  SchoolChatThread,
  SendSchoolChatMessageRequest,
  SendSchoolChatMessageResponse,
  SetSchoolChatEnabledRequest,
  SetSchoolChatEnabledResponse,
  ToggleSchoolChatReactionRequest,
  ToggleSchoolChatReactionResponse,
  UpdateSchoolChatSubscriptionRequest,
  UpdateSchoolChatSubscriptionResponse,
  UpdateSchoolChatThreadTitleRequest,
  UpdateSchoolChatThreadTitleResponse,
  buildDirectDmChannelId,
  buildSchoolChatNotificationDocId,
  buildThreadReadKey,
  computePurgeAfterIso,
  deriveThreadTitleFromBody,
  firestoreDocToSchoolChatChannel,
  firestoreDocToSchoolChatMemberState,
  firestoreDocToSchoolChatMessage,
  firestoreDocToSchoolChatThread,
  formatSchoolChatNotificationMarkdown,
  formatSchoolChatPushTitle,
  isChannelSubscribed,
  makeChatPreview,
  slugifyChannelName,
  toggleReactionInMap,
} from '../data-model/school-chat';
import { createMemberNotification } from '../notifications';
import { sendWebPushForNotification } from '../send-push';

const vapidPrivateKey = defineSecret('VAPID_PRIVATE_KEY');

const MAX_BODY_LEN = 8000;
const MAX_THREAD_TITLE_LEN = 120;
const MAX_CHANNEL_DESC_LEN = 300;
const MAX_QUOTED_TEXT_LEN = 400;
const MAX_ATTACHMENTS = 6;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_DISTINCT_EMOJIS_PER_MESSAGE = 24;
const MAX_EMOJI_LEN = 16;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

export interface SchoolChatCallerContext {
  email: string;
  isAdmin: boolean;
  isSchoolManager: boolean;
  isStudentInSchool: boolean;
  memberDocIds: string[];
  activeMemberDocId: string;
  displayName: string;
  authorRole: SchoolChatAuthorRole;
}

export interface LoadedSchoolContext {
  school: School;
  schoolRef: admin.firestore.DocumentReference;
  caller: SchoolChatCallerContext;
}

function requireNonEmptyString(val: unknown, fieldName: string): string {
  if (typeof val !== 'string' || !val.trim()) {
    throw new HttpsError('invalid-argument', `${fieldName} is required.`);
  }
  return val.trim();
}

function sanitizeChatAttachments(
  raw: SchoolChatAttachment[] | undefined,
  schoolDocId: string,
  channelId: string,
): SchoolChatAttachment[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  if (raw.length > MAX_ATTACHMENTS) {
    throw new HttpsError('invalid-argument', `At most ${MAX_ATTACHMENTS} images may be attached.`);
  }
  const expectedPrefix = `schools/${schoolDocId}/chat/${channelId}/`;
  const clean: SchoolChatAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const fileName = typeof item.fileName === 'string' ? item.fileName.trim().slice(0, 180) : '';
    const contentType = typeof item.contentType === 'string' ? item.contentType.trim().toLowerCase() : '';
    const sizeBytes = typeof item.sizeBytes === 'number' ? item.sizeBytes : 0;
    const storagePath = typeof item.storagePath === 'string' ? item.storagePath.trim() : '';

    if (!id || !fileName || !storagePath) {
      throw new HttpsError('invalid-argument', 'Attachment is missing required metadata.');
    }
    if (!storagePath.startsWith(expectedPrefix) || storagePath.includes('..')) {
      throw new HttpsError('invalid-argument', 'Attachment storage path is invalid for this channel.');
    }
    if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
      throw new HttpsError('invalid-argument', 'Only JPEG, PNG, WebP, and GIF images are allowed.');
    }
    if (sizeBytes <= 0 || sizeBytes > MAX_ATTACHMENT_BYTES) {
      throw new HttpsError('invalid-argument', 'Image attachment exceeds the 10 MB size limit.');
    }
    clean.push({ id, fileName, contentType, sizeBytes, storagePath });
  }
  return clean;
}

async function loadSchoolAndCaller(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  rawSchoolDocId: string,
  preferredMemberDocId?: string,
): Promise<LoadedSchoolContext> {
  const email = verifiedAuthEmail({ auth });
  if (!email) {
    throw new HttpsError(
      'unauthenticated',
      'You must be signed in with a verified email to use School Chat.',
    );
  }

  const schoolDocId = requireNonEmptyString(rawSchoolDocId, 'schoolDocId');
  const schoolRef = db.collection(FirestoreCollection.Schools).doc(schoolDocId);
  const [schoolSnap, aclSnap] = await Promise.all([
    schoolRef.get(),
    db.collection(FirestoreCollection.Acl).doc(email).get(),
  ]);

  if (!schoolSnap.exists) {
    throw new HttpsError('not-found', 'School not found.');
  }
  const school = firestoreDocToSchool(schoolSnap);
  const acl = (aclSnap.exists ? aclSnap.data() : {}) as Partial<ACL>;
  const isAdmin = acl.isAdmin === true;
  const memberDocIds = Array.isArray(acl.memberDocIds)
    ? acl.memberDocIds.filter((id) => typeof id === 'string' && id.trim().length > 0)
    : [];
  const aclSchoolDocIds = Array.isArray(acl.schoolDocIds) ? acl.schoolDocIds : [];
  const aclInstructorIds = new Set(
    (Array.isArray(acl.instructorIds) ? acl.instructorIds : [])
      .map((id) => String(id || '').trim().toUpperCase())
      .filter(Boolean),
  );

  const schoolManagerInstIds = new Set(
    [school.ownerInstructorId, ...(school.managerInstructorIds || [])]
      .map((id) => String(id || '').trim().toUpperCase())
      .filter(Boolean),
  );

  const isSchoolManager =
    aclSchoolDocIds.includes(schoolDocId) ||
    (Boolean(school.ownerMemberDocId) && memberDocIds.includes(school.ownerMemberDocId)) ||
    Array.from(aclInstructorIds).some((id) => schoolManagerInstIds.has(id));

  let isStudentInSchool = false;
  let matchingStudentMemberDocId: string | undefined;

  if (memberDocIds.length > 0) {
    const memberChecks = await Promise.all(
      memberDocIds.map(async (mId) => {
        const [mirrorSnap, memberSnap] = await Promise.all([
          schoolRef.collection(FirestoreSubcollection.Members).doc(mId).get(),
          db.collection(FirestoreCollection.Members).doc(mId).get(),
        ]);
        const memberData = memberSnap.exists ? (memberSnap.data() as Partial<Member>) : undefined;
        const matchesPrimary =
          Boolean(memberData?.primarySchoolDocId && memberData.primarySchoolDocId === schoolDocId) ||
          Boolean(memberData?.primarySchoolId && school.schoolId && memberData.primarySchoolId === school.schoolId);
        return {
          memberDocId: mId,
          inSchool: mirrorSnap.exists || matchesPrimary,
          isManagerProfile:
            mId === school.ownerMemberDocId ||
            Boolean(
              memberData?.instructorId &&
                schoolManagerInstIds.has(String(memberData.instructorId).trim().toUpperCase()),
            ),
          name: (memberData?.name || '').trim(),
        };
      }),
    );

    const preferred = preferredMemberDocId?.trim();
    const preferredMatch = preferred
      ? memberChecks.find((c) => c.memberDocId === preferred)
      : undefined;
    const schoolStudentMatch = memberChecks.find((c) => c.inSchool);
    const schoolManagerMatch = memberChecks.find((c) => c.isManagerProfile);

    if (preferredMatch?.inSchool) {
      isStudentInSchool = true;
      matchingStudentMemberDocId = preferredMatch.memberDocId;
    } else if (schoolStudentMatch) {
      isStudentInSchool = true;
      matchingStudentMemberDocId = schoolStudentMatch.memberDocId;
    }

    const activeMemberDocId =
      (preferred && memberDocIds.includes(preferred) ? preferred : undefined) ||
      (isSchoolManager ? schoolManagerMatch?.memberDocId : undefined) ||
      matchingStudentMemberDocId ||
      memberDocIds[0];
    const activeProfile = memberChecks.find((c) => c.memberDocId === activeMemberDocId);
    const displayName = activeProfile?.name || email;
    const authorRole = isSchoolManager
      ? SchoolChatAuthorRole.Manager
      : isAdmin
        ? SchoolChatAuthorRole.Admin
        : SchoolChatAuthorRole.Student;

    return {
      school,
      schoolRef,
      caller: {
        email,
        isAdmin,
        isSchoolManager,
        isStudentInSchool,
        memberDocIds,
        activeMemberDocId,
        displayName,
        authorRole,
      },
    };
  }

  const authorRole = isSchoolManager
    ? SchoolChatAuthorRole.Manager
    : isAdmin
      ? SchoolChatAuthorRole.Admin
      : SchoolChatAuthorRole.Student;

  return {
    school,
    schoolRef,
    caller: {
      email,
      isAdmin,
      isSchoolManager,
      isStudentInSchool: false,
      memberDocIds: [],
      activeMemberDocId: email,
      displayName: email,
      authorRole,
    },
  };
}

function assertCanAccessChannel(
  caller: SchoolChatCallerContext,
  channel: SchoolChatChannel,
): void {
  if (caller.isAdmin) return;
  if (channel.kind === SchoolChatChannelKind.Channel) {
    if (!caller.isSchoolManager && !caller.isStudentInSchool) {
      throw new HttpsError('permission-denied', 'You must belong to this school to access its chat.');
    }
    return;
  }
  if (channel.kind === SchoolChatChannelKind.StudentDm) {
    if (Array.isArray(channel.participantMemberDocIds) && channel.participantMemberDocIds.length > 0) {
      const isParticipant = channel.participantMemberDocIds.some(
        (id) => caller.memberDocIds.includes(id) || caller.activeMemberDocId === id,
      );
      if (isParticipant) return;
      throw new HttpsError('permission-denied', 'You do not have access to this direct message.');
    }
    // Legacy fallback for pre-1:1 DM docs without participantMemberDocIds
    if (
      caller.isSchoolManager ||
      (channel.studentMemberDocId && caller.memberDocIds.includes(channel.studentMemberDocId))
    ) {
      return;
    }
    throw new HttpsError('permission-denied', 'You do not have access to this direct message.');
  }
  throw new HttpsError('permission-denied', 'You do not have access to this channel.');
}

function assertCanPostInChannel(
  caller: SchoolChatCallerContext,
  channel: SchoolChatChannel,
): void {
  assertCanAccessChannel(caller, channel);
  if (channel.archived) {
    throw new HttpsError('failed-precondition', 'This channel has been archived.');
  }
  if (
    channel.kind === SchoolChatChannelKind.Channel &&
    channel.postingPolicy === SchoolChatPostingPolicy.ManagersOnly &&
    !caller.isSchoolManager &&
    !caller.isAdmin
  ) {
    throw new HttpsError(
      'permission-denied',
      'Only school instructors and managers can post in this channel.',
    );
  }
}

async function collectSchoolManagerMemberDocIds(
  db: admin.firestore.Firestore,
  school: School,
): Promise<Set<string>> {
  const managerDocIds = new Set<string>();
  if (school.ownerMemberDocId?.trim()) {
    managerDocIds.add(school.ownerMemberDocId.trim());
  }

  const instIds = Array.from(
    new Set(
      [school.ownerInstructorId, ...(school.managerInstructorIds || [])]
        .map((id) => String(id || '').trim())
        .filter(Boolean),
    ),
  );

  const [aclSnap, ...instSnaps] = await Promise.all([
    db.collection(FirestoreCollection.Acl).where('schoolDocIds', 'array-contains', school.docId).get(),
    ...instIds.map((instId) =>
      db.collection(FirestoreCollection.Members).where('instructorId', '==', instId).limit(5).get(),
    ),
  ]);

  for (const doc of aclSnap.docs) {
    const acl = doc.data() as Partial<ACL>;
    const firstMemberId = acl.memberDocIds?.[0];
    if (firstMemberId) {
      managerDocIds.add(firstMemberId);
    }
  }

  for (const snap of instSnaps) {
    for (const d of snap.docs) {
      managerDocIds.add(d.id);
    }
  }

  return managerDocIds;
}

async function dismissThreadNotification(
  db: admin.firestore.Firestore,
  memberDocId: string,
  schoolDocId: string,
  channelId: string,
  threadId?: string,
): Promise<void> {
  if (!memberDocId || memberDocId.includes('@')) return;
  const notifDocId = buildSchoolChatNotificationDocId(schoolDocId, channelId, threadId);
  const notifRef = db
    .collection(FirestoreCollection.Members)
    .doc(memberDocId)
    .collection(FirestoreSubcollection.Notifications)
    .doc(notifDocId);
  const snap = await notifRef.get();
  if (snap.exists && snap.data()?.dismissed !== true) {
    await notifRef.update({ dismissed: true });
  }
}

async function dispatchSchoolChatNotifications(params: {
  db: admin.firestore.Firestore;
  school: School;
  schoolRef: admin.firestore.DocumentReference;
  channel: SchoolChatChannel;
  threadId: string;
  threadTitle: string;
  messageId: string;
  preview: string;
  now: string;
  caller: Pick<SchoolChatCallerContext, 'memberDocIds' | 'activeMemberDocId' | 'displayName'>;
  pushVapidPrivateKey: string;
}): Promise<number> {
  const {
    db,
    school,
    schoolRef,
    channel,
    threadId,
    threadTitle,
    messageId,
    preview,
    now,
    caller,
    pushVapidPrivateKey,
  } = params;

  let notifiedCount = 0;
  try {
    const recipientDocIds = new Set<string>();
    const isSharedChannel = channel.kind === SchoolChatChannelKind.Channel;
    const hasExplicitDmParticipants =
      channel.kind === SchoolChatChannelKind.StudentDm &&
      Array.isArray(channel.participantMemberDocIds) &&
      channel.participantMemberDocIds.length > 0;

    // Fetch manager IDs, school students (shared channels only), and member subscription states in parallel
    const [managerDocIds, studentsSnap, statesSnap] = await Promise.all([
      hasExplicitDmParticipants
        ? Promise.resolve(new Set<string>())
        : collectSchoolManagerMemberDocIds(db, school),
      isSharedChannel
        ? schoolRef.collection(FirestoreSubcollection.Members).get()
        : Promise.resolve(null),
      schoolRef.collection(FirestoreSubcollection.ChatMemberStates).get(),
    ]);

    if (isSharedChannel) {
      if (studentsSnap) {
        for (const doc of studentsSnap.docs) {
          recipientDocIds.add(doc.id);
        }
      }
      for (const mId of managerDocIds) {
        recipientDocIds.add(mId);
      }
    } else if (channel.kind === SchoolChatChannelKind.StudentDm) {
      if (hasExplicitDmParticipants) {
        for (const pId of channel.participantMemberDocIds!) {
          if (pId) recipientDocIds.add(pId);
        }
      } else {
        for (const mId of managerDocIds) {
          recipientDocIds.add(mId);
        }
        if (channel.studentMemberDocId) {
          recipientDocIds.add(channel.studentMemberDocId);
        }
      }
    }

    for (const selfId of caller.memberDocIds) {
      recipientDocIds.delete(selfId);
    }
    recipientDocIds.delete(caller.activeMemberDocId);

    if (recipientDocIds.size === 0) return 0;

    const stateByMember = new Map<string, SchoolChatMemberState>();
    for (const doc of statesSnap.docs) {
      stateByMember.set(doc.id, firestoreDocToSchoolChatMemberState(doc));
    }

    const notifDocId = buildSchoolChatNotificationDocId(school.docId, channel.docId, threadId);
    const deepLinkUrl = `/chat/${encodeURIComponent(school.docId)}/${encodeURIComponent(channel.docId)}/${encodeURIComponent(threadId)}`;

    await Promise.allSettled(
      Array.from(recipientDocIds).map(async (recipientMemberDocId) => {
        const state = stateByMember.get(recipientMemberDocId);
        if (!isChannelSubscribed(channel, state)) {
          return;
        }

        const isRecipientStudent =
          channel.kind === SchoolChatChannelKind.StudentDm &&
          channel.studentMemberDocId === recipientMemberDocId;

        const notifRef = db
          .collection(FirestoreCollection.Members)
          .doc(recipientMemberDocId)
          .collection(FirestoreSubcollection.Notifications)
          .doc(notifDocId);
        const existingNotifSnap = await notifRef.get();
        let unreadCount = 1;
        if (existingNotifSnap.exists) {
          const existingNotif = existingNotifSnap.data() as Partial<MemberNotification>;
          if (existingNotif.dismissed !== true) {
            const prevData = existingNotif.data as Partial<NotificationSchoolChatData> | undefined;
            unreadCount = (typeof prevData?.unreadCount === 'number' ? prevData.unreadCount : 1) + 1;
          }
        }

        const markdown = formatSchoolChatNotificationMarkdown({
          schoolDocId: school.docId,
          schoolName: school.schoolName,
          channelId: channel.docId,
          channelName: channel.name,
          channelKind: channel.kind,
          threadId,
          threadTitle,
          authorName: caller.displayName,
          preview,
          unreadCount,
          isRecipientStudent,
        });

        const notifPayload: Omit<MemberNotification, 'docId'> & { docId: string } = {
          docId: notifDocId,
          kind: NotificationKind.SchoolChatMessage,
          markdown,
          createdAt: now,
          dismissed: false,
          audience: NotificationAudience.You,
          data: {
            schoolDocId: school.docId,
            schoolId: school.schoolId,
            schoolName: school.schoolName,
            channelId: channel.docId,
            channelName: channel.name,
            channelKind: channel.kind,
            threadId,
            threadTitle,
            lastMessageId: messageId,
            lastAuthorName: caller.displayName,
            unreadCount,
          },
        };

        await createMemberNotification(db, recipientMemberDocId, notifPayload);
        notifiedCount++;

        if (pushVapidPrivateKey) {
          const pushTitle = formatSchoolChatPushTitle({
            schoolName: school.schoolName,
            channelName: channel.name,
            channelKind: channel.kind,
            authorName: caller.displayName,
            isRecipientStudent,
          });
          const topicPrefix = threadTitle ? `[${threadTitle}] ` : '';
          const pushBody = preview
            ? `${topicPrefix}${caller.displayName}: ${preview}`
            : `${topicPrefix}${caller.displayName} sent a message`;
          await sendWebPushForNotification(
            db,
            recipientMemberDocId,
            notifDocId,
            notifPayload,
            pushVapidPrivateKey,
            {
              title: pushTitle,
              body: pushBody,
              tag: `school_chat_${school.docId}_${channel.docId}_${threadId}`,
              url: deepLinkUrl,
            },
          );
        }
      }),
    );
  } catch (err) {
    logger.error('Failed dispatching school chat notifications', {
      schoolDocId: school.docId,
      channelId: channel.docId,
      threadId,
      messageId,
      err,
    });
  }

  return notifiedCount;
}

// ---------------------------------------------------------------------------
// 1. Toggle School Chat Opt-In + Seed Default Channels
// ---------------------------------------------------------------------------

export async function setSchoolChatEnabledCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: SetSchoolChatEnabledRequest,
): Promise<SetSchoolChatEnabledResponse> {
  const { school, schoolRef, caller } = await loadSchoolAndCaller(db, auth, req.schoolDocId);
  if (!caller.isAdmin && !caller.isSchoolManager) {
    throw new HttpsError(
      'permission-denied',
      'Only school owners, managers, or HQ admins can enable or disable School Chat.',
    );
  }
  const enabled = req.enabled === true;
  await schoolRef.update({
    chatEnabled: enabled,
    lastUpdated: FieldValue.serverTimestamp(),
  });

  const seededChannelIds: string[] = [];
  if (enabled) {
    const channelsCol = schoolRef.collection(FirestoreSubcollection.ChatChannels);
    const existingSnap = await channelsCol
      .where('kind', '==', SchoolChatChannelKind.Channel)
      .limit(1)
      .get();
    if (existingSnap.empty) {
      const now = new Date().toISOString();
      const batch = db.batch();
      for (const preset of DEFAULT_SCHOOL_CHAT_CHANNELS) {
        const ref = channelsCol.doc(preset.id);
        const channelDoc: Omit<SchoolChatChannel, 'docId'> = {
          schoolDocId: school.docId,
          schoolId: school.schoolId,
          schoolName: school.schoolName,
          kind: SchoolChatChannelKind.Channel,
          name: preset.name,
          description: preset.description,
          postingPolicy: preset.postingPolicy,
          defaultSubscribed: preset.defaultSubscribed,
          sortOrder: preset.sortOrder,
          archived: false,
          threadCount: 0,
          messageCount: 0,
          createdAt: now,
          createdByMemberDocId: caller.activeMemberDocId,
          lastUpdated: FieldValue.serverTimestamp(),
        };
        batch.set(ref, channelDoc);
        seededChannelIds.push(preset.id);
      }
      await batch.commit();
    }
  }

  return {
    success: true,
    schoolDocId: school.docId,
    chatEnabled: enabled,
    seededChannelIds,
  };
}

// ---------------------------------------------------------------------------
// 2. Create or Update a Shared School Channel
// ---------------------------------------------------------------------------

export async function saveSchoolChatChannelCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: SaveSchoolChatChannelRequest,
): Promise<SaveSchoolChatChannelResponse> {
  const { school, schoolRef, caller } = await loadSchoolAndCaller(db, auth, req.schoolDocId);
  if (!caller.isAdmin && !caller.isSchoolManager) {
    throw new HttpsError(
      'permission-denied',
      'Only school owners, managers, or HQ admins can manage chat channels.',
    );
  }
  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }

  const normalizedName = slugifyChannelName(req.name);
  if (!normalizedName) {
    throw new HttpsError('invalid-argument', 'Channel name must contain letters or numbers.');
  }
  const description = (req.description || '').trim().slice(0, MAX_CHANNEL_DESC_LEN);
  const postingPolicy =
    req.postingPolicy === SchoolChatPostingPolicy.ManagersOnly
      ? SchoolChatPostingPolicy.ManagersOnly
      : SchoolChatPostingPolicy.Everyone;
  const defaultSubscribed = req.defaultSubscribed !== false;
  const archived = req.archived === true;

  const channelsCol = schoolRef.collection(FirestoreSubcollection.ChatChannels);
  const now = new Date().toISOString();

  if (req.channelId?.trim()) {
    const channelRef = channelsCol.doc(req.channelId.trim());
    const snap = await channelRef.get();
    if (!snap.exists) {
      throw new HttpsError('not-found', 'Channel not found.');
    }
    const existing = firestoreDocToSchoolChatChannel(snap);
    if (existing.kind !== SchoolChatChannelKind.Channel) {
      throw new HttpsError('invalid-argument', 'Direct message spaces cannot be edited as channels.');
    }

    await channelRef.update({
      name: normalizedName,
      description,
      postingPolicy,
      defaultSubscribed,
      archived,
      schoolName: school.schoolName,
      lastUpdated: FieldValue.serverTimestamp(),
    });
    const updatedSnap = await channelRef.get();
    return {
      success: true,
      channel: firestoreDocToSchoolChatChannel(updatedSnap),
    };
  }

  const existingChannelsSnap = await channelsCol
    .where('kind', '==', SchoolChatChannelKind.Channel)
    .get();
  const existingNames = new Set(
    existingChannelsSnap.docs.map((d) => String(d.data()?.name || '').toLowerCase()),
  );
  if (existingNames.has(normalizedName)) {
    throw new HttpsError('already-exists', `A channel named #${normalizedName} already exists.`);
  }

  let candidateRef = channelsCol.doc(normalizedName);
  const candidateSnap = await candidateRef.get();
  if (candidateSnap.exists) {
    candidateRef = channelsCol.doc();
  }

  const maxOrder = existingChannelsSnap.docs.reduce((max, d) => {
    const o = typeof d.data()?.sortOrder === 'number' ? d.data().sortOrder : 0;
    return Math.max(max, o);
  }, -1);

  const channelDoc: Omit<SchoolChatChannel, 'docId'> = {
    schoolDocId: school.docId,
    schoolId: school.schoolId,
    schoolName: school.schoolName,
    kind: SchoolChatChannelKind.Channel,
    name: normalizedName,
    description,
    postingPolicy,
    defaultSubscribed,
    sortOrder: maxOrder + 1,
    archived,
    threadCount: 0,
    messageCount: 0,
    createdAt: now,
    createdByMemberDocId: caller.activeMemberDocId,
    lastUpdated: FieldValue.serverTimestamp(),
  };
  await candidateRef.set(channelDoc);

  return {
    success: true,
    channel: { ...channelDoc, docId: candidateRef.id },
  };
}

// ---------------------------------------------------------------------------
// 3. Get or Create Private 1:1 DM Channel (Student <-> Instructor/Manager or Instructor <-> Instructor)
// ---------------------------------------------------------------------------

export async function ensureSchoolStudentDmCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: EnsureSchoolStudentDmRequest,
): Promise<EnsureSchoolStudentDmResponse> {
  const { school, schoolRef, caller } = await loadSchoolAndCaller(
    db,
    auth,
    req.schoolDocId,
    req.memberDocId || req.studentMemberDocId,
  );
  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }

  const managerDocIds = await collectSchoolManagerMemberDocIds(db, school);
  const reqStudentId = (req.studentMemberDocId || '').trim();
  const reqInstructorId = (req.instructorMemberDocId || '').trim();

  let instructorDocId = reqInstructorId;
  let otherMemberDocId = reqStudentId;

  if (!caller.isSchoolManager && !caller.isAdmin) {
    // Student initiating a 1:1 DM with a specific school instructor/manager
    if (!caller.isStudentInSchool) {
      throw new HttpsError('permission-denied', 'You must belong to this school to message its instructors.');
    }
    if (otherMemberDocId && !caller.memberDocIds.includes(otherMemberDocId)) {
      throw new HttpsError('permission-denied', 'You can only start direct messages from your own profile.');
    }
    otherMemberDocId = otherMemberDocId || caller.activeMemberDocId;

    if (!instructorDocId) {
      const availableInstructors = Array.from(managerDocIds).filter(
        (id) => id && !caller.memberDocIds.includes(id),
      );
      if (availableInstructors.length === 1) {
        instructorDocId = availableInstructors[0];
      } else if (availableInstructors.length === 0) {
        throw new HttpsError('failed-precondition', 'This school has no instructors configured for direct messages.');
      } else {
        throw new HttpsError('invalid-argument', 'Please select an instructor or manager to message.');
      }
    } else if (!managerDocIds.has(instructorDocId)) {
      throw new HttpsError(
        'permission-denied',
        'Direct messages can only be started with an instructor or manager of this school.',
      );
    }
  } else {
    // School manager/instructor or HQ admin initiating a 1:1 DM
    if (reqStudentId && reqInstructorId) {
      otherMemberDocId = reqStudentId;
      instructorDocId = reqInstructorId;
    } else if (reqStudentId) {
      otherMemberDocId = reqStudentId;
      instructorDocId = caller.activeMemberDocId;
    } else if (reqInstructorId) {
      // Instructor/manager messaging another instructor/manager of the school
      if (!managerDocIds.has(reqInstructorId)) {
        throw new HttpsError(
          'permission-denied',
          'Selected recipient is not an instructor or manager of this school.',
        );
      }
      otherMemberDocId = caller.activeMemberDocId;
      instructorDocId = reqInstructorId;
    } else {
      throw new HttpsError(
        'invalid-argument',
        'Please specify a student or instructor to message.',
      );
    }
  }

  if (!otherMemberDocId || !instructorDocId || otherMemberDocId === instructorDocId) {
    throw new HttpsError('invalid-argument', 'Cannot start a direct message with yourself.');
  }

  const [otherSnap, instructorSnap] = await Promise.all([
    db.collection(FirestoreCollection.Members).doc(otherMemberDocId).get(),
    db.collection(FirestoreCollection.Members).doc(instructorDocId).get(),
  ]);
  if (!otherSnap.exists) {
    throw new HttpsError('not-found', 'Member profile not found.');
  }
  if (!instructorSnap.exists) {
    throw new HttpsError('not-found', 'Instructor profile not found.');
  }
  const otherMember = otherSnap.data() as Partial<Member>;
  const instructorMember = instructorSnap.data() as Partial<Member>;
  const otherName = (otherMember.name || '').trim() || otherMemberDocId;
  const instructorName = (instructorMember.name || '').trim() || instructorDocId;

  const participantMemberDocIds = [otherMemberDocId, instructorDocId].sort();
  const dmChannelId = buildDirectDmChannelId(otherMemberDocId, instructorDocId);
  const channelRef = schoolRef.collection(FirestoreSubcollection.ChatChannels).doc(dmChannelId);
  const existingSnap = await channelRef.get();
  if (existingSnap.exists) {
    return {
      success: true,
      channel: firestoreDocToSchoolChatChannel(existingSnap),
    };
  }

  const now = new Date().toISOString();
  const channelDoc: Omit<SchoolChatChannel, 'docId'> = {
    schoolDocId: school.docId,
    schoolId: school.schoolId,
    schoolName: school.schoolName,
    kind: SchoolChatChannelKind.StudentDm,
    name: `${otherName} & ${instructorName}`,
    description: `Private direct message between ${otherName} and ${instructorName}.`,
    postingPolicy: SchoolChatPostingPolicy.Everyone,
    defaultSubscribed: true,
    sortOrder: 1000,
    archived: false,
    participantMemberDocIds,
    participantNames: {
      [otherMemberDocId]: otherName,
      [instructorDocId]: instructorName,
    },
    instructorMemberDocId: instructorDocId,
    instructorName,
    studentMemberDocId: otherMemberDocId,
    studentMemberName: otherName,
    studentMemberId: otherMember.memberId || '',
    threadCount: 0,
    messageCount: 0,
    createdAt: now,
    createdByMemberDocId: caller.activeMemberDocId,
    lastUpdated: FieldValue.serverTimestamp(),
  };

  await channelRef.set(channelDoc);
  return {
    success: true,
    channel: { ...channelDoc, docId: dmChannelId },
  };
}

// ---------------------------------------------------------------------------
// 4. Create a New Thread / Topic (with its Opening Message)
// ---------------------------------------------------------------------------

export async function createSchoolChatThreadCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: CreateSchoolChatThreadRequest,
  pushVapidPrivateKey = '',
  dispatchNotificationsInline = true,
): Promise<CreateSchoolChatThreadResponse> {
  const schoolDocId = requireNonEmptyString(req.schoolDocId, 'schoolDocId');
  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const schoolRefDirect = db.collection(FirestoreCollection.Schools).doc(schoolDocId);
  const channelRefDirect = schoolRefDirect.collection(FirestoreSubcollection.ChatChannels).doc(channelId);

  const clientMessageId =
    typeof req.clientMessageId === 'string' && req.clientMessageId.trim()
      ? req.clientMessageId.trim().slice(0, 128)
      : undefined;

  const [{ school, schoolRef, caller }, channelSnap, dupThreadSnap] = await Promise.all([
    loadSchoolAndCaller(db, auth, schoolDocId, req.memberDocId),
    channelRefDirect.get(),
    clientMessageId
      ? channelRefDirect
          .collection(FirestoreSubcollection.Threads)
          .where('openingClientMessageId', '==', clientMessageId)
          .limit(1)
          .get()
      : Promise.resolve(null),
  ]);

  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }

  const channelRef = schoolRef.collection(FirestoreSubcollection.ChatChannels).doc(channelId);
  if (!channelSnap.exists) {
    throw new HttpsError('not-found', 'Chat channel not found.');
  }
  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  assertCanPostInChannel(caller, channel);

  // Idempotent retry protection for offline/flaky connectivity when creating a topic or first DM
  if (dupThreadSnap && !dupThreadSnap.empty) {
    const existingThread = firestoreDocToSchoolChatThread(dupThreadSnap.docs[0]);
    return {
      success: true,
      thread: existingThread,
      messageId: existingThread.lastMessageId || '',
      notifiedCount: 0,
    };
  }

  const bodyText = (req.bodyText || '').trim();
  const attachments = sanitizeChatAttachments(req.attachments, school.docId, channelId);
  if (!bodyText && attachments.length === 0) {
    throw new HttpsError('invalid-argument', 'Opening message must include text or at least one image.');
  }
  if (bodyText.length > MAX_BODY_LEN) {
    throw new HttpsError('invalid-argument', `Message must be ${MAX_BODY_LEN} characters or fewer.`);
  }

  const rawTitle = (req.title || '').trim().slice(0, MAX_THREAD_TITLE_LEN);
  const title = rawTitle || deriveThreadTitleFromBody(bodyText, attachments.length);
  const preview = makeChatPreview(bodyText, attachments.length);
  const now = new Date().toISOString();

  const threadsCol = channelRef.collection(FirestoreSubcollection.Threads);
  const threadRef = threadsCol.doc();
  const msgRef = threadRef.collection(FirestoreSubcollection.Messages).doc();

  const threadDoc: Omit<SchoolChatThread, 'docId'> = {
    schoolDocId: school.docId,
    channelId,
    title,
    ...(clientMessageId ? { openingClientMessageId: clientMessageId } : {}),
    starterMemberDocId: caller.activeMemberDocId,
    starterName: caller.displayName,
    starterRole: caller.authorRole,
    firstMessagePreview: preview,
    lastMessageId: msgRef.id,
    lastMessageAt: now,
    lastMessagePreview: preview,
    lastMessageAuthorName: caller.displayName,
    lastMessageAuthorMemberDocId: caller.activeMemberDocId,
    messageCount: 1,
    archived: false,
    createdAt: now,
    lastUpdated: FieldValue.serverTimestamp(),
  };

  const messageDoc: Omit<SchoolChatMessage, 'docId'> = {
    schoolDocId: school.docId,
    channelId,
    threadId: threadRef.id,
    ...(clientMessageId ? { clientMessageId } : {}),
    authorMemberDocId: caller.activeMemberDocId,
    authorName: caller.displayName,
    authorRole: caller.authorRole,
    bodyText,
    attachments,
    reactions: {},
    createdAt: now,
    serverUpdatedAt: FieldValue.serverTimestamp(),
  };

  const batch = db.batch();
  batch.set(threadRef, threadDoc);
  batch.set(msgRef, messageDoc);
  batch.update(channelRef, {
    schoolName: school.schoolName,
    threadCount: FieldValue.increment(1),
    lastThreadId: threadRef.id,
    lastThreadTitle: title,
    lastMessageId: msgRef.id,
    lastMessageAt: now,
    lastMessagePreview: preview,
    lastMessageAuthorName: caller.displayName,
    lastMessageAuthorMemberDocId: caller.activeMemberDocId,
    messageCount: FieldValue.increment(1),
    lastUpdated: FieldValue.serverTimestamp(),
  });

  if (caller.activeMemberDocId && !caller.activeMemberDocId.includes('@')) {
    const senderStateRef = schoolRef
      .collection(FirestoreSubcollection.ChatMemberStates)
      .doc(caller.activeMemberDocId);
    batch.set(
      senderStateRef,
      {
        memberDocId: caller.activeMemberDocId,
        schoolDocId: school.docId,
        lastReadAtByThread: { [buildThreadReadKey(channelId, threadRef.id)]: now },
        lastReadAtByChannel: { [channelId]: now },
        updatedAt: now,
      },
      { merge: true },
    );
  }
  await batch.commit();

  const notifiedCount = dispatchNotificationsInline
    ? await dispatchSchoolChatNotifications({
        db,
        school,
        schoolRef,
        channel,
        threadId: threadRef.id,
        threadTitle: title,
        messageId: msgRef.id,
        preview,
        now,
        caller,
        pushVapidPrivateKey,
      })
    : 0;

  return {
    success: true,
    thread: { ...threadDoc, docId: threadRef.id },
    messageId: msgRef.id,
    notifiedCount,
  };
}

// ---------------------------------------------------------------------------
// 5. Rename Thread / Topic Title
// ---------------------------------------------------------------------------

export async function updateSchoolChatThreadTitleCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: UpdateSchoolChatThreadTitleRequest,
): Promise<UpdateSchoolChatThreadTitleResponse> {
  const { school, schoolRef, caller } = await loadSchoolAndCaller(db, auth, req.schoolDocId);
  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }

  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const threadId = requireNonEmptyString(req.threadId, 'threadId');
  const nextTitle = requireNonEmptyString(req.title, 'title').slice(0, MAX_THREAD_TITLE_LEN);

  const channelRef = schoolRef.collection(FirestoreSubcollection.ChatChannels).doc(channelId);
  const threadRef = channelRef.collection(FirestoreSubcollection.Threads).doc(threadId);
  const [channelSnap, threadSnap] = await Promise.all([channelRef.get(), threadRef.get()]);
  if (!channelSnap.exists) {
    throw new HttpsError('not-found', 'Chat channel not found.');
  }
  if (!threadSnap.exists) {
    throw new HttpsError('not-found', 'Thread not found.');
  }

  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  assertCanAccessChannel(caller, channel);
  const thread = firestoreDocToSchoolChatThread(threadSnap);

  const isStarter =
    caller.memberDocIds.includes(thread.starterMemberDocId) ||
    caller.activeMemberDocId === thread.starterMemberDocId;
  if (!isStarter && !caller.isSchoolManager && !caller.isAdmin) {
    throw new HttpsError(
      'permission-denied',
      'Only the topic starter or a school manager can rename this topic.',
    );
  }

  const batch = db.batch();
  batch.update(threadRef, {
    title: nextTitle,
    lastUpdated: FieldValue.serverTimestamp(),
  });
  if (channel.lastThreadId === threadId) {
    batch.update(channelRef, {
      lastThreadTitle: nextTitle,
      lastUpdated: FieldValue.serverTimestamp(),
    });
  }
  await batch.commit();

  return { success: true, threadId, title: nextTitle };
}

// ---------------------------------------------------------------------------
// 6. Send Message in a Thread (with Optional Reply-To / Quote Reference)
// ---------------------------------------------------------------------------

export async function sendSchoolChatMessageCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: SendSchoolChatMessageRequest,
  pushVapidPrivateKey = '',
  dispatchNotificationsInline = true,
): Promise<SendSchoolChatMessageResponse> {
  const schoolDocId = requireNonEmptyString(req.schoolDocId, 'schoolDocId');
  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const threadId = requireNonEmptyString(req.threadId, 'threadId');
  const schoolRefDirect = db.collection(FirestoreCollection.Schools).doc(schoolDocId);
  const channelRefDirect = schoolRefDirect
    .collection(FirestoreSubcollection.ChatChannels)
    .doc(channelId);
  const threadRefDirect = channelRefDirect
    .collection(FirestoreSubcollection.Threads)
    .doc(threadId);
  const messagesColDirect = threadRefDirect.collection(FirestoreSubcollection.Messages);

  const clientMessageId =
    typeof req.clientMessageId === 'string' && req.clientMessageId.trim()
      ? req.clientMessageId.trim().slice(0, 128)
      : undefined;
  const replyTargetMsgId = req.replyTo?.messageId?.trim() || '';

  // Execute auth/school lookup, channel/thread docs, duplicate check, and reply target in ONE parallel round-trip
  const [{ school, schoolRef, caller }, channelSnap, threadSnap, dupSnap, replyTargetSnap] =
    await Promise.all([
      loadSchoolAndCaller(db, auth, schoolDocId, req.memberDocId),
      channelRefDirect.get(),
      threadRefDirect.get(),
      clientMessageId
        ? messagesColDirect.where('clientMessageId', '==', clientMessageId).limit(1).get()
        : Promise.resolve(null),
      replyTargetMsgId ? messagesColDirect.doc(replyTargetMsgId).get() : Promise.resolve(null),
    ]);

  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }
  if (!channelSnap.exists) {
    throw new HttpsError('not-found', 'Chat channel not found.');
  }
  if (!threadSnap.exists) {
    throw new HttpsError('not-found', 'Thread not found.');
  }

  const channelRef = schoolRef.collection(FirestoreSubcollection.ChatChannels).doc(channelId);
  const threadRef = channelRef.collection(FirestoreSubcollection.Threads).doc(threadId);
  const messagesCol = threadRef.collection(FirestoreSubcollection.Messages);

  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  assertCanPostInChannel(caller, channel);
  const thread = firestoreDocToSchoolChatThread(threadSnap);
  if (thread.archived) {
    throw new HttpsError('failed-precondition', 'This thread has been archived.');
  }

  const bodyText = (req.bodyText || '').trim();
  const attachments = sanitizeChatAttachments(req.attachments, school.docId, channelId);
  if (!bodyText && attachments.length === 0) {
    throw new HttpsError('invalid-argument', 'Message must include text or at least one image.');
  }
  if (bodyText.length > MAX_BODY_LEN) {
    throw new HttpsError('invalid-argument', `Message must be ${MAX_BODY_LEN} characters or fewer.`);
  }

  if (dupSnap && !dupSnap.empty) {
    const existingMsg = firestoreDocToSchoolChatMessage(dupSnap.docs[0]);
    return {
      success: true,
      messageId: existingMsg.docId,
      createdAt: existingMsg.createdAt,
      notifiedCount: 0,
    };
  }

  // Validate and resolve optional replyTo reference against the target message in this thread
  let resolvedReplyTo: SchoolChatReplyRef | undefined;
  if (replyTargetMsgId) {
    if (!replyTargetSnap || !replyTargetSnap.exists) {
      throw new HttpsError('not-found', 'Referenced message to reply to was not found in this thread.');
    }
    const targetMsg = firestoreDocToSchoolChatMessage(replyTargetSnap);
    const quotedText =
      typeof req.replyTo?.quotedText === 'string' && req.replyTo.quotedText.trim()
        ? req.replyTo.quotedText.trim().slice(0, MAX_QUOTED_TEXT_LEN)
        : undefined;
    resolvedReplyTo = {
      messageId: targetMsg.docId,
      authorName: targetMsg.authorName,
      snippet: targetMsg.deleted
        ? 'Message deleted'
        : makeChatPreview(targetMsg.bodyText, targetMsg.attachments.length, 120),
      ...(quotedText ? { quotedText } : {}),
    };
  }

  const now = new Date().toISOString();
  const msgRef = messagesCol.doc();
  const preview = makeChatPreview(bodyText, attachments.length);

  const messageDoc: Omit<SchoolChatMessage, 'docId'> = {
    schoolDocId: school.docId,
    channelId,
    threadId,
    ...(clientMessageId ? { clientMessageId } : {}),
    authorMemberDocId: caller.activeMemberDocId,
    authorName: caller.displayName,
    authorRole: caller.authorRole,
    bodyText,
    attachments,
    ...(resolvedReplyTo ? { replyTo: resolvedReplyTo } : {}),
    reactions: {},
    createdAt: now,
    serverUpdatedAt: FieldValue.serverTimestamp(),
  };

  const batch = db.batch();
  batch.set(msgRef, messageDoc);
  batch.update(threadRef, {
    lastMessageId: msgRef.id,
    lastMessageAt: now,
    lastMessagePreview: preview,
    lastMessageAuthorName: caller.displayName,
    lastMessageAuthorMemberDocId: caller.activeMemberDocId,
    messageCount: FieldValue.increment(1),
    lastUpdated: FieldValue.serverTimestamp(),
  });
  batch.update(channelRef, {
    schoolName: school.schoolName,
    lastThreadId: threadId,
    lastThreadTitle: thread.title,
    lastMessageId: msgRef.id,
    lastMessageAt: now,
    lastMessagePreview: preview,
    lastMessageAuthorName: caller.displayName,
    lastMessageAuthorMemberDocId: caller.activeMemberDocId,
    messageCount: FieldValue.increment(1),
    lastUpdated: FieldValue.serverTimestamp(),
  });

  if (caller.activeMemberDocId && !caller.activeMemberDocId.includes('@')) {
    const senderStateRef = schoolRef
      .collection(FirestoreSubcollection.ChatMemberStates)
      .doc(caller.activeMemberDocId);
    batch.set(
      senderStateRef,
      {
        memberDocId: caller.activeMemberDocId,
        schoolDocId: school.docId,
        lastReadAtByThread: { [buildThreadReadKey(channelId, threadId)]: now },
        lastReadAtByChannel: { [channelId]: now },
        updatedAt: now,
      },
      { merge: true },
    );
  }
  await batch.commit();

  const notifiedCount = dispatchNotificationsInline
    ? await dispatchSchoolChatNotifications({
        db,
        school,
        schoolRef,
        channel,
        threadId,
        threadTitle: thread.title,
        messageId: msgRef.id,
        preview,
        now,
        caller,
        pushVapidPrivateKey,
      })
    : 0;

  return {
    success: true,
    messageId: msgRef.id,
    createdAt: now,
    notifiedCount,
  };
}

// ---------------------------------------------------------------------------
// 7. Retrospective Message Edit (Author Only)
// ---------------------------------------------------------------------------

export async function editSchoolChatMessageCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: EditSchoolChatMessageRequest,
): Promise<EditSchoolChatMessageResponse> {
  const schoolDocId = requireNonEmptyString(req.schoolDocId, 'schoolDocId');
  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const threadId = requireNonEmptyString(req.threadId, 'threadId');
  const messageId = requireNonEmptyString(req.messageId, 'messageId');
  const nextBody = (req.bodyText || '').trim();
  if (!nextBody) {
    throw new HttpsError('invalid-argument', 'Edited message cannot be empty.');
  }
  if (nextBody.length > MAX_BODY_LEN) {
    throw new HttpsError('invalid-argument', `Message must be ${MAX_BODY_LEN} characters or fewer.`);
  }

  const schoolRefDirect = db.collection(FirestoreCollection.Schools).doc(schoolDocId);
  const channelRef = schoolRefDirect.collection(FirestoreSubcollection.ChatChannels).doc(channelId);
  const threadRef = channelRef.collection(FirestoreSubcollection.Threads).doc(threadId);
  const msgRef = threadRef.collection(FirestoreSubcollection.Messages).doc(messageId);

  const [{ school, caller }, channelSnap, threadSnap, msgSnap] = await Promise.all([
    loadSchoolAndCaller(db, auth, schoolDocId),
    channelRef.get(),
    threadRef.get(),
    msgRef.get(),
  ]);
  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }
  if (!channelSnap.exists) throw new HttpsError('not-found', 'Chat channel not found.');
  if (!threadSnap.exists) throw new HttpsError('not-found', 'Thread not found.');
  if (!msgSnap.exists) throw new HttpsError('not-found', 'Message not found.');

  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  assertCanAccessChannel(caller, channel);
  const thread = firestoreDocToSchoolChatThread(threadSnap);

  const msg = firestoreDocToSchoolChatMessage(msgSnap);
  if (msg.deleted) {
    throw new HttpsError('failed-precondition', 'Deleted messages cannot be edited.');
  }
  const isAuthor =
    caller.memberDocIds.includes(msg.authorMemberDocId) ||
    caller.activeMemberDocId === msg.authorMemberDocId;
  if (!isAuthor) {
    throw new HttpsError('permission-denied', 'You can only edit your own messages.');
  }

  const editedAt = new Date().toISOString();
  const nextPreview = makeChatPreview(nextBody, msg.attachments.length);
  const batch = db.batch();
  batch.update(msgRef, {
    bodyText: nextBody,
    editedAt,
    serverUpdatedAt: FieldValue.serverTimestamp(),
  });
  if (thread.lastMessageId === messageId) {
    batch.update(threadRef, {
      lastMessagePreview: nextPreview,
      lastUpdated: FieldValue.serverTimestamp(),
    });
  }
  if (channel.lastMessageId === messageId) {
    batch.update(channelRef, {
      lastMessagePreview: nextPreview,
      lastUpdated: FieldValue.serverTimestamp(),
    });
  }
  await batch.commit();

  return { success: true, messageId, editedAt };
}

// ---------------------------------------------------------------------------
// 8. Soft-Delete Message with 30-Day Vault Tombstone & Undelete (Restore)
// ---------------------------------------------------------------------------

/**
 * Finds the most recent non-deleted message in a thread (excluding `excludeMessageId`)
 * so deleting the latest message never leaks its text or "Message deleted" to other users
 * in the thread/channel sidebar previews.
 */
async function findLatestVisibleMessagePreview(
  threadRef: admin.firestore.DocumentReference,
  excludeMessageId: string,
): Promise<{ messageId: string; preview: string; authorName: string; authorMemberDocId: string } | null> {
  const messagesCol = threadRef.collection(FirestoreSubcollection.Messages);
  // Query recent messages (fall back gracefully if mock Firestore does not implement orderBy)
  const snap =
    typeof (messagesCol as unknown as { orderBy?: unknown }).orderBy === 'function'
      ? await messagesCol.orderBy('createdAt', 'desc').limit(20).get()
      : await messagesCol.get();
  const visible = snap.docs
    .map((d) => firestoreDocToSchoolChatMessage(d))
    .filter((m) => m.docId !== excludeMessageId && !m.deleted)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  const latest = visible[0];
  if (!latest) return null;
  return {
    messageId: latest.docId,
    preview: makeChatPreview(latest.bodyText, latest.attachments.length),
    authorName: latest.authorName,
    authorMemberDocId: latest.authorMemberDocId,
  };
}

export async function deleteSchoolChatMessageCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: DeleteSchoolChatMessageRequest,
): Promise<DeleteSchoolChatMessageResponse> {
  const schoolDocId = requireNonEmptyString(req.schoolDocId, 'schoolDocId');
  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const threadId = requireNonEmptyString(req.threadId, 'threadId');
  const messageId = requireNonEmptyString(req.messageId, 'messageId');

  const schoolRefDirect = db.collection(FirestoreCollection.Schools).doc(schoolDocId);
  const channelRef = schoolRefDirect.collection(FirestoreSubcollection.ChatChannels).doc(channelId);
  const threadRef = channelRef.collection(FirestoreSubcollection.Threads).doc(threadId);
  const msgRef = threadRef.collection(FirestoreSubcollection.Messages).doc(messageId);

  const [{ school, caller }, channelSnap, threadSnap, msgSnap] = await Promise.all([
    loadSchoolAndCaller(db, auth, schoolDocId),
    channelRef.get(),
    threadRef.get(),
    msgRef.get(),
  ]);
  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }
  if (!channelSnap.exists) throw new HttpsError('not-found', 'Chat channel not found.');
  if (!threadSnap.exists) throw new HttpsError('not-found', 'Thread not found.');
  if (!msgSnap.exists) throw new HttpsError('not-found', 'Message not found.');

  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  assertCanAccessChannel(caller, channel);
  const thread = firestoreDocToSchoolChatThread(threadSnap);

  const msg = firestoreDocToSchoolChatMessage(msgSnap);
  const isAuthor =
    caller.memberDocIds.includes(msg.authorMemberDocId) ||
    caller.activeMemberDocId === msg.authorMemberDocId;
  if (!isAuthor && !caller.isSchoolManager && !caller.isAdmin) {
    throw new HttpsError(
      'permission-denied',
      'Only the message author or a school manager can delete this message.',
    );
  }

  const deletedAt = new Date().toISOString();
  const purgeAfterAt = computePurgeAfterIso(deletedAt);

  if (msg.deleted) {
    return {
      success: true,
      messageId,
      deletedAt: msg.deletedAt || deletedAt,
      purgeAfterAt: msg.purgeAfterAt || purgeAfterAt,
    };
  }

  // Save private 30-day recovery & admin-audit snapshot under `deleted_vault/snapshot`
  // while clearing the public message document's body/attachments/reactions so other
  // users never receive deleted content over the wire.
  const vaultRef = msgRef.collection(DELETED_VAULT_SUBCOLLECTION).doc(DELETED_VAULT_DOC_ID);
  const vaultSnapshot: SchoolChatDeletedSnapshot = {
    authorMemberDocId: msg.authorMemberDocId,
    bodyText: msg.bodyText,
    attachments: msg.attachments,
    ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
    reactions: msg.reactions,
    deletedAt,
    deletedByMemberDocId: caller.activeMemberDocId,
    deletedByName: caller.displayName,
    deletedByRole: caller.authorRole,
    purgeAfterAt,
  };

  const needsPreviewRefresh = thread.lastMessageId === messageId || channel.lastMessageId === messageId;
  const fallbackLatest = needsPreviewRefresh
    ? await findLatestVisibleMessagePreview(threadRef, messageId)
    : null;

  const batch = db.batch();
  batch.set(vaultRef, vaultSnapshot);
  batch.update(msgRef, {
    deleted: true,
    bodyText: '',
    attachments: [],
    reactions: {},
    deletedAt,
    deletedByMemberDocId: caller.activeMemberDocId,
    deletedByName: caller.displayName,
    deletedByRole: caller.authorRole,
    purgeAfterAt,
    serverUpdatedAt: FieldValue.serverTimestamp(),
  });
  if (thread.lastMessageId === messageId) {
    batch.update(threadRef, {
      lastMessagePreview: fallbackLatest?.preview ?? '',
      lastUpdated: FieldValue.serverTimestamp(),
    });
  }
  if (channel.lastMessageId === messageId) {
    batch.update(channelRef, {
      lastMessagePreview: fallbackLatest?.preview ?? '',
      lastUpdated: FieldValue.serverTimestamp(),
    });
  }
  await batch.commit();

  return { success: true, messageId, deletedAt, purgeAfterAt };
}

export async function restoreSchoolChatMessageCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: RestoreSchoolChatMessageRequest,
): Promise<RestoreSchoolChatMessageResponse> {
  const schoolDocId = requireNonEmptyString(req.schoolDocId, 'schoolDocId');
  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const threadId = requireNonEmptyString(req.threadId, 'threadId');
  const messageId = requireNonEmptyString(req.messageId, 'messageId');

  const schoolRefDirect = db.collection(FirestoreCollection.Schools).doc(schoolDocId);
  const channelRef = schoolRefDirect.collection(FirestoreSubcollection.ChatChannels).doc(channelId);
  const threadRef = channelRef.collection(FirestoreSubcollection.Threads).doc(threadId);
  const msgRef = threadRef.collection(FirestoreSubcollection.Messages).doc(messageId);
  const vaultRef = msgRef.collection(DELETED_VAULT_SUBCOLLECTION).doc(DELETED_VAULT_DOC_ID);

  const [{ school, caller }, channelSnap, threadSnap, msgSnap, vaultSnap] = await Promise.all([
    loadSchoolAndCaller(db, auth, schoolDocId),
    channelRef.get(),
    threadRef.get(),
    msgRef.get(),
    vaultRef.get(),
  ]);
  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }
  if (!channelSnap.exists) throw new HttpsError('not-found', 'Chat channel not found.');
  if (!threadSnap.exists) throw new HttpsError('not-found', 'Thread not found.');
  if (!msgSnap.exists) throw new HttpsError('not-found', 'Message not found.');

  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  assertCanAccessChannel(caller, channel);
  const thread = firestoreDocToSchoolChatThread(threadSnap);
  const msg = firestoreDocToSchoolChatMessage(msgSnap);

  if (!msg.deleted) {
    return { success: true, messageId, restoredAt: new Date().toISOString() };
  }

  const now = new Date().toISOString();
  if (msg.purgeAfterAt && msg.purgeAfterAt <= now) {
    throw new HttpsError(
      'failed-precondition',
      'This deleted message has passed the 30-day recovery window and can no longer be restored.',
    );
  }

  const isAuthor =
    caller.memberDocIds.includes(msg.authorMemberDocId) ||
    caller.activeMemberDocId === msg.authorMemberDocId;
  const deletedByAuthor =
    !msg.deletedByMemberDocId ||
    caller.memberDocIds.includes(msg.deletedByMemberDocId) ||
    caller.activeMemberDocId === msg.deletedByMemberDocId;

  if (!caller.isAdmin && !caller.isSchoolManager && !(isAuthor && deletedByAuthor)) {
    throw new HttpsError(
      'permission-denied',
      isAuthor
        ? 'Messages removed by a school manager or admin can only be restored by a manager or admin.'
        : 'Only the message author or a school manager can restore this message.',
    );
  }

  if (!vaultSnap.exists) {
    throw new HttpsError(
      'failed-precondition',
      'Deleted message content is no longer available to restore.',
    );
  }

  const snapshot = vaultSnap.data() as Partial<SchoolChatDeletedSnapshot>;
  const restoredBody = typeof snapshot.bodyText === 'string' ? snapshot.bodyText : '';
  const restoredAttachments = Array.isArray(snapshot.attachments) ? snapshot.attachments : [];
  const restoredReactions =
    snapshot.reactions && typeof snapshot.reactions === 'object' ? snapshot.reactions : {};
  const restoredPreview = makeChatPreview(restoredBody, restoredAttachments.length);

  const batch = db.batch();
  batch.update(msgRef, {
    deleted: false,
    bodyText: restoredBody,
    attachments: restoredAttachments,
    reactions: restoredReactions,
    ...(snapshot.replyTo ? { replyTo: snapshot.replyTo } : {}),
    deletedAt: FieldValue.delete(),
    deletedByMemberDocId: FieldValue.delete(),
    deletedByName: FieldValue.delete(),
    deletedByRole: FieldValue.delete(),
    purgeAfterAt: FieldValue.delete(),
    serverUpdatedAt: FieldValue.serverTimestamp(),
  });
  batch.delete(vaultRef);

  if (thread.lastMessageId === messageId) {
    batch.update(threadRef, {
      lastMessagePreview: restoredPreview,
      lastUpdated: FieldValue.serverTimestamp(),
    });
  }
  if (channel.lastMessageId === messageId) {
    batch.update(channelRef, {
      lastMessagePreview: restoredPreview,
      lastUpdated: FieldValue.serverTimestamp(),
    });
  }
  await batch.commit();

  return { success: true, messageId, restoredAt: now };
}

// ---------------------------------------------------------------------------
// 9. Toggle Multi-Emoji Reaction (Transactional)
// ---------------------------------------------------------------------------

export async function toggleSchoolChatReactionCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: ToggleSchoolChatReactionRequest,
): Promise<ToggleSchoolChatReactionResponse> {
  const schoolDocId = requireNonEmptyString(req.schoolDocId, 'schoolDocId');
  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const threadId = requireNonEmptyString(req.threadId, 'threadId');
  const messageId = requireNonEmptyString(req.messageId, 'messageId');
  const emoji = requireNonEmptyString(req.emoji, 'emoji');
  if (emoji.length > MAX_EMOJI_LEN) {
    throw new HttpsError('invalid-argument', 'Invalid emoji reaction.');
  }

  const schoolRefDirect = db.collection(FirestoreCollection.Schools).doc(schoolDocId);
  const channelRef = schoolRefDirect.collection(FirestoreSubcollection.ChatChannels).doc(channelId);

  const [{ school, caller }, channelSnap] = await Promise.all([
    loadSchoolAndCaller(db, auth, schoolDocId, req.memberDocId),
    channelRef.get(),
  ]);
  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }
  if (!channelSnap.exists) {
    throw new HttpsError('not-found', 'Chat channel not found.');
  }
  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  assertCanAccessChannel(caller, channel);

  const msgRef = channelRef
    .collection(FirestoreSubcollection.Threads)
    .doc(threadId)
    .collection(FirestoreSubcollection.Messages)
    .doc(messageId);

  const result = await db.runTransaction(async (tx) => {
    const msgSnap = await tx.get(msgRef);
    if (!msgSnap.exists) {
      throw new HttpsError('not-found', 'Message not found.');
    }
    const msg = firestoreDocToSchoolChatMessage(msgSnap);
    if (msg.deleted) {
      throw new HttpsError('failed-precondition', 'Cannot react to a deleted message.');
    }
    const existingKeys = Object.keys(msg.reactions || {});
    if (!existingKeys.includes(emoji) && existingKeys.length >= MAX_DISTINCT_EMOJIS_PER_MESSAGE) {
      throw new HttpsError(
        'resource-exhausted',
        `A message can have at most ${MAX_DISTINCT_EMOJIS_PER_MESSAGE} distinct reactions.`,
      );
    }

    const toggled = toggleReactionInMap(msg.reactions, emoji, {
      memberDocId: caller.activeMemberDocId,
      name: caller.displayName,
    });
    tx.update(msgRef, {
      reactions: toggled.reactions,
      serverUpdatedAt: FieldValue.serverTimestamp(),
    });
    return toggled;
  });

  return {
    success: true,
    messageId,
    emoji,
    added: result.added,
    reactions: result.reactions,
  };
}

// ---------------------------------------------------------------------------
// 10. Update Per-Channel Notification Subscription
// ---------------------------------------------------------------------------

export async function updateSchoolChatSubscriptionCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: UpdateSchoolChatSubscriptionRequest,
): Promise<UpdateSchoolChatSubscriptionResponse> {
  const schoolDocId = requireNonEmptyString(req.schoolDocId, 'schoolDocId');
  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const schoolRefDirect = db.collection(FirestoreCollection.Schools).doc(schoolDocId);
  const channelRef = schoolRefDirect.collection(FirestoreSubcollection.ChatChannels).doc(channelId);

  const [{ school, schoolRef, caller }, channelSnap] = await Promise.all([
    loadSchoolAndCaller(db, auth, schoolDocId, req.memberDocId),
    channelRef.get(),
  ]);
  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }
  if (!channelSnap.exists) {
    throw new HttpsError('not-found', 'Chat channel not found.');
  }
  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  assertCanAccessChannel(caller, channel);

  const subscribed = req.subscribed === true;
  const now = new Date().toISOString();
  const stateRef = schoolRef
    .collection(FirestoreSubcollection.ChatMemberStates)
    .doc(caller.activeMemberDocId);
  await stateRef.set(
    {
      memberDocId: caller.activeMemberDocId,
      schoolDocId: school.docId,
      channelSubscriptions: { [channelId]: subscribed },
      updatedAt: now,
    },
    { merge: true },
  );

  return { success: true, channelId, subscribed };
}

// ---------------------------------------------------------------------------
// 11. Mark Thread Read & Dismiss Live Notification
// ---------------------------------------------------------------------------

export async function markSchoolChatReadCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: MarkSchoolChatReadRequest,
): Promise<MarkSchoolChatReadResponse> {
  const schoolDocId = requireNonEmptyString(req.schoolDocId, 'schoolDocId');
  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const threadId = requireNonEmptyString(req.threadId, 'threadId');
  const schoolRefDirect = db.collection(FirestoreCollection.Schools).doc(schoolDocId);
  const channelRef = schoolRefDirect.collection(FirestoreSubcollection.ChatChannels).doc(channelId);

  const [{ school, schoolRef, caller }, channelSnap] = await Promise.all([
    loadSchoolAndCaller(db, auth, schoolDocId, req.memberDocId),
    channelRef.get(),
  ]);
  if (!channelSnap.exists) {
    throw new HttpsError('not-found', 'Chat channel not found.');
  }
  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  assertCanAccessChannel(caller, channel);

  const now = new Date().toISOString();
  const stateRef = schoolRef
    .collection(FirestoreSubcollection.ChatMemberStates)
    .doc(caller.activeMemberDocId);
  await Promise.all([
    stateRef.set(
      {
        memberDocId: caller.activeMemberDocId,
        schoolDocId: school.docId,
        lastReadAtByThread: { [buildThreadReadKey(channelId, threadId)]: now },
        updatedAt: now,
      },
      { merge: true },
    ),
    dismissThreadNotification(db, caller.activeMemberDocId, school.docId, channelId, threadId),
  ]);

  return { success: true, channelId, threadId, lastReadAt: now };
}

// ---------------------------------------------------------------------------
// 12. Background Notification Dispatch & 30-Day Tombstone Permanent Purge
// ---------------------------------------------------------------------------

export async function onSchoolChatMessageCreatedCore(
  db: admin.firestore.Firestore,
  params: {
    schoolDocId: string;
    channelId: string;
    threadId: string;
    messageId: string;
    messageData: Partial<SchoolChatMessage>;
  },
  pushVapidPrivateKey = '',
): Promise<number> {
  const { schoolDocId, channelId, threadId, messageId, messageData } = params;
  if (!schoolDocId || !channelId || !threadId || !messageId || messageData.deleted) {
    return 0;
  }

  const schoolRef = db.collection(FirestoreCollection.Schools).doc(schoolDocId);
  const channelRef = schoolRef.collection(FirestoreSubcollection.ChatChannels).doc(channelId);
  const threadRef = channelRef.collection(FirestoreSubcollection.Threads).doc(threadId);
  const [schoolSnap, channelSnap, threadSnap] = await Promise.all([
    schoolRef.get(),
    channelRef.get(),
    threadRef.get(),
  ]);
  if (!schoolSnap.exists || !channelSnap.exists || !threadSnap.exists) {
    return 0;
  }

  const school = firestoreDocToSchool(schoolSnap);
  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  const thread = firestoreDocToSchoolChatThread(threadSnap);
  const authorMemberDocId = (messageData.authorMemberDocId || '').trim();
  const authorName = (messageData.authorName || '').trim() || 'Member';
  const bodyText = typeof messageData.bodyText === 'string' ? messageData.bodyText : '';
  const attachmentsCount = Array.isArray(messageData.attachments) ? messageData.attachments.length : 0;
  const preview = makeChatPreview(bodyText, attachmentsCount);
  const now = messageData.createdAt || new Date().toISOString();

  return dispatchSchoolChatNotifications({
    db,
    school,
    schoolRef,
    channel,
    threadId,
    threadTitle: thread.title,
    messageId,
    preview,
    now,
    caller: {
      activeMemberDocId: authorMemberDocId,
      memberDocIds: authorMemberDocId ? [authorMemberDocId] : [],
      displayName: authorName,
    },
    pushVapidPrivateKey,
  });
}

export async function purgeExpiredDeletedSchoolChatMessagesCore(
  db: admin.firestore.Firestore,
  nowIso = new Date().toISOString(),
  deleteStorageFile?: (storagePath: string) => Promise<void>,
): Promise<{ purgedMessages: number; deletedFiles: number }> {
  let purgedMessages = 0;
  let deletedFiles = 0;
  const batchLimit = 200;

  while (true) {
    const expiredSnap = await db
      .collectionGroup(FirestoreSubcollection.Messages)
      .where('deleted', '==', true)
      .where('purgeAfterAt', '<=', nowIso)
      .limit(batchLimit)
      .get();

    if (expiredSnap.empty) break;

    const batch = db.batch();
    for (const msgDoc of expiredSnap.docs) {
      const vaultRef = msgDoc.ref
        .collection(DELETED_VAULT_SUBCOLLECTION)
        .doc(DELETED_VAULT_DOC_ID);
      const vaultSnap = await vaultRef.get();
      if (vaultSnap.exists) {
        const snapshot = vaultSnap.data() as Partial<SchoolChatDeletedSnapshot>;
        const attachments = Array.isArray(snapshot.attachments) ? snapshot.attachments : [];
        if (deleteStorageFile) {
          for (const att of attachments) {
            if (att?.storagePath) {
              try {
                await deleteStorageFile(att.storagePath);
                deletedFiles++;
              } catch (err) {
                logger.warn('Failed deleting expired chat attachment from storage', {
                  storagePath: att.storagePath,
                  err,
                });
              }
            }
          }
        }
        batch.delete(vaultRef);
      }
      batch.delete(msgDoc.ref);
      purgedMessages++;
    }
    await batch.commit();

    if (expiredSnap.size < batchLimit) break;
  }

  return { purgedMessages, deletedFiles };
}

// ---------------------------------------------------------------------------
// Cloud Function Exports
// ---------------------------------------------------------------------------

export const setSchoolChatEnabled = onCall<SetSchoolChatEnabledRequest>(
  { cors: allowedOrigins },
  async (request) => setSchoolChatEnabledCore(admin.firestore(), request.auth, request.data),
);

export const saveSchoolChatChannel = onCall<SaveSchoolChatChannelRequest>(
  { cors: allowedOrigins },
  async (request) => saveSchoolChatChannelCore(admin.firestore(), request.auth, request.data),
);

export const ensureSchoolStudentDm = onCall<EnsureSchoolStudentDmRequest>(
  { cors: allowedOrigins },
  async (request) => ensureSchoolStudentDmCore(admin.firestore(), request.auth, request.data),
);

export const createSchoolChatThread = onCall<CreateSchoolChatThreadRequest>(
  { cors: allowedOrigins },
  async (request) =>
    createSchoolChatThreadCore(
      admin.firestore(),
      request.auth,
      request.data,
      '',
      false, // Notifications & Web Push run asynchronously in onSchoolChatMessageCreated
    ),
);

export const updateSchoolChatThreadTitle = onCall<UpdateSchoolChatThreadTitleRequest>(
  { cors: allowedOrigins },
  async (request) =>
    updateSchoolChatThreadTitleCore(admin.firestore(), request.auth, request.data),
);

export const sendSchoolChatMessage = onCall<SendSchoolChatMessageRequest>(
  { cors: allowedOrigins },
  async (request) =>
    sendSchoolChatMessageCore(
      admin.firestore(),
      request.auth,
      request.data,
      '',
      false, // Notifications & Web Push run asynchronously in onSchoolChatMessageCreated
    ),
);

export const editSchoolChatMessage = onCall<EditSchoolChatMessageRequest>(
  { cors: allowedOrigins },
  async (request) => editSchoolChatMessageCore(admin.firestore(), request.auth, request.data),
);

export const deleteSchoolChatMessage = onCall<DeleteSchoolChatMessageRequest>(
  { cors: allowedOrigins },
  async (request) => deleteSchoolChatMessageCore(admin.firestore(), request.auth, request.data),
);

export const restoreSchoolChatMessage = onCall<RestoreSchoolChatMessageRequest>(
  { cors: allowedOrigins },
  async (request) => restoreSchoolChatMessageCore(admin.firestore(), request.auth, request.data),
);

export const toggleSchoolChatReaction = onCall<ToggleSchoolChatReactionRequest>(
  { cors: allowedOrigins },
  async (request) => toggleSchoolChatReactionCore(admin.firestore(), request.auth, request.data),
);

export const updateSchoolChatSubscription = onCall<UpdateSchoolChatSubscriptionRequest>(
  { cors: allowedOrigins },
  async (request) =>
    updateSchoolChatSubscriptionCore(admin.firestore(), request.auth, request.data),
);

export const markSchoolChatRead = onCall<MarkSchoolChatReadRequest>(
  { cors: allowedOrigins },
  async (request) => markSchoolChatReadCore(admin.firestore(), request.auth, request.data),
);

export const onSchoolChatMessageCreated = onDocumentCreated(
  {
    document: `${FirestoreCollection.Schools}/{schoolDocId}/${FirestoreSubcollection.ChatChannels}/{channelId}/${FirestoreSubcollection.Threads}/{threadId}/${FirestoreSubcollection.Messages}/{messageId}`,
    secrets: [vapidPrivateKey],
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    await onSchoolChatMessageCreatedCore(
      admin.firestore(),
      {
        schoolDocId: event.params.schoolDocId,
        channelId: event.params.channelId,
        threadId: event.params.threadId,
        messageId: event.params.messageId,
        messageData: snap.data() as Partial<SchoolChatMessage>,
      },
      vapidPrivateKey.value(),
    );
  },
);

export const purgeExpiredDeletedSchoolChatMessages = onSchedule('0 2 * * *', async () => {
  const bucket = admin.storage().bucket();
  const result = await purgeExpiredDeletedSchoolChatMessagesCore(
    admin.firestore(),
    new Date().toISOString(),
    async (storagePath) => {
      await bucket.file(storagePath).delete({ ignoreNotFound: true });
    },
  );
  logger.info('Completed daily purge of expired soft-deleted School Chat messages', result);
});
