import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { AiTruncationError } from './client.ts';
import { isPermanentAiError } from './provider-error.ts';
import {
  computeTranslationContentHash,
  getCachedArticleTranslation,
  getPreferredReadingLanguage,
  MAX_TRANSLATION_CHUNKS,
  MAX_TRANSLATION_SOURCE_CHARS,
  resolveArticleTranslationSource,
  setPreferredReadingLanguage,
  splitHtmlIntoTranslationChunks,
  translateArticleWithClient,
  TranslationTooLongError,
  upsertArticleTranslation,
} from './translation.ts';
import {
  areLanguagesEquivalent,
  formatLanguageName,
  getLanguageDirection,
  isRtlLanguage,
} from '#lib/utils/language.ts';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';

describe('language translation helpers', () => {
  it('detects RTL languages and script subtags', () => {
    expect(isRtlLanguage('ar')).toBe(true);
    expect(isRtlLanguage('ar-EG')).toBe(true);
    expect(isRtlLanguage('he')).toBe(true);
    expect(isRtlLanguage('fa')).toBe(true);
    expect(isRtlLanguage('ur')).toBe(true);
    expect(isRtlLanguage('az-Arab')).toBe(true);
    expect(isRtlLanguage('en')).toBe(false);
    expect(isRtlLanguage('de-DE')).toBe(false);
    expect(isRtlLanguage('ja')).toBe(false);
    expect(isRtlLanguage(null)).toBe(false);

    expect(getLanguageDirection('ar')).toBe('rtl');
    expect(getLanguageDirection('he-IL')).toBe('rtl');
    expect(getLanguageDirection('en-US')).toBe('ltr');
    expect(getLanguageDirection('')).toBe('auto');
  });

  it('compares language equivalence across region subtags and Chinese scripts', () => {
    expect(areLanguagesEquivalent('en-US', 'en')).toBe(true);
    expect(areLanguagesEquivalent('de-AT', 'de-DE')).toBe(true);
    expect(areLanguagesEquivalent('de', 'en')).toBe(false);
    expect(areLanguagesEquivalent('zh-Hans', 'zh-Hant')).toBe(false);
    expect(areLanguagesEquivalent('zh-Hans', 'zh-Hans-CN')).toBe(true);
    expect(areLanguagesEquivalent(null, 'en')).toBe(false);
  });

  it('formats human-readable language display names', () => {
    expect(formatLanguageName('de')).toMatch(/German/i);
    expect(formatLanguageName('ja')).toMatch(/Japanese/i);
    expect(formatLanguageName('ar')).toMatch(/Arabic/i);
    expect(formatLanguageName('')).toBe('');
  });
});

describe('translation server helpers', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-translation-unit-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('persists and normalizes preferred_reading_language in app_settings', () => {
    expect(getPreferredReadingLanguage(testDb.db)).toBe('en');

    expect(setPreferredReadingLanguage('  ja-jp  ', 1000, testDb.db)).toBe(
      'ja-JP',
    );
    expect(getPreferredReadingLanguage(testDb.db)).toBe('ja-JP');

    expect(
      setPreferredReadingLanguage('not a valid tag!!!', 2000, testDb.db),
    ).toBeNull();
    expect(getPreferredReadingLanguage(testDb.db)).toBe('ja-JP');
  });

  it('computes deterministic SHA-256 hashes that change when content updates', () => {
    const hash1 = computeTranslationContentHash(
      'Hallo Welt',
      '<p>Erster Absatz.</p>',
    );
    const hash2 = computeTranslationContentHash(
      'Hallo Welt',
      '<p>Erster Absatz.</p>',
    );
    const hash3 = computeTranslationContentHash(
      'Hallo Welt',
      '<p>Aktualisierter Volltext.</p>',
    );

    expect(hash1).toMatch(/^[a-f0-9]{64}$/);
    expect(hash1).toBe(hash2);
    expect(hash3).not.toBe(hash1);
  });

  it('resolves body from content or falls back to summary', () => {
    expect(
      resolveArticleTranslationSource({
        title: 'Title',
        content: '<p>Full body</p>',
        summary: 'Short summary',
      }),
    ).toEqual({ title: 'Title', bodyHtml: '<p>Full body</p>' });

    expect(
      resolveArticleTranslationSource({
        title: 'Title',
        content: '   ',
        summary: '<p>Summary fallback</p>',
      }),
    ).toEqual({ title: 'Title', bodyHtml: '<p>Summary fallback</p>' });
  });

  it('splits large HTML bodies into bounded chunks along block boundaries', () => {
    const paraA = `<p>${'A'.repeat(180)}</p>`;
    const paraB = `<p>${'B'.repeat(180)}</p>`;
    const paraC = `<p>${'C'.repeat(180)}</p>`;
    const chunks = splitHtmlIntoTranslationChunks(paraA + paraB + paraC, 250);

    expect(chunks.length).toBe(3);
    expect(chunks[0]).toBe(paraA);
    expect(chunks[1]).toBe(paraB);
    expect(chunks[2]).toBe(paraC);
  });

  it('translates multi-chunk HTML, detects source language, and sanitizes returned HTML', async () => {
    const completeChatWithMeta = vi
      .fn()
      .mockResolvedValueOnce({
        text: JSON.stringify({
          source_lang: 'de-DE',
          translated_title: 'Hello World',
          translated_html:
            '<p>First paragraph <a href="https://example.com" onclick="alert(1)">link</a><script>evil()</script></p>',
        }),
        model: 'gpt-4o-mini',
        finishReason: 'stop',
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          translated_html:
            '<p>Second paragraph with <img src="https://example.com/img.png" alt="Chart" onerror="xss()"></p>',
        }),
        model: 'gpt-4o-mini',
        finishReason: 'stop',
        usage: { prompt_tokens: 80, completion_tokens: 40 },
      });

    const result = await translateArticleWithClient(
      { completeChatWithMeta },
      {
        title: 'Hallo Welt',
        bodyHtml: `<p>${'Erster Absatz '.repeat(20)}</p><p>${'Zweiter Absatz '.repeat(20)}</p>`,
        sourceLang: null,
        targetLang: 'en',
        maxChunkChars: 350,
      },
    );

    expect(completeChatWithMeta).toHaveBeenCalledTimes(2);
    expect(result.sourceLang).toBe('de-DE');
    expect(result.translatedTitle).toBe('Hello World');
    expect(result.translatedHtml).toContain('First paragraph');
    expect(result.translatedHtml).toContain('href="https://example.com"');
    expect(result.translatedHtml).toContain('https://example.com/img.png');
    expect(result.translatedHtml).not.toContain('<script');
    expect(result.translatedHtml).not.toContain('onclick');
    expect(result.translatedHtml).not.toContain('onerror');
    expect(result.usage).toEqual({
      prompt_tokens: 180,
      completion_tokens: 90,
    });
  });

  it('caches translations keyed by (article_id, target_lang, content_hash) and invalidates on hash change', () => {
    const feedId = insertTestFeed(testDb.db, { language: 'de' });
    const articleId = insertTestArticle(testDb.db, {
      feedId,
      title: 'Originaltitel',
      content: '<p>Originalinhalt</p>',
      language: 'de',
    });

    const hash1 = computeTranslationContentHash(
      'Originaltitel',
      '<p>Originalinhalt</p>',
    );
    const saved = upsertArticleTranslation(
      {
        articleId,
        targetLang: 'en',
        contentHash: hash1,
        sourceLang: 'de',
        translatedTitle: 'Original Title',
        translatedHtml: '<p>Original content</p><script>alert(1)</script>',
        model: 'gpt-4o-mini',
        now: 10_000,
      },
      testDb.db,
    );

    expect(saved.translated_html).not.toContain('<script');

    const hit = getCachedArticleTranslation(articleId, 'en', hash1, testDb.db);
    expect(hit).not.toBeNull();
    expect(hit?.translated_title).toBe('Original Title');
    expect(hit?.source_lang).toBe('de');

    const hash2 = computeTranslationContentHash(
      'Originaltitel',
      '<p>Aktualisierter Volltext</p>',
    );
    expect(
      getCachedArticleTranslation(articleId, 'en', hash2, testDb.db),
    ).toBeNull();
  });

  it('rejects empty or script-only continuation chunks instead of returning truncated HTML', async () => {
    const multiChunkBody = `<p>${'Erster Absatz '.repeat(20)}</p><p>${'Zweiter Absatz '.repeat(20)}</p>`;

    for (const badContinuation of ['', '   ', '<script>evil()</script>']) {
      const completeChatWithMeta = vi
        .fn()
        .mockResolvedValueOnce({
          text: JSON.stringify({
            source_lang: 'de',
            translated_title: 'Hello World',
            translated_html: '<p>First paragraph</p>',
          }),
          model: 'gpt-4o-mini',
          finishReason: 'stop',
        })
        .mockResolvedValueOnce({
          text: JSON.stringify({
            translated_html: badContinuation,
          }),
          model: 'gpt-4o-mini',
          finishReason: 'stop',
        });

      await expect(
        translateArticleWithClient(
          { completeChatWithMeta },
          {
            title: 'Hallo Welt',
            bodyHtml: multiChunkBody,
            targetLang: 'en',
            maxChunkChars: 350,
          },
        ),
      ).rejects.toThrow('AI provider did not return translated HTML content.');
    }
  });

  it('keeps title-only articles working when bodyHtml is empty', async () => {
    const completeChatWithMeta = vi.fn().mockResolvedValueOnce({
      text: JSON.stringify({
        source_lang: 'de',
        translated_title: 'Title Only',
        translated_html: '',
      }),
      model: 'gpt-4o-mini',
      finishReason: 'stop',
    });

    const result = await translateArticleWithClient(
      { completeChatWithMeta },
      {
        title: 'Nur Titel',
        bodyHtml: '',
        targetLang: 'en',
      },
    );

    expect(completeChatWithMeta).toHaveBeenCalledTimes(1);
    expect(result.translatedTitle).toBe('Title Only');
    expect(result.translatedHtml).toBe('');
  });

  it('rejects omitted, non-string, or whitespace-only translated_title on title-only, single-chunk, and multi-chunk articles', async () => {
    const multiChunkBody = `<p>${'Erster Absatz '.repeat(20)}</p><p>${'Zweiter Absatz '.repeat(20)}</p>`;
    const invalidTitlePayloads: Array<Record<string, unknown>> = [
      { source_lang: 'de', translated_html: '<p>Translated body</p>' },
      {
        source_lang: 'de',
        translated_title: null,
        translated_html: '<p>Translated body</p>',
      },
      {
        source_lang: 'de',
        translated_title: 123,
        translated_html: '<p>Translated body</p>',
      },
      {
        source_lang: 'de',
        translated_title: ['Title'],
        translated_html: '<p>Translated body</p>',
      },
      {
        source_lang: 'de',
        translated_title: '',
        translated_html: '<p>Translated body</p>',
      },
      {
        source_lang: 'de',
        translated_title: '   \n\t  ',
        translated_html: '<p>Translated body</p>',
      },
    ];

    const articleCases = [
      { label: 'title-only', bodyHtml: '', maxChunkChars: undefined },
      {
        label: 'single-chunk',
        bodyHtml: '<p>Kurzer Inhalt.</p>',
        maxChunkChars: undefined,
      },
      {
        label: 'multi-chunk',
        bodyHtml: multiChunkBody,
        maxChunkChars: 350,
      },
    ];

    for (const articleCase of articleCases) {
      for (const payload of invalidTitlePayloads) {
        const completeChatWithMeta = vi.fn().mockResolvedValueOnce({
          text: JSON.stringify(
            articleCase.label === 'title-only'
              ? { ...payload, translated_html: '' }
              : payload,
          ),
          model: 'gpt-4o-mini',
          finishReason: 'stop',
        });

        await expect(
          translateArticleWithClient(
            { completeChatWithMeta },
            {
              title: 'Hallo Welt',
              bodyHtml: articleCase.bodyHtml,
              targetLang: 'en',
              maxChunkChars: articleCase.maxChunkChars,
            },
          ),
        ).rejects.toThrow('AI provider did not return a translated title.');

        // Fails fast after the first provider call without fetching continuation chunks.
        expect(completeChatWithMeta).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('allows omitted or blank translated_title for body-only articles with an empty source title', async () => {
    for (const sourceTitle of ['', '   ']) {
      const completeChatWithMeta = vi.fn().mockResolvedValueOnce({
        text: JSON.stringify({
          source_lang: 'de',
          translated_html: '<p>Translated body only</p>',
        }),
        model: 'gpt-4o-mini',
        finishReason: 'stop',
      });

      const result = await translateArticleWithClient(
        { completeChatWithMeta },
        {
          title: sourceTitle,
          bodyHtml: '<p>Nur Inhalt</p>',
          targetLang: 'en',
        },
      );

      expect(completeChatWithMeta).toHaveBeenCalledTimes(1);
      expect(result.translatedTitle).toBe('');
      expect(result.translatedHtml).toContain('Translated body only');
    }

    const withReturnedTitle = vi.fn().mockResolvedValueOnce({
      text: JSON.stringify({
        source_lang: 'de',
        translated_title: `  ${'T'.repeat(1200)}  `,
        translated_html: '<p>Translated body</p>',
      }),
      model: 'gpt-4o-mini',
      finishReason: 'stop',
    });

    const sliced = await translateArticleWithClient(
      { completeChatWithMeta: withReturnedTitle },
      {
        title: '',
        bodyHtml: '<p>Nur Inhalt</p>',
        targetLang: 'en',
      },
    );
    expect(sliced.translatedTitle).toHaveLength(1000);
  });

  it('accepts a non-empty translated_title that matches the source title', async () => {
    const completeChatWithMeta = vi.fn().mockResolvedValueOnce({
      text: JSON.stringify({
        source_lang: 'de',
        translated_title: 'SQLite',
        translated_html: '<p>Database notes</p>',
      }),
      model: 'gpt-4o-mini',
      finishReason: 'stop',
    });

    const result = await translateArticleWithClient(
      { completeChatWithMeta },
      {
        title: 'SQLite',
        bodyHtml: '<p>Datenbanknotizen</p>',
        targetLang: 'en',
      },
    );

    expect(result.translatedTitle).toBe('SQLite');
    expect(result.translatedHtml).toContain('Database notes');
  });

  it('parses repaired provider JSON via parseLlmJsonObject and wraps invalid JSON without leaking SyntaxError', async () => {
    const repairedComplete = vi.fn().mockResolvedValueOnce({
      text: [
        '<think>Considering { "ignored": true }</think>',
        'Here is the translation:',
        '```json',
        '{',
        '  "source_lang": "de",',
        '  "translated_title": "Repaired Title",',
        '  "translated_html": "<p>Line 1',
        'Line 2</p>",',
        '}',
        '```',
      ].join('\n'),
      model: 'gpt-4o-mini',
      finishReason: 'stop',
    });

    const repaired = await translateArticleWithClient(
      { completeChatWithMeta: repairedComplete },
      {
        title: 'Titel',
        bodyHtml: '<p>Zeile 1</p>',
        targetLang: 'en',
      },
    );
    expect(repaired.translatedTitle).toBe('Repaired Title');
    expect(repaired.translatedHtml).toContain('Line 1');

    const invalidComplete = vi.fn().mockResolvedValueOnce({
      text: 'prefix {not: valid json} suffix',
      model: 'gpt-4o-mini',
      finishReason: 'stop',
    });

    let caught: unknown;
    try {
      await translateArticleWithClient(
        { completeChatWithMeta: invalidComplete },
        {
          title: 'Titel',
          bodyHtml: '<p>Text</p>',
          targetLang: 'en',
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(SyntaxError);
    expect((caught as Error).message).toBe(
      'AI provider returned invalid translation JSON.',
    );
  });

  it('throws permanent AiTruncationError when finishReason is length', async () => {
    const completeChatWithMeta = vi.fn().mockResolvedValueOnce({
      text: '{"source_lang":"de","translated_title":"Truncated"',
      model: 'gpt-4o-mini',
      finishReason: 'length',
    });

    let caught: unknown;
    try {
      await translateArticleWithClient(
        { completeChatWithMeta },
        {
          title: 'Titel',
          bodyHtml: '<p>Text</p>',
          targetLang: 'en',
        },
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AiTruncationError);
    expect(isPermanentAiError(caught)).toBe(true);
  });

  it('enforces post-render size and MAX_TRANSLATION_CHUNKS caps with zero provider calls', async () => {
    const linkHeavyHtml = Array.from(
      { length: 700 },
      (_, i) => `<p><a href="https://example.com/${i}">x</a></p>`,
    ).join('');
    expect(linkHeavyHtml.length).toBeLessThan(MAX_TRANSLATION_SOURCE_CHARS);

    const completeChatWithMeta = vi.fn();
    let expandedError: unknown;
    try {
      await translateArticleWithClient(
        { completeChatWithMeta },
        {
          title: 'Links',
          bodyHtml: linkHeavyHtml,
          targetLang: 'en',
        },
      );
    } catch (error) {
      expandedError = error;
    }
    expect(expandedError).toBeInstanceOf(TranslationTooLongError);
    expect(isPermanentAiError(expandedError)).toBe(true);
    expect(completeChatWithMeta).not.toHaveBeenCalled();

    // Custom maxChunkChars must still respect MAX_TRANSLATION_CHUNKS.
    const manyParagraphs = Array.from(
      { length: MAX_TRANSLATION_CHUNKS + 1 },
      (_, i) => `<p>${String(i).repeat(210)}</p>`,
    ).join('');
    let chunkCapError: unknown;
    try {
      await translateArticleWithClient(
        { completeChatWithMeta },
        {
          title: 'Many chunks',
          bodyHtml: manyParagraphs,
          targetLang: 'en',
          maxChunkChars: 200,
        },
      );
    } catch (error) {
      chunkCapError = error;
    }
    expect(chunkCapError).toBeInstanceOf(TranslationTooLongError);
    expect(completeChatWithMeta).not.toHaveBeenCalled();
  });

  it('resolves relative URLs against baseUrl and preserves them when baseUrl is empty or undefined', async () => {
    const completeChatWithMeta = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        source_lang: 'de',
        translated_title: 'Relative Media',
        translated_html:
          '<p><a href="/docs/guide">Guide</a> <img src="images/pic.png" alt="Pic"></p>',
      }),
      model: 'gpt-4o-mini',
      finishReason: 'stop',
    });

    const withBase = await translateArticleWithClient(
      { completeChatWithMeta },
      {
        title: 'Medien',
        bodyHtml: '<p><a href="/docs/guide">Anleitung</a></p>',
        baseUrl: 'https://blog.example.com/posts/hello',
        targetLang: 'en',
      },
    );
    expect(withBase.translatedHtml).toContain(
      'href="https://blog.example.com/docs/guide"',
    );
    expect(withBase.translatedHtml).toContain(
      'src="https://blog.example.com/posts/images/pic.png"',
    );

    const withoutBase = await translateArticleWithClient(
      { completeChatWithMeta },
      {
        title: 'Medien',
        bodyHtml: '<p><a href="/docs/guide">Anleitung</a></p>',
        baseUrl: '',
        targetLang: 'en',
      },
    );
    expect(withoutBase.translatedHtml).toContain('href="/docs/guide"');
    expect(withoutBase.translatedHtml).toContain('src="images/pic.png"');

    const feedId = insertTestFeed(testDb.db, { language: 'de' });
    const articleId = insertTestArticle(testDb.db, {
      feedId,
      title: 'Medien',
      content: '<p><a href="/docs/guide">Anleitung</a></p>',
      language: 'de',
    });
    const hash = computeTranslationContentHash(
      'Medien',
      '<p><a href="/docs/guide">Anleitung</a></p>',
    );
    const saved = upsertArticleTranslation(
      {
        articleId,
        targetLang: 'en',
        contentHash: hash,
        sourceLang: 'de',
        translatedTitle: 'Relative Media',
        translatedHtml: '<p><a href="/docs/guide">Guide</a></p>',
        model: 'gpt-4o-mini',
        baseUrl: 'https://blog.example.com/posts/hello',
      },
      testDb.db,
    );
    expect(saved.translated_html).toContain(
      'href="https://blog.example.com/docs/guide"',
    );
  });
});
