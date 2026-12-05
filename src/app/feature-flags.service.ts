/* feature-flags.service.ts
 *
 * Signal-first Angular service for evaluating and administering feature
 * rollout flags backed by `/system/feature-flags` (publicly readable stage
 * config) and `/system/feature-flags/allowlists/{email}` (per-user private
 * manual tester overrides).
 */

import { computed, effect, inject, Injectable, OnDestroy, signal } from '@angular/core';
import {
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  Firestore,
  getDoc,
  getFirestore,
  onSnapshot,
  setDoc,
  Unsubscribe,
} from 'firebase/firestore';
import { FirebaseStateService } from './firebase-state.service';
import {
  FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION,
  FEATURE_FLAGS_DOC_PATH,
  FeatureEvaluationContext,
  FeatureFlagAllowlistEntry,
  FeatureFlagsDoc,
  FeatureKey,
  FeatureRolloutIcon,
  FeatureRolloutStage,
  getFeatureRolloutBadge,
  getFeatureRolloutIcon,
  isFeatureEnabledForStage,
  normalizeAllowlistEmail,
  resolveFeatureStage,
} from '../../functions/src/data-model/feature-flags';
import {
  hasActiveMembership,
  isActiveInstructor,
} from '../../functions/src/data-model/member-status';

@Injectable({
  providedIn: 'root',
})
export class FeatureFlagsService implements OnDestroy {
  private firebaseState = inject(FirebaseStateService);

  readonly flagsDoc = signal<FeatureFlagsDoc | null>(null);
  readonly loaded = signal(false);
  readonly userAllowlistedFeatures = signal<readonly FeatureKey[]>([]);

  private unsubFlags: Unsubscribe | null = null;
  private unsubUserAllowlist: Unsubscribe | null = null;
  private currentAllowlistEmail: string | null = null;

  constructor() {
    this.startFlagsListener();

    effect(() => {
      const user = this.firebaseState.user();
      const email = normalizeAllowlistEmail(user?.firebaseUser?.email || '');
      if (email === this.currentAllowlistEmail) {
        return;
      }
      this.currentAllowlistEmail = email || null;
      this.stopUserAllowlistListener();

      if (!email) {
        this.userAllowlistedFeatures.set([]);
        return;
      }
      this.startUserAllowlistListener(email);
    });
  }

  private get db(): Firestore | null {
    const app = this.firebaseState.app;
    if (!app) return null;
    try {
      return getFirestore(app);
    } catch {
      return null;
    }
  }

  private startFlagsListener(): void {
    const db = this.db;
    if (!db) {
      this.loaded.set(true);
      return;
    }
    this.unsubFlags = onSnapshot(
      doc(db, FEATURE_FLAGS_DOC_PATH),
      (snap) => {
        this.flagsDoc.set(snap.exists() ? (snap.data() as FeatureFlagsDoc) : null);
        this.loaded.set(true);
      },
      (err) => {
        console.warn('[FeatureFlagsService] Error listening to /system/feature-flags:', err);
        this.loaded.set(true);
      },
    );
  }

  private startUserAllowlistListener(email: string): void {
    const db = this.db;
    if (!db) return;
    const ref = doc(db, FEATURE_FLAGS_DOC_PATH, FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION, email);
    this.unsubUserAllowlist = onSnapshot(
      ref,
      (snap) => {
        if (!snap.exists()) {
          this.userAllowlistedFeatures.set([]);
          return;
        }
        const data = snap.data() as Partial<FeatureFlagAllowlistEntry>;
        this.userAllowlistedFeatures.set(Array.isArray(data.features) ? data.features : []);
      },
      () => {
        this.userAllowlistedFeatures.set([]);
      },
    );
  }

  private stopUserAllowlistListener(): void {
    if (this.unsubUserAllowlist) {
      this.unsubUserAllowlist();
      this.unsubUserAllowlist = null;
    }
  }

  ngOnDestroy(): void {
    if (this.unsubFlags) {
      this.unsubFlags();
      this.unsubFlags = null;
    }
    this.stopUserAllowlistListener();
  }

  /**
   * Computes the current user's cohort membership (signed in, admin, active
   * instructor, active member) across all linked member profiles.
   */
  readonly userCohorts = computed(() => {
    const user = this.firebaseState.user();
    if (!user) {
      return {
        isSignedIn: false,
        isAdmin: false,
        isActiveInstructor: false,
        isActiveMember: false,
      };
    }
    const today = new Date().toISOString().slice(0, 10);
    const profiles =
      user.memberProfiles && user.memberProfiles.length > 0
        ? user.memberProfiles
        : user.member
          ? [user.member]
          : [];
    const activeInstructor = profiles.some((m) => Boolean(m) && isActiveInstructor(m, today));
    const activeMember = profiles.some((m) => Boolean(m) && hasActiveMembership(m, today));
    return {
      isSignedIn: true,
      isAdmin: user.isAdmin === true,
      isActiveInstructor: activeInstructor,
      isActiveMember: activeMember,
    };
  });

  stageFor(key: FeatureKey): FeatureRolloutStage {
    return resolveFeatureStage(key, this.flagsDoc());
  }

  isEnabled(key: FeatureKey): boolean {
    const cohorts = this.userCohorts();
    const ctx: FeatureEvaluationContext = {
      ...cohorts,
      isAllowlisted: this.userAllowlistedFeatures().includes(key),
    };
    return isFeatureEnabledForStage(this.stageFor(key), ctx);
  }

  rolloutBadgeFor(key: FeatureKey): { icon: FeatureRolloutIcon; label: string } | null {
    const stage = this.stageFor(key);
    const icon = getFeatureRolloutIcon(stage);
    const label = getFeatureRolloutBadge(stage);
    if (!icon || !label) return null;
    return { icon, label };
  }

  readonly supportChatStage = computed(() => this.stageFor(FeatureKey.SupportChat));
  readonly supportChatEnabled = computed(() => this.isEnabled(FeatureKey.SupportChat));
  readonly supportChatBadge = computed(() => getFeatureRolloutBadge(this.supportChatStage()));
  readonly supportChatRollout = computed(() => this.rolloutBadgeFor(FeatureKey.SupportChat));
  readonly supportChatAdminEnabled = computed(
    () => this.userCohorts().isAdmin && this.supportChatStage() !== FeatureRolloutStage.Off,
  );

  readonly classCheckInStage = computed(() => this.stageFor(FeatureKey.ClassCheckIn));
  readonly classCheckInEnabled = computed(() => this.isEnabled(FeatureKey.ClassCheckIn));
  readonly classCheckInBadge = computed(() => getFeatureRolloutBadge(this.classCheckInStage()));
  readonly classCheckInRollout = computed(() => this.rolloutBadgeFor(FeatureKey.ClassCheckIn));

  // ---------------------------------------------------------------------------
  // Admin management methods (Settings -> Features)
  // ---------------------------------------------------------------------------

  async setFeatureStage(key: FeatureKey, stage: FeatureRolloutStage): Promise<void> {
    const db = this.db;
    if (!db) throw new Error('Firestore not initialized');
    const nowIso = new Date().toISOString();
    const actor = normalizeAllowlistEmail(this.firebaseState.user()?.firebaseUser?.email || '');
    await setDoc(
      doc(db, FEATURE_FLAGS_DOC_PATH),
      {
        flags: {
          [key]: {
            stage,
            updatedAt: nowIso,
            ...(actor ? { updatedBy: actor } : {}),
          },
        },
        updatedAt: nowIso,
      },
      { merge: true },
    );
  }

  async addAllowlistEmail(key: FeatureKey, rawEmail: string): Promise<void> {
    const db = this.db;
    if (!db) throw new Error('Firestore not initialized');
    const email = normalizeAllowlistEmail(rawEmail);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error('Please enter a valid email address.');
    }
    const nowIso = new Date().toISOString();
    const actor = normalizeAllowlistEmail(this.firebaseState.user()?.firebaseUser?.email || '');
    const ref = doc(db, FEATURE_FLAGS_DOC_PATH, FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION, email);
    await setDoc(
      ref,
      {
        email,
        features: arrayUnion(key),
        updatedAt: nowIso,
        ...(actor ? { updatedBy: actor } : {}),
      },
      { merge: true },
    );
  }

  async removeAllowlistEmail(key: FeatureKey, rawEmail: string): Promise<void> {
    const db = this.db;
    if (!db) throw new Error('Firestore not initialized');
    const email = normalizeAllowlistEmail(rawEmail);
    if (!email) return;
    const ref = doc(db, FEATURE_FLAGS_DOC_PATH, FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION, email);
    const snap = await getDoc(ref);
    if (!snap.exists()) return;
    const existing = (snap.data() as Partial<FeatureFlagAllowlistEntry>).features || [];
    const remaining = existing.filter((f) => f !== key);
    if (remaining.length === 0) {
      await deleteDoc(ref);
    } else {
      const nowIso = new Date().toISOString();
      const actor = normalizeAllowlistEmail(this.firebaseState.user()?.firebaseUser?.email || '');
      await setDoc(
        ref,
        {
          email,
          features: arrayRemove(key),
          updatedAt: nowIso,
          ...(actor ? { updatedBy: actor } : {}),
        },
        { merge: true },
      );
    }
  }

  subscribeAllAllowlists(
    onData: (entries: FeatureFlagAllowlistEntry[]) => void,
    onError?: (err: Error) => void,
  ): Unsubscribe {
    const db = this.db;
    if (!db) {
      onData([]);
      return () => {};
    }
    const coll = collection(db, FEATURE_FLAGS_DOC_PATH, FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION);
    return onSnapshot(
      coll,
      (snap) => {
        const entries: FeatureFlagAllowlistEntry[] = snap.docs
          .map((d) => {
            const data = d.data() as Partial<FeatureFlagAllowlistEntry>;
            return {
              email: normalizeAllowlistEmail(data.email || d.id),
              features: Array.isArray(data.features) ? data.features : [],
              updatedAt: data.updatedAt,
              updatedBy: data.updatedBy,
            };
          })
          .sort((a, b) => a.email.localeCompare(b.email));
        onData(entries);
      },
      (err) => {
        console.error('[FeatureFlagsService] Error subscribing to allowlists:', err);
        onError?.(err);
      },
    );
  }
}
