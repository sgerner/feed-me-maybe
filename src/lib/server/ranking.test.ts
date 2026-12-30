import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { ReaderQueue } from '#lib/reader-queue.ts';
import {
  createTestDb,
  insertTestFeed,
  insertTestArticle,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';

describe('ranking recency boost for undated articles', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-ranking-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('only awards freshness to plausible publication dates at the ranking snapshot', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { rankingScoreExpression } = await import('./ranking');
    const now = 1_750_000_000_000;
    const day = 86_400_000;
    const score = getDb().prepare(`
      SELECT ${rankingScoreExpression('a', now + 999)} AS score
        FROM (SELECT 0 AS combined_score, 50 AS heuristic_score,
          ? AS published_at, ? AS fetched_at) a
    `);
    const results = [
      [now + 300_000, now, 58],
      [now + 300_001, now - 45 * day, 49],
      [now + 900 * day, now - 900 * day, 40],
      [null, now, 50],
      [null, now - 90 * day, 48],
      [now - day, now, 58 - 1 / 45],
      [now - day - 1, now, 54 - (day + 1) / day / 45],
    ] as const;
    for (const [published, fetched, expected] of results) {
      const row = score.get(published, fetched) as { score: number };
      expect(row.score).toBeCloseTo(expected, 9);
    }
  });

  it('gives zero recency boost when published_at is null so fresh dated stories outrank undated archives', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { queryGlobalArticlePage } = await import('./ranking');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-a', 'https://a.example/rss', 'Feed A', now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-b', 'https://b.example/rss', 'Feed B', now, now);

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, heuristic_score, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 50, ?, ?, ?, ?)`,
    ).run(
      'undated-archive',
      'feed-a',
      'https://a.example/archive',
      'Undated Archive',
      null,
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, heuristic_score, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 50, ?, ?, ?, ?)`,
    ).run(
      'fresh-dated',
      'feed-b',
      'https://b.example/fresh',
      'Fresh Dated',
      now - 60_000,
      now - 60_000,
      now,
      now,
    );

    const { articles: ranked } = queryGlobalArticlePage<{ id: string }>(db, {
      snapshotAt: now,
      limit: 10,
    });
    expect(ranked.map((row) => row.id)).toEqual([
      'fresh-dated',
      'undated-archive',
    ]);

    const { articles: newest } = queryGlobalArticlePage<{ id: string }>(db, {
      sort: 'newest',
      snapshotAt: now,
      limit: 10,
    });
    expect(newest.map((row) => row.id)).toEqual([
      'undated-archive',
      'fresh-dated',
    ]);

    const { articles: oldest } = queryGlobalArticlePage<{ id: string }>(db, {
      sort: 'oldest',
      snapshotAt: now,
      limit: 10,
    });
    expect(oldest.map((row) => row.id)).toEqual([
      'fresh-dated',
      'undated-archive',
    ]);
  });

  function seedSyndicatedNews() {
    const db = testDb.db;
    const now = Date.now() - 10_000;
    for (const id of ['paper', 'wire', 'peer']) insertTestFeed(db, { id, now });
    for (const [id, feedId, score] of [
      ['original', 'paper', 96],
      ['syndicated', 'wire', 95],
      ['exclusive', 'wire', 90],
      ['other', 'peer', 89],
      ['follow-up', 'wire', 88],
    ] as const) {
      insertTestArticle(db, {
        id,
        feedId,
        title: id,
        now,
        heuristicScore: score,
        externalUrl:
          id === 'syndicated'
            ? 'https://example.com/original?utm_source=wire'
            : '',
      });
    }
    return db;
  }

  it('charges a feed slot only for a displayed story across pages, live updates and reader navigation', async () => {
    const db = seedSyndicatedNews();
    const {
      queryGlobalArticlePage,
      queryGlobalArticleRankingByIds,
      buildGlobalStreamFilter,
    } = await import('./ranking');
    const { resolveStreamNeighbors } = await import('./reader-neighbors');
    const expected = ['original', 'exclusive', 'other', 'follow-up'];
    const page = queryGlobalArticlePage<{
      id: string;
      clusterMembers?: Array<{ id: string }>;
    }>(db, { limit: 2 });
    expect(page.articles.map((a) => a.id)).toEqual(expected.slice(0, 2));
    expect(page.articles[0]?.clusterMembers?.map((a) => a.id)).toEqual([
      'syndicated',
    ]);
    expect(
      queryGlobalArticlePage<{ id: string }>(db, {
        limit: 2,
        cursor: page.nextCursor!,
      }).articles.map((a) => a.id),
    ).toEqual(expected.slice(2));

    const filter = buildGlobalStreamFilter();
    const updated = queryGlobalArticleRankingByIds(
      db,
      filter.whereClause,
      filter.params,
      ['other', 'exclusive'],
    ) as { id: string }[];
    expect(updated.map((a) => a.id)).toEqual(['exclusive', 'other']);
    const copies = queryGlobalArticleRankingByIds(
      db,
      filter.whereClause,
      filter.params,
      ['syndicated', 'exclusive', 'original'],
    ) as { id: string }[];
    expect(copies.map((a) => a.id)).toEqual([
      'original',
      'syndicated',
      'exclusive',
    ]);
    for (const [i, id] of expected.entries()) {
      const feed_id =
        id === 'original' ? 'paper' : id === 'other' ? 'peer' : 'wire';
      expect(
        resolveStreamNeighbors(db, { id, feed_id }, '/?sort=ranked').neighbors,
      ).toEqual({
        previous: expected[i - 1] ?? null,
        next: expected[i + 1] ?? null,
      });
    }
  });

  it.each([true, false])(
    'navigates from a secondary copy at the listed story position with hide-on-open %s',
    async (hide) => {
      const db = seedSyndicatedNews();
      const { resolveStreamNeighbors } = await import('./reader-neighbors');
      const { applyArticleState } = await import('./article-state');
      db.prepare(
        "UPDATE articles SET heuristic_score = 65 WHERE id = 'syndicated'",
      ).run();
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', ?, ?)",
      ).run(String(hide), Date.now());
      const neighbors = () =>
        resolveStreamNeighbors(
          db,
          { id: 'syndicated', feed_id: 'wire' },
          '/?sort=ranked',
        ).neighbors;
      const initial = neighbors();
      applyArticleState({ action: 'open', articleIds: ['syndicated'] });
      const after = neighbors();
      expect([initial, after]).toEqual([
        { previous: null, next: 'exclusive' },
        { previous: null, next: 'exclusive' },
      ]);
    },
  );

  it('does not repeat a read leader on an unread continuation with a legacy score cursor', async () => {
    const db = seedSyndicatedNews();
    const { queryGlobalArticlePage, decodeArticleCursor } =
      await import('./ranking');
    const { applyArticleState } = await import('./article-state');
    const first = queryGlobalArticlePage<{ id: string }>(db, {
      limit: 1,
      unreadOnly: true,
    });
    const cursor = decodeArticleCursor(first.nextCursor!, 'ranked');
    delete cursor.shId;
    applyArticleState({ action: 'read', articleIds: ['original'] });
    db.prepare(
      "UPDATE articles SET heuristic_score = 40, combined_score = 0 WHERE id = 'original'",
    ).run();
    const next = queryGlobalArticlePage<{ id: string }>(db, {
      limit: 10,
      unreadOnly: true,
      cursor,
    });
    // The legacy cursor has no score history, so later feedback can still
    // reorder the rest of the list.
    expect(next.articles.map((a) => a.id).sort()).toEqual([
      'exclusive',
      'follow-up',
      'other',
    ]);
  });

  it.each(['newest', 'oldest', 'ranked'] as const)(
    'groups equivalent URL spellings in %s order without merging significant queries',
    async (sort) => {
      const db = testDb.db;
      const { queryGlobalArticlePage } = await import('./ranking');
      const now = Date.now();
      const feedId = insertTestFeed(db);
      const second = insertTestFeed(db);
      insertTestArticle(db, {
        id: 'a',
        feedId,
        now: now - 1000,
        url: 'https://EXAMPLE.com:443/feed/../Story?x=1&utm_source=wire',
      });
      insertTestArticle(db, {
        id: 'b',
        feedId: second,
        now,
        url: 'https://example.com/Story?x=1#heading',
      });
      insertTestArticle(db, {
        id: 'c',
        feedId,
        now: now - 2000,
        url: 'https://example.com/Story?x=2',
      });
      const rows = queryGlobalArticlePage<{
        id: string;
        clusterMembers?: { id: string }[];
      }>(db, { sort }).articles;
      expect(rows.map((row) => row.id).sort()).toEqual(['b', 'c']);
      expect(
        rows
          .find((row) => row.id === 'b')
          ?.clusterMembers?.map((row) => row.id),
      ).toEqual(['a']);
    },
  );

  it('excludes ineligible targeted IDs without re-parsing story URLs', async () => {
    const db = seedSyndicatedNews();
    const { queryGlobalArticleRankingByIds, buildGlobalStreamFilter } =
      await import('./ranking');
    const { resolveCanonicalStoryUrl } = await import('./source-url');
    const { registerDbFunctions } = await import('./db');
    const outside = insertTestFeed(db, { category: 'Private' });
    db.prepare("UPDATE feeds SET category = 'Tech' WHERE id != ?").run(outside);
    insertTestArticle(db, { feedId: outside, id: 'low', heuristicScore: 1 });
    const filter = buildGlobalStreamFilter({ category: 'Tech' });
    const canonical = vi.fn((url: string, externalUrl: string) =>
      resolveCanonicalStoryUrl({ url, external_url: externalUrl }),
    );
    db.function('canonical_story_url', { deterministic: true }, canonical);
    try {
      const rows = queryGlobalArticleRankingByIds(
        db,
        filter.whereClause,
        filter.params,
        ['original', 'syndicated', 'low'],
      ) as { id: string }[];
      expect(rows.map((row) => row.id)).toEqual(['original', 'syndicated']);
      expect(canonical).not.toHaveBeenCalled();
    } finally {
      registerDbFunctions(db);
    }
  });

  it('matches full story scores on targeted refreshes across ties, read partitions and visibility filters', async () => {
    const {
      buildRequestedStoryScoresCte,
      buildRankedStoryClustersCte,
      buildGlobalStreamFilter,
    } = await import('./ranking');
    const { db } = testDb;
    const now = 1_830_000_000_000;
    const day = 86_400_000;
    const ids: string[] = [];
    db.transaction(() => {
      for (let f = 0; f < 8; f++) {
        const feedId = insertTestFeed(db, {
          category: f % 2 ? 'Local' : 'Science',
          enabled: f !== 7,
          now,
        });
        for (let n = 0; n < 56; n++) {
          const i = n * 8 + f;
          const id = 'entry-' + i;
          const score = 60 + ((7 * n + 3 * f) % 13);
          const copy = n % 4 === 1 && f > 0;
          insertTestArticle(db, {
            id,
            feedId,
            now,
            read: i % 7 === 0,
            hidden: i % 19 === 0,
            thumbsDown: i % 23 === 0,
            clearedAt: i % 29 === 0 ? now - 10 : null,
            url: 'https://example.net/' + i + '?ref=source',
            externalUrl: copy ? 'https://example.net/' + (i - 1) + '#copy' : '',
            publishedAt: i % 13 === 0 ? null : now - (n % 9) * day,
            heuristicScore: score,
            combinedScore: i % 3 === 0 ? 67.33 : 0,
          });
          if (n % 5 === 0 || n === 1) ids.push(id);
        }
      }
      db.prepare('UPDATE articles SET snoozed_until=? WHERE id IN (?,?)').run(
        now + day,
        'entry-10',
        'entry-11',
      );
      db.exec('ANALYZE');
    })();
    const batch = JSON.stringify([...ids, 'missing', ids[0]]);
    for (const category of [undefined, 'Science'])
      for (const unreadOnly of [true, false]) {
        const { whereClause, params } = buildGlobalStreamFilter({
          category,
          unreadOnly,
          snapshotAt: now,
        });
        const scoped = `WITH ${buildRequestedStoryScoresCte(whereClause, now)}
        SELECT id,cluster_rank,leader_id,effective_score,effective_ts FROM requested_scores ORDER BY id`;
        const actual = db.prepare(scoped).all(batch, ...params);
        const expected = db
          .prepare(
            `
        WITH ${buildRankedStoryClustersCte(whereClause, { referenceTimeMs: now })}
        SELECT c.id,c.cluster_rank,p.id AS leader_id,p.effective_score,p.effective_ts FROM clustered c
        JOIN ranked_stories p ON p.cluster_key=c.cluster_key
        WHERE c.id IN (SELECT value FROM json_each(?)) ORDER BY c.id`,
          )
          .all(...params, batch);
        expect(expected.length).toBeGreaterThan(16);
        expect(actual).toEqual(expected);
        const plan = db
          .prepare('EXPLAIN QUERY PLAN ' + scoped)
          .all(batch, ...params) as { detail: string }[];
        const details = plan.map((r) => r.detail).join('\n');
        expect(details).toContain('idx_articles_canonical_url');
        expect(details).toMatch(
          /SEARCH a USING INDEX idx_articles_feed_visible_rank \(feed_id=\? AND read=\?/,
        );
      }
  });

  it('produces the full story order, alternate links and cursor cutoffs after first-page pruning', async () => {
    const {
      buildRankedStoryClustersCte,
      buildGlobalStreamFilter,
      queryGlobalArticlePage,
      decodeArticleCursor,
    } = await import('./ranking');
    const { db } = testDb;
    const now = 1_830_000_000_000;
    const day = 86_400_000;
    db.transaction(() => {
      for (let f = 0; f < 15; f++) {
        const feedId = insertTestFeed(db, {
          category: f % 2 ? 'Science' : 'Local',
          enabled: f !== 14,
          now,
        });
        for (let n = 0; n < 90; n++) {
          const id = `item-${f}-${n}`;
          const i = n * 15 + f;
          insertTestArticle(db, {
            id,
            feedId,
            now,
            fetchedAt: i % 59 ? now : now + 1,
            read: i % 7 === 0,
            saved: i % 13 === 0,
            hidden: i % 23 === 0,
            rejected: i % 43 === 0,
            thumbsDown: i % 31 === 0,
            clearedAt: i % 41 === 0 ? now - 1 : null,
            externalUrl:
              n % 4 === 1 && f > 0
                ? `https://example.com/item-0-${n}#copy`
                : '',
            publishedAt:
              i % 11 === 0
                ? null
                : i % 19 === 0
                  ? now + day
                  : now - (n % 8) * day,
            heuristicScore: f === 0 ? 92 : 65 + ((i * 7) % 21),
            combinedScore: n % 4 === 1 && f > 0 ? 2 : i % 9 ? 0 : 85.5,
          });
        }
      }
      db.prepare('UPDATE articles SET snoozed_until=? WHERE id IN (?,?)').run(
        now + day,
        'item-0-8',
        'item-2-1',
      );
    })();

    for (const category of [undefined, 'Science']) {
      if (category) db.exec('ANALYZE');
      for (const unreadOnly of [false, true]) {
        const filter = { category, unreadOnly, snapshotAt: now };
        const { whereClause, params } = buildGlobalStreamFilter(filter);
        const full = db
          .prepare(
            `
          WITH ${buildRankedStoryClustersCte(whereClause, { referenceTimeMs: now })}
          SELECT p.id, p.effective_score AS score, p.effective_ts AS timestamp,
            (SELECT json_group_array(c.id ORDER BY c.cluster_rank) FROM clustered c
             WHERE c.cluster_key = p.cluster_key AND c.id <> p.id) AS copies
          FROM ranked_stories p
          ORDER BY score DESC, timestamp DESC, p.id DESC LIMIT 201
        `,
          )
          .all(...params) as {
          id: string;
          score: number;
          timestamp: number;
          copies: string;
        }[];
        for (const limit of [1, 7, 25, 200]) {
          const page = queryGlobalArticlePage<{
            id: string;
            clusterMembers?: { id: string }[];
          }>(db, { ...filter, sort: 'ranked', limit });
          expect(
            page.articles.map((row) => [
              row.id,
              row.clusterMembers?.map((m) => m.id) ?? [],
            ]),
          ).toEqual(
            full.slice(0, limit).map((row) => [row.id, JSON.parse(row.copies)]),
          );
          expect(page.hasMore).toBe(full.length > limit);
          const { id, score, timestamp } = full[limit - 1];
          expect(
            decodeArticleCursor(page.nextCursor!, 'ranked', 'live'),
          ).toMatchObject({
            id,
            score,
            timestamp,
          });
        }
      }
    }
  });

  it('keeps a fresh winner when copies outside the score sample change the leading feeds', async () => {
    const {
      queryGlobalArticlePage,
      decodeArticleCursor,
      buildGlobalStreamFilter,
    } = await import('./ranking');
    const { db } = testDb;
    const now = 1_830_000_000_000;
    const paper = insertTestFeed(db, { now });
    // Keep statistics from before the other feeds arrived. A feed-first
    // plan would now repeat the same article index scans for each feed.
    db.exec('ANALYZE feeds');
    const other = insertTestFeed(db, { now });

    // Two high-base copies appear to lead different feeds. In the full
    // ranking the fresher copies lead both stories in the same feed.
    for (const id of ['a', 'b']) {
      insertTestArticle(db, {
        id: 'wire-' + id,
        feedId: insertTestFeed(db, { now }),
        heuristicScore: 99.5,
        publishedAt: null,
        now,
      });
      insertTestArticle(db, {
        id: 'paper-' + id,
        feedId: paper,
        externalUrl: 'https://example.com/wire-' + id,
        heuristicScore: 92,
        now,
      });
    }
    for (let i = 0; i < 110; i++) {
      insertTestArticle(db, {
        id: 'archive-' + i,
        feedId: paper,
        heuristicScore: Math.max(96, 99 - i),
        publishedAt: null,
        now,
      });
    }
    insertTestArticle(db, {
      id: 'late',
      feedId: other,
      heuristicScore: 90,
      now,
    });
    insertTestArticle(db, {
      id: 'weak',
      feedId: paper,
      externalUrl: 'https://example.com/late',
      heuristicScore: 1,
      now,
    });

    const options = { limit: 2, snapshotAt: now, unreadOnly: true };
    const prepare = vi.spyOn(db, 'prepare');
    try {
      const page = queryGlobalArticlePage<{
        id: string;
        clusterMembers?: { id: string }[];
      }>(db, options);
      const queries = prepare.mock.calls.map(([sql]) => String(sql));
      const plan = (fragment: string, ...params: unknown[]) => {
        const query = queries.find((sql) => sql.includes(fragment));
        expect(query).toBeDefined();
        const rows = db
          .prepare('EXPLAIN QUERY PLAN ' + query)
          .all(...params) as { detail: string }[];
        return rows.map((row) => row.detail).join(' | ');
      };
      const { params } = buildGlobalStreamFilter(options);
      const sample = plan('WITH sample AS', 96, ...params, 12, 2);
      expect(sample).toContain('SCAN a USING INDEX idx_articles_visible_rank');
      expect(sample).toMatch(
        /SEARCH a USING INTEGER PRIMARY KEY .*SEARCH f USING INDEX/,
      );
      // The third singleton scores 97 - 5. A maximum boost of 8 keeps base scores down to 84.
      expect(plan('ORDER BY rank_score DESC,', 84, 92, ...params)).toMatch(
        /SEARCH a USING INDEX idx_articles_visible_rank .*SEARCH f USING INDEX/,
      );
      expect(
        plan('WITH story_candidates AS', ...params, '["paper-b","late"]', 3, 0),
      ).toMatch(
        /SEARCH a USING INDEX idx_articles_canonical_url .*SEARCH f USING INDEX/,
      );
      expect(page.articles.map((a) => a.id)).toEqual(['paper-b', 'late']);
      expect(
        page.articles.map((a) => a.clusterMembers?.map((m) => m.id)),
      ).toEqual([['wire-b'], ['weak']]);
      expect(decodeArticleCursor(page.nextCursor!, 'ranked')).toMatchObject({
        id: 'late',
        score: 98,
      });
      const next = queryGlobalArticlePage(db, {
        limit: 2,
        cursor: page.nextCursor!,
        unreadOnly: true,
      });
      expect(next.articles.map((a) => a.id)).toEqual(['paper-a', 'archive-0']);
    } finally {
      prepare.mockRestore();
      db.exec('ANALYZE feeds');
    }
  });

  it('preserves a late feed winner and its weak copies across a long raw-score tie', async () => {
    const { queryGlobalArticlePage } = await import('./ranking');
    const { db } = testDb;
    const now = 1_830_000_000_000;
    const same = insertTestFeed(db, { now });
    const other = insertTestFeed(db, { now });
    for (let i = 0; i < 500; i++) {
      insertTestArticle(db, {
        id: 'flood-' + String(i).padStart(3, '0'),
        feedId: same,
        now,
        heuristicScore: 90,
      });
    }
    insertTestArticle(db, {
      id: 'late',
      feedId: other,
      now,
      heuristicScore: 89,
    });
    insertTestArticle(db, {
      id: 'copy',
      feedId: same,
      now,
      heuristicScore: 1,
      externalUrl: 'https://example.com/late',
    });
    db.transaction(() => {
      const page = queryGlobalArticlePage<{
        id: string;
        clusterMembers?: { id: string }[];
      }>(db, {
        sort: 'ranked',
        limit: 10,
        snapshotAt: now,
      });
      expect(page.articles.slice(0, 3).map((row) => row.id)).toEqual([
        'flood-499',
        'late',
        'flood-498',
      ]);
      expect(page.articles[1].clusterMembers?.map((m) => m.id)).toEqual([
        'copy',
      ]);
      expect(db.inTransaction).toBe(true);
    })();
    expect(db.inTransaction).toBe(false);
  });

  it('filters newly snoozed alternate links out of a retained story', async () => {
    const db = seedSyndicatedNews();
    const { queryGlobalArticlePage } = await import('./ranking');
    const { applyArticleState } = await import('./article-state');
    const feedId = insertTestFeed(db);
    insertTestArticle(db, {
      id: 'lead',
      feedId,
      heuristicScore: 100,
      now: Date.now() - 5_000,
    });
    const first = queryGlobalArticlePage<{ id: string }>(db, { limit: 1 });
    expect(first.articles[0]?.id).toBe('lead');
    applyArticleState({
      action: 'snooze',
      articleIds: ['syndicated'],
      snoozedUntil: Date.now() + 3_600_000,
    });
    const more = queryGlobalArticlePage<{
      id: string;
      clusterMembers?: unknown[];
    }>(db, { limit: 10, cursor: first.nextCursor! });
    expect(more.articles.map((a) => a.id)).toEqual([
      'original',
      'exclusive',
      'other',
      'follow-up',
    ]);
    expect(more.articles[0]?.clusterMembers).toBeUndefined();
  });

  it('does not repeat a story through a second feed after its page-one lead is snoozed', async () => {
    const db = seedSyndicatedNews();
    const { queryGlobalArticlePage } = await import('./ranking');
    const { applyArticleState } = await import('./article-state');
    const first = queryGlobalArticlePage<{ id: string }>(db, { limit: 1 });
    expect(first.articles[0]?.id).toBe('original');
    applyArticleState({
      action: 'snooze',
      articleIds: ['original'],
      snoozedUntil: Date.now() + 3_600_000,
    });
    const next = queryGlobalArticlePage<{ id: string }>(db, {
      limit: 10,
      cursor: first.nextCursor!,
    });
    expect(next.articles.map((a) => a.id)).toEqual([
      'exclusive',
      'other',
      'follow-up',
    ]);
    // A fresh snapshot still has access to the other source.
    const fresh = queryGlobalArticlePage<{ id: string }>(db, { limit: 1 });
    expect(fresh.articles[0]?.id).toBe('syndicated');
  });

  it('keeps feed diversity ranking aligned across global lists, live ID batches, inbox loader, and offline snapshots', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      buildGlobalStreamFilter,
      queryGlobalArticlePage,
      queryGlobalArticleRankingByIds,
    } = await import('./ranking');
    const { ARTICLE_SORT_OPTIONS, parseArticleSort } =
      await import('#lib/constants/article-sort.ts');
    const { GET: getOfflineArticles } =
      await import('../../routes/api/offline/articles/+server');

    expect(ARTICLE_SORT_OPTIONS.map((opt) => opt.value)).toEqual([
      'ranked',
      'newest',
      'oldest',
    ]);
    expect(parseArticleSort('latest')).toBe('newest');
    expect(parseArticleSort('oldest')).toBe('oldest');
    expect(parseArticleSort('unknown')).toBe('ranked');

    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run('feed-a', 'https://a.example/rss', 'Feed A', 'Tech', now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run('feed-b', 'https://b.example/rss', 'Feed B', 'Tech', now, now);

    const seedUnread = (id: string, feedId: string, score: number) => {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, content, heuristic_score, published_at, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        id,
        `Body for ${id}`,
        score,
        now - 1_000,
        now - 1_000,
        now,
        now,
      );
    };

    seedUnread('a-1', 'feed-a', 90);
    seedUnread('a-2', 'feed-a', 89);
    seedUnread('a-3', 'feed-a', 88);
    seedUnread('b-1', 'feed-b', 88);

    const expectedOrder = ['a-1', 'b-1', 'a-2', 'a-3'];
    const { whereClause, params } = buildGlobalStreamFilter({
      category: 'Tech',
      unreadOnly: true,
      snapshotAt: now,
    });

    const { articles: paged } = queryGlobalArticlePage<{ id: string }>(db, {
      category: 'Tech',
      unreadOnly: true,
      sort: 'ranked',
      snapshotAt: now,
      limit: 10,
    });
    expect(paged.map((row) => row.id)).toEqual(expectedOrder);

    const byIds = queryGlobalArticleRankingByIds(
      db,
      whereClause,
      params,
      ['a-3', 'b-1', 'a-1', 'a-2'],
      'ranked',
    ) as Array<{ id: string }>;
    expect(byIds.map((row) => row.id)).toEqual(expectedOrder);

    const offlineRes = await getOfflineArticles({
      locals: { sessionId: 'sess' },
    } as never);
    const offlineJson = (await offlineRes.json()) as {
      articles: Array<{ id: string; offline_rank_score: number }>;
    };
    expect(offlineJson.articles.map((row) => row.id)).toEqual(expectedOrder);
    expect(offlineJson.articles[0].offline_rank_score).toBeGreaterThan(
      offlineJson.articles[1].offline_rank_score,
    );
  });

  it('preserves prolific feed_rank 6..10 across snapshot keyset cursors and matches full-corpus ranking and neighbors', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { ArticleCursorError, decodeArticleCursor, queryGlobalArticlePage } =
      await import('./ranking');
    const { resolveStreamNeighbors } = await import('./reader-neighbors');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('prolific', 'https://prolific.example/rss', 'Prolific', now, now);
    for (let f = 1; f <= 20; f += 1) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        `peer-${f}`,
        `https://peer-${f}.example/rss`,
        `Peer ${f}`,
        now,
        now,
      );
    }

    const insertScored = (
      id: string,
      feedId: string,
      score: number,
      offsetMs: number,
    ) => {
      const ts = now - offsetMs;
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, heuristic_score, published_at, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        id,
        score,
        ts,
        ts,
        now,
        now,
      );
    };

    for (let i = 1; i <= 10; i += 1) {
      insertScored(`prolific-${i}`, 'prolific', 101 - i, i * 1000);
    }
    for (let f = 1; f <= 20; f += 1) {
      insertScored(`peer-top-${f}`, `peer-${f}`, 85, (20 + f) * 1000);
    }
    for (let f = 1; f <= 5; f += 1) {
      insertScored(`peer-mid-${f}`, `peer-${f}`, 82.5, (50 + f) * 1000);
    }

    const { articles: fullCorpus } = queryGlobalArticlePage<{ id: string }>(
      db,
      {
        sort: 'ranked',
        snapshotAt: now,
        limit: 50,
      },
    );
    const fullIds = fullCorpus.map((r) => r.id);

    const page1 = queryGlobalArticlePage<{ id: string }>(db, {
      snapshotAt: now,
      limit: 25,
    });
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.articles.map((a) => a.id)).toEqual(fullIds.slice(0, 25));

    const page2 = queryGlobalArticlePage<{ id: string }>(db, {
      cursor: page1.nextCursor!,
      limit: 25,
    });
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();
    expect(page2.articles.map((a) => a.id)).toEqual(fullIds.slice(25));

    expect(page2.articles.map((a) => a.id)).toEqual([
      'prolific-6',
      'peer-mid-1',
      'peer-mid-2',
      'peer-mid-3',
      'peer-mid-4',
      'peer-mid-5',
      'prolific-7',
      'prolific-8',
      'prolific-9',
      'prolific-10',
    ]);

    const boundaryNeighbors = resolveStreamNeighbors(
      db,
      { id: page1.articles[24]!.id, feed_id: 'peer-20' },
      '/',
    );
    expect(boundaryNeighbors.neighbors.next).toBe('prolific-6');

    const fallbackPage2 = queryGlobalArticlePage<{ id: string }>(db, {
      snapshotAt: now,
      limit: 25,
      offset: 0,
      excludeIds: page1.articles.map((a) => a.id),
    });
    expect(fallbackPage2.articles.map((a) => a.id)).toEqual(
      page2.articles.map((a) => a.id),
    );

    expect(() => decodeArticleCursor('not valid base64!', 'ranked')).toThrow(
      ArticleCursorError,
    );
    expect(() => decodeArticleCursor(page1.nextCursor!, 'newest')).toThrow(
      ArticleCursorError,
    );
  });

  it('keeps initial unread diversity ranks for newly read stories while omitting read, hidden, and rejected stories from later pages', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('./interactions');
    const { queryGlobalArticlePage } = await import('./ranking');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?), (?, ?, ?, 1, ?, ?)',
    ).run(
      'prolific-u',
      'https://pu.example/rss',
      'Prolific Unread',
      now,
      now,
      'steady-u',
      'https://su.example/rss',
      'Steady Unread',
      now,
      now,
    );

    const seed = (
      id: string,
      feedId: string,
      score: number,
      offsetMs: number,
      read = 0,
    ) => {
      const ts = now - offsetMs;
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, read, heuristic_score, published_at, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        id,
        read,
        score,
        ts,
        ts,
        now,
        now,
      );
    };

    seed('pre-read-1', 'prolific-u', 100, 500, 1);

    for (let i = 1; i <= 5; i += 1) {
      seed(`u-${i}`, 'prolific-u', 96 - i, i * 1000);
    }
    seed('u-6', 'prolific-u', 82, 6000);

    seed('s-1', 'steady-u', 75, 7000);
    seed('s-2', 'steady-u', 74, 8000);
    seed('s-hidden', 'steady-u', 73, 8500);
    seed('s-rejected', 'steady-u', 72, 9000);

    const page1 = queryGlobalArticlePage<{ id: string }>(db, {
      unreadOnly: true,
      snapshotAt: now,
      limit: 5,
    });
    expect(page1.articles.map((a) => a.id)).toEqual([
      'u-1',
      'u-2',
      'u-3',
      'u-4',
      'u-5',
    ]);
    expect(page1.nextCursor).toBeTruthy();

    for (const id of ['u-1', 'u-2', 'u-3']) {
      db.prepare('UPDATE articles SET read = 1 WHERE id = ?').run(id);
    }
    recordInteraction('u-4', 'read');
    recordInteraction('u-5', 'read');
    recordInteraction('s-1', 'read');

    db.prepare('UPDATE articles SET hidden = 1 WHERE id = ?').run('s-hidden');
    db.prepare('UPDATE articles SET thumbs_down = 1 WHERE id = ?').run(
      's-rejected',
    );

    const page2 = queryGlobalArticlePage<{ id: string }>(db, {
      unreadOnly: true,
      cursor: page1.nextCursor!,
      limit: 5,
    });
    expect(page2.articles.map((a) => a.id)).toEqual(['s-2', 'u-6']);
    expect(page2.nextCursor).toBeNull();
  });

  it('paginates newest and oldest chronological global streams with keyset cursors across timestamp ties and validates GET /api/articles cursors', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encodeArticleCursor, queryGlobalArticlePage } =
      await import('./ranking');
    const { GET: getArticlesApi } =
      await import('../../routes/api/articles/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('chrono-feed', 'https://chrono.example/rss', 'Chrono', now, now);

    const entries = [
      { id: 'c-1', ts: now - 3000 },
      { id: 'c-2', ts: now - 2000 },
      { id: 'c-3', ts: now - 2000 },
      { id: 'c-4', ts: now - 1000 },
      { id: 'c-5', ts: now - 1000 },
    ];
    for (const entry of entries) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, published_at, fetched_at, created_at, updated_at)
         VALUES (?, 'chrono-feed', ?, ?, ?, ?, ?, ?)`,
      ).run(
        entry.id,
        `https://chrono.example/${entry.id}`,
        entry.id,
        entry.ts,
        entry.ts,
        now,
        now,
      );
    }

    for (const sort of ['newest', 'oldest'] as const) {
      const collected: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 5; guard += 1) {
        const page = queryGlobalArticlePage<{ id: string }>(db, {
          sort,
          snapshotAt: now,
          cursor,
          limit: 2,
        });
        collected.push(...page.articles.map((a) => a.id));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }

      expect(collected).toEqual(
        sort === 'newest'
          ? ['c-5', 'c-4', 'c-3', 'c-2', 'c-1']
          : ['c-1', 'c-2', 'c-3', 'c-4', 'c-5'],
      );
    }

    const validRankedCursor = encodeArticleCursor({
      sort: 'ranked',
      snapshotAt: now,
      score: 80,
      timestamp: now,
      id: 'c-5',
    });
    for (const badUrl of [
      'http://localhost/api/articles?cursor=not-valid-json!!!',
      `http://localhost/api/articles?sort=newest&cursor=${validRankedCursor}`,
      `http://localhost/api/articles?sort=invalid&cursor=${validRankedCursor}`,
      `http://localhost/api/articles?sort=ranked&snapshotAt=${now + 1000}&cursor=${validRankedCursor}`,
    ]) {
      const badRes = await getArticlesApi({
        locals: { sessionId: 'sess' },
        url: new URL(badUrl),
      } as never);
      expect(badRes.status).toBe(400);
    }
  });

  it('maintains monotonic cursor progression when article scores change between ranked pages', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { queryGlobalArticlePage } = await import('./ranking');
    const db = getDb();
    const now = Date.now();

    for (let i = 1; i <= 10; i += 1) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(`rf-${i}`, `https://rf-${i}.example/rss`, `RF ${i}`, now, now);
      const score = 100 - i * 5;
      const ts = now - i * 1000;
      db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, title, heuristic_score, combined_score, published_at, fetched_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `rk-${i}`,
        `rf-${i}`,
        `https://rf-${i}.example/a`,
        `Ranked ${i}`,
        score,
        score,
        ts,
        ts,
        now,
        now,
      );
    }

    const page1 = queryGlobalArticlePage<{ id: string }>(db, {
      sort: 'ranked',
      snapshotAt: now,
      limit: 4,
    });
    expect(page1.articles.map((a) => a.id)).toEqual([
      'rk-1',
      'rk-2',
      'rk-3',
      'rk-4',
    ]);
    expect(page1.nextCursor).toBeTruthy();

    // Between Page 1 and Page 2:
    // - `rk-2` drops from 90 to 62 (below `rk-4`'s cursor score 80)
    // - `rk-8` rises from 60 to 92 (above `rk-4`'s cursor score 80)
    db.prepare(
      'UPDATE articles SET combined_score = 62, heuristic_score = 62 WHERE id = ?',
    ).run('rk-2');
    db.prepare(
      'UPDATE articles SET combined_score = 92, heuristic_score = 92 WHERE id = ?',
    ).run('rk-8');

    const seen = new Set(page1.articles.map((a) => a.id));
    const unseenAcrossPages: string[] = [];
    let cursor = page1.nextCursor;
    let steps = 0;
    while (cursor && steps < 5) {
      steps += 1;
      const next = queryGlobalArticlePage<{ id: string }>(db, {
        sort: 'ranked',
        snapshotAt: now,
        cursor,
        limit: 4,
      });
      for (const item of next.articles) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          unseenAcrossPages.push(item.id);
        }
      }
      cursor = next.nextCursor;
    }

    expect(cursor).toBeNull();
    // Every non-boosted unseen item after cursor (`rk-5`, `rk-6`, `rk-7`, `rk-9`, `rk-10`) is visited in deterministic rank order without looping
    expect(unseenAcrossPages).toEqual([
      'rk-5',
      'rk-6',
      'rk-7',
      'rk-9',
      'rk-10',
    ]);
  });

  it('preserves Page 2 prolific diversity ranks after hiding or rejecting Page 1 items and supports Undo between pages', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, undoArticleState } =
      await import('./article-state');
    const { updateHeuristicScore } = await import('./preferences');
    const { queryGlobalArticlePage } = await import('./ranking');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('pro-hide', 'https://pro-hide.example/rss', 'Prolific', now, now);
    for (let f = 1; f <= 20; f += 1) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        `peer-h-${f}`,
        `https://peer-h-${f}.example/rss`,
        `Peer ${f}`,
        now,
        now,
      );
    }

    const insertScored = (
      id: string,
      feedId: string,
      aiScore: number,
      offsetMs: number,
    ) => {
      const ts = now - offsetMs;
      db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, title, heuristic_score, published_at, fetched_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 50, ?, ?, ?, ?)`,
      ).run(id, feedId, `https://example.com/${id}`, id, ts, ts, now, now);
      db.prepare(
        `INSERT INTO article_ai_metadata (
          id, article_id, analysis_status, ai_relevance_score, quality_score, novelty_score, created_at
        ) VALUES (?, ?, 'ready', ?, ?, ?, ?)`,
      ).run(`am-${id}`, id, aiScore, aiScore, aiScore, now);
    };

    const proAiScores = [1.0, 0.95, 0.85, 0.8, 0.75, 0.7, 0.6];
    for (let i = 1; i <= 7; i += 1) {
      insertScored(`ph-${i}`, 'pro-hide', proAiScores[i - 1]!, i * 1_000);
    }
    for (let f = 1; f <= 20; f += 1) {
      insertScored(`ph-peer-${f}`, `peer-h-${f}`, 0.55, (20 + f) * 1_000);
    }
    for (let i = 1; i <= 7; i += 1) {
      updateHeuristicScore(`ph-${i}`);
    }
    for (let f = 1; f <= 20; f += 1) {
      updateHeuristicScore(`ph-peer-${f}`);
    }

    // Page 1 returns 25 items (`ph-1..ph-5` and `ph-peer-1..ph-peer-20`); `ph-6` (feed_rank 6) sits first on Page 2
    const page1 = queryGlobalArticlePage<{ id: string }>(db, {
      snapshotAt: now,
      limit: 25,
    });
    const seenPage1 = new Set(page1.articles.map((a) => a.id));
    expect(seenPage1.has('ph-5')).toBe(true);
    expect(seenPage1.has('ph-6')).toBe(false);
    expect(page1.nextCursor).toBeTruthy();

    // Hide `ph-1`, reject `ph-2`, and hide `ph-7` on Page 2
    const hidePh1 = applyArticleState({
      articleIds: ['ph-1'],
      action: 'hide',
    });
    const rejectPh2 = applyArticleState({
      articleIds: ['ph-2'],
      action: 'reject',
    });
    const hidePh7 = applyArticleState({
      articleIds: ['ph-7'],
      action: 'hide',
    });

    // Without snapshot visibility retention, `ph-6` would jump from feed_rank 6 to feed_rank 4 above `page1.nextCursor` and be skipped!
    const page2WhileHidden = queryGlobalArticlePage<{ id: string }>(db, {
      cursor: page1.nextCursor!,
      limit: 25,
    });
    expect(page2WhileHidden.articles.map((a) => a.id)).toEqual(['ph-6']);

    // Partial Undo while `ph-2`'s reject still penalizes `pro-hide` siblings visits unseen `['ph-6', 'ph-7']` cleanly
    undoArticleState(hidePh7.operationId);
    undoArticleState(hidePh1.operationId);
    const page2PartialUndo = queryGlobalArticlePage<{ id: string }>(db, {
      cursor: page1.nextCursor!,
      limit: 25,
    });
    expect(
      page2PartialUndo.articles
        .map((a) => a.id)
        .filter((id) => !seenPage1.has(id)),
    ).toEqual(['ph-6', 'ph-7']);

    // Undoing `ph-2`'s reject restores initial feed scores so raw SQL Page 2 returns exact `['ph-6', 'ph-7']`
    undoArticleState(rejectPh2.operationId);
    const page2FullUndo = queryGlobalArticlePage<{ id: string }>(db, {
      cursor: page1.nextCursor!,
      limit: 25,
    });
    expect(page2FullUndo.articles.map((a) => a.id)).toEqual(['ph-6', 'ph-7']);
  });

  it('preserves ranked cursor diversity when a page-one article is snoozed between pages', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('./article-state');
    const { getFeedArticles } = await import('./feed/articles');
    const { queryGlobalArticlePage } = await import('./ranking');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'snooze-rank-feed-a',
      'https://snooze-rank-a.example/rss',
      'A',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'snooze-rank-feed-b',
      'https://snooze-rank-b.example/rss',
      'B',
      now,
      now,
    );

    const insert = db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, heuristic_score, published_at, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const [id, feedId, score] of [
      ['snooze-rank-a', 'snooze-rank-feed-a', 90],
      ['snooze-rank-b', 'snooze-rank-feed-a', 89],
      ['snooze-rank-c', 'snooze-rank-feed-b', 88],
      ['snooze-rank-d', 'snooze-rank-feed-a', 80],
      ['snooze-rank-e', 'snooze-rank-feed-a', 70],
    ] as const) {
      const ts = now - 10_000;
      insert.run(
        id,
        feedId,
        `https://snooze-rank.example/${id}`,
        id,
        score,
        ts,
        ts,
        now,
        now,
      );
    }

    applyArticleState({
      articleIds: ['snooze-rank-e'],
      action: 'snooze',
      snoozedUntil: now + 60 * 60 * 1000,
    });
    const page1 = queryGlobalArticlePage<{ id: string }>(db, {
      snapshotAt: now,
      limit: 2,
    });
    expect(page1.articles.map((article) => article.id)).toEqual([
      'snooze-rank-a',
      'snooze-rank-c',
    ]);
    const feedPage1 = getFeedArticles({
      feedId: 'snooze-rank-feed-a',
      limit: 1,
      sort: 'ranked',
    });
    expect(feedPage1.articles.map((article) => article.id)).toEqual([
      'snooze-rank-a',
    ]);

    applyArticleState({
      articleIds: ['snooze-rank-a', 'snooze-rank-d'],
      action: 'snooze',
      snoozedUntil: now + 60 * 60 * 1000,
    });
    applyArticleState({ articleIds: ['snooze-rank-e'], action: 'unsnooze' });
    const page2 = queryGlobalArticlePage<{ id: string }>(db, {
      cursor: page1.nextCursor!,
      limit: 2,
    });
    expect(page2.articles.map((article) => article.id)).toEqual([
      'snooze-rank-b',
    ]);

    expect(
      queryGlobalArticlePage<{ id: string }>(db, {
        cursor: page1.nextCursor!,
        limit: 10,
        clusterByCanonicalUrl: false,
      }).articles.map((article) => article.id),
    ).toEqual(['snooze-rank-b']);
    const freshGlobalPage = queryGlobalArticlePage<{ id: string }>(db, {
      snapshotAt: Date.now(),
      limit: 10,
    });
    expect(freshGlobalPage.articles.map((article) => article.id)).toEqual([
      'snooze-rank-b',
      'snooze-rank-c',
      'snooze-rank-e',
    ]);

    const feedPage2 = getFeedArticles({
      feedId: 'snooze-rank-feed-a',
      limit: 1,
      sort: 'ranked',
      cursor: feedPage1.nextCursor!,
    });
    expect(feedPage2.nextCursor).toBeNull();
    expect(feedPage2.articles.map((article) => article.id)).toEqual([
      'snooze-rank-b',
    ]);
    const freshFeedPage = getFeedArticles({
      feedId: 'snooze-rank-feed-a',
      limit: 10,
      sort: 'ranked',
    });
    expect(freshFeedPage.articles.map((article) => article.id)).toEqual([
      'snooze-rank-b',
      'snooze-rank-e',
    ]);
  });

  it('enforces revision-bound cursor scope across live, saved, and history streams, blocks backdated post-snapshot replays, pins legacy NULL timestamps, and keeps index-backed keyset query plans pre/post ANALYZE', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState, undoArticleState } =
      await import('./article-state');
    const { getFeedArticles } = await import('./feed/articles');
    const { listHistoryArticles } = await import('./history');
    const { ArticleCursorError, decodeArticleCursor, queryGlobalArticlePage } =
      await import('./ranking');
    const { GET: getArticlesApi } =
      await import('../../routes/api/articles/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'scope-feed',
      'https://scope.example/rss',
      'Scope Feed',
      'Systems',
      now,
      now,
    );

    for (let i = 1; i <= 6; i += 1) {
      const ts = now - i * 2_000;
      db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, title, heuristic_score, combined_score,
          read, read_at, saved, saved_at,
          published_at, fetched_at, created_at, updated_at
        ) VALUES (?, 'scope-feed', ?, ?, 50, 50, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `sc-${i}`,
        `https://scope.example/${i}`,
        `Scope ${i}`,
        i <= 4 ? 1 : 0,
        i <= 4 ? ts : null,
        i <= 4 ? 1 : 0,
        i <= 4 ? ts : null,
        ts,
        ts,
        ts,
        ts,
      );
    }
    // Pin a legacy NULL saved_at row (`sc-3`) and legacy NULL read_at row (`sc-4`) to verify unrelated updates don't shift keyset order
    db.prepare('UPDATE articles SET saved_at = NULL WHERE id = ?').run('sc-3');
    db.prepare('UPDATE articles SET read_at = NULL WHERE id = ?').run('sc-4');

    const livePage1 = queryGlobalArticlePage<{ id: string }>(db, {
      sort: 'newest',
      snapshotAt: now,
      limit: 2,
    });
    const feedPage1 = getFeedArticles({
      feedId: 'scope-feed',
      sort: 'newest',
      snapshotAt: now,
      limit: 2,
    });
    const savedPage1Res = await getArticlesApi({
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/api/articles?saved=1&limit=2'),
    } as never);
    const savedPage1 = (await savedPage1Res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
      snapshotRevision: number;
    };
    const historyPage1 = listHistoryArticles({ limit: 2 });

    expect(livePage1.nextCursor).toBeTruthy();
    expect(feedPage1.nextCursor).toBeTruthy();
    expect(savedPage1.nextCursor).toBeTruthy();
    expect(historyPage1.nextCursor).toBeTruthy();

    expect(decodeArticleCursor(livePage1.nextCursor!, 'newest').scope).toBe(
      'live',
    );
    expect(decodeArticleCursor(feedPage1.nextCursor!, 'newest').scope).toBe(
      'live',
    );
    expect(decodeArticleCursor(savedPage1.nextCursor!, 'newest').scope).toBe(
      'saved',
    );
    expect(decodeArticleCursor(historyPage1.nextCursor!, 'newest').scope).toBe(
      'history',
    );

    // Cross-scope cursor rejection across live, saved, and history
    expect(() =>
      queryGlobalArticlePage(db, {
        sort: 'newest',
        cursor: savedPage1.nextCursor!,
      }),
    ).toThrow(ArticleCursorError);
    expect(() =>
      queryGlobalArticlePage(db, {
        sort: 'newest',
        cursor: historyPage1.nextCursor!,
      }),
    ).toThrow(ArticleCursorError);
    expect(() =>
      getFeedArticles({
        feedId: 'scope-feed',
        sort: 'newest',
        cursor: savedPage1.nextCursor!,
      }),
    ).toThrow(ArticleCursorError);
    expect(() =>
      listHistoryArticles({ cursor: savedPage1.nextCursor! }),
    ).toThrow(ArticleCursorError);

    for (const badUrl of [
      `http://localhost/api/articles?sort=newest&cursor=${encodeURIComponent(savedPage1.nextCursor!)}`,
      `http://localhost/api/articles?sort=newest&cursor=${encodeURIComponent(historyPage1.nextCursor!)}`,
      `http://localhost/api/articles?saved=1&cursor=${encodeURIComponent(livePage1.nextCursor!)}`,
      `http://localhost/api/articles?saved=1&cursor=${encodeURIComponent(historyPage1.nextCursor!)}`,
      `http://localhost/api/articles?history=1&cursor=${encodeURIComponent(livePage1.nextCursor!)}`,
      `http://localhost/api/articles?history=1&cursor=${encodeURIComponent(savedPage1.nextCursor!)}`,
      `http://localhost/api/articles?saved=1&cursor=${encodeURIComponent(savedPage1.nextCursor!)}&snapshotRevision=${savedPage1.snapshotRevision + 1}`,
      `http://localhost/api/articles?history=1&cursor=${encodeURIComponent(historyPage1.nextCursor!)}&snapshotRevision=${historyPage1.snapshotRevision + 1}`,
      `http://localhost/api/articles?sort=newest&cursor=${encodeURIComponent(livePage1.nextCursor!)}&snapshotRevision=${livePage1.snapshotRevision + 1}`,
      'http://localhost/api/articles?saved=1&history=1',
    ]) {
      const badRes = await getArticlesApi({
        locals: { sessionId: 'sess' },
        url: new URL(badUrl),
      } as never);
      expect(badRes.status).toBe(400);
    }

    // Unrelated mutations on legacy NULL saved_at (`sc-3`) / read_at (`sc-4`) pin their timestamps instead of shifting order
    applyArticleState({ articleIds: ['sc-3', 'sc-4'], action: 'thumbs_up' });

    // Backdated offline outbox replays (`queuedAt` older than Page 1's last item `sc-2`) on `sc-5` (save + read)
    const backdatedSave = applyArticleState({
      articleIds: ['sc-5'],
      action: 'save',
      queuedAt: now - 5_000,
      idempotencyKey: 'offline-backdated-save',
    });
    const backdatedRead = applyArticleState({
      articleIds: ['sc-5'],
      action: 'read',
      queuedAt: now - 5_000,
      idempotencyKey: 'offline-backdated-read',
    });

    // Neither backdated save nor backdated read leaks into saved or history Page 2!
    const savedPage2Res = await getArticlesApi({
      locals: { sessionId: 'sess' },
      url: new URL(
        `http://localhost/api/articles?saved=1&limit=5&cursor=${encodeURIComponent(savedPage1.nextCursor!)}&snapshotRevision=${savedPage1.snapshotRevision}`,
      ),
    } as never);
    expect(savedPage2Res.status).toBe(200);
    const savedPage2 = (await savedPage2Res.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(savedPage2.articles.map((a) => a.id)).toEqual(['sc-3', 'sc-4']);

    const historyPage2 = listHistoryArticles({
      cursor: historyPage1.nextCursor!,
      snapshotRevision: historyPage1.snapshotRevision,
      limit: 5,
    });
    expect(historyPage2.articles.map((a) => a.id)).toEqual(['sc-3', 'sc-4']);

    // Undo of the backdated mutations keeps Page 2 clean as well
    undoArticleState(backdatedSave.operationId);
    undoArticleState(backdatedRead.operationId);

    // Verify keyset EXPLAIN QUERY PLAN both pre- and post-ANALYZE across real production live, feed, saved, and history cursor calls
    const captureOrderPlans = async (runFn: () => void | Promise<void>) => {
      const origPrepare = db.prepare.bind(db);
      const plans: string[] = [];
      vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
        const stmt = origPrepare(sql);
        if (!/ORDER BY/i.test(sql) || /^EXPLAIN/i.test(sql.trim())) {
          return stmt;
        }
        const origAll = stmt.all.bind(stmt);
        stmt.all = ((...args: unknown[]) => {
          const planRows = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(
            ...args,
          ) as Array<{ id: number; parent: number; detail: string }>;
          const scalarIds = new Set<number>();
          for (const row of planRows) {
            if (
              row.detail.startsWith('CORRELATED SCALAR SUBQUERY') ||
              row.detail.startsWith('SCALAR SUBQUERY') ||
              scalarIds.has(row.parent)
            ) {
              scalarIds.add(row.id);
            }
          }
          const mainPlanRows = planRows.filter((r) => !scalarIds.has(r.id));
          plans.push(mainPlanRows.map((r) => r.detail).join(' | '));
          return origAll(...args);
        }) as typeof stmt.all;
        return stmt;
      }) as typeof db.prepare);

      try {
        await runFn();
      } finally {
        vi.restoreAllMocks();
      }
      return plans;
    };

    const assertIndexKeysetPlans = async () => {
      const savedPlans = await captureOrderPlans(async () => {
        await getArticlesApi({
          locals: { sessionId: 'sess' },
          url: new URL(
            `http://localhost/api/articles?saved=1&limit=25&cursor=${encodeURIComponent(savedPage1.nextCursor!)}`,
          ),
        } as never);
      });
      const savedPlan = savedPlans.join(' || ');
      expect(savedPlan).toContain('SEARCH');
      expect(savedPlan).toContain('idx_articles_saved_order');
      expect(savedPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');

      const livePlans = await captureOrderPlans(() => {
        queryGlobalArticlePage(db, {
          sort: 'newest',
          cursor: livePage1.nextCursor!,
          limit: 25,
        });
      });
      const liveChronoPlan = livePlans[0] ?? '';
      expect(liveChronoPlan).toContain('SEARCH');
      expect(liveChronoPlan).toContain('idx_articles_visible_order');
      expect(liveChronoPlan).not.toContain('SCAN a | SEARCH f');
      // Verify the `page` CTE drives from `idx_articles_visible_order` as its outer loop with zero temp B-tree sort
      const pageCteDetails = liveChronoPlan.split(' | ');
      const searchAIdx = pageCteDetails.findIndex((d) =>
        d.includes('idx_articles_visible_order'),
      );
      expect(searchAIdx).toBeGreaterThanOrEqual(0);
      // `CO-ROUTINE page` is index 0, and `SEARCH a USING INDEX idx_articles_visible_order` is immediately index 1 (outer loop of `page`)
      expect(searchAIdx).toBeLessThanOrEqual(1);
      // No `USE TEMP B-TREE FOR ORDER BY` inside `CO-ROUTINE page` (before `SCAN p`)
      const scanPIdx = pageCteDetails.findIndex((d) => d.includes('SCAN p'));
      const pageInnerPlan = (
        scanPIdx >= 0 ? pageCteDetails.slice(0, scanPIdx) : pageCteDetails
      ).join(' | ');
      expect(pageInnerPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');

      const feedPlans = await captureOrderPlans(() => {
        getFeedArticles({
          feedId: 'scope-feed',
          sort: 'newest',
          cursor: feedPage1.nextCursor!,
          limit: 25,
        });
      });
      const feedChronoPlan = feedPlans.join(' || ');
      expect(feedChronoPlan).toContain('SEARCH');
      expect(feedChronoPlan).toContain('idx_articles_feed_visible_order');
      expect(feedChronoPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');

      const historyPlans = await captureOrderPlans(() => {
        listHistoryArticles({
          cursor: historyPage1.nextCursor!,
          limit: 25,
        });
      });
      const historyPlan = historyPlans.join(' || ');
      expect(historyPlan).toContain('SEARCH');
      expect(historyPlan).toContain('idx_articles_read_order');
      expect(historyPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    };

    await assertIndexKeysetPlans();
    db.exec('ANALYZE');
    await assertIndexKeysetPlans();
  });
});

describe('snapshot score watermarks on ranked continuation pages', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-score-watermarks-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('drops zero unread matches across ranked continuation pages after thumbs_up, boost, save, reject, and cohort combined_score clearing', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { decodeArticleCursor, queryGlobalArticlePage } =
      await import('./ranking');
    const { GET: getArticlesApi } =
      await import('../../routes/api/articles/+server');
    const db = getDb();
    const now = Date.now();

    for (const [id, title, category] of [
      ['wm-feed-a', 'Systems Dispatch', 'Systems'],
      ['wm-feed-b', 'Compiler Weekly', 'Compilers'],
      ['wm-feed-c', 'Kernel Notes', 'Systems'],
    ] as const) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
      ).run(id, `https://${id}.example/rss.xml`, title, category, now, now);
    }

    const seedSpecs = [
      {
        id: 'wm-1',
        feedId: 'wm-feed-a',
        heuristic: 88,
        combined: 92,
        topics: '["rust","compilers"]',
        author: 'Alice',
      },
      {
        id: 'wm-2',
        feedId: 'wm-feed-b',
        heuristic: 84,
        combined: 89,
        topics: '["zig","allocators"]',
        author: 'Bob',
      },
      {
        id: 'wm-3',
        feedId: 'wm-feed-c',
        heuristic: 80,
        combined: 85,
        topics: '["linux","io_uring"]',
        author: 'Carol',
      },
      {
        id: 'wm-4',
        feedId: 'wm-feed-a',
        heuristic: 58,
        combined: 78,
        topics: '["rust","compilers"]',
        author: 'Alice',
        hasAiMeta: false,
      },
      {
        id: 'wm-5',
        feedId: 'wm-feed-b',
        heuristic: 55,
        combined: 74,
        topics: '["zig","allocators"]',
        author: 'Bob',
      },
      {
        id: 'wm-6',
        feedId: 'wm-feed-c',
        heuristic: 52,
        combined: 70,
        topics: '["linux","io_uring"]',
        author: 'Carol',
      },
      {
        id: 'wm-7',
        feedId: 'wm-feed-a',
        heuristic: 48,
        combined: null,
        topics: '["rust","compilers"]',
        author: 'Alice',
      },
      {
        id: 'wm-8',
        feedId: 'wm-feed-b',
        heuristic: 46,
        combined: null,
        topics: '["zig","allocators"]',
        author: 'Bob',
      },
      {
        id: 'wm-9',
        feedId: 'wm-feed-c',
        heuristic: 44,
        combined: 60,
        topics: '["linux","io_uring"]',
        author: 'Carol',
      },
    ];

    for (const [idx, spec] of seedSpecs.entries()) {
      const ts = now - (idx + 1) * 60_000;
      db.prepare(
        `INSERT INTO articles (
           id, feed_id, url, title, author, summary, content,
           heuristic_score, jev_score, combined_score,
           read, saved, hidden, published_at, fetched_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'Summary', '<p>Body</p>', ?, ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
      ).run(
        spec.id,
        spec.feedId,
        `https://example.com/${spec.id}`,
        `Story ${spec.id}`,
        spec.author,
        spec.heuristic,
        spec.combined != null ? 0.85 : null,
        spec.combined,
        ts,
        ts,
        ts,
        ts,
      );
      if (!('hasAiMeta' in spec && spec.hasAiMeta === false)) {
        db.prepare(
          `INSERT INTO article_ai_metadata (
             id, article_id, summary, topics, entities, ai_relevance_score, quality_score, novelty_score, analysis_status, processed_at, created_at
           ) VALUES (?, ?, 'AI summary', ?, '["llvm"]', 0.8, 0.8, 0.7, 'ready', ?, ?)`,
        ).run(`meta-${spec.id}`, spec.id, spec.topics, ts, ts);
      }
    }

    const expectedSnapshotOrder = queryGlobalArticlePage(db, {
      sort: 'ranked',
      unreadOnly: true,
      limit: 50,
    }).articles.map((row) => String(row.id));
    expect(expectedSnapshotOrder).toHaveLength(seedSpecs.length);

    const page1 = queryGlobalArticlePage(db, {
      sort: 'ranked',
      unreadOnly: true,
      limit: 3,
    });
    expect(page1.articles.map((row) => String(row.id))).toEqual(
      expectedSnapshotOrder.slice(0, 3),
    );
    expect(page1.nextCursor).toBeTruthy();
    const decodedPage1Cursor = decodeArticleCursor(page1.nextCursor!, 'ranked');
    expect(decodedPage1Cursor?.shId).toBe(0);

    // Triage Page 1 articles: thumbs_up, boost, save, and reject.
    // This reinforces topics/authors on unseen unread siblings (`wm-4..wm-9`) AND clears
    // `combined_score` on cohort siblings in `ranking-freshness.ts:509-512`.
    const prevJevKey = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = 'test-jev-configured-for-cohort-invalidation';
    try {
      applyArticleState({ articleIds: ['wm-1'], action: 'boost' });
      applyArticleState({ articleIds: ['wm-2'], action: 'thumbs_up' });
      applyArticleState({ articleIds: ['wm-2'], action: 'save' });
      applyArticleState({ articleIds: ['wm-3'], action: 'reject' });
    } finally {
      if (prevJevKey === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = prevJevKey;
    }

    // Confirm `ranking-freshness.ts` cleared `combined_score` on cohort siblings and
    // preference reinforcement mutated live scores on unseen unread siblings (`wm-7` promoted).
    const siblingAfterTriage = db
      .prepare(
        "SELECT id, heuristic_score, combined_score FROM articles WHERE id IN ('wm-4', 'wm-7') ORDER BY id",
      )
      .all() as Array<{
      id: string;
      heuristic_score: number;
      combined_score: number | null;
    }>;
    expect(siblingAfterTriage[0]?.combined_score).toBeNull();
    expect(siblingAfterTriage[1]?.heuristic_score).toBeGreaterThan(48);

    const collectedIds = page1.articles.map((row) => String(row.id));
    let cursor: string | null = page1.nextCursor;
    while (cursor) {
      const response = await getArticlesApi({
        locals: { sessionId: 'sess' },
        url: new URL(
          `http://localhost/api/articles?unread=1&sort=ranked&limit=2&cursor=${encodeURIComponent(cursor)}`,
        ),
      } as never);
      expect(response.status).toBe(200);
      const payload = (await response.json()) as {
        articles: Array<{ id: string }>;
        nextCursor: string | null;
      };
      collectedIds.push(...payload.articles.map((a) => a.id));
      cursor = payload.nextCursor;
    }

    expect(collectedIds).toEqual(expectedSnapshotOrder);
  });

  it('visits every unread match in reader-queue.ts across open score updates without skipping promoted items', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { queryGlobalArticlePage } = await import('./ranking');
    const {
      applyQueuePageResponse,
      buildQueueNextPageRequest,
      shouldPrefetchReaderQueue,
    } = await import('#lib/reader-queue.ts');
    const { GET: getArticlesApi } =
      await import('../../routes/api/articles/+server');
    const db = getDb();
    const now = Date.now();

    for (const [id, title] of [
      ['rq-feed-1', 'Systems Queue'],
      ['rq-feed-2', 'Storage Queue'],
    ] as const) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(id, `https://${id}.example/rss.xml`, title, now, now);
    }

    // Seed closely-scored unread articles sharing topic `distributed` so `open` on early
    // items promotes unseen lower-page siblings above the Page 1 cursor score.
    for (let i = 1; i <= 8; i += 1) {
      const id = `rq-art-${i}`;
      const feedId = i % 2 === 1 ? 'rq-feed-1' : 'rq-feed-2';
      const ts = now - i * 1_000;
      const heuristic = 70 - i;
      db.prepare(
        `INSERT INTO articles (
           id, feed_id, url, title, author, summary, content,
           heuristic_score, read, hidden, published_at, fetched_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'Shared Author', 'Summary', '<p>Body</p>', ?, 0, 0, ?, ?, ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        `Queue Story ${i}`,
        heuristic,
        ts,
        ts,
        ts,
        ts,
      );
      db.prepare(
        `INSERT INTO article_ai_metadata (
           id, article_id, summary, topics, entities, analysis_status, processed_at, created_at
         ) VALUES (?, ?, 'Summary', '["distributed","consensus"]', '["raft"]', 'ready', ?, ?)`,
      ).run(`rq-meta-${i}`, id, ts, ts);
    }

    const fullRankedUnread = queryGlobalArticlePage(db, {
      sort: 'ranked',
      unreadOnly: true,
      limit: 50,
    }).articles.map((row) => String(row.id));
    expect(fullRankedUnread).toHaveLength(8);

    const initialPage = queryGlobalArticlePage(db, {
      sort: 'ranked',
      unreadOnly: true,
      limit: 3,
    });
    let queue: ReaderQueue = {
      ids: initialPage.articles.map((row) => String(row.id)),
      source: '/inbox',
      pagination: {
        kind: 'articles',
        nextCursor: initialPage.nextCursor,
        limit: 3,
        params: { unread: '1', sort: 'ranked' },
      },
    };

    const visitedIds: string[] = [];
    let idx = 0;
    while (idx < queue.ids.length) {
      const currentId = queue.ids[idx]!;
      visitedIds.push(currentId);
      applyArticleState({ articleIds: [currentId], action: 'open' });

      if (shouldPrefetchReaderQueue(queue, currentId)) {
        const nextUrl = buildQueueNextPageRequest(queue);
        if (nextUrl) {
          expect(nextUrl).not.toContain('exclude');
          const res = await getArticlesApi({
            locals: { sessionId: 'sess' },
            url: new URL(`http://localhost${nextUrl}`),
          } as never);
          expect(res.status).toBe(200);
          queue = applyQueuePageResponse(queue, await res.json());
        }
      }
      idx += 1;
    }

    expect(visitedIds).toEqual(fullRankedUnread);
  });

  it('drops zero unread items when background processor.ts and jev.ts jobs update unseen article scores mid-pagination', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const aiClientModule = await import('#lib/server/ai/client.ts');
    const networkModule = await import('#lib/server/network.ts');
    const { processArticle } = await import('#lib/server/ai/processor.ts');
    const { scoreArticleWithJev } = await import('#lib/server/ai/jev.ts');
    const { getServerStateRevision } =
      await import('#lib/server/state-revision.ts');
    const { queryGlobalArticlePage } = await import('./ranking');
    const db = getDb();
    const now = Date.now();

    const creds = encrypt(JSON.stringify({ apiKey: 'sk-bg-test-key' }));
    db.prepare(
      `INSERT INTO provider_configs
         (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('bg-openai', 'openai', 'gpt-4o-mini', ?, ?, NULL, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
       VALUES ('ai_enabled', 'true', ?), ('ranking_provider', 'jev', ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at)
       VALUES ('pref-rust', 'topic:rust', 'topic', 'positive', 0.95, 4.0, 6, ?, '', ?)`,
    ).run(now, now);

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('bg-feed-1', 'https://bg1.example/rss', 'BG Feed 1', now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('bg-feed-2', 'https://bg2.example/rss', 'BG Feed 2', now, now);

    const longBody = `<p>${'Detailed systems engineering benchmark analysis. '.repeat(25)}</p>`;
    for (let i = 1; i <= 6; i += 1) {
      const id = `bg-art-${i}`;
      const feedId = i % 2 === 1 ? 'bg-feed-1' : 'bg-feed-2';
      const ts = now - i * 10_000;
      const heuristic = 80 - i * 5;
      db.prepare(
        `INSERT INTO articles (
           id, feed_id, url, title, summary, content,
           heuristic_score, read, hidden, published_at, fetched_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'Summary', ?, ?, 0, 0, ?, ?, ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        `Background Story ${i}`,
        longBody,
        heuristic,
        ts,
        ts,
        ts,
        ts,
      );
    }

    const expectedOrder = queryGlobalArticlePage(db, {
      sort: 'ranked',
      unreadOnly: true,
      limit: 20,
    }).articles.map((row) => String(row.id));

    const page1 = queryGlobalArticlePage(db, {
      sort: 'ranked',
      unreadOnly: true,
      limit: 2,
    });
    const revBeforeBg = getServerStateRevision(db);

    const prevJevKey = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = 'jev-secret-key';
    const aiSpy = vi.spyOn(aiClientModule, 'createAiClient').mockResolvedValue({
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      customBaseUrl: '',
      completeChat: vi.fn(async () =>
        JSON.stringify({
          summary: 'High-signal Rust compiler deep dive.',
          topics: ['rust', 'compilers'],
          entities: ['rustc'],
          contentType: 'deep-dive',
          readingMinutes: 6,
          relevanceScore: 0.98,
          qualityScore: 0.95,
          noveltyScore: 0.9,
        }),
      ),
    } as never);
    const fetchSpy = vi
      .spyOn(networkModule, 'fetchSafe')
      .mockImplementation(async () => ({
        finalUrl: 'https://api.typesafe.ai/v1/ask',
        permanentRedirect: false,
        response: new Response(
          JSON.stringify({
            model: 'jev-v1',
            answers: { would_open: { noul: 0.99 } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      }));

    try {
      // Background AI enrichment + Jev scoring promote `bg-art-5` and `bg-art-6`
      // well above Page 1's cursor score (`~75` -> `~95`) without bumping `state_revision` on Jev writes.
      await processArticle('bg-art-5');
      await scoreArticleWithJev('bg-art-5');
      await scoreArticleWithJev('bg-art-6');
    } finally {
      aiSpy.mockRestore();
      fetchSpy.mockRestore();
      if (prevJevKey === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = prevJevKey;
    }

    const promotedScores = db
      .prepare(
        "SELECT id, combined_score FROM articles WHERE id IN ('bg-art-5', 'bg-art-6') ORDER BY id",
      )
      .all() as Array<{ id: string; combined_score: number | null }>;
    expect(promotedScores[0]?.combined_score).toBeGreaterThanOrEqual(85);
    expect(promotedScores[1]?.combined_score).toBeGreaterThanOrEqual(80);
    expect(getServerStateRevision(db)).toBe(revBeforeBg);

    const seen = page1.articles.map((row) => String(row.id));
    let cursor = page1.nextCursor;
    while (cursor) {
      const next = queryGlobalArticlePage(db, {
        sort: 'ranked',
        unreadOnly: true,
        limit: 2,
        cursor,
      });
      seen.push(...next.articles.map((row) => String(row.id)));
      cursor = next.nextCursor;
    }

    expect(seen).toEqual(expectedOrder);
  });

  it('bypasses article_score_history subqueries when score watermark is unchanged and uses idx_article_score_history_lookup when changed, while pruning rows older than 7 days', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const { getScoreHistoryWatermark } =
      await import('#lib/server/state-revision.ts');
    const { queryGlobalArticlePage } = await import('./ranking');
    const db = getDb();
    const dayMs = 24 * 60 * 60 * 1000;
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('fast-feed', 'https://fast.example/rss', 'Fast Feed', now, now);

    for (let i = 1; i <= 6; i += 1) {
      const ts = now - i * 1_000;
      db.prepare(
        `INSERT INTO articles (
           id, feed_id, url, title, heuristic_score, read, hidden, published_at, fetched_at, created_at, updated_at
         ) VALUES (?, 'fast-feed', ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
      ).run(
        `fast-${i}`,
        `https://fast.example/${i}`,
        `Fast ${i}`,
        80 - i,
        ts,
        ts,
        ts,
        ts,
      );
    }

    const page1 = queryGlobalArticlePage(db, {
      sort: 'ranked',
      unreadOnly: true,
      limit: 2,
    });

    const captureRankedPageSqlAndPlan = () => {
      const capturedSql: string[] = [];
      const capturedPlans: string[] = [];
      const origPrepare = db.prepare.bind(db);
      const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
        const stmt = origPrepare(sql);
        if (sql.includes('ranked_article_ids')) {
          capturedSql.push(sql);
          const origAll = stmt.all.bind(stmt);
          stmt.all = ((...args: unknown[]) => {
            const planRows = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(
              ...args,
            ) as Array<{ detail: string }>;
            capturedPlans.push(planRows.map((r) => r.detail).join(' | '));
            return origAll(...args);
          }) as typeof stmt.all;
        }
        return stmt;
      }) as typeof db.prepare);
      try {
        const page2 = queryGlobalArticlePage(db, {
          sort: 'ranked',
          unreadOnly: true,
          limit: 2,
          cursor: page1.nextCursor!,
        });
        return { page2, capturedSql, capturedPlans };
      } finally {
        spy.mockRestore();
      }
    };

    // Fast path: no score mutations occurred after `page1.nextCursor.shId`.
    const unmutatedRun = captureRankedPageSqlAndPlan();
    expect(unmutatedRun.page2.articles.map((r) => r.id)).toEqual([
      'fast-3',
      'fast-4',
    ]);
    expect(unmutatedRun.capturedSql).toHaveLength(1);
    expect(unmutatedRun.capturedSql[0]).not.toContain('article_score_history');

    // Trigger a real score mutation after `page1` cursor watermark.
    applyArticleState({ articleIds: ['fast-1'], action: 'boost' });
    const mutatedRun = captureRankedPageSqlAndPlan();
    expect(mutatedRun.page2.articles.map((r) => r.id)).toEqual([
      'fast-3',
      'fast-4',
    ]);
    expect(mutatedRun.capturedSql[0]).toContain('article_score_history');
    expect(mutatedRun.capturedPlans[0]).toContain(
      'USING COVERING INDEX idx_article_score_history_lookup',
    );

    // Verify 7-day maintenance pruning in `pruneOperationalHistory`.
    db.prepare(
      `INSERT INTO article_score_history
         (article_id, before_score, after_score, base_watermark, reason, trigger_article_id, created_at)
       VALUES
         ('fast-5', 75, 90, 0, 'background', NULL, ?),
         ('fast-6', 74, 88, 0, 'background', NULL, ?)`,
    ).run(now - 8 * dayMs, now - 6 * dayMs);

    const watermarkBeforePrune = getScoreHistoryWatermark(db);
    pruneOperationalHistory(now);

    const remainingArticles = db
      .prepare(
        "SELECT article_id FROM article_score_history WHERE reason = 'background' ORDER BY article_id",
      )
      .pluck()
      .all();
    expect(remainingArticles).toEqual(['fast-6']);
    expect(getScoreHistoryWatermark(db)).toBe(watermarkBeforePrune);

    // Pruning all rows in the future keeps `getScoreHistoryWatermark` strictly monotonic via `sqlite_sequence`.
    pruneOperationalHistory(now + 30 * dayMs);
    expect(
      db.prepare('SELECT COUNT(*) FROM article_score_history').pluck().get(),
    ).toBe(0);
    expect(getScoreHistoryWatermark(db)).toBe(watermarkBeforePrune);
  });

  it('prunes old machine-archived phrases but keeps phrases the user removed', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const db = getDb();
    const now = Date.now();
    const dayMs = 86_400_000;
    const insert = db.prepare(
      `INSERT INTO user_preference_memory_archive
         (original_id, label, type, polarity, strength, evidence_count,
          last_reinforced, created_at, archive_reason, archived_at)
       VALUES (?, ?, ?, 'positive', 1, 1, ?, ?, ?, ?)`,
    );
    for (const [id, type, reason, ageDays] of [
      ['old-machine', 'phrase', 'cleanup', 91],
      ['new-machine', 'phrase', 'cleanup', 89],
      ['old-topic', 'topic', 'cleanup', 91],
      ['old-deleted', 'phrase', 'user_deleted', 91],
      ['old-reset', 'phrase', 'reset_training', 91],
    ] as const) {
      const at = now - ageDays * dayMs;
      insert.run(id, id, type, at, at, reason, at);
    }

    pruneOperationalHistory(now);

    expect(
      db
        .prepare(
          'SELECT original_id FROM user_preference_memory_archive ORDER BY original_id',
        )
        .pluck()
        .all(),
    ).toEqual(['new-machine', 'old-deleted', 'old-reset', 'old-topic']);
  });

  it('preserves feed_rank diversity positions and returns Page 2 saved bookmarks when clearing a feed mid-pagination', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { clearFeedArticles } = await import('./feed-management');
    const { getServerStateRevision } = await import('./state-revision');
    const { queryGlobalArticlePage } = await import('./ranking');
    const db = getDb();
    const snapshotAt = Date.now() - 5_000;
    const feedId = 'clear-mid-pagination-feed';

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      feedId,
      'https://clear-mid-pagination.example/rss',
      'Clear Mid Pagination Feed',
      snapshotAt - 10_000,
      snapshotAt - 10_000,
    );

    const insertArticle = db.prepare(
      `INSERT OR REPLACE INTO articles (
         id, feed_id, url, title, heuristic_score, read, saved, hidden, published_at, fetched_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?)`,
    );

    // At snapshotAt:
    //   cp-1: score 90, feed_rank 1 -> effective 90.0 (Page 1)
    //   cp-2: score 88, feed_rank 2 -> effective 85.5 (Page 1)
    //   cp-3: score 86, feed_rank 3 -> effective 81.0 (Page 2, saved=1)
    // If cp-1 & cp-2 were dropped from preWindowWhere after clearFeedArticles,
    // cp-3 would jump to feed_rank 1 (effective 86.0 > cursor 85.5) and be skipped!
    insertArticle.run(
      'cp-1',
      feedId,
      'https://clear-mid-pagination.example/1',
      'Story 1',
      90,
      0,
      snapshotAt - 3_000,
      snapshotAt - 3_000,
      snapshotAt - 3_000,
      snapshotAt - 3_000,
    );
    insertArticle.run(
      'cp-2',
      feedId,
      'https://clear-mid-pagination.example/2',
      'Story 2',
      88,
      0,
      snapshotAt - 2_000,
      snapshotAt - 2_000,
      snapshotAt - 2_000,
      snapshotAt - 2_000,
    );
    insertArticle.run(
      'cp-3',
      feedId,
      'https://clear-mid-pagination.example/3',
      'Saved Story 3',
      86,
      1,
      snapshotAt - 1_000,
      snapshotAt - 1_000,
      snapshotAt - 1_000,
      snapshotAt - 1_000,
    );

    const page1 = queryGlobalArticlePage<{ id: string }>(db, {
      feedId,
      sort: 'ranked',
      unreadOnly: true,
      snapshotAt,
      limit: 2,
    });
    expect(page1.articles.map((a) => a.id)).toEqual(['cp-1', 'cp-2']);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();

    const clearResult = clearFeedArticles(feedId);
    expect(clearResult).toEqual({ cleared: 2, preservedSaved: 1 });
    expect(getServerStateRevision(db)).toBeGreaterThan(page1.snapshotRevision);

    const page2 = queryGlobalArticlePage<{ id: string }>(db, {
      feedId,
      sort: 'ranked',
      unreadOnly: true,
      cursor: page1.nextCursor!,
      limit: 2,
    });
    expect(page2.articles.map((a) => a.id)).toEqual(['cp-3']);
    expect(page2.hasMore).toBe(false);
  });

  it('clusters cross-feed articles by canonical url and external_url across ranked and chronological pages while keeping single-feed views unclustered', async () => {
    const { getDb } = await import('./db');
    const { initializeDatabase } = await import('./db/migrate');
    const { queryGlobalArticlePage } = await import('./ranking');
    const { getFeedArticles } = await import('./feed/articles');

    initializeDatabase();
    const db = getDb();
    const now = Date.now();
    const snapshotAt = now + 5_000;

    for (const [id, title] of [
      ['blog-feed', 'Source Blog'],
      ['hn-feed', 'Hacker News'],
      ['lobsters-feed', 'Lobsters'],
    ] as const) {
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
      ).run(id, `https://${id}.example/rss.xml`, title, now, now);
    }

    const insertArticle = db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, external_url, comments_url, title,
        published_at, fetched_at, read, saved, hidden, thumbs_down, rejected,
        heuristic_score, combined_score, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?, ?, ?)`,
    );

    // Story A shared across 3 feeds via url + external_url with tracking params, case, trailing slash, fragment.
    // Blog copy has highest combined_score (95), HN copy is newest (now - 1_000), Lobsters is oldest.
    insertArticle.run(
      'story-a-blog',
      'blog-feed',
      'story-a-blog',
      'https://Blog.Example.com/launch-post/',
      '',
      '',
      'Launch Post (Blog)',
      now - 2_000,
      now - 2_000,
      95,
      95,
      now,
      now,
    );
    insertArticle.run(
      'story-a-hn',
      'hn-feed',
      'story-a-hn',
      'https://news.ycombinator.com/item?id=1001',
      'https://blog.example.com/launch-post?utm_source=hn#top',
      'https://news.ycombinator.com/item?id=1001',
      'Launch Post (HN)',
      now - 1_000,
      now - 1_000,
      80,
      80,
      now,
      now,
    );
    insertArticle.run(
      'story-a-lobsters',
      'lobsters-feed',
      'story-a-lobsters',
      'https://lobste.rs/s/abc123/launch_post',
      'https://blog.example.com/launch-post?ref=lobsters',
      'https://lobste.rs/s/abc123/launch_post',
      'Launch Post (Lobsters)',
      now - 3_000,
      now - 3_000,
      70,
      70,
      now,
      now,
    );

    // Story B shared across 2 feeds.
    insertArticle.run(
      'story-b-blog',
      'blog-feed',
      'story-b-blog',
      'https://blog.example.com/second-story',
      '',
      '',
      'Second Story (Blog)',
      now - 5_000,
      now - 5_000,
      88,
      88,
      now,
      now,
    );
    insertArticle.run(
      'story-b-hn',
      'hn-feed',
      'story-b-hn',
      'https://news.ycombinator.com/item?id=1002',
      'https://blog.example.com/second-story/',
      '',
      'Second Story (HN)',
      now - 4_000,
      now - 4_000,
      75,
      75,
      now,
      now,
    );

    // Story C & D unique stories to test multi-page cursor stability.
    insertArticle.run(
      'story-c',
      'lobsters-feed',
      'story-c',
      'https://example.com/story-c',
      '',
      '',
      'Unique Story C',
      now - 6_000,
      now - 6_000,
      60,
      60,
      now,
      now,
    );
    insertArticle.run(
      'story-d',
      'hn-feed',
      'story-d',
      'https://example.com/story-d',
      '',
      '',
      'Unique Story D',
      now - 7_000,
      now - 7_000,
      50,
      50,
      now,
      now,
    );

    type ClusteredRow = {
      id: string;
      clusterMembers?: Array<{
        id: string;
        feedId: string;
        feedTitle: string;
        url: string;
        commentsUrl: string | null;
        read: boolean;
      }>;
    };

    // 1. Ranked sort: selects highest-ranked copy and paginates with full page sizes and zero duplicates.
    const rankedPage1 = queryGlobalArticlePage<ClusteredRow>(db, {
      sort: 'ranked',
      snapshotAt,
      limit: 2,
    });
    expect(rankedPage1.articles.map((a) => a.id)).toEqual([
      'story-a-blog',
      'story-b-blog',
    ]);
    expect(rankedPage1.hasMore).toBe(true);
    expect(rankedPage1.articles[0]?.clusterMembers).toEqual([
      {
        id: 'story-a-hn',
        feedId: 'hn-feed',
        feedTitle: 'Hacker News',
        url: 'https://news.ycombinator.com/item?id=1001',
        commentsUrl: 'https://news.ycombinator.com/item?id=1001',
        read: false,
      },
      {
        id: 'story-a-lobsters',
        feedId: 'lobsters-feed',
        feedTitle: 'Lobsters',
        url: 'https://lobste.rs/s/abc123/launch_post',
        commentsUrl: 'https://lobste.rs/s/abc123/launch_post',
        read: false,
      },
    ]);
    expect(rankedPage1.articles[1]?.clusterMembers).toEqual([
      {
        id: 'story-b-hn',
        feedId: 'hn-feed',
        feedTitle: 'Hacker News',
        url: 'https://news.ycombinator.com/item?id=1002',
        commentsUrl: 'https://news.ycombinator.com/item?id=1002',
        read: false,
      },
    ]);

    const rankedPage2 = queryGlobalArticlePage<ClusteredRow>(db, {
      sort: 'ranked',
      cursor: rankedPage1.nextCursor!,
      limit: 2,
    });
    expect(rankedPage2.articles.map((a) => a.id)).toEqual([
      'story-c',
      'story-d',
    ]);
    expect(rankedPage2.hasMore).toBe(false);
    expect(rankedPage2.articles[0]?.clusterMembers).toBeUndefined();
    expect(rankedPage2.articles[1]?.clusterMembers).toBeUndefined();

    // 2. Chronological newest sort: selects newest copy as representative and paginates cleanly.
    const newestPage1 = queryGlobalArticlePage<ClusteredRow>(db, {
      sort: 'newest',
      snapshotAt,
      limit: 2,
    });
    expect(newestPage1.articles.map((a) => a.id)).toEqual([
      'story-a-hn',
      'story-b-hn',
    ]);
    expect(newestPage1.articles[0]?.clusterMembers?.map((m) => m.id)).toEqual([
      'story-a-blog',
      'story-a-lobsters',
    ]);
    expect(newestPage1.hasMore).toBe(true);

    const newestPage2 = queryGlobalArticlePage<ClusteredRow>(db, {
      sort: 'newest',
      cursor: newestPage1.nextCursor!,
      limit: 2,
    });
    expect(newestPage2.articles.map((a) => a.id)).toEqual([
      'story-c',
      'story-d',
    ]);
    expect(newestPage2.hasMore).toBe(false);

    // 3. Chronological oldest sort: still selects newest copy as representative, ordered oldest first.
    const oldestPage1 = queryGlobalArticlePage<ClusteredRow>(db, {
      sort: 'oldest',
      snapshotAt,
      limit: 2,
    });
    expect(oldestPage1.articles.map((a) => a.id)).toEqual([
      'story-d',
      'story-c',
    ]);
    expect(oldestPage1.hasMore).toBe(true);

    const oldestPage2 = queryGlobalArticlePage<ClusteredRow>(db, {
      sort: 'oldest',
      cursor: oldestPage1.nextCursor!,
      limit: 2,
    });
    expect(oldestPage2.articles.map((a) => a.id)).toEqual([
      'story-b-hn',
      'story-a-hn',
    ]);
    expect(oldestPage2.hasMore).toBe(false);

    // 4. Single-feed view stays unclustered and exposes every row for that feed without clusterMembers.
    const hnFeedPage = getFeedArticles({
      feedId: 'hn-feed',
      sort: 'newest',
      snapshotAt,
      limit: 10,
    });
    expect(hnFeedPage.articles.map((a) => a.id)).toEqual([
      'story-a-hn',
      'story-b-hn',
      'story-d',
    ]);
    for (const row of hnFeedPage.articles as ClusteredRow[]) {
      expect(row.clusterMembers).toBeUndefined();
    }
  });

  it('keeps distinct case-sensitive path and query-value URLs separate in both ranked and chronological views', async () => {
    const { getDb } = await import('./db');
    const { initializeDatabase } = await import('./db/migrate');
    const { queryGlobalArticlePage } = await import('./ranking');

    initializeDatabase();
    const db = getDb();
    const now = Date.now();
    const snapshotAt = now + 5_000;

    for (const [id, title] of [
      ['case-feed-a', 'Feed A'],
      ['case-feed-b', 'Feed B'],
    ] as const) {
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
      ).run(id, `https://${id}.example/rss.xml`, title, now, now);
    }

    const insertArticle = db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, external_url, comments_url, title,
        published_at, fetched_at, read, saved, hidden, thumbs_down, rejected,
        heuristic_score, combined_score, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, 0, 0, 0, 0, 0, ?, ?, ?, ?)`,
    );

    // Distinct case-sensitive path IDs (/s/AbC123 vs /s/abc123)
    insertArticle.run(
      'path-upper',
      'case-feed-a',
      'path-upper',
      'https://short.example/s/AbC123',
      '',
      'Upper Path Story',
      now - 1_000,
      now - 1_000,
      92,
      92,
      now,
      now,
    );
    insertArticle.run(
      'path-lower',
      'case-feed-b',
      'path-lower',
      'https://short.example/s/abc123',
      '',
      'Lower Path Story',
      now - 2_000,
      now - 2_000,
      90,
      90,
      now,
      now,
    );

    // Distinct case-sensitive query values (?v=XyZ987 vs ?v=xyz987) via external_url
    insertArticle.run(
      'query-upper',
      'case-feed-a',
      'query-upper',
      'https://news.ycombinator.com/item?id=2001',
      'https://video.example/watch?v=XyZ987&utm_source=hn',
      'Upper Query Video',
      now - 3_000,
      now - 3_000,
      85,
      85,
      now,
      now,
    );
    insertArticle.run(
      'query-lower',
      'case-feed-b',
      'query-lower',
      'https://lobste.rs/s/vid2002',
      'https://VIDEO.EXAMPLE/watch?v=xyz987&ref=lobsters',
      'Lower Query Video',
      now - 4_000,
      now - 4_000,
      80,
      80,
      now,
      now,
    );

    type ClusteredRow = {
      id: string;
      clusterMembers?: Array<{ id: string }>;
    };

    const ranked = queryGlobalArticlePage<ClusteredRow>(db, {
      sort: 'ranked',
      snapshotAt,
      limit: 10,
    });
    expect(ranked.articles.map((a) => a.id)).toEqual([
      'path-upper',
      'path-lower',
      'query-upper',
      'query-lower',
    ]);
    for (const row of ranked.articles) {
      expect(row.clusterMembers).toBeUndefined();
    }

    const newest = queryGlobalArticlePage<ClusteredRow>(db, {
      sort: 'newest',
      snapshotAt,
      limit: 10,
    });
    expect(newest.articles.map((a) => a.id)).toEqual([
      'path-upper',
      'path-lower',
      'query-upper',
      'query-lower',
    ]);
    for (const row of newest.articles) {
      expect(row.clusterMembers).toBeUndefined();
    }

    const oldest = queryGlobalArticlePage<ClusteredRow>(db, {
      sort: 'oldest',
      snapshotAt,
      limit: 10,
    });
    expect(oldest.articles.map((a) => a.id)).toEqual([
      'query-lower',
      'query-upper',
      'path-lower',
      'path-upper',
    ]);
    for (const row of oldest.articles) {
      expect(row.clusterMembers).toBeUndefined();
    }
  });
});
