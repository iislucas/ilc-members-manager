import { Component, computed, effect, input } from '@angular/core';
import { MemberListComponent } from '../member-list/member-list';
import { SearchableSet } from '../searchable-set';
import { Member } from '../../../functions/src/data-model/members';

@Component({
  selector: 'app-filtered-members',
  standalone: true,
  imports: [MemberListComponent],
  templateUrl: './filtered-members.html',
  styleUrl: './filtered-members.scss',
})
export class FilteredMembersComponent {
  memberSet = input.required<SearchableSet<'docId', Member>>();
  schoolId = input<string>('');
  country = input<string>('');
  instructorId = input<string>('');
  instructorName = input<string>('');
  jumpToMember = input<string>('');
  basePath = input<string>('');
  hideInactive = input<boolean>(false);

  // TODO: consider making that list of fields into a constant somewhere
  filteredMemberSet = new SearchableSet<'docId', Member>(
    [
      'memberId',
      'instructorId',
      'name',
      'emails',
      'publicEmail',
      'city',
      'countyOrState',
      'publicRegionOrCity',
      'publicCountyOrState',
      'country',
      'tags',
    ],
    'docId',
  );

  hasFilters = computed(
    () =>
      this.schoolId() !== '' ||
      this.country() !== '' ||
      this.instructorId() !== '',
  );

  // When no filter inputs are set (e.g. the main /members view), pass the
  // source SearchableSet straight through so there is no redundant copy,
  // MiniSearch rebuild, or initial loading:true spinner state.
  effectiveMemberSet = computed<SearchableSet<'docId', Member>>(() =>
    this.hasFilters() ? this.filteredMemberSet : this.memberSet(),
  );

  errorMessage = computed(() => {
    return this.memberSet().error() || this.filteredMemberSet.error();
  });

  constructor() {
    effect(() => {
      if (!this.hasFilters()) {
        return;
      }
      const source = this.memberSet();
      const err = source.error();
      if (err !== null) {
        this.filteredMemberSet.setError(err);
        return;
      }
      if (source.loaded()) {
        let filteredSet = source.entries();
        if (this.schoolId() !== '') {
          filteredSet = filteredSet.filter(
            (m) => m.primarySchoolId === this.schoolId(),
          );
        }
        if (this.country() !== '') {
          filteredSet = filteredSet.filter((m) => m.country === this.country());
        }
        if (this.instructorId() !== '') {
          filteredSet = filteredSet.filter(
            (m) => m.primaryInstructorId === this.instructorId(),
          );
        }
        this.filteredMemberSet.setEntries(filteredSet);
      }
    });
  }
}
