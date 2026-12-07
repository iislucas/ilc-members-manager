import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MemberSelectorComponent } from './member-selector';
import { DataManagerService } from '../data-manager.service';
import { SearchableSet } from '../searchable-set';
import { initMember, Member } from '../../../functions/src/data-model/members';
import { vi } from 'vitest';

describe('MemberSelectorComponent', () => {
  let component: MemberSelectorComponent;
  let fixture: ComponentFixture<MemberSelectorComponent>;
  let mockDataManagerService: DataManagerService;

  beforeEach(async () => {
    mockDataManagerService = {
      members: new SearchableSet(['name'], 'memberId'),
      getMember: vi.fn(),
      getMemberByMemberId: vi.fn(),
    } as never as DataManagerService;

    await TestBed.configureTestingModule({
      imports: [MemberSelectorComponent],
      providers: [
        { provide: DataManagerService, useValue: mockDataManagerService },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(MemberSelectorComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('value', 'IT41');
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('uses a custom searchableSet when provided and restricts lookups to that set', () => {
    const scopedSet = new SearchableSet<'docId', Member>(['memberId', 'name', 'emails'], 'docId');
    const schoolStudent: Member = {
      ...initMember(),
      docId: 'doc-alice',
      memberId: 'FR101',
      name: 'Alice Martin',
    };
    const guestStudent: Member = {
      ...initMember(),
      docId: 'doc-guest',
      memberId: '',
      name: 'Bob Guest',
    };
    scopedSet.setEntries([schoolStudent, guestStudent]);

    fixture.componentRef.setInput('searchableSet', scopedSet);
    fixture.componentRef.setInput('value', 'FR101');
    fixture.detectChanges();

    expect(component.effectiveSearchableSet()).toBe(scopedSet);
    expect(component.selectedMember()?.docId).toBe('doc-alice');
    expect(mockDataManagerService.getMember).not.toHaveBeenCalledWith('FR101');

    const selectedSpy = vi.fn();
    component.memberSelected.subscribe(selectedSpy);

    // Case-insensitive memberId selection within custom set
    component.updateValue('fr101');
    expect(selectedSpy).toHaveBeenLastCalledWith(schoolStudent);

    // Fallback to docId for members without a memberId
    component.updateValue('doc-guest');
    expect(selectedSpy).toHaveBeenLastCalledWith(guestStudent);

    // Member outside the custom set does not resolve
    component.updateValue('IT41');
    expect(selectedSpy).toHaveBeenLastCalledWith(null);
  });
});
