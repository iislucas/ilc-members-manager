import { Component, computed, inject, input, output } from '@angular/core';
import { DataManagerService } from '../data-manager.service';
import { AutocompleteComponent } from '../autocomplete/autocomplete';
import { IconComponent } from '../icons/icon.component';
import { SearchableSet } from '../searchable-set';
import { Member } from '../../../functions/src/data-model/members';

@Component({
  selector: 'app-member-selector',
  standalone: true,
  imports: [AutocompleteComponent, IconComponent],
  templateUrl: './member-selector.html',
  styleUrl: './member-selector.scss',
})
export class MemberSelectorComponent {
  public dataService = inject(DataManagerService);

  value = input.required<string>();
  valueChange = output<string>();
  memberSelected = output<Member | null>();

  /** Optional scoped SearchableSet (e.g. a school's or instructor's students). Defaults to all members in DataManagerService. */
  searchableSet = input<SearchableSet<'docId', Member> | null>(null);
  placeholder = input<string>('Search for a member');
  disabled = input<boolean>(false);
  name = input<string>('');
  showNoneSelected = input<boolean>(true);

  effectiveSearchableSet = computed(
    () => this.searchableSet() ?? this.dataService.members,
  );

  memberDisplayFns = {
    toChipId: (m: Member) => m.memberId || m.docId,
    toName: (m: Member) => (m.memberId ? `(${m.memberId}) ${m.name}` : m.name),
  };

  private findMember(rawId: string): Member | null {
    const trimmed = (rawId || '').trim();
    if (!trimmed) return null;
    const customSet = this.searchableSet();
    if (customSet) {
      const byDocId = customSet.get(trimmed);
      if (byDocId) return byDocId;
      const upper = trimmed.toUpperCase();
      return (
        customSet
          .entries()
          .find(
            (m) =>
              m.docId === trimmed ||
              (m.memberId && m.memberId.trim().toUpperCase() === upper),
          ) ?? null
      );
    }
    return this.dataService.getMember(trimmed) ?? null;
  }

  selectedMember = computed(() => {
    const val = this.value();
    if (!val) return null;
    return this.findMember(val);
  });

  updateValue(newValue: string) {
    const trimmed = newValue.trim();
    const match = trimmed.match(/^\(([^)]+)\)/);
    const rawId = match ? match[1].trim() : trimmed;
    const member = this.findMember(rawId);

    if (member) {
      const formattedName = `(${member.memberId || 'No ID'}) ${member.name}`.trim();
      const rawUpper = rawId.toUpperCase();
      const memberIdUpper = (member.memberId || '').trim().toUpperCase();
      const exactMatch =
        (memberIdUpper !== '' && rawUpper === memberIdUpper) ||
        rawId === member.docId ||
        formattedName === trimmed ||
        (member.memberId !== '' && member.memberId === trimmed);

      if (exactMatch) {
        this.valueChange.emit(member.memberId || member.docId);
        this.memberSelected.emit(member);
        return;
      }
    }

    this.valueChange.emit(newValue);
    this.memberSelected.emit(null);
  }
}
