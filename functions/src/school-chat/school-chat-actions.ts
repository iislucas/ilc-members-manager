/* school-chat-actions.ts
 *
 * Server-validated Callable Cloud Functions and injectable core handlers for
 * School Chat (shared school channels + private student-to-managers DMs).
 *
 * Security model:
 * - Direct client writes to `chat_channels`, `messages`, and `chat_member_states`
 *   are denied in `firestore.rules`; all state mutations go through these callables.
 * - Real-time reads happen directly over Firestore `onSnapshot` listeners gated
 *   by `firestore.rules`.
 * - Multi-emoji reactions use Firestore transactions so concurrent clicks never
 *   clobber each other.
 * - Notifications maintain ONE live notification per channel/DM per recipient
 *   and send coalesced Web Push banners clearly labelled with School & Channel.
 */

import { onCall, HttpsError, CallableRequest } from 'firebase-functions/v2/https';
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
  DEFAULT_SCHOOL_CHAT_CHANNELS,
  DeleteSchoolChatMessageRequest,
  DeleteSchoolChatMessageResponse,
  EditSchoolChatMessageRequest,
  EditSchoolChatMessageResponse,
  EnsureSchoolStudentDmRequest,
  EnsureSchoolStudentDmResponse,
  MarkSchoolChatReadRequest,
  MarkSchoolChatReadResponse,
  SaveSchoolChatChannelRequest,
  SaveSchoolChatChannelResponse,
  SchoolChatAttachment,
  SchoolChatAuthorRole,
  SchoolChatChannel,
  SchoolChatChannelKind,
  SchoolChatMemberState,
  SchoolChatMessage,
  SchoolChatPostingPolicy,
  SendSchoolChatMessageRequest,
  SendSchoolChatMessageResponse,
  SetSchoolChatEnabledRequest,
  SetSchoolChatEnabledResponse,
  ToggleSchoolChatReactionRequest,
  ToggleSchoolChatReactionResponse,
  UpdateSchoolChatSubscriptionRequest,
  UpdateSchoolChatSubscriptionResponse,
  buildSchoolChatNotificationDocId,
  buildStudentDmChannelId,
  firestoreDocToSchoolChatChannel,
  firestoreDocToSchoolChatMemberState,
  firestoreDocToSchoolChatMessage,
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
const MAX_CHANNEL_DESC_LEN = 300;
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
          name: (memberData?.name || '').trim(),
        };
      }),
    );

    const preferred = preferredMemberDocId?.trim();
    const preferredMatch = preferred
      ? memberChecks.find((c) => c.memberDocId === preferred)
      : undefined;
    const schoolStudentMatch = memberChecks.find((c) => c.inSchool);

    if (preferredMatch?.inSchool) {
      isStudentInSchool = true;
      matchingStudentMemberDocId = preferredMatch.memberDocId;
    } else if (schoolStudentMatch) {
      isStudentInSchool = true;
      matchingStudentMemberDocId = schoolStudentMatch.memberDocId;
    }

    const activeMemberDocId =
      (preferred && memberDocIds.includes(preferred) ? preferred : undefined) ||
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

  // Fallback for admins whose ACL might not have a linked memberDocId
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
  if (caller.isAdmin || caller.isSchoolManager) return;
  if (channel.kind === SchoolChatChannelKind.Channel) {
    if (!caller.isStudentInSchool) {
      throw new HttpsError('permission-denied', 'You must belong to this school to access its chat.');
    }
    return;
  }
  if (channel.kind === SchoolChatChannelKind.StudentDm) {
    if (
      channel.studentMemberDocId &&
      caller.memberDocIds.includes(channel.studentMemberDocId)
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

  // Resolve managers via ACL cache (`schoolDocIds array-contains school.docId`)
  const aclSnap = await db
    .collection(FirestoreCollection.Acl)
    .where('schoolDocIds', 'array-contains', school.docId)
    .get();
  for (const doc of aclSnap.docs) {
    const acl = doc.data() as Partial<ACL>;
    const firstMemberId = acl.memberDocIds?.[0];
    if (firstMemberId) {
      managerDocIds.add(firstMemberId);
    }
  }

  // Also resolve owner/manager instructorIds directly in case ACL hasn't cached yet
  const instIds = Array.from(
    new Set(
      [school.ownerInstructorId, ...(school.managerInstructorIds || [])]
        .map((id) => String(id || '').trim())
        .filter(Boolean),
    ),
  );
  for (const instId of instIds) {
    const snap = await db
      .collection(FirestoreCollection.Members)
      .where('instructorId', '==', instId)
      .limit(5)
      .get();
    for (const d of snap.docs) {
      managerDocIds.add(d.id);
    }
  }

  return managerDocIds;
}

async function dismissChannelNotification(
  db: admin.firestore.Firestore,
  memberDocId: string,
  schoolDocId: string,
  channelId: string,
): Promise<void> {
  if (!memberDocId || memberDocId.includes('@')) return;
  const notifDocId = buildSchoolChatNotificationDocId(schoolDocId, channelId);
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
      throw new HttpsError('invalid-argument', 'Direct message rooms cannot be edited as channels.');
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

  // Create new channel — pick unique docId starting from normalizedName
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
// 3. Get or Create Private Student-to-Managers DM Room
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
    req.studentMemberDocId,
  );
  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }

  let targetStudentDocId = (req.studentMemberDocId || '').trim();
  if (!targetStudentDocId) {
    if (!caller.isStudentInSchool) {
      throw new HttpsError(
        'invalid-argument',
        'studentMemberDocId is required when starting a direct message as a manager.',
      );
    }
    targetStudentDocId = caller.activeMemberDocId;
  }

  // Students can only open their own DM room; managers/admins can open a DM with any student in the school
  const isSelf = caller.memberDocIds.includes(targetStudentDocId);
  if (!isSelf && !caller.isSchoolManager && !caller.isAdmin) {
    throw new HttpsError('permission-denied', 'You can only open your own Message Instructors chat.');
  }
  if (isSelf && !caller.isStudentInSchool && !caller.isSchoolManager && !caller.isAdmin) {
    throw new HttpsError('permission-denied', 'You must belong to this school to message its instructors.');
  }

  // Verify the target student exists
  const studentSnap = await db.collection(FirestoreCollection.Members).doc(targetStudentDocId).get();
  if (!studentSnap.exists) {
    throw new HttpsError('not-found', 'Student member profile not found.');
  }
  const student = studentSnap.data() as Partial<Member>;
  const studentName = (student.name || '').trim() || targetStudentDocId;

  const dmChannelId = buildStudentDmChannelId(targetStudentDocId);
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
    name: studentName,
    description: `Private conversation between ${studentName} and ${school.schoolName} instructors/managers.`,
    postingPolicy: SchoolChatPostingPolicy.Everyone,
    defaultSubscribed: true,
    sortOrder: 1000,
    archived: false,
    studentMemberDocId: targetStudentDocId,
    studentMemberName: studentName,
    studentMemberId: student.memberId || '',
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
// 4. Send Message + Dispatch Live Channel Notifications & Web Push
// ---------------------------------------------------------------------------

export async function sendSchoolChatMessageCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: SendSchoolChatMessageRequest,
  pushVapidPrivateKey = '',
): Promise<SendSchoolChatMessageResponse> {
  const { school, schoolRef, caller } = await loadSchoolAndCaller(
    db,
    auth,
    req.schoolDocId,
    req.memberDocId,
  );
  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }

  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const channelRef = schoolRef.collection(FirestoreSubcollection.ChatChannels).doc(channelId);
  const channelSnap = await channelRef.get();
  if (!channelSnap.exists) {
    throw new HttpsError('not-found', 'Chat channel not found.');
  }
  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  assertCanPostInChannel(caller, channel);

  const bodyText = (req.bodyText || '').trim();
  const attachments = sanitizeChatAttachments(req.attachments, school.docId, channelId);
  if (!bodyText && attachments.length === 0) {
    throw new HttpsError('invalid-argument', 'Message must include text or at least one image.');
  }
  if (bodyText.length > MAX_BODY_LEN) {
    throw new HttpsError('invalid-argument', `Message must be ${MAX_BODY_LEN} characters or fewer.`);
  }

  const messagesCol = channelRef.collection(FirestoreSubcollection.Messages);
  const clientMessageId =
    typeof req.clientMessageId === 'string' && req.clientMessageId.trim()
      ? req.clientMessageId.trim().slice(0, 128)
      : undefined;

  // Idempotency check for client retries
  if (clientMessageId) {
    const dupSnap = await messagesCol
      .where('clientMessageId', '==', clientMessageId)
      .limit(1)
      .get();
    if (!dupSnap.empty) {
      const existingMsg = firestoreDocToSchoolChatMessage(dupSnap.docs[0]);
      return {
        success: true,
        messageId: existingMsg.docId,
        createdAt: existingMsg.createdAt,
        notifiedCount: 0,
      };
    }
  }

  const now = new Date().toISOString();
  const msgRef = messagesCol.doc();
  const preview = makeChatPreview(bodyText, attachments.length);

  const messageDoc: Omit<SchoolChatMessage, 'docId'> = {
    schoolDocId: school.docId,
    channelId,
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
  batch.set(msgRef, messageDoc);
  batch.update(channelRef, {
    schoolName: school.schoolName,
    lastMessageId: msgRef.id,
    lastMessageAt: now,
    lastMessagePreview: preview,
    lastMessageAuthorName: caller.displayName,
    lastMessageAuthorMemberDocId: caller.activeMemberDocId,
    messageCount: FieldValue.increment(1),
    lastUpdated: FieldValue.serverTimestamp(),
  });

  // Mark channel read for the sender so their own message isn't shown as unread
  if (caller.activeMemberDocId && !caller.activeMemberDocId.includes('@')) {
    const senderStateRef = schoolRef
      .collection(FirestoreSubcollection.ChatMemberStates)
      .doc(caller.activeMemberDocId);
    batch.set(
      senderStateRef,
      {
        memberDocId: caller.activeMemberDocId,
        schoolDocId: school.docId,
        lastReadAtByChannel: { [channelId]: now },
        updatedAt: now,
      },
      { merge: true },
    );
  }
  await batch.commit();

  // Dispatch live channel notifications + Web Push to subscribed recipients
  let notifiedCount = 0;
  try {
    const recipientDocIds = new Set<string>();
    const managerDocIds = await collectSchoolManagerMemberDocIds(db, school);

    if (channel.kind === SchoolChatChannelKind.Channel) {
      const studentsSnap = await schoolRef.collection(FirestoreSubcollection.Members).get();
      for (const doc of studentsSnap.docs) {
        recipientDocIds.add(doc.id);
      }
      for (const mId of managerDocIds) {
        recipientDocIds.add(mId);
      }
    } else if (channel.kind === SchoolChatChannelKind.StudentDm) {
      for (const mId of managerDocIds) {
        recipientDocIds.add(mId);
      }
      if (channel.studentMemberDocId) {
        recipientDocIds.add(channel.studentMemberDocId);
      }
    }

    // Never notify the sender (any of their linked profiles)
    for (const selfId of caller.memberDocIds) {
      recipientDocIds.delete(selfId);
    }
    recipientDocIds.delete(caller.activeMemberDocId);

    if (recipientDocIds.size > 0) {
      // Load all member chat states for this school in a single query
      const statesSnap = await schoolRef.collection(FirestoreSubcollection.ChatMemberStates).get();
      const stateByMember = new Map<string, SchoolChatMemberState>();
      for (const doc of statesSnap.docs) {
        stateByMember.set(doc.id, firestoreDocToSchoolChatMemberState(doc));
      }

      const notifDocId = buildSchoolChatNotificationDocId(school.docId, channelId);
      const deepLinkUrl = `/chat/${encodeURIComponent(school.docId)}/${encodeURIComponent(channelId)}`;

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
            channelId,
            channelName: channel.name,
            channelKind: channel.kind,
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
              channelId,
              channelName: channel.name,
              channelKind: channel.kind,
              lastMessageId: msgRef.id,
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
              isRecipientStudent,
            });
            const pushBody = preview
              ? `${caller.displayName}: ${preview}`
              : `${caller.displayName} sent a message`;
            await sendWebPushForNotification(
              db,
              recipientMemberDocId,
              notifDocId,
              notifPayload,
              pushVapidPrivateKey,
              {
                title: pushTitle,
                body: pushBody,
                tag: `school_chat_${school.docId}_${channelId}`,
                url: deepLinkUrl,
              },
            );
          }
        }),
      );
    }
  } catch (err) {
    logger.error('Failed dispatching school chat notifications', {
      schoolDocId: school.docId,
      channelId,
      messageId: msgRef.id,
      err,
    });
  }

  return {
    success: true,
    messageId: msgRef.id,
    createdAt: now,
    notifiedCount,
  };
}

// ---------------------------------------------------------------------------
// 5. Retrospective Message Edit (Author Only)
// ---------------------------------------------------------------------------

export async function editSchoolChatMessageCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: EditSchoolChatMessageRequest,
): Promise<EditSchoolChatMessageResponse> {
  const { school, schoolRef, caller } = await loadSchoolAndCaller(db, auth, req.schoolDocId);
  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }

  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const messageId = requireNonEmptyString(req.messageId, 'messageId');
  const nextBody = (req.bodyText || '').trim();
  if (!nextBody) {
    throw new HttpsError('invalid-argument', 'Edited message cannot be empty.');
  }
  if (nextBody.length > MAX_BODY_LEN) {
    throw new HttpsError('invalid-argument', `Message must be ${MAX_BODY_LEN} characters or fewer.`);
  }

  const channelRef = schoolRef.collection(FirestoreSubcollection.ChatChannels).doc(channelId);
  const msgRef = channelRef.collection(FirestoreSubcollection.Messages).doc(messageId);
  const [channelSnap, msgSnap] = await Promise.all([channelRef.get(), msgRef.get()]);
  if (!channelSnap.exists) {
    throw new HttpsError('not-found', 'Chat channel not found.');
  }
  if (!msgSnap.exists) {
    throw new HttpsError('not-found', 'Message not found.');
  }

  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  assertCanAccessChannel(caller, channel);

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
  const batch = db.batch();
  batch.update(msgRef, {
    bodyText: nextBody,
    editedAt,
    serverUpdatedAt: FieldValue.serverTimestamp(),
  });
  if (channel.lastMessageId === messageId) {
    batch.update(channelRef, {
      lastMessagePreview: makeChatPreview(nextBody, msg.attachments.length),
      lastUpdated: FieldValue.serverTimestamp(),
    });
  }
  await batch.commit();

  return { success: true, messageId, editedAt };
}

// ---------------------------------------------------------------------------
// 6. Soft-Delete Message (Author, School Manager, or HQ Admin)
// ---------------------------------------------------------------------------

export async function deleteSchoolChatMessageCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: DeleteSchoolChatMessageRequest,
): Promise<DeleteSchoolChatMessageResponse> {
  const { school, schoolRef, caller } = await loadSchoolAndCaller(db, auth, req.schoolDocId);
  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }

  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const messageId = requireNonEmptyString(req.messageId, 'messageId');

  const channelRef = schoolRef.collection(FirestoreSubcollection.ChatChannels).doc(channelId);
  const msgRef = channelRef.collection(FirestoreSubcollection.Messages).doc(messageId);
  const [channelSnap, msgSnap] = await Promise.all([channelRef.get(), msgRef.get()]);
  if (!channelSnap.exists) {
    throw new HttpsError('not-found', 'Chat channel not found.');
  }
  if (!msgSnap.exists) {
    throw new HttpsError('not-found', 'Message not found.');
  }

  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  assertCanAccessChannel(caller, channel);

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
  const batch = db.batch();
  batch.update(msgRef, {
    deleted: true,
    bodyText: '',
    attachments: [],
    reactions: {},
    deletedAt,
    deletedByName: caller.displayName,
    deletedByRole: caller.authorRole,
    serverUpdatedAt: FieldValue.serverTimestamp(),
  });
  if (channel.lastMessageId === messageId) {
    batch.update(channelRef, {
      lastMessagePreview: 'Message deleted',
      lastUpdated: FieldValue.serverTimestamp(),
    });
  }
  await batch.commit();

  return { success: true, messageId, deletedAt };
}

// ---------------------------------------------------------------------------
// 7. Toggle Multi-Emoji Reaction (Transactional)
// ---------------------------------------------------------------------------

export async function toggleSchoolChatReactionCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: ToggleSchoolChatReactionRequest,
): Promise<ToggleSchoolChatReactionResponse> {
  const { school, schoolRef, caller } = await loadSchoolAndCaller(
    db,
    auth,
    req.schoolDocId,
    req.memberDocId,
  );
  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }

  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const messageId = requireNonEmptyString(req.messageId, 'messageId');
  const emoji = requireNonEmptyString(req.emoji, 'emoji');
  if (emoji.length > MAX_EMOJI_LEN) {
    throw new HttpsError('invalid-argument', 'Invalid emoji reaction.');
  }

  const channelRef = schoolRef.collection(FirestoreSubcollection.ChatChannels).doc(channelId);
  const channelSnap = await channelRef.get();
  if (!channelSnap.exists) {
    throw new HttpsError('not-found', 'Chat channel not found.');
  }
  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  // Note: anyone who can read the channel (including students in managers_only channels) can react!
  assertCanAccessChannel(caller, channel);

  const msgRef = channelRef.collection(FirestoreSubcollection.Messages).doc(messageId);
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
// 8. Update Per-Channel Notification Subscription
// ---------------------------------------------------------------------------

export async function updateSchoolChatSubscriptionCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: UpdateSchoolChatSubscriptionRequest,
): Promise<UpdateSchoolChatSubscriptionResponse> {
  const { school, schoolRef, caller } = await loadSchoolAndCaller(
    db,
    auth,
    req.schoolDocId,
    req.memberDocId,
  );
  if (!school.chatEnabled) {
    throw new HttpsError('failed-precondition', 'School Chat is not enabled for this school.');
  }

  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const channelSnap = await schoolRef
    .collection(FirestoreSubcollection.ChatChannels)
    .doc(channelId)
    .get();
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

  if (!subscribed) {
    await dismissChannelNotification(db, caller.activeMemberDocId, school.docId, channelId);
  }

  return { success: true, channelId, subscribed };
}

// ---------------------------------------------------------------------------
// 9. Mark Channel Read & Dismiss Live Notification
// ---------------------------------------------------------------------------

export async function markSchoolChatReadCore(
  db: admin.firestore.Firestore,
  auth: CallableRequest['auth'],
  req: MarkSchoolChatReadRequest,
): Promise<MarkSchoolChatReadResponse> {
  const { school, schoolRef, caller } = await loadSchoolAndCaller(
    db,
    auth,
    req.schoolDocId,
    req.memberDocId,
  );

  const channelId = requireNonEmptyString(req.channelId, 'channelId');
  const channelSnap = await schoolRef
    .collection(FirestoreSubcollection.ChatChannels)
    .doc(channelId)
    .get();
  if (!channelSnap.exists) {
    throw new HttpsError('not-found', 'Chat channel not found.');
  }
  const channel = firestoreDocToSchoolChatChannel(channelSnap);
  assertCanAccessChannel(caller, channel);

  const now = new Date().toISOString();
  const stateRef = schoolRef
    .collection(FirestoreSubcollection.ChatMemberStates)
    .doc(caller.activeMemberDocId);
  await stateRef.set(
    {
      memberDocId: caller.activeMemberDocId,
      schoolDocId: school.docId,
      lastReadAtByChannel: { [channelId]: now },
      updatedAt: now,
    },
    { merge: true },
  );

  await dismissChannelNotification(db, caller.activeMemberDocId, school.docId, channelId);

  return { success: true, channelId, lastReadAt: now };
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

export const sendSchoolChatMessage = onCall<SendSchoolChatMessageRequest>(
  { cors: allowedOrigins, secrets: [vapidPrivateKey] },
  async (request) =>
    sendSchoolChatMessageCore(
      admin.firestore(),
      request.auth,
      request.data,
      vapidPrivateKey.value(),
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
