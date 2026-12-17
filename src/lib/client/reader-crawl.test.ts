import { describe, expect, it } from 'vitest';
import {
  AI_SUMMARY_TIMEOUT_NOTICE,
  FULL_TEXT_TIMEOUT_NOTICE,
  OFFLINE_AI_SUMMARY_NOTICE,
  OFFLINE_FULL_TEXT_NOTICE,
  READER_CONTENT_FETCH_TIMEOUT_MS,
  READER_SUMMARY_FETCH_TIMEOUT_MS,
  applyUpgradedReaderContent,
  formatAiSummaryFetchError,
  formatFullTextFetchError,
  isTimeoutError,
  parseArticleUpdatedPayload,
} from './reader-crawl';

describe('reader-crawl client helpers', () => {
  it('validates and normalizes article_updated SSE payloads', () => {
    expect(parseArticleUpdatedPayload(null)).toBeNull();
    expect(parseArticleUpdatedPayload({ articleId: '' })).toBeNull();
    expect(
      parseArticleUpdatedPayload({ articleId: 'art-1', status: 'unknown' }),
    ).toBeNull();

    expect(
      parseArticleUpdatedPayload({
        articleId: 'art-1',
        feedId: 'feed-1',
        status: 'upgraded',
        bodyOrigin: 'crawled',
        content: '<p>Full extracted body</p>',
        imageUrl: 'https://example.com/hero.jpg',
      }),
    ).toEqual({
      articleId: 'art-1',
      feedId: 'feed-1',
      status: 'upgraded',
      upgraded: true,
      bodyOrigin: 'crawled',
      content: '<p>Full extracted body</p>',
      imageUrl: 'https://example.com/hero.jpg',
    });

    expect(
      parseArticleUpdatedPayload({
        articleId: 'art-2',
        status: 'failed',
        error: 'Publisher returned HTTP 429',
        retryable: true,
      }),
    ).toEqual({
      articleId: 'art-2',
      feedId: null,
      status: 'failed',
      upgraded: false,
      error: 'Publisher returned HTTP 429',
      retryable: true,
    });

    expect(
      parseArticleUpdatedPayload({
        articleId: 'art-3',
        feedId: 'feed-3',
        status: 'unchanged',
        upgraded: false,
        aiSummary: 'Concise AI summary pushed over SSE.',
      }),
    ).toEqual({
      articleId: 'art-3',
      feedId: 'feed-3',
      status: 'unchanged',
      upgraded: false,
      aiSummary: 'Concise AI summary pushed over SSE.',
    });
  });

  it('accepts upgraded shorter CSS-selector replacements (#170) while rejecting non-upgraded shorter payloads', () => {
    const bloatedRssContent = `<div class="chrome">${'Navigation sidebar link '.repeat(25)}</div><p>Core story text.</p>`;
    const cleanSelectorContent =
      '<p>Clean CSS-selected article body without noisy site chrome.</p>';

    // Authoritative upgraded: true (e.g. forced or CSS-selector extraction) replaces longer bloated HTML
    const accepted = applyUpgradedReaderContent({
      currentArticleId: 'art-1',
      currentContent: bloatedRssContent,
      summary: 'Core story text.',
      detail: {
        articleId: 'art-1',
        status: 'upgraded',
        upgraded: true,
        bodyOrigin: 'crawled',
        content: cleanSelectorContent,
        imageUrl: 'https://example.com/clean.jpg',
      },
    });
    expect(accepted).toEqual({
      accepted: true,
      nextContent: cleanSelectorContent,
      nextImageUrl: 'https://example.com/clean.jpg',
      nextCrawlStatus: 'idle',
      errorMessage: '',
    });

    // Non-authoritative payload shorter than current content is rejected
    const rejectedShorter = applyUpgradedReaderContent({
      currentArticleId: 'art-1',
      currentContent: bloatedRssContent,
      summary: 'Core story text.',
      detail: {
        articleId: 'art-1',
        status: 'upgraded',
        upgraded: false,
        content: '<p>Shorter snippet.</p>',
      },
    });
    expect(rejectedShorter.accepted).toBe(false);
    expect(rejectedShorter.nextCrawlStatus).toBe('idle');

    // Terminal failure transitions crawl status to failed with diagnostic message
    const failed = applyUpgradedReaderContent({
      currentArticleId: 'art-1',
      currentContent: '<p>Teaser</p>',
      summary: 'Teaser',
      detail: {
        articleId: 'art-1',
        status: 'failed',
        error: 'Publisher returned HTTP 403',
      },
    });
    expect(failed).toEqual({
      accepted: false,
      nextContent: null,
      nextImageUrl: null,
      nextCrawlStatus: 'failed',
      errorMessage: 'Publisher returned HTTP 403',
    });
  });

  it('formats offline and network fetch errors with actionable offline notice', () => {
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
      formatFullTextFetchError(new Error('Publisher returned HTTP 503'), true),
    ).toBe('Publisher returned HTTP 503');
  });

  it('exports reader fetch timeouts and formats TimeoutError for full-text and AI summary fetches', () => {
    expect(READER_CONTENT_FETCH_TIMEOUT_MS).toBe(25_000);
    expect(READER_SUMMARY_FETCH_TIMEOUT_MS).toBe(35_000);

    const domTimeout = new DOMException(
      'The operation timed out.',
      'TimeoutError',
    );
    const errTimeout = Object.assign(new Error('Request timed out'), {
      name: 'TimeoutError',
    });

    expect(isTimeoutError(domTimeout)).toBe(true);
    expect(isTimeoutError(errTimeout)).toBe(true);
    expect(isTimeoutError(new DOMException('Aborted', 'AbortError'))).toBe(
      false,
    );
    expect(isTimeoutError(new TypeError('Failed to fetch'))).toBe(false);

    expect(formatFullTextFetchError(domTimeout, true)).toBe(
      FULL_TEXT_TIMEOUT_NOTICE,
    );
    expect(formatFullTextFetchError(errTimeout, true)).toBe(
      FULL_TEXT_TIMEOUT_NOTICE,
    );
    expect(formatFullTextFetchError(domTimeout, false)).toBe(
      OFFLINE_FULL_TEXT_NOTICE,
    );

    expect(formatAiSummaryFetchError(domTimeout, true)).toBe(
      AI_SUMMARY_TIMEOUT_NOTICE,
    );
    expect(formatAiSummaryFetchError(errTimeout, true)).toBe(
      AI_SUMMARY_TIMEOUT_NOTICE,
    );
    expect(formatAiSummaryFetchError(domTimeout, false)).toBe(
      OFFLINE_AI_SUMMARY_NOTICE,
    );
    expect(
      formatAiSummaryFetchError(new TypeError('Failed to fetch'), true),
    ).toBe(OFFLINE_AI_SUMMARY_NOTICE);
    expect(formatAiSummaryFetchError(new Error('Provider error'), true)).toBe(
      'Provider error',
    );
    expect(formatAiSummaryFetchError(null, true)).toBe(
      'Could not generate AI summary.',
    );
  });
});
