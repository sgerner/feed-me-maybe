import {
  applyArticleState,
  ArticleStateError,
  type ArticleStateAction,
} from '#lib/server/article-state.ts';

export type InteractionType =
  | 'read'
  | 'unread'
  | 'hide'
  | 'save'
  | 'thumbs_up'
  | 'unthumbs_up'
  | 'thumbs_down'
  | 'boost'
  | 'unhide'
  | 'unsave'
  | 'open';

export function recordInteraction(
  articleId: string,
  type: InteractionType,
  options: { visibleArticleIds?: unknown; hideOnOpen?: boolean } = {},
): { read: boolean; hidden: boolean; warning?: string } | null {
  const action: ArticleStateAction = type === 'thumbs_down' ? 'reject' : type;
  try {
    const result = applyArticleState({
      articleIds: [articleId],
      action,
      ...(options.visibleArticleIds !== undefined
        ? { visibleArticleIds: options.visibleArticleIds }
        : {}),
      ...(action === 'open' && options.hideOnOpen !== undefined
        ? { hideOnOpen: options.hideOnOpen }
        : {}),
    });
    const after = result.changes[0]?.after;
    return after
      ? {
          read: after.read,
          hidden: after.hidden,
          ...(result.warning ? { warning: result.warning } : {}),
        }
      : null;
  } catch (error: unknown) {
    if (error instanceof ArticleStateError && error.status === 404) {
      return null;
    }
    throw error;
  }
}
