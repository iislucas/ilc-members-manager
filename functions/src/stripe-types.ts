/**
 * Shared, dependency-free Stripe DTOs used by BOTH the cloud functions and the
 * Angular client. This file must not import the `stripe` package or any server
 * code — the client bundles it directly (mirroring data-model.ts). The string
 * unions below intentionally match the corresponding Stripe SDK types so the
 * server can assign Stripe values to them without casting.
 */

import {
  AttendeeRole,
  AttendanceType,
  EventRegistration,
  EventRegistrationQuestionResponse,
  EventRegistrationStatus,
  PaymentChoice,
  PricingTierType,
  QuestionAnswerInput,
  RegistrationPaymentMethod,
} from './data-model/events';

export enum StripePriceType {
  OneTime = 'one_time',
  Recurring = 'recurring',
}

export enum StripeRecurringInterval {
  Day = 'day',
  Week = 'week',
  Month = 'month',
  Year = 'year',
}

export enum StripeCheckoutStatus {
  Open = 'open',
  Complete = 'complete',
  Expired = 'expired',
}

export enum StripeCheckoutPaymentStatus {
  NoPaymentRequired = 'no_payment_required',
  Paid = 'paid',
  Unpaid = 'unpaid',
}

/** A single billing option (price) attached to a product. */
export interface StripeProductPrice {
  id: string;
  active: boolean;
  currency: string;
  /** Amount in the currency's minor unit (e.g. cents). Null for some prices. */
  unitAmount: number | null;
  /** 'one_time' for single charges, 'recurring' for subscriptions. */
  type: StripePriceType;
  /** Billing interval when `type` is 'recurring', otherwise null. */
  recurringInterval: StripeRecurringInterval | null;
  /** Number of intervals between charges (e.g. every 3 months), or null. */
  recurringIntervalCount: number | null;
  nickname: string | null;
  /** Unix timestamp (seconds) when the price was created. */
  created?: number;
}

/** A Stripe product with its associated prices. */
export interface StripeProduct {
  id: string;
  name: string;
  description: string | null;
  active: boolean;
  images: string[];
  metadata: Record<string, string>;
  /** Unix timestamps (seconds). */
  created: number;
  updated: number;
  /** The product's default price, if one is configured. */
  defaultPrice: StripeProductPrice | null;
  /** All prices attached to this product. */
  prices: StripeProductPrice[];
}

/** The mapped catalogue returned by `fetchStripeProducts`. */
export interface ListStripeProductsResult {
  products: StripeProduct[];
}

/** What triggered a refresh of the cached catalogue. */
export enum StripeCacheSource {
  Schedule = 'schedule',
  Webhook = 'webhook',
  Manual = 'manual',
  CheckoutFallback = 'checkout_fallback',
}

/**
 * The Stripe catalogue as cached at /system/stripe-products.
 *
 * The purchase pages read their price structure from here, so prices render
 * for signed-out visitors without a Stripe round trip — and no endpoint hands
 * out the catalogue on demand. Refreshed on a schedule and whenever Stripe
 * reports a product or price change.
 */
export interface CachedStripeProducts {
  products: StripeProduct[];
  /** ISO date-time of the refresh that produced this snapshot. */
  lastRefreshed: string;
  source: StripeCacheSource;
}

export interface CreateCheckoutSessionRequest {
  /** The Stripe price the buyer selected (e.g. `price_...`). */
  priceId: string;
  /** The app origin to return the buyer to, e.g. `https://app.iliqchuan.com`. */
  origin: string;
  /** Optional quantity; defaults to 1. */
  quantity?: number;
  /** Optional custom success return URL. Must match an allowed origin. */
  successUrl?: string;
  /** Optional custom cancel return URL. Must match an allowed origin. */
  cancelUrl?: string;
  /** Optional metadata to attach to the Stripe Checkout session. */
  metadata?: Record<string, string>;
  /** Whether this purchase is a gift for another person. */
  isGift?: boolean;
  /** Recipient email when buying as a gift. */
  recipientEmail?: string;
  /** Optional recipient name when buying as a gift. */
  recipientName?: string;
  /** Optional gift message for the recipient. */
  giftMessage?: string;
}

/**
 * Request to buy one or more grading levels in a single checkout. The server
 * checks the levels are the next ones this member can buy, in order, and picks
 * the prices itself from the Stripe catalogue (see `findGradingPrice`).
 */
export interface CreateGradingCheckoutSessionRequest {
  /** The member profile the gradings are for; must be managed by the caller. */
  memberDocId: string;
  /** Grading levels to buy, in progression order (any spelling; e.g. 'Student 3'). */
  levels: string[];
  /** The app origin to return the buyer to, e.g. `https://app.iliqchuan.com`. */
  origin: string;
  /**
   * When true, the member explicitly asked to pay retrospectively for one or
   * more older (already-achieved) syllabus levels rather than only buying ahead
   * from their next progression level.
   */
  allowPastLevels?: boolean;
}

export interface CreateVodCheckoutSessionRequest {
  /** Optional video document ID if purchasing a single video. */
  videoId?: string;
  /** Optional series ID if purchasing a full series collection. */
  seriesId?: string;
  /** The app origin to return the buyer to, e.g. `https://app.iliqchuan.com`. */
  origin: string;
  /** Optional custom success return URL. Must match an allowed origin. */
  successUrl?: string;
  /** Optional custom cancel return URL. Must match an allowed origin. */
  cancelUrl?: string;
  /** Whether this purchase is a gift for another person. */
  isGift?: boolean;
  /** Recipient email when buying as a gift. */
  recipientEmail?: string;
  /** Optional recipient name when buying as a gift. */
  recipientName?: string;
  /** Optional gift message for the recipient. */
  giftMessage?: string;
}

export interface CreateCheckoutSessionResult {
  /** The hosted Stripe Checkout URL to redirect the buyer to. */
  checkoutUrl: string;
  /** The created Checkout Session id (also echoed back on the success URL). */
  sessionId: string;
}

export interface GetCheckoutSessionRequest {
  sessionId: string;
}

/** A line on the completed order, mapped from a Checkout Session line item. */
export interface CheckoutLineItem {
  description: string;
  quantity: number | null;
  /** Total for this line in the currency's minor unit (e.g. cents). */
  amountTotal: number;
  currency: string;
}

/** A trimmed, typed view of a Checkout Session for the confirmation page. */
export interface CheckoutSessionSummary {
  id: string;
  status: StripeCheckoutStatus | null;
  paymentStatus: StripeCheckoutPaymentStatus;
  customerEmail: string | null;
  /** Grand total in the currency's minor unit, or null if not yet known. */
  amountTotal: number | null;
  currency: string | null;
  lineItems: CheckoutLineItem[];
  metadata?: Record<string, string>;
}

export interface CancelSubscriptionRenewalRequest {
  subscriptionId: string;
}

export interface CancelSubscriptionRenewalResult {
  success: boolean;
  periodEnd: string; // YYYY-MM-DD
}

export interface ResumeSubscriptionRenewalRequest {
  subscriptionId: string;
}

export interface ResumeSubscriptionRenewalResult {
  success: boolean;
  nextAutoRenewDate: string; // YYYY-MM-DD
}

export interface CreateCustomerPortalSessionRequest {
  returnUrl: string;
}

export interface CreateCustomerPortalSessionResult {
  url: string;
}

export interface UpdateSubscriptionRenewalDateRequest {
  subscriptionId: string;
  renewalDate: string; // YYYY-MM-DD
}

export interface UpdateSubscriptionRenewalDateResult {
  success: boolean;
  nextAutoRenewDate: string; // YYYY-MM-DD
}

export interface CreateSubscriptionPaymentMethodSessionRequest {
  subscriptionId: string;
  returnUrl: string;
}

export interface CreateSubscriptionPaymentMethodSessionResult {
  url: string;
  sessionId: string;
}

export interface RemoveSubscriptionPaymentMethodRequest {
  subscriptionId: string;
}

export interface RemoveSubscriptionPaymentMethodResult {
  success: boolean;
  detachedPaymentMethod: boolean;
}

export interface ManagedSchoolBillingInfo {
  schoolDocId: string;
  schoolId: string;
  payerMemberDocId: string;
  payerMemberId: string;
  payerName: string;
  isAutoRenewing: boolean;
  nextAutoRenewDate: string; // YYYY-MM-DD or ''
  amount: number | null; // in currency minor units (cents), or null if unknown
  currency: string | null; // e.g. 'usd'
  interval?: 'month' | 'year';
  lastPaymentDate: string; // YYYY-MM-DD or ''
}

export interface GetManagedSchoolsBillingResult {
  schools: Record<string, ManagedSchoolBillingInfo>;
}

export interface CreateProductCheckoutSessionRequest {
  productId: string;
  optionId?: string;
  selectedSuboptions?: string[];
  selectedAddOnIds?: string[];
  paymentChoice?: PaymentChoice;
  questionAnswers?: QuestionAnswerInput[];
  role?: AttendeeRole;
  attendance?: AttendanceType;
  includeVideo?: boolean;
  origin: string;
  isUpgrade?: boolean;
  existingRegistrationDocId?: string;
  attendeeDetails: {
    name: string;
    email: string;
    phone?: string;
    notes?: string;
  };
}

export interface UpdateProductRegistrationRequest {
  productId: string;
  existingRegistrationDocId: string;
  optionId?: string;
  selectedSuboptions?: string[];
  selectedAddOnIds?: string[];
  paymentChoice?: PaymentChoice;
  questionAnswers?: QuestionAnswerInput[];
  role?: AttendeeRole;
  attendance?: AttendanceType;
  includeVideo?: boolean;
  attendeeDetails: {
    name: string;
    email: string;
    phone?: string;
    notes?: string;
  };
}

export interface UpdateProductRegistrationResult {
  success: boolean;
  registrationDocId: string;
}

export interface RegisterEventInPersonRequest {
  productId: string;
  optionId?: string;
  selectedSuboptions?: string[];
  selectedAddOnIds?: string[];
  paymentChoice?: PaymentChoice;
  questionAnswers?: QuestionAnswerInput[];
  role?: AttendeeRole;
  attendance?: AttendanceType;
  includeVideo?: boolean;
  attendeeDetails: {
    name: string;
    email: string;
    phone?: string;
    notes?: string;
  };
}

export interface RegisterEventInPersonResult {
  success: boolean;
  registrationDocId: string;
}

export interface MarkEventRegistrationPaidRequest {
  eventId: string;
  registrationId: string;
}

export interface MarkEventRegistrationPaidResult {
  success: boolean;
  paidInFullOffline?: boolean;
  selectedAddOnIds?: string[];
  selectedAddOnLabels?: string[];
  autoGrantedAddOnIds?: string[];
  hasVideoAccess?: boolean;
}

export interface UnmarkEventRegistrationPaidRequest {
  eventId: string;
  registrationId: string;
}

export interface UnmarkEventRegistrationPaidResult {
  success: boolean;
  paidInFullOffline?: boolean;
  selectedAddOnIds?: string[];
  selectedAddOnLabels?: string[];
  autoGrantedAddOnIds?: string[];
  hasVideoAccess?: boolean;
}

export interface AdminUpdateEventRegistrationFields {
  name: string;
  email: string;
  phone: string;
  notes: string;
  memberDocId: string;
  memberId: string;
  studentLevel: string;
  applicationLevel: string;
  role: AttendeeRole;
  attendance: AttendanceType;
  optionId: string;
  optionLabel: string;
  selectedSuboptions: string[];
  selectedAddOnIds: string[];
  selectedAddOnLabels: string[];
  autoGrantedAddOnIds: string[];
  hasVideoAccess: boolean;
  capacityUsage: Record<string, number>;
  status: EventRegistrationStatus;
  paymentMethod: RegistrationPaymentMethod;
  paymentChoice: PaymentChoice;
  pricingTierType: PricingTierType;
  totalPriceCents: number;
  depositPaidCents: number;
  amountPaidCents: number;
  amountDueCents: number;
  currency: string;
  paidInFullOffline: boolean;
  paidAt: string;
  questionResponses: EventRegistrationQuestionResponse[];
}

export interface AdminUpdateEventRegistrationRequest {
  eventId: string;
  registrationId: string;
  updates: AdminUpdateEventRegistrationFields;
}

export interface AdminUpdateEventRegistrationResult {
  success: boolean;
  registration: EventRegistration;
}

export type StripeRefundReason =
  | 'requested_by_customer'
  | 'duplicate'
  | 'fraudulent';

export interface RefundVodOrderRequest {
  orderDocId: string;
  reason?: StripeRefundReason;
  note?: string;
  /** Defaults to false: only revokes VideoGrants created by this order when explicitly requested. */
  revokeAccess?: boolean;
}

export interface RefundVodOrderResult {
  success: boolean;
  orderDocId: string;
  refundId: string;
  refundedAmount: number;
  currency: string;
  refundedAt: string;
  revokedVideoGrantIds: string[];
  alreadyRefundedInStripe: boolean;
}

export interface RefundOrderLineItemInput {
  lineItemIndex: number;
  /** Amount to refund for this line item in minor currency units (e.g. cents). */
  amount: number;
}

export interface RefundStripeOrderRequest {
  orderDocId: string;
  /** Optional explicit total amount in minor units (cents). If omitted, derived from items or remaining balance. */
  amount?: number;
  /** Optional itemized breakdown of line items being refunded (for partial/per-item refunds). */
  items?: RefundOrderLineItemInput[];
  reason?: StripeRefundReason;
  note?: string;
  /** Defaults to false: only revokes VideoGrants linked to this order when explicitly requested. */
  revokeVideoAccess?: boolean;
  /** Optional client-generated idempotency token so retries of one refund are safe while allowing sequential partial refunds. */
  idempotencyToken?: string;
}

export interface RefundStripeOrderResult {
  success: boolean;
  orderDocId: string;
  refundId: string;
  /** Amount refunded in this transaction (minor units). */
  refundedAmount: number;
  /** Cumulative amount refunded across all refunds on this order (minor units). */
  totalRefundedAmount: number;
  remainingRefundableAmount: number;
  isFullyRefunded: boolean;
  currency: string;
  refundedAt: string;
  issuedByEmail: string;
  issuedByUid?: string;
  issuedByName?: string;
  items: Array<{
    lineItemIndex: number;
    description: string;
    quantity?: number | null;
    amount: number;
    originalAmount?: number;
    priceId?: string | null;
    productId?: string | null;
  }>;
  revokedVideoGrantIds: string[];
  alreadyRefundedInStripe: boolean;
}
