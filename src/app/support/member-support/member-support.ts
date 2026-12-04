import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Unsubscribe } from 'firebase/firestore';
import { SupportService } from '../support.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { FeatureFlagsService } from '../../feature-flags.service';
import { RoutingService } from '../../routing.service';
import { AppPathPatterns, Views } from '../../app.config';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import {
  SUPPORT_CATEGORY_LABELS,
  SupportAttachment,
  SupportCategory,
  SupportMessage,
  SupportMessageAuthorRole,
  SupportThread,
  SupportThreadStatus,
} from '../../../../functions/src/data-model/support';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

@Component({
  selector: 'app-member-support',
  standalone: true,
  imports: [CommonModule, FormsModule, IconComponent, SpinnerComponent],
  templateUrl: './member-support.html',
  styleUrl: './member-support.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MemberSupportComponent {
  private supportService = inject(SupportService);
  public firebaseState = inject(FirebaseStateService);
  public featureFlags = inject(FeatureFlagsService);
  public routingService: RoutingService<AppPathPatterns> = inject(RoutingService);
  private destroyRef = inject(DestroyRef);

  // Optional: when provided, renders the single conversation view; otherwise list/new form
  readonly threadId = input<string>('');
  readonly titleLoaded = output<string>();

  readonly Views = Views;
  readonly SupportThreadStatus = SupportThreadStatus;
  readonly SupportMessageAuthorRole = SupportMessageAuthorRole;
  readonly SupportCategory = SupportCategory;
  readonly categoryOptions: Array<{ value: SupportCategory; label: string }> = [
    { value: SupportCategory.Videos, label: SUPPORT_CATEGORY_LABELS[SupportCategory.Videos] },
    { value: SupportCategory.Membership, label: SUPPORT_CATEGORY_LABELS[SupportCategory.Membership] },
    { value: SupportCategory.Events, label: SUPPORT_CATEGORY_LABELS[SupportCategory.Events] },
    { value: SupportCategory.Gradings, label: SUPPORT_CATEGORY_LABELS[SupportCategory.Gradings] },
    { value: SupportCategory.Login, label: SUPPORT_CATEGORY_LABELS[SupportCategory.Login] },
    { value: SupportCategory.Other, label: SUPPORT_CATEGORY_LABELS[SupportCategory.Other] },
  ];
  readonly categoryLabels = SUPPORT_CATEGORY_LABELS;

  readonly user = this.firebaseState.user;
  readonly isSignedIn = computed(() => Boolean(this.user()));

  // List state
  readonly threads = signal<SupportThread[]>([]);
  readonly isLoadingList = signal(false);
  readonly showNewForm = signal(false);

  // Active thread state
  readonly activeThread = signal<SupportThread | null>(null);
  readonly messages = signal<SupportMessage[]>([]);
  readonly isLoadingThread = signal(false);
  readonly attachmentUrls = signal<Record<string, string>>({});

  // Shared feedback
  readonly isSubmitting = signal(false);
  readonly isUploading = signal(false);
  readonly errorMessage = signal('');
  readonly successMessage = signal('');

  // New conversation / guest form state
  readonly guestName = signal('');
  readonly guestEmail = signal('');
  readonly guestWebsite = signal(''); // honeypot
  readonly newCategory = signal<SupportCategory>(SupportCategory.Videos);
  readonly newSubject = signal('');
  readonly newBody = signal('');
  readonly newAttachments = signal<SupportAttachment[]>([]);
  readonly guestSubmittedEmail = signal('');

  // Reply state
  readonly replyText = signal('');
  readonly replyAttachments = signal<SupportAttachment[]>([]);

  readonly guestEmailValid = computed(() => EMAIL_RE.test(this.guestEmail().trim()));

  readonly canSubmitGuest = computed(
    () =>
      !this.isSubmitting() &&
      this.guestName().trim().length >= 1 &&
      this.guestEmailValid() &&
      this.newSubject().trim().length >= 2 &&
      this.newBody().trim().length >= 1,
  );

  readonly canSubmitMemberNew = computed(
    () =>
      !this.isSubmitting() &&
      !this.isUploading() &&
      this.newSubject().trim().length >= 2 &&
      this.newBody().trim().length >= 1,
  );

  private listUnsub: Unsubscribe | null = null;
  private threadUnsubs: Unsubscribe[] = [];

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.listUnsub?.();
      this.clearThreadListeners();
    });

    // Subscribe to member's thread list when signed in
    effect(() => {
      const u = this.user();
      this.listUnsub?.();
      this.listUnsub = null;

      if (!u) {
        this.threads.set([]);
        this.isLoadingList.set(false);
        return;
      }

      const email = (u.firebaseUser.email || '').trim().toLowerCase();
      const memberDocId = u.member?.docId;
      this.isLoadingList.set(true);
      this.listUnsub = this.supportService.watchMyThreads(
        email,
        memberDocId,
        (list) => {
          this.threads.set(list);
          this.isLoadingList.set(false);
        },
        (err) => {
          this.errorMessage.set(`Failed to load your messages: ${err.message}`);
          this.isLoadingList.set(false);
        },
      );
    });

    // Subscribe to single active thread when threadId is set and signed in
    effect(() => {
      const id = this.threadId();
      const u = this.user();
      this.clearThreadListeners();

      if (!id || !u) {
        this.activeThread.set(null);
        this.messages.set([]);
        this.isLoadingThread.set(false);
        return;
      }

      this.isLoadingThread.set(true);
      this.errorMessage.set('');
      this.threadUnsubs.push(
        this.supportService.watchThread(
          id,
          (t) => {
            this.activeThread.set(t);
            this.isLoadingThread.set(false);
            if (t?.subject) {
              this.titleLoaded.emit(t.subject);
            }
            if (t?.unreadByMember) {
              this.supportService.markRead({ threadId: id }).catch(() => {});
            }
          },
          (err) => {
            this.errorMessage.set(`Could not load conversation: ${err.message}`);
            this.isLoadingThread.set(false);
          },
        ),
        this.supportService.watchMessages(id, (msgs) => {
          this.messages.set(msgs);
          this.resolveAttachmentUrls(msgs);
        }),
      );
    });
  }

  private clearThreadListeners(): void {
    for (const u of this.threadUnsubs) u();
    this.threadUnsubs = [];
  }

  private async resolveAttachmentUrls(msgs: SupportMessage[]): Promise<void> {
    const current = this.attachmentUrls();
    const toFetch: SupportAttachment[] = [];
    for (const m of msgs) {
      for (const att of m.attachments || []) {
        if (att.storagePath && !current[att.storagePath]) {
          toFetch.push(att);
        }
      }
    }
    if (toFetch.length === 0) return;

    const updates: Record<string, string> = {};
    await Promise.all(
      toFetch.map(async (att) => {
        try {
          updates[att.storagePath] = await this.supportService.getAttachmentDownloadUrl(
            att.storagePath,
          );
        } catch {
          // Ignore individual download URL errors
        }
      }),
    );
    if (Object.keys(updates).length > 0) {
      this.attachmentUrls.update((prev) => ({ ...prev, ...updates }));
    }
  }

  loginHref(): string {
    return this.routingService.hrefForView(Views.Login, { returnUrl: '/support' });
  }

  listHref(): string {
    return this.routingService.hrefForView(Views.MySupport);
  }

  threadHref(threadId: string): string {
    return this.routingService.hrefForView(Views.MySupportThread, { threadId });
  }

  isImageAttachment(att: SupportAttachment): boolean {
    return (att.contentType || '').startsWith('image/');
  }

  memberStatusLabel(t: SupportThread): string {
    switch (t.status) {
      case SupportThreadStatus.Open:
        return 'Waiting for an admin';
      case SupportThreadStatus.Assigned:
        return t.assigneeName ? `In progress · ${t.assigneeName}` : 'In progress';
      case SupportThreadStatus.WaitingOnMember:
        return t.assigneeName ? `Replied by ${t.assigneeName}` : 'Admin replied';
      case SupportThreadStatus.Completed:
        return 'Resolved';
      default:
        return 'Closed';
    }
  }

  async onNewFileSelected(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const files = Array.from(inputEl.files || []);
    inputEl.value = '';
    const email = (this.user()?.firebaseUser.email || '').trim().toLowerCase();
    if (!email || files.length === 0) return;

    this.isUploading.set(true);
    this.errorMessage.set('');
    try {
      const uploaded: SupportAttachment[] = [];
      for (const file of files) {
        uploaded.push(
          await this.supportService.uploadAttachment(file, { pendingOwnerEmail: email }),
        );
      }
      this.newAttachments.update((prev) => [...prev, ...uploaded]);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Attachment upload failed.');
    } finally {
      this.isUploading.set(false);
    }
  }

  removeNewAttachment(id: string): void {
    this.newAttachments.update((prev) => prev.filter((a) => a.id !== id));
  }

  async onReplyFileSelected(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const files = Array.from(inputEl.files || []);
    inputEl.value = '';
    const id = this.activeThread()?.docId;
    if (!id || files.length === 0) return;

    this.isUploading.set(true);
    this.errorMessage.set('');
    try {
      const uploaded: SupportAttachment[] = [];
      for (const file of files) {
        uploaded.push(await this.supportService.uploadAttachment(file, { threadId: id }));
      }
      this.replyAttachments.update((prev) => [...prev, ...uploaded]);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Attachment upload failed.');
    } finally {
      this.isUploading.set(false);
    }
  }

  removeReplyAttachment(id: string): void {
    this.replyAttachments.update((prev) => prev.filter((a) => a.id !== id));
  }

  async submitGuestRequest(): Promise<void> {
    if (!this.canSubmitGuest()) return;
    this.isSubmitting.set(true);
    this.errorMessage.set('');
    this.successMessage.set('');
    try {
      const email = this.guestEmail().trim().toLowerCase();
      await this.supportService.createThread({
        guestName: this.guestName().trim(),
        guestEmail: email,
        website: this.guestWebsite(),
        category: this.newCategory(),
        subject: this.newSubject().trim(),
        bodyText: this.newBody().trim(),
      });
      this.guestSubmittedEmail.set(email);
      this.newSubject.set('');
      this.newBody.set('');
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Could not send message. Please try again.',
      );
    } finally {
      this.isSubmitting.set(false);
    }
  }

  async submitMemberNewThread(): Promise<void> {
    if (!this.canSubmitMemberNew()) return;
    this.isSubmitting.set(true);
    this.errorMessage.set('');
    this.successMessage.set('');
    try {
      const res = await this.supportService.createThread({
        category: this.newCategory(),
        subject: this.newSubject().trim(),
        bodyText: this.newBody().trim(),
        attachments: this.newAttachments(),
      });
      this.newSubject.set('');
      this.newBody.set('');
      this.newAttachments.set([]);
      this.showNewForm.set(false);
      this.routingService.navigateTo(`support/${res.threadId}`);
    } catch (err: unknown) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Could not create conversation.',
      );
    } finally {
      this.isSubmitting.set(false);
    }
  }

  async submitReply(): Promise<void> {
    const t = this.activeThread();
    const bodyText = this.replyText().trim();
    if (!t || !bodyText) return;
    this.isSubmitting.set(true);
    this.errorMessage.set('');
    try {
      await this.supportService.replyToThread({
        threadId: t.docId,
        bodyText,
        attachments: this.replyAttachments(),
      });
      this.replyText.set('');
      this.replyAttachments.set([]);
    } catch (err: unknown) {
      this.errorMessage.set(err instanceof Error ? err.message : 'Could not send reply.');
    } finally {
      this.isSubmitting.set(false);
    }
  }
}
