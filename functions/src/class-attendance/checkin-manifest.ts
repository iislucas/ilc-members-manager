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
import { ClassCalendarOwnerType } from '../data-model/class-attendance';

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

async function lookupOwnerName(
  db: admin.firestore.Firestore,
  ownerType: ClassCalendarOwnerType,
  ownerId: string,
): Promise<string> {
  try {
    if (ownerType === ClassCalendarOwnerType.School) {
      const snap = await db
        .collection(FirestoreCollection.Schools)
        .where('schoolId', '==', ownerId)
        .limit(1)
        .get();
      if (!snap.empty) {
        const school = snap.docs[0].data() as Partial<School>;
        return (school.schoolName || '').trim();
      }
    } else if (ownerType === ClassCalendarOwnerType.Instructor) {
      const snap = await db
        .collection(FirestoreCollection.Instructors)
        .where('instructorId', '==', ownerId)
        .limit(1)
        .get();
      if (!snap.empty) {
        const inst = snap.docs[0].data() as Partial<InstructorPublicData>;
        return (inst.name || '').trim();
      }
    }
  } catch (err) {
    logger.warn('Failed to resolve owner name for checkInManifest:', err);
  }
  return '';
}

export const checkInManifest = onRequest(async (req, res) => {
  const rawType = typeof req.query.ownerType === 'string' ? req.query.ownerType.trim() : '';
  const rawId = typeof req.query.ownerId === 'string' ? req.query.ownerId.trim() : '';
  let ownerName = typeof req.query.name === 'string' ? req.query.name.trim() : '';

  const ownerType: ClassCalendarOwnerType | '' =
    rawType === ClassCalendarOwnerType.School
      ? ClassCalendarOwnerType.School
      : rawType === ClassCalendarOwnerType.Instructor
        ? ClassCalendarOwnerType.Instructor
        : '';

  if (!ownerName && ownerType && SAFE_ID_PATTERN.test(rawId)) {
    ownerName = await lookupOwnerName(admin.firestore(), ownerType, rawId);
  }

  const manifest = buildCheckInManifest({
    ownerType,
    ownerId: rawId,
    ownerName,
  });

  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.status(200).send(JSON.stringify(manifest, null, 2));
});
