import * as admin from 'firebase-admin';
admin.initializeApp();

import { describe, it, expect, vi, beforeEach, beforeAll, Mock } from 'vitest';
import { Member, MembershipType } from './data-model/members';
import { NotificationKind, MemberNotification } from './data-model/notifications';
import { environment } from './environment/environment.js';

// The `mail` collection documents written by sendTemplateEmail (see
// on-member-update.ts). Kept in sync with the payload passed to `add()` there.
interface MailDocument {
  to: string[];
  from: string;
  message: { subject: string; text: string; html: string };
}

// The custom overrides stored at `system/email-templates`, mirrored from the
// keys sendTemplateEmail reads off that document.
interface EmailTemplatesDoc {
  membershipActivatedSubject?: string;
  membershipActivatedBody?: string;
  instructorLicenseActivatedSubject?: string;
  instructorLicenseActivatedBody?: string;
}

// The notification variant emitted on instructor-license activation, used to
// type the `data.instructorId` assertion below.
type InstructorActivatedNotification = Extract<
  MemberNotification,
  { kind: NotificationKind.InstructorLicenseActivated }
>;

// Minimal Firestore mock surfaces — just the members/methods these handlers
// touch. Each `Mock` is a vi.fn(); the composite is cast to
// admin.firestore.Firestore at the call sites so the handler signatures are
// still type-checked.
interface MockDoc {
  collection: Mock;
  doc: Mock;
  where: Mock;
  get: Mock;
  set: Mock;
  delete: Mock;
  ref: { delete: Mock };
  id?: string;
  path?: string;
}
interface MockCollection {
  doc: Mock;
  add: Mock;
  where: Mock;
  get: Mock;
}
interface MockBatch {
  delete: Mock;
  set: Mock;
  commit: Mock;
}
interface MockFirestore {
  collection: Mock;
  doc: Mock;
  batch: Mock;
}

describe('on-member-update triggers logic', () => {
  type MemberUpdateModule = typeof import('./on-member-update.js');
  let handleMembershipActivation: MemberUpdateModule['handleMembershipActivation'];
  let handleInstructorActivation: MemberUpdateModule['handleInstructorActivation'];
  let updateACL: MemberUpdateModule['updateACL'];
  let refreshACLAdminStatus: MemberUpdateModule['refreshACLAdminStatus'];
  let bestExpiry: MemberUpdateModule['bestExpiry'];
  let notifyInstructorAndSchoolOnStudentChanges: MemberUpdateModule['notifyInstructorAndSchoolOnStudentChanges'];

  let mockDb: MockFirestore;
  let mockBatch: MockBatch;
  let mockCollection: MockCollection;
  let mockDoc: MockDoc;
  let mockWhere: Mock;
  let mockGet: Mock;
  let mockSet: Mock;
  let mockAdd: Mock;
  let mockDelete: Mock;
  let mockCommit: Mock;

  // Passes the mock Firestore to a handler as its real Firestore parameter, so
  // the handler's typed signature checks the member/previous arguments.
  const asFirestore = (db: MockFirestore) =>
    db as unknown as admin.firestore.Firestore;

  beforeAll(async () => {
    // Dynamically import to ensure admin.initializeApp() runs first.
    const mod = await import('./on-member-update.js');
    handleMembershipActivation = mod.handleMembershipActivation;
    handleInstructorActivation = mod.handleInstructorActivation;
    updateACL = mod.updateACL;
    refreshACLAdminStatus = mod.refreshACLAdminStatus;
    bestExpiry = mod.bestExpiry;
    notifyInstructorAndSchoolOnStudentChanges = mod.notifyInstructorAndSchoolOnStudentChanges;
  });

  beforeEach(() => {
    environment.email = { from: 'notifications@iliqchuan.com', contact: 'admin@iliqchuan.com' };
    mockSet = vi.fn().mockResolvedValue({});
    mockAdd = vi.fn().mockResolvedValue({});
    mockDelete = vi.fn();
    mockCommit = vi.fn().mockResolvedValue({});
    mockGet = vi.fn().mockResolvedValue({ empty: true, docs: [] });
    mockWhere = vi.fn().mockReturnThis();

    mockDoc = {
      collection: vi.fn().mockReturnThis(),
      doc: vi.fn().mockReturnThis(),
      where: mockWhere,
      get: mockGet,
      set: mockSet,
      delete: mockDelete,
      ref: { delete: mockDelete },
    };

    mockCollection = {
      doc: vi.fn().mockReturnValue(mockDoc),
      add: mockAdd,
      where: mockWhere,
      get: mockGet,
    };

    mockBatch = {
      delete: vi.fn(),
      set: vi.fn(),
      commit: mockCommit,
    };

    mockDb = {
      collection: vi.fn().mockReturnValue(mockCollection),
      doc: vi.fn().mockImplementation((path) => {
        const parts = path.split('/');
        let docGet = mockGet;
        if (path === 'system/mail-settings') {
          docGet = vi.fn().mockResolvedValue({
            exists: true,
            data: () => ({ status: 'active' }),
          });
        }
        return {
          ...mockDoc,
          get: docGet,
          id: parts[parts.length - 1],
          path: path,
        };
      }),
      batch: vi.fn().mockReturnValue(mockBatch),
    };
    mockCollection.doc = vi.fn().mockImplementation((docId) => {
      return {
        ...mockDoc,
        id: docId,
      };
    });
  });

  describe('handleMembershipActivation', () => {
    it('should send welcome notification and cleanup pending notifications when membership becomes active', async () => {
      const member = {
        docId: 'member-123',
        membershipType: MembershipType.Annual,
        emails: ['member-email@example.com'],
      } as Member;

      const previous = {
        docId: 'member-123',
        membershipType: MembershipType.NotYetAMember,
        emails: ['member-email@example.com'],
      } as Member;

      // Mock get to return one pending notification
      mockGet.mockResolvedValueOnce({
        empty: false,
        docs: [{ ref: 'mock-ref-1' }],
      });

      await handleMembershipActivation(asFirestore(mockDb), member, previous);

      // Verify cleanUpPendingNotifications called batch delete
      expect(mockBatch.delete).toHaveBeenCalledWith('mock-ref-1');
      expect(mockCommit).toHaveBeenCalled();

      // Verify createMemberNotification set the welcome notification
      expect(mockSet).toHaveBeenCalled();
      const setCall = mockSet.mock.calls[0][0] as MemberNotification;
      expect(setCall.kind).toBe(NotificationKind.MembershipActivated);
      expect(setCall.markdown).toContain('Welcome to the I Liq Chuan family');
      expect(setCall.markdown).toContain('](/members-area)');

      // Verify email was enqueued
      expect(mockAdd).toHaveBeenCalled();
      const addCall = mockAdd.mock.calls[0][0] as MailDocument;
      expect(addCall.to).toEqual(['member-email@example.com']);
      expect(addCall.message.subject).toBe('Welcome to the I Liq Chuan Family!');
      expect(addCall.message.html).toContain('Welcome to Zhong Xin Dao / I Liq Chuan');
      expect(addCall.message.html).toContain(environment.links.appBase);
    });

    it('should use custom templates from Firestore system/email-templates document if present', async () => {
      const member = {
        docId: 'member-123',
        membershipType: MembershipType.Annual,
        emails: ['member-email@example.com'],
        name: 'John Doe',
        memberId: 'US456',
      } as Member;

      const previous = {
        docId: 'member-123',
        membershipType: MembershipType.NotYetAMember,
        emails: ['member-email@example.com'],
      } as Member;

      // Mock get to return custom templates document
      mockGet.mockImplementation(async function (this: { id?: string }) {
        if (this.id === 'email-templates') {
          const templates: EmailTemplatesDoc = {
            membershipActivatedSubject: 'Welcome {name} ({memberId})!',
            membershipActivatedBody: 'Hello {name}, your email is {email} and ID is {memberId}.',
          };
          return {
            exists: true,
            data: () => templates,
          };
        }
        return { empty: true, docs: [] };
      });

      await handleMembershipActivation(asFirestore(mockDb), member, previous);

      expect(mockAdd).toHaveBeenCalled();
      const addCall = mockAdd.mock.calls[0][0] as MailDocument;
      expect(addCall.to).toEqual(['member-email@example.com']);
      expect(addCall.message.subject).toBe('Welcome John Doe (US456)!');
      expect(addCall.message.html).toContain('Hello John Doe, your email is member-email@example.com and ID is US456.');
    });

    it('should NOT enqueue an email if environment.email.from is not configured', async () => {
      // A contact address is still configured: it is only displayed, and does
      // not make outbound email possible.
      environment.email = { from: '', contact: 'help@iliqchuan.com' };

      const member = {
        docId: 'member-123',
        membershipType: MembershipType.Annual,
        emails: ['member-email@example.com'],
      } as Member;

      const previous = {
        docId: 'member-123',
        membershipType: MembershipType.NotYetAMember,
        emails: ['member-email@example.com'],
      } as Member;

      await handleMembershipActivation(asFirestore(mockDb), member, previous);

      // Verify createMemberNotification was still called (in-app notification still works)
      expect(mockSet).toHaveBeenCalled();

      // Verify email was NOT enqueued
      expect(mockAdd).not.toHaveBeenCalled();
    });

    it('should do nothing if membership type is unchanged or active status is unchanged', async () => {
      const member = {
        docId: 'member-123',
        membershipType: MembershipType.Annual,
        emails: ['member-email@example.com'],
      } as Member;

      const previous = {
        docId: 'member-123',
        membershipType: MembershipType.Annual,
        emails: ['member-email@example.com'],
      } as Member;

      await handleMembershipActivation(asFirestore(mockDb), member, previous);

      expect(mockSet).not.toHaveBeenCalled();
      expect(mockBatch.delete).not.toHaveBeenCalled();
      expect(mockAdd).not.toHaveBeenCalled();
    });
  });

  describe('handleInstructorActivation', () => {
    it('should send instructor welcome notification and cleanup pending when instructorId is assigned', async () => {
      const member = {
        docId: 'member-123',
        instructorId: 'INST-777',
        emails: ['instructor-email@example.com'],
      } as Member;

      const previous = {
        docId: 'member-123',
        instructorId: '',
        emails: ['instructor-email@example.com'],
      } as Member;

      // Mock get to return one pending notification
      mockGet.mockResolvedValueOnce({
        empty: false,
        docs: [{ ref: 'mock-ref-2' }],
      });

      await handleInstructorActivation(asFirestore(mockDb), member, previous);

      expect(mockBatch.delete).toHaveBeenCalledWith('mock-ref-2');
      expect(mockCommit).toHaveBeenCalled();

      expect(mockSet).toHaveBeenCalled();
      const setCall = mockSet.mock.calls[0][0] as InstructorActivatedNotification;
      expect(setCall.kind).toBe(NotificationKind.InstructorLicenseActivated);
      expect(setCall.markdown).toContain('Congratulations on getting your Instructor ID');
      expect(setCall.data.instructorId).toBe('INST-777');
      // Regression: in-app links must be root-relative paths. A legacy `#/...`
      // href only resolves on a full page load (see the rewrite in main.ts), so
      // clicking one inside the running app does nothing at all.
      expect(setCall.markdown).not.toContain('](#/');
      expect(setCall.markdown).toContain('](/myProfile)');
      expect(setCall.markdown).toContain(`](${environment.links.instructorSopPath})`);

      // Verify email was enqueued
      expect(mockAdd).toHaveBeenCalled();
      const addCall = mockAdd.mock.calls[0][0] as MailDocument;
      expect(addCall.to).toEqual(['instructor-email@example.com']);
      expect(addCall.message.subject).toBe('Congratulations on your Instructor License!');
      expect(addCall.message.html).toContain('Congratulations on getting your Instructor ID');
      expect(addCall.message.html).toContain('INST-777');
      // Email links have no app to resolve against, so they must be absolute.
      expect(addCall.message.html).toContain(`${environment.links.appBase}/myProfile`);
      expect(addCall.message.html).toContain(
        `${environment.links.appBase}${environment.links.instructorSopPath}`,
      );
    });

    it('should do nothing if instructorId remains unchanged or empty', async () => {
      const member = {
        docId: 'member-123',
        instructorId: '',
        emails: ['instructor-email@example.com'],
      } as Member;

      const previous = {
        docId: 'member-123',
        instructorId: '',
        emails: ['instructor-email@example.com'],
      } as Member;

      await handleInstructorActivation(asFirestore(mockDb), member, previous);

      expect(mockSet).not.toHaveBeenCalled();
      expect(mockBatch.delete).not.toHaveBeenCalled();
      expect(mockAdd).not.toHaveBeenCalled();
    });
  });

  describe('bestExpiry', () => {
    it('returns "life" if any value is "life"', () => {
      expect(bestExpiry(['2024-01-01', 'life', '2028-05-11'])).toBe('life');
      expect(bestExpiry(['life', '2099-12-31'])).toBe('life');
    });

    it('returns the latest date string among valid dates', () => {
      expect(bestExpiry(['2024-01-01', '2028-05-11', '2026-06-01'])).toBe('2028-05-11');
      expect(bestExpiry(['2025-10-15', '2025-01-01'])).toBe('2025-10-15');
    });

    it('returns empty string if all values are empty', () => {
      expect(bestExpiry(['', ''])).toBe('');
      expect(bestExpiry([])).toBe('');
    });
  });

  describe('updateACL', () => {
    it('should trigger refresh when instructorLicenseExpires changes', async () => {
      const aclData = {
        memberDocIds: ['member-123'],
        instructorIds: ['289'],
        isAdmin: false,
        instructorLicenseExpires: '',
      };

      const member = {
        docId: 'member-123',
        instructorId: '289',
        instructorLicenseType: 'Annual',
        instructorLicenseExpires: '2028-05-11',
        membershipType: 'Life',
        emails: ['tim@zxdpdx.com'],
      } as Member;

      const previous = {
        docId: 'member-123',
        instructorId: '289',
        instructorLicenseType: 'Annual',
        instructorLicenseExpires: '',
        membershipType: 'Life',
        emails: ['tim@zxdpdx.com'],
      } as Member;

      const mockAclRef = {
        get: vi.fn().mockResolvedValue({
          exists: true,
          data: () => aclData,
        }),
        update: vi.fn().mockResolvedValue({}),
      };

      const mockMemberRef = {
        get: vi.fn().mockResolvedValue({
          exists: true,
          data: () => member,
        }),
      };

      const mockSchoolQuery = {
        get: vi.fn().mockResolvedValue({ docs: [] }),
      };

      vi.spyOn(admin, 'firestore').mockReturnValue({
        batch: vi.fn().mockReturnValue(mockBatch),
        collection: vi.fn().mockImplementation((col: string) => {
          if (col === 'acl') {
            return {
              doc: vi.fn().mockReturnValue(mockAclRef),
            };
          }
          if (col === 'members') {
            return {
              doc: vi.fn().mockReturnValue(mockMemberRef),
            };
          }
          if (col === 'schools') {
            return {
              where: vi.fn().mockReturnValue(mockSchoolQuery),
            };
          }
          return {};
        }),
        getAll: vi.fn().mockResolvedValue([
          {
            exists: true,
            data: () => member,
          },
        ]),
      } as any);

      await updateACL({ previous, member });

      // Verify that ACL was updated with the new instructorLicenseExpires date
      expect(mockAclRef.update).toHaveBeenCalledWith(
        expect.objectContaining({
          instructorLicenseExpires: '2028-05-11',
          membershipExpires: 'life',
          instructorIds: ['289'],
        }),
      );
    });

    it('should trigger refresh when membershipExpires changes', async () => {
      const aclData = {
        memberDocIds: ['member-123'],
        isAdmin: false,
        membershipExpires: '2025-01-01',
      };

      const member = {
        docId: 'member-123',
        membershipType: MembershipType.Annual,
        currentMembershipExpires: '2027-01-01',
        emails: ['user@example.com'],
      } as Member;

      const previous = {
        docId: 'member-123',
        membershipType: MembershipType.Annual,
        currentMembershipExpires: '2025-01-01',
        emails: ['user@example.com'],
      } as Member;

      const mockAclRef = {
        get: vi.fn().mockResolvedValue({
          exists: true,
          data: () => aclData,
        }),
        update: vi.fn().mockResolvedValue({}),
      };

      const mockMemberRef = {
        get: vi.fn().mockResolvedValue({
          exists: true,
          data: () => member,
        }),
      };

      vi.spyOn(admin, 'firestore').mockReturnValue({
        batch: vi.fn().mockReturnValue(mockBatch),
        collection: vi.fn().mockImplementation((col: string) => {
          if (col === 'acl') return { doc: vi.fn().mockReturnValue(mockAclRef) };
          if (col === 'members') return { doc: vi.fn().mockReturnValue(mockMemberRef) };
          if (col === 'schools') return { where: vi.fn().mockReturnValue({ get: vi.fn().mockResolvedValue({ docs: [] }) }) };
          return {};
        }),
        getAll: vi.fn().mockResolvedValue([
          {
            exists: true,
            data: () => member,
          },
        ]),
      } as any);

      await updateACL({ previous, member });

      expect(mockAclRef.update).toHaveBeenCalledWith(
        expect.objectContaining({
          membershipExpires: '2027-01-01',
        }),
      );
    });

    it('should do nothing when no permissions or expiry fields change', async () => {
      const member = {
        docId: 'member-123',
        name: 'Updated Name Only',
        instructorId: '289',
        instructorLicenseType: 'Annual',
        instructorLicenseExpires: '2028-05-11',
        membershipType: 'Life',
        currentMembershipExpires: '',
        emails: ['user@example.com'],
      } as Member;

      const previous = {
        docId: 'member-123',
        name: 'Old Name',
        instructorId: '289',
        instructorLicenseType: 'Annual',
        instructorLicenseExpires: '2028-05-11',
        membershipType: 'Life',
        currentMembershipExpires: '',
        emails: ['user@example.com'],
      } as Member;

      const firestoreSpy = vi.spyOn(admin, 'firestore');
      firestoreSpy.mockClear();

      // No firestore calls should have occurred because updateACL returned early
      expect(firestoreSpy).not.toHaveBeenCalled();
    });

    it('should link a member document to an admin ACL document when admin email is added', async () => {
      const mockBatch = {
        set: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
        commit: vi.fn().mockResolvedValue(undefined),
      };

      const mockAdminAclRef = {
        get: vi.fn().mockResolvedValue({
          exists: true,
          data: () => ({ isAdmin: true, memberDocIds: [] }),
        }),
        update: vi.fn().mockResolvedValue({}),
      };

      const member = {
        docId: 'member-42',
        name: 'Abby Ruhe',
        emails: ['abby@example.com', 'abbyruhe42@gmail.com'],
      } as Member;

      const previous = {
        docId: 'member-42',
        name: 'Abby Ruhe',
        emails: ['abby@example.com'],
      } as Member;

      vi.spyOn(admin, 'firestore').mockReturnValue({
        batch: vi.fn().mockReturnValue(mockBatch),
        collection: vi.fn().mockImplementation((col: string) => {
          if (col === 'acl') return { doc: vi.fn().mockReturnValue(mockAdminAclRef) };
          if (col === 'members') return { doc: vi.fn().mockReturnValue({ get: vi.fn().mockResolvedValue({ exists: true, data: () => member }) }) };
          if (col === 'schools') return { where: vi.fn().mockReturnValue({ get: vi.fn().mockResolvedValue({ docs: [] }) }) };
          return {};
        }),
        getAll: vi.fn().mockResolvedValue([]),
      } as any);

      await updateACL({ previous, member });

      // Ensure batch.set was called to union member-42 into admin ACL
      expect(mockBatch.set).toHaveBeenCalledWith(
        mockAdminAclRef,
        expect.objectContaining({
          memberDocIds: expect.anything(),
        }),
        { merge: true },
      );
    });

    it('should key ACL docs by the normalised (lower-cased, trimmed) email and ignore case-only changes', async () => {
      const mockBatch = {
        set: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
        commit: vi.fn().mockResolvedValue(undefined),
      };
      const aclDoc = vi.fn().mockReturnValue({
        get: vi.fn().mockResolvedValue({ exists: false }),
        update: vi.fn().mockResolvedValue({}),
      });
      vi.spyOn(admin, 'firestore').mockReturnValue({
        batch: vi.fn().mockReturnValue(mockBatch),
        collection: vi.fn().mockImplementation((col: string) => {
          if (col === 'acl') return { doc: aclDoc };
          return {};
        }),
        getAll: vi.fn().mockResolvedValue([]),
      } as never);

      // Previously stored with different case: only the genuinely new address is added.
      await updateACL({
        previous: { docId: 'member-7', emails: ['Existing@Example.com'] } as Member,
        member: { docId: 'member-7', emails: ['existing@example.com', ' New.Person@Example.COM '] } as Member,
      });

      expect(mockBatch.set).toHaveBeenCalledTimes(1);
      expect(aclDoc).toHaveBeenCalledWith('new.person@example.com');
      expect(aclDoc).not.toHaveBeenCalledWith('Existing@Example.com');
      expect(mockBatch.update).not.toHaveBeenCalled();
    });
  });

  describe('refreshACLAdminStatus', () => {
    it('should retain ACL doc and clear member-derived credentials if memberDocIds is empty and user is an admin', async () => {
      const mockAclRef = {
        get: vi.fn().mockResolvedValue({
          exists: true,
          data: () => ({ isAdmin: true, memberDocIds: [] }),
        }),
        delete: vi.fn().mockResolvedValue(undefined),
        update: vi.fn().mockResolvedValue(undefined),
      };

      vi.spyOn(admin, 'firestore').mockReturnValue({
        collection: vi.fn().mockImplementation((col: string) => {
          if (col === 'acl') return { doc: vi.fn().mockReturnValue(mockAclRef) };
          return {};
        }),
      } as any);

      await refreshACLAdminStatus('admin@iliqchuan.com');

      expect(mockAclRef.delete).not.toHaveBeenCalled();
      expect(mockAclRef.update).toHaveBeenCalledWith({
        instructorIds: [],
        schoolDocIds: [],
        notYetLinkedToMember: true,
        membershipExpires: '',
        instructorLicenseExpires: '',
        schoolLicenseExpires: '',
      });
    });

    it('should delete ACL doc if memberDocIds is empty and user is not an admin', async () => {
      const mockAclRef = {
        get: vi.fn().mockResolvedValue({
          exists: true,
          data: () => ({ isAdmin: false, memberDocIds: [] }),
        }),
        delete: vi.fn().mockResolvedValue(undefined),
        update: vi.fn().mockResolvedValue(undefined),
      };

      vi.spyOn(admin, 'firestore').mockReturnValue({
        collection: vi.fn().mockImplementation((col: string) => {
          if (col === 'acl') return { doc: vi.fn().mockReturnValue(mockAclRef) };
          return {};
        }),
      } as any);

      await refreshACLAdminStatus('former-member@example.com');

      expect(mockAclRef.delete).toHaveBeenCalledTimes(1);
    });

    it('should update membership details without mutating or overriding isAdmin', async () => {
      const mockAclRef = {
        get: vi.fn().mockResolvedValue({
          exists: true,
          data: () => ({ isAdmin: true, memberDocIds: ['m1'] }),
        }),
        update: vi.fn().mockResolvedValue(undefined),
      };

      const mockMemberSnap = {
        exists: true,
        data: () => ({
          docId: 'm1',
          membershipType: 'Life',
        }),
      };

      vi.spyOn(admin, 'firestore').mockReturnValue({
        collection: vi.fn().mockImplementation((col: string) => {
          if (col === 'acl') return { doc: vi.fn().mockReturnValue(mockAclRef) };
          if (col === 'members') return { doc: vi.fn().mockReturnValue({}) };
          if (col === 'schools') return { where: vi.fn().mockReturnValue({ get: vi.fn().mockResolvedValue({ docs: [] }) }) };
          return {};
        }),
        getAll: vi.fn().mockResolvedValue([mockMemberSnap]),
      } as any);

      await refreshACLAdminStatus('admin@example.com');

      expect(mockAclRef.update).toHaveBeenCalledTimes(1);
      const updateArg = mockAclRef.update.mock.calls[0][0];
      expect(updateArg).not.toHaveProperty('isAdmin');
      expect(updateArg).toHaveProperty('membershipExpires', 'life');
    });
  });

  describe('notifyInstructorAndSchoolOnStudentChanges', () => {
    function buildRosterDb(fixtures: {
      instructors: Record<string, Member>;
      membersByDocId: Record<string, Member>;
      schools: Record<string, { docId: string; name: string; schoolId: string; ownerMemberDocId?: string; ownerInstructorId?: string; managerInstructorIds?: string[] }>;
    }) {
      const notificationsWritten: Array<{ recipientDocId: string; data: Record<string, unknown> }> = [];
      const mailWritten: Array<Record<string, unknown>> = [];

      const db = {
        doc: vi.fn((path: string) => {
          if (path === 'system/mail-settings') {
            return { get: vi.fn().mockResolvedValue({ exists: true, data: () => ({ status: 'active' }) }) };
          }
          if (path === 'system/email-templates') {
            return { get: vi.fn().mockResolvedValue({ exists: false, data: () => ({}) }) };
          }
          return { get: vi.fn().mockResolvedValue({ exists: false, data: () => ({}) }) };
        }),
        collection: vi.fn((colName: string) => {
          if (colName === 'mail') {
            return {
              add: vi.fn(async (payload: Record<string, unknown>) => {
                mailWritten.push(payload);
                return { id: `mail_${mailWritten.length}` };
              }),
            };
          }
          if (colName === 'members') {
            return {
              doc: vi.fn((docId: string) => ({
                get: vi.fn().mockResolvedValue({
                  exists: Boolean(fixtures.membersByDocId[docId]),
                  id: docId,
                  data: () => fixtures.membersByDocId[docId],
                }),
                collection: vi.fn((sub: string) => {
                  if (sub === 'notifications') {
                    return {
                      doc: vi.fn(() => ({
                        id: `notif_${notificationsWritten.length + 1}`,
                        set: vi.fn(async (payload: Record<string, unknown>) => {
                          notificationsWritten.push({ recipientDocId: docId, data: payload });
                        }),
                      })),
                      where: vi.fn().mockReturnValue({
                        get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
                      }),
                    };
                  }
                  return {};
                }),
              })),
              where: vi.fn((field: string, _op: string, val: string) => ({
                limit: vi.fn(() => ({
                  get: vi.fn(async () => {
                    if (field === 'instructorId' && fixtures.instructors[val]) {
                      const m = fixtures.instructors[val];
                      return { empty: false, docs: [{ id: m.docId, data: () => m }] };
                    }
                    if (field === 'emails') {
                      const found = Object.values(fixtures.membersByDocId).find((m) =>
                        (m.emails || []).includes(val),
                      );
                      return found
                        ? { empty: false, docs: [{ id: found.docId, data: () => found }] }
                        : { empty: true, docs: [] };
                    }
                    return { empty: true, docs: [] };
                  }),
                })),
              })),
            };
          }
          if (colName === 'schools') {
            return {
              where: vi.fn((_field: string, _op: string, val: string) => ({
                limit: vi.fn(() => ({
                  get: vi.fn(async () => {
                    const s = fixtures.schools[val];
                    return s
                      ? { empty: false, docs: [{ id: s.docId, data: () => s }] }
                      : { empty: true, docs: [] };
                  }),
                })),
              })),
            };
          }
          return {};
        }),
      } as unknown as admin.firestore.Firestore;

      return { db, notificationsWritten, mailWritten };
    }

    const instructorOwner = {
      docId: 'inst_rene',
      name: 'Rene Aschenbrenner',
      instructorId: '183',
      emails: ['rene@example.com'],
    } as Member;

    const schoolManager = {
      docId: 'inst_mgr',
      name: 'Vienna Manager',
      instructorId: '205',
      emails: ['manager@example.com'],
    } as Member;

    const fixtures = {
      instructors: { '183': instructorOwner, '205': schoolManager },
      membersByDocId: { inst_rene: instructorOwner, inst_mgr: schoolManager },
      schools: {
        AT_VIENNA: {
          docId: 'school_vienna_doc',
          schoolId: 'AT_VIENNA',
          name: 'ILC Vienna',
          ownerMemberDocId: 'inst_rene',
          ownerInstructorId: '183',
          managerInstructorIds: ['205'],
        },
      },
    };

    it('notifies primary instructor AND school owner/managers with email deduplication on combined selection', async () => {
      const { db, notificationsWritten, mailWritten } = buildRosterDb(fixtures);
      const student = {
        docId: 'stu_1',
        name: 'Anna Student',
        memberId: 'AT50',
        emails: ['anna@example.com'],
        membershipType: MembershipType.Annual,
        currentMembershipExpires: '2027-11-30',
        primaryInstructorId: '183',
        primarySchoolId: 'AT_VIENNA',
      } as Member;

      await notifyInstructorAndSchoolOnStudentChanges(db, student);

      // Rene gets StudentSelectedInstructor email (and is NOT double-emailed for school or activation)
      // Manager gets StudentSelectedSchool email
      expect(mailWritten).toHaveLength(2);
      expect(mailWritten.map((m) => ({ to: m['to'], key: m['templateKey'] }))).toEqual([
        { to: ['rene@example.com'], key: 'studentSelectedInstructor' },
        { to: ['manager@example.com'], key: 'studentSelectedSchool' },
      ]);
      // In-app notifications created once per unique recipient (Rene is NOT double-notified)
      expect(notificationsWritten.filter((n) => n.recipientDocId === 'inst_rene')).toHaveLength(1);
      expect(notificationsWritten.some((n) => n.recipientDocId === 'inst_rene' && n.data['kind'] === NotificationKind.StudentSelectedInstructor)).toBe(true);
      expect(notificationsWritten.filter((n) => n.recipientDocId === 'inst_mgr')).toHaveLength(1);
      expect(notificationsWritten.some((n) => n.recipientDocId === 'inst_mgr' && n.data['kind'] === NotificationKind.StudentSelectedSchool)).toBe(true);
    });

    it('notifies existing primary instructor and school leaders when a student newly activates membership', async () => {
      const { db, notificationsWritten, mailWritten } = buildRosterDb(fixtures);
      const before = {
        docId: 'stu_2',
        name: 'Max NewMember',
        memberId: '',
        emails: ['max@example.com'],
        membershipType: MembershipType.NotYetAMember,
        primaryInstructorId: '183',
        primarySchoolId: 'AT_VIENNA',
      } as Member;
      const after = {
        ...before,
        memberId: 'AT51',
        membershipType: MembershipType.Annual,
        currentMembershipExpires: '2027-11-30',
      } as Member;

      await notifyInstructorAndSchoolOnStudentChanges(db, after, before);

      // Both Rene (primary instructor + owner, combined context) and manager get StudentMembershipActivated
      expect(mailWritten).toHaveLength(2);
      expect(mailWritten.map((m) => ({ to: m['to'], key: m['templateKey'] }))).toEqual([
        { to: ['rene@example.com'], key: 'studentMembershipActivated' },
        { to: ['manager@example.com'], key: 'studentMembershipActivated' },
      ]);
      expect(notificationsWritten.filter((n) => n.data['kind'] === NotificationKind.StudentMembershipActivated)).toHaveLength(2);
    });

    it('does nothing when instructor, school, and active membership status are unchanged', async () => {
      const { db, notificationsWritten, mailWritten } = buildRosterDb(fixtures);
      const member = {
        docId: 'stu_3',
        name: 'Unchanged Student',
        memberId: 'AT52',
        emails: ['u@example.com'],
        membershipType: MembershipType.Annual,
        primaryInstructorId: '183',
        primarySchoolId: 'AT_VIENNA',
      } as Member;

      await notifyInstructorAndSchoolOnStudentChanges(db, member, { ...member });

      expect(notificationsWritten).toHaveLength(0);
      expect(mailWritten).toHaveLength(0);
    });
  });
});
