import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import {
  KEYWORD_SPOTLIGHTS_SETTING_KEY,
  MAX_KEYWORD_SPOTLIGHT_LENGTH,
  MAX_KEYWORD_SPOTLIGHT_TERMS,
  parseKeywordSpotlightsInput,
  parseStoredKeywordSpotlights,
} from '#lib/utils/keyword-spotlights.ts';

describe('keyword spotlights parsing and settings persistence', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-keyword-spotlights-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('normalizes valid terms by trimming, dropping blank lines, and deduplicating case-insensitively', () => {
    const parsed = parseKeywordSpotlightsInput(
      '\n  local-first  \r\n\nSQLite\nsqlite\n  SvelteKit  \nLOCAL-FIRST\n',
    );
    expect(parsed).toEqual({
      valid: true,
      terms: ['local-first', 'SQLite', 'SvelteKit'],
      raw: 'local-first\nSQLite\nSvelteKit',
    });

    expect(
      parseStoredKeywordSpotlights('  Rust  \n\nrust\nWebAssembly'),
    ).toEqual({
      raw: 'Rust\nWebAssembly',
      terms: ['Rust', 'WebAssembly'],
    });
    expect(parseStoredKeywordSpotlights(null)).toEqual({ raw: '', terms: [] });
  });

  it('rejects terms shorter than 2 characters, longer than 80 characters, or exceeding 50 unique terms', () => {
    const tooShort = parseKeywordSpotlightsInput('SQLite\na\nSvelteKit');
    expect(tooShort.valid).toBe(false);
    if (!tooShort.valid) {
      expect(tooShort.error).toContain('at least 2 characters');
    }

    const tooLong = parseKeywordSpotlightsInput(
      'x'.repeat(MAX_KEYWORD_SPOTLIGHT_LENGTH + 1),
    );
    expect(tooLong.valid).toBe(false);
    if (!tooLong.valid) {
      expect(tooLong.error).toContain('80 characters or fewer');
    }

    const exactMax = Array.from(
      { length: MAX_KEYWORD_SPOTLIGHT_TERMS },
      (_, idx) => `topic-${idx + 1}`,
    );
    const fiftyWithDuplicate = parseKeywordSpotlightsInput(
      [...exactMax, 'TOPIC-1'].join('\n'),
    );
    expect(fiftyWithDuplicate.valid).toBe(true);
    if (fiftyWithDuplicate.valid) {
      expect(fiftyWithDuplicate.terms).toHaveLength(
        MAX_KEYWORD_SPOTLIGHT_TERMS,
      );
    }

    const fiftyOne = parseKeywordSpotlightsInput(
      [...exactMax, 'topic-51'].join('\n'),
    );
    expect(fiftyOne.valid).toBe(false);
    if (!fiftyOne.valid) {
      expect(fiftyOne.error).toContain('at most 50 spotlight terms');
    }
  });

  it('persists, reloads across routes, preserves saved terms on validation errors, and clears via POST /api/settings', async () => {
    const { POST: settingsPost } = await import('../api/settings/+server.ts');
    const { load: layoutLoad } = await import('../+layout.server.ts');
    const { load: settingsLoad } = await import('./+page.server.ts');

    const saveRes = await settingsPost({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: KEYWORD_SPOTLIGHTS_SETTING_KEY,
          value: '  local-first  \n\nSQLite\nsqlite\nSvelteKit\n',
        }),
      }),
      locals: { sessionId: 'sess-1', userId: 'admin' },
    } as never);

    expect(saveRes.status).toBe(200);
    expect(await saveRes.json()).toEqual({
      success: true,
      keywordSpotlights: 'local-first\nSQLite\nSvelteKit',
      keywordSpotlightTerms: ['local-first', 'SQLite', 'SvelteKit'],
      message: 'Keyword spotlights saved.',
    });

    const loadedSettings = (await settingsLoad({
      locals: { sessionId: 'sess-1', userId: 'admin' },
    } as never)) as { keywordSpotlights: string };
    expect(loadedSettings.keywordSpotlights).toBe(
      'local-first\nSQLite\nSvelteKit',
    );

    const layoutData = (await layoutLoad({
      locals: { sessionId: 'sess-1', userId: 'admin' },
      depends: () => undefined,
    } as never)) as {
      globalSettings: { keywordSpotlights: string[] };
    };
    expect(layoutData.globalSettings.keywordSpotlights).toEqual([
      'local-first',
      'SQLite',
      'SvelteKit',
    ]);

    // Invalid update returns 400 and does NOT overwrite previously saved terms
    const invalidRes = await settingsPost({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: KEYWORD_SPOTLIGHTS_SETTING_KEY,
          value: 'x',
        }),
      }),
      locals: { sessionId: 'sess-1', userId: 'admin' },
    } as never);

    expect(invalidRes.status).toBe(400);
    const invalidJson = (await invalidRes.json()) as {
      success: boolean;
      message?: string;
    };
    expect(invalidJson.success).toBe(false);
    expect(invalidJson.message).toContain('at least 2 characters');

    const afterInvalidLayout = (await layoutLoad({
      locals: { sessionId: 'sess-1', userId: 'admin' },
      depends: () => undefined,
    } as never)) as {
      globalSettings: { keywordSpotlights: string[] };
    };
    expect(afterInvalidLayout.globalSettings.keywordSpotlights).toEqual([
      'local-first',
      'SQLite',
      'SvelteKit',
    ]);

    // Clearing all lines clears the stored spotlight terms
    const clearRes = await settingsPost({
      request: new Request('http://localhost/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: KEYWORD_SPOTLIGHTS_SETTING_KEY,
          value: '   \n\n  ',
        }),
      }),
      locals: { sessionId: 'sess-1', userId: 'admin' },
    } as never);

    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({
      success: true,
      keywordSpotlights: '',
      keywordSpotlightTerms: [],
      message: 'Keyword spotlights cleared.',
    });

    const clearedLayout = (await layoutLoad({
      locals: { sessionId: 'sess-1', userId: 'admin' },
      depends: () => undefined,
    } as never)) as {
      globalSettings: { keywordSpotlights: string[] };
    };
    expect(clearedLayout.globalSettings.keywordSpotlights).toEqual([]);
  });
});
