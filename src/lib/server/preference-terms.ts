import { stripHtml } from '#lib/server/normalization.ts';

const STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'your',
  'have',
  'has',
  'are',
  'was',
  'were',
  'will',
  'would',
  'could',
  'should',
  'about',
  'into',
  'their',
  'there',
  'after',
  'before',
  'what',
  'when',
  'where',
  'which',
  'while',
  'who',
  'how',
  'its',
  'his',
  'her',
  'our',
  'you',
  'new',
  'over',
  'under',
  'out',
  'off',
  'all',
  'not',
  'also',
  'just',
  'more',
  'than',
  'some',
  'very',
]);

export function normalizeToken(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/(?<![\p{L}\p{N}])c\+\+(?![\p{L}\p{N}])/gu, 'c_plus_plus')
    .replace(/(?<![\p{L}\p{N}])c#(?![\p{L}\p{N}])/gu, 'c_sharp')
    .replace(/(?<![\p{L}\p{N}])f#(?![\p{L}\p{N}])/gu, 'f_sharp')
    .replace(/(?<![\p{L}\p{N}])\.net(?![\p{L}\p{N}])/gu, 'dotnet')
    .replace(/(?<![\p{L}\p{N}])node\.js(?![\p{L}\p{N}])/gu, 'nodejs')
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .trim();
}

// Keep punctuation that disambiguates languages and platforms. The Unicode
// fallback includes combining marks that cannot be composed by NFKC.
const WORD =
  /(?<![\p{L}\p{N}])(?:c\+\+|c#|f#|\.net|node\.js)(?![\p{L}\p{N}])|[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
const CJK = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+)/u;
const CJK_RUNS = new RegExp(CJK, 'gu');

/** Bound feed-supplied text and each stored preference label. */
export function preferenceTerms(text: string, limit: number): string[] {
  const clean = stripHtml(text.slice(0, 4096))
    .normalize('NFKC')
    .toLowerCase()
    .replace(CJK_RUNS, ' $1 ');
  const tokens: string[] = [];
  for (const [word] of clean.matchAll(WORD)) {
    if (tokens.length >= limit) break;
    if (CJK.test(word)) {
      // Overlapping pairs let an unsegmented headline match a shorter subject.
      const chars = Array.from(word);
      for (let i = 1; i < chars.length && tokens.length < limit; i++) {
        tokens.push(chars[i - 1] + chars[i]);
      }
    } else if (word.length <= 64 && !STOPWORDS.has(word)) {
      const term = /[#.+]/.test(word) ? normalizeToken(word) : word;
      if (term === 'ai' || /^.../u.test(term)) tokens.push(term);
    }
  }
  return tokens;
}
