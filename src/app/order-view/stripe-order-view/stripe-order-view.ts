import { Component, computed, input } from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  StripeOrder,
  StripePaymentStatus,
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

  isRefunded = computed(() => {
    const o = this.order();
    return o.paymentStatus === StripePaymentStatus.Refunded || Boolean(o.refundId);
  });

  formattedRefundAmount = computed(() => {
    const o = this.order();
    const amount = o.refundedAmount ?? o.amountTotal;
    if (amount == null || !o.currency) {
      return '—';
    }
    return `${(amount / 100).toFixed(2)} ${o.currency.toUpperCase()}`;
  });

  formatLineAmount(amount: number, currency: string): string {
    return `${(amount / 100).toFixed(2)} ${currency.toUpperCase()}`;
  }
}
