import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('./poller', () => ({ wakePoller: vi.fn() }));

import { getDb } from './db';
import { createTestDb, type TestDbHandle } from './db/test-db';
import { importOpml } from './opml';

let testDb: TestDbHandle;

beforeAll(() => {
  testDb = createTestDb('feed-me-maybe-opml-timing-');
});

afterAll(() => {
  testDb.cleanup();
});

const elapsedMsSince = (startNs: bigint): number =>
  Number(process.hrtime.bigint() - startNs) / 1_000_000;

describe('importOpml scale and WAL writer contention', () => {
  it('completes 150-feed css_selector and 200-feed remove_selector imports under 500 ms with zero SQLITE_BUSY errors during concurrent reader triage writes on 200 feeds, 20k articles, and 30k jobs', async () => {
    const db = getDb();
    testDb.reset();
    // Use realistic NORMAL synchronous mode so WAL locking mirrors production
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');

    try {
      const now = Date.now();
      db.transaction(() => {
        const insFeed = db.prepare(
          `INSERT INTO feeds (
            id, url, title, custom_title, category, enabled, use_proxy, fetch_full_text, css_selector, remove_selector, created_at, updated_at
          ) VALUES (?, ?, ?, 1, 'Bench', 1, 0, 1, 'article', '', ?, ?)`,
        );
        const insArticle = db.prepare(
          `INSERT INTO articles (
            id, feed_id, url, title, summary, content, body_origin, read, saved, hidden, published_at, fetched_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'Stub', '<p>Stub body</p>', 'summary', ?, 0, 0, ?, ?, ?, ?)`,
        );
        const insJob = db.prepare(
          `INSERT INTO jobs (
            id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, completed_at, created_at
          ) VALUES (?, ?, ?, ?, '{"upgraded":true}', '', 1, 2, ?, ?, ?)`,
        );

        let jobSeq = 0;
        for (let f = 0; f < 200; f++) {
          const feedId = `scale-feed-${f}`;
          insFeed.run(
            feedId,
            `https://scale-${f}.example/rss.xml`,
            `Scale Feed ${f}`,
            now,
            now,
          );
          for (let a = 0; a < 100; a++) {
            const artId = `scale-art-${f}-${a}`;
            const ts = now - a * 1000;
            const read = a < 30 ? 0 : 1;
            insArticle.run(
              artId,
              feedId,
              `https://scale-${f}.example/items/${a}`,
              `Item ${f}-${a}`,
              read,
              ts,
              ts,
              ts,
              ts,
            );
            // 150 jobs per feed => 30,000 jobs total
            if (a < 100) {
              insJob.run(
                `scale-job-${jobSeq++}`,
                'article_crawl',
                a < 30 ? 'failed' : 'completed',
                JSON.stringify({
                  articleId: artId,
                  feedId,
                  cssSelector: 'article',
                  useProxy: false,
                }),
                ts - 700_000,
                ts - 700_000,
                ts - 700_000,
              );
            }
            if (a < 50) {
              insJob.run(
                `scale-job-${jobSeq++}`,
                'ai_process',
                'completed',
                JSON.stringify({ articleId: artId, feedId }),
                ts - 500_000,
                ts - 500_000,
                ts - 500_000,
              );
            }
          }
        }
      })();
      db.exec('ANALYZE');

      const buildSelectorOpml = (
        count: number,
        attrName: 'fmmCssSelector' | 'fmmRemoveSelector',
        attrValue: string,
      ) => {
        const lines: string[] = [];
        for (let f = 0; f < count; f++) {
          lines.push(
            `<outline text="Scale Feed ${f}" type="rss" xmlUrl="https://scale-${f}.example/rss.xml" category="Bench" fmmEnabled="true" fmmFetchFullText="true" ${attrName}="${attrValue}" fmmCustomTitle="true" />`,
          );
        }
        return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0"><body>\n${lines.join('\n')}\n</body></opml>`;
      };

      // Launch concurrent reader triage writer on a separate SQLite connection
      const workerCode = `
        const { parentPort, workerData } = require('node:worker_threads');
        const Database = require('better-sqlite3');
        const wdb = new Database(workerData.dbPath);
        wdb.pragma('journal_mode = WAL');
        wdb.pragma('synchronous = NORMAL');
        wdb.pragma('busy_timeout = 5000');
        const markReadStmt = wdb.prepare('UPDATE articles SET read = ?, updated_at = ? WHERE id = ?');
        let writes = 0;
        let busyErrors = 0;
        let otherErrors = [];
        let stop = false;
        parentPort.on('message', (msg) => {
          if (msg === 'stop') stop = true;
        });
        function step() {
          if (stop) {
            wdb.close();
            parentPort.postMessage({ writes, busyErrors, otherErrors });
            return;
          }
          try {
            const f = writes % 200;
            const a = 50 + (writes % 40);
            markReadStmt.run(writes % 2, Date.now(), 'scale-art-' + f + '-' + a);
            writes += 1;
          } catch (err) {
            if (err && String(err.code || err.message).includes('SQLITE_BUSY')) {
              busyErrors += 1;
            } else {
              otherErrors.push(String(err));
            }
          }
          setImmediate(step);
        }
        parentPort.postMessage('ready');
        step();
      `;

      const worker = new Worker(workerCode, {
        eval: true,
        workerData: { dbPath: testDb.dbPath },
      });
      await new Promise<void>((resolve, reject) => {
        worker.once('message', (msg) => {
          if (msg === 'ready') resolve();
        });
        worker.once('error', reject);
      });

      const cssDurations: number[] = [];
      const removeDurations: number[] = [];
      try {
        for (let iter = 0; iter < 3; iter++) {
          const cssXml = buildSelectorOpml(
            150,
            'fmmCssSelector',
            `article.body-v${iter}`,
          );
          const t0 = process.hrtime.bigint();
          const cssRes = importOpml(cssXml);
          cssDurations.push(elapsedMsSince(t0));
          expect(cssRes.updated).toBe(150);
          expect(cssRes.errors).toEqual([]);
          // Let concurrent triage worker interleave writes between imports
          await new Promise((r) => setTimeout(r, 15));

          const remXml = buildSelectorOpml(
            200,
            'fmmRemoveSelector',
            `.promo-v${iter}`,
          );
          const t1 = process.hrtime.bigint();
          const remRes = importOpml(remXml);
          removeDurations.push(elapsedMsSince(t1));
          expect(remRes.updated).toBe(200);
          expect(remRes.errors).toEqual([]);
          await new Promise((r) => setTimeout(r, 15));
        }
      } finally {
        worker.postMessage('stop');
      }

      const workerStats = await new Promise<{
        writes: number;
        busyErrors: number;
        otherErrors: string[];
      }>((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
      });

      const median = (arr: number[]) =>
        [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)];
      const cssP50 = median(cssDurations);
      const removeP50 = median(removeDurations);

      expect(workerStats.writes).toBeGreaterThan(0);
      expect(workerStats.busyErrors).toBe(0);
      expect(workerStats.otherErrors).toEqual([]);
      expect(cssP50).toBeLessThan(500);
      expect(removeP50).toBeLessThan(500);
    } finally {
      db.pragma('synchronous = OFF');
      testDb.reset();
    }
  });
});
