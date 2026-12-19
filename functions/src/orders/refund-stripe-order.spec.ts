/* refund-stripe-order.spec.ts */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  MemberOrderFulfillmentStatus,
  MemberOrderPaymentStatus,
  OrderKind,
  OrderStatus,
  StripeCheckoutMode,
  StripeOrder,
  StripeOrderType,
  StripePaymentStatus,
  getStripeOrderRefundedAmount,
  getStripeOrderRefundedAmountForLineItem,
  getStripeOrderRemainingRefundableAmount,
  isRefundableStripeOrder,
} from '../data-model/orders';
import { processStripeOrderRefund } from './refund-stripe-order';

function makeMultiGradingOrder(overrides: Partial<StripeOrder> = {}): StripeOrder {
  return {
    docId: 'Hg1a5eU9G27LOsf2SEbT',
    lastUpdated: '2026-12-14T09:33:38.000Z',
    ilcAppOrderKind: OrderKind.Stripe,
    ilcAppOrderStatus: OrderStatus.Processed,
    stripeOrderType: StripeOrderType.Checkout,
    stripeObjectId: 'cs_live_test_grading',
    checkoutSessionId: 'cs_live_test_grading',
    paymentIntentId: 'pi_live_grading_1',
    mode: StripeCheckoutMode.Payment,
    status: 'complete',
    paymentStatus: StripePaymentStatus.Paid,
    customerEmail: 'student@example.com',
    customerName: 'Tom-Tom Steiner',
    amountTotal: 33000,
    currency: 'usd',
    created: '2026-12-14T09:33:38.000Z',
    metadata: {
      orderType: 'grading',
      gradingLevel: 'Student 3',
      gradingLevels: 'Student 3,Application 1,Student 4',
      memberDocId: 'member-1',
      memberId: 'DE38',
    },
    clientReferenceId: 'member-1',
    lineItems: [
      {
        productId: 'sqsp_grade_s',
        priceId: 'price_s3',
        description: 'GRADING : Student Level 3',
        quantity: 1,
        amountTotal: 8000,
        currency: 'usd',
      },
      {
        productId: 'sqsp_grade_a',
        priceId: 'price_a1',
        description: 'GRADING : Application Level 1',
        quantity: 1,
        amountTotal: 15000,
        currency: 'usd',
      },
      {
        productId: 'sqsp_grade_s',
        priceId: 'price_s4',
        description: 'GRADING : Student Level 4',
        quantity: 1,
        amountTotal: 10000,
        currency: 'usd',
      },
    ],
    ...overrides,
  };
}

function createMockDb(options: {
  order?: Record<string, unknown> | null;
  orderId?: string;
  memberOrderExists?: boolean;
  memberNameLookup?: string;
  videoGrants?: Array<{ id: string; data: Record<string, unknown> }>;
}) {
  const orderId = options.orderId || 'Hg1a5eU9G27LOsf2SEbT';
  const orderUpdate = vi.fn().mockResolvedValue(undefined);
  const memberOrderUpdate = vi.fn().mockResolvedValue(undefined);
  const batchDelete = vi.fn();
  const batchCommit = vi.fn().mockResolvedValue(undefined);

  const grants = options.videoGrants || [];
  const grantDocs = grants.map((g) => ({
    id: g.id,
    ref: { path: `video_grants/${g.id}` },
    data: () => g.data,
  }));

  const db = {
    batch: vi.fn(() => ({
      delete: batchDelete,
      commit: batchCommit,
    })),
    collection: vi.fn((name: string) => {
      if (name === 'orders') {
        return {
          doc: vi.fn((id: string) => ({
            id,
            get: vi.fn().mockResolvedValue({
              exists: Boolean(options.order) && id === orderId,
              id,
              data: () => options.order,
            }),
            update: orderUpdate,
          })),
        };
      }
      if (name === 'members') {
        return {
          where: vi.fn(() => ({
            limit: vi.fn(() => ({
              get: vi.fn().mockResolvedValue({
                empty: !options.memberNameLookup,
                docs: options.memberNameLookup
                  ? [{ data: () => ({ name: options.memberNameLookup }) }]
                  : [],
              }),
            })),
          })),
          doc: vi.fn((memberId: string) => ({
            collection: vi.fn((sub: string) => {
              if (sub === 'orders') {
                return {
                  doc: vi.fn((oId: string) => ({
                    path: `members/${memberId}/orders/${oId}`,
                    get: vi.fn().mockResolvedValue({
                      exists: options.memberOrderExists !== false,
                    }),
                    update: memberOrderUpdate,
                  })),
                };
              }
              return {
                doc: vi.fn((docId: string) => ({
                  path: `members/${memberId}/${sub}/${docId}`,
                })),
              };
            }),
          })),
        };
      }
      if (name === 'video_grants') {
        return {
          where: vi.fn(() => ({
            get: vi.fn().mockResolvedValue({ docs: grantDocs }),
          })),
        };
      }
      return {
        doc: vi.fn(() => ({
          get: vi.fn().mockResolvedValue({ exists: false }),
          update: vi.fn(),
        })),
      };
    }),
  };

  return {
    db: db as unknown as FirebaseFirestore.Firestore,
    orderUpdate,
    memberOrderUpdate,
    batchDelete,
    batchCommit,
  };
}

function createMockStripe(overrides: {
  existingRefunds?: Array<{ id: string; amount: number; status: string }>;
  createdRefund?: { id: string; amount: number; status: string };
  retrievedSession?: { payment_intent?: string | null; invoice?: string | null };
  retrievedInvoice?: { payment_intent?: string | null; charge?: string | null };
} = {}) {
  const refundsList = vi.fn().mockResolvedValue({
    data: overrides.existingRefunds || [],
  });
  const refundsCreate = vi.fn().mockImplementation(async (params: { amount?: number }) => {
    if (overrides.createdRefund) return overrides.createdRefund;
    return {
      id: 're_created_123',
      amount: params.amount ?? 8000,
      status: 'succeeded',
    };
  });
  const sessionRetrieve = vi.fn().mockResolvedValue(
    overrides.retrievedSession || { payment_intent: 'pi_from_session' },
  );
  const invoiceRetrieve = vi.fn().mockResolvedValue(
    overrides.retrievedInvoice || { payment_intent: 'pi_from_invoice' },
  );

  return {
    stripe: {
      refunds: { list: refundsList, create: refundsCreate },
      checkout: { sessions: { retrieve: sessionRetrieve } },
      invoices: { retrieve: invoiceRetrieve },
    } as unknown as import('stripe').default,
    refundsList,
    refundsCreate,
    sessionRetrieve,
    invoiceRetrieve,
  };
}

describe('orders refund helpers & processStripeOrderRefund', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('identifies any paid or partially refunded Stripe order with remaining balance as refundable', () => {
    const gradingOrder = makeMultiGradingOrder();
    expect(isRefundableStripeOrder(gradingOrder)).toBe(true);
    expect(getStripeOrderRefundedAmount(gradingOrder)).toBe(0);
    expect(getStripeOrderRemainingRefundableAmount(gradingOrder)).toBe(33000);

    const partial = makeMultiGradingOrder({
      paymentStatus: StripePaymentStatus.PartiallyRefunded,
      refundedAmount: 8000,
      refunds: [
        {
          refundId: 're_1',
          amount: 8000,
          currency: 'usd',
          refundedAt: '2026-12-19T10:00:00.000Z',
          issuedByEmail: 'admin@iliqchuan.com',
          items: [
            { lineItemIndex: 0, description: 'GRADING : Student Level 3', amount: 8000 },
          ],
        },
      ],
    });
    expect(isRefundableStripeOrder(partial)).toBe(true);
    expect(getStripeOrderRefundedAmount(partial)).toBe(8000);
    expect(getStripeOrderRemainingRefundableAmount(partial)).toBe(25000);
    expect(getStripeOrderRefundedAmountForLineItem(partial, 0)).toBe(8000);
    expect(getStripeOrderRefundedAmountForLineItem(partial, 1)).toBe(0);

    const fullyRefunded = makeMultiGradingOrder({
      paymentStatus: StripePaymentStatus.Refunded,
      refundedAmount: 33000,
    });
    expect(isRefundableStripeOrder(fullyRefunded)).toBe(false);
    expect(getStripeOrderRemainingRefundableAmount(fullyRefunded)).toBe(0);
  });

  it('issues a partial refund for a single grading line item and records issuer audit details', async () => {
    const order = makeMultiGradingOrder();
    const { db, orderUpdate, memberOrderUpdate } = createMockDb({
      order: order as unknown as Record<string, unknown>,
      memberNameLookup: 'Lucas Dixon',
    });
    const { stripe, refundsCreate } = createMockStripe();

    const result = await processStripeOrderRefund({
      db,
      stripe,
      orderDocId: order.docId,
      callerEmail: 'Lucas@iliqchuan.com',
      callerUid: 'uid-admin-1',
      items: [{ lineItemIndex: 0, amount: 8000 }],
      reason: 'duplicate',
      note: 'Already paid for Student Level 3 previously',
      idempotencyToken: 'req_abc_123',
    });

    expect(refundsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        payment_intent: 'pi_live_grading_1',
        amount: 8000,
        reason: 'duplicate',
        metadata: expect.objectContaining({
          orderDocId: order.docId,
          issuedByEmail: 'lucas@iliqchuan.com',
          issuedByUid: 'uid-admin-1',
          issuedByName: 'Lucas Dixon',
        }),
      }),
      { idempotencyKey: `refund-order-${order.docId}-req_abc_123` },
    );

    expect(result).toMatchObject({
      success: true,
      refundId: 're_created_123',
      refundedAmount: 8000,
      totalRefundedAmount: 8000,
      remainingRefundableAmount: 25000,
      isFullyRefunded: false,
      issuedByEmail: 'lucas@iliqchuan.com',
      issuedByUid: 'uid-admin-1',
      issuedByName: 'Lucas Dixon',
    });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      lineItemIndex: 0,
      description: 'GRADING : Student Level 3',
      amount: 8000,
      originalAmount: 8000,
    });

    expect(orderUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentStatus: StripePaymentStatus.PartiallyRefunded,
        refundedAmount: 8000,
        refundedByEmail: 'lucas@iliqchuan.com',
        refundedByUid: 'uid-admin-1',
        refundedByName: 'Lucas Dixon',
        refunds: [
          expect.objectContaining({
            refundId: 're_created_123',
            amount: 8000,
            issuedByEmail: 'lucas@iliqchuan.com',
            issuedByName: 'Lucas Dixon',
            note: 'Already paid for Student Level 3 previously',
          }),
        ],
      }),
    );

    // Partial refund marks mirrored member order as partially_refunded without cancelling fulfillment
    expect(memberOrderUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentStatus: MemberOrderPaymentStatus.PartiallyRefunded,
      }),
    );
    expect(memberOrderUpdate.mock.calls[0][0].fulfillmentStatus).toBeUndefined();
  });

  it('rejects re-refunding an already-refunded line item and allows refunding remaining items to completion', async () => {
    const partiallyRefundedOrder = makeMultiGradingOrder({
      paymentStatus: StripePaymentStatus.PartiallyRefunded,
      refundId: 're_part_1',
      refundedAmount: 8000,
      refunds: [
        {
          refundId: 're_part_1',
          amount: 8000,
          currency: 'usd',
          refundedAt: '2026-12-19T09:00:00.000Z',
          issuedByEmail: 'lucas@iliqchuan.com',
          items: [
            { lineItemIndex: 0, description: 'GRADING : Student Level 3', amount: 8000 },
          ],
        },
      ],
    });

    const { db } = createMockDb({
      order: partiallyRefundedOrder as unknown as Record<string, unknown>,
    });
    const { stripe } = createMockStripe({
      existingRefunds: [{ id: 're_part_1', amount: 8000, status: 'succeeded' }],
    });

    await expect(
      processStripeOrderRefund({
        db,
        stripe,
        orderDocId: partiallyRefundedOrder.docId,
        callerEmail: 'admin@iliqchuan.com',
        items: [{ lineItemIndex: 0, amount: 1000 }],
      }),
    ).rejects.toThrow(/exceeds its remaining refundable balance/i);

    const { db: db2, orderUpdate, memberOrderUpdate } = createMockDb({
      order: partiallyRefundedOrder as unknown as Record<string, unknown>,
    });
    const { stripe: stripe2 } = createMockStripe({
      existingRefunds: [{ id: 're_part_1', amount: 8000, status: 'succeeded' }],
      createdRefund: { id: 're_part_2', amount: 25000, status: 'succeeded' },
    });

    const res = await processStripeOrderRefund({
      db: db2,
      stripe: stripe2,
      orderDocId: partiallyRefundedOrder.docId,
      callerEmail: 'admin2@iliqchuan.com',
      callerName: 'Admin Two',
      items: [
        { lineItemIndex: 1, amount: 15000 },
        { lineItemIndex: 2, amount: 10000 },
      ],
    });

    expect(res.isFullyRefunded).toBe(true);
    expect(res.totalRefundedAmount).toBe(33000);
    expect(res.remainingRefundableAmount).toBe(0);
    expect(orderUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentStatus: StripePaymentStatus.Refunded,
        refundedAmount: 33000,
      }),
    );
    expect(orderUpdate.mock.calls[0][0].refunds).toHaveLength(2);
    expect(memberOrderUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentStatus: MemberOrderPaymentStatus.Refunded,
        fulfillmentStatus: MemberOrderFulfillmentStatus.Cancelled,
      }),
    );
  });

  it('resolves payment intent from invoiceId for subscription renewal orders', async () => {
    const renewalOrder = makeMultiGradingOrder({
      stripeOrderType: StripeOrderType.Renewal,
      paymentIntentId: undefined,
      checkoutSessionId: undefined,
      invoiceId: 'in_renewal_999',
      amountTotal: 10000,
      lineItems: [
        {
          productId: 'prod_mem',
          priceId: 'price_mem',
          description: 'Annual Membership Renewal',
          quantity: 1,
          amountTotal: 10000,
          currency: 'usd',
        },
      ],
    });
    const { db } = createMockDb({
      order: renewalOrder as unknown as Record<string, unknown>,
    });
    const { stripe, invoiceRetrieve, refundsCreate } = createMockStripe({
      retrievedInvoice: { payment_intent: 'pi_from_renewal_invoice' },
      createdRefund: { id: 're_renewal_1', amount: 10000, status: 'succeeded' },
    });

    const res = await processStripeOrderRefund({
      db,
      stripe,
      orderDocId: renewalOrder.docId,
      callerEmail: 'admin@iliqchuan.com',
      amount: 10000,
    });

    expect(invoiceRetrieve).toHaveBeenCalledWith('in_renewal_999');
    expect(refundsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        payment_intent: 'pi_from_renewal_invoice',
        amount: 10000,
      }),
      expect.any(Object),
    );
    expect(res.isFullyRefunded).toBe(true);
  });

  it('only revokes VideoGrants when revokeVideoAccess is explicitly true', async () => {
    const order = makeMultiGradingOrder({
      amountTotal: 4500,
      metadata: { orderType: 'vod', videoId: 'vid-1' },
      lineItems: [
        {
          productId: 'vod_1',
          priceId: 'price_vod_1',
          description: 'Butterfly Form VOD',
          quantity: 1,
          amountTotal: 4500,
          currency: 'usd',
        },
      ],
    });

    const { db, batchDelete, batchCommit } = createMockDb({
      order: order as unknown as Record<string, unknown>,
      videoGrants: [{ id: 'vg-1', data: { videoId: 'vid-1', memberDocId: 'member-1' } }],
    });
    const { stripe } = createMockStripe({
      createdRefund: { id: 're_vod_1', amount: 4500, status: 'succeeded' },
    });

    const kept = await processStripeOrderRefund({
      db,
      stripe,
      orderDocId: order.docId,
      callerEmail: 'admin@iliqchuan.com',
      amount: 4500,
      revokeVideoAccess: false,
    });
    expect(kept.revokedVideoGrantIds).toEqual([]);
    expect(batchCommit).not.toHaveBeenCalled();

    const { db: db2, batchDelete: bd2, batchCommit: bc2 } = createMockDb({
      order: order as unknown as Record<string, unknown>,
      videoGrants: [{ id: 'vg-1', data: { videoId: 'vid-1', memberDocId: 'member-1' } }],
    });
    const { stripe: stripe2 } = createMockStripe({
      createdRefund: { id: 're_vod_2', amount: 4500, status: 'succeeded' },
    });

    const revoked = await processStripeOrderRefund({
      db: db2,
      stripe: stripe2,
      orderDocId: order.docId,
      callerEmail: 'admin@iliqchuan.com',
      amount: 4500,
      revokeVideoAccess: true,
    });
    expect(revoked.revokedVideoGrantIds).toEqual(['vid-1']);
    expect(bd2).toHaveBeenCalledTimes(2);
    expect(bc2).toHaveBeenCalledTimes(1);
  });
});
