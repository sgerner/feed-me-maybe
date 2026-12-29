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
    const { setQueryCategoryFilter, setQueryStateFilter } =
      await import('#lib/search-query.ts');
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

    const query = setQueryStateFilter(
      setQueryCategoryFilter('', 'Deep "Tech" Briefs'),
      'unread',
    );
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

    // 2. Title-only match keeps summaryHighlight and contentHighlight null for Markdown fallback + strips HTML tags from titleHighlight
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
      '<mark>Photonic</mark> architecture',
    );
    expect(titleOnly.articles[0]?.summaryHighlight).toBeNull();
    expect(titleOnly.articles[0]?.contentHighlight).toBeNull();
    expect(formatContent(titleOnly.articles[0]?.summary)).toContain(
      '<strong>Bold</strong>',
    );

    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 82, 82, ?, ?)`,
    ).run(
      'article-title-markup-entities',
      'feed-science',
      'https://example.com/title-attrs',
      '<span class="decoytitleattr" data-hero="titleattrprobe">Cryogenic &amp; &lt;Qubit&gt; Array</span>',
      'Lise Meitner',
      'Plain summary without query words.',
      'Plain body without query words.',
      '["hardware"]',
      now - 260,
      now - 260,
      now,
      now,
    );
    expect(
      searchArticles({ query: 'decoytitleattr', sort: 'relevance' }).articles,
    ).toHaveLength(0);
    expect(
      searchArticles({ query: 'title:titleattrprobe', sort: 'relevance' })
        .articles,
    ).toHaveLength(0);
    const cleanTitleMatch = searchArticles({
      query: 'title:Cryogenic Qubit',
      sort: 'relevance',
    });
    expect(cleanTitleMatch.articles.map((a) => a.id)).toEqual([
      'article-title-markup-entities',
    ]);
    expect(cleanTitleMatch.articles[0]?.titleHighlight).toBe(
      '<mark>Cryogenic</mark> &amp; &lt;<mark>Qubit</mark>&gt; Array',
    );
    expect(cleanTitleMatch.articles[0]?.titleHighlight).not.toMatch(
      /&lt;span|decoytitleattr|titleattrprobe/i,
    );
    db.prepare('DELETE FROM articles WHERE id = ?').run(
      'article-title-markup-entities',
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

    // 4. Escaped generics, JSX, and comparisons remain searchable via tag-first strip_html
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'article-escaped-code',
      'feed-science',
      'https://example.com/escaped-code',
      'Systems programming notes',
      'Ada Lovelace',
      'Compare Vec&lt;UniqueSummaryType&gt; &amp; slices.',
      '<pre><code>const view = &lt;CustomJsxWidget prop={items} /&gt;;</code></pre>',
      '["systems"]',
      now - 450,
      now - 450,
      0,
      0,
      0,
      0,
      80,
      80,
      now,
      now,
    );

    const summaryCodeHit = searchArticles({
      query: 'UniqueSummaryType',
      sort: 'relevance',
    });
    expect(summaryCodeHit.articles.map((a) => a.id)).toEqual([
      'article-escaped-code',
    ]);
    expect(summaryCodeHit.articles[0]?.summaryHighlight).toContain(
      'Vec&lt;<mark>UniqueSummaryType</mark>&gt;',
    );

    const jsxCodeHit = searchArticles({
      query: 'CustomJsxWidget',
      sort: 'relevance',
    });
    expect(jsxCodeHit.articles.map((a) => a.id)).toEqual([
      'article-escaped-code',
    ]);
    expect(jsxCodeHit.articles[0]?.contentHighlight).toContain(
      '&lt;<mark>CustomJsxWidget</mark>',
    );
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

    // Repeated is: tokens enforce last-recognized-state-wins
    const savedWins = searchArticles({
      query: 'is:unread is:saved',
      sort: 'recent',
    });
    expect(savedWins.articles.map((a) => a.id)).toEqual(['article-quantum']);

    const readWins = searchArticles({
      query: 'is:unread is:read',
      sort: 'recent',
    });
    expect(readWins.articles.map((a) => a.id)).toEqual(['article-climate']);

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

    // title: matches only title column (excludes article-field-scope where quantum is body-only)
    expect(
      searchArticles({
        query: 'title:quantum',
        sort: 'relevance',
      }).articles.map((a) => a.id),
    ).toEqual(['article-quantum']);

    // content: / intext: matches summary or content columns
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

    // author: positive, OR, -author:, and NOT author:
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

    // LIKE % and _ wildcards in url:/inurl: are escaped literally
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

    // Hostile quotes / SQL characters remain parameterized and safe
    expect(() =>
      searchArticles({
        query: `url:"https://example.com/' OR 1=1 --" title:"quantum\\" ) OR ("`,
        sort: 'recent',
      }),
    ).not.toThrow();
  });

  it('supports relative date windows in parseDate and rejects malformed intervals', async () => {
    const { parseDate } = await import('#lib/search-query.ts');
    const { parseSearchQuery, searchArticles, SearchQueryError } =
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

    // Live execution against seeded articles (published within last few seconds)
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

  it('applies source, category, field, and domain exclusions consistently across searchArticles, countSearchMatchesBatch, and findSearchNeighbors', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      countSearchMatchesBatch,
      findSearchNeighbors,
      parseSearchQuery,
      searchArticles,
    } = await import('./search');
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

    // Negated -feed: excludes Science Feed while still keeping paused feeds excluded
    const q = '-feed:"Science Feed" after:7d';
    const hits = searchArticles({ query: q, sort: 'relevance' });
    expect(hits.sort).toBe('relevance');
    expect(hits.articles.map((a) => a.id)).toEqual(['article-tech-1']);

    const [counts] = countSearchMatchesBatch([parseSearchQuery(q)], {
      includeTotal: true,
    });
    expect(counts).toEqual({ totalCount: 1, unreadCount: 1 });

    // Negated -category:tech leaves Science Feed articles (1 unread: article-quantum score 80, 1 read: article-climate score 70)
    const catExclQuery = 'NOT category:tech -domain:evil.org';
    expect(
      countSearchMatchesBatch([parseSearchQuery(catExclQuery)], {
        includeTotal: true,
      })[0],
    ).toEqual({
      totalCount: 2,
      unreadCount: 1,
    });

    // findSearchNeighbors preserves personalized relevance ordering on filter/negation queries
    const neighbors = findSearchNeighbors('article-quantum', {
      query: catExclQuery,
      sort: 'relevance',
    });
    expect(neighbors).toEqual({
      previous: null,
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
      countSearchMatchesBatch,
      findSearchNeighbors,
      resolveSearchSort,
      parseSearchQuery,
      searchArticles,
    } = await import('./search');
    const db = getDb();

    expect(resolveSearchSort(parseSearchQuery('is:unread'), 'relevance')).toBe(
      'relevance',
    );
    expect(resolveSearchSort(parseSearchQuery('is:saved'))).toBe('recent');
    expect(resolveSearchSort(parseSearchQuery('is:saved'), 'relevance')).toBe(
      'relevance',
    );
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

    expect(
      countSearchMatchesBatch([parseSearchQuery('is:saved')], {
        includeTotal: true,
      })[0],
    ).toEqual({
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

  it('maintains parity across online search, offline snapshots, saved-search counts, and pinned badges for repeated filters and unsupported tokens', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { GET: getOfflineSnapshot } =
      await import('../../routes/api/offline/articles/+server');
    const {
      createSavedSearch,
      listPinnedSavedSearches,
      listSavedSearches,
      SavedSearchError,
    } = await import('./saved-searches');
    const {
      countSearchMatchesBatch,
      parseSearchQuery,
      searchArticles,
      SearchQueryError,
    } = await import('./search');
    const {
      buildPinnedSearchHref,
      findActiveSavedSearchId,
      isReadOnlySearchQuery,
      searchCachedArticles,
    } = await import('#lib/search-query.ts');
    const db = getDb();

    db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('hide_on_open', 'true', now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)',
    ).run(
      'feed-paused',
      'https://example.com/paused.xml',
      'Paused Archive',
      'archive',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, read_at, saved, hidden, thumbs_down, rejected,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
              (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
              (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
              (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?),
              (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'article-hide-on-open',
      'feed-science',
      'https://example.com/quantum-hoo',
      'Quantum history note',
      'Niels Bohr',
      'Opened story hidden via hide_on_open.',
      'Quantum history body.',
      '["history"]',
      now - 5_000,
      now - 5_000,
      0,
      null,
      0,
      0,
      0,
      0,
      72,
      72,
      now,
      now,
      'article-paused-saved',
      'feed-paused',
      'https://example.com/quantum-paused',
      'Quantum bookmark from paused feed',
      'Max Planck',
      'Saved bookmark from paused feed.',
      'Quantum saved body.',
      '["bookmarks"]',
      now - 6_000,
      now - 6_000,
      0,
      null,
      1,
      0,
      0,
      0,
      75,
      75,
      now,
      now,
      'article-read-saved',
      'feed-science',
      'https://sub.example.org/quantum-read-saved',
      'Quantum read bookmark',
      'Paul Dirac',
      'Already read and saved quantum note.',
      'Quantum read saved body with do NOT merge phrase.',
      '["bookmarks"]',
      now - 7_000,
      now - 7_000,
      1,
      now - 800,
      1,
      0,
      0,
      0,
      65,
      65,
      now,
      now,
      'article-saved-hoo',
      'feed-science',
      'https://example.com/quantum-saved-hoo',
      'Quantum saved auto-hidden bookmark',
      'Lise Meitner',
      'Saved bookmark opened with hide_on_open.',
      'Quantum saved opened body.',
      '["bookmarks"]',
      now - 8_000,
      now - 8_000,
      0,
      null,
      0,
      0,
      0,
      0,
      74,
      74,
      now,
      now,
      'article-saved-manual-hide',
      'feed-science',
      'https://example.com/quantum-saved-manual-hide',
      'Quantum saved manually hidden bookmark',
      'Wolfgang Pauli',
      'Saved bookmark manually hidden after open.',
      'Quantum saved manually hidden body.',
      '["bookmarks"]',
      now - 9_000,
      now - 9_000,
      0,
      null,
      0,
      0,
      0,
      0,
      62,
      62,
      now,
      now,
    );
    recordInteraction('article-hide-on-open', 'open');
    recordInteraction('article-saved-hoo', 'open');
    applyArticleState({
      articleIds: ['article-saved-hoo'],
      action: 'save',
    });
    recordInteraction('article-saved-manual-hide', 'open');
    applyArticleState({
      articleIds: ['article-saved-manual-hide'],
      action: 'save',
    });
    applyArticleState({
      articleIds: ['article-saved-manual-hide'],
      action: 'hide',
    });
    db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
      now - 500,
      'article-hide-on-open',
    );
    db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
      now - 650,
      'article-saved-hoo',
    );
    db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
      now - 1_500,
      'article-climate',
    );

    const rows = db
      .prepare(
        `SELECT a.*, f.title AS feed_title, f.url AS feed_url, f.site_url AS feed_site_url,
                f.category AS feed_category, f.enabled AS feed_enabled
         FROM articles a
         JOIN feeds f ON f.id = a.feed_id`,
      )
      .all() as Array<Record<string, unknown>>;
    const snapshot = rows.map((row) => ({
      id: String(row.id),
      feed_id: String(row.feed_id),
      feed_title: String(row.feed_title),
      feed_url: String(row.feed_url),
      feed_site_url: (row.feed_site_url as string | null) ?? null,
      feed_category: (row.feed_category as string | null) ?? null,
      feed_enabled: Number(row.feed_enabled) === 1,
      url: String(row.url),
      title: String(row.title),
      author: (row.author as string | null) ?? null,
      summary: (row.summary as string | null) ?? null,
      content: (row.content as string | null) ?? null,
      categories: (row.categories as string | null) ?? null,
      published_at: (row.published_at as number | null) ?? null,
      fetched_at: Number(row.fetched_at),
      updated_at: Number(row.updated_at),
      updatedAt: Number(row.updated_at),
      read_at: (row.read_at as number | null) ?? null,
      read: Number(row.read) === 1,
      saved: Number(row.saved) === 1,
      hidden: Number(row.hidden) === 1,
      hide_on_open:
        row.id === 'article-hide-on-open' || row.id === 'article-saved-hoo',
      thumbs_down: Number(row.thumbs_down) === 1,
      rejected: Number(row.rejected) === 1,
      heuristic_score: (row.heuristic_score as number | null) ?? null,
      combined_score: (row.combined_score as number | null) ?? null,
    }));

    // Also capture the live GET /api/offline/articles payload merged just like cacheOfflineSnapshot
    // (including simulating an older history window where savedArticles must carry authoritative hide_on_open).
    const apiSnapshotRes = await getOfflineSnapshot({
      locals: { sessionId: 'sess-parity' },
    } as never);
    const apiPayload = (await apiSnapshotRes.json()) as {
      articles: Array<Record<string, unknown>>;
      savedArticles: Array<Record<string, unknown>>;
      historyArticles: Array<Record<string, unknown>>;
    };
    const mergedApiMap = new Map<string, Record<string, unknown>>();
    for (const entry of [
      ...apiPayload.articles,
      // Simulate a pre-existing stale hide_on_open=true before savedArticles overwrites it authoritatively
      { id: 'article-saved-manual-hide', hide_on_open: true },
      ...apiPayload.savedArticles,
      // Omit article-saved-hoo from historyArticles to prove savedArticles alone preserves its hide_on_open=1
      ...apiPayload.historyArticles.filter(
        (item) => item.id !== 'article-saved-hoo',
      ),
    ]) {
      const id = String(entry.id);
      mergedApiMap.set(id, { ...(mergedApiMap.get(id) ?? {}), ...entry });
    }
    const liveOfflineSnapshot = [...mergedApiMap.values()].map((row) => ({
      ...row,
      id: String(row.id),
      title: String(row.title),
      url: String(row.url),
      feed_enabled: Number(row.feed_enabled) === 1,
      read: Boolean(row.read),
      saved: Boolean(row.saved),
      hidden: Boolean(row.hidden),
      hide_on_open: Boolean(row.hide_on_open),
      thumbs_down: Boolean(row.thumbs_down),
      rejected: Boolean(row.rejected || row.thumbs_down),
    }));

    const queries = [
      'quantum',
      'quantum is:unread is:read',
      'quantum is:read is:unread',
      'quantum is:unread,read',
      'quantum is:read,unread',
      'quantum is:unread,saved',
      'quantum is:saved,unread',
      'quantum is:hidden is:rejected',
      'quantum is:rejected is:hidden',
      'quantum is:hidden -is:hidden',
      'quantum -is:hidden is:hidden',
      'quantum -is:unread',
      'quantum -is:read',
      'quantum NOT is:unread',
      'is:saved',
      'is:read',
      'feed:"World Feed" feed:"Science Feed" quantum',
      'category:world category:science',
      'domain:example.org domain:example.com',
      'date:2020-01-01 date:7d quantum',
      'after:30d after:7d before:2099-01-01 quantum',
      '-"do NOT merge" quantum',
    ];

    // Queries scoped to cached offline tiers (unread + saved + history, i.e. non-unbookmarked-hidden/rejected)
    const liveSnapshotQueries = queries.filter((q) =>
      !q.endsWith('is:hidden') || q === 'quantum is:hidden -is:hidden'
        ? !q.endsWith('is:rejected')
        : false,
    );

    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const batchCounts = countSearchMatchesBatch(
        queries.map((query) => parseSearchQuery(query, { now })),
        {
          includeTotal: true,
        },
      );

      const createdIds: string[] = [];
      for (let idx = 0; idx < queries.length; idx += 1) {
        const query = queries[idx]!;
        const onlineIds = searchArticles({
          query,
          sort: 'recent',
          limit: 50,
        }).articles.map((a) => a.id);
        const offlineIds = searchCachedArticles(snapshot, {
          query,
          sort: 'recent',
          now,
        }).articles.map((a) => a.id);

        expect(offlineIds, `offline parity for "${query}"`).toEqual(onlineIds);

        if (liveSnapshotQueries.includes(query)) {
          const liveOfflineIds = searchCachedArticles(liveOfflineSnapshot, {
            query,
            sort: 'recent',
            now,
          }).articles.map((a) => a.id);
          expect(
            liveOfflineIds,
            `live /api/offline/articles parity for "${query}"`,
          ).toEqual(onlineIds);
        }

        const [singleBatchCount] = countSearchMatchesBatch(
          [parseSearchQuery(query, { now })],
          { includeTotal: true },
        );
        const batchedCount = batchCounts[idx]!;
        expect(batchedCount, `batch count parity for "${query}"`).toEqual(
          singleBatchCount,
        );
        expect(
          batchedCount.totalCount,
          `totalCount parity for "${query}"`,
        ).toBe(onlineIds.length);

        const saved = createSavedSearch({
          name: `Parity ${idx}`,
          query,
          sort: 'recent',
          pinned: true,
        });
        createdIds.push(saved.id);
      }

      const listed = listSavedSearches();
      const pinned = listPinnedSavedSearches();
      for (let idx = 0; idx < queries.length; idx += 1) {
        const query = queries[idx]!;
        const id = createdIds[idx]!;
        const expected = batchCounts[idx]!;
        const fullItem = listed.find((s) => s.id === id)!;
        const pinnedItem = pinned.find((s) => s.id === id)!;
        expect(
          {
            totalCount: fullItem?.totalCount,
            unreadCount: fullItem?.unreadCount,
          },
          `listSavedSearches parity for "${query}"`,
        ).toEqual(expected);

        const hrefUrl = new URL(
          buildPinnedSearchHref(pinnedItem),
          'http://localhost',
        );
        expect(
          findActiveSavedSearchId([pinnedItem], {
            query: hrefUrl.searchParams.get('q') ?? '',
            sort: hrefUrl.searchParams.get('sort'),
          }),
          `pinned href active match for "${query}"`,
        ).toBe(id);

        if (isReadOnlySearchQuery(query)) {
          expect(
            {
              totalCount: pinnedItem?.totalCount,
              unreadCount: pinnedItem?.unreadCount,
            },
            `pinned read-only badge parity for "${query}"`,
          ).toEqual({
            totalCount: expected.totalCount,
            unreadCount: 0,
          });
        } else {
          expect(
            pinnedItem?.unreadCount,
            `pinned unread badge parity for "${query}"`,
          ).toBe(expected.unreadCount);
        }
      }
    } finally {
      dateNowSpy.mockRestore();
    }

    // Unsupported is: tokens fail identically across online search, offline search, live offline snapshots, counts, and saved searches
    for (const invalid of [
      'is:',
      'is:""',
      'is:,',
      'is:unread,',
      'quantum is:starred',
      'quantum is:unread,unknown',
      'quantum is:unread is:starred',
      'quantum -is:saved',
      'quantum -is:rejected',
      'quantum NOT is:saved',
    ]) {
      expect(
        () => searchArticles({ query: invalid }),
        `online "${invalid}"`,
      ).toThrow(SearchQueryError);
      expect(
        () => searchCachedArticles(snapshot, { query: invalid, now }),
        `offline "${invalid}"`,
      ).toThrow(SearchQueryError);
      expect(
        () =>
          searchCachedArticles(liveOfflineSnapshot, { query: invalid, now }),
        `live offline "${invalid}"`,
      ).toThrow(SearchQueryError);
      expect(
        () =>
          countSearchMatchesBatch([parseSearchQuery(invalid, { now })], {
            includeTotal: true,
          }),
        `count "${invalid}"`,
      ).toThrow(SearchQueryError);
      expect(
        () =>
          createSavedSearch({
            name: 'Invalid',
            query: invalid,
            pinned: true,
          }),
        `savedSearch "${invalid}"`,
      ).toThrow(SavedSearchError);
    }
  });

  it('excludes unsaved cleared rows from is:hidden search, counts, and neighbors while preserving idx_articles_search_counts and populating hideOnOpen', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      buildBatchCountQuery,
      countSearchMatchesBatch,
      findSearchNeighbors,
      parseSearchQuery,
      searchArticles,
    } = await import('./search');
    const { recordInteraction } = await import('./interactions');
    const db = getDb();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
    ).run(now);

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, read_at, saved, hidden, hidden_at,
         thumbs_down, rejected, cleared_at, created_at, updated_at)
       VALUES (?, 'feed-science', ?, ?, 'Search Author', 'Summary', 'Content', '["science"]',
               ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
    );

    // 1. Unsaved cleared item (hidden=1, read=1, saved=0, cleared_at != null) -> excluded from is:hidden
    insertArticle.run(
      'search-cleared-unsaved',
      'https://example.com/cleared-unsaved',
      'ClearedProbe Cleared Unsaved',
      now - 400,
      now - 400,
      1,
      now - 400,
      0,
      1,
      now - 400,
      now - 400,
      now - 400,
      now - 400,
    );
    // 2. Saved cleared item (hidden=1, read=0, saved=1, cleared_at != null) -> retained in is:hidden
    insertArticle.run(
      'search-cleared-saved',
      'https://example.com/cleared-saved',
      'ClearedProbe Cleared Saved',
      now - 300,
      now - 300,
      0,
      null,
      1,
      1,
      now - 300,
      now - 300,
      now - 300,
      now - 300,
    );
    // 3. Pure hide_on_open read item -> included in is:read and is:hidden with hideOnOpen: true
    insertArticle.run(
      'search-pure-open-hidden',
      'https://example.com/pure-open-hidden',
      'ClearedProbe Pure Open Hidden',
      now - 200,
      now - 200,
      0,
      null,
      0,
      0,
      null,
      null,
      now - 200,
      now - 200,
    );
    recordInteraction('search-pure-open-hidden', 'open');

    // 4. Manually hidden read item -> hideOnOpen: false
    insertArticle.run(
      'search-manual-hidden',
      'https://example.com/manual-hidden',
      'ClearedProbe Manual Hidden',
      now - 100,
      now - 100,
      1,
      now - 100,
      0,
      0,
      null,
      null,
      now - 100,
      now - 100,
    );
    recordInteraction('search-manual-hidden', 'hide');

    const hiddenSearch = searchArticles({
      query: 'ClearedProbe is:hidden',
      sort: 'recent',
    });
    expect(hiddenSearch.articles.map((a) => a.id)).toEqual([
      'search-manual-hidden',
      'search-pure-open-hidden',
      'search-cleared-saved',
    ]);
    expect(
      hiddenSearch.articles.find((a) => a.id === 'search-pure-open-hidden')
        ?.hideOnOpen,
    ).toBe(true);
    expect(
      hiddenSearch.articles.find((a) => a.id === 'search-manual-hidden')
        ?.hideOnOpen,
    ).toBe(false);

    const readSearch = searchArticles({
      query: 'ClearedProbe is:read',
      sort: 'recent',
    });
    expect(readSearch.articles.map((a) => a.id)).toContain(
      'search-pure-open-hidden',
    );
    expect(readSearch.articles.map((a) => a.id)).not.toContain(
      'search-cleared-unsaved',
    );
    expect(
      readSearch.articles.find((a) => a.id === 'search-pure-open-hidden')
        ?.hideOnOpen,
    ).toBe(true);

    // Batch match counts exclude unsaved cleared rows in both unread-only and total count modes
    const [hiddenCountsWithTotal] = countSearchMatchesBatch(
      [parseSearchQuery('ClearedProbe is:hidden')],
      { includeTotal: true },
    );
    expect(hiddenCountsWithTotal).toEqual({
      totalCount: 3,
      unreadCount: 1,
    });
    const [hiddenCountsUnreadOnly] = countSearchMatchesBatch(
      [parseSearchQuery('ClearedProbe is:hidden')],
      { includeTotal: false },
    );
    expect(hiddenCountsUnreadOnly).toEqual({
      totalCount: 0,
      unreadCount: 1,
    });

    // Unread count query without is:hidden preserves COVERING INDEX idx_articles_search_counts
    const builtUnreadPlan = buildBatchCountQuery(
      [parseSearchQuery('feed:feed-science')],
      { includeTotal: false },
    );
    const planDetails = (
      db
        .prepare(`EXPLAIN QUERY PLAN ${builtUnreadPlan.sql}`)
        .all(...builtUnreadPlan.params) as Array<{ detail: string }>
    ).map((row) => row.detail);
    expect(
      planDetails.some((detail) =>
        detail.includes('COVERING INDEX idx_articles_search_counts'),
      ),
    ).toBe(true);

    // Neighbors for unsaved cleared item return null on is:hidden
    expect(
      findSearchNeighbors('search-cleared-unsaved', {
        query: 'ClearedProbe is:hidden',
        sort: 'recent',
        db,
      }),
    ).toEqual({ previous: null, next: null });
  });

  it('matches feed IDs and exact titles strictly without leaking substring feeds, defaults filter-only queries to recent, and paginates oldest deterministically', async () => {
    const { getDb } = await import('./db');
    const { countSearchMatchesBatch, parseSearchQuery, searchArticles } =
      await import('./search');
    const db = getDb();
    const now = Date.now();

    const insertFeed = db.prepare(
      'INSERT INTO feeds (id, url, site_url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    );
    insertFeed.run(
      'feed-go',
      'https://go.dev/blog/feed.atom',
      'https://go.dev',
      'Go',
      'Engineering',
      now,
      now,
    );
    insertFeed.run(
      'feed-golang-weekly',
      'https://golangweekly.com/rss',
      'https://golangweekly.com',
      'Golang Weekly',
      'Engineering',
      now,
      now,
    );
    insertFeed.run(
      'feed-polygon',
      'https://polygon.com/rss',
      'https://polygon.com',
      'Polygon',
      'Gaming',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, content, published_at, fetched_at,
         read, saved, hidden, rejected, thumbs_down, heuristic_score, combined_score,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
    );
    insertArticle.run(
      'art-go-1',
      'feed-go',
      'https://go.dev/blog/compiler-1',
      'Compiler optimizations in Go',
      'Go compiler notes',
      'Go compiler details',
      now - 30_000,
      now - 30_000,
      0,
      1,
      10,
      10,
      now,
      now,
    );
    insertArticle.run(
      'art-go-2',
      'feed-go',
      'https://go.dev/blog/compiler-2',
      'Compiler SSA improvements in Go',
      'SSA compiler notes',
      'SSA compiler details',
      now - 20_000,
      now - 20_000,
      0,
      1,
      90,
      90,
      now,
      now,
    );
    insertArticle.run(
      'art-go-3',
      'feed-go',
      'https://go.dev/blog/compiler-3',
      'Compiler release notes in Go',
      'Release compiler notes',
      'Release compiler details',
      now - 10_000,
      now - 10_000,
      0,
      1,
      20,
      20,
      now,
      now,
    );
    insertArticle.run(
      'art-golang-weekly',
      'feed-golang-weekly',
      'https://golangweekly.com/issues/1',
      'Compiler roundup in Golang Weekly',
      'Weekly compiler roundup',
      'Weekly compiler roundup',
      now - 5_000,
      now - 5_000,
      0,
      0,
      50,
      50,
      now,
      now,
    );
    insertArticle.run(
      'art-polygon',
      'feed-polygon',
      'https://polygon.com/compiler-story',
      'Compiler easter egg on Polygon',
      'Polygon compiler article',
      'Polygon compiler article',
      now - 4_000,
      now - 4_000,
      0,
      0,
      50,
      50,
      now,
      now,
    );

    // Exact feed ID and exact feed title return zero leaked rows from Golang Weekly or Polygon
    const byId = searchArticles({ query: 'compiler feed:feed-go' });
    expect(byId.sort).toBe('relevance');
    expect(byId.articles.map((a) => a.feedId)).toEqual([
      'feed-go',
      'feed-go',
      'feed-go',
    ]);

    const byExactTitle = searchArticles({ query: 'compiler feed:Go' });
    expect(byExactTitle.articles.map((a) => a.feedId)).toEqual([
      'feed-go',
      'feed-go',
      'feed-go',
    ]);

    // Batch counts apply the same strict matching
    const counts = countSearchMatchesBatch([
      parseSearchQuery('compiler feed:feed-go'),
      parseSearchQuery('compiler feed:Go'),
      parseSearchQuery('compiler -feed:feed-go'),
    ]);
    expect(counts[0]?.totalCount).toBe(3);
    expect(counts[1]?.totalCount).toBe(3);
    expect(counts[2]?.totalCount).toBe(2);

    // Excluding -feed:feed-go removes only feed-go and preserves Golang Weekly & Polygon
    const excluded = searchArticles({ query: 'compiler -feed:feed-go' });
    expect(excluded.articles.map((a) => a.feedId).sort()).toEqual([
      'feed-golang-weekly',
      'feed-polygon',
    ]);

    // Filter-only query defaults to chronological 'recent' (Newest) rather than preference score
    const savedDefault = searchArticles({ query: 'is:saved feed:feed-go' });
    expect(savedDefault.sort).toBe('recent');
    expect(savedDefault.articles.map((a) => a.id)).toEqual([
      'art-go-3',
      'art-go-2',
      'art-go-1',
    ]);

    // Explicit sort='oldest' orders ascending and paginates deterministically without duplicates
    const page1 = searchArticles({
      query: 'compiler feed:feed-go',
      sort: 'oldest',
      limit: 2,
    });
    expect(page1.sort).toBe('oldest');
    expect(page1.articles.map((a) => a.id)).toEqual(['art-go-1', 'art-go-2']);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = searchArticles({
      query: 'compiler feed:feed-go',
      sort: 'oldest',
      limit: 2,
      cursor: page1.nextCursor!,
    });
    expect(page2.articles.map((a) => a.id)).toEqual(['art-go-3']);
    expect(page2.nextCursor).toBeNull();
  });

  it('excludes unsaved cleared rows from is:rejected searchArticles, countSearchMatchesBatch, and findSearchNeighbors while retaining saved cleared rows', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { parseSearchQuery } = await import('#lib/search-query.ts');
    const { searchArticles, countSearchMatchesBatch, findSearchNeighbors } =
      await import('./search');
    const db = getDb();
    const now = Date.now();
    const feedId = 'feed-rejected-cleared-scope';

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      feedId,
      'https://example.com/rejected-cleared.xml',
      'Rejected Cleared Feed',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT OR REPLACE INTO articles
         (id, feed_id, url, title, summary, content, read, saved, hidden, rejected, thumbs_down, cleared_at, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Summary', '<p>Body</p>', 0, ?, 1, 1, 1, ?, ?, ?, ?, ?)`,
    );

    insertArticle.run(
      'rej-active-newest',
      feedId,
      'https://example.com/rej-active-newest',
      'Active Rejected Newest',
      0,
      null,
      now - 1_000,
      now - 1_000,
      now - 1_000,
      now - 1_000,
    );
    insertArticle.run(
      'rej-cleared-unsaved',
      feedId,
      'https://example.com/rej-cleared-unsaved',
      'Cleared Unsaved Rejected',
      0,
      now,
      now - 2_000,
      now - 2_000,
      now - 2_000,
      now - 2_000,
    );
    insertArticle.run(
      'rej-cleared-saved',
      feedId,
      'https://example.com/rej-cleared-saved',
      'Cleared Saved Rejected',
      1,
      now,
      now - 3_000,
      now - 3_000,
      now - 3_000,
      now - 3_000,
    );
    insertArticle.run(
      'rej-active-oldest',
      feedId,
      'https://example.com/rej-active-oldest',
      'Active Rejected Oldest',
      0,
      null,
      now - 4_000,
      now - 4_000,
      now - 4_000,
      now - 4_000,
    );

    const query = `feed:${feedId} is:rejected`;
    const parsed = parseSearchQuery(query);

    expect(
      searchArticles({ query, sort: 'recent' }).articles.map((a) => a.id),
    ).toEqual(['rej-active-newest', 'rej-cleared-saved', 'rej-active-oldest']);

    expect(countSearchMatchesBatch([parsed], { includeTotal: true })).toEqual([
      { totalCount: 3, unreadCount: 3 },
    ]);
    expect(countSearchMatchesBatch([parsed], { includeTotal: false })).toEqual([
      { totalCount: 0, unreadCount: 3 },
    ]);

    expect(
      findSearchNeighbors('rej-cleared-unsaved', {
        query,
        sort: 'recent',
      }),
    ).toEqual({ previous: null, next: null });

    expect(
      findSearchNeighbors('rej-cleared-saved', {
        query,
        sort: 'recent',
      }),
    ).toEqual({
      previous: 'rej-active-newest',
      next: 'rej-active-oldest',
    });
  });

  it('preserves ranked keyword and filter-only pagination across mid-session score mutations and ingestion', async () => {
    const { searchArticles, SearchQueryError } = await import('./search');
    const {
      captureEffectiveScores,
      recordScoreChangesFromBeforeMap,
      withScoreMutationContext,
    } = await import('./score-history');
    const db = testDb.db;

    db.prepare('DELETE FROM articles').run();
    const baseTime = now - 60_000;
    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?, ?)`,
    );

    const rankedFixtures = [
      { id: 'rk-1', score: 90 },
      { id: 'rk-2', score: 80 },
      { id: 'rk-3', score: 70 },
      { id: 'rk-4', score: 60 },
    ] as const;

    for (const item of rankedFixtures) {
      insertArticle.run(
        item.id,
        'feed-science',
        `https://example.com/${item.id}`,
        'Photonics lattice benchmark',
        'Ada Lovelace',
        'Photonics lattice benchmark summary.',
        'Photonics lattice benchmark content.',
        '["research"]',
        baseTime,
        baseTime,
        item.score,
        item.score,
        baseTime,
        baseTime,
      );
    }

    const decodeRawCursor = (cursor: string) =>
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;

    // 1. Keyword relevance pagination captures shId and snapshotAt
    const kwPage1 = searchArticles({
      query: 'photonics',
      sort: 'relevance',
      limit: 2,
    });
    expect(kwPage1.articles.map((a) => a.id)).toEqual(['rk-1', 'rk-2']);
    expect(kwPage1.nextCursor).toBeTruthy();
    const kwCursor1 = decodeRawCursor(kwPage1.nextCursor!);
    expect(typeof kwCursor1.shId).toBe('number');
    expect(Number.isSafeInteger(kwCursor1.shId)).toBe(true);
    expect(kwCursor1.shId as number).toBeGreaterThanOrEqual(0);
    expect(typeof kwCursor1.snapshotAt).toBe('number');

    // Filter-only relevance pagination also captures shId and snapshotAt
    const filterPage1 = searchArticles({
      query: 'is:unread',
      sort: 'relevance',
      limit: 2,
    });
    expect(filterPage1.articles.map((a) => a.id)).toEqual(['rk-1', 'rk-2']);
    expect(filterPage1.nextCursor).toBeTruthy();
    const filterCursor1 = decodeRawCursor(filterPage1.nextCursor!);
    expect(filterCursor1.shId).toBe(kwCursor1.shId);

    // Mid-session score mutation: invert rk-1/rk-3/rk-4 scores via score history
    withScoreMutationContext({ db, reason: 'background' }, () => {
      const before = captureEffectiveScores(db, ['rk-1', 'rk-3', 'rk-4']);
      db.prepare(
        'UPDATE articles SET heuristic_score = ?, combined_score = ? WHERE id = ?',
      ).run(15, 15, 'rk-1');
      db.prepare(
        'UPDATE articles SET heuristic_score = ?, combined_score = ? WHERE id = ?',
      ).run(92, 92, 'rk-3');
      db.prepare(
        'UPDATE articles SET heuristic_score = ?, combined_score = ? WHERE id = ?',
      ).run(99, 99, 'rk-4');
      recordScoreChangesFromBeforeMap(db, before, {
        reason: 'background',
        now: Date.now(),
      });
    });

    // Mid-session ingestion: a newer high-scoring match arrives after snapshotAt
    const futureFetchedAt =
      Math.max(
        kwCursor1.snapshotAt as number,
        filterCursor1.snapshotAt as number,
      ) + 5_000;
    insertArticle.run(
      'rk-new',
      'feed-science',
      'https://example.com/rk-new',
      'Photonics lattice benchmark',
      'Ada Lovelace',
      'Photonics lattice benchmark summary.',
      'Photonics lattice benchmark content.',
      '["research"]',
      baseTime,
      futureFetchedAt,
      100,
      100,
      futureFetchedAt,
      futureFetchedAt,
    );

    // Continuation pages preserve pre-mutation ordering and exclude rk-new
    const kwPage2 = searchArticles({
      query: 'photonics',
      sort: 'relevance',
      limit: 2,
      cursor: kwPage1.nextCursor!,
    });
    expect(kwPage2.articles.map((a) => a.id)).toEqual(['rk-3', 'rk-4']);
    expect(kwPage2.nextCursor).toBeNull();

    const filterPage2 = searchArticles({
      query: 'is:unread',
      sort: 'relevance',
      limit: 2,
      cursor: filterPage1.nextCursor!,
    });
    expect(filterPage2.articles.map((a) => a.id)).toEqual(['rk-3', 'rk-4']);
    expect(filterPage2.nextCursor).toBeNull();

    // 2. Legacy cursor without shId still decodes, falls back to live scores, and still enforces snapshotAt
    const legacyCursorPayload = { ...filterCursor1 };
    delete legacyCursorPayload.shId;
    const legacyCursor = Buffer.from(
      JSON.stringify(legacyCursorPayload),
    ).toString('base64url');
    const legacyPage2 = searchArticles({
      query: 'is:unread',
      sort: 'relevance',
      limit: 2,
      cursor: legacyCursor,
    });
    // Live scores: rk-4 (99) > rk-3 (92) > rk-2 (80) > rk-1 (15); only rk-1 is below rk-2's cursor rank,
    // and rk-new is excluded by a.fetched_at <= snapshotAt.
    expect(legacyPage2.articles.map((a) => a.id)).toEqual(['rk-1']);

    // 3. Invalid shId values are rejected
    for (const badShId of [-1, 1.5, '0', null]) {
      const invalidCursor = Buffer.from(
        JSON.stringify({ ...kwCursor1, shId: badShId }),
      ).toString('base64url');
      expect(() =>
        searchArticles({
          query: 'photonics',
          sort: 'relevance',
          limit: 2,
          cursor: invalidCursor,
        }),
      ).toThrow(SearchQueryError);
    }

    // 4. Chronological cursors omit shId and snapshotAt
    const recentPage1 = searchArticles({
      query: 'is:unread',
      sort: 'recent',
      limit: 2,
    });
    expect(recentPage1.nextCursor).toBeTruthy();
    const recentCursor = decodeRawCursor(recentPage1.nextCursor!);
    expect(recentCursor.shId).toBeUndefined();
    expect(recentCursor.snapshotAt).toBeUndefined();

    const oldestPage1 = searchArticles({
      query: 'is:unread',
      sort: 'oldest',
      limit: 2,
    });
    expect(oldestPage1.nextCursor).toBeTruthy();
    const oldestCursor = decodeRawCursor(oldestPage1.nextCursor!);
    expect(oldestCursor.shId).toBeUndefined();
    expect(oldestCursor.snapshotAt).toBeUndefined();
  });

  it('excludes both newly history-cleared and legacy unhidden cleared rows from default, is:read, and -is:hidden search and batch counts while preserving saved articles', async () => {
    const { getDb } = await import('./db');
    const { clearHistoryArticles } = await import('./history');
    const {
      buildBatchCountQuery,
      countSearchMatchesBatch,
      parseSearchQuery,
      searchArticles,
    } = await import('./search');
    const db = getDb();
    const now = Date.now();
    const feedId = 'feed-history-clear-search';

    db.prepare(
      `INSERT INTO feeds (id, url, site_url, title, category, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      feedId,
      'https://history-clear-search.example/rss',
      'https://history-clear-search.example',
      'History Clear Search Feed',
      'Tech',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, read, read_at, saved, saved_at,
         hidden, hidden_at, rejected, thumbs_down, cleared_at,
         published_at, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)`,
    );

    // 1. Newly read article that will be cleared via clearHistoryArticles (becomes hidden=1, cleared_at!=null)
    insertArticle.run(
      'hc-newly-cleared',
      feedId,
      'https://history-clear-search.example/newly-cleared',
      'QuasarProbe Newly History Cleared',
      'QuasarProbe summary',
      'QuasarProbe body',
      1,
      now - 4_000,
      0,
      null,
      0,
      null,
      null,
      now - 4_000,
      now - 4_000,
      now - 4_000,
      now - 4_000,
    );
    // 2. Legacy unhidden cleared row (hidden=0, read=1, cleared_at!=null)
    insertArticle.run(
      'hc-legacy-unhidden-cleared',
      feedId,
      'https://history-clear-search.example/legacy-cleared',
      'QuasarProbe Legacy Unhidden Cleared',
      'QuasarProbe summary',
      'QuasarProbe body',
      1,
      now - 3_000,
      0,
      null,
      0,
      null,
      now - 2_000,
      now - 3_000,
      now - 3_000,
      now - 3_000,
      now - 3_000,
    );
    // 3. Saved read article (preserved across clearHistoryArticles and searchable)
    insertArticle.run(
      'hc-saved-read',
      feedId,
      'https://history-clear-search.example/saved-read',
      'QuasarProbe Saved Read',
      'QuasarProbe summary',
      'QuasarProbe body',
      1,
      now - 2_000,
      1,
      now - 2_000,
      0,
      null,
      null,
      now - 2_000,
      now - 2_000,
      now - 2_000,
      now - 2_000,
    );

    expect(clearHistoryArticles({ feedId })).toEqual({
      cleared: 1,
      preservedSaved: 1,
    });

    // Default keyword search, is:read, and -is:hidden exclude both newly cleared and legacy unhidden cleared rows
    expect(
      searchArticles({ query: 'QuasarProbe', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['hc-saved-read']);
    expect(
      searchArticles({
        query: 'QuasarProbe is:read',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['hc-saved-read']);
    expect(
      searchArticles({
        query: 'QuasarProbe -is:hidden',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['hc-saved-read']);
    expect(
      searchArticles({
        query: 'QuasarProbe is:saved',
        sort: 'recent',
      }).articles.map((a) => a.id),
    ).toEqual(['hc-saved-read']);

    // If only cleared rows match a keyword, search and batch counts return zero
    expect(
      searchArticles({
        query: 'QuasarProbe -Saved',
        sort: 'recent',
      }).articles,
    ).toEqual([]);
    expect(
      searchArticles({
        query: 'QuasarProbe -Saved is:read',
        sort: 'recent',
      }).articles,
    ).toEqual([]);

    const batchQueries = [
      parseSearchQuery('QuasarProbe -Saved'),
      parseSearchQuery('QuasarProbe -Saved is:read'),
      parseSearchQuery('QuasarProbe -Saved -is:hidden'),
      parseSearchQuery('QuasarProbe is:saved'),
    ];
    expect(
      countSearchMatchesBatch(batchQueries, { includeTotal: true }),
    ).toEqual([
      { unreadCount: 0, totalCount: 0 },
      { unreadCount: 0, totalCount: 0 },
      { unreadCount: 0, totalCount: 0 },
      { unreadCount: 0, totalCount: 1 },
    ]);

    expect(
      countSearchMatchesBatch(
        [
          parseSearchQuery('QuasarProbe -Saved'),
          parseSearchQuery('QuasarProbe -Saved is:read'),
        ],
        { includeTotal: true },
      ),
    ).toEqual([
      { unreadCount: 0, totalCount: 0 },
      { unreadCount: 0, totalCount: 0 },
    ]);

    expect(
      countSearchMatchesBatch(
        [parseSearchQuery('QuasarProbe -Saved is:read')],
        { includeTotal: false, includeReadOnlyTotal: true },
      ),
    ).toEqual([{ unreadCount: 0, totalCount: 0 }]);

    // Unread-only batch counts still use COVERING INDEX idx_articles_search_counts
    const unreadBatchPlan = buildBatchCountQuery(
      [parseSearchQuery(`feed:${feedId}`)],
      { includeTotal: false },
    );
    const planDetails = (
      db
        .prepare(`EXPLAIN QUERY PLAN ${unreadBatchPlan.sql}`)
        .all(...unreadBatchPlan.params) as Array<{ detail: string }>
    ).map((row) => row.detail);
    expect(
      planDetails.some((detail) =>
        detail.includes('COVERING INDEX idx_articles_search_counts'),
      ),
    ).toBe(true);
  });

  it('evaluates has:, -has:, NOT has:, and minutes: across searchArticles and countSearchMatchesBatch including NULL handling', async () => {
    const { countSearchMatchesBatch, parseSearchQuery, searchArticles } =
      await import('./search');
    const readingTimeModule = await import('./reading-time');
    const db = testDb.db;

    // Seed diverse metadata on existing and new articles
    db.prepare(
      `UPDATE articles
       SET enclosure_kind = 'audio',
           comments_url = 'https://news.ycombinator.com/item?id=100',
           note = 'Important quantum note',
           reading_time_minutes = 5
       WHERE id = 'article-quantum'`,
    ).run();

    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         enclosure_kind, comments_url, note, reading_time_minutes,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'article-video-10m',
      'feed-science',
      'https://example.com/video-10m',
      'Recorded lecture on compilers',
      'Grace Hopper',
      'Video walkthrough of SSA optimization.',
      'Full transcript of the compiler lecture.',
      '["research"]',
      'video',
      '   ',
      '',
      10,
      now - 500,
      now - 500,
      0,
      0,
      0,
      0,
      70,
      70,
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         enclosure_kind, comments_url, note, reading_time_minutes,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'article-long-35m',
      'feed-world',
      'https://example.com/long-35m',
      'Long-form infrastructure report',
      'Ada Lovelace',
      'Deep analysis of global fiber networks.',
      'Extended report body.',
      '["world"]',
      null,
      'https://lobste.rs/s/abc123',
      '   ',
      35,
      now - 200,
      now - 200,
      1,
      0,
      0,
      0,
      65,
      65,
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         enclosure_kind, comments_url, note, reading_time_minutes,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'article-null-meta',
      'feed-world',
      'https://example.com/null-meta',
      'Brief link post',
      'Anonymous',
      'Short link with no reading time or enclosure.',
      '',
      '["world"]',
      null,
      null,
      '',
      null,
      now - 100,
      now - 100,
      0,
      0,
      0,
      0,
      50,
      50,
      now,
      now,
    );

    // Add a highlight on article-long-35m
    db.prepare(
      `INSERT INTO article_highlights
        (id, article_id, quote_text, prefix_text, suffix_text, note, body_origin, created_at, updated_at)
       VALUES (?, ?, ?, '', '', '', 'full', ?, ?)`,
    ).run(
      'hl-1',
      'article-long-35m',
      'Subsea cables carry over 95% of intercontinental traffic.',
      now,
      now,
    );

    expect(
      searchArticles({ query: 'has:audio', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-quantum']);

    expect(
      searchArticles({ query: 'has:video', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-video-10m']);

    // -has:video and NOT has:video include articles with NULL enclosure_kind
    const withoutVideo = searchArticles({
      query: '-has:video',
      sort: 'recent',
    }).articles.map((a) => a.id);
    expect(withoutVideo).toContain('article-quantum');
    expect(withoutVideo).toContain('article-long-35m');
    expect(withoutVideo).toContain('article-null-meta');
    expect(withoutVideo).not.toContain('article-video-10m');

    expect(
      searchArticles({ query: 'NOT has:video', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(withoutVideo);

    expect(
      searchArticles({ query: 'has:comments', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-long-35m', 'article-quantum']);

    expect(
      searchArticles({ query: '-has:comments', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toContain('article-video-10m');
    expect(
      searchArticles({ query: '-has:comments', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toContain('article-null-meta');

    expect(
      searchArticles({ query: 'has:notes', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-quantum']);

    expect(
      searchArticles({ query: '-has:notes', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).not.toContain('article-quantum');

    expect(
      searchArticles({ query: 'has:highlights', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-long-35m']);

    expect(
      searchArticles({ query: '-has:highlights', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).not.toContain('article-long-35m');

    // minutes: predicates exclude NULL reading_time_minutes
    expect(
      searchArticles({ query: 'minutes:<10', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-quantum']);
    expect(
      searchArticles({ query: 'minutes:<=10', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-video-10m', 'article-quantum']);
    expect(
      searchArticles({ query: 'minutes:10', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-video-10m']);
    expect(
      searchArticles({ query: 'minutes:5..15', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-video-10m', 'article-quantum']);
    expect(
      searchArticles({ query: 'minutes:>10', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-long-35m']);
    expect(
      searchArticles({ query: 'minutes:>=10', sort: 'recent' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-long-35m', 'article-video-10m']);

    // countSearchMatchesBatch parity with searchArticles
    const batchCounts = countSearchMatchesBatch([
      parseSearchQuery('is:unread minutes:<=10'),
      parseSearchQuery('has:highlights'),
      parseSearchQuery('has:audio has:notes'),
      parseSearchQuery('-has:video minutes:>=5'),
    ]);
    expect(batchCounts).toEqual([
      { unreadCount: 2, totalCount: 2 },
      { unreadCount: 0, totalCount: 1 },
      { unreadCount: 1, totalCount: 1 },
      { unreadCount: 1, totalCount: 2 },
    ]);

    // When reading_time_minutes column is absent, minutes: safely returns 0 matches
    const colSpy = vi
      .spyOn(readingTimeModule, 'hasArticleReadingTimeColumn')
      .mockReturnValue(false);
    try {
      const noColRes = searchArticles({
        query: 'minutes:<=10',
        sort: 'recent',
      });
      expect(noColRes.total).toBe(0);
      expect(noColRes.articles).toEqual([]);
    } finally {
      colSpy.mockRestore();
    }
  });

  it('upgrades a populated v16/v17 database to v18/v19 with HTML normalization before the single FTS rebuild, stays idempotent on second startup, and preserves FTS and read-scope ordering across rowid churn', async () => {
    const { closeDb, getDb } = await import('#lib/server/db/index.ts');
    const { initializeDatabase } = await import('#lib/server/db/migrate.ts');
    const { searchArticles } = await import('./search');
    let db = getDb();

    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, read_at, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, 0, 0, 0, 68, 68, ?, ?)`,
    ).run(
      'article-legacy-read',
      'feed-science',
      'https://example.com/legacy-read',
      'Legacy quantum notebook',
      'Emmy Noether',
      'Migrated read story without read_at timestamp.',
      'Symmetry conservation laws in quantum mechanics.',
      '["physics"]',
      now - 20_000,
      now - 20_000,
      now - 20_000,
      now - 100,
    );
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES
         (?, 'feed-science', 'https://example.com/legacy-escaped', 'Escaped HTML note', 'Barbara Liskov',
          '&lt;p&gt;Truncated legacy summary with &amp;lt;Pin&amp;gt; notes...',
          '&lt;div&gt;&lt;script&gt;window.__LEAK__ = "forbiddenpayload";&lt;/script&gt;&lt;p&gt;Unwrapped legacy story about &amp;lt;Pin&amp;gt; semantics&lt;/p&gt;&lt;/div&gt;',
          '["systems"]', ?, ?, 0, 0, 0, 0, 72, 72, ?, ?),
         (?, 'feed-science', 'https://example.com/raw-generics', 'Raw HTML generics', 'Graydon Hoare',
          '<p>Summary with <code>Vec&lt;String&gt;</code></p>',
          '<p>Rust <code>Vec&lt;String&gt;</code> ownership guide</p>',
          '["rust"]', ?, ?, 0, 0, 0, 0, 75, 75, ?, ?),
         (?, 'feed-science', 'https://example.com/hidden-escaped', 'Hidden escaped item', 'Hidden Author',
          '&lt;p&gt;Hidden summary&lt;/p&gt;',
          '&lt;div&gt;&lt;p&gt;Hidden escaped body&lt;/p&gt;&lt;/div&gt;',
          '["systems"]', ?, ?, 0, 0, 1, 0, 40, 40, ?, ?),
         (?, 'feed-science', 'https://example.com/script-only-escaped', 'Script only wrapper', 'Sec Auditor',
          '&lt;p&gt;&lt;!-- stripped comment --&gt;&lt;/p&gt;',
          '&lt;div&gt;&lt;script&gt;window.__ONLY_SCRIPT__ = "onlyscriptleak";&lt;/script&gt;&lt;/div&gt;',
          '["security"]', ?, ?, 0, 0, 0, 0, 60, 60, ?, ?)`,
    ).run(
      'article-legacy-escaped',
      now - 5_000,
      now - 5_000,
      now - 5_000,
      now - 5_000,
      'article-raw-generics',
      now - 4_000,
      now - 4_000,
      now - 4_000,
      now - 4_000,
      'article-hidden-escaped',
      now - 3_000,
      now - 3_000,
      now - 3_000,
      now - 3_000,
      'article-script-only-escaped',
      now - 2_500,
      now - 2_500,
      now - 2_500,
      now - 2_500,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata
        (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
       VALUES
         ('ai-legacy-escaped', 'article-legacy-escaped', '', 'completed', '', ?, ?),
         ('ai-raw-generics', 'article-raw-generics', 'Rust Vec<String> ownership summary', 'ready', '', ?, ?),
         ('ai-hidden-escaped', 'article-hidden-escaped', '', 'completed', '', ?, ?),
         ('ai-quantum', 'article-quantum', '', 'completed', '', ?, ?)`,
    ).run(now, now, now, now, now, now, now, now);
    db.prepare('DELETE FROM ranking_refresh_queue').run();
    db.prepare('UPDATE articles SET read_at = ? WHERE id = ?').run(
      now - 2_000,
      'article-climate',
    );

    db.exec(`
      DROP TRIGGER IF EXISTS articles_search_after_insert;
      DROP TRIGGER IF EXISTS articles_search_after_delete;
      DROP TRIGGER IF EXISTS articles_search_after_update;
      DROP TRIGGER IF EXISTS feeds_search_after_update;
      DROP TABLE IF EXISTS article_search;
      DROP TABLE IF EXISTS article_search_map;
      DROP INDEX IF EXISTS idx_articles_read_order;
      DROP INDEX IF EXISTS idx_articles_search_counts;
      CREATE VIRTUAL TABLE article_search USING fts5(
        article_id UNINDEXED,
        title, author, summary, content, feed_title, category,
        tokenize='unicode61 remove_diacritics 2'
      );
      DELETE FROM schema_migrations WHERE version IN (18, 19);
      INSERT OR REPLACE INTO schema_migrations (version, name, applied_at)
      VALUES (17, 'article_body_origin_provenance', ${now - 1_000});
    `);

    // First startup on populated v16 + v17 database -> migrates v18 and v19
    initializeDatabase();

    const versions = db
      .prepare(
        'SELECT version, name FROM schema_migrations WHERE version BETWEEN 16 AND 19 ORDER BY version ASC',
      )
      .all();
    expect(versions).toEqual([
      { version: 16, name: 'recovery_visibility_and_uncleared_indexes' },
      { version: 17, name: 'article_body_origin_provenance' },
      { version: 18, name: 'unwrap_escaped_html_and_decouple_fts_keys' },
      { version: 19, name: 'articles_read_order_index' },
    ]);

    // Legacy entity-wrapped HTML was unwrapped & sanitized BEFORE the single FTS rebuild,
    // while normal raw HTML with escaped generics was preserved verbatim.
    const upgradedEscaped = db
      .prepare('SELECT summary, content FROM articles WHERE id = ?')
      .get('article-legacy-escaped') as { summary: string; content: string };
    expect(upgradedEscaped.content).toContain(
      '<p>Unwrapped legacy story about &lt;Pin&gt; semantics</p>',
    );
    expect(upgradedEscaped.content).not.toContain('<script');
    expect(upgradedEscaped.content).not.toContain('forbiddenpayload');
    expect(upgradedEscaped.summary).toBe(
      'Truncated legacy summary with &lt;Pin&gt; notes...',
    );

    const preservedRaw = db
      .prepare('SELECT summary, content FROM articles WHERE id = ?')
      .get('article-raw-generics') as { summary: string; content: string };
    expect(preservedRaw.content).toBe(
      '<p>Rust <code>Vec&lt;String&gt;</code> ownership guide</p>',
    );

    const strippedEmpty = db
      .prepare('SELECT summary, content FROM articles WHERE id = ?')
      .get('article-script-only-escaped') as {
      summary: string;
      content: string;
    };
    expect(strippedEmpty.content).not.toContain('onlyscriptleak');
    expect(strippedEmpty.content).not.toContain('&lt;script&gt;');

    expect(
      searchArticles({ query: 'Pin', sort: 'relevance' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-legacy-escaped']);
    expect(
      searchArticles({
        query: 'forbiddenpayload',
        sort: 'relevance',
      }).articles,
    ).toEqual([]);
    expect(
      searchArticles({
        query: 'onlyscriptleak',
        sort: 'relevance',
      }).articles,
    ).toEqual([]);
    expect(
      searchArticles({ query: 'Vec String', sort: 'relevance' }).articles.map(
        (a) => a.id,
      ),
    ).toEqual(['article-raw-generics']);

    // Only genuinely unwrapped unanalyzed rows mark AI metadata pending and enter ranking_refresh_queue;
    // unchanged angle-bracket articles stay ready and skip the ranking refresh queue.
    const aiStatuses = db
      .prepare(
        'SELECT article_id, analysis_status FROM article_ai_metadata ORDER BY article_id ASC',
      )
      .all();
    expect(aiStatuses).toEqual([
      { article_id: 'article-hidden-escaped', analysis_status: 'pending' },
      { article_id: 'article-legacy-escaped', analysis_status: 'pending' },
      { article_id: 'article-quantum', analysis_status: 'completed' },
      { article_id: 'article-raw-generics', analysis_status: 'ready' },
    ]);
    expect(
      db
        .prepare('SELECT summary FROM article_ai_metadata WHERE article_id = ?')
        .pluck()
        .get('article-raw-generics'),
    ).toBe('Rust Vec<String> ownership summary');
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue ORDER BY article_id ASC',
        )
        .pluck()
        .all(),
    ).toEqual(['article-legacy-escaped', 'article-script-only-escaped']);

    // Simulate worker processing, then close and reopen DB for second startup verification
    db.prepare(
      "UPDATE article_ai_metadata SET analysis_status = 'completed', summary = '', processed_at = ?",
    ).run(now);
    db.prepare('DELETE FROM ranking_refresh_queue').run();
    const mapBeforeRestart = db
      .prepare(
        'SELECT fts_rowid, article_id FROM article_search_map ORDER BY fts_rowid ASC',
      )
      .all();
    const appliedAtBeforeRestart = db
      .prepare(
        'SELECT version, applied_at FROM schema_migrations ORDER BY version ASC',
      )
      .all();

    closeDb();
    initializeDatabase();
    db = getDb();

    expect(db.pragma('recursive_triggers', { simple: true })).toBe(1);
    expect(
      db
        .prepare(
          'SELECT version, applied_at FROM schema_migrations ORDER BY version ASC',
        )
        .all(),
    ).toEqual(appliedAtBeforeRestart);
    expect(
      db
        .prepare(
          'SELECT fts_rowid, article_id FROM article_search_map ORDER BY fts_rowid ASC',
        )
        .all(),
    ).toEqual(mapBeforeRestart);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM article_ai_metadata WHERE analysis_status != 'completed'",
        )
        .pluck()
        .get(),
    ).toBe(0);
    expect(
      db.prepare('SELECT COUNT(*) FROM ranking_refresh_queue').pluck().get(),
    ).toBe(0);
    db.prepare('DELETE FROM schema_migrations WHERE version = 17').run();
    db.prepare('DELETE FROM articles WHERE id IN (?, ?, ?, ?)').run(
      'article-legacy-escaped',
      'article-raw-generics',
      'article-hidden-escaped',
      'article-script-only-escaped',
    );

    // Also verify conditional v17 `body_origin` refresh during v18 + second startup on an isolated DB copy
    const { copyFileSync, mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    db.pragma('wal_checkpoint(TRUNCATE)');
    const v17Dir = mkdtempSync(join(tmpdir(), 'feed-me-maybe-v17-v18-'));
    const v17DbPath = join(v17Dir, 'upgrade.db');
    copyFileSync(testDb.dbPath, v17DbPath);
    const savedDbUrl = process.env.DATABASE_URL;
    try {
      closeDb();
      process.env.DATABASE_URL = v17DbPath;
      let v17Db = getDb();
      v17Db.exec(`
        DROP TRIGGER IF EXISTS articles_search_after_insert;
        DROP TRIGGER IF EXISTS articles_search_after_delete;
        DROP TRIGGER IF EXISTS articles_search_after_update;
        DROP TRIGGER IF EXISTS feeds_search_after_update;
        DROP TABLE IF EXISTS article_search;
        DROP TABLE IF EXISTS article_search_map;
        DELETE FROM schema_migrations WHERE version IN (18, 19);
        INSERT OR REPLACE INTO schema_migrations (version, name, applied_at)
        VALUES (17, 'article_body_origin_provenance', ${now - 1_000});
      `);
      v17Db
        .prepare(
          `INSERT INTO articles
            (id, feed_id, url, title, summary, content, body_origin, published_at, fetched_at, created_at, updated_at)
           VALUES
            ('v17-teaser-wrapped', 'feed-science', 'https://example.com/v17-teaser', 'Teaser Wrapped',
             '<p>Short teaser</p>', '&lt;div class="entry"&gt;&lt;p&gt;Short teaser&lt;/p&gt;&lt;/div&gt;', 'full', ?, ?, ?, ?),
            ('v17-empty-wrapped', 'feed-science', 'https://example.com/v17-empty', 'Empty Wrapped',
             '&lt;section&gt;&lt;script&gt;bad()&lt;/script&gt;&lt;/section&gt;', '&lt;section&gt;&lt;script&gt;bad()&lt;/script&gt;&lt;/section&gt;', 'full', ?, ?, ?, ?),
            ('v17-crawled-wrapped', 'feed-science', 'https://example.com/v17-crawled', 'Crawled Wrapped',
             '<p>Short teaser</p>', '&lt;div class="entry"&gt;&lt;p&gt;Short teaser&lt;/p&gt;&lt;/div&gt;', 'crawled', ?, ?, ?, ?)`,
        )
        .run(now, now, now, now, now, now, now, now, now, now, now, now);

      initializeDatabase();
      closeDb();
      initializeDatabase();
      v17Db = getDb();

      expect(
        v17Db
          .prepare(
            "SELECT id, summary, content, body_origin FROM articles WHERE id IN ('v17-teaser-wrapped', 'v17-empty-wrapped', 'v17-crawled-wrapped') ORDER BY id ASC",
          )
          .all(),
      ).toEqual([
        {
          id: 'v17-crawled-wrapped',
          summary: '<p>Short teaser</p>',
          content: '<div><p>Short teaser</p></div>',
          body_origin: 'crawled',
        },
        {
          id: 'v17-empty-wrapped',
          summary: '',
          content: '',
          body_origin: 'empty',
        },
        {
          id: 'v17-teaser-wrapped',
          summary: '<p>Short teaser</p>',
          content: '<div><p>Short teaser</p></div>',
          body_origin: 'summary',
        },
      ]);
    } finally {
      closeDb();
      process.env.DATABASE_URL = savedDbUrl;
      db = getDb();
      rmSync(v17Dir, { recursive: true, force: true });
    }

    // Trigger rowid churn via DELETE + INSERT OR REPLACE + VACUUM
    db.prepare('DELETE FROM articles WHERE id = ?').run('article-rejected');
    db.prepare(
      `INSERT OR REPLACE INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 0, 0, 88, 88, ?, ?)`,
    ).run(
      'article-quantum',
      'feed-science',
      'https://example.com/quantum',
      'Quantum computing breakthrough revised',
      'Ada Lovelace',
      'Updated quantum processor summary after replace.',
      'Researchers explain the revised quantum error correction result.',
      '["research"]',
      now - 900,
      now - 900,
      now,
      now,
    );
    db.exec('VACUUM');

    const ftsRes = searchArticles({ query: 'quantum', sort: 'relevance' });
    expect(ftsRes.articles.map((a) => a.id)).toEqual([
      'article-quantum',
      'article-legacy-read',
    ]);
    expect(ftsRes.articles[0]?.titleHighlight).toContain(
      '<mark>Quantum</mark>',
    );

    // Legacy read=1 row with read_at=NULL sorts via COALESCE(read_at, updated_at, fetched_at)
    // between newer read_at rows and older read_at rows across online search, /history, and offline snapshots
    const { listHistoryArticles } = await import('./history');
    const { searchCachedArticles } = await import('#lib/search-query.ts');
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, author, summary, content, categories,
         published_at, fetched_at, read, read_at, saved, hidden, thumbs_down,
         heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, 0, 0, 74, 74, ?, ?)`,
    ).run(
      'article-newer-read',
      'feed-science',
      'https://example.com/newer-read',
      'Recent quantum recap',
      'Richard Feynman',
      'Read after the legacy row.',
      'Path integral formulation notes.',
      '["physics"]',
      now - 10_000,
      now - 10_000,
      now - 50,
      now - 10_000,
      now - 50,
    );

    const readRes = searchArticles({ query: 'is:read', sort: 'recent' });
    expect(readRes.articles.map((a) => a.id)).toEqual([
      'article-newer-read',
      'article-legacy-read',
      'article-climate',
    ]);
    expect(listHistoryArticles().articles.map((a) => a.id)).toEqual([
      'article-newer-read',
      'article-legacy-read',
      'article-climate',
    ]);

    const offlineSnapshot = (
      db
        .prepare(
          `SELECT a.id, a.feed_id, a.url, a.title, a.author, a.summary, a.content,
                  a.categories, a.published_at, a.fetched_at, a.updated_at,
                  a.read, a.read_at, a.saved, a.hidden, a.thumbs_down, a.rejected,
                  f.title AS feed_title, f.url AS feed_url, f.site_url AS feed_site_url,
                  f.category AS feed_category, f.enabled AS feed_enabled
           FROM articles a
           JOIN feeds f ON f.id = a.feed_id`,
        )
        .all() as Array<Record<string, unknown>>
    ).map((row) => ({
      ...row,
      id: String(row.id),
      title: String(row.title),
      url: String(row.url),
      feed_enabled: Number(row.feed_enabled) === 1,
      read: Number(row.read) === 1,
      saved: Number(row.saved) === 1,
      hidden: Number(row.hidden) === 1,
      thumbs_down: Number(row.thumbs_down) === 1,
      rejected: Number(row.rejected) === 1,
      // Simulate IndexedDB cache write timestamp much newer than all read timestamps
      updatedAt: now + 60_000,
    }));

    expect(
      searchCachedArticles(offlineSnapshot, {
        query: 'is:read',
        sort: 'recent',
        now,
      }).articles.map((a) => a.id),
    ).toEqual(['article-newer-read', 'article-legacy-read', 'article-climate']);
  });
});
