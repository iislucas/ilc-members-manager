import { Component, computed, input } from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  StripeOrder,
  StripeOrderRefundRecord,
  StripePaymentStatus,
  getStripeOrderRefundedAmount,
  getStripeOrderRefundedAmountForLineItem,
  getStripeOrderRemainingRefundableAmount,
} from '../../../../functions/src/data-model/orders';

@Component({
  selector: 'app-stripe-order-view',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './stripe-order-view.html',
  styleUrl: './stripe-order-view.scss',
})
export class StripeOrderView {
  protected readonly StripePaymentStatus = StripePaymentStatus;
  order = input.required<StripeOrder>();

  // Human-readable label for the kind of Stripe event behind this order.
  typeLabel = computed(() => {
    switch (this.order().stripeOrderType) {
      case 'checkout':
        return 'Checkout';
      case 'renewal':
        return 'Subscription renewal';
      case 'cancellation':
        return 'Subscription cancelled';
      default:
        return this.order().stripeOrderType;
    }
  });

  // Amounts arrive in the currency's minor unit (e.g. cents); render as a major
  // unit value with the currency code.
  formattedTotal = computed(() => {
    const o = this.order();
    if (o.amountTotal == null || !o.currency) {
      return '—';
    }
    const amount = (o.amountTotal / 100).toFixed(2);
    return `${amount} ${o.currency.toUpperCase()}`;
  });

  totalRefundedCents = computed(() => getStripeOrderRefundedAmount(this.order()));
  remainingRefundableCents = computed(() =>
    getStripeOrderRemainingRefundableAmount(this.order()),
  );

  isPartiallyRefunded = computed(() => {
    const o = this.order();
    if (o.paymentStatus === StripePaymentStatus.PartiallyRefunded) return true;
    return this.totalRefundedCents() > 0 && this.remainingRefundableCents() > 0;
  });

  isRefunded = computed(() => {
    const o = this.order();
    if (this.isPartiallyRefunded()) return false;
    return (
      o.paymentStatus === StripePaymentStatus.Refunded ||
      (this.totalRefundedCents() > 0 && this.remainingRefundableCents() === 0)
    );
  });

  hasAnyRefund = computed(
    () => this.isRefunded() || this.isPartiallyRefunded(),
  );

  refundHistory = computed<StripeOrderRefundRecord[]>(() => {
    const o = this.order();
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

  formattedRefundAmount = computed(() => {
    const o = this.order();
    const amount = this.totalRefundedCents();
    if (!amount || !o.currency) {
      return '—';
    }
    return `${(amount / 100).toFixed(2)} ${o.currency.toUpperCase()}`;
  });

  formatLineAmount(amount: number, currency: string): string {
    return `${(amount / 100).toFixed(2)} ${(currency || 'usd').toUpperCase()}`;
  }

  lineItemRefundedAmount(index: number): number {
    return getStripeOrderRefundedAmountForLineItem(this.order(), index);
  }

  formatIssuer(rec: StripeOrderRefundRecord): string {
    if (rec.issuedByName && rec.issuedByEmail) {
      return `${rec.issuedByName} (${rec.issuedByEmail})`;
    }
    return rec.issuedByName || rec.issuedByEmail || 'Admin';
  }
}
