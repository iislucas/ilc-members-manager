/**
 * Stripe Checkout & Registration callables for Class, Workshop, and Event products.
 *
 * Evaluates compositional EventPricingRules via evaluateEventPricingQuote on the server,
 * enforces per-option eligibility (Anyone / Members / Instructors) from verified auth + ACL,
 * enforces named EventCapacity limits (pre-checked on checkout and transactionally enforced
 * on registerEventInPerson / updateProductRegistration), and supports Full, Deposit + Door,
 * and Pay-at-Door settlement modes.
 */

import Stripe from 'stripe';
import { onCall, HttpsError, CallableRequest } from 'firebase-functions/v2/https';
import * as logger from 'firebase-functions/logger';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import {
  allowedOrigins,
  getAttendeeRoleForStatus,
  getMemberByEmail,
  MemberStatusContext,
  PUBLIC_MEMBER_STATUS_CONTEXT,
  toMemberStatusContext,
  verifiedAuthEmail,
} from './common';
import { environment } from './environment/environment';
import { getStripeClient, stripeSecretKey } from './stripe-common';
import {
  CreateProductCheckoutSessionRequest,
  CreateCheckoutSessionResult,
  UpdateProductRegistrationRequest,
  UpdateProductRegistrationResult,
  RegisterEventInPersonRequest,
  RegisterEventInPersonResult,
  MarkEventRegistrationPaidRequest,
  MarkEventRegistrationPaidResult,
  UnmarkEventRegistrationPaidRequest,
  UnmarkEventRegistrationPaidResult,
  AdminUpdateEventRegistrationFields,
  AdminUpdateEventRegistrationRequest,
  AdminUpdateEventRegistrationResult,
} from './stripe-types';
import {
  AttendeeRole,
  AttendanceType,
  computeAutoGrantedPaidInFullAddOns,
  computeEffectiveCapacityUsage,
  encodeQuestionResponsesToMetadata,
  evaluateEventPricingQuote,
  evaluateRegistrationUpgradeSettlement,
  EventAddOnKind,
  EventCapacity,
  EventPricingQuote,
  EventPricingRules,
  EventRegistration,
  EventRegistrationQuestionResponse,
  EventRegistrationStatus,
  firestoreDocToEventRegistration,
  firestoreDocToIlcEvent,
  firestoreDocToProduct,
  formatRegistrationPackageSummary,
  IlcEvent,
  initEventRegistration,
  isEventPast,
  isRegistrationPaidInFull,
  mergeImmutableQuestionResponses,
  mergeRetainedAddOnsForUpgrade,
  normalizeCapacityMap,
  PaymentChoice,
  PricingTierType,
  PricingValidationErrorCode,
  Product,
  RegistrationPaymentMethod,
  RegistrationQuestionKind,
  resolveOwnedRegistrationAddOnIds,
  validateAndBuildQuestionResponses,
} from './data-model/events';
import { FirestoreCollection, FirestoreSubcollection } from './data-model/collections';
import { firestoreDocToMember, Member } from './data-model/members';
import { ACL } from './data-model/system';
import { normalizeEmail, normalizeEmails } from './data-model/email';
import { NotificationKind } from './data-model/notifications';
import { VideoGrant, VideoGrantKind } from './data-model/vod';
import { createMemberNotification } from './notifications';
import { sendTransactionalEmail, TransactionalEmailKey } from './email-dispatcher';
import { orderDisplayNumber } from './data-model/gradings';
import { resolveEventVideoGrantTargets } from './proposed-events';

function requireAllowedOrigin(origin: unknown): string {
  if (typeof origin !== 'string' || !allowedOrigins.includes(origin)) {
    throw new HttpsError('invalid-argument', 'A recognised app origin is required.');
  }
  return origin;
}

export function isRegistrationPendingInPerson(reg: EventRegistration): boolean {
  return (
    reg.status === EventRegistrationStatus.PendingInPerson ||
    (reg.paymentMethod === RegistrationPaymentMethod.InPerson &&
      reg.status !== EventRegistrationStatus.Paid &&
      reg.status !== EventRegistrationStatus.DepositPaid)
  );
}

export function resolveEffectiveRulesAndCapacities(
  product: Product,
  event: IlcEvent | null,
): {
  rules: EventPricingRules;
  capacityCounts: Record<string, number>;
} {
  const rules: EventPricingRules =
    product.pricingRules.capacities.length === 0 && event && event.capacities.length > 0
      ? {
          ...product.pricingRules,
          capacities: event.capacities,
        }
      : product.pricingRules;

  let capacityCounts: Record<string, number> = {};
  if (event && Object.keys(event.capacityCounts).length > 0) {
    capacityCounts = normalizeCapacityMap(event.capacityCounts);
  } else if (Object.keys(product.capacityCounts).length > 0) {
    capacityCounts = normalizeCapacityMap(product.capacityCounts);
  } else if (rules.capacities.length === 1) {
    const fallbackCount =
      (event?.inPersonRegistrationsCount ?? 0) || product.inPersonRegistrationsCount || 0;
    if (fallbackCount > 0) {
      capacityCounts = { [rules.capacities[0].id]: fallbackCount };
    }
  }

  return { rules, capacityCounts };
}

export { formatRegistrationPackageSummary };

export function resolveRequestRuleSelection(
  rules: EventPricingRules,
  data: {
    optionId?: string;
    selectedSuboptions?: string[];
    selectedAddOnIds?: string[];
    attendance?: AttendanceType;
    includeVideo?: boolean;
  },
  existingReg: EventRegistration | null,
  availableAddOnIds?: ReadonlySet<string>,
): {
  selectedOptionId: string;
  selectedSuboptions: string[];
  selectedAddOnIds: string[];
} {
  let selectedOptionId = (data.optionId || '').trim();
  if (!selectedOptionId && data.attendance) {
    const byAtt = rules.registrationOptions.find((o) => o.attendanceType === data.attendance);
    if (byAtt) {
      selectedOptionId = byAtt.id;
    }
  }
  if (!selectedOptionId && existingReg) {
    if (
      existingReg.optionId &&
      rules.registrationOptions.some((o) => o.id === existingReg.optionId)
    ) {
      selectedOptionId = existingReg.optionId;
    } else {
      const byRegAtt = rules.registrationOptions.find(
        (o) => o.attendanceType === existingReg.attendance,
      );
      if (byRegAtt) {
        selectedOptionId = byRegAtt.id;
      }
    }
  }
  if (!selectedOptionId) {
    selectedOptionId = rules.registrationOptions[0]?.id || '';
  }

  const ownedIds = resolveOwnedRegistrationAddOnIds(existingReg, rules);
  const addOnSet = new Set<string>();
  for (const rawId of data.selectedAddOnIds ?? []) {
    const id = rawId.trim();
    if (!id) continue;
    // If an already-owned add-on's timing window has passed, mergeRetainedAddOnsForUpgrade
    // preserves it without failing quote validation.
    if (ownedIds.has(id) && availableAddOnIds && !availableAddOnIds.has(id)) {
      continue;
    }
    addOnSet.add(id);
  }

  // Legacy callers passing includeVideo: true without selectedAddOnIds
  if (data.selectedAddOnIds === undefined && data.includeVideo) {
    const recAddOn = rules.addOns.find(
      (a) =>
        a.spec.kind === EventAddOnKind.EventRecording &&
        (!availableAddOnIds || availableAddOnIds.has(a.id)),
    );
    if (recAddOn) {
      addOnSet.add(recAddOn.id);
    }
  }

  // Paid / deposit-paid upgrades retain previously purchased add-ons that are currently eligible
  for (const id of ownedIds) {
    if (!availableAddOnIds || availableAddOnIds.has(id)) {
      addOnSet.add(id);
    }
  }

  const selectedSuboptions = Array.isArray(data.selectedSuboptions)
    ? data.selectedSuboptions
    : existingReg && existingReg.optionId === selectedOptionId
      ? existingReg.selectedSuboptions
      : [];

  return {
    selectedOptionId,
    selectedSuboptions,
    selectedAddOnIds: Array.from(addOnSet),
  };
}

export function computePriorPaidCreditCents(
  existingReg: EventRegistration | null,
  rules: EventPricingRules,
  memberContext: MemberStatusContext,
  isAdmin: boolean,
  eventStartDate: string,
): number {
  if (!existingReg || isRegistrationPendingInPerson(existingReg)) {
    return 0;
  }
  const paidCents = Math.max(0, existingReg.amountPaidCents);
  if (existingReg.status !== EventRegistrationStatus.Paid) {
    return paidCents;
  }

  const priorOptId =
    existingReg.optionId && rules.registrationOptions.some((o) => o.id === existingReg.optionId)
      ? existingReg.optionId
      : rules.registrationOptions.find((o) => o.attendanceType === existingReg.attendance)?.id;
  if (!priorOptId) {
    return paidCents;
  }

  const prelimPrior = evaluateEventPricingQuote({
    rules,
    memberContext,
    isAdmin,
    eventStartDate,
    selectedOptionId: priorOptId,
    isExistingRegistrationPaidInFull: true,
  });
  const availPriorAddOnIds = new Set(prelimPrior.availableAddOns.map((a) => a.addOn.id));
  const ownedIds = resolveOwnedRegistrationAddOnIds(existingReg, rules);
  const activeOwnedIds = Array.from(ownedIds).filter((id) => availPriorAddOnIds.has(id));

  let unavailableOwnedCents = 0;
  for (const id of ownedIds) {
    if (!availPriorAddOnIds.has(id)) {
      const addOn = rules.addOns.find((a) => a.id === id);
      if (addOn) unavailableOwnedCents += Math.max(0, addOn.priceCents);
    }
  }

  const priorQuote = evaluateEventPricingQuote({
    rules,
    memberContext,
    isAdmin,
    eventStartDate,
    selectedOptionId: priorOptId,
    selectedAddOnIds: activeOwnedIds,
    isExistingRegistrationPaidInFull: true,
  });

  return Math.max(
    paidCents,
    existingReg.totalPriceCents,
    priorQuote.totalPriceCents + unavailableOwnedCents,
  );
}

export function assertValidQuoteOrThrow(quote: EventPricingQuote): void {
  if (quote.isValid && quote.selectedOption) {
    return;
  }
  const permissionError = quote.validationErrors.find(
    (e) =>
      e.code === PricingValidationErrorCode.MembershipRequired ||
      e.code === PricingValidationErrorCode.InstructorRequired,
  );
  if (permissionError) {
    throw new HttpsError('permission-denied', permissionError.message);
  }
  const firstMsg =
    quote.validationErrors[0]?.message ||
    'The selected registration option is currently unavailable.';
  throw new HttpsError('failed-precondition', firstMsg);
}

export function computeCapacityUpdateOrThrow(
  capacities: EventCapacity[],
  currentCounts: Record<string, number>,
  previousHeldUsage: Record<string, number>,
  nextUsage: Record<string, number>,
): Record<string, number> {
  const updatedCounts: Record<string, number> = { ...normalizeCapacityMap(currentCounts) };
  const prevNorm = normalizeCapacityMap(previousHeldUsage);
  const nextNorm = normalizeCapacityMap(nextUsage);

  for (const cap of capacities) {
    const used = updatedCounts[cap.id] || 0;
    const prevHeld = prevNorm[cap.id] || 0;
    const nextHeld = nextNorm[cap.id] || 0;
    const baseWithoutSelf = Math.max(0, used - prevHeld);
    const projected = baseWithoutSelf + nextHeld;

    if (nextHeld > prevHeld && projected > cap.limit) {
      throw new HttpsError(
        'failed-precondition',
        `"${cap.label}" has reached capacity (${used}/${cap.limit}).`,
      );
    }
    if (projected > 0) {
      updatedCounts[cap.id] = projected;
    } else {
      delete updatedCounts[cap.id];
    }
  }

  return updatedCounts;
}

export interface BuildMarkedPaidOptions {
  nowIso?: string;
  rules?: EventPricingRules | null;
  memberContext?: MemberStatusContext | null;
  eventStartDate?: string;
}

export interface BuildMarkedPaidResult {
  updates: Partial<EventRegistration>;
  newlyGrantedAddOnIds: string[];
}

export function buildMarkedPaidRegistrationUpdates(
  reg: EventRegistration,
  options: BuildMarkedPaidOptions = {},
): BuildMarkedPaidResult {
  if (
    reg.status === EventRegistrationStatus.Cancelled ||
    reg.status === EventRegistrationStatus.Refunded
  ) {
    throw new HttpsError(
      'failed-precondition',
      'Cannot mark a cancelled or refunded registration as paid.',
    );
  }

  const nowIso = options.nowIso || new Date().toISOString();
  const totalPaid =
    reg.amountDueCents > 0
      ? reg.amountPaidCents + reg.amountDueCents
      : Math.max(reg.amountPaidCents, reg.totalPriceCents);

  const effectiveDepositPaidCents =
    reg.depositPaidCents > 0
      ? reg.depositPaidCents
      : reg.status === EventRegistrationStatus.DepositPaid &&
          reg.amountPaidCents > 0 &&
          reg.amountDueCents > 0
        ? reg.amountPaidCents
        : 0;

  const effectiveTotalPriceCents =
    reg.totalPriceCents > 0 ? reg.totalPriceCents : totalPaid;

  let selectedAddOnIds = [...reg.selectedAddOnIds];
  let selectedAddOnLabels = [...reg.selectedAddOnLabels];
  let autoGrantedAddOnIds = [...reg.autoGrantedAddOnIds];
  let hasVideoAccess = reg.hasVideoAccess;
  let newlyGrantedAddOnIds: string[] = [];

  if (options.rules) {
    const autoGranted = computeAutoGrantedPaidInFullAddOns({
      registration: reg,
      rules: options.rules,
      memberContext: options.memberContext,
      eventStartDate: options.eventStartDate,
      nowAoEDate: nowIso,
    });
    newlyGrantedAddOnIds = autoGranted.newlyGrantedAddOnIds;
    if (newlyGrantedAddOnIds.length > 0) {
      selectedAddOnIds = autoGranted.selectedAddOnIds;
      selectedAddOnLabels = autoGranted.selectedAddOnLabels;
      autoGrantedAddOnIds = Array.from(
        new Set([...autoGrantedAddOnIds, ...newlyGrantedAddOnIds]),
      );
      hasVideoAccess = autoGranted.hasVideoAccess;
    }
  }

  const updates: Partial<EventRegistration> = {
    status: EventRegistrationStatus.Paid,
    paidInFullOffline: true,
    amountPaidCents: totalPaid,
    amountDueCents: 0,
    depositPaidCents: effectiveDepositPaidCents,
    totalPriceCents: effectiveTotalPriceCents,
    selectedAddOnIds,
    selectedAddOnLabels,
    autoGrantedAddOnIds,
    hasVideoAccess,
    paidAt: nowIso,
    lastUpdated: nowIso,
  };

  return { updates, newlyGrantedAddOnIds };
}

export function buildUnmarkedRegistrationUpdates(
  reg: EventRegistration,
  nowIso: string = new Date().toISOString(),
  rules: EventPricingRules | null = null,
): Partial<EventRegistration> {
  const autoGrantedSet = new Set(reg.autoGrantedAddOnIds.map((id) => id.trim()).filter(Boolean));
  let selectedAddOnIds = [...reg.selectedAddOnIds];
  let selectedAddOnLabels = [...reg.selectedAddOnLabels];
  let hasVideoAccess = reg.hasVideoAccess;

  if (autoGrantedSet.size > 0) {
    const filteredIds: string[] = [];
    const filteredLabels: string[] = [];
    reg.selectedAddOnIds.forEach((id, idx) => {
      if (!autoGrantedSet.has(id)) {
        filteredIds.push(id);
        if (reg.selectedAddOnLabels[idx] !== undefined) {
          filteredLabels.push(reg.selectedAddOnLabels[idx]);
        }
      }
    });
    selectedAddOnIds = filteredIds;
    selectedAddOnLabels = filteredLabels;

    const remainingHasRecording = rules
      ? selectedAddOnIds.some((id) => {
          const addOn = rules.addOns.find((a) => a.id === id);
          return addOn?.spec.kind === EventAddOnKind.EventRecording;
        })
      : false;
    hasVideoAccess = reg.attendance === AttendanceType.VideoOnly || remainingHasRecording;
  }

  const addOnRevertFields: Partial<EventRegistration> = {
    paidInFullOffline: false,
    autoGrantedAddOnIds: [],
    ...(autoGrantedSet.size > 0
      ? { selectedAddOnIds, selectedAddOnLabels, hasVideoAccess }
      : {}),
  };

  if (reg.depositPaidCents > 0 && reg.totalPriceCents > reg.depositPaidCents) {
    return {
      status: EventRegistrationStatus.DepositPaid,
      amountPaidCents: reg.depositPaidCents,
      amountDueCents: reg.totalPriceCents - reg.depositPaidCents,
      paidAt: '',
      lastUpdated: nowIso,
      ...addOnRevertFields,
    };
  }
  if (reg.paymentMethod !== RegistrationPaymentMethod.InPerson && !reg.paidInFullOffline) {
    throw new HttpsError(
      'failed-precondition',
      'Only in-person door payments, deposit door balances, or offline-marked payments can be unmarked.',
    );
  }
  const amountDueToRestore =
    reg.totalPriceCents || reg.amountPaidCents || reg.amountDueCents || 0;
  return {
    status: EventRegistrationStatus.PendingInPerson,
    amountDueCents: amountDueToRestore,
    amountPaidCents: 0,
    paidAt: '',
    lastUpdated: nowIso,
    ...addOnRevertFields,
  };
}

interface ResolvedCallerIdentity {
  authEmail: string;
  isAdmin: boolean;
  member: Member | undefined;
  memberContext: MemberStatusContext;
  verifiedRole: AttendeeRole;
}

async function resolveVerifiedCallerIdentity(
  request: CallableRequest<unknown>,
  db: admin.firestore.Firestore,
): Promise<ResolvedCallerIdentity> {
  const authEmail = verifiedAuthEmail(request);
  if (!authEmail) {
    return {
      authEmail: '',
      isAdmin: false,
      member: undefined,
      memberContext: PUBLIC_MEMBER_STATUS_CONTEXT,
      verifiedRole: AttendeeRole.NonMember,
    };
  }

  let isAdmin = false;
  try {
    const aclSnap = await db.collection(FirestoreCollection.Acl).doc(authEmail).get();
    const acl = aclSnap.data() as ACL | undefined;
    isAdmin = acl?.isAdmin === true;
  } catch {
    // Non-ACL user
  }

  let member: Member | undefined;
  try {
    member = await getMemberByEmail(authEmail, db);
  } catch {
    // Authenticated account without linked member profile
  }

  const memberContext = toMemberStatusContext({
    member: member ?? null,
    isAdmin,
  });

  return {
    authEmail,
    isAdmin,
    member,
    memberContext,
    verifiedRole: getAttendeeRoleForStatus(memberContext),
  };
}

function isCallerEventOrganizer(
  event: IlcEvent | null,
  callerEmail: string,
  callerMemberDocId: string,
): boolean {
  if (!event || !callerEmail) return false;
  if (
    callerMemberDocId &&
    (event.ownerDocId === callerMemberDocId ||
      event.managerDocIds.includes(callerMemberDocId))
  ) {
    return true;
  }
  const ownerEmails = normalizeEmails(event.ownerEmails);
  const managerEmails = normalizeEmails(event.managerEmails);
  return ownerEmails.includes(callerEmail) || managerEmails.includes(callerEmail);
}

async function provisionAddOnCatalogGrants(
  db: admin.firestore.Firestore,
  rules: EventPricingRules,
  selectedAddOnIds: string[],
  memberDocId: string,
  email: string,
  orderOrRegDocId: string,
): Promise<void> {
  if (!memberDocId && !email) return;
  const targetCatalogIds: string[] = [];
  for (const addOnId of selectedAddOnIds) {
    const addOn = rules.addOns.find((a) => a.id === addOnId);
    if (!addOn) continue;
    if (addOn.spec.kind === EventAddOnKind.CatalogVideo && addOn.spec.videoId) {
      targetCatalogIds.push(addOn.spec.videoId);
    } else if (addOn.spec.kind === EventAddOnKind.CatalogSeries && addOn.spec.seriesId) {
      targetCatalogIds.push(addOn.spec.seriesId);
    }
  }

  for (const catalogId of targetCatalogIds) {
    const { targetDocIds } = await resolveEventVideoGrantTargets(db, catalogId);
    for (const targetId of targetDocIds) {
      const grant: VideoGrant = {
        docId: targetId,
        videoId: targetId,
        memberDocId: memberDocId || '',
        memberEmail: email,
        grantKind: VideoGrantKind.StripePurchase,
        orderDocId: orderOrRegDocId,
        stripeSessionId: '',
        amountPaidCents: 0,
        grantedAt: new Date().toISOString(),
      };
      if (memberDocId) {
        await db
          .collection(FirestoreCollection.Members)
          .doc(memberDocId)
          .collection(FirestoreSubcollection.VideoGrants)
          .doc(targetId)
          .set(grant, { merge: true });
        await db
          .collection(FirestoreCollection.VideoGrants)
          .doc(`${memberDocId}_${targetId}`)
          .set(grant, { merge: true });
      } else if (email) {
        const cleanEmail = email.replace(/[^a-zA-Z0-9@._-]/g, '_');
        await db
          .collection(FirestoreCollection.VideoGrants)
          .doc(`${cleanEmail}_${targetId}`)
          .set(grant, { merge: true });
      }
    }
  }
}

export const createProductCheckoutSession = onCall<
  CreateProductCheckoutSessionRequest,
  Promise<CreateCheckoutSessionResult>
>({ cors: allowedOrigins, secrets: [stripeSecretKey] }, async (request) => {
  const data = request.data;
  if (!data || !data.productId) {
    throw new HttpsError('invalid-argument', 'productId is required.');
  }

  const origin = requireAllowedOrigin(data.origin);
  const db = admin.firestore();

  // 1. Load Product & Linked Event
  const productSnap = await db.collection(FirestoreCollection.Products).doc(data.productId).get();
  if (!productSnap.exists) {
    throw new HttpsError('not-found', 'Product not found.');
  }
  const product: Product = firestoreDocToProduct(productSnap);

  let linkedEvent: IlcEvent | null = null;
  if (product.eventDocId) {
    const eventSnap = await db.collection(FirestoreCollection.Events).doc(product.eventDocId).get();
    if (eventSnap.exists) {
      linkedEvent = firestoreDocToIlcEvent(eventSnap);
    }
  }

  // 2. Resolve Verified Caller Identity
  const caller = await resolveVerifiedCallerIdentity(request, db);
  const emailToLookup =
    caller.authEmail || normalizeEmail(data.attendeeDetails?.email) || '';

  // 3. Upgrade Verification or Duplicate Registration Prevention
  let isUpgradeActive = false;
  let isPayingUnpaidInPerson = false;
  let existingReg: EventRegistration | null = null;
  let targetMember = caller.member;
  let targetMemberContext = caller.memberContext;

  if (product.eventDocId) {
    if (data.isUpgrade && data.existingRegistrationDocId) {
      if (!caller.authEmail) {
        throw new HttpsError(
          'unauthenticated',
          'You must be authenticated with a verified email to upgrade an existing registration.',
        );
      }
      const regSnap = await db
        .collection(FirestoreCollection.Events)
        .doc(product.eventDocId)
        .collection(FirestoreSubcollection.Registrations)
        .doc(data.existingRegistrationDocId)
        .get();
      if (!regSnap.exists) {
        throw new HttpsError('not-found', 'Existing registration not found for upgrade.');
      }

      existingReg = firestoreDocToEventRegistration(regSnap);
      const regEmail = normalizeEmail(existingReg.email);
      const callerMemberDocId = caller.member?.docId || '';
      const isEventManager = isCallerEventOrganizer(
        linkedEvent,
        caller.authEmail,
        callerMemberDocId,
      );

      const isAuthorized =
        caller.authEmail === regEmail ||
        Boolean(
          callerMemberDocId &&
            existingReg.memberDocId &&
            callerMemberDocId === existingReg.memberDocId,
        ) ||
        caller.isAdmin ||
        isEventManager;

      if (!isAuthorized) {
        throw new HttpsError(
          'permission-denied',
          'You are not authorized to upgrade this registration.',
        );
      }

      // If an admin/manager is upgrading another attendee's registration, evaluate pricing for that attendee
      if (existingReg.memberDocId && existingReg.memberDocId !== callerMemberDocId) {
        const attendeeSnap = await db
          .collection(FirestoreCollection.Members)
          .doc(existingReg.memberDocId)
          .get();
        if (attendeeSnap.exists) {
          targetMember = firestoreDocToMember(attendeeSnap);
          targetMemberContext = toMemberStatusContext({
            member: targetMember,
            isAdmin: false,
          });
        }
      }

      isPayingUnpaidInPerson = isRegistrationPendingInPerson(existingReg);
      isUpgradeActive = true;
    } else {
      const regsRef = db
        .collection(FirestoreCollection.Events)
        .doc(product.eventDocId)
        .collection(FirestoreSubcollection.Registrations);
      let existingSnap: FirebaseFirestore.QuerySnapshot | null = null;
      if (caller.member?.docId) {
        existingSnap = await regsRef.where('memberDocId', '==', caller.member.docId).limit(1).get();
      }
      if ((!existingSnap || existingSnap.empty) && emailToLookup) {
        existingSnap = await regsRef.where('email', '==', emailToLookup).limit(1).get();
      }
      if (existingSnap && !existingSnap.empty) {
        const activeDup = existingSnap.docs.some((d) => {
          const r = firestoreDocToEventRegistration(d);
          return (
            r.status !== EventRegistrationStatus.Cancelled &&
            r.status !== EventRegistrationStatus.Refunded
          );
        });
        if (activeDup) {
          throw new HttpsError(
            'already-exists',
            'You already have an active registration for this event. Please select an upgrade option instead.',
          );
        }
      }
    }
  }

  // 4. Evaluate Compositional Pricing Rules & Live Capacities
  const { rules, capacityCounts } = resolveEffectiveRulesAndCapacities(product, linkedEvent);
  const existingCapacityUsage = existingReg
    ? computeEffectiveCapacityUsage(existingReg, rules.capacities)
    : {};
  const eventPast = linkedEvent ? isEventPast(linkedEvent) : false;
  const requestedPaymentChoice =
    data.paymentChoice === PaymentChoice.Deposit ? PaymentChoice.Deposit : PaymentChoice.Full;
  const existingPaidInFull = isRegistrationPaidInFull(existingReg);
  const prelimSelection = resolveRequestRuleSelection(rules, data, existingReg);
  const prelimQuote = evaluateEventPricingQuote({
    rules,
    memberContext: targetMemberContext,
    isAdmin: caller.isAdmin,
    isEventPast: eventPast,
    eventStartDate: linkedEvent?.start || '',
    selectedOptionId: prelimSelection.selectedOptionId,
    paymentChoice: requestedPaymentChoice,
    isExistingRegistrationPaidInFull: existingPaidInFull,
  });
  const availAddOnIdSet = new Set(prelimQuote.availableAddOns.map((a) => a.addOn.id));
  const selection = resolveRequestRuleSelection(rules, data, existingReg, availAddOnIdSet);

  const quote = evaluateEventPricingQuote({
    rules,
    memberContext: targetMemberContext,
    isAdmin: caller.isAdmin,
    isEventPast: eventPast,
    capacityCounts,
    existingCapacityUsage,
    eventStartDate: linkedEvent?.start || '',
    selectedOptionId: selection.selectedOptionId,
    selectedSuboptions: selection.selectedSuboptions,
    selectedAddOnIds: selection.selectedAddOnIds,
    paymentChoice: requestedPaymentChoice,
    isExistingRegistrationPaidInFull: existingPaidInFull,
  });

  assertValidQuoteOrThrow(quote);
  const questionValidation = validateAndBuildQuestionResponses({
    applicableQuestions: quote.applicableQuestions,
    submittedAnswers: data.questionAnswers ?? [],
    existingResponses: existingReg?.questionResponses ?? [],
  });
  if (questionValidation.errors.length > 0) {
    throw new HttpsError('invalid-argument', questionValidation.errors[0].message);
  }
  const selectedOpt = quote.selectedOption!;
  const effectiveChoice = quote.effectivePaymentChoice;
  if (!effectiveChoice || effectiveChoice === PaymentChoice.PayAtDoor) {
    throw new HttpsError(
      'failed-precondition',
      'Online payment is not enabled for this selection. Use in-person registration instead.',
    );
  }

  const settlement = evaluateRegistrationUpgradeSettlement({
    existingReg,
    quote,
    rules,
    memberContext: targetMemberContext,
    isAdmin: caller.isAdmin,
    eventStartDate: linkedEvent?.start || '',
  });

  if (settlement.isDowngrade) {
    throw new HttpsError('failed-precondition', settlement.downgradeMessage);
  }

  const creditAppliedCents = settlement.creditAppliedCents;
  const priceToChargeInCents = settlement.onlineDueNowCents;
  const remainingDoorBalanceCents = settlement.doorBalanceDueCents;

  if (priceToChargeInCents <= 0) {
    throw new HttpsError(
      'failed-precondition',
      'No additional online payment is required for this selection. Use updateProductRegistration instead.',
    );
  }

  if (priceToChargeInCents < 50) {
    throw new HttpsError(
      'invalid-argument',
      'Amount is below minimum chargeable threshold ($0.50).',
    );
  }

  const stripe = getStripeClient();

  // 5. Ensure Stripe customer is created / linked
  let customerId: string | undefined;
  const memberDocId = targetMember?.docId || existingReg?.memberDocId || '';
  const memberId = targetMember?.memberId || existingReg?.memberId || '';

  if (targetMember && caller.authEmail && targetMember.docId === caller.member?.docId) {
    try {
      if (targetMember.stripeCustomerId) {
        customerId = targetMember.stripeCustomerId;
      } else {
        const existing = await stripe.customers.list({
          email: caller.authEmail,
          limit: 1,
        });
        if (existing.data.length > 0) {
          customerId = existing.data[0].id;
        } else {
          const created = await stripe.customers.create({
            email: caller.authEmail,
            name: data.attendeeDetails?.name || targetMember.name || undefined,
            metadata: {
              memberDocId: targetMember.docId,
              memberId: targetMember.memberId,
            },
          });
          customerId = created.id;
        }
        await db.collection(FirestoreCollection.Members).doc(targetMember.docId).update({
          stripeCustomerId: customerId,
          lastUpdated: FieldValue.serverTimestamp(),
        });
      }
    } catch (e) {
      logger.warn('Could not sync Stripe customer for member', {
        authEmail: caller.authEmail,
        error: e,
      });
    }
  }

  // 6. Build Dynamic Line Item Description & Metadata
  const role: AttendeeRole = existingReg?.role || getAttendeeRoleForStatus(targetMemberContext);
  const attendance = selectedOpt.option.attendanceType;
  const mergedAddOns = mergeRetainedAddOnsForUpgrade(existingReg, rules, quote.selectedAddOns);
  const selectedAddOnIds = mergedAddOns.selectedAddOnIds;
  const selectedAddOnLabels = mergedAddOns.selectedAddOnLabels;
  const includeVideo =
    attendance === AttendanceType.VideoOnly ||
    Boolean(existingReg?.hasVideoAccess) ||
    quote.selectedAddOns.some((a) => a.addOn.spec.kind === EventAddOnKind.EventRecording);

  const subDesc =
    quote.normalizedSuboptions.length > 0
      ? ` [${quote.normalizedSuboptions.join(', ')}]`
      : '';
  const addOnsDesc =
    selectedAddOnLabels.length > 0 ? ` + ${selectedAddOnLabels.join(', ')}` : '';
  const settlementPrefix =
    effectiveChoice === PaymentChoice.Deposit ? 'Deposit: ' : '';

  let lineItemDescription = `${settlementPrefix}${product.title} — ${selectedOpt.option.label}${subDesc}${addOnsDesc}`;
  if (isUpgradeActive && creditAppliedCents > 0) {
    const creditStr = (creditAppliedCents / 100).toFixed(2);
    const currStr = (product.currency || 'usd').toUpperCase();
    lineItemDescription = `Upgrade: ${lineItemDescription} (Credit of ${creditStr} ${currStr} applied)`;
  }

  const pricingTierType = quote.isEarlyBird ? PricingTierType.EarlyBird : PricingTierType.Standard;

  const successUrl = `${origin}/order-complete?session_id={CHECKOUT_SESSION_ID}`;
  const cancelUrl = product.eventDocId
    ? `${origin}/events/${product.eventDocId}/register`
    : `${origin}/events/${product.docId}/register`;

  const totalOnlinePaidAfterCheckout = (existingReg?.amountPaidCents || 0) + priceToChargeInCents;

  const metadata: Record<string, string> = {
    orderType: 'event_registration',
    productId: product.docId,
    eventDocId: product.eventDocId || '',
    role,
    attendance,
    includeVideo: includeVideo ? 'true' : 'false',
    paymentMethod: RegistrationPaymentMethod.Stripe,
    pricingTierType,
    optionId: selectedOpt.option.id,
    optionLabel: selectedOpt.option.label,
    selectedSuboptions: JSON.stringify(quote.normalizedSuboptions),
    selectedAddOnIds: JSON.stringify(selectedAddOnIds),
    selectedAddOnLabels: JSON.stringify(selectedAddOnLabels),
    capacityUsage: JSON.stringify(selectedOpt.option.capacityUsage),
    paymentChoice: effectiveChoice,
    totalPriceCents: String(settlement.effectiveTotalPriceCents),
    depositCents: String(
      effectiveChoice === PaymentChoice.Deposit
        ? Math.max(quote.depositCents, existingReg?.depositPaidCents || 0)
        : 0,
    ),
    cashDueAtDoorCents: String(remainingDoorBalanceCents),
    attendeeName: data.attendeeDetails?.name || '',
    attendeeEmail: normalizeEmail(data.attendeeDetails?.email),
    attendeePhone: data.attendeeDetails?.phone || '',
    attendeeNotes: data.attendeeDetails?.notes || '',
    memberDocId,
    memberId,
    ...encodeQuestionResponsesToMetadata(questionValidation.responses),
  };

  if (isUpgradeActive && data.existingRegistrationDocId) {
    metadata['isUpgrade'] = 'true';
    metadata['existingRegistrationDocId'] = data.existingRegistrationDocId;
    metadata['upgradeAmountCents'] = String(priceToChargeInCents);
    metadata['previouslyPaidCents'] = String(creditAppliedCents);
    metadata['totalAmountPaidCents'] = String(totalOnlinePaidAfterCheckout);
    if (isPayingUnpaidInPerson) {
      metadata['isPayingUnpaidInPerson'] = 'true';
    }
  }

  const lineItemPriceData: Stripe.Checkout.SessionCreateParams.LineItem.PriceData = {
    currency: (product.currency || 'usd').toLowerCase(),
    unit_amount: priceToChargeInCents,
    product_data: {
      name: isUpgradeActive ? `${product.title} (Registration Upgrade)` : product.title,
      description: lineItemDescription,
    },
  };

  const stripeProductId =
    product.stripeProductId || environment.stripe?.hqRegistrationForEventStripeProductId;
  if (stripeProductId) {
    lineItemPriceData.product = stripeProductId;
    delete lineItemPriceData.product_data;
  }

  const sessionParams: Stripe.Checkout.SessionCreateParams = {
    mode: 'payment',
    line_items: [
      {
        price_data: lineItemPriceData,
        quantity: 1,
      },
    ],
    allow_promotion_codes: true,
    success_url: successUrl,
    cancel_url: cancelUrl,
    metadata,
  };

  if (customerId) {
    sessionParams.customer = customerId;
    sessionParams.customer_update = {
      address: 'auto',
      name: 'auto',
    };
  } else if (data.attendeeDetails?.email) {
    sessionParams.customer_email = data.attendeeDetails.email;
  }

  if (memberDocId) {
    sessionParams.client_reference_id = memberDocId;
  }

  const session = await stripe.checkout.sessions.create(sessionParams);
  if (!session.url) {
    throw new HttpsError('internal', 'Stripe did not return a checkout URL.');
  }

  logger.info('createProductCheckoutSession created session', {
    sessionId: session.id,
    productId: product.docId,
    eventDocId: product.eventDocId,
    optionId: selectedOpt.option.id,
    paymentChoice: effectiveChoice,
    priceInCents: priceToChargeInCents,
    memberDocId,
  });

  return { checkoutUrl: session.url, sessionId: session.id };
});

export const updateProductRegistration = onCall<
  UpdateProductRegistrationRequest,
  Promise<UpdateProductRegistrationResult>
>({ cors: allowedOrigins }, async (request) => {
  const data = request.data;
  if (!data || !data.productId || !data.existingRegistrationDocId) {
    throw new HttpsError(
      'invalid-argument',
      'productId and existingRegistrationDocId are required.',
    );
  }

  if (!data.attendeeDetails?.name?.trim() || !data.attendeeDetails?.email?.trim()) {
    throw new HttpsError('invalid-argument', 'Attendee name and email are required.');
  }

  const db = admin.firestore();

  // 1. Load Product & Event
  const prodRef = db.collection(FirestoreCollection.Products).doc(data.productId);
  const productSnap = await prodRef.get();
  if (!productSnap.exists) {
    throw new HttpsError('not-found', 'Product not found.');
  }
  const product: Product = firestoreDocToProduct(productSnap);
  if (!product.eventDocId) {
    throw new HttpsError('failed-precondition', 'Product is not linked to an event.');
  }

  const eventRef = db.collection(FirestoreCollection.Events).doc(product.eventDocId);
  const eventSnap = await eventRef.get();
  const linkedEvent: IlcEvent | null = eventSnap.exists ? firestoreDocToIlcEvent(eventSnap) : null;

  // 2. Load Existing Registration
  const regRef = eventRef
    .collection(FirestoreSubcollection.Registrations)
    .doc(data.existingRegistrationDocId);
  const regSnap = await regRef.get();
  if (!regSnap.exists) {
    throw new HttpsError('not-found', 'Existing registration not found.');
  }
  const existingReg = firestoreDocToEventRegistration(regSnap);

  // 3. Verify Caller Authorization
  const caller = await resolveVerifiedCallerIdentity(request, db);
  if (!caller.authEmail) {
    throw new HttpsError(
      'unauthenticated',
      'You must be authenticated with a verified email to update a registration.',
    );
  }

  const regEmail = normalizeEmail(existingReg.email);
  const callerMemberDocId = caller.member?.docId || '';
  const isEventManager = isCallerEventOrganizer(linkedEvent, caller.authEmail, callerMemberDocId);
  const isAuthorized =
    caller.authEmail === regEmail ||
    Boolean(
      callerMemberDocId &&
        existingReg.memberDocId &&
        callerMemberDocId === existingReg.memberDocId,
    ) ||
    caller.isAdmin ||
    isEventManager;

  if (!isAuthorized) {
    throw new HttpsError(
      'permission-denied',
      'You are not authorized to update this registration.',
    );
  }

  // Evaluate member context for the attendee on the registration
  let targetMemberContext = caller.memberContext;
  if (existingReg.memberDocId && existingReg.memberDocId !== callerMemberDocId) {
    const attendeeSnap = await db
      .collection(FirestoreCollection.Members)
      .doc(existingReg.memberDocId)
      .get();
    if (attendeeSnap.exists) {
      targetMemberContext = toMemberStatusContext({
        member: firestoreDocToMember(attendeeSnap),
        isAdmin: false,
      });
    }
  }

  const { rules, capacityCounts } = resolveEffectiveRulesAndCapacities(product, linkedEvent);
  const existingCapacityUsage = computeEffectiveCapacityUsage(existingReg, rules.capacities);
  const isUnpaidInPerson = isRegistrationPendingInPerson(existingReg);
  const existingPaidInFull = isRegistrationPaidInFull(existingReg);
  const eventPast = linkedEvent ? isEventPast(linkedEvent) : false;
  const isAdminOrManager = caller.isAdmin || isEventManager;

  const prelimSelection = resolveRequestRuleSelection(rules, data, existingReg);
  const prelimQuote = evaluateEventPricingQuote({
    rules,
    memberContext: targetMemberContext,
    isAdmin: isAdminOrManager,
    isEventPast: eventPast,
    eventStartDate: linkedEvent?.start || '',
    selectedOptionId: prelimSelection.selectedOptionId,
    isExistingRegistrationPaidInFull: existingPaidInFull,
  });

  const requestedChoice = isUnpaidInPerson
    ? PaymentChoice.PayAtDoor
    : existingReg.status === EventRegistrationStatus.DepositPaid
      ? prelimQuote.availablePaymentChoices.includes(PaymentChoice.Deposit)
        ? PaymentChoice.Deposit
        : prelimQuote.availablePaymentChoices[0]
      : prelimQuote.availablePaymentChoices.includes(PaymentChoice.Full)
        ? PaymentChoice.Full
        : prelimQuote.availablePaymentChoices[0];

  const prelimChoiceQuote =
    requestedChoice !== undefined && requestedChoice !== prelimQuote.effectivePaymentChoice
      ? evaluateEventPricingQuote({
          rules,
          memberContext: targetMemberContext,
          isAdmin: isAdminOrManager,
          isEventPast: eventPast,
          eventStartDate: linkedEvent?.start || '',
          selectedOptionId: prelimSelection.selectedOptionId,
          paymentChoice: requestedChoice,
          isExistingRegistrationPaidInFull: existingPaidInFull,
        })
      : prelimQuote;

  const availAddOnIdSet = new Set(prelimChoiceQuote.availableAddOns.map((a) => a.addOn.id));
  const selection = resolveRequestRuleSelection(rules, data, existingReg, availAddOnIdSet);

  const quote = evaluateEventPricingQuote({
    rules,
    memberContext: targetMemberContext,
    isAdmin: isAdminOrManager,
    isEventPast: eventPast,
    capacityCounts,
    existingCapacityUsage,
    eventStartDate: linkedEvent?.start || '',
    selectedOptionId: selection.selectedOptionId,
    selectedSuboptions: selection.selectedSuboptions,
    selectedAddOnIds: selection.selectedAddOnIds,
    paymentChoice: requestedChoice,
    isExistingRegistrationPaidInFull: existingPaidInFull,
  });

  assertValidQuoteOrThrow(quote);
  const questionValidation = validateAndBuildQuestionResponses({
    applicableQuestions: quote.applicableQuestions,
    submittedAnswers: data.questionAnswers ?? [],
    existingResponses: existingReg?.questionResponses ?? [],
  });
  if (questionValidation.errors.length > 0) {
    throw new HttpsError('invalid-argument', questionValidation.errors[0].message);
  }
  const selectedOpt = quote.selectedOption!;

  const settlement = evaluateRegistrationUpgradeSettlement({
    existingReg,
    quote,
    rules,
    memberContext: targetMemberContext,
    isAdmin: isAdminOrManager,
    eventStartDate: linkedEvent?.start || '',
  });

  if (settlement.isDowngrade) {
    throw new HttpsError('failed-precondition', settlement.downgradeMessage);
  }

  const onlineDueNowCents = isUnpaidInPerson ? 0 : settlement.onlineDueNowCents;

  if (onlineDueNowCents > 0 && !isUnpaidInPerson) {
    throw new HttpsError(
      'failed-precondition',
      'The selected option requires an additional payment. Please proceed via the payment checkout.',
    );
  }

  const newDoorDueCents = settlement.doorBalanceDueCents;

  const attendance = selectedOpt.option.attendanceType;
  const mergedAddOns = mergeRetainedAddOnsForUpgrade(existingReg, rules, quote.selectedAddOns);
  const selectedAddOnIds = mergedAddOns.selectedAddOnIds;
  const selectedAddOnLabels = mergedAddOns.selectedAddOnLabels;
  const hasVideoAccess =
    attendance === AttendanceType.VideoOnly ||
    (!isUnpaidInPerson && existingReg.hasVideoAccess) ||
    quote.selectedAddOns.some((a) => a.addOn.spec.kind === EventAddOnKind.EventRecording);

  const nowIso = new Date().toISOString();
  const nextStatus =
    !isUnpaidInPerson && newDoorDueCents === 0 && existingReg.status === EventRegistrationStatus.DepositPaid
      ? EventRegistrationStatus.Paid
      : existingReg.status;

  // 4. Transactional Capacity Check + Registration & Event Update
  await db.runTransaction(async (tx) => {
    const [txEventSnap, txRegSnap] = await Promise.all([tx.get(eventRef), tx.get(regRef)]);
    if (!txRegSnap.exists) {
      throw new HttpsError('not-found', 'Existing registration not found.');
    }
    const freshExisting = firestoreDocToEventRegistration(txRegSnap);
    const freshEvent = txEventSnap.exists ? firestoreDocToIlcEvent(txEventSnap) : null;
    const { rules: txRules, capacityCounts: txCounts } = resolveEffectiveRulesAndCapacities(
      product,
      freshEvent,
    );
    const prevHeld = computeEffectiveCapacityUsage(freshExisting, txRules.capacities);
    const nextUsage = selectedOpt.option.capacityUsage;
    const updatedCapacityCounts = computeCapacityUpdateOrThrow(
      txRules.capacities,
      txCounts,
      prevHeld,
      nextUsage,
    );

    const wasInPerson =
      freshExisting.attendance === AttendanceType.InPerson ||
      freshExisting.attendance === AttendanceType.InPersonAndOnline;
    const willBeInPerson =
      attendance === AttendanceType.InPerson ||
      attendance === AttendanceType.InPersonAndOnline;
    const inPersonDelta = (willBeInPerson ? 1 : 0) - (wasInPerson ? 1 : 0);

    const updatedRegistration: EventRegistration = {
      ...freshExisting,
      name: data.attendeeDetails.name.trim(),
      email: normalizeEmail(data.attendeeDetails.email),
      phone: data.attendeeDetails.phone?.trim() || '',
      notes: data.attendeeDetails.notes?.trim() || '',
      attendance,
      hasVideoAccess,
      optionId: selectedOpt.option.id,
      optionLabel: selectedOpt.option.label,
      selectedSuboptions: quote.normalizedSuboptions,
      selectedAddOnIds,
      selectedAddOnLabels,
      capacityUsage: normalizeCapacityMap(nextUsage),
      paymentChoice: quote.effectivePaymentChoice ?? PaymentChoice.Full,
      totalPriceCents: settlement.effectiveTotalPriceCents,
      amountDueCents: newDoorDueCents,
      status: nextStatus,
      questionResponses: mergeImmutableQuestionResponses(
        freshExisting.questionResponses,
        questionValidation.responses,
      ),
      lastUpdated: nowIso,
      upgradeHistory: [
        ...freshExisting.upgradeHistory,
        {
          timestamp: nowIso,
          previousAttendance: freshExisting.attendance,
          previousHasVideoAccess: freshExisting.hasVideoAccess,
          upgradeAmountCents: 0,
          stripeSessionId: '',
        },
      ],
    };

    tx.set(regRef, updatedRegistration);
    if (freshExisting.memberDocId) {
      const memberRegRef = db
        .collection(FirestoreCollection.Members)
        .doc(freshExisting.memberDocId)
        .collection(FirestoreSubcollection.Registrations)
        .doc(data.existingRegistrationDocId);
      tx.set(memberRegRef, updatedRegistration);
    }

    if (txEventSnap.exists && freshEvent) {
      tx.update(eventRef, {
        capacityCounts: updatedCapacityCounts,
        inPersonRegistrationsCount: Math.max(
          0,
          (freshEvent.inPersonRegistrationsCount ?? 0) + inPersonDelta,
        ),
        lastUpdated: FieldValue.serverTimestamp(),
      });
    }
    tx.update(prodRef, {
      capacityCounts: updatedCapacityCounts,
      inPersonRegistrationsCount: Math.max(
        0,
        product.inPersonRegistrationsCount + inPersonDelta,
      ),
      lastUpdated: FieldValue.serverTimestamp(),
    });
  });

  // 5. Provision any newly included VOD add-on grants (for paid registrations)
  if (!isUnpaidInPerson) {
    try {
      await provisionAddOnCatalogGrants(
        db,
        rules,
        selectedAddOnIds,
        existingReg.memberDocId,
        normalizeEmail(data.attendeeDetails.email),
        data.existingRegistrationDocId,
      );
    } catch (grantErr) {
      logger.warn('Failed to provision catalog VOD grants on updateProductRegistration', {
        grantErr,
      });
    }
  }

  // 6. Send updated confirmation notification
  if (existingReg.memberDocId) {
    try {
      const eventTitle = linkedEvent?.title || product.title || 'Event';
      const purchaseDetailsMarkdown =
        product.purchaseDetailsMarkdown || linkedEvent?.purchaseDetailsMarkdown || '';
      const inPersonDetailsMarkdown =
        product.inPersonDetailsMarkdown || linkedEvent?.inPersonDetailsMarkdown || '';
      const onlineJoiningLink =
        product.onlineJoiningLink || linkedEvent?.onlineJoiningLink || '';
      const packageSummary = formatRegistrationPackageSummary({
        optionLabel: selectedOpt.option.label,
        attendance,
        selectedSuboptions: quote.normalizedSuboptions,
        selectedAddOnLabels,
      });

      let message = `Your registration for **[${eventTitle}](/events/${product.eventDocId})** has been updated (${packageSummary})!`;
      if (newDoorDueCents > 0) {
        const dueFormatted = (newDoorDueCents / 100).toFixed(2);
        const curr = (product.currency || 'usd').toUpperCase();
        message += `\n\n**Remaining Balance Due at Door:** ${curr} ${dueFormatted}.`;
      }
      if (
        attendance === AttendanceType.Online ||
        attendance === AttendanceType.InPersonAndOnline
      ) {
        if (purchaseDetailsMarkdown) {
          message += `\n\n### Online Joining Details\n${purchaseDetailsMarkdown}\n\nYou can also find these details at any time on the [event page](/events/${product.eventDocId}).`;
        } else if (onlineJoiningLink) {
          message += `\n\nYour online joining link is: [Join Zoom Meeting](${onlineJoiningLink})\n\nYou can also find this link at any time on the [event page](/events/${product.eventDocId}).`;
        } else {
          message += `\n\nYour online joining details will appear on the [event page](/events/${product.eventDocId}) prior to the class.`;
        }
      }
      if (
        attendance === AttendanceType.InPerson ||
        attendance === AttendanceType.InPersonAndOnline
      ) {
        if (inPersonDetailsMarkdown) {
          message += `\n\n### In-Person Instructions\n${inPersonDetailsMarkdown}\n\nYou can also find these details at any time on the [event page](/events/${product.eventDocId}).`;
        } else {
          message += `\n\nWe look forward to seeing you in person! Details are available on the [event page](/events/${product.eventDocId}).`;
        }
      }

      await createMemberNotification(db, existingReg.memberDocId, {
        kind: NotificationKind.EventRegistrationConfirmed,
        markdown: message,
        createdAt: nowIso,
        dismissed: false,
        data: {
          eventId: product.eventDocId,
          attendance,
          purchaseDetailsMarkdown,
          inPersonDetailsMarkdown,
          onlineJoiningLink,
        },
      });
    } catch (notifErr) {
      logger.warn('Failed to send updated registration notification', { notifErr });
    }
  }

  logger.info('updateProductRegistration updated registration', {
    registrationDocId: data.existingRegistrationDocId,
    eventDocId: product.eventDocId,
    optionId: selectedOpt.option.id,
    attendance,
    hasVideoAccess,
  });

  return { success: true, registrationDocId: data.existingRegistrationDocId };
});

export const registerEventInPerson = onCall<
  RegisterEventInPersonRequest,
  Promise<RegisterEventInPersonResult>
>({ cors: allowedOrigins }, async (request) => {
  const data = request.data;
  if (!data || !data.productId) {
    throw new HttpsError('invalid-argument', 'productId is required.');
  }

  const name = data.attendeeDetails?.name?.trim() || '';
  const email = normalizeEmail(data.attendeeDetails?.email);
  if (!name || !email) {
    throw new HttpsError('invalid-argument', 'Attendee name and email are required.');
  }

  const db = admin.firestore();

  // 1. Load Product & Event
  const prodRef = db.collection(FirestoreCollection.Products).doc(data.productId);
  const productSnap = await prodRef.get();
  if (!productSnap.exists) {
    throw new HttpsError('not-found', 'Product not found.');
  }
  const product: Product = firestoreDocToProduct(productSnap);
  if (!product.eventDocId) {
    throw new HttpsError('failed-precondition', 'Product is not linked to an event.');
  }

  const eventRef = db.collection(FirestoreCollection.Events).doc(product.eventDocId);
  const eventSnap = await eventRef.get();
  const linkedEvent: IlcEvent | null = eventSnap.exists ? firestoreDocToIlcEvent(eventSnap) : null;
  if (linkedEvent && isEventPast(linkedEvent)) {
    throw new HttpsError(
      'failed-precondition',
      'Live registration is closed as this event has already taken place.',
    );
  }

  // 2. Resolve Verified Caller Identity
  const caller = await resolveVerifiedCallerIdentity(request, db);
  const memberDocId = caller.member?.docId || '';
  const memberId = caller.member?.memberId || '';

  // 3. Check for Duplicate Registration
  const regsRef = eventRef.collection(FirestoreSubcollection.Registrations);
  let existingSnap: FirebaseFirestore.QuerySnapshot | null = null;
  if (memberDocId) {
    existingSnap = await regsRef.where('memberDocId', '==', memberDocId).limit(1).get();
  }
  if ((!existingSnap || existingSnap.empty) && email) {
    existingSnap = await regsRef.where('email', '==', email).limit(1).get();
  }
  if (existingSnap && !existingSnap.empty) {
    const activeDup = existingSnap.docs.some((d) => {
      const r = firestoreDocToEventRegistration(d);
      return (
        r.status !== EventRegistrationStatus.Cancelled &&
        r.status !== EventRegistrationStatus.Refunded
      );
    });
    if (activeDup) {
      throw new HttpsError(
        'already-exists',
        'You already have an active registration for this event.',
      );
    }
  }

  // 4. Evaluate Compositional Pricing Rules for PayAtDoor
  const { rules, capacityCounts } = resolveEffectiveRulesAndCapacities(product, linkedEvent);
  const selection = resolveRequestRuleSelection(rules, data, null);

  if (!rules.payment.allowZeroDepositInPerson) {
    throw new HttpsError(
      'failed-precondition',
      'Paying in person without an online deposit is not enabled for this event.',
    );
  }

  const quote = evaluateEventPricingQuote({
    rules,
    memberContext: caller.memberContext,
    isAdmin: caller.isAdmin,
    isEventPast: false,
    capacityCounts,
    eventStartDate: linkedEvent?.start || '',
    selectedOptionId: selection.selectedOptionId,
    selectedSuboptions: selection.selectedSuboptions,
    selectedAddOnIds: selection.selectedAddOnIds,
    paymentChoice: PaymentChoice.PayAtDoor,
  });

  assertValidQuoteOrThrow(quote);
  const questionValidation = validateAndBuildQuestionResponses({
    applicableQuestions: quote.applicableQuestions,
    submittedAnswers: data.questionAnswers ?? [],
    existingResponses: [],
  });
  if (questionValidation.errors.length > 0) {
    throw new HttpsError('invalid-argument', questionValidation.errors[0].message);
  }
  const selectedOpt = quote.selectedOption!;
  if (quote.effectivePaymentChoice !== PaymentChoice.PayAtDoor) {
    throw new HttpsError(
      'failed-precondition',
      'Paying in person at the door is not available for the selected option.',
    );
  }

  const attendance = selectedOpt.option.attendanceType;
  const selectedAddOnIds = quote.selectedAddOns.map((a) => a.addOn.id);
  const selectedAddOnLabels = quote.selectedAddOns.map((a) => a.addOn.label);
  const hasVideoAccess =
    attendance === AttendanceType.VideoOnly ||
    quote.selectedAddOns.some((a) => a.addOn.spec.kind === EventAddOnKind.EventRecording);
  const inPersonPriceCents = quote.totalPriceCents;

  const targetRegDoc = regsRef.doc();
  const registrationId = targetRegDoc.id;
  const nowIso = new Date().toISOString();

  // 5. Transactional Capacity Enforcement + Registration Creation
  await db.runTransaction(async (tx) => {
    const txEventSnap = await tx.get(eventRef);
    const freshEvent = txEventSnap.exists ? firestoreDocToIlcEvent(txEventSnap) : null;
    const { rules: txRules, capacityCounts: txCounts } = resolveEffectiveRulesAndCapacities(
      product,
      freshEvent,
    );
    const nextUsage = selectedOpt.option.capacityUsage;
    const updatedCapacityCounts = computeCapacityUpdateOrThrow(
      txRules.capacities,
      txCounts,
      {},
      nextUsage,
    );

    const isInPerson =
      attendance === AttendanceType.InPerson ||
      attendance === AttendanceType.InPersonAndOnline;
    const inPersonDelta = isInPerson ? 1 : 0;

    const registration: EventRegistration = {
      ...initEventRegistration(),
      docId: registrationId,
      eventDocId: product.eventDocId,
      productId: product.docId,
      orderDocId: registrationId,
      stripeSessionId: '',
      registeredAt: nowIso,
      name,
      email,
      phone: data.attendeeDetails?.phone?.trim() || '',
      notes: data.attendeeDetails?.notes?.trim() || '',
      memberDocId,
      memberId,
      studentLevel: caller.member?.studentLevel || '',
      applicationLevel: caller.member?.applicationLevel || '',
      role: caller.verifiedRole,
      attendance,
      hasVideoAccess,
      optionId: selectedOpt.option.id,
      optionLabel: selectedOpt.option.label,
      selectedSuboptions: quote.normalizedSuboptions,
      selectedAddOnIds,
      selectedAddOnLabels,
      capacityUsage: normalizeCapacityMap(nextUsage),
      paymentChoice: PaymentChoice.PayAtDoor,
      totalPriceCents: inPersonPriceCents,
      depositPaidCents: 0,
      questionResponses: questionValidation.responses,
      amountPaidCents: 0,
      amountDueCents: inPersonPriceCents,
      currency: product.currency || 'usd',
      status: EventRegistrationStatus.PendingInPerson,
      paymentMethod: RegistrationPaymentMethod.InPerson,
      pricingTierType: PricingTierType.InPerson,
      paidAt: '',
      lastUpdated: nowIso,
      upgradeHistory: [],
    };

    tx.set(targetRegDoc, registration);
    if (memberDocId) {
      const memberRegRef = db
        .collection(FirestoreCollection.Members)
        .doc(memberDocId)
        .collection(FirestoreSubcollection.Registrations)
        .doc(registrationId);
      tx.set(memberRegRef, registration);
    }

    if (txEventSnap.exists && freshEvent) {
      tx.update(eventRef, {
        capacityCounts: updatedCapacityCounts,
        inPersonRegistrationsCount: Math.max(
          0,
          (freshEvent.inPersonRegistrationsCount ?? 0) + inPersonDelta,
        ),
        lastUpdated: FieldValue.serverTimestamp(),
      });
    }
    tx.update(prodRef, {
      capacityCounts: updatedCapacityCounts,
      inPersonRegistrationsCount: product.inPersonRegistrationsCount + inPersonDelta,
      lastUpdated: FieldValue.serverTimestamp(),
    });
  });

  // 6. Send Member Notification & Confirmation Email
  const eventTitle = linkedEvent?.title || product.title || 'Event';
  const formattedAmount = (inPersonPriceCents / 100).toFixed(2);
  const curr = (product.currency || 'usd').toUpperCase();
  const inPersonDetails =
    product.inPersonDetailsMarkdown || linkedEvent?.inPersonDetailsMarkdown || '';
  const onlineJoiningLink =
    product.onlineJoiningLink || linkedEvent?.onlineJoiningLink || '';
  const packageSummary = formatRegistrationPackageSummary({
    optionLabel: selectedOpt.option.label,
    attendance,
    selectedSuboptions: quote.normalizedSuboptions,
    selectedAddOnLabels,
  });

  if (memberDocId) {
    try {
      let message = `You are registered to pay in person for **[${eventTitle}](/events/${product.eventDocId})** (${packageSummary})! Total due upon arrival: **${curr} ${formattedAmount}**.`;
      if (inPersonDetails) {
        message += `\n\n### In-Person Arrival Details\n${inPersonDetails}`;
      }
      await createMemberNotification(db, memberDocId, {
        kind: NotificationKind.EventRegistrationConfirmed,
        markdown: message,
        createdAt: nowIso,
        dismissed: false,
        data: {
          eventId: product.eventDocId,
          attendance,
          inPersonDetailsMarkdown: inPersonDetails,
        },
      });
    } catch (err) {
      logger.warn('Could not send in-person registration notification:', err);
    }
  }

  if (email) {
    try {
      const startDate = linkedEvent?.start ? linkedEvent.start.split('T')[0] : '';
      const endDate = linkedEvent?.end ? linkedEvent.end.split('T')[0] : '';
      const dates =
        startDate === endDate || !endDate ? startDate || '' : `${startDate} - ${endDate}`;
      const hasOnline = Boolean(onlineJoiningLink.trim());
      const dueNote = `Total due upon arrival: ${curr} ${formattedAmount}.`;
      const baseInstructions =
        inPersonDetails ||
        product.purchaseDetailsMarkdown ||
        linkedEvent?.purchaseDetailsMarkdown ||
        'See event page for full details.';
      const appBase = environment.links?.appBase || 'https://app.iliqchuan.com';
      const eventUrl = product.eventDocId ? `${appBase}/events/${product.eventDocId}` : `${appBase}/events`;
      await sendTransactionalEmail(db, {
        to: email,
        memberDocId: memberDocId || undefined,
        templateKey: TransactionalEmailKey.EventRegistrationConfirmation,
        replacements: {
          name: name || 'ILC Attendee',
          eventTitle,
          eventUrl,
          orderDate: nowIso.split('T')[0],
          orderNumber: orderDisplayNumber(nowIso, registrationId) || registrationId,
          orderUrl: eventUrl,
          eventDates: dates,
          eventLocation: linkedEvent?.location || (hasOnline ? 'Online' : 'TBD'),
          attendanceType: `${packageSummary} (Pay at Door)`,
          onlineJoiningLink: onlineJoiningLink || `[View on event page](${eventUrl})`,
          specialInstructions: `${dueNote}\n\n${baseInstructions}`,
          amount: `0.00 ${curr} (Pay at Door)`,
          receiptUrl: '',
          appBase,
        },
      });
    } catch (emailErr) {
      logger.warn('Could not send in-person registration confirmation email:', emailErr);
    }
  }

  return {
    success: true,
    registrationDocId: registrationId,
  };
});

async function loadEventProductRules(
  db: admin.firestore.Firestore,
  event: IlcEvent | null,
  eventId: string,
): Promise<EventPricingRules | null> {
  try {
    if (event?.productId) {
      const prodSnap = await db
        .collection(FirestoreCollection.Products)
        .doc(event.productId)
        .get();
      if (prodSnap.exists) {
        const product = firestoreDocToProduct(prodSnap);
        return resolveEffectiveRulesAndCapacities(product, event).rules;
      }
    }
    const querySnap = await db
      .collection(FirestoreCollection.Products)
      .where('eventDocId', '==', eventId)
      .limit(1)
      .get();
    if (!querySnap.empty) {
      const product = firestoreDocToProduct(querySnap.docs[0]);
      return resolveEffectiveRulesAndCapacities(product, event).rules;
    }
  } catch (err) {
    logger.warn('Could not load product pricing rules for event registration status update', {
      eventId,
      err,
    });
  }
  return null;
}

export const markEventRegistrationPaid = onCall<
  MarkEventRegistrationPaidRequest,
  Promise<MarkEventRegistrationPaidResult>
>({ cors: allowedOrigins }, async (request) => {
  const { eventId, registrationId } = request.data || {};
  if (!eventId || !registrationId) {
    throw new HttpsError('invalid-argument', 'eventId and registrationId are required.');
  }

  const db = admin.firestore();

  const eventSnap = await db.collection(FirestoreCollection.Events).doc(eventId).get();
  if (!eventSnap.exists) {
    throw new HttpsError('not-found', 'Event not found.');
  }
  const event = firestoreDocToIlcEvent(eventSnap);
  const caller = await resolveVerifiedCallerIdentity(request, db);
  const isManager = isCallerEventOrganizer(event, caller.authEmail, caller.member?.docId || '');

  if (!caller.isAdmin && !isManager) {
    throw new HttpsError(
      'permission-denied',
      'You are not authorized to mark registrations as paid for this event.',
    );
  }

  const regRef = db
    .collection(FirestoreCollection.Events)
    .doc(eventId)
    .collection(FirestoreSubcollection.Registrations)
    .doc(registrationId);
  const regSnap = await regRef.get();
  if (!regSnap.exists) {
    throw new HttpsError('not-found', 'Registration not found.');
  }

  const reg = firestoreDocToEventRegistration(regSnap);
  const rules = await loadEventProductRules(db, event, eventId);

  let attendeeMemberContext: MemberStatusContext | null = null;
  if (rules && rules.addOns.length > 0) {
    try {
      let attendeeMember: Member | undefined;
      if (reg.memberDocId) {
        const mSnap = await db
          .collection(FirestoreCollection.Members)
          .doc(reg.memberDocId)
          .get();
        if (mSnap.exists) {
          attendeeMember = firestoreDocToMember(mSnap);
        }
      } else if (reg.email) {
        attendeeMember = await getMemberByEmail(normalizeEmail(reg.email), db);
      }
      if (attendeeMember) {
        attendeeMemberContext = toMemberStatusContext({
          member: attendeeMember,
          isAdmin: false,
        });
      }
    } catch {
      // Fallback to registration role in computeAutoGrantedPaidInFullAddOns
    }
  }

  const nowIso = new Date().toISOString();
  const { updates, newlyGrantedAddOnIds } = buildMarkedPaidRegistrationUpdates(reg, {
    nowIso,
    rules,
    memberContext: attendeeMemberContext,
    eventStartDate: event.start || '',
  });

  const batch = db.batch();
  batch.update(regRef, updates);

  if (reg.memberDocId) {
    const memberRegRef = db
      .collection(FirestoreCollection.Members)
      .doc(reg.memberDocId)
      .collection(FirestoreSubcollection.Registrations)
      .doc(registrationId);
    batch.update(memberRegRef, updates);
  }

  await batch.commit();

  if (rules && newlyGrantedAddOnIds.length > 0) {
    try {
      await provisionAddOnCatalogGrants(
        db,
        rules,
        newlyGrantedAddOnIds,
        reg.memberDocId,
        normalizeEmail(reg.email),
        registrationId,
      );
    } catch (grantErr) {
      logger.warn('Failed to provision catalog VOD grants on markEventRegistrationPaid', {
        eventId,
        registrationId,
        grantErr,
      });
    }
  }

  return {
    success: true,
    paidInFullOffline: true,
    selectedAddOnIds: updates.selectedAddOnIds ?? reg.selectedAddOnIds,
    selectedAddOnLabels: updates.selectedAddOnLabels ?? reg.selectedAddOnLabels,
    autoGrantedAddOnIds: updates.autoGrantedAddOnIds ?? reg.autoGrantedAddOnIds,
    hasVideoAccess: updates.hasVideoAccess ?? reg.hasVideoAccess,
  };
});

export const unmarkEventRegistrationPaid = onCall<
  UnmarkEventRegistrationPaidRequest,
  Promise<UnmarkEventRegistrationPaidResult>
>({ cors: allowedOrigins }, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }

  const { eventId, registrationId } = request.data || {};
  if (!eventId || !registrationId) {
    throw new HttpsError('invalid-argument', 'eventId and registrationId are required.');
  }

  const db = admin.firestore();
  const callerEmail = verifiedAuthEmail(request);
  if (!callerEmail) {
    throw new HttpsError('unauthenticated', 'User must be authenticated with a verified email.');
  }

  const aclSnap = await db.collection(FirestoreCollection.Acl).doc(callerEmail).get();
  const acl = aclSnap.data() as ACL | undefined;
  const isAdmin = acl?.isAdmin === true;
  const callerMemberDocId = acl?.memberDocIds?.[0] || '';

  let isManager = false;
  let loadedEvent: IlcEvent | null = null;
  const eventSnap = await db.collection(FirestoreCollection.Events).doc(eventId).get();
  if (eventSnap.exists) {
    loadedEvent = firestoreDocToIlcEvent(eventSnap);
    isManager = isCallerEventOrganizer(loadedEvent, callerEmail, callerMemberDocId);
  }

  if (!isAdmin && !isManager) {
    throw new HttpsError(
      'permission-denied',
      'You are not authorized to manage registrations for this event.',
    );
  }

  const regRef = db
    .collection(FirestoreCollection.Events)
    .doc(eventId)
    .collection(FirestoreSubcollection.Registrations)
    .doc(registrationId);
  const regSnap = await regRef.get();
  if (!regSnap.exists) {
    throw new HttpsError('not-found', 'Registration not found.');
  }

  const reg = firestoreDocToEventRegistration(regSnap);
  const rules =
    reg.autoGrantedAddOnIds.length > 0
      ? await loadEventProductRules(db, loadedEvent, eventId)
      : null;
  const nowIso = new Date().toISOString();
  const updates = buildUnmarkedRegistrationUpdates(reg, nowIso, rules);

  const batch = db.batch();
  batch.update(regRef, updates);

  if (reg.memberDocId) {
    const memberRegRef = db
      .collection(FirestoreCollection.Members)
      .doc(reg.memberDocId)
      .collection(FirestoreSubcollection.Registrations)
      .doc(registrationId);
    batch.update(memberRegRef, updates);
  }

  await batch.commit();
  return {
    success: true,
    paidInFullOffline: false,
    selectedAddOnIds: updates.selectedAddOnIds ?? reg.selectedAddOnIds,
    selectedAddOnLabels: updates.selectedAddOnLabels ?? reg.selectedAddOnLabels,
    autoGrantedAddOnIds: [],
    hasVideoAccess: updates.hasVideoAccess ?? reg.hasVideoAccess,
  };
});

function requireEnumValue<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  fieldLabel: string,
): T {
  if (typeof raw === 'string' && (allowed as readonly string[]).includes(raw)) {
    return raw as T;
  }
  throw new HttpsError('invalid-argument', `Invalid ${fieldLabel}.`);
}

function requireNonNegCents(raw: unknown, fieldLabel: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    throw new HttpsError(
      'invalid-argument',
      `${fieldLabel} must be a non-negative integer in minor units.`,
    );
  }
  return Math.round(raw);
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
}

function normalizeAdminQuestionResponses(
  raw: unknown,
): EventRegistrationQuestionResponse[] {
  if (!Array.isArray(raw)) return [];
  const validKinds = Object.values(RegistrationQuestionKind);
  const out: EventRegistrationQuestionResponse[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<EventRegistrationQuestionResponse>;
    const questionId = typeof rec.questionId === 'string' ? rec.questionId.trim() : '';
    if (!questionId) continue;
    const kind =
      typeof rec.kind === 'string' &&
      (validKinds as readonly string[]).includes(rec.kind)
        ? (rec.kind as RegistrationQuestionKind)
        : RegistrationQuestionKind.ShortText;
    out.push({
      questionId,
      questionLabel:
        typeof rec.questionLabel === 'string' && rec.questionLabel.trim()
          ? rec.questionLabel.trim()
          : questionId,
      kind,
      answerText: typeof rec.answerText === 'string' ? rec.answerText.trim() : '',
      selectedOptions: normalizeStringArray(rec.selectedOptions),
    });
  }
  return out;
}

export function isRegistrationActiveForCapacity(reg: EventRegistration): boolean {
  return (
    reg.status !== EventRegistrationStatus.Cancelled &&
    reg.status !== EventRegistrationStatus.Refunded
  );
}

export function computeAdminCapacityCounts(
  capacities: EventCapacity[],
  currentCounts: Record<string, number>,
  previousHeldUsage: Record<string, number>,
  nextUsage: Record<string, number>,
): Record<string, number> {
  const updatedCounts: Record<string, number> = { ...normalizeCapacityMap(currentCounts) };
  const prevNorm = normalizeCapacityMap(previousHeldUsage);
  const nextNorm = normalizeCapacityMap(nextUsage);
  const allCapIds = new Set<string>([
    ...capacities.map((c) => c.id),
    ...Object.keys(prevNorm),
    ...Object.keys(nextNorm),
  ]);

  for (const capId of allCapIds) {
    const used = updatedCounts[capId] || 0;
    const prevHeld = prevNorm[capId] || 0;
    const nextHeld = nextNorm[capId] || 0;
    const projected = Math.max(0, used - prevHeld) + nextHeld;
    if (projected > 0) {
      updatedCounts[capId] = projected;
    } else {
      delete updatedCounts[capId];
    }
  }

  return updatedCounts;
}

export function buildAdminUpdatedRegistration(
  existing: EventRegistration,
  updates: AdminUpdateEventRegistrationFields,
  nowIso: string = new Date().toISOString(),
): EventRegistration {
  if (!updates || typeof updates !== 'object') {
    throw new HttpsError('invalid-argument', 'Registration updates are required.');
  }

  const name = (updates.name || '').trim();
  if (!name) {
    throw new HttpsError('invalid-argument', 'Attendee name is required.');
  }

  const email = normalizeEmail(updates.email);
  if (!email || !email.includes('@')) {
    throw new HttpsError('invalid-argument', 'A valid attendee email is required.');
  }

  const role = requireEnumValue(updates.role, Object.values(AttendeeRole), 'attendee role');
  const attendance = requireEnumValue(
    updates.attendance,
    Object.values(AttendanceType),
    'attendance mode',
  );
  const status = requireEnumValue(
    updates.status,
    Object.values(EventRegistrationStatus),
    'registration status',
  );
  const paymentMethod = requireEnumValue(
    updates.paymentMethod,
    Object.values(RegistrationPaymentMethod),
    'payment method',
  );
  const paymentChoice = requireEnumValue(
    updates.paymentChoice,
    Object.values(PaymentChoice),
    'payment choice',
  );
  const pricingTierType = requireEnumValue(
    updates.pricingTierType,
    Object.values(PricingTierType),
    'pricing tier',
  );

  const totalPriceCents = requireNonNegCents(updates.totalPriceCents, 'Total price');
  const depositPaidCents = requireNonNegCents(updates.depositPaidCents, 'Deposit paid');
  const amountPaidCents = requireNonNegCents(updates.amountPaidCents, 'Amount paid');
  const amountDueCents = requireNonNegCents(updates.amountDueCents, 'Amount due');

  const rawCurrency = (updates.currency || existing.currency || 'usd').trim().toLowerCase();
  if (!/^[a-z]{3}$/.test(rawCurrency)) {
    throw new HttpsError('invalid-argument', 'Currency must be a 3-letter ISO code.');
  }

  return {
    ...existing,
    name,
    email,
    phone: (updates.phone || '').trim(),
    notes: (updates.notes || '').trim(),
    memberDocId: (updates.memberDocId || '').trim(),
    memberId: (updates.memberId || '').trim(),
    studentLevel: (updates.studentLevel || '').trim(),
    applicationLevel: (updates.applicationLevel || '').trim(),
    role,
    attendance,
    optionId: (updates.optionId || '').trim(),
    optionLabel: (updates.optionLabel || '').trim(),
    selectedSuboptions: normalizeStringArray(updates.selectedSuboptions),
    selectedAddOnIds: normalizeStringArray(updates.selectedAddOnIds),
    selectedAddOnLabels: normalizeStringArray(updates.selectedAddOnLabels),
    autoGrantedAddOnIds: normalizeStringArray(updates.autoGrantedAddOnIds),
    hasVideoAccess: Boolean(updates.hasVideoAccess),
    capacityUsage: normalizeCapacityMap(updates.capacityUsage),
    status,
    paymentMethod,
    paymentChoice,
    pricingTierType,
    totalPriceCents,
    depositPaidCents,
    amountPaidCents,
    amountDueCents,
    currency: rawCurrency,
    paidInFullOffline: Boolean(updates.paidInFullOffline),
    paidAt: (updates.paidAt || '').trim(),
    questionResponses: normalizeAdminQuestionResponses(updates.questionResponses),
    lastUpdated: nowIso,
  };
}

export const adminUpdateEventRegistration = onCall<
  AdminUpdateEventRegistrationRequest,
  Promise<AdminUpdateEventRegistrationResult>
>({ cors: allowedOrigins }, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'User must be authenticated.');
  }

  const callerEmail = verifiedAuthEmail(request);
  if (!callerEmail) {
    throw new HttpsError('unauthenticated', 'User must be authenticated with a verified email.');
  }

  const { eventId, registrationId, updates } = request.data || {};
  if (
    typeof eventId !== 'string' ||
    !eventId.trim() ||
    typeof registrationId !== 'string' ||
    !registrationId.trim()
  ) {
    throw new HttpsError('invalid-argument', 'eventId and registrationId are required.');
  }

  const db = admin.firestore();
  const aclSnap = await db.collection(FirestoreCollection.Acl).doc(callerEmail).get();
  const acl = aclSnap.data() as ACL | undefined;
  if (acl?.isAdmin !== true) {
    throw new HttpsError(
      'permission-denied',
      'Only HQ administrators are authorized to edit event registrations.',
    );
  }

  const cleanEventId = eventId.trim();
  const cleanRegId = registrationId.trim();
  const eventRef = db.collection(FirestoreCollection.Events).doc(cleanEventId);
  const regRef = eventRef.collection(FirestoreSubcollection.Registrations).doc(cleanRegId);
  const nowIso = new Date().toISOString();

  let updatedRegistration: EventRegistration | null = null;
  let loadedRules: EventPricingRules | null = null;

  await db.runTransaction(async (tx) => {
    const [txEventSnap, txRegSnap] = await Promise.all([tx.get(eventRef), tx.get(regRef)]);
    if (!txRegSnap.exists) {
      throw new HttpsError('not-found', 'Registration not found.');
    }

    const freshExisting = firestoreDocToEventRegistration(txRegSnap);
    const freshEvent = txEventSnap.exists ? firestoreDocToIlcEvent(txEventSnap) : null;
    const productId = freshEvent?.productId || freshExisting.productId || '';
    const prodRef = productId
      ? db.collection(FirestoreCollection.Products).doc(productId)
      : null;
    const txProdSnap = prodRef ? await tx.get(prodRef) : null;
    const freshProduct =
      txProdSnap && txProdSnap.exists ? firestoreDocToProduct(txProdSnap) : null;

    if (freshProduct) {
      loadedRules = resolveEffectiveRulesAndCapacities(freshProduct, freshEvent).rules;
    }

    const nextReg = buildAdminUpdatedRegistration(freshExisting, updates, nowIso);
    updatedRegistration = nextReg;

    // 1. Update canonical registration record
    tx.set(regRef, nextReg);

    // 2. Sync /members/{memberDocId}/registrations/{registrationId} mirror (and remove old if re-linked)
    const prevMemberDocId = (freshExisting.memberDocId || '').trim();
    const nextMemberDocId = (nextReg.memberDocId || '').trim();
    if (prevMemberDocId && prevMemberDocId !== nextMemberDocId) {
      const oldMemberRegRef = db
        .collection(FirestoreCollection.Members)
        .doc(prevMemberDocId)
        .collection(FirestoreSubcollection.Registrations)
        .doc(cleanRegId);
      tx.delete(oldMemberRegRef);
    }
    if (nextMemberDocId) {
      const nextMemberRegRef = db
        .collection(FirestoreCollection.Members)
        .doc(nextMemberDocId)
        .collection(FirestoreSubcollection.Registrations)
        .doc(cleanRegId);
      tx.set(nextMemberRegRef, nextReg);
    }

    // 3. Adjust inPersonRegistrationsCount & capacityCounts immediately on event + product
    const effectiveCapacities: EventCapacity[] =
      freshEvent && freshEvent.capacities.length > 0
        ? freshEvent.capacities
        : freshProduct?.pricingRules.capacities ?? [];

    const wasActive = isRegistrationActiveForCapacity(freshExisting);
    const willBeActive = isRegistrationActiveForCapacity(nextReg);
    const prevHeld = wasActive
      ? computeEffectiveCapacityUsage(freshExisting, effectiveCapacities)
      : {};
    const nextHeld = willBeActive
      ? computeEffectiveCapacityUsage(nextReg, effectiveCapacities)
      : {};

    const wasInPerson =
      wasActive &&
      (freshExisting.attendance === AttendanceType.InPerson ||
        freshExisting.attendance === AttendanceType.InPersonAndOnline);
    const willBeInPerson =
      willBeActive &&
      (nextReg.attendance === AttendanceType.InPerson ||
        nextReg.attendance === AttendanceType.InPersonAndOnline);
    const inPersonDelta = (willBeInPerson ? 1 : 0) - (wasInPerson ? 1 : 0);

    if (txEventSnap.exists && freshEvent) {
      const nextEventCapCounts = computeAdminCapacityCounts(
        effectiveCapacities,
        freshEvent.capacityCounts,
        prevHeld,
        nextHeld,
      );
      tx.update(eventRef, {
        capacityCounts: nextEventCapCounts,
        inPersonRegistrationsCount: Math.max(
          0,
          (freshEvent.inPersonRegistrationsCount ?? 0) + inPersonDelta,
        ),
        lastUpdated: FieldValue.serverTimestamp(),
      });
    }

    if (prodRef && txProdSnap?.exists && freshProduct) {
      const nextProdCapCounts = computeAdminCapacityCounts(
        effectiveCapacities,
        freshProduct.capacityCounts,
        prevHeld,
        nextHeld,
      );
      tx.update(prodRef, {
        capacityCounts: nextProdCapCounts,
        inPersonRegistrationsCount: Math.max(
          0,
          freshProduct.inPersonRegistrationsCount + inPersonDelta,
        ),
        lastUpdated: FieldValue.serverTimestamp(),
      });
    }
  });

  const saved = updatedRegistration!;

  // 4. Provision catalog VOD grants if active & not unpaid at door
  if (
    loadedRules &&
    isRegistrationActiveForCapacity(saved) &&
    !isRegistrationPendingInPerson(saved) &&
    saved.selectedAddOnIds.length > 0
  ) {
    try {
      await provisionAddOnCatalogGrants(
        db,
        loadedRules,
        saved.selectedAddOnIds,
        saved.memberDocId,
        saved.email,
        cleanRegId,
      );
    } catch (grantErr) {
      logger.warn('Failed to provision catalog VOD grants on adminUpdateEventRegistration', {
        eventId: cleanEventId,
        registrationId: cleanRegId,
        grantErr,
      });
    }
  }

  logger.info('adminUpdateEventRegistration updated registration', {
    eventId: cleanEventId,
    registrationId: cleanRegId,
    adminEmail: callerEmail,
    status: saved.status,
    attendance: saved.attendance,
  });

  return {
    success: true,
    registration: saved,
  };
});
