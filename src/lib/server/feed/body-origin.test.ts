import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { getDb } from '#lib/server/db/index.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import {
  hasArticleBodyOriginColumn,
  hasStoredArticleBody,
  inferBodyOriginFromText,
  normalizeLegacyBodyOrigin,
  normalizePersistedBodyOrigin,
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from './body-origin.ts';

describe('article body origin classification and selector crawl gating', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-body-origin-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('classifies escaped generics, JSX snippets, and open dialogs as non-empty text via tag-first stripHtml', () => {
    expect(
      inferBodyOriginFromText('', '<pre><code>&lt;Button /&gt;</code></pre>'),
    ).toBe('full');
    expect(
      inferBodyOriginFromText(
        'Short intro',
        '<p>Short intro and <code>Vec&lt;String&gt;</code> comparison notes.</p>',
      ),
    ).toBe('full');
    expect(inferBodyOriginFromText('', '<div>   </div>')).toBe('empty');
  });

  it('treats rich-media markup as stored full bodies even when plain text is empty', () => {
    for (const html of [
      '<figure><img src="https://example.com/comic.png" alt=""></figure>',
      '<video controls src="https://example.com/clip.mp4"></video>',
      '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" /></svg>',
    ]) {
      expect(hasStoredArticleBody(html)).toBe(true);
      expect(inferBodyOriginFromText('', html)).toBe('full');
      expect(resolveArticleBodyOrigin({ summary: '', content: html })).toBe(
        'full',
      );
      expect(shouldCrawlArticleBody('full')).toBe(false);
      expect(shouldCrawlArticleBody('full', '.comic-transcript')).toBe(true);
    }

    expect(hasStoredArticleBody('<div>   </div>')).toBe(false);
    expect(hasStoredArticleBody('<div>   </div>', 'Summary fallback')).toBe(
      true,
    );
    expect(inferBodyOriginFromText('', '<div>   </div>')).toBe('empty');
    expect(shouldCrawlArticleBody('full', '', '.newsletter-cta')).toBe(true);
  });

  it('distinguishes multi-block and full bodies from >=480-char truncated summary teasers', () => {
    const multiBlockHtml = `<p>${'First paragraph with substantive context. '.repeat(3)}</p><p>${'Second paragraph continuing the full post body. '.repeat(3)}</p>`;
    expect(inferBodyOriginFromText('Short intro.', multiBlockHtml)).toBe(
      'full',
    );

    const singleBlockFull = `<p>${'Complete single-paragraph essay without trailing truncation markers. '.repeat(8)}</p>`;
    expect(inferBodyOriginFromText('', singleBlockFull)).toBe('full');

    const longEllipsisTeaser = `${'Extended publisher teaser paragraph over four hundred eighty characters that cuts off mid-thought'.repeat(6)}…`;
    expect(longEllipsisTeaser.length).toBeGreaterThanOrEqual(480);
    expect(longEllipsisTeaser.length).toBeLessThan(1200);
    expect(
      inferBodyOriginFromText(
        longEllipsisTeaser,
        `<p>${longEllipsisTeaser.slice(0, -1)} read more</p>`,
      ),
    ).toBe('summary');
    expect(shouldCrawlArticleBody('summary')).toBe(true);

    const veryLongBodyEndingWithEllipsis = `${'Full-length essay exceeding twelve hundred characters that happens to conclude with rhetorical trailing dots. '.repeat(12)}...`;
    expect(veryLongBodyEndingWithEllipsis.length).toBeGreaterThanOrEqual(1200);
    expect(
      inferBodyOriginFromText('', `<p>${veryLongBodyEndingWithEllipsis}</p>`),
    ).toBe('full');
  });

  it('normalizes legacy provenance tokens and gates full-body crawls on cssSelector or removeSelector', () => {
    expect(normalizeLegacyBodyOrigin('crawled')).toBe('crawled');
    expect(normalizeLegacyBodyOrigin('extracted')).toBe('crawled');
    expect(normalizeLegacyBodyOrigin('feed_summary')).toBe('summary');
    expect(normalizeLegacyBodyOrigin('empty')).toBe('empty');
    expect(
      resolveArticleBodyOrigin({
        bodyOrigin: 'extracted',
        summary: 'Teaser',
        content: '<p>Full text</p>',
      }),
    ).toBe('crawled');
    expect(
      resolveArticleBodyOrigin({
        contentSource: 'feed_full',
        summary: 'Same length',
        content: '<p>Same length</p>',
      }),
    ).toBe('full');
    expect(
      resolveArticleBodyOrigin({
        contentSource: 'feed_excerpt',
        summary: '',
        content: '<p>Excerpt</p>',
      }),
    ).toBe('summary');
    expect(
      resolveArticleBodyOrigin({
        summary: 'Summary fallback',
        content: `<p>${'Summary fallback '.repeat(40)}</p>`,
        contentSource: 'summary',
      }),
    ).toBe('summary');
    expect(normalizePersistedBodyOrigin('extracted')).toBe('crawled');
    expect(normalizePersistedBodyOrigin('unknown')).toBe('summary');

    expect(shouldCrawlArticleBody('empty')).toBe(true);
    expect(shouldCrawlArticleBody('summary')).toBe(true);
    expect(shouldCrawlArticleBody('full')).toBe(false);
    expect(shouldCrawlArticleBody('full', 'article.post-body')).toBe(true);
    expect(shouldCrawlArticleBody('full', '', '.newsletter-cta')).toBe(true);
    expect(
      shouldCrawlArticleBody('crawled', 'article.post-body', '.newsletter-cta'),
    ).toBe(false);
  });

  it('detects articles.body_origin dynamically and caches positive schema checks per DB handle', () => {
    expect(hasArticleBodyOriginColumn(testDb.db)).toBe(true);
    expect(hasArticleBodyOriginColumn(testDb.db)).toBe(true);

    const legacyDb = new Database(':memory:');
    try {
      legacyDb.exec(
        'CREATE TABLE articles (id TEXT PRIMARY KEY, content TEXT)',
      );
      const typedLegacy = legacyDb as unknown as ReturnType<typeof getDb>;
      expect(hasArticleBodyOriginColumn(typedLegacy)).toBe(false);
      legacyDb.exec(
        "ALTER TABLE articles ADD COLUMN body_origin TEXT NOT NULL DEFAULT ''",
      );
      expect(hasArticleBodyOriginColumn(typedLegacy)).toBe(true);
      expect(hasArticleBodyOriginColumn(typedLegacy)).toBe(true);
    } finally {
      legacyDb.close();
    }
  });
});
