import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { parseJsonTextArray, stripHtml } from '#lib/server/normalization.ts';
import { isArticleExemptFromAutoHide } from '#lib/server/preferences.ts';
import {
  sanitizeMuteRuleValue,
  type MuteRuleField,
} from '#lib/utils/article-tags.ts';

export { sanitizeMuteRuleValue, type MuteRuleField };

export const MAX_FEED_FILTER_RULES_CHARS = 4000;
export const GLOBAL_BLOCK_RULES_SETTING_KEY = 'global_block_rules';
export const GLOBAL_KEEP_RULES_SETTING_KEY = 'global_keep_rules';

export type FilterRuleField = 'any' | 'title' | 'author' | 'url' | 'tag';

export type FilterRuleType = 'block' | 'keep';

export type FilterRuleScope = 'feed' | 'global';

export type ParsedFilterRule = {
  raw: string;
  field: FilterRuleField;
  needle: string;
};

export type FeedFilterRulesInput = {
  blockRules?: string | null;
  keepRules?: string | null;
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

export type ParsedFeedFilterRulesFieldsResult =
  | {
      valid: true;
      blockRulesProvided: boolean;
      keepRulesProvided: boolean;
      blockRules: string;
      keepRules: string;
    }
  | {
      valid: false;
      error: string;
      field: 'block_rules' | 'keep_rules';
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
  existing: { blockRules: string; keepRules: string },
): ParsedFeedFilterRulesFieldsResult {
  const blockRulesProvided = body.block_rules !== undefined;
  const keepRulesProvided = body.keep_rules !== undefined;

  let nextBlockRules = existing.blockRules;
  let nextKeepRules = existing.keepRules;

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

  if (
    nextBlockRules.length + nextKeepRules.length >
    MAX_FEED_FILTER_RULES_CHARS
  ) {
    const field: 'block_rules' | 'keep_rules' =
      keepRulesProvided &&
      (!blockRulesProvided || nextKeepRules.length > nextBlockRules.length)
        ? 'keep_rules'
        : 'block_rules';
    return {
      valid: false,
      error: `Combined block and keep rules must be ${MAX_FEED_FILTER_RULES_CHARS} characters or fewer.`,
      field,
    };
  }

  return {
    valid: true,
    blockRulesProvided,
    keepRulesProvided,
    blockRules: nextBlockRules,
    keepRules: nextKeepRules,
  };
}

export type AppendFeedMuteRuleResult =
  | {
      valid: true;
      rule: string;
      added: boolean;
      blockRules: string;
    }
  | {
      valid: false;
      error: string;
      field: 'block_rules' | 'value';
    };

export type RemoveFeedMuteRuleResult = {
  removed: boolean;
  rule: string;
  blockRules: string;
};

/**
 * Format a sanitized `author:<name>` or `tag:<name>` filter rule line,
 * returning null if the sanitized value is empty.
 */
export function buildMuteFilterRule(
  field: MuteRuleField,
  value: string,
): string | null {
  const sanitized = sanitizeMuteRuleValue(value);
  if (!sanitized) return null;
  return `${field}:${sanitized}`;
}

/**
 * Append a deduplicated `author:` or `tag:` block rule to a feed's block_rules
 * text and validate combined block_rules + keep_rules length against
 * `MAX_FEED_FILTER_RULES_CHARS`.
 */
export function appendFeedMuteRule(
  existing: { blockRules?: string | null; keepRules?: string | null },
  field: MuteRuleField,
  value: string,
): AppendFeedMuteRuleResult {
  const sanitized = sanitizeMuteRuleValue(value);
  if (!sanitized) {
    return {
      valid: false,
      error: 'Mute value must not be empty.',
      field: 'value',
    };
  }

  const rule = `${field}:${sanitized}`;
  const normalizedBlockRules = normalizeFeedFilterRulesText(
    existing.blockRules,
  );
  const normalizedKeepRules = normalizeFeedFilterRulesText(existing.keepRules);
  const targetNeedle = sanitized.toLowerCase();

  const alreadyExists = parseFilterRules(normalizedBlockRules).some(
    (parsed) => parsed.field === field && parsed.needle === targetNeedle,
  );
  if (alreadyExists) {
    return {
      valid: true,
      rule,
      added: false,
      blockRules: normalizedBlockRules,
    };
  }

  const nextBlockRules = normalizedBlockRules
    ? `${normalizedBlockRules}\n${rule}`
    : rule;

  if (
    nextBlockRules.length + normalizedKeepRules.length >
    MAX_FEED_FILTER_RULES_CHARS
  ) {
    return {
      valid: false,
      error: `Combined block and keep rules must be ${MAX_FEED_FILTER_RULES_CHARS} characters or fewer.`,
      field: 'block_rules',
    };
  }

  return {
    valid: true,
    rule,
    added: true,
    blockRules: nextBlockRules,
  };
}

/**
 * Remove a specific `author:` or `tag:` block rule line from a feed's
 * block_rules text without disturbing other lines.
 */
export function removeFeedMuteRule(
  existingBlockRules: string | null | undefined,
  field: MuteRuleField,
  value: string,
): RemoveFeedMuteRuleResult {
  const normalizedBlockRules = normalizeFeedFilterRulesText(existingBlockRules);
  const sanitized = sanitizeMuteRuleValue(value);
  if (!sanitized) {
    return {
      removed: false,
      rule: '',
      blockRules: normalizedBlockRules,
    };
  }

  const rule = `${field}:${sanitized}`;
  if (!normalizedBlockRules) {
    return {
      removed: false,
      rule,
      blockRules: '',
    };
  }

  const targetNeedle = sanitized.toLowerCase();
  const lines = normalizedBlockRules.split('\n');
  const keptLines = lines.filter((line) => {
    const [parsed] = parseFilterRules(line);
    return !(
      parsed &&
      parsed.field === field &&
      parsed.needle === targetNeedle
    );
  });

  return {
    removed: keptLines.length !== lines.length,
    rule,
    blockRules: keptLines.join('\n'),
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

  const fields = extractArticleFilterFields(article);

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

export function getGlobalFilterRules(db: Database.Database): {
  blockRules: string;
  keepRules: string;
} {
  const rows = db
    .prepare('SELECT key, value FROM app_settings WHERE key IN (?, ?)')
    .all(
      GLOBAL_BLOCK_RULES_SETTING_KEY,
      GLOBAL_KEEP_RULES_SETTING_KEY,
    ) as Array<{
    key: string;
    value: string;
  }>;
  let blockRules = '';
  let keepRules = '';
  for (const row of rows) {
    if (row.key === GLOBAL_BLOCK_RULES_SETTING_KEY) {
      blockRules = normalizeFeedFilterRulesText(row.value);
    } else if (row.key === GLOBAL_KEEP_RULES_SETTING_KEY) {
      keepRules = normalizeFeedFilterRulesText(row.value);
    }
  }
  return { blockRules, keepRules };
}

function serializeFilterRuleHideMetadata(
  ruleType: FilterRuleType,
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
 * Evaluate a feed's and account's deterministic block/keep rules against newly
 * ingested articles and hide non-qualifying non-exempt items before preference
 * scoring, crawling, AI analysis, ranking, or webhook dispatch.
 *
 * Returns the set of article IDs hidden by filter rules.
 */
export function applyFeedFilterRulesToArticles(
  db: Database.Database,
  feedId: string,
  articles: readonly FilterRuleArticleInput[],
  options: { now?: number } = {},
): Set<string> {
  const hiddenIds = new Set<string>();
  if (!feedId || articles.length === 0) return hiddenIds;

  const feedRow = db
    .prepare('SELECT block_rules, keep_rules FROM feeds WHERE id = ?')
    .get(feedId) as
    { block_rules: string | null; keep_rules: string | null } | undefined;
  if (!feedRow) return hiddenIds;

  const globalRules = getGlobalFilterRules(db);
  const feedBlockRules = parseFilterRules(feedRow.block_rules);
  const feedKeepRules = parseFilterRules(feedRow.keep_rules);
  const globalBlockRules = parseFilterRules(globalRules.blockRules);
  const globalKeepRules = parseFilterRules(globalRules.keepRules);
  if (
    feedBlockRules.length === 0 &&
    feedKeepRules.length === 0 &&
    globalBlockRules.length === 0 &&
    globalKeepRules.length === 0
  ) {
    return hiddenIds;
  }

  const now = options.now ?? Date.now();
  const hideArticleStmt = db.prepare(
    'UPDATE articles SET hidden = 1, hidden_at = COALESCE(hidden_at, ?), state_version = state_version + 1, updated_at = ? WHERE id = ? AND hidden = 0',
  );
  const insertInteractionStmt = db.prepare(
    'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
  );
  const deleteRankingQueueStmt = db.prepare(
    'DELETE FROM ranking_refresh_queue WHERE article_id = ?',
  );

  for (const article of articles) {
    const decision = evaluateCombinedFilterRules(article, {
      feedBlockRules,
      feedKeepRules,
      globalBlockRules,
      globalKeepRules,
    });
    if (!decision.hide) continue;
    if (isArticleExemptFromAutoHide(article.id, db)) continue;

    const updated = hideArticleStmt.run(now, now, article.id);
    if (updated.changes > 0) {
      insertInteractionStmt.run(
        crypto.randomUUID(),
        article.id,
        'hide',
        now,
        serializeFilterRuleHideMetadata(
          decision.ruleType,
          decision.matchedRule,
          decision.ruleScope,
        ),
      );
      deleteRankingQueueStmt.run(article.id);
      hiddenIds.add(article.id);
    }
  }

  return hiddenIds;
}

/**
 * Evaluate a single inline `author:` or `tag:` block rule against candidate
 * articles in a feed without running unrelated per-feed or global filter rules.
 *
 * Returns the set of article IDs hidden by the target mute rule.
 */
export function applyFeedMuteRuleToArticles(
  db: Database.Database,
  feedId: string,
  field: MuteRuleField,
  value: string,
  articles: readonly FilterRuleArticleInput[],
  options: { now?: number } = {},
): Set<string> {
  const hiddenIds = new Set<string>();
  if (!feedId || articles.length === 0) return hiddenIds;

  const rule = buildMuteFilterRule(field, value);
  if (!rule) return hiddenIds;

  const parsedBlockRules = parseFilterRules(rule);
  if (parsedBlockRules.length === 0) return hiddenIds;

  const now = options.now ?? Date.now();
  const hideArticleStmt = db.prepare(
    'UPDATE articles SET hidden = 1, hidden_at = ?, state_version = state_version + 1, updated_at = ? WHERE id = ? AND hidden = 0',
  );
  const insertInteractionStmt = db.prepare(
    'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
  );
  const deleteRankingQueueStmt = db.prepare(
    'DELETE FROM ranking_refresh_queue WHERE article_id = ?',
  );

  for (const article of articles) {
    const decision = evaluateFeedFilterRules(article, {
      blockRules: parsedBlockRules,
      keepRules: [],
    });
    if (!decision.hide) continue;
    if (isArticleExemptFromAutoHide(article.id, db)) continue;

    const updated = hideArticleStmt.run(now, now, article.id);
    if (updated.changes > 0) {
      insertInteractionStmt.run(
        crypto.randomUUID(),
        article.id,
        'hide',
        now,
        serializeFilterRuleHideMetadata('block', decision.matchedRule, 'feed'),
      );
      deleteRankingQueueStmt.run(article.id);
      hiddenIds.add(article.id);
    }
  }

  return hiddenIds;
}
