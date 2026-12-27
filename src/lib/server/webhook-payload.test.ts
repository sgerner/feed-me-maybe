import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  buildArticleWebhookPayload,
  buildArticleWebhookPayloadsBatch,
} from '#lib/server/webhook-payload.ts';

describe('article webhook payloads', () => {
  it('never include the private reader note', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE feeds (id TEXT, title TEXT, url TEXT, site_url TEXT, category TEXT);
      CREATE TABLE articles (id TEXT, feed_id TEXT, title TEXT, note TEXT, note_updated_at TEXT);
      INSERT INTO articles VALUES ('a', 'f', 'Title', 'private', '2026-05-10T00:00:00.000Z');
    `);

    const payloads = [
      buildArticleWebhookPayload('a', db),
      buildArticleWebhookPayloadsBatch(['a'], db).get('a'),
    ];

    for (const payload of payloads) {
      expect(payload?.article.title).toBe('Title');
      expect(payload?.article).not.toHaveProperty('note');
      expect(payload?.article).not.toHaveProperty('note_updated_at');
      expect(JSON.stringify(payload)).not.toContain('private');
    }
    db.close();
  });
});
