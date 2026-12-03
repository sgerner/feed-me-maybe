import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
    expect(result.sort).toBe('recent');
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

    // 3. Filter-only, empty, and standalone negation queries fall back to recent sort without throwing on sort=relevance
    const filterOnly = searchArticles({
      query: 'is:unread',
      sort: 'relevance',
      limit: 2,
    });
    expect(filterOnly.sort).toBe('recent');
    expect(filterOnly.articles.map((a) => a.id)).toEqual([
      'article-title-markdown',
      'article-body-only',
    ]);
    expect(filterOnly.nextCursor).toBeTruthy();

    const filterOnlyNextPage = searchArticles({
      query: 'is:unread',
      sort: 'relevance',
      cursor: filterOnly.nextCursor!,
    });
    expect(filterOnlyNextPage.sort).toBe('recent');
    expect(filterOnlyNextPage.articles.map((a) => a.id)).toEqual([
      'article-quantum',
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
    expect(negationRelevance.sort).toBe('recent');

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
    const { searchArticles, parseSearchQuery, normalizeFtsSearchQuery } =
      await import('./search');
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

    // Standalone NOT with quoted phrase containing uppercase NOT inside quotes
    expect(normalizeFtsSearchQuery('NOT "do NOT merge"')).toEqual({
      ftsQuery: 'NOT "do NOT merge"',
      standaloneNegation: '"do NOT merge"',
      emptyMatch: false,
    });
    const quotedNegationResult = searchArticles({
      query: 'NOT "do NOT merge"',
      sort: 'recent',
    });
    expect(quotedNegationResult.articles.map((a) => a.id)).toEqual([
      'article-quantum',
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

    // Trigger delete removes row from article_search via rowid lookup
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

  it('reconciles body_origin in Migration 17 and article_search_map, legacy HTML, and escaped angle-bracket FTS5 rows idempotently in Migration 18', async () => {
    const { searchArticles } = await import('./search');
    const { listRecoveryArticles } =
      await import('#lib/server/article-state.ts');
    const { initializeDatabase } = await import('#lib/server/db/migrate.ts');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-tech',
      'https://example.com/tech.xml',
      'Systems Engineering',
      'rust',
      now,
      now,
    );

    // Insert affected visible article, affected hidden/saved article, legacy entity-wrapped Reddit/Atom HTML row, and unaffected raw HTML article
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
              (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
              (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
              (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'art-escaped-visible',
      'feed-tech',
      'g-vis',
      'https://example.com/vis',
      'Safe Inline Script Guide',
      'Overview of Vec&lt;String&gt; buffers.',
      '<p>First <code>&lt;script&gt;boot()&lt;/script&gt;</code> explains zerocopyserialization and <code>HashMap&lt;ArenaKey, SliceBuf&gt;</code> before <code>&lt;script&gt;done()&lt;/script&gt;</code>.</p>',
      1,
      1,
      0,
      now,
      now,
      now,
      'art-escaped-hidden',
      'feed-tech',
      'g-hid',
      'https://example.com/hid',
      'Hidden Numeric Entity Guide',
      'Summary with &#60;template&#62; tag.',
      '<p>Details about &#x3c;custom-element&#x3e; internals.</p>',
      0,
      1,
      1,
      now - 5,
      now - 5,
      now - 5,
      'art-legacy-wrapped',
      'feed-tech',
      'g-wrapped',
      'https://example.com/reddit-legacy',
      'Legacy Entity Wrapped Post',
      '&lt;!-- SC_OFF --&gt;&lt;div class="md"&gt;&lt;p&gt;Legacy wrapped summary with &lt;code&gt;Option&amp;lt;BoxBuf&amp;gt;&lt;/code&gt;.&lt;/p&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt;',
      '&lt;!-- SC_OFF --&gt;&lt;div class="md"&gt;&lt;script&gt;evil()&lt;/script&gt;&lt;p&gt;Legacy wrapped body with &lt;a href="/docs"&gt;docs&lt;/a&gt;, legacywrappedtoken, and &lt;code&gt;Option&amp;lt;BoxBuf&amp;gt;&lt;/code&gt;.&lt;/p&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt;',
      0,
      0,
      0,
      now - 10,
      now - 10,
      now - 10,
      'art-unaffected',
      'feed-tech',
      'g-plain',
      'https://example.com/plain',
      'Plain AT&T Networking Post',
      'AT&amp;T fiber latency notes.',
      '<p class="legacy-raw-class">AT&amp;T backbone legacyrawhtmltoken routing analysis.</p>',
      1,
      0,
      0,
      now - 20,
      now - 20,
      now - 20,
    );

    // Simulate pre-Migration-14 state: clear body_origin, drop new triggers, and seed stale rowid-coupled FTS rows
    db.prepare(
      "UPDATE articles SET body_origin = '' WHERE feed_id = 'feed-tech'",
    ).run();
    db.exec(`
      DROP TRIGGER IF EXISTS articles_search_after_insert;
      DROP TRIGGER IF EXISTS articles_search_after_update;
      DROP TRIGGER IF EXISTS articles_search_after_delete;
      DROP TRIGGER IF EXISTS feeds_search_after_update;
      DROP TABLE IF EXISTS article_search_map;
    `);

    const visRow = db
      .prepare('SELECT rowid FROM articles WHERE id = ?')
      .get('art-escaped-visible') as { rowid: number };
    const hidRow = db
      .prepare('SELECT rowid FROM articles WHERE id = ?')
      .get('art-escaped-hidden') as { rowid: number };
    const wrappedRow = db
      .prepare('SELECT rowid FROM articles WHERE id = ?')
      .get('art-legacy-wrapped') as { rowid: number };
    const plainRow = db
      .prepare('SELECT rowid FROM articles WHERE id = ?')
      .get('art-unaffected') as { rowid: number };

    db.prepare(
      'DELETE FROM article_search WHERE article_id IN (?, ?, ?, ?)',
    ).run(
      'art-escaped-visible',
      'art-escaped-hidden',
      'art-legacy-wrapped',
      'art-unaffected',
    );
    const insertStaleSearch = db.prepare(
      `INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
       VALUES (?, ?, ?, '', ?, ?, 'Systems Engineering', 'rust')`,
    );
    insertStaleSearch.run(
      visRow.rowid,
      'art-escaped-visible',
      'Safe Inline Script Guide',
      'Overview of Vec buffers.',
      'First .',
    );
    insertStaleSearch.run(
      hidRow.rowid,
      'art-escaped-hidden',
      'Hidden Numeric Entity Guide',
      'Summary with tag.',
      'Details about internals.',
    );
    insertStaleSearch.run(
      wrappedRow.rowid,
      'art-legacy-wrapped',
      'Legacy Entity Wrapped Post',
      '<div>',
      '<div>',
    );
    insertStaleSearch.run(
      plainRow.rowid,
      'art-unaffected',
      'Plain AT&T Networking Post',
      'AT&T fiber latency notes.',
      'AT&T backbone legacyrawhtmltoken routing analysis.',
    );

    expect(
      searchArticles({ query: 'zerocopyserialization', sort: 'relevance' })
        .total,
    ).toBe(0);
    expect(searchArticles({ query: 'SliceBuf', sort: 'relevance' }).total).toBe(
      0,
    );

    // Seed AI metadata and article_crawl jobs
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('ai-vis', 'art-escaped-visible', 'Truncated summary', 'ready', '', ?, ?),
              ('ai-wrapped', 'art-legacy-wrapped', 'Raw entity summary', 'ready', '', ?, ?),
              ('ai-plain', 'art-unaffected', 'Complete summary', 'ready', '', ?, ?)`,
    ).run(now, now, now, now, now, now);

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, created_at, completed_at)
       VALUES ('crawl-unchanged', 'article_crawl', 'completed', '{"articleId":"art-escaped-visible"}', '{"upgraded":false,"status":"unchanged"}', ?, ?),
              ('crawl-skipped', 'article_crawl', 'completed', '{"articleId":"art-unaffected"}', '{"upgraded":false,"status":"skipped","reason":"article_hidden"}', ?, ?),
              ('crawl-upgraded', 'article_crawl', 'completed', '{"articleId":"art-unaffected"}', '{"upgraded":true,"status":"upgraded"}', ?, ?),
              ('crawl-queued', 'article_crawl', 'queued', '{"articleId":"art-unaffected"}', '{}', ?, NULL)`,
    ).run(now, now, now, now, now, now, now);

    // Re-run Migrations 17 & 18 via initializeDatabase() and verify idempotency on second startup call
    db.prepare('DELETE FROM schema_migrations WHERE version IN (17, 18)').run();
    initializeDatabase();
    initializeDatabase();

    const expectedCount = (
      db
        .prepare(
          'SELECT COUNT(*) AS c FROM articles a JOIN feeds f ON f.id = a.feed_id',
        )
        .get() as { c: number }
    ).c;
    const searchCount = (
      db.prepare('SELECT COUNT(*) AS c FROM article_search').get() as {
        c: number;
      }
    ).c;
    const mapCount = (
      db.prepare('SELECT COUNT(*) AS c FROM article_search_map').get() as {
        c: number;
      }
    ).c;
    expect(searchCount).toBe(expectedCount);
    expect(mapCount).toBe(expectedCount);

    // Previously truncated terms now match with safely escaped <mark> snippets
    const proseHit = searchArticles({
      query: 'zerocopyserialization',
      sort: 'relevance',
    });
    expect(proseHit.total).toBe(1);
    expect(proseHit.articles[0].id).toBe('art-escaped-visible');
    expect(proseHit.articles[0].contentHighlight).toContain(
      '<mark>zerocopyserialization</mark>',
    );
    expect(proseHit.articles[0].contentHighlight).not.toContain('<script>');

    const genericHit = searchArticles({
      query: 'SliceBuf',
      sort: 'relevance',
    });
    expect(genericHit.total).toBe(1);
    expect(genericHit.articles[0].contentHighlight).toContain(
      'HashMap&lt;ArenaKey, <mark>SliceBuf</mark>&gt;',
    );

    // Legacy entity-wrapped HTML row was unwrapped into sanitized HTML (stripping <script>, resolving href) and indexed cleanly
    const unwrappedArticle = db
      .prepare(
        'SELECT summary, content, body_origin FROM articles WHERE id = ?',
      )
      .get('art-legacy-wrapped') as {
      summary: string;
      content: string;
      body_origin: string;
    };
    expect(unwrappedArticle.content).not.toContain('script');
    expect(unwrappedArticle.content).toContain(
      'href="https://example.com/docs"',
    );
    expect(unwrappedArticle.content).toContain(
      '<code>Option&lt;BoxBuf&gt;</code>',
    );
    expect(unwrappedArticle.body_origin).toBe('full');
    expect(
      searchArticles({
        query: 'legacywrappedtoken BoxBuf',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(['art-legacy-wrapped']);

    // Hidden article matches in both search (is:saved) and recovery queue via article_search.article_id
    const numericEntityHit = searchArticles({
      query: 'is:saved template',
      sort: 'relevance',
    });
    expect(numericEntityHit.articles.map((a) => a.id)).toEqual([
      'art-escaped-hidden',
    ]);
    expect(
      listRecoveryArticles({ q: 'custom-element' }).articles.map((a) => a.id),
    ).toEqual(['art-escaped-hidden']);

    // Existing legacy raw HTML matches survive without matching stripped tag/attribute names
    expect(
      searchArticles({
        query: 'legacyrawhtmltoken',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(['art-unaffected']);
    expect(
      searchArticles({ query: 'legacy-raw-class', sort: 'relevance' }).total,
    ).toBe(0);

    // Reader state flags and backfilled body_origin provenance match expectations
    expect(
      db
        .prepare(
          'SELECT id, read, saved, hidden, body_origin FROM articles WHERE id IN (?, ?, ?, ?) ORDER BY id',
        )
        .all(
          'art-escaped-visible',
          'art-escaped-hidden',
          'art-legacy-wrapped',
          'art-unaffected',
        ),
    ).toEqual([
      {
        id: 'art-escaped-hidden',
        read: 0,
        saved: 1,
        hidden: 1,
        body_origin: 'full',
      },
      {
        id: 'art-escaped-visible',
        read: 1,
        saved: 1,
        hidden: 0,
        body_origin: 'full',
      },
      {
        id: 'art-legacy-wrapped',
        read: 0,
        saved: 0,
        hidden: 0,
        body_origin: 'full',
      },
      {
        id: 'art-unaffected',
        read: 1,
        saved: 0,
        hidden: 0,
        body_origin: 'crawled',
      },
    ]);

    // Visible affected articles queued for ranking refresh; hidden/unaffected not queued
    expect(
      db
        .prepare(
          'SELECT article_id, heuristic_revision FROM ranking_refresh_queue ORDER BY article_id',
        )
        .all(),
    ).toEqual([
      { article_id: 'art-escaped-visible', heuristic_revision: null },
      { article_id: 'art-legacy-wrapped', heuristic_revision: null },
    ]);

    // Affected AI metadata reset to pending; unaffected stays ready
    expect(
      db
        .prepare(
          'SELECT article_id, analysis_status, processed_at FROM article_ai_metadata ORDER BY article_id',
        )
        .all(),
    ).toEqual([
      {
        article_id: 'art-escaped-visible',
        analysis_status: 'pending',
        processed_at: null,
      },
      {
        article_id: 'art-legacy-wrapped',
        analysis_status: 'pending',
        processed_at: null,
      },
      {
        article_id: 'art-unaffected',
        analysis_status: 'ready',
        processed_at: now,
      },
    ]);

    // Skipped and unchanged crawl jobs cleared; upgraded and queued crawl jobs preserved
    expect(
      db
        .prepare("SELECT id FROM jobs WHERE type = 'article_crawl' ORDER BY id")
        .pluck()
        .all(),
    ).toEqual(['crawl-queued', 'crawl-upgraded']);
  });

  it('keeps FTS5 matches intact across INSERT OR REPLACE conflict replacements and articles rowid shifts', async () => {
    const { searchArticles } = await import('./search');
    const db = testDb.db;
    const now = Date.now();

    // 1. Delete an earlier row so SQLite articles.rowid diverges from article_search_map.fts_rowid,
    //    then run VACUUM (which compacts articles rowids while leaving FTS5 / AUTOINCREMENT map rowids untouched).
    db.prepare('DELETE FROM articles WHERE id = ?').run('article-body-only');
    db.exec('VACUUM');

    // Existing matches from before VACUUM still survive across both relevance and recent sorts + exclusions
    expect(
      searchArticles({ query: 'quantum', sort: 'relevance' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-quantum']);
    expect(
      searchArticles({ query: '-quantum', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-climate']);

    // 2. INSERT OR REPLACE INTO articles (conflict replacement changes articles.rowid while keeping id)
    db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, guid, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 0, 0, 90, 90, ?, ?)`,
    ).run(
      'article-quantum',
      'feed-science',
      'guid-quantum',
      'https://example.com/quantum-replaced',
      'Replaced Quantum Topology',
      'Ada Lovelace',
      'Summary after conflict replacement.',
      '<p>Body with replacedconflictmarker and <code>Qubit&lt;Logical&gt;</code>.</p>',
      '["physics"]',
      now,
      now,
      now,
      now,
    );

    expect(
      searchArticles({
        query: 'replacedconflictmarker Logical',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(['article-quantum']);
    // Old summary token from before INSERT OR REPLACE must not linger as an orphan FTS row
    expect(
      searchArticles({ query: '"quantum computing"', sort: 'relevance' }).total,
    ).toBe(0);
  });
});
