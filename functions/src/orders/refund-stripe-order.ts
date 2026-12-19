/* refund-stripe-order.ts
 *
 * Admin-only Callable Cloud Function to issue full or partial Stripe refunds
 * for any paid Stripe order (gradings, memberships, events, VOD, renewals, etc.).
 *
 * Supports:
 * - Item-level refund selection and custom per-item or custom-total amounts
 * - Multiple sequential partial refunds up to the order's remaining balance
 * - Issuer audit tracking (admin email, UID, and display name)
 * - Optional (opt-in) revocation of linked VideoGrants for VOD orders
 * - Updating both /orders/{orderDocId} and /members/{memberDocId}/orders/{orderDocId}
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
  StripeOrderRefundItem,
  StripeOrderRefundRecord,
  StripeOrderType,
  StripePaymentStatus,
  firestoreDocToOrder,
  getStripeOrderRefundedAmount,
  getStripeOrderRefundedAmountForLineItem,
  getStripeOrderRemainingRefundableAmount,
} from '../data-model/orders';
import { VideoGrant } from '../data-model/vod';
import { getStripeClient, stripeSecretKey } from '../stripe-common';
import { resolveMemberForStripeOrder } from '../stripe-fulfillment';
import {
  RefundOrderLineItemInput,
  RefundStripeOrderRequest,
  RefundStripeOrderResult,
  StripeRefundReason,
} from '../stripe-types';

const VALID_REFUND_REASONS = new Set<StripeRefundReason>([
  'requested_by_customer',
  'duplicate',
  'fraudulent',
]);

const MAX_NOTE_LENGTH = 500;
const MAX_IDEMPOTENCY_TOKEN_LENGTH = 80;

function formatAmount(amountMinorUnit: number, currency: string): string {
  return `${(amountMinorUnit / 100).toFixed(2)} ${currency.toUpperCase()}`;
}

function extractStripeId(
  value: string | { id?: string } | null | undefined,
): string {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  return typeof value.id === 'string' ? value.id.trim() : '';
}

function sanitizeIdempotencyToken(token: string | undefined): string {
  if (!token) return '';
  return token
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, MAX_IDEMPOTENCY_TOKEN_LENGTH);
}

async function resolveIssuerName(
  db: admin.firestore.Firestore,
  callerEmail: string,
  callerName?: string,
): Promise<string> {
  const direct = (callerName || '').trim();
  if (direct) return direct;
  if (!callerEmail || callerEmail === 'admin') return '';
  try {
    const snap = await db
      .collection(FirestoreCollection.Members)
      .where('emails', 'array-contains', callerEmail)
      .limit(1)
      .get();
    if (!snap.empty) {
      const data = snap.docs[0].data() as { name?: string };
      return (data.name || '').trim();
    }
  } catch (err: unknown) {
    logger.warn('Could not look up issuer member name for refund audit', {
      callerEmail,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return '';
}

/**
 * Resolves the Stripe PaymentIntent ID (or Charge ID fallback) for a StripeOrder.
 */
async function resolveStripePaymentTarget(
  stripe: Stripe,
  order: StripeOrder,
  orderDocId: string,
): Promise<{ paymentIntentId: string; chargeId: string }> {
  let paymentIntentId = (order.paymentIntentId || '').trim();
  let chargeId = '';
  let invoiceId = (order.invoiceId || '').trim();

  if (!paymentIntentId && order.checkoutSessionId) {
    try {
      const session = await stripe.checkout.sessions.retrieve(
        order.checkoutSessionId,
      );
      paymentIntentId = extractStripeId(session.payment_intent);
      if (!invoiceId) {
        invoiceId = extractStripeId(session.invoice);
      }
    } catch (err: unknown) {
      logger.error('Failed to retrieve Checkout Session for order refund', {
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

  if (!paymentIntentId && invoiceId) {
    try {
      const invoice = await stripe.invoices.retrieve(invoiceId);
      const rawInvoice = invoice as unknown as {
        payment_intent?: string | { id?: string } | null;
        charge?: string | { id?: string } | null;
        payments?: {
          data?: Array<{
            payment?: {
              payment_intent?: string | { id?: string } | null;
              charge?: string | { id?: string } | null;
            };
          }>;
        };
      };
      paymentIntentId = extractStripeId(rawInvoice.payment_intent);
      if (!paymentIntentId && Array.isArray(rawInvoice.payments?.data)) {
        for (const p of rawInvoice.payments.data) {
          const pi = extractStripeId(p.payment?.payment_intent);
          if (pi) {
            paymentIntentId = pi;
            break;
          }
          if (!chargeId) {
            chargeId = extractStripeId(p.payment?.charge);
          }
        }
      }
      if (!chargeId) {
        chargeId = extractStripeId(rawInvoice.charge);
      }
    } catch (err: unknown) {
      logger.error('Failed to retrieve Invoice for order refund', {
        orderDocId,
        invoiceId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw new HttpsError(
        'failed-precondition',
        'Could not resolve Stripe payment details from Invoice.',
      );
    }
  }

  if (!paymentIntentId && !chargeId) {
    throw new HttpsError(
      'failed-precondition',
      'Cannot refund order: no Stripe PaymentIntent or Charge ID is associated with this order.',
    );
  }

  return { paymentIntentId, chargeId };
}

function buildLegacyRefundBaseline(order: StripeOrder): StripeOrderRefundRecord[] {
  if (Array.isArray(order.refunds) && order.refunds.length > 0) {
    return [...order.refunds];
  }
  if (order.refundId) {
    const legacyRecord: StripeOrderRefundRecord = {
      refundId: order.refundId,
      amount: order.refundedAmount ?? order.amountTotal ?? 0,
      currency: (order.currency || 'usd').toLowerCase(),
      refundedAt: order.refundedAt || order.lastUpdated || new Date().toISOString(),
      issuedByEmail: order.refundedByEmail || 'admin',
      ...(order.refundedByUid ? { issuedByUid: order.refundedByUid } : {}),
      ...(order.refundedByName ? { issuedByName: order.refundedByName } : {}),
      ...(order.refundReason ? { reason: order.refundReason } : {}),
      ...(order.revokedVideoGrantIds?.length
        ? { revokedVideoGrantIds: order.revokedVideoGrantIds }
        : {}),
    };
    return [legacyRecord];
  }
  return [];
}

/**
 * Core refund orchestration, exported for deterministic unit testing with
 * mocked Firestore and Stripe clients.
 */
export async function processStripeOrderRefund(params: {
  db: admin.firestore.Firestore;
  stripe: Stripe;
  orderDocId: string;
  callerEmail: string;
  callerUid?: string;
  callerName?: string;
  amount?: number;
  items?: RefundOrderLineItemInput[];
  reason?: StripeRefundReason;
  note?: string;
  revokeVideoAccess?: boolean;
  idempotencyToken?: string;
}): Promise<RefundStripeOrderResult> {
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

  const revokeVideoAccess = params.revokeVideoAccess === true;
  const issuedByEmail = normalizeEmail(params.callerEmail) || 'admin';
  const issuedByUid = (params.callerUid || '').trim();
  const issuedByName = await resolveIssuerName(db, issuedByEmail, params.callerName);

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
      'Only Stripe orders can be refunded from this page.',
    );
  }

  if (order.stripeOrderType === StripeOrderType.Cancellation) {
    throw new HttpsError(
      'failed-precondition',
      'Subscription cancellation records cannot be refunded.',
    );
  }

  const orderTotal = typeof order.amountTotal === 'number' ? order.amountTotal : 0;
  if (orderTotal <= 0) {
    throw new HttpsError(
      'failed-precondition',
      'This order has no positive paid amount to refund.',
    );
  }

  if (
    order.paymentStatus !== StripePaymentStatus.Paid &&
    order.paymentStatus !== StripePaymentStatus.PartiallyRefunded
  ) {
    throw new HttpsError(
      'failed-precondition',
      order.paymentStatus === StripePaymentStatus.Refunded
        ? 'This order has already been fully refunded.'
        : `Cannot refund an order with payment status "${order.paymentStatus || 'unknown'}".`,
    );
  }

  const priorFirestoreRefunded = getStripeOrderRefundedAmount(order);
  const remainingInFirestore = getStripeOrderRemainingRefundableAmount(order);
  if (remainingInFirestore <= 0) {
    throw new HttpsError(
      'failed-precondition',
      'This order has already been fully refunded.',
    );
  }

  const currency = (order.currency || 'usd').toLowerCase();
  const lineItems = Array.isArray(order.lineItems) ? order.lineItems : [];

  // 2. Validate requested line items and refund amount
  const resolvedItems: StripeOrderRefundItem[] = [];
  if (Array.isArray(params.items) && params.items.length > 0) {
    const seenIndices = new Set<number>();
    for (const itemInput of params.items) {
      if (
        !itemInput ||
        !Number.isInteger(itemInput.lineItemIndex) ||
        itemInput.lineItemIndex < 0 ||
        itemInput.lineItemIndex >= lineItems.length
      ) {
        throw new HttpsError(
          'invalid-argument',
          `Invalid line item index: ${String(itemInput?.lineItemIndex)}.`,
        );
      }
      if (seenIndices.has(itemInput.lineItemIndex)) {
        throw new HttpsError(
          'invalid-argument',
          `Duplicate line item index ${itemInput.lineItemIndex} in refund request.`,
        );
      }
      seenIndices.add(itemInput.lineItemIndex);

      if (!Number.isInteger(itemInput.amount) || itemInput.amount <= 0) {
        throw new HttpsError(
          'invalid-argument',
          `Refund amount for line item ${itemInput.lineItemIndex} must be a positive integer (minor units).`,
        );
      }

      const line = lineItems[itemInput.lineItemIndex];
      const alreadyRefundedForLine = getStripeOrderRefundedAmountForLineItem(
        order,
        itemInput.lineItemIndex,
      );
      const maxForLine = Math.max(0, (line.amountTotal || 0) - alreadyRefundedForLine);
      if (itemInput.amount > maxForLine) {
        throw new HttpsError(
          'invalid-argument',
          `Refund amount for "${line.description || `Item ${itemInput.lineItemIndex + 1}`}" (${formatAmount(itemInput.amount, currency)}) exceeds its remaining refundable balance (${formatAmount(maxForLine, currency)}).`,
        );
      }

      resolvedItems.push({
        lineItemIndex: itemInput.lineItemIndex,
        description: line.description || line.priceId || `Item ${itemInput.lineItemIndex + 1}`,
        quantity: line.quantity,
        amount: itemInput.amount,
        originalAmount: line.amountTotal,
        priceId: line.priceId,
        productId: line.productId,
      });
    }
  }

  const itemsTotal = resolvedItems.reduce((sum, item) => sum + item.amount, 0);
  let requestedAmount: number;
  if (resolvedItems.length > 0) {
    if (params.amount !== undefined && params.amount !== itemsTotal) {
      throw new HttpsError(
        'invalid-argument',
        `Total refund amount (${params.amount}) does not match sum of selected line items (${itemsTotal}).`,
      );
    }
    requestedAmount = itemsTotal;
  } else if (params.amount !== undefined) {
    if (!Number.isInteger(params.amount) || params.amount <= 0) {
      throw new HttpsError(
        'invalid-argument',
        'Refund amount must be a positive integer in minor currency units (e.g. cents).',
      );
    }
    requestedAmount = params.amount;
  } else {
    requestedAmount = remainingInFirestore;
  }

  if (requestedAmount > remainingInFirestore) {
    throw new HttpsError(
      'invalid-argument',
      `Requested refund (${formatAmount(requestedAmount, currency)}) exceeds the order's remaining refundable balance (${formatAmount(remainingInFirestore, currency)}).`,
    );
  }

  // 3. Resolve Stripe PaymentIntent / Charge
  const { paymentIntentId, chargeId } = await resolveStripePaymentTarget(
    stripe,
    order,
    orderDocId,
  );

  // 4. Inspect existing Stripe refunds so we never over-refund and can reconcile Dashboard refunds
  let refundId = '';
  let refundedAmount = requestedAmount;
  let alreadyRefundedInStripe = false;
  let totalRefundedInStripeAfter = priorFirestoreRefunded + requestedAmount;

  try {
    const existingList = await stripe.refunds.list(
      paymentIntentId
        ? { payment_intent: paymentIntentId, limit: 100 }
        : { charge: chargeId, limit: 100 },
    );
    const activeRefunds = (existingList.data || []).filter(
      (r) => r.status !== 'failed' && r.status !== 'canceled',
    );
    const stripeAlreadyRefunded = activeRefunds.reduce(
      (sum, r) => sum + (r.amount || 0),
      0,
    );
    const remainingInStripe = Math.max(0, orderTotal - stripeAlreadyRefunded);

    if (activeRefunds.length > 0 && remainingInStripe === 0) {
      // Order is already 100% refunded in Stripe (e.g. via Stripe Dashboard); sync it into Firestore
      refundId = activeRefunds[0].id;
      refundedAmount = Math.max(0, stripeAlreadyRefunded - priorFirestoreRefunded) || stripeAlreadyRefunded;
      totalRefundedInStripeAfter = stripeAlreadyRefunded;
      alreadyRefundedInStripe = true;
      logger.info('Syncing existing full Stripe refund onto order', {
        orderDocId,
        paymentIntentId,
        chargeId,
        refundId,
        stripeAlreadyRefunded,
      });
    } else if (requestedAmount > remainingInStripe) {
      throw new HttpsError(
        'failed-precondition',
        `Cannot refund ${formatAmount(requestedAmount, currency)}: Stripe shows ${formatAmount(stripeAlreadyRefunded, currency)} already refunded, leaving ${formatAmount(remainingInStripe, currency)} refundable.`,
      );
    } else {
      const priorRecords = buildLegacyRefundBaseline(order);
      const token = sanitizeIdempotencyToken(params.idempotencyToken);
      const idempotencyKey = token
        ? `refund-order-${orderDocId}-${token}`
        : `refund-order-${orderDocId}-${priorRecords.length}-${requestedAmount}`;

      const itemsSummary = resolvedItems
        .map((i) => `${i.description} (${formatAmount(i.amount, currency)})`)
        .join('; ')
        .slice(0, 480);

      const createParams: Stripe.RefundCreateParams = {
        ...(paymentIntentId
          ? { payment_intent: paymentIntentId }
          : { charge: chargeId }),
        amount: requestedAmount,
        reason,
        metadata: {
          orderDocId,
          issuedByEmail,
          ...(issuedByUid ? { issuedByUid } : {}),
          ...(issuedByName ? { issuedByName } : {}),
          ...(itemsSummary ? { items: itemsSummary } : {}),
          source: 'ilc-admin-portal',
        },
      };

      const createdRefund = await stripe.refunds.create(createParams, {
        idempotencyKey,
      });
      refundId = createdRefund.id;
      refundedAmount = createdRefund.amount ?? requestedAmount;
      totalRefundedInStripeAfter = stripeAlreadyRefunded + refundedAmount;
      logger.info('Issued Stripe refund for order', {
        orderDocId,
        paymentIntentId,
        chargeId,
        refundId,
        refundedAmount,
        reason,
        issuedByEmail,
        issuedByUid,
        itemCount: resolvedItems.length,
      });
    }
  } catch (err: unknown) {
    if (err instanceof HttpsError) throw err;
    const message =
      err instanceof Error ? err.message : 'Stripe refund request failed.';
    logger.error('Stripe refund failed for order', {
      orderDocId,
      paymentIntentId,
      chargeId,
      error: message,
    });
    throw new HttpsError(
      'failed-precondition',
      `Stripe refund failed: ${message}`,
    );
  }

  // 5. Optionally revoke VideoGrants linked to this order (never automatic)
  const revokedVideoGrantIds: string[] = [];
  if (revokeVideoAccess) {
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
      logger.info('Revoked VideoGrants for refunded order', {
        orderDocId,
        revokedVideoGrantIds,
      });
    }
  }

  // 6. Update global /orders/{orderDocId}
  const nowIso = new Date().toISOString();
  const datePrefix = nowIso.split('T')[0];

  const existingRefunds = buildLegacyRefundBaseline(order);
  const newRecord: StripeOrderRefundRecord = {
    refundId,
    amount: refundedAmount,
    currency,
    refundedAt: nowIso,
    issuedByEmail,
    ...(issuedByUid ? { issuedByUid } : {}),
    ...(issuedByName ? { issuedByName } : {}),
    reason,
    ...(trimmedNote ? { note: trimmedNote } : {}),
    ...(resolvedItems.length > 0 ? { items: resolvedItems } : {}),
    ...(revokedVideoGrantIds.length > 0 ? { revokedVideoGrantIds } : {}),
    ...(alreadyRefundedInStripe ? { alreadyRefundedInStripe: true } : {}),
  };
  const updatedRefunds = [...existingRefunds, newRecord];

  const totalRefundedAmount = Math.min(
    orderTotal,
    Math.max(priorFirestoreRefunded + refundedAmount, totalRefundedInStripeAfter),
  );
  const remainingRefundableAmount = Math.max(0, orderTotal - totalRefundedAmount);
  const isFullyRefunded = remainingRefundableAmount === 0;

  const issuerLabel = issuedByName
    ? `${issuedByName} (${issuedByEmail})`
    : issuedByEmail;
  const itemsLabel =
    resolvedItems.length > 0
      ? `Items: ${resolvedItems.map((i) => `${i.description} (${formatAmount(i.amount, currency)})`).join(', ')}.`
      : '';
  const accessSummary = revokeVideoAccess
    ? revokedVideoGrantIds.length > 0
      ? `Revoked ${revokedVideoGrantIds.length} video grant(s): ${revokedVideoGrantIds.join(', ')}.`
      : 'No linked video grants found to revoke.'
    : '';

  const auditLine = [
    `[${datePrefix}] ${isFullyRefunded ? 'Refunded' : 'Partially refunded'} ${formatAmount(refundedAmount, currency)} via Stripe (${refundId}) by ${issuerLabel}${alreadyRefundedInStripe ? ' (synced existing Stripe refund)' : ''}.`,
    itemsLabel,
    accessSummary,
    trimmedNote ? `Note: ${trimmedNote}` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const existingNotes = (order.ilcAppNotes || '').trim();
  const updatedNotes = existingNotes
    ? `${existingNotes}\n${auditLine}`
    : auditLine;

  const mergedRevokedVideoGrantIds = Array.from(
    new Set([...(order.revokedVideoGrantIds || []), ...revokedVideoGrantIds]),
  );

  const orderUpdate: Partial<Omit<StripeOrder, 'lastUpdated'>> & {
    lastUpdated: admin.firestore.FieldValue;
  } = {
    paymentStatus: isFullyRefunded
      ? StripePaymentStatus.Refunded
      : StripePaymentStatus.PartiallyRefunded,
    ...(paymentIntentId ? { paymentIntentId } : {}),
    refundId,
    refundedAt: nowIso,
    refundedAmount: totalRefundedAmount,
    refundedByEmail: issuedByEmail,
    ...(issuedByUid ? { refundedByUid: issuedByUid } : {}),
    ...(issuedByName ? { refundedByName: issuedByName } : {}),
    refundReason: reason,
    refunds: updatedRefunds,
    revokedVideoGrantIds: mergedRevokedVideoGrantIds,
    ...(isFullyRefunded
      ? {
          ilcAppOrderStatus: OrderStatus.Processed,
          ilcAppOrderIssues: [],
        }
      : {}),
    ilcAppNotes: updatedNotes,
    lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
  };

  await orderRef.update(orderUpdate);

  // 7. Update mirrored /members/{memberDocId}/orders/{orderDocId} if present
  try {
    let memberDocId = (
      order.metadata?.['memberDocId'] ||
      order.clientReferenceId ||
      ''
    ).trim();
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
          paymentStatus: isFullyRefunded
            ? MemberOrderPaymentStatus.Refunded
            : MemberOrderPaymentStatus.PartiallyRefunded,
          ...(isFullyRefunded
            ? { fulfillmentStatus: MemberOrderFulfillmentStatus.Cancelled }
            : {}),
          lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
    }
  } catch (mirrorErr: unknown) {
    // Non-fatal: the Stripe refund and primary order update already succeeded.
    logger.warn('Failed to update mirrored member order after refund', {
      orderDocId,
      error: mirrorErr instanceof Error ? mirrorErr.message : String(mirrorErr),
    });
  }

  return {
    success: true,
    orderDocId,
    refundId,
    refundedAmount,
    totalRefundedAmount,
    remainingRefundableAmount,
    isFullyRefunded,
    currency,
    refundedAt: nowIso,
    issuedByEmail,
    ...(issuedByUid ? { issuedByUid } : {}),
    ...(issuedByName ? { issuedByName } : {}),
    items: resolvedItems,
    revokedVideoGrantIds,
    alreadyRefundedInStripe,
  };
}

export const refundStripeOrder = onCall<
  RefundStripeOrderRequest,
  Promise<RefundStripeOrderResult>
>({ cors: allowedOrigins, secrets: [stripeSecretKey] }, async (request) => {
  await assertAdmin(request);

  const data = request.data;
  if (!data || typeof data.orderDocId !== 'string') {
    throw new HttpsError('invalid-argument', 'orderDocId is required.');
  }

  const db = admin.firestore();
  const stripe = getStripeClient();
  const callerEmail = normalizeEmail(request.auth?.token.email) || 'admin';
  const callerUid = request.auth?.uid || '';
  const callerName =
    typeof request.auth?.token.name === 'string'
      ? request.auth.token.name
      : '';

  return processStripeOrderRefund({
    db,
    stripe,
    orderDocId: data.orderDocId,
    callerEmail,
    callerUid,
    callerName,
    amount: data.amount,
    items: data.items,
    reason: data.reason,
    note: data.note,
    revokeVideoAccess: data.revokeVideoAccess,
    idempotencyToken: data.idempotencyToken,
  });
});
