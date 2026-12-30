import { expect, it } from 'vitest';
import { createTestDb, insertTestArticle, insertTestFeed } from './test-db';
import { runVersionedMigrations } from './migrate';
import { applySettingsMutation } from '../settings';

it('retires pending and completed external ranking while keeping reader choices and unrelated work', () => {
  const handle = createTestDb();
  try {
    const { db } = handle;
    const feedId = insertTestFeed(db);
    insertTestArticle(db, {
      feedId,
      id: 'saved',
      saved: true,
      heuristicScore: 42,
      jevScore: 0.95,
      combinedScore: 80,
    });
    db.exec(`
      DELETE FROM schema_migrations WHERE version=269;
      INSERT INTO jobs(id,type,status,payload,created_at) VALUES
        ('old','jev_process','processing','{}',1),
        ('other','feed_fetch','queued','{}',1);
      INSERT INTO app_settings(key,value,updated_at) VALUES
        ('ranking_provider','subq',1),('provider_cooldown_jev_process','200',1);
      INSERT INTO ranking_refresh_queue(article_id,requested_revision,not_before,created_at)
        VALUES ('saved',7,1,1);
    `);
    runVersionedMigrations();
    runVersionedMigrations();
    expect(db.prepare('SELECT id FROM jobs').pluck().all()).toEqual(['other']);
    expect(
      db
        .prepare(
          "SELECT saved,heuristic_score,jev_score,combined_score FROM articles WHERE id='saved'",
        )
        .get(),
    ).toEqual({
      saved: 1,
      heuristic_score: 42,
      jev_score: null,
      combined_score: null,
    });
    expect(
      db.prepare('SELECT 1 FROM ranking_refresh_queue').get(),
    ).toBeUndefined();
    expect(applySettingsMutation('ranking_provider', 'jev').success).toBe(
      false,
    );
    expect(
      db
        .prepare(
          "SELECT key FROM app_settings WHERE key IN ('ranking_provider','provider_cooldown_jev_process')",
        )
        .all(),
    ).toEqual([]);
  } finally {
    handle.cleanup();
  }
});
