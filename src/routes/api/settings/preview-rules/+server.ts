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
  type FilterRuleFieldName,
  type ParsedFilterRuleSet,
} from '#lib/server/feed/filter-rules.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';

type GlobalPreviewArticleRow = {
  id: string;
  title: string | null;
  author: string | null;
  summary: string | null;
  url: string | null;
  categories: string | null;
  saved?: number | null;
  feed_id: string;
  feed_title: string | null;
  block_rules: string | null;
  keep_rules: string | null;
  mark_read_rules: string | null;
  auto_save_rules: string | null;
  auto_tag_rules: string | null;
};

type GlobalFilterRuleFieldName =
  | 'global_block_rules'
  | 'global_keep_rules'
  | 'global_mark_read_rules'
  | 'global_auto_save_rules'
  | 'global_auto_tag_rules';

function mapFilterRuleFieldToGlobalField(
  field: FilterRuleFieldName,
): GlobalFilterRuleFieldName {
  switch (field) {
    case 'block_rules':
      return 'global_block_rules';
    case 'keep_rules':
      return 'global_keep_rules';
    case 'mark_read_rules':
      return 'global_mark_read_rules';
    case 'auto_save_rules':
      return 'global_auto_save_rules';
    case 'auto_tag_rules':
      return 'global_auto_tag_rules';
  }
}

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const db = getDb();
  const existingGlobal = getGlobalFilterRules(db);
  const parsedFields = parseFeedFilterRulesFields(
    {
      ...(body.global_block_rules !== undefined
        ? { block_rules: body.global_block_rules }
        : {}),
      ...(body.global_keep_rules !== undefined
        ? { keep_rules: body.global_keep_rules }
        : {}),
      ...(body.global_mark_read_rules !== undefined
        ? { mark_read_rules: body.global_mark_read_rules }
        : {}),
      ...(body.global_auto_save_rules !== undefined
        ? { auto_save_rules: body.global_auto_save_rules }
        : {}),
      ...(body.global_auto_tag_rules !== undefined
        ? { auto_tag_rules: body.global_auto_tag_rules }
        : {}),
    },
    existingGlobal,
  );
  if (!parsedFields.valid) {
    return Response.json(
      {
        error: parsedFields.error,
        field: mapFilterRuleFieldToGlobalField(parsedFields.field),
      },
      { status: 400 },
    );
  }

  const rows = db
    .prepare(
      `SELECT
         a.id,
         a.title,
         a.author,
         a.summary,
         a.url,
         a.categories,
         f.id AS feed_id,
         COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS feed_title,
         f.block_rules,
         f.keep_rules,
         f.mark_read_rules,
         f.auto_save_rules,
         f.auto_tag_rules
       FROM articles a
       INNER JOIN feeds f ON f.id = a.feed_id
       WHERE f.enabled = 1
         AND ${excludeSavedPagesFeedSql('f', db)}
       ORDER BY COALESCE(a.published_at, a.fetched_at) DESC, a.fetched_at DESC, a.id DESC
       LIMIT ?`,
    )
    .all(FILTER_RULE_PREVIEW_ARTICLE_LIMIT) as GlobalPreviewArticleRow[];

  const draftGlobalRules = parseFilterRuleSet({
    blockRules: parsedFields.blockRules,
    keepRules: parsedFields.keepRules,
    markReadRules: parsedFields.markReadRules,
    autoSaveRules: parsedFields.autoSaveRules,
    autoTagRules: parsedFields.autoTagRules,
  });

  const parsedFeedRulesByFeedId = new Map<string, ParsedFilterRuleSet>();
  const getParsedFeedRules = (row: GlobalPreviewArticleRow) => {
    const cached = parsedFeedRulesByFeedId.get(row.feed_id);
    if (cached) return cached;
    const parsed = parseFilterRuleSet({
      blockRules: row.block_rules,
      keepRules: row.keep_rules,
      markReadRules: row.mark_read_rules,
      autoSaveRules: row.auto_save_rules,
      autoTagRules: row.auto_tag_rules,
    });
    parsedFeedRulesByFeedId.set(row.feed_id, parsed);
    return parsed;
  };

  const preview = previewFilterRulesOnArticles(
    rows.map((row) => ({
      id: row.id,
      title: row.title,
      author: row.author,
      summary: row.summary,
      url: row.url,
      categories: row.categories,
      feedId: row.feed_id,
      feedTitle: row.feed_title || '',
      feedRules: getParsedFeedRules(row),
    })),
    draftGlobalRules,
    {
      articleLimit: FILTER_RULE_PREVIEW_ARTICLE_LIMIT,
      sampleLimit: FILTER_RULE_PREVIEW_SAMPLE_LIMIT,
    },
  );

  const unreadRows = db
    .prepare(
      `SELECT
         a.id,
         a.title,
         a.author,
         a.summary,
         a.url,
         a.categories,
         a.saved,
         f.id AS feed_id,
         COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS feed_title,
         f.block_rules,
         f.keep_rules,
         f.mark_read_rules,
         f.auto_save_rules,
         f.auto_tag_rules
       FROM articles a
       INNER JOIN feeds f ON f.id = a.feed_id
       WHERE f.enabled = 1
         AND ${excludeSavedPagesFeedSql('f', db)}
         AND a.hidden = 0
         AND a.read = 0
         AND a.rejected = 0
         AND a.thumbs_down = 0
         AND a.cleared_at IS NULL
       ORDER BY COALESCE(a.published_at, a.fetched_at) DESC, a.fetched_at DESC, a.id DESC
       LIMIT ?`,
    )
    .all(FILTER_RULE_RETROACTIVE_APPLY_LIMIT) as GlobalPreviewArticleRow[];

  const unreadPreview = previewFilterRulesOnUnreadArticles(
    db,
    unreadRows.map((row) => ({
      id: row.id,
      title: row.title,
      author: row.author,
      summary: row.summary,
      url: row.url,
      categories: row.categories,
      saved: row.saved,
      feedId: row.feed_id,
      feedTitle: row.feed_title || '',
      feedRules: getParsedFeedRules(row),
    })),
    draftGlobalRules,
    {
      articleLimit: FILTER_RULE_RETROACTIVE_APPLY_LIMIT,
    },
  );

  return Response.json({
    ...preview,
    unreadPreview,
  });
};
