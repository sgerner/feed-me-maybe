import {
  beforeAll,
  beforeEach,
  afterAll,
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
  type InsertTestArticleOptions,
} from './db/test-db';
import { getOrCreateSavedPagesFeed } from './saved-pages';
import {
  getRelatedReading,
  selectRelatedReading,
  type RelatedStory,
} from './related-reading';
import { GET } from '../../routes/api/articles/[id]/related/+server';

const now = Date.UTC(2026, 10, 10, 12);
const day = 86_400_000;
function story(
  id: string,
  title: string,
  extra: Partial<RelatedStory> = {},
): RelatedStory {
  return {
    id,
    title,
    summary: '',
    feed_id: 'feed',
    feed_title: 'Source',
    score: 50,
    story_key: id,
    published_at: now,
    fetched_at: now,
    ...extra,
  };
}
const anchor = story('seed', 'Lunar mission maps polar ice');

describe('related reading selection', () => {
  it('requires evidence from both headlines before applying a personal score', () => {
    const rows = [
      story('date', 'Lunar 2026', { score: 100 }),
      story('random', 'Weekly cooking schedule', {
        summary: anchor.title,
        score: 100,
      }),
      story('strong', 'Lunar mission finds polar ice', { score: 10 }),
      story('weaker', 'New lunar mission raises questions', { score: 100 }),
    ];
    expect(selectRelatedReading(anchor, rows, now).map((x) => x.id)).toEqual([
      'strong',
      'weaker',
    ]);
    expect(
      selectRelatedReading(
        story('year', 'Market 2026 2027'),
        [story('dates', 'Concerts 2026 2027')],
        now,
      ),
    ).toEqual([]);
    expect(
      selectRelatedReading(
        anchor,
        [
          story('same', '<b>LUNAR MISSION</b> maps polar ice!'),
          story('other', 'Lunar mission summary', { story_key: 'seed' }),
        ],
        now,
      ),
    ).toEqual([]);
  });
  it('supports international terms, lead corroboration and technical identifiers', () => {
    const pairs = [
      ['日本の天文台から宇宙探査', '宇宙探査に挑む天文台'],
      ['Ciência e exploração espacial', 'Exploração espacial no Brasil'],
      ['C++ compiler performance', 'Compiler benchmarks in C++'],
      ['Solar radio observatory', 'Radio telescope', 'Solar observatory'],
    ];
    for (const [a, b, s = ''] of pairs) {
      const x = story('x', a);
      expect(
        selectRelatedReading(x, [story('y', b, { summary: s })], now),
      ).toHaveLength(1);
    }
  });
  it('extracts a lead after RSS media markup and does not match image attributes', () => {
    const seed = story('star', 'Radio telescope', {
      summary: 'Solar observatory',
    });
    const img =
      '<img src="https://example.net/' +
      'radio-solar-observatory-'.repeat(35) +
      '"/>';
    const match = story('m', 'Radio schedule', {
      summary: img + '<p>Solar observatory</p>',
    });
    const no = story('n', 'Radio programming', {
      summary: img + '<p>League tables</p>',
    });
    expect(
      selectRelatedReading(seed, [no, match], now).map((x) => x.id),
    ).toEqual(['m']);
  });
  it('corroborates a direct title match with a second word in a different form', () => {
    const seed = story('seed', 'Mars launch timetable');
    const pairs = [
      story('match', 'Mars launches resume'),
      story('onlyPrefix', 'First launches resume'),
      story('noSecond', 'Mars space news'),
      story('stale', 'Mars launches postponed', {
        published_at: now - 5 * day,
      }),
      story('summary', 'Space industry news', { summary: 'Mars launches' }),
    ];
    expect(selectRelatedReading(seed, pairs, now).map((x) => x.id)).toEqual([
      'match',
    ]);
    expect(
      selectRelatedReading(
        story('a', 'Texas election polls'),
        [story('b', 'Texas electric cars')],
        now,
      ),
    ).toEqual([]);
  });
  it('allows a sparse same-day headline match only with evidence of rarity', () => {
    const seed = story('seed', 'Artemis flight departs');
    const other = story('match', 'Engineers monitor Artemis');
    const background = Array.from({ length: 120 }, (_, i) =>
      story('n' + i, 'Unrelated weather report ' + i),
    );
    const run = (match: RelatedStory, context = background) =>
      selectRelatedReading(seed, [...context, match], now).map((x) => x.id);
    expect(run(other)).toEqual(['match']);
    expect(run(other, [])).toEqual([]);
    expect(run({ ...other, published_at: null })).toEqual([]);
    expect(run({ ...other, published_at: now + day })).toEqual([]);
    expect(run({ ...other, published_at: now - day })).toEqual(['match']);
    expect(run({ ...other, published_at: now - day - 1 })).toEqual([]);
    expect(run({ ...other, title: 'Flight prices rise' })).toEqual([]);
    expect(
      run(
        other,
        background.map((x) => ({ ...x, title: 'Artemis ' + x.title })),
      ),
    ).toEqual([]);
    expect(
      selectRelatedReading(
        story('count', 'Totals 1234567'),
        [...background, story('no', 'Call 1234567')],
        now,
      ),
    ).toEqual([]);
  });
  it('keeps syndicated copies from suppressing a distinctive term across the library', () => {
    const copies = Array.from({ length: 18 }, (_, i) =>
      story('reprint' + i, 'Polar ice news ' + i, { story_key: 'same' }),
    );
    const other = Array.from({ length: 14 }, (_, i) =>
      story('unrelated' + i, 'Farm market prices ' + i),
    );
    const result = selectRelatedReading(
      anchor,
      [...copies, ...other, story('c', 'New polar ice discovery')],
      now,
    );
    expect(result.map((x) => x.id)).toContain('c');
    expect(result).toHaveLength(2);
  });
  it('chooses the strongest representative per story and varies sources before filling', () => {
    const rows = [
      story('old', 'Lunar mission polar launch', {
        score: 25,
        story_key: 'wire',
      }),
      story('wire', 'Lunar mission finds polar ice', { story_key: 'wire' }),
      story('repeat', 'Lunar mission finds polar ice!', { score: 5 }),
      story('filler', 'Lunar mission ice outlook', { score: 70 }),
      story('alternative', 'Solar mission tests polar vehicle', {
        feed_id: 'second',
      }),
      story('last', 'Polar mission signals change of plan'),
    ];
    const run = () => selectRelatedReading(anchor, rows, now).map((x) => x.id);
    expect(run()).toEqual(['wire', 'alternative', 'filler']);
    rows.reverse();
    expect(run()).toEqual(['wire', 'alternative', 'filler']);
  });
  it('prefers a new source on equal evidence, without padding weak results', () => {
    const seed = story('seed', 'Lunar polar mission finds ice');
    const other = story('a', 'Lunar polar mission finds ore', {
      feed_id: 'other',
    });
    const same = story('z', 'Lunar polar mission finds sand');
    const weak = story(
      'w',
      'Polar ice drift recorded over distant ocean cliffs during strong summer tides',
      { score: 100, feed_id: 'third' },
    );
    expect(
      selectRelatedReading(seed, [weak, same, other], now).map((x) => x.id),
    ).toEqual(['a', 'z']);
  });

  it('uses stored preferences for close matches, with a bounded influence, and publication proximity', () => {
    const a = story('a', 'Lunar mission polar craters', { score: 90 });
    const b = story('b', 'Lunar mission polar shadows', { score: 10 });
    const ids = () =>
      selectRelatedReading(anchor, [a, b], now).map((x) => x.id);
    expect(ids()).toEqual(['a', 'b']);
    a.published_at = now - 14 * day;
    expect(ids()).toEqual(['b', 'a']);
    a.published_at = now + day;
    const result = selectRelatedReading(anchor, [a, b], now);
    expect(result[0]).toMatchObject({ id: 'a', publishedAt: null });
  });
  it('does not recommend a series based only on recurring boilerplate', () => {
    const seed = story('a', 'Daily briefing about astronomy');
    const rows = Array.from({ length: 20 }, (_, i) =>
      story('b' + i, 'Daily briefing on ' + i),
    );
    expect(selectRelatedReading(seed, rows, now)).toEqual([]);
  });
});

describe('related reading on demand', () => {
  let handle: TestDbHandle;
  let feedId: string;
  beforeAll(() => {
    handle = createTestDb('fmm-related-');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  });
  afterAll(() => {
    vi.useRealTimers();
    handle.cleanup();
  });
  beforeEach(() => {
    handle.reset();
    feedId = insertTestFeed(handle.db, { title: 'Sky', now });
    insertTestArticle(handle.db, {
      id: 'seed',
      feedId,
      title: anchor.title,
      read: true,
      fetchedAt: now - day,
      now,
    });
  });
  const add = (id: string, extra: Partial<InsertTestArticleOptions> = {}) =>
    insertTestArticle(handle.db, {
      feedId,
      id,
      now,
      title: 'Lunar mission polar ' + id,
      ...extra,
    });
  const ids = () => getRelatedReading(handle.db, 'seed', now)?.map((x) => x.id);
  function fetchRelated(id: string, active = true) {
    return GET({
      params: { id },
      locals: active ? { sessionId: 'session' } : {},
    } as Parameters<typeof GET>[0]);
  }
  it('authenticates, returns only public list fields and performs no writes', async () => {
    const { db } = handle;
    add('one', {
      title: 'Lunar mission <b>announced</b>',
      content: 'private extra text',
      summary: 'News bulletin',
      publishedAt: null,
    });
    const changes = () => db.prepare('SELECT total_changes()').pluck().get();
    const initial = changes();
    expect((await fetchRelated('missing', false)).status).toBe(401);
    expect((await fetchRelated('missing')).status).toBe(404);
    const response = await fetchRelated('seed');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toEqual({
      articles: [
        {
          id: 'one',
          feedTitle: 'Sky',
          title: 'Lunar mission announced',
          publishedAt: null,
        },
      ],
    });
    expect(changes()).toBe(initial);
  });
  it('excludes hidden, cleared, disliked, consumed, snoozed and out-of-window articles', () => {
    const { db } = handle;
    add('hidden', { hidden: true });
    add('no', { thumbsDown: true });
    add('rejected', { rejected: true });
    add('cleared', { clearedAt: now });
    add('read', { read: true, saved: true });
    add('old', { fetchedAt: now - 47 * day });
    add('future', { fetchedAt: now + day });
    add('copy', { externalUrl: 'https://example.com/seed?utm_source=other' });
    add('snoozed');
    add('past', { fetchedAt: now - 2 * day });
    add('current');
    db.prepare("UPDATE articles SET snoozed_until=? WHERE id='snoozed'").run(
      now + 1,
    );
    db.prepare("UPDATE articles SET snoozed_until=? WHERE id='current'").run(
      now,
    );
    expect(ids()?.sort()).toEqual(['current', 'past']);
  });
  it('uses the publication neighborhood for a delayed archive import', () => {
    const { db } = handle;
    const released = now - 150 * day;
    db.prepare("UPDATE articles SET published_at=? WHERE id='seed'").run(
      released,
    );
    add('original', { publishedAt: released - day, fetchedAt: released - day });
    add('imported', { publishedAt: released + day, fetchedAt: now });
    add('unrelated', { publishedAt: now });
    add('read', { read: true, publishedAt: released });
    add('hidden', { hidden: true, publishedAt: released });
    add('next', { publishedAt: released, fetchedAt: now + day });
    expect(ids()?.sort()).toEqual(['imported', 'original']);
  });
  it('excludes paused, muted, globally hidden and internal feeds', () => {
    const { db } = handle;
    add('disabled', { feedId: insertTestFeed(db, { enabled: false }) });
    const muted = insertTestFeed(db);
    const excluded = insertTestFeed(db);
    const saved = getOrCreateSavedPagesFeed(db, now);
    db.prepare('UPDATE feeds SET enabled=1,hide_globally=0 WHERE id=?').run(
      saved.id,
    );
    db.prepare('UPDATE feeds SET snoozed_until=? WHERE id=?').run(
      now + 1,
      muted,
    );
    db.prepare('UPDATE feeds SET hide_globally=1 WHERE id=?').run(excluded);
    add('excluded', { feedId: excluded });
    add('muted', { feedId: muted });
    add('pages', { feedId: saved.id });
    expect(ids()).toEqual([]);
    db.prepare('UPDATE feeds SET snoozed_until=? WHERE id=?').run(now, muted);
    expect(ids()).toEqual(['muted']);
  });
  it('uses both sides of an indexed timestamp tie without reading notes, full bodies or annotations', () => {
    const { db } = handle;
    add('after', { fetchedAt: now - day });
    add('z-last', { fetchedAt: now - day });
    const prepare = db.prepare.bind(db);
    const queries: string[] = [];
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      queries.push(sql);
      return prepare(sql);
    }) as typeof db.prepare);
    try {
      expect(ids()?.sort()).toEqual(['after', 'z-last']);
    } finally {
      spy.mockRestore();
    }
    expect(queries.join(' ')).not.toMatch(
      /article_highlights|\bnote\b|\bcontent\b|article_tags|user_interactions/i,
    );
    const scans = queries.filter((sql) => sql.includes('nearby AS'));
    expect(scans).toHaveLength(2);
    for (const sql of scans) {
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all({
        from: now - 45 * day,
        until: now,
        stamp: now - day,
        id: 'seed',
        now,
        story: 'seed',
      }) as { detail: string }[];
      expect(plan.map((row) => row.detail).join(' ')).toContain(
        'SEARCH articles USING INDEX idx_articles_unread_visible_fetched',
      );
    }
  });
});
