import { describe, expect, it } from 'vitest';
import {
  clearPodcastChaptersCacheForTests,
  findActiveChapterIndex,
  getCachedPodcastChapters,
  isSupportedChaptersMimeType,
  parsePodcastChaptersJson,
  setCachedPodcastChapters,
} from './podcast-chapters.ts';

describe('podcast-chapters utilities', () => {
  it('accepts Podcasting 2.0 JSON chapter MIME types and rejects unsupported types', () => {
    expect(isSupportedChaptersMimeType('application/json+chapters')).toBe(true);
    expect(
      isSupportedChaptersMimeType('application/json+chapters; charset=utf-8'),
    ).toBe(true);
    expect(isSupportedChaptersMimeType('application/json')).toBe(true);
    expect(isSupportedChaptersMimeType(null)).toBe(true);
    expect(isSupportedChaptersMimeType(undefined)).toBe(true);
    expect(isSupportedChaptersMimeType('text/vtt')).toBe(false);
    expect(isSupportedChaptersMimeType('application/xml')).toBe(false);
  });

  it('validates, normalizes, filters, and sorts Podcasting 2.0 JSON chapters', () => {
    const parsed = parsePodcastChaptersJson({
      version: '1.2.0',
      chapters: [
        {
          startTime: 300,
          title: '  Deep Dive  ',
          url: 'https://example.com/deep-dive',
          img: 'https://cdn.example.com/deep-dive.png',
        },
        {
          startTime: 0,
          title: 'Intro',
          url: 'javascript:alert(1)',
          img: 'ftp://cdn.example.com/bad.png',
        },
        {
          startTime: 120,
          title: 'Hidden sponsor',
          toc: false,
        },
        {
          startTime: -5,
          title: 'Negative start time',
        },
        {
          startTime: 45,
          title: '   ',
        },
        {
          startTime: 60,
          title: 'News Roundup',
        },
      ],
    });

    expect(parsed).toEqual({
      version: '1.2.0',
      chapters: [
        {
          startTime: 0,
          title: 'Intro',
        },
        {
          startTime: 60,
          title: 'News Roundup',
        },
        {
          startTime: 300,
          title: 'Deep Dive',
          url: 'https://example.com/deep-dive',
          img: 'https://cdn.example.com/deep-dive.png',
        },
      ],
    });
  });

  it('returns null for malformed chapter payloads', () => {
    expect(parsePodcastChaptersJson(null)).toBeNull();
    expect(parsePodcastChaptersJson([])).toBeNull();
    expect(parsePodcastChaptersJson({ chapters: [] })).toBeNull();
    expect(parsePodcastChaptersJson({ version: '', chapters: [] })).toBeNull();
    expect(parsePodcastChaptersJson({ version: '1.2.0' })).toBeNull();
  });

  it('finds the active chapter index for playback time', () => {
    const chapters = [
      { startTime: 0, title: 'Intro' },
      { startTime: 120, title: 'Topic A' },
      { startTime: 600, title: 'Outro' },
    ];

    expect(findActiveChapterIndex([], 10)).toBe(-1);
    expect(findActiveChapterIndex(chapters, -1)).toBe(-1);
    expect(findActiveChapterIndex(chapters, 0)).toBe(0);
    expect(findActiveChapterIndex(chapters, 119.9)).toBe(0);
    expect(findActiveChapterIndex(chapters, 120)).toBe(1);
    expect(findActiveChapterIndex(chapters, 599)).toBe(1);
    expect(findActiveChapterIndex(chapters, 900)).toBe(2);
  });

  it('caches and clears loaded podcast chapters', () => {
    clearPodcastChaptersCacheForTests();
    expect(getCachedPodcastChapters('a:1')).toBeUndefined();
    setCachedPodcastChapters('a:1', [{ startTime: 0, title: 'Intro' }]);
    expect(getCachedPodcastChapters('a:1')).toEqual([
      { startTime: 0, title: 'Intro' },
    ]);
    clearPodcastChaptersCacheForTests();
    expect(getCachedPodcastChapters('a:1')).toBeUndefined();
  });
});
