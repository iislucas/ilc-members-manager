/* find-instructors.service.ts
 *
 * Public instructors catalog service.
 *
 * Uses SyncedCollection to load the public instructors directory
 * instantly from IndexedDB cache on app startup, and synchronize only
 * modified or deleted instructors from Firestore in the background.
 */

import { inject, Injectable, OnDestroy } from '@angular/core';
import {
  InstructorPublicData,
  Member,
  firestoreDocToInstructorPublicData,
  memberToInstructorPublicData,
} from '../../functions/src/data-model/members';
import { SyncedCollection } from './synced-collection';
import { IncrementalSyncService } from './incremental-sync.service';
import { NetworkStateService } from './network-state.service';

export const INSTRUCTORS_FOREGROUND_SYNC_COOLDOWN_MS = 15_000;

export function sortInstructors(a: InstructorPublicData, b: InstructorPublicData): number {
  return (
    a.country.localeCompare(b.country) ||
    b.applicationLevel.localeCompare(a.applicationLevel) ||
    b.studentLevel.localeCompare(a.studentLevel)
  );
}

@Injectable({
  providedIn: 'root',
})
export class FindInstructorsService implements OnDestroy {
  private syncService = inject(IncrementalSyncService);
  private networkState = inject(NetworkStateService);
  private unregisterOnline: (() => void) | null = null;
  private visibilityListener: (() => void) | null = null;
  private pageShowListener: ((event: PageTransitionEvent) => void) | null = null;
  private lastForegroundSyncAt = 0;

  public instructors = new SyncedCollection<'instructorId', InstructorPublicData>({
    collectionPath: 'instructors',
    cacheKey: 'public_instructors',
    idField: 'instructorId',
    searchFields: [
      'memberId',
      'instructorId',
      'name',
      'publicEmail',
      'publicRegionOrCity',
      'publicPhone',
      'country',
      'tags',
    ],
    docConverter: firestoreDocToInstructorPublicData,
    sortFn: sortInstructors,
    enableRealtimeTail: true,
    syncService: this.syncService,
  });

  constructor() {
    // Load IndexedDB cache then run incremental delta sync sequentially (no race).
    void this.updateInstructorsSync();

    // Re-sync automatically when connectivity returns (e.g. if opened offline).
    this.unregisterOnline = this.networkState.registerOnlineHandler(() =>
      this.updateInstructorsSync(),
    );

    if (typeof document !== 'undefined') {
      this.visibilityListener = () => {
        if (document.visibilityState === 'visible') {
          void this.resumeSync();
        }
      };
      document.addEventListener('visibilitychange', this.visibilityListener);
    }

    if (typeof window !== 'undefined') {
      this.pageShowListener = (event: PageTransitionEvent) => {
        if (event.persisted) {
          void this.resumeSync(true);
        }
      };
      window.addEventListener('pageshow', this.pageShowListener);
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
    this.instructors.stopRealtimeSync();
  }

  async resumeSync(force = false): Promise<void> {
    const now = Date.now();
    const needsRetry = Boolean(
      this.syncService.hasPendingServerSync?.('public_instructors') ||
        (typeof this.syncService.isDeltaWatcherHealthy === 'function' &&
          !this.syncService.isDeltaWatcherHealthy('public_instructors')),
    );
    if (!force && !needsRetry && now - this.lastForegroundSyncAt < INSTRUCTORS_FOREGROUND_SYNC_COOLDOWN_MS) {
      return;
    }
    this.lastForegroundSyncAt = now;
    await this.updateInstructorsSync();
  }

  async updateInstructorsSync(forceFullRefresh = false): Promise<void> {
    await this.instructors.sync(forceFullRefresh);
  }

  /**
   * Optimistically mirrors a Member create/update into the public instructors directory
   * (in-memory SearchableSet + IndexedDB cache) using the same projection as the server.
   */
  async upsertInstructorFromMember(
    member: Member,
    oldInstructorId?: string,
  ): Promise<void> {
    const newInstructorId = (member.instructorId || '').trim().toUpperCase();
    const staleIds = new Set<string>();

    const normalizedOldId = (oldInstructorId || '').trim().toUpperCase();
    if (normalizedOldId && normalizedOldId !== newInstructorId) {
      staleIds.add(normalizedOldId);
    }
    if (member.docId) {
      for (const existing of this.instructors.entries()) {
        if (existing.docId === member.docId && existing.instructorId !== newInstructorId) {
          staleIds.add(existing.instructorId);
        }
      }
    }

    for (const staleId of staleIds) {
      this.instructors.deleteLocal(staleId);
      await this.syncService.deleteCachedEntry(
        'public_instructors',
        'instructorId',
        staleId,
        member.docId || undefined,
      );
    }

    if (newInstructorId) {
      const projected = memberToInstructorPublicData({
        ...member,
        instructorId: newInstructorId,
      });
      this.instructors.upsert(projected);
      await this.syncService.upsertCachedEntry(
        'public_instructors',
        'instructorId',
        projected,
      );
    } else if (member.docId && staleIds.size === 0) {
      await this.syncService.deleteCachedEntry(
        'public_instructors',
        'instructorId',
        '',
        member.docId,
      );
    }
  }

  /**
   * Optimistically removes a deleted member's public instructor profile from memory
   * and IndexedDB cache.
   */
  async removeInstructorLocally(
    memberDocId: string,
    instructorId?: string,
  ): Promise<void> {
    const idsToRemove = new Set<string>();
    const normalizedId = (instructorId || '').trim().toUpperCase();
    if (normalizedId) {
      idsToRemove.add(normalizedId);
    }
    if (memberDocId) {
      for (const existing of this.instructors.entries()) {
        if (existing.docId === memberDocId && existing.instructorId) {
          idsToRemove.add(existing.instructorId);
        }
      }
    }

    for (const id of idsToRemove) {
      this.instructors.deleteLocal(id);
      await this.syncService.deleteCachedEntry(
        'public_instructors',
        'instructorId',
        id,
        memberDocId || undefined,
      );
    }

    if (idsToRemove.size === 0 && memberDocId) {
      await this.syncService.deleteCachedEntry(
        'public_instructors',
        'instructorId',
        '',
        memberDocId,
      );
    }
  }
}


