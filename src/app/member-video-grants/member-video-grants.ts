import {
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  ChangeDetectionStrategy,
} from '@angular/core';
import {
  VideoGrant,
  VideoGrantKind,
  VideoItem,
  VideoSeries,
} from '../../../functions/src/data-model/vod';
import { Member } from '../../../functions/src/data-model/members';
import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService } from '../firebase-state.service';
import { RoutingService } from '../routing.service';
import { AppPathPatterns, Views } from '../app.config';
import { IconComponent } from '../icons/icon.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import { MemberRowHeaderComponent } from '../member-row-header/member-row-header';

export interface GroupedGrantItem {
  videoId: string;
  title: string;
  partIndex?: number;
  durationSeconds?: number;
  isGranted: boolean;
  grant?: VideoGrant;
  grantKind?: string;
  grantedAt?: string;
  notes?: string;
  videoItem?: VideoItem;
}

export interface GroupedSeriesGrant {
  id: string;
  isSeries: boolean;
  seriesId?: string;
  title: string;
  subtitle?: string;
  description?: string;
  totalVideosCount: number;
  grantedVideosCount: number;
  isFullSeriesGranted: boolean;
  grantKind: string;
  latestGrantedAt?: string;
  notes?: string;
  items: GroupedGrantItem[];
}

@Component({
  selector: 'app-member-video-grants',
  standalone: true,
  imports: [IconComponent, SpinnerComponent, MemberRowHeaderComponent],
  templateUrl: './member-video-grants.html',
  styleUrl: './member-video-grants.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MemberVideoGrantsComponent {
  public dataService = inject(DataManagerService);
  public firebaseState = inject(FirebaseStateService);
  public routingService: RoutingService<AppPathPatterns> = inject(RoutingService);

  readonly Views = Views;

  /**
   * Optional member identifier (docId or memberId) for the admin view
   * (`/members/:memberId/video-grants`). When omitted, shows the signed-in
   * user's own video grants (`/my-video-grants`).
   */
  memberId = input<string>('');

  isOwnGrants = computed(() => !this.memberId().trim());

  userIsAdmin = computed(() => Boolean(this.firebaseState.user()?.isAdmin));

  /** Target member record (own member for `/my-video-grants`, looked-up member for admin view). */
  targetMember = computed<Member | null>(() => {
    const id = this.memberId().trim();
    if (!id) {
      return this.firebaseState.user()?.member ?? null;
    }
    const byDocId = this.dataService.members.get(id);
    if (byDocId) return byDocId;
    return (
      this.dataService.members.entries().find((m) => m.memberId === id) ?? null
    );
  });

  // Loaded grants when viewing another member as an admin.
  loadedMemberGrants = signal<VideoGrant[]>([]);
  isLoading = signal<boolean>(false);
  loadError = signal<string | null>(null);
  expandedSeriesIds = signal<Set<string>>(new Set());

  /** Active grants list for the currently displayed member. */
  videoGrants = computed<VideoGrant[]>(() => {
    if (this.isOwnGrants()) {
      return this.dataService.myVideoGrants.entries();
    }
    return this.loadedMemberGrants();
  });

  constructor() {
    let lastLoadedDocId: string | null = null;
    effect(async () => {
      if (this.isOwnGrants()) {
        lastLoadedDocId = null;
        this.isLoading.set(false);
        this.loadError.set(null);
        return;
      }

      if (!this.firebaseState.isAuthReady()) {
        return;
      }

      const docId = this.targetMember()?.docId;
      if (!docId) {
        lastLoadedDocId = null;
        this.loadedMemberGrants.set([]);
        this.isLoading.set(false);
        return;
      }

      if (docId === lastLoadedDocId) {
        return;
      }

      lastLoadedDocId = docId;
      this.isLoading.set(true);
      this.loadError.set(null);
      try {
        const grants = await this.dataService.getMemberVideoGrants(docId);
        this.loadedMemberGrants.set(grants);
      } catch (err) {
        console.error('Failed to load member video grants:', err);
        lastLoadedDocId = null;
        this.loadedMemberGrants.set([]);
        this.loadError.set('Failed to load video grants.');
      } finally {
        this.isLoading.set(false);
      }
    });
  }

  toggleSeriesFold(seriesId: string, event?: Event) {
    event?.stopPropagation();
    this.expandedSeriesIds.update((current) => {
      const next = new Set(current);
      if (next.has(seriesId)) {
        next.delete(seriesId);
      } else {
        next.add(seriesId);
      }
      return next;
    });
  }

  isSeriesExpanded(seriesId: string): boolean {
    return this.expandedSeriesIds().has(seriesId);
  }

  expandAllSeries() {
    const allIds = this.groupedVideoGrants().map((g) => g.id);
    this.expandedSeriesIds.set(new Set(allIds));
  }

  collapseAllSeries() {
    this.expandedSeriesIds.set(new Set());
  }

  groupedVideoGrants = computed<GroupedSeriesGrant[]>(() => {
    const grants = this.videoGrants();
    if (!grants || grants.length === 0) return [];

    const seriesList =
      typeof this.dataService.getVideoSeriesList === 'function'
        ? this.dataService.getVideoSeriesList()
        : [];
    const allVideos = this.dataService.videos.entries();

    const videoMap = new Map<string, VideoItem>();
    for (const v of allVideos) {
      if (v.docId) videoMap.set(v.docId, v);
    }

    const seriesMap = new Map<string, VideoSeries>();
    for (const s of seriesList) {
      if (s.seriesId) seriesMap.set(s.seriesId, s);
    }

    // Map each video to its enclosing series (if any)
    const videoIdToSeriesMap = new Map<string, VideoSeries>();
    for (const s of seriesList) {
      for (const v of s.videos || []) {
        if (v.docId) videoIdToSeriesMap.set(v.docId, s);
      }
    }
    for (const v of allVideos) {
      if (v.seriesId && seriesMap.has(v.seriesId) && v.docId) {
        videoIdToSeriesMap.set(v.docId, seriesMap.get(v.seriesId)!);
      }
    }

    const seriesGrantBuckets = new Map<
      string,
      {
        series: VideoSeries;
        directSeriesGrant?: VideoGrant;
        videoGrants: Map<string, VideoGrant>;
      }
    >();

    const standaloneGrants: VideoGrant[] = [];

    for (const grant of grants) {
      const targetId = grant.videoId || grant.docId;
      if (!targetId) continue;

      if (seriesMap.has(targetId)) {
        const series = seriesMap.get(targetId)!;
        let bucket = seriesGrantBuckets.get(series.seriesId);
        if (!bucket) {
          bucket = { series, videoGrants: new Map() };
          seriesGrantBuckets.set(series.seriesId, bucket);
        }
        bucket.directSeriesGrant = grant;
      } else if (videoIdToSeriesMap.has(targetId)) {
        const series = videoIdToSeriesMap.get(targetId)!;
        let bucket = seriesGrantBuckets.get(series.seriesId);
        if (!bucket) {
          bucket = { series, videoGrants: new Map() };
          seriesGrantBuckets.set(series.seriesId, bucket);
        }
        bucket.videoGrants.set(targetId, grant);
      } else {
        standaloneGrants.push(grant);
      }
    }

    const result: GroupedSeriesGrant[] = [];

    // Process series buckets
    for (const [, bucket] of seriesGrantBuckets) {
      const { series, directSeriesGrant, videoGrants } = bucket;
      const isDirectSeriesGrant = !!directSeriesGrant;

      const constituentVideos = series.videos || [];
      const itemMap = new Map<string, GroupedGrantItem>();

      for (let i = 0; i < constituentVideos.length; i++) {
        const v = constituentVideos[i];
        const vGrant = videoGrants.get(v.docId);
        const isGranted = isDirectSeriesGrant || !!vGrant;
        const grantObj = vGrant || directSeriesGrant;

        itemMap.set(v.docId, {
          videoId: v.docId,
          title: v.title,
          partIndex: v.seriesPartIndex ?? i + 1,
          durationSeconds: v.durationSeconds,
          isGranted,
          grant: grantObj,
          grantKind: grantObj?.grantKind || VideoGrantKind.AdminGrant,
          grantedAt: grantObj?.grantedAt,
          notes: grantObj?.notes,
          videoItem: v,
        });
      }

      // Extra video grants not in series.videos
      for (const [vId, vGrant] of videoGrants) {
        if (!itemMap.has(vId)) {
          const v = videoMap.get(vId);
          itemMap.set(vId, {
            videoId: vId,
            title: v?.title || vId,
            partIndex: v?.seriesPartIndex,
            durationSeconds: v?.durationSeconds,
            isGranted: true,
            grant: vGrant,
            grantKind: vGrant.grantKind || VideoGrantKind.AdminGrant,
            grantedAt: vGrant.grantedAt,
            notes: vGrant.notes,
            videoItem: v,
          });
        }
      }

      const items = Array.from(itemMap.values()).sort((a, b) => {
        const pA = a.partIndex ?? 9999;
        const pB = b.partIndex ?? 9999;
        if (pA !== pB) return pA - pB;
        return a.title.localeCompare(b.title);
      });

      const totalVideosCount = Math.max(
        series.videoCount || 0,
        items.length,
        1,
      );
      const grantedVideosCount = isDirectSeriesGrant
        ? totalVideosCount
        : items.filter((it) => it.isGranted).length;
      const isFullSeriesGranted =
        isDirectSeriesGrant ||
        (grantedVideosCount >= totalVideosCount && totalVideosCount > 0);

      const allDates = [
        directSeriesGrant?.grantedAt,
        ...Array.from(videoGrants.values()).map((g) => g.grantedAt),
      ].filter(Boolean) as string[];
      allDates.sort();
      const latestGrantedAt = allDates[allDates.length - 1];

      const grantKind =
        directSeriesGrant?.grantKind ||
        Array.from(videoGrants.values())[0]?.grantKind ||
        VideoGrantKind.AdminGrant;

      const notes =
        directSeriesGrant?.notes ||
        Array.from(videoGrants.values()).find((g) => g.notes)?.notes;

      result.push({
        id: series.seriesId,
        isSeries: true,
        seriesId: series.seriesId,
        title: series.title,
        subtitle: isFullSeriesGranted
          ? `All ${totalVideosCount} videos granted`
          : `${grantedVideosCount} of ${totalVideosCount} videos granted`,
        description: series.description,
        totalVideosCount,
        grantedVideosCount,
        isFullSeriesGranted,
        grantKind,
        latestGrantedAt,
        notes,
        items,
      });
    }

    // Process standalone / uncataloged grants
    for (const grant of standaloneGrants) {
      const targetId = grant.videoId || grant.docId;
      const v = videoMap.get(targetId);

      result.push({
        id: targetId,
        isSeries: false,
        seriesId: undefined,
        title: v?.title || targetId,
        subtitle: v ? 'Single Video' : 'Target ID Grant',
        description: v?.description,
        totalVideosCount: 1,
        grantedVideosCount: 1,
        isFullSeriesGranted: true,
        grantKind: grant.grantKind || VideoGrantKind.AdminGrant,
        latestGrantedAt: grant.grantedAt,
        notes: grant.notes,
        items: [
          {
            videoId: targetId,
            title: v?.title || targetId,
            partIndex: v?.seriesPartIndex,
            durationSeconds: v?.durationSeconds,
            isGranted: true,
            grant,
            grantKind: grant.grantKind || VideoGrantKind.AdminGrant,
            grantedAt: grant.grantedAt,
            notes: grant.notes,
            videoItem: v,
          },
        ],
      });
    }

    return result.sort((a, b) => {
      const dateA = a.latestGrantedAt || '';
      const dateB = b.latestGrantedAt || '';
      if (dateA !== dateB) return dateB.localeCompare(dateA);
      return a.title.localeCompare(b.title);
    });
  });

  totalGrantedVideosCount = computed<number>(() => {
    return this.groupedVideoGrants().reduce(
      (sum, g) => sum + g.grantedVideosCount,
      0,
    );
  });

  formatDuration(seconds?: number): string {
    if (!seconds || seconds <= 0) return '0 min';
    const hours = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    if (hours > 0) {
      return `${hours}h ${mins > 0 ? mins + 'm' : ''}`.trim();
    }
    if (mins > 0) {
      return `${mins}m${secs > 0 && mins < 5 ? ` ${secs}s` : ''}`;
    }
    return `${secs}s`;
  }

  formatGrantDate(isoDate?: string): string {
    if (!isoDate) return '';
    return isoDate.split('T')[0] || isoDate;
  }

  formatGrantKind(kind?: string): string {
    switch (kind) {
      case VideoGrantKind.StripePurchase:
        return 'Purchase';
      case VideoGrantKind.GiftPurchase:
        return 'Gift';
      case VideoGrantKind.EventAttendance:
        return 'Event Recording';
      case VideoGrantKind.Complimentary:
        return 'Complimentary';
      case VideoGrantKind.AdminGrant:
        return 'Admin Grant';
      default:
        return kind || 'Granted';
    }
  }
}
