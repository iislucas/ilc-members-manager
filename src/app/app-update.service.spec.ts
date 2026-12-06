import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, ApplicationRef } from '@angular/core';
import {
  SwUpdate,
  UnrecoverableStateEvent,
  VersionReadyEvent,
} from '@angular/service-worker';
import { Subject } from 'rxjs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  AppUpdateService,
  CHUNK_RECOVERY_STORAGE_KEY,
  isChunkLoadError,
} from './app-update.service';

describe('isChunkLoadError', () => {
  it('matches Angular NG0750 and dynamic module MIME/fetch errors', () => {
    expect(isChunkLoadError(new Error('NG0750: Failed to load defer block'))).toBe(true);
    expect(
      isChunkLoadError(
        new TypeError(
          'Failed to fetch dynamically imported module: https://app.iliqchuan.com/chunk-NKA7YY2J.js',
        ),
      ),
    ).toBe(true);
    expect(
      isChunkLoadError(
        'Failed to load module script: Expected a JavaScript-or-Wasm module script but the server responded with a MIME type of "text/html".',
      ),
    ).toBe(true);
    expect(isChunkLoadError({ rejection: new Error('ChunkLoadError: Loading chunk 3 failed') })).toBe(
      true,
    );
  });

  it('returns false for ordinary application errors', () => {
    expect(isChunkLoadError(new TypeError('Cannot read properties of undefined'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });
});

describe('AppUpdateService', () => {
  let service: AppUpdateService;
  let reloadSpy: ReturnType<typeof vi.spyOn>;
  let mockSwUpdate: {
    isEnabled: boolean;
    versionUpdates: Subject<unknown>;
    unrecoverable: Subject<UnrecoverableStateEvent>;
    checkForUpdate: ReturnType<typeof vi.fn>;
    activateUpdate: ReturnType<typeof vi.fn>;
  };
  let mockAppRef: {
    isStable: Subject<boolean>;
  };

  beforeEach(() => {
    sessionStorage.removeItem(CHUNK_RECOVERY_STORAGE_KEY);
    mockSwUpdate = {
      isEnabled: true,
      versionUpdates: new Subject<unknown>(),
      unrecoverable: new Subject<UnrecoverableStateEvent>(),
      checkForUpdate: vi.fn().mockResolvedValue(true),
      activateUpdate: vi.fn().mockResolvedValue(true),
    };

    mockAppRef = {
      isStable: new Subject<boolean>(),
    };

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        AppUpdateService,
        { provide: SwUpdate, useValue: mockSwUpdate },
        { provide: ApplicationRef, useValue: mockAppRef },
      ],
    });

    service = TestBed.inject(AppUpdateService);
    reloadSpy = vi
      .spyOn(service as unknown as { reloadPage: () => void }, 'reloadPage')
      .mockImplementation(() => {});
  });

  afterEach(() => {
    sessionStorage.removeItem(CHUNK_RECOVERY_STORAGE_KEY);
    vi.restoreAllMocks();
  });

  it('should be created and have default states', () => {
    expect(service).toBeTruthy();
    expect(service.isUpdateAvailable()).toBe(false);
    expect(service.isChecking()).toBe(false);
    expect(service.updateDismissed()).toBe(false);
    expect(service.isServiceWorkerEnabled()).toBe(true);
  });

  it('should react to VERSION_READY event', () => {
    const readyEvent: VersionReadyEvent = {
      type: 'VERSION_READY',
      currentVersion: { hash: 'hash-v1' },
      latestVersion: { hash: 'hash-v2' },
    };

    mockSwUpdate.versionUpdates.next(readyEvent);

    expect(service.isUpdateAvailable()).toBe(true);
    expect(service.latestVersion()).toBe('hash-v2');
    expect(service.updateDismissed()).toBe(false);
  });

  it('should dismiss prompt on dismissPrompt()', () => {
    service.dismissPrompt();
    expect(service.updateDismissed()).toBe(true);
  });

  it('should execute checkForUpdate and update lastChecked', async () => {
    const result = await service.checkForUpdate();
    expect(result).toBe(true);
    expect(mockSwUpdate.checkForUpdate).toHaveBeenCalled();
    expect(service.lastChecked()).toBeTruthy();
    expect(service.isChecking()).toBe(false);
  });

  it('should execute applyUpdate and call activateUpdate', async () => {
    await service.applyUpdate();
    expect(mockSwUpdate.activateUpdate).toHaveBeenCalled();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it('recovers once when SwUpdate emits unrecoverable and respects sessionStorage cooldown', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    mockSwUpdate.unrecoverable.next({
      type: 'UNRECOVERABLE_STATE',
      reason: 'Hash mismatch',
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(mockSwUpdate.checkForUpdate).toHaveBeenCalled();
    expect(mockSwUpdate.activateUpdate).toHaveBeenCalled();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(CHUNK_RECOVERY_STORAGE_KEY)).toBeTruthy();

    // A second recovery within the 60s cooldown must not trigger another reload.
    const second = await service.recoverFromStaleAssets('chunk-load-error');
    expect(second).toBe(false);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  it('does not reload when sessionStorage already has a recent recovery timestamp', async () => {
    sessionStorage.setItem(CHUNK_RECOVERY_STORAGE_KEY, String(Date.now()));
    const result = await service.recoverFromStaleAssets('chunk-load-error');
    expect(result).toBe(false);
    expect(reloadSpy).not.toHaveBeenCalled();
  });
});
