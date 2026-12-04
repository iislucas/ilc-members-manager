import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { FooterComponent } from './footer';
import { FeatureFlagsService } from '../feature-flags.service';
import { RoutingService } from '../routing.service';
import { NavigationTreeService } from '../navigation-tree';
import { Views } from '../app.config';

describe('FooterComponent', () => {
  let fixture: ComponentFixture<FooterComponent>;
  let component: FooterComponent;
  let supportEnabledSignal: ReturnType<typeof signal<boolean>>;
  let currentTitleSignal: ReturnType<typeof signal<string>>;

  beforeEach(async () => {
    supportEnabledSignal = signal(true);
    currentTitleSignal = signal('Video on Demand');

    await TestBed.configureTestingModule({
      imports: [FooterComponent],
      providers: [
        {
          provide: FeatureFlagsService,
          useValue: {
            supportChatEnabled: supportEnabledSignal,
            supportChatRollout: signal({ icon: 'fishfood', label: 'Fishfood' }),
          },
        },
        {
          provide: RoutingService,
          useValue: {
            hrefForView: vi.fn((view: Views, params?: Record<string, string>) => {
              if (view === Views.MySupport && params) {
                const qs = new URLSearchParams(params).toString();
                return `/support?${qs}`;
              }
              return '/support';
            }),
          },
        },
        {
          provide: NavigationTreeService,
          useValue: { currentTitle: currentTitleSignal },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(FooterComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('opens the bottom Support pop-up menu with all 3 entries when enabled', () => {
    const el = fixture.nativeElement as HTMLElement;
    const trigger = el.querySelector('.footer-support-trigger') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    expect(el.querySelector('.support-popup-menu')).toBeNull();

    trigger.click();
    fixture.detectChanges();

    const menu = el.querySelector('.support-popup-menu') as HTMLElement;
    expect(menu).toBeTruthy();
    const items = Array.from(menu.querySelectorAll('.menu-item')).map((i) =>
      (i.textContent || '').trim(),
    );
    expect(items).toEqual([
      'I have an issue with this page',
      'Go to the support page',
      `Email: ${component.adminEmail}`,
    ]);

    const issueLink = menu.querySelectorAll('a.menu-item')[0] as HTMLAnchorElement;
    expect(issueLink.getAttribute('href')).toContain('/support?');
    expect(issueLink.getAttribute('href')).toContain('new=1');
    expect(issueLink.getAttribute('href')).toContain('Issue+with+Video+on+Demand');

    const emailLink = menu.querySelector('a.support-email-item') as HTMLAnchorElement;
    expect(emailLink.getAttribute('href')).toBe(`mailto:${component.adminEmail}`);
  });

  it('falls back to plain Contact email link when supportChat feature is disabled', () => {
    supportEnabledSignal.set(false);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.footer-support-trigger')).toBeNull();
    expect(el.textContent).toContain(`Contact: ${component.adminEmail}`);
  });
});
