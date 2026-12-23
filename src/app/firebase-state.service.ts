import { ApplicationRef, effect, inject, Injectable, OnDestroy, signal, WritableSignal } from '@angular/core';
import { FirebaseApp } from 'firebase/app';
import {
  Auth,
  getAuth,
  onAuthStateChanged,
  signInWithPopup,
  GoogleAuthProvider,
  signOut,
  signInWithEmailAndPassword,
  sendSignInLinkToEmail,
  isSignInWithEmailLink,
  signInWithEmailLink,
  setPersistence,
  browserLocalPersistence,
  User,
  UserCredential,
  AuthCredential,
  linkWithCredential,
  linkWithPopup,
  AuthErrorCodes,
} from 'firebase/auth';
import { environment } from '../environments/environment';
import { FIREBASE_APP } from './app.config';
import { AnalyticsService } from './analytics.service';
import { Functions, getFunctions, httpsCallable } from 'firebase/functions';
import {
  doc,
  Firestore,
  getFirestore,
  onSnapshot,
  Unsubscribe,
} from 'firebase/firestore';
import { firestoreDocToMember, initMember, Member, normalizeMemberLevels } from '../../functions/src/data-model/members';
import { CheckEmailStatusResult, FetchUserDetailsResult } from '../../functions/src/data-model/system';
import { IdbStorageService } from './idb-storage.service';
import { LOCAL_DRAFT_KEY_PREFIX } from './product-draft.service';
import { NetworkStateService } from './network-state.service';
import { RoutingService } from './routing.service';
import { AuthBlockReason } from '../../functions/src/data-model/auth';
import { authBlockReasonOf } from './inline-auth/auth-error-messages';
import {
  buildAuthCompleteActionUrl,
  clearPendingLoginRedirect,
  EMAIL_LINK_QUERY_PARAMS,
  EmailLinkIntent,
} from './inline-auth/auth-link-return';
import { forgetRememberedLogin, writeRememberedLogin } from './inline-auth/remembered-login';

export type AuthErrorCodeStr = (typeof AuthErrorCodes)[keyof typeof AuthErrorCodes];

export type AuthOperationResult =
  | {
    success: true;
    userCredential: UserCredential;
  }
  | {
    success: false;
    errorCode: AuthErrorCodeStr;
    pendingCredential?: AuthCredential;
    // Set when an auth blocking function refused the request (see
    // functions/src/auth-blocking.ts); errorCode is then auth/internal-error.
    blockReason?: AuthBlockReason;
  };

export type SimpleAuthResult =
  | { success: true }
  | { success: false; errorCode: AuthErrorCodeStr };

export type LogoutResult =
  | {
    success: true;
  }
  | {
    success: false;
    errorCode: AuthErrorCodeStr;
  };

export type FirebaseAuthError = Error & { code: AuthErrorCodeStr };

export enum LoginStatus {
  FirebaseLoadingStatus = 'FirebaseLoadingStatus',
  LoggingIn = 'LoggingIn',
  NeedsEmailVerification = 'NeedsEmailVerification',
  SignedIn = 'SignedIn',
  SignedOut = 'SignedOut',
}

// ----------------------------------------------------------------------------
export type UserDetails = {
  member: Member; // The currently selected profile
  memberProfiles: Member[]; // All profiles
  isAdmin: boolean;
  schoolsManaged: string[];
  firebaseUser: User;
};

export interface CachedUserDetails {
  uid: string;
  email: string;
  displayName: string | null;
  photoURL: string | null;
  isAdmin: boolean;
  schoolsManaged: string[];
  userMemberProfiles: Member[];
  selectedMemberDocId: string;
  cachedAt: string;
}

export const LAST_ACTIVE_USER_UID_KEY = 'ilc_last_active_user_uid';

// localStorage key for the address a sign-in link was sent to, so opening the
// link on the same device finishes sign-in without retyping it.
export const EMAIL_FOR_SIGN_IN_KEY = 'ilc-email-for-sign-in';

@Injectable({
  providedIn: 'root',
})
export class FirebaseStateService implements OnDestroy {
  public app = inject(FIREBASE_APP);
  public functions: Functions;
  private auth: Auth;
  private idb = inject(IdbStorageService);
  private networkState = inject(NetworkStateService);
  private analytics = inject(AnalyticsService);
  private routingService = inject(RoutingService, { optional: true });
  private appRef = inject(ApplicationRef, { optional: true });

  public loginStatus = signal<LoginStatus>(LoginStatus.FirebaseLoadingStatus);
  public loggedIn: WritableSignal<Promise<UserDetails>>;
  private loggedInResolverFn: (value: UserDetails) => void = () => { };
  public loginError = signal<string | null>(null);
  public user = signal<UserDetails | null>(null);
  public unverifiedUser = signal<User | null>(null);

  /**
   * The current URL, when it is an email sign-in link we can't finish yet
   * because we don't know which address it was sent to (it was opened on a
   * different device or browser). The sign-in form then asks for the email.
   */
  public pendingEmailLink = signal<string | null>(null);

  /** The address just signed in by email link, so the form can remember it. */
  public completedEmailLinkSignIn = signal<string | null>(null);

  /**
   * True right after an email-link sign-in: the user has just proven their
   * email, which is the moment to offer choosing a password.
   */
  public offerPasswordSetup = signal<boolean>(false);

  /**
   * True while an email sign-in link is actively being verified and its member
   * profile is being loaded. Prevents `onAuthStateChanged(null)` from briefly
   * overwriting `LoginStatus.LoggingIn` back to `SignedOut`.
   */
  public isCompletingEmailLink = signal<boolean>(false);

  /** Error code from the most recent email-link sign-in attempt, if it failed. */
  public emailLinkSignInError = signal<AuthErrorCodeStr | null>(null);

  /** Email address whose email-link sign-in failed (e.g. expired code), for one-tap retry. */
  public failedEmailLinkAddress = signal<string | null>(null);

  /**
   * True right after a password was saved (e.g. on `/auth/complete` during a
   * password reset), so the destination portal view can show a confirmation notice.
   */
  public passwordSavedNotice = signal<boolean>(false);

  /**
   * Indicates whether live Firebase Auth has completed initialization and settled.
   * True when a live verified User token is active (or in offline mode with a restored session).
   * Guarding authenticated Firestore queries with isAuthReady prevents transient
   * "FirebaseError: Missing or insufficient permissions" race conditions on startup.
   */
  public isAuthReady = signal<boolean>(false);

  /**
   * Indicates whether authentication/session synchronization is in progress.
   * Starts true on initial app load, stays true while verifying live auth or restoring profile,
   * and becomes false once auth state has settled.
   */
  public isAuthSyncing = signal<boolean>(true);

  private db: Firestore;
  private unsubscribeFromMember: Unsubscribe | null = null;
  private memberSnapshotErrored = false;
  private lastUserDetailsRefreshAt = 0;
  private unregisterOnline: (() => void) | null = null;
  private visibilityListener: (() => void) | null = null;
  private pageShowListener: ((event: PageTransitionEvent) => void) | null = null;
  private googleLoginAttemptId = 0;
  private isRestoredFromCache = false;

  constructor() {
    this.db = getFirestore(this.app);
    this.auth = getAuth(this.app);
    this.functions = getFunctions(this.app);

    // Keep GA4 user properties synchronized with the active member profile
    // (login, profile switch, real-time Firestore snapshot updates, and logout).
    effect(() => {
      const userDetails = this.user();
      if (userDetails) {
        this.analytics.setMemberUserProperties(userDetails.member);
      } else if (this.loginStatus() === LoginStatus.SignedOut) {
        this.analytics.setMemberUserProperties(null);
      }
    });

    // Note: without this, the user will be signed out when the app is reloaded,
    // and also, I've seen some strange issues where the user is logged out after 
    // 10-60 seconds.
    setPersistence(this.auth, browserLocalPersistence)
      .then(() => console.log('FirebaseStateService: Persistence set to browserLocalPersistence'))
      .catch((e) => console.error('FirebaseStateService: Failed to set persistence', e));

    this.loggedIn = signal(
      new Promise<UserDetails>((resolve, reject) => {
        this.loggedInResolverFn = resolve;
      }),
    );

    this.completeEmailLinkSignInIfPresent();

    // When coming back online, refresh user details in background
    this.unregisterOnline = this.networkState.registerOnlineHandler(async () => {
      const currentUser = this.auth.currentUser;
      if (currentUser && this.loginStatus() === LoginStatus.SignedIn) {
        console.log('FirebaseStateService: Online event, refreshing user details in background...');
        await this.fetchUserDetails(currentUser, { backgroundRefresh: true });
      }
    });

    if (typeof document !== 'undefined') {
      this.visibilityListener = () => {
        if (document.visibilityState === 'visible') {
          this.handleAppForegroundResume();
        }
      };
      document.addEventListener('visibilitychange', this.visibilityListener);
    }

    if (typeof window !== 'undefined') {
      this.pageShowListener = (event: PageTransitionEvent) => {
        if (event.persisted) {
          this.handleAppForegroundResume(true);
        }
      };
      window.addEventListener('pageshow', this.pageShowListener);
    }

    // Eagerly restore last active user from IndexedDB for instant offline readiness
    this.idb.get<string>(LAST_ACTIVE_USER_UID_KEY).then(async (lastUid) => {
      if (
        lastUid &&
        !this.user() &&
        !this.pendingEmailLink() &&
        !this.isCompletingEmailLink() &&
        this.loginStatus() === LoginStatus.FirebaseLoadingStatus
      ) {
        const cached = await this.idb.get<CachedUserDetails>(`cached_user_details_${lastUid}`);
        if (
          cached &&
          !this.user() &&
          !this.pendingEmailLink() &&
          !this.isCompletingEmailLink() &&
          this.loginStatus() === LoginStatus.FirebaseLoadingStatus
        ) {
          console.log('FirebaseStateService: Eagerly restoring cached profile from IndexedDB:', cached.email);
          const mockUser = {
            uid: cached.uid,
            email: cached.email,
            displayName: cached.displayName,
            photoURL: cached.photoURL,
            emailVerified: true,
          } as unknown as User;
          // Cached copies skip the converter, so normalise their levels here.
          const profiles = cached.userMemberProfiles.map(normalizeMemberLevels);
          const selected =
            profiles.find((p) => p.docId === cached.selectedMemberDocId) || profiles[0];
          const cachedDetails: UserDetails = {
            firebaseUser: mockUser,
            member: selected,
            memberProfiles: profiles,
            isAdmin: cached.isAdmin,
            schoolsManaged: cached.schoolsManaged,
          };
          this.isRestoredFromCache = true;
          this.user.set(cachedDetails);
          this.loggedInResolverFn(cachedDetails);
          this.loginStatus.set(LoginStatus.SignedIn);
          if (typeof navigator !== 'undefined' && !navigator.onLine) {
            this.networkState.markOffline();
            this.isAuthReady.set(true);
            this.isAuthSyncing.set(false);
          }
        }
      }
    });

    if (typeof this.auth.authStateReady === 'function') {
      this.auth.authStateReady().then(() => {
        if (!this.auth.currentUser && !this.user() && !this.isCompletingEmailLink()) {
          this.isAuthSyncing.set(false);
        }
      }).catch(() => {
        if (!this.isCompletingEmailLink()) {
          this.isAuthSyncing.set(false);
        }
      });
    }

    onAuthStateChanged(this.auth, async (user) => {
      if (this.unsubscribeFromMember) {
        this.unsubscribeFromMember();
        this.unsubscribeFromMember = null;
      }

      if (!user || !user.email) {
        // Keep LoggingIn intact while `signInWithEmailLink` is awaiting the network.
        if (this.isCompletingEmailLink()) {
          return;
        }

        // If offline and we already have a cached user session, preserve it!
        if (this.networkState.isOffline() && this.user()) {
          console.log('FirebaseStateService: onAuthStateChanged received null user while offline; preserving local session.');
          this.isAuthReady.set(true);
          this.isAuthSyncing.set(false);
          return;
        }

        // SignedOut
        console.log('FirebaseStateService: User is null or has no email, setting SignedOut state.');
        this.isRestoredFromCache = false;
        this.user.set(null);
        this.unverifiedUser.set(null);
        this.loginStatus.set(LoginStatus.SignedOut);
        this.isAuthReady.set(false);
        this.isAuthSyncing.set(false);
        this.loggedIn.set(
          new Promise<UserDetails>((resolve, reject) => {
            this.loggedInResolverFn = resolve;
          }),
        );
        return;
      }

      if (!user.emailVerified) {
        console.log('FirebaseStateService: User email is not verified');
        this.user.set(null);
        this.unverifiedUser.set(user);
        this.loginStatus.set(LoginStatus.NeedsEmailVerification);
        this.isCompletingEmailLink.set(false);
        this.isAuthReady.set(false);
        this.isAuthSyncing.set(false);
        return;
      }

      this.unverifiedUser.set(null);

      // If the user is already signed in with the same UID, do not trigger the full login flow again
      // during mid-session token refreshes. However, if `this.user()` was only eagerly restored from
      // IndexedDB on startup (`isRestoredFromCache`), attach the live listener immediately AND
      // refresh `getUserDetails` in the background so roles and memberProfiles never stay stale.
      const currentUserDetails = this.user();
      if (currentUserDetails && currentUserDetails.firebaseUser.uid === user.uid) {
        const needsServerRefresh = this.isRestoredFromCache;
        this.isRestoredFromCache = false;
        this.user.set({
          ...currentUserDetails,
          firebaseUser: user,
        });
        this.loginStatus.set(LoginStatus.SignedIn);
        this.isCompletingEmailLink.set(false);
        this.setupMemberSnapshotListener();
        this.isAuthReady.set(true);
        this.isAuthSyncing.set(false);
        if (needsServerRefresh) {
          void this.fetchUserDetails(user, { backgroundRefresh: true });
        }
        return;
      }

      await this.fetchUserDetails(user);
    });
  }

  private inFlightFetchUserDetails = new Map<string, Promise<void>>();

  public fetchUserDetails(
    user: User,
    options?: { backgroundRefresh?: boolean },
  ): Promise<void> {
    const existing = this.inFlightFetchUserDetails.get(user.uid);
    if (existing) {
      return existing;
    }
    const run = this.runFetchUserDetails(user, options).finally(() => {
      if (this.inFlightFetchUserDetails.get(user.uid) === run) {
        this.inFlightFetchUserDetails.delete(user.uid);
      }
    });
    this.inFlightFetchUserDetails.set(user.uid, run);
    return run;
  }

  private async runFetchUserDetails(
    user: User,
    options?: { backgroundRefresh?: boolean },
  ): Promise<void> {
    this.isRestoredFromCache = false;
    const previousSelectedDocId = this.user()?.member.docId;
    if (!options?.backgroundRefresh) {
      this.loginStatus.set(LoginStatus.LoggingIn);
    }
    try {
    let userDetailsResult: FetchUserDetailsResult;
    try {
      const getUserDetails = httpsCallable<void, FetchUserDetailsResult>(
        this.functions,
        'getUserDetails',
      );
      userDetailsResult = (await getUserDetails()).data;
    } catch (error: unknown) {
      console.error('Error in getUserDetails:', error);
      
      const errorCode = (error as any)?.code;
      if (errorCode === 'unauthenticated' || errorCode === 'permission-denied') {
        console.warn('Logging out because getUserDetails failed with auth/permission error:', error);
        this.loginStatus.set(LoginStatus.SignedOut);
        this.loginError.set((error as Error).message);
        this.isAuthReady.set(false);
        this.isAuthSyncing.set(false);
        this.logout();
        return;
      }

      // Transient or network error: attempt offline recovery from IndexedDB
      console.warn('Preserving session: getUserDetails failed with a transient/network error:', error);
      this.networkState.markOffline();

      const cached = await this.idb.get<CachedUserDetails>(`cached_user_details_${user.uid}`);
      if (cached && Array.isArray(cached.userMemberProfiles) && cached.userMemberProfiles.length > 0) {
        console.log('FirebaseStateService: Recovered user profile from local IndexedDB cache for offline mode.');
        // Cached copies skip the converter, so normalise their levels here.
        const profiles = cached.userMemberProfiles.map(normalizeMemberLevels);
        const selected =
          profiles.find((p) => p.docId === cached.selectedMemberDocId) || profiles[0];
        const userDetails: UserDetails = {
          firebaseUser: user,
          member: selected,
          memberProfiles: profiles,
          isAdmin: cached.isAdmin,
          schoolsManaged: cached.schoolsManaged,
        };
        this.user.set(userDetails);
        this.loggedInResolverFn(userDetails);
        this.loginStatus.set(LoginStatus.SignedIn);
        this.isAuthReady.set(true);
        this.isAuthSyncing.set(false);
        return;
      }

      this.loginStatus.set(LoginStatus.SignedOut);
      this.loginError.set((error as Error).message);
      this.isAuthReady.set(false);
      this.isAuthSyncing.set(false);
      return;
    }

    const profiles = userDetailsResult.userMemberProfiles.map((p) => {
      // TODO: Remove this hack when we fix the data model.
      const member = normalizeMemberLevels({ ...initMember(), ...p } as Member & { id?: string });
      if (member.id && !member.docId) {
        member.docId = member.id;
      }
      return member;
    });

    if (!profiles || profiles.length === 0) {
      console.warn('No profiles found for user', user.email);
      this.loginStatus.set(LoginStatus.SignedOut);
      this.loginError.set(`We could not find your profile linked to that email address. ` +
        `Might you have used a different email address previously? ` +
        `Please contact ${environment.adminEmail} if you continue to have problems.`);
      this.isAuthReady.set(false);
      this.isAuthSyncing.set(false);
      console.warn('Logging out because no member profiles were found.');
      this.logout();
      return;
    }

    const existingCached = await this.idb.get<CachedUserDetails>(`cached_user_details_${user.uid}`);
    const preferredDocId = previousSelectedDocId || existingCached?.selectedMemberDocId;
    const selectedMember =
      (preferredDocId ? profiles.find((p) => p.docId === preferredDocId) : undefined) ||
      profiles[0];

    const userDetails: UserDetails = {
      firebaseUser: user,
      member: selectedMember,
      memberProfiles: profiles,
      isAdmin: userDetailsResult.isAdmin,
      schoolsManaged: userDetailsResult.schoolsManaged,
    };
    this.user.set(userDetails);
    this.loggedInResolverFn(userDetails);
    this.loginStatus.set(LoginStatus.SignedIn);
    this.networkState.markOnline();
    this.isAuthReady.set(true);
    this.isAuthSyncing.set(false);

    // Cache user details to IndexedDB for offline resilience
    const cacheObj: CachedUserDetails = {
      uid: user.uid,
      email: user.email || '',
      displayName: user.displayName || null,
      photoURL: user.photoURL || null,
      isAdmin: userDetailsResult.isAdmin,
      schoolsManaged: userDetailsResult.schoolsManaged,
      userMemberProfiles: profiles,
      selectedMemberDocId: selectedMember.docId,
      cachedAt: new Date().toISOString(),
    };
    await this.idb.set(`cached_user_details_${user.uid}`, cacheObj);
    await this.idb.set(LAST_ACTIVE_USER_UID_KEY, user.uid);

    // From now on, listen to changes to the member document.
    this.lastUserDetailsRefreshAt = Date.now();
    this.setupMemberSnapshotListener();
    } finally {
      this.isCompletingEmailLink.set(false);
    }
  }

  public async selectProfile(memberDocId: string) {
    const currentUserDetails = this.user();
    if (!currentUserDetails) return;

    const newProfile = currentUserDetails.memberProfiles.find(
      (p) => p.docId === memberDocId,
    );
    if (newProfile) {
      this.user.set({
        ...currentUserDetails,
        member: newProfile,
        isAdmin: currentUserDetails.isAdmin,
      });
      const cached = await this.idb.get<CachedUserDetails>(
        `cached_user_details_${currentUserDetails.firebaseUser.uid}`,
      );
      if (cached) {
        cached.selectedMemberDocId = memberDocId;
        await this.idb.set(
          `cached_user_details_${currentUserDetails.firebaseUser.uid}`,
          cached,
        );
      }
      this.setupMemberSnapshotListener();
    }
  }

  public async updateCachedMemberProfile(updatedMember: Member): Promise<void> {
    const currentUserDetails = this.user();
    if (!currentUserDetails) return;

    const profileIdx = currentUserDetails.memberProfiles.findIndex(
      (p) => p.docId === updatedMember.docId,
    );
    if (profileIdx === -1 && currentUserDetails.member.docId !== updatedMember.docId) {
      return;
    }

    const updatedProfiles = [...currentUserDetails.memberProfiles];
    if (profileIdx >= 0) {
      updatedProfiles[profileIdx] = updatedMember;
    }

    const isCurrentActive = currentUserDetails.member.docId === updatedMember.docId;
    const newActiveMember = isCurrentActive ? updatedMember : currentUserDetails.member;

    const updatedDetails: UserDetails = {
      ...currentUserDetails,
      member: newActiveMember,
      memberProfiles: updatedProfiles,
      isAdmin: currentUserDetails.isAdmin,
    };
    this.user.set(updatedDetails);

    await this.persistMemberToCache(currentUserDetails.firebaseUser.uid, updatedMember);
  }

  private async persistMemberToCache(uid: string, updatedMember: Member): Promise<void> {
    if (!uid) return;
    try {
      const cached = await this.idb.get<CachedUserDetails>(`cached_user_details_${uid}`);
      if (cached) {
        const cachedIdx = cached.userMemberProfiles.findIndex(
          (p) => p.docId === updatedMember.docId,
        );
        if (cachedIdx >= 0) {
          cached.userMemberProfiles[cachedIdx] = updatedMember;
        }
        await this.idb.set(`cached_user_details_${uid}`, cached);
      }
    } catch (err) {
      console.warn('FirebaseStateService: Failed updating cached user profile:', err);
    }
  }

  ngOnDestroy(): void {
    this.unregisterOnline?.();
    this.unregisterOnline = null;
    if (this.visibilityListener && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }
    if (this.pageShowListener && typeof window !== 'undefined') {
      window.removeEventListener('pageshow', this.pageShowListener);
      this.pageShowListener = null;
    }
    if (this.unsubscribeFromMember) {
      this.unsubscribeFromMember();
      this.unsubscribeFromMember = null;
    }
  }

  private handleAppForegroundResume(force = false): void {
    const currentUser = this.auth.currentUser;
    if (!currentUser || this.loginStatus() !== LoginStatus.SignedIn) {
      return;
    }
    if (this.memberSnapshotErrored || !this.unsubscribeFromMember) {
      this.setupMemberSnapshotListener();
    }
    const staleThresholdMs = 5 * 60_000;
    if (
      force ||
      this.memberSnapshotErrored ||
      Date.now() - this.lastUserDetailsRefreshAt > staleThresholdMs
    ) {
      void this.fetchUserDetails(currentUser, { backgroundRefresh: true });
    }
  }

  private setupMemberSnapshotListener() {
    if (this.unsubscribeFromMember) {
      this.unsubscribeFromMember();
      this.unsubscribeFromMember = null;
    }
    this.memberSnapshotErrored = false;

    const currentUserDetails = this.user();
    if (!currentUserDetails || !currentUserDetails.member.docId) return;

    const docIds = Array.from(
      new Set(
        [
          currentUserDetails.member.docId,
          ...currentUserDetails.memberProfiles.map((p) => p.docId),
        ].filter((id) => Boolean(id)),
      ),
    );

    const unsubs = docIds.map((docId) => {
      const memberDocRef = doc(this.db, 'members', docId);
      return onSnapshot(
        memberDocRef,
        (docSnap) => {
          this.memberSnapshotErrored = false;
          if (!docSnap.exists()) {
            const activeDocId = this.user()?.member.docId;
            if (docId === activeDocId) {
              console.warn(
                `FirebaseStateService: Member doc snapshot says NOT EXISTS for ${docId}`,
              );
              const status = this.loginStatus();
              if (status === LoginStatus.SignedIn) {
                console.warn(
                  'FirebaseStateService: Signing out because doc no longer exists in SignedIn state.',
                );
                this.loginStatus.set(LoginStatus.SignedOut);
                this.logout();
              }
            }
            return;
          }
          const updatedDetails = this.user();
          if (updatedDetails) {
            const updatedMember = firestoreDocToMember(docSnap);
            const isActiveProfile = updatedDetails.member.docId === updatedMember.docId;
            this.user.set({
              ...updatedDetails,
              member: isActiveProfile ? updatedMember : updatedDetails.member,
              isAdmin: updatedDetails.isAdmin,
              memberProfiles: updatedDetails.memberProfiles.map((p) =>
                p.docId === updatedMember.docId ? updatedMember : p,
              ),
            });
            void this.persistMemberToCache(updatedDetails.firebaseUser.uid, updatedMember);
          }
        },
        (error) => {
          this.memberSnapshotErrored = true;
          console.error('Error in member snapshot listener:', error);
          // We DON'T sign out here yet, just log it.
          // If it's a permission error, it might be transient or a rule change.
          // The listener will automatically re-attach on foreground resume or reconnect.
        },
      );
    });

    this.unsubscribeFromMember = () => {
      for (const unsub of unsubs) {
        unsub();
      }
    };
  }

  public async loginWithGoogle(): Promise<AuthOperationResult> {
    const attemptId = ++this.googleLoginAttemptId;
    this.loginStatus.set(LoginStatus.LoggingIn);
    try {
      const userCredential = await signInWithPopup(
        this.auth,
        new GoogleAuthProvider(),
      );
      return { success: true, userCredential };
    } catch (exception: unknown) {
      const error = exception as FirebaseAuthError;
      if (
        attemptId !== this.googleLoginAttemptId ||
        error.code === 'auth/cancelled-popup-request'
      ) {
        return {
          success: false,
          errorCode: 'auth/cancelled-popup-request',
        };
      }
      console.error('Google login failed:', error);
      console.error(error);
      this.loginStatus.set(LoginStatus.SignedOut);
      let pendingCredential: AuthCredential | undefined;
      try {
        pendingCredential = (GoogleAuthProvider.credentialFromError(error as any) as AuthCredential) ?? undefined;
      } catch {
        // Ignore if error does not hold a credential
      }
      return {
        success: false,
        errorCode: error.code,
        pendingCredential,
      };
    }
  }

  // Resets the in-flight login status when the user abandons a pending Google
  // popup (e.g. after closing the popup while COOP blocks Firebase's
  // `window.closed` check) and invalidates the stale attempt so a delayed
  // rejection cannot clobber subsequent sign-in state.
  public cancelPendingLogin(): void {
    this.googleLoginAttemptId++;
    if (
      !this.auth.currentUser &&
      !this.user() &&
      this.loginStatus() === LoginStatus.LoggingIn
    ) {
      this.loginStatus.set(LoginStatus.SignedOut);
    }
  }

  public async loginWithEmailAndLink(
    pass: string,
    email: string,
    pendingCredential: AuthCredential,
  ): Promise<AuthOperationResult> {
    this.loginStatus.set(LoginStatus.LoggingIn);
    try {
      const userCredential = await signInWithEmailAndPassword(
        this.auth,
        email,
        pass,
      );
      try {
        await linkWithCredential(userCredential.user, pendingCredential);
        console.log('FirebaseStateService: Successfully linked Google credential to account.');
      } catch (linkErr: unknown) {
        console.warn('FirebaseStateService: Failed to link Google credential:', linkErr);
      }
      return { success: true, userCredential };
    } catch (exception: unknown) {
      const error = exception as FirebaseAuthError;
      console.error('Email login and link failed:', error);
      this.loginStatus.set(LoginStatus.SignedOut);
      return {
        success: false,
        errorCode: error.code,
        blockReason: authBlockReasonOf(error.message) ?? undefined,
      };
    }
  }

  public async linkGoogleAccount(): Promise<{ success: boolean; errorCode?: string }> {
    const currentUser = this.auth.currentUser;
    if (!currentUser) {
      return { success: false, errorCode: 'auth/no-current-user' };
    }
    try {
      await linkWithPopup(currentUser, new GoogleAuthProvider());
      await this.fetchUserDetails(currentUser);
      return { success: true };
    } catch (exception: unknown) {
      const error = exception as FirebaseAuthError;
      console.warn('FirebaseStateService: linkGoogleAccount failed:', error);
      return { success: false, errorCode: error.code };
    }
  }

  public async loginWithEmail(
    pass: string,
    email: string,
  ): Promise<AuthOperationResult> {
    this.loginStatus.set(LoginStatus.LoggingIn);
    try {
      const userCredential = await signInWithEmailAndPassword(
        this.auth,
        email,
        pass,
      );
      return { success: true, userCredential };
    } catch (exception: unknown) {
      const error = exception as FirebaseAuthError;
      console.error('Email login failed:', error);
      this.loginStatus.set(LoginStatus.SignedOut);
      return {
        success: false,
        errorCode: error.code,
        blockReason: authBlockReasonOf(error.message) ?? undefined,
      };
    }
  }

  /**
   * Email a sign-in link to `email`. Clicking it opens the minimal
   * `/auth/complete` landing screen, proves the address, signs the user in
   * (creating the account if needed), optionally collects a new password when
   * `intent === EmailLinkIntent.ResetPassword`, and redirects back to the
   * originating page.
   */
  public async sendSignInLink(
    email: string,
    options?: { intent?: EmailLinkIntent },
  ): Promise<SimpleAuthResult> {
    try {
      const actionUrl = buildAuthCompleteActionUrl(
        window.location.href,
        options?.intent ?? EmailLinkIntent.SignIn,
      );
      await sendSignInLinkToEmail(this.auth, email, {
        url: actionUrl,
        handleCodeInApp: true,
      });
      try {
        localStorage.setItem(EMAIL_FOR_SIGN_IN_KEY, email);
      } catch {
        // Best effort: without it the user just confirms their email on return.
      }
      return { success: true };
    } catch (exception: unknown) {
      const error = exception as FirebaseAuthError;
      console.error('sendSignInLink failed:', error.code);
      return { success: false, errorCode: error.code };
    }
  }

  /**
   * For a session whose email isn't verified (an account created under the
   * old password-first sign-up): email a sign-in link to its address and sign
   * the session out. The link is how the owner proves the address; the
   * unverified session itself can't be used for anything.
   */
  public async sendSignInLinkForUnverifiedUser(): Promise<SimpleAuthResult> {
    const email = this.unverifiedUser()?.email;
    if (!email) {
      return { success: false, errorCode: 'auth/invalid-email' as AuthErrorCodeStr };
    }
    const result = await this.sendSignInLink(email);
    if (result.success) {
      await signOut(this.auth);
    }
    return result;
  }

  // If this page was opened from an email sign-in link, finish signing in,
  // or ask for the email if we don't know which address the link was for.
  private completeEmailLinkSignInIfPresent(): void {
    if (typeof window === 'undefined') return;
    const href = window.location.href;
    if (!isSignInWithEmailLink(this.auth, href)) return;
    let email: string | null = null;
    try {
      email = localStorage.getItem(EMAIL_FOR_SIGN_IN_KEY);
    } catch {
      email = null;
    }
    this.pendingEmailLink.set(href);
    if (email) {
      void this.finishEmailLinkSignIn(email);
    }
  }

  /**
   * Finish signing in with the pending email link, for `email` (which must be
   * the address the link was sent to).
   */
  public async finishEmailLinkSignIn(email: string): Promise<SimpleAuthResult> {
    const link = this.pendingEmailLink();
    if (!link) {
      return { success: false, errorCode: 'auth/invalid-action-code' as AuthErrorCodeStr };
    }
    this.isCompletingEmailLink.set(true);
    this.emailLinkSignInError.set(null);
    this.loginStatus.set(LoginStatus.LoggingIn);
    try {
      await signInWithEmailLink(this.auth, email, link);
      try {
        localStorage.removeItem(EMAIL_FOR_SIGN_IN_KEY);
      } catch {
        // ignore
      }
      this.stripEmailLinkParams();
      this.pendingEmailLink.set(null);
      this.failedEmailLinkAddress.set(null);
      this.completedEmailLinkSignIn.set(email);
      this.offerPasswordSetup.set(true);
      writeRememberedLogin({ email, method: 'emailLink', canUseGoogle: false });
      return { success: true };
    } catch (exception: unknown) {
      const error = exception as FirebaseAuthError;
      console.error('finishEmailLinkSignIn failed:', error.code);
      this.isCompletingEmailLink.set(false);
      this.loginStatus.set(LoginStatus.SignedOut);
      this.emailLinkSignInError.set(error.code);
      if (error.code !== 'auth/invalid-email') {
        // The link itself is unusable (expired, already used); asking for the
        // email again won't help, the user needs a fresh link.
        this.failedEmailLinkAddress.set(email);
        this.stripEmailLinkParams();
        this.pendingEmailLink.set(null);
      }
      return { success: false, errorCode: error.code };
    }
  }

  private stripEmailLinkParams(): void {
    const url = new URL(window.location.href);
    for (const param of EMAIL_LINK_QUERY_PARAMS) {
      url.searchParams.delete(param);
    }
    window.history.replaceState(window.history.state, '', url.toString());
  }

  /**
   * Choose a password for the signed-in (verified) user. The server sets it
   * and marks it trusted (see functions/src/auth-blocking.ts); we then sign in
   * with it so this session carries on under the new credentials.
   */
  public async setAccountPassword(password: string): Promise<{ success: true } | { success: false; message: string }> {
    const email = this.auth.currentUser?.email;
    if (!email) {
      return { success: false, message: 'You need to be signed in to set a password.' };
    }
    try {
      await httpsCallable<{ password: string }, { success: true }>(this.functions, 'setAccountPassword')({ password });
      await signInWithEmailAndPassword(this.auth, email, password);
      this.offerPasswordSetup.set(false);
      return { success: true };
    } catch (error: unknown) {
      console.error('setAccountPassword failed:', error);
      const message = (error as { message?: string })?.message;
      return { success: false, message: message || 'Could not save your password. Please try again.' };
    }
  }

  public async logout(): Promise<LogoutResult> {
    try {
      this.inFlightFetchUserDetails.clear();
      if (this.unsubscribeFromMember) {
        this.unsubscribeFromMember();
        this.unsubscribeFromMember = null;
      }
      const currentUid = this.user()?.firebaseUser.uid;
      const lastUid = await this.idb.get<string>(LAST_ACTIVE_USER_UID_KEY);
      const uidsToPurge = new Set<string>(
        [currentUid, lastUid].filter((uid): uid is string => Boolean(uid)),
      );
      if (uidsToPurge.size > 0) {
        const allKeys = await this.idb.keys();
        const deletions: Promise<void>[] = [];
        for (const uid of uidsToPurge) {
          deletions.push(this.idb.delete(`cached_user_details_${uid}`));
          const draftPrefix = `${LOCAL_DRAFT_KEY_PREFIX}${uid}:`;
          for (const key of allKeys) {
            if (key.startsWith(draftPrefix)) {
              deletions.push(this.idb.delete(key));
            }
          }
        }
        await Promise.all(deletions);
      }
      await this.idb.delete(LAST_ACTIVE_USER_UID_KEY);
      this.isRestoredFromCache = false;
      this.user.set(null);
      this.offerPasswordSetup.set(false);
      this.isCompletingEmailLink.set(false);
      this.emailLinkSignInError.set(null);
      this.failedEmailLinkAddress.set(null);
      this.passwordSavedNotice.set(false);
      this.completedEmailLinkSignIn.set(null);
      forgetRememberedLogin();
      clearPendingLoginRedirect();
      this.loginStatus.set(LoginStatus.SignedOut);
      this.isAuthReady.set(false);
      this.isAuthSyncing.set(false);
      // Flush reactive effects synchronously so authenticated Firestore `onSnapshot`
      // listeners tear down before `signOut` clears the Firebase Auth token.
      this.appRef?.tick();
      this.routingService?.navigateTo('', { clearUrlParams: true });
      await signOut(this.auth);
      return { success: true };
    } catch (exception: unknown) {
      const error = exception as FirebaseAuthError;
      console.error('Logout failed:', error);
      console.error(error);
      console.error(error.name);
      console.error(error.message);
      return {
        success: false,
        errorCode: error.code,
      };
    }
  }

  // Pre-auth check: determines whether an email has a member record,
  // a Firebase Auth account, and whether it's Google-managed.
  public async checkEmailStatus(email: string): Promise<CheckEmailStatusResult> {
    const fn = httpsCallable<{ email: string }, CheckEmailStatusResult>(
      this.functions,
      'checkEmailStatus',
    );
    const result = await fn({ email });
    return result.data;
  }

  public isAdmin(): boolean {
    return this.user()?.isAdmin ?? false;
  }
}

export function createFirebaseStateServiceMock(): FirebaseStateService {
  const user = signal<UserDetails | null>(null);
  const loginStatus = signal(LoginStatus.SignedOut);
  return {
    isAdmin: () => false,
    user,
    unverifiedUser: signal(null),
    pendingEmailLink: signal(null),
    completedEmailLinkSignIn: signal(null),
    offerPasswordSetup: signal(false),
    isCompletingEmailLink: signal(false),
    emailLinkSignInError: signal(null),
    failedEmailLinkAddress: signal(null),
    passwordSavedNotice: signal(false),
    loginStatus,
    loggedIn: signal(Promise.resolve({} as UserDetails)),
    loginError: signal(null),
    isAuthReady: signal(true),
    isAuthSyncing: signal(false),
    loginWithGoogle: (): Promise<AuthOperationResult> =>
      Promise.resolve({
        success: true,
        userCredential: {} as UserCredential,
      }),
    cancelPendingLogin: (): void => {
      if (!user() && loginStatus() === LoginStatus.LoggingIn) {
        loginStatus.set(LoginStatus.SignedOut);
      }
    },
    loginWithEmailAndLink: (): Promise<AuthOperationResult> =>
      Promise.resolve({
        success: true,
        userCredential: {} as UserCredential,
      }),
    linkGoogleAccount: () => Promise.resolve({ success: true }),
    loginWithEmail: (): Promise<AuthOperationResult> =>
      Promise.resolve({
        success: true,
        userCredential: {} as UserCredential,
      }),
    sendSignInLink: (): Promise<SimpleAuthResult> => Promise.resolve({ success: true }),
    sendSignInLinkForUnverifiedUser: (): Promise<SimpleAuthResult> => Promise.resolve({ success: true }),
    finishEmailLinkSignIn: (): Promise<SimpleAuthResult> => Promise.resolve({ success: true }),
    setAccountPassword: () => Promise.resolve({ success: true as const }),
    logout: (): Promise<LogoutResult> => Promise.resolve({ success: true }),
    checkEmailStatus: (): Promise<CheckEmailStatusResult> =>
      Promise.resolve({ hasMemberRecord: false, hasAuthAccount: false, isGoogleManaged: false }),
  } as Partial<FirebaseStateService> as FirebaseStateService;
}
