/* bunny-stream.spec.ts
 *
 * Unit tests for Bunny Stream config parsing, Advanced Token Authentication
 * HLS directory-token signing, playback resolution, and REST API helpers.
 */

import * as crypto from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import { VodStatus } from '../data-model/vod';
import {
  BunnyStreamConfig,
  DEFAULT_BUNNY_TOKEN_TTL_SECONDS,
  createBunnyTusUploadSignature,
  createBunnyVideo,
  deleteBunnyVideo,
  fetchBunnyVideoFromUrl,
  getBunnyVideo,
  mapBunnyApiStatusToVodStatus,
  parseBunnyResolutions,
  parseBunnyStreamConfig,
  resolveVideoPlaybackManifest,
  signBunnyHlsUrl,
  verifyBunnyWebhookSecret,
} from './bunny-stream';

const SAMPLE_CONFIG: BunnyStreamConfig = {
  libraryId: '123456',
  apiKey: 'secret-api-key',
  cdnHostname: 'vz-abc12345-def.b-cdn.net',
  tokenAuthKey: 'my-pull-zone-signing-key',
  webhookSecret: 'hook-secret-xyz',
  tokenTtlSeconds: 21600,
  useForNewUploads: false,
};

describe('parseBunnyStreamConfig', () => {
  it('returns null for empty, whitespace, {}, invalid JSON, or missing required fields', () => {
    expect(parseBunnyStreamConfig('')).toBeNull();
    expect(parseBunnyStreamConfig('   ')).toBeNull();
    expect(parseBunnyStreamConfig('{}')).toBeNull();
    expect(parseBunnyStreamConfig('not-json')).toBeNull();
    expect(parseBunnyStreamConfig('[]')).toBeNull();
    expect(parseBunnyStreamConfig(JSON.stringify({ libraryId: '123', apiKey: 'abc' }))).toBeNull();
  });

  it('normalizes cdnHostname and applies default TTL when omitted', () => {
    const parsed = parseBunnyStreamConfig(
      JSON.stringify({
        libraryId: ' 98765 ',
        apiKey: ' key-1 ',
        cdnHostname: 'https://vz-test-123.b-cdn.net/',
      }),
    );
    expect(parsed).toEqual({
      libraryId: '98765',
      apiKey: 'key-1',
      cdnHostname: 'vz-test-123.b-cdn.net',
      tokenAuthKey: undefined,
      webhookSecret: undefined,
      collectionId: undefined,
      tokenTtlSeconds: DEFAULT_BUNNY_TOKEN_TTL_SECONDS,
      useForNewUploads: false,
    });
  });

  it('parses optional fields when provided', () => {
    const parsed = parseBunnyStreamConfig(
      JSON.stringify({
        libraryId: '123',
        apiKey: 'abc',
        cdnHostname: 'vz-foo.b-cdn.net',
        tokenAuthKey: 'tok-key',
        webhookSecret: 'wh-sec',
        collectionId: 'col-1',
        tokenTtlSeconds: 3600,
        useForNewUploads: true,
      }),
    );
    expect(parsed?.tokenAuthKey).toBe('tok-key');
    expect(parsed?.webhookSecret).toBe('wh-sec');
    expect(parsed?.collectionId).toBe('col-1');
    expect(parsed?.tokenTtlSeconds).toBe(3600);
    expect(parsed?.useForNewUploads).toBe(true);
  });
});

describe('signBunnyHlsUrl', () => {
  it('returns an unsigned HLS playlist URL when securityKey is omitted', () => {
    const url = signBunnyHlsUrl({
      cdnHostname: 'https://vz-abc12345-def.b-cdn.net/',
      videoGuid: '11111111-2222-3333-4444-555555555555',
    });
    expect(url).toBe(
      'https://vz-abc12345-def.b-cdn.net/11111111-2222-3333-4444-555555555555/playlist.m3u8',
    );
  });

  it('matches BunnyCDN official Advanced Token Auth HS256 directory-token formula', () => {
    const securityKey = 'test-signing-key-2027';
    const guid = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
    const expiresAt = 1800000000;

    const url = signBunnyHlsUrl({
      cdnHostname: 'vz-abc12345-def.b-cdn.net',
      videoGuid: guid,
      securityKey,
      expiresAt,
    });

    // Independently compute expected Bunny HS256 token:
    // HMAC-SHA256(securityKey, pathAllowed + expires + "token_path=" + pathAllowed)
    const pathAllowed = `/${guid}/`;
    const expectedHmac = crypto
      .createHmac('sha256', securityKey)
      .update(pathAllowed + String(expiresAt) + `token_path=${pathAllowed}`)
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    expect(url).toBe(
      `https://vz-abc12345-def.b-cdn.net/bcdn_token=HS256-${expectedHmac}&token_path=${encodeURIComponent(pathAllowed)}&expires=${expiresAt}/${guid}/playlist.m3u8`,
    );
  });

  it('sorts additional token parameters alphabetically for HMAC payload', () => {
    const securityKey = 'k';
    const guid = 'vid-guid';
    const expiresAt = 1800000100;

    const url = signBunnyHlsUrl({
      cdnHostname: 'vz-test.b-cdn.net',
      videoGuid: guid,
      securityKey,
      expiresAt,
      ignoreParams: true,
      tokenReferer: 'https://app.iliqchuan.com/',
    });

    // Alphabetical key order: token_ignore_params, token_path, token_referer
    const signingData =
      'token_ignore_params=true&token_path=/vid-guid/&token_referer=https://app.iliqchuan.com/';
    const expectedHmac = crypto
      .createHmac('sha256', securityKey)
      .update(`/vid-guid/${expiresAt}${signingData}`)
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    expect(url).toContain(`bcdn_token=HS256-${expectedHmac}&`);
    expect(url).toContain('token_ignore_params=true&token_path=%2Fvid-guid%2F');
    expect(url).toContain('&expires=1800000100/vid-guid/playlist.m3u8');
  });
});

describe('resolveVideoPlaybackManifest', () => {
  const firebaseUrl = 'https://firebasestorage.googleapis.com/v0/b/proj/o/video.mp4?alt=media';

  it('uses Firebase for regular users when Bunny is staged (bunnyUseForPlayback=false)', () => {
    const result = resolveVideoPlaybackManifest(
      {
        manifestUrl: firebaseUrl,
        bunnyVideoId: 'guid-1',
        bunnyStatus: VodStatus.Ready,
        bunnyUseForPlayback: false,
      },
      SAMPLE_CONFIG,
      { isAdmin: false, preferredSource: 'bunny' }, // non-admin override must be ignored
    );
    expect(result.playbackSource).toBe('firebase');
    expect(result.manifestUrl).toBe(firebaseUrl);
    expect(result.hasBunnyStream).toBe(true);
  });

  it('allows admins to canary-test a staged Bunny video via preferredSource=bunny', () => {
    const result = resolveVideoPlaybackManifest(
      {
        manifestUrl: firebaseUrl,
        bunnyVideoId: 'guid-1',
        bunnyStatus: VodStatus.Ready,
        bunnyUseForPlayback: false,
      },
      SAMPLE_CONFIG,
      { isAdmin: true, preferredSource: 'bunny', expiresAt: 1800000000 },
    );
    expect(result.playbackSource).toBe('bunny');
    expect(result.manifestUrl).toContain('vz-abc12345-def.b-cdn.net/bcdn_token=HS256-');
    expect(result.manifestUrl).toContain('/guid-1/playlist.m3u8');
  });

  it('uses Bunny for regular users when bunnyUseForPlayback=true and bunnyStatus=Ready', () => {
    const result = resolveVideoPlaybackManifest(
      {
        manifestUrl: firebaseUrl,
        bunnyVideoId: 'guid-2',
        bunnyStatus: VodStatus.Ready,
        bunnyUseForPlayback: true,
      },
      SAMPLE_CONFIG,
      { isAdmin: false, expiresAt: 1800000000 },
    );
    expect(result.playbackSource).toBe('bunny');
    expect(result.manifestUrl).toContain('/guid-2/playlist.m3u8');
  });

  it('falls back to Firebase if Bunny is still transcoding even when bunnyUseForPlayback=true', () => {
    const result = resolveVideoPlaybackManifest(
      {
        manifestUrl: firebaseUrl,
        bunnyVideoId: 'guid-3',
        bunnyStatus: VodStatus.Transcoding,
        bunnyUseForPlayback: true,
      },
      SAMPLE_CONFIG,
      { isAdmin: false },
    );
    expect(result.playbackSource).toBe('firebase');
    expect(result.manifestUrl).toBe(firebaseUrl);
  });

  it('allows admins to force Firebase comparison even when Bunny is active', () => {
    const result = resolveVideoPlaybackManifest(
      {
        manifestUrl: firebaseUrl,
        bunnyVideoId: 'guid-2',
        bunnyStatus: VodStatus.Ready,
        bunnyUseForPlayback: true,
      },
      SAMPLE_CONFIG,
      { isAdmin: true, preferredSource: 'firebase' },
    );
    expect(result.playbackSource).toBe('firebase');
    expect(result.manifestUrl).toBe(firebaseUrl);
    expect(result.hasBunnyStream).toBe(true);
  });

  it('falls back to Firebase when BUNNY_STREAM_CONFIG is not configured', () => {
    const result = resolveVideoPlaybackManifest(
      {
        manifestUrl: firebaseUrl,
        bunnyVideoId: 'guid-2',
        bunnyStatus: VodStatus.Ready,
        bunnyUseForPlayback: true,
      },
      null,
      { isAdmin: true, preferredSource: 'bunny' },
    );
    expect(result.playbackSource).toBe('firebase');
    expect(result.manifestUrl).toBe(firebaseUrl);
    expect(result.hasBunnyStream).toBe(false);
  });
});

describe('Bunny status, resolution, webhook secret, and TUS helpers', () => {
  it('maps Bunny REST status codes to VodStatus', () => {
    expect(mapBunnyApiStatusToVodStatus(0)).toBe(VodStatus.Queued);
    expect(mapBunnyApiStatusToVodStatus(1)).toBe(VodStatus.Queued);
    expect(mapBunnyApiStatusToVodStatus(2)).toBe(VodStatus.Transcoding);
    expect(mapBunnyApiStatusToVodStatus(3)).toBe(VodStatus.Transcoding);
    expect(mapBunnyApiStatusToVodStatus(4)).toBe(VodStatus.Ready);
    expect(mapBunnyApiStatusToVodStatus(5)).toBe(VodStatus.Failed);
    expect(mapBunnyApiStatusToVodStatus(6)).toBe(VodStatus.Failed);
  });

  it('parses availableResolutions CSV cleanly', () => {
    expect(parseBunnyResolutions('360p, 480p, 720p, 1080p')).toEqual([
      '360p',
      '480p',
      '720p',
      '1080p',
    ]);
    expect(parseBunnyResolutions('')).toEqual([]);
    expect(parseBunnyResolutions(null)).toEqual([]);
  });

  it('verifies webhook secret with constant-time equality', () => {
    expect(verifyBunnyWebhookSecret(undefined, undefined)).toBe(true);
    expect(verifyBunnyWebhookSecret('my-secret', 'my-secret')).toBe(true);
    expect(verifyBunnyWebhookSecret('my-secret', 'wrong')).toBe(false);
    expect(verifyBunnyWebhookSecret('my-secret', '')).toBe(false);
  });

  it('generates SHA-256 TUS upload signature', () => {
    const sig = createBunnyTusUploadSignature(
      { libraryId: '123', apiKey: 'key' },
      'guid-9',
      1800000000,
    );
    const expected = crypto
      .createHash('sha256')
      .update('123key1800000000guid-9')
      .digest('hex');
    expect(sig).toBe(expected);
  });
});

describe('Bunny REST API wrappers', () => {
  it('calls createBunnyVideo, fetchBunnyVideoFromUrl, getBunnyVideo, and deleteBunnyVideo with AccessKey header', async () => {
    const fetchMock = vi.fn();

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ videoLibraryId: 123456, guid: 'g1', title: 'Test', status: 0 }), {
        status: 200,
      }),
    );
    const created = await createBunnyVideo(SAMPLE_CONFIG, 'Test', { fetchImpl: fetchMock });
    expect(created.guid).toBe('g1');
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://video.bunnycdn.com/library/123456/videos',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ AccessKey: 'secret-api-key' }),
      }),
    );

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, id: 'g2' }), { status: 200 }),
    );
    const fetched = await fetchBunnyVideoFromUrl(
      SAMPLE_CONFIG,
      { url: 'https://storage.example/v.mp4', title: 'Imported' },
      fetchMock,
    );
    expect(fetched.id).toBe('g2');

    fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
    expect(await getBunnyVideo(SAMPLE_CONFIG, 'missing', fetchMock)).toBeNull();

    fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
    expect(await deleteBunnyVideo(SAMPLE_CONFIG, 'missing', fetchMock)).toBe(false);

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200 }));
    expect(await deleteBunnyVideo(SAMPLE_CONFIG, 'g1', fetchMock)).toBe(true);
  });
});
