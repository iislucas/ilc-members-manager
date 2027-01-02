/* scripts/bunny-migrate-videos.ts
 *
 * Safe, idempotent, staged migration & rollback CLI for moving VOD videos from
 * Firebase Storage (GCS) to Bunny Stream adaptive HLS.
 *
 * Every mutating action defaults to DRY-RUN unless `--commit` is passed.
 *
 * Modes:
 *   (default / --status)  Summarize migration progress & GCS footprint
 *   --import              Pull videos from Firebase Storage into Bunny Stream
 *                         with `bunnyUseForPlayback: false` (staged / zero user impact)
 *   --sync-status         Poll Bunny Stream API and update `bunnyStatus`,
 *                         `bunnyResolutions`, and `bunnyStorageSizeBytes` in Firestore
 *   --activate            Flip `bunnyUseForPlayback: true` for ready Bunny videos
 *   --rollback            Flip `bunnyUseForPlayback: false` (instant Firebase fallback;
 *                         skips Bunny-only videos with no Firebase `manifestUrl`)
 *   --cleanup-gcs         (Optional, post-soak) Delete verified raw GCS video files
 *                         after confirming Bunny playback is live and healthy
 *
 * Examples:
 *   # 1. Inspect current catalog & migration status (read-only)
 *   pnpm run bunny:migrate
 *
 *   # 2. Stage 2 canary videos in Bunny (regular users unaffected)
 *   pnpm run bunny:migrate -- --import --ids=vid1,vid2 --commit
 *
 *   # 3. Poll Bunny transcoding status until `ready`
 *   pnpm run bunny:migrate -- --sync-status --commit
 *
 *   # 4. Activate tested canary videos for all users
 *   pnpm run bunny:migrate -- --activate --ids=vid1,vid2 --commit
 *
 *   # 5. Instant rollback if needed
 *   pnpm run bunny:migrate -- --rollback --ids=vid1,vid2 --commit
 *
 *   # 6. Bulk stage remaining videos (largest files first, 50 at a time)
 *   pnpm run bunny:migrate -- --import --largest-first --limit=50 --commit
 */

import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { FirestoreCollection } from '../functions/src/data-model/collections';
import {
  VideoItem,
  VideoItemFsDoc,
  VodStatus,
  firestoreDocToVideoItem,
} from '../functions/src/data-model/vod';
import {
  BunnyStreamConfig,
  deleteBunnyVideo,
  fetchBunnyVideoFromUrl,
  getBunnyVideo,
  mapBunnyApiStatusToVodStatus,
  parseBunnyResolutions,
  parseBunnyStreamConfig,
} from '../functions/src/vod/bunny-stream';

const DEFAULT_PROJECT = 'ilc-paris-class-tracker';
const args = process.argv.slice(2);

function hasFlag(name: string): boolean {
  return args.includes(name);
}

function getArgValue(prefix: string): string | undefined {
  const found = args.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

const PROJECT_ID = getArgValue('--project=') || DEFAULT_PROJECT;
const BUCKET_NAME = getArgValue('--bucket=') || `${PROJECT_ID}.firebasestorage.app`;
const COMMIT = hasFlag('--commit');
const CONFIRM_DELETE_GCS = hasFlag('--confirm-delete-gcs');
const MODE_IMPORT = hasFlag('--import');
const MODE_SYNC = hasFlag('--sync-status');
const MODE_ACTIVATE = hasFlag('--activate');
const MODE_ROLLBACK = hasFlag('--rollback');
const MODE_CLEANUP_GCS = hasFlag('--cleanup-gcs');
const LARGEST_FIRST = hasFlag('--largest-first');
const RETRY_FAILED = hasFlag('--retry-failed');
const ALL_READY = hasFlag('--all-ready');
const ALL_ACTIVE = hasFlag('--all-active');
const ALL = hasFlag('--all');

const TARGET_IDS = (getArgValue('--ids=') || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const LIMIT = Number.parseInt(getArgValue('--limit=') || '0', 10) || 0;
const CONCURRENCY = Math.max(
  1,
  Math.min(10, Number.parseInt(getArgValue('--concurrency=') || '3', 10) || 3),
);

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx >= 2 ? 2 : 0)} ${units[idx]}`;
}

// Extracts the GCS object path from a Firebase Storage download URL or `gs://` URI
// belonging to `bucketName`. Returns `null` if the URL does not point to this bucket.
export function extractGcsObjectPath(url: string, bucketName: string): string | null {
  if (!url) return null;
  if (url.startsWith(`gs://${bucketName}/`)) {
    return url.slice(`gs://${bucketName}/`.length);
  }
  try {
    const parsed = new URL(url);
    if (parsed.hostname === 'firebasestorage.googleapis.com') {
      // /v0/b/<bucket>/o/<urlEncodedPath>
      const match = parsed.pathname.match(/^\/v0\/b\/([^/]+)\/o\/(.+)$/);
      if (match && decodeURIComponent(match[1]) === bucketName) {
        return decodeURIComponent(match[2]);
      }
    }
    if (parsed.hostname === 'storage.googleapis.com') {
      const prefix = `/${bucketName}/`;
      if (parsed.pathname.startsWith(prefix)) {
        return decodeURIComponent(parsed.pathname.slice(prefix.length));
      }
    }
  } catch {
    return null;
  }
  return null;
}

// Safety check: only allow GCS cleanup on actual raw video files, never thumbnails or spritesheets.
export function isDeletableVideoObjectPath(objectPath: string): boolean {
  const lower = objectPath.toLowerCase();
  if (
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.png') ||
    lower.endsWith('.webp') ||
    lower.includes('preview') ||
    lower.includes('sprite') ||
    lower.includes('thumb')
  ) {
    return false;
  }
  return (
    lower.endsWith('.mp4') ||
    lower.endsWith('.mov') ||
    lower.endsWith('.m4v') ||
    lower.endsWith('.webm') ||
    lower.endsWith('.mkv') ||
    lower.endsWith('/original')
  );
}

// Loads `BUNNY_STREAM_CONFIG` from `process.env.BUNNY_STREAM_CONFIG` first,
// falling back to Google Cloud Secret Manager (`BUNNY_STREAM_CONFIG:latest`).
async function loadBunnyConfig(): Promise<BunnyStreamConfig | null> {
  const fromEnv = parseBunnyStreamConfig(process.env['BUNNY_STREAM_CONFIG']);
  if (fromEnv) {
    return fromEnv;
  }

  try {
    const tokenRes = await admin.credential.applicationDefault().getAccessToken();
    const res = await fetch(
      `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(PROJECT_ID)}/secrets/BUNNY_STREAM_CONFIG/versions/latest:access`,
      {
        headers: {
          Authorization: `Bearer ${tokenRes.access_token}`,
          'x-goog-user-project': PROJECT_ID,
        },
      },
    );
    if (!res.ok) {
      return null;
    }
    const payload = (await res.json()) as { payload?: { data?: string } };
    const decoded = payload.payload?.data
      ? Buffer.from(payload.payload.data, 'base64').toString('utf8')
      : '';
    return parseBunnyStreamConfig(decoded);
  } catch {
    return null;
  }
}

async function resolveDownloadUrlForBunny(
  video: VideoItem,
  bucket: ReturnType<admin.storage.Storage['bucket']>,
): Promise<string | null> {
  const url = (video.manifestUrl || '').trim();
  if (!url) return null;

  // Firebase Storage download URLs with `alt=media&token=...` are already directly
  // fetchable by Bunny's pull workers without needing IAM signBlob permissions.
  if (url.startsWith('https://') && (!url.includes('firebasestorage.googleapis.com') || url.includes('token='))) {
    return url;
  }

  // Otherwise generate a temporary 6-hour GCS signed URL.
  const objectPath = extractGcsObjectPath(url, bucket.name);
  if (!objectPath) return null;
  const [signedUrl] = await bucket.file(objectPath).getSignedUrl({
    version: 'v4',
    action: 'read',
    expires: Date.now() + 6 * 60 * 60 * 1000,
  });
  return signedUrl;
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

function filterByTargetIds(videos: VideoItem[]): VideoItem[] {
  if (TARGET_IDS.length === 0) return videos;
  const set = new Set(TARGET_IDS);
  return videos.filter((v) => set.has(v.docId));
}

function printStatusSummary(videos: VideoItem[]): void {
  const withManifest = videos.filter((v) => Boolean(v.manifestUrl));
  const notMigrated = videos.filter((v) => !v.bunnyVideoId && Boolean(v.manifestUrl));
  const queuedOrEncoding = videos.filter(
    (v) =>
      Boolean(v.bunnyVideoId) &&
      (v.bunnyStatus === VodStatus.Queued || v.bunnyStatus === VodStatus.Transcoding),
  );
  const stagedReady = videos.filter(
    (v) => Boolean(v.bunnyVideoId) && v.bunnyStatus === VodStatus.Ready && !v.bunnyUseForPlayback,
  );
  const activeBunny = videos.filter(
    (v) => Boolean(v.bunnyVideoId) && v.bunnyStatus === VodStatus.Ready && v.bunnyUseForPlayback,
  );
  const failed = videos.filter((v) => Boolean(v.bunnyVideoId) && v.bunnyStatus === VodStatus.Failed);

  const totalGcsBytes = withManifest.reduce((sum, v) => sum + (v.originalSize || 0), 0);
  const totalBunnyBytes = videos.reduce((sum, v) => sum + (v.bunnyStorageSizeBytes || 0), 0);

  console.log(`\n=== Bunny Stream VOD Migration Status (${PROJECT_ID}) ===`);
  console.log(`Total catalog videos:       ${videos.length}`);
  console.log(`  Not yet in Bunny:         ${notMigrated.length}`);
  console.log(`  Queued / Transcoding:     ${queuedOrEncoding.length}`);
  console.log(`  Staged & Ready (canary):  ${stagedReady.length}`);
  console.log(`  Live on Bunny (active):   ${activeBunny.length}`);
  console.log(`  Failed in Bunny:          ${failed.length}`);
  console.log(`Recorded GCS source size:   ${formatBytes(totalGcsBytes)}`);
  console.log(`Recorded Bunny HLS size:    ${formatBytes(totalBunnyBytes)}`);

  if (stagedReady.length > 0) {
    console.log('\nStaged canary videos ready to test (open with ?source=bunny as admin):');
    for (const v of stagedReady.slice(0, 10)) {
      const resLabel = v.bunnyResolutions?.length ? ` [${v.bunnyResolutions.join(', ')}]` : '';
      console.log(`  - ${v.docId} | ${v.title}${resLabel}`);
    }
  }

  if (notMigrated.length > 0) {
    const largest = [...notMigrated]
      .sort((a, b) => (b.originalSize || 0) - (a.originalSize || 0))
      .slice(0, 5);
    console.log('\nTop 5 largest unmigrated videos:');
    for (const v of largest) {
      console.log(`  - ${v.docId} | ${formatBytes(v.originalSize || 0)} | ${v.title}`);
    }
  }
  console.log('');
}

async function runImport(
  db: admin.firestore.Firestore,
  bucket: ReturnType<admin.storage.Storage['bucket']>,
  videos: VideoItem[],
  config: BunnyStreamConfig,
): Promise<void> {
  const scoped = filterByTargetIds(videos);
  let skippedHlsCount = 0;

  let candidates = scoped.filter((v) => {
    if (!v.manifestUrl) return false;
    if (v.manifestUrl.includes('.m3u8')) {
      skippedHlsCount++;
      return false;
    }
    if (!v.bunnyVideoId) return true;
    return RETRY_FAILED && v.bunnyStatus === VodStatus.Failed;
  });

  if (skippedHlsCount > 0) {
    console.log(`[IMPORT] Skipped ${skippedHlsCount} video(s) whose manifestUrl is already an .m3u8 playlist.`);
  }

  if (LARGEST_FIRST) {
    candidates.sort((a, b) => (b.originalSize || 0) - (a.originalSize || 0));
  }
  if (LIMIT > 0) {
    candidates = candidates.slice(0, LIMIT);
  }

  console.log(
    `\n[IMPORT] ${candidates.length} video(s) selected (${COMMIT ? 'COMMIT' : 'DRY-RUN'}, concurrency=${CONCURRENCY})`,
  );
  if (candidates.length === 0) return;

  let queued = 0;
  let errors = 0;

  await runWithConcurrency(candidates, CONCURRENCY, async (video, idx) => {
    const prefix = `[${idx + 1}/${candidates.length}] ${video.docId} (${formatBytes(video.originalSize || 0)})`;
    const downloadUrl = await resolveDownloadUrlForBunny(video, bucket);
    if (!downloadUrl) {
      console.warn(`${prefix} SKIP — could not resolve downloadable source URL.`);
      return;
    }

    if (!COMMIT) {
      console.log(`${prefix} DRY-RUN -> would fetch into Bunny library ${config.libraryId}: "${video.title}"`);
      return;
    }

    try {
      // On --retry-failed, best-effort remove the previous failed Bunny entry to avoid orphans.
      if (video.bunnyVideoId && video.bunnyStatus === VodStatus.Failed) {
        try {
          await deleteBunnyVideo(config, video.bunnyVideoId);
        } catch (delErr) {
          console.warn(
            `${prefix} WARN — failed to delete previous failed Bunny video ${video.bunnyVideoId}:`,
            delErr instanceof Error ? delErr.message : delErr,
          );
        }
      }

      const fetchRes = await fetchBunnyVideoFromUrl(config, {
        url: downloadUrl,
        title: video.title || video.docId,
      });
      if (!fetchRes.id) {
        throw new Error(`Bunny fetch response missing video id: ${JSON.stringify(fetchRes)}`);
      }
      const updates: Partial<VideoItemFsDoc> = {
        bunnyVideoId: fetchRes.id,
        bunnyLibraryId: config.libraryId,
        bunnyStatus: VodStatus.Queued,
        bunnyUseForPlayback: false, // Staged: zero impact on regular users until activated
        bunnyMigratedAt: new Date().toISOString(),
        bunnyError: '',
        lastUpdated: FieldValue.serverTimestamp(),
      };
      await db.collection(FirestoreCollection.Videos).doc(video.docId).update(updates);
      queued++;
      console.log(`${prefix} QUEUED -> bunnyVideoId=${fetchRes.id} (staged)`);
    } catch (err) {
      errors++;
      console.error(`${prefix} ERROR:`, err instanceof Error ? err.message : err);
    }
  });

  console.log(`\n[IMPORT] Done. Queued=${queued}, Errors=${errors}`);
  if (COMMIT && queued > 0) {
    console.log(
      'Next step: wait ~1-3 minutes for Bunny transcoding, then run:\n  pnpm run bunny:migrate -- --sync-status --commit',
    );
  }
}

async function runSyncStatus(
  db: admin.firestore.Firestore,
  videos: VideoItem[],
  config: BunnyStreamConfig,
): Promise<void> {
  const candidates = filterByTargetIds(videos).filter((v) => {
    if (!v.bunnyVideoId) return false;
    if (ALL || TARGET_IDS.length > 0) return true;
    return v.bunnyStatus !== VodStatus.Ready;
  });

  console.log(
    `\n[SYNC-STATUS] Checking ${candidates.length} Bunny video(s) (${COMMIT ? 'COMMIT' : 'DRY-RUN'})`,
  );
  if (candidates.length === 0) return;

  let ready = 0;
  let transcoding = 0;
  let failed = 0;
  let errors = 0;

  await runWithConcurrency(candidates, CONCURRENCY, async (video, idx) => {
    const prefix = `[${idx + 1}/${candidates.length}] ${video.docId} (${video.bunnyVideoId})`;
    try {
      const remote = await getBunnyVideo(config, video.bunnyVideoId!);
      if (!remote) {
        console.warn(`${prefix} NOT FOUND in Bunny Stream`);
        return;
      }

      const mapped = mapBunnyApiStatusToVodStatus(remote.status);
      const resolutions = parseBunnyResolutions(remote.availableResolutions);
      const bunnyError =
        mapped === VodStatus.Failed
          ? remote.transcodingMessages?.find((m) => m.message?.trim())?.message?.trim() ||
            'Bunny Stream transcoding failed.'
          : '';

      if (mapped === VodStatus.Ready) ready++;
      else if (mapped === VodStatus.Failed) failed++;
      else transcoding++;

      console.log(
        `${prefix} status=${mapped} (${remote.encodeProgress ?? 0}%) res=[${resolutions.join(',')}] size=${formatBytes(remote.storageSize || 0)}`,
      );

      if (!COMMIT) return;

      const updates: Partial<VideoItemFsDoc> = {
        bunnyLibraryId: config.libraryId,
        bunnyStatus: mapped,
        bunnyError,
        lastUpdated: FieldValue.serverTimestamp(),
      };
      if (resolutions.length > 0) {
        updates.bunnyResolutions = resolutions;
      }
      if (typeof remote.storageSize === 'number' && remote.storageSize >= 0) {
        updates.bunnyStorageSizeBytes = remote.storageSize;
      }
      if (
        (!video.durationSeconds || video.durationSeconds <= 0) &&
        typeof remote.length === 'number' &&
        remote.length > 0
      ) {
        updates.durationSeconds = Math.round(remote.length);
      }
      await db.collection(FirestoreCollection.Videos).doc(video.docId).update(updates);
    } catch (err) {
      errors++;
      console.error(`${prefix} ERROR:`, err instanceof Error ? err.message : err);
    }
  });

  console.log(
    `\n[SYNC-STATUS] Done. Ready=${ready}, InProgress=${transcoding}, Failed=${failed}, Errors=${errors}`,
  );
}

export function selectRollbackCandidates(videos: VideoItem[]): {
  eligible: VideoItem[];
  skippedNoFallback: VideoItem[];
} {
  const eligible: VideoItem[] = [];
  const skippedNoFallback: VideoItem[] = [];
  for (const v of videos) {
    if (!v.bunnyUseForPlayback) continue;
    if (v.manifestUrl) {
      eligible.push(v);
    } else {
      skippedNoFallback.push(v);
    }
  }
  return { eligible, skippedNoFallback };
}

async function runActivateOrRollback(
  db: admin.firestore.Firestore,
  videos: VideoItem[],
  activate: boolean,
): Promise<void> {
  const label = activate ? 'ACTIVATE' : 'ROLLBACK';
  if (TARGET_IDS.length === 0 && !(activate ? ALL_READY : ALL)) {
    throw new Error(
      `--${activate ? 'activate' : 'rollback'} requires either --ids=id1,id2 or ${activate ? '--all-ready' : '--all'}.`,
    );
  }

  const scoped = filterByTargetIds(videos);
  let candidates: VideoItem[];
  if (activate) {
    candidates = scoped.filter(
      (v) => Boolean(v.bunnyVideoId) && v.bunnyStatus === VodStatus.Ready && !v.bunnyUseForPlayback,
    );
  } else {
    const { eligible, skippedNoFallback } = selectRollbackCandidates(scoped);
    candidates = eligible;
    if (skippedNoFallback.length > 0) {
      console.warn(
        `\n[ROLLBACK] WARNING: Skipping ${skippedNoFallback.length} Bunny-only video(s) with no Firebase manifestUrl (cannot roll back after GCS cleanup):`,
      );
      for (const s of skippedNoFallback.slice(0, 10)) {
        console.warn(`  - ${s.docId} (${s.title})`);
      }
    }
  }

  console.log(
    `\n[${label}] ${candidates.length} video(s) eligible (${COMMIT ? 'COMMIT' : 'DRY-RUN'})`,
  );
  for (const v of candidates) {
    if (!COMMIT) {
      console.log(`  DRY-RUN -> ${v.docId} (${v.title}) => bunnyUseForPlayback=${activate}`);
      continue;
    }
    const updates: Partial<VideoItemFsDoc> = {
      bunnyUseForPlayback: activate,
      lastUpdated: FieldValue.serverTimestamp(),
    };
    await db.collection(FirestoreCollection.Videos).doc(v.docId).update(updates);
    console.log(`  UPDATED -> ${v.docId} (${v.title}) => bunnyUseForPlayback=${activate}`);
  }
}

async function runCleanupGcs(
  db: admin.firestore.Firestore,
  bucket: ReturnType<admin.storage.Storage['bucket']>,
  videos: VideoItem[],
  config: BunnyStreamConfig,
): Promise<void> {
  if (TARGET_IDS.length === 0 && !ALL_ACTIVE) {
    throw new Error('--cleanup-gcs requires either --ids=id1,id2 or --all-active.');
  }

  // Count how many catalog docs reference each GCS object path so shared objects are never deleted prematurely.
  const objectRefCounts = new Map<string, number>();
  for (const v of videos) {
    const objPath = extractGcsObjectPath(v.manifestUrl || '', bucket.name);
    if (objPath) {
      objectRefCounts.set(objPath, (objectRefCounts.get(objPath) || 0) + 1);
    }
  }

  const candidates = filterByTargetIds(videos).filter(
    (v) =>
      Boolean(v.manifestUrl) &&
      Boolean(v.bunnyVideoId) &&
      v.bunnyUseForPlayback === true &&
      v.bunnyStatus === VodStatus.Ready,
  );

  console.log(
    `\n[CLEANUP-GCS] ${candidates.length} active Bunny video(s) still have a GCS manifestUrl.`,
  );
  if (COMMIT && !CONFIRM_DELETE_GCS) {
    throw new Error(
      'Refusing to delete GCS files without BOTH --commit AND --confirm-delete-gcs.',
    );
  }

  let deletedCount = 0;
  let errors = 0;
  let reclaimedBytes = 0;

  for (const v of candidates) {
    try {
      const objectPath = extractGcsObjectPath(v.manifestUrl, bucket.name);
      if (!objectPath || !isDeletableVideoObjectPath(objectPath)) {
        console.warn(`  SKIP ${v.docId} — manifestUrl is not a deletable raw GCS video path.`);
        continue;
      }

      const refCount = objectRefCounts.get(objectPath) || 0;
      if (refCount > 1) {
        console.warn(
          `  SKIP ${v.docId} — GCS object ${objectPath} is referenced by ${refCount} catalog docs.`,
        );
        continue;
      }

      // Live verification against Bunny API before deleting any GCS source bytes
      const remote = await getBunnyVideo(config, v.bunnyVideoId!);
      const remoteResolutions = parseBunnyResolutions(remote?.availableResolutions);
      if (!remote || remote.status !== 4 || remoteResolutions.length === 0) {
        console.warn(
          `  SKIP ${v.docId} — Bunny verification failed (status=${remote?.status}, resolutions=${remoteResolutions.join(',')}).`,
        );
        continue;
      }

      const file = bucket.file(objectPath);
      const [exists] = await file.exists();
      if (!exists) {
        console.log(`  ALREADY GONE ${v.docId} (${objectPath})`);
        if (COMMIT) {
          const updates: Partial<VideoItemFsDoc> = {
            manifestUrl: '',
            lastUpdated: FieldValue.serverTimestamp(),
          };
          await db.collection(FirestoreCollection.Videos).doc(v.docId).update(updates);
        }
        continue;
      }

      const [meta] = await file.getMetadata();
      const sizeBytes = Number(meta.size || 0);

      if (!COMMIT) {
        console.log(
          `  DRY-RUN -> would delete gs://${bucket.name}/${objectPath} (${formatBytes(sizeBytes)}) [Bunny verified: ${remoteResolutions.join(',')}]`,
        );
        reclaimedBytes += sizeBytes;
        continue;
      }

      await file.delete();
      const updates: Partial<VideoItemFsDoc> = {
        manifestUrl: '',
        lastUpdated: FieldValue.serverTimestamp(),
      };
      await db.collection(FirestoreCollection.Videos).doc(v.docId).update(updates);
      deletedCount++;
      reclaimedBytes += sizeBytes;
      console.log(`  DELETED gs://${bucket.name}/${objectPath} (${formatBytes(sizeBytes)})`);
    } catch (err) {
      errors++;
      console.error(`  ERROR ${v.docId}:`, err instanceof Error ? err.message : err);
    }
  }

  console.log(
    `\n[CLEANUP-GCS] Done. ${COMMIT ? `Deleted=${deletedCount}` : 'Dry-run reclaimable'}, Errors=${errors}, Total=${formatBytes(reclaimedBytes)}`,
  );
}

async function main(): Promise<void> {
  const activeModes = [
    MODE_IMPORT && '--import',
    MODE_SYNC && '--sync-status',
    MODE_ACTIVATE && '--activate',
    MODE_ROLLBACK && '--rollback',
    MODE_CLEANUP_GCS && '--cleanup-gcs',
  ].filter(Boolean) as string[];

  if (activeModes.length > 1) {
    throw new Error(`Specify at most one mode flag at a time (got: ${activeModes.join(', ')}).`);
  }

  if (!admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.applicationDefault(),
      projectId: PROJECT_ID,
      storageBucket: BUCKET_NAME,
    });
  }

  const db = admin.firestore();
  const bucket = admin.storage().bucket(BUCKET_NAME);
  const snap = await db.collection(FirestoreCollection.Videos).get();
  const videos = snap.docs.map((d) => firestoreDocToVideoItem(d));

  if (activeModes.length === 0) {
    printStatusSummary(videos);
    return;
  }

  if (MODE_ACTIVATE) {
    await runActivateOrRollback(db, videos, true);
    return;
  }
  if (MODE_ROLLBACK) {
    await runActivateOrRollback(db, videos, false);
    return;
  }

  const config = await loadBunnyConfig();
  if (!config) {
    throw new Error(
      'BUNNY_STREAM_CONFIG is not configured. Set the BUNNY_STREAM_CONFIG env var or Secret Manager secret first (see docs/bunny-stream-migration.md).',
    );
  }

  if (MODE_IMPORT) {
    await runImport(db, bucket, videos, config);
  } else if (MODE_SYNC) {
    await runSyncStatus(db, videos, config);
  } else if (MODE_CLEANUP_GCS) {
    await runCleanupGcs(db, bucket, videos, config);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('\nERROR:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
