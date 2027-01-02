# Bunny Stream VOD Migration & Canary Testing Guide

This guide explains how to set up **Bunny Stream**, safely canary-test 1–2 videos as an admin **without affecting any regular users**, migrate the full catalog, and optionally reclaim Firebase Storage (GCS) space afterwards.

---

## Why Bunny Stream is so much cheaper than Firebase Storage

1. **No hyperscaler egress markup:** Google Cloud / Firebase Storage charges **\$0.08–\$0.12/GB** for internet egress. Bunny Stream uses its own global CDN with direct ISP peering and charges **\$0.005/GB** (Volume tier) to **\$0.01/GB** (Standard tier) — roughly **10–20× cheaper** per GB.
2. **Free transcoding & adaptive bitrate HLS:** Bunny runs bare-metal video transcoding clusters and includes multi-bitrate HLS encoding (360p / 480p / 720p / 1080p) at **\$0** (instead of GCP Transcoder API's per-minute fees). Adaptive HLS also shrinks average download volume by **~50–70%** because mobile viewers stream 480p/720p instead of raw 1080p `.mp4`/`.mov` files.
3. **Zero user-facing UX changes:** Our existing `<app-video-player>` (`hls.js` + Apple Safari native HLS + local segment caching) already speaks HLS natively. Users still log in, buy, and watch inside `app.iliqchuan.com` — only the signed video stream URL changes.

---

## Step 1: Create a Bunny Stream Library

1. Sign up at [bunny.net](https://bunny.net) and open **Stream → Video Libraries → Add Video Library**.
   - Recommended storage region: **Europe (Falkenstein)** or **NY/LA** depending on primary audience (CDN edge caching serves worldwide regardless).
   - Enable **Standard** or **Volume** pricing tier (Volume is \$0.005/GB across EU/US).
2. In your new library's **Encoding** settings:
   - Keep **HLS** enabled with resolutions **360p, 480p, 720p, 1080p** (MP4 fallback can be turned off to save storage).
   - Keep **Original file retention** OFF if you already keep originals or want minimal Bunny storage cost (optional).
3. In your library's **Security** settings:
   - **Enable CDN Token Authentication (Mandatory for paid/member-gated catalogs):** Because `/videos/{videoId}` catalog metadata is publicly readable, CDN Token Authentication (Advanced `HS256-` path tokens) is required so playback URLs expire automatically after 6 hours and gated videos cannot be hotlinked.
   - Note the **Token Authentication Key** (also visible under the linked Pull Zone → Security → Token Authentication).
   - Verify **CORS** headers include `https://app.iliqchuan.com` (Bunny Stream enables `*` for HLS by default; keep it enabled or whitelist `app.iliqchuan.com`).
4. In your library's **API** tab, copy:
   - **Video Library ID** (`libraryId`, e.g. `"123456"`)
   - **API Key** (`apiKey`)
   - **CDN Hostname** (`cdnHostname`, e.g. `"vz-xxxxxxxx-xxx.b-cdn.net"`)

---

## Step 2: Configure `BUNNY_STREAM_CONFIG` in Secret Manager

All Bunny settings live in a **single** Cloud Secret Manager secret (`BUNNY_STREAM_CONFIG`, \$0.06/mo) formatted as JSON:

```json
{
  "libraryId": "123456",
  "apiKey": "YOUR_BUNNY_LIBRARY_API_KEY",
  "cdnHostname": "vz-xxxxxxxx-xxx.b-cdn.net",
  "tokenAuthKey": "YOUR_PULL_ZONE_TOKEN_AUTH_KEY",
  "webhookSecret": "GENERATE_A_RANDOM_32_CHAR_SECRET",
  "tokenTtlSeconds": 21600,
  "useForNewUploads": false
}
```

> **Note:** Before you have a Bunny account, initialize the secret to `{}` so Cloud Functions deploy cleanly and continue serving 100% of videos from Firebase Storage.

Set the secret with Firebase CLI:

```bash
pnpm exec firebase functions:secrets:set BUNNY_STREAM_CONFIG --project ilc-paris-class-tracker
# Paste the single-line JSON above and press Enter
```

Then deploy the updated functions and hosting:

```bash
pnpm run build:all
pnpm exec firebase deploy --project ilc-paris-class-tracker \
  --only hosting,functions:getVideoPlaybackSession,functions:bunnyStreamWebhook,functions:checkVodJobStatus,functions:transcodeVideoForVod,functions:deleteVideoFromCatalog
```

### Optional (recommended): Configure the Bunny Stream Webhook

`bunnyStreamWebhook` fails closed unless `webhookSecret` is set in `BUNNY_STREAM_CONFIG`. In Bunny Dashboard → your Video Library → **API → Webhook URL**, set:

```text
https://us-central1-ilc-paris-class-tracker.cloudfunctions.net/bunnyStreamWebhook?secret=YOUR_WEBHOOK_SECRET
```

> **Security note:** Bunny's webhook UI only accepts a URL (no custom headers), so `?secret=...` is passed in the query string. Because Cloud Run HTTP access logs record query strings, treat `webhookSecret` as a rotatable token scoped strictly to triggering status refreshes (the handler always queries Bunny's REST API for authoritative metadata rather than trusting webhook bodies). Even without the webhook, you can sync status anytime with `pnpm run bunny:migrate -- --sync-status --commit`.

---

## Step 3: Zero-Risk Canary Testing (1–2 Videos, Admin Only)

1. Check current catalog status and see the largest videos:
   ```bash
   pnpm run bunny:migrate
   ```
2. Stage 1 or 2 test videos into Bunny Stream (**`bunnyUseForPlayback` stays `false`**, so regular users are 100% unaffected):
   ```bash
   pnpm run bunny:migrate -- --import --ids=VIDEO_DOC_ID_1,VIDEO_DOC_ID_2 --commit
   ```
3. Wait ~1–3 minutes for Bunny transcoding, then sync status (or let the webhook update Firestore automatically):
   ```bash
   pnpm run bunny:migrate -- --sync-status --commit
   ```
4. Open one of those staged videos in `app.iliqchuan.com` while signed in as an **admin**:
   - You will see an **admin-only bar** directly above the video player showing:
     `Firebase Storage` · `Staged (regular users still on Firebase)` · `[Test Bunny HLS]` `[Firebase Fallback]`
   - Click **Test Bunny HLS** (or open `/videos/<id>?source=bunny`).
   - Verify:
     - Instant startup and adaptive quality selector (`Auto`, `1080p`, `720p`, `480p`, `360p`) in the player gear menu
     - Seeking, chapter jumping, loop ranges, offline download, and watch progress saving
     - Works on desktop Chrome/Firefox AND iOS Safari (native HLS)
     - Non-admin / incognito users still receive the Firebase MP4 URL until you activate the video.

---

## Step 4: Activate Canary & Migrate the Full Catalog

Once you are happy with the canary test:

1. **Activate your canary video(s)** for all users:
   ```bash
   pnpm run bunny:migrate -- --activate --ids=VIDEO_DOC_ID_1,VIDEO_DOC_ID_2 --commit
   ```
2. **Stage the rest of the catalog in batches** (starting with the largest files cuts GCP egress fastest!):
   ```bash
   # Preview first (dry-run)
   pnpm run bunny:migrate -- --import --largest-first --limit=50

   # Queue 50 videos at a time
   pnpm run bunny:migrate -- --import --largest-first --limit=50 --commit
   ```
3. **Sync status** once each batch finishes encoding:
   ```bash
   pnpm run bunny:migrate -- --sync-status --commit
   ```
4. **Activate all ready videos** for all users:
   ```bash
   pnpm run bunny:migrate -- --activate --all-ready --commit
   ```
5. **Enable Bunny for future uploads:** Update `BUNNY_STREAM_CONFIG` in Secret Manager with `"useForNewUploads": true` so newly published uploads automatically queue into Bunny Stream (playing via Firebase immediately while Bunny transcodes, then switching automatically to Bunny HLS once ready).

---

## Instant Rollback (Zero Downtime)

As long as the original GCS files have not been deleted, you can roll back individual videos or the entire catalog in seconds (Bunny-only videos whose GCS originals have already been deleted are automatically skipped):

```bash
# Roll back specific videos
pnpm run bunny:migrate -- --rollback --ids=VIDEO_DOC_ID_1 --commit

# Or roll back every video with a Firebase fallback immediately
pnpm run bunny:migrate -- --rollback --all --commit
```

---

## Step 5 (Optional, After 1–2 Weeks): Reclaim Firebase Storage Space

Once Bunny Stream playback has been running smoothly for a couple of weeks and you want to eliminate the remaining ~\$8.60/mo GCS storage cost for raw video files:

> **Before cleaning up GCS originals:** Finalize any custom thumbnails you need via the admin Thumbnail Editor first — once `manifestUrl` is cleared, the GCS raw MP4 is removed (existing saved thumbnails and spritesheets in GCS are preserved untouched).

1. **Preview** what would be deleted (verifies every video live against Bunny's API, skips GCS paths shared by multiple docs, and never touches thumbnails or spritesheets):
   ```bash
   pnpm run bunny:migrate -- --cleanup-gcs --all-active
   ```
2. **Execute deletion** (requires explicit `--commit --confirm-delete-gcs`):
   ```bash
   pnpm run bunny:migrate -- --cleanup-gcs --all-active --commit --confirm-delete-gcs
   ```
