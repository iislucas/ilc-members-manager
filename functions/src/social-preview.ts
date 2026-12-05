/* social-preview.ts
 *
 * HTTP Cloud Function that serves the public detail pages — events, instructor
 * profiles and school profiles — with per-item Open Graph / Twitter Card meta
 * tags injected into the page <head>, so shared links unfurl with a rich
 * preview (image, title, summary).
 *
 * WHY A FUNCTION: The app is a client-rendered SPA using path-based routing.
 * Social crawlers don't run JavaScript, so they'd only see the static shell's
 * generic tags. Firebase Hosting rewrites the three public detail routes to this
 * function (see firebase.json), which fetches the document, injects the tags,
 * and returns the same SPA shell — humans still get the full app, crawlers get
 * the preview. Everything else is served statically / via the SPA fallback.
 */
import { onRequest } from 'firebase-functions/v2/https';
import * as logger from 'firebase-functions/logger';
import * as admin from 'firebase-admin';

const SITE_NAME = 'I Liq Chuan Members Portal';

// Fallback preview image for items that have no image of their own. Social
// crawlers (notably WhatsApp) refuse to render any link preview card without an
// og:image, so we point at a static logo. Must be a raster format — WhatsApp,
// Facebook and X all ignore SVG og:images — hence the PNG rather than ilc.svg.
const DEFAULT_IMAGE_PATH = '/icons/icon-512x512.png';

export interface Preview {
  title: string;
  description: string;
  image?: string;
}

interface CachedIndexHtml {
  html: string;
  etag: string | null;
  fetchedAt: number;
}

// Per-instance cache of the SPA index.html shell keyed by host, revalidated
// with If-None-Match (ETag) every 30s so a hosting-only deploy's new hashed
// bundles are picked up promptly without redownloading unchanged HTML.
const cachedIndexHtmlByHost = new Map<string, CachedIndexHtml>();
export const INDEX_CACHE_MS = 30 * 1000;

export function resetIndexHtmlCacheForTesting(): void {
  cachedIndexHtmlByHost.clear();
}

export async function getIndexHtml(host: string, now: number = Date.now()): Promise<string> {
  const cached = cachedIndexHtmlByHost.get(host);
  if (cached && now - cached.fetchedAt < INDEX_CACHE_MS) {
    return cached.html;
  }
  const headers: Record<string, string> = {};
  if (cached?.etag) {
    headers['If-None-Match'] = cached.etag;
  }
  // index.html is a static asset (not rewritten to this function), so this
  // returns the real SPA shell with no risk of recursion.
  const res = await fetch(`https://${host}/index.html`, {
    headers,
    cache: 'no-store',
  });
  if (res.status === 304 && cached) {
    cachedIndexHtmlByHost.set(host, {
      ...cached,
      fetchedAt: now,
    });
    return cached.html;
  }
  if (!res.ok) {
    throw new Error(`Failed to fetch index.html: ${res.status}`);
  }
  const html = await res.text();
  cachedIndexHtmlByHost.set(host, {
    html,
    etag: res.headers.get('etag'),
    fetchedAt: now,
  });
  return html;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Convert markdown/HTML/plain text into a truncated single-line summary. */
export function toPlainSummary(text: string, maxLen = 200): string {
  if (!text) return '';
  let s = text
    .replace(/<[^>]*>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#*_`>~]/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&(?:#39|apos);/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > maxLen) {
    s = s.slice(0, maxLen - 1).trimEnd() + '…';
  }
  return s;
}

/**
 * Format an event's date (or date range) as a short human-readable string, e.g.
 * "Aug 15, 2026" or "Aug 15 – 17, 2026". `start`/`end` may be ISO date-times or
 * bare YYYY-MM-DD; we format in UTC so a bare date doesn't drift a day by TZ.
 */
export function formatEventDate(start: string, end?: string): string {
  if (!start) return '';
  const s = new Date(start);
  if (isNaN(s.getTime())) return '';
  const opts: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  };
  const startStr = s.toLocaleDateString('en-US', opts);
  if (end) {
    const e = new Date(end);
    if (!isNaN(e.getTime()) && e.toISOString().slice(0, 10) !== s.toISOString().slice(0, 10)) {
      return `${startStr} – ${e.toLocaleDateString('en-US', opts)}`;
    }
  }
  return startStr;
}

/** Fetch the first document in `collection` where `field` == `value`. */
async function firstWhere(
  collection: string,
  field: string,
  value: string,
): Promise<admin.firestore.DocumentData | null> {
  const snap = await admin
    .firestore()
    .collection(collection)
    .where(field, '==', value)
    .limit(1)
    .get();
  return snap.empty ? null : snap.docs[0].data();
}

/** Absolute URL for the static fallback image; crawlers reject relative ones. */
export function fallbackImageUrl(host: string): string {
  return `https://${host}${DEFAULT_IMAGE_PATH}`;
}

/** Build an event preview from its Firestore data (pure; no I/O). */
export function buildEventPreview(
  data: admin.firestore.DocumentData,
  host: string,
): Preview {
  // Lead the description with the date · location facts, so the preview shows
  // the key details even when the marketing copy buries them (or is empty).
  const facts = [formatEventDate(data.start, data.end), data.location]
    .filter(Boolean)
    .join(' · ');
  const summary = toPlainSummary(data.descriptionMarkdown || data.description || '');
  const description = facts ? (summary ? `${facts} — ${summary}` : facts) : summary;
  return {
    title: data.title ?? 'Event',
    description,
    image: data.heroImageLargeUrl || data.heroImageUrl || fallbackImageUrl(host),
  };
}

/** Resolve a request path to a preview, or null if it's not a known detail page. */
async function loadPreview(path: string, host: string): Promise<Preview | null> {
  const parts = path.split('/').filter(Boolean);
  const route = parts[0];
  const id = decodeURIComponent(parts[1] ?? '');
  if (!id) return null;

  // Absolute URL for the static fallback image; crawlers reject relative ones.
  const fallbackImage = fallbackImageUrl(host);

  if (route === 'events') {
    const db = admin.firestore();
    const byId = await db.collection('events').doc(id).get();
    if (!byId.exists) return null;
    const data = byId.data();
    if (!data) return null;
    return buildEventPreview(data, host);
  }

  if (route === 'instructors') {
    const data = await firstWhere('instructors', 'instructorId', id);
    if (!data) return null;
    const location = [data.publicRegionOrCity, data.country].filter(Boolean).join(', ');
    const bio = toPlainSummary(data.publicBioMarkdown || '');
    return {
      title: `${data.name ?? id} — I Liq Chuan Instructor`,
      description: bio || (location ? `I Liq Chuan instructor in ${location}.` : ''),
      image: data.publicCoverImageUrl || data.publicProfileImageUrl || fallbackImage,
    };
  }

  if (route === 'school-profile') {
    const data = await firstWhere('schools', 'schoolId', id);
    if (!data) return null;
    const location = [data.schoolCity, data.schoolCountry].filter(Boolean).join(', ');
    const bio = toPlainSummary(data.publicBioMarkdown || '');
    return {
      title: `${data.schoolName || id} — I Liq Chuan School`,
      description: bio || (location ? `I Liq Chuan school in ${location}.` : ''),
      image: data.publicCoverImageUrl || data.publicProfileImageUrl || fallbackImage,
    };
  }

  return null;
}

/** Inject <title> + OG/Twitter meta tags for `preview` into the shell HTML. */
export function injectMeta(html: string, preview: Preview, url: string): string {
  const pageTitle = preview.title || SITE_NAME;
  const fullTitle = preview.title ? `${preview.title} | ${SITE_NAME}` : SITE_NAME;
  const description = preview.description;

  const meta = (attr: 'name' | 'property', key: string, content: string) =>
    `<meta ${attr}="${key}" content="${escapeHtml(content)}" />`;

  const tags = [
    meta('name', 'description', description),
    meta('property', 'og:title', pageTitle),
    meta('property', 'og:description', description),
    meta('property', 'og:type', 'website'),
    meta('property', 'og:site_name', SITE_NAME),
    meta('property', 'og:url', url),
    meta('name', 'twitter:card', 'summary_large_image'),
    meta('name', 'twitter:title', pageTitle),
    meta('name', 'twitter:description', description),
  ];
  if (preview.image) {
    tags.push(meta('property', 'og:image', preview.image));
    tags.push(meta('name', 'twitter:image', preview.image));
  }

  let out = html.replace(
    /<title>[\s\S]*?<\/title>/,
    `<title>${escapeHtml(fullTitle)}</title>`,
  );
  out = out.replace('</head>', `    ${tags.join('\n    ')}\n  </head>`);
  return out;
}

const DEFAULT_FALLBACK_HOST = 'app.iliqchuan.com';

export function resolveWhitelistedHost(rawHost?: string): string {
  if (!rawHost) return DEFAULT_FALLBACK_HOST;
  const hostWithoutPort = rawHost.split(':')[0].toLowerCase().trim();

  const allowedExact = [
    'app.iliqchuan.com',
    'iliqchuan.com',
    'ilc-paris-class-tracker.web.app',
    'ilc-paris-class-tracker.firebaseapp.com',
    'localhost',
    '127.0.0.1',
  ];

  if (process.env.GCLOUD_PROJECT) {
    allowedExact.push(`${process.env.GCLOUD_PROJECT}.web.app`);
    allowedExact.push(`${process.env.GCLOUD_PROJECT}.firebaseapp.com`);
  }

  if (allowedExact.includes(hostWithoutPort)) {
    return rawHost.trim();
  }

  if (
    hostWithoutPort.endsWith('.iliqchuan.com') ||
    hostWithoutPort.endsWith('.web.app') ||
    hostWithoutPort.endsWith('.firebaseapp.com')
  ) {
    return rawHost.trim();
  }

  logger.warn(`socialPreview: untrusted host header rejected: "${rawHost}". Falling back to ${DEFAULT_FALLBACK_HOST}`);
  return DEFAULT_FALLBACK_HOST;
}

export const socialPreview = onRequest(async (request, response) => {
  const rawHost =
    request.get('x-forwarded-host') ||
    request.get('host') ||
    (process.env.GCLOUD_PROJECT ? `${process.env.GCLOUD_PROJECT}.web.app` : undefined);
  const host = resolveWhitelistedHost(rawHost);
  const path = request.path;
  const canonicalUrl = `https://${host}${path}`;

  let html: string;
  try {
    html = await getIndexHtml(host);
  } catch (error) {
    // If we can't get the shell we can't serve anything useful; let Hosting's
    // normal SPA fallback take over by redirecting to the same path minus the
    // rewrite (a plain redirect to index would drop the deep link, so 500).
    logger.error('socialPreview: failed to load index.html', error);
    response.status(500).send('Unable to load application shell.');
    return;
  }

  try {
    const preview = await loadPreview(path, host);
    if (preview) {
      html = injectMeta(html, preview, canonicalUrl);
    }
  } catch (error) {
    // On any lookup failure, fall through and serve the unmodified shell so the
    // SPA still loads for humans.
    logger.error('socialPreview: failed to build preview', { path, error });
  }

  response.set('Content-Type', 'text/html; charset=utf-8');
  response.set('Cache-Control', 'public, max-age=0, s-maxage=300');
  response.status(200).send(html);
});
