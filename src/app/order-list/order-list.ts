import { Component, computed, effect, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DataManagerService, orderSortDate } from '../data-manager.service';
import {
  Order,
  SquareSpaceOrder,
  OrderKind,
  OrderStatus,
  SquarespaceFulfillmentStatus,
  StripePaymentStatus,
  isRefundableStripeOrder,
} from '../../../functions/src/data-model/orders';
import { RoutingService } from '../routing.service';
import { AppPathPatterns, Views } from '../app.config';
import { IconComponent } from '../icons/icon.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import { PasswordSetupComponent } from '../inline-auth/password-setup.component';

export enum SearchMode {
  Recent = 'recent',
  Term = 'term',
  Date = 'date',
}
type SearchField =
  | 'orderId'
  | 'docId'
  | 'orderNumber'
  | 'referenceNumber'
  | 'id'
  | 'customerEmail'
  | 'email'
  | 'lastName'
  | 'billingAddress.lastName'
  | 'memberDocId';

const VALID_SEARCH_MODES: SearchMode[] = [SearchMode.Recent, SearchMode.Term, SearchMode.Date];
const VALID_SEARCH_FIELDS: SearchField[] = [
  'orderId',
  'docId',
  'orderNumber',
  'referenceNumber',
  'id',
  'customerEmail',
  'email',
  'lastName',
  'billingAddress.lastName',
  'memberDocId',
];

const RECENT_ORDERS_LIMIT = 50;

function getOrderRank(order: Order): number {
  if (order.ilcAppOrderStatus === OrderStatus.Error) {
    return 1;
  }
  if (order.ilcAppOrderStatus === OrderStatus.NeedsManualProcessing || ('fulfillmentStatus' in order && order.fulfillmentStatus === SquarespaceFulfillmentStatus.Pending)) {
    return 2;
  }
  if (order.ilcAppOrderStatus === OrderStatus.Processed) {
    return 3;
  }
  if (order.ilcAppOrderStatus === OrderStatus.Ignore) {
    return 4;
  }
  return 5;
}

function compareOrdersByDefault(a: Order, b: Order): number {
  const rA = getOrderRank(a);
  const rB = getOrderRank(b);
  if (rA !== rB) {
    return rA - rB;
  }
  return (b.lastUpdated || '').localeCompare(a.lastUpdated || '');
}

function matchesOrderTerm(o: Order, field: SearchField, termLower: string): boolean {
  const recO = o as Record<string, unknown>;
  if (field === 'email' || field === 'customerEmail') {
    const ce = (('customerEmail' in o && typeof o.customerEmail === 'string' ? o.customerEmail : '') || '').toLowerCase();
    const em = (('email' in o && typeof o.email === 'string' ? o.email : '') || '').toLowerCase();
    return ce.includes(termLower) || em.includes(termLower);
  }
  if (field === 'memberDocId') {
    const mid = (('ilcAppMemberDocId' in o && typeof o.ilcAppMemberDocId === 'string' ? o.ilcAppMemberDocId : '') || '').toLowerCase();
    return mid === termLower;
  }
  if (field === 'orderNumber') {
    const on = ('orderNumber' in o && typeof o.orderNumber === 'string' ? o.orderNumber : '') || '';
    return on.toLowerCase().includes(termLower);
  }
  if (field === 'referenceNumber') {
    const rn = ('referenceNumber' in o && typeof o.referenceNumber === 'string' ? o.referenceNumber : '') || '';
    return rn.toLowerCase().includes(termLower);
  }
  if (field === 'orderId') {
    const id = ('id' in o && typeof o.id === 'string' ? o.id : '') || '';
    const on = ('orderNumber' in o && typeof o.orderNumber === 'string' ? o.orderNumber : '') || '';
    const rn = ('referenceNumber' in o && typeof o.referenceNumber === 'string' ? o.referenceNumber : '') || '';
    return (
      o.docId.toLowerCase().includes(termLower) ||
      id.toLowerCase().includes(termLower) ||
      on.toLowerCase().includes(termLower) ||
      rn.toLowerCase().includes(termLower)
    );
  }
  if (field === 'docId') {
    return o.docId.toLowerCase().includes(termLower);
  }
  if (field === 'id') {
    const id = ('id' in o && typeof o.id === 'string' ? o.id : '') || '';
    return id.toLowerCase().includes(termLower) || o.docId.toLowerCase().includes(termLower);
  }
  if (field === 'lastName' || field === 'billingAddress.lastName') {
    const ln = (('lastName' in o && typeof o.lastName === 'string' ? o.lastName : '') ||
      ('billingAddress' in o && o.billingAddress && typeof o.billingAddress === 'object' && 'lastName' in o.billingAddress
        ? String((o.billingAddress as Record<string, unknown>)['lastName'] || '')
        : '')).toLowerCase();
    return ln.includes(termLower);
  }
  return String(recO[field] || '').toLowerCase().includes(termLower);
}

@Component({
  selector: 'app-order-list',
  standalone: true,
  imports: [CommonModule, FormsModule, IconComponent, SpinnerComponent, PasswordSetupComponent],
  templateUrl: './order-list.html',
  styleUrl: './order-list.scss',
  host: {
    '(window:resize)': 'closeRowMenu()',
  },
})
export class OrderList {
  protected readonly OrderKind = OrderKind;
  protected readonly OrderStatus = OrderStatus;
  protected readonly SquarespaceFulfillmentStatus = SquarespaceFulfillmentStatus;
  protected readonly StripePaymentStatus = StripePaymentStatus;
  protected readonly SearchMode = SearchMode;
  protected readonly isRefundableStripeOrder = isRefundableStripeOrder;
  private dataService = inject(DataManagerService);
  private routingService: RoutingService<AppPathPatterns> = inject(RoutingService<AppPathPatterns>);
  private orderSignals = this.routingService.signals[Views.ManageOrders];

  public searchMode = signal<SearchMode>(SearchMode.Recent);
  public searchField = signal<SearchField>('email');
  public searchTerm = signal('');
  public startDate = signal<string>('');
  public endDate = signal<string>('');

  public sortField = signal<string>('default');
  public sortDirection = signal<'asc' | 'desc'>('desc');
  public statusFilter = signal<string>('');
  public kindFilter = signal<string>('');
  public filterMenuOpen = signal(false);

  public loading = computed(
    () => this.dataService.orders.loading() && this.dataService.orders.entries().length === 0,
  );
  public searched = computed(() => {
    const mode = this.searchMode();
    if (mode === SearchMode.Term) return Boolean(this.searchTerm().trim());
    if (mode === SearchMode.Date) return Boolean(this.startDate() || this.endDate());
    return false;
  });

  public orders = computed(() => {
    const all = this.dataService.orders.entries();
    const mode = this.searchMode();
    const field = this.searchField();
    const term = this.searchTerm().trim().toLowerCase();
    const start = this.startDate();
    const end = this.endDate();
    const status = this.statusFilter();
    const kind = this.kindFilter();
    const sortField = this.sortField();
    const dir = this.sortDirection();

    let filtered = all;
    if (status) {
      filtered = filtered.filter((o) => o.ilcAppOrderStatus === status);
    }
    if (kind === 'squarespace') {
      filtered = filtered.filter((o) => o.ilcAppOrderKind === OrderKind.Squarespace);
    }

    if (mode === SearchMode.Term && term) {
      filtered = filtered.filter((o) => matchesOrderTerm(o, field, term));
    } else if (mode === SearchMode.Date && (start || end)) {
      filtered = filtered.filter((o) => {
        const orderDate = orderSortDate(o);
        if (start && (!orderDate || orderDate < start)) return false;
        if (end && (!orderDate || orderDate > end + 'T23:59:59.999Z')) return false;
        return true;
      });
    } else {
      filtered = filtered.slice(0, RECENT_ORDERS_LIMIT);
    }

    const mul = dir === 'asc' ? 1 : -1;

    return [...filtered].sort((a, b) => {
      if (sortField === 'default') {
        const res = compareOrdersByDefault(a, b);
        return dir === 'asc' ? -res : res;
      }
      if (sortField === 'date') {
        return mul * (a.lastUpdated || '').localeCompare(b.lastUpdated || '');
      }
      if (sortField === 'status') {
        const sA = a.ilcAppOrderStatus || '';
        const sB = b.ilcAppOrderStatus || '';
        if (sA !== sB) return mul * sA.localeCompare(sB);
        return mul * (a.lastUpdated || '').localeCompare(b.lastUpdated || '');
      }
      return 0;
    });
  });

  public syncing = signal(false);
  public menuOpen = signal(false);
  public openMenuId = signal<string | null>(null);
  public rowMenuStyle = signal<{
    top?: string;
    bottom?: string;
    right?: string;
    left?: string;
    maxHeight?: string;
  }>({});

  private initialised = false;

  constructor() {
    // Read URL params once on init to hydrate filter signals.
    effect(() => {
      const urlOrderId = this.orderSignals.urlParams.orderId?.();
      const urlMode = this.orderSignals.urlParams.searchMode() as SearchMode;
      const urlField = this.orderSignals.urlParams.searchField() as SearchField;
      const urlQ = this.orderSignals.urlParams.q();
      const urlStart = this.orderSignals.urlParams.startDate();
      const urlEnd = this.orderSignals.urlParams.endDate();
      const urlSortBy = this.orderSignals.urlParams.sortBy();
      const urlSortDir = this.orderSignals.urlParams.sortDir();
      const urlStatus = this.orderSignals.urlParams.status();
      const urlKind = this.orderSignals.urlParams.kind();

      if (this.initialised) return;
      this.initialised = true;

      const effectiveTerm = urlQ || urlOrderId || '';
      const hasTermQuery = Boolean(effectiveTerm);
      const mode: SearchMode = VALID_SEARCH_MODES.includes(urlMode as SearchMode)
        ? (urlMode as SearchMode)
        : (hasTermQuery ? SearchMode.Term : SearchMode.Recent);
      const field: SearchField = VALID_SEARCH_FIELDS.includes(urlField)
        ? urlField
        : (urlOrderId ? 'orderId' : 'email');

      this.searchMode.set(mode);
      this.searchField.set(field);
      this.searchTerm.set(effectiveTerm);
      this.startDate.set(urlStart || '');
      this.endDate.set(urlEnd || '');
      this.sortField.set(urlSortBy || 'default');
      this.sortDirection.set((urlSortDir === 'asc' || urlSortDir === 'desc') ? urlSortDir : 'desc');
      this.statusFilter.set(urlStatus || '');
      this.kindFilter.set(urlKind || '');
    });
  }

  /** Write current search state into URL params so the URL is shareable. */
  public syncUrlParams() {
    this.orderSignals.urlParams.searchMode.set(this.searchMode());
    this.orderSignals.urlParams.searchField.set(this.searchField());
    this.orderSignals.urlParams.q.set(this.searchTerm());
    this.orderSignals.urlParams.startDate.set(this.startDate());
    this.orderSignals.urlParams.endDate.set(this.endDate());
    this.orderSignals.urlParams.sortBy.set(this.sortField());
    this.orderSignals.urlParams.sortDir.set(this.sortDirection());
    this.orderSignals.urlParams.status.set(this.statusFilter());
    this.orderSignals.urlParams.kind.set(this.kindFilter());
  }

  public onFilterChange() {
    this.syncUrlParams();
  }

  closeRowMenu() {
    if (this.openMenuId() !== null) {
      this.openMenuId.set(null);
    }
  }

  toggleOrderMenu(docId: string, event: Event) {
    event.stopPropagation();
    if (this.openMenuId() === docId) {
      this.openMenuId.set(null);
      return;
    }

    const trigger = event.currentTarget as HTMLElement | null;
    const rect = trigger?.getBoundingClientRect();
    const estimatedMenuHeight = 260;
    const margin = 8;
    const gap = 4;
    const viewportH = typeof window !== 'undefined' ? window.innerHeight : 800;
    const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1024;

    if (rect && (rect.width > 0 || rect.height > 0)) {
      const spaceBelow = viewportH - rect.bottom - gap - margin;
      const spaceAbove = rect.top - gap - margin;
      const openUpward = spaceBelow < estimatedMenuHeight && spaceAbove > spaceBelow;
      const right = Math.max(margin, Math.round(viewportW - rect.right));
      const maxHeight = Math.max(120, Math.floor(openUpward ? spaceAbove : spaceBelow));

      this.rowMenuStyle.set(
        openUpward
          ? {
              top: 'auto',
              bottom: `${Math.max(margin, Math.round(viewportH - rect.top + gap))}px`,
              right: `${right}px`,
              left: 'auto',
              maxHeight: `${maxHeight}px`,
            }
          : {
              top: `${Math.max(margin, Math.round(rect.bottom + gap))}px`,
              bottom: 'auto',
              right: `${right}px`,
              left: 'auto',
              maxHeight: `${maxHeight}px`,
            },
      );
    } else {
      this.rowMenuStyle.set({});
    }

    this.openMenuId.set(docId);
  }

  async markAsFulfilled(order: Order, event: Event) {
    event.stopPropagation();
    this.openMenuId.set(null);
    if (order.ilcAppOrderKind === OrderKind.Squarespace) {
      const lineItems = (order.lineItems || []).map((li) =>
        li.ilcAppProcessingStatus === OrderStatus.NeedsManualProcessing
          ? { ...li, ilcAppProcessingStatus: OrderStatus.Processed, ilcAppProcessingIssue: undefined }
          : li,
      );
      const hasRemainingErrors = lineItems.some((li) => li.ilcAppProcessingStatus === OrderStatus.Error);
      const updatedOrder: SquareSpaceOrder = {
        ...order,
        fulfillmentStatus: SquarespaceFulfillmentStatus.Fulfilled,
        ilcAppOrderStatus: hasRemainingErrors ? OrderStatus.Error : OrderStatus.Processed,
        ilcAppOrderIssues: hasRemainingErrors ? (order.ilcAppOrderIssues || []) : [],
        lineItems,
      };
      await this.dataService.updateOrder(order.docId, updatedOrder);
    }
  }

  async markAsProcessed(order: Order, event: Event) {
    event.stopPropagation();
    this.openMenuId.set(null);
    const updatedOrder = { ...order, ilcAppOrderStatus: OrderStatus.Processed, ilcAppOrderIssues: [] };
    await this.dataService.updateOrder(order.docId, updatedOrder);
  }

  async markAsIgnored(order: Order, event: Event) {
    event.stopPropagation();
    this.openMenuId.set(null);
    const updatedOrder = { ...order, ilcAppOrderStatus: OrderStatus.Ignore, ilcAppOrderIssues: [] };
    await this.dataService.updateOrder(order.docId, updatedOrder);
  }

  async markAsTodo(order: Order, event: Event) {
    event.stopPropagation();
    this.openMenuId.set(null);
    const updatedOrder = { ...order, ilcAppOrderStatus: OrderStatus.NeedsManualProcessing };
    await this.dataService.updateOrder(order.docId, updatedOrder);
  }

  refundOrderUrl(order: Order): string {
    return this.routingService.hrefForView(Views.OrderRefund, { orderId: order.docId });
  }

  openRefundPage(order: Order, event: Event) {
    event.preventDefault();
    event.stopPropagation();
    this.openMenuId.set(null);
    if (!isRefundableStripeOrder(order)) return;
    this.routingService.navigateTo(`order-view/${order.docId}/refund`);
  }

  setSearchMode(mode: SearchMode) {
    this.searchMode.set(mode);
    if (mode === SearchMode.Recent) {
      this.searchTerm.set('');
      this.startDate.set('');
      this.endDate.set('');
    }
    this.syncUrlParams();
  }

  toggleMenu() {
    this.menuOpen.update((v) => !v);
  }

  toggleSortDirection() {
    this.sortDirection.update((d) => (d === 'asc' ? 'desc' : 'asc'));
    this.syncUrlParams();
  }

  async manualSync() {
    this.syncing.set(true);
    this.menuOpen.set(false);
    try {
      await this.dataService.syncSquarespaceOrders();
      await this.dataService.updateOrdersSync();
    } catch (e) {
      console.error('Error manual syncing:', e);
      alert('Error triggering sync: ' + e);
    } finally {
      this.syncing.set(false);
    }
  }

  search() {
    this.syncUrlParams();
  }

  viewOrder(order: Order) {
    this.routingService.navigateTo('order-view/' + order.docId);
  }
}
