import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

function elapsedMsSince(startNs: bigint): number {
  return Number(process.hrtime.bigint() - startNs) / 1_000_000;
}

describe('offline digest snapshot hydration scaling', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-digest-offline-timing-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('finishes getCachedOfflineDigests(8) in under 50 ms at 20,000 articles', async () => {
    const {
      WEEKLY_DIGEST_LIMIT,
      getCachedOfflineDigests,
      getWeeklyDigestArticles,
    } = await import('./digest.ts');

    const db = testDb.db;
    const now = Date.UTC(2026, 11, 5, 12, 0, 0);
    const dayMs = 24 * 60 * 60 * 1000;

    for (let f = 1; f <= 20; f += 1) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
      ).run(
        `feed-scale-${f}`,
        `https://scale-${f}.example.com/rss`,
        `Scale Feed ${f}`,
        f <= 10 ? 'Engineering' : 'Science',
        now,
        now,
      );
    }

    const overflowHtmlBody = `<article><p>${'Detailed publisher body paragraph spanning overflow pages in SQLite. '.repeat(90)}</p></article>`;
    const insertArticle = db.prepare(
      `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, published_at, fetched_at,
          read, saved, hidden, thumbs_down, rejected, heuristic_score, combined_score,
          categories, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, '["scale"]', ?, ?)`,
    );

    const adjectives = [
      'Acoustic',
      'Adaptive',
      'Autonomous',
      'Ballistic',
      'Bifocal',
      'Catalytic',
      'Coherent',
      'Cryogenic',
      'Deterministic',
      'Dielectric',
      'Distributed',
      'Elliptic',
      'Empirical',
      'Ephemeris',
      'Federated',
      'Galvanic',
      'Geodesic',
      'Harmonic',
      'Hydraulic',
      'Isotropic',
      'Kinetic',
      'Laminar',
      'Magnetic',
      'Modular',
      'Monotonic',
      'Optical',
      'Orbital',
      'Photonic',
      'Planetary',
      'Pneumatic',
      'Polymeric',
    ];
    const domains = [
      'allocator',
      'aperture',
      'backplane',
      'barometer',
      'busbar',
      'capacitor',
      'cathode',
      'chronometer',
      'collimator',
      'compiler',
      'cryostat',
      'dosimeter',
      'electrolyte',
      'encoder',
      'flywheel',
      'gimbal',
      'gyroscope',
      'heatsink',
      'hologram',
      'inductor',
      'interferometer',
      'isolator',
      'magnetometer',
      'manifold',
      'oscillator',
      'polarizer',
      'resonator',
      'scheduler',
      'spectrometer',
      'transducer',
      'waveguide',
    ];
    const actions = [
      'alignment',
      'audit',
      'benchmark',
      'calibration',
      'characterization',
      'compression',
      'diagnostics',
      'fabrication',
      'forecasting',
      'geometry',
      'indexing',
      'inspection',
      'instrumentation',
      'inversion',
      'isolation',
      'kinematics',
      'migration',
      'modeling',
      'navigation',
      'optimization',
      'partitioning',
      'profiling',
      'propulsion',
      'quantization',
      'reconciliation',
      'replication',
      'routing',
      'sampling',
      'stabilization',
      'synthesis',
      'telemetry',
      'verification',
      'validation',
    ];

    db.transaction(() => {
      for (let i = 0; i < 20_000; i += 1) {
        const id = `scale-art-${String(i).padStart(5, '0')}`;
        const feedId = `feed-scale-${(i % 20) + 1}`;
        // Spread across 35 days so 1d, 3d, 7d, 14d, 30d windows contain realistic multi-thousand snapshots
        const publishedAt = now - Math.floor((i / 20_000) * 35 * dayMs);
        const score = 95 - (i % 70) * 0.8;
        const w1 = adjectives[i % adjectives.length]!;
        const w2 = domains[Math.floor(i / adjectives.length) % domains.length]!;
        const w3 = actions[(i * 7 + 3) % actions.length]!;
        const w4 = domains[(i * 13 + 11) % domains.length]!;
        insertArticle.run(
          id,
          feedId,
          `guid-${id}`,
          `https://${feedId}.example.com/${id}`,
          `${w1} ${w2} ${w3} ${w4} rev${100 + (i % 899)}`,
          `Concise feed summary for scale article ${i}.`,
          overflowHtmlBody,
          publishedAt,
          publishedAt,
          i % 5 === 0 ? 1 : 0,
          i % 40 === 0 ? 1 : 0,
          0,
          score,
          score,
          now,
          now,
        );
      }
    })();

    // Populate 8 cached and historical briefings across windows and scopes
    await getWeeklyDigestArticles({ now, windowDays: 1, forceRefresh: true });
    await getWeeklyDigestArticles({ now, windowDays: 3, forceRefresh: true });
    await getWeeklyDigestArticles({ now, windowDays: 7, forceRefresh: true });
    await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      category: 'Engineering',
      forceRefresh: true,
    });
    await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      category: 'Science',
      forceRefresh: true,
    });
    await getWeeklyDigestArticles({
      now: now + 1_000,
      windowDays: 1,
      forceRefresh: true,
    });
    await getWeeklyDigestArticles({
      now: now + 2_000,
      windowDays: 3,
      forceRefresh: true,
    });
    await getWeeklyDigestArticles({
      now: now + 3_000,
      windowDays: 7,
      forceRefresh: true,
    });

    // Warm V8 / SQLite page cache once, then measure median of 5 runs
    const warmStart = process.hrtime.bigint();
    const warm = getCachedOfflineDigests(8);
    const coldMs = elapsedMsSince(warmStart);
    expect(warm).toHaveLength(8);

    const samples: number[] = [];
    let digests = warm;
    for (let run = 0; run < 5; run += 1) {
      const start = process.hrtime.bigint();
      digests = getCachedOfflineDigests(8);
      samples.push(elapsedMsSince(start));
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)]!;
    console.info(
      `[benchmark] getCachedOfflineDigests(8) @ 20,000 articles: cold=${coldMs.toFixed(2)}ms median=${medianMs.toFixed(2)}ms samples=[${samples.map((s) => s.toFixed(2)).join(', ')}]`,
    );

    expect(digests).toHaveLength(8);
    for (const digest of digests) {
      const payload = digest.payload as {
        totalArticles: number;
        allArticles: unknown[];
      };
      expect(payload.totalArticles).toBeGreaterThan(WEEKLY_DIGEST_LIMIT);
      expect(payload.allArticles.length).toBeLessThanOrEqual(
        WEEKLY_DIGEST_LIMIT + 25,
      );
    }
    expect(medianMs).toBeLessThan(50);
  }, 60_000);
});
