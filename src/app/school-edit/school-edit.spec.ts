/* school-edit.spec.ts
 *
 * Tests for the SchoolEditComponent which is now a standalone page
 * that loads a school by its schoolId (passed as a route path variable).
 */

import { ComponentFixture, TestBed } from '@angular/core/testing';
import { SchoolEditComponent } from './school-edit';
import { DataManagerService } from '../data-manager.service';
import {
  FirebaseStateService,
  createFirebaseStateServiceMock,
  UserDetails,
} from '../firebase-state.service';
import { Component, input, output, provideZonelessChangeDetection, signal } from '@angular/core';
import { initMember, Member } from '../../../functions/src/data-model/members';
import { initSchool, School } from '../../../functions/src/data-model/schools';
import { SearchableSet } from '../searchable-set';
import { ROUTING_CONFIG, initPathPatterns, FIREBASE_APP } from '../app.config';
import { User } from 'firebase/auth';
import { CountryCode } from '../country-codes';
import { provideNavigationTreeStub } from '../navigation-tree.testing';
import { MarkdownEditor } from '../markdown-editor/markdown-editor';
import { SchoolChatService } from '../school-chat/school-chat.service';

@Component({
  selector: 'app-markdown-editor',
  standalone: true,
  template: '',
})
class MockMarkdownEditorComponent {
  initialValue = input<string>('');
  changed = output<string>();
}

import { SchoolChatService } from '../school-chat/school-chat.service';
import { ClassAttendanceService } from '../class-attendance/class-attendance.service';
import { ClassCalendarVerificationStatus } from '../../../functions/src/data-model/class-attendance';

describe('SchoolEditComponent', () => {
  let component: SchoolEditComponent;
  let fixture: ComponentFixture<SchoolEditComponent>;
  let dataManagerServiceMock: Partial<DataManagerService>;
  let firebaseStateServiceMock: ReturnType<typeof createFirebaseStateServiceMock>;

  const mockSchool: School = {
    ...initSchool(),
    docId: 'school-doc-id',
    schoolName: 'Test School',
    schoolId: 'S001',
    ownerInstructorId: 'instructor-1',
    managerInstructorIds: ['instructor-2'],
    schoolAddress: '123 Main St',
    schoolCity: 'Springfield',
    schoolZipCode: '62704',
    schoolCountyOrState: 'Illinois',
    schoolCountry: 'United States',
    schoolWebsite: 'https://test-school.com',
  };

  function createTestBed(userDetails: UserDetails) {
    const schoolSet = new SearchableSet<'schoolId', School>(
      ['schoolName'],
      'schoolId',
      [mockSchool],
    );

    dataManagerServiceMock = {
      setSchool: vi.fn().mockResolvedValue(undefined),
      deleteSchool: vi.fn().mockResolvedValue(undefined),
      createNextSchoolId: vi.fn(),
      countMembersWithSchoolId: vi.fn().mockResolvedValue(0),
      members: new SearchableSet<'docId', Member>(['name'], 'docId', []),
      instructors: new SearchableSet<'instructorId', any>(
        ['name'],
        'instructorId',
        [],
      ),
      schools: schoolSet,
      counters: signal(null),
    };

    firebaseStateServiceMock = createFirebaseStateServiceMock();
    firebaseStateServiceMock.user.set(userDetails);

    return TestBed.configureTestingModule({
      imports: [SchoolEditComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideNavigationTreeStub(),
        { provide: DataManagerService, useValue: dataManagerServiceMock },
        { provide: FirebaseStateService, useValue: firebaseStateServiceMock },
        { provide: SchoolChatService, useValue: { setSchoolChatEnabled: vi.fn() } },
        {
          provide: ClassAttendanceService,
          useValue: {
            verifyCalendar: vi.fn(async (rawCalendarId: string) => ({
              status: ClassCalendarVerificationStatus.PublicOk,
              normalizedCalendarId: rawCalendarId,
              calendarTitle: 'School Classes',
              timeZone: 'UTC',
              upcomingEventCount: 3,
              message: 'Public calendar verified: School Classes (UTC).',
            })),
          },
        },
        { provide: FIREBASE_APP, useValue: {} },
        {
          provide: SchoolChatService,
          useValue: {
            toggleSchoolChat: vi.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: ROUTING_CONFIG,
          useValue: {
            validPathPatterns: initPathPatterns,
          },
        },
      ],
    })
      .overrideComponent(SchoolEditComponent, {
        remove: { imports: [MarkdownEditor] },
        add: { imports: [MockMarkdownEditorComponent] },
      })
      .compileComponents();
  }

  async function setupComponent(userDetails: UserDetails) {
    await createTestBed(userDetails);
    fixture = TestBed.createComponent(SchoolEditComponent);
    component = fixture.componentInstance;
    // Set the schoolId input to match the mock school's schoolId.
    fixture.componentRef.setInput('schoolId', 'S001');
    await fixture.whenStable();
  }

  async function setupNewSchoolComponent(userDetails: UserDetails) {
    await createTestBed(userDetails);
    fixture = TestBed.createComponent(SchoolEditComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('schoolId', 'new');
    await fixture.whenStable();
  }

  const adminUser: UserDetails = {
    isAdmin: true,
    member: {
      ...initMember(),
      docId: 'admin-doc',
      instructorId: 'instructor-admin',
    },
    schoolsManaged: [],
    firebaseUser: { email: 'admin@example.com' } as User,
    memberProfiles: [],
  };

  const schoolManagerUser: UserDetails = {
    isAdmin: false,
    member: {
      ...initMember(),
      docId: 'manager-doc',
      instructorId: 'instructor-2',
    },
    schoolsManaged: [mockSchool.schoolId],
    firebaseUser: { email: 'manager@example.com' } as User,
    memberProfiles: [],
  };

  describe('as admin', () => {
    beforeEach(async () => {
      await setupComponent(adminUser);
    });

    it('should create', () => {
      expect(component).toBeTruthy();
    });

    it('should resolve school from schoolId', () => {
      expect(component.school()).toBeTruthy();
      expect(component.school()!.schoolName).toBe('Test School');
    });

    it('should not be dirty initially', () => {
      expect(component.isDirty()).toBe(false);
    });

    it('should identify existing school (not new)', () => {
      expect(component.isNewSchool()).toBe(false);
    });

    it('should be dirty after editing schoolName', () => {
      component.form.schoolName().value.set('New School Name');
      component.form.schoolName().markAsDirty();
      expect(component.isDirty()).toBe(true);
    });

    it('should be dirty after editing schoolAddress', () => {
      component.form.schoolAddress().value.set('456 New Address');
      component.form.schoolAddress().markAsDirty();
      expect(component.isDirty()).toBe(true);
    });

    it('should be dirty after editing schoolCity', () => {
      component.form.schoolCity().value.set('New City');
      component.form.schoolCity().markAsDirty();
      expect(component.isDirty()).toBe(true);
    });

    it('should be dirty after editing schoolZipCode', () => {
      component.form.schoolZipCode().value.set('99999');
      component.form.schoolZipCode().markAsDirty();
      expect(component.isDirty()).toBe(true);
    });

    it('should be dirty after editing schoolCountyOrState', () => {
      component.form.schoolCountyOrState().value.set('California');
      component.form.schoolCountyOrState().markAsDirty();
      expect(component.isDirty()).toBe(true);
    });

    it('should be dirty after editing schoolCountry', () => {
      component.form.schoolCountry().value.set('Canada');
      component.form.schoolCountry().markAsDirty();
      expect(component.isDirty()).toBe(true);
    });

    it('should be dirty after editing schoolWebsite', () => {
      component.form.schoolWebsite().value.set('https://new-site.com');
      component.form.schoolWebsite().markAsDirty();
      expect(component.isDirty()).toBe(true);
    });

    it('should be dirty when owner is changed', () => {
      expect(component.isDirty()).toBe(false);
      component.updateOwner('new-owner-id');
      expect(component.isDirty()).toBe(true);
    });

    it('should be dirty when manager is added or removed', () => {
      expect(component.isDirty()).toBe(false);
      component.addManager();
      expect(component.isDirty()).toBe(true);

      // Reset dirty state to test removal
      component.form().reset();
      expect(component.isDirty()).toBe(false);

      component.updateManagerId(0, 'manager-1');
      expect(component.isDirty()).toBe(true);

      component.form().reset();
      expect(component.isDirty()).toBe(false);

      component.removeManager(0);
      expect(component.isDirty()).toBe(true);
    });

    it('should contain edited values in saved data', async () => {
      component.form.schoolName().value.set('Updated School');
      component.form.schoolName().markAsDirty();
      component.form.schoolAddress().value.set('789 Oak Ave');
      component.form.schoolAddress().markAsDirty();

      const event = { preventDefault: vi.fn() } as unknown as Event;
      await component.saveSchool(event);

      expect(event.preventDefault).toHaveBeenCalled();
      expect(dataManagerServiceMock.setSchool).toHaveBeenCalledWith(
        expect.objectContaining({
          schoolName: 'Updated School',
          schoolAddress: '789 Oak Ave',
        }),
        // Admins skip the diff optimization (oldSchool is undefined) so that
        // all initSchool() defaults are written to Firestore.
        undefined,
      );
    });

    it('normalizes a pasted Google Calendar URL into a calendar ID on save', async () => {
      component.form
        .schoolClassGoogleCalendarId()
        .value.set(
          'https://calendar.google.com/calendar/embed?src=kl-school%40group.calendar.google.com&ctz=Asia%2FKuala_Lumpur',
        );
      component.form.schoolClassGoogleCalendarId().markAsDirty();

      const event = { preventDefault: vi.fn() } as unknown as Event;
      await component.saveSchool(event);

      expect(dataManagerServiceMock.setSchool).toHaveBeenCalledWith(
        expect.objectContaining({
          schoolClassGoogleCalendarId: 'kl-school@group.calendar.google.com',
        }),
        undefined,
      );
    });

    it('should save public cover image and public profile image correctly', async () => {
      component.form.publicCoverImageUrl().value.set('https://storage.googleapis.com/test-cover.jpg');
      component.form.publicCoverImageUrl().markAsDirty();
      component.form.publicProfileImageUrl().value.set('https://storage.googleapis.com/test-profile.jpg');
      component.form.publicProfileImageUrl().markAsDirty();
      component.form.publicProfileImageThumbUrl().value.set('https://storage.googleapis.com/test-profile-thumb.jpg');
      component.form.publicProfileImageThumbUrl().markAsDirty();
      component.onBioChanged('### Welcome to our school');

      expect(component.isDirty()).toBe(true);

      const event = { preventDefault: vi.fn() } as unknown as Event;
      await component.saveSchool(event);

      expect(dataManagerServiceMock.setSchool).toHaveBeenCalledWith(
        expect.objectContaining({
          publicCoverImageUrl: 'https://storage.googleapis.com/test-cover.jpg',
          publicProfileImageUrl: 'https://storage.googleapis.com/test-profile.jpg',
          publicProfileImageThumbUrl: 'https://storage.googleapis.com/test-profile-thumb.jpg',
          publicBioMarkdown: '### Welcome to our school',
        }),
        undefined,
      );
    });

    it('should allow removing cover image and profile image (including original URLs)', () => {
      component.form.publicCoverImageUrl().value.set('https://example.com/cover.jpg');
      component.form.publicCoverImageOriginalUrl().value.set('https://example.com/cover-orig.jpg');
      component.form.publicProfileImageUrl().value.set('https://example.com/profile.jpg');
      component.form.publicProfileImageThumbUrl().value.set('https://example.com/thumb.jpg');
      component.form.publicProfileImageOriginalUrl().value.set('https://example.com/profile-orig.svg');

      component.removeCoverImage();
      expect(component.form.publicCoverImageUrl().value()).toBe('');
      expect(component.form.publicCoverImageOriginalUrl().value()).toBe('');
      expect(component.form.publicCoverImageUrl().dirty()).toBe(true);

      component.removeProfileImage();
      expect(component.form.publicProfileImageUrl().value()).toBe('');
      expect(component.form.publicProfileImageThumbUrl().value()).toBe('');
      expect(component.form.publicProfileImageOriginalUrl().value()).toBe('');
      expect(component.form.publicProfileImageUrl().dirty()).toBe(true);
    });

    it('form should be valid for existing school with required fields', () => {
      expect(component.form().invalid()).toBe(false);
    });

    it('isManagerAlsoOwner should return true when manager ID matches owner', () => {
      // The mock school has ownerInstructorId = 'instructor-1'
      expect(component.isManagerAlsoOwner('instructor-1')).toBe(true);
    });

    it('isManagerAlsoOwner should return false when manager ID differs from owner', () => {
      expect(component.isManagerAlsoOwner('instructor-2')).toBe(false);
    });

    it('isManagerAlsoOwner should return false for empty IDs', () => {
      expect(component.isManagerAlsoOwner('')).toBe(false);
    });

    it('hasOwnerAsManager should detect when owner is also listed as manager', () => {
      // Initially, owner is 'instructor-1' and managers are ['instructor-2']
      expect(component.hasOwnerAsManager()).toBe(false);

      // Set a manager to the same ID as the owner
      component.updateManagerId(0, 'instructor-1');
      expect(component.hasOwnerAsManager()).toBe(true);
    });

    it('DOM: save button should be disabled when owner is also a manager', async () => {
      await fixture.whenStable();
      fixture.detectChanges();

      // Make the form dirty by setting a manager to the same ID as the owner
      component.updateManagerId(0, 'instructor-1');
      await fixture.whenStable();
      fixture.detectChanges();

      expect(component.isDirty()).toBe(true);
      expect(component.hasOwnerAsManager()).toBe(true);

      const saveButton: HTMLButtonElement | null =
        fixture.nativeElement.querySelector('button[type="submit"]');
      expect(saveButton).toBeTruthy();
      expect(saveButton!.disabled).toBe(true);
    });

    it('DOM: renders Students and View Public Listing links in school-links container', async () => {
      await fixture.whenStable();
      fixture.detectChanges();

      const schoolLinks = fixture.nativeElement.querySelector('.school-links');
      expect(schoolLinks).toBeTruthy();

      const links = schoolLinks.querySelectorAll('a.subtle-button');
      // Admins who don't manage the school get no license renewal link.
      expect(links.length).toBe(2);
      expect(component.licenseRenewalHref()).toBe('');

      const studentsLink = links[0] as HTMLAnchorElement;
      expect(studentsLink.textContent).toContain('Students');
      expect(studentsLink.getAttribute('href')).toBe('/school/S001/members');

      const publicListingLink = links[1] as HTMLAnchorElement;
      expect(publicListingLink.textContent).toContain('View Public Listing');
      expect(publicListingLink.getAttribute('href')).toContain('/school-profile/S001');
    });
  });

  describe('new school', () => {
    beforeEach(async () => {
      await setupNewSchoolComponent(adminUser);
    });

    it('should create', () => {
      expect(component).toBeTruthy();
    });

    it('should identify as new school', () => {
      expect(component.isNewSchool()).toBe(true);
    });

    it('should not resolve any school', () => {
      expect(component.school()).toBeNull();
    });
  });

  describe('as school manager (non-admin)', () => {
    beforeEach(async () => {
      await setupComponent(schoolManagerUser);
    });

    it('should create', () => {
      expect(component).toBeTruthy();
    });

    it('should identify user as school manager', () => {
      expect(component.userIsSchoolManager()).toBe(true);
      expect(component.userIsAdmin()).toBe(false);
    });

    it('DOM: renders a license renewal link pre-selecting this school', async () => {
      component.todayIsoString.set('2026-06-01');
      dataManagerServiceMock.schools!.setEntries([
        { ...mockSchool, schoolLicenseExpires: '2026-01-01' },
      ]);
      fixture.detectChanges();
      const links: HTMLAnchorElement[] = Array.from(
        fixture.nativeElement.querySelectorAll('.school-links a.subtle-button'),
      );
      const licenseLink = links.find((a) => a.textContent?.includes('Renew License'));
      expect(licenseLink).toBeTruthy();
      expect(licenseLink!.getAttribute('href')).toBe('/school-license?schoolId=S001');
      expect(licenseLink!.textContent).toContain('License expired 2026-01-01');
    });

    it('no renewal link for a life license (empty schoolLicenseExpires)', () => {
      // mockSchool has no expiry date, i.e. a life license.
      expect(component.licenseRenewalHref()).toBe('');
      fixture.detectChanges();
      expect(fixture.nativeElement.textContent).not.toContain('Renew License');
    });

    it('DOM: requires classCheckInEnabled opt-in alongside calendar link before showing check-in links', async () => {
      // Without a calendar link, the checkbox is disabled
      const checkboxBefore: HTMLInputElement | null = fixture.nativeElement.querySelector(
        '#schoolClassCheckInEnabled',
      );
      expect(checkboxBefore?.disabled).toBe(true);

      // Calendar link WITHOUT opt-in: shows Class Calendar, omits Check-In links, enables checkbox
      dataManagerServiceMock.schools!.setEntries([
        {
          ...mockSchool,
          schoolClassGoogleCalendarId: 'school-s001@group.calendar.google.com',
          classCheckInEnabled: false,
        },
      ]);
      await fixture.whenStable();
      fixture.detectChanges();

      const checkboxWithCal: HTMLInputElement | null = fixture.nativeElement.querySelector(
        '#schoolClassCheckInEnabled',
      );
      expect(checkboxWithCal?.disabled).toBe(false);

      const calOnlyLinks: HTMLAnchorElement[] = Array.from(
        fixture.nativeElement.querySelectorAll('.school-links a.subtle-button'),
      );
      expect(calOnlyLinks.find((a) => a.textContent?.includes('Class Calendar'))).toBeTruthy();
      expect(calOnlyLinks.find((a) => a.textContent?.includes('Check-In Settings'))).toBeUndefined();

      // Calendar link WITH opt-in: renders all Check-In & Attendance subpage links
      dataManagerServiceMock.schools!.setEntries([
        {
          ...mockSchool,
          schoolClassGoogleCalendarId: 'school-s001@group.calendar.google.com',
          classCheckInEnabled: true,
        },
      ]);
      await fixture.whenStable();
      fixture.detectChanges();

      const links: HTMLAnchorElement[] = Array.from(
        fixture.nativeElement.querySelectorAll('.school-links a.subtle-button'),
      );
      const hrefByText = (label: string) =>
        links.find((a) => a.textContent?.includes(label))?.getAttribute('href');

      expect(hrefByText('Students')).toBe('/school/S001/members');
      expect(hrefByText('View Public Listing')).toContain('/school-profile/S001');
      expect(hrefByText('Class Calendar')).toBe('/calendar/school/S001');
      expect(hrefByText('Class Check-In')).toBe('/check-in/school/S001');
      expect(hrefByText('Check-In Settings')).toBe('/schools/S001/attendance?tab=settings');
      expect(hrefByText('Check-In QR Codes')).toBe('/schools/S001/qr-codes');
      expect(hrefByText('Attendance Roster')).toBe('/schools/S001/attendance?tab=roster');
      expect(hrefByText('Student Balances')).toBe('/schools/S001/attendance?tab=students');
    });

    it('licenseStatusText reflects valid and expired licenses', () => {
      component.todayIsoString.set('2026-06-01');
      dataManagerServiceMock.schools!.setEntries([
        { ...mockSchool, schoolLicenseExpires: '2027-01-01' },
      ]);
      expect(component.licenseStatusText()).toBe('License valid until 2027-01-01');

      dataManagerServiceMock.schools!.setEntries([
        { ...mockSchool, schoolLicenseExpires: '2026-01-01' },
      ]);
      expect(component.licenseStatusText()).toBe('License expired 2026-01-01');
    });

    it('should not be dirty initially', () => {
      expect(component.isDirty()).toBe(false);
    });

    it('admin-only fields should be disabled', () => {
      expect(component.form.schoolId().disabled()).toBe(true);
      expect(component.form.ownerInstructorId().disabled()).toBe(true);
    });

    it('manager-editable fields should be enabled', () => {
      expect(component.form.schoolName().disabled()).toBe(false);
      expect(component.form.schoolAddress().disabled()).toBe(false);
      expect(component.form.schoolZipCode().disabled()).toBe(false);
      expect(component.form.schoolCountyOrState().disabled()).toBe(false);
      expect(component.form.schoolWebsite().disabled()).toBe(false);
      expect(component.form.schoolCity().disabled()).toBe(false);
      expect(component.form.schoolCountry().disabled()).toBe(false);
    });

    it('should be dirty after editing schoolAddress', () => {
      component.form.schoolAddress().value.set('New Address');
      component.form.schoolAddress().markAsDirty();
      expect(component.isDirty()).toBe(true);
    });

    it('should be dirty after editing schoolZipCode', () => {
      component.form.schoolZipCode().value.set('00000');
      component.form.schoolZipCode().markAsDirty();
      expect(component.isDirty()).toBe(true);
    });

    it('should be dirty after editing schoolCountyOrState', () => {
      component.form.schoolCountyOrState().value.set('New State');
      component.form.schoolCountyOrState().markAsDirty();
      expect(component.isDirty()).toBe(true);
    });

    it('should be dirty after editing schoolWebsite', () => {
      component.form.schoolWebsite().value.set('https://updated.com');
      component.form.schoolWebsite().markAsDirty();
      expect(component.isDirty()).toBe(true);
    });

    it('should be dirty when a manager is added', () => {
      component.addManager();
      expect(component.isDirty()).toBe(true);
    });

    it('form should be valid for existing school with required fields', () => {
      expect(component.form().invalid()).toBe(false);
    });

    it('save should include edited values', async () => {
      component.form.schoolAddress().value.set('Edited Address');
      component.form.schoolAddress().markAsDirty();
      component.form.schoolWebsite().value.set('https://edited.com');
      component.form.schoolWebsite().markAsDirty();

      const event = { preventDefault: vi.fn() } as unknown as Event;
      await component.saveSchool(event);

      expect(dataManagerServiceMock.setSchool).toHaveBeenCalledWith(
        expect.objectContaining({
          schoolAddress: 'Edited Address',
          schoolWebsite: 'https://edited.com',
          // Existing fields should be preserved
          schoolName: 'Test School',
          schoolId: 'S001',
        }),
        expect.anything(),
      );
    });

    it('DOM: typing in schoolAddress input should make form dirty', async () => {
      await fixture.whenStable();
      fixture.detectChanges();

      const inputEl: HTMLInputElement | null =
        fixture.nativeElement.querySelector('#schoolAddress');
      expect(inputEl).toBeTruthy();
      expect(inputEl!.disabled).toBe(false);

      inputEl!.value = 'New Address Via DOM';
      inputEl!.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl!.dispatchEvent(new Event('change', { bubbles: true }));
      await fixture.whenStable();

      expect(component.isDirty()).toBe(true);
      expect(component.form.schoolAddress().value()).toBe(
        'New Address Via DOM',
      );
    });

    it('DOM: typing in schoolWebsite input should make form dirty', async () => {
      await fixture.whenStable();
      fixture.detectChanges();

      const inputEl: HTMLInputElement | null =
        fixture.nativeElement.querySelector('#schoolWebsite');
      expect(inputEl).toBeTruthy();
      expect(inputEl!.disabled).toBe(false);

      inputEl!.value = 'https://dom-edited.com';
      inputEl!.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl!.dispatchEvent(new Event('change', { bubbles: true }));
      await fixture.whenStable();

      expect(component.isDirty()).toBe(true);
      expect(component.form.schoolWebsite().value()).toBe(
        'https://dom-edited.com',
      );
    });

    it('DOM: save button should appear and be enabled for manager after edit', async () => {
      await fixture.whenStable();
      fixture.detectChanges();

      // Before editing, no save button should be visible
      let saveButton: HTMLButtonElement | null =
        fixture.nativeElement.querySelector('button[type="submit"]');
      expect(saveButton).toBeFalsy();

      // Edit the address
      const inputEl: HTMLTextAreaElement | null =
        fixture.nativeElement.querySelector('#schoolAddress');
      expect(inputEl).toBeTruthy();
      inputEl!.value = 'Manager Edited Address';
      inputEl!.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl!.dispatchEvent(new Event('change', { bubbles: true }));
      await fixture.whenStable();
      fixture.detectChanges();

      // Now check that save button appears and is NOT disabled
      saveButton = fixture.nativeElement.querySelector('button[type="submit"]');
      expect(saveButton).toBeTruthy();
      expect(saveButton!.disabled).toBe(false);
    });

    it('DOM: schoolCity and schoolCountry inputs should be enabled in the DOM for manager', async () => {
      await fixture.whenStable();
      fixture.detectChanges();

      const schoolCityInput: HTMLInputElement | null =
        fixture.nativeElement.querySelector('#schoolCity');
      expect(schoolCityInput).toBeTruthy();
      expect(schoolCityInput!.disabled).toBe(false);

      const schoolCountryInput: HTMLInputElement | null =
        fixture.nativeElement.querySelector('#schoolCountry');
      expect(schoolCountryInput).toBeTruthy();
      expect(schoolCountryInput!.disabled).toBe(false);
    });
  });

  describe('DOM interaction as admin', () => {
    beforeEach(async () => {
      await setupComponent(adminUser);
    });

    it('DOM: typing in schoolName input should make form dirty', async () => {
      await fixture.whenStable();
      fixture.detectChanges();

      const inputEl: HTMLInputElement | null =
        fixture.nativeElement.querySelector('#schoolName');
      expect(inputEl).toBeTruthy();

      inputEl!.value = 'DOM Edited School';
      inputEl!.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl!.dispatchEvent(new Event('change', { bubbles: true }));
      await fixture.whenStable();

      expect(component.isDirty()).toBe(true);
      expect(component.form.schoolName().value()).toBe('DOM Edited School');
    });

    it('DOM: typing in schoolCity input should make form dirty', async () => {
      await fixture.whenStable();
      fixture.detectChanges();

      const inputEl: HTMLInputElement | null =
        fixture.nativeElement.querySelector('#schoolCity');
      expect(inputEl).toBeTruthy();

      inputEl!.value = 'DOM City';
      inputEl!.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl!.dispatchEvent(new Event('change', { bubbles: true }));
      await fixture.whenStable();

      expect(component.isDirty()).toBe(true);
      expect(component.form.schoolCity().value()).toBe('DOM City');
    });

    it('DOM: admin-visible save button should be enabled after edit', async () => {
      await fixture.whenStable();
      fixture.detectChanges();

      const inputEl: HTMLInputElement | null =
        fixture.nativeElement.querySelector('#schoolAddress');
      expect(inputEl).toBeTruthy();

      inputEl!.value = 'Edited address for save button test';
      inputEl!.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl!.dispatchEvent(new Event('change', { bubbles: true }));
      await fixture.whenStable();
      fixture.detectChanges();

      const saveButton: HTMLButtonElement | null =
        fixture.nativeElement.querySelector('button[type="submit"]');
      expect(saveButton).toBeTruthy();
      expect(saveButton!.disabled).toBe(false);
    });
  });

  describe('Deletion Confirmation Modal', () => {
    beforeEach(async () => {
      await setupComponent(adminUser);
    });

    it('opens confirm modal when delete button is clicked', () => {
      const event = new MouseEvent('click');
      component.deleteSchool(event);
      expect(component.showDeleteConfirmModal()).toBe(true);
    });

    it('calls deleteSchool on membersService when confirmed and navigates back', async () => {
      const deleteSpy = vi.spyOn(component.membersService, 'deleteSchool').mockResolvedValue(undefined);
      const navSpy = vi.spyOn(component as any, 'navigateBack').mockImplementation(() => {});

      component.showDeleteConfirmModal.set(true);
      await component.confirmDeleteSchool();

      expect(deleteSpy).toHaveBeenCalledWith('school-doc-id', expect.any(Function));
      expect(component.showDeleteConfirmModal()).toBe(false);
      expect(navSpy).toHaveBeenCalled();
    });
  });

  describe('ownerMemberDocId ownership and empty instructorId safety', () => {
    it('recognizes owner via ownerMemberDocId and allows saving without ownerInstructorId', async () => {
      const ownerViaMemberDocUser: UserDetails = {
        isAdmin: false,
        member: {
          ...initMember(),
          docId: 'stripe-buyer-doc',
          instructorId: '',
        },
        schoolsManaged: [],
        firebaseUser: { email: 'buyer@example.com' } as User,
        memberProfiles: [],
      };
      await setupComponent(ownerViaMemberDocUser);
      dataManagerServiceMock.schools!.setEntries([
        {
          ...mockSchool,
          ownerInstructorId: '',
          ownerMemberDocId: 'stripe-buyer-doc',
        },
      ]);
      await fixture.whenStable();

      expect(component.userIsSchoolManager()).toBe(true);
      expect(component.errorMessage()).toEqual([]);
      expect(component.form().valid()).toBe(true);
    });

    it('does not treat an unrelated non-instructor as manager when ownerInstructorId is empty', async () => {
      const unrelatedUser: UserDetails = {
        isAdmin: false,
        member: {
          ...initMember(),
          docId: 'random-member-doc',
          instructorId: '',
        },
        schoolsManaged: [],
        firebaseUser: { email: 'random@example.com' } as User,
        memberProfiles: [],
      };
      await setupComponent(unrelatedUser);
      dataManagerServiceMock.schools!.setEntries([
        {
          ...mockSchool,
          ownerInstructorId: '',
          ownerMemberDocId: 'stripe-buyer-doc',
        },
      ]);
      await fixture.whenStable();

      expect(component.userIsSchoolManager()).toBe(false);
    });
  });
});
