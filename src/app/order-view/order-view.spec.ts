import { ComponentFixture, TestBed } from '@angular/core/testing';

import { OrderView } from './order-view';
import { FirebaseStateService, createFirebaseStateServiceMock } from '../firebase-state.service';
import { DataManagerService } from '../data-manager.service';
import { signal } from '@angular/core';
import { RoutingService } from '../routing.service';
import { Views } from '../app.config';
import { vi } from 'vitest';
import { provideNavigationTreeStub } from '../navigation-tree.testing';

describe('OrderView', () => {
  let component: OrderView;
  let fixture: ComponentFixture<OrderView>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [OrderView],
      providers: [
        provideNavigationTreeStub(),
        { provide: RoutingService, useValue: { navigateTo: vi.fn(), hrefWithParams: vi.fn().mockReturnValue('#/orders'), matchedPatternId: signal(''), signals: { [Views.OrderView]: { pathVars: { orderId: signal('123') } } } } },
        { provide: FirebaseStateService, useValue: createFirebaseStateServiceMock() },
        { provide: DataManagerService, useValue: { loadingState: signal('loaded'), getOrderByIdOrRef: vi.fn() } }
      ]
    })
    .compileComponents();

    fixture = TestBed.createComponent(OrderView);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('should emit "Order Not Found" when order is not found', async () => {
    const dataManagerService = TestBed.inject(DataManagerService);
    (dataManagerService.getOrderByIdOrRef as any).mockResolvedValue(null);
    
    const titleLoadedSpy = vi.spyOn(component.titleLoaded, 'emit');
    
    await component.fetchOrder('123');
    
    expect(titleLoadedSpy).toHaveBeenCalledWith('Order Not Found');
  });

  it('should emit "Error Loading Order" when fetch throws', async () => {
    const dataManagerService = TestBed.inject(DataManagerService);
    (dataManagerService.getOrderByIdOrRef as any).mockRejectedValue(new Error('Network error'));
    
    const titleLoadedSpy = vi.spyOn(component.titleLoaded, 'emit');
    
    await component.fetchOrder('123');
    
    expect(titleLoadedSpy).toHaveBeenCalledWith('Error Loading Order');
  });

  it('should emit computed title when order is found', async () => {
    const dataManagerService = TestBed.inject(DataManagerService);
    const mockOrder = { docId: '123', ilcAppOrderKind: 'ilc-2005-sheets-db-import', referenceNumber: 'REF123', datePaid: '2026-01-01', firstName: 'John', lastName: 'Doe' };
    (dataManagerService.getOrderByIdOrRef as any).mockResolvedValue(mockOrder);
    
    const titleLoadedSpy = vi.spyOn(component.titleLoaded, 'emit');
    
    await component.fetchOrder('123');
    
    expect(titleLoadedSpy).toHaveBeenCalledWith('Order #REF123 - 2026-01-01 - John Doe');
  });

  it('shows Refund video order in the ... menu only for paid one-time Stripe VOD orders', async () => {
    const dataManagerService = TestBed.inject(DataManagerService);
    const vodOrder = {
      docId: 'ord_vod_1',
      lastUpdated: '2026-10-20T13:39:04.000Z',
      ilcAppOrderKind: 'stripe',
      ilcAppOrderStatus: 'processed',
      stripeOrderType: 'checkout',
      stripeObjectId: 'cs_live_1',
      checkoutSessionId: 'cs_live_1',
      paymentIntentId: 'pi_live_1',
      mode: 'payment',
      status: 'complete',
      paymentStatus: 'paid',
      customerEmail: 'student@example.com',
      customerName: 'Test Student',
      amountTotal: 4999,
      currency: 'usd',
      created: '2026-10-20T13:39:04.000Z',
      metadata: { orderType: 'vod', videoId: 'vid_1' },
      lineItems: [
        {
          productId: 'prod_1',
          priceId: 'price_1',
          description: 'Part 2: Offering Hands',
          quantity: 1,
          amountTotal: 4999,
          currency: 'usd',
        },
      ],
    };
    (dataManagerService.getOrderByIdOrRef as any).mockResolvedValue(vodOrder);

    await component.fetchOrder('ord_vod_1');
    component.menuOpen.set(true);
    fixture.detectChanges();

    expect(component.canRefundVodOrder()).toBe(true);
    expect(fixture.nativeElement.textContent).toContain('Refund video order...');

    // Once refunded, refund action disappears and Refunded badge appears
    (dataManagerService.getOrderByIdOrRef as any).mockResolvedValue({
      ...vodOrder,
      paymentStatus: 'refunded',
      refundId: 're_123',
      refundedAmount: 4999,
    });
    await component.onOrderRefunded({
      success: true,
      orderDocId: 'ord_vod_1',
      refundId: 're_123',
      refundedAmount: 4999,
      currency: 'usd',
      refundedAt: '2026-12-07T08:00:00.000Z',
      revokedVideoGrantIds: ['vid_1'],
      alreadyRefundedInStripe: false,
    });
    fixture.detectChanges();

    expect(component.canRefundVodOrder()).toBe(false);
    expect(component.isRefundedStripeOrder()).toBe(true);
    expect(component.refundNotice()).toContain('Refunded 49.99 USD via Stripe (re_123)');
    expect(fixture.nativeElement.textContent).not.toContain('Refund video order...');
  });
});
