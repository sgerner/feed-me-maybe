import { describe, expect, it } from 'vitest';
import { normalizeCategory, normalizeCategoryKey } from './category';

describe('normalizeCategory', () => {
  it('trims ASCII and non-ASCII Unicode whitespace while preserving internal characters', () => {
    expect(normalizeCategory(null)).toBe('');
    expect(normalizeCategory(undefined)).toBe('');
    expect(normalizeCategory(' \t\n\u00a0\u2003\u3000\ufeff ')).toBe('');
    expect(normalizeCategory('\u00a0Legacy\u3000')).toBe('Legacy');
    expect(normalizeCategory('\u2003Legacy\u00a0Ops\u202f')).toBe(
      'Legacy\u00a0Ops',
    );
    expect(normalizeCategoryKey('\u00a0Éngineering\u3000')).toBe('éngineering');
  });
});
