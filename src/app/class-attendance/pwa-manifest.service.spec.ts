/* pwa-manifest.service.spec.ts
 *
 * Unit tests for PwaManifestService dynamic manifest URL generation and
 * `<link rel="manifest">` swapping for standalone Check-In PWAs.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { PwaManifestService } from './pwa-manifest.service';
import { ClassCalendarOwnerType } from '../../../functions/src/data-model/class-attendance';

describe('PwaManifestService', () => {
  let service: PwaManifestService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(PwaManifestService);
  });

  afterEach(() => {
    service.resetToDefaultManifest();
  });

  it('builds dynamic check-in manifest URLs for hub and calendar pages', () => {
    expect(service.buildCheckInManifestUrl()).toBe('/checkin-manifest.webmanifest');
    expect(
      service.buildCheckInManifestUrl({
        ownerType: ClassCalendarOwnerType.School,
        ownerId: 'SCH-PARIS',
        ownerName: 'ILC Paris',
      }),
    ).toBe(
      '/checkin-manifest.webmanifest?ownerType=school&ownerId=SCH-PARIS&name=ILC+Paris',
    );
  });

  it('updates and resets document manifest link and apple-mobile-web-app-title', () => {
    service.setCheckInManifest({
      ownerType: ClassCalendarOwnerType.School,
      ownerId: 'SCH-PARIS',
      ownerName: 'ILC Paris',
    });

    const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    expect(link?.getAttribute('href')).toContain('/checkin-manifest.webmanifest');
    expect(link?.getAttribute('href')).toContain('ownerId=SCH-PARIS');

    const titleMeta = document.querySelector<HTMLMetaElement>(
      'meta[name="apple-mobile-web-app-title"]',
    );
    expect(titleMeta?.content).toBe('ILC Paris Check-In');

    service.resetToDefaultManifest();
    expect(link?.getAttribute('href')).toBe('manifest.webmanifest');
    expect(titleMeta?.content).toBe('ILC Portal');
  });
});
