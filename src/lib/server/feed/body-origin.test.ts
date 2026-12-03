import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

describe('article body origin provenance', () => {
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
    expect(
      inferBodyOriginFromText('', '<pre><code>&lt;Button /&gt;</code></pre>'),
    ).toBe('full');
    expect(inferBodyOriginFromText('', '<p>Vec&lt;String&gt; note</p>')).toBe(
      'summary',
    );
    expect(shouldCrawlArticleBody('full', '', '.newsletter-cta')).toBe(true);
  });

  it('distinguishes multi-block and >=480-char full bodies from <1200-char ellipsis teasers', () => {
    const multiBlockHtml = `<p>${'First paragraph with substantive context. '.repeat(3)}</p><p>${'Second paragraph continuing the full post body. '.repeat(3)}</p>`;
    expect(inferBodyOriginFromText('Short intro.', multiBlockHtml)).toBe(
      'full',
    );

    const singleBlockFull = `<p>${'Complete single-paragraph essay without trailing truncation markers. '.repeat(8)}</p>`;
    expect(inferBodyOriginFromText('', singleBlockFull)).toBe('full');

    const longEllipsisTeaser = `${'Extended publisher teaser paragraph over four hundred eighty characters that cuts off mid-thought'.repeat(6)}…`;
    expect(longEllipsisTeaser.length).toBeGreaterThanOrEqual(480);
    expect(longEllipsisTeaser.length).toBeLessThan(1200);
    expect(inferBodyOriginFromText('', `<p>${longEllipsisTeaser}</p>`)).toBe(
      'summary',
    );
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

  it('normalizes legacy body_origin labels and honors explicit contentSource hints', () => {
    expect(normalizeLegacyBodyOrigin('crawled')).toBe('crawled');
    expect(normalizeLegacyBodyOrigin('extracted')).toBe('crawled');
    expect(normalizeLegacyBodyOrigin('feed_summary')).toBe('summary');
    expect(normalizeLegacyBodyOrigin('empty')).toBe('empty');
    expect(
      normalizeLegacyBodyOrigin('feed', {
        summary: 'Teaser.',
        content: '<p>Teaser.</p>',
      }),
    ).toBe('summary');
    expect(
      normalizeLegacyBodyOrigin('feed', {
        summary: 'Teaser.',
        content: `<p>Teaser.</p><p>${'Expanded inline feed body paragraph. '.repeat(8)}</p>`,
      }),
    ).toBe('full');

    expect(
      resolveArticleBodyOrigin({
        summary: 'Summary fallback',
        content: `<p>${'Summary fallback '.repeat(40)}</p>`,
        contentSource: 'summary',
      }),
    ).toBe('summary');
    expect(normalizePersistedBodyOrigin('extracted')).toBe('crawled');
    expect(normalizePersistedBodyOrigin('unknown')).toBe('summary');
  });

  it('detects articles.body_origin dynamically and caches positive schema checks per DB handle', () => {
    const db = testDb.db;
    expect(hasArticleBodyOriginColumn(db)).toBe(false);

    db.exec(
      "ALTER TABLE articles ADD COLUMN body_origin TEXT NOT NULL DEFAULT 'summary'",
    );
    expect(hasArticleBodyOriginColumn(db)).toBe(true);
    expect(hasArticleBodyOriginColumn(db)).toBe(true);
  });
});
