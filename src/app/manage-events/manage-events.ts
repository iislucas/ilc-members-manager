/* manage-events.ts
 *
 * Admin component for managing all events in the /events collection.
 * Provides search, status filtering, and links to edit individual events.
 * Follows the member-list filtering pattern with URL-param-backed state.
 * Proposed events are prioritised at the top of the list.
 */

import {
  Component,
  inject,
  signal,
  computed,
  ChangeDetectionStrategy,
  effect,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService } from '../firebase-state.service';
import { Views } from '../app.config';
import { IlcEvent, EventStatus, eventStatusLabel } from '../../../functions/src/data-model/events';
import { IconComponent } from '../icons/icon.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import { RoutingService } from '../routing.service';
import { AppPathPatterns } from '../app.config';
import { EventItemComponent } from '../events-calendar/event-item/event-item';

export enum EventSortField {
  Start = 'start',
  CreatedAt = 'createdAt',
  LastUpdated = 'lastUpdated',
  Title = 'title',
}

export enum SortDirection {
  Asc = 'asc',
  Desc = 'desc',
}

export const EVENT_SORT_FIELD_LABELS: { value: EventSortField; label: string }[] = [
  { value: EventSortField.Start, label: 'Event Date' },
  { value: EventSortField.CreatedAt, label: 'Created' },
  { value: EventSortField.LastUpdated, label: 'Last Updated' },
  { value: EventSortField.Title, label: 'Title' },
];

const RECENT_EVENTS_LIMIT = 100;

@Component({
  selector: 'app-manage-events',
  standalone: true,
  imports: [FormsModule, IconComponent, SpinnerComponent, EventItemComponent],
  templateUrl: './manage-events.html',
  styleUrl: './manage-events.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ManageEventsComponent {
  routingService: RoutingService<AppPathPatterns> = inject(RoutingService<AppPathPatterns>);
  private dataService = inject(DataManagerService);
  private firebaseState = inject(FirebaseStateService);
  userIsAdmin = computed(() => this.firebaseState.user()?.isAdmin ?? false);
  createEventHref = computed(() => this.routingService.hrefForView(Views.ProposeEvent));

  // Constants for template
  EventStatus = EventStatus;
  SortDirection = SortDirection;
  sortFieldOptions = EVENT_SORT_FIELD_LABELS;
  statusOptions = [
    EventStatus.Proposed,
    EventStatus.Listed,
    EventStatus.Rejected,
    EventStatus.Cancelled,
  ];

  // State
  public isLoading = computed(
    () => this.dataService.events.loading() && this.dataService.events.entries().length === 0,
  );
  public errorMessage = computed(() => this.dataService.events.error() || null);
  public statusFilterMenuOpen = signal(false);

  // URL-param backed state — defaults show upcoming/recent events (3 days ago → future).
  private defaultStartDate = (() => {
    const d = new Date();
    d.setDate(d.getDate() - 3);
    return d.toISOString().split('T')[0];
  })();

  public searchMode = signal<'recent' | 'term' | 'date'>('date');
  public searchField = signal<'title' | 'location' | 'ownerEmails' | 'leadingInstructorId' | 'ownerDocId' | 'memberDocId'>('title');
  public searchTerm = signal('');
  public startDate = signal<string>(this.defaultStartDate);
  public endDate = signal<string>('');

  public sortField = signal<EventSortField>(EventSortField.Start);
  public sortDirection = signal<SortDirection>(SortDirection.Asc);
  public statusFilter = signal<string>('');

  private eventSignals = this.routingService.signals[Views.ManageEvents];
  private initialised = false;

  public searched = computed(() => {
    const mode = this.searchMode();
    if (mode === 'term') return Boolean(this.searchTerm().trim());
    if (mode === 'date') return Boolean(this.startDate() || this.endDate());
    return false;
  });

  // Filtered and sorted events, computed reactively over dataService.events
  events = computed(() => {
    const all = this.dataService.events.entries();
    const mode = this.searchMode();
    const searchField = this.searchField();
    const term = this.searchTerm().trim().toLowerCase();
    const start = this.startDate();
    const end = this.endDate();
    const status = this.statusFilter();
    const field = this.sortField();
    const dir = this.sortDirection();

    let filtered = status ? all.filter((e) => e.status === status) : all;

    if (mode === 'term' && term) {
      filtered = filtered.filter((e) => {
        if (searchField === 'ownerEmails') {
          return (
            (e.ownerEmails || []).some((em) => em.toLowerCase().includes(term)) ||
            (e.managerEmails || []).some((em) => em.toLowerCase().includes(term))
          );
        }
        if (searchField === 'ownerDocId' || searchField === 'memberDocId') {
          return (
            (e.ownerDocId || '').toLowerCase() === term ||
            (e.managerDocIds || []).some((mId) => mId.toLowerCase() === term)
          );
        }
        const val = String((e as Record<string, unknown>)[searchField] || '').toLowerCase();
        return val.includes(term);
      });
    } else if (mode === 'date' && (start || end)) {
      filtered = filtered.filter((e) => {
        if (start && (!e.start || e.start < start)) return false;
        if (end && (!e.start || e.start > end + 'T23:59:59.999Z')) return false;
        return true;
      });
    } else {
      const byRecent = [...filtered].sort((a, b) =>
        (b.lastUpdated || '').localeCompare(a.lastUpdated || ''),
      );
      const topRecent = byRecent.slice(0, RECENT_EVENTS_LIMIT);
      if (!status) {
        const merged = new Map<string, IlcEvent>();
        for (const e of topRecent) merged.set(e.docId, e);
        for (const e of filtered) {
          if (e.status === EventStatus.Proposed) merged.set(e.docId, e);
        }
        filtered = Array.from(merged.values());
      } else {
        filtered = topRecent;
      }
    }

    const mul = dir === SortDirection.Asc ? 1 : -1;

    return [...filtered].sort((a, b) => {
      // Proposed events always at top
      if (a.status === EventStatus.Proposed && b.status !== EventStatus.Proposed) return -1;
      if (b.status === EventStatus.Proposed && a.status !== EventStatus.Proposed) return 1;

      switch (field) {
        case EventSortField.Start:
          return mul * (a.start || '').localeCompare(b.start || '');
        case EventSortField.CreatedAt:
          return mul * (a.createdAt || '').localeCompare(b.createdAt || '');
        case EventSortField.LastUpdated:
          return mul * (a.lastUpdated || '').localeCompare(b.lastUpdated || '');
        case EventSortField.Title:
          return mul * (a.title || '').localeCompare(b.title || '');
        default:
          return 0;
      }
    });
  });

  constructor() {
    effect(() => {
      const mode = this.eventSignals.urlParams.searchMode() as 'recent' | 'term' | 'date';
      const field = this.eventSignals.urlParams.searchField();
      const q = this.eventSignals.urlParams.q();
      const start = this.eventSignals.urlParams.startDate();
      const end = this.eventSignals.urlParams.endDate();
      const sortBy = this.eventSignals.urlParams.sortBy();
      const sortDir = this.eventSignals.urlParams.sortDir();
      const status = this.eventSignals.urlParams.status();

      if (this.initialised) return;
      this.initialised = true;

      this.searchMode.set(mode || 'date');
      this.searchField.set((field || 'title') as 'title' | 'location' | 'ownerEmails' | 'leadingInstructorId' | 'ownerDocId' | 'memberDocId');
      this.searchTerm.set(q);
      this.startDate.set(start || this.defaultStartDate);
      this.endDate.set(end);
      this.sortField.set((sortBy as EventSortField) || EventSortField.Start);
      this.sortDirection.set((sortDir === 'asc' || sortDir === 'desc') ? sortDir as SortDirection : SortDirection.Asc);
      this.statusFilter.set(status);
    });
  }

  public syncUrlParams() {
    this.eventSignals.urlParams.searchMode.set(this.searchMode());
    this.eventSignals.urlParams.searchField.set(this.searchField());
    this.eventSignals.urlParams.q.set(this.searchTerm());
    this.eventSignals.urlParams.startDate.set(this.startDate());
    this.eventSignals.urlParams.endDate.set(this.endDate());
    this.eventSignals.urlParams.sortBy.set(this.sortField());
    this.eventSignals.urlParams.sortDir.set(this.sortDirection());
    this.eventSignals.urlParams.status.set(this.statusFilter());
  }

  setSearchMode(mode: 'recent' | 'term' | 'date') {
    this.searchMode.set(mode);
    if (mode === 'recent') {
      this.searchTerm.set('');
      this.startDate.set('');
      this.endDate.set('');
    }
    this.syncUrlParams();
  }

  search() {
    this.syncUrlParams();
  }

  onSortFieldChange(value: EventSortField) {
    this.sortField.set(value);
    this.syncUrlParams();
  }

  toggleSortDirection() {
    const next = this.sortDirection() === SortDirection.Asc ? SortDirection.Desc : SortDirection.Asc;
    this.sortDirection.set(next);
    this.syncUrlParams();
  }

  onFilterChange() {
    this.syncUrlParams();
  }

  toggleStatusMenu() {
    this.statusFilterMenuOpen.update(v => !v);
  }

  clearStatusFilter() {
    this.statusFilter.set('');
    this.statusFilterMenuOpen.set(false);
    this.onFilterChange();
  }

  // Admin quick actions
  async setStatus(docId: string, status: EventStatus) {
    try {
      await this.dataService.events.update(docId, { status });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error('Error updating event status:', error);
      alert('Failed to update status: ' + message);
    }
  }

  // Stays inside the manage-events subtree, so the breadcrumbs and back link on
  // the editor lead back here rather than into the public events pages.
  editLink(event: IlcEvent): string {
    return `/manage-events/${event.docId}/edit`;
  }

  // Resolve the event creator to a "Name (MemberId)" chip label.
  ownerLabel(event: IlcEvent): string {
    if (!event.ownerDocId) return '';
    // Prefer the fields cached on the event (work for non-instructor creators and
    // when the members collection isn't fully loaded); fall back to a lookup.
    const member = this.dataService.getMemberByDocId(event.ownerDocId);
    const name = event.ownerName || member?.name || '';
    const instructorId = event.ownerInstructorId || member?.instructorId || '';
    const memberId = event.ownerMemberId || member?.memberId || '';
    if (name) {
      if (instructorId) {
        return `${name} [${instructorId}]`;
      }
      return memberId ? `(${memberId}) ${name}` : name;
    }
    // Fallback: show email if available, otherwise just the docId.
    if (event.ownerEmails?.length) {
      return `${event.ownerEmails[0]} (${event.ownerDocId})`;
    }
    return event.ownerDocId;
  }

  // Map event status to a user-friendly display label.
  statusLabel(event: IlcEvent): string {
    return eventStatusLabel(event.status) || event.status;
  }

  // Build a link to the member view for the event owner.
  ownerLink(event: IlcEvent): string {
    if (!event.ownerDocId) return '';
    return this.routingService.hrefForView(Views.ManageMemberView, {
      memberId: event.ownerDocId,
    });
  }

  // Resolve the leading instructor to a "Name (InstructorId)" chip label.
  instructorLabel(event: IlcEvent): string {
    const id = event.leadingInstructorId;
    if (!id) return '';
    const instructor = this.dataService.instructors.get(id);
    if (instructor) {
      return `${instructor.name} [${id}]`;
    }
    return id;
  }

  // Build a link to the Find an Instructor view for the leading instructor.
  // instructorId is a URL param (not a path variable) on this route.
  instructorLink(event: IlcEvent): string {
    const id = event.leadingInstructorId;
    if (!id) return '';
    return this.routingService.hrefWithParams(
      `/instructors/${encodeURIComponent(id)}`,
    );
  }

  // Format raw timestamp / ISO date / Date instance into a user-friendly date string.
  formatTimestamp(val: unknown): string {
    if (!val) return '';
    try {
      let date: Date;
      if (val instanceof Date) {
        date = val;
      } else if (typeof (val as { toDate?: () => Date }).toDate === 'function') {
        date = (val as { toDate: () => Date }).toDate();
      } else if (typeof (val as { seconds?: number }).seconds === 'number') {
        date = new Date((val as { seconds: number }).seconds * 1000);
      } else if (typeof (val as { _seconds?: number })._seconds === 'number') {
        date = new Date((val as { _seconds: number })._seconds * 1000);
      } else {
        date = new Date(val as string | number);
      }
      if (isNaN(date.getTime())) return String(val);
      return date.toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return String(val);
    }
  }

  // Prevent navigation when the user is selecting text by drag.
  onCardClick(event: MouseEvent) {
    const selection = window.getSelection();
    if (selection && selection.toString().length > 0) {
      event.preventDefault();
    }
  }
}
