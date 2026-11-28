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
        .get(feedId) as
        | {
            id: string;
            title: string | null;
            url: string | null;
            site_url: string | null;
            category: string | null;
          }
        | undefined)
    : undefined;

  const feed: WebhookFeedMetadata = {
    id: feedRow?.id ?? feedId,
    title: feedRow?.title ?? '',
    url: feedRow?.url ?? '',
    site_url: feedRow?.site_url ?? '',
    category: feedRow?.category ?? '',
  };

  return {
    article: {
      ...article,
      feed_title: feed.title,
      feed_url: feed.url,
      feed_site_url: feed.site_url,
      feed_category: feed.category,
      feed,
    },
    feed,
  };
}
