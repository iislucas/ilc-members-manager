import { ChangeDetectionStrategy, Component, HostListener, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { environment } from '../../environments/environment';
import { FeatureFlagsService } from '../feature-flags.service';
import { RoutingService } from '../routing.service';
import { NavigationTreeService } from '../navigation-tree';
import { AppPathPatterns, Views } from '../app.config';
import { IconComponent } from '../icons/icon.component';

@Component({
  selector: 'app-footer',
  standalone: true,
  imports: [CommonModule, IconComponent],
  templateUrl: './footer.html',
  styleUrls: ['./footer.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FooterComponent {
  readonly adminEmail = environment.adminEmail;
  readonly featureFlags = inject(FeatureFlagsService);
  private routingService: RoutingService<AppPathPatterns> | null = inject(RoutingService, {
    optional: true,
  });
  private navTree = inject(NavigationTreeService, { optional: true });

  readonly supportMenuOpen = signal(false);

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.supportMenuOpen()) {
      this.supportMenuOpen.set(false);
    }
  }

  toggleSupportMenu(): void {
    this.supportMenuOpen.update((open) => !open);
  }

  closeSupportMenu(): void {
    this.supportMenuOpen.set(false);
  }

  supportPageHref(): string {
    return this.routingService?.hrefForView(Views.MySupport) || '/support';
  }

  reportPageIssueHref(): string {
    const currentHref = typeof window !== 'undefined' ? window.location.href : '';
    const rawTitle = (this.navTree?.currentTitle?.() || '').trim();
    const subject =
      rawTitle && rawTitle !== 'Home' && rawTitle !== 'Help & Support'
        ? `Issue with ${rawTitle}`
        : 'Issue with this page';

    if (this.routingService) {
      return this.routingService.hrefForView(Views.MySupport, {
        new: '1',
        page: currentHref,
        subject,
      });
    }
    const params = new URLSearchParams({ new: '1', page: currentHref, subject });
    return `/support?${params.toString()}`;
  }
}
