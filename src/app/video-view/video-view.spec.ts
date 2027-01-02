/* video-view.spec.ts
 *
 * Unit tests for VideoViewComponent.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { VideoViewComponent } from './video-view';
import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService } from '../firebase-state.service';
import { RoutingService } from '../routing.service';
import { StripeService } from '../stripe.service';
import { initVideoItem, VideoItem, VideoTimeRange, VodAccessTier, VodPlaybackSource, VodPreferredPlaybackSource, VodStatus, VideoGrant, VideoGrantKind } from '../../../functions/src/data-model/vod';
import { initMailSettings, MailSendingStatus, MailSettings } from '../../../functions/src/data-model/mail';
import { signal, WritableSignal } from '@angular/core';
import { Views } from '../app.config';

describe('VideoViewComponent', () => {
  let component: VideoViewComponent;
  let fixture: ComponentFixture<VideoViewComponent>;
  let mockDataService: {
    getVideoById: ReturnType<typeof vi.fn>;
    getVideoPlaybackSession: ReturnType<typeof vi.fn>;
    getVideoProgress: ReturnType<typeof vi.fn>;
    saveVideoProgress: ReturnType<typeof vi.fn>;
    getVideoTimeRanges: ReturnType<typeof vi.fn>;
    saveVideoTimeRanges: ReturnType<typeof vi.fn>;
    getTagMeta: ReturnType<typeof vi.fn>;
    videos: { entries: WritableSignal<VideoItem[]> };
    myVideoGrants: { entries: WritableSignal<VideoGrant[]> };
    mailSettings: WritableSignal<MailSettings>;
    getVideoSeriesList: ReturnType<typeof vi.fn>;
  };
  let mockFirebaseState: {
    user: WritableSignal<{ isAdmin: boolean; member: { docId: string } } | null>;
    isAdmin: () => boolean;
  };
  let mockRoutingService: {
    signals: {
      videoView: {
        pathVars: {
          videoId: WritableSignal<string>;
        };
        urlParams: {
          purchase_success: WritableSignal<string>;
          source: WritableSignal<string>;
        };
      };
    };
    hrefForView: ReturnType<typeof vi.fn>;
  };
  let mockStripeService: {
    createCheckoutSession: ReturnType<typeof vi.fn>;
    createVodCheckoutSession: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    mockDataService = {
      getVideoById: vi.fn().mockResolvedValue({
        ...initVideoItem(),
        docId: 'v100',
        title: 'Mastering Zhong Xin Dao',
        accessTier: VodAccessTier.Public,
        vodStatus: VodStatus.Ready,
        durationSeconds: 3600,
        manifestUrl: 'https://example.com/vod/v100/master.m3u8',
      }),
      getVideoPlaybackSession: vi.fn().mockResolvedValue({
        authorized: true,
        manifestUrl: 'https://example.com/vod/v100/master.m3u8',
        title: 'Mastering Zhong Xin Dao',
        durationSeconds: 3600,
      }),
      getVideoProgress: vi.fn().mockResolvedValue(null),
      saveVideoProgress: vi.fn().mockResolvedValue(undefined),
      getVideoTimeRanges: vi.fn().mockResolvedValue([]),
      saveVideoTimeRanges: vi.fn().mockResolvedValue(undefined),
      getTagMeta: vi.fn().mockImplementation((tag: string) => {
        if (tag === 'spinning') {
          return { tag: 'spinning', description: 'Spinning hands drills' };
        }
        return undefined;
      }),
      videos: {
        entries: signal([]),
      },
      myVideoGrants: {
        entries: signal<VideoGrant[]>([]),
      },
      mailSettings: signal(initMailSettings()),
      getVideoSeriesList: vi.fn().mockReturnValue([]),
    };

    const user = signal<{ isAdmin: boolean; member: { docId: string } } | null>(null);
    mockFirebaseState = {
      user,
      isAdmin: () => user()?.isAdmin ?? false,
    };

    mockRoutingService = {
      signals: {
        videoView: {
          pathVars: {
            videoId: signal('v100'),
          },
          urlParams: {
            purchase_success: signal(''),
            source: signal(''),
          },
        },
      },
      hrefForView: vi.fn((view: string, params?: Record<string, string>) => {
        if (view === Views.Login && params?.['returnUrl']) {
          return `/login?returnUrl=${encodeURIComponent(params['returnUrl'])}`;
        }
        if (view === Views.ManageVodVideo && params?.['videoId']) return `/manage-vod/video/${params['videoId']}`;
        if (view === Views.ManageVodSeries && params?.['seriesId']) return `/manage-vod/series/${params['seriesId']}`;
        if (params && params['videoId']) return `/videos/${params['videoId']}`;
        return `/${view}`;
      }),
    };

    mockStripeService = {
      createCheckoutSession: vi.fn().mockResolvedValue({ checkoutUrl: 'https://checkout.stripe.com/test', sessionId: 'sess_1' }),
      createVodCheckoutSession: vi.fn().mockResolvedValue({ checkoutUrl: 'https://checkout.stripe.com/test', sessionId: 'sess_1' }),
    };

    await TestBed.configureTestingModule({
      imports: [VideoViewComponent],
      providers: [
        { provide: DataManagerService, useValue: mockDataService },
        { provide: FirebaseStateService, useValue: mockFirebaseState },
        { provide: RoutingService, useValue: mockRoutingService },
        { provide: StripeService, useValue: mockStripeService },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(VideoViewComponent);
    component = fixture.componentInstance;
  });

  it('should create the component', () => {
    expect(component).toBeTruthy();
  });

  it('should load video and authorize playback session on init', async () => {
    const titleSpy = vi.spyOn(component.titleLoaded, 'emit');
    await component.ngOnInit();
    expect(mockDataService.getVideoById).toHaveBeenCalledWith('v100');
    expect(mockDataService.getVideoPlaybackSession).toHaveBeenCalledWith('v100');
    expect(component.video()?.title).toBe('Mastering Zhong Xin Dao');
    expect(titleSpy).toHaveBeenCalledWith('Mastering Zhong Xin Dao');
    expect(component.sessionState()?.authorized).toBe(true);
    expect(component.isLoading()).toBe(false);
  });

  it('should sync progress when time is updated', async () => {
    await component.ngOnInit();
    component.onTimeUpdated(120);
    expect(mockDataService.saveVideoProgress).toHaveBeenCalledWith('v100', 120, 3600, false);
  });

  it('should generate correct access tier chips', () => {
    const video = {
      ...initVideoItem(),
      accessTiers: [VodAccessTier.MembersOnly, VodAccessTier.InstructorsOnly],
      isBuyable: true,
      priceCents: 1500,
    };
    const chips = component.getAccessTierChips(video);
    expect(chips.map(c => c.label)).toContain('Members Only');
    expect(chips.map(c => c.label)).toContain('Instructors Only');
    expect(chips.map(c => c.label)).toContain('Direct Buy ($15.00)');
  });

  it('should return correct tag tooltips', () => {
    expect(component.getTagTooltip('spinning')).toBe('#spinning: Spinning hands drills');
    expect(component.getTagTooltip('basics')).toBe('Filter catalog by #basics');
  });

  it('should format bytes correctly', () => {
    expect(component.formatBytes(0)).toBe('0 B');
    expect(component.formatBytes(1024)).toBe('1.0 KB');
    expect(component.formatBytes(1048576 * 15)).toBe('15.0 MB');
  });

  it('should return supported quality resolutions', () => {
    const videoWithRes = {
      ...initVideoItem(),
      resolutions: ['2160p (4K)', '1080p', '720p'],
    };
    expect(component.getVideoResolutions(videoWithRes)).toEqual(['2160p (4K)', '1080p', '720p']);

    const videoWithoutRes = {
      ...initVideoItem(),
      resolutions: [],
    };
    expect(component.getVideoResolutions(videoWithoutRes)).toEqual(['1080p', '720p', '480p', '360p']);
  });

  it('should detect active quality and delegate quality selection', () => {
    component.streamingStats.set({
      engine: 'HLS.js',
      currentPosition: 10,
      duration: 100,
      bufferAheadSeconds: 30,
      bufferedPercent: 40,
      totalBytesDownloaded: 100000,
      totalResolutionSizeBytes: 31250000,
      totalEstimatedSizeBytes: 31250000,
      totalWatchSessionBytes: 28225000,
      remainingWatchBytes: 28125000,
      bytesAheadCached: 20000,
      lastChunkBytes: 5000,
      lastChunkDurationMs: 200,
      currentBitrateMbps: 2.5,
      currentResolution: '720p',
      activeQualityLabel: '720p',
      droppedFrames: 0,
      totalFrames: 100,
      playerState: 'playing',
      url: 'https://example.com/manifest.m3u8',
      playedPercent: 10,
      resolutionLadder: [
        { id: 0, label: '360p', height: 360, bitrateMbps: 0.8, estimatedSizeBytes: 10000000 },
        { id: 1, label: '720p', height: 720, bitrateMbps: 2.5, estimatedSizeBytes: 31250000 },
      ],
    });

    expect(component.isQualityActive('720p')).toBe(true);
    expect(component.isQualityActive('1080p')).toBe(false);

    const playerSpy = vi.fn();
    component.videoPlayer = {
      selectQualityByLabel: playerSpy,
    } as any;

    component.onQualitySelected('1080p');
    expect(playerSpy).toHaveBeenCalledWith('1080p');
  });

  it('should return resolution size estimate from ladder or calculate from duration', () => {
    component.streamingStats.set({
      engine: 'HLS.js',
      currentPosition: 0,
      duration: 1000,
      bufferAheadSeconds: 0,
      bufferedPercent: 0,
      totalBytesDownloaded: 0,
      totalResolutionSizeBytes: 300000000,
      totalEstimatedSizeBytes: 300000000,
      totalWatchSessionBytes: 300000000,
      remainingWatchBytes: 300000000,
      bytesAheadCached: 0,
      lastChunkBytes: 0,
      lastChunkDurationMs: 0,
      currentBitrateMbps: 2.4,
      currentResolution: '720p',
      activeQualityLabel: '720p',
      droppedFrames: 0,
      totalFrames: 0,
      playerState: 'idle',
      url: '',
      playedPercent: 0,
      resolutionLadder: [
        { id: 0, label: '360p', height: 360, bitrateMbps: 0.8, estimatedSizeBytes: 100000000 },
        { id: 1, label: '720p', height: 720, bitrateMbps: 2.4, estimatedSizeBytes: 300000000 },
      ],
    });

    expect(component.getResolutionSizeEstimate('360p')).toBe('~95.4 MB');
    expect(component.getResolutionSizeEstimate('720p')).toBe('~286.1 MB');
  });

  it('should trigger offline storage download and clear cache', async () => {
    const makeSpy = vi.spyOn(component.offlineStorage, 'makeVideoAvailableOffline').mockResolvedValue();
    const clearSpy = vi.spyOn(component.offlineStorage, 'clearAllCache').mockResolvedValue();

    const video = { ...initVideoItem(), docId: 'v100', manifestUrl: 'https://example.com/stream.m3u8' };
    await component.toggleSaveOffline(video);
    expect(makeSpy).toHaveBeenCalledWith(video, 'https://example.com/stream.m3u8');

    await component.clearAllDeviceCache();
    expect(clearSpy).toHaveBeenCalled();
  });

  it('should compute series playlist and episode navigation correctly', () => {
    const ep1: VideoItem = {
      ...initVideoItem(),
      docId: 'v100',
      title: 'Episode 1: Mechanics',
      seriesId: 'series-sticky-hands',
      seriesTitle: 'Sticky Hands Series',
      seriesPartIndex: 1,
      durationSeconds: 1800,
      isPublished: true,
    };
    const ep2: VideoItem = {
      ...initVideoItem(),
      docId: 'v101',
      title: 'Episode 2: Applications',
      seriesId: 'series-sticky-hands',
      seriesTitle: 'Sticky Hands Series',
      seriesPartIndex: 2,
      durationSeconds: 2400,
      isPublished: true,
    };

    mockDataService.videos.entries.set([ep1, ep2]);
    component.video.set(ep1);

    const series = component.series();
    expect(series).toBeTruthy();
    expect(series?.seriesId).toBe('series-sticky-hands');
    expect(series?.title).toBe('Sticky Hands Series');
    expect(series?.videos.length).toBe(2);
    expect(series?.totalDurationSeconds).toBe(4200);

    expect(component.currentEpisodeIndex()).toBe(0);
    expect(component.previousEpisode()).toBeNull();
    expect(component.nextEpisode()?.docId).toBe('v101');
  });

  it('should trigger series checkout when startSeriesPurchase is called', async () => {
    const ep1: VideoItem = {
      ...initVideoItem(),
      docId: 'v100',
      title: 'Episode 1',
      seriesId: 'series-1',
      seriesTitle: 'Complete Series',
      seriesStripePriceId: 'price_series_1',
      seriesPriceCents: 4999,
      isPublished: true,
    };
    const ep2: VideoItem = {
      ...initVideoItem(),
      docId: 'v101',
      title: 'Episode 2',
      seriesId: 'series-1',
      seriesTitle: 'Complete Series',
      seriesStripePriceId: 'price_series_1',
      seriesPriceCents: 4999,
      isPublished: true,
    };

    mockDataService.videos.entries.set([ep1, ep2]);
    component.video.set(ep1);

    await component.startSeriesPurchase();
    expect(mockStripeService.createVodCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        seriesId: 'series-1',
        videoId: 'v100',
      }),
    );
  });

  it('should render Buy Full Series and trigger series checkout on locked-video screen when multi-part series has no trailer', async () => {
    const ep1: VideoItem = {
      ...initVideoItem(),
      docId: 'v100',
      title: 'Part 1: Offering Hands - Morning',
      seriesId: 'series-offering-hands',
      seriesTitle: 'Offering Hands',
      seriesPriceCents: 4999,
      priceCents: 4999,
      isBuyable: true,
      isPublished: true,
    };
    const ep2: VideoItem = {
      ...initVideoItem(),
      docId: 'v101',
      title: 'Part 2: Offering Hands - Afternoon',
      seriesId: 'series-offering-hands',
      seriesTitle: 'Offering Hands',
      seriesPriceCents: 4999,
      priceCents: 4999,
      isBuyable: true,
      isPublished: true,
    };

    mockDataService.videos.entries.set([ep1, ep2]);
    mockDataService.getVideoById.mockResolvedValue(ep1);
    mockDataService.getVideoPlaybackSession.mockResolvedValue({
      authorized: false,
      reason: 'purchase_required',
      priceCents: 4999,
      seriesId: 'series-offering-hands',
      seriesPriceCents: 4999,
    });

    await component.ngOnInit();
    fixture.detectChanges();
    await fixture.whenStable();

    const compiled = fixture.nativeElement as HTMLElement;
    const buyBtn = compiled.querySelector('.locked-video-screen .purchase-btn') as HTMLButtonElement;
    expect(buyBtn).toBeTruthy();
    expect(buyBtn.textContent).toContain('Buy Full Series ($49.99)');

    // Single-episode gifting should not be offered at the same price as the full series
    expect(component.canGiftSeries()).toBe(true);
    expect(component.canGiftVideo()).toBe(false);

    buyBtn.click();
    await fixture.whenStable();

    expect(mockStripeService.createVodCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        seriesId: 'series-offering-hands',
        videoId: 'v100',
      }),
    );
  });

  it('should display inline purchaseError without calling window.alert when series checkout fails', async () => {
    await component.ngOnInit();
    await fixture.whenStable();

    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const ep1: VideoItem = {
      ...initVideoItem(),
      docId: 'v100',
      title: 'Episode 1',
      seriesId: 'series-1',
      seriesTitle: 'Complete Series',
      seriesPriceCents: 4999,
      isPublished: true,
    };
    const ep2: VideoItem = {
      ...initVideoItem(),
      docId: 'v101',
      title: 'Episode 2',
      seriesId: 'series-1',
      seriesTitle: 'Complete Series',
      seriesPriceCents: 4999,
      isPublished: true,
    };

    mockDataService.videos.entries.set([ep1, ep2]);
    component.video.set(ep1);
    component.sessionState.set({ authorized: false, reason: 'purchase_required' });
    component.isLoading.set(false);

    mockStripeService.createVodCheckoutSession.mockRejectedValueOnce(
      new Error('This series is not currently available for direct purchase.'),
    );

    await component.startSeriesPurchase();
    fixture.detectChanges();

    expect(alertSpy).not.toHaveBeenCalled();
    expect(component.isPurchasing()).toBe(false);
    expect(component.purchaseError()).toBe(
      'This series is not currently available for direct purchase.',
    );

    const compiled = fixture.nativeElement as HTMLElement;
    const inlineErr = compiled.querySelector('.purchase-inline-error');
    expect(inlineErr).toBeTruthy();
    expect(inlineErr?.textContent).toContain(
      'This series is not currently available for direct purchase.',
    );

    const dismissBtn = inlineErr?.querySelector('button') as HTMLButtonElement;
    dismissBtn.click();
    fixture.detectChanges();
    expect(component.purchaseError()).toBeNull();

    alertSpy.mockRestore();
  });

  it('should display inline purchaseError without calling window.alert when single video checkout fails', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const v: VideoItem = {
      ...initVideoItem(),
      docId: 'v100',
      title: 'Standalone Video',
      isBuyable: true,
      priceCents: 1999,
      isPublished: true,
    };
    component.video.set(v);
    component.isLoading.set(false);

    mockStripeService.createVodCheckoutSession.mockRejectedValueOnce(
      new Error('Checkout failed.'),
    );

    await component.startPurchase();

    expect(alertSpy).not.toHaveBeenCalled();
    expect(component.isPurchasing()).toBe(false);
    expect(component.purchaseError()).toBe('Checkout failed.');

    alertSpy.mockRestore();
  });

  it('should replace sidebar Buy Full Series button with spinner and ignore duplicate clicks while purchasing', async () => {
    await component.ngOnInit();
    await fixture.whenStable();

    const ep1: VideoItem = {
      ...initVideoItem(),
      docId: 'v100',
      title: 'Episode 1',
      seriesId: 'series-1',
      seriesTitle: 'Complete Series',
      seriesPriceCents: 4999,
      isPublished: true,
    };
    const ep2: VideoItem = {
      ...initVideoItem(),
      docId: 'v101',
      title: 'Episode 2',
      seriesId: 'series-1',
      seriesTitle: 'Complete Series',
      seriesPriceCents: 4999,
      isPublished: true,
    };

    mockDataService.videos.entries.set([ep1, ep2]);
    component.video.set(ep1);
    component.sessionState.set({ authorized: false, reason: 'purchase_required' });
    component.isLoading.set(false);

    let resolveCheckout!: (val: { checkoutUrl: string; sessionId: string }) => void;
    mockStripeService.createVodCheckoutSession.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveCheckout = resolve;
      }),
    );

    const firstCall = component.startSeriesPurchase();
    fixture.detectChanges();

    expect(component.isPurchasing()).toBe(true);
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.series-playlist-buy .series-buy-pill-btn')).toBeNull();
    expect(compiled.querySelector('.series-playlist-buy app-spinner')).toBeTruthy();

    // Duplicate click while in flight should be ignored
    await component.startSeriesPurchase();
    expect(mockStripeService.createVodCheckoutSession).toHaveBeenCalledTimes(1);

    resolveCheckout({ checkoutUrl: '', sessionId: 'sess_1' });
    await firstCall;
    expect(component.isPurchasing()).toBe(false);
    expect(component.purchaseError()).toBe('Could not initialize checkout. Please try again.');
  });

  it('should reload video when videoId signal changes', async () => {
    mockDataService.getVideoById.mockImplementation(async (id: string) => ({
      ...initVideoItem(),
      docId: id,
      title: id === 'v200' ? 'Part 2 Title' : 'Part 1 Title',
    }));

    mockRoutingService.signals.videoView.pathVars.videoId.set('v200');
    fixture.detectChanges();
    await fixture.whenStable();

    expect(mockDataService.getVideoById).toHaveBeenCalledWith('v200');
    expect(component.video()?.title).toBe('Part 2 Title');
  });

  it('should seek and activate loop when onPlayTimeRange is called with loop=true', () => {
    const seekSpy = vi.fn();
    component.videoPlayer = {
      seek: seekSpy,
    } as any;

    const testRange: VideoTimeRange = {
      id: 'range-1',
      name: 'Spinning Hands Drill',
      description: 'Focus on rotation and relaxation',
      startSeconds: 65,
      endSeconds: 120,
    };

    component.onPlayTimeRange({ range: testRange, loop: true });

    expect(seekSpy).toHaveBeenCalledWith(65);
    expect(component.activeLoopRange()).toEqual({
      startSeconds: 65,
      endSeconds: 120,
      name: 'Spinning Hands Drill',
    });

    component.onStopLoop();
    expect(component.activeLoopRange()).toBeNull();
  });

  it('should seek and clear loop when onPlayTimeRange is called with loop=false', () => {
    const seekSpy = vi.fn();
    component.videoPlayer = {
      seek: seekSpy,
    } as any;

    component.activeLoopRange.set({
      startSeconds: 10,
      endSeconds: 20,
      name: 'Old Loop',
    });

    const testRange: VideoTimeRange = {
      id: 'range-2',
      name: 'Footwork Step',
      description: '',
      startSeconds: 200,
      endSeconds: 250,
    };

    component.onPlayTimeRange({ range: testRange, loop: false });

    expect(seekSpy).toHaveBeenCalledWith(200);
    expect(component.activeLoopRange()).toBeNull();
  });

  describe('VOD Gifting', () => {
    beforeEach(() => {
      const buyableVideo: VideoItem = {
        ...initVideoItem(),
        docId: 'v100',
        title: 'Mastering Zhong Xin Dao',
        isBuyable: true,
        stripePriceId: 'price_vod_100',
        priceCents: 2500,
        isPublished: true,
      };
      component.video.set(buyableVideo);
      component.isLoading.set(false);
    });

    it('should validate recipient email when purchasing as a gift', async () => {
      component.isGiftPurchase.set(true);
      component.giftRecipientEmail.set(''); // Empty email

      await component.startPurchase();

      expect(component.giftValidationError()).toBe('Please enter a valid recipient email address.');
      expect(mockStripeService.createCheckoutSession).not.toHaveBeenCalled();

      // Invalid email without @
      component.giftRecipientEmail.set('invalid-email');
      await component.startPurchase();
      expect(component.giftValidationError()).toBe('Please enter a valid recipient email address.');
      expect(mockStripeService.createCheckoutSession).not.toHaveBeenCalled();
    });

    it('should initiate checkout with gift parameters for a single video', async () => {
      component.isGiftPurchase.set(true);
      component.giftRecipientEmail.set('friend@example.com');
      component.giftRecipientName.set('Jane Doe');
      component.giftMessage.set('Enjoy learning ZXD!');

      await component.startPurchase();

      expect(component.giftValidationError()).toBeNull();
      expect(mockStripeService.createVodCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({
          videoId: 'v100',
          isGift: true,
          recipientEmail: 'friend@example.com',
          recipientName: 'Jane Doe',
          giftMessage: 'Enjoy learning ZXD!',
        }),
      );
    });

    it('should initiate checkout with gift parameters for a series via gift modal', async () => {
      const ep1: VideoItem = {
        ...initVideoItem(),
        docId: 'v100',
        title: 'Part 1',
        seriesId: 'series-gift-1',
        seriesTitle: 'Advanced Series',
        seriesStripePriceId: 'price_series_gift',
        seriesPriceCents: 6000,
        isPublished: true,
      };
      const ep2: VideoItem = {
        ...initVideoItem(),
        docId: 'v101',
        title: 'Part 2',
        seriesId: 'series-gift-1',
        seriesTitle: 'Advanced Series',
        seriesStripePriceId: 'price_series_gift',
        seriesPriceCents: 6000,
        isPublished: true,
      };

      mockDataService.videos.entries.set([ep1, ep2]);
      component.video.set(ep1);

      component.openGiftModal('series');
      expect(component.isGiftModalOpen()).toBe(true);
      expect(component.giftModalTarget()).toBe('series');

      component.giftRecipientEmail.set('student@example.com');
      component.giftRecipientName.set('Student Name');
      component.giftMessage.set('Congrats on grading!');

      await component.startGiftModalPurchase();

      expect(component.giftValidationError()).toBeNull();
      expect(mockStripeService.createVodCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({
          seriesId: 'series-gift-1',
          videoId: 'v100',
          isGift: true,
          recipientEmail: 'student@example.com',
          recipientName: 'Student Name',
          giftMessage: 'Congrats on grading!',
        }),
      );
    });

    it('should detect gift provenance when current user has received a video gift', async () => {
      await component.ngOnInit();
      await fixture.whenStable();

      const giftGrant: VideoGrant = {
        docId: 'grant_1',
        videoId: 'v100',
        memberDocId: 'mem_1',
        memberEmail: 'me@example.com',
        grantKind: VideoGrantKind.GiftPurchase,
        grantedAt: new Date().toISOString(),
        giftedByName: 'Master Instructor',
        giftedByEmail: 'master@ilc.com',
        giftMessage: 'Special gift for dedicated practice',
      };

      mockDataService.myVideoGrants.entries.set([giftGrant]);
      fixture.detectChanges();

      const provenance = component.giftProvenance();
      expect(provenance).toEqual({
        from: 'Master Instructor',
        message: 'Special gift for dedicated practice',
      });

      // Verify template renders the banner
      const compiled = fixture.nativeElement as HTMLElement;
      const banner = compiled.querySelector('.gift-provenance-banner');
      expect(banner).toBeTruthy();
      expect(banner?.textContent).toContain('Gifted to you by Master Instructor');
      expect(banner?.textContent).toContain('Special gift for dedicated practice');
    });

    it('should reset gift state when navigating to another video', async () => {
      component.isGiftPurchase.set(true);
      component.isGiftModalOpen.set(true);
      component.giftValidationError.set('Some previous error');

      mockDataService.getVideoById.mockResolvedValueOnce({
        ...initVideoItem(),
        docId: 'v200',
        title: 'Another Video',
      });

      await component.loadVideo('v200');

      expect(component.isGiftPurchase()).toBe(false);
      expect(component.isGiftModalOpen()).toBe(false);
      expect(component.giftValidationError()).toBeNull();
    });

    it('should display mail-off notice when email notifications are off', async () => {
      mockDataService.mailSettings.set({
        ...initMailSettings(),
        status: MailSendingStatus.Off,
      });

      mockDataService.getVideoById.mockResolvedValue({
        ...initVideoItem(),
        docId: 'v100',
        title: 'Paid Video',
        accessTier: VodAccessTier.DirectPurchase,
        isBuyable: true,
        priceCents: 2000,
        stripePriceId: 'price_paid_1',
      });
      mockDataService.getVideoPlaybackSession.mockResolvedValue({
        authorized: false,
        requiresPurchase: true,
        stripePriceId: 'price_paid_1',
      });

      await component.ngOnInit();
      component.isGiftPurchase.set(true);

      fixture.detectChanges();
      await fixture.whenStable();

      expect(component.isMailOff()).toBe(true);
      const compiled = fixture.nativeElement as HTMLElement;
      const notice = compiled.querySelector('.mail-off-notice');
      expect(notice).toBeTruthy();
      expect(notice?.textContent).toContain('Email notifications are currently turned off');

      // Open gift modal
      component.openGiftModal('video');
      fixture.detectChanges();
      await fixture.whenStable();

      const modalNotice = compiled.querySelector('.mail-off-modal-notice');
      expect(modalNotice).toBeTruthy();
      expect(modalNotice?.textContent).toContain('Gifts can only be sent to existing ILC member accounts');
    });

    it('should display giftValidationError if gift checkout fails', async () => {
      mockDataService.getVideoById.mockResolvedValueOnce({
        ...initVideoItem(),
        docId: 'v300',
        title: 'Paid Video',
        accessTier: VodAccessTier.DirectPurchase,
        isBuyable: true,
        priceCents: 2000,
        stripePriceId: 'price_paid_1',
      });
      await component.loadVideo('v300');

      mockStripeService.createVodCheckoutSession.mockRejectedValueOnce(
        new Error('Email notifications are currently turned off. Gifts can only be sent to existing member accounts.'),
      );

      component.giftRecipientEmail.set('nonmember@example.com');
      await component.startPurchase(true);

      expect(component.giftValidationError()).toBe(
        'Email notifications are currently turned off. Gifts can only be sent to existing member accounts.',
      );
    });

    it('should render exactly one gift button on page in chips section and not in series playlist or meta-row', async () => {
      await component.ngOnInit();
      await fixture.whenStable();

      const ep1: VideoItem = {
        ...initVideoItem(),
        docId: 'v100',
        title: 'Series Part 1',
        seriesId: 'series-spacing',
        seriesTitle: 'Understanding Spacing',
        seriesStripePriceId: 'price_series_spacing',
        seriesPriceCents: 5000,
        isBuyable: true,
        isPublished: true,
        priceCents: 2500,
        stripePriceId: 'price_v1',
      };
      const ep2: VideoItem = {
        ...initVideoItem(),
        docId: 'v101',
        title: 'Series Part 2',
        seriesId: 'series-spacing',
        seriesTitle: 'Understanding Spacing',
        seriesStripePriceId: 'price_series_spacing',
        seriesPriceCents: 5000,
        isPublished: true,
      };

      mockDataService.videos.entries.set([ep1, ep2]);
      component.video.set(ep1);
      component.isLoading.set(false);
      component.errorMessage.set(null);

      fixture.detectChanges();
      await fixture.whenStable();

      const compiled = fixture.nativeElement as HTMLElement;

      // Ensure "Who can access:" line is NOT rendered
      expect(compiled.textContent).not.toContain('Who can access:');

      // Ensure no gift button in series playlist
      expect(compiled.querySelector('.series-playlist-gift')).toBeNull();

      // Ensure no gift button in meta-row
      expect(compiled.querySelector('.meta-row .gift-action-btn')).toBeNull();

      // Ensure single gift button in chips section
      const giftButtons = compiled.querySelectorAll('.gift-action-btn');
      expect(giftButtons.length).toBe(1);
      const giftBtn = compiled.querySelector('.chips-section .gift-action-btn');
      expect(giftBtn).toBeTruthy();
      expect(giftBtn?.textContent).toContain('Gift Series');

      // Clicking gift button opens modal and allows toggling between series and video
      (giftBtn as HTMLElement).click();
      fixture.detectChanges();
      await fixture.whenStable();

      expect(component.isGiftModalOpen()).toBe(true);
      expect(component.giftModalTarget()).toBe('series');

      const modalPills = compiled.querySelectorAll('.gift-target-toggle-wrap .pill-tab');
      expect(modalPills.length).toBe(2);

      // Switch to video
      (modalPills[1] as HTMLElement).click();
      fixture.detectChanges();
      await fixture.whenStable();

      expect(component.giftModalTarget()).toBe('video');
    });
  });

  describe('Admin Video Menu', () => {
    it('should not display admin menu button when current user is not an admin', async () => {
      mockFirebaseState.user.set({ isAdmin: false, member: { docId: 'm1' } });
      await component.ngOnInit();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const adminBtn = compiled.querySelector('.admin-menu-btn');
      expect(adminBtn).toBeNull();
    });

    it('should display admin menu button when current user is an admin', async () => {
      mockFirebaseState.user.set({ isAdmin: true, member: { docId: 'admin1' } });
      await component.ngOnInit();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const adminBtn = compiled.querySelector('.admin-menu-btn');
      expect(adminBtn).toBeTruthy();
    });

    it('should toggle admin dropdown menu and show Manage this video link', async () => {
      mockFirebaseState.user.set({ isAdmin: true, member: { docId: 'admin1' } });
      await component.ngOnInit();
      fixture.detectChanges();

      let compiled = fixture.nativeElement as HTMLElement;
      expect(compiled.querySelector('.admin-dropdown-menu')).toBeNull();

      const adminBtn = compiled.querySelector('.admin-menu-btn') as HTMLButtonElement;
      adminBtn.click();
      fixture.detectChanges();

      compiled = fixture.nativeElement as HTMLElement;
      const dropdown = compiled.querySelector('.admin-dropdown-menu');
      expect(dropdown).toBeTruthy();

      const editVideoLink = dropdown?.querySelector('a[href="/manage-vod/video/v100"]');
      expect(editVideoLink).toBeTruthy();
      expect(editVideoLink?.textContent).toContain('Manage this video');
    });

    it('should show Manage this series option when video is part of a series', async () => {
      mockFirebaseState.user.set({ isAdmin: true, member: { docId: 'admin1' } });

      const seriesVideo = {
        ...initVideoItem(),
        docId: 'v100',
        title: 'Mastering Zhong Xin Dao Part 1',
        seriesId: 'series_xyz',
        seriesTitle: 'Complete ZXD',
        accessTier: VodAccessTier.Public,
        vodStatus: VodStatus.Ready,
        isPublished: true,
        durationSeconds: 3600,
        manifestUrl: 'https://example.com/vod/v100/master.m3u8',
      };
      mockDataService.getVideoById.mockResolvedValue(seriesVideo);
      mockDataService.getVideoSeriesList.mockReturnValue([
        {
          seriesId: 'series_xyz',
          title: 'Complete ZXD',
          videos: [seriesVideo, { ...seriesVideo, docId: 'v101' }],
        },
      ]);
      mockDataService.videos.entries.set([seriesVideo, { ...seriesVideo, docId: 'v101' }]);

      await component.ngOnInit();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const adminBtn = compiled.querySelector('.admin-menu-btn') as HTMLButtonElement;
      adminBtn.click();
      fixture.detectChanges();

      const dropdown = compiled.querySelector('.admin-dropdown-menu');
      const editSeriesLink = dropdown?.querySelector('a[href="/manage-vod/series/series_xyz"]');
      expect(editSeriesLink).toBeTruthy();
      expect(editSeriesLink?.textContent).toContain('Manage this series');

      // Also check series nav controls has quick admin edit series link
      const seriesNavEditBtn = compiled.querySelector('.series-nav-controls .admin-button');
      expect(seriesNavEditBtn).toBeTruthy();
      expect(seriesNavEditBtn?.getAttribute('href')).toBe('/manage-vod/series/series_xyz');
    });

    it('should not show Manage this series option when video is not part of any series', async () => {
      mockFirebaseState.user.set({ isAdmin: true, member: { docId: 'admin1' } });
      await component.ngOnInit();
      fixture.detectChanges();

      const compiled = fixture.nativeElement as HTMLElement;
      const adminBtn = compiled.querySelector('.admin-menu-btn') as HTMLButtonElement;
      adminBtn.click();
      fixture.detectChanges();

      const dropdown = compiled.querySelector('.admin-dropdown-menu');
      expect(dropdown?.textContent).not.toContain('Manage this series');
    });

    it('should not render an in-page video title (the header shows it) for admins or others', async () => {
      await component.ngOnInit();
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).querySelector('h1')).toBeNull();
      mockFirebaseState.user.set({ isAdmin: true, member: { docId: 'admin1' } });
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).querySelector('h1')).toBeNull();
    });

    it('should hide the series-nav Manage series link from non-admins', async () => {
      const seriesVideo = {
        ...initVideoItem(),
        docId: 'v100',
        title: 'Part 1',
        seriesId: 'series_xyz',
        accessTier: VodAccessTier.Public,
        vodStatus: VodStatus.Ready,
        isPublished: true,
      };
      mockDataService.getVideoById.mockResolvedValue(seriesVideo);
      mockDataService.videos.entries.set([seriesVideo, { ...seriesVideo, docId: 'v101' }]);
      mockFirebaseState.user.set({ isAdmin: false, member: { docId: 'm1' } });
      await component.ngOnInit();
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('.series-nav-bar')).toBeTruthy();
      expect(el.querySelector('.series-nav-controls .admin-button')).toBeNull();
    });
  });

  describe('Post-Purchase Confirmation Banner (?purchase_success=true)', () => {
    it('prompts signed-out buyers to sign in with their checkout email and preserves returnUrl', async () => {
      mockRoutingService.signals.videoView.urlParams.purchase_success.set('true');
      mockFirebaseState.user.set(null);
      mockDataService.getVideoPlaybackSession.mockResolvedValue({
        authorized: false,
        reason: 'unauthenticated',
      });

      await component.ngOnInit();
      fixture.detectChanges();

      const el = fixture.nativeElement as HTMLElement;
      const banner = el.querySelector('.purchase-success-banner');
      expect(banner).toBeTruthy();
      expect(banner?.textContent).toContain('Thank you for your purchase!');
      expect(banner?.textContent).toContain('Sign in with that email address');
      const signInLink = banner?.querySelector('a.primary-btn') as HTMLAnchorElement | null;
      expect(signInLink?.getAttribute('href')).toBe('/login?returnUrl=%2Fvideos%2Fv100');
    });

    it('shows unlocked confirmation for signed-in authorized buyers and can be dismissed', async () => {
      mockRoutingService.signals.videoView.urlParams.purchase_success.set('true');
      mockFirebaseState.user.set({ isAdmin: false, member: { docId: 'm1' } });

      await component.ngOnInit();
      fixture.detectChanges();

      const el = fixture.nativeElement as HTMLElement;
      const banner = el.querySelector('.purchase-success-banner');
      expect(banner).toBeTruthy();
      expect(banner?.textContent).toContain('Your video is unlocked and ready to watch.');

      const dismissBtn = banner?.querySelector('button[aria-label="Dismiss notice"]') as HTMLButtonElement;
      dismissBtn.click();
      fixture.detectChanges();
      expect(el.querySelector('.purchase-success-banner')).toBeNull();
    });

    it('offers a Check Access button when signed in but webhook fulfillment has not unlocked yet', async () => {
      mockRoutingService.signals.videoView.urlParams.purchase_success.set('true');
      mockFirebaseState.user.set({ isAdmin: false, member: { docId: 'm1' } });
      mockDataService.getVideoPlaybackSession.mockResolvedValue({
        authorized: false,
        reason: 'purchase_required',
      });

      await component.ngOnInit();
      fixture.detectChanges();

      const el = fixture.nativeElement as HTMLElement;
      const banner = el.querySelector('.purchase-success-banner');
      expect(banner?.textContent).toContain('Your access is being activated');
      const checkBtn = banner?.querySelector('button.primary-btn') as HTMLButtonElement;
      expect(checkBtn?.textContent).toContain('Check Access');

      mockDataService.getVideoPlaybackSession.mockClear();
      checkBtn.click();
      await fixture.whenStable();
      expect(mockDataService.getVideoPlaybackSession).toHaveBeenCalledWith('v100');
    });
  });

  describe('Admin Bunny Stream Canary Switcher', () => {
    it('hides the Bunny playback source bar from non-admin users even when Bunny is staged', async () => {
      mockFirebaseState.user.set({ isAdmin: false, member: { docId: 'm1' } });
      mockDataService.getVideoById.mockResolvedValue({
        ...initVideoItem(),
        docId: 'v100',
        title: 'Canary Video',
        accessTier: VodAccessTier.Public,
        vodStatus: VodStatus.Ready,
        manifestUrl: 'https://firebasestorage.googleapis.com/v0/b/proj/o/v.mp4?alt=media',
        bunnyVideoId: 'bunny-guid-1',
        bunnyStatus: VodStatus.Ready,
        bunnyUseForPlayback: false,
      });
      mockDataService.getVideoPlaybackSession.mockResolvedValue({
        authorized: true,
        manifestUrl: 'https://firebasestorage.googleapis.com/v0/b/proj/o/v.mp4?alt=media',
        playbackSource: VodPlaybackSource.Firebase,
        hasBunnyStream: true,
        bunnyStatus: VodStatus.Ready,
      });

      await component.ngOnInit();
      fixture.detectChanges();

      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('.admin-playback-source-bar')).toBeNull();
    });

    it('renders the admin playback source bar, switches between Bunny HLS and Firebase, and uses Bunny resolutions', async () => {
      mockFirebaseState.user.set({ isAdmin: true, member: { docId: 'admin1' } });
      const stagedVideo: VideoItem = {
        ...initVideoItem(),
        docId: 'v100',
        title: 'Canary Video',
        accessTier: VodAccessTier.Public,
        vodStatus: VodStatus.Ready,
        manifestUrl: 'https://firebasestorage.googleapis.com/v0/b/proj/o/v.mp4?alt=media',
        bunnyVideoId: 'bunny-guid-1',
        bunnyStatus: VodStatus.Ready,
        bunnyUseForPlayback: false,
        bunnyResolutions: ['360p', '720p', '1080p'],
      };
      mockDataService.getVideoById.mockResolvedValue(stagedVideo);
      mockDataService.getVideoPlaybackSession.mockResolvedValueOnce({
        authorized: true,
        manifestUrl: 'https://firebasestorage.googleapis.com/v0/b/proj/o/v.mp4?alt=media',
        playbackSource: VodPlaybackSource.Firebase,
        hasBunnyStream: true,
        bunnyStatus: VodStatus.Ready,
      });

      await component.ngOnInit();
      fixture.detectChanges();

      const el = fixture.nativeElement as HTMLElement;
      const bar = el.querySelector('.admin-playback-source-bar');
      expect(bar).toBeTruthy();
      expect(bar?.textContent).toContain('Firebase Storage');
      expect(bar?.textContent).toContain('Staged (regular users still on Firebase)');

      // Switch to Bunny HLS
      mockDataService.getVideoPlaybackSession.mockResolvedValueOnce({
        authorized: true,
        manifestUrl: 'https://vz-test.b-cdn.net/bcdn_token=HS256-abc&expires=999/bunny-guid-1/playlist.m3u8',
        playbackSource: VodPlaybackSource.Bunny,
        hasBunnyStream: true,
        bunnyStatus: VodStatus.Ready,
      });
      component.currentPlayerTime.set(42);
      await component.switchPlaybackSource(VodPlaybackSource.Bunny);
      fixture.detectChanges();

      expect(mockDataService.getVideoPlaybackSession).toHaveBeenLastCalledWith(
        'v100',
        VodPreferredPlaybackSource.Bunny,
      );
      expect(component.activePlaybackSource()).toBe(VodPlaybackSource.Bunny);
      expect(component.initialPositionSeconds()).toBe(42);
      expect(component.activeManifestUrl()).toContain('/bunny-guid-1/playlist.m3u8');
      expect(component.getVideoResolutions(stagedVideo)).toEqual(['360p', '720p', '1080p']);
      expect(bar?.textContent).toContain('Bunny HLS (Adaptive)');
    });

    it('honors ?source=bunny query parameter on initial load', async () => {
      mockFirebaseState.user.set({ isAdmin: true, member: { docId: 'admin1' } });
      mockRoutingService.signals.videoView.urlParams.source.set('bunny');
      mockDataService.getVideoPlaybackSession.mockResolvedValueOnce({
        authorized: true,
        manifestUrl: 'https://vz-test.b-cdn.net/guid-1/playlist.m3u8',
        playbackSource: VodPlaybackSource.Bunny,
        hasBunnyStream: true,
        bunnyStatus: VodStatus.Ready,
      });

      await component.ngOnInit();
      expect(mockDataService.getVideoPlaybackSession).toHaveBeenCalledWith(
        'v100',
        VodPreferredPlaybackSource.Bunny,
      );
    });

    it('shows a stream-unavailable notice instead of Access Restricted when authorized but manifestUrl is empty', async () => {
      mockFirebaseState.user.set({ isAdmin: false, member: { docId: 'm1' } });
      mockDataService.getVideoPlaybackSession.mockResolvedValue({
        authorized: true,
        manifestUrl: '',
        playbackSource: VodPlaybackSource.Firebase,
      });

      await component.ngOnInit();
      fixture.detectChanges();

      const el = fixture.nativeElement as HTMLElement;
      expect(el.textContent).toContain('Video Stream Temporarily Unavailable');
      expect(el.textContent).not.toContain('Access Restricted');
    });
  });
});
