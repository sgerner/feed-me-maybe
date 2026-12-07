/// <reference types="@sveltejs/kit" />

import type { ValidatedReadToken } from '#lib/server/auth/tokens.ts';
import type { SavedSearch } from '#lib/server/saved-searches.ts';

declare global {
  namespace App {
    interface Locals {
      sessionId?: string;
      userId?: string;
      readToken?: ValidatedReadToken;
      savedSearches?: SavedSearch[];
      pinnedSearches?: SavedSearch[];
    }
  }
}

export {};
