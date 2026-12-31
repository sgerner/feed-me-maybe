import { tick } from 'svelte';
import { addToast, type ToastAction } from '#lib/stores/toast.svelte.ts';
import {
  clearSessionExpired,
  markSessionExpired,
  redirectToLoginOnUnauthorized,
} from '#lib/client/auth.ts';
import { fetchWithCsrf } from '#lib/client/csrf.ts';
import {
  reconcileCachedFeed,
  refreshOfflineArticleBodies,
} from '#lib/offline/index.ts';
import {
  createFocusGuard,
  focusFirstAvailable,
  isBodyOrMissingFocus,
  type FocusableElement,
  type FocusTargetResolver,
} from '#lib/utils/focus.ts';
import { decodeXmlBytes } from '#lib/utils/format.ts';

let manualSyncRequest: Promise<boolean> | null = null;
let silentSyncRequest: Promise<boolean> | null = null;
let lastSilentSyncAt = 0;
const SILENT_SYNC_COOLDOWN_MS = 30_000;
const OFFLINE_SYNC_WARNING = 'You are offline. Reconnect to sync feeds.';

function isOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function prefersReducedNetworkActivity() {
  if (typeof navigator === 'undefined') return false;
  const connection = (
    navigator as Navigator & {
      connection?: { saveData?: boolean };
    }
  ).connection;
  return connection?.saveData === true;
}

type UpdatedOpmlFeed = {
  id: string;
  enabled: boolean;
  title: string | null;
  category?: string | null;
  openMode: string | null;
};

export type OpmlImportResult = {
  imported: number;
  added: number;
  updated: number;
  unchanged: number;
  errors: string[];
  warnings?: string[];
  updatedFeeds?: UpdatedOpmlFeed[];
};

export type OpmlPreviewFeedEntry = {
  status: 'new' | 'existing';
  url: string;
  displayUrl: string;
  title: string;
  category: string;
  duplicateCount: number;
  existingFeedId?: string;
  existingTitle?: string;
};

export type OpmlPreviewInvalidEntry = {
  status: 'invalid';
  displayUrl: string;
  title: string;
  category: string;
  reason: string;
};

export type OpmlPreviewSummary = {
  total: number;
  newCount: number;
  existingCount: number;
  invalidCount: number;
  duplicateCount: number;
  truncatedCount?: number;
};

export type OpmlPreviewResult = {
  new: OpmlPreviewFeedEntry[];
  existing: OpmlPreviewFeedEntry[];
  invalid: OpmlPreviewInvalidEntry[];
  summary: OpmlPreviewSummary;
  resolvedUrl?: string;
  discoveredFromUrl?: string;
  truncatedCount?: number;
};

export type OpmlImportSource = {
  kind: 'file' | 'url' | 'list' | 'blogroll';
  label: string;
};

export type OpmlPreviewConfirm = (
  selectedFeedUrls: ReadonlyArray<string>,
) => Promise<void>;

export type OpmlPreviewCancel = () => void;

export type OpmlPreviewHandler = (
  preview: OpmlPreviewResult,
  confirm: OpmlPreviewConfirm,
  cancel: OpmlPreviewCancel,
  source: OpmlImportSource,
) => void | Promise<void>;

export type OpmlImportOptions = {
  isBusy?: () => boolean;
  setBusy?: (busy: boolean) => void;
  onStart?: () => void;
  onPreview?: OpmlPreviewHandler;
  onSuccess?: (result: OpmlImportResult) => void | Promise<void>;
  onHttpError?: (message?: string) => void | Promise<void>;
  onNetworkError?: (error: unknown) => void | Promise<void>;
  trigger?: FocusTargetResolver;
  fallbackFocus?: FocusTargetResolver | ReadonlyArray<FocusTargetResolver>;
};

export type OpmlToastImportOptions = {
  userScope?: string | null;
  isBusy?: () => boolean;
  setBusy?: (busy: boolean) => void;
  onStart?: () => void;
  onPreview?: OpmlPreviewHandler;
  onResult?: (result: OpmlImportResult) => void | Promise<void>;
  onError?: (message: string) => void | Promise<void>;
  onInspectErrors?: () => void | Promise<void>;
  onImported?: (result: OpmlImportResult) => void | Promise<void>;
  trigger?: FocusTargetResolver;
  fallbackFocus?: FocusTargetResolver | ReadonlyArray<FocusTargetResolver>;
};

function toNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : 0;
}

function parseUpdatedFeeds(raw: unknown): UpdatedOpmlFeed[] {
  if (!Array.isArray(raw)) return [];
  const parsed: UpdatedOpmlFeed[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as {
      id?: unknown;
      enabled?: unknown;
      title?: unknown;
      category?: unknown;
      openMode?: unknown;
    };
    if (typeof candidate.id !== 'string' || !candidate.id) continue;
    parsed.push({
      id: candidate.id,
      enabled: Boolean(candidate.enabled),
      title: typeof candidate.title === 'string' ? candidate.title : null,
      ...(typeof candidate.category === 'string' || candidate.category === null
        ? { category: candidate.category }
        : {}),
      openMode:
        typeof candidate.openMode === 'string' ? candidate.openMode : null,
    });
  }
  return parsed;
}

function formatOpmlImportSummary(result: OpmlImportResult): {
  message: string;
  tone: 'success' | 'warning' | 'error' | 'info';
} {
  const failedCount = result.errors.length;
  const changedCount = result.added + result.updated;
  const countsParts = [
    `${result.added} added`,
    `${result.updated} updated`,
    `${result.unchanged} unchanged`,
    ...(failedCount > 0 ? [`${failedCount} failed`] : []),
  ];
  const countsSummary = countsParts.join(', ');

  if (failedCount > 0 && changedCount > 0) {
    return {
      message: `OPML import partially succeeded: ${countsSummary}.`,
      tone: 'warning',
    };
  }
  if (failedCount > 0) {
    return {
      message: `OPML import failed: ${countsSummary}.`,
      tone: 'error',
    };
  }
  if (changedCount > 0) {
    return {
      message: `OPML imported: ${countsSummary}.`,
      tone: 'success',
    };
  }
  return {
    message: `No changes needed: ${countsSummary}.`,
    tone: 'info',
  };
}

export async function reconcileOpmlOfflineCache(
  userScope: string | null | undefined,
  result: OpmlImportResult,
): Promise<void> {
  if (result.added + result.updated <= 0 && result.imported <= 0) return;
  const scope = userScope?.trim() || 'admin';
  const updatedFeeds = result.updatedFeeds ?? [];
  const disabledIds = updatedFeeds
    .filter((feed) => !feed.enabled)
    .map((feed) => feed.id);
  if (disabledIds.length > 0) {
    cancelFeedSync(disabledIds);
  }
  for (const feed of updatedFeeds) {
    await reconcileCachedFeed(scope, feed.id, {
      type: 'update',
      enabled: feed.enabled,
      title: feed.title,
      ...(feed.category !== undefined ? { category: feed.category } : {}),
      openMode: feed.openMode,
    }).catch(() => undefined);
  }
  await refreshOfflineArticleBodies(scope).catch(() => false);
}

function resolveOpmlFocusOrigin(
  trigger?: FocusTargetResolver,
): FocusableElement | undefined {
  const active: unknown = document.activeElement;
  if (
    !isBodyOrMissingFocus(active, document) &&
    active &&
    typeof active === 'object' &&
    typeof (active as FocusableElement).focus === 'function'
  ) {
    return active as FocusableElement;
  }
  const candidate = typeof trigger === 'function' ? trigger() : trigger;
  if (candidate && typeof candidate === 'object') {
    return candidate;
  }
  return undefined;
}

async function readUploadedOpmlFileText(file: File): Promise<string> {
  if (typeof file.arrayBuffer === 'function') {
    const buffer = await file.arrayBuffer();
    return decodeXmlBytes(new Uint8Array(buffer), file.type || '');
  }
  return await file.text();
}

type OpmlImportRequestPayload =
  | { opml: string; selectedFeedUrls?: ReadonlyArray<string> }
  | { url: string; selectedFeedUrls?: ReadonlyArray<string> };

function redactClientUrlCredentials(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
      return parsed.href;
    }
    return rawUrl;
  } catch {
    return rawUrl.replace(/\/\/[^/@\s]+@/g, '//');
  }
}

function parseOpmlPreviewFeedEntries(
  raw: unknown,
  status: 'new' | 'existing',
): OpmlPreviewFeedEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: OpmlPreviewFeedEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.url !== 'string' || !candidate.url) continue;
    const displayUrl =
      typeof candidate.displayUrl === 'string' && candidate.displayUrl
        ? candidate.displayUrl
        : candidate.url;
    const title =
      typeof candidate.title === 'string' && candidate.title
        ? candidate.title
        : displayUrl;
    const category =
      typeof candidate.category === 'string' ? candidate.category : '';
    const duplicateCount = toNonNegativeInt(candidate.duplicateCount);
    entries.push({
      status,
      url: candidate.url,
      displayUrl,
      title,
      category,
      duplicateCount,
      ...(typeof candidate.existingFeedId === 'string' &&
      candidate.existingFeedId
        ? { existingFeedId: candidate.existingFeedId }
        : {}),
      ...(typeof candidate.existingTitle === 'string' && candidate.existingTitle
        ? { existingTitle: candidate.existingTitle }
        : {}),
    });
  }
  return entries;
}

function parseOpmlPreviewInvalidEntries(
  raw: unknown,
): OpmlPreviewInvalidEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: OpmlPreviewInvalidEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Record<string, unknown>;
    const displayUrl =
      typeof candidate.displayUrl === 'string' && candidate.displayUrl
        ? candidate.displayUrl
        : '(missing URL)';
    const title = typeof candidate.title === 'string' ? candidate.title : '';
    const category =
      typeof candidate.category === 'string' ? candidate.category : '';
    const reason =
      typeof candidate.reason === 'string' && candidate.reason
        ? candidate.reason
        : 'Invalid feed URL';
    entries.push({
      status: 'invalid',
      displayUrl,
      title,
      category,
      reason,
    });
  }
  return entries;
}

function parseOpmlPreviewResponse(raw: unknown): OpmlPreviewResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const newEntries = parseOpmlPreviewFeedEntries(obj.new, 'new');
  const existingEntries = parseOpmlPreviewFeedEntries(obj.existing, 'existing');
  const invalidEntries = parseOpmlPreviewInvalidEntries(obj.invalid);
  const rawSummary =
    obj.summary && typeof obj.summary === 'object'
      ? (obj.summary as Record<string, unknown>)
      : null;

  const resolvedUrl =
    typeof obj.resolvedUrl === 'string' && obj.resolvedUrl.trim()
      ? redactClientUrlCredentials(obj.resolvedUrl.trim())
      : undefined;
  const discoveredFromUrl =
    typeof obj.discoveredFromUrl === 'string' && obj.discoveredFromUrl.trim()
      ? redactClientUrlCredentials(obj.discoveredFromUrl.trim())
      : undefined;
  const truncatedCount = toNonNegativeInt(
    obj.truncatedCount ?? rawSummary?.truncatedCount,
  );

  return {
    new: newEntries,
    existing: existingEntries,
    invalid: invalidEntries,
    summary: {
      total:
        rawSummary?.total !== undefined
          ? toNonNegativeInt(rawSummary.total)
          : newEntries.length + existingEntries.length + invalidEntries.length,
      newCount:
        rawSummary?.newCount !== undefined
          ? toNonNegativeInt(rawSummary.newCount)
          : newEntries.length,
      existingCount:
        rawSummary?.existingCount !== undefined
          ? toNonNegativeInt(rawSummary.existingCount)
          : existingEntries.length,
      invalidCount:
        rawSummary?.invalidCount !== undefined
          ? toNonNegativeInt(rawSummary.invalidCount)
          : invalidEntries.length,
      duplicateCount: toNonNegativeInt(rawSummary?.duplicateCount),
      ...(truncatedCount > 0 ? { truncatedCount } : {}),
    },
    ...(truncatedCount > 0 ? { truncatedCount } : {}),
    ...(resolvedUrl ? { resolvedUrl } : {}),
    ...(discoveredFromUrl ? { discoveredFromUrl } : {}),
  };
}

async function restoreOpmlImportFocus(
  capturedOrigin: FocusableElement | undefined,
  options: OpmlImportOptions,
  focusGuard: ReturnType<typeof createFocusGuard>,
  allowMainContentFallback = false,
): Promise<void> {
  if (!focusGuard.hadFocus) return;
  await tick();
  const fallbackTargets = Array.isArray(options.fallbackFocus)
    ? options.fallbackFocus
    : options.fallbackFocus
      ? [options.fallbackFocus]
      : [];
  const restoreTargets = [capturedOrigin, options.trigger, ...fallbackTargets];
  if (focusGuard.shouldRestore()) {
    focusGuard.restore(restoreTargets);
    return;
  }

  if (
    allowMainContentFallback &&
    typeof document !== 'undefined' &&
    document.activeElement?.id === 'main-content'
  ) {
    focusFirstAvailable([options.trigger, capturedOrigin, ...fallbackTargets]);
  }
}

async function submitOpmlImportPayload(
  payload: OpmlImportRequestPayload,
  options: OpmlImportOptions,
  capturedOrigin: FocusableElement | undefined,
  focusGuard: ReturnType<typeof createFocusGuard>,
): Promise<void> {
  let redirectedUnauthorized = false;
  options.setBusy?.(true);
  options.onStart?.();

  try {
    const response = await fetchWithCsrf('/api/opml/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (response.status === 401) {
      redirectedUnauthorized = true;
      await redirectToLoginOnUnauthorized();
      return;
    }

    if (!response.ok) {
      const errorBody = (await response.json().catch(() => null)) as {
        error?: unknown;
      } | null;
      const errorMessage =
        typeof errorBody?.error === 'string' && errorBody.error
          ? errorBody.error
          : undefined;
      await options.onHttpError?.(errorMessage);
      return;
    }

    const raw = (await response.json()) as {
      imported?: unknown;
      added?: unknown;
      updated?: unknown;
      unchanged?: unknown;
      errors?: unknown;
      warnings?: unknown;
      updatedFeeds?: unknown;
    } | null;
    if (!raw || typeof raw !== 'object') {
      throw new Error('Invalid OPML import response');
    }

    const hasStructuredCounts =
      raw.added !== undefined ||
      raw.updated !== undefined ||
      raw.unchanged !== undefined;
    const rawImported = toNonNegativeInt(raw.imported);
    const added = hasStructuredCounts
      ? toNonNegativeInt(raw.added)
      : rawImported;
    const updated = toNonNegativeInt(raw.updated);
    const unchanged = toNonNegativeInt(raw.unchanged);
    const imported = raw.imported !== undefined ? rawImported : added + updated;
    const errors = Array.isArray(raw.errors)
      ? raw.errors.filter(
          (message): message is string => typeof message === 'string',
        )
      : [];
    const warnings = Array.isArray(raw.warnings)
      ? raw.warnings.filter(
          (message): message is string => typeof message === 'string',
        )
      : [];
    const updatedFeeds = parseUpdatedFeeds(raw.updatedFeeds);

    await options.onSuccess?.({
      imported,
      added,
      updated,
      unchanged,
      errors,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(updatedFeeds.length > 0 ? { updatedFeeds } : {}),
    });
  } catch (error) {
    await options.onNetworkError?.(error);
  } finally {
    options.setBusy?.(false);
    if (!redirectedUnauthorized) {
      await restoreOpmlImportFocus(capturedOrigin, options, focusGuard);
    }
  }
}

type BatchDiscoverRequestPayload =
  { text: string } | { urls: ReadonlyArray<string> } | { url: string };

async function submitBatchFeedSubscriptions(
  selectedFeedUrls: ReadonlyArray<string>,
  preview: OpmlPreviewResult,
  options: OpmlImportOptions,
  capturedOrigin: FocusableElement | undefined,
  focusGuard: ReturnType<typeof createFocusGuard>,
): Promise<void> {
  let redirectedUnauthorized = false;
  options.setBusy?.(true);
  options.onStart?.();

  try {
    const newUrlSet = new Set(preview.new.map((entry) => entry.url));
    const existingUrlSet = new Set(preview.existing.map((entry) => entry.url));
    const selectedNewUrls: string[] = [];
    let unchanged = 0;

    for (const url of selectedFeedUrls) {
      if (newUrlSet.has(url)) {
        selectedNewUrls.push(url);
      } else if (existingUrlSet.has(url)) {
        unchanged += 1;
      }
    }

    if (selectedNewUrls.length === 0) {
      await options.onSuccess?.({
        imported: 0,
        added: 0,
        updated: 0,
        unchanged,
        errors: [],
      });
      return;
    }

    const batchResponse = await fetchWithCsrf('/api/feeds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: selectedNewUrls, discover: false }),
    });

    if (batchResponse.status === 401) {
      redirectedUnauthorized = true;
      await redirectToLoginOnUnauthorized();
      return;
    }

    if (batchResponse.ok) {
      const payload = (await batchResponse.json().catch(() => null)) as {
        feeds?: unknown;
      } | null;
      const added = Array.isArray(payload?.feeds)
        ? payload.feeds.length
        : selectedNewUrls.length;
      await options.onSuccess?.({
        imported: added,
        added,
        updated: 0,
        unchanged,
        errors: [],
      });
      return;
    }

    if (
      selectedNewUrls.length === 1 ||
      (batchResponse.status !== 409 && batchResponse.status !== 422)
    ) {
      const errorBody = (await batchResponse.json().catch(() => null)) as {
        error?: unknown;
      } | null;
      const errorMessage =
        typeof errorBody?.error === 'string' && errorBody.error
          ? errorBody.error
          : 'Could not subscribe to selected feeds.';
      if (batchResponse.status === 409 && selectedNewUrls.length === 1) {
        await options.onSuccess?.({
          imported: 0,
          added: 0,
          updated: 0,
          unchanged: unchanged + 1,
          errors: [],
        });
        return;
      }
      await options.onSuccess?.({
        imported: 0,
        added: 0,
        updated: 0,
        unchanged,
        errors: [`${selectedNewUrls[0]}: ${errorMessage}`],
      });
      return;
    }

    // Fall back to individual subscription calls so partial failures do not block valid feeds.
    let added = 0;
    const errors: string[] = [];
    for (const feedUrl of selectedNewUrls) {
      const singleRes = await fetchWithCsrf('/api/feeds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: feedUrl, discover: false }),
      });
      if (singleRes.status === 401) {
        redirectedUnauthorized = true;
        await redirectToLoginOnUnauthorized();
        return;
      }
      if (singleRes.ok) {
        added += 1;
      } else if (singleRes.status === 409) {
        unchanged += 1;
      } else {
        const errorBody = (await singleRes.json().catch(() => null)) as {
          error?: unknown;
        } | null;
        const msg =
          typeof errorBody?.error === 'string' && errorBody.error
            ? errorBody.error
            : 'Could not subscribe to feed';
        errors.push(`${feedUrl}: ${msg}`);
      }
    }

    await options.onSuccess?.({
      imported: added,
      added,
      updated: 0,
      unchanged,
      errors,
    });
  } catch (error) {
    await options.onNetworkError?.(error);
  } finally {
    options.setBusy?.(false);
    if (!redirectedUnauthorized) {
      await restoreOpmlImportFocus(capturedOrigin, options, focusGuard);
    }
  }
}

async function submitBatchDiscoveryPreview(
  payload: BatchDiscoverRequestPayload,
  source: OpmlImportSource,
  options: OpmlImportOptions,
  capturedOrigin: FocusableElement | undefined,
  focusGuard: ReturnType<typeof createFocusGuard>,
  manageLifecycle = true,
): Promise<{ opened: boolean; redirectedUnauthorized: boolean }> {
  const onPreview = options.onPreview;
  if (!onPreview) {
    return { opened: false, redirectedUnauthorized: false };
  }

  let redirectedUnauthorized = false;
  let previewOpened = false;
  if (manageLifecycle) {
    options.setBusy?.(true);
    options.onStart?.();
  }

  try {
    const response = await fetchWithCsrf('/api/feeds/discover-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (response.status === 401) {
      redirectedUnauthorized = true;
      await redirectToLoginOnUnauthorized();
      return { opened: false, redirectedUnauthorized: true };
    }

    if (!response.ok) {
      const errorBody = (await response.json().catch(() => null)) as {
        error?: unknown;
      } | null;
      const errorMessage =
        typeof errorBody?.error === 'string' && errorBody.error
          ? errorBody.error
          : undefined;
      await options.onHttpError?.(errorMessage);
      return { opened: false, redirectedUnauthorized: false };
    }

    const preview = parseOpmlPreviewResponse(await response.json());
    if (!preview) {
      throw new Error('Invalid feed discovery preview response');
    }

    previewOpened = true;
    options.setBusy?.(false);

    const effectiveSource: OpmlImportSource =
      source.kind === 'blogroll' && preview.resolvedUrl
        ? { ...source, label: preview.resolvedUrl }
        : source;

    const confirm: OpmlPreviewConfirm = async (selectedFeedUrls) => {
      await submitBatchFeedSubscriptions(
        selectedFeedUrls,
        preview,
        options,
        capturedOrigin,
        focusGuard,
      );
    };

    const cancel: OpmlPreviewCancel = () => {
      void restoreOpmlImportFocus(
        capturedOrigin,
        options,
        focusGuard,
        source.kind === 'url' || source.kind === 'blogroll',
      );
    };

    await onPreview(preview, confirm, cancel, effectiveSource);
    return { opened: true, redirectedUnauthorized: false };
  } catch (error) {
    previewOpened = false;
    await options.onNetworkError?.(error);
    return { opened: false, redirectedUnauthorized: false };
  } finally {
    if (manageLifecycle && !previewOpened) {
      options.setBusy?.(false);
      if (!redirectedUnauthorized) {
        await restoreOpmlImportFocus(capturedOrigin, options, focusGuard);
      }
    }
  }
}

function shouldFallbackToHtmlBlogroll(
  status: number,
  errorMessage: string | undefined,
): boolean {
  if (status !== 400 || !errorMessage) return false;
  return errorMessage.toLowerCase().includes('html web page');
}

async function submitOpmlPreviewPayload(
  payload: { opml: string } | { url: string },
  source: OpmlImportSource,
  options: OpmlImportOptions,
  capturedOrigin: FocusableElement | undefined,
  focusGuard: ReturnType<typeof createFocusGuard>,
): Promise<void> {
  const onPreview = options.onPreview;
  if (!onPreview) {
    await submitOpmlImportPayload(payload, options, capturedOrigin, focusGuard);
    return;
  }

  let redirectedUnauthorized = false;
  let previewOpened = false;
  options.setBusy?.(true);
  options.onStart?.();

  try {
    const response = await fetchWithCsrf('/api/opml/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (response.status === 401) {
      redirectedUnauthorized = true;
      await redirectToLoginOnUnauthorized();
      return;
    }

    if (!response.ok) {
      const errorBody = (await response.json().catch(() => null)) as {
        error?: unknown;
      } | null;
      const errorMessage =
        typeof errorBody?.error === 'string' && errorBody.error
          ? errorBody.error
          : undefined;
      if (
        'url' in payload &&
        shouldFallbackToHtmlBlogroll(response.status, errorMessage)
      ) {
        const fallback = await submitBatchDiscoveryPreview(
          { url: payload.url },
          { kind: 'blogroll', label: source.label },
          options,
          capturedOrigin,
          focusGuard,
          false,
        );
        previewOpened = fallback.opened;
        redirectedUnauthorized = fallback.redirectedUnauthorized;
        return;
      }
      await options.onHttpError?.(errorMessage);
      return;
    }

    const preview = parseOpmlPreviewResponse(await response.json());
    if (!preview) {
      throw new Error('Invalid OPML preview response');
    }

    previewOpened = true;
    options.setBusy?.(false);

    const effectiveSource: OpmlImportSource =
      source.kind === 'url' && preview.resolvedUrl
        ? { ...source, label: preview.resolvedUrl }
        : source;
    const confirmPayload =
      'url' in payload && preview.resolvedUrl
        ? { url: preview.resolvedUrl }
        : payload;

    const confirm: OpmlPreviewConfirm = async (selectedFeedUrls) => {
      await submitOpmlImportPayload(
        { ...confirmPayload, selectedFeedUrls: [...selectedFeedUrls] },
        options,
        capturedOrigin,
        focusGuard,
      );
    };

    const cancel: OpmlPreviewCancel = () => {
      void restoreOpmlImportFocus(
        capturedOrigin,
        options,
        focusGuard,
        source.kind === 'url',
      );
    };

    await onPreview(preview, confirm, cancel, effectiveSource);
  } catch (error) {
    previewOpened = false;
    await options.onNetworkError?.(error);
  } finally {
    if (!previewOpened) {
      options.setBusy?.(false);
      if (!redirectedUnauthorized) {
        await restoreOpmlImportFocus(capturedOrigin, options, focusGuard);
      }
    }
  }
}

export function openOpmlImportPicker(options: OpmlImportOptions = {}): void {
  if (typeof document === 'undefined' || options.isBusy?.()) return;

  const capturedOrigin = resolveOpmlFocusOrigin(options.trigger);
  const focusGuard = createFocusGuard(capturedOrigin);

  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.opml,.xml';

  let inFlight = false;
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file || inFlight || options.isBusy?.()) return;

    inFlight = true;
    try {
      const text = await readUploadedOpmlFileText(file);
      if (options.onPreview) {
        await submitOpmlPreviewPayload(
          { opml: text },
          { kind: 'file', label: file.name || 'OPML file' },
          options,
          capturedOrigin,
          focusGuard,
        );
      } else {
        await submitOpmlImportPayload(
          { opml: text },
          options,
          capturedOrigin,
          focusGuard,
        );
      }
    } catch (error) {
      options.setBusy?.(false);
      await options.onNetworkError?.(error);
    } finally {
      inFlight = false;
    }
  };

  input.click();
}

export async function importOpmlUrl(
  url: string,
  options: OpmlImportOptions = {},
): Promise<void> {
  const trimmed = url.trim();
  if (!trimmed || options.isBusy?.()) return;

  const capturedOrigin =
    typeof document !== 'undefined'
      ? resolveOpmlFocusOrigin(options.trigger)
      : undefined;
  const focusGuard = createFocusGuard(capturedOrigin);

  if (options.onPreview) {
    await submitOpmlPreviewPayload(
      { url: trimmed },
      { kind: 'url', label: redactClientUrlCredentials(trimmed) },
      options,
      capturedOrigin,
      focusGuard,
    );
    return;
  }

  await submitOpmlImportPayload(
    { url: trimmed },
    options,
    capturedOrigin,
    focusGuard,
  );
}

function buildToastImportCallbacks(
  options: OpmlToastImportOptions,
): OpmlImportOptions {
  return {
    isBusy: options.isBusy,
    setBusy: options.setBusy,
    onStart: options.onStart,
    onPreview: options.onPreview,
    trigger: options.trigger,
    fallbackFocus: options.fallbackFocus,
    onHttpError: async (message) => {
      const resolved = message || 'Could not import OPML.';
      await options.onError?.(resolved);
      addToast(resolved, 'error');
    },
    onNetworkError: async () => {
      const resolved = 'Could not import OPML. Please try again.';
      await options.onError?.(resolved);
      addToast(resolved, 'error');
    },
    onSuccess: async (result) => {
      await options.onResult?.(result);

      const summary = formatOpmlImportSummary(result);
      const action: ToastAction | undefined =
        result.errors.length > 0 && options.onInspectErrors
          ? {
              label: 'View errors',
              run: options.onInspectErrors,
            }
          : undefined;
      const hasSelectorWarnings =
        result.errors.length === 0 &&
        Boolean(result.warnings && result.warnings.length > 0);
      addToast(
        hasSelectorWarnings
          ? `${summary.message} ${result.warnings![0]}`
          : summary.message,
        hasSelectorWarnings ? 'warning' : summary.tone,
        3000,
        action,
      );

      if (result.added + result.updated > 0 || result.imported > 0) {
        await reconcileOpmlOfflineCache(options.userScope, result);
        await options.onImported?.(result);
      }
    },
  };
}

export function importOpmlWithToasts(
  options: OpmlToastImportOptions = {},
): void {
  openOpmlImportPicker(buildToastImportCallbacks(options));
}

export async function importOpmlUrlWithToasts(
  url: string,
  options: OpmlToastImportOptions = {},
): Promise<void> {
  await importOpmlUrl(url, buildToastImportCallbacks(options));
}

export async function previewBatchFeedsWithToasts(
  payload: BatchDiscoverRequestPayload,
  source: OpmlImportSource,
  options: OpmlToastImportOptions = {},
): Promise<void> {
  if (options.isBusy?.()) return;
  const capturedOrigin =
    typeof document !== 'undefined'
      ? resolveOpmlFocusOrigin(options.trigger)
      : undefined;
  const focusGuard = createFocusGuard(capturedOrigin);
  await submitBatchDiscoveryPreview(
    payload,
    source,
    buildToastImportCallbacks(options),
    capturedOrigin,
    focusGuard,
    true,
  );
}

export function buildOpmlExportHref(
  options: {
    status?: 'all' | 'active';
    category?: string | null;
    uncategorized?: boolean;
    feedIds?: ReadonlyArray<string>;
  } = {},
): string {
  const params = new URLSearchParams();
  if (options.status === 'active' || options.status === 'all') {
    params.set('status', options.status);
  }
  if (options.uncategorized) {
    params.set('uncategorized', '1');
  } else if (options.category && options.category.trim()) {
    params.set('category', options.category.trim());
  }
  if (options.feedIds && options.feedIds.length > 0) {
    for (const id of options.feedIds) {
      const trimmed = id.trim();
      if (trimmed) params.append('id', trimmed);
    }
  }
  const query = params.toString();
  return query ? `/api/opml/export?${query}` : '/api/opml/export';
}

export async function syncFeeds(options: { silent?: boolean } = {}) {
  const { silent = false } = options;
  if (isOffline()) {
    if (!silent) {
      addToast(OFFLINE_SYNC_WARNING, 'warning');
    }
    return false;
  }

  if (silent) {
    if (manualSyncRequest) return manualSyncRequest;
    if (silentSyncRequest) return silentSyncRequest;
    if (prefersReducedNetworkActivity()) return true;
    const now = Date.now();
    if (
      lastSilentSyncAt > 0 &&
      now >= lastSilentSyncAt &&
      now - lastSilentSyncAt < SILENT_SYNC_COOLDOWN_MS
    ) {
      return true;
    }
    lastSilentSyncAt = now;
    silentSyncRequest = (async () => {
      try {
        const res = await fetchWithCsrf('/api/feeds/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force: false }),
        });
        if (res.status === 401) {
          markSessionExpired();
          return false;
        }
        if (res.ok) {
          clearSessionExpired();
        }
        return res.ok;
      } catch {
        return false;
      } finally {
        silentSyncRequest = null;
      }
    })();
    return silentSyncRequest;
  }

  if (manualSyncRequest) return manualSyncRequest;

  manualSyncRequest = (async () => {
    try {
      const res = await fetchWithCsrf('/api/feeds/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      });
      if (res.status === 401) {
        markSessionExpired();
        await redirectToLoginOnUnauthorized();
        return false;
      }
      if (res.ok) {
        clearSessionExpired();
        const payload = (await res.json().catch(() => null)) as {
          queued?: unknown;
          alreadyActive?: unknown;
        } | null;
        const hasCounts =
          typeof payload?.queued === 'number' ||
          typeof payload?.alreadyActive === 'number';
        const queued = toNonNegativeInt(payload?.queued);
        const alreadyActive = toNonNegativeInt(payload?.alreadyActive);
        if (hasCounts && queued === 0 && alreadyActive === 0) {
          addToast('No active feeds to sync', 'info');
        } else {
          addToast('Syncing feeds in background', 'success');
        }
      }
      return res.ok;
    } catch {
      addToast('Sync failed', 'error');
      return false;
    } finally {
      manualSyncRequest = null;
    }
  })();

  return manualSyncRequest;
}

export type FeedSyncOutcome =
  'completed' | 'skipped' | 'canceled' | 'failed' | 'pending' | false;

type FeedRefreshJobResult = {
  retryAt?: number | null;
  skipped?: boolean;
  reason?: string;
  error?: string;
  status?: string;
};

type FeedRefreshJobPayload = {
  id?: string;
  status?: string;
  attempts?: number;
  errorMessage?: string;
  scheduledAt?: number | null;
  result?: FeedRefreshJobResult | null;
};

function formatSkippedFeedSyncMessage(
  result?: FeedRefreshJobResult | null,
): string {
  if (
    result?.reason === 'feed_disabled' ||
    result?.error === 'Feed is disabled'
  ) {
    return 'Feed sync skipped because this feed is paused';
  }
  if (result?.reason === 'fetch_canceled') {
    return 'Feed sync canceled because this feed changed';
  }
  if (typeof result?.error === 'string' && result.error.trim().length > 0) {
    return result.error.trim();
  }
  return 'Feed sync skipped';
}

export function getFeedSyncAnnouncement(
  outcome: FeedSyncOutcome | boolean | void,
): string {
  if (outcome === 'skipped') {
    return 'Feed sync skipped because this feed is paused.';
  }
  if (outcome === 'canceled') {
    return 'Feed sync canceled.';
  }
  if (outcome === 'pending') {
    return 'Feed sync is queued.';
  }
  if (outcome === 'failed' || outcome === false) {
    return 'Feed sync failed.';
  }
  return 'Feed sync finished.';
}

export function buildFeedFirstPageHref(
  feedId: string,
  options: {
    unreadOnly?: boolean;
    sort?: string | null;
    showHiddenContent?: boolean;
    currentSearch?: string;
    defaultSort?: string | null;
    defaultFeedFilter?: 'all' | 'unread';
  } = {},
): string {
  const source = new URLSearchParams(options.currentSearch ?? '');
  const params = new URLSearchParams();
  const defaultUnread = options.defaultFeedFilter === 'unread';
  const defaultSort = options.defaultSort || 'ranked';
  const rawUnread = source.get('unread');
  const unread =
    options.unreadOnly ??
    (rawUnread === '1' || rawUnread === 'true'
      ? true
      : rawUnread === '0' || rawUnread === 'false'
        ? false
        : defaultUnread);
  const sort = options.sort ?? source.get('sort');
  const showHidden =
    options.showHiddenContent ?? source.get('showHidden') === '1';

  if (unread && !defaultUnread) {
    params.set('unread', '1');
  } else if (!unread && defaultUnread) {
    params.set('unread', '0');
  }
  if (sort && sort !== defaultSort) {
    params.set('sort', sort);
  }
  if (showHidden) params.set('showHidden', '1');

  const query = params.toString();
  const basePath = `/feeds/${encodeURIComponent(feedId)}`;
  return query ? `${basePath}?${query}` : basePath;
}

export function formatSavedBookmarkDeleteWarning(
  savedCount: number,
  feedCount = 1,
): string {
  const safeSaved = Math.max(0, Math.floor(Number(savedCount || 0)));
  if (safeSaved <= 0) return '';
  return `Warning: This will permanently delete ${safeSaved} saved ${safeSaved === 1 ? 'bookmark' : 'bookmarks'} stored in ${feedCount === 1 ? 'this feed' : 'these feeds'}.`;
}

export function formatClearFeedResultToast(result: {
  cleared?: unknown;
  preservedSaved?: unknown;
}): {
  message: string;
  type: 'success' | 'info';
} {
  const cleared =
    typeof result.cleared === 'number' &&
    Number.isFinite(result.cleared) &&
    result.cleared > 0
      ? Math.floor(result.cleared)
      : 0;
  const preservedSaved =
    typeof result.preservedSaved === 'number' &&
    Number.isFinite(result.preservedSaved) &&
    result.preservedSaved > 0
      ? Math.floor(result.preservedSaved)
      : 0;

  const preservedSuffix =
    preservedSaved > 0
      ? ` · ${preservedSaved} saved ${preservedSaved === 1 ? 'bookmark' : 'bookmarks'} preserved`
      : '';

  if (cleared === 0) {
    return {
      message: `No unsaved stories to clear${preservedSuffix}`,
      type: 'info',
    };
  }

  return {
    message: `Cleared ${cleared} ${cleared === 1 ? 'story' : 'stories'}${preservedSuffix}`,
    type: 'success',
  };
}

export type FeedDisplayStatus =
  | 'paused'
  | 'error'
  | 'queued'
  | 'fetching'
  | 'stale'
  | 'never'
  | 'dormant'
  | 'healthy';

export function resolveFeedDisplayStatus(feed: {
  enabled?: boolean | number | null;
  poll_suspended_reason?: string | null;
  health_status?: string | null;
  health_stale?: boolean | null;
  is_dormant?: boolean | null;
  error_count?: number | null;
  last_fetch_status?: string | null;
}): FeedDisplayStatus {
  if (!feed.enabled) return 'paused';
  switch (feed.health_status) {
    case 'disabled':
      return 'paused';
    case 'error':
      return 'error';
    case 'queued':
      return 'queued';
    case 'fetching':
      return 'fetching';
    case 'stale':
      return 'stale';
    case 'never':
      return 'never';
    case 'dormant':
      return 'dormant';
    case 'healthy':
      return 'healthy';
    default:
      if (
        Number(feed.error_count || 0) > 0 ||
        feed.last_fetch_status === 'error'
      ) {
        return 'error';
      }
      if (feed.last_fetch_status === 'fetching') return 'fetching';
      if (feed.health_stale) return 'stale';
      if (
        feed.is_dormant &&
        !feed.poll_suspended_reason?.trim() &&
        feed.last_fetch_status === 'success'
      ) {
        return 'dormant';
      }
      if (feed.last_fetch_status === 'success') return 'healthy';
      return 'never';
  }
}

export function isErroredFeed(feed: {
  enabled?: boolean | number | null;
  poll_suspended_reason?: string | null;
  health_status?: string | null;
  error_count?: number | null;
  last_fetch_status?: string | null;
}): boolean {
  if (!feed.enabled) return false;
  if (
    feed.poll_suspended_reason?.trim() ||
    feed.health_status === 'suspended'
  ) {
    return false;
  }
  return (
    feed.health_status === 'error' ||
    Number(feed.error_count || 0) > 0 ||
    feed.last_fetch_status === 'error'
  );
}

const activeFeedSyncControllers = new Map<string, Set<AbortController>>();

export function cancelFeedSync(feedIds: string | ReadonlyArray<string>): void {
  const ids = typeof feedIds === 'string' ? [feedIds] : feedIds;
  for (const rawId of ids) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) continue;
    const controllers = activeFeedSyncControllers.get(id);
    if (!controllers) continue;
    activeFeedSyncControllers.delete(id);
    for (const controller of controllers) {
      controller.abort();
    }
  }
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(Boolean(signal?.aborted));
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function syncFeed(
  feedId: string,
  options: { silent?: boolean; signal?: AbortSignal } = {},
): Promise<FeedSyncOutcome> {
  const { silent = false, signal: externalSignal } = options;
  if (externalSignal?.aborted) return 'canceled';
  if (isOffline()) {
    if (!silent) {
      addToast(OFFLINE_SYNC_WARNING, 'warning');
    }
    return false;
  }

  const runController = new AbortController();
  let registeredSet = activeFeedSyncControllers.get(feedId);
  if (!registeredSet) {
    registeredSet = new Set();
    activeFeedSyncControllers.set(feedId, registeredSet);
  }
  registeredSet.add(runController);
  const signal = externalSignal
    ? AbortSignal.any([runController.signal, externalSignal])
    : runController.signal;

  try {
    const res = await fetchWithCsrf(`/api/feeds/${feedId}/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: !silent }),
      ...(externalSignal ? { signal } : {}),
    });
    if (signal?.aborted) return 'canceled';
    if (res.status === 401) {
      markSessionExpired();
      if (!silent) {
        await redirectToLoginOnUnauthorized();
      }
      return false;
    }
    if (res.ok) {
      clearSessionExpired();
    }
    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as {
        error?: string;
        skipped?: boolean;
        reason?: string;
      } | null;
      if (
        res.status === 409 ||
        errBody?.skipped === true ||
        errBody?.reason === 'feed_disabled'
      ) {
        if (!silent) {
          addToast(
            errBody?.error || 'Feed sync skipped because this feed is paused',
            'info',
          );
        }
        return 'skipped';
      }
      throw new Error(errBody?.error || 'Feed sync request failed');
    }
    if (silent) return 'pending';
    const queued = (await res.json()) as {
      skipped?: boolean;
      reason?: string;
      error?: string;
      job?: FeedRefreshJobPayload | null;
      fetch?: { errorMessage?: string } | null;
      health?: { status?: string; enabled?: boolean } | null;
    };
    if (signal?.aborted) return 'canceled';

    if (
      !queued.job?.id &&
      (queued.skipped === true ||
        queued.reason === 'feed_disabled' ||
        queued.health?.enabled === false ||
        queued.health?.status === 'disabled')
    ) {
      if (!silent) {
        addToast(
          queued.error || 'Feed sync skipped because this feed is paused',
          'info',
        );
      }
      return 'skipped';
    }

    const jobId = queued.job?.id;
    if (!jobId) throw new Error('Feed sync response did not include a job');

    const isDeferredSchedule = (scheduledAt?: number | null) =>
      typeof scheduledAt === 'number' &&
      Number.isFinite(scheduledAt) &&
      scheduledAt > Date.now() + 1_500;

    const hasActiveRetryAtLock = (job?: FeedRefreshJobPayload | null) =>
      typeof job?.result?.retryAt === 'number' &&
      Number.isFinite(job.result.retryAt) &&
      job.result.retryAt > Date.now() + 1_500;

    const handleCompletedJob = (
      job?: FeedRefreshJobPayload | null,
    ): FeedSyncOutcome => {
      if (job?.result?.skipped === true) {
        if (job.result.status === 'already_running') {
          if (!silent) addToast('Feed sync is already in progress', 'info');
          return 'pending';
        }
        if (!silent) {
          addToast(formatSkippedFeedSyncMessage(job.result), 'info');
        }
        return job.result.reason === 'fetch_canceled' ? 'canceled' : 'skipped';
      }
      if (!silent) addToast('Feed sync finished', 'success');
      return 'completed';
    };

    const initialAttempts = Number(queued.job?.attempts ?? 0);

    if (queued.job?.status === 'failed') {
      if (!silent) {
        addToast(
          queued.job.errorMessage ||
            queued.fetch?.errorMessage ||
            'Feed sync failed',
          'error',
        );
      }
      return 'failed';
    }

    if (queued.job?.status === 'completed') {
      return handleCompletedJob(queued.job);
    }

    if (queued.job?.status === 'queued') {
      if (queued.job.errorMessage && !hasActiveRetryAtLock(queued.job)) {
        if (!silent) {
          addToast(queued.job.errorMessage, 'error');
        }
        return 'failed';
      }
      if (
        hasActiveRetryAtLock(queued.job) ||
        isDeferredSchedule(queued.job.scheduledAt)
      ) {
        if (!silent) {
          addToast('Feed sync is deferred by upstream rate limit', 'info');
        }
        return 'pending';
      }
    }

    const deadline = Date.now() + 30_000;
    let status = queued.job?.status;
    let latestJob: FeedRefreshJobPayload | null | undefined = queued.job;
    while (
      status !== 'completed' &&
      status !== 'failed' &&
      Date.now() < deadline
    ) {
      const aborted = await waitWithSignal(750, signal);
      if (aborted || signal?.aborted) return 'canceled';
      try {
        const pollSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
          : AbortSignal.timeout(10_000);
        const poll = await fetch(
          `/api/feeds/${encodeURIComponent(feedId)}/refresh?jobId=${encodeURIComponent(jobId)}`,
          {
            cache: 'no-store',
            signal: pollSignal,
          },
        );
        if (signal?.aborted) return 'canceled';
        if (poll.status === 401) {
          markSessionExpired();
          if (!silent) {
            await redirectToLoginOnUnauthorized();
          }
          return false;
        }
        if (poll.ok) {
          clearSessionExpired();
        }
        if (poll.status === 404) {
          if (!silent) addToast('Feed sync canceled', 'info');
          return 'canceled';
        }
        if (!poll.ok) break;
        const detail = (await poll.json()) as {
          job?: FeedRefreshJobPayload | null;
          fetch?: { errorMessage?: string } | null;
        };
        if (signal?.aborted) return 'canceled';
        latestJob = detail.job;
        status = detail.job?.status;
        if (status === 'failed') {
          if (!silent) {
            addToast(
              detail.job?.errorMessage ||
                detail.fetch?.errorMessage ||
                'Feed sync failed',
              'error',
            );
          }
          return 'failed';
        }
        if (status === 'queued') {
          const attemptedAndRetried =
            Number(detail.job?.attempts ?? 0) > initialAttempts ||
            Boolean(detail.job?.errorMessage);
          if (attemptedAndRetried && !hasActiveRetryAtLock(detail.job)) {
            if (!silent) {
              addToast(
                detail.job?.errorMessage ||
                  detail.fetch?.errorMessage ||
                  'Feed sync failed',
                'error',
              );
            }
            return 'failed';
          }
          if (
            hasActiveRetryAtLock(detail.job) ||
            isDeferredSchedule(detail.job?.scheduledAt)
          ) {
            if (!silent) {
              addToast(
                detail.fetch?.errorMessage ||
                  'Feed sync is deferred by upstream rate limit',
                'info',
              );
            }
            return 'pending';
          }
        }
      } catch {
        if (signal?.aborted) return 'canceled';
        // Keep polling after a transient connection failure until the bounded wait ends.
      }
    }

    if (signal?.aborted) return 'canceled';
    if (status === 'completed') {
      return handleCompletedJob(latestJob);
    }
    if (!silent) addToast('Feed sync is still queued or running', 'info');
    return 'pending';
  } catch {
    if (signal.aborted) return 'canceled';
    if (!silent) {
      addToast('Sync failed', 'error');
    }
    return false;
  } finally {
    const currentSet = activeFeedSyncControllers.get(feedId);
    if (currentSet) {
      currentSet.delete(runController);
      if (currentSet.size === 0) {
        activeFeedSyncControllers.delete(feedId);
      }
    }
  }
}

export async function retryFailedCrawls(
  input: string | { feedId?: string } = {},
): Promise<{ queuedCount: number } | false> {
  const options = typeof input === 'string' ? { feedId: input } : input;
  if (isOffline()) {
    addToast('Reconnect to retry failed full-text crawls', 'warning');
    return false;
  }
  try {
    const endpoint = options.feedId
      ? `/api/feeds/${encodeURIComponent(options.feedId)}/refresh`
      : '/api/feeds/crawl-retry';
    const body = options.feedId ? { retryCrawls: true } : {};
    const res = await fetchWithCsrf(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 401) {
      await redirectToLoginOnUnauthorized();
      return false;
    }
    const payload = (await res.json().catch(() => null)) as {
      queuedCount?: unknown;
      retriedCrawls?: unknown;
      retried?: unknown;
      queued?: unknown;
      error?: unknown;
    } | null;
    if (!res.ok) {
      throw new Error(
        typeof payload?.error === 'string' && payload.error
          ? payload.error
          : 'Failed to retry full-text crawls',
      );
    }
    const rawCount =
      payload?.queuedCount ??
      payload?.retriedCrawls ??
      payload?.retried ??
      (typeof payload?.queued === 'number' ? payload.queued : 0);
    const queuedCount =
      typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0
        ? Math.floor(rawCount)
        : 0;
    if (queuedCount > 0) {
      addToast(
        `Queued ${queuedCount} full-text ${queuedCount === 1 ? 'crawl' : 'crawls'} for retry`,
        'success',
      );
    } else {
      addToast('No eligible failed full-text crawls to retry', 'info');
    }
    return { queuedCount };
  } catch (error) {
    addToast(
      error instanceof Error && error.message
        ? error.message
        : 'Failed to retry full-text crawls',
      'error',
    );
    return false;
  }
}

export type BackfillFeedArchiveResponse = {
  pagesFetched: number;
  articlesFound: number;
  articlesNew: number;
  nextPageUrl: string | null;
  exhausted: boolean;
  autoMarkReadDays: number;
};

export async function backfillFeedOlderPosts(
  feedId: string,
  options?: {
    onCursorUpdate?: (nextPageUrl: string | null) => void;
  },
): Promise<BackfillFeedArchiveResponse | false> {
  if (isOffline()) {
    addToast('Reconnect to fetch older posts', 'warning');
    return false;
  }
  try {
    const res = await fetchWithCsrf(
      `/api/feeds/${encodeURIComponent(feedId)}/backfill`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    if (res.status === 401) {
      await redirectToLoginOnUnauthorized();
      return false;
    }
    const payload = (await res.json().catch(() => null)) as {
      pagesFetched?: unknown;
      articlesFound?: unknown;
      articlesNew?: unknown;
      nextPageUrl?: unknown;
      exhausted?: unknown;
      autoMarkReadDays?: unknown;
      error?: unknown;
    } | null;
    if (!res.ok) {
      if (
        payload &&
        Object.prototype.hasOwnProperty.call(payload, 'nextPageUrl')
      ) {
        const updatedNextPageUrl =
          typeof payload.nextPageUrl === 'string' && payload.nextPageUrl.trim()
            ? payload.nextPageUrl.trim()
            : null;
        options?.onCursorUpdate?.(updatedNextPageUrl);
      }
      throw new Error(
        typeof payload?.error === 'string' && payload.error
          ? payload.error
          : 'Failed to fetch older posts',
      );
    }
    const pagesFetched =
      typeof payload?.pagesFetched === 'number' &&
      Number.isFinite(payload.pagesFetched)
        ? Math.max(0, Math.floor(payload.pagesFetched))
        : 0;
    const articlesFound =
      typeof payload?.articlesFound === 'number' &&
      Number.isFinite(payload.articlesFound)
        ? Math.max(0, Math.floor(payload.articlesFound))
        : 0;
    const articlesNew =
      typeof payload?.articlesNew === 'number' &&
      Number.isFinite(payload.articlesNew)
        ? Math.max(0, Math.floor(payload.articlesNew))
        : 0;
    const nextPageUrl =
      typeof payload?.nextPageUrl === 'string' && payload.nextPageUrl.trim()
        ? payload.nextPageUrl.trim()
        : null;
    const exhausted = Boolean(payload?.exhausted || !nextPageUrl);
    const autoMarkReadDays =
      typeof payload?.autoMarkReadDays === 'number' &&
      Number.isFinite(payload.autoMarkReadDays) &&
      payload.autoMarkReadDays > 0
        ? Math.floor(payload.autoMarkReadDays)
        : 0;

    if (articlesNew > 0) {
      const baseMessage = `Added ${articlesNew} older ${articlesNew === 1 ? 'post' : 'posts'}`;
      if (autoMarkReadDays > 0) {
        addToast(
          `${baseMessage}. Note: auto-mark-read after ${autoMarkReadDays} ${autoMarkReadDays === 1 ? 'day' : 'days'} is active on this feed.`,
          'success',
        );
      } else {
        addToast(baseMessage, 'success');
      }
    } else {
      addToast('No older posts available', 'info');
    }

    return {
      pagesFetched,
      articlesFound,
      articlesNew,
      nextPageUrl,
      exhausted,
      autoMarkReadDays,
    };
  } catch (error) {
    addToast(
      error instanceof Error && error.message
        ? error.message
        : 'Failed to fetch older posts',
      'error',
    );
    return false;
  }
}
