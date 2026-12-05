/* qr-code.component.ts
 *
 * Reusable standalone QR code display component with Copy URL, Download SVG,
 * Download PNG, and Print Poster actions. Renders a declarative vector `<svg>`
 * path directly from the QR module matrix (no innerHTML).
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  signal,
} from '@angular/core';
import QRCode from 'qrcode';
import { IconComponent } from '../../icons/icon.component';

export interface QrMatrixSvg {
  size: number;
  viewBox: string;
  pathD: string;
}

// Encodes a text/URL string into a single SVG path string and viewBox using ISO QR error correction M.
export function buildQrSvgPath(value: string, quietZone = 2): QrMatrixSvg | null {
  const text = (value || '').trim();
  if (!text) return null;
  try {
    const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
    const size = qr.modules.size;
    const data = qr.modules.data;
    const parts: string[] = [];
    for (let y = 0; y < size; y++) {
      let runStart = -1;
      for (let x = 0; x <= size; x++) {
        const isDark = x < size && Boolean(data[y * size + x]);
        if (isDark && runStart === -1) {
          runStart = x;
        } else if (!isDark && runStart !== -1) {
          const runLen = x - runStart;
          parts.push(`M${runStart + quietZone},${y + quietZone}h${runLen}v1h-${runLen}z`);
          runStart = -1;
        }
      }
    }
    const total = size + quietZone * 2;
    return {
      size: total,
      viewBox: `0 0 ${total} ${total}`,
      pathD: parts.join(''),
    };
  } catch (err) {
    console.error('[QrCodeComponent] Failed to encode QR value:', err);
    return null;
  }
}

// Produces a standalone downloadable SVG file string for a QR matrix.
export function buildDownloadableQrSvg(
  matrix: QrMatrixSvg,
  title: string,
  subtitle?: string,
): string {
  const safeTitle = title
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const safeSub = (subtitle || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${matrix.viewBox}" width="512" height="512" shape-rendering="crispEdges">`,
    `<title>${safeTitle}${safeSub ? ' - ' + safeSub : ''}</title>`,
    `<rect width="100%" height="100%" fill="#ffffff"/>`,
    `<path d="${matrix.pathD}" fill="#000000"/>`,
    `</svg>`,
  ].join('\n');
}

@Component({
  selector: 'app-qr-code',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="qr-box" [class.compact]="compact()">
      @if (qrMatrix(); as matrix) {
        <div class="qr-svg-frame" [style.max-width.px]="displaySize()">
          <svg
            [attr.viewBox]="matrix.viewBox"
            role="img"
            [attr.aria-label]="ariaLabel()"
            shape-rendering="crispEdges"
            class="qr-svg"
          >
            <rect width="100%" height="100%" fill="#ffffff" />
            <path [attr.d]="matrix.pathD" fill="#000000" />
          </svg>
        </div>

        @if (showUrl()) {
          <div class="qr-url-row">
            <code class="qr-url-text">{{ value() }}</code>
          </div>
        }

        @if (showActions()) {
          <div class="qr-actions">
            <button type="button" (click)="copyUrl()">
              <app-icon [name]="copied() ? 'check' : 'content_copy'" width="16px" height="16px" />
              <span>{{ copied() ? 'Copied' : 'Copy Link' }}</span>
            </button>
            <button type="button" (click)="downloadSvg()">
              <app-icon name="download" width="16px" height="16px" />
              <span>Download SVG</span>
            </button>
            <button type="button" (click)="downloadPng()">
              <app-icon name="download" width="16px" height="16px" />
              <span>Download PNG</span>
            </button>
            @if (showPrint()) {
              <button type="button" (click)="printPoster()">
                <app-icon name="print" width="16px" height="16px" />
                <span>Print</span>
              </button>
            }
          </div>
        }
      } @else {
        <p class="note">No link available to generate QR code.</p>
      }
    </div>
  `,
  styles: `
    @use "../../../scss_variables" as v;

    .qr-box {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.75rem;
    }

    .qr-box.compact {
      gap: 0.5rem;
    }

    .qr-svg-frame {
      background: #ffffff;
      border: 1px solid v.$border-color-light;
      border-radius: 8px;
      padding: 0.75rem;
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .qr-svg {
      display: block;
      width: 220px;
      height: 220px;
      max-width: 100%;
    }

    .compact .qr-svg {
      width: 160px;
      height: 160px;
    }

    .qr-url-row {
      max-width: 100%;
      overflow-wrap: anywhere;
      text-align: center;
    }

    .qr-url-text {
      font-family: monospace;
      font-size: 0.8rem;
      color: v.$text-secondary;
      background: v.$separator-color;
      padding: 0.25rem 0.5rem;
      border-radius: 4px;
    }

    .qr-actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 0.5rem;

      button {
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
      }
    }

    @media print {
      .qr-actions {
        display: none;
      }
      .qr-svg {
        width: 320px;
        height: 320px;
      }
    }
  `,
})
export class QrCodeComponent {
  value = input.required<string>();
  label = input<string>('Check-in QR code');
  subtitle = input<string>('');
  filename = input<string>('class-checkin-qr');
  displaySize = input<number>(250);
  compact = input<boolean>(false);
  showUrl = input<boolean>(true);
  showActions = input<boolean>(true);
  showPrint = input<boolean>(false);

  copied = signal(false);

  qrMatrix = computed(() => buildQrSvgPath(this.value()));
  ariaLabel = computed(() => `QR code for ${this.label()}`);

  async copyUrl(): Promise<void> {
    const url = this.value();
    if (!url || typeof navigator === 'undefined') return;
    try {
      await navigator.clipboard.writeText(url);
      this.copied.set(true);
      setTimeout(() => this.copied.set(false), 2000);
    } catch {
      // Fallback copy via temporary textarea
      if (typeof document !== 'undefined') {
        const ta = document.createElement('textarea');
        ta.value = url;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        this.copied.set(true);
        setTimeout(() => this.copied.set(false), 2000);
      }
    }
  }

  downloadSvg(): void {
    const matrix = this.qrMatrix();
    if (!matrix || typeof document === 'undefined') return;
    const svg = buildDownloadableQrSvg(matrix, this.label(), this.subtitle());
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    this.triggerDownload(url, `${this.safeFilename()}.svg`);
    URL.revokeObjectURL(url);
  }

  async downloadPng(): Promise<void> {
    const url = this.value();
    if (!url || typeof document === 'undefined') return;
    try {
      const dataUrl = await QRCode.toDataURL(url, {
        width: 512,
        margin: 2,
        errorCorrectionLevel: 'M',
      });
      this.triggerDownload(dataUrl, `${this.safeFilename()}.png`);
    } catch (err) {
      console.error('[QrCodeComponent] Failed to export PNG:', err);
    }
  }

  printPoster(): void {
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  }

  private safeFilename(): string {
    return (
      this.filename()
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'class-checkin-qr'
    );
  }

  private triggerDownload(href: string, filename: string): void {
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }
}
