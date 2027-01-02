/* bunny-webhook.ts
 *
 * HTTPS webhook endpoint receiving Bunny Stream transcoding notifications.
 *
 * Security & correctness design:
 * 1. Fails closed: `webhookSecret` is required in `BUNNY_STREAM_CONFIG` and
 *    verified via constant-time comparison (`?secret=...` or
 *    `x-bunny-webhook-secret` header).
 * 2. Requires `VideoLibraryId` and validates it matches our configured library.
 * 3. Calls `GET /library/{libraryId}/videos/{guid}` on Bunny Stream to read the
 *    authoritative REST status, available resolutions, duration, and storage size.
 * 4. Skips Firestore writes when no synced field changed (prevents replay
 *    write amplification and client delta-sync storms).
 * 5. Never overwrites `manifestUrl` (Firebase Storage fallback) so rollback to
 *    Firebase Storage remains instantaneous.
 */

import { onRequest } from 'firebase-functions/v2/https';
import * as logger from 'firebase-functions/logger';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { FirestoreCollection } from '../data-model/collections';
import { VideoItemFsDoc, VodStatus, firestoreDocToVideoItem } from '../data-model/vod';
import {
  BunnyStreamConfig,
  BunnyVideoApiResponse,
  bunnyStreamConfig,
  getBunnyVideo,
  mapBunnyApiStatusToVodStatus,
  parseBunnyResolutions,
  readBunnyStreamConfigSafe,
  verifyBunnyWebhookSecret,
} from './bunny-stream';

export interface BunnyWebhookPayload {
  VideoLibraryId?: number | string;
  VideoGuid?: string;
  Status?: number;
}

export interface BunnyWebhookRequestLike {
  method?: string;
  query?: Record<string, unknown>;
  headers?: Record<string, string | string[] | undefined>;
  body?: unknown;
}

export interface BunnyWebhookResponseLike {
  status(code: number): BunnyWebhookResponseLike;
  json(payload: unknown): void;
}

export interface BunnyWebhookDeps {
  db?: admin.firestore.Firestore;
  getConfig?: () => BunnyStreamConfig | null;
  fetchBunnyVideo?: (
    config: BunnyStreamConfig,
    videoGuid: string,
  ) => Promise<BunnyVideoApiResponse | null>;
}

function extractHeaderSecret(headers?: Record<string, string | string[] | undefined>): string {
  if (!headers) return '';
  const raw = headers['x-bunny-webhook-secret'] ?? headers['X-Bunny-Webhook-Secret'];
  if (Array.isArray(raw)) return String(raw[0] || '');
  return String(raw || '');
}

function extractQuerySecret(query?: Record<string, unknown>): string {
  if (!query) return '';
  const raw = query['secret'];
  if (Array.isArray(raw)) return String(raw[0] || '');
  return typeof raw === 'string' ? raw : '';
}

function extractBunnyErrorMessage(remote: BunnyVideoApiResponse, mappedStatus: VodStatus): string {
  if (mappedStatus !== VodStatus.Failed) {
    return '';
  }
  const firstMsg = remote.transcodingMessages?.find((m) => m.message && m.message.trim());
  return firstMsg?.message?.trim() || 'Bunny Stream transcoding failed.';
}

function sameStringArray(a: string[] | undefined, b: string[]): boolean {
  const left = a ?? [];
  if (left.length !== b.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== b[i]) return false;
  }
  return true;
}

export async function handleBunnyStreamWebhook(
  req: BunnyWebhookRequestLike,
  res: BunnyWebhookResponseLike,
  deps?: BunnyWebhookDeps,
): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).json({ ok: false, error: 'Method not allowed. Use POST.' });
    return;
  }

  const config = (deps?.getConfig ?? readBunnyStreamConfigSafe)();
  if (!config) {
    logger.warn('bunnyStreamWebhook received event while BUNNY_STREAM_CONFIG is not configured.');
    res.status(503).json({ ok: false, error: 'Bunny Stream is not configured.' });
    return;
  }

  // Fail closed: require webhookSecret to be explicitly configured before accepting webhooks.
  if (!config.webhookSecret) {
    logger.warn('bunnyStreamWebhook rejected because webhookSecret is not configured.');
    res.status(503).json({ ok: false, error: 'Bunny webhook secret is not configured.' });
    return;
  }

  const providedSecret = extractQuerySecret(req.query) || extractHeaderSecret(req.headers);
  if (!verifyBunnyWebhookSecret(config.webhookSecret, providedSecret)) {
    logger.warn('bunnyStreamWebhook rejected due to invalid secret.');
    res.status(403).json({ ok: false, error: 'Invalid webhook secret.' });
    return;
  }

  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as BunnyWebhookPayload;
  const videoGuid = typeof body.VideoGuid === 'string' ? body.VideoGuid.trim() : '';
  const libraryId = body.VideoLibraryId !== undefined ? String(body.VideoLibraryId).trim() : '';

  if (!videoGuid) {
    res.status(400).json({ ok: false, error: 'Missing VideoGuid.' });
    return;
  }
  if (!libraryId || libraryId !== config.libraryId) {
    logger.warn('bunnyStreamWebhook VideoLibraryId missing or mismatch', {
      expected: config.libraryId,
      received: libraryId || '(missing)',
    });
    res.status(400).json({ ok: false, error: 'Invalid or missing VideoLibraryId.' });
    return;
  }

  const db = deps?.db ?? admin.firestore();
  const snap = await db
    .collection(FirestoreCollection.Videos)
    .where('bunnyVideoId', '==', videoGuid)
    .get();

  if (snap.empty) {
    logger.info('bunnyStreamWebhook: no Firestore video matched VideoGuid', { videoGuid });
    res.status(200).json({ ok: true, matched: 0, updated: 0, videoGuid });
    return;
  }

  const fetchVideo = deps?.fetchBunnyVideo ?? getBunnyVideo;
  const remoteVideo = await fetchVideo(config, videoGuid);
  if (!remoteVideo) {
    logger.warn('bunnyStreamWebhook: Bunny API returned 404 for VideoGuid', { videoGuid });
    res.status(200).json({ ok: true, matched: snap.size, updated: 0, skipped: 'not_found_in_bunny' });
    return;
  }

  const mappedStatus = mapBunnyApiStatusToVodStatus(remoteVideo.status);
  const resolutions = parseBunnyResolutions(remoteVideo.availableResolutions);
  const bunnyError = extractBunnyErrorMessage(remoteVideo, mappedStatus);

  let updatedCount = 0;
  for (const docSnap of snap.docs) {
    const existing = firestoreDocToVideoItem(docSnap);
    const updates: Partial<VideoItemFsDoc> = {};
    let changed = false;

    if (existing.bunnyLibraryId !== config.libraryId) {
      updates.bunnyLibraryId = config.libraryId;
      changed = true;
    }
    if (existing.bunnyStatus !== mappedStatus) {
      updates.bunnyStatus = mappedStatus;
      changed = true;
    }
    if ((existing.bunnyError || '') !== bunnyError) {
      updates.bunnyError = bunnyError;
      changed = true;
    }
    if (resolutions.length > 0 && !sameStringArray(existing.bunnyResolutions, resolutions)) {
      updates.bunnyResolutions = resolutions;
      changed = true;
    }
    if (
      typeof remoteVideo.storageSize === 'number' &&
      remoteVideo.storageSize >= 0 &&
      existing.bunnyStorageSizeBytes !== remoteVideo.storageSize
    ) {
      updates.bunnyStorageSizeBytes = remoteVideo.storageSize;
      changed = true;
    }
    if (
      (!existing.durationSeconds || existing.durationSeconds <= 0) &&
      typeof remoteVideo.length === 'number' &&
      remoteVideo.length > 0
    ) {
      updates.durationSeconds = Math.round(remoteVideo.length);
      changed = true;
    }

    // Only mirror bunnyStatus into vodStatus when there is no Firebase fallback manifestUrl
    // (preserves uninterrupted Firebase playback if Bunny is still encoding or fails).
    if (!existing.manifestUrl && existing.bunnyUseForPlayback) {
      if (existing.vodStatus !== mappedStatus) {
        updates.vodStatus = mappedStatus;
        changed = true;
      }
      if (bunnyError && existing.vodError !== bunnyError) {
        updates.vodError = bunnyError;
        changed = true;
      }
    }

    if (!changed) {
      continue;
    }

    updates.lastUpdated = FieldValue.serverTimestamp();
    await docSnap.ref.update(updates);
    updatedCount++;
  }

  logger.info('bunnyStreamWebhook processed video docs', {
    videoGuid,
    mappedStatus,
    resolutions,
    matched: snap.size,
    updatedCount,
  });

  res.status(200).json({
    ok: true,
    matched: snap.size,
    updated: updatedCount,
    videoGuid,
    bunnyStatus: mappedStatus,
    resolutions,
  });
}

export const bunnyStreamWebhook = onRequest(
  { secrets: [bunnyStreamConfig], cors: false },
  async (req, res) => {
    try {
      await handleBunnyStreamWebhook(req, res);
    } catch (err) {
      logger.error('bunnyStreamWebhook failed:', err);
      res.status(500).json({ ok: false, error: 'Internal server error.' });
    }
  },
);
