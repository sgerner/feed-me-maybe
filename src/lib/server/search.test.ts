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

    // Trigger delete removes row from article_search via article_search_map
    db.prepare('DELETE FROM articles WHERE id = ?').run('article-climate');
    expect(
      searchArticles({ query: 'climate', sort: 'relevance' }).articles,
    ).toHaveLength(0);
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

  it('preserves FTS5 integrity across INSERT OR REPLACE, VACUUM, and articles table rebuilds with shifted rowids (#189)', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { initializeDatabase } = await import('#lib/server/db/migrate.ts');
    const { searchArticles } = await import('./search');
    const db = getDb();

    expect(db.pragma('recursive_triggers', { simple: true })).toBe(1);

    // 1. Same-ID INSERT OR REPLACE updates FTS cleanly without duplicate rows
    db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, guid, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES ('article-quantum', 'feed-science', 'guid-q1', 'https://example.com/quantum',
               'Replaced topological qubits headline', 'Ada Lovelace',
               'Updated summary on topological qubits.', 'Fresh content.',
               '["physics"]', ?, ?, 0, 1, 0, 0, 88, 88, ?, ?)`,
    ).run(now - 500, now - 500, now, now);

    expect(
      searchArticles({ query: 'breakthrough', sort: 'relevance' }).articles,
    ).toHaveLength(0);
    expect(
      searchArticles({ query: 'topological', sort: 'relevance' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-quantum']);

    // 2. Conflict on idx_articles_feed_url_noguid (feed_id, url) with a NEW article id evicts displaced FTS entry
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, guid, url, title, summary, content, published_at, fetched_at,
         read, saved, hidden, thumbs_down, heuristic_score, combined_score, created_at, updated_at)
       VALUES ('noguid-old', 'feed-science', '', 'https://example.com/noguid-story',
               'Ephemeral supernova bulletin', 'Old noguid summary', 'Old noguid body',
               ?, ?, 0, 0, 0, 0, 60, 60, ?, ?)`,
    ).run(now - 400, now - 400, now, now);
    expect(
      searchArticles({ query: 'supernova', sort: 'relevance' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['noguid-old']);

    db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, guid, url, title, summary, content, published_at, fetched_at,
         read, saved, hidden, thumbs_down, heuristic_score, combined_score, created_at, updated_at)
       VALUES ('noguid-new', 'feed-science', '', 'https://example.com/noguid-story',
               'Confirmed magnetar flare report', 'New noguid summary', 'New noguid body',
               ?, ?, 0, 0, 0, 0, 72, 72, ?, ?)`,
    ).run(now - 300, now - 300, now, now);

    expect(
      searchArticles({ query: 'supernova', sort: 'relevance' }).articles,
    ).toHaveLength(0);
    expect(
      searchArticles({ query: 'magnetar', sort: 'relevance' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['noguid-new']);

    // 3. Delete middle row + VACUUM + full SQLite table rebuild with shifted implicit rowids
    db.prepare('DELETE FROM articles WHERE id = ?').run('article-hidden');
    db.exec('VACUUM');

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

    // Re-running initializeDatabase stays idempotent at v16 + v17
    initializeDatabase();

    expect(
      searchArticles({ query: 'topological', sort: 'relevance' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-quantum']);
    expect(
      searchArticles({ query: 'magnetar', sort: 'relevance' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['noguid-new']);

    // Feed title update and article delete still target exact decoupled FTS rows after rowid shift
    db.prepare('UPDATE feeds SET title = ? WHERE id = ?').run(
      'Astrophysics Journal',
      'feed-science',
    );
    expect(
      searchArticles({
        query: 'Astrophysics',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(expect.arrayContaining(['article-quantum', 'noguid-new']));

    db.prepare('DELETE FROM articles WHERE id = ?').run('noguid-new');
    expect(
      searchArticles({ query: 'magnetar', sort: 'relevance' }).articles,
    ).toHaveLength(0);
    const ftsCount = (
      db.prepare('SELECT COUNT(*) AS count FROM article_search').get() as {
        count: number;
      }
    ).count;
    const mapCount = (
      db.prepare('SELECT COUNT(*) AS count FROM article_search_map').get() as {
        count: number;
      }
    ).count;
    const artCount = (
      db.prepare('SELECT COUNT(*) AS count FROM articles').get() as {
        count: number;
      }
    ).count;
    expect(ftsCount).toBe(artCount);
    expect(mapCount).toBe(artCount);
  });

  it('ranks weighted BM25 + effectiveScoreExpression, anchors snapshotAt cursors, and verifies old rows, scopes, and offline snapshots (#163, #193, #199, #211)', async () => {
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { searchCachedArticles } = await import('#lib/search-query.ts');
    const { countSearchMatches, findSearchNeighbors, searchArticles } =
      await import('./search');
    const db = getDb();

    // 1. Old legacy row with read = 1 and read_at = NULL (plus non-quantum background rows so 'quantum' has <50% corpus df and positive BM25 IDF)
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, read_at, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES ('legacy-read-null', 'feed-science', 'https://example.com/legacy-read',
               'Legacy quantum archive entry', 'Richard Feynman',
               'Migrated read item without read_at timestamp.',
               'Quantum electrodynamics lecture notes.',
               '["physics"]', ?, ?, 1, NULL, 0, 0, 0, 5, 5, ?, ?),
              ('bg-ocean-1', 'feed-world', 'https://ocean.example.org/ocean-1',
               'Pacific currents report', 'Sylvia Earle',
               'Deep ocean temperature survey.',
               'Salinity and thermohaline observations.',
               '["earth"]', ?, ?, 0, NULL, 0, 0, 0, 30, 30, ?, ?),
              ('bg-forestry-2', 'feed-world', 'https://forestry.example.org/forestry-2',
               'Boreal canopy resilience', 'Suzanne Simard',
               'Mycorrhizal networks in northern forests.',
               'Field measurements from timber plots.',
               '["ecology"]', ?, ?, 0, NULL, 0, 0, 0, 28, 28, ?, ?),
              ('bg-geology-3', 'feed-world', 'https://geo.example.org/geology-3',
               'Basalt stratigraphy notes', 'Marie Tharp',
               'Mid-ocean ridge bathymetry mapping.',
               'Tectonic plate spreading rates.',
               '["geology"]', ?, ?, 0, NULL, 0, 0, 0, 26, 26, ?, ?),
              ('bg-botany-4', 'feed-world', 'https://botany.example.org/botany-4',
               'Alpine flora phenology', 'Alexander von Humboldt',
               'Elevation gradients in mountain meadows.',
               'Flowering dates across microclimates.',
               '["botany"]', ?, ?, 0, NULL, 0, 0, 0, 24, 24, ?, ?),
              ('bg-hydrology-5', 'feed-world', 'https://hydro.example.org/hydrology-5',
               'Snowpack watershed runoff', 'Luna Leopold',
               'Fluvial geomorphology in spring melt.',
               'Streamflow gauges and sediment transport.',
               '["hydrology"]', ?, ?, 0, NULL, 0, 0, 0, 22, 22, ?, ?),
              ('bg-astronomy-6', 'feed-world', 'https://astro.example.org/astronomy-6',
               'Cepheid variable photometry', 'Henrietta Swan Leavitt',
               'Period-luminosity calibration in nebulae.',
               'Photographic plate magnitude catalogs.',
               '["astronomy"]', ?, ?, 0, NULL, 0, 0, 0, 20, 20, ?, ?),
              ('bg-glaciology-7', 'feed-world', 'https://ice.example.org/glaciology-7',
               'Antarctic ice core isotopes', 'Claude Lorius',
               'Paleoclimate bubbles in polar firn.',
               'Deuterium profiles across glacial cycles.',
               '["glaciology"]', ?, ?, 0, NULL, 0, 0, 0, 18, 18, ?, ?)`,
    ).run(
      now - 30 * 86_400_000,
      now - 5_000,
      now - 5_000,
      now - 1_500,
      now - 4 * 86_400_000,
      now - 4_000,
      now - 4_000,
      now - 4_000,
      now - 5 * 86_400_000,
      now - 4_500,
      now - 4_500,
      now - 4_500,
      now - 6 * 86_400_000,
      now - 4_600,
      now - 4_600,
      now - 4_600,
      now - 7 * 86_400_000,
      now - 4_700,
      now - 4_700,
      now - 4_700,
      now - 9 * 86_400_000,
      now - 4_800,
      now - 4_800,
      now - 4_800,
      now - 10 * 86_400_000,
      now - 4_900,
      now - 4_900,
      now - 4_900,
      now - 11 * 86_400_000,
      now - 4_950,
      now - 4_950,
      now - 4_950,
    );

    // 2. Read item auto-hidden via hide_on_open vs read item hidden manually
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES ('auto-hidden-open', 'feed-science', 'https://sensing.example.com/auto-open',
               'Quantum sensing in navigation', 'Jun Ye',
               'Opened in reader with hide_on_open.',
               'Optical lattice clock and quantum sensing.',
               '["physics"]', ?, ?, 0, 0, 0, 0, 55, 55, ?, ?),
              ('manual-hidden-read', 'feed-science', 'https://example.com/manual-hide',
               'Quantum hype newsletter', 'Anon',
               'Explicitly hidden after reading.',
               'Quantum marketing copy.',
               '["physics"]', ?, ?, 1, 0, 0, 0, 35, 35, ?, ?)`,
    ).run(
      now - 2 * 86_400_000,
      now - 10_000,
      now - 10_000,
      now - 10_000,
      now - 8 * 86_400_000,
      now - 8_000,
      now - 8_000,
      now - 8_000,
    );

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);
    const openClockSpy = vi.spyOn(Date, 'now').mockReturnValue(now - 500);
    try {
      recordInteraction('auto-hidden-open', 'open');
    } finally {
      openClockSpy.mockRestore();
    }
    // Restore deterministic fixture quality scores after recordInteraction's feed sibling refresh
    db.prepare(
      `UPDATE articles
       SET heuristic_score = CASE id
             WHEN 'article-quantum' THEN 80
             WHEN 'auto-hidden-open' THEN 55
             WHEN 'legacy-read-null' THEN 5
             ELSE heuristic_score
           END,
           combined_score = CASE id
             WHEN 'article-quantum' THEN 80
             WHEN 'auto-hidden-open' THEN 55
             WHEN 'legacy-read-null' THEN 5
             ELSE combined_score
           END
       WHERE id IN ('article-quantum', 'auto-hidden-open', 'legacy-read-null')`,
    ).run();
    applyArticleState({
      articleIds: ['manual-hidden-read'],
      action: 'hide',
      queuedAt: now - 200,
      idempotencyKey: 'manual-hide-1',
    });

    // Verify is:read recent orders by COALESCE(read_at, updated_at, fetched_at) DESC:
    // auto-hidden-open (read_at = now - 500) -> legacy-read-null (updated_at = now - 1500) -> article-climate (updated_at = now, wait: article-climate has read=1, read_at=NULL, updated_at=now!)
    const readRecent = searchArticles({ query: 'is:read', sort: 'recent' });
    expect(readRecent.articles.map((a) => a.id)).toEqual([
      'article-climate',
      'auto-hidden-open',
      'legacy-read-null',
    ]);
    expect(readRecent.articles.map((a) => a.id)).not.toContain(
      'manual-hidden-read',
    );
    expect(
      readRecent.articles.find((a) => a.id === 'auto-hidden-open')?.hideOnOpen,
    ).toBe(1);

    // Scoped DSL query works identically online and offline against an exported snapshot
    const scopedQuery = 'title:quantum author:Ye OR author:Feynman is:read';
    const onlineScoped = searchArticles({
      query: scopedQuery,
      sort: 'relevance',
    });
    expect(onlineScoped.articles.map((a) => a.id)).toEqual([
      'auto-hidden-open',
      'legacy-read-null',
    ]);

    // Build offline snapshot mirroring /api/offline/articles projection
    const allDbRows = db
      .prepare(
        `SELECT a.*, f.title AS feed_title, f.url AS feed_url,
                f.site_url AS feed_site_url, f.category AS feed_category,
                f.enabled AS feed_enabled
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id`,
      )
      .all() as Array<Record<string, unknown>>;
    const offlineSnapshot = allDbRows.map((row) => ({
      id: String(row.id),
      feed_id: String(row.feed_id),
      feed_title: String(row.feed_title || ''),
      feed_url: String(row.feed_url || ''),
      feed_site_url: String(row.feed_site_url || ''),
      feed_category: String(row.feed_category || ''),
      feed_enabled: Boolean(row.feed_enabled),
      url: String(row.url),
      title: String(row.title || ''),
      author: (row.author as string | null) ?? null,
      summary: (row.summary as string | null) ?? null,
      content: (row.content as string | null) ?? null,
      categories: (row.categories as string | null) ?? null,
      published_at: (row.published_at as number | null) ?? null,
      fetched_at: Number(row.fetched_at),
      updated_at: Number(row.updated_at),
      read: Boolean(row.read),
      read_at: (row.read_at as number | null) ?? null,
      saved: Boolean(row.saved),
      hidden: Boolean(row.hidden),
      hide_on_open: row.id === 'auto-hidden-open',
      rejected: Boolean(row.rejected || row.thumbs_down),
      thumbs_down: Boolean(row.thumbs_down),
      heuristic_score: (row.heuristic_score as number | null) ?? null,
      combined_score: (row.combined_score as number | null) ?? null,
    }));

    for (const check of [
      { query: 'quantum', sort: 'relevance' as const },
      { query: 'is:unread', sort: 'relevance' as const },
      { query: 'is:read', sort: 'recent' as const },
      { query: 'is:saved', sort: 'relevance' as const },
      { query: 'is:hidden', sort: 'recent' as const },
      { query: 'is:rejected', sort: 'recent' as const },
      { query: 'domain:sensing.example.com is:read', sort: 'recent' as const },
      { query: 'quantum -domain:example.org', sort: 'relevance' as const },
      { query: scopedQuery, sort: 'relevance' as const },
    ]) {
      const serverIds = searchArticles({
        query: check.query,
        sort: check.sort,
      }).articles.map((a) => a.id);
      const offlineIds = searchCachedArticles(offlineSnapshot, {
        query: check.query,
        sort: check.sort,
        now,
      }).articles.map((a) => a.id);
      expect(offlineIds).toEqual(serverIds);
    }

    // Verify snapshotAt-anchored cursor pagination across wall-clock boundary and relevance neighbors
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const page1 = searchArticles({
        query: 'quantum',
        sort: 'relevance',
        limit: 2,
      });
      expect(page1.articles).toHaveLength(2);
      expect(page1.nextCursor).toBeTruthy();

      expect(
        findSearchNeighbors(page1.articles[1]!.id, {
          query: 'quantum',
          sort: 'relevance',
        }).previous,
      ).toBe(page1.articles[0]!.id);

      dateNowSpy.mockReturnValue(now + 6 * 3_600_000);
      const page2 = searchArticles({
        query: 'quantum',
        sort: 'relevance',
        limit: 5,
        cursor: page1.nextCursor!,
      });
      expect([...page1.articles, ...page2.articles].map((a) => a.id)).toEqual([
        'article-quantum',
        'auto-hidden-open',
        'legacy-read-null',
      ]);
    } finally {
      dateNowSpy.mockRestore();
    }

    expect(countSearchMatches('quantum')).toEqual({
      totalCount: 3,
      unreadCount: 1,
    });
  });
});
