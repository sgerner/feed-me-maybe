export const FILTER_RULE_PREVIEW_ARTICLE_LIMIT = 200;
export const FILTER_RULE_PREVIEW_SAMPLE_LIMIT = 20;
export const FILTER_RULE_RETROACTIVE_APPLY_LIMIT = 1000;
export const FILTER_RULE_STATS_WINDOW_DAYS = 30;

export type FilterRulePreviewOutcome =
  | 'hidden_by_block'
  | 'hidden_by_keep'
  | 'auto_saved'
  | 'marked_read'
  | 'auto_tagged';

export type FilterRulePreviewScope = 'feed' | 'global';

export type FilterRuleStatEntry = {
  rule: string;
  hits: number;
  lastMatchedAt: number | null;
};

export type FilterRuleStatsByCategory = {
  windowDays: number;
  block: FilterRuleStatEntry[];
  keep: FilterRuleStatEntry[];
  markRead: FilterRuleStatEntry[];
  autoSave: FilterRuleStatEntry[];
  autoTag: FilterRuleStatEntry[];
};

export type FilterRulePreviewCounts = {
  hiddenByBlock: number;
  hiddenByKeep: number;
  autoSaved: number;
  markedRead: number;
  autoTagged: number;
  unchanged: number;
};

export type FilterRuleUnreadPreview = {
  evaluatedCount: number;
  articleLimit: number;
  matchedCount: number;
  counts: FilterRulePreviewCounts;
};

export type FilterRulePreviewSample = {
  articleId: string;
  title: string;
  feedId?: string;
  feedTitle?: string;
  outcome: FilterRulePreviewOutcome;
  ruleScope: FilterRulePreviewScope;
  matchedRule: string;
  matchedTags?: string[];
};

export type FilterRulePreviewResponse = {
  evaluatedCount: number;
  articleLimit: number;
  sampleLimit: number;
  totalMatched: number;
  counts: FilterRulePreviewCounts;
  samples: FilterRulePreviewSample[];
  unreadPreview?: FilterRuleUnreadPreview;
};

export type FilterRuleRetroactiveApplyResponse = {
  runId: string;
  scope: FilterRulePreviewScope;
  evaluatedCount: number;
  articleLimit: number;
  affectedCount: number;
  counts: FilterRulePreviewCounts;
  affectedArticleIds: string[];
  stats: FilterRuleStatsByCategory;
};

export type FilterRuleRetroactiveUndoResponse = {
  runId: string;
  revertedCount: number;
  skippedCount: number;
  reverted: {
    unhidden: number;
    unsaved: number;
    unread: number;
    untagged: number;
  };
  stats: FilterRuleStatsByCategory;
};
