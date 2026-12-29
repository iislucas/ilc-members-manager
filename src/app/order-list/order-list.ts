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

export enum OrderSortField {
  Default = 'default',
  Date = 'date',
  OrderId = 'orderId',
  LastUpdated = 'lastUpdated',
  Name = 'name',
  Email = 'email',
  Description = 'description',
  Kind = 'kind',
  Amount = 'amount',
  Status = 'status',
}

export const ORDER_SORT_FIELD_LABELS: { value: OrderSortField; label: string }[] = [
  { value: OrderSortField.Default, label: 'Status then Date (Default)' },
  { value: OrderSortField.Date, label: 'Order Date' },
  { value: OrderSortField.OrderId, label: 'Order ID' },
  { value: OrderSortField.LastUpdated, label: 'Last Updated' },
  { value: OrderSortField.Name, label: 'Name' },
  { value: OrderSortField.Email, label: 'Email' },
  { value: OrderSortField.Description, label: 'Description' },
  { value: OrderSortField.Kind, label: 'Order Source' },
  { value: OrderSortField.Amount, label: 'Amount' },
  { value: OrderSortField.Status, label: 'Status' },
];

const VALID_SORT_FIELDS: OrderSortField[] = Object.values(OrderSortField);

const RECENT_ORDERS_LIMIT = 50;

function parseDateMs(raw: string | undefined | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function compareNullableNumbers(a: number | null, b: number | null, mul: number): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return mul * (a - b);
}

function compareStringsEmptyLast(
  a: string,
  b: string,
  mul: number,
  options: Intl.CollatorOptions = { sensitivity: 'base' },
): number {
  const normA = a.trim();
  const normB = b.trim();
  if (!normA && !normB) return 0;
  if (!normA) return 1;
  if (!normB) return -1;
  return mul * normA.localeCompare(normB, undefined, options);
}

export function getOrderDisplayId(order: Order): string {
  switch (order.ilcAppOrderKind) {
    case OrderKind.Squarespace:
      return (order.orderNumber || order.docId || '').trim();
    case OrderKind.Stripe:
      return (order.docId || '').trim();
    default:
      return (order.referenceNumber || order.docId || '').trim();
  }
}

export function getOrderCustomerName(order: Order): string {
  switch (order.ilcAppOrderKind) {
    case OrderKind.Squarespace:
      return [order.billingAddress?.firstName, order.billingAddress?.lastName]
        .filter(Boolean)
        .join(' ')
        .trim();
    case OrderKind.Stripe:
      return (order.customerName || '').trim();
    default:
      return [order.firstName, order.lastName].filter(Boolean).join(' ').trim();
  }
}

export function getOrderCustomerEmail(order: Order): string {
  switch (order.ilcAppOrderKind) {
    case OrderKind.Squarespace:
      return (order.customerEmail || order.billingAddress?.email || '').trim();
    case OrderKind.Stripe:
      return (order.customerEmail || '').trim();
    default:
      return (order.email || '').trim();
  }
}

export function getOrderDescription(order: Order): string {
  switch (order.ilcAppOrderKind) {
    case OrderKind.Squarespace:
      return (order.lineItems || [])
        .map((li) => (li.productName || li.sku || '').trim())
        .filter(Boolean)
        .join(', ');
    case OrderKind.Stripe:
      return (order.lineItems || [])
        .map((li) => (li.description || li.priceId || '').trim())
        .filter(Boolean)
        .join(', ');
    default:
      return [order.paidFor, order.orderType].filter(Boolean).join(' ').trim();
  }
}

export function getOrderKindLabel(order: Order): string {
  switch (order.ilcAppOrderKind) {
    case OrderKind.Squarespace:
      return 'squarespace';
    case OrderKind.Stripe:
      return 'stripe';
    default:
      return 'sheets';
  }
}

export function getOrderAmountMajor(order: Order): number | null {
  switch (order.ilcAppOrderKind) {
    case OrderKind.Squarespace: {
      const raw = order.grandTotal?.value ?? order.subtotal?.value;
      if (raw === undefined || raw === null || raw === '') return null;
      const parsed = Number.parseFloat(String(raw).replace(/[^0-9.-]/g, ''));
      return Number.isFinite(parsed) ? parsed : null;
    }
    case OrderKind.Stripe: {
      if (typeof order.amountTotal !== 'number' || !Number.isFinite(order.amountTotal)) {
        return null;
      }
      return order.amountTotal / 100;
    }
    default: {
      const raw = order.costUsd || order.collected;
      if (!raw) return null;
      const parsed = Number.parseFloat(String(raw).replace(/[^0-9.-]/g, ''));
      return Number.isFinite(parsed) ? parsed : null;
    }
  }
}

function compareDateStrings(rawA: string | undefined | null, rawB: string | undefined | null, mul: number): number {
  const msA = parseDateMs(rawA);
  const msB = parseDateMs(rawB);
  if (msA !== null || msB !== null) {
    return compareNullableNumbers(msA, msB, mul);
  }
  return compareStringsEmptyLast(rawA || '', rawB || '', mul);
}

function compareOrdersByOrderDate(a: Order, b: Order, mul: number): number {
  const dateDiff = compareDateStrings(orderSortDate(a), orderSortDate(b), mul);
  if (dateDiff !== 0) return dateDiff;
  const idDiff = compareStringsEmptyLast(getOrderDisplayId(a), getOrderDisplayId(b), mul, {
    numeric: true,
    sensitivity: 'base',
  });
  if (idDiff !== 0) return idDiff;
  return mul * a.docId.localeCompare(b.docId);
}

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
  return compareOrdersByOrderDate(a, b, -1);
}

function compareOrdersByField(a: Order, b: Order, field: OrderSortField, dir: 'asc' | 'desc'): number {
  const mul = dir === 'asc' ? 1 : -1;
  switch (field) {
    case OrderSortField.Default: {
      const res = compareOrdersByDefault(a, b);
      return dir === 'asc' ? -res : res;
    }
    case OrderSortField.Date:
      return compareOrdersByOrderDate(a, b, mul);
    case OrderSortField.OrderId: {
      const idDiff = compareStringsEmptyLast(getOrderDisplayId(a), getOrderDisplayId(b), mul, {
        numeric: true,
        sensitivity: 'base',
      });
      if (idDiff !== 0) return idDiff;
      return compareOrdersByOrderDate(a, b, mul);
    }
    case OrderSortField.LastUpdated: {
      const updatedDiff = compareDateStrings(a.lastUpdated, b.lastUpdated, mul);
      if (updatedDiff !== 0) return updatedDiff;
      return compareOrdersByOrderDate(a, b, mul);
    }
    case OrderSortField.Name: {
      const nameDiff = compareStringsEmptyLast(getOrderCustomerName(a), getOrderCustomerName(b), mul);
      if (nameDiff !== 0) return nameDiff;
      const emailDiff = compareStringsEmptyLast(getOrderCustomerEmail(a), getOrderCustomerEmail(b), mul);
      if (emailDiff !== 0) return emailDiff;
      return compareOrdersByOrderDate(a, b, -1);
    }
    case OrderSortField.Email: {
      const emailDiff = compareStringsEmptyLast(getOrderCustomerEmail(a), getOrderCustomerEmail(b), mul);
      if (emailDiff !== 0) return emailDiff;
      return compareOrdersByOrderDate(a, b, -1);
    }
    case OrderSortField.Description: {
      const descDiff = compareStringsEmptyLast(getOrderDescription(a), getOrderDescription(b), mul);
      if (descDiff !== 0) return descDiff;
      return compareOrdersByOrderDate(a, b, -1);
    }
    case OrderSortField.Kind: {
      const kindDiff = compareStringsEmptyLast(getOrderKindLabel(a), getOrderKindLabel(b), mul);
      if (kindDiff !== 0) return kindDiff;
      return compareOrdersByOrderDate(a, b, -1);
    }
    case OrderSortField.Amount: {
      const amountDiff = compareNullableNumbers(getOrderAmountMajor(a), getOrderAmountMajor(b), mul);
      if (amountDiff !== 0) return amountDiff;
      return compareOrdersByOrderDate(a, b, -1);
    }
    case OrderSortField.Status: {
      const statusDiff = compareStringsEmptyLast(a.ilcAppOrderStatus || '', b.ilcAppOrderStatus || '', mul);
      if (statusDiff !== 0) return statusDiff;
      return compareOrdersByOrderDate(a, b, -1);
    }
    default:
      return 0;
  }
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
  protected readonly OrderSortField = OrderSortField;
  protected readonly sortFieldOptions = ORDER_SORT_FIELD_LABELS;
  protected readonly isRefundableStripeOrder = isRefundableStripeOrder;
  private dataService = inject(DataManagerService);
  private routingService: RoutingService<AppPathPatterns> = inject(RoutingService<AppPathPatterns>);
  private orderSignals = this.routingService.signals[Views.ManageOrders];

  public searchMode = signal<SearchMode>(SearchMode.Recent);
  public searchField = signal<SearchField>('email');
  public searchTerm = signal('');
  public startDate = signal<string>('');
  public endDate = signal<string>('');

  public sortField = signal<OrderSortField>(OrderSortField.Default);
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

    return [...filtered].sort((a, b) => compareOrdersByField(a, b, sortField, dir));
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
      const urlSortBy = this.orderSignals.urlParams.sortBy() as OrderSortField;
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
      const sortField: OrderSortField = VALID_SORT_FIELDS.includes(urlSortBy)
        ? urlSortBy
        : OrderSortField.Default;

      this.searchMode.set(mode);
      this.searchField.set(field);
      this.searchTerm.set(effectiveTerm);
      this.startDate.set(urlStart || '');
      this.endDate.set(urlEnd || '');
      this.sortField.set(sortField);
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

  onSortFieldChange(field: OrderSortField) {
    if (!VALID_SORT_FIELDS.includes(field)) return;
    this.sortField.set(field);
    this.syncUrlParams();
  }

  toggleColumnSort(field: OrderSortField) {
    if (this.sortField() === field) {
      this.sortDirection.update((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      this.sortField.set(field);
      const defaultDescFields = new Set<OrderSortField>([
        OrderSortField.Default,
        OrderSortField.Date,
        OrderSortField.OrderId,
        OrderSortField.LastUpdated,
        OrderSortField.Amount,
      ]);
      this.sortDirection.set(defaultDescFields.has(field) ? 'desc' : 'asc');
    }
    this.syncUrlParams();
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
