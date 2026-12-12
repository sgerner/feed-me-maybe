import { describe, expect, it } from 'vitest';
import {
  MAX_LANGUAGE_TAG_LENGTH,
  normalizeBcp47Tag,
  resolveArticleLanguage,
} from './language.ts';

describe('language utilities', () => {
  it('canonicalizes valid BCP-47 language tags', () => {
    expect(normalizeBcp47Tag('en')).toBe('en');
    expect(normalizeBcp47Tag('EN-us')).toBe('en-US');
    expect(normalizeBcp47Tag('  fr-fr  ')).toBe('fr-FR');
    expect(normalizeBcp47Tag('zh-hant-tw')).toBe('zh-Hant-TW');
    expect(normalizeBcp47Tag('ja')).toBe('ja');
    expect(normalizeBcp47Tag('ar')).toBe('ar');
    expect(normalizeBcp47Tag('he-IL')).toBe('he-IL');
  });

  it('rejects empty, malformed, overlong, private-use, and non-specific tags', () => {
    expect(normalizeBcp47Tag(null)).toBeNull();
    expect(normalizeBcp47Tag(undefined)).toBeNull();
    expect(normalizeBcp47Tag('')).toBeNull();
    expect(normalizeBcp47Tag('   ')).toBeNull();
    expect(normalizeBcp47Tag('und')).toBeNull();
    expect(normalizeBcp47Tag('UND-US')).toBeNull();
    expect(normalizeBcp47Tag('mul')).toBeNull();
    expect(normalizeBcp47Tag('mis')).toBeNull();
    expect(normalizeBcp47Tag('zxx')).toBeNull();
    expect(normalizeBcp47Tag('qaa')).toBeNull();
    expect(normalizeBcp47Tag('qtz-Latn')).toBeNull();
    expect(normalizeBcp47Tag('en_US')).toBeNull();
    expect(normalizeBcp47Tag('not a tag')).toBeNull();
    expect(normalizeBcp47Tag('en" onclick="alert(1)')).toBeNull();
    expect(
      normalizeBcp47Tag(`en-${'a'.repeat(MAX_LANGUAGE_TAG_LENGTH)}`),
    ).toBeNull();
  });

  it('resolves article language preferring article over feed and omitting invalid tags', () => {
    expect(resolveArticleLanguage('de-DE', 'fr-FR')).toBe('de-DE');
    expect(resolveArticleLanguage(null, 'fr-ca')).toBe('fr-CA');
    expect(resolveArticleLanguage('und', 'ja')).toBe('ja');
    expect(resolveArticleLanguage('und', 'mul')).toBeNull();
    expect(resolveArticleLanguage(undefined, undefined)).toBeNull();
  });
});
