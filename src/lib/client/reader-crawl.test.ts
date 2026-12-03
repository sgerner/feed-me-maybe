import { describe, expect, it } from 'vitest';
import {
  OFFLINE_FULL_TEXT_NOTICE,
  formatFullTextFetchError,
  parseArticleUpdatedPayload,
} from './reader-crawl';

describe('reader crawl client helpers', () => {
  it('translates offline state and network TypeError failures into a clear offline notice', () => {
    expect(formatFullTextFetchError(new Error('Anything'), false)).toBe(
      OFFLINE_FULL_TEXT_NOTICE,
    );
    expect(
      formatFullTextFetchError(new TypeError('Failed to fetch'), true),
    ).toBe(OFFLINE_FULL_TEXT_NOTICE);
    expect(
      formatFullTextFetchError(
        new Error('NetworkError when attempting to fetch resource.'),
        true,
      ),
    ).toBe(OFFLINE_FULL_TEXT_NOTICE);
    expect(formatFullTextFetchError(new Error('Load failed'), true)).toBe(
      OFFLINE_FULL_TEXT_NOTICE,
    );
    expect(
      formatFullTextFetchError(
        new Error('Publisher returned an empty or unreadable page.'),
        true,
      ),
    ).toBe('Publisher returned an empty or unreadable page.');
  });

  it('validates and normalizes article_updated SSE payloads', () => {
    expect(parseArticleUpdatedPayload(null)).toBeNull();
    expect(parseArticleUpdatedPayload({ articleId: '' })).toBeNull();
    expect(
      parseArticleUpdatedPayload({
        articleId: 'art-1',
        feedId: 'feed-1',
        status: 'upgraded',
        upgraded: true,
        forced: true,
        content: '<p>Full text</p>',
        imageUrl: 'https://example.com/cover.jpg',
      }),
    ).toEqual({
      articleId: 'art-1',
      feedId: 'feed-1',
      status: 'upgraded',
      upgraded: true,
      forced: true,
      content: '<p>Full text</p>',
      imageUrl: 'https://example.com/cover.jpg',
    });
    expect(
      parseArticleUpdatedPayload({
        articleId: 'art-2',
        status: 'failed',
        upgraded: false,
        error: 'Publisher returned HTTP 404',
      }),
    ).toEqual({
      articleId: 'art-2',
      feedId: null,
      status: 'failed',
      upgraded: false,
      error: 'Publisher returned HTTP 404',
    });
  });
});
