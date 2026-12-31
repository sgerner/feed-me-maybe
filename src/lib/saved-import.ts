export type SavedImportFormat = 'netscape_html' | 'csv' | 'saved_json';

// adapter-node rejects request bodies above 512 KiB by default. Leave 32 KiB
// for multipart framing and fields so a maximum-size file fits that limit.
export const MAX_SAVED_IMPORT_REQUEST_BYTES = 512 * 1024;
export const SAVED_IMPORT_MULTIPART_OVERHEAD_BYTES = 32 * 1024;
export const MAX_SAVED_IMPORT_BYTES =
  MAX_SAVED_IMPORT_REQUEST_BYTES - SAVED_IMPORT_MULTIPART_OVERHEAD_BYTES;
export const MAX_SAVED_IMPORT_ITEMS = 2000;
export const MAX_SAVED_IMPORT_SKIPPED_DETAILS = 25;

export function formatSavedImportSizeLimit(
  bytes = MAX_SAVED_IMPORT_BYTES,
): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) {
    return `${bytes / (1024 * 1024)} MB`;
  }
  return `${Math.ceil(bytes / 1024)} KB`;
}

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
