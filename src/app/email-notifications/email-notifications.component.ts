import { Component, inject, signal, linkedSignal, computed, effect, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService } from '../firebase-state.service';
import { RoutingService } from '../routing.service';
import { AppPathPatterns, Views } from '../app.config';
import { SpinnerComponent } from '../spinner/spinner.component';
import { MarkdownEditor, EditorChip, MarkdownFeature } from '../markdown-editor/markdown-editor';
import { IconComponent } from '../icons/icon.component';
import { MemberSelectorComponent } from '../member-selector/member-selector';
import { PasswordSetupComponent } from '../inline-auth/password-setup.component';
import { Member } from '../../../functions/src/data-model/members';
import {
  IlcEvent,
  EventStatus,
  resolveEventDates,
  formatEventDigestItemContext,
  initEvent,
  EventDigestItemContext,
  EventDigestAttendanceLabel,
  EventDigestPriceLabel,
  EventDigestOverallContext,
} from '../../../functions/src/data-model/events';
import { EmailTemplates, initEmailTemplates } from '../../../functions/src/data-model/content-cache';
import {
  MailQueueDoc,
  MailSendingStatus,
  MailDeliveryState,
  TransactionalEmailKey,
  ALL_TRANSACTIONAL_EMAIL_KEYS,
  resolveNotificationStatus,
} from '../../../functions/src/data-model/mail';
import {
  findUnsupportedEmailMarkdown,
  SUPPORTED_EMAIL_MARKDOWN,
  markdownToHtml,
  formatTemplate,
} from '../../../functions/src/email-markdown';

export type TemplateCategory = 'settings' | 'test' | 'onboarding' | 'purchases' | 'gradings' | 'digest' | 'logs';
export type OnboardingSubtype = 'member' | 'instructor';
export type PurchaseSubtype = 'order' | 'event' | 'vod' | 'vod-gift' | 'vod-access' | 'grading' | 'subscription';
export type GradingSubtype = 'request' | 'accepted' | 'declined' | 'passed' | 'not-passed';
export type TestEmailType = 'ping' | 'welcome' | 'order' | 'digest' | 'grading';

export interface TestEmailReplacements {
  name: string;
  email: string;
  memberId: string;
  instructorId: string;
  appBase: string;
  instructorSopUrl: string;
  orderNumber: string;
  orderUrl: string;
  orderDate: string;
  amount: string;
  currency: string;
  itemsSummary: string;
  receiptUrl: string;
  eventTitle: string;
  eventUrl: string;
  eventDates: string;
  eventLocation: string;
  attendanceType: string;
  onlineJoiningLink: string;
  specialInstructions: string;
  videoTitle: string;
  videoUrl: string;
  giverName: string;
  giftMessage: string;
  message: string;
  studentName: string;
  instructorName: string;
  notes: string;
  gradingLevel: string;
  gradingEventName: string;
  gradingDate: string;
  gradingUrl: string;
  planName: string;
  planUrl: string;
  renewalDate: string;
  nextRenewalDate: string;
  period: string;
  eventsCount: string;
  calendarUrl: string;
  preferencesUrl: string;
  unsubscribeUrl: string;
  [key: string]: string;
}

export const DEFAULT_PING_SUBJECT = '[Test] I Liq Chuan Email Verification';
export const DEFAULT_PING_BODY =
  'Hello **{name}**,\n\nThis is a test verification email from the I Liq Chuan system.\n\nAll systems operational.\n\nBest regards,\n[I Liq Chuan Association]({appBase})';

const VALID_CATEGORIES: TemplateCategory[] = ['settings', 'test', 'onboarding', 'purchases', 'gradings', 'digest', 'logs'];
const VALID_ONBOARDING_SUBTYPES: OnboardingSubtype[] = ['member', 'instructor'];
const VALID_PURCHASE_SUBTYPES: PurchaseSubtype[] = ['order', 'event', 'vod', 'vod-gift', 'vod-access', 'grading', 'subscription'];
const VALID_GRADING_SUBTYPES: GradingSubtype[] = ['request', 'accepted', 'declined', 'passed', 'not-passed'];

export interface NotificationControlItem {
  key: TransactionalEmailKey;
  label: string;
  description: string;
  category: 'onboarding' | 'purchases' | 'gradings' | 'digest' | 'support';
  hasTemplate?: boolean;
}

export interface NotificationControlGroup {
  category: 'onboarding' | 'purchases' | 'gradings' | 'digest' | 'support';
  title: string;
  description: string;
  items: NotificationControlItem[];
}

/** Lower-case word used when describing a status in a sentence. */
export function mailStatusWord(status: MailSendingStatus): string {
  if (status === MailSendingStatus.Active) return 'active';
  if (status === MailSendingStatus.Paused) return 'paused';
  return 'off';
}

/** How many exceptions to name before falling back to "and N more". */
const MAX_LISTED_STATUS_EXCEPTIONS = 3;

export const NOTIFICATION_CONTROL_GROUPS: NotificationControlGroup[] = [
  {
    category: 'onboarding',
    title: 'Onboarding Notifications',
    description: 'Welcome and activation emails for new members and instructors.',
    items: [
      {
        key: TransactionalEmailKey.MembershipActivated,
        label: 'New Member Welcome',
        description: 'Sent when a new member is activated with member ID and portal links.',
        category: 'onboarding',
      },
      {
        key: TransactionalEmailKey.InstructorLicenseActivated,
        label: 'New Instructor Welcome',
        description: 'Sent when an instructor license is issued or renewed with SOP guidelines.',
        category: 'onboarding',
      },
      {
        key: TransactionalEmailKey.StudentSelectedInstructor,
        label: 'Student Selected Instructor',
        description: 'Sent to an instructor when a student selects them as primary instructor.',
        category: 'onboarding',
      },
      {
        key: TransactionalEmailKey.StudentSelectedSchool,
        label: 'Student Joined School',
        description: 'Sent to school owners and managers when a student selects their school.',
        category: 'onboarding',
      },
      {
        key: TransactionalEmailKey.StudentMembershipActivated,
        label: 'Student Membership Activated',
        description: 'Sent to a student’s primary instructor and school leaders when membership activates.',
        category: 'onboarding',
      },
    ],
  },
  {
    category: 'purchases',
    title: 'Purchases & Orders',
    description: 'Receipts and confirmations for merchandise, event registrations, and digital content.',
    items: [
      {
        key: TransactionalEmailKey.OrderConfirmation,
        label: 'Store Order Confirmation',
        description: 'Sent to customers immediately after a store order is placed.',
        category: 'purchases',
      },
      {
        key: TransactionalEmailKey.EventRegistrationConfirmation,
        label: 'Event Registration Confirmation',
        description: 'Sent to attendees upon registering for a workshop or seminar.',
        category: 'purchases',
      },
      {
        key: TransactionalEmailKey.VodPurchaseConfirmation,
        label: 'Video on Demand (VOD) Purchase',
        description: 'Sent when a member purchases streaming video access.',
        category: 'purchases',
      },
      {
        key: TransactionalEmailKey.VodGiftReceived,
        label: 'VOD Gift Received',
        description: 'Sent to gift recipients with a direct link to access gifted video content.',
        category: 'purchases',
      },
      {
        key: TransactionalEmailKey.VodAccessGranted,
        label: 'VOD Access Granted (Admin)',
        description: 'Sent when an admin grants video access and chooses to notify the recipient.',
        category: 'purchases',
      },
      {
        key: TransactionalEmailKey.GradingPaymentConfirmation,
        label: 'Grading Payment Confirmation',
        description: 'Sent upon successful payment for an upcoming grading examination.',
        category: 'purchases',
      },
      {
        key: TransactionalEmailKey.SubscriptionRenewal,
        label: 'Subscription Renewal',
        description: 'Sent when an annual or recurring membership subscription renews.',
        category: 'purchases',
      },
    ],
  },
  {
    category: 'gradings',
    title: 'Grading Notifications',
    description: 'Workflow updates for grading requests, instructor reviews, and examination outcomes.',
    items: [
      {
        key: TransactionalEmailKey.GradingRequestReceived,
        label: 'Grading Request Received',
        description: 'Sent to the instructor when a student submits a new grading application.',
        category: 'gradings',
      },
      {
        key: TransactionalEmailKey.GradingRequestAccepted,
        label: 'Grading Request Accepted',
        description: 'Sent to the student when their instructor approves their grading request.',
        category: 'gradings',
      },
      {
        key: TransactionalEmailKey.GradingRequestDeclined,
        label: 'Grading Request Declined',
        description: 'Sent to the student if their instructor declines or requests postponement.',
        category: 'gradings',
      },
      {
        key: TransactionalEmailKey.GradingPassed,
        label: 'Grading Passed',
        description: 'Sent to the student celebrating their successful grading advancement.',
        category: 'gradings',
      },
      {
        key: TransactionalEmailKey.GradingNotPassed,
        label: 'Feedback / Not Passed',
        description: 'Sent to the student with constructive instructor feedback and areas to improve.',
        category: 'gradings',
      },
    ],
  },
  {
    category: 'digest',
    title: 'Event Digests',
    description: 'Scheduled automated roundups of upcoming association workshops and events.',
    items: [
      {
        key: TransactionalEmailKey.EventDigestOverall,
        label: 'Upcoming Event Digest',
        description: 'Periodic digest of upcoming seminars and training opportunities sent to opted-in members.',
        category: 'digest',
      },
    ],
  },
  {
    category: 'support',
    title: 'Support Inbox',
    description: 'Two-way email replies and confirmations sent from the portal Support Inbox.',
    items: [
      {
        key: TransactionalEmailKey.SupportAdminReply,
        label: 'Support Team Replies',
        description: 'Threaded email copies of admin replies posted in the Support Inbox.',
        category: 'support',
        hasTemplate: false,
      },
      {
        key: TransactionalEmailKey.SupportThreadReceived,
        label: 'Support Request Confirmations',
        description: 'Confirmation emails sent when a member or guest submits a new support request.',
        category: 'support',
        hasTemplate: false,
      },
    ],
  },
];

/** Human readable label for every transactional email key. */
export const NOTIFICATION_LABELS_BY_KEY: ReadonlyMap<string, string> = new Map(
  NOTIFICATION_CONTROL_GROUPS.flatMap((group) => group.items.map((item) => [item.key as string, item.label] as const)),
);

@Component({
  selector: 'app-email-notifications',
  standalone: true,
  imports: [CommonModule, FormsModule, SpinnerComponent, MarkdownEditor, IconComponent, MemberSelectorComponent, PasswordSetupComponent],
  templateUrl: './email-notifications.component.html',
  styleUrl: './email-notifications.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class EmailNotificationsComponent {
  dataManager = inject(DataManagerService);
  firebaseState = inject(FirebaseStateService);
  routingService: RoutingService<AppPathPatterns> = inject(RoutingService);

  private viewSignals = this.routingService.signals[Views.AppNotificationSettings];
  readonly MailDeliveryState = MailDeliveryState;

  // Derive active category from the URL `tab` query param, with fallback to 'settings'
  activeCategory = computed<TemplateCategory>(() => {
    const tab = this.viewSignals.urlParams.tab();
    if (tab && VALID_CATEGORIES.includes(tab as TemplateCategory)) {
      return tab as TemplateCategory;
    }
    if (this.viewSignals.urlParams.mailId()) {
      return 'logs';
    }
    return 'settings';
  });

  // Derive active purchase subtype from URL `subtab` query param, with fallback to 'order'
  activePurchaseSubtype = computed<PurchaseSubtype>(() => {
    const subtab = this.viewSignals.urlParams.subtab();
    if (subtab && VALID_PURCHASE_SUBTYPES.includes(subtab as PurchaseSubtype)) {
      return subtab as PurchaseSubtype;
    }
    return 'order';
  });

  // Derive active onboarding subtype from URL `subtab` query param, with fallback to 'member'
  activeOnboardingSubtype = computed<OnboardingSubtype>(() => {
    const subtab = this.viewSignals.urlParams.subtab();
    if (subtab && VALID_ONBOARDING_SUBTYPES.includes(subtab as OnboardingSubtype)) {
      return subtab as OnboardingSubtype;
    }
    return 'member';
  });

  // Derive active grading subtype from URL `subtab` query param, with fallback to 'request'
  activeGradingSubtype = computed<GradingSubtype>(() => {
    const subtab = this.viewSignals.urlParams.subtab();
    if (subtab && VALID_GRADING_SUBTYPES.includes(subtab as GradingSubtype)) {
      return subtab as GradingSubtype;
    }
    return 'request';
  });

  // Placeholder tokens each template supports with human-readable descriptions.
  // Kept in lock-step with backend substitution keys.
  readonly memberChips: EditorChip[] = [
    { token: '{name}', description: "Recipient's full name" },
    { token: '{memberId}', description: 'Official ILC Member ID' },
    { token: '{email}', description: "Recipient's email address" },
    { token: '{unsubscribeUrl}', description: 'Direct one-click unsubscribe link' },
    { token: '{preferencesUrl}', description: 'Link to notification preferences' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly instructorChips: EditorChip[] = [
    { token: '{name}', description: "Recipient's full name" },
    { token: '{memberId}', description: 'Official ILC Member ID' },
    { token: '{instructorId}', description: 'Official Instructor ID' },
    { token: '{email}', description: "Recipient's email address" },
    { token: '{instructorSopUrl}', description: 'Link to Instructor SOP' },
    { token: '{unsubscribeUrl}', description: 'Direct one-click unsubscribe link' },
    { token: '{preferencesUrl}', description: 'Link to notification preferences' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly orderChips: EditorChip[] = [
    { token: '{name}', description: "Customer's full name" },
    { token: '{orderNumber}', description: 'Order or invoice number' },
    { token: '{orderUrl}', description: 'Direct link to member order page' },
    { token: '{orderDate}', description: 'Date order was placed' },
    { token: '{amount}', description: 'Total amount paid' },
    { token: '{currency}', description: 'Currency code (e.g. USD)' },
    { token: '{itemsSummary}', description: 'Itemized list of items' },
    { token: '{receiptUrl}', description: 'Link to receipt / invoice' },
    { token: '{unsubscribeUrl}', description: 'Direct one-click unsubscribe link' },
    { token: '{preferencesUrl}', description: 'Link to notification preferences' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly eventRegChips: EditorChip[] = [
    { token: '{name}', description: "Attendee's full name" },
    { token: '{eventTitle}', description: 'Workshop or event title' },
    { token: '{eventUrl}', description: 'Direct link to event page' },
    { token: '{orderDate}', description: 'Date of payment / registration' },
    { token: '{orderNumber}', description: 'Order or registration ID' },
    { token: '{orderUrl}', description: 'Direct link to member order page' },
    { token: '{eventDates}', description: 'Event dates' },
    { token: '{eventLocation}', description: 'Event venue or Online' },
    { token: '{attendanceType}', description: 'In-Person, Online, or Both' },
    { token: '{onlineJoiningLink}', description: 'Online meeting or Zoom link' },
    { token: '{specialInstructions}', description: 'Instructions from organizer' },
    { token: '{amount}', description: 'Registration fee paid' },
    { token: '{receiptUrl}', description: 'Link to receipt' },
    { token: '{unsubscribeUrl}', description: 'Direct one-click unsubscribe link' },
    { token: '{preferencesUrl}', description: 'Link to notification preferences' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly vodChips: EditorChip[] = [
    { token: '{name}', description: "Member's full name" },
    { token: '{videoTitle}', description: 'Title of the Video on Demand' },
    { token: '{videoUrl}', description: 'Direct link to watch video' },
    { token: '{orderDate}', description: 'Date of payment' },
    { token: '{orderNumber}', description: 'Order ID' },
    { token: '{orderUrl}', description: 'Direct link to member order page' },
    { token: '{amount}', description: 'Purchase price paid' },
    { token: '{receiptUrl}', description: 'Link to receipt' },
    { token: '{unsubscribeUrl}', description: 'Direct one-click unsubscribe link' },
    { token: '{preferencesUrl}', description: 'Link to notification preferences' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly vodGiftChips: EditorChip[] = [
    { token: '{name}', description: "Recipient's full name" },
    { token: '{giverName}', description: "Sender / giver's name" },
    { token: '{videoTitle}', description: 'Title of gifted video or series' },
    { token: '{videoUrl}', description: 'Direct link to watch video' },
    { token: '{giftMessage}', description: 'Personal gift note from sender' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly vodAccessChips: EditorChip[] = [
    { token: '{name}', description: "Recipient's full name" },
    { token: '{videoTitle}', description: 'Title of the video or series' },
    { token: '{videoUrl}', description: 'Direct link to watch video' },
    { token: '{message}', description: 'Message written by the granting admin' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly gradingChips: EditorChip[] = [
    { token: '{name}', description: "Student's full name" },
    { token: '{memberId}', description: "Student's Member ID" },
    { token: '{gradingLevel}', description: 'Grading curriculum level' },
    { token: '{gradingEventName}', description: 'Grading event or session name' },
    { token: '{gradingDate}', description: 'Date of grading examination' },
    { token: '{amount}', description: 'ILC HQ grading fee paid' },
    { token: '{gradingUrl}', description: 'Direct link to grading page' },
    { token: '{orderNumber}', description: 'Order reference number' },
    { token: '{orderUrl}', description: 'Direct link to member order page' },
    { token: '{unsubscribeUrl}', description: 'Direct one-click unsubscribe link' },
    { token: '{preferencesUrl}', description: 'Link to notification preferences' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly gradingRequestChips: EditorChip[] = [
    { token: '{name}', description: "Instructor's full name" },
    { token: '{studentName}', description: "Student's full name" },
    { token: '{gradingLevel}', description: 'Grading curriculum level' },
    { token: '{gradingEventName}', description: 'Event or session name' },
    { token: '{gradingUrl}', description: 'Link to review grading request' },
    { token: '{unsubscribeUrl}', description: 'Direct one-click unsubscribe link' },
    { token: '{preferencesUrl}', description: 'Link to notification preferences' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly gradingAcceptedChips: EditorChip[] = [
    { token: '{name}', description: "Student's full name" },
    { token: '{instructorName}', description: "Instructor's full name" },
    { token: '{gradingLevel}', description: 'Grading curriculum level' },
    { token: '{gradingEventName}', description: 'Event or session name' },
    { token: '{gradingDate}', description: 'Grading date' },
    { token: '{gradingUrl}', description: 'Link to grading portal' },
    { token: '{unsubscribeUrl}', description: 'Direct one-click unsubscribe link' },
    { token: '{preferencesUrl}', description: 'Link to notification preferences' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly gradingDeclinedChips: EditorChip[] = [
    { token: '{name}', description: "Student's full name" },
    { token: '{instructorName}', description: "Instructor's full name" },
    { token: '{gradingLevel}', description: 'Grading curriculum level' },
    { token: '{notes}', description: 'Instructor notes explaining decline' },
    { token: '{gradingUrl}', description: 'Link to select another instructor' },
    { token: '{unsubscribeUrl}', description: 'Direct one-click unsubscribe link' },
    { token: '{preferencesUrl}', description: 'Link to notification preferences' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly gradingPassedChips: EditorChip[] = [
    { token: '{name}', description: "Student's full name" },
    { token: '{gradingLevel}', description: 'Grading curriculum level' },
    { token: '{gradingEventName}', description: 'Event or session name' },
    { token: '{notes}', description: 'Examiner feedback & congratulations notes' },
    { token: '{gradingUrl}', description: 'Link to digital passbook' },
    { token: '{unsubscribeUrl}', description: 'Direct one-click unsubscribe link' },
    { token: '{preferencesUrl}', description: 'Link to notification preferences' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly gradingNotPassedChips: EditorChip[] = [
    { token: '{name}', description: "Student's full name" },
    { token: '{gradingLevel}', description: 'Grading curriculum level' },
    { token: '{gradingEventName}', description: 'Event or session name' },
    { token: '{notes}', description: 'Examiner guidance and feedback' },
    { token: '{gradingUrl}', description: 'Link to follow-up grading' },
    { token: '{unsubscribeUrl}', description: 'Direct one-click unsubscribe link' },
    { token: '{preferencesUrl}', description: 'Link to notification preferences' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly subscriptionChips: EditorChip[] = [
    { token: '{name}', description: "Subscriber's full name" },
    { token: '{planName}', description: 'Subscription plan name' },
    { token: '{planUrl}', description: 'Direct link to subscription page' },
    { token: '{orderNumber}', description: 'Order reference number' },
    { token: '{orderUrl}', description: 'Direct link to member order page' },
    { token: '{amount}', description: 'Renewal price paid' },
    { token: '{renewalDate}', description: 'Date of current renewal' },
    { token: '{receiptUrl}', description: 'Link to receipt' },
    { token: '{unsubscribeUrl}', description: 'Direct one-click unsubscribe link' },
    { token: '{preferencesUrl}', description: 'Link to notification preferences' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly digestOverallChips: EditorChip[] = [
    { token: '{name}', description: "Recipient's full name" },
    { token: '{period}', description: 'Digest period (e.g. the next 3 months)' },
    { token: '{eventsCount}', description: 'Number of upcoming events' },
    { token: '{eventsList}', description: 'Compiled Markdown list of upcoming events' },
    { token: '{calendarUrl}', description: 'Link to full events calendar' },
    { token: '{unsubscribeUrl}', description: 'Direct one-click unsubscribe link' },
    { token: '{preferencesUrl}', description: 'Link to update notification preferences' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly digestItemChips: EditorChip[] = [
    { token: '{eventTitle}', description: 'Workshop or event title' },
    { token: '{eventDetailsUrl}', description: 'Direct link to event page' },
    { token: '{eventDates}', description: 'Formatted event dates' },
    { token: '{eventLocation}', description: 'Event venue or online notation' },
    { token: '{attendanceType}', description: 'In-Person, Online, or Both' },
    { token: '{eventInstructors}', description: 'Names of event instructors' },
    { token: '{eventPrice}', description: 'Event price or free' },
    { token: '{eventSummary}', description: 'Short summary or description' },
    { token: '{appBase}', description: 'Application base URL' },
  ];

  readonly bodyFeatures: MarkdownFeature[] = ['bold', 'link'];
  readonly supportedMarkdown = SUPPORTED_EMAIL_MARKDOWN;

  templates = linkedSignal<EmailTemplates>(() =>
    this.dataManager.emailTemplates() || initEmailTemplates()
  );

  // Markdown validation warnings
  memberBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().membershipActivatedBody || '')
  );
  instructorBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().instructorLicenseActivatedBody || '')
  );
  orderBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().orderConfirmationBody || '')
  );
  eventRegBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().eventRegistrationConfirmationBody || '')
  );
  vodBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().vodPurchaseConfirmationBody || '')
  );
  vodGiftBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().vodGiftReceivedBody || '')
  );
  vodAccessBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().vodAccessGrantedBody || '')
  );
  gradingBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().gradingPaymentConfirmationBody || '')
  );
  gradingRequestReceivedBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().gradingRequestReceivedBody || '')
  );
  gradingRequestAcceptedBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().gradingRequestAcceptedBody || '')
  );
  gradingRequestDeclinedBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().gradingRequestDeclinedBody || '')
  );
  gradingPassedBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().gradingPassedBody || '')
  );
  gradingNotPassedBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().gradingNotPassedBody || '')
  );
  subscriptionBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().subscriptionRenewalBody || '')
  );
  digestOverallBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().eventDigestOverallBody || '')
  );
  digestItemTemplateWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.templates().eventDigestItemTemplate || '')
  );

  // Test Email Sender state
  testEmailType = signal<TestEmailType>('ping');
  selectedTestMemberId = signal<string>('');
  selectedTestMember = signal<Member | null>(null);
  testRecipient = signal<string>('');
  testSubject = signal<string>(DEFAULT_PING_SUBJECT);
  testBodyMarkdown = signal<string>(DEFAULT_PING_BODY);
  isSendingTest = signal(false);
  testResult = signal<{
    success?: boolean;
    simulated?: boolean;
    messageId?: string;
    error?: string;
    docId?: string;
  } | null>(null);

  setTestEmailType(type: TestEmailType) {
    this.testEmailType.set(type);
  }

  resetPingTemplate() {
    this.testSubject.set(DEFAULT_PING_SUBJECT);
    this.testBodyMarkdown.set(DEFAULT_PING_BODY);
  }

  testBodyWarnings = computed(() =>
    findUnsupportedEmailMarkdown(this.testBodyMarkdown())
  );

  onTestMemberSelected(member: Member | null) {
    this.selectedTestMember.set(member);
    if (member) {
      const email = member.emails?.[0] || member.publicEmail || '';
      if (email) {
        this.testRecipient.set(email);
      }
    }
  }

  onTestMemberIdChange(memberId: string) {
    this.selectedTestMemberId.set(memberId);
    if (!memberId) {
      this.selectedTestMember.set(null);
    } else {
      const member = this.dataManager.getMember(memberId) ?? null;
      if (member) {
        this.onTestMemberSelected(member);
      }
    }
  }

  clearSelectedTestMember() {
    this.selectedTestMemberId.set('');
    this.selectedTestMember.set(null);
  }

  // Sample data fallback for when no upcoming events exist in cache or offline
  private readonly sampleDigestEvents: IlcEvent[] = [
    {
      ...initEvent(),
      docId: 'sample-retreat',
      title: 'Zhong Xin Dao Summer Retreat',
      start: '2026-07-15',
      end: '2026-07-20',
      location: 'Fishkill, NY, USA',
      status: EventStatus.Listed,
      ownerName: 'Grandmaster Sam F.S. Chin, Master Hsin Chin',
      productId: 'prod-retreat',
      descriptionMarkdown: 'Intensive 5-day retreat focusing on the 21 Form and spinning hands applications.',
    },
    {
      ...initEvent(),
      docId: 'sample-workshop',
      title: 'European Instructors Workshop & Grading',
      start: '2026-08-08',
      end: '2026-08-10',
      location: 'Vienna, Austria',
      status: EventStatus.Listed,
      ownerName: 'Master Joshua Craig',
      productId: 'prod-workshop',
      descriptionMarkdown: 'Specialized seminar for certified instructors and senior students preparing for grading.',
    },
  ];

  /**
   * Resolves real upcoming listed events in the next 3 months from the database,
   * matching the scheduled weekly and monthly cron behavior.
   * If none are found (e.g. offline testing or empty database), falls back to sample events.
   */
  readonly upcomingDigestEvents = computed<EventDigestItemContext[]>(() => {
    const now = new Date();
    const today = now.toISOString().split('T')[0];
    const future = new Date(now);
    future.setMonth(future.getMonth() + 3);
    const maxDate = future.toISOString().split('T')[0];
    const appBase = typeof window !== 'undefined' ? window.location.origin : 'https://app.iliqchuan.com';

    const allEvents = this.dataManager.events.entries();
    const matched: IlcEvent[] = [];

    for (const evt of allEvents) {
      if (evt.status && evt.status !== EventStatus.Listed) {
        continue;
      }
      const { start, end } = resolveEventDates(evt);
      if (start && start <= maxDate && end >= today) {
        matched.push(evt);
      }
    }

    // Sort chronologically ascending by start date
    matched.sort((a, b) => {
      const { start: aStart } = resolveEventDates(a);
      const { start: bStart } = resolveEventDates(b);
      return aStart.localeCompare(bStart);
    });

    const eventsToFormat = matched.length > 0 ? matched : this.sampleDigestEvents;
    return eventsToFormat.map((evt) => formatEventDigestItemContext(evt, appBase));
  });

  getTestReplacements(): TestEmailReplacements {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://app.iliqchuan.com';
    const user = this.firebaseState.user();
    const selMember = this.selectedTestMember();
    const recipientEmail = this.testRecipient().trim() || selMember?.emails?.[0] || selMember?.publicEmail || user?.firebaseUser?.email || 'member@example.com';
    const recipientName = selMember?.name || user?.member?.name || user?.firebaseUser?.displayName || 'Alex Chen';
    const memberId = selMember?.memberId || user?.member?.memberId || 'US402';
    const instructorId = selMember?.instructorId || '101';
    const upcomingEvents = this.upcomingDigestEvents();

    return {
      name: recipientName,
      email: recipientEmail,
      memberId,
      instructorId,
      appBase: origin,
      instructorSopUrl: `${origin}/instructors-area/sop`,
      orderNumber: '1001',
      orderUrl: `${origin}/my-orders`,
      orderDate: new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }),
      amount: '$120.00',
      currency: 'USD',
      itemsSummary: `• [Annual Membership Renewal](${origin}/members-area) — 120.00 USD`,
      receiptUrl: `${origin}/my-orders`,
      eventTitle: 'Zhong Xin Dao Summer Retreat',
      eventUrl: `${origin}/events`,
      eventDates: 'July 15 - July 20, 2026',
      eventLocation: 'Fishkill, NY, USA',
      attendanceType: 'In-Person & Online',
      onlineJoiningLink: 'https://zoom.us/j/123456789',
      specialInstructions: 'Please arrive 15 minutes prior to the first session.',
      videoTitle: '21 Form Detailed Breakdown',
      videoUrl: `${origin}/videos/v-21-form`,
      giverName: 'Sam Chin',
      giftMessage: 'Enjoy this video for your daily practice!',
      message: "You've been given access to **21 Form Detailed Breakdown**.",
      studentName: 'Alex Chen',
      instructorName: 'Master Joshua Craig',
      notes: 'Good execution of basic alignments and 13 points. Keep cultivating relaxation and center line awareness.',
      gradingLevel: 'Student Level 3',
      gradingEventName: 'Annual International Grading Examination',
      gradingDate: 'October 12, 2026',
      gradingUrl: `${origin}/my-gradings`,
      planName: 'Annual Instructor Association Membership',
      planUrl: `${origin}/instructors-area`,
      renewalDate: new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }),
      nextRenewalDate: 'Next billing cycle',
      period: 'the next 3 months',
      eventsCount: String(upcomingEvents.length),
      calendarUrl: `${origin}/events`,
      preferencesUrl: `${origin}/notifications/settings`,
      unsubscribeUrl: `${origin}/unsubscribe?demo=true`,
    };
  }

  testPreviewTo = computed(() => {
    const to = this.testRecipient().trim();
    const selMember = this.selectedTestMember();
    if (selMember?.name) {
      if (to) {
        return `${selMember.name} <${to}>`;
      }
      return `${selMember.name} (no email set)`;
    }
    return to || '(No recipient specified)';
  });

  testPreviewSubject = computed(() => {
    const type = this.testEmailType();
    let raw = '';
    if (type === 'ping') {
      raw = this.testSubject();
    } else if (type === 'welcome') {
      raw = this.templates().membershipActivatedSubject || 'Welcome to the I Liq Chuan Family!';
    } else if (type === 'order') {
      raw = this.templates().orderConfirmationSubject || 'Your I Liq Chuan Order Confirmation ({orderNumber})';
    } else if (type === 'digest') {
      raw = this.templates().eventDigestOverallSubject || 'Upcoming I Liq Chuan Events - {period}';
    } else if (type === 'grading') {
      raw = this.templates().gradingPassedSubject || 'Congratulations! You Passed Your I Liq Chuan Grading ({gradingLevel})';
    }
    return formatTemplate(raw, this.getTestReplacements());
  });

  testPreviewHtml = computed(() => {
    const type = this.testEmailType();
    const replacements = this.getTestReplacements();
    let raw = '';
    if (type === 'ping') {
      raw = this.testBodyMarkdown();
    } else if (type === 'welcome') {
      raw = this.templates().membershipActivatedBody || '';
    } else if (type === 'order') {
      raw = this.templates().orderConfirmationBody || '';
    } else if (type === 'grading') {
      raw = this.templates().gradingPassedBody || '';
    } else if (type === 'digest') {
      const itemTpl = this.templates().eventDigestItemTemplate || '';
      const overallTpl = this.templates().eventDigestOverallBody || '';
      const upcomingEvents = this.upcomingDigestEvents();
      const compiledItems = upcomingEvents
        .map((evt) => formatTemplate(itemTpl, evt))
        .join('\n\n');
      raw = formatTemplate(overallTpl, {
        ...replacements,
        eventsList: compiledItems,
        eventsCount: String(upcomingEvents.length),
      });
    }
    const formatted = formatTemplate(raw, replacements);
    return markdownToHtml(formatted);
  });

  // Rendered previews for Onboarding templates
  memberWelcomePreviewSubject = computed(() => {
    return formatTemplate(this.templates().membershipActivatedSubject || '', this.getTestReplacements());
  });
  memberWelcomePreviewHtml = computed(() => {
    const formatted = formatTemplate(this.templates().membershipActivatedBody || '', this.getTestReplacements());
    return markdownToHtml(formatted);
  });

  instructorWelcomePreviewSubject = computed(() => {
    return formatTemplate(this.templates().instructorLicenseActivatedSubject || '', this.getTestReplacements());
  });
  instructorWelcomePreviewHtml = computed(() => {
    const formatted = formatTemplate(this.templates().instructorLicenseActivatedBody || '', this.getTestReplacements());
    return markdownToHtml(formatted);
  });

  // Rendered previews for Purchases templates
  orderPreviewSubject = computed(() => {
    return formatTemplate(this.templates().orderConfirmationSubject || '', this.getTestReplacements());
  });
  orderPreviewHtml = computed(() => {
    const formatted = formatTemplate(this.templates().orderConfirmationBody || '', this.getTestReplacements());
    return markdownToHtml(formatted);
  });

  eventRegPreviewSubject = computed(() => {
    return formatTemplate(this.templates().eventRegistrationConfirmationSubject || '', this.getTestReplacements());
  });
  eventRegPreviewHtml = computed(() => {
    const formatted = formatTemplate(this.templates().eventRegistrationConfirmationBody || '', this.getTestReplacements());
    return markdownToHtml(formatted);
  });

  vodPreviewSubject = computed(() => {
    return formatTemplate(this.templates().vodPurchaseConfirmationSubject || '', this.getTestReplacements());
  });
  vodPreviewHtml = computed(() => {
    const formatted = formatTemplate(this.templates().vodPurchaseConfirmationBody || '', this.getTestReplacements());
    return markdownToHtml(formatted);
  });

  gradingPreviewSubject = computed(() => {
    return formatTemplate(this.templates().gradingPaymentConfirmationSubject || '', this.getTestReplacements());
  });
  gradingPreviewHtml = computed(() => {
    const formatted = formatTemplate(this.templates().gradingPaymentConfirmationBody || '', this.getTestReplacements());
    return markdownToHtml(formatted);
  });

  // Rendered previews for Gradings templates
  gradingRequestReceivedPreviewSubject = computed(() => {
    return formatTemplate(this.templates().gradingRequestReceivedSubject || '', this.getTestReplacements());
  });
  gradingRequestReceivedPreviewHtml = computed(() => {
    const formatted = formatTemplate(this.templates().gradingRequestReceivedBody || '', this.getTestReplacements());
    return markdownToHtml(formatted);
  });

  gradingRequestAcceptedPreviewSubject = computed(() => {
    return formatTemplate(this.templates().gradingRequestAcceptedSubject || '', this.getTestReplacements());
  });
  gradingRequestAcceptedPreviewHtml = computed(() => {
    const formatted = formatTemplate(this.templates().gradingRequestAcceptedBody || '', this.getTestReplacements());
    return markdownToHtml(formatted);
  });

  gradingRequestDeclinedPreviewSubject = computed(() => {
    return formatTemplate(this.templates().gradingRequestDeclinedSubject || '', this.getTestReplacements());
  });
  gradingRequestDeclinedPreviewHtml = computed(() => {
    const formatted = formatTemplate(this.templates().gradingRequestDeclinedBody || '', this.getTestReplacements());
    return markdownToHtml(formatted);
  });

  gradingPassedPreviewSubject = computed(() => {
    return formatTemplate(this.templates().gradingPassedSubject || '', this.getTestReplacements());
  });
  gradingPassedPreviewHtml = computed(() => {
    const formatted = formatTemplate(this.templates().gradingPassedBody || '', this.getTestReplacements());
    return markdownToHtml(formatted);
  });

  gradingNotPassedPreviewSubject = computed(() => {
    return formatTemplate(this.templates().gradingNotPassedSubject || '', this.getTestReplacements());
  });
  gradingNotPassedPreviewHtml = computed(() => {
    const formatted = formatTemplate(this.templates().gradingNotPassedBody || '', this.getTestReplacements());
    return markdownToHtml(formatted);
  });

  subscriptionPreviewSubject = computed(() => {
    return formatTemplate(this.templates().subscriptionRenewalSubject || '', this.getTestReplacements());
  });
  subscriptionPreviewHtml = computed(() => {
    const formatted = formatTemplate(this.templates().subscriptionRenewalBody || '', this.getTestReplacements());
    return markdownToHtml(formatted);
  });

  digestPreviewSubject = computed(() => {
    return formatTemplate(this.templates().eventDigestOverallSubject || '', this.getTestReplacements());
  });

  isSaving = signal(false);
  statusMessage = signal('');

  // Live combined preview of the two-tier digest
  digestPreviewHtml = computed(() => {
    const tpl = this.templates();
    const overall = tpl.eventDigestOverallBody || '';
    const itemTpl = tpl.eventDigestItemTemplate || '';

    const upcomingEvents = this.upcomingDigestEvents();
    const compiledItems = upcomingEvents
      .map((evt) => formatTemplate(itemTpl, evt))
      .join('\n\n');

    const appBase = typeof window !== 'undefined' ? window.location.origin : 'https://app.iliqchuan.com';
    const compiledOverall = formatTemplate(overall, {
      name: 'Alex Chen',
      period: 'the next 3 months',
      eventsCount: String(upcomingEvents.length),
      eventsList: compiledItems,
      calendarUrl: `${appBase}/events`,
      preferencesUrl: `${appBase}/notifications/settings`,
      appBase,
    });

    return markdownToHtml(compiledOverall);
  });

  updateSubject(field: keyof EmailTemplates, value: string) {
    this.templates.update((t) => ({ ...t, [field]: value }));
  }

  setMemberBody(markdown: string) {
    this.updateBody('membershipActivatedBody', markdown);
  }

  setInstructorBody(markdown: string) {
    this.updateBody('instructorLicenseActivatedBody', markdown);
  }

  setOrderBody(markdown: string) {
    this.updateBody('orderConfirmationBody', markdown);
  }

  setEventRegBody(markdown: string) {
    this.updateBody('eventRegistrationConfirmationBody', markdown);
  }

  setVodBody(markdown: string) {
    this.updateBody('vodPurchaseConfirmationBody', markdown);
  }

  setVodGiftBody(markdown: string) {
    this.updateBody('vodGiftReceivedBody', markdown);
  }

  setVodAccessBody(markdown: string) {
    this.updateBody('vodAccessGrantedBody', markdown);
  }

  setGradingBody(markdown: string) {
    this.updateBody('gradingPaymentConfirmationBody', markdown);
  }

  setGradingRequestReceivedBody(markdown: string) {
    this.updateBody('gradingRequestReceivedBody', markdown);
  }

  setGradingRequestAcceptedBody(markdown: string) {
    this.updateBody('gradingRequestAcceptedBody', markdown);
  }

  setGradingRequestDeclinedBody(markdown: string) {
    this.updateBody('gradingRequestDeclinedBody', markdown);
  }

  setGradingPassedBody(markdown: string) {
    this.updateBody('gradingPassedBody', markdown);
  }

  setGradingNotPassedBody(markdown: string) {
    this.updateBody('gradingNotPassedBody', markdown);
  }

  setSubscriptionBody(markdown: string) {
    this.updateBody('subscriptionRenewalBody', markdown);
  }

  setDigestOverallBody(markdown: string) {
    this.updateBody('eventDigestOverallBody', markdown);
  }

  setDigestItemTemplate(markdown: string) {
    this.updateBody('eventDigestItemTemplate', markdown);
  }

  updateBody(field: keyof EmailTemplates, markdown: string) {
    this.templates.update((t) => ({ ...t, [field]: markdown }));
  }

  async setCategory(cat: TemplateCategory) {
    this.viewSignals.urlParams.tab.set(cat);
    if (cat !== 'logs' && this.viewSignals.urlParams.mailId()) {
      this.viewSignals.urlParams.mailId.set('');
    }
    if (cat === 'logs') {
      await this.loadMailLogs();
    }
  }

  setPurchaseSubtype(subtype: PurchaseSubtype) {
    this.viewSignals.urlParams.subtab.set(subtype);
  }

  setGradingSubtype(subtype: GradingSubtype) {
    this.viewSignals.urlParams.subtab.set(subtype);
  }

  setOnboardingSubtype(subtype: OnboardingSubtype) {
    this.viewSignals.urlParams.subtab.set(subtype);
  }

  openTemplateMenu = signal<string | null>(null);

  toggleTemplateMenu(id: string) {
    if (this.openTemplateMenu() === id) {
      this.openTemplateMenu.set(null);
    } else {
      this.openTemplateMenu.set(id);
    }
  }

  closeTemplateMenu() {
    this.openTemplateMenu.set(null);
  }

  resetTemplateToDefault(key: string) {
    const defaults = initEmailTemplates();
    const current = this.templates();

    switch (key) {
      case 'member':
        this.templates.set({
          ...current,
          membershipActivatedSubject: defaults.membershipActivatedSubject,
          membershipActivatedBody: defaults.membershipActivatedBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'Member Welcome template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'instructor':
        this.templates.set({
          ...current,
          instructorLicenseActivatedSubject: defaults.instructorLicenseActivatedSubject,
          instructorLicenseActivatedBody: defaults.instructorLicenseActivatedBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'Instructor Welcome template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'order':
        this.templates.set({
          ...current,
          orderConfirmationSubject: defaults.orderConfirmationSubject,
          orderConfirmationBody: defaults.orderConfirmationBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'Store Order template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'event':
        this.templates.set({
          ...current,
          eventRegistrationConfirmationSubject: defaults.eventRegistrationConfirmationSubject,
          eventRegistrationConfirmationBody: defaults.eventRegistrationConfirmationBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'Event Registration template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'vod':
        this.templates.set({
          ...current,
          vodPurchaseConfirmationSubject: defaults.vodPurchaseConfirmationSubject,
          vodPurchaseConfirmationBody: defaults.vodPurchaseConfirmationBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'VOD Purchase template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'vod-gift':
        this.templates.set({
          ...current,
          vodGiftReceivedSubject: defaults.vodGiftReceivedSubject,
          vodGiftReceivedBody: defaults.vodGiftReceivedBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'VOD Gift template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'vod-access':
        this.templates.set({
          ...current,
          vodAccessGrantedSubject: defaults.vodAccessGrantedSubject,
          vodAccessGrantedBody: defaults.vodAccessGrantedBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'VOD Access Granted template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'grading':
        this.templates.set({
          ...current,
          gradingPaymentConfirmationSubject: defaults.gradingPaymentConfirmationSubject,
          gradingPaymentConfirmationBody: defaults.gradingPaymentConfirmationBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'Grading Payment template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'grading-request':
        this.templates.set({
          ...current,
          gradingRequestReceivedSubject: defaults.gradingRequestReceivedSubject,
          gradingRequestReceivedBody: defaults.gradingRequestReceivedBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'Grading Request Received template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'grading-accepted':
        this.templates.set({
          ...current,
          gradingRequestAcceptedSubject: defaults.gradingRequestAcceptedSubject,
          gradingRequestAcceptedBody: defaults.gradingRequestAcceptedBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'Grading Request Accepted template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'grading-declined':
        this.templates.set({
          ...current,
          gradingRequestDeclinedSubject: defaults.gradingRequestDeclinedSubject,
          gradingRequestDeclinedBody: defaults.gradingRequestDeclinedBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'Grading Request Declined template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'grading-passed':
        this.templates.set({
          ...current,
          gradingPassedSubject: defaults.gradingPassedSubject,
          gradingPassedBody: defaults.gradingPassedBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'Grading Passed template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'grading-not-passed':
        this.templates.set({
          ...current,
          gradingNotPassedSubject: defaults.gradingNotPassedSubject,
          gradingNotPassedBody: defaults.gradingNotPassedBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'Grading Feedback / Not Passed template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'subscription':
        this.templates.set({
          ...current,
          subscriptionRenewalSubject: defaults.subscriptionRenewalSubject,
          subscriptionRenewalBody: defaults.subscriptionRenewalBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'Subscription Renewal template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'digest-overall':
        this.templates.set({
          ...current,
          eventDigestOverallSubject: defaults.eventDigestOverallSubject,
          eventDigestOverallBody: defaults.eventDigestOverallBody,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'Event Digest Overall template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'digest-item':
        this.templates.set({
          ...current,
          eventDigestItemTemplate: defaults.eventDigestItemTemplate,
        });
        this.statusActionFeedback.set({
          success: true,
          message: 'Event Digest Item template reset to default. Click "Save Changes" to apply.',
        });
        break;
      case 'test-ping':
        this.resetPingTemplate();
        this.statusActionFeedback.set({
          success: true,
          message: 'Test Ping template reset to default.',
        });
        break;
    }
    this.closeTemplateMenu();
    setTimeout(() => {
      this.statusActionFeedback.set(null);
    }, 4000);
  }

  constructor() {
    const userEmail = this.firebaseState.user()?.firebaseUser?.email;
    if (userEmail) {
      this.testRecipient.set(userEmail);
    }
    // Ensure public events are synced so upcoming digest events are available
    if (this.dataManager.events.entries().length === 0) {
      this.dataManager.updateEventsSync().catch(() => {});
    }

    // If the view initializes directly with tab='logs' or mailId is present, load logs immediately
    if (this.viewSignals.urlParams.tab() === 'logs' || this.viewSignals.urlParams.mailId()) {
      this.loadMailLogs();
    }

    // Two-way synchronization between URL parameter `mailId` and `selectedLog`
    effect(() => {
      const tab = this.viewSignals.urlParams.tab();
      const mailId = this.viewSignals.urlParams.mailId();
      if ((tab === 'logs' || (!tab && mailId)) && mailId) {
        if (this.selectedLog()?.docId === mailId) {
          return;
        }
        const existing = this.mailLogs().find((d) => d.docId === mailId);
        if (existing) {
          this.selectedLog.set(existing);
        } else {
          this.dataManager.getMailDoc(mailId).then((item) => {
            if (item && this.viewSignals.urlParams.mailId() === mailId) {
              this.selectedLog.set(item);
            }
          });
        }
      } else if (tab === 'logs' && !mailId && this.selectedLog()) {
        this.selectedLog.set(null);
      }
    });
  }

  setTestBody(markdown: string) {
    this.testBodyMarkdown.set(markdown);
  }

  loadTestSample(preset: 'welcome' | 'order' | 'digest' | 'blank' | 'grading') {
    if (preset === 'blank') {
      this.setTestEmailType('ping');
      this.resetPingTemplate();
    } else {
      this.setTestEmailType(preset);
    }
  }

  async sendTestEmail() {
    const to = this.testRecipient().trim();
    if (!to || !to.includes('@')) {
      this.testResult.set({ success: false, error: 'Please provide a valid recipient email address.' });
      return;
    }

    const type = this.testEmailType();
    let rawSubject = '';
    let rawBodyMarkdown = '';

    if (type === 'ping') {
      rawSubject = this.testSubject().trim();
      rawBodyMarkdown = this.testBodyMarkdown().trim();
      if (!rawSubject) {
        this.testResult.set({ success: false, error: 'Please provide an email subject.' });
        return;
      }
      if (!rawBodyMarkdown) {
        this.testResult.set({ success: false, error: 'Please provide email body text.' });
        return;
      }
    } else if (type === 'welcome') {
      rawSubject = this.templates().membershipActivatedSubject || 'Welcome to the I Liq Chuan Family!';
      rawBodyMarkdown = this.templates().membershipActivatedBody || '';
    } else if (type === 'order') {
      rawSubject = this.templates().orderConfirmationSubject || 'Your I Liq Chuan Order Confirmation ({orderNumber})';
      rawBodyMarkdown = this.templates().orderConfirmationBody || '';
    } else if (type === 'grading') {
      rawSubject = this.templates().gradingPassedSubject || 'Congratulations! You Passed Your I Liq Chuan Grading ({gradingLevel})';
      rawBodyMarkdown = this.templates().gradingPassedBody || '';
    } else if (type === 'digest') {
      rawSubject = this.templates().eventDigestOverallSubject || 'Upcoming I Liq Chuan Events - {period}';
      const itemTpl = this.templates().eventDigestItemTemplate || '';
      const overallTpl = this.templates().eventDigestOverallBody || '';
      const upcomingEvents = this.upcomingDigestEvents();
      const compiledItems = upcomingEvents
        .map((evt) => formatTemplate(itemTpl, evt))
        .join('\n\n');
      rawBodyMarkdown = formatTemplate(overallTpl, {
        eventsList: compiledItems,
        eventsCount: String(upcomingEvents.length),
      });
    }

    const replacements = this.getTestReplacements();
    const subject = formatTemplate(rawSubject, replacements);
    const bodyMarkdown = formatTemplate(rawBodyMarkdown, replacements);

    this.isSendingTest.set(true);
    this.testResult.set(null);

    try {
      const res = await this.dataManager.sendAdminTestEmail({
        to,
        subject,
        bodyMarkdown,
        name: replacements['name'],
        replacements,
      });
      this.testResult.set({
        success: res.success,
        simulated: res.simulated,
        messageId: res.messageId,
        docId: res.docId,
        error: res.error,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.testResult.set({
        success: false,
        error: msg || 'Failed to dispatch test email.',
      });
    } finally {
      this.isSendingTest.set(false);
    }
  }

  async saveTemplates() {
    this.isSaving.set(true);
    this.statusMessage.set('');
    try {
      await this.dataManager.saveEmailTemplates(this.templates());
      this.statusMessage.set('Templates saved successfully.');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.statusMessage.set(`Error: ${msg}`);
    } finally {
      this.isSaving.set(false);
    }
  }

  // --- GLOBAL MAIL SENDING & FINE-GRAINED NOTIFICATION CONTROLS ---
  readonly MailSendingStatus = MailSendingStatus;
  readonly TransactionalEmailKey = TransactionalEmailKey;
  readonly controlGroups = NOTIFICATION_CONTROL_GROUPS;

  mailStatus = computed<MailSendingStatus>(() => {
    const settings = this.dataManager.mailSettings();
    if (settings.status) {
      return settings.status;
    }
    return settings.sendingPaused ? MailSendingStatus.Paused : MailSendingStatus.Off;
  });
  isMailPaused = computed(() => this.mailStatus() === MailSendingStatus.Paused);
  mailSettingsInfo = computed(() => this.dataManager.mailSettings());
  isUpdatingStatus = signal(false);
  isTogglingPause = this.isUpdatingStatus; // alias for backwards compatibility with any template bindings
  isUpdatingKey = signal<string | null>(null);
  statusActionFeedback = signal<{ success: boolean; message: string } | null>(null);
  pauseActionFeedback = this.statusActionFeedback; // alias for backwards compatibility

  notificationStatusCounts = computed(() => {
    const settings = this.dataManager.mailSettings();
    let active = 0;
    let paused = 0;
    let off = 0;
    for (const key of ALL_TRANSACTIONAL_EMAIL_KEYS) {
      const st = resolveNotificationStatus(settings, key);
      if (st === MailSendingStatus.Active) active++;
      else if (st === MailSendingStatus.Paused) paused++;
      else off++;
    }
    return { active, paused, off, total: ALL_TRANSACTIONAL_EMAIL_KEYS.length };
  });

  overallStatusMode = computed<'all-active' | 'all-paused' | 'all-off' | 'mixed'>(() => {
    const counts = this.notificationStatusCounts();
    if (counts.active === counts.total) return 'all-active';
    if (counts.paused === counts.total) return 'all-paused';
    if (counts.off === counts.total) return 'all-off';
    return 'mixed';
  });

  /**
   * Describes a mixed configuration as a dominant status plus the notifications
   * that differ from it, e.g. "All off, except for ...". Null unless mixed.
   */
  mixedStatusDetail = computed(() => {
    if (this.overallStatusMode() !== 'mixed') return null;
    const settings = this.dataManager.mailSettings();
    const counts = this.notificationStatusCounts();
    let base = MailSendingStatus.Off;
    if (counts.active >= counts.paused && counts.active >= counts.off) {
      base = MailSendingStatus.Active;
    } else if (counts.paused >= counts.off && counts.paused >= counts.active) {
      base = MailSendingStatus.Paused;
    }
    const exceptions: { key: TransactionalEmailKey; label: string; statusWord: string }[] = [];
    for (const key of ALL_TRANSACTIONAL_EMAIL_KEYS) {
      const st = resolveNotificationStatus(settings, key);
      if (st === base) continue;
      exceptions.push({
        key,
        label: NOTIFICATION_LABELS_BY_KEY.get(key) ?? key,
        statusWord: mailStatusWord(st),
      });
    }
    const listed = exceptions.slice(0, MAX_LISTED_STATUS_EXCEPTIONS);
    return {
      baseWord: mailStatusWord(base),
      listed,
      hiddenCount: exceptions.length - listed.length,
      exceptionCount: exceptions.length,
    };
  });

  /** One-line version of {@link mixedStatusDetail}, e.g. for the compact banner. */
  mixedStatusSummary = computed(() => {
    const detail = this.mixedStatusDetail();
    if (!detail) return '';
    const names = detail.listed.map((e) => `${e.label} (${e.statusWord})`).join(', ');
    const more = detail.hiddenCount > 0 ? `, and ${detail.hiddenCount} more` : '';
    return `All ${detail.baseWord}, except for ${names}${more}.`;
  });

  getNotificationStatus(key: TransactionalEmailKey): MailSendingStatus {
    const settings = this.dataManager.mailSettings();
    return resolveNotificationStatus(settings, key);
  }

  async setNotificationStatus(key: TransactionalEmailKey, target: MailSendingStatus, label: string) {
    const current = this.getNotificationStatus(key);
    if (target === current) return;

    this.isUpdatingKey.set(key);
    this.statusActionFeedback.set(null);

    try {
      const res = await this.dataManager.setMailSendingState(target, key);
      if (target === MailSendingStatus.Active) {
        const releasedText = res.resumedCount > 0 ? ` (${res.resumedCount} queued email(s) released)` : '';
        this.statusActionFeedback.set({
          success: true,
          message: `"${label}" is now ACTIVE${releasedText}.`,
        });
        if (res.resumedCount > 0) {
          await this.loadMailLogs(false);
        }
      } else if (target === MailSendingStatus.Paused) {
        this.statusActionFeedback.set({
          success: true,
          message: `"${label}" is now PAUSED. Outgoing emails for this notification will be held in queue.`,
        });
      } else {
        this.statusActionFeedback.set({
          success: true,
          message: `"${label}" is now OFF. Automated emails for this notification are disabled.`,
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.statusActionFeedback.set({
        success: false,
        message: `Failed to update "${label}": ${msg}`,
      });
    } finally {
      this.isUpdatingKey.set(null);
    }
  }

  async setAllNotificationsStatus(target: MailSendingStatus) {
    let confirmMsg = '';
    if (target === MailSendingStatus.Off) {
      confirmMsg =
        'Are you sure you want to turn ALL email notifications OFF? Automated notifications will not be sent and will not be queued.';
    } else if (target === MailSendingStatus.Paused) {
      confirmMsg =
        'Are you sure you want to PAUSE ALL email notifications? Outbound transactional notifications will be queued as placeholders without sending.';
    } else {
      confirmMsg =
        'Are you sure you want to make ALL email notifications ACTIVE? Any queued placeholder emails will be rendered using current templates and dispatched via SMTP.';
    }

    if (!window.confirm(confirmMsg)) return;

    this.isUpdatingStatus.set(true);
    this.statusActionFeedback.set(null);

    try {
      const res = await this.dataManager.setMailSendingState(target, 'all');
      if (target === MailSendingStatus.Off) {
        this.statusActionFeedback.set({
          success: true,
          message: 'All notifications are now OFF. Automated notifications are disabled and will not be queued.',
        });
      } else if (target === MailSendingStatus.Paused) {
        this.statusActionFeedback.set({
          success: true,
          message: 'All notifications are now PAUSED. Outgoing notifications are being held as placeholders in the queue.',
        });
      } else {
        this.statusActionFeedback.set({
          success: true,
          message: `All notifications are now ACTIVE. ${res.resumedCount} queued email(s) released for template interpretation and delivery.`,
        });
        await this.loadMailLogs(false);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.statusActionFeedback.set({
        success: false,
        message: `Failed to update all notifications: ${msg}`,
      });
    } finally {
      this.isUpdatingStatus.set(false);
    }
  }

  async setMailStatus(target: MailSendingStatus) {
    await this.setAllNotificationsStatus(target);
  }

  async toggleMailPause() {
    const nextStatus = this.isMailPaused() ? MailSendingStatus.Active : MailSendingStatus.Paused;
    await this.setMailStatus(nextStatus);
  }

  async navigateToTemplate(item: NotificationControlItem) {
    switch (item.key) {
      case TransactionalEmailKey.MembershipActivated:
        await this.setCategory('onboarding');
        this.setOnboardingSubtype('member');
        break;
      case TransactionalEmailKey.InstructorLicenseActivated:
        await this.setCategory('onboarding');
        this.setOnboardingSubtype('instructor');
        break;
      case TransactionalEmailKey.OrderConfirmation:
        await this.setCategory('purchases');
        this.setPurchaseSubtype('order');
        break;
      case TransactionalEmailKey.EventRegistrationConfirmation:
        await this.setCategory('purchases');
        this.setPurchaseSubtype('event');
        break;
      case TransactionalEmailKey.VodPurchaseConfirmation:
        await this.setCategory('purchases');
        this.setPurchaseSubtype('vod');
        break;
      case TransactionalEmailKey.VodGiftReceived:
        await this.setCategory('purchases');
        this.setPurchaseSubtype('vod-gift');
        break;
      case TransactionalEmailKey.VodAccessGranted:
        await this.setCategory('purchases');
        this.setPurchaseSubtype('vod-access');
        break;
      case TransactionalEmailKey.GradingPaymentConfirmation:
        await this.setCategory('purchases');
        this.setPurchaseSubtype('grading');
        break;
      case TransactionalEmailKey.SubscriptionRenewal:
        await this.setCategory('purchases');
        this.setPurchaseSubtype('subscription');
        break;
      case TransactionalEmailKey.GradingRequestReceived:
        await this.setCategory('gradings');
        this.setGradingSubtype('request');
        break;
      case TransactionalEmailKey.GradingRequestAccepted:
        await this.setCategory('gradings');
        this.setGradingSubtype('accepted');
        break;
      case TransactionalEmailKey.GradingRequestDeclined:
        await this.setCategory('gradings');
        this.setGradingSubtype('declined');
        break;
      case TransactionalEmailKey.GradingPassed:
        await this.setCategory('gradings');
        this.setGradingSubtype('passed');
        break;
      case TransactionalEmailKey.GradingNotPassed:
        await this.setCategory('gradings');
        this.setGradingSubtype('not-passed');
        break;
      case TransactionalEmailKey.EventDigestOverall:
        await this.setCategory('digest');
        break;
    }
  }

  // --- MAIL QUEUE & LOGS FUNCTIONALITY ---
  mailLogs = signal<MailQueueDoc[]>([]);
  isLoadingLogs = signal<boolean>(false);
  logsFilter = signal<'ALL' | MailDeliveryState>('ALL');
  logsSearch = signal<string>('');
  selectedLog = signal<MailQueueDoc | null>(null);
  isRetryingId = signal<string | null>(null);
  retryFeedback = signal<{ success: boolean; message: string } | null>(null);

  filteredMailLogs = computed(() => {
    const logs = this.mailLogs();
    const filter = this.logsFilter();
    const query = this.logsSearch().trim().toLowerCase();

    return logs.filter((log) => {
      const state = log.status || log.delivery?.state || MailDeliveryState.Pending;
      if (filter === MailDeliveryState.Success && state !== MailDeliveryState.Success) return false;
      if (filter === MailDeliveryState.Error && state !== MailDeliveryState.Error) return false;
      if (
        filter === MailDeliveryState.Pending &&
        state !== MailDeliveryState.Pending &&
        state !== MailDeliveryState.Processing
      )
        return false;
      if (filter === MailDeliveryState.Processing && state !== MailDeliveryState.Processing) return false;
      if (filter === MailDeliveryState.Paused && state !== MailDeliveryState.Paused) return false;

      if (query) {
        const toStr = Array.isArray(log.to) ? log.to.join(' ') : log.to || '';
        const subject = log.message?.subject || log.subject || '';
        const docId = log.docId || '';
        const templateKey = log.templateKey || '';
        const match =
          toStr.toLowerCase().includes(query) ||
          subject.toLowerCase().includes(query) ||
          docId.toLowerCase().includes(query) ||
          templateKey.toLowerCase().includes(query);
        if (!match) return false;
      }
      return true;
    });
  });

  logCounts = computed(() => {
    const logs = this.mailLogs();
    let success = 0;
    let error = 0;
    let pending = 0;
    let paused = 0;
    for (const log of logs) {
      const state = log.status || log.delivery?.state || MailDeliveryState.Pending;
      if (state === MailDeliveryState.Success) success++;
      else if (state === MailDeliveryState.Error) error++;
      else if (state === MailDeliveryState.Paused) paused++;
      else pending++;
    }
    return {
      total: logs.length,
      success,
      error,
      pending,
      paused,
    };
  });

  getTemplateDataEntries(data?: Record<string, string>): Array<{ key: string; value: string }> {
    if (!data) return [];
    return Object.entries(data).map(([key, value]) => ({ key, value }));
  }

  async loadMailLogs(clearFeedback = true) {
    this.isLoadingLogs.set(true);
    if (clearFeedback) {
      this.retryFeedback.set(null);
    }
    try {
      const docs = await this.dataManager.getRecentMailDocs(100);
      this.mailLogs.set(docs);
      if (this.selectedLog()) {
        const updated = docs.find((d) => d.docId === this.selectedLog()?.docId);
        if (updated) {
          this.selectedLog.set(updated);
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.retryFeedback.set({ success: false, message: `Failed to load mail logs: ${msg}` });
    } finally {
      this.isLoadingLogs.set(false);
    }
  }

  async retryMail(mailId: string, event?: Event) {
    if (event) {
      event.stopPropagation();
    }
    if (!mailId) return;
    this.isRetryingId.set(mailId);
    this.retryFeedback.set(null);

    try {
      await this.dataManager.retryMailItem(mailId);
      this.retryFeedback.set({
        success: true,
        message: `Email ${mailId} successfully reset to PENDING. Processing courier will re-attempt delivery shortly.`,
      });
      await this.loadMailLogs(false);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.retryFeedback.set({
        success: false,
        message: `Failed to retry email: ${msg}`,
      });
    } finally {
      this.isRetryingId.set(null);
    }
  }

  selectLog(log: MailQueueDoc | null) {
    this.selectedLog.set(log);
    this.viewSignals.urlParams.mailId.set(log?.docId || '');
  }

  copiedLogUrl = signal<boolean>(false);
  copiedDocId = signal<boolean>(false);

  formatLogTo(to: string | string[] | undefined): string {
    if (!to) return '(No recipient)';
    if (Array.isArray(to)) return to.join(', ');
    return to;
  }

  async copyLogUrl(mailId?: string) {
    if (!mailId) return;
    try {
      const url = `${window.location.origin}${window.location.pathname}?tab=logs&mailId=${encodeURIComponent(mailId)}`;
      await navigator.clipboard.writeText(url);
      this.copiedLogUrl.set(true);
      setTimeout(() => this.copiedLogUrl.set(false), 2500);
    } catch (err) {
      console.error('Failed to copy mail URL', err);
    }
  }

  async copyDocId(docId?: string) {
    if (!docId) return;
    try {
      await navigator.clipboard.writeText(docId);
      this.copiedDocId.set(true);
      setTimeout(() => this.copiedDocId.set(false), 2000);
    } catch (err) {
      console.error('Failed to copy doc ID', err);
    }
  }

  // --- MULTI-SELECT, LAYOUT MODE & DELETION ---
  logsLayoutMode = signal<'auto' | 'dense' | 'table'>('auto');
  selectedMailIds = signal<Set<string>>(new Set());
  isDeleting = signal<boolean>(false);
  deleteActionFeedback = signal<{ success: boolean; message: string } | null>(null);

  setLogsLayoutMode(mode: 'auto' | 'dense' | 'table') {
    this.logsLayoutMode.set(mode);
  }

  private findMailDoc(mailId: string): MailQueueDoc | undefined {
    const selected = this.selectedLog();
    if (selected?.docId === mailId) return selected;
    return this.mailLogs().find((l) => l.docId === mailId);
  }

  formatMailRecipient(mail: MailQueueDoc): string {
    return Array.isArray(mail.to) ? mail.to.join(', ') : (mail.to || '').trim();
  }

  private formatMailShortSummary(mail: MailQueueDoc | undefined, fallbackId: string): string {
    if (!mail) return `"${fallbackId}"`;
    const to = this.formatMailRecipient(mail);
    const subject = (mail.message?.subject || mail.subject || '').trim();
    const date = this.formatLogTimestamp(mail.createdAt || mail.delivery?.startTime);
    const parts: string[] = [];
    if (to) parts.push(`to ${to}`);
    if (subject) parts.push(`"${subject}"`);
    if (date && date !== '—') parts.push(`(${date})`);
    return parts.length > 0 ? parts.join(' — ') : `"${fallbackId}"`;
  }

  buildSingleDeleteConfirmMessage(mail: MailQueueDoc | undefined, fallbackId: string): string {
    if (!mail) {
      return `Are you sure you want to delete email "${fallbackId}" from the queue?`;
    }
    const to = this.formatMailRecipient(mail) || '(No recipient)';
    const subject = (mail.message?.subject || mail.subject || '').trim() || '(No Subject)';
    const date = this.formatLogTimestamp(mail.createdAt || mail.delivery?.startTime);
    const lines = [
      'Are you sure you want to delete this email from the queue?',
      '',
      `To: ${to}`,
      `Subject: ${subject}`,
    ];
    if (date && date !== '—') {
      lines.push(`Date: ${date}`);
    }
    lines.push('', 'This action cannot be undone.');
    return lines.join('\n');
  }

  isAllSelected = computed(() => {
    const logs = this.filteredMailLogs().map((l) => l.docId).filter((id): id is string => Boolean(id));
    if (logs.length === 0) return false;
    const selected = this.selectedMailIds();
    return logs.every((id) => selected.has(id));
  });

  isSomeSelected = computed(() => {
    const logs = this.filteredMailLogs().map((l) => l.docId).filter((id): id is string => Boolean(id));
    if (logs.length === 0) return false;
    const selected = this.selectedMailIds();
    const count = logs.filter((id) => selected.has(id)).length;
    return count > 0 && count < logs.length;
  });

  isSelected(mailId?: string): boolean {
    return mailId ? this.selectedMailIds().has(mailId) : false;
  }

  toggleSelect(mailId?: string, event?: Event) {
    if (event) {
      event.stopPropagation();
    }
    if (!mailId) return;
    this.selectedMailIds.update((set) => {
      const next = new Set(set);
      if (next.has(mailId)) {
        next.delete(mailId);
      } else {
        next.add(mailId);
      }
      return next;
    });
  }

  toggleSelectAll() {
    const logs = this.filteredMailLogs().map((l) => l.docId).filter((id): id is string => Boolean(id));
    if (logs.length === 0) return;

    const allSelected = this.isAllSelected();
    this.selectedMailIds.update((set) => {
      const next = new Set(set);
      if (allSelected) {
        for (const id of logs) {
          next.delete(id);
        }
      } else {
        for (const id of logs) {
          next.add(id);
        }
      }
      return next;
    });
  }

  clearSelection() {
    this.selectedMailIds.set(new Set());
  }

  async deleteSelectedMail() {
    const ids = Array.from(this.selectedMailIds());
    if (ids.length === 0) return;

    let confirmMsg: string;
    if (ids.length === 1) {
      confirmMsg = this.buildSingleDeleteConfirmMessage(this.findMailDoc(ids[0]), ids[0]);
    } else {
      const previewLines = ids.slice(0, 3).map((id) => `• ${this.formatMailShortSummary(this.findMailDoc(id), id)}`);
      if (ids.length > 3) {
        previewLines.push(`• ...and ${ids.length - 3} more`);
      }
      confirmMsg = [
        `Are you sure you want to delete ${ids.length} selected email queue item(s)?`,
        '',
        ...previewLines,
        '',
        'This action cannot be undone.',
      ].join('\n');
    }
    if (!window.confirm(confirmMsg)) return;

    this.isDeleting.set(true);
    this.deleteActionFeedback.set(null);

    try {
      const res = await this.dataManager.deleteMailItems(ids);
      let message = `Successfully deleted ${res.deletedCount} email item(s).`;
      if (res.skippedCount > 0) {
        message += ` (${res.skippedCount} item(s) in PROCESSING state were skipped for safety).`;
      }
      this.deleteActionFeedback.set({ success: true, message });

      if (this.selectedLog() && ids.includes(this.selectedLog()!.docId!)) {
        this.selectedLog.set(null);
        this.viewSignals.urlParams.mailId.set('');
      }
      this.clearSelection();
      await this.loadMailLogs(false);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deleteActionFeedback.set({ success: false, message: `Failed to delete mail items: ${msg}` });
    } finally {
      this.isDeleting.set(false);
    }
  }

  async deleteSingleMail(mailId?: string, event?: Event) {
    if (event) {
      event.stopPropagation();
    }
    if (!mailId) return;

    const mailDoc = this.findMailDoc(mailId);
    const confirmMsg = this.buildSingleDeleteConfirmMessage(mailDoc, mailId);
    if (!window.confirm(confirmMsg)) return;

    const label = this.formatMailShortSummary(mailDoc, mailId);
    this.isDeleting.set(true);
    this.deleteActionFeedback.set(null);

    try {
      const res = await this.dataManager.deleteMailItems([mailId]);
      if (res.skippedCount > 0) {
        this.deleteActionFeedback.set({
          success: false,
          message: `Cannot delete email (${label}): currently being processed by the delivery courier.`,
        });
      } else {
        this.deleteActionFeedback.set({
          success: true,
          message: mailDoc
            ? `Email (${label}) deleted successfully.`
            : `Email "${mailId}" deleted successfully.`,
        });
        if (this.selectedLog()?.docId === mailId) {
          this.selectedLog.set(null);
          this.viewSignals.urlParams.mailId.set('');
        }
        this.selectedMailIds.update((set) => {
          const next = new Set(set);
          next.delete(mailId);
          return next;
        });
        await this.loadMailLogs(false);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deleteActionFeedback.set({ success: false, message: `Failed to delete email: ${msg}` });
    } finally {
      this.isDeleting.set(false);
    }
  }

  // --- MAIL EDITING MODAL STATE & ACTIONS ---
  editingMail = signal<MailQueueDoc | null>(null);
  editTo = signal<string>('');
  editSubject = signal<string>('');
  editText = signal<string>('');
  editStatus = signal<MailDeliveryState>(MailDeliveryState.Pending);
  editTemplateDataEntries = signal<Array<{ key: string; value: string }>>([]);
  isSavingEdit = signal<boolean>(false);
  editFeedback = signal<{ success: boolean; message: string } | null>(null);

  editPreviewHtml = computed(() => {
    const text = this.editText();
    const templateData: Record<string, string> = {};
    for (const entry of this.editTemplateDataEntries()) {
      const k = entry.key.trim();
      if (k) {
        templateData[k] = entry.value;
      }
    }
    const formatted = formatTemplate(text, { ...this.getTestReplacements(), ...templateData });
    return markdownToHtml(formatted);
  });

  clearSelectedLog() {
    this.selectedLog.set(null);
    this.viewSignals.urlParams.mailId.set('');
  }

  openEditMail(mail: MailQueueDoc, event?: Event) {
    if (event) {
      event.stopPropagation();
    }
    this.editingMail.set(mail);
    this.editTo.set(Array.isArray(mail.to) ? mail.to.join(', ') : mail.to || '');
    this.editSubject.set(mail.message?.subject || mail.subject || '');
    this.editText.set(mail.message?.text || mail.text || '');

    const curState = mail.status || mail.delivery?.state || MailDeliveryState.Pending;
    if (curState === MailDeliveryState.Paused) {
      this.editStatus.set(MailDeliveryState.Paused);
    } else if (curState === MailDeliveryState.Error) {
      this.editStatus.set(MailDeliveryState.Error);
    } else {
      this.editStatus.set(MailDeliveryState.Pending);
    }

    if (mail.templateData) {
      this.editTemplateDataEntries.set(
        Object.entries(mail.templateData).map(([key, value]) => ({ key, value })),
      );
    } else {
      this.editTemplateDataEntries.set([]);
    }
    this.editFeedback.set(null);
  }

  closeEditMail() {
    this.editingMail.set(null);
    this.editFeedback.set(null);
  }

  addTemplateDataEntry() {
    this.editTemplateDataEntries.update((entries) => [...entries, { key: '', value: '' }]);
  }

  removeTemplateDataEntry(index: number) {
    this.editTemplateDataEntries.update((entries) => entries.filter((_, i) => i !== index));
  }

  async saveEditedMail() {
    const mail = this.editingMail();
    if (!mail || !mail.docId) return;

    const to = this.editTo().trim();
    if (!to) {
      this.editFeedback.set({ success: false, message: 'Recipient (To) email is required.' });
      return;
    }

    this.isSavingEdit.set(true);
    this.editFeedback.set(null);

    let templateData: Record<string, string> | undefined = undefined;
    if (mail.templateKey || this.editTemplateDataEntries().length > 0) {
      templateData = {};
      for (const entry of this.editTemplateDataEntries()) {
        const k = entry.key.trim();
        if (k) {
          templateData[k] = entry.value;
        }
      }
    }

    try {
      await this.dataManager.updateMailItem({
        mailId: mail.docId,
        to,
        subject: this.editSubject().trim(),
        text: this.editText(),
        status: this.editStatus(),
        templateData,
      });

      this.closeEditMail();
      this.deleteActionFeedback.set({
        success: true,
        message: `Email "${mail.docId}" updated successfully.`,
      });
      await this.loadMailLogs(false);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.editFeedback.set({ success: false, message: `Failed to update email: ${msg}` });
    } finally {
      this.isSavingEdit.set(false);
    }
  }

  formatLogTimestamp(val: unknown): string {
    const date = this.parseLogDate(val);
    if (date) return date.toLocaleString();
    if (typeof val === 'string' || typeof val === 'number') return String(val);
    return '—';
  }

  formatCompactLogTimestamp(val: unknown): string {
    const date = this.parseLogDate(val);
    if (!date) return '—';
    return date.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  private parseLogDate(val: unknown): Date | null {
    if (!val) return null;
    if (typeof (val as { toDate?: () => Date }).toDate === 'function') {
      const d = (val as { toDate: () => Date }).toDate();
      return isNaN(d.getTime()) ? null : d;
    }
    if (typeof val === 'string' || typeof val === 'number') {
      const d = new Date(val);
      return isNaN(d.getTime()) ? null : d;
    }
    return null;
  }
}

