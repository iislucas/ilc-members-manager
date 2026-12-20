/* manage-vod-upload.spec.ts
 *
 * Unit tests for ManageVodUploadComponent.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ManageVodUploadComponent, UploadFileEntry } from './manage-vod-upload';
import { DataManagerService } from '../data-manager.service';
import { FirebaseStateService } from '../firebase-state.service';
import { RoutingService } from '../routing.service';
import { initVideoItem, VideoItem, VideoSeries, VodAccessTier, VodStatus } from '../../../functions/src/data-model/vod';
import { SearchableSet } from '../searchable-set';
import { signal, WritableSignal } from '@angular/core';
import { ResumableUploadService } from './resumable-upload.service';

// Mock image-utils
vi.mock('../image-utils', () => ({
  makeThumbnail: vi.fn().mockResolvedValue(new Blob(['thumb'], { type: 'image/jpeg' })),
}));

const { MockTask } = vi.hoisted(() => {
  class MockTask {
    on = vi.fn((event: string, onNext?: any, onError?: any, onComplete?: any) => {
      if (onComplete) {
        setTimeout(() => onComplete(), 0);
      }
    });
    pause = vi.fn();
    resume = vi.fn();
    cancel = vi.fn();
  }
  return { MockTask };
});

// Mock firebase/storage
vi.mock('firebase/storage', () => ({
  getStorage: vi.fn().mockReturnValue({ maxUploadRetryTime: 600000 }),
  ref: vi.fn().mockReturnValue({}),
  uploadBytes: vi.fn().mockResolvedValue({}),
  uploadBytesResumable: vi.fn().mockReturnValue(new MockTask()),
  getDownloadURL: vi.fn().mockResolvedValue('https://storage.googleapis.com/test-url'),
  _UploadTask: MockTask,
  _FbsBlob: class {},
}));

describe('ManageVodUploadComponent', () => {
  let component: ManageVodUploadComponent;
  let fixture: ComponentFixture<ManageVodUploadComponent>;

  let mockDataService: {
    videos: {
      entries: WritableSignal<VideoItem[]>;
      get: (id: string) => VideoItem | undefined;
    };
    instructors: SearchableSet<'instructorId', any>;
    tagsSet: SearchableSet<'tag', any>;
    events: SearchableSet<'docId', any>;
    getVideoSeriesList: ReturnType<typeof vi.fn>;
    createUploadItem: ReturnType<typeof vi.fn>;
    transcodeVideoForVod: ReturnType<typeof vi.fn>;
  };

  let mockFirebaseState: {
    user: WritableSignal<any>;
    app: any;
  };

  let mockRoutingService: {
    hrefForView: ReturnType<typeof vi.fn>;
  };

  let mockResumableService: {
    getStorageInstance: ReturnType<typeof vi.fn>;
    clearSession: ReturnType<typeof vi.fn>;
    uploadVideo: ReturnType<typeof vi.fn>;
  };

  const sampleSeries: VideoSeries[] = [
    {
      seriesId: 'series_123',
      title: 'Existing Series Title',
      description: 'Existing series description',
      priceCents: 4999,
      tags: ['basics'],
      stripeProductId: 'prod_series_123',
      stripePriceId: 'price_series_123',
      instructorName: 'Sam Chin',
      instructorDocId: 'inst_doc_1',
      instructorId: '1',
      location: 'Kuala Lumpur',
      videoCount: 2,
      totalDurationSeconds: 7200,
      videos: [
        { ...initVideoItem(), docId: 'v1', seriesPartIndex: 1, title: 'Part 1' },
        { ...initVideoItem(), docId: 'v2', seriesPartIndex: 2, title: 'Part 2' },
      ],
    },
  ];

  beforeEach(async () => {
    localStorage.clear();

    mockDataService = {
      videos: {
        entries: signal([]),
        get: vi.fn(),
      },
      instructors: new SearchableSet<'instructorId', any>(['name', 'instructorId'], 'instructorId', []),
      tagsSet: new SearchableSet<'tag', any>(['tag', 'label', 'description'], 'tag', []),
      events: new SearchableSet<'docId', any>(['title', 'location', 'start'], 'docId', []),
      getVideoSeriesList: vi.fn().mockReturnValue(sampleSeries),
      createUploadItem: vi.fn().mockResolvedValue('upload_item_123'),
      transcodeVideoForVod: vi.fn().mockResolvedValue({ success: true, videoId: 'upload_item_123', vodStatus: VodStatus.Queued }),
    };

    mockFirebaseState = {
      user: signal({
        isAdmin: true,
        member: { docId: 'admin_doc_id', memberId: 'ADMIN-001', name: 'Admin User' },
        uid: 'admin_uid',
      }),
      app: {},
    };

    mockRoutingService = {
      hrefForView: vi.fn().mockReturnValue('#/manage-vod'),
    };

    const taskInstance = new MockTask();
    mockResumableService = {
      getStorageInstance: vi.fn().mockReturnValue({ maxUploadRetryTime: 24 * 60 * 60 * 1000 }),
      clearSession: vi.fn(),
      uploadVideo: vi.fn().mockImplementation((file, storagePath, uploadItemId, onProgress) => {
        onProgress({
          bytesTransferred: file.size,
          totalBytes: file.size,
          progressPercent: 100,
          uploadSpeed: '15 MB/s',
          eta: '',
          state: 'success',
        });
        return {
          task: taskInstance,
          promise: Promise.resolve({ downloadUrl: 'https://storage.googleapis.com/test-url' }),
        };
      }),
    };

    await TestBed.configureTestingModule({
      imports: [ManageVodUploadComponent],
      providers: [
        { provide: DataManagerService, useValue: mockDataService },
        { provide: FirebaseStateService, useValue: mockFirebaseState },
        { provide: RoutingService, useValue: mockRoutingService },
        { provide: ResumableUploadService, useValue: mockResumableService },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(ManageVodUploadComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should initialize with default new_series mode and preset settings', () => {
    expect(component).toBeTruthy();
    expect(component.uploadMode()).toBe('new_series');
    expect(component.seriesPriceDollars()).toBe(49.99);
    expect(component.selectedQualityPreset()).toBe('full');
    expect(component.fileEntries().length).toBe(0);
  });

  it('should switch upload mode correctly', () => {
    component.setUploadMode('standalone');
    expect(component.uploadMode()).toBe('standalone');

    component.setUploadMode('existing_series');
    expect(component.uploadMode()).toBe('existing_series');
  });

  it('should populate metadata when selecting existing series', () => {
    component.onExistingSeriesSelected('series_123');
    expect(component.seriesTitle()).toBe('Existing Series Title');
    expect(component.seriesDescription()).toBe('Existing series description');
    expect(component.seriesPriceDollars()).toBe(49.99);
  });

  it('should add video files and calculate part numbers', async () => {
    const file1 = new File(['fake-video-content-1'], 'part_1_intro.mp4', { type: 'video/mp4' });
    const file2 = new File(['fake-video-content-2'], 'part_2_advanced.mp4', { type: 'video/mp4' });

    await component.addFiles([file1, file2]);

    expect(component.fileEntries().length).toBe(2);
    expect(component.fileEntries()[0].partIndex).toBe(1);
    expect(component.fileEntries()[1].partIndex).toBe(2);
  });

  it('should assign unique uploadItemId when adding files', async () => {
    const file = new File(['fake'], 'part_1.mp4', { type: 'video/mp4' });
    await component.addFiles([file]);

    expect(component.fileEntries().length).toBe(1);
    expect(component.fileEntries()[0].uploadItemId).toBeTruthy();
  });

  it('should allow reordering files up and down', async () => {
    const file1 = new File(['fake-1'], 'first.mp4', { type: 'video/mp4' });
    const file2 = new File(['fake-2'], 'second.mp4', { type: 'video/mp4' });

    await component.addFiles([file1, file2]);

    expect(component.fileEntries()[0].file.name).toBe('first.mp4');
    expect(component.fileEntries()[1].file.name).toBe('second.mp4');

    // Move second file up
    component.moveFileUp(1);
    expect(component.fileEntries()[0].file.name).toBe('second.mp4');
    expect(component.fileEntries()[1].file.name).toBe('first.mp4');
    expect(component.fileEntries()[0].partIndex).toBe(1);
    expect(component.fileEntries()[1].partIndex).toBe(2);
  });

  it('should allow removing files and recalculates indices', async () => {
    const file1 = new File(['fake-1'], 'first.mp4', { type: 'video/mp4' });
    const file2 = new File(['fake-2'], 'second.mp4', { type: 'video/mp4' });

    await component.addFiles([file1, file2]);
    const firstId = component.fileEntries()[0].id;

    component.removeFile(firstId);
    expect(component.fileEntries().length).toBe(1);
    expect(component.fileEntries()[0].file.name).toBe('second.mp4');
    expect(component.fileEntries()[0].partIndex).toBe(1);
    expect(mockResumableService.clearSession).toHaveBeenCalledWith(file1);
  });

  it('should pause and resume active uploads', async () => {
    const file = new File(['video'], 'episode.mp4', { type: 'video/mp4' });
    await component.addFiles([file]);

    const task = new MockTask();
    const entry = component.fileEntries()[0];
    entry.status = 'uploading';
    entry.uploadTask = task as any;

    component.pauseUpload(entry);
    expect(task.pause).toHaveBeenCalled();
    expect(entry.status).toBe('paused');

    component.resumeUpload(entry);
    expect(task.resume).toHaveBeenCalled();
    expect(entry.status).toBe('uploading');
  });

  it('should execute resumable upload and trigger transcodeVideoForVod', async () => {
    const file1 = new File(['fake-1'], 'episode_1.mp4', { type: 'video/mp4' });
    await component.addFiles([file1]);
    component.fileEntries()[0].durationSeconds = 120;

    component.seriesTitle.set('Test Series Title');
    component.seriesPriceDollars.set(39.99);

    await component.startUploadAndTranscode();

    expect(mockResumableService.uploadVideo).toHaveBeenCalled();
    expect(mockDataService.createUploadItem).toHaveBeenCalled();
    expect(mockDataService.transcodeVideoForVod).toHaveBeenCalledWith(
      'upload_item_123',
      'admin_doc_id',
      expect.objectContaining({
        seriesTitle: 'Test Series Title',
        seriesPriceCents: 3999,
        seriesPartIndex: 1,
        durationSeconds: 120,
        isBuyable: true,
      }),
    );
    expect(component.uploadComplete()).toBe(true);
    expect(component.fileEntries()[0].status).toBe('done');
  });

  it('should select series via onSeriesSelected and populate all series signals', () => {
    component.onSeriesSelected(sampleSeries[0]);
    expect(component.existingSeriesId()).toBe('series_123');
    expect(component.seriesTitle()).toBe('Existing Series Title');
    expect(component.seriesDescription()).toBe('Existing series description');
    expect(component.seriesPriceDollars()).toBe(49.99);
    expect(component.selectedSeries()).toEqual(sampleSeries[0]);
    expect(component.seriesSearchInput()).toContain('Existing Series Title');
  });

  it('should clear selected series when clearSelectedSeries is called', () => {
    component.onSeriesSelected(sampleSeries[0]);
    expect(component.existingSeriesId()).toBe('series_123');

    component.clearSelectedSeries();
    expect(component.existingSeriesId()).toBe('');
    expect(component.seriesSearchInput()).toBe('');
    expect(component.selectedSeries()).toBeNull();
  });

  it('should clear selection when series text input is emptied', () => {
    component.onSeriesSelected(sampleSeries[0]);
    expect(component.existingSeriesId()).toBe('series_123');

    component.onSeriesTextUpdated('');
    expect(component.existingSeriesId()).toBe('');
    expect(component.seriesSearchInput()).toBe('');
  });

  it('should calculate offset part indices when adding files to an existing series', async () => {
    component.setUploadMode('existing_series');
    component.onSeriesSelected(sampleSeries[0]); // sampleSeries[0] has 2 existing videos

    const file1 = new File(['fake-1'], 'part_a.mp4', { type: 'video/mp4' });
    const file2 = new File(['fake-2'], 'part_b.mp4', { type: 'video/mp4' });
    await component.addFiles([file1, file2]);

    expect(component.fileEntries().length).toBe(2);
    expect(component.fileEntries()[0].partIndex).toBe(3); // 2 + 1
    expect(component.fileEntries()[1].partIndex).toBe(4); // 2 + 2
  });

  it('should inherit series Stripe IDs and credits when uploading in existing_series mode', async () => {
    component.setUploadMode('existing_series');
    component.onSeriesSelected(sampleSeries[0]);

    const file1 = new File(['fake-1'], 'episode_3.mp4', { type: 'video/mp4' });
    await component.addFiles([file1]);

    await component.startUploadAndTranscode();

    expect(mockDataService.transcodeVideoForVod).toHaveBeenCalledWith(
      'upload_item_123',
      'admin_doc_id',
      expect.objectContaining({
        seriesId: 'series_123',
        seriesTitle: 'Existing Series Title',
        seriesDescription: 'Existing series description',
        seriesStripeProductId: 'prod_series_123',
        seriesStripePriceId: 'price_series_123',
        seriesPartIndex: 3,
        instructorName: 'Sam Chin',
        instructorDocId: 'inst_doc_1',
        instructorId: '1',
        location: 'Kuala Lumpur',
        priceCents: 4999,
        isBuyable: true,
      }),
    );
  });

  it('should block upload and show error when existing_series is chosen but no series selected', async () => {
    component.setUploadMode('existing_series');
    component.clearSelectedSeries();

    const file1 = new File(['fake-1'], 'episode.mp4', { type: 'video/mp4' });
    await component.addFiles([file1]);

    await component.startUploadAndTranscode();

    expect(component.errorMessage()).toBe('Please select an existing video series to add to.');
    expect(mockResumableService.uploadVideo).not.toHaveBeenCalled();
  });

  it('should replace submit button with app-spinner when isProcessing is true and have no spinners in buttons', () => {
    component.isProcessing.set(true);
    fixture.detectChanges();

    const element: HTMLElement = fixture.nativeElement;
    const spinner = element.querySelector('.submit-buttons-row app-spinner');
    expect(spinner).toBeTruthy();

    const submitBtn = element.querySelector('.submit-btn');
    expect(submitBtn).toBeNull();

    // Verify style guide rule: no button in the component contains an app-spinner
    const allButtons = element.querySelectorAll('button');
    allButtons.forEach((btn) => {
      expect(btn.querySelector('app-spinner')).toBeNull();
    });
  });

  it('should upload sprite sheet when available and pass sprite parameters to transcodeVideoForVod', async () => {
    const file1 = new File(['fake-video-bytes'], 'seminar.mp4', { type: 'video/mp4' });
    await component.addFiles([file1]);

    const entry = component.fileEntries()[0];
    entry.durationSeconds = 600;
    entry.previewBlob = new Blob(['preview-jpg'], { type: 'image/jpeg' });
    entry.spriteBlob = new Blob(['sprite-sheet-jpg'], { type: 'image/jpeg' });
    entry.spriteColumnCount = 5;
    entry.spriteRowCount = 5;
    entry.spriteFrameCount = 25;
    entry.spriteIntervalSeconds = 24;

    component.seriesTitle.set('Seminar 2026');
    await component.startUploadAndTranscode();

    expect(mockDataService.createUploadItem).toHaveBeenCalledWith(
      expect.objectContaining({
        spriteSheetUrl: 'https://storage.googleapis.com/test-url',
        spriteStoragePath: `vod/${entry.id}/spritesheet.jpg`,
      }),
    );

    expect(mockDataService.transcodeVideoForVod).toHaveBeenCalledWith(
      'upload_item_123',
      'admin_doc_id',
      expect.objectContaining({
        spriteSheetUrl: 'https://storage.googleapis.com/test-url',
        spriteColumnCount: 5,
        spriteRowCount: 5,
        spriteFrameCount: 25,
        spriteIntervalSeconds: 24,
        durationSeconds: 600,
      }),
    );
  });

  it('should open thumbnail modal for entry and update preview on selection', async () => {
    const file1 = new File(['fake-1'], 'first.mp4', { type: 'video/mp4' });
    await component.addFiles([file1]);
    const entry = component.fileEntries()[0];

    component.openThumbnailModalForEntry(entry);
    expect(component.editingThumbnailEntry()).toBe(entry);

    const newThumbBlob = new Blob(['custom-thumb'], { type: 'image/jpeg' });
    component.onEntryThumbnailSelected({
      blob: newThumbBlob,
      previewUrl: 'blob:custom-thumb-url',
      width: 1280,
      height: 720,
    });

    expect(component.fileEntries()[0].previewBlob).toBe(newThumbBlob);
    expect(component.fileEntries()[0].previewUrl).toBe('blob:custom-thumb-url');
    expect(component.editingThumbnailEntry()).toBeNull();
  });

  it('should support selecting and removing multiple instructors and pass them in vodConfig', async () => {
    component.setUploadMode('standalone');
    component.onInstructorSelected({
      docId: 'inst-hsin',
      instructorId: '3',
      name: 'Hsin Chin',
    } as any);
    component.onInstructorSelected({
      docId: 'inst-rich',
      instructorId: '20',
      name: 'Richard Kelly',
    } as any);

    expect(component.selectedInstructors()).toEqual([
      { memberDocId: 'inst-hsin', instructorId: '3', name: 'Hsin Chin' },
      { memberDocId: 'inst-rich', instructorId: '20', name: 'Richard Kelly' },
    ]);
    expect(component.selectedInstructorDocId()).toBe('inst-hsin');
    expect(component.selectedInstructorName()).toBe('Hsin Chin');

    const file1 = new File(['fake-1'], 'cotaught.mp4', { type: 'video/mp4' });
    await component.addFiles([file1]);
    await component.startUploadAndTranscode();

    expect(mockDataService.transcodeVideoForVod).toHaveBeenCalledWith(
      'upload_item_123',
      'admin_doc_id',
      expect.objectContaining({
        instructors: [
          { memberDocId: 'inst-hsin', instructorId: '3', name: 'Hsin Chin' },
          { memberDocId: 'inst-rich', instructorId: '20', name: 'Richard Kelly' },
        ],
        instructorDocIds: ['inst-hsin', 'inst-rich'],
        instructorDocId: 'inst-hsin',
        instructorId: '3',
        instructorName: 'Hsin Chin',
      }),
    );

    component.removeInstructor(0);
    expect(component.selectedInstructors()).toEqual([
      { memberDocId: 'inst-rich', instructorId: '20', name: 'Richard Kelly' },
    ]);
    expect(component.selectedInstructorDocId()).toBe('inst-rich');
    expect(component.selectedInstructorId()).toBe('20');
  });
});
