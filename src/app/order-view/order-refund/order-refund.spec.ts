/* order-refund.spec.ts */

import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { vi } from 'vitest';
import { OrderRefundComponent } from './order-refund';
import { DataManagerService } from '../../data-manager.service';
import { FirebaseStateService, createFirebaseStateServiceMock } from '../../firebase-state.service';
import { RoutingService } from '../../routing.service';
import { Views } from '../../app.config';
import {
  OrderKind,
  OrderStatus,
  StripeCheckoutMode,
  StripeOrder,
  StripeOrderType,
  StripePaymentStatus,
} from '../../../../functions/src/data-model/orders';

function buildMultiGradingOrder(overrides: Partial<StripeOrder> = {}): StripeOrder {
  return {
    docId: 'Hg1a5eU9G27LOsf2SEbT',
    lastUpdated: '2026-12-14T09:33:38.000Z',
    ilcAppOrderKind: OrderKind.Stripe,
    ilcAppOrderStatus: OrderStatus.Processed,
    stripeOrderType: StripeOrderType.Checkout,
    stripeObjectId: 'cs_live_123',
    checkoutSessionId: 'cs_live_123',
    paymentIntentId: 'pi_live_123',
    mode: StripeCheckoutMode.Payment,
    status: 'complete',
    paymentStatus: StripePaymentStatus.Paid,
    customerEmail: 'tomtomsteiner86@gmail.com',
    customerName: 'Tom-Tom Steiner',
    amountTotal: 33000,
    currency: 'usd',
    created: '2026-12-14T09:33:38.000Z',
    metadata: {
      orderType: 'grading',
      gradingLevel: 'Student 3',
      gradingLevels: 'Student 3,Application 1,Student 4',
      memberDocId: 'ybYR64KRUM5zsSvmokjg',
      memberId: 'DE38',
    },
    clientReferenceId: 'ybYR64KRUM5zsSvmokjg',
    lineItems: [
      {
        productId: 'sqsp_s',
        priceId: 'price_s3',
        description: 'GRADING : Student Level 3',
        quantity: 1,
        amountTotal: 8000,
        currency: 'usd',
      },
      {
        productId: 'sqsp_a',
        priceId: 'price_a1',
        description: 'GRADING : Application Level 1',
        quantity: 1,
        amountTotal: 15000,
        currency: 'usd',
      },
      {
        productId: 'sqsp_s',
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

describe('OrderRefundComponent', () => {
  let fixture: ComponentFixture<OrderRefundComponent>;
  let component: OrderRefundComponent;
  let getOrderByIdOrRef: ReturnType<typeof vi.fn>;
  let refundStripeOrder: ReturnType<typeof vi.fn>;
  let routeOrderId: ReturnType<typeof signal<string>>;

  beforeEach(async () => {
    routeOrderId = signal('Hg1a5eU9G27LOsf2SEbT');
    getOrderByIdOrRef = vi.fn().mockResolvedValue(buildMultiGradingOrder());
    refundStripeOrder = vi.fn().mockResolvedValue({
      success: true,
      orderDocId: 'Hg1a5eU9G27LOsf2SEbT',
      refundId: 're_live_level3',
      refundedAmount: 8000,
      totalRefundedAmount: 8000,
      remainingRefundableAmount: 25000,
      isFullyRefunded: false,
      currency: 'usd',
      refundedAt: '2026-12-19T16:30:00.000Z',
      issuedByEmail: 'lucas@iliqchuan.com',
      issuedByUid: 'uid-lucas',
      issuedByName: 'Lucas Dixon',
      items: [
        {
          lineItemIndex: 0,
          description: 'GRADING : Student Level 3',
          amount: 8000,
          originalAmount: 8000,
        },
      ],
      revokedVideoGrantIds: [],
      alreadyRefundedInStripe: false,
    });

    const firebaseMock = createFirebaseStateServiceMock();
    firebaseMock.user.set({
      isAdmin: true,
      firebaseUser: { email: 'lucas@iliqchuan.com', displayName: 'Lucas Dixon' },
      member: { docId: 'admin-1', name: 'Lucas Dixon', emails: ['lucas@iliqchuan.com'] },
    } as any);

    await TestBed.configureTestingModule({
      imports: [OrderRefundComponent],
      providers: [
        { provide: DataManagerService, useValue: { getOrderByIdOrRef, refundStripeOrder } },
        { provide: FirebaseStateService, useValue: firebaseMock },
        {
          provide: RoutingService,
          useValue: {
            navigateTo: vi.fn(),
            hrefForView: vi.fn((view: string, params?: Record<string, string>) => {
              if (view === Views.OrderView) return `/order-view/${params?.['orderId'] || ''}`;
              if (view === Views.ManageMemberView) return `/manage-members/${params?.['memberId'] || ''}`;
              return '/orders';
            }),
            signals: {
              [Views.OrderRefund]: { pathVars: { orderId: routeOrderId } },
            },
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(OrderRefundComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  it('starts unchecked on multi-item grading orders and lets admin refund just Student Level 3', async () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Tom-Tom Steiner');
    expect(el.textContent).toContain('Lucas Dixon (lucas@iliqchuan.com)');
    expect(el.textContent).toContain('GRADING : Student Level 3');
    expect(el.textContent).toContain('GRADING : Application Level 1');
    expect(el.textContent).toContain('GRADING : Student Level 4');
    expect(component.selectedLineItemRows()).toHaveLength(0);
    expect(component.canSubmit()).toBe(false);

    // Select only Student Level 3 ($80.00)
    component.toggleLineItem(0, true);
    component.reason.set('duplicate');
    component.note.set('Refunding Student Level 3 only');
    fixture.detectChanges();

    expect(component.refundTotalCents()).toBe(8000);
    expect(component.remainingAfterRefundCents()).toBe(25000);
    expect(component.canSubmit()).toBe(true);

    // Mock refreshed partially refunded order after submit
    getOrderByIdOrRef.mockResolvedValueOnce(
      buildMultiGradingOrder({
        paymentStatus: StripePaymentStatus.PartiallyRefunded,
        refundId: 're_live_level3',
        refundedAmount: 8000,
        refundedByEmail: 'lucas@iliqchuan.com',
        refundedByName: 'Lucas Dixon',
        refunds: [
          {
            refundId: 're_live_level3',
            amount: 8000,
            currency: 'usd',
            refundedAt: '2026-12-19T16:30:00.000Z',
            issuedByEmail: 'lucas@iliqchuan.com',
            issuedByName: 'Lucas Dixon',
            reason: 'duplicate',
            note: 'Refunding Student Level 3 only',
            items: [
              {
                lineItemIndex: 0,
                description: 'GRADING : Student Level 3',
                amount: 8000,
              },
            ],
          },
        ],
      }),
    );

    await component.submitRefund();
    fixture.detectChanges();

    expect(refundStripeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        orderDocId: 'Hg1a5eU9G27LOsf2SEbT',
        amount: 8000,
        items: [{ lineItemIndex: 0, amount: 8000 }],
        reason: 'duplicate',
        note: 'Refunding Student Level 3 only',
        revokeVideoAccess: false,
      }),
    );

    expect(el.textContent).toContain('Refund Issued');
    expect(el.textContent).toContain('re_live_level3');
    expect(el.textContent).toContain('Refund History (1)');
    expect(component.lineItemRows()[0].isFullyRefunded).toBe(true);
    expect(component.remainingRefundableCents()).toBe(25000);
  });

  it('supports customizing an individual item amount and switching to Custom Amount mode', async () => {
    // Partial amount on line item 0 ($40.00 of $80.00)
    component.toggleLineItem(0, true);
    component.updateLineItemAmount(0, '40.00');
    fixture.detectChanges();
    expect(component.refundTotalCents()).toBe(4000);
    expect(component.canSubmit()).toBe(true);

    // Exceeding line item max triggers validation error
    component.updateLineItemAmount(0, '95.00');
    fixture.detectChanges();
    expect(component.lineItemRows()[0].error).toContain('Cannot exceed remaining');
    expect(component.canSubmit()).toBe(false);

    // Custom amount mode
    component.setRefundMode('custom');
    component.onCustomAmountChange('25.50');
    fixture.detectChanges();
    expect(component.refundTotalCents()).toBe(2550);
    expect(component.canSubmit()).toBe(true);

    await component.submitRefund();
    expect(refundStripeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        orderDocId: 'Hg1a5eU9G27LOsf2SEbT',
        amount: 2550,
        items: undefined,
      }),
    );
  });

  it('pre-selects sole item on single-item VOD order and keeps video revocation opt-in', async () => {
    const vodOrder = buildMultiGradingOrder({
      docId: 'ord_vod_single',
      amountTotal: 4999,
      metadata: { orderType: 'vod', videoId: 'vid_1' },
      lineItems: [
        {
          productId: 'vod_1',
          priceId: 'price_vod_1',
          description: 'Offering Hands (Part 2)',
          quantity: 1,
          amountTotal: 4999,
          currency: 'usd',
        },
      ],
    });
    getOrderByIdOrRef.mockResolvedValueOnce(vodOrder);
    await component.fetchOrder('ord_vod_single');
    fixture.detectChanges();

    expect(component.isVodOrder()).toBe(true);
    expect(component.selectedLineItemRows()).toHaveLength(1);
    expect(component.refundTotalCents()).toBe(4999);
    expect(component.revokeVideoAccess()).toBe(false);
    expect(fixture.nativeElement.textContent).toContain(
      'Also revoke Video on Demand access granted by this order',
    );
  });
});
