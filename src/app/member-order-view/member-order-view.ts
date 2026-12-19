import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  output,
  signal,
} from '@angular/core';
import { DatePipe } from '@angular/common';
import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService } from '../firebase-state.service';
import { StripeService } from '../stripe.service';
import { RoutingService } from '../routing.service';
import { AppPathPatterns, Views } from '../app.config';
import { IconComponent, IconName } from '../icons/icon.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import {
  Grading,
  gradingDisplayId,
  orderDisplayNumber,
} from '../../../functions/src/data-model/gradings';
import {
  MemberOrder,
  MemberOrderKind,
  MemberOrderLineItem,
  OrderItemCategory,
} from '../../../functions/src/data-model/orders';

export interface RelatedOrderLink {
  id: string;
  icon: IconName;
  title: string;
  subtitle: string;
  href: string;
}

@Component({
  selector: 'app-member-order-view',
  standalone: true,
  imports: [DatePipe, IconComponent, SpinnerComponent],
  templateUrl: './member-order-view.html',
  styleUrl: './member-order-view.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MemberOrderViewComponent {
  dataService = inject(DataManagerService);
  firebaseStateService = inject(FirebaseStateService);
  stripeService = inject(StripeService);
  routingService: RoutingService<AppPathPatterns> = inject(RoutingService);

  Views = Views;
  titleLoaded = output<string>();

  orderId = this.routingService.signals[Views.MyOrderView].pathVars['orderId'];
  user = this.firebaseStateService.user;

  fetchedOrder = signal<MemberOrder | null>(null);
  loading = signal(false);
  fetchError = signal<string | null>(null);
  fetchCompleted = signal(false);
  portalLoading = signal(false);
  actionError = signal<string | null>(null);
  copiedId = signal(false);

  private lastFetchKey = '';

  order = computed<MemberOrder | null>(() => {
    const id = this.orderId();
    if (!id) return null;
    const fromList = this.dataService.myOrders
      .entries()
      .find((o) => o.docId === id || o.orderDocId === id);
    if (fromList) return fromList;
    const fetched = this.fetchedOrder();
    if (fetched && (fetched.docId === id || fetched.orderDocId === id)) {
      return fetched;
    }
    return null;
  });

  orderNumber = computed<string>(() => {
    const o = this.order();
    if (!o) return '';
    return orderDisplayNumber(
      o.created || o.date || '',
      o.orderNumber || this.rawOrderId(),
    );
  });

  rawOrderId = computed<string>(() => {
    const o = this.order();
    if (!o) return '';
    if (
      o.stripeInvoiceId &&
      (!o.orderNumber || o.orderNumber.startsWith('cs_'))
    ) {
      return o.stripeInvoiceId;
    }
    return o.orderNumber || o.orderDocId || o.docId || '';
  });

  /** Gradings belonging to this member that were paid by this order. */
  orderGradings = computed<Grading[]>(() => {
    const o = this.order();
    if (!o) return [];
    const targetId = o.orderDocId || o.docId;
    const explicitIds = new Set<string>([
      ...(o.gradingDocId ? [o.gradingDocId] : []),
      ...(o.gradingDocIds || []),
    ]);
    return this.dataService.myGradings
      .entries()
      .filter(
        (g) =>
          (targetId && g.orderId === targetId) || explicitIds.has(g.docId),
      );
  });

  /** Related portal pages unlocked or referenced by this order. */
  relatedLinks = computed<RelatedOrderLink[]>(() => {
    const o = this.order();
    if (!o) return [];
    const targetId = o.orderDocId || o.docId;
    const links: RelatedOrderLink[] = [];
    const seen = new Set<string>();

    const addLink = (link: RelatedOrderLink) => {
      if (seen.has(link.href)) return;
      seen.add(link.href);
      links.push(link);
    };

    // 1. Specific gradings paid by this order
    const gradings = this.orderGradings();
    for (const g of gradings) {
      const ref = gradingDisplayId(g);
      const href = this.gradingHref(g.docId);
      addLink({
        id: `grading-${g.docId}`,
        icon: 'mountain',
        title: `Grading: ${g.level || 'Official Grading'}`,
        subtitle: ref
          ? `Ref #${ref} · Status: ${g.status || 'pending'}`
          : `Status: ${g.status || 'pending'} — open to select instructor or set date`,
        href,
      });
    }

    // 2. Specific VOD videos unlocked by this order
    const grants = this.dataService.myVideoGrants
      .entries()
      .filter((gr) => targetId && gr.orderDocId === targetId);
    const videoIds = new Set<string>();
    for (const gr of grants) {
      if (gr.videoId) videoIds.add(gr.videoId);
    }
    if (o.videoId) videoIds.add(o.videoId);

    const allVideos = this.dataService.videos?.entries?.() ?? [];
    for (const vid of videoIds) {
      const videoDoc = allVideos.find((v) => v.docId === vid);
      addLink({
        id: `video-${vid}`,
        icon: 'play_circle',
        title: videoDoc?.title || 'Watch Video on Demand',
        subtitle: 'Instant access in your video library',
        href: this.routingService.hrefForView(Views.VideoView, { videoId: vid }),
      });
    }

    // 3. Specific event registered via this order
    if (o.eventDocId) {
      const allEvents = this.dataService.events?.entries?.() ?? [];
      const ev = allEvents.find((e) => e.docId === o.eventDocId);
      addLink({
        id: `event-${o.eventDocId}`,
        icon: 'event',
        title: ev?.title || 'Event Details',
        subtitle: ev?.start
          ? `${ev.start.split('T')[0]}${ev.location ? ' · ' + ev.location : ''}`
          : 'View schedule, location, and registration details',
        href: this.routingService.hrefForView(Views.EventView, {
          eventId: o.eventDocId,
        }),
      });
    }

    // 4. Category-based links from line items (when not already covered by a specific entity)
    const categories = new Set(
      (o.lineItems || []).map((li) => li.category).filter(Boolean),
    );
    if (categories.has(OrderItemCategory.Membership)) {
      addLink({
        id: 'cat-membership',
        icon: 'hands_lotus',
        title: 'Members Area',
        subtitle: 'Access members-only articles, live class info, and resources',
        href: this.routingService.hrefForView(Views.MembersArea),
      });
    }
    if (categories.has(OrderItemCategory.InstructorLicense)) {
      addLink({
        id: 'cat-instructor',
        icon: 'meditation',
        title: 'Instructors Area',
        subtitle: 'Access Instructor SOP, teaching guides, and resources',
        href: this.routingService.hrefForView(Views.InstructorsArea),
      });
    }
    if (o.schoolId || categories.has(OrderItemCategory.SchoolLicense)) {
      const baseHref = this.routingService.hrefForView(
        Views.SchoolLicensePurchase,
      );
      const href = o.schoolId
        ? `${baseHref}?schoolId=${encodeURIComponent(o.schoolId)}`
        : this.routingService.hrefForView(Views.MySchools);
      addLink({
        id: 'cat-school',
        icon: 'location_on',
        title: o.schoolId ? `School License (${o.schoolId})` : 'My Schools',
        subtitle: 'Manage your school affiliation and listing',
        href,
      });
    }
    if (categories.has(OrderItemCategory.VideoLibrary)) {
      addLink({
        id: 'cat-video-library',
        icon: 'video_library',
        title: 'Class Video Library',
        subtitle: 'Watch recorded weekly classes and training archive',
        href: this.routingService.hrefForView(Views.ClassVideoLibrary),
      });
    }
    if (categories.has(OrderItemCategory.Vod) && videoIds.size === 0) {
      addLink({
        id: 'cat-vod',
        icon: 'play_circle',
        title: 'My Videos',
        subtitle: 'View all videos unlocked on your account',
        href: `${this.routingService.hrefForView(Views.Videos)}?tab=my-videos`,
      });
    }
    if (categories.has(OrderItemCategory.Event) && !o.eventDocId) {
      addLink({
        id: 'cat-event',
        icon: 'event',
        title: 'Events & Workshops',
        subtitle: 'Browse workshop details and upcoming events',
        href: this.routingService.hrefForView(Views.EventsCalendar),
      });
    }
    if (categories.has(OrderItemCategory.Grading) && gradings.length === 0) {
      addLink({
        id: 'cat-grading',
        icon: 'mountain',
        title: 'My Gradings',
        subtitle: 'Review your gradings and select an instructor',
        href: this.routingService.hrefForView(Views.MemberGradings),
      });
    }

    return links;
  });

  showStripePortal = computed<boolean>(() => {
    const o = this.order();
    if (!o) return false;
    return o.orderKind === MemberOrderKind.Stripe || Boolean(o.subscriptionId);
  });

  constructor() {
    effect(() => {
      const id = this.orderId();
      const memberDocId = this.user()?.member?.docId || '';
      const existing = this.order();

      if (!id) {
        this.titleLoaded.emit('Order Details');
        return;
      }

      if (existing) {
        const ref = orderDisplayNumber(
          existing.created || existing.date || '',
          existing.orderNumber || existing.stripeInvoiceId || existing.orderDocId || existing.docId,
        );
        this.titleLoaded.emit(ref ? `Order #${ref}` : 'Order Details');
        return;
      }

      if (!memberDocId) return;

      const key = `${memberDocId}:${id}`;
      if (key === this.lastFetchKey) return;
      this.lastFetchKey = key;
      void this.loadOrderDirectly(memberDocId, id);
    });
  }

  private async loadOrderDirectly(memberDocId: string, orderId: string) {
    this.loading.set(true);
    this.fetchError.set(null);
    this.fetchCompleted.set(false);
    try {
      const result = await this.dataService.getMemberOrderById(
        memberDocId,
        orderId,
      );
      this.fetchedOrder.set(result);
      if (result) {
        const ref = orderDisplayNumber(
          result.created || result.date || '',
          result.orderNumber || result.stripeInvoiceId || result.orderDocId || result.docId,
        );
        this.titleLoaded.emit(ref ? `Order #${ref}` : 'Order Details');
      } else {
        this.titleLoaded.emit('Order Not Found');
      }
    } catch (err: unknown) {
      this.fetchError.set(
        err instanceof Error ? err.message : 'Unable to load order details.',
      );
      this.titleLoaded.emit('Order Details');
    } finally {
      this.loading.set(false);
      this.fetchCompleted.set(true);
    }
  }

  gradingHref(gradingId: string): string {
    const href = this.routingService.hrefForView(Views.GradingView, {
      gradingId,
    });
    const sep = href.includes('?') ? '&' : '?';
    return `${href}${sep}from=my-gradings`;
  }

  /** Returns a direct portal href for a specific line item when applicable. */
  lineItemHref(item: MemberOrderLineItem): string | null {
    const o = this.order();
    if (!o) return null;
    switch (item.category) {
      case OrderItemCategory.Membership:
        return this.routingService.hrefForView(Views.MembersArea);
      case OrderItemCategory.InstructorLicense:
        return this.routingService.hrefForView(Views.InstructorsArea);
      case OrderItemCategory.SchoolLicense: {
        const base = this.routingService.hrefForView(
          Views.SchoolLicensePurchase,
        );
        return o.schoolId
          ? `${base}?schoolId=${encodeURIComponent(o.schoolId)}`
          : this.routingService.hrefForView(Views.MySchools);
      }
      case OrderItemCategory.VideoLibrary:
        return this.routingService.hrefForView(Views.ClassVideoLibrary);
      case OrderItemCategory.Vod: {
        const targetId = o.orderDocId || o.docId;
        const matchedGrant = this.dataService.myVideoGrants
          .entries()
          .find((gr) => targetId && gr.orderDocId === targetId && gr.videoId);
        const videoId = o.videoId || matchedGrant?.videoId || '';
        return videoId
          ? this.routingService.hrefForView(Views.VideoView, { videoId })
          : `${this.routingService.hrefForView(Views.Videos)}?tab=my-videos`;
      }
      case OrderItemCategory.Event:
        return o.eventDocId
          ? this.routingService.hrefForView(Views.EventView, {
              eventId: o.eventDocId,
            })
          : this.routingService.hrefForView(Views.EventsCalendar);
      case OrderItemCategory.Grading: {
        const gradings = this.orderGradings();
        if (gradings.length === 1) {
          return this.gradingHref(gradings[0].docId);
        }
        return this.routingService.hrefForView(Views.MemberGradings);
      }
      default:
        return null;
    }
  }

  formatAmount(amount: number | null, currency: string | null): string {
    if (amount === null || amount === undefined) return '—';
    const curr = (currency || 'usd').toUpperCase();
    return `$${(amount / 100).toFixed(2)} ${curr}`;
  }

  getOrderTypeBadgeClass(type: string): string {
    switch (type) {
      case 'renewal':
        return 'badge-renewal';
      case 'checkout':
      case 'one_time':
        return 'badge-checkout';
      case 'cancellation':
        return 'badge-cancellation';
      default:
        return 'badge-default';
    }
  }

  getPaymentStatusBadgeClass(status: string | null): string {
    switch (status) {
      case 'paid':
        return 'status-paid';
      case 'unpaid':
      case 'pending':
        return 'status-pending';
      case 'refunded':
      case 'partially_refunded':
        return 'status-refunded';
      default:
        return 'status-default';
    }
  }

  async copyOrderId() {
    const id = this.rawOrderId();
    if (!id) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(id);
      }
      this.copiedId.set(true);
      setTimeout(() => this.copiedId.set(false), 2000);
    } catch {
      // Ignore clipboard write errors
    }
  }

  printReceipt() {
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  }

  async onOpenCustomerPortal() {
    this.actionError.set(null);
    this.portalLoading.set(true);
    try {
      const returnUrl = window.location.href;
      const result =
        await this.stripeService.createCustomerPortalSession(returnUrl);
      if (result?.url) {
        window.location.href = result.url;
      } else {
        this.portalLoading.set(false);
      }
    } catch (err: unknown) {
      this.portalLoading.set(false);
      const msg = err instanceof Error ? err.message : String(err);
      this.actionError.set(`Unable to open billing portal: ${msg}`);
    }
  }
}
