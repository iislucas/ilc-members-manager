/* pwa-manifest.service.ts
 *
 * Manages dynamic Web App Manifest swapping and PWA install prompts so that
 * `/check-in`, `/check-in/school/:schoolId`, and `/check-in/instructor/:instructorId`
 * can each be installed by students as a dedicated standalone Check-In PWA.
 */

import { Injectable, signal } from '@angular/core';
import { ClassCalendarOwnerType } from '../../../functions/src/data-model/class-attendance';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

const DEFAULT_MANIFEST_HREF = 'manifest.webmanifest';
const DEFAULT_APP_TITLE = 'ILC Portal';

@Injectable({
  providedIn: 'root',
})
export class PwaManifestService {
  private deferredPrompt: BeforeInstallPromptEvent | null = null;

  readonly canPromptInstall = signal(false);
  readonly isStandalone = signal(false);
  readonly isIosSafari = signal(false);
  readonly installedJustNow = signal(false);

  constructor() {
    if (typeof window === 'undefined') return;

    this.detectEnvironment();

    window.addEventListener('beforeinstallprompt', (event: Event) => {
      event.preventDefault();
      this.deferredPrompt = event as BeforeInstallPromptEvent;
      this.canPromptInstall.set(true);
    });

    window.addEventListener('appinstalled', () => {
      this.deferredPrompt = null;
      this.canPromptInstall.set(false);
      this.installedJustNow.set(true);
      this.isStandalone.set(true);
    });
  }

  private detectEnvironment(): void {
    const standaloneMedia =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches;
    const iosStandalone = Boolean(
      (window.navigator as Navigator & { standalone?: boolean }).standalone,
    );
    this.isStandalone.set(standaloneMedia || iosStandalone);

    const ua = window.navigator.userAgent || '';
    const isIos = /iPad|iPhone|iPod/.test(ua);
    const isSafari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
    this.isIosSafari.set(isIos && isSafari);
  }

  // Builds the dynamic manifest URL handled by the `checkInManifest` Cloud Function.
  buildCheckInManifestUrl(options?: {
    ownerType?: ClassCalendarOwnerType;
    ownerId?: string;
    ownerName?: string;
  }): string {
    const params = new URLSearchParams();
    if (options?.ownerType) params.set('ownerType', options.ownerType);
    if (options?.ownerId) params.set('ownerId', options.ownerId);
    if (options?.ownerName) params.set('name', options.ownerName);
    const qs = params.toString();
    return qs ? `/checkin-manifest.webmanifest?${qs}` : '/checkin-manifest.webmanifest';
  }

  // Points `<link rel="manifest">` and iOS web-app meta tags at a check-in specific manifest.
  setCheckInManifest(options?: {
    ownerType?: ClassCalendarOwnerType;
    ownerId?: string;
    ownerName?: string;
  }): void {
    if (typeof document === 'undefined') return;
    const href = this.buildCheckInManifestUrl(options);
    const appTitle = options?.ownerName
      ? `${options.ownerName} Check-In`
      : 'ILC Class Check-In';

    this.setManifestLinkHref(href);
    this.upsertMetaTag('apple-mobile-web-app-capable', 'yes');
    this.upsertMetaTag('apple-mobile-web-app-title', appTitle.slice(0, 32));
  }

  // Restores the portal's default manifest when navigating away from check-in pages.
  resetToDefaultManifest(): void {
    if (typeof document === 'undefined') return;
    this.setManifestLinkHref(DEFAULT_MANIFEST_HREF);
    this.upsertMetaTag('apple-mobile-web-app-title', DEFAULT_APP_TITLE);
  }

  // Triggers the native browser PWA install prompt when available.
  async promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
    if (!this.deferredPrompt) {
      return 'unavailable';
    }
    try {
      await this.deferredPrompt.prompt();
      const choice = await this.deferredPrompt.userChoice;
      this.deferredPrompt = null;
      this.canPromptInstall.set(false);
      if (choice.outcome === 'accepted') {
        this.installedJustNow.set(true);
      }
      return choice.outcome;
    } catch {
      return 'unavailable';
    }
  }

  private setManifestLinkHref(href: string): void {
    let link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    if (!link) {
      link = document.createElement('link');
      link.rel = 'manifest';
      document.head.appendChild(link);
    }
    if (link.getAttribute('href') !== href) {
      link.setAttribute('href', href);
    }
  }

  private upsertMetaTag(name: string, content: string): void {
    let meta = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = name;
      document.head.appendChild(meta);
    }
    meta.content = content;
  }
}
