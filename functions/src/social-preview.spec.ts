/* social-preview.spec.ts — tests for the social preview helpers. */
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  toPlainSummary,
  injectMeta,
  formatEventDate,
  buildEventPreview,
  resolveWhitelistedHost,
  getIndexHtml,
  INDEX_CACHE_MS,
  resetIndexHtmlCacheForTesting,
  Preview,
} from './social-preview';

describe('buildEventPreview', () => {
  const host = 'app.iliqchuan.com';

  it('prepends date · location to the description', () => {
    const p = buildEventPreview(
      {
        title: 'Master Hsin Chin',
        start: '2026-08-15',
        end: '2026-08-17',
        location: 'Poland, Narewka',
        descriptionMarkdown: 'A **weekend** of training.',
      },
      host,
    );
    expect(p.description).toBe(
      'Aug 15, 2026 – Aug 17, 2026 · Poland, Narewka — A weekend of training.',
    );
  });

  it('shows just the facts when there is no marketing copy', () => {
    const p = buildEventPreview({ start: '2026-08-15', location: 'Poland' }, host);
    expect(p.description).toBe('Aug 15, 2026 · Poland');
  });

  it('falls back to the static logo image when the event has no hero image', () => {
    const p = buildEventPreview({ title: 'E', start: '2026-08-15' }, host);
    expect(p.image).toBe('https://app.iliqchuan.com/icons/icon-512x512.png');
  });

  it('prefers the event hero image over the fallback', () => {
    const p = buildEventPreview(
      { title: 'E', heroImageLargeUrl: 'https://cdn/x.jpg' },
      host,
    );
    expect(p.image).toBe('https://cdn/x.jpg');
  });
});

describe('formatEventDate', () => {
  it('formats a single bare date in UTC (no TZ drift)', () => {
    expect(formatEventDate('2026-08-15')).toBe('Aug 15, 2026');
  });

  it('formats a date range when start and end differ', () => {
    expect(formatEventDate('2026-08-15', '2026-08-17')).toBe('Aug 15, 2026 – Aug 17, 2026');
  });

  it('collapses a same-day range to a single date', () => {
    expect(formatEventDate('2026-08-15T09:00:00Z', '2026-08-15T17:00:00Z')).toBe('Aug 15, 2026');
  });

  it('returns empty string for missing or invalid input', () => {
    expect(formatEventDate('')).toBe('');
    expect(formatEventDate('not-a-date')).toBe('');
  });
});

describe('toPlainSummary', () => {
  it('strips markdown and collapses whitespace', () => {
    expect(toPlainSummary('# Heading\n\nSome **bold**   text.')).toBe(
      'Heading Some bold text.',
    );
  });

  it('strips HTML tags and decodes basic entities', () => {
    expect(toPlainSummary('<p>Hello &amp; welcome</p>')).toBe('Hello & welcome');
  });

  it('keeps link text but drops the URL', () => {
    expect(toPlainSummary('See [our site](https://example.com) now')).toBe(
      'See our site now',
    );
  });

  it('truncates to the max length with an ellipsis', () => {
    const long = 'a'.repeat(300);
    const out = toPlainSummary(long, 50);
    expect(out.length).toBe(50);
    expect(out.endsWith('…')).toBe(true);
  });

  it('returns empty string for empty input', () => {
    expect(toPlainSummary('')).toBe('');
  });
});

describe('injectMeta', () => {
  const shell =
    '<!DOCTYPE html><html><head><title>I Liq Chuan Members Portal App</title></head><body><app-root></app-root></body></html>';
  const preview: Preview = {
    title: 'Spring Seminar',
    description: 'A weekend of I Liq Chuan training.',
    image: 'https://cdn.example.com/hero.jpg',
  };

  it('replaces the <title> with the page title and site name', () => {
    const out = injectMeta(shell, preview, 'https://app.example.com/events/E1');
    expect(out).toContain(
      '<title>Spring Seminar | I Liq Chuan Members Portal</title>',
    );
    // The original generic title should be gone.
    expect(out).not.toContain('<title>I Liq Chuan Members Portal App</title>');
  });

  it('injects Open Graph and Twitter tags before </head>', () => {
    const out = injectMeta(shell, preview, 'https://app.example.com/events/E1');
    expect(out).toContain(
      '<meta property="og:title" content="Spring Seminar" />',
    );
    expect(out).toContain(
      '<meta property="og:image" content="https://cdn.example.com/hero.jpg" />',
    );
    expect(out).toContain(
      '<meta property="og:url" content="https://app.example.com/events/E1" />',
    );
    expect(out).toContain(
      '<meta name="twitter:card" content="summary_large_image" />',
    );
    expect(out).toContain(
      '<meta name="twitter:image" content="https://cdn.example.com/hero.jpg" />',
    );
    // Tags must be inside <head>.
    expect(out.indexOf('og:title')).toBeLessThan(out.indexOf('</head>'));
  });

  it('omits image tags when there is no image', () => {
    const out = injectMeta(shell, { ...preview, image: undefined }, 'https://x/e/1');
    expect(out).not.toContain('og:image');
    expect(out).not.toContain('twitter:image');
  });

  it('HTML-escapes tag content to avoid breaking out of attributes', () => {
    const out = injectMeta(
      shell,
      { title: 'A "quoted" & <tag>', description: 'x' },
      'https://x/e/1',
    );
    expect(out).toContain('content="A &quot;quoted&quot; &amp; &lt;tag&gt;"');
  });
});

describe('resolveWhitelistedHost', () => {
  it('allows whitelisted domains including ports', () => {
    expect(resolveWhitelistedHost('app.iliqchuan.com')).toBe('app.iliqchuan.com');
    expect(resolveWhitelistedHost('iliqchuan.com')).toBe('iliqchuan.com');
    expect(resolveWhitelistedHost('localhost:5001')).toBe('localhost:5001');
    expect(resolveWhitelistedHost('127.0.0.1:8080')).toBe('127.0.0.1:8080');
    expect(resolveWhitelistedHost('ilc-paris-class-tracker.web.app')).toBe('ilc-paris-class-tracker.web.app');
  });

  it('rejects untrusted external domains and falls back to app.iliqchuan.com (CRIT-5)', () => {
    expect(resolveWhitelistedHost('evil.com')).toBe('app.iliqchuan.com');
    expect(resolveWhitelistedHost('attacker.example.org:1234')).toBe('app.iliqchuan.com');
    expect(resolveWhitelistedHost('not-iliqchuan.com')).toBe('app.iliqchuan.com');
  });

  it('returns default fallback when host is empty or undefined', () => {
    expect(resolveWhitelistedHost(undefined)).toBe('app.iliqchuan.com');
    expect(resolveWhitelistedHost('')).toBe('app.iliqchuan.com');
  });
});

describe('getIndexHtml', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetIndexHtmlCacheForTesting();
  });

  it('caches HTML within INDEX_CACHE_MS and revalidates with If-None-Match after expiry', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response('<html>v1</html>', {
          status: 200,
          headers: { etag: '"etag-v1"' },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(
        new Response('<html>v2</html>', {
          status: 200,
          headers: { etag: '"etag-v2"' },
        }),
      );

    const t0 = 1_000_000;
    expect(await getIndexHtml('app.iliqchuan.com', t0)).toBe('<html>v1</html>');
    // Within TTL: served from memory with no second fetch.
    expect(await getIndexHtml('app.iliqchuan.com', t0 + INDEX_CACHE_MS - 1)).toBe(
      '<html>v1</html>',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After TTL: sends If-None-Match and keeps v1 on 304 Not Modified.
    const t1 = t0 + INDEX_CACHE_MS + 1;
    expect(await getIndexHtml('app.iliqchuan.com', t1)).toBe('<html>v1</html>');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1]).toEqual({
      headers: { 'If-None-Match': '"etag-v1"' },
      cache: 'no-store',
    });

    // After next TTL: picks up v2 on 200 OK.
    const t2 = t1 + INDEX_CACHE_MS + 1;
    expect(await getIndexHtml('app.iliqchuan.com', t2)).toBe('<html>v2</html>');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
