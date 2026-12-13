/*
  This component displays and manages local device-level notification settings,
  saving selections directly to localStorage without requiring database writes.
  It also exposes standard push permission prompts and triggers manual test alerts.
*/

import {
  Component,
  ChangeDetectionStrategy,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { getFirestore, collection, addDoc } from 'firebase/firestore';
import { NotificationService } from '../../notification.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { DataManagerService } from '../../data-manager.service';
import { Member } from '../../../../functions/src/data-model/members';
import { EventDigestFrequency, NotificationKind, EmailCategory } from '../../../../functions/src/data-model/notifications';
import { TransactionalEmailKey } from '../../../../functions/src/data-model/mail';
import { IconComponent } from '../../icons/icon.component';

@Component({
  selector: 'app-notification-settings',
  standalone: true,
  imports: [CommonModule, IconComponent],
  templateUrl: './notification-settings.component.html',
  styleUrl: './notification-settings.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NotificationSettingsComponent implements OnInit {
  protected notificationService = inject(NotificationService);
  private firebaseService = inject(FirebaseStateService);
  private dataManager = inject(DataManagerService);

  ngOnInit() {
    // The service's push subscription stream only emits once at app startup, so
    // re-read the device's live subscription each time the panel is shown to keep
    // the per-device toggle in sync (e.g. after navigating away and back).
    this.notificationService.refreshPushDeviceState();
  }

  protected localSettings = this.notificationService.localSettings;
  protected permissionStatus = this.notificationService.permissionStatus;
  protected currentUser = this.firebaseService.user;
  protected notificationKinds = Object.values(NotificationKind);

  // Whether web push is usable on this device (SW active + VAPID key configured).
  protected get pushSupported(): boolean {
    return this.notificationService.isPushSupported;
  }

  // This device's live push subscription state.
  protected pushDeviceEnabled = this.notificationService.pushDeviceEnabled;

  // Account-wide (server-side) push master switch. The per-device control can
  // only be turned on while this is enabled.
  protected globalPushEnabled = computed(
    () => this.currentUser()?.member?.notificationSettings?.globalPushEnabled === true,
  );

  // In-flight flag to disable controls while a server/device toggle is saving.
  protected pushBusy = signal(false);

  // Persist the account-wide push master switch to the member document.
  async setGlobalPush(enabled: boolean) {
    const member = this.currentUser()?.member;
    if (!member) return;
    this.pushBusy.set(true);
    try {
      const updated: Member = {
        ...member,
        notificationSettings: {
          pushEnabled: {},
          homeEnabled: {},
          ...member.notificationSettings,
          globalPushEnabled: enabled,
        },
      };
      await this.dataManager.updateMember(member.docId, updated, member);
      // Turning the account switch off leaves device subscriptions in place but
      // the server won't send; for a clean state, also unsubscribe this device.
      if (!enabled) {
        await this.notificationService.disablePushOnThisDevice();
      }
    } catch (e) {
      console.error('Failed to update account push setting', e);
    } finally {
      this.pushBusy.set(false);
    }
  }

  readonly EventDigestFrequency = EventDigestFrequency;
  readonly TransactionalEmailKey = TransactionalEmailKey;

  // Account-wide email master switch. Defaults to true unless explicitly set to false.
  protected globalEmailEnabled = computed(
    () => this.currentUser()?.member?.notificationSettings?.globalEmailEnabled !== false,
  );

  async setGlobalEmail(enabled: boolean) {
    const member = this.currentUser()?.member;
    if (!member) return;
    this.digestBusy.set(true);
    try {
      const updated: Member = {
        ...member,
        notificationSettings: {
          pushEnabled: {},
          homeEnabled: {},
          ...member.notificationSettings,
          globalEmailEnabled: enabled,
        },
      };
      await this.dataManager.updateMember(member.docId, updated, member);
    } catch (e) {
      console.error('Failed to update account global email setting', e);
    } finally {
      this.digestBusy.set(false);
    }
  }

  // Account-wide event digest email frequency preference.
  protected eventDigestFrequency = computed<EventDigestFrequency>(
    () => this.currentUser()?.member?.notificationSettings?.eventDigestFrequency || EventDigestFrequency.None
  );

  protected digestBusy = signal(false);

  readonly EmailCategory = EmailCategory;

  // Account-wide category email switch
  isCategoryEmailEnabled(category: EmailCategory): boolean {
    const member = this.currentUser()?.member;
    const settings = member?.notificationSettings;
    if (settings?.globalEmailEnabled === false) return false;
    return settings?.categoryEmailEnabled?.[category] !== false;
  }

  async toggleCategoryEmail(category: EmailCategory, enabled: boolean) {
    const member = this.currentUser()?.member;
    if (!member) return;
    this.digestBusy.set(true);
    try {
      const updated: Member = {
        ...member,
        notificationSettings: {
          pushEnabled: {},
          homeEnabled: {},
          ...member.notificationSettings,
          categoryEmailEnabled: {
            ...member.notificationSettings?.categoryEmailEnabled,
            [category]: enabled,
          },
        },
      };
      await this.dataManager.updateMember(member.docId, updated, member);
    } catch (e) {
      console.error('Failed to update category email setting', e);
    } finally {
      this.digestBusy.set(false);
    }
  }

  getEmailCategory(key: TransactionalEmailKey): EmailCategory {
    switch (key) {
      case TransactionalEmailKey.OrderConfirmation:
      case TransactionalEmailKey.SubscriptionRenewal:
      case TransactionalEmailKey.EventRegistrationConfirmation:
      case TransactionalEmailKey.VodPurchaseConfirmation:
      case TransactionalEmailKey.VodGiftReceived:
      case TransactionalEmailKey.VodAccessGranted:
      case TransactionalEmailKey.GradingPaymentConfirmation:
        return EmailCategory.Purchases;

      case TransactionalEmailKey.GradingRequestReceived:
      case TransactionalEmailKey.GradingRequestAccepted:
      case TransactionalEmailKey.GradingRequestDeclined:
      case TransactionalEmailKey.GradingPassed:
      case TransactionalEmailKey.GradingNotPassed:
        return EmailCategory.Gradings;

      case TransactionalEmailKey.EventDigestOverall:
        return EmailCategory.Events;

      case TransactionalEmailKey.MembershipActivated:
      case TransactionalEmailKey.InstructorLicenseActivated:
      case TransactionalEmailKey.StudentSelectedInstructor:
      case TransactionalEmailKey.StudentSelectedSchool:
      case TransactionalEmailKey.StudentMembershipActivated:
      default:
        return EmailCategory.Account;
    }
  }

  // Check if a specific transactional email category is enabled (defaults to true if unset)
  isEmailKindEnabled(key: TransactionalEmailKey): boolean {
    const member = this.currentUser()?.member;
    const settings = member?.notificationSettings;
    if (settings?.globalEmailEnabled === false) return false;
    const cat = this.getEmailCategory(key);
    if (settings?.categoryEmailEnabled && settings.categoryEmailEnabled[cat] === false) return false;
    return settings?.emailEnabled?.[key] !== false;
  }

  async toggleEmailKind(key: TransactionalEmailKey, enabled: boolean) {
    const member = this.currentUser()?.member;
    if (!member) return;
    this.digestBusy.set(true);
    try {
      const updated: Member = {
        ...member,
        notificationSettings: {
          pushEnabled: {},
          homeEnabled: {},
          ...member.notificationSettings,
          emailEnabled: {
            ...member.notificationSettings?.emailEnabled,
            [key]: enabled,
          },
        },
      };
      await this.dataManager.updateMember(member.docId, updated, member);
    } catch (e) {
      console.error('Failed to update email notification setting', e);
    } finally {
      this.digestBusy.set(false);
    }
  }

  async setAllEmail(enabled: boolean) {
    const member = this.currentUser()?.member;
    if (!member) return;
    this.digestBusy.set(true);
    try {
      const allKeys = Object.values(TransactionalEmailKey);
      const emailEnabled: { [key in TransactionalEmailKey]?: boolean } = {};
      allKeys.forEach((k) => { emailEnabled[k] = enabled; });
      const categoryEmailEnabled: { [cat in EmailCategory]?: boolean } = {
        [EmailCategory.Purchases]: enabled,
        [EmailCategory.Gradings]: enabled,
        [EmailCategory.Events]: enabled,
        [EmailCategory.Account]: enabled,
        [EmailCategory.All]: enabled,
      };
      const updated: Member = {
        ...member,
        notificationSettings: {
          pushEnabled: {},
          homeEnabled: {},
          ...member.notificationSettings,
          globalEmailEnabled: enabled,
          categoryEmailEnabled,
          emailEnabled,
        },
      };
      await this.dataManager.updateMember(member.docId, updated, member);
    } catch (e) {
      console.error('Failed to batch update email settings', e);
    } finally {
      this.digestBusy.set(false);
    }
  }

  getTransactionalEmailKeyForKind(kind: NotificationKind): TransactionalEmailKey | null {
    switch (kind) {
      case NotificationKind.GradingRequestsYouAsInstructor:
        return TransactionalEmailKey.GradingRequestReceived;
      case NotificationKind.GradingRequestAccepted:
        return TransactionalEmailKey.GradingRequestAccepted;
      case NotificationKind.GradingRequestDeclined:
        return TransactionalEmailKey.GradingRequestDeclined;
      case NotificationKind.GradingPassed:
        return TransactionalEmailKey.GradingPassed;
      case NotificationKind.GradingNotPassed:
        return TransactionalEmailKey.GradingNotPassed;
      case NotificationKind.GradingPurchased:
        return TransactionalEmailKey.GradingPaymentConfirmation;
      case NotificationKind.PurchaseFulfilled:
        return TransactionalEmailKey.OrderConfirmation;
      case NotificationKind.EventRegistrationConfirmed:
        return TransactionalEmailKey.EventRegistrationConfirmation;
      case NotificationKind.VideoAccessGranted:
        return TransactionalEmailKey.VodAccessGranted;
      case NotificationKind.VideoGiftReceived:
        return TransactionalEmailKey.VodGiftReceived;
      case NotificationKind.MembershipActivated:
        return TransactionalEmailKey.MembershipActivated;
      case NotificationKind.InstructorLicenseActivated:
        return TransactionalEmailKey.InstructorLicenseActivated;
      default:
        return null;
    }
  }

  async setEventDigestFrequency(freq: EventDigestFrequency | string) {
    const member = this.currentUser()?.member;
    if (!member) return;
    this.digestBusy.set(true);
    try {
      const updated: Member = {
        ...member,
        notificationSettings: {
          pushEnabled: {},
          homeEnabled: {},
          ...member.notificationSettings,
          eventDigestFrequency: freq as EventDigestFrequency,
        },
      };
      await this.dataManager.updateMember(member.docId, updated, member);
    } catch (e) {
      console.error('Failed to update event digest frequency', e);
    } finally {
      this.digestBusy.set(false);
    }
  }

  // Enable/disable web push on this specific device.
  async toggleDevicePush(enabled: boolean) {
    this.pushBusy.set(true);
    try {
      if (enabled) {
        // If account-wide push is currently off, activate it so Cloud Functions will deliver pushes.
        if (!this.globalPushEnabled()) {
          const member = this.currentUser()?.member;
          if (member) {
            const updated: Member = {
              ...member,
              notificationSettings: {
                pushEnabled: {},
                homeEnabled: {},
                ...member.notificationSettings,
                globalPushEnabled: true,
              },
            };
            await this.dataManager.updateMember(member.docId, updated, member);
          }
        }
        await this.notificationService.enablePushOnThisDevice();
      } else {
        await this.notificationService.disablePushOnThisDevice();
      }
    } catch (e) {
      console.error('Failed to toggle device push', e);
    } finally {
      this.pushBusy.set(false);
    }
  }

  isPushKindEnabled(kind: NotificationKind): boolean {
    const memberPush = this.currentUser()?.member?.notificationSettings?.pushEnabled;
    if (memberPush && kind in memberPush) {
      return memberPush[kind] !== false;
    }
    return this.localSettings().pushEnabled[kind] !== false;
  }

  async setAllPush(enabled: boolean) {
    const updated: { [kind in NotificationKind]?: boolean } = {};
    this.notificationKinds.forEach((kind) => {
      updated[kind] = enabled;
    });
    this.notificationService.updateLocalSettings({ pushEnabled: updated });

    if (enabled && this.permissionStatus() === 'default') {
      this.notificationService.requestPermission();
    }

    await this.persistMemberPushEnabled(updated);
  }

  setAllHome(enabled: boolean) {
    const updated: { [kind in NotificationKind]?: boolean } = {};
    this.notificationKinds.forEach((kind) => {
      updated[kind] = enabled;
    });
    this.notificationService.updateLocalSettings({ homeEnabled: updated });
  }

  async togglePushNotification(kind: NotificationKind, checked: boolean) {
    const currentLocal = this.localSettings().pushEnabled;
    const currentMember =
      this.currentUser()?.member?.notificationSettings?.pushEnabled || {};
    const merged = { ...currentLocal, ...currentMember, [kind]: checked };
    this.notificationService.updateLocalSettings({
      pushEnabled: { ...currentLocal, [kind]: checked },
    });
    await this.persistMemberPushEnabled(merged);
  }

  private async persistMemberPushEnabled(
    pushEnabled: { [kind in NotificationKind]?: boolean },
  ): Promise<void> {
    const member = this.currentUser()?.member;
    if (!member) return;
    try {
      const updated: Member = {
        ...member,
        notificationSettings: {
          homeEnabled: {},
          ...member.notificationSettings,
          pushEnabled,
        },
      };
      await this.dataManager.updateMember(member.docId, updated, member);
    } catch (e) {
      console.error('Failed to update per-kind push notification settings', e);
    }
  }

  toggleHomeNotification(kind: NotificationKind, checked: boolean) {
    const current = this.localSettings().homeEnabled;
    this.notificationService.updateLocalSettings({
      homeEnabled: { ...current, [kind]: checked },
    });
  }

  getNotificationKindLabel(kind: NotificationKind): string {
    switch (kind) {
      case NotificationKind.GradingRequestAccepted:
        return 'Grading Request Accepted';
      case NotificationKind.GradingRequestDeclined:
        return 'Grading Request Declined';
      case NotificationKind.GradingRequestsYouAsInstructor:
        return 'Grading Request Sent to You';
      case NotificationKind.GradingManagerAdded:
        return 'Added as Grading Manager';
      case NotificationKind.GradingManagerRemoved:
        return 'Removed as Grading Manager';
      case NotificationKind.GradingPurchased:
        return 'Grading Purchased';
      case NotificationKind.GradingPassed:
        return 'Grading Passed';
      case NotificationKind.GradingNotPassed:
        return 'Grading Result (Not Passed)';
      case NotificationKind.GradingUnpaid:
        return 'Grading Completed but Unpaid';
      case NotificationKind.GradingNeedsEventDate:
        return 'Grading Result Needs an Event Date';
      case NotificationKind.GradingNeedsEarlierLevels:
        return 'Grading Result Needs Earlier Levels Passed';
      case NotificationKind.MemberLevelUnrecognised:
        return 'Member Level Needs Correcting (Admins)';
      case NotificationKind.BlogPost:
        return 'New Blog Post / Update';
      case NotificationKind.NewEventPosted:
        return 'New Event Posted';
      case NotificationKind.EventProposalSubmitted:
        return 'Event Listing Request Submitted';
      case NotificationKind.PendingEventApproval:
        return 'Event Awaiting Approval (Admins)';
      case NotificationKind.OrderNeedsAttention:
        return 'Order Needs Manual Processing (Admins)';
      case NotificationKind.ManualOrderFulfilled:
        return 'Manual Order Fulfilled (Admins)';
      case NotificationKind.PurchaseFulfilled:
        return 'Purchase Processed';
      case NotificationKind.PrimaryInstructorRemoved:
        return 'Removed by Your Primary Instructor';
      case NotificationKind.MembershipMarkedInactive:
        return 'Membership Marked Inactive';
      case NotificationKind.NewUpload:
        return 'New Uploaded Material (Admins)';
      case NotificationKind.NewUploadsSummary:
        return 'New Uploads Summary (Admins)';
      case NotificationKind.BlogPostsSummary:
        return 'New Blog Posts Summary';
      case NotificationKind.PendingEventsSummary:
        return 'Pending Events Summary (Admins)';
      case NotificationKind.OrderIssuesSummary:
        return 'Order Issues Summary (Admins)';
      case NotificationKind.UnpaidGradingsSummary:
        return 'Unpaid Gradings Summary';
      case NotificationKind.EventRegistrationConfirmed:
        return 'Event Registration Confirmed';
      case NotificationKind.EventVideoAvailable:
        return 'Event Video Recording Available';
      case NotificationKind.VideoAccessGranted:
        return 'Video Access Granted';
      case NotificationKind.StudentSelectedInstructor:
        return 'New Student Selected You as Instructor';
      case NotificationKind.StudentSelectedSchool:
        return 'New Student Joined Your School';
      case NotificationKind.StudentMembershipActivated:
        return 'Student Membership Activated';
      case NotificationKind.SupportThreadNew:
        return 'New Support Message (Admins)';
      case NotificationKind.SupportThreadAssigned:
        return 'Support Conversation Handed Off to You (Admins)';
      case NotificationKind.SupportThreadMemberReplied:
        return 'Member Replied to Support Thread (Admins)';
      case NotificationKind.SupportThreadAdminReplied:
        return 'Reply from ILC Support Team';
      case NotificationKind.ClassCheckInUndone:
        return 'Student Undid Class Check-In';
      case NotificationKind.SchoolChatMessage:
        return 'School Chat Messages (Subscribed Channels & DMs)';
      default:
        return kind;
    }
  }

  async sendTestNotification() {
    const docId = this.currentUser()?.member?.docId;
    if (!docId) return;

    try {
      const db = getFirestore(this.firebaseService.app);
      const notifRef = collection(db, 'members', docId, 'notifications');
      await addDoc(notifRef, {
        markdown: 'Hello! You asked to see a test notification, and this is it :)',
        createdAt: new Date().toISOString(),
        dismissed: false,
        kind: NotificationKind.NewEventPosted,
        data: {
          eventPath: '',
          title: 'Test Event',
          lastSeenDateStr: new Date().toISOString(),
        },
      });
    } catch (e) {
      console.error('Failed to send test notification', e);
    }
  }
}
