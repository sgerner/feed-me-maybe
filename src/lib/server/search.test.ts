import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

describe('personal search engine', () => {
  let testDb: TestDbHandle;
  let now = Date.now();

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-search-');
  });

  beforeEach(() => {
    testDb.reset();
    const db = testDb.db;
    now = Date.now();
    const insertFeed = db.prepare(
      'INSERT INTO feeds (id, url, title, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insertFeed.run(
      'feed-science',
      'https://example.com/science.xml',
      'Science Feed',
      'science',
      now,
      now,
    );
    insertFeed.run(
      'feed-world',
      'https://example.com/world.xml',
      'World Feed',
      'world',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertArticle.run(
      'article-quantum',
      'feed-science',
      'https://example.com/quantum',
      'Quantum computing breakthrough',
      'Ada Lovelace',
      'A quantum processor made a useful advance.',
      'Researchers explain the quantum error correction result.',
      '["research"]',
      now - 1_000,
      now - 1_000,
      0,
      1,
      0,
      0,
      80,
      80,
      now,
      now,
    );
    insertArticle.run(
      'article-climate',
      'feed-science',
      'https://example.com/climate',
      'Climate data archive expands',
      'Grace Hopper',
      'A new archive helps scientists compare climate data.',
      'The climate research archive is open to the public.',
      '["environment"]',
      now - 2_000,
      now - 2_000,
      1,
      0,
      0,
      0,
      70,
      70,
      now,
      now,
    );
    insertArticle.run(
      'article-hidden',
      'feed-world',
      'https://example.com/hidden',
      'Hidden quantum analysis',
      'Alan Turing',
      'An older analysis of quantum systems.',
      'Full hidden content about quantum systems.',
      '["analysis"]',
      now - 3_000,
      now - 3_000,
      0,
      0,
      1,
      0,
      60,
      60,
      now,
      now,
    );
    insertArticle.run(
      'article-rejected',
      'feed-world',
      'https://example.com/rejected',
      'Rejected quantum story',
      'Katherine Johnson',
      'Not a story to keep.',
      'Rejected quantum content.',
      '["opinion"]',
      now - 4_000,
      now - 4_000,
      0,
      0,
      1,
      1,
      10,
      10,
      now,
      now,
    );
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('indexes article fields and returns highlighted matches', async () => {
    const { searchArticles } = await import('./search');
    const result = searchArticles({ query: 'quantum', sort: 'relevance' });

    expect(result.total).toBe(1);
    expect(result.articles.map((article) => article.id)).toEqual([
      'article-quantum',
    ]);
    expect(result.articles[0]?.titleHighlight?.toLowerCase()).toContain(
      '<mark>quantum</mark>',
    );
    expect(result.articles[0]?.contentHighlight).toContain(
      '<mark>quantum</mark>',
    );
  });

  it('filters unread matches by quoted category operators including spaces and escaped quotes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { buildUnreadSearchQuery } = await import('#lib/search-query.ts');
    const { parseSearchQuery, searchArticles } = await import('./search');
    const db = getDb();

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-quoted-cat',
      'https://example.com/quoted-cat.xml',
      'Quoted Category Feed',
      'Deep "Tech" Briefs',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, content, published_at, fetched_at,
         read, saved, hidden, thumbs_down, heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
              (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'article-quoted-unread',
      'feed-quoted-cat',
      'https://example.com/quoted-unread',
      'Unread deep tech story',
      'Unread summary.',
      'Unread content.',
      now - 500,
      now - 500,
      0,
      0,
      0,
      0,
      75,
      75,
      now,
      now,
      'article-quoted-read',
      'feed-quoted-cat',
      'https://example.com/quoted-read',
      'Read deep tech story',
      'Read summary.',
      'Read content.',
      now - 600,
      now - 600,
      1,
      0,
      0,
      0,
      75,
      75,
      now,
      now,
    );

    const query = buildUnreadSearchQuery('Deep "Tech" Briefs');
    expect(query).toBe('category:"Deep ""Tech"" Briefs" is:unread');
    expect(parseSearchQuery(query).filters).toEqual({
      category: 'Deep "Tech" Briefs',
      categories: ['Deep "Tech" Briefs'],
      unread: true,
    });

    const result = searchArticles({ query, sort: 'relevance' });
    expect(result.sort).toBe('relevance');
    expect(result.total).toBe(1);
    expect(result.articles.map((article) => article.id)).toEqual([
      'article-quoted-unread',
    ]);
  });

  it('exposes hidden and rejected articles only through explicit state filters', async () => {
    const { searchArticles } = await import('./search');
    const hidden = searchArticles({
      query: 'quantum is:hidden',
      sort: 'relevance',
    });
    const rejected = searchArticles({
      query: 'quantum is:rejected',
      sort: 'relevance',
    });

    expect(hidden.articles.map((article) => article.id)).toEqual(
      expect.arrayContaining(['article-hidden', 'article-rejected']),
    );
    expect(rejected.articles.map((article) => article.id)).toEqual([
      'article-rejected',
    ]);
  });

  it('supports safe feed, category, date, and state operators', async () => {
    const { searchArticles, parseSearchQuery, SearchQueryError } =
      await import('./search');
    const result = searchArticles({
      query:
        'quantum feed:"World Feed" category:world after:2020-01-01 is:hidden is:rejected',
      sort: 'relevance',
    });

    expect(result.total).toBe(1);
    expect(result.articles[0]?.id).toBe('article-rejected');
    expect(parseSearchQuery('is:unread').filters.unread).toBe(true);
    expect(() => parseSearchQuery('before:not-a-date')).toThrow(
      SearchQueryError,
    );
    expect(() => parseSearchQuery('is:drop-table')).toThrow(SearchQueryError);
  });

  it('keeps recent cursor pagination stable and updates the FTS trigger index', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { searchArticles } = await import('./search');
    const first = searchArticles({ limit: 1, sort: 'recent' });
    expect(first.articles).toHaveLength(1);
    expect(first.nextCursor).toBeTruthy();

    const second = searchArticles({
      limit: 10,
      sort: 'recent',
      cursor: first.nextCursor!,
    });
    expect(second.articles.map((article) => article.id)).not.toContain(
      first.articles[0]?.id,
    );
    expect(
      new Set(
        [...first.articles, ...second.articles].map((article) => article.id),
      ).size,
    ).toBe(2);

    getDb()
      .prepare('UPDATE articles SET title = ?, content = ? WHERE id = ?')
      .run(
        'New astronomy report',
        'Astronomy and orbital mechanics.',
        'article-climate',
      );
    const updated = searchArticles({ query: 'astronomy', sort: 'relevance' });
    expect(updated.articles.map((article) => article.id)).toEqual([
      'article-climate',
    ]);
  });

  it('keeps relevance cursor pagination stable across tied scores', async () => {
    const { searchArticles } = await import('./search');
    const first = searchArticles({
      query: 'quantum is:hidden',
      limit: 1,
      sort: 'relevance',
    });
    expect(first.nextCursor).toBeTruthy();
    const second = searchArticles({
      query: 'quantum is:hidden',
      limit: 10,
      sort: 'relevance',
      cursor: first.nextCursor!,
    });

    expect(second.articles.map((article) => article.id)).not.toContain(
      first.articles[0]?.id,
    );
    expect(
      new Set(
        [...first.articles, ...second.articles].map((article) => article.id),
      ).size,
    ).toBe(2);
  });

  it('runs the versioned migration idempotently', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { initializeDatabase } = await import('#lib/server/db/migrate.ts');
    initializeDatabase();
    initializeDatabase();
    const migration = getDb()
      .prepare('SELECT version, name FROM schema_migrations WHERE version = 1')
      .get() as { version: number; name: string };
    expect(migration).toEqual({
      version: 1,
      name: 'article_state_search_foundation',
    });
    const migration11 = getDb()
      .prepare('SELECT version, name FROM schema_migrations WHERE version = 11')
      .get() as { version: number; name: string };
    expect(migration11).toEqual({
      version: 11,
      name: 'strip_html_fts_index_and_triggers',
    });
    expect(
      (
        getDb()
          .prepare('SELECT COUNT(*) AS count FROM article_search')
          .get() as { count: number }
      ).count,
    ).toBe(4);
  });

  it('returns matched-only body snippets, strips HTML attributes, preserves title-only Markdown fallbacks, and falls back to recent sort without positive FTS terms', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { initializeDatabase } = await import('#lib/server/db/migrate.ts');
    const { formatContent } = await import('#lib/utils/format.ts');
    const { searchArticles, SearchQueryError } = await import('./search');
    const db = getDb();

    // 1. Body-only match + HTML attribute/script stripping
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'article-body-only',
      'feed-science',
      'https://example.com/body-only',
      'Weekly laboratory digest',
      'Niels Bohr',
      '<p class="decoyattr" data-topic="decoyattr">General overview without the target keyword.</p>',
      '<article data-attr="decoyattr"><p>Deep inside the body we examine <a href="https://example.com/decoyattr">superconducting</a> resonators &amp; cryogenics.</p><script>const decoyscript = true;</script></article>',
      '["physics"]',
      now - 500,
      now - 500,
      0,
      0,
      0,
      0,
      75,
      75,
      now,
      now,
    );

    expect(
      searchArticles({ query: 'decoyattr', sort: 'relevance' }).articles,
    ).toHaveLength(0);
    expect(
      searchArticles({ query: 'decoyscript', sort: 'relevance' }).articles,
    ).toHaveLength(0);

    const bodyMatch = searchArticles({
      query: 'superconducting',
      sort: 'relevance',
    });
    expect(bodyMatch.sort).toBe('relevance');
    expect(bodyMatch.articles.map((a) => a.id)).toEqual(['article-body-only']);
    expect(bodyMatch.articles[0]?.titleHighlight).toBeNull();
    expect(bodyMatch.articles[0]?.summaryHighlight).toBeNull();
    expect(bodyMatch.articles[0]?.contentHighlight).toContain(
      '<mark>superconducting</mark>',
    );
    expect(bodyMatch.articles[0]?.contentHighlight).toContain('&amp;');
    expect(bodyMatch.articles[0]?.contentHighlight).not.toMatch(
      /<article|<p|<a|decoyattr/i,
    );

    // Verify migration 11 backfill cleans pre-existing raw HTML in article_search
    const bodyRowid = (
      db
        .prepare('SELECT rowid FROM articles WHERE id = ?')
        .get('article-body-only') as { rowid: number }
    ).rowid;
    db.prepare('DELETE FROM article_search WHERE rowid = ?').run(bodyRowid);
    db.prepare(
      `INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
       VALUES (?, 'article-body-only', 'Weekly laboratory digest', 'Niels Bohr', '<p class="legacyattr">Overview</p>', '<div data-legacy="legacyattr">Plain body</div>', 'Science Feed', 'science')`,
    ).run(bodyRowid);
    expect(
      searchArticles({ query: 'legacyattr', sort: 'relevance' }).articles,
    ).toHaveLength(1);

    db.prepare('DELETE FROM schema_migrations WHERE version = 11').run();
    initializeDatabase();
    expect(
      searchArticles({ query: 'legacyattr', sort: 'relevance' }).articles,
    ).toHaveLength(0);

    // 2. Title-only match keeps summaryHighlight and contentHighlight null for Markdown fallback + escapes HTML in titleHighlight
    const markdownSummary =
      '**Bold** summary with `inline code` and no title keyword.';
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'article-title-markdown',
      'feed-science',
      'https://example.com/title-md',
      'Photonic <chip> architecture',
      'Emmy Noether',
      markdownSummary,
      'Detailed optical waveguide notes.',
      '["hardware"]',
      now - 250,
      now - 250,
      0,
      0,
      0,
      0,
      85,
      85,
      now,
      now,
    );

    const titleOnly = searchArticles({ query: 'Photonic', sort: 'relevance' });
    expect(titleOnly.articles.map((a) => a.id)).toEqual([
      'article-title-markdown',
    ]);
    expect(titleOnly.articles[0]?.titleHighlight).toBe(
      '<mark>Photonic</mark> &lt;chip&gt; architecture',
    );
    expect(titleOnly.articles[0]?.summaryHighlight).toBeNull();
    expect(titleOnly.articles[0]?.contentHighlight).toBeNull();
    expect(formatContent(titleOnly.articles[0]?.summary)).toContain(
      '<strong>Bold</strong>',
    );

    // 3. Filter-only and standalone negation queries preserve sort=relevance with personalized ranking, while empty queries fall back to recent
    const filterOnly = searchArticles({
      query: 'is:unread',
      sort: 'relevance',
      limit: 2,
    });
    expect(filterOnly.sort).toBe('relevance');
    expect(filterOnly.articles.map((a) => a.id)).toEqual([
      'article-title-markdown',
      'article-quantum',
    ]);
    expect(filterOnly.nextCursor).toBeTruthy();

    const filterOnlyNextPage = searchArticles({
      query: 'is:unread',
      sort: 'relevance',
      cursor: filterOnly.nextCursor!,
    });
    expect(filterOnlyNextPage.sort).toBe('relevance');
    expect(filterOnlyNextPage.articles.map((a) => a.id)).toEqual([
      'article-body-only',
    ]);

    const emptyQueryRelevance = searchArticles({
      query: '',
      sort: 'relevance',
    });
    expect(emptyQueryRelevance.sort).toBe('recent');

    const negationRelevance = searchArticles({
      query: '-quantum',
      sort: 'relevance',
    });
    expect(negationRelevance.sort).toBe('relevance');
    expect(negationRelevance.articles.map((a) => a.id)).toEqual([
      'article-title-markdown',
      'article-body-only',
      'article-climate',
    ]);

    expect(() =>
      searchArticles({ query: 'quantum', sort: 'invalid' as never }),
    ).toThrow(SearchQueryError);
  });

  it('excludes paused feeds from default searches while allowing explicit feed or state filters', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { searchArticles } = await import('./search');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)',
    ).run(
      'feed-paused-search',
      'https://paused.example.com/rss',
      'Paused Search Feed',
      'world',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, hidden, rejected, thumbs_down, fetched_at, created_at, updated_at)
       VALUES ('paused-quantum', 'feed-paused-search', 'https://paused.example.com/q', 'Paused quantum article', 'Quantum paused summary', 'Quantum paused content', 0, 1, 0, 0, 0, ?, ?, ?)`,
    ).run(now, now, now);

    const defaultResult = searchArticles({
      query: 'quantum is:unread category:world',
      sort: 'recent',
    });
    expect(defaultResult.articles.map((a) => a.id)).not.toContain(
      'paused-quantum',
    );

    const savedResult = searchArticles({
      query: 'quantum is:saved',
      sort: 'recent',
    });
    expect(savedResult.articles.map((a) => a.id)).toContain('paused-quantum');

    const explicitFeedResult = searchArticles({
      query: 'quantum feed:"Paused Search Feed"',
      sort: 'recent',
    });
    expect(explicitFeedResult.articles.map((a) => a.id)).toContain(
      'paused-quantum',
    );
  });

  it('supports quoted phrases, boolean OR, term exclusions, item categories, and hidden saved bookmarks', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { searchArticles, parseSearchQuery } = await import('./search');
    const db = getDb();

    // Quoted exact phrase matches adjacent words in order, not reversed order
    expect(parseSearchQuery('"quantum computing"').text).toBe(
      '"quantum computing"',
    );
    const exactMatch = searchArticles({
      query: '"quantum computing"',
      sort: 'relevance',
    });
    expect(exactMatch.articles.map((a) => a.id)).toEqual(['article-quantum']);

    const reversedMismatch = searchArticles({
      query: '"computing quantum"',
      sort: 'relevance',
    });
    expect(reversedMismatch.articles).toHaveLength(0);

    // Bare boolean OR matches either side
    expect(parseSearchQuery('quantum OR climate').text).toBe(
      '"quantum" OR "climate"',
    );
    const orResult = searchArticles({
      query: 'quantum OR climate',
      sort: 'recent',
    });
    expect(orResult.articles.map((a) => a.id)).toEqual([
      'article-quantum',
      'article-climate',
    ]);

    // Exclusion with -term and NOT term
    const excludedFromOr = searchArticles({
      query: 'quantum OR climate -climate',
      sort: 'recent',
    });
    expect(excludedFromOr.articles.map((a) => a.id)).toEqual([
      'article-quantum',
    ]);

    const notKeywordResult = searchArticles({
      query: 'quantum OR climate NOT quantum',
      sort: 'recent',
    });
    expect(notKeywordResult.articles.map((a) => a.id)).toEqual([
      'article-climate',
    ]);

    // Standalone -term exclusion works without invalid FTS5 syntax
    const standaloneNegative = searchArticles({
      query: '-quantum',
      sort: 'recent',
    });
    expect(standaloneNegative.articles.map((a) => a.id)).toEqual([
      'article-climate',
    ]);

    // Multi-is: composition (is:unread is:saved)
    const unreadSaved = searchArticles({
      query: 'is:unread is:saved',
      sort: 'recent',
    });
    expect(unreadSaved.articles.map((a) => a.id)).toEqual(['article-quantum']);

    // Plain-text FTS5 searches index article.categories as well as feed.category
    const byArticleCategory = searchArticles({
      query: 'environment',
      sort: 'relevance',
    });
    expect(byArticleCategory.articles.map((a) => a.id)).toEqual([
      'article-climate',
    ]);

    // is:saved does not exclude hidden bookmarks
    db.prepare('UPDATE articles SET hidden = 1 WHERE id = ?').run(
      'article-quantum',
    );
    const savedWhileHidden = searchArticles({
      query: 'is:saved',
      sort: 'recent',
    });
    expect(savedWhileHidden.articles.map((a) => a.id)).toContain(
      'article-quantum',
    );

    // Trigger delete removes row from article_search via article_search_map lookup
    db.prepare('DELETE FROM articles WHERE id = ?').run('article-climate');
    expect(
      searchArticles({ query: 'climate', sort: 'relevance' }).articles,
    ).toHaveLength(0);
  });

  it('preserves quoted NOT phrases across search and recovery without splitting inside quotes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { initializeDatabase } = await import('#lib/server/db/migrate.ts');
    const { listRecoveryArticles } =
      await import('#lib/server/article-state.ts');
    const { countSearchMatches, normalizeFtsSearchQuery, searchArticles } =
      await import('./search');
    const db = getDb();

    db.prepare('DELETE FROM schema_migrations WHERE version = 16').run();
    initializeDatabase();
    initializeDatabase();

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, hidden_at, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    insertArticle.run(
      'article-do-not-merge',
      'feed-science',
      'https://example.com/dnm',
      'Draft PR: do NOT merge this branch',
      'Linus',
      'Work in progress.',
      'Contains quantum draft notes; do NOT merge.',
      '["dev"]',
      now - 100,
      now - 100,
      0,
      0,
      0,
      null,
      0,
      50,
      50,
      now,
      now,
    );
    insertArticle.run(
      'article-do-merge',
      'feed-science',
      'https://example.com/dm',
      'Ready PR: please do merge today',
      'Linus',
      'Reviewed quantum patch.',
      'Safe to do merge now.',
      '["dev"]',
      now - 200,
      now - 200,
      0,
      0,
      0,
      null,
      0,
      50,
      50,
      now,
      now,
    );

    expect(normalizeFtsSearchQuery('NOT "do NOT merge"')).toEqual({
      ftsQuery: 'NOT "do NOT merge"',
      standaloneNegation: '"do NOT merge"',
      emptyMatch: false,
    });
    expect(normalizeFtsSearchQuery('-"do NOT merge" -"NOT urgent"')).toEqual({
      ftsQuery: 'NOT "do NOT merge" NOT "NOT urgent"',
      standaloneNegation: '"do NOT merge" OR "NOT urgent"',
      emptyMatch: false,
    });

    // Positive quoted NOT phrase matches only the exact phrase
    expect(
      searchArticles({
        query: '"do NOT merge"',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(['article-do-not-merge']);

    // Standalone NOT "do NOT merge" and -"do NOT merge" exclude article-do-not-merge
    // while keeping article-do-merge (which contains "do" and "merge" without "NOT")
    for (const query of ['NOT "do NOT merge"', '-"do NOT merge"']) {
      const ids = searchArticles({ query, sort: 'recent' }).articles.map(
        (a) => a.id,
      );
      expect(ids).not.toContain('article-do-not-merge');
      expect(ids).toContain('article-do-merge');
      expect(countSearchMatches(query).totalCount).toBe(ids.length);
    }

    // Combined positive term + quoted NOT exclusion
    expect(
      searchArticles({
        query: 'quantum NOT "do NOT merge"',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['article-do-merge', 'article-quantum']);

    // Recovery search stays aligned on standalone quoted NOT exclusions
    insertArticle.run(
      'recovery-do-not-merge',
      'feed-science',
      'https://example.com/rec-dnm',
      'Hidden draft: do NOT merge',
      'Reviewer',
      'Draft summary.',
      'Body says do NOT merge.',
      '["dev"]',
      now - 50,
      now - 50,
      0,
      0,
      1,
      now - 50,
      0,
      10,
      10,
      now,
      now,
    );
    insertArticle.run(
      'recovery-do-merge',
      'feed-science',
      'https://example.com/rec-dm',
      'Hidden ready: do merge',
      'Reviewer',
      'Ready summary.',
      'Body says do merge.',
      '["dev"]',
      now - 60,
      now - 60,
      0,
      0,
      1,
      now - 60,
      0,
      10,
      10,
      now,
      now,
    );

    const recoveryFiltered = listRecoveryArticles({
      feedId: 'feed-science',
      reason: 'all',
      q: 'NOT "do NOT merge"',
    });
    expect(recoveryFiltered.articles.map((a) => a.id)).toEqual([
      'recovery-do-merge',
    ]);
    expect(
      listRecoveryArticles({
        feedId: 'feed-science',
        reason: 'all',
        q: '-"do NOT merge"',
      }).articles.map((a) => a.id),
    ).toEqual(['recovery-do-merge']);
  });

  it('keeps article_search synchronized across INSERT OR REPLACE updates and articles table rebuilds', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { initializeDatabase } = await import('#lib/server/db/migrate.ts');
    const { listRecoveryArticles } =
      await import('#lib/server/article-state.ts');
    const { countSearchMatches, findSearchNeighbors, searchArticles } =
      await import('./search');
    const db = getDb();

    db.prepare('DELETE FROM schema_migrations WHERE version = 16').run();
    initializeDatabase();

    // 1. INSERT OR REPLACE on primary key (same id) removes stale terms and indexes updated terms
    db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, guid, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 0, 0, 80, 80, ?, ?)`,
    ).run(
      'article-quantum',
      'feed-science',
      'https://example.com/quantum',
      'Topological qubit breakthrough',
      'Ada Lovelace',
      'Replaced summary with topological braiding.',
      'Completely replaced body without old keyword.',
      '["research"]',
      now - 500,
      now - 500,
      now,
      now,
    );

    expect(
      searchArticles({ query: 'topological', sort: 'relevance' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-quantum']);
    expect(
      searchArticles({ query: '"error correction"', sort: 'relevance' })
        .articles,
    ).toHaveLength(0);

    // 2. INSERT OR REPLACE on unique (feed_id, url) with empty guid and a new id cleans up replaced old id
    db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, guid, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 0, 0, 85, 85, ?, ?)`,
    ).run(
      'article-quantum-v2',
      'feed-science',
      'https://example.com/quantum',
      'Majorana fermion verification',
      'Ada Lovelace',
      'Updated URL conflict replacement.',
      'Majorana zero mode measurements.',
      '["research"]',
      now - 400,
      now - 400,
      now,
      now,
    );

    expect(
      searchArticles({ query: 'topological', sort: 'relevance' }).articles,
    ).toHaveLength(0);
    expect(
      searchArticles({ query: 'Majorana', sort: 'relevance' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-quantum-v2']);
    expect(
      (
        db.prepare('SELECT COUNT(*) AS count FROM article_search').get() as {
          count: number;
        }
      ).count,
    ).toBe(4);
    expect(
      (
        db
          .prepare('SELECT COUNT(*) AS count FROM article_search_map')
          .get() as { count: number }
      ).count,
    ).toBe(4);

    // 3. Rebuild articles with shifted implicit rowids so articles.rowid != article_search.rowid
    const createArticlesSql = (
      db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'articles'",
        )
        .get() as { sql: string }
    ).sql;
    const articleTriggers = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'articles' AND sql IS NOT NULL",
      )
      .pluck()
      .all() as string[];
    const articleIndexes = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'articles' AND sql IS NOT NULL",
      )
      .pluck()
      .all() as string[];

    db.pragma('foreign_keys = OFF');
    db.pragma('legacy_alter_table = ON');
    try {
      db.transaction(() => {
        db.exec(
          createArticlesSql.replace(
            /^CREATE TABLE (?:"articles"|articles)/i,
            'CREATE TABLE articles_rebuilt',
          ),
        );
        db.exec(
          'INSERT INTO articles_rebuilt SELECT * FROM articles ORDER BY id DESC',
        );
        // Shift implicit rowids far past article_search_map.fts_rowid
        db.exec('UPDATE articles_rebuilt SET rowid = rowid + 5000');
        db.exec('DROP TABLE articles');
        db.exec('ALTER TABLE articles_rebuilt RENAME TO articles');
        for (const indexSql of articleIndexes) {
          db.exec(indexSql);
        }
        for (const triggerSql of articleTriggers) {
          db.exec(triggerSql);
        }
      })();
    } finally {
      db.pragma('legacy_alter_table = OFF');
      db.pragma('foreign_keys = ON');
    }

    const rowidMismatch = db
      .prepare(
        `SELECT a.rowid AS article_rowid, s.rowid AS search_rowid
         FROM articles a
         JOIN article_search s ON s.article_id = a.id
         WHERE a.id = 'article-quantum-v2'`,
      )
      .get() as { article_rowid: number; search_rowid: number };
    expect(rowidMismatch.article_rowid).toBeGreaterThan(5000);
    expect(rowidMismatch.article_rowid).not.toBe(rowidMismatch.search_rowid);

    // Positive FTS + highlights, standalone negation, counts, neighbors, and recovery all work with decoupled rowids
    const afterRebuild = searchArticles({
      query: 'Majorana',
      sort: 'relevance',
    });
    expect(afterRebuild.articles.map((a) => a.id)).toEqual([
      'article-quantum-v2',
    ]);
    expect(afterRebuild.articles[0]?.titleHighlight).toContain(
      '<mark>Majorana</mark>',
    );
    expect(
      searchArticles({ query: '-Majorana', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-climate']);
    expect(countSearchMatches('Majorana')).toEqual({
      unreadCount: 1,
      totalCount: 1,
    });
    expect(
      findSearchNeighbors('article-quantum-v2', {
        query: 'Majorana OR climate',
        sort: 'recent',
      }),
    ).toEqual({
      previous: null,
      next: 'article-climate',
    });
    expect(
      listRecoveryArticles({ reason: 'all', q: 'quantum' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-hidden', 'article-rejected']);

    // Subsequent UPDATE and DELETE triggers still clean up via article_search_map
    db.prepare('UPDATE articles SET title = ?, content = ? WHERE id = ?').run(
      'Bosonic code milestone',
      'Cat qubit coherence measurements.',
      'article-quantum-v2',
    );
    expect(
      searchArticles({ query: 'Bosonic', sort: 'relevance' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-quantum-v2']);
    expect(
      searchArticles({ query: 'Majorana', sort: 'relevance' }).articles,
    ).toHaveLength(0);

    db.prepare('DELETE FROM articles WHERE id = ?').run('article-quantum-v2');
    expect(
      searchArticles({ query: 'Bosonic', sort: 'relevance' }).articles,
    ).toHaveLength(0);
  });

  it('compiles title, intitle, author, content, and intext into FTS5 column filters with positive, OR, and negated forms', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { searchArticles, parseSearchQuery } = await import('./search');
    const db = getDb();

    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'article-field-scope',
      'feed-science',
      'https://sub.lab.example.org:8443/papers/100%25_raw?ref=https://example.com/decoy',
      'Compiler optimization notes',
      'Barbara Liskov',
      'Summary mentions distributed consensus.',
      'Body mentions quantum simulation only in content.',
      '["systems"]',
      now - 500,
      now - 500,
      0,
      0,
      0,
      0,
      82,
      82,
      now,
      now,
    );

    expect(parseSearchQuery('title:quantum').text).toBe('title : "quantum"');
    expect(parseSearchQuery('intitle:"computing breakthrough"').text).toBe(
      'title : "computing breakthrough"',
    );
    expect(parseSearchQuery('author:"Barbara Liskov"').text).toBe(
      'author : "Barbara Liskov"',
    );
    expect(parseSearchQuery('content:consensus').text).toBe(
      '{summary content} : "consensus"',
    );
    expect(parseSearchQuery('intext:"quantum simulation"').text).toBe(
      '{summary content} : "quantum simulation"',
    );

    expect(
      searchArticles({
        query: 'title:quantum',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(['article-quantum']);

    expect(
      searchArticles({
        query: 'content:consensus',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(['article-field-scope']);
    expect(
      searchArticles({
        query: 'intext:"quantum simulation"',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(['article-field-scope']);

    expect(
      searchArticles({
        query: 'author:Liskov OR author:Hopper',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['article-field-scope', 'article-climate']);

    expect(
      searchArticles({
        query: 'quantum -title:quantum',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(['article-field-scope']);

    expect(
      searchArticles({
        query: 'quantum NOT author:"Ada Lovelace"',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(['article-field-scope']);

    expect(
      searchArticles({
        query: '-author:"Ada Lovelace" -author:"Grace Hopper"',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['article-field-scope']);
  });

  it('compiles parameterized url, inurl, and domain predicates without hostname or wildcard false positives', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { searchArticles } = await import('./search');
    const db = getDb();

    const insertExtra = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Author', 'Summary', 'Content', '[]', ?, ?, 0, 0, 0, 0, 50, 50, ?, ?)`,
    );
    insertExtra.run(
      'dom-sub',
      'feed-science',
      'https://blog.news.example.com:8080/2026/100%_report',
      'Subdomain story',
      now - 100,
      now - 100,
      now,
      now,
    );
    insertExtra.run(
      'dom-false-prefix',
      'feed-science',
      'https://notexample.com/2026/100X_report',
      'Prefix trap story',
      now - 200,
      now - 200,
      now,
      now,
    );
    insertExtra.run(
      'dom-false-suffix',
      'feed-science',
      'https://example.com.evil.org/story',
      'Suffix trap story',
      now - 300,
      now - 300,
      now,
      now,
    );
    insertExtra.run(
      'dom-false-query',
      'feed-science',
      'https://elsewhere.org/post?next=https://example.com/quantum',
      'Query trap story',
      now - 400,
      now - 400,
      now,
      now,
    );

    const byDomain = searchArticles({
      query: 'domain:example.com',
      sort: 'recent',
    });
    expect(byDomain.articles.map((a) => a.id)).toEqual([
      'dom-sub',
      'article-quantum',
      'article-climate',
    ]);

    const excludeSubdomain = searchArticles({
      query: 'domain:example.com -domain:news.example.com',
      sort: 'recent',
    });
    expect(excludeSubdomain.articles.map((a) => a.id)).toEqual([
      'article-quantum',
      'article-climate',
    ]);

    const literalPercent = searchArticles({
      query: 'inurl:100%_report',
      sort: 'recent',
    });
    expect(literalPercent.articles.map((a) => a.id)).toEqual(['dom-sub']);

    const excludeUrl = searchArticles({
      query: 'domain:example.com NOT url:/climate',
      sort: 'recent',
    });
    expect(excludeUrl.articles.map((a) => a.id)).toEqual([
      'dom-sub',
      'article-quantum',
    ]);

    expect(() =>
      searchArticles({
        query: `url:"https://example.com/' OR 1=1 --" title:"quantum\\" ) OR ("`,
        sort: 'recent',
      }),
    ).not.toThrow();
  });

  it('supports relative date windows in parseDate and rejects malformed intervals', async () => {
    const { parseDate, parseSearchQuery, searchArticles, SearchQueryError } =
      await import('./search');
    const fixedNow = Date.UTC(2026, 5, 15, 12, 0, 0);

    expect(parseDate('24h', 'after', fixedNow)).toBe(fixedNow - 86_400_000);
    expect(parseDate('7d', 'after', fixedNow)).toBe(fixedNow - 7 * 86_400_000);
    expect(parseDate('30d', 'after', fixedNow)).toBe(
      fixedNow - 30 * 86_400_000,
    );
    expect(parseDate('P1D', 'after', fixedNow)).toBe(fixedNow - 86_400_000);
    expect(parseDate('P1W', 'after', fixedNow)).toBe(fixedNow - 7 * 86_400_000);
    expect(parseDate('P1M', 'after', fixedNow)).toBe(
      Date.UTC(2026, 4, 15, 12, 0, 0),
    );
    expect(parseDate('P1Y', 'after', fixedNow)).toBe(
      Date.UTC(2025, 5, 15, 12, 0, 0),
    );
    expect(parseDate('P1W/', 'date', fixedNow)).toBe(fixedNow - 7 * 86_400_000);

    const parsedInterval = parseSearchQuery('date:P1M/P1W', { now: fixedNow });
    expect(parsedInterval.filters.after).toBe(Date.UTC(2026, 4, 15, 12, 0, 0));
    expect(parsedInterval.filters.before).toBe(fixedNow - 7 * 86_400_000);

    const parsedDay = parseSearchQuery('date:2026-06-01', { now: fixedNow });
    expect(parsedDay.filters.after).toBe(Date.UTC(2026, 5, 1, 0, 0, 0));
    expect(parsedDay.filters.before).toBe(Date.UTC(2026, 5, 2, 0, 0, 0));

    for (const badQuery of [
      'before:not-a-date',
      'before:7',
      'after:0d',
      'after:P',
      'after:P1DT',
      'date:/',
      'date:2026-02-30',
      '-after:7d',
    ]) {
      expect(() => parseSearchQuery(badQuery, { now: fixedNow })).toThrow(
        SearchQueryError,
      );
    }

    expect(
      searchArticles({ query: 'after:24h', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-quantum', 'article-climate']);
    expect(
      searchArticles({ query: 'date:P1W/', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-quantum', 'article-climate']);
  });

  it('applies source, category, field, and domain exclusions consistently across searchArticles, countSearchMatches, and findSearchNeighbors', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { searchArticles, countSearchMatches, findSearchNeighbors } =
      await import('./search');
    const db = getDb();

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-tech',
      'https://tech.example.org/rss',
      'Tech Chronicle',
      'tech',
      1,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-paused',
      'https://paused.example.org/rss',
      'Paused Feed',
      'tech',
      0,
      now,
      now,
    );

    const insertArt = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'Summary', 'Content', '[]', ?, ?, 0, 0, 0, 0, 70, 70, ?, ?)`,
    );
    insertArt.run(
      'article-tech-1',
      'feed-tech',
      'https://tech.example.org/one',
      'Systems design deep dive',
      'Leslie Lamport',
      now - 500,
      now - 500,
      now,
      now,
    );
    insertArt.run(
      'article-paused-1',
      'feed-paused',
      'https://paused.example.org/one',
      'Paused systems post',
      'Leslie Lamport',
      now - 200,
      now - 200,
      now,
      now,
    );

    const q = '-feed:"Science Feed" after:7d';
    const hits = searchArticles({ query: q, sort: 'relevance' });
    expect(hits.sort).toBe('relevance');
    expect(hits.articles.map((a) => a.id)).toEqual(['article-tech-1']);

    const counts = countSearchMatches(q);
    expect(counts).toEqual({ totalCount: 1, unreadCount: 1 });

    const catExclQuery = 'NOT category:tech -domain:evil.org';
    expect(countSearchMatches(catExclQuery)).toEqual({
      totalCount: 2,
      unreadCount: 1,
    });

    const neighbors = findSearchNeighbors('article-quantum', {
      query: catExclQuery,
      sort: 'relevance',
    });
    expect(neighbors).toEqual({
      previous: null,
      next: 'article-climate',
    });
  });

  it('includes pure hide_on_open read stories in keyword and is:read searches and orders is:read by read_at DESC', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { applyArticleState } = await import('./article-state');
    const { findSearchNeighbors, searchArticles } = await import('./search');
    const db = getDb();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);

    const insertReadCandidate = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, content, published_at, fetched_at, read, saved, hidden, thumbs_down, created_at, updated_at)
       VALUES (?, 'feed-science', ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?)`,
    );

    insertReadCandidate.run(
      'opened-recent-read',
      'https://example.com/opened-recent',
      'Quantum retrospection opened recently',
      'Opened recently despite older publish date.',
      'Deep quantum retrospection notes.',
      now - 100_000,
      now - 100_000,
      now,
      now,
    );
    recordInteraction('opened-recent-read', 'open');
    db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
      now - 500,
      'opened-recent-read',
    );

    insertReadCandidate.run(
      'opened-middle-read',
      'https://example.com/opened-middle',
      'Quantum field journal opened earlier',
      'Opened earlier today.',
      'Quantum field notes.',
      now - 500,
      now - 500,
      now,
      now,
    );
    recordInteraction('opened-middle-read', 'open');
    db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
      now - 1_200,
      'opened-middle-read',
    );
    db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
      now - 2_000,
      'article-climate',
    );

    insertReadCandidate.run(
      'opened-manual-hidden',
      'https://example.com/opened-manual',
      'Quantum manual hide after open',
      'Manually hidden.',
      'Quantum manual hide body.',
      now - 800,
      now - 800,
      now,
      now,
    );
    recordInteraction('opened-manual-hidden', 'open');
    applyArticleState({
      articleIds: ['opened-manual-hidden'],
      action: 'hide',
    });

    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, content, published_at, fetched_at, read, read_at, saved, hidden, thumbs_down, created_at, updated_at)
       VALUES ('model-hidden-read', 'feed-science', 'https://example.com/model-read', 'Quantum model hide', 'Model summary', 'Quantum model body', ?, ?, 1, ?, 0, 1, 0, ?, ?)`,
    ).run(now - 300, now - 300, now - 300, now, now);
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-search-model-hide',
      'model-hidden-read',
      'hide',
      now - 300,
      '{"auto":true,"reason":"preference_model"}',
    );

    const keywordResults = searchArticles({
      query: 'quantum',
      sort: 'recent',
    });
    expect(keywordResults.articles.map((a) => a.id)).toEqual(
      expect.arrayContaining([
        'article-quantum',
        'opened-recent-read',
        'opened-middle-read',
      ]),
    );
    expect(keywordResults.articles.map((a) => a.id)).not.toEqual(
      expect.arrayContaining([
        'article-hidden',
        'article-rejected',
        'opened-manual-hidden',
        'model-hidden-read',
      ]),
    );

    const readPage1 = searchArticles({
      query: 'is:read',
      sort: 'recent',
      limit: 2,
    });
    expect(readPage1.total).toBe(3);
    expect(readPage1.articles.map((a) => a.id)).toEqual([
      'opened-recent-read',
      'opened-middle-read',
    ]);
    expect(readPage1.nextCursor).toBeTruthy();

    const readPage2 = searchArticles({
      query: 'is:read',
      sort: 'recent',
      limit: 2,
      cursor: readPage1.nextCursor!,
    });
    expect(readPage2.articles.map((a) => a.id)).toEqual(['article-climate']);

    const neighbors = findSearchNeighbors('opened-middle-read', {
      query: 'is:read',
      sort: 'recent',
    });
    expect(neighbors).toEqual({
      previous: 'opened-recent-read',
      next: 'article-climate',
    });
  });

  it('ranks high-score title and long-body matches above low-score feed_title and category matches and respects column weights', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { searchArticles } = await import('./search');
    const db = getDb();

    const insertFeed = db.prepare(
      'INSERT INTO feeds (id, url, title, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insertFeed.run(
      'feed-rust-weekly',
      'https://example.com/rust-weekly.xml',
      'Rust Weekly',
      'rust',
      now,
      now,
    );
    insertFeed.run(
      'feed-systems',
      'https://example.com/systems.xml',
      'Systems Engineering',
      'engineering',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (let idx = 0; idx < 10; idx += 1) {
      insertArticle.run(
        `filler-${idx}`,
        'feed-science',
        `https://example.com/filler-${idx}`,
        `Oceanography report ${idx}`,
        'Research Team',
        'Salinity and current measurements.',
        'Extended oceanography field notes and sensor calibration details.',
        '["earth"]',
        now - 10_000 - idx,
        now - 10_000 - idx,
        0,
        0,
        0,
        0,
        50,
        50,
        now,
        now,
      );
    }

    insertArticle.run(
      'article-sponsor-merch',
      'feed-rust-weekly',
      'https://example.com/sponsor-merch',
      'Weekly sponsor merch discount',
      'Promo Partner',
      'Save 20% on hoodies this weekend.',
      'Use our discount code at checkout for stickers and apparel.',
      '["rust"]',
      now - 100,
      now - 100,
      0,
      0,
      0,
      0,
      12,
      12,
      now,
      now,
    );
    insertArticle.run(
      'article-category-only',
      'feed-systems',
      'https://example.com/category-only',
      'Weekend link roundup',
      'Editor',
      'Assorted links from around the web.',
      'Short notes on terminal tools and editors.',
      '["rust"]',
      now - 200,
      now - 200,
      0,
      0,
      0,
      0,
      30,
      30,
      now,
      now,
    );
    insertArticle.run(
      'article-kernel-deep-dive',
      'feed-systems',
      'https://example.com/kernel-deep-dive',
      'Memory safety in modern kernel drivers',
      'Linus Torvalds',
      'Architectural review of DMA lifetimes and driver isolation.',
      `${'Detailed kernel subsystem architecture benchmark and invariant discussion. '.repeat(80)}Rust abstractions eliminate whole classes of driver lifecycle bugs.`,
      '["kernel"]',
      now - 500,
      now - 500,
      0,
      0,
      0,
      0,
      96,
      96,
      now,
      now,
    );
    insertArticle.run(
      'article-rust-title-feature',
      'feed-systems',
      'https://example.com/rust-title',
      'Rust async traits in production services',
      'Niko Matsakis',
      'Lessons from shipping async traits at scale.',
      'Compiler diagnostics, trait bounds, and latency numbers.',
      '["systems"]',
      now - 600,
      now - 600,
      0,
      0,
      0,
      0,
      90,
      90,
      now,
      now,
    );

    const result = searchArticles({ query: 'rust', sort: 'relevance' });
    const ids = result.articles.map((article) => article.id);
    expect(ids.slice(0, 2)).toEqual([
      'article-rust-title-feature',
      'article-kernel-deep-dive',
    ]);
    expect(ids.indexOf('article-kernel-deep-dive')).toBeLessThan(
      ids.indexOf('article-sponsor-merch'),
    );
    expect(ids.indexOf('article-kernel-deep-dive')).toBeLessThan(
      ids.indexOf('article-category-only'),
    );
  });

  it('anchors filter-only relevance cursors to snapshotAt, counts paused/hidden saved badges, and resolves relevance neighbors', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      countSearchMatches,
      findSearchNeighbors,
      resolveSearchSort,
      parseSearchQuery,
      searchArticles,
    } = await import('./search');
    const db = getDb();

    expect(resolveSearchSort(parseSearchQuery('is:unread'), 'relevance')).toBe(
      'relevance',
    );
    expect(resolveSearchSort(parseSearchQuery('is:saved'))).toBe('relevance');
    expect(
      resolveSearchSort(parseSearchQuery('category:science'), 'relevance'),
    ).toBe('relevance');

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)',
    ).run(
      'feed-paused-bookmarks',
      'https://example.com/paused-bookmarks.xml',
      'Paused Bookmarks',
      'science',
      now,
      now,
    );
    const insertBookmark = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, content, published_at, fetched_at,
         read, saved, hidden, rejected, thumbs_down, heuristic_score, combined_score,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Summary', 'Content', ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertBookmark.run(
      'saved-paused-unread',
      'feed-paused-bookmarks',
      'https://example.com/saved-paused',
      'Paused saved story',
      now - 23 * 3_600_000,
      now - 23 * 3_600_000,
      0,
      0,
      0,
      0,
      74,
      74,
      now,
      now,
    );
    insertBookmark.run(
      'saved-hidden-unread',
      'feed-science',
      'https://example.com/saved-hidden',
      'Hidden saved story',
      now - 2 * 86_400_000,
      now - 2 * 86_400_000,
      0,
      1,
      0,
      0,
      76,
      76,
      now,
      now,
    );
    insertBookmark.run(
      'saved-rejected-unread',
      'feed-science',
      'https://example.com/saved-rejected',
      'Rejected saved story',
      now - 500,
      now - 500,
      0,
      0,
      1,
      1,
      20,
      20,
      now,
      now,
    );

    expect(countSearchMatches('is:saved')).toEqual({
      totalCount: 4,
      unreadCount: 3,
    });

    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const page1 = searchArticles({
        query: 'is:saved',
        sort: 'relevance',
        limit: 2,
      });
      expect(page1.sort).toBe('relevance');
      expect(page1.articles.map((a) => a.id)).toEqual([
        'article-quantum',
        'saved-paused-unread',
      ]);
      expect(
        findSearchNeighbors('saved-paused-unread', {
          query: 'is:saved',
          sort: 'relevance',
        }),
      ).toEqual({
        previous: 'article-quantum',
        next: 'saved-hidden-unread',
      });

      dateNowSpy.mockReturnValue(now + 4 * 3_600_000);
      const page2 = searchArticles({
        query: 'is:saved',
        sort: 'relevance',
        limit: 5,
        cursor: page1.nextCursor!,
      });
      expect(page2.articles.map((a) => a.id)).toEqual([
        'saved-hidden-unread',
        'saved-rejected-unread',
      ]);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('verifies search parity across pre-v16 migrated rows, legacy read_at=NULL rows, unique v16/v17 migrations, scopes, and offline snapshots', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { initializeDatabase } = await import('#lib/server/db/migrate.ts');
    const { recordInteraction } = await import('./interactions');
    const {
      countSearchMatches,
      countSearchMatchesBatch,
      parseSearchQuery,
      searchArticles,
    } = await import('./search');
    const { searchCachedArticles } = await import('#lib/search-query.ts');
    const { GET: getOfflineSnapshot } =
      await import('../../routes/api/offline/articles/+server');
    const db = getDb();

    // 1. Simulate a pre-v16 database state with legacy rowid-keyed FTS triggers
    // and a legacy read row whose read_at is NULL, then upgrade via v16 & v17.
    db.exec(`
      DROP TRIGGER IF EXISTS articles_search_after_insert;
      DROP TRIGGER IF EXISTS articles_search_after_update;
      DROP TRIGGER IF EXISTS articles_search_after_delete;
      DROP TRIGGER IF EXISTS feeds_search_after_update;
      DROP INDEX IF EXISTS idx_articles_read_order;
      DROP INDEX IF EXISTS idx_articles_search_counts;
      DROP INDEX IF EXISTS idx_saved_searches_pinned_order;
      DROP TABLE IF EXISTS article_search_map;
      DELETE FROM article_search;
      INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
      SELECT a.rowid, a.id, COALESCE(a.title, ''), COALESCE(a.author, ''),
             strip_html(COALESCE(a.summary, '')), strip_html(COALESCE(a.content, '')),
             COALESCE(f.title, ''),
             TRIM(COALESCE(f.category, '') || ' ' || COALESCE(a.categories, ''))
      FROM articles a JOIN feeds f ON f.id = a.feed_id;
      DELETE FROM schema_migrations WHERE version IN (16, 17);
    `);

    db.prepare(
      `INSERT INTO articles
        (id, feed_id, guid, url, title, author, summary, content, categories,
         published_at, fetched_at, read, read_at, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, 'feed-science', ?, ?, ?, ?, ?, ?, '["quantum","legacy"]', ?, ?, 1, NULL, 0, 0, 0, 79, 79, ?, ?)`,
    ).run(
      'article-legacy-read-null-ts',
      'guid-legacy-read-null-ts',
      'https://legacy.example.com/archive/quantum-notes',
      'Legacy quantum archive before read_at column',
      ' Emmy Noether ',
      'Historical quantum symmetry notes.',
      'Pre-migration article body with legacy NULL read_at timestamp.',
      now - 9_000,
      now - 9_000,
      now - 900,
      now - 900,
    );

    initializeDatabase();
    // Verify second-startup initializeDatabase() idempotency
    initializeDatabase();

    const versions = db
      .prepare(
        'SELECT version, name FROM schema_migrations WHERE version IN (16, 17) ORDER BY version ASC',
      )
      .all();
    expect(versions).toEqual([
      { version: 16, name: 'decouple_fts_keys_and_triggers' },
      { version: 17, name: 'articles_read_order_and_search_indexes' },
    ]);

    // 2. Churn SQLite rowids via DELETE + INSERT OR REPLACE + UPDATE + VACUUM,
    // and record a pure hide_on_open read story.
    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);

    db.prepare(
      `INSERT INTO articles
        (id, feed_id, guid, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES ('article-ephemeral-gap', 'feed-science', 'guid-gap', 'https://example.com/gap',
               'Ephemeral row', 'Gap', 'Gap', 'Gap', '[]', ?, ?, 0, 0, 0, 0, 10, 10, ?, ?)`,
    ).run(now - 7_000, now - 7_000, now, now);
    db.prepare('DELETE FROM articles WHERE id = ?').run(
      'article-ephemeral-gap',
    );

    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, 'feed-science', ?, ?, ?, ?, ?, '["quantum","history"]', ?, ?, 0, 0, 0, 0, 88, 88, ?, ?)`,
    ).run(
      'article-opened-history',
      'https://lab.example.com/opened-quantum',
      'Quantum error mitigation in superconducting circuits',
      'John Preskill',
      'Opened story retained in history and search.',
      'Superconducting quantum mitigation protocol.',
      now - 5_000,
      now - 5_000,
      now,
      now,
    );
    recordInteraction('article-opened-history', 'open');
    db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
      now - 200,
      'article-opened-history',
    );
    db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
      now - 1_500,
      'article-climate',
    );

    // Replace pre-v16 row via INSERT OR REPLACE + VACUUM so articles.rowid != fts_rowid
    db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, guid, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES ('article-quantum', 'feed-science', 'guid-quantum', 'https://example.com/quantum',
               'Quantum breakthrough', 'Ada Lovelace',
               'Updated pre-v16 quantum processor summary after INSERT OR REPLACE.',
               'Quantum computing processors reached a new coherence milestone.',
               '["physics","quantum"]', ?, ?, 0, 1, 0, 0, 92, 92, ?, ?)`,
    ).run(now - 1_000, now - 1_000, now, now);
    db.exec('VACUUM');

    const rowidCheck = db
      .prepare(
        `SELECT a.rowid AS article_rowid, m.fts_rowid AS fts_rowid
         FROM articles a
         JOIN article_search_map m ON m.article_id = a.id
         WHERE a.id = 'article-quantum'`,
      )
      .get() as { article_rowid: number; fts_rowid: number };
    expect(rowidCheck.fts_rowid).not.toBe(rowidCheck.article_rowid);

    // Verify FTS5 highlight snippet still binds cleanly after rowid divergence
    const quantumRes = searchArticles({ query: 'quantum', sort: 'relevance' });
    const quantumHit = quantumRes.articles.find(
      (item) => item.id === 'article-quantum',
    );
    expect(quantumHit?.titleHighlight).toContain('<mark>Quantum</mark>');

    // 3. Fetch real offline snapshot payload from GET /api/offline/articles and deduplicate by id (matching IndexedDB store)
    const snapshotResponse = await getOfflineSnapshot({
      locals: { sessionId: 'verify-session' },
    } as never);
    expect(snapshotResponse.status).toBe(200);
    const snapshotJson = (await snapshotResponse.json()) as {
      articles: Array<Record<string, unknown>>;
      savedArticles: Array<Record<string, unknown>>;
      historyArticles: Array<Record<string, unknown>>;
    };

    const byId = new Map<string, Record<string, unknown>>();
    for (const group of [
      snapshotJson.articles,
      snapshotJson.savedArticles,
      snapshotJson.historyArticles,
    ]) {
      for (const item of group) {
        const existing = byId.get(String(item.id));
        byId.set(String(item.id), existing ? { ...existing, ...item } : item);
      }
    }
    const offlineCorpus = Array.from(byId.values()) as unknown as Parameters<
      typeof searchCachedArticles
    >[0];

    // 4. Verify exact result & ordering parity across old rows (including read_at=NULL), DSL scopes, read/history, negations, and sort modes
    const parityQueries: Array<{
      query: string;
      sort: 'relevance' | 'recent';
    }> = [
      { query: 'quantum', sort: 'recent' },
      { query: 'quantum', sort: 'relevance' },
      { query: 'title:breakthrough author:Lovelace', sort: 'relevance' },
      { query: 'content:mitigation domain:lab.example.com', sort: 'relevance' },
      { query: 'url:/climate category:environment is:read', sort: 'recent' },
      { query: 'is:read', sort: 'recent' },
      { query: '-is:unread', sort: 'recent' },
      { query: 'is:unread,saved', sort: 'relevance' },
      { query: 'feed:"Science Feed" -climate', sort: 'recent' },
      { query: 'NOT "warming acceleration" after:7d', sort: 'recent' },
    ];

    const parsedBatch = parityQueries.map(({ query }) =>
      parseSearchQuery(query),
    );
    const batchedWithTotals = countSearchMatchesBatch(parsedBatch, {
      includeTotal: true,
    });
    const batchedUnreadOnly = countSearchMatchesBatch(parsedBatch, {
      includeTotal: false,
    });

    for (let idx = 0; idx < parityQueries.length; idx += 1) {
      const { query, sort } = parityQueries[idx];
      const onlineIds = searchArticles({ query, sort }).articles.map(
        (a) => a.id,
      );
      const offlineIds = searchCachedArticles(offlineCorpus, {
        query,
        sort,
      }).articles.map((a) => a.id);
      expect({ query, sort, offlineIds }).toEqual({
        query,
        sort,
        offlineIds: onlineIds,
      });

      const singleCounts = countSearchMatches(query);
      expect(batchedWithTotals[idx]).toEqual(singleCounts);
      expect(batchedUnreadOnly[idx]).toEqual({
        unreadCount: singleCounts.unreadCount,
        totalCount: 0,
      });
    }

    // Legacy read_at = NULL row falls back to updated_at (now - 900) between opened-history (now - 200) and climate (now - 1500)
    expect(
      searchArticles({ query: 'is:read', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual([
      'article-opened-history',
      'article-legacy-read-null-ts',
      'article-climate',
    ]);
  });

  it('projects externalUrl and commentsUrl on search results', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { searchArticles } = await import('./search');
    const db = getDb();

    db.prepare(
      'UPDATE articles SET external_url = ?, comments_url = ? WHERE id = ?',
    ).run(
      'https://publisher.example/quantum-paper',
      'https://news.ycombinator.com/item?id=4242',
      'article-quantum',
    );

    const res = searchArticles({ query: 'quantum', sort: 'relevance' });
    const match = res.articles.find((item) => item.id === 'article-quantum');
    expect(match).toMatchObject({
      id: 'article-quantum',
      externalUrl: 'https://publisher.example/quantum-paper',
      commentsUrl: 'https://news.ycombinator.com/item?id=4242',
    });
  });
});
