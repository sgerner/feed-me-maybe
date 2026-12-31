import type { RequestHandler } from './$types';
import {
  FILTER_RULE_PREVIEW_ARTICLE_LIMIT,
  FILTER_RULE_PREVIEW_SAMPLE_LIMIT,
  FILTER_RULE_RETROACTIVE_APPLY_LIMIT,
} from '#lib/filter-rule-preview.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  getGlobalFilterRules,
  parseFeedFilterRulesFields,
  parseFilterRuleSet,
  previewFilterRulesOnArticles,
  previewFilterRulesOnUnreadArticles,
} from '#lib/server/feed/filter-rules.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';

type FeedRow = {
  id: string;
  block_rules: string | null;
  keep_rules: string | null;
  mark_read_rules: string | null;
  auto_save_rules: string | null;
  auto_tag_rules: string | null;
};

type ArticlePreviewRow = {
  id: string;
  title: string | null;
  author: string | null;
  summary: string | null;
  url: string | null;
  categories: string | null;
  saved?: number | null;
};

export const POST: RequestHandler = async ({ params, request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const db = getDb();
  const feed = db
    .prepare(
      `SELECT id, block_rules, keep_rules, mark_read_rules, auto_save_rules, auto_tag_rules
       FROM feeds
       WHERE id = ?
         AND ${excludeSavedPagesFeedSql(undefined, db)}`,
    )
    .get(params.id) as FeedRow | undefined;
  if (!feed) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  const parsedFields = parseFeedFilterRulesFields(body, {
    blockRules: feed.block_rules ?? '',
    keepRules: feed.keep_rules ?? '',
    markReadRules: feed.mark_read_rules ?? '',
    autoSaveRules: feed.auto_save_rules ?? '',
    autoTagRules: feed.auto_tag_rules ?? '',
  });
  if (!parsedFields.valid) {
    return Response.json(
      { error: parsedFields.error, field: parsedFields.field },
      { status: 400 },
    );
  }

  const articles = db
    .prepare(
      `SELECT id, title, author, summary, url, categories
       FROM articles
       WHERE feed_id = ?
       ORDER BY COALESCE(published_at, fetched_at) DESC, fetched_at DESC, id DESC
       LIMIT ?`,
    )
    .all(params.id, FILTER_RULE_PREVIEW_ARTICLE_LIMIT) as ArticlePreviewRow[];

  const draftFeedRules = parseFilterRuleSet({
    blockRules: parsedFields.blockRules,
    keepRules: parsedFields.keepRules,
    markReadRules: parsedFields.markReadRules,
    autoSaveRules: parsedFields.autoSaveRules,
    autoTagRules: parsedFields.autoTagRules,
  });
  const savedGlobalRules = parseFilterRuleSet(getGlobalFilterRules(db));

  const preview = previewFilterRulesOnArticles(
    articles.map((article) => ({
      id: article.id,
      title: article.title,
      author: article.author,
      summary: article.summary,
      url: article.url,
      categories: article.categories,
      feedRules: draftFeedRules,
    })),
    savedGlobalRules,
    {
      articleLimit: FILTER_RULE_PREVIEW_ARTICLE_LIMIT,
      sampleLimit: FILTER_RULE_PREVIEW_SAMPLE_LIMIT,
    },
  );

  const unreadArticles = db
    .prepare(
      `SELECT id, title, author, summary, url, categories, saved
       FROM articles
       WHERE feed_id = ?
         AND hidden = 0
         AND read = 0
         AND rejected = 0
         AND thumbs_down = 0
         AND cleared_at IS NULL
       ORDER BY COALESCE(published_at, fetched_at) DESC, fetched_at DESC, id DESC
       LIMIT ?`,
    )
    .all(params.id, FILTER_RULE_RETROACTIVE_APPLY_LIMIT) as ArticlePreviewRow[];

  const unreadPreview = previewFilterRulesOnUnreadArticles(
    db,
    unreadArticles.map((article) => ({
      id: article.id,
      title: article.title,
      author: article.author,
      summary: article.summary,
      url: article.url,
      categories: article.categories,
      saved: article.saved,
      feedRules: draftFeedRules,
    })),
    savedGlobalRules,
    {
      articleLimit: FILTER_RULE_RETROACTIVE_APPLY_LIMIT,
    },
  );

  return Response.json({
    ...preview,
    unreadPreview,
  });
};
