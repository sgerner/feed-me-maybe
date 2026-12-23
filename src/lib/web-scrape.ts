export type WebScrapeSelectorField =
  | 'item_selector'
  | 'title_selector'
  | 'link_selector'
  | 'summary_selector'
  | 'date_selector';

export type WebScrapeSelectors = {
  item_selector: string;
  title_selector: string;
  link_selector: string;
  summary_selector?: string;
  date_selector?: string;
};

export const WEB_SCRAPE_REQUIRED_SELECTOR_FIELDS = [
  'item_selector',
  'title_selector',
  'link_selector',
] as const;

export const WEB_SCRAPE_OPTIONAL_SELECTOR_FIELDS = [
  'summary_selector',
  'date_selector',
] as const;

export const WEB_SCRAPE_SELECTOR_FIELDS = [
  ...WEB_SCRAPE_REQUIRED_SELECTOR_FIELDS,
  ...WEB_SCRAPE_OPTIONAL_SELECTOR_FIELDS,
] as const;

export function parseWebScrapeSelectorsFromMetadata(
  sourceMetadata: string | null | undefined,
): WebScrapeSelectors {
  if (!sourceMetadata || typeof sourceMetadata !== 'string') {
    return {
      item_selector: '',
      title_selector: '',
      link_selector: '',
    };
  }

  try {
    const parsed: unknown = JSON.parse(sourceMetadata);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        item_selector: '',
        title_selector: '',
        link_selector: '',
      };
    }
    const record = parsed as Record<string, unknown>;
    const readStr = (key: WebScrapeSelectorField): string =>
      typeof record[key] === 'string' ? record[key].trim() : '';

    const summarySelector = readStr('summary_selector');
    const dateSelector = readStr('date_selector');
    return {
      item_selector: readStr('item_selector'),
      title_selector: readStr('title_selector'),
      link_selector: readStr('link_selector'),
      ...(summarySelector ? { summary_selector: summarySelector } : {}),
      ...(dateSelector ? { date_selector: dateSelector } : {}),
    };
  } catch {
    return {
      item_selector: '',
      title_selector: '',
      link_selector: '',
    };
  }
}
