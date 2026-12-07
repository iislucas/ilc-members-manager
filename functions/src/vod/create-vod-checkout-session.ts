/**
 * Cloud Function: createVodCheckoutSession
 *
 * Creates a Stripe Checkout Session for Video on Demand (VOD) catalog items
 * (either a single video recording or a multi-part series collection) using
 * dynamic line item pricing (`price_data`) configured directly in Firestore.
 *
 * Eliminates manual Stripe product/price creation and sync errors for VOD.
 */

import Stripe from 'stripe';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import * as logger from 'firebase-functions/logger';
import * as admin from 'firebase-admin';
import { allowedOrigins, getMemberByEmail, verifiedAuthEmail } from '../common';
import { normalizeEmail } from '../data-model/email';
import { getStripeClient, stripeSecretKey } from '../stripe-common';
import {
  CreateVodCheckoutSessionRequest,
  CreateCheckoutSessionResult,
} from '../stripe-types';
import { FirestoreCollection } from '../data-model/collections';
import { firestoreDocToVideoItem, VideoItem, VodAccessTier } from '../data-model/vod';
import {
  MailSettings,
  MailSendingStatus,
  TransactionalEmailKey,
  resolveNotificationStatus,
} from '../data-model/mail';
import { Member } from '../data-model/members';

function requireAllowedOrigin(origin: unknown): string {
  if (typeof origin !== 'string' || !allowedOrigins.includes(origin)) {
    throw new HttpsError(
      'invalid-argument',
      'A recognised app origin is required.',
    );
  }
  return origin;
}

async function loadSeriesVideos(
  db: admin.firestore.Firestore,
  seriesId: string,
): Promise<VideoItem[]> {
  let seriesSnap = await db
    .collection(FirestoreCollection.Videos)
    .where('seriesId', '==', seriesId)
    .get();

  if (seriesSnap.empty) {
    seriesSnap = await db
      .collection(FirestoreCollection.Videos)
      .where('forVodPageId', '==', seriesId)
      .get();
  }

  return seriesSnap.docs.map((doc) => firestoreDocToVideoItem(doc));
}

function resolveSeriesPublishedVideos(allSeriesDocs: VideoItem[]): {
  nonTrailerVideos: VideoItem[];
  publishedVideos: VideoItem[];
  seriesPrice: number;
} {
  const nonTrailerVideos = allSeriesDocs
    .filter((v) => !v.isTrailer)
    .sort(
      (a, b) =>
        (typeof a.seriesPartIndex === 'number' ? a.seriesPartIndex : 9999) -
        (typeof b.seriesPartIndex === 'number' ? b.seriesPartIndex : 9999),
    );
  const publishedVideos = nonTrailerVideos.filter((v) => v.isPublished !== false);
  const seriesPrice =
    publishedVideos.find((v) => typeof v.seriesPriceCents === 'number')
      ?.seriesPriceCents ??
    publishedVideos.find((v) => typeof v.priceCents === 'number')
      ?.priceCents ??
    0;
  return { nonTrailerVideos, publishedVideos, seriesPrice };
}

export const createVodCheckoutSession = onCall<
  CreateVodCheckoutSessionRequest,
  Promise<CreateCheckoutSessionResult>
>({ cors: allowedOrigins, secrets: [stripeSecretKey] }, async (request) => {
  const data = request.data;
  if (!data) {
    throw new HttpsError('invalid-argument', 'Request payload is required.');
  }

  const origin = requireAllowedOrigin(data.origin);

  const videoId = data.videoId?.trim();
  let effectiveSeriesId = data.seriesId?.trim() || undefined;

  if (!videoId && !effectiveSeriesId) {
    throw new HttpsError(
      'invalid-argument',
      'Either videoId or seriesId must be specified.',
    );
  }

  const db = admin.firestore();

  let productName = '';
  let productDescription = '';
  let unitAmountCents = 0;
  let currency = 'usd';
  let thumbnailUrl: string | undefined;

  let allSeriesDocs: VideoItem[] | null = null;
  let standaloneVideo: VideoItem | null = null;

  if (effectiveSeriesId) {
    allSeriesDocs = await loadSeriesVideos(db, effectiveSeriesId);
  } else if (videoId) {
    const videoDoc = await db
      .collection(FirestoreCollection.Videos)
      .doc(videoId)
      .get();

    if (!videoDoc.exists) {
      throw new HttpsError('not-found', 'Video not found.');
    }

    const video = firestoreDocToVideoItem(videoDoc);
    if (video.isPublished === false) {
      throw new HttpsError(
        'failed-precondition',
        'This video is not currently published.',
      );
    }

    // Server-side invariant: if a video belongs to a multi-part series and is not
    // explicitly priced below the full series bundle, always sell the full series so
    // a buyer can never be charged full series price for a single part.
    const candidateSeriesId = (video.seriesId || video.forVodPageId || '').trim();
    if (candidateSeriesId) {
      const candidateDocs = await loadSeriesVideos(db, candidateSeriesId);
      const { publishedVideos, seriesPrice } = resolveSeriesPublishedVideos(candidateDocs);
      const videoPrice = video.priceCents ?? 0;
      if (publishedVideos.length > 1 && seriesPrice > 0 && (videoPrice <= 0 || videoPrice >= seriesPrice)) {
        effectiveSeriesId = candidateSeriesId;
        allSeriesDocs = candidateDocs;
      }
    }

    if (!effectiveSeriesId) {
      standaloneVideo = video;
    }
  }

  const isSeries = Boolean(effectiveSeriesId);

  if (effectiveSeriesId) {
    if (!allSeriesDocs || allSeriesDocs.length === 0) {
      throw new HttpsError('not-found', 'Video series not found.');
    }

    const { nonTrailerVideos, publishedVideos, seriesPrice } =
      resolveSeriesPublishedVideos(allSeriesDocs);

    if (nonTrailerVideos.length === 0) {
      throw new HttpsError('not-found', 'Video series not found.');
    }

    if (publishedVideos.length === 0) {
      throw new HttpsError(
        'failed-precondition',
        'This series is not currently published.',
      );
    }

    if (seriesPrice <= 0) {
      throw new HttpsError(
        'failed-precondition',
        'This series is not currently available for direct purchase.',
      );
    }

    const firstVid = publishedVideos[0];
    unitAmountCents = Math.round(seriesPrice);
    currency = (firstVid.currency || 'usd').toLowerCase();
    const resolvedSeriesTitle =
      publishedVideos.find((v) => v.seriesTitle)?.seriesTitle ||
      publishedVideos.find((v) => v.forVodSeriesTitle)?.forVodSeriesTitle ||
      firstVid.title ||
      'Video Series';
    productName = `${resolvedSeriesTitle} (Full Series)`;
    productDescription =
      publishedVideos.find((v) => v.seriesDescription)?.seriesDescription ||
      allSeriesDocs.find((v) => v.seriesDescription)?.seriesDescription ||
      firstVid.description ||
      allSeriesDocs.find((v) => v.isTrailer && v.description)?.description ||
      `Full access to all parts in the ${resolvedSeriesTitle} series.`;
    thumbnailUrl =
      publishedVideos.find((v) => v.thumbnailUrl)?.thumbnailUrl ||
      allSeriesDocs.find((v) => v.thumbnailUrl)?.thumbnailUrl ||
      undefined;
  } else if (standaloneVideo) {
    const isBuyable = Boolean(
      standaloneVideo.isBuyable ||
      (standaloneVideo.priceCents && standaloneVideo.priceCents > 0) ||
      standaloneVideo.accessTier === VodAccessTier.DirectPurchase ||
      (Array.isArray(standaloneVideo.accessTiers) && standaloneVideo.accessTiers.includes(VodAccessTier.DirectPurchase)),
    );

    const price = standaloneVideo.priceCents ?? 0;
    if (!isBuyable || price <= 0) {
      throw new HttpsError(
        'failed-precondition',
        'This video is not currently available for individual purchase.',
      );
    }

    unitAmountCents = Math.round(price);
    currency = (standaloneVideo.currency || 'usd').toLowerCase();
    productName = standaloneVideo.title || 'Video Recording';
    productDescription = standaloneVideo.description || '';
    thumbnailUrl = standaloneVideo.thumbnailUrl || undefined;
  }

  // 2. Resolve Authenticated Member / Stripe Customer
  const stripe = getStripeClient();
  let customerId: string | undefined;
  let memberDocId: string | undefined;
  let memberId: string | undefined;

  const authEmail = verifiedAuthEmail(request) || undefined;

  if (authEmail) {
    try {
      const member: Member = await getMemberByEmail(authEmail, db);
      memberDocId = member.docId;
      memberId = member.memberId;

      if (member.stripeCustomerId) {
        customerId = member.stripeCustomerId;
      } else {
        const existing = await stripe.customers.list({
          email: authEmail,
          limit: 1,
        });
        if (existing.data.length > 0) {
          customerId = existing.data[0].id;
        } else {
          const created = await stripe.customers.create({
            email: authEmail,
            name: member.name || undefined,
            metadata: {
              memberDocId: member.docId,
              memberId: member.memberId,
            },
          });
          customerId = created.id;
        }
        await db.collection(FirestoreCollection.Members).doc(member.docId).update({
          stripeCustomerId: customerId,
          lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
    } catch {
      // Unlinked authenticated email; continue as guest checkout
    }
  }

  // 3. Return URLs
  const fallbackVideoTarget = videoId || '';
  let successUrl = fallbackVideoTarget
    ? `${origin}/videos/${fallbackVideoTarget}?purchase_success=true`
    : `${origin}/order-complete?session_id={CHECKOUT_SESSION_ID}`;

  if (typeof data.successUrl === 'string' && data.successUrl.trim()) {
    try {
      const parsed = new URL(data.successUrl, origin);
      if (allowedOrigins.includes(parsed.origin)) {
        successUrl = data.successUrl;
      }
    } catch {
      // Use fallback
    }
  }

  let cancelUrl = fallbackVideoTarget
    ? `${origin}/videos/${fallbackVideoTarget}`
    : `${origin}/videos`;

  if (typeof data.cancelUrl === 'string' && data.cancelUrl.trim()) {
    try {
      const parsed = new URL(data.cancelUrl, origin);
      if (allowedOrigins.includes(parsed.origin)) {
        cancelUrl = data.cancelUrl;
      }
    } catch {
      // Use fallback
    }
  }

  // 4. Gifting Safeguards & Metadata
  const isGift = Boolean(data.isGift);
  const giftMetadata: Record<string, string> = {};

  if (isGift) {
    const recipientEmail = normalizeEmail(data.recipientEmail);
    if (!recipientEmail || !recipientEmail.includes('@')) {
      throw new HttpsError(
        'invalid-argument',
        'A valid recipient email is required when purchasing as a gift.',
      );
    }

    // When email notifications are turned off, gifts can only be sent to existing member accounts
    const mailSettingsSnap = await db.doc('system/mail-settings').get();
    const mailSettings = mailSettingsSnap.exists
      ? (mailSettingsSnap.data() as MailSettings)
      : undefined;
    const mailStatus: MailSendingStatus = resolveNotificationStatus(
      mailSettings,
      TransactionalEmailKey.VodGiftReceived,
    );

    if (mailStatus === MailSendingStatus.Off) {
      let recipientMember: Member | null = null;
      try {
        recipientMember = await getMemberByEmail(recipientEmail, db);
      } catch {
        // Not found
      }
      if (!recipientMember) {
        throw new HttpsError(
          'failed-precondition',
          'Email notifications are currently turned off. Gifts can only be sent to existing member accounts.',
        );
      }
    }

    giftMetadata['isGift'] = 'true';
    giftMetadata['recipientEmail'] = recipientEmail;
    if (data.recipientName?.trim()) {
      giftMetadata['recipientName'] = data.recipientName.trim();
    }
    if (data.giftMessage?.trim()) {
      giftMetadata['giftMessage'] = data.giftMessage.trim().slice(0, 1000);
    }
  }

  // 5. Construct Checkout Session with Dynamic `price_data`
  const metadata: Record<string, string> = {
    orderType: 'vod',
    category: 'vod',
    targetType: isSeries ? 'series' : 'video',
    ...(effectiveSeriesId ? { seriesId: effectiveSeriesId } : {}),
    ...(videoId ? { videoId } : {}),
    ...giftMetadata,
    ...(memberDocId ? { memberDocId } : {}),
    ...(memberId ? { memberId } : {}),
  };

  const lineItem: Stripe.Checkout.SessionCreateParams.LineItem = {
    quantity: 1,
    price_data: {
      currency,
      unit_amount: unitAmountCents,
      product_data: {
        name: productName,
        description: productDescription.slice(0, 500) || undefined,
        images: thumbnailUrl && /^https?:\/\//i.test(thumbnailUrl) ? [thumbnailUrl] : undefined,
        metadata: {
          source: 'vod_catalog',
          orderType: 'vod',
          ...(effectiveSeriesId ? { seriesId: effectiveSeriesId } : {}),
          ...(videoId ? { videoId } : {}),
        },
      },
    },
  };

  const sessionParams: Stripe.Checkout.SessionCreateParams = {
    mode: 'payment',
    payment_method_types: ['card'],
    line_items: [lineItem],
    allow_promotion_codes: true,
    success_url: successUrl,
    cancel_url: cancelUrl,
    metadata,
  };

  if (customerId) {
    sessionParams.customer = customerId;
    sessionParams.customer_update = {
      address: 'auto',
      name: 'auto',
    };
  } else if (authEmail) {
    sessionParams.customer_email = authEmail;
  }

  if (memberDocId) {
    sessionParams.client_reference_id = memberDocId;
  }

  try {
    const session = await stripe.checkout.sessions.create(sessionParams);
    if (!session.url) {
      throw new HttpsError('internal', 'Stripe did not return a checkout URL.');
    }

    logger.info('Created dynamic VOD Stripe Checkout session', {
      sessionId: session.id,
      seriesId: effectiveSeriesId,
      videoId,
      unitAmountCents,
      isGift,
      memberDocId,
    });

    return {
      checkoutUrl: session.url,
      sessionId: session.id,
    };
  } catch (err: any) {
    if (err instanceof HttpsError) throw err;
    logger.error('Failed to create Stripe Checkout session for VOD', {
      error: err.message,
      seriesId: effectiveSeriesId,
      videoId,
    });
    throw new HttpsError(
      'internal',
      err.message || 'Could not initiate checkout session.',
    );
  }
});
