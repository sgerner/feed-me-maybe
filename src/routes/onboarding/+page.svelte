<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { tick, untrack } from 'svelte';
  import { fly } from 'svelte/transition';
  import { themeStore } from '#lib/stores/theme.svelte.ts';
  import { redirectToLoginOnUnauthorized } from '#lib/client/auth.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import type { OpmlImportPreviewState } from '#lib/client/opml-import.ts';
  import FeedSubscriptionForm, {
    type FeedSubscriptionSuccessMeta,
  } from '#lib/components/FeedSubscriptionForm.svelte';
  import OpmlImportPreviewModal from '#lib/components/OpmlImportPreviewModal.svelte';
  import OpmlImportSummary from '#lib/components/OpmlImportSummary.svelte';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import {
    importOpmlUrl,
    openOpmlImportPicker,
    reconcileOpmlOfflineCache,
    type OpmlImportResult,
  } from '#lib/feeds.ts';
  import {
    createFocusGuard,
    findElementById,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
    runWithFocusHandoff,
  } from '#lib/utils/focus.ts';

  type AddedOnboardingFeed = {
    id: string;
    title: string;
    url?: string;
    category?: string;
  };

  function seedAddedFeedsFromPageData(
    rawFeeds: unknown,
  ): AddedOnboardingFeed[] {
    if (!Array.isArray(rawFeeds)) return [];
    const seeded: AddedOnboardingFeed[] = [];
    for (const item of rawFeeds) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const id = typeof record.id === 'string' ? record.id : '';
      const title = typeof record.title === 'string' ? record.title.trim() : '';
      const url = typeof record.url === 'string' ? record.url : undefined;
      const category =
        typeof record.category === 'string' && record.category.trim()
          ? record.category.trim()
          : undefined;
      if (!id && !title && !url) continue;
      seeded.push({
        id: id || url || title,
        title: title || url || 'Untitled feed',
        ...(url ? { url } : {}),
        ...(category ? { category } : {}),
      });
    }
    return seeded;
  }
  let step = $state(1);
  const totalSteps = 2;
  let submittingFeed = $state(false);
  let finishingSetup = $state(false);
  let importing = $state(false);
  let opmlError = $state('');
  let feedImportResult = $state<OpmlImportResult | null>(null);
  let feedImportErrorsOpen = $state(false);
  let setupError = $state('');
  let addedFeeds = $state<AddedOnboardingFeed[]>(
    seedAddedFeedsFromPageData(page.data.feeds),
  );

  $effect(() => {
    if (Array.isArray(page.data.feeds) && page.data.feeds.length > 0) {
      syncAddedFeedsFromServerRows(
        page.data.feeds as Array<Record<string, unknown>>,
      );
    }
  });
  let importedFeedCount = $state(0);
  let showRemoteOpml = $state(false);
  let remoteOpmlUrl = $state('');
  let remoteOpmlInputEl = $state<HTMLInputElement | null>(null);
  let remoteOpmlSubmitEl = $state<HTMLButtonElement | null>(null);
  let importOpmlButtonEl = $state<HTMLButtonElement | null>(null);
  let importFromUrlButtonEl = $state<HTMLButtonElement | null>(null);
  let continueButtonEl = $state<HTMLButtonElement | null>(null);
  let skipButtonEl = $state<HTMLButtonElement | null>(null);
  let backButtonEl = $state<HTMLButtonElement | null>(null);
  let startReadingButtonEl = $state<HTMLButtonElement | null>(null);
  let configureAiButtonEl = $state<HTMLButtonElement | null>(null);

  const stepOneBusy = $derived(submittingFeed || importing);

  const onboardingCategories = $derived.by<string[]>(() => {
    const base = Array.isArray(page.data.feedCategories)
      ? (page.data.feedCategories as string[])
      : [];
    const fromAdded = addedFeeds
      .map((feed) => feed.category || '')
      .filter((category) => category.length > 0);
    return Array.from(new Set([...base, ...fromAdded])).sort((left, right) =>
      left.localeCompare(right),
    );
  });
  const hasAddedFeeds = $derived(
    addedFeeds.length > 0 || importedFeedCount > 0,
  );

  async function finishFeeds(preserveImportStatus = false) {
    await runWithFocusHandoff(
      () => {
        step = 2;
        showRemoteOpml = false;
        opmlError = '';
        setupError = '';
        if (!preserveImportStatus) {
          feedImportResult = null;
          feedImportErrorsOpen = false;
        }
      },
      [() => startReadingButtonEl, () => backButtonEl],
      { flush: tick },
    );
  }

  async function returnToFeedsStep() {
    if (finishingSetup) return;
    await runWithFocusHandoff(
      () => {
        step = 1;
        setupError = '';
      },
      [
        () => findElementById('onboarding-feed-url'),
        () => continueButtonEl,
        () => importOpmlButtonEl,
        () => skipButtonEl,
      ],
      { flush: tick },
    );
  }

  function recordAddedFeeds(
    primaryFeed: Record<string, unknown>,
    meta?: FeedSubscriptionSuccessMeta,
  ) {
    const incoming =
      meta?.feeds && meta.feeds.length > 0 ? meta.feeds : [primaryFeed];
    const nextList = [...addedFeeds];

    for (const entry of incoming) {
      if (!entry || typeof entry !== 'object') continue;
      const id = typeof entry.id === 'string' ? entry.id : '';
      const url = typeof entry.url === 'string' ? entry.url : '';
      const title =
        typeof entry.title === 'string' && entry.title.trim()
          ? entry.title.trim()
          : url || 'Untitled feed';
      const category =
        typeof entry.category === 'string' && entry.category.trim()
          ? entry.category.trim()
          : undefined;
      const key = id || url || title;
      if (!key) continue;

      const alreadyTracked = nextList.some(
        (existing) =>
          existing.id === key || (url.length > 0 && existing.url === url),
      );
      if (!alreadyTracked) {
        nextList.push({
          id: key,
          title,
          ...(url ? { url } : {}),
          ...(category ? { category } : {}),
        });
      }
    }

    addedFeeds = nextList;
    opmlError = '';
  }

  function syncAddedFeedsFromServerRows(
    serverFeeds: Array<Record<string, unknown>>,
  ) {
    const parsedServer = seedAddedFeedsFromPageData(serverFeeds);
    if (parsedServer.length === 0) return;

    const currentFeeds = untrack(() => addedFeeds);
    const matchedServer = Array.from(
      { length: parsedServer.length },
      () => false,
    );
    const reconciled: AddedOnboardingFeed[] = [];

    for (const existing of currentFeeds) {
      const matchIndex = parsedServer.findIndex(
        (candidate, idx) =>
          !matchedServer[idx] &&
          (candidate.id === existing.id ||
            (Boolean(existing.url) &&
              Boolean(candidate.url) &&
              candidate.url === existing.url)),
      );
      if (matchIndex >= 0) {
        matchedServer[matchIndex] = true;
        reconciled.push(parsedServer[matchIndex]);
      } else {
        reconciled.push(existing);
      }
    }

    for (let idx = 0; idx < parsedServer.length; idx += 1) {
      if (!matchedServer[idx]) {
        reconciled.push(parsedServer[idx]);
      }
    }

    const unchanged =
      reconciled.length === currentFeeds.length &&
      reconciled.every(
        (item, index) =>
          item.id === currentFeeds[index]?.id &&
          item.title === currentFeeds[index]?.title &&
          item.url === currentFeeds[index]?.url &&
          item.category === currentFeeds[index]?.category,
      );
    if (!unchanged) {
      addedFeeds = reconciled;
    }
  }

  async function refreshAddedFeedsFromServer() {
    try {
      const response = await fetch('/api/feeds');
      if (!response.ok) return;
      const payload = (await response.json()) as {
        feeds?: Array<Record<string, unknown>>;
      };
      if (Array.isArray(payload.feeds) && payload.feeds.length > 0) {
        syncAddedFeedsFromServerRows(payload.feeds);
      }
    } catch {
      // Keep client-side list if background refresh fails
    }
  }
  let opmlPreview = $state<OpmlImportPreviewState | null>(null);
  let opmlPreviewBusy = $state(false);

  function buildOnboardingOpmlOptions(
    triggerTarget: () => HTMLElement | null,
    clearUrlOnCleanSuccess = false,
  ) {
    return {
      isBusy: () => stepOneBusy,
      setBusy: (busy: boolean) => {
        importing = busy;
      },
      trigger: triggerTarget,
      fallbackFocus: [
        () => startReadingButtonEl,
        () => continueButtonEl,
        () => findElementById('onboarding-feed-url'),
      ],
      onStart: () => {
        opmlError = '';
        feedImportResult = null;
        feedImportErrorsOpen = false;
      },
      onPreview: (
        preview: OpmlImportPreviewState['preview'],
        confirmImport: OpmlImportPreviewState['confirm'],
        cancelImport: OpmlImportPreviewState['cancel'],
        source: { kind: 'file' | 'url' | 'list' | 'blogroll'; label: string },
      ) => {
        opmlPreview = {
          preview,
          sourceLabel: source.label,
          confirm: async (selectedFeedUrls) => {
            opmlPreviewBusy = true;
            try {
              await confirmImport(selectedFeedUrls);
            } finally {
              opmlPreviewBusy = false;
              opmlPreview = null;
            }
          },
          cancel: () => {
            opmlPreviewBusy = false;
            opmlPreview = null;
            cancelImport();
          },
        };
      },
      onHttpError: (message?: string) => {
        opmlPreviewBusy = false;
        opmlPreview = null;
        opmlError = message || 'Failed to import OPML';
      },
      onNetworkError: () => {
        opmlPreviewBusy = false;
        opmlPreview = null;
        opmlError = 'Connection error';
      },
      onSuccess: async (result: OpmlImportResult) => {
        opmlPreviewBusy = false;
        opmlPreview = null;
        feedImportResult = result;
        const changedCount = result.added + result.updated;
        feedImportErrorsOpen = changedCount === 0 && result.errors.length > 0;
        if (clearUrlOnCleanSuccess && result.errors.length === 0) {
          remoteOpmlUrl = '';
        }

        if (changedCount > 0 || result.imported > 0) {
          importedFeedCount += Math.max(changedCount, result.imported);
          await reconcileOpmlOfflineCache(
            String(page.data.userId || 'admin'),
            result,
          );
          await refreshAddedFeedsFromServer();
          await finishFeeds(true);
        } else if (result.unchanged > 0) {
          await refreshAddedFeedsFromServer();
        }
      },
    };
  }

  function importOpml() {
    openOpmlImportPicker(buildOnboardingOpmlOptions(() => importOpmlButtonEl));
  }

  async function toggleRemoteOpml() {
    if (stepOneBusy) return;
    if (showRemoteOpml) {
      showRemoteOpml = false;
      return;
    }
    await runWithFocusHandoff(
      () => {
        showRemoteOpml = true;
      },
      [() => remoteOpmlInputEl, () => importFromUrlButtonEl],
      { flush: tick },
    );
  }

  async function importRemoteOpml(event: SubmitEvent) {
    event.preventDefault();
    const trimmed = remoteOpmlUrl.trim();
    if (stepOneBusy || !trimmed) return;
    await importOpmlUrl(
      trimmed,
      buildOnboardingOpmlOptions(
        () => remoteOpmlInputEl ?? remoteOpmlSubmitEl ?? importOpmlButtonEl,
        true,
      ),
    );
  }

  async function finishSetup(
    destination: string,
    trigger?: HTMLButtonElement | null,
  ) {
    if (finishingSetup) return;
    const focusGuard = createFocusGuard(trigger ?? startReadingButtonEl);
    finishingSetup = true;
    setupError = '';
    let navigated = false;

    try {
      const response = await fetchWithCsrf('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'setup_complete', value: 'true' }),
      });
      if (response.status === 401) {
        await redirectToLoginOnUnauthorized();
        return;
      }
      if (!response.ok) throw new Error('Setup could not be saved');
      navigated = true;
      await goto(destination, { refreshAll: true });
    } catch {
      navigated = false;
      setupError = 'Could not finish setup. Please try again.';
    } finally {
      finishingSetup = false;
      if (!navigated && focusGuard.shouldRestore()) {
        await tick();
        focusGuard.retain([
          () => startReadingButtonEl,
          () => configureAiButtonEl,
        ]);
      }
    }
  }
</script>

<svelte:head>
  <title>Get Started · Feed Me Maybe</title>
</svelte:head>

<div class="container mx-auto max-w-lg px-4 py-5 sm:py-8">
  <div class="mb-5 flex items-center justify-between gap-4 sm:mb-6">
    <p
      class="text-xs font-semibold uppercase tracking-[0.2em] text-[var(--fmm-ink-muted)]"
    >
      Set up Feed Me Maybe
    </p>
    <div class="flex items-center gap-3">
      <p class="text-xs text-[var(--fmm-ink-muted)]" aria-live="polite">
        Step {step} of {totalSteps}
      </p>
      <button
        type="button"
        data-color-mode-toggle
        class="inline-flex h-8 w-8 items-center justify-center border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] text-[var(--fmm-ink-secondary)] transition-colors hover:bg-[var(--fmm-surface-hover)] hover:text-[var(--fmm-ink)]"
        onclick={() => themeStore.toggleMode()}
        aria-label={themeStore.resolvedMode === 'dark'
          ? 'Switch to light mode'
          : 'Switch to dark mode'}
        title={themeStore.resolvedMode === 'dark'
          ? 'Switch to light mode'
          : 'Switch to dark mode'}
      >
        {#if themeStore.resolvedMode === 'dark'}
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
            <circle cx="12" cy="12" r="4" />
            <path
              d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l1.41 1.41"
            />
          </svg>
        {:else}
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
            <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
          </svg>
        {/if}
      </button>
    </div>
  </div>

  <ol class="sr-only" aria-label="Setup progress">
    <li aria-current={step === 1 ? 'step' : undefined}>Add feeds</li>
    <li aria-current={step === 2 ? 'step' : undefined}>Start reading</li>
  </ol>

  {#if step === 1}
    <div class="glass-card p-5 sm:p-6 md:p-7" in:fly={{ y: 16, duration: 350 }}>
      <div class="mb-5 flex items-start gap-3.5 sm:gap-4">
        <div
          class="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-none"
          style="background: color-mix(in oklch, var(--color-primary-500) 12%, transparent); color: var(--color-primary-400);"
          aria-hidden="true"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
          >
            <path d="M4 11a9 9 0 0 1 9 9" /><path
              d="M4 4a16 16 0 0 1 16 16"
            /><circle cx="5" cy="19" r="1" />
          </svg>
        </div>
        <div>
          <h1 class="gradient-text text-2xl font-bold">Add your feeds</h1>
          <p class="mt-1.5 text-sm text-[var(--fmm-ink-muted)]">
            Preview and add your favorite sources, or import an existing OPML
            list. Continue whenever you're ready.
          </p>
        </div>
      </div>

      <FeedSubscriptionForm
        idPrefix="onboarding-feed"
        categories={onboardingCategories}
        proxyAvailable={Boolean(page.data.proxyAvailable)}
        compact={true}
        submitLabel="Add feed"
        submittingLabel="Adding feed..."
        disabled={importing}
        onBusyChange={(busy) => {
          submittingFeed = busy;
        }}
        onInspectBlogroll={async (blogrollUrl, trigger) => {
          await importOpmlUrl(
            blogrollUrl,
            buildOnboardingOpmlOptions(() => trigger ?? importOpmlButtonEl),
          );
        }}
        onSuccess={(feed, meta) => {
          recordAddedFeeds(feed, meta);
        }}
      />

      {#if addedFeeds.length > 0}
        <section
          aria-labelledby="onboarding-added-feeds-heading"
          class="mt-5 rounded-none border border-[var(--fmm-success-border)] bg-[var(--fmm-success-bg)] p-3.5"
        >
          <div class="flex items-center justify-between gap-2">
            <h2
              id="onboarding-added-feeds-heading"
              class="text-xs font-semibold uppercase tracking-wider text-[var(--fmm-success-fg)]"
            >
              Added feeds ({addedFeeds.length})
            </h2>
            <span class="text-xs text-[var(--fmm-ink-muted)]">
              Add another above or continue
            </span>
          </div>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <ul
            tabindex="0"
            aria-labelledby="onboarding-added-feeds-heading"
            class="mt-2.5 max-h-40 space-y-1.5 overflow-y-auto rounded-none pr-1"
          >
            {#each addedFeeds as added (added.id)}
              <li
                class="flex items-center justify-between gap-2 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-2.5 py-1.5 text-xs"
              >
                <div class="min-w-0 flex-1">
                  <p class="truncate font-medium text-[var(--fmm-ink)]">
                    {added.title}
                  </p>
                  {#if added.url && added.url !== added.title}
                    <p class="truncate text-[11px] text-[var(--fmm-ink-muted)]">
                      {added.url}
                    </p>
                  {/if}
                </div>
                {#if added.category}
                  <span
                    class="shrink-0 rounded-none bg-[var(--fmm-surface-hover)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--fmm-ink-secondary)]"
                  >
                    {added.category}
                  </span>
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {/if}

      <div class="mt-5 space-y-3 border-t border-[var(--fmm-rule)] pt-5">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex flex-wrap items-center gap-3">
            <button
              bind:this={importOpmlButtonEl}
              type="button"
              class="action-btn min-h-11 shrink-0 px-4 py-2"
              aria-disabled={stepOneBusy}
              aria-busy={importing}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, stepOneBusy)) return;
                importOpml();
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, stepOneBusy)}
              aria-describedby={opmlError ? 'opml-error' : undefined}
            >
              {#if importing}Importing...{:else}Import OPML{/if}
            </button>
            <button
              bind:this={importFromUrlButtonEl}
              type="button"
              class="min-h-11 px-2 py-2 text-xs font-medium text-[var(--fmm-ink-muted)] transition hover:text-[var(--fmm-ink)]"
              aria-expanded={showRemoteOpml}
              aria-controls="onboarding-remote-opml-form"
              aria-disabled={stepOneBusy}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, stepOneBusy)) return;
                void toggleRemoteOpml();
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, stepOneBusy)}
            >
              Import from URL
            </button>
          </div>
          {#if hasAddedFeeds}
            <button
              bind:this={continueButtonEl}
              type="button"
              class="btn preset-filled-primary-500 min-h-11 px-5"
              aria-disabled={stepOneBusy}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, stepOneBusy)) return;
                void finishFeeds(Boolean(feedImportResult));
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, stepOneBusy)}
            >
              {addedFeeds.length > 0
                ? `Continue (${addedFeeds.length})`
                : 'Continue'}
            </button>
          {:else}
            <button
              bind:this={skipButtonEl}
              type="button"
              class="min-h-11 px-2 py-2 text-sm text-[var(--fmm-ink-muted)] underline decoration-surface-500 underline-offset-4 hover:text-[var(--fmm-ink)]"
              aria-disabled={stepOneBusy}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, stepOneBusy)) return;
                void finishFeeds();
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, stepOneBusy)}
            >
              I'll add feeds later
            </button>
          {/if}
        </div>
        {#if showRemoteOpml}
          <form
            id="onboarding-remote-opml-form"
            class="flex items-center gap-2"
            onsubmit={(event) => void importRemoteOpml(event)}
          >
            <label class="sr-only" for="onboarding-remote-opml-url">
              Remote OPML URL
            </label>
            <input
              bind:this={remoteOpmlInputEl}
              id="onboarding-remote-opml-url"
              type="url"
              class="input glass-input min-h-11 min-w-0 flex-1 text-xs"
              bind:value={remoteOpmlUrl}
              placeholder="https://…/feeds.opml"
              readonly={stepOneBusy}
              aria-disabled={stepOneBusy ? 'true' : undefined}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, stepOneBusy, {
                  keys: ['Enter'],
                })}
              aria-describedby={opmlError ? 'opml-error' : undefined}
            />
            <button
              bind:this={remoteOpmlSubmitEl}
              type="submit"
              class="action-btn min-h-11 shrink-0 px-3 py-2 text-xs"
              aria-disabled={stepOneBusy || !remoteOpmlUrl.trim()}
              aria-busy={importing}
              onclick={(event) => {
                if (
                  guardAriaDisabledClick(
                    event,
                    stepOneBusy || !remoteOpmlUrl.trim(),
                  )
                ) {
                  return;
                }
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(
                  event,
                  stepOneBusy || !remoteOpmlUrl.trim(),
                )}
            >
              Import URL
            </button>
          </form>
        {/if}
      </div>
      {#if feedImportResult}
        <OpmlImportSummary
          result={feedImportResult}
          bind:errorsOpen={feedImportErrorsOpen}
          class="mt-3"
        />
      {/if}
      {#if opmlError}
        <p
          id="opml-error"
          class="mt-3 text-sm text-[var(--fmm-error-fg)]"
          role="alert"
        >
          {opmlError}
        </p>
      {/if}
    </div>
  {:else}
    <div
      class="glass-card p-6 text-center md:p-8"
      in:fly={{ y: 16, duration: 350 }}
    >
      <div
        class="mx-auto mb-6 inline-flex h-16 w-16 items-center justify-center rounded-none"
        style="background: color-mix(in oklch, var(--color-success-500) 12%, transparent); box-shadow: 0 0 30px -5px color-mix(in oklch, var(--color-success-500) 30%, transparent); color: var(--fmm-success-fg);"
        aria-hidden="true"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="34"
          height="34"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
        >
          <path d="M20 6 9 17l-5-5" />
        </svg>
      </div>
      <h1 class="text-2xl font-bold text-[var(--fmm-ink)]">
        You're ready to read
      </h1>
      {#if addedFeeds.length > 0}
        <p class="mx-auto mt-2 text-sm text-[var(--fmm-success-fg)]">
          {addedFeeds.length}
          {addedFeeds.length === 1 ? 'feed' : 'feeds'} added so far.
        </p>
      {/if}
      <p class="mx-auto mt-3 max-w-sm text-[var(--fmm-ink-muted)]">
        AI summaries and recommendations are optional. You can configure them in
        Settings.
      </p>
      {#if feedImportResult}
        <OpmlImportSummary
          result={feedImportResult}
          bind:errorsOpen={feedImportErrorsOpen}
          class="mx-auto mt-4 max-w-lg"
        />
      {/if}
      <div
        class="mt-8 flex flex-col items-stretch justify-center gap-3 sm:flex-row sm:items-center"
      >
        <button
          bind:this={backButtonEl}
          type="button"
          aria-disabled={finishingSetup}
          onclick={(event) => {
            if (guardAriaDisabledClick(event, finishingSetup)) return;
            void returnToFeedsStep();
          }}
          onkeydown={(event) => guardAriaDisabledKeydown(event, finishingSetup)}
          class="btn preset-tonal inline-flex min-h-11 items-center justify-center px-4"
        >
          Back
        </button>
        <SpinnerButton
          bind:buttonEl={startReadingButtonEl}
          id="onboarding-start-reading"
          type="button"
          busy={finishingSetup}
          disabled={finishingSetup}
          label="Start reading"
          busyLabel="Opening your reader..."
          onclick={(event) => finishSetup('/', event.currentTarget)}
          aria-describedby={setupError ? 'setup-error' : undefined}
        />
        <button
          bind:this={configureAiButtonEl}
          type="button"
          aria-disabled={finishingSetup}
          onclick={(event) => {
            if (guardAriaDisabledClick(event, finishingSetup)) return;
            void finishSetup('/settings/ai', event.currentTarget);
          }}
          onkeydown={(event) => guardAriaDisabledKeydown(event, finishingSetup)}
          class="min-h-11 px-3 py-2 text-sm text-[var(--fmm-ink-muted)] underline decoration-surface-500 underline-offset-4 hover:text-[var(--fmm-ink)]"
          aria-describedby={setupError ? 'setup-error' : undefined}
        >
          Configure AI
        </button>
      </div>
      {#if setupError}
        <p
          id="setup-error"
          class="mt-4 text-sm text-[var(--fmm-error-fg)]"
          role="alert"
        >
          {setupError}
        </p>
      {/if}
      <p class="mt-5 text-xs text-[var(--fmm-ink-muted)]">
        You can also add more feeds anytime from the Feeds page.
      </p>
    </div>
  {/if}

  <OpmlImportPreviewModal
    open={opmlPreview !== null}
    preview={opmlPreview?.preview ?? null}
    busy={opmlPreviewBusy}
    sourceLabel={opmlPreview?.sourceLabel ?? ''}
    onConfirm={async (selectedFeedUrls) => {
      await opmlPreview?.confirm(selectedFeedUrls);
    }}
    onCancel={() => {
      opmlPreview?.cancel();
    }}
  />
</div>
