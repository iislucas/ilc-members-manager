import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { NavigationMenuComponent } from './navigation-menu.component';
import { environment } from '../../environments/environment';
import { FirebaseStateService, createFirebaseStateServiceMock } from '../firebase-state.service';
import { ROUTING_CONFIG, initPathPatterns, Views } from '../app.config';
import { FindInstructorsService } from '../find-instructors.service';
import { SupportService } from '../support/support.service';
import { signal } from '@angular/core';

describe('NavigationMenuComponent', () => {
  let component: NavigationMenuComponent;
  let fixture: ComponentFixture<NavigationMenuComponent>;
  let firebaseService: FirebaseStateService;

  beforeEach(async () => {
    firebaseService = createFirebaseStateServiceMock();
    (firebaseService.user as any).set({
      isAdmin: false,
      schoolsManaged: [],
      memberProfiles: [],
      member: {
        name: 'Test Member',
        membershipType: 'Life',
        instructorId: 'I-100',
        currentMembershipExpires: '2099-12-31',
        instructorLicenseExpires: '2099-12-31',
      },
      firebaseUser: { email: 'test@example.com' },
    });

    await TestBed.configureTestingModule({
      imports: [NavigationMenuComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ROUTING_CONFIG, useValue: { validPathPatterns: initPathPatterns } },
        { provide: FirebaseStateService, useValue: firebaseService },
        {
          provide: FindInstructorsService,
          useValue: {
            instructors: {
              get: () => undefined,
            },
          },
        },
        {
          provide: SupportService,
          useValue: {
            adminUnassignedCount: signal(0),
            adminMyActiveCount: signal(0),
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(NavigationMenuComponent);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('computes currentArea correctly for different views', () => {
    component.routingService.matchedPatternId.set(Views.MembersArea);
    expect(component.currentArea()).toBe('learn');

    component.routingService.matchedPatternId.set(Views.EventsCalendar);
    expect(component.currentArea()).toBe('practice');

    component.routingService.matchedPatternId.set(Views.MyProfile);
    expect(component.currentArea()).toBe('me');

    component.routingService.matchedPatternId.set(Views.ManageMembers);
    expect(component.currentArea()).toBe('admin');

    component.routingService.matchedPatternId.set(Views.Videos);
    expect(component.currentArea()).toBe('learn');

    component.routingService.matchedPatternId.set(Views.VideoView);
    expect(component.currentArea()).toBe('learn');

    component.routingService.matchedPatternId.set(Views.ManageVod);
    expect(component.currentArea()).toBe('admin');
  });

  it('computes currentArea from Home tab parameter', () => {
    component.routingService.matchedPatternId.set(Views.Home);

    component.routingService.signals[Views.Home].urlParams.tab.set('');
    expect(component.currentArea()).toBe('learn');

    component.routingService.signals[Views.Home].urlParams.tab.set('practice');
    expect(component.currentArea()).toBe('practice');

    component.routingService.signals[Views.Home].urlParams.tab.set('buy');
    expect(component.currentArea()).toBe('buy');

    component.routingService.signals[Views.Home].urlParams.tab.set('me');
    expect(component.currentArea()).toBe('me');

    component.routingService.signals[Views.Home].urlParams.tab.set('admin');
    expect(component.currentArea()).toBe('admin');
  });

  it('switches expanded area on first click, and navigates to home tab on second click', () => {
    component.routingService.matchedPatternId.set(Views.ManageMembers);
    expect(component.currentArea()).toBe('admin');
    expect(component.selectedArea()).toBe('admin');

    const navigateSpy = vi.spyOn(component.routingService, 'navigateTo');
    const closeSpy = vi.fn();
    component.closeMenu.subscribe(closeSpy);

    // 1. First click on 'learn' switches selectedArea without navigating
    component.onSelectArea('learn');
    expect(component.selectedArea()).toBe('learn');
    expect(navigateSpy).not.toHaveBeenCalled();
    expect(closeSpy).not.toHaveBeenCalled();

    // 2. Second click on 'learn' navigates and closes menu
    component.onSelectArea('learn');
    expect(navigateSpy).toHaveBeenCalledWith('');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('navigates to specific subpage on select', () => {
    const closeSpy = vi.fn();
    component.closeMenu.subscribe(closeSpy);

    component.onSelect(Views.MembersArea);
    expect(component.currentView()).toBe(Views.MembersArea);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('handles DOM interaction: clicking collapsed area expands it, clicking header navigates', async () => {
    (firebaseService.user as any).set({
      isAdmin: true,
      schoolsManaged: [],
      memberProfiles: [],
      member: {
        name: 'Admin Member',
        membershipType: 'Life',
      },
      firebaseUser: { email: 'admin@example.com' },
    });

    component.routingService.matchedPatternId.set(Views.ManageMembers);
    fixture.detectChanges();
    await fixture.whenStable();

    const navigateSpy = vi.spyOn(component.routingService, 'navigateTo');
    const closeSpy = vi.fn();
    component.closeMenu.subscribe(closeSpy);

    const compiled = fixture.nativeElement as HTMLElement;

    // Admin should be currently expanded, Read & Watch should be collapsed
    const topNavs = Array.from(compiled.querySelectorAll<HTMLElement>('.top-level-nav'));
    const learnTopNav = topNavs.find((el) => el.textContent?.includes('Read & Watch'));
    expect(learnTopNav).toBeTruthy();

    const accordions = compiled.querySelectorAll<HTMLElement>('.submenu-accordion');
    const learnAccordion = accordions[0];
    expect(learnAccordion.classList.contains('open')).toBe(false);

    // Click Read & Watch section header -> expands Read & Watch accordion
    learnTopNav!.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(component.selectedArea()).toBe('learn');
    expect(learnAccordion.classList.contains('open')).toBe(true);
    expect(navigateSpy).not.toHaveBeenCalled();
    expect(closeSpy).not.toHaveBeenCalled();

    // Click Read & Watch header again -> navigates and closes
    learnTopNav!.click();
    expect(navigateSpy).toHaveBeenCalledWith('');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('shows Video on Demand menu item for members', async () => {
    (firebaseService.user as any).set({
      isAdmin: false,
      schoolsManaged: [],
      memberProfiles: [],
      member: {
        name: 'Test Member',
        membershipType: 'Life',
      },
      firebaseUser: { email: 'user@example.com' },
    });

    component.selectedArea.set('learn');
    fixture.detectChanges();
    await fixture.whenStable();

    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.textContent).toContain('Video on Demand');
  });

  it('shows Manage VOD menu item without In Testing badge for admin', async () => {
    (firebaseService.user as any).set({
      isAdmin: true,
      schoolsManaged: [],
      memberProfiles: [],
      member: {
        name: 'Admin Member',
        membershipType: 'Life',
      },
      firebaseUser: { email: 'admin@example.com' },
    });

    component.selectedArea.set('admin');
    fixture.detectChanges();
    await fixture.whenStable();

    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.textContent).toContain('Manage VOD');
    expect(compiled.querySelector('.in-testing-tag')).toBeNull();
    expect(compiled.textContent).not.toContain('In Testing');
  });

  it('shows Buy menu section with external and internal purchase items', async () => {
    component.selectedArea.set('buy');
    fixture.detectChanges();
    await fixture.whenStable();

    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.textContent).toContain('Books');
    expect(compiled.textContent).toContain('Uniforms');
    expect(compiled.textContent).toContain('Membership');
    expect(compiled.textContent).toContain('Gradings');
    expect(compiled.textContent).toContain('Instructor License');
    expect(compiled.textContent).toContain('School License');
    expect(compiled.textContent).toContain('Class Video Library');
    expect(compiled.textContent).toContain('Video on Demand');

    const externalLinks = Array.from(compiled.querySelectorAll<HTMLAnchorElement>('a.submenu-item'));
    expect(externalLinks.length).toBe(2);
    expect(externalLinks[0].getAttribute('href')).toBe(environment.links.printStore);
    expect(externalLinks[1].getAttribute('href')).toBe(environment.links.apparelStore);

    const buyAccordion = compiled.querySelector('.submenu-accordion.open')!;
    const submenuItems = Array.from(buyAccordion.querySelectorAll<HTMLElement>('.submenu-item'));
    const instructorLicenseItem = submenuItems.find((el) => el.textContent?.includes('Instructor License'));
    const schoolLicenseItem = submenuItems.find((el) => el.textContent?.includes('School License'));
    expect(instructorLicenseItem).toBeTruthy();
    expect(schoolLicenseItem).toBeTruthy();

    instructorLicenseItem!.click();
    expect(component.currentView()).toBe(Views.InstructorLicensePurchase);

    schoolLicenseItem!.click();
    expect(component.currentView()).toBe(Views.SchoolLicensePurchase);
  });
});
