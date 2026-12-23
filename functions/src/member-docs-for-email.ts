/* member-docs-for-email.ts
 *
 * The single answer to "which member documents belong to this login email?",
 * shared by the pre-auth checkEmailStatus and the post-auth getUserDetails.
 *
 * Both used to answer the question separately and disagreed: checkEmailStatus
 * trusted any memberDocIds listed in /acl/{email}, while getUserDetails dropped
 * IDs whose member document no longer existed. A stale ACL entry therefore
 * produced "We found your membership record" before sign-in and "We could not
 * find your profile" (followed by a forced sign-out) after it.
 *
 * Resolution order:
 * 1. The member docs listed in /acl/{email}.memberDocIds that still exist.
 * 2. Otherwise, members whose `emails` array contains the address (the
 *    normalised form, then the raw form for legacy un-normalised data).
 *
 * Exposure: findMemberDocsForEmail returns full member documents and must only
 * be used where the email comes from a verified, authenticated caller (e.g.
 * getUserDetails). Unauthenticated code (checkEmailStatus) must use
 * emailHasMemberRecord, which returns only a boolean, so member data cannot
 * leak into a pre-auth response by accident.
 */

import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { ACL } from './data-model/system';
import { FirestoreCollection } from './data-model/collections';
import { Member, MembershipType, initMember } from './data-model/members';

export type MemberDocsForEmail = {
  // The /acl/{email} document's data, or null when there is no ACL entry.
  acl: ACL | null;
  // Existing member documents linked to the email (possibly empty).
  memberDocs: admin.firestore.DocumentSnapshot[];
  // True when memberDocs came from the members query rather than the ACL,
  // i.e. the ACL is missing or out of date and should be repaired.
  aclNeedsRepair: boolean;
};

// `email` must already be normalised; `rawEmail` is the address as typed or as
// held by Firebase Auth, tried as a fallback for legacy un-normalised data.
export async function findMemberDocsForEmail(
  db: admin.firestore.Firestore,
  email: string,
  rawEmail?: string,
): Promise<MemberDocsForEmail> {
  const aclSnap = await db.collection(FirestoreCollection.Acl).doc(email).get();
  const acl = aclSnap.exists ? (aclSnap.data() as ACL) : null;

  const listedIds = acl?.memberDocIds ?? [];
  if (listedIds.length > 0) {
    const refs = listedIds.map((id) => db.collection(FirestoreCollection.Members).doc(id));
    const existing = (await db.getAll(...refs)).filter((snap) => snap.exists);
    if (existing.length > 0) {
      return { acl, memberDocs: existing, aclNeedsRepair: false };
    }
  }

  let query = await db
    .collection(FirestoreCollection.Members)
    .where('emails', 'array-contains', email)
    .get();
  const trimmedRaw = rawEmail?.trim();
  if (query.empty && trimmedRaw && trimmedRaw !== email) {
    query = await db
      .collection(FirestoreCollection.Members)
      .where('emails', 'array-contains', trimmedRaw)
      .get();
  }

  return {
    acl,
    memberDocs: query.docs,
    aclNeedsRepair: !query.empty,
  };
}

export type EnsureMemberOrGuestResult = MemberDocsForEmail & {
  // Populated only when this transaction created a brand-new guest profile.
  createdGuest: Member | null;
};

/**
 * Atomically checks `/acl/{email}` and `/members` inside a Firestore transaction
 * and creates a single guest (`NotYetAMember`) profile only if no member exists
 * for `email`. Locking `/acl/{email}` in the transaction prevents concurrent
 * first-login `getUserDetails` calls or Stripe webhooks from racing and creating
 * duplicate guest member documents for the same email address.
 */
export async function ensureMemberDocsForEmailOrCreateGuest(
  db: admin.firestore.Firestore,
  email: string,
  options?: {
    rawEmail?: string;
    guestFields?: Partial<Omit<Member, 'docId' | 'emails' | 'membershipType' | 'lastUpdated'>>;
  },
): Promise<EnsureMemberOrGuestResult> {
  const aclRef = db.collection(FirestoreCollection.Acl).doc(email);
  const membersCol = db.collection(FirestoreCollection.Members);
  const trimmedRaw = options?.rawEmail?.trim();

  return db.runTransaction(async (tx) => {
    const aclSnap = await tx.get(aclRef);
    const acl = aclSnap.exists ? (aclSnap.data() as ACL) : null;

    const listedIds = Array.isArray(acl?.memberDocIds)
      ? acl.memberDocIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : [];
    if (listedIds.length > 0) {
      const refs = listedIds.map((id) => membersCol.doc(id));
      const existing = (await Promise.all(refs.map((ref) => tx.get(ref)))).filter(
        (snap) => snap.exists,
      );
      if (existing.length > 0) {
        return {
          acl,
          memberDocs: existing,
          aclNeedsRepair: false,
          createdGuest: null,
        };
      }
    }

    let querySnap = await tx.get(membersCol.where('emails', 'array-contains', email));
    if (querySnap.empty && trimmedRaw && trimmedRaw !== email) {
      querySnap = await tx.get(membersCol.where('emails', 'array-contains', trimmedRaw));
    }
    if (!querySnap.empty) {
      return {
        acl,
        memberDocs: querySnap.docs,
        aclNeedsRepair: true,
        createdGuest: null,
      };
    }

    const memberRef = membersCol.doc();
    const memberDocId = memberRef.id;
    const nowIso = new Date().toISOString();

    const guestMember: Member = {
      ...initMember(),
      ...(options?.guestFields ?? {}),
      docId: memberDocId,
      emails: [email],
      membershipType: MembershipType.NotYetAMember,
      lastUpdated: nowIso,
    };

    const { docId: _docId, lastUpdated: _lastUpdated, ...dbData } = guestMember;
    const memberFirestoreData = {
      ...dbData,
      lastUpdated: FieldValue.serverTimestamp(),
    };

    tx.set(memberRef, memberFirestoreData);
    if (acl) {
      // Replace stale IDs; preserve other ACL fields (notably isAdmin).
      const aclUpdate: Partial<ACL> = {
        memberDocIds: [memberDocId],
        notYetLinkedToMember: true,
      };
      tx.update(aclRef, aclUpdate);
    } else {
      const aclData: Partial<ACL> = {
        memberDocIds: [memberDocId],
        instructorIds: [],
        isAdmin: false,
        notYetLinkedToMember: true,
      };
      tx.set(aclRef, aclData);
    }

    return {
      acl,
      memberDocs: [],
      aclNeedsRepair: false,
      createdGuest: guestMember,
    };
  });
}

// Whether any existing member document is linked to `email`, using the same
// resolution as findMemberDocsForEmail. Returns only a boolean: this is the
// entry point for unauthenticated callers (checkEmailStatus).
export async function emailHasMemberRecord(
  db: admin.firestore.Firestore,
  email: string,
  rawEmail?: string,
): Promise<boolean> {
  const { memberDocs } = await findMemberDocsForEmail(db, email, rawEmail);
  return memberDocs.length > 0;
}
