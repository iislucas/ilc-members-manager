/* event-view.spec.ts */

import { ComponentFixture, TestBed } from '@angular/core/testing';
import { EventViewComponent } from './event-view';
import { ProductService } from '../../product.service';
import { DataManagerService } from '../../data-manager.service';
import { RoutingService } from '../../routing.service';
import { FirebaseStateService } from '../../firebase-state.service';
import { FIREBASE_APP, Views } from '../../app.config';
import {
  initEvent,
  initEventRegistration,
  initProduct,
  RegistrationQuestionKind,
} from '../../../../functions/src/data-model/events';
import { signal } from '@angular/core';

describe('EventViewComponent', () => {
  let component: EventViewComponent;
  let fixture: ComponentFixture<EventViewComponent>;

  const mockProduct = {
    ...initProduct(),
    docId: 'prod-1',
    title: 'Aikido Seminar Pass',
    currency: 'usd',
    allowInPerson: true,
    allowOnline: true,
    allowVideo: true,
  };

  const mockEvent = {
    ...initEvent(),
    docId: 'event-1',
    title: 'Spring Aikido Seminar',
    productId: 'prod-1',
    onlineJoiningLink: 'https://zoom.us/j/123456789',
    recordedVideoId: 'video-123',
    ownerDocId: 'member-owner-id',
  };

  const mockRegistration = {
    ...initEventRegistration(),
    docId: 'reg-1',
    eventDocId: 'event-1',
    attendance: 'online' as const,
    hasVideoAccess: true,
    amountPaidCents: 5000,
    currency: 'usd',
    status: 'paid' as const,
  };

  const mockProductService = {
    getProduct: vi.fn().mockResolvedValue(mockProduct),
    getUserRegistrationForEvent: vi.fn().mockResolvedValue(mockRegistration),
    getEventRegistrations: vi.fn().mockResolvedValue([mockRegistration]),
  };

  const mockDataManagerService = {
    getEventById: vi.fn().mockResolvedValue(mockEvent),
    instructors: {
      get: vi.fn().mockReturnValue(undefined),
    },
    videos: {
      entries: signal([]),
    },
  };

  const mockRoutingService = {
    matchedPatternId: signal(Views.EventView),
    hrefForView: vi.fn().mockImplementation((view, params) => {
      if (view === Views.EventView) return `/events/${params?.eventId || ''}`;
      if (view === Views.EventRegister) return `/events/${params?.eventId || ''}/register`;
      if (view === Views.ManageEventRegistration) return `/manage-events/${params?.eventId || ''}/registration`;
      if (view === Views.EventRegistrations) return `/events/${params?.eventId || ''}/registrations`;
      if (view === Views.VideoView) return `/videos/${params?.videoId || ''}`;
      return `/mock/${view}`;
    }),
  };

  const mockFirebaseState = {
    loginStatus: signal('SignedIn'),
    loggedIn: signal(Promise.resolve({})),
    loginError: signal<string | null>(null),
    unverifiedUser: signal<any>(null),
    completedEmailLinkSignIn: signal<string | null>(null),
    offerPasswordSetup: signal<boolean>(false),
    pendingEmailLink: signal<string | null>(null),
    checkEmailStatus: vi.fn().mockResolvedValue({ hasMemberRecord: true, hasAuthAccount: true, isGoogleManaged: false }),
    clearLoginError: vi.fn(),
    signInWithEmailAndPassword: vi.fn(),
    signInWithGoogle: vi.fn(),
    createUserWithEmailAndPassword: vi.fn(),
    sendEmailVerification: vi.fn(),
    user: signal<any>({
      email: 'user@example.com',
      isAdmin: false,
      isFullMember: true,
      isInstructor: false,
      member: { docId: 'member-user-id' },
    }),
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [EventViewComponent],
      providers: [
        { provide: ProductService, useValue: mockProductService },
        { provide: DataManagerService, useValue: mockDataManagerService },
        { provide: RoutingService, useValue: mockRoutingService },
        { provide: FirebaseStateService, useValue: mockFirebaseState },
        { provide: FIREBASE_APP, useValue: {} },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(EventViewComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('eventId', 'event-1');
    fixture.detectChanges();
  });

  it('should create and load event and registration', async () => {
    expect(component).toBeTruthy();
    await component.loadEvent();
    expect(component.event()?.title).toBe('Spring Aikido Seminar');
    expect(component.registration()?.attendance).toBe('online');
    expect(component.hasPaidRegistration()).toBe(true);
    expect(component.canAccessOnline()).toBe(true);
    expect(component.canAccessVideo()).toBe(true);
  });

  it('should generate product and video URLs correctly', async () => {
    await component.loadEvent();
    expect(component.registerUrl()).toBe('/events/event-1/register');
    expect(component.videoWatchUrl()).toBe('/videos/video-123');
    expect(component.registrationsUrl()).toBe('/events/event-1/registrations');
    expect(component.registrationSetupUrl()).toBe('/manage-events/event-1/registration');
    expect(component.productEditUrl()).toBe('/manage-events/event-1/registration');
  });

  it('should resolve series ID in recordedVideoId to the first episode video URL', async () => {
    (mockDataManagerService.videos.entries as any).set([
      { docId: 'ep-2', seriesId: 'series-test', seriesPartIndex: 2 } as any,
      { docId: 'ep-1', seriesId: 'series-test', seriesPartIndex: 1 } as any,
    ]);
    component.event.set({
      ...mockEvent,
      recordedVideoId: 'series-test',
    });
    expect(component.videoWatchUrl()).toBe('/videos/ep-1');
  });

  it('should allow owner and manager to manage event registrations', async () => {
    // Owner
    mockFirebaseState.user.set({
      email: 'owner@ilc.com',
      isAdmin: false,
      isFullMember: true,
      isInstructor: true,
      member: { docId: 'member-owner-id' },
    });
    await component.loadEvent();
    expect(component.canManage()).toBe(true);

    // Manager
    component.event.set({
      ...mockEvent,
      managerDocIds: ['manager-doc-id'],
    });
    mockFirebaseState.user.set({
      email: 'manager@ilc.com',
      isAdmin: false,
      isFullMember: true,
      isInstructor: true,
      member: { docId: 'manager-doc-id' },
    });
    expect(component.canManage()).toBe(true);

    // Regular attendee (not owner/manager/admin)
    mockFirebaseState.user.set({
      email: 'attendee@ilc.com',
      isAdmin: false,
      isFullMember: true,
      isInstructor: false,
      member: { docId: 'regular-id' },
    });
    expect(component.canManage()).toBe(false);
  });

  describe('unauthenticated user inline login', () => {
    it('shows Organizer Sign In and toggles inline auth on draft events', async () => {
      mockFirebaseState.user.set(null as any);
      component.event.set({
        ...mockEvent,
        status: 'draft' as any,
      });
      fixture.detectChanges();

      expect(component.isDraftRestricted()).toBe(true);

      const draftCard = fixture.nativeElement.querySelector('.draft-restricted-card');
      expect(draftCard).toBeTruthy();
      expect(draftCard.textContent).toContain('Organizer Sign In');
      expect(fixture.nativeElement.querySelector('app-inline-auth')).toBeFalsy();

      const signInBtn = draftCard.querySelector('button.draft-signin-btn');
      expect(signInBtn).toBeTruthy();

      signInBtn.click();
      fixture.detectChanges();

      expect(component.showDraftLogin()).toBe(true);
      expect(fixture.nativeElement.querySelector('app-inline-auth')).toBeTruthy();

      signInBtn.click();
      fixture.detectChanges();

      expect(component.showDraftLogin()).toBe(false);
      expect(fixture.nativeElement.querySelector('app-inline-auth')).toBeFalsy();
    });

    it('shows Sign In button and toggles inline auth for protected in-person instructions when signed out', async () => {
      mockFirebaseState.user.set(null as any);
      component.event.set({
        ...mockEvent,
        status: 'published' as any,
        inPersonDetailsMarkdown: 'Secret entrance code is 1234.',
      });
      component.registration.set(null);
      fixture.detectChanges();

      expect(component.canAccessRegistrationDetails()).toBe(false);

      const inPersonCard = fixture.nativeElement.querySelector('.in-person-card');
      expect(inPersonCard).toBeTruthy();
      expect(inPersonCard.textContent).toContain('Already registered? Sign in to view attendee instructions');

      const signInBtn = inPersonCard.querySelector('button.signin-inline-btn');
      expect(signInBtn).toBeTruthy();
      expect(signInBtn.textContent).toContain('Sign In');
      expect(inPersonCard.querySelector('app-inline-auth')).toBeFalsy();

      signInBtn.click();
      fixture.detectChanges();

      expect(component.showInPersonLogin()).toBe(true);
      expect(inPersonCard.querySelector('app-inline-auth')).toBeTruthy();
    });
  });

  it('displays answered registration form responses for registered attendees', async () => {
    await component.loadEvent();
    component.registration.set({
      ...mockRegistration,
      questionResponses: [
        {
          questionId: 'q_diet',
          questionLabel: 'Dietary Notes',
          kind: RegistrationQuestionKind.ShortText,
          answerText: 'Gluten-free',
          selectedOptions: [],
        },
        {
          questionId: 'q_focus',
          questionLabel: 'Focus Topics',
          kind: RegistrationQuestionKind.Checkboxes,
          answerText: '',
          selectedOptions: ['Spinning Hands', 'Chin Na'],
        },
        {
          questionId: 'q_empty_opt',
          questionLabel: 'Optional Blank Question',
          kind: RegistrationQuestionKind.ShortText,
          answerText: '',
          selectedOptions: [],
        },
      ],
    });
    fixture.detectChanges();

    const responsesBox = fixture.nativeElement.querySelector('.registered-responses-box') as HTMLElement;
    expect(responsesBox).toBeTruthy();
    expect(responsesBox.textContent).toContain('Your Registration Responses');
    expect(responsesBox.textContent).toContain('Dietary Notes');
    expect(responsesBox.textContent).toContain('Gluten-free');
    expect(responsesBox.textContent).toContain('Spinning Hands, Chin Na');
    expect(responsesBox.textContent).not.toContain('Optional Blank Question');
  });

  it('shows only Edit Event button inline and moves other management links into the ... menu', async () => {
    mockFirebaseState.user.set({
      email: 'owner@ilc.com',
      isAdmin: true,
      isFullMember: true,
      isInstructor: true,
      member: { docId: 'member-owner-id' },
    });
    await component.loadEvent();
    fixture.detectChanges();

    const actionButtons = Array.from(
      fixture.nativeElement.querySelectorAll('.actions-section > a.action-button'),
    ) as HTMLAnchorElement[];
    expect(actionButtons.map((a) => a.textContent?.trim())).toEqual(['Edit Event']);

    const menuTrigger = fixture.nativeElement.querySelector(
      '.event-manage-menu-trigger',
    ) as HTMLButtonElement;
    expect(menuTrigger).toBeTruthy();
    menuTrigger.click();
    fixture.detectChanges();

    const menuLinks = Array.from(
      fixture.nativeElement.querySelectorAll('.event-manage-menu a.menu-item'),
    ) as HTMLAnchorElement[];
    const menuText = menuLinks.map((a) => a.textContent?.trim());
    expect(menuText).toContain('Registrations (1)');
    expect(menuText).toContain('Edit Registration Setup');
    expect(menuText).toContain('Registration Page');

    const qrBtn = Array.from(
      fixture.nativeElement.querySelectorAll('.event-manage-menu button.menu-item'),
    ).find((b: any) => b.textContent?.includes('QR Code')) as HTMLButtonElement;
    expect(qrBtn).toBeTruthy();

    qrBtn.click();
    fixture.detectChanges();

    const modal = fixture.nativeElement.querySelector('app-event-qr-modal') as HTMLElement;
    expect(modal).toBeTruthy();
    expect(modal.querySelector('.pill-tab.active')?.textContent?.trim()).toBe('Event Page');
    expect(modal.querySelector('.qr-url-text')?.textContent?.trim()).toBe(
      `${window.location.origin}/events/event-1`,
    );
  });

  it('allows non-managers to open the Event QR Code modal from the ... menu', async () => {
    mockFirebaseState.user.set({
      email: 'member@example.com',
      isAdmin: false,
      isFullMember: true,
      isInstructor: false,
      member: { docId: 'regular-member-id' },
    });
    await component.loadEvent();
    fixture.detectChanges();

    const menuTrigger = fixture.nativeElement.querySelector(
      '.event-manage-menu-trigger',
    ) as HTMLButtonElement;
    expect(menuTrigger).toBeTruthy();
    menuTrigger.click();
    fixture.detectChanges();

    // Non-managers see QR Code but not admin/organizer management links
    expect(fixture.nativeElement.querySelectorAll('.event-manage-menu a.menu-item').length).toBe(0);
    const qrBtn = fixture.nativeElement.querySelector(
      '.event-manage-menu button.menu-item',
    ) as HTMLButtonElement;
    expect(qrBtn?.textContent?.trim()).toBe('QR Code');

    qrBtn.click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-event-qr-modal')).toBeTruthy();
  });
});

