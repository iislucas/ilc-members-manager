# Class Check-In & Attendance Tracking

This document describes the architecture, data model, QR code flows, standalone PWA installation, and security rules for **Class Check-In & Attendance Tracking**.

## Availability, Opt-In & Graduation

Class Check-In & Attendance has graduated out of the admin **Settings -> Features** testing panel (no fishfood/beta badge). An emergency `Off` kill switch remains honored via `/system/feature-flags` (`classCheckIn: { stage: 'off' }`).

- **Explicit Opt-In (`classCheckInEnabled`)**: Instructors (in **My Profile** / **Member Details**) and school managers (in **School Edit**) opt in via the **Enable Class Check-In & Attendance** checkbox right under their **Class Calendar** field. The toggle requires a valid Google Class Calendar link (`publicClassGoogleCalendarId` / `schoolClassGoogleCalendarId`) to enable, and clearing the calendar link automatically turns check-in off.
- **Train Tab & Navigation Menu**: Automatically shown for admins and any signed-in member whose primary school, primary instructor, managed school, or own instructor profile has **both** a linked Google Class Calendar **and** `classCheckInEnabled: true`.
- **School & Instructor Pages**: Whenever a school or instructor has opted in with a linked Google Class Calendar, a **Check In** button appears on their public profile (`/school-profile/:schoolId`, `/instructors/:instructorId`), directory cards (**Find a School**, **Find an Instructor**, **Schools** list), and **Class Calendar** view.
- **Edit & Settings Pages**: Both School Edit (`/schools/:schoolId/edit`, `/my-schools/:schoolId/edit`) and Member/Instructor Profile Edit (`/members/:id`, `/my-profile`) surface quick links to **Class Calendar**, **Class Check-In**, **Check-In Settings**, **Check-In QR Codes**, **Attendance Roster**, and **Student Balances** once check-in is enabled.

## Routes & Flows

| Route | Purpose | Access |
| --- | --- | --- |
| `/check-in?tab=favorites\|now\|history\|settings` | Student Check-In Hub (linked from the **Train** tab). Includes **Favorites** (with live per-calendar balance pills), **Check-In Now** (location + time ranking), **My Attendance** (cached per-calendar balance cards + filterable attended classes list), and **Settings**. | Public (inline sign-in for check-in & history) |
| `/check-in/school/:schoolId?tab=forthcoming\|past` | School Calendar Check-In page (target of the permanent Calendar QR code and installable as a standalone PWA). Top-level pill bar separates **Forthcoming Classes** from **Past Classes** (last 7 days for retrospective check-in), shows the signed-in student's live balance pill + ledger link, and supports 1-tap check-in. | Public (inline sign-in for check-in) |
| `/check-in/instructor/:instructorId?tab=forthcoming\|past` | Instructor Calendar Check-In page (same behavior for an instructor's class calendar). | Public (inline sign-in for check-in) |
| `/check-in/school/:schoolId/class/:eventId` | Class-specific Check-In page (target of a class-specific QR code). | Public (inline sign-in for check-in) |
| `/check-in/instructor/:instructorId/class/:eventId` | Class-specific Check-In page for an instructor's class. | Public (inline sign-in for check-in) |
| `/schools/:schoolId/attendance?tab=qr\|roster\|students\|settings&eventId=...` | School owner/manager/admin hub: QR poster generator, Attendance Roster (by class/date with student balance badges), Students & Balances (cached summaries, manual class credit & monthly pass grants), and Balance Settings. | School managers & admins |
| `/instructors/:instructorId/attendance?tab=qr\|roster\|students\|settings&eventId=...` | Instructor/admin hub with the same QR, Attendance Roster, Students & Balances, and Balance Settings tabs. | Instructor owner & admins |
| `/schools/:schoolId/attendance/student/:memberDocId` | Shared **Student × School Calendar** attendance & balance ledger (single source of truth). Shows cached balance summary, running-low/expiring/owed alerts, attended classes, and class grants/monthly passes (with manual grant/revoke controls for managers). | Student (self), school managers & admins |
| `/instructors/:instructorId/attendance/student/:memberDocId` | Shared **Student × Instructor Calendar** attendance & balance ledger (single source of truth). | Student (self), instructor owner & admins |

## Standalone Check-In PWA

- Firebase Hosting rewrites `/checkin-manifest.webmanifest` to the `checkInManifest` HTTP Cloud Function (`functions/src/class-attendance/checkin-manifest.ts`).
- `PwaManifestService` dynamically points `<link rel="manifest">` and `apple-mobile-web-app-*` meta tags at `/checkin-manifest.webmanifest?ownerType=...&ownerId=...&name=...` while on check-in routes, so installing the page pins a standalone app whose `start_url` opens straight to that calendar check-in page.
- `firebase.json` permits same-origin geolocation (`Permissions-Policy: camera=(), microphone=(), geolocation=(self)`) so students who opt in can rank nearby classes by distance + time.

## Class Balances, Grants & Cached Summaries

Class attendance and balance grants are stored in **separate collections** and reconciled server-side into a **cached per-(student, calendar) summary document**:

- **Two payment models supported (and combinable)**:
  - **Per-Class Credits (`ClassGrantType.ClassCredits`)**: Grants add (or adjust) class credits; each active check-in not covered by an active monthly pass consumes 1 credit.
  - **Monthly Passes (`ClassGrantType.MonthlyPass`)**: Grants unlimited classes within `[validFrom, validUntil]` (`YYYY-MM-DD`, inclusive). The grant UI supports specifying a start date (defaulting to the 1st of the current month) and duration in `N` months, auto-computing the inclusive end date. Check-ins on dates covered by an active monthly pass do **not** consume per-class credits (hybrid friendly).
- **Check-in time window**: Check-in opens **1 hour before a class starts** and remains open **retrospectively** for past classes (enforced both in the UI and server-side in `validateEventPayload`). Classes more than 1 hour in the future cannot be checked in to yet.
- **Undo notifications**: When a student undoes their own class attendance, the UI shows an inline confirmation warning first, and `cancelClassCheckIn` sends a `ClassCheckInUndone` notification to the corresponding instructor or school owner/managers with a direct link to the student's ledger.
- **Manual grants now, automated payments later**: Grants are created manually by school owners/managers, instructors, or admins (`source: Manual`). The schema includes `source: StripeOrder` and `orderDocId` so automated Stripe top-ups can drop straight into the same ledger later.
- **Sensible calendar defaults & running-low alerts**: Each calendar has defaults in `/class_calendar_settings/{ownerType}__{ownerId}` (`defaultPaymentModel: Both`, `defaultClassPackSize: 10`, `lowBalanceWarningThreshold: 2`, `monthlyExpiryWarningDays: 7`, `allowCheckInWhenBalanceEmpty: true`). Both the student and instructor see the exact same `balanceStatus` (`CreditsHealthy`, `CreditsLow`, `CreditsEmpty`, `CreditsOwed`, `MonthlyActive`, `MonthlyExpiringSoon`, `MonthlyExpired`, `Untracked`).

## Firestore Collections & Security Model

- `/class_index/{entryId}` (`ClassIndexEntry`): Public read, server-only write. Populated hourly by `refreshClassIndex` and on demand by `syncClassCalendarIndex` across all schools with `schoolClassGoogleCalendarId` and instructors with `publicClassGoogleCalendarId`.
- `/class_geocode_cache/{hash}` (`GeocodeCacheEntry`): Server-only read & write. Caches venue geocoding results for 90 days.
- `/class_checkins/{checkInId}` (`ClassCheckIn`): Readable by admins, the checked-in student, school owners/managers (via ACL `schoolDocIds`), and the calendar's instructor (via ACL `memberDocIds`). Direct client writes are denied — all mutations go through validated Callable Cloud Functions (`checkInToClass`, `cancelClassCheckIn`, `manualCheckInStudent`).
- `/class_balance_grants/{grantId}` (`ClassBalanceGrant`): Separate ledger of manual (and future Stripe) class credit & monthly pass grants. Readable by admins, the student, and the calendar owner/managers; server-only write via `grantClassBalance` and `revokeClassBalanceGrant`.
- `/class_attendance_summaries/{ownerType}__{ownerId}__{memberDocId}` (`StudentCalendarAttendanceSummary`): Cached per-(student, calendar) attendance totals, credit balance, active monthly pass window, and `balanceStatus`. Recomputed atomically on every check-in, cancellation, grant, revocation, or settings change (and on demand via `recomputeCalendarAttendanceSummaries`). Readable by admins, the student, and the calendar owner/managers; server-only write.
- `/class_calendar_settings/{ownerType}__{ownerId}` (`ClassCalendarSettings`): Public read, server-only write via `updateClassCalendarSettings`. Stores calendar payment model defaults and warning thresholds.
- `/members/{memberDocId}/checkInPreferences/default` (`CheckInPreferences`): Readable and writable by the member owner (with `serverTimestamp()` check on `lastUpdated`) or admins. Stores favorite school/instructor calendars and geolocation preference.
