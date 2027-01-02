/* get-playback-session.spec.ts
 *
 * Unit tests for getVideoPlaybackSession focusing on Bunny Stream signed HLS
 * playback resolution, staged canary testing, and Firebase Storage fallback.
 */

import * as admin from 'firebase-admin';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CallableRequest } from 'firebase-functions/v2/https';
import {
  GetPlaybackSessionRequest,
  GetPlaybackSessionResponse,
  getVideoPlaybackSession,
} from './get-playback-session';
import {
  VideoItem,
  VodAccessTier,
  VodPlaybackSource,
  VodPreferredPlaybackSource,
  VodStatus,
  initVideoItem,
} from '../data-model/vod';

interface RunnableCallable {
  run(req: CallableRequest<Partial<GetPlaybackSessionRequest>>): Promise<GetPlaybackSessionResponse>;
}

const runSession = (req: CallableRequest<Partial<GetPlaybackSessionRequest>>) =>
  (getVideoPlaybackSession as unknown as RunnableCallable).run(req);

const FIREBASE_MP4 = 'https://firebasestorage.googleapis.com/v0/b/proj/o/video.mp4?alt=media';
const TRAILER_MP4 = 'https://firebasestorage.googleapis.com/v0/b/proj/o/trailer.mp4?alt=media';

const BUNNY_ENV_JSON = JSON.stringify({
  libraryId: '123456',
  apiKey: 'bunny-api-key',
  cdnHostname: 'vz-ilc-test.b-cdn.net',
  tokenAuthKey: 'signing-secret-abc',
  tokenTtlSeconds: 21600,
});

describe('getVideoPlaybackSession (Bunny Stream integration)', () => {
  let videosStore: Record<string, VideoItem>;
  let aclStore: Record<string, { isAdmin: boolean }>;
  let globalGrants: Array<{ videoId: string; memberEmail: string; expiresAt?: string }>;
  const origBunnyEnv = process.env['BUNNY_STREAM_CONFIG'];

  beforeEach(() => {
    process.env['BUNNY_STREAM_CONFIG'] = BUNNY_ENV_JSON;
    globalGrants = [];
    videosStore = {
      vid_staged: {
        ...initVideoItem(),
        docId: 'vid_staged',
        title: 'Staged Canary Video',
        accessTier: VodAccessTier.Public,
        accessTiers: [VodAccessTier.Public],
        vodStatus: VodStatus.Ready,
        manifestUrl: FIREBASE_MP4,
        bunnyVideoId: 'bunny-guid-staged',
        bunnyStatus: VodStatus.Ready,
        bunnyUseForPlayback: false,
      },
      vid_active: {
        ...initVideoItem(),
        docId: 'vid_active',
        title: 'Active Bunny Video',
        accessTier: VodAccessTier.MembersOnly,
        accessTiers: [VodAccessTier.MembersOnly],
        vodStatus: VodStatus.Ready,
        manifestUrl: FIREBASE_MP4,
        bunnyVideoId: 'bunny-guid-active',
        bunnyStatus: VodStatus.Ready,
        bunnyUseForPlayback: true,
        trailerVideoId: 'vid_trailer',
      },
      vid_trailer: {
        ...initVideoItem(),
        docId: 'vid_trailer',
        title: 'Trailer',
        accessTier: VodAccessTier.Public,
        accessTiers: [VodAccessTier.Public],
        vodStatus: VodStatus.Ready,
        manifestUrl: TRAILER_MP4,
        bunnyVideoId: 'bunny-guid-trailer',
        bunnyStatus: VodStatus.Ready,
        bunnyUseForPlayback: true,
      },
    };
    aclStore = {
      'admin@iliqchuan.com': { isAdmin: true },
      'member@example.com': { isAdmin: false },
    };

    const mockFirestore = {
      collection: vi.fn((name: string) => {
        if (name === 'videos') {
          return {
            doc: vi.fn((docId: string) => ({
              get: vi.fn().mockImplementation(async () => {
                const v = videosStore[docId];
                return v
                  ? { exists: true, id: docId, data: () => v }
                  : { exists: false, id: docId, data: () => undefined };
              }),
            })),
          };
        }
        if (name === 'acl') {
          return {
            doc: vi.fn((email: string) => ({
              get: vi.fn().mockImplementation(async () => {
                const entry = aclStore[email];
                return entry
                  ? { exists: true, id: email, data: () => entry }
                  : { exists: false, id: email, data: () => undefined };
              }),
            })),
          };
        }
        if (name === 'video_grants') {
          return {
            where: vi.fn((_f1: string, _op1: string, videoIdVal: string) => ({
              where: vi.fn((_f2: string, _op2: string, emailVal: string) => ({
                get: vi.fn().mockImplementation(async () => {
                  const matched = globalGrants
                    .filter((g) => g.videoId === videoIdVal && g.memberEmail === emailVal)
                    .map((g, idx) => ({ id: `g_${idx}`, data: () => g }));
                  return { empty: matched.length === 0, docs: matched };
                }),
              })),
            })),
          };
        }
        return {
          doc: vi.fn(() => ({
            get: vi.fn().mockResolvedValue({ exists: false, data: () => undefined }),
          })),
          where: vi.fn(() => ({
            where: vi.fn(() => ({
              get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
            })),
            get: vi.fn().mockResolvedValue({ empty: true, docs: [] }),
          })),
        };
      }),
    };

    vi.spyOn(admin, 'firestore').mockReturnValue(
      mockFirestore as unknown as admin.firestore.Firestore,
    );
  });

  afterEach(() => {
    if (origBunnyEnv === undefined) {
      delete process.env['BUNNY_STREAM_CONFIG'];
    } else {
      process.env['BUNNY_STREAM_CONFIG'] = origBunnyEnv;
    }
    vi.restoreAllMocks();
  });

  it('keeps regular users on Firebase MP4 for staged Bunny videos even if they pass preferredSource=Bunny', async () => {
    const res = await runSession({
      data: { videoId: 'vid_staged', preferredSource: VodPreferredPlaybackSource.Bunny },
      auth: {
        uid: 'u1',
        token: { email: 'member@example.com', email_verified: true },
      },
    } as unknown as CallableRequest<Partial<GetPlaybackSessionRequest>>);

    expect(res.authorized).toBe(true);
    expect(res.playbackSource).toBe(VodPlaybackSource.Firebase);
    expect(res.manifestUrl).toBe(FIREBASE_MP4);
    expect(res.hasBunnyStream).toBe(true);
  });

  it('allows admins to canary-test a staged Bunny video via preferredSource=Bunny (including on Public videos)', async () => {
    const res = await runSession({
      data: { videoId: 'vid_staged', preferredSource: VodPreferredPlaybackSource.Bunny },
      auth: {
        uid: 'u-admin',
        token: { email: 'admin@iliqchuan.com', email_verified: true },
      },
    } as unknown as CallableRequest<Partial<GetPlaybackSessionRequest>>);

    expect(res.authorized).toBe(true);
    expect(res.playbackSource).toBe(VodPlaybackSource.Bunny);
    expect(res.manifestUrl).toContain('https://vz-ilc-test.b-cdn.net/bcdn_token=HS256-');
    expect(res.manifestUrl).toContain('/bunny-guid-staged/playlist.m3u8');
  });

  it('returns signed Bunny HLS URLs for active videos and trailers, and allows admin Firebase fallback comparison', async () => {
    const bunnyRes = await runSession({
      data: { videoId: 'vid_active' },
      auth: {
        uid: 'u-admin',
        token: { email: 'admin@iliqchuan.com', email_verified: true },
      },
    } as unknown as CallableRequest<Partial<GetPlaybackSessionRequest>>);

    expect(bunnyRes.authorized).toBe(true);
    expect(bunnyRes.playbackSource).toBe(VodPlaybackSource.Bunny);
    expect(bunnyRes.manifestUrl).toContain('/bunny-guid-active/playlist.m3u8');
    expect(bunnyRes.trailerManifestUrl).toContain('/bunny-guid-trailer/playlist.m3u8');

    const firebaseRes = await runSession({
      data: { videoId: 'vid_active', preferredSource: VodPreferredPlaybackSource.Firebase },
      auth: {
        uid: 'u-admin',
        token: { email: 'admin@iliqchuan.com', email_verified: true },
      },
    } as unknown as CallableRequest<Partial<GetPlaybackSessionRequest>>);

    expect(firebaseRes.authorized).toBe(true);
    expect(firebaseRes.playbackSource).toBe(VodPlaybackSource.Firebase);
    expect(firebaseRes.manifestUrl).toBe(FIREBASE_MP4);
    expect(firebaseRes.trailerManifestUrl).toBe(TRAILER_MP4);
  });

  it('serves signed Bunny HLS to non-admin users with an active grant and rejects unverified emails', async () => {
    globalGrants.push({ videoId: 'vid_active', memberEmail: 'member@example.com' });

    const unverifiedRes = await runSession({
      data: { videoId: 'vid_active' },
      auth: {
        uid: 'u-unverified',
        token: { email: 'member@example.com', email_verified: false },
      },
    } as unknown as CallableRequest<Partial<GetPlaybackSessionRequest>>);
    expect(unverifiedRes.authorized).toBe(false);
    expect(unverifiedRes.reason).toBe('unauthenticated');

    const grantedRes = await runSession({
      data: { videoId: 'vid_active', preferredSource: VodPreferredPlaybackSource.Firebase },
      auth: {
        uid: 'u-member',
        token: { email: 'member@example.com', email_verified: true },
      },
    } as unknown as CallableRequest<Partial<GetPlaybackSessionRequest>>);
    expect(grantedRes.authorized).toBe(true);
    // Non-admin preferredSource=Firebase is ignored; active Bunny stream is served.
    expect(grantedRes.playbackSource).toBe(VodPlaybackSource.Bunny);
    expect(grantedRes.manifestUrl).toContain('/bunny-guid-active/playlist.m3u8');
  });

  it('gracefully serves Firebase MP4 when BUNNY_STREAM_CONFIG is empty', async () => {
    process.env['BUNNY_STREAM_CONFIG'] = '{}';

    const res = await runSession({
      data: { videoId: 'vid_active' },
      auth: {
        uid: 'u-admin',
        token: { email: 'admin@iliqchuan.com', email_verified: true },
      },
    } as unknown as CallableRequest<Partial<GetPlaybackSessionRequest>>);

    expect(res.authorized).toBe(true);
    expect(res.playbackSource).toBe(VodPlaybackSource.Firebase);
    expect(res.manifestUrl).toBe(FIREBASE_MP4);
    expect(res.hasBunnyStream).toBe(false);
  });
});
