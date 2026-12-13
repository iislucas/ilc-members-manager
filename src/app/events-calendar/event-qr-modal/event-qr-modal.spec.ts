/* event-qr-modal.spec.ts */

import { ComponentFixture, TestBed } from '@angular/core/testing';
import {
  buildEventQrFilename,
  EventQrModalComponent,
  toPublicQrUrl,
} from './event-qr-modal';

describe('EventQrModalComponent', () => {
  let fixture: ComponentFixture<EventQrModalComponent>;
  let component: EventQrModalComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [EventQrModalComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(EventQrModalComponent);
    component = fixture.componentInstance;
  });

  it('normalizes relative and absolute URLs for QR codes', () => {
    expect(toPublicQrUrl('/events/abc123')).toBe(`${window.location.origin}/events/abc123`);
    expect(toPublicQrUrl('events/abc123/register')).toBe(
      `${window.location.origin}/events/abc123/register`,
    );
    expect(toPublicQrUrl('https://app.iliqchuan.com/events/abc123')).toBe(
      'https://app.iliqchuan.com/events/abc123',
    );
    expect(toPublicQrUrl('')).toBe('');
  });

  it('builds descriptive slugs for downloaded QR filenames', () => {
    expect(buildEventQrFilename('Cagli Italy May Retreat!', 'event')).toBe(
      'cagli-italy-may-retreat-event-qr',
    );
    expect(buildEventQrFilename('Cagli Italy May Retreat!', 'register')).toBe(
      'cagli-italy-may-retreat-registration-qr',
    );
    expect(buildEventQrFilename('', 'event')).toBe('ilc-event-qr');
  });

  it('renders pill tabs for Event Page and Registration Page and switches active QR code', () => {
    fixture.componentRef.setInput('eventTitle', 'Spring Aikido Seminar');
    fixture.componentRef.setInput('eventUrl', '/events/evt-1');
    fixture.componentRef.setInput('registrationUrl', '/events/evt-1/register');
    fixture.componentRef.setInput('initialTab', 'event');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const tabs = Array.from(el.querySelectorAll('.pill-tabs .pill-tab')) as HTMLButtonElement[];
    expect(tabs.map((t) => t.textContent?.trim())).toEqual(['Event Page', 'Registration Page']);
    expect(tabs[0].classList.contains('active')).toBe(true);
    expect(el.querySelector('.qr-url-text')?.textContent?.trim()).toBe(
      `${window.location.origin}/events/evt-1`,
    );
    expect(el.querySelector('svg.qr-svg path')?.getAttribute('d')).toBeTruthy();

    // Switch to Registration Page pill tab
    tabs[1].click();
    fixture.detectChanges();

    expect(tabs[1].classList.contains('active')).toBe(true);
    expect(el.querySelector('.qr-url-text')?.textContent?.trim()).toBe(
      `${window.location.origin}/events/evt-1/register`,
    );
    expect(el.textContent).toContain('Download SVG');
    expect(el.textContent).toContain('Download PNG');
    expect(el.textContent).toContain('Copy Link');
  });

  it('opens on Registration Page tab when initialTab is register', () => {
    fixture.componentRef.setInput('eventTitle', 'Spring Aikido Seminar');
    fixture.componentRef.setInput('eventUrl', '/events/evt-1');
    fixture.componentRef.setInput('registrationUrl', '/events/evt-1/register');
    fixture.componentRef.setInput('initialTab', 'register');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(component.activeTab()).toBe('register');
    expect(el.querySelector('.qr-url-text')?.textContent?.trim()).toBe(
      `${window.location.origin}/events/evt-1/register`,
    );
  });

  it('hides pill tabs when only Event Page URL is provided', () => {
    fixture.componentRef.setInput('eventTitle', 'Community Practice');
    fixture.componentRef.setInput('eventUrl', '/events/evt-2');
    fixture.componentRef.setInput('registrationUrl', '');
    fixture.componentRef.setInput('initialTab', 'event');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.pill-tabs')).toBeNull();
    expect(el.querySelector('h3')?.textContent?.trim()).toBe('Event QR Code');
    expect(el.querySelector('.qr-url-text')?.textContent?.trim()).toBe(
      `${window.location.origin}/events/evt-2`,
    );
  });

  it('emits closed on close button, backdrop click, and Escape key', () => {
    fixture.componentRef.setInput('eventTitle', 'Spring Seminar');
    fixture.componentRef.setInput('eventUrl', '/events/evt-1');
    fixture.detectChanges();

    const closedSpy = vi.fn();
    component.closed.subscribe(closedSpy);

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.modal-header button') as HTMLButtonElement).click();
    expect(closedSpy).toHaveBeenCalledTimes(1);

    (el.querySelector('.modal-dialog') as HTMLElement).click();
    expect(closedSpy).toHaveBeenCalledTimes(1);

    (el.querySelector('.modal-backdrop') as HTMLElement).click();
    expect(closedSpy).toHaveBeenCalledTimes(2);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(closedSpy).toHaveBeenCalledTimes(3);
  });
});
