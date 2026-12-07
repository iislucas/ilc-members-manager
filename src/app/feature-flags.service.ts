/* feature-flags.service.ts
 *
 * Signal-first Angular service for evaluating and administering feature
 * rollout flags backed by `/system/feature-flags` (publicly readable stage
 * config) and `/system/feature-flags/allowlists/{email}` (per-user private
 * manual tester overrides).
 */

import {
  computed,
  effect,
  inject,
  Injectable,
  Injector,
  OnDestroy,
  signal,
} from '@angular/core';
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
import { DataManagerService } from './data-manager.service';
import { FindInstructorsService } from './find-instructors.service';
import { extractGoogleCalendarId } from '../../functions/src/calendar.types';
import { findLinkedSchoolForInstructorCalendar } from '../../functions/src/data-model/class-attendance';
import {
  FEATURE_FLAGS_ALLOWLISTS_SUBCOLLECTION,
  FEATURE_FLAGS_DOC_PATH,
  FeatureEvaluationContext,
  FeatureFlagAllowlistEntry,
  FeatureFlagsDoc,
  FeatureKey,
  FeatureRolloutIcon,
  FeatureRolloutStage,
  getFeatureDefinition,
  getFeatureRolloutBadge,
  getFeatureRolloutIcon,
  isFeatureEnabledForKeyAndStage,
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
  private injector = inject(Injector);
  private dataManagerResolved = false;
  private dataManagerRef: DataManagerService | null = null;
  private findInstructorsResolved = false;
  private findInstructorsRef: FindInstructorsService | null = null;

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

  private get dataManager(): DataManagerService | null {
    if (!this.dataManagerResolved) {
      this.dataManagerResolved = true;
      try {
        this.dataManagerRef = this.injector.get(DataManagerService, null);
      } catch {
        this.dataManagerRef = null;
      }
    }
    return this.dataManagerRef;
  }

  private get findInstructors(): FindInstructorsService | null {
    if (!this.findInstructorsResolved) {
      this.findInstructorsResolved = true;
      try {
        this.findInstructorsRef = this.injector.get(FindInstructorsService, null);
      } catch {
        this.findInstructorsRef = null;
      }
    }
    return this.findInstructorsRef;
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

  /**
   * True when the signed-in user has a primary school, primary instructor,
   * managed school, or own instructor profile with Class Check-In enabled and
   * a linked Google Class Calendar. Evaluates reactively as schools and
   * instructors load/sync.
   */
  readonly userHasLinkedClassCalendar = computed<boolean>(() => {
    const user = this.firebaseState.user();
    if (!user) return false;

    const profiles =
      user.memberProfiles && user.memberProfiles.length > 0
        ? user.memberProfiles
        : user.member
          ? [user.member]
          : [];

    const primarySchoolDocIds = new Set<string>();
    const primarySchoolIds = new Set<string>();
    const primaryInstructorIds = new Set<string>();
    const ownInstructorIds = new Set<string>();
    const ownMemberDocIds = new Set<string>();
    const managedSchoolIds = new Set<string>(
      (user.schoolsManaged || []).map((id) => id.trim()).filter(Boolean),
    );

    for (const m of profiles) {
      if (!m) continue;
      if (
        m.classCheckInEnabled === true &&
        extractGoogleCalendarId(m.publicClassGoogleCalendarId || '')
      ) {
        return true;
      }
      if (m.docId?.trim()) ownMemberDocIds.add(m.docId.trim());
      if (m.instructorId?.trim()) ownInstructorIds.add(m.instructorId.trim());
      if (m.primarySchoolDocId?.trim()) primarySchoolDocIds.add(m.primarySchoolDocId.trim());
      if (m.primarySchoolId?.trim()) primarySchoolIds.add(m.primarySchoolId.trim());
      if (m.primaryInstructorId?.trim()) primaryInstructorIds.add(m.primaryInstructorId.trim());
    }

    const dm = this.dataManager;
    const schools = dm?.schools?.entries?.() ?? [];
    for (const school of schools) {
      if (
        school.classCheckInEnabled !== true ||
        !extractGoogleCalendarId(school.schoolClassGoogleCalendarId || '')
      ) {
        continue;
      }
      const docId = school.docId?.trim() || '';
      const schoolId = school.schoolId?.trim() || '';
      const ownerDocId = school.ownerMemberDocId?.trim() || '';
      const ownerInstId = school.ownerInstructorId?.trim() || '';
      const managerInstIds = Array.isArray(school.managerInstructorIds)
        ? school.managerInstructorIds
        : [];
      if (
        (docId && (primarySchoolDocIds.has(docId) || primarySchoolIds.has(docId) || managedSchoolIds.has(docId))) ||
        (schoolId && (primarySchoolIds.has(schoolId) || managedSchoolIds.has(schoolId))) ||
        (ownerDocId && ownMemberDocIds.has(ownerDocId)) ||
        (ownerInstId && ownInstructorIds.has(ownerInstId)) ||
        managerInstIds.some((id) => Boolean(id) && ownInstructorIds.has(id.trim()))
      ) {
        return true;
      }
    }

    const instructors =
      dm?.instructors?.entries?.() ?? this.findInstructors?.instructors?.entries?.() ?? [];
    for (const inst of instructors) {
      if (!extractGoogleCalendarId(inst.publicClassGoogleCalendarId || '')) {
        continue;
      }
      const instId = inst.instructorId?.trim() || '';
      const docId = inst.docId?.trim() || '';
      const isRelevantInstructor =
        (Boolean(instId) && (primaryInstructorIds.has(instId) || ownInstructorIds.has(instId))) ||
        (Boolean(docId) && (primaryInstructorIds.has(docId) || ownMemberDocIds.has(docId)));
      if (!isRelevantInstructor) continue;

      if (inst.classCheckInEnabled === true) {
        return true;
      }
      if (findLinkedSchoolForInstructorCalendar(inst, schools, { requireCheckInEnabled: true })) {
        return true;
      }
    }

    return false;
  });

  stageFor(key: FeatureKey): FeatureRolloutStage {
    return resolveFeatureStage(key, this.flagsDoc());
  }

  isEnabled(key: FeatureKey): boolean {
    const cohorts = this.userCohorts();
    const ctx: FeatureEvaluationContext = {
      ...cohorts,
      isAllowlisted: this.userAllowlistedFeatures().includes(key),
      hasLinkedClassCalendar:
        key === FeatureKey.ClassCheckIn ? this.userHasLinkedClassCalendar() : false,
    };
    return isFeatureEnabledForKeyAndStage(key, this.stageFor(key), ctx);
  }

  rolloutBadgeFor(key: FeatureKey): { icon: FeatureRolloutIcon; label: string } | null {
    if (getFeatureDefinition(key)?.graduated) return null;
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
  readonly classCheckInAvailable = computed(
    () => this.classCheckInStage() !== FeatureRolloutStage.Off,
  );
  readonly classCheckInEnabled = computed(() => this.isEnabled(FeatureKey.ClassCheckIn));
  readonly classCheckInBadge = computed(() =>
    getFeatureDefinition(FeatureKey.ClassCheckIn)?.graduated
      ? null
      : getFeatureRolloutBadge(this.classCheckInStage()),
  );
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
