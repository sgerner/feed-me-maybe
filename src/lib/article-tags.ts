export const MAX_ARTICLE_TAG_LENGTH = 50;
export const MAX_ARTICLE_TAGS_PER_ARTICLE = 20;

export interface NormalizedArticleTag {
  tag: string;
  normalizedTag: string;
}

export interface UserTagSummary {
  tag: string;
  normalizedTag: string;
  count: number;
}

export function normalizeArticleTagLabel(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

export function normalizeArticleTagKey(raw: string): string {
  return normalizeArticleTagLabel(raw).toLowerCase();
}

export function validateArticleTag(
  raw: unknown,
): { ok: true; value: NormalizedArticleTag } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Tag must be a string' };
  }
  const tag = normalizeArticleTagLabel(raw);
  if (!tag) {
    return { ok: false, error: 'Tag cannot be empty' };
  }
  if (tag.length > MAX_ARTICLE_TAG_LENGTH) {
    return {
      ok: false,
      error: `Tag must be ${MAX_ARTICLE_TAG_LENGTH} characters or fewer`,
    };
  }
  return {
    ok: true,
    value: {
      tag,
      normalizedTag: tag.toLowerCase(),
    },
  };
}

export function normalizeArticleTagList(
  rawTags: unknown,
): { ok: true; value: NormalizedArticleTag[] } | { ok: false; error: string } {
  if (!Array.isArray(rawTags)) {
    return { ok: false, error: 'tags must be an array of strings' };
  }

  const seen = new Set<string>();
  const normalized: NormalizedArticleTag[] = [];

  for (const raw of rawTags) {
    const validated = validateArticleTag(raw);
    if (!validated.ok) {
      return validated;
    }
    if (seen.has(validated.value.normalizedTag)) {
      continue;
    }
    seen.add(validated.value.normalizedTag);
    normalized.push(validated.value);
    if (normalized.length > MAX_ARTICLE_TAGS_PER_ARTICLE) {
      return {
        ok: false,
        error: `An article can have at most ${MAX_ARTICLE_TAGS_PER_ARTICLE} tags`,
      };
    }
  }

  return { ok: true, value: normalized };
}

export function hasNormalizedArticleTag(
  tags: readonly string[] | null | undefined,
  queryTag: string,
): boolean {
  const key = normalizeArticleTagKey(queryTag);
  if (!key || !Array.isArray(tags) || tags.length === 0) {
    return false;
  }
  return tags.some((tag) => normalizeArticleTagKey(tag) === key);
}
