import {
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  linkedSignal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { StudentLevel, ApplicationLevel } from '../../../functions/src/data-model/curriculum';
import { Member, MembershipType } from '../../../functions/src/data-model/members';
import { SearchableSet, structuredSearchMatchTier } from '../searchable-set';
import { getAllMemberTags } from '../member-tags';

import { MemberRowHeaderComponent } from '../member-row-header/member-row-header';
import { IconComponent } from '../icons/icon.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import { FirebaseStateService } from '../firebase-state.service';
import { RoutingService } from '../routing.service';
import { MemberListPathPatterns, Views } from '../app.config';

export enum MemberSortField {
  Id = 'id',
  Name = 'name',
  Level = 'level',
  LastUpdated = 'lastUpdated',
  MembershipExpiry = 'membershipExpiry',
  InstructorId = 'instructorId',
}

export enum SortDirection {
  Asc = 'asc',
  Desc = 'desc',
}

export const SORT_FIELD_LABELS: { value: MemberSortField; label: string }[] = [
  { value: MemberSortField.Id, label: 'Member ID' },
  { value: MemberSortField.Name, label: 'Name' },
  { value: MemberSortField.Level, label: 'Level' },
  { value: MemberSortField.LastUpdated, label: 'Last Updated' },
  { value: MemberSortField.MembershipExpiry, label: 'Membership Expiry' },
  { value: MemberSortField.InstructorId, label: 'Instructor ID' },
];

// Numeric ordering for StudentLevel (higher = more advanced).
const STUDENT_LEVEL_ORDER: Record<string, number> = {
  [StudentLevel.None]: 0,
  [StudentLevel.Entry]: 1,
  [StudentLevel.Level1]: 2,
  [StudentLevel.Level2]: 3,
  [StudentLevel.Level3]: 4,
  [StudentLevel.Level4]: 5,
  [StudentLevel.Level5]: 6,
  [StudentLevel.Level6]: 7,
  [StudentLevel.Level7]: 8,
  [StudentLevel.Level8]: 9,
  [StudentLevel.Level9]: 10,
  [StudentLevel.Level10]: 11,
  [StudentLevel.Level11]: 12,
};

// Numeric ordering for ApplicationLevel (higher = more advanced).
const APP_LEVEL_ORDER: Record<string, number> = {
  [ApplicationLevel.None]: 0,
  [ApplicationLevel.Level1]: 1,
  [ApplicationLevel.Level2]: 2,
  [ApplicationLevel.Level3]: 3,
  [ApplicationLevel.Level4]: 4,
  [ApplicationLevel.Level5]: 5,
  [ApplicationLevel.Level6]: 6,
};

function compareMembersByField(a: Member, b: Member, field: MemberSortField, dir: SortDirection): number {
  const mul = dir === SortDirection.Asc ? 1 : -1;
  switch (field) {
    case MemberSortField.Id:
      return mul * (a.memberId || '').localeCompare(b.memberId || '', undefined, { numeric: true });
    case MemberSortField.Name:
      return mul * (a.name || '').localeCompare(b.name || '');
    case MemberSortField.Level: {
      const sA = STUDENT_LEVEL_ORDER[a.studentLevel] ?? 0;
      const sB = STUDENT_LEVEL_ORDER[b.studentLevel] ?? 0;
      if (sA !== sB) return mul * (sA - sB);
      const aA = APP_LEVEL_ORDER[a.applicationLevel] ?? 0;
      const aB = APP_LEVEL_ORDER[b.applicationLevel] ?? 0;
      return mul * (aA - aB);
    }
    case MemberSortField.LastUpdated:
      return mul * String(a.lastUpdated || '').localeCompare(String(b.lastUpdated || ''));
    case MemberSortField.MembershipExpiry:
      return mul * (a.currentMembershipExpires || '').localeCompare(b.currentMembershipExpires || '');
    case MemberSortField.InstructorId:
      return mul * (a.primaryInstructorId || '').localeCompare(b.primaryInstructorId || '', undefined, { numeric: true });
    default:
      return 0;
  }
}

@Component({
  selector: 'app-member-list',
  standalone: true,
  imports: [CommonModule, FormsModule, MemberRowHeaderComponent, IconComponent, SpinnerComponent],
  templateUrl: './member-list.html',
  styleUrl: './member-list.scss',
})
export class MemberListComponent {
  readonly sortFieldOptions = SORT_FIELD_LABELS;
  routingService: RoutingService<MemberListPathPatterns> = inject(RoutingService<MemberListPathPatterns>);
  firebaseStateService = inject(FirebaseStateService);
  user = this.firebaseStateService.user;
  canMakeNewMembers = computed(() => {
    const user = this.user();
    if (!user) {
      console.warn('Got to members list without a valid user.');
      return false;
    }
    return user.isAdmin;
  });

  memberSet = input.required<SearchableSet<'docId', Member>>();
  jumpToMember = input<string>('');
  basePath = input<string>('');
  hideInactive = input<boolean>(false);
  instructorName = input<string>('');
  instructorId = input<string>('');

  private static readonly LIST_VIEWS: ReadonlySet<string> = new Set([
    Views.ManageMembers,
    Views.MyStudents,
    Views.SchoolMembers,
    Views.InstructorStudents,
  ]);

  private activeListUrlParams = computed(() => {
    const match = this.routingService.matchedPatternId();
    if (!match || !MemberListComponent.LIST_VIEWS.has(match)) return null;
    return this.routingService.signals[match]?.urlParams ?? null;
  });

  searchTerm = computed(() => {
    return this.activeListUrlParams()?.q() ?? '';
  });

  // ── Tag filter ──
  tagFilterMenuOpen = signal(false);

  /** Currently selected tags from URL params (comma-separated). */
  selectedTags = computed<Set<string>>(() => {
    const raw = this.activeListUrlParams()?.tag() || '';
    if (raw) return new Set(raw.split(',').map(t => t.trim()).filter(Boolean));
    return new Set<string>();
  });

  /** Convenience: true when at least one tag is selected. */
  hasTagFilter = computed(() => this.selectedTags().size > 0);

  /** All unique tags (member tags + meta-tags) across every loaded member. */
  allAvailableTags = computed<string[]>(() => {
    const members = this.memberSet().entries();
    const tagSet = new Set<string>();
    for (const m of members) {
      for (const t of getAllMemberTags(m)) {
        tagSet.add(t);
      }
    }
    return [...tagSet].sort((a, b) => a.localeCompare(b));
  });

  isTagSelected(tag: string): boolean {
    return this.selectedTags().has(tag);
  }

  onSelectTag(tag: string) {
    const params = this.activeListUrlParams();
    if (!params) return;
    const current = new Set(this.selectedTags());
    if (current.has(tag)) {
      current.delete(tag);
    } else {
      current.add(tag);
    }
    params.tag.set([...current].join(','));
    this.limit.set(50);
  }

  removeTag(tag: string) {
    this.onSelectTag(tag); // toggle off
  }

  clearTagFilter() {
    const params = this.activeListUrlParams();
    if (!params) return;
    params.tag.set('');
    this.tagFilterMenuOpen.set(false);
    this.limit.set(50);
  }

  toggleTagMenu() {
    this.tagFilterMenuOpen.update(v => !v);
  }

  // Sort state — backed by URL params so sort is shareable via links.
  SortDirection = SortDirection;

  private static readonly VALID_SORT_FIELDS = new Set(
    SORT_FIELD_LABELS.map(o => o.value),
  );

  sortField = computed<MemberSortField>(() => {
    const params = this.activeListUrlParams();
    if (params) {
      const sortField = params.sortBy() as MemberSortField;
      if (MemberListComponent.VALID_SORT_FIELDS.has(sortField)) {
        return sortField;
      }
    }
    return MemberSortField.LastUpdated;
  });

  sortDirection = computed<SortDirection>(() => {
    const params = this.activeListUrlParams();
    if (params) {
      const sortDir = params.sortDir();
      if (sortDir === SortDirection.Asc || sortDir === SortDirection.Desc) {
        return sortDir;
      }
    }
    return SortDirection.Desc;
  });

  onSortFieldChange(value: MemberSortField) {
    const params = this.activeListUrlParams();
    if (!params) return;
    params.sortBy.set(value);
  }

  toggleSortDirection() {
    const next = this.sortDirection() === SortDirection.Asc ? SortDirection.Desc : SortDirection.Asc;
    const params = this.activeListUrlParams();
    if (!params) return;
    params.sortDir.set(next);
  }

  // Inactive member filtering
  private static readonly INACTIVE_TYPES: string[] = [MembershipType.Inactive, MembershipType.Deceased];
  showInactiveMembers = linkedSignal(() => !this.hideInactive());

  private allSearchResults = computed(() =>
    this.memberSet().search(this.searchTerm(), {
      prioritizeDigitsAsId: true,
      interpretQuotesAsStrict: true,
    }),
  );

  /** Members after applying the optional tag filter. */
  private tagFilteredResults = computed(() => {
    const all = this.allSearchResults();
    const tags = this.selectedTags();
    if (tags.size === 0) return all;
    return all.filter(m => {
      const memberTags = getAllMemberTags(m);
      return [...tags].every(t => memberTags.includes(t));
    });
  });

  /** Members after filtering out inactive/deceased (when hidden). */
  private activeSearchResults = computed(() => {
    const all = this.tagFilteredResults();
    if (this.showInactiveMembers()) return all;
    return all.filter(m => !MemberListComponent.INACTIVE_TYPES.includes(m.membershipType));
  });

  /** Count of inactive/deceased members hidden by the filter. */
  hiddenInactiveCount = computed(() => {
    if (this.showInactiveMembers()) return 0;
    return this.tagFilteredResults().length - this.activeSearchResults().length;
  });

  // Expose signals from the service to the template
  limit = signal(50);
  members = computed(() => {
    const all = this.activeSearchResults();
    const field = this.sortField();
    const dir = this.sortDirection();
    const term = this.searchTerm().trim();
    const tierConfig = term
      ? {
          digitIdFields: ['instructorId'],
          memberIdFields: ['memberId'],
          emailFields: ['emails', 'publicEmail'],
          matchDigits: true,
        }
      : null;
    const sorted = [...all].sort((a, b) => {
      if (tierConfig) {
        const tierA = structuredSearchMatchTier(a as unknown as Record<string, unknown>, term, tierConfig);
        const tierB = structuredSearchMatchTier(b as unknown as Record<string, unknown>, term, tierConfig);
        if (tierA !== null && tierB !== null && tierA !== tierB) {
          return tierA - tierB;
        }
      }
      return compareMembersByField(a, b, field, dir);
    });
    return sorted.slice(0, this.limit());
  });
  totalMembers = computed(
    () => this.activeSearchResults().length,
  );

  duplicateMemberIdEntries = computed(() => {
    const entries = this.memberSet().entries();
    const seen = new Set<string>();
    const dups = new Set<string>();
    for (const entry of entries) {
      if (!entry.memberId) continue;
      if (seen.has(entry.memberId)) {
        dups.add(entry.memberId);
      }
      seen.add(entry.memberId);
    }
    return entries.filter((e) => e.memberId && dups.has(e.memberId));
  });
  errorsExist = computed(() => this.duplicateMemberIdEntries().length > 0);
  showErrors = signal(false);

  missingMemberIdEntries = computed(() => {
    return this.memberSet().entries().filter(
      (m) =>
        !m.memberId && m.membershipType !== MembershipType.NotYetAMember,
    );
  });
  missingMemberErrorsExist = computed(() => this.missingMemberIdEntries().length > 0);
  showMissingMemberErrors = signal(false);

  toggleMissingMemberErrors() {
    this.showMissingMemberErrors.set(!this.showMissingMemberErrors());
  }

  duplicateInstructorIdEntries = computed(() => {
    const entries = this.memberSet().entries();
    const seen = new Set<string>();
    const dups = new Set<string>();
    for (const entry of entries) {
      const id = entry.instructorId;
      if (!id) continue;
      if (seen.has(id)) {
        dups.add(id);
      }
      seen.add(id);
    }
    return entries.filter((e) => e.instructorId && dups.has(e.instructorId));
  });
  instructorErrorsExist = computed(() => this.duplicateInstructorIdEntries().length > 0);
  showInstructorErrors = signal(false);

  loading = computed(() => this.memberSet().loading());
  error = computed(() => this.memberSet().error());

  toggleErrors() {
    this.showErrors.set(!this.showErrors());
  }

  toggleInstructorErrors() {
    this.showInstructorErrors.set(!this.showInstructorErrors());
  }

  showAll() {
    this.limit.set(Infinity);
  }

  jumpToMemberRoute = computed(() => {
    return this.activeListUrlParams()?.jumpTo() ?? '';
  });

  constructor() {
    effect(() => {
      // jumpToMember could come from Input or route
      const jumpTo = this.jumpToMemberRoute() || this.jumpToMember();
      if (jumpTo && jumpTo !== '') {
        // Find the element and scroll smoothly to it
        setTimeout(() => {
          const el = document.getElementById('member-' + jumpTo);
          if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el.classList.add('jump-highlight');
            setTimeout(() => el.classList.remove('jump-highlight'), 2000);
          }
        }, 100);
      }
    });
  }

  onSearch(event: Event) {
    const value = (event.target as HTMLInputElement).value;
    const params = this.activeListUrlParams();
    if (params) {
      params.q.set(value);
    }
    this.limit.set(50);
  }

  memberLink(member: Member): string | null {
    if (!member) return null;

    const base = this.basePath();
    if (base) {
      const hasDups = this.duplicateMemberIdEntries().some(m => m.memberId === member.memberId);
      const isMissing = !member.memberId;
      const idToRoute = (hasDups || isMissing) ? member.docId : member.memberId;
      return `/${base}/${idToRoute}`;
    } else {
      console.warn('memberLink called but no basePath was provided to member-list component.');
      return null;
    }
  }

  newMember() {
    const base = this.basePath();
    if (base) {
      this.routingService.navigateTo(`new-member?basePath=${encodeURIComponent(base)}`);
    } else {
      console.warn('newMember called but no basePath was provided to member-list component.');
    }
  }

  isMemberInactive(member: Member): boolean {
    return MemberListComponent.INACTIVE_TYPES.includes(member.membershipType);
  }

  // Prevent navigation when the user is selecting text by drag.
  onCardClick(event: MouseEvent) {
    const selection = window.getSelection();
    if (selection && selection.toString().length > 0) {
      event.preventDefault();
    }
  }

}
