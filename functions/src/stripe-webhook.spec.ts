import { describe, it, expect, vi } from 'vitest';
import type Stripe from 'stripe';
import { OrderKind, OrderStatus } from './data-model/orders';
import { initMember } from './data-model/members';
import {
  sessionToStripeOrder,
  invoiceToStripeOrder,
  subscriptionToCancellationOrder,
  upsertStripeOrder,
  handleCheckoutSession,
} from './stripe-webhook';

// A minimal but realistic completed one-time Checkout Session. Only the fields
// the mapper reads are populated; the rest are cast away.
const session = {
  id: 'cs_test_123',
  object: 'checkout.session',
  created: 1751731200, // 2025-07-05T16:00:00Z
  mode: 'payment',
  status: 'complete',
  payment_status: 'paid',
  amount_total: 5500,
  currency: 'usd',
  customer: 'cus_abc',
  payment_intent: 'pi_abc',
  subscription: null,
  client_reference_id: 'member-FR102',
  metadata: { memberId: 'FR102' },
  customer_details: {
    email: 'buyer@example.com',
    name: 'Jane Buyer',
    address: {
      line1: '1 Rue de la Paix',
      line2: null,
      city: 'Paris',
      state: null,
      postal_code: '75002',
      country: 'FR',
    },
  },
  line_items: {
    object: 'list',
    data: [
      {
        id: 'li_1',
        description: 'Annual Membership',
        quantity: 1,
        amount_total: 5500,
        currency: 'usd',
        price: {
          id: 'price_annual',
          product: 'prod_membership',
        },
      },
    ],
  },
} as unknown as Stripe.Checkout.Session;

const renewalInvoice = {
  id: 'in_test_456',
  object: 'invoice',
  created: 1754323200,
  status: 'paid',
  billing_reason: 'subscription_cycle',
  amount_paid: 5500,
  currency: 'usd',
  customer: 'cus_abc',
  customer_email: 'buyer@example.com',
  customer_name: 'Jane Buyer',
  parent: {
    type: 'subscription_details',
    subscription_details: {
      subscription: 'sub_xyz',
      metadata: { memberId: 'FR102' },
    },
  },
  lines: {
    object: 'list',
    data: [
      {
        description: 'Annual Membership',
        quantity: 1,
        amount: 5500,
        currency: 'usd',
        pricing: {
          price_details: { price: 'price_annual', product: 'prod_membership' },
        },
      },
    ],
  },
} as unknown as Stripe.Invoice;

const canceledSubscription = {
  id: 'sub_xyz',
  object: 'subscription',
  status: 'canceled',
  canceled_at: 1756000000,
  ended_at: 1756000000,
  currency: 'usd',
  customer: 'cus_abc',
  metadata: { memberId: 'FR102' },
  items: {
    object: 'list',
    data: [
      {
        quantity: 1,
        price: {
          id: 'price_annual',
          product: 'prod_membership',
          nickname: 'Annual Membership',
          unit_amount: 5500,
          currency: 'usd',
        },
      },
    ],
  },
} as unknown as Stripe.Subscription;

describe('sessionToStripeOrder', () => {
  it('maps a completed checkout session to a checkout order', () => {
    const order = sessionToStripeOrder(session);
    expect(order.ilcAppOrderKind).toBe(OrderKind.Stripe);
    expect(order.stripeOrderType).toBe('checkout');
    // Dedup identity is the session id.
    expect(order.stripeObjectId).toBe('cs_test_123');
    expect(order.checkoutSessionId).toBe('cs_test_123');
    expect(order.paymentIntentId).toBe('pi_abc');
    expect(order.stripeCustomerId).toBe('cus_abc');
    expect(order.mode).toBe('payment');
    expect(order.paymentStatus).toBe('paid');
    expect(order.amountTotal).toBe(5500);
    expect(order.currency).toBe('usd');
    expect(order.customerEmail).toBe('buyer@example.com');
    expect(order.customerName).toBe('Jane Buyer');
    expect(order.billingAddress?.country).toBe('FR');
    expect(order.clientReferenceId).toBe('member-FR102');
    expect(order.metadata).toEqual({ memberId: 'FR102' });
    expect(order.created).toBe('2025-07-05T16:00:00.000Z');
    expect(order.lineItems).toEqual([
      {
        productId: 'prod_membership',
        priceId: 'price_annual',
        description: 'Annual Membership',
        quantity: 1,
        amountTotal: 5500,
        currency: 'usd',
      },
    ]);
  });

  it('formats specific variant instance in line item description', () => {
    const gradingSession = {
      ...session,
      id: 'cs_test_grading',
      line_items: {
        object: 'list',
        data: [
          {
            id: 'li_grading',
            description: 'GRADING : Student Levels',
            quantity: 1,
            amount_total: 30000,
            currency: 'usd',
            price: {
              id: 'price_stu8',
              product: 'prod_grading_student',
              nickname: 'Student Level 8',
            },
          },
        ],
      },
    } as unknown as Stripe.Checkout.Session;

    const order = sessionToStripeOrder(gradingSession);
    expect(order.lineItems[0].description).toBe('GRADING : Student Level 8');
  });

  it('uses the full line-item list when given, not just the expanded first page', () => {
    // An expanded session carries at most the first page of line items; the
    // webhook lists them all separately and passes them in.
    const session = {
      id: 'cs_many',
      created: 1747267200,
      mode: 'payment',
      status: 'complete',
      payment_status: 'paid',
      amount_total: 120000,
      currency: 'usd',
      metadata: {},
      line_items: { data: [] },
    } as unknown as Stripe.Checkout.Session;
    const items = Array.from({ length: 15 }, (_, i) => ({
      description: `GRADING : Student Level ${(i % 11) + 1}`,
      quantity: 1,
      amount_total: 8000,
      currency: 'usd',
      price: { id: `price_${i}`, product: 'prod_grading', nickname: null },
    })) as unknown as Stripe.LineItem[];
    const order = sessionToStripeOrder(session, items);
    expect(order.lineItems).toHaveLength(15);
    expect(order.lineItems[14].priceId).toBe('price_14');
  });

  it('extracts receiptUrl from expanded payment_intent.latest_charge for one-time payments', () => {
    const expanded = {
      ...session,
      payment_intent: {
        id: 'pi_expanded_1',
        latest_charge: {
          id: 'ch_1',
          receipt_url: 'https://pay.stripe.com/receipts/payment/rcpt_123',
        },
      },
    } as unknown as Stripe.Checkout.Session;
    const order = sessionToStripeOrder(expanded);
    expect(order.paymentIntentId).toBe('pi_expanded_1');
    expect(order.receiptUrl).toBe('https://pay.stripe.com/receipts/payment/rcpt_123');
  });

  it('prefers expanded invoice.hosted_invoice_url for subscription checkouts', () => {
    const expanded = {
      ...session,
      mode: 'subscription',
      invoice: {
        id: 'in_sub_1',
        hosted_invoice_url: 'https://invoice.stripe.com/i/acct_1/inv_123',
      },
      payment_intent: {
        id: 'pi_sub_1',
        latest_charge: { receipt_url: 'https://pay.stripe.com/receipts/fallback' },
      },
    } as unknown as Stripe.Checkout.Session;
    const order = sessionToStripeOrder(expanded);
    expect(order.invoiceId).toBe('in_sub_1');
    expect(order.receiptUrl).toBe('https://invoice.stripe.com/i/acct_1/inv_123');
  });
});

describe('invoiceToStripeOrder', () => {
  it('maps a subscription-cycle invoice to a renewal order', () => {
    const order = invoiceToStripeOrder(renewalInvoice);
    expect(order.stripeOrderType).toBe('renewal');
    expect(order.stripeObjectId).toBe('in_test_456');
    expect(order.invoiceId).toBe('in_test_456');
    expect(order.subscriptionId).toBe('sub_xyz');
    expect(order.mode).toBe('subscription');
    expect(order.paymentStatus).toBe('paid');
    expect(order.amountTotal).toBe(5500);
    expect(order.metadata).toEqual({ memberId: 'FR102' });
    expect(order.lineItems[0]).toEqual({
      productId: 'prod_membership',
      priceId: 'price_annual',
      description: 'Annual Membership',
      quantity: 1,
      amountTotal: 5500,
      currency: 'usd',
    });
  });

  it('captures hosted_invoice_url as receiptUrl on renewal invoices', () => {
    const withHosted = {
      ...renewalInvoice,
      hosted_invoice_url: 'https://invoice.stripe.com/i/acct_1/renewal_456',
    } as unknown as Stripe.Invoice;
    expect(invoiceToStripeOrder(withHosted).receiptUrl).toBe(
      'https://invoice.stripe.com/i/acct_1/renewal_456',
    );
  });
});

describe('subscriptionToCancellationOrder', () => {
  it('maps a deleted subscription to a cancellation order', () => {
    const order = subscriptionToCancellationOrder(canceledSubscription);
    expect(order.stripeOrderType).toBe('cancellation');
    expect(order.stripeObjectId).toBe('sub_xyz');
    expect(order.subscriptionId).toBe('sub_xyz');
    expect(order.status).toBe('canceled');
    expect(order.paymentStatus).toBeNull();
    expect(order.amountTotal).toBeNull();
    expect(order.lineItems[0].productId).toBe('prod_membership');
  });
});

describe('upsertStripeOrder idempotency', () => {
  it('skips duplicate fulfillment when a processed order is redelivered for the same member', async () => {
    const memberUpdateSpy = vi.fn().mockResolvedValue({});
    const mirroredOrderSetSpy = vi.fn().mockResolvedValue({});
    const existingOrderSetSpy = vi.fn().mockResolvedValue({});

    const sampleMember = {
      ...initMember(),
      docId: 'mem_fr102',
      memberId: 'FR102',
      emails: ['buyer@example.com'],
      currentMembershipExpires: '2027-07-05',
    };

    const mockDb: any = {
      collection: vi.fn((colName: string) => {
        if (colName === 'orders') {
          return {
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                get: vi.fn().mockResolvedValue({
                  empty: false,
                  docs: [
                    {
                      id: 'order_existing_1',
                      data: () => ({ ilcAppOrderStatus: OrderStatus.Processed }),
                      ref: { set: existingOrderSetSpy },
                    },
                  ],
                }),
              }),
            }),
          };
        }
        if (colName === 'members') {
          return {
            doc: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({
                exists: true,
                id: 'mem_fr102',
                data: () => sampleMember,
              }),
              update: memberUpdateSpy,
              collection: vi.fn().mockReturnValue({
                doc: vi.fn().mockReturnValue({
                  get: vi.fn().mockResolvedValue({ exists: true }),
                  set: mirroredOrderSetSpy,
                }),
              }),
            }),
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
              }),
            }),
          };
        }
        if (colName === 'acl') {
          return {
            doc: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({
                exists: true,
                data: () => ({ memberDocIds: ['mem_fr102'] }),
              }),
            }),
          };
        }
        return {};
      }),
    };

    const order = sessionToStripeOrder({
      ...session,
      metadata: { memberDocId: 'mem_fr102' },
    } as unknown as Stripe.Checkout.Session);

    const docId = await upsertStripeOrder(mockDb, order);
    expect(docId).toBe('order_existing_1');
    // Order doc & subcollection mirror can be refreshed idempotently,
    // but member expiration fulfillment MUST NOT run a second time!
    expect(memberUpdateSpy).not.toHaveBeenCalled();
    expect(mirroredOrderSetSpy).toHaveBeenCalledTimes(1);
  });

  it('auto-creates a guest member account and fulfills a paid guest VOD checkout order', async () => {
    const batchSetSpy = vi.fn();
    const batchCommitSpy = vi.fn().mockResolvedValue({});
    const memberUpdateSpy = vi.fn().mockResolvedValue({});
    const memberVideoGrantSetSpy = vi.fn().mockResolvedValue({});
    const globalVideoGrantSetSpy = vi.fn().mockResolvedValue({});
    const mirroredOrderSetSpy = vi.fn().mockResolvedValue({});
    const mailAddSpy = vi.fn().mockResolvedValue({ id: 'mail_vod_1' });

    const newGuestRef = {
      id: 'mem_guest_ottavio',
      update: memberUpdateSpy,
      collection: vi.fn((subCol: string) => {
        if (subCol === 'videoGrants') {
          return {
            doc: vi.fn().mockReturnValue({ set: memberVideoGrantSetSpy }),
          };
        }
        if (subCol === 'orders') {
          return {
            doc: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({ exists: false }),
              set: mirroredOrderSetSpy,
            }),
          };
        }
        return {};
      }),
    };

    const mockDb: any = {
      batch: vi.fn(() => ({ set: batchSetSpy, update: vi.fn(), commit: batchCommitSpy })),
      runTransaction: vi.fn(async (fn: any) => {
        const tx = {
          get: vi.fn((target: any) => target.get()),
          set: batchSetSpy,
          update: vi.fn(),
        };
        const result = await fn(tx);
        await batchCommitSpy();
        return result;
      }),
      collection: vi.fn((colName: string) => {
        if (colName === 'orders') {
          return {
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
              }),
            }),
            add: vi.fn().mockResolvedValue({ id: 'order_vod_guest_1' }),
          };
        }
        if (colName === 'members') {
          return {
            doc: vi.fn((id?: string) => (id ? newGuestRef : newGuestRef)),
            where: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
              limit: vi.fn().mockReturnValue({
                get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
              }),
            }),
          };
        }
        if (colName === 'acl') {
          return {
            doc: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({ exists: false }),
            }),
          };
        }
        if (colName === 'video_grants') {
          return {
            doc: vi.fn().mockReturnValue({ set: globalVideoGrantSetSpy }),
          };
        }
        if (colName === 'system') {
          return {
            doc: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({ exists: false }),
            }),
          };
        }
        if (colName === 'mail') {
          return { add: mailAddSpy };
        }
        return {};
      }),
    };

    const guestVodSession = {
      ...session,
      id: 'cs_guest_vod_1',
      customer: null,
      client_reference_id: null,
      amount_total: 2000,
      metadata: {
        category: 'vod',
        orderType: 'vod',
        targetType: 'video',
        videoId: 'vimeo_123806394',
      },
      customer_details: {
        email: 'ottavio.lazzarotti@gmail.com',
        name: 'Ottavio Lazzarotti',
        address: {
          line1: null,
          line2: null,
          city: null,
          state: null,
          postal_code: null,
          country: 'FR',
        },
      },
      line_items: {
        object: 'list',
        data: [
          {
            id: 'li_vod_1',
            description: 'San Da Vol. 5 - Timing And Spacing',
            quantity: 1,
            amount_total: 2000,
            currency: 'usd',
            price: { id: 'price_vod_1', product: 'prod_vod_sanda5' },
          },
        ],
      },
    } as unknown as Stripe.Checkout.Session;

    const order = sessionToStripeOrder(guestVodSession);
    const orderDocId = await upsertStripeOrder(mockDb, order);

    expect(orderDocId).toBe('order_vod_guest_1');
    // Guest member + ACL created atomically
    expect(batchCommitSpy).toHaveBeenCalledTimes(1);
    expect(batchSetSpy).toHaveBeenCalledWith(
      newGuestRef,
      expect.objectContaining({
        name: 'Ottavio Lazzarotti',
        emails: ['ottavio.lazzarotti@gmail.com'],
        membershipType: 'NotYetAMember',
        country: 'France',
      }),
    );
    // Video grant provisioned in both member subcollection and global /video_grants
    expect(memberVideoGrantSetSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        docId: 'vimeo_123806394',
        videoId: 'vimeo_123806394',
        memberDocId: 'mem_guest_ottavio',
        memberEmail: 'ottavio.lazzarotti@gmail.com',
        amountPaidCents: 2000,
      }),
    );
    expect(globalVideoGrantSetSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        videoId: 'vimeo_123806394',
        memberDocId: 'mem_guest_ottavio',
        memberEmail: 'ottavio.lazzarotti@gmail.com',
      }),
    );
    // Order mirrored to guest member's orders subcollection
    expect(mirroredOrderSetSpy).toHaveBeenCalledTimes(1);
  });

  it('does not auto-create a guest member for unmapped non-VOD checkout orders', async () => {
    const batchSpy = vi.fn();
    const mockDb: any = {
      batch: batchSpy,
      collection: vi.fn((colName: string) => {
        if (colName === 'orders') {
          return {
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
              }),
            }),
            add: vi.fn().mockResolvedValue({ id: 'order_unknown_non_vod' }),
          };
        }
        if (colName === 'members') {
          return {
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
              }),
            }),
          };
        }
        if (colName === 'acl') {
          return {
            doc: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({ exists: false }),
            }),
          };
        }
        return {};
      }),
    };

    const nonVodSession = {
      ...session,
      id: 'cs_unknown_non_vod',
      customer: null,
      client_reference_id: null,
      metadata: {},
      customer_details: {
        email: 'mystery@example.com',
        name: 'Mystery Buyer',
        address: null,
      },
    } as unknown as Stripe.Checkout.Session;

    const orderDocId = await upsertStripeOrder(mockDb, sessionToStripeOrder(nonVodSession));
    expect(orderDocId).toBe('order_unknown_non_vod');
    expect(batchSpy).not.toHaveBeenCalled();
  });
});

describe('handleCheckoutSession setup mode', () => {
  it('updates subscription default_payment_method and masked card summary without creating an order in /orders', async () => {
    const ordersCollectionSpy = vi.fn();
    const memberUpdateSpy = vi.fn().mockResolvedValue({});
    const subUpdateSpy = vi.fn().mockResolvedValue({
      id: 'sub_mem_setup_1',
      status: 'active',
    });

    const sampleMember = {
      ...initMember(),
      docId: 'mem_setup_1',
      stripeSubscriptions: {
        sub_mem_setup_1: {
          subscriptionId: 'sub_mem_setup_1',
          type: 'membership',
          status: 'active',
          planName: 'Annual Membership',
          amount: 8500,
          currency: 'usd',
          interval: 'year',
          currentPeriodStart: '2026-01-01',
          currentPeriodEnd: '2027-01-01',
          nextAutoRenewDate: '2027-01-01',
          cancelAtPeriodEnd: false,
        },
      },
    };

    const mockDb: any = {
      collection: vi.fn((colName: string) => {
        if (colName === 'orders') {
          ordersCollectionSpy();
          return {};
        }
        if (colName === 'members') {
          return {
            doc: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({
                exists: true,
                id: 'mem_setup_1',
                data: () => sampleMember,
              }),
              update: memberUpdateSpy,
            }),
          };
        }
        return {};
      }),
    };

    const setupSession = {
      id: 'cs_setup_complete_1',
      object: 'checkout.session',
      mode: 'setup',
      status: 'complete',
      setup_intent: 'seti_test_123',
      metadata: {
        purpose: 'subscription_payment_method_update',
        subscriptionId: 'sub_mem_setup_1',
        memberDocId: 'mem_setup_1',
      },
    } as unknown as Stripe.Checkout.Session;

    const mockStripe: any = {
      checkout: {
        sessions: {
          retrieve: vi.fn().mockResolvedValue(setupSession),
        },
      },
      setupIntents: {
        retrieve: vi.fn().mockResolvedValue({
          id: 'seti_test_123',
          payment_method: {
            id: 'pm_card_visa_4242',
            type: 'card',
            card: {
              brand: 'visa',
              last4: '4242',
            },
          },
          metadata: {
            subscriptionId: 'sub_mem_setup_1',
            memberDocId: 'mem_setup_1',
          },
        }),
      },
      subscriptions: {
        update: subUpdateSpy,
      },
    };

    await handleCheckoutSession(mockStripe, setupSession, mockDb);

    expect(ordersCollectionSpy).not.toHaveBeenCalled();
    expect(subUpdateSpy).toHaveBeenCalledWith('sub_mem_setup_1', {
      default_payment_method: 'pm_card_visa_4242',
      expand: ['default_payment_method'],
    });
    expect(memberUpdateSpy).toHaveBeenCalledTimes(1);
    const updateArg = memberUpdateSpy.mock.calls[0][0];
    expect(updateArg.stripeSubscriptions?.['sub_mem_setup_1']).toEqual(
      expect.objectContaining({
        paymentMethodBrand: 'visa',
        paymentMethodLast4: '4242',
      }),
    );
  });
});
