/* event-qr-modal.ts
 *
 * Modal dialog for viewing, copying, and downloading scannable QR codes
 * for an event's public Event Page and Event Registration Page.
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  HostListener,
  input,
  linkedSignal,
  output,
} from '@angular/core';
import { IconComponent } from '../../icons/icon.component';
import { QrCodeComponent } from '../../class-attendance/qr-code/qr-code.component';

export type EventQrTab = 'event' | 'register';

const DEFAULT_PUBLIC_ORIGIN = 'https://app.iliqchuan.com';

// Converts a relative app path into an absolute public URL for QR encoding.
export function toPublicQrUrl(path: string): string {
  const trimmed = (path || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${normalized}`;
  }
  return `${DEFAULT_PUBLIC_ORIGIN}${normalized}`;
}

export function buildEventQrFilename(eventTitle: string, tab: EventQrTab): string {
  const slug = (eventTitle || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  const suffix = tab === 'register' ? 'registration-qr' : 'event-qr';
  return slug ? `${slug}-${suffix}` : `ilc-${suffix}`;
}

@Component({
  selector: 'app-event-qr-modal',
  standalone: true,
  imports: [IconComponent, QrCodeComponent],
  templateUrl: './event-qr-modal.html',
  styleUrl: './event-qr-modal.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class EventQrModalComponent {
  eventTitle = input<string>('Event');
  eventUrl = input<string>('');
  registrationUrl = input<string>('');
  initialTab = input<EventQrTab>('event');

  closed = output<void>();

  resolvedEventUrl = computed(() => toPublicQrUrl(this.eventUrl()));
  resolvedRegistrationUrl = computed(() => toPublicQrUrl(this.registrationUrl()));

  hasBothTabs = computed(
    () => Boolean(this.resolvedEventUrl()) && Boolean(this.resolvedRegistrationUrl()),
  );

  selectedTab = linkedSignal<EventQrTab>(() => {
    const preferred = this.initialTab();
    if (preferred === 'register' && this.resolvedRegistrationUrl()) {
      return 'register';
    }
    if (preferred === 'event' && this.resolvedEventUrl()) {
      return 'event';
    }
    if (this.resolvedEventUrl()) {
      return 'event';
    }
    return 'register';
  });

  activeTab = computed<EventQrTab>(() => {
    const current = this.selectedTab();
    if (current === 'register' && !this.resolvedRegistrationUrl() && this.resolvedEventUrl()) {
      return 'event';
    }
    if (current === 'event' && !this.resolvedEventUrl() && this.resolvedRegistrationUrl()) {
      return 'register';
    }
    return current;
  });

  eventQrLabel = computed(() => `${this.eventTitle() || 'Event'} - Event Page`);
  registrationQrLabel = computed(() => `${this.eventTitle() || 'Event'} - Registration Page`);

  eventQrFilename = computed(() => buildEventQrFilename(this.eventTitle(), 'event'));
  registrationQrFilename = computed(() => buildEventQrFilename(this.eventTitle(), 'register'));

  activeDescription = computed(() =>
    this.activeTab() === 'register'
      ? 'Scan to go directly to the event registration and payment page.'
      : 'Scan to open the public event details, schedule, and location.',
  );

  selectTab(tab: EventQrTab): void {
    this.selectedTab.set(tab);
  }

  close(): void {
    this.closed.emit();
  }

  onBackdropClick(): void {
    this.close();
  }

  onDialogClick(event: MouseEvent): void {
    event.stopPropagation();
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    this.close();
  }
}
