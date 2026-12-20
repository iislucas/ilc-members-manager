/* product.service.ts
 *
 * Client data service for managing /products, live-watching event capacities,
 * and querying event registrations.
 * Follows the standalone, signal-friendly pattern with direct Firestore calls.
 */

import { inject, Injectable, Injector } from '@angular/core';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Unsubscribe,
  updateDoc,
  where,
} from 'firebase/firestore';
import { FIREBASE_APP } from './app.config';
import { IncrementalSyncService } from './incremental-sync.service';
import { createLiveQuery, LiveQueryHandle } from './live-query';
import {
  FirestoreCollection,
  FirestoreSubcollection,
} from '../../functions/src/data-model/collections';
import {
  EventRegistration,
  firestoreDocToEventRegistration,
  firestoreDocToIlcEvent,
  firestoreDocToProduct,
  IlcEvent,
  Product,
} from '../../functions/src/data-model/events';

@Injectable({ providedIn: 'root' })
export class ProductService {
  private firebaseApp = inject(FIREBASE_APP);
  private db = getFirestore(this.firebaseApp);
  private syncService = inject(IncrementalSyncService, { optional: true });

  /** Retrieve a single product by ID. */
  async getProduct(productId: string): Promise<Product | undefined> {
    if (!productId) return undefined;
    try {
      const snap = await getDoc(doc(this.db, 'products', productId));
      if (!snap.exists()) return undefined;
      return firestoreDocToProduct(snap);
    } catch (err) {
      console.error('Error loading product:', err);
      return undefined;
    }
  }

  /** Retrieve product linked to a specific event ID. */
  async getProductByEventId(eventId: string): Promise<Product | undefined> {
    if (!eventId) return undefined;
    try {
      const q = query(collection(this.db, 'products'), where('eventDocId', '==', eventId));
      const snap = await getDocs(q);
      if (snap.empty) return undefined;
      return firestoreDocToProduct(snap.docs[0]);
    } catch (err) {
      console.error('Error loading product by event ID:', err);
      return undefined;
    }
  }

  /** Retrieve all products. */
  async getAllProducts(): Promise<Product[]> {
    try {
      const snap = await getDocs(collection(this.db, 'products'));
      return snap.docs.map((d) => firestoreDocToProduct(d));
    } catch (err) {
      console.error('Error loading products list:', err);
      return [];
    }
  }

  /**
   * Live-watch a single /events/{eventId} document for real-time capacityCounts updates.
   * Returns the Firestore unsubscribe function; callers MUST invoke it on teardown
   * (e.g. via DestroyRef.onDestroy) or the listener will leak.
   */
  watchEvent(eventId: string, onUpdate: (ev: IlcEvent) => void): Unsubscribe {
    if (!eventId) return () => {};
    return onSnapshot(
      doc(this.db, 'events', eventId),
      (snap) => {
        if (snap.exists()) {
          onUpdate(firestoreDocToIlcEvent(snap));
        }
      },
      (err) => {
        console.warn('Error watching event document:', err);
      },
    );
  }

  /**
   * Live-watch a single /products/{productId} document for real-time pricing/capacity updates.
   * Returns the Firestore unsubscribe function; callers MUST invoke it on teardown.
   */
  watchProduct(productId: string, onUpdate: (prod: Product) => void): Unsubscribe {
    if (!productId) return () => {};
    return onSnapshot(
      doc(this.db, 'products', productId),
      (snap) => {
        if (snap.exists()) {
          onUpdate(firestoreDocToProduct(snap));
        }
      },
      (err) => {
        console.warn('Error watching product document:', err);
      },
    );
  }

  /** Save (create or update) a product. */
  async saveProduct(product: Product): Promise<string> {
    const productsCol = collection(this.db, 'products');
    const targetDoc = product.docId ? doc(productsCol, product.docId) : doc(productsCol);
    const docId = targetDoc.id;

    const dataToSave: Product = {
      ...product,
      docId,
      lastUpdated: new Date().toISOString(),
    };
    if (!dataToSave.createdAt) {
      dataToSave.createdAt = new Date().toISOString();
    }

    // Never store docId inside Firestore payload
    const { docId: _, ...docPayload } = dataToSave;
    await setDoc(targetDoc, docPayload);

    // If linked to an event, sync event with product reference, capacities, & delivery resources
    if (product.eventDocId) {
      try {
        const eventUpdates: Omit<Partial<IlcEvent>, 'lastUpdated'> & {
          lastUpdated: ReturnType<typeof serverTimestamp>;
        } = {
          productId: docId,
          capacities: product.pricingRules.capacities,
          maxInPersonAttendees: product.maxInPersonAttendees,
          onlineJoiningLink: product.onlineJoiningLink,
          purchaseDetailsMarkdown: product.purchaseDetailsMarkdown,
          inPersonDetailsMarkdown: product.inPersonDetailsMarkdown,
          recordedVideoId: product.recordedVideoId,
          recordedVideoUrl: product.recordedVideoUrl,
          lastUpdated: serverTimestamp(),
        };
        await updateDoc(doc(this.db, 'events', product.eventDocId), eventUpdates);
      } catch (err) {
        console.warn('Could not sync event doc on product save:', err);
      }
    }

    return docId;
  }

  /** Delete a product. */
  async deleteProduct(productId: string): Promise<void> {
    if (!productId) return;
    await deleteDoc(doc(this.db, 'products', productId));
  }

  /**
   * Creates a live, IndexedDB-cached query for all registrations of an event.
   * Reactively re-subscribes when `eventId()` changes and tears down on destroy.
   */
  createEventRegistrationsQuery(
    eventId: () => string,
    injector?: Injector,
  ): LiveQueryHandle<EventRegistration> {
    return createLiveQuery<EventRegistration>(
      () => {
        const id = eventId();
        if (!id) return null;
        return {
          cacheKey: `event_registrations_${id}`,
          firestoreQuery: collection(this.db, 'events', id, 'registrations'),
          docConverter: (d) =>
            firestoreDocToEventRegistration(
              d as { id: string; data: () => Record<string, unknown> | undefined },
            ),
        };
      },
      {
        syncService: this.syncService,
        injector,
        label: 'eventRegistrations',
      },
    );
  }

  /** Fetch all registrations for a given event (one-shot, for non-reactive callers). */
  async getEventRegistrations(eventId: string): Promise<EventRegistration[]> {
    if (!eventId) return [];
    try {
      const regsCol = collection(this.db, 'events', eventId, 'registrations');
      const snap = await getDocs(regsCol);
      return snap.docs.map((d) => firestoreDocToEventRegistration(d));
    } catch (err) {
      console.error('Error loading event registrations:', err);
      return [];
    }
  }

  /** Fetch a single registration document for a given event. */
  async getEventRegistration(
    eventId: string,
    registrationId: string,
  ): Promise<EventRegistration | null> {
    if (!eventId || !registrationId) return null;
    try {
      const regDoc = doc(
        this.db,
        FirestoreCollection.Events,
        eventId,
        FirestoreSubcollection.Registrations,
        registrationId,
      );
      const snap = await getDoc(regDoc);
      if (!snap.exists()) return null;
      return firestoreDocToEventRegistration(snap);
    } catch (err) {
      console.error('Error loading event registration:', err);
      return null;
    }
  }

  /** Check if a given user has registered for an event. */
  async getUserRegistrationForEvent(
    eventId: string,
    memberDocId?: string,
    emailOrEmails?: string | string[],
  ): Promise<EventRegistration | undefined> {
    if (!eventId) return undefined;

    const emails: string[] = Array.from(
      new Set(
        (
          Array.isArray(emailOrEmails)
            ? emailOrEmails
            : emailOrEmails
              ? [emailOrEmails]
              : []
        )
          .filter(Boolean)
          .flatMap((e) => [e.trim(), e.trim().toLowerCase()]),
      ),
    );

    if (!memberDocId && emails.length === 0) return undefined;

    // 1. If memberDocId is available, first check the member's own registrations subcollection
    // (This query is directly authorized by Firestore rules for the logged-in member)
    if (memberDocId) {
      try {
        const memberRegsCol = collection(
          this.db,
          'members',
          memberDocId,
          'registrations',
        );
        const q = query(memberRegsCol, where('eventDocId', '==', eventId));
        const snap = await getDocs(q);
        if (!snap.empty) {
          return firestoreDocToEventRegistration(snap.docs[0]);
        }
      } catch (err) {
        console.warn('Could not query member registrations subcollection:', err);
      }
    }

    const eventRegsCol = collection(this.db, 'events', eventId, 'registrations');

    // 2. Try querying event's registrations subcollection by memberDocId
    if (memberDocId) {
      try {
        const q = query(eventRegsCol, where('memberDocId', '==', memberDocId));
        const snap = await getDocs(q);
        if (!snap.empty) {
          return firestoreDocToEventRegistration(snap.docs[0]);
        }
      } catch (err) {
        console.warn('Could not query event registrations by memberDocId:', err);
      }
    }

    // 3. Try querying event's registrations subcollection by each provided email
    for (const email of emails) {
      try {
        const q = query(eventRegsCol, where('email', '==', email));
        const snap = await getDocs(q);
        if (!snap.empty) {
          return firestoreDocToEventRegistration(snap.docs[0]);
        }
      } catch (err) {
        console.warn(`Could not query event registrations for email ${email}:`, err);
      }
    }

    return undefined;
  }
}
