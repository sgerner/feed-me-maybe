import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { parseJsonTextArray, stripHtml } from '#lib/server/normalization.ts';
import { isArticleExemptFromAutoHide } from '#lib/server/preferences.ts';

export const MAX_FEED_FILTER_RULES_CHARS = 4000;
export const GLOBAL_BLOCK_RULES_SETTING_KEY = 'global_block_rules';
export const GLOBAL_KEEP_RULES_SETTING_KEY = 'global_keep_rules';
export const GLOBAL_MARK_READ_RULES_SETTING_KEY = 'global_mark_read_rules';
export const GLOBAL_AUTO_SAVE_RULES_SETTING_KEY = 'global_auto_save_rules';

export type FilterRuleField = 'any' | 'title' | 'author' | 'url' | 'tag';

export type FilterRuleType = 'block' | 'keep';

export type FilterRuleActionType = 'auto_save' | 'mark_read';

export type FilterRuleFieldName =
  'block_rules' | 'keep_rules' | 'mark_read_rules' | 'auto_save_rules';

export type FilterRuleScope = 'feed' | 'global';

export type ParsedFilterRule = {
  raw: string;
  field: FilterRuleField;
  needle: string;
};

export type FeedFilterRulesInput = {
  blockRules?: string | null;
  keepRules?: string | null;
  markReadRules?: string | null;
  autoSaveRules?: string | null;
};

export type FilterRuleArticleInput = {
  id: string;
  title?: string | null;
  author?: string | null;
  summary?: string | null;
  url?: string | null;
  categories?: readonly string[] | string | null;
};

export type FilterRuleEvaluationResult =
  | { hide: false }
  | {
      hide: true;
      ruleType: FilterRuleType;
      matchedRule: string;
    };

export type CombinedFilterRuleEvaluationResult =
  | { hide: false }
  | {
      hide: true;
      ruleType: FilterRuleType;
      ruleScope: FilterRuleScope;
      matchedRule: string;
    };

export type CombinedActionFilterRuleEvaluationResult =
  | { action: 'none' }
  | {
      action: FilterRuleActionType;
      ruleScope: FilterRuleScope;
      matchedRule: string;
    };

export type ParsedFeedFilterRulesFieldsResult =
  | {
      valid: true;
      blockRulesProvided: boolean;
      keepRulesProvided: boolean;
      markReadRulesProvided: boolean;
      autoSaveRulesProvided: boolean;
      blockRules: string;
      keepRules: string;
      markReadRules: string;
      autoSaveRules: string;
    }
  | {
      valid: false;
      error: string;
      field: FilterRuleFieldName;
    };

const FIELD_PREFIX_MAP: Record<string, FilterRuleField> = {
  title: 'title',
  author: 'author',
  url: 'url',
  tag: 'tag',
};

/**
 * Normalize newline-separated rule text: convert CRLF to LF, trim each line,
 * and drop blank lines so storage and comparison stay deterministic.
 */
export function normalizeFeedFilterRulesText(
  raw: string | null | undefined,
): string {
  if (!raw) return '';
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.join('\n');
}

export function parseFeedFilterRulesFields(
  body: Record<string, unknown>,
  existing: {
    blockRules: string;
    keepRules: string;
    markReadRules?: string;
    autoSaveRules?: string;
  },
): ParsedFeedFilterRulesFieldsResult {
  const blockRulesProvided = body.block_rules !== undefined;
  const keepRulesProvided = body.keep_rules !== undefined;
  const markReadRulesProvided = body.mark_read_rules !== undefined;
  const autoSaveRulesProvided = body.auto_save_rules !== undefined;

  let nextBlockRules = existing.blockRules;
  let nextKeepRules = existing.keepRules;
  let nextMarkReadRules = existing.markReadRules ?? '';
  let nextAutoSaveRules = existing.autoSaveRules ?? '';

  if (blockRulesProvided) {
    if (body.block_rules !== null && typeof body.block_rules !== 'string') {
      return {
        valid: false,
        error: 'block_rules must be text',
        field: 'block_rules',
      };
    }
    nextBlockRules = normalizeFeedFilterRulesText(body.block_rules ?? '');
  }

  if (keepRulesProvided) {
    if (body.keep_rules !== null && typeof body.keep_rules !== 'string') {
      return {
        valid: false,
        error: 'keep_rules must be text',
        field: 'keep_rules',
      };
    }
    nextKeepRules = normalizeFeedFilterRulesText(body.keep_rules ?? '');
  }

  if (markReadRulesProvided) {
    if (
      body.mark_read_rules !== null &&
      typeof body.mark_read_rules !== 'string'
    ) {
      return {
        valid: false,
        error: 'mark_read_rules must be text',
        field: 'mark_read_rules',
      };
    }
    nextMarkReadRules = normalizeFeedFilterRulesText(
      body.mark_read_rules ?? '',
    );
  }

  if (autoSaveRulesProvided) {
    if (
      body.auto_save_rules !== null &&
      typeof body.auto_save_rules !== 'string'
    ) {
      return {
        valid: false,
        error: 'auto_save_rules must be text',
        field: 'auto_save_rules',
      };
    }
    nextAutoSaveRules = normalizeFeedFilterRulesText(
      body.auto_save_rules ?? '',
    );
  }

  const combinedLength =
    nextBlockRules.length +
    nextKeepRules.length +
    nextMarkReadRules.length +
    nextAutoSaveRules.length;
  if (combinedLength > MAX_FEED_FILTER_RULES_CHARS) {
    const candidates: Array<{
      field: FilterRuleFieldName;
      provided: boolean;
      length: number;
    }> = [
      {
        field: 'block_rules',
        provided: blockRulesProvided,
        length: nextBlockRules.length,
      },
      {
        field: 'keep_rules',
        provided: keepRulesProvided,
        length: nextKeepRules.length,
      },
      {
        field: 'mark_read_rules',
        provided: markReadRulesProvided,
        length: nextMarkReadRules.length,
      },
      {
        field: 'auto_save_rules',
        provided: autoSaveRulesProvided,
        length: nextAutoSaveRules.length,
      },
    ];
    const providedCandidates = candidates.filter((entry) => entry.provided);
    const pool =
      providedCandidates.length > 0 ? providedCandidates : candidates;
    let longest = pool[0];
    for (const candidate of pool.slice(1)) {
      if (candidate.length > longest.length) {
        longest = candidate;
      }
    }
    return {
      valid: false,
      error: `Combined filter rules must be ${MAX_FEED_FILTER_RULES_CHARS} characters or fewer.`,
      field: longest.field,
    };
  }

  return {
    valid: true,
    blockRulesProvided,
    keepRulesProvided,
    markReadRulesProvided,
    autoSaveRulesProvided,
    blockRules: nextBlockRules,
    keepRules: nextKeepRules,
    markReadRules: nextMarkReadRules,
    autoSaveRules: nextAutoSaveRules,
  };
}

/**
 * Parse newline-separated plain substring rules with optional `title:`,
 * `author:`, `url:`, and `tag:` field prefixes. Blank lines and leading or
 * trailing whitespace are ignored.
 */
export function parseFilterRules(
  raw: string | null | undefined,
): ParsedFilterRule[] {
  if (!raw) return [];
  const rules: ParsedFilterRule[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const colonIndex = line.indexOf(':');
    if (colonIndex > 0) {
      const prefix = line.slice(0, colonIndex).trim().toLowerCase();
      if (Object.hasOwn(FIELD_PREFIX_MAP, prefix)) {
        const mappedField = FIELD_PREFIX_MAP[prefix];
        const pattern = line.slice(colonIndex + 1).trim();
        if (!pattern) continue;
        rules.push({
          raw: `${mappedField}:${pattern}`,
          field: mappedField,
          needle: pattern.toLowerCase(),
        });
        continue;
      }
    }

    rules.push({
      raw: line,
      field: 'any',
      needle: line.toLowerCase(),
    });
  }
  return rules;
}

function normalizeArticleCategories(
  categories: readonly string[] | string | null | undefined,
): string[] {
  if (!categories) return [];
  if (Array.isArray(categories)) {
    return categories
      .map((entry) => String(entry ?? '').trim())
      .filter((entry) => entry.length > 0);
  }
  if (typeof categories === 'string') {
    const trimmed = categories.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      return parseJsonTextArray(trimmed);
    }
    return trimmed
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return [];
}

function ruleMatchesArticle(
  rule: ParsedFilterRule,
  fields: {
    titleLower: string;
    authorLower: string;
    summaryLower: string;
    urlLower: string;
    tagsLower: string[];
  },
): boolean {
  switch (rule.field) {
    case 'title':
      return fields.titleLower.includes(rule.needle);
    case 'author':
      return fields.authorLower.includes(rule.needle);
    case 'url':
      return fields.urlLower.includes(rule.needle);
    case 'tag':
      return fields.tagsLower.some((tag) => tag.includes(rule.needle));
    case 'any':
      return (
        fields.titleLower.includes(rule.needle) ||
        fields.authorLower.includes(rule.needle) ||
        fields.summaryLower.includes(rule.needle) ||
        fields.tagsLower.some((tag) => tag.includes(rule.needle))
      );
  }
}

type NormalizedArticleFilterFields = {
  titleLower: string;
  authorLower: string;
  summaryLower: string;
  urlLower: string;
  tagsLower: string[];
};

function extractArticleFilterFields(
  article: Omit<FilterRuleArticleInput, 'id'>,
): NormalizedArticleFilterFields {
  return {
    titleLower: stripHtml(article.title || '').toLowerCase(),
    authorLower: stripHtml(article.author || '').toLowerCase(),
    summaryLower: stripHtml(article.summary || '').toLowerCase(),
    urlLower: (article.url || '').trim().toLowerCase(),
    tagsLower: normalizeArticleCategories(article.categories).map((tag) =>
      tag.toLowerCase(),
    ),
  };
}

function evaluateRulesAgainstFields(
  fields: NormalizedArticleFilterFields,
  parsed: {
    blockRules: readonly ParsedFilterRule[];
    keepRules: readonly ParsedFilterRule[];
  },
): FilterRuleEvaluationResult {
  for (const rule of parsed.blockRules) {
    if (ruleMatchesArticle(rule, fields)) {
      return {
        hide: true,
        ruleType: 'block',
        matchedRule: rule.raw,
      };
    }
  }

  if (parsed.keepRules.length > 0) {
    const matchedKeep = parsed.keepRules.some((rule) =>
      ruleMatchesArticle(rule, fields),
    );
    if (!matchedKeep) {
      return {
        hide: true,
        ruleType: 'keep',
        matchedRule: parsed.keepRules.map((rule) => rule.raw).join(', '),
      };
    }
  }

  return { hide: false };
}

/**
 * Evaluate deterministic block and keep rules for an article.
 * - Any block rule match hides the item (even if a keep rule also matches).
 * - If keep rules are present, an item must match at least one keep rule to
 *   remain visible.
 */
export function evaluateFeedFilterRules(
  article: Omit<FilterRuleArticleInput, 'id'>,
  parsed: {
    blockRules: readonly ParsedFilterRule[];
    keepRules: readonly ParsedFilterRule[];
  },
): FilterRuleEvaluationResult {
  if (parsed.blockRules.length === 0 && parsed.keepRules.length === 0) {
    return { hide: false };
  }

  return evaluateRulesAgainstFields(
    extractArticleFilterFields(article),
    parsed,
  );
}

function evaluateCombinedHideRulesAgainstFields(
  fields: NormalizedArticleFilterFields,
  parsed: {
    feedBlockRules: readonly ParsedFilterRule[];
    feedKeepRules: readonly ParsedFilterRule[];
    globalBlockRules: readonly ParsedFilterRule[];
    globalKeepRules: readonly ParsedFilterRule[];
  },
): CombinedFilterRuleEvaluationResult {
  if (parsed.feedBlockRules.length > 0) {
    const feedBlockDecision = evaluateRulesAgainstFields(fields, {
      blockRules: parsed.feedBlockRules,
      keepRules: [],
    });
    if (feedBlockDecision.hide) {
      return { ...feedBlockDecision, ruleScope: 'feed' };
    }
  }

  if (parsed.feedKeepRules.length > 0) {
    const feedKeepDecision = evaluateRulesAgainstFields(fields, {
      blockRules: [],
      keepRules: parsed.feedKeepRules,
    });
    if (feedKeepDecision.hide) {
      return { ...feedKeepDecision, ruleScope: 'feed' };
    }
    return { hide: false };
  }

  if (parsed.globalKeepRules.length > 0) {
    const globalKeepDecision = evaluateRulesAgainstFields(fields, {
      blockRules: [],
      keepRules: parsed.globalKeepRules,
    });
    if (globalKeepDecision.hide) {
      return { ...globalKeepDecision, ruleScope: 'global' };
    }
    return { hide: false };
  }

  if (parsed.globalBlockRules.length > 0) {
    const globalBlockDecision = evaluateRulesAgainstFields(fields, {
      blockRules: parsed.globalBlockRules,
      keepRules: [],
    });
    if (globalBlockDecision.hide) {
      return { ...globalBlockDecision, ruleScope: 'global' };
    }
  }

  return { hide: false };
}

function evaluateActionRulesAgainstFields(
  fields: NormalizedArticleFilterFields,
  parsed: {
    feedAutoSaveRules: readonly ParsedFilterRule[];
    globalAutoSaveRules: readonly ParsedFilterRule[];
    feedMarkReadRules: readonly ParsedFilterRule[];
    globalMarkReadRules: readonly ParsedFilterRule[];
  },
): CombinedActionFilterRuleEvaluationResult {
  for (const rule of parsed.feedAutoSaveRules) {
    if (ruleMatchesArticle(rule, fields)) {
      return {
        action: 'auto_save',
        ruleScope: 'feed',
        matchedRule: rule.raw,
      };
    }
  }

  for (const rule of parsed.globalAutoSaveRules) {
    if (ruleMatchesArticle(rule, fields)) {
      return {
        action: 'auto_save',
        ruleScope: 'global',
        matchedRule: rule.raw,
      };
    }
  }

  for (const rule of parsed.feedMarkReadRules) {
    if (ruleMatchesArticle(rule, fields)) {
      return {
        action: 'mark_read',
        ruleScope: 'feed',
        matchedRule: rule.raw,
      };
    }
  }

  for (const rule of parsed.globalMarkReadRules) {
    if (ruleMatchesArticle(rule, fields)) {
      return {
        action: 'mark_read',
        ruleScope: 'global',
        matchedRule: rule.raw,
      };
    }
  }

  return { action: 'none' };
}

/**
 * Evaluate combined per-feed and global rules in strict precedence order:
 * 1. Per-feed block rules hide matching articles first.
 * 2. Per-feed keep rules override global block rules for matching articles and
 *    hide non-matching articles.
 * 3. Global keep rules, when set and no per-feed keep rules exist, override
 *    global block rules for matching articles and hide non-matching articles.
 * 4. Global block rules hide remaining matching articles.
 */
export function evaluateCombinedFilterRules(
  article: Omit<FilterRuleArticleInput, 'id'>,
  parsed: {
    feedBlockRules: readonly ParsedFilterRule[];
    feedKeepRules: readonly ParsedFilterRule[];
    globalBlockRules: readonly ParsedFilterRule[];
    globalKeepRules: readonly ParsedFilterRule[];
  },
): CombinedFilterRuleEvaluationResult {
  if (
    parsed.feedBlockRules.length === 0 &&
    parsed.feedKeepRules.length === 0 &&
    parsed.globalBlockRules.length === 0 &&
    parsed.globalKeepRules.length === 0
  ) {
    return { hide: false };
  }

  return evaluateCombinedHideRulesAgainstFields(
    extractArticleFilterFields(article),
    parsed,
  );
}

/**
 * Evaluate combined per-feed and global action rules for a visible article:
 * 1. Per-feed auto-save rules take highest precedence.
 * 2. Global auto-save rules override mark-read rules so saved items stay unread.
 * 3. Per-feed mark-read rules run next.
 * 4. Global mark-read rules run last.
 */
export function evaluateCombinedActionFilterRules(
  article: Omit<FilterRuleArticleInput, 'id'>,
  parsed: {
    feedAutoSaveRules: readonly ParsedFilterRule[];
    globalAutoSaveRules: readonly ParsedFilterRule[];
    feedMarkReadRules: readonly ParsedFilterRule[];
    globalMarkReadRules: readonly ParsedFilterRule[];
  },
): CombinedActionFilterRuleEvaluationResult {
  if (
    parsed.feedAutoSaveRules.length === 0 &&
    parsed.globalAutoSaveRules.length === 0 &&
    parsed.feedMarkReadRules.length === 0 &&
    parsed.globalMarkReadRules.length === 0
  ) {
    return { action: 'none' };
  }

  return evaluateActionRulesAgainstFields(
    extractArticleFilterFields(article),
    parsed,
  );
}

export function getGlobalFilterRules(db: Database.Database): {
  blockRules: string;
  keepRules: string;
  markReadRules: string;
  autoSaveRules: string;
} {
  const rows = db
    .prepare('SELECT key, value FROM app_settings WHERE key IN (?, ?, ?, ?)')
    .all(
      GLOBAL_BLOCK_RULES_SETTING_KEY,
      GLOBAL_KEEP_RULES_SETTING_KEY,
      GLOBAL_MARK_READ_RULES_SETTING_KEY,
      GLOBAL_AUTO_SAVE_RULES_SETTING_KEY,
    ) as Array<{
    key: string;
    value: string;
  }>;
  let blockRules = '';
  let keepRules = '';
  let markReadRules = '';
  let autoSaveRules = '';
  for (const row of rows) {
    if (row.key === GLOBAL_BLOCK_RULES_SETTING_KEY) {
      blockRules = normalizeFeedFilterRulesText(row.value);
    } else if (row.key === GLOBAL_KEEP_RULES_SETTING_KEY) {
      keepRules = normalizeFeedFilterRulesText(row.value);
    } else if (row.key === GLOBAL_MARK_READ_RULES_SETTING_KEY) {
      markReadRules = normalizeFeedFilterRulesText(row.value);
    } else if (row.key === GLOBAL_AUTO_SAVE_RULES_SETTING_KEY) {
      autoSaveRules = normalizeFeedFilterRulesText(row.value);
    }
  }
  return { blockRules, keepRules, markReadRules, autoSaveRules };
}

function serializeFilterRuleMetadata(
  ruleType: FilterRuleType | FilterRuleActionType,
  matchedRule: string,
  ruleScope: FilterRuleScope,
): string {
  return JSON.stringify({
    auto: true,
    reason: 'filter_rule',
    rule_type: ruleType,
    rule_scope: ruleScope,
    matched_rule: matchedRule,
  });
}

/**
 * Evaluate a feed's and account's deterministic block/keep and action
 * (auto-save / mark-read) rules against newly ingested articles before
 * preference scoring, crawling, AI analysis, ranking, or webhook dispatch.
 *
 * Precedence:
 * 1. Block and keep hide rules run first so blocked items stay hidden.
 * 2. On visible items, auto-save rules override mark-read rules.
 *
 * Returns the set of article IDs hidden by filter rules.
 */
export function applyFeedFilterRulesToArticles(
  db: Database.Database,
  feedId: string,
  articles: readonly FilterRuleArticleInput[],
  options: {
    now?: number;
    onActions?: (actions: {
      autoSavedIds: Set<string>;
      markedReadIds: Set<string>;
    }) => void;
  } = {},
): Set<string> {
  const hiddenIds = new Set<string>();
  const autoSavedIds = new Set<string>();
  const markedReadIds = new Set<string>();
  if (!feedId || articles.length === 0) {
    options.onActions?.({ autoSavedIds, markedReadIds });
    return hiddenIds;
  }

  const feedRow = db
    .prepare(
      'SELECT block_rules, keep_rules, mark_read_rules, auto_save_rules FROM feeds WHERE id = ?',
    )
    .get(feedId) as
    | {
        block_rules: string | null;
        keep_rules: string | null;
        mark_read_rules: string | null;
        auto_save_rules: string | null;
      }
    | undefined;
  if (!feedRow) {
    options.onActions?.({ autoSavedIds, markedReadIds });
    return hiddenIds;
  }

  const globalRules = getGlobalFilterRules(db);
  const feedBlockRules = parseFilterRules(feedRow.block_rules);
  const feedKeepRules = parseFilterRules(feedRow.keep_rules);
  const feedMarkReadRules = parseFilterRules(feedRow.mark_read_rules);
  const feedAutoSaveRules = parseFilterRules(feedRow.auto_save_rules);
  const globalBlockRules = parseFilterRules(globalRules.blockRules);
  const globalKeepRules = parseFilterRules(globalRules.keepRules);
  const globalMarkReadRules = parseFilterRules(globalRules.markReadRules);
  const globalAutoSaveRules = parseFilterRules(globalRules.autoSaveRules);

  const hasHideRules =
    feedBlockRules.length > 0 ||
    feedKeepRules.length > 0 ||
    globalBlockRules.length > 0 ||
    globalKeepRules.length > 0;
  const hasActionRules =
    feedAutoSaveRules.length > 0 ||
    globalAutoSaveRules.length > 0 ||
    feedMarkReadRules.length > 0 ||
    globalMarkReadRules.length > 0;

  if (!hasHideRules && !hasActionRules) {
    options.onActions?.({ autoSavedIds, markedReadIds });
    return hiddenIds;
  }

  const now = options.now ?? Date.now();
  let hideArticleStmt: Database.Statement | null = null;
  let autoSaveArticleStmt: Database.Statement | null = null;
  let markReadArticleStmt: Database.Statement | null = null;
  let insertInteractionStmt: Database.Statement | null = null;
  let deleteRankingQueueStmt: Database.Statement | null = null;

  const getInsertInteractionStmt = (): Database.Statement => {
    if (!insertInteractionStmt) {
      insertInteractionStmt = db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      );
    }
    return insertInteractionStmt;
  };

  for (const article of articles) {
    const fields = extractArticleFilterFields(article);

    if (hasHideRules) {
      const hideDecision = evaluateCombinedHideRulesAgainstFields(fields, {
        feedBlockRules,
        feedKeepRules,
        globalBlockRules,
        globalKeepRules,
      });
      if (hideDecision.hide) {
        if (isArticleExemptFromAutoHide(article.id, db)) continue;

        if (!hideArticleStmt) {
          hideArticleStmt = db.prepare(
            'UPDATE articles SET hidden = 1, hidden_at = COALESCE(hidden_at, ?), state_version = state_version + 1, updated_at = ? WHERE id = ? AND hidden = 0',
          );
        }
        const updated = hideArticleStmt.run(now, now, article.id);
        if (updated.changes > 0) {
          getInsertInteractionStmt().run(
            crypto.randomUUID(),
            article.id,
            'hide',
            now,
            serializeFilterRuleMetadata(
              hideDecision.ruleType,
              hideDecision.matchedRule,
              hideDecision.ruleScope,
            ),
          );
          if (!deleteRankingQueueStmt) {
            deleteRankingQueueStmt = db.prepare(
              'DELETE FROM ranking_refresh_queue WHERE article_id = ?',
            );
          }
          deleteRankingQueueStmt.run(article.id);
          hiddenIds.add(article.id);
        }
        continue;
      }
    }

    if (!hasActionRules) continue;

    const actionDecision = evaluateActionRulesAgainstFields(fields, {
      feedAutoSaveRules,
      globalAutoSaveRules,
      feedMarkReadRules,
      globalMarkReadRules,
    });
    if (actionDecision.action === 'auto_save') {
      if (!autoSaveArticleStmt) {
        autoSaveArticleStmt = db.prepare(
          'UPDATE articles SET saved = 1, saved_at = COALESCE(saved_at, ?), state_version = state_version + 1, updated_at = ? WHERE id = ? AND hidden = 0 AND saved = 0',
        );
      }
      const updated = autoSaveArticleStmt.run(now, now, article.id);
      if (updated.changes > 0) {
        getInsertInteractionStmt().run(
          crypto.randomUUID(),
          article.id,
          'save',
          now,
          serializeFilterRuleMetadata(
            'auto_save',
            actionDecision.matchedRule,
            actionDecision.ruleScope,
          ),
        );
        autoSavedIds.add(article.id);
      }
    } else if (actionDecision.action === 'mark_read') {
      if (!markReadArticleStmt) {
        markReadArticleStmt = db.prepare(
          'UPDATE articles SET read = 1, read_at = COALESCE(read_at, ?), state_version = state_version + 1, updated_at = ? WHERE id = ? AND hidden = 0 AND saved = 0 AND read = 0',
        );
      }
      const updated = markReadArticleStmt.run(now, now, article.id);
      if (updated.changes > 0) {
        getInsertInteractionStmt().run(
          crypto.randomUUID(),
          article.id,
          'read',
          now,
          serializeFilterRuleMetadata(
            'mark_read',
            actionDecision.matchedRule,
            actionDecision.ruleScope,
          ),
        );
        markedReadIds.add(article.id);
      }
    }
  }

  options.onActions?.({ autoSavedIds, markedReadIds });
  return hiddenIds;
}
