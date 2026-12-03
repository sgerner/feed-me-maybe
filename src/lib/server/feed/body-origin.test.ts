import { describe, expect, it } from 'vitest';
import { createTestDb } from '#lib/server/db/test-db.ts';
import {
  hasRichMediaHtml,
  inferBodyOriginFromText,
  isArticleBodyOrigin,
  normalizePersistedBodyOrigin,
  resolveArticleBodyOrigin,
  shouldCrawlArticleBody,
} from './body-origin';
import {
  doesCrawlPayloadMatchSettings,
  normalizeCrawlSettings,
  stampLegacyCrawlJobSettingsForFeed,
} from './job-queue';

describe('article body_origin provenance and crawl eligibility', () => {
  it('validates canonical body_origin values', () => {
    expect(isArticleBodyOrigin('empty')).toBe(true);
    expect(isArticleBodyOrigin('summary')).toBe(true);
    expect(isArticleBodyOrigin('full')).toBe(true);
    expect(isArticleBodyOrigin('crawled')).toBe(true);
    expect(isArticleBodyOrigin('')).toBe(false);
    expect(isArticleBodyOrigin('extracted')).toBe(false);
    expect(isArticleBodyOrigin('feed')).toBe(false);
  });

  it('classifies legacy untagged rows accurately across empty, >500-char teasers, rich media, and full articles', () => {
    expect(inferBodyOriginFromText('', '')).toBe('empty');
    expect(inferBodyOriginFromText('', 'Short teaser')).toBe('summary');
    expect(inferBodyOriginFromText('', 'A'.repeat(600))).toBe('full');
    expect(
      inferBodyOriginFromText('Short summary.', '<p>Short summary.</p>'),
    ).toBe('summary');

    const longTeaser =
      'Legacy teaser paragraph with enough prose to exceed the 500-character summary slice while staying well below full-article length. '.repeat(
        6,
      );
    expect(longTeaser.length).toBeGreaterThan(500);
    expect(longTeaser.length).toBeLessThan(1600);
    expect(
      inferBodyOriginFromText(
        longTeaser.slice(0, 500).trim(),
        `<p>${longTeaser}</p>`,
      ),
    ).toBe('summary');

    const fullArticle =
      'Comprehensive full-length RSS article body or pruned crawled article prose that exceeds sixteen hundred plain characters. '.repeat(
        16,
      );
    expect(fullArticle.length).toBeGreaterThanOrEqual(1600);
    expect(
      inferBodyOriginFromText(
        fullArticle.slice(0, 500).trim(),
        `<article><p>${fullArticle}</p></article>`,
      ),
    ).toBe('full');

    expect(
      hasRichMediaHtml('<figure><img src="https://x.test/c.png"></figure>'),
    ).toBe(true);
    expect(
      inferBodyOriginFromText(
        '',
        '<figure><img src="https://x.test/comic.png" alt="" /></figure>',
      ),
    ).toBe('full');
  });

  it('resolves persisted, blank, and legacy provenance labels and normalizes empty sanitized HTML', () => {
    expect(
      resolveArticleBodyOrigin({
        bodyOrigin: 'crawled',
        summary: 'Teaser',
        content: '<p>Teaser</p>',
      }),
    ).toBe('crawled');
    expect(
      resolveArticleBodyOrigin({
        bodyOrigin: 'extracted',
        summary: 'Teaser',
        content: '<p>Teaser</p>',
      }),
    ).toBe('crawled');
    expect(
      resolveArticleBodyOrigin({
        bodyOrigin: 'feed',
        summary: 'Teaser',
        content: '<p>Teaser</p>',
      }),
    ).toBe('full');
    expect(
      resolveArticleBodyOrigin({
        bodyOrigin: 'feed_full',
        summary: 'Teaser',
        content: '<p>Teaser</p>',
      }),
    ).toBe('full');
    expect(
      resolveArticleBodyOrigin({
        bodyOrigin: 'feed_summary',
        summary: 'Teaser',
        content: '<p>Longer body text that would otherwise look full.</p>',
      }),
    ).toBe('summary');
    expect(
      resolveArticleBodyOrigin({
        bodyOrigin: '',
        contentSource: 'feed_excerpt',
        summary: 'Teaser',
        content: '<p>Longer body text that would otherwise look full.</p>',
      }),
    ).toBe('summary');
    expect(
      resolveArticleBodyOrigin({
        bodyOrigin: '',
        summary: 'Teaser',
        content: '<p>Teaser</p>',
      }),
    ).toBe('summary');

    expect(normalizePersistedBodyOrigin('full', '', '<div>   </div>')).toBe(
      'empty',
    );
    expect(
      normalizePersistedBodyOrigin(
        'full',
        '',
        '<img src="https://example.com/panel.png" />',
      ),
    ).toBe('full');
  });

  it('decides crawl eligibility for default Readability and custom CSS selectors while always preserving crawled bodies', () => {
    expect(shouldCrawlArticleBody('empty', '')).toBe(true);
    expect(shouldCrawlArticleBody('summary', '')).toBe(true);
    expect(shouldCrawlArticleBody('full', '')).toBe(false);
    expect(shouldCrawlArticleBody('crawled', '')).toBe(false);

    expect(shouldCrawlArticleBody('empty', 'article.post-body')).toBe(true);
    expect(shouldCrawlArticleBody('summary', 'article.post-body')).toBe(true);
    expect(shouldCrawlArticleBody('full', 'article.post-body')).toBe(true);
    expect(shouldCrawlArticleBody('crawled', 'article.post-body')).toBe(false);
  });

  it('preserves unedited legacy crawl tombstones while stamping previous settings before feed crawl edits', () => {
    const testDb = createTestDb('feed-me-maybe-body-origin-');
    try {
      const db = testDb.db;
      const now = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, use_proxy, created_at, updated_at)
         VALUES ('f-legacy', 'https://legacy.example/rss', 'Legacy Feed', 1, 1, '.old-body', 0, ?, ?)`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
         VALUES ('a-legacy', 'f-legacy', 'g-1', 'https://legacy.example/1', 'Legacy Item', 'Teaser', '<p>Upgraded</p>', 'crawled', ?, ?, ?)`,
      ).run(now, now, now);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
         VALUES ('j-legacy', 'article_crawl', 'completed', ?, '{"upgraded":true}', 1, 2, ?, ?)`,
      ).run(
        JSON.stringify({ articleId: 'a-legacy', feedId: 'f-legacy' }),
        now,
        now,
      );

      // Before editing settings, legacy unkeyed job matches the feed's current settings
      expect(
        doesCrawlPayloadMatchSettings(
          { articleId: 'a-legacy', feedId: 'f-legacy' },
          normalizeCrawlSettings({ cssSelector: '.old-body', useProxy: 0 }),
        ),
      ).toBe(true);

      // Stamping previous settings before changing css_selector records .old-body so the new selector triggers refresh
      expect(
        stampLegacyCrawlJobSettingsForFeed(
          'f-legacy',
          { cssSelector: '.old-body', useProxy: 0 },
          db,
        ),
      ).toBe(1);

      const stamped = JSON.parse(
        db
          .prepare('SELECT payload FROM jobs WHERE id = ?')
          .pluck()
          .get('j-legacy') as string,
      ) as Record<string, unknown>;
      expect(stamped).toMatchObject({
        articleId: 'a-legacy',
        feedId: 'f-legacy',
        cssSelector: '.old-body',
        useProxy: false,
      });
      expect(
        doesCrawlPayloadMatchSettings(
          stamped,
          normalizeCrawlSettings({ cssSelector: '.new-body', useProxy: 0 }),
        ),
      ).toBe(false);
    } finally {
      testDb.cleanup();
    }
  });
});
