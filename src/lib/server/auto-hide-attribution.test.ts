import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '#lib/server/db/index.ts';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import {
  applyPreferenceModelToArticle,
  applyPreferenceModelToArticles,
  getPreferenceStateForArticle,
  resolveAutoHideAttributionForArticles,
} from '#lib/server/preferences.ts';
import { listRecoveryArticles } from '#lib/server/article-state.ts';
import { getFeedArticles } from '#lib/server/feed/articles.ts';
import { applySettingsMutation } from '#lib/server/settings.ts';
import { GET as getArticlesApi } from '../../routes/api/articles/+server.ts';
import { load as loadArticleReader } from '../../routes/articles/[id]/+page.server.ts';
import { searchArticles } from '#lib/server/search.ts';

function seedFeed(db: ReturnType<typeof getDb>, id: string, now: number) {
  db.prepare(
    `INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, ?)`,
  ).run(id, `https://example.com/${id}.xml`, `Feed ${id}`, now, now);
}

function seedArticle(
  db: ReturnType<typeof getDb>,
  opts: {
    id: string;
    feedId: string;
    title: string;
    author?: string;
    publishedAt: number;
    hidden?: number;
    topics?: string[];
    entities?: string[];
    contentType?: string;
    signals?: string[];
    now: number;
  },
) {
  db.prepare(
    `INSERT OR REPLACE INTO articles
      (id, feed_id, url, title, author, summary, content, hidden, read, saved,
       published_at, fetched_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
  ).run(
    opts.id,
    opts.feedId,
    `https://example.com/${opts.id}`,
    opts.title,
    opts.author ?? 'Sponsor Desk',
    `Summary for ${opts.title}`,
    `Content for ${opts.title}`,
    opts.hidden ?? 0,
    opts.publishedAt,
    opts.publishedAt,
    opts.now,
    opts.now,
  );

  if (opts.topics || opts.entities || opts.contentType || opts.signals) {
    db.prepare(
      `INSERT OR REPLACE INTO article_ai_metadata
        (article_id, analysis_status, topics, entities, content_type, signals,
         ai_relevance_score, quality_score, novelty_score, created_at)
       VALUES (?, 'ready', ?, ?, ?, ?, 0.2, 0.2, 0.2, ?)`,
    ).run(
      opts.id,
      JSON.stringify(opts.topics ?? []),
      JSON.stringify(opts.entities ?? []),
      opts.contentType ?? '',
      JSON.stringify(opts.signals ?? []),
      opts.now,
    );
  }
}

function seedNegativePreference(
  db: ReturnType<typeof getDb>,
  opts: {
    id: string;
    type: string;
    label: string;
    strength?: number;
    evidenceCount?: number;
    now: number;
  },
) {
  const strength = opts.strength ?? 0.95;
  const evidenceCount = opts.evidenceCount ?? 5;
  db.prepare(
    `INSERT OR REPLACE INTO user_preference_memory
      (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at)
     VALUES (?, ?, ?, 'negative', ?, ?, ?, ?, ?)`,
  ).run(
    opts.id,
    opts.label,
    opts.type,
    strength,
    strength * 2,
    evidenceCount,
    opts.now,
    opts.now,
  );
}

describe('auto-hide attribution persistence and hidden feed pagination', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-auto-hide-attr-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('persists top 3 negative matchedFeatures in single and batch auto-hides', () => {
    const db = getDb();
    const now = Date.now();
    seedFeed(db, 'feed-attr', now);

    // Seed 4 negative preferences that all match the articles so we verify the cap of 3
    seedNegativePreference(db, {
      id: 'pref-content-sponsored',
      type: 'content_type',
      label: 'content_type:sponsored',
      strength: 0.98,
      evidenceCount: 6,
      now,
    });
    seedNegativePreference(db, {
      id: 'pref-topic-markets',
      type: 'topic',
      label: 'topic:markets',
      strength: 0.95,
      evidenceCount: 5,
      now,
    });
    seedNegativePreference(db, {
      id: 'pref-author-desk',
      type: 'author',
      label: 'author:sponsor desk',
      strength: 0.9,
      evidenceCount: 5,
      now,
    });
    seedNegativePreference(db, {
      id: 'pref-topic-webinar',
      type: 'topic',
      label: 'topic:webinar',
      strength: 0.4,
      evidenceCount: 4,
      now,
    });

    seedArticle(db, {
      id: 'single-auto',
      feedId: 'feed-attr',
      title: 'Markets Webinar Recap',
      author: 'Sponsor Desk',
      publishedAt: now - 1000,
      topics: ['markets', 'webinar'],
      contentType: 'sponsored',
      now,
    });
    seedArticle(db, {
      id: 'batch-auto',
      feedId: 'feed-attr',
      title: 'Markets Webinar Round-up',
      author: 'Sponsor Desk',
      publishedAt: now - 2000,
      topics: ['markets', 'webinar'],
      contentType: 'sponsored',
      now,
    });

    const state = getPreferenceStateForArticle('single-auto', { db, now });
    expect(state.matchedFeatures).toHaveLength(3);
    expect(state.matchedFeatures[0]!.contribution).toBeLessThanOrEqual(
      state.matchedFeatures[1]!.contribution,
    );
    expect(state.matchedFeatures[1]!.contribution).toBeLessThanOrEqual(
      state.matchedFeatures[2]!.contribution,
    );

    // Single auto-hide
    applyPreferenceModelToArticle('single-auto', { db, now });
    const singleInteraction = db
      .prepare(
        `SELECT metadata FROM user_interactions
         WHERE article_id = 'single-auto' AND interaction_type = 'hide'`,
      )
      .get() as { metadata: string } | undefined;
    expect(singleInteraction).toBeDefined();
    const singleMeta = JSON.parse(singleInteraction!.metadata) as {
      auto: boolean;
      reason: string;
      matchedFeatures: Array<{
        id: string;
        type: string;
        label: string;
        contribution: number;
      }>;
    };
    expect(singleMeta.auto).toBe(true);
    expect(singleMeta.reason).toBe('preference_model');
    expect(singleMeta.matchedFeatures).toHaveLength(3);
    for (const entry of singleMeta.matchedFeatures) {
      expect(entry.id).toBeTruthy();
      expect(entry.type).toBeTruthy();
      expect(entry.label).toBeTruthy();
      expect(entry.contribution).toBeLessThan(0);
    }

    // Batch auto-hide
    const batchHidden = applyPreferenceModelToArticles(['batch-auto'], {
      db,
      now,
    });
    expect(batchHidden.has('batch-auto')).toBe(true);
    const batchInteraction = db
      .prepare(
        `SELECT metadata FROM user_interactions
         WHERE article_id = 'batch-auto' AND interaction_type = 'hide'`,
      )
      .get() as { metadata: string } | undefined;
    expect(batchInteraction).toBeDefined();
    const batchMeta = JSON.parse(batchInteraction!.metadata) as {
      matchedFeatures: Array<{
        id: string;
        type: string;
        label: string;
        contribution: number;
      }>;
    };
    expect(batchMeta.matchedFeatures).toHaveLength(3);
  });

  it('exposes persisted & fallback attribution on recovery and feed queries, and marks archived chips inactive with undo', () => {
    const db = getDb();
    const now = Date.now();
    seedFeed(db, 'feed-rec', now);

    seedNegativePreference(db, {
      id: 'pref-topic-crypto',
      type: 'topic',
      label: 'topic:crypto',
      strength: 0.95,
      evidenceCount: 5,
      now,
    });
    seedNegativePreference(db, {
      id: 'pref-content-podcast',
      type: 'content_type',
      label: 'content_type:podcast',
      strength: 0.95,
      evidenceCount: 5,
      now,
    });
    seedNegativePreference(db, {
      id: 'pref-topic-sponsored',
      type: 'topic',
      label: 'topic:sponsored',
      strength: 0.95,
      evidenceCount: 5,
      now,
    });

    // Article 1: matches all 3 -> stays auto-hidden even after archiving 1 preference
    seedArticle(db, {
      id: 'persisted-hidden',
      feedId: 'feed-rec',
      title: 'Crypto Sponsored Podcast Episode 42',
      publishedAt: now - 1000,
      topics: ['crypto', 'sponsored'],
      contentType: 'podcast',
      now,
    });
    applyPreferenceModelToArticle('persisted-hidden', { db, now });

    // Article 2: matches only crypto + podcast -> restored when crypto is archived
    seedArticle(db, {
      id: 'reconciled-hidden',
      feedId: 'feed-rec',
      title: 'Crypto Podcast Only',
      publishedAt: now - 1500,
      topics: ['crypto'],
      contentType: 'podcast',
      now,
    });
    applyPreferenceModelToArticle('reconciled-hidden', { db, now });

    // Article 3: legacy auto-hidden row with bare metadata (no matchedFeatures)
    seedArticle(db, {
      id: 'legacy-hidden',
      feedId: 'feed-rec',
      title: 'Legacy Crypto Episode',
      publishedAt: now - 2000,
      hidden: 1,
      topics: ['crypto', 'sponsored'],
      contentType: 'podcast',
      now,
    });
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, 'hide', ?, ?)`,
    ).run(
      'ui-legacy',
      'legacy-hidden',
      now - 2000,
      '{"auto":true,"reason":"preference_model"}',
    );

    const recovery = listRecoveryArticles({ reason: 'preference_model' });
    const persistedItem = recovery.articles.find(
      (a) => a.id === 'persisted-hidden',
    );
    const legacyItem = recovery.articles.find((a) => a.id === 'legacy-hidden');
    expect(persistedItem?.matchedFeatures?.length).toBe(3);
    expect(persistedItem?.matchedFeatures?.every((f) => f.active)).toBe(true);
    expect(legacyItem?.matchedFeatures?.length).toBe(3);
    expect(legacyItem?.matchedFeatures?.every((f) => f.active)).toBe(true);

    const feedHidden = getFeedArticles({
      feedId: 'feed-rec',
      showHiddenContent: true,
    });
    expect(feedHidden.articles).toHaveLength(3);
    expect(feedHidden.articles[0]?.matched_features).toHaveLength(3);

    // Archive pref-topic-crypto: reconciles reconciled-hidden (restoredCount >= 1)
    // while persisted-hidden stays auto-hidden with topic:crypto chip marked inactive
    const deleteRes = applySettingsMutation(
      'delete_pref_pref-topic-crypto',
      'true',
    );
    expect(deleteRes.success).toBe(true);
    expect(deleteRes.restoredCount).toBeGreaterThanOrEqual(1);

    const reconciledRow = db
      .prepare('SELECT hidden FROM articles WHERE id = ?')
      .get('reconciled-hidden') as { hidden: number };
    expect(reconciledRow.hidden).toBe(0);

    const attributionAfterArchive = resolveAutoHideAttributionForArticles(db, [
      'persisted-hidden',
    ]);
    const persistedChips =
      attributionAfterArchive.get('persisted-hidden') ?? [];
    const archivedChip = persistedChips.find((f) => f.label === 'topic:crypto');
    expect(archivedChip?.active).toBe(false);

    // Restore via undo
    const restoreRes = applySettingsMutation(
      'restore_pref_pref-topic-crypto',
      'true',
    );
    expect(restoreRes.success).toBe(true);
    const attributionAfterRestore = resolveAutoHideAttributionForArticles(db, [
      'persisted-hidden',
    ]);
    const restoredChip = (
      attributionAfterRestore.get('persisted-hidden') ?? []
    ).find((f) => f.label === 'topic:crypto');
    expect(restoredChip?.active).toBe(true);
  });

  it('paginates 45 auto-hidden stories via /api/articles and traverses all 45 via reader neighbors', async () => {
    const db = getDb();
    const now = Date.now();
    seedFeed(db, 'feed-45', now);

    for (let i = 1; i <= 45; i += 1) {
      const id = `hidden-${String(i).padStart(2, '0')}`;
      const ts = now - i * 1_000;
      seedArticle(db, {
        id,
        feedId: 'feed-45',
        title: `Auto Hidden Story ${i}`,
        publishedAt: ts,
        hidden: 1,
        now,
      });
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES (?, ?, 'hide', ?, ?)`,
      ).run(
        `ui-${id}`,
        id,
        ts,
        JSON.stringify({
          auto: true,
          reason: 'preference_model',
          matchedFeatures: [
            {
              id: 'pref-1',
              type: 'topic',
              label: 'markets',
              contribution: -1.2,
            },
          ],
        }),
      );
    }

    // Page 1 via /api/articles
    const res1 = await getArticlesApi({
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/api/articles?feedId=feed-45&showHidden=1&sort=newest&limit=25',
      ),
    } as never);
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      articles: Array<{ id: string; matched_features?: unknown[] }>;
      totalArticles: number;
      nextCursor: string | null;
      snapshotAt: number;
      snapshotRevision: number;
    };
    expect(body1.totalArticles).toBe(45);
    expect(body1.articles).toHaveLength(25);
    expect(body1.articles[0]?.id).toBe('hidden-01');
    expect(body1.articles[0]?.matched_features).toHaveLength(1);
    expect(body1.nextCursor).toBeTruthy();

    // Page 2 via cursor
    const res2 = await getArticlesApi({
      locals: { sessionId: 'sess' },
      url: new URL(
        `http://localhost/api/articles?feedId=feed-45&showHidden=1&sort=newest&limit=25&cursor=${encodeURIComponent(body1.nextCursor!)}&snapshotAt=${body1.snapshotAt}&snapshotRevision=${body1.snapshotRevision}`,
      ),
    } as never);
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as {
      articles: Array<{ id: string }>;
      totalArticles: number;
      nextCursor: string | null;
    };
    expect(body2.totalArticles).toBe(45);
    expect(body2.articles).toHaveLength(20);
    expect(body2.articles[0]?.id).toBe('hidden-26');
    expect(body2.articles[19]?.id).toBe('hidden-45');
    expect(body2.nextCursor).toBeNull();

    // Reader neighbor traversal past item 30
    const readerItem35 = (await loadArticleReader({
      params: { id: 'hidden-35' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/hidden-35?from=%2Ffeeds%2Ffeed-45%3FshowHidden%3D1%26sort%3Dnewest',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(readerItem35.neighbors).toEqual({
      previous: 'hidden-34',
      next: 'hidden-36',
    });

    const readerItem45 = (await loadArticleReader({
      params: { id: 'hidden-45' },
      locals: { sessionId: 'sess' },
      url: new URL(
        'http://localhost/articles/hidden-45?from=%2Ffeeds%2Ffeed-45%3FshowHidden%3D1%26sort%3Dnewest',
      ),
    } as never)) as {
      neighbors: { previous: string | null; next: string | null };
    };
    expect(readerItem45.neighbors).toEqual({
      previous: 'hidden-44',
      next: null,
    });
  });

  it('exposes matched_features on /articles/[id] loader and hideReason + matchedFeatures on searchArticles for preference_model hides', async () => {
    const db = getDb();
    const now = Date.now();
    seedFeed(db, 'feed-reader-search', now);

    db.prepare(
      `INSERT INTO user_preference_memory
       (id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at)
       VALUES (?, 'topic', 'topic:crypto', 'negative', 0.9, 1.8, 3, ?, ?)`,
    ).run('pref-reader-crypto', now, now);

    seedArticle(db, {
      id: 'pref-hidden-story',
      feedId: 'feed-reader-search',
      title: 'Crypto Sync Engine Story',
      publishedAt: now - 1000,
      hidden: 1,
      now,
    });
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, 'hide', ?, ?)`,
    ).run(
      'ui-pref-hidden-story',
      'pref-hidden-story',
      now - 500,
      JSON.stringify({
        auto: true,
        reason: 'preference_model',
        matchedFeatures: [
          {
            id: 'pref-reader-crypto',
            type: 'topic',
            label: 'topic:crypto',
            contribution: -1.4,
          },
        ],
      }),
    );

    seedArticle(db, {
      id: 'manual-hidden-story',
      feedId: 'feed-reader-search',
      title: 'Manual Hidden Sync Story',
      publishedAt: now - 2000,
      hidden: 1,
      now,
    });
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, 'hide', ?, ?)`,
    ).run('ui-manual-hidden-story', 'manual-hidden-story', now - 400, '{}');

    // Reader server loader attaches matched_features for preference_model hides
    const readerPref = (await loadArticleReader({
      params: { id: 'pref-hidden-story' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/pref-hidden-story'),
    } as never)) as {
      article: {
        hide_reason: string | null;
        matched_features?: Array<{
          id: string;
          label: string;
          active: boolean;
        }>;
      };
    };
    expect(readerPref.article.hide_reason).toBe('preference_model');
    expect(readerPref.article.matched_features).toEqual([
      expect.objectContaining({
        id: 'pref-reader-crypto',
        label: 'topic:crypto',
        active: true,
      }),
    ]);

    // Reader server loader omits matched_features for manually hidden articles
    const readerManual = (await loadArticleReader({
      params: { id: 'manual-hidden-story' },
      locals: { sessionId: 'sess' },
      url: new URL('http://localhost/articles/manual-hidden-story'),
    } as never)) as {
      article: {
        hide_reason: string | null;
        matched_features?: unknown;
      };
    };
    expect(readerManual.article.hide_reason).toBe('manual_hide');
    expect(readerManual.article.matched_features).toBeUndefined();

    // searchArticles exposes hideReason and batch-resolved matchedFeatures
    const searchRes = searchArticles({ query: 'is:hidden' });
    const prefSearchRow = searchRes.articles.find(
      (a) => a.id === 'pref-hidden-story',
    );
    const manualSearchRow = searchRes.articles.find(
      (a) => a.id === 'manual-hidden-story',
    );
    expect(prefSearchRow?.hideReason).toBe('preference_model');
    expect(prefSearchRow?.matchedFeatures).toEqual([
      expect.objectContaining({
        id: 'pref-reader-crypto',
        label: 'topic:crypto',
        active: true,
      }),
    ]);
    expect(manualSearchRow?.hideReason).toBe('manual_hide');
    expect(manualSearchRow?.matchedFeatures).toBeUndefined();
  });
});
