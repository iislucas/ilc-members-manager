/* qr-code.component.spec.ts
 *
 * Unit tests for QrCodeComponent and pure QR SVG path / file builders.
 */

import { describe, it, expect } from 'vitest';
import { TestBed } from '@angular/core/testing';
import {
  buildDownloadableQrSvg,
  buildQrSvgPath,
  QrCodeComponent,
} from './qr-code.component';

describe('QrCodeComponent', () => {
  it('encodes URLs into a valid single-path QR SVG matrix', () => {
    const matrix = buildQrSvgPath('https://app.iliqchuan.com/check-in/school/SCH-PARIS');
    expect(matrix).not.toBeNull();
    expect(matrix!.size).toBeGreaterThan(21);
    expect(matrix!.viewBox).toBe(`0 0 ${matrix!.size} ${matrix!.size}`);
    expect(matrix!.pathD).toContain('M');
    expect(matrix!.pathD).toContain('z');

    const svgFile = buildDownloadableQrSvg(matrix!, 'ILC Paris', 'Class Check-In');
    expect(svgFile).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(svgFile).toContain('<title>ILC Paris - Class Check-In</title>');
  });

  it('returns null for empty input', () => {
    expect(buildQrSvgPath('')).toBeNull();
    expect(buildQrSvgPath('   ')).toBeNull();
  });

  it('renders an accessible SVG QR code in the DOM', async () => {
    await TestBed.configureTestingModule({
      imports: [QrCodeComponent],
    }).compileComponents();

    const fixture = TestBed.createComponent(QrCodeComponent);
    fixture.componentRef.setInput('value', 'https://app.iliqchuan.com/check-in/school/SCH-1');
    fixture.componentRef.setInput('label', 'ILC Paris Check-In');
    fixture.detectChanges();

    const svg = fixture.nativeElement.querySelector('svg.qr-svg');
    expect(svg).not.toBeNull();
    expect(svg.getAttribute('aria-label')).toBe('QR code for ILC Paris Check-In');
    const path = svg.querySelector('path');
    expect(path.getAttribute('d').length).toBeGreaterThan(20);
  });
});
