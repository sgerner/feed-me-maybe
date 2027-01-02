<script lang="ts">
  import { fromAction } from 'svelte/attachments';
  import { onMount, tick } from 'svelte';
  import { enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import {
    KEYWORD_SPOTLIGHTS_SETTING_KEY,
    MAX_KEYWORD_SPOTLIGHT_LENGTH,
    MAX_KEYWORD_SPOTLIGHT_TERMS,
    MIN_KEYWORD_SPOTLIGHT_LENGTH,
    parseStoredKeywordSpotlights,
  } from '#lib/utils/keyword-spotlights.ts';
  import ThemeChooser from '#lib/components/ThemeChooser.svelte';
  import BatchUrlImportPanel from '#lib/components/BatchUrlImportPanel.svelte';
  import OpmlImportPreviewModal from '#lib/components/OpmlImportPreviewModal.svelte';
  import OpmlImportSummary from '#lib/components/OpmlImportSummary.svelte';
  import FilterRulePreviewPanel from '#lib/components/FilterRulePreviewPanel.svelte';
  import FilterRuleStatsSummary from '#lib/components/FilterRuleStatsSummary.svelte';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import type {
    FilterRulePreviewResponse,
    FilterRuleRetroactiveApplyResponse,
    FilterRuleRetroactiveUndoResponse,
    FilterRuleStatsByCategory,
  } from '#lib/filter-rule-preview.ts';
  import { ARTICLE_OPEN_MODES } from '#lib/constants/article-open-modes.ts';
  import { THEMES } from '#lib/stores/theme.svelte.ts';
  import {
    ARTICLE_SORT_OPTIONS,
    FEED_FILTER_OPTIONS,
  } from '#lib/constants/article-sort.ts';
  import { fly } from 'svelte/transition';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    clearSessionExpired,
    markSessionExpired,
  } from '#lib/client/session-auth.ts';
  import {
    createOpmlImportController,
    type OpmlImportPreviewState,
  } from '#lib/client/opml-import.ts';
  import type { OpmlImportResult } from '#lib/feeds.ts';
  import {
    clearOfflineCache,
    getOfflineStorageSummary,
    getScheduledHeroImagePrefetchPromise,
    OFFLINE_ARTICLES_CHANGED_EVENT,
    OFFLINE_OUTBOX_CHANGED_EVENT,
    persistOfflineGlobalSettings,
    refreshCachedSnapshot,
    type OfflineStorageSummary,
  } from '#lib/offline/index.ts';
  import {
    createFocusGuard,
    escapeDismiss,
    findElementById,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';
  import {
    DEFAULT_STREAM_DENSITY,
    isStreamDensityStorageEvent,
    readStreamDensity,
    resolveStreamDensityFromEvent,
    STREAM_DENSITY_CHANGED_EVENT,
    STREAM_DENSITY_OPTIONS,
    writeStreamDensity,
    type StreamDensity,
  } from '#lib/stream-density.ts';
  import SpeechEngineSettings from '#lib/components/SpeechEngineSettings.svelte';
  import {
    DEFAULT_SPEECH_AUTO_ADVANCE,
    getAvailableSpeechVoices,
    groupSpeechVoicesByLanguage,
    readStoredSpeechAutoAdvance,
    readStoredSpeechVoice,
    SPEECH_AUTO_ADVANCE_STORAGE_KEY,
    SPEECH_PREFERENCES_CHANGED_EVENT,
    SPEECH_VOICE_STORAGE_KEY,
    syncSelectElementValue,
    writeStoredSpeechAutoAdvance,
    writeStoredSpeechVoice,
  } from '#lib/utils/reader-tts.ts';

  let { data, form } = $props();
  // Writable deriveds reset only when the server value changes, so reloading
  // page data after one section saves keeps unsaved drafts in the others.
  const serverKeywordSpotlights = $derived(data.keywordSpotlights ?? '');
  const serverBlockRules = $derived(data.globalBlockRules ?? '');
  const serverKeepRules = $derived(data.globalKeepRules ?? '');
  const serverMarkReadRules = $derived(data.globalMarkReadRules ?? '');
  const serverAutoSaveRules = $derived(data.globalAutoSaveRules ?? '');
  const serverAutoTagRules = $derived(data.globalAutoTagRules ?? '');
  let keywordSpotlights = $derived(serverKeywordSpotlights);
  let savedKeywordSpotlights = $derived(serverKeywordSpotlights);
  let globalBlockRules = $derived(serverBlockRules);
  let savedGlobalBlockRules = $derived(serverBlockRules);
  let globalKeepRules = $derived(serverKeepRules);
  let savedGlobalKeepRules = $derived(serverKeepRules);
  let globalMarkReadRules = $derived(serverMarkReadRules);
  let savedGlobalMarkReadRules = $derived(serverMarkReadRules);
  let globalAutoSaveRules = $derived(serverAutoSaveRules);
  let savedGlobalAutoSaveRules = $derived(serverAutoSaveRules);
  let globalAutoTagRules = $derived(serverAutoTagRules);
  let savedGlobalAutoTagRules = $derived(serverAutoTagRules);
  let globalFilterRuleStats = $derived(data.globalFilterRuleStats ?? null);
  let savingKeywordSpotlights = $state(false);
  let keywordSpotlightsMessage = $state('');
  let keywordSpotlightsError = $state('');
  let saveKeywordSpotlightsButtonEl = $state<HTMLButtonElement | null>(null);
  let savingGlobalFilterRules = $state(false);
  let globalFilterRulesMessage = $state('');
  let globalFilterRulesError = $state('');
  let globalFilterRulesErrorField = $state<
    | 'global_block_rules'
    | 'global_keep_rules'
    | 'global_mark_read_rules'
    | 'global_auto_save_rules'
    | 'global_auto_tag_rules'
    | null
  >(null);
  let saveGlobalFilterRulesButtonEl = $state<HTMLButtonElement | null>(null);
  let testGlobalFilterRulesButtonEl = $state<HTMLButtonElement | null>(null);
  let globalFilterPreviewOpen = $state(false);
  let globalFilterPreviewLoading = $state(false);
  let globalFilterPreviewError = $state('');
  let globalFilterPreviewResult = $state<FilterRulePreviewResponse | null>(
    null,
  );
  let globalFilterApplying = $state(false);
  let globalFilterApplyError = $state('');
  let globalFilterApplyResult =
    $state<FilterRuleRetroactiveApplyResponse | null>(null);
  let globalFilterUndoing = $state(false);
  let globalFilterUndoError = $state('');
  let globalFilterUndoResult = $state<FilterRuleRetroactiveUndoResponse | null>(
    null,
  );
  let globalFilterPreviewSnapshot = $state<{
    blockRules: string;
    keepRules: string;
    markReadRules: string;
    autoSaveRules: string;
    autoTagRules: string;
  } | null>(null);
  const globalFilterPreviewStale = $derived(
    globalFilterPreviewResult !== null &&
      globalFilterPreviewSnapshot !== null &&
      (globalBlockRules !== globalFilterPreviewSnapshot.blockRules ||
        globalKeepRules !== globalFilterPreviewSnapshot.keepRules ||
        globalMarkReadRules !== globalFilterPreviewSnapshot.markReadRules ||
        globalAutoSaveRules !== globalFilterPreviewSnapshot.autoSaveRules ||
        globalAutoTagRules !== globalFilterPreviewSnapshot.autoTagRules),
  );
  const keywordSpotlightsDirty = $derived(
    keywordSpotlights !== savedKeywordSpotlights,
  );
  const globalFilterRulesDirty = $derived(
    globalBlockRules !== savedGlobalBlockRules ||
      globalKeepRules !== savedGlobalKeepRules ||
      globalMarkReadRules !== savedGlobalMarkReadRules ||
      globalAutoSaveRules !== savedGlobalAutoSaveRules ||
      globalAutoTagRules !== savedGlobalAutoTagRules,
  );

  async function saveKeywordSpotlights(triggerEl?: HTMLElement | null) {
    if (savingKeywordSpotlights || !keywordSpotlightsDirty) return;
    const focusGuard = createFocusGuard(
      triggerEl ?? (() => saveKeywordSpotlightsButtonEl),
    );
    savingKeywordSpotlights = true;
    keywordSpotlightsMessage = '';
    keywordSpotlightsError = '';
    try {
      const response = await fetchWithCsrf('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: KEYWORD_SPOTLIGHTS_SETTING_KEY,
          value: keywordSpotlights,
        }),
      });
      const result = (await response.json().catch(() => null)) as {
        success?: boolean;
        message?: string;
        error?: string;
        keywordSpotlights?: string;
      } | null;
      if (response.status === 401) {
        markSessionExpired();
        keywordSpotlightsError =
          'Session expired — sign in to save keyword spotlights.';
        return;
      }
      if (!response.ok || !result?.success) {
        keywordSpotlightsError =
          result?.message ||
          result?.error ||
          'Could not save keyword spotlights.';
        return;
      }
      savedKeywordSpotlights =
        typeof result.keywordSpotlights === 'string'
          ? result.keywordSpotlights
          : keywordSpotlights;
      keywordSpotlights = savedKeywordSpotlights;
      keywordSpotlightsMessage = result.message || 'Keyword spotlights saved.';
      await persistOfflineGlobalSettings(String(data.userId || 'admin'), {
        keywordSpotlights: parseStoredKeywordSpotlights(savedKeywordSpotlights)
          .terms,
      }).catch(() => undefined);
      await invalidateAll();
    } catch {
      keywordSpotlightsError = 'Could not save keyword spotlights.';
    } finally {
      savingKeywordSpotlights = false;
      await tick();
      focusGuard.retain();
    }
  }

  async function saveGlobalFilterRules(triggerEl?: HTMLElement | null) {
    if (savingGlobalFilterRules || !globalFilterRulesDirty) return;
    const focusGuard = createFocusGuard(
      triggerEl ?? (() => saveGlobalFilterRulesButtonEl),
    );
    savingGlobalFilterRules = true;
    globalFilterRulesMessage = '';
    globalFilterRulesError = '';
    globalFilterRulesErrorField = null;
    try {
      const response = await fetchWithCsrf('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'global_filter_rules',
          value: JSON.stringify({
            global_block_rules: globalBlockRules,
            global_keep_rules: globalKeepRules,
            global_mark_read_rules: globalMarkReadRules,
            global_auto_save_rules: globalAutoSaveRules,
            global_auto_tag_rules: globalAutoTagRules,
          }),
        }),
      });
      const result = (await response.json().catch(() => null)) as {
        success?: boolean;
        message?: string;
        error?: string;
        field?: string;
        globalBlockRules?: string;
        globalKeepRules?: string;
        globalMarkReadRules?: string;
        globalAutoSaveRules?: string;
        globalAutoTagRules?: string;
        globalFilterRuleStats?: FilterRuleStatsByCategory;
      } | null;
      if (response.status === 401) {
        markSessionExpired();
        globalFilterRulesError =
          'Session expired — sign in to save global filter rules.';
        return;
      }
      if (!response.ok || !result?.success) {
        globalFilterRulesError =
          result?.message ||
          result?.error ||
          'Could not save global filter rules.';
        globalFilterRulesErrorField =
          result?.field === 'global_keep_rules'
            ? 'global_keep_rules'
            : result?.field === 'global_mark_read_rules'
              ? 'global_mark_read_rules'
              : result?.field === 'global_auto_save_rules'
                ? 'global_auto_save_rules'
                : result?.field === 'global_auto_tag_rules'
                  ? 'global_auto_tag_rules'
                  : result?.field === 'global_block_rules'
                    ? 'global_block_rules'
                    : null;
        return;
      }
      savedGlobalBlockRules =
        typeof result.globalBlockRules === 'string'
          ? result.globalBlockRules
          : globalBlockRules;
      globalBlockRules = savedGlobalBlockRules;
      savedGlobalKeepRules =
        typeof result.globalKeepRules === 'string'
          ? result.globalKeepRules
          : globalKeepRules;
      globalKeepRules = savedGlobalKeepRules;
      savedGlobalMarkReadRules =
        typeof result.globalMarkReadRules === 'string'
          ? result.globalMarkReadRules
          : globalMarkReadRules;
      globalMarkReadRules = savedGlobalMarkReadRules;
      savedGlobalAutoSaveRules =
        typeof result.globalAutoSaveRules === 'string'
          ? result.globalAutoSaveRules
          : globalAutoSaveRules;
      globalAutoSaveRules = savedGlobalAutoSaveRules;
      savedGlobalAutoTagRules =
        typeof result.globalAutoTagRules === 'string'
          ? result.globalAutoTagRules
          : globalAutoTagRules;
      globalAutoTagRules = savedGlobalAutoTagRules;
      if (result.globalFilterRuleStats) {
        globalFilterRuleStats = result.globalFilterRuleStats;
      }
      globalFilterRulesMessage = result.message || 'Global filter rules saved.';
    } catch {
      globalFilterRulesError = 'Could not save global filter rules.';
    } finally {
      savingGlobalFilterRules = false;
      await tick();
      focusGuard.retain();
    }
  }

  async function runGlobalFilterRulesPreview(triggerEl?: HTMLElement | null) {
    if (globalFilterPreviewLoading || savingGlobalFilterRules) return;
    const focusGuard = createFocusGuard(
      triggerEl ?? (() => testGlobalFilterRulesButtonEl),
    );
    const snapshot = {
      blockRules: globalBlockRules,
      keepRules: globalKeepRules,
      markReadRules: globalMarkReadRules,
      autoSaveRules: globalAutoSaveRules,
      autoTagRules: globalAutoTagRules,
    };
    globalFilterPreviewOpen = true;
    globalFilterPreviewLoading = true;
    globalFilterPreviewError = '';
    globalFilterApplyError = '';
    globalFilterUndoError = '';
    globalFilterRulesError = '';
    globalFilterRulesErrorField = null;
    try {
      const response = await fetchWithCsrf('/api/settings/preview-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          global_block_rules: snapshot.blockRules,
          global_keep_rules: snapshot.keepRules,
          global_mark_read_rules: snapshot.markReadRules,
          global_auto_save_rules: snapshot.autoSaveRules,
          global_auto_tag_rules: snapshot.autoTagRules,
        }),
      });
      const result = (await response.json().catch(() => null)) as
        (FilterRulePreviewResponse & { error?: string; field?: string }) | null;
      if (response.status === 401) {
        markSessionExpired();
        globalFilterPreviewResult = null;
        globalFilterPreviewError =
          'Session expired — sign in to preview global filter rules.';
        return;
      }
      if (
        !response.ok ||
        !result ||
        typeof result.evaluatedCount !== 'number'
      ) {
        globalFilterPreviewResult = null;
        const message =
          result?.error || 'Could not preview global filter rules.';
        globalFilterPreviewError = message;
        const mappedField =
          result?.field === 'global_keep_rules'
            ? 'global_keep_rules'
            : result?.field === 'global_mark_read_rules'
              ? 'global_mark_read_rules'
              : result?.field === 'global_auto_save_rules'
                ? 'global_auto_save_rules'
                : result?.field === 'global_auto_tag_rules'
                  ? 'global_auto_tag_rules'
                  : result?.field === 'global_block_rules'
                    ? 'global_block_rules'
                    : null;
        if (mappedField) {
          globalFilterRulesError = message;
          globalFilterRulesErrorField = mappedField;
        }
        return;
      }
      globalFilterPreviewResult = result;
      globalFilterPreviewSnapshot = snapshot;
    } catch {
      globalFilterPreviewResult = null;
      globalFilterPreviewError = 'Could not preview global filter rules.';
    } finally {
      globalFilterPreviewLoading = false;
      await tick();
      focusGuard.retain();
    }
  }

  async function applyGlobalFilterRulesRetroactively() {
    if (
      globalFilterApplying ||
      globalFilterUndoing ||
      savingGlobalFilterRules ||
      globalFilterRulesDirty ||
      globalFilterPreviewStale
    ) {
      return;
    }
    const scope = String(data.userId || 'admin');
    let shouldRefreshOffline = false;
    globalFilterApplying = true;
    globalFilterApplyError = '';
    globalFilterUndoError = '';
    globalFilterUndoResult = null;
    try {
      const response = await fetchWithCsrf('/api/settings/apply-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const result = (await response.json().catch(() => null)) as
        (FilterRuleRetroactiveApplyResponse & { error?: string }) | null;
      if (response.status === 401) {
        markSessionExpired();
        globalFilterApplyError =
          'Session expired — sign in to apply global filter rules.';
        return;
      }
      if (!response.ok || !result || typeof result.runId !== 'string') {
        globalFilterApplyError =
          result?.error || 'Could not apply global filter rules.';
        return;
      }
      clearSessionExpired();
      globalFilterApplyResult = result;
      if (result.stats) {
        globalFilterRuleStats = result.stats;
      }
      shouldRefreshOffline = result.affectedCount > 0;
    } catch {
      globalFilterApplyError = 'Could not apply global filter rules.';
    } finally {
      globalFilterApplying = false;
    }
    if (shouldRefreshOffline) {
      try {
        await refreshCachedSnapshot(scope, { force: true });
      } catch {
        // Isolate offline snapshot refresh errors.
      }
    }
  }

  async function undoGlobalFilterRulesApply(runId: string) {
    if (globalFilterUndoing || globalFilterApplying || !runId) return;
    const scope = String(data.userId || 'admin');
    let shouldRefreshOffline = false;
    globalFilterUndoing = true;
    globalFilterUndoError = '';
    try {
      const response = await fetchWithCsrf('/api/settings/apply-rules', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId }),
      });
      const result = (await response.json().catch(() => null)) as
        (FilterRuleRetroactiveUndoResponse & { error?: string }) | null;
      if (response.status === 401) {
        markSessionExpired();
        globalFilterUndoError =
          'Session expired — sign in to undo global filter rules.';
        return;
      }
      if (!response.ok || !result || typeof result.revertedCount !== 'number') {
        globalFilterUndoError =
          result?.error || 'Could not undo retroactive apply.';
        return;
      }
      clearSessionExpired();
      globalFilterUndoResult = result;
      if (result.stats) {
        globalFilterRuleStats = result.stats;
      }
      shouldRefreshOffline = result.revertedCount > 0;
    } catch {
      globalFilterUndoError = 'Could not undo retroactive apply.';
    } finally {
      globalFilterUndoing = false;
    }
    if (shouldRefreshOffline) {
      try {
        await refreshCachedSnapshot(scope, { force: true });
      } catch {
        // Isolate offline snapshot refresh errors.
      }
    }
  }

  let importingOpml = $state(false);
  let syncPollingOpen = $state(false);
  let dataPrivacyOpen = $state(false);
  let savingArticleSettings = $state(false);
  let articleSettingsMessage = $state('');
  let articleSettingsSubmitEl = $state<HTMLButtonElement | null>(null);
  let savingPolling = $state(false);
  let pollingMessage = $state('');
  let pollingSubmitEl = $state<HTMLButtonElement | null>(null);
  let opmlImportResult = $state<OpmlImportResult | null>(null);
  let opmlImportError = $state('');
  let opmlErrorsOpen = $state(false);
  let opmlErrorsDetailsEl = $state<HTMLDetailsElement | null>(null);
  let importOpmlButtonEl = $state<HTMLButtonElement | null>(null);
  let speechVoices = $state<SpeechSynthesisVoice[]>([]);
  let preferredSpeechVoice = $state('');
  let speechAutoAdvance = $state(DEFAULT_SPEECH_AUTO_ADVANCE);

  let offlineSummary = $state<OfflineStorageSummary | null>(null);
  let loadingOfflineSummary = $state(true);
  let isOnline = $state(true);
  let syncingOffline = $state(false);
  let clearingOfflineCache = $state(false);
  let confirmingClearOfflineCache = $state(false);
  let offlineStatusMessage = $state('');
  let offlineStatusError = $state(false);
  let syncOfflineButtonEl = $state<HTMLButtonElement | null>(null);
  let clearOfflineButtonEl = $state<HTMLButtonElement | null>(null);

  function formatOfflineBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) {
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatLastSynced(timestamp: number | null): string {
    if (!timestamp) return 'Not synced yet';
    const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (diffSec < 45) return 'Last synced just now';
    if (diffSec < 3600) {
      const mins = Math.max(1, Math.round(diffSec / 60));
      return `Last synced ${mins} ${mins === 1 ? 'minute' : 'minutes'} ago`;
    }
    if (diffSec < 86400) {
      const hrs = Math.round(diffSec / 3600);
      return `Last synced ${hrs} ${hrs === 1 ? 'hour' : 'hours'} ago`;
    }
    return `Last synced ${new Date(timestamp).toLocaleDateString()}`;
  }

  async function refreshOfflineSummary(): Promise<void> {
    const scope = String(data.userId || 'admin');
    try {
      offlineSummary = await getOfflineStorageSummary(scope);
    } catch {
      // Keep the previous summary if storage inspection fails transiently.
    } finally {
      loadingOfflineSummary = false;
    }
  }

  async function syncOfflineSnapshot(
    triggerEl?: HTMLElement | null,
  ): Promise<void> {
    if (syncingOffline || clearingOfflineCache || !isOnline) return;
    const scope = String(data.userId || 'admin');
    const focusGuard = createFocusGuard(
      triggerEl ?? (() => syncOfflineButtonEl),
    );
    syncingOffline = true;
    offlineStatusError = false;
    offlineStatusMessage = 'Downloading latest articles…';
    try {
      const ok = await refreshCachedSnapshot(scope, { force: true });
      await refreshOfflineSummary();
      if (ok) {
        const warmingMessage =
          'Snapshot up to date. Article text is ready offline, and hero images are warming in the background.';
        const readyMessage =
          'Snapshot up to date. Article text is ready offline.';
        const heroWarm = getScheduledHeroImagePrefetchPromise();
        if (heroWarm) {
          offlineStatusMessage = warmingMessage;
          void heroWarm.then(async () => {
            await refreshOfflineSummary();
            if (offlineStatusMessage === warmingMessage) {
              offlineStatusMessage = readyMessage;
            }
          });
        } else {
          offlineStatusMessage = readyMessage;
        }
      } else {
        offlineStatusError = true;
        offlineStatusMessage = !isOnline
          ? 'You are offline. Connect to the internet to sync a fresh snapshot.'
          : 'Could not sync offline snapshot. Try again in a moment.';
      }
    } catch {
      offlineStatusError = true;
      offlineStatusMessage =
        'Could not sync offline snapshot. Try again in a moment.';
    } finally {
      syncingOffline = false;
      await tick();
      focusGuard.retain();
    }
  }

  async function promptClearOfflineCache(): Promise<void> {
    if (clearingOfflineCache || syncingOffline) return;
    confirmingClearOfflineCache = true;
    await tick();
    document.getElementById('confirm-clear-offline-cache')?.focus();
  }

  async function cancelClearOfflineCache(): Promise<void> {
    if (clearingOfflineCache) return;
    confirmingClearOfflineCache = false;
    await tick();
    clearOfflineButtonEl?.focus();
  }

  async function confirmClearOfflineCache(
    triggerEl?: HTMLElement | null,
  ): Promise<void> {
    if (clearingOfflineCache || syncingOffline) return;
    const scope = String(data.userId || 'admin');
    const pendingBeforeClear = offlineSummary?.pendingOutboxCount ?? 0;
    const focusGuard = createFocusGuard(
      triggerEl ?? (() => findElementById('confirm-clear-offline-cache')),
    );
    clearingOfflineCache = true;
    offlineStatusError = false;
    offlineStatusMessage = '';
    try {
      await clearOfflineCache(scope);
      await refreshOfflineSummary();
      offlineStatusMessage =
        pendingBeforeClear > 0
          ? `Offline cache cleared. ${pendingBeforeClear} pending offline ${pendingBeforeClear === 1 ? 'change stays' : 'changes stay'} queued until synced.`
          : 'Offline cache cleared. You are still signed in.';
    } catch {
      offlineStatusError = true;
      offlineStatusMessage = 'Could not clear offline cache on this device.';
    } finally {
      clearingOfflineCache = false;
      confirmingClearOfflineCache = false;
      await tick();
      focusGuard.restore(() => clearOfflineButtonEl);
    }
  }

  const groupedSpeechVoices = $derived(
    groupSpeechVoicesByLanguage(
      speechVoices,
      typeof document !== 'undefined' ? document.documentElement.lang : null,
    ),
  );
  const selectedSpeechVoice = $derived.by(() => {
    if (!preferredSpeechVoice) return '';
    if (speechVoices.length === 0) return preferredSpeechVoice;
    const matched = speechVoices.find(
      (voice) =>
        voice.voiceURI === preferredSpeechVoice ||
        voice.name === preferredSpeechVoice,
    );
    return matched ? matched.voiceURI || matched.name : '';
  });

  let streamDensity = $state<StreamDensity>(DEFAULT_STREAM_DENSITY);

  onMount(() => {
    streamDensity = readStreamDensity();
    preferredSpeechVoice = readStoredSpeechVoice();
    speechAutoAdvance = readStoredSpeechAutoAdvance();
    speechVoices = getAvailableSpeechVoices();
    isOnline =
      typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    void refreshOfflineSummary();

    const refreshVoices = () => {
      speechVoices = getAvailableSpeechVoices();
    };
    const handleOnline = () => {
      isOnline = true;
      if (offlineStatusError) {
        offlineStatusError = false;
        offlineStatusMessage = '';
      }
    };
    const handleOffline = () => {
      isOnline = false;
    };
    const handleOfflineDataChanged = () => {
      void refreshOfflineSummary();
    };
    const syncStreamDensity = (event?: Event) => {
      if (!isStreamDensityStorageEvent(event)) return;
      streamDensity = resolveStreamDensityFromEvent(event);
    };
    const syncSpeechPreferences = (event?: Event) => {
      if (
        event &&
        'key' in event &&
        (event as StorageEvent).key !== null &&
        (event as StorageEvent).key !== SPEECH_VOICE_STORAGE_KEY &&
        (event as StorageEvent).key !== SPEECH_AUTO_ADVANCE_STORAGE_KEY
      ) {
        return;
      }
      preferredSpeechVoice = readStoredSpeechVoice();
      speechAutoAdvance = readStoredSpeechAutoAdvance();
    };

    const synth = 'speechSynthesis' in window ? window.speechSynthesis : null;
    if (synth && typeof synth.addEventListener === 'function') {
      synth.addEventListener('voiceschanged', refreshVoices);
    }
    window.addEventListener('storage', syncStreamDensity);
    window.addEventListener(STREAM_DENSITY_CHANGED_EVENT, syncStreamDensity);
    window.addEventListener('storage', syncSpeechPreferences);
    window.addEventListener(
      SPEECH_PREFERENCES_CHANGED_EVENT,
      syncSpeechPreferences,
    );
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener(
      OFFLINE_ARTICLES_CHANGED_EVENT,
      handleOfflineDataChanged,
    );
    window.addEventListener(
      OFFLINE_OUTBOX_CHANGED_EVENT,
      handleOfflineDataChanged,
    );

    return () => {
      if (synth && typeof synth.removeEventListener === 'function') {
        synth.removeEventListener('voiceschanged', refreshVoices);
      }
      window.removeEventListener('storage', syncStreamDensity);
      window.removeEventListener(
        STREAM_DENSITY_CHANGED_EVENT,
        syncStreamDensity,
      );
      window.removeEventListener('storage', syncSpeechPreferences);
      window.removeEventListener(
        SPEECH_PREFERENCES_CHANGED_EVENT,
        syncSpeechPreferences,
      );
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener(
        OFFLINE_ARTICLES_CHANGED_EVENT,
        handleOfflineDataChanged,
      );
      window.removeEventListener(
        OFFLINE_OUTBOX_CHANGED_EVENT,
        handleOfflineDataChanged,
      );
    };
  });

  function handleSettingsStreamDensityChange(next: StreamDensity): void {
    if (streamDensity === next) return;
    streamDensity = writeStreamDensity(next);
  }

  function handleSettingsVoiceChange(event: Event): void {
    const selectEl = event.currentTarget as HTMLSelectElement | null;
    if (!selectEl) return;
    preferredSpeechVoice = writeStoredSpeechVoice(selectEl.value);
  }

  function handleSettingsAutoAdvanceChange(event: Event): void {
    const checkboxEl = event.currentTarget as HTMLInputElement | null;
    if (!checkboxEl) return;
    speechAutoAdvance = writeStoredSpeechAutoAdvance(checkboxEl.checked);
  }

  let remoteOpmlUrl = $state('');
  let remoteOpmlInputEl = $state<HTMLInputElement | null>(null);
  let remoteOpmlSubmitEl = $state<HTMLButtonElement | null>(null);
  let dataPrivacySummaryEl = $state<HTMLElement | null>(null);
  let opmlPreview = $state<OpmlImportPreviewState | null>(null);
  let opmlPreviewBusy = $state(false);
  let urlListImportOpen = $state(false);
  let importUrlListButtonEl = $state<HTMLButtonElement | null>(null);

  const opmlImport = createOpmlImportController({
    getUserScope: () => String(data.userId || 'admin'),
    isBusy: () => importingOpml,
    setBusy: (busy) => {
      importingOpml = busy;
    },
    setResult: (result) => {
      opmlImportResult = result;
    },
    setError: (message) => {
      opmlImportError = message;
    },
    setErrorsOpen: (open) => {
      opmlErrorsOpen = open;
    },
    getErrorsDetailsEl: () => opmlErrorsDetailsEl,
    getRemoteUrl: () => remoteOpmlUrl,
    setRemoteUrl: (value) => {
      remoteOpmlUrl = value;
    },
    getFileTriggerEl: () => importOpmlButtonEl,
    getRemoteInputEl: () => remoteOpmlInputEl,
    getRemoteSubmitEl: () => remoteOpmlSubmitEl,
    setPreview: (state) => {
      opmlPreview = state;
    },
    setPreviewBusy: (busy) => {
      opmlPreviewBusy = busy;
    },
    fallbackFocus: [() => importOpmlButtonEl, () => dataPrivacySummaryEl],
    onRevealSummary: () => {
      dataPrivacyOpen = true;
    },
  });
</script>

<svelte:head>
  <title>Settings · Feed Me Maybe</title>
</svelte:head>

<div class="space-y-5">
  <div class="mb-1">
    <p class="text-sm text-[var(--fmm-ink-muted)]">
      Keep the essentials close. Less-frequently changed options are grouped
      below.
    </p>
  </div>

  <section
    class="glass-card p-5"
    aria-labelledby="appearance-heading"
    in:fly={{ y: 12, duration: 300 }}
  >
    <div class="mb-4 flex items-start justify-between gap-4">
      <div>
        <h2
          id="appearance-heading"
          class="text-sm font-semibold text-[var(--fmm-ink)]"
        >
          Appearance
        </h2>
        <p class="mt-1 text-xs text-[var(--fmm-ink-muted)]">
          Choose the color system for the app.
        </p>
      </div>
      <span class="shrink-0 text-xs text-[var(--fmm-ink-muted)]">
        {THEMES.length} themes
      </span>
    </div>
    <ThemeChooser />
  </section>

  <section
    class="glass-card p-5"
    aria-labelledby="reading-heading"
    in:fly={{ y: 12, duration: 300, delay: 60 }}
  >
    <div class="mb-4">
      <h2
        id="reading-heading"
        class="text-sm font-semibold text-[var(--fmm-ink)]"
      >
        Reading
      </h2>
      <p class="mt-1 text-xs text-[var(--fmm-ink-muted)]">
        Choose stream sort and feed filter defaults, plus how articles open and
        leave the list.
      </p>
    </div>
    <form
      method="POST"
      action="?/updateArticleSettings"
      {@attach fromAction(enhance, () => ({ formData, cancel }) => {
        if (savingArticleSettings) {
          cancel();
          return;
        }
        const focusGuard = createFocusGuard(() => articleSettingsSubmitEl);
        const submittedSort = formData.get('defaultArticleSort');
        const submittedFilter = formData.get('defaultFeedFilter');
        const submittedMarkReadOnScroll =
          formData.get('markReadOnScroll') === 'on';
        savingArticleSettings = true;
        articleSettingsMessage = '';
        return async ({ result, update }) => {
          try {
            await update({ reset: false });
            if (result.type === 'success') {
              articleSettingsMessage = 'Reading settings saved.';
              if (typeof window !== 'undefined') {
                window.dispatchEvent(
                  new CustomEvent('feed-me-maybe:stream-defaults-saved', {
                    detail: {
                      sort:
                        typeof submittedSort === 'string'
                          ? submittedSort
                          : undefined,
                      feedFilter:
                        typeof submittedFilter === 'string'
                          ? submittedFilter
                          : undefined,
                      markReadOnScroll: submittedMarkReadOnScroll,
                    },
                  }),
                );
              }
            }
          } finally {
            savingArticleSettings = false;
            await tick();
            focusGuard.retain();
          }
        };
      })}
      class="space-y-4"
      aria-describedby={form?.action === 'updateArticleSettings' && form?.error
        ? 'article-settings-error'
        : undefined}
    >
      <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
        <label class="label">
          <span class="mb-1 block text-xs text-[var(--fmm-ink-muted)]">
            Default article sort
          </span>
          <select
            id="default-article-sort"
            name="defaultArticleSort"
            class="select glass-input text-sm"
            value={data.defaultArticleSort ?? 'ranked'}
            required
            aria-invalid={form?.action === 'updateArticleSettings' &&
            form?.field === 'defaultArticleSort'
              ? 'true'
              : undefined}
            aria-describedby={form?.action === 'updateArticleSettings' &&
            form?.error
              ? 'article-settings-error'
              : undefined}
          >
            {#each ARTICLE_SORT_OPTIONS as option (option.value)}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
        </label>
        <label class="label">
          <span class="mb-1 block text-xs text-[var(--fmm-ink-muted)]">
            Default feed filter
          </span>
          <select
            id="default-feed-filter"
            name="defaultFeedFilter"
            class="select glass-input text-sm"
            value={data.defaultFeedFilter ?? 'all'}
            required
            aria-invalid={form?.action === 'updateArticleSettings' &&
            form?.field === 'defaultFeedFilter'
              ? 'true'
              : undefined}
            aria-describedby={form?.action === 'updateArticleSettings' &&
            form?.error
              ? 'article-settings-error'
              : undefined}
          >
            {#each FEED_FILTER_OPTIONS as option (option.value)}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
        </label>
        <label class="label">
          <span class="mb-1 block text-xs text-[var(--fmm-ink-muted)]">
            Default article open mode
          </span>
          <select
            id="article-open-mode"
            name="openMode"
            class="select glass-input text-sm"
            value={data.articleOpenMode}
            onchange={() => {
              articleSettingsMessage = '';
            }}
            required
            aria-invalid={form?.action === 'updateArticleSettings' &&
            form?.field === 'openMode'
              ? 'true'
              : undefined}
            aria-describedby={form?.action === 'updateArticleSettings' &&
            form?.error
              ? 'article-settings-error'
              : undefined}
          >
            {#each ARTICLE_OPEN_MODES as option (option.value)}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
        </label>
        <label class="label">
          <span class="mb-1 block text-xs text-[var(--fmm-ink-muted)]">
            Auto-mark unread as read after (days)
          </span>
          <input
            id="auto-mark-read-days"
            name="autoMarkReadDays"
            type="number"
            min="0"
            max="365"
            step="1"
            value={data.autoMarkReadDays ?? 0}
            oninput={() => {
              articleSettingsMessage = '';
            }}
            class="input glass-input text-sm"
            required
            aria-invalid={form?.action === 'updateArticleSettings' &&
            form?.field === 'autoMarkReadDays'
              ? 'true'
              : undefined}
            aria-describedby={form?.action === 'updateArticleSettings' &&
            form?.error
              ? 'auto-mark-read-days-help article-settings-error'
              : 'auto-mark-read-days-help'}
          />
          <span
            id="auto-mark-read-days-help"
            class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
          >
            0 disables automatic expiration. Saved bookmarks are never expired.
          </span>
        </label>
        <label class="flex min-h-11 items-center gap-3">
          <input
            type="checkbox"
            name="hideOnOpen"
            checked={data.hideOnOpen}
            onchange={() => {
              articleSettingsMessage = '';
            }}
            class="checkbox"
            id="hideOnOpen"
          />
          <span class="text-sm text-[var(--fmm-ink-secondary)]">
            Hide article after opening
          </span>
        </label>
        <label class="flex min-h-11 items-center gap-3">
          <input
            type="checkbox"
            name="markReadOnScroll"
            checked={Boolean(data.markReadOnScroll)}
            onchange={() => {
              articleSettingsMessage = '';
            }}
            class="checkbox"
            id="markReadOnScroll"
          />
          <span class="text-sm text-[var(--fmm-ink-secondary)]">
            Mark articles as read on scroll
          </span>
        </label>
      </div>
      {#if form?.action === 'updateArticleSettings' && form?.error}
        <p
          id="article-settings-error"
          class="text-sm text-[var(--fmm-error-fg)]"
          role="alert"
        >
          {form.error}
        </p>
      {/if}
      <div class="flex flex-wrap items-center gap-3">
        <SpinnerButton
          bind:buttonEl={articleSettingsSubmitEl}
          type="submit"
          busy={savingArticleSettings}
          label="Save reading settings"
          busyLabel="Saving…"
          baseClass="btn preset-filled-primary-500 inline-flex min-h-11 items-center gap-2 text-sm"
        >
          {#snippet icon()}
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <path
                d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"
              /><polyline points="17 21 17 13 7 13 7 21" /><polyline
                points="7 3 7 8 15 8"
              />
            </svg>
          {/snippet}
        </SpinnerButton>
        {#if !savingArticleSettings && !(form?.action === 'updateArticleSettings' && form?.error) && (articleSettingsMessage || (form?.action === 'updateArticleSettings' && form?.success))}
          <p
            id="article-settings-status"
            class="text-xs text-[var(--fmm-success-fg)]"
            role="status"
            aria-live="polite"
          >
            {articleSettingsMessage || 'Reading settings saved.'}
          </p>
        {/if}
      </div>
    </form>

    <div class="mt-5 border-t border-[var(--fmm-rule)] pt-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3
            class="text-xs font-semibold tracking-wide text-[var(--fmm-ink-secondary)] uppercase"
          >
            Stream density
          </h3>
          <p class="mt-1 text-xs leading-5 text-[var(--fmm-ink-muted)]">
            Choose between rich media cards and a compact headline list. Saved
            on this device and applies immediately across all streams.
          </p>
        </div>
        <div
          class="feed-sort-tabs"
          role="group"
          aria-label="Stream density"
          data-settings-stream-density
        >
          {#each STREAM_DENSITY_OPTIONS as option (option.value)}
            <button
              type="button"
              class={[
                'feed-sort-tab min-h-11',
                { 'feed-sort-tab-active': streamDensity === option.value },
              ]}
              aria-pressed={streamDensity === option.value}
              data-settings-stream-density-option={option.value}
              onclick={() => handleSettingsStreamDensityChange(option.value)}
            >
              {option.label}
            </button>
          {/each}
        </div>
      </div>
    </div>

    <div class="mt-5 border-t border-[var(--fmm-rule)] pt-4">
      <h3
        id="read-aloud"
        class="text-xs font-semibold tracking-wide text-[var(--fmm-ink-secondary)] uppercase"
      >
        Read aloud
      </h3>
      <p class="mt-1 text-xs leading-5 text-[var(--fmm-ink-muted)]">
        Choose the voice this device uses to read articles.
      </p>
      {#if data.speechConfig}
        <SpeechEngineSettings config={data.speechConfig} />
      {/if}
      <div class="mt-3 grid grid-cols-1 gap-4 md:grid-cols-2">
        <label class="label">
          <span class="mb-1 block text-xs text-[var(--fmm-ink-muted)]">
            Device voice
          </span>
          <select
            id="speech-voice-select"
            data-settings-speech-voice
            class="select glass-input min-h-11 text-sm"
            {@attach fromAction(syncSelectElementValue, () => ({
              value: selectedSpeechVoice,
              count: speechVoices.length,
            }))}
            onchange={handleSettingsVoiceChange}
          >
            <option value="" selected={selectedSpeechVoice === ''}>
              Automatic (article language)
            </option>
            {#if preferredSpeechVoice && speechVoices.length === 0}
              <option
                value={preferredSpeechVoice}
                selected={selectedSpeechVoice === preferredSpeechVoice}
              >
                Saved voice ({preferredSpeechVoice})
              </option>
            {/if}
            {#each groupedSpeechVoices as group (group.lang)}
              <optgroup label={group.label}>
                {#each group.voices as voice (voice.voiceURI || `${voice.name}-${voice.lang}`)}
                  {const voiceOptionValue = $derived(
                    voice.voiceURI || voice.name,
                  )}
                  <option
                    value={voiceOptionValue}
                    selected={selectedSpeechVoice === voiceOptionValue}
                  >
                    {voice.name}{voice.default ? ' · Default' : ''}
                  </option>
                {/each}
              </optgroup>
            {/each}
          </select>
        </label>
        <label class="flex min-h-11 items-center gap-3 md:pt-5">
          <input
            type="checkbox"
            id="speech-auto-advance"
            data-settings-speech-auto-advance
            checked={speechAutoAdvance}
            onchange={handleSettingsAutoAdvanceChange}
            class="checkbox"
          />
          <span class="text-sm text-[var(--fmm-ink-secondary)]">
            Auto-advance to next article while listening
          </span>
        </label>
      </div>
    </div>
  </section>

  <section
    class="glass-card p-5"
    aria-labelledby="keyword-spotlights-heading"
    in:fly={{ y: 12, duration: 300, delay: 65 }}
  >
    <div class="mb-4">
      <h2
        id="keyword-spotlights-heading"
        class="text-sm font-semibold text-[var(--fmm-ink)]"
      >
        Keyword spotlights
      </h2>
      <p class="mt-1 text-xs leading-5 text-[var(--fmm-ink-muted)]">
        Passively highlight watched words or phrases across all streams and
        opened articles without hiding items or changing tags.
      </p>
    </div>
    <div class="space-y-4">
      <label class="label">
        <span class="mb-1 block text-xs text-[var(--fmm-ink-muted)]">
          Watched terms (optional)
        </span>
        <textarea
          id="keyword-spotlights"
          class="textarea glass-input font-mono text-sm"
          rows="4"
          bind:value={keywordSpotlights}
          oninput={() => {
            keywordSpotlightsMessage = '';
            keywordSpotlightsError = '';
          }}
          placeholder="local-first&#10;SQLite&#10;SvelteKit"
          readonly={savingKeywordSpotlights}
          aria-disabled={savingKeywordSpotlights ? 'true' : undefined}
          aria-invalid={keywordSpotlightsError ? 'true' : undefined}
          aria-describedby={keywordSpotlightsError
            ? 'keyword-spotlights-help keyword-spotlights-error'
            : 'keyword-spotlights-help'}></textarea>
        <span
          id="keyword-spotlights-help"
          class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
        >
          One word or phrase per line ({MIN_KEYWORD_SPOTLIGHT_LENGTH}–{MAX_KEYWORD_SPOTLIGHT_LENGTH}
          characters each, up to {MAX_KEYWORD_SPOTLIGHT_TERMS} terms). Matches are
          case-insensitive and ignore accents. Clear all lines and save to turn off
          spotlights.
        </span>
      </label>
      {#if keywordSpotlightsError}
        <p
          id="keyword-spotlights-error"
          class="text-sm text-[var(--fmm-error-fg)]"
          role="alert"
        >
          {keywordSpotlightsError}
        </p>
      {/if}
      <div class="flex flex-wrap items-center gap-3">
        <button
          bind:this={saveKeywordSpotlightsButtonEl}
          id="save-keyword-spotlights-trigger"
          type="button"
          class="btn preset-filled-primary-500 inline-flex min-h-11 items-center gap-2 text-sm"
          aria-disabled={savingKeywordSpotlights || !keywordSpotlightsDirty}
          aria-busy={savingKeywordSpotlights}
          aria-describedby={keywordSpotlightsError
            ? 'keyword-spotlights-error'
            : keywordSpotlightsMessage
              ? 'keyword-spotlights-status'
              : undefined}
          onclick={(event) => {
            if (
              guardAriaDisabledClick(
                event,
                savingKeywordSpotlights || !keywordSpotlightsDirty,
              )
            ) {
              return;
            }
            void saveKeywordSpotlights(event.currentTarget);
          }}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(
              event,
              savingKeywordSpotlights || !keywordSpotlightsDirty,
            )}
        >
          {savingKeywordSpotlights ? 'Saving…' : 'Save keyword spotlights'}
        </button>
        {#if !savingKeywordSpotlights && !keywordSpotlightsError && keywordSpotlightsMessage}
          <p
            id="keyword-spotlights-status"
            class="text-xs text-[var(--fmm-success-fg)]"
            role="status"
            aria-live="polite"
          >
            {keywordSpotlightsMessage}
          </p>
        {/if}
      </div>
    </div>
  </section>

  <section
    class="glass-card p-5"
    aria-labelledby="global-filter-rules-heading"
    in:fly={{ y: 12, duration: 300, delay: 70 }}
  >
    <div class="mb-4">
      <h2
        id="global-filter-rules-heading"
        class="text-sm font-semibold text-[var(--fmm-ink)]"
      >
        Global filter rules
      </h2>
      <p class="mt-1 text-xs leading-5 text-[var(--fmm-ink-muted)]">
        Automatically hide, auto-save, or mark read matching new items across
        all feeds on ingest. Hide rules run first; for visible items, auto-save
        rules take precedence over mark-read rules.
      </p>
    </div>
    <div class="space-y-4">
      <label class="label">
        <span class="mb-1 block text-xs text-[var(--fmm-ink-muted)]">
          Global block rules (optional)
        </span>
        <textarea
          id="global-block-rules"
          class="textarea glass-input font-mono text-sm"
          rows="3"
          bind:value={globalBlockRules}
          oninput={() => {
            globalFilterRulesMessage = '';
            if (globalFilterRulesErrorField === 'global_block_rules') {
              globalFilterRulesError = '';
              globalFilterRulesErrorField = null;
            }
          }}
          placeholder="Sponsored&#10;title:Podcast&#10;author:Bot"
          readonly={savingGlobalFilterRules}
          aria-disabled={savingGlobalFilterRules ? 'true' : undefined}
          aria-invalid={globalFilterRulesErrorField === 'global_block_rules'
            ? 'true'
            : undefined}
          aria-describedby={globalFilterRulesErrorField ===
            'global_block_rules' && globalFilterRulesError
            ? 'global-block-rules-help global-filter-rules-error'
            : 'global-block-rules-help'}></textarea>
        <span
          id="global-block-rules-help"
          class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
        >
          One case-insensitive rule per line. Matching new items are hidden on
          ingest unless overridden by a keep rule. Optional prefixes:
          <code>title:</code>, <code>author:</code>, <code>url:</code>,
          <code>tag:</code>.
        </span>
        {#if globalFilterRuleStats}
          <FilterRuleStatsSummary
            entries={globalFilterRuleStats.block}
            windowDays={globalFilterRuleStats.windowDays}
            categoryLabel="Global block rules 30-day activity"
          />
        {/if}
      </label>
      <label class="label">
        <span class="mb-1 block text-xs text-[var(--fmm-ink-muted)]">
          Global keep rules (optional)
        </span>
        <textarea
          id="global-keep-rules"
          class="textarea glass-input font-mono text-sm"
          rows="3"
          bind:value={globalKeepRules}
          oninput={() => {
            globalFilterRulesMessage = '';
            if (globalFilterRulesErrorField === 'global_keep_rules') {
              globalFilterRulesError = '';
              globalFilterRulesErrorField = null;
            }
          }}
          placeholder="SQLite&#10;Svelte&#10;tag:release"
          readonly={savingGlobalFilterRules}
          aria-disabled={savingGlobalFilterRules ? 'true' : undefined}
          aria-invalid={globalFilterRulesErrorField === 'global_keep_rules'
            ? 'true'
            : undefined}
          aria-describedby={globalFilterRulesErrorField ===
            'global_keep_rules' && globalFilterRulesError
            ? 'global-keep-rules-help global-filter-rules-error'
            : 'global-keep-rules-help'}></textarea>
        <span
          id="global-keep-rules-help"
          class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
        >
          One case-insensitive rule per line. When set and a feed has no
          per-feed keep rules, new items must match at least one rule to stay
          visible.
        </span>
        {#if globalFilterRuleStats}
          <FilterRuleStatsSummary
            entries={globalFilterRuleStats.keep}
            windowDays={globalFilterRuleStats.windowDays}
            categoryLabel="Global keep rules 30-day activity"
          />
        {/if}
      </label>
      <label class="label">
        <span class="mb-1 block text-xs text-[var(--fmm-ink-muted)]">
          Global mark-read rules (optional)
        </span>
        <textarea
          id="global-mark-read-rules"
          class="textarea glass-input font-mono text-sm"
          rows="3"
          bind:value={globalMarkReadRules}
          oninput={() => {
            globalFilterRulesMessage = '';
            if (globalFilterRulesErrorField === 'global_mark_read_rules') {
              globalFilterRulesError = '';
              globalFilterRulesErrorField = null;
            }
          }}
          placeholder="title:patch notes&#10;tag:changelog"
          readonly={savingGlobalFilterRules}
          aria-disabled={savingGlobalFilterRules ? 'true' : undefined}
          aria-invalid={globalFilterRulesErrorField === 'global_mark_read_rules'
            ? 'true'
            : undefined}
          aria-describedby={globalFilterRulesErrorField ===
            'global_mark_read_rules' && globalFilterRulesError
            ? 'global-mark-read-rules-help global-filter-rules-error'
            : 'global-mark-read-rules-help'}></textarea>
        <span
          id="global-mark-read-rules-help"
          class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
        >
          One case-insensitive rule per line. Matching visible new items are
          marked read on ingest while remaining searchable. Optional prefixes:
          <code>title:</code>, <code>author:</code>, <code>url:</code>,
          <code>tag:</code>.
        </span>
        {#if globalFilterRuleStats}
          <FilterRuleStatsSummary
            entries={globalFilterRuleStats.markRead}
            windowDays={globalFilterRuleStats.windowDays}
            categoryLabel="Global mark-read rules 30-day activity"
          />
        {/if}
      </label>
      <label class="label">
        <span class="mb-1 block text-xs text-[var(--fmm-ink-muted)]">
          Global auto-save rules (optional)
        </span>
        <textarea
          id="global-auto-save-rules"
          class="textarea glass-input font-mono text-sm"
          rows="3"
          bind:value={globalAutoSaveRules}
          oninput={() => {
            globalFilterRulesMessage = '';
            if (globalFilterRulesErrorField === 'global_auto_save_rules') {
              globalFilterRulesError = '';
              globalFilterRulesErrorField = null;
            }
          }}
          placeholder="tag:security&#10;author:Jane Doe"
          readonly={savingGlobalFilterRules}
          aria-disabled={savingGlobalFilterRules ? 'true' : undefined}
          aria-invalid={globalFilterRulesErrorField === 'global_auto_save_rules'
            ? 'true'
            : undefined}
          aria-describedby={globalFilterRulesErrorField ===
            'global_auto_save_rules' && globalFilterRulesError
            ? 'global-auto-save-rules-help global-filter-rules-error'
            : 'global-auto-save-rules-help'}></textarea>
        <span
          id="global-auto-save-rules-help"
          class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
        >
          One case-insensitive rule per line. Matching visible new items are
          saved automatically on ingest and stay unread (overrides mark-read
          rules). Optional prefixes: <code>title:</code>, <code>author:</code>,
          <code>url:</code>, <code>tag:</code>.
        </span>
        {#if globalFilterRuleStats}
          <FilterRuleStatsSummary
            entries={globalFilterRuleStats.autoSave}
            windowDays={globalFilterRuleStats.windowDays}
            categoryLabel="Global auto-save rules 30-day activity"
          />
        {/if}
      </label>
      <label class="label">
        <span class="mb-1 block text-xs text-[var(--fmm-ink-muted)]">
          Global auto-tag rules (optional)
        </span>
        <textarea
          id="global-auto-tag-rules"
          class="textarea glass-input font-mono text-sm"
          rows="3"
          bind:value={globalAutoTagRules}
          oninput={() => {
            globalFilterRulesMessage = '';
            if (globalFilterRulesErrorField === 'global_auto_tag_rules') {
              globalFilterRulesError = '';
              globalFilterRulesErrorField = null;
            }
          }}
          placeholder="security <= tag:cve&#10;must-read <= author:Jane Doe"
          readonly={savingGlobalFilterRules}
          aria-disabled={savingGlobalFilterRules ? 'true' : undefined}
          aria-invalid={globalFilterRulesErrorField === 'global_auto_tag_rules'
            ? 'true'
            : undefined}
          aria-describedby={globalFilterRulesErrorField ===
            'global_auto_tag_rules' && globalFilterRulesError
            ? 'global-auto-tag-rules-help global-filter-rules-error'
            : 'global-auto-tag-rules-help'}></textarea>
        <span
          id="global-auto-tag-rules-help"
          class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
        >
          One rule per line using <code>tag &lt;= pattern</code>. Matching
          visible new items receive the custom tag on ingest alongside any
          auto-save or mark-read action. Optional prefixes: <code>title:</code>,
          <code>author:</code>, <code>url:</code>, <code>tag:</code>.
        </span>
        {#if globalFilterRuleStats}
          <FilterRuleStatsSummary
            entries={globalFilterRuleStats.autoTag}
            windowDays={globalFilterRuleStats.windowDays}
            categoryLabel="Global auto-tag rules 30-day activity"
          />
        {/if}
      </label>
      {#if globalFilterRulesError}
        <p
          id="global-filter-rules-error"
          class="text-sm text-[var(--fmm-error-fg)]"
          role="alert"
        >
          {globalFilterRulesError}
        </p>
      {/if}
      <div class="flex flex-wrap items-center gap-3">
        <button
          bind:this={saveGlobalFilterRulesButtonEl}
          id="save-global-filter-rules-trigger"
          type="button"
          class="btn preset-filled-primary-500 inline-flex min-h-11 items-center gap-2 text-sm"
          aria-disabled={savingGlobalFilterRules || !globalFilterRulesDirty}
          aria-busy={savingGlobalFilterRules}
          aria-describedby={globalFilterRulesError
            ? 'global-filter-rules-error'
            : globalFilterRulesMessage
              ? 'global-filter-rules-status'
              : undefined}
          onclick={(event) => {
            if (
              guardAriaDisabledClick(
                event,
                savingGlobalFilterRules || !globalFilterRulesDirty,
              )
            ) {
              return;
            }
            void saveGlobalFilterRules(event.currentTarget);
          }}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(
              event,
              savingGlobalFilterRules || !globalFilterRulesDirty,
            )}
        >
          {savingGlobalFilterRules ? 'Saving…' : 'Save global filter rules'}
        </button>
        <button
          bind:this={testGlobalFilterRulesButtonEl}
          id="test-global-filter-rules-trigger"
          type="button"
          class="btn preset-filled-surface-200-800 inline-flex min-h-11 items-center gap-2 text-sm aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          aria-disabled={globalFilterPreviewLoading || savingGlobalFilterRules}
          aria-busy={globalFilterPreviewLoading}
          aria-expanded={globalFilterPreviewOpen}
          aria-controls="global-filter-rules-preview-panel"
          onclick={(event) => {
            if (
              guardAriaDisabledClick(
                event,
                globalFilterPreviewLoading || savingGlobalFilterRules,
              )
            ) {
              return;
            }
            void runGlobalFilterRulesPreview(event.currentTarget);
          }}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(
              event,
              globalFilterPreviewLoading || savingGlobalFilterRules,
            )}
        >
          {globalFilterPreviewLoading ? 'Testing…' : 'Test rules'}
        </button>
        {#if !savingGlobalFilterRules && !globalFilterRulesError && globalFilterRulesMessage}
          <p
            id="global-filter-rules-status"
            class="text-xs text-[var(--fmm-success-fg)]"
            role="status"
            aria-live="polite"
          >
            {globalFilterRulesMessage}
          </p>
        {/if}
      </div>
      <FilterRulePreviewPanel
        id="global-filter-rules-preview-panel"
        open={globalFilterPreviewOpen}
        loading={globalFilterPreviewLoading}
        error={globalFilterPreviewError}
        result={globalFilterPreviewResult}
        stale={globalFilterPreviewStale}
        showFeedTitle={true}
        emptyMessage="No recent stored articles found across active feeds."
        applyScopeLabel="all active feeds (global)"
        hasUnsavedChanges={globalFilterRulesDirty}
        applying={globalFilterApplying}
        applyError={globalFilterApplyError}
        applyResult={globalFilterApplyResult}
        undoing={globalFilterUndoing}
        undoError={globalFilterUndoError}
        undoResult={globalFilterUndoResult}
        onApply={applyGlobalFilterRulesRetroactively}
        onUndo={undoGlobalFilterRulesApply}
        onClose={() => {
          globalFilterPreviewOpen = false;
          testGlobalFilterRulesButtonEl?.focus();
        }}
      />
    </div>
  </section>

  <section
    class="glass-card p-5"
    aria-labelledby="offline-storage-heading"
    in:fly={{ y: 12, duration: 300, delay: 80 }}
  >
    <div class="mb-4">
      <h2
        id="offline-storage-heading"
        class="text-sm font-semibold text-[var(--fmm-ink)]"
      >
        Offline storage and sync
      </h2>
      <p class="mt-1 text-xs leading-5 text-[var(--fmm-ink-muted)]">
        Verify local offline readiness, download the latest snapshot with hero
        images, or clear cached data on this device.
      </p>
    </div>

    <div
      class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-4"
    >
      <div
        class="mb-3 border-b border-[var(--fmm-rule)] pb-3 text-xs text-[var(--fmm-ink-muted)]"
        data-offline-connection-summary
      >
        {isOnline ? 'Online' : 'Offline'} · {loadingOfflineSummary &&
        !offlineSummary
          ? 'Checking local storage…'
          : formatLastSynced(offlineSummary?.lastSnapshotAt ?? null)}
      </div>
      <dl class="grid grid-cols-1 gap-x-8 gap-y-2.5 text-xs sm:grid-cols-2">
        <div class="flex items-center justify-between gap-3">
          <dt class="text-[var(--fmm-ink-muted)]">Unread articles</dt>
          <dd class="font-medium text-[var(--fmm-ink)] tabular-nums">
            {offlineSummary?.unreadArticleCount ?? 0} / {offlineSummary?.limits
              .articles ?? 150}
          </dd>
        </div>
        {#if offlineSummary?.imageCount !== null && offlineSummary?.imageCount !== undefined}
          <div class="flex items-center justify-between gap-3">
            <dt class="text-[var(--fmm-ink-muted)]">Hero images cached</dt>
            <dd class="font-medium text-[var(--fmm-ink)] tabular-nums">
              {offlineSummary.imageCount} / {offlineSummary.limits.images}
            </dd>
          </div>
        {/if}
        <div class="flex items-center justify-between gap-3">
          <dt class="text-[var(--fmm-ink-muted)]">Saved articles</dt>
          <dd class="font-medium text-[var(--fmm-ink)] tabular-nums">
            {offlineSummary?.savedArticleCount ?? 0} / {offlineSummary?.limits
              .savedArticles ?? 100}
          </dd>
        </div>
        {#if offlineSummary?.storageEstimate?.usageBytes !== null && offlineSummary?.storageEstimate?.usageBytes !== undefined}
          <div class="flex items-center justify-between gap-3">
            <dt class="text-[var(--fmm-ink-muted)]">Estimated storage</dt>
            <dd class="font-medium text-[var(--fmm-ink)] tabular-nums">
              {formatOfflineBytes(offlineSummary.storageEstimate.usageBytes)} used
            </dd>
          </div>
        {/if}
        <div class="flex items-center justify-between gap-3">
          <dt class="text-[var(--fmm-ink-muted)]">Weekly digests</dt>
          <dd class="font-medium text-[var(--fmm-ink)] tabular-nums">
            {offlineSummary?.digestCount ?? 0} / {offlineSummary?.limits
              .digests ?? 8}
          </dd>
        </div>
        <div class="flex items-center justify-between gap-3">
          <dt class="text-[var(--fmm-ink-muted)]">Pending changes</dt>
          <dd class="font-medium text-[var(--fmm-ink)] tabular-nums">
            {offlineSummary?.pendingOutboxCount ?? 0} queued
          </dd>
        </div>
      </dl>
    </div>

    <div
      class="mt-4 flex flex-wrap items-center gap-3 border-t border-[var(--fmm-rule)] pt-4"
    >
      <button
        bind:this={syncOfflineButtonEl}
        id="sync-offline-snapshot-trigger"
        type="button"
        class="btn preset-filled-primary-500 inline-flex min-h-11 items-center gap-2 text-sm"
        aria-disabled={!isOnline || syncingOffline || clearingOfflineCache}
        aria-busy={syncingOffline}
        aria-describedby="offline-storage-status"
        onclick={(event) => {
          if (
            guardAriaDisabledClick(
              event,
              !isOnline || syncingOffline || clearingOfflineCache,
            )
          ) {
            return;
          }
          void syncOfflineSnapshot(event.currentTarget);
        }}
        onkeydown={(event) =>
          guardAriaDisabledKeydown(
            event,
            !isOnline || syncingOffline || clearingOfflineCache,
          )}
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline
            points="7 10 12 15 17 10"
          /><line x1="12" y1="15" x2="12" y2="3" />
        </svg>
        {syncingOffline ? 'Syncing snapshot…' : 'Sync now for offline'}
      </button>
      <button
        bind:this={clearOfflineButtonEl}
        id="clear-offline-cache-trigger"
        type="button"
        class="btn preset-tonal inline-flex min-h-11 items-center gap-2 border border-[var(--fmm-rule)] text-sm"
        aria-disabled={clearingOfflineCache || syncingOffline}
        aria-busy={clearingOfflineCache}
        onclick={(event) => {
          if (
            guardAriaDisabledClick(
              event,
              clearingOfflineCache || syncingOffline,
            )
          ) {
            return;
          }
          void promptClearOfflineCache();
        }}
        onkeydown={(event) =>
          guardAriaDisabledKeydown(
            event,
            clearingOfflineCache || syncingOffline,
          )}
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <polyline points="3 6 5 6 21 6" /><path
            d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"
          />
        </svg>
        {clearingOfflineCache ? 'Clearing…' : 'Clear offline cache'}
      </button>
    </div>

    {#if confirmingClearOfflineCache}
      <div
        class="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] p-3 text-xs text-[var(--fmm-ink-secondary)]"
        role="group"
        aria-label="Confirm clearing offline cache"
        {@attach fromAction(escapeDismiss, () => ({
          enabled: !clearingOfflineCache,
          onEscape: () => void cancelClearOfflineCache(),
        }))}
      >
        <span>
          Clear downloaded articles, weekly digests, and cached hero images on
          this device? You will stay signed in.
          {#if (offlineSummary?.pendingOutboxCount ?? 0) > 0}
            Your {offlineSummary?.pendingOutboxCount} pending offline {offlineSummary?.pendingOutboxCount ===
            1
              ? 'change'
              : 'changes'} will stay queued until synced.
          {/if}
        </span>
        <div class="flex items-center gap-2">
          <button
            type="button"
            id="confirm-clear-offline-cache"
            class="btn preset-filled-primary-500 px-3 py-1.5 text-xs"
            aria-disabled={clearingOfflineCache}
            aria-busy={clearingOfflineCache}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, clearingOfflineCache)) return;
              void confirmClearOfflineCache(event.currentTarget);
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, clearingOfflineCache)}
          >
            {clearingOfflineCache ? 'Clearing…' : 'Confirm clear'}
          </button>
          <button
            type="button"
            class="btn preset-tonal px-3 py-1.5 text-xs"
            aria-disabled={clearingOfflineCache}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, clearingOfflineCache)) return;
              void cancelClearOfflineCache();
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, clearingOfflineCache)}
          >
            Cancel
          </button>
        </div>
      </div>
    {/if}

    <p
      id="offline-storage-status"
      class="mt-3 text-xs leading-5 {offlineStatusError
        ? 'text-[var(--fmm-error-fg)]'
        : 'text-[var(--fmm-ink-muted)]'}"
      role="status"
      aria-live="polite"
    >
      {#if offlineStatusMessage}
        {offlineStatusMessage}
      {:else if !isOnline}
        You are offline. Connect to the internet to sync a fresh snapshot.
      {:else if offlineSummary?.lastSnapshotAt}
        Snapshot up to date. Article text is ready offline, and hero images warm
        in the background.
      {:else}
        Sync now to download recent articles and hero images for offline
        reading.
      {/if}
    </p>
  </section>

  <details
    bind:open={syncPollingOpen}
    class="group glass-card p-5"
    in:fly={{ y: 12, duration: 300, delay: 100 }}
  >
    <summary
      class="flex min-h-11 cursor-pointer list-none items-center justify-between gap-4"
    >
      <span>
        <span class="block text-sm font-semibold text-[var(--fmm-ink)]">
          Sync and polling
        </span>
        <span class="mt-1 block text-xs text-[var(--fmm-ink-muted)]">
          Every {data.pollInterval} minutes · adaptive polling on
        </span>
      </span>
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        class="shrink-0 text-[var(--fmm-ink-muted)] transition-transform duration-200 group-open:rotate-180 {syncPollingOpen
          ? 'rotate-180'
          : ''}"
        aria-hidden="true"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </summary>
    <div class="mt-5 border-t border-[var(--fmm-rule)] pt-5">
      <form
        method="POST"
        action="?/updatePolling"
        {@attach fromAction(enhance, () => ({ cancel }) => {
          if (savingPolling) {
            cancel();
            return;
          }
          const focusGuard = createFocusGuard(() => pollingSubmitEl);
          savingPolling = true;
          pollingMessage = '';
          return async ({ result, update }) => {
            try {
              await update({ reset: false });
              if (result.type === 'success') {
                pollingMessage = 'Poll interval saved.';
              }
            } finally {
              savingPolling = false;
              await tick();
              focusGuard.retain();
            }
          };
        })}
        class="flex flex-col gap-4 sm:flex-row sm:items-end"
        aria-describedby={form?.action === 'updatePolling' && form?.error
          ? 'poll-interval-error'
          : undefined}
      >
        <label class="label flex-1">
          <span class="mb-1 block text-xs text-[var(--fmm-ink-muted)]">
            Global poll interval (minutes)
          </span>
          <input
            id="poll-interval"
            name="interval"
            type="number"
            min="1"
            max="1440"
            step="1"
            value={data.pollInterval}
            oninput={() => {
              pollingMessage = '';
            }}
            class="input glass-input text-sm"
            required
            aria-invalid={form?.action === 'updatePolling' &&
            form?.field === 'interval'
              ? 'true'
              : undefined}
            aria-describedby={form?.action === 'updatePolling' && form?.error
              ? 'poll-interval-help poll-interval-error'
              : 'poll-interval-help'}
          />
          <span
            id="poll-interval-help"
            class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
          >
            Enter a whole number from 1 to 1440 minutes.
          </span>
        </label>
        <SpinnerButton
          bind:buttonEl={pollingSubmitEl}
          type="submit"
          busy={savingPolling}
          label="Save"
          busyLabel="Saving…"
          baseClass="btn preset-filled-primary-500 inline-flex min-h-11 items-center justify-center gap-2 text-sm"
        >
          {#snippet icon()}
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <path
                d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"
              /><polyline points="17 21 7 21 7 13 17 13 17 21" /><polyline
                points="7 3 7 8 15 8"
              />
            </svg>
          {/snippet}
        </SpinnerButton>
        {#if form?.action === 'updatePolling' && form?.error}
          <p
            id="poll-interval-error"
            class="text-sm text-[var(--fmm-error-fg)]"
            role="alert"
          >
            {form.error}
          </p>
        {/if}
      </form>
      {#if !savingPolling && !(form?.action === 'updatePolling' && form?.error) && (pollingMessage || (form?.action === 'updatePolling' && form?.success))}
        <p
          id="poll-interval-status"
          class="mt-3 text-xs text-[var(--fmm-success-fg)]"
          role="status"
          aria-live="polite"
        >
          {pollingMessage || 'Poll interval saved.'}
        </p>
      {/if}
      <p class="mt-3 text-xs leading-5 text-[var(--fmm-ink-muted)]">
        Feeds are polled every {data.pollInterval} minutes. Feeds that have not changed
        in a while are polled less often to save bandwidth.
      </p>
    </div>
  </details>

  <details
    bind:open={dataPrivacyOpen}
    class="group glass-card p-5"
    in:fly={{ y: 12, duration: 300, delay: 140 }}
  >
    <summary
      bind:this={dataPrivacySummaryEl}
      class="flex min-h-11 cursor-pointer list-none items-center justify-between gap-4"
    >
      <span>
        <span class="block text-sm font-semibold text-[var(--fmm-ink)]">
          Data and privacy
        </span>
        <span class="mt-1 block text-xs text-[var(--fmm-ink-muted)]">
          Import, export, and server privacy details
        </span>
      </span>
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        class="shrink-0 text-[var(--fmm-ink-muted)] transition-transform duration-200 group-open:rotate-180 {dataPrivacyOpen
          ? 'rotate-180'
          : ''}"
        aria-hidden="true"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </summary>
    <div class="mt-5 space-y-5 border-t border-[var(--fmm-rule)] pt-5">
      <section aria-labelledby="password-heading">
        <h3
          id="password-heading"
          class="text-sm font-semibold text-[var(--fmm-ink)]"
        >
          App password
        </h3>
        <p class="mt-1 text-xs leading-5 text-[var(--fmm-ink-muted)]">
          Password is configured via the APP_PASSWORD environment variable.
        </p>
      </section>

      <section aria-labelledby="privacy-heading">
        <h3
          id="privacy-heading"
          class="text-sm font-semibold text-[var(--fmm-ink)]"
        >
          Privacy
        </h3>
        <p class="mt-1 text-xs leading-5 text-[var(--fmm-ink-muted)]">
          The app stores its data in SQLite on this server. RSS/Atom sources are
          contacted to fetch feeds. Articles are ranked locally. Your AI
          provider receives article text for enrichment when enabled. Webhook
          destinations receive the event payloads you select. The model catalog
          and provider logos load from models.dev. Review these services and
          destinations before configuring them.
        </p>
      </section>

      <section aria-labelledby="opml-heading">
        <h3
          id="opml-heading"
          class="text-sm font-semibold text-[var(--fmm-ink)]"
        >
          OPML import and export
        </h3>
        <p class="mt-1 text-xs text-[var(--fmm-ink-muted)]">
          Move your feed list to or from another reader, or manage your
          subscriptions.
        </p>
        <div class="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <a href="/feeds" class="action-btn min-h-11 px-3 py-2 no-underline">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <path d="M4 11a9 9 0 0 1 9 9" /><path
                d="M4 4a16 16 0 0 1 16 16"
              /><circle cx="5" cy="19" r="1" />
            </svg>
            Manage feeds
          </a>
          <button
            bind:this={importOpmlButtonEl}
            type="button"
            class="action-btn min-h-11 px-3 py-2"
            aria-disabled={importingOpml}
            aria-busy={importingOpml}
            onclick={(event) => {
              opmlImport.importFile(event);
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, importingOpml)}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline
                points="17 8 12 3 7 8"
              /><line x1="12" y1="3" x2="12" y2="15" />
            </svg>
            {importingOpml ? 'Importing…' : 'Import OPML'}
          </button>
          <button
            bind:this={importUrlListButtonEl}
            type="button"
            class="action-btn min-h-11 px-3 py-2"
            aria-expanded={urlListImportOpen}
            aria-disabled={importingOpml}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, importingOpml)) return;
              urlListImportOpen = !urlListImportOpen;
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, importingOpml)}
          >
            Import URL list
          </button>
          <form
            class="flex flex-1 items-center gap-2 sm:min-w-64"
            onsubmit={(event) => void opmlImport.importRemoteUrl(event)}
          >
            <label class="sr-only" for="settings-remote-opml-url">
              Remote OPML URL
            </label>
            <input
              bind:this={remoteOpmlInputEl}
              id="settings-remote-opml-url"
              type="url"
              class="input glass-input min-h-11 min-w-0 flex-1 text-xs"
              bind:value={remoteOpmlUrl}
              placeholder="https://…/feeds.opml"
              readonly={importingOpml}
              aria-disabled={importingOpml ? 'true' : undefined}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, importingOpml, {
                  keys: ['Enter'],
                })}
            />
            <button
              bind:this={remoteOpmlSubmitEl}
              type="submit"
              class="action-btn min-h-11 shrink-0 px-3 py-2 text-xs"
              aria-disabled={importingOpml || !remoteOpmlUrl.trim()}
              aria-busy={importingOpml}
              onclick={(event) =>
                guardAriaDisabledClick(
                  event,
                  importingOpml || !remoteOpmlUrl.trim(),
                )}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(
                  event,
                  importingOpml || !remoteOpmlUrl.trim(),
                )}
            >
              Import URL
            </button>
          </form>
          <a
            href="/api/opml/export"
            class="btn preset-filled-primary-500 inline-flex min-h-11 items-center justify-center gap-2 text-xs no-underline"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline
                points="7 10 12 15 17 10"
              /><line x1="12" y1="15" x2="12" y2="3" />
            </svg>
            Export OPML
          </a>
        </div>
        {#if urlListImportOpen}
          <BatchUrlImportPanel
            idPrefix="settings"
            busy={importingOpml}
            class="mt-3 border border-[var(--fmm-rule)] bg-[var(--fmm-surface-inset)]"
            onPreview={async (text, opts) => {
              await opmlImport.importUrlList(text, {
                label: opts?.label,
                trigger: () => opts?.trigger ?? importUrlListButtonEl,
              });
            }}
            onClose={() => {
              urlListImportOpen = false;
            }}
          />
        {/if}
        <OpmlImportSummary
          result={opmlImportResult}
          errorMessage={opmlImportError}
          bind:errorsOpen={opmlErrorsOpen}
          bind:detailsEl={opmlErrorsDetailsEl}
          onDismiss={(trigger) => void opmlImport.dismissSummary(trigger)}
        />
      </section>
    </div>
  </details>

  <OpmlImportPreviewModal
    open={opmlPreview !== null}
    preview={opmlPreview?.preview ?? null}
    busy={opmlPreviewBusy}
    sourceLabel={opmlPreview?.sourceLabel ?? ''}
    title={opmlPreview?.title}
    allExistingMessage={opmlPreview?.allExistingMessage}
    invalidHeading={opmlPreview?.invalidHeading}
    duplicateBadgeLabel={opmlPreview?.duplicateBadgeLabel}
    emptyMessage={opmlPreview?.emptyMessage}
    onConfirm={async (selectedFeedUrls) => {
      await opmlPreview?.confirm(selectedFeedUrls);
    }}
    onCancel={() => {
      opmlPreview?.cancel();
    }}
  />
</div>
