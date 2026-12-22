/* support.ts
 *
 * High-level admin actions for preparing and managing persistent in-app
 * support reply drafts (`support_threads/{threadId}/drafts/reply`).
 *
 * Allows scripts and AI assistants to prepare reviewable replies directly inside
 * the ILC Members Portal so an admin can inspect, edit, preview the outbound
 * email, and click Send Reply when ready.
 */

import {
  ActionActor,
  ActionContext,
  ActionResult,
} from './types';
import {
  DeleteSupportReplyDraftResponse,
  SaveSupportReplyDraftRequest,
  SaveSupportReplyDraftResponse,
  SUPPORT_REPLY_DRAFT_DOC_ID,
  SupportEmailQuoteMode,
  SupportReplyDraftSource,
} from '../data-model/support';
import {
  SupportCallerContext,
  deleteSupportReplyDraftCore,
  saveSupportReplyDraftCore,
} from '../support/support-actions';

function resolveSupportCaller(ctx: ActionContext, actorOverride?: ActionActor): SupportCallerContext {
  const actor = actorOverride ?? ctx.actor;
  const email = (actor?.email || 'admin@iliqchuan.com').trim().toLowerCase();
  return {
    email,
    isAdmin: actor?.isAdmin ?? true,
    memberDocIds: actor?.memberDocId ? [actor.memberDocId] : [],
    memberDocId: actor?.memberDocId || undefined,
    memberId: actor?.memberId || undefined,
    displayName: actor?.name || email,
  };
}

export interface SaveSupportReplyDraftActionInput {
  threadId: string;
  bodyText: string;
  emailQuoteMode?: SupportEmailQuoteMode;
  note?: string;
  source?: SupportReplyDraftSource;
}

/**
 * Saves or updates an admin-only reply draft on a support thread.
 * Honors `ctx.dryRun` (returns a preview without writing to Firestore).
 */
export async function saveSupportReplyDraftAction(
  ctx: ActionContext,
  input: SaveSupportReplyDraftActionInput,
  actor?: ActionActor,
): Promise<ActionResult<SaveSupportReplyDraftResponse>> {
  const caller = resolveSupportCaller(ctx, actor);
  const threadId = (input.threadId || '').trim();
  const bodyText = (input.bodyText || '').trim();
  if (!threadId) {
    return { success: false, error: 'threadId is required.', dryRun: ctx.dryRun };
  }
  if (!bodyText) {
    return { success: false, error: 'bodyText is required.', dryRun: ctx.dryRun };
  }

  if (ctx.dryRun) {
    const nowIso = new Date().toISOString();
    ctx.logger?.(`[DRY-RUN] Would save support reply draft on thread ${threadId} (${bodyText.length} chars)`);
    return {
      success: true,
      dryRun: true,
      data: {
        success: true,
        threadId,
        draft: {
          docId: SUPPORT_REPLY_DRAFT_DOC_ID,
          threadId,
          bodyText,
          ...(input.emailQuoteMode ? { emailQuoteMode: input.emailQuoteMode } : {}),
          ...(input.note?.trim() ? { note: input.note.trim() } : {}),
          source: input.source || 'assistant',
          authorEmail: caller.email,
          authorName: caller.displayName,
          ...(caller.memberDocId ? { authorMemberDocId: caller.memberDocId } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      },
    };
  }

  const req: SaveSupportReplyDraftRequest = {
    threadId,
    bodyText,
    ...(input.emailQuoteMode ? { emailQuoteMode: input.emailQuoteMode } : {}),
    ...(input.note ? { note: input.note } : {}),
    source: input.source || 'assistant',
  };
  const res = await saveSupportReplyDraftCore(ctx.db, caller, req);
  ctx.logger?.(`Saved support reply draft on thread ${threadId}`);
  return { success: true, dryRun: false, data: res };
}

/**
 * Deletes an existing admin reply draft on a support thread.
 */
export async function deleteSupportReplyDraftAction(
  ctx: ActionContext,
  threadId: string,
  actor?: ActionActor,
): Promise<ActionResult<DeleteSupportReplyDraftResponse>> {
  const caller = resolveSupportCaller(ctx, actor);
  const cleanId = (threadId || '').trim();
  if (!cleanId) {
    return { success: false, error: 'threadId is required.', dryRun: ctx.dryRun };
  }
  if (ctx.dryRun) {
    ctx.logger?.(`[DRY-RUN] Would delete support reply draft on thread ${cleanId}`);
    return { success: true, dryRun: true, data: { success: true, threadId: cleanId } };
  }
  const res = await deleteSupportReplyDraftCore(ctx.db, caller, {
    threadId: cleanId,
  });
  ctx.logger?.(`Deleted support reply draft on thread ${cleanId}`);
  return { success: true, dryRun: false, data: res };
}
