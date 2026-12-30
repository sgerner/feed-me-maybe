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
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from './db/test-db';
import {
  buildReadingInterests,
  nextReadingInterestExpiry,
  readingInterestAdjustment,
  withReadingInterestSnapshot,
} from './reading-interests';
import { applyArticleState, undoArticleState } from './article-state';
import {
  applyPreferenceModelToArticles,
  reconcileFeedArticlesPreferences,
  calculateHeuristicScore,
  calculateHeuristicScoresForArticles,
  getPreferenceStateForArticle,
  updateHeuristicScores,
} from './preferences';
import { refreshRankingAfterGlobalProfileMutation } from './ranking-freshness';
import { applySettingsMutation } from './settings';
import { withScoreHistorySuppressed } from './score-history';

vi.mock('#lib/server/poller.ts', () => ({ wakePoller: vi.fn() }));

const now = Date.UTC(2026, 10, 21, 12);
const day = 86400000;
let library: TestDbHandle;
let feedId: string;
let seq = 0;

function article(
  id: string,
  title: string,
  summary = '',
  categories: string[] = [],
) {
  return insertTestArticle(library.db, {
    id,
    feedId,
    title,
    summary,
    categories: JSON.stringify(categories),
    now: now - 2 * day,
  });
}

function log(
  id: string,
  type = 'open',
  meta: Record<string, unknown> = {},
  at = now - 1000,
) {
  library.db
    .prepare(
      `INSERT INTO user_interactions (id,article_id,interaction_type,timestamp,metadata)
      VALUES (?,?,?,?,?)`,
    )
    .run(
      String(++seq),
      id,
      type,
      at,
      JSON.stringify({ preference_deltas: [], ...meta }),
    );
}

function preferenceId(label: string): string {
  const id = library.db
    .prepare('SELECT id FROM user_preference_memory WHERE label = ?')
    .pluck()
    .get(label);
  expect(id).toBeTruthy();
  return String(id);
}

function mutate(key: string) {
  expect(applySettingsMutation(key, 'true').success).toBe(true);
}

function score(
  title: string,
  summary = '',
  categories: string[] = [],
  time = now,
) {
  const profile = buildReadingInterests(library.db, time);
  return readingInterestAdjustment(
    {
      id: 'candidate',
      story_key: 'id:candidate',
      title,
      summary,
      categories: JSON.stringify(categories),
    },
    profile,
  );
}

beforeAll(() => {
  library = createTestDb('reading-interests-');
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
  library.cleanup();
});
beforeEach(() => {
  vi.setSystemTime(now);
  library.reset();
  feedId = insertTestFeed(library.db, { now: now - 3 * day });
  for (let i = 0; i < 12; i++)
    article('background' + i, 'Daily bulletin on transport');
  article('a', 'Daily telescope mirror', 'galaxy optics', ['Science']);
  article('b', 'Daily telescope repair', 'galaxy lens', ['Science']);
  article('c', 'Daily telescope upgrade', 'galaxy camera', ['Science']);
});

describe('reader-specific interest relative to subscription volume', () => {
  it('rewards selective recurring terms across title, lead and topics without treating a missed story as a dislike', () => {
    for (const id of ['a', 'b', 'c']) log(id);
    expect(score('Daily bulletin')).toBe(0);
    expect(score('Never encountered')).toBe(0);
    expect(score('Telescope')).toBeGreaterThan(score('', 'Telescope'));
    expect(score('', 'Telescope')).toBeGreaterThan(0);
    expect(score('Galaxy')).toBeGreaterThan(0);
    expect(score('', '', ['science'])).toBeGreaterThan(0);
    expect(score('telescope telescope', 'telescope')).toEqual(
      score('telescope'),
    );
    expect(score('telescope', '', [], now + 45 * day)).toBeLessThan(
      score('telescope'),
    );
    expect(score('telescope', '', [], now + 91 * day)).toBe(0);
    expect(
      readingInterestAdjustment(
        {
          id: 'a',
          story_key: 'id:a',
          title: 'Telescope',
          summary: '',
          categories: '',
        },
        buildReadingInterests(library.db, now),
      ),
    ).toBe(0);
  });

  it('counts syndicated copies as one story in choices and background', () => {
    const db = library.db;
    db.prepare(
      "UPDATE articles SET url = 'https://news.example/Story?utm_source=feed' WHERE id = 'a'",
    ).run();
    db.prepare(
      "UPDATE articles SET external_url = 'https://news.example/Story#comments' WHERE id IN ('b', 'c')",
    ).run();
    for (const id of ['a', 'b', 'c']) log(id);
    expect(buildReadingInterests(db, now)).toBeNull();

    // Distinct paths and significant query values must not collapse.
    db.prepare(
      "UPDATE articles SET external_url = 'https://news.example/Story?edition=2' WHERE id = 'b'",
    ).run();
    db.prepare(
      "UPDATE articles SET external_url = 'https://news.example/story' WHERE id = 'c'",
    ).run();
    const before = score('Telescope');
    expect(before).toBeGreaterThan(0);
    for (let i = 0; i < 10; i++) {
      const id = article(
        'copy' + i,
        'Daily telescope mirror',
        'galaxy optics',
        ['Science'],
      );
      db.prepare(
        "UPDATE articles SET external_url = 'https://news.example/Story?ref=feed' WHERE id = ?",
      ).run(id);
    }
    expect(score('Telescope')).toBe(before);

    // Even an out-of-sample copy must not be boosted by its own evidence.
    const outside = article('outside', 'Telescope');
    db.prepare(
      "UPDATE articles SET external_url = 'https://news.example/Story', fetched_at = ? WHERE id = ?",
    ).run(now + 1, outside);
    expect(
      readingInterestAdjustment(
        {
          id: outside,
          story_key: 'url:https://news.example/Story',
          title: 'Telescope',
          summary: '',
          categories: '',
        },
        buildReadingInterests(db, now),
      ),
    ).toBe(0);
    expect(calculateHeuristicScore(outside)).toBe(50);
    expect(calculateHeuristicScoresForArticles([outside]).get(outside)).toBe(
      50,
    );
    reconcileFeedArticlesPreferences([feedId], { now, db });
    expect(
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
        .pluck()
        .get(outside),
    ).toBe(50);
  });

  it('scores a large resumed feed in bounded batches with one profile and score watermark', () => {
    const db = library.db;
    for (const id of ['a', 'b', 'c']) log(id);
    const other = insertTestFeed(db, { now });
    insertTestArticle(db, { id: 'other', feedId: other, now });
    db.transaction(() => {
      for (let i = 0; i < 900; i++) {
        insertTestArticle(db, {
          id: 'resumed-' + i,
          feedId,
          title: i % 4 ? 'Another bulletin' : 'Telescope observations',
          saved: i % 31 === 0,
          hidden: i % 31 === 0,
          read: i % 17 === 0,
          now: now - 2 * day,
          content: 'Article '.repeat(500),
        });
      }
    })();
    const ids = db
      .prepare('SELECT id FROM articles WHERE feed_id=? ORDER BY id')
      .pluck()
      .all(feedId) as string[];
    const expected = calculateHeuristicScoresForArticles(ids, { db, now });
    const prepare = db.prepare.bind(db);
    const queries: string[] = [];
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      queries.push(sql);
      return prepare(sql);
    }) as typeof db.prepare);
    try {
      const result = db.transaction(() =>
        reconcileFeedArticlesPreferences([feedId, feedId], { now, db }),
      )();
      expect(result).toEqual({
        reconciledCount: ids.length,
        hiddenIds: new Set(),
      });
    } finally {
      spy.mockRestore();
    }
    // Cold preference memory still has an active reading-interest profile.
    // Don't fetch body excerpts or prepare feature lookups for it.
    expect(
      queries.some((sql) => sql.includes('substr(a.content, 1, 8000)')),
    ).toBe(false);
    expect(queries.some((sql) => sql.includes('WHERE (type, label) IN'))).toBe(
      false,
    );
    const loads = queries.filter(
      (sql) =>
        sql.includes('AS effective_score') && sql.includes('FROM articles a'),
    );
    expect(loads.length).toBeGreaterThan(1);
    for (const sql of loads) {
      expect(sql).toMatch(/WHERE a\.id IN \(\?/);
      expect(sql.split('?').length - 1).toBeLessThanOrEqual(400);
    }
    expect(
      queries.filter((sql) => sql.includes('WITH recent AS MATERIALIZED')),
    ).toHaveLength(1);
    const actual = db
      .prepare('SELECT id, heuristic_score FROM articles WHERE feed_id=?')
      .raw()
      .all(feedId) as [string, number][];
    expect(new Map(actual)).toEqual(expected);
    expect(
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id=?')
        .pluck()
        .get('other'),
    ).toBe(0);
    expect(
      db
        .prepare(
          'SELECT count(*) AS n, count(DISTINCT base_watermark) AS marks FROM article_score_history',
        )
        .get(),
    ).toEqual({ n: ids.length, marks: 1 });
  });

  it('writes each group of 400 before loading the next, sharing one profile and history watermark', () => {
    const db = library.db;
    for (const id of ['a', 'b', 'c']) log(id);
    db.prepare(
      `INSERT INTO user_preference_memory
        (id,type,label,polarity,strength,raw_mass,evidence_count,last_reinforced,created_at)
       VALUES ('tutorial','content_type','content_type:tutorial','positive',0.5,0.5,1,?,?)`,
    ).run(now, now);
    const ids = db.transaction(() =>
      Array.from({ length: 801 }, (_, i) =>
        insertTestArticle(db, {
          feedId,
          id: 'batch-' + i,
          title: 'Telescope observations ' + i,
          content: i % 2 ? 'Cloud formations' : 'A tutorial on mirror design',
          read: i % 3 === 0,
          saved: i % 7 === 0,
          jevScore: i % 5 === 0 ? 0.7 : null,
          now,
        }),
      ),
    )();
    const expected = calculateHeuristicScoresForArticles(ids, { db, now });
    const prepare = db.prepare.bind(db);
    const queries: string[] = [];
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      queries.push(sql);
      return prepare(sql);
    }) as typeof db.prepare);
    try {
      updateHeuristicScores([...ids, ids[0], ''], { now, db });
    } finally {
      spy.mockRestore();
    }
    // A small set of preferences is resolved once, not looked up per batch.
    expect(queries.some((sql) => sql.includes('WHERE (type, label) IN'))).toBe(
      false,
    );
    const steps = queries.flatMap((sql) =>
      sql.includes('substr(a.content, 1, 8000)')
        ? ['load']
        : sql.includes('WITH scores(')
          ? ['write']
          : [],
    );
    expect(steps).toEqual([
      'load',
      'write',
      'write',
      'load',
      'write',
      'write',
      'load',
      'write',
    ]);
    expect(
      queries.filter((sql) => sql.includes('WITH recent AS MATERIALIZED')),
    ).toHaveLength(1);
    expect(
      new Map(
        db
          .prepare(
            "SELECT id, heuristic_score FROM articles WHERE id LIKE 'batch-%'",
          )
          .raw()
          .all() as [string, number][],
      ),
    ).toEqual(expected);
    expect(
      db
        .prepare(
          'SELECT count(*) AS n, count(DISTINCT base_watermark) AS marks FROM article_score_history',
        )
        .get(),
    ).toEqual({ n: 801, marks: 1 });

    // The single trailing row also honors the no-op update guard.
    db.exec(`CREATE TEMP TRIGGER reject_tail BEFORE UPDATE OF heuristic_score ON articles
      WHEN NEW.id = 'batch-800' BEGIN SELECT RAISE(ABORT, 'unexpected tail update'); END`);
    try {
      updateHeuristicScores(ids, { db, now, skipUnchanged: true });
      db.prepare(
        "UPDATE articles SET saved=1-saved WHERE id IN ('batch-0','batch-800')",
      ).run();
      const before = db
        .prepare("SELECT heuristic_score FROM articles WHERE id = 'batch-0'")
        .pluck()
        .get();
      expect(() => updateHeuristicScores(ids, { db, now })).toThrow(
        'unexpected tail update',
      );
      expect(
        db
          .prepare("SELECT heuristic_score FROM articles WHERE id = 'batch-0'")
          .pluck()
          .get(),
      ).toBe(before);
      expect(
        db.prepare('SELECT count(*) FROM article_score_history').pluck().get(),
      ).toBe(801);
    } finally {
      db.exec('DROP TRIGGER reject_tail');
    }
  });

  it('keeps matches beyond a large profile and respects outer score suppression', () => {
    const db = library.db;
    db.prepare(
      `
      WITH RECURSIVE sequence(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM sequence WHERE i < 1100)
      INSERT INTO user_preference_memory
        (id,type,label,polarity,strength,raw_mass,evidence_count,last_reinforced,created_at)
      SELECT 'p-' || i,'topic','topic:channel_' || i,'positive',0.8,0.8,1,?,? FROM sequence
    `,
    ).run(now, now);
    const ids = db.transaction(() =>
      Array.from({ length: 401 }, (_, i) =>
        article('channel-' + i, 'A report', '', [
          i === 400 ? 'Channel 1100' : 'Miscellaneous',
        ]),
      ),
    )();
    withScoreHistorySuppressed(() => updateHeuristicScores(ids, { db, now }));
    const score = db
      .prepare('SELECT heuristic_score FROM articles WHERE id=?')
      .pluck();
    expect(score.get(ids[0])).toBe(50);
    expect(score.get(ids[400])).toBeGreaterThan(50);
    expect(
      db.prepare('SELECT count(*) FROM article_score_history').pluck().get(),
    ).toBe(0);
  });

  it('still reads bodies for negative filters and flushes sparse matches exactly once', () => {
    const db = library.db;
    db.prepare(
      `INSERT INTO user_preference_memory
        (id,type,label,polarity,strength,raw_mass,evidence_count,evidence_mass,last_reinforced,created_at)
       VALUES ('obit','negative_filter','negative_filter:obituary','negative',1,1,4,4,?,?)`,
    ).run(now, now);
    const ids = db.transaction(() =>
      Array.from({ length: 805 }, (_, i) =>
        insertTestArticle(db, {
          id: 'story-' + i,
          feedId,
          title: 'Bulletin',
          now,
          content:
            i % 2 === 0
              ? 'An obituary appeared yesterday.'
              : 'An ordinary story.',
          saved: i === 0,
          read: i === 402,
        }),
      ),
    )();
    const hidden = applyPreferenceModelToArticles([...ids, ids[2]], {
      db,
      now,
      ignoreBodyContentIds: new Set([ids[800]]),
    });
    expect(hidden).toEqual(
      new Set(
        ids.filter((_, i) => i % 2 === 0 && i !== 0 && i !== 402 && i !== 800),
      ),
    );
    expect(
      db
        .prepare(
          "SELECT count(*) FROM user_interactions WHERE interaction_type='hide'",
        )
        .pluck()
        .get(),
    ).toBe(400);
    expect(
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id=?')
        .pluck()
        .get(ids[800]),
    ).toBe(50);
    expect(
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id=?')
        .pluck()
        .get(ids[804]),
    ).toBe(30);
  });

  it('withholds the interest bonus from exact reprints but leaves new coverage eligible', () => {
    const title = 'Telescope observatory releases 15 galaxy images';
    const lead = 'Scientists publish an infrared map of the sky.';
    for (const id of ['a', 'b', 'c']) log(id);
    const source = article('original', title, '<p>' + lead + '</p>');
    const copy = article('new-link', title, lead);
    const otherFeed = insertTestFeed(library.db, { now: now - day });
    library.db
      .prepare('UPDATE articles SET feed_id=? WHERE id=?')
      .run(otherFeed, copy);
    log(source);
    expect(
      score('TELESCOPE  observatory releases 15 galaxy images', lead, [
        'Imaging',
      ]),
    ).toBe(0);
    expect(calculateHeuristicScore(copy)).toBe(50);
    expect(calculateHeuristicScoresForArticles([copy]).get(copy)).toBe(50);
    expect(score(title.replace('15', '16'), lead)).toBeGreaterThan(0);
    expect(score(title, lead + ' Updated.')).toBeGreaterThan(0);
    expect(score(title, lead.replace('infrared', 'radio'))).toBeGreaterThan(0);
    expect(
      calculateHeuristicScore(copy, { ignoreBodyContent: true }),
    ).toBeGreaterThan(50);

    library.db
      .prepare(
        "UPDATE user_interactions SET metadata=json_set(metadata,'$.undone_at',?) WHERE article_id=?",
      )
      .run(now, source);
    expect(score(title, lead)).toBeGreaterThan(0);
  });

  it('matches distinctive headline-only reprints without mistaking recurring short headings or category tags for copies', () => {
    for (const id of ['a', 'b', 'c']) log(id);
    const heading = 'Telescope calendar';
    const categories = ['Earth', 'Sky', 'Stars', 'Science'];
    log(article('regular', heading, '', categories));
    expect(score(heading, '', categories)).toBeGreaterThan(0);
    const headline = 'Southern telescope discovers distant hidden galaxy';
    log(article('initial', headline));
    expect(score(headline)).toBe(0);
    expect(score(headline, 'A new image.')).toBeGreaterThan(0);
    expect(
      score('Southern telescope discovers a distant hidden galaxy'),
    ).toBeGreaterThan(0);
  });

  it.each([
    { training_reset_at: now },
    { reading_interest_exclusions: ['removed'] },
    { archived_preference_deltas: [{}] },
  ])('does not recognize reprints from excluded evidence %o', (meta) => {
    for (const id of ['a', 'b', 'c']) log(id);
    const title = 'Telescope observatory opens summer research program';
    log(article('removed', title), 'open', meta);
    expect(score(title)).toBeGreaterThan(0);
  });

  it('preserves the strongest active choice and its timestamp across copies', () => {
    const db = library.db;
    const copy = article('copy', 'Daily telescope mirror', 'galaxy optics', [
      'Science',
    ]);
    db.prepare(
      "UPDATE articles SET external_url = (SELECT url FROM articles WHERE id='a') WHERE id=?",
    ).run(copy);
    for (const id of ['a', 'b', 'c']) log(id);
    const opened = score('Telescope');
    log(copy, 'save', {}, now - day);
    expect(score('Telescope')).toBeGreaterThan(opened);
    log(copy, 'thumbs_down', {}, now);
    expect(buildReadingInterests(db, now)).toBeNull();
    db.prepare(
      "UPDATE user_interactions SET metadata = json_set(metadata, '$.undone_at', ?) WHERE article_id = ? AND interaction_type = 'thumbs_down'",
    ).run(now, copy);
    expect(score('Telescope')).toBeGreaterThan(opened);
    log(copy, 'hide', {}, now);
    expect(buildReadingInterests(db, now)).toBeNull();
    log(copy, 'save', { training_reset_at: now }, now + 1);
    expect(buildReadingInterests(db, now + 1)).not.toBeNull();
  });

  it('does not let a superseded copy move the catalog cutoff forward', () => {
    const db = library.db;
    for (const id of ['a', 'b', 'c']) log(id, 'open', {}, now - 2000);
    const rejected = article('rejected', 'Transport');
    const copy = article('rejected-copy', 'Transport');
    db.prepare(
      'UPDATE articles SET external_url = (SELECT url FROM articles WHERE id = ?) WHERE id = ?',
    ).run(rejected, copy);
    log(rejected, 'thumbs_down', {}, now - 3000);
    const before = score('Telescope');
    const late = article('late', 'Telescope');
    db.prepare(
      'UPDATE articles SET fetched_at = ?, published_at = ? WHERE id = ?',
    ).run(now - 1000, now - 1000, late);
    log(copy, 'open', {}, now - 500);
    expect(score('Telescope')).toBe(before);
  });

  it('keeps empty URLs distinct and honors external URL fallback', () => {
    const db = library.db;
    db.prepare(
      "UPDATE articles SET url='', external_url='' WHERE id IN ('a','b','c')",
    ).run();
    for (const id of ['a', 'b', 'c']) log(id);
    expect(buildReadingInterests(db, now)).not.toBeNull();
    db.prepare(
      "UPDATE articles SET url='https://example.org/story', external_url='  ' WHERE id='a'",
    ).run();
    db.prepare(
      "UPDATE articles SET external_url='https://example.org/story?utm_source=feed' WHERE id='b'",
    ).run();
    expect(buildReadingInterests(db, now)).toBeNull();
  });

  it('requires multiple independent choices and ignores bulk reads, rule actions, withdrawn, reset, malformed and future events', () => {
    log('a');
    log('a', 'save');
    log('a', 'boost');
    log('b', 'read');
    log('b', 'save', { auto: true });
    log('b', 'open', { undone_at: now });
    log('c', 'open', { training_reset_at: now });
    log('c', 'thumbs_up', { preference_deltas: [{ reversed: true }] });
    log('c', 'open', {}, now + 1);
    library.db
      .prepare(
        "INSERT INTO user_interactions (id,article_id,interaction_type,timestamp,metadata) VALUES ('bad','c','open',?,'{')",
      )
      .run(now);
    expect(buildReadingInterests(library.db, now)).toBeNull();
    log('b');
    log('c');
    expect(score('Telescope')).toBeGreaterThan(0);
    log('a', 'hide', { auto: true, reason: 'hide_on_open' }, now);
    expect(score('Telescope')).toBeGreaterThan(0);
    log('a', 'thumbs_down', {}, now);
    expect(score('Telescope')).toBe(0);
  });

  it('keeps checkpoints and late backfills from displacing historical evidence', () => {
    for (const id of ['a', 'b', 'c']) log(id);
    const original = score('Telescope');
    expect(original).toBeGreaterThan(0);
    const db = library.db;
    db.transaction(() => {
      for (let i = 0; i < 320; i++) log('a', 'reading_checkpoint', {}, now);
      for (let i = 0; i < 225; i++) article('backfill' + i, 'Daily telescope');
      db.prepare(
        "UPDATE articles SET fetched_at=?, published_at=? WHERE id LIKE 'backfill%'",
      ).run(now, now - 2000);
    })();
    expect(score('Telescope')).toBe(original);
  });

  it('retains older explicit choices across a burst of opens without growing the active window', () => {
    const db = library.db;
    db.transaction(() => {
      log('a', 'thumbs_up', {}, now - day);
      log('b', 'save', {}, now - day);
      log('c', 'boost', {}, now - day);
      log('background0', 'thumbs_down', {}, now - day);
      for (let i = 0; i < 320; i++) {
        const id = article('burst-' + i, 'Sports results');
        log(id, 'open', {}, now - 1000 + i);
      }
    })();
    const profile = buildReadingInterests(db, now)!;
    expect(profile.evidence.size).toBe(320);
    for (const id of ['a', 'b', 'c', 'background0', 'burst-319', 'burst-4'])
      expect(profile.evidence.has(id)).toBe(true);
    expect(profile.evidence.has('burst-3')).toBe(false);
    expect(score('Telescope')).toBeGreaterThan(0);
  });

  it('counts active history after filtering reversals while preserving deletion barriers', () => {
    const db = library.db;
    const excluded = article('excluded', 'Travel');
    db.transaction(() => {
      for (const id of ['a', 'b', 'c', excluded])
        log(id, 'open', {}, now - day);
      log(
        excluded,
        'open',
        { reading_interest_exclusions: ['deleted'] },
        now - 5000,
      );
      for (let i = 0; i < 320; i++) {
        const meta = [
          { undone_at: now },
          { preference_suppressed: true },
          { preference_deltas: [{ reversed: true }] },
          { preference_deltas: null },
        ][i % 4];
        log('background0', 'open', meta, now - 1000 + i);
      }
    })();
    expect(buildReadingInterests(db, now)?.evidence).toEqual(
      new Set(['a', 'b', 'c']),
    );
    expect(nextReadingInterestExpiry(db, now)).toBe(now + 89 * day + 1);
    // Lookback work remains bounded even with thousands of inactive actions.
    db.transaction(() => {
      for (let i = 0; i < 320; i++)
        log('background0', 'open', { undone_at: now }, now);
    })();
    expect(buildReadingInterests(db, now)).toBeNull();
  });

  it('does not cross an older reset when scanning for reserved feedback', () => {
    const db = library.db;
    db.transaction(() => {
      for (const id of ['a', 'b', 'c']) log(id, 'thumbs_up', {}, now - day);
      log('b', 'open', { training_reset_at: now - 3000 }, now - 3000);
      for (let i = 0; i < 320; i++)
        log('background1', 'open', {}, now - 2000 + i);
    })();
    expect(buildReadingInterests(db, now)?.evidence).toEqual(
      new Set(['a', 'c', 'background1']),
    );
  });

  it('respects deleted interests already archived before this scorer was installed', () => {
    for (const id of ['a', 'b', 'c']) log(id);
    expect(score('Telescope')).toBeGreaterThan(0);
    library.db
      .prepare(
        `INSERT INTO user_preference_memory_archive
      (original_id,label,type,polarity,strength,evidence_count,last_reinforced,created_at,archive_reason,archived_at)
      VALUES ('legacy','phrase:telescope','phrase','positive',0.75,3,?,?,'user_deleted',?)`,
      )
      .run(now - 2000, now - 2000, now);
    expect(score('Telescope')).toBe(0);
    expect(score('galaxy')).toBeGreaterThan(0);
    // A surviving subject must not identify a copy through a forgotten term.
    expect(score('Daily telescope mirror', 'galaxy optics')).toBeGreaterThan(0);
  });

  it('applies legacy entity deletions to exact title, lead and normalized category tokens', () => {
    for (const id of ['a', 'b', 'c']) log(id);
    log(article('title-entity', 'Quantum observatory'));
    log(article('lead-entity', 'Optics', 'Quantum field map'));
    log(article('category-entity', 'Photons', '', [' Quantum  ']));
    log(article('compound-entity', 'Quantumfield report'));
    library.db
      .prepare(
        `INSERT INTO user_preference_memory_archive
          (original_id,label,type,polarity,strength,evidence_count,last_reinforced,created_at,archive_reason,archived_at)
          VALUES ('legacy-entity','entity:quantum','entity','positive',0.75,3,?,?,'user_deleted',?)`,
      )
      .run(now - 2000, now - 2000, now);

    expect(buildReadingInterests(library.db, now)?.evidence).toEqual(
      new Set([
        'a',
        'b',
        'c',
        'title-entity',
        'lead-entity',
        'category-entity',
        'compound-entity',
      ]),
    );
    expect(score('Quantum')).toBe(0);
    expect(score('', '', ['Quantum'])).toBe(0);
    expect(score('Quantumfield')).toBeGreaterThan(0);
    mutate('delete_archived_pref_legacy-entity');
    expect(score('Quantum')).toBe(0);
    expect(score('', '', ['Quantum'])).toBe(0);
    expect(score('Quantumfield')).toBeGreaterThan(0);
    vi.setSystemTime(now + 1000);
    log(article('new-entity', 'Quantum measurements'), 'open', {}, now + 1000);
    expect(score('Quantum', '', [], now + 1000)).toBeGreaterThan(0);
  });

  it('does not split a deleted compound entity into component tokens', () => {
    for (const id of ['a', 'b', 'c']) log(id);
    log(article('component', 'Quantum observations'));
    log(article('compound', 'Quantum field observations'));
    library.db
      .prepare(
        `INSERT INTO user_preference_memory_archive
          (original_id,label,type,polarity,strength,evidence_count,last_reinforced,created_at,archive_reason,archived_at)
          VALUES ('legacy-compound','entity:quantum_field','entity','positive',0.75,3,?,?,'user_deleted',?)`,
      )
      .run(now - 2000, now - 2000, now);

    expect(buildReadingInterests(library.db, now)?.evidence).toEqual(
      new Set(['a', 'b', 'c', 'component', 'compound']),
    );
    expect(score('Quantum')).toBeGreaterThan(0);
  });

  it('bounds history and background sampling to indexed queries and drops snapshots after rollback', () => {
    library.db
      .prepare(
        "INSERT INTO app_settings(key,value,updated_at) VALUES ('reading_interest_mode','highlights',?)",
      )
      .run(now);
    const db = library.db;
    for (const id of ['a', 'b', 'c']) log(id);
    const prepare = db.prepare.bind(db);
    const queries: string[] = [];
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      queries.push(sql);
      return prepare(sql);
    }) as typeof db.prepare);
    try {
      expect(() =>
        withReadingInterestSnapshot(db, () => {
          const first = buildReadingInterests(db, now);
          expect(first).not.toBeNull();
          expect(buildReadingInterests(db, now)).toBe(first);
          throw new Error('cancel import');
        }),
      ).toThrow('cancel import');
    } finally {
      spy.mockRestore();
    }
    const plans = queries.map((sql) =>
      (
        db
          .prepare('EXPLAIN QUERY PLAN ' + sql)
          .all(...Array(sql.split('?').length - 1).fill(0)) as Array<{
          detail: string;
        }>
      )
        .map((row) => row.detail)
        .join(' '),
    );
    expect(
      plans.filter((p) => p.includes('idx_user_interactions_manual_watermark')),
    ).toHaveLength(1);
    expect(
      plans.filter((p) => p.includes('idx_articles_effective_publication')),
    ).toHaveLength(1);
    expect(plans.join(' ')).toContain(
      'USING COVERING INDEX idx_article_highlights_article_created',
    );
    expect(queries.join(' ')).not.toMatch(
      /quote_text|prefix_text|suffix_text|note|body_origin/i,
    );
    db.prepare('DELETE FROM user_interactions').run();
    expect(buildReadingInterests(db, now)).toBeNull();
  });

  it.each(['save', 'thumbs_up', 'boost'])(
    'gives %s the same bounded recent support as a deep read',
    (action) => {
      for (const id of ['a', 'b', 'c']) log(id);
      const before = score('Telescope');
      library.db
        .prepare(
          "UPDATE articles SET reading_progress_ratio=.80, reading_checkpoint_updated_at=? WHERE id='a'",
        )
        .run(now);
      const deep = score('Telescope');
      expect(deep).toBeGreaterThan(before);
      log('a', action);
      expect(score('Telescope')).toBe(deep);
      library.db
        .prepare("UPDATE articles SET reading_progress_ratio=NULL WHERE id='a'")
        .run();
      expect(score('Telescope')).toBe(deep);
    },
  );

  it('limits transfer from overlapping preferences while keeping direct feedback and net negatives intact', () => {
    const db = library.db;
    const id = article('candidate', 'News today', '', [
      'Science',
      'Health',
      'Policy',
    ]);
    const add = db.prepare(`INSERT INTO user_preference_memory
      (id,label,type,polarity,strength,evidence_count,last_reinforced,created_at)
      VALUES (?,?,'topic',?,?,4,?,?)`);
    const adjustment = () => getPreferenceStateForArticle(id).adjustment;
    add.run('one', 'topic:science', 'positive', 0.3, now, now);
    expect(adjustment()).toBe(3);
    add.run('two', 'topic:health', 'positive', 1, now, now);
    const related = adjustment();
    expect(related).toBeGreaterThan(3);
    expect(related).toBeGreaterThan(4);
    add.run('three', 'topic:policy', 'positive', 1, now, now);
    const strong = adjustment();
    expect(strong).toBeGreaterThan(related);
    expect(strong).toBeLessThan(6);
    db.prepare('UPDATE articles SET jev_score=0.5 WHERE id=?').run(id);
    updateHeuristicScores([id]);
    expect(
      db
        .prepare('SELECT combined_score FROM articles WHERE id=?')
        .pluck()
        .get(id),
    ).toBe(51);
    const changes = db.prepare('SELECT total_changes()').pluck();
    const before = changes.get();
    updateHeuristicScores([id], { skipUnchanged: true });
    expect(changes.get()).toBe(before);
    db.prepare('UPDATE articles SET saved=1,thumbs_up=1 WHERE id=?').run(id);
    const expected = 50 + 10 + 25 + strong;
    expect(calculateHeuristicScore(id)).toBe(expected);
    expect(calculateHeuristicScoresForArticles([id]).get(id)).toBe(expected);
    updateHeuristicScores([id]);
    expect(
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id=?')
        .pluck()
        .get(id),
    ).toBe(expected);
    db.prepare(
      "UPDATE user_preference_memory SET polarity='negative' WHERE id='two' OR id='three'",
    ).run();
    const negative = getPreferenceStateForArticle(id);
    expect(negative.adjustment).toBe(-15);
    expect(negative.shouldAutoHide).toBe(false);
    db.prepare("DELETE FROM user_preference_memory WHERE id='one'").run();
    expect(getPreferenceStateForArticle(id).shouldAutoHide).toBe(true);
  });

  it('uses only a present highlight from the selected open through now, even when review is muted', () => {
    library.db
      .prepare(
        "INSERT INTO app_settings(key,value,updated_at) VALUES ('reading_interest_mode','highlights',?)",
      )
      .run(now);
    const { db } = library;
    for (const id of ['a', 'b', 'c']) log(id);
    const before = score('telescope');
    const add = db.prepare(`INSERT INTO article_highlights
      (id,article_id,quote_text,note,created_at,updated_at,review_muted)
      VALUES (?,?,'confidential','private',?,?,1)`);
    add.run('stale', 'a', now - 1001, now);
    add.run('future', 'a', now + 1, now + 1);
    add.run('unopened', 'background0', now, now);
    expect(score('telescope')).toBe(before);
    add.run('selected', 'a', now - 1000, now);
    const deep = score('telescope');
    expect(deep).toBeGreaterThan(before);
    expect(score('confidential private')).toBe(0);
    log('a', 'open', {}, now);
    expect(score('telescope')).toBe(before);
    add.run('new', 'a', now, now);
    expect(score('telescope')).toBe(deep);
    db.prepare(
      "UPDATE articles SET reading_progress_ratio=.75, reading_checkpoint_updated_at=? WHERE id='a'",
    ).run(now);
    expect(score('telescope')).toBe(deep);
    db.prepare('DELETE FROM article_highlights').run();
    expect(score('telescope')).toBe(deep);
  });

  it('only counts progress following a qualifying open and uses a bounded boost', () => {
    for (const id of ['a', 'b', 'c']) log(id);
    const initial = score('telescope');
    const progress = library.db.prepare(
      "UPDATE articles SET reading_progress_ratio = .9, reading_checkpoint_updated_at = ? WHERE id='a'",
    );
    progress.run(now - 2000);
    expect(score('telescope')).toBe(initial);
    progress.run(now + 1000);
    expect(score('telescope')).toBe(initial);
    progress.run(now);
    expect(score('telescope')).toBeGreaterThan(initial);
    const many = new Map(
      Array.from({ length: 20 }, (_, i) => ['term' + i, 3] as const),
    );
    expect(
      readingInterestAdjustment(
        {
          id: 'candidate',
          story_key: 'id:candidate',
          title: [...many.keys()].join(' '),
          summary: '',
          categories: '',
        },
        {
          terms: many,
          evidence: new Set(),
          evidenceStories: new Set(),
          reprints: new Set(),
          confidence: 1,
        },
      ),
    ).toBe(6);
  });

  it.each(['phrase:telescope', 'author:jane'])(
    'does not fall back to an earlier open when %s from its later save is forgotten',
    (label) => {
      for (const id of ['a', 'b', 'c']) log(id);
      log('c', 'save', { archived_preference_deltas: [{ label }] }, now - 500);
      expect(score('Telescope')).toBe(0);
      log('c', 'thumbs_up', {}, now);
      expect(score('Telescope')).toBeGreaterThan(0);
    },
  );

  it('keeps weak title interests out of auto-hide, stored preference memory and ignored crawl bodies', () => {
    for (const id of ['a', 'b', 'c']) log(id);
    const related = article('related', 'Night sky', 'Telescope');
    const other = article('other', 'Transport');
    expect(getPreferenceStateForArticle(related).adjustment).toBe(0);
    const single = calculateHeuristicScore(related);
    expect(single).toBeGreaterThan(50);
    expect(calculateHeuristicScore(related, { ignoreBodyContent: true })).toBe(
      50,
    );
    const scores = calculateHeuristicScoresForArticles([related, other]);
    expect(scores.get(related)).toBe(single);
    expect(scores.get(other)).toBe(50);
    const persisted = () =>
      library.db
        .prepare("SELECT heuristic_score FROM articles WHERE id='related'")
        .pluck()
        .get();
    applyPreferenceModelToArticles([related, other], {
      ignoreBodyContentIds: new Set([related]),
    });
    expect(persisted()).toBe(50);
    updateHeuristicScores([related, other]);
    expect(persisted()).toBe(single);
    library.db.prepare('UPDATE articles SET heuristic_score=49').run();
    refreshRankingAfterGlobalProfileMutation();
    expect(persisted()).toBe(single);
    expect(
      library.db.prepare('SELECT 1 FROM user_preference_memory').get(),
    ).toBeUndefined();
    expect(
      library.db.prepare('SELECT 1 FROM articles WHERE hidden=1').get(),
    ).toBeUndefined();
  });

  it.each(['save first', 'open first'])(
    'never resurrects a forgotten title from other opens, including %s',
    (order) => {
      const db = library.db;
      db.prepare(
        "INSERT OR REPLACE INTO app_settings(key,value,updated_at) VALUES ('hide_on_open','false',?)",
      ).run(now);
      const candidate = article('candidate', 'Telescope');
      const act = (id: string, action: 'save' | 'open') => {
        vi.setSystemTime(Date.now() + 10);
        applyArticleState({
          articleIds: [id],
          action,
          visibleArticleIds: [candidate],
        });
      };
      for (const id of ['a', 'b', 'c', article('d', 'Telescope design')])
        act(id, 'open');
      for (const id of ['background1', 'background2', 'background3'])
        act(id, 'open');
      article('chosen', 'Telescope alignment');
      if (order === 'save first') act('chosen', 'save');
      act('chosen', 'open');
      if (order === 'open first') act('chosen', 'save');
      const saved = db
        .prepare(
          "SELECT id FROM user_preference_memory WHERE label='phrase:telescope'",
        )
        .pluck()
        .get();
      expect(saved).toBeTruthy();
      const target = () => score('Telescope', '', [], Date.now());
      expect(target()).toBeGreaterThan(0);
      expect(
        applySettingsMutation('delete_pref_' + saved, 'true').success,
      ).toBe(true);
      expect(target()).toBe(0);
      expect(
        applySettingsMutation('restore_pref_' + saved, 'true').success,
      ).toBe(true);
      expect(target()).toBeGreaterThan(0);
      const next = db
        .prepare(
          "SELECT id FROM user_preference_memory WHERE label='phrase:telescope'",
        )
        .pluck()
        .get();
      expect(applySettingsMutation('delete_pref_' + next, 'true').success).toBe(
        true,
      );
      expect(
        applySettingsMutation('delete_archived_pref_' + next, 'true').success,
      ).toBe(true);
      expect(target()).toBe(0);
      // Fresh activity must again stand out against catalog frequency.
      act(article('later', 'Telescope geometry'), 'open');
      act(article('another', 'Telescope maintenance'), 'open');
      act(article('next', 'Telescope prototypes'), 'open');
      expect(target()).toBeGreaterThan(0);
    },
  );

  it('keeps a permanently forgotten lead excluded when the only title delta is restored', () => {
    for (const id of ['a', 'b', 'c']) log(id);
    const first = article('first', 'Alpha', 'Beta');
    const second = article('second', 'Beta');
    applyArticleState({ articleIds: [first, second], action: 'save' });
    const alpha = preferenceId('phrase:alpha');
    const beta = preferenceId('phrase:beta');
    expect(score('Beta')).toBeGreaterThan(0);

    mutate('delete_pref_' + alpha);
    mutate('delete_pref_' + beta);
    const exclusions = library.db
      .prepare(
        `SELECT metadata -> '$.reading_interest_exclusions' FROM user_interactions
          WHERE article_id = ? AND interaction_type = 'save'`,
      )
      .pluck()
      .get(first);
    expect(exclusions).toBe(JSON.stringify([alpha, beta]));
    mutate('delete_archived_pref_' + beta);
    mutate('restore_pref_' + alpha);
    expect(preferenceId('phrase:alpha')).toBe(alpha);
    expect(score('Beta')).toBe(0);
    expect(score('Telescope')).toBeGreaterThan(0);
  });

  it.each(['phrase', 'topic', 'entity'])(
    'forgets exact %s matches in titles, leads and categories together',
    (type) => {
      for (const id of ['a', 'b', 'c']) log(id);
      log(article('title', 'Quantum'));
      log(article('lead', 'Optics', 'Quantum'));
      log(article('category', 'Photons', '', ['Quantum']));
      log(article('unrelated', 'Quantumly'));
      const saved = article(
        'saved',
        type === 'phrase' ? 'Quantum' : 'Particles',
      );
      if (type !== 'phrase') {
        library.db
          .prepare(
            `INSERT INTO article_ai_metadata (id, article_id, topics, entities, analysis_status, created_at)
             VALUES ('ready', ?, ?, ?, 'ready', ?)`,
          )
          .run(
            saved,
            type === 'topic' ? '["Quantum"]' : '[]',
            type === 'entity' ? '["Quantum"]' : '[]',
            now,
          );
      }
      applyArticleState({ articleIds: [saved], action: 'save' });
      const pref = preferenceId(type + ':quantum');
      expect(score('quantum')).toBeGreaterThan(0);
      expect(score('', '', ['Quantum'])).toBeGreaterThan(0);
      mutate('delete_pref_' + pref);
      expect(buildReadingInterests(library.db, now)?.evidence).toEqual(
        new Set(['a', 'b', 'c', 'unrelated']),
      );
      mutate('restore_pref_' + pref);
      expect(score('quantum')).toBeGreaterThan(0);
      expect(score('', '', ['Quantum'])).toBeGreaterThan(0);
    },
  );

  it.each(['delete_archived_pref_newer', 'clear_archived_training'])(
    'keeps legacy cutoffs through %s without suppressing newer opens',
    (key) => {
      for (const id of ['a', 'b', 'c']) log(id);
      log(article('old', 'Quantum', '', ['Quantum']));
      const archive = library.db.prepare(
        `INSERT INTO user_preference_memory_archive
          (original_id,label,type,polarity,strength,evidence_count,last_reinforced,created_at,archive_reason,archived_at)
          VALUES (?,?,?,'positive',0.75,3,?,?,'user_deleted',?)`,
      );
      archive.run(
        'older',
        'phrase:quantum',
        'phrase',
        now - 3000,
        now - 3000,
        now - 2000,
      );
      archive.run(
        'newer',
        'topic:quantum',
        'topic',
        now - 3000,
        now - 3000,
        now - 500,
      );
      expect(score('Quantum')).toBe(0);
      expect(score('', '', ['Quantum'])).toBe(0);
      log(article('new', 'Photons', 'Quantum'), 'open', {}, now - 1000);
      log('new', 'open', {}, now);
      mutate(key);
      const evidence = buildReadingInterests(library.db, now)?.evidence;
      expect(evidence).toEqual(new Set(['a', 'b', 'c', 'new']));
      expect(score('', '', ['Quantum'])).toBe(0);
    },
  );

  it('keeps reset-only opens excluded when another preference restores training', () => {
    const old = article('old', 'Optics', 'Quantum');
    applyArticleState({ articleIds: [old, 'a', 'b', 'c'], action: 'open' });
    applyArticleState({
      articleIds: [article('saved', 'Alpha')],
      action: 'save',
    });
    expect(score('Quantum')).toBeGreaterThan(0);
    mutate('reset_training');
    applyArticleState({
      articleIds: [article('later', 'Quantum')],
      action: 'save',
    });
    const pref = preferenceId('phrase:quantum');
    mutate('delete_pref_' + pref);
    mutate('delete_archived_pref_' + pref);
    mutate('restore_archived_training');
    expect(score('Telescope')).toBeGreaterThan(0);
    expect(score('Quantum')).toBe(0);
  });

  it.each(['delete', 'reset'])(
    'does not re-enable discarded reset-only opens after a later %s and restore',
    (action) => {
      const old = ['first', 'second', 'third'].map((id) =>
        article(id, 'Orbital systems'),
      );
      applyArticleState({ articleIds: old, action: 'open' });
      applyArticleState({
        articleIds: [article('seed', 'Forestry')],
        action: 'save',
      });
      expect(score('Orbital')).toBeGreaterThan(0);
      mutate('reset_training');
      mutate('clear_archived_training');
      vi.setSystemTime(now + day);
      applyArticleState({
        articleIds: [article('later', 'Nutrition')],
        action: 'save',
      });
      const id = preferenceId('phrase:nutrition');
      if (action === 'delete') mutate('delete_pref_' + id);
      else mutate('reset_training');
      mutate('restore_archived_training');
      expect(preferenceId('phrase:nutrition')).toBe(id);
      expect(score('Orbital', '', [], Date.now())).toBe(0);
      const previouslyReset = library.db
        .prepare(
          `SELECT count(*) FROM user_interactions WHERE article_id IN ('first','second','third') AND interaction_type='open' AND json_extract(metadata,'$.training_reset_at')>0`,
        )
        .pluck()
        .get();
      expect(previouslyReset).toBe(3);
    },
  );

  it('restores title-only opens with the rest of archived training', () => {
    for (let i = 0; i < 3; i++) {
      const id = article('unlabelled' + i, 'Orbital systems');
      applyArticleState({ articleIds: [id], action: 'open' });
    }
    applyArticleState({ articleIds: ['a'], action: 'save' });
    expect(score('Orbital')).toBeGreaterThan(0);
    expect(applySettingsMutation('reset_training', 'true').success).toBe(true);
    expect(score('Orbital')).toBe(0);
    expect(
      applySettingsMutation('restore_archived_training', 'true').success,
    ).toBe(true);
    expect(score('Orbital')).toBeGreaterThan(0);
    vi.setSystemTime(now + 10);
    applyArticleState({ articleIds: ['unlabelled0'], action: 'save' });
    const id = library.db
      .prepare(
        "SELECT id FROM user_preference_memory WHERE label='phrase:orbital'",
      )
      .pluck()
      .get();
    expect(id).toBeTruthy();
    expect(applySettingsMutation('delete_pref_' + id, 'true').success).toBe(
      true,
    );
    expect(
      applySettingsMutation('delete_archived_pref_' + id, 'true').success,
    ).toBe(true);
    expect(score('Orbital', '', [], Date.now())).toBe(0);
  });

  it('honors undo, preference deletion and a full training reset through the real state APIs', () => {
    const db = library.db;
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key,value,updated_at) VALUES ('hide_on_open','false',?)",
    ).run(now);
    const candidate = article('candidate', 'Telescope');
    const current = () =>
      db
        .prepare('SELECT heuristic_score FROM articles WHERE id=?')
        .pluck()
        .get(candidate);
    const change = (id: string, action: 'open' | 'save' | 'thumbs_up') => {
      vi.setSystemTime(Date.now() + 10);
      return applyArticleState({
        articleIds: [id],
        action,
        visibleArticleIds: [candidate],
      });
    };
    change('a', 'open');
    change('b', 'open');
    const saved = change('c', 'save');
    expect(current()).toBeGreaterThan(50);
    undoArticleState({
      operationId: saved.operationId,
      visibleArticleIds: [candidate],
    });
    expect(current()).toBe(50);
    change('c', 'open');
    expect(current()).toBeGreaterThan(50);
    change('c', 'save');
    const pref = db
      .prepare(
        "SELECT id FROM user_preference_memory WHERE label='phrase:telescope'",
      )
      .pluck()
      .get();
    expect(pref).toBeTruthy();
    expect(applySettingsMutation('delete_pref_' + pref, 'true').success).toBe(
      true,
    );
    expect(current()).toBe(50);
    change('c', 'thumbs_up');
    change('b', 'thumbs_up');
    change('a', 'thumbs_up');
    expect(current()).toBeGreaterThan(50);
    expect(applySettingsMutation('reset_training', 'true').success).toBe(true);
    expect(current()).toBe(50);
    expect(buildReadingInterests(db, Date.now())).toBeNull();
  });
});
