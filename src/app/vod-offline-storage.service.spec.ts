/* vod-offline-storage.service.spec.ts
 *
 * Unit tests for VodOfflineStorageService.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import {
  OFFLINE_VIDEO_ID_HEADER,
  VOD_CACHE_NAME,
  VodOfflineStorageService,
} from './vod-offline-storage.service';
import { initVideoItem } from '../../functions/src/data-model/vod';

describe('VodOfflineStorageService', () => {
  let service: VodOfflineStorageService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [VodOfflineStorageService],
    });
    service = TestBed.inject(VodOfflineStorageService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('should create the service', () => {
    expect(service).toBeTruthy();
  });

  it('should format bytes accurately', () => {
    expect(service.formatBytes(0)).toBe('0 B');
    expect(service.formatBytes(1024)).toBe('1.0 KB');
    expect(service.formatBytes(1024 * 1024 * 5.5)).toBe('5.5 MB');
    expect(service.formatBytes(1024 * 1024 * 1024 * 2)).toBe('2.0 GB');
  });

  it('should correctly track offline video map and status', () => {
    expect(service.isVideoSavedOffline('vid1')).toBe(false);

    service.offlineVideosMap.set({
      vid1: {
        videoId: 'vid1',
        bytes: 1024 * 1024 * 40,
        chunkCount: 20,
        savedAt: new Date().toISOString(),
      },
    });

    expect(service.isVideoSavedOffline('vid1')).toBe(true);
    expect(service.getVideoOfflineSize('vid1')).toBe(1024 * 1024 * 40);
  });

  it('should handle cancel download gracefully', () => {
    service.cancelOfflineDownload('vid2');
    const prog = service.getProgress('vid2');
    expect(prog?.status).toBe('cancelled');
  });

  it('downloads Bunny HLS relative playlists/segments, stores normalized cache keys tagged with videoId, and removes cleanly', async () => {
    const store = new Map<string, Response>();
    const fakeCache = {
      keys: vi.fn(async () => Array.from(store.keys()).map((url) => ({ url }) as Request)),
      match: vi.fn(async (key: string | Request) => {
        const k = typeof key === 'string' ? key : key.url;
        const found = store.get(k);
        return found ? found.clone() : undefined;
      }),
      put: vi.fn(async (key: string | Request, res: Response) => {
        const k = typeof key === 'string' ? key : key.url;
        store.set(k, res);
      }),
      delete: vi.fn(async (key: string | Request) => {
        const k = typeof key === 'string' ? key : key.url;
        return store.delete(k);
      }),
    };
    const fakeCaches = {
      open: vi.fn(async (name: string) => {
        expect(name).toBe(VOD_CACHE_NAME);
        return fakeCache;
      }),
      delete: vi.fn(async () => {
        store.clear();
        return true;
      }),
    };
    vi.stubGlobal('caches', fakeCaches);

    const signedMasterUrl =
      'https://vz-test.b-cdn.net/bcdn_token=HS256-tok&token_path=%2Fguid-99%2F&expires=1800000000/guid-99/playlist.m3u8';
    const expectedSubUrl =
      'https://vz-test.b-cdn.net/bcdn_token=HS256-tok&token_path=%2Fguid-99%2F&expires=1800000000/guid-99/720p/video.m3u8';
    const expectedSegUrl =
      'https://vz-test.b-cdn.net/bcdn_token=HS256-tok&token_path=%2Fguid-99%2F&expires=1800000000/guid-99/720p/video0.ts';

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === signedMasterUrl) {
        return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n720p/video.m3u8\n', {
          status: 200,
        });
      }
      if (url === expectedSubUrl) {
        return new Response('#EXTM3U\n#EXTINF:4.0,\nvideo0.ts\n', { status: 200 });
      }
      if (url === expectedSegUrl) {
        return new Response(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const video = {
      ...initVideoItem(),
      docId: 'vid_bunny_1',
      bunnyVideoId: 'guid-99',
    };

    await service.makeVideoAvailableOffline(video, signedMasterUrl);

    // Stored under normalized token-free CacheStorage keys so CachedHlsFragmentLoader hits across sessions
    const normalizedSegKey = 'https://vz-test.b-cdn.net/guid-99/720p/video0.ts';
    expect(store.has(normalizedSegKey)).toBe(true);
    expect(store.get(normalizedSegKey)?.headers.get(OFFLINE_VIDEO_ID_HEADER)).toBe('vid_bunny_1');
    expect(service.isVideoSavedOffline('vid_bunny_1')).toBe(true);
    expect(service.getVideoOfflineSize('vid_bunny_1')).toBeGreaterThan(0);

    await service.removeVideoFromOffline('vid_bunny_1');
    expect(store.size).toBe(0);
    expect(service.isVideoSavedOffline('vid_bunny_1')).toBe(false);
  });
});
