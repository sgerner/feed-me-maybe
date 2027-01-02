<script lang="ts">
  import { fromAction } from 'svelte/attachments';
  import { tick } from 'svelte';
  import { goto, refreshAll } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import { markSessionExpired } from '#lib/client/session-auth.ts';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import {
    ARTICLE_SORT_OPTIONS,
    type ArticleSort,
    type FeedFilter,
  } from '#lib/constants/article-sort.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import { disclosureMenu } from '#lib/utils/disclosure-menu.ts';
  import { createFocusGuard, handoffFocus } from '#lib/utils/focus.ts';

  type SaveDefaultSortResult = {
    ok: boolean;
    stale?: boolean;
    status?: number;
    defaultSort?: ArticleSort;
    message?: string;
  };

  let {
    sort,
    ariaLabel = 'Sort articles',
    replace = false,
    urlSource = 'page',
    defaultSort,
    feedFilter,
    defaultFeedFilter,
    enableSaveDefault = false,
    onSaveDefault,
  }: {
    sort: ArticleSort;
    ariaLabel?: string;
    replace?: boolean;
    urlSource?: 'page' | 'window';
    defaultSort?: ArticleSort;
    feedFilter?: FeedFilter;
    defaultFeedFilter?: FeedFilter;
    enableSaveDefault?: boolean;
    onSaveDefault?: (
      nextSort: ArticleSort,
    ) => Promise<SaveDefaultSortResult> | SaveDefaultSortResult;
  } = $props();

  function normalizeSort(
    value: unknown,
    fallback: ArticleSort = 'ranked',
  ): ArticleSort {
    return value === 'ranked' || value === 'newest' || value === 'oldest'
      ? value
      : fallback;
  }

  function normalizeFeedFilter(
    value: unknown,
    fallback: FeedFilter = 'all',
  ): FeedFilter {
    return value === 'all' || value === 'unread' ? value : fallback;
  }

  const serverDefaultSort = $derived<ArticleSort>(
    normalizeSort(
      defaultSort ?? pageStore.data?.globalSettings?.defaultArticleSort,
      'ranked',
    ),
  );
  const serverDefaultFeedFilter = $derived<FeedFilter>(
    normalizeFeedFilter(
      defaultFeedFilter ?? pageStore.data?.globalSettings?.defaultFeedFilter,
      'all',
    ),
  );

  let optimisticSavedSort = $state<ArticleSort | null>(null);
  let optimisticSavedFeedFilter = $state<FeedFilter | null>(null);
  let savingDefault = $state(false);
  let sortTabsEl = $state<HTMLDivElement | null>(null);
  let saveDefaultButtonEl = $state<HTMLButtonElement | null>(null);

  $effect(() => {
    void serverDefaultSort;
    void serverDefaultFeedFilter;
    optimisticSavedSort = null;
    optimisticSavedFeedFilter = null;
  });

  const effectiveDefaultSort = $derived<ArticleSort>(
    optimisticSavedSort ?? serverDefaultSort,
  );
  const effectiveDefaultFeedFilter = $derived<FeedFilter>(
    optimisticSavedFeedFilter ?? serverDefaultFeedFilter,
  );
  const showSaveDefaultButton = $derived(
    enableSaveDefault &&
      (sort !== effectiveDefaultSort ||
        (!onSaveDefault &&
          feedFilter !== undefined &&
          feedFilter !== effectiveDefaultFeedFilter)),
  );

  function setSort(nextSort: ArticleSort) {
    const baseHref =
      urlSource === 'window' &&
      typeof window !== 'undefined' &&
      window.location?.href
        ? window.location.href
        : pageStore.url.href;
    const next = new URL(baseHref);
    if (nextSort === effectiveDefaultSort) {
      next.searchParams.delete('sort');
    } else {
      next.searchParams.set('sort', nextSort);
    }
    next.searchParams.delete('page');
    void goto(
      `${next.pathname}${next.search}`,
      replace ? { replace: true, reset: false } : { reset: false },
    );
  }

  async function saveStreamDefaults() {
    if (savingDefault) return;
    const focusGuard = createFocusGuard(() => saveDefaultButtonEl);
    savingDefault = true;
    const nextSort = sort;
    const nextFeedFilter = feedFilter ?? effectiveDefaultFeedFilter;
    try {
      if (onSaveDefault) {
        const result = await onSaveDefault(nextSort);
        if (result.status === 401) {
          markSessionExpired();
          addToast(
            result.message ||
              'Session expired — sign in to save stream defaults.',
            'error',
          );
          return;
        }
        if (!result.ok) {
          addToast(result.message || 'Could not save default sort.', 'error');
          return;
        }
        if (result.stale) {
          return;
        }
        const savedSort = normalizeSort(result.defaultSort, nextSort);
        optimisticSavedSort = savedSort;
        addToast('Saved as default', 'success');
        if (!showSaveDefaultButton) {
          await handoffFocus(
            [
              () =>
                sortTabsEl?.querySelector<HTMLButtonElement>(
                  'button[aria-pressed="true"]',
                ) ?? null,
              () =>
                sortTabsEl?.querySelector<HTMLButtonElement>('button') ?? null,
            ],
            { flush: tick, guard: focusGuard },
          );
        }
        try {
          await refreshAll();
        } catch {
          // Keep optimistic saved defaults if background reload fails.
        }
        return;
      }

      const response = await fetchWithCsrf('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'stream_defaults',
          value: JSON.stringify({
            sort: nextSort,
            feedFilter: nextFeedFilter,
          }),
        }),
      });
      const result = (await response.json().catch(() => null)) as {
        success?: boolean;
        message?: string;
        error?: string;
        defaultArticleSort?: ArticleSort;
        defaultFeedFilter?: FeedFilter;
      } | null;
      if (response.status === 401) {
        markSessionExpired();
        addToast('Session expired — sign in to save stream defaults.', 'error');
        return;
      }
      if (!response.ok || !result?.success) {
        addToast(
          result?.message || result?.error || 'Could not save stream defaults.',
          'error',
        );
        return;
      }
      const savedSort = normalizeSort(result.defaultArticleSort, nextSort);
      const savedFilter = normalizeFeedFilter(
        result.defaultFeedFilter,
        nextFeedFilter,
      );
      optimisticSavedSort = savedSort;
      optimisticSavedFeedFilter = savedFilter;
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('feed-me-maybe:stream-defaults-saved', {
            detail: {
              sort: savedSort,
              feedFilter: savedFilter,
            },
          }),
        );
      }
      addToast('Saved as default', 'success');
      if (!showSaveDefaultButton) {
        await handoffFocus(
          [
            () =>
              sortTabsEl?.querySelector<HTMLButtonElement>(
                'button[aria-pressed="true"]',
              ) ?? null,
            () =>
              sortTabsEl?.querySelector<HTMLButtonElement>('button') ?? null,
          ],
          { flush: tick, guard: focusGuard },
        );
      }
      try {
        await refreshAll();
      } catch {
        // Keep optimistic saved defaults if background reload fails.
      }
    } catch {
      addToast('Could not save stream defaults.', 'error');
    } finally {
      savingDefault = false;
    }
  }
</script>

<div
  bind:this={sortTabsEl}
  class="feed-sort-tabs relative"
  role="group"
  aria-label={ariaLabel}
>
  {#each ARTICLE_SORT_OPTIONS as option (option.value)}
    <button
      type="button"
      class={[
        'feed-sort-tab max-[21rem]:px-1.5!',
        { 'feed-sort-tab-active': sort === option.value },
      ]}
      aria-pressed={sort === option.value}
      onclick={() => setSort(option.value)}
    >
      {option.label}
    </button>
  {/each}
  <details
    data-ranking-explanation
    {@attach fromAction(disclosureMenu, () => undefined)}
  >
    <summary
      class="feed-sort-tab min-w-9 list-none"
      aria-label="How ranking works"
      title="How ranking works"
    >
      <span
        aria-hidden="true"
        class="inline-grid size-4 place-items-center rounded-full border border-current text-xs font-semibold leading-none"
      >
        ?
      </span>
    </summary>
    <div
      class="absolute left-0 top-full z-[45] mt-1 w-[min(20rem,calc(100vw-2rem))] border border-[var(--fmm-rule-strong)] bg-[var(--fmm-surface)] p-4 text-sm text-[var(--fmm-ink)] shadow-md"
    >
      <p>
        Ranked combines relevance and recency. Likes, saves, dislikes and recent
        reading can influence relevance. Updates may take time. Unopened
        articles are not treated as dislikes.
      </p>
      <div class="mt-3 flex flex-wrap gap-x-4 gap-y-1">
        <a
          href="/settings/memory"
          class="inline-flex min-h-7 items-center text-[var(--fmm-accent-fg)] underline"
        >
          Manage preferences
        </a>
        <a
          href="/recovery"
          class="inline-flex min-h-7 items-center text-[var(--fmm-accent-fg)] underline"
        >
          Review hidden articles
        </a>
      </div>
    </div>
  </details>
</div>
{#if showSaveDefaultButton}
  <!-- Narrow screens set the default sort in Settings to keep the toolbar on one row. -->
  <SpinnerButton
    bind:buttonEl={saveDefaultButtonEl}
    data-save-stream-default
    baseClass="btn preset-tonal inline-flex max-lg:hidden! min-h-9 items-center gap-1.5 px-2.5 text-xs"
    spinnerClass="h-3.5 w-3.5 animate-spin"
    busy={savingDefault}
    label="Save as default"
    busyLabel="Saving…"
    onclick={() => void saveStreamDefaults()}
  />
{/if}
