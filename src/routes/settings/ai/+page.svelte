<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { fly, fade } from 'svelte/transition';
  import type { AiProvider, AiModel } from '#lib/server/ai/types.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    buildSaveAiConfigPayload,
    CUSTOM_AI_PROVIDER,
    CUSTOM_AI_PROVIDER_ID,
    isCustomAiProviderId,
    isLoopbackBaseUrl,
    resolveProviderSelectionTransition,
    type SavedProviderSummary,
  } from '#lib/client/ai-settings-state.ts';
  import LoadingState from '#lib/components/LoadingState.svelte';
  import {
    DEFAULT_PREFERRED_READING_LANGUAGE,
    PREFERRED_READING_LANGUAGE_OPTIONS,
    normalizeBcp47Tag,
  } from '#lib/utils/language.ts';
  import { syncSelectElementValue } from '#lib/utils/reader-tts.ts';
  import { safeFeedSiteUrl } from '#lib/utils/article-links.ts';
  import {
    createFocusGuard,
    escapeDismiss,
    findElementById,
    focusFirstAvailable,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';

  let providers = $state<AiProvider[]>([]);
  let searchQuery = $state('');
  let selectedProviderId = $state('');
  let selectedModelId = $state('');
  let customModelId = $state('');
  let activeModelIndex = $state(-1);
  let modelSuggestionsDismissed = $state(false);
  let envConfig = $state<Record<string, string>>({});
  let customBaseUrl = $state('');
  let savedCustomBaseUrl = $state('');
  let customBaseUrlEdited = $state(false);
  let hasSavedConfig = $state(false);
  let savedProviderId = $state('');
  let savedProviderHasCredential = $state(false);
  let savedProviders = $state<SavedProviderSummary[]>([]);
  let hasSavedCredential = $state(false);
  let logoLoadFailed = $state(false);
  let loading = $state(true);
  let retryingRegistry = $state(false);
  let message = $state('');
  let messageIsError = $state(false);
  let registryError = $state('');
  let configLoadError = $state('');
  let saving = $state(false);
  let testingConnection = $state(false);
  let testResult = $state<{
    ok: boolean;
    status: number | null;
    durationMs: number;
    model: string | null;
    error: string | null;
  } | null>(null);
  let aiEnabled = $state(true);
  let aiConfigured = $state(false);
  let savedConfigModelUnavailable = $state(false);
  let savedConfigMissingCredentials = $state(false);
  let hasUnreadableCredentials = $state(false);
  let unreadableProviderIds = $state<string[]>([]);
  let savingAiEnabled = $state(false);
  let preferredReadingLanguage = $state(DEFAULT_PREFERRED_READING_LANGUAGE);
  let savedPreferredReadingLanguage = $state(
    DEFAULT_PREFERRED_READING_LANGUAGE,
  );
  let customLanguageMode = $state(false);
  let customLanguageInput = $state('');
  let savingPreferredLanguage = $state(false);
  let languageFeedback = $state<{ message: string; isError: boolean } | null>(
    null,
  );
  let aiStatusMessage = $state('');
  let toggleFeedback = $state<{ message: string; isError: boolean } | null>(
    null,
  );
  let retryFeedback = $state<{ message: string; isError: boolean } | null>(
    null,
  );
  let analysisCounts = $state({
    pending: 0,
    ready: 0,
    failed: 0,
    skipped: 0,
  });
  let aiJobCounts = $state({ queued: 0, processing: 0, failed: 0 });
  let aiCooldownUntil = $state<number | null>(null);
  let retryingFailures = $state(false);
  const retryAnalysesDisabled = $derived(
    retryingFailures ||
      !aiConfigured ||
      analysisCounts.failed + analysisCounts.skipped + aiJobCounts.failed === 0,
  );
  let confirmingClearConfig = $state(false);
  let clearTriggerEl = $state<HTMLButtonElement | null>(null);
  let clearConfirmButtonEl = $state<HTMLButtonElement | null>(null);
  let confirmingReplaceUnreadable = $state(false);
  let replaceConfirmOrigin = $state<'alert' | 'form'>('form');
  let replaceTriggerEl = $state<HTMLButtonElement | null>(null);
  let replaceConfirmButtonEl = $state<HTMLButtonElement | null>(null);
  const hasPersistedConfig = $derived(
    hasSavedConfig || hasUnreadableCredentials || savedProviders.length > 0,
  );
  const unreadableProvidersLabel = $derived(
    unreadableProviderIds.length > 0
      ? unreadableProviderIds.join(', ')
      : savedProviderId || 'the saved provider',
  );
  let recentFailures = $state<
    Array<{
      article_id: string;
      title: string;
      feed_title: string;
      analysis_status: 'failed' | 'skipped';
      analysis_error: string;
      processed_at: number | null;
    }>
  >([]);

  type SearchableModel = AiModel & {
    provider: AiProvider;
    providerId: string;
    idLower: string;
    nameLower: string;
    providerNameLower: string;
  };

  const MAX_VISIBLE_MODEL_OPTIONS = 50;
  const STORED_CREDENTIAL_MESSAGE =
    'Credentials are stored securely. Leave blank to keep them unchanged.';

  // Precompute lowercase searchable text and alphabetical sort once when providers load
  const allModels = $derived(
    providers
      .flatMap((p) =>
        p.models.map((m): SearchableModel => ({
          ...m,
          provider: p,
          providerId: p.id,
          idLower: m.id.toLowerCase(),
          nameLower: m.name.toLowerCase(),
          providerNameLower: p.name.toLowerCase(),
        })),
      )
      .sort((a, b) => a.name.localeCompare(b.name)),
  );

  const modelSearchMatches = $derived.by(() => {
    const query = searchQuery.trim().toLowerCase();
    if (query.length < 2) {
      return { items: [] as SearchableModel[], total: 0 };
    }
    const buckets: SearchableModel[][] = [[], [], [], [], [], [], [], []];
    let total = 0;
    for (const model of allModels) {
      const { idLower, nameLower, providerNameLower } = model;
      let rank = -1;
      if (idLower === query) rank = 0;
      else if (nameLower === query) rank = 1;
      else if (idLower.startsWith(query)) rank = 2;
      else if (nameLower.startsWith(query)) rank = 3;
      else if (providerNameLower.startsWith(query)) rank = 4;
      else if (idLower.includes(query)) rank = 5;
      else if (nameLower.includes(query)) rank = 6;
      else if (providerNameLower.includes(query)) rank = 7;
      if (rank >= 0) {
        buckets[rank].push(model);
        total += 1;
      }
    }
    const items: SearchableModel[] = [];
    for (const bucket of buckets) {
      for (const model of bucket) {
        items.push(model);
        if (items.length >= MAX_VISIBLE_MODEL_OPTIONS) {
          return { items, total };
        }
      }
    }
    return { items, total };
  });

  const filteredModels = $derived(modelSearchMatches.items);
  const totalMatchingModels = $derived(modelSearchMatches.total);
  const showModelOptions = $derived(
    !modelSuggestionsDismissed && filteredModels.length > 0,
  );
  const isLoopbackEndpoint = $derived(isLoopbackBaseUrl(customBaseUrl));

  function applyConfigData(data: Record<string, any>) {
    aiEnabled = data.aiEnabled !== false;
    const loadedPreferredLang =
      normalizeBcp47Tag(
        typeof data.preferredReadingLanguage === 'string'
          ? data.preferredReadingLanguage
          : null,
      ) ?? DEFAULT_PREFERRED_READING_LANGUAGE;
    savedPreferredReadingLanguage = loadedPreferredLang;
    preferredReadingLanguage = loadedPreferredLang;
    const isPresetLanguage = PREFERRED_READING_LANGUAGE_OPTIONS.some(
      (opt) => opt.code.toLowerCase() === loadedPreferredLang.toLowerCase(),
    );
    customLanguageMode = !isPresetLanguage;
    customLanguageInput = isPresetLanguage ? '' : loadedPreferredLang;
    aiConfigured = Boolean(data.aiConfigured);
    analysisCounts = data.analysisCounts || analysisCounts;
    aiJobCounts = data.aiJobCounts || aiJobCounts;
    aiCooldownUntil =
      typeof data.aiCooldownUntil === 'number' &&
      Number.isFinite(data.aiCooldownUntil) &&
      data.aiCooldownUntil > Date.now()
        ? data.aiCooldownUntil
        : null;
    recentFailures = Array.isArray(data.recentFailures)
      ? data.recentFailures
      : [];

    hasUnreadableCredentials = Boolean(data.hasUnreadableCredentials);
    unreadableProviderIds = Array.isArray(data.unreadableProviderIds)
      ? data.unreadableProviderIds
          .map((id: unknown) => String(id ?? '').trim())
          .filter((id: string) => id.length > 0)
      : [];
    if (!hasUnreadableCredentials) {
      confirmingReplaceUnreadable = false;
    }

    const configs = Array.isArray(data.configs) ? data.configs : [];
    const rawSavedProviders = Array.isArray(data.savedProviders)
      ? data.savedProviders
      : configs;
    savedProviders = rawSavedProviders.map(
      (item: {
        provider_id?: string;
        model_id?: string;
        custom_base_url?: string | null;
        has_api_key?: boolean;
        credentials_unreadable?: boolean;
      }) => ({
        provider_id: String(item.provider_id ?? ''),
        model_id: item.model_id ? String(item.model_id) : undefined,
        custom_base_url: item.custom_base_url ?? null,
        has_api_key: Boolean(item.has_api_key),
        credentials_unreadable: Boolean(item.credentials_unreadable),
      }),
    );
    const cfg =
      configs.find((item: { enabled?: number }) => item.enabled) ?? configs[0];
    hasSavedConfig = Boolean(cfg);
    savedConfigModelUnavailable = Boolean(cfg && cfg.model_available === false);
    savedConfigMissingCredentials = Boolean(
      cfg && !cfg.has_api_key && !isLoopbackBaseUrl(cfg.custom_base_url),
    );
    savedProviderId = cfg?.provider_id ?? '';
    savedProviderHasCredential = Boolean(cfg?.has_api_key);
    hasSavedCredential = savedProviderHasCredential;
    selectedProviderId = cfg?.provider_id ?? '';
    savedCustomBaseUrl = cfg?.custom_base_url ?? '';
    customBaseUrl = savedCustomBaseUrl;
    customBaseUrlEdited = false;
    logoLoadFailed = false;
    const savedModelId = cfg?.model_id ?? '';
    const currentProvider = providers.find(
      (provider) => provider.id === selectedProviderId,
    );
    const isCatalogModel = Boolean(
      savedModelId &&
      currentProvider?.models.some((model) => model.id === savedModelId),
    );
    selectedModelId = isCatalogModel ? savedModelId : '';
    customModelId = !isCatalogModel ? savedModelId : '';
    envConfig = {};
    testResult = null;
  }

  async function refreshAiSettings() {
    const response = await fetch('/api/ai/config');
    if (!response.ok) throw new Error('Could not refresh AI settings.');
    applyConfigData(await response.json());
  }

  const isCustomProvider = $derived(isCustomAiProviderId(selectedProviderId));
  const catalogProvider = $derived(
    !isCustomProvider
      ? providers.find((p) => p.id === selectedProviderId)
      : undefined,
  );
  const selectedProvider = $derived<AiProvider | undefined>(
    isCustomProvider
      ? (providers.find((p) => p.id === CUSTOM_AI_PROVIDER_ID) ??
          CUSTOM_AI_PROVIDER)
      : (catalogProvider ??
          (hasSavedConfig && selectedProviderId
            ? {
                id: selectedProviderId,
                name: selectedProviderId,
                baseUrl: customBaseUrl.trim() || '',
                requiredEnvVars: [],
                models: [],
              }
            : undefined)),
  );
  const selectedModel = $derived(
    catalogProvider?.models.find((m) => m.id === selectedModelId),
  );
  const effectiveModelId = $derived(
    customModelId.trim() ? customModelId.trim() : selectedModelId,
  );
  const hasUsableSelection = $derived(
    Boolean(
      selectedProvider &&
      (selectedModel ||
        (catalogProvider && customModelId.trim()) ||
        (customBaseUrl.trim() && effectiveModelId.trim()) ||
        (registryError && effectiveModelId.trim())),
    ),
  );

  async function loadProviders(
    options: { manual?: boolean; trigger?: HTMLElement | null } = {},
  ) {
    const isManualRetry = Boolean(options.manual);
    if (retryingRegistry || (isManualRetry && loading)) return;
    const hadRegistryError = Boolean(registryError);
    const focusGuard = isManualRetry ? createFocusGuard(options.trigger) : null;
    if (isManualRetry) {
      retryingRegistry = true;
      aiStatusMessage = hadRegistryError
        ? 'Retrying model registry…'
        : 'Retrying AI settings…';
    } else {
      loading = true;
      registryError = '';
      configLoadError = '';
    }
    message = '';
    messageIsError = false;
    try {
      const [providerResult, configResult] = await Promise.allSettled([
        fetch('/api/ai/providers'),
        fetch('/api/ai/config'),
      ]);

      let nextRegistryError = '';
      if (providerResult.status === 'fulfilled') {
        try {
          const data = await providerResult.value.json();
          const loadedProviders = Array.isArray(data.providers)
            ? (data.providers as AiProvider[])
            : [];
          providers = loadedProviders.some(
            (p) => p.id === CUSTOM_AI_PROVIDER_ID,
          )
            ? loadedProviders
            : [...loadedProviders, CUSTOM_AI_PROVIDER];
          const catalogCount = loadedProviders.filter(
            (p) => p.id !== CUSTOM_AI_PROVIDER_ID,
          ).length;
          if (!providerResult.value.ok || data.degraded || data.error) {
            nextRegistryError = 'Could not load the model registry. Try again.';
          } else if (catalogCount === 0) {
            nextRegistryError = 'The model registry returned no providers.';
          }
        } catch {
          providers = [CUSTOM_AI_PROVIDER];
          nextRegistryError = 'Could not load the model registry. Try again.';
        }
      } else {
        providers = [CUSTOM_AI_PROVIDER];
        nextRegistryError = 'Could not load the model registry. Try again.';
      }
      registryError = nextRegistryError;

      let nextConfigLoadError = '';
      if (configResult.status === 'fulfilled' && configResult.value.ok) {
        try {
          applyConfigData(await configResult.value.json());
          searchQuery =
            hasSavedConfig && !isCustomAiProviderId(selectedProviderId)
              ? customModelId.trim() || selectedModel?.name || effectiveModelId
              : '';
          activeModelIndex = -1;
          modelSuggestionsDismissed = Boolean(searchQuery);
        } catch {
          nextConfigLoadError = 'Could not load AI settings.';
        }
      } else {
        nextConfigLoadError = 'Could not load AI settings.';
      }
      configLoadError = nextConfigLoadError;

      if (hasSavedCredential && !messageIsError && !nextConfigLoadError) {
        message = STORED_CREDENTIAL_MESSAGE;
      }
      if (isManualRetry) {
        if (nextRegistryError && nextConfigLoadError) {
          aiStatusMessage = `${nextRegistryError} ${nextConfigLoadError}`;
        } else if (nextRegistryError) {
          aiStatusMessage = nextRegistryError;
        } else if (nextConfigLoadError) {
          aiStatusMessage = nextConfigLoadError;
        } else {
          aiStatusMessage = hadRegistryError
            ? 'Model registry loaded.'
            : 'AI settings loaded.';
        }
      }
    } catch {
      configLoadError = 'Failed to load AI settings.';
      if (isManualRetry) {
        aiStatusMessage = 'Failed to load AI settings.';
      }
    } finally {
      if (isManualRetry) {
        retryingRegistry = false;
        await tick();
        focusGuard?.retain(() => findElementById('ai-model-search'));
      } else {
        loading = false;
      }
    }
  }

  function handleModelSearchKeydown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown' && filteredModels.length > 0) {
      event.preventDefault();
      modelSuggestionsDismissed = false;
      setActiveModelIndex((activeModelIndex + 1) % filteredModels.length);
    } else if (event.key === 'ArrowUp' && filteredModels.length > 0) {
      event.preventDefault();
      modelSuggestionsDismissed = false;
      setActiveModelIndex(
        activeModelIndex <= 0
          ? filteredModels.length - 1
          : activeModelIndex - 1,
      );
    } else if (
      event.key === 'Enter' &&
      showModelOptions &&
      activeModelIndex >= 0
    ) {
      event.preventDefault();
      selectModel(filteredModels[activeModelIndex]);
    } else if (event.key === 'Escape' && showModelOptions) {
      event.preventDefault();
      modelSuggestionsDismissed = true;
      activeModelIndex = -1;
    }
  }

  function setActiveModelIndex(index: number) {
    activeModelIndex = index;
    void tick().then(() =>
      document
        .getElementById(`ai-model-option-${index}`)
        ?.scrollIntoView({ block: 'nearest' }),
    );
  }

  async function setAiEnabled(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    if (savingAiEnabled) {
      input.checked = aiEnabled;
      return;
    }
    const nextEnabled = input.checked;
    const previousEnabled = aiEnabled;
    savingAiEnabled = true;
    toggleFeedback = null;
    try {
      const response = await fetchWithCsrf('/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      if (!response.ok) throw new Error('Failed to update AI processing.');
      aiEnabled = nextEnabled;
      toggleFeedback = {
        message: nextEnabled
          ? 'Background AI processing is enabled.'
          : 'Background AI processing is paused.',
        isError: false,
      };
    } catch {
      aiEnabled = previousEnabled;
      input.checked = previousEnabled;
      toggleFeedback = {
        message: 'Could not update AI processing.',
        isError: true,
      };
    } finally {
      savingAiEnabled = false;
    }
  }

  function handlePreferredLanguageSelect(event: Event) {
    const select = event.currentTarget as HTMLSelectElement;
    languageFeedback = null;
    if (select.value === '__custom__') {
      customLanguageMode = true;
      customLanguageInput =
        customLanguageInput || savedPreferredReadingLanguage;
    } else {
      customLanguageMode = false;
      preferredReadingLanguage = select.value;
    }
  }

  async function savePreferredReadingLanguage(event?: Event) {
    event?.preventDefault();
    if (savingPreferredLanguage) return;
    const candidate = customLanguageMode
      ? customLanguageInput.trim()
      : preferredReadingLanguage.trim();
    const normalized = normalizeBcp47Tag(candidate);
    if (!normalized) {
      languageFeedback = {
        message:
          'Enter a valid BCP-47 language tag (for example "en", "es", "ja", or "zh-Hans").',
        isError: true,
      };
      return;
    }
    savingPreferredLanguage = true;
    languageFeedback = null;
    try {
      const response = await fetchWithCsrf('/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferredReadingLanguage: normalized }),
      });
      const result = (await response.json().catch(() => ({}))) as {
        preferredReadingLanguage?: string;
        error?: string;
      };
      if (!response.ok) {
        languageFeedback = {
          message: result.error || 'Could not save preferred reading language.',
          isError: true,
        };
        return;
      }
      const persisted = result.preferredReadingLanguage || normalized;
      savedPreferredReadingLanguage = persisted;
      preferredReadingLanguage = persisted;
      const isPreset = PREFERRED_READING_LANGUAGE_OPTIONS.some(
        (opt) => opt.code.toLowerCase() === persisted.toLowerCase(),
      );
      customLanguageMode = !isPreset;
      customLanguageInput = isPreset ? '' : persisted;
      languageFeedback = {
        message: `Preferred reading language saved (${persisted}).`,
        isError: false,
      };
    } catch {
      languageFeedback = {
        message: 'Could not save preferred reading language.',
        isError: true,
      };
    } finally {
      savingPreferredLanguage = false;
    }
  }

  async function retryFailedAnalyses() {
    if (retryingFailures) return;
    retryingFailures = true;
    retryFeedback = null;
    try {
      const response = await fetchWithCsrf('/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ retryFailed: true }),
      });
      const result = (await response.json().catch(() => ({}))) as {
        error?: unknown;
        queued?: number;
      };
      if (!response.ok) {
        const errorText =
          typeof result.error === 'string' && result.error.trim()
            ? result.error.trim()
            : 'Retry failed.';
        throw new Error(errorText);
      }
      await refreshAiSettings();
      retryFeedback = {
        message: result.queued
          ? `Queued ${result.queued} failed or skipped article analyses for retry.`
          : 'No failed or skipped analyses are available to retry.',
        isError: false,
      };
    } catch (error) {
      retryFeedback = {
        message:
          error instanceof Error
            ? error.message
            : 'Could not retry failed analyses.',
        isError: true,
      };
    } finally {
      retryingFailures = false;
    }
  }

  function isModelOptionSelected(
    model: SearchableModel,
    index: number,
  ): boolean {
    if (activeModelIndex >= 0) {
      return activeModelIndex === index;
    }
    return (
      !customModelId.trim() &&
      Boolean(selectedProviderId && selectedModelId) &&
      model.providerId === selectedProviderId &&
      model.id === selectedModelId
    );
  }

  function selectModel(model: AiModel & { provider: AiProvider }) {
    const isCrossProvider = selectedProviderId !== model.provider.id;
    const transition = resolveProviderSelectionTransition({
      currentProviderId: selectedProviderId,
      nextProvider: model.provider,
      currentEnvConfig: envConfig,
      currentCustomBaseUrl: customBaseUrl,
      currentCustomBaseUrlEdited: customBaseUrlEdited,
      currentHasSavedCredential: hasSavedCredential,
      savedProviderId,
      savedCustomBaseUrl,
      savedHasCredential: savedProviderHasCredential,
      savedProviders,
    });
    selectedProviderId = transition.selectedProviderId;
    envConfig = transition.envConfig;
    customBaseUrl = transition.customBaseUrl;
    customBaseUrlEdited = transition.customBaseUrlEdited;
    hasSavedCredential = transition.hasSavedCredential;
    if (isCrossProvider) {
      message = hasSavedCredential ? STORED_CREDENTIAL_MESSAGE : '';
      messageIsError = false;
    }
    selectedModelId = model.id;
    customModelId = '';
    testResult = null;
    logoLoadFailed = false;
    searchQuery = model.name;
    activeModelIndex = -1;
    modelSuggestionsDismissed = true;
    aiStatusMessage = `Selected ${model.name} (${model.provider.name}).`;
  }

  function selectCustomProvider() {
    const customProvider =
      providers.find((p) => p.id === CUSTOM_AI_PROVIDER_ID) ??
      CUSTOM_AI_PROVIDER;
    const isCrossProvider = selectedProviderId !== CUSTOM_AI_PROVIDER_ID;
    const transition = resolveProviderSelectionTransition({
      currentProviderId: selectedProviderId,
      nextProvider: customProvider,
      currentEnvConfig: envConfig,
      currentCustomBaseUrl: customBaseUrl,
      currentCustomBaseUrlEdited: customBaseUrlEdited,
      currentHasSavedCredential: hasSavedCredential,
      savedProviderId,
      savedCustomBaseUrl,
      savedHasCredential: savedProviderHasCredential,
      savedProviders,
    });
    selectedProviderId = transition.selectedProviderId;
    envConfig = transition.envConfig;
    customBaseUrl = transition.customBaseUrl;
    customBaseUrlEdited = transition.customBaseUrlEdited;
    hasSavedCredential = transition.hasSavedCredential;
    if (isCrossProvider) {
      const matchedSavedCustom = savedProviders.find(
        (item) => item.provider_id === CUSTOM_AI_PROVIDER_ID,
      );
      selectedModelId = '';
      customModelId = matchedSavedCustom?.model_id ?? '';
      searchQuery = '';
      message = hasSavedCredential ? STORED_CREDENTIAL_MESSAGE : '';
      messageIsError = false;
      testResult = null;
    }
    logoLoadFailed = false;
    activeModelIndex = -1;
    modelSuggestionsDismissed = true;
    aiStatusMessage = `Selected ${customProvider.name}.`;
    void tick().then(() => {
      document.getElementById('ai-custom-base-url')?.focus();
    });
  }

  async function testConnection() {
    if (testingConnection) return;
    testingConnection = true;
    testResult = null;
    const payload = buildSaveAiConfigPayload({
      selectedProviderId,
      effectiveModelId,
      envConfig,
      customBaseUrl,
      customBaseUrlEdited,
      savedProviderId,
      savedProviders,
    });
    try {
      const res = await fetchWithCsrf('/api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        status?: number | null;
        durationMs?: number;
        model?: string | null;
        error?: string | null;
      };
      const durationMs =
        typeof data.durationMs === 'number' && Number.isFinite(data.durationMs)
          ? Math.max(0, Math.round(data.durationMs))
          : 0;
      if (res.ok && data.ok) {
        const resolvedModel =
          typeof data.model === 'string' && data.model.trim()
            ? data.model.trim()
            : effectiveModelId;
        testResult = {
          ok: true,
          status: typeof data.status === 'number' ? data.status : 200,
          durationMs,
          model: resolvedModel,
          error: null,
        };
        aiStatusMessage = `Connection verified in ${durationMs} ms (${resolvedModel}).`;
      } else {
        const errorText =
          typeof data.error === 'string' && data.error.trim()
            ? data.error.trim()
            : 'Connection test failed.';
        testResult = {
          ok: false,
          status: typeof data.status === 'number' ? data.status : null,
          durationMs,
          model: null,
          error: errorText,
        };
        aiStatusMessage = `Connection test failed: ${errorText}`;
      }
    } catch {
      testResult = {
        ok: false,
        status: null,
        durationMs: 0,
        model: null,
        error: 'Could not reach the server to test this connection. Try again.',
      };
      aiStatusMessage =
        'Could not reach the server to test this connection. Try again.';
    } finally {
      testingConnection = false;
    }
  }

  function requestReplaceUnreadableSave(
    origin: 'alert' | 'form',
    event?: MouseEvent,
  ) {
    if (saving || testingConnection) return;
    confirmingClearConfig = false;
    replaceConfirmOrigin = origin;
    replaceTriggerEl =
      (event?.currentTarget as HTMLButtonElement | null) ?? null;
    confirmingReplaceUnreadable = true;
    void tick().then(() => replaceConfirmButtonEl?.focus());
  }

  function cancelReplaceUnreadableSave() {
    if (saving) return;
    confirmingReplaceUnreadable = false;
    void tick().then(() =>
      focusFirstAvailable([
        () => replaceTriggerEl,
        () => findElementById('ai-model-search'),
      ]),
    );
  }

  async function saveConfig(
    options: { replaceUnreadableCredentials?: boolean } = {},
  ) {
    if (saving) return;
    message = '';
    messageIsError = false;
    saving = true;
    const payload = buildSaveAiConfigPayload({
      selectedProviderId,
      effectiveModelId,
      envConfig,
      customBaseUrl,
      customBaseUrlEdited,
      savedProviderId,
      savedProviders,
      replaceUnreadableCredentials: options.replaceUnreadableCredentials,
    });
    try {
      const res = await fetchWithCsrf('/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        await refreshAiSettings();
        searchQuery = !isCustomAiProviderId(selectedProviderId)
          ? customModelId.trim() || selectedModel?.name || effectiveModelId
          : '';
        activeModelIndex = -1;
        modelSuggestionsDismissed = Boolean(searchQuery);
        message = aiEnabled
          ? 'Configuration saved. Background AI processing is active.'
          : 'Configuration saved. Background AI processing remains paused until you enable it above.';
        messageIsError = false;
      } else {
        const err = await res.json();
        message = `Error: ${err.error || 'Failed to save settings.'}`;
        messageIsError = true;
      }
    } catch {
      message = 'Could not save or refresh AI settings. Try again.';
      messageIsError = true;
    } finally {
      saving = false;
      confirmingReplaceUnreadable = false;
    }
  }

  function requestClearSelectedModel(event?: MouseEvent) {
    if (saving) return;
    confirmingReplaceUnreadable = false;
    const trigger = (event?.currentTarget as HTMLButtonElement | null) ?? null;
    if (!hasPersistedConfig) {
      void clearSelectedModel(trigger);
      return;
    }
    clearTriggerEl = trigger;
    confirmingClearConfig = true;
    void tick().then(() => clearConfirmButtonEl?.focus());
  }

  function cancelClearSelectedModel() {
    if (saving) return;
    confirmingClearConfig = false;
    void tick().then(() =>
      focusFirstAvailable([
        () => clearTriggerEl,
        () => findElementById('ai-model-search'),
      ]),
    );
  }

  async function clearSelectedModel(triggerEl?: HTMLElement | null) {
    if (saving) return;
    const focusGuard = createFocusGuard(
      triggerEl ?? clearConfirmButtonEl ?? clearTriggerEl,
    );
    if (!hasPersistedConfig) {
      confirmingClearConfig = false;
      selectedProviderId = '';
      selectedModelId = '';
      customModelId = '';
      customBaseUrl = '';
      savedCustomBaseUrl = '';
      customBaseUrlEdited = false;
      logoLoadFailed = false;
      envConfig = {};
      testResult = null;
      savedProviderId = '';
      savedProviderHasCredential = false;
      savedProviders = [];
      hasSavedCredential = false;
      searchQuery = '';
      activeModelIndex = -1;
      modelSuggestionsDismissed = false;
      message = '';
      messageIsError = false;
      await tick();
      focusGuard.restore(() => findElementById('ai-model-search'));
      return;
    }

    saving = true;
    message = '';
    messageIsError = false;
    try {
      const response = await fetchWithCsrf('/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clear: true }),
      });
      if (!response.ok) throw new Error('Could not clear the saved model.');
      await refreshAiSettings();
      searchQuery = '';
      activeModelIndex = -1;
      modelSuggestionsDismissed = false;
      testResult = null;
      message = 'Saved model configuration cleared.';
    } catch {
      message = 'Could not clear the saved model configuration.';
      messageIsError = true;
    } finally {
      saving = false;
      confirmingClearConfig = false;
      await tick();
      focusGuard.restore(() => findElementById('ai-model-search'));
    }
  }

  onMount(() => {
    void loadProviders();
  });
</script>

<svelte:head>
  <title>AI Settings · Feed Me Maybe</title>
</svelte:head>

<h2 class="section-title text-lg font-bold">AI & Model Registry</h2>
<p class="section-subtitle mb-6">
  Powered by <a
    href="https://models.dev"
    target="_blank"
    rel="noopener noreferrer"
    class="text-primary-500 underline underline-offset-2"
  >
    models.dev
  </a>. Search for any model to get started.
</p>

{#if registryError || configLoadError}
  <div
    class="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-none border border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] px-4 py-3 text-sm text-[var(--fmm-error-fg)]"
    role="alert"
  >
    <span>
      {#if registryError && configLoadError}
        {registryError}
        {configLoadError} Custom and local OpenAI-compatible endpoints remain available.
      {:else if registryError}
        {registryError} Custom and local OpenAI-compatible endpoints remain available.
      {:else}
        {configLoadError}
      {/if}
    </span>
    <div class="flex flex-wrap items-center gap-2">
      {#if registryError && !isCustomProvider}
        <button
          type="button"
          class="btn preset-tonal btn-sm"
          onclick={selectCustomProvider}
          disabled={loading}
        >
          Use custom endpoint
        </button>
      {/if}
      <button
        type="button"
        class="btn preset-tonal-error btn-sm"
        aria-disabled={loading || retryingRegistry}
        aria-busy={retryingRegistry}
        onclick={(event) => {
          if (guardAriaDisabledClick(event, loading || retryingRegistry))
            return;
          void loadProviders({ manual: true, trigger: event.currentTarget });
        }}
        onkeydown={(event) =>
          guardAriaDisabledKeydown(event, loading || retryingRegistry)}
      >
        Retry
      </button>
    </div>
  </div>
{/if}

{#if loading}
  <LoadingState
    label="Loading AI settings"
    announce={true}
    class="glass-card mt-4 h-64 animate-pulse p-5"
  />
{:else}
  <div class="space-y-6">
    <section
      class="glass-card space-y-5 p-5 md:p-6"
      aria-labelledby="ai-processing-heading"
    >
      <div class="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h3
            id="ai-processing-heading"
            class="text-base font-bold text-[var(--fmm-ink)]"
          >
            Background AI processing
          </h3>
          <p
            id="ai-processing-description"
            class="mt-1 max-w-2xl text-sm opacity-70"
          >
            Pause new summaries and metadata without losing existing data. If
            selected, Jev or SubQ can still receive articles and reading
            preferences. Choose Local under
            <a class="underline" href="/settings#ranking-provider-heading">
              Article ranking provider
            </a>
            to stop external ranking requests.
          </p>
        </div>
        <label class="flex cursor-pointer items-center gap-3 text-sm">
          <input
            type="checkbox"
            class="h-4 w-4 accent-primary-500"
            checked={aiEnabled}
            aria-disabled={savingAiEnabled}
            aria-busy={savingAiEnabled}
            onclick={(event) => {
              guardAriaDisabledClick(event, savingAiEnabled);
            }}
            onkeydown={(event) => {
              guardAriaDisabledKeydown(event, savingAiEnabled);
            }}
            onchange={setAiEnabled}
            aria-label="Enable background AI processing"
            aria-describedby="ai-processing-description"
          />
          <span>{aiEnabled ? 'Enabled' : 'Paused'}</span>
        </label>
      </div>

      <div class="border-t border-[var(--fmm-rule)] pt-5">
        <form
          class="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between"
          onsubmit={savePreferredReadingLanguage}
        >
          <div class="min-w-0 flex-1 space-y-1.5">
            <label
              for="preferred-reading-language"
              class="block text-sm font-semibold text-[var(--fmm-ink)]"
            >
              Preferred reading language
            </label>
            <p class="max-w-2xl text-xs opacity-70">
              Target language for inline article translation in the reader view
              (shortcut <kbd class="font-mono">Q</kbd>).
            </p>
            <div class="mt-2 flex flex-wrap items-center gap-2">
              <select
                id="preferred-reading-language"
                data-preferred-reading-language
                class="select w-full max-w-xs text-sm"
                use:syncSelectElementValue={{
                  value: customLanguageMode
                    ? '__custom__'
                    : preferredReadingLanguage,
                }}
                onchange={handlePreferredLanguageSelect}
              >
                {#each PREFERRED_READING_LANGUAGE_OPTIONS as option (option.code)}
                  <option
                    value={option.code}
                    selected={!customLanguageMode &&
                      preferredReadingLanguage.toLowerCase() ===
                        option.code.toLowerCase()}
                  >
                    {option.label}
                  </option>
                {/each}
                <option value="__custom__" selected={customLanguageMode}>
                  Custom BCP-47 tag…
                </option>
              </select>
              {#if customLanguageMode}
                <input
                  type="text"
                  id="preferred-reading-language-custom"
                  data-preferred-reading-language-custom
                  class="input w-40 text-sm"
                  placeholder="e.g. pt-BR"
                  aria-label="Custom BCP-47 language tag"
                  bind:value={customLanguageInput}
                />
              {/if}
              <button
                type="submit"
                data-save-preferred-language
                class="btn preset-tonal-primary btn-sm"
                aria-disabled={savingPreferredLanguage}
                aria-busy={savingPreferredLanguage}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, savingPreferredLanguage)) {
                    return;
                  }
                }}
                onkeydown={(event) =>
                  guardAriaDisabledKeydown(event, savingPreferredLanguage)}
              >
                {savingPreferredLanguage ? 'Saving…' : 'Save language'}
              </button>
            </div>
          </div>
        </form>
        {#if languageFeedback}
          <div
            id="ai-language-feedback"
            data-language-feedback
            class="mt-3 rounded-none border px-4 py-2.5 text-sm {languageFeedback.isError
              ? 'border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] text-[var(--fmm-error-fg)]'
              : 'border-[var(--fmm-success-border)] bg-[var(--fmm-success-bg)] text-[var(--fmm-success-fg)]'}"
            role={languageFeedback.isError ? 'alert' : 'status'}
            aria-live={languageFeedback.isError ? 'assertive' : 'polite'}
            aria-atomic="true"
          >
            {languageFeedback.message}
          </div>
        {/if}
      </div>

      {#if toggleFeedback}
        <div
          id="ai-toggle-feedback"
          class="rounded-none border px-4 py-3 text-sm {toggleFeedback.isError
            ? 'border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] text-[var(--fmm-error-fg)]'
            : 'border-[var(--fmm-success-border)] bg-[var(--fmm-success-bg)] text-[var(--fmm-success-fg)]'}"
          role={toggleFeedback.isError ? 'alert' : 'status'}
          aria-live={toggleFeedback.isError ? 'assertive' : 'polite'}
          aria-atomic="true"
        >
          {toggleFeedback.message}
        </div>
      {/if}

      {#if hasUnreadableCredentials}
        <div
          id="ai-unreadable-credentials-alert"
          class="rounded-none border border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] p-4 text-sm"
          role="alert"
        >
          <h4 class="text-sm font-semibold text-error-100">
            Saved AI credentials are unreadable
          </h4>
          <p class="mt-1 leading-relaxed text-[var(--fmm-error-fg)]/90">
            Stored credentials for {unreadableProvidersLabel} cannot be decrypted
            with the current APP_SECRET. Restore APP_SECRET to keep existing keys,
            or choose a recovery option below.
          </p>
          <div class="mt-3.5 flex flex-wrap items-center gap-2.5">
            {#if selectedProvider}
              <button
                type="button"
                class="btn preset-filled-primary-500 btn-sm"
                aria-disabled={saving || testingConnection}
                onclick={(event) => {
                  if (
                    guardAriaDisabledClick(event, saving || testingConnection)
                  )
                    return;
                  requestReplaceUnreadableSave('alert', event);
                }}
                onkeydown={(event) =>
                  guardAriaDisabledKeydown(event, saving || testingConnection)}
              >
                Replace &amp; save new key
              </button>
            {/if}
            <button
              type="button"
              class="btn preset-tonal-error btn-sm"
              aria-disabled={saving}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, saving)) return;
                requestClearSelectedModel(event);
              }}
              onkeydown={(event) => guardAriaDisabledKeydown(event, saving)}
            >
              Clear saved AI settings
            </button>
          </div>
          <p class="mt-2.5 text-xs text-[var(--fmm-error-fg)]/75">
            Replacing removes unreadable stored rows atomically when you confirm
            your next save.
          </p>
          {#if confirmingReplaceUnreadable && replaceConfirmOrigin === 'alert'}
            <div
              class="mt-3.5 flex flex-wrap items-center justify-between gap-3 rounded-none border border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] px-3.5 py-3"
              role="region"
              aria-label="Confirm replacing unreadable AI credentials"
              use:escapeDismiss={{
                enabled: !saving,
                onEscape: () => cancelReplaceUnreadableSave(),
              }}
            >
              <p class="text-sm text-[var(--fmm-ink)]">
                Atomically remove unreadable stored credentials for {unreadableProvidersLabel}
                and save the current configuration?
              </p>
              <div class="flex items-center gap-2">
                <button
                  type="button"
                  class="btn preset-filled-primary-500 btn-sm"
                  bind:this={replaceConfirmButtonEl}
                  aria-disabled={saving}
                  aria-busy={saving}
                  onclick={(event) => {
                    if (guardAriaDisabledClick(event, saving)) return;
                    void saveConfig({ replaceUnreadableCredentials: true });
                  }}
                  onkeydown={(event) => guardAriaDisabledKeydown(event, saving)}
                >
                  Confirm replace &amp; save
                </button>
                <button
                  type="button"
                  class="btn preset-tonal btn-sm"
                  aria-disabled={saving}
                  onclick={(event) => {
                    if (guardAriaDisabledClick(event, saving)) return;
                    cancelReplaceUnreadableSave();
                  }}
                  onkeydown={(event) => guardAriaDisabledKeydown(event, saving)}
                >
                  Cancel
                </button>
              </div>
            </div>
          {/if}
        </div>
      {:else if !aiConfigured}
        <div
          class="flex flex-wrap items-center justify-between gap-3 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 py-2.5 text-sm"
        >
          <span class="opacity-80">
            {savedConfigMissingCredentials
              ? 'The saved provider configuration needs credentials. Enter the API key below and save it to resume enrichment.'
              : registryError && hasSavedConfig
                ? 'The model registry is currently unreachable. Add a custom base URL below or retry once the registry is available.'
                : savedConfigModelUnavailable
                  ? 'The saved provider or model is no longer available in the compatible catalog. Choose a replacement or configure a custom endpoint below.'
                  : registryError
                    ? 'No AI provider is configured and the model registry is unreachable. Configure a custom or local endpoint below to start enrichment.'
                    : 'No AI provider is configured. Search the model catalog or configure a custom OpenAI-compatible endpoint below to start enrichment.'}
          </span>
          {#if !isCustomProvider}
            <button
              type="button"
              class="btn preset-tonal btn-sm shrink-0"
              onclick={selectCustomProvider}
            >
              Configure custom endpoint
            </button>
          {/if}
        </div>
      {/if}
      <p class="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {aiStatusMessage}
      </p>

      <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {#each [{ label: 'Ready', value: analysisCounts.ready }, { label: 'Failed', value: analysisCounts.failed }, { label: 'Skipped', value: analysisCounts.skipped }, { label: 'Pending metadata', value: analysisCounts.pending }, { label: 'Queued jobs', value: aiJobCounts.queued }, { label: 'Running jobs', value: aiJobCounts.processing }, { label: 'Failed jobs', value: aiJobCounts.failed }] as item (item.label)}
          <div
            class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 py-3"
          >
            <div class="text-xl font-semibold text-[var(--fmm-ink)]">
              {item.value}
            </div>
            <div class="mt-1 text-xs opacity-65">{item.label}</div>
          </div>
        {/each}
      </div>

      {#if aiCooldownUntil}
        <p
          class="rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-3 py-2 text-sm"
        >
          Provider cooldown is active until {new Date(
            aiCooldownUntil,
          ).toLocaleString()}. Queued enrichment will resume after that time.
        </p>
      {/if}

      <div class="flex flex-wrap items-center gap-3">
        <button
          type="button"
          class="btn preset-tonal-surface btn-sm"
          aria-disabled={retryAnalysesDisabled}
          aria-busy={retryingFailures}
          onclick={(event) => {
            if (guardAriaDisabledClick(event, retryAnalysesDisabled)) return;
            void retryFailedAnalyses();
          }}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(event, retryAnalysesDisabled)}
        >
          {retryingFailures
            ? 'Queueing retries…'
            : 'Retry failed or skipped analyses'}
        </button>
        <span class="text-xs opacity-60">
          Queues up to 25 articles per request.
        </span>
      </div>

      {#if retryFeedback}
        <div
          id="ai-retry-feedback"
          class="rounded-none border px-4 py-3 text-sm {retryFeedback.isError
            ? 'border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] text-[var(--fmm-error-fg)]'
            : 'border-[var(--fmm-success-border)] bg-[var(--fmm-success-bg)] text-[var(--fmm-success-fg)]'}"
          role={retryFeedback.isError ? 'alert' : 'status'}
          aria-live={retryFeedback.isError ? 'assertive' : 'polite'}
          aria-atomic="true"
        >
          {retryFeedback.message}
        </div>
      {/if}

      <div>
        <h4 class="text-sm font-bold text-[var(--fmm-ink)]">
          Recent enrichment failures
        </h4>
        {#if recentFailures.length === 0}
          <p class="mt-2 text-sm opacity-65">
            No failed or skipped analyses with recorded errors.
          </p>
        {:else}
          <ul class="mt-3 divide-y divide-[var(--fmm-rule)]">
            {#each recentFailures as failure, index (failure.article_id || index)}
              <li class="py-3">
                <div
                  class="flex flex-wrap items-baseline justify-between gap-2"
                >
                  {#if failure.article_id}
                    <a
                      href="/articles/{failure.article_id}"
                      class="text-sm font-medium text-[var(--fmm-ink)] underline decoration-[var(--fmm-rule-strong)] underline-offset-2 hover:decoration-[var(--fmm-ink)]"
                    >
                      {failure.title?.trim() || 'Untitled article'}
                    </a>
                  {:else}
                    <span class="text-sm font-medium text-[var(--fmm-ink)]">
                      {failure.title?.trim() || 'Untitled article'}
                    </span>
                  {/if}
                  <span class="text-xs uppercase tracking-wide opacity-60">
                    {failure.analysis_status} · {failure.feed_title}
                  </span>
                </div>
                <p class="mt-1 break-words text-sm opacity-70">
                  {failure.analysis_error}
                </p>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    </section>

    <!-- Search Section -->
    <div
      class="glass-card relative z-20 p-5 md:p-6"
      in:fly={{ y: 14, duration: 320 }}
    >
      <label class="label" for="ai-model-search">
        <span
          class="mb-2 block text-sm font-medium"
          style="color: var(--fmm-ink);"
        >
          Search Models
        </span>
        <div class="relative">
          <input
            id="ai-model-search"
            class="input glass-input w-full pl-10"
            type="search"
            placeholder="e.g. gpt-4o, claude-3.5, llama-3..."
            value={searchQuery}
            role="combobox"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded={showModelOptions}
            aria-controls="ai-model-options"
            aria-activedescendant={showModelOptions && activeModelIndex >= 0
              ? `ai-model-option-${activeModelIndex}`
              : undefined}
            oninput={(event) => {
              searchQuery = (event.currentTarget as HTMLInputElement).value;
              activeModelIndex = -1;
              modelSuggestionsDismissed = false;
            }}
            onkeydown={handleModelSearchKeydown}
          />
          <div
            class="absolute left-3 top-1/2 -translate-y-1/2 opacity-50"
            aria-hidden="true"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" />
            </svg>
          </div>
        </div>
      </label>

      <div
        class="absolute left-0 right-0 top-full z-50 mt-1 max-h-[min(60vh,28rem)] overflow-hidden rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] shadow-xl {showModelOptions
          ? 'flex flex-col'
          : 'hidden'}"
        hidden={!showModelOptions}
        in:fade={{ duration: 150 }}
      >
        <div
          id="ai-model-options"
          class="min-h-0 flex-1 overflow-y-auto"
          role="listbox"
          aria-label="Model suggestions"
        >
          {#each filteredModels as m, index (m.providerId + ':' + m.id)}
            <button
              id="ai-model-option-{index}"
              type="button"
              role="option"
              aria-selected={isModelOptionSelected(m, index)}
              aria-setsize={totalMatchingModels}
              aria-posinset={index + 1}
              tabindex="-1"
              class="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--fmm-surface)] {isModelOptionSelected(
                m,
                index,
              )
                ? 'bg-[var(--fmm-surface-hover)]'
                : ''}"
              onmousedown={(event) => event.preventDefault()}
              onclick={() => selectModel(m)}
            >
              <span
                class="flex h-6 w-6 shrink-0 items-center justify-center rounded-none bg-[var(--fmm-surface-hover)] text-[10px] font-bold uppercase text-[var(--fmm-ink-secondary)]"
                aria-hidden="true"
              >
                {m.provider.name.slice(0, 2)}
              </span>
              <div class="flex-1">
                <div class="text-sm font-semibold text-[var(--fmm-ink)]">
                  {m.name}
                </div>
                <div class="text-xs opacity-60">{m.provider.name} • {m.id}</div>
              </div>
              <div class="text-right">
                <div class="text-[10px] font-mono opacity-40">
                  {Math.round(m.contextWindow / 1000)}k ctx
                </div>
              </div>
            </button>
          {/each}
        </div>
        {#if totalMatchingModels > filteredModels.length}
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <div
            class="shrink-0 border-t border-[var(--fmm-rule)] px-4 py-2 text-xs opacity-65"
            role="status"
            aria-live="polite"
            aria-atomic="true"
            onmousedown={(event) => event.preventDefault()}
          >
            Showing {filteredModels.length} of {totalMatchingModels} matches — type
            to narrow
          </div>
        {/if}
      </div>
      {#if !modelSuggestionsDismissed && searchQuery.length >= 2 && filteredModels.length === 0 && !registryError}
        <p class="mt-2 text-sm opacity-65" role="status">
          No matching models found.
        </p>
      {/if}

      <div
        class="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--fmm-rule)] pt-4"
      >
        <p class="text-xs opacity-70">
          Self-hosting Ollama, vLLM, llama.cpp, or another OpenAI-compatible
          server?
        </p>
        <button
          type="button"
          id="ai-use-custom-endpoint"
          class="btn preset-tonal btn-sm"
          onclick={selectCustomProvider}
        >
          {isCustomProvider
            ? 'Custom endpoint selected'
            : 'Use custom endpoint'}
        </button>
      </div>
    </div>

    {#if message}
      <div
        class="flex items-center gap-2 rounded-none border px-4 py-3 text-sm {messageIsError
          ? 'border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] text-[var(--fmm-error-fg)]'
          : !aiEnabled && message.includes('remains paused')
            ? 'border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] text-[var(--fmm-warning-fg)]'
            : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)]'}"
        role={messageIsError ? 'alert' : 'status'}
        aria-live={messageIsError ? 'assertive' : 'polite'}
        aria-atomic="true"
        in:fly={{ y: 6, duration: 220 }}
      >
        {message}
      </div>
    {/if}

    {#if confirmingClearConfig}
      <div
        class="glass-card flex flex-wrap items-center justify-between gap-4 border border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] p-4"
        role="region"
        aria-label="Confirm clearing saved AI configuration"
        use:escapeDismiss={{
          enabled: !saving,
          onEscape: () => cancelClearSelectedModel(),
        }}
      >
        <p class="text-sm text-[var(--fmm-ink)]">
          Clear the saved AI provider configuration and stored credentials?
        </p>
        <div class="flex items-center gap-2">
          <button
            type="button"
            class="btn preset-tonal-error btn-sm"
            bind:this={clearConfirmButtonEl}
            aria-disabled={saving}
            aria-busy={saving}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, saving)) return;
              void clearSelectedModel(event.currentTarget);
            }}
            onkeydown={(event) => guardAriaDisabledKeydown(event, saving)}
          >
            Confirm clear
          </button>
          <button
            type="button"
            class="btn preset-tonal btn-sm"
            aria-disabled={saving}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, saving)) return;
              cancelClearSelectedModel();
            }}
            onkeydown={(event) => guardAriaDisabledKeydown(event, saving)}
          >
            Cancel
          </button>
        </div>
      </div>
    {/if}

    {#if hasSavedConfig && selectedProviderId === savedProviderId && !isCustomProvider && !hasUsableSelection}
      <div
        class="glass-card flex flex-wrap items-center justify-between gap-4 p-5"
        role="status"
      >
        <p class="text-sm opacity-80">
          The saved model is no longer in the compatible catalog. Choose a
          replacement or clear the saved configuration.
        </p>
        <button
          type="button"
          class="btn preset-tonal-error btn-sm"
          aria-disabled={saving}
          onclick={(event) => {
            if (guardAriaDisabledClick(event, saving)) return;
            requestClearSelectedModel(event);
          }}
          onkeydown={(event) => guardAriaDisabledKeydown(event, saving)}
        >
          Clear saved configuration
        </button>
      </div>
    {/if}

    {#if selectedProvider}
      <div
        class="glass-card space-y-6 p-5 md:p-6"
        in:fly={{ y: 20, duration: 400 }}
      >
        <!-- Selected Model Header -->
        <div
          class="flex items-start gap-4 border-b border-[var(--fmm-rule)] pb-6"
        >
          <div
            class="flex h-16 w-16 items-center justify-center rounded-none bg-[var(--fmm-surface)] p-3"
          >
            {#if isCustomProvider}
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="28"
                height="28"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.75"
                stroke-linecap="round"
                stroke-linejoin="round"
                class="text-[var(--fmm-ink-secondary)]"
                aria-hidden="true"
              >
                <rect width="20" height="8" x="2" y="2" rx="2" ry="2" /><rect
                  width="20"
                  height="8"
                  x="2"
                  y="14"
                  rx="2"
                  ry="2"
                /><line x1="6" x2="6.01" y1="6" y2="6" /><line
                  x1="6"
                  x2="6.01"
                  y1="18"
                  y2="18"
                />
              </svg>
            {:else if catalogProvider && !logoLoadFailed}
              <img
                src="https://models.dev/logos/{selectedProviderId}.svg"
                alt={selectedProvider?.name}
                class="max-h-full max-w-full"
                onerror={() => {
                  logoLoadFailed = true;
                }}
              />
            {:else}
              <span
                class="text-lg font-bold uppercase text-[var(--fmm-ink-secondary)]"
                aria-hidden="true"
              >
                {selectedProvider.name.slice(0, 2)}
              </span>
            {/if}
          </div>
          <div class="flex-1">
            <h3 class="text-xl font-bold text-[var(--fmm-ink)]">
              {customModelId.trim()
                ? customModelId.trim()
                : (selectedModel?.name ??
                  (effectiveModelId || selectedProvider.name))}
            </h3>
            <p class="text-sm opacity-70">
              {selectedProvider?.name}{effectiveModelId
                ? ` — ${effectiveModelId}`
                : isCustomProvider
                  ? ' — Local or custom endpoint'
                  : ''}
            </p>

            {#if selectedModel && !customModelId.trim() && !isCustomProvider}
              <div class="mt-3 flex flex-wrap gap-2">
                <span class="badge variant-soft-surface text-[10px]">
                  {selectedModel.contextWindow.toLocaleString()} tokens
                </span>
                {#if selectedModel.reasoning}<span
                    class="badge variant-soft-primary text-[10px]"
                  >
                    Reasoning
                  </span>{/if}
                {#if selectedModel.toolCall}<span
                    class="badge variant-soft-secondary text-[10px]"
                  >
                    Tools
                  </span>{/if}
                <span class="badge variant-soft-tertiary text-[10px]">
                  ${selectedModel.inputPrice}/1M in
                </span>
              </div>
            {/if}
          </div>
          <button
            type="button"
            class="btn-icon variant-soft-surface btn-sm"
            aria-label="Clear saved model configuration"
            title="Clear saved model configuration"
            aria-disabled={saving}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, saving)) return;
              requestClearSelectedModel(event);
            }}
            onkeydown={(event) => guardAriaDisabledKeydown(event, saving)}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
            >
              <path d="M18 6 6 18" /><path d="m6 6 12 12" />
            </svg>
          </button>
        </div>

        <!-- Connection Settings -->
        <div class="space-y-4">
          <h4 class="text-sm font-bold uppercase tracking-wider opacity-50">
            {isCustomProvider
              ? 'Endpoint & Credentials'
              : 'Connection Credentials'}
          </h4>

          {#if isCustomProvider}
            <div>
              <label class="label" for="ai-custom-base-url">
                <span class="mb-1 block text-xs font-medium opacity-80">
                  Base URL
                </span>
                <input
                  id="ai-custom-base-url"
                  class="input glass-input w-full"
                  type="url"
                  bind:value={customBaseUrl}
                  oninput={() => {
                    customBaseUrlEdited = true;
                    testResult = null;
                  }}
                  placeholder="http://localhost:11434/v1 or https://api.example.com/v1"
                />
              </label>
            </div>

            <div>
              <label class="label" for="ai-custom-model-id">
                <span class="mb-1 block text-xs font-medium opacity-80">
                  Model ID
                </span>
                <input
                  id="ai-custom-model-id"
                  class="input glass-input w-full"
                  type="text"
                  bind:value={customModelId}
                  oninput={() => {
                    testResult = null;
                  }}
                  maxlength="200"
                  autocomplete="off"
                  placeholder="e.g. llama3.1:8b, qwen2.5:7b"
                  aria-describedby="ai-custom-model-help"
                />
              </label>
              <p id="ai-custom-model-help" class="mt-1 text-xs opacity-60">
                Enter the model identifier served by your OpenAI-compatible
                endpoint.
              </p>
            </div>
          {/if}

          {#if selectedProvider?.requiredEnvVars.length === 0}
            <label class="label" for="ai-credential-api-key">
              <span class="mb-1 block text-xs font-medium opacity-80">
                API key
              </span>
              <input
                id="ai-credential-api-key"
                class="input glass-input w-full"
                type="password"
                bind:value={envConfig.apiKey}
                oninput={() => {
                  testResult = null;
                }}
                autocomplete="new-password"
                placeholder={hasSavedCredential
                  ? 'Stored securely — leave blank to keep'
                  : isLoopbackEndpoint
                    ? 'Optional for loopback endpoints'
                    : 'Enter provider API key'}
                aria-describedby="ai-credential-help"
              />
            </label>
          {:else}
            <div class="grid gap-4 sm:grid-cols-1">
              {#each selectedProvider?.requiredEnvVars || [] as ev, envIndex (ev)}
                <label class="label" for="ai-credential-env-{envIndex}">
                  <span class="mb-1 block text-xs font-medium opacity-80">
                    {ev}
                  </span>
                  <input
                    id="ai-credential-env-{envIndex}"
                    class="input glass-input w-full"
                    type="password"
                    bind:value={envConfig[ev]}
                    oninput={() => {
                      testResult = null;
                    }}
                    autocomplete="new-password"
                    placeholder={hasSavedCredential
                      ? 'Stored securely — leave blank to keep'
                      : isLoopbackEndpoint
                        ? 'Optional for loopback endpoints'
                        : 'Enter value...'}
                    aria-describedby="ai-credential-help"
                  />
                </label>
              {/each}
            </div>
          {/if}
          <p id="ai-credential-help" class="text-xs opacity-60">
            Credentials are encrypted on this server. Saving with a blank field
            keeps an existing credential; loopback endpoints (localhost,
            127.0.0.1, ::1) may omit API keys, while public endpoints require a
            key.
          </p>

          {#if !isCustomProvider}
            <div class="pt-2">
              <label class="label" for="ai-custom-base-url">
                <span class="mb-1 block text-xs font-medium opacity-80">
                  Custom Base URL (optional)
                </span>
                <input
                  id="ai-custom-base-url"
                  class="input glass-input w-full"
                  type="url"
                  bind:value={customBaseUrl}
                  oninput={() => {
                    customBaseUrlEdited = true;
                    testResult = null;
                  }}
                  placeholder={selectedProvider?.baseUrl ||
                    'https://api.example.com/v1'}
                />
              </label>
            </div>

            <div>
              <label class="label" for="ai-custom-model-id">
                <span class="mb-1 block text-xs font-medium opacity-80">
                  Custom model ID (optional)
                </span>
                <input
                  id="ai-custom-model-id"
                  class="input glass-input w-full"
                  type="text"
                  bind:value={customModelId}
                  oninput={() => {
                    testResult = null;
                  }}
                  maxlength="200"
                  autocomplete="off"
                  placeholder={selectedModelId || 'e.g. llama3.1:8b'}
                  aria-describedby="ai-custom-model-help"
                />
              </label>
              <p id="ai-custom-model-help" class="mt-1 text-xs opacity-60">
                Use this when your compatible endpoint serves a model that is
                not listed in the registry.
              </p>
            </div>
          {/if}
        </div>

        {#if testResult}
          <div
            id="ai-test-result"
            class="rounded-none border px-4 py-3 text-sm {testResult.ok
              ? 'border-[var(--fmm-success-border)] bg-[var(--fmm-success-bg)] text-[var(--fmm-success-fg)]'
              : 'border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] text-[var(--fmm-error-fg)]'}"
            role={testResult.ok ? 'status' : 'alert'}
            aria-live={testResult.ok ? 'polite' : 'assertive'}
            aria-atomic="true"
          >
            {#if testResult.ok}
              Connection verified in {testResult.durationMs} ms · Model:
              <code class="font-mono text-xs">{testResult.model}</code>
            {:else}
              Connection test failed{testResult.status
                ? ` (HTTP ${testResult.status})`
                : ''}{testResult.durationMs > 0
                ? ` · ${testResult.durationMs} ms`
                : ''}: {testResult.error}
            {/if}
          </div>
        {/if}

        {#if confirmingReplaceUnreadable && replaceConfirmOrigin === 'form'}
          <div
            class="flex flex-wrap items-center justify-between gap-3 rounded-none border border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] p-4"
            role="region"
            aria-label="Confirm replacing unreadable AI credentials"
            use:escapeDismiss={{
              enabled: !saving,
              onEscape: () => cancelReplaceUnreadableSave(),
            }}
          >
            <p class="text-sm text-[var(--fmm-ink)]">
              Atomically remove unreadable stored credentials for {unreadableProvidersLabel}
              and save the current configuration?
            </p>
            <div class="flex items-center gap-2">
              <button
                type="button"
                class="btn preset-filled-primary-500 btn-sm"
                bind:this={replaceConfirmButtonEl}
                aria-disabled={saving}
                aria-busy={saving}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, saving)) return;
                  void saveConfig({ replaceUnreadableCredentials: true });
                }}
                onkeydown={(event) => guardAriaDisabledKeydown(event, saving)}
              >
                Confirm replace &amp; save
              </button>
              <button
                type="button"
                class="btn preset-tonal btn-sm"
                aria-disabled={saving}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, saving)) return;
                  cancelReplaceUnreadableSave();
                }}
                onkeydown={(event) => guardAriaDisabledKeydown(event, saving)}
              >
                Cancel
              </button>
            </div>
          </div>
        {/if}

        <div class="flex flex-wrap items-center justify-between gap-3 pt-4">
          <div class="flex flex-wrap items-center gap-3">
            <button
              type="button"
              class="btn preset-filled-primary-500 flex items-center gap-2"
              aria-disabled={saving || testingConnection}
              aria-busy={saving}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, saving || testingConnection))
                  return;
                if (hasUnreadableCredentials) {
                  requestReplaceUnreadableSave('form', event);
                } else {
                  void saveConfig();
                }
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, saving || testingConnection)}
            >
              {#if saving}
                <svg
                  class="animate-spin"
                  xmlns="http://www.w3.org/2000/svg"
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  aria-hidden="true"
                >
                  <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                </svg>
              {:else}
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path
                    d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"
                  /><polyline points="17 21 17 13 7 13 7 21" /><polyline
                    points="7 3 7 8 15 8"
                  />
                </svg>
              {/if}
              {hasUnreadableCredentials
                ? 'Replace & Save Configuration'
                : 'Save Configuration'}
            </button>

            <button
              type="button"
              id="ai-test-connection"
              class="btn preset-tonal flex items-center gap-2"
              aria-disabled={testingConnection || saving}
              aria-busy={testingConnection}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, testingConnection || saving))
                  return;
                void testConnection();
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, testingConnection || saving)}
            >
              {#if testingConnection}
                <div
                  class="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent"
                  aria-hidden="true"
                ></div>
                Testing…
              {:else}
                Test Connection
              {/if}
            </button>
          </div>

          {#if !isCustomProvider && safeFeedSiteUrl(selectedProvider?.docsUrl)}
            <a
              href={safeFeedSiteUrl(selectedProvider?.docsUrl)}
              target="_blank"
              rel="noopener noreferrer"
              class="flex items-center gap-1 text-xs underline underline-offset-2"
            >
              View Documentation
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
              >
                <path
                  d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"
                /><polyline points="15 3 21 3 21 9" /><line
                  x1="10"
                  y1="14"
                  x2="21"
                  y2="3"
                />
              </svg>
            </a>
          {/if}
        </div>
      </div>
    {:else}
      <div
        class="glass-card relative z-10 flex flex-col items-center justify-center p-12 text-center"
        in:fade
      >
        <div class="mb-4 rounded-none bg-[var(--fmm-surface)] p-4 opacity-30">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="48"
            height="48"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
          >
            <path d="M12 8V4H8" /><rect
              width="16"
              height="12"
              x="4"
              y="8"
              rx="2"
            /><path d="M2 14h2" /><path d="M20 14h2" /><path
              d="M15 13v2"
            /><path d="M9 13v2" />
          </svg>
        </div>
        <p class="max-w-xs text-sm opacity-50">
          Select a model above or configure a custom OpenAI-compatible endpoint
          for article enrichment, including summaries and metadata.
        </p>
        <button
          type="button"
          class="btn preset-tonal btn-sm mt-5"
          onclick={selectCustomProvider}
        >
          Configure custom endpoint
        </button>
      </div>
    {/if}
  </div>
{/if}
