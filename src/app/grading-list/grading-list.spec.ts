import { ComponentFixture, TestBed } from '@angular/core/testing';
import { GradingListComponent } from './grading-list';
import { FirebaseStateService } from '../firebase-state.service';
import { DataManagerService } from '../data-manager.service';
import { SearchableSet } from '../searchable-set';
import { Grading, initGrading } from '../../../functions/src/data-model/gradings';
import { signal, Component, Input } from '@angular/core';
import { GradingEditComponent } from '../grading-edit/grading-edit';
import { ROUTING_CONFIG, initPathPatterns, Views } from '../app.config';
import { RoutingService } from '../routing.service';
import { GradingRowHeaderComponent } from '../grading-row-header/grading-row-header';

@Component({
  selector: 'app-grading-edit',
  standalone: true,
  template: '',
})
class MockGradingEditComponent {
  @Input() grading: any;
  @Input() collapse: any;
  @Input() canDelete: any;
}

@Component({
  selector: 'app-grading-row-header',
  standalone: true,
  template: '',
})
class MockGradingRowHeaderComponent {
  @Input() grading: any;
}

describe('GradingListComponent', () => {
  let component: GradingListComponent;
  let fixture: ComponentFixture<GradingListComponent>;
  let mockFirebaseStateService: FirebaseStateService;

  beforeEach(async () => {
    mockFirebaseStateService = {
      user: signal({ isAdmin: true, schoolsManaged: [], member: { instructorId: '' } }),
    } as never as FirebaseStateService;

    const mockDataManagerService = {
      instructors: new SearchableSet(['name'], 'instructorId'),
      members: new SearchableSet(['name'], 'docId'),
      events: new SearchableSet(['title'], 'docId'),
      memberDisplayName: (_docId: string, memberId: string) => memberId,
      instructorDisplayName: (instructorId: string) => instructorId,
    } as never as DataManagerService;

    await TestBed.configureTestingModule({
      imports: [GradingListComponent, MockGradingEditComponent, MockGradingRowHeaderComponent],
      providers: [
        { provide: FirebaseStateService, useValue: mockFirebaseStateService },
        { provide: DataManagerService, useValue: mockDataManagerService },
        { provide: ROUTING_CONFIG, useValue: { validPathPatterns: initPathPatterns } },
      ],
    })
      .overrideComponent(GradingListComponent, {
        remove: { imports: [GradingEditComponent, GradingRowHeaderComponent] },
        add: { imports: [MockGradingEditComponent, MockGradingRowHeaderComponent] },
      })
      .compileComponents();

    fixture = TestBed.createComponent(GradingListComponent);
    component = fixture.componentInstance;

    // Create a set of gradings
    const gradings: Grading[] = [];
    for (let i = 0; i < 60; i++) {
      const g = initGrading();
      g.docId = `grading-${i}`;
      g.studentMemberId = `student-${i}`;
      gradings.push(g);
    }
    const gradingSet = new SearchableSet<'docId', Grading>(
      ['studentMemberId'],
      'docId',
      gradings,
    );

    fixture.componentRef.setInput('gradingSet', gradingSet);
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('should limit gradings to 50 initially', () => {
    expect(component.limit()).toBe(50);
    expect(component.gradings().length).toBe(50);
    expect(component.totalGradings()).toBe(60);
  });

  it('grows the display window in the admin view when showing more', () => {
    component.onShowMore();
    fixture.detectChanges();
    expect(component.limit()).toBe(100);
    expect(component.gradings().length).toBe(60);
  });

  it('shows the whole loaded set in the member view when showing more', () => {
    fixture.componentRef.setInput('viewMode', 'member');
    fixture.detectChanges();
    component.onShowMore();
    fixture.detectChanges();
    expect(component.limit()).toBe(Infinity);
    expect(component.gradings().length).toBe(60);
  });

  it('finds gradings by resolved student and instructor name', () => {
    // Names are resolved from docIds, not stored on the grading. Wire the mock
    // lookups to return a name for one specific student/instructor.
    const ds = TestBed.inject(DataManagerService) as any;
    ds.memberDisplayName = (_docId: string, memberId: string) =>
      memberId === 'student-7' ? '(student-7) Alice Wonderland' : memberId;
    ds.instructorDisplayName = (id: string) =>
      id === 'inst-7' ? 'Bob Builder [inst-7]' : id;

    const target = component.gradingSet().get('grading-7')!;
    target.gradingInstructorId = 'inst-7';
    // Re-set entries (fresh array ref) so the sync effect re-enriches with the
    // updated instructor id and name-lookup mocks.
    component.gradingSet().setEntries([...component.gradingSet().entries()]);
    fixture.detectChanges();

    const search = (term: string) => {
      component.onSearch({ target: { value: term } } as never as Event);
      fixture.detectChanges();
      return component.gradings();
    };

    const byStudent = search('Wonderland');
    expect(byStudent.map((g) => g.docId)).toEqual(['grading-7']);

    const byInstructor = search('Builder');
    expect(byInstructor.map((g) => g.docId)).toEqual(['grading-7']);
  });

  it('interleaves standalone gradings with event blocks on the date timeline', () => {
    const mk = (docId: string, eventDocId: string, eventDate: string, eventName: string): Grading => {
      const g = initGrading();
      g.docId = docId;
      g.gradingEventDocId = eventDocId;
      g.gradingEventDate = eventDate;
      g.gradingEvent = eventName;
      return g;
    };
    // Event B spans two days (ends 2026-05-02); standalone gradings sit before,
    // concurrent with, and after it. Event A is earlier.
    component.gradingSet().setEntries([
      mk('s1', '', '2026-06-01', ''), // after event B → above it
      mk('b1', 'event-B', '2026-05-01', 'Event B'),
      mk('b2', 'event-B', '2026-05-02', 'Event B'),
      mk('s2', '', '2026-05-02', ''), // concurrent with event B's last day → below it
      mk('s3', '', '2026-04-01', ''), // before event B → below it
      mk('a1', 'event-A', '2026-03-01', 'Event A'),
    ]);
    fixture.detectChanges();

    expect(component.groupByEvent()).toBe(true);
    const items = component.listItems();
    // Default order is newest-first; an event is anchored at its last day and
    // sits above same-day standalone gradings.
    expect(items.map((i) => i.key)).toEqual([
      'grading:s1',
      'event:event-B',
      'grading:s2',
      'grading:s3',
      'event:event-A',
    ]);

    const eventB = items[1];
    expect(eventB.kind).toBe('event');
    if (eventB.kind === 'event') {
      expect(eventB.group.total).toBe(2);
      expect(eventB.group.title).toBe('Event B');
      expect(eventB.group.date).toBe('2026-05-01'); // earliest day shown in heading
      expect(eventB.group.endDate).toBe('2026-05-02'); // last day anchors the timeline

      // Clicking the event heading filters the list down to that event.
      component.onEventGroupClick(eventB.group);
      fixture.detectChanges();
      expect(component.filterEventDocId()).toBe('event-B');
      expect(component.listItems().map((i) => i.key)).toEqual(['event:event-B']);
    }
  });

  it('mirrors the event filter through the URL `event` param so it is shareable', () => {
    const routing = TestBed.inject(RoutingService) as never as RoutingService<typeof initPathPatterns>;
    const eventParam = routing.signals[Views.ManageGradings].urlParams.event;

    // Clicking an event heading writes the filter to the URL param.
    component.onEventGroupClick({
      eventDocId: 'event-Z',
      title: 'Event Z',
      date: '2026-01-01',
      endDate: '2026-01-01',
      gradings: [],
      total: 0,
    });
    expect(eventParam()).toBe('event-Z');
    expect(component.filterEventDocId()).toBe('event-Z');

    // Conversely, the URL param drives the component's filter (deep-link case).
    eventParam.set('event-Y');
    expect(component.filterEventDocId()).toBe('event-Y');

    // Clearing the filter removes it from the URL.
    component.clearEventFilter();
    expect(eventParam()).toBe('');
  });

  it('groups unlinked gradings sharing a date + instructor into an implicit event', () => {
    const mk = (docId: string, date: string, instructorId: string): Grading => {
      const g = initGrading();
      g.docId = docId;
      g.gradingEventDate = date;
      g.gradingInstructorId = instructorId;
      return g;
    };
    component.gradingSet().setEntries([
      // Two share date + instructor → an implicit group.
      mk('g1', '2026-05-01', 'inst-A'),
      mk('g2', '2026-05-01', 'inst-A'),
      // Same date, different instructor → its own singleton → plain row.
      mk('g3', '2026-05-01', 'inst-B'),
      // Same instructor, different date → plain row.
      mk('g4', '2026-04-01', 'inst-A'),
    ]);
    fixture.detectChanges();

    const items = component.listItems();
    const implicit = items.find((i) => i.kind === 'implicit');
    expect(implicit).toBeTruthy();
    if (implicit && implicit.kind === 'implicit') {
      expect(implicit.group.total).toBe(2);
      expect(implicit.group.instructorId).toBe('inst-A');
      expect(implicit.group.date).toBe('2026-05-01');
      expect(implicit.group.gradings.map((g) => g.docId).sort()).toEqual(['g1', 'g2']);
    }
    // Singletons stay as plain grading rows, not headings.
    expect(items.some((i) => i.key === 'grading:g3')).toBe(true);
    expect(items.some((i) => i.key === 'grading:g4')).toBe(true);
    expect(items.filter((i) => i.kind === 'implicit').length).toBe(1);
  });

  it('filters to a single implicit event via shareable URL params on click', () => {
    const routing = TestBed.inject(RoutingService) as never as RoutingService<typeof initPathPatterns>;
    const groupDate = routing.signals[Views.ManageGradings].urlParams.groupDate;
    const groupInstructor = routing.signals[Views.ManageGradings].urlParams.groupInstructor;

    component.onImplicitGroupClick({
      key: '2026-05-01|inst-A',
      date: '2026-05-01',
      instructorId: 'inst-A',
      instructorName: 'Instructor A',
      gradings: [],
      total: 2,
    });

    expect(groupDate()).toBe('2026-05-01');
    expect(groupInstructor()).toBe('inst-A');
    expect(component.hasGroupFilter()).toBe(true);

    // Clearing removes both params.
    component.clearGroupFilter();
    expect(groupDate()).toBe('');
    expect(groupInstructor()).toBe('');
    expect(component.hasGroupFilter()).toBe(false);
  });

  it('does not group in the member view', () => {
    fixture.componentRef.setInput('viewMode', 'member');
    fixture.detectChanges();
    expect(component.groupByEvent()).toBe(false);
    expect(component.listItems()).toEqual([]);
  });

  it('syncs search query with URL param q', () => {
    const routing = TestBed.inject(RoutingService) as never as RoutingService<typeof initPathPatterns>;
    const qSignal = routing.signals[Views.ManageGradings].urlParams.q;

    const uniqueGrading = initGrading();
    uniqueGrading.docId = 'grading-alice';
    uniqueGrading.studentMemberId = 'alice';
    component.gradingSet().upsert(uniqueGrading);
    fixture.detectChanges();

    component.onSearch({ target: { value: 'alice' } } as unknown as Event);
    expect(qSignal()).toBe('alice');
    expect(component.sortedGradings().length).toBe(1);
    expect(component.sortedGradings()[0].studentMemberId).toBe('alice');

    component.clearFilters();
    expect(qSignal()).toBe('');
  });

  it('reactively displays a newly added grading when filtered by studentMemberDocId', () => {
    const routing = TestBed.inject(RoutingService) as never as RoutingService<typeof initPathPatterns>;
    const studentDocIdSignal = routing.signals[Views.ManageGradings].urlParams.studentMemberDocId;

    component.onStudentMemberDocIdChange('mem-doc-123');
    fixture.detectChanges();

    expect(studentDocIdSignal()).toBe('mem-doc-123');
    expect(component.hasActiveFilters()).toBe(true);
    expect(component.isFilterActive('studentMemberDocId')).toBe(true);
    expect(component.sortedGradings()).toEqual([]);

    // Admin adds a new grading for that student while the filter is active.
    const addedGrading = initGrading();
    addedGrading.docId = 'grading-added';
    addedGrading.studentMemberDocId = 'mem-doc-123';
    addedGrading.studentMemberId = 'FR24';
    component.gradingSet().upsert(addedGrading);
    fixture.detectChanges();

    expect(component.sortedGradings().map((g) => g.docId)).toEqual(['grading-added']);

    component.clearFilters();
    expect(studentDocIdSignal()).toBe('');
    expect(component.hasActiveFilters()).toBe(false);
    expect(component.isFilterActive('studentMemberDocId')).toBe(false);
  });

  it('matches legacy gradings by memberId fallback when studentMemberDocId filter is active', () => {
    const ds = TestBed.inject(DataManagerService) as any;
    ds.members.upsert({ docId: 'mem-doc-legacy', memberId: 'FR24', name: 'William Liparo', primarySchoolId: 'FR-PAR' });

    const legacyGrading = initGrading();
    legacyGrading.docId = 'grading-legacy';
    legacyGrading.studentMemberDocId = '';
    legacyGrading.studentMemberId = 'FR24';
    component.gradingSet().upsert(legacyGrading);

    component.onStudentMemberDocIdChange('mem-doc-legacy');
    fixture.detectChanges();

    expect(component.sortedGradings().map((g) => g.docId)).toEqual(['grading-legacy']);
  });

  it('prefills new grading from active student, instructor, and event filters', () => {
    const ds = TestBed.inject(DataManagerService) as any;
    ds.members.upsert({ docId: 'mem-doc-1', memberId: 'FR24', name: 'William Liparo', primarySchoolId: 'FR-PAR' });
    ds.events.upsert({ docId: 'ev-1', title: 'Paris Workshop', start: '2026-12-20T09:00:00Z' });

    component.onStudentMemberDocIdChange('mem-doc-1');
    component.filterInstructorId.set('INST-9');
    component.onEventFilterSelected({ docId: 'ev-1' } as never);
    component.onNewGrading();

    const created = component.newGrading();
    expect(created.studentMemberDocId).toBe('mem-doc-1');
    expect(created.studentMemberId).toBe('FR24');
    expect(created.studentName).toBe('William Liparo');
    expect(created.schoolId).toBe('FR-PAR');
    expect(created.gradingInstructorId).toBe('INST-9');
    expect(created.gradingEventDocId).toBe('ev-1');
    expect(created.gradingEvent).toBe('Paris Workshop');
    expect(created.gradingEventDate).toBe('2026-12-20');
  });

  it('allows dynamically adding and removing filters', async () => {
    const routing = TestBed.inject(RoutingService) as never as RoutingService<typeof initPathPatterns>;
    const orderIdSignal = routing.signals[Views.ManageGradings].urlParams.orderId;

    expect(component.isFilterActive('orderId')).toBe(false);
    expect(component.unusedFilterOptions().some(o => o.key === 'orderId')).toBe(true);

    component.addFilter('orderId');
    expect(component.isFilterActive('orderId')).toBe(true);
    expect(component.unusedFilterOptions().some(o => o.key === 'orderId')).toBe(false);

    component.onOrderIdChange('ord-999');
    expect(orderIdSignal()).toBe('ord-999');

    component.removeFilter('orderId');
    expect(component.isFilterActive('orderId')).toBe(false);
    expect(component.filterOrderId()).toBe('');
    expect(orderIdSignal()).toBe('');
    expect(component.unusedFilterOptions().some(o => o.key === 'orderId')).toBe(true);
  });

  it('toggleAdvancedSearch opens the filter panel if closed and does not hide if open', () => {
    expect(component.showAdvancedSearch()).toBe(false);

    component.toggleAdvancedSearch();
    expect(component.showAdvancedSearch()).toBe(true);

    component.toggleAdvancedSearch();
    expect(component.showAdvancedSearch()).toBe(true);
  });

  it('onAllFiltersCleared closes the advanced search panel and clears filters', () => {
    component.showAdvancedSearch.set(true);
    component.filterOrderId.set('ord-123');

    component.onAllFiltersCleared();
    expect(component.showAdvancedSearch()).toBe(false);
    expect(component.filterOrderId()).toBe('');
  });
});
