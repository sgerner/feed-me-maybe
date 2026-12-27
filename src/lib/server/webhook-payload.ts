import { getDb } from '#lib/server/db/index.ts';

export type WebhookFeedMetadata = {
  id: string;
  title: string;
  url: string;
  site_url: string;
  category: string;
};

export type ArticleWebhookPayload = {
  article: Record<string, unknown> & {
    feed_title: string;
    feed_url: string;
    feed_site_url: string;
    feed_category: string;
    feed: WebhookFeedMetadata;
  };
  feed: WebhookFeedMetadata;
};

const BATCH_CHUNK_SIZE = 500;

type FeedRow = {
  id: string;
  title: string | null;
  url: string | null;
  site_url: string | null;
  category: string | null;
};

function toWebhookFeedMetadata(
  feedId: string,
  feedRow: FeedRow | undefined,
): WebhookFeedMetadata {
  return {
    id: feedRow?.id ?? feedId,
    title: feedRow?.title ?? '',
    url: feedRow?.url ?? '',
    site_url: feedRow?.site_url ?? '',
    category: feedRow?.category ?? '',
  };
}

/** The reader's private note must never leave the app. */
function stripPrivateFields(
  row: Record<string, unknown>,
): Record<string, unknown> {
  delete row.note;
  delete row.note_updated_at;
  return row;
}

export function buildArticleWebhookPayload(
  articleId: string,
  db = getDb(),
): ArticleWebhookPayload | null {
  const article = db
    .prepare('SELECT * FROM articles WHERE id = ?')
    .get(articleId) as Record<string, unknown> | undefined;
  if (!article) return null;

  const feedId = String(article.feed_id || '');
  const feedRow = feedId
    ? (db
        .prepare(
          'SELECT id, title, url, site_url, category FROM feeds WHERE id = ?',
        )
        .get(feedId) as FeedRow | undefined)
    : undefined;

  const feed = toWebhookFeedMetadata(feedId, feedRow);

  return {
    article: {
      ...stripPrivateFields(article),
      feed_title: feed.title,
      feed_url: feed.url,
      feed_site_url: feed.site_url,
      feed_category: feed.category,
      feed,
    },
    feed,
  };
}

export function buildArticleWebhookPayloadsBatch(
  articleIds: readonly string[],
  db = getDb(),
): Map<string, ArticleWebhookPayload> {
  const result = new Map<string, ArticleWebhookPayload>();
  const uniqueIds = [...new Set(articleIds.filter(Boolean))];
  if (uniqueIds.length === 0) return result;

  const articlesById = new Map<string, Record<string, unknown>>();
  const feedIds = new Set<string>();
  for (let offset = 0; offset < uniqueIds.length; offset += BATCH_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + BATCH_CHUNK_SIZE);
    const rows = db
      .prepare(
        `SELECT * FROM articles WHERE id IN (${chunk.map(() => '?').join(', ')})`,
      )
      .all(...chunk) as Array<Record<string, unknown>>;
    for (const row of rows) {
      if (typeof row.id === 'string') {
        articlesById.set(row.id, row);
        const feedId = String(row.feed_id || '');
        if (feedId) feedIds.add(feedId);
      }
    }
  }

  const feedsById = new Map<string, FeedRow>();
  const uniqueFeedIds = [...feedIds];
  for (
    let offset = 0;
    offset < uniqueFeedIds.length;
    offset += BATCH_CHUNK_SIZE
  ) {
    const chunk = uniqueFeedIds.slice(offset, offset + BATCH_CHUNK_SIZE);
    const rows = db
      .prepare(
        `SELECT id, title, url, site_url, category FROM feeds WHERE id IN (${chunk.map(() => '?').join(', ')})`,
      )
      .all(...chunk) as FeedRow[];
    for (const row of rows) {
      feedsById.set(row.id, row);
    }
  }

  for (const [id, article] of articlesById.entries()) {
    const feedId = String(article.feed_id || '');
    const feed = toWebhookFeedMetadata(feedId, feedsById.get(feedId));
    result.set(id, {
      article: {
        ...stripPrivateFields(article),
        feed_title: feed.title,
        feed_url: feed.url,
        feed_site_url: feed.site_url,
        feed_category: feed.category,
        feed,
      },
      feed,
    });
  }

  return result;
}
