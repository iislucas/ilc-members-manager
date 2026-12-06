import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { InstructorCardComponent } from './instructor-card';
import { ApplicationLevel, StudentLevel } from '../../../functions/src/data-model/curriculum';
import { InstructorPublicData, initInstructor } from '../../../functions/src/data-model/members';

describe('InstructorCardComponent', () => {
  let fixture: ComponentFixture<InstructorCardComponent>;
  let component: InstructorCardComponent;

  function setInstructor(overrides: Partial<InstructorPublicData>) {
    fixture.componentRef.setInput('instructor', {
      ...initInstructor(),
      instructorId: 'I-101',
      name: 'Test Instructor',
      ...overrides,
    });
    fixture.detectChanges();
  }

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [InstructorCardComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();

    fixture = TestBed.createComponent(InstructorCardComponent);
    component = fixture.componentInstance;
  });

  it('should create', () => {
    setInstructor({});
    expect(component).toBeTruthy();
  });

  it('builds the profile href from the instructor id', () => {
    setInstructor({});
    expect(component.profileHref()).toBe('/instructors/I-101');
  });

  it('displays the instructor id in square brackets', () => {
    setInstructor({});
    const idEl: HTMLElement | null = fixture.nativeElement.querySelector('.instructor-id');
    expect(idEl?.textContent?.trim()).toBe('[I-101]');
  });

  it('renders student and application level chips for non-grandmaster instructors', () => {
    setInstructor({
      tags: ['Senior Instructor'],
      studentLevel: StudentLevel.Level11,
      applicationLevel: ApplicationLevel.Level6,
    });

    const el: HTMLElement = fixture.nativeElement;
    const tagChips = Array.from(el.querySelectorAll('.tag-chip')).map((n) =>
      n.textContent?.trim(),
    );
    const levelChips = Array.from(el.querySelectorAll('.level-chip')).map((n) =>
      n.textContent?.trim(),
    );

    expect(tagChips).toEqual(['Senior Instructor']);
    expect(levelChips).toEqual(['Student 11', 'Application 6']);
  });

  it('hides student and application level chips when instructor has the Grandmaster tag', () => {
    setInstructor({
      tags: ['Grandmaster'],
      studentLevel: StudentLevel.Level11,
      applicationLevel: ApplicationLevel.Level6,
    });

    const el: HTMLElement = fixture.nativeElement;
    const tagChips = Array.from(el.querySelectorAll('.tag-chip')).map((n) =>
      n.textContent?.trim(),
    );
    const levelChips = Array.from(el.querySelectorAll('.level-chip'));

    expect(tagChips).toEqual(['Grandmaster']);
    expect(levelChips.length).toBe(0);
  });

  it('matches the grandmaster tag case-insensitively', () => {
    setInstructor({
      tags: ['  grandmaster  '],
      studentLevel: StudentLevel.Level11,
      applicationLevel: ApplicationLevel.Level6,
    });

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelectorAll('.level-chip').length).toBe(0);
    expect(el.querySelector('.tag-chip')?.textContent?.trim()).toBe('grandmaster');
  });

  it('renders Check In button only when both a Google Calendar and classCheckInEnabled are set', () => {
    setInstructor({ publicClassGoogleCalendarId: '', classCheckInEnabled: false });
    expect(fixture.nativeElement.textContent).not.toContain('Check In');

    // Calendar without opt-in: shows Class Calendar only
    setInstructor({
      publicClassGoogleCalendarId: 'inst-101@group.calendar.google.com',
      classCheckInEnabled: false,
    });
    expect(fixture.nativeElement.textContent).toContain('Class Calendar');
    expect(fixture.nativeElement.textContent).not.toContain('Check In');

    // Calendar with opt-in: shows both Class Calendar and Check In
    setInstructor({
      publicClassGoogleCalendarId: 'inst-101@group.calendar.google.com',
      classCheckInEnabled: true,
    });
    const links: HTMLAnchorElement[] = Array.from(
      fixture.nativeElement.querySelectorAll('a.subtle-button'),
    );
    const calLink = links.find((a) => a.textContent?.includes('Class Calendar'));
    const checkInLink = links.find((a) => a.textContent?.includes('Check In'));
    expect(calLink?.getAttribute('href')).toBe('/calendar/instructor/I-101');
    expect(checkInLink?.getAttribute('href')).toBe('/check-in/instructor/I-101');
  });
});
