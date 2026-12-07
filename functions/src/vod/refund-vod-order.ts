/* refund-vod-order.ts
 *
 * Admin-only Callable Cloud Function to issue a full Stripe refund for a
 * paid, one-time Video on Demand (VOD) Stripe Checkout order, optionally
 * revoking only the VideoGrants provisioned by that specific order and
 * updating both /orders/{orderDocId} and /members/{memberDocId}/orders/{orderDocId}.
 */

import Stripe from 'stripe';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import * as admin from 'firebase-admin';
import * as logger from 'firebase-functions/logger';
import { allowedOrigins, assertAdmin } from '../common';
import { normalizeEmail } from '../data-model/email';
import {
  FirestoreCollection,
  FirestoreSubcollection,
} from '../data-model/collections';
import {
  MemberOrderFulfillmentStatus,
  MemberOrderPaymentStatus,
  OrderKind,
  OrderStatus,
  StripeOrder,
  StripePaymentStatus,
  firestoreDocToOrder,
  isRefundableVodStripeOrder,
} from '../data-model/orders';
import { VideoGrant } from '../data-model/vod';
import { getStripeClient, stripeSecretKey } from '../stripe-common';
import { resolveMemberForStripeOrder } from '../stripe-fulfillment';
import {
  RefundVodOrderRequest,
  RefundVodOrderResult,
  StripeRefundReason,
} from '../stripe-types';

const VALID_REFUND_REASONS = new Set<StripeRefundReason>([
  'requested_by_customer',
  'duplicate',
  'fraudulent',
]);

const MAX_NOTE_LENGTH = 500;

function formatAmount(amountMinorUnit: number, currency: string): string {
  return `${(amountMinorUnit / 100).toFixed(2)} ${currency.toUpperCase()}`;
}

/**
 * Core refund orchestration, exported for deterministic unit testing with
 * mocked Firestore and Stripe clients.
 */
export async function processVodOrderRefund(params: {
  db: admin.firestore.Firestore;
  stripe: Stripe;
  orderDocId: string;
  callerEmail: string;
  reason?: StripeRefundReason;
  note?: string;
  revokeAccess?: boolean;
}): Promise<RefundVodOrderResult> {
  const { db, stripe } = params;
  const orderDocId = (params.orderDocId || '').trim();
  if (!orderDocId) {
    throw new HttpsError('invalid-argument', 'orderDocId is required.');
  }

  const reason: StripeRefundReason = params.reason || 'requested_by_customer';
  if (!VALID_REFUND_REASONS.has(reason)) {
    throw new HttpsError(
      'invalid-argument',
      `Invalid refund reason "${reason}". Expected one of: requested_by_customer, duplicate, fraudulent.`,
    );
  }

  const trimmedNote = (params.note || '').trim();
  if (trimmedNote.length > MAX_NOTE_LENGTH) {
    throw new HttpsError(
      'invalid-argument',
      `Refund note must be at most ${MAX_NOTE_LENGTH} characters.`,
    );
  }

  const revokeAccess = params.revokeAccess !== false;
  const callerEmail = normalizeEmail(params.callerEmail) || 'admin';

  // 1. Load and validate the order document
  const orderRef = db.collection(FirestoreCollection.Orders).doc(orderDocId);
  const orderSnap = await orderRef.get();
  if (!orderSnap.exists) {
    throw new HttpsError('not-found', `Order ${orderDocId} not found.`);
  }

  const order = firestoreDocToOrder(orderSnap);
  if (order.ilcAppOrderKind !== OrderKind.Stripe) {
    throw new HttpsError(
      'failed-precondition',
      'Only Stripe orders can be refunded from this action.',
    );
  }

  if (
    order.paymentStatus === StripePaymentStatus.Refunded ||
    Boolean(order.refundId)
  ) {
    throw new HttpsError(
      'failed-precondition',
      'This order has already been refunded.',
    );
  }

  if (!isRefundableVodStripeOrder(order)) {
    throw new HttpsError(
      'failed-precondition',
      'Only paid, one-time Stripe Video on Demand (VOD) orders can be refunded from this action.',
    );
  }

  // 2. Resolve Stripe PaymentIntent ID (falling back to Checkout Session if needed)
  let paymentIntentId = (order.paymentIntentId || '').trim();
  if (!paymentIntentId && order.checkoutSessionId) {
    try {
      const session = await stripe.checkout.sessions.retrieve(
        order.checkoutSessionId,
      );
      paymentIntentId =
        typeof session.payment_intent === 'string'
          ? session.payment_intent
          : session.payment_intent?.id || '';
    } catch (err: unknown) {
      logger.error('Failed to retrieve Checkout Session for VOD refund', {
        orderDocId,
        checkoutSessionId: order.checkoutSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw new HttpsError(
        'failed-precondition',
        'Could not resolve Stripe PaymentIntent from Checkout Session.',
      );
    }
  }

  if (!paymentIntentId) {
    throw new HttpsError(
      'failed-precondition',
      'Cannot refund order: no Stripe PaymentIntent ID is associated with this order.',
    );
  }

  const expectedAmount = order.amountTotal ?? 0;
  const currency = (order.currency || 'usd').toLowerCase();

  // 3. Check if already refunded in Stripe (e.g. via Stripe Dashboard); otherwise issue idempotent full refund
  let refundId = '';
  let refundedAmount = expectedAmount;
  let alreadyRefundedInStripe = false;

  try {
    const existingList = await stripe.refunds.list({
      payment_intent: paymentIntentId,
      limit: 10,
    });
    const activeRefunds = (existingList.data || []).filter(
      (r) => r.status !== 'failed' && r.status !== 'canceled',
    );
    const totalAlreadyRefunded = activeRefunds.reduce(
      (sum, r) => sum + (r.amount || 0),
      0,
    );

    if (activeRefunds.length > 0 && totalAlreadyRefunded >= expectedAmount) {
      refundId = activeRefunds[0].id;
      refundedAmount = totalAlreadyRefunded;
      alreadyRefundedInStripe = true;
      logger.info('Syncing existing Stripe refund onto VOD order', {
        orderDocId,
        paymentIntentId,
        refundId,
        refundedAmount,
      });
    } else {
      const createdRefund = await stripe.refunds.create(
        {
          payment_intent: paymentIntentId,
          reason,
          metadata: {
            orderDocId,
            refundedBy: callerEmail,
            source: 'ilc-admin-portal',
          },
        },
        {
          idempotencyKey: `refund-vod-order-${orderDocId}`,
        },
      );
      refundId = createdRefund.id;
      refundedAmount = createdRefund.amount ?? expectedAmount;
      logger.info('Issued Stripe refund for VOD order', {
        orderDocId,
        paymentIntentId,
        refundId,
        refundedAmount,
        reason,
        callerEmail,
      });
    }
  } catch (err: unknown) {
    if (err instanceof HttpsError) throw err;
    const message =
      err instanceof Error ? err.message : 'Stripe refund request failed.';
    logger.error('Stripe refund failed for VOD order', {
      orderDocId,
      paymentIntentId,
      error: message,
    });
    throw new HttpsError(
      'failed-precondition',
      `Stripe refund failed: ${message}`,
    );
  }

  // 4. Revoke VideoGrants created by this specific order (if requested)
  const revokedVideoGrantIds: string[] = [];
  if (revokeAccess) {
    const matchedGrantDocs = new Map<
      string,
      admin.firestore.QueryDocumentSnapshot
    >();

    const byOrderSnap = await db
      .collection(FirestoreCollection.VideoGrants)
      .where('orderDocId', '==', orderDocId)
      .get();
    for (const d of byOrderSnap.docs) {
      matchedGrantDocs.set(d.id, d);
    }

    if (order.checkoutSessionId) {
      const bySessionSnap = await db
        .collection(FirestoreCollection.VideoGrants)
        .where('stripeSessionId', '==', order.checkoutSessionId)
        .get();
      for (const d of bySessionSnap.docs) {
        matchedGrantDocs.set(d.id, d);
      }
    }

    if (matchedGrantDocs.size > 0) {
      const batch = db.batch();
      const seenVideoIds = new Set<string>();

      for (const grantDoc of matchedGrantDocs.values()) {
        const grant = grantDoc.data() as Partial<VideoGrant>;
        batch.delete(grantDoc.ref);

        const videoId = grant.videoId || grant.docId || '';
        if (videoId) {
          seenVideoIds.add(videoId);
        }

        if (grant.memberDocId && videoId) {
          const memberGrantRef = db
            .collection(FirestoreCollection.Members)
            .doc(grant.memberDocId)
            .collection(FirestoreSubcollection.VideoGrants)
            .doc(videoId);
          batch.delete(memberGrantRef);
        }
      }

      await batch.commit();
      revokedVideoGrantIds.push(...Array.from(seenVideoIds));
      logger.info('Revoked VideoGrants for refunded VOD order', {
        orderDocId,
        revokedVideoGrantIds,
      });
    }
  }

  // 5. Update global /orders/{orderDocId}
  const nowIso = new Date().toISOString();
  const datePrefix = nowIso.split('T')[0];
  const accessSummary = revokeAccess
    ? revokedVideoGrantIds.length > 0
      ? `Revoked ${revokedVideoGrantIds.length} video grant(s): ${revokedVideoGrantIds.join(', ')}.`
      : 'No linked video grants found to revoke.'
    : 'Video access kept per admin choice.';

  const auditLine = [
    `[${datePrefix}] Refunded ${formatAmount(refundedAmount, currency)} via Stripe (${refundId}) by ${callerEmail}${alreadyRefundedInStripe ? ' (synced existing Stripe refund)' : ''}.`,
    accessSummary,
    trimmedNote ? `Note: ${trimmedNote}` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const existingNotes = (order.ilcAppNotes || '').trim();
  const updatedNotes = existingNotes
    ? `${existingNotes}\n${auditLine}`
    : auditLine;

  const orderUpdate: Partial<Omit<StripeOrder, 'lastUpdated'>> & {
    lastUpdated: admin.firestore.FieldValue;
  } = {
    paymentStatus: StripePaymentStatus.Refunded,
    paymentIntentId,
    refundId,
    refundedAt: nowIso,
    refundedAmount,
    refundedByEmail: callerEmail,
    refundReason: reason,
    revokedVideoGrantIds,
    ilcAppOrderStatus: OrderStatus.Processed,
    ilcAppOrderIssues: [],
    ilcAppNotes: updatedNotes,
    lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
  };

  await orderRef.update(orderUpdate);

  // 6. Update mirrored /members/{memberDocId}/orders/{orderDocId} if present
  try {
    let memberDocId =
      (order.metadata?.['memberDocId'] || order.clientReferenceId || '').trim();
    if (!memberDocId) {
      const resolved = await resolveMemberForStripeOrder(db, order);
      memberDocId = resolved?.docId || '';
    }

    if (memberDocId) {
      const memberOrderRef = db
        .collection(FirestoreCollection.Members)
        .doc(memberDocId)
        .collection(FirestoreSubcollection.Orders)
        .doc(orderDocId);
      const memberOrderSnap = await memberOrderRef.get();
      if (memberOrderSnap.exists) {
        await memberOrderRef.update({
          paymentStatus: MemberOrderPaymentStatus.Refunded,
          fulfillmentStatus: MemberOrderFulfillmentStatus.Cancelled,
          lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
    }
  } catch (mirrorErr: unknown) {
    // Non-fatal: the Stripe refund and primary order update already succeeded.
    logger.warn('Failed to update mirrored member order after VOD refund', {
      orderDocId,
      error: mirrorErr instanceof Error ? mirrorErr.message : String(mirrorErr),
    });
  }

  return {
    success: true,
    orderDocId,
    refundId,
    refundedAmount,
    currency,
    refundedAt: nowIso,
    revokedVideoGrantIds,
    alreadyRefundedInStripe,
  };
}

export const refundVodStripeOrder = onCall<
  RefundVodOrderRequest,
  Promise<RefundVodOrderResult>
>({ cors: allowedOrigins, secrets: [stripeSecretKey] }, async (request) => {
  await assertAdmin(request);

  const data = request.data;
  if (!data || typeof data.orderDocId !== 'string') {
    throw new HttpsError('invalid-argument', 'orderDocId is required.');
  }

  const db = admin.firestore();
  const stripe = getStripeClient();
  const callerEmail = normalizeEmail(request.auth?.token.email) || 'admin';

  return processVodOrderRefund({
    db,
    stripe,
    orderDocId: data.orderDocId,
    callerEmail,
    reason: data.reason,
    note: data.note,
    revokeAccess: data.revokeAccess,
  });
});
