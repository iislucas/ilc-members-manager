/* support-ai.ts
 *
 * Gemini 4 Hydrogen (`gemini-4-hydrogen`) AI assistance for the Admin Support Inbox:
 * - Analyzing a support thread + linked member context (profile, orders, video grants,
 *   gradings) and drafting a plain-language reply for the admin to review/edit.
 * - Ranking candidate merge target threads (active threads by default, plus an optional
 *   window of recent completed/archived threads) with instant deterministic matching and
 *   optional Gemini 4 Hydrogen semantic matching.
 * - Suggesting how to split a multi-topic support thread into two separate follow-ups.
 *
 * Uses Vertex AI via the Cloud Functions service account (`vertexai: true`,
 * `location: 'global'`) so no separate API key secret needs to be managed.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import * as admin from 'firebase-admin';
import * as logger from 'firebase-functions/logger';
import { GoogleGenAI, ThinkingLevel, Type, type Schema } from '@google/genai';
import { allowedOrigins } from '../common';
import { FirestoreCollection, FirestoreSubcollection } from '../data-model/collections';
import { normalizeEmail } from '../data-model/email';
import { Member } from '../data-model/members';
import {
  AnalyzeSupportThreadRequest,
  AnalyzeSupportThreadResponse,
  GetSupportAiSkillResponse,
  SaveSupportAiSkillRequest,
  SaveSupportAiSkillResponse,
  SuggestSupportMergeRequest,
  SuggestSupportMergeResponse,
  SuggestSupportSplitRequest,
  SuggestSupportSplitResponse,
  SupportAiSkillDoc,
  SupportCategory,
  SupportInternalNote,
  SupportMergeCandidate,
  SupportMessage,
  SupportSplitMode,
  SupportThread,
  SupportThreadStatus,
  getAdditionalParticipantEmails,
  getAdminDisplaySubject,
  getRequesterSubject,
  getThreadParticipantEmails,
} from '../data-model/support';
import {
  SupportCallerContext,
  buildAdminCaller,
  resolveMemberByEmailOptional,
} from './support-actions';

export const SUPPORT_AI_MODEL = 'gemini-4-hydrogen';
export const SUPPORT_AI_SKILL_DOC_ID = 'support_ai_skill';
export const SUPPORT_AI_SKILL_DOC_PATH = `${FirestoreCollection.System}/${SUPPORT_AI_SKILL_DOC_ID}`;
const VERTEX_LOCATION = 'global';
const MAX_CUSTOM_INSTRUCTIONS_LEN = 2000;
const MAX_SKILL_ADDENDUM_LEN = 20000;
const DEFAULT_COMPLETED_CANDIDATE_LIMIT = 20;
const MAX_COMPLETED_CANDIDATE_LIMIT = 30;
const MAX_ACTIVE_CANDIDATES = 100;
const MAX_AI_MERGE_CANDIDATES = 50;

let cachedBaseSkillMarkdown: string | null = null;

/**
 * Loads the version-controlled `support-reply-skill.md` bundled alongside the
 * compiled Cloud Function (or from `src/support/` during Vitest runs).
 */
export function loadBaseSupportReplySkill(): string {
  if (cachedBaseSkillMarkdown !== null) {
    return cachedBaseSkillMarkdown;
  }
  const candidates = [
    path.join(__dirname, 'support-reply-skill.md'),
    path.resolve(__dirname, '../../src/support/support-reply-skill.md'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        cachedBaseSkillMarkdown = fs.readFileSync(candidate, 'utf8').trim();
        return cachedBaseSkillMarkdown;
      }
    } catch (err) {
      logger.warn('Failed reading support reply skill file:', { candidate, err });
    }
  }
  cachedBaseSkillMarkdown =
    'You are an expert support assistant for I Liq Chuan (Zhong Xin Dao) Members Portal (app.iliqchuan.com).';
  return cachedBaseSkillMarkdown;
}

async function loadSupportAiSkillAddendum(
  db: admin.firestore.Firestore,
): Promise<SupportAiSkillDoc> {
  try {
    const snap = await db
      .collection(FirestoreCollection.System)
      .doc(SUPPORT_AI_SKILL_DOC_ID)
      .get();
    if (!snap.exists) {
      return { additionalInstructions: '' };
    }
    const data = (snap.data() || {}) as Partial<SupportAiSkillDoc>;
    return {
      additionalInstructions:
        typeof data.additionalInstructions === 'string' ? data.additionalInstructions.trim() : '',
      ...(data.updatedAt ? { updatedAt: String(data.updatedAt) } : {}),
      ...(data.updatedByEmail ? { updatedByEmail: String(data.updatedByEmail) } : {}),
      ...(data.updatedByName ? { updatedByName: String(data.updatedByName) } : {}),
    };
  } catch (err) {
    logger.warn('Failed reading Firestore support AI skill addendum:', err);
    return { additionalInstructions: '' };
  }
}

export interface SupportAiJsonCallParams {
  systemInstruction: string;
  userPrompt: string;
  responseSchema: Schema;
  thinkingLevel?: ThinkingLevel;
}

export interface SupportAiClient {
  readonly model: string;
  generateJson<T>(params: SupportAiJsonCallParams): Promise<T>;
}

function resolveGcpProjectId(): string {
  return (
    process.env.GCLOUD_PROJECT ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    (admin.apps.length > 0 ? admin.app().options.projectId : undefined) ||
    'ilc-paris-class-tracker'
  );
}

let cachedVertexAiClient: SupportAiClient | null = null;

function getDefaultSupportAiClient(): SupportAiClient {
  if (cachedVertexAiClient) return cachedVertexAiClient;
  const ai = new GoogleGenAI({
    vertexai: true,
    project: resolveGcpProjectId(),
    location: VERTEX_LOCATION,
  });

  cachedVertexAiClient = {
    model: SUPPORT_AI_MODEL,
    async generateJson<T>(params: SupportAiJsonCallParams): Promise<T> {
      try {
        const response = await ai.models.generateContent({
          model: SUPPORT_AI_MODEL,
          contents: params.userPrompt,
          config: {
            systemInstruction: params.systemInstruction,
            responseMimeType: 'application/json',
            responseSchema: params.responseSchema,
            thinkingConfig: {
              // Gemini 4 Hydrogen supports LOW, MEDIUM, HIGH, XHIGH (never MINIMAL).
              thinkingLevel: params.thinkingLevel ?? ThinkingLevel.MEDIUM,
            },
          },
        });
        const rawText = (response.text || '').trim();
        if (!rawText) {
          throw new Error('Model returned an empty response.');
        }
        return parseJsonObject<T>(rawText);
      } catch (err: unknown) {
        logger.error('Gemini 4 Hydrogen Vertex AI call failed:', err);
        const msg = err instanceof Error ? err.message : String(err);
        if (
          msg.includes('SERVICE_DISABLED') ||
          msg.includes('aiplatform.googleapis.com') ||
          msg.includes('PERMISSION_DENIED')
        ) {
          throw new HttpsError(
            'failed-precondition',
            'Vertex AI (Gemini 4 Hydrogen) is not enabled or lacks permissions on this GCP project. Please enable aiplatform.googleapis.com and grant roles/aiplatform.user to the Cloud Functions service account.',
          );
        }
        throw new HttpsError(
          'internal',
          `AI request failed: ${msg.slice(0, 300)}`,
        );
      }
    },
  };
  return cachedVertexAiClient;
}

function parseJsonObject<T>(rawText: string): T {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned) as T;
}

// ---------------------------------------------------------------------------
// Thread & Member Context Loading
// ---------------------------------------------------------------------------

async function loadThreadMessagesAndNotes(
  db: admin.firestore.Firestore,
  threadId: string,
): Promise<{
  thread: SupportThread;
  messages: SupportMessage[];
  internalNotes: SupportInternalNote[];
}> {
  const threadRef = db.collection(FirestoreCollection.SupportThreads).doc(threadId);
  const threadSnap = await threadRef.get();
  if (!threadSnap.exists) {
    throw new HttpsError('not-found', 'Support conversation not found.');
  }
  const thread = { ...(threadSnap.data() as SupportThread), docId: threadSnap.id };

  const [msgSnap, notesSnap] = await Promise.all([
    threadRef
      .collection(FirestoreSubcollection.Messages)
      .orderBy('createdAt', 'asc')
      .limit(100)
      .get(),
    threadRef
      .collection(FirestoreSubcollection.InternalNotes)
      .orderBy('createdAt', 'asc')
      .limit(50)
      .get(),
  ]);

  const messages = msgSnap.docs.map((d) => ({
    ...(d.data() as SupportMessage),
    docId: d.id,
  }));
  const internalNotes = notesSnap.docs.map((d) => ({
    ...(d.data() as SupportInternalNote),
    docId: d.id,
  }));

  return { thread, messages, internalNotes };
}

interface MemberSupportContextResult {
  used: boolean;
  summaryText: string;
}

async function gatherMemberSupportContext(
  db: admin.firestore.Firestore,
  thread: SupportThread,
): Promise<MemberSupportContextResult> {
  const sections: string[] = [];
  let memberDocId = thread.memberDocId || '';
  let member: Member | null = null;

  try {
    if (memberDocId) {
      const snap = await db.collection(FirestoreCollection.Members).doc(memberDocId).get();
      if (snap.exists) {
        member = { ...(snap.data() as Member), docId: snap.id };
      }
    }
    if (!member && thread.requesterEmail) {
      const resolved = await resolveMemberByEmailOptional(db, thread.requesterEmail);
      if (resolved?.memberDocId) {
        memberDocId = resolved.memberDocId;
        const snap = await db.collection(FirestoreCollection.Members).doc(memberDocId).get();
        if (snap.exists) {
          member = { ...(snap.data() as Member), docId: snap.id };
        }
      }
    }
  } catch (err) {
    logger.warn('Failed loading member record for AI support context:', err);
  }

  if (member) {
    const memberLines = [
      `Name: ${member.name || '(unnamed)'}`,
      `Member ID: ${member.memberId || '(none)'}`,
      `Emails: ${(member.emails || []).join(', ') || thread.requesterEmail}`,
      `Membership Type: ${member.membershipType || 'Unknown'}`,
      `Membership Expires: ${member.currentMembershipExpires || 'None / Not set'}`,
      member.studentLevel ? `Student Level: ${member.studentLevel}` : '',
      member.applicationLevel ? `Application Level: ${member.applicationLevel}` : '',
      member.instructorId ? `Instructor ID: ${member.instructorId}` : '',
      member.instructorLicenseExpires
        ? `Instructor License Expires: ${member.instructorLicenseExpires}`
        : '',
      member.country ? `Country: ${member.country}` : '',
    ].filter(Boolean);
    sections.push(`Member Profile:\n${memberLines.map((l) => `- ${l}`).join('\n')}`);
  } else {
    sections.push(
      `Member Profile: No matching member profile found in Firestore for ${thread.requesterEmail}.`,
    );
  }

  // Recent orders for the member
  if (memberDocId) {
    try {
      const ordersSnap = await db
        .collection(FirestoreCollection.Members)
        .doc(memberDocId)
        .collection(FirestoreSubcollection.Orders)
        .limit(15)
        .get();
      if (!ordersSnap.empty) {
        const orderLines = ordersSnap.docs
          .map((d) => {
            const o = d.data() as Record<string, unknown>;
            const created = String(o['createdOn'] || o['createdAt'] || o['orderDate'] || '');
            const status = String(
              o['ilcAppOrderStatus'] || o['status'] || o['paymentStatus'] || 'unknown',
            );
            const total =
              o['grandTotal'] && typeof o['grandTotal'] === 'object'
                ? `${(o['grandTotal'] as Record<string, unknown>)['value'] ?? ''} ${(o['grandTotal'] as Record<string, unknown>)['currency'] ?? ''}`.trim()
                : o['amountTotal'] !== undefined
                  ? `${Number(o['amountTotal']) / 100} ${String(o['currency'] || '').toUpperCase()}`.trim()
                  : '';
            const summary = String(
              o['summary'] || o['description'] || o['productTitle'] || o['orderKind'] || d.id,
            );
            const refunded = o['refundedAt'] || o['refundId'] ? ' [REFUNDED]' : '';
            return {
              created,
              line: `- Order ${d.id} (${created || 'n/a'}): ${summary} | status=${status}${total ? ` | total=${total}` : ''}${refunded}`,
            };
          })
          .sort((a, b) => b.created.localeCompare(a.created))
          .slice(0, 10)
          .map((item) => item.line);
        if (orderLines.length > 0) {
          sections.push(`Recent Orders (${orderLines.length}):\n${orderLines.join('\n')}`);
        }
      }
    } catch (err) {
      logger.warn('Failed loading member orders for AI support context:', err);
    }
  }

  // Video / VOD grants (check top-level video_grants by requester email, participant emails, and member emails)
  try {
    const emailsToCheck = new Set<string>();
    for (const e of getThreadParticipantEmails(thread)) {
      if (e) emailsToCheck.add(e);
    }
    for (const e of member?.emails || []) {
      const norm = normalizeEmail(e);
      if (norm) emailsToCheck.add(norm);
    }

    const grantLines: string[] = [];
    const seenGrantIds = new Set<string>();
    for (const email of Array.from(emailsToCheck).slice(0, 5)) {
      const grantsSnap = await db
        .collection(FirestoreCollection.VideoGrants)
        .where('email', '==', email)
        .limit(25)
        .get();
      for (const d of grantsSnap.docs) {
        if (seenGrantIds.has(d.id)) continue;
        seenGrantIds.add(d.id);
        const g = d.data() as Record<string, unknown>;
        const title = String(g['videoTitle'] || g['seriesTitle'] || g['title'] || g['videoId'] || g['seriesId'] || d.id);
        const grantKind = String(g['grantKind'] || g['source'] || 'grant');
        const createdAt = String(g['createdAt'] || g['grantedAt'] || '');
        grantLines.push(`- ${title} (kind=${grantKind}${createdAt ? `, granted=${createdAt}` : ''})`);
      }
    }
    if (grantLines.length > 0) {
      sections.push(`Video / VOD Grants (${grantLines.length}):\n${grantLines.join('\n')}`);
    }
  } catch (err) {
    logger.warn('Failed loading video grants for AI support context:', err);
  }

  // Recent gradings
  if (memberDocId) {
    try {
      const gradingsSnap = await db
        .collection(FirestoreCollection.Members)
        .doc(memberDocId)
        .collection(FirestoreSubcollection.Gradings)
        .limit(10)
        .get();
      if (!gradingsSnap.empty) {
        const gradingLines = gradingsSnap.docs.slice(0, 6).map((d) => {
          const g = d.data() as Record<string, unknown>;
          return `- Grading ${d.id}: level=${String(g['level'] || '?')}, status=${String(g['status'] || '?')}, date=${String(g['gradingEventDate'] || g['date'] || 'n/a')}`;
        });
        sections.push(`Recent Gradings:\n${gradingLines.join('\n')}`);
      }
    } catch (err) {
      logger.warn('Failed loading member gradings for AI support context:', err);
    }
  }

  return {
    used: Boolean(member || sections.length > 1),
    summaryText: sections.join('\n\n'),
  };
}

function formatConversationTranscript(
  thread: SupportThread,
  messages: SupportMessage[],
  internalNotes: SupportInternalNote[],
): string {
  const additionalParticipants = getAdditionalParticipantEmails(thread);
  const header = [
    `Thread ID: ${thread.docId}`,
    `Subject: ${getAdminDisplaySubject(thread)}`,
    thread.adminThreadSubject && thread.adminThreadSubject !== getRequesterSubject(thread)
      ? `Requester Subject: ${getRequesterSubject(thread)}`
      : '',
    `Channel: ${thread.channel}`,
    `Category: ${thread.category}`,
    `Status: ${thread.status}`,
    `Requester: ${thread.requesterName} <${thread.requesterEmail}>`,
    additionalParticipants.length > 0
      ? `Additional Participant Emails (CC / Thread Members): ${additionalParticipants.join(', ')}`
      : '',
    thread.assigneeName ? `Assigned Admin: ${thread.assigneeName}` : 'Assigned Admin: Unassigned',
  ]
    .filter(Boolean)
    .join('\n');

  const messageBlocks = messages.map((m, idx) => {
    const attText =
      m.attachments && m.attachments.length > 0
        ? `\nAttachments: ${m.attachments.map((a) => `${a.fileName} (${a.contentType})`).join(', ')}`
        : '';
    return `[Message ${idx + 1} | id=${m.docId} | ${m.createdAt} | ${m.authorRole.toUpperCase()} | ${m.authorName} <${m.authorEmail}>]\n${m.bodyText}${attText}`;
  });

  const noteBlocks = internalNotes.map(
    (n) => `[Internal Note | ${n.createdAt} | ${n.kind} | ${n.authorName}]\n${n.bodyText}`,
  );

  return [
    header,
    '',
    '--- Conversation Messages ---',
    messageBlocks.length > 0 ? messageBlocks.join('\n\n') : '(No messages)',
    noteBlocks.length > 0 ? `\n--- Internal Admin Notes (Private) ---\n${noteBlocks.join('\n\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

// ---------------------------------------------------------------------------
// 1. Analyze Support Thread & Draft Reply
// ---------------------------------------------------------------------------

interface AnalyzeAiRawOutput {
  summary?: string;
  analysisPoints?: string[];
  suggestedActions?: string[];
  draftReply?: string;
}

const ANALYZE_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    summary: {
      type: Type.STRING,
      description: 'Concise 1-2 sentence summary of what the requester is asking for.',
    },
    analysisPoints: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'Key factual observations for the admin based on the messages and member account context (e.g. account status, orders, grants, missing info).',
    },
    suggestedActions: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'Concrete actions the admin may need to verify or perform in the portal before sending the reply.',
    },
    draftReply: {
      type: Type.STRING,
      description:
        'Warm, clear, plain-language reply ready for the admin to review and send to the requester. Use clean Markdown paragraphs/lists if helpful; do not mention private internal notes.',
    },
  },
  required: ['summary', 'analysisPoints', 'suggestedActions', 'draftReply'],
};

export async function analyzeSupportThreadWithAiCore(
  db: admin.firestore.Firestore,
  caller: SupportCallerContext,
  req: AnalyzeSupportThreadRequest,
  aiClient: SupportAiClient = getDefaultSupportAiClient(),
): Promise<AnalyzeSupportThreadResponse> {
  if (!caller.isAdmin) {
    throw new HttpsError('permission-denied', 'Admin privileges required.');
  }
  const threadId = (req.threadId || '').trim();
  if (!threadId) {
    throw new HttpsError('invalid-argument', 'threadId is required.');
  }
  const customInstructions = (req.customInstructions || '')
    .trim()
    .slice(0, MAX_CUSTOM_INSTRUCTIONS_LEN);

  const [{ thread, messages, internalNotes }, skillAddendum] = await Promise.all([
    loadThreadMessagesAndNotes(db, threadId),
    loadSupportAiSkillAddendum(db),
  ]);
  const memberContext = await gatherMemberSupportContext(db, thread);
  const transcript = formatConversationTranscript(thread, messages, internalNotes);

  // Place the static built-in skill document first to maximize implicit prefix caching.
  const baseSkill = loadBaseSupportReplySkill();
  const systemInstructionParts = [
    baseSkill,
    skillAddendum.additionalInstructions
      ? `--- LIVE ADMIN SUPPORT GUIDELINES & CURRENT NOTICES ---\n${skillAddendum.additionalInstructions}`
      : '',
    [
      '--- OUTPUT CONTRACT ---',
      'Return valid JSON matching the provided schema (`summary`, `analysisPoints`, `suggestedActions`, `draftReply`).',
      'Never reveal private internal admin notes in `draftReply`.',
    ].join('\n'),
  ].filter(Boolean);
  const systemInstruction = systemInstructionParts.join('\n\n');

  const userPrompt = [
    `Responding Admin: ${caller.displayName} <${caller.email}>`,
    '',
    '=== MEMBER ACCOUNT CONTEXT ===',
    memberContext.summaryText,
    '',
    '=== SUPPORT CONVERSATION ===',
    transcript,
    customInstructions
      ? `\n=== ADDITIONAL ADMIN INSTRUCTIONS ===\n${customInstructions}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const raw = await aiClient.generateJson<AnalyzeAiRawOutput>({
    systemInstruction,
    userPrompt,
    responseSchema: ANALYZE_RESPONSE_SCHEMA,
    thinkingLevel: ThinkingLevel.MEDIUM,
  });

  return {
    success: true,
    threadId,
    model: aiClient.model,
    summary: (raw.summary || '').trim() || 'Analyzed support request.',
    analysisPoints: Array.isArray(raw.analysisPoints)
      ? raw.analysisPoints.map((s) => String(s || '').trim()).filter(Boolean)
      : [],
    suggestedActions: Array.isArray(raw.suggestedActions)
      ? raw.suggestedActions.map((s) => String(s || '').trim()).filter(Boolean)
      : [],
    draftReply: (raw.draftReply || '').trim(),
    memberContextUsed: memberContext.used,
  };
}

// ---------------------------------------------------------------------------
// 2. Suggest Merge Candidates (Deterministic + Optional Gemini 4 Hydrogen)
// ---------------------------------------------------------------------------

const SUBJECT_STOP_WORDS = new Set([
  're',
  'fwd',
  'fw',
  'the',
  'and',
  'for',
  'with',
  'from',
  'about',
  'your',
  'help',
  'support',
  'question',
  'request',
  'issue',
  'iliqchuan',
  'ilc',
]);

function extractSubjectTokens(subject: string): Set<string> {
  const cleaned = (subject || '')
    .toLowerCase()
    .replace(/\[ref:\s*#[^\]]+\]/gi, ' ')
    .replace(/[^a-z0-9]+/g, ' ');
  const tokens = new Set<string>();
  for (const part of cleaned.split(/\s+/)) {
    if (part.length >= 3 && !SUBJECT_STOP_WORDS.has(part)) {
      tokens.add(part);
    }
  }
  return tokens;
}

export function scoreMergeCandidate(
  source: SupportThread,
  candidate: SupportThread,
): { score: number; reasons: string[] } {
  let score = 0;
  const reasons: string[] = [];

  const srcEmail = normalizeEmail(source.requesterEmail);
  const candEmail = normalizeEmail(candidate.requesterEmail);
  const srcEmails = new Set(getThreadParticipantEmails(source));
  const candEmails = new Set(getThreadParticipantEmails(candidate));
  let sharedEmail = false;
  for (const e of srcEmails) {
    if (candEmails.has(e)) {
      sharedEmail = true;
      break;
    }
  }
  if (srcEmail && candEmail && srcEmail === candEmail) {
    score += 60;
    reasons.push('Same requester email');
  } else if (sharedEmail) {
    score += 55;
    reasons.push('Shared participant email');
  }

  if (source.memberDocId && candidate.memberDocId && source.memberDocId === candidate.memberDocId) {
    score += 50;
    reasons.push('Same linked member');
  }

  const srcName = (source.requesterName || '').trim().toLowerCase();
  const candName = (candidate.requesterName || '').trim().toLowerCase();
  if (srcName && candName && srcName.length >= 3 && srcName === candName && srcEmail !== candEmail) {
    score += 25;
    reasons.push('Same requester name');
  }

  const srcTokens = extractSubjectTokens(
    `${getAdminDisplaySubject(source)} ${getRequesterSubject(source)}`,
  );
  const candTokens = extractSubjectTokens(
    `${getAdminDisplaySubject(candidate)} ${getRequesterSubject(candidate)}`,
  );
  let overlap = 0;
  for (const tok of srcTokens) {
    if (candTokens.has(tok)) overlap++;
  }
  if (overlap > 0) {
    score += Math.min(25, overlap * 10);
    reasons.push('Similar subject');
  }

  if (
    source.category &&
    candidate.category &&
    source.category === candidate.category &&
    source.category !== SupportCategory.Other
  ) {
    score += 5;
  }

  return { score, reasons };
}

interface MergeAiRawOutput {
  matches?: Array<{
    threadId?: string;
    confidence?: string;
    reason?: string;
  }>;
}

const MERGE_SUGGEST_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    matches: {
      type: Type.ARRAY,
      description:
        'Candidate thread IDs that are genuinely the same issue, duplicate submission, or direct follow-up that should be merged with the source thread. Return an empty array if none are a likely match.',
      items: {
        type: Type.OBJECT,
        properties: {
          threadId: { type: Type.STRING },
          confidence: { type: Type.STRING, enum: ['high', 'medium', 'low'] },
          reason: {
            type: Type.STRING,
            description: 'Short 1-sentence reason explaining why these two threads belong together.',
          },
        },
        required: ['threadId', 'confidence', 'reason'],
      },
    },
  },
  required: ['matches'],
};

const ACTIVE_STATUSES = new Set<SupportThreadStatus>([
  SupportThreadStatus.Open,
  SupportThreadStatus.Assigned,
  SupportThreadStatus.WaitingOnMember,
]);

const COMPLETED_ARCHIVE_STATUSES = new Set<SupportThreadStatus>([
  SupportThreadStatus.Completed,
  SupportThreadStatus.Archived,
]);

export async function suggestSupportMergeCandidatesCore(
  db: admin.firestore.Firestore,
  caller: SupportCallerContext,
  req: SuggestSupportMergeRequest,
  aiClient: SupportAiClient = getDefaultSupportAiClient(),
): Promise<SuggestSupportMergeResponse> {
  if (!caller.isAdmin) {
    throw new HttpsError('permission-denied', 'Admin privileges required.');
  }
  const sourceThreadId = (req.sourceThreadId || '').trim();
  if (!sourceThreadId) {
    throw new HttpsError('invalid-argument', 'sourceThreadId is required.');
  }

  const includeCompleted = Boolean(req.includeCompleted);
  const completedLimit = Math.max(
    1,
    Math.min(
      MAX_COMPLETED_CANDIDATE_LIMIT,
      typeof req.completedLimit === 'number' && Number.isFinite(req.completedLimit)
        ? Math.floor(req.completedLimit)
        : DEFAULT_COMPLETED_CANDIDATE_LIMIT,
    ),
  );
  const useAi = Boolean(req.useAi);

  const { thread: sourceThread, messages: sourceMessages } = await loadThreadMessagesAndNotes(
    db,
    sourceThreadId,
  );

  // Query recent threads ordered by lastMessageAt desc so no composite index is required
  // across mixed status sets.
  const recentSnap = await db
    .collection(FirestoreCollection.SupportThreads)
    .orderBy('lastMessageAt', 'desc')
    .limit(200)
    .get();

  const activeThreads: SupportThread[] = [];
  const completedThreads: SupportThread[] = [];

  for (const d of recentSnap.docs) {
    if (d.id === sourceThreadId) continue;
    const t = { ...(d.data() as SupportThread), docId: d.id };
    if (t.mergedIntoThreadId) continue;
    if (t.status === SupportThreadStatus.Deleted || t.isSpam) continue;

    if (ACTIVE_STATUSES.has(t.status)) {
      if (activeThreads.length < MAX_ACTIVE_CANDIDATES) {
        activeThreads.push(t);
      }
    } else if (includeCompleted && COMPLETED_ARCHIVE_STATUSES.has(t.status)) {
      if (completedThreads.length < completedLimit) {
        completedThreads.push(t);
      }
    }
  }

  const pool = [...activeThreads, ...completedThreads];
  const candidates: SupportMergeCandidate[] = pool
    .map((t) => {
      const { score, reasons } = scoreMergeCandidate(sourceThread, t);
      return {
        threadId: t.docId,
        subject: getAdminDisplaySubject(t),
        requesterName: t.requesterName,
        requesterEmail: t.requesterEmail,
        status: t.status,
        channel: t.channel,
        lastMessageAt: t.lastMessageAt,
        lastMessagePreview: t.lastMessagePreview,
        messageCount: t.messageCount,
        assigneeName: t.assigneeName,
        matchReasons: reasons,
        matchScore: score,
      };
    })
    .sort((a, b) => {
      if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
      return (b.lastMessageAt || '').localeCompare(a.lastMessageAt || '');
    });

  let usedAi = false;
  let modelUsed: string | undefined;

  if (useAi && candidates.length > 0) {
    const candidatesForAi = candidates.slice(0, MAX_AI_MERGE_CANDIDATES);
    const sourceText = sourceMessages
      .slice(0, 6)
      .map((m) => `[${m.authorRole} | ${m.authorName}]: ${m.bodyText.slice(0, 800)}`)
      .join('\n\n');

    const candidateLines = candidatesForAi.map(
      (c) =>
        `- threadId=${c.threadId} | status=${c.status} | lastMessageAt=${c.lastMessageAt} | requester="${c.requesterName}" <${c.requesterEmail}> | subject="${c.subject}" | preview="${c.lastMessagePreview.slice(0, 220)}"`,
    );

    const systemInstruction = [
      'You assist support admins in deciding whether an incoming support conversation should be merged into an existing conversation.',
      'Only recommend candidates that are clearly the same person/issue, a duplicate submission, or a direct follow-up to the same topic (including cases where someone emailed from a second email address or started a new email subject about the same request).',
      'Be selective: if none of the candidates are a genuine merge match, return an empty matches array.',
    ].join('\n');

    const userPrompt = [
      '=== SOURCE CONVERSATION TO MERGE ===',
      `Subject: ${getAdminDisplaySubject(sourceThread)}`,
      `Requester: ${sourceThread.requesterName} <${sourceThread.requesterEmail}>`,
      `Status: ${sourceThread.status} | Last Message: ${sourceThread.lastMessageAt}`,
      sourceText || sourceThread.lastMessagePreview,
      '',
      `=== CANDIDATE TARGET CONVERSATIONS (${candidatesForAi.length}) ===`,
      candidateLines.join('\n'),
    ].join('\n');

    const aiRes = await aiClient.generateJson<MergeAiRawOutput>({
      systemInstruction,
      userPrompt,
      responseSchema: MERGE_SUGGEST_RESPONSE_SCHEMA,
      thinkingLevel: ThinkingLevel.MEDIUM,
    });

    usedAi = true;
    modelUsed = aiClient.model;

    const validIds = new Set(candidatesForAi.map((c) => c.threadId));
    const aiById = new Map<string, { confidence: 'high' | 'medium' | 'low'; reason: string }>();
    for (const m of aiRes.matches || []) {
      const id = String(m.threadId || '').trim();
      if (!id || !validIds.has(id)) continue;
      const conf =
        m.confidence === 'high' || m.confidence === 'medium' || m.confidence === 'low'
          ? m.confidence
          : 'medium';
      aiById.set(id, {
        confidence: conf,
        reason: String(m.reason || '').trim() || 'Related conversation identified by AI.',
      });
    }

    const confidenceRank: Record<'high' | 'medium' | 'low', number> = {
      high: 3,
      medium: 2,
      low: 1,
    };

    for (const c of candidates) {
      const aiMatch = aiById.get(c.threadId);
      if (aiMatch) {
        c.aiRecommended = true;
        c.aiConfidence = aiMatch.confidence;
        c.aiReason = aiMatch.reason;
      }
    }

    candidates.sort((a, b) => {
      const aAi = a.aiRecommended ? confidenceRank[a.aiConfidence || 'medium'] : 0;
      const bAi = b.aiRecommended ? confidenceRank[b.aiConfidence || 'medium'] : 0;
      if (bAi !== aAi) return bAi - aAi;
      if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
      return (b.lastMessageAt || '').localeCompare(a.lastMessageAt || '');
    });
  }

  return {
    success: true,
    sourceThreadId,
    candidates,
    usedAi,
    ...(modelUsed ? { model: modelUsed } : {}),
    activeCount: activeThreads.length,
    completedCount: completedThreads.length,
  };
}

// ---------------------------------------------------------------------------
// 3. Suggest Split via Gemini 4 Hydrogen
// ---------------------------------------------------------------------------

interface SplitAiRawOutput {
  suggestedSubject?: string;
  suggestedCategory?: string;
  suggestedMode?: string;
  suggestedMessageIds?: string[];
  suggestedOpeningText?: string;
  rationale?: string;
}

const SPLIT_SUGGEST_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    suggestedSubject: {
      type: Type.STRING,
      description: 'Clear, concise subject line for the newly split support request.',
    },
    suggestedCategory: {
      type: Type.STRING,
      enum: Object.values(SupportCategory),
      description: 'Best matching support category for the newly split issue.',
    },
    suggestedMode: {
      type: Type.STRING,
      enum: ['move_messages', 'extract_followup'],
      description:
        'Use "move_messages" ONLY when there are >= 2 messages and specific whole message(s) cleanly belong to a separate issue (leaving at least 1 message in the original thread). Use "extract_followup" when a single message (or intertwined messages) contains two distinct issues that should be tracked separately.',
    },
    suggestedMessageIds: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'When suggestedMode is "move_messages", exact message doc IDs to move into the new thread (must NOT include all messages). Empty array for "extract_followup".',
    },
    suggestedOpeningText: {
      type: Type.STRING,
      description:
        'When suggestedMode is "extract_followup", a clear, self-contained excerpt/summary of the secondary issue to seed the new follow-up thread.',
    },
    rationale: {
      type: Type.STRING,
      description: '1-2 sentence explanation of how the thread divides into two separate topics.',
    },
  },
  required: [
    'suggestedSubject',
    'suggestedCategory',
    'suggestedMode',
    'suggestedMessageIds',
    'suggestedOpeningText',
    'rationale',
  ],
};

export async function suggestSupportThreadSplitCore(
  db: admin.firestore.Firestore,
  caller: SupportCallerContext,
  req: SuggestSupportSplitRequest,
  aiClient: SupportAiClient = getDefaultSupportAiClient(),
): Promise<SuggestSupportSplitResponse> {
  if (!caller.isAdmin) {
    throw new HttpsError('permission-denied', 'Admin privileges required.');
  }
  const threadId = (req.threadId || '').trim();
  if (!threadId) {
    throw new HttpsError('invalid-argument', 'threadId is required.');
  }

  const { thread, messages, internalNotes } = await loadThreadMessagesAndNotes(db, threadId);
  const transcript = formatConversationTranscript(thread, messages, internalNotes);

  const systemInstruction = [
    'You help support admins split a support conversation into two separate issues so each part can be tracked and followed up independently.',
    'If the thread has 2 or more messages and one or more whole messages represent a distinct second issue (while leaving at least 1 message in the original thread), prefer mode "move_messages" with the exact message IDs to move.',
    'If the thread has only 1 message (or multiple topics live inside the same message), use mode "extract_followup" and write a clear, accurate `suggestedOpeningText` excerpting the second issue in the requester’s context.',
    'Always provide a concise `suggestedSubject` and `rationale`.',
  ].join('\n');

  const raw = await aiClient.generateJson<SplitAiRawOutput>({
    systemInstruction,
    userPrompt: transcript,
    responseSchema: SPLIT_SUGGEST_RESPONSE_SCHEMA,
    thinkingLevel: ThinkingLevel.MEDIUM,
  });

  const validMsgIds = new Set(messages.map((m) => m.docId));
  let suggestedMessageIds = Array.isArray(raw.suggestedMessageIds)
    ? raw.suggestedMessageIds.map((id) => String(id || '').trim()).filter((id) => validMsgIds.has(id))
    : [];

  let suggestedMode: SupportSplitMode =
    raw.suggestedMode === 'move_messages' ? 'move_messages' : 'extract_followup';

  // Enforce invariant: move_messages requires >= 2 total messages, >= 1 selected, and >= 1 remaining.
  if (
    suggestedMode === 'move_messages' &&
    (messages.length < 2 ||
      suggestedMessageIds.length === 0 ||
      suggestedMessageIds.length >= messages.length)
  ) {
    suggestedMode = 'extract_followup';
    suggestedMessageIds = [];
  }

  const validCategories = new Set<string>(Object.values(SupportCategory));
  const suggestedCategory = validCategories.has(String(raw.suggestedCategory || ''))
    ? (raw.suggestedCategory as SupportCategory)
    : thread.category || SupportCategory.Other;

  return {
    success: true,
    threadId,
    model: aiClient.model,
    suggestedSubject:
      (raw.suggestedSubject || '').trim() || `Follow-up: ${getAdminDisplaySubject(thread)}`,
    suggestedCategory,
    suggestedMode,
    suggestedMessageIds,
    suggestedOpeningText: (raw.suggestedOpeningText || '').trim(),
    rationale: (raw.rationale || '').trim() || 'Identified a secondary topic to follow up separately.',
  };
}

// ---------------------------------------------------------------------------
// 4. Support AI Reply Skill / Guidelines Management
// ---------------------------------------------------------------------------

export async function getSupportAiSkillCore(
  db: admin.firestore.Firestore,
  caller: SupportCallerContext,
): Promise<GetSupportAiSkillResponse> {
  if (!caller.isAdmin) {
    throw new HttpsError('permission-denied', 'Admin privileges required.');
  }
  const addendum = await loadSupportAiSkillAddendum(db);
  return {
    success: true,
    baseSkillMarkdown: loadBaseSupportReplySkill(),
    additionalInstructions: addendum.additionalInstructions,
    ...(addendum.updatedAt ? { updatedAt: addendum.updatedAt } : {}),
    ...(addendum.updatedByEmail ? { updatedByEmail: addendum.updatedByEmail } : {}),
    ...(addendum.updatedByName ? { updatedByName: addendum.updatedByName } : {}),
  };
}

export async function saveSupportAiSkillCore(
  db: admin.firestore.Firestore,
  caller: SupportCallerContext,
  req: SaveSupportAiSkillRequest,
): Promise<SaveSupportAiSkillResponse> {
  if (!caller.isAdmin) {
    throw new HttpsError('permission-denied', 'Admin privileges required.');
  }
  const additionalInstructions =
    typeof req.additionalInstructions === 'string' ? req.additionalInstructions.trim() : '';
  if (additionalInstructions.length > MAX_SKILL_ADDENDUM_LEN) {
    throw new HttpsError(
      'invalid-argument',
      `Additional guidelines must be at most ${MAX_SKILL_ADDENDUM_LEN} characters.`,
    );
  }
  const nowIso = new Date().toISOString();
  const updatedByEmail = normalizeEmail(caller.email);
  const updatedByName = caller.displayName || updatedByEmail;
  const payload: SupportAiSkillDoc = {
    additionalInstructions,
    updatedAt: nowIso,
    updatedByEmail,
    updatedByName,
  };
  await db
    .collection(FirestoreCollection.System)
    .doc(SUPPORT_AI_SKILL_DOC_ID)
    .set(payload, { merge: true });
  return {
    success: true,
    additionalInstructions,
    updatedAt: nowIso,
    updatedByEmail,
    updatedByName,
  };
}

// ---------------------------------------------------------------------------
// Exported Callable Cloud Functions
// ---------------------------------------------------------------------------

export const analyzeSupportThreadWithAi = onCall<
  AnalyzeSupportThreadRequest,
  Promise<AnalyzeSupportThreadResponse>
>({ cors: allowedOrigins, timeoutSeconds: 120, memory: '512MiB' }, async (request) => {
  const db = admin.firestore();
  const adminCaller = await buildAdminCaller(db, request);
  return analyzeSupportThreadWithAiCore(
    db,
    adminCaller,
    request.data || ({} as AnalyzeSupportThreadRequest),
  );
});

export const suggestSupportMergeCandidates = onCall<
  SuggestSupportMergeRequest,
  Promise<SuggestSupportMergeResponse>
>({ cors: allowedOrigins, timeoutSeconds: 120, memory: '512MiB' }, async (request) => {
  const db = admin.firestore();
  const adminCaller = await buildAdminCaller(db, request);
  return suggestSupportMergeCandidatesCore(
    db,
    adminCaller,
    request.data || ({} as SuggestSupportMergeRequest),
  );
});

export const suggestSupportThreadSplit = onCall<
  SuggestSupportSplitRequest,
  Promise<SuggestSupportSplitResponse>
>({ cors: allowedOrigins, timeoutSeconds: 120, memory: '512MiB' }, async (request) => {
  const db = admin.firestore();
  const adminCaller = await buildAdminCaller(db, request);
  return suggestSupportThreadSplitCore(
    db,
    adminCaller,
    request.data || ({} as SuggestSupportSplitRequest),
  );
});

export const getSupportAiSkill = onCall<void, Promise<GetSupportAiSkillResponse>>(
  { cors: allowedOrigins },
  async (request) => {
    const db = admin.firestore();
    const adminCaller = await buildAdminCaller(db, request);
    return getSupportAiSkillCore(db, adminCaller);
  },
);

export const saveSupportAiSkill = onCall<
  SaveSupportAiSkillRequest,
  Promise<SaveSupportAiSkillResponse>
>({ cors: allowedOrigins }, async (request) => {
  const db = admin.firestore();
  const adminCaller = await buildAdminCaller(db, request);
  return saveSupportAiSkillCore(
    db,
    adminCaller,
    request.data || ({} as SaveSupportAiSkillRequest),
  );
});
