import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  getArticleTags,
  replaceArticleTags,
} from '#lib/server/article-tags.ts';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { ARTICLE_CRAWL_JOB_TYPE } from '#lib/server/feed/job-queue.ts';
import {
  importSavedArticles,
  parseCsvRows,
  parseSavedImportContent,
  SavedImportError,
} from '#lib/server/saved-import.ts';
import { SAVED_PAGES_SOURCE_TYPE } from '#lib/server/saved-pages.ts';
import {
  serializeSavedArticlesJson,
  serializeSavedArticlesNetscapeHtml,
  type SavedExportArticle,
} from '#lib/utils/saved-export.ts';

describe('Bulk saved reading list import (saved-import)', () => {
  let handle: TestDbHandle;

  beforeAll(() => {
    handle = createTestDb('feed-saved-import-');
  });

  afterAll(() => {
    handle.cleanup();
  });

  beforeEach(() => {
    handle.reset();
  });

  describe('RFC 4180 CSV parser', () => {
    it('parses quoted fields, escaped quotes, embedded commas, and embedded newlines', () => {
      const csv = [
        '\uFEFFurl,title,note,tags',
        '"https://example.com/a","Hello, ""World""","Line 1\nLine 2","tech, systems"',
        'https://example.com/b,Plain Title,,reading',
      ].join('\r\n');

      const rows = parseCsvRows(csv);
      expect(rows).toEqual([
        ['url', 'title', 'note', 'tags'],
        [
          'https://example.com/a',
          'Hello, "World"',
          'Line 1\nLine 2',
          'tech, systems',
        ],
        ['https://example.com/b', 'Plain Title', '', 'reading'],
      ]);
    });

    it('recognizes Pocket, Instapaper, Raindrop, and Readwise CSV header aliases', () => {
      const pocketCsv = [
        'title,url,time_added,tags,status',
        '"Distributed Consensus","https://example.com/consensus",1700000000,"systems|raft",archive',
        '"Unread Piece","https://example.com/unread",1700000500,"web",unread',
      ].join('\n');

      const parsedPocket = parseSavedImportContent(pocketCsv, 'pocket.csv');
      expect(parsedPocket.format).toBe('csv');
      expect(parsedPocket.items).toHaveLength(2);
      expect(parsedPocket.items[0]).toMatchObject({
        url: 'https://example.com/consensus',
        title: 'Distributed Consensus',
        savedAt: 1700000000 * 1000,
        tags: ['systems', 'raft'],
        read: true,
      });
      expect(parsedPocket.items[1]).toMatchObject({
        url: 'https://example.com/unread',
        read: false,
        tags: ['web'],
      });

      const raindropCsv = [
        'link,title,excerpt,note,folder,tags,created',
        '"https://example.com/rain","Rain Article","Short summary","My personal note","Research","ai, ml","2026-03-10T12:00:00Z"',
      ].join('\n');

      const parsedRaindrop = parseSavedImportContent(
        raindropCsv,
        'raindrop.csv',
      );
      expect(parsedRaindrop.format).toBe('csv');
      expect(parsedRaindrop.items[0]).toMatchObject({
        url: 'https://example.com/rain',
        title: 'Rain Article',
        summary: 'Short summary',
        note: 'My personal note',
        savedAt: Date.UTC(2026, 2, 10, 12, 0, 0),
        tags: ['ai', 'ml', 'Research'],
        read: false,
      });
    });

    it('rejects CSV files without a recognized url/link header column', () => {
      expect(() =>
        parseSavedImportContent('title,tags\nHello,tech\n', 'bad.csv'),
      ).toThrowError(SavedImportError);
    });
  });

  describe('Netscape Bookmark HTML parser & round-trip', () => {
    it('imports Netscape HTML exported by serializeSavedArticlesNetscapeHtml with titles, tags, notes, and saved_at', () => {
      const exportedArticles: SavedExportArticle[] = [
        {
          id: 'orig-1',
          title: 'Designing Data-Intensive <Apps>',
          url: 'https://example.com/ddia',
          feedTitle: 'Systems',
          author: 'Martin',
          publishedAt: null,
          savedAt: '2026-03-15T10:30:00.000Z',
          read: false,
          tags: ['Distributed', 'Databases'],
          note: 'Re-read chapter 9 & check consensus proofs.',
          highlights: [],
        },
        {
          id: 'orig-2',
          title: 'Compiler Notes',
          url: 'https://example.com/compilers',
          feedTitle: 'PL',
          author: '',
          publishedAt: null,
          savedAt: '2026-03-14T08:00:00.000Z',
          read: false,
          tags: ['Compilers'],
          note: '',
          highlights: [],
        },
      ];

      const html = serializeSavedArticlesNetscapeHtml(exportedArticles);
      const wake = vi.fn();
      const now = Date.UTC(2026, 3, 1);

      const result = importSavedArticles(html, {
        filename: 'saved-articles.html',
        db: handle.db,
        now,
        wake,
      });

      expect(result.format).toBe('netscape_html');
      expect(result.totalParsed).toBe(2);
      expect(result.imported).toBe(2);
      expect(result.alreadySaved).toBe(0);
      expect(result.skipped).toBe(0);
      expect(result.queuedCrawls).toBe(2);
      expect(wake).toHaveBeenCalledTimes(1);

      const rows = handle.db
        .prepare(
          `SELECT a.id, a.url, a.title, a.saved, a.saved_at, a.note, a.content,
                  f.source_type, f.enabled, f.hide_globally
           FROM articles a
           JOIN feeds f ON f.id = a.feed_id
           ORDER BY a.url ASC`,
        )
        .all() as Array<{
        id: string;
        url: string;
        title: string;
        saved: number;
        saved_at: number;
        note: string;
        content: string;
        source_type: string;
        enabled: number;
        hide_globally: number;
      }>;

      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        url: 'https://example.com/compilers',
        title: 'Compiler Notes',
        saved: 1,
        saved_at: Date.UTC(2026, 2, 14, 8, 0, 0),
        note: '',
        content: '',
        source_type: SAVED_PAGES_SOURCE_TYPE,
        enabled: 0,
        hide_globally: 1,
      });
      expect(rows[1]).toMatchObject({
        url: 'https://example.com/ddia',
        title: 'Designing Data-Intensive <Apps>',
        saved: 1,
        saved_at: Date.UTC(2026, 2, 15, 10, 30, 0),
        note: 'Re-read chapter 9 & check consensus proofs.',
      });
      expect(getArticleTags(rows[1].id, handle.db)).toEqual([
        'Distributed',
        'Databases',
      ]);

      // Verify background article_crawl jobs were queued with force: true.
      const jobs = handle.db
        .prepare(
          `SELECT status, payload FROM jobs WHERE type = ? ORDER BY created_at ASC`,
        )
        .all(ARTICLE_CRAWL_JOB_TYPE) as Array<{
        status: string;
        payload: string;
      }>;
      expect(jobs).toHaveLength(2);
      for (const job of jobs) {
        expect(job.status).toBe('queued');
        const payload = JSON.parse(job.payload) as {
          articleId: string;
          force?: boolean;
        };
        expect(payload.force).toBe(true);
      }
    });
  });

  describe('Feed Me Maybe Saved JSON round-trip & deduplication', () => {
    it('restores saved items, read state, notes, and tags without creating duplicates on repeated uploads', () => {
      const exported: SavedExportArticle[] = [
        {
          id: 'saved-1',
          title: 'JSON Restored Article',
          url: 'https://example.com/restored',
          feedTitle: 'Tech',
          author: 'Ada Lovelace',
          publishedAt: '2026-02-01T00:00:00.000Z',
          savedAt: '2026-03-01T12:00:00.000Z',
          read: true,
          tags: ['History', 'Computing'],
          note: 'Important historical note',
          highlights: [],
        },
      ];

      const json = serializeSavedArticlesJson(exported);
      const wake = vi.fn();

      const first = importSavedArticles(json, {
        filename: 'saved-articles.json',
        db: handle.db,
        now: Date.UTC(2026, 3, 1),
        wake,
      });

      expect(first.format).toBe('saved_json');
      expect(first.imported).toBe(1);
      expect(first.alreadySaved).toBe(0);
      expect(first.queuedCrawls).toBe(1);

      const row = handle.db
        .prepare(
          `SELECT id, title, author, read, read_at, saved, saved_at, published_at, note
           FROM articles WHERE url = ?`,
        )
        .get('https://example.com/restored') as {
        id: string;
        title: string;
        author: string;
        read: number;
        read_at: number | null;
        saved: number;
        saved_at: number;
        published_at: number;
        note: string;
      };

      expect(row).toMatchObject({
        title: 'JSON Restored Article',
        author: 'Ada Lovelace',
        read: 1,
        read_at: Date.UTC(2026, 2, 1, 12, 0, 0),
        saved: 1,
        saved_at: Date.UTC(2026, 2, 1, 12, 0, 0),
        published_at: Date.UTC(2026, 1, 1, 0, 0, 0),
        note: 'Important historical note',
      });
      expect(getArticleTags(row.id, handle.db)).toEqual([
        'History',
        'Computing',
      ]);

      // Second upload of the exact same JSON must not create duplicates.
      const second = importSavedArticles(json, {
        filename: 'saved-articles.json',
        db: handle.db,
        now: Date.UTC(2026, 3, 2),
        wake,
      });

      expect(second.imported).toBe(0);
      expect(second.alreadySaved).toBe(1);
      expect(second.queuedCrawls).toBe(0);

      const countRow = handle.db
        .prepare('SELECT COUNT(*) AS count FROM articles')
        .get() as { count: number };
      expect(countRow.count).toBe(1);
      expect(getArticleTags(row.id, handle.db)).toEqual([
        'History',
        'Computing',
      ]);
    });

    it('rejects Saved JSON with unsupported schemaVersion', () => {
      const badJson = JSON.stringify({
        schemaVersion: 99,
        exportedAt: '2026-03-01T00:00:00.000Z',
        count: 0,
        articles: [],
      });

      expect(() =>
        importSavedArticles(badJson, { db: handle.db }),
      ).toThrowError(SavedImportError);
    });
  });

  describe('Deduplication, tag merging, and SSRF validation', () => {
    it('marks matched unsaved feed articles as saved, merges tags without duplicates, and preserves missing notes', () => {
      const feedId = insertTestFeed(handle.db, {
        id: 'rss-feed-1',
        title: 'Engineering Blog',
        url: 'https://eng.example/rss',
      });
      const existingUnsavedId = insertTestArticle(handle.db, {
        id: 'art-unsaved-1',
        feedId,
        title: 'Existing Unsaved Post',
        url: 'https://eng.example/post-1',
        saved: false,
      });
      const seedNow = Date.UTC(2026, 3, 1);
      replaceArticleTags(
        existingUnsavedId,
        ['ExistingTag'],
        handle.db,
        seedNow,
      );

      const existingSavedId = insertTestArticle(handle.db, {
        id: 'art-saved-1',
        feedId,
        title: 'Existing Saved Post',
        url: 'https://eng.example/post-2',
        saved: true,
      });
      handle.db
        .prepare('UPDATE articles SET note = ? WHERE id = ?')
        .run('Keep my existing note', existingSavedId);
      replaceArticleTags(existingSavedId, ['KeepTag'], handle.db, seedNow);

      const csv = [
        'url,title,tags,note',
        // Matches unsaved article via tracking-param canonical URL
        '"https://eng.example/post-1?utm_source=pocket","Post 1","existingtag, NewTag","Added missing note"',
        // Matches already-saved article -> should NOT overwrite existing note, SHOULD merge new tag
        '"https://eng.example/post-2/","Post 2","keeptag, MergedTag","Attempted overwrite"',
        // Intra-batch duplicate of a brand new URL -> single row, tags merged
        '"https://new.example/article","New Article","TagA",""',
        '"https://new.example/article?utm_medium=email","New Article Dup","taga, TagB","Note from dup"',
      ].join('\n');

      const result = importSavedArticles(csv, {
        db: handle.db,
        now: Date.UTC(2026, 3, 5),
      });

      expect(result.totalParsed).toBe(4);
      expect(result.imported).toBe(2); // 1 unsaved marked saved + 1 newly inserted
      expect(result.alreadySaved).toBe(2); // 1 already saved + 1 intra-batch duplicate
      expect(result.skipped).toBe(0);
      expect(result.queuedCrawls).toBe(1); // only the newly inserted stub row

      const unsavedRow = handle.db
        .prepare('SELECT saved, note FROM articles WHERE id = ?')
        .get(existingUnsavedId) as { saved: number; note: string };
      expect(unsavedRow.saved).toBe(1);
      expect(unsavedRow.note).toBe('Added missing note');
      expect(getArticleTags(existingUnsavedId, handle.db)).toEqual([
        'ExistingTag',
        'NewTag',
      ]);

      const savedRow = handle.db
        .prepare('SELECT saved, note FROM articles WHERE id = ?')
        .get(existingSavedId) as { saved: number; note: string };
      expect(savedRow.saved).toBe(1);
      expect(savedRow.note).toBe('Keep my existing note');
      expect(getArticleTags(existingSavedId, handle.db)).toEqual([
        'KeepTag',
        'MergedTag',
      ]);

      const newRows = handle.db
        .prepare('SELECT id, note FROM articles WHERE url = ?')
        .all('https://new.example/article') as Array<{
        id: string;
        note: string;
      }>;
      expect(newRows).toHaveLength(1);
      expect(newRows[0].note).toBe('Note from dup');
      expect(getArticleTags(newRows[0].id, handle.db)).toEqual([
        'TagA',
        'TagB',
      ]);
    });

    it('skips private-network and malformed URLs without failing valid entries', () => {
      const csv = [
        'url,title',
        'http://127.0.0.1/internal,Localhost',
        'http://192.168.1.10/router,Private IP',
        'javascript:alert(1),XSS',
        'not-a-valid-url,Broken',
        'https://valid.example/good,Valid Article',
      ].join('\n');

      const result = importSavedArticles(csv, {
        db: handle.db,
        now: Date.UTC(2026, 3, 5),
      });

      expect(result.totalParsed).toBe(5);
      expect(result.imported).toBe(1);
      expect(result.skipped).toBe(4);
      expect(result.skippedItems).toHaveLength(4);
      expect(result.skippedItems[0].reason).toContain('Private or local');
      expect(result.skippedItems[1].reason).toContain('Private or local');

      const rows = handle.db
        .prepare('SELECT url FROM articles')
        .all() as Array<{ url: string }>;
      expect(rows).toEqual([{ url: 'https://valid.example/good' }]);
    });

    it('enforces upload byte size limit and per-request item cap', () => {
      expect(() =>
        importSavedArticles('url\nhttps://example.com/1\n', {
          db: handle.db,
          maxBytes: 10,
        }),
      ).toThrowError(SavedImportError);

      expect(() =>
        importSavedArticles(
          'url\nhttps://example.com/1\nhttps://example.com/2\nhttps://example.com/3\n',
          {
            db: handle.db,
            maxItems: 2,
          },
        ),
      ).toThrowError(SavedImportError);
    });
  });
});
