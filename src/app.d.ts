/// <reference types="@sveltejs/kit" />

import type { SavedSearch } from '#lib/server/saved-searches.ts';

declare global {
  namespace App {
    interface Locals {
      sessionId?: string;
      userId?: string;
      savedSearches?: SavedSearch[];
      pinnedSearches?: SavedSearch[];
    }
  }
}

export {};
