import { flushSync, mount, tick, unmount } from 'svelte';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveBox } from '#lib/test-utils/reactive-props.svelte.ts';

const navMocks = vi.hoisted(() => ({
  invalidateAll: vi.fn(async () => undefined),
}));

const pageState = vi.hoisted(() => ({
  page: { url: new URL('http://localhost/settings/memory') },
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

vi.mock('$app/navigation', () => ({
  invalidateAll: navMocks.invalidateAll,
}));

vi.mock('$app/state', () => pageState);

vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));

import MemoryPage from './+page.svelte';
import { load } from './+page.server';
import type { PageData } from './$types';
import { applySettingsMutation } from '#lib/server/settings.ts';
import { getDb } from '#lib/server/db/index.ts';

describe('/settings/memory', () => {
  let testDb: TestDbHandle;
  let domEnv: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-memory-dom-');
  });

  beforeEach(() => {
    testDb.reset();
    pageState.page.url = new URL('http://localhost/settings/memory');
    domEnv = setupDomTestEnv();
    navMocks.invalidateAll.mockReset();
    navMocks.invalidateAll.mockImplementation(async () => undefined);
    csrfMocks.fetchWithCsrf.mockReset();
    csrfMocks.fetchWithCsrf.mockImplementation(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          key: string;
          value: string;
        };
        const result = applySettingsMutation(body.key, body.value);
        return new Response(JSON.stringify(result), {
          status: result.success ? 200 : 400,
          headers: { 'content-type': 'application/json' },
        });
      },
    );
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    domEnv.cleanup();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  function normalizedText(root: Element | null): string {
    return (root?.textContent ?? '').replace(/\s+/g, ' ').trim();
  }

  async function loadMemory() {
    return (await load({
      locals: { sessionId: 'test-session' },
    } as never)) as PageData;
  }

  async function mountRankingControls() {
    mounted = mount(MemoryPage, {
      target: domEnv.container,
      props: { data: await loadMemory() },
    });
    flushSync();
    return {
      input: domEnv.container.querySelector<HTMLInputElement>(
        '#auto-hide-strong-dislikes',
      )!,
      select: domEnv.container.querySelector<HTMLSelectElement>(
        '#reading-interest-mode',
      )!,
    };
  }

  function toggle(input: HTMLInputElement) {
    input.checked = !input.checked;
    input.dispatchEvent(new domEnv.window.Event('change', { bubbles: true }));
    flushSync();
  }

  it('lets an empty Memory turn off future automatic hides and review older ones', async () => {
    const { input } = await mountRankingControls();
    expect(normalizedText(domEnv.container)).toContain(
      'No preferences learned yet',
    );
    expect(input.checked).toBe(true);
    expect(normalizedText(input.closest('label'))).toContain(
      'Automatically hide articles that match strong learned dislikes',
    );
    const help = domEnv.document.getElementById(
      input.getAttribute('aria-describedby')!,
    );
    expect(normalizedText(help)).toContain('only stops future automatic hides');
    expect(normalizedText(help)).toContain(
      'ranking, and your filter rules still apply',
    );
    expect(help?.querySelector('a')?.getAttribute('href')).toBe(
      '/recovery?reason=preference_model',
    );

    toggle(input);
    await vi.waitFor(() => {
      expect(
        normalizedText(domEnv.container.querySelector('[role="status"]')),
      ).toContain('Automatic hiding for strong dislikes is off.');
    });
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key: 'auto_hide_strong_dislikes',
        value: 'false',
      }),
    });
    expect(input.checked).toBe(false);
    expect((await loadMemory()).autoHideStrongDislikes).toBe(false);
  });

  it('shows the saved off state alongside learned preferences and can turn it back on', async () => {
    const now = Date.now();
    getDb()
      .prepare(
        `INSERT INTO user_preference_memory
        (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at)
       VALUES ('topic-ads', 'ads', 'topic', 'negative', 0.9, 1.8, 5, ?, ?)`,
      )
      .run(now, now);
    applySettingsMutation('auto_hide_strong_dislikes', 'false');
    const { input } = await mountRankingControls();
    expect(input.checked).toBe(false);
    expect(
      domEnv.document.getElementById('pref-card-topic-ads'),
    ).not.toBeNull();

    toggle(input);
    await vi.waitFor(() => {
      expect(
        normalizedText(domEnv.container.querySelector('[role="status"]')),
      ).toContain('Automatic hiding for strong dislikes is on.');
    });
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/settings',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          key: 'auto_hide_strong_dislikes',
          value: 'true',
        }),
      }),
    );
    expect(input.checked).toBe(true);
    expect((await loadMemory()).autoHideStrongDislikes).toBe(true);
    expect(
      domEnv.document.getElementById('pref-card-topic-ads'),
    ).not.toBeNull();
  });

  it('guards a pending save and rolls back the checkbox on failure without losing focus', async () => {
    const { input } = await mountRankingControls();
    const save = Promise.withResolvers<Response>();
    csrfMocks.fetchWithCsrf.mockReturnValueOnce(save.promise);
    input.focus();
    toggle(input);
    expect(input.checked).toBe(false);
    expect(input.getAttribute('aria-busy')).toBe('true');
    expect(input.getAttribute('aria-disabled')).toBe('true');
    const click = new domEnv.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

    save.resolve(new Response(null, { status: 500 }));
    await vi.waitFor(() => {
      expect(
        normalizedText(domEnv.container.querySelector('[role="alert"]')),
      ).toContain('Could not save automatic hiding.');
    });
    expect(input.checked).toBe(true);
    expect(input.getAttribute('aria-busy')).toBe('false');
    expect(input.getAttribute('aria-disabled')).toBe('false');
    expect(domEnv.document.activeElement).toBe(input);
  });

  function chooseMode(select: HTMLSelectElement, value: string) {
    select.querySelector<HTMLOptionElement>(
      `option[value="${value}"]`,
    )!.selected = true;
    select.dispatchEvent(new domEnv.window.Event('change', { bubbles: true }));
    flushSync();
  }

  it('explains the local bonus on empty Memory and persists all three modes', async () => {
    const { select } = await mountRankingControls();
    expect(select.value).toBe('reading');
    expect(
      normalizedText(
        domEnv.container.querySelector('label[for="reading-interest-mode"]'),
      ),
    ).toBe('Recent reading in local ranking');
    const help = normalizedText(
      domEnv.document.getElementById(select.getAttribute('aria-describedby')!),
    );
    expect(help).toContain('90 days');
    expect(help).toContain('regular preference learning');
    expect(help).toContain('counts as a deep read');
    expect(help).toContain('selected text and your notes');
    for (const value of ['highlights', 'off', 'reading']) {
      chooseMode(select, value);
      await vi.waitFor(() => {
        expect(select.getAttribute('aria-busy')).toBe('false');
        expect(
          normalizedText(domEnv.container.querySelector('[role="status"]')),
        ).toContain('Scores will refresh in the background.');
      });
      expect(csrfMocks.fetchWithCsrf).toHaveBeenLastCalledWith(
        '/api/settings',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: 'reading_interest_mode', value }),
        },
      );
      expect(select.value).toBe(value);
      expect((await loadMemory()).readingInterestMode).toBe(value);
    }
  });

  it('keeps focus, guards pending changes, and restores the saved mode after a failure', async () => {
    applySettingsMutation('reading_interest_mode', 'off');
    const { select, input } = await mountRankingControls();
    expect(select.value).toBe('off');
    const save = Promise.withResolvers<Response>();
    csrfMocks.fetchWithCsrf.mockReturnValueOnce(save.promise);
    select.focus();
    chooseMode(select, 'highlights');
    expect(select.getAttribute('aria-busy')).toBe('true');
    expect(select.getAttribute('aria-disabled')).toBe('true');
    expect(input.getAttribute('aria-disabled')).toBe('true');
    chooseMode(select, 'reading');
    expect(select.value).toBe('highlights');
    expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    save.reject(new Error('Network unavailable'));
    await vi.waitFor(() => {
      expect(
        normalizedText(domEnv.container.querySelector('[role="alert"]')),
      ).toContain('Could not save your recent reading setting.');
    });
    expect(select.value).toBe('off');
    expect(select.getAttribute('aria-disabled')).toBe('false');
    expect(input.getAttribute('aria-disabled')).toBe('false');
    expect(domEnv.document.activeElement).toBe(select);
  });

  it('matches server reload output on optimistic mixed-polarity delete and restore', async () => {
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO user_preference_memory
         (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at)
       VALUES
         ('obit-pos', 'negative_filter:obituary', 'negative_filter', 'positive', 1.0, 1.6, 5, ?, 'Boosted tributes.', ?),
         ('obit-neg', 'negative_filter:obituary', 'negative_filter', 'negative', 1.0, 1.35, 3, ?, 'Hid routine notices.', ?)`,
    ).run(now, now, now, now);

    const initialData = (await load({
      locals: { sessionId: 'test-session' },
    } as never)) as PageData;
    const dataBox = createReactiveBox(initialData);

    mounted = mount(MemoryPage, {
      target: domEnv.container,
      props: {
        get data() {
          return dataBox.current;
        },
      },
    });
    flushSync();

    expect(normalizedText(domEnv.container)).toContain(
      '25% net strength · 5 positive · 3 negative',
    );

    // 1. Delete mixed-polarity rule optimistically (invalidateAll stays a no-op first)
    const deleteBtn = domEnv.document.getElementById('delete-pref-obit-pos');
    expect(deleteBtn).not.toBeNull();
    deleteBtn?.dispatchEvent(
      new domEnv.window.Event('click', { bubbles: true }),
    );
    await tick();
    flushSync();

    const confirmBtn = domEnv.document.getElementById(
      'confirm-delete-pref-obit-pos',
    );
    expect(confirmBtn).not.toBeNull();
    confirmBtn?.dispatchEvent(
      new domEnv.window.Event('click', { bubbles: true }),
    );
    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
      expect(
        domEnv.document.getElementById('restore-pref-obit-pos'),
      ).not.toBeNull();
    });
    flushSync();

    const optimisticArchivedText = normalizedText(
      domEnv.document.querySelector(
        'section[aria-labelledby="archived-preferences-heading"]',
      ),
    );
    expect(optimisticArchivedText).toContain('Archived Preferences (1)');
    expect(optimisticArchivedText).toContain('Content Filter (Allowed)');
    expect(optimisticArchivedText).toContain(
      '25% net strength · 5 positive · 3 negative',
    );

    // Compare against server reload
    const reloadedAfterDelete = (await load({
      locals: { sessionId: 'test-session' },
    } as never)) as PageData;
    dataBox.current = reloadedAfterDelete;
    flushSync();

    const serverArchivedText = normalizedText(
      domEnv.document.querySelector(
        'section[aria-labelledby="archived-preferences-heading"]',
      ),
    );
    expect(optimisticArchivedText).toBe(serverArchivedText);

    // 2. Restore mixed-polarity rule optimistically and compare against server reload
    const restoreBtn = domEnv.document.getElementById('restore-pref-obit-pos');
    expect(restoreBtn).not.toBeNull();
    restoreBtn?.dispatchEvent(
      new domEnv.window.Event('click', { bubbles: true }),
    );
    await vi.waitFor(() => {
      expect(csrfMocks.fetchWithCsrf).toHaveBeenCalledTimes(2);
      expect(
        domEnv.document.getElementById('delete-pref-obit-pos'),
      ).not.toBeNull();
    });
    flushSync();

    expect(
      domEnv.document.querySelector(
        'section[aria-labelledby="archived-preferences-heading"]',
      ),
    ).toBeNull();
    const optimisticActiveText = normalizedText(
      domEnv.document.querySelector(
        'section[aria-labelledby="primary-preferences-heading"]',
      ),
    );

    const reloadedAfterRestore = (await load({
      locals: { sessionId: 'test-session' },
    } as never)) as PageData;
    dataBox.current = reloadedAfterRestore;
    flushSync();

    const serverActiveText = normalizedText(
      domEnv.document.querySelector(
        'section[aria-labelledby="primary-preferences-heading"]',
      ),
    );
    expect(optimisticActiveText).toBe(serverActiveText);
  });

  it('reveals and focuses a collapsed phrase card when navigated with ?pref=<id>', async () => {
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO user_preference_memory
        (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'topic-rust',
      'rust',
      'topic',
      'positive',
      0.8,
      1.6,
      4,
      now - 1_000,
      now - 5_000,
    );
    db.prepare(
      `INSERT INTO user_preference_memory
        (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'phrase-partner',
      'phrase:partner:spotlight',
      'phrase',
      'negative',
      0.9,
      1.8,
      5,
      now - 1_000,
      now - 5_000,
    );

    const { load } = await import('./+page.server.ts');
    const initialData = (await load({
      locals: { sessionId: 'test-session' },
    } as never)) as PageData;

    pageState.page.url = new URL(
      'http://localhost/settings/memory?pref=phrase-partner',
    );

    const mounted = mount(MemoryPage, {
      target: domEnv.container,
      props: {
        data: initialData,
      },
    });
    flushSync();

    try {
      await vi.waitFor(() => {
        const card = domEnv.document.getElementById('pref-card-phrase-partner');
        expect(card).not.toBeNull();
        expect(card?.getAttribute('data-highlighted')).toBe('true');
        expect(domEnv.document.activeElement?.id).toBe(
          'pref-card-phrase-partner',
        );
      });
    } finally {
      void unmount(mounted);
    }
  });

  it('shows server totals for truncated lists and searches the whole archive', async () => {
    const db = getDb();
    const now = Date.now();
    const active = db.prepare(
      `INSERT INTO user_preference_memory
        (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at)
       VALUES (?, ?, 'topic', 'positive', ?, ?, 1, ?, ?)`,
    );
    const archived = db.prepare(
      `INSERT INTO user_preference_memory_archive
        (original_id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced,
         created_at, archive_reason, archived_at)
       VALUES (?, ?, 'topic', 'positive', 0.5, 0.5, 1, ?, ?, 'user_deleted', ?)`,
    );
    for (let i = 0; i < 60; i += 1) {
      const strength = (i + 1) / 100;
      active.run(`p${i}`, `active${i}`, strength, strength, now, now);
      archived.run(`a${i}`, `gone${i}`, now, now, now + i);
    }
    const loadAt = async (search: string) =>
      (await load({
        locals: { sessionId: 'test-session' },
        url: new URL(`http://localhost/settings/memory${search}`),
      } as never)) as PageData;

    mounted = mount(MemoryPage, {
      target: domEnv.container,
      props: { data: await loadAt('') },
    });
    flushSync();

    const text = normalizedText(domEnv.container);
    expect(text).toContain('All (60)');
    expect(text).toContain('Showing 50 of 60 topics, authors, and signals');
    expect(text).toContain('Archived Preferences (60)');
    expect(text).toContain('newest 50 of 60');
    // The strongest are sent; the weakest only when linked to directly.
    expect(domEnv.document.getElementById('delete-pref-p59')).not.toBeNull();
    expect(domEnv.document.getElementById('delete-pref-p0')).toBeNull();
    const pinned = await loadAt('?pref=p0');
    expect(pinned.preferences?.map((item) => item.id)).toContain('p0');
    expect(pinned.preferences).toHaveLength(51);

    const weakMatch = await loadAt('?active=active0');
    expect(weakMatch.activeMatches).toBe(1);
    expect(weakMatch.counts?.primary.positive).toBe(60);
    expect(weakMatch.preferences?.map((item) => item.id)).toEqual(['p0']);
    const broadMatch = await loadAt('?active=active&archived=gone0');
    expect(broadMatch.activeMatches).toBe(60);
    expect(broadMatch.preferences).toHaveLength(50);
    expect(broadMatch.archivedMatches).toBe(1);
    const noMatch = await loadAt('?active=not-a-preference');
    expect(noMatch.activeMatches).toBe(0);
    expect(noMatch.preferences).toHaveLength(0);

    await unmount(mounted!);
    mounted = null;
    mounted = mount(MemoryPage, {
      target: domEnv.container,
      props: { data: weakMatch },
    });
    flushSync();
    expect(normalizedText(domEnv.container)).toContain('Found 1 active match');
    expect(domEnv.document.getElementById('delete-pref-p0')).not.toBeNull();
    expect(domEnv.document.getElementById('delete-pref-p59')).toBeNull();
    await unmount(mounted!);
    mounted = mount(MemoryPage, {
      target: domEnv.container,
      props: { data: noMatch },
    });
    flushSync();
    expect(normalizedText(domEnv.container)).toContain(
      'No active preferences match “not-a-preference”.',
    );
    expect(normalizedText(domEnv.container)).toContain('Clear search');

    // The oldest archived entry is beyond the loaded page but still searchable.
    const found = await loadAt('?archived=GONE0');
    expect(found.archivedMatches).toBe(1);
    expect(found.archivedTotal).toBe(60);
    expect(found.archivedPreferences?.map((item) => item.id)).toEqual(['a0']);

    // Restoring a different label updates the library count and keeps the
    // current search scoped to the original match, even before a reload.
    await unmount(mounted!);
    mounted = mount(MemoryPage, {
      target: domEnv.container,
      props: { data: await loadAt('?active=active0&archived=gone0') },
    });
    flushSync();
    domEnv.document.getElementById('restore-pref-a0')?.click();
    await vi.waitFor(() => {
      expect(normalizedText(domEnv.container)).toContain(
        'Found 1 active match across 61 learned preferences',
      );
    });
    expect(domEnv.document.getElementById('delete-pref-p0')).not.toBeNull();
    expect(domEnv.document.getElementById('delete-pref-a0')).toBeNull();
  });

  it('does not count other matches as hidden phrases or discard an active search draft on refresh', async () => {
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO user_preference_memory
        (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at)
       VALUES
        ('topic-found', 'topic:blue_moons', 'topic', 'positive', 0.8, 0.8, 1, ?, ?),
        ('phrase-found', 'phrase:blue_sky', 'phrase', 'positive', 0.8, 0.8, 1, ?, ?)`,
    ).run(now, now, now, now);
    const loadSearch = async (active: string) =>
      (await load({
        locals: { sessionId: 'test-session' },
        url: new URL(`http://localhost/settings/memory?active=${active}`),
      } as never)) as PageData;
    const box = createReactiveBox(await loadSearch('blue'));
    mounted = mount(MemoryPage, {
      target: domEnv.container,
      props: {
        get data() {
          return box.current;
        },
      },
    });
    flushSync();
    const text = normalizedText(domEnv.container);
    expect(text).toContain('Found 2 active matches');
    expect(text).toContain('Matching Title Phrases (1)');
    expect(text).not.toContain('Showing 1 matching phrases');
    expect(text).not.toContain('Showing 1 matching topics');
    expect(text).toContain('All matches (2)');
    expect(text).not.toContain('Preferred (');
    const phraseToggle = domEnv.document.querySelector<HTMLButtonElement>(
      '[aria-labelledby="phrase-preferences-heading"] button[aria-expanded]',
    )!;
    expect(phraseToggle.getAttribute('aria-expanded')).toBe('true');
    expect(
      domEnv.document.getElementById('delete-pref-phrase-found'),
    ).not.toBeNull();
    phraseToggle.click();
    await tick();
    expect(phraseToggle.getAttribute('aria-expanded')).toBe('false');

    const input = domEnv.document.getElementById(
      'active-preferences-search',
    ) as HTMLInputElement;
    input.value = 'sky';
    input.dispatchEvent(new domEnv.window.Event('input', { bubbles: true }));
    await tick();
    db.prepare(
      "DELETE FROM user_preference_memory WHERE id = 'topic-found'",
    ).run();
    box.current = await loadSearch('blue');
    flushSync();
    expect(normalizedText(domEnv.container)).toContain('Found 1 active match');
    expect(input.value).toBe('sky');
    expect(phraseToggle.getAttribute('aria-expanded')).toBe('false');
    box.current = await loadSearch('moons');
    flushSync();
    expect(input.value).toBe('moons');
  });

  it('exposes keyboard usable search and clear actions while matches are shown', async () => {
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO user_preference_memory
        (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at)
       VALUES ('search-visible', 'searchable topic', 'topic', 'positive', 0.8, 0.8, 1, ?, ?)`,
    ).run(now, now);
    const data = (await load({
      locals: { sessionId: 'test-session' },
      url: new URL('http://localhost/settings/memory?active=searchable'),
    } as never)) as PageData;
    mounted = mount(MemoryPage, { target: domEnv.container, props: { data } });
    flushSync();

    const input = domEnv.document.getElementById(
      'active-preferences-search',
    ) as HTMLInputElement | null;
    const form = input?.closest('form') as HTMLFormElement | null;
    const submit = form?.querySelector('button[type="submit"]');
    const clear = [...(form?.querySelectorAll('button') ?? [])].find((button) =>
      button.textContent?.includes('Clear search'),
    );
    expect(
      domEnv.document.querySelector('label[for="active-preferences-search"]')
        ?.textContent,
    ).toContain('Search all learned preferences');
    expect(submit?.textContent).toContain('Search');
    expect(clear).not.toBeUndefined();
    expect(normalizedText(domEnv.container)).toContain('Found 1 active match');

    const avoidedFilter = [...domEnv.document.querySelectorAll('button')].find(
      (button) => button.textContent?.includes('Avoided'),
    );
    avoidedFilter?.dispatchEvent(
      new domEnv.window.MouseEvent('click', { bubbles: true }),
    );
    await tick();
    flushSync();
    expect(normalizedText(domEnv.container)).toContain(
      'No avoided preferences match this filter.',
    );
    const resetPolarity = [...domEnv.document.querySelectorAll('button')].find(
      (button) => button.textContent?.includes('Show all matching preferences'),
    );
    expect(resetPolarity).toBeDefined();
    resetPolarity?.dispatchEvent(
      new domEnv.window.MouseEvent('click', { bubbles: true }),
    );
    await tick();
    expect(
      domEnv.document.getElementById('delete-pref-search-visible'),
    ).not.toBeNull();

    let submitted = false;
    form?.addEventListener('submit', (event) => {
      event.preventDefault();
      submitted = true;
    });
    form?.dispatchEvent(
      new domEnv.window.Event('submit', { bubbles: true, cancelable: true }),
    );
    expect(submitted).toBe(true);

    const requestSubmit = vi.fn();
    if (form) form.requestSubmit = requestSubmit;
    clear?.dispatchEvent(
      new domEnv.window.MouseEvent('click', { bubbles: true }),
    );
    await tick();
    expect(input?.value).toBe('');
    expect(requestSubmit).toHaveBeenCalledTimes(1);
  });
});
