import { FsTimestamp, GenericFsDoc, normalizeLastUpdated } from './base';

// ==================================================================
// # Video on Demand (VOD) Models
// ==================================================================

/** Access tiers determining who can stream the video. */
export enum VodAccessTier {
  Public = 'public',
  MembersOnly = 'members_only',
  InstructorsOnly = 'instructors_only',
  ClassVideoSubscribers = 'class_video_subscribers',
  DirectPurchase = 'direct_purchase',
  AdminOnly = 'admin_only',
}

/** Processing state of the video transcoding job. */
export enum VodStatus {
  None = 'none',
  Queued = 'queued',
  Transcoding = 'transcoding',
  Ready = 'ready',
  Failed = 'failed',
}

// Effective playback backend serving a streaming session.
export enum VodPlaybackSource {
  Bunny = 'bunny',
  Firebase = 'firebase',
}

// Optional admin override for canary testing Bunny Stream vs Firebase Storage.
export enum VodPreferredPlaybackSource {
  Auto = 'auto',
  Bunny = 'bunny',
  Firebase = 'firebase',
}

/** Source origin of an individual video access grant. */
export enum VideoGrantKind {
  StripePurchase = 'stripe_purchase',
  AdminGrant = 'admin_grant',
  EventAttendance = 'event_attendance',
  Complimentary = 'complimentary',
  GiftPurchase = 'gift_purchase',
}

/** Reference to a featured instructor credited on a video or series. */
export type VideoInstructorRef = {
  memberDocId: string; // Instructor's /members docId
  instructorId: string; // Cached instructor ID (e.g. "1")
  name: string; // Display name snapshot (e.g. "Sam Chin")
};

export type VideoItem = {
  docId: string; // Matches videoId / source uploadDocId
  sourceUploadDocId: string; // Original UploadItem docId in /members/{id}/uploads/
  sourceMemberDocId: string; // Member docId who uploaded the original video

  // Public Catalog & Search Metadata
  title: string; // Curated video title
  description: string; // Markdown or plain text description
  tags: string[]; // Searchable tags (e.g. ['spinning_hands', 'level_3', 'paris_2026'])

  // Instructor & Event Credits
  instructorDocId: string; // Primary/legacy featured instructor memberDocId
  instructorName: string; // Primary/legacy display name snapshot
  instructorId: string; // Primary/legacy cached instructor ID (e.g. "1")
  instructors: VideoInstructorRef[]; // Full ordered list of featured instructors (primary first)
  instructorDocIds: string[]; // Flat memberDocId array for Firestore array-contains queries
  eventDocId: string; // Linked IlcEvent docId (or '' if standalone)
  eventTitle: string; // Cached event title
  recordedDate: string; // YYYY-MM-DD
  location: string; // Venue / City

  // Access & Pricing Configuration
  accessTier: VodAccessTier; // Primary access tier (for backward compatibility)
  accessTiers: VodAccessTier[]; // Multiple allowed access tiers (e.g. [InstructorsOnly, ClassVideoSubscribers])
  isBuyable: boolean; // Whether one-off purchase is available
  isTrailer: boolean; // Whether this item is a standalone trailer/preview
  trailerVideoId: string; // Linked trailer VideoItem docId (e.g. 'vimeo_1189216257' or '')
  minLevel?: number; // Optional minimum student level requirement (e.g. Level 3+)
  priceCents?: number; // Direct purchase price in cents (e.g. 1500 for $15.00)
  currency?: string; // e.g. 'usd'
  stripeProductId?: string; // Stripe prod_... ID if purchasable
  stripePriceId?: string; // Stripe price_... ID if purchasable

  // Video Series / Collection Configuration
  seriesId?: string; // Identifier / slug of the parent series (e.g. 'understanding-spacing')
  seriesTitle?: string; // Curated title of the video series
  seriesDescription?: string; // Overview / description of the series
  seriesPartIndex?: number; // Part number / sequence index within the series (1, 2, 3...)
  seriesPriceCents?: number; // Direct purchase price in cents for the whole series (e.g. 4999 for $49.99)
  seriesStripeProductId?: string; // Stripe prod_... ID for purchasing the series
  seriesStripePriceId?: string; // Stripe price_... ID for purchasing the series

  // Publishing & Curation Flags
  isPublished: boolean; // Visible in public catalog
  featured: boolean; // Displayed in top hero banner
  publishedAt: string; // ISO Timestamp
  publishedByMemberDocId: string; // Admin who approved/published the video

  // Technical & Transcoding Data
  vodStatus: VodStatus; // Enum transcoding status
  vodJobId?: string; // GCP Transcoder Job ID
  vodError?: string; // Transcoding error log if failed
  forVodPageId?: string; // Optional linked VOD series page ID
  forVodSeriesTitle?: string; // Optional linked VOD series title
  vimeoSourceId?: string; // Original Vimeo video ID if imported
  vimeoLink?: string; // Original Vimeo URL if imported

  // Bunny Stream Hosting & Adaptive HLS Migration Metadata
  bunnyVideoId?: string; // Bunny Stream video GUID
  bunnyLibraryId?: string; // Bunny Stream Video Library ID
  bunnyStatus?: VodStatus; // Encoding status inside Bunny Stream
  bunnyUseForPlayback?: boolean; // Per-video cutover switch (false = staged canary; true = active for all users)
  bunnyResolutions?: string[]; // Encoded HLS renditions reported by Bunny (e.g. ['360p', '480p', '720p', '1080p'])
  bunnyStorageSizeBytes?: number; // Encoded storage footprint in Bunny Stream
  bunnyError?: string; // Last Bunny fetch/encoding error if failed
  bunnyMigratedAt?: string; // ISO timestamp when video was imported into Bunny Stream

  // Media Endpoints
  manifestUrl: string; // HLS master manifest (protected/CDN URL)
  thumbnailUrl: string; // Public CDN URL for poster image
  trailerUrl?: string; // Optional short preview trailer URL
  spriteSheetUrl?: string; // Scrubber preview sprite sheet (e.g. "spritesheet.jpg")
  spriteIntervalSeconds: number; // e.g. 5
  spriteWidth: number; // 160 px
  spriteHeight: number; // 90 px
  spriteColumnCount?: number; // Number of columns in sprite sheet (e.g. 5 or 10)
  spriteRowCount?: number; // Number of rows in sprite sheet (e.g. 5 or 10)
  spriteFrameCount?: number; // Total number of frames in sprite sheet (e.g. 25 or 100)

  // Video Metrics
  durationSeconds: number; // Total video length in seconds
  resolutions: string[]; // e.g. ['360p', '480p', '720p', '1080p']
  originalSize: number; // Raw upload size in bytes
  chapters?: { title: string; startSeconds: number }[]; // Optional video chapters / timestamps

  createdAt: string; // ISO Date
  lastUpdated: string; // ISO Date
};

/** Grouped collection of videos in a series with aggregated metrics and series-level pricing. */
export type VideoSeries = {
  seriesId: string;
  title: string;
  description: string;
  priceCents?: number;
  currency?: string;
  stripeProductId?: string;
  stripePriceId?: string;
  accessTier?: VodAccessTier;
  accessTiers?: VodAccessTier[];
  isPublished?: boolean;
  featured?: boolean;
  thumbnailUrl?: string;
  trailerVideoId?: string;
  instructorName?: string;
  instructorDocId?: string;
  instructorId?: string;
  instructors?: VideoInstructorRef[];
  instructorDocIds?: string[];
  eventDocId?: string;
  eventTitle?: string;
  recordedDate?: string;
  location?: string;
  tags: string[];
  videoCount: number;
  totalDurationSeconds: number;
  videos: VideoItem[]; // Ordered by seriesPartIndex ascending
};

type VideoInstructorLike = {
  instructors?: ReadonlyArray<Partial<VideoInstructorRef>>;
  instructorDocId?: string;
  instructorId?: string;
  instructorName?: string;
};

/**
 * Normalizes and deduplicates an ordered list of instructor references, falling
 * back to legacy scalar fields when `rawInstructors` is absent or empty.
 */
export function normalizeVideoInstructors(
  rawInstructors?: ReadonlyArray<Partial<VideoInstructorRef>> | null,
  legacy?: { instructorDocId?: string; instructorId?: string; instructorName?: string },
): VideoInstructorRef[] {
  const result: VideoInstructorRef[] = [];
  const seenKeys = new Set<string>();

  const pushRef = (raw: Partial<VideoInstructorRef>) => {
    const memberDocId = (raw.memberDocId || '').trim();
    const instructorId = (raw.instructorId || '').trim();
    const name = (raw.name || '').trim();
    if (!memberDocId && !instructorId && !name) return;
    const key = memberDocId
      ? `doc:${memberDocId}`
      : instructorId
        ? `id:${instructorId}`
        : `name:${name.toLowerCase()}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    result.push({ memberDocId, instructorId, name });
  };

  if (Array.isArray(rawInstructors)) {
    for (const item of rawInstructors) {
      if (item && typeof item === 'object') {
        pushRef(item);
      }
    }
  }

  if (result.length === 0 && legacy) {
    pushRef({
      memberDocId: legacy.instructorDocId,
      instructorId: legacy.instructorId,
      name: legacy.instructorName,
    });
  }

  return result;
}

/**
 * Builds both the new multi-instructor fields and mirrored legacy primary
 * instructor fields so old and new clients stay completely in sync.
 */
export function buildVideoInstructorFields(
  rawInstructors?: ReadonlyArray<Partial<VideoInstructorRef>> | null,
  legacy?: { instructorDocId?: string; instructorId?: string; instructorName?: string },
): {
  instructors: VideoInstructorRef[];
  instructorDocIds: string[];
  instructorDocId: string;
  instructorId: string;
  instructorName: string;
} {
  const instructors = normalizeVideoInstructors(rawInstructors, legacy);
  const instructorDocIds = Array.from(
    new Set(instructors.map((i) => i.memberDocId).filter((id) => id.length > 0)),
  );
  const primary = instructors[0];
  return {
    instructors,
    instructorDocIds,
    instructorDocId: primary?.memberDocId || '',
    instructorId: primary?.instructorId || '',
    instructorName: primary?.name || '',
  };
}

/** Returns all instructors credited on a video or series (with legacy fallback). */
export function getVideoInstructors(item?: VideoInstructorLike | null): VideoInstructorRef[] {
  if (!item) return [];
  return normalizeVideoInstructors(item.instructors, {
    instructorDocId: item.instructorDocId,
    instructorId: item.instructorId,
    instructorName: item.instructorName,
  });
}

/** Formats all instructor names on a video or series as a comma-separated string. */
export function formatVideoInstructorNames(item?: VideoInstructorLike | null): string {
  return getVideoInstructors(item)
    .map((i) => i.name)
    .filter((n) => n.length > 0)
    .join(', ');
}

/** Returns true if any credited instructor matches the given memberDocId or instructorId. */
export function videoHasInstructor(
  item: VideoInstructorLike | null | undefined,
  instructorIdOrDocId: string,
): boolean {
  const target = (instructorIdOrDocId || '').trim();
  if (!target || !item) return false;
  return getVideoInstructors(item).some(
    (i) => i.memberDocId === target || i.instructorId === target,
  );
}

/**
 * Extracts a robust series grouping identifier and series title for any video item.
 * Supports explicit seriesId, legacy forVodPageId, explicit seriesTitle, and heuristic
 * multi-part title patterns (e.g. "Title : Part 1", "Title - Part 1", "Title Part 1", "Title 1 of 2").
 */
export function getVideoSeriesGroupingKey(video: VideoItem): {
  key: string;
  isExplicitSeries: boolean;
  seriesTitle: string;
  partIndex?: number;
} {
  if (video.seriesId && video.seriesId.trim().length > 0) {
    return {
      key: `series_id:${video.seriesId.trim()}`,
      isExplicitSeries: true,
      seriesTitle: video.seriesTitle?.trim() || video.title,
      partIndex: video.seriesPartIndex,
    };
  }

  if (video.forVodPageId && video.forVodPageId.trim().length > 0) {
    return {
      key: `vod_page_id:${video.forVodPageId.trim()}`,
      isExplicitSeries: true,
      seriesTitle: video.forVodSeriesTitle?.trim() || video.seriesTitle?.trim() || video.title,
      partIndex: video.seriesPartIndex,
    };
  }

  if (video.seriesTitle && video.seriesTitle.trim().length > 0) {
    return {
      key: `series_title:${video.seriesTitle.trim().toLowerCase()}`,
      isExplicitSeries: true,
      seriesTitle: video.seriesTitle.trim(),
      partIndex: video.seriesPartIndex,
    };
  }

  // Heuristic pattern extraction from title
  const rawTitle = (video.title || '').trim();
  const partMatch = rawTitle.match(/^(.*?)\s*[:\-–]?\s*(?:(?:part|vol\.?|volume|episode|ep\.?)\s*(\d+|[ivx]+)|\b(\d+)\s+of\s+(\d+))\s*$/i);
  if (partMatch && partMatch[1] && partMatch[1].trim().length >= 2) {
    const baseTitle = partMatch[1].trim();
    let detectedPart: number | undefined = undefined;
    if (partMatch[2]) {
      const parsed = parseInt(partMatch[2], 10);
      if (!isNaN(parsed)) detectedPart = parsed;
      else {
        const romanMap: Record<string, number> = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
        detectedPart = romanMap[partMatch[2].toLowerCase()];
      }
    } else if (partMatch[3]) {
      detectedPart = parseInt(partMatch[3], 10);
    }

    return {
      key: `base_title:${baseTitle.toLowerCase()}`,
      isExplicitSeries: false,
      seriesTitle: baseTitle,
      partIndex: typeof video.seriesPartIndex === 'number' ? video.seriesPartIndex : detectedPart,
    };
  }

  // Heuristic pattern extraction from title (prefix e.g. "Part 1: Offering Hands" or "Part 1 - Offering Hands")
  const prefixPartMatch = rawTitle.match(/^(?:part|vol\.?|volume|episode|ep\.?)\s*(\d+|[ivx]+)\s*[:\-–]\s*(.*?)$/i);
  if (prefixPartMatch && prefixPartMatch[2] && prefixPartMatch[2].trim().length >= 2) {
    const baseTitle = prefixPartMatch[2].trim();
    let detectedPart: number | undefined = undefined;
    if (prefixPartMatch[1]) {
      const parsed = parseInt(prefixPartMatch[1], 10);
      if (!isNaN(parsed)) detectedPart = parsed;
      else {
        const romanMap: Record<string, number> = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
        detectedPart = romanMap[prefixPartMatch[1].toLowerCase()];
      }
    }

    return {
      key: `base_title:${baseTitle.toLowerCase()}`,
      isExplicitSeries: false,
      seriesTitle: baseTitle,
      partIndex: typeof video.seriesPartIndex === 'number' ? video.seriesPartIndex : detectedPart,
    };
  }

  return {
    key: '',
    isExplicitSeries: false,
    seriesTitle: rawTitle,
    partIndex: video.seriesPartIndex,
  };
}

/**
 * Finds the series a video belongs to within a grouped series list: first by its
 * explicit seriesId / legacy forVodPageId, otherwise the multi-part series that
 * contains it (e.g. grouped by a "Title : Part N" pattern). Returns null for
 * standalone videos.
 */
export function findSeriesForVideo(seriesList: VideoSeries[], video: VideoItem): VideoSeries | null {
  const directId = video.seriesId || video.forVodPageId;
  if (directId) {
    const direct = seriesList.find((s) => s.seriesId === directId);
    if (direct) return direct;
  }
  return (
    seriesList.find((s) => s.videos.length > 1 && s.videos.some((v) => v.docId === video.docId)) ??
    null
  );
}

/**
 * Groups an array of VideoItems into VideoSeries collections and standalone single videos.
 */
export function groupVideosIntoSeries(allVideos: VideoItem[]): {
  seriesList: VideoSeries[];
  standaloneVideos: VideoItem[];
} {
  const trailers = new Map<string, VideoItem>();
  for (const v of allVideos) {
    if (v.isTrailer) {
      trailers.set(v.docId, v);
    }
  }

  const groups = new Map<
    string,
    {
      key: string;
      isExplicitSeries: boolean;
      seriesTitle: string;
      videos: VideoItem[];
    }
  >();

  const standaloneVideos: VideoItem[] = [];

  for (const v of allVideos) {
    if (v.isTrailer) continue;

    const info = getVideoSeriesGroupingKey(v);
    if (!info.key) {
      standaloneVideos.push(v);
      continue;
    }

    const group = groups.get(info.key) || {
      key: info.key,
      isExplicitSeries: info.isExplicitSeries,
      seriesTitle: info.seriesTitle,
      videos: [],
    };
    group.videos.push(v);
    if (info.isExplicitSeries) {
      group.isExplicitSeries = true;
    }
    groups.set(info.key, group);
  }

  const seriesList: VideoSeries[] = [];

  for (const [, group] of groups) {
    // If not explicit series and only 1 video matched base title pattern, leave as standalone
    if (!group.isExplicitSeries && group.videos.length <= 1) {
      standaloneVideos.push(...group.videos);
      continue;
    }

    const sortedVids = [...group.videos].sort((a, b) => {
      const aInfo = getVideoSeriesGroupingKey(a);
      const bInfo = getVideoSeriesGroupingKey(b);
      const aPart = typeof aInfo.partIndex === 'number' ? aInfo.partIndex : 9999;
      const bPart = typeof bInfo.partIndex === 'number' ? bInfo.partIndex : 9999;
      if (aPart !== bPart) return aPart - bPart;
      return a.title.localeCompare(b.title);
    });

    const firstVid = sortedVids[0];
    const totalDuration = sortedVids.reduce((sum, v) => sum + (v.durationSeconds || 0), 0);
    const seriesId =
      sortedVids.find((v) => v.seriesId)?.seriesId ||
      sortedVids.find((v) => v.forVodPageId)?.forVodPageId ||
      group.key.replace(/^[a-z_]+:/, '');

    const title =
      sortedVids.find((v) => v.seriesTitle)?.seriesTitle ||
      sortedVids.find((v) => v.forVodSeriesTitle)?.forVodSeriesTitle ||
      group.seriesTitle ||
      firstVid?.title ||
      'Series';

    const desc =
      sortedVids.find((v) => v.seriesDescription)?.seriesDescription ||
      firstVid?.description ||
      '';

    const priceCents =
      sortedVids.find((v) => typeof v.seriesPriceCents === 'number')?.seriesPriceCents ??
      sortedVids.find((v) => typeof v.priceCents === 'number')?.priceCents;

    const stripePriceId =
      sortedVids.find((v) => v.seriesStripePriceId)?.seriesStripePriceId ||
      sortedVids.find((v) => v.stripePriceId)?.stripePriceId;

    const stripeProductId =
      sortedVids.find((v) => v.seriesStripeProductId)?.seriesStripeProductId ||
      sortedVids.find((v) => v.stripeProductId)?.stripeProductId;

    const trailerVidId = sortedVids.find((v) => v.trailerVideoId)?.trailerVideoId || '';
    const thumb =
      sortedVids.find((v) => v.thumbnailUrl)?.thumbnailUrl ||
      (trailerVidId && trailers.get(trailerVidId)?.thumbnailUrl) ||
      '';

    const seriesInstructorFields = buildVideoInstructorFields(
      sortedVids.flatMap((v) => getVideoInstructors(v)),
    );
    const allTags = Array.from(new Set(sortedVids.flatMap((v) => v.tags || [])));
    const allAccessTiers = Array.from(
      new Set(
        sortedVids.flatMap((v) =>
          Array.isArray(v.accessTiers) && v.accessTiers.length > 0
            ? v.accessTiers
            : (v.accessTier ? [v.accessTier] : [VodAccessTier.MembersOnly]),
        ),
      ),
    );

    seriesList.push({
      seriesId,
      title,
      description: desc,
      priceCents,
      currency: firstVid?.currency || 'usd',
      stripeProductId,
      stripePriceId,
      accessTier: allAccessTiers[0] || VodAccessTier.MembersOnly,
      accessTiers: allAccessTiers,
      isPublished: sortedVids.some((v) => v.isPublished),
      featured: sortedVids.some((v) => v.featured),
      thumbnailUrl: thumb,
      trailerVideoId: trailerVidId,
      instructorName: seriesInstructorFields.instructorName,
      instructorDocId: seriesInstructorFields.instructorDocId,
      instructorId: seriesInstructorFields.instructorId,
      instructors: seriesInstructorFields.instructors,
      instructorDocIds: seriesInstructorFields.instructorDocIds,
      eventDocId: sortedVids.find((v) => v.eventDocId)?.eventDocId || '',
      eventTitle: sortedVids.find((v) => v.eventTitle)?.eventTitle || '',
      recordedDate: sortedVids.find((v) => v.recordedDate)?.recordedDate || firstVid?.recordedDate || '',
      location: sortedVids.find((v) => v.location)?.location || firstVid?.location || '',
      tags: allTags,
      videoCount: sortedVids.length,
      totalDurationSeconds: totalDuration,
      videos: sortedVids,
    });
  }

  return { seriesList, standaloneVideos };
}

export function initVideoItem(): VideoItem {
  return {
    docId: '',
    sourceUploadDocId: '',
    sourceMemberDocId: '',
    title: '',
    description: '',
    tags: [],
    instructorDocId: '',
    instructorName: '',
    instructorId: '',
    instructors: [],
    instructorDocIds: [],
    eventDocId: '',
    eventTitle: '',
    recordedDate: '',
    location: '',
    accessTier: VodAccessTier.MembersOnly,
    accessTiers: [VodAccessTier.MembersOnly],
    isBuyable: false,
    isTrailer: false,
    trailerVideoId: '',
    seriesId: '',
    seriesTitle: '',
    seriesDescription: '',
    seriesStripeProductId: '',
    seriesStripePriceId: '',
    isPublished: false,
    featured: false,
    publishedAt: '',
    publishedByMemberDocId: '',
    vodStatus: VodStatus.None,
    manifestUrl: '',
    thumbnailUrl: '',
    bunnyVideoId: '',
    bunnyLibraryId: '',
    bunnyStatus: VodStatus.None,
    bunnyUseForPlayback: false,
    bunnyResolutions: [],
    bunnyError: '',
    bunnyMigratedAt: '',
    spriteIntervalSeconds: 5,
    spriteWidth: 160,
    spriteHeight: 90,
    spriteColumnCount: 5,
    spriteRowCount: 5,
    spriteFrameCount: 25,
    durationSeconds: 0,
    resolutions: [],
    originalSize: 0,
    createdAt: '',
    lastUpdated: '',
  };
}

export type VideoItemFsDoc = Omit<VideoItem, 'docId' | 'lastUpdated'> & {
  lastUpdated: FsTimestamp;
};

export function firestoreDocToVideoItem(doc: GenericFsDoc): VideoItem {
  const data = (doc.data() || {}) as Partial<VideoItemFsDoc>;
  const createdAt = data.createdAt || new Date().toISOString();
  const lastUpdated = normalizeLastUpdated(data.lastUpdated) || createdAt;
  const rawAccessTiers = Array.isArray(data.accessTiers) && data.accessTiers.length > 0
    ? data.accessTiers
    : (data.accessTier ? [data.accessTier] : [VodAccessTier.MembersOnly]);
  const isBuyable = Boolean(
    data.isBuyable ||
    rawAccessTiers.includes(VodAccessTier.DirectPurchase) ||
    (data.priceCents && data.priceCents > 0) ||
    (data.seriesPriceCents && data.seriesPriceCents > 0),
  );
  const seriesId = data.seriesId || data.forVodPageId || '';
  const seriesTitle = data.seriesTitle || data.forVodSeriesTitle || '';
  const instructorFields = buildVideoInstructorFields(data.instructors, {
    instructorDocId: data.instructorDocId,
    instructorId: data.instructorId,
    instructorName: data.instructorName,
  });
  return {
    ...initVideoItem(),
    ...data,
    docId: doc.id,
    tags: Array.isArray(data.tags) ? data.tags : [],
    resolutions: Array.isArray(data.resolutions) ? data.resolutions : [],
    ...instructorFields,
    accessTier: data.accessTier || rawAccessTiers[0] || VodAccessTier.MembersOnly,
    accessTiers: rawAccessTiers,
    isBuyable,
    isTrailer: Boolean(data.isTrailer),
    trailerVideoId: data.trailerVideoId || '',
    seriesId,
    seriesTitle,
    seriesDescription: data.seriesDescription || '',
    seriesPartIndex: typeof data.seriesPartIndex === 'number' ? data.seriesPartIndex : undefined,
    seriesPriceCents: typeof data.seriesPriceCents === 'number' ? data.seriesPriceCents : undefined,
    seriesStripeProductId: data.seriesStripeProductId || '',
    seriesStripePriceId: data.seriesStripePriceId || '',
    forVodPageId: data.forVodPageId || seriesId,
    forVodSeriesTitle: data.forVodSeriesTitle || seriesTitle,
    vimeoSourceId: data.vimeoSourceId || '',
    vimeoLink: data.vimeoLink || '',
    bunnyVideoId: typeof data.bunnyVideoId === 'string' ? data.bunnyVideoId.trim() : '',
    bunnyLibraryId: typeof data.bunnyLibraryId === 'string' ? data.bunnyLibraryId.trim() : '',
    bunnyStatus: data.bunnyStatus || VodStatus.None,
    bunnyUseForPlayback: Boolean(data.bunnyUseForPlayback),
    bunnyResolutions: Array.isArray(data.bunnyResolutions) ? data.bunnyResolutions : [],
    bunnyStorageSizeBytes: typeof data.bunnyStorageSizeBytes === 'number' ? data.bunnyStorageSizeBytes : undefined,
    bunnyError: typeof data.bunnyError === 'string' ? data.bunnyError : '',
    bunnyMigratedAt: typeof data.bunnyMigratedAt === 'string' ? data.bunnyMigratedAt : '',
    vodStatus: data.vodStatus || VodStatus.None,
    spriteColumnCount: typeof data.spriteColumnCount === 'number' ? data.spriteColumnCount : 5,
    spriteRowCount: typeof data.spriteRowCount === 'number' ? data.spriteRowCount : 5,
    spriteFrameCount: typeof data.spriteFrameCount === 'number' ? data.spriteFrameCount : 25,
    createdAt,
    lastUpdated,
  };
}

export type VideoGrant = {
  docId: string; // Matches videoId
  videoId: string; // Matches VideoItem docId
  memberDocId: string; // Member document ID
  memberEmail: string; // Email snapshot
  grantKind: VideoGrantKind; // Enum: StripePurchase, AdminGrant, etc.
  orderDocId?: string; // Reference to /orders/{orderDocId}
  stripeSessionId?: string; // Stripe checkout session ID
  amountPaidCents?: number; // In cents
  grantedByMemberDocId?: string; // Admin docId if granted manually
  giftedByMemberDocId?: string; // Member docId of gift sender
  giftedByName?: string; // Display name snapshot of gift sender
  giftedByEmail?: string; // Email snapshot of gift sender
  giftMessage?: string; // Optional personal message from gift sender
  notes?: string; // Reason / reference notes
  grantedAt: string; // ISO Timestamp
  expiresAt?: string; // Optional expiration timestamp (for rentals or temporary access)
};

export type VideoGrantFsDoc = Omit<VideoGrant, 'docId'>;

/** Maximum length of the recipient-facing message on an admin grant notification. */
export const GRANT_NOTIFICATION_MESSAGE_MAX_LENGTH = 2000;

/**
 * Request for the admin-only `grantVideoAccess` callable. Every admin grant is
 * stored as VideoGrantKind.AdminGrant (paid member-to-member gifts are a
 * separate flow via Stripe checkout).
 */
export interface GrantVideoAccessRequest {
  targetType: 'video' | 'series';
  targetId: string;
  /** Any email address; the recipient need not have a member record. */
  recipientEmail: string;
  recipientMemberDocId?: string;
  recipientName?: string;
  /** Private note stored on the grant; shown only to admins in the access list. */
  notes?: string;
  /**
   * Optional expiry: an ISO date-time, or a YYYY-MM-DD date meaning the end of
   * that day (UTC). Must be in the future. See normalizeGrantExpiry().
   */
  expiresAt?: string;
  /** Notify the recipient (in-app if they have a member account, plus email). Defaults to true. */
  sendNotification?: boolean;
  /**
   * Recipient-facing notification text (markdown), at most
   * GRANT_NOTIFICATION_MESSAGE_MAX_LENGTH characters. May contain the
   * placeholders in GRANT_MESSAGE_PLACEHOLDERS, filled in server-side. Ignored
   * when sendNotification is false; a generic message is used if empty.
   */
  notificationMessage?: string;
}

export interface GrantVideoAccessResponse {
  success: boolean;
  grantedCount: number;
  recipientEmail: string;
  recipientMemberDocId?: string;
  /** True if an in-app notification was created (requires a member account). */
  notifiedInApp: boolean;
  /** True if an email send was attempted (email not turned off for this kind). */
  emailSent: boolean;
}

/** Placeholders an admin can use in a grant notification message (filled in server-side). */
export const GRANT_MESSAGE_PLACEHOLDERS = {
  title: '{title}',
  name: '{name}',
} as const;

/** Replaces GRANT_MESSAGE_PLACEHOLDERS in an admin-authored grant message. */
export function fillGrantMessagePlaceholders(message: string, values: { title: string; name: string }): string {
  return message
    .split(GRANT_MESSAGE_PLACEHOLDERS.title).join(values.title)
    .split(GRANT_MESSAGE_PLACEHOLDERS.name).join(values.name);
}

/**
 * Validates and normalises a grant expiry to an ISO timestamp. Accepts an ISO
 * date-time, or YYYY-MM-DD meaning the end of that day (UTC). Returns
 * undefined for no expiry; throws an Error (with a user-facing message) if the
 * value is unparseable or not in the future relative to `now`.
 */
export function normalizeGrantExpiry(raw: string | undefined | null, now: Date = new Date()): string | undefined {
  const value = (raw || '').trim();
  if (!value) return undefined;
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T23:59:59.999Z` : value;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    throw new Error('The expiry date is not a valid date.');
  }
  if (date.getTime() <= now.getTime()) {
    throw new Error('The expiry date must be in the future.');
  }
  return date.toISOString();
}

/** True if the grant has no expiry or has not expired yet. */
export function isVideoGrantActive(grant: { expiresAt?: string }, now: Date = new Date()): boolean {
  if (!grant.expiresAt) return true;
  const expires = new Date(grant.expiresAt);
  // An unparseable expiry is treated as expired (fail closed).
  return !Number.isNaN(expires.getTime()) && expires.getTime() >= now.getTime();
}

export function initVideoGrant(videoId = '', memberDocId = ''): VideoGrant {
  return {
    docId: videoId,
    videoId,
    memberDocId,
    memberEmail: '',
    grantKind: VideoGrantKind.StripePurchase,
    grantedAt: new Date().toISOString(),
  };
}

export function firestoreDocToVideoGrant(doc: GenericFsDoc): VideoGrant {
  const data = (doc.data() || {}) as Partial<VideoGrantFsDoc>;
  return {
    ...initVideoGrant(doc.id, data.memberDocId || ''),
    ...data,
    docId: doc.id,
    grantKind: data.grantKind || VideoGrantKind.StripePurchase,
    giftedByMemberDocId: data.giftedByMemberDocId || undefined,
    giftedByName: data.giftedByName || undefined,
    giftedByEmail: data.giftedByEmail || undefined,
    giftMessage: data.giftMessage || undefined,
    grantedAt: data.grantedAt || new Date().toISOString(),
  };
}

export type VideoProgress = {
  docId: string; // Matches videoId
  videoId: string; // Matches VideoItem docId
  memberDocId: string;
  lastPositionSeconds: number; // e.g. 420.5
  durationSeconds: number; // Total video length
  completed: boolean; // true if >= 90% watched
  completedAt?: string; // ISO Timestamp
  lastWatchedAt: string; // ISO Timestamp
};

export type VideoProgressFsDoc = Omit<VideoProgress, 'docId'>;

export function initVideoProgress(videoId = '', memberDocId = ''): VideoProgress {
  return {
    docId: videoId,
    videoId,
    memberDocId,
    lastPositionSeconds: 0,
    durationSeconds: 0,
    completed: false,
    lastWatchedAt: new Date().toISOString(),
  };
}

export function firestoreDocToVideoProgress(doc: GenericFsDoc): VideoProgress {
  const data = (doc.data() || {}) as Partial<VideoProgressFsDoc>;
  return {
    ...initVideoProgress(doc.id, data.memberDocId || ''),
    ...data,
    docId: doc.id,
    lastWatchedAt: data.lastWatchedAt || new Date().toISOString(),
  };
}

export type VideoTagMeta = {
  tag: string; // Short identifier / slug (e.g. "spinning_hands", "level_3")
  label?: string; // Human-readable title (e.g. "Spinning Hands")
  description: string; // Explanatory summary displayed on hover tooltip
  category?: string; // Optional group for future organization
  createdAt?: string; // ISO timestamp
  lastUpdated?: string; // ISO timestamp
};

export function initVideoTagMeta(tag = '', description = '', label = ''): VideoTagMeta {
  return {
    tag,
    label: label || tag,
    description,
    createdAt: new Date().toISOString(),
    lastUpdated: new Date().toISOString(),
  };
}

export type SystemVideoTagsDoc = {
  tags: Record<string, VideoTagMeta>;
  lastUpdated: string;
};

export type SystemTagsDoc = SystemVideoTagsDoc;

export type TagItem = {
  tag: string;
  label?: string;
  description?: string;
};

export function initSystemVideoTagsDoc(): SystemVideoTagsDoc {
  return {
    tags: {},
    lastUpdated: '',
  };
}

export const initSystemTagsDoc = initSystemVideoTagsDoc;

// ==================================================================
// # Video Time-Ranges & Annotations
// ==================================================================

export type VideoTimeRange = {
  id: string; // Unique identifier (e.g. timestamp or uuid)
  name: string; // Short title / label for the time range
  description?: string; // Optional longer notes / description
  startSeconds: number; // Start timestamp in seconds
  endSeconds: number; // End timestamp in seconds
  createdAt?: string; // ISO timestamp
  updatedAt?: string; // ISO timestamp
};

export type MemberVideoTimeRanges = {
  docId: string; // Matches videoId
  videoId: string; // Matches VideoItem docId
  memberDocId: string; // Member docId who created these annotations
  ranges: VideoTimeRange[]; // List of customer time ranges
  lastUpdated: string; // ISO timestamp
};

export type MemberVideoTimeRangesFsDoc = Omit<MemberVideoTimeRanges, 'docId'>;

export function initMemberVideoTimeRanges(videoId = '', memberDocId = ''): MemberVideoTimeRanges {
  return {
    docId: videoId,
    videoId,
    memberDocId,
    ranges: [],
    lastUpdated: new Date().toISOString(),
  };
}

export function firestoreDocToMemberVideoTimeRanges(doc: GenericFsDoc): MemberVideoTimeRanges {
  const data = (doc.data() || {}) as Partial<MemberVideoTimeRangesFsDoc>;
  const rawRanges = Array.isArray(data.ranges) ? data.ranges : [];
  const normalizedRanges: VideoTimeRange[] = rawRanges.map((r, idx) => ({
    id: r.id || `tr_${idx}_${Date.now()}`,
    name: r.name || '',
    description: r.description || '',
    startSeconds: typeof r.startSeconds === 'number' ? r.startSeconds : 0,
    endSeconds: typeof r.endSeconds === 'number' ? r.endSeconds : 0,
    createdAt: r.createdAt || new Date().toISOString(),
    updatedAt: r.updatedAt || new Date().toISOString(),
  }));

  return {
    ...initMemberVideoTimeRanges(doc.id, data.memberDocId || ''),
    ...data,
    docId: doc.id,
    ranges: normalizedRanges,
    lastUpdated: normalizeLastUpdated(data.lastUpdated),
  };
}

/**
 * Resolves the hierarchical free access tier for a video item or series based on member status hierarchy:
 * 1. Public: anyone can view for free.
 * 2. MembersOnly: active members & instructors can view for free.
 * 3. InstructorsOnly: licensed instructors can view for free.
 * 4. AdminOnly: no free access (only admins can view without purchase/subscription).
 */
export function getVodFreeAccessTier(item: {
  accessTiers?: VodAccessTier[];
  accessTier?: VodAccessTier;
}): VodAccessTier {
  const tiers = Array.isArray(item.accessTiers) && item.accessTiers.length > 0
    ? item.accessTiers
    : (item.accessTier ? [item.accessTier] : [VodAccessTier.MembersOnly]);

  if (tiers.includes(VodAccessTier.Public)) {
    return VodAccessTier.Public;
  }
  if (tiers.includes(VodAccessTier.MembersOnly)) {
    return VodAccessTier.MembersOnly;
  }
  if (tiers.includes(VodAccessTier.InstructorsOnly)) {
    return VodAccessTier.InstructorsOnly;
  }
  if (tiers.includes(VodAccessTier.AdminOnly)) {
    return VodAccessTier.AdminOnly;
  }
  return VodAccessTier.AdminOnly;
}

/**
 * Checks whether class video subscribers have streaming access to the item or series.
 */
export function hasClassVideoSubscriberAccess(item: {
  accessTiers?: VodAccessTier[];
  accessTier?: VodAccessTier;
}): boolean {
  if (Array.isArray(item.accessTiers) && item.accessTiers.includes(VodAccessTier.ClassVideoSubscribers)) {
    return true;
  }
  return item.accessTier === VodAccessTier.ClassVideoSubscribers;
}

/**
 * Formats the human-readable display label for a free access tier chip.
 */
export function getVodFreeAccessLabel(tier: VodAccessTier): string {
  switch (tier) {
    case VodAccessTier.Public:
      return 'Public';
    case VodAccessTier.MembersOnly:
      return 'Members';
    case VodAccessTier.InstructorsOnly:
      return 'Instructors';
    case VodAccessTier.AdminOnly:
    default:
      return 'Admin only';
  }
}

