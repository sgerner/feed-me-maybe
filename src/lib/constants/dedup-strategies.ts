export const DEDUP_STRATEGIES = [
  {
    value: 'default',
    label: 'Default (GUID, then URL + Title)',
    description:
      'Matches items by GUID when provided, falling back to normalized URL and title.',
  },
  {
    value: 'url',
    label: 'URL only',
    description:
      'Matches items by normalized URL, ignoring rotated GUIDs and headline edits.',
  },
  {
    value: 'title',
    label: 'Title only',
    description:
      'Matches items by normalized title, ignoring changing links (falls back to URL for blank or "Untitled" titles).',
  },
  {
    value: 'url_and_title',
    label: 'URL + Title',
    description:
      'Matches items by both normalized URL and title, ignoring unstable GUIDs.',
  },
] as const;

export type DedupStrategy = (typeof DEDUP_STRATEGIES)[number]['value'];

export function isDedupStrategy(value: unknown): value is DedupStrategy {
  return DEDUP_STRATEGIES.some((strategy) => strategy.value === value);
}

export function normalizeDedupStrategy(value: unknown): DedupStrategy {
  return isDedupStrategy(value) ? value : 'default';
}
