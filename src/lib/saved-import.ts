export type SavedImportFormat = 'netscape_html' | 'csv' | 'saved_json';

export const MAX_SAVED_IMPORT_BYTES = 5 * 1024 * 1024;
export const MAX_SAVED_IMPORT_ITEMS = 2000;
export const MAX_SAVED_IMPORT_SKIPPED_DETAILS = 25;

export const SAVED_IMPORT_ACCEPT =
  '.html,.htm,.csv,.json,text/html,text/csv,application/json';

export interface SavedImportSkippedEntry {
  url: string;
  reason: string;
}

export interface SavedImportResult {
  format: SavedImportFormat;
  totalParsed: number;
  imported: number;
  alreadySaved: number;
  skipped: number;
  queuedCrawls: number;
  skippedItems: SavedImportSkippedEntry[];
  serverRevision: number | null;
}

export function formatSavedImportFormatLabel(
  format: SavedImportFormat,
): string {
  switch (format) {
    case 'netscape_html':
      return 'Netscape HTML';
    case 'csv':
      return 'CSV';
    case 'saved_json':
      return 'Feed Me Maybe JSON';
  }
}
