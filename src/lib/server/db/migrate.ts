import crypto from 'node:crypto';
import { ACTIVE_PREFERENCE_HIDE } from './preference-hide.ts';
import { getDb, registerDbFunctions } from './index.ts';
import { refreshTrackedPromptSnapshotForEquivalentChurn } from '#lib/server/ai/prompt-snapshots.ts';
import {
  coerceText,
  decodeHtmlEntities,
  normalizeTextArray,
  parseJsonTextArray,
  truncateSummary,
} from '#lib/server/normalization.ts';
import {
  parseSearchQuery,
  resolveSearchSort,
  type SearchSort,
} from '#lib/search-query.ts';
import { sanitizeHtml } from '#lib/utils/format.ts';

type Database = ReturnType<typeof getDb>;

function ensurePreferenceHideIndex(db: Database): void {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_interactions_preference_hide
    ON user_interactions(article_id) WHERE ${ACTIVE_PREFERENCE_HIDE}`);
}

function ensureFeedRankIndex(db: Database): void {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_articles_feed_visible_rank
    ON articles(feed_id, read, COALESCE(NULLIF(combined_score, 0), heuristic_score, 0) DESC, published_at DESC)
    WHERE hidden = 0`);
}

function ensureFeedHiddenOrderIndex(db: Database): void {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_articles_feed_hidden_order
    ON articles(feed_id, COALESCE(published_at, fetched_at) DESC, id DESC)
    WHERE hidden = 1 AND cleared_at IS NULL
      AND COALESCE(rejected, 0) = 0 AND COALESCE(thumbs_down, 0) = 0`);
}

const initializedConnections = new WeakSet<Database>();

type Migration = {
  version: number;
  name: string;
  apply: (db: Database) => void;
};

const ARTICLE_STATE_WATERMARK_SAVED_TS =
  '(CASE WHEN saved_at IS NOT NULL THEN saved_at ELSE 0 END)';
const ARTICLE_STATE_WATERMARK_SAVED_FALLBACK_TS =
  '(CASE WHEN saved = 1 THEN CASE WHEN saved_at IS NOT NULL THEN saved_at WHEN created_at IS NOT NULL THEN created_at WHEN fetched_at IS NOT NULL THEN fetched_at ELSE 0 END ELSE 0 END)';
const ARTICLE_STATE_WATERMARK_REJECTED_TS =
  '(CASE WHEN rejected_at IS NOT NULL THEN rejected_at ELSE 0 END)';
const ARTICLE_STATE_WATERMARK_UNCLEARED_READ_TS =
  '(CASE WHEN cleared_at IS NULL AND read_at IS NOT NULL THEN read_at ELSE 0 END)';
const ARTICLE_STATE_WATERMARK_MAX_SAVED_PAIR = `(CASE WHEN ${ARTICLE_STATE_WATERMARK_SAVED_TS} >= ${ARTICLE_STATE_WATERMARK_SAVED_FALLBACK_TS} THEN ${ARTICLE_STATE_WATERMARK_SAVED_TS} ELSE ${ARTICLE_STATE_WATERMARK_SAVED_FALLBACK_TS} END)`;
const ARTICLE_STATE_WATERMARK_MAX_READ_REJECT_PAIR = `(CASE WHEN ${ARTICLE_STATE_WATERMARK_REJECTED_TS} >= ${ARTICLE_STATE_WATERMARK_UNCLEARED_READ_TS} THEN ${ARTICLE_STATE_WATERMARK_REJECTED_TS} ELSE ${ARTICLE_STATE_WATERMARK_UNCLEARED_READ_TS} END)`;
const ARTICLE_STATE_WATERMARK_EXPR = `CASE WHEN ${ARTICLE_STATE_WATERMARK_MAX_SAVED_PAIR} >= ${ARTICLE_STATE_WATERMARK_MAX_READ_REJECT_PAIR} THEN ${ARTICLE_STATE_WATERMARK_MAX_SAVED_PAIR} ELSE ${ARTICLE_STATE_WATERMARK_MAX_READ_REJECT_PAIR} END`;
const ARTICLE_STATE_WATERMARK_PREDICATE =
  'saved = 1 OR saved_at IS NOT NULL OR rejected_at IS NOT NULL OR (cleared_at IS NULL AND read_at IS NOT NULL)';

function hasColumn(db: Database, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return columns.some((candidate) => candidate.name === column);
}

function ensureColumn(
  db: Database,
  table: string,
  column: string,
  definition: string,
): void {
  if (!hasColumn(db, table, column)) {
    db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run();
  }
}

function hasExistingAiMetadataOutput(meta: {
  summary: string | null;
  topics: string | null;
  entities: string | null;
  content_type: string | null;
  signals: string | null;
  ai_relevance_score: number | null;
  novelty_score: number | null;
  quality_score: number | null;
}): boolean {
  if ((meta.summary || '').trim().length > 0) return true;
  if ((meta.content_type || '').trim().length > 0) return true;
  for (const rawJson of [meta.topics, meta.entities, meta.signals]) {
    if (parseJsonTextArray(rawJson).length > 0) return true;
  }
  return (
    Number(meta.ai_relevance_score || 0) > 0 ||
    Number(meta.novelty_score || 0) > 0 ||
    Number(meta.quality_score || 0) > 0
  );
}

export function repairPostV18MetadataAndSearchTitles(db: Database): void {
  const now = Date.now();

  const strandedRows = db
    .prepare(
      `
        SELECT am.id AS metadata_id,
               am.article_id,
               am.created_at,
               am.summary AS ai_summary,
               a.id AS has_article,
               a.title,
               a.author,
               a.categories,
               a.summary AS article_summary,
               a.content AS article_content
        FROM article_ai_metadata am
        LEFT JOIN articles a ON a.id = am.article_id
        WHERE am.analysis_status = 'pending'
          AND TRIM(COALESCE(am.summary, '')) != ''
      `,
    )
    .all() as Array<{
    metadata_id: string;
    article_id: string;
    created_at: number;
    ai_summary: string | null;
    has_article: string | null;
    title: string | null;
    author: string | null;
    categories: string | null;
    article_summary: string | null;
    article_content: string | null;
  }>;

  if (strandedRows.length > 0) {
    const restoreMetaStmt = db.prepare(
      `
        UPDATE article_ai_metadata
        SET analysis_status = 'ready',
            analysis_error = '',
            processed_at = COALESCE(processed_at, created_at, ?)
        WHERE id = ?
      `,
    );
    const deleteRefreshQueueStmt = db.prepare(
      'DELETE FROM ranking_refresh_queue WHERE article_id = ?',
    );
    db.transaction(() => {
      for (const row of strandedRows) {
        restoreMetaStmt.run(now, row.metadata_id);
        deleteRefreshQueueStmt.run(row.article_id);
        if (row.has_article) {
          refreshTrackedPromptSnapshotForEquivalentChurn(
            db,
            row.article_id,
            {
              metadataId: row.metadata_id,
              createdAt: row.created_at,
              promptInput: {
                title: row.title,
                author: row.author,
                categories: row.categories,
                summary: row.article_summary,
                content: row.article_content,
              },
              rankingInput: {
                title: row.title,
                author: row.author,
                categories: row.categories,
                summary: row.article_summary,
                aiSummary: row.ai_summary,
                content: row.article_content,
              },
            },
            now,
          );
        }
      }
      db.prepare(
        `
          INSERT INTO app_settings (key, value, updated_at)
          VALUES ('ranking_rebuild_pending', 'true', ?)
          ON CONFLICT(key) DO UPDATE SET
            value = 'true',
            updated_at = excluded.updated_at
        `,
      ).run(now);
    })();
  }

  const hasSearchMap = Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'article_search_map'",
      )
      .get(),
  );
  const hasArticleSearch = Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'article_search'",
      )
      .get(),
  );
  if (!hasSearchMap || !hasArticleSearch) return;

  const triggerRows = db
    .prepare(
      `
        SELECT name, sql
        FROM sqlite_master
        WHERE type = 'trigger'
          AND name IN (
            'articles_search_after_insert',
            'articles_search_after_update',
            'articles_search_after_delete',
            'feeds_search_after_update'
          )
      `,
    )
    .all() as Array<{ name: string; sql: string | null }>;
  const triggerSqlByName = new Map(
    triggerRows.map((row) => [row.name, row.sql || '']),
  );
  const insertTriggerSql =
    triggerSqlByName.get('articles_search_after_insert') || '';
  const updateTriggerSql =
    triggerSqlByName.get('articles_search_after_update') || '';
  const deleteTriggerSql =
    triggerSqlByName.get('articles_search_after_delete') || '';
  const feedTriggerSql =
    triggerSqlByName.get('feeds_search_after_update') || '';

  const triggersNeedRepair =
    !/strip_html\s*\(\s*(?:coalesce\s*\(\s*)?new\.title/i.test(
      insertTriggerSql,
    ) ||
    !/strip_html\s*\(\s*(?:coalesce\s*\(\s*)?new\.title/i.test(
      updateTriggerSql,
    ) ||
    !deleteTriggerSql ||
    !/strip_html\s*\(\s*(?:coalesce\s*\(\s*)?a\.title/i.test(feedTriggerSql);

  if (triggersNeedRepair) {
    db.transaction(() => {
      db.exec(`
        DROP TRIGGER IF EXISTS articles_search_after_insert;
        DROP TRIGGER IF EXISTS articles_search_after_update;
        DROP TRIGGER IF EXISTS articles_search_after_delete;
        DROP TRIGGER IF EXISTS feeds_search_after_update;

        CREATE TRIGGER articles_search_after_insert
        AFTER INSERT ON articles
        BEGIN
          DELETE FROM article_search
          WHERE rowid IN (SELECT fts_rowid FROM article_search_map WHERE article_id = NEW.id);
          DELETE FROM article_search_map WHERE article_id = NEW.id;
          INSERT INTO article_search_map(article_id)
          SELECT NEW.id FROM feeds f WHERE f.id = NEW.feed_id;
          INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
          SELECT m.fts_rowid, NEW.id, strip_html(COALESCE(NEW.title, '')), COALESCE(NEW.author, ''),
                 strip_html(COALESCE(NEW.summary, '')), strip_html(COALESCE(NEW.content, '')),
                 COALESCE(f.title, ''),
                 TRIM(COALESCE(f.category, '') || ' ' || COALESCE(NEW.categories, ''))
          FROM feeds f
          JOIN article_search_map m ON m.article_id = NEW.id
          WHERE f.id = NEW.feed_id;
        END;

        CREATE TRIGGER articles_search_after_update
        AFTER UPDATE OF id, feed_id, title, author, summary, content, categories ON articles
        WHEN OLD.id IS NOT NEW.id
          OR OLD.feed_id IS NOT NEW.feed_id
          OR OLD.title IS NOT NEW.title
          OR OLD.author IS NOT NEW.author
          OR OLD.summary IS NOT NEW.summary
          OR OLD.content IS NOT NEW.content
          OR OLD.categories IS NOT NEW.categories
        BEGIN
          DELETE FROM article_search
          WHERE rowid IN (SELECT fts_rowid FROM article_search_map WHERE article_id IN (OLD.id, NEW.id));
          DELETE FROM article_search_map WHERE article_id IN (OLD.id, NEW.id);
          INSERT INTO article_search_map(article_id)
          SELECT NEW.id FROM feeds f WHERE f.id = NEW.feed_id;
          INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
          SELECT m.fts_rowid, NEW.id, strip_html(COALESCE(NEW.title, '')), COALESCE(NEW.author, ''),
                 strip_html(COALESCE(NEW.summary, '')), strip_html(COALESCE(NEW.content, '')),
                 COALESCE(f.title, ''),
                 TRIM(COALESCE(f.category, '') || ' ' || COALESCE(NEW.categories, ''))
          FROM feeds f
          JOIN article_search_map m ON m.article_id = NEW.id
          WHERE f.id = NEW.feed_id;
        END;

        CREATE TRIGGER articles_search_after_delete
        AFTER DELETE ON articles
        BEGIN
          DELETE FROM article_search
          WHERE rowid IN (SELECT fts_rowid FROM article_search_map WHERE article_id = OLD.id);
          DELETE FROM article_search_map WHERE article_id = OLD.id;
        END;

        CREATE TRIGGER feeds_search_after_update
        AFTER UPDATE OF title, category ON feeds
        WHEN OLD.title IS NOT NEW.title OR OLD.category IS NOT NEW.category
        BEGIN
          DELETE FROM article_search
          WHERE rowid IN (
            SELECT m.fts_rowid
            FROM article_search_map m
            JOIN articles a ON a.id = m.article_id
            WHERE a.feed_id = OLD.id
          );
          DELETE FROM article_search_map
          WHERE article_id IN (SELECT id FROM articles WHERE feed_id = OLD.id);
          INSERT INTO article_search_map(article_id)
          SELECT a.id FROM articles a WHERE a.feed_id = NEW.id;
          INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
          SELECT m.fts_rowid, a.id, strip_html(COALESCE(a.title, '')), COALESCE(a.author, ''),
                 strip_html(COALESCE(a.summary, '')), strip_html(COALESCE(a.content, '')),
                 COALESCE(NEW.title, ''),
                 TRIM(COALESCE(NEW.category, '') || ' ' || COALESCE(a.categories, ''))
          FROM articles a
          JOIN article_search_map m ON m.article_id = a.id
          WHERE a.feed_id = NEW.id;
        END;
      `);
    })();
  }

  const dirtySearchRows = db
    .prepare(
      `
        SELECT m.fts_rowid,
               a.id AS article_id,
               strip_html(COALESCE(a.title, '')) AS clean_title,
               COALESCE(a.author, '') AS author,
               strip_html(COALESCE(a.summary, '')) AS clean_summary,
               strip_html(COALESCE(a.content, '')) AS clean_content,
               COALESCE(f.title, '') AS feed_title,
               TRIM(COALESCE(f.category, '') || ' ' || COALESCE(a.categories, '')) AS category
        FROM article_search_map m
        JOIN articles a ON a.id = m.article_id
        JOIN feeds f ON f.id = a.feed_id
        JOIN article_search s ON s.rowid = m.fts_rowid
        WHERE s.title IS NOT strip_html(COALESCE(a.title, ''))
      `,
    )
    .all() as Array<{
    fts_rowid: number;
    article_id: string;
    clean_title: string;
    author: string;
    clean_summary: string;
    clean_content: string;
    feed_title: string;
    category: string;
  }>;

  if (dirtySearchRows.length > 0) {
    const deleteFtsRow = db.prepare(
      'DELETE FROM article_search WHERE rowid = ?',
    );
    const insertFtsRow = db.prepare(
      `
        INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
    );
    db.transaction(() => {
      for (const row of dirtySearchRows) {
        deleteFtsRow.run(row.fts_rowid);
        insertFtsRow.run(
          row.fts_rowid,
          row.article_id,
          row.clean_title,
          row.author,
          row.clean_summary,
          row.clean_content,
          row.feed_title,
          row.category,
        );
      }
    })();
  }
}

function unwrapLegacyEscapedHtml(
  value: string | null | undefined,
  articleUrl: string | null | undefined,
  isSummary: boolean,
): string | null {
  if (!value) return null;
  if (/<(?:!--|\/?[a-zA-Z!])/.test(value)) return null;

  const leadingBlockRe =
    /^\s*(?:&lt;!--[\s\S]*?--&gt;\s*)*&lt;(?:div|p|article|section|blockquote|pre|ul|ol|table|figure|h[1-6])(?:\s(?:[^&]|&(?!gt;))*?)?&gt;/i;
  if (!leadingBlockRe.test(value)) return null;

  const trailingBlockRe =
    /&lt;\/(?:div|p|article|section|blockquote|pre|ul|ol|table|figure|h[1-6])\s*&gt;(?:\s*&lt;!--[\s\S]*?--&gt;)*\s*$/i;
  const hasClosingBlock = trailingBlockRe.test(value);
  const isTruncatedSummary =
    isSummary &&
    !hasClosingBlock &&
    (value.endsWith('...') || value.endsWith('…'));
  if (!hasClosingBlock && !isTruncatedSummary) return null;

  const decoded = decodeHtmlEntities(value).trim();
  if (!decoded) return null;

  if (isSummary && (decoded.length > 500 || isTruncatedSummary)) {
    const truncated = truncateSummary(decoded);
    return truncated !== value ? truncated : null;
  }

  const sanitized = sanitizeHtml(decoded, articleUrl || undefined).trim();
  return sanitized !== value ? sanitized : null;
}

const migrations: Migration[] = [
  {
    version: 1,
    name: 'article_state_search_foundation',
    apply: (db) => {
      // Additive fields preserve the existing read/hidden/saved/reaction flags.
      ensureColumn(db, 'articles', 'read_at', 'INTEGER');
      ensureColumn(db, 'articles', 'saved_at', 'INTEGER');
      ensureColumn(db, 'articles', 'hidden_at', 'INTEGER');
      ensureColumn(db, 'articles', 'rejected', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'articles', 'rejected_at', 'INTEGER');
      ensureColumn(
        db,
        'articles',
        'state_version',
        'INTEGER NOT NULL DEFAULT 0',
      );

      // Backfill explicit timestamps from the existing interaction history.
      db.prepare(
        `
        UPDATE articles
        SET read_at = CASE
              WHEN read = 1 THEN COALESCE(
                (SELECT MAX(timestamp) FROM user_interactions
                 WHERE article_id = articles.id AND interaction_type IN ('read', 'open')),
                COALESCE(NULLIF(updated_at, 0), NULLIF(created_at, 0), fetched_at)
              )
              ELSE NULL
            END,
            saved_at = CASE
              WHEN saved = 1 THEN COALESCE(
                (SELECT MAX(timestamp) FROM user_interactions
                 WHERE article_id = articles.id AND interaction_type = 'save'),
                COALESCE(NULLIF(updated_at, 0), NULLIF(created_at, 0), fetched_at)
              )
              ELSE NULL
            END,
            hidden_at = CASE
              WHEN hidden = 1 THEN COALESCE(
                (SELECT MAX(timestamp) FROM user_interactions
                 WHERE article_id = articles.id AND interaction_type = 'hide'),
                COALESCE(NULLIF(updated_at, 0), NULLIF(created_at, 0), fetched_at)
              )
              ELSE NULL
            END,
            rejected = CASE WHEN thumbs_down = 1 THEN 1 ELSE 0 END,
            rejected_at = CASE
              WHEN thumbs_down = 1 THEN COALESCE(
                (SELECT MAX(timestamp) FROM user_interactions
                 WHERE article_id = articles.id AND interaction_type = 'thumbs_down'),
                COALESCE(NULLIF(updated_at, 0), NULLIF(created_at, 0), fetched_at)
              )
              ELSE NULL
            END
      `,
      ).run();

      db.prepare(
        `
        CREATE TABLE IF NOT EXISTS article_state_history (
          id TEXT PRIMARY KEY,
          operation_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
          action TEXT NOT NULL,
          before_state TEXT NOT NULL DEFAULT '{}',
          after_state TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL,
          undone_at INTEGER
        )
      `,
      ).run();
      db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_article_state_history_operation ON article_state_history(operation_id)',
      ).run();
      db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_article_state_history_article ON article_state_history(article_id, created_at)',
      ).run();
      db.prepare(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_article_state_history_idempotency ON article_state_history(idempotency_key, article_id)',
      ).run();

      db.prepare(
        `
        CREATE TABLE IF NOT EXISTS saved_searches (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          query TEXT NOT NULL DEFAULT '',
          description TEXT DEFAULT '',
          pinned INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `,
      ).run();
      db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_saved_searches_updated ON saved_searches(updated_at)',
      ).run();

      db.prepare(
        `
        CREATE VIRTUAL TABLE IF NOT EXISTS article_search USING fts5(
          article_id UNINDEXED,
          title,
          author,
          summary,
          content,
          feed_title,
          category,
          tokenize = 'unicode61 remove_diacritics 2'
        )
      `,
      ).run();

      // Rebuild once during migration, then let SQLite keep the index current.
      db.prepare('DELETE FROM article_search').run();
      db.prepare(
        `
        INSERT INTO article_search(article_id, title, author, summary, content, feed_title, category)
        SELECT a.id, COALESCE(a.title, ''), COALESCE(a.author, ''),
               COALESCE(a.summary, ''), COALESCE(a.content, ''),
               COALESCE(f.title, ''), COALESCE(f.category, '')
        FROM articles a JOIN feeds f ON f.id = a.feed_id
      `,
      ).run();

      db.prepare(
        `
        CREATE TRIGGER IF NOT EXISTS articles_search_after_insert
        AFTER INSERT ON articles
        BEGIN
          INSERT INTO article_search(article_id, title, author, summary, content, feed_title, category)
          SELECT NEW.id, COALESCE(NEW.title, ''), COALESCE(NEW.author, ''),
                 COALESCE(NEW.summary, ''), COALESCE(NEW.content, ''),
                 COALESCE(f.title, ''), COALESCE(f.category, '')
          FROM feeds f WHERE f.id = NEW.feed_id;
        END
      `,
      ).run();
      db.prepare(
        `
        CREATE TRIGGER IF NOT EXISTS articles_search_after_update
        AFTER UPDATE OF feed_id, title, author, summary, content, categories ON articles
        BEGIN
          DELETE FROM article_search WHERE article_id = OLD.id;
          INSERT INTO article_search(article_id, title, author, summary, content, feed_title, category)
          SELECT NEW.id, COALESCE(NEW.title, ''), COALESCE(NEW.author, ''),
                 COALESCE(NEW.summary, ''), COALESCE(NEW.content, ''),
                 COALESCE(f.title, ''), COALESCE(f.category, '')
          FROM feeds f WHERE f.id = NEW.feed_id;
        END
      `,
      ).run();
      db.prepare(
        `
        CREATE TRIGGER IF NOT EXISTS articles_search_after_delete
        AFTER DELETE ON articles
        BEGIN
          DELETE FROM article_search WHERE article_id = OLD.id;
        END
      `,
      ).run();
      db.prepare(
        `
        CREATE TRIGGER IF NOT EXISTS feeds_search_after_update
        AFTER UPDATE OF title, category ON feeds
        BEGIN
          DELETE FROM article_search
          WHERE article_id IN (SELECT id FROM articles WHERE feed_id = OLD.id);
          INSERT INTO article_search(article_id, title, author, summary, content, feed_title, category)
          SELECT a.id, COALESCE(a.title, ''), COALESCE(a.author, ''),
                 COALESCE(a.summary, ''), COALESCE(a.content, ''),
                 COALESCE(NEW.title, ''), COALESCE(NEW.category, '')
          FROM articles a WHERE a.feed_id = NEW.id;
        END
      `,
      ).run();

      // Legacy interaction writes receive explicit timestamps and rejection
      // compatibility. Article-state API writes manage state_version itself;
      // the trigger only writes derived fields and cannot recurse.
      db.prepare(
        `
        CREATE TRIGGER IF NOT EXISTS articles_state_after_update
        AFTER UPDATE OF read, saved, hidden, thumbs_down ON articles
        WHEN OLD.read IS NOT NEW.read
          OR OLD.saved IS NOT NEW.saved
          OR OLD.hidden IS NOT NEW.hidden
          OR OLD.thumbs_down IS NOT NEW.thumbs_down
        BEGIN
          UPDATE articles
          SET read_at = CASE
                WHEN NEW.read = 1 THEN COALESCE(NEW.read_at, strftime('%s', 'now') * 1000)
                ELSE NULL
              END,
              saved_at = CASE
                WHEN NEW.saved = 1 THEN COALESCE(NEW.saved_at, strftime('%s', 'now') * 1000)
                ELSE NULL
              END,
              hidden_at = CASE
                WHEN NEW.hidden = 1 THEN COALESCE(NEW.hidden_at, strftime('%s', 'now') * 1000)
                ELSE NULL
              END,
              rejected = NEW.thumbs_down,
              rejected_at = CASE
                WHEN NEW.thumbs_down = 1 THEN COALESCE(NEW.rejected_at, strftime('%s', 'now') * 1000)
                ELSE NULL
              END
          WHERE id = NEW.id;
        END
      `,
      ).run();
    },
  },
  {
    version: 2,
    name: 'ranking_data_quality_and_ai_status',
    apply: (db) => {
      ensureColumn(
        db,
        'article_ai_metadata',
        'analysis_status',
        "TEXT NOT NULL DEFAULT 'pending'",
      );
      ensureColumn(
        db,
        'article_ai_metadata',
        'analysis_error',
        "TEXT NOT NULL DEFAULT ''",
      );

      // Normalize category values already stored by rss-parser. In particular,
      // NYT-style category objects must never become "[object Object]" model
      // features.
      const articleRows = db
        .prepare('SELECT id, categories FROM articles')
        .all() as Array<{ id: string; categories: string | null }>;
      const updateCategories = db.prepare(
        'UPDATE articles SET categories = ? WHERE id = ?',
      );
      for (const row of articleRows) {
        const categories = parseJsonTextArray(row.categories);
        const serialized = categories.length
          ? JSON.stringify(categories)
          : '[]';
        if (serialized !== (row.categories || '')) {
          updateCategories.run(serialized, row.id);
        }
      }

      // Normalize legacy AI arrays and classify prior empty responses. Empty
      // responses are failures, not successful analyses, so their scores must
      // fall back to the heuristic score until a retry succeeds.
      const metadataRows = db
        .prepare(
          `SELECT article_id, summary, topics, entities, content_type,
                  ai_relevance_score, novelty_score, quality_score, signals
           FROM article_ai_metadata`,
        )
        .all() as Array<{
        article_id: string;
        summary: string | null;
        topics: string | null;
        entities: string | null;
        content_type: string | null;
        ai_relevance_score: number | null;
        novelty_score: number | null;
        quality_score: number | null;
        signals: string | null;
      }>;
      const updateMetadata = db.prepare(
        `UPDATE article_ai_metadata
         SET summary = ?, topics = ?, entities = ?, content_type = ?,
             signals = ?, analysis_status = ?, analysis_error = ?
         WHERE article_id = ?`,
      );
      for (const row of metadataRows) {
        const summary = coerceText(row.summary);
        const topics = normalizeTextArray(parseStoredValue(row.topics), 8);
        const entities = normalizeTextArray(parseStoredValue(row.entities), 8);
        const signals = normalizeTextArray(parseStoredValue(row.signals), 8);
        const contentType = coerceText(parseStoredValue(row.content_type));
        const meaningful =
          Boolean(summary) ||
          topics.length > 0 ||
          entities.length > 0 ||
          Boolean(contentType) ||
          signals.length > 0 ||
          Number(row.ai_relevance_score || 0) > 0 ||
          Number(row.novelty_score || 0) > 0 ||
          Number(row.quality_score || 0) > 0;
        updateMetadata.run(
          summary,
          JSON.stringify(topics),
          JSON.stringify(entities),
          contentType,
          JSON.stringify(signals),
          meaningful ? 'ready' : 'failed',
          meaningful ? '' : 'legacy_empty_analysis',
          row.article_id,
        );
      }

      db.prepare(
        `UPDATE articles
         SET combined_score = NULL
         WHERE COALESCE(combined_score, 0) = 0
           AND NOT EXISTS (
             SELECT 1 FROM article_ai_metadata am
             WHERE am.article_id = articles.id AND am.analysis_status = 'ready'
           )`,
      ).run();

      // Recreate indexes with the legacy zero-score fallback expression. An
      // existing index with the old expression is not changed by IF NOT EXISTS.
      db.prepare('DROP INDEX IF EXISTS idx_articles_visible_rank').run();
      db.prepare('DROP INDEX IF EXISTS idx_articles_feed_visible_rank').run();
    },
  },
  {
    version: 3,
    name: 'preference_cleanup_and_score_rebuild',
    apply: (db) => {
      db.prepare(
        `CREATE TABLE IF NOT EXISTS user_preference_memory_archive (
          original_id TEXT PRIMARY KEY,
          label TEXT NOT NULL,
          type TEXT NOT NULL,
          polarity TEXT NOT NULL,
          strength REAL NOT NULL,
          evidence_count INTEGER NOT NULL,
          last_reinforced INTEGER NOT NULL,
          explanation TEXT DEFAULT '',
          created_at INTEGER NOT NULL,
          archive_reason TEXT NOT NULL,
          archived_at INTEGER NOT NULL
        )`,
      ).run();

      const archiveReason =
        "type = 'phrase' OR label contains a malformed object/string value";
      db.prepare(
        `INSERT OR IGNORE INTO user_preference_memory_archive
         (original_id, label, type, polarity, strength, evidence_count,
          last_reinforced, explanation, created_at, archive_reason, archived_at)
         SELECT id, label, type, polarity, strength, evidence_count,
                last_reinforced, explanation, created_at, ?, ?
         FROM user_preference_memory
         WHERE type = 'phrase'
            OR lower(label) LIKE '%objectobject%'
            OR lower(label) LIKE '%[object%'
            OR lower(label) LIKE '%undefined%'`,
      ).run(archiveReason, Date.now());
      db.prepare(
        `DELETE FROM user_preference_memory
         WHERE type = 'phrase'
            OR lower(label) LIKE '%objectobject%'
            OR lower(label) LIKE '%[object%'
            OR lower(label) LIKE '%undefined%'`,
      ).run();

      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ranking_rebuild_pending', 'true', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value,
                                         updated_at = excluded.updated_at`,
      ).run(Date.now());
    },
  },
  {
    version: 4,
    name: 'jev_personalized_ranking_score',
    apply: (db) => {
      ensureColumn(db, 'articles', 'jev_score', 'REAL');
      ensureColumn(db, 'articles', 'jev_processed_at', 'INTEGER');
      ensureColumn(db, 'articles', 'jev_error', "TEXT NOT NULL DEFAULT ''");
    },
  },
  {
    version: 5,
    name: 'jev_backfill_lookup_indexes',
    apply: (db) => {
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_jobs_jev_article_id
         ON jobs (CASE WHEN json_valid(payload) = 1
                       THEN json_extract(payload, '$.articleId') END)
         WHERE type = 'jev_process'`,
      ).run();
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_articles_jev_backfill
         ON articles (fetched_at, id)
         WHERE jev_score IS NULL`,
      ).run();
    },
  },
  {
    version: 6,
    name: 'targeted_preference_ranking_refresh',
    apply: (db) => {
      ensureColumn(db, 'articles', 'ranking_refreshed_at', 'INTEGER');
      db.prepare(
        `CREATE TABLE IF NOT EXISTS ranking_refresh_queue (
          article_id TEXT PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
          requested_revision INTEGER NOT NULL,
          heuristic_revision INTEGER,
          not_before INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        )`,
      ).run();
      db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_ranking_refresh_due ON ranking_refresh_queue(not_before, created_at)',
      ).run();
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_articles_jev_recent_scored
         ON articles (fetched_at, id)
         WHERE jev_score IS NOT NULL`,
      ).run();
    },
  },
  {
    version: 7,
    name: 'background_job_lookup_indexes',
    apply: (db) => {
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_jobs_active_type_status
         ON jobs(type, status)
         WHERE status IN ('queued', 'processing')`,
      ).run();
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_jobs_active_article_lookup
         ON jobs(
           type,
           CASE WHEN json_valid(payload) = 1
                THEN json_extract(payload, '$.articleId') END,
           status,
           created_at
         )
         WHERE status IN ('queued', 'processing')`,
      ).run();
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_jobs_active_feed_lookup
         ON jobs(
           type,
           CASE WHEN json_valid(payload) = 1
                THEN json_extract(payload, '$.feedId') END,
           status,
           created_at
         )
         WHERE status IN ('queued', 'processing')`,
      ).run();
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_jobs_queue_claim
         ON jobs(status, scheduled_at, created_at)
         WHERE status = 'queued'`,
      ).run();
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_jobs_queued_next_due
         ON jobs(COALESCE(scheduled_at, created_at))
         WHERE status = 'queued'`,
      ).run();
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_jobs_processing_lease
         ON jobs(started_at)
         WHERE status = 'processing' AND started_at IS NOT NULL`,
      ).run();
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_jobs_feed_latest
         ON jobs(
           type,
           CASE WHEN json_valid(payload) = 1
                THEN json_extract(payload, '$.feedId') END,
           created_at DESC
         )`,
      ).run();
    },
  },
  {
    version: 8,
    name: 'recovery_and_digest_article_indexes',
    apply: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_articles_recovery_order
          ON articles (COALESCE(hidden_at, rejected_at, fetched_at) DESC, id DESC)
          WHERE hidden = 1 OR rejected = 1 OR thumbs_down = 1;
        CREATE INDEX IF NOT EXISTS idx_articles_feed_recovery_order
          ON articles (feed_id, COALESCE(hidden_at, rejected_at, fetched_at) DESC, id DESC)
          WHERE hidden = 1 OR rejected = 1 OR thumbs_down = 1;
        UPDATE articles SET published_at = NULL WHERE fetched_at > 0 AND published_at > fetched_at;
        CREATE INDEX IF NOT EXISTS idx_articles_effective_publication
          ON articles (COALESCE(published_at, fetched_at));
        CREATE INDEX IF NOT EXISTS idx_app_error_logs_created
          ON app_error_logs (created_at);
        CREATE INDEX IF NOT EXISTS idx_jobs_prunable_completed
          ON jobs (completed_at)
          WHERE type IN ('feed_fetch', 'ai_process') AND status IN ('completed', 'failed');
      `);
    },
  },
  {
    version: 9,
    name: 'conditional_article_url_uniqueness',
    apply: (db) => {
      db.prepare('DROP INDEX IF EXISTS idx_articles_feed_url').run();
      db.prepare(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_articles_feed_url_noguid ON articles(feed_id, url) WHERE guid IS NULL OR guid = ''",
      ).run();
      db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_articles_feed_url_lookup ON articles(feed_id, url)',
      ).run();
    },
  },
  {
    version: 10,
    name: 'fts_rowid_triggers_and_lookup_indexes',
    apply: (db) => {
      db.exec(`
        DROP TRIGGER IF EXISTS articles_search_after_insert;
        DROP TRIGGER IF EXISTS articles_search_after_update;
        DROP TRIGGER IF EXISTS articles_search_after_delete;
        DROP TRIGGER IF EXISTS feeds_search_after_update;

        DELETE FROM article_search;
        INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
        SELECT a.rowid, a.id, COALESCE(a.title, ''), COALESCE(a.author, ''),
               COALESCE(a.summary, ''), COALESCE(a.content, ''),
               COALESCE(f.title, ''),
               TRIM(COALESCE(f.category, '') || ' ' || COALESCE(a.categories, ''))
        FROM articles a JOIN feeds f ON f.id = a.feed_id;

        CREATE TRIGGER articles_search_after_insert
        AFTER INSERT ON articles
        BEGIN
          INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
          SELECT NEW.rowid, NEW.id, COALESCE(NEW.title, ''), COALESCE(NEW.author, ''),
                 COALESCE(NEW.summary, ''), COALESCE(NEW.content, ''),
                 COALESCE(f.title, ''),
                 TRIM(COALESCE(f.category, '') || ' ' || COALESCE(NEW.categories, ''))
          FROM feeds f WHERE f.id = NEW.feed_id;
        END;

        CREATE TRIGGER articles_search_after_update
        AFTER UPDATE OF feed_id, title, author, summary, content, categories ON articles
        WHEN OLD.feed_id IS NOT NEW.feed_id
          OR OLD.title IS NOT NEW.title
          OR OLD.author IS NOT NEW.author
          OR OLD.summary IS NOT NEW.summary
          OR OLD.content IS NOT NEW.content
          OR OLD.categories IS NOT NEW.categories
        BEGIN
          DELETE FROM article_search WHERE rowid = OLD.rowid;
          INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
          SELECT NEW.rowid, NEW.id, COALESCE(NEW.title, ''), COALESCE(NEW.author, ''),
                 COALESCE(NEW.summary, ''), COALESCE(NEW.content, ''),
                 COALESCE(f.title, ''),
                 TRIM(COALESCE(f.category, '') || ' ' || COALESCE(NEW.categories, ''))
          FROM feeds f WHERE f.id = NEW.feed_id;
        END;

        CREATE TRIGGER articles_search_after_delete
        AFTER DELETE ON articles
        BEGIN
          DELETE FROM article_search WHERE rowid = OLD.rowid;
        END;

        CREATE TRIGGER feeds_search_after_update
        AFTER UPDATE OF title, category ON feeds
        WHEN OLD.title IS NOT NEW.title OR OLD.category IS NOT NEW.category
        BEGIN
          DELETE FROM article_search
          WHERE rowid IN (SELECT rowid FROM articles WHERE feed_id = OLD.id);
          INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
          SELECT a.rowid, a.id, COALESCE(a.title, ''), COALESCE(a.author, ''),
                 COALESCE(a.summary, ''), COALESCE(a.content, ''),
                 COALESCE(NEW.title, ''),
                 TRIM(COALESCE(NEW.category, '') || ' ' || COALESCE(a.categories, ''))
          FROM articles a WHERE a.feed_id = NEW.id;
        END;

        CREATE INDEX IF NOT EXISTS idx_user_interactions_type_article
          ON user_interactions(interaction_type, article_id);
        CREATE INDEX IF NOT EXISTS idx_fetch_logs_feed_created
          ON feed_fetch_logs(feed_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_articles_saved_order
          ON articles(COALESCE(saved_at, updated_at, fetched_at) DESC, id DESC)
          WHERE saved = 1;
      `);
    },
  },
  {
    version: 11,
    name: 'strip_html_fts_index_and_triggers',
    apply: (db) => {
      const hasSearchMap = Boolean(
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'article_search_map'",
          )
          .get(),
      );
      if (hasSearchMap) {
        db.exec(`
          DELETE FROM article_search;
          DELETE FROM article_search_map;
          INSERT INTO article_search_map(article_id)
          SELECT a.id
          FROM articles a
          JOIN feeds f ON f.id = a.feed_id
          ORDER BY a.rowid;
          INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
          SELECT m.fts_rowid, a.id, strip_html(COALESCE(a.title, '')), COALESCE(a.author, ''),
                 strip_html(COALESCE(a.summary, '')), strip_html(COALESCE(a.content, '')),
                 COALESCE(f.title, ''),
                 TRIM(COALESCE(f.category, '') || ' ' || COALESCE(a.categories, ''))
          FROM articles a
          JOIN feeds f ON f.id = a.feed_id
          JOIN article_search_map m ON m.article_id = a.id;
        `);
        return;
      }
      db.exec(`
        DROP TRIGGER IF EXISTS articles_search_after_insert;
        DROP TRIGGER IF EXISTS articles_search_after_update;
        DROP TRIGGER IF EXISTS articles_search_after_delete;
        DROP TRIGGER IF EXISTS feeds_search_after_update;

        DELETE FROM article_search;
        INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
        SELECT a.rowid, a.id, strip_html(COALESCE(a.title, '')), COALESCE(a.author, ''),
               strip_html(COALESCE(a.summary, '')), strip_html(COALESCE(a.content, '')),
               COALESCE(f.title, ''),
               TRIM(COALESCE(f.category, '') || ' ' || COALESCE(a.categories, ''))
        FROM articles a JOIN feeds f ON f.id = a.feed_id;

        CREATE TRIGGER articles_search_after_insert
        AFTER INSERT ON articles
        BEGIN
          INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
          SELECT NEW.rowid, NEW.id, strip_html(COALESCE(NEW.title, '')), COALESCE(NEW.author, ''),
                 strip_html(COALESCE(NEW.summary, '')), strip_html(COALESCE(NEW.content, '')),
                 COALESCE(f.title, ''),
                 TRIM(COALESCE(f.category, '') || ' ' || COALESCE(NEW.categories, ''))
          FROM feeds f WHERE f.id = NEW.feed_id;
        END;

        CREATE TRIGGER articles_search_after_update
        AFTER UPDATE OF feed_id, title, author, summary, content, categories ON articles
        WHEN OLD.feed_id IS NOT NEW.feed_id
          OR OLD.title IS NOT NEW.title
          OR OLD.author IS NOT NEW.author
          OR OLD.summary IS NOT NEW.summary
          OR OLD.content IS NOT NEW.content
          OR OLD.categories IS NOT NEW.categories
        BEGIN
          DELETE FROM article_search WHERE rowid = OLD.rowid;
          INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
          SELECT NEW.rowid, NEW.id, strip_html(COALESCE(NEW.title, '')), COALESCE(NEW.author, ''),
                 strip_html(COALESCE(NEW.summary, '')), strip_html(COALESCE(NEW.content, '')),
                 COALESCE(f.title, ''),
                 TRIM(COALESCE(f.category, '') || ' ' || COALESCE(NEW.categories, ''))
          FROM feeds f WHERE f.id = NEW.feed_id;
        END;

        CREATE TRIGGER articles_search_after_delete
        AFTER DELETE ON articles
        BEGIN
          DELETE FROM article_search WHERE rowid = OLD.rowid;
        END;

        CREATE TRIGGER feeds_search_after_update
        AFTER UPDATE OF title, category ON feeds
        WHEN OLD.title IS NOT NEW.title OR OLD.category IS NOT NEW.category
        BEGIN
          DELETE FROM article_search
          WHERE rowid IN (SELECT rowid FROM articles WHERE feed_id = OLD.id);
          INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
          SELECT a.rowid, a.id, strip_html(COALESCE(a.title, '')), COALESCE(a.author, ''),
                 strip_html(COALESCE(a.summary, '')), strip_html(COALESCE(a.content, '')),
                 COALESCE(NEW.title, ''),
                 TRIM(COALESCE(NEW.category, '') || ' ' || COALESCE(a.categories, ''))
          FROM articles a WHERE a.feed_id = NEW.id;
        END;
      `);
    },
  },
  {
    version: 12,
    name: 'saved_searches_sort_mode',
    apply: (db) => {
      ensureColumn(
        db,
        'saved_searches',
        'sort',
        "TEXT NOT NULL DEFAULT 'relevance'",
      );

      const rows = db
        .prepare('SELECT id, query, sort FROM saved_searches')
        .all() as Array<{ id: string; query: string; sort: string | null }>;
      const updateSort = db.prepare(
        'UPDATE saved_searches SET sort = ? WHERE id = ?',
      );
      for (const row of rows) {
        const candidateSort: SearchSort | undefined =
          row.sort === 'recent' ||
          row.sort === 'oldest' ||
          row.sort === 'relevance'
            ? row.sort
            : undefined;
        let normalizedSort: SearchSort = 'recent';
        if (row.query.trim()) {
          try {
            normalizedSort = resolveSearchSort(
              parseSearchQuery(row.query),
              candidateSort,
            );
          } catch {
            normalizedSort = 'recent';
          }
        }
        if (row.sort !== normalizedSort) {
          updateSort.run(normalizedSort, row.id);
        }
      }
    },
  },
  {
    version: 13,
    name: 'feed_full_text_crawl_and_css_rules',
    apply: (db) => {
      ensureColumn(
        db,
        'feeds',
        'fetch_full_text',
        'INTEGER NOT NULL DEFAULT 0',
      );
      ensureColumn(db, 'feeds', 'css_selector', "TEXT DEFAULT ''");
      db.exec(`
        DROP INDEX IF EXISTS idx_jobs_prunable_completed;
        CREATE INDEX IF NOT EXISTS idx_jobs_prunable_completed
          ON jobs (completed_at)
          WHERE type IN ('feed_fetch', 'article_crawl', 'ai_process') AND status IN ('completed', 'failed');
      `);
    },
  },
  {
    version: 14,
    name: 'article_job_lookup_index',
    apply: (db) => {
      db.prepare(
        `CREATE INDEX IF NOT EXISTS idx_jobs_article_lookup
         ON jobs(
           type,
           CASE WHEN json_valid(payload) = 1
                THEN json_extract(payload, '$.articleId') END,
           status
         )`,
      ).run();
    },
  },
  {
    version: 15,
    name: 'articles_comments_url',
    apply: (db) => {
      ensureColumn(db, 'articles', 'comments_url', "TEXT DEFAULT ''");
      db.exec(`
        UPDATE articles
        SET comments_url = url
        WHERE (comments_url IS NULL OR comments_url = '')
          AND url LIKE '%reddit.com/%/comments/%'
      `);
    },
  },
  {
    version: 16,
    name: 'recovery_visibility_and_uncleared_indexes',
    apply: (db) => {
      const safeMeta =
        "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END";
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_user_interactions_visibility_active
          ON user_interactions (article_id, timestamp DESC)
          WHERE interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
            AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0;
        CREATE INDEX IF NOT EXISTS idx_user_interactions_visibility_manual
          ON user_interactions (article_id, timestamp DESC)
          WHERE interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
            AND (
              interaction_type != 'hide'
              OR COALESCE(json_extract(${safeMeta}, '$.auto'), 0) = 0
            )
            AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0;
        CREATE INDEX IF NOT EXISTS idx_articles_recovery_uncleared_order
          ON articles (COALESCE(hidden_at, rejected_at, fetched_at) DESC, id DESC)
          WHERE cleared_at IS NULL AND (hidden = 1 OR rejected = 1 OR thumbs_down = 1);
        CREATE INDEX IF NOT EXISTS idx_articles_feed_recovery_uncleared_order
          ON articles (feed_id, COALESCE(hidden_at, rejected_at, fetched_at) DESC, id DESC)
          WHERE cleared_at IS NULL AND (hidden = 1 OR rejected = 1 OR thumbs_down = 1);
      `);
    },
  },
  {
    version: 17,
    name: 'article_body_origin_provenance',
    apply: (db) => {
      ensureColumn(db, 'articles', 'body_origin', "TEXT NOT NULL DEFAULT ''");

      if (hasColumn(db, 'articles', 'content_source')) {
        db.exec(`
          UPDATE articles
          SET body_origin = CASE
            WHEN EXISTS (
              SELECT 1 FROM jobs j
              WHERE j.type = 'article_crawl'
                AND j.status = 'completed'
                AND json_valid(j.payload) = 1
                AND json_extract(j.payload, '$.articleId') = articles.id
                AND json_valid(j.result) = 1
                AND json_extract(j.result, '$.upgraded') = 1
            )
            THEN 'crawled'
            WHEN content_source IN ('extracted', 'crawled') THEN 'crawled'
            WHEN content_source = 'empty' THEN 'empty'
            WHEN content_source IN ('feed', 'feed_full') THEN
              CASE
                WHEN COALESCE(TRIM(strip_html(COALESCE(content, ''))), '') = ''
                 AND COALESCE(TRIM(strip_html(COALESCE(summary, ''))), '') = ''
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<img%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<picture%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<video%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<audio%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<svg%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<iframe%'
                THEN 'empty'
                ELSE 'full'
              END
            WHEN content_source IN ('summary', 'feed_summary', 'feed_excerpt') THEN
              CASE
                WHEN COALESCE(TRIM(strip_html(COALESCE(content, ''))), '') = ''
                 AND COALESCE(TRIM(strip_html(COALESCE(summary, ''))), '') = ''
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<img%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<picture%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<video%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<audio%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<svg%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<iframe%'
                THEN 'empty'
                ELSE 'summary'
              END
            ELSE body_origin
          END
          WHERE COALESCE(body_origin, '') NOT IN ('empty', 'summary', 'full', 'crawled')
            AND COALESCE(content_source, '') IN (
              'extracted', 'crawled', 'feed', 'feed_full',
              'summary', 'feed_summary', 'feed_excerpt', 'empty'
            );
        `);
      }

      if (hasColumn(db, 'articles', 'content_extracted')) {
        db.exec(`
          UPDATE articles
          SET body_origin = 'crawled'
          WHERE COALESCE(body_origin, '') NOT IN ('empty', 'summary', 'full', 'crawled')
            AND COALESCE(content_extracted, 0) = 1;
        `);
      }

      db.exec(`
        UPDATE articles
        SET body_origin = CASE
          WHEN body_origin = 'extracted' THEN 'crawled'
          WHEN EXISTS (
            SELECT 1 FROM jobs j
            WHERE j.type = 'article_crawl'
              AND j.status = 'completed'
              AND json_valid(j.payload) = 1
              AND json_extract(j.payload, '$.articleId') = articles.id
              AND json_valid(j.result) = 1
              AND json_extract(j.result, '$.upgraded') = 1
          )
          THEN 'crawled'
          WHEN COALESCE(TRIM(strip_html(COALESCE(content, ''))), '') = ''
           AND COALESCE(TRIM(strip_html(COALESCE(summary, ''))), '') = ''
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<img%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<picture%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<video%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<audio%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<svg%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<iframe%'
          THEN 'empty'
          WHEN body_origin IN ('feed', 'feed_full') THEN 'full'
          WHEN body_origin IN ('feed_summary', 'feed_excerpt') THEN 'summary'
          WHEN EXISTS (
            SELECT 1 FROM jobs j
            WHERE j.type = 'article_crawl'
              AND j.status = 'completed'
              AND json_valid(j.payload) = 1
              AND json_extract(j.payload, '$.articleId') = articles.id
              AND json_valid(j.result) = 1
              AND json_extract(j.result, '$.upgraded') = 0
          )
           AND length(TRIM(strip_html(COALESCE(content, '')))) <= 1200
           AND (
             length(TRIM(strip_html(COALESCE(content, '')))) <
               length(TRIM(strip_html(COALESCE(summary, '')))) + 50
             OR (
               LOWER(COALESCE(content, '')) NOT LIKE '%<p%</p>%<p%'
               AND LOWER(COALESCE(content, '')) NOT LIKE '%<h1%'
               AND LOWER(COALESCE(content, '')) NOT LIKE '%<h2%'
               AND LOWER(COALESCE(content, '')) NOT LIKE '%<h3%'
               AND LOWER(COALESCE(content, '')) NOT LIKE '%<h4%'
               AND LOWER(COALESCE(content, '')) NOT LIKE '%<h5%'
               AND LOWER(COALESCE(content, '')) NOT LIKE '%<h6%'
               AND LOWER(COALESCE(content, '')) NOT LIKE '%<ul%'
               AND LOWER(COALESCE(content, '')) NOT LIKE '%<ol%'
               AND LOWER(COALESCE(content, '')) NOT LIKE '%<pre%'
               AND LOWER(COALESCE(content, '')) NOT LIKE '%<blockquote%'
               AND LOWER(COALESCE(content, '')) NOT LIKE '%<table%'
               AND LOWER(COALESCE(content, '')) NOT LIKE '%<figure%'
             )
           )
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<img%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<picture%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<video%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<audio%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<svg%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<iframe%'
          THEN 'summary'
          WHEN (
            length(TRIM(strip_html(COALESCE(content, '')))) <=
              length(TRIM(strip_html(COALESCE(summary, ''))))
            OR (
              length(TRIM(strip_html(COALESCE(summary, '')))) >= 480
              AND length(rtrim(rtrim(TRIM(strip_html(COALESCE(summary, ''))), '.'), '…')) >= 470
              AND length(TRIM(strip_html(COALESCE(content, '')))) <= 1200
              AND substr(
                TRIM(strip_html(COALESCE(content, ''))),
                1,
                length(rtrim(rtrim(TRIM(strip_html(COALESCE(summary, ''))), '.'), '…'))
              ) = rtrim(rtrim(TRIM(strip_html(COALESCE(summary, ''))), '.'), '…')
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<p%</p>%<p%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<h1%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<h2%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<h3%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<h4%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<h5%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<h6%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<ul%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<ol%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<pre%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<blockquote%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<table%'
              AND LOWER(COALESCE(content, '')) NOT LIKE '%<figure%'
            )
          )
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<img%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<picture%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<video%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<audio%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<svg%'
           AND LOWER(COALESCE(content, '')) NOT LIKE '%<iframe%'
          THEN 'summary'
          ELSE 'full'
        END
        WHERE COALESCE(body_origin, '') NOT IN ('empty', 'summary', 'full', 'crawled');

        DROP INDEX IF EXISTS idx_articles_recovery_uncleared_order;
        CREATE INDEX IF NOT EXISTS idx_articles_recovery_uncleared_order
          ON articles (COALESCE(hidden_at, rejected_at, fetched_at) DESC, id DESC)
          WHERE cleared_at IS NULL AND (hidden = 1 OR rejected = 1 OR thumbs_down = 1);
      `);
    },
  },
  {
    version: 18,
    name: 'unwrap_escaped_html_and_decouple_fts_keys',
    apply: (db) => {
      const escapedAngleEntityRe = /&(?:amp;)*(?:lt|gt|#0*6[02]|#x0*3[ce]);/i;
      const now = Date.now();
      const revisionRow = db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'ranking_feedback_revision'",
        )
        .get() as { value: string | null } | undefined;
      const parsedRevision = Number(revisionRow?.value || 0);
      const revision =
        Number.isSafeInteger(parsedRevision) && parsedRevision >= 0
          ? parsedRevision
          : 0;

      // 1. Drop legacy rowid-coupled FTS5 triggers before repairing articles or rebuilding FTS.
      db.exec(`
        DROP TRIGGER IF EXISTS articles_search_after_insert;
        DROP TRIGGER IF EXISTS articles_search_after_update;
        DROP TRIGGER IF EXISTS articles_search_after_delete;
        DROP TRIGGER IF EXISTS feeds_search_after_update;
      `);

      // 2. Repair legacy entity-wrapped HTML bodies/summaries ahead of the single final FTS rebuild.
      const candidateRows = db
        .prepare(
          `
            SELECT a.id,
                   a.url,
                   a.title,
                   a.author,
                   a.categories,
                   a.summary,
                   a.content,
                   a.cleared_at,
                   a.hidden,
                   a.rejected,
                   a.thumbs_down,
                   f.enabled AS feed_enabled
            FROM articles a
            JOIN feeds f ON f.id = a.feed_id
            WHERE INSTR(COALESCE(a.summary, ''), '&') > 0
               OR INSTR(COALESCE(a.content, ''), '&') > 0
          `,
        )
        .all() as Array<{
        id: string;
        url: string | null;
        title: string | null;
        author: string | null;
        categories: string | null;
        summary: string | null;
        content: string | null;
        cleared_at: number | null;
        hidden: number | null;
        rejected: number | null;
        thumbs_down: number | null;
        feed_enabled: number | null;
      }>;

      const updateLegacyHtml = db.prepare(
        'UPDATE articles SET summary = ?, content = ? WHERE id = ?',
      );
      const affectedRows: typeof candidateRows = [];
      const unwrappedIds: string[] = [];

      for (const row of candidateRows) {
        const hadEscapedAngle =
          escapedAngleEntityRe.test(row.summary || '') ||
          escapedAngleEntityRe.test(row.content || '');
        if (!hadEscapedAngle) continue;

        const unwrappedSummary = unwrapLegacyEscapedHtml(
          row.summary,
          row.url,
          true,
        );
        const unwrappedContent = unwrapLegacyEscapedHtml(
          row.content,
          row.url,
          false,
        );
        if (unwrappedSummary !== null || unwrappedContent !== null) {
          const nextSummary = unwrappedSummary ?? (row.summary || '');
          const nextContent = unwrappedContent ?? (row.content || '');
          updateLegacyHtml.run(nextSummary, nextContent, row.id);
          unwrappedIds.push(row.id);
          affectedRows.push({
            ...row,
            summary: nextSummary,
            content: nextContent,
          });
        }
      }

      if (unwrappedIds.length > 0 && hasColumn(db, 'articles', 'body_origin')) {
        const refreshUnwrappedBodyOrigin = db.prepare(`
          UPDATE articles
          SET body_origin = CASE
            WHEN EXISTS (
              SELECT 1 FROM jobs j
              WHERE j.type = 'article_crawl'
                AND j.status = 'completed'
                AND json_valid(j.payload) = 1
                AND json_extract(j.payload, '$.articleId') = articles.id
                AND json_valid(j.result) = 1
                AND json_extract(j.result, '$.upgraded') = 1
            )
            THEN 'crawled'
            WHEN COALESCE(TRIM(strip_html(COALESCE(content, ''))), '') = ''
             AND COALESCE(TRIM(strip_html(COALESCE(summary, ''))), '') = ''
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<img%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<picture%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<video%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<audio%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<svg%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<iframe%'
            THEN 'empty'
            WHEN EXISTS (
              SELECT 1 FROM jobs j
              WHERE j.type = 'article_crawl'
                AND j.status = 'completed'
                AND json_valid(j.payload) = 1
                AND json_extract(j.payload, '$.articleId') = articles.id
                AND json_valid(j.result) = 1
                AND json_extract(j.result, '$.upgraded') = 0
            )
             AND length(TRIM(strip_html(COALESCE(content, '')))) <= 1200
             AND (
               length(TRIM(strip_html(COALESCE(content, '')))) <
                 length(TRIM(strip_html(COALESCE(summary, '')))) + 50
               OR (
                 LOWER(COALESCE(content, '')) NOT LIKE '%<p%</p>%<p%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<h1%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<h2%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<h3%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<h4%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<h5%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<h6%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<ul%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<ol%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<pre%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<blockquote%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<table%'
                 AND LOWER(COALESCE(content, '')) NOT LIKE '%<figure%'
               )
             )
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<img%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<picture%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<video%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<audio%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<svg%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<iframe%'
            THEN 'summary'
            WHEN (
              length(TRIM(strip_html(COALESCE(content, '')))) <=
                length(TRIM(strip_html(COALESCE(summary, ''))))
              OR (
                length(TRIM(strip_html(COALESCE(summary, '')))) >= 480
                AND length(rtrim(rtrim(TRIM(strip_html(COALESCE(summary, ''))), '.'), '…')) >= 470
                AND length(TRIM(strip_html(COALESCE(content, '')))) <= 1200
                AND substr(
                  TRIM(strip_html(COALESCE(content, ''))),
                  1,
                  length(rtrim(rtrim(TRIM(strip_html(COALESCE(summary, ''))), '.'), '…'))
                ) = rtrim(rtrim(TRIM(strip_html(COALESCE(summary, ''))), '.'), '…')
                AND LOWER(COALESCE(content, '')) NOT LIKE '%<p%</p>%<p%'
                AND LOWER(COALESCE(content, '')) NOT LIKE '%<h1%'
                AND LOWER(COALESCE(content, '')) NOT LIKE '%<h2%'
                AND LOWER(COALESCE(content, '')) NOT LIKE '%<h3%'
                AND LOWER(COALESCE(content, '')) NOT LIKE '%<h4%'
                AND LOWER(COALESCE(content, '')) NOT LIKE '%<h5%'
                AND LOWER(COALESCE(content, '')) NOT LIKE '%<h6%'
                AND LOWER(COALESCE(content, '')) NOT LIKE '%<ul%'
                AND LOWER(COALESCE(content, '')) NOT LIKE '%<ol%'
                AND LOWER(COALESCE(content, '')) NOT LIKE '%<pre%'
                AND LOWER(COALESCE(content, '')) NOT LIKE '%<blockquote%'
                AND LOWER(COALESCE(content, '')) NOT LIKE '%<table%'
                AND LOWER(COALESCE(content, '')) NOT LIKE '%<figure%'
              )
            )
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<img%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<picture%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<video%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<audio%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<svg%'
             AND LOWER(COALESCE(content, '')) NOT LIKE '%<iframe%'
            THEN 'summary'
            ELSE 'full'
          END
          WHERE id = ?
            AND COALESCE(body_origin, '') != 'crawled'
        `);
        for (const unwrappedId of unwrappedIds) {
          refreshUnwrappedBodyOrigin.run(unwrappedId);
        }
      }

      const queueRankingRefresh = db.prepare(
        `
          INSERT INTO ranking_refresh_queue
            (article_id, requested_revision, heuristic_revision, not_before, created_at)
          VALUES (?, ?, NULL, ?, ?)
          ON CONFLICT(article_id) DO UPDATE SET
            requested_revision = MAX(ranking_refresh_queue.requested_revision, excluded.requested_revision),
            heuristic_revision = NULL,
            not_before = MIN(ranking_refresh_queue.not_before, excluded.not_before)
        `,
      );
      const readAiMetadataForRow = db.prepare(
        `
          SELECT id,
                 created_at,
                 summary,
                 topics,
                 entities,
                 content_type,
                 signals,
                 ai_relevance_score,
                 novelty_score,
                 quality_score,
                 analysis_status,
                 processed_at
          FROM article_ai_metadata
          WHERE article_id = ?
        `,
      );
      const preserveReadyAiMetadata = db.prepare(
        `
          UPDATE article_ai_metadata
          SET analysis_status = 'ready',
              analysis_error = '',
              processed_at = COALESCE(processed_at, created_at, ?)
          WHERE article_id = ?
        `,
      );
      const markAiMetadataPending = db.prepare(
        `
          UPDATE article_ai_metadata
          SET analysis_status = 'pending',
              analysis_error = '',
              processed_at = NULL
          WHERE article_id = ?
        `,
      );

      for (const row of affectedRows) {
        const meta = readAiMetadataForRow.get(row.id) as
          | {
              id: string;
              created_at: number;
              summary: string | null;
              topics: string | null;
              entities: string | null;
              content_type: string | null;
              signals: string | null;
              ai_relevance_score: number | null;
              novelty_score: number | null;
              quality_score: number | null;
              analysis_status: string | null;
              processed_at: number | null;
            }
          | undefined;

        if (meta && hasExistingAiMetadataOutput(meta)) {
          if (meta.analysis_status !== 'ready' || meta.processed_at == null) {
            preserveReadyAiMetadata.run(now, row.id);
          }
          refreshTrackedPromptSnapshotForEquivalentChurn(
            db,
            row.id,
            {
              metadataId: meta.id,
              createdAt: meta.created_at,
              promptInput: {
                title: row.title,
                author: row.author,
                categories: row.categories,
                summary: row.summary,
                content: row.content,
              },
              rankingInput: {
                title: row.title,
                author: row.author,
                categories: row.categories,
                summary: row.summary,
                aiSummary: meta.summary,
                content: row.content,
              },
            },
            now,
          );
          continue;
        }

        markAiMetadataPending.run(row.id);

        if (
          row.feed_enabled &&
          row.cleared_at == null &&
          !row.hidden &&
          !row.rejected &&
          !row.thumbs_down
        ) {
          queueRankingRefresh.run(row.id, revision, now, now);
        }
      }

      // 3. Settle article_search_map + triggers and run one single final FTS rebuild.
      db.exec(`
        CREATE TABLE IF NOT EXISTS article_search_map (
          fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          article_id TEXT NOT NULL UNIQUE
        );

        DROP TABLE IF EXISTS article_search;
        CREATE VIRTUAL TABLE article_search USING fts5(
          article_id UNINDEXED,
          title,
          author,
          summary,
          content,
          feed_title,
          category,
          tokenize='unicode61 remove_diacritics 2'
        );
        DELETE FROM article_search_map;

        INSERT INTO article_search_map(article_id)
        SELECT a.id
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        ORDER BY a.rowid;

        INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
        SELECT m.fts_rowid, a.id, strip_html(COALESCE(a.title, '')), COALESCE(a.author, ''),
               strip_html(COALESCE(a.summary, '')), strip_html(COALESCE(a.content, '')),
               COALESCE(f.title, ''),
               TRIM(COALESCE(f.category, '') || ' ' || COALESCE(a.categories, ''))
        FROM articles a
        JOIN feeds f ON f.id = a.feed_id
        JOIN article_search_map m ON m.article_id = a.id;

        CREATE TRIGGER articles_search_after_insert
        AFTER INSERT ON articles
        BEGIN
          DELETE FROM article_search
          WHERE rowid IN (SELECT fts_rowid FROM article_search_map WHERE article_id = NEW.id);
          DELETE FROM article_search_map WHERE article_id = NEW.id;
          INSERT INTO article_search_map(article_id)
          SELECT NEW.id FROM feeds f WHERE f.id = NEW.feed_id;
          INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
          SELECT m.fts_rowid, NEW.id, strip_html(COALESCE(NEW.title, '')), COALESCE(NEW.author, ''),
                 strip_html(COALESCE(NEW.summary, '')), strip_html(COALESCE(NEW.content, '')),
                 COALESCE(f.title, ''),
                 TRIM(COALESCE(f.category, '') || ' ' || COALESCE(NEW.categories, ''))
          FROM feeds f
          JOIN article_search_map m ON m.article_id = NEW.id
          WHERE f.id = NEW.feed_id;
        END;

        CREATE TRIGGER articles_search_after_update
        AFTER UPDATE OF id, feed_id, title, author, summary, content, categories ON articles
        WHEN OLD.id IS NOT NEW.id
          OR OLD.feed_id IS NOT NEW.feed_id
          OR OLD.title IS NOT NEW.title
          OR OLD.author IS NOT NEW.author
          OR OLD.summary IS NOT NEW.summary
          OR OLD.content IS NOT NEW.content
          OR OLD.categories IS NOT NEW.categories
        BEGIN
          DELETE FROM article_search
          WHERE rowid IN (SELECT fts_rowid FROM article_search_map WHERE article_id IN (OLD.id, NEW.id));
          DELETE FROM article_search_map WHERE article_id IN (OLD.id, NEW.id);
          INSERT INTO article_search_map(article_id)
          SELECT NEW.id FROM feeds f WHERE f.id = NEW.feed_id;
          INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
          SELECT m.fts_rowid, NEW.id, strip_html(COALESCE(NEW.title, '')), COALESCE(NEW.author, ''),
                 strip_html(COALESCE(NEW.summary, '')), strip_html(COALESCE(NEW.content, '')),
                 COALESCE(f.title, ''),
                 TRIM(COALESCE(f.category, '') || ' ' || COALESCE(NEW.categories, ''))
          FROM feeds f
          JOIN article_search_map m ON m.article_id = NEW.id
          WHERE f.id = NEW.feed_id;
        END;

        CREATE TRIGGER articles_search_after_delete
        AFTER DELETE ON articles
        BEGIN
          DELETE FROM article_search
          WHERE rowid IN (SELECT fts_rowid FROM article_search_map WHERE article_id = OLD.id);
          DELETE FROM article_search_map WHERE article_id = OLD.id;
        END;

        CREATE TRIGGER feeds_search_after_update
        AFTER UPDATE OF title, category ON feeds
        WHEN OLD.title IS NOT NEW.title OR OLD.category IS NOT NEW.category
        BEGIN
          DELETE FROM article_search
          WHERE rowid IN (
            SELECT m.fts_rowid
            FROM article_search_map m
            JOIN articles a ON a.id = m.article_id
            WHERE a.feed_id = OLD.id
          );
          DELETE FROM article_search_map
          WHERE article_id IN (SELECT id FROM articles WHERE feed_id = OLD.id);
          INSERT INTO article_search_map(article_id)
          SELECT a.id FROM articles a WHERE a.feed_id = NEW.id;
          INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
          SELECT m.fts_rowid, a.id, strip_html(COALESCE(a.title, '')), COALESCE(a.author, ''),
                 strip_html(COALESCE(a.summary, '')), strip_html(COALESCE(a.content, '')),
                 COALESCE(NEW.title, ''),
                 TRIM(COALESCE(NEW.category, '') || ' ' || COALESCE(a.categories, ''))
          FROM articles a
          JOIN article_search_map m ON m.article_id = a.id
          WHERE a.feed_id = NEW.id;
        END;
      `);
    },
  },
  {
    version: 19,
    name: 'articles_read_order_index',
    apply: (db) => {
      db.exec(`
        DROP INDEX IF EXISTS idx_articles_read_order;
        CREATE INDEX IF NOT EXISTS idx_articles_read_order
          ON articles(read, COALESCE(read_at, updated_at, fetched_at) DESC, id DESC)
          WHERE read = 1;
        DROP INDEX IF EXISTS idx_articles_search_counts;
        CREATE INDEX IF NOT EXISTS idx_articles_search_counts
          ON articles(read, hidden, rejected, thumbs_down, saved, feed_id, COALESCE(published_at, fetched_at), categories, id)
          WHERE read = 0;
      `);
    },
  },
  {
    version: 20,
    name: 'separate_bounded_strength_and_raw_mass',
    apply: (db) => {
      ensureColumn(db, 'user_preference_memory', 'raw_mass', 'REAL');
      db.prepare(
        `UPDATE user_preference_memory
         SET raw_mass = MAX(0, COALESCE(raw_mass, 0), COALESCE(strength, 0)),
             strength = MAX(0, MIN(1, COALESCE(strength, 0)))`,
      ).run();

      const hasArchive = Boolean(
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_preference_memory_archive'",
          )
          .get(),
      );
      if (hasArchive) {
        ensureColumn(db, 'user_preference_memory_archive', 'raw_mass', 'REAL');
        db.prepare(
          `UPDATE user_preference_memory_archive
           SET raw_mass = MAX(0, COALESCE(raw_mass, 0), COALESCE(strength, 0)),
               strength = MAX(0, MIN(1, COALESCE(strength, 0)))`,
        ).run();
      }

      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ranking_rebuild_pending', 'true', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value,
                                         updated_at = excluded.updated_at`,
      ).run(Date.now());
    },
  },
  {
    version: 21,
    name: 'articles_boosted_state',
    apply: (db) => {
      ensureColumn(db, 'articles', 'boosted', 'INTEGER NOT NULL DEFAULT 0');
      db.prepare(
        `UPDATE articles
         SET boosted = 1
         WHERE COALESCE(thumbs_up, 0) = 1
           AND COALESCE(thumbs_down, 0) = 0
           AND COALESCE(rejected, 0) = 0
           AND EXISTS (
             SELECT 1 FROM user_interactions ui
             WHERE ui.article_id = articles.id
               AND ui.interaction_type = 'boost'
               AND json_extract(
                 CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END,
                 '$.undone_at'
               ) IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM user_interactions later
                 WHERE later.article_id = articles.id
                   AND later.interaction_type IN ('unthumbs_up', 'thumbs_down', 'reject')
                   AND json_extract(
                     CASE WHEN json_valid(later.metadata) THEN later.metadata ELSE '{}' END,
                     '$.undone_at'
                   ) IS NULL
                   AND (
                     later.timestamp > ui.timestamp
                     OR (later.timestamp = ui.timestamp AND later.rowid > ui.rowid)
                   )
               )
           )`,
      ).run();
    },
  },
  {
    version: 22,
    name: 'visible_chronological_article_indexes',
    apply: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_articles_visible_order
          ON articles (COALESCE(published_at, fetched_at) DESC, id DESC)
          WHERE hidden = 0;
        CREATE INDEX IF NOT EXISTS idx_articles_feed_visible_order
          ON articles (feed_id, COALESCE(published_at, fetched_at) DESC, id DESC)
          WHERE hidden = 0;
        CREATE INDEX IF NOT EXISTS idx_articles_read_order
          ON articles (read, COALESCE(read_at, updated_at, fetched_at) DESC, id DESC)
          WHERE read = 1;
      `);
    },
  },
  {
    version: 23,
    name: 'ai_cache_lookup_and_status_indexes',
    apply: (db) => {
      ensureColumn(
        db,
        'articles',
        'normalized_title',
        "TEXT NOT NULL DEFAULT ''",
      );
      ensureColumn(
        db,
        'article_ai_metadata',
        'provider_id',
        "TEXT NOT NULL DEFAULT ''",
      );
      ensureColumn(
        db,
        'article_ai_metadata',
        'model_id',
        "TEXT NOT NULL DEFAULT ''",
      );
      ensureColumn(
        db,
        'article_ai_metadata',
        'custom_base_url',
        "TEXT NOT NULL DEFAULT ''",
      );

      db.exec(`
        UPDATE articles
        SET normalized_title = LOWER(SUBSTR(strip_html(COALESCE(title, '')), 1, 239))
        WHERE normalized_title IS NOT LOWER(SUBSTR(strip_html(COALESCE(title, '')), 1, 239));

        DROP TRIGGER IF EXISTS articles_normalized_title_after_insert;
        CREATE TRIGGER articles_normalized_title_after_insert
        AFTER INSERT ON articles
        WHEN NEW.normalized_title IS NOT LOWER(SUBSTR(strip_html(COALESCE(NEW.title, '')), 1, 239))
        BEGIN
          UPDATE articles
          SET normalized_title = LOWER(SUBSTR(strip_html(COALESCE(NEW.title, '')), 1, 239))
          WHERE rowid = NEW.rowid;
        END;

        DROP TRIGGER IF EXISTS articles_normalized_title_after_update;
        CREATE TRIGGER articles_normalized_title_after_update
        AFTER UPDATE OF title ON articles
        WHEN OLD.title IS NOT NEW.title
          AND NEW.normalized_title IS NOT LOWER(SUBSTR(strip_html(COALESCE(NEW.title, '')), 1, 239))
        BEGIN
          UPDATE articles
          SET normalized_title = LOWER(SUBSTR(strip_html(COALESCE(NEW.title, '')), 1, 239))
          WHERE rowid = NEW.rowid;
        END;

        DROP INDEX IF EXISTS idx_articles_normalized_title;
        CREATE INDEX IF NOT EXISTS idx_articles_url
          ON articles(url);
        CREATE INDEX IF NOT EXISTS idx_articles_normalized_title
          ON articles(normalized_title);
        CREATE INDEX IF NOT EXISTS idx_article_ai_metadata_status_recency
          ON article_ai_metadata(analysis_status, COALESCE(processed_at, created_at) DESC);
      `);
    },
  },
  {
    version: 24,
    name: 'state_watermark_indexes',
    apply: (db) => {
      const savedTs =
        '(CASE WHEN saved_at IS NOT NULL THEN saved_at ELSE 0 END)';
      const savedFallbackTs =
        '(CASE WHEN saved = 1 THEN CASE WHEN updated_at IS NOT NULL THEN updated_at WHEN created_at IS NOT NULL THEN created_at WHEN fetched_at IS NOT NULL THEN fetched_at ELSE 0 END ELSE 0 END)';
      const rejectedTs =
        '(CASE WHEN rejected_at IS NOT NULL THEN rejected_at ELSE 0 END)';
      const unclearedReadTs =
        '(CASE WHEN cleared_at IS NULL AND read_at IS NOT NULL THEN read_at ELSE 0 END)';
      const maxSavedPair = `(CASE WHEN ${savedTs} >= ${savedFallbackTs} THEN ${savedTs} ELSE ${savedFallbackTs} END)`;
      const maxReadRejectPair = `(CASE WHEN ${rejectedTs} >= ${unclearedReadTs} THEN ${rejectedTs} ELSE ${unclearedReadTs} END)`;
      const articleStateWatermarkExpr = `CASE WHEN ${maxSavedPair} >= ${maxReadRejectPair} THEN ${maxSavedPair} ELSE ${maxReadRejectPair} END`;
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_article_state_history_watermark
          ON article_state_history (
            CASE WHEN (CASE WHEN undone_at IS NOT NULL THEN undone_at ELSE 0 END) > (CASE WHEN created_at IS NOT NULL THEN created_at ELSE 0 END)
                 THEN (CASE WHEN undone_at IS NOT NULL THEN undone_at ELSE 0 END)
                 ELSE (CASE WHEN created_at IS NOT NULL THEN created_at ELSE 0 END)
            END DESC
          );
        CREATE INDEX IF NOT EXISTS idx_user_interactions_manual_watermark
          ON user_interactions (timestamp DESC)
          WHERE CASE WHEN json_valid(metadata) = 1 AND (metadata ->> '$.auto') IS NOT NULL THEN (metadata ->> '$.auto') ELSE 0 END = 0;
        CREATE INDEX IF NOT EXISTS idx_articles_state_watermark
          ON articles (${articleStateWatermarkExpr} DESC)
          WHERE saved = 1 OR saved_at IS NOT NULL OR rejected_at IS NOT NULL OR (cleared_at IS NULL AND read_at IS NOT NULL);
      `);
    },
  },
  {
    version: 156,
    name: 'webhooks_presets_and_durable_deliveries',
    apply: (db) => {
      ensureColumn(db, 'webhooks', 'preset', "TEXT NOT NULL DEFAULT 'json'");
      ensureColumn(db, 'webhooks', 'headers', 'TEXT');
      db.exec(`
        CREATE TABLE IF NOT EXISTS webhook_deliveries (
          id TEXT PRIMARY KEY,
          webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
          job_id TEXT,
          event_type TEXT NOT NULL,
          payload TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'queued',
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 4,
          response_status INTEGER,
          duration_ms INTEGER,
          error_message TEXT NOT NULL DEFAULT '',
          next_retry_at INTEGER,
          completed_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook_created
          ON webhook_deliveries (webhook_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_completed
          ON webhook_deliveries (completed_at);
        DROP INDEX IF EXISTS idx_jobs_prunable_completed;
        CREATE INDEX IF NOT EXISTS idx_jobs_prunable_completed
          ON jobs (completed_at)
          WHERE type IN ('feed_fetch', 'article_crawl', 'ai_process', 'webhook_deliver') AND status IN ('completed', 'failed');
      `);
    },
  },
  {
    version: 162,
    name: 'feed_remove_selector_rules',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'remove_selector', "TEXT DEFAULT ''");
    },
  },
  {
    version: 172,
    name: 'feed_encrypted_auth_and_headers',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'auth_username', "TEXT DEFAULT ''");
      ensureColumn(db, 'feeds', 'auth_password', "TEXT DEFAULT ''");
      ensureColumn(db, 'feeds', 'cookie_header', "TEXT DEFAULT ''");
      ensureColumn(db, 'feeds', 'user_agent', "TEXT DEFAULT ''");
    },
  },
  {
    version: 222,
    name: 'feed_redirect_and_poll_suspension_lifecycle',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'poll_suspended_reason', 'TEXT');
      ensureColumn(db, 'feeds', 'last_http_status', 'INTEGER');
      ensureColumn(db, 'feeds', 'redirected_from_url', 'TEXT');
    },
  },
  {
    version: 223,
    name: 'webhook_delivery_and_job_covering_indexes',
    apply: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook_activity
          ON webhook_deliveries (webhook_id, updated_at DESC, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook_status_updated
          ON webhook_deliveries (webhook_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_jobs_active_delivery_lookup
          ON jobs (
            type,
            CASE WHEN json_valid(payload) = 1
                 THEN json_extract(payload, '$.deliveryId') END,
            status,
            created_at
          )
          WHERE status IN ('queued', 'processing');
        CREATE INDEX IF NOT EXISTS idx_jobs_active_webhook_lookup
          ON jobs (
            type,
            CASE WHEN json_valid(payload) = 1
                 THEN json_extract(payload, '$.webhookId') END,
            status,
            created_at
          )
          WHERE status IN ('queued', 'processing');
        CREATE INDEX IF NOT EXISTS idx_app_error_logs_source_created
          ON app_error_logs (source, created_at DESC);
      `);
    },
  },
  {
    version: 224,
    name: 'article_score_history',
    apply: (db) => {
      db.prepare(
        `CREATE TABLE IF NOT EXISTS article_score_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
          before_score REAL NOT NULL,
          after_score REAL NOT NULL,
          base_watermark INTEGER NOT NULL DEFAULT 0,
          reason TEXT NOT NULL DEFAULT '',
          trigger_article_id TEXT,
          created_at INTEGER NOT NULL
        )`,
      ).run();
      db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_article_score_history_lookup ON article_score_history(article_id, id, before_score)',
      ).run();
      db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_article_score_history_trigger_open ON article_score_history(trigger_article_id, id) WHERE trigger_article_id IS NOT NULL',
      ).run();
      db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_article_score_history_created_at ON article_score_history(created_at)',
      ).run();
    },
  },
  {
    version: 225,
    name: 'read_tokens_and_outbound_syndication',
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS read_tokens (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL DEFAULT 'admin',
          name TEXT NOT NULL,
          token_prefix TEXT NOT NULL,
          token_hash TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT 'feeds',
          last_used_at INTEGER,
          created_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_read_tokens_hash
          ON read_tokens (token_hash);
        CREATE INDEX IF NOT EXISTS idx_read_tokens_created
          ON read_tokens (created_at DESC);
      `);
    },
  },
  {
    version: 226,
    name: 'state_watermark_saved_fallback_without_updated_at',
    apply: (db) => {
      // Saved rows must not advance the state watermark when feed polling or
      // full-text crawling touches updated_at, so the expression index changes.
      db.exec(`
        DROP INDEX IF EXISTS idx_articles_state_watermark;
        CREATE INDEX idx_articles_state_watermark
          ON articles (${ARTICLE_STATE_WATERMARK_EXPR} DESC)
          WHERE ${ARTICLE_STATE_WATERMARK_PREDICATE};
      `);
    },
  },
  {
    version: 227,
    name: 'jobs_prunable_completed_include_jev_process',
    apply: (db) => {
      db.exec(`
        DROP INDEX IF EXISTS idx_jobs_prunable_completed;
        CREATE INDEX IF NOT EXISTS idx_jobs_prunable_completed
          ON jobs (completed_at)
          WHERE type IN ('feed_fetch', 'article_crawl', 'ai_process', 'webhook_deliver', 'jev_process') AND status IN ('completed', 'failed');
      `);
    },
  },
  {
    version: 228,
    name: 'preserve_feed_and_archive_html',
    apply: (db) => {
      ensureColumn(db, 'articles', 'feed_content', "TEXT DEFAULT ''");
      ensureColumn(db, 'articles', 'archive_content', "TEXT DEFAULT ''");
      ensureColumn(db, 'articles', 'archive_title', "TEXT DEFAULT ''");
      ensureColumn(db, 'articles', 'archive_url', "TEXT DEFAULT ''");
      db.exec(`
        UPDATE articles
        SET feed_content = content
        WHERE body_origin IN ('summary', 'full')
          AND COALESCE(feed_content, '') = ''
          AND COALESCE(content, '') != '';
      `);
    },
  },
  {
    version: 229,
    name: 'operational_history_retention_indexes',
    apply: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_fetch_logs_prunable_created
          ON feed_fetch_logs (created_at)
          WHERE status NOT IN ('pending', 'fetching');
        CREATE INDEX IF NOT EXISTS idx_fetch_logs_feed_success_completed
          ON feed_fetch_logs (feed_id, completed_at DESC)
          WHERE status = 'success';
        DROP INDEX IF EXISTS idx_webhook_deliveries_completed;
        CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_completed
          ON webhook_deliveries (
            CASE
              WHEN completed_at IS NOT NULL THEN completed_at
              WHEN updated_at IS NOT NULL THEN updated_at
              ELSE created_at
            END
          )
          WHERE status IN ('delivered', 'failed');
        DROP INDEX IF EXISTS idx_jobs_prunable_completed;
        CREATE INDEX IF NOT EXISTS idx_jobs_prunable_completed
          ON jobs (status, completed_at)
          WHERE type IN ('feed_fetch', 'article_crawl', 'ai_process', 'webhook_deliver', 'jev_process')
            AND status IN ('completed', 'failed');
      `);
    },
  },
  {
    version: 230,
    name: 'scope_noguid_article_uniqueness_by_title',
    apply: (db) => {
      db.exec(`
        DROP INDEX IF EXISTS idx_articles_feed_url_noguid;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_articles_feed_url_noguid
          ON articles(feed_id, url, LOWER(TRIM(title)))
          WHERE guid IS NULL OR guid = '';
      `);
    },
  },
  {
    version: 231,
    name: 'denormalized_reading_checkpoints',
    apply: (db) => {
      ensureColumn(db, 'articles', 'reading_progress_ratio', 'REAL');
      ensureColumn(db, 'articles', 'reading_checkpoint_heading_id', 'TEXT');
      ensureColumn(db, 'articles', 'reading_checkpoint_heading_text', 'TEXT');
      ensureColumn(db, 'articles', 'reading_checkpoint_updated_at', 'INTEGER');

      const safeMeta =
        "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END";
      const rows = db
        .prepare(
          `SELECT article_id, metadata, timestamp
           FROM user_interactions
           WHERE interaction_type = 'reading_checkpoint'
             AND COALESCE(json_extract(${safeMeta}, '$.undone_at'), 0) = 0
           ORDER BY article_id ASC, timestamp DESC, rowid DESC`,
        )
        .all() as Array<{
        article_id: string;
        metadata: string | null;
        timestamp: number;
      }>;

      const updateArticleCheckpoint = db.prepare(
        `UPDATE articles
         SET reading_progress_ratio = ?,
             reading_checkpoint_heading_id = ?,
             reading_checkpoint_heading_text = ?,
             reading_checkpoint_updated_at = ?
         WHERE id = ?
           AND (reading_checkpoint_updated_at IS NULL OR reading_checkpoint_updated_at <= ?)`,
      );
      const seenArticleIds = new Set<string>();
      for (const row of rows) {
        if (!row.article_id || seenArticleIds.has(row.article_id)) continue;
        if (!row.metadata) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.metadata);
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          continue;
        }
        const record = parsed as Record<string, unknown>;
        if (
          typeof record.ratio !== 'number' ||
          !Number.isFinite(record.ratio)
        ) {
          continue;
        }
        const ratio =
          Math.round(Math.min(1, Math.max(0, record.ratio)) * 10000) / 10000;
        const headingId =
          typeof record.headingId === 'string' && record.headingId.trim()
            ? record.headingId.trim().slice(0, 200)
            : null;
        const headingText =
          typeof record.headingText === 'string' && record.headingText.trim()
            ? record.headingText.trim().slice(0, 240)
            : null;
        const updatedAt =
          typeof record.updatedAt === 'number' &&
          Number.isFinite(record.updatedAt) &&
          record.updatedAt > 0
            ? Math.floor(record.updatedAt)
            : typeof row.timestamp === 'number' &&
                Number.isFinite(row.timestamp) &&
                row.timestamp > 0
              ? Math.floor(row.timestamp)
              : Date.now();
        seenArticleIds.add(row.article_id);
        updateArticleCheckpoint.run(
          ratio,
          headingId,
          headingText,
          updatedAt,
          row.article_id,
          updatedAt,
        );
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_articles_saved_in_progress_order
          ON articles(COALESCE(saved_at, updated_at, fetched_at) DESC, id DESC)
          WHERE saved = 1
            AND reading_progress_ratio >= 0.05
            AND reading_progress_ratio < 0.95;
      `);
    },
  },
  {
    version: 232,
    name: 'unread_visible_fetched_partial_index',
    apply: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_articles_unread_visible_fetched
          ON articles(fetched_at DESC, id DESC)
          WHERE cleared_at IS NULL
            AND read = 0
            AND hidden = 0
            AND rejected = 0
            AND thumbs_down = 0;
      `);
    },
  },
  {
    version: 233,
    name: 'backfill_partial_indexes',
    apply: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_articles_ai_unread_backfill
          ON articles(feed_id, fetched_at DESC, id DESC)
          WHERE cleared_at IS NULL
            AND read = 0
            AND hidden = 0
            AND rejected = 0
            AND thumbs_down = 0
            AND saved = 0;
        CREATE INDEX IF NOT EXISTS idx_articles_jev_feed_backfill
          ON articles(feed_id, fetched_at DESC, id DESC)
          WHERE jev_score IS NULL
            AND cleared_at IS NULL
            AND hidden = 0
            AND rejected = 0
            AND thumbs_down = 0;
      `);
    },
  },
  {
    version: 234,
    name: 'feed_and_article_language',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'language', 'TEXT');
      ensureColumn(db, 'articles', 'language', 'TEXT');
    },
  },
  {
    version: 235,
    name: 'article_enclosures',
    apply: (db) => {
      ensureColumn(db, 'articles', 'enclosure_url', 'TEXT');
      ensureColumn(db, 'articles', 'enclosure_type', 'TEXT');
      ensureColumn(db, 'articles', 'enclosure_kind', 'TEXT');
      ensureColumn(db, 'articles', 'enclosure_length', 'INTEGER');
    },
  },
  {
    version: 236,
    name: 'feed_filter_rules',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'block_rules', "TEXT DEFAULT ''");
      ensureColumn(db, 'feeds', 'keep_rules', "TEXT DEFAULT ''");
    },
  },
  {
    version: 237,
    name: 'feed_hide_globally',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'hide_globally', 'INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    version: 238,
    name: 'feed_blogroll_url',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'blogroll_url', 'TEXT');
    },
  },
  {
    version: 239,
    name: 'articles_canonical_url_index',
    apply: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_articles_external_url
          ON articles(external_url)
          WHERE external_url IS NOT NULL AND external_url != '';
        CREATE INDEX IF NOT EXISTS idx_articles_canonical_url
          ON articles(
            LOWER(RTRIM(CASE WHEN INSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), '?') > 0 AND (INSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), '#') = 0 OR INSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), '?') < INSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), '#')) THEN SUBSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), 1, INSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), '?') - 1) WHEN INSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), '#') > 0 THEN SUBSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), 1, INSTR(COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)), '#') - 1) ELSE COALESCE(NULLIF(TRIM(external_url), ''), TRIM(url)) END, '/')),
            id
          );
      `);
    },
  },
  {
    version: 240,
    name: 'article_enclosure_duration',
    apply: (db) => {
      ensureColumn(db, 'articles', 'enclosure_duration_seconds', 'INTEGER');
    },
  },
  {
    version: 241,
    name: 'article_reading_time_minutes',
    apply: (db) => {
      ensureColumn(db, 'articles', 'reading_time_minutes', 'INTEGER');
    },
  },
  {
    version: 242,
    name: 'feed_auto_mark_read_days',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'auto_mark_read_days', 'INTEGER');
    },
  },
  {
    version: 243,
    name: 'feed_filter_action_rules',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'mark_read_rules', "TEXT DEFAULT ''");
      ensureColumn(db, 'feeds', 'auto_save_rules', "TEXT DEFAULT ''");
    },
  },
  {
    version: 244,
    name: 'article_highlights',
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS article_highlights (
          id TEXT PRIMARY KEY,
          article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
          quote_text TEXT NOT NULL,
          prefix_text TEXT NOT NULL DEFAULT '',
          suffix_text TEXT NOT NULL DEFAULT '',
          note TEXT NOT NULL DEFAULT '',
          body_origin TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_article_highlights_article_created
          ON article_highlights(article_id, created_at);
      `);
    },
  },
  {
    version: 245,
    name: 'feed_snoozed_until',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'snoozed_until', 'INTEGER');
    },
  },
  {
    version: 246,
    name: 'article_tags',
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS article_tags (
          article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
          tag TEXT NOT NULL,
          normalized_tag TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (article_id, normalized_tag)
        );
        CREATE INDEX IF NOT EXISTS idx_article_tags_normalized_article
          ON article_tags(normalized_tag, article_id);
      `);
    },
  },
  {
    version: 247,
    name: 'article_highlights_created_index',
    apply: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_article_highlights_created_id
          ON article_highlights(created_at DESC, id DESC);
      `);
    },
  },
  {
    version: 248,
    name: 'article_revisions',
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS article_revisions (
          id TEXT PRIMARY KEY,
          article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
          title TEXT NOT NULL DEFAULT '',
          summary TEXT NOT NULL DEFAULT '',
          content TEXT NOT NULL DEFAULT '',
          captured_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_article_revisions_article_captured
          ON article_revisions(article_id, captured_at);
      `);
      ensureColumn(db, 'articles', 'content_updated_at', 'INTEGER');
      ensureColumn(
        db,
        'articles',
        'revision_count',
        'INTEGER NOT NULL DEFAULT 0',
      );
    },
  },
  {
    version: 249,
    name: 'server_query_covering_indexes',
    apply: (db) => {
      // Article rows are wide (inline bodies), so counts and predicates that must read
      // trailing columns are expensive unless an index covers them.
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_articles_feed_stats
          ON articles(feed_id, published_at, fetched_at, read, hidden, rejected,
                      thumbs_down, cleared_at, id);
        DROP INDEX IF EXISTS idx_articles_feed_id;
        CREATE INDEX IF NOT EXISTS idx_articles_jev_errors
          ON articles(jev_processed_at DESC, id DESC)
          WHERE jev_error != '';
      `);
    },
  },
  {
    version: 250,
    name: 'opml_subscriptions',
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS opml_subscriptions (
          id TEXT PRIMARY KEY,
          url TEXT NOT NULL UNIQUE,
          title TEXT DEFAULT '',
          category TEXT DEFAULT '',
          last_synced_at INTEGER,
          etag TEXT,
          last_modified TEXT,
          last_error TEXT DEFAULT '',
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_opml_subscriptions_enabled_synced
          ON opml_subscriptions(enabled, last_synced_at);
      `);
    },
  },
  {
    version: 251,
    name: 'article_snoozed_until',
    apply: (db) => {
      ensureColumn(db, 'articles', 'snoozed_until', 'INTEGER');
    },
  },
  {
    version: 252,
    name: 'feed_custom_headers',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'custom_headers', "TEXT DEFAULT ''");
    },
  },
  {
    version: 253,
    name: 'article_enclosure_chapters',
    apply: (db) => {
      ensureColumn(db, 'articles', 'enclosure_chapters_url', 'TEXT');
      ensureColumn(db, 'articles', 'enclosure_chapters_type', 'TEXT');
    },
  },
  {
    version: 254,
    name: 'article_highlights_daily_review',
    apply: (db) => {
      ensureColumn(
        db,
        'article_highlights',
        'review_count',
        'INTEGER NOT NULL DEFAULT 0',
      );
      ensureColumn(
        db,
        'article_highlights',
        'review_interval_days',
        'INTEGER NOT NULL DEFAULT 1',
      );
      ensureColumn(db, 'article_highlights', 'last_reviewed_at', 'INTEGER');
      ensureColumn(db, 'article_highlights', 'next_review_at', 'INTEGER');
      ensureColumn(
        db,
        'article_highlights',
        'review_muted',
        'INTEGER NOT NULL DEFAULT 0',
      );
      db.exec(`
        UPDATE article_highlights
        SET next_review_at = created_at
        WHERE next_review_at IS NULL AND review_muted = 0;
        CREATE INDEX IF NOT EXISTS idx_article_highlights_due_review
          ON article_highlights(next_review_at, created_at, id)
          WHERE review_muted = 0;
      `);
    },
  },
  {
    version: 255,
    name: 'article_translations',
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS article_translations (
          id TEXT PRIMARY KEY,
          article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
          target_lang TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          source_lang TEXT,
          translated_title TEXT NOT NULL,
          translated_html TEXT NOT NULL,
          model TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(article_id, target_lang, content_hash)
        );
        CREATE INDEX IF NOT EXISTS idx_article_translations_article_lang
          ON article_translations(article_id, target_lang, updated_at DESC);
      `);
    },
  },
  {
    version: 256,
    name: 'article_note_columns',
    apply: (db) => {
      ensureColumn(db, 'articles', 'note', "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'articles', 'note_updated_at', 'TEXT');
    },
  },
  {
    version: 257,
    name: 'feed_dedup_strategy',
    apply: (db) => {
      ensureColumn(
        db,
        'feeds',
        'dedup_strategy',
        "TEXT NOT NULL DEFAULT 'default'",
      );
    },
  },
  {
    version: 258,
    name: 'feed_auto_tag_rules',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'auto_tag_rules', "TEXT DEFAULT ''");
    },
  },
  {
    version: 259,
    name: 'article_feed_snoozed_index',
    apply: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_articles_feed_snoozed
          ON articles(feed_id, snoozed_until, read, hidden, rejected,
                      thumbs_down, cleared_at)
          WHERE snoozed_until IS NOT NULL;
      `);
    },
  },
  {
    version: 260,
    name: 'feed_default_sort',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'default_sort', 'TEXT');
    },
  },
  {
    version: 261,
    name: 'feed_url_rewrite_rules',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'url_rewrite_rules', "TEXT DEFAULT ''");
    },
  },
  {
    version: 262,
    name: 'active_preference_hide_index',
    apply: ensurePreferenceHideIndex,
  },
  {
    version: 263,
    name: 'preference_evidence_mass',
    apply: (db) => {
      // NULL keeps the original count anchored at the row's last reinforcement.
      ensureColumn(db, 'user_preference_memory', 'evidence_mass', 'REAL');
      ensureColumn(
        db,
        'user_preference_memory_archive',
        'evidence_mass',
        'REAL',
      );
    },
  },
  {
    version: 264,
    name: 'indexed_story_identity',
    apply: (db) => {
      // Use the same URL parser for ranked, chronological and targeted reads.
      // A stored value keeps backup integrity checks independent of app functions.
      // Rebuild these keys in a migration if canonical_story_url ever changes.
      ensureColumn(db, 'articles', 'story_key', "TEXT NOT NULL DEFAULT ''");
      const key = (prefix: string) =>
        `COALESCE('url:' || NULLIF(canonical_story_url(${prefix}url, ${prefix}external_url), ''), 'id:' || ${prefix}id)`;
      db.exec(`
        DROP INDEX IF EXISTS idx_articles_canonical_url;
        UPDATE articles SET story_key = ${key('')};
        CREATE INDEX idx_articles_canonical_url ON articles(story_key, id);

        DROP TRIGGER IF EXISTS articles_story_after_insert;
        CREATE TRIGGER articles_story_after_insert AFTER INSERT ON articles
        BEGIN
          UPDATE articles SET story_key = ${key('NEW.')} WHERE rowid = NEW.rowid;
        END;
        DROP TRIGGER IF EXISTS articles_story_after_update;
        CREATE TRIGGER articles_story_after_update AFTER UPDATE OF id, url, external_url ON articles
        WHEN OLD.id IS NOT NEW.id OR OLD.url IS NOT NEW.url OR OLD.external_url IS NOT NEW.external_url
        BEGIN
          UPDATE articles SET story_key = ${key('NEW.')} WHERE rowid = NEW.rowid;
        END;
      `);
    },
  },
  {
    version: 265,
    name: 'feed_rank_read_partition',
    apply: (db) => {
      // A story competes only with leaders in the same read partition.
      // Skip high-scoring read archives when seeking unread predecessors.
      db.exec('DROP INDEX IF EXISTS idx_articles_feed_visible_rank');
      ensureFeedRankIndex(db);
    },
  },
  {
    version: 266,
    name: 'feed_webhook_ingest_tokens',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'webhook_token_prefix', 'TEXT');
      ensureColumn(db, 'feeds', 'webhook_token_hash', 'TEXT');
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_feeds_webhook_token_hash
          ON feeds(webhook_token_hash)
          WHERE webhook_token_hash IS NOT NULL;
      `);
    },
  },
  {
    version: 267,
    name: 'feed_next_page_url',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'next_page_url', 'TEXT');
      ensureColumn(
        db,
        'feeds',
        'next_page_offset',
        'INTEGER NOT NULL DEFAULT 0',
      );
    },
  },
  {
    version: 268,
    name: 'feed_hidden_order',
    apply: ensureFeedHiddenOrderIndex,
  },
  {
    version: 269,
    name: 'retire_external_ranking',
    apply(db) {
      // Preserve independent article analysis and local feedback on upgrade.
      db.exec(`
        DELETE FROM jobs WHERE type='jev_process';
        DROP INDEX IF EXISTS idx_articles_jev_errors;
        DROP INDEX IF EXISTS idx_articles_jev_feed_backfill;
        DROP INDEX IF EXISTS idx_articles_jev_recent_scored;
        DROP INDEX IF EXISTS idx_articles_jev_backfill;
        DROP INDEX IF EXISTS idx_jobs_jev_article_id;
        DELETE FROM app_settings
        WHERE key IN ('ranking_provider', 'ranking_provider_revision', 'provider_cooldown_jev_process');
        -- Hand any interrupted local repairs to the normal bounded scoring pass.
        INSERT OR REPLACE INTO app_settings (key, value, updated_at)
        SELECT 'local_ranking_pass', '{"generation":"retired","reviewAt":0}', unixepoch() * 1000
        WHERE EXISTS (SELECT 1 FROM ranking_refresh_queue);
        DELETE FROM ranking_refresh_queue;
        UPDATE articles
          SET jev_score = NULL,
              jev_processed_at = NULL,
              jev_error = '',
              combined_score = computed.next_combined_score
          FROM (
            SELECT
              a.rowid AS target_rowid,
              CASE
                WHEN am.analysis_status = 'ready' THEN ROUND(
                  MAX(0.0, MIN(100.0,
                    MAX(0.0, MIN(100.0, COALESCE(a.heuristic_score, 50.0))) * 0.6 +
                    MAX(0.0, MIN(1.0,
                      COALESCE(am.ai_relevance_score, 0.0) * 0.7 +
                      COALESCE(am.quality_score, 0.0) * 0.2 +
                      COALESCE(am.novelty_score, 0.0) * 0.1
                    )) * 100.0 * 0.4
                  ))
                )
                ELSE NULL
              END AS next_combined_score
            FROM articles a
            LEFT JOIN article_ai_metadata am ON am.article_id = a.id
          ) AS computed
          WHERE articles.rowid = computed.target_rowid
            AND (jev_score IS NOT NULL OR jev_processed_at IS NOT NULL OR jev_error != '');
      `);
    },
  },
  {
    version: 270,
    name: 'feed_ignore_entry_updates',
    apply: (db) => {
      ensureColumn(
        db,
        'feeds',
        'ignore_entry_updates',
        'INTEGER NOT NULL DEFAULT 0',
      );
    },
  },
  {
    version: 271,
    name: 'feed_audio_preferences',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'audio_playback_rate', 'REAL');
      ensureColumn(db, 'feeds', 'audio_skip_intro_secs', 'INTEGER');
      ensureColumn(db, 'feeds', 'audio_skip_outro_secs', 'INTEGER');
    },
  },
  {
    version: 272,
    name: 'article_enclosure_transcript',
    apply: (db) => {
      ensureColumn(db, 'articles', 'enclosure_transcript_url', 'TEXT');
      ensureColumn(db, 'articles', 'enclosure_transcript_type', 'TEXT');
    },
  },
  {
    version: 273,
    name: 'feed_max_unread_items',
    apply: (db) => {
      ensureColumn(db, 'feeds', 'max_unread_items', 'INTEGER');
    },
  },
];

function parseStoredValue(value: string | null | undefined): unknown {
  if (!value) return [];
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function sortMigrations<T extends { version: number }>(
  migrationList: readonly T[],
): T[] {
  const ordered = [...migrationList].sort((a, b) => a.version - b.version);
  const seenVersions = new Set<number>();
  for (const migration of ordered) {
    if (seenVersions.has(migration.version)) {
      throw new Error(
        `Duplicate schema migration version: ${migration.version}`,
      );
    }
    seenVersions.add(migration.version);
  }
  return ordered;
}

export function runVersionedMigrations(
  migrationList: readonly Migration[] = migrations,
): void {
  const db = getDb();
  db.prepare(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)',
  ).run();

  const orderedMigrations = sortMigrations(migrationList);
  for (const migration of orderedMigrations) {
    const applied = db
      .prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(migration.version);
    if (applied) continue;

    const applyMigration = db.transaction(() => {
      migration.apply(db);
      db.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
      ).run(migration.version, migration.name, Date.now());
    });
    applyMigration();
  }
}

export function initializeDatabase(): void {
  const db = getDb();
  registerDbFunctions(db);

  db.prepare(
    "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL DEFAULT 'admin', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)",
  ).run();
  db.prepare(
    "CREATE TABLE IF NOT EXISTS read_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL DEFAULT 'admin', name TEXT NOT NULL, token_prefix TEXT NOT NULL, token_hash TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'feeds', last_used_at INTEGER, created_at INTEGER NOT NULL)",
  ).run();
  db.prepare(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_read_tokens_hash ON read_tokens(token_hash)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_read_tokens_created ON read_tokens(created_at DESC)',
  ).run();
  db.prepare(
    'CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)',
  ).run();
  db.prepare(
    "CREATE TABLE IF NOT EXISTS feeds (id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE, title TEXT DEFAULT '', custom_title INTEGER NOT NULL DEFAULT 0, description TEXT DEFAULT '', site_url TEXT DEFAULT '', category TEXT DEFAULT '', icon_url TEXT DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, error_count INTEGER NOT NULL DEFAULT 0, last_fetch_status TEXT DEFAULT 'never', last_fetch_at INTEGER, last_error TEXT DEFAULT '', etag TEXT, last_modified_header TEXT, poll_interval_mins INTEGER DEFAULT 15, open_mode TEXT, last_changed_at INTEGER, fetch_count_since_change INTEGER DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  ).run();

  ensureColumn(db, 'feeds', 'source_metadata', "TEXT DEFAULT '{}'");
  ensureColumn(db, 'feeds', 'custom_title', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'feeds', 'source_type', "TEXT DEFAULT 'rss'");
  ensureColumn(db, 'feeds', 'hide_globally', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(
    db,
    'feeds',
    'ignore_entry_updates',
    'INTEGER NOT NULL DEFAULT 0',
  );
  ensureColumn(db, 'feeds', 'snoozed_until', 'INTEGER');
  ensureColumn(db, 'feeds', 'use_proxy', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'feeds', 'fetch_full_text', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'feeds', 'css_selector', "TEXT DEFAULT ''");
  ensureColumn(db, 'feeds', 'auth_username', "TEXT DEFAULT ''");
  ensureColumn(db, 'feeds', 'auth_password', "TEXT DEFAULT ''");
  ensureColumn(db, 'feeds', 'cookie_header', "TEXT DEFAULT ''");
  ensureColumn(db, 'feeds', 'user_agent', "TEXT DEFAULT ''");
  ensureColumn(db, 'feeds', 'custom_headers', "TEXT DEFAULT ''");
  ensureColumn(db, 'feeds', 'remove_selector', "TEXT DEFAULT ''");
  ensureColumn(db, 'feeds', 'url_rewrite_rules', "TEXT DEFAULT ''");
  ensureColumn(db, 'feeds', 'block_rules', "TEXT DEFAULT ''");
  ensureColumn(db, 'feeds', 'keep_rules', "TEXT DEFAULT ''");
  ensureColumn(db, 'feeds', 'mark_read_rules', "TEXT DEFAULT ''");
  ensureColumn(db, 'feeds', 'auto_save_rules', "TEXT DEFAULT ''");
  ensureColumn(db, 'feeds', 'auto_tag_rules', "TEXT DEFAULT ''");
  ensureColumn(db, 'feeds', 'poll_suspended_reason', 'TEXT');
  ensureColumn(db, 'feeds', 'last_http_status', 'INTEGER');
  ensureColumn(db, 'feeds', 'redirected_from_url', 'TEXT');

  db.prepare(
    "CREATE TABLE IF NOT EXISTS articles (id TEXT PRIMARY KEY, feed_id TEXT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE, guid TEXT DEFAULT '', url TEXT NOT NULL, title TEXT NOT NULL DEFAULT 'Untitled', author TEXT DEFAULT '', summary TEXT DEFAULT '', content TEXT DEFAULT '', image_url TEXT DEFAULT '', categories TEXT DEFAULT '', published_at INTEGER, fetched_at INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0, saved INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0, thumbs_up INTEGER NOT NULL DEFAULT 0, thumbs_down INTEGER NOT NULL DEFAULT 0, heuristic_score REAL DEFAULT 0, combined_score REAL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  ).run();
  // Feed clearing is a non-destructive hide operation. Keep a marker so these
  // rows do not crowd the reader's recovery queue.
  ensureColumn(db, 'articles', 'cleared_at', 'INTEGER');
  ensureColumn(db, 'articles', 'snoozed_until', 'INTEGER');
  ensureColumn(db, 'articles', 'external_url', "TEXT DEFAULT ''");
  ensureColumn(db, 'articles', 'comments_url', "TEXT DEFAULT ''");
  ensureColumn(db, 'articles', 'updated_at', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'articles', 'normalized_title', "TEXT NOT NULL DEFAULT ''");
  db.prepare(
    "CREATE TABLE IF NOT EXISTS article_ai_metadata (id TEXT PRIMARY KEY, article_id TEXT NOT NULL UNIQUE REFERENCES articles(id) ON DELETE CASCADE, summary TEXT DEFAULT '', topics TEXT DEFAULT '[]', entities TEXT DEFAULT '[]', content_type TEXT DEFAULT '', ai_relevance_score REAL DEFAULT 0, novelty_score REAL DEFAULT 0, quality_score REAL DEFAULT 0, likely_user_interest TEXT DEFAULT '', signals TEXT DEFAULT '[]', explanation TEXT DEFAULT '', provider_id TEXT NOT NULL DEFAULT '', model_id TEXT NOT NULL DEFAULT '', custom_base_url TEXT NOT NULL DEFAULT '', analysis_status TEXT NOT NULL DEFAULT 'pending', analysis_error TEXT NOT NULL DEFAULT '', processed_at INTEGER, created_at INTEGER NOT NULL)",
  ).run();
  ensureColumn(
    db,
    'article_ai_metadata',
    'provider_id',
    "TEXT NOT NULL DEFAULT ''",
  );
  ensureColumn(
    db,
    'article_ai_metadata',
    'model_id',
    "TEXT NOT NULL DEFAULT ''",
  );
  ensureColumn(
    db,
    'article_ai_metadata',
    'custom_base_url',
    "TEXT NOT NULL DEFAULT ''",
  );
  db.transaction(() => {
    ensureColumn(db, 'article_ai_metadata', 'signals', "TEXT DEFAULT '[]'");
    const hasPositive = hasColumn(
      db,
      'article_ai_metadata',
      'positive_signals',
    );
    const hasNegative = hasColumn(
      db,
      'article_ai_metadata',
      'negative_signals',
    );
    if (!hasPositive && !hasNegative) return;
    const rows = db
      .prepare(
        `SELECT id, ${hasPositive ? 'positive_signals' : 'NULL'} AS positive,
                  ${hasNegative ? 'negative_signals' : 'NULL'} AS negative
       FROM article_ai_metadata WHERE signals IS NULL OR signals IN ('', '[]')`,
      )
      .all() as Array<{
      id: string;
      positive: string | null;
      negative: string | null;
    }>;
    const update = db.prepare(
      'UPDATE article_ai_metadata SET signals = ? WHERE id = ?',
    );
    for (const { id, positive, negative } of rows) {
      const signals = normalizeTextArray(
        [
          ...normalizeTextArray(parseStoredValue(positive), 8).map(
            (value) => `Positive: ${value}`,
          ),
          ...normalizeTextArray(parseStoredValue(negative), 8).map(
            (value) => `Negative: ${value}`,
          ),
        ],
        8,
      );
      if (signals.length) update.run(JSON.stringify(signals), id);
    }
  })();
  db.prepare(
    "CREATE TABLE IF NOT EXISTS feed_fetch_logs (id TEXT PRIMARY KEY, feed_id TEXT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE, status TEXT NOT NULL DEFAULT 'pending', articles_found INTEGER DEFAULT 0, articles_new INTEGER DEFAULT 0, error_message TEXT DEFAULT '', started_at INTEGER, completed_at INTEGER, created_at INTEGER NOT NULL)",
  ).run();
  db.prepare(
    "CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', payload TEXT DEFAULT '{}', result TEXT DEFAULT '{}', error_message TEXT DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, scheduled_at INTEGER, started_at INTEGER, completed_at INTEGER, created_at INTEGER NOT NULL)",
  ).run();
  db.prepare(
    "CREATE TABLE IF NOT EXISTS user_interactions (id TEXT PRIMARY KEY, article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE, interaction_type TEXT NOT NULL, timestamp INTEGER NOT NULL, metadata TEXT DEFAULT '{}')",
  ).run();
  db.prepare(
    "CREATE TABLE IF NOT EXISTS user_preference_memory (id TEXT PRIMARY KEY, label TEXT NOT NULL, type TEXT NOT NULL, polarity TEXT NOT NULL DEFAULT 'positive', strength REAL NOT NULL DEFAULT 0.5, evidence_count INTEGER NOT NULL DEFAULT 1, last_reinforced INTEGER NOT NULL, explanation TEXT DEFAULT '', created_at INTEGER NOT NULL)",
  ).run();
  db.prepare(
    "CREATE TABLE IF NOT EXISTS provider_configs (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, model_id TEXT NOT NULL, api_key_encrypted TEXT DEFAULT '', api_key_nonce TEXT DEFAULT '', custom_base_url TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  ).run();
  db.prepare(
    "CREATE TABLE IF NOT EXISTS webhooks (id TEXT PRIMARY KEY, url TEXT NOT NULL, name TEXT NOT NULL, preset TEXT NOT NULL DEFAULT 'json', secret TEXT, headers TEXT, events TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  ).run();
  ensureColumn(db, 'webhooks', 'preset', "TEXT NOT NULL DEFAULT 'json'");
  ensureColumn(db, 'webhooks', 'headers', 'TEXT');
  db.prepare(
    "CREATE TABLE IF NOT EXISTS webhook_deliveries (id TEXT PRIMARY KEY, webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE, job_id TEXT, event_type TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 4, response_status INTEGER, duration_ms INTEGER, error_message TEXT NOT NULL DEFAULT '', next_retry_at INTEGER, completed_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  ).run();
  db.prepare(
    "CREATE TABLE IF NOT EXISTS app_error_logs (id TEXT PRIMARY KEY, source TEXT NOT NULL, message TEXT NOT NULL, details TEXT DEFAULT '{}', path TEXT DEFAULT '', method TEXT DEFAULT '', stack TEXT DEFAULT '', created_at INTEGER NOT NULL)",
  ).run();

  runVersionedMigrations();
  repairPostV18MetadataAndSearchTitles(db);

  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_published_at ON articles(published_at DESC)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_visible_rank ON articles(COALESCE(NULLIF(combined_score, 0), heuristic_score, 0) DESC, published_at DESC) WHERE hidden = 0',
  ).run();
  ensureFeedRankIndex(db);
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_saved_published ON articles(published_at DESC) WHERE saved = 1',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_saved_order ON articles(COALESCE(saved_at, updated_at, fetched_at) DESC, id DESC) WHERE saved = 1',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_saved_in_progress_order ON articles(COALESCE(saved_at, updated_at, fetched_at) DESC, id DESC) WHERE saved = 1 AND reading_progress_ratio >= 0.05 AND reading_progress_ratio < 0.95',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_read_order ON articles(read, COALESCE(read_at, updated_at, fetched_at) DESC, id DESC) WHERE read = 1',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_effective_publication ON articles(COALESCE(published_at, fetched_at))',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_visible_order ON articles(COALESCE(published_at, fetched_at) DESC, id DESC) WHERE hidden = 0',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_feed_visible_order ON articles(feed_id, COALESCE(published_at, fetched_at) DESC, id DESC) WHERE hidden = 0',
  ).run();
  ensureFeedHiddenOrderIndex(db);
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_search_counts ON articles(read, hidden, rejected, thumbs_down, saved, feed_id, COALESCE(published_at, fetched_at), categories, id) WHERE read = 0',
  ).run();
  db.prepare(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_articles_feed_url_noguid ON articles(feed_id, url, LOWER(TRIM(title))) WHERE guid IS NULL OR guid = ''",
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_feed_url_lookup ON articles(feed_id, url)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_url ON articles(url)',
  ).run();
  db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_articles_external_url ON articles(external_url) WHERE external_url IS NOT NULL AND external_url != ''",
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_canonical_url ON articles(story_key, id)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_normalized_title ON articles(normalized_title)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_unread_visible_fetched ON articles(fetched_at DESC, id DESC) WHERE cleared_at IS NULL AND read = 0 AND hidden = 0 AND rejected = 0 AND thumbs_down = 0',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_article_ai_metadata_status_recency ON article_ai_metadata(analysis_status, COALESCE(processed_at, created_at) DESC)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_saved_searches_pinned_order ON saved_searches(pinned DESC, lower(name) ASC, updated_at DESC, id, name, query, description, sort, created_at)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_fetch_logs_feed_id ON feed_fetch_logs(feed_id)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_fetch_logs_feed_created ON feed_fetch_logs(feed_id, created_at DESC)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_fetch_logs_status ON feed_fetch_logs(status)',
  ).run();
  db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_fetch_logs_prunable_created ON feed_fetch_logs (created_at) WHERE status NOT IN ('pending', 'fetching')",
  ).run();
  db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_fetch_logs_feed_success_completed ON feed_fetch_logs (feed_id, completed_at DESC) WHERE status = 'success'",
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, scheduled_at)',
  ).run();
  db.prepare(
    `CREATE INDEX IF NOT EXISTS idx_jobs_article_lookup
     ON jobs(
       type,
       CASE WHEN json_valid(payload) = 1
            THEN json_extract(payload, '$.articleId') END,
       status
     )`,
  ).run();
  db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_jobs_prunable_completed ON jobs (status, completed_at) WHERE type IN ('feed_fetch', 'article_crawl', 'ai_process', 'webhook_deliver', 'jev_process') AND status IN ('completed', 'failed')",
  ).run();
  db.prepare(
    `CREATE INDEX IF NOT EXISTS idx_jobs_active_delivery_lookup
     ON jobs(
       type,
       CASE WHEN json_valid(payload) = 1
            THEN json_extract(payload, '$.deliveryId') END,
       status,
       created_at
     )
     WHERE status IN ('queued', 'processing')`,
  ).run();
  db.prepare(
    `CREATE INDEX IF NOT EXISTS idx_jobs_active_webhook_lookup
     ON jobs(
       type,
       CASE WHEN json_valid(payload) = 1
            THEN json_extract(payload, '$.webhookId') END,
       status,
       created_at
     )
     WHERE status IN ('queued', 'processing')`,
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook_created ON webhook_deliveries (webhook_id, created_at DESC)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook_activity ON webhook_deliveries (webhook_id, updated_at DESC, created_at DESC)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook_status_updated ON webhook_deliveries (webhook_id, status, updated_at DESC)',
  ).run();
  db.prepare(
    `CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_completed
      ON webhook_deliveries (
        CASE
          WHEN completed_at IS NOT NULL THEN completed_at
          WHEN updated_at IS NOT NULL THEN updated_at
          ELSE created_at
        END
      )
      WHERE status IN ('delivered', 'failed')`,
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_app_error_logs_created ON app_error_logs (created_at)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_app_error_logs_source_created ON app_error_logs (source, created_at DESC)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_interactions_article ON user_interactions(article_id)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_user_interactions_type_article ON user_interactions(interaction_type, article_id)',
  ).run();
  ensurePreferenceHideIndex(db);
  const safeInteractionMeta =
    "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END";
  db.prepare(
    `CREATE INDEX IF NOT EXISTS idx_user_interactions_visibility_active
      ON user_interactions (article_id, timestamp DESC)
      WHERE interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
        AND COALESCE(json_extract(${safeInteractionMeta}, '$.undone_at'), 0) = 0`,
  ).run();
  db.prepare(
    `CREATE INDEX IF NOT EXISTS idx_user_interactions_visibility_manual
      ON user_interactions (article_id, timestamp DESC)
      WHERE interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
        AND (
          interaction_type != 'hide'
          OR COALESCE(json_extract(${safeInteractionMeta}, '$.auto'), 0) = 0
        )
        AND COALESCE(json_extract(${safeInteractionMeta}, '$.undone_at'), 0) = 0`,
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_recovery_uncleared_order ON articles (COALESCE(hidden_at, rejected_at, fetched_at) DESC, id DESC) WHERE cleared_at IS NULL AND (hidden = 1 OR rejected = 1 OR thumbs_down = 1)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_feed_recovery_uncleared_order ON articles (feed_id, COALESCE(hidden_at, rejected_at, fetched_at) DESC, id DESC) WHERE cleared_at IS NULL AND (hidden = 1 OR rejected = 1 OR thumbs_down = 1)',
  ).run();
  db.prepare(
    `CREATE INDEX IF NOT EXISTS idx_article_state_history_watermark
      ON article_state_history (
        CASE WHEN (CASE WHEN undone_at IS NOT NULL THEN undone_at ELSE 0 END) > (CASE WHEN created_at IS NOT NULL THEN created_at ELSE 0 END)
             THEN (CASE WHEN undone_at IS NOT NULL THEN undone_at ELSE 0 END)
             ELSE (CASE WHEN created_at IS NOT NULL THEN created_at ELSE 0 END)
        END DESC
      )`,
  ).run();
  db.prepare(
    `CREATE INDEX IF NOT EXISTS idx_user_interactions_manual_watermark
      ON user_interactions (timestamp DESC)
      WHERE CASE WHEN json_valid(metadata) = 1 AND (metadata ->> '$.auto') IS NOT NULL THEN (metadata ->> '$.auto') ELSE 0 END = 0`,
  ).run();
  db.prepare(
    `CREATE INDEX IF NOT EXISTS idx_articles_state_watermark
      ON articles (${ARTICLE_STATE_WATERMARK_EXPR} DESC)
      WHERE ${ARTICLE_STATE_WATERMARK_PREDICATE}`,
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_pref_type_label ON user_preference_memory(type, label)',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_pref_last_reinforced ON user_preference_memory(last_reinforced)',
  ).run();

  // Auto-hide reconciliation runs inside article mutations and only reads recently fetched hidden
  // rows, and ranking jobs repeatedly ask for the newest archived preference.
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_articles_hidden_recency ON articles (fetched_at) WHERE hidden = 1',
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_pref_archive_archived_at ON user_preference_memory_archive(archived_at)',
  ).run();

  const row = db
    .prepare("SELECT value FROM app_settings WHERE key = 'setup_complete'")
    .get() as { value: string } | undefined;

  db.prepare(
    "INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES ('poll_interval_mins', '15', ?)",
  ).run(Date.now());
  db.prepare(
    "INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES ('article_open_mode', 'app', ?)",
  ).run(Date.now());
  db.prepare(
    "INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES ('hide_on_open', 'true', ?)",
  ).run(Date.now());
  db.prepare(
    "INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES ('state_lineage_id', ?, ?)",
  ).run(crypto.randomUUID(), Date.now());
  db.prepare(
    "INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES ('default_article_sort', 'ranked', ?)",
  ).run(Date.now());
  db.prepare(
    "INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES ('default_feed_filter', 'all', ?)",
  ).run(Date.now());
  db.prepare(
    "INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES ('auto_mark_read_days', '0', ?)",
  ).run(Date.now());

  initializedConnections.add(db);
  console.log('[db] Database initialized. First run:', !row);
}

/**
 * Run the one-time score rebuild after initialization. Kept injectable so the
 * database module remains usable by migrations and isolated test fixtures.
 */
export function runPendingRankingRepair(rebuild: () => number): number {
  const db = getDb();
  const pending = db
    .prepare(
      "SELECT value FROM app_settings WHERE key = 'ranking_rebuild_pending'",
    )
    .get() as { value: string } | undefined;
  if (pending?.value !== 'true') return 0;

  const repaired = rebuild();
  db.prepare(
    "UPDATE app_settings SET value = 'false', updated_at = ? WHERE key = 'ranking_rebuild_pending'",
  ).run(Date.now());
  console.log(
    `[db] Rebuilt heuristic and combined scores for ${repaired} articles.`,
  );
  return repaired;
}

export function ensureDatabaseInitialized(): void {
  const db = getDb();
  if (initializedConnections.has(db)) return;
  initializeDatabase();
}
