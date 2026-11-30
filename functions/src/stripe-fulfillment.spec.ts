import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as admin from 'firebase-admin';
import { StudentLevel, ApplicationLevel } from './data-model/curriculum';
import { GradingStatus, PaymentStatus, gradingDisplayId, orderDisplayNumber } from './data-model/gradings';
import { initMember, MembershipType } from './data-model/members';
import { NotificationKind } from './data-model/notifications';
import { initMemberOrder, OrderKind, MemberOrderKind, MemberOrderPaymentStatus, StripeOrder, StripeOrderType, StripeCheckoutMode, StripePaymentStatus, OrderStatus } from './data-model/orders';
import {
  encodeQuestionResponsesToMetadata,
  RegistrationQuestionKind,
} from './data-model/events';
import {
  cleanSubscriptionPlanName,
  createGuestMemberForStripeOrder,
  formatStripeOrderItemsSummary,
  fulfillStripeOrder,
  fulfillSpouseLifeMembership,
  isVodStripeOrder,
  mirrorOrderToMemberSubcollection,
  resolveMemberForStripeOrder,
  resolveStripeItemUrl,
  extendDateByYears,
  extendDateByMonths,
  syncSubscriptionStatusToMember,
  fulfillEventRegistration,
  gradingLevelForItem,
} from './stripe-fulfillment';
import { sendTransactionalEmail } from './email-dispatcher.js';
import { TransactionalEmailKey } from './data-model/mail';
import {
  eventRegistrationConfirmationBody,
  gradingPaymentConfirmationBody,
  gradingPaymentConfirmationSubject,
  orderConfirmationBody,
  subscriptionRenewalBody,
  vodGiftReceivedBody,
  vodPurchaseConfirmationBody,
} from './email-templates';

vi.mock('./email-dispatcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./email-dispatcher.js')>();
  return {
    ...actual,
    sendTransactionalEmail: vi.fn().mockResolvedValue('mock_mail_fulfillment'),
  };
});

// The address members are pointed at when a purchase needs a human is
// deployment configuration, and `environment.ts` is gitignored — so pin it here
// rather than asserting against whatever this machine happens to have. The
// literal is repeated inside the factory because vi.mock is hoisted above it.
const supportEmail = 'support@example.test';
vi.mock('./environment/environment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./environment/environment')>();
  return {
    environment: {
      ...actual.environment,
      // Sending is off; the displayed contact address is what members get.
      email: { from: '', contact: 'support@example.test' },
    },
  };
});

describe('stripe-fulfillment', () => {
  let mockDb: any;
  let mockMemberRef: any;
  let mockOrdersCollection: any;
  let mockGradingsCollection: any;
  let mockOrderDocSet: any;
  let mockNotificationSet: any;

  const sampleMember = {
    ...initMember(),
    docId: 'mem_123',
    memberId: 'US123',
    emails: ['sam@example.com'],
    currentMembershipExpires: '2028-05-15',
    membershipSubscriptionId: '',
    membershipNextAutoRenewDate: '',
    instructorLicenseExpires: '2028-05-15',
    instructorLicenseSubscriptionId: '',
    instructorLicenseNextAutoRenewDate: '',
    classVideoLibraryExpirationDate: '',
    classVideoLibrarySubscriptionId: '',
    classVideoLibraryNextAutoRenewDate: '',
  };

  let mockVideoGrantsSet: any;
  let mockMemberVideoGrantsSet: any;

  beforeEach(() => {
    mockNotificationSet = vi.fn().mockResolvedValue({});
    mockVideoGrantsSet = vi.fn().mockResolvedValue({});
    mockMemberVideoGrantsSet = vi.fn().mockResolvedValue({});
    mockMemberRef = {
      update: vi.fn().mockResolvedValue({}),
      collection: vi.fn((subCol: string) => {
        if (subCol === 'videoGrants') {
          return {
            doc: vi.fn().mockReturnValue({
              set: mockMemberVideoGrantsSet,
            }),
          };
        }
        return {
          doc: vi.fn().mockReturnValue({
            id: 'mock_doc_id',
            set: mockNotificationSet,
          }),
          where: vi.fn().mockReturnValue({
            get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
          }),
        };
      }),
    };

    mockOrderDocSet = vi.fn().mockResolvedValue({});
    mockOrdersCollection = {
      where: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
      add: vi.fn().mockResolvedValue({ id: 'new_order_id' }),
      doc: vi.fn().mockReturnValue({ set: mockOrderDocSet }),
    };

    mockGradingsCollection = {
      where: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
      add: vi.fn().mockResolvedValue({ id: 'new_grading_doc_id' }),
    };

    const mockCountersGet = vi.fn().mockResolvedValue({
      exists: true,
      data: () => ({
        memberIdCounters: { US: 100, FR: 200 },
        instructorIdCounter: 100,
        schoolIdCounter: 100,
      }),
    });

    const mockCountersSet = vi.fn().mockResolvedValue({});

    mockDb = {
      runTransaction: vi.fn().mockImplementation(async (fn) => {
        return fn({
          get: vi.fn().mockImplementation(async () => mockCountersGet()),
          set: mockCountersSet,
        });
      }),
      doc: vi.fn().mockImplementation((path: string) => {
        if (path === 'system/counters') {
          return {
            get: mockCountersGet,
            set: mockCountersSet,
          };
        }
        return {
          id: path,
          get: vi.fn().mockResolvedValue({ exists: false }),
          set: vi.fn().mockResolvedValue({}),
        };
      }),
      collection: vi.fn((colName: string) => {
        if (colName === 'members') {
          return {
            doc: vi.fn().mockReturnValue(mockMemberRef),
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                get: vi.fn().mockResolvedValue({
                  empty: false,
                  docs: [{ id: 'mem_123', data: () => ({ ...sampleMember }) }],
                }),
              }),
            }),
          };
        }
        if (colName === 'gradings') return mockGradingsCollection;
        if (colName === 'orders') return mockOrdersCollection;
        if (colName === 'acl') {
          return {
            doc: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({
                exists: true,
                data: () => ({ memberDocIds: ['mem_123'] }),
              }),
            }),
          };
        }
        if (colName === 'video_grants') {
          return {
            doc: vi.fn().mockReturnValue({
              set: mockVideoGrantsSet,
            }),
          };
        }
        if (colName === 'videos') {
          return {
            where: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
              limit: vi.fn().mockReturnValue({
                get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
              }),
            }),
          };
        }
        return {};
      }),
    };
  });

  it('resolves member from order metadata or customer email', async () => {
    const order: StripeOrder = {
      docId: '',
      lastUpdated: '2026-05-15T00:00:00Z',
      ilcAppOrderKind: OrderKind.Stripe,
      stripeOrderType: StripeOrderType.Checkout,
      stripeObjectId: 'cs_123',
      created: '2026-05-15T00:00:00Z',
      amountTotal: 8500,
      currency: 'usd',
      metadata: { memberDocId: 'mem_123' },
      lineItems: [],
    };

    mockMemberRef.get = vi.fn().mockResolvedValue({
      exists: true,
      id: 'mem_123',
      data: () => ({ ...sampleMember }),
    });

    const member = await resolveMemberForStripeOrder(mockDb, order);
    expect(member).toBeDefined();
    expect(member?.docId).toBe('mem_123');
  });

  it('mirrors order into /members/{memberDocId}/orders/{orderDocId} subcollection', async () => {
    const order: StripeOrder = {
      docId: '',
      lastUpdated: '2026-05-15T00:00:00Z',
      ilcAppOrderKind: OrderKind.Stripe,
      stripeOrderType: StripeOrderType.Checkout,
      stripeObjectId: 'cs_123',
      created: '2026-05-15T00:00:00Z',
      amountTotal: 8500,
      currency: 'usd',
      paymentStatus: StripePaymentStatus.Paid,
      lineItems: [
        {
          productId: 'prod_1',
          priceId: 'price_1',
          description: 'Annual Membership',
          quantity: 1,
          amountTotal: 8500,
          currency: 'usd',
        },
      ],
    };

    const memberSubDocSet = vi.fn().mockResolvedValue({});
    mockMemberRef.collection = vi.fn().mockReturnValue({
      doc: vi.fn().mockReturnValue({ set: memberSubDocSet }),
    });

    await mirrorOrderToMemberSubcollection(
      mockDb,
      sampleMember,
      order,
      'order_doc_123',
    );

    expect(mockMemberRef.collection).toHaveBeenCalledWith('orders');
    expect(memberSubDocSet).toHaveBeenCalledWith(
      expect.objectContaining({
        docId: 'order_doc_123',
        orderDocId: 'order_doc_123',
        memberDocId: 'mem_123',
        amountTotal: 8500,
        currency: 'usd',
        paymentStatus: MemberOrderPaymentStatus.Paid,
      }),
      { merge: true },
    );
  });

  it('fulfills membership subscription and sets auto-renew date on member doc', async () => {
    const order: StripeOrder = {
      docId: '',
      lastUpdated: '2026-05-15T00:00:00Z',
      ilcAppOrderKind: OrderKind.Stripe,
      stripeOrderType: StripeOrderType.Checkout,
      stripeObjectId: 'cs_123',
      subscriptionId: 'sub_mem_999',
      mode: StripeCheckoutMode.Subscription,
      created: '2026-05-15T00:00:00Z',
      amountTotal: 8500,
      currency: 'usd',
      lineItems: [
        {
          productId: 'prod_mem',
          priceId: 'price_mem',
          description: 'Annual Membership',
          quantity: 1,
          amountTotal: 8500,
          currency: 'usd',
        },
      ],
    };

    await fulfillStripeOrder(mockDb, sampleMember, order, 'order_doc_123');

    expect(mockMemberRef.update).toHaveBeenCalledWith(
      expect.objectContaining({
        membershipType: MembershipType.Annual,
        membershipSubscriptionId: 'sub_mem_999',
        membershipNextAutoRenewDate: '2027-05-15',
        currentMembershipExpires: '2029-05-15',
      }),
    );
  });

  // A member at Student 1: their next owed level is Student 2.
  const gradingMember = {
    ...sampleMember,
    studentLevel: StudentLevel.Level1,
    applicationLevel: ApplicationLevel.None,
  };

  it('auto-provisions a grading document when a member purchases a grading', async () => {
    const order: StripeOrder = {
      docId: '',
      lastUpdated: '2026-05-15T00:00:00Z',
      ilcAppOrderKind: OrderKind.Stripe,
      stripeOrderType: StripeOrderType.Checkout,
      stripeObjectId: 'cs_123',
      created: '2026-05-15T00:00:00Z',
      amountTotal: 5000,
      currency: 'usd',
      lineItems: [
        {
          productId: 'prod_grading',
          priceId: 'price_grading',
          // How Stripe line items are described (see formatLineItemDescription).
          description: 'GRADING : Student Level 2',
          quantity: 1,
          amountTotal: 5000,
          currency: 'usd',
        },
      ],
    };

    await fulfillStripeOrder(mockDb, gradingMember, order, 'order_doc_123');

    expect(mockGradingsCollection.add).toHaveBeenCalledWith(
      expect.objectContaining({
        studentMemberDocId: 'mem_123',
        studentMemberId: 'US123',
        orderId: 'order_doc_123',
        level: 'Student 2',
      }),
    );
    // Receipt and progression agree, so nobody is alerted.
    expect(mockOrderDocSet).not.toHaveBeenCalled();
    expect(mockNotificationSet).not.toHaveBeenCalled();
  });

  // Builds a gradings collection mock: the orderId de-duplication query returns
  // `orderDocs` (gradings this order already created; none by default), and the
  // per-member query returns `docs`.
  function mockMemberGradings(
    docs: Array<{ id: string; update: any; data: Record<string, unknown> }>,
    orderDocs: Array<{ id: string; data: Record<string, unknown> }> = [],
  ): void {
    mockGradingsCollection.where = vi.fn((field: string) => {
      if (field === 'studentMemberDocId') {
        return {
          get: vi.fn().mockResolvedValue({
            empty: docs.length === 0,
            docs: docs.map((d) => ({
              id: d.id,
              ref: { update: d.update },
              data: () => d.data,
            })),
          }),
        };
      }
      return {
        get: vi.fn().mockResolvedValue({
          empty: orderDocs.length === 0,
          docs: orderDocs.map((d) => ({ id: d.id, data: () => d.data })),
        }),
      };
    });
  }

  function gradingOrder(description: string, stripeObjectId: string): StripeOrder {
    return {
      docId: '',
      lastUpdated: '2026-05-15T00:00:00Z',
      ilcAppOrderKind: OrderKind.Stripe,
      stripeOrderType: StripeOrderType.Checkout,
      stripeObjectId,
      created: '2026-05-15T00:00:00Z',
      amountTotal: 5000,
      currency: 'usd',
      lineItems: [
        {
          productId: 'prod_grading',
          priceId: 'price_grading',
          description,
          quantity: 1,
          amountTotal: 8000,
          currency: 'usd',
        },
      ],
    };
  }

  it('settles an existing unpaid grading instead of creating a duplicate', async () => {
    const unpaidUpdate = vi.fn().mockResolvedValue({});
    mockMemberGradings([
      {
        id: 'existing_unpaid_grading',
        update: unpaidUpdate,
        data: {
          level: 'Student 2',
          status: GradingStatus.AwaitingRequest,
          paymentStatus: PaymentStatus.NotYetPaid,
        },
      },
    ]);

    await fulfillStripeOrder(
      mockDb,
      gradingMember,
      gradingOrder('GRADING : Student Level 2', 'cs_124'),
      'order_doc_124',
    );

    expect(mockGradingsCollection.add).not.toHaveBeenCalled();
    expect(unpaidUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: 'order_doc_124',
        paymentStatus: PaymentStatus.PaidByStripe,
      }),
    );
    // Receipt and progression agree, so nobody is alerted.
    expect(mockOrderDocSet).not.toHaveBeenCalled();
    expect(mockNotificationSet).not.toHaveBeenCalled();
  });

  it('does not step over an out-of-order unpaid grading at a later level', async () => {
    // Application 1 comes after Student 2, and Student 2 is what is owed next.
    const laterUpdate = vi.fn().mockResolvedValue({});
    mockMemberGradings([
      {
        id: 'unpaid_later_level',
        update: laterUpdate,
        data: {
          level: 'Application 1',
          status: GradingStatus.AwaitingRequest,
          paymentStatus: PaymentStatus.NotYetPaid,
        },
      },
    ]);

    await fulfillStripeOrder(
      mockDb,
      gradingMember,
      gradingOrder('GRADING : Student Level 2', 'cs_125'),
      'order_doc_125',
    );

    expect(laterUpdate).not.toHaveBeenCalled();
    expect(mockGradingsCollection.add).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'Student 2', orderId: 'order_doc_125' }),
    );
    expect(mockNotificationSet).not.toHaveBeenCalled();
  });

  it('creates the grading when a student buys a level above their current one', async () => {
    // Member is at Student 1 and buys Student 4. Booking ahead is allowed and
    // raises nothing.
    mockMemberGradings([]);

    await fulfillStripeOrder(
      mockDb,
      gradingMember,
      gradingOrder('GRADING : Student Level 4', 'cs_126'),
      'order_doc_126',
    );

    expect(mockGradingsCollection.add).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'Student 4',
        status: GradingStatus.AwaitingRequest,
        paymentStatus: PaymentStatus.PaidByStripe,
      }),
    );
    expect(mockOrderDocSet).not.toHaveBeenCalled();
    expect(mockNotificationSet).not.toHaveBeenCalled();
  });

  it('flags a payment for a level the student has already achieved', async () => {
    mockMemberGradings([]);

    // Member is at Student 3, so Student 2 is behind them.
    await fulfillStripeOrder(
      mockDb,
      {
        ...sampleMember,
        studentLevel: StudentLevel.Level3,
        applicationLevel: ApplicationLevel.None,
      },
      gradingOrder('GRADING : Student Level 2', 'cs_127'),
      'order_doc_127',
    );

    // The payment is never lost: the grading is created, held for review.
    expect(mockGradingsCollection.add).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'Student 2',
        status: GradingStatus.RequiresReview,
        paymentStatus: PaymentStatus.PaidByStripe,
        // The reason is stored on the grading for the admin who picks it up.
        reviewIssue: expect.stringContaining('at or below their current level'),
      }),
    );

    // Admins: flagging the order is what surfaces it in their feed.
    expect(mockOrderDocSet).toHaveBeenCalledWith(
      expect.objectContaining({
        ilcAppOrderStatus: OrderStatus.NeedsManualProcessing,
      }),
      { merge: true },
    );
    expect(JSON.stringify(mockOrderDocSet.mock.calls[0][0].ilcAppOrderIssues)).toContain(
      'at or below their current level',
    );

    // The member: what they paid, why it needs checking, and where to write.
    const notification = mockNotificationSet.mock.calls[0][0];
    expect(notification.kind).toBe(NotificationKind.OrderNeedsAttention);
    expect(notification.markdown).toContain('Student 2');
    expect(notification.markdown).toContain('USD 80.00');
    expect(notification.markdown).toContain('already shows');
    expect(notification.markdown).toContain(supportEmail);
    expect(notification.markdown).toContain('order_doc_127');
  });

  it('flags a payment for a level the student has already paid for', async () => {
    mockMemberGradings([
      {
        id: 'already_paid_grading',
        update: vi.fn().mockResolvedValue({}),
        data: {
          level: 'Student 2',
          status: GradingStatus.AwaitingRequest,
          paymentStatus: PaymentStatus.PaidByStripe,
        },
      },
    ]);

    await fulfillStripeOrder(
      mockDb,
      gradingMember,
      gradingOrder('GRADING : Student Level 2', 'cs_128'),
      'order_doc_128',
    );

    expect(mockGradingsCollection.add).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'Student 2',
        status: GradingStatus.RequiresReview,
      }),
    );
    expect(JSON.stringify(mockOrderDocSet.mock.calls[0][0].ilcAppOrderIssues)).toContain(
      'Duplicate grading payment',
    );
    expect(mockNotificationSet.mock.calls[0][0].markdown).toContain(
      'already paid for',
    );
  });

  it('books a fresh grading when paying after an unpaid failed attempt', async () => {
    // A NotPassed record is a closed attempt, so it is not settled by the
    // payment — the student is buying another go at that level.
    const failedUpdate = vi.fn().mockResolvedValue({});
    mockMemberGradings([
      {
        id: 'failed_unpaid',
        update: failedUpdate,
        data: {
          level: 'Student 2',
          status: GradingStatus.NotPassed,
          paymentStatus: PaymentStatus.NotYetPaid,
        },
      },
    ]);

    await fulfillStripeOrder(
      mockDb,
      gradingMember,
      gradingOrder('GRADING : Student Level 2', 'cs_129'),
      'order_doc_129',
    );

    expect(failedUpdate).not.toHaveBeenCalled();
    expect(mockGradingsCollection.add).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'Student 2',
        status: GradingStatus.AwaitingRequest,
      }),
    );
    expect(mockNotificationSet).not.toHaveBeenCalled();
  });

  it('flags a payment whose level cannot be recognised', async () => {
    mockMemberGradings([]);

    await fulfillStripeOrder(
      mockDb,
      gradingMember,
      gradingOrder('GRADING : Mystery Item', 'cs_130'),
      'order_doc_130',
    );

    expect(mockGradingsCollection.add).toHaveBeenCalledWith(
      expect.objectContaining({ status: GradingStatus.RequiresReview }),
    );
    expect(JSON.stringify(mockOrderDocSet.mock.calls[0][0].ilcAppOrderIssues)).toContain(
      'unrecognised level',
    );
    expect(mockNotificationSet.mock.calls[0][0].markdown).toContain(supportEmail);
  });

  it('does not stamp an order number onto the grading', async () => {
    // A grading's id comes from its own document (see gradingDisplayId), so
    // there is nothing order-derived to denormalize onto it.
    mockMemberGradings([]);

    await fulfillStripeOrder(
      mockDb,
      gradingMember,
      gradingOrder('GRADING : Student Level 2', 'cs_live_number_test'),
      'order_doc_num',
    );

    const created = mockGradingsCollection.add.mock.calls[0][0];
    expect(created.orderNumber).toBeUndefined();
    expect(created.orderId).toBe('order_doc_num');
    // Its reference is issued later, from the grading event date and its own
    // document id — nothing the purchase can supply.
    expect(gradingDisplayId({ ...created, docId: 'new_grading_doc_id' })).toBe('');
    expect(
      gradingDisplayId({ docId: 'new_grading_doc_id', gradingEventDate: '2026-09-01' }),
    ).toBe('202609-c_id');
  });

  it('trusts the level recorded in the order metadata over the line-item text', async () => {
    mockMemberGradings([]);
    const order = gradingOrder('GRADING : Some Renamed Product', 'cs_128');
    order.metadata = { orderType: 'grading', gradingLevel: 'Student 2' };

    await fulfillStripeOrder(mockDb, gradingMember, order, 'order_doc_128');

    expect(mockGradingsCollection.add).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'Student 2' }),
    );
    // Metadata level matches what is owed, so the odd description raises nothing.
    expect(mockNotificationSet).not.toHaveBeenCalled();
  });

  // An order buying several levels ahead: one line item per level, with the
  // levels recorded in the same order in `gradingLevels`.
  function multiLevelOrder(levels: string[], stripeObjectId: string): StripeOrder {
    const order = gradingOrder('GRADING : Student Levels', stripeObjectId);
    order.lineItems = levels.map((level, i) => ({
      productId: 'prod_grading',
      priceId: `price_grading_${i}`,
      description: `GRADING : ${level}`,
      quantity: 1,
      amountTotal: 8000,
      currency: 'usd',
    }));
    order.metadata = {
      orderType: 'grading',
      gradingLevel: levels[0],
      gradingLevels: levels.join(','),
    };
    return order;
  }

  it('creates one grading per level when several levels are bought at once', async () => {
    mockMemberGradings([]);

    await fulfillStripeOrder(
      mockDb,
      gradingMember,
      multiLevelOrder(['Student 2', 'Student 3', 'Application 1'], 'cs_multi'),
      'order_doc_multi',
    );

    const created = mockGradingsCollection.add.mock.calls.map((c: any[]) => c[0]);
    expect(created.map((g: { level: string }) => g.level)).toEqual([
      'Student 2',
      'Student 3',
      'Application 1',
    ]);
    for (const g of created) {
      expect(g.orderId).toBe('order_doc_multi');
      expect(g.status).toBe(GradingStatus.AwaitingRequest);
      expect(g.paymentStatus).toBe(PaymentStatus.PaidByStripe);
    }
    // Buying ahead is normal: nobody is alerted.
    expect(mockNotificationSet).not.toHaveBeenCalled();
  });

  it('only creates the missing levels when a multi-level order is reprocessed', async () => {
    mockMemberGradings(
      [],
      [{ id: 'already_made', data: { level: 'Student 2', orderId: 'order_doc_re' } }],
    );

    await fulfillStripeOrder(
      mockDb,
      gradingMember,
      multiLevelOrder(['Student 2', 'Student 3'], 'cs_re'),
      'order_doc_re',
    );

    expect(mockGradingsCollection.add).toHaveBeenCalledTimes(1);
    expect(mockGradingsCollection.add).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'Student 3', orderId: 'order_doc_re' }),
    );
  });

  it('sends ONE confirmation email for an order that bought several levels', async () => {
    vi.mocked(sendTransactionalEmail).mockClear();
    mockMemberGradings([]);
    const order = multiLevelOrder(['Student 2', 'Student 3', 'Application 1'], 'cs_one_email');

    await fulfillStripeOrder(
      mockDb,
      gradingMember,
      order,
      'order_doc_one_email',
    );

    const gradingEmails = vi
      .mocked(sendTransactionalEmail)
      .mock.calls.filter(([, msg]) => msg.templateKey === TransactionalEmailKey.GradingPaymentConfirmation);
    expect(gradingEmails).toHaveLength(1);
    expect(gradingEmails[0][1].replacements?.['gradingLevel']).toBe(
      'Student 2, Student 3, Application 1',
    );
    expect(gradingEmails[0][1].replacements?.['amount']).toBe('USD 240.00');
    expect(gradingEmails[0][1].replacements?.['gradingDate']).toBe(order.created.split('T')[0]);
    expect(gradingEmails[0][1].replacements?.['orderNumber']).toBe(
      orderDisplayNumber(order.created, 'cs_one_email'),
    );
    expect(gradingEmails[0][1].replacements?.['orderUrl']).toBe(
      'https://app.iliqchuan.com/my-orders/order_doc_one_email',
    );
  });

  it('sends nothing more when an already-processed order is re-processed', async () => {
    vi.mocked(sendTransactionalEmail).mockClear();
    mockMemberGradings(
      [],
      [
        { id: 'g2', data: { level: 'Student 2', orderId: 'order_doc_again' } },
        { id: 'g3', data: { level: 'Student 3', orderId: 'order_doc_again' } },
      ],
    );
    await fulfillStripeOrder(
      mockDb,
      gradingMember,
      multiLevelOrder(['Student 2', 'Student 3'], 'cs_again'),
      'order_doc_again',
    );
    expect(mockGradingsCollection.add).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(sendTransactionalEmail)
        .mock.calls.filter(([, msg]) => msg.templateKey === TransactionalEmailKey.GradingPaymentConfirmation),
    ).toHaveLength(0);
  });

  it('raises ONE student notification for an order with several problem items', async () => {
    // Student 1 is already achieved and the second item names no level.
    mockMemberGradings([]);
    const order = multiLevelOrder(['Student 1', 'Mystery'], 'cs_problems');
    order.metadata = { orderType: 'grading' };
    order.lineItems[0].description = 'GRADING : Student Level 1';
    order.lineItems[1].description = 'GRADING : Mystery Item';

    await fulfillStripeOrder(mockDb, gradingMember, order, 'order_doc_problems');

    expect(mockGradingsCollection.add).toHaveBeenCalledTimes(2);
    expect(mockNotificationSet).toHaveBeenCalledTimes(1);
    const notif = mockNotificationSet.mock.calls[0][0];
    expect(notif.markdown).toContain('Student 1');
    expect(notif.markdown).toContain('GRADING : Mystery Item');
    expect(notif.data.issues).toHaveLength(2);
  });

  it('fulfills a retrospective payment for an already-achieved level without flagging for review', async () => {
    mockMemberGradings([]);
    const order = multiLevelOrder(['Student 1'], 'cs_retro');
    order.metadata = {
      ...order.metadata,
      retrospectiveGrading: 'true',
    };

    await fulfillStripeOrder(mockDb, gradingMember, order, 'order_doc_retro');

    expect(mockGradingsCollection.add).toHaveBeenCalledTimes(1);
    expect(mockGradingsCollection.add).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'Student 1',
        status: GradingStatus.AwaitingRequest,
        paymentStatus: PaymentStatus.PaidByStripe,
        paymentNote: 'Retrospective payment for already-achieved level',
        reviewIssue: '',
      }),
    );
    expect(mockNotificationSet).not.toHaveBeenCalled();
  });

  it('still flags already-purchased when a retrospective payment duplicates an existing paid grading', async () => {
    mockMemberGradings([
      {
        id: 'paid_s1',
        update: vi.fn(),
        data: {
          level: 'Student 1',
          status: GradingStatus.Passed,
          paymentStatus: PaymentStatus.PaidByStripe,
        },
      },
    ]);
    const order = multiLevelOrder(['Student 1'], 'cs_retro_dup');
    order.metadata = {
      ...order.metadata,
      retrospectiveGrading: 'true',
    };

    await fulfillStripeOrder(mockDb, gradingMember, order, 'order_doc_retro_dup');

    expect(mockGradingsCollection.add).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'Student 1',
        status: GradingStatus.RequiresReview,
      }),
    );
    expect(mockNotificationSet).toHaveBeenCalledTimes(1);
  });

  describe('gradingLevelForItem', () => {
    it('reads each line item level from gradingLevels, in order', () => {
      const order = multiLevelOrder(['Student 2', 'Student 3'], 'cs_x');
      expect(gradingLevelForItem(order, 0)).toBe('Student 2');
      expect(gradingLevelForItem(order, 1)).toBe('Student 3');
      expect(gradingLevelForItem(order, 2)).toBe('');
    });

    it('falls back to gradingLevel for the only item of a single-level order', () => {
      const order = gradingOrder('GRADING : Student Level 2', 'cs_y');
      order.metadata = { gradingLevel: 'Student 2' };
      expect(gradingLevelForItem(order, 0)).toBe('Student 2');
      expect(gradingLevelForItem(order, 1)).toBe('');
    });

    it('returns "" when no level was recorded', () => {
      expect(gradingLevelForItem(gradingOrder('x', 'cs_z'), 0)).toBe('');
    });
  });

  it('fulfills monthly Class Video Library subscription on member doc', async () => {
    const order: StripeOrder = {
      docId: '',
      lastUpdated: '2026-05-15T00:00:00Z',
      ilcAppOrderKind: OrderKind.Stripe,
      stripeOrderType: StripeOrderType.Checkout,
      stripeObjectId: 'cs_vid_monthly',
      subscriptionId: 'sub_vid_monthly_123',
      mode: StripeCheckoutMode.Subscription,
      created: '2026-05-15T00:00:00Z',
      amountTotal: 2500,
      currency: 'usd',
      lineItems: [
        {
          productId: 'prod_vid',
          priceId: 'price_vid_monthly',
          description: 'Monthly Class Video Library Subscription',
          quantity: 1,
          amountTotal: 2500,
          currency: 'usd',
        },
      ],
    };

    await fulfillStripeOrder(mockDb, sampleMember, order, 'order_vid_123');

    expect(mockMemberRef.update).toHaveBeenCalledWith(
      expect.objectContaining({
        classVideoLibrarySubscription: true,
        classVideoLibrarySubscriptionId: 'sub_vid_monthly_123',
        classVideoLibraryLastRenewalDate: expect.any(String),
        classVideoLibraryExpirationDate: expect.any(String),
        classVideoLibraryNextAutoRenewDate: expect.any(String),
      }),
    );
  });

  it('fulfills annual Class Video Library subscription on member doc', async () => {
    const memberWithExistingSub = {
      ...sampleMember,
      classVideoLibrarySubscription: true,
      classVideoLibraryExpirationDate: '2028-06-01',
    };

    const order: StripeOrder = {
      docId: '',
      lastUpdated: '2026-05-15T00:00:00Z',
      ilcAppOrderKind: OrderKind.Stripe,
      stripeOrderType: StripeOrderType.Checkout,
      stripeObjectId: 'cs_vid_annual',
      subscriptionId: 'sub_vid_annual_456',
      mode: StripeCheckoutMode.Subscription,
      created: '2026-05-15T00:00:00Z',
      amountTotal: 25000,
      currency: 'usd',
      lineItems: [
        {
          productId: 'prod_vid',
          priceId: 'price_vid_annual',
          description: '1-Year Class Video Library Subscription (Annual)',
          quantity: 1,
          amountTotal: 25000,
          currency: 'usd',
        },
      ],
    };

    await fulfillStripeOrder(mockDb, memberWithExistingSub, order, 'order_vid_456');

    expect(mockMemberRef.update).toHaveBeenCalledWith(
      expect.objectContaining({
        classVideoLibrarySubscription: true,
        classVideoLibrarySubscriptionId: 'sub_vid_annual_456',
        classVideoLibraryExpirationDate: '2029-06-01',
        classVideoLibraryNextAutoRenewDate: '2027-05-15',
      }),
    );
  });

  it('auto-assigns a new memberId when a new member without memberId purchases annual membership', async () => {
    const memberWithoutId = {
      ...sampleMember,
      docId: 'mem_new_1',
      memberId: '',
      country: 'United States',
      firstMembershipStarted: '',
      currentMembershipExpires: '',
    };

    const order: StripeOrder = {
      docId: '',
      lastUpdated: '2026-05-15T00:00:00Z',
      ilcAppOrderKind: OrderKind.Stripe,
      stripeOrderType: StripeOrderType.Checkout,
      stripeObjectId: 'cs_new_annual',
      mode: StripeCheckoutMode.Payment,
      created: '2026-05-15T00:00:00Z',
      amountTotal: 8500,
      currency: 'usd',
      lineItems: [
        {
          productId: 'prod_mem',
          priceId: 'price_mem_annual',
          description: 'Annual Membership',
          quantity: 1,
          amountTotal: 8500,
          currency: 'usd',
        },
      ],
    };

    await fulfillStripeOrder(mockDb, memberWithoutId, order, 'order_new_annual');

    expect(mockMemberRef.update).toHaveBeenCalledWith(
      expect.objectContaining({
        membershipType: MembershipType.Annual,
        memberId: 'US101',
        firstMembershipStarted: expect.any(String),
        lastRenewalDate: expect.any(String),
        currentMembershipExpires: expect.any(String),
      }),
    );
    expect(memberWithoutId.memberId).toBe('US101');
  });

  it('auto-assigns a new memberId using order billingAddress country when member country is empty', async () => {
    const memberWithoutCountry = {
      ...sampleMember,
      docId: 'mem_new_2',
      memberId: '',
      country: '',
      firstMembershipStarted: '',
      currentMembershipExpires: '',
    };

    const order: StripeOrder = {
      docId: '',
      lastUpdated: '2026-05-15T00:00:00Z',
      ilcAppOrderKind: OrderKind.Stripe,
      stripeOrderType: StripeOrderType.Checkout,
      stripeObjectId: 'cs_new_fr',
      mode: StripeCheckoutMode.Payment,
      created: '2026-05-15T00:00:00Z',
      amountTotal: 8500,
      currency: 'usd',
      billingAddress: {
        country: 'FR',
      },
      lineItems: [
        {
          productId: 'prod_mem',
          priceId: 'price_mem_annual',
          description: 'Annual Membership',
          quantity: 1,
          amountTotal: 8500,
          currency: 'usd',
        },
      ],
    };

    await fulfillStripeOrder(mockDb, memberWithoutCountry, order, 'order_new_fr');

    expect(mockMemberRef.update).toHaveBeenCalledWith(
      expect.objectContaining({
        membershipType: MembershipType.Annual,
        memberId: 'FR201',
        country: 'France',
      }),
    );
    expect(memberWithoutCountry.memberId).toBe('FR201');
    expect(memberWithoutCountry.country).toBe('France');
  });

  it('auto-assigns a new memberId when a new member purchases lifetime membership', async () => {
    const memberWithoutId = {
      ...sampleMember,
      docId: 'mem_new_3',
      memberId: '',
      country: 'United States',
      firstMembershipStarted: '',
      currentMembershipExpires: '',
    };

    const order: StripeOrder = {
      docId: '',
      lastUpdated: '2026-05-15T00:00:00Z',
      ilcAppOrderKind: OrderKind.Stripe,
      stripeOrderType: StripeOrderType.Checkout,
      stripeObjectId: 'cs_new_life',
      mode: StripeCheckoutMode.Payment,
      created: '2026-05-15T00:00:00Z',
      amountTotal: 150000,
      currency: 'usd',
      lineItems: [
        {
          productId: 'prod_mem_life',
          priceId: 'price_mem_life',
          description: 'Lifetime Membership (Individual)',
          quantity: 1,
          amountTotal: 150000,
          currency: 'usd',
        },
      ],
    };

    await fulfillStripeOrder(mockDb, memberWithoutId, order, 'order_new_life');

    expect(mockMemberRef.update).toHaveBeenCalledWith(
      expect.objectContaining({
        membershipType: MembershipType.Life,
        memberId: 'US101',
        currentMembershipExpires: '9999-12-31',
        firstMembershipStarted: expect.any(String),
        lastRenewalDate: expect.any(String),
      }),
    );
    expect(memberWithoutId.memberId).toBe('US101');
  });

  it('handles unresolved country gracefully without assigning memberId and logs error', async () => {
    const memberWithInvalidCountry = {
      ...sampleMember,
      docId: 'mem_invalid_country',
      memberId: '',
      country: 'UnknownLand',
      firstMembershipStarted: '',
      currentMembershipExpires: '',
    };

    const order: StripeOrder = {
      docId: '',
      lastUpdated: '2026-05-15T00:00:00Z',
      ilcAppOrderKind: OrderKind.Stripe,
      stripeOrderType: StripeOrderType.Checkout,
      stripeObjectId: 'cs_invalid_country',
      mode: StripeCheckoutMode.Payment,
      created: '2026-05-15T00:00:00Z',
      amountTotal: 8500,
      currency: 'usd',
      lineItems: [
        {
          productId: 'prod_mem',
          priceId: 'price_mem_annual',
          description: 'Annual Membership',
          quantity: 1,
          amountTotal: 8500,
          currency: 'usd',
        },
      ],
    };

    await fulfillStripeOrder(mockDb, memberWithInvalidCountry, order, 'order_invalid_country');

    expect(mockMemberRef.update).toHaveBeenCalledWith(
      expect.objectContaining({
        membershipType: MembershipType.Annual,
      }),
    );
    expect(memberWithInvalidCountry.memberId).toBe('');
  });

  it('fulfills instructor license and assigns new instructor ID if member does not have one', async () => {
    const memberWithoutInstructorId = {
      ...sampleMember,
      docId: 'mem_new_instructor',
      instructorId: '',
      instructorLicenseExpires: '',
      instructorLicenseRenewalDate: '',
    };

    const order: StripeOrder = {
      docId: '',
      lastUpdated: '2026-05-15T00:00:00Z',
      ilcAppOrderKind: OrderKind.Stripe,
      stripeOrderType: StripeOrderType.Checkout,
      stripeObjectId: 'cs_lic_new_inst',
      mode: StripeCheckoutMode.Payment,
      created: '2026-05-15T00:00:00Z',
      amountTotal: 10000,
      currency: 'usd',
      metadata: {
        orderType: 'license',
        memberDocId: 'mem_new_instructor',
      },
      lineItems: [
        {
          productId: 'prod_lic',
          priceId: 'price_lic_annual',
          description: '1-Year Certified Instructor License',
          quantity: 1,
          amountTotal: 10000,
          currency: 'usd',
        },
      ],
    };

    await fulfillStripeOrder(mockDb, memberWithoutInstructorId, order, 'order_lic_123');

    expect(mockMemberRef.update).toHaveBeenCalledWith(
      expect.objectContaining({
        instructorId: '101',
        instructorLicenseType: 'Annual',
        instructorLicenseRenewalDate: expect.any(String),
        instructorLicenseExpires: expect.any(String),
      }),
    );
    expect(memberWithoutInstructorId.instructorId).toBe('101');
  });

  it('fulfills instructor license for existing instructor and extends expiry by 1 year', async () => {
    const existingInstructor = {
      ...sampleMember,
      docId: 'mem_existing_instructor',
      instructorId: '55',
      instructorLicenseExpires: '2028-05-15',
      instructorLicenseRenewalDate: '2027-05-15',
    };

    const order: StripeOrder = {
      docId: '',
      lastUpdated: '2026-05-15T00:00:00Z',
      ilcAppOrderKind: OrderKind.Stripe,
      stripeOrderType: StripeOrderType.Checkout,
      stripeObjectId: 'cs_lic_renew',
      subscriptionId: 'sub_lic_123',
      mode: StripeCheckoutMode.Subscription,
      created: '2026-05-15T00:00:00Z',
      amountTotal: 10000,
      currency: 'usd',
      metadata: {
        orderType: 'license',
        memberDocId: 'mem_existing_instructor',
      },
      lineItems: [
        {
          productId: 'prod_lic',
          priceId: 'price_lic_annual',
          description: 'Certified Instructor License',
          quantity: 1,
          amountTotal: 10000,
          currency: 'usd',
        },
      ],
    };

    await fulfillStripeOrder(mockDb, existingInstructor, order, 'order_lic_456');

    expect(mockMemberRef.update).toHaveBeenCalledWith(
      expect.objectContaining({
        instructorLicenseType: 'Annual',
        instructorLicenseExpires: '2029-05-15',
        instructorLicenseSubscriptionId: 'sub_lic_123',
        instructorLicenseNextAutoRenewDate: '2027-05-15',
      }),
    );
    // Preserves existing instructor ID
    expect(existingInstructor.instructorId).toBe('55');
  });

  describe('fulfillSpouseLifeMembership', () => {
    it('creates a new Life member when spouse record does not exist', async () => {
      const createdSpouseDocRef = {
        id: 'new_spouse_doc_123',
        set: vi.fn().mockResolvedValue({}),
        collection: vi.fn().mockReturnValue({
          doc: vi.fn().mockReturnValue({
            id: 'mock_order_doc',
            set: vi.fn().mockResolvedValue({}),
          }),
        }),
      };

      const customDb = {
        ...mockDb,
        collection: vi.fn((colName: string) => {
          if (colName === 'members') {
            return {
              doc: vi.fn((docId?: string) => {
                if (!docId) return createdSpouseDocRef;
                return mockMemberRef;
              }),
              where: vi.fn().mockReturnValue({
                where: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
                  }),
                }),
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
          return mockDb.collection(colName);
        }),
      };

      const order: StripeOrder = {
        docId: '',
        lastUpdated: '2026-05-15T00:00:00Z',
        ilcAppOrderKind: OrderKind.Stripe,
        stripeOrderType: StripeOrderType.Checkout,
        stripeObjectId: 'cs_life_spouse_123',
        mode: StripeCheckoutMode.Payment,
        created: '2026-05-15T00:00:00Z',
        amountTotal: 250000,
        currency: 'usd',
        metadata: {
          spouseName: 'Alex Doe',
          spouseEmail: 'alex@example.com',
          spouseDob: '1992-08-20',
          spouseCountry: 'United States',
        },
        lineItems: [
          {
            productId: 'prod_life',
            priceId: 'price_life_spouse',
            description: 'Life : + Spouse',
            quantity: 1,
            amountTotal: 250000,
            currency: 'usd',
          },
        ],
      };

      const spouseDocId = await fulfillSpouseLifeMembership(
        customDb,
        order,
        'order_life_spouse_123',
        sampleMember,
      );

      expect(spouseDocId).toBe('new_spouse_doc_123');
      expect(createdSpouseDocRef.set).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Alex Doe',
          emails: ['alex@example.com'],
          dateOfBirth: '1992-08-20',
          country: 'United States',
          membershipType: MembershipType.Life,
          currentMembershipExpires: '9999-12-31',
          memberId: 'US101',
        }),
      );
    });

    it('updates existing member to Life membership when spouse already exists', async () => {
      const existingSpouseMember = {
        ...initMember(),
        docId: 'mem_existing_spouse_456',
        memberId: 'US456',
        name: 'Alex Doe',
        emails: ['alex@example.com'],
        dateOfBirth: '1992-08-20',
        country: 'United States',
        membershipType: MembershipType.Annual,
        currentMembershipExpires: '2027-01-01',
      };

      const existingSpouseRef = {
        id: 'mem_existing_spouse_456',
        get: vi.fn().mockResolvedValue({
          exists: true,
          id: 'mem_existing_spouse_456',
          data: () => ({ ...existingSpouseMember }),
        }),
        update: vi.fn().mockResolvedValue({}),
        collection: vi.fn().mockReturnValue({
          doc: vi.fn().mockReturnValue({
            id: 'mock_order_doc',
            set: vi.fn().mockResolvedValue({}),
          }),
        }),
      };

      const customDb = {
        ...mockDb,
        collection: vi.fn((colName: string) => {
          if (colName === 'members') {
            return {
              doc: vi.fn().mockReturnValue(existingSpouseRef),
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  get: vi.fn().mockResolvedValue({
                    empty: false,
                    docs: [
                      {
                        id: 'mem_existing_spouse_456',
                        exists: true,
                        data: () => ({ ...existingSpouseMember }),
                      },
                    ],
                  }),
                }),
              }),
            };
          }
          if (colName === 'acl') {
            return {
              doc: vi.fn().mockReturnValue({
                get: vi.fn().mockResolvedValue({
                  exists: true,
                  data: () => ({ memberDocIds: ['mem_existing_spouse_456'] }),
                }),
              }),
            };
          }
          return mockDb.collection(colName);
        }),
      };

      const order: StripeOrder = {
        docId: '',
        lastUpdated: '2026-05-15T00:00:00Z',
        ilcAppOrderKind: OrderKind.Stripe,
        stripeOrderType: StripeOrderType.Checkout,
        stripeObjectId: 'cs_life_spouse_existing',
        mode: StripeCheckoutMode.Payment,
        created: '2026-05-15T00:00:00Z',
        amountTotal: 250000,
        currency: 'usd',
        metadata: {
          spouseName: 'Alex Doe',
          spouseEmail: 'alex@example.com',
          spouseDob: '1992-08-20',
          spouseCountry: 'United States',
        },
        lineItems: [
          {
            productId: 'prod_life',
            priceId: 'price_life_spouse',
            description: 'Lifetime Membership (with Spouse)',
            quantity: 1,
            amountTotal: 250000,
            currency: 'usd',
          },
        ],
      };

      const spouseDocId = await fulfillSpouseLifeMembership(
        customDb,
        order,
        'order_life_spouse_existing',
        sampleMember,
      );

      expect(spouseDocId).toBe('mem_existing_spouse_456');
      expect(existingSpouseRef.update).toHaveBeenCalledWith(
        expect.objectContaining({
          membershipType: MembershipType.Life,
          currentMembershipExpires: '9999-12-31',
          membershipNextAutoRenewDate: '',
        }),
      );
    });

    describe('School license fulfillment', () => {
      it('should renew an existing school license', async () => {
        const mockSchoolRef = {
          get: vi.fn().mockResolvedValue({
            exists: true,
            data: () => ({
              schoolLicenseExpires: '2027-01-01',
            }),
          }),
          update: vi.fn().mockResolvedValue({}),
        };

        const customDb = {
          ...mockDb,
          collection: vi.fn((colName: string) => {
            if (colName === 'schools') {
              return {
                doc: vi.fn().mockReturnValue(mockSchoolRef),
              };
            }
            if (colName === 'members') {
              return {
                doc: vi.fn().mockReturnValue(mockMemberRef),
              };
            }
            return mockDb.collection(colName);
          }),
        };

        const order: StripeOrder = {
          docId: '',
          lastUpdated: '2026-05-15T00:00:00Z',
          ilcAppOrderKind: OrderKind.Stripe,
          stripeOrderType: StripeOrderType.Checkout,
          stripeObjectId: 'cs_school_renew',
          mode: StripeCheckoutMode.Payment,
          created: '2026-05-15T00:00:00Z',
          amountTotal: 60000,
          currency: 'usd',
          metadata: {
            orderType: 'school',
            schoolDocId: 'school_123',
            schoolId: 'SCH-100',
            memberDocId: sampleMember.docId,
          },
          lineItems: [
            {
              productId: 'prod_school',
              priceId: 'price_school_yearly',
              description: '1-Year School Affiliation License',
              quantity: 1,
              amountTotal: 60000,
              currency: 'usd',
            },
          ],
        };

        await fulfillStripeOrder(customDb, sampleMember, order, 'order_sch_renew');

        expect(mockSchoolRef.update).toHaveBeenCalledWith(
          expect.objectContaining({
            schoolLicenseExpires: '2028-01-01',
          }),
        );
      });

      it('should create a new school and assign memberDocId as owner when purchasing for a new school', async () => {
        const createdSchoolData: any[] = [];
        const mockNewSchoolDocRef = {
          id: 'new_school_doc_789',
          set: vi.fn().mockImplementation(async (data) => {
            createdSchoolData.push(data);
          }),
        };

        const customDb = {
          ...mockDb,
          collection: vi.fn((colName: string) => {
            if (colName === 'schools') {
              return {
                doc: vi.fn().mockReturnValue(mockNewSchoolDocRef),
              };
            }
            if (colName === 'members') {
              return {
                doc: vi.fn().mockReturnValue(mockMemberRef),
              };
            }
            return mockDb.collection(colName);
          }),
        };

        const order: StripeOrder = {
          docId: '',
          lastUpdated: '2026-05-15T00:00:00Z',
          ilcAppOrderKind: OrderKind.Stripe,
          stripeOrderType: StripeOrderType.Checkout,
          stripeObjectId: 'cs_school_new',
          mode: StripeCheckoutMode.Payment,
          created: '2026-05-15T00:00:00Z',
          amountTotal: 60000,
          currency: 'usd',
          metadata: {
            orderType: 'school',
            isNewSchool: 'true',
            schoolName: 'ILC London Academy',
            schoolCountry: 'United Kingdom',
            schoolCity: 'London',
            schoolAddress: '10 Downing St',
            memberDocId: sampleMember.docId,
          },
          lineItems: [
            {
              productId: 'prod_school',
              priceId: 'price_school_yearly',
              description: '1-Year School Affiliation License',
              quantity: 1,
              amountTotal: 60000,
              currency: 'usd',
            },
          ],
        };

        await fulfillStripeOrder(customDb, sampleMember, order, 'order_sch_new');

        expect(mockNewSchoolDocRef.set).toHaveBeenCalledTimes(1);
        expect(createdSchoolData[0]).toEqual(
          expect.objectContaining({
            schoolName: 'ILC London Academy',
            schoolCountry: 'United Kingdom',
            schoolCity: 'London',
            schoolAddress: '10 Downing St',
            ownerMemberDocId: sampleMember.docId,
            schoolId: 'SCH-101',
          }),
        );
      });
    });

    describe('Date arithmetic & firstMembershipStarted preservation', () => {
      it('extendDateByYears extends 1 year from reference date when expired or empty', () => {
        expect(extendDateByYears('', 1, '2026-08-15')).toBe('2027-08-15');
        expect(extendDateByYears(null, 1, '2026-08-15')).toBe('2027-08-15');
        expect(extendDateByYears('2025-01-01', 1, '2026-08-15')).toBe('2027-08-15');
      });

      it('extendDateByYears extends from current expiry when renewing early while active', () => {
        expect(extendDateByYears('2026-12-31', 1, '2026-08-15')).toBe('2027-12-31');
        expect(extendDateByYears('2027-05-15', 2, '2026-08-15')).toBe('2029-05-15');
      });

      it('extendDateByYears preserves life membership (9999-12-31)', () => {
        expect(extendDateByYears('9999-12-31', 1, '2026-08-15')).toBe('9999-12-31');
      });

      it('extendDateByMonths extends 1 month from reference date when expired or empty', () => {
        expect(extendDateByMonths('', 1, '2026-08-15')).toBe('2026-09-15');
        expect(extendDateByMonths(null, 1, '2026-08-15')).toBe('2026-09-15');
        expect(extendDateByMonths('2026-01-01', 1, '2026-08-15')).toBe('2026-09-15');
      });

      it('extendDateByMonths extends from current expiry when renewing early while active', () => {
        expect(extendDateByMonths('2026-09-15', 1, '2026-08-20')).toBe('2026-10-15');
      });

      it('never overwrites existing firstMembershipStarted on annual membership renewal', async () => {
        const existingMember = {
          ...sampleMember,
          firstMembershipStarted: '2020-03-01',
          lastRenewalDate: '2025-05-15',
          currentMembershipExpires: '2026-05-15',
        };

        const order: StripeOrder = {
          docId: '',
          lastUpdated: '2026-08-15T00:00:00Z',
          ilcAppOrderKind: OrderKind.Stripe,
          stripeOrderType: StripeOrderType.Checkout,
          stripeObjectId: 'cs_renew_mem',
          mode: StripeCheckoutMode.Payment,
          created: '2026-08-15T00:00:00Z',
          amountTotal: 8500,
          currency: 'usd',
          metadata: { memberDocId: existingMember.docId },
          lineItems: [
            {
              productId: 'prod_mem',
              priceId: 'price_mem_annual',
              description: 'Annual Membership Renewal',
              quantity: 1,
              amountTotal: 8500,
              currency: 'usd',
            },
          ],
        };

        await fulfillStripeOrder(mockDb, existingMember, order, 'order_renew_mem');

        expect(mockMemberRef.update).toHaveBeenCalledWith(
          expect.objectContaining({
            lastRenewalDate: '2026-08-15',
            currentMembershipExpires: '2027-08-15',
          }),
        );
        // firstMembershipStarted must NOT be in the update payload
        const updateArgs = mockMemberRef.update.mock.calls[0][0];
        expect(updateArgs.firstMembershipStarted).toBeUndefined();
        expect(existingMember.firstMembershipStarted).toBe('2020-03-01');
      });

      it('sets firstMembershipStarted on first-time membership purchase when previously empty', async () => {
        const newMember = {
          ...sampleMember,
          firstMembershipStarted: '',
          lastRenewalDate: '',
          currentMembershipExpires: '',
        };

        const order: StripeOrder = {
          docId: '',
          lastUpdated: '2026-08-15T00:00:00Z',
          ilcAppOrderKind: OrderKind.Stripe,
          stripeOrderType: StripeOrderType.Checkout,
          stripeObjectId: 'cs_new_mem',
          mode: StripeCheckoutMode.Payment,
          created: '2026-08-15T00:00:00Z',
          amountTotal: 8500,
          currency: 'usd',
          metadata: { memberDocId: newMember.docId },
          lineItems: [
            {
              productId: 'prod_mem',
              priceId: 'price_mem_annual',
              description: 'Annual Membership',
              quantity: 1,
              amountTotal: 8500,
              currency: 'usd',
            },
          ],
        };

        await fulfillStripeOrder(mockDb, newMember, order, 'order_new_mem');

        expect(mockMemberRef.update).toHaveBeenCalledWith(
          expect.objectContaining({
            firstMembershipStarted: '2026-08-15',
            lastRenewalDate: '2026-08-15',
            currentMembershipExpires: '2027-08-15',
          }),
        );
      });

      it('correctly sets 1 month expiry for monthly video subscription and 1 year for annual video subscription', async () => {
        // Test Monthly
        const monthlyMember = {
          ...sampleMember,
          classVideoLibraryExpirationDate: '',
        };

        const monthlyOrder: StripeOrder = {
          docId: '',
          lastUpdated: '2026-08-15T00:00:00Z',
          ilcAppOrderKind: OrderKind.Stripe,
          stripeOrderType: StripeOrderType.Checkout,
          stripeObjectId: 'cs_video_monthly',
          mode: StripeCheckoutMode.Subscription,
          subscriptionId: 'sub_vid_month_123',
          created: '2026-08-15T00:00:00Z',
          amountTotal: 2500,
          currency: 'usd',
          metadata: { memberDocId: monthlyMember.docId },
          lineItems: [
            {
              productId: 'prod_video',
              priceId: 'price_video_monthly',
              description: 'Class Video Library Subscription (Monthly)',
              quantity: 1,
              amountTotal: 2500,
              currency: 'usd',
            },
          ],
        };

        await fulfillStripeOrder(mockDb, monthlyMember, monthlyOrder, 'order_vid_m');

        expect(mockMemberRef.update).toHaveBeenCalledWith(
          expect.objectContaining({
            classVideoLibrarySubscription: true,
            classVideoLibraryLastRenewalDate: '2026-08-15',
            classVideoLibraryExpirationDate: '2026-09-15',
            classVideoLibraryNextAutoRenewDate: '2026-09-15',
            stripeSubscriptions: expect.objectContaining({
              sub_vid_month_123: expect.objectContaining({
                interval: 'month',
                currentPeriodStart: '2026-08-15',
                currentPeriodEnd: '2026-09-15',
              }),
            }),
          }),
        );

        // Test Annual
        mockMemberRef.update.mockClear();
        const yearlyMember = {
          ...sampleMember,
          classVideoLibraryExpirationDate: '',
        };

        const yearlyOrder: StripeOrder = {
          docId: '',
          lastUpdated: '2026-08-15T00:00:00Z',
          ilcAppOrderKind: OrderKind.Stripe,
          stripeOrderType: StripeOrderType.Checkout,
          stripeObjectId: 'cs_video_yearly',
          mode: StripeCheckoutMode.Subscription,
          subscriptionId: 'sub_vid_year_456',
          created: '2026-08-15T00:00:00Z',
          amountTotal: 25000,
          currency: 'usd',
          metadata: { memberDocId: yearlyMember.docId },
          lineItems: [
            {
              productId: 'prod_video',
              priceId: 'price_video_yearly',
              description: 'Class Video Library Subscription (Annual)',
              quantity: 1,
              amountTotal: 25000,
              currency: 'usd',
            },
          ],
        };

        await fulfillStripeOrder(mockDb, yearlyMember, yearlyOrder, 'order_vid_y');

        expect(mockMemberRef.update).toHaveBeenCalledWith(
          expect.objectContaining({
            classVideoLibrarySubscription: true,
            classVideoLibraryLastRenewalDate: '2026-08-15',
            classVideoLibraryExpirationDate: '2027-08-15',
            classVideoLibraryNextAutoRenewDate: '2027-08-15',
            stripeSubscriptions: expect.objectContaining({
              sub_vid_year_456: expect.objectContaining({
                interval: 'year',
                currentPeriodStart: '2026-08-15',
                currentPeriodEnd: '2027-08-15',
              }),
            }),
          }),
        );
      });

      it('syncSubscriptionStatusToMember updates currentMembershipExpires and video expiration when active subscription renews', async () => {
        const memberWithSub = {
          ...sampleMember,
          membershipSubscriptionId: 'sub_mem_789',
          currentMembershipExpires: '2026-08-15',
          stripeSubscriptions: {
            sub_mem_789: {
              subscriptionId: 'sub_mem_789',
              status: 'active',
              currentPeriodEnd: '2026-08-15',
            },
          },
        };

        mockMemberRef.get = vi.fn().mockResolvedValue({
          exists: true,
          id: 'mem_123',
          data: () => memberWithSub,
        });

        const fakeSubscription: any = {
          id: 'sub_mem_789',
          status: 'active',
          cancel_at_period_end: false,
          current_period_end: Math.floor(new Date('2027-08-15T00:00:00Z').getTime() / 1000),
          metadata: { memberDocId: 'mem_123' },
        };

        await syncSubscriptionStatusToMember(mockDb, fakeSubscription);

        expect(mockMemberRef.update).toHaveBeenCalledWith(
          expect.objectContaining({
            membershipNextAutoRenewDate: '2027-08-15',
            currentMembershipExpires: '2027-08-15',
            stripeSubscriptions: expect.objectContaining({
              sub_mem_789: expect.objectContaining({
                status: 'active',
                currentPeriodEnd: '2027-08-15',
              }),
            }),
          }),
        );
      });
    });

    describe('VOD and gift fulfillment', () => {
      it('provisions personal VOD grant for buyer', async () => {
        const order: StripeOrder = {
          docId: 'order_vod_1',
          lastUpdated: '2026-05-15T00:00:00Z',
          ilcAppOrderKind: OrderKind.Stripe,
          stripeOrderType: StripeOrderType.Checkout,
          stripeObjectId: 'cs_vod_1',
          checkoutSessionId: 'cs_vod_1',
          created: '2026-05-15T00:00:00Z',
          customerEmail: 'sam@example.com',
          amountTotal: 2500,
          currency: 'usd',
          mode: StripeCheckoutMode.Payment,
          metadata: {
            memberDocId: 'mem_123',
            videoId: 'vid_spinning_hands',
            orderType: 'vod',
          },
          lineItems: [
            {
              description: 'Spinning Hands Workshop',
              quantity: 1,
              amountTotal: 2500,
              currency: 'usd',
              priceId: 'price_vod_1',
              productId: 'prod_vid_spinning_hands',
            },
          ],
        };

        mockMemberRef.get = vi.fn().mockResolvedValue({
          exists: true,
          id: 'mem_123',
          data: () => ({ ...sampleMember }),
        });

        await fulfillStripeOrder(mockDb, sampleMember, order, 'order_vod_1');

        expect(mockMemberVideoGrantsSet).toHaveBeenCalledWith(
          expect.objectContaining({
            docId: 'vid_spinning_hands',
            videoId: 'vid_spinning_hands',
            memberDocId: 'mem_123',
            grantKind: 'stripe_purchase',
          }),
        );
        expect(mockVideoGrantsSet).toHaveBeenCalledWith(
          expect.objectContaining({
            docId: 'vid_spinning_hands',
            videoId: 'vid_spinning_hands',
            memberDocId: 'mem_123',
            grantKind: 'stripe_purchase',
          }),
        );
      });

      it('provisions gifted VOD grant to recipient and sends notification', async () => {
        const order: StripeOrder = {
          docId: 'order_vod_gift_1',
          lastUpdated: '2026-05-15T00:00:00Z',
          ilcAppOrderKind: OrderKind.Stripe,
          stripeOrderType: StripeOrderType.Checkout,
          stripeObjectId: 'cs_gift_1',
          checkoutSessionId: 'cs_gift_1',
          created: '2026-05-15T00:00:00Z',
          customerEmail: 'sam@example.com',
          amountTotal: 4999,
          currency: 'usd',
          mode: StripeCheckoutMode.Payment,
          metadata: {
            memberDocId: 'mem_123',
            videoId: 'vid_level_3',
            isGift: 'true',
            recipientEmail: 'friend@example.com',
            recipientName: 'Kung Fu Friend',
            giftMessage: 'Happy Birthday! Enjoy training.',
            orderType: 'vod',
          },
          lineItems: [
            {
              description: 'Level 3 Complete Masterclass',
              quantity: 1,
              amountTotal: 4999,
              currency: 'usd',
              priceId: 'price_level_3',
              productId: 'prod_vid_level_3',
            },
          ],
        };

        const buyerMember = {
          ...sampleMember,
          docId: 'mem_123',
          name: 'Sam Chin',
        };

        const recipientMember = {
          ...initMember(),
          docId: 'mem_friend_456',
          name: 'Kung Fu Friend',
          emails: ['friend@example.com'],
        };

        mockMemberRef.get = vi.fn().mockImplementation(() =>
          Promise.resolve({
            exists: true,
            id: 'mem_123',
            data: () => buyerMember,
          }),
        );

        const originalCollection = mockDb.collection;
        mockDb.collection = vi.fn((colName: string) => {
          if (colName === 'acl') {
            return {
              doc: vi.fn((email: string) => ({
                get: vi.fn().mockResolvedValue({
                  exists: true,
                  data: () => ({
                    memberDocIds: email === 'friend@example.com' ? ['mem_friend_456'] : ['mem_123'],
                  }),
                }),
              })),
            };
          }
          if (colName === 'members') {
            return {
              doc: vi.fn((docId: string) => {
                if (docId === 'mem_friend_456') {
                  return {
                    get: vi.fn().mockResolvedValue({
                      exists: true,
                      id: 'mem_friend_456',
                      data: () => recipientMember,
                    }),
                    collection: vi.fn().mockReturnValue({
                      doc: vi.fn().mockReturnValue({
                        set: mockMemberVideoGrantsSet,
                      }),
                      where: vi.fn().mockReturnValue({
                        get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
                      }),
                    }),
                  };
                }
                return mockMemberRef;
              }),
              where: vi.fn((field: string, op: string, val: string) => {
                if (field === 'emails' && val === 'friend@example.com') {
                  return {
                    limit: vi.fn().mockReturnValue({
                      get: vi.fn().mockResolvedValue({
                        empty: false,
                        docs: [{ id: 'mem_friend_456', data: () => recipientMember }],
                      }),
                    }),
                  };
                }
                return {
                  limit: vi.fn().mockReturnValue({
                    get: vi.fn().mockResolvedValue({
                      empty: false,
                      docs: [{ id: 'mem_123', data: () => buyerMember }],
                    }),
                  }),
                };
              }),
            };
          }
          if (colName === 'video_grants') {
            return {
              doc: vi.fn().mockReturnValue({
                set: mockVideoGrantsSet,
              }),
            };
          }
          return originalCollection(colName);
        });

        await fulfillStripeOrder(mockDb, buyerMember, order, 'order_vod_gift_1');

        expect(mockVideoGrantsSet).toHaveBeenCalledWith(
          expect.objectContaining({
            docId: 'vid_level_3',
            videoId: 'vid_level_3',
            memberDocId: 'mem_friend_456',
            memberEmail: 'friend@example.com',
            grantKind: 'gift_purchase',
            giftedByName: 'Sam Chin',
            giftMessage: 'Happy Birthday! Enjoy training.',
          }),
        );

        // Recipient received vodGiftReceived email
        expect(sendTransactionalEmail).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            to: 'friend@example.com',
            templateKey: 'vodGiftReceived',
            replacements: expect.objectContaining({
              name: 'Kung Fu Friend',
              giverName: 'Sam Chin',
              videoTitle: 'Level 3 Complete Masterclass',
              giftMessage: 'Happy Birthday! Enjoy training.',
            }),
          }),
        );

        // Buyer received purchase confirmation indicating it was a gift
        expect(sendTransactionalEmail).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            to: 'sam@example.com',
            templateKey: 'vodPurchaseConfirmation',
            replacements: expect.objectContaining({
              videoTitle: 'Level 3 Complete Masterclass (Gift for Kung Fu Friend)',
            }),
          }),
        );
      });

      it('expands all series episodes and grants access to each episode when a series is purchased', async () => {
        const order: StripeOrder = {
          docId: 'order_series_1',
          lastUpdated: '2026-05-15T00:00:00Z',
          ilcAppOrderKind: OrderKind.Stripe,
          stripeOrderType: StripeOrderType.Checkout,
          stripeObjectId: 'cs_series_1',
          checkoutSessionId: 'cs_series_1',
          created: '2026-05-15T00:00:00Z',
          customerEmail: 'sam@example.com',
          amountTotal: 6000,
          currency: 'usd',
          mode: StripeCheckoutMode.Payment,
          metadata: {
            memberDocId: 'mem_123',
            seriesId: 'series_fundamentals',
            orderType: 'vod',
          },
          lineItems: [
            {
              description: 'Fundamentals 3-Part Series',
              quantity: 1,
              amountTotal: 6000,
              currency: 'usd',
              priceId: 'price_series_1',
              productId: 'prod_series_fundamentals',
            },
          ],
        };

        const ep1Doc = { id: 'ep_1', data: () => ({ title: 'Part 1', seriesId: 'series_fundamentals' }) };
        const ep2Doc = { id: 'ep_2', data: () => ({ title: 'Part 2', seriesId: 'series_fundamentals' }) };

        const origCol = mockDb.collection;
        mockDb.collection = vi.fn((colName: string) => {
          if (colName === 'videos') {
            return {
              where: vi.fn((field: string, op: string, val: string) => ({
                get: vi.fn().mockResolvedValue({
                  empty: false,
                  docs: field === 'seriesId' && val === 'series_fundamentals' ? [ep1Doc, ep2Doc] : [],
                }),
                limit: vi.fn().mockReturnValue({
                  get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
                }),
              })),
            };
          }
          return origCol(colName);
        });

        await fulfillStripeOrder(mockDb, sampleMember, order, 'order_series_1');

        // Series ID itself is granted with full amountPaidCents
        expect(mockMemberVideoGrantsSet).toHaveBeenCalledWith(
          expect.objectContaining({
            docId: 'series_fundamentals',
            videoId: 'series_fundamentals',
            memberDocId: 'mem_123',
            amountPaidCents: 6000,
          }),
        );
        // Both episodes are also granted, but with amountPaidCents: 0 so price is not multiplied
        expect(mockMemberVideoGrantsSet).toHaveBeenCalledWith(
          expect.objectContaining({
            docId: 'ep_1',
            videoId: 'ep_1',
            memberDocId: 'mem_123',
            amountPaidCents: 0,
          }),
        );
        expect(mockMemberVideoGrantsSet).toHaveBeenCalledWith(
          expect.objectContaining({
            docId: 'ep_2',
            videoId: 'ep_2',
            memberDocId: 'mem_123',
            amountPaidCents: 0,
          }),
        );
        // Confirmation email links directly to the first episode instead of bare /videos
        expect(sendTransactionalEmail).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            to: 'sam@example.com',
            templateKey: TransactionalEmailKey.VodPurchaseConfirmation,
            replacements: expect.objectContaining({
              videoUrl: expect.stringMatching(/\/videos\/ep_1$/),
              orderDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
              orderNumber: expect.stringMatching(/^\d{8}-\d{4}$/),
              orderUrl: 'https://app.iliqchuan.com/my-orders/order_series_1',
            }),
          }),
        );
      });
    });

    describe('isVodStripeOrder & createGuestMemberForStripeOrder', () => {
      it('identifies VOD orders from metadata or line items and excludes non-VOD orders', () => {
        const baseOrder: StripeOrder = {
          docId: 'o1',
          lastUpdated: '2026-11-22T00:00:00Z',
          ilcAppOrderKind: OrderKind.Stripe,
          stripeOrderType: StripeOrderType.Checkout,
          stripeObjectId: 'cs_1',
          mode: StripeCheckoutMode.Payment,
          paymentStatus: StripePaymentStatus.Paid,
          amountTotal: 2000,
          currency: 'usd',
          created: '2026-11-22T00:00:00Z',
          lineItems: [],
        };

        expect(isVodStripeOrder({ ...baseOrder, metadata: { orderType: 'vod' } })).toBe(true);
        expect(isVodStripeOrder({ ...baseOrder, metadata: { videoId: 'vimeo_123' } })).toBe(true);
        expect(isVodStripeOrder({ ...baseOrder, metadata: { seriesId: '35962' } })).toBe(true);
        expect(
          isVodStripeOrder({
            ...baseOrder,
            lineItems: [
              {
                description: 'San Da Vol. 5 Video On Demand',
                productId: 'prod_1',
                priceId: 'price_1',
                quantity: 1,
                amountTotal: 2000,
                currency: 'usd',
              },
            ],
          }),
        ).toBe(true);
        expect(
          isVodStripeOrder({
            ...baseOrder,
            metadata: { orderType: 'membership' },
            lineItems: [
              {
                description: 'Annual Membership',
                productId: 'prod_mem',
                priceId: 'price_mem',
                quantity: 1,
                amountTotal: 5500,
                currency: 'usd',
              },
            ],
          }),
        ).toBe(false);
      });

      it('creates a NotYetAMember profile and ACL doc for a guest VOD buyer', async () => {
        const batchSet = vi.fn();
        const batchUpdate = vi.fn();
        const batchCommit = vi.fn().mockResolvedValue(undefined);
        const newMemberRef = { id: 'guest_mem_001' };
        const aclDocRef = {
          id: 'ottavio@example.com',
          get: vi.fn().mockResolvedValue({ exists: false }),
        };

        const db: any = {
          batch: vi.fn(() => ({ set: batchSet, update: batchUpdate, commit: batchCommit })),
          collection: vi.fn((colName: string) => {
            if (colName === 'members') {
              return { doc: vi.fn(() => newMemberRef) };
            }
            if (colName === 'acl') {
              return { doc: vi.fn(() => aclDocRef) };
            }
            return {};
          }),
        };

        const order: StripeOrder = {
          docId: 'order_guest_1',
          lastUpdated: '2026-11-22T12:54:24.000Z',
          ilcAppOrderKind: OrderKind.Stripe,
          stripeOrderType: StripeOrderType.Checkout,
          stripeObjectId: 'cs_guest_1',
          stripeCustomerId: 'cus_guest_1',
          mode: StripeCheckoutMode.Payment,
          paymentStatus: StripePaymentStatus.Paid,
          customerEmail: '  Ottavio@Example.com ',
          customerName: 'Ottavio Lazzarotti',
          billingAddress: { country: 'FR' },
          amountTotal: 2000,
          currency: 'usd',
          created: '2026-11-22T12:54:24.000Z',
          metadata: { orderType: 'vod', videoId: 'vimeo_123806394' },
          lineItems: [],
        };

        const created = await createGuestMemberForStripeOrder(db, order);
        expect(created).not.toBeNull();
        expect(created?.docId).toBe('guest_mem_001');
        expect(created?.name).toBe('Ottavio Lazzarotti');
        expect(created?.emails).toEqual(['ottavio@example.com']);
        expect(created?.membershipType).toBe(MembershipType.NotYetAMember);
        expect(created?.memberId).toBe('');
        expect(created?.stripeCustomerId).toBe('cus_guest_1');
        expect(created?.country).toBe('France');

        expect(batchSet).toHaveBeenCalledWith(
          newMemberRef,
          expect.objectContaining({
            name: 'Ottavio Lazzarotti',
            emails: ['ottavio@example.com'],
            membershipType: MembershipType.NotYetAMember,
            stripeCustomerId: 'cus_guest_1',
          }),
        );
        expect(batchSet).toHaveBeenCalledWith(aclDocRef, {
          memberDocIds: ['guest_mem_001'],
          instructorIds: [],
          isAdmin: false,
          notYetLinkedToMember: true,
        });
        expect(batchCommit).toHaveBeenCalledTimes(1);
      });

      it('preserves existing ACL fields (e.g. isAdmin) when linking a newly created guest member', async () => {
        const batchSet = vi.fn();
        const batchUpdate = vi.fn();
        const batchCommit = vi.fn().mockResolvedValue(undefined);
        const newMemberRef = { id: 'guest_mem_002' };
        const aclDocRef = {
          id: 'admin-no-member@example.com',
          get: vi.fn().mockResolvedValue({
            exists: true,
            data: () => ({ memberDocIds: [], isAdmin: true }),
          }),
        };

        const db: any = {
          batch: vi.fn(() => ({ set: batchSet, update: batchUpdate, commit: batchCommit })),
          collection: vi.fn((colName: string) => {
            if (colName === 'members') return { doc: vi.fn(() => newMemberRef) };
            if (colName === 'acl') return { doc: vi.fn(() => aclDocRef) };
            return {};
          }),
        };

        const order: StripeOrder = {
          docId: 'order_guest_2',
          lastUpdated: '2026-11-22T12:54:24.000Z',
          ilcAppOrderKind: OrderKind.Stripe,
          stripeOrderType: StripeOrderType.Checkout,
          stripeObjectId: 'cs_guest_2',
          mode: StripeCheckoutMode.Payment,
          paymentStatus: StripePaymentStatus.Paid,
          customerEmail: 'admin-no-member@example.com',
          amountTotal: 2000,
          currency: 'usd',
          created: '2026-11-22T12:54:24.000Z',
          metadata: { orderType: 'vod', videoId: 'vimeo_1' },
          lineItems: [],
        };

        const created = await createGuestMemberForStripeOrder(db, order);
        expect(created?.docId).toBe('guest_mem_002');
        expect(batchUpdate).toHaveBeenCalledWith(aclDocRef, {
          memberDocIds: ['guest_mem_002'],
          notYetLinkedToMember: true,
        });
      });

      it('returns null when customerEmail is missing or invalid', async () => {
        const db: any = { batch: vi.fn(), collection: vi.fn() };
        const order: StripeOrder = {
          docId: 'order_no_email',
          lastUpdated: '2026-11-22T12:54:24.000Z',
          ilcAppOrderKind: OrderKind.Stripe,
          stripeOrderType: StripeOrderType.Checkout,
          stripeObjectId: 'cs_no_email',
          mode: StripeCheckoutMode.Payment,
          paymentStatus: StripePaymentStatus.Paid,
          amountTotal: 2000,
          currency: 'usd',
          created: '2026-11-22T12:54:24.000Z',
          metadata: { orderType: 'vod', videoId: 'vimeo_1' },
          lineItems: [],
        };

        expect(await createGuestMemberForStripeOrder(db, order)).toBeNull();
        expect(db.batch).not.toHaveBeenCalled();
      });
    });
  });

  describe('fulfillEventRegistration', () => {
    it('applies upgrade and is idempotent when duplicate webhooks arrive with same checkoutSessionId', async () => {
      let savedRegistration: any = null;
      const batchSetMock = vi.fn().mockImplementation((ref: any, data: any) => {
        savedRegistration = data;
      });
      const batchCommitMock = vi.fn().mockResolvedValue({});

      const existingReg = {
        docId: 'reg_existing',
        eventDocId: 'event_123',
        amountPaidCents: 4500,
        attendance: 'video_only',
        hasVideoAccess: true,
        stripeSessionId: 'cs_initial_session',
        upgradeHistory: [],
        questionResponses: [
          {
            questionId: 'q_exp',
            questionLabel: 'Experience Level',
            kind: RegistrationQuestionKind.Select,
            answerText: 'Intermediate',
            selectedOptions: [],
          },
        ],
      };

      const eventRegistrationDoc = {
        id: 'reg_existing',
        exists: true,
        data: () => existingReg,
      };

      const mockRegistrationsCol = {
        doc: vi.fn().mockReturnValue({
          get: vi.fn().mockImplementation(async () => {
            if (savedRegistration) {
              return {
                id: 'reg_existing',
                exists: true,
                data: () => savedRegistration,
              };
            }
            return eventRegistrationDoc;
          }),
        }),
      };

      const mockEventDoc = {
        exists: true,
        data: () => ({ title: 'Test Event', onlineJoiningLink: 'https://zoom.test' }),
        collection: vi.fn().mockReturnValue(mockRegistrationsCol),
      };

      const mockEventsCol = {
        doc: vi.fn().mockReturnValue(mockEventDoc),
      };

      const mockDbForReg: any = {
        batch: vi.fn().mockReturnValue({
          set: batchSetMock,
          commit: batchCommitMock,
        }),
        collection: vi.fn((name: string) => {
          if (name === 'events') return mockEventsCol;
          if (name === 'products') {
            return {
              doc: vi.fn().mockReturnValue({
                get: vi.fn().mockResolvedValue({ exists: false }),
              }),
            };
          }
          if (name === 'members') {
            return {
              doc: vi.fn().mockReturnValue({
                collection: vi.fn().mockReturnValue({
                  doc: vi.fn().mockReturnValue({
                    set: vi.fn().mockResolvedValue({}),
                  }),
                }),
              }),
            };
          }
          return {};
        }),
      };

      const upgradeOrder: StripeOrder = {
        docId: 'order_upgrade_1',
        lastUpdated: '2026-09-12T14:54:40Z',
        ilcAppOrderKind: OrderKind.Stripe,
        stripeOrderType: StripeOrderType.Checkout,
        stripeObjectId: 'cs_upgrade_session',
        checkoutSessionId: 'cs_upgrade_session',
        created: '2026-09-12T14:54:40Z',
        amountTotal: 1000,
        currency: 'usd',
        metadata: {
          orderType: 'event_registration',
          isUpgrade: 'true',
          existingRegistrationDocId: 'reg_existing',
          eventDocId: 'event_123',
          attendance: 'online',
          includeVideo: 'true',
          upgradeAmountCents: '1000',
          previouslyPaidCents: '4500',
          totalAmountPaidCents: '5500',
          ...encodeQuestionResponsesToMetadata([
            {
              questionId: 'q_exp',
              questionLabel: 'Experience Level',
              kind: RegistrationQuestionKind.Select,
              answerText: 'Overwritten Attempt',
              selectedOptions: [],
            },
            {
              questionId: 'q_zoom',
              questionLabel: 'Zoom Display Name',
              kind: RegistrationQuestionKind.ShortText,
              answerText: 'Alex Practitioner',
              selectedOptions: [],
            },
          ]),
        },
        lineItems: [],
      };

      // 1. First webhook delivery: applies upgrade
      await fulfillEventRegistration(mockDbForReg, upgradeOrder, 'order_upgrade_1', null);

      expect(batchCommitMock).toHaveBeenCalledTimes(1);
      expect(savedRegistration).toBeDefined();
      expect(savedRegistration.amountPaidCents).toBe(5500);
      expect(savedRegistration.attendance).toBe('online');
      expect(savedRegistration.questionResponses).toEqual([
        {
          questionId: 'q_exp',
          questionLabel: 'Experience Level',
          kind: RegistrationQuestionKind.Select,
          answerText: 'Intermediate', // Preserved read-only!
          selectedOptions: [],
        },
        {
          questionId: 'q_zoom',
          questionLabel: 'Zoom Display Name',
          kind: RegistrationQuestionKind.ShortText,
          answerText: 'Alex Practitioner',
          selectedOptions: [],
        },
      ]);
      expect(savedRegistration.upgradeHistory).toHaveLength(1);
      expect(savedRegistration.upgradeHistory[0].stripeSessionId).toBe('cs_upgrade_session');
      expect(savedRegistration.upgradeHistory[0].upgradeAmountCents).toBe(1000);

      // 2. Second webhook delivery (duplicate with same checkoutSessionId)
      await fulfillEventRegistration(mockDbForReg, upgradeOrder, 'order_upgrade_1', null);

      // Batch commit should NOT have been called again, and amountPaidCents should NOT have increased
      expect(batchCommitMock).toHaveBeenCalledTimes(1);
      expect(savedRegistration.amountPaidCents).toBe(5500);
      expect(savedRegistration.upgradeHistory).toHaveLength(1);
    });

    it('transactionally fulfills deposit registration, increments named capacityCounts on event & product, and grants catalog add-on VOD', async () => {
      let savedEventReg: Record<string, unknown> | null = null;
      let eventUpdatePayload: Record<string, unknown> | null = null;
      let productUpdatePayload: Record<string, unknown> | null = null;
      const globalGrantSet = vi.fn().mockResolvedValue({});

      const regDocRef = {
        kind: 'eventReg',
        get: vi.fn().mockImplementation(async () => ({
          id: 'order_dep_1',
          exists: Boolean(savedEventReg),
          data: () => savedEventReg || {},
        })),
      };

      const eventDocRef = {
        kind: 'eventDoc',
        get: vi.fn().mockResolvedValue({
          id: 'event_cap_1',
          exists: true,
          data: () => ({
            title: '4-Day Intensive',
            capacities: [{ id: 'hall_spots', label: 'Training Hall', description: '', limit: 20 }],
            capacityCounts: { hall_spots: 4 },
            inPersonRegistrationsCount: 4,
          }),
        }),
        collection: vi.fn().mockReturnValue({
          doc: vi.fn().mockReturnValue(regDocRef),
        }),
      };

      const prodDocRef = {
        kind: 'prodDoc',
        get: vi.fn().mockResolvedValue({
          id: 'prod_cap_1',
          exists: true,
          data: () => ({
            title: '4-Day Intensive',
            eventDocId: 'event_cap_1',
            inPersonRegistrationsCount: 4,
            capacityCounts: { hall_spots: 4 },
            pricingRules: {
              capacities: [{ id: 'hall_spots', label: 'Training Hall', description: '', limit: 20 }],
              earlyRegistration: { kind: 'disabled' },
              baseOptions: [
                {
                  id: 'two_day_pass',
                  label: '2-Day Pass',
                  description: '',
                  attendanceType: 'in_person',
                  eligibility: 'anyone',
                  capacityUsage: { hall_spots: 1 },
                  subSelection: {
                    kind: 'pick_suboptions',
                    pickCount: 2,
                    availableSuboptions: ['Friday', 'Saturday', 'Sunday'],
                  },
                  priceCents: 10000,
                  earlyRegistration: { kind: 'none' },
                },
              ],
              personDiscounts: [],
              addOns: [
                {
                  id: 'prep_video',
                  label: 'Prep Curriculum Video',
                  description: '',
                  spec: { kind: 'catalog_video', videoId: 'vid_prep_101' },
                  optionScope: { kind: 'all_options' },
                  priceCents: 1500,
                  earlyRegistration: { kind: 'none' },
                  onlyBeforeEventStart: false,
                },
              ],
              payment: {
                allowFullPayment: true,
                allowZeroDepositInPerson: true,
                depositPolicy: {
                  kind: 'enabled',
                  depositCents: 2000,
                  offlineInstructions: 'Cash at door',
                  refundPolicy: { kind: 'non_refundable' },
                },
              },
            },
          }),
        }),
      };

      const txMock = {
        get: vi.fn(async (ref: { get: () => Promise<unknown> }) => ref.get()),
        set: vi.fn((ref: { kind?: string }, data: Record<string, unknown>) => {
          if (ref.kind === 'eventReg') {
            savedEventReg = data;
          }
        }),
        update: vi.fn((ref: { kind?: string }, data: Record<string, unknown>) => {
          if (ref.kind === 'eventDoc') {
            eventUpdatePayload = data;
          } else if (ref.kind === 'prodDoc') {
            productUpdatePayload = data;
          }
        }),
      };

      const txDb: any = {
        runTransaction: vi.fn(async (fn: (tx: typeof txMock) => Promise<void>) => fn(txMock)),
        collection: vi.fn((colName: string) => {
          if (colName === 'events') {
            return { doc: vi.fn().mockReturnValue(eventDocRef) };
          }
          if (colName === 'products') {
            return { doc: vi.fn().mockReturnValue(prodDocRef) };
          }
          if (colName === 'videos') {
            return {
              doc: vi.fn().mockReturnValue({
                get: vi.fn().mockResolvedValue({
                  exists: true,
                  data: () => ({ title: 'Prep 101' }),
                }),
              }),
            };
          }
          if (colName === 'video_grants') {
            return {
              doc: vi.fn().mockReturnValue({
                set: globalGrantSet,
              }),
            };
          }
          return {};
        }),
      };

      const longBio = 'Training notes: '.repeat(35).trim();
      const depositOrder: StripeOrder = {
        docId: 'order_dep_1',
        lastUpdated: '2026-10-01T10:00:00Z',
        ilcAppOrderKind: OrderKind.Stripe,
        stripeOrderType: StripeOrderType.Checkout,
        stripeObjectId: 'cs_deposit_1',
        checkoutSessionId: 'cs_deposit_1',
        created: '2026-10-01T10:00:00Z',
        customerEmail: 'guest@example.com',
        amountTotal: 3500, // $20 deposit + $15 catalog video add-on
        currency: 'usd',
        metadata: {
          orderType: 'event_registration',
          eventDocId: 'event_cap_1',
          productId: 'prod_cap_1',
          attendeeName: 'Guest Practitioner',
          attendeeEmail: 'guest@example.com',
          role: 'non_member',
          attendance: 'in_person',
          includeVideo: 'false',
          optionId: 'two_day_pass',
          optionLabel: '2-Day Pass',
          selectedSuboptions: JSON.stringify(['Friday', 'Saturday']),
          selectedAddOnIds: JSON.stringify(['prep_video']),
          selectedAddOnLabels: JSON.stringify(['Prep Curriculum Video']),
          capacityUsage: JSON.stringify({ hall_spots: 1 }),
          paymentChoice: 'deposit',
          agreedTotalCents: '8500',
          depositCents: '2000',
          cashDueAtDoorCents: '5000',
          ...encodeQuestionResponsesToMetadata([
            {
              questionId: 'q_bio',
              questionLabel: 'Training Notes',
              kind: RegistrationQuestionKind.LongText,
              answerText: longBio,
              selectedOptions: [],
            },
          ]),
        },
        lineItems: [],
      };

      await fulfillEventRegistration(txDb, depositOrder, 'order_dep_1', null);

      expect(txDb.runTransaction).toHaveBeenCalledTimes(1);
      expect(savedEventReg).toMatchObject({
        docId: 'order_dep_1',
        status: 'deposit_paid',
        paymentChoice: 'deposit',
        optionId: 'two_day_pass',
        optionLabel: '2-Day Pass',
        selectedSuboptions: ['Friday', 'Saturday'],
        selectedAddOnIds: ['prep_video'],
        capacityUsage: { hall_spots: 1 },
        totalPriceCents: 8500,
        depositPaidCents: 2000,
        amountPaidCents: 3500,
        amountDueCents: 5000,
        paidAt: '',
        questionResponses: [
          {
            questionId: 'q_bio',
            questionLabel: 'Training Notes',
            kind: RegistrationQuestionKind.LongText,
            answerText: longBio,
            selectedOptions: [],
          },
        ],
      });
      // Non-member guests also receive confirmation emails with full package summary & door balance
      expect(sendTransactionalEmail).toHaveBeenCalledWith(
        txDb,
        expect.objectContaining({
          to: 'guest@example.com',
          templateKey: TransactionalEmailKey.EventRegistrationConfirmation,
          replacements: expect.objectContaining({
            name: 'Guest Practitioner',
            orderDate: '2026-10-01',
            orderNumber: orderDisplayNumber('2026-10-01T10:00:00Z', 'cs_deposit_1'),
            orderUrl: 'https://app.iliqchuan.com/events/event_cap_1',
            attendanceType: '2-Day Pass [Friday, Saturday] + Prep Curriculum Video',
            specialInstructions: expect.stringContaining(
              'Remaining Balance Due at Door: USD 50.00.',
            ),
            amount: '35.00 USD',
          }),
        }),
      );
      expect(eventUpdatePayload).toMatchObject({
        capacityCounts: { hall_spots: 5 },
        inPersonRegistrationsCount: 5,
      });
      expect(productUpdatePayload).toMatchObject({
        capacityCounts: { hall_spots: 5 },
        inPersonRegistrationsCount: 5,
      });
      expect(globalGrantSet).toHaveBeenCalledWith(
        expect.objectContaining({
          docId: 'vid_prep_101',
          videoId: 'vid_prep_101',
          memberEmail: 'guest@example.com',
        }),
        { merge: true },
      );
    });
  });

  describe('order and subscription renewal email formatting & dispatch', () => {
    it('cleans leading quantity prefixes in subscription plan names', () => {
      expect(cleanSubscriptionPlanName('1 × VIDEO : VID-LIBRARY')).toBe('VIDEO : VID-LIBRARY');
      expect(cleanSubscriptionPlanName('2 x Annual Membership')).toBe('Annual Membership');
      expect(cleanSubscriptionPlanName('MEMBERSHIP : Annual : Regular')).toBe('MEMBERSHIP : Annual : Regular');
      expect(cleanSubscriptionPlanName('')).toBe('ILC Subscription');
      expect(cleanSubscriptionPlanName(undefined)).toBe('ILC Subscription');
    });

    it('resolves member-accessible sub-page URLs per Stripe item category', () => {
      const base = 'https://app.iliqchuan.com';
      expect(
        resolveStripeItemUrl(
          { productId: 'p1', priceId: 'pr1', description: 'MEMBERSHIP : Annual : Regular', quantity: 1, amountTotal: 8500, currency: 'usd' },
          undefined,
          base,
        ),
      ).toBe('https://app.iliqchuan.com/members-area');
      expect(
        resolveStripeItemUrl(
          { productId: 'p2', priceId: 'pr2', description: 'VIDEO : VID-LIBRARY', quantity: 1, amountTotal: 799, currency: 'usd' },
          undefined,
          base,
        ),
      ).toBe('https://app.iliqchuan.com/class-video-library');
      expect(
        resolveStripeItemUrl(
          { productId: 'p3', priceId: 'pr3', description: 'Instructor License', quantity: 1, amountTotal: 10000, currency: 'usd' },
          undefined,
          base,
        ),
      ).toBe('https://app.iliqchuan.com/instructors-area');
      expect(
        resolveStripeItemUrl(
          { productId: 'p4', priceId: 'pr4', description: 'School License', quantity: 1, amountTotal: 15000, currency: 'usd' },
          undefined,
          base,
          { schoolId: 'SCH-42' },
        ),
      ).toBe('https://app.iliqchuan.com/school-license?schoolId=SCH-42');
    });

    it('formats order line items as a bulleted list with deep links when appBase is given', () => {
      expect(
        formatStripeOrderItemsSummary(
          [
            {
              productId: 'p1',
              priceId: 'pr1',
              description: 'MEMBERSHIP : Annual : Regular',
              quantity: 1,
              amountTotal: 8500,
              currency: 'usd',
            },
            {
              productId: 'p2',
              priceId: 'pr2',
              description: '2 × Extra Item',
              quantity: 2,
              amountTotal: 4000,
              currency: 'usd',
            },
          ],
          'USD',
          'https://app.iliqchuan.com',
        ),
      ).toBe(
        '• [MEMBERSHIP : Annual : Regular](https://app.iliqchuan.com/members-area) — 85.00 USD\n• 2× Extra Item — 40.00 USD',
      );
      expect(formatStripeOrderItemsSummary([], 'USD')).toBe('• ILC Purchase');
    });

    it('deep-links specific entities across all 6 templates and uses ILC HQ grading fee wording', () => {
      const base = 'https://app.iliqchuan.com';

      const orderBody = orderConfirmationBody({
        orderDate: '2026-11-29',
        orderNumber: '20261129-4821',
        orderUrl: `${base}/my-orders/ord_123`,
        amount: '85.00',
        currency: 'USD',
        appBase: base,
      });
      expect(orderBody).toContain('**Date of payment:** 2026-11-29');
      expect(orderBody).toContain('**Order ID:** [20261129-4821](https://app.iliqchuan.com/my-orders/ord_123)');
      expect(orderBody).toContain('**Amount Paid:** 85.00 USD');
      expect(orderBody).toContain('[Order Page](https://app.iliqchuan.com/my-orders/ord_123)');
      expect(orderBody).toContain('https://app.iliqchuan.com/my-orders');
      expect(orderBody).not.toContain('/myProfile');
      expect(orderBody).toContain('{unsubscribeUrl}');

      const renewalBody = subscriptionRenewalBody({
        planName: 'VIDEO : VID-LIBRARY',
        planUrl: `${base}/class-video-library`,
        renewalDate: '2026-11-29',
        orderNumber: '20261129-2064',
        orderUrl: `${base}/my-orders/ord_456`,
        amount: '7.99 USD',
        appBase: base,
      });
      expect(renewalBody).toContain('**[VIDEO : VID-LIBRARY](https://app.iliqchuan.com/class-video-library)**');
      expect(renewalBody).toContain('**Date of payment:** 2026-11-29');
      expect(renewalBody).toContain('**Order ID:** [20261129-2064](https://app.iliqchuan.com/my-orders/ord_456)');
      expect(renewalBody).toContain('**Amount Paid:** 7.99 USD');
      expect(renewalBody).toContain('[Order Page](https://app.iliqchuan.com/my-orders/ord_456)');
      expect(renewalBody).toContain('https://app.iliqchuan.com/my-orders');
      expect(renewalBody).not.toContain('/settings?tab=subscriptions');

      const eventBody = eventRegistrationConfirmationBody({
        eventTitle: 'Summer Retreat',
        eventUrl: `${base}/events/evt_123`,
        orderDate: '2026-11-30',
        orderNumber: '20261130-0214',
        orderUrl: `${base}/my-orders/ord_789`,
        amount: '505.00 USD',
        appBase: base,
      });
      expect(eventBody).toContain('**[Summer Retreat](https://app.iliqchuan.com/events/evt_123)**');
      expect(eventBody).toContain('**Date of payment:** 2026-11-30');
      expect(eventBody).toContain('**Order ID:** [20261130-0214](https://app.iliqchuan.com/my-orders/ord_789)');
      expect(eventBody).toContain('**Amount Paid:** 505.00 USD');
      expect(eventBody).toContain('[Summer Retreat Event Page](https://app.iliqchuan.com/events/evt_123)');

      const vodBody = vodPurchaseConfirmationBody({
        videoTitle: '21 Form',
        videoUrl: `${base}/videos/vid_123`,
        orderDate: '2026-11-29',
        orderNumber: '20261129-7270',
        orderUrl: `${base}/my-orders/ord_vod`,
        amount: '49.00 USD',
        appBase: base,
      });
      expect(vodBody).toContain('**[21 Form](https://app.iliqchuan.com/videos/vid_123)**');
      expect(vodBody).toContain('**Date of payment:** 2026-11-29');
      expect(vodBody).toContain('**Order ID:** [20261129-7270](https://app.iliqchuan.com/my-orders/ord_vod)');
      expect(vodBody).toContain('**Amount Paid:** 49.00 USD');

      const giftBody = vodGiftReceivedBody({
        giverName: 'Sam Chin',
        videoTitle: 'Spinning Hands',
        videoUrl: `${base}/videos/vid_456`,
        appBase: base,
      });
      expect(giftBody).toContain('**[Spinning Hands](https://app.iliqchuan.com/videos/vid_456)**');

      expect(gradingPaymentConfirmationSubject({ gradingLevel: 'Student Level 4' })).toBe(
        'ILC HQ Grading Fee Received: Student Level 4',
      );
      const gradingBody = gradingPaymentConfirmationBody({
        gradingLevel: 'Student Level 4',
        gradingUrl: `${base}/gradings/gr_123?from=my-gradings`,
        gradingDate: '2026-11-30',
        orderNumber: '20261130-8809',
        orderUrl: `${base}/my-orders/ord_gr`,
        amount: '100.00 USD',
        appBase: base,
      });
      expect(gradingBody).toContain(
        'Your ILC HQ grading fee for **[Student Level 4](https://app.iliqchuan.com/gradings/gr_123?from=my-gradings)**',
      );
      expect(gradingBody).toContain('**Date of payment:** 2026-11-30');
      expect(gradingBody).toContain('**Order ID:** [20261130-8809](https://app.iliqchuan.com/my-orders/ord_gr)');
      expect(gradingBody).toContain('**Amount Paid:** 100.00 USD');
      expect(gradingBody.toLowerCase()).not.toContain('assessment fee');
    });

    it('sends OrderConfirmation with memberDocId, display order number, orderUrl, and linked items', async () => {
      vi.mocked(sendTransactionalEmail).mockClear();
      const checkoutOrder: StripeOrder = {
        docId: 'firestore_order_1',
        lastUpdated: '2026-11-13T20:46:15.000Z',
        ilcAppOrderKind: OrderKind.Stripe,
        stripeOrderType: StripeOrderType.Checkout,
        stripeObjectId: 'cs_live_test_1234',
        checkoutSessionId: 'cs_live_test_1234',
        subscriptionId: 'sub_live_1234',
        mode: StripeCheckoutMode.Subscription,
        paymentStatus: StripePaymentStatus.Paid,
        created: '2026-11-13T20:46:15.000Z',
        customerEmail: sampleMember.emails[0],
        amountTotal: 8500,
        currency: 'usd',
        lineItems: [
          {
            productId: 'prod_mem',
            priceId: 'price_mem',
            description: 'MEMBERSHIP : Annual : Regular',
            quantity: 1,
            amountTotal: 8500,
            currency: 'usd',
          },
        ],
      };

      await fulfillStripeOrder(mockDb, sampleMember, checkoutOrder, 'firestore_order_1');

      expect(sendTransactionalEmail).toHaveBeenCalledWith(
        mockDb,
        expect.objectContaining({
          to: sampleMember.emails[0],
          memberDocId: sampleMember.docId,
          templateKey: TransactionalEmailKey.OrderConfirmation,
          replacements: expect.objectContaining({
            orderNumber: orderDisplayNumber('2026-11-13T20:46:15.000Z', 'cs_live_test_1234'),
            orderUrl: 'https://app.iliqchuan.com/my-orders/firestore_order_1',
            amount: '85.00',
            currency: 'USD',
            itemsSummary: '• [MEMBERSHIP : Annual : Regular](https://app.iliqchuan.com/members-area) — 85.00 USD',
          }),
        }),
      );
    });

    it('sends SubscriptionRenewal with memberDocId, cleaned planName, orderUrl, and deep-linked planUrl', async () => {
      vi.mocked(sendTransactionalEmail).mockClear();
      const renewalOrder: StripeOrder = {
        docId: 'firestore_renewal_1',
        lastUpdated: '2026-11-20T16:55:20.000Z',
        ilcAppOrderKind: OrderKind.Stripe,
        stripeOrderType: StripeOrderType.Renewal,
        stripeObjectId: 'in_live_9999',
        invoiceId: 'in_live_9999',
        subscriptionId: 'sub_vid_123',
        mode: StripeCheckoutMode.Subscription,
        paymentStatus: StripePaymentStatus.Paid,
        created: '2026-11-20T16:55:20.000Z',
        customerEmail: sampleMember.emails[0],
        amountTotal: 799,
        currency: 'usd',
        lineItems: [
          {
            productId: 'prod_vid',
            priceId: 'price_vid',
            description: '1 × VIDEO : VID-LIBRARY',
            quantity: 1,
            amountTotal: 799,
            currency: 'usd',
          },
        ],
      };

      await fulfillStripeOrder(mockDb, sampleMember, renewalOrder, 'firestore_renewal_1');

      expect(sendTransactionalEmail).toHaveBeenCalledWith(
        mockDb,
        expect.objectContaining({
          to: sampleMember.emails[0],
          memberDocId: sampleMember.docId,
          templateKey: TransactionalEmailKey.SubscriptionRenewal,
          replacements: expect.objectContaining({
            planName: 'VIDEO : VID-LIBRARY',
            planUrl: 'https://app.iliqchuan.com/class-video-library',
            orderNumber: orderDisplayNumber('2026-11-20T16:55:20.000Z', 'in_live_9999'),
            orderUrl: 'https://app.iliqchuan.com/my-orders/firestore_renewal_1',
            amount: '7.99 USD',
            renewalDate: '2026-11-20',
          }),
        }),
      );
    });

    it('does not send any transactional email for Cancellation orders', async () => {
      vi.mocked(sendTransactionalEmail).mockClear();
      const cancelOrder: StripeOrder = {
        docId: 'firestore_cancel_1',
        lastUpdated: '2026-11-25T11:51:35.000Z',
        ilcAppOrderKind: OrderKind.Stripe,
        stripeOrderType: StripeOrderType.Cancellation,
        stripeObjectId: 'sub_cancel_1',
        subscriptionId: 'sub_cancel_1',
        mode: StripeCheckoutMode.Subscription,
        paymentStatus: null,
        created: '2026-11-25T11:51:35.000Z',
        customerEmail: sampleMember.emails[0],
        amountTotal: null,
        currency: 'usd',
        lineItems: [],
      };

      await fulfillStripeOrder(mockDb, sampleMember, cancelOrder, 'firestore_cancel_1');

      expect(sendTransactionalEmail).not.toHaveBeenCalled();
    });
  });
});
