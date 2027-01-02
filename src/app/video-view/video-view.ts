/* video-view.ts
 *
 * Dedicated Video on Demand (VOD) watch and detail page.
 *
 * Features:
 * - Entitlement-gated playback session resolution
 * - Seamless integration with <app-video-player> for authorized sessions
 * - Informative lock screen with contextual purchase/subscription actions
 * - Resume playback from last saved timestamp
 * - Chapters navigation list
 * - Instructor details with link to instructor profile
 * - Related video recommendations
 */

import {
  Component,
  OnInit,
  inject,
  signal,
  computed,
  effect,
  output,
  ViewChild,
  ChangeDetectionStrategy,
} from '@angular/core';
import {
  VideoItem,
  VideoSeries,
  VideoInstructorRef,
  groupVideosIntoSeries,
  findSeriesForVideo,
  isVideoGrantActive,
  VodAccessTier,
  VodPlaybackSource,
  VodPreferredPlaybackSource,
  VodStatus,
  VideoProgress,
  VideoTimeRange,
  VideoGrant,
  VideoGrantKind,
  getVideoInstructors,
  formatVideoInstructorNames,
} from '../../../functions/src/data-model/vod';
import { MailSendingStatus } from '../../../functions/src/data-model/mail';
import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService } from '../firebase-state.service';
import { AppPathPatterns, Views } from '../app.config';
import { RoutingService } from '../routing.service';
import { StripeService } from '../stripe.service';
import { VideoPlayerComponent, StreamingStats } from '../video-player/video-player';
import { VideoTimeRangesComponent } from '../video-time-ranges/video-time-ranges';
import { IconComponent, IconName } from '../icons/icon.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import { VodOfflineStorageService } from '../vod-offline-storage.service';

export interface PlaybackSessionState {
  authorized: boolean;
  manifestUrl?: string;
  playbackSource?: VodPlaybackSource;
  hasBunnyStream?: boolean;
  bunnyStatus?: VodStatus;
  title?: string;
  durationSeconds?: number;
  reason?:
    | 'unauthenticated'
    | 'subscription_required'
    | 'instructor_required'
    | 'class_sub_required'
    | 'purchase_required';
  priceCents?: number;
  stripePriceId?: string;
  seriesId?: string;
  seriesTitle?: string;
  seriesPriceCents?: number;
  seriesStripePriceId?: string;
  trailerVideoId?: string;
  trailerManifestUrl?: string;
}

@Component({
  selector: 'app-video-view',
  standalone: true,
  imports: [VideoPlayerComponent, VideoTimeRangesComponent, IconComponent, SpinnerComponent],
  templateUrl: './video-view.html',
  styleUrl: './video-view.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class VideoViewComponent implements OnInit {
  public dataService = inject(DataManagerService);
  public firebaseState = inject(FirebaseStateService);
  public routingService: RoutingService<AppPathPatterns> = inject(RoutingService);
  public stripeService = inject(StripeService);
  public offlineStorage = inject(VodOfflineStorageService);

  readonly Views = Views;
  readonly VodPlaybackSource = VodPlaybackSource;

  private viewSignals = this.routingService.signals[Views.VideoView];

  // Path Variable
  videoId = computed(() => this.viewSignals.pathVars.videoId());

  // Admin Controls
  isAdmin = computed(() => this.firebaseState.isAdmin());
  adminMenuOpen = signal<boolean>(false);

  seriesIdForAdmin = computed<string | null>(() => {
    const v = this.video();
    if (!v) return null;
    return findSeriesForVideo(this.dataService.getVideoSeriesList(), v)?.seriesId ?? null;
  });

  // Outputs
  public titleLoaded = output<string>();

  // State Signals
  video = signal<VideoItem | null>(null);
  trailerVideo = signal<VideoItem | null>(null);
  sessionState = signal<PlaybackSessionState | null>(null);
  trailerSessionState = signal<PlaybackSessionState | null>(null);
  isPlayingTrailer = signal(false);
  isLoading = signal(true);
  isPurchasing = signal(false);
  initialPositionSeconds = signal(0);
  errorMessage = signal<string | null>(null);
  purchaseError = signal<string | null>(null);
  purchaseSuccessDismissed = signal<boolean>(false);

  // Admin Bunny Stream Canary Switcher State
  isSwitchingPlaybackSource = signal<boolean>(false);
  playbackSourceSwitchError = signal<string | null>(null);

  activePlaybackSource = computed<VodPlaybackSource>(
    () => this.sessionState()?.playbackSource || VodPlaybackSource.Firebase,
  );

  showAdminPlaybackSourceBar = computed(() =>
    Boolean(
      this.isAdmin() &&
      !this.isPlayingTrailer() &&
      this.sessionState()?.authorized &&
      this.sessionState()?.hasBunnyStream,
    ),
  );

  isBunnyReady = computed(() => {
    const status = this.sessionState()?.bunnyStatus ?? this.video()?.bunnyStatus;
    return status === VodStatus.Ready;
  });

  isSignedIn = computed(() => Boolean(this.firebaseState.user()));
  showPurchaseSuccessBanner = computed(
    () =>
      !this.purchaseSuccessDismissed() &&
      this.viewSignals.urlParams?.purchase_success?.() === 'true',
  );

  // Gifting State
  isGiftPurchase = signal<boolean>(false);
  giftRecipientEmail = signal<string>('');
  giftRecipientName = signal<string>('');
  giftMessage = signal<string>('');
  giftValidationError = signal<string | null>(null);
  isGiftModalOpen = signal<boolean>(false);
  giftModalTarget = signal<'video' | 'series'>('video');

  isMailOff = computed(() => {
    return this.dataService.mailSettings().status === MailSendingStatus.Off;
  });

  // Time-ranges & Repeat Loop State
  currentPlayerTime = signal<number>(0);
  activeLoopRange = signal<{ startSeconds: number; endSeconds: number; name?: string } | null>(null);

  // Streaming Diagnostics
  streamingStats = signal<StreamingStats | null>(null);
  showDebugDetails = signal(false);

  // Computed Active Video & Manifest
  hasTrailer = computed(() => {
    const v = this.video();
    const s = this.sessionState();
    return Boolean(v?.trailerVideoId || v?.trailerUrl || s?.trailerVideoId || s?.trailerManifestUrl);
  });

  activeManifestUrl = computed(() => {
    if (this.isPlayingTrailer()) {
      return (
        this.trailerSessionState()?.manifestUrl ||
        this.sessionState()?.trailerManifestUrl ||
        this.trailerVideo()?.manifestUrl ||
        ''
      );
    }
    return this.sessionState()?.manifestUrl || '';
  });

  activeVideoData = computed<VideoItem | null>(() => {
    if (this.isPlayingTrailer() && this.trailerVideo()) {
      return this.trailerVideo();
    }
    return this.video();
  });

  activePosterUrl = computed(() => {
    if (this.isPlayingTrailer() && this.trailerVideo()?.thumbnailUrl) {
      return this.trailerVideo()!.thumbnailUrl;
    }
    return this.video()?.thumbnailUrl || '';
  });

  canStreamActiveVideo = computed(() => {
    if (this.isPlayingTrailer()) {
      return Boolean(this.activeManifestUrl());
    }
    return Boolean(this.sessionState()?.authorized && this.sessionState()?.manifestUrl);
  });

  // Series & Episode Navigation
  series = computed<VideoSeries | null>(() => {
    const v = this.video();
    if (!v) return null;

    const allVideos = this.dataService.videos.entries();
    const { seriesList } = groupVideosIntoSeries(allVideos.filter((item) => item.isPublished && !item.isTrailer));

    const matchedSeries = seriesList.find(
      (s) =>
        s.videos.some((item) => item.docId === v.docId) ||
        (Boolean(v.seriesId) && s.seriesId === v.seriesId) ||
        (Boolean(v.forVodPageId) && s.seriesId === v.forVodPageId),
    );

    if (!matchedSeries || matchedSeries.videos.length <= 1) return null;
    return matchedSeries;
  });

  currentEpisodeIndex = computed<number>(() => {
    const s = this.series();
    const v = this.video();
    if (!s || !v) return 0;
    const idx = s.videos.findIndex((item) => item.docId === v.docId);
    return idx >= 0 ? idx : 0;
  });

  previousEpisode = computed<VideoItem | null>(() => {
    const s = this.series();
    const idx = this.currentEpisodeIndex();
    if (!s || idx <= 0) return null;
    return s.videos[idx - 1] || null;
  });

  nextEpisode = computed<VideoItem | null>(() => {
    const s = this.series();
    const idx = this.currentEpisodeIndex();
    if (!s || idx >= s.videos.length - 1) return null;
    return s.videos[idx + 1] || null;
  });

  // Related Videos
  relatedVideos = computed<VideoItem[]>(() => {
    const curr = this.video();
    if (!curr) return [];
    return this.dataService.videos
      .entries()
      .filter((v) => v.isPublished && !v.isTrailer && v.docId !== curr.docId)
      .slice(0, 4);
  });

  // Gifting Computeds
  activeVideoGrant = computed<VideoGrant | null>(() => {
    const v = this.video();
    if (!v) return null;
    const grants = this.dataService.myVideoGrants.entries();
    return (
      grants.find(
        (g) =>
          isVideoGrantActive(g) &&
          (g.videoId === v.docId || (Boolean(v.seriesId) && g.videoId === v.seriesId)),
      ) || null
    );
  });

  giftProvenance = computed<{ from: string; message?: string } | null>(() => {
    const grant = this.activeVideoGrant();
    // Only gifts count: older admin grants also recorded the admin as "giver",
    // but those were access grants, not gifts.
    if (!grant || grant.grantKind !== VideoGrantKind.GiftPurchase) return null;
    const from = grant.giftedByName || grant.giftedByEmail || 'A friend';
    return {
      from,
      message: grant.giftMessage,
    };
  });

  canGiftVideo = computed(() => {
    const v = this.video();
    if (!v) return false;
    const s = this.series();
    // Do not offer single-episode gifting when the episode is priced at or above the full series bundle.
    if (s?.priceCents && s.priceCents > 0 && (!v.priceCents || v.priceCents >= s.priceCents)) {
      return false;
    }
    const session = this.sessionState();
    return Boolean(
      this.isBuyable(v) &&
      (session?.stripePriceId || v.stripePriceId || (v.priceCents && v.priceCents > 0)),
    );
  });

  canGiftSeries = computed(() => {
    const s = this.series();
    if (!s) return false;
    const session = this.sessionState();
    const v = this.video();
    return Boolean(
      s.stripePriceId ||
      session?.seriesStripePriceId ||
      v?.seriesStripePriceId ||
      (s.priceCents && s.priceCents > 0) ||
      (v?.seriesPriceCents && v.seriesPriceCents > 0),
    );
  });

  private lastLoadedVideoId: string | null = null;

  constructor() {
    effect(() => {
      const id = this.videoId();
      if (id && id !== this.lastLoadedVideoId) {
        this.lastLoadedVideoId = id;
        this.loadVideo(id);
      } else if (!id) {
        this.lastLoadedVideoId = null;
        this.errorMessage.set('No video ID provided.');
        this.titleLoaded.emit('Video Not Found');
        this.isLoading.set(false);
      }
    });
  }

  async ngOnInit(): Promise<void> {
    const id = this.videoId();
    if (id && id !== this.lastLoadedVideoId) {
      this.lastLoadedVideoId = id;
      await this.loadVideo(id);
    }
  }

  async loadVideo(id: string): Promise<void> {
    this.isLoading.set(true);
    this.errorMessage.set(null);
    this.purchaseError.set(null);
    this.trailerVideo.set(null);
    this.trailerSessionState.set(null);
    this.initialPositionSeconds.set(0);
    this.currentPlayerTime.set(0);
    this.activeLoopRange.set(null);
    this.streamingStats.set(null);
    this.adminMenuOpen.set(false);
    this.isGiftPurchase.set(false);
    this.isGiftModalOpen.set(false);
    this.giftValidationError.set(null);
    this.isSwitchingPlaybackSource.set(false);
    this.playbackSourceSwitchError.set(null);

    const rawUrlSource = this.viewSignals.urlParams.source();
    const initialSource: VodPreferredPlaybackSource =
      rawUrlSource === VodPreferredPlaybackSource.Bunny
        ? VodPreferredPlaybackSource.Bunny
        : rawUrlSource === VodPreferredPlaybackSource.Firebase
          ? VodPreferredPlaybackSource.Firebase
          : VodPreferredPlaybackSource.Auto;

    // Scroll back to top when switching videos
    if (typeof window !== 'undefined') {
      window.scrollTo(0, 0);
    }

    try {
      // 1. Fetch Video Metadata
      const videoData = await this.dataService.getVideoById(id);
      if (this.videoId() !== id) return;
      if (!videoData) {
        this.errorMessage.set('Video not found in catalog.');
        this.titleLoaded.emit('Video Not Found');
        this.isLoading.set(false);
        return;
      }
      this.video.set(videoData);
      this.titleLoaded.emit(videoData.title);

      // 2. Fetch Saved Progress
      try {
        const savedProgress = await this.dataService.getVideoProgress(id);
        if (this.videoId() !== id) return;
        if (
          savedProgress &&
          !savedProgress.completed &&
          savedProgress.lastPositionSeconds > 5
        ) {
          this.initialPositionSeconds.set(savedProgress.lastPositionSeconds);
        }
      } catch {
        // Progress lookup is optional
      }

      // 3. Request Playback Session
      const session =
        initialSource !== VodPreferredPlaybackSource.Auto
          ? await this.dataService.getVideoPlaybackSession(id, initialSource)
          : await this.dataService.getVideoPlaybackSession(id);
      if (this.videoId() !== id) return;
      this.sessionState.set(session);

      // 4. Load Trailer Metadata & Session if present
      const trailerId = videoData.trailerVideoId || session.trailerVideoId;
      if (trailerId) {
        try {
          const [tVideo, tSession] = await Promise.all([
            this.dataService.getVideoById(trailerId),
            this.dataService.getVideoPlaybackSession(trailerId),
          ]);
          if (this.videoId() !== id) return;
          this.trailerVideo.set(tVideo);
          this.trailerSessionState.set(tSession);
        } catch (tErr) {
          console.warn('Could not load trailer session:', tErr);
        }
      }

      // 5. Initial Playback State
      if (!session.authorized && (trailerId || session.trailerManifestUrl)) {
        this.isPlayingTrailer.set(true);
      } else {
        this.isPlayingTrailer.set(false);
      }
    } catch (err: any) {
      if (this.videoId() !== id) return;
      console.error('Failed to load video or playback session:', err);
      this.errorMessage.set(
        err.message || 'Could not load video playback session.',
      );
      this.titleLoaded.emit('Error Loading Video');
    } finally {
      if (this.videoId() === id) {
        this.isLoading.set(false);
      }
    }
  }

  // Admin-only canary A/B playback source switcher (`bunny` vs `firebase`).
  // Keeps current playback position and re-fetches a signed session without
  // affecting any regular users.
  async switchPlaybackSource(source: VodPlaybackSource): Promise<void> {
    const v = this.video();
    if (
      !v ||
      !this.isAdmin() ||
      this.isSwitchingPlaybackSource() ||
      source === this.activePlaybackSource()
    ) {
      return;
    }

    const preferred =
      source === VodPlaybackSource.Bunny
        ? VodPreferredPlaybackSource.Bunny
        : VodPreferredPlaybackSource.Firebase;

    this.isSwitchingPlaybackSource.set(true);
    this.playbackSourceSwitchError.set(null);
    const liveTime = this.videoPlayer?.currentTime() || this.currentPlayerTime();
    if (liveTime > 0) {
      this.initialPositionSeconds.set(liveTime);
    }

    try {
      const session = await this.dataService.getVideoPlaybackSession(v.docId, preferred);
      if (this.videoId() !== v.docId) return;
      this.sessionState.set(session);
      this.streamingStats.set(null);
    } catch (err: unknown) {
      if (this.videoId() !== v.docId) return;
      console.error('Failed to switch playback source:', err);
      this.playbackSourceSwitchError.set(
        err instanceof Error ? err.message : 'Failed to switch playback source.',
      );
    } finally {
      if (this.videoId() === v.docId) {
        this.isSwitchingPlaybackSource.set(false);
      }
    }
  }

  playTrailer(): void {
    this.isPlayingTrailer.set(true);
  }

  playFullVideo(): void {
    this.isPlayingTrailer.set(false);
  }

  onTimeUpdated(currentSeconds: number): void {
    this.currentPlayerTime.set(currentSeconds);
    const v = this.video();
    if (!v) return;
    this.dataService
      .saveVideoProgress(v.docId, currentSeconds, v.durationSeconds, false)
      .catch((err) => console.warn('Could not sync video progress:', err));
  }

  onPlayTimeRange(event: { range: VideoTimeRange; loop: boolean }): void {
    if (this.videoPlayer) {
      this.videoPlayer.seek(event.range.startSeconds);
    }
    if (event.loop) {
      this.activeLoopRange.set({
        startSeconds: event.range.startSeconds,
        endSeconds: event.range.endSeconds,
        name: event.range.name,
      });
    } else {
      this.activeLoopRange.set(null);
    }
  }

  onStopLoop(): void {
    this.activeLoopRange.set(null);
  }

  onVideoCompleted(): void {
    const v = this.video();
    if (!v) return;
    this.dataService
      .saveVideoProgress(v.docId, v.durationSeconds, v.durationSeconds, true)
      .catch((err) => console.warn('Could not sync video completion:', err));
  }

  openGiftModal(target: 'video' | 'series' = 'video'): void {
    this.giftModalTarget.set(target);
    this.giftValidationError.set(null);
    this.isGiftModalOpen.set(true);
  }

  closeGiftModal(): void {
    this.isGiftModalOpen.set(false);
    this.giftValidationError.set(null);
  }

  toggleGiftPurchase(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.isGiftPurchase.set(checked);
    if (!checked) {
      this.giftValidationError.set(null);
    }
  }

  async startGiftModalPurchase(): Promise<void> {
    if (this.giftModalTarget() === 'series') {
      await this.startSeriesPurchase(true);
    } else {
      await this.startPurchase(true);
    }
  }

  async startPurchase(asGift = false): Promise<void> {
    if (this.isPurchasing()) return;
    this.purchaseError.set(null);

    const v = this.video();
    if (!v || (!this.isBuyable(v) && !(v.priceCents && v.priceCents > 0))) {
      this.purchaseError.set('This video is not currently available for individual purchase.');
      return;
    }

    const isGiftEffective = asGift || this.isGiftPurchase();
    if (isGiftEffective) {
      const email = this.giftRecipientEmail().trim();
      if (!email || !email.includes('@')) {
        this.giftValidationError.set('Please enter a valid recipient email address.');
        return;
      }
    }
    this.giftValidationError.set(null);

    this.isPurchasing.set(true);
    try {
      const origin = window.location.origin;
      const checkout = await this.stripeService.createVodCheckoutSession({
        videoId: v.docId,
        origin,
        isGift: isGiftEffective,
        recipientEmail: isGiftEffective ? this.giftRecipientEmail().trim() : undefined,
        recipientName:
          isGiftEffective && this.giftRecipientName().trim()
            ? this.giftRecipientName().trim()
            : undefined,
        giftMessage:
          isGiftEffective && this.giftMessage().trim()
            ? this.giftMessage().trim()
            : undefined,
        successUrl: `${origin}/videos/${v.docId}?purchase_success=true`,
        cancelUrl: `${origin}/videos/${v.docId}`,
      });
      if (checkout.checkoutUrl) {
        window.location.href = checkout.checkoutUrl;
      } else {
        const msg = 'Could not initialize checkout. Please try again.';
        if (isGiftEffective) {
          this.giftValidationError.set(msg);
        } else {
          this.purchaseError.set(msg);
        }
      }
    } catch (err: unknown) {
      console.error('Purchase error:', err);
      const message =
        err instanceof Error && err.message ? err.message : 'Payment initiation failed.';
      if (isGiftEffective) {
        this.giftValidationError.set(message);
      } else {
        this.purchaseError.set(message);
      }
    } finally {
      this.isPurchasing.set(false);
    }
  }

  async startSeriesPurchase(asGift = false): Promise<void> {
    if (this.isPurchasing()) return;
    this.purchaseError.set(null);

    const s = this.series();
    const v = this.video();
    if (!s || (!s.priceCents && !(v?.seriesPriceCents && v.seriesPriceCents > 0))) {
      this.purchaseError.set('This series is not currently available for purchase.');
      return;
    }

    const isGiftEffective = asGift || this.isGiftPurchase();
    if (isGiftEffective) {
      const email = this.giftRecipientEmail().trim();
      if (!email || !email.includes('@')) {
        this.giftValidationError.set('Please enter a valid recipient email address.');
        return;
      }
    }
    this.giftValidationError.set(null);

    this.isPurchasing.set(true);
    try {
      const origin = window.location.origin;
      const checkout = await this.stripeService.createVodCheckoutSession({
        seriesId: s.seriesId,
        videoId: v?.docId || undefined,
        origin,
        isGift: isGiftEffective,
        recipientEmail: isGiftEffective ? this.giftRecipientEmail().trim() : undefined,
        recipientName:
          isGiftEffective && this.giftRecipientName().trim()
            ? this.giftRecipientName().trim()
            : undefined,
        giftMessage:
          isGiftEffective && this.giftMessage().trim()
            ? this.giftMessage().trim()
            : undefined,
        successUrl: `${origin}/videos/${v?.docId || ''}?purchase_success=true`,
        cancelUrl: `${origin}/videos/${v?.docId || ''}`,
      });
      if (checkout.checkoutUrl) {
        window.location.href = checkout.checkoutUrl;
      } else {
        const msg = 'Could not initialize checkout. Please try again.';
        if (isGiftEffective) {
          this.giftValidationError.set(msg);
        } else {
          this.purchaseError.set(msg);
        }
      }
    } catch (err: unknown) {
      console.error('Series purchase error:', err);
      const message =
        err instanceof Error && err.message ? err.message : 'Payment initiation failed.';
      if (isGiftEffective) {
        this.giftValidationError.set(message);
      } else {
        this.purchaseError.set(message);
      }
    } finally {
      this.isPurchasing.set(false);
    }
  }

  getAccessSummary(video: VideoItem): string {
    const tiers = Array.isArray(video.accessTiers) && video.accessTiers.length > 0
      ? video.accessTiers
      : (video.accessTier ? [video.accessTier] : [VodAccessTier.MembersOnly]);

    const labels: string[] = [];
    if (tiers.includes(VodAccessTier.Public)) labels.push('Free / Public');
    if (tiers.includes(VodAccessTier.MembersOnly)) labels.push('Members');
    if (tiers.includes(VodAccessTier.InstructorsOnly)) labels.push('Instructors');
    if (tiers.includes(VodAccessTier.ClassVideoSubscribers)) labels.push('Class Subscribers');

    const isBuyable = Boolean(
      video.isBuyable ||
      tiers.includes(VodAccessTier.DirectPurchase) ||
      (video.priceCents && video.priceCents > 0),
    );
    if (isBuyable) {
      const priceStr = video.priceCents ? `$${(video.priceCents / 100).toFixed(2)}` : 'Paid';
      labels.push(`Buy (${priceStr})`);
    }

    return labels.length > 0 ? labels.join(' • ') : 'Members Only';
  }

  isBuyable(video: VideoItem): boolean {
    const tiers = Array.isArray(video.accessTiers) && video.accessTiers.length > 0
      ? video.accessTiers
      : (video.accessTier ? [video.accessTier] : [VodAccessTier.MembersOnly]);
    return Boolean(
      video.isBuyable ||
      tiers.includes(VodAccessTier.DirectPurchase) ||
      (video.priceCents && video.priceCents > 0),
    );
  }

  formatDuration(seconds: number): string {
    if (!seconds || seconds <= 0) return '0 min';
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    if (hrs > 0) {
      return `${hrs}h ${mins}m`;
    }
    return `${mins}m`;
  }

  toggleAdminMenu(): void {
    this.adminMenuOpen.update((open) => !open);
  }

  closeAdminMenu(): void {
    this.adminMenuOpen.set(false);
  }

  getVideoHref(video: VideoItem): string {
    return this.routingService.hrefForView(Views.VideoView, {
      videoId: video.docId,
    });
  }

  isClassLibraryVideo = computed(() => {
    const v = this.video();
    if (!v) return false;
    return (
      v.accessTier === VodAccessTier.ClassVideoSubscribers ||
      (Array.isArray(v.accessTiers) && v.accessTiers.includes(VodAccessTier.ClassVideoSubscribers))
    );
  });

  getCatalogHref(): string {
    if (this.isClassLibraryVideo()) {
      return this.routingService.hrefForView(Views.ClassVideoLibrary);
    }
    return this.routingService.hrefForView(Views.Videos);
  }

  getCatalogLabel(): string {
    if (this.isClassLibraryVideo()) {
      return 'Back to Class Video Library';
    }
    return 'Back to Video Catalog';
  }

  getLoginHref(): string {
    const id = this.videoId();
    return id
      ? this.routingService.hrefForView(Views.Login, { returnUrl: `/videos/${id}` })
      : this.routingService.hrefForView(Views.Login);
  }

  getMembershipHref(): string {
    if (this.isClassLibraryVideo()) {
      return this.routingService.hrefForView(Views.ClassVideoLibraryPurchase);
    }
    return this.routingService.hrefForView(Views.MyOrders, {});
  }

  getAccessTierChips(video: VideoItem): { label: string; icon: IconName }[] {
    const tiers = Array.isArray(video.accessTiers) && video.accessTiers.length > 0
      ? video.accessTiers
      : (video.accessTier ? [video.accessTier] : [VodAccessTier.MembersOnly]);

    const chips: { label: string; icon: IconName }[] = [];
    if (tiers.includes(VodAccessTier.Public)) {
      chips.push({ label: 'Public (Free)', icon: 'public' });
    }
    if (tiers.includes(VodAccessTier.MembersOnly)) {
      chips.push({ label: 'Members Only', icon: 'person' });
    }
    if (tiers.includes(VodAccessTier.InstructorsOnly)) {
      chips.push({ label: 'Instructors Only', icon: 'military_tech' });
    }
    if (tiers.includes(VodAccessTier.ClassVideoSubscribers)) {
      chips.push({ label: 'Class Subscribers', icon: 'video_library' });
    }

    const isBuyable = Boolean(
      video.isBuyable ||
      tiers.includes(VodAccessTier.DirectPurchase) ||
      (video.priceCents && video.priceCents > 0),
    );
    if (isBuyable) {
      const priceStr = video.priceCents ? `$${(video.priceCents / 100).toFixed(2)}` : 'Paid';
      chips.push({ label: `Direct Buy (${priceStr})`, icon: 'shopping_cart' });
    }

    if (chips.length === 0) {
      chips.push({ label: 'Members Only', icon: 'person' });
    }
    return chips;
  }

  @ViewChild(VideoPlayerComponent) videoPlayer?: VideoPlayerComponent;

  getVideoResolutions(video: VideoItem): string[] {
    if (
      this.activePlaybackSource() === VodPlaybackSource.Bunny &&
      video.bunnyResolutions &&
      video.bunnyResolutions.length > 0
    ) {
      return video.bunnyResolutions;
    }
    if (video.resolutions && video.resolutions.length > 0) {
      return video.resolutions;
    }
    return ['1080p', '720p', '480p', '360p'];
  }

  isQualityActive(res: string): boolean {
    const stats = this.streamingStats();
    if (!stats) return false;
    const active = (stats.activeQualityLabel || stats.currentResolution || '').toLowerCase().replace(/[^0-9a-z]/g, '');
    const target = res.toLowerCase().replace(/[^0-9a-z]/g, '');
    return active.includes(target);
  }

  onQualitySelected(res: string): void {
    this.videoPlayer?.selectQualityByLabel(res);
  }

  getResolutionSizeEstimate(res: string): string {
    const stats = this.streamingStats();
    if (stats?.resolutionLadder && stats.resolutionLadder.length > 0) {
      const cleaned = res.toLowerCase().replace(/[^0-9a-z]/g, '');
      const match = stats.resolutionLadder.find((lvl) => {
        const lvlCleaned = lvl.label.toLowerCase().replace(/[^0-9a-z]/g, '');
        return lvlCleaned === cleaned || (lvl.height > 0 && `${lvl.height}p` === cleaned);
      });
      if (match && match.estimatedSizeBytes > 0) {
        return `~${this.formatBytes(match.estimatedSizeBytes)}`;
      }
    }

    const dur = this.video()?.durationSeconds || stats?.duration || 0;
    if (!dur || dur <= 0) return '';
    const h = parseInt(res.replace(/[^0-9]/g, ''), 10) || 0;
    let bitrateBps = 2400000;
    if (h >= 2160) bitrateBps = 12000000;
    else if (h >= 1080) bitrateBps = 4800000;
    else if (h >= 720) bitrateBps = 2400000;
    else if (h >= 480) bitrateBps = 1200000;
    else if (h >= 360) bitrateBps = 800000;
    else if (h > 0) bitrateBps = 500000;

    return `~${this.formatBytes(Math.round(dur * (bitrateBps / 8)))}`;
  }

  getTagTooltip(tag: string): string {
    const meta = this.dataService.getTagMeta(tag);
    if (meta && meta.description) {
      return `#${tag}: ${meta.description}`;
    }
    return `Filter catalog by #${tag}`;
  }

  getCatalogHrefForTag(tag: string): string {
    return `${this.getCatalogHref()}?tag=${encodeURIComponent(tag)}`;
  }

  formatBytes(bytes: number): string {
    if (!bytes || bytes <= 0 || isNaN(bytes)) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    const val = bytes / Math.pow(1024, i);
    return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i] || 'B'}`;
  }

  videoInstructors = computed<VideoInstructorRef[]>(() => getVideoInstructors(this.video()));

  getInstructorHref(): string {
    const first = this.videoInstructors()[0];
    return first ? this.getInstructorHrefFor(first) : '#';
  }

  getInstructorHrefFor(inst: VideoInstructorRef): string {
    if (!inst || (!inst.memberDocId && !inst.instructorId)) return '#';
    return this.routingService.hrefForView(Views.InstructorView, {
      instructorId: inst.instructorId || inst.memberDocId,
    });
  }

  formatVideoInstructors(video: VideoItem): string {
    return formatVideoInstructorNames(video);
  }

  async toggleSaveOffline(video: VideoItem): Promise<void> {
    if (this.offlineStorage.isVideoSavedOffline(video.docId)) {
      await this.offlineStorage.removeVideoFromOffline(video.docId);
    } else {
      const url = this.sessionState()?.manifestUrl || video.manifestUrl;
      await this.offlineStorage.makeVideoAvailableOffline(video, url);
    }
  }

  cancelOfflineDownload(videoId: string): void {
    this.offlineStorage.cancelOfflineDownload(videoId);
  }

  async clearAllDeviceCache(): Promise<void> {
    await this.offlineStorage.clearAllCache();
  }

  formatVideoDate(video: VideoItem): string {
    const raw = video.recordedDate || video.createdAt || video.publishedAt || '';
    if (!raw) return '';
    const dateStr = raw.split('T')[0];
    const parts = dateStr.split('-');
    if (parts.length === 3) {
      const year = parseInt(parts[0], 10);
      const month = parseInt(parts[1], 10) - 1;
      const day = parseInt(parts[2], 10);
      const d = new Date(year, month, day);
      if (!isNaN(d.getTime())) {
        return d.toLocaleDateString(undefined, {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
        });
      }
    }
    return dateStr;
  }
}
