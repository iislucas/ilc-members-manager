import { ComponentFixture, TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import {
  OrderKind,
  OrderStatus,
  StripeCheckoutMode,
  StripeOrder,
  StripeOrderType,
  StripePaymentStatus,
} from '../../../../functions/src/data-model/orders';
import { DataManagerService } from '../../data-manager.service';
import { RefundVodOrderModalComponent } from './refund-vod-order-modal';

function makeOrder(overrides: Partial<StripeOrder> = {}): StripeOrder {
  return {
    docId: 'ord_vod_1',
    lastUpdated: '2026-10-20T13:39:04.000Z',
    ilcAppOrderKind: OrderKind.Stripe,
    ilcAppOrderStatus: OrderStatus.Processed,
    stripeOrderType: StripeOrderType.Checkout,
    stripeObjectId: 'cs_live_1',
    checkoutSessionId: 'cs_live_1',
    paymentIntentId: 'pi_live_1',
    mode: StripeCheckoutMode.Payment,
    status: 'complete',
    paymentStatus: StripePaymentStatus.Paid,
    customerEmail: 'mathias@example.com',
    customerName: 'Mathias Schmidle',
    amountTotal: 4999,
    currency: 'usd',
    created: '2026-10-20T13:39:04.000Z',
    metadata: { orderType: 'vod', videoId: 'vid_1' },
    lineItems: [
      {
        productId: 'prod_1',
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

describe('RefundVodOrderModalComponent', () => {
  let fixture: ComponentFixture<RefundVodOrderModalComponent>;
  let component: RefundVodOrderModalComponent;
  let refundVodStripeOrder: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    refundVodStripeOrder = vi.fn().mockResolvedValue({
      success: true,
      orderDocId: 'ord_vod_1',
      refundId: 're_123',
      refundedAmount: 4999,
      currency: 'usd',
      refundedAt: '2026-12-07T08:00:00.000Z',
      revokedVideoGrantIds: ['vid_1'],
      alreadyRefundedInStripe: false,
    });

    await TestBed.configureTestingModule({
      imports: [RefundVodOrderModalComponent],
      providers: [
        {
          provide: DataManagerService,
          useValue: { refundVodStripeOrder },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(RefundVodOrderModalComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('order', makeOrder());
    fixture.detectChanges();
  });

  it('renders order amount, customer, and line item summary', () => {
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Mathias Schmidle');
    expect(text).toContain('Part 2: Offering Hands - Afternoon');
    expect(text).toContain('49.99 USD');
  });

  it('defaults revokeAccess to false (opt-in) and passes false when confirmed without checking', async () => {
    expect(component.revokeAccess()).toBe(false);

    await component.confirmRefund();

    expect(refundVodStripeOrder).toHaveBeenCalledWith({
      orderDocId: 'ord_vod_1',
      reason: 'requested_by_customer',
      note: undefined,
      revokeAccess: false,
    });
  });

  it('calls refundVodStripeOrder with revokeAccess true when admin opts in and emits refunded', async () => {
    const refundedSpy = vi.spyOn(component.refunded, 'emit');
    component.reason.set('duplicate');
    component.note.set('Bought full series separately');
    component.revokeAccess.set(true);

    await component.confirmRefund();

    expect(refundVodStripeOrder).toHaveBeenCalledWith({
      orderDocId: 'ord_vod_1',
      reason: 'duplicate',
      note: 'Bought full series separately',
      revokeAccess: true,
    });
    expect(refundedSpy).toHaveBeenCalledWith(
      expect.objectContaining({ refundId: 're_123' }),
    );
  });

  it('displays error banner when refund call rejects', async () => {
    refundVodStripeOrder.mockRejectedValueOnce(new Error('Stripe charge already refunded'));

    await component.confirmRefund();
    fixture.detectChanges();

    expect(component.error()).toBe('Stripe charge already refunded');
    expect(fixture.nativeElement.textContent).toContain('Stripe charge already refunded');
  });
});
