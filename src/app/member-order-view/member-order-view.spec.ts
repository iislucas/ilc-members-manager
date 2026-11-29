import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemberOrderViewComponent } from './member-order-view';
import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService } from '../firebase-state.service';
import { StripeService } from '../stripe.service';
import { RoutingService } from '../routing.service';
import { Views } from '../app.config';
import {
  MemberOrder,
  MemberOrderFulfillmentStatus,
  MemberOrderKind,
  MemberOrderPaymentStatus,
  MemberOrderType,
  OrderItemCategory,
} from '../../../functions/src/data-model/orders';
import { Grading, GradingStatus, initGrading } from '../../../functions/src/data-model/gradings';
import { VideoGrant, VideoGrantKind } from '../../../functions/src/data-model/vod';

describe('MemberOrderViewComponent', () => {
  let fixture: ComponentFixture<MemberOrderViewComponent>;
  let component: MemberOrderViewComponent;
  let orderIdSignal: ReturnType<typeof signal<string>>;
  let myOrdersSignal: ReturnType<typeof signal<MemberOrder[]>>;
  let myGradingsSignal: ReturnType<typeof signal<Grading[]>>;
  let myVideoGrantsSignal: ReturnType<typeof signal<VideoGrant[]>>;
  let mockGetMemberOrderById: ReturnType<typeof vi.fn>;
  let mockCreateCustomerPortalSession: ReturnType<typeof vi.fn>;

  const sampleMembershipOrder: MemberOrder = {
    docId: 'ord_mem_1',
    orderDocId: 'ord_mem_1',
    memberDocId: 'mem_1',
    memberId: 'FR001',
    orderKind: MemberOrderKind.Stripe,
    orderType: MemberOrderType.Checkout,
    orderNumber: 'cs_live_abc123',
    date: '2026-11-29',
    created: '2026-11-29T12:00:00.000Z',
    lastUpdated: '2026-11-29T12:00:00.000Z',
    amountTotal: 8500,
    currency: 'usd',
    paymentStatus: MemberOrderPaymentStatus.Paid,
    fulfillmentStatus: MemberOrderFulfillmentStatus.Fulfilled,
    description: 'MEMBERSHIP : Annual : Regular',
    lineItems: [
      {
        productId: 'prod_1',
        priceId: 'price_1',
        description: 'MEMBERSHIP : Annual : Regular',
        quantity: 1,
        amountTotal: 8500,
        currency: 'usd',
        category: OrderItemCategory.Membership,
      },
    ],
    subscriptionId: 'sub_123',
    stripeInvoiceId: '',
    stripeReceiptUrl: 'https://pay.stripe.com/receipts/test',
  };

  beforeEach(async () => {
    orderIdSignal = signal('ord_mem_1');
    myOrdersSignal = signal<MemberOrder[]>([sampleMembershipOrder]);
    myGradingsSignal = signal<Grading[]>([]);
    myVideoGrantsSignal = signal<VideoGrant[]>([]);
    mockGetMemberOrderById = vi.fn().mockResolvedValue(null);
    mockCreateCustomerPortalSession = vi.fn().mockResolvedValue({ url: 'https://billing.stripe.com/session' });

    const mockRoutingService = {
      signals: {
        [Views.MyOrderView]: {
          pathVars: { orderId: orderIdSignal },
        },
      },
      hrefForView: vi.fn((view: Views, params?: Record<string, string>) => {
        switch (view) {
          case Views.MyOrders:
            return '/my-orders';
          case Views.MembersArea:
            return '/members-area';
          case Views.InstructorsArea:
            return '/instructors-area';
          case Views.ClassVideoLibrary:
            return '/class-video-library';
          case Views.MemberGradings:
            return '/my-gradings';
          case Views.GradingView:
            return `/gradings/${params?.['gradingId']}`;
          case Views.VideoView:
            return `/videos/${params?.['videoId']}`;
          case Views.Videos:
            return '/videos';
          case Views.EventView:
            return `/events/${params?.['eventId']}`;
          case Views.EventsCalendar:
            return '/events';
          case Views.SchoolLicensePurchase:
            return '/school-license';
          case Views.MySchools:
            return '/my-schools';
          default:
            return '/';
        }
      }),
    };

    const mockDataManager = {
      myOrders: { entries: myOrdersSignal },
      myGradings: { entries: myGradingsSignal },
      myVideoGrants: { entries: myVideoGrantsSignal },
      videos: {
        entries: signal([{ docId: 'vid_99', title: 'Joint to Joint Connections' }]),
      },
      events: {
        entries: signal([
          {
            docId: 'evt_55',
            title: 'Magdeburg Seminar',
            start: '2026-12-19',
            location: 'Magdeburg, Germany',
          },
        ]),
      },
      getMemberOrderById: mockGetMemberOrderById,
    };

    const mockFirebaseState = {
      user: signal({
        member: { docId: 'mem_1', memberId: 'FR001', name: 'Lucas Dixon' },
      }),
    };

    const mockStripeService = {
      createCustomerPortalSession: mockCreateCustomerPortalSession,
    };

    await TestBed.configureTestingModule({
      imports: [MemberOrderViewComponent],
      providers: [
        { provide: RoutingService, useValue: mockRoutingService },
        { provide: DataManagerService, useValue: mockDataManager },
        { provide: FirebaseStateService, useValue: mockFirebaseState },
        { provide: StripeService, useValue: mockStripeService },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(MemberOrderViewComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('renders order details, formatted total, and Members Area link for membership orders', () => {
    expect(component.order()).toEqual(sampleMembershipOrder);
    expect(component.orderNumber()).toMatch(/^20261129-\d{4}$/);

    const links = component.relatedLinks();
    expect(links).toHaveLength(1);
    expect(links[0].href).toBe('/members-area');
    expect(component.lineItemHref(sampleMembershipOrder.lineItems[0])).toBe('/members-area');

    const el: HTMLElement = fixture.nativeElement;
    expect(el.textContent).toContain('$85.00 USD');
    expect(el.textContent).toContain('Members Area');
    expect(el.textContent).toContain('View Stripe Receipt');
  });

  it('links directly to matching grading records paid by the order', () => {
    const gradingOrder: MemberOrder = {
      ...sampleMembershipOrder,
      docId: 'ord_grad_1',
      orderDocId: 'ord_grad_1',
      description: 'GRADING : Application 3',
      lineItems: [
        {
          productId: 'prod_g',
          priceId: 'price_g',
          description: 'GRADING : Application 3',
          quantity: 1,
          amountTotal: 10000,
          currency: 'usd',
          category: OrderItemCategory.Grading,
        },
      ],
    };
    const grading: Grading = {
      ...initGrading(),
      docId: 'grad_doc_1',
      orderId: 'ord_grad_1',
      level: 'Application 3',
      status: GradingStatus.Pending,
    };

    myOrdersSignal.set([gradingOrder]);
    myGradingsSignal.set([grading]);
    orderIdSignal.set('ord_grad_1');
    fixture.detectChanges();

    const links = component.relatedLinks();
    expect(links).toHaveLength(1);
    expect(links[0].href).toBe('/gradings/grad_doc_1?from=my-gradings');
    expect(links[0].title).toContain('Application 3');
    expect(component.lineItemHref(gradingOrder.lineItems[0])).toBe(
      '/gradings/grad_doc_1?from=my-gradings',
    );
  });

  it('links directly to unlocked VOD video and registered Event pages', () => {
    const combinedOrder: MemberOrder = {
      ...sampleMembershipOrder,
      docId: 'ord_ev_vod',
      orderDocId: 'ord_ev_vod',
      eventDocId: 'evt_55',
      lineItems: [
        {
          productId: 'prod_ev',
          priceId: 'price_ev',
          description: 'Magdeburg Seminar',
          quantity: 1,
          amountTotal: 18000,
          currency: 'eur',
          category: OrderItemCategory.Event,
        },
        {
          productId: 'prod_v',
          priceId: 'price_v',
          description: 'Joint to Joint Connections',
          quantity: 1,
          amountTotal: 4500,
          currency: 'eur',
          category: OrderItemCategory.Vod,
        },
      ],
    };
    myVideoGrantsSignal.set([
      {
        docId: 'vid_99',
        videoId: 'vid_99',
        memberDocId: 'mem_1',
        memberEmail: 'lucas.dixon@gmail.com',
        grantKind: VideoGrantKind.StripePurchase,
        orderDocId: 'ord_ev_vod',
        grantedAt: '2026-11-29T12:00:00.000Z',
      },
    ]);
    myOrdersSignal.set([combinedOrder]);
    orderIdSignal.set('ord_ev_vod');
    fixture.detectChanges();

    const hrefs = component.relatedLinks().map((l) => l.href);
    expect(hrefs).toContain('/videos/vid_99');
    expect(hrefs).toContain('/events/evt_55');
    expect(component.lineItemHref(combinedOrder.lineItems[0])).toBe('/events/evt_55');
    expect(component.lineItemHref(combinedOrder.lineItems[1])).toBe('/videos/vid_99');
  });

  it('fetches directly from Firestore when order is not yet in myOrders list', async () => {
    const directOrder: MemberOrder = {
      ...sampleMembershipOrder,
      docId: 'ord_direct_9',
      orderDocId: 'ord_direct_9',
      description: 'VIDEO : VID-LIBRARY',
      lineItems: [
        {
          productId: 'prod_vl',
          priceId: 'price_vl',
          description: 'VIDEO : VID-LIBRARY',
          quantity: 1,
          amountTotal: 799,
          currency: 'usd',
          category: OrderItemCategory.VideoLibrary,
        },
      ],
    };
    mockGetMemberOrderById.mockResolvedValueOnce(directOrder);
    myOrdersSignal.set([]);
    orderIdSignal.set('ord_direct_9');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(mockGetMemberOrderById).toHaveBeenCalledWith('mem_1', 'ord_direct_9');
    expect(component.order()).toEqual(directOrder);
    expect(component.relatedLinks()[0].href).toBe('/class-video-library');
  });

  it('shows not-found state when order does not exist on member account', async () => {
    mockGetMemberOrderById.mockResolvedValueOnce(null);
    myOrdersSignal.set([]);
    orderIdSignal.set('ord_missing');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(component.order()).toBeNull();
    const el: HTMLElement = fixture.nativeElement;
    expect(el.textContent).toContain('Order not found');
  });
});
