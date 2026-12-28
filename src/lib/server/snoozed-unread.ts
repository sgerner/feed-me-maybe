/**
 * Counts a feed's actively snoozed unread articles, to subtract from its unread badge.
 * Binds one parameter: the current time. Checking snoozed_until in the main aggregates instead
 * would read every wide article row, because their indexes do not cover it.
 */
export function snoozedUnreadCountSql(
  feedIdSql: string,
  options: { unclearedOnly?: boolean } = {},
): string {
  return `(SELECT COUNT(*) FROM articles INDEXED BY idx_articles_feed_snoozed
           WHERE feed_id = ${feedIdSql} AND snoozed_until > ?
             AND snoozed_until IS NOT NULL AND read = 0 AND hidden = 0
             AND rejected = 0 AND thumbs_down = 0
             ${options.unclearedOnly ? 'AND cleared_at IS NULL' : ''})`;
}
