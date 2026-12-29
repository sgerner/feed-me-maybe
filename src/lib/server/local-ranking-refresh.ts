import type Database from 'better-sqlite3';
import { getDb } from '#lib/server/db/index.ts';
import { sqlArticleCrawlUnsettled } from '#lib/server/feed/enrichment-sql.ts';
import { updateHeuristicScores } from '#lib/server/preferences.ts';
import { getRankingFeedbackRevision } from '#lib/server/db/ranking-revision.ts';
import { nextReadingInterestExpiry } from '#lib/server/reading-interests.ts';
import { withScoreMutationContext } from '#lib/server/score-history.ts';

const DAY = 86_400_000;
const BATCH = 64;
const STATE = 'local_ranking_pass';
const PROGRESS = 'local_ranking_progress_revision';

type Position = { stamp: number; id: string; bookmarks?: boolean };
type Pass = { generation: string; after?: Position; reviewAt: number | null };
type Batch = { scanned: number; scored: number; pending: boolean };
const idle: Batch = Object.freeze({ scanned: 0, scored: 0, pending: false });

function parsePass(raw: unknown): Pass | null {
  if (typeof raw !== 'string') return null;
  try {
    const saved: Pass = JSON.parse(raw);
    if (typeof saved?.generation !== 'string') return null;
    // Legacy cursors have no deadline. Finish their pass and catch up once.
    if (saved.after && saved.reviewAt === undefined) saved.reviewAt = 0;
    if (saved.reviewAt !== null && !Number.isSafeInteger(saved.reviewAt))
      return null;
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

/** Changes to recent reading signals affect only local scores. Never invalidate a provider job. */
export function advanceReadingProgressRevision(
  db: Database.Database,
  now: number,
): void {
  db.prepare(
    `INSERT INTO app_settings(key,value,updated_at) VALUES (?, '1',?)
    ON CONFLICT(key) DO UPDATE SET value=CAST(app_settings.value AS INTEGER)+1, updated_at=excluded.updated_at`,
  ).run(PROGRESS, now);
}

function generation(db: Database.Database, revision: number): string {
  const progress = db
    .prepare('SELECT value FROM app_settings WHERE key=?')
    .pluck()
    .get(PROGRESS);
  // Include the local scoring version so old libraries converge through
  // the usual bounded pass without invalidating provider scores.
  return [4, revision, progress ?? 0].join('/');
}

function persist(db: Database.Database, state: Pass, now: number) {
  db.prepare(
    `INSERT INTO app_settings(key,value,updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
  ).run(STATE, JSON.stringify(state), now);
}

// Revisit idle profiles weekly or as labels leave the 90-day window. This
// avoids a system-wide timer boundary and leaves reset libraries idle.
function nextReview(db: Database.Database, now: number, cleared = false) {
  const weekly = now + 7 * DAY;
  const expiry = cleared ? null : nextReadingInterestExpiry(db, now, weekly);
  if (expiry !== null && expiry <= weekly) return expiry;
  return db.prepare('SELECT 1 FROM user_preference_memory LIMIT 1').get()
    ? weekly
    : expiry;
}

export function finishLocalRankingPass(
  db: Database.Database,
  revision: number,
  now: number,
  cleared = false,
) {
  const reviewAt = nextReview(db, now, cleared);
  persist(db, { generation: generation(db, revision), reviewAt }, now);
}

type Candidate = Position & { hidden: number };

// Walk the two indexes separately. Scan the saved index once, only after
// visible stories, to avoid searching every visible bookmark in each batch.
function candidates(db: Database.Database, after?: Position): Candidate[] {
  function seek(
    bookmarks: boolean,
    limit: number,
    where?: Position,
  ): Candidate[] {
    const clock = bookmarks
      ? 'COALESCE(a.saved_at,a.updated_at,a.fetched_at)'
      : 'COALESCE(a.published_at,a.fetched_at)';
    const source = bookmarks
      ? 'idx_articles_saved_order WHERE a.saved=1'
      : 'idx_articles_visible_order WHERE a.hidden=0';
    // The explicit range makes SQLite seek on the indexed expression too.
    const boundary = where ? `AND ${clock} <= ? AND (${clock},a.id)<(?,?)` : '';
    const params = where ? [where.stamp, where.stamp, where.id] : [];
    const rows = db
      .prepare(
        `SELECT a.id,${clock} AS stamp,a.hidden
      FROM articles a INDEXED BY ${source} ${boundary}
      ORDER BY stamp DESC, a.id DESC LIMIT ?`,
      )
      .all(...params, limit) as Candidate[];
    return rows.map((r) => ({ ...r, bookmarks }));
  }
  if (after?.bookmarks) return seek(true, BATCH + 1, after);
  const live = seek(false, BATCH + 1, after);
  if (live.length > BATCH) return live;
  return live.concat(seek(true, BATCH + 1 - live.length));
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
    // Two index seeks skip passive checkpoints even in a large library.
    if (
      !state &&
      !revision &&
      !db
        .prepare(
          `
      SELECT 1 FROM user_preference_memory
      UNION ALL SELECT 1 FROM user_interactions WHERE interaction_type < 'reading_checkpoint'
      UNION ALL SELECT 1 FROM user_interactions WHERE interaction_type > 'reading_checkpoint'
      LIMIT 1
    `,
        )
        .get()
    )
      return idle;
    const current = generation(db, revision);
    if (
      !state?.after &&
      state?.generation === current &&
      (state.reviewAt === null || state.reviewAt > now)
    )
      return idle;
    const started = state?.after ? state.generation : current;
    // Carry the first page's deadline through the pass. Otherwise an expiry
    // between pages can strand old scores when the profile goes dormant.
    const reviewAt = state?.after ? state.reviewAt : nextReview(db, now);
    const page = candidates(db, state?.after);
    const more = page.length > BATCH;
    if (more) page.pop();
    // Visible saved rows were handled in the first pass. Snoozing affects
    // visibility only. Refresh their scores too so they return up to date.
    const eligible = page
      .filter((r) => !r.bookmarks || r.hidden)
      .map((r) => r.id);
    const ids = db
      .prepare(
        `
       SELECT a.id FROM json_each(?) item
       CROSS JOIN articles a ON a.id=item.value
       CROSS JOIN feeds f ON f.id=a.feed_id
       WHERE (f.enabled=1 OR a.saved=1) AND a.cleared_at IS NULL AND a.rejected=0 AND a.thumbs_down=0
         AND NOT ${sqlArticleCrawlUnsettled('a', 'f')}
    `,
      )
      .pluck()
      .all(JSON.stringify(eligible)) as string[];
    if (ids.length) {
      withScoreMutationContext({ db, reason: 'background' }, () =>
        updateHeuristicScores(ids, { db, now, skipUnchanged: true }),
      );
    }
    if (more) {
      const { id, stamp, bookmarks } = page.at(-1)!;
      persist(
        db,
        { generation: started, reviewAt, after: { id, stamp, bookmarks } },
        now,
      );
    } else {
      persist(db, { generation: started, reviewAt }, now);
    }
    return {
      scanned: page.length,
      scored: ids.length,
      pending:
        more || started !== current || (reviewAt !== null && reviewAt <= now),
    };
  };
  return db.inTransaction ? run() : db.transaction(run).immediate();
}
