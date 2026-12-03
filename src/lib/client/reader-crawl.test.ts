import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OFFLINE_FULL_TEXT_NOTICE,
  formatFullTextFetchError,
  parseArticleUpdatedPayload,
} from './reader-crawl';

describe('reader-crawl SSE and offline error helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses unified crawlStatus and legacy status article_updated SSE payloads', () => {
    expect(
      parseArticleUpdatedPayload(
        JSON.stringify({
          articleId: 'art-1',
          feedId: 'feed-1',
          crawlStatus: 'completed',
          status: 'upgraded',
          upgraded: true,
          content: '<p>Full extracted body</p>',
          imageUrl: 'https://example.com/lead.jpg',
        }),
      ),
    ).toEqual({
      articleId: 'art-1',
      feedId: 'feed-1',
      crawlStatus: 'completed',
      upgraded: true,
      content: '<p>Full extracted body</p>',
      imageUrl: 'https://example.com/lead.jpg',
      error: null,
    });

    expect(
      parseArticleUpdatedPayload(
        JSON.stringify({
          articleId: 'art-2',
          status: 'failed',
          upgraded: false,
          error: 'Publisher returned HTTP 503',
          retryable: true,
        }),
      ),
    ).toEqual({
      articleId: 'art-2',
      feedId: null,
      crawlStatus: 'failed',
      upgraded: false,
      content: null,
      imageUrl: null,
      error: 'Publisher returned HTTP 503',
      retryable: true,
    });
  });

  it('rejects malformed or unrecognized article_updated payloads', () => {
    expect(parseArticleUpdatedPayload('')).toBeNull();
    expect(parseArticleUpdatedPayload('{not-json')).toBeNull();
    expect(parseArticleUpdatedPayload('[]')).toBeNull();
    expect(
      parseArticleUpdatedPayload(
        JSON.stringify({ articleId: '', crawlStatus: 'completed' }),
      ),
    ).toBeNull();
    expect(
      parseArticleUpdatedPayload(
        JSON.stringify({
          articleId: 'x'.repeat(129),
          crawlStatus: 'completed',
        }),
      ),
    ).toBeNull();
    expect(
      parseArticleUpdatedPayload(
        JSON.stringify({ articleId: 'art-1', crawlStatus: 'queued' }),
      ),
    ).toBeNull();
  });

  it('surfaces offline notice when navigator.onLine is false and Error messages when online', () => {
    vi.stubGlobal('navigator', { onLine: false });
    expect(
      formatFullTextFetchError(new Error('TypeError: Failed to fetch')),
    ).toBe(OFFLINE_FULL_TEXT_NOTICE);

    vi.stubGlobal('navigator', { onLine: true });
    expect(formatFullTextFetchError(new Error('Publisher timed out'))).toBe(
      'Publisher timed out',
    );
    expect(formatFullTextFetchError(null, 'Fallback message')).toBe(
      'Fallback message',
    );
  });
});
