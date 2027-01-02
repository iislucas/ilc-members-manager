/* get-playback-session.ts
 *
 * Callable Cloud Function to verify user entitlements and generate an authorized
 * video streaming playback session.
 *
 * Checks access against:
 * 1. Admin status
 * 2. Public access tier
 * 3. Individual video grants (Stripe one-off purchases or admin grants)
 * 4. Active ILC Membership (for MembersOnly tier)
 * 5. Active Instructor License (for InstructorsOnly tier)
 * 6. Active Class Video Library Subscription (for ClassVideoSubscribers tier)
 */

import { onCall, HttpsError } from 'firebase-functions/v2/https';
import * as logger from 'firebase-functions/logger';
import * as admin from 'firebase-admin';
import { allowedOrigins, getMemberByEmail, hasActiveMembership, isActiveInstructor, verifiedAuthEmail } from '../common';
import { FirestoreCollection } from '../data-model/collections';
import { Member } from '../data-model/members';
import { ACL } from '../data-model/system';
import {
  VideoItem,
  VodAccessTier,
  VodPlaybackSource,
  VodPreferredPlaybackSource,
  VodStatus,
  firestoreDocToVideoItem,
  isVideoGrantActive,
} from '../data-model/vod';
import {
  BunnyStreamConfig,
  bunnyStreamConfig,
  readBunnyStreamConfigSafe,
  resolveVideoPlaybackManifest,
} from './bunny-stream';

export interface GetPlaybackSessionRequest {
  videoId: string;
  // Optional playback source override for admins canary-testing Bunny Stream
  // (`'bunny'` or `'firebase'`). Ignored for non-admin callers.
  preferredSource?: VodPreferredPlaybackSource;
}

export interface GetPlaybackSessionResponse {
  authorized: boolean;
  manifestUrl?: string;
  playbackSource?: VodPlaybackSource;
  hasBunnyStream?: boolean;
  bunnyStatus?: VodStatus;
  title?: string;
  durationSeconds?: number;
  reason?: 'unauthenticated' | 'subscription_required' | 'instructor_required' | 'class_sub_required' | 'purchase_required';
  priceCents?: number;
  stripePriceId?: string;
  seriesId?: string;
  seriesTitle?: string;
  seriesPriceCents?: number;
  seriesStripePriceId?: string;
  trailerVideoId?: string;
  trailerManifestUrl?: string;
}

function normalizePreferredSource(raw?: string): VodPreferredPlaybackSource {
  if (raw === VodPreferredPlaybackSource.Bunny) return VodPreferredPlaybackSource.Bunny;
  if (raw === VodPreferredPlaybackSource.Firebase) return VodPreferredPlaybackSource.Firebase;
  return VodPreferredPlaybackSource.Auto;
}

function buildAuthorizedResponse(
  video: VideoItem,
  bunnyConfig: BunnyStreamConfig | null,
  isAdmin: boolean,
  preferredSource: VodPreferredPlaybackSource,
  trailerManifestUrl: string | undefined,
  includeSeriesMeta = false,
): GetPlaybackSessionResponse {
  const resolved = resolveVideoPlaybackManifest(video, bunnyConfig, {
    isAdmin,
    preferredSource,
  });

  const isPublic =
    video.accessTier === VodAccessTier.Public ||
    (Array.isArray(video.accessTiers) && video.accessTiers.includes(VodAccessTier.Public));
  if (
    resolved.playbackSource === VodPlaybackSource.Bunny &&
    !isPublic &&
    !bunnyConfig?.tokenAuthKey
  ) {
    logger.warn('Serving gated Bunny Stream video without tokenAuthKey configured', {
      videoId: video.docId,
      bunnyVideoId: video.bunnyVideoId,
    });
  }

  const resp: GetPlaybackSessionResponse = {
    authorized: true,
    manifestUrl: resolved.manifestUrl,
    playbackSource: resolved.playbackSource,
    hasBunnyStream: resolved.hasBunnyStream,
    bunnyStatus: video.bunnyStatus,
    title: video.title,
    durationSeconds: video.durationSeconds,
    trailerVideoId: video.trailerVideoId || undefined,
    trailerManifestUrl,
  };

  if (includeSeriesMeta) {
    resp.seriesId = video.seriesId || undefined;
    resp.seriesTitle = video.seriesTitle || undefined;
  }

  return resp;
}

export const getVideoPlaybackSession = onCall(
  { cors: allowedOrigins, secrets: [bunnyStreamConfig] },
  async (request): Promise<GetPlaybackSessionResponse> => {
    const data = request.data as GetPlaybackSessionRequest;
    if (!data || !data.videoId) {
      throw new HttpsError('invalid-argument', 'videoId is required.');
    }

    const db = admin.firestore();
    const videoRef = db.collection(FirestoreCollection.Videos).doc(data.videoId);
    const videoSnap = await videoRef.get();

    if (!videoSnap.exists) {
      throw new HttpsError('not-found', 'Video not found in catalog.');
    }

    const video: VideoItem = firestoreDocToVideoItem(videoSnap);

    if (video.vodStatus !== VodStatus.Ready) {
      throw new HttpsError(
        'failed-precondition',
        'Video is not ready for streaming playback.',
      );
    }

    const bunnyConfig = readBunnyStreamConfigSafe();
    const preferredSource = normalizePreferredSource(data.preferredSource);

    // Optional trailer lookup (resolved lazily once we know whether caller is admin)
    let trailerItem: VideoItem | null = null;
    if (video.trailerVideoId) {
      try {
        const trailerSnap = await db.collection(FirestoreCollection.Videos).doc(video.trailerVideoId).get();
        if (trailerSnap.exists) {
          trailerItem = firestoreDocToVideoItem(trailerSnap);
        }
      } catch {
        // Trailer lookup is non-blocking
      }
    }

    const resolveTrailerUrl = (isAdmin: boolean): string | undefined => {
      if (!trailerItem) return undefined;
      const resolved = resolveVideoPlaybackManifest(trailerItem, bunnyConfig, {
        isAdmin,
        preferredSource,
      });
      return resolved.manifestUrl || undefined;
    };

    // 1. Collect all enabled access tiers
    const tiers: VodAccessTier[] = Array.isArray(video.accessTiers) && video.accessTiers.length > 0
      ? video.accessTiers
      : (video.accessTier ? [video.accessTier] : [VodAccessTier.MembersOnly]);

    const isBuyable = Boolean(
      video.isBuyable ||
      tiers.includes(VodAccessTier.DirectPurchase) ||
      (video.priceCents && video.priceCents > 0),
    );

    const email = verifiedAuthEmail(request);

    // 2. Public tier is accessible to all viewers (including unauthenticated).
    // Only check admin ACL when a signed-in user requests a canary source override
    // so regular public traffic incurs zero extra Firestore reads.
    if (tiers.includes(VodAccessTier.Public) || video.accessTier === VodAccessTier.Public) {
      let isAdminForPublic = false;
      if (email && preferredSource !== VodPreferredPlaybackSource.Auto) {
        const aclDoc = await db.collection(FirestoreCollection.Acl).doc(email).get();
        const aclData = aclDoc.data() as ACL | undefined;
        isAdminForPublic = aclDoc.exists && aclData?.isAdmin === true;
      }
      return buildAuthorizedResponse(
        video,
        bunnyConfig,
        isAdminForPublic,
        preferredSource,
        resolveTrailerUrl(isAdminForPublic),
      );
    }

    // 3. Gated tiers require authentication with a verified email
    if (!email) {
      return {
        authorized: false,
        reason: 'unauthenticated',
        priceCents: video.priceCents,
        stripePriceId: video.stripePriceId,
        seriesId: video.seriesId || undefined,
        seriesTitle: video.seriesTitle || undefined,
        seriesPriceCents: video.seriesPriceCents,
        seriesStripePriceId: video.seriesStripePriceId || undefined,
        trailerVideoId: video.trailerVideoId || undefined,
        trailerManifestUrl: resolveTrailerUrl(false),
      };
    }

    // 4. Check if admin (admins have access to all videos)
    const aclDoc = await db.collection(FirestoreCollection.Acl).doc(email).get();
    const aclData = aclDoc.data() as ACL | undefined;
    const isAdmin = aclDoc.exists && aclData?.isAdmin === true;
    if (isAdmin) {
      return buildAuthorizedResponse(
        video,
        bunnyConfig,
        true,
        preferredSource,
        resolveTrailerUrl(true),
      );
    }

    const trailerManifestUrl = resolveTrailerUrl(false);

    let member: Member | null = null;
    try {
      member = await getMemberByEmail(email, db);
    } catch {
      // Member record might not be linked yet
    }

    // 5. Check video grants (video docId or parent seriesId)
    const grantTargetIds = [video.docId];
    if (video.seriesId && !grantTargetIds.includes(video.seriesId)) {
      grantTargetIds.push(video.seriesId);
    }
    if (video.forVodPageId && !grantTargetIds.includes(video.forVodPageId)) {
      grantTargetIds.push(video.forVodPageId);
    }

    if (member) {
      for (const targetId of grantTargetIds) {
        const grantRef = db
          .collection('members')
          .doc(member.docId)
          .collection('videoGrants')
          .doc(targetId);
        const grantSnap = await grantRef.get();
        if (grantSnap.exists) {
          const grantData = grantSnap.data();
          if (isVideoGrantActive({ expiresAt: grantData?.expiresAt })) {
            return buildAuthorizedResponse(
              video,
              bunnyConfig,
              false,
              VodPreferredPlaybackSource.Auto,
              trailerManifestUrl,
              true,
            );
          }
        }
      }
    }

    // Also check global video_grants by email
    for (const targetId of grantTargetIds) {
      const globalGrantsQuery = await db
        .collection(FirestoreCollection.VideoGrants)
        .where('videoId', '==', targetId)
        .where('memberEmail', '==', email)
        .get();

      // A person can have more than one global grant for the same target
      // (e.g. keyed by member id and by email); any active one authorizes.
      const hasActiveGrant = globalGrantsQuery.docs.some((d) =>
        isVideoGrantActive({ expiresAt: d.data()?.expiresAt }),
      );
      if (hasActiveGrant) {
        return buildAuthorizedResponse(
          video,
          bunnyConfig,
          false,
          VodPreferredPlaybackSource.Auto,
          trailerManifestUrl,
          true,
        );
      }
    }

    // 6. Check multiple tier conditions (with subset hierarchy: instructors are members)
    const today = new Date().toISOString().split('T')[0];
    const isInstructor = member ? isActiveInstructor(member, today) : false;
    const isMember = member ? hasActiveMembership(member, today) : false;
    const isClassSubscriber = Boolean(
      member &&
      member.classVideoLibrarySubscription &&
      member.classVideoLibraryExpirationDate &&
      member.classVideoLibraryExpirationDate >= today,
    );

    if (tiers.includes(VodAccessTier.MembersOnly) && isMember) {
      return buildAuthorizedResponse(video, bunnyConfig, false, VodPreferredPlaybackSource.Auto, trailerManifestUrl);
    }

    if (tiers.includes(VodAccessTier.InstructorsOnly) && isInstructor) {
      return buildAuthorizedResponse(video, bunnyConfig, false, VodPreferredPlaybackSource.Auto, trailerManifestUrl);
    }

    if (tiers.includes(VodAccessTier.ClassVideoSubscribers) && isClassSubscriber) {
      return buildAuthorizedResponse(video, bunnyConfig, false, VodPreferredPlaybackSource.Auto, trailerManifestUrl);
    }

    // 7. Not authorized: select the most appropriate reason/action
    let reason: 'unauthenticated' | 'subscription_required' | 'instructor_required' | 'class_sub_required' | 'purchase_required' = 'purchase_required';
    if (isBuyable) {
      reason = 'purchase_required';
    } else if (tiers.includes(VodAccessTier.ClassVideoSubscribers)) {
      reason = 'class_sub_required';
    } else if (tiers.includes(VodAccessTier.MembersOnly)) {
      reason = 'subscription_required';
    } else if (tiers.includes(VodAccessTier.InstructorsOnly)) {
      reason = 'instructor_required';
    }

    return {
      authorized: false,
      reason,
      priceCents: video.priceCents,
      stripePriceId: video.stripePriceId,
      seriesId: video.seriesId || undefined,
      seriesTitle: video.seriesTitle || undefined,
      seriesPriceCents: video.seriesPriceCents,
      seriesStripePriceId: video.seriesStripePriceId || undefined,
      trailerVideoId: video.trailerVideoId || undefined,
      trailerManifestUrl,
    };
  },
);
