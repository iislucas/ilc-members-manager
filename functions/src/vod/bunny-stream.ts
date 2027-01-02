/* bunny-stream.ts
 *
 * Bunny Stream API client, HLS directory-token signer, and playback resolver.
 *
 * Configuration is stored in a single Cloud Secret Manager JSON secret
 * (`BUNNY_STREAM_CONFIG`) to avoid per-secret billing overhead and keep
 * credentials atomic:
 *
 * {
 *   "libraryId": "123456",
 *   "apiKey": "<stream-library-api-key>",
 *   "cdnHostname": "vz-xxxxxxxx-xxx.b-cdn.net",
 *   "tokenAuthKey": "<pull-zone-token-auth-key>",   // optional; enables HS256 path tokens
 *   "webhookSecret": "<random-shared-secret>",       // optional; protects bunnyStreamWebhook
 *   "collectionId": "<optional-collection-guid>",    // optional
 *   "tokenTtlSeconds": 21600,                        // optional; defaults to 6 hours
 *   "useForNewUploads": false                        // optional; enable Bunny on new uploads
 * }
 *
 * When `BUNNY_STREAM_CONFIG` is empty or `{}` (before Bunny is configured),
 * `parseBunnyStreamConfig()` returns `null` and all playback/upload/delete
 * paths fall back transparently to Firebase Storage with zero user impact.
 */

import * as crypto from 'node:crypto';
import { defineSecret } from 'firebase-functions/params';
import { VideoItem, VodStatus } from '../data-model/vod';

export const bunnyStreamConfig = defineSecret('BUNNY_STREAM_CONFIG');

export const DEFAULT_BUNNY_TOKEN_TTL_SECONDS = 6 * 60 * 60; // 6 hours
export const BUNNY_STREAM_API_BASE = 'https://video.bunnycdn.com';

export type PlaybackSource = 'bunny' | 'firebase';
export type PreferredPlaybackSource = 'auto' | PlaybackSource;

export interface BunnyStreamConfig {
  libraryId: string;
  apiKey: string;
  cdnHostname: string;
  tokenAuthKey?: string;
  webhookSecret?: string;
  collectionId?: string;
  tokenTtlSeconds: number;
  useForNewUploads: boolean;
}

export interface BunnyVideoApiResponse {
  videoLibraryId: number;
  guid: string;
  title: string;
  /**
   * Bunny Stream REST API status enum:
   * 0 = Created, 1 = Uploaded, 2 = Processing, 3 = Transcoding,
   * 4 = Finished, 5 = Error, 6 = UploadFailed.
   */
  status: number;
  encodeProgress?: number;
  length?: number;
  storageSize?: number;
  availableResolutions?: string | null;
  thumbnailFileName?: string | null;
  transcodingMessages?: Array<{
    timeStamp?: string;
    level?: number;
    issueCode?: number;
    message?: string;
    value?: string;
  }>;
}

export interface BunnyFetchVideoResponse {
  success: boolean;
  message?: string;
  statusCode?: number;
  id?: string;
}

type FetchLike = typeof fetch;

/** Normalizes a CDN hostname (strips protocol and slashes). */
export function normalizeCdnHostname(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
}

/**
 * Parses the JSON stored in `BUNNY_STREAM_CONFIG`. Returns `null` when
 * unconfigured (empty string, `{}` or missing required library fields).
 */
export function parseBunnyStreamConfig(raw?: string | null): BunnyStreamConfig | null {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed === '{}') {
    return null;
  }
  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(trimmed);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return null;
    }
    parsed = obj as Record<string, unknown>;
  } catch {
    return null;
  }

  const libraryId = String(parsed['libraryId'] ?? '').trim();
  const apiKey = String(parsed['apiKey'] ?? '').trim();
  const cdnHostname = normalizeCdnHostname(String(parsed['cdnHostname'] ?? ''));

  if (!libraryId || !apiKey || !cdnHostname) {
    return null;
  }

  const tokenAuthKey = String(parsed['tokenAuthKey'] ?? '').trim() || undefined;
  const webhookSecret = String(parsed['webhookSecret'] ?? '').trim() || undefined;
  const collectionId = String(parsed['collectionId'] ?? '').trim() || undefined;
  const rawTtl = Number(parsed['tokenTtlSeconds']);
  const tokenTtlSeconds =
    Number.isFinite(rawTtl) && rawTtl >= 60 ? Math.floor(rawTtl) : DEFAULT_BUNNY_TOKEN_TTL_SECONDS;
  const useForNewUploads = parsed['useForNewUploads'] === true;

  return {
    libraryId,
    apiKey,
    cdnHostname,
    tokenAuthKey,
    webhookSecret,
    collectionId,
    tokenTtlSeconds,
    useForNewUploads,
  };
}

/**
 * Reads `BUNNY_STREAM_CONFIG` safely at runtime (never throws if the secret
 * has not been bound in local dev or unit tests).
 */
export function readBunnyStreamConfigSafe(): BunnyStreamConfig | null {
  try {
    const raw = bunnyStreamConfig.value() || process.env['BUNNY_STREAM_CONFIG'] || '';
    return parseBunnyStreamConfig(raw);
  } catch {
    return parseBunnyStreamConfig(process.env['BUNNY_STREAM_CONFIG'] || '');
  }
}

/**
 * Generates a Bunny Stream HLS playlist URL, signed with Bunny CDN's official
 * Advanced Token Authentication path-based directory token (`HS256-`) when
 * `securityKey` is configured.
 *
 * Placing `bcdn_token=...` in the URL path allows HLS players (`hls.js` and
 * native Apple Safari HLS) to resolve relative variant playlists (`720p/video.m3u8`)
 * and `.ts` segments automatically without re-signing each segment.
 *
 * Matches `BunnyWay/BunnyCDN.TokenAuthentication/nodejs/token.js` (`isDirectory: true`).
 */
export function signBunnyHlsUrl(options: {
  cdnHostname: string;
  videoGuid: string;
  securityKey?: string;
  expirationSeconds?: number;
  expiresAt?: number;
  ignoreParams?: boolean;
  tokenReferer?: string;
}): string {
  const host = normalizeCdnHostname(options.cdnHostname);
  const guid = options.videoGuid.trim().replace(/^\/+|\/+$/g, '');
  if (!host || !guid) {
    throw new Error('cdnHostname and videoGuid are required to build a Bunny HLS URL.');
  }

  const playlistPath = `/${guid}/playlist.m3u8`;
  const securityKey = (options.securityKey || '').trim();
  if (!securityKey) {
    return `https://${host}${playlistPath}`;
  }

  const ttl =
    typeof options.expirationSeconds === 'number' && options.expirationSeconds >= 0
      ? Math.floor(options.expirationSeconds)
      : DEFAULT_BUNNY_TOKEN_TTL_SECONDS;
  const expires =
    typeof options.expiresAt === 'number'
      ? String(Math.floor(options.expiresAt))
      : String(Math.floor(Date.now() / 1000) + ttl);

  const pathAllowed = `/${guid}/`;
  const parameters: Record<string, string> = {
    token_path: pathAllowed,
  };
  if (options.ignoreParams) {
    parameters['token_ignore_params'] = 'true';
  }
  if (options.tokenReferer && options.tokenReferer.trim()) {
    parameters['token_referer'] = options.tokenReferer.trim();
  }

  const sortedEntries = Object.entries(parameters).sort(([a], [b]) => a.localeCompare(b));
  const signingData = sortedEntries.map(([k, v]) => `${k}=${v}`).join('&');
  const urlData = sortedEntries
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');

  // Official Bunny Advanced Token Auth HMAC payload order:
  // signaturePath + expires + ipBytes (empty when not IP-locked) + signingData.
  const hmac = crypto.createHmac('sha256', securityKey);
  hmac.update(pathAllowed);
  hmac.update(expires);
  hmac.update(signingData);
  const digest = hmac.digest();

  const token =
    'HS256-' +
    digest
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

  const tail = urlData ? `&${urlData}` : '';
  return `https://${host}/bcdn_token=${token}${tail}&expires=${expires}${playlistPath}`;
}

/**
 * Resolves the effective playback URL and source (`bunny` vs `firebase`) for an
 * authorized playback session.
 *
 * - Regular users only receive Bunny HLS when `video.bunnyVideoId` is set,
 *   `video.bunnyStatus === VodStatus.Ready`, and `video.bunnyUseForPlayback === true`.
 * - Admins may pass `preferredSource: 'bunny'` to test a staged (`bunnyUseForPlayback: false`)
 *   Bunny video live in the portal without affecting any non-admin users, or
 *   `preferredSource: 'firebase'` to compare against the original Firebase Storage file.
 */
export function resolveVideoPlaybackManifest(
  video: Pick<VideoItem, 'manifestUrl' | 'bunnyVideoId' | 'bunnyStatus' | 'bunnyUseForPlayback'>,
  config: BunnyStreamConfig | null,
  options?: {
    isAdmin?: boolean;
    preferredSource?: PreferredPlaybackSource;
    expiresAt?: number;
  },
): {
  manifestUrl: string;
  playbackSource: PlaybackSource;
  hasBunnyStream: boolean;
} {
  const bunnyGuid = (video.bunnyVideoId || '').trim();
  const hasBunnyStream = Boolean(bunnyGuid && config);
  const isAdmin = Boolean(options?.isAdmin);
  const preferred: PreferredPlaybackSource = isAdmin ? (options?.preferredSource || 'auto') : 'auto';

  const canUseBunnyForAuto = Boolean(
    hasBunnyStream && video.bunnyUseForPlayback && video.bunnyStatus === VodStatus.Ready,
  );
  const adminForcedBunny = Boolean(
    hasBunnyStream && isAdmin && preferred === 'bunny',
  );
  const adminForcedFirebase = Boolean(
    isAdmin && preferred === 'firebase' && video.manifestUrl,
  );

  if (!adminForcedFirebase && (adminForcedBunny || canUseBunnyForAuto) && config) {
    return {
      manifestUrl: signBunnyHlsUrl({
        cdnHostname: config.cdnHostname,
        videoGuid: bunnyGuid,
        securityKey: config.tokenAuthKey,
        expirationSeconds: config.tokenTtlSeconds,
        expiresAt: options?.expiresAt,
      }),
      playbackSource: 'bunny',
      hasBunnyStream: true,
    };
  }

  return {
    manifestUrl: video.manifestUrl,
    playbackSource: 'firebase',
    hasBunnyStream,
  };
}

/** Parses Bunny's comma-separated `availableResolutions` string (e.g. "360p,480p,720p,1080p"). */
export function parseBunnyResolutions(raw?: string | null): string[] {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((r) => r.trim())
    .filter((r) => r.length > 0);
}

/** Maps Bunny Stream REST API `GET /videos/{guid}` status codes to `VodStatus`. */
export function mapBunnyApiStatusToVodStatus(status: number): VodStatus {
  switch (status) {
    case 0: // Created
    case 1: // Uploaded
      return VodStatus.Queued;
    case 2: // Processing
    case 3: // Transcoding (keep Transcoding until Finished so all resolutions are ready)
      return VodStatus.Transcoding;
    case 4: // Finished
      return VodStatus.Ready;
    case 5: // Error
    case 6: // UploadFailed
      return VodStatus.Failed;
    default:
      return VodStatus.Transcoding;
  }
}

/** Creates a SHA-256 hex TUS resumable upload signature for direct browser-to-Bunny uploads. */
export function createBunnyTusUploadSignature(
  config: Pick<BunnyStreamConfig, 'libraryId' | 'apiKey'>,
  videoGuid: string,
  expirationUnixSeconds: number,
): string {
  const payload = `${config.libraryId}${config.apiKey}${expirationUnixSeconds}${videoGuid}`;
  return crypto.createHash('sha256').update(payload).digest('hex');
}

/** Timing-safe verification of the optional Bunny webhook query secret. */
export function verifyBunnyWebhookSecret(
  expectedSecret: string | undefined,
  providedSecret: string | undefined,
): boolean {
  const expected = (expectedSecret || '').trim();
  if (!expected) {
    return true;
  }
  const provided = (providedSecret || '').trim();
  if (!provided) {
    return false;
  }
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/** Creates an empty Bunny Stream video entry (used before TUS upload or fetch). */
export async function createBunnyVideo(
  config: BunnyStreamConfig,
  title: string,
  options?: { collectionId?: string; fetchImpl?: FetchLike },
): Promise<BunnyVideoApiResponse> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const body: Record<string, string> = { title: title.trim() || 'Untitled Video' };
  const collectionId = options?.collectionId ?? config.collectionId;
  if (collectionId) {
    body['collectionId'] = collectionId;
  }

  const res = await fetchFn(
    `${BUNNY_STREAM_API_BASE}/library/${encodeURIComponent(config.libraryId)}/videos`,
    {
      method: 'POST',
      headers: {
        AccessKey: config.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    },
  );

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Bunny createVideo failed (${res.status}): ${text.slice(0, 300)}`);
  }

  return (await res.json()) as BunnyVideoApiResponse;
}

/**
 * Tells Bunny Stream to pull a video directly from a remote URL (e.g. Firebase Storage)
 * and automatically transcode it into multi-bitrate HLS.
 */
export async function fetchBunnyVideoFromUrl(
  config: BunnyStreamConfig,
  params: {
    url: string;
    title?: string;
    collectionId?: string;
    headers?: Record<string, string>;
  },
  fetchImpl: FetchLike = fetch,
): Promise<BunnyFetchVideoResponse> {
  const qs = new URLSearchParams();
  const collectionId = params.collectionId ?? config.collectionId;
  if (collectionId) {
    qs.set('collectionId', collectionId);
  }
  const querySuffix = qs.toString() ? `?${qs.toString()}` : '';
  const body: Record<string, unknown> = {
    url: params.url,
  };
  if (params.title) {
    body['title'] = params.title;
  }
  if (params.headers) {
    body['headers'] = params.headers;
  }

  const res = await fetchImpl(
    `${BUNNY_STREAM_API_BASE}/library/${encodeURIComponent(config.libraryId)}/videos/fetch${querySuffix}`,
    {
      method: 'POST',
      headers: {
        AccessKey: config.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    },
  );

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Bunny fetchVideo failed (${res.status}): ${text.slice(0, 300)}`);
  }

  return (await res.json()) as BunnyFetchVideoResponse;
}

/** Retrieves authoritative metadata and transcoding progress for a Bunny Stream video. */
export async function getBunnyVideo(
  config: BunnyStreamConfig,
  videoGuid: string,
  fetchImpl: FetchLike = fetch,
): Promise<BunnyVideoApiResponse | null> {
  const res = await fetchImpl(
    `${BUNNY_STREAM_API_BASE}/library/${encodeURIComponent(config.libraryId)}/videos/${encodeURIComponent(videoGuid)}`,
    {
      method: 'GET',
      headers: {
        AccessKey: config.apiKey,
        Accept: 'application/json',
      },
    },
  );

  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Bunny getVideo failed (${res.status}): ${text.slice(0, 300)}`);
  }

  return (await res.json()) as BunnyVideoApiResponse;
}

/** Deletes a video from Bunny Stream (treats 404 as already deleted). */
export async function deleteBunnyVideo(
  config: BunnyStreamConfig,
  videoGuid: string,
  fetchImpl: FetchLike = fetch,
): Promise<boolean> {
  const res = await fetchImpl(
    `${BUNNY_STREAM_API_BASE}/library/${encodeURIComponent(config.libraryId)}/videos/${encodeURIComponent(videoGuid)}`,
    {
      method: 'DELETE',
      headers: {
        AccessKey: config.apiKey,
        Accept: 'application/json',
      },
    },
  );

  if (res.status === 404) {
    return false;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Bunny deleteVideo failed (${res.status}): ${text.slice(0, 300)}`);
  }

  return true;
}
