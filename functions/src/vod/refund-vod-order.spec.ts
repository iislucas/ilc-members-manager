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
  isRefundableVodStripeOrder,
} from '../data-model/orders';
import { processVodOrderRefund } from './refund-vod-order';

function makeVodOrder(overrides: Partial<StripeOrder> = {}): StripeOrder {
  return {
    docId: 'order_vod_1',
    lastUpdated: '2026-10-20T13:39:04.000Z',
    ilcAppOrderKind: OrderKind.Stripe,
    ilcAppOrderStatus: OrderStatus.Processed,
    stripeOrderType: StripeOrderType.Checkout,
    stripeObjectId: 'cs_live_test_1',
    checkoutSessionId: 'cs_live_test_1',
    paymentIntentId: 'pi_live_test_1',
    stripeCustomerId: 'cus_123',
    mode: StripeCheckoutMode.Payment,
    status: 'complete',
    paymentStatus: StripePaymentStatus.Paid,
    customerEmail: 'student@example.com',
    customerName: 'Test Student',
    amountTotal: 4999,
    currency: 'usd',
    created: '2026-10-20T13:39:04.000Z',
    metadata: {
      category: 'vod',
      orderType: 'vod',
      memberDocId: 'member_1',
      targetType: 'video',
      videoId: 'vid_part_2',
    },
    clientReferenceId: 'member_1',
    lineItems: [
      {
        productId: 'prod_vod_1',
        priceId: 'price_1',
        description: 'Part 2: Offering Hands - Afternoon',
        quantity: 1,
        amountTotal: 4999,
        currency: 'usd',
      },
    ],
    ...overrides,
  };
}

function createMockDb(options: {
  orderData?: Record<string, unknown> | null;
  grantsByOrder?: Array<{ id: string; data: Record<string, unknown> }>;
  grantsBySession?: Array<{ id: string; data: Record<string, unknown> }>;
  memberOrderExists?: boolean;
}) {
  const orderUpdate = vi.fn().mockResolvedValue(undefined);
  const memberOrderUpdate = vi.fn().mockResolvedValue(undefined);
  const batchDelete = vi.fn();
  const batchCommit = vi.fn().mockResolvedValue(undefined);

  const memberGrantDocRefs: Array<{ memberDocId: string; videoId: string }> = [];

  const db = {
    batch: vi.fn(() => ({
      delete: batchDelete,
      commit: batchCommit,
    })),
    collection: vi.fn((colName: string) => {
      if (colName === 'orders') {
        return {
          doc: vi.fn((docId: string) => ({
            id: docId,
            get: vi.fn().mockResolvedValue({
              exists: options.orderData !== null && options.orderData !== undefined,
              id: docId,
              data: () => options.orderData,
            }),
            update: orderUpdate,
          })),
        };
      }
      if (colName === 'video_grants') {
        return {
          where: vi.fn((field: string) => ({
            get: vi.fn().mockResolvedValue({
              docs: (field === 'orderDocId'
                ? options.grantsByOrder || []
                : options.grantsBySession || []
              ).map((g) => ({
                id: g.id,
                ref: { path: `video_grants/${g.id}` },
                data: () => g.data,
              })),
            }),
          })),
        };
      }
      if (colName === 'members') {
        return {
          doc: vi.fn((memberDocId: string) => ({
            collection: vi.fn((sub: string) => {
              if (sub === 'videoGrants') {
                return {
                  doc: vi.fn((videoId: string) => {
                    memberGrantDocRefs.push({ memberDocId, videoId });
                    return { path: `members/${memberDocId}/videoGrants/${videoId}` };
                  }),
                };
              }
              if (sub === 'orders') {
                return {
                  doc: vi.fn((orderId: string) => ({
                    path: `members/${memberDocId}/orders/${orderId}`,
                    get: vi.fn().mockResolvedValue({
                      exists: options.memberOrderExists ?? true,
                    }),
                    update: memberOrderUpdate,
                  })),
                };
              }
              return { doc: vi.fn() };
            }),
          })),
        };
      }
      return { doc: vi.fn() };
    }),
  } as any;

  return {
    db,
    orderUpdate,
    memberOrderUpdate,
    batchDelete,
    batchCommit,
    memberGrantDocRefs,
  };
}

function createMockStripe(overrides: {
  existingRefunds?: Array<{ id: string; amount: number; status: string }>;
  createdRefund?: { id: string; amount: number; status: string };
  retrievedSession?: { payment_intent: string | null };
  createError?: Error;
} = {}) {
  const refundsList = vi.fn().mockResolvedValue({
    data: overrides.existingRefunds || [],
  });
  const refundsCreate = overrides.createError
    ? vi.fn().mockRejectedValue(overrides.createError)
    : vi.fn().mockResolvedValue(
        overrides.createdRefund || {
          id: 're_live_123',
          amount: 4999,
          status: 'succeeded',
        },
      );
  const sessionRetrieve = vi.fn().mockResolvedValue(
    overrides.retrievedSession || { payment_intent: 'pi_from_session' },
  );

  const stripe = {
    refunds: {
      list: refundsList,
      create: refundsCreate,
    },
    checkout: {
      sessions: {
        retrieve: sessionRetrieve,
      },
    },
  } as any;

  return { stripe, refundsList, refundsCreate, sessionRetrieve };
}

describe('isRefundableVodStripeOrder', () => {
  it('returns true for a paid one-time Stripe VOD order', () => {
    expect(isRefundableVodStripeOrder(makeVodOrder())).toBe(true);
  });

  it('returns false when already refunded', () => {
    expect(
      isRefundableVodStripeOrder(
        makeVodOrder({ paymentStatus: StripePaymentStatus.Refunded }),
      ),
    ).toBe(false);
    expect(
      isRefundableVodStripeOrder(makeVodOrder({ refundId: 're_existing' })),
    ).toBe(false);
  });

  it('returns false for subscriptions, renewals, or non-VOD orders', () => {
    expect(
      isRefundableVodStripeOrder(
        makeVodOrder({ mode: StripeCheckoutMode.Subscription }),
      ),
    ).toBe(false);
    expect(
      isRefundableVodStripeOrder(
        makeVodOrder({ stripeOrderType: StripeOrderType.Renewal }),
      ),
    ).toBe(false);
    expect(
      isRefundableVodStripeOrder(
        makeVodOrder({
          metadata: { orderType: 'membership', memberDocId: 'm1' },
          lineItems: [
            {
              productId: 'prod_mem',
              priceId: 'price_mem',
              description: 'Annual Membership',
              quantity: 1,
              amountTotal: 10000,
              currency: 'usd',
            },
          ],
        }),
      ),
    ).toBe(false);
  });

  it('returns false for event registrations even if video metadata is present', () => {
    expect(
      isRefundableVodStripeOrder(
        makeVodOrder({
          metadata: {
            orderType: 'event_registration',
            eventDocId: 'evt_1',
            videoId: 'vid_1',
          },
        }),
      ),
    ).toBe(false);
  });
});

describe('processVodOrderRefund', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('issues a Stripe refund, revokes order-linked grants across both collections, and updates order + member mirror', async () => {
    const order = makeVodOrder({ ilcAppNotes: 'Original note' });
    const { db, orderUpdate, memberOrderUpdate, batchDelete, batchCommit } =
      createMockDb({
        orderData: order,
        grantsByOrder: [
          {
            id: 'member_1_vid_part_2',
            data: {
              docId: 'vid_part_2',
              videoId: 'vid_part_2',
              memberDocId: 'member_1',
              orderDocId: 'order_vod_1',
            },
          },
        ],
      });
    const { stripe, refundsCreate } = createMockStripe();

    const result = await processVodOrderRefund({
      db,
      stripe,
      orderDocId: 'order_vod_1',
      callerEmail: 'admin@iliqchuan.com',
      reason: 'duplicate',
      note: 'Bought single part after full series',
      revokeAccess: true,
    });

    expect(refundsCreate).toHaveBeenCalledWith(
      {
        payment_intent: 'pi_live_test_1',
        reason: 'duplicate',
        metadata: {
          orderDocId: 'order_vod_1',
          refundedBy: 'admin@iliqchuan.com',
          source: 'ilc-admin-portal',
        },
      },
      { idempotencyKey: 'refund-vod-order-order_vod_1' },
    );

    expect(batchDelete).toHaveBeenCalledTimes(2);
    expect(batchDelete).toHaveBeenCalledWith({
      path: 'video_grants/member_1_vid_part_2',
    });
    expect(batchDelete).toHaveBeenCalledWith({
      path: 'members/member_1/videoGrants/vid_part_2',
    });
    expect(batchCommit).toHaveBeenCalledTimes(1);

    expect(orderUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentStatus: StripePaymentStatus.Refunded,
        refundId: 're_live_123',
        refundedAmount: 4999,
        refundedByEmail: 'admin@iliqchuan.com',
        refundReason: 'duplicate',
        revokedVideoGrantIds: ['vid_part_2'],
        ilcAppOrderStatus: OrderStatus.Processed,
        ilcAppOrderIssues: [],
      }),
    );
    const updatedNotes = orderUpdate.mock.calls[0][0].ilcAppNotes as string;
    expect(updatedNotes).toContain('Original note');
    expect(updatedNotes).toContain('Refunded 49.99 USD via Stripe (re_live_123)');
    expect(updatedNotes).toContain('Revoked 1 video grant(s): vid_part_2.');
    expect(updatedNotes).toContain('Note: Bought single part after full series');

    expect(memberOrderUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentStatus: MemberOrderPaymentStatus.Refunded,
        fulfillmentStatus: MemberOrderFulfillmentStatus.Cancelled,
      }),
    );

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        orderDocId: 'order_vod_1',
        refundId: 're_live_123',
        refundedAmount: 4999,
        currency: 'usd',
        revokedVideoGrantIds: ['vid_part_2'],
        alreadyRefundedInStripe: false,
      }),
    );
  });

  it('keeps video grants untouched when revokeAccess is false', async () => {
    const { db, batchDelete, orderUpdate } = createMockDb({
      orderData: makeVodOrder(),
      grantsByOrder: [
        {
          id: 'member_1_vid_part_2',
          data: { videoId: 'vid_part_2', memberDocId: 'member_1' },
        },
      ],
    });
    const { stripe, refundsCreate } = createMockStripe();

    const result = await processVodOrderRefund({
      db,
      stripe,
      orderDocId: 'order_vod_1',
      callerEmail: 'admin@iliqchuan.com',
      revokeAccess: false,
    });

    expect(refundsCreate).toHaveBeenCalledTimes(1);
    expect(batchDelete).not.toHaveBeenCalled();
    expect(result.revokedVideoGrantIds).toEqual([]);
    expect(orderUpdate.mock.calls[0][0].ilcAppNotes).toContain(
      'Video access kept per admin choice.',
    );
  });

  it('syncs existing full refund from Stripe without creating a duplicate refund', async () => {
    const { db, orderUpdate } = createMockDb({
      orderData: makeVodOrder(),
      grantsByOrder: [],
    });
    const { stripe, refundsCreate } = createMockStripe({
      existingRefunds: [
        { id: 're_dashboard_99', amount: 4999, status: 'succeeded' },
      ],
    });

    const result = await processVodOrderRefund({
      db,
      stripe,
      orderDocId: 'order_vod_1',
      callerEmail: 'admin@iliqchuan.com',
    });

    expect(refundsCreate).not.toHaveBeenCalled();
    expect(result.refundId).toBe('re_dashboard_99');
    expect(result.alreadyRefundedInStripe).toBe(true);
    expect(orderUpdate.mock.calls[0][0].ilcAppNotes).toContain(
      '(synced existing Stripe refund)',
    );
  });

  it('resolves paymentIntentId from Checkout Session when missing on the order doc', async () => {
    const { db } = createMockDb({
      orderData: makeVodOrder({ paymentIntentId: undefined }),
    });
    const { stripe, sessionRetrieve, refundsCreate } = createMockStripe({
      retrievedSession: { payment_intent: 'pi_resolved_777' },
    });

    await processVodOrderRefund({
      db,
      stripe,
      orderDocId: 'order_vod_1',
      callerEmail: 'admin@iliqchuan.com',
    });

    expect(sessionRetrieve).toHaveBeenCalledWith('cs_live_test_1');
    expect(refundsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ payment_intent: 'pi_resolved_777' }),
      expect.anything(),
    );
  });

  it('rejects already-refunded, missing, or non-VOD orders before calling Stripe', async () => {
    const { stripe, refundsCreate } = createMockStripe();

    const missing = createMockDb({ orderData: null });
    await expect(
      processVodOrderRefund({
        db: missing.db,
        stripe,
        orderDocId: 'missing_order',
        callerEmail: 'admin@iliqchuan.com',
      }),
    ).rejects.toThrow('not found');

    const alreadyRefunded = createMockDb({
      orderData: makeVodOrder({ paymentStatus: StripePaymentStatus.Refunded }),
    });
    await expect(
      processVodOrderRefund({
        db: alreadyRefunded.db,
        stripe,
        orderDocId: 'order_vod_1',
        callerEmail: 'admin@iliqchuan.com',
      }),
    ).rejects.toThrow('already been refunded');

    const nonVod = createMockDb({
      orderData: makeVodOrder({
        metadata: { orderType: 'membership' },
        lineItems: [
          {
            productId: 'prod_mem',
            priceId: 'price_mem',
            description: 'Membership',
            quantity: 1,
            amountTotal: 10000,
            currency: 'usd',
          },
        ],
      }),
    });
    await expect(
      processVodOrderRefund({
        db: nonVod.db,
        stripe,
        orderDocId: 'order_vod_1',
        callerEmail: 'admin@iliqchuan.com',
      }),
    ).rejects.toThrow('Video on Demand');

    expect(refundsCreate).not.toHaveBeenCalled();
  });
});
