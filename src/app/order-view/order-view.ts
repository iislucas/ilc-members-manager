import { Component, effect, inject, signal, computed, output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { DataManagerService } from '../data-manager.service';
import {
  Order,
  OrderStatus,
  OrderKind,
  SquarespaceFulfillmentStatus,
  SquareSpaceOrder,
  StripeOrder,
  StripePaymentStatus,
  isRefundableVodStripeOrder,
} from '../../../functions/src/data-model/orders';
import { RefundVodOrderResult } from '../../../functions/src/stripe-types';
import { RoutingService } from '../routing.service';
import { AppPathPatterns, Views } from '../app.config';
import { IconComponent } from '../icons/icon.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import { SquarespaceOrderView } from './squarespace-order-view/squarespace-order-view';
import { SheetOrderView } from './sheet-order-view/sheet-order-view';
import { StripeOrderView } from './stripe-order-view/stripe-order-view';
import { RefundVodOrderModalComponent } from './refund-vod-order-modal/refund-vod-order-modal';
import { FormsModule } from '@angular/forms';

@Component({
  selector: 'app-order-view',
  standalone: true,
  imports: [
    CommonModule,
    IconComponent,
    SpinnerComponent,
    SquarespaceOrderView,
    SheetOrderView,
    StripeOrderView,
    RefundVodOrderModalComponent,
    FormsModule,
  ],
  templateUrl: './order-view.html',
  styleUrl: './order-view.scss',
})
export class OrderView {
  protected readonly OrderKind = OrderKind;
  protected readonly OrderStatus = OrderStatus;
  protected readonly StripePaymentStatus = StripePaymentStatus;
  private dataService = inject(DataManagerService);
  public routingService = inject(RoutingService<AppPathPatterns>);

  public orderId = this.routingService.signals[Views.OrderView].pathVars['orderId'];
  public order = signal<Order | null>(null);
  public titleLoaded = output<string>();
  public loading = signal(false);
  public error = signal<string | null>(null);
  public reprocessing = signal(false);
  public notesInput = signal<string | undefined>(undefined);
  public savingNotes = signal(false);
  public menuOpen = signal(false);
  public refundModalOpen = signal(false);
  public refundNotice = signal<string | null>(null);

  public canRefundVodOrder = computed(() =>
    isRefundableVodStripeOrder(this.order()),
  );

  public refundableStripeOrder = computed<StripeOrder | null>(() => {
    const o = this.order();
    return isRefundableVodStripeOrder(o) ? o : null;
  });

  public isRefundedStripeOrder = computed(() => {
    const o = this.order();
    return (
      o?.ilcAppOrderKind === OrderKind.Stripe &&
      (o.paymentStatus === StripePaymentStatus.Refunded || Boolean(o.refundId))
    );
  });

  public notesChanged = computed(() => {
    const input = this.notesInput();
    if (input === undefined) return false;
    return input !== (this.order()?.ilcAppNotes || '');
  });

  private watchedOrderDocId = computed(() => this.order()?.docId || '');

  constructor() {
    effect(() => {
      const id = this.orderId();
      if (id) {
        this.fetchOrder(id);
      }
    });

    effect((onCleanup) => {
      const docId = this.watchedOrderDocId();
      if (!docId || typeof this.dataService.watchOrder !== 'function') {
        return;
      }
      const unsub = this.dataService.watchOrder(docId, (live) => {
        if (live) {
          this.order.set(live);
          this.titleLoaded.emit(this.computeOrderTitle(live));
        }
      });
      onCleanup(() => unsub());
    });
  }

  computeOrderTitle(o: Order): string {
    if (o.ilcAppOrderKind === OrderKind.Squarespace) {
      const name = [o.billingAddress?.firstName, o.billingAddress?.lastName].filter(Boolean).join(' ');
      const date = o.createdOn ? new Date(o.createdOn).toLocaleDateString() : '';
      return `Order #${o.orderNumber} - ${date} - ${name}`;
    } else if (o.ilcAppOrderKind === OrderKind.Stripe) {
      const date = o.created ? new Date(o.created).toLocaleDateString() : '';
      const name = o.customerName || o.customerEmail || '';
      return `Stripe ${o.stripeOrderType} - ${date} - ${name}`;
    }
    // (o.ilcAppOrderKind === OrderKind.SheetsImport)
    else {
      const name = [o.firstName, o.lastName].filter(Boolean).join(' ');
      return `Order #${o.referenceNumber} - ${o.datePaid} - ${name}`;
    }
  }

  async fetchOrder(id: string) {
    this.loading.set(true);
    this.error.set(null);
    try {
      const result = await this.dataService.getOrderByIdOrRef(id);
      if (result) {
        this.order.set(result);
        this.titleLoaded.emit(this.computeOrderTitle(result));
      } else {
        this.error.set('Order not found');
        this.titleLoaded.emit('Order Not Found');
      }
    } catch (e: any) {
      this.error.set(e.message || 'Failed to fetch order');
      this.titleLoaded.emit('Error Loading Order');
    } finally {
      this.loading.set(false);
    }
  }


  async reprocessOrder() {
    const id = this.order()?.docId;
    if (!id) return;

    if (
      !confirm(
        'Are you sure you want to re-process this order? Existing data (like Video Library subscriptions and Pending Gradings) will be checked safely, but ensure this actually needs re-processing.',
      )
    ) {
      return;
    }

    this.reprocessing.set(true);
    try {
      await this.dataService.reprocessOrder(id);
      // Refresh the order to show the updated processing status
      await this.fetchOrder(this.orderId());
    } catch (e: unknown) {
      alert(`Error reprocessing order: ${(e as Error).message}`);
    } finally {
      this.reprocessing.set(false);
    }
  }

  onNotesInput(value: string) {
    this.notesInput.set(value);
  }

  async saveNotes() {
    const o = this.order();
    if (!o) return;
    const notes = this.notesInput() ?? '';

    this.savingNotes.set(true);
    try {
      await this.dataService.updateOrderNotes(o.docId, notes);
      // Refresh order and reset input tracking
      await this.fetchOrder(this.orderId());
      this.notesInput.set(undefined);
    } catch (e: unknown) {
      alert(`Error saving notes: ${(e as Error).message}`);
    } finally {
      this.savingNotes.set(false);
    }
  }

  async setOrderStatus(status: OrderStatus) {
    const o = this.order();
    if (!o) return;

    try {
      const updatedOrder = { ...o, ilcAppOrderStatus: status };
      if (status === OrderStatus.Processed || status === OrderStatus.Ignore) {
        updatedOrder.ilcAppOrderIssues = [];
      }
      await this.dataService.updateOrder(o.docId, updatedOrder);
      await this.fetchOrder(this.orderId());
    } catch (e: unknown) {
      alert(`Error updating order status: ${(e as Error).message}`);
    }
  }

  async markAsFulfilled() {
    const o = this.order();
    if (!o) return;

    try {
      if (o.ilcAppOrderKind === OrderKind.Squarespace) {
        const lineItems = (o.lineItems || []).map((li) =>
          li.ilcAppProcessingStatus === OrderStatus.NeedsManualProcessing
            ? { ...li, ilcAppProcessingStatus: OrderStatus.Processed, ilcAppProcessingIssue: undefined }
            : li,
        );
        const hasRemainingErrors = lineItems.some((li) => li.ilcAppProcessingStatus === OrderStatus.Error);
        const updatedOrder: SquareSpaceOrder = {
          ...o,
          fulfillmentStatus: SquarespaceFulfillmentStatus.Fulfilled,
          ilcAppOrderStatus: hasRemainingErrors ? OrderStatus.Error : OrderStatus.Processed,
          ilcAppOrderIssues: hasRemainingErrors ? (o.ilcAppOrderIssues || []) : [],
          lineItems,
        };
        await this.dataService.updateOrder(o.docId, updatedOrder);
        await this.fetchOrder(this.orderId());
      }
    } catch (e: unknown) {
      alert(`Error marking as fulfilled: ${(e as Error).message}`);
    }
  }

  openRefundModal() {
    if (!this.canRefundVodOrder()) return;
    this.refundNotice.set(null);
    this.refundModalOpen.set(true);
  }

  async onOrderRefunded(result: RefundVodOrderResult) {
    this.refundModalOpen.set(false);
    const amount = `${(result.refundedAmount / 100).toFixed(2)} ${result.currency.toUpperCase()}`;
    const revokedSuffix =
      result.revokedVideoGrantIds.length > 0
        ? ` Revoked ${result.revokedVideoGrantIds.length} video grant(s).`
        : '';
    this.refundNotice.set(
      result.alreadyRefundedInStripe
        ? `Synced existing Stripe refund (${result.refundId}) for ${amount}.${revokedSuffix}`
        : `Refunded ${amount} via Stripe (${result.refundId}).${revokedSuffix}`,
    );
    this.notesInput.set(undefined);
    await this.fetchOrder(this.orderId());
  }
}
