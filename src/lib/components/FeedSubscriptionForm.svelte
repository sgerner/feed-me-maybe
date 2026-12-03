<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { redirectToLoginOnUnauthorized } from '#lib/client/auth.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import { createFocusGuard } from '#lib/utils/focus.ts';
  import {
    formatDisplaySiteUrl,
    formatPreviewPostDate,
    formatWeeklyPostRate,
    type FeedPreviewCandidate,
    type FeedPreviewFormat,
    type FeedPreviewResponse,
  } from '#lib/feed-preview.ts';

  export type DiscoveredCandidateOption = FeedPreviewCandidate;

  export type FeedSubscriptionSuccessMeta = {
    feeds: Array<Record<string, unknown>>;
    addAnother: boolean;
  };

  let {
    idPrefix = 'feed',
    categories = [],
    submitLabel = 'Add feed',
    submittingLabel = 'Adding feed...',
    previewLabel = 'Preview feed',
    previewingLabel = 'Checking feed...',
    allowAddAnother = false,
    initialPreviewCandidates = [],
    initialPreviewUrl = '',
    disabled = false,
    onCancel,
    onBusyChange,
    onSuccess,
  }: {
    idPrefix?: string;
    categories?: string[];
    submitLabel?: string;
    submittingLabel?: string;
    previewLabel?: string;
    previewingLabel?: string;
    allowAddAnother?: boolean;
    initialPreviewCandidates?: FeedPreviewCandidate[];
    initialPreviewUrl?: string;
    disabled?: boolean;
    onCancel?: () => void;
    onBusyChange?: (busy: boolean) => void;
    onSuccess?: (
      feed: Record<string, unknown>,
      meta: FeedSubscriptionSuccessMeta,
    ) => void | Promise<void>;
  } = $props();

  function buildInitialSelectedUrls(
    previewCandidates: FeedPreviewCandidate[],
  ): string[] {
    if (previewCandidates.length === 0) return [];
    if (previewCandidates.length === 1) {
      return previewCandidates[0].alreadySubscribed
        ? []
        : [previewCandidates[0].url];
    }
    const firstUnsubscribed = previewCandidates.find(
      (candidate) => !candidate.alreadySubscribed,
    );
    return firstUnsubscribed ? [firstUnsubscribed.url] : [];
  }

  const seededUrl = untrack(() => initialPreviewUrl);
  const seededCandidates = untrack(() => initialPreviewCandidates);

  let feedUrl = $state(seededUrl);
  let feedTitle = $state('');
  let feedCategory = $state('');
  let fetchFullText = $state(false);
  let cssSelector = $state('');
  let removeSelector = $state('');
  let advancedOpen = $state(false);
  let loading = $state(false);
  let feedError = $state('');
  let feedUrlInvalid = $state(false);
  let cssSelectorInvalid = $state(false);
  let removeSelectorInvalid = $state(false);
  let candidates = $state<FeedPreviewCandidate[]>(seededCandidates);
  let selectedCandidateUrls = $state<string[]>(
    buildInitialSelectedUrls(seededCandidates),
  );
  let submittedSiteUrl = $state(seededUrl);
  let addAnother = $state(false);
  let sessionAddedCount = $state(0);
  let urlInputEl = $state<HTMLInputElement | null>(null);
  let cssSelectorInputEl = $state<HTMLInputElement | null>(null);
  let removeSelectorInputEl = $state<HTMLInputElement | null>(null);
  let previewContainerEl = $state<HTMLElement | null>(null);

  const isPreviewing = $derived(candidates.length > 0);
  const isMultiStream = $derived(candidates.length > 1);
  const singleCandidate = $derived(
    candidates.length === 1 ? candidates[0] : null,
  );
  const selectedSet = $derived(new Set(selectedCandidateUrls));
  const selectedCount = $derived(
    isMultiStream
      ? selectedCandidateUrls.length
      : singleCandidate && !singleCandidate.alreadySubscribed
        ? 1
        : 0,
  );
  const selectedPrimaryCandidate = $derived(
    isMultiStream
      ? (candidates.find((candidate) => selectedSet.has(candidate.url)) ??
          candidates[0] ??
          null)
      : singleCandidate,
  );
  const customTitleDisabled = $derived(
    formDisabledHelper(loading, disabled) ||
      (isMultiStream && selectedCount > 1),
  );
  const formDisabled = $derived(loading || disabled);
  const hasExtractionOverrides = $derived(
    fetchFullText ||
      cssSelector.trim().length > 0 ||
      removeSelector.trim().length > 0,
  );
  const uniqueCategories = $derived(
    Array.from(
      new Set(
        categories
          .map((category) => category.trim())
          .filter((category) => category.length > 0),
      ),
    ).sort((left, right) => left.localeCompare(right)),
  );

  const confirmButtonLabel = $derived.by(() => {
    if (!isPreviewing) return previewLabel;
    if (!isMultiStream && singleCandidate?.alreadySubscribed) {
      return 'Already subscribed';
    }
    if (isMultiStream && selectedCount > 1) {
      return `Subscribe (${selectedCount})`;
    }
    return submitLabel;
  });

  function formDisabledHelper(isBusy: boolean, isDisabled: boolean): boolean {
    return isBusy || isDisabled;
  }

  function setBusy(nextBusy: boolean) {
    loading = nextBusy;
    onBusyChange?.(nextBusy);
  }

  function formatBadgeLabel(format: FeedPreviewFormat | undefined): string {
    if (format === 'atom') return 'Atom';
    if (format === 'json') return 'JSON';
    if (format === 'reddit') return 'Reddit';
    return 'RSS';
  }

  function formatLatestPostSummary(candidate: FeedPreviewCandidate): string {
    if (candidate.latestPostAt !== null) {
      return `Latest: ${formatPreviewPostDate(candidate.latestPostAt)}`;
    }
    if (candidate.totalItems === 0) {
      return 'Latest: No posts';
    }
    return 'Latest: No dates';
  }

  function formatDormantReason(candidate: FeedPreviewCandidate): string {
    if (candidate.totalItems === 0) {
      return 'Dormant source — no published posts found in this feed.';
    }
    return `Dormant source — 0 posts in the last 30 days (latest ${formatPreviewPostDate(candidate.latestPostAt)}).`;
  }

  function toggleCandidateSelection(url: string, checked: boolean) {
    feedError = '';
    if (checked) {
      if (!selectedCandidateUrls.includes(url)) {
        selectedCandidateUrls = [...selectedCandidateUrls, url];
      }
    } else {
      selectedCandidateUrls = selectedCandidateUrls.filter(
        (entry) => entry !== url,
      );
    }
  }

  async function handleChangeUrl() {
    candidates = [];
    selectedCandidateUrls = [];
    submittedSiteUrl = '';
    feedError = '';
    feedUrlInvalid = false;
    await tick();
    urlInputEl?.focus();
  }

  async function handleCancelAction() {
    if (onCancel) {
      onCancel();
      return;
    }
    feedUrl = '';
    feedTitle = '';
    fetchFullText = false;
    cssSelector = '';
    removeSelector = '';
    advancedOpen = false;
    cssSelectorInvalid = false;
    removeSelectorInvalid = false;
    candidates = [];
    selectedCandidateUrls = [];
    submittedSiteUrl = '';
    feedError = '';
    feedUrlInvalid = false;
    await tick();
    urlInputEl?.focus();
  }

  async function requestFeedPreview(targetUrl: string) {
    const focusGuard = createFocusGuard();
    setBusy(true);
    feedError = '';
    feedUrlInvalid = false;
    cssSelectorInvalid = false;
    removeSelectorInvalid = false;

    try {
      const response = await fetchWithCsrf('/api/feeds/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: targetUrl }),
      });

      if (response.status === 401) {
        await redirectToLoginOnUnauthorized();
        return;
      }

      const payload = (await response.json().catch(() => null)) as
        | (Partial<FeedPreviewResponse> & {
            error?: string;
            field?: string;
          })
        | null;

      if (!response.ok) {
        feedError = payload?.error || 'Failed to preview feed';
        feedUrlInvalid = payload?.field === 'url';
        setBusy(false);
        await tick();
        focusGuard.retain(() => urlInputEl);
        return;
      }

      const previewCandidates = Array.isArray(payload?.candidates)
        ? payload.candidates
        : [];
      if (previewCandidates.length === 0) {
        feedError = 'No readable feeds were found at this URL';
        feedUrlInvalid = true;
        setBusy(false);
        await tick();
        focusGuard.retain(() => urlInputEl);
        return;
      }

      candidates = previewCandidates;
      submittedSiteUrl = payload?.requestedUrl || targetUrl;
      selectedCandidateUrls = buildInitialSelectedUrls(previewCandidates);
      setBusy(false);
      await tick();

      const focusTarget =
        previewContainerEl?.querySelector<HTMLInputElement>(
          'input[type="checkbox"]:not(:disabled)',
        ) ??
        previewContainerEl?.querySelector<HTMLButtonElement>(
          'button:not(:disabled)',
        );
      focusTarget?.focus();
    } catch {
      feedError =
        'Failed to preview feed. Check your connection and try again.';
      setBusy(false);
      await tick();
      focusGuard.retain(() => urlInputEl);
    } finally {
      if (loading) setBusy(false);
    }
  }

  async function confirmSubscription() {
    if (selectedCount === 0 || formDisabled) return;

    const targetUrls = isMultiStream
      ? selectedCandidateUrls
      : singleCandidate
        ? [singleCandidate.url]
        : [];
    if (targetUrls.length === 0) return;

    const focusGuard = createFocusGuard();
    setBusy(true);
    feedError = '';
    feedUrlInvalid = false;
    cssSelectorInvalid = false;
    removeSelectorInvalid = false;

    try {
      const extractionFields = {
        fetch_full_text: fetchFullText,
        css_selector: cssSelector.trim(),
        remove_selector: removeSelector.trim(),
      };
      const requestBody =
        targetUrls.length === 1
          ? {
              url: targetUrls[0],
              title: feedTitle.trim(),
              category: feedCategory.trim(),
              ...extractionFields,
            }
          : {
              urls: targetUrls,
              category: feedCategory.trim(),
              ...extractionFields,
            };

      const response = await fetchWithCsrf('/api/feeds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      });

      if (response.status === 401) {
        await redirectToLoginOnUnauthorized();
        return;
      }

      const payload = (await response.json().catch(() => null)) as {
        error?: string;
        field?: string;
        feed?: Record<string, unknown>;
        feeds?: Array<Record<string, unknown>>;
      } | null;

      if (!response.ok) {
        feedError = payload?.error || 'Failed to add feed';
        cssSelectorInvalid = payload?.field === 'css_selector';
        removeSelectorInvalid = payload?.field === 'remove_selector';
        if (cssSelectorInvalid || removeSelectorInvalid) {
          advancedOpen = true;
        }
        setBusy(false);
        await tick();
        if (cssSelectorInvalid) {
          cssSelectorInputEl?.focus();
        } else if (removeSelectorInvalid) {
          removeSelectorInputEl?.focus();
        } else {
          focusGuard.retain(() => urlInputEl);
        }
        return;
      }

      const createdFeeds = Array.isArray(payload?.feeds)
        ? payload.feeds
        : payload?.feed
          ? [payload.feed]
          : [];
      const keepOpen = Boolean(allowAddAnother && addAnother);

      feedUrl = '';
      feedTitle = '';
      feedCategory = '';
      fetchFullText = false;
      cssSelector = '';
      removeSelector = '';
      advancedOpen = false;
      cssSelectorInvalid = false;
      removeSelectorInvalid = false;
      candidates = [];
      selectedCandidateUrls = [];
      submittedSiteUrl = '';
      if (keepOpen) {
        sessionAddedCount += Math.max(1, createdFeeds.length);
      }
      setBusy(false);
      await onSuccess?.(createdFeeds[0] ?? {}, {
        feeds: createdFeeds,
        addAnother: keepOpen,
      });
      if (keepOpen) {
        await tick();
        urlInputEl?.focus();
      }
    } catch {
      feedError = 'Failed to add feed. Check your connection and try again.';
      setBusy(false);
      await tick();
      focusGuard.retain(() => urlInputEl);
    } finally {
      if (loading) setBusy(false);
    }
  }

  async function handleSubmit(event: Event) {
    event.preventDefault();
    if (formDisabled) return;

    if (!isPreviewing) {
      const targetUrl = feedUrl.trim();
      if (!targetUrl) return;
      await requestFeedPreview(targetUrl);
      return;
    }

    await confirmSubscription();
  }
</script>

{#snippet candidateDetails(candidate: FeedPreviewCandidate)}
  <div
    class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-surface-200"
  >
    <span class="font-medium text-primary-300">
      {formatWeeklyPostRate(candidate)}
    </span>
    <span class="text-surface-500" aria-hidden="true">·</span>
    <span class="text-surface-300">
      {formatLatestPostSummary(candidate)}
    </span>
  </div>

  {#if candidate.isDormant}
    <div
      role="status"
      class="mt-2 flex items-start gap-2 rounded-sm border border-warning-500/35 bg-warning-500/12 px-2.5 py-2 text-xs text-warning-200"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        class="mt-0.5 shrink-0"
        aria-hidden="true"
      >
        <path
          d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"
        />
        <path d="M12 9v4" />
        <path d="M12 17h.01" />
      </svg>
      <span>{formatDormantReason(candidate)}</span>
    </div>
  {/if}

  {#if candidate.description}
    <p class="mt-2 line-clamp-2 text-xs leading-relaxed text-surface-300">
      {candidate.description}
    </p>
  {/if}

  {#if candidate.siteUrl}
    <div class="mt-1.5 flex items-center gap-1.5 text-xs">
      <span class="text-surface-400">Site:</span>
      <a
        href={candidate.siteUrl}
        target="_blank"
        rel="noopener noreferrer"
        class="inline-flex min-w-0 items-center gap-1 truncate text-primary-300 underline decoration-primary-400/40 underline-offset-2 hover:text-primary-200"
      >
        <span class="truncate">{formatDisplaySiteUrl(candidate.siteUrl)}</span>
        <span class="sr-only">(opens in new tab)</span>
      </a>
    </div>
  {/if}

  {#if candidate.sampleItems.length > 0}
    <div class="mt-2.5 border-t border-white/10 pt-2">
      <p
        class="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-surface-400"
      >
        Recent headlines ({candidate.sampleItems.length})
      </p>
      <ul class="space-y-1">
        {#each candidate.sampleItems as item, itemIdx (`${candidate.url}-${itemIdx}`)}
          <li class="flex items-baseline justify-between gap-2 text-xs">
            {#if item.url}
              <a
                href={item.url}
                target="_blank"
                rel="noopener noreferrer"
                class="min-w-0 flex-1 truncate text-surface-100 hover:text-primary-300 hover:underline"
                title={item.title}
              >
                {item.title}
              </a>
            {:else}
              <span
                class="min-w-0 flex-1 truncate text-surface-100"
                title={item.title}
              >
                {item.title}
              </span>
            {/if}
            {#if item.publishedAt !== null}
              <span class="shrink-0 text-[11px] text-surface-400">
                {formatPreviewPostDate(item.publishedAt)}
              </span>
            {/if}
          </li>
        {/each}
      </ul>
    </div>
  {/if}
{/snippet}

<form
  class="space-y-4"
  aria-describedby={feedError && !feedUrlInvalid
    ? `${idPrefix}-error`
    : undefined}
  onsubmit={handleSubmit}
>
  {#if allowAddAnother && sessionAddedCount > 0 && !isPreviewing}
    <p
      role="status"
      class="rounded-sm border border-success-500/25 bg-success-500/10 px-3 py-2 text-xs text-success-300"
    >
      Added {sessionAddedCount} feed{sessionAddedCount === 1 ? '' : 's'} in this session.
      Enter another URL below or close when finished.
    </p>
  {/if}

  {#if isPreviewing}
    <section
      bind:this={previewContainerEl}
      aria-labelledby="{idPrefix}-preview-heading"
      class="space-y-3"
    >
      <div
        class="flex items-start justify-between gap-3 rounded-sm border border-white/10 bg-white/5 px-3 py-2.5 text-xs text-surface-200"
      >
        <div class="min-w-0">
          <h2
            id="{idPrefix}-preview-heading"
            class="text-xs font-semibold text-surface-100"
          >
            {#if isMultiStream}
              Multiple feeds found ({candidates.length})
            {:else}
              Feed preview
            {/if}
          </h2>
          <p class="mt-0.5 truncate text-surface-300" title={submittedSiteUrl}>
            {submittedSiteUrl}
          </p>
        </div>
        <button
          type="button"
          class="shrink-0 text-xs font-medium text-primary-300 underline underline-offset-2 hover:text-primary-200"
          onclick={handleChangeUrl}
          disabled={formDisabled}
        >
          Change URL
        </button>
      </div>

      {#if isMultiStream}
        <fieldset class="space-y-2" disabled={formDisabled}>
          <legend
            class="mb-1 flex w-full items-center justify-between text-xs font-medium text-surface-200"
          >
            <span>Select streams to follow</span>
            <span class="text-surface-400">{selectedCount} selected</span>
          </legend>
          <div class="max-h-72 space-y-2.5 overflow-y-auto pr-1">
            {#each candidates as candidate, index (candidate.url)}
              {@const isSelected = selectedSet.has(candidate.url)}
              {@const checkboxId = `${idPrefix}-candidate-${index}`}
              <div
                class="rounded-sm border p-3 transition {candidate.alreadySubscribed
                  ? 'border-white/10 bg-white/[0.03]'
                  : isSelected
                    ? 'border-primary-400/60 bg-primary-500/12'
                    : 'border-white/10 bg-white/5 hover:border-white/25'}"
              >
                <div class="flex items-start gap-2.5">
                  <input
                    id={checkboxId}
                    type="checkbox"
                    checked={isSelected && !candidate.alreadySubscribed}
                    onchange={(event) =>
                      toggleCandidateSelection(
                        candidate.url,
                        (event.currentTarget as HTMLInputElement).checked,
                      )}
                    class="mt-0.5 shrink-0 accent-primary-500"
                    disabled={formDisabled || candidate.alreadySubscribed}
                  />
                  <div class="min-w-0 flex-1">
                    <label
                      for={checkboxId}
                      class="flex flex-wrap items-center gap-1.5 {candidate.alreadySubscribed
                        ? 'cursor-default'
                        : 'cursor-pointer'}"
                    >
                      <span class="text-sm font-medium text-surface-100">
                        {candidate.title}
                      </span>
                      <span
                        class="rounded-sm bg-white/10 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-surface-200"
                      >
                        {formatBadgeLabel(candidate.format ?? candidate.type)}
                      </span>
                      {#if candidate.alreadySubscribed}
                        <span
                          class="rounded-sm bg-warning-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-warning-300"
                        >
                          Subscribed
                        </span>
                      {:else}
                        <span
                          class="rounded-sm bg-white/8 px-1.5 py-0.5 text-[10px] font-medium text-surface-300"
                        >
                          Not subscribed
                        </span>
                      {/if}
                    </label>
                    <p
                      class="mt-0.5 truncate text-[11px] text-surface-400"
                      title={candidate.url}
                    >
                      {candidate.url}
                    </p>
                    {@render candidateDetails(candidate)}
                  </div>
                </div>
              </div>
            {/each}
          </div>
        </fieldset>
      {:else if singleCandidate}
        <div class="rounded-sm border border-white/12 bg-white/5 p-3.5">
          <div class="flex flex-wrap items-center gap-1.5">
            <h3 class="text-sm font-semibold text-surface-100">
              {singleCandidate.title}
            </h3>
            <span
              class="rounded-sm bg-white/10 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-surface-200"
            >
              {formatBadgeLabel(singleCandidate.format ?? singleCandidate.type)}
            </span>
            {#if singleCandidate.alreadySubscribed}
              <span
                class="rounded-sm bg-warning-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-warning-300"
              >
                Subscribed
              </span>
            {:else}
              <span
                class="rounded-sm bg-success-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-success-300"
              >
                Not subscribed
              </span>
            {/if}
          </div>
          <p
            class="mt-0.5 truncate text-[11px] text-surface-400"
            title={singleCandidate.url}
          >
            {singleCandidate.url}
          </p>
          {@render candidateDetails(singleCandidate)}
        </div>
      {/if}
    </section>
  {:else}
    <label class="label block">
      <span class="mb-1 block text-sm font-medium text-surface-200"
        >Feed URL</span
      >
      <input
        bind:this={urlInputEl}
        id="{idPrefix}-url"
        name="feedUrl"
        type="url"
        bind:value={feedUrl}
        oninput={() => {
          feedError = '';
          feedUrlInvalid = false;
        }}
        placeholder="https://example.com/feed.xml"
        autocomplete="url"
        class="input glass-input w-full"
        aria-invalid={feedUrlInvalid ? 'true' : undefined}
        aria-describedby={feedUrlInvalid
          ? `${idPrefix}-url-help ${idPrefix}-error`
          : `${idPrefix}-url-help`}
        required
        disabled={formDisabled}
      />
      <span
        id="{idPrefix}-url-help"
        class="mt-1 block text-xs text-surface-300"
      >
        RSS, Atom, JSON Feed, website, or Reddit URLs work too.
      </span>
    </label>
  {/if}

  <div
    class={isPreviewing ? 'grid grid-cols-1 gap-3 sm:grid-cols-2' : 'space-y-4'}
  >
    <label class="label block">
      <span class="mb-1 block text-sm font-medium text-surface-200">
        Feed title <span class="font-normal text-surface-300">(optional)</span>
      </span>
      <input
        id="{idPrefix}-title"
        name="feedTitle"
        type="text"
        bind:value={feedTitle}
        placeholder={isMultiStream && selectedCount > 1
          ? 'Keep each stream title'
          : isPreviewing && selectedPrimaryCandidate?.title
            ? selectedPrimaryCandidate.title
            : "Use the feed's title"}
        autocomplete="off"
        class="input glass-input w-full"
        disabled={customTitleDisabled}
      />
    </label>

    <label class="label block">
      <span class="mb-1 block text-sm font-medium text-surface-200">
        Category <span class="font-normal text-surface-300">(optional)</span>
      </span>
      <input
        id="{idPrefix}-category"
        name="feedCategory"
        type="text"
        bind:value={feedCategory}
        placeholder="e.g. Tech, News, Releases"
        list="{idPrefix}-categories"
        autocomplete="off"
        class="input glass-input w-full"
        disabled={formDisabled}
      />
    </label>
  </div>

  <datalist id="{idPrefix}-categories">
    {#each uniqueCategories as category (category)}
      <option value={category}></option>
    {/each}
  </datalist>

  <div class="rounded-sm border border-white/10 bg-white/[0.03]">
    <button
      type="button"
      class="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-sm font-medium text-surface-200 transition hover:text-surface-100"
      aria-expanded={advancedOpen}
      aria-controls={advancedOpen
        ? `${idPrefix}-extraction-options`
        : undefined}
      onclick={() => {
        advancedOpen = !advancedOpen;
      }}
      disabled={formDisabled}
    >
      <span class="flex items-center gap-2">
        <span>Full-text &amp; extraction options</span>
        {#if hasExtractionOverrides}
          <span
            class="rounded-sm bg-primary-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-primary-300"
          >
            Configured
          </span>
        {/if}
      </span>
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        class="shrink-0 text-surface-300 transition-transform {advancedOpen
          ? 'rotate-180'
          : ''}"
        aria-hidden="true"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </button>

    {#if advancedOpen}
      <div
        id="{idPrefix}-extraction-options"
        class="space-y-3 border-t border-white/10 px-3 py-3"
      >
        <div class="space-y-1">
          <label class="flex cursor-pointer items-center gap-2.5">
            <input
              id="{idPrefix}-fetch-full-text"
              name="fetchFullText"
              type="checkbox"
              bind:checked={fetchFullText}
              class="checkbox"
              disabled={formDisabled}
            />
            <span class="text-sm font-medium text-surface-100">
              Fetch full text automatically
            </span>
          </label>
          <p class="pl-6 text-xs text-surface-300">
            Queue publisher full-text extraction for unread articles from the
            initial subscription batch onward.
          </p>
        </div>

        <label class="label block">
          <span class="mb-1 block text-xs font-medium text-surface-200">
            Article CSS selector
            <span class="font-normal text-surface-300">(optional)</span>
          </span>
          <input
            bind:this={cssSelectorInputEl}
            id="{idPrefix}-css-selector"
            name="cssSelector"
            type="text"
            bind:value={cssSelector}
            oninput={() => {
              feedError = '';
              cssSelectorInvalid = false;
            }}
            placeholder="e.g. article .post-body, [itemprop=&quot;articleBody&quot;]"
            autocomplete="off"
            class="input glass-input w-full font-mono text-xs"
            aria-invalid={cssSelectorInvalid ? 'true' : undefined}
            disabled={formDisabled}
          />
          <span class="mt-1 block text-xs text-surface-300">
            Included elements tried before Readability fallback.
          </span>
        </label>

        <label class="label block">
          <span class="mb-1 block text-xs font-medium text-surface-200">
            Remove elements selector
            <span class="font-normal text-surface-300">(optional)</span>
          </span>
          <input
            bind:this={removeSelectorInputEl}
            id="{idPrefix}-remove-selector"
            name="removeSelector"
            type="text"
            bind:value={removeSelector}
            oninput={() => {
              feedError = '';
              removeSelectorInvalid = false;
            }}
            placeholder="e.g. .ads, #sidebar, .newsletter-signup"
            autocomplete="off"
            class="input glass-input w-full font-mono text-xs"
            aria-invalid={removeSelectorInvalid ? 'true' : undefined}
            disabled={formDisabled}
          />
          <span class="mt-1 block text-xs text-surface-300">
            Stripped from extracted HTML before sanitization in both selector
            and Readability modes.
          </span>
        </label>
      </div>
    {/if}
  </div>

  {#if allowAddAnother}
    <label
      class="flex cursor-pointer items-center gap-2.5 text-xs text-surface-200"
    >
      <input
        id="{idPrefix}-add-another"
        type="checkbox"
        bind:checked={addAnother}
        class="accent-primary-500"
        disabled={formDisabled}
      />
      <span>Add another feed after subscribing</span>
    </label>
  {/if}

  {#if feedError}
    <div
      id="{idPrefix}-error"
      class="flex items-center gap-2 px-3 py-2 text-sm"
      role="alert"
      style="background: color-mix(in oklch, var(--color-error-500) 10%, transparent); color: var(--color-error-300); border: 1px solid color-mix(in oklch, var(--color-error-500) 20%, transparent); border-radius: 2px;"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        class="shrink-0"
        aria-hidden="true"
        ><circle cx="12" cy="12" r="10" /><line
          x1="12"
          y1="8"
          x2="12"
          y2="12"
        /><line x1="12" y1="16" x2="12.01" y2="16" /></svg
      >
      <span>{feedError}</span>
    </div>
  {/if}

  <div
    class={onCancel || isPreviewing ? 'flex justify-end gap-3 pt-2' : 'flex'}
  >
    {#if onCancel || isPreviewing}
      <button
        type="button"
        class="btn preset-tonal min-h-11"
        onclick={handleCancelAction}
        disabled={formDisabled}
      >
        {!isPreviewing && sessionAddedCount > 0 ? 'Done' : 'Cancel'}
      </button>
    {/if}
    <SpinnerButton
      type="submit"
      class={onCancel || isPreviewing ? '' : 'w-full'}
      busy={loading}
      disabled={formDisabled ||
        (isPreviewing ? selectedCount === 0 : !feedUrl.trim())}
      label={confirmButtonLabel}
      busyLabel={isPreviewing ? submittingLabel : previewingLabel}
    />
  </div>
</form>
