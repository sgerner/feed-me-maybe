import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from './db/test-db.ts';
import { loadStrongestPreferences } from './memory-page.ts';
import { applySettingsMutation } from './settings.ts';
import { getDb } from './db/index.ts';
import { load as loadMemoryPage } from '../../routes/settings/memory/+page.server.ts';

describe('memory page active preference search', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-memory-page-');
  });

  beforeEach(() => testDb.reset());
  afterAll(() => testDb.cleanup());

  function addPreference(id: string, label: string, strength: number) {
    getDb()
      .prepare(
        `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, raw_mass, evidence_count,
          last_reinforced, explanation, created_at)
         VALUES (?, ?, 'topic', 'positive', ?, ?, 1, ?, ?, ?)`,
      )
      .run(
        id,
        label,
        strength,
        strength,
        Date.now(),
        `About ${label}`,
        Date.now(),
      );
  }

  it('searches beyond the page cap, reports global totals, and keeps a pinned group reachable', async () => {
    for (let index = 0; index < 60; index += 1) {
      addPreference(`topic-${index}`, `topic ${index}`, (index + 1) / 100);
    }
    addPreference('pinned-old', 'needle pinned', 0.01);

    const db = getDb();
    const all = loadStrongestPreferences(db);
    expect(all.counts.primary.positive).toBe(61);
    expect(all.preferences).toHaveLength(50);

    const search = loadStrongestPreferences(db, { query: 'needle' });
    expect(search.matches).toBe(1);
    expect(search.preferences.map((item) => item.id)).toEqual(['pinned-old']);
    expect(search.counts.primary.positive).toBe(61);

    const staleDeepLink = loadStrongestPreferences(db, {
      query: 'no-longer-matches',
      pinnedId: 'pinned-old',
    });
    expect(staleDeepLink.preferences.map((item) => item.id)).toContain(
      'pinned-old',
    );
    const deepLinkPage = (await loadMemoryPage({
      locals: { sessionId: 'test-session' },
      url: new URL(
        'http://localhost/settings/memory?active=no-longer-matches&pref=pinned-old',
      ),
    } as never)) as {
      activeQuery: string;
      preferences: { id: string }[];
    };
    expect(deepLinkPage.activeQuery).toBe('');
    expect(deepLinkPage.preferences.map((item) => item.id)).toContain(
      'pinned-old',
    );

    const broadSearch = loadStrongestPreferences(db, { query: 'topic' });
    expect(broadSearch.matches).toBe(61);
    expect(broadSearch.preferences).toHaveLength(50);
  });

  it('reflects delete, restore, and reset in server search totals', () => {
    addPreference('topic-delete', 'delete me', 0.8);
    addPreference('topic-stay', 'keep me', 0.7);
    const db = getDb();
    expect(loadStrongestPreferences(db, { query: 'me' }).matches).toBe(2);

    expect(
      applySettingsMutation('delete_pref_topic-delete', 'true').success,
    ).toBe(true);
    expect(loadStrongestPreferences(db, { query: 'me' }).matches).toBe(1);
    expect(
      applySettingsMutation('restore_pref_topic-delete', 'true').success,
    ).toBe(true);
    expect(loadStrongestPreferences(db, { query: 'me' }).matches).toBe(2);

    expect(applySettingsMutation('reset_training', 'true').success).toBe(true);
    const reset = loadStrongestPreferences(db, { query: 'me' });
    expect(reset.matches).toBe(0);
    expect(reset.counts.primary.positive).toBe(0);
  });
});
