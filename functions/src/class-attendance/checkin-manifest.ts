/* checkin-manifest.ts
 *
 * HTTP Cloud Function serving a dynamic Web App Manifest (`application/manifest+json`)
 * at `/checkin-manifest.webmanifest` so students can save any calendar check-in page
 * (e.g. `/check-in/school/SCH-001` or `/check-in/instructor/42`) or the `/check-in`
 * hub as a standalone PWA that opens directly to that check-in page.
 */

import { onRequest } from 'firebase-functions/v2/https';
import * as admin from 'firebase-admin';
import * as logger from 'firebase-functions/logger';
import { FirestoreCollection } from '../data-model/collections';
import { School } from '../data-model/schools';
import { InstructorPublicData } from '../data-model/members';
import {
  ClassCalendarOwnerType,
  findLinkedSchoolForInstructorCalendar,
  SharedCalendarSchoolRef,
} from '../data-model/class-attendance';

export interface CheckInWebManifest {
  id: string;
  name: string;
  short_name: string;
  description: string;
  theme_color: string;
  background_color: string;
  display: 'standalone';
  scope: string;
  start_url: string;
  icons: Array<{
    src: string;
    sizes: string;
    type: string;
  }>;
}

const SAFE_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;

function truncateShortName(label: string, maxLen = 24): string {
  const cleaned = label.trim().replace(/\s+/g, ' ');
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen - 1).trimEnd() + '…';
}

// Pure builder for the check-in PWA manifest (exported for unit testing).
export function buildCheckInManifest(options: {
  ownerType?: ClassCalendarOwnerType | '';
  ownerId?: string;
  ownerName?: string;
}): CheckInWebManifest {
  const ownerType = options.ownerType || '';
  const rawOwnerId = (options.ownerId || '').trim();
  const safeOwnerId = SAFE_ID_PATTERN.test(rawOwnerId) ? rawOwnerId : '';
  const cleanName = (options.ownerName || '').trim().slice(0, 80);

  let startUrl = '/check-in';
  let name = 'ILC Class Check-In';
  let shortName = 'Class Check-In';
  let description = 'Quickly check in to I Liq Chuan classes.';

  if (
    safeOwnerId &&
    (ownerType === ClassCalendarOwnerType.School ||
      ownerType === ClassCalendarOwnerType.Instructor)
  ) {
    startUrl = `/check-in/${ownerType}/${encodeURIComponent(safeOwnerId)}`;
    const displayOwner = cleanName || safeOwnerId;
    name = `${displayOwner} – Class Check-In`;
    shortName = truncateShortName(`${displayOwner} Check-In`);
    description = `Quick class check-in for ${displayOwner}.`;
  }

  return {
    id: startUrl,
    name,
    short_name: shortName,
    description,
    theme_color: '#808080',
    background_color: '#ffffff',
    display: 'standalone',
    scope: '/',
    start_url: startUrl,
    icons: [
      {
        src: '/icons/icon-192x192.png',
        sizes: '192x192',
        type: 'image/png',
      },
      {
        src: '/icons/icon-512x512.png',
        sizes: '512x512',
        type: 'image/png',
      },
    ],
  };
}

async function resolveManifestOwner(
  db: admin.firestore.Firestore,
  ownerType: ClassCalendarOwnerType,
  ownerId: string,
  fallbackName: string,
): Promise<{ ownerType: ClassCalendarOwnerType; ownerId: string; ownerName: string }> {
  try {
    if (ownerType === ClassCalendarOwnerType.School) {
      if (fallbackName) return { ownerType, ownerId, ownerName: fallbackName };
      const snap = await db
        .collection(FirestoreCollection.Schools)
        .where('schoolId', '==', ownerId)
        .limit(1)
        .get();
      if (!snap.empty) {
        const school = snap.docs[0].data() as Partial<School>;
        return { ownerType, ownerId, ownerName: (school.schoolName || '').trim() };
      }
    } else if (ownerType === ClassCalendarOwnerType.Instructor) {
      const snap = await db
        .collection(FirestoreCollection.Instructors)
        .where('instructorId', '==', ownerId)
        .limit(1)
        .get();
      if (!snap.empty) {
        const docSnap = snap.docs[0];
        const inst = docSnap.data() as Partial<InstructorPublicData>;
        if (inst.classCheckInSeparateFromSchool !== true && inst.publicClassGoogleCalendarId) {
          const schoolsSnap = await db.collection(FirestoreCollection.Schools).get();
          const schools: SharedCalendarSchoolRef[] = schoolsSnap.docs.map((d) => {
            const s = d.data() as Partial<School>;
            return {
              docId: d.id,
              schoolId: (s.schoolId || d.id).trim(),
              schoolName: (s.schoolName || s.schoolId || d.id).trim(),
              schoolClassGoogleCalendarId: s.schoolClassGoogleCalendarId || '',
              classCheckInEnabled: s.classCheckInEnabled === true,
              ownerInstructorId: s.ownerInstructorId || '',
              ownerMemberDocId: s.ownerMemberDocId || '',
              managerInstructorIds: Array.isArray(s.managerInstructorIds)
                ? s.managerInstructorIds
                : [],
            };
          });
          const linkedSchool = findLinkedSchoolForInstructorCalendar(
            {
              docId: docSnap.id,
              instructorId: inst.instructorId || ownerId,
              primarySchoolId: inst.primarySchoolId || '',
              publicClassGoogleCalendarId: inst.publicClassGoogleCalendarId || '',
              classCheckInSeparateFromSchool: false,
            },
            schools,
            { requireCheckInEnabled: true },
          );
          if (linkedSchool) {
            return {
              ownerType: ClassCalendarOwnerType.School,
              ownerId: linkedSchool.schoolId,
              ownerName: linkedSchool.schoolName,
            };
          }
        }
        return {
          ownerType,
          ownerId,
          ownerName: fallbackName || (inst.name || '').trim(),
        };
      }
    }
  } catch (err) {
    logger.warn('Failed to resolve owner for checkInManifest:', err);
  }
  return { ownerType, ownerId, ownerName: fallbackName };
}

export const checkInManifest = onRequest(async (req, res) => {
  const rawType = typeof req.query.ownerType === 'string' ? req.query.ownerType.trim() : '';
  const rawId = typeof req.query.ownerId === 'string' ? req.query.ownerId.trim() : '';
  const queryName = typeof req.query.name === 'string' ? req.query.name.trim() : '';

  let ownerType: ClassCalendarOwnerType | '' =
    rawType === ClassCalendarOwnerType.School
      ? ClassCalendarOwnerType.School
      : rawType === ClassCalendarOwnerType.Instructor
        ? ClassCalendarOwnerType.Instructor
        : '';
  let ownerId = rawId;
  let ownerName = queryName;

  if (ownerType && SAFE_ID_PATTERN.test(rawId)) {
    const resolved = await resolveManifestOwner(admin.firestore(), ownerType, rawId, queryName);
    ownerType = resolved.ownerType;
    ownerId = resolved.ownerId;
    ownerName = resolved.ownerName;
  }

  const manifest = buildCheckInManifest({
    ownerType,
    ownerId,
    ownerName,
  });

  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.status(200).send(JSON.stringify(manifest, null, 2));
});
