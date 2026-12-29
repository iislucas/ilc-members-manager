import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { vi } from 'vitest';
import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService, createFirebaseStateServiceMock } from '../firebase-state.service';
import { RoutingService } from '../routing.service';
import { OrderList, OrderSortField, ORDER_SORT_FIELD_LABELS, SearchMode } from './order-list';
import {
  Order,
  OrderKind,
  OrderStatus,
  SheetsImportOrder,
  SquareSpaceOrder,
  SquarespaceFulfillmentStatus,
  StripeOrder,
  StripeOrderType,
  initSheetsImportOrder,
  initStripeOrder,
} from '../../../functions/src/data-model/orders';

describe('OrderList', () => {
  let component: OrderList;
  let fixture: ComponentFixture<OrderList>;
  let ordersSignal: ReturnType<typeof signal<Order[]>>;
  let mockDataManager: {
    orders: { loading: ReturnType<typeof signal<boolean>>; entries: ReturnType<typeof signal<Order[]>> };
    syncSquarespaceOrders: ReturnType<typeof vi.fn>;
    updateOrdersSync: ReturnType<typeof vi.fn>;
  };
  let urlOrderIdSignal: ReturnType<typeof signal>;
  let urlSearchModeSignal: ReturnType<typeof signal>;
  let urlSearchFieldSignal: ReturnType<typeof signal>;
  let urlQSignal: ReturnType<typeof signal>;
  let urlStartDateSignal: ReturnType<typeof signal>;
  let urlEndDateSignal: ReturnType<typeof signal>;
  let urlSortBySignal: ReturnType<typeof signal>;
  let urlSortDirSignal: ReturnType<typeof signal>;
  let urlStatusSignal: ReturnType<typeof signal>;
  let urlKindSignal: ReturnType<typeof signal>;
  let mockRoutingService: RoutingService<any>;

  const mockOrder: Order = {
    docId: 'DQJCygchO8qG71QaEDPK',
    ilcAppOrderKind: OrderKind.Stripe,
    ilcAppOrderStatus: OrderStatus.Processed,
    stripeOrderType: StripeOrderType.Checkout,
    stripeObjectId: 'cs_test_123',
    customerName: 'Roselli Lorenzini Pietro Nicolaus',
    customerEmail: 'pietro.n.roselli.lorenzini@gmail.com',
    amountTotal: 4999,
    currency: 'usd',
    created: '2026-10-06T14:04:37.000Z',
    lastUpdated: '2026-10-06T14:04:37.000Z',
    lineItems: [
      {
        description: 'Offering Hands (Full Series)',
        quantity: 1,
        amountTotal: 4999,
        currency: 'usd',
        productId: 'prod_123',
        priceId: 'price_123',
      },
    ],
  };

  async function createComponent(options?: {
    orderId?: string;
    searchMode?: string;
    searchField?: string;
    q?: string;
    sortBy?: string;
    sortDir?: string;
    orders?: Order[];
  }) {
    urlOrderIdSignal = signal(options?.orderId || '');
    urlSearchModeSignal = signal(options?.searchMode || '');
    urlSearchFieldSignal = signal(options?.searchField || '');
    urlQSignal = signal(options?.q || '');
    urlStartDateSignal = signal('');
    urlEndDateSignal = signal('');
    urlSortBySignal = signal(options?.sortBy || '');
    urlSortDirSignal = signal(options?.sortDir || '');
    urlStatusSignal = signal('');
    urlKindSignal = signal('');

    ordersSignal = signal<Order[]>(options?.orders ?? [mockOrder]);
    mockDataManager = {
      orders: {
        loading: signal(false),
        entries: ordersSignal,
      },
      syncSquarespaceOrders: vi.fn().mockResolvedValue(undefined),
      updateOrdersSync: vi.fn().mockResolvedValue(undefined),
    };

    mockRoutingService = {
      navigateTo: vi.fn(),
      hrefForView: vi.fn((_view: string, params?: Record<string, string>) =>
        `/order-view/${params?.['orderId'] || ''}/refund`,
      ),
      signals: {
        manageOrders: {
          urlParams: {
            orderId: urlOrderIdSignal,
            searchMode: urlSearchModeSignal,
            searchField: urlSearchFieldSignal,
            q: urlQSignal,
            startDate: urlStartDateSignal,
            endDate: urlEndDateSignal,
            sortBy: urlSortBySignal,
            sortDir: urlSortDirSignal,
            status: urlStatusSignal,
            kind: urlKindSignal,
          },
        },
      },
    } as never as RoutingService<any>;

    await TestBed.configureTestingModule({
      imports: [OrderList],
      providers: [
        { provide: DataManagerService, useValue: mockDataManager },
        { provide: RoutingService, useValue: mockRoutingService },
        { provide: FirebaseStateService, useValue: createFirebaseStateServiceMock() },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(OrderList);
    component = fixture.componentInstance;
    await fixture.whenStable();
  }

  it('should create and show recent orders reactively by default when no search params provided', async () => {
    await createComponent();
    expect(component).toBeTruthy();
    expect(component.searchMode()).toBe(SearchMode.Recent);
    expect(component.orders()).toEqual([mockOrder]);
  });

  it('renders search mode pill tabs inside header-extension-tabs at the top of the page', async () => {
    await createComponent();
    fixture.detectChanges();
    const container = fixture.nativeElement.querySelector('.order-list-container') as HTMLElement;
    expect(container.firstElementChild?.classList.contains('header-extension-tabs')).toBe(true);
    const tabs = Array.from(
      container.querySelectorAll('.header-extension-tabs .pill-tab'),
    ).map((el) => (el as HTMLElement).textContent?.trim());
    expect(tabs).toEqual(['Recently Updated', 'Term', 'Order Date']);
  });

  it('positions row ... action menu with fixed viewport coordinates so it is not clipped by the table', async () => {
    await createComponent();
    fixture.detectChanges();

    const triggerBtn = fixture.nativeElement.querySelector(
      '.inline-menu-container button',
    ) as HTMLButtonElement;
    expect(triggerBtn).not.toBeNull();

    vi.spyOn(triggerBtn, 'getBoundingClientRect').mockReturnValue({
      top: 180,
      bottom: 210,
      left: 720,
      right: 750,
      width: 30,
      height: 30,
      x: 720,
      y: 180,
      toJSON: () => ({}),
    } as DOMRect);

    triggerBtn.click();
    fixture.detectChanges();

    expect(component.openMenuId()).toBe(mockOrder.docId);
    const menuEl = fixture.nativeElement.querySelector('.row-action-menu') as HTMLElement;
    expect(menuEl).not.toBeNull();
    expect(component.rowMenuStyle().top).toBe('214px');
    expect(component.rowMenuStyle().bottom).toBe('auto');

    // Close on table scroll
    const resultsTable = fixture.nativeElement.querySelector('.results-table') as HTMLElement;
    resultsTable.dispatchEvent(new Event('scroll'));
    fixture.detectChanges();
    expect(component.openMenuId()).toBeNull();
  });

  it('should initialize with orderId URL param, switch to Term mode, and filter orders reactively', async () => {
    const otherOrder = {
      ...mockOrder,
      docId: 'OTHER_DOC',
      customerEmail: 'other@example.com',
    } as Order;
    await createComponent({ orderId: 'DQJCygchO8qG71QaEDPK', orders: [mockOrder, otherOrder] });
    expect(component.searchMode()).toBe(SearchMode.Term);
    expect(component.searchField()).toBe('orderId');
    expect(component.searchTerm()).toBe('DQJCygchO8qG71QaEDPK');
    expect(component.orders()).toEqual([mockOrder]);
  });

  it('should initialize with q and searchField=orderId without explicit searchMode, switch to Term mode, and filter orders', async () => {
    await createComponent({
      q: 'DQJCygchO8qG71QaEDPK',
      searchField: 'orderId',
    });
    expect(component.searchMode()).toBe(SearchMode.Term);
    expect(component.searchField()).toBe('orderId');
    expect(component.searchTerm()).toBe('DQJCygchO8qG71QaEDPK');
    expect(component.orders()).toEqual([mockOrder]);
  });

  it('updates filtered term results reactively when new orders arrive in dataService.orders', async () => {
    await createComponent({ orders: [] });
    component.searchMode.set(SearchMode.Term);
    component.searchField.set('orderId');
    component.searchTerm.set('DQJCygchO8qG71QaEDPK');
    component.search();

    expect(component.orders()).toEqual([]);

    // Live update arrives in SyncedCollection
    ordersSignal.set([mockOrder]);
    expect(component.orders()).toEqual([mockOrder]);
  });

  it('shows Refund order... in the row ... menu for paid Stripe orders and navigates to refund page', async () => {
    const gradingOrder: any = {
      ...mockOrder,
      docId: 'Hg1a5eU9G27LOsf2SEbT',
      paymentStatus: 'paid',
      paymentIntentId: 'pi_123',
      metadata: { orderType: 'grading' },
    };
    await createComponent({ orders: [gradingOrder] });
    component.openMenuId.set('Hg1a5eU9G27LOsf2SEbT');
    fixture.detectChanges();

    const refundLink = fixture.nativeElement.querySelector(
      '.row-action-menu a.menu-item.danger',
    ) as HTMLAnchorElement;
    expect(refundLink).toBeTruthy();
    expect(refundLink.textContent).toContain('Refund order...');

    refundLink.click();
    expect(mockRoutingService.navigateTo).toHaveBeenCalledWith(
      'order-view/Hg1a5eU9G27LOsf2SEbT/refund',
    );
  });

  describe('sorting', () => {
    function makeSheetsOrder(overrides: Partial<SheetsImportOrder>): SheetsImportOrder {
      return {
        ...initSheetsImportOrder(),
        docId: 'sheets-default',
        ilcAppOrderStatus: OrderStatus.Processed,
        email: 'birinder@tember.co.uk',
        firstName: 'Birinder',
        lastName: 'Tember',
        ...overrides,
      };
    }

    function makeSquarespaceOrder(overrides: Partial<SquareSpaceOrder>): SquareSpaceOrder {
      return {
        docId: 'ss-default',
        id: 'sq-uuid',
        ilcAppOrderKind: OrderKind.Squarespace,
        ilcAppOrderStatus: OrderStatus.Processed,
        orderNumber: '1000',
        createdOn: '2025-05-01T12:00:00.000Z',
        modifiedOn: '2025-05-01T12:00:00.000Z',
        lastUpdated: '2025-05-01T12:00:00.000Z',
        customerEmail: 'alice@example.com',
        billingAddress: { firstName: 'Alice', lastName: 'Alpha' },
        fulfillmentStatus: SquarespaceFulfillmentStatus.Fulfilled,
        lineItems: [],
        grandTotal: { value: '120.00', currency: 'USD' },
        ...overrides,
      };
    }

    function makeStripeOrder(overrides: Partial<StripeOrder>): StripeOrder {
      return {
        ...initStripeOrder(),
        docId: 'st-default',
        ilcAppOrderStatus: OrderStatus.Processed,
        customerName: 'Charlie Delta',
        customerEmail: 'charlie@example.com',
        amountTotal: 7500,
        currency: 'usd',
        created: '2025-05-10T08:00:00.000Z',
        lastUpdated: '2025-05-10T08:00:00.000Z',
        lineItems: [
          {
            productId: 'prod_1',
            priceId: 'price_1',
            description: 'Video Library Annual',
            quantity: 1,
            amountTotal: 7500,
            currency: 'usd',
          },
        ],
        ...overrides,
      };
    }

    it('sorts by actual order date (datePaid) rather than lastUpdated when sortBy=date', async () => {
      // Mirrors live production bug: 2024 orders were imported into Firestore after 2025 orders.
      const order2024Apr11 = makeSheetsOrder({
        docId: 'prLB9IpaR5Ce9kf0bC5X',
        referenceNumber: '2024110',
        datePaid: '2024-04-11',
        lastUpdated: '2026-02-22T13:56:24.704Z',
      });
      const order2024Apr04 = makeSheetsOrder({
        docId: 'Z297uvk6Il3L6QhYxN4t',
        referenceNumber: '2024104',
        datePaid: '2024-04-04',
        lastUpdated: '2026-02-22T13:56:23.776Z',
      });
      const order2025Jun17 = makeSheetsOrder({
        docId: '31SEZZxLq0TmNXcKx22R',
        referenceNumber: '2025157',
        datePaid: '2025-06-17',
        lastUpdated: '2026-02-14T23:54:38.820Z',
      });
      const order2025Apr24 = makeSheetsOrder({
        docId: 'g4OZ6u92r3Va3HISlPaY',
        referenceNumber: '2025116',
        datePaid: '2025-04-24',
        lastUpdated: '2026-02-14T23:54:32.082Z',
      });

      await createComponent({
        q: 'Birin',
        searchMode: 'term',
        sortBy: 'date',
        orders: [order2024Apr11, order2024Apr04, order2025Jun17, order2025Apr24],
      });

      expect(component.sortField()).toBe(OrderSortField.Date);
      expect(component.sortDirection()).toBe('desc');
      expect(component.orders().map((o) => (o as SheetsImportOrder).referenceNumber)).toEqual([
        '2025157',
        '2025116',
        '2024110',
        '2024104',
      ]);

      component.toggleSortDirection();
      expect(component.sortDirection()).toBe('asc');
      expect(component.orders().map((o) => (o as SheetsImportOrder).referenceNumber)).toEqual([
        '2024104',
        '2024110',
        '2025116',
        '2025157',
      ]);
    });

    it('sorts mixed Sheets, Squarespace, and Stripe orders chronologically by order date with missing dates last', async () => {
      const sheets = makeSheetsOrder({
        docId: 's1',
        referenceNumber: '2025001',
        datePaid: '2025-05-05',
        lastUpdated: '2026-01-01T00:00:00.000Z',
      });
      const squarespace = makeSquarespaceOrder({
        docId: 'sq1',
        orderNumber: '500',
        createdOn: '2025-05-01T10:00:00.000Z',
        lastUpdated: '2026-03-01T00:00:00.000Z',
      });
      const stripe = makeStripeOrder({
        docId: 'st1',
        created: '2025-05-10T10:00:00+02:00',
        lastUpdated: '2025-05-10T08:00:00.000Z',
      });
      const undated = makeSheetsOrder({
        docId: 's-empty',
        referenceNumber: '2025000',
        datePaid: '',
        lastUpdated: '2026-04-01T00:00:00.000Z',
      });

      await createComponent({
        sortBy: OrderSortField.Date,
        sortDir: 'desc',
        orders: [squarespace, undated, sheets, stripe],
      });

      expect(component.orders().map((o) => o.docId)).toEqual(['st1', 's1', 'sq1', 's-empty']);

      component.toggleSortDirection();
      expect(component.orders().map((o) => o.docId)).toEqual(['sq1', 's1', 'st1', 's-empty']);
    });

    it('sorts default mode by status priority then actual order date (not lastUpdated)', async () => {
      const processedNewerDateOlderUpdate = makeSheetsOrder({
        docId: 'proc-2025',
        datePaid: '2025-06-01',
        lastUpdated: '2026-01-01T00:00:00.000Z',
        ilcAppOrderStatus: OrderStatus.Processed,
      });
      const processedOlderDateNewerUpdate = makeSheetsOrder({
        docId: 'proc-2024',
        datePaid: '2024-06-01',
        lastUpdated: '2026-03-01T00:00:00.000Z',
        ilcAppOrderStatus: OrderStatus.Processed,
      });
      const errorOrder = makeSheetsOrder({
        docId: 'err-2023',
        datePaid: '2023-01-01',
        lastUpdated: '2023-01-01T00:00:00.000Z',
        ilcAppOrderStatus: OrderStatus.Error,
      });

      await createComponent({
        sortBy: OrderSortField.Default,
        orders: [processedOlderDateNewerUpdate, processedNewerDateOlderUpdate, errorOrder],
      });

      expect(component.orders().map((o) => o.docId)).toEqual([
        'err-2023',
        'proc-2025',
        'proc-2024',
      ]);
    });

    it('sorts by Order ID with natural numeric ordering across order kinds', async () => {
      const sq999 = makeSquarespaceOrder({ docId: 'sq-a', orderNumber: '999' });
      const sq1000 = makeSquarespaceOrder({ docId: 'sq-b', orderNumber: '1000' });
      const sh2024 = makeSheetsOrder({ docId: 'sh-a', referenceNumber: '2024104' });
      const sh2025 = makeSheetsOrder({ docId: 'sh-b', referenceNumber: '2025157' });
      const stOrder = makeStripeOrder({ docId: 'st-abc' });

      await createComponent({
        sortBy: OrderSortField.OrderId,
        sortDir: 'asc',
        orders: [sh2025, sq1000, stOrder, sq999, sh2024],
      });

      expect(component.orders().map((o) => o.docId)).toEqual([
        'sq-a',
        'sq-b',
        'sh-a',
        'sh-b',
        'st-abc',
      ]);

      component.toggleSortDirection();
      expect(component.orders().map((o) => o.docId)).toEqual([
        'st-abc',
        'sh-b',
        'sh-a',
        'sq-b',
        'sq-a',
      ]);
    });

    it('sorts by Last Updated, Name, Email, Description, Order Source, Amount, and Status', async () => {
      const sheets = makeSheetsOrder({
        docId: 'sheets-1',
        firstName: 'Zara',
        lastName: 'Young',
        email: 'zara@example.com',
        paidFor: 'Annual Dues',
        orderType: 'Membership',
        costUsd: '150',
        datePaid: '2024-05-01',
        lastUpdated: '2026-03-01T00:00:00.000Z',
        ilcAppOrderStatus: OrderStatus.Processed,
      });
      const squarespace = makeSquarespaceOrder({
        docId: 'ss-1',
        billingAddress: { firstName: 'Alice', lastName: 'Baker' },
        customerEmail: 'alice@example.com',
        lineItems: [
          {
            id: 'li1',
            sku: 'SKU1',
            productName: 'Student Grading',
            lineItemType: 'SERVICE' as any,
            quantity: '1',
            unitPricePaid: { value: '80.00' },
          },
        ],
        grandTotal: { value: '80.00', currency: 'USD' },
        createdOn: '2025-05-01T00:00:00.000Z',
        lastUpdated: '2026-01-01T00:00:00.000Z',
        ilcAppOrderStatus: OrderStatus.Error,
      });
      const stripe = makeStripeOrder({
        docId: 'st-1',
        customerName: 'Mike Chen',
        customerEmail: 'mike@example.com',
        amountTotal: 4999,
        created: '2025-06-01T00:00:00.000Z',
        lastUpdated: '2026-02-01T00:00:00.000Z',
        ilcAppOrderStatus: OrderStatus.NeedsManualProcessing,
        lineItems: [
          {
            productId: 'p1',
            priceId: 'pr1',
            description: 'Basics VOD',
            quantity: 1,
            amountTotal: 4999,
            currency: 'usd',
          },
        ],
      });
      const stripeNoAmount = makeStripeOrder({
        docId: 'st-cancel',
        customerName: '',
        customerEmail: '',
        amountTotal: null,
        created: '2025-07-01T00:00:00.000Z',
        lastUpdated: '2025-07-01T00:00:00.000Z',
        ilcAppOrderStatus: OrderStatus.Ignore,
        lineItems: [],
      });

      await createComponent({ orders: [sheets, squarespace, stripe, stripeNoAmount] });

      component.sortDirection.set('desc');
      component.onSortFieldChange(OrderSortField.LastUpdated);
      expect(component.orders().map((o) => o.docId)).toEqual(['sheets-1', 'st-1', 'ss-1', 'st-cancel']);

      component.sortDirection.set('asc');
      component.onSortFieldChange(OrderSortField.Name);
      expect(component.orders().map((o) => o.docId)).toEqual(['ss-1', 'st-1', 'sheets-1', 'st-cancel']);

      component.onSortFieldChange(OrderSortField.Email);
      expect(component.orders().map((o) => o.docId)).toEqual(['ss-1', 'st-1', 'sheets-1', 'st-cancel']);

      component.onSortFieldChange(OrderSortField.Description);
      expect(component.orders().map((o) => o.docId)).toEqual(['sheets-1', 'st-1', 'ss-1', 'st-cancel']);

      component.onSortFieldChange(OrderSortField.Kind);
      expect(component.orders().map((o) => o.docId)).toEqual(['sheets-1', 'ss-1', 'st-cancel', 'st-1']);

      component.onSortFieldChange(OrderSortField.Amount);
      expect(component.orders().map((o) => o.docId)).toEqual(['st-1', 'ss-1', 'sheets-1', 'st-cancel']);

      component.sortDirection.set('desc');
      expect(component.orders().map((o) => o.docId)).toEqual(['sheets-1', 'ss-1', 'st-1', 'st-cancel']);

      component.sortDirection.set('asc');
      component.onSortFieldChange(OrderSortField.Status);
      expect(component.orders().map((o) => o.docId)).toEqual(['ss-1', 'st-cancel', 'st-1', 'sheets-1']);
    });

    it('falls back to default sort when URL sortBy param is invalid and renders all sort options in the dropdown', async () => {
      await createComponent({ sortBy: 'not-a-real-field' });
      fixture.detectChanges();

      expect(component.sortField()).toBe(OrderSortField.Default);

      const optionValues = Array.from(
        fixture.nativeElement.querySelectorAll('#sort-field-select option'),
      ).map((el) => (el as HTMLOptionElement).value);
      expect(optionValues).toEqual(ORDER_SORT_FIELD_LABELS.map((opt) => opt.value));
    });

    it('toggles sort field and direction when clicking table column headers and syncs URL params', async () => {
      await createComponent({
        orders: [
          makeSheetsOrder({ docId: 'a', referenceNumber: '2024104', datePaid: '2024-04-04' }),
          makeSheetsOrder({ docId: 'b', referenceNumber: '2025157', datePaid: '2025-06-17' }),
        ],
      });
      fixture.detectChanges();

      const headers = Array.from(
        fixture.nativeElement.querySelectorAll('thead th.sortable'),
      ) as HTMLTableCellElement[];
      expect(headers.length).toBe(5);

      // Click "Order #" column header
      headers[1].click();
      fixture.detectChanges();
      expect(component.sortField()).toBe(OrderSortField.OrderId);
      expect(component.sortDirection()).toBe('desc');
      expect(urlSortBySignal()).toBe(OrderSortField.OrderId);
      expect(urlSortDirSignal()).toBe('desc');

      // Click "Order #" again to flip to ascending
      headers[1].click();
      fixture.detectChanges();
      expect(component.sortDirection()).toBe('asc');
      expect(urlSortDirSignal()).toBe('asc');
    });
  });
});
