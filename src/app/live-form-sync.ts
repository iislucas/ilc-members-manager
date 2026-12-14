/* live-form-sync.ts
 *
 * Shared reactive helper for edit forms backed by live Firestore entities.
 *
 * Keeps a form synchronized with its live entity input without clobbering
 * unsaved user edits:
 * - On initial load or when switching to a different entity ID, applies cleanly.
 * - When a live remote update arrives while the form has no unsaved local edits,
 *   applies the latest remote state automatically.
 * - When a live remote update arrives while the user has unsaved local edits
 *   (relative to the baseline loaded into the form), preserves the user's draft
 *   and sets `remoteUpdateAvailable` so the UI can show a non-destructive
 *   "Load latest" banner.
 */

import { effect, signal, Signal, untracked } from '@angular/core';
import { deepObjEq } from './utils';

export interface LiveFormSyncOptions<T> {
  /** Reactive source of the live entity (e.g. `this.member`, `this.grading`, `this.school`). */
  source: () => T | null | undefined;
  /** Stable identifier for the entity (e.g. `e => e.docId`). */
  getId: (entity: T) => string;
  /**
   * Returns true when the user has unsaved edits relative to `baseline`
   * (the last snapshot applied into the form). Called inside `untracked`.
   */
  hasLocalEdits: (baseline: T) => boolean;
  /** Returns true while a local save is in flight. Called inside `untracked`. */
  isSaving: () => boolean;
  /** Writes a cloned snapshot into the form's model/signals. */
  apply: (entity: T) => void;
  /**
   * Optional reader for the form's current model value, used to avoid raising
   * `remoteUpdateAvailable` when the incoming entity already matches the form.
   */
  currentModel?: () => T;
  /** Optional equality comparator (defaults to `deepObjEq`). */
  isEquivalent?: (a: T, b: T) => boolean;
  /** Optional callback when `source()` becomes null/undefined (e.g. new entity). */
  onEmpty?: () => void;
}

export interface LiveFormSyncHandle<T> {
  /** True when a remote update arrived while the form had unsaved local edits. */
  readonly remoteUpdateAvailable: Signal<boolean>;
  /** Returns the baseline snapshot most recently applied to the form, if any. */
  baseline(): T | null;
  /** Applies the latest value from `source()`, updates baseline, and clears the notice. */
  applyLatest(): void;
  /** Dismisses the remote-update banner without discarding local edits. */
  dismissRemoteUpdate(): void;
  /** Updates the tracked baseline (e.g. after a local cancel/reset or merge). */
  resetBaseline(entity: T | null): void;
}

export function createLiveFormSync<T>(
  options: LiveFormSyncOptions<T>,
): LiveFormSyncHandle<T> {
  const equals = options.isEquivalent ?? deepObjEq;
  const remoteUpdateAvailable = signal<boolean>(false);
  let lastEntityId: string | null = null;
  let baselineSnapshot: T | null = null;

  effect(() => {
    const entity = options.source();
    if (!entity) {
      if (baselineSnapshot !== null) {
        const hasEdits = untracked(() => options.hasLocalEdits(baselineSnapshot!));
        if (hasEdits) {
          return;
        }
      }
      lastEntityId = null;
      baselineSnapshot = null;
      remoteUpdateAvailable.set(false);
      options.onEmpty?.();
      return;
    }

    const entityId = options.getId(entity);
    const sameEntity = lastEntityId !== null && entityId === lastEntityId;
    const hasEdits =
      baselineSnapshot !== null &&
      untracked(() => options.hasLocalEdits(baselineSnapshot!));
    const saving = untracked(() => options.isSaving());

    if (sameEntity && hasEdits && !saving) {
      const compareTarget = options.currentModel
        ? untracked(() => options.currentModel!())
        : baselineSnapshot!;
      if (!equals(entity, compareTarget)) {
        remoteUpdateAvailable.set(true);
      }
      return;
    }

    lastEntityId = entityId;
    baselineSnapshot = structuredClone(entity);
    remoteUpdateAvailable.set(false);
    options.apply(structuredClone(entity));
  });

  return {
    remoteUpdateAvailable: remoteUpdateAvailable.asReadonly(),
    baseline: () => baselineSnapshot,
    applyLatest: () => {
      const entity = options.source();
      if (!entity) return;
      lastEntityId = options.getId(entity);
      baselineSnapshot = structuredClone(entity);
      remoteUpdateAvailable.set(false);
      options.apply(structuredClone(entity));
    },
    dismissRemoteUpdate: () => {
      remoteUpdateAvailable.set(false);
    },
    resetBaseline: (entity: T | null) => {
      if (!entity) {
        lastEntityId = null;
        baselineSnapshot = null;
        remoteUpdateAvailable.set(false);
        return;
      }
      lastEntityId = options.getId(entity);
      baselineSnapshot = structuredClone(entity);
      remoteUpdateAvailable.set(false);
    },
  };
}
