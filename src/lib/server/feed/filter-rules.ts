import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  MAX_ARTICLE_TAGS_PER_ARTICLE,
  normalizeArticleTagKey,
  validateArticleTag,
} from '#lib/article-tags.ts';
import {
  addArticleTag,
  ArticleTagValidationError,
} from '#lib/server/article-tags.ts';
import { settlePendingAiMetadataIfIneligibleForArticles } from '#lib/server/ai/eligibility.ts';
import { parseJsonTextArray, stripHtml } from '#lib/server/normalization.ts';
import { isArticleExemptFromAutoHide } from '#lib/server/preferences.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';
import { bumpServerStateRevision } from '#lib/server/state-revision.ts';
import {
  FILTER_RULE_PREVIEW_ARTICLE_LIMIT,
  FILTER_RULE_PREVIEW_SAMPLE_LIMIT,
  FILTER_RULE_RETROACTIVE_APPLY_LIMIT,
  FILTER_RULE_STATS_WINDOW_DAYS,
  type FilterRulePreviewCounts,
  type FilterRulePreviewResponse,
  type FilterRulePreviewSample,
  type FilterRuleRetroactiveApplyResponse,
  type FilterRuleRetroactiveUndoResponse,
  type FilterRuleStatEntry,
  type FilterRuleStatsByCategory,
  type FilterRuleUnreadPreview,
} from '#lib/filter-rule-preview.ts';
import {
  sanitizeMuteRuleValue,
  type MuteRuleField,
} from '#lib/utils/article-tags.ts';

export { sanitizeMuteRuleValue, type MuteRuleField };

export const MAX_FEED_FILTER_RULES_CHARS = 4000;
export const GLOBAL_BLOCK_RULES_SETTING_KEY = 'global_block_rules';
export const GLOBAL_KEEP_RULES_SETTING_KEY = 'global_keep_rules';
export const GLOBAL_MARK_READ_RULES_SETTING_KEY = 'global_mark_read_rules';
export const GLOBAL_AUTO_SAVE_RULES_SETTING_KEY = 'global_auto_save_rules';
export const GLOBAL_AUTO_TAG_RULES_SETTING_KEY = 'global_auto_tag_rules';

export type FilterRuleField = 'any' | 'title' | 'author' | 'url' | 'tag';

export type FilterRuleType = 'block' | 'keep';

export type FilterRuleActionType = 'auto_save' | 'mark_read';

export type FilterRuleFieldName =
  | 'block_rules'
  | 'keep_rules'
  | 'mark_read_rules'
  | 'auto_save_rules'
  | 'auto_tag_rules';

export type FilterRuleScope = 'feed' | 'global';

export type ParsedFilterRule = {
  raw: string;
  field: FilterRuleField;
  needle: string;
};

export type ParsedAutoTagRule = {
  raw: string;
  tag: string;
  normalizedTag: string;
  matcher: ParsedFilterRule;
};

export type MatchedAutoTagRule = {
  tag: string;
  normalizedTag: string;
  ruleScope: FilterRuleScope;
  matchedRule: string;
};

export type FeedFilterRulesInput = {
  blockRules?: string | null;
  keepRules?: string | null;
  markReadRules?: string | null;
  autoSaveRules?: string | null;
  autoTagRules?: string | null;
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
      autoTagRulesProvided: boolean;
      blockRules: string;
      keepRules: string;
      markReadRules: string;
      autoSaveRules: string;
      autoTagRules: string;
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
    autoTagRules?: string;
  },
): ParsedFeedFilterRulesFieldsResult {
  const blockRulesProvided = body.block_rules !== undefined;
  const keepRulesProvided = body.keep_rules !== undefined;
  const markReadRulesProvided = body.mark_read_rules !== undefined;
  const autoSaveRulesProvided = body.auto_save_rules !== undefined;
  const autoTagRulesProvided = body.auto_tag_rules !== undefined;

  let nextBlockRules = existing.blockRules;
  let nextKeepRules = existing.keepRules;
  let nextMarkReadRules = existing.markReadRules ?? '';
  let nextAutoSaveRules = existing.autoSaveRules ?? '';
  let nextAutoTagRules = existing.autoTagRules ?? '';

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

  if (autoTagRulesProvided) {
    if (
      body.auto_tag_rules !== null &&
      typeof body.auto_tag_rules !== 'string'
    ) {
      return {
        valid: false,
        error: 'auto_tag_rules must be text',
        field: 'auto_tag_rules',
      };
    }
    const rawAutoTagRules = body.auto_tag_rules ?? '';
    const autoTagValidation = validateAutoTagRulesText(rawAutoTagRules);
    if (!autoTagValidation.valid) {
      return {
        valid: false,
        error: autoTagValidation.error,
        field: 'auto_tag_rules',
      };
    }
    nextAutoTagRules = normalizeFeedFilterRulesText(rawAutoTagRules);
  }

  const combinedLength =
    nextBlockRules.length +
    nextKeepRules.length +
    nextMarkReadRules.length +
    nextAutoSaveRules.length +
    nextAutoTagRules.length;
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
      {
        field: 'auto_tag_rules',
        provided: autoTagRulesProvided,
        length: nextAutoTagRules.length,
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
    autoTagRulesProvided,
    blockRules: nextBlockRules,
    keepRules: nextKeepRules,
    markReadRules: nextMarkReadRules,
    autoSaveRules: nextAutoSaveRules,
    autoTagRules: nextAutoTagRules,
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
 * text and validate combined block_rules, keep_rules, mark_read_rules, and
 * auto_save_rules length against
 * `MAX_FEED_FILTER_RULES_CHARS`.
 */
export function appendFeedMuteRule(
  existing: {
    blockRules?: string | null;
    keepRules?: string | null;
    markReadRules?: string | null;
    autoSaveRules?: string | null;
    autoTagRules?: string | null;
  },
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
  const normalizedMarkReadRules = normalizeFeedFilterRulesText(
    existing.markReadRules,
  );
  const normalizedAutoSaveRules = normalizeFeedFilterRulesText(
    existing.autoSaveRules,
  );
  const normalizedAutoTagRules = normalizeFeedFilterRulesText(
    existing.autoTagRules,
  );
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
    nextBlockRules.length +
      normalizedKeepRules.length +
      normalizedMarkReadRules.length +
      normalizedAutoSaveRules.length +
      normalizedAutoTagRules.length >
    MAX_FEED_FILTER_RULES_CHARS
  ) {
    return {
      valid: false,
      error: `Combined filter rules must be ${MAX_FEED_FILTER_RULES_CHARS} characters or fewer.`,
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

/**
 * Validate and parse newline-separated auto-tag rules using
 * `tag_name <= field:pattern` syntax (reusing `parseFilterRules` for the
 * match expression and `validateArticleTag` for `tag_name`).
 */
export function validateAutoTagRulesText(
  raw: string | null | undefined,
):
  | { valid: true; rules: ParsedAutoTagRule[] }
  | { valid: false; error: string } {
  if (!raw) return { valid: true, rules: [] };
  const rules: ParsedAutoTagRule[] = [];
  const rawLines = raw.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i].trim();
    if (!line) continue;
    const lineNumber = i + 1;
    const sepIndex = line.indexOf('<=');
    if (sepIndex === -1) {
      return {
        valid: false,
        error: `Auto-tag rule on line ${lineNumber} must use "tag <= pattern" syntax.`,
      };
    }
    const tagValidation = validateArticleTag(line.slice(0, sepIndex));
    if (!tagValidation.ok) {
      return {
        valid: false,
        error: `Auto-tag rule on line ${lineNumber}: ${tagValidation.error}.`,
      };
    }
    const rawPattern = line.slice(sepIndex + 2).trim();
    const parsedMatchers = parseFilterRules(rawPattern);
    if (parsedMatchers.length === 0) {
      return {
        valid: false,
        error: `Auto-tag rule on line ${lineNumber} must include a non-empty pattern after "<=".`,
      };
    }
    const matcher = parsedMatchers[0];
    rules.push({
      raw: `${tagValidation.value.tag} <= ${matcher.raw}`,
      tag: tagValidation.value.tag,
      normalizedTag: tagValidation.value.normalizedTag,
      matcher,
    });
  }
  return { valid: true, rules };
}

/**
 * Best-effort parser for stored auto-tag rules. Skips any malformed lines
 * without throwing during ingestion or read-only preview.
 */
export function parseAutoTagRules(
  raw: string | null | undefined,
): ParsedAutoTagRule[] {
  if (!raw) return [];
  const rules: ParsedAutoTagRule[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const sepIndex = line.indexOf('<=');
    if (sepIndex === -1) continue;
    const tagValidation = validateArticleTag(line.slice(0, sepIndex));
    if (!tagValidation.ok) continue;
    const rawPattern = line.slice(sepIndex + 2).trim();
    const parsedMatchers = parseFilterRules(rawPattern);
    if (parsedMatchers.length === 0) continue;
    const matcher = parsedMatchers[0];
    rules.push({
      raw: `${tagValidation.value.tag} <= ${matcher.raw}`,
      tag: tagValidation.value.tag,
      normalizedTag: tagValidation.value.normalizedTag,
      matcher,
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

function evaluateAutoTagRulesAgainstFields(
  fields: NormalizedArticleFilterFields,
  parsed: {
    feedAutoTagRules: readonly ParsedAutoTagRule[];
    globalAutoTagRules: readonly ParsedAutoTagRule[];
  },
): MatchedAutoTagRule[] {
  const matched: MatchedAutoTagRule[] = [];
  const seenKeys = new Set<string>();

  const consider = (
    rules: readonly ParsedAutoTagRule[],
    ruleScope: FilterRuleScope,
  ) => {
    for (const rule of rules) {
      const key = normalizeArticleTagKey(rule.tag);
      if (!key || seenKeys.has(key)) continue;
      if (ruleMatchesArticle(rule.matcher, fields)) {
        seenKeys.add(key);
        matched.push({
          tag: rule.tag,
          normalizedTag: key,
          ruleScope,
          matchedRule: rule.raw,
        });
      }
    }
  };

  consider(parsed.feedAutoTagRules, 'feed');
  consider(parsed.globalAutoTagRules, 'global');
  return matched;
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

export function evaluateCombinedAutoTagRules(
  article: Omit<FilterRuleArticleInput, 'id'>,
  parsed: {
    feedAutoTagRules: readonly ParsedAutoTagRule[];
    globalAutoTagRules: readonly ParsedAutoTagRule[];
  },
): MatchedAutoTagRule[] {
  if (
    parsed.feedAutoTagRules.length === 0 &&
    parsed.globalAutoTagRules.length === 0
  ) {
    return [];
  }

  return evaluateAutoTagRulesAgainstFields(
    extractArticleFilterFields(article),
    parsed,
  );
}

export type ParsedFilterRuleSet = {
  blockRules: ParsedFilterRule[];
  keepRules: ParsedFilterRule[];
  markReadRules: ParsedFilterRule[];
  autoSaveRules: ParsedFilterRule[];
  autoTagRules: ParsedAutoTagRule[];
};

export function parseFilterRuleSet(
  input: FeedFilterRulesInput,
): ParsedFilterRuleSet {
  return {
    blockRules: parseFilterRules(input.blockRules),
    keepRules: parseFilterRules(input.keepRules),
    markReadRules: parseFilterRules(input.markReadRules),
    autoSaveRules: parseFilterRules(input.autoSaveRules),
    autoTagRules: parseAutoTagRules(input.autoTagRules),
  };
}

export type FilterRulePreviewCandidate = FilterRuleArticleInput & {
  feedId?: string;
  feedTitle?: string;
  feedRules: ParsedFilterRuleSet;
};

/**
 * Pure read-only dry-run evaluator for per-feed and global filter rules.
 * Mirrors ingestion precedence:
 * 1. `evaluateCombinedFilterRules` runs first (feed block > feed keep > global keep > global block).
 * 2. `evaluateCombinedActionFilterRules` and `evaluateCombinedAutoTagRules` run only on non-hidden
 *    articles (auto-save > mark-read; auto-tag is non-exclusive with state actions).
 */
export function previewFilterRulesOnArticles(
  articles: readonly FilterRulePreviewCandidate[],
  globalRules: ParsedFilterRuleSet,
  options: {
    articleLimit?: number;
    sampleLimit?: number;
  } = {},
): FilterRulePreviewResponse {
  const articleLimit =
    options.articleLimit ?? FILTER_RULE_PREVIEW_ARTICLE_LIMIT;
  const sampleLimit = options.sampleLimit ?? FILTER_RULE_PREVIEW_SAMPLE_LIMIT;

  const counts: FilterRulePreviewCounts = {
    hiddenByBlock: 0,
    hiddenByKeep: 0,
    autoSaved: 0,
    markedRead: 0,
    autoTagged: 0,
    unchanged: 0,
  };
  let totalMatched = 0;
  const samples: FilterRulePreviewSample[] = [];

  for (const article of articles) {
    const title =
      (article.title || '').trim() || (article.url || '').trim() || 'Untitled';
    const fields = extractArticleFilterFields(article);
    const hideDecision = evaluateCombinedHideRulesAgainstFields(fields, {
      feedBlockRules: article.feedRules.blockRules,
      feedKeepRules: article.feedRules.keepRules,
      globalBlockRules: globalRules.blockRules,
      globalKeepRules: globalRules.keepRules,
    });

    if (hideDecision.hide) {
      const outcome =
        hideDecision.ruleType === 'block'
          ? 'hidden_by_block'
          : 'hidden_by_keep';
      if (outcome === 'hidden_by_block') {
        counts.hiddenByBlock += 1;
      } else {
        counts.hiddenByKeep += 1;
      }
      totalMatched += 1;
      if (samples.length < sampleLimit) {
        samples.push({
          articleId: article.id,
          title,
          ...(article.feedId ? { feedId: article.feedId } : {}),
          ...(article.feedTitle !== undefined
            ? { feedTitle: article.feedTitle }
            : {}),
          outcome,
          ruleScope: hideDecision.ruleScope,
          matchedRule: hideDecision.matchedRule,
        });
      }
      continue;
    }

    const actionDecision = evaluateActionRulesAgainstFields(fields, {
      feedAutoSaveRules: article.feedRules.autoSaveRules,
      globalAutoSaveRules: globalRules.autoSaveRules,
      feedMarkReadRules: article.feedRules.markReadRules,
      globalMarkReadRules: globalRules.markReadRules,
    });
    const matchedAutoTags = evaluateAutoTagRulesAgainstFields(fields, {
      feedAutoTagRules: article.feedRules.autoTagRules,
      globalAutoTagRules: globalRules.autoTagRules,
    }).slice(0, MAX_ARTICLE_TAGS_PER_ARTICLE);
    const matchedTagNames = matchedAutoTags.map((entry) => entry.tag);
    if (matchedTagNames.length > 0) {
      counts.autoTagged += 1;
    }

    if (actionDecision.action === 'auto_save') {
      counts.autoSaved += 1;
      totalMatched += 1;
      if (samples.length < sampleLimit) {
        samples.push({
          articleId: article.id,
          title,
          ...(article.feedId ? { feedId: article.feedId } : {}),
          ...(article.feedTitle !== undefined
            ? { feedTitle: article.feedTitle }
            : {}),
          outcome: 'auto_saved',
          ruleScope: actionDecision.ruleScope,
          matchedRule: actionDecision.matchedRule,
          ...(matchedTagNames.length > 0
            ? { matchedTags: matchedTagNames }
            : {}),
        });
      }
    } else if (actionDecision.action === 'mark_read') {
      counts.markedRead += 1;
      totalMatched += 1;
      if (samples.length < sampleLimit) {
        samples.push({
          articleId: article.id,
          title,
          ...(article.feedId ? { feedId: article.feedId } : {}),
          ...(article.feedTitle !== undefined
            ? { feedTitle: article.feedTitle }
            : {}),
          outcome: 'marked_read',
          ruleScope: actionDecision.ruleScope,
          matchedRule: actionDecision.matchedRule,
          ...(matchedTagNames.length > 0
            ? { matchedTags: matchedTagNames }
            : {}),
        });
      }
    } else if (matchedAutoTags.length > 0) {
      totalMatched += 1;
      if (samples.length < sampleLimit) {
        samples.push({
          articleId: article.id,
          title,
          ...(article.feedId ? { feedId: article.feedId } : {}),
          ...(article.feedTitle !== undefined
            ? { feedTitle: article.feedTitle }
            : {}),
          outcome: 'auto_tagged',
          ruleScope: matchedAutoTags[0].ruleScope,
          matchedRule: matchedAutoTags
            .map((entry) => entry.matchedRule)
            .join(', '),
          matchedTags: matchedTagNames,
        });
      }
    } else {
      counts.unchanged += 1;
    }
  }

  return {
    evaluatedCount: articles.length,
    articleLimit,
    sampleLimit,
    totalMatched,
    counts,
    samples,
  };
}

export function getGlobalFilterRules(db: Database.Database): {
  blockRules: string;
  keepRules: string;
  markReadRules: string;
  autoSaveRules: string;
  autoTagRules: string;
} {
  const rows = db
    .prepare('SELECT key, value FROM app_settings WHERE key IN (?, ?, ?, ?, ?)')
    .all(
      GLOBAL_BLOCK_RULES_SETTING_KEY,
      GLOBAL_KEEP_RULES_SETTING_KEY,
      GLOBAL_MARK_READ_RULES_SETTING_KEY,
      GLOBAL_AUTO_SAVE_RULES_SETTING_KEY,
      GLOBAL_AUTO_TAG_RULES_SETTING_KEY,
    ) as Array<{
    key: string;
    value: string;
  }>;
  let blockRules = '';
  let keepRules = '';
  let markReadRules = '';
  let autoSaveRules = '';
  let autoTagRules = '';
  for (const row of rows) {
    if (row.key === GLOBAL_BLOCK_RULES_SETTING_KEY) {
      blockRules = normalizeFeedFilterRulesText(row.value);
    } else if (row.key === GLOBAL_KEEP_RULES_SETTING_KEY) {
      keepRules = normalizeFeedFilterRulesText(row.value);
    } else if (row.key === GLOBAL_MARK_READ_RULES_SETTING_KEY) {
      markReadRules = normalizeFeedFilterRulesText(row.value);
    } else if (row.key === GLOBAL_AUTO_SAVE_RULES_SETTING_KEY) {
      autoSaveRules = normalizeFeedFilterRulesText(row.value);
    } else if (row.key === GLOBAL_AUTO_TAG_RULES_SETTING_KEY) {
      autoTagRules = normalizeFeedFilterRulesText(row.value);
    }
  }
  return { blockRules, keepRules, markReadRules, autoSaveRules, autoTagRules };
}

export type FilterRuleMetadataType =
  FilterRuleType | FilterRuleActionType | 'auto_tag';

function serializeFilterRuleMetadata(
  ruleType: FilterRuleMetadataType,
  matchedRule: string,
  ruleScope: FilterRuleScope,
  extra?: {
    runId?: string;
    retroactive?: boolean;
    tag?: string;
    normalizedTag?: string;
    matchedRules?: readonly string[];
  },
): string {
  return JSON.stringify({
    auto: true,
    reason: 'filter_rule',
    rule_type: ruleType,
    rule_scope: ruleScope,
    matched_rule: matchedRule,
    ...(extra?.runId ? { run_id: extra.runId } : {}),
    ...(extra?.retroactive ? { retroactive: true } : {}),
    ...(extra?.tag ? { tag: extra.tag } : {}),
    ...(extra?.normalizedTag ? { normalized_tag: extra.normalizedTag } : {}),
    ...(extra?.matchedRules?.length
      ? { matched_rules: extra.matchedRules }
      : {}),
  });
}

/**
 * Evaluate a feed's and account's deterministic block/keep and action
 * (auto-save / mark-read) rules against newly ingested articles before
 * preference scoring, crawling, AI analysis, or webhook dispatch.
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
      autoTaggedIds: Set<string>;
    }) => void;
  } = {},
): Set<string> {
  const hiddenIds = new Set<string>();
  const autoSavedIds = new Set<string>();
  const markedReadIds = new Set<string>();
  const autoTaggedIds = new Set<string>();
  if (!feedId || articles.length === 0) {
    options.onActions?.({ autoSavedIds, markedReadIds, autoTaggedIds });
    return hiddenIds;
  }

  const feedRow = db
    .prepare(
      'SELECT block_rules, keep_rules, mark_read_rules, auto_save_rules, auto_tag_rules FROM feeds WHERE id = ?',
    )
    .get(feedId) as
    | {
        block_rules: string | null;
        keep_rules: string | null;
        mark_read_rules: string | null;
        auto_save_rules: string | null;
        auto_tag_rules: string | null;
      }
    | undefined;
  if (!feedRow) {
    options.onActions?.({ autoSavedIds, markedReadIds, autoTaggedIds });
    return hiddenIds;
  }

  const globalRules = getGlobalFilterRules(db);
  const feedBlockRules = parseFilterRules(feedRow.block_rules);
  const feedKeepRules = parseFilterRules(feedRow.keep_rules);
  const feedMarkReadRules = parseFilterRules(feedRow.mark_read_rules);
  const feedAutoSaveRules = parseFilterRules(feedRow.auto_save_rules);
  const feedAutoTagRules = parseAutoTagRules(feedRow.auto_tag_rules);
  const globalBlockRules = parseFilterRules(globalRules.blockRules);
  const globalKeepRules = parseFilterRules(globalRules.keepRules);
  const globalMarkReadRules = parseFilterRules(globalRules.markReadRules);
  const globalAutoSaveRules = parseFilterRules(globalRules.autoSaveRules);
  const globalAutoTagRules = parseAutoTagRules(globalRules.autoTagRules);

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
  const hasAutoTagRules =
    feedAutoTagRules.length > 0 || globalAutoTagRules.length > 0;

  if (!hasHideRules && !hasActionRules && !hasAutoTagRules) {
    options.onActions?.({ autoSavedIds, markedReadIds, autoTaggedIds });
    return hiddenIds;
  }

  const now = options.now ?? Date.now();
  let hideArticleStmt: Database.Statement | null = null;
  let autoSaveArticleStmt: Database.Statement | null = null;
  let markReadArticleStmt: Database.Statement | null = null;
  let insertInteractionStmt: Database.Statement | null = null;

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
              hideDecision.ruleType === 'keep'
                ? {
                    matchedRules: (hideDecision.ruleScope === 'feed'
                      ? feedKeepRules
                      : globalKeepRules
                    ).map((rule) => rule.raw),
                  }
                : undefined,
            ),
          );
          hiddenIds.add(article.id);
        }
        continue;
      }
    }

    if (hasActionRules) {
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

    if (hasAutoTagRules) {
      const matchedAutoTags = evaluateAutoTagRulesAgainstFields(fields, {
        feedAutoTagRules,
        globalAutoTagRules,
      });
      let appliedAnyTag = false;
      const hasExistingTagStmt = db.prepare(
        'SELECT 1 FROM article_tags WHERE article_id = ? AND normalized_tag = ?',
      );
      for (let i = 0; i < matchedAutoTags.length; i += 1) {
        const entry = matchedAutoTags[i];
        const alreadyTagged = Boolean(
          hasExistingTagStmt.get(article.id, entry.normalizedTag),
        );
        if (alreadyTagged) continue;
        try {
          addArticleTag(article.id, entry.tag, db, now + i);
          getInsertInteractionStmt().run(
            crypto.randomUUID(),
            article.id,
            'auto_tag',
            now + i,
            serializeFilterRuleMetadata(
              'auto_tag',
              entry.matchedRule,
              entry.ruleScope,
              {
                tag: entry.tag,
                normalizedTag: entry.normalizedTag,
              },
            ),
          );
          appliedAnyTag = true;
        } catch (err) {
          if (err instanceof ArticleTagValidationError) {
            break;
          }
          throw err;
        }
      }
      if (appliedAnyTag) {
        autoTaggedIds.add(article.id);
      }
    }
  }

  options.onActions?.({ autoSavedIds, markedReadIds, autoTaggedIds });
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
  const cancelQueuedArticleWorkStmt = db.prepare(
    `DELETE FROM jobs
     WHERE status = 'queued'
       AND type IN ('article_crawl', 'ai_process')
       AND json_valid(payload) = 1
       AND json_extract(payload, '$.articleId') = ?`,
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
        serializeFilterRuleMetadata('block', decision.matchedRule, 'feed'),
      );
      cancelQueuedArticleWorkStmt.run(article.id);
      hiddenIds.add(article.id);
    }
  }

  if (hiddenIds.size > 0) {
    settlePendingAiMetadataIfIneligibleForArticles([...hiddenIds], now, db);
  }

  return hiddenIds;
}

const STATS_WINDOW_MS = FILTER_RULE_STATS_WINDOW_DAYS * 24 * 60 * 60 * 1000;
const SAFE_USER_INTERACTION_META_SQL =
  "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";

function splitNormalizedRuleLines(raw: string | null | undefined): string[] {
  const normalized = normalizeFeedFilterRulesText(raw);
  return normalized ? normalized.split('\n') : [];
}

/**
 * Aggregate 30-day match counts and most recent match timestamps per saved
 * rule and scope (`global` or `feed`) from active, non-undone `filter_rule`
 * interaction rows.
 */
export function getFilterRuleStats(
  db: Database.Database,
  options: { scope: 'global' } | { scope: 'feed'; feedId: string },
  now: number = Date.now(),
): FilterRuleStatsByCategory {
  let rawRules: {
    blockRules: string;
    keepRules: string;
    markReadRules: string;
    autoSaveRules: string;
    autoTagRules: string;
  };

  if (options.scope === 'global') {
    rawRules = getGlobalFilterRules(db);
  } else {
    const feedRow = db
      .prepare(
        'SELECT block_rules, keep_rules, mark_read_rules, auto_save_rules, auto_tag_rules FROM feeds WHERE id = ?',
      )
      .get(options.feedId) as
      | {
          block_rules: string | null;
          keep_rules: string | null;
          mark_read_rules: string | null;
          auto_save_rules: string | null;
          auto_tag_rules: string | null;
        }
      | undefined;
    rawRules = {
      blockRules: normalizeFeedFilterRulesText(feedRow?.block_rules),
      keepRules: normalizeFeedFilterRulesText(feedRow?.keep_rules),
      markReadRules: normalizeFeedFilterRulesText(feedRow?.mark_read_rules),
      autoSaveRules: normalizeFeedFilterRulesText(feedRow?.auto_save_rules),
      autoTagRules: normalizeFeedFilterRulesText(feedRow?.auto_tag_rules),
    };
  }

  const cutoff = now - STATS_WINDOW_MS;
  const aggRows = (
    options.scope === 'global'
      ? db
          .prepare(
            `SELECT
               json_extract(${SAFE_USER_INTERACTION_META_SQL}, '$.rule_type') AS rule_type,
               json_extract(${SAFE_USER_INTERACTION_META_SQL}, '$.matched_rule') AS matched_rule,
               json_extract(${SAFE_USER_INTERACTION_META_SQL}, '$.matched_rules') AS matched_rules,
               COUNT(*) AS hits,
               MAX(ui.timestamp) AS last_matched_at
             FROM user_interactions ui
             WHERE ui.timestamp >= ?
               AND json_extract(${SAFE_USER_INTERACTION_META_SQL}, '$.reason') = 'filter_rule'
               AND json_extract(${SAFE_USER_INTERACTION_META_SQL}, '$.rule_scope') = 'global'
               AND COALESCE(json_extract(${SAFE_USER_INTERACTION_META_SQL}, '$.undone_at'), 0) = 0
             GROUP BY rule_type, matched_rule, matched_rules`,
          )
          .all(cutoff)
      : db
          .prepare(
            `SELECT
               json_extract(${SAFE_USER_INTERACTION_META_SQL}, '$.rule_type') AS rule_type,
               json_extract(${SAFE_USER_INTERACTION_META_SQL}, '$.matched_rule') AS matched_rule,
               json_extract(${SAFE_USER_INTERACTION_META_SQL}, '$.matched_rules') AS matched_rules,
               COUNT(*) AS hits,
               MAX(ui.timestamp) AS last_matched_at
             FROM user_interactions ui
             INNER JOIN articles a ON a.id = ui.article_id
             WHERE a.feed_id = ?
               AND ui.timestamp >= ?
               AND json_extract(${SAFE_USER_INTERACTION_META_SQL}, '$.reason') = 'filter_rule'
               AND json_extract(${SAFE_USER_INTERACTION_META_SQL}, '$.rule_scope') = 'feed'
               AND COALESCE(json_extract(${SAFE_USER_INTERACTION_META_SQL}, '$.undone_at'), 0) = 0
             GROUP BY rule_type, matched_rule, matched_rules`,
          )
          .all(options.feedId, cutoff)
  ) as Array<{
    rule_type: string | null;
    matched_rule: string | null;
    matched_rules: string | null;
    hits: number;
    last_matched_at: number | null;
  }>;

  const statsMap = new Map<
    string,
    { hits: number; lastMatchedAt: number | null }
  >();
  const addAggregate = (
    ruleType: string,
    ruleKey: string,
    hits: number,
    lastMatchedAt: number | null,
  ) => {
    const mapKey = `${ruleType}\0${ruleKey}`;
    const existing = statsMap.get(mapKey);
    if (existing) {
      existing.hits += hits;
      if (
        lastMatchedAt !== null &&
        (existing.lastMatchedAt === null ||
          lastMatchedAt > existing.lastMatchedAt)
      ) {
        existing.lastMatchedAt = lastMatchedAt;
      }
    } else {
      statsMap.set(mapKey, { hits, lastMatchedAt });
    }
  };

  for (const row of aggRows) {
    if (
      typeof row.rule_type !== 'string' ||
      typeof row.matched_rule !== 'string'
    ) {
      continue;
    }
    const trimmedRule = row.matched_rule.trim();
    if (!trimmedRule) continue;
    const hits = Number(row.hits || 0);
    const lastMatchedAt =
      row.last_matched_at !== null && row.last_matched_at !== undefined
        ? Number(row.last_matched_at)
        : null;

    if (row.rule_type === 'keep') {
      let matchedRules: string[] | null = null;
      if (typeof row.matched_rules === 'string') {
        try {
          const parsed = JSON.parse(row.matched_rules) as unknown;
          if (Array.isArray(parsed)) {
            matchedRules = parsed.filter(
              (rule): rule is string =>
                typeof rule === 'string' && rule.trim().length > 0,
            );
          }
        } catch {
          matchedRules = null;
        }
      }
      if (matchedRules === null) {
        // Old rows only have the comma-joined display value. Prefer an exact
        // current rule match so commas inside one rule are not split apart.
        const currentExactRule = splitNormalizedRuleLines(
          rawRules.keepRules,
        ).find(
          (rule) => rule.trim().toLowerCase() === trimmedRule.toLowerCase(),
        );
        matchedRules = currentExactRule
          ? [currentExactRule]
          : trimmedRule.split(',').map((rule) => rule.trim());
      }
      for (const rule of new Set(
        matchedRules
          .map((matched) => matched.trim().toLowerCase())
          .filter(Boolean),
      )) {
        addAggregate('keep', rule, hits, lastMatchedAt);
      }
    } else {
      addAggregate(
        row.rule_type,
        trimmedRule.toLowerCase(),
        hits,
        lastMatchedAt,
      );
    }
  }

  const buildCategoryStats = (
    ruleType: FilterRuleMetadataType,
    rawText: string,
  ): FilterRuleStatEntry[] => {
    const lines = splitNormalizedRuleLines(rawText);
    const seen = new Set<string>();
    const entries: FilterRuleStatEntry[] = [];
    for (const line of lines) {
      const normalizedKey = line.trim().toLowerCase();
      if (!normalizedKey || seen.has(normalizedKey)) continue;
      seen.add(normalizedKey);
      const stat = statsMap.get(`${ruleType}\0${normalizedKey}`);
      entries.push({
        rule: line,
        hits: stat?.hits ?? 0,
        lastMatchedAt: stat?.lastMatchedAt ?? null,
      });
    }
    return entries;
  };

  return {
    windowDays: FILTER_RULE_STATS_WINDOW_DAYS,
    block: buildCategoryStats('block', rawRules.blockRules),
    keep: buildCategoryStats('keep', rawRules.keepRules),
    markRead: buildCategoryStats('mark_read', rawRules.markReadRules),
    autoSave: buildCategoryStats('auto_save', rawRules.autoSaveRules),
    autoTag: buildCategoryStats('auto_tag', rawRules.autoTagRules),
  };
}

export type UnreadFilterRuleCandidate = FilterRulePreviewCandidate & {
  saved?: number | null;
};

/**
 * Pure read-only dry-run evaluator against unread visible articles that
 * mirrors retroactive execution semantics (including auto-hide exemptions,
 * already-saved articles, and existing article tags).
 */
export function previewFilterRulesOnUnreadArticles(
  db: Database.Database,
  articles: readonly UnreadFilterRuleCandidate[],
  globalRules: ParsedFilterRuleSet,
  options: { articleLimit?: number } = {},
): FilterRuleUnreadPreview {
  const articleLimit =
    options.articleLimit ?? FILTER_RULE_RETROACTIVE_APPLY_LIMIT;
  const counts: FilterRulePreviewCounts = {
    hiddenByBlock: 0,
    hiddenByKeep: 0,
    autoSaved: 0,
    markedRead: 0,
    autoTagged: 0,
    unchanged: 0,
  };
  let matchedCount = 0;

  const existingTagsStmt = db.prepare(
    'SELECT normalized_tag FROM article_tags WHERE article_id = ?',
  );

  for (const article of articles) {
    const fields = extractArticleFilterFields(article);
    const hideDecision = evaluateCombinedHideRulesAgainstFields(fields, {
      feedBlockRules: article.feedRules.blockRules,
      feedKeepRules: article.feedRules.keepRules,
      globalBlockRules: globalRules.blockRules,
      globalKeepRules: globalRules.keepRules,
    });

    if (hideDecision.hide) {
      if (isArticleExemptFromAutoHide(article.id, db)) {
        counts.unchanged += 1;
        continue;
      }
      if (hideDecision.ruleType === 'block') {
        counts.hiddenByBlock += 1;
      } else {
        counts.hiddenByKeep += 1;
      }
      matchedCount += 1;
      continue;
    }

    let articleMatched = false;
    const isAlreadySaved = Number(article.saved ?? 0) === 1;
    const actionDecision = evaluateActionRulesAgainstFields(fields, {
      feedAutoSaveRules: article.feedRules.autoSaveRules,
      globalAutoSaveRules: globalRules.autoSaveRules,
      feedMarkReadRules: article.feedRules.markReadRules,
      globalMarkReadRules: globalRules.markReadRules,
    });
    if (actionDecision.action === 'auto_save' && !isAlreadySaved) {
      counts.autoSaved += 1;
      articleMatched = true;
    } else if (actionDecision.action === 'mark_read' && !isAlreadySaved) {
      counts.markedRead += 1;
      articleMatched = true;
    }

    const matchedAutoTags = evaluateAutoTagRulesAgainstFields(fields, {
      feedAutoTagRules: article.feedRules.autoTagRules,
      globalAutoTagRules: globalRules.autoTagRules,
    });
    if (matchedAutoTags.length > 0) {
      const existingRows = existingTagsStmt.all(article.id) as Array<{
        normalized_tag: string;
      }>;
      const existingSet = new Set(
        existingRows.map((row) => row.normalized_tag),
      );
      let remainingSlots = Math.max(
        0,
        MAX_ARTICLE_TAGS_PER_ARTICLE - existingSet.size,
      );
      let wouldAddTag = false;
      for (const entry of matchedAutoTags) {
        if (remainingSlots <= 0) break;
        if (existingSet.has(entry.normalizedTag)) continue;
        existingSet.add(entry.normalizedTag);
        remainingSlots -= 1;
        wouldAddTag = true;
      }
      if (wouldAddTag) {
        counts.autoTagged += 1;
        articleMatched = true;
      }
    }

    if (articleMatched) {
      matchedCount += 1;
    } else {
      counts.unchanged += 1;
    }
  }

  return {
    evaluatedCount: articles.length,
    articleLimit,
    matchedCount,
    counts,
  };
}

type RetroactiveArticleRow = {
  id: string;
  title: string | null;
  author: string | null;
  summary: string | null;
  url: string | null;
  categories: string | null;
  saved: number | null;
  feed_id: string;
  block_rules: string | null;
  keep_rules: string | null;
  mark_read_rules: string | null;
  auto_save_rules: string | null;
  auto_tag_rules: string | null;
};

/**
 * Retroactively execute saved filter rules against up to 1,000 recent unread
 * visible articles inside a single SQLite transaction, tagging all created
 * `user_interactions` rows with a `run_id` so the full run can be atomically
 * undone.
 */
export function applyFilterRulesRetroactively(
  db: Database.Database,
  options:
    | { scope: 'feed'; feedId: string; articleLimit?: number }
    | { scope: 'global'; articleLimit?: number },
  now: number = Date.now(),
): FilterRuleRetroactiveApplyResponse {
  const articleLimit =
    options.articleLimit ?? FILTER_RULE_RETROACTIVE_APPLY_LIMIT;
  const runId = crypto.randomUUID();

  const txResult = db
    .transaction(() => {
      const globalRules = parseFilterRuleSet(getGlobalFilterRules(db));
      const rows = (
        options.scope === 'feed'
          ? db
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
                   f.block_rules,
                   f.keep_rules,
                   f.mark_read_rules,
                   f.auto_save_rules,
                   f.auto_tag_rules
                 FROM articles a
                 INNER JOIN feeds f ON f.id = a.feed_id
                 WHERE a.feed_id = ?
                   AND a.hidden = 0
                   AND a.read = 0
                   AND a.rejected = 0
                   AND a.thumbs_down = 0
                   AND a.cleared_at IS NULL
                 ORDER BY COALESCE(a.published_at, a.fetched_at) DESC, a.fetched_at DESC, a.id DESC
                 LIMIT ?`,
              )
              .all(options.feedId, articleLimit)
          : db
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
              .all(articleLimit)
      ) as RetroactiveArticleRow[];

      const parsedFeedRulesByFeedId = new Map<string, ParsedFilterRuleSet>();
      const getParsedFeedRules = (row: RetroactiveArticleRow) => {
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

      const hideArticleStmt = db.prepare(
        'UPDATE articles SET hidden = 1, hidden_at = ?, state_version = state_version + 1, updated_at = ? WHERE id = ? AND hidden = 0',
      );
      const autoSaveArticleStmt = db.prepare(
        'UPDATE articles SET saved = 1, saved_at = ?, state_version = state_version + 1, updated_at = ? WHERE id = ? AND hidden = 0 AND saved = 0',
      );
      const markReadArticleStmt = db.prepare(
        'UPDATE articles SET read = 1, read_at = ?, state_version = state_version + 1, updated_at = ? WHERE id = ? AND hidden = 0 AND saved = 0 AND read = 0',
      );
      const insertInteractionStmt = db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      );
      const hasExistingTagStmt = db.prepare(
        'SELECT 1 FROM article_tags WHERE article_id = ? AND normalized_tag = ?',
      );

      const counts: FilterRulePreviewCounts = {
        hiddenByBlock: 0,
        hiddenByKeep: 0,
        autoSaved: 0,
        markedRead: 0,
        autoTagged: 0,
        unchanged: 0,
      };
      const affectedIds = new Set<string>();
      const hiddenIds: string[] = [];

      for (const row of rows) {
        const feedRules = getParsedFeedRules(row);
        const fields = extractArticleFilterFields(row);

        const hideDecision = evaluateCombinedHideRulesAgainstFields(fields, {
          feedBlockRules: feedRules.blockRules,
          feedKeepRules: feedRules.keepRules,
          globalBlockRules: globalRules.blockRules,
          globalKeepRules: globalRules.keepRules,
        });
        if (hideDecision.hide) {
          if (isArticleExemptFromAutoHide(row.id, db)) {
            counts.unchanged += 1;
            continue;
          }
          const updated = hideArticleStmt.run(now, now, row.id);
          if (updated.changes > 0) {
            insertInteractionStmt.run(
              crypto.randomUUID(),
              row.id,
              'hide',
              now,
              serializeFilterRuleMetadata(
                hideDecision.ruleType,
                hideDecision.matchedRule,
                hideDecision.ruleScope,
                {
                  runId,
                  retroactive: true,
                  ...(hideDecision.ruleType === 'keep'
                    ? {
                        matchedRules: (hideDecision.ruleScope === 'feed'
                          ? feedRules.keepRules
                          : globalRules.keepRules
                        ).map((rule) => rule.raw),
                      }
                    : {}),
                },
              ),
            );
            if (hideDecision.ruleType === 'block') {
              counts.hiddenByBlock += 1;
            } else {
              counts.hiddenByKeep += 1;
            }
            affectedIds.add(row.id);
            hiddenIds.push(row.id);
          } else {
            counts.unchanged += 1;
          }
          continue;
        }

        let articleChanged = false;
        const actionDecision = evaluateActionRulesAgainstFields(fields, {
          feedAutoSaveRules: feedRules.autoSaveRules,
          globalAutoSaveRules: globalRules.autoSaveRules,
          feedMarkReadRules: feedRules.markReadRules,
          globalMarkReadRules: globalRules.markReadRules,
        });
        if (actionDecision.action === 'auto_save') {
          const updated = autoSaveArticleStmt.run(now, now, row.id);
          if (updated.changes > 0) {
            insertInteractionStmt.run(
              crypto.randomUUID(),
              row.id,
              'save',
              now,
              serializeFilterRuleMetadata(
                'auto_save',
                actionDecision.matchedRule,
                actionDecision.ruleScope,
                { runId, retroactive: true },
              ),
            );
            counts.autoSaved += 1;
            articleChanged = true;
          }
        } else if (actionDecision.action === 'mark_read') {
          const updated = markReadArticleStmt.run(now, now, row.id);
          if (updated.changes > 0) {
            insertInteractionStmt.run(
              crypto.randomUUID(),
              row.id,
              'read',
              now,
              serializeFilterRuleMetadata(
                'mark_read',
                actionDecision.matchedRule,
                actionDecision.ruleScope,
                { runId, retroactive: true },
              ),
            );
            counts.markedRead += 1;
            articleChanged = true;
          }
        }

        const matchedAutoTags = evaluateAutoTagRulesAgainstFields(fields, {
          feedAutoTagRules: feedRules.autoTagRules,
          globalAutoTagRules: globalRules.autoTagRules,
        });
        if (matchedAutoTags.length > 0) {
          let appliedAnyTag = false;
          for (let i = 0; i < matchedAutoTags.length; i += 1) {
            const entry = matchedAutoTags[i];
            const alreadyTagged = Boolean(
              hasExistingTagStmt.get(row.id, entry.normalizedTag),
            );
            if (alreadyTagged) continue;
            try {
              const tagTs = now + i;
              addArticleTag(row.id, entry.tag, db, tagTs);
              insertInteractionStmt.run(
                crypto.randomUUID(),
                row.id,
                'auto_tag',
                tagTs,
                serializeFilterRuleMetadata(
                  'auto_tag',
                  entry.matchedRule,
                  entry.ruleScope,
                  {
                    runId,
                    retroactive: true,
                    tag: entry.tag,
                    normalizedTag: entry.normalizedTag,
                  },
                ),
              );
              appliedAnyTag = true;
            } catch (err) {
              if (err instanceof ArticleTagValidationError) {
                break;
              }
              throw err;
            }
          }
          if (appliedAnyTag) {
            counts.autoTagged += 1;
            articleChanged = true;
          }
        }

        if (articleChanged) {
          affectedIds.add(row.id);
        } else {
          counts.unchanged += 1;
        }
      }

      if (hiddenIds.length > 0) {
        settlePendingAiMetadataIfIneligibleForArticles(hiddenIds, now, db);
      }

      if (affectedIds.size > 0) {
        bumpServerStateRevision(db, now);
      }

      const stats = getFilterRuleStats(
        db,
        options.scope === 'feed'
          ? { scope: 'feed', feedId: options.feedId }
          : { scope: 'global' },
        now,
      );

      return {
        runId,
        scope: options.scope,
        evaluatedCount: rows.length,
        articleLimit,
        affectedCount: affectedIds.size,
        counts,
        affectedArticleIds: [...affectedIds],
        stats,
      };
    })
    .immediate();

  return txResult;
}

/**
 * Atomically undo a retroactive filter-rule apply run, guarding every state
 * domain (hide, save, read, auto_tag) so manual changes made after the run
 * completed are never overwritten.
 */
export function undoRetroactiveFilterRuleRun(
  db: Database.Database,
  options:
    | { runId: string; scope: 'feed'; feedId: string }
    | { runId: string; scope: 'global' },
  now: number = Date.now(),
): FilterRuleRetroactiveUndoResponse {
  const undoOpId = crypto.randomUUID();

  return db
    .transaction(() => {
      const runRows = (
        options.scope === 'feed'
          ? db
              .prepare(
                `SELECT ui.id, ui.article_id, ui.interaction_type, ui.timestamp, ui.metadata
                 FROM user_interactions ui
                 INNER JOIN articles a ON a.id = ui.article_id
                 WHERE a.feed_id = ?
                   AND json_valid(ui.metadata) = 1
                   AND json_extract(ui.metadata, '$.reason') = 'filter_rule'
                   AND json_extract(ui.metadata, '$.run_id') = ?
                   AND COALESCE(json_extract(ui.metadata, '$.undone_at'), 0) = 0
                 ORDER BY ui.timestamp ASC, ui.rowid ASC`,
              )
              .all(options.feedId, options.runId)
          : db
              .prepare(
                `SELECT ui.id, ui.article_id, ui.interaction_type, ui.timestamp, ui.metadata
                 FROM user_interactions ui
                 WHERE json_valid(ui.metadata) = 1
                   AND json_extract(ui.metadata, '$.reason') = 'filter_rule'
                   AND json_extract(ui.metadata, '$.run_id') = ?
                   AND COALESCE(json_extract(ui.metadata, '$.undone_at'), 0) = 0
                 ORDER BY ui.timestamp ASC, ui.rowid ASC`,
              )
              .all(options.runId)
      ) as Array<{
        id: string;
        article_id: string;
        interaction_type: string;
        timestamp: number;
        metadata: string;
      }>;

      const selectArticleStmt = db.prepare(
        `SELECT id, hidden, hidden_at, rejected, thumbs_down, saved, saved_at, read, read_at
         FROM articles
         WHERE id = ?`,
      );
      const latestHideDomainStmt = db.prepare(
        `SELECT id, interaction_type, timestamp
         FROM user_interactions
         WHERE article_id = ?
           AND interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'thumbs_down', 'boost')
           AND COALESCE(json_extract(
             CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
             '$.undone_at'
           ), 0) = 0
         ORDER BY timestamp DESC, rowid DESC
         LIMIT 1`,
      );
      const latestSaveDomainStmt = db.prepare(
        `SELECT id, interaction_type, timestamp
         FROM user_interactions
         WHERE article_id = ?
           AND interaction_type IN ('save', 'unsave')
           AND COALESCE(json_extract(
             CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
             '$.undone_at'
           ), 0) = 0
         ORDER BY timestamp DESC, rowid DESC
         LIMIT 1`,
      );
      const latestReadDomainStmt = db.prepare(
        `SELECT id, interaction_type, timestamp
         FROM user_interactions
         WHERE article_id = ?
           AND interaction_type IN ('read', 'unread', 'open')
           AND COALESCE(json_extract(
             CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
             '$.undone_at'
           ), 0) = 0
         ORDER BY timestamp DESC, rowid DESC
         LIMIT 1`,
      );

      const unhideStmt = db.prepare(
        'UPDATE articles SET hidden = 0, hidden_at = NULL, state_version = state_version + 1, updated_at = ? WHERE id = ? AND hidden = 1 AND hidden_at = ?',
      );
      const unsaveStmt = db.prepare(
        'UPDATE articles SET saved = 0, saved_at = NULL, state_version = state_version + 1, updated_at = ? WHERE id = ? AND saved = 1 AND saved_at = ?',
      );
      const unreadStmt = db.prepare(
        'UPDATE articles SET read = 0, read_at = NULL, state_version = state_version + 1, updated_at = ? WHERE id = ? AND read = 1 AND read_at = ?',
      );
      const removeExactTagStmt = db.prepare(
        'DELETE FROM article_tags WHERE article_id = ? AND normalized_tag = ? AND tag = ? AND created_at = ?',
      );
      const markInteractionUndoneStmt = db.prepare(
        `UPDATE user_interactions
         SET metadata = json_set(metadata, '$.undone_at', ?, '$.undo_operation_id', ?)
         WHERE id = ?`,
      );

      const reverted = {
        unhidden: 0,
        unsaved: 0,
        unread: 0,
        untagged: 0,
      };
      const revertedArticleIds = new Set<string>();
      const skippedArticleIds = new Set<string>();

      for (const row of runRows) {
        const article = selectArticleStmt.get(row.article_id) as
          | {
              id: string;
              hidden: number;
              hidden_at: number | null;
              rejected: number;
              thumbs_down: number;
              saved: number;
              saved_at: number | null;
              read: number;
              read_at: number | null;
            }
          | undefined;
        if (!article) {
          skippedArticleIds.add(row.article_id);
          continue;
        }

        if (row.interaction_type === 'hide') {
          const latest = latestHideDomainStmt.get(row.article_id) as
            | { id: string; interaction_type: string; timestamp: number }
            | undefined;
          if (
            article.hidden === 1 &&
            article.rejected === 0 &&
            article.thumbs_down === 0 &&
            article.hidden_at === row.timestamp &&
            latest?.id === row.id
          ) {
            const res = unhideStmt.run(now, row.article_id, row.timestamp);
            if (res.changes > 0) {
              markInteractionUndoneStmt.run(now, undoOpId, row.id);
              reverted.unhidden += 1;
              revertedArticleIds.add(row.article_id);
            } else {
              skippedArticleIds.add(row.article_id);
            }
          } else {
            skippedArticleIds.add(row.article_id);
          }
        } else if (row.interaction_type === 'save') {
          const latest = latestSaveDomainStmt.get(row.article_id) as
            | { id: string; interaction_type: string; timestamp: number }
            | undefined;
          if (
            article.saved === 1 &&
            article.saved_at === row.timestamp &&
            latest?.id === row.id
          ) {
            const res = unsaveStmt.run(now, row.article_id, row.timestamp);
            if (res.changes > 0) {
              markInteractionUndoneStmt.run(now, undoOpId, row.id);
              reverted.unsaved += 1;
              revertedArticleIds.add(row.article_id);
            } else {
              skippedArticleIds.add(row.article_id);
            }
          } else {
            skippedArticleIds.add(row.article_id);
          }
        } else if (row.interaction_type === 'read') {
          const latest = latestReadDomainStmt.get(row.article_id) as
            | { id: string; interaction_type: string; timestamp: number }
            | undefined;
          if (
            article.read === 1 &&
            article.read_at === row.timestamp &&
            latest?.id === row.id
          ) {
            const res = unreadStmt.run(now, row.article_id, row.timestamp);
            if (res.changes > 0) {
              markInteractionUndoneStmt.run(now, undoOpId, row.id);
              reverted.unread += 1;
              revertedArticleIds.add(row.article_id);
            } else {
              skippedArticleIds.add(row.article_id);
            }
          } else {
            skippedArticleIds.add(row.article_id);
          }
        } else if (row.interaction_type === 'auto_tag') {
          let normalizedTag: string | null = null;
          let tag: string | null = null;
          try {
            const parsed = JSON.parse(row.metadata) as Record<string, unknown>;
            if (typeof parsed.tag === 'string' && parsed.tag.trim()) {
              tag = parsed.tag;
            }
            if (
              typeof parsed.normalized_tag === 'string' &&
              parsed.normalized_tag.trim()
            ) {
              normalizedTag = parsed.normalized_tag.trim();
            } else if (tag) {
              normalizedTag = normalizeArticleTagKey(tag);
            }
          } catch {
            normalizedTag = null;
            tag = null;
          }
          if (normalizedTag && tag) {
            const res = removeExactTagStmt.run(
              row.article_id,
              normalizedTag,
              tag,
              row.timestamp,
            );
            if (res.changes > 0) {
              markInteractionUndoneStmt.run(now, undoOpId, row.id);
              reverted.untagged += 1;
              revertedArticleIds.add(row.article_id);
            } else {
              skippedArticleIds.add(row.article_id);
            }
          } else {
            skippedArticleIds.add(row.article_id);
          }
        }
      }

      if (revertedArticleIds.size > 0) {
        bumpServerStateRevision(db, now);
      }

      for (const id of revertedArticleIds) {
        skippedArticleIds.delete(id);
      }

      const stats = getFilterRuleStats(
        db,
        options.scope === 'feed'
          ? { scope: 'feed', feedId: options.feedId }
          : { scope: 'global' },
        now,
      );

      return {
        runId: options.runId,
        revertedCount: revertedArticleIds.size,
        skippedCount: skippedArticleIds.size,
        reverted,
        stats,
      };
    })
    .immediate();
}
