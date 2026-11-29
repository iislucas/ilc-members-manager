import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { FilteredMembersComponent } from './filtered-members';
import { SearchableSet } from '../searchable-set';
import { Member, initMember } from '../../../functions/src/data-model/members';
import { FirebaseStateService } from '../firebase-state.service';
import { RoutingService } from '../routing.service';
import { MemberListPathPatterns, Views } from '../app.config';

describe('FilteredMembersComponent', () => {
  let fixture: ComponentFixture<FilteredMembersComponent>;
  let component: FilteredMembersComponent;
  let sourceSet: SearchableSet<'docId', Member>;

  const makeMember = (docId: string, overrides: Partial<Member> = {}): Member => ({
    ...initMember(),
    docId,
    memberId: `ID-${docId}`,
    name: `Member ${docId}`,
    country: 'Germany',
    primarySchoolId: 'SCH-1',
    primaryInstructorId: '227',
    lastUpdated: '2026-11-29T11:50:20.043Z',
    ...overrides,
  });

  beforeEach(async () => {
    const mockFirebaseState = {
      user: signal({ isAdmin: true, schoolsManaged: [], member: initMember() }),
    } as unknown as FirebaseStateService;

    const mockRoutingService = {
      matchedPatternId: signal(Views.ManageMembers),
      signals: {
        [Views.ManageMembers]: {
          urlParams: {
            q: signal(''),
            jumpTo: signal(''),
            sortBy: signal('lastUpdated'),
            sortDir: signal('desc'),
            tag: signal(''),
          },
        },
      },
    } as unknown as RoutingService<MemberListPathPatterns>;

    await TestBed.configureTestingModule({
      imports: [FilteredMembersComponent],
      providers: [
        { provide: FirebaseStateService, useValue: mockFirebaseState },
        { provide: RoutingService, useValue: mockRoutingService },
      ],
    }).compileComponents();

    sourceSet = new SearchableSet<'docId', Member>(['memberId', 'name', 'emails'], 'docId', [
      makeMember('m1', { country: 'Germany', primarySchoolId: 'SCH-1' }),
      makeMember('m2', { country: 'France', primarySchoolId: 'SCH-2' }),
    ]);

    fixture = TestBed.createComponent(FilteredMembersComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('memberSet', sourceSet);
    fixture.componentRef.setInput('basePath', 'members');
  });

  it('passes source memberSet directly without showing a spinner when no filters are active', () => {
    fixture.detectChanges();

    expect(component.hasFilters()).toBe(false);
    expect(component.effectiveMemberSet()).toBe(sourceSet);
    expect(fixture.nativeElement.querySelector('app-spinner')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('Member m1');
    expect(fixture.nativeElement.textContent).toContain('Member m2');
  });

  it('stays responsive without spinning after upsert and deleteLocal (post-merge flow)', () => {
    fixture.detectChanges();

    sourceSet.upsert(makeMember('m1', { name: 'Merged Member m1' }));
    sourceSet.delete('m2');
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('app-spinner')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('Merged Member m1');
    expect(fixture.nativeElement.textContent).not.toContain('Member m2');
  });

  it('filters entries when schoolId filter is provided', () => {
    fixture.componentRef.setInput('schoolId', 'SCH-1');
    fixture.detectChanges();

    expect(component.hasFilters()).toBe(true);
    expect(component.effectiveMemberSet()).toBe(component.filteredMemberSet);
    expect(component.filteredMemberSet.loading()).toBe(false);
    expect(component.filteredMemberSet.entries().map((m) => m.docId)).toEqual(['m1']);
  });

  it('propagates source errors to filteredMemberSet instead of spinning forever', () => {
    const failingSet = new SearchableSet<'docId', Member>(['name'], 'docId');
    failingSet.setError('Permission denied');

    fixture.componentRef.setInput('memberSet', failingSet);
    fixture.componentRef.setInput('schoolId', 'SCH-1');
    fixture.detectChanges();

    expect(component.filteredMemberSet.loading()).toBe(false);
    expect(component.filteredMemberSet.error()).toBe('Permission denied');
    expect(fixture.nativeElement.querySelector('app-spinner')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('Permission denied');
  });
});
