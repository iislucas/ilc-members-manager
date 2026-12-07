import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { StripeOrder } from '../../../../functions/src/data-model/orders';
import {
  RefundVodOrderResult,
  StripeRefundReason,
} from '../../../../functions/src/stripe-types';
import { DataManagerService } from '../../data-manager.service';
import { IconComponent } from '../../icons/icon.component';
import { ActivityBarComponent } from '../../activity-bar/activity-bar.component';

@Component({
  selector: 'app-refund-vod-order-modal',
  standalone: true,
  imports: [CommonModule, FormsModule, IconComponent, ActivityBarComponent],
  templateUrl: './refund-vod-order-modal.html',
  styleUrl: './refund-vod-order-modal.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RefundVodOrderModalComponent {
  private readonly dataService = inject(DataManagerService);

  readonly order = input.required<StripeOrder>();
  readonly closed = output<void>();
  readonly refunded = output<RefundVodOrderResult>();

  readonly reason = signal<StripeRefundReason>('requested_by_customer');
  readonly revokeAccess = signal<boolean>(false);
  readonly note = signal<string>('');
  readonly submitting = signal<boolean>(false);
  readonly error = signal<string | null>(null);

  readonly formattedAmount = computed(() => {
    const o = this.order();
    if (o.amountTotal == null || !o.currency) return '';
    return `${(o.amountTotal / 100).toFixed(2)} ${o.currency.toUpperCase()}`;
  });

  readonly itemSummary = computed(() => {
    const o = this.order();
    const items = (o.lineItems || [])
      .map((i) => i.description || i.priceId || 'Video item')
      .filter(Boolean);
    return items.length > 0 ? items.join(', ') : 'Video on Demand Order';
  });

  onBackdropClick(): void {
    if (!this.submitting()) {
      this.closed.emit();
    }
  }

  onCancel(): void {
    if (!this.submitting()) {
      this.closed.emit();
    }
  }

  async confirmRefund(): Promise<void> {
    if (this.submitting()) return;
    const o = this.order();
    this.submitting.set(true);
    this.error.set(null);

    try {
      const result = await this.dataService.refundVodStripeOrder({
        orderDocId: o.docId,
        reason: this.reason(),
        note: this.note().trim() || undefined,
        revokeAccess: this.revokeAccess(),
      });
      this.refunded.emit(result);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Failed to issue Stripe refund.';
      this.error.set(message);
    } finally {
      this.submitting.set(false);
    }
  }
}
