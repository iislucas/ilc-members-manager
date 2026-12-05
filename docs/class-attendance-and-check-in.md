# Class Check-In & Attendance Tracking

This document describes the architecture, data model, QR code flows, standalone PWA installation, and security rules for **Class Check-In & Attendance Tracking**.

## Rollout Stage (Fishfood)

The feature is gated by `FeatureKey.ClassCheckIn` (`classCheckIn`) in `/system/feature-flags`, defaulting to `FeatureRolloutStage.Fishfood` (admins + manually allowlisted testers in `/system/feature-flags/allowlists/{email}`). Both the Angular UI (`FeatureFlagsService.classCheckInEnabled()`) and all backend Cloud Functions (`assertClassCheckInEnabled()`) enforce the flag.

## Routes & Flows

| Route | Purpose | Access |
| --- | --- | --- |
| `/check-in?tab=favorites\|now\|settings` | Student Check-In Hub (linked from the **Train** tab). Defaults to **Favorites** when the student has at least one favorite calendar saved, and to **Check-In Now** otherwise. | Public (inline sign-in for check-in) |
| `/check-in/school/:schoolId` | School Calendar Check-In page (target of the permanent Calendar QR code and installable as a standalone PWA). Ranks that calendar's classes by time relevance and links each to its class-specific check-in page. | Public (inline sign-in for check-in) |
| `/check-in/instructor/:instructorId` | Instructor Calendar Check-In page (same behavior for an instructor's class calendar). | Public (inline sign-in for check-in) |
| `/check-in/school/:schoolId/class/:eventId` | Class-specific Check-In page (target of a class-specific QR code). | Public (inline sign-in for check-in) |
| `/check-in/instructor/:instructorId/class/:eventId` | Class-specific Check-In page for an instructor's class. | Public (inline sign-in for check-in) |
| `/schools/:schoolId/attendance?tab=qr\|roster&eventId=...` | School owner/manager/admin QR poster generator & attendance roster. | School managers & admins |
| `/instructors/:instructorId/attendance?tab=qr\|roster&eventId=...` | Instructor/admin QR poster generator & attendance roster. | Instructor owner & admins |

## Standalone Check-In PWA

- Firebase Hosting rewrites `/checkin-manifest.webmanifest` to the `checkInManifest` HTTP Cloud Function (`functions/src/class-attendance/checkin-manifest.ts`).
- `PwaManifestService` dynamically points `<link rel="manifest">` and `apple-mobile-web-app-*` meta tags at `/checkin-manifest.webmanifest?ownerType=...&ownerId=...&name=...` while on check-in routes, so installing the page pins a standalone app whose `start_url` opens straight to that calendar check-in page.
- `firebase.json` permits same-origin geolocation (`Permissions-Policy: camera=(), microphone=(), geolocation=(self)`) so students who opt in can rank nearby classes by distance + time.

## Firestore Collections & Security Model

- `/class_index/{entryId}` (`ClassIndexEntry`): Public read, server-only write. Populated hourly by `refreshClassIndex` and on demand by `syncClassCalendarIndex` across all schools with `schoolClassGoogleCalendarId` and instructors with `publicClassGoogleCalendarId`.
- `/class_geocode_cache/{hash}` (`GeocodeCacheEntry`): Server-only read & write. Caches venue geocoding results for 90 days.
- `/class_checkins/{checkInId}` (`ClassCheckIn`): Readable by admins, the checked-in student, school owners/managers (via ACL `schoolDocIds`), and the calendar's instructor (via ACL `memberDocIds`). Direct client writes are denied — all mutations go through validated Callable Cloud Functions (`checkInToClass`, `cancelClassCheckIn`, `manualCheckInStudent`).
- `/members/{memberDocId}/checkInPreferences/default` (`CheckInPreferences`): Readable and writable by the member owner (with `serverTimestamp()` check on `lastUpdated`) or admins. Stores favorite school/instructor calendars and geolocation preference.
