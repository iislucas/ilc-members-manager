import {
  ApplicationRef,
  inject,
  Injectable,
  signal,
} from '@angular/core';
import {
  SwUpdate,
  UnrecoverableStateEvent,
  VersionEvent,
  VersionReadyEvent,
} from '@angular/service-worker';
import { concat, interval } from 'rxjs';
import { first } from 'rxjs/operators';
import { APP_VERSION } from './version';

export const CHUNK_RECOVERY_STORAGE_KEY = 'ilc_stale_chunk_recovery_ts';
export const CHUNK_RECOVERY_COOLDOWN_MS = 60 * 1000;

const CHUNK_LOAD_ERROR_PATTERNS: readonly RegExp[] = [
  /\bNG0750\b/i,
  /\bChunkLoadError\b/i,
  /Failed to fetch dynamically imported module/i,
  /Importing a module script failed/i,
  /error loading dynamically imported module/i,
  /Expected a JavaScript-or-Wasm module script/i,
  /MIME type of ["']?text\/html["']?/i,
];

// Detects errors caused by a stale SPA shell / service worker attempting to
// load a lazy `@defer` or ES module chunk that was replaced by a newer deploy.
export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  const parts: string[] = [];
  if (typeof error === 'string') {
    parts.push(error);
  } else if (error instanceof Error) {
    parts.push(error.name, error.message);
    if ('cause' in error && error.cause) {
      parts.push(String(error.cause));
    }
  } else if (typeof error === 'object') {
    const obj = error as { message?: unknown; name?: unknown; rejection?: unknown };
    if (obj.name) parts.push(String(obj.name));
    if (obj.message) parts.push(String(obj.message));
    if (obj.rejection) {
      return isChunkLoadError(obj.rejection);
    }
  }
  const combined = parts.join(' ');
  return CHUNK_LOAD_ERROR_PATTERNS.some((pattern) => pattern.test(combined));
}

@Injectable({
  providedIn: 'root',
})
export class AppUpdateService {
  private swUpdate = inject(SwUpdate, { optional: true });
  private appRef = inject(ApplicationRef);

  readonly isUpdateAvailable = signal<boolean>(false);
  readonly isChecking = signal<boolean>(false);
  readonly checkError = signal<string | null>(null);
  readonly lastChecked = signal<Date | null>(null);
  readonly currentVersion = signal<string>(APP_VERSION);
  readonly latestVersion = signal<string | null>(null);
  readonly updateDismissed = signal<boolean>(false);
  readonly isServiceWorkerEnabled = signal<boolean>(this.swUpdate?.isEnabled ?? false);

  private isRecovering = false;

  constructor() {
    if (!this.swUpdate || !this.swUpdate.isEnabled) {
      return;
    }

    // Listen for version update events from the service worker.
    this.swUpdate.versionUpdates.subscribe((event: VersionEvent) => {
      switch (event.type) {
        case 'VERSION_DETECTED':
          break;
        case 'VERSION_READY': {
          const readyEvent = event as VersionReadyEvent;
          this.isUpdateAvailable.set(true);
          this.latestVersion.set(readyEvent.latestVersion.hash);
          this.updateDismissed.set(false);
          break;
        }
        case 'VERSION_INSTALLATION_FAILED':
          this.checkError.set(`Failed to install update: ${event.error}`);
          break;
        case 'NO_NEW_VERSION_DETECTED':
          break;
      }
    });

    // Automatically recover when Angular's service worker detects a broken or
    // partially evicted cache state (e.g. after back-to-back deployments).
    this.swUpdate.unrecoverable?.subscribe((event: UnrecoverableStateEvent) => {
      console.warn('Service worker entered unrecoverable state:', event.reason);
      void this.recoverFromStaleAssets(`sw-unrecoverable: ${event.reason}`);
    });

    // Schedule periodic checks once the application is stable (every 60 mins).
    const appIsStable$ = this.appRef.isStable.pipe(first((isStable) => isStable));
    const everyHour$ = interval(60 * 60 * 1000);
    const periodicChecks$ = concat(appIsStable$, everyHour$);

    periodicChecks$.subscribe(() => {
      this.checkForUpdate();
    });

    // Check when user switches back to the app tab
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          this.checkForUpdate();
        }
      });
    }
  }

  async checkForUpdate(): Promise<boolean> {
    if (!this.swUpdate || !this.swUpdate.isEnabled) {
      this.isChecking.set(false);
      this.lastChecked.set(new Date());
      return false;
    }

    this.isChecking.set(true);
    this.checkError.set(null);
    try {
      const updateFound = await this.swUpdate.checkForUpdate();
      this.lastChecked.set(new Date());
      return updateFound;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.checkError.set(msg);
      return false;
    } finally {
      this.isChecking.set(false);
    }
  }

  async applyUpdate(): Promise<void> {
    if (!this.swUpdate || !this.swUpdate.isEnabled) {
      this.reloadPage();
      return;
    }

    try {
      await this.swUpdate.activateUpdate();
      this.reloadPage();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.checkError.set(msg);
      // Fallback reload
      this.reloadPage();
    }
  }

  // Performs at most one guarded reload within CHUNK_RECOVERY_COOLDOWN_MS to
  // recover from a stale chunk / unrecoverable service worker state without
  // risking an infinite reload loop when offline.
  async recoverFromStaleAssets(reason: string): Promise<boolean> {
    if (this.isRecovering) {
      return false;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return false;
    }

    const now = Date.now();
    try {
      if (typeof sessionStorage !== 'undefined') {
        const lastAttempt = Number(sessionStorage.getItem(CHUNK_RECOVERY_STORAGE_KEY) || '0');
        if (lastAttempt && now - lastAttempt < CHUNK_RECOVERY_COOLDOWN_MS) {
          return false;
        }
        sessionStorage.setItem(CHUNK_RECOVERY_STORAGE_KEY, String(now));
      }
    } catch {
      // Ignore storage quota / privacy mode errors and proceed once.
    }

    this.isRecovering = true;
    console.warn(`Recovering from stale app bundle (${reason}); reloading latest version.`);

    if (this.swUpdate?.isEnabled) {
      const swTimeoutMs = 3000;
      const withTimeout = <T>(p: Promise<T>): Promise<T | void> =>
        Promise.race([
          p,
          new Promise<void>((resolve) => setTimeout(resolve, swTimeoutMs)),
        ]);
      try {
        await withTimeout(this.swUpdate.checkForUpdate());
      } catch {
        // Ignore check failures and still attempt activation/reload.
      }
      try {
        await withTimeout(this.swUpdate.activateUpdate());
      } catch {
        // Ignore activation errors and fall back to page reload.
      }
    }

    this.reloadPage();
    return true;
  }

  dismissPrompt(): void {
    this.updateDismissed.set(true);
  }

  protected reloadPage(): void {
    if (typeof document !== 'undefined' && document.location) {
      document.location.reload();
    } else if (typeof window !== 'undefined' && window.location) {
      window.location.reload();
    }
  }
}
