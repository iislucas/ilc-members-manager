/* vod-instructors.spec.ts
 *
 * Unit tests for multi-instructor VOD data model helpers, backward-compatible
 * legacy mirroring, Firestore deserialization, and series aggregation.
 */

import { describe, it, expect } from 'vitest';
import {
  buildVideoInstructorFields,
  firestoreDocToVideoItem,
  formatVideoInstructorNames,
  getVideoInstructors,
  groupVideosIntoSeries,
  initVideoItem,
  normalizeVideoInstructors,
  videoHasInstructor,
} from './vod';

describe('VOD multi-instructor helpers', () => {
  it('normalizes and deduplicates instructors while preserving order', () => {
    const result = normalizeVideoInstructors([
      { memberDocId: ' doc-hsin ', instructorId: ' 3 ', name: ' Hsin Chin ' },
      { memberDocId: 'doc-sam', instructorId: '1', name: 'Sam Chin' },
      { memberDocId: 'doc-hsin', instructorId: '3', name: 'Hsin Chin (dup)' },
      { memberDocId: '', instructorId: '', name: '   ' },
    ]);

    expect(result).toEqual([
      { memberDocId: 'doc-hsin', instructorId: '3', name: 'Hsin Chin' },
      { memberDocId: 'doc-sam', instructorId: '1', name: 'Sam Chin' },
    ]);
  });

  it('falls back to legacy scalar instructor fields when instructors array is empty or absent', () => {
    expect(
      normalizeVideoInstructors(undefined, {
        instructorDocId: 'doc-sam',
        instructorId: '1',
        instructorName: 'Sam Chin',
      }),
    ).toEqual([{ memberDocId: 'doc-sam', instructorId: '1', name: 'Sam Chin' }]);

    expect(
      normalizeVideoInstructors([], {
        instructorDocId: 'doc-sam',
        instructorId: '1',
        instructorName: 'Sam Chin',
      }),
    ).toEqual([{ memberDocId: 'doc-sam', instructorId: '1', name: 'Sam Chin' }]);
  });

  it('builds synchronized multi-instructor and legacy primary fields', () => {
    const fields = buildVideoInstructorFields([
      { memberDocId: 'doc-hsin', instructorId: '3', name: 'Hsin Chin' },
      { memberDocId: 'doc-sam', instructorId: '1', name: 'Sam Chin' },
    ]);

    expect(fields).toEqual({
      instructors: [
        { memberDocId: 'doc-hsin', instructorId: '3', name: 'Hsin Chin' },
        { memberDocId: 'doc-sam', instructorId: '1', name: 'Sam Chin' },
      ],
      instructorDocIds: ['doc-hsin', 'doc-sam'],
      instructorDocId: 'doc-hsin',
      instructorId: '3',
      instructorName: 'Hsin Chin',
    });

    expect(buildVideoInstructorFields([])).toEqual({
      instructors: [],
      instructorDocIds: [],
      instructorDocId: '',
      instructorId: '',
      instructorName: '',
    });
  });

  it('formats names and matches any credited instructor by docId or instructorId', () => {
    const video = {
      ...initVideoItem(),
      ...buildVideoInstructorFields([
        { memberDocId: 'doc-hsin', instructorId: '3', name: 'Hsin Chin' },
        { memberDocId: 'doc-rich', instructorId: '20', name: 'Richard Kelly' },
      ]),
    };

    expect(getVideoInstructors(video)).toHaveLength(2);
    expect(formatVideoInstructorNames(video)).toBe('Hsin Chin, Richard Kelly');
    expect(videoHasInstructor(video, 'doc-hsin')).toBe(true);
    expect(videoHasInstructor(video, 'doc-rich')).toBe(true);
    expect(videoHasInstructor(video, '3')).toBe(true);
    expect(videoHasInstructor(video, '20')).toBe(true);
    expect(videoHasInstructor(video, 'doc-other')).toBe(false);

    // Legacy-only doc without instructors[]
    const legacyOnly = {
      instructorDocId: 'doc-sam',
      instructorId: '1',
      instructorName: 'Sam Chin',
    };
    expect(formatVideoInstructorNames(legacyOnly)).toBe('Sam Chin');
    expect(videoHasInstructor(legacyOnly, 'doc-sam')).toBe(true);
    expect(videoHasInstructor(legacyOnly, '1')).toBe(true);
  });

  it('deserializes both legacy-only and multi-instructor Firestore video docs', () => {
    const legacySnap = {
      id: 'v-legacy',
      data: () => ({
        title: 'Legacy Video',
        instructorDocId: 'doc-sam',
        instructorId: '1',
        instructorName: 'Sam Chin',
      }),
    };
    const parsedLegacy = firestoreDocToVideoItem(legacySnap);
    expect(parsedLegacy.instructors).toEqual([
      { memberDocId: 'doc-sam', instructorId: '1', name: 'Sam Chin' },
    ]);
    expect(parsedLegacy.instructorDocIds).toEqual(['doc-sam']);
    expect(parsedLegacy.instructorDocId).toBe('doc-sam');

    const multiSnap = {
      id: 'v-multi',
      data: () => ({
        title: 'Co-Taught Video',
        instructors: [
          { memberDocId: 'doc-hsin', instructorId: '3', name: 'Hsin Chin' },
          { memberDocId: 'doc-sam', instructorId: '1', name: 'Sam Chin' },
        ],
        instructorDocIds: ['doc-hsin', 'doc-sam'],
      }),
    };
    const parsedMulti = firestoreDocToVideoItem(multiSnap);
    expect(parsedMulti.instructors).toHaveLength(2);
    expect(parsedMulti.instructorDocIds).toEqual(['doc-hsin', 'doc-sam']);
    expect(parsedMulti.instructorDocId).toBe('doc-hsin');
    expect(parsedMulti.instructorName).toBe('Hsin Chin');
  });

  it('aggregates unique instructors across series episodes in order', () => {
    const ep1 = {
      ...initVideoItem(),
      docId: 'ep1',
      title: 'Part 1',
      seriesId: 'ser-1',
      seriesTitle: 'Spinning Hands Seminar',
      seriesPartIndex: 1,
      ...buildVideoInstructorFields([
        { memberDocId: 'doc-hsin', instructorId: '3', name: 'Hsin Chin' },
        { memberDocId: 'doc-rich', instructorId: '20', name: 'Richard Kelly' },
      ]),
    };
    const ep2 = {
      ...initVideoItem(),
      docId: 'ep2',
      title: 'Part 2',
      seriesId: 'ser-1',
      seriesTitle: 'Spinning Hands Seminar',
      seriesPartIndex: 2,
      ...buildVideoInstructorFields([
        { memberDocId: 'doc-rich', instructorId: '20', name: 'Richard Kelly' },
        { memberDocId: 'doc-sam', instructorId: '1', name: 'Sam Chin' },
      ]),
    };

    const { seriesList } = groupVideosIntoSeries([ep2, ep1]);
    expect(seriesList).toHaveLength(1);
    const series = seriesList[0];
    expect(series.instructors).toEqual([
      { memberDocId: 'doc-hsin', instructorId: '3', name: 'Hsin Chin' },
      { memberDocId: 'doc-rich', instructorId: '20', name: 'Richard Kelly' },
      { memberDocId: 'doc-sam', instructorId: '1', name: 'Sam Chin' },
    ]);
    expect(series.instructorDocIds).toEqual(['doc-hsin', 'doc-rich', 'doc-sam']);
    expect(series.instructorDocId).toBe('doc-hsin');
    expect(series.instructorName).toBe('Hsin Chin');
  });
});
