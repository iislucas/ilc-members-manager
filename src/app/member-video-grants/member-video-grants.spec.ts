import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { describe, it, expect, beforeEach, vi, Mock } from 'vitest';
import { User } from 'firebase/auth';
import { MemberVideoGrantsComponent } from './member-video-grants';
import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService, UserDetails } from '../firebase-state.service';
import { ROUTING_CONFIG, initPathPatterns } from '../app.config';
import { initMember, Member } from '../../../functions/src/data-model/members';
import {
  VideoGrant,
  VideoGrantKind,
  VideoItem,
  VideoSeries,
  initVideoGrant,
  initVideoItem,
} from '../../../functions/src/data-model/vod';
import { SearchableSet } from '../searchable-set';

describe('MemberVideoGrantsComponent', () => {
  let component: MemberVideoGrantsComponent;
  let fixture: ComponentFixture<MemberVideoGrantsComponent>;
  let dataServiceMock: {
    members: SearchableSet<'docId', Member>;
    videos: SearchableSet<'docId', VideoItem>;
    myVideoGrants: SearchableSet<'docId', VideoGrant>;
    getVideoSeriesList: Mock;
    getMemberVideoGrants: Mock;
  };
  let firebaseStateMock: {
    user: ReturnType<typeof signal<UserDetails | null>>;
    isAuthReady: ReturnType<typeof signal<boolean>>;
  };

  const sampleMember: Member = {
    ...initMember(),
    docId: 'mem-1',
    memberId: 'US001',
    name: 'Test Member',
    emails: ['test@example.com'],
  };

  const sampleVideo1: VideoItem = {
    ...initVideoItem(),
    docId: 'vid-1',
    title: 'Spinning Hands Part 1',
    seriesId: 'series-spin',
    seriesTitle: 'Spinning Hands Series',
    seriesPartIndex: 1,
    durationSeconds: 900, // 15m
    isPublished: true,
  };

  const sampleVideo2: VideoItem = {
    ...initVideoItem(),
    docId: 'vid-2',
    title: 'Spinning Hands Part 2',
    seriesId: 'series-spin',
    seriesTitle: 'Spinning Hands Series',
    seriesPartIndex: 2,
    durationSeconds: 1500, // 25m
    isPublished: true,
  };

  const sampleSeries: VideoSeries = {
    seriesId: 'series-spin',
    title: 'Spinning Hands Series',
    description: 'Master the art of spinning hands.',
    videoCount: 2,
    totalDurationSeconds: 2400,
    tags: [],
    videos: [sampleVideo1, sampleVideo2],
  };

  const sampleStandaloneVideo: VideoItem = {
    ...initVideoItem(),
    docId: 'vid-standalone',
    title: 'Standalone Workshop',
    durationSeconds: 3600, // 1h
    isPublished: true,
  };

  beforeEach(async () => {
    dataServiceMock = {
      members: new SearchableSet<'docId', Member>(['name', 'memberId'], 'docId', [sampleMember]),
      videos: new SearchableSet<'docId', VideoItem>(['title'], 'docId', [
        sampleVideo1,
        sampleVideo2,
        sampleStandaloneVideo,
      ]),
      myVideoGrants: new SearchableSet<'docId', VideoGrant>(['videoId'], 'docId', []),
      getVideoSeriesList: vi.fn().mockReturnValue([sampleSeries]),
      getMemberVideoGrants: vi.fn().mockResolvedValue([]),
    };

    firebaseStateMock = {
      user: signal<UserDetails | null>({
        isAdmin: false,
        member: sampleMember,
        schoolsManaged: [],
        firebaseUser: { email: 'test@example.com' } as User,
        memberProfiles: [sampleMember],
      } as UserDetails),
      isAuthReady: signal(true),
    };

    await TestBed.configureTestingModule({
      imports: [MemberVideoGrantsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: DataManagerService, useValue: dataServiceMock },
        { provide: FirebaseStateService, useValue: firebaseStateMock },
        {
          provide: ROUTING_CONFIG,
          useValue: { validPathPatterns: initPathPatterns },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(MemberVideoGrantsComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('groups full series grant and constituent video grants into a single series row for own profile', () => {
    const grants: VideoGrant[] = [
      {
        ...initVideoGrant('series-spin', 'mem-1'),
        grantKind: VideoGrantKind.StripePurchase,
        grantedAt: '2026-09-15T12:00:00.000Z',
        notes: 'Full series grant for student',
      },
      {
        ...initVideoGrant('vid-1', 'mem-1'),
        grantKind: VideoGrantKind.StripePurchase,
        grantedAt: '2026-09-15T12:00:01.000Z',
      },
      {
        ...initVideoGrant('vid-2', 'mem-1'),
        grantKind: VideoGrantKind.StripePurchase,
        grantedAt: '2026-09-15T12:00:02.000Z',
      },
    ];

    dataServiceMock.myVideoGrants.setEntries(grants);

    const grouped = component.groupedVideoGrants();
    expect(grouped.length).toBe(1);

    const seriesRow = grouped[0];
    expect(seriesRow.id).toBe('series-spin');
    expect(seriesRow.isSeries).toBe(true);
    expect(seriesRow.title).toBe('Spinning Hands Series');
    expect(seriesRow.description).toBe('Master the art of spinning hands.');
    expect(seriesRow.totalVideosCount).toBe(2);
    expect(seriesRow.grantedVideosCount).toBe(2);
    expect(seriesRow.isFullSeriesGranted).toBe(true);
    expect(seriesRow.subtitle).toBe('All 2 videos granted');
    expect(seriesRow.notes).toBe('Full series grant for student');
    expect(seriesRow.items.length).toBe(2);
    expect(seriesRow.items[0].videoId).toBe('vid-1');
    expect(seriesRow.items[0].isGranted).toBe(true);
    expect(seriesRow.items[0].partIndex).toBe(1);
    expect(seriesRow.items[1].videoId).toBe('vid-2');
    expect(seriesRow.items[1].isGranted).toBe(true);
    expect(seriesRow.items[1].partIndex).toBe(2);
  });

  it('reflects partial series grant when only one video is granted', () => {
    dataServiceMock.myVideoGrants.setEntries([
      {
        ...initVideoGrant('vid-1', 'mem-1'),
        grantKind: VideoGrantKind.AdminGrant,
        grantedAt: '2026-09-15T12:00:01.000Z',
      },
    ]);

    const grouped = component.groupedVideoGrants();
    expect(grouped.length).toBe(1);
    const seriesRow = grouped[0];
    expect(seriesRow.totalVideosCount).toBe(2);
    expect(seriesRow.grantedVideosCount).toBe(1);
    expect(seriesRow.isFullSeriesGranted).toBe(false);
    expect(seriesRow.subtitle).toBe('1 of 2 videos granted');
    expect(seriesRow.items.find((i) => i.videoId === 'vid-1')?.isGranted).toBe(true);
    expect(seriesRow.items.find((i) => i.videoId === 'vid-2')?.isGranted).toBe(false);
  });

  it('lists standalone video grant and uncataloged target ID grant cleanly', () => {
    dataServiceMock.myVideoGrants.setEntries([
      {
        ...initVideoGrant('vid-standalone', 'mem-1'),
        grantKind: VideoGrantKind.StripePurchase,
        grantedAt: '2026-09-14T10:00:00.000Z',
      },
      {
        ...initVideoGrant('unknown-id-123', 'mem-1'),
        grantKind: VideoGrantKind.AdminGrant,
        grantedAt: '2026-09-10T00:00:00.000Z',
      },
    ]);

    const grouped = component.groupedVideoGrants();
    expect(grouped.length).toBe(2);
    expect(grouped[0].id).toBe('vid-standalone');
    expect(grouped[0].title).toBe('Standalone Workshop');
    expect(grouped[0].subtitle).toBe('Single Video');
    expect(grouped[1].id).toBe('unknown-id-123');
    expect(grouped[1].title).toBe('unknown-id-123');
    expect(grouped[1].subtitle).toBe('Target ID Grant');
  });

  it('toggles series fold and supports expandAll and collapseAll', () => {
    dataServiceMock.myVideoGrants.setEntries([
      initVideoGrant('series-spin', 'mem-1'),
      initVideoGrant('vid-standalone', 'mem-1'),
    ]);

    expect(component.isSeriesExpanded('series-spin')).toBe(false);
    component.toggleSeriesFold('series-spin');
    expect(component.isSeriesExpanded('series-spin')).toBe(true);
    component.toggleSeriesFold('series-spin');
    expect(component.isSeriesExpanded('series-spin')).toBe(false);

    component.expandAllSeries();
    expect(component.isSeriesExpanded('series-spin')).toBe(true);
    expect(component.isSeriesExpanded('vid-standalone')).toBe(true);

    component.collapseAllSeries();
    expect(component.isSeriesExpanded('series-spin')).toBe(false);
    expect(component.isSeriesExpanded('vid-standalone')).toBe(false);
  });

  it('formats durations and grant kinds cleanly', () => {
    expect(component.formatDuration(0)).toBe('0 min');
    expect(component.formatDuration(45)).toBe('45s');
    expect(component.formatDuration(900)).toBe('15m');
    expect(component.formatDuration(3600)).toBe('1h');
    expect(component.formatDuration(5400)).toBe('1h 30m');

    expect(component.formatGrantKind(VideoGrantKind.StripePurchase)).toBe('Purchase');
    expect(component.formatGrantKind(VideoGrantKind.GiftPurchase)).toBe('Gift');
    expect(component.formatGrantKind(VideoGrantKind.AdminGrant)).toBe('Admin Grant');
    expect(component.formatGrantKind(VideoGrantKind.EventAttendance)).toBe('Event Recording');
    expect(component.formatGrantKind(VideoGrantKind.Complimentary)).toBe('Complimentary');
  });

  it('renders series row in DOM and unfolds constituent videos on click', async () => {
    dataServiceMock.myVideoGrants.setEntries([
      {
        ...initVideoGrant('series-spin', 'mem-1'),
        grantKind: VideoGrantKind.StripePurchase,
        grantedAt: '2026-09-15T12:00:00.000Z',
        notes: 'Full series granted',
      },
    ]);

    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    const seriesRow = el.querySelector('.series-row') as HTMLElement;
    expect(seriesRow).toBeTruthy();
    expect(seriesRow.textContent).toContain('Spinning Hands Series');
    expect(seriesRow.textContent).toContain('All 2 videos granted');
    expect(el.querySelector('.nested-videos-table')).toBeNull();

    // Non-admin view hides raw Target ID column
    expect(el.querySelector('th.col-target-id')).toBeNull();

    seriesRow.click();
    fixture.detectChanges();
    await fixture.whenStable();

    const nestedTable = el.querySelector('.nested-videos-table');
    expect(nestedTable).toBeTruthy();
    expect(nestedTable?.querySelectorAll('.nested-video-row').length).toBe(2);
    expect(nestedTable?.textContent).toContain('Spinning Hands Part 1');
    expect(nestedTable?.textContent).toContain('Spinning Hands Part 2');
    expect(nestedTable?.textContent).toContain('15m');
    expect(nestedTable?.textContent).toContain('25m');
  });

  it('loads target member grants when memberId input is provided for admin view', async () => {
    const otherMember: Member = {
      ...initMember(),
      docId: 'mem-other',
      memberId: 'US099',
      name: 'Other Student',
      emails: ['other@example.com'],
    };
    dataServiceMock.members.setEntries([sampleMember, otherMember]);
    dataServiceMock.getMemberVideoGrants.mockResolvedValue([
      {
        ...initVideoGrant('series-spin', 'mem-other'),
        grantKind: VideoGrantKind.AdminGrant,
        grantedAt: '2026-10-01T00:00:00.000Z',
      },
    ]);
    firebaseStateMock.user.set({
      isAdmin: true,
      member: sampleMember,
      schoolsManaged: [],
      firebaseUser: { email: 'test@example.com' } as User,
      memberProfiles: [sampleMember],
    } as UserDetails);

    fixture.componentRef.setInput('memberId', 'US099');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(dataServiceMock.getMemberVideoGrants).toHaveBeenCalledWith('mem-other');
    expect(component.groupedVideoGrants().length).toBe(1);

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('app-member-row-header')).toBeTruthy();
    expect(el.querySelector('th.col-target-id')).toBeTruthy();
    expect(el.textContent).toContain('Spinning Hands Series');
  });

  it('displays empty state with catalog link when own user has no grants', async () => {
    dataServiceMock.myVideoGrants.setEntries([]);
    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain("You don't have any VOD video or series grants yet.");
    const browseLink = el.querySelector('.vod-grants-empty a[href="/videos"]');
    expect(browseLink).toBeTruthy();
  });
});
