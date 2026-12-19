import { FsTimestamp, GenericFsDoc, normalizeLastUpdated } from './base';

// ==================================================================
// # Orders
// ==================================================================

export enum OrderStatus {
  Processed = 'processed',
  NeedsManualProcessing = 'needs-manual-processing',
  Error = 'error',
  Ignore = 'ignore',
}

export enum OrderKind {
  Squarespace = 'https://api.squarespace.com/1.0/commerce/orders',
  SheetsImport = 'ilc-2005-sheets-db-import',
  Stripe = 'stripe',
}

export type BaseOrder = {
  docId: string; // Firestore ID
  // lastUpdated tracks when the order was created or generated (e.g. datePaid for old sheets, createdOn for Squarespace).
  // It is used for chronological sorting of orders across both old Google Sheets imports and Squarespace webhooks.
  lastUpdated: string; // ISO string
  ilcAppOrderKind?: OrderKind;
  ilcAppOrderStatus?: OrderStatus;
  ilcAppOrderIssues?: string[];
  // Free-form admin notes, editable from the order detail UI.
  ilcAppNotes?: string;
};

// Firestore path: /orders/{doc-id}
export type SheetsImportOrder = BaseOrder & {
  ilcAppOrderKind: OrderKind.SheetsImport;
  orderType: string; // From CSV (column 'order')
  referenceNumber: string; // From CSV
  externalId: string; // From CSV (matches memberId)
  studentOf: string; // From CSV
  paidFor: string; // From CSV
  newRenew: string; // From CSV
  datePaid: string; // From CSV (YYYY-MM-DD)
  startDate: string; // From CSV (YYYY-MM-DD)
  lastName: string; // From CSV
  firstName: string; // From CSV
  email: string; // From CSV
  country: string; // From CSV
  state: string; // From CSV
  costUsd: string; // From CSV
  collected: string; // From CSV
  split: string; // From CSV
  notes: string; // From CSV
};

export interface SquareSpaceCustomization {
  label?: string;
  value?: string;
}

export interface SquareSpaceVariantOption {
  optionName?: string;
  value?: string;
}

export enum SquareSpaceLineItemType {
  PhysicalProduct = 'PHYSICAL_PRODUCT',
  Service = 'SERVICE',
}

export enum SquarespaceFulfillmentStatus {
  Fulfilled = 'FULFILLED',
  Pending = 'PENDING',
  Canceled = 'CANCELED',
}

export interface SquareSpaceLineItem {
  id: string;
  sku: string;
  productId?: string;
  productName?: string;
  lineItemType: SquareSpaceLineItemType;
  variantOptions?: SquareSpaceVariantOption[];
  customizations?: SquareSpaceCustomization[];
  quantity: string;
  unitPricePaid: { value: string };
  // ILC App processing fields added to SquarespaceLineItem.
  ilcAppProcessingStatus?: OrderStatus;
  ilcAppProcessingIssue?: string;
  // Manually set or auto-inferred member ID, used as a fallback when the
  // Squarespace form's "Member ID" field is missing or incorrect. Admins
  // can set this via the order detail UI, or it can be automatically
  // inferred by matching the order's email + date of birth to a member.
  ilcAppMemberIdInferred?: string;
  // Manually set or auto-inferred school ID, used as a fallback when the
  // Squarespace form's "School ID" field is missing or incorrect. Admins
  // can set this via the order detail UI.
  ilcAppSchoolIdInferred?: string;
  // When the order is processed successfully and changes an expiry date,
  // these fields record the renewal date and new expiry date that were set.
  ilcAppNewLastRenewalDate?: string; // YYYY-MM-DD
  ilcAppNewExpiryDate?: string; // YYYY-MM-DD
  // Snapshot of the member/school's renewal and expiry dates before this
  // order was processed. Written once at processing time so reprocessing
  // does not overwrite the original baseline.
  ilcAppPreOrderRenewalDate?: string; // YYYY-MM-DD
  ilcAppPreOrderExpiryDate?: string; // YYYY-MM-DD
  ilcAppCountryOverride?: string; // Country name override from approved list (for generating member ID)
}

export type SquareSpaceOrder = BaseOrder & {
  ilcAppOrderKind: OrderKind.Squarespace;
  id: string; // Squarespace UUID — used in API endpoint URLs (e.g. /orders/{id}/fulfillments)
  orderNumber: string;
  createdOn: string;
  modifiedOn: string;
  customerEmail: string;
  billingAddress?: {
    firstName?: string;
    lastName?: string;
    email?: string;
    phone?: string;
    address1?: string;
    address2?: string;
    city?: string;
    state?: string;
    postalCode?: string;
    country?: string;
    countryCode?: string;
  };
  // This is the squarespace fulfillment status.
  fulfillmentStatus: SquarespaceFulfillmentStatus;
  lineItems?: SquareSpaceLineItem[];
  grandTotal?: {
    value?: string;
    currency?: string;
  };
  subtotal?: {
    value?: string;
    currency?: string;
  };
};

// What kind of Stripe event produced an order record. A subscription's initial
// payment arrives as a `checkout` order; each subsequent renewal invoice as a
// `renewal` order; and ending the subscription as a `cancellation` order. This
// mirrors how Squarespace renewals each become their own order record.
export enum StripeOrderType {
  Checkout = 'checkout',
  Renewal = 'renewal',
  Cancellation = 'cancellation',
}

export enum StripeCheckoutMode {
  Payment = 'payment',
  Subscription = 'subscription',
}

export enum StripePaymentStatus {
  NoPaymentRequired = 'no_payment_required',
  Paid = 'paid',
  Unpaid = 'unpaid',
  PartiallyRefunded = 'partially_refunded',
  Refunded = 'refunded',
}

// A single purchased line, mapped from a Checkout Session line item or an
// invoice line. Product/price ids are retained so future downstream logic can
// map Stripe products to memberships/gradings (the Stripe analogue of a SKU).
export interface StripeOrderLineItem {
  productId: string | null;
  priceId: string | null;
  description: string;
  quantity: number | null;
  // Total for this line in the currency's minor unit (e.g. cents).
  amountTotal: number;
  currency: string;
}

export interface StripeOrderRefundItem {
  lineItemIndex: number;
  description: string;
  quantity?: number | null;
  // Amount refunded for this line item in minor units (e.g. cents).
  amount: number;
  originalAmount?: number;
  priceId?: string | null;
  productId?: string | null;
}

export interface StripeOrderRefundRecord {
  refundId: string;
  amount: number; // minor unit (e.g. cents)
  currency: string;
  refundedAt: string; // ISO timestamp
  issuedByEmail: string;
  issuedByUid?: string;
  issuedByName?: string;
  reason?: string;
  note?: string;
  items?: StripeOrderRefundItem[];
  revokedVideoGrantIds?: string[];
  alreadyRefundedInStripe?: boolean;
}

// Firestore path: /orders/{doc-id}
export type StripeOrder = BaseOrder & {
  ilcAppOrderKind: OrderKind.Stripe;
  stripeOrderType: StripeOrderType;
  // Idempotency identity: the id of the primary Stripe object this record was
  // built from (checkout session `cs_...`, invoice `in_...`, or subscription
  // `sub_...` for cancellations). These id namespaces do not collide, so a
  // single equality lookup on this field is enough to dedupe redelivered
  // webhook events.
  stripeObjectId: string;
  // Specific ids, populated when available on the source object.
  checkoutSessionId?: string;
  invoiceId?: string;
  paymentIntentId?: string;
  subscriptionId?: string;
  stripeCustomerId?: string;
  mode?: StripeCheckoutMode;
  // Session or subscription status, verbatim from Stripe (e.g. 'complete',
  // 'active', 'canceled').
  status?: string;
  paymentStatus?: StripePaymentStatus | null;
  customerEmail?: string;
  customerName?: string;
  billingAddress?: {
    line1?: string;
    line2?: string;
    city?: string;
    state?: string;
    postalCode?: string;
    country?: string;
  };
  // Grand total in the currency's minor unit, or null if not applicable.
  amountTotal: number | null;
  currency: string | null;
  // When the underlying Stripe event/object was created (ISO string). Also used
  // to populate `lastUpdated` for chronological sorting alongside other orders.
  created: string;
  metadata?: Record<string, string>;
  clientReferenceId?: string | null;
  receiptUrl?: string;
  lineItems: StripeOrderLineItem[];
  // Refund summary metadata (populated on single or multi-refund orders).
  refundId?: string;
  refundedAt?: string; // ISO timestamp of most recent refund
  refundedAmount?: number; // cumulative minor unit refunded across all refunds
  refundedByEmail?: string;
  refundedByUid?: string;
  refundedByName?: string;
  refundReason?: string;
  revokedVideoGrantIds?: string[];
  // Chronological audit log of every refund issued on this Stripe order.
  refunds?: StripeOrderRefundRecord[];
};

export type Order = SheetsImportOrder | SquareSpaceOrder | StripeOrder;

/**
 * Returns the cumulative amount (in minor units, e.g. cents) already refunded
 * on a Stripe order across its refund history or legacy single-refund fields.
 */
export function getStripeOrderRefundedAmount(
  order: StripeOrder | null | undefined,
): number {
  if (!order) return 0;
  const fromRecords = Array.isArray(order.refunds)
    ? order.refunds.reduce((sum, r) => sum + (typeof r.amount === 'number' ? r.amount : 0), 0)
    : 0;
  const fromSummary =
    typeof order.refundedAmount === 'number' && order.refundedAmount > 0
      ? order.refundedAmount
      : 0;
  if (fromRecords > 0 || fromSummary > 0) {
    return Math.max(fromRecords, fromSummary);
  }
  if (order.paymentStatus === StripePaymentStatus.Refunded || Boolean(order.refundId)) {
    return typeof order.amountTotal === 'number' && order.amountTotal > 0
      ? order.amountTotal
      : 0;
  }
  return 0;
}

/**
 * Returns the remaining refundable amount (in minor units) on a Stripe order.
 */
export function getStripeOrderRemainingRefundableAmount(
  order: StripeOrder | null | undefined,
): number {
  if (!order || typeof order.amountTotal !== 'number' || order.amountTotal <= 0) {
    return 0;
  }
  return Math.max(0, order.amountTotal - getStripeOrderRefundedAmount(order));
}

/**
 * Returns the cumulative amount (in minor units) already refunded for a
 * specific line item index on a Stripe order.
 */
export function getStripeOrderRefundedAmountForLineItem(
  order: StripeOrder | null | undefined,
  lineItemIndex: number,
): number {
  if (!order || lineItemIndex < 0 || lineItemIndex >= (order.lineItems?.length ?? 0)) {
    return 0;
  }
  const lineItem = order.lineItems[lineItemIndex];
  const lineTotal = typeof lineItem?.amountTotal === 'number' ? lineItem.amountTotal : 0;
  if (Array.isArray(order.refunds) && order.refunds.length > 0) {
    const itemSum = order.refunds.reduce((sum, rec) => {
      if (!Array.isArray(rec.items)) return sum;
      return (
        sum +
        rec.items
          .filter((item) => item.lineItemIndex === lineItemIndex)
          .reduce((itemAcc, item) => itemAcc + (typeof item.amount === 'number' ? item.amount : 0), 0)
      );
    }, 0);
    if (itemSum > 0) {
      return Math.min(lineTotal, itemSum);
    }
  }
  if (getStripeOrderRemainingRefundableAmount(order) === 0 && getStripeOrderRefundedAmount(order) > 0) {
    return lineTotal;
  }
  return 0;
}

/**
 * Returns true if the Stripe order has a Video on Demand (VOD) video or series
 * purchase (excluding event registrations).
 */
export function isVodStripeOrder(
  order: Order | null | undefined,
): order is StripeOrder {
  if (!order || order.ilcAppOrderKind !== OrderKind.Stripe) {
    return false;
  }
  if (order.stripeOrderType !== StripeOrderType.Checkout) {
    return false;
  }
  if (order.mode === StripeCheckoutMode.Subscription) {
    return false;
  }
  const meta = order.metadata || {};
  const metaOrderType = (meta['orderType'] || '').toLowerCase();
  const metaCategory = (meta['category'] || '').toLowerCase();
  if (metaOrderType === 'event_registration' || Boolean(meta['eventDocId'])) {
    return false;
  }
  if (
    metaOrderType === 'vod' ||
    metaCategory === 'vod' ||
    Boolean(meta['videoId']) ||
    Boolean(meta['seriesId'])
  ) {
    return true;
  }

  return (order.lineItems || []).some((item) => {
    const desc = (item.description || '').toLowerCase();
    const prod = (item.productId ?? '').toLowerCase();
    return (
      desc.includes('vod') ||
      desc.includes('on demand') ||
      prod.startsWith('vod_') ||
      prod.startsWith('prod_vod')
    );
  });
}

/**
 * Returns true if the order is a paid (or partially refunded) Stripe order with
 * a positive remaining refundable balance and a resolvable Stripe payment reference.
 */
export function isRefundableStripeOrder(
  order: Order | null | undefined,
): order is StripeOrder {
  if (!order || order.ilcAppOrderKind !== OrderKind.Stripe) {
    return false;
  }
  if (order.stripeOrderType === StripeOrderType.Cancellation) {
    return false;
  }
  if (
    order.paymentStatus !== StripePaymentStatus.Paid &&
    order.paymentStatus !== StripePaymentStatus.PartiallyRefunded
  ) {
    return false;
  }
  if (getStripeOrderRemainingRefundableAmount(order) <= 0) {
    return false;
  }
  return Boolean(order.paymentIntentId || order.checkoutSessionId || order.invoiceId);
}

/**
 * Returns true if the order is a paid, non-refunded one-time Stripe checkout
 * order for a Video on Demand (VOD) video or series that can be refunded from
 * the Orders UI. Excludes subscriptions and event registrations (even when
 * event registrations bundle video access).
 */
export function isRefundableVodStripeOrder(
  order: Order | null | undefined,
): order is StripeOrder {
  if (!isVodStripeOrder(order)) {
    return false;
  }
  if (order.paymentStatus !== StripePaymentStatus.Paid || Boolean(order.refundId)) {
    return false;
  }
  if (typeof order.amountTotal !== 'number' || order.amountTotal <= 0) {
    return false;
  }
  return Boolean(order.paymentIntentId || order.checkoutSessionId);
}

export type SheetsImportOrderFsDoc = Omit<SheetsImportOrder, 'lastUpdated' | 'docId'> & {
  lastUpdated: FsTimestamp;
};

export type SquarespaceOrderFsDoc = Omit<SquareSpaceOrder, 'lastUpdated' | 'docId'> & {
  lastUpdated: FsTimestamp;
};

export type StripeOrderFsDoc = Omit<StripeOrder, 'lastUpdated' | 'docId'> & {
  lastUpdated: FsTimestamp;
};

export type OrderFsDoc =
  | SheetsImportOrderFsDoc
  | SquarespaceOrderFsDoc
  | StripeOrderFsDoc;

export function initSheetsImportOrder(): SheetsImportOrder {
  return {
    docId: '',
    lastUpdated: new Date().toISOString(),
    ilcAppOrderKind: OrderKind.SheetsImport,
    orderType: '',
    referenceNumber: '',
    externalId: '',
    studentOf: '',
    paidFor: '',
    newRenew: '',
    datePaid: '',
    startDate: '',
    lastName: '',
    firstName: '',
    email: '',
    country: '',
    state: '',
    costUsd: '',
    collected: '',
    split: '',
    notes: '',
  };
}

export function initStripeOrder(): StripeOrder {
  return {
    docId: '',
    lastUpdated: new Date().toISOString(),
    ilcAppOrderKind: OrderKind.Stripe,
    stripeOrderType: StripeOrderType.Checkout,
    stripeObjectId: '',
    amountTotal: null,
    currency: null,
    created: new Date().toISOString(),
    lineItems: [],
  };
}

export function firestoreDocToOrder(doc: GenericFsDoc): Order {
  const docData = doc.data() as OrderFsDoc;
  const lastUpdated = normalizeLastUpdated(docData.lastUpdated);

  if (!docData.ilcAppOrderKind || docData.ilcAppOrderKind === OrderKind.SheetsImport) {
    return { ...initSheetsImportOrder(), ...docData, ilcAppOrderKind: OrderKind.SheetsImport, lastUpdated, docId: doc.id } as SheetsImportOrder;
  }
  return { ...docData, lastUpdated, docId: doc.id } as Order;
}

// ==================================================================
// # Member Orders Subcollection: /members/{memberDocId}/orders/{orderDocId}
// ==================================================================

export enum MemberOrderKind {
  Stripe = 'stripe',
  Squarespace = 'squarespace',
  SheetsImport = 'sheets-import',
}

export enum OrderItemCategory {
  Membership = 'membership',
  InstructorLicense = 'instructor_license',
  SchoolLicense = 'school_license',
  Grading = 'grading',
  VideoLibrary = 'video_library',
  Vod = 'vod',
  Event = 'event',
  Other = 'other',
}

export interface MemberOrderLineItem {
  productId: string | null;
  priceId: string | null;
  description: string;
  quantity: number | null;
  amountTotal: number;
  currency: string;
  category?: OrderItemCategory;
}

export enum MemberOrderType {
  Checkout = 'checkout',
  Renewal = 'renewal',
  Cancellation = 'cancellation',
  OneTime = 'one_time',
}

export enum MemberOrderPaymentStatus {
  Paid = 'paid',
  Unpaid = 'unpaid',
  NoPaymentRequired = 'no_payment_required',
  PartiallyRefunded = 'partially_refunded',
  Refunded = 'refunded',
}

export enum MemberOrderFulfillmentStatus {
  Fulfilled = 'fulfilled',
  Pending = 'pending',
  Cancelled = 'cancelled',
}

export type MemberOrder = {
  docId: string; // Same as /orders/{docId} for 1:1 mirroring
  orderDocId: string; // Global order reference ID
  memberDocId: string;
  memberId: string;

  // Source information
  orderKind: MemberOrderKind;
  orderType: MemberOrderType;
  orderNumber?: string; // Human-readable (e.g. Stripe invoice #, Squarespace order #)

  // Dates
  date: string; // YYYY-MM-DD (transaction date)
  created: string; // ISO timestamp
  lastUpdated: string; // ISO timestamp

  // Financials & Status
  amountTotal: number | null; // Cents or null for cancellations
  currency: string | null;
  paymentStatus: MemberOrderPaymentStatus | null;
  fulfillmentStatus: MemberOrderFulfillmentStatus;

  // Line items
  description: string; // Main summary description for row header
  lineItems: MemberOrderLineItem[];

  // Stripe references & Receipt Links
  subscriptionId?: string;
  stripeInvoiceId?: string;
  stripeReceiptUrl?: string; // Hosted invoice or receipt URL from Stripe
  gradingDocId?: string; // If this order purchased a grading
  gradingDocIds?: string[]; // If this order purchased one or more gradings
  eventDocId?: string; // If this order registered for an event
  videoId?: string; // If this order purchased a VOD video
  seriesId?: string; // If this order purchased a VOD series
  schoolId?: string; // If this order purchased/renewed a school license
};

export type MemberOrderFsDoc = Omit<MemberOrder, 'lastUpdated' | 'docId'> & {
  lastUpdated: FsTimestamp;
};

export function initMemberOrder(): MemberOrder {
  return {
    docId: '',
    orderDocId: '',
    memberDocId: '',
    memberId: '',
    orderKind: MemberOrderKind.Stripe,
    orderType: MemberOrderType.Checkout,
    orderNumber: '',
    date: new Date().toISOString().split('T')[0],
    created: new Date().toISOString(),
    lastUpdated: new Date().toISOString(),
    amountTotal: 0,
    currency: 'usd',
    paymentStatus: MemberOrderPaymentStatus.Paid,
    fulfillmentStatus: MemberOrderFulfillmentStatus.Fulfilled,
    description: '',
    lineItems: [],
  };
}

export function firestoreDocToMemberOrder(doc: GenericFsDoc): MemberOrder {
  const docData = doc.data() as MemberOrderFsDoc;
  const lastUpdated = normalizeLastUpdated(docData?.lastUpdated);

  return {
    ...initMemberOrder(),
    ...docData,
    lastUpdated,
    docId: doc.id,
  };
}
