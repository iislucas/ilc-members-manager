import { ComponentFixture, TestBed } from '@angular/core/testing';
import { vi } from 'vitest';

import { FindAnInstructorComponent } from './find-an-instructor';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { FindInstructorsService } from '../find-instructors.service';
import { RoutingService } from '../routing.service';

describe('FindAnInstructorComponent', () => {
  let component: FindAnInstructorComponent;
  let fixture: ComponentFixture<FindAnInstructorComponent>;
  let findInstructorsServiceMock: Partial<FindInstructorsService>;
  let updateInstructorsSyncSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    updateInstructorsSyncSpy = vi.fn().mockResolvedValue(undefined);
    findInstructorsServiceMock = {
      instructors: {
        loading: signal(false),
        entries: signal([]),
        error: signal(null),
        search: () => [],
      } as any,
      updateInstructorsSync: updateInstructorsSyncSpy,
    };

    await TestBed.configureTestingModule({
      imports: [FindAnInstructorComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: FindInstructorsService,
          useValue: findInstructorsServiceMock,
        },
        {
          provide: RoutingService,
          useValue: {
            matchedPatternId: signal('findAnInstructor'),
            signals: { findAnInstructor: { urlParams: { q: signal(''), instructorId: signal('') } } }
          }
        }
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(FindAnInstructorComponent);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('triggers incremental instructor sync on init so recent updates appear', () => {
    expect(updateInstructorsSyncSpy).toHaveBeenCalledTimes(1);
  });
});

