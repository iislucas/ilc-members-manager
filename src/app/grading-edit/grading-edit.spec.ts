import { ComponentFixture, TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { Component, Input, Output, EventEmitter } from '@angular/core';
import { GradingEditComponent } from './grading-edit';
import { GradingEventInputComponent } from '../grading-event-input/grading-event-input';
import { FirebaseStateService } from '../firebase-state.service';
import { DataManagerService } from '../data-manager.service';
import { signal } from '@angular/core';
import { initGrading, GradingStatus } from '../../../functions/src/data-model/gradings';
import { SearchableSet } from '../searchable-set';
import { RoutingService } from '../routing.service';

@Component({ selector: 'app-grading-event-input', standalone: true, template: '' })
class MockGradingEventInputComponent {
  @Input() gradingEvent = '';
  @Input() gradingEventDate = '';
  @Input() gradingEventDocId = '';
  @Output() gradingEventChange = new EventEmitter<any>();
}

describe('GradingEditComponent', () => {
  let component: GradingEditComponent;
  let fixture: ComponentFixture<GradingEditComponent>;
  let mockFirebaseStateService: FirebaseStateService;
  let mockDataManagerService: DataManagerService;

  beforeEach(async () => {
    mockFirebaseStateService = {
      user: signal({
        isAdmin: true,
        schoolsManaged: [],
        member: { instructorId: '' },
      }),
    } as never as FirebaseStateService;

    mockDataManagerService = {
      members: new SearchableSet(['name'], 'memberId'),
      instructors: new SearchableSet(['name'], 'instructorId'),
      schools: new SearchableSet(['schoolName'], 'schoolId'),
      addGrading: vi.fn(),
      updateGrading: vi.fn(),
      deleteGrading: vi.fn(),
      events: new SearchableSet(['title', 'location', 'start'], 'docId'),
    } as never as DataManagerService;

    await TestBed.configureTestingModule({
      imports: [GradingEditComponent, MockGradingEventInputComponent],
      providers: [
        { provide: RoutingService, useValue: { navigateTo: vi.fn(), matchedPatternId: signal(''), signals: {} } },
        { provide: FirebaseStateService, useValue: mockFirebaseStateService },
        { provide: DataManagerService, useValue: mockDataManagerService },
      ],
    })
      .overrideComponent(GradingEditComponent, {
        remove: { imports: [GradingEventInputComponent] },
        add: { imports: [MockGradingEventInputComponent] },
      })
      .compileComponents();

    fixture = TestBed.createComponent(GradingEditComponent);
    component = fixture.componentInstance;
    const g = initGrading();
    g.docId = 'test-grading';
    fixture.componentRef.setInput('grading', g);
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('should have the correct grading input', () => {
    expect(component.grading().docId).toBe('test-grading');
  });

  it('should show edit controls for admin users', () => {
    expect(component.canEdit()).toBe(true);
  });

  describe('Deletion Confirmation Modal', () => {
    it('opens confirm modal when delete button is clicked', () => {
      const event = new MouseEvent('click');
      component.deleteGrading(event);
      expect(component.showDeleteConfirmModal()).toBe(true);
    });

    it('calls deleteGrading on dataService when confirmed and emits close', async () => {
      const deleteSpy = vi.spyOn(mockDataManagerService, 'deleteGrading').mockResolvedValue(undefined);
      const closeSpy = vi.fn();
      component.close.subscribe(closeSpy);

      component.showDeleteConfirmModal.set(true);
      await component.confirmDeleteGrading();

      expect(deleteSpy).toHaveBeenCalledWith('test-grading');
      expect(component.showDeleteConfirmModal()).toBe(false);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Event date validation and live form sync', () => {
    it('blocks saving Passed without gradingEventDate and shows inline warning', async () => {
      const updateSpy = vi.spyOn(mockDataManagerService, 'updateGrading').mockResolvedValue(undefined);
      component.form.status().value.set(GradingStatus.Passed);
      component.form.gradingEventDate().value.set('');
      fixture.detectChanges();

      expect(component.missingEventDateForResult()).toBe(true);
      const warning = (fixture.nativeElement as HTMLElement).querySelector('.missing-event-date-warning');
      expect(warning?.textContent).toContain('Event date required');

      await component.saveGrading(new Event('submit'));
      expect(updateSpy).not.toHaveBeenCalled();
      expect(component.asyncError()?.message).toContain('grading event date is required');

      // Setting the event date allows saving cleanly
      component.form.gradingEventDate().value.set('2026-12-14');
      fixture.detectChanges();
      expect(component.missingEventDateForResult()).toBe(false);

      await component.saveGrading(new Event('submit'));
      expect(updateSpy).toHaveBeenCalledTimes(1);
    });

    it('preserves unsaved edits and shows Load latest banner when remote update arrives', () => {
      component.form.notes().value.set('My local admin note');
      fixture.detectChanges();

      const updatedRemote = {
        ...initGrading(),
        docId: 'test-grading',
        notes: 'Updated elsewhere',
      };
      fixture.componentRef.setInput('grading', updatedRemote);
      fixture.detectChanges();

      expect(component.form.notes().value()).toBe('My local admin note');
      expect(component.remoteUpdateAvailable()).toBe(true);

      component.applyLatestRemoteUpdate();
      fixture.detectChanges();

      expect(component.remoteUpdateAvailable()).toBe(false);
      expect(component.form.notes().value()).toBe('Updated elsewhere');
    });
  });
});
