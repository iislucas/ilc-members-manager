/* order-refund.ts
 *
 * Dedicated admin page for issuing full or partial Stripe refunds on any
 * paid Stripe order, with per-line-item customization, custom amounts,
 * issuer audit tracking, optional VOD access revocation, and refund history.
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DataManagerService } from '../../data-manager.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { RoutingService } from '../../routing.service';
import { AppPathPatterns, Views } from '../../app.config';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import { ActivityBarComponent } from '../../activity-bar/activity-bar.component';
import {
  Order,
  OrderKind,
  StripeOrder,
  StripeOrderLineItem,
  StripeOrderRefundRecord,
  StripePaymentStatus,
  getStripeOrderRefundedAmount,
  getStripeOrderRefundedAmountForLineItem,
  getStripeOrderRemainingRefundableAmount,
  isRefundableStripeOrder,
  isVodStripeOrder,
} from '../../../../functions/src/data-model/orders';
import {
  RefundOrderLineItemInput,
  RefundStripeOrderResult,
  StripeRefundReason,
} from '../../../../functions/src/stripe-types';

export type RefundMode = 'items' | 'custom';

export interface LineItemSelectionState {
  selected: boolean;
  /** Editable amount string in major currency units (e.g. "80.00"). */
  amountInput: string;
}

export interface LineItemRefundRow {
  index: number;
  item: StripeOrderLineItem;
  originalAmount: number;
  alreadyRefunded: number;
  remainingAmount: number;
  isFullyRefunded: boolean;
  selected: boolean;
  amountInput: string;
  parsedCents: number | null;
  error: string | null;
}

export function parseMajorAmountToCents(raw: string): number | null {
  const cleaned = (raw || '').trim().replace(/,/g, '');
  if (!cleaned) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const parsed = Math.round(Number(cleaned) * 100);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

export function formatCents(cents: number, currency: string): string {
  return `${(cents / 100).toFixed(2)} ${(currency || 'usd').toUpperCase()}`;
}

function generateIdempotencyToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `ref_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

@Component({
  selector: 'app-order-refund',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    IconComponent,
    SpinnerComponent,
    ActivityBarComponent,
  ],
  templateUrl: './order-refund.html',
  styleUrl: './order-refund.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OrderRefundComponent {
  protected readonly OrderKind = OrderKind;
  protected readonly StripePaymentStatus = StripePaymentStatus;
  protected readonly Views = Views;

  private readonly dataService = inject(DataManagerService);
  private readonly firebaseState = inject(FirebaseStateService);
  public readonly routingService = inject(RoutingService<AppPathPatterns>);

  readonly orderIdInput = input<string>('');
  readonly titleLoaded = output<string>();

  private readonly routeOrderId =
    this.routingService.signals[Views.OrderRefund].pathVars['orderId'];

  readonly orderId = computed(() => this.orderIdInput() || this.routeOrderId());

  readonly order = signal<Order | null>(null);
  readonly loading = signal(false);
  readonly loadError = signal<string | null>(null);

  readonly refundMode = signal<RefundMode>('items');
  readonly lineSelections = signal<Record<number, LineItemSelectionState>>({});
  readonly customAmountInput = signal<string>('');
  readonly reason = signal<StripeRefundReason>('requested_by_customer');
  readonly note = signal<string>('');
  readonly revokeVideoAccess = signal<boolean>(false);

  readonly submitting = signal(false);
  readonly submitError = signal<string | null>(null);
  readonly lastResult = signal<RefundStripeOrderResult | null>(null);

  private idempotencyToken = generateIdempotencyToken();

  readonly stripeOrder = computed<StripeOrder | null>(() => {
    const o = this.order();
    return o && o.ilcAppOrderKind === OrderKind.Stripe ? o : null;
  });

  readonly currency = computed(() => (this.stripeOrder()?.currency || 'usd').toUpperCase());

  readonly totalOrderCents = computed(() => this.stripeOrder()?.amountTotal ?? 0);

  readonly alreadyRefundedCents = computed(() =>
    getStripeOrderRefundedAmount(this.stripeOrder()),
  );

  readonly remainingRefundableCents = computed(() =>
    getStripeOrderRemainingRefundableAmount(this.stripeOrder()),
  );

  readonly canRefund = computed(() => isRefundableStripeOrder(this.order()));

  readonly isVodOrder = computed(() => isVodStripeOrder(this.order()));

  readonly isGradingOrder = computed(() => {
    const o = this.stripeOrder();
    if (!o) return false;
    if ((o.metadata?.['orderType'] || '').toLowerCase() === 'grading') return true;
    return (o.lineItems || []).some((li) =>
      (li.description || '').toLowerCase().includes('grading'),
    );
  });

  readonly isEventOrder = computed(() => {
    const o = this.stripeOrder();
    if (!o) return false;
    return (
      (o.metadata?.['orderType'] || '').toLowerCase() === 'event_registration' ||
      Boolean(o.metadata?.['eventDocId'])
    );
  });

  readonly linkedMemberDocId = computed(() => {
    const o = this.stripeOrder();
    if (!o) return '';
    return (o.metadata?.['memberDocId'] || o.clientReferenceId || '').trim();
  });

  readonly linkedMemberUrl = computed(() => {
    const docId = this.linkedMemberDocId();
    if (!docId) return '';
    return this.routingService.hrefForView(Views.ManageMemberView, { memberId: docId });
  });

  readonly orderDetailUrl = computed(() => {
    const id = this.orderId();
    return id ? this.routingService.hrefForView(Views.OrderView, { orderId: id }) : '/orders';
  });

  readonly currentIssuerLabel = computed(() => {
    const user = this.firebaseState.user();
    const email = user?.firebaseUser?.email || user?.member?.emails?.[0] || '';
    const name = user?.member?.name || user?.firebaseUser?.displayName || '';
    if (name && email) return `${name} (${email})`;
    return name || email || 'Current Admin';
  });

  readonly hasPositiveLineItems = computed(() => {
    const o = this.stripeOrder();
    return Boolean(o?.lineItems?.some((li) => (li.amountTotal || 0) > 0));
  });

  readonly lineItemRows = computed<LineItemRefundRow[]>(() => {
    const o = this.stripeOrder();
    if (!o) return [];
    const selections = this.lineSelections();
    const curr = this.currency();
    return (o.lineItems || []).map((item, index) => {
      const originalAmount = item.amountTotal || 0;
      const alreadyRefunded = getStripeOrderRefundedAmountForLineItem(o, index);
      const remainingAmount = Math.max(0, originalAmount - alreadyRefunded);
      const isFullyRefunded = remainingAmount <= 0;
      const sel = selections[index] || {
        selected: false,
        amountInput: (remainingAmount / 100).toFixed(2),
      };
      const parsedCents = parseMajorAmountToCents(sel.amountInput);
      let error: string | null = null;
      if (sel.selected && !isFullyRefunded) {
        if (parsedCents === null) {
          error = 'Enter a valid positive amount (e.g. 80.00).';
        } else if (parsedCents > remainingAmount) {
          error = `Cannot exceed remaining ${formatCents(remainingAmount, curr)}.`;
        }
      }
      return {
        index,
        item,
        originalAmount,
        alreadyRefunded,
        remainingAmount,
        isFullyRefunded,
        selected: !isFullyRefunded && sel.selected,
        amountInput: sel.amountInput,
        parsedCents,
        error,
      };
    });
  });

  readonly selectedLineItemRows = computed(() =>
    this.lineItemRows().filter((r) => r.selected),
  );

  readonly customAmountCents = computed(() =>
    parseMajorAmountToCents(this.customAmountInput()),
  );

  readonly customAmountError = computed<string | null>(() => {
    if (this.refundMode() !== 'custom') return null;
    const raw = this.customAmountInput().trim();
    if (!raw) return null;
    const cents = this.customAmountCents();
    if (cents === null) return 'Enter a valid positive amount (e.g. 50.00).';
    const remaining = this.remainingRefundableCents();
    if (cents > remaining) {
      return `Cannot exceed remaining refundable balance (${formatCents(remaining, this.currency())}).`;
    }
    return null;
  });

  readonly refundTotalCents = computed(() => {
    if (this.refundMode() === 'custom') {
      return this.customAmountCents() ?? 0;
    }
    return this.selectedLineItemRows().reduce(
      (sum, row) => sum + (row.parsedCents ?? 0),
      0,
    );
  });

  readonly remainingAfterRefundCents = computed(() =>
    Math.max(0, this.remainingRefundableCents() - this.refundTotalCents()),
  );

  readonly hasValidationError = computed(() => {
    if (!this.canRefund()) return true;
    const total = this.refundTotalCents();
    const remaining = this.remainingRefundableCents();
    if (total <= 0 || total > remaining) return true;
    if (this.refundMode() === 'items') {
      const selected = this.selectedLineItemRows();
      if (selected.length === 0) return true;
      return selected.some((r) => Boolean(r.error));
    }
    return Boolean(this.customAmountError());
  });

  readonly canSubmit = computed(
    () => !this.submitting() && !this.hasValidationError(),
  );

  readonly refundHistory = computed<StripeOrderRefundRecord[]>(() => {
    const o = this.stripeOrder();
    if (!o) return [];
    if (Array.isArray(o.refunds) && o.refunds.length > 0) {
      return [...o.refunds].reverse();
    }
    if (o.refundId) {
      return [
        {
          refundId: o.refundId,
          amount: o.refundedAmount ?? o.amountTotal ?? 0,
          currency: (o.currency || 'usd').toLowerCase(),
          refundedAt: o.refundedAt || o.lastUpdated,
          issuedByEmail: o.refundedByEmail || 'admin',
          issuedByUid: o.refundedByUid,
          issuedByName: o.refundedByName,
          reason: o.refundReason,
          revokedVideoGrantIds: o.revokedVideoGrantIds,
        },
      ];
    }
    return [];
  });

  constructor() {
    effect(() => {
      const id = this.orderId();
      if (id) {
        this.fetchOrder(id);
      }
    });
  }

  formatAmount(cents: number | null | undefined, currency?: string | null): string {
    if (cents == null) return '—';
    return formatCents(cents, currency || this.currency());
  }

  formatReason(reason?: string): string {
    switch (reason) {
      case 'duplicate':
        return 'Duplicate payment';
      case 'fraudulent':
        return 'Fraudulent';
      case 'requested_by_customer':
        return 'Requested by customer';
      default:
        return reason || '—';
    }
  }

  formatIssuer(rec: StripeOrderRefundRecord): string {
    if (rec.issuedByName && rec.issuedByEmail) {
      return `${rec.issuedByName} (${rec.issuedByEmail})`;
    }
    return rec.issuedByName || rec.issuedByEmail || 'Admin';
  }

  async fetchOrder(id: string): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);
    try {
      const result = await this.dataService.getOrderByIdOrRef(id);
      if (!result) {
        this.order.set(null);
        this.loadError.set('Order not found.');
        this.titleLoaded.emit('Order Not Found');
        return;
      }
      this.order.set(result);
      this.titleLoaded.emit(this.computeOrderTitle(result));
      this.initializeSelections(result);
    } catch (err: unknown) {
      this.loadError.set(
        err instanceof Error ? err.message : 'Failed to load order.',
      );
      this.titleLoaded.emit('Error Loading Order');
    } finally {
      this.loading.set(false);
    }
  }

  private computeOrderTitle(o: Order): string {
    if (o.ilcAppOrderKind === OrderKind.Stripe) {
      const date = o.created ? new Date(o.created).toLocaleDateString() : '';
      const name = o.customerName || o.customerEmail || '';
      return `Stripe ${o.stripeOrderType} - ${date} - ${name}`;
    }
    if (o.ilcAppOrderKind === OrderKind.Squarespace) {
      return `Order #${o.orderNumber}`;
    }
    return `Order #${o.referenceNumber}`;
  }

  private initializeSelections(o: Order): void {
    if (o.ilcAppOrderKind !== OrderKind.Stripe) {
      this.lineSelections.set({});
      this.customAmountInput.set('');
      return;
    }

    const lineItems = o.lineItems || [];
    const refundableIndices = lineItems
      .map((li, idx) => ({
        idx,
        remaining: Math.max(
          0,
          (li.amountTotal || 0) - getStripeOrderRefundedAmountForLineItem(o, idx),
        ),
      }))
      .filter((entry) => entry.remaining > 0);

    // On single-item orders, pre-select the sole item for convenience.
    // On multi-item orders (e.g. multiple gradings), leave unchecked so the
    // admin explicitly picks which item(s) to refund.
    const autoSelectSingle = refundableIndices.length === 1;
    const nextSelections: Record<number, LineItemSelectionState> = {};
    for (let i = 0; i < lineItems.length; i++) {
      const remaining = Math.max(
        0,
        (lineItems[i].amountTotal || 0) - getStripeOrderRefundedAmountForLineItem(o, i),
      );
      nextSelections[i] = {
        selected: autoSelectSingle && remaining > 0,
        amountInput: (remaining / 100).toFixed(2),
      };
    }

    this.lineSelections.set(nextSelections);
    const remainingTotal = getStripeOrderRemainingRefundableAmount(o);
    this.customAmountInput.set(
      remainingTotal > 0 ? (remainingTotal / 100).toFixed(2) : '',
    );
    this.refundMode.set(refundableIndices.length > 0 ? 'items' : 'custom');
    this.idempotencyToken = generateIdempotencyToken();
  }

  setRefundMode(mode: RefundMode): void {
    this.refundMode.set(mode);
    this.submitError.set(null);
    this.idempotencyToken = generateIdempotencyToken();
  }

  toggleLineItem(index: number, checked: boolean): void {
    const row = this.lineItemRows()[index];
    if (!row || row.isFullyRefunded) return;
    this.lineSelections.update((prev) => {
      const current = prev[index] || {
        selected: false,
        amountInput: (row.remainingAmount / 100).toFixed(2),
      };
      const restoredAmount =
        checked && parseMajorAmountToCents(current.amountInput) === null
          ? (row.remainingAmount / 100).toFixed(2)
          : current.amountInput;
      return {
        ...prev,
        [index]: {
          selected: checked,
          amountInput: restoredAmount,
        },
      };
    });
    this.submitError.set(null);
    this.idempotencyToken = generateIdempotencyToken();
  }

  updateLineItemAmount(index: number, value: string): void {
    const row = this.lineItemRows()[index];
    if (!row || row.isFullyRefunded) return;
    this.lineSelections.update((prev) => ({
      ...prev,
      [index]: {
        selected: true,
        amountInput: value,
      },
    }));
    this.submitError.set(null);
    this.idempotencyToken = generateIdempotencyToken();
  }

  selectAllRemainingItems(): void {
    const rows = this.lineItemRows();
    const next: Record<number, LineItemSelectionState> = {};
    for (const row of rows) {
      next[row.index] = {
        selected: !row.isFullyRefunded,
        amountInput: (row.remainingAmount / 100).toFixed(2),
      };
    }
    this.lineSelections.set(next);
    this.submitError.set(null);
    this.idempotencyToken = generateIdempotencyToken();
  }

  clearItemSelection(): void {
    this.lineSelections.update((prev) => {
      const next: Record<number, LineItemSelectionState> = {};
      for (const [k, v] of Object.entries(prev)) {
        next[Number(k)] = { ...v, selected: false };
      }
      return next;
    });
    this.submitError.set(null);
    this.idempotencyToken = generateIdempotencyToken();
  }

  fillFullRemainingCustomAmount(): void {
    const remaining = this.remainingRefundableCents();
    this.customAmountInput.set((remaining / 100).toFixed(2));
    this.submitError.set(null);
    this.idempotencyToken = generateIdempotencyToken();
  }

  onCustomAmountChange(value: string): void {
    this.customAmountInput.set(value);
    this.submitError.set(null);
    this.idempotencyToken = generateIdempotencyToken();
  }

  async submitRefund(): Promise<void> {
    if (!this.canSubmit()) return;
    const o = this.stripeOrder();
    if (!o) return;

    const totalCents = this.refundTotalCents();
    let items: RefundOrderLineItemInput[] | undefined;
    if (this.refundMode() === 'items') {
      items = this.selectedLineItemRows().map((r) => ({
        lineItemIndex: r.index,
        amount: r.parsedCents!,
      }));
    }

    this.submitting.set(true);
    this.submitError.set(null);
    this.lastResult.set(null);

    try {
      const result = await this.dataService.refundStripeOrder({
        orderDocId: o.docId,
        amount: totalCents,
        items,
        reason: this.reason(),
        note: this.note().trim() || undefined,
        revokeVideoAccess: this.isVodOrder() ? this.revokeVideoAccess() : false,
        idempotencyToken: this.idempotencyToken,
      });

      this.lastResult.set(result);
      this.note.set('');
      this.revokeVideoAccess.set(false);
      this.idempotencyToken = generateIdempotencyToken();
      await this.fetchOrder(o.docId);
    } catch (err: unknown) {
      this.submitError.set(
        err instanceof Error ? err.message : 'Failed to issue Stripe refund.',
      );
    } finally {
      this.submitting.set(false);
    }
  }
}
