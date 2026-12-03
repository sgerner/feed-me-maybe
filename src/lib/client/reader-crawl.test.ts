import { describe, expect, it } from 'vitest';
import {
  formatFullTextFetchError,
  OFFLINE_FULL_TEXT_NOTICE,
  parseArticleUpdatedPayload,
} from './reader-crawl.ts';

describe('reader-crawl client helpers', () => {
  it('parses valid article_updated SSE payloads across upgraded, unchanged, and failed states', () => {
    expect(
      parseArticleUpdatedPayload({
        articleId: 'art-1',
        feedId: 'feed-1',
        status: 'upgraded',
        upgraded: true,
        content: '<p>Full text</p>',
        imageUrl: 'https://example.com/hero.jpg',
      }),
    ).toEqual({
      articleId: 'art-1',
      feedId: 'feed-1',
      status: 'upgraded',
      upgraded: true,
      content: '<p>Full text</p>',
      imageUrl: 'https://example.com/hero.jpg',
    });

    expect(
      parseArticleUpdatedPayload({
        articleId: 'art-2',
        status: 'failed',
        upgraded: false,
        error: 'HTTP error 429',
      }),
    ).toEqual({
      articleId: 'art-2',
      feedId: null,
      status: 'failed',
      upgraded: false,
      error: 'HTTP error 429',
    });

    // Legacy payload without explicit status falls back when upgraded === true
    expect(
      parseArticleUpdatedPayload({
        articleId: 'art-legacy',
        upgraded: true,
      }),
    ).toEqual({
      articleId: 'art-legacy',
      feedId: null,
      status: 'upgraded',
      upgraded: true,
    });
  });

  it('rejects malformed or out-of-bounds article_updated payloads', () => {
    expect(parseArticleUpdatedPayload(null)).toBeNull();
    expect(parseArticleUpdatedPayload(['art-1'])).toBeNull();
    expect(
      parseArticleUpdatedPayload({ articleId: '', status: 'upgraded' }),
    ).toBeNull();
    expect(
      parseArticleUpdatedPayload({
        articleId: 'x'.repeat(129),
        status: 'upgraded',
      }),
    ).toBeNull();
    expect(
      parseArticleUpdatedPayload({ articleId: 'art-1', upgraded: false }),
    ).toBeNull();
  });

  it('formats offline and network fetch errors into a clear reconnect notice', () => {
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
    expect(
      formatFullTextFetchError(new Error('Publisher returned HTTP 502'), true),
    ).toBe('Publisher returned HTTP 502');
    expect(formatFullTextFetchError('non-error', true)).toBe(
      'Could not load full article text.',
    );
  });
});
