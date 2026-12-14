/* event-view.ts
 *
 * Component for viewing the full details of a single event.
 * Loads the event by docId from the /events collection.
 */

import { Component, computed, effect, inject, input, OnInit, output, signal } from '@angular/core';
import { formatDateRange } from '../format-date-range';
import { RoutingService } from '../../routing.service';
import { AppPathPatterns, Views } from '../../app.config';
import { IconComponent } from '../../icons/icon.component';
import { SpinnerComponent } from '../../spinner/spinner.component';
import {
  IlcEvent,
  EventStatus,
  eventStatusLabel,
  initEvent,
  eventContacts,
  EventRegistration,
  EventRegistrationQuestionResponse,
  formatQuestionResponseValue,
  hasQuestionResponseValue,
  Product,
  isEventPast,
  AttendanceType,
  formatProductPriceRange,
} from '../../../../functions/src/data-model/events';
import { FirebaseStateService } from '../../firebase-state.service';
import { DataManagerService } from '../../data-manager.service';
import { ProductService } from '../../product.service';
import { MarkdownViewer } from '../../markdown-editor/markdown-viewer';
import { InlineAuthComponent } from '../../inline-auth/inline-auth.component';
import { InlineLinkedTextComponent } from '../../inline-links/inline-linked-text.component';
import { EventQrModalComponent } from '../event-qr-modal/event-qr-modal';

@Component({
  selector: 'app-event-view',
  standalone: true,
  imports: [
    IconComponent,
    SpinnerComponent,
    MarkdownViewer,
    InlineAuthComponent,
    InlineLinkedTextComponent,
    EventQrModalComponent,
  ],
  templateUrl: './event-view.html',
  styleUrl: './event-view.scss',
})
export class EventViewComponent implements OnInit {
  routingService = inject(RoutingService<AppPathPatterns>);
  firebaseState = inject(FirebaseStateService);
  private dataService = inject(DataManagerService);
  protected productService = inject(ProductService);

  eventId = input.required<string>();
  titleLoaded = output<string>();

  user = this.firebaseState.user;

  showDraftLogin = signal(false);
  showInPersonLogin = signal(false);
  showOnlineLogin = signal(false);
  showVideoLogin = signal(false);
  manageMenuOpen = signal(false);
  qrModalOpen = signal(false);

  toggleManageMenu(): void {
    this.manageMenuOpen.update((v) => !v);
  }

  closeManageMenu(): void {
    this.manageMenuOpen.set(false);
  }

  openQrModal(): void {
    this.manageMenuOpen.set(false);
    this.qrModalOpen.set(true);
  }

  closeQrModal(): void {
    this.qrModalOpen.set(false);
  }

  toggleDraftLogin(): void {
    this.showDraftLogin.update((v) => !v);
  }

  toggleInPersonLogin(): void {
    this.showInPersonLogin.update((v) => !v);
  }

  toggleOnlineLogin(): void {
    this.showOnlineLogin.update((v) => !v);
  }

  toggleVideoLogin(): void {
    this.showVideoLogin.update((v) => !v);
  }

  event = signal<IlcEvent | null>(null);
  product = signal<Product | null>(null);
  registration = signal<EventRegistration | null>(null);
  registrationCount = signal<number>(0);
  isLoading = signal(true);
  errorMessage = signal<string | null>(null);
  imageLoaded = signal(false);

  hasPaidRegistration = computed(() => !!this.registration());
  protected readonly formatQuestionResponseValue = formatQuestionResponseValue;

  answeredQuestionResponses = computed<EventRegistrationQuestionResponse[]>(() => {
    const reg = this.registration();
    if (!reg) return [];
    return reg.questionResponses.filter((r) => hasQuestionResponseValue(r));
  });

  registrationSetupUrl = computed(() => {
    const eventId = this.eventId();
    if (!eventId) return '';
    return this.routingService.hrefForView(Views.ManageEventRegistration, { eventId });
  });

  productEditUrl = computed(() => {
    const ev = this.event();
    if (!ev?.productId) return null;
    return this.registrationSetupUrl() || null;
  });

  getProductPriceRange(product: Product): string {
    return formatProductPriceRange(product);
  }

  canAccessInPerson = computed(() => {
    if (this.canEdit()) return true;
    const reg = this.registration();
    return reg
      ? reg.attendance === AttendanceType.InPerson || reg.attendance === AttendanceType.InPersonAndOnline
      : false;
  });

  canAccessOnline = computed(() => {
    if (this.canEdit()) return true;
    const reg = this.registration();
    return reg
      ? reg.attendance === AttendanceType.Online || reg.attendance === AttendanceType.InPersonAndOnline
      : false;
  });

  canAccessRegistrationDetails = computed(() => {
    if (this.canEdit()) return true;
    return Boolean(this.registration());
  });

  canAccessVideo = computed(() => {
    if (this.canEdit()) return true;
    const reg = this.registration();
    return reg ? reg.hasVideoAccess : false;
  });

  isPastEvent = computed(() => isEventPast(this.event()));

  isVideoPurchaseAvailable = computed(() => {
    const prod = this.product();
    return Boolean(prod && (prod.allowVideoOnly || prod.allowVideo));
  });

  isLiveRegistrationOpen = computed(() => {
    return !this.isPastEvent() && Boolean(this.event()?.productId || this.product());
  });

  registrationsUrl = computed(() => {
    return this.routingService.hrefForView(Views.EventRegistrations, { eventId: this.eventId() });
  });

  publicEventUrl = computed(() => {
    const eventId = this.eventId();
    if (!eventId) return '';
    return this.routingService.hrefForView(Views.EventView, { eventId });
  });

  registerUrl = computed(() => {
    const pId = this.event()?.productId || this.product()?.docId;
    if (!pId) return null;
    return this.routingService.hrefForView(Views.EventRegister, { eventId: this.eventId() });
  });

  effectivePurchaseDetailsMarkdown = computed(() => {
    return this.event()?.purchaseDetailsMarkdown || this.product()?.purchaseDetailsMarkdown || '';
  });

  effectiveInPersonDetailsMarkdown = computed(() => {
    return this.event()?.inPersonDetailsMarkdown || this.product()?.inPersonDetailsMarkdown || '';
  });

  effectiveOnlineJoiningLink = computed(() => {
    return this.event()?.onlineJoiningLink || this.product()?.onlineJoiningLink || '';
  });

  videoWatchUrl = computed(() => {
    const ev = this.event();
    const prod = this.product();
    const vid = ev?.recordedVideoId || prod?.recordedVideoId;
    if (vid) {
      // If vid is a series ID, route to the first episode in that series
      const allVideos = this.dataService.videos.entries();
      const seriesVideos = allVideos.filter((v) => v.seriesId === vid || v.forVodPageId === vid);
      if (seriesVideos.length > 0) {
        const sorted = [...seriesVideos].sort((a, b) => (a.seriesPartIndex || 0) - (b.seriesPartIndex || 0));
        return this.routingService.hrefForView(Views.VideoView, { videoId: sorted[0].docId });
      }
      return this.routingService.hrefForView(Views.VideoView, { videoId: vid });
    }
    return ev?.recordedVideoUrl || prod?.recordedVideoUrl || null;
  });

  dateDisplay = computed(() => {
    const ev = this.event();
    if (!ev) return '';
    return formatDateRange(ev.start, ev.end);
  });

  instructorLabel = computed(() => {
    const id = this.event()?.leadingInstructorId;
    if (!id) return '';
    const instructor = this.dataService.instructors.get(id);
    if (instructor) {
      return `${instructor.name} [${id}]`;
    }
    return id;
  });

  instructorLink = computed(() => {
    const ev = this.event();
    const id = ev?.leadingInstructorId;
    if (!id) return '';
    return `/instructors/${encodeURIComponent(id)}`;
  });

  contacts = computed(() => {
    const ev = this.event();
    return ev ? eventContacts(ev) : [];
  });

  instructorProfileLink(instructorId: string): string {
    return instructorId ? `/instructors/${encodeURIComponent(instructorId)}` : '';
  }

  userEmails = computed(() => {
    const user = this.firebaseState.user();
    if (!user) return [];
    const emails = [user.firebaseUser?.email, ...(user.member?.emails || [])];
    return emails.filter(Boolean).map((e) => (e as string).toLowerCase().trim());
  });

  userMemberDocId = computed(() => this.firebaseState.user()?.member?.docId || '');

  isOwner = computed(() => {
    const ev = this.event();
    const docId = this.userMemberDocId();
    const emails = this.userEmails();
    if (!ev) return false;
    if (docId && ev.ownerDocId === docId) return true;
    if (ev.ownerEmails?.some((e) => emails.includes(e.toLowerCase().trim()))) return true;
    return false;
  });

  isManager = computed(() => {
    const ev = this.event();
    const docId = this.userMemberDocId();
    const emails = this.userEmails();
    if (!ev) return false;
    if (docId && ev.managerDocIds?.includes(docId)) return true;
    if (ev.managerEmails?.some((e) => emails.includes(e.toLowerCase().trim()))) return true;
    return false;
  });

  isAdmin = computed(() => this.firebaseState.user()?.isAdmin || false);

  canManage = computed(() => this.isAdmin() || this.isOwner() || this.isManager());
  canEdit = computed(() => this.isAdmin() || this.isOwner() || this.isManager());

  isDraftRestricted = computed(() => {
    const ev = this.event();
    return ev?.status === EventStatus.Draft && !this.canManage();
  });

  statusLabel = computed(() => eventStatusLabel(this.event()?.status));
  statusClass = computed(() => 'event-status-chip status-' + (this.event()?.status || 'proposed'));

  editUrl = computed(() => {
    const view = this.routingService.matchedPatternId();
    const eventId = this.eventId();
    if (view === Views.MyEventView) {
      return this.routingService.hrefForView(Views.MyEventEdit, { eventId });
    }
    if (view === Views.ManageEventView) {
      return this.routingService.hrefForView(Views.ManageEventEdit, { eventId });
    }
    return this.routingService.hrefForView(Views.EventEdit, { eventId });
  });

  constructor() {
    // Keep viewed event reactive to live collection delta updates.
    effect(() => {
      const id = this.eventId();
      if (!id) return;
      const live = this.dataService.events?.get?.(id);
      if (live) {
        this.event.set(live);
      }
    });

    // Subscribe directly to the event document for real-time cross-device updates.
    effect((onCleanup) => {
      const id = this.eventId();
      if (!id || typeof this.dataService.watchEvent !== 'function') {
        return;
      }
      const unsub = this.dataService.watchEvent(id, (live) => {
        if (live) {
          this.event.set(live);
          this.titleLoaded.emit(live.title);
        }
      });
      onCleanup(() => unsub());
    });

    effect(async () => {
      // Re-check registration when auth resolves or changes
      const user = this.firebaseState.user();
      if (user) {
        this.showDraftLogin.set(false);
        this.showInPersonLogin.set(false);
        this.showOnlineLogin.set(false);
        this.showVideoLogin.set(false);
      }
      const ev = this.event();
      if (ev) {
        await this.loadUserRegistration(ev);
      }
    });
  }

  ngOnInit() {
    window.scrollTo(0, 0);
    this.loadEvent();
  }

  async loadUserRegistration(event: IlcEvent) {
    const eventId = this.eventId();
    const user = this.firebaseState.user();
    const memberDocId = user?.member?.docId;
    const emails = this.userEmails();

    try {
      if (!this.product()) {
        const prod = event.productId
          ? await this.productService.getProduct(event.productId)
          : await this.productService.getProductByEventId(eventId);
        if (prod) this.product.set(prod);
      }

      const reg = await this.productService.getUserRegistrationForEvent(
        eventId,
        memberDocId,
        emails,
      );
      this.registration.set(reg || null);

      if (this.canManage()) {
        const allRegs = await this.productService.getEventRegistrations(eventId);
        this.registrationCount.set(allRegs.length);
      }
    } catch (regErr) {
      console.error('Error checking event registration / product:', regErr);
    }
  }

  async loadEvent() {
    this.isLoading.set(true);
    this.errorMessage.set(null);
    try {
      const eventId = this.eventId();
      const event = await this.dataService.getEventById(eventId);
      if (event) {
        this.event.set(event);
        this.titleLoaded.emit(event.title);
        await this.loadUserRegistration(event);
      } else {
        this.errorMessage.set('Event not found.');
      }
    } catch (error) {
      console.error('Error loading event:', error);
      this.errorMessage.set('Failed to load event details.');
    } finally {
      this.isLoading.set(false);
    }
  }
}
