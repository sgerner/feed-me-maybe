<script lang="ts">
  import { refreshAll } from '$app/navigation';
  import { page } from '$app/state';
  import { tick, untrack } from 'svelte';
  import { fly } from 'svelte/transition';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import {
    buildSyndicationUrl,
    normalizeSyndicationFormat,
    SYNDICATION_FORMAT_LABELS,
    type ReadTokenScope,
    type SyndicationFormat,
    type SyndicationStreamKind,
  } from '#lib/syndication.ts';
  import {
    createFocusGuard,
    escapeDismiss,
    findElementById,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';

  type TokenRecord = {
    id: string;
    userId?: string;
    name: string;
    tokenPrefix: string;
    scope: ReadTokenScope;
    lastUsedAt: number | null;
    createdAt: number;
  };

  type SavedSearchOption = {
    id: string;
    name: string;
    query: string;
    sort: 'recent' | 'oldest' | 'relevance';
  };

  let {
    data,
  }: {
    data: {
      tokens: TokenRecord[];
      categories: string[];
      savedSearches: SavedSearchOption[];
    };
  } = $props();

  const SCOPE_OPTIONS: ReadonlyArray<{
    value: ReadTokenScope;
    label: string;
    badge: string;
    description: string;
  }> = [
    {
      value: 'feeds',
      label: 'Outbound Feeds Only',
      badge: 'Feeds only',
      description:
        'Read access to RSS 2.0, Atom 1.0, and JSON Feed 1.1 streams under /syndication/* via ?token= or request headers.',
    },
    {
      value: 'api',
      label: 'Read-Only API + Outbound Feeds',
      badge: 'Read API + Feeds',
      description:
        'GET and HEAD access to /api/articles, /api/search, /api/searches, and /api/digest via Bearer or X-Auth-Token headers, plus all outbound feeds.',
    },
  ];

  const STREAM_OPTIONS: ReadonlyArray<{
    value: SyndicationStreamKind;
    label: string;
    description: string;
  }> = [
    {
      value: 'saved',
      label: 'Saved Articles',
      description: 'Your bookmarked stories ordered newest saved first.',
    },
    {
      value: 'category',
      label: 'Category Stream',
      description: 'Stories from enabled feeds in a specific category.',
    },
    {
      value: 'search',
      label: 'Saved Search or Query',
      description: 'Stories matching a saved search ID or live search query.',
    },
    {
      value: 'briefing',
      label: 'Weekly Digest / Briefing',
      description: 'Top ranked briefing stories across a rolling day window.',
    },
  ];

  const FORMAT_OPTIONS: ReadonlyArray<{
    value: SyndicationFormat;
    label: string;
  }> = [
    { value: 'rss', label: SYNDICATION_FORMAT_LABELS.rss },
    { value: 'atom', label: SYNDICATION_FORMAT_LABELS.atom },
    { value: 'json', label: SYNDICATION_FORMAT_LABELS.json },
  ];

  const BRIEFING_DAYS_OPTIONS = [1, 3, 7, 14, 30] as const;

  function parseInitialStream(raw: string | null): SyndicationStreamKind {
    if (
      raw === 'saved' ||
      raw === 'category' ||
      raw === 'search' ||
      raw === 'briefing'
    ) {
      return raw;
    }
    return 'saved';
  }

  function parseInitialDays(raw: string | null): number {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 30) {
      return parsed;
    }
    return 7;
  }

  const TOKEN_PREVIEW_MASK = '••••••••';

  function readBuilderStateFromParams(
    params: Pick<URLSearchParams, 'get'>,
    availableCategories: string[],
    availableSearches: SavedSearchOption[],
  ) {
    const searchIdParam = params.get('searchId')?.trim() || '';
    const queryParam = params.get('q')?.trim() || '';
    const stream = parseInitialStream(params.get('stream'));
    const format = normalizeSyndicationFormat(params.get('format')) ?? 'rss';
    const category =
      params.get('category')?.trim() || availableCategories[0] || '';
    const categorySort: 'newest' | 'ranked' | 'oldest' =
      params.get('sort') === 'ranked'
        ? 'ranked'
        : params.get('sort') === 'oldest'
          ? 'oldest'
          : 'newest';
    const searchMode: 'saved' | 'query' = searchIdParam
      ? 'saved'
      : queryParam
        ? 'query'
        : availableSearches.length > 0
          ? 'saved'
          : 'query';
    const searchId = searchIdParam || availableSearches[0]?.id || '';
    const searchQuery = queryParam;
    const searchSort: 'recent' | 'oldest' | 'relevance' =
      params.get('sort') === 'relevance'
        ? 'relevance'
        : params.get('sort') === 'oldest'
          ? 'oldest'
          : 'recent';
    const briefingDays = parseInitialDays(params.get('days'));
    const briefingCategory =
      stream === 'briefing' ? params.get('category')?.trim() || '' : '';

    return {
      stream,
      format,
      category,
      categorySort,
      searchMode,
      searchId,
      searchQuery,
      searchSort,
      briefingDays,
      briefingCategory,
    };
  }

  function maskSyndicationUrlToken(url: string): string {
    const queryIndex = url.indexOf('?');
    if (queryIndex === -1) return url;
    const base = url.slice(0, queryIndex);
    const query = url.slice(queryIndex + 1);
    const maskedParams = query
      .split('&')
      .map((part) =>
        part.startsWith('token=') ? `token=${TOKEN_PREVIEW_MASK}` : part,
      );
    return `${base}?${maskedParams.join('&')}`;
  }

  const initialSearch = untrack(() => page.url.search);
  const initialBuilder = readBuilderStateFromParams(
    untrack(() => page.url.searchParams),
    untrack(() => data.categories ?? []),
    untrack(() => data.savedSearches ?? []),
  );

  let tokenName = $state('');
  let tokenScope = $state<ReadTokenScope>('feeds');
  let createError = $state('');
  let createErrorField = $state<'name' | 'scope' | 'form' | null>(null);
  let isCreating = $state(false);
  let createFormEl = $state<HTMLFormElement | null>(null);
  let createSubmitBtnEl = $state<HTMLButtonElement | null>(null);

  let revealedSecret = $state<string | null>(null);
  let revealedToken = $state<TokenRecord | null>(null);
  let copiedSecret = $state(false);

  let confirmingRevokeId = $state<string | null>(null);
  let revokingId = $state<string | null>(null);
  let actionError = $state('');

  let builderStream = $state<SyndicationStreamKind>(initialBuilder.stream);
  let builderFormat = $state<SyndicationFormat>(initialBuilder.format);
  let builderCategory = $state(initialBuilder.category);
  let builderCategorySort = $state<'newest' | 'ranked' | 'oldest'>(
    initialBuilder.categorySort,
  );
  let builderSearchMode = $state<'saved' | 'query'>(initialBuilder.searchMode);
  let builderSearchId = $state(initialBuilder.searchId);
  let builderSearchQuery = $state(initialBuilder.searchQuery);
  let builderSearchSort = $state<'recent' | 'oldest' | 'relevance'>(
    initialBuilder.searchSort,
  );
  let builderBriefingDays = $state<number>(initialBuilder.briefingDays);
  let builderBriefingCategory = $state(initialBuilder.briefingCategory);
  let builderToken = $state('');
  let builderTokenId = $state<string | null>(null);
  let builderTokenPrefix = $state<string | null>(null);
  let showBuilderUrlSecret = $state(false);
  let copiedBuilderUrl = $state(false);

  let lastSyncedSearch = initialSearch;

  const tokens = $derived<TokenRecord[]>(data.tokens ?? []);
  const categories = $derived<string[]>(data.categories ?? []);
  const savedSearches = $derived<SavedSearchOption[]>(data.savedSearches ?? []);

  $effect(() => {
    const currentSearch = page.url.search;
    if (currentSearch === lastSyncedSearch) return;
    lastSyncedSearch = currentSearch;
    const next = readBuilderStateFromParams(
      new URLSearchParams(currentSearch),
      untrack(() => categories),
      untrack(() => savedSearches),
    );
    builderStream = next.stream;
    builderFormat = next.format;
    builderCategory = next.category;
    builderCategorySort = next.categorySort;
    builderSearchMode = next.searchMode;
    builderSearchId = next.searchId;
    builderSearchQuery = next.searchQuery;
    builderSearchSort = next.searchSort;
    builderBriefingDays = next.briefingDays;
    builderBriefingCategory = next.briefingCategory;
  });

  const currentOrigin = $derived(page.url.origin || 'http://localhost:3000');

  const generatedFeedUrl = $derived.by(() => {
    if (builderStream === 'saved') {
      return buildSyndicationUrl(currentOrigin, {
        stream: 'saved',
        format: builderFormat,
        token: builderToken,
      });
    }
    if (builderStream === 'category') {
      return buildSyndicationUrl(currentOrigin, {
        stream: 'category',
        format: builderFormat,
        category: builderCategory.trim() || null,
        sort: builderCategorySort === 'newest' ? null : builderCategorySort,
        token: builderToken,
      });
    }
    if (builderStream === 'search') {
      if (builderSearchMode === 'saved') {
        return buildSyndicationUrl(currentOrigin, {
          stream: 'search',
          format: builderFormat,
          searchId: builderSearchId.trim() || null,
          token: builderToken,
        });
      }
      return buildSyndicationUrl(currentOrigin, {
        stream: 'search',
        format: builderFormat,
        query: builderSearchQuery.trim() || null,
        sort: builderSearchSort,
        token: builderToken,
      });
    }
    return buildSyndicationUrl(currentOrigin, {
      stream: 'briefing',
      format: builderFormat,
      days: builderBriefingDays,
      category: builderBriefingCategory.trim() || null,
      token: builderToken,
    });
  });

  const builderValidation = $derived.by(() => {
    const missing: string[] = [];
    if (builderStream === 'category' && !builderCategory.trim()) {
      missing.push('a category name');
    } else if (
      builderStream === 'search' &&
      builderSearchMode === 'saved' &&
      !builderSearchId.trim()
    ) {
      missing.push('a saved search');
    } else if (
      builderStream === 'search' &&
      builderSearchMode === 'query' &&
      !builderSearchQuery.trim()
    ) {
      missing.push('a search query');
    }

    if (!builderToken.trim()) {
      missing.push('a read token secret');
    }

    const ready = missing.length === 0;
    let message = '';
    if (!ready) {
      if (
        missing.length === 1 &&
        builderStream === 'search' &&
        builderSearchMode === 'saved' &&
        !builderSearchId.trim()
      ) {
        message =
          'Select a saved search (or switch to a custom query) to enable Copy feed URL.';
      } else {
        const list =
          missing.length === 1
            ? missing[0]
            : `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}`;
        message = `Enter ${list} to enable Copy feed URL.`;
      }
    }

    return {
      ready,
      missing,
      message,
    };
  });

  const hasBuilderToken = $derived(builderToken.trim().length > 0);

  const displayedFeedUrl = $derived(
    hasBuilderToken && !showBuilderUrlSecret
      ? maskSyndicationUrlToken(generatedFeedUrl)
      : generatedFeedUrl,
  );

  const builderStatusMessage = $derived.by(() => {
    if (!builderValidation.ready) {
      return builderValidation.message;
    }
    if (showBuilderUrlSecret) {
      return 'Token secret is visible in preview. Copy feed URL copies the full authenticated URL.';
    }
    return 'Token secret is masked in preview. Copy feed URL copies the full authenticated URL.';
  });

  function formatTimestamp(ms: number | null | undefined): string {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
      return 'Never';
    }
    try {
      return new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date(ms));
    } catch {
      return new Date(ms).toISOString();
    }
  }

  function scopeBadgeLabel(scope: ReadTokenScope): string {
    return scope === 'api' ? 'Read API + Feeds' : 'Feeds only';
  }

  async function copyTextToClipboard(text: string): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Fall through to textarea fallback.
      }
    }
    if (typeof document === 'undefined') return false;
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', 'true');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  }

  async function handleCreateToken(event: SubmitEvent) {
    event.preventDefault();
    if (isCreating) return;

    const trimmedName = tokenName.trim();
    if (!trimmedName) {
      createError = 'Enter a label for this token.';
      createErrorField = 'name';
      return;
    }

    const form =
      (event.currentTarget as HTMLFormElement | null) ?? createFormEl;
    const activeEl =
      typeof document !== 'undefined'
        ? (document.activeElement as HTMLElement | null)
        : null;
    const submitOrigin =
      (activeEl && activeEl !== form && form?.contains(activeEl)
        ? activeEl
        : null) ??
      (event.submitter as HTMLElement | null) ??
      createSubmitBtnEl;
    const focusGuard = createFocusGuard(submitOrigin ?? form);

    isCreating = true;
    createError = '';
    createErrorField = null;
    actionError = '';

    let created = false;
    try {
      const res = await fetchWithCsrf('/api/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: trimmedName,
          scope: tokenScope,
        }),
      });

      const body = (await res.json().catch(() => ({}))) as {
        token?: TokenRecord;
        secret?: string;
        error?: string;
        field?: 'name' | 'scope';
      };

      if (!res.ok || !body.secret || !body.token) {
        createError = body.error || 'Failed to create read token.';
        createErrorField = body.field ?? 'form';
        addToast(createError, 'error');
        return;
      }

      created = true;
      revealedSecret = body.secret;
      revealedToken = body.token;
      copiedSecret = false;
      builderToken = body.secret;
      builderTokenId = body.token.id;
      builderTokenPrefix = body.token.tokenPrefix;
      showBuilderUrlSecret = false;
      tokenName = '';
      addToast(`Created token "${body.token.name}"`, 'success');
      await refreshAll();
    } catch {
      createError =
        'Could not create token. Check your connection and try again.';
      createErrorField = 'form';
      addToast(createError, 'error');
    } finally {
      isCreating = false;
    }

    await tick();
    if (created) {
      focusGuard.restore([
        () => findElementById('created-token-secret-heading'),
        () => createSubmitBtnEl,
      ]);
    } else {
      focusGuard.retain([
        () => createSubmitBtnEl,
        () => findElementById('token-name'),
      ]);
    }
  }

  async function handleCopySecret() {
    if (!revealedSecret) return;
    const ok = await copyTextToClipboard(revealedSecret);
    if (ok) {
      copiedSecret = true;
      addToast('Copied token secret to clipboard', 'success');
      setTimeout(() => {
        copiedSecret = false;
      }, 2500);
    } else {
      addToast(
        'Could not access clipboard — select and copy manually',
        'error',
      );
    }
  }

  async function handleCopyBuilderUrl() {
    if (!builderValidation.ready) return;
    const ok = await copyTextToClipboard(generatedFeedUrl);
    if (ok) {
      copiedBuilderUrl = true;
      addToast('Copied outbound feed URL to clipboard', 'success');
      setTimeout(() => {
        copiedBuilderUrl = false;
      }, 2500);
    } else {
      addToast(
        'Could not access clipboard — select and copy manually',
        'error',
      );
    }
  }

  async function promptRevoke(id: string) {
    confirmingRevokeId = id;
    actionError = '';
    await tick();
    document
      .querySelector<HTMLButtonElement>(`[data-token-confirm-revoke="${id}"]`)
      ?.focus();
  }

  async function cancelRevoke(id: string) {
    if (revokingId === id) return;
    confirmingRevokeId = null;
    await tick();
    document
      .querySelector<HTMLButtonElement>(`[data-token-revoke="${id}"]`)
      ?.focus();
  }

  async function confirmRevoke(
    token: TokenRecord,
    trigger?: HTMLElement | null,
  ) {
    if (revokingId === token.id) return;
    const index = tokens.findIndex((item) => item.id === token.id);
    const focusGuard = createFocusGuard(
      trigger ??
        document.querySelector<HTMLButtonElement>(
          `[data-token-confirm-revoke="${token.id}"]`,
        ),
    );
    revokingId = token.id;
    actionError = '';

    let revoked = false;
    try {
      const res = await fetchWithCsrf(
        `/api/tokens/${encodeURIComponent(token.id)}`,
        { method: 'DELETE' },
      );

      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        const message = err.error || 'Failed to revoke token.';
        actionError = message;
        addToast(message, 'error');
        return;
      }

      revoked = true;
      const trimmedBuilderToken = builderToken.trim();
      const matchesBuilderToken =
        builderTokenId === token.id ||
        (Boolean(token.tokenPrefix) &&
          (builderTokenPrefix === token.tokenPrefix ||
            trimmedBuilderToken.startsWith(token.tokenPrefix)));

      if (matchesBuilderToken) {
        builderToken = '';
        builderTokenId = null;
        builderTokenPrefix = null;
        showBuilderUrlSecret = false;
      }

      if (revealedToken?.id === token.id) {
        revealedSecret = null;
        revealedToken = null;
      }
      confirmingRevokeId = null;
      addToast(`Revoked token "${token.name}"`, 'success');
      await refreshAll();
    } catch {
      actionError = 'Failed to revoke token.';
      addToast(actionError, 'error');
    } finally {
      revokingId = null;
    }

    await tick();
    if (revoked) {
      focusGuard.restore([
        () => {
          const revokeButtons = Array.from(
            document.querySelectorAll<HTMLButtonElement>('[data-token-revoke]'),
          );
          return (
            revokeButtons[Math.min(index, revokeButtons.length - 1)] ?? null
          );
        },
        () => findElementById('active-tokens-heading'),
      ]);
    } else {
      focusGuard.retain([
        () =>
          document.querySelector<HTMLButtonElement>(
            `[data-token-confirm-revoke="${token.id}"]`,
          ),
        () =>
          document.querySelector<HTMLButtonElement>(
            `[data-token-revoke="${token.id}"]`,
          ),
        () => findElementById('active-tokens-heading'),
      ]);
    }
  }
</script>

<svelte:head>
  <title>Tokens · Feed Me Maybe</title>
</svelte:head>

<div class="space-y-6">
  {#if revealedSecret && revealedToken}
    <section
      class="glass-card border border-warning-400/40 bg-warning-500/[0.06] p-5 md:p-6"
      aria-labelledby="created-token-secret-heading"
      in:fly={{ y: 8, duration: 240 }}
    >
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2
            id="created-token-secret-heading"
            tabindex="-1"
            class="text-sm font-semibold text-warning-200"
          >
            Save token secret for "{revealedToken.name}" now
          </h2>
          <p class="mt-1 text-xs text-surface-200">
            This secret is shown only once. Feed Me Maybe stores only its
            SHA-256 digest and prefix (<code>
              {revealedToken.tokenPrefix}…
            </code>), so it cannot be recovered after you leave this page.
          </p>
        </div>
        <span
          class="rounded-full border border-warning-400/30 bg-warning-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-warning-200"
        >
          {scopeBadgeLabel(revealedToken.scope)}
        </span>
      </div>

      <div
        class="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center"
        role="group"
        aria-label="New token secret actions"
      >
        <input
          id="created-token-secret-value"
          data-created-token-secret
          type="text"
          readonly
          value={revealedSecret}
          aria-label="Newly generated token secret"
          class="input glass-input flex-1 font-mono text-xs text-primary-200"
          onclick={(event) => event.currentTarget.select()}
        />
        <div class="flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="btn preset-filled-primary-500 h-9 px-3 text-xs"
            onclick={() => void handleCopySecret()}
          >
            {copiedSecret ? 'Copied token' : 'Copy token'}
          </button>
          <button
            type="button"
            class="btn preset-tonal h-9 px-3 text-xs"
            onclick={() => {
              revealedSecret = null;
              revealedToken = null;
            }}
          >
            Dismiss
          </button>
        </div>
      </div>
    </section>
  {/if}

  <section
    class="glass-card p-5 md:p-6"
    aria-labelledby="create-token-heading"
    in:fly={{ y: 12, duration: 320 }}
  >
    <h2
      id="create-token-heading"
      tabindex="-1"
      class="mb-1 flex items-center gap-2 text-sm font-semibold text-surface-100"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path
          d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"
        />
      </svg>
      Create Read Token
    </h2>
    <p class="mb-4 text-xs text-surface-300">
      Issue revocable read-only tokens for external RSS readers, automation
      scripts, and personal dashboards without sharing your admin session.
    </p>

    <form
      bind:this={createFormEl}
      class="grid gap-4"
      onsubmit={handleCreateToken}
      aria-describedby={createError && createErrorField === 'form'
        ? 'token-create-error'
        : undefined}
    >
      <label class="label" for="token-name">
        <span class="mb-1 block text-xs font-medium text-surface-200">
          Token Label
        </span>
        <input
          id="token-name"
          type="text"
          bind:value={tokenName}
          oninput={() => {
            if (createErrorField === 'name' || createErrorField === 'form') {
              createError = '';
              createErrorField = null;
            }
          }}
          placeholder="e.g. NetNewsWire iPhone or Raycast Digest"
          maxlength="120"
          required
          class="input glass-input text-sm"
          aria-invalid={createErrorField === 'name' ? 'true' : undefined}
          aria-describedby={createErrorField === 'name'
            ? 'token-name-help token-create-error'
            : 'token-name-help'}
        />
        <span id="token-name-help" class="mt-1 block text-xs text-surface-400">
          Required. Name the app or device so you can audit or revoke it
          independently.
        </span>
      </label>

      <fieldset class="space-y-2">
        <legend class="text-xs font-medium text-surface-200">
          Access Scope
        </legend>
        <div class="grid gap-2.5 sm:grid-cols-2">
          {#each SCOPE_OPTIONS as option (option.value)}
            <label
              class="flex cursor-pointer items-start gap-2.5 rounded-sm border p-3 text-xs transition {tokenScope ===
              option.value
                ? 'border-primary-400/50 bg-primary-500/10 text-surface-100'
                : 'border-white/10 bg-white/[0.02] text-surface-300 hover:border-white/20'}"
            >
              <input
                type="radio"
                name="token-scope"
                value={option.value}
                bind:group={tokenScope}
                class="radio mt-0.5"
              />
              <span class="block">
                <span class="block font-semibold text-surface-100">
                  {option.label}
                </span>
                <span class="mt-1 block leading-relaxed text-surface-300">
                  {option.description}
                </span>
              </span>
            </label>
          {/each}
        </div>
      </fieldset>

      {#if createError}
        <p id="token-create-error" class="text-sm text-error-300" role="alert">
          {createError}
        </p>
      {/if}

      <div>
        <SpinnerButton
          id="token-create-submit"
          bind:buttonEl={createSubmitBtnEl}
          type="submit"
          busy={isCreating}
          label="Create token"
          busyLabel="Creating token…"
          baseClass="btn preset-filled-primary-500 inline-flex h-10 items-center justify-center gap-2 px-4 text-sm"
        />
      </div>
    </form>
  </section>

  <section
    class="glass-card p-5 md:p-6"
    aria-labelledby="active-tokens-heading"
    in:fly={{ y: 12, duration: 320, delay: 40 }}
  >
    <div class="mb-4 flex flex-wrap items-center justify-between gap-2">
      <h2
        id="active-tokens-heading"
        tabindex="-1"
        class="text-sm font-semibold text-surface-100"
      >
        Active Read Tokens ({tokens.length})
      </h2>
      <span class="text-xs text-surface-400">
        Revoking deletes the SHA-256 digest immediately
      </span>
    </div>

    {#if actionError}
      <p class="mb-3 text-sm text-error-300" role="alert">{actionError}</p>
    {/if}

    {#if tokens.length === 0}
      <div
        class="rounded-sm border border-white/10 bg-white/[0.02] p-6 text-center"
      >
        <p class="text-sm font-medium text-surface-200">
          No active read tokens
        </p>
        <p class="mt-1 text-xs text-surface-400">
          Create a token above to subscribe to outbound RSS, Atom, or JSON Feeds
          or query the read-only API.
        </p>
      </div>
    {:else}
      <div class="space-y-2.5">
        {#each tokens as token (token.id)}
          <div
            class="flex flex-col justify-between gap-3 rounded-sm border border-white/10 bg-white/[0.025] p-3.5 sm:flex-row sm:items-center"
            data-token-row={token.id}
          >
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-semibold text-surface-100 break-words">
                  {token.name}
                </span>
                <code
                  class="rounded bg-white/10 px-2 py-0.5 font-mono text-[11px] text-primary-200"
                >
                  {token.tokenPrefix}…
                </code>
                <span
                  class="rounded-full border px-2.5 py-0.5 text-[11px] font-medium {token.scope ===
                  'api'
                    ? 'border-secondary-400/40 bg-secondary-500/15 text-secondary-200'
                    : 'border-primary-400/40 bg-primary-500/15 text-primary-200'}"
                >
                  {scopeBadgeLabel(token.scope)}
                </span>
              </div>
              <div
                class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-surface-400"
              >
                <span>Created: {formatTimestamp(token.createdAt)}</span>
                <span data-token-last-used={token.id}>
                  Last used: {formatTimestamp(token.lastUsedAt)}
                </span>
              </div>
            </div>

            <div class="flex shrink-0 flex-wrap items-center gap-2">
              {#if confirmingRevokeId === token.id}
                <div
                  class="flex flex-wrap items-center gap-2"
                  role="group"
                  aria-label={`Confirm revoking ${token.name}`}
                  use:escapeDismiss={{
                    enabled: revokingId !== token.id,
                    onEscape: () => {
                      if (
                        revokingId === token.id ||
                        document.querySelector('[aria-modal="true"]')
                      ) {
                        return;
                      }
                      void cancelRevoke(token.id);
                    },
                  }}
                >
                  <SpinnerButton
                    id={`token-confirm-revoke-${token.id}`}
                    data-token-confirm-revoke={token.id}
                    busy={revokingId === token.id}
                    label="Confirm revoke"
                    busyLabel="Revoking…"
                    aria-label={`Confirm revoke ${token.name}`}
                    baseClass="btn preset-filled-error-500 inline-flex h-8 items-center justify-center gap-1.5 px-3 text-xs"
                    onclick={(event) =>
                      void confirmRevoke(token, event.currentTarget)}
                  />
                  <button
                    type="button"
                    aria-disabled={revokingId === token.id}
                    aria-label={`Cancel revoke ${token.name}`}
                    class="btn preset-tonal h-8 px-3 text-xs {revokingId ===
                    token.id
                      ? 'cursor-not-allowed opacity-60'
                      : ''}"
                    onclick={(event) => {
                      if (
                        guardAriaDisabledClick(event, revokingId === token.id)
                      ) {
                        return;
                      }
                      void cancelRevoke(token.id);
                    }}
                    onkeydown={(event) => {
                      guardAriaDisabledKeydown(event, revokingId === token.id);
                    }}
                  >
                    Cancel
                  </button>
                </div>
              {:else}
                <button
                  type="button"
                  data-token-revoke={token.id}
                  aria-label={`Revoke ${token.name}`}
                  class="btn preset-tonal-error h-8 px-3 text-xs"
                  onclick={() => void promptRevoke(token.id)}
                >
                  Revoke
                </button>
              {/if}
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </section>

  <section
    class="glass-card p-5 md:p-6"
    aria-labelledby="feed-builder-heading"
    in:fly={{ y: 12, duration: 320, delay: 80 }}
  >
    <h2
      id="feed-builder-heading"
      tabindex="-1"
      class="mb-1 text-sm font-semibold text-surface-100"
    >
      Feed URL Builder
    </h2>
    <p class="mb-4 text-xs text-surface-300">
      Build authenticated RSS 2.0, Atom 1.0, or JSON Feed 1.1 subscription URLs
      for any external feed reader, newsletter tool, or automation workflow.
    </p>

    <div class="grid gap-4">
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <label class="label" for="builder-stream">
          <span class="mb-1 block text-xs font-medium text-surface-200">
            Curated Stream
          </span>
          <select
            id="builder-stream"
            bind:value={builderStream}
            class="select glass-input text-sm"
          >
            {#each STREAM_OPTIONS as option (option.value)}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
        </label>

        <label class="label" for="builder-format">
          <span class="mb-1 block text-xs font-medium text-surface-200">
            Syndication Format
          </span>
          <select
            id="builder-format"
            bind:value={builderFormat}
            class="select glass-input text-sm"
          >
            {#each FORMAT_OPTIONS as option (option.value)}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
        </label>
      </div>

      {#if builderStream === 'category'}
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label class="label" for="builder-category">
            <span class="mb-1 block text-xs font-medium text-surface-200">
              Category
            </span>
            <input
              id="builder-category"
              type="text"
              list="builder-category-options"
              bind:value={builderCategory}
              placeholder="e.g. Systems or Tech"
              class="input glass-input text-sm"
            />
          </label>

          <label class="label" for="builder-category-sort">
            <span class="mb-1 block text-xs font-medium text-surface-200">
              Order
            </span>
            <select
              id="builder-category-sort"
              bind:value={builderCategorySort}
              class="select glass-input text-sm"
            >
              <option value="newest">Newest first</option>
              <option value="ranked">AI ranked</option>
              <option value="oldest">Oldest first</option>
            </select>
          </label>
        </div>
      {:else if builderStream === 'search'}
        <div class="space-y-3">
          <div
            class="flex flex-wrap gap-2"
            role="group"
            aria-label="Search stream source"
          >
            <button
              type="button"
              class="rounded-full border px-3 py-1 text-xs font-semibold transition {builderSearchMode ===
              'saved'
                ? 'border-primary-400/50 bg-primary-500/15 text-primary-200'
                : 'border-white/10 bg-white/5 text-surface-300'}"
              aria-pressed={builderSearchMode === 'saved'}
              onclick={() => (builderSearchMode = 'saved')}
            >
              Saved search
            </button>
            <button
              type="button"
              class="rounded-full border px-3 py-1 text-xs font-semibold transition {builderSearchMode ===
              'query'
                ? 'border-primary-400/50 bg-primary-500/15 text-primary-200'
                : 'border-white/10 bg-white/5 text-surface-300'}"
              aria-pressed={builderSearchMode === 'query'}
              onclick={() => (builderSearchMode = 'query')}
            >
              Custom query
            </button>
          </div>

          {#if builderSearchMode === 'saved'}
            <label class="label" for="builder-saved-search">
              <span class="mb-1 block text-xs font-medium text-surface-200">
                Saved Search
              </span>
              {#if savedSearches.length > 0}
                <select
                  id="builder-saved-search"
                  bind:value={builderSearchId}
                  class="select glass-input text-sm"
                >
                  {#each savedSearches as item (item.id)}
                    <option value={item.id}>
                      {item.name} ({item.query})
                    </option>
                  {/each}
                </select>
              {:else}
                <p
                  class="rounded-sm border border-white/10 bg-white/[0.02] p-3 text-xs text-surface-300"
                >
                  No saved searches yet. Create one on the
                  <a class="text-primary-300 underline" href="/search">
                    Search
                  </a>
                  page or switch to a custom query above.
                </p>
              {/if}
            </label>
          {:else}
            <div class="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_10rem]">
              <label class="label" for="builder-search-query">
                <span class="mb-1 block text-xs font-medium text-surface-200">
                  Search Query
                </span>
                <input
                  id="builder-search-query"
                  type="text"
                  bind:value={builderSearchQuery}
                  placeholder="e.g. rust OR sqlite after:7d"
                  class="input glass-input font-mono text-xs"
                />
              </label>

              <label class="label" for="builder-search-sort">
                <span class="mb-1 block text-xs font-medium text-surface-200">
                  Sort
                </span>
                <select
                  id="builder-search-sort"
                  bind:value={builderSearchSort}
                  class="select glass-input text-sm"
                >
                  <option value="recent">Newest</option>
                  <option value="oldest">Oldest</option>
                  <option value="relevance">Relevance</option>
                </select>
              </label>
            </div>
          {/if}
        </div>
      {:else if builderStream === 'briefing'}
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label class="label" for="builder-briefing-days">
            <span class="mb-1 block text-xs font-medium text-surface-200">
              Lookback Window
            </span>
            <select
              id="builder-briefing-days"
              bind:value={builderBriefingDays}
              class="select glass-input text-sm"
            >
              {#each BRIEFING_DAYS_OPTIONS as daysOption (daysOption)}
                <option value={daysOption}>
                  Last {daysOption}
                  {daysOption === 1 ? 'day' : 'days'}
                </option>
              {/each}
            </select>
          </label>

          <label class="label" for="builder-briefing-category">
            <span class="mb-1 block text-xs font-medium text-surface-200">
              Category Filter (Optional)
            </span>
            <input
              id="builder-briefing-category"
              type="text"
              list="builder-category-options"
              bind:value={builderBriefingCategory}
              placeholder="All categories"
              class="input glass-input text-sm"
            />
          </label>
        </div>
      {/if}

      <datalist id="builder-category-options">
        {#each categories as category (category)}
          <option value={category}></option>
        {/each}
      </datalist>

      <label class="label" for="builder-token">
        <span class="mb-1 block text-xs font-medium text-surface-200">
          Read Token Secret (for RSS Reader <code>?token=</code> Auth)
        </span>
        <input
          id="builder-token"
          type="password"
          bind:value={builderToken}
          oninput={() => {
            const trimmed = builderToken.trim();
            if (!trimmed) {
              builderTokenId = null;
              builderTokenPrefix = null;
              showBuilderUrlSecret = false;
            } else if (
              builderTokenPrefix &&
              !trimmed.startsWith(builderTokenPrefix)
            ) {
              builderTokenId = null;
              builderTokenPrefix = null;
            }
          }}
          placeholder="fmm_…"
          autocomplete="off"
          class="input glass-input font-mono text-xs"
        />
        <span class="mt-1 block text-xs text-surface-400">
          Query-string <code>?token=</code> authentication is accepted
          exclusively on <code>/syndication/*</code> routes so feed readers that cannot
          set HTTP headers can subscribe safely.
        </span>
      </label>

      <div class="rounded-sm border border-white/10 bg-surface-950/60 p-3.5">
        <label
          for="builder-feed-url"
          class="mb-1.5 block text-xs font-semibold text-surface-200"
        >
          Subscription URL
        </label>
        <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            id="builder-feed-url"
            data-builder-feed-url
            type="text"
            readonly
            value={displayedFeedUrl}
            aria-describedby="builder-url-status"
            class="input glass-input flex-1 font-mono text-xs text-primary-200"
            onclick={(event) => event.currentTarget.select()}
          />
          <div class="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-builder-toggle-secret
              class="btn preset-tonal h-9 shrink-0 px-3 text-xs {!hasBuilderToken
                ? 'cursor-not-allowed opacity-60'
                : ''}"
              aria-pressed={showBuilderUrlSecret}
              aria-disabled={!hasBuilderToken}
              aria-label={showBuilderUrlSecret
                ? 'Hide token secret in subscription URL preview'
                : 'Show token secret in subscription URL preview'}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, !hasBuilderToken)) {
                  return;
                }
                showBuilderUrlSecret = !showBuilderUrlSecret;
              }}
              onkeydown={(event) => {
                guardAriaDisabledKeydown(event, !hasBuilderToken);
              }}
            >
              {showBuilderUrlSecret ? 'Hide' : 'Show'}
            </button>
            <button
              type="button"
              data-builder-copy-url
              class="btn preset-filled-primary-500 h-9 shrink-0 px-3.5 text-xs {!builderValidation.ready
                ? 'cursor-not-allowed opacity-60'
                : ''}"
              aria-disabled={!builderValidation.ready}
              aria-describedby="builder-url-status"
              onclick={(event) => {
                if (guardAriaDisabledClick(event, !builderValidation.ready)) {
                  return;
                }
                void handleCopyBuilderUrl();
              }}
              onkeydown={(event) => {
                guardAriaDisabledKeydown(event, !builderValidation.ready);
              }}
            >
              {copiedBuilderUrl ? 'Copied feed URL' : 'Copy feed URL'}
            </button>
          </div>
        </div>
        <p id="builder-url-status" class="mt-2 text-xs text-surface-400">
          {builderStatusMessage}
        </p>
      </div>
    </div>
  </section>

  <section
    class="glass-card p-5 md:p-6"
    aria-labelledby="api-usage-heading"
    in:fly={{ y: 12, duration: 320, delay: 120 }}
  >
    <h2
      id="api-usage-heading"
      tabindex="-1"
      class="mb-1 text-sm font-semibold text-surface-100"
    >
      Read-Only JSON API Usage
    </h2>
    <p class="mb-3 text-xs text-surface-300">
      Tokens created with the <strong>Read API + Feeds</strong> scope can query
      allowlisted read-only endpoints via <code>GET</code> or <code>HEAD</code>
      with zero session cookies:
      <code>/api/articles</code>, <code>/api/search</code>,
      <code>/api/searches</code>, and <code>/api/digest</code>.
    </p>
    <pre
      class="overflow-x-auto rounded-sm border border-white/10 bg-surface-950/70 p-3 font-mono text-xs text-surface-200"><code
        >curl -H "Authorization: Bearer fmm_your_token" \
  "{currentOrigin}/api/articles?saved=1&amp;limit=25"

curl -H "X-Auth-Token: fmm_your_token" \
  "{currentOrigin}/api/search?q=sqlite&amp;sort=recent"</code
      ></pre>
  </section>
</div>
