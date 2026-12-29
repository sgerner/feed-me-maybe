import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import { sqlArticleCrawlUnsettled } from '#lib/server/feed/enrichment-sql.ts';
import { updateHeuristicScores } from '#lib/server/preferences.ts';
import { getRankingFeedbackRevision } from '#lib/server/ranking-freshness.ts';
import { withScoreMutationContext } from '#lib/server/score-history.ts';

const DAY = 86_400_000;
const BATCH = 64;
const STATE = 'local_ranking_pass';
const PROGRESS = 'local_ranking_progress_revision';

type Position = { stamp: number; id: string };
type Pass = { generation: string; after?: Position };
type Batch = { scanned: number; scored: number; pending: boolean };
const idle: Batch = Object.freeze({ scanned: 0, scored: 0, pending: false });

function parsePass(raw: unknown): Pass | null {
  if (typeof raw !== 'string') return null;
  try {
    const saved: Pass = JSON.parse(raw);
    if (typeof saved?.generation !== 'string') return null;
    if (
      saved.after !== undefined &&
      (!Number.isSafeInteger(saved.after?.stamp) ||
        typeof saved.after?.id !== 'string')
    )
      return null;
    return saved;
  } catch {
    return null;
  }
}

/** A change in reading depth affects only local scores. Never invalidate a provider job. */
export function advanceReadingProgressRevision(
  db: Database.Database,
  now: number,
): void {
  db.prepare(
    `INSERT INTO app_settings(key,value,updated_at) VALUES (?, '1',?)
    ON CONFLICT(key) DO UPDATE SET value=CAST(app_settings.value AS INTEGER)+1, updated_at=excluded.updated_at`,
  ).run(PROGRESS, now);
}

// Both streams seek existing partial indexes. Include hidden bookmarks because
// the ranked Saved view can still display them. A range on the leading expression
// lets SQLite seek instead of re-reading every previous page of the index.
function candidates(db: Database.Database, after?: Position): Position[] {
  const seek = (clock: string) =>
    after ? ` AND ${clock} <= ? AND (${clock},a.id) < (?,?)` : '';
  const live = 'COALESCE(a.published_at,a.fetched_at)';
  const saved = 'COALESCE(a.saved_at,a.updated_at,a.fetched_at)';
  const params = after ? [after.stamp, after.stamp, after.id] : [];
  return db
    .prepare(
      `
    SELECT a.id,${live} AS stamp FROM articles a INDEXED BY idx_articles_visible_order
    WHERE a.hidden=0${seek(live)}
    UNION ALL
    SELECT a.id,${saved} AS stamp FROM articles a INDEXED BY idx_articles_saved_order
    WHERE a.saved=1 AND a.hidden=1${seek(saved)}
    ORDER BY stamp DESC,id DESC LIMIT ?
  `,
    )
    .all(...params, ...params, BATCH + 1) as Position[];
}

/**
 * Finish the bounded foreground refresh without widening the paid job queue.
 * Continue a pass across bursts of votes, then catch up to the newest revision.
 * Each batch uses current evidence so undo always wins. The checkpoint commits
 * in the same transaction as the scores and their pagination history.
 */
export function refreshLocalRankingBatch(
  now = Date.now(),
  db = getDb(),
): Batch {
  const run = (): Batch => {
    const read = db
      .prepare('SELECT value FROM app_settings WHERE key=?')
      .pluck();
    const state = parsePass(read.get(STATE));
    const revision = getRankingFeedbackRevision(db);
    if (
      !state &&
      !revision &&
      !db
        .prepare(
          `
      SELECT 1 FROM user_preference_memory UNION ALL SELECT 1 FROM user_interactions LIMIT 1
    `,
        )
        .get()
    )
      return idle;
    const generation = [
      revision,
      read.get(PROGRESS) ?? 0,
      Math.floor(now / DAY),
    ].join('/');
    if (!state?.after && state?.generation === generation) return idle;
    const started = state?.after ? state.generation : generation;
    const page = candidates(db, state?.after);
    const more = page.length > BATCH;
    if (more) page.pop();
    const ids = db
      .prepare(
        `
       SELECT a.id FROM json_each(?) item
       CROSS JOIN articles a ON a.id=item.value
       CROSS JOIN feeds f ON f.id=a.feed_id
       WHERE f.enabled=1 AND a.cleared_at IS NULL AND a.rejected=0 AND a.thumbs_down=0
         AND COALESCE(a.snoozed_until,0)<=? AND COALESCE(f.snoozed_until,0)<=?
         AND NOT ${sqlArticleCrawlUnsettled('a', 'f')}
    `,
      )
      .pluck()
      .all(JSON.stringify(page.map((r) => r.id)), now, now) as string[];
    if (ids.length) {
      withScoreMutationContext({ db, reason: 'background' }, () =>
        updateHeuristicScores(ids, { db, now }),
      );
    }
    const next: Pass = {
      generation: started,
      after: more ? page.at(-1) : undefined,
    };
    db.prepare(
      `INSERT INTO app_settings(key,value,updated_at) VALUES (?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
    ).run(STATE, JSON.stringify(next), now);
    return {
      scanned: page.length,
      scored: ids.length,
      pending: more || started !== generation,
    };
  };
  return db.inTransaction ? run() : db.transaction(run).immediate();
}
