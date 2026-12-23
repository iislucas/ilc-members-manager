/* merge-members-modal.ts
 *
 * Admin modal dialog for merging a duplicate member record into a surviving
 * primary member record. Features an email/name/ID autocomplete with duplicate
 * suggestions, side-by-side member mini-cards with Keep/Remove swap, clear
 * conflict resolution with smart defaults (non-empty wins, higher level wins,
 * union of videos/emails/tags/gradings), and safe confirmation before calling
 * the `mergeMembers` Cloud Function.
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { IconComponent } from '../icons/icon.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import { DataManagerService } from '../data-manager.service';
import { Member, MembershipType } from '../../../functions/src/data-model/members';
import {
  MemberMergePlan,
  MergeChoice,
  MergeChoicesMap,
  MergeFieldKey,
  MergeFieldPlan,
  MergeFieldReason,
  MergeMembersResponse,
  applyMemberMergeChoices,
  computeMemberMergePlan,
} from '../../../functions/src/data-model/member-merge';
import {
  applicationLevelLabel,
  highestMasterLevel,
  masterLevelLabel,
  studentLevelLabel,
} from '../../../functions/src/data-model/curriculum';
import { VideoGrant } from '../../../functions/src/data-model/vod';

const MAX_AUTOCOMPLETE_RESULTS = 12;

@Component({
  selector: 'app-merge-members-modal',
  standalone: true,
  imports: [IconComponent, SpinnerComponent],
  templateUrl: './merge-members-modal.html',
  styleUrl: './merge-members-modal.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'onEscapeKey()',
  },
})
export class MergeMembersModalComponent {
  private dataService = inject(DataManagerService);

  // Inputs
  isOpen = input<boolean>(false);
  member = input.required<Member>();
  allMembers = input.required<Member[]>();

  // Outputs
  beforeRemove = output<MergeMembersResponse>();
  merged = output<MergeMembersResponse>();
  cancelled = output<void>();

  // Enum references for template
  MergeChoice = MergeChoice;
  MergeFieldKey = MergeFieldKey;
  MergeFieldReason = MergeFieldReason;
  MembershipType = MembershipType;

  // Selection & swap state
  selectedOtherMember = signal<Member | null>(null);
  swapped = signal<boolean>(false);

  // Autocomplete search state
  searchTerm = signal<string>('');
  dropdownOpen = signal<boolean>(false);
  highlightedIndex = signal<number>(-1);

  // Conflict resolution overrides & primary email selection
  choiceOverrides = signal<MergeChoicesMap>({});
  selectedPrimaryEmail = signal<string>('');

  // Video grants loaded for both members to preview the union
  keepVideoGrants = signal<VideoGrant[]>([]);
  removeVideoGrants = signal<VideoGrant[]>([]);
  isLoadingVideoGrants = signal<boolean>(false);

  // UI toggles & confirmation state
  showUnchangedFields = signal<boolean>(false);
  showVideoGrantDetails = signal<boolean>(false);
  understoodRisk = signal<boolean>(false);
  isMerging = signal<boolean>(false);
  mergeError = signal<string | null>(null);

  // Derived keep / remove members (respecting Swap toggle)
  keepMember = computed<Member>(() => {
    const other = this.selectedOtherMember();
    if (this.swapped() && other) return other;
    return this.member();
  });

  removeMember = computed<Member | null>(() => {
    const other = this.selectedOtherMember();
    if (!other) return null;
    return this.swapped() ? this.member() : other;
  });

  // Candidate members excluding the starting member
  candidateMembers = computed<Member[]>(() => {
    const currentDocId = this.member().docId;
    return this.allMembers().filter((m) => m.docId && m.docId !== currentDocId);
  });

  // Likely duplicates sharing email, memberId, instructorId, or normalized name
  suggestedDuplicates = computed<Member[]>(() => {
    const base = this.member();
    const baseEmails = new Set((base.emails || []).map((e) => e.toLowerCase().trim()).filter(Boolean));
    const baseName = (base.name || '').trim().toLowerCase();
    const baseMemberId = (base.memberId || '').trim().toLowerCase();
    const baseInstructorId = (base.instructorId || '').trim().toLowerCase();

    return this.candidateMembers()
      .filter((m) => {
        if (baseMemberId && m.memberId && m.memberId.trim().toLowerCase() === baseMemberId) {
          return true;
        }
        if (
          baseInstructorId &&
          m.instructorId &&
          m.instructorId.trim().toLowerCase() === baseInstructorId
        ) {
          return true;
        }
        if (
          baseEmails.size > 0 &&
          (m.emails || []).some((e) => baseEmails.has(e.toLowerCase().trim()))
        ) {
          return true;
        }
        if (baseName.length >= 3 && (m.name || '').trim().toLowerCase() === baseName) {
          return true;
        }
        return false;
      })
      .slice(0, 5);
  });

  // Autocomplete search matches (prioritizing email, memberId, and name matches)
  searchMatches = computed<{ items: Member[]; totalCount: number }>(() => {
    const rawTerm = this.searchTerm().trim().toLowerCase();
    const candidates = this.candidateMembers();
    if (!rawTerm) {
      return {
        items: candidates.slice(0, MAX_AUTOCOMPLETE_RESULTS),
        totalCount: candidates.length,
      };
    }

    const scored: Array<{ member: Member; score: number }> = [];
    for (const m of candidates) {
      const emails = (m.emails || []).map((e) => e.toLowerCase());
      const publicEmail = (m.publicEmail || '').toLowerCase();
      const name = (m.name || '').toLowerCase();
      const memberId = (m.memberId || '').toLowerCase();
      const instructorId = (m.instructorId || '').toLowerCase();

      let score = 0;
      if (emails.some((e) => e === rawTerm) || memberId === rawTerm) {
        score = 100;
      } else if (emails.some((e) => e.startsWith(rawTerm))) {
        score = 90;
      } else if (emails.some((e) => e.includes(rawTerm)) || publicEmail.includes(rawTerm)) {
        score = 80;
      } else if (memberId.startsWith(rawTerm)) {
        score = 75;
      } else if (name.startsWith(rawTerm)) {
        score = 70;
      } else if (name.includes(rawTerm) || memberId.includes(rawTerm) || instructorId === rawTerm) {
        score = 50;
      }

      if (score > 0) {
        scored.push({ member: m, score });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (a.member.name || '').localeCompare(b.member.name || '');
    });

    return {
      items: scored.slice(0, MAX_AUTOCOMPLETE_RESULTS).map((s) => s.member),
      totalCount: scored.length,
    };
  });

  // Merge plan derived from keepMember + removeMember
  mergePlan = computed<MemberMergePlan | null>(() => {
    const remove = this.removeMember();
    if (!remove) return null;
    return computeMemberMergePlan(this.keepMember(), remove);
  });

  // Effective choices combining smart defaults with admin overrides
  effectiveChoices = computed<Record<MergeFieldKey, MergeChoice>>(() => {
    const plan = this.mergePlan();
    if (!plan) return {} as Record<MergeFieldKey, MergeChoice>;
    return {
      ...plan.defaultChoices,
      ...this.choiceOverrides(),
    };
  });

  // Effective primary email
  effectivePrimaryEmail = computed<string>(() => {
    const plan = this.mergePlan();
    if (!plan) return '';
    const chosen = this.selectedPrimaryEmail();
    if (chosen && plan.mergedEmails.includes(chosen)) {
      return chosen;
    }
    return plan.defaultPrimaryEmail;
  });

  // Ordered emails preview (with primary first)
  orderedMergedEmails = computed<string[]>(() => {
    const plan = this.mergePlan();
    if (!plan) return [];
    const primary = this.effectivePrimaryEmail();
    if (!primary) return plan.mergedEmails;
    return [primary, ...plan.mergedEmails.filter((e) => e !== primary)];
  });

  // Normalized emails that were already on the kept member (to badge newly unioned emails)
  keepEmailSet = computed<Set<string>>(() => {
    return new Set(
      (this.keepMember().emails || [])
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    );
  });

  isEmailAddedFromRemove(email: string): boolean {
    return !this.keepEmailSet().has(email.trim().toLowerCase());
  }

  // Live preview of the resulting merged Member document
  mergedPreview = computed<Member | null>(() => {
    const remove = this.removeMember();
    if (!remove) return null;
    return applyMemberMergeChoices(
      this.keepMember(),
      remove,
      this.effectiveChoices(),
      this.effectivePrimaryEmail(),
    );
  });

  // Unchanged / kept non-empty fields for optional inspection
  unchangedNonEmptyFields = computed<MergeFieldPlan[]>(() => {
    const plan = this.mergePlan();
    if (!plan) return [];
    return plan.fields.filter(
      (f) => !f.isConflict && !f.isAutoFilledFromRemove && !f.keepEmpty,
    );
  });

  // Video grants union summary
  videoGrantsSummary = computed(() => {
    const keepGrants = this.keepVideoGrants();
    const removeGrants = this.removeVideoGrants();
    const keepIds = new Set(keepGrants.map((g) => g.videoId || g.docId));
    const removeIds = new Set(removeGrants.map((g) => g.videoId || g.docId));
    const unionIds = new Set([...keepIds, ...removeIds]);
    const addedFromRemove = removeGrants.filter((g) => !keepIds.has(g.videoId || g.docId));
    const sharedCount = [...removeIds].filter((id) => keepIds.has(id)).length;
    return {
      keepCount: keepIds.size,
      removeCount: removeIds.size,
      totalUnique: unionIds.size,
      addedFromRemove,
      sharedCount,
    };
  });

  canConfirmMerge = computed<boolean>(() => {
    return (
      Boolean(this.removeMember()) &&
      this.understoodRisk() &&
      !this.isMerging()
    );
  });

  // Track only the primitive pair key so unrelated field updates on the kept or
  // removed member do not re-trigger video-grant fetches.
  private videoGrantsPairKey = computed<string>(() => {
    if (!this.isOpen()) return '';
    const keepDocId = this.keepMember().docId;
    if (!keepDocId) return '';
    const removeDocId = this.removeMember()?.docId ?? '';
    return `${keepDocId}|${removeDocId}`;
  });

  constructor() {
    // Reset modal state whenever opened or closed
    effect(() => {
      if (!this.isOpen()) {
        this.resetState();
      }
    });

    // Load video grants for both members whenever keep/remove pair changes while open
    effect((onCleanup) => {
      const pairKey = this.videoGrantsPairKey();
      if (!pairKey) {
        this.keepVideoGrants.set([]);
        this.removeVideoGrants.set([]);
        this.isLoadingVideoGrants.set(false);
        return;
      }

      const [keepDocId, removeDocId] = pairKey.split('|');
      let cancelled = false;
      onCleanup(() => {
        cancelled = true;
      });

      this.isLoadingVideoGrants.set(true);
      Promise.all([
        this.dataService.getMemberVideoGrants(keepDocId),
        removeDocId
          ? this.dataService.getMemberVideoGrants(removeDocId)
          : Promise.resolve<VideoGrant[]>([]),
      ])
        .then(([keepGrants, removeGrants]) => {
          if (cancelled) return;
          this.keepVideoGrants.set(keepGrants);
          this.removeVideoGrants.set(removeGrants);
        })
        .catch((err) => {
          if (cancelled) return;
          console.error('Failed to load video grants for merge preview:', err);
          this.keepVideoGrants.set([]);
          this.removeVideoGrants.set([]);
        })
        .finally(() => {
          if (!cancelled) {
            this.isLoadingVideoGrants.set(false);
          }
        });
    });
  }

  onEscapeKey(): void {
    if (this.isOpen() && !this.isMerging()) {
      this.onCancel();
    }
  }

  onSearchInput(event: Event): void {
    const val = (event.target as HTMLInputElement).value;
    this.searchTerm.set(val);
    this.dropdownOpen.set(true);
    this.highlightedIndex.set(-1);
  }

  onSearchFocus(): void {
    this.dropdownOpen.set(true);
  }

  onSearchBlur(): void {
    setTimeout(() => this.dropdownOpen.set(false), 180);
  }

  onSearchKeydown(event: KeyboardEvent): void {
    const items = this.searchMatches().items;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        this.dropdownOpen.set(true);
        if (items.length > 0) {
          this.highlightedIndex.set((this.highlightedIndex() + 1) % items.length);
        }
        break;
      case 'ArrowUp':
        event.preventDefault();
        if (items.length > 0) {
          this.highlightedIndex.set(
            (this.highlightedIndex() - 1 + items.length) % items.length,
          );
        }
        break;
      case 'Enter': {
        const idx = this.highlightedIndex();
        const item = idx >= 0 ? items[idx] : items.length === 1 ? items[0] : undefined;
        if (this.dropdownOpen() && item) {
          event.preventDefault();
          this.selectOtherMember(item);
        }
        break;
      }
      case 'Escape':
        event.stopPropagation();
        this.dropdownOpen.set(false);
        this.highlightedIndex.set(-1);
        break;
    }
  }

  selectOtherMember(candidate: Member): void {
    this.selectedOtherMember.set(candidate);
    this.swapped.set(false);
    this.searchTerm.set('');
    this.dropdownOpen.set(false);
    this.highlightedIndex.set(-1);
    this.choiceOverrides.set({});
    this.selectedPrimaryEmail.set('');
    this.understoodRisk.set(false);
    this.mergeError.set(null);
  }

  clearOtherMember(): void {
    this.selectedOtherMember.set(null);
    this.swapped.set(false);
    this.choiceOverrides.set({});
    this.selectedPrimaryEmail.set('');
    this.understoodRisk.set(false);
    this.mergeError.set(null);
  }

  swapMembers(): void {
    if (!this.selectedOtherMember() || this.isMerging()) return;
    this.swapped.update((v) => !v);
    this.choiceOverrides.set({});
    this.selectedPrimaryEmail.set('');
    this.understoodRisk.set(false);
    this.mergeError.set(null);
  }

  setFieldChoice(key: MergeFieldKey, choice: MergeChoice): void {
    if (this.isMerging()) return;
    this.choiceOverrides.update((prev) => ({
      ...prev,
      [key]: choice,
    }));
  }

  setPrimaryEmail(email: string): void {
    if (this.isMerging()) return;
    this.selectedPrimaryEmail.set(email);
  }

  onUnderstoodChange(event: Event): void {
    this.understoodRisk.set((event.target as HTMLInputElement).checked);
  }

  formatMemberTitle(m: Member): string {
    const name = m.name.trim() || '[Unnamed Member]';
    return m.memberId ? `(${m.memberId}) ${name}` : name;
  }

  formatLocation(m: Member): string {
    const parts = [
      m.city || m.publicRegionOrCity,
      m.countyOrState || m.publicCountyOrState,
      m.country,
    ]
      .map((p) => (p || '').trim())
      .filter(Boolean);
    return parts.join(', ');
  }

  formatLevels(m: Member): string[] {
    const chips: string[] = [];
    const stu = studentLevelLabel(m.studentLevel);
    if (stu) chips.push(stu);
    const app = applicationLevelLabel(m.applicationLevel);
    if (app) chips.push(app);
    const master = highestMasterLevel(m.mastersLevels);
    if (master) chips.push(masterLevelLabel(master));
    return chips;
  }

  reasonBadgeText(reason: MergeFieldReason): string {
    switch (reason) {
      case MergeFieldReason.HigherLevel:
        return 'Higher level selected';
      case MergeFieldReason.LaterDate:
        return 'Later date selected';
      case MergeFieldReason.EarlierDate:
        return 'Earlier date selected';
      case MergeFieldReason.HigherStatus:
        return 'Active / higher status';
      case MergeFieldReason.ActiveAccess:
        return 'Preserves active access';
      case MergeFieldReason.Combined:
        return 'Combined by default';
      case MergeFieldReason.DefaultKeep:
        return 'Defaults to kept member';
      default:
        return '';
    }
  }

  videoTitleForGrant(grant: VideoGrant): string {
    const id = grant.videoId || grant.docId;
    const video = this.dataService.videos.get(id);
    if (video) return video.title;
    const series = this.dataService.getVideoSeriesList().find((s) => s.seriesId === id);
    if (series) return `Series: ${series.title}`;
    return id;
  }

  async confirmMerge(): Promise<void> {
    const remove = this.removeMember();
    if (!remove || !this.canConfirmMerge()) return;

    this.isMerging.set(true);
    this.mergeError.set(null);
    try {
      const response = await this.dataService.mergeMembers(
        {
          keepMemberDocId: this.keepMember().docId,
          removeMemberDocId: remove.docId,
          choices: this.effectiveChoices(),
          primaryEmail: this.effectivePrimaryEmail() || undefined,
        },
        {
          onBeforeRemove: (res) => this.beforeRemove.emit(res),
        },
      );
      this.isMerging.set(false);
      this.merged.emit(response);
    } catch (err: unknown) {
      console.error('Failed to merge members:', err);
      this.mergeError.set(
        err instanceof Error ? err.message : 'Failed to merge member records.',
      );
      this.isMerging.set(false);
    }
  }

  onCancel(): void {
    if (this.isMerging()) return;
    this.resetState();
    this.cancelled.emit();
  }

  private resetState(): void {
    this.selectedOtherMember.set(null);
    this.swapped.set(false);
    this.searchTerm.set('');
    this.dropdownOpen.set(false);
    this.highlightedIndex.set(-1);
    this.choiceOverrides.set({});
    this.selectedPrimaryEmail.set('');
    this.showUnchangedFields.set(false);
    this.showVideoGrantDetails.set(false);
    this.understoodRisk.set(false);
    this.isMerging.set(false);
    this.mergeError.set(null);
  }
}
