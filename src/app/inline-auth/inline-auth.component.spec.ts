/* inline-auth.component.spec.ts
 *
 * Covers the guided sign-in flow shared by the login page and every purchase
 * page, against the in-memory FirebaseStateService mock.
 *
 * The cases worth pinning down are mostly about *what the flow is allowed to
 * believe*: it may only remember an email after a sign-in has actually
 * succeeded, it must forget it on logout, and it must never present a guess
 * (a membership record, an available provider) as though it were looked up.
 */

import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AuthErrorCodes, UserCredential } from 'firebase/auth';
import {
  InlineAuthComponent,
  InlineAuthStep,
} from './inline-auth.component';
import { EmailLinkIntent } from './auth-link-return';
import {
  RememberedLogin,
  REMEMBERED_LOGIN_KEY,
} from './remembered-login';
import {
  AuthOperationResult,
  createFirebaseStateServiceMock,
  FirebaseStateService,
  LoginStatus,
} from '../firebase-state.service';
import { RoutingService } from '../routing.service';
import { SignInFlowService } from './sign-in-flow.service';
import { CheckEmailStatusResult } from '../../../functions/src/data-model/system';
import { AuthBlockReason } from '../../../functions/src/data-model/auth';

const LEGACY_LOGIN_KEY = 'ilc-login-info';

describe('InlineAuthComponent', () => {
  let fixture: ComponentFixture<InlineAuthComponent>;
  let component: InlineAuthComponent;
  let mockService: FirebaseStateService;
  let navigateToParts: ReturnType<typeof vi.fn>;

  /** Status result with everything false unless the test says otherwise. */
  function status(overrides: Partial<CheckEmailStatusResult> = {}): CheckEmailStatusResult {
    return {
      hasMemberRecord: false,
      hasAuthAccount: false,
      isGoogleManaged: false,
      ...overrides,
    };
  }

  function remember(info: Partial<RememberedLogin>): void {
    localStorage.setItem(
      REMEMBERED_LOGIN_KEY,
      JSON.stringify({
        email: 'jane@example.com',
        method: 'password',
        canUseGoogle: false,
        ...info,
      }),
    );
  }

  function readRemembered(): RememberedLogin | null {
    const raw = localStorage.getItem(REMEMBERED_LOGIN_KEY);
    return raw ? (JSON.parse(raw) as RememberedLogin) : null;
  }

  /**
   * Built per test rather than in beforeEach: the component reads localStorage
   * in its constructor, so each test seeds storage first.
   */
  async function createComponent(showNoMemberOption = false) {
    fixture = TestBed.createComponent(InlineAuthComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('showNoMemberOption', showNoMemberOption);
    fixture.detectChanges();
    await fixture.whenStable();
    return component;
  }

  function html(): HTMLElement {
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(async () => {
    localStorage.clear();
    mockService = createFirebaseStateServiceMock();
    navigateToParts = vi.fn();

    await TestBed.configureTestingModule({
      imports: [InlineAuthComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: FirebaseStateService, useValue: mockService },
        { provide: RoutingService, useValue: { navigateToParts, hrefForView: vi.fn() } },
      ],
    }).compileComponents();
  });

  afterEach(() => {
    localStorage.clear();
  });

  // ---------------------------------------------------------------------------
  //  Startup: what the flow may assume before anyone has typed anything
  // ---------------------------------------------------------------------------
  describe('startup', () => {
    it('should start empty at the email step for a browser with no history', async () => {
      await createComponent();
      expect(component.step()).toBe(InlineAuthStep.Email);
      expect(component.email()).toBe('');
      expect(component.emailStatus()).toBeNull();
      expect(component.remembered()).toBeNull();
    });

    it('should resume a remembered password sign-in', async () => {
      remember({ email: 'jane@example.com', method: 'password' });
      await createComponent();
      expect(component.step()).toBe(InlineAuthStep.PasswordLogin);
      expect(component.email()).toBe('jane@example.com');
    });

    it('should resume a remembered Google sign-in', async () => {
      remember({ email: 'jane@gmail.com', method: 'google', canUseGoogle: true });
      await createComponent();
      expect(component.step()).toBe(InlineAuthStep.GoogleSignin);
      expect(component.email()).toBe('jane@gmail.com');
    });

    it('should not invent a lookup result for a remembered sign-in', async () => {
      remember({ method: 'password' });
      await createComponent();
      // The old code fabricated `hasMemberRecord: true` here, which made the
      // create-account step claim a membership record that was never checked.
      expect(component.emailStatus()).toBeNull();
      // An auth account is still known to exist: one was used here before.
      expect(component.hasKnownAuthAccount()).toBe(true);
    });

    it('should discard the pre-authentication cache this replaced', async () => {
      localStorage.setItem(
        LEGACY_LOGIN_KEY,
        JSON.stringify({ email: 'stale@example.com', hasAuthAccount: true }),
      );
      await createComponent();
      expect(component.step()).toBe(InlineAuthStep.Email);
      expect(component.email()).toBe('');
      // Evicted, not merely ignored: it may hold someone else's address.
      expect(localStorage.getItem(LEGACY_LOGIN_KEY)).toBeNull();
    });

    it.each([
      ['malformed JSON', 'not json at all'],
      ['a missing email', JSON.stringify({ method: 'password' })],
      ['a blank email', JSON.stringify({ email: '   ', method: 'password' })],
      ['an unknown method', JSON.stringify({ email: 'a@b.com', method: 'carrier-pigeon' })],
    ])('should ignore a stored entry with %s', async (_label, raw) => {
      localStorage.setItem(REMEMBERED_LOGIN_KEY, raw);
      await createComponent();
      expect(component.step()).toBe(InlineAuthStep.Email);
      expect(component.email()).toBe('');
    });
  });

  // ---------------------------------------------------------------------------
  //  Carrying an attempt across an in-app navigation
  //
  //  Creating a second component against the same TestBed injector stands in
  //  for navigating to another page: a fresh component, the same root-provided
  //  SignInFlowService.
  // ---------------------------------------------------------------------------
  describe('carrying an in-progress attempt between pages', () => {
    /** The login page's dead end: a real address with no membership behind it. */
    async function reachNoMemberOnLoginPage() {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(status({}));
      await createComponent(true);
      component.email.set('stranger@example.com');
      await component.checkEmail();
      expect(component.step()).toBe(InlineAuthStep.NoMember);
    }

    it('should carry the email on to Become a Member', async () => {
      await reachNoMemberOnLoginPage();

      // "Become a Member" navigates; the purchase page mounts its own flow.
      await createComponent(false);

      expect(component.email()).toBe('stranger@example.com');
      expect(component.step()).not.toBe(InlineAuthStep.Email);
    });

    it('should not repeat the lookup that was already done', async () => {
      await reachNoMemberOnLoginPage();
      const check = vi.spyOn(mockService, 'checkEmailStatus').mockClear();

      await createComponent(false);

      expect(check).not.toHaveBeenCalled();
      expect(component.emailStatus()).toEqual(status({}));
    });

    it('should re-derive the step for the page it lands on', async () => {
      await reachNoMemberOnLoginPage();
      await createComponent(false);

      // The same lookup that is a dead end on the login page is an invitation
      // to sign up here, because this page is where accounts get created.
      expect(component.step()).toBe(InlineAuthStep.EmailLink);
    });

    it('should keep an attempt out of persistent storage', async () => {
      await reachNoMemberOnLoginPage();
      // Carrying it between pages must not resurrect the pre-auth caching this
      // replaced: nothing is stored until a sign-in succeeds.
      expect(localStorage.getItem(REMEMBERED_LOGIN_KEY)).toBeNull();
    });

    it('should take precedence over a sign-in remembered from a past visit', async () => {
      remember({ email: 'old@example.com', method: 'password' });
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: true, hasAuthAccount: false }),
      );
      await createComponent(true);
      component.goBackToEmail();
      component.email.set('new@example.com');
      await component.checkEmail();

      await createComponent(false);

      expect(component.email()).toBe('new@example.com');
      expect(component.step()).toBe(InlineAuthStep.EmailLink);
    });

    it('should abandon the attempt when the user changes the email', async () => {
      await reachNoMemberOnLoginPage();
      component.goBackToEmail();

      await createComponent(false);

      expect(component.email()).toBe('');
      expect(component.step()).toBe(InlineAuthStep.Email);
    });

    it('should abandon the attempt on logout', async () => {
      await reachNoMemberOnLoginPage();
      await component.logout();

      await createComponent(false);

      expect(component.email()).toBe('');
      expect(component.step()).toBe(InlineAuthStep.Email);
    });

    it('should start clean when nothing is in progress', async () => {
      TestBed.inject(SignInFlowService).clear();
      await createComponent(false);
      expect(component.email()).toBe('');
      expect(component.step()).toBe(InlineAuthStep.Email);
    });
  });

  // ---------------------------------------------------------------------------
  //  checkEmail → which step the user is sent to
  // ---------------------------------------------------------------------------
  describe('email lookup routing', () => {
    async function lookup(
      result: Partial<CheckEmailStatusResult>,
      showNoMemberOption = false,
    ) {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(status(result));
      await createComponent(showNoMemberOption);
      component.email.set('jane@example.com');
      await component.checkEmail();
      return component.step();
    }

    it('should use a password login when that is all the account has', async () => {
      expect(
        await lookup({ hasAuthAccount: true, hasPasswordProvider: true, hasMemberRecord: true }),
      ).toBe(InlineAuthStep.PasswordLogin);
    });

    it('should send a Google-only account to Google sign-in', async () => {
      expect(
        await lookup({ hasAuthAccount: true, hasGoogleProvider: true, hasMemberRecord: true }),
      ).toBe(InlineAuthStep.GoogleSignin);
    });

    it('should prefer Google when the account has both providers', async () => {
      // One click beats recalling a password; the password route stays
      // reachable from the Google step's menu.
      expect(
        await lookup({
          hasAuthAccount: true,
          hasGoogleProvider: true,
          hasPasswordProvider: true,
          hasMemberRecord: true,
        }),
      ).toBe(InlineAuthStep.GoogleSignin);
    });

    it('should not send a password-only gmail address to Google sign-in', async () => {
      // isGoogleManaged is true for any gmail.com address, so it must not on
      // its own outrank a provider list that says "password, no Google".
      expect(
        await lookup({
          hasAuthAccount: true,
          hasPasswordProvider: true,
          isGoogleManaged: true,
          hasMemberRecord: true,
        }),
      ).toBe(InlineAuthStep.PasswordLogin);
    });

    it('should fall back to the managed-domain hint when providers are unknown', async () => {
      expect(await lookup({ hasAuthAccount: true, isGoogleManaged: true })).toBe(
        InlineAuthStep.GoogleSignin,
      );
      expect(await lookup({ hasAuthAccount: true, isGoogleManaged: false })).toBe(
        InlineAuthStep.PasswordLogin,
      );
    });

    it('should offer account creation to a known member with no auth account', async () => {
      expect(await lookup({ hasMemberRecord: true, hasAuthAccount: false })).toBe(
        InlineAuthStep.EmailLink,
      );
    });

    it('should send an unregistered Google address to Google sign-in', async () => {
      expect(await lookup({ hasAuthAccount: false, isGoogleManaged: true })).toBe(
        InlineAuthStep.GoogleSignin,
      );
    });

    it('should explain the dead end on the login page when nothing matches', async () => {
      expect(await lookup({}, true)).toBe(InlineAuthStep.NoMember);
    });

    it('should let a stranger sign up where no-member guidance is switched off', async () => {
      // The purchase pages are where an account gets created, so sending
      // someone to "Become a Member" from there would be circular.
      expect(await lookup({}, false)).toBe(InlineAuthStep.EmailLink);
    });

    it('should return to the email step with an error when the lookup fails', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockRejectedValue(new Error('offline'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await createComponent();
      component.email.set('jane@example.com');
      await component.checkEmail();

      expect(component.step()).toBe(InlineAuthStep.Email);
      expect(component.checkEmailError()).toContain('Unable to check email status');
    });

    it('should ignore an empty email', async () => {
      const check = vi.spyOn(mockService, 'checkEmailStatus');
      await createComponent();
      component.email.set('   ');
      await component.checkEmail();
      expect(check).not.toHaveBeenCalled();
    });

    it('should reject an invalid email address and prevent submission', async () => {
      const check = vi.spyOn(mockService, 'checkEmailStatus');
      await createComponent();
      component.email.set('notanemail');
      await component.checkEmail();
      expect(check).not.toHaveBeenCalled();
      expect(component.step()).toBe(InlineAuthStep.Email);
      expect(component.checkEmailError()).toBe(
        "That doesn't look like a valid email address. Please check it and try again.",
      );
    });

    it('should disable continue button only when email is empty, and enable when text is entered', async () => {
      await createComponent();
      const continueBtn = html().querySelector('#continue-btn') as HTMLButtonElement;

      // Empty email -> disabled
      expect(component.email()).toBe('');
      expect(continueBtn.disabled).toBe(true);

      // Non-empty (even invalid format) -> enabled so clicking can trigger validation message
      component.onEmailChange('invalid-email');
      fixture.detectChanges();
      expect(component.isEmailValid()).toBe(false);
      expect(continueBtn.disabled).toBe(false);

      component.onEmailChange('   ');
      fixture.detectChanges();
      expect(continueBtn.disabled).toBe(true);

      component.onEmailChange('valid@example.com');
      fixture.detectChanges();
      expect(component.isEmailValid()).toBe(true);
      expect(continueBtn.disabled).toBe(false);
    });

    it('should show error and allow dismissing with small [x] close button when Continue is clicked with invalid email', async () => {
      const check = vi.spyOn(mockService, 'checkEmailStatus');
      await createComponent();

      component.onEmailChange('Foo Bar');
      fixture.detectChanges();

      const continueBtn = html().querySelector('#continue-btn') as HTMLButtonElement;
      expect(continueBtn.disabled).toBe(false);

      continueBtn.click();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(check).not.toHaveBeenCalled();
      expect(component.step()).toBe(InlineAuthStep.Email);
      expect(component.checkEmailError()).toBe(
        "That doesn't look like a valid email address. Please check it and try again.",
      );

      // Verify the small [x] close button is rendered and dismisses the error
      const closeBtn = html().querySelector('#close-error-btn') as HTMLButtonElement;
      expect(closeBtn).toBeTruthy();
      expect(closeBtn.classList.contains('close-btn')).toBe(true);

      closeBtn.click();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(component.checkEmailError()).toBeNull();
      expect(html().querySelector('#close-error-btn')).toBeNull();
    });

    it('should show validation error if server rejects with invalid-argument', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockRejectedValue({
        code: 'functions/invalid-argument',
        message: 'A valid email address is required.',
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await createComponent();

      // Bypass client check to test backend error handling
      component.email.set('valid-format@example.com');
      await component.checkEmail();

      expect(component.step()).toBe(InlineAuthStep.Email);
      expect(component.checkEmailError()).toBe(
        "That doesn't look like a valid email address. Please check it and try again.",
      );
    });

    it('should clear checkEmailError when email is modified', async () => {
      await createComponent();
      component.email.set('bad-email');
      await component.checkEmail();
      expect(component.checkEmailError()).toBeTruthy();

      component.onEmailChange('new@example.com');
      expect(component.checkEmailError()).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  //  Remembering: only ever after a sign-in that actually worked
  // ---------------------------------------------------------------------------
  describe('remembering a sign-in', () => {
    it('should remember nothing from merely looking an email up', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: true, hasAuthAccount: true, hasPasswordProvider: true }),
      );
      await createComponent();
      component.email.set('typo@example.com');
      await component.checkEmail();

      // The old code cached here, which pinned a typo'd address forever.
      expect(readRemembered()).toBeNull();
    });

    it('should remember nothing when the password is rejected', async () => {
      vi.spyOn(mockService, 'loginWithEmail').mockResolvedValue({
        success: false,
        errorCode: AuthErrorCodes.INVALID_LOGIN_CREDENTIALS,
      });
      await createComponent();
      component.email.set('jane@example.com');
      component.password.set('wrong');
      await component.loginWithEmail();

      expect(readRemembered()).toBeNull();
      expect(component.highlightPasswordReset()).toBe(true);
    });

    it('should remember a successful password sign-in', async () => {
      await createComponent();
      component.email.set('jane@example.com');
      component.password.set('correct-horse');
      await component.loginWithEmail();

      expect(readRemembered()).toEqual({
        email: 'jane@example.com',
        method: 'password',
        canUseGoogle: false,
      });
    });

    it('should remember a successful Google sign-in', async () => {
      await createComponent();
      component.email.set('jane@gmail.com');
      await component.loginWithGoogle();

      expect(readRemembered()).toEqual({
        email: 'jane@gmail.com',
        method: 'google',
        canUseGoogle: true,
      });
    });

    it('should remember a sign-in completed by email link', async () => {
      await createComponent();
      (mockService.completedEmailLinkSignIn as unknown as { set: (v: string) => void }).set('new@example.com');
      fixture.detectChanges();
      await fixture.whenStable();

      expect(readRemembered()).toEqual({ email: 'new@example.com', method: 'emailLink', canUseGoogle: false });
    });

    it('should resume a remembered email-link sign-in at the link step', async () => {
      remember({ email: 'jane@example.com', method: 'emailLink' });
      await createComponent();
      expect(component.step()).toBe(InlineAuthStep.EmailLink);
    });

    it('should carry a looked-up Google option into what it remembers', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: true, hasAuthAccount: true, hasPasswordProvider: true, hasGoogleProvider: true }),
      );
      await createComponent();
      component.email.set('both@example.com');
      await component.checkEmail();
      // Google is offered first, but this user picks their password.
      component.usePasswordInstead();
      component.password.set('correct-horse');
      await component.loginWithEmail();

      expect(readRemembered()).toEqual({
        email: 'both@example.com',
        method: 'password',
        canUseGoogle: true,
      });
    });

    it('should remember nothing when a cancelled Google popup leaves no session', async () => {
      vi.spyOn(mockService, 'loginWithGoogle').mockResolvedValue({
        success: false,
        errorCode: 'auth/cancelled-popup-request',
      });
      await createComponent();
      component.email.set('jane@gmail.com');
      await component.loginWithGoogle();

      expect(readRemembered()).toBeNull();
      // A cancelled popup is the user's own doing, not an error to report.
      expect(component.loginWithGoogleError()).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  //  Signing out
  // ---------------------------------------------------------------------------
  describe('logout', () => {
    it('should leave no trace of who was signed in', async () => {
      remember({ email: 'jane@example.com', method: 'password' });
      await createComponent();
      expect(component.email()).toBe('jane@example.com');

      await component.logout();

      expect(readRemembered()).toBeNull();
      expect(component.email()).toBe('');
      expect(component.step()).toBe(InlineAuthStep.Email);
      expect(component.remembered()).toBeNull();
    });

    it('should start the next visit clean after a logout', async () => {
      remember({ method: 'password' });
      await createComponent();
      await component.logout();

      // A second visit in the same browser, e.g. the next person to use it.
      await createComponent();
      expect(component.step()).toBe(InlineAuthStep.Email);
      expect(component.email()).toBe('');
    });
  });

  // ---------------------------------------------------------------------------
  //  Correcting the email
  // ---------------------------------------------------------------------------
  describe('changing the email', () => {
    it('should keep the address for editing but drop everything derived from it', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: true, hasAuthAccount: true, hasPasswordProvider: true }),
      );
      await createComponent();
      component.email.set('jane@example.com');
      await component.checkEmail();
      component.password.set('half-typed');

      component.goBackToEmail();

      expect(component.step()).toBe(InlineAuthStep.Email);
      // Kept so a typo can be fixed rather than retyped.
      expect(component.email()).toBe('jane@example.com');
      expect(component.password()).toBe('');
      expect(component.emailStatus()).toBeNull();
      expect(readRemembered()).toBeNull();
    });

    it.each([
      ['password login', { hasAuthAccount: true, hasPasswordProvider: true }],
      ['Google sign-in', { hasAuthAccount: true, hasGoogleProvider: true }],
      ['account creation', { hasMemberRecord: true, hasAuthAccount: false }],
    ])('should render the email as a control on the %s step', async (_label, result) => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(status(result));
      await createComponent();
      component.email.set('jane@example.com');
      await component.checkEmail();
      fixture.detectChanges();

      const chip = html().querySelector<HTMLButtonElement>('#change-email-btn');
      expect(chip).toBeTruthy();
      expect(chip!.textContent).toContain('jane@example.com');
    });

    it('should return to email entry when the address is clicked', async () => {
      remember({ email: 'jane@example.com', method: 'password' });
      await createComponent();
      fixture.detectChanges();

      html().querySelector<HTMLButtonElement>('#change-email-btn')!.click();
      fixture.detectChanges();

      expect(component.step()).toBe(InlineAuthStep.Email);
      expect(html().querySelector('#email-input')).toBeTruthy();
    });

    it('should let a fresh lookup override what was remembered', async () => {
      remember({ email: 'old@example.com', method: 'google', canUseGoogle: true });
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: true, hasAuthAccount: true, hasPasswordProvider: true }),
      );
      await createComponent();

      component.goBackToEmail();
      component.email.set('new@example.com');
      await component.checkEmail();

      expect(component.remembered()).toBeNull();
      expect(component.step()).toBe(InlineAuthStep.PasswordLogin);
      expect(component.canUseGoogle()).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  //  Offering the alternative provider
  // ---------------------------------------------------------------------------
  describe('switching provider', () => {
    it('should offer Google only when it is actually available', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasAuthAccount: true, hasPasswordProvider: true, hasMemberRecord: true }),
      );
      await createComponent();
      component.email.set('jane@example.com');
      await component.checkEmail();
      fixture.detectChanges();

      expect(component.canUseGoogle()).toBe(false);
      expect(html().querySelector('#use-google-btn')).toBeNull();
    });

    it('should present the alternative as a button, not a hidden menu', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasAuthAccount: true, hasGoogleProvider: true, hasMemberRecord: true }),
      );
      await createComponent();
      component.email.set('jane@example.com');
      await component.checkEmail();
      fixture.detectChanges();

      // Both routes are visible without opening anything.
      expect(html().querySelector('#google-signin-btn')).toBeTruthy();
      expect(html().querySelector('#use-password-btn')).toBeTruthy();
      expect(html().querySelector('.more-options-btn')).toBeNull();
    });

    it('should explain that a found membership is being connected, not created', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: true, hasAuthAccount: false, isGoogleManaged: true }),
      );
      await createComponent();
      component.email.set('jane@gmail.com');
      await component.checkEmail();
      fixture.detectChanges();

      // The reported confusion: "Sign up with Google" for someone who is
      // already a member read as starting a second, separate account.
      const notice = html().querySelector('#membership-found-notice');
      expect(notice).toBeTruthy();
      expect(notice!.textContent).toContain('We found your ILC membership record');
      expect(notice!.textContent).toContain("doesn't create a new membership");
      expect(html().querySelector('#google-signin-btn')!.textContent!.trim()).toBe(
        'Continue with Google',
      );
      // There's no password to "use" yet; the alternative is an email link.
      expect(html().querySelector('#use-password-btn')!.textContent!.trim()).toBe(
        'Use email instead',
      );
    });

    it('should word both buttons as signing up when there is no account or membership', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: false, hasAuthAccount: false, isGoogleManaged: true }),
      );
      await createComponent();
      component.email.set('new@gmail.com');
      await component.checkEmail();
      fixture.detectChanges();

      expect(html().querySelector('#membership-found-notice')).toBeNull();
      expect(html().textContent).toContain("There's no account for this email yet");
      expect(html().querySelector('#google-signin-btn')!.textContent!.trim()).toBe(
        'Sign up with Google',
      );
      expect(html().querySelector('#use-password-btn')!.textContent!.trim()).toBe(
        'Use email instead',
      );
    });

    it('should show the membership explainer on the email-link step too', async () => {
      // Non-Google emails land on the email-link step directly, never seeing
      // the Google step's explainer.
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: true, hasAuthAccount: false, isGoogleManaged: false }),
      );
      await createComponent();
      component.email.set('jane@example.com');
      await component.checkEmail();
      fixture.detectChanges();

      expect(component.step()).toBe(InlineAuthStep.EmailLink);
      expect(html().querySelector('#membership-found-notice')).toBeTruthy();
      expect(html().querySelector('#send-link-btn')).toBeTruthy();
      // No password field before the email is proven.
      expect(html().querySelector('#new-password-input')).toBeNull();
    });

    it('should offer a sign-in link, not a password, to someone with no account', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: false, hasAuthAccount: false, isGoogleManaged: false }),
      );
      await createComponent();
      component.email.set('new@example.com');
      await component.checkEmail();
      fixture.detectChanges();

      expect(component.step()).toBe(InlineAuthStep.EmailLink);
      expect(html().querySelector('#membership-found-notice')).toBeNull();
      expect(html().textContent).toContain('link to create your account');
      expect(html().querySelector('input[type="password"]')).toBeNull();
    });

    it('should send the sign-in link and wait for the click', async () => {
      const send = vi.spyOn(mockService, 'sendSignInLink');
      await createComponent();
      component.email.set('New@Example.com');
      component.step.set(InlineAuthStep.EmailLink);
      await component.sendSignInLink();
      fixture.detectChanges();

      expect(send).toHaveBeenCalledWith('new@example.com');
      expect(component.step()).toBe(InlineAuthStep.LinkSent);
      expect(html().querySelector('#link-sent-notice')!.textContent).toContain('New@Example.com');
    });

    it('should explain a failure to send the link', async () => {
      vi.spyOn(mockService, 'sendSignInLink').mockResolvedValue({ success: false, errorCode: 'auth/too-many-requests' });
      await createComponent();
      component.email.set('new@example.com');
      component.step.set(InlineAuthStep.EmailLink);
      await component.sendSignInLink();

      expect(component.step()).toBe(InlineAuthStep.EmailLink);
      expect(component.emailLinkError()).toContain('Too many sign-in emails');
    });

    it('should word both buttons as signing in for an existing account', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: true, hasAuthAccount: true, hasGoogleProvider: true }),
      );
      await createComponent();
      component.email.set('jane@gmail.com');
      await component.checkEmail();
      fixture.detectChanges();

      expect(html().querySelector('#google-signin-btn')!.textContent!.trim()).toBe(
        'Sign in with Google',
      );
      expect(html().querySelector('#use-password-btn')!.textContent!.trim()).toBe(
        'Use a password',
      );
      expect(html().querySelector('#membership-found-notice')).toBeNull();
    });

    it('should let a both-providers account fall back to its password', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({
          hasAuthAccount: true,
          hasPasswordProvider: true,
          hasGoogleProvider: true,
          hasMemberRecord: true,
        }),
      );
      await createComponent();
      component.email.set('jane@example.com');
      await component.checkEmail();
      fixture.detectChanges();

      expect(component.step()).toBe(InlineAuthStep.GoogleSignin);
      expect(component.canUseGoogle()).toBe(true);

      html().querySelector<HTMLButtonElement>('#use-password-btn')!.click();
      fixture.detectChanges();

      expect(component.step()).toBe(InlineAuthStep.PasswordLogin);
      expect(html().querySelector('#password-input')).toBeTruthy();

      // And back again, so neither choice is a trap.
      html().querySelector<HTMLButtonElement>('#use-google-btn')!.click();
      fixture.detectChanges();
      expect(component.step()).toBe(InlineAuthStep.GoogleSignin);
    });

    it('should remember whether Google was available across visits', async () => {
      remember({ method: 'password', canUseGoogle: true });
      await createComponent();
      expect(component.canUseGoogle()).toBe(true);

      localStorage.clear();
      remember({ method: 'password', canUseGoogle: false });
      await createComponent();
      expect(component.canUseGoogle()).toBe(false);
    });

    it('should send someone with no account to create one rather than sign in', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: true, hasAuthAccount: false, isGoogleManaged: true }),
      );
      await createComponent();
      component.email.set('jane@gmail.com');
      await component.checkEmail();
      expect(component.step()).toBe(InlineAuthStep.GoogleSignin);

      component.usePasswordInstead();
      expect(component.step()).toBe(InlineAuthStep.EmailLink);
    });

    it('should send someone with an account to the password step', async () => {
      remember({ method: 'google', canUseGoogle: true });
      await createComponent();
      component.usePasswordInstead();
      expect(component.step()).toBe(InlineAuthStep.PasswordLogin);
    });

    it('should route a verified email-link-only account to the email link step, not password login', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({
          hasMemberRecord: true,
          hasAuthAccount: true,
          hasPasswordProvider: false,
          hasGoogleProvider: false,
          isGoogleManaged: false,
          emailVerified: true,
        }),
      );
      await createComponent();
      component.email.set('linkonly@example.com');
      await component.checkEmail();
      fixture.detectChanges();

      expect(component.step()).toBe(InlineAuthStep.EmailLink);
      expect(html().querySelector('#send-link-btn')).toBeTruthy();
      expect(html().querySelector('#password-input')).toBeNull();
    });

    it('should route a Google-only account without a password to the email link when skipping Google', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({
          hasMemberRecord: true,
          hasAuthAccount: true,
          hasPasswordProvider: false,
          hasGoogleProvider: true,
          isGoogleManaged: true,
          emailVerified: true,
        }),
      );
      await createComponent();
      component.email.set('googleonly@gmail.com');
      await component.checkEmail();
      fixture.detectChanges();

      expect(component.step()).toBe(InlineAuthStep.GoogleSignin);
      expect(html().querySelector('#use-password-btn')!.textContent!.trim()).toBe(
        'Use email instead',
      );

      html().querySelector<HTMLButtonElement>('#use-password-btn')!.click();
      fixture.detectChanges();

      expect(component.step()).toBe(InlineAuthStep.EmailLink);
    });
  });

  // ---------------------------------------------------------------------------
  //  Progress wording while a request is in flight
  // ---------------------------------------------------------------------------
  describe('progress message', () => {
    /**
     * Holds an auth call open so the in-flight UI can be inspected, and hands
     * back the release function to finish it.
     */
    function suspend(method: 'loginWithGoogle' | 'loginWithEmail') {
      let release!: (result: AuthOperationResult) => void;
      const pending = new Promise<AuthOperationResult>((resolve) => {
        release = resolve;
      });
      vi.spyOn(mockService, method).mockReturnValue(pending);
      return {
        finish: async (inFlight: Promise<void>) => {
          release({ success: false, errorCode: 'auth/cancelled-popup-request' });
          await inFlight;
        },
      };
    }

    async function messageDuring(
      method: 'loginWithGoogle' | 'loginWithEmail',
      start: () => Promise<void>,
    ) {
      const held = suspend(method);
      const inFlight = start();
      fixture.detectChanges();
      const text = html().textContent ?? '';
      await held.finish(inFlight);
      return text;
    }

    it('should say it is signing in for a password login', async () => {
      await createComponent();
      component.email.set('jane@example.com');
      component.password.set('correct-horse');

      const text = await messageDuring('loginWithEmail', () => component.loginWithEmail());
      expect(text).toContain('Signing in…');
    });

    it('should keep the typed password on screen while signing in', async () => {
      // The spinner replaces the messages and buttons of the step, not the
      // step itself: a page that blinks out mid-sign-in loses the user's place
      // and, when it comes back, whatever the attempt had to say.
      remember({ email: 'jane@example.com', method: 'password' });
      await createComponent();
      component.password.set('correct-horse');
      fixture.detectChanges();
      await fixture.whenStable();

      const held = suspend('loginWithEmail');
      const inFlight = component.loginWithEmail();
      fixture.detectChanges();
      // NgModel applies a disabled binding in a microtask.
      await Promise.resolve();

      const field = html().querySelector<HTMLInputElement>('#password-input');
      expect(field).not.toBeNull();
      expect(field!.value).toBe('correct-horse');
      expect(field!.disabled).toBe(true);
      // ...while the action it replaced is gone for the duration.
      expect(html().querySelector('#login-btn')).toBeNull();

      await held.finish(inFlight);
    });

    it('should name Google while its popup is open', async () => {
      remember({ email: 'jane@gmail.com', method: 'google', canUseGoogle: true });
      await createComponent();

      const text = await messageDuring('loginWithGoogle', () => component.loginWithGoogle());
      expect(text).toContain('Signing in with Google…');
    });

    it('should say it is creating an account for a Google sign-up', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: false, hasAuthAccount: false, isGoogleManaged: true }),
      );
      await createComponent();
      component.email.set('brand-new@gmail.com');
      await component.checkEmail();

      const text = await messageDuring('loginWithGoogle', () => component.loginWithGoogle());
      // No account exists yet, so this is a sign-up however Google frames it.
      expect(text).toContain('Creating your account with Google…');
    });

    it('should say it is connecting a found membership rather than creating', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: true, hasAuthAccount: false, isGoogleManaged: true }),
      );
      await createComponent();
      component.email.set('member@gmail.com');
      await component.checkEmail();

      const google = await messageDuring('loginWithGoogle', () => component.loginWithGoogle());
      expect(google).toContain('Connecting Google to your membership…');
      expect(google).not.toContain('Creating');
    });

    it('should fall back to signing in while a session is restored on load', async () => {
      await createComponent();
      (mockService.loginStatus as unknown as { set: (v: LoginStatus) => void }).set(
        LoginStatus.LoggingIn,
      );
      fixture.detectChanges();
      // Nothing the component started; the service is resuming a session.
      expect(html().textContent).toContain('Signing in…');
    });
  });

  // ---------------------------------------------------------------------------
  //  Errors surfaced to the user
  // ---------------------------------------------------------------------------
  describe('error handling', () => {
    it('should explain a rejected password and point at the reset link', async () => {
      vi.spyOn(mockService, 'loginWithEmail').mockResolvedValue({
        success: false,
        errorCode: AuthErrorCodes.INVALID_LOGIN_CREDENTIALS,
      });
      await createComponent();
      component.email.set('jane@example.com');
      component.password.set('nope');
      await component.loginWithEmail();

      // The raw code says nothing to a member; the message must.
      expect(component.loginError()).toContain("don't match an account");
      expect(component.loginError()).not.toContain('auth/');
      expect(component.highlightPasswordReset()).toBe(true);
    });

    it('should send a rate-limited user to the reset link too', async () => {
      vi.spyOn(mockService, 'loginWithEmail').mockResolvedValue({
        success: false,
        errorCode: 'auth/too-many-requests',
      });
      await createComponent();
      component.email.set('jane@example.com');
      component.password.set('nope');
      await component.loginWithEmail();

      expect(component.loginError()).toContain('Too many sign-in attempts');
      expect(component.highlightPasswordReset()).toBe(true);
    });

    it('should offer the reset link even before a failed attempt', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasAuthAccount: true, hasPasswordProvider: true }),
      );
      await createComponent();
      component.email.set('jane@example.com');
      await component.checkEmail();
      fixture.detectChanges();

      expect(component.step()).toBe(InlineAuthStep.PasswordLogin);
      expect(html().querySelector('#reset-password-btn')).not.toBeNull();
      expect(component.highlightPasswordReset()).toBe(false);
    });

    it('should explain failures a reset cannot fix, without offering one', async () => {
      vi.spyOn(mockService, 'loginWithEmail').mockResolvedValue({
        success: false,
        errorCode: 'auth/network-request-failed',
      });
      await createComponent();
      component.email.set('jane@example.com');
      component.password.set('whatever');
      await component.loginWithEmail();

      expect(component.loginError()).toContain('could not reach the server');
      expect(component.highlightPasswordReset()).toBe(false);
    });

    it('should send a password that cannot be used yet to the email link and forget stale remembered password', async () => {
      remember({ email: 'jane@example.com', method: 'password' });
      vi.spyOn(mockService, 'loginWithEmail').mockResolvedValue({
        success: false,
        errorCode: 'auth/internal-error',
        blockReason: AuthBlockReason.PasswordNotTrusted,
      });
      await createComponent();
      component.email.set('jane@example.com');
      component.password.set('abcdef');
      await component.loginWithEmail();

      expect(readRemembered()).toBeNull();
      expect(component.loginError()).toContain('confirm its email address');
      expect(component.highlightPasswordReset()).toBe(false);
      expect(component.highlightEmailLink()).toBe(true);
      component.useEmailLinkInstead();
      expect(component.step()).toBe(InlineAuthStep.EmailLink);
    });

    it('should send a sign-in link and advance to LinkSent when resetting a forgotten password', async () => {
      const sendLink = vi.spyOn(mockService, 'sendSignInLink');
      await createComponent();
      component.email.set('Jane@Example.com');
      component.step.set(InlineAuthStep.PasswordLogin);
      await component.resetPassword();
      fixture.detectChanges();

      expect(sendLink).toHaveBeenCalledWith('jane@example.com', {
        intent: EmailLinkIntent.ResetPassword,
      });
      expect(component.step()).toBe(InlineAuthStep.LinkSent);
      expect(component.linkSentTo()).toBe('Jane@Example.com');
      expect(html().querySelector('#link-sent-notice')!.textContent).toContain('Jane@Example.com');
    });

    it('should ask for an email before sending a reset sign-in link', async () => {
      const sendLink = vi.spyOn(mockService, 'sendSignInLink');
      await createComponent();
      component.email.set('');
      await component.resetPassword();

      expect(sendLink).not.toHaveBeenCalled();
      expect(component.resetPasswordError()).toContain('Please enter your email');
    });

    it('should surface an error when sending a reset sign-in link fails', async () => {
      vi.spyOn(mockService, 'sendSignInLink').mockResolvedValue({
        success: false,
        errorCode: 'auth/too-many-requests',
      });
      await createComponent();
      component.email.set('jane@example.com');
      component.step.set(InlineAuthStep.PasswordLogin);
      await component.resetPassword();

      expect(component.step()).toBe(InlineAuthStep.PasswordLogin);
      expect(component.resetPasswordError()).toContain('Too many sign-in emails');
    });
  });

  // ---------------------------------------------------------------------------
  //  No-member dead end (login page only)
  // ---------------------------------------------------------------------------
  describe('no member record', () => {
    beforeEach(() => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(status({}));
    });

    it('should route to becoming a member', async () => {
      await createComponent(true);
      component.email.set('stranger@example.com');
      await component.checkEmail();
      fixture.detectChanges();

      html().querySelector<HTMLButtonElement>('#become-member-btn')!.click();
      expect(navigateToParts).toHaveBeenCalledWith(['become-a-member']);
    });

    it('should put the "already a member?" note after the actions', async () => {
      await createComponent(true);
      component.email.set('stranger@example.com');
      await component.checkEmail();
      fixture.detectChanges();

      const actions = html().querySelector('.step-actions')!;
      const note = html().querySelector('.step-footnote')!;
      expect(note.textContent).toContain('If you think you already have an account');
      expect(note.textContent).toContain('picture of your passbook');
      // The note is a fallback, not the lead-in to the buttons.
      expect(actions.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('should allow an account without a membership', async () => {
      await createComponent(true);
      component.email.set('stranger@example.com');
      await component.checkEmail();
      fixture.detectChanges();

      html().querySelector<HTMLButtonElement>('#create-guest-account-btn')!.click();
      fixture.detectChanges();

      expect(component.step()).toBe(InlineAuthStep.GuestCreateAccount);
      expect(html().querySelector('#send-link-btn')).toBeTruthy();
      expect(html().querySelector('input[type="password"]')).toBeNull();
    });

  });

  // ---------------------------------------------------------------------------
  //  Signed-in and verification states
  // ---------------------------------------------------------------------------
  describe('session states', () => {
    it('should show the signed-in badge instead of the form', async () => {
      (mockService.user as unknown as { set: (v: unknown) => void }).set({
        firebaseUser: { email: 'jane@example.com' } as never,
        member: { emails: ['jane@example.com'], memberId: 'ILC-1' },
      });
      await createComponent();
      fixture.detectChanges();

      expect(html().querySelector('.logged-in-box')).toBeTruthy();
      expect(html().querySelector('#email-input')).toBeNull();
      expect(html().textContent).toContain('ILC-1');
    });

    it('should offer a sign-in link when the address is unconfirmed', async () => {
      (mockService.loginStatus as unknown as { set: (v: LoginStatus) => void }).set(
        LoginStatus.NeedsEmailVerification,
      );
      (mockService.unverifiedUser as unknown as { set: (v: unknown) => void }).set({
        email: 'jane@example.com',
      });
      await createComponent();
      fixture.detectChanges();

      expect(html().querySelector('#send-link-unverified-btn')).toBeTruthy();
      expect(html().textContent).toContain('jane@example.com');
    });

    it('should send the unverified session a link and wait for the click', async () => {
      (mockService.loginStatus as unknown as { set: (v: LoginStatus) => void }).set(
        LoginStatus.NeedsEmailVerification,
      );
      (mockService.unverifiedUser as unknown as { set: (v: unknown) => void }).set({
        email: 'jane@example.com',
      });
      const send = vi.spyOn(mockService, 'sendSignInLinkForUnverifiedUser');
      await createComponent();
      await component.sendLinkForUnverifiedSession();

      expect(send).toHaveBeenCalled();
      expect(component.step()).toBe(InlineAuthStep.LinkSent);
      expect(component.linkSentTo()).toBe('jane@example.com');
    });

    it('should ask for the email to finish a link opened on another device', async () => {
      (mockService.pendingEmailLink as unknown as { set: (v: string) => void }).set('https://app/x?oobCode=1');
      const finish = vi.spyOn(mockService, 'finishEmailLinkSignIn');
      await createComponent();
      fixture.detectChanges();
      expect(html().querySelector('#link-email-input')).toBeTruthy();

      component.email.set('Jane@Example.com');
      await component.finishEmailLinkSignIn();
      expect(finish).toHaveBeenCalledWith('jane@example.com');
    });

    it('should offer an optional password right after a link sign-in', async () => {
      (mockService.user as unknown as { set: (v: unknown) => void }).set({
        firebaseUser: { email: 'jane@example.com' } as never,
        member: { emails: ['jane@example.com'], memberId: 'ILC-1' },
      });
      (mockService.offerPasswordSetup as unknown as { set: (v: boolean) => void }).set(true);
      const setPassword = vi.spyOn(mockService, 'setAccountPassword').mockImplementation(
        async () => {
          mockService.offerPasswordSetup.set(false);
          return { success: true };
        },
      );
      await createComponent();
      fixture.detectChanges();
      expect(html().querySelector('#password-setup')).toBeTruthy();

      const input = html().querySelector<HTMLInputElement>('#setup-password-input')!;
      input.value = 'owner-password';
      input.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      await fixture.whenStable();

      html().querySelector<HTMLButtonElement>('#save-password-btn')!.click();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(setPassword).toHaveBeenCalledWith('owner-password');
      expect(html().querySelector('#password-saved')).toBeTruthy();
      expect(readRemembered()?.method).toBe('password');
    });

    it('should let the user skip choosing a password', async () => {
      (mockService.user as unknown as { set: (v: unknown) => void }).set({
        firebaseUser: { email: 'jane@example.com' } as never,
        member: { emails: ['jane@example.com'], memberId: 'ILC-1' },
      });
      (mockService.offerPasswordSetup as unknown as { set: (v: boolean) => void }).set(true);
      await createComponent();
      fixture.detectChanges();

      html().querySelector<HTMLButtonElement>('#skip-password-btn')!.click();
      fixture.detectChanges();

      expect(mockService.offerPasswordSetup()).toBe(false);
    });

    it('should tell a found member verification leads to their existing membership', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: true, hasAuthAccount: false }),
      );
      await createComponent();
      component.email.set('jane@example.com');
      await component.checkEmail();
      (mockService.loginStatus as unknown as { set: (v: LoginStatus) => void }).set(
        LoginStatus.NeedsEmailVerification,
      );
      fixture.detectChanges();

      expect(html().textContent).toContain("you'll be signed in to your existing ILC");
    });
  });

  // ---------------------------------------------------------------------------
  //  Warning before sign-in about things that would otherwise surprise later
  // ---------------------------------------------------------------------------
  describe('early warnings', () => {
    it('should send an unverified account to the email link, not the password step', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: true, hasAuthAccount: true, hasPasswordProvider: true, emailVerified: false }),
      );
      await createComponent();
      component.email.set('jane@example.com');
      await component.checkEmail();
      fixture.detectChanges();

      // Its password can't be used until the email is proven.
      expect(component.step()).toBe(InlineAuthStep.EmailLink);
      expect(html().querySelector('#unverified-account-notice')).toBeTruthy();
    });

    it('should not warn for a verified account', async () => {
      vi.spyOn(mockService, 'checkEmailStatus').mockResolvedValue(
        status({ hasMemberRecord: true, hasAuthAccount: true, hasPasswordProvider: true, emailVerified: true }),
      );
      await createComponent();
      component.email.set('jane@example.com');
      await component.checkEmail();
      fixture.detectChanges();

      expect(html().querySelector('#unverified-account-notice')).toBeNull();
    });

    it('should forget a sign-in whose profile then failed to load', async () => {
      remember({ email: 'jane@example.com', method: 'password' });
      await createComponent();
      expect(readRemembered()).not.toBeNull();

      mockService.loginError.set('We could not find your profile linked to that email address.');
      fixture.detectChanges();
      await fixture.whenStable();

      expect(readRemembered()).toBeNull();
    });

    it('should not remember a sign-in when the profile load already failed', async () => {
      vi.spyOn(mockService, 'loginWithEmail').mockImplementation(async () => {
        // The profile fetch fails before the sign-in promise resumes.
        mockService.loginError.set('permission-denied');
        return { success: true, userCredential: {} as UserCredential };
      });
      await createComponent();
      component.email.set('jane@example.com');
      component.password.set('correct-horse');
      await component.loginWithEmail();

      expect(readRemembered()).toBeNull();
    });
  });

  describe('Google account linking on credential conflict', () => {
    it('should transition to password step and display linking notice when Google encounters password account', async () => {
      const mockCredential = { providerId: 'google.com' } as any;
      vi.spyOn(mockService, 'loginWithGoogle').mockResolvedValue({
        success: false,
        errorCode: 'auth/account-exists-with-different-credential',
        pendingCredential: mockCredential,
      });

      await createComponent();
      component.email.set('yen@iliqchuan.com');
      component.step.set(InlineAuthStep.GoogleSignin);
      fixture.detectChanges();

      await component.loginWithGoogle();
      fixture.detectChanges();

      expect(component.step()).toBe(InlineAuthStep.PasswordLogin);
      expect(component.pendingGoogleCredential()).toBe(mockCredential);
      expect(html().querySelector('.account-link-notice')).not.toBeNull();
      expect(html().querySelector('#login-btn')?.textContent).toContain('Sign In & Connect Google');
      expect(html().querySelector('#cancel-link-btn')).not.toBeNull();
    });

    it('should call loginWithEmailAndLink and remember google when password is submitted with pending credential', async () => {
      const mockCredential = { providerId: 'google.com' } as any;
      const linkSpy = vi.spyOn(mockService, 'loginWithEmailAndLink').mockResolvedValue({
        success: true,
        userCredential: {} as any,
      });

      await createComponent();
      component.email.set('yen@iliqchuan.com');
      component.password.set('secret123');
      component.pendingGoogleCredential.set(mockCredential);
      component.step.set(InlineAuthStep.PasswordLogin);
      fixture.detectChanges();

      await component.loginWithEmail();

      expect(linkSpy).toHaveBeenCalledWith('secret123', 'yen@iliqchuan.com', mockCredential);
      expect(component.pendingGoogleCredential()).toBeNull();
      expect(readRemembered()?.method).toBe('google');
    });

    it('should allow user to cancel linking and revert to standard password login', async () => {
      const mockCredential = { providerId: 'google.com' } as any;
      await createComponent();
      component.email.set('yen@iliqchuan.com');
      component.pendingGoogleCredential.set(mockCredential);
      component.step.set(InlineAuthStep.PasswordLogin);
      fixture.detectChanges();

      expect(html().querySelector('#cancel-link-btn')).not.toBeNull();

      component.cancelLinking();
      fixture.detectChanges();

      expect(component.pendingGoogleCredential()).toBeNull();
      expect(html().querySelector('.account-link-notice')).toBeNull();
      expect(html().querySelector('#login-btn')?.textContent).toContain('Sign In');
    });
  });

  // ---------------------------------------------------------------------------
  //  Cancelling a pending Google popup (e.g. when COOP blocks window.closed)
  // ---------------------------------------------------------------------------
  describe('cancelling an in-flight Google popup', () => {
    it('should render a Cancel button while Google popup is open, and restore buttons when clicked', async () => {
      let resolvePopup!: (result: AuthOperationResult) => void;
      vi.spyOn(mockService, 'loginWithGoogle').mockImplementation(() => {
        mockService.loginStatus.set(LoginStatus.LoggingIn);
        return new Promise<AuthOperationResult>((resolve) => {
          resolvePopup = resolve;
        });
      });

      remember({ email: 'jane@gmail.com', method: 'google', canUseGoogle: true });
      await createComponent();

      const inFlight = component.loginWithGoogle();
      fixture.detectChanges();

      const cancelBtn = html().querySelector<HTMLButtonElement>('#cancel-google-signin-btn');
      expect(cancelBtn).not.toBeNull();
      expect(html().querySelector('#google-signin-btn')).toBeNull();

      cancelBtn!.click();
      fixture.detectChanges();

      // Buttons reappear immediately without waiting for the stuck popup promise.
      expect(component.busy()).toBe(false);
      expect(mockService.loginStatus()).toBe(LoginStatus.SignedOut);
      expect(html().querySelector('#google-signin-btn')).not.toBeNull();
      expect(html().querySelector('#use-password-btn')).not.toBeNull();
      expect(html().querySelector('#cancel-google-signin-btn')).toBeNull();

      // If the abandoned popup later times out with popup-closed-by-user, no stale error is shown.
      resolvePopup({ success: false, errorCode: 'auth/popup-closed-by-user' });
      await inFlight;
      fixture.detectChanges();

      expect(component.loginWithGoogleError()).toBeNull();
    });

    it('should not render the Google Cancel button during password sign-in or session restore', async () => {
      let resolveEmail!: (result: AuthOperationResult) => void;
      vi.spyOn(mockService, 'loginWithEmail').mockReturnValue(
        new Promise<AuthOperationResult>((resolve) => {
          resolveEmail = resolve;
        }),
      );

      remember({ email: 'jane@example.com', method: 'password' });
      await createComponent();
      component.password.set('correct-horse');

      const inFlight = component.loginWithEmail();
      fixture.detectChanges();
      expect(component.busy()).toBe(true);
      expect(html().querySelector('#cancel-google-signin-btn')).toBeNull();

      resolveEmail({ success: false, errorCode: 'auth/cancelled-popup-request' });
      await inFlight;

      // Session restore on load
      mockService.loginStatus.set(LoginStatus.LoggingIn);
      fixture.detectChanges();
      expect(component.busy()).toBe(true);
      expect(html().querySelector('#cancel-google-signin-btn')).toBeNull();
    });

    it('should keep the retry spinner active when the first cancelled popup promise settles late', async () => {
      const resolvers: Array<(result: AuthOperationResult) => void> = [];
      vi.spyOn(mockService, 'loginWithGoogle').mockImplementation(() => {
        mockService.loginStatus.set(LoginStatus.LoggingIn);
        return new Promise<AuthOperationResult>((resolve) => {
          resolvers.push(resolve);
        });
      });

      remember({ email: 'jane@gmail.com', method: 'google', canUseGoogle: true });
      await createComponent();

      const firstAttempt = component.loginWithGoogle();
      fixture.detectChanges();

      component.cancelGoogleLogin();
      fixture.detectChanges();
      expect(component.busy()).toBe(false);

      // User retries Google sign-in; Firebase aborts the first popup asynchronously.
      const secondAttempt = component.loginWithGoogle();
      fixture.detectChanges();
      expect(component.busy()).toBe(true);

      resolvers[0]({ success: false, errorCode: 'auth/cancelled-popup-request' });
      await firstAttempt;
      fixture.detectChanges();

      // First attempt's finally block must not clear the second attempt's loading state.
      expect(component.busy()).toBe(true);
      expect(component.isGooglePopupPending()).toBe(true);

      resolvers[1]({ success: true, userCredential: {} as UserCredential });
      mockService.loginStatus.set(LoginStatus.SignedIn);
      await secondAttempt;
      fixture.detectChanges();

      expect(component.authLoading()).toBe(false);
      expect(readRemembered()?.method).toBe('google');
    });

    it('should cancel a pending Google popup when tapping the email chip to change email', async () => {
      let resolvePopup!: (result: AuthOperationResult) => void;
      vi.spyOn(mockService, 'loginWithGoogle').mockImplementation(() => {
        mockService.loginStatus.set(LoginStatus.LoggingIn);
        return new Promise<AuthOperationResult>((resolve) => {
          resolvePopup = resolve;
        });
      });

      remember({ email: 'jane@gmail.com', method: 'google', canUseGoogle: true });
      await createComponent();

      const inFlight = component.loginWithGoogle();
      fixture.detectChanges();
      expect(component.busy()).toBe(true);

      html().querySelector<HTMLButtonElement>('#change-email-btn')!.click();
      fixture.detectChanges();
      await Promise.resolve();

      expect(component.step()).toBe(InlineAuthStep.Email);
      expect(component.busy()).toBe(false);
      const emailInput = html().querySelector<HTMLInputElement>('#email-input');
      expect(emailInput).not.toBeNull();
      expect(emailInput!.disabled).toBe(false);

      resolvePopup({ success: false, errorCode: 'auth/popup-closed-by-user' });
      await inFlight;
    });
  });

  describe('Browser password manager integration', () => {
    it('wraps email entry in a form with autocomplete="username" and submit button', async () => {
      await createComponent();
      const form = html().querySelector('form.auth-step-form');
      const emailInput = form?.querySelector<HTMLInputElement>('#email-input');
      const continueBtn = form?.querySelector<HTMLButtonElement>('#continue-btn');

      expect(form).not.toBeNull();
      expect(emailInput?.getAttribute('autocomplete')).toBe('username');
      expect(emailInput?.getAttribute('name')).toBe('username');
      expect(continueBtn?.type).toBe('submit');
    });

    it('wraps password login in a form with a visually-hidden username input, current-password input, and submit button', async () => {
      remember({ email: 'member@example.com', method: 'password', canUseGoogle: false });
      await createComponent();

      const form = html().querySelector('form.auth-step-form');
      const usernameInput = form?.querySelector<HTMLInputElement>(
        'input[autocomplete="username"]',
      );
      const passwordInput = form?.querySelector<HTMLInputElement>('#password-input');
      const loginBtn = form?.querySelector<HTMLButtonElement>('#login-btn');
      const emailLinkBtn = form?.querySelector<HTMLButtonElement>('#use-email-link-btn');

      expect(form).not.toBeNull();
      expect(usernameInput).not.toBeNull();
      expect(usernameInput?.value).toBe('member@example.com');
      expect(usernameInput?.readOnly).toBe(true);
      expect(usernameInput?.classList.contains('visually-hidden')).toBe(true);
      expect(passwordInput?.getAttribute('autocomplete')).toBe('current-password');
      expect(passwordInput?.getAttribute('name')).toBe('password');
      expect(loginBtn?.type).toBe('submit');
      expect(emailLinkBtn?.type).toBe('button');
    });
  });
});
