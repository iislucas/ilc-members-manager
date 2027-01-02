---
name: codebase-architecture
description: Always read this first. Contains the key architectural patterns, component map, data flow, and how-to guides for the ILC Members Manager codebase. Saves you from re-exploring the code each session.
---

# ILC Members Manager — Architecture Reference

Read this before exploring code. It records the non-obvious patterns discovered during development.

---

## Concept → Files Map

A quick index from the high-level domain concepts to where they live in code. Use this to jump straight
to the relevant files instead of re-exploring.

### Gradings
| Aspect | Where |
|---|---|
| Type, converter, `initGrading()`, `GradingStatus` | [functions/src/data-model/gradings.ts](../../functions/src/data-model/gradings.ts) |
| Security rules (read/update per role) | `gradings` match block in [firestore.rules](../../firestore.rules) |
| Server triggers (mirroring, notifications, level-on-pass) | [functions/src/on-grading-update.ts](../../functions/src/on-grading-update.ts) |
| List / row / edit / detail / progress UI | see "Grading Component Map" below |
| Event-link picker (link a grading to an IlcEvent) | [src/app/grading-event-input/](../../src/app/grading-event-input/) |
| Client data access (`addGrading`, `updateGrading`, `getGradingById`) | [src/app/data-manager.service.ts](../../src/app/data-manager.service.ts) |

### Events
| Aspect | Where |
|---|---|
| `IlcEvent` type, `initEvent()`, `EventStatus`, `EventSourceKind` | [functions/src/data-model/events.ts](../../functions/src/data-model/events.ts) |
| Security rules (public read; owner/manager edit via ACL memberDocIds) | `events` match block in [firestore.rules](../../firestore.rules) |
| Event detail / edit / calendar UI | `src/app/event-view/`, `src/app/event-edit/`, `src/app/events-calendar/` |
| Event search + `getEventById` | [src/app/data-manager.service.ts](../../src/app/data-manager.service.ts) |

### Video on Demand (VOD) & Class Video Library
| Aspect | Where |
|---|---|
| `VideoItem`, `VideoGrant`, `VideoProgress`, `VodAccessTier`, `VodStatus`, `VodPlaybackSource` | [functions/src/data-model/vod.ts](../../functions/src/data-model/vod.ts) |
| Streaming Session & Access Verification (`getVideoPlaybackSession`) | [functions/src/vod/get-playback-session.ts](../../functions/src/vod/get-playback-session.ts) |
| Bunny Stream Adaptive HLS Signing, Webhook & Staged Migration CLI (`pnpm bunny:migrate`) | [functions/src/vod/bunny-stream.ts](../../functions/src/vod/bunny-stream.ts), [functions/src/vod/bunny-webhook.ts](../../functions/src/vod/bunny-webhook.ts), [scripts/bunny-migrate-videos.ts](../../scripts/bunny-migrate-videos.ts), [docs/bunny-stream-migration.md](../../docs/bunny-stream-migration.md) |
| Transcoding Pipeline (Bunny Stream / GCP Transcoder API, Cloud Pub/Sub) | [functions/src/vod/transcode-video.ts](../../functions/src/vod/transcode-video.ts), [functions/src/vod/on-transcode-finished.ts](../../functions/src/vod/on-transcode-finished.ts) |
| Resumable Chunked Upload Engine (`ResumableUploadService`) | [src/app/manage-vod-upload/resumable-upload.service.ts](../../src/app/manage-vod-upload/resumable-upload.service.ts) |
| VOD Upload Console with Multi-Part Series & Pause/Resume (`/manage-vod/upload`) | [src/app/manage-vod-upload/](../../src/app/manage-vod-upload/) |
| Unified Catalog Component (`mode="vod"` \| `"class_library"`) | [src/app/videos-catalog/](../../src/app/videos-catalog/) |
| Dedicated Class Video Library Page (`/class-video-library`) | [src/app/class-video-library/](../../src/app/class-video-library/) |
| Video Playback & Trailer Preview Page (`/videos/:videoId`) | [src/app/video-view/](../../src/app/video-view/) |
| Modern HLS Player + Controls + Offline Storage | [src/app/video-player/](../../src/app/video-player/), [src/app/vod-offline-storage.service.ts](../../src/app/vod-offline-storage.service.ts) |
| Admin VOD Curation list (`/manage-vod`) | [src/app/manage-vod/](../../src/app/manage-vod/) |
| Admin page for one video (`/manage-vod/video/:videoId?tab=overview\|access\|details`) | [src/app/manage-vod-video-page/](../../src/app/manage-vod-video-page/) (Details tab embeds [manage-vod-edit-video](../../src/app/manage-vod-edit-video/)) |
| Admin page for one series (`/manage-vod/series/:seriesId?tab=overview\|access\|details`) | [src/app/manage-vod-series-page/](../../src/app/manage-vod-series-page/) (Details tab embeds [manage-vod-edit-series](../../src/app/manage-vod-edit-series/)) |
| "Who has access" panel (grants list, revoke) for a video or series | [src/app/vod-access-list/](../../src/app/vod-access-list/) |
| Admin grant page (`/manage-vod/video/:videoId/grant`, `/manage-vod/series/:seriesId/grant`): one "admin grant" kind, optional editable notification, any-email recipients | [src/app/manage-vod-grant-page/](../../src/app/manage-vod-grant-page/) + [grant-vod-form](../../src/app/grant-vod-form/) → [functions/src/vod/grant-video.ts](../../functions/src/vod/grant-video.ts) |
| Stripe Product & Price Sync Tool (`pnpm sync:video-products`) | [functions/scripts/sync-video-stripe-products.ts](../../functions/scripts/sync-video-stripe-products.ts) |
| `recordedDate` backfill (string `YYYY-MM-DD` or month-only `YYYY-MM`; Vimeo import never set it). Seminar-list series dates + per-video dates mined from descriptions; no-clobber & idempotent planner | [functions/scripts/backfill-vod-recorded-dates/](../../functions/scripts/backfill-vod-recorded-dates/) (script, planner + spec, data JSON); display via `formatRecordedDate` / `formatRecordedDateRange` in [src/app/utils.ts](../../src/app/utils.ts) |

### Associations between concepts
| Association | How it is represented |
|---|---|
| Grading ↔ Event | `Grading.gradingEventDocId` points at an `IlcEvent`. The event's organizer (`ownerDocId`) and `managerDocIds` become **grading managers** — derived **live** from the link (no cached field on the grading). See `isGradingEventManager()` in [firestore.rules](../../firestore.rules) and `userIsEventManager` in [grading-edit](../../src/app/grading-edit/grading-edit.ts) / [grading-progress](../../src/app/grading-progress/grading-progress.ts). Linking/unlinking notifies those members via the `GradingManagerAdded`/`GradingManagerRemoved` notifications (handled in [on-grading-update.ts](../../functions/src/on-grading-update.ts)). |
| Grading ↔ Instructor(s) / School | Whole grading doc is mirrored to `/instructors/{id}/gradings/{id}` and `/schools/{id}/gradings/{id}` by `on-grading-update.ts` (`ref.set(grading)`). Primary instructor = `gradingInstructorId`; grading managers = `assistantInstructorIds` (legacy field name; UI calls them "Grading Managers"). |
| Grading ↔ Student | `Member.gradingDocIds` (maintained by the trigger) and `Grading.studentMemberDocId`. |
| Who accepted / who last changed status | Two pairs (member docId + name snapshot): `acceptedByMemberDocId`/`acceptedByName` (the acceptance milestone; cleared on decline; shown as "Accepted by X" and used to tell co-managers who accepted) and `statusChangedByMemberDocId`/`statusChangedByName` (the latest status transition of any kind. Set client-side in [grading-progress.ts](../../src/app/grading-progress/grading-progress.ts). Backfill: `pnpm --prefix functions run backfill-grading-status-actor`. |
| Login email ↔ members/schools/instructor licences | `/acl/{email}` caches `memberDocIds`, `schoolDocIds`, `instructorIds`, expiry dates (built by member/school triggers; read by rules). |
| Video ↔ Trailer | `VideoItem.trailerVideoId` references a preview clip (which has `isTrailer: true`). Trailed videos are automatically playable on `/videos/:id` for unauthorized users. Standalone trailers (`isTrailer: true`) are excluded from top-level catalog listings. |
| Video ↔ Series | Series are **virtual aggregations**, NOT a standalone Firestore collection. Videos declare parent series affiliation via `VideoItem.seriesId`, `seriesTitle`, `seriesDescription`, `seriesPartIndex`, `seriesPriceCents`, `seriesStripeProductId`, and `seriesStripePriceId` (with legacy fallback `forVodPageId`/`forVodSeriesTitle` or title regex heuristics like `"Title : Part 1"`). Grouping is evaluated in-memory via `groupVideosIntoSeries()`. Updating a series via `DataManagerService.updateVideoSeries()` writes a batch across all constituent `VideoItem` docs. Grants can target a `seriesId`, which unlocks all constituent videos during playback authorization. |
| Video ↔ Stripe Product & Price | `VideoItem.stripeProductId` and `VideoItem.stripePriceId` link purchasable videos to Stripe for instant one-click Checkout sessions. |

---

## Collections & Data Model

Firestore collections and their TypeScript types (organized modularly in [functions/src/data-model/](../../functions/src/data-model/)):

| Collection | Type | Defined in | Notes |
|---|---|---|---|
| `/members/{docId}` | `Member` | [`data-model/members.ts`](../../functions/src/data-model/members.ts) | Primary member record |
| `/schools/{docId}` | `School` | [`data-model/schools.ts`](../../functions/src/data-model/schools.ts) | School record; has sub-collections |
| `/instructors/{docId}` | `InstructorPublicData` | [`data-model/members.ts`](../../functions/src/data-model/members.ts) | Public profile, mirrored from Member |
| `/gradings/{docId}` | `Grading` | [`data-model/gradings.ts`](../../functions/src/data-model/gradings.ts) | One per grading purchase |
| `/events/{docId}` | `IlcEvent` | [`data-model/events.ts`](../../functions/src/data-model/events.ts) | Calendar-synced + member-proposed |
| `/products/{docId}` | `Product` | [`data-model/events.ts`](../../functions/src/data-model/events.ts) | Class, workshop & event pricing models/tiers |
| `/videos/{docId}` | `VideoItem` | [`data-model/vod.ts`](../../functions/src/data-model/vod.ts) | Published & curated VOD catalog items |
| `/orders/{docId}` | `SheetsImportOrder \| SquareSpaceOrder \| StripeOrder` | [`data-model/orders.ts`](../../functions/src/data-model/orders.ts) | Order history & subscriptions |
| `/acl/{email}` | `ACL` | [`data-model/system.ts`](../../functions/src/data-model/system.ts) | Permissions per login email |
| `/system/{doc}` | `Counters`, `CacheMetadata`, etc. | [`data-model/system.ts`](../../functions/src/data-model/system.ts), [`content-cache.ts`](../../functions/src/data-model/content-cache.ts) | Counters, country codes, cache metadata |
| `/class_index/{entryId}` | `ClassIndexEntry` | [`data-model/class-attendance.ts`](../../functions/src/data-model/class-attendance.ts) | Indexed school/instructor calendar classes for nearby check-in |
| `/class_checkins/{checkInId}` | `ClassCheckIn` | [`data-model/class-attendance.ts`](../../functions/src/data-model/class-attendance.ts) | Student class attendance check-ins (server-written via callables) |
| `/class_geocode_cache/{hash}` | `GeocodeCacheEntry` | [`data-model/class-attendance.ts`](../../functions/src/data-model/class-attendance.ts) | Server-only cached venue geocoding coordinates |

### Subcollections
- `/events/{id}/registrations/{registrationId}` — `EventRegistration` (paid/in-person attendee records)
- `/members/{id}/registrations/{registrationId}` — `EventRegistration` (attendee record mirror for member)
- `/instructors/{id}/members/{memberDocId}` — cached student list
- `/instructors/{id}/gradings/{gradingDocId}` — cached gradings for instructor
- `/schools/{id}/members/{memberDocId}` — cached school members
- `/schools/{id}/gradings/{gradingDocId}` — cached school gradings
- `/members/{id}/notifications/{notifId}` — `MemberNotification`
- `/members/{id}/videoGrants/{videoId}` — `VideoGrant` (individual video purchases/grants)
- `/members/{id}/videoProgress/{videoId}` — `VideoProgress` (per-user playback positions)
- `/members/{id}/checkInPreferences/default` — `CheckInPreferences` (favorite class calendars & geolocation preference)

### Data model conventions
- Every type has `initXxx()` (all-defaults object) and `firestoreDocToXxx()` (merge over defaults).
- **Never write untyped objects to Firestore**; always use the typed domain model.
- **Use `FirestoreCollection` and `FirestoreSubcollection` enums**: (in `functions/src/data-model/collections.ts` or re-exported via `base.ts`) for all database collection names (`db.collection(FirestoreCollection.Events)`), never raw string literals.
- **Early Domain Typing on Snapshots**: Always cast document data immediately upon retrieval (`docSnap.data() as IlcEvent | undefined`, `docSnap.data() as Product | undefined`). Never use `Record<string, unknown>` or index-bracket access (`docData['title']`).
- **Typed Mutation Accumulators**: Type update payloads with `Partial<DomainType>` (e.g. `Partial<EventRegistration>` or `MemberUpdates`) and use dot-property notation rather than loose string brackets.
- `docId` is never stored inside the Firestore document — it's added on read from `doc.id`.
- `lastUpdated` is stored as a Firestore `Timestamp` but converted to ISO string on read.
- **Emails are stored lowercase** (trimmed; lists de-duplicated): always write/key/query emails via `normalizeEmail()` / `normalizeEmails()` from [`data-model/email.ts`](../../functions/src/data-model/email.ts), and compare with `emailsMatch()` / `emailListIncludes()` or `request.auth.token.email.lower()` in rules. See [docs/email-normalisation.md](../../docs/email-normalisation.md).

### Grading type key fields
```typescript
gradingEventDate: string;    // YYYY-MM-DD, when grading takes place
gradingEvent: string;        // free-text location/event description
gradingEventDocId: string;   // Firestore docId of a linked IlcEvent ('' if none)
acceptedByMemberDocId: string;      // member docId of who accepted (cleared on decline)
acceptedByName: string;             // their display name (snapshot)
statusChangedByMemberDocId: string; // member docId of last status actor
statusChangedByName: string;        // their display name (snapshot)
status: GradingStatus;
```

When `gradingEventDocId` is set, the linked event's `ownerDocId` + `managerDocIds` become grading
managers (full edit/accept rights) — derived live, never cached on the grading. Students may change the
linked event at any time until the grading is finalised (passed/not-passed/in-review).

**Buying ahead / grading in order**: `/next-grading` can buy several levels in one checkout via
`createGradingCheckoutSession` ([grading-checkout.ts](../../functions/src/grading-checkout.ts)) — the server
validates the levels and picks prices with `findGradingPrice`; the generic checkout refuses grading prices.
Gradings booked ahead may be requested and accepted immediately, but a result (passed/not-passed) is only
allowed once `levelsBlockingResult(...)` is empty (earlier levels achieved, or passed & paid) — enforced in
`grading-progress` (UI) and reverted by `onGradingUpdated` (`GradingNeedsEarlierLevels`); admins are exempt.
Level awards go through `awardGradingLevel` (transactional, only raises). One email/notification per order.
See [docs/gradings.md](../../docs/gradings.md).

**Client caches**: bump `CACHE_SCHEMA_VERSION` in `incremental-sync.service.ts` whenever a converter's output
changes; older caches are discarded and re-fetched in full.

**Levels**: use the enums in [curriculum.ts](../../functions/src/data-model/curriculum.ts) —
`GradingLevel` ('Student Entry', 'Student N', 'Application N') for grading levels, and
`StudentLevel` / `ApplicationLevel` ('Entry', 'N') for member track positions. Never parse or compare
raw level strings: read any spelling with `toGradingLevel` / `toStudentLevel` / `toApplicationLevel`,
convert with `studentLevelOf` / `gradingLevelForStudent` etc., display with `studentLevelLabel`.

---

## Firestore Security Rules

File: [firestore.rules](../../firestore.rules)

**Default-deny**. All reads/writes are `false` unless explicitly allowed.

### Grading update permissions (key rule)
- **Admin**: full write via `allow write`
- **Manager** (`isGradingManager()` = primary/assistant instructors, OR `isGradingEventManager()` = organizer/managers of the linked event): can update `status`, `gradingEventDate`, `gradingEvent`, `gradingEventDocId`, `notes`, `instructorAcceptedDate`, `acceptedByMemberDocId`, `acceptedByName`, `statusChangedByMemberDocId`, `statusChangedByName`, `gradingInstructorId`, `resultNotes`, `assistantInstructorIds`, `declineNotes`
- **Student** (`isGradingStudent()`): can update `status`, `gradingEvent`, `gradingEventDate`, `gradingEventDocId`, `gradingInstructorId`, `studentNotes`, `declineNotes`, `statusChangedByMemberDocId`, `statusChangedByName`
- `isGradingEventManager()` does a guarded `get()` on `/events/{gradingEventDocId}` (only when linked) and checks the user's ACL `memberDocIds` against the event owner/managers. This is what lets non-instructor event staff manage the grading.
- All non-admin updates require `lastUpdated == request.time` (use `serverTimestamp()` on write)

> **When adding new Grading fields**: add them to the appropriate `affectedKeys().hasOnly(...)` list in [firestore.rules](../../firestore.rules), and add tests in [tests/firestore.rules.spec.ts](../../tests/firestore.rules.spec.ts).

---

## Angular App Structure

### State & Data Flow
- [`DataManagerService`](../../src/app/data-manager.service.ts) is the central data service. It holds `SearchableSet` instances that are populated via Firestore `onSnapshot()` listeners.
- [`FirebaseStateService`](../../src/app/firebase-state.service.ts) handles auth and the raw Firebase `App` / `Firestore` / `Auth` objects.
- The Firebase `App` is provided via `FIREBASE_APP` injection token in [app.config.ts](../../src/app/app.config.ts).

### SearchableSet + AutocompleteComponent pattern
`SearchableSet<ID, T>` ([src/app/searchable-set.ts](../../src/app/searchable-set.ts)) wraps a MiniSearch index with Angular signals. It exposes:
- `.entries()` — signal of all items
- `.get(id)` — synchronous lookup by ID
- `.setEntries(items)` — replace all items
- `.search(term, opts?)` — fuzzy search returning IDs

`AutocompleteComponent` ([src/app/autocomplete/autocomplete.ts](../../src/app/autocomplete/autocomplete.ts)) takes:
```typescript
[searchableSet]="mySet"
[displayFns]="{ toChipId: (item) => item.id, toName: (item) => item.label }"
[inputBoxIsChip]="false"   // set false for plain text (no chip badge)
placeholder="Search..."
(itemSelected)="onSelected($event)"
(textUpdated)="onTextChange($event)"
```

**To add a new autocomplete for a data type not already in the service**: create a local `SearchableSet` in the component, load data via a `dataService.getXxx()` call inside an `effect()`, and call `set.setEntries(results)`.

### Display format conventions (enforced everywhere)
- Member display: `(MEM-001) Full Name`  — extract ID with `/^\(([^)]+)\)/`
- Instructor display: `Full Name [INST-001]` — extract ID with `/\[([^\]]+)\]$/`

### Component anti-patterns to avoid
- **Never `subscribe()`** in components — use `toSignal()` or `effect()`
- **Never constructor injection** — always `inject()`
- **No NgModules, CommonModule, NgIf, NgFor** — use `@if`, `@for`, standalone components
- **Never `any` type** — use `unknown` or proper types

### PWA & Service Worker Updates (Atomic Versioning)
All application scripts (`*.js`, `*.css`) must be in the `app` asset group with `installMode: "prefetch"` in `ngsw-config.json`.
- **Anti-Pattern (Lazy app scripts)**: Never move `/*.js` or `/*.css` into a `lazy` asset group. In Angular 21 with esbuild, initial entry bundles (`main-*.js`) and initial runtime chunks (`chunk-*.js`) sit flat in the root output. Marking `/*.js` as lazy causes the service worker to declare `VERSION_READY` prematurely when only `index.html` has been fetched, while critical entry bundles remain uncached. When the app reloads or wakes on laptop, uncached entry scripts race against network connectivity, resulting in a blank white screen.
- **Atomic updates**: Prefetching ensures the service worker downloads, hashes, and caches the entire release in the background before signalling that an update is ready. Upon reload, all scripts load instantly from local Cache Storage with zero network dependency.

---

## Grading Component Map

| Component | Path | Role |
|---|---|---|
| `GradingListComponent` | [src/app/grading-list/](../../src/app/grading-list/) | List with search, admin/instructor/student tabs |
| `GradingRowHeaderComponent` | [src/app/grading-row-header/](../../src/app/grading-row-header/) | Single row summary (status, name, level, instructor, date, event) |
| `GradingEditComponent` | [src/app/grading-edit/](../../src/app/grading-edit/) | Full edit form with role-based field permissions |
| `GradingViewComponent` | [src/app/grading-view/](../../src/app/grading-view/) | Detail page at `/gradings/{id}` |
| `GradingProgressComponent` | [src/app/grading-progress/](../../src/app/grading-progress/) | Visual 3-step workflow indicator |
| `GradingLevelsComponent` | [src/app/grading-levels/](../../src/app/grading-levels/) | "My Gradings" tab: one row per progression level (achieved / purchased / requested / not passed / next), other attempts unfold under the level. Rules in pure `buildGradingLevelRows` |

### GradingEditComponent form permission summary
Uses Angular Signal Forms (`form()` from `@angular/forms/signals`). "Grading manager" (`userIsGradingInstructor`)
means the primary/assistant instructor OR the organizer/manager of the linked event (`userIsEventManager`,
which loads the event by `gradingEventDocId` and checks the user's `member.docId`). Disabled rules:
- **Admin-only**: `gradingPurchaseDate`, `orderId`, `level`, `studentMemberId`, `studentMemberDocId`, `assistantInstructorIds`, `schoolId`, `reviewIssue`
- **Grading manager or admin**: `status`, `gradingEventDate`, `notes`, `instructorAcceptedDate`, `resultNotes`
- **Grading manager, student, or admin**: `gradingEvent`, `gradingEventDocId`, `gradingInstructorId`
- **Student or admin**: `studentNotes`

---

## Firebase Emulator Setup

### Full startup sequence (do this in order)

```bash
# 1. Build functions first — REQUIRED before starting the emulator
#    The functions environment file must be up to date: functions/src/environment/environment.ts
pnpm build:functions

# 2. Start all emulators (auth 9099, Firestore 8080, functions 5001, storage 9199, UI 4000)
pnpm emulator:start

# 3. Export anonymized prod data (only needed once, or when prod data changes significantly)
pnpm export:anonymized   # → tmp/seed-data/*.json

# 4. Seed the emulator (with emulators running)
pnpm seed:emulator       # Firestore + Auth accounts

# 5. Start Angular dev server wired to emulators (separate terminal)
pnpm start:emulator
```

### Test login credentials
All seeded Auth accounts use password `testpassword123`:
- **Admin**: `member-us536@example.com`
- **Regular member**: `member-pl100@example.com`
- Any other member: `member-{memberId.toLowerCase()}@example.com`

### How emulator connection works
[app.config.ts](../../src/app/app.config.ts) calls `connectFirestoreEmulator` / `connectAuthEmulator` / `connectFunctionsEmulator` / `connectStorageEmulator` eagerly (IIFE at module-load time, not lazy) when `environment.useEmulator === true`. The emulator environment file is [src/environments/environment.emulator.ts](../../src/environments/environment.emulator.ts).

> **Why IIFE not useFactory**: Services that call `getFirestore()` with no app argument (e.g. `notification.service.ts`) rely on the default Firebase app being registered at module-load time. `useFactory` is lazy and breaks those services in tests and on first load.

### Known gotchas

**1. Functions not loaded** — always `pnpm build:functions` before `pnpm emulator:start`. The emulator loads from `functions/dist/` at startup and does NOT hot-reload TypeScript source. It DOES hot-reload if you rebuild the JS dist while it's running.

**2. Missing `functions/src/environment/environment.ts`** — `build:functions` will fail silently (type errors) if this file is missing or incomplete. Copy from `environment.template.ts` if needed.

**3. Timestamp deserialization** — `firebase-admin` exports Firestore Timestamps as `{_seconds, _nanoseconds}` plain objects in JSON. The seed script restores these to proper `admin.firestore.Timestamp` instances before writing, so `firestoreDocToXxx()` converters work. If you see `RangeError: Invalid time value` from `firestoreDocToMember`, this is why.

**4. Email case-sensitivity** — **Invariant: emails are stored lowercase (trimmed); compare with `normalizeEmail()` ([functions/src/data-model/email.ts](../../functions/src/data-model/email.ts)) in code and `request.auth.token.email.lower()` in rules.** ACL document IDs are the normalised email. Use `normalizeEmail`/`normalizeEmails` whenever you write an email to Firestore or use one as a key/query value. Rules accept only the lowercased token email (the transition fallbacks were removed after the production backfill). Full details and the backfill script: [docs/email-normalisation.md](../../docs/email-normalisation.md). The export script produces all email-based IDs as `member-{memberId.toLowerCase()}@example.com`.

**5. `onMemberCreated` crash in emulator** — the trigger fires when the seed script writes member docs, but crashes with `TypeError: Cannot read properties of undefined (reading 'arrayUnion')`. This is a pre-existing functions emulator issue (FieldValue not available in the emulator environment). It doesn't affect seeded data since the ACL is seeded separately. Not blocking for development.

Angular build configuration `emulator` (in [angular.json](../../angular.json)) swaps in `environment.emulator.ts`.

### Anonymization rules (export script)
See [functions/scripts/export-anonymized-data.ts](../../functions/scripts/export-anonymized-data.ts). Key mappings:
- Member name → `"Test Member {memberId}"`
- Member emails → `["member-{memberId}@example.com"]`
- ACL doc key → `"member-{memberId}@example.com"` (consistent with member emails)
- Instructor name → `"Instructor {instructorId}"`
- School name → `"Test School {schoolId}"`

---

## Firebase Functions (Cloud Functions)

Key triggers in [functions/src/](../../functions/src/):

| File | Trigger | Purpose |
|---|---|---|
| `on-grading-update.ts` | Firestore onUpdate `/gradings/{id}` | Mirrors to instructor/school subcollections, sends notifications, updates student level on Pass |
| `on-member-update.ts` | Firestore onUpdate `/members/{id}` | Mirrors member to instructor/school subcollections |
| `on-school-update.ts` | Firestore onUpdate `/schools/{id}` | Updates ACL for school managers |
| `mirror-instructors-to-public-profile.ts` | onUpdate member | Syncs member → `/instructors/{id}` |
| `backup.ts` | Scheduled | Exports all collections to Cloud Storage |

> **When adding new fields to `Grading`**: `on-grading-update.ts` mirrors the whole document, so no changes needed there. But update `firestore.rules` + its tests.

---

## Testing

```bash
pnpm test              # vitest unit tests (Angular components, utils)
pnpm test:rules        # Firestore rules tests (spins up emulator)
pnpm test:functions    # Firebase functions unit tests
```

Rules tests are in [tests/firestore.rules.spec.ts](../../tests/firestore.rules.spec.ts). They use `@firebase/rules-unit-testing` and a dedicated project ID `ilc-members-manager-tests`. The emulator is started automatically via `firebase emulators:exec`.

**After adding new Grading fields**: run `pnpm test:rules` to catch permission gaps.
**After any code change**: run `pnpm build` — template errors and complex type mismatches only surface at build time.

---

## Documentation & Implementation Plans (`docs/plans/` vs Canonical Docs)

- **Canonical Documentation**: Permanent documentation is organized under `docs/` following the 4-View Unified Mental Model (see [`.agent/skills/documentation-system/SKILL.md`](../documentation-system/SKILL.md)).
- **Ephemeral Implementation Plans (`docs/plans/`)**: Active design proposals, RFCs, and phase roadmaps live in `docs/plans/`.
- **Plan Completion Rule**: When a plan in `docs/plans/` is implemented and verified, it **must be removed** (`git rm docs/plans/<plan-name>.md`) and the permanent architecture, user guides, data models, or setup documentation in `docs/` updated. Completed plans must not linger in `docs/plans/`.

---

## Git Branching Model & Release Invariant

- **Invariant**: `dev` is ALWAYS the latest branch. `main` is ALWAYS an older version of (or equal to) `dev`. `main` must NEVER be ahead of `dev`.
- All development and bug fixes branch off and merge into `dev`.
- `main` is only updated when releasing `dev` to production.
- Whenever `dev` is merged into `main` (e.g. via GitHub PR), `dev` must immediately be fast-forwarded (`git merge --ff-only origin/main`) and pushed to `origin/dev` so `dev` retains all release merge commits and remains the latest tip.
- **Clickable PR & Issue Links**: Always format PR and issue numbers as clickable Markdown links (`[PR #<N>](https://github.com/<owner>/<repo>/pull/<N>)`) in responses so the user can open them directly.
- Full details in [`.agent/skills/generalist-project-developer/SKILL.md`](../generalist-project-developer/SKILL.md).


