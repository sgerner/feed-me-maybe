export const FILTER_RULE_PREVIEW_ARTICLE_LIMIT = 200;
export const FILTER_RULE_PREVIEW_SAMPLE_LIMIT = 20;

export type FilterRulePreviewOutcome =
  | 'hidden_by_block'
  | 'hidden_by_keep'
  | 'auto_saved'
  | 'marked_read'
  | 'auto_tagged';

export type FilterRulePreviewScope = 'feed' | 'global';

export type FilterRulePreviewCounts = {
  hiddenByBlock: number;
  hiddenByKeep: number;
  autoSaved: number;
  markedRead: number;
  autoTagged: number;
  unchanged: number;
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
};
