/** Live signals for one article. No feed history or click predictions. */
export type ArticleRankingReasons = {
  freshness: 'new' | 'recent' | 'older' | 'undated';
  feedback: ('liked' | 'saved' | 'disliked' | 'read' | 'hidden')[];
  preferences: {
    id: string;
    label: string;
    type: string;
    polarity: 'positive' | 'negative';
  }[];
  recentTerms: string[];
  hasArticleAnalysis: boolean;
  hasProviderScore: boolean;
  pending: boolean;
};
