import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import * as fs from 'fs';
import { serverTimestamp } from 'firebase/firestore';
import { describe, it, beforeAll, afterAll, beforeEach } from 'vitest';
import type { Member, InstructorPublicData } from '../functions/src/data-model/members';
import type { School } from '../functions/src/data-model/schools';
import { MailDeliveryState } from '../functions/src/data-model/mail';
import { defaultToVerifiedEmail } from './helpers/verified-email-auth';

type Firestore = firebase.default.firestore.Firestore;

const PROJECT_ID = 'ilc-members-manager-tests';

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

async function setupSchool(db: Firestore, school: School) {
  await db.collection('schools').doc(school.docId).set(school);
}

async function setupMember(db: Firestore, member: Member) {
  await db.collection('members').doc(member.docId).set(member);
  // Auto-create ACL
  for (const email of member.emails) {
    await db
      .collection('acl')
      .doc(email)
      .set({
        memberDocIds: [member.docId],
        isAdmin: false,
        schoolDocIds: [],
      });
  }
}

async function setupInstructor(
  db: Firestore,
  instructor: Member,
) {
  await db.collection('instructors').doc(instructor.docId).set(instructor);
  // Create Member Profile
  await setupMember(db, instructor);
  // Populate instructorIds in ACL
  for (const email of instructor.emails || []) {
    await db.collection('acl').doc(email).set(
      { instructorIds: [instructor.instructorId] },
      { merge: true }
    );
  }
}

async function setupStudentWithSifu(db: Firestore, student: Member) {
  // 1. Create Student Member
  await setupMember(db, student);

  // 2. Cache student data in Instructor's subcollection
  await db
    .collection('instructors')
    .doc(student.primaryInstructorId)
    .collection('members')
    .doc(student.docId)
    .set(student);
}

async function setupAdmin(db: Firestore, email: string) {
  await db.collection('acl').doc(email).set({
    isAdmin: true,
    memberDocIds: [],
    schoolDocIds: [],
  });
}

describe('Firestore Rules', () => {
  let testEnv: RulesTestEnvironment;
  // Unpatched authenticatedContext: does NOT default email_verified, so it can
  // build tokens whose email_verified claim is missing entirely.
  let rawAuthenticatedContext: RulesTestEnvironment['authenticatedContext'];

  beforeAll(async () => {
    // Load rules from the file
    const rules = fs.readFileSync('firestore.rules', 'utf8');
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        rules: rules,
        host: '127.0.0.1',
        port: 8080, // Default emulator port
      },
    });
    // Rules only trust verified emails; tokens with an email default to
    // email_verified: true unless a test sets it explicitly.
    rawAuthenticatedContext = defaultToVerifiedEmail(testEnv);
  });

  afterAll(async () => {
    await testEnv.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();

    // Setup basic data for testing permissions
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();

      // Admin Setup
      await setupAdmin(db, 'admin@ilc.com');

      await setupSchool(db, {
        docId: 'FirestoreDocID-school1',
        schoolId: 'SCH-001',
        ownerInstructorId: 'MEM-OWNER',
        ownerEmails: ['school_owner@ilc.com'],
        managerInstructorIds: ['MEM-MANAGER'],
        managerEmails: ['school_manager@ilc.com'],
      } as School);

      // Member 1 (Regular)
      await setupMember(db, {
        docId: 'FirestoreDocID-member1',
        memberId: 'MEM-001',
        emails: ['member1@ilc.com'],
        primarySchoolId: 'hq',
      } as Member);

      // Instructor 1 (Public Instructor)
      await setupInstructor(db, {
        docId: 'FirestoreDocID-instructor1',
        instructorId: 'INST-001',
        memberId: 'MEM-INST1',
        emails: ['instructor1@ilc.com'],
        name: 'Sifu Jones',
      } as Member);

      // Instructor 2
      await setupInstructor(db, {
        docId: 'FirestoreDocID-instructor2',
        instructorId: 'INST-002',
        memberId: 'MEM-INST2',
        emails: ['instructor2@ilc.com'],
        name: 'Sifu Smith',
      } as Member);

      // Member 2 (Student of Instructor 1, Managed by School 1)
      await setupStudentWithSifu(db, {
        docId: 'FirestoreDocID-student1',
        memberId: 'MEM-002',
        emails: ['student1@ilc.com'],
        primaryInstructorId: 'INST-001',
        primarySchoolDocId: 'FirestoreDocID-school1',
        primarySchoolId: 'SCH-001',
      } as Member);

      // Member 3 (Student of Instructor 2)
      await setupStudentWithSifu(db, {
        docId: 'FirestoreDocID-student2',
        memberId: 'MEM-003',
        emails: ['student2@ilc.com'],
        primaryInstructorId: 'INST-002',
        primarySchoolId: 'hq',
      } as Member);

      // Setup school manager/owner ACLs with schoolDocIds
      // School owner: school_owner@ilc.com manages FirestoreDocID-school1
      await db.collection('acl').doc('school_owner@ilc.com').set({
        memberDocIds: [],
        isAdmin: false,
        schoolDocIds: ['FirestoreDocID-school1'],
      });

      // School manager: school_manager@ilc.com manages FirestoreDocID-school1
      await db.collection('acl').doc('school_manager@ilc.com').set({
        memberDocIds: [],
        isAdmin: false,
        schoolDocIds: ['FirestoreDocID-school1'],
      });
    });
  });

  describe('Instructors Collection', () => {
    it('should allow anyone to read public instructor data', async () => {
      const publicDb = testEnv
        .authenticatedContext('user_id', { email: 'user@test.com' })
        .firestore();
      await assertSucceeds(
        publicDb
          .collection('instructors')
          .doc('FirestoreDocID-instructor1')
          .get(),
      );

      const unauthDb = testEnv.unauthenticatedContext().firestore();
      await assertSucceeds(
        unauthDb
          .collection('instructors')
          .doc('FirestoreDocID-instructor1')
          .get(),
      );
    });

    it('should deny writes to instructor data from client SDKs (even admins)', async () => {
      const db = testEnv
        .authenticatedContext('admin@ilc.com', { email: 'admin@ilc.com' })
        .firestore(); // Authorized as admin
      // Even admins cannot write via Client SDK to /instructors/ (it's managed by Cloud Functions)
      await assertFails(
        db
          .collection('instructors')
          .doc('FirestoreDocID-instructor1')
          .set({ foo: 'bar' }),
      );
    });

    // Sub-collection /instructors/{id}/members/{studentId}
    it('should allow instructor to read their own cached students', async () => {
      const db = testEnv
        .authenticatedContext('instructor1', { email: 'instructor1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db
          .collection('instructors')
          .doc('FirestoreDocID-instructor1')
          .collection('members')
          .doc('FirestoreDocID-student1')
          .get(),
      );
    });

    it('should deny instructor reading OTHER instructors cached students', async () => {
      const db = testEnv
        .authenticatedContext('instructor1', { email: 'instructor1@ilc.com' })
        .firestore();
      await assertFails(
        db
          .collection('instructors')
          .doc('FirestoreDocID-instructor2')
          .collection('members')
          .doc('FirestoreDocID-student2')
          .get(),
      );
    });
  });

  // Firebase Auth lets anyone create an email/password account for an email
  // they do not own (e.g. via the public REST API). Until that email is
  // verified the token's `email` claim must not grant any email-derived
  // identity: member ownership, /acl lookups, or admin.
  describe('Unverified email claims', () => {
    const unverifiedVariants: {
      label: string;
      db: (uid: string, email: string) => Firestore;
    }[] = [
      {
        label: 'email_verified: false',
        db: (uid, email) =>
          testEnv
            .authenticatedContext(uid, { email, email_verified: false })
            .firestore(),
      },
      {
        label: 'email_verified claim missing',
        db: (uid, email) =>
          rawAuthenticatedContext(uid, { email }).firestore(),
      },
    ];

    beforeEach(async () => {
      // A member doc linked ONLY via /acl/{email}.memberDocIds (its own
      // `emails` list does not contain linked@ilc.com).
      await testEnv.withSecurityRulesDisabled(async (context) => {
        await context
          .firestore()
          .collection('acl')
          .doc('linked@ilc.com')
          .set({
            memberDocIds: ['FirestoreDocID-student2'],
            isAdmin: false,
            schoolDocIds: [],
          });
      });
    });

    it('control: verified tokens are granted access', async () => {
      const ownerDb = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com', email_verified: true })
        .firestore();
      await assertSucceeds(
        ownerDb.collection('members').doc('FirestoreDocID-member1').get(),
      );
      const linkedDb = testEnv
        .authenticatedContext('linked', { email: 'linked@ilc.com', email_verified: true })
        .firestore();
      await assertSucceeds(
        linkedDb.collection('members').doc('FirestoreDocID-student2').get(),
      );
      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com', email_verified: true })
        .firestore();
      await assertSucceeds(adminDb.collection('statistics').doc('any').get());
    });

    for (const variant of unverifiedVariants) {
      describe(variant.label, () => {
        it('denies reading a member doc whose emails contain the token email', async () => {
          const db = variant.db('attacker', 'member1@ilc.com');
          await assertFails(
            db.collection('members').doc('FirestoreDocID-member1').get(),
          );
        });

        it('denies updating a member doc whose emails contain the token email', async () => {
          const db = variant.db('attacker', 'member1@ilc.com');
          await assertFails(
            db.collection('members').doc('FirestoreDocID-member1').update({
              phone: '123456',
              lastUpdated: serverTimestamp(),
            }),
          );
        });

        it('denies reading a member subcollection via the emails match', async () => {
          const db = variant.db('attacker', 'member1@ilc.com');
          await assertFails(
            db
              .collection('members')
              .doc('FirestoreDocID-member1')
              .collection('orders')
              .doc('any')
              .get(),
          );
        });

        it('denies reading a doc linked via /acl/{email}.memberDocIds', async () => {
          const db = variant.db('attacker', 'linked@ilc.com');
          await assertFails(
            db.collection('members').doc('FirestoreDocID-student2').get(),
          );
        });

        it('denies reading the /acl/{email} doc itself', async () => {
          const db = variant.db('attacker', 'linked@ilc.com');
          await assertFails(db.collection('acl').doc('linked@ilc.com').get());
        });

        it('denies admin-only access when /acl/{email}.isAdmin is true', async () => {
          const db = variant.db('attacker', 'admin@ilc.com');
          await assertFails(db.collection('statistics').doc('any').get());
          await assertFails(db.collection('system').doc('mail-secrets').get());
          await assertFails(
            db.collection('members').doc('FirestoreDocID-member1').get(),
          );
          await assertFails(
            db.collection('members').doc('FirestoreDocID-member1').update({
              notes: 'unverified admin',
              lastUpdated: serverTimestamp(),
            }),
          );
        });
      });
    }
  });

  describe('Members Collection', () => {
    // 1. Owner Access
    it('should allow a member to read their own doc', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore(); // docId vs uid mismatch? Rules don't check uid, they check email match in /acl/email
      await assertSucceeds(
        db.collection('members').doc('FirestoreDocID-member1').get(),
      );
    });

    it('should allow a member to update allowed fields on their own doc', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('members').doc('FirestoreDocID-member1').update({
          phone: '123456',
          lastUpdated: serverTimestamp(), // isValidEdit requires time check
        }),
      );
    });

    it('should deny a member updating restricted fields (e.g. isAdmin)', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('members').doc('FirestoreDocID-member1').update({
          isAdmin: true,
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny update if lastUpdated is missing or incorrect', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('members').doc('FirestoreDocID-member1').update({
          phone: '999999',
          // Missing lastUpdated: serverTimestamp()
        }),
      );
    });

    // 2. Cross-Member Access
    it('should deny a member reading someone elses doc', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('members').doc('FirestoreDocID-student1').get(),
      );
    });

    // 3. Admin Access
    it('should allow admin to read and write any member', async () => {
      const db = testEnv
        .authenticatedContext('admin_user', { email: 'admin@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('members').doc('FirestoreDocID-member1').get(),
      );
      await assertSucceeds(
        db.collection('members').doc('FirestoreDocID-member1').update({
          notes: 'Admin was here',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    // 4. School Manager Access (now uses ACL schoolDocIds)
    it('should allow school manager to read members of their school', async () => {
      const db = testEnv
        .authenticatedContext('owner_user', { email: 'school_owner@ilc.com' })
        .firestore(); // Owner
      await assertSucceeds(
        db.collection('members').doc('FirestoreDocID-student1').get(),
      );

      const db2 = testEnv
        .authenticatedContext('manager_user', {
          email: 'school_manager@ilc.com',
        })
        .firestore(); // Manager
      await assertSucceeds(
        db2.collection('members').doc('FirestoreDocID-student1').get(),
      );
    });

    it('should allow school manager to update restricted fields (e.g. notes) for members of their school', async () => {
      const db = testEnv
        .authenticatedContext('manager_user', {
          email: 'school_manager@ilc.com',
        })
        .firestore();
      // Rule: allow write: if isValidEdit() && (isAdmin() || isManagerOfMemberSchool());
      // This rule doesn't have field restrictions, unlike the owner update rule.
      await assertSucceeds(
        db.collection('members').doc('FirestoreDocID-student1').update({
          notes: 'Manager updated restricted field',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny school manager updating isAdmin on a member (CRIT-2)', async () => {
      const db = testEnv
        .authenticatedContext('manager_user', { email: 'school_manager@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('members').doc('FirestoreDocID-student1').update({
          isAdmin: true,
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny school manager updating memberId on a member', async () => {
      const db = testEnv
        .authenticatedContext('manager_user', { email: 'school_manager@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('members').doc('FirestoreDocID-student1').update({
          memberId: 'FORGED-ID',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny owner updating emails if authenticated email is removed (MED-2)', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('members').doc('FirestoreDocID-student1').update({
          emails: ['hijacked@ilc.com'],
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should allow owner updating emails if authenticated email is retained (MED-2)', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('members').doc('FirestoreDocID-student1').update({
          emails: ['student1@ilc.com', 'additional@ilc.com'],
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny owner updating restricted fields (e.g. notes)', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('members').doc('FirestoreDocID-student1').update({
          notes: 'I am trying to change my notes',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny school manager to create a member (must be done by admin or function)', async () => {
      const db = testEnv
        .authenticatedContext('manager_user', {
          email: 'school_manager@ilc.com',
        })
        .firestore();
      await assertFails(
        db
          .collection('members')
          .doc('new-student')
          .set({
            memberId: 'MEM-NEW',
            primarySchoolId: 'FirestoreDocID-school1',
            emails: ['new@test.com'],
            lastUpdated: serverTimestamp(),
          }),
      );
    });

    it('should deny school manager accessing members NOT in their school', async () => {
      const db = testEnv
        .authenticatedContext('manager_user', {
          email: 'school_manager@ilc.com',
        })
        .firestore();
      await assertFails(
        db.collection('members').doc('FirestoreDocID-member1').get(),
      ); // member1 is in 'hq'
    });

    it('should allow admin to delete a member', async () => {
      const db = testEnv
        .authenticatedContext('admin_user', { email: 'admin@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('members').doc('FirestoreDocID-member1').delete(),
      );
    });

    it('should deny non-admin to delete a member', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('members').doc('FirestoreDocID-member1').delete(),
      );
    });
  });

  describe('Schools Collection', () => {
    it('should allow anyone to read schools', async () => {
      const db = testEnv.unauthenticatedContext().firestore();
      await assertSucceeds(
        db.collection('schools').doc('FirestoreDocID-school1').get(),
      );
    });

    it('should allow school owner to update allowed fields', async () => {
      const db = testEnv
        .authenticatedContext('school_owner', {
          email: 'school_owner@ilc.com',
        })
        .firestore();
      await assertSucceeds(
        db.collection('schools').doc('FirestoreDocID-school1').update({
          schoolWebsite: 'https://new-website.com',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny school owner updating restricted fields', async () => {
      const db = testEnv
        .authenticatedContext('school_owner', {
          email: 'school_owner@ilc.com',
        })
        .firestore();
      await assertFails(
        db.collection('schools').doc('FirestoreDocID-school1').update({
          schoolId: 'NEW-ID',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should allow school manager to update allowed fields', async () => {
      const db = testEnv
        .authenticatedContext('school_manager', {
          email: 'school_manager@ilc.com',
        })
        .firestore();
      await assertSucceeds(
        db.collection('schools').doc('FirestoreDocID-school1').update({
          schoolAddress: '123 New St',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should allow school manager to update public profile and cover image URLs including original URLs', async () => {
      const db = testEnv
        .authenticatedContext('school_manager', {
          email: 'school_manager@ilc.com',
        })
        .firestore();
      await assertSucceeds(
        db.collection('schools').doc('FirestoreDocID-school1').update({
          publicProfileImageUrl: 'https://example.com/school_profile.jpg',
          publicProfileImageThumbUrl: 'https://example.com/school_thumb.jpg',
          publicProfileImageOriginalUrl:
            'https://example.com/school_profile_original.jpg',
          publicCoverImageUrl: 'https://example.com/school_cover.jpg',
          publicCoverImageOriginalUrl:
            'https://example.com/school_cover_original.jpg',
          publicBioMarkdown: 'Welcome to our school.',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should allow admin to write (create) a school', async () => {
      const db = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('schools').doc('new-school').set({
          schoolId: 'SCH-NEW',
          schoolName: 'New School',
          ownerEmail: 'owner@new.com',
          managerEmails: [],
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny non-admin to write (create) a school', async () => {
      const db = testEnv
        .authenticatedContext('user', { email: 'user@test.com' })
        .firestore();
      await assertFails(
        db.collection('schools').doc('new-school').set({
          schoolId: 'SCH-NEW',
          schoolName: 'New School',
          lastUpdated: serverTimestamp(),
        }),
      );
    });
  });

  describe('ACL Collection', () => {
    it('should allow user to read their own ACL', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertSucceeds(db.collection('acl').doc('member1@ilc.com').get());
    });

    it('should deny user to read someone elses ACL', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertFails(db.collection('acl').doc('instructor1@ilc.com').get());
    });

    it('should allow admin to read and write any ACL', async () => {
      const db = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      await assertSucceeds(db.collection('acl').doc('member1@ilc.com').get());
      await assertSucceeds(
        db.collection('acl').doc('member1@ilc.com').update({
          isAdmin: true,
        }),
      );
    });

    it('should deny non-admin to write to ACL', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('acl').doc('member1@ilc.com').update({
          isAdmin: true,
        }),
      );
    });
  });

  describe('School Members Subcollection', () => {
    beforeEach(async () => {
      // Setup a cached member in a school
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();
        await db
          .collection('schools')
          .doc('FirestoreDocID-school1')
          .collection('members')
          .doc('FirestoreDocID-student1')
          .set({
            memberId: 'MEM-002',
          });
      });
    });

    it('should allow school manager to read members in their school subcollection', async () => {
      const db = testEnv
        .authenticatedContext('school_manager', {
          email: 'school_manager@ilc.com',
        })
        .firestore();
      await assertSucceeds(
        db
          .collection('schools')
          .doc('FirestoreDocID-school1')
          .collection('members')
          .doc('FirestoreDocID-student1')
          .get(),
      );
    });

    it('should deny others from reading school members subcollection', async () => {
      const db = testEnv
        .authenticatedContext('other_user', { email: 'other@test.com' })
        .firestore();
      await assertFails(
        db
          .collection('schools')
          .doc('FirestoreDocID-school1')
          .collection('members')
          .doc('FirestoreDocID-student1')
          .get(),
      );
    });
  });

  describe('Events Collection', () => {
    beforeEach(async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();
        await db.collection('events').doc('test-event').set({
          title: 'Test Event',
          status: 'proposed',
          ownerDocId: 'FirestoreDocID-member1',
          ownerEmails: ['member1@ilc.com'],
          managerDocIds: ['FirestoreDocID-instructor1'],
          managerEmails: ['instructor1@ilc.com'],
        });
      });
    });

    it('should allow event owner to update their proposed event with serverTimestamp', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('events').doc('test-event').update({
          title: 'Updated Event',
          status: 'proposed',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny event owner from updating without serverTimestamp', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('events').doc('test-event').update({
          title: 'Updated Event Without Timestamp',
          status: 'proposed',
        }),
      );
    });

    it('should allow event manager to update the event', async () => {
      const db = testEnv
        .authenticatedContext('instructor1', { email: 'instructor1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('events').doc('test-event').update({
          title: 'Updated by manager',
          status: 'proposed',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny non-owner/manager from updating event', async () => {
      const db = testEnv
        .authenticatedContext('other_user', { email: 'other@test.com' })
        .firestore();
      await assertFails(
        db.collection('events').doc('test-event').update({
          title: 'Hacked!',
          status: 'proposed',
        }),
      );
    });

    it('should allow event owner to delete a proposed event', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('events').doc('test-event').delete(),
      );
    });

    it('should allow event owner to change status to cancelled', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('events').doc('test-event').update({
          title: 'Test Event',
          status: 'cancelled',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny event owner from changing status to listed', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('events').doc('test-event').update({
          title: 'Test Event',
          status: 'listed',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny non-owner from changing status to cancelled', async () => {
      const db = testEnv
        .authenticatedContext('other_user', { email: 'other@test.com' })
        .firestore();
      await assertFails(
        db.collection('events').doc('test-event').update({
          status: 'cancelled',
          lastUpdated: serverTimestamp(),
        }),
      );
    });
  });

  describe('Blog Posts Collections', () => {
    it('should allow anyone logged in to read members blog posts', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertSucceeds(db.collection('members-post').doc('post1').get());
    });

    it('should allow instructors to read instructors blog posts', async () => {
      const db = testEnv
        .authenticatedContext('instructor1', { email: 'instructor1@ilc.com' })
        .firestore();
      await assertSucceeds(db.collection('instructors-post').doc('post1').get());
    });

    it('should deny non-instructors from reading instructors blog posts', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertFails(db.collection('instructors-post').doc('post1').get());
    });

    it('should allow unauthenticated users to read articles posts', async () => {
      const db = testEnv.unauthenticatedContext().firestore();
      await assertSucceeds(db.collection('articles-post').doc('article1').get());
    });

    it('should allow authenticated users to read articles posts', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertSucceeds(db.collection('articles-post').doc('article1').get());
    });

    it('should deny non-admin from writing to articles posts', async () => {
      const db = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      await assertFails(db.collection('articles-post').doc('article1').set({ title: 'Test' }));
    });

    it('should allow admin to write to articles posts', async () => {
      const db = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      await assertSucceeds(db.collection('articles-post').doc('article1').set({ title: 'Test' }));
    });
  });

  describe('Gradings Collection', () => {
    beforeEach(async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();
        await db.collection('gradings').doc('grading-1').set({
          gradingInstructorId: 'INST-001',
          gradingManagerIds: [],
          studentMemberDocId: 'FirestoreDocID-student1',
          schoolId: 'SCH-001',
          schoolDocId: 'FirestoreDocID-school1',
          status: 'pending',
          lastUpdated: new Date(),
        });
      });
    });

    it('should allow school manager to read gradings in their school', async () => {
      const db = testEnv
        .authenticatedContext('school_manager', {
          email: 'school_manager@ilc.com',
        })
        .firestore();
      await assertSucceeds(
        db.collection('gradings').doc('grading-1').get(),
      );
    });

    it('should deny non-manager from reading gradings of a school', async () => {
      const db = testEnv
        .authenticatedContext('other_user', { email: 'other@test.com' })
        .firestore();
      await assertFails(
        db.collection('gradings').doc('grading-1').get(),
      );
    });

    it('should allow grading instructor to update gradingEventDocId', async () => {
      const db = testEnv
        .authenticatedContext('instructor1', { email: 'instructor1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('gradings').doc('grading-1').update({
          gradingEventDocId: 'event-doc-123',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should allow student to update gradingEventDocId on their own grading', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('gradings').doc('grading-1').update({
          gradingEventDocId: 'event-doc-456',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny student from updating the event once the grading is accepted', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        await context
          .firestore()
          .collection('gradings')
          .doc('grading-1')
          .update({ status: 'awaiting-instructor-grading' });
      });
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('gradings').doc('grading-1').update({
          gradingEventDocId: 'event-doc-789',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny student from self-promoting grading status to passed before acceptance (CRIT-1)', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('gradings').doc('grading-1').update({
          status: 'passed',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should allow student to update grading status to awaiting-instructor-acceptance before acceptance', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('gradings').doc('grading-1').update({
          status: 'awaiting-instructor-acceptance',
          // Non-admin status changes must stamp the caller's own member docId.
          statusChangedByMemberDocId: 'FirestoreDocID-student1',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny student from updating grading status once accepted (CRIT-1)', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        await context
          .firestore()
          .collection('gradings')
          .doc('grading-1')
          .update({ status: 'awaiting-instructor-grading' });
      });
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('gradings').doc('grading-1').update({
          status: 'passed',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should still allow a grading manager to update the event after acceptance', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        await context
          .firestore()
          .collection('gradings')
          .doc('grading-1')
          .update({ status: 'passed' });
      });
      const db = testEnv
        .authenticatedContext('instructor1', { email: 'instructor1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('gradings').doc('grading-1').update({
          gradingEventDocId: 'event-doc-789',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should still allow the student to update their own notes after acceptance', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        await context
          .firestore()
          .collection('gradings')
          .doc('grading-1')
          .update({ status: 'awaiting-instructor-grading' });
      });
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('gradings').doc('grading-1').update({
          studentNotes: 'Looking forward to it',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should allow a grading manager listed in gradingManagerIds to update', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        await context
          .firestore()
          .collection('gradings')
          .doc('grading-1')
          .update({ gradingManagerIds: ['INST-002'] });
      });
      const db = testEnv
        .authenticatedContext('instructor2', { email: 'instructor2@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('gradings').doc('grading-1').update({
          resultNotes: 'Well done',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should allow a grading manager to update the payment status', async () => {
      const db = testEnv
        .authenticatedContext('instructor1', { email: 'instructor1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db.collection('gradings').doc('grading-1').update({
          paymentStatus: 'not-yet-paid',
          paymentNote: 'awaiting bank transfer',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny a student from updating the payment status', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('gradings').doc('grading-1').update({
          paymentStatus: 'not-yet-paid',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny instructor from updating admin-only field orderId', async () => {
      const db = testEnv
        .authenticatedContext('instructor1', { email: 'instructor1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('gradings').doc('grading-1').update({
          orderId: 'order-999',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    it('should deny student from updating admin-only field orderId', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(
        db.collection('gradings').doc('grading-1').update({
          orderId: 'order-999',
          lastUpdated: serverTimestamp(),
        }),
      );
    });

    describe('Status actor (statusChangedByMemberDocId) cannot be forged', () => {
      // onGradingUpdate trusts statusChangedByMemberDocId (admin exemption,
      // self-promotion and unpaid-request guards), so non-admins may only
      // stamp their own member docId when status or the actor changes.
      const instructor1 = () =>
        testEnv
          .authenticatedContext('instructor1', { email: 'instructor1@ilc.com' })
          .firestore();
      const student1 = () =>
        testEnv
          .authenticatedContext('student1', { email: 'student1@ilc.com' })
          .firestore();

      // Simulate a prior status change made by an admin, leaving a stale actor.
      async function stampStaleAdminActor() {
        await testEnv.withSecurityRulesDisabled(async (context) => {
          await context
            .firestore()
            .collection('gradings')
            .doc('grading-1')
            .update({
              status: 'awaiting-instructor-acceptance',
              statusChangedByMemberDocId: 'FirestoreDocID-admin',
              statusChangedByName: 'Admin',
            });
        });
      }

      it('allows a manager status change stamped with their own docId', async () => {
        await assertSucceeds(
          instructor1().collection('gradings').doc('grading-1').update({
            status: 'awaiting-instructor-grading',
            statusChangedByMemberDocId: 'FirestoreDocID-instructor1',
            statusChangedByName: 'Sifu Jones',
            lastUpdated: serverTimestamp(),
          }),
        );
      });

      it("denies a manager status change stamped with another member's (admin's) docId", async () => {
        await assertFails(
          instructor1().collection('gradings').doc('grading-1').update({
            status: 'passed',
            statusChangedByMemberDocId: 'FirestoreDocID-admin',
            statusChangedByName: 'Admin',
            lastUpdated: serverTimestamp(),
          }),
        );
      });

      it('denies a manager status change that leaves a stale other-member actor untouched', async () => {
        await stampStaleAdminActor();
        await assertFails(
          instructor1().collection('gradings').doc('grading-1').update({
            status: 'awaiting-instructor-grading',
            lastUpdated: serverTimestamp(),
          }),
        );
      });

      it('denies a manager status change with an empty actor', async () => {
        await assertFails(
          instructor1().collection('gradings').doc('grading-1').update({
            status: 'awaiting-instructor-grading',
            statusChangedByMemberDocId: '',
            statusChangedByName: '',
            lastUpdated: serverTimestamp(),
          }),
        );
      });

      it('allows a manager non-status edit (notes) with a stale actor untouched', async () => {
        await stampStaleAdminActor();
        await assertSucceeds(
          instructor1().collection('gradings').doc('grading-1').update({
            notes: 'Bring a uniform',
            lastUpdated: serverTimestamp(),
          }),
        );
      });

      it('denies a manager changing only the actor field to someone else', async () => {
        await assertFails(
          instructor1().collection('gradings').doc('grading-1').update({
            statusChangedByMemberDocId: 'FirestoreDocID-admin',
            lastUpdated: serverTimestamp(),
          }),
        );
      });

      it('allows a student request (-> awaiting-instructor-acceptance) stamped with their own docId', async () => {
        await assertSucceeds(
          student1().collection('gradings').doc('grading-1').update({
            status: 'awaiting-instructor-acceptance',
            statusChangedByMemberDocId: 'FirestoreDocID-student1',
            statusChangedByName: 'Student One',
            lastUpdated: serverTimestamp(),
          }),
        );
      });

      it('denies a student request stamped with another docId', async () => {
        await assertFails(
          student1().collection('gradings').doc('grading-1').update({
            status: 'awaiting-instructor-acceptance',
            statusChangedByMemberDocId: 'FirestoreDocID-instructor1',
            statusChangedByName: 'Sifu Jones',
            lastUpdated: serverTimestamp(),
          }),
        );
      });

      it('denies a student changing the actor field to someone else after acceptance', async () => {
        await testEnv.withSecurityRulesDisabled(async (context) => {
          await context
            .firestore()
            .collection('gradings')
            .doc('grading-1')
            .update({ status: 'awaiting-instructor-grading' });
        });
        await assertFails(
          student1().collection('gradings').doc('grading-1').update({
            statusChangedByMemberDocId: 'FirestoreDocID-admin',
            lastUpdated: serverTimestamp(),
          }),
        );
      });

      it('still allows an admin to write any actor', async () => {
        const db = testEnv
          .authenticatedContext('admin', { email: 'admin@ilc.com' })
          .firestore();
        await assertSucceeds(
          db.collection('gradings').doc('grading-1').update({
            status: 'passed',
            statusChangedByMemberDocId: 'FirestoreDocID-instructor1',
            statusChangedByName: 'Sifu Jones',
            lastUpdated: serverTimestamp(),
          }),
        );
      });
    });

    describe('Event-linked grading managers', () => {
      // member1 (a non-instructor) owns/manages the event; grading-2 is the
      // grading linked to that event.
      beforeEach(async () => {
        await testEnv.withSecurityRulesDisabled(async (context) => {
          const db = context.firestore();
          await db.collection('events').doc('event-linked').set({
            title: 'Spring Gathering',
            ownerDocId: 'FirestoreDocID-member1',
            managerDocIds: ['FirestoreDocID-instructor2'],
            status: 'listed',
          });
          await db.collection('gradings').doc('grading-2').set({
            gradingInstructorId: 'INST-001',
            gradingManagerIds: [],
            studentMemberDocId: 'FirestoreDocID-student2',
            schoolId: '',
            schoolDocId: '',
            status: 'awaiting-instructor-acceptance',
            gradingEventDocId: 'event-linked',
            lastUpdated: new Date(),
          });
        });
      });

      it('should allow the event owner (non-instructor) to read a linked grading', async () => {
        const db = testEnv
          .authenticatedContext('member1', { email: 'member1@ilc.com' })
          .firestore();
        await assertSucceeds(db.collection('gradings').doc('grading-2').get());
      });

      it('should allow an event manager to read a linked grading', async () => {
        const db = testEnv
          .authenticatedContext('instructor2', { email: 'instructor2@ilc.com' })
          .firestore();
        await assertSucceeds(db.collection('gradings').doc('grading-2').get());
      });

      it('should allow the event owner to accept and record who changed the status', async () => {
        const db = testEnv
          .authenticatedContext('member1', { email: 'member1@ilc.com' })
          .firestore();
        await assertSucceeds(
          db.collection('gradings').doc('grading-2').update({
            status: 'awaiting-instructor-grading',
            instructorAcceptedDate: '2026-06-07',
            acceptedByMemberDocId: 'FirestoreDocID-member1',
            acceptedByName: 'Test Member 1',
            statusChangedByMemberDocId: 'FirestoreDocID-member1',
            statusChangedByName: 'Test Member 1',
            lastUpdated: serverTimestamp(),
          }),
        );
      });

      it('should deny event owner access once the grading is unlinked from the event', async () => {
        await testEnv.withSecurityRulesDisabled(async (context) => {
          await context
            .firestore()
            .collection('gradings')
            .doc('grading-2')
            .update({ gradingEventDocId: '' });
        });
        const db = testEnv
          .authenticatedContext('member1', { email: 'member1@ilc.com' })
          .firestore();
        await assertFails(db.collection('gradings').doc('grading-2').get());
      });

      it('should deny an unrelated member from reading a linked grading', async () => {
        const db = testEnv
          .authenticatedContext('other_user', { email: 'other@test.com' })
          .firestore();
        await assertFails(db.collection('gradings').doc('grading-2').get());
      });
    });
  });

  describe('Member Notifications Subcollection', () => {
    beforeEach(async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();
        // Setup a notification for student1
        await db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('notifications')
          .doc('notif-1')
          .set({
            markdown: 'Welcome student 1!',
            createdAt: new Date().toISOString(),
            dismissed: false,
            kind: 'GradingRequestAccepted',
            data: {
              gradingDocId: 'grading-1',
              level: 'Student 1',
            },
          });
      });
    });

    it('should allow member to read their own notifications', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('notifications')
          .doc('notif-1')
          .get(),
      );
    });

    it('should deny member from reading someone elses notifications', async () => {
      const db = testEnv
        .authenticatedContext('student2', { email: 'student2@ilc.com' })
        .firestore();
      await assertFails(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('notifications')
          .doc('notif-1')
          .get(),
      );
    });

    it('should allow member to update dismissed field on their own notification', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('notifications')
          .doc('notif-1')
          .update({
            dismissed: true,
          }),
      );
    });

    it('should allow member to refresh markdown/data on their own notification (reconciliation)', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('notifications')
          .doc('notif-1')
          .update({
            markdown: 'Refreshed content',
            data: { blogPath: 'members-post', blogPostId: 'src-1' },
            dismissed: true,
          }),
      );
    });

    it('should deny member from updating immutable notification fields (createdAt)', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('notifications')
          .doc('notif-1')
          .update({
            createdAt: new Date().toISOString(),
          }),
      );
    });

    it('should allow member to update kind during reconciliation', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('notifications')
          .doc('notif-1')
          .update({
            kind: 'ManualOrderFulfilled',
          }),
      );
    });

    it('should allow member to create a notification under their own document', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('notifications')
          .doc('new-notif')
          .set({
            markdown: 'Attempt',
            createdAt: new Date().toISOString(),
            dismissed: false,
            kind: 'BlogPost',
          }),
      );
    });

    it('should allow member to delete their own notification', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('notifications')
          .doc('notif-1')
          .delete(),
      );
    });

    it('should deny member from deleting someone elses notification', async () => {
      const db = testEnv
        .authenticatedContext('student2', { email: 'student2@ilc.com' })
        .firestore();
      await assertFails(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('notifications')
          .doc('notif-1')
          .delete(),
      );
    });

    it('should allow admin to perform all actions on notifications', async () => {
      const db = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      await assertSucceeds(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('notifications')
          .doc('notif-1')
          .get(),
      );
      await assertSucceeds(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('notifications')
          .doc('admin-created')
          .set({
            markdown: 'Admin alert',
            createdAt: new Date().toISOString(),
            dismissed: false,
            kind: 'BlogPost',
            data: {
              blogPath: '/members-post',
              blogCategory: 'members',
              lastSeenDateStr: '2026-05-14T12:00:00Z',
            },
          }),
      );
      await assertSucceeds(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('notifications')
          .doc('notif-1')
          .delete(),
      );
    });

    it('should allow member to update their own notificationSettings on their member document', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .update({
            lastUpdated: serverTimestamp(),
            notificationSettings: {
              pushEnabled: { GradingRequestAccepted: false },
              homeEnabled: { BlogPost: true },
            },
          }),
      );
    });

    it('should allow member to update their own public profile media and bio', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .update({
            lastUpdated: serverTimestamp(),
            publicProfileImageUrl: 'https://example.com/profile_large.jpg',
            publicProfileImageThumbUrl: 'https://example.com/profile_thumb.jpg',
            publicProfileImageOriginalUrl:
              'https://example.com/profile_original.jpg',
            publicCoverImageUrl: 'https://example.com/cover.jpg',
            publicCoverImageOriginalUrl:
              'https://example.com/cover_original.jpg',
            publicBioMarkdown: 'I train for **health** and mindfulness.',
          }),
      );
    });

    it('should allow school manager of member school to update member public profile and cover original URLs', async () => {
      const db = testEnv
        .authenticatedContext('school_manager', {
          email: 'school_manager@ilc.com',
        })
        .firestore();
      await assertSucceeds(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .update({
            lastUpdated: serverTimestamp(),
            publicProfileImageUrl: 'https://example.com/profile_large.jpg',
            publicProfileImageThumbUrl: 'https://example.com/profile_thumb.jpg',
            publicProfileImageOriginalUrl:
              'https://example.com/profile_original.jpg',
            publicCoverImageUrl: 'https://example.com/cover.jpg',
            publicCoverImageOriginalUrl:
              'https://example.com/cover_original.jpg',
            publicBioMarkdown: 'Updated bio by school manager.',
          }),
      );
    });
  });

  describe('Uploads / Materials Subcollection', () => {
    it('should allow a member to create, read, update, and delete their own uploads', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();

      const uploadRef = db
        .collection('members')
        .doc('FirestoreDocID-student1')
        .collection('uploads')
        .doc('test-upload-1');

      // Create
      await assertSucceeds(
        uploadRef.set({
          memberDocId: 'FirestoreDocID-student1',
          name: 'Video 1.mp4',
          contentType: 'video/mp4',
          size: 1024,
          url: 'https://storage/v1.mp4',
          date: '2026-05-01',
          location: 'New York',
          eventDocId: '',
          notes: 'Test notes',
        }),
      );

      // Read
      await assertSucceeds(uploadRef.get());

      // Update
      await assertSucceeds(
        uploadRef.update({
          name: 'Video 1 Renamed.mp4',
          location: 'Brooklyn, NY',
        }),
      );

      // Delete
      await assertSucceeds(uploadRef.delete());
    });

    it('should deny another member from reading or writing a private upload', async () => {
      // First create upload with admin context
      await testEnv.withSecurityRulesDisabled(async (adminContext) => {
        await adminContext
          .firestore()
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('uploads')
          .doc('secret-upload')
          .set({
            memberDocId: 'FirestoreDocID-student1',
            name: 'Private Video.mp4',
            eventDocId: '',
          });
      });

      const otherDb = testEnv
        .authenticatedContext('student2', { email: 'student2@ilc.com' })
        .firestore();

      const secretRef = otherDb
        .collection('members')
        .doc('FirestoreDocID-student1')
        .collection('uploads')
        .doc('secret-upload');

      // Deny read
      await assertFails(secretRef.get());

      // Deny write
      await assertFails(secretRef.update({ name: 'Hacked' }));
      await assertFails(secretRef.delete());
    });

    it('should allow admin to read, update, and delete any upload', async () => {
      await testEnv.withSecurityRulesDisabled(async (adminContext) => {
        await adminContext
          .firestore()
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('uploads')
          .doc('admin-test-upload')
          .set({
            memberDocId: 'FirestoreDocID-student1',
            name: 'Instructor Material.mp4',
            eventDocId: '',
          });
      });

      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();

      const uploadRef = adminDb
        .collection('members')
        .doc('FirestoreDocID-student1')
        .collection('uploads')
        .doc('admin-test-upload');

      await assertSucceeds(uploadRef.get());
      await assertSucceeds(uploadRef.update({ name: 'Admin Edited' }));
      await assertSucceeds(uploadRef.delete());

      // Collection group query
      await assertSucceeds(adminDb.collectionGroup('uploads').get());
    });
  });

  describe('Member Orders & Subscriptions Subcollection', () => {
    beforeEach(async () => {
      await testEnv.withSecurityRulesDisabled(async (adminContext) => {
        await adminContext
          .firestore()
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('orders')
          .doc('order-1')
          .set({
            docId: 'order-1',
            orderDocId: 'order-1',
            memberDocId: 'FirestoreDocID-student1',
            memberId: 'US001',
            orderKind: 'stripe',
            orderType: 'renewal',
            date: '2026-05-15',
            amountTotal: 8500,
            currency: 'usd',
            paymentStatus: 'paid',
            fulfillmentStatus: 'fulfilled',
            description: 'Annual Membership Renewal',
            lineItems: [],
          });
      });
    });

    it('should allow member to read their own order subcollection docs', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();

      const orderRef = db
        .collection('members')
        .doc('FirestoreDocID-student1')
        .collection('orders')
        .doc('order-1');

      await assertSucceeds(orderRef.get());
    });

    it('should deny a different member from reading someone elses orders', async () => {
      const otherDb = testEnv
        .authenticatedContext('student2', { email: 'student2@ilc.com' })
        .firestore();

      const orderRef = otherDb
        .collection('members')
        .doc('FirestoreDocID-student1')
        .collection('orders')
        .doc('order-1');

      await assertFails(orderRef.get());
    });

    it('should deny members from directly writing or modifying orders', async () => {
      const db = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();

      const orderRef = db
        .collection('members')
        .doc('FirestoreDocID-student1')
        .collection('orders')
        .doc('order-1');

      await assertFails(orderRef.update({ amountTotal: 0 }));
      await assertFails(orderRef.delete());
      await assertFails(
        db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('orders')
          .doc('order-2')
          .set({ amountTotal: 100 }),
      );
    });

    it('should allow admin to read and write member orders', async () => {
      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();

      const orderRef = adminDb
        .collection('members')
        .doc('FirestoreDocID-student1')
        .collection('orders')
        .doc('order-1');

      await assertSucceeds(orderRef.get());
      await assertSucceeds(orderRef.update({ paymentStatus: 'refunded' }));
      await assertSucceeds(orderRef.delete());
    });
  });

  describe('System Collection & Deletions', () => {
    beforeEach(async () => {
      await testEnv.withSecurityRulesDisabled(async (adminContext) => {
        const db = adminContext.firestore();
        await db.collection('system').doc('counters').set({
          memberIdCounters: { US: 100 },
          instructorIdCounter: 100,
          schoolIdCounter: 100,
        });
        await db.collection('system').doc('country-codes').set({
          codes: [{ id: 'US', name: 'United States' }],
        });
        await db.collection('system').doc('email-templates').set({
          templates: {},
        });
        await db.collection('system').doc('stripe-products').set({
          products: [],
          lastRefreshed: '2026-01-01T00:00:00.000Z',
          source: 'schedule',
        });
        await db.collection('system').doc('deletions').collection('schools').doc('deleted-sch-1').set({
          deletedAt: new Date().toISOString(),
        });
        await db.collection('system').doc('deletions').collection('products').doc('deleted-prod-1').set({
          deletedAt: new Date().toISOString(),
        });
        await db.collection('system').doc('deletions').collection('members').doc('deleted-mem-1').set({
          deletedAt: new Date().toISOString(),
        });
      });
    });

    it('should allow anyone (including unauthenticated) to read country-codes', async () => {
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      await assertSucceeds(unauthDb.collection('system').doc('country-codes').get());

      const memberDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(memberDb.collection('system').doc('country-codes').get());
    });

    it('should allow admin to write country-codes, but deny non-admin', async () => {
      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      await assertSucceeds(
        adminDb.collection('system').doc('country-codes').update({
          codes: [{ id: 'CA', name: 'Canada' }],
        }),
      );

      const memberDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(
        memberDb.collection('system').doc('country-codes').update({
          codes: [{ id: 'MX', name: 'Mexico' }],
        }),
      );
    });

    it('should allow anyone (including unauthenticated) to read stripe-products', async () => {
      // The purchase pages show their price structure before anyone signs in,
      // so a signed-out visitor must be able to read the cached catalogue.
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      await assertSucceeds(
        unauthDb.collection('system').doc('stripe-products').get(),
      );

      const memberDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(
        memberDb.collection('system').doc('stripe-products').get(),
      );
    });

    it('should allow admin to write stripe-products, but deny non-admin', async () => {
      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      await assertSucceeds(
        adminDb.collection('system').doc('stripe-products').update({
          lastRefreshed: '2026-02-01T00:00:00.000Z',
        }),
      );

      // A member must not be able to rewrite the prices shown to everyone.
      const memberDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(
        memberDb.collection('system').doc('stripe-products').update({
          products: [],
        }),
      );
    });

    it('should allow admin to read and write system/counters', async () => {
      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      await assertSucceeds(adminDb.collection('system').doc('counters').get());
      await assertSucceeds(
        adminDb.collection('system').doc('counters').update({
          instructorIdCounter: 101,
        }),
      );
    });

    it('should deny non-admin (member or unauthenticated) from reading or writing system/counters', async () => {
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      await assertFails(unauthDb.collection('system').doc('counters').get());
      await assertFails(
        unauthDb.collection('system').doc('counters').set({ instructorIdCounter: 999 }),
      );

      const memberDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(memberDb.collection('system').doc('counters').get());
      await assertFails(
        memberDb.collection('system').doc('counters').update({ instructorIdCounter: 999 }),
      );
    });

    it('should allow admin to read and write system/email-templates, but deny non-admin', async () => {
      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      await assertSucceeds(adminDb.collection('system').doc('email-templates').get());

      const memberDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(memberDb.collection('system').doc('email-templates').get());
    });

    it('should deny non-admin from reading or writing /system/mail-secrets (CRIT-4)', async () => {
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      await assertFails(unauthDb.collection('system').doc('mail-secrets').get());
      await assertFails(unauthDb.collection('system').doc('mail-secrets').set({ unsubscribeSecret: 'forged' }));

      const memberDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(memberDb.collection('system').doc('mail-secrets').get());
      await assertFails(memberDb.collection('system').doc('mail-secrets').set({ unsubscribeSecret: 'forged' }));
    });

    it('should allow admin to read and write /system/mail-secrets', async () => {
      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      await assertSucceeds(
        adminDb.collection('system').doc('mail-secrets').set({
          unsubscribeSecret: 'test-secret-12345',
        }),
      );
      await assertSucceeds(adminDb.collection('system').doc('mail-secrets').get());
    });

    it('should allow anyone to read /system/mail-settings', async () => {
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      await assertSucceeds(unauthDb.collection('system').doc('mail-settings').get());

      const memberDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(memberDb.collection('system').doc('mail-settings').get());
    });

    it('should allow anyone to read deletions for public collections (instructors, schools, events, products)', async () => {
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      await assertSucceeds(
        unauthDb
          .collection('system')
          .doc('deletions')
          .collection('schools')
          .doc('deleted-sch-1')
          .get(),
      );
      await assertSucceeds(
        unauthDb
          .collection('system')
          .doc('deletions')
          .collection('products')
          .doc('deleted-prod-1')
          .get(),
      );
    });

    it('should deny non-admin from reading deletions for private collections (e.g. members)', async () => {
      const memberDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(
        memberDb
          .collection('system')
          .doc('deletions')
          .collection('members')
          .doc('deleted-mem-1')
          .get(),
      );

      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      await assertSucceeds(
        adminDb
          .collection('system')
          .doc('deletions')
          .collection('members')
          .doc('deleted-mem-1')
          .get(),
      );
    });
  });

  describe('Video on Demand (VOD) and Grants Rules', () => {
    beforeEach(async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();

        // Setup a published video and an unpublished draft video
        await db.collection('videos').doc('video-pub').set({
          title: 'Published Video',
          isPublished: true,
          accessTier: 'public',
        });
        await db.collection('videos').doc('video-draft').set({
          title: 'Draft Video',
          isPublished: false,
          accessTier: 'members_only',
        });

        // Setup a video grant for student1
        await db
          .collection('members')
          .doc('FirestoreDocID-student1')
          .collection('videoGrants')
          .doc('video-pub')
          .set({
            videoId: 'video-pub',
            memberDocId: 'FirestoreDocID-student1',
            grantKind: 'stripe_purchase',
          });

        // Setup global video_grant
        await db.collection('video_grants').doc('grant-1').set({
          videoId: 'video-pub',
          memberDocId: 'FirestoreDocID-student1',
          memberEmail: 'student1@ilc.com',
        });
      });
    });

    it('should allow anyone to read published videos in /videos', async () => {
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      await assertSucceeds(unauthDb.collection('videos').doc('video-pub').get());

      const userDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertSucceeds(userDb.collection('videos').doc('video-pub').get());
    });

    it('should deny non-admins from reading unpublished draft videos', async () => {
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      await assertFails(unauthDb.collection('videos').doc('video-draft').get());

      const userDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(userDb.collection('videos').doc('video-draft').get());
    });

    it('should allow admin to read and write all videos', async () => {
      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      await assertSucceeds(adminDb.collection('videos').doc('video-draft').get());
      await assertSucceeds(
        adminDb.collection('videos').doc('video-new').set({
          title: 'New Admin Video',
          isPublished: true,
        }),
      );
    });

    it('should deny non-admins from writing to /videos', async () => {
      const userDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      await assertFails(
        userDb.collection('videos').doc('video-pub').update({ title: 'Hacked' }),
      );
      await assertFails(
        userDb.collection('videos').doc('video-new').set({ title: 'Forbidden' }),
      );
    });

    it('should allow member to read own videoGrants and deny others', async () => {
      const ownerDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      const otherDb = testEnv
        .authenticatedContext('student2', { email: 'student2@ilc.com' })
        .firestore();

      const grantRef = ownerDb
        .collection('members')
        .doc('FirestoreDocID-student1')
        .collection('videoGrants')
        .doc('video-pub');

      await assertSucceeds(grantRef.get());

      const otherRef = otherDb
        .collection('members')
        .doc('FirestoreDocID-student1')
        .collection('videoGrants')
        .doc('video-pub');

      await assertFails(otherRef.get());
    });

    it('should allow member to read and write own videoProgress and deny others', async () => {
      const ownerDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      const otherDb = testEnv
        .authenticatedContext('student2', { email: 'student2@ilc.com' })
        .firestore();

      const progressRef = ownerDb
        .collection('members')
        .doc('FirestoreDocID-student1')
        .collection('videoProgress')
        .doc('video-pub');

      await assertSucceeds(
        progressRef.set({
          lastPositionSeconds: 120,
          durationSeconds: 3600,
          completed: false,
        }),
      );
      await assertSucceeds(progressRef.get());

      const otherRef = otherDb
        .collection('members')
        .doc('FirestoreDocID-student1')
        .collection('videoProgress')
        .doc('video-pub');

      await assertFails(otherRef.get());
      await assertFails(otherRef.set({ lastPositionSeconds: 0 }));
    });

    it('should allow member to read and write own videoTimeRanges and deny others', async () => {
      const ownerDb = testEnv
        .authenticatedContext('student1', { email: 'student1@ilc.com' })
        .firestore();
      const otherDb = testEnv
        .authenticatedContext('student2', { email: 'student2@ilc.com' })
        .firestore();
      const unauthDb = testEnv.unauthenticatedContext().firestore();

      const timeRangesRef = ownerDb
        .collection('members')
        .doc('FirestoreDocID-student1')
        .collection('videoTimeRanges')
        .doc('video-pub');

      await assertSucceeds(
        timeRangesRef.set({
          videoId: 'video-pub',
          memberDocId: 'FirestoreDocID-student1',
          ranges: [
            {
              id: 'tr-1',
              name: 'Drill 1',
              startSeconds: 10,
              endSeconds: 30,
            },
          ],
          lastUpdated: '2026-09-10T00:00:00.000Z',
        }),
      );
      await assertSucceeds(timeRangesRef.get());

      const otherRef = otherDb
        .collection('members')
        .doc('FirestoreDocID-student1')
        .collection('videoTimeRanges')
        .doc('video-pub');

      await assertFails(otherRef.get());
      await assertFails(otherRef.set({ ranges: [] }));

      const unauthRef = unauthDb
        .collection('members')
        .doc('FirestoreDocID-student1')
        .collection('videoTimeRanges')
        .doc('video-pub');

      await assertFails(unauthRef.get());
      await assertFails(unauthRef.set({ ranges: [] }));
    });
  });

  describe('Products and Event Registrations Rules', () => {
    it('should allow anyone to read products, but only admin to write', async () => {
      const adminDb = testEnv.authenticatedContext('admin', { email: 'admin@ilc.com' }).firestore();
      const studentDb = testEnv.authenticatedContext('student1', { email: 'student1@ilc.com' }).firestore();
      const unauthDb = testEnv.unauthenticatedContext().firestore();

      // Admin write succeeds
      await assertSucceeds(
        adminDb.collection('products').doc('prod-1').set({ title: 'Workshop 101' }),
      );

      // Student and unauth read succeed
      await assertSucceeds(studentDb.collection('products').doc('prod-1').get());
      await assertSucceeds(unauthDb.collection('products').doc('prod-1').get());

      // Student write fails
      await assertFails(
        studentDb.collection('products').doc('prod-1').update({ title: 'Hacked' }),
      );
    });

    it('should allow event owner, manager, and attendee to read registrations', async () => {
      const adminDb = testEnv.authenticatedContext('admin', { email: 'admin@ilc.com' }).firestore();
      const ownerDb = testEnv.authenticatedContext('owner', { email: 'instructor1@ilc.com' }).firestore();
      const managerDb = testEnv.authenticatedContext('manager', { email: 'instructor2@ilc.com' }).firestore();
      const attendeeDb = testEnv.authenticatedContext('attendee', { email: 'student1@ilc.com' }).firestore();
      const otherDb = testEnv.authenticatedContext('stranger', { email: 'student2@ilc.com' }).firestore();

      // Seed event with ownerDocId: FirestoreDocID-instructor1, managerDocIds: [FirestoreDocID-instructor2]
      await testEnv.withSecurityRulesDisabled(async (context) => {
        await context.firestore().collection('events').doc('ev-1').set({
          title: 'Special Workshop',
          ownerDocId: 'FirestoreDocID-instructor1',
          managerDocIds: ['FirestoreDocID-instructor2'],
          status: 'listed',
        });
        await context.firestore().collection('events').doc('ev-1').collection('registrations').doc('reg-1').set({
          memberDocId: 'FirestoreDocID-student1',
          email: 'student1@ilc.com',
          name: 'Student One',
          amountPaidCents: 5000,
        });
      });

      // Event owner can read registrations
      await assertSucceeds(
        ownerDb.collection('events').doc('ev-1').collection('registrations').doc('reg-1').get(),
      );

      // Event manager can read registrations
      await assertSucceeds(
        managerDb.collection('events').doc('ev-1').collection('registrations').doc('reg-1').get(),
      );

      // Admin can read registrations
      await assertSucceeds(
        adminDb.collection('events').doc('ev-1').collection('registrations').doc('reg-1').get(),
      );

      // Attendee can read their own registration
      await assertSucceeds(
        attendeeDb.collection('events').doc('ev-1').collection('registrations').doc('reg-1').get(),
      );

      // Stranger cannot read registration
      await assertFails(
        otherDb.collection('events').doc('ev-1').collection('registrations').doc('reg-1').get(),
      );
    });
  });

  describe('Product Drafts Collection (/product_drafts)', () => {
    it('allows verified admins to create, read, update (with serverTimestamp), and delete drafts', async () => {
      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'Admin@ILC.com' })
        .firestore();

      await assertSucceeds(
        adminDb.collection('product_drafts').doc('event_ev-1').set({
          eventDocId: 'ev-1',
          productDocId: '',
          updatedByEmail: 'admin@ilc.com',
          draftProduct: { title: 'Draft Setup', purchaseDetailsMarkdown: 'Zoom secret' },
          lastUpdated: serverTimestamp(),
        }),
      );

      await assertSucceeds(adminDb.collection('product_drafts').doc('event_ev-1').get());

      await assertSucceeds(
        adminDb.collection('product_drafts').doc('event_ev-1').update({
          'draftProduct.title': 'Updated Draft Setup',
          lastUpdated: serverTimestamp(),
        }),
      );

      await assertSucceeds(adminDb.collection('product_drafts').doc('event_ev-1').delete());
    });

    it('denies admin create or update when lastUpdated is missing or not serverTimestamp()', async () => {
      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();

      await assertFails(
        adminDb.collection('product_drafts').doc('event_ev-bad').set({
          eventDocId: 'ev-1',
          draftProduct: { title: 'Forged Timestamp' },
          lastUpdated: '2026-05-01T00:00:00.000Z',
        }),
      );

      await testEnv.withSecurityRulesDisabled(async (context) => {
        await context.firestore().collection('product_drafts').doc('event_ev-existing').set({
          eventDocId: 'ev-1',
          draftProduct: { title: 'Seeded' },
          lastUpdated: '2026-05-01T00:00:00.000Z',
        });
      });

      await assertFails(
        adminDb.collection('product_drafts').doc('event_ev-existing').update({
          'draftProduct.title': 'No Server Timestamp',
        }),
      );
    });

    it('denies read and write to unauthenticated users, unverified admins, members, instructors, school managers, and non-admin event organizers', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        await context.firestore().collection('events').doc('ev-org').set({
          title: 'Organizer Event',
          ownerDocId: 'FirestoreDocID-instructor1',
          managerDocIds: ['FirestoreDocID-instructor2'],
          status: 'listed',
        });
        await context.firestore().collection('product_drafts').doc('event_ev-org').set({
          eventDocId: 'ev-org',
          draftProduct: { title: 'Private HQ Draft', purchaseDetailsMarkdown: 'Zoom password 123' },
          lastUpdated: '2026-05-01T00:00:00.000Z',
        });
      });

      const deniedContexts = [
        testEnv.unauthenticatedContext().firestore(),
        rawAuthenticatedContext('unverified-admin', {
          email: 'admin@ilc.com',
          email_verified: false,
        }).firestore(),
        testEnv.authenticatedContext('member1', { email: 'member1@ilc.com' }).firestore(),
        testEnv.authenticatedContext('instructor1', { email: 'instructor1@ilc.com' }).firestore(),
        testEnv.authenticatedContext('instructor2', { email: 'instructor2@ilc.com' }).firestore(),
        testEnv
          .authenticatedContext('school_manager', { email: 'school_manager@ilc.com' })
          .firestore(),
      ];

      for (const db of deniedContexts) {
        await assertFails(db.collection('product_drafts').doc('event_ev-org').get());
        await assertFails(db.collection('product_drafts').get());
        await assertFails(
          db.collection('product_drafts').doc('event_ev-org').set({
            eventDocId: 'ev-org',
            lastUpdated: serverTimestamp(),
          }),
        );
        await assertFails(
          db.collection('product_drafts').doc('event_ev-org').update({
            eventDocId: 'ev-org',
            lastUpdated: serverTimestamp(),
          }),
        );
        await assertFails(db.collection('product_drafts').doc('event_ev-org').delete());
      }
    });
  });

  describe('Outbound Mail Queue (/mail)', () => {
    it('should allow admin to read mail queue documents, but deny regular members and unauthenticated users', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        await context.firestore().collection('mail').doc('mail-1').set({
          to: 'member@ilc.com',
          message: { subject: 'Test Email' },
        });
      });

      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      const memberDb = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      const unauthDb = testEnv.unauthenticatedContext().firestore();

      await assertSucceeds(adminDb.collection('mail').doc('mail-1').get());
      await assertFails(memberDb.collection('mail').doc('mail-1').get());
      await assertFails(unauthDb.collection('mail').doc('mail-1').get());
    });

    it('should deny client creates to /mail for everyone (including admins)', async () => {
      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      const memberDb = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      const unauthDb = testEnv.unauthenticatedContext().firestore();

      const newMail = {
        to: 'victim@example.com',
        message: { subject: 'Spam' },
      };

      await assertFails(adminDb.collection('mail').doc('mail-bad').set(newMail));
      await assertFails(memberDb.collection('mail').doc('mail-bad').set(newMail));
      await assertFails(unauthDb.collection('mail').doc('mail-bad').set(newMail));
    });

    it('should allow admin to delete and update mail docs unless actively in PROCESSING', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        await context.firestore().collection('mail').doc('mail-pending').set({
          status: MailDeliveryState.Pending,
          to: 'user@example.com',
          message: { subject: 'Pending Mail' },
        });
        await context.firestore().collection('mail').doc('mail-processing').set({
          status: MailDeliveryState.Processing,
          to: 'user@example.com',
          message: { subject: 'In Flight' },
          delivery: { state: MailDeliveryState.Processing },
        });
      });

      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      const memberDb = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();

      // Regular member cannot delete or update
      await assertFails(memberDb.collection('mail').doc('mail-pending').delete());
      await assertFails(memberDb.collection('mail').doc('mail-pending').update({ to: 'other@example.com' }));

      // Admin CAN delete and update non-PROCESSING mail
      await assertSucceeds(adminDb.collection('mail').doc('mail-pending').update({ to: 'updated@example.com' }));
      await assertSucceeds(adminDb.collection('mail').doc('mail-pending').delete());

      // Admin CANNOT delete or update mail actively in PROCESSING
      await assertFails(adminDb.collection('mail').doc('mail-processing').delete());
      await assertFails(adminDb.collection('mail').doc('mail-processing').update({ to: 'other@example.com' }));
    });
  });

  describe('Global video_grants Collection', () => {
    beforeEach(async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        await context.firestore().collection('video_grants').doc('grant-mixed').set({
          videoId: 'video1',
          memberEmail: 'mixed.case@ilc.com',
          memberDocId: '',
        });
      });
    });

    it('should allow owner with mixed-case auth email to read their lowercased-email grant', async () => {
      const ownerDb = testEnv
        .authenticatedContext('mixed_user', { email: 'Mixed.Case@ILC.com' })
        .firestore();
      await assertSucceeds(ownerDb.collection('video_grants').doc('grant-mixed').get());
      // Query used by the client (lowercased email equality).
      await assertSucceeds(
        ownerDb
          .collection('video_grants')
          .where('memberEmail', '==', 'mixed.case@ilc.com')
          .get(),
      );
    });

    it('should deny a different user from reading the grant', async () => {
      const otherDb = testEnv
        .authenticatedContext('member1', { email: 'member1@ilc.com' })
        .firestore();
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      await assertFails(otherDb.collection('video_grants').doc('grant-mixed').get());
      await assertFails(
        otherDb
          .collection('video_grants')
          .where('memberEmail', '==', 'mixed.case@ilc.com')
          .get(),
      );
      await assertFails(unauthDb.collection('video_grants').doc('grant-mixed').get());
    });

    it('should deny non-admin writes but allow admin writes', async () => {
      const ownerDb = testEnv
        .authenticatedContext('mixed_user', { email: 'Mixed.Case@ILC.com' })
        .firestore();
      const adminDb = testEnv
        .authenticatedContext('admin', { email: 'admin@ilc.com' })
        .firestore();
      const newGrant = { videoId: 'video2', memberEmail: 'mixed.case@ilc.com', memberDocId: '' };
      await assertFails(ownerDb.collection('video_grants').doc('grant-new').set(newGrant));
      await assertFails(ownerDb.collection('video_grants').doc('grant-mixed').update({ videoId: 'video3' }));
      await assertFails(ownerDb.collection('video_grants').doc('grant-mixed').delete());
      await assertSucceeds(adminDb.collection('video_grants').doc('grant-new').set(newGrant));
    });
  });

  // Stored emails and /acl/{email} ids are lowercase (invariant), but the
  // Firebase Auth token email may contain uppercase letters. The rules match
  // ONLY on the lowercased token email; raw-case data/ids are not honoured.
  describe('Case-insensitive email matching', () => {
    const MIXED = 'Mixed.Case@Example.com'; // stored as mixed.case@example.com
    const dbFor = (email: string) =>
      testEnv
        .authenticatedContext(`uid-${email.toLowerCase()}`, { email })
        .firestore();

    beforeEach(async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();

        // Admin whose ACL id is lowercase; logs in with a mixed-case email.
        await setupAdmin(db, 'mixed.admin@example.com');
        await db.collection('orders').doc('order-1').set({ total: 100 });

        // Member + ACL keyed by lowercase email (ACL also lists instructorIds).
        await setupMember(db, {
          docId: 'FirestoreDocID-mixed',
          memberId: 'MEM-MIX',
          emails: ['mixed.case@example.com'],
          primarySchoolId: 'hq',
        } as Member);
        await db.collection('acl').doc('mixed.case@example.com').set(
          { instructorIds: ['INST-MIX'] },
          { merge: true },
        );
        await db
          .collection('members').doc('FirestoreDocID-mixed')
          .collection('notifications').doc('n1')
          .set({ markdown: 'hi', dismissed: false });
        await db
          .collection('members').doc('FirestoreDocID-mixed')
          .collection('videoGrants').doc('vid-1')
          .set({ videoId: 'vid-1' });

        // Member matched only via the `emails` array (no ACL doc).
        await db.collection('members').doc('FirestoreDocID-noacl').set({
          docId: 'FirestoreDocID-noacl',
          emails: ['mixed.noacl@example.com'],
        });
        await db
          .collection('members').doc('FirestoreDocID-noacl')
          .collection('notifications').doc('n1')
          .set({ markdown: 'hi', dismissed: false });

        // Event owned (via ACL memberDocIds) by the mixed-case member.
        await db.collection('events').doc('ev-acl').set({
          title: 'ACL-owned event',
          ownerDocId: 'FirestoreDocID-mixed',
          managerDocIds: [],
          status: 'listed',
        });
        await db
          .collection('events').doc('ev-acl')
          .collection('registrations').doc('reg-1')
          .set({ memberDocId: 'FirestoreDocID-student1', email: 'student1@ilc.com' });

        // Event with owner/manager access only via email arrays (no ACLs).
        await db.collection('events').doc('ev-emails').set({
          title: 'Email-owned event',
          ownerDocId: 'FirestoreDocID-nobody',
          managerDocIds: [],
          ownerEmails: ['email.owner@example.com'],
          managerEmails: ['email.manager@example.com'],
          status: 'listed',
        });
        await db
          .collection('events').doc('ev-emails')
          .collection('registrations').doc('reg-1')
          .set({ memberDocId: 'FirestoreDocID-nobody', email: 'someone@else.com' });
        // Registration readable by its registrant's (lowercase) email only.
        await db
          .collection('events').doc('ev-emails')
          .collection('registrations').doc('reg-self')
          .set({ memberDocId: 'FirestoreDocID-nobody', email: 'reg.self@example.com' });
        // Registration / grant with an empty email must never match.
        await db
          .collection('events').doc('ev-emails')
          .collection('registrations').doc('reg-empty')
          .set({ memberDocId: 'FirestoreDocID-nobody', email: '' });

        // Global video grants keyed by lowercase memberEmail.
        await db.collection('video_grants').doc('video.user@example.com_vid-1').set({
          memberEmail: 'video.user@example.com',
          memberDocId: 'FirestoreDocID-nobody',
          videoId: 'vid-1',
        });
        await db.collection('video_grants').doc('empty-grant').set({
          memberEmail: '',
          memberDocId: 'FirestoreDocID-nobody',
          videoId: 'vid-1',
        });

        // Grading where the mixed-case user is the grading instructor via ACL.
        await db.collection('gradings').doc('grading-mix').set({
          gradingInstructorId: 'INST-MIX',
          gradingManagerIds: [],
          studentMemberDocId: 'FirestoreDocID-nobody',
          schoolDocId: '',
          status: 'pending',
          lastUpdated: new Date(),
        });
      });
    });

    describe('mixed-case token vs lowercase stored data', () => {
      it('should treat a mixed-case admin as admin via the lowercase ACL', async () => {
        const db = dbFor('Mixed.Admin@Example.com');
        await assertSucceeds(db.collection('orders').doc('order-1').get());
        await assertSucceeds(db.collection('members').doc('FirestoreDocID-member1').get());
      });

      it('should allow reading own lowercase /acl doc (and deny the raw-case id)', async () => {
        const db = dbFor(MIXED);
        await assertSucceeds(db.collection('acl').doc('mixed.case@example.com').get());
        // Only the lowercase id is "theirs"; the raw-case id is not readable.
        await assertFails(db.collection('acl').doc(MIXED).get());
      });

      it('should allow member read via the lowercase emails array (no ACL)', async () => {
        const db = dbFor('Mixed.NoAcl@Example.com');
        await assertSucceeds(db.collection('members').doc('FirestoreDocID-noacl').get());
        await assertSucceeds(
          db.collection('members').doc('FirestoreDocID-noacl')
            .collection('notifications').doc('n1').get(),
        );
      });

      it('should allow member read via lowercase ACL memberDocIds', async () => {
        const db = dbFor(MIXED);
        await assertSucceeds(db.collection('members').doc('FirestoreDocID-mixed').get());
      });

      it('should allow owner self-update keeping (or editing) the lowercase emails', async () => {
        const db = dbFor('Mixed.NoAcl@Example.com');
        await assertSucceeds(
          db.collection('members').doc('FirestoreDocID-noacl').update({
            phone: '123',
            lastUpdated: serverTimestamp(),
          }),
        );
        await assertSucceeds(
          db.collection('members').doc('FirestoreDocID-noacl').update({
            emails: ['mixed.noacl@example.com', 'second@example.com'],
            lastUpdated: serverTimestamp(),
          }),
        );
        // Owner may not drop their own login email from the list.
        await assertFails(
          db.collection('members').doc('FirestoreDocID-noacl').update({
            emails: ['second@example.com'],
            lastUpdated: serverTimestamp(),
          }),
        );
      });

      it('should allow member subcollection access (notifications, videoGrants)', async () => {
        const db = dbFor(MIXED);
        const memberRef = db.collection('members').doc('FirestoreDocID-mixed');
        await assertSucceeds(memberRef.collection('notifications').doc('n1').get());
        await assertSucceeds(memberRef.collection('videoGrants').doc('vid-1').get());
      });

      it('should allow event owner registrations access via lowercase ACL memberDocIds', async () => {
        const db = dbFor(MIXED);
        await assertSucceeds(
          db.collection('events').doc('ev-acl').collection('registrations').doc('reg-1').get(),
        );
      });

      it('should allow event owner/manager registrations access via ownerEmails/managerEmails', async () => {
        await assertSucceeds(
          dbFor('Email.Owner@Example.com')
            .collection('events').doc('ev-emails').collection('registrations').doc('reg-1').get(),
        );
        await assertSucceeds(
          dbFor('EMAIL.MANAGER@EXAMPLE.COM')
            .collection('events').doc('ev-emails').collection('registrations').doc('reg-1').get(),
        );
      });

      it('should allow registration self-read by lowercase registration email', async () => {
        const db = dbFor('Reg.Self@Example.com');
        await assertSucceeds(
          db.collection('events').doc('ev-emails').collection('registrations').doc('reg-self').get(),
        );
        // ...but not someone else's registration on the same event.
        await assertFails(
          db.collection('events').doc('ev-emails').collection('registrations').doc('reg-1').get(),
        );
      });

      it('should allow /video_grants read by lowercase memberEmail', async () => {
        const db = dbFor('Video.User@Example.com');
        await assertSucceeds(
          db.collection('video_grants').doc('video.user@example.com_vid-1').get(),
        );
      });

      it('should treat a mixed-case instructor as grading manager via lowercase ACL instructorIds', async () => {
        const db = dbFor(MIXED);
        await assertSucceeds(db.collection('gradings').doc('grading-mix').get());
        await assertSucceeds(
          db.collection('gradings').doc('grading-mix').update({
            notes: 'Accepted',
            lastUpdated: serverTimestamp(),
          }),
        );
      });
    });

    describe('legacy mixed-case stored data is no longer accepted', () => {
      const LEGACY = 'Legacy.User@Example.com';

      beforeEach(async () => {
        await testEnv.withSecurityRulesDisabled(async (context) => {
          const db = context.firestore();
          // Legacy member doc with a mixed-case email and a raw-case ACL id
          // (ACL links a different member doc so the ACL lookup is tested).
          // The backfill has removed all such data; the rules must not honour it.
          await db.collection('members').doc('FirestoreDocID-legacy').set({
            docId: 'FirestoreDocID-legacy',
            emails: [LEGACY],
          });
          await db.collection('members').doc('FirestoreDocID-legacy-acl').set({
            docId: 'FirestoreDocID-legacy-acl',
            emails: [],
          });
          await db
            .collection('members').doc('FirestoreDocID-legacy-acl')
            .collection('notifications').doc('n1')
            .set({ markdown: 'hi', dismissed: false });
          await db.collection('acl').doc(LEGACY).set({
            memberDocIds: ['FirestoreDocID-legacy-acl'],
            isAdmin: false,
            schoolDocIds: [],
          });
          await setupAdmin(db, 'Legacy.Admin@Example.com');
          await db.collection('events').doc('ev-legacy').set({
            title: 'Legacy event',
            ownerDocId: 'FirestoreDocID-nobody',
            managerDocIds: [],
            ownerEmails: [LEGACY],
            managerEmails: [],
            status: 'listed',
          });
          await db
            .collection('events').doc('ev-legacy')
            .collection('registrations').doc('reg-1')
            .set({ memberDocId: 'FirestoreDocID-nobody', email: 'someone@else.com' });
          await db
            .collection('events').doc('ev-emails')
            .collection('registrations').doc('reg-legacy')
            .set({ memberDocId: 'FirestoreDocID-nobody', email: LEGACY });
          await db.collection('video_grants').doc(`${LEGACY}_vid-1`).set({
            memberEmail: LEGACY,
            memberDocId: 'FirestoreDocID-nobody',
            videoId: 'vid-1',
          });
        });
      });

      it('should deny raw-email matches on legacy mixed-case data', async () => {
        const db = dbFor(LEGACY);
        // emails array
        await assertFails(db.collection('members').doc('FirestoreDocID-legacy').get());
        // raw-case ACL id (memberDocIds) incl. a subcollection
        await assertFails(db.collection('members').doc('FirestoreDocID-legacy-acl').get());
        await assertFails(
          db.collection('members').doc('FirestoreDocID-legacy-acl')
            .collection('notifications').doc('n1').get(),
        );
        // raw-case ACL doc id
        await assertFails(db.collection('acl').doc(LEGACY).get());
        // ownerEmails, registration email, video_grants memberEmail
        await assertFails(
          db.collection('events').doc('ev-legacy').collection('registrations').doc('reg-1').get(),
        );
        await assertFails(
          db.collection('events').doc('ev-emails').collection('registrations').doc('reg-legacy').get(),
        );
        await assertFails(db.collection('video_grants').doc(`${LEGACY}_vid-1`).get());
      });

      it('should not treat a raw-case admin ACL id as admin', async () => {
        const db = dbFor('Legacy.Admin@Example.com');
        await assertFails(db.collection('orders').doc('order-1').get());
      });

      it('should not let a legacy mixed-case email list grant owner self-update', async () => {
        const db = dbFor(LEGACY);
        await assertFails(
          db.collection('members').doc('FirestoreDocID-legacy').update({
            emails: ['legacy.user@example.com'],
            lastUpdated: serverTimestamp(),
          }),
        );
      });

      it('should use only the lowercase ACL even when a raw-case ACL also exists', async () => {
        await testEnv.withSecurityRulesDisabled(async (context) => {
          await context.firestore().collection('acl').doc('legacy.admin@example.com').set({
            isAdmin: false,
            memberDocIds: [],
            schoolDocIds: [],
          });
        });
        const db = dbFor('Legacy.Admin@Example.com');
        await assertFails(db.collection('orders').doc('order-1').get());
      });
    });

    describe('negative cases', () => {
      const OTHERS = ['Other.Person@Example.com', 'other.person@example.com'];

      it('should deny a different user (any case) on every main path', async () => {
        for (const email of OTHERS) {
          const db = dbFor(email);
          await assertFails(db.collection('orders').doc('order-1').get());
          await assertFails(db.collection('acl').doc('mixed.case@example.com').get());
          await assertFails(db.collection('members').doc('FirestoreDocID-mixed').get());
          await assertFails(db.collection('members').doc('FirestoreDocID-noacl').get());
          await assertFails(
            db.collection('members').doc('FirestoreDocID-mixed')
              .collection('notifications').doc('n1').get(),
          );
          await assertFails(
            db.collection('members').doc('FirestoreDocID-mixed')
              .collection('videoGrants').doc('vid-1').get(),
          );
          await assertFails(
            db.collection('members').doc('FirestoreDocID-noacl').update({
              phone: '000',
              lastUpdated: serverTimestamp(),
            }),
          );
          await assertFails(
            db.collection('events').doc('ev-acl').collection('registrations').doc('reg-1').get(),
          );
          await assertFails(
            db.collection('events').doc('ev-emails').collection('registrations').doc('reg-1').get(),
          );
          await assertFails(
            db.collection('events').doc('ev-emails').collection('registrations').doc('reg-self').get(),
          );
          await assertFails(
            db.collection('video_grants').doc('video.user@example.com_vid-1').get(),
          );
          await assertFails(db.collection('gradings').doc('grading-mix').get());
        }
      });

      it('should deny unauthenticated access on the main paths', async () => {
        const db = testEnv.unauthenticatedContext().firestore();
        await assertFails(db.collection('orders').doc('order-1').get());
        await assertFails(db.collection('acl').doc('mixed.case@example.com').get());
        await assertFails(db.collection('members').doc('FirestoreDocID-mixed').get());
        await assertFails(
          db.collection('events').doc('ev-emails').collection('registrations').doc('reg-empty').get(),
        );
        await assertFails(db.collection('video_grants').doc('empty-grant').get());
        await assertFails(db.collection('gradings').doc('grading-mix').get());
      });

      it('should deny tokens without an email claim (or an empty email) without error-allowing', async () => {
        const noEmailDb = testEnv.authenticatedContext('no-email-user', {}).firestore();
        const emptyEmailDb = testEnv
          .authenticatedContext('empty-email-user', { email: '' })
          .firestore();
        for (const db of [noEmailDb, emptyEmailDb]) {
          await assertFails(db.collection('orders').doc('order-1').get());
          await assertFails(db.collection('acl').doc('mixed.case@example.com').get());
          await assertFails(db.collection('members').doc('FirestoreDocID-mixed').get());
          await assertFails(
            db.collection('members').doc('FirestoreDocID-mixed')
              .collection('notifications').doc('n1').get(),
          );
          await assertFails(
            db.collection('events').doc('ev-emails').collection('registrations').doc('reg-1').get(),
          );
          await assertFails(
            db.collection('events').doc('ev-emails').collection('registrations').doc('reg-empty').get(),
          );
          await assertFails(db.collection('video_grants').doc('empty-grant').get());
          await assertFails(db.collection('gradings').doc('grading-mix').get());
          await assertFails(db.collection('members-post').doc('post-1').get());
        }
      });
    });
  });

  describe('Support Threads (/support_threads)', () => {
    const ADMIN_EMAIL = 'support-admin@example.com';
    const REQUESTER_EMAIL = 'member-requester@example.com';
    const LINKED_ALT_EMAIL = 'member-alt@example.com';
    const OTHER_EMAIL = 'other-member@example.com';

    beforeEach(async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();
        await setupAdmin(db, ADMIN_EMAIL);
        await db.collection('acl').doc(REQUESTER_EMAIL).set({
          isAdmin: false,
          memberDocIds: ['mem-support-1'],
          schoolDocIds: [],
        });
        await db.collection('acl').doc(LINKED_ALT_EMAIL).set({
          isAdmin: false,
          memberDocIds: ['mem-support-1'],
          schoolDocIds: [],
        });
        await db.collection('acl').doc(OTHER_EMAIL).set({
          isAdmin: false,
          memberDocIds: ['mem-support-other'],
          schoolDocIds: [],
        });

        await db.collection('support_threads').doc('thread-1').set({
          docId: 'thread-1',
          requesterSpecifiedSubject: 'Need help with videos',
          adminThreadSubject: 'VOD migration - Phoenix Eye',
          status: 'open',
          channel: 'in_app',
          requesterEmail: REQUESTER_EMAIL,
          requesterName: 'Test Member',
          memberDocId: 'mem-support-1',
        });
        await db
          .collection('support_threads').doc('thread-1')
          .collection('messages').doc('msg-1')
          .set({
            docId: 'msg-1',
            threadId: 'thread-1',
            authorRole: 'member',
            authorEmail: REQUESTER_EMAIL,
            bodyText: 'Public message',
          });
        await db
          .collection('support_threads').doc('thread-1')
          .collection('internal_notes').doc('note-1')
          .set({
            docId: 'note-1',
            threadId: 'thread-1',
            kind: 'note',
            authorEmail: ADMIN_EMAIL,
            bodyText: 'Strictly admin-only internal note',
          });
      });
    });

    it('allows the requester (by email or linked memberDocId) to read their thread and public messages', async () => {
      const requesterDb = testEnv.authenticatedContext('req-1', { email: REQUESTER_EMAIL }).firestore();
      await assertSucceeds(requesterDb.collection('support_threads').doc('thread-1').get());
      await assertSucceeds(
        requesterDb.collection('support_threads').doc('thread-1').collection('messages').doc('msg-1').get(),
      );

      // Alternate email linked to the same memberDocId can also read the thread and messages
      const altDb = testEnv.authenticatedContext('req-alt', { email: LINKED_ALT_EMAIL }).firestore();
      await assertSucceeds(altDb.collection('support_threads').doc('thread-1').get());
      await assertSucceeds(
        altDb.collection('support_threads').doc('thread-1').collection('messages').doc('msg-1').get(),
      );
    });

    it('denies an unverified email account even if its email matches requesterEmail', async () => {
      const unverifiedDb = testEnv
        .authenticatedContext('req-unverified', { email: REQUESTER_EMAIL, email_verified: false })
        .firestore();
      await assertFails(unverifiedDb.collection('support_threads').doc('thread-1').get());
      await assertFails(
        unverifiedDb.collection('support_threads').doc('thread-1').collection('messages').doc('msg-1').get(),
      );
    });

    it('denies non-admin unfiltered collection-wide queries on support_threads', async () => {
      const requesterDb = testEnv.authenticatedContext('req-1', { email: REQUESTER_EMAIL }).firestore();
      await assertFails(requesterDb.collection('support_threads').get());
      await assertSucceeds(
        requesterDb.collection('support_threads').where('requesterEmail', '==', REQUESTER_EMAIL).get(),
      );
    });

    it('denies the requester from reading admin-only internal_notes even on their own thread', async () => {
      const requesterDb = testEnv.authenticatedContext('req-1', { email: REQUESTER_EMAIL }).firestore();
      await assertFails(
        requesterDb.collection('support_threads').doc('thread-1').collection('internal_notes').doc('note-1').get(),
      );
      await assertFails(
        requesterDb.collection('support_threads').doc('thread-1').collection('internal_notes').get(),
      );
    });

    it('denies another member or unauthenticated user from reading threads, messages, or internal_notes', async () => {
      const otherDb = testEnv.authenticatedContext('other-1', { email: OTHER_EMAIL }).firestore();
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      for (const db of [otherDb, unauthDb]) {
        await assertFails(db.collection('support_threads').doc('thread-1').get());
        await assertFails(
          db.collection('support_threads').doc('thread-1').collection('messages').doc('msg-1').get(),
        );
        await assertFails(
          db.collection('support_threads').doc('thread-1').collection('internal_notes').doc('note-1').get(),
        );
      }
    });

    it('allows admins to read threads, messages, and internal_notes', async () => {
      const adminDb = testEnv.authenticatedContext('admin-1', { email: ADMIN_EMAIL }).firestore();
      await assertSucceeds(adminDb.collection('support_threads').doc('thread-1').get());
      await assertSucceeds(
        adminDb.collection('support_threads').doc('thread-1').collection('messages').doc('msg-1').get(),
      );
      await assertSucceeds(
        adminDb.collection('support_threads').doc('thread-1').collection('internal_notes').doc('note-1').get(),
      );
    });

    it('denies direct client writes to support_threads, messages, and internal_notes for both members and admins', async () => {
      const requesterDb = testEnv.authenticatedContext('req-1', { email: REQUESTER_EMAIL }).firestore();
      const adminDb = testEnv.authenticatedContext('admin-1', { email: ADMIN_EMAIL }).firestore();
      for (const db of [requesterDb, adminDb]) {
        await assertFails(
          db.collection('support_threads').doc('thread-new').set({ requesterSpecifiedSubject: 'Bypass' }),
        );
        await assertFails(
          db.collection('support_threads').doc('thread-1').update({ adminThreadSubject: 'Bypass' }),
        );
        await assertFails(
          db.collection('support_threads').doc('thread-1').collection('messages').doc('msg-2').set({ bodyText: 'Bypass' }),
        );
        await assertFails(
          db.collection('support_threads').doc('thread-1').collection('internal_notes').doc('note-2').set({ bodyText: 'Bypass' }),
        );
      }
    });
  });

  describe('Feature Flags (/system/feature-flags)', () => {
    const ADMIN_EMAIL = 'flags-admin@example.com';
    const TESTER_EMAIL = 'manual-tester@example.com';
    const OTHER_EMAIL = 'other-user@example.com';

    beforeEach(async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();
        await setupAdmin(db, ADMIN_EMAIL);
        await db.collection('system').doc('feature-flags').set({
          flags: { supportChat: { stage: 'fishfood' } },
        });
        await db
          .collection('system').doc('feature-flags')
          .collection('allowlists').doc(TESTER_EMAIL)
          .set({ email: TESTER_EMAIL, features: ['supportChat'] });
      });
    });

    it('allows anyone to read /system/feature-flags but restricts writes to admins', async () => {
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      const userDb = testEnv.authenticatedContext('u-1', { email: TESTER_EMAIL }).firestore();
      const adminDb = testEnv.authenticatedContext('a-1', { email: ADMIN_EMAIL }).firestore();

      await assertSucceeds(unauthDb.collection('system').doc('feature-flags').get());
      await assertSucceeds(userDb.collection('system').doc('feature-flags').get());
      await assertFails(
        unauthDb.collection('system').doc('feature-flags').set({ flags: { supportChat: { stage: 'public' } } }),
      );
      await assertFails(
        userDb.collection('system').doc('feature-flags').set({ flags: { supportChat: { stage: 'public' } } }),
      );
      await assertSucceeds(
        adminDb.collection('system').doc('feature-flags').set({ flags: { supportChat: { stage: 'trusted_testers' } } }),
      );
    });

    it('keeps /system/feature-flags/allowlists/{email} private to the owner and admins', async () => {
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      const testerDb = testEnv.authenticatedContext('t-1', { email: TESTER_EMAIL }).firestore();
      const otherDb = testEnv.authenticatedContext('o-1', { email: OTHER_EMAIL }).firestore();
      const adminDb = testEnv.authenticatedContext('a-1', { email: ADMIN_EMAIL }).firestore();

      // Tester can read only their own entry (and cannot write or list all testers)
      await assertSucceeds(
        testerDb.collection('system').doc('feature-flags').collection('allowlists').doc(TESTER_EMAIL).get(),
      );
      await assertFails(
        testerDb.collection('system').doc('feature-flags').collection('allowlists').get(),
      );
      await assertFails(
        testerDb.collection('system').doc('feature-flags').collection('allowlists').doc(TESTER_EMAIL).set({
          email: TESTER_EMAIL,
          features: ['supportChat'],
        }),
      );

      // Other user & unauthenticated user cannot read the tester's entry
      await assertFails(
        otherDb.collection('system').doc('feature-flags').collection('allowlists').doc(TESTER_EMAIL).get(),
      );
      await assertFails(
        unauthDb.collection('system').doc('feature-flags').collection('allowlists').doc(TESTER_EMAIL).get(),
      );

      // Admin can list, read, and write any allowlist entry
      await assertSucceeds(
        adminDb.collection('system').doc('feature-flags').collection('allowlists').get(),
      );
      await assertSucceeds(
        adminDb.collection('system').doc('feature-flags').collection('allowlists').doc(OTHER_EMAIL).set({
          email: OTHER_EMAIL,
          features: ['supportChat'],
        }),
      );
    });
  });

  describe('Class Attendance & Check-In (/class_index, /class_checkins, /checkInPreferences)', () => {
    const ADMIN_EMAIL = 'attendance-admin@example.com';
    const SCHOOL_MGR_EMAIL = 'school-mgr@example.com';
    const STUDENT_EMAIL = 'student-ci@example.com';
    const OTHER_EMAIL = 'other-ci@example.com';

    beforeEach(async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();
        await setupAdmin(db, ADMIN_EMAIL);

        await db.collection('acl').doc(SCHOOL_MGR_EMAIL).set({
          isAdmin: false,
          memberDocIds: ['inst-doc-1'],
          schoolDocIds: ['school-doc-1'],
          instructorIds: ['10'],
        });
        await db.collection('acl').doc(STUDENT_EMAIL).set({
          isAdmin: false,
          memberDocIds: ['student-doc-1'],
          schoolDocIds: [],
          instructorIds: [],
        });
        await db.collection('acl').doc(OTHER_EMAIL).set({
          isAdmin: false,
          memberDocIds: ['other-doc-1'],
          schoolDocIds: [],
          instructorIds: [],
        });

        await db.collection('members').doc('student-doc-1').set({
          memberId: 'FR101',
          name: 'Student One',
          emails: [STUDENT_EMAIL],
        });

        await db.collection('class_index').doc('school__SCH-1__evt-1').set({
          ownerType: 'school',
          ownerId: 'SCH-1',
          ownerDocId: 'school-doc-1',
          summary: 'Evening Class',
          startMs: 1700000000000,
        });

        await db.collection('class_geocode_cache').doc('hash-1').set({
          normalizedQuery: 'paris, france',
          lat: 48.8566,
          lng: 2.3522,
        });

        await db.collection('class_checkins').doc('school__SCH-1__evt-1__student-doc-1').set({
          ownerType: 'school',
          ownerId: 'SCH-1',
          ownerDocId: 'school-doc-1',
          memberDocId: 'student-doc-1',
          memberEmail: STUDENT_EMAIL,
          status: 'checked_in',
        });

        await db.collection('class_checkins').doc('instructor__10__evt-2__student-doc-1').set({
          ownerType: 'instructor',
          ownerId: '10',
          ownerDocId: 'inst-doc-1',
          memberDocId: 'student-doc-1',
          memberEmail: STUDENT_EMAIL,
          status: 'checked_in',
        });
      });
    });

    it('allows public reads of /class_index and denies all client writes', async () => {
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      const adminDb = testEnv.authenticatedContext('a-1', { email: ADMIN_EMAIL, email_verified: true }).firestore();

      await assertSucceeds(unauthDb.collection('class_index').doc('school__SCH-1__evt-1').get());
      await assertFails(
        adminDb.collection('class_index').doc('school__SCH-1__evt-1').set({ summary: 'Tampered' }),
      );
    });

    it('denies all client reads and writes on /class_geocode_cache', async () => {
      const adminDb = testEnv.authenticatedContext('a-1', { email: ADMIN_EMAIL, email_verified: true }).firestore();
      await assertFails(adminDb.collection('class_geocode_cache').doc('hash-1').get());
      await assertFails(adminDb.collection('class_geocode_cache').doc('hash-1').set({ lat: 0 }));
    });

    it('restricts /class_checkins reads to student, school/instructor owner, and admin, and denies all client writes', async () => {
      const unauthDb = testEnv.unauthenticatedContext().firestore();
      const studentDb = testEnv.authenticatedContext('s-1', { email: STUDENT_EMAIL, email_verified: true }).firestore();
      const mgrDb = testEnv.authenticatedContext('m-1', { email: SCHOOL_MGR_EMAIL, email_verified: true }).firestore();
      const otherDb = testEnv.authenticatedContext('o-1', { email: OTHER_EMAIL, email_verified: true }).firestore();
      const adminDb = testEnv.authenticatedContext('a-1', { email: ADMIN_EMAIL, email_verified: true }).firestore();

      // School check-in doc
      await assertFails(unauthDb.collection('class_checkins').doc('school__SCH-1__evt-1__student-doc-1').get());
      await assertFails(otherDb.collection('class_checkins').doc('school__SCH-1__evt-1__student-doc-1').get());
      await assertSucceeds(studentDb.collection('class_checkins').doc('school__SCH-1__evt-1__student-doc-1').get());
      await assertSucceeds(mgrDb.collection('class_checkins').doc('school__SCH-1__evt-1__student-doc-1').get());
      await assertSucceeds(adminDb.collection('class_checkins').doc('school__SCH-1__evt-1__student-doc-1').get());

      // Instructor check-in doc readable by that instructor
      await assertSucceeds(mgrDb.collection('class_checkins').doc('instructor__10__evt-2__student-doc-1').get());
      await assertFails(otherDb.collection('class_checkins').doc('instructor__10__evt-2__student-doc-1').get());

      // All direct client writes denied (must go through Cloud Functions)
      await assertFails(
        studentDb.collection('class_checkins').doc('school__SCH-1__evt-1__student-doc-1').set({ status: 'checked_in' }),
      );
      await assertFails(
        adminDb.collection('class_checkins').doc('school__SCH-1__evt-1__student-doc-1').set({ status: 'checked_in' }),
      );
    });

    it('lets only the member owner or admin read/write /members/{id}/checkInPreferences', async () => {
      const studentDb = testEnv.authenticatedContext('s-1', { email: STUDENT_EMAIL, email_verified: true }).firestore();
      const otherDb = testEnv.authenticatedContext('o-1', { email: OTHER_EMAIL, email_verified: true }).firestore();

      const prefPath = (db: ReturnType<typeof testEnv.unauthenticatedContext>['firestore'] extends () => infer F ? F : never) =>
        db.collection('members').doc('student-doc-1').collection('checkInPreferences').doc('default');

      // Owner write requires serverTimestamp()
      await assertFails(
        prefPath(studentDb).set({ favorites: [], useGeolocation: true, lastUpdated: '2026-12-05' }),
      );
      await assertSucceeds(
        prefPath(studentDb).set({ favorites: [], useGeolocation: true, lastUpdated: serverTimestamp() }),
      );
      await assertSucceeds(prefPath(studentDb).get());

      // Other users denied read and write
      await assertFails(prefPath(otherDb).get());
      await assertFails(
        prefPath(otherDb).set({ favorites: [], useGeolocation: false, lastUpdated: serverTimestamp() }),
      );
    });

    it('enforces access controls on /class_calendar_settings, /class_balance_grants, and /class_attendance_summaries', async () => {
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await db.collection('class_calendar_settings').doc('school__SCH-1').set({
          ownerType: 'school',
          ownerId: 'SCH-1',
          ownerDocId: 'school-doc-1',
          lowBalanceWarningThreshold: 2,
        });
        await db.collection('class_balance_grants').doc('grant-1').set({
          ownerType: 'school',
          ownerId: 'SCH-1',
          ownerDocId: 'school-doc-1',
          memberDocId: 'student-doc-1',
          memberEmail: STUDENT_EMAIL,
          grantType: 'class_credits',
          classesGranted: 10,
          status: 'active',
        });
        await db.collection('class_attendance_summaries').doc('school__SCH-1__student-doc-1').set({
          ownerType: 'school',
          ownerId: 'SCH-1',
          ownerDocId: 'school-doc-1',
          memberDocId: 'student-doc-1',
          memberEmail: STUDENT_EMAIL,
          totalClassesAttended: 3,
          remainingClassCredits: 7,
        });
      });

      const unauthDb = testEnv.unauthenticatedContext().firestore();
      const studentDb = testEnv.authenticatedContext('s-1', { email: STUDENT_EMAIL, email_verified: true }).firestore();
      const mgrDb = testEnv.authenticatedContext('m-1', { email: SCHOOL_MGR_EMAIL, email_verified: true }).firestore();
      const otherDb = testEnv.authenticatedContext('o-1', { email: OTHER_EMAIL, email_verified: true }).firestore();
      const adminDb = testEnv.authenticatedContext('a-1', { email: ADMIN_EMAIL, email_verified: true }).firestore();

      // Settings: public read, server-only write
      await assertSucceeds(unauthDb.collection('class_calendar_settings').doc('school__SCH-1').get());
      await assertFails(adminDb.collection('class_calendar_settings').doc('school__SCH-1').set({ lowBalanceWarningThreshold: 5 }));

      // Grants: readable by student, school manager, admin; denied to others & unauth; server-only write
      await assertFails(unauthDb.collection('class_balance_grants').doc('grant-1').get());
      await assertFails(otherDb.collection('class_balance_grants').doc('grant-1').get());
      await assertSucceeds(studentDb.collection('class_balance_grants').doc('grant-1').get());
      await assertSucceeds(mgrDb.collection('class_balance_grants').doc('grant-1').get());
      await assertSucceeds(adminDb.collection('class_balance_grants').doc('grant-1').get());
      await assertFails(mgrDb.collection('class_balance_grants').doc('grant-1').set({ classesGranted: 99 }));

      // Summaries: readable by student, school manager, admin; denied to others & unauth; server-only write
      await assertFails(unauthDb.collection('class_attendance_summaries').doc('school__SCH-1__student-doc-1').get());
      await assertFails(otherDb.collection('class_attendance_summaries').doc('school__SCH-1__student-doc-1').get());
      await assertSucceeds(studentDb.collection('class_attendance_summaries').doc('school__SCH-1__student-doc-1').get());
      await assertSucceeds(mgrDb.collection('class_attendance_summaries').doc('school__SCH-1__student-doc-1').get());
      await assertSucceeds(adminDb.collection('class_attendance_summaries').doc('school__SCH-1__student-doc-1').get());
      // Signed-in check on a non-existent deterministic summary doc succeeds cleanly (exists === false)
      await assertSucceeds(studentDb.collection('class_attendance_summaries').doc('school__SCH-1__nonexistent').get());
      await assertFails(unauthDb.collection('class_attendance_summaries').doc('school__SCH-1__nonexistent').get());
      await assertFails(studentDb.collection('class_attendance_summaries').doc('school__SCH-1__student-doc-1').set({ remainingClassCredits: 999 }));
    });
  });
});




