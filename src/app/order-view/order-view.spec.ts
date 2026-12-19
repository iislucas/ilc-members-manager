import { ComponentFixture, TestBed } from '@angular/core/testing';

import { OrderView } from './order-view';
import { FirebaseStateService, createFirebaseStateServiceMock } from '../firebase-state.service';
import { DataManagerService } from '../data-manager.service';
import { signal } from '@angular/core';
import { RoutingService } from '../routing.service';
import { Views } from '../app.config';
import { vi } from 'vitest';
import { provideNavigationTreeStub } from '../navigation-tree.testing';
import { NetworkStateService } from '../network-state.service';

describe('OrderView', () => {
  let component: OrderView;
  let fixture: ComponentFixture<OrderView>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [OrderView],
      providers: [
        provideNavigationTreeStub(),
        {
          provide: RoutingService,
          useValue: {
            navigateTo: vi.fn(),
            hrefWithParams: vi.fn().mockReturnValue('#/orders'),
            hrefForView: vi.fn((view: string, params?: Record<string, string>) =>
              view === Views.OrderRefund ? `/order-view/${params?.['orderId'] || ''}/refund` : '/orders',
            ),
            matchedPatternId: signal(''),
            signals: { [Views.OrderView]: { pathVars: { orderId: signal('123') } } },
          },
        },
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

  it('shows Refund order in the ... menu for paid Stripe grading orders and navigates to dedicated refund page', async () => {
    const dataManagerService = TestBed.inject(DataManagerService);
    const routingService = TestBed.inject(RoutingService);
    const gradingOrder = {
      docId: 'Hg1a5eU9G27LOsf2SEbT',
      lastUpdated: '2026-12-14T09:33:38.000Z',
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
      customerName: 'Tom-Tom Steiner',
      amountTotal: 33000,
      currency: 'usd',
      created: '2026-12-14T09:33:38.000Z',
      metadata: { orderType: 'grading', gradingLevels: 'Student 3,Application 1,Student 4' },
      lineItems: [
        {
          productId: 'prod_1',
          priceId: 'price_1',
          description: 'GRADING : Student Level 3',
          quantity: 1,
          amountTotal: 8000,
          currency: 'usd',
        },
      ],
    };
    (dataManagerService.getOrderByIdOrRef as any).mockResolvedValue(gradingOrder);

    await component.fetchOrder('Hg1a5eU9G27LOsf2SEbT');
    component.menuOpen.set(true);
    fixture.detectChanges();

    expect(component.canRefundOrder()).toBe(true);
    expect(fixture.nativeElement.textContent).toContain('Refund order...');

    const refundLink = fixture.nativeElement.querySelector('a.menu-item.danger') as HTMLAnchorElement;
    expect(refundLink).toBeTruthy();
    refundLink.click();
    expect(routingService.navigateTo).toHaveBeenCalledWith('order-view/Hg1a5eU9G27LOsf2SEbT/refund');

    // Partially refunded still allows refunding remaining items and shows Partially Refunded tag
    (dataManagerService.getOrderByIdOrRef as any).mockResolvedValue({
      ...gradingOrder,
      paymentStatus: 'partially_refunded',
      refundId: 're_part_1',
      refundedAmount: 8000,
    });
    await component.fetchOrder('Hg1a5eU9G27LOsf2SEbT');
    component.menuOpen.set(true);
    fixture.detectChanges();

    expect(component.canRefundOrder()).toBe(true);
    expect(component.isPartiallyRefundedStripeOrder()).toBe(true);
    expect(fixture.nativeElement.textContent).toContain('Partially Refunded');
    expect(fixture.nativeElement.textContent).toContain('Refund remaining items...');

    // Fully refunded hides refund action and shows Refunded tag
    (dataManagerService.getOrderByIdOrRef as any).mockResolvedValue({
      ...gradingOrder,
      paymentStatus: 'refunded',
      refundId: 're_full_2',
      refundedAmount: 33000,
    });
    await component.fetchOrder('Hg1a5eU9G27LOsf2SEbT');
    component.menuOpen.set(true);
    fixture.detectChanges();

    expect(component.canRefundOrder()).toBe(false);
    expect(component.isRefundedStripeOrder()).toBe(true);
    expect(fixture.nativeElement.textContent).not.toContain('Refund order...');
  });

  describe('saveNotes', () => {
    const sampleOrder = {
      docId: 'ord_notes_1',
      ilcAppOrderKind: 'ilc-2005-sheets-db-import',
      referenceNumber: 'REF999',
      datePaid: '2026-01-01',
      firstName: 'Jason',
      lastName: 'Stutts',
      ilcAppNotes: '',
    };

    beforeEach(async () => {
      const dataManagerService = TestBed.inject(DataManagerService) as any;
      dataManagerService.updateOrderNotes = vi.fn().mockResolvedValue(undefined);
      dataManagerService.getOrderByIdOrRef.mockResolvedValue(sampleOrder);
      await component.fetchOrder('ord_notes_1');
      fixture.detectChanges();
    });

    it('saves notes when online, updates order, and resets saving state', async () => {
      const dataManagerService = TestBed.inject(DataManagerService) as any;
      component.onNotesInput('Checked payment receipt');
      await component.saveNotes();

      expect(dataManagerService.updateOrderNotes).toHaveBeenCalledWith('ord_notes_1', 'Checked payment receipt');
      expect(component.order()?.ilcAppNotes).toBe('Checked payment receipt');
      expect(component.notesInput()).toBeUndefined();
      expect(component.savingNotes()).toBe(false);
      expect(component.notesError()).toBeNull();
    });

    it('fails fast with connectivity warning when offline without sticking button or losing input', async () => {
      const dataManagerService = TestBed.inject(DataManagerService) as any;
      const networkState = TestBed.inject(NetworkStateService);
      networkState.markOffline();

      component.onNotesInput('Offline note draft');
      await component.saveNotes();
      fixture.detectChanges();

      expect(dataManagerService.updateOrderNotes).not.toHaveBeenCalled();
      expect(component.savingNotes()).toBe(false);
      expect(component.notesInput()).toBe('Offline note draft');
      expect(component.notesError()).toMatch(/offline|internet/i);
      const alertEl = fixture.nativeElement.querySelector('.notes-error-banner[role="alert"]');
      expect(alertEl).not.toBeNull();
      expect(alertEl.textContent).toContain('internet');

      networkState.markOnline();
    });

    it('times out cleanly and shows internet connectivity warning if Firestore write hangs', async () => {
      const dataManagerService = TestBed.inject(DataManagerService) as any;
      dataManagerService.updateOrderNotes.mockReturnValue(new Promise(() => {}));
      component.notesSaveTimeoutMs = 30;

      component.onNotesInput('Pending note on flaky wifi');
      await component.saveNotes();
      fixture.detectChanges();

      expect(component.savingNotes()).toBe(false);
      expect(component.notesInput()).toBe('Pending note on flaky wifi');
      expect(component.notesError()).toMatch(/not be connected to the internet/i);
      expect(fixture.nativeElement.querySelector('.notes-error-banner[role="alert"]')).not.toBeNull();
    });

    it('aborts immediately if browser goes offline while saving', async () => {
      const dataManagerService = TestBed.inject(DataManagerService) as any;
      dataManagerService.updateOrderNotes.mockReturnValue(new Promise(() => {}));
      component.notesSaveTimeoutMs = 5_000;

      component.onNotesInput('Note while losing signal');
      const savePromise = component.saveNotes();
      expect(component.savingNotes()).toBe(true);

      window.dispatchEvent(new Event('offline'));
      await savePromise;
      fixture.detectChanges();

      expect(component.savingNotes()).toBe(false);
      expect(component.notesInput()).toBe('Note while losing signal');
      expect(component.notesError()).toMatch(/internet/i);
    });
  });
});
