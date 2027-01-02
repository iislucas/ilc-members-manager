/* bunny-webhook.spec.ts
 *
 * Unit tests for bunnyStreamWebhook handler.
 */

import { describe, it, expect, vi } from 'vitest';
import { VodStatus, initVideoItem } from '../data-model/vod';
import { BunnyStreamConfig } from './bunny-stream';
import {
  BunnyWebhookResponseLike,
  handleBunnyStreamWebhook,
} from './bunny-webhook';

function createMockRes() {
  let statusCode = 200;
  let body: unknown = undefined;
  const res: BunnyWebhookResponseLike = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
    },
  };
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body as Record<string, unknown>,
  };
}

const TEST_CONFIG: BunnyStreamConfig = {
  libraryId: '123456',
  apiKey: 'api-key',
  cdnHostname: 'vz-test.b-cdn.net',
  webhookSecret: 'super-secret-hook',
  tokenTtlSeconds: 21600,
  useForNewUploads: false,
};

describe('handleBunnyStreamWebhook', () => {
  it('rejects non-POST requests with 405', async () => {
    const mock = createMockRes();
    await handleBunnyStreamWebhook({ method: 'GET' }, mock.res, {
      getConfig: () => TEST_CONFIG,
    });
    expect(mock.getStatus()).toBe(405);
  });

  it('fails closed with 503 when webhookSecret is not configured', async () => {
    const mock = createMockRes();
    await handleBunnyStreamWebhook(
      {
        method: 'POST',
        body: { VideoLibraryId: 123456, VideoGuid: 'guid-1', Status: 3 },
      },
      mock.res,
      {
        getConfig: () => ({ ...TEST_CONFIG, webhookSecret: undefined }),
      },
    );
    expect(mock.getStatus()).toBe(503);
  });

  it('rejects invalid webhook secret with 403', async () => {
    const mock = createMockRes();
    await handleBunnyStreamWebhook(
      {
        method: 'POST',
        query: { secret: 'wrong-secret' },
        body: { VideoLibraryId: 123456, VideoGuid: 'guid-1', Status: 3 },
      },
      mock.res,
      { getConfig: () => TEST_CONFIG },
    );
    expect(mock.getStatus()).toBe(403);
  });

  it('rejects missing or mismatched VideoLibraryId with 400', async () => {
    const mockMissing = createMockRes();
    await handleBunnyStreamWebhook(
      {
        method: 'POST',
        query: { secret: 'super-secret-hook' },
        body: { VideoGuid: 'guid-1', Status: 3 },
      },
      mockMissing.res,
      { getConfig: () => TEST_CONFIG },
    );
    expect(mockMissing.getStatus()).toBe(400);

    const mockMismatch = createMockRes();
    await handleBunnyStreamWebhook(
      {
        method: 'POST',
        query: { secret: 'super-secret-hook' },
        body: { VideoLibraryId: 999999, VideoGuid: 'guid-1', Status: 3 },
      },
      mockMismatch.res,
      { getConfig: () => TEST_CONFIG },
    );
    expect(mockMismatch.getStatus()).toBe(400);
  });

  it('fetches authoritative Bunny status and updates Firestore without overwriting Firebase manifestUrl', async () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);
    const existingDoc = {
      id: 'vid_42',
      ref: { update: updateMock },
      data: () => ({
        ...initVideoItem(),
        title: 'Spinning Hands',
        manifestUrl: 'https://firebasestorage.googleapis.com/v0/b/proj/o/orig.mp4?alt=media',
        vodStatus: VodStatus.Ready,
        bunnyVideoId: 'guid-42',
        bunnyUseForPlayback: false,
        durationSeconds: 0,
      }),
    };

    const fakeDb = {
      collection: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          get: vi.fn().mockResolvedValue({
            empty: false,
            size: 1,
            docs: [existingDoc],
          }),
        }),
      }),
    } as unknown as import('firebase-admin').firestore.Firestore;

    const fetchBunnyVideo = vi.fn().mockResolvedValue({
      videoLibraryId: 123456,
      guid: 'guid-42',
      title: 'Spinning Hands',
      status: 4, // REST API: Finished
      length: 1234.6,
      storageSize: 98765432,
      availableResolutions: '360p,480p,720p,1080p',
    });

    const mock = createMockRes();
    await handleBunnyStreamWebhook(
      {
        method: 'POST',
        query: { secret: 'super-secret-hook' },
        body: { VideoLibraryId: 123456, VideoGuid: 'guid-42', Status: 3 },
      },
      mock.res,
      {
        db: fakeDb,
        getConfig: () => TEST_CONFIG,
        fetchBunnyVideo,
      },
    );

    expect(mock.getStatus()).toBe(200);
    expect(mock.getBody()).toMatchObject({
      ok: true,
      matched: 1,
      updated: 1,
      bunnyStatus: VodStatus.Ready,
      resolutions: ['360p', '480p', '720p', '1080p'],
    });
    expect(fetchBunnyVideo).toHaveBeenCalledWith(TEST_CONFIG, 'guid-42');
    expect(updateMock).toHaveBeenCalledTimes(1);

    const payload = updateMock.mock.calls[0][0] as Record<string, unknown>;
    expect(payload['bunnyStatus']).toBe(VodStatus.Ready);
    expect(payload['bunnyResolutions']).toEqual(['360p', '480p', '720p', '1080p']);
    expect(payload['bunnyStorageSizeBytes']).toBe(98765432);
    expect(payload['durationSeconds']).toBe(1235);
    expect(payload['manifestUrl']).toBeUndefined();
    expect(payload['vodStatus']).toBeUndefined();
  });

  it('skips Firestore write when duplicate webhook delivers unchanged metadata', async () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);
    const existingDoc = {
      id: 'vid_noop',
      ref: { update: updateMock },
      data: () => ({
        ...initVideoItem(),
        manifestUrl: 'https://firebasestorage.googleapis.com/v0/b/proj/o/orig.mp4?alt=media',
        vodStatus: VodStatus.Ready,
        bunnyVideoId: 'guid-noop',
        bunnyLibraryId: '123456',
        bunnyStatus: VodStatus.Ready,
        bunnyResolutions: ['360p', '720p'],
        bunnyStorageSizeBytes: 5000,
        bunnyError: '',
        durationSeconds: 120,
      }),
    };

    const fakeDb = {
      collection: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          get: vi.fn().mockResolvedValue({
            empty: false,
            size: 1,
            docs: [existingDoc],
          }),
        }),
      }),
    } as unknown as import('firebase-admin').firestore.Firestore;

    const mock = createMockRes();
    await handleBunnyStreamWebhook(
      {
        method: 'POST',
        query: { secret: 'super-secret-hook' },
        body: { VideoLibraryId: 123456, VideoGuid: 'guid-noop', Status: 3 },
      },
      mock.res,
      {
        db: fakeDb,
        getConfig: () => TEST_CONFIG,
        fetchBunnyVideo: vi.fn().mockResolvedValue({
          videoLibraryId: 123456,
          guid: 'guid-noop',
          title: 'Same',
          status: 4,
          length: 120,
          storageSize: 5000,
          availableResolutions: '360p,720p',
        }),
      },
    );

    expect(mock.getStatus()).toBe(200);
    expect(mock.getBody()).toMatchObject({ ok: true, matched: 1, updated: 0 });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('mirrors vodStatus for Bunny-only videos with no Firebase manifestUrl', async () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);
    const existingDoc = {
      id: 'vid_bunny_only',
      ref: { update: updateMock },
      data: () => ({
        ...initVideoItem(),
        manifestUrl: '',
        vodStatus: VodStatus.Transcoding,
        bunnyVideoId: 'guid-only',
        bunnyLibraryId: '123456',
        bunnyStatus: VodStatus.Transcoding,
        bunnyUseForPlayback: true,
      }),
    };

    const fakeDb = {
      collection: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          get: vi.fn().mockResolvedValue({
            empty: false,
            size: 1,
            docs: [existingDoc],
          }),
        }),
      }),
    } as unknown as import('firebase-admin').firestore.Firestore;

    const mock = createMockRes();
    await handleBunnyStreamWebhook(
      {
        method: 'POST',
        headers: { 'x-bunny-webhook-secret': 'super-secret-hook' },
        body: { VideoLibraryId: 123456, VideoGuid: 'guid-only', Status: 3 },
      },
      mock.res,
      {
        db: fakeDb,
        getConfig: () => TEST_CONFIG,
        fetchBunnyVideo: vi.fn().mockResolvedValue({
          videoLibraryId: 123456,
          guid: 'guid-only',
          title: 'Bunny Only',
          status: 4,
          availableResolutions: '720p',
        }),
      },
    );

    expect(mock.getStatus()).toBe(200);
    const payload = updateMock.mock.calls[0][0] as Record<string, unknown>;
    expect(payload['vodStatus']).toBe(VodStatus.Ready);
  });

  it('keeps vodStatus=Ready when Bunny transcoding fails on a video that still has a Firebase fallback', async () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);
    const existingDoc = {
      id: 'vid_fail',
      ref: { update: updateMock },
      data: () => ({
        ...initVideoItem(),
        manifestUrl: 'https://firebasestorage.googleapis.com/v0/b/proj/o/fallback.mp4?alt=media',
        vodStatus: VodStatus.Ready,
        bunnyVideoId: 'guid-fail',
        bunnyUseForPlayback: true,
      }),
    };

    const fakeDb = {
      collection: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          get: vi.fn().mockResolvedValue({
            empty: false,
            size: 1,
            docs: [existingDoc],
          }),
        }),
      }),
    } as unknown as import('firebase-admin').firestore.Firestore;

    const mock = createMockRes();
    await handleBunnyStreamWebhook(
      {
        method: 'POST',
        headers: { 'x-bunny-webhook-secret': 'super-secret-hook' },
        body: { VideoLibraryId: 123456, VideoGuid: 'guid-fail', Status: 5 },
      },
      mock.res,
      {
        db: fakeDb,
        getConfig: () => TEST_CONFIG,
        fetchBunnyVideo: vi.fn().mockResolvedValue({
          videoLibraryId: 123456,
          guid: 'guid-fail',
          title: 'Broken',
          status: 5,
          transcodingMessages: [{ message: 'Corrupt audio track' }],
        }),
      },
    );

    expect(mock.getStatus()).toBe(200);
    const payload = updateMock.mock.calls[0][0] as Record<string, unknown>;
    expect(payload['bunnyStatus']).toBe(VodStatus.Failed);
    expect(payload['bunnyError']).toBe('Corrupt audio track');
    expect(payload['vodStatus']).toBeUndefined();
  });
});
