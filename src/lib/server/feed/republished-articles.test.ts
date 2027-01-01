import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestDb,
  insertTestFeed,
  type TestDbHandle,
} from '../db/test-db.ts';
import type { FetchResult } from './fetcher.ts';
import { commitFetchedFeedResult } from './ingester.ts';
import {
  enqueueArticleCrawlBackfill,
  settleArticleCrawlJob,
} from './job-queue.ts';

const HOUR = 60 * 60 * 1000;
const T0 = 1_780_000_000_000;
const OLD_URL = 'https://news.example/how-the-secret-plans-reshaped-the-war';
const NEW_URL = 'https://news.example/secret-plans-war';

type Item = FetchResult['items'][number];

function story(url: string, publishedAt: number, extra: Partial<Item> = {}) {
  return {
    guid: url,
    url,
    title: 'How the Secret Plans Reshaped the War',
    author: 'A. Reporter',
    summary: 'An early salvo changed the course of the conflict.',
    categories: [],
    publishedAt: new Date(publishedAt),
    ...extra,
  } satisfies Item;
}

describe('articles republished at a new URL', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('fmm-republished-');
  });
  afterAll(() => testDb.cleanup());
  beforeEach(() => testDb.reset());

  function addFeed(options: Parameters<typeof insertTestFeed>[1] = {}): string {
    return insertTestFeed(testDb.db, { now: T0, ...options });
  }

  function addFullTextFeed(
    options: Parameters<typeof insertTestFeed>[1] = {},
  ): string {
    const feedId = addFeed(options);
    testDb.db
      .prepare('UPDATE feeds SET fetch_full_text = 1 WHERE id = ?')
      .run(feedId);
    return feedId;
  }

  function ingest(feedId: string, now: number, ...items: Item[]) {
    const result = commitFetchedFeedResult({
      feedId,
      fetchResult: { success: true, items },
      startedAt: now,
      now,
    });
    expect(result.success).toBe(true);
    return result.articlesNew;
  }

  function stored(feedId: string) {
    return testDb.db
      .prepare(
        `SELECT id, url, guid, published_at, story_key, read, saved
         FROM articles WHERE feed_id = ? ORDER BY published_at`,
      )
      .all(feedId) as Array<{
      id: string;
      url: string;
      guid: string;
      published_at: number;
      story_key: string;
      read: number;
      saved: number;
    }>;
  }

  it('moves the stored article to the newest copy and keeps its state', () => {
    const feedId = addFeed();
    ingest(feedId, T0, story(OLD_URL, T0));
    const [original] = stored(feedId);
    testDb.db
      .prepare('UPDATE articles SET read = 1, saved = 1 WHERE id = ?')
      .run(original!.id);

    const later = T0 + 6 * HOUR;
    expect(ingest(feedId, later, story(NEW_URL, later))).toBe(0);
    const expected = [
      {
        id: original!.id,
        url: NEW_URL,
        guid: NEW_URL,
        published_at: later,
        story_key: `url:${NEW_URL}`,
        read: 1,
        saved: 1,
      },
    ];
    expect(stored(feedId)).toEqual(expected);

    // Later polls match by GUID, and a stale cached feed cannot bring the old copy back.
    expect(ingest(feedId, later + HOUR, story(NEW_URL, later))).toBe(0);
    expect(ingest(feedId, later + 2 * HOUR, story(OLD_URL, T0))).toBe(0);
    expect(stored(feedId)).toEqual(expected);
    expect(ingest(feedId, later + 3 * HOUR, story(NEW_URL, later))).toBe(0);
    expect(stored(feedId)).toEqual(expected);
  });

  it('handles items without a GUID and repeated republication', () => {
    const feedId = addFeed();
    const urls = [OLD_URL, NEW_URL, `${NEW_URL}-final`];
    urls.forEach((url, index) => {
      const now = T0 + index * HOUR;
      ingest(feedId, now, story(url, now, { guid: undefined }));
    });
    expect(stored(feedId).map((row) => row.url)).toEqual([urls[2]]);
  });

  it('ignores stale cached polls for republished guidless articles', () => {
    const feedId = addFeed();
    ingest(feedId, T0, story(OLD_URL, T0, { guid: undefined }));
    const [original] = stored(feedId);

    const later = T0 + 2 * HOUR;
    expect(
      ingest(feedId, later, story(NEW_URL, later, { guid: undefined })),
    ).toBe(0);
    const expected = [
      {
        id: original!.id,
        url: NEW_URL,
        guid: '',
        published_at: later,
        story_key: `url:${NEW_URL}`,
        read: 0,
        saved: 0,
      },
    ];
    expect(stored(feedId)).toEqual(expected);

    expect(
      ingest(feedId, later + HOUR, story(OLD_URL, T0, { guid: undefined })),
    ).toBe(0);
    expect(stored(feedId)).toEqual(expected);
  });

  it('ignores stale guidless polls after a guidless article adopts a new URL and GUID', () => {
    const feedId = addFeed();
    ingest(feedId, T0, story(OLD_URL, T0, { guid: undefined }));
    const [original] = stored(feedId);

    const later = T0 + 2 * HOUR;
    expect(
      ingest(feedId, later, story(NEW_URL, later, { guid: NEW_URL })),
    ).toBe(0);
    const expected = [
      {
        id: original!.id,
        url: NEW_URL,
        guid: NEW_URL,
        published_at: later,
        story_key: `url:${NEW_URL}`,
        read: 0,
        saved: 0,
      },
    ];
    expect(stored(feedId)).toEqual(expected);

    expect(
      ingest(feedId, later + HOUR, story(OLD_URL, T0, { guid: undefined })),
    ).toBe(0);
    expect(stored(feedId)).toEqual(expected);
  });

  it('reconciles NEW_URL normally while ignoring OLD_URL when both appear after republication', () => {
    const feedId = addFeed();
    ingest(feedId, T0, story(OLD_URL, T0));
    const [original] = stored(feedId);

    const later = T0 + 2 * HOUR;
    expect(ingest(feedId, later, story(NEW_URL, later))).toBe(0);

    expect(
      ingest(
        feedId,
        later + HOUR,
        story(OLD_URL, T0, { title: 'Stale Headline' }),
        story(NEW_URL, later, { title: 'Updated Headline' }),
      ),
    ).toBe(0);

    const [updated] = stored(feedId);
    expect(updated).toEqual({
      id: original!.id,
      url: NEW_URL,
      guid: NEW_URL,
      published_at: later,
      story_key: `url:${NEW_URL}`,
      read: 0,
      saved: 0,
    });
    const row = testDb.db
      .prepare('SELECT title FROM articles WHERE id = ?')
      .get(original!.id) as { title: string };
    expect(row.title).toBe('Updated Headline');
  });

  it('does not replace the article when the feed ignores entry updates', () => {
    const feedId = addFeed({ ignoreEntryUpdates: true });
    ingest(feedId, T0, story(OLD_URL, T0));
    ingest(feedId, T0 + HOUR, story(NEW_URL, T0 + HOUR));
    expect(stored(feedId).map((row) => row.url)).toEqual([OLD_URL]);
  });

  it.each<[string, number, Partial<Item>]>([
    ['the summary differs', HOUR, { summary: 'A different story entirely.' }],
    ['the summary is missing', HOUR, { summary: '' }],
    ['the title differs', HOUR, { title: 'Another Headline' }],
    ['a daily column repeats its title and summary', 24 * HOUR, {}],
    ['the item is older', -HOUR, {}],
    [
      'the attached audio differs',
      HOUR,
      {
        enclosureUrl: 'https://cdn.example/2.mp3',
        enclosureType: 'audio/mpeg',
      },
    ],
  ])('keeps both articles when %s', (_reason, offset, extra) => {
    const feedId = addFeed();
    ingest(feedId, T0, story(OLD_URL, T0));
    ingest(feedId, T0 + 25 * HOUR, story(NEW_URL, T0 + offset, extra));
    expect(stored(feedId)).toHaveLength(2);
  });

  it('keeps both articles while the feed still lists the original', () => {
    const feedId = addFeed();
    ingest(feedId, T0, story(OLD_URL, T0));
    const later = T0 + HOUR;
    ingest(feedId, later, story(NEW_URL, later), story(OLD_URL, T0));
    expect(stored(feedId)).toHaveLength(2);
  });

  it('keeps matching articles from different feeds', () => {
    const first = addFeed();
    const second = addFeed();
    ingest(first, T0, story(OLD_URL, T0));
    ingest(second, T0 + HOUR, story(NEW_URL, T0 + HOUR));
    expect(stored(first)).toHaveLength(1);
    expect(stored(second)).toHaveLength(1);
  });

  it.each([
    { sourceType: 'webhook', url: 'internal://webhook/alerts' },
    { sourceType: 'reddit' },
  ])('keeps repeated entries for $sourceType feeds', (options) => {
    const feedId = addFeed(options);
    ingest(feedId, T0, story(OLD_URL, T0));
    ingest(feedId, T0 + HOUR, story(NEW_URL, T0 + HOUR));
    expect(stored(feedId)).toHaveLength(2);
  });

  it.each([
    {
      name: 'permanent HTTP 404 failure',
      settle: (articleId: string, feedId: string, now: number) =>
        settleArticleCrawlJob(articleId, 'failed', {
          feedId,
          httpStatus: 404,
          retryable: false,
          errorMessage: 'HTTP 404',
          recordIfMissing: true,
          now,
        }),
    },
    {
      name: 'completed no_content crawl',
      settle: (articleId: string, feedId: string, now: number) =>
        settleArticleCrawlJob(articleId, 'completed', {
          feedId,
          result: { status: 'no_content', upgraded: false },
          recordIfMissing: true,
          now,
        }),
    },
  ])(
    'queues a crawl for the new URL after $name and republication via adoptRepublishedIdentity',
    ({ settle }) => {
      const feedId = addFullTextFeed();
      ingest(feedId, T0, story(OLD_URL, T0));
      const [original] = stored(feedId);
      settle(original!.id, feedId, T0 + 1_000);

      // Unchanged URL remains blocked in both ingestion and backfill.
      expect(ingest(feedId, T0 + 2 * HOUR, story(OLD_URL, T0))).toBe(0);
      expect(
        enqueueArticleCrawlBackfill({ now: T0 + 2 * HOUR + 1_000, limit: 10 }),
      ).toBe(0);

      // Republication updates articles.url in place and queues a crawl for NEW_URL.
      const later = T0 + 6 * HOUR;
      expect(ingest(feedId, later, story(NEW_URL, later))).toBe(0);
      const queued = testDb.db
        .prepare(
          `SELECT status, payload FROM jobs
           WHERE type = 'article_crawl'
             AND json_extract(payload, '$.articleId') = ?`,
        )
        .all(original!.id) as Array<{ status: string; payload: string }>;
      expect(queued).toHaveLength(1);
      expect(queued[0]!.status).toBe('queued');
      expect(JSON.parse(queued[0]!.payload).articleUrl).toBe(NEW_URL);
    },
  );

  it('queues a crawl after reconcileExisting updates url or external_url on a settled 404/no_content article', () => {
    const feedId = addFullTextFeed();
    const sharedGuid = 'urn:news:story-42';
    ingest(feedId, T0, story(OLD_URL, T0, { guid: sharedGuid }));
    const [original] = stored(feedId);
    settleArticleCrawlJob(original!.id, 'failed', {
      feedId,
      httpStatus: 404,
      retryable: false,
      errorMessage: 'HTTP 404',
      recordIfMissing: true,
      now: T0 + 1_000,
    });

    // reconcileExisting updates url in place for the same GUID.
    const later = T0 + 2 * HOUR;
    expect(
      ingest(feedId, later, story(NEW_URL, T0, { guid: sharedGuid })),
    ).toBe(0);
    const queuedAfterUrl = testDb.db
      .prepare(
        `SELECT status, payload FROM jobs
         WHERE type = 'article_crawl'
           AND json_extract(payload, '$.articleId') = ?`,
      )
      .get(original!.id) as { status: string; payload: string };
    expect(queuedAfterUrl.status).toBe('queued');
    expect(JSON.parse(queuedAfterUrl.payload).articleUrl).toBe(NEW_URL);

    // Settle as completed no_content for NEW_URL, then update external_url.
    settleArticleCrawlJob(original!.id, 'completed', {
      feedId,
      result: { status: 'no_content', upgraded: false },
      now: later + 1_000,
    });
    const externalUrl = 'https://publisher.example/canonical-story-42';
    expect(
      ingest(
        feedId,
        later + HOUR,
        story(NEW_URL, T0, { guid: sharedGuid, externalUrl }),
      ),
    ).toBe(0);
    const queuedAfterExternal = testDb.db
      .prepare(
        `SELECT status, payload FROM jobs
         WHERE type = 'article_crawl'
           AND json_extract(payload, '$.articleId') = ?`,
      )
      .get(original!.id) as { status: string; payload: string };
    expect(queuedAfterExternal.status).toBe('queued');
    expect(JSON.parse(queuedAfterExternal.payload).articleUrl).toBe(
      externalUrl,
    );
  });

  it('stamps legacy unstamped tombstones on URL change while keeping unchanged legacy tombstones blocked', () => {
    const feedId = addFullTextFeed();
    ingest(feedId, T0, story(OLD_URL, T0));
    const [original] = stored(feedId);
    // Replace with a legacy settled job lacking $.articleUrl.
    testDb.db.prepare("DELETE FROM jobs WHERE type = 'article_crawl'").run();
    testDb.db
      .prepare(
        `INSERT INTO jobs (
           id, type, status, payload, result, error_message,
           attempts, max_attempts, completed_at, created_at
         ) VALUES (?, 'article_crawl', 'failed', ?, ?, 'HTTP 404', 1, 3, ?, ?)`,
      )
      .run(
        'legacy-tombstone-job',
        JSON.stringify({
          articleId: original!.id,
          feedId,
          cssSelector: '',
          removeSelector: '',
          urlRewriteRules: '',
          useProxy: false,
        }),
        JSON.stringify({
          status: 'failed',
          upgraded: false,
          retryable: false,
          permanent: true,
          httpStatus: 404,
        }),
        T0 + 1_000,
        T0 + 1_000,
      );

    // Unchanged URL stays blocked in backfill so legacy tombstones do not mass re-crawl.
    expect(enqueueArticleCrawlBackfill({ now: T0 + HOUR, limit: 10 })).toBe(0);

    // Republishing to NEW_URL stamps OLD_URL onto the legacy tombstone and queues NEW_URL.
    const later = T0 + 6 * HOUR;
    expect(ingest(feedId, later, story(NEW_URL, later))).toBe(0);
    const job = testDb.db
      .prepare(
        `SELECT status, payload FROM jobs
         WHERE type = 'article_crawl'
           AND json_extract(payload, '$.articleId') = ?`,
      )
      .get(original!.id) as { status: string; payload: string };
    expect(job.status).toBe('queued');
    expect(JSON.parse(job.payload).articleUrl).toBe(NEW_URL);
  });

  it('allows enqueueArticleCrawlBackfill to recover an updated URL when no crawl is queued', () => {
    const feedId = addFullTextFeed();
    ingest(feedId, T0, story(OLD_URL, T0));
    const [original] = stored(feedId);
    settleArticleCrawlJob(original!.id, 'failed', {
      feedId,
      httpStatus: 404,
      retryable: false,
      errorMessage: 'HTTP 404',
      recordIfMissing: true,
      now: T0 + 1_000,
    });

    // Simulate the article URL updating without an active queued job (e.g. cap reached during ingest).
    testDb.db
      .prepare('UPDATE articles SET url = ? WHERE id = ?')
      .run(NEW_URL, original!.id);

    expect(enqueueArticleCrawlBackfill({ now: T0 + 2 * HOUR, limit: 10 })).toBe(
      1,
    );
    const job = testDb.db
      .prepare(
        `SELECT status, payload FROM jobs
         WHERE type = 'article_crawl'
           AND json_extract(payload, '$.articleId') = ?`,
      )
      .get(original!.id) as { status: string; payload: string };
    expect(job.status).toBe('queued');
    expect(JSON.parse(job.payload).articleUrl).toBe(NEW_URL);
  });

  it('does not re-crawl an already-crawled saved article after republication', () => {
    const feedId = addFullTextFeed();
    ingest(feedId, T0, story(OLD_URL, T0));
    const [original] = stored(feedId);
    testDb.db
      .prepare(
        `UPDATE articles
         SET saved = 1,
             body_origin = 'crawled',
             content = ?
         WHERE id = ?`,
      )
      .run(`<p>${'Saved full article body. '.repeat(30)}</p>`, original!.id);
    settleArticleCrawlJob(original!.id, 'completed', {
      feedId,
      result: { status: 'upgraded', upgraded: true },
      recordIfMissing: true,
      now: T0 + 1_000,
    });

    const later = T0 + 6 * HOUR;
    expect(ingest(feedId, later, story(NEW_URL, later))).toBe(0);
    expect(enqueueArticleCrawlBackfill({ now: later + 1_000, limit: 10 })).toBe(
      0,
    );
    const queuedCount = testDb.db
      .prepare(
        `SELECT COUNT(*) FROM jobs
         WHERE type = 'article_crawl'
           AND status = 'queued'
           AND json_extract(payload, '$.articleId') = ?`,
      )
      .pluck()
      .get(original!.id) as number;
    expect(queuedCount).toBe(0);
  });
});
