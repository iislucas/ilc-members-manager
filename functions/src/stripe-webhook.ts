/**
 * Stripe webhook endpoint.
 *
 * Stripe POSTs events here whenever an order-relevant thing happens. We verify
 * the event signature against the STRIPE_WEBHOOK_SECRET, translate the event
 * into a durable `StripeOrder` record, and upsert it into the `orders`
 * collection. This function only RECORDS orders — it does not fulfil them
 * (mapping Stripe products to memberships/gradings is a separate concern).
 *
 * Events handled:
 *  - checkout.session.completed / async_payment_succeeded → 'checkout' order
 *  - invoice.paid (subscription renewals)                 → 'renewal' order
 *  - customer.subscription.deleted                        → 'cancellation' order
 *
 * Unlike the Stripe callables, this must be an `onRequest` HTTP function: Stripe
 * signature verification needs the raw request body, which Firebase exposes on
 * `req.rawBody`. Idempotency: every record carries a `stripeObjectId` (the id of
 * the source Stripe object); redelivered events upsert the same document rather
 * than creating duplicates.
 */

import Stripe from 'stripe';
import { onRequest } from 'firebase-functions/v2/https';
import * as logger from 'firebase-functions/logger';
import * as admin from 'firebase-admin';
import {
  OrderKind,
  OrderStatus,
  StripeCheckoutMode,
  StripeOrder,
  StripeOrderLineItem,
  StripeOrderType,
  StripePaymentStatus,
} from './data-model/orders';
import { FirestoreCollection, FirestoreSubcollection } from './data-model/collections';
import { firestoreDocToMember } from './data-model/members';
import {
  formatLineItemDescription,
  listAllSessionLineItems,
  getStripeClient,
  stripeSecretKey,
  stripeWebhookSecret,
} from './stripe-common';
import {
  createGuestMemberForStripeOrder,
  fulfillStripeOrder,
  fulfillEventRegistration,
  isVodStripeOrder,
  mirrorOrderToMemberSubcollection,
  resolveMemberForStripeOrder,
  syncSubscriptionStatusToMember,
} from './stripe-fulfillment';
import {
  applySubscriptionPaymentMethodFromSetupSession,
  enrichSubscriptionWithPaymentMethod,
} from './stripe-subscriptions';
import { refreshStripeProductCache } from './stripe-products';
import { StripeCacheSource } from './stripe-types';
import { normalizeEmail } from './data-model/email';

function unixSecondsToIso(seconds: number | null | undefined): string {
  return new Date((seconds ?? Math.floor(Date.now() / 1000)) * 1000).toISOString();
}

function getObjectId(
  value: string | { id?: string } | null | undefined,
): string | undefined {
  if (!value) {
    return undefined;
  }
  return typeof value === 'string' ? value : value.id;
}

function metadataToRecord(
  metadata: Stripe.Metadata | null | undefined,
): Record<string, string> | undefined {
  if (!metadata) {
    return undefined;
  }
  const entries = Object.entries(metadata).filter(
    ([, value]) => value != null,
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function mapSessionLineItems(items: Stripe.LineItem[]): StripeOrderLineItem[] {
  return items.map((item) => {
    const price = item.price ?? null;
    const product = price?.product;
    return {
      productId: getObjectId(product) ?? null,
      priceId: price?.id ?? null,
      description: formatLineItemDescription(
        item.description ?? '',
        price?.nickname,
      ),
      quantity: item.quantity,
      amountTotal: item.amount_total,
      currency: item.currency,
    };
  });
}

function mapInvoiceLineItems(invoice: Stripe.Invoice): StripeOrderLineItem[] {
  const lines = invoice.lines?.data ?? [];
  return lines.map((line) => {
    const priceDetails = line.pricing?.price_details;
    const price = (line as unknown as { price?: Stripe.Price }).price;
    return {
      productId: priceDetails?.product ?? null,
      priceId: priceDetails?.price ?? null,
      description: formatLineItemDescription(
        line.description ?? '',
        price?.nickname,
      ),
      quantity: line.quantity ?? null,
      amountTotal: line.amount,
      currency: line.currency,
    };
  });
}

function mapSubscriptionLineItems(
  subscription: Stripe.Subscription,
): StripeOrderLineItem[] {
  return (subscription.items?.data ?? []).map((item) => {
    const price = item.price;
    return {
      productId: getObjectId(price?.product) ?? null,
      priceId: price?.id ?? null,
      description: price?.nickname ?? '',
      quantity: item.quantity ?? null,
      amountTotal: price?.unit_amount ?? 0,
      currency: price?.currency ?? subscription.currency,
    };
  });
}

/** Builds a 'checkout' order from a completed Checkout Session. */
function extractSessionReceiptUrl(
  session: Stripe.Checkout.Session,
): string | undefined {
  if (session.invoice && typeof session.invoice === 'object') {
    const inv = session.invoice as Stripe.Invoice;
    if (inv.hosted_invoice_url) return inv.hosted_invoice_url;
    if (inv.invoice_pdf) return inv.invoice_pdf;
  }
  if (session.payment_intent && typeof session.payment_intent === 'object') {
    const pi = session.payment_intent as Stripe.PaymentIntent;
    if (pi.latest_charge && typeof pi.latest_charge === 'object') {
      const charge = pi.latest_charge as Stripe.Charge;
      if (charge.receipt_url) return charge.receipt_url;
    }
  }
  return undefined;
}

// Builds an order from a Checkout Session. `lineItems` should be the complete
// list (see listAllSessionLineItems); it defaults to whatever is expanded on the
// session, which Stripe caps at the first page.
export function sessionToStripeOrder(
  session: Stripe.Checkout.Session,
  lineItems: Stripe.LineItem[] = session.line_items?.data ?? [],
): StripeOrder {
  const created = unixSecondsToIso(session.created);
  const address = session.customer_details?.address ?? undefined;
  return {
    docId: '',
    lastUpdated: created,
    ilcAppOrderKind: OrderKind.Stripe,
    stripeOrderType: StripeOrderType.Checkout,
    stripeObjectId: session.id,
    checkoutSessionId: session.id,
    invoiceId: getObjectId(session.invoice),
    paymentIntentId: getObjectId(session.payment_intent),
    subscriptionId: getObjectId(session.subscription),
    stripeCustomerId: getObjectId(session.customer),
    receiptUrl: extractSessionReceiptUrl(session),
    mode: session.mode === 'subscription' ? StripeCheckoutMode.Subscription : StripeCheckoutMode.Payment,
    status: session.status ?? undefined,
    paymentStatus: (session.payment_status as StripePaymentStatus) ?? null,
    customerEmail: session.customer_details?.email ? normalizeEmail(session.customer_details.email) : undefined,
    customerName: session.customer_details?.name ?? undefined,
    billingAddress: address
      ? {
          line1: address.line1 ?? undefined,
          line2: address.line2 ?? undefined,
          city: address.city ?? undefined,
          state: address.state ?? undefined,
          postalCode: address.postal_code ?? undefined,
          country: address.country ?? undefined,
        }
      : undefined,
    amountTotal: session.amount_total,
    currency: session.currency,
    created,
    metadata: metadataToRecord(session.metadata),
    clientReferenceId: session.client_reference_id ?? null,
    lineItems: mapSessionLineItems(lineItems),
  };
}

/** Builds a 'renewal' order from a paid subscription-cycle invoice. */
export function invoiceToStripeOrder(invoice: Stripe.Invoice): StripeOrder {
  const created = unixSecondsToIso(invoice.created);
  const subscriptionId = getObjectId(
    invoice.parent?.subscription_details?.subscription,
  );
  return {
    docId: '',
    lastUpdated: created,
    ilcAppOrderKind: OrderKind.Stripe,
    stripeOrderType: StripeOrderType.Renewal,
    stripeObjectId: invoice.id ?? '',
    invoiceId: invoice.id ?? undefined,
    paymentIntentId: getObjectId(
      (invoice as unknown as { payment_intent?: string | { id: string } })
        .payment_intent,
    ),
    subscriptionId,
    stripeCustomerId: getObjectId(invoice.customer),
    receiptUrl: invoice.hosted_invoice_url || invoice.invoice_pdf || undefined,
    mode: StripeCheckoutMode.Subscription,
    status: invoice.status ?? undefined,
    paymentStatus: invoice.status === 'paid' ? StripePaymentStatus.Paid : StripePaymentStatus.Unpaid,
    customerEmail: invoice.customer_email ? normalizeEmail(invoice.customer_email) : undefined,
    customerName: invoice.customer_name ?? undefined,
    amountTotal: invoice.amount_paid,
    currency: invoice.currency,
    created,
    metadata: metadataToRecord(
      invoice.parent?.subscription_details?.metadata ?? invoice.metadata,
    ),
    clientReferenceId: null,
    lineItems: mapInvoiceLineItems(invoice),
  };
}

/** Builds a 'cancellation' order from a deleted subscription. */
export function subscriptionToCancellationOrder(
  subscription: Stripe.Subscription,
): StripeOrder {
  const canceledAt = unixSecondsToIso(
    subscription.canceled_at ?? subscription.ended_at,
  );
  return {
    docId: '',
    lastUpdated: canceledAt,
    ilcAppOrderKind: OrderKind.Stripe,
    stripeOrderType: StripeOrderType.Cancellation,
    stripeObjectId: subscription.id,
    subscriptionId: subscription.id,
    stripeCustomerId: getObjectId(subscription.customer),
    mode: StripeCheckoutMode.Subscription,
    status: subscription.status,
    paymentStatus: null,
    amountTotal: null,
    currency: subscription.currency,
    created: canceledAt,
    metadata: metadataToRecord(subscription.metadata),
    clientReferenceId: null,
    lineItems: mapSubscriptionLineItems(subscription),
  };
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      if (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        !(value instanceof admin.firestore.Timestamp)
      ) {
        result[key] = stripUndefined(value as Record<string, unknown>);
      } else {
        result[key] = value;
      }
    }
  }
  return result as Partial<T>;
}

/**
 * Idempotently writes a StripeOrder: if a doc with the same `stripeObjectId`
 * already exists, it is updated in place; otherwise a new doc is created.
 * Also mirrors to the member's subcollection and fulfills products.
 */
export async function upsertStripeOrder(
  db: admin.firestore.Firestore,
  order: StripeOrder,
  liveSubscription?: Stripe.Subscription | null,
  stripe?: Stripe | null,
): Promise<string> {
  const { docId, lastUpdated, ...rest } = order;
  const rawData = {
    ...rest,
    lastUpdated: admin.firestore.Timestamp.fromDate(new Date(lastUpdated)),
  };
  const docData = stripUndefined(rawData);

  let orderDocId: string;
  let wasAlreadyProcessed = false;

  const existing = await db
    .collection(FirestoreCollection.Orders)
    .where('stripeObjectId', '==', order.stripeObjectId)
    .limit(1)
    .get();

  if (!existing.empty) {
    orderDocId = existing.docs[0].id;
    const existingData = existing.docs[0].data() as Partial<StripeOrder>;
    wasAlreadyProcessed = existingData.ilcAppOrderStatus === OrderStatus.Processed;
    await existing.docs[0].ref.set(docData, { merge: true });
    logger.info('Stripe webhook updated existing order', {
      orderDocId,
      stripeObjectId: order.stripeObjectId,
      stripeOrderType: order.stripeOrderType,
    });
  } else {
    const createdRef = await db.collection(FirestoreCollection.Orders).add({
      ...docData,
      ilcAppOrderStatus: OrderStatus.Processed,
    });
    orderDocId = createdRef.id;
    logger.info('Stripe webhook created new order', {
      orderDocId,
      stripeObjectId: order.stripeObjectId,
      stripeOrderType: order.stripeOrderType,
    });
  }

  // Mirror to member subcollection and fulfill products
  try {
    let member = await resolveMemberForStripeOrder(db, order);
    if (order.metadata?.['orderType'] === 'event_registration') {
      if (!wasAlreadyProcessed) {
        await fulfillEventRegistration(db, order, orderDocId, member);
      }
    }
    if (
      !member &&
      order.stripeOrderType === StripeOrderType.Checkout &&
      (order.paymentStatus === StripePaymentStatus.Paid ||
        order.paymentStatus === StripePaymentStatus.NoPaymentRequired) &&
      isVodStripeOrder(order)
    ) {
      member = await createGuestMemberForStripeOrder(db, order);
    }
    if (member) {
      let alreadyMirroredForMember = false;
      if (wasAlreadyProcessed) {
        const mirroredSnap = await db
          .collection(FirestoreCollection.Members)
          .doc(member.docId)
          .collection(FirestoreSubcollection.Orders)
          .doc(orderDocId)
          .get();
        alreadyMirroredForMember = mirroredSnap.exists;
      }

      if (alreadyMirroredForMember) {
        logger.info('Skipping duplicate fulfillment for redelivered Stripe order', {
          orderDocId,
          stripeObjectId: order.stripeObjectId,
          memberDocId: member.docId,
        });
      } else {
        await fulfillStripeOrder(db, member, order, orderDocId, liveSubscription);

        // If a brand-new school subscription just created its school, propagate
        // schoolDocId/schoolId onto the Stripe Subscription metadata so subsequent
        // invoice.paid renewals reference the created school directly.
        if (
          stripe?.subscriptions?.update &&
          order.subscriptionId &&
          order.metadata?.['isNewSchool'] === 'true'
        ) {
          try {
            const refreshedSnap = await db
              .collection(FirestoreCollection.Members)
              .doc(member.docId)
              .get();
            if (refreshedSnap.exists) {
              const refreshedMember = firestoreDocToMember(refreshedSnap);
              const subItem = refreshedMember.stripeSubscriptions?.[order.subscriptionId];
              if (subItem?.schoolDocId) {
                await stripe.subscriptions.update(order.subscriptionId, {
                  metadata: {
                    ...(liveSubscription?.metadata || order.metadata || {}),
                    isNewSchool: 'false',
                    schoolDocId: subItem.schoolDocId,
                    ...(subItem.schoolId ? { schoolId: subItem.schoolId } : {}),
                  },
                });
              }
            }
          } catch (metaErr) {
            logger.warn('Failed to backfill schoolDocId onto Stripe subscription metadata', {
              subscriptionId: order.subscriptionId,
              error: metaErr,
            });
          }
        }
      }
      await mirrorOrderToMemberSubcollection(db, member, order, orderDocId);
    } else {
      logger.info('Stripe order could not be mapped to a member yet', {
        orderDocId,
        customerEmail: order.customerEmail,
        stripeCustomerId: order.stripeCustomerId,
      });
    }
  } catch (error) {
    logger.error('Failed to mirror or fulfill Stripe order for member', {
      orderDocId,
      error: error instanceof Error ? error.stack || error.message : String(error),
    });
  }

  return orderDocId;
}

async function retrieveLiveSubscriptionIfPresent(
  stripe: Stripe,
  subscriptionId: string | undefined,
): Promise<Stripe.Subscription | null> {
  if (!subscriptionId || !stripe.subscriptions?.retrieve) {
    return null;
  }
  try {
    const retrieved = await stripe.subscriptions.retrieve(subscriptionId, {
      expand: [
        'default_payment_method',
        'customer.invoice_settings.default_payment_method',
      ],
    });
    return await enrichSubscriptionWithPaymentMethod(stripe, retrieved);
  } catch (err) {
    logger.warn('Could not retrieve live Stripe subscription during webhook fulfillment', {
      subscriptionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function handleCheckoutSession(
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  db: admin.firestore.Firestore,
): Promise<void> {
  if (session.mode === 'setup') {
    const fullSetup = await stripe.checkout.sessions.retrieve(session.id);
    await applySubscriptionPaymentMethodFromSetupSession(stripe, fullSetup, db);
    return;
  }

  // Re-retrieve the session and list ALL its line items (with product ids),
  // which are not present on the object delivered in the event payload. The
  // items are paged so an order with many items (e.g. several grading levels)
  // is never truncated.
  const [full, lineItems] = await Promise.all([
    stripe.checkout.sessions.retrieve(session.id, {
      expand: ['payment_intent.latest_charge', 'invoice'],
    }),
    listAllSessionLineItems(stripe, session.id),
  ]);
  const order = sessionToStripeOrder(full, lineItems);
  const liveSubscription = await retrieveLiveSubscriptionIfPresent(
    stripe,
    order.subscriptionId,
  );
  await upsertStripeOrder(db, order, liveSubscription, stripe);
}

async function handleInvoicePaid(
  stripe: Stripe,
  invoice: Stripe.Invoice,
  db: admin.firestore.Firestore,
): Promise<void> {
  // Only subscription renewals become their own order. The very first invoice
  // (`subscription_create`) is already captured by checkout.session.completed,
  // and non-subscription invoices are not part of the order flow.
  if (invoice.billing_reason !== 'subscription_cycle') {
    return;
  }
  const order = invoiceToStripeOrder(invoice);
  const liveSubscription = await retrieveLiveSubscriptionIfPresent(
    stripe,
    order.subscriptionId,
  );
  await upsertStripeOrder(db, order, liveSubscription, stripe);
}

export const stripeWebhook = onRequest(
  { secrets: [stripeSecretKey, stripeWebhookSecret] },
  async (req, res) => {
    if (req.method !== 'POST') {
      res.status(405).send('Method Not Allowed');
      return;
    }

    const signature = req.header('stripe-signature');
    if (!signature) {
      res.status(400).send('Missing Stripe signature');
      return;
    }

    const stripe = getStripeClient();
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(
        req.rawBody,
        signature,
        stripeWebhookSecret.value(),
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Invalid Stripe webhook';
      logger.warn('Stripe webhook signature verification failed', { message });
      res.status(400).send(message);
      return;
    }

    const db = admin.firestore();

    try {
      switch (event.type) {
        case 'checkout.session.completed':
        case 'checkout.session.async_payment_succeeded':
          await handleCheckoutSession(
            stripe,
            event.data.object as Stripe.Checkout.Session,
            db,
          );
          break;
        case 'invoice.paid':
          await handleInvoicePaid(
            stripe,
            event.data.object as Stripe.Invoice,
            db,
          );
          break;
        case 'customer.subscription.updated': {
          const enrichedSub = await enrichSubscriptionWithPaymentMethod(
            stripe,
            event.data.object as Stripe.Subscription,
          );
          await syncSubscriptionStatusToMember(db, enrichedSub);
          break;
        }
        case 'customer.subscription.deleted': {
          const sub = event.data.object as Stripe.Subscription;
          await upsertStripeOrder(db, subscriptionToCancellationOrder(sub));
          await syncSubscriptionStatusToMember(db, sub);
          break;
        }
        // A price edited in the Stripe dashboard must reach the purchase
        // pages promptly, so any catalogue change re-caches it immediately.
        // The scheduled refresh is only a backstop for missed deliveries.
        case 'product.created':
        case 'product.updated':
        case 'product.deleted':
        case 'price.created':
        case 'price.updated':
        case 'price.deleted':
          await refreshStripeProductCache(
            stripe,
            db,
            StripeCacheSource.Webhook,
          );
          break;
        default:
          // Acknowledge unhandled events so Stripe stops retrying them.
          break;
      }
      res.json({ received: true });
    } catch (error) {
      // Return 500 so Stripe retries with backoff.
      const message =
        error instanceof Error ? error.stack || error.message : String(error);
      logger.error('Stripe webhook handler failed', {
        eventType: event.type,
        error: message,
      });
      res.status(500).send(message);
    }
  },
);
