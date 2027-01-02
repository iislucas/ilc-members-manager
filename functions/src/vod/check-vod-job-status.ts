/* check-vod-job-status.ts
 *
 * Admin-only Callable Cloud Function to query the GCP Transcoder API
 * (or inspect video document status) and update Firestore in real-time.
 */

import { onCall, HttpsError } from 'firebase-functions/v2/https';
import * as logger from 'firebase-functions/logger';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { assertAdmin, allowedOrigins } from '../common';
import { FirestoreCollection } from '../data-model/collections';
import { VideoItemFsDoc, VodStatus, firestoreDocToVideoItem } from '../data-model/vod';
import {
  bunnyStreamConfig,
  getBunnyVideo,
  mapBunnyApiStatusToVodStatus,
  parseBunnyResolutions,
  readBunnyStreamConfigSafe,
} from './bunny-stream';

export interface CheckVodJobStatusRequest {
  videoId: string;
}

export const checkVodJobStatus = onCall(
  { cors: allowedOrigins, secrets: [bunnyStreamConfig] },
  async (request) => {
    await assertAdmin(request);

    const data = request.data as CheckVodJobStatusRequest;
    if (!data || !data.videoId) {
      throw new HttpsError('invalid-argument', 'videoId is required.');
    }

    const db = admin.firestore();
    const videoRef = db.collection(FirestoreCollection.Videos).doc(data.videoId);
    const videoSnap = await videoRef.get();

    if (!videoSnap.exists) {
      throw new HttpsError('not-found', 'Video not found.');
    }

    const video = firestoreDocToVideoItem(videoSnap);
    let updatedStatus = video.vodStatus;
    let vodError: string | undefined = video.vodError;
    let updatedBunnyStatus = video.bunnyStatus;
    let updatedBunnyResolutions = video.bunnyResolutions;
    let updatedBunnyStorageSizeBytes = video.bunnyStorageSizeBytes;
    let updatedBunnyError = video.bunnyError;
    let updatedDurationSeconds = video.durationSeconds;
    const nowIso = new Date().toISOString();

    // If this video has a Bunny Stream video GUID and Bunny is configured, refresh live status
    const bunnyConfig = readBunnyStreamConfigSafe();
    if (video.bunnyVideoId && bunnyConfig) {
      try {
        const remote = await getBunnyVideo(bunnyConfig, video.bunnyVideoId);
        if (remote) {
          updatedBunnyStatus = mapBunnyApiStatusToVodStatus(remote.status);
          const parsedRes = parseBunnyResolutions(remote.availableResolutions);
          if (parsedRes.length > 0) {
            updatedBunnyResolutions = parsedRes;
          }
          if (typeof remote.storageSize === 'number' && remote.storageSize >= 0) {
            updatedBunnyStorageSizeBytes = remote.storageSize;
          }
          if (
            (!updatedDurationSeconds || updatedDurationSeconds <= 0) &&
            typeof remote.length === 'number' &&
            remote.length > 0
          ) {
            updatedDurationSeconds = Math.round(remote.length);
          }
          updatedBunnyError =
            updatedBunnyStatus === VodStatus.Failed
              ? remote.transcodingMessages?.find((m) => m.message?.trim())?.message?.trim() ||
                'Bunny Stream transcoding failed.'
              : '';

          if (!video.manifestUrl && video.bunnyUseForPlayback) {
            updatedStatus = updatedBunnyStatus;
            if (updatedBunnyError) {
              vodError = updatedBunnyError;
            }
          }
        }
      } catch (err) {
        logger.warn('Error querying Bunny Stream video status:', err);
      }
    }

    // If job is in progress and has a GCP job ID, check live status via Transcoder API
    if (
      video.vodJobId &&
      video.vodJobId.startsWith('projects/') &&
      (video.vodStatus === VodStatus.Transcoding || video.vodStatus === VodStatus.Queued)
    ) {
      try {
        if (
          process.env.NODE_ENV === 'production' ||
          process.env.ENABLE_GCP_TRANSCODER === 'true'
        ) {
          const { TranscoderServiceClient } = await import(
            '@google-cloud/video-transcoder'
          );
          const transcoderClient = new TranscoderServiceClient();
          const [job] = await transcoderClient.getJob({ name: video.vodJobId });

          if (job && job.state) {
            // GCP States: PROCESSING_STATE_UNSPECIFIED, PENDING, RUNNING, SUCCEEDED, FAILED
            if (job.state === 'SUCCEEDED') {
              updatedStatus = VodStatus.Ready;

              // Apply immutable cache-control to video segments and playlists in Cloud Storage
              try {
                const bucket = admin.storage().bucket();
                const [files] = await bucket.getFiles({ prefix: `vod/${data.videoId}/` });
                await Promise.all(
                  files.map(async (file) => {
                    const isPlaylist = file.name.endsWith('.m3u8');
                    const isSegment =
                      file.name.endsWith('.ts') ||
                      file.name.endsWith('.m4s') ||
                      file.name.endsWith('.mp4');
                    const cacheControl = isSegment
                      ? 'public, max-age=31536000, immutable'
                      : isPlaylist
                        ? 'public, max-age=3600'
                        : 'public, max-age=86400';
                    const contentType = isPlaylist
                      ? 'application/x-mpegURL'
                      : file.name.endsWith('.ts')
                        ? 'video/MP2T'
                        : 'video/mp4';

                    await file.setMetadata({
                      cacheControl,
                      contentType,
                    });
                  }),
                );
              } catch (storageErr) {
                logger.warn('Failed to update Cloud Storage cache headers for VOD files:', storageErr);
              }
            } else if (job.state === 'RUNNING') {
              updatedStatus = VodStatus.Transcoding;
            } else if (job.state === 'PENDING') {
              updatedStatus = VodStatus.Queued;
            } else if (job.state === 'FAILED') {
              updatedStatus = VodStatus.Failed;
              vodError = job.error?.message || 'Transcoding job failed.';
            }
          }
        }
      } catch (err) {
        logger.warn('Error querying GCP Transcoder job status:', err);
      }
    }

    const updatePayload: Partial<VideoItemFsDoc> = {
      vodStatus: updatedStatus,
      vodError: vodError || '',
      lastUpdated: FieldValue.serverTimestamp(),
    };
    if (video.bunnyVideoId) {
      if (updatedBunnyStatus) updatePayload.bunnyStatus = updatedBunnyStatus;
      if (updatedBunnyResolutions && updatedBunnyResolutions.length > 0) {
        updatePayload.bunnyResolutions = updatedBunnyResolutions;
      }
      if (typeof updatedBunnyStorageSizeBytes === 'number') {
        updatePayload.bunnyStorageSizeBytes = updatedBunnyStorageSizeBytes;
      }
      updatePayload.bunnyError = updatedBunnyError || '';
      if (updatedDurationSeconds && updatedDurationSeconds !== video.durationSeconds) {
        updatePayload.durationSeconds = updatedDurationSeconds;
      }
    }

    await videoRef.update(updatePayload);

    // Sync to source upload item if present
    if (video.sourceMemberDocId && video.sourceUploadDocId) {
      const uploadRef = db
        .collection('members')
        .doc(video.sourceMemberDocId)
        .collection('uploads')
        .doc(video.sourceUploadDocId);
      const uploadSnap = await uploadRef.get();
      if (uploadSnap.exists) {
        await uploadRef.update({
          vodStatus: updatedStatus,
          lastUpdated: nowIso,
        });
      }
    }

    return {
      success: true,
      videoId: data.videoId,
      vodStatus: updatedStatus,
      vodJobId: video.vodJobId || '',
      vodError: vodError || '',
      bunnyStatus: updatedBunnyStatus,
      bunnyResolutions: updatedBunnyResolutions,
      bunnyError: updatedBunnyError || '',
    };
  },
);
