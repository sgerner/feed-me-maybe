<script lang="ts">
  import { fromAction } from 'svelte/attachments';
  import { onMount, tick, untrack } from 'svelte';
  import { cubicOut } from 'svelte/easing';
  import { fly } from 'svelte/transition';
  import { goto } from '$app/navigation';
  import { SvelteDate, SvelteURLSearchParams } from 'svelte/reactivity';
  import {
    normalizeArticleTagKey,
    normalizeArticleTagLabel,
    type UserTagSummary,
  } from '#lib/article-tags.ts';
  import {
    DEFAULT_CSRF_FETCH_TIMEOUT_MS,
    fetchWithCsrf,
  } from '#lib/client/csrf.ts';
  import {
    clearSessionExpired,
    markSessionExpired,
  } from '#lib/client/session-auth.ts';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import {
    MAX_HIGHLIGHT_NOTE_LENGTH,
    type ArticleHighlight,
    type HighlightFeedOption,
    type HighlightListResult,
    type HighlightReviewAction,
    type HighlightReviewItem,
    type HighlightReviewQueueResult,
    type HighlightWithArticle,
  } from '#lib/utils/article-highlights.ts';
  import { focusElement, focusFirstAvailable } from '#lib/utils/focus.ts';
  import { syncSelectElementValue } from '#lib/utils/reader-tts.ts';

  let {
    data,
  }: {
    data: {
      highlights: HighlightWithArticle[];
      total: number;
      hasMore: boolean;
      nextCursor: string | null;
      filters: {
        q: string;
        feedId: string;
        tag: string;
      };
      feeds: HighlightFeedOption[];
      tags: UserTagSummary[];
      dueReviewCount?: number;
      reviewedToday?: number;
      offlineFallback?: boolean;
    };
  } = $props();

  let pageEl = $state<HTMLDivElement | null>(null);
  let activeMode = $state<'all' | 'review'>('all');
  let highlights = $state<HighlightWithArticle[]>(
    untrack(() => [...data.highlights]),
  );
  let total = $state(untrack(() => data.total));
  let hasMore = $state(untrack(() => data.hasMore));
  let nextCursor = $state<string | null>(untrack(() => data.nextCursor));
  let dueReviewCount = $state(untrack(() => data.dueReviewCount ?? 0));
  let reviewedToday = $state(untrack(() => data.reviewedToday ?? 0));
  let reviewQueue = $state<HighlightReviewItem[]>([]);
  let reviewIndex = $state(0);
  let reviewDueTotal = $state(untrack(() => data.dueReviewCount ?? 0));
  let reviewBatchReviewed = $state(0);
  let reviewLoading = $state(false);
  let reviewLoaded = $state(false);
  let resumingId = $state<string | null>(null);
  let reviewError = $state<string | null>(null);
  let reviewCompleted = $state(false);
  let reviewingId = $state<string | null>(null);
  let keywordInput = $state(untrack(() => data.filters.q));
  let selectedFeedId = $state(untrack(() => data.filters.feedId));
  let selectedTag = $state(untrack(() => data.filters.tag));
  let loadingMore = $state(false);
  let editingId = $state<string | null>(null);
  let noteDraft = $state('');
  let savingId = $state<string | null>(null);
  let deletingId = $state<string | null>(null);
  let browserOffline = $state(
    typeof navigator !== 'undefined' && navigator.onLine === false,
  );

  onMount(() => {
    const syncOnlineState = () => {
      browserOffline =
        typeof navigator !== 'undefined' && navigator.onLine === false;
    };
    const handleOffline = () => {
      browserOffline = true;
    };
    const handleOnline = () => {
      browserOffline = false;
    };
    syncOnlineState();
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  });

  const isOffline = $derived(Boolean(data.offlineFallback) || browserOffline);

  $effect(() => {
    highlights = [...data.highlights];
    total = data.total;
    hasMore = data.hasMore;
    nextCursor = data.nextCursor;
    dueReviewCount = data.dueReviewCount ?? 0;
    reviewedToday = data.reviewedToday ?? 0;
    reviewDueTotal = data.dueReviewCount ?? 0;
    keywordInput = data.filters.q;
    selectedFeedId = data.filters.feedId;
    selectedTag = data.filters.tag;
    editingId = null;
    noteDraft = '';
  });

  // Covers switching to review while offline and reconnecting afterwards.
  $effect(() => {
    if (activeMode === 'review' && !isOffline && !reviewLoaded) {
      untrack(() => void loadReviewBatch());
    }
  });

  const currentReview = $derived(
    !reviewCompleted && reviewIndex >= 0 && reviewIndex < reviewQueue.length
      ? (reviewQueue[reviewIndex] ?? null)
      : null,
  );

  const activeFilters = $derived({
    q: data.filters.q.trim(),
    feedId: data.filters.feedId.trim(),
    tag: normalizeArticleTagLabel(data.filters.tag),
  });

  const hasActiveFilters = $derived(
    Boolean(activeFilters.q || activeFilters.feedId || activeFilters.tag),
  );

  const exportHref = $derived.by(() => {
    const params = new SvelteURLSearchParams();
    params.set('format', 'markdown');
    if (activeFilters.q) params.set('q', activeFilters.q);
    if (activeFilters.feedId) params.set('feedId', activeFilters.feedId);
    if (activeFilters.tag) params.set('tag', activeFilters.tag);
    return `/api/highlights?${params.toString()}`;
  });

  const returnPath = $derived.by(() => {
    const params = new SvelteURLSearchParams();
    if (activeFilters.q) params.set('q', activeFilters.q);
    if (activeFilters.feedId) params.set('feedId', activeFilters.feedId);
    if (activeFilters.tag) params.set('tag', activeFilters.tag);
    const queryString = params.toString();
    return queryString ? `/highlights?${queryString}` : '/highlights';
  });

  function isTimeoutError(err: unknown): boolean {
    return (
      typeof err === 'object' &&
      err !== null &&
      'name' in err &&
      (err.name === 'TimeoutError' || err.name === 'AbortError')
    );
  }

  function findHighlightCard(id: string): HTMLElement | null {
    if (!pageEl) return null;
    for (const card of pageEl.querySelectorAll<HTMLElement>(
      '[data-highlight-card]',
    )) {
      if (card.getAttribute('data-highlight-card') === id) {
        return card;
      }
    }
    return null;
  }

  const subtitleText = $derived.by(() => {
    if (total === 0) {
      return hasActiveFilters
        ? 'No highlights match the current filters.'
        : 'Passages and notes you highlight while reading will appear here.';
    }
    const noun = total === 1 ? 'highlight' : 'highlights';
    return hasActiveFilters
      ? `${total} matching ${noun}`
      : `${total} saved ${noun} across your articles`;
  });

  function formatHighlightDate(timestamp: number): string {
    try {
      return new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      }).format(new Date(timestamp));
    } catch {
      return new Date(timestamp).toISOString().slice(0, 10);
    }
  }

  function navigateWithFilters(next: {
    q?: string;
    feedId?: string;
    tag?: string;
  }): void {
    if (isOffline) return;
    const params = new SvelteURLSearchParams();
    const q = (next.q ?? keywordInput).trim();
    const feedId = (next.feedId ?? selectedFeedId).trim();
    const tag = normalizeArticleTagLabel(next.tag ?? selectedTag);
    if (q) params.set('q', q);
    if (feedId) params.set('feedId', feedId);
    if (tag) params.set('tag', tag);
    const queryString = params.toString();
    void goto(queryString ? `/highlights?${queryString}` : '/highlights', {
      replace: true,
      reset: false,
    });
  }

  function handleFilterSubmit(event: SubmitEvent): void {
    event.preventDefault();
    if (isOffline) return;
    navigateWithFilters({
      q: keywordInput,
      feedId: selectedFeedId,
      tag: selectedTag,
    });
  }

  function handleFeedChange(event: Event): void {
    if (isOffline) return;
    const target = event.currentTarget as HTMLSelectElement;
    selectedFeedId = target.value;
    navigateWithFilters({ feedId: selectedFeedId });
  }

  function handleTagChange(event: Event): void {
    if (isOffline) return;
    const target = event.currentTarget as HTMLSelectElement;
    selectedTag = target.value;
    navigateWithFilters({ tag: selectedTag });
  }

  function clearFilters(): void {
    if (isOffline) return;
    keywordInput = '';
    selectedFeedId = '';
    selectedTag = '';
    void goto('/highlights', { replace: true, reset: false });
  }

  async function startEditing(item: HighlightWithArticle): Promise<void> {
    if (isOffline) {
      addToast('Cannot edit highlights while offline.', 'error');
      return;
    }
    editingId = item.id;
    noteDraft = item.note;
    await tick();
    focusElement(
      () =>
        findHighlightCard(item.id)?.querySelector<HTMLTextAreaElement>(
          '[data-highlight-note-input]',
        ) ?? null,
    );
  }

  async function cancelEditing(): Promise<void> {
    const previousEditingId = editingId;
    editingId = null;
    noteDraft = '';
    if (!previousEditingId) return;
    await tick();
    focusElement(
      () =>
        findHighlightCard(previousEditingId)?.querySelector<HTMLButtonElement>(
          '[data-edit-note]',
        ) ?? null,
    );
  }

  async function saveNote(item: HighlightWithArticle): Promise<void> {
    if (savingId) return;
    if (isOffline) {
      addToast('Cannot save note while offline.', 'error');
      return;
    }
    savingId = item.id;
    try {
      const response = await fetchWithCsrf(
        `/api/articles/${encodeURIComponent(item.articleId)}/highlights/${encodeURIComponent(item.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ note: noteDraft }),
        },
      );
      if (response.status === 401) {
        markSessionExpired();
        addToast('Session expired — please sign in again.', 'error');
        return;
      }
      const body = (await response.json().catch(() => null)) as {
        highlight?: ArticleHighlight;
        error?: string;
      } | null;
      if (!response.ok || !body?.highlight) {
        addToast(body?.error || 'Unable to save note', 'error');
        return;
      }
      clearSessionExpired();
      const updated = body.highlight;
      highlights = highlights.map((entry) =>
        entry.id === updated.id
          ? { ...entry, note: updated.note, updatedAt: updated.updatedAt }
          : entry,
      );
      reviewQueue = reviewQueue.map((entry) =>
        entry.id === updated.id
          ? { ...entry, note: updated.note, updatedAt: updated.updatedAt }
          : entry,
      );
      editingId = null;
      noteDraft = '';
      addToast(updated.note ? 'Note saved' : 'Note cleared', 'success');
      await tick();
      focusElement(
        () =>
          findHighlightCard(item.id)?.querySelector<HTMLButtonElement>(
            '[data-edit-note]',
          ) ?? null,
      );
    } catch (err) {
      addToast(
        isTimeoutError(err)
          ? 'Request timed out while saving note. Please try again.'
          : 'Unable to save note',
        'error',
      );
    } finally {
      savingId = null;
    }
  }

  async function deleteHighlight(item: HighlightWithArticle): Promise<void> {
    if (deletingId) return;
    if (isOffline) {
      addToast('Cannot delete highlight while offline.', 'error');
      return;
    }
    deletingId = item.id;
    try {
      const response = await fetchWithCsrf(
        `/api/articles/${encodeURIComponent(item.articleId)}/highlights/${encodeURIComponent(item.id)}`,
        {
          method: 'DELETE',
        },
      );
      if (response.status === 401) {
        markSessionExpired();
        addToast('Session expired — please sign in again.', 'error');
        return;
      }
      const body = (await response.json().catch(() => null)) as {
        deleted?: boolean;
        error?: string;
      } | null;
      if (!response.ok) {
        addToast(body?.error || 'Unable to delete highlight', 'error');
        return;
      }
      clearSessionExpired();
      const deletedIndex = highlights.findIndex(
        (entry) => entry.id === item.id,
      );
      const nextHighlightId =
        deletedIndex >= 0
          ? (highlights[deletedIndex + 1]?.id ??
            highlights[deletedIndex - 1]?.id ??
            null)
          : null;
      highlights = highlights.filter((entry) => entry.id !== item.id);
      total = Math.max(0, total - 1);
      if (
        !item.reviewMuted &&
        typeof item.nextReviewAt === 'number' &&
        item.nextReviewAt <= Date.now()
      ) {
        dueReviewCount = Math.max(0, dueReviewCount - 1);
      }
      if (editingId === item.id) {
        editingId = null;
        noteDraft = '';
      }
      addToast('Highlight deleted', 'success');
      await tick();
      focusFirstAvailable([
        () =>
          nextHighlightId
            ? (findHighlightCard(nextHighlightId)?.querySelector<HTMLElement>(
                '[data-highlight-article-link], [data-edit-note], [data-delete-highlight]',
              ) ?? null)
            : null,
        () =>
          pageEl?.querySelector<HTMLButtonElement>('[data-reset-filters]') ??
          null,
        () =>
          pageEl?.querySelector<HTMLElement>('[data-highlights-empty]') ?? null,
      ]);
    } catch (err) {
      addToast(
        isTimeoutError(err)
          ? 'Request timed out while deleting highlight. Please try again.'
          : 'Unable to delete highlight',
        'error',
      );
    } finally {
      deletingId = null;
    }
  }

  async function loadMore(): Promise<void> {
    if (loadingMore || !hasMore || !nextCursor) return;
    if (isOffline) {
      addToast('Cannot load more highlights while offline.', 'error');
      return;
    }
    loadingMore = true;
    try {
      const params = new SvelteURLSearchParams();
      params.set('cursor', nextCursor);
      if (activeFilters.q) params.set('q', activeFilters.q);
      if (activeFilters.feedId) params.set('feedId', activeFilters.feedId);
      if (activeFilters.tag) params.set('tag', activeFilters.tag);
      const response = await fetch(`/api/highlights?${params.toString()}`, {
        signal: AbortSignal.timeout(DEFAULT_CSRF_FETCH_TIMEOUT_MS),
      });
      if (response.status === 401) {
        markSessionExpired();
        addToast('Session expired — please sign in again.', 'error');
        return;
      }
      if (!response.ok) {
        addToast('Unable to load more highlights', 'error');
        return;
      }
      clearSessionExpired();
      const payload = (await response.json()) as HighlightListResult;
      const existingIds = new Set(highlights.map((item) => item.id));
      const appended = payload.highlights.filter(
        (item) => !existingIds.has(item.id),
      );
      highlights = [...highlights, ...appended];
      total = payload.total;
      hasMore = payload.hasMore;
      nextCursor = payload.nextCursor;
    } catch (err) {
      addToast(
        isTimeoutError(err)
          ? 'Request timed out while loading more highlights. Please try again.'
          : 'Unable to load more highlights',
        'error',
      );
    } finally {
      loadingMore = false;
    }
  }

  async function loadReviewBatch(): Promise<void> {
    if (reviewLoading) return;
    if (isOffline) {
      reviewError = null;
      return;
    }
    reviewLoading = true;
    reviewError = null;
    editingId = null;
    noteDraft = '';
    try {
      const startOfToday = new SvelteDate().setHours(0, 0, 0, 0);
      const response = await fetch(
        `/api/highlights/review?limit=5&since=${startOfToday}`,
        { signal: AbortSignal.timeout(DEFAULT_CSRF_FETCH_TIMEOUT_MS) },
      );
      if (response.status === 401) {
        markSessionExpired();
        addToast('Session expired — please sign in again.', 'error');
        reviewError = 'Session expired — please sign in again.';
        return;
      }
      const payload = (await response.json().catch(() => null)) as
        (HighlightReviewQueueResult & { error?: string }) | null;
      if (!response.ok || !payload || !Array.isArray(payload.highlights)) {
        const message = payload?.error || 'Unable to load daily review queue';
        reviewError = message;
        addToast(message, 'error');
        return;
      }
      clearSessionExpired();
      reviewQueue = payload.highlights;
      reviewIndex = 0;
      reviewBatchReviewed = 0;
      reviewCompleted = false;
      reviewLoaded = true;
      reviewDueTotal = payload.dueTotal;
      dueReviewCount = payload.dueTotal;
      reviewedToday = payload.reviewedToday;
    } catch (err) {
      const message = isTimeoutError(err)
        ? 'Request timed out while loading daily review. Please try again.'
        : 'Unable to load daily review queue';
      reviewError = message;
      addToast(message, 'error');
    } finally {
      reviewLoading = false;
    }
  }

  function switchMode(mode: 'all' | 'review'): void {
    if (activeMode === mode) return;
    editingId = null;
    noteDraft = '';
    if (mode === 'review') reviewLoaded = false;
    activeMode = mode;
  }

  async function advanceReview(): Promise<void> {
    editingId = null;
    noteDraft = '';
    if (reviewIndex + 1 < reviewQueue.length) {
      reviewIndex += 1;
    } else {
      reviewCompleted = true;
    }
    await tick();
    const panel = pageEl?.querySelector('[data-daily-review-panel]');
    const active = document.activeElement;
    // The pressed button was disabled or removed; don't steal focus otherwise.
    if (!active || active === document.body || panel?.contains(active)) {
      focusElement(
        () => panel?.querySelector<HTMLElement>('[data-review-focus]') ?? null,
      );
    }
  }

  async function resumeReview(item: HighlightWithArticle): Promise<void> {
    if (resumingId || isOffline) return;
    resumingId = item.id;
    try {
      const response = await fetchWithCsrf(
        `/api/highlights/${encodeURIComponent(item.id)}/review`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'unmute' }),
        },
      );
      if (response.status === 401) {
        markSessionExpired();
        addToast('Session expired — please sign in again.', 'error');
        return;
      }
      const body = (await response.json().catch(() => null)) as {
        highlight?: ArticleHighlight;
        error?: string;
      } | null;
      if (!response.ok || !body?.highlight) {
        addToast(body?.error || 'Unable to resume review', 'error');
        return;
      }
      clearSessionExpired();
      const { reviewMuted, nextReviewAt, lastReviewedAt } = body.highlight;
      highlights = highlights.map((entry) =>
        entry.id === item.id
          ? { ...entry, reviewMuted, nextReviewAt, lastReviewedAt }
          : entry,
      );
      dueReviewCount += 1;
      addToast('Highlight returned to Daily Review', 'success');
      await tick();
      focusElement(
        () =>
          findHighlightCard(item.id)?.querySelector<HTMLButtonElement>(
            '[data-edit-note]',
          ) ?? null,
      );
    } catch {
      addToast('Unable to resume review', 'error');
    } finally {
      resumingId = null;
    }
  }

  async function submitReviewAction(
    item: HighlightReviewItem,
    action: HighlightReviewAction,
  ): Promise<void> {
    if (reviewingId) return;
    if (isOffline) {
      addToast('Cannot review highlights while offline.', 'error');
      return;
    }
    reviewingId = item.id;
    try {
      const response = await fetchWithCsrf(
        `/api/highlights/${encodeURIComponent(item.id)}/review`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
        },
      );
      if (response.status === 401) {
        markSessionExpired();
        addToast('Session expired — please sign in again.', 'error');
        return;
      }
      // Deleted or already reviewed elsewhere: skip instead of getting stuck.
      if (response.status === 404 || response.status === 409) {
        dueReviewCount = Math.max(0, dueReviewCount - 1);
        reviewDueTotal = Math.max(0, reviewDueTotal - 1);
        addToast(
          response.status === 404
            ? 'That highlight was deleted.'
            : 'That highlight was already reviewed.',
          'error',
        );
        await advanceReview();
        return;
      }
      const body = (await response.json().catch(() => null)) as {
        highlight?: ArticleHighlight;
        error?: string;
      } | null;
      if (!response.ok || !body?.highlight) {
        addToast(body?.error || 'Unable to update review schedule', 'error');
        return;
      }
      clearSessionExpired();
      const updated = body.highlight;
      highlights = highlights.map((entry) =>
        entry.id === updated.id
          ? {
              ...entry,
              reviewCount: updated.reviewCount,
              reviewIntervalDays: updated.reviewIntervalDays,
              lastReviewedAt: updated.lastReviewedAt,
              nextReviewAt: updated.nextReviewAt,
              reviewMuted: updated.reviewMuted,
            }
          : entry,
      );
      dueReviewCount = Math.max(0, dueReviewCount - 1);
      reviewDueTotal = Math.max(0, reviewDueTotal - 1);
      reviewedToday += 1;
      reviewBatchReviewed += 1;
      await advanceReview();
    } catch (err) {
      addToast(
        isTimeoutError(err)
          ? 'Request timed out while saving review. Please try again.'
          : 'Unable to update review schedule',
        'error',
      );
    } finally {
      reviewingId = null;
    }
  }
</script>

<svelte:head>
  <title>Highlights - Feed Me Maybe</title>
</svelte:head>

<div class="mx-auto max-w-4xl" bind:this={pageEl}>
  <StreamHeader eyebrow="Notebook" title="Highlights" subtitle={subtitleText}>
    {#snippet actions()}
      {#if total > 0 && !isOffline}
        <a
          href={exportHref}
          download="highlights.md"
          data-export-markdown
          class="btn preset-filled-primary-500 inline-flex h-9 items-center gap-1.5 rounded-none px-3.5 text-xs font-semibold"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" x2="12" y1="15" y2="3" />
          </svg>
          <span>Export Markdown</span>
        </a>
      {:else}
        <span
          data-export-markdown
          aria-disabled="true"
          class="btn preset-tonal inline-flex h-9 items-center gap-1.5 rounded-none px-3.5 text-xs font-semibold opacity-65"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" x2="12" y1="15" y2="3" />
          </svg>
          <span>Export Markdown</span>
        </span>
      {/if}
    {/snippet}
  </StreamHeader>

  {#if isOffline}
    <div
      role="status"
      data-highlights-offline-notice
      class="fmm-callout mb-6 rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-4 py-3 text-sm text-[var(--fmm-ink)]"
    >
      <p class="font-semibold text-[var(--fmm-warning-fg)]">You are offline</p>
      <p class="mt-0.5 text-xs text-[var(--fmm-ink-secondary)]">
        Highlights require a connection. Filtering, editing, deleting, loading
        more, daily review, and Markdown export are disabled until you
        reconnect.
      </p>
    </div>
  {/if}

  <div
    role="group"
    aria-label="Highlights view"
    class="mb-6 flex items-center gap-2 border-b border-[var(--fmm-rule)] pb-3"
  >
    <button
      type="button"
      aria-pressed={activeMode === 'all'}
      data-highlights-mode="all"
      onclick={() => switchMode('all')}
      class={`btn h-9 rounded-none px-3.5 text-xs font-semibold ${
        activeMode === 'all' ? 'preset-filled-primary-500' : 'preset-tonal'
      }`}
    >
      All Highlights
    </button>
    <button
      type="button"
      aria-pressed={activeMode === 'review'}
      data-highlights-mode="review"
      onclick={() => switchMode('review')}
      class={`btn inline-flex h-9 items-center gap-2 rounded-none px-3.5 text-xs font-semibold ${
        activeMode === 'review' ? 'preset-filled-primary-500' : 'preset-tonal'
      }`}
    >
      <span>Daily Review</span>
      {#if dueReviewCount > 0}
        <span
          data-daily-review-badge
          class="inline-flex min-w-5 items-center justify-center rounded-none border border-current/25 px-1.5 py-0.5 text-[10px] leading-none font-bold"
        >
          {dueReviewCount}
        </span>
      {/if}
    </button>
  </div>

  {#if activeMode === 'review'}
    <section data-daily-review-panel aria-label="Daily Review">
      {#if reviewLoading}
        <div
          data-review-loading
          class="glass-card rounded-none px-6 py-12 text-center text-sm text-[var(--fmm-ink-muted)]"
        >
          Loading daily review…
        </div>
      {:else if reviewError}
        <div
          data-review-error
          class="glass-card rounded-none px-6 py-12 text-center"
        >
          <h2 class="text-base font-semibold text-[var(--fmm-ink)]">
            Unable to load Daily Review
          </h2>
          <p class="mx-auto mt-2 max-w-md text-sm text-[var(--fmm-ink-muted)]">
            {reviewError}
          </p>
          <div class="mt-4 flex justify-center gap-2">
            <button
              type="button"
              data-review-retry
              disabled={isOffline}
              onclick={() => void loadReviewBatch()}
              class="btn preset-filled-primary-500 h-9 rounded-none px-4 text-xs font-semibold"
            >
              Try again
            </button>
            <button
              type="button"
              data-review-back-to-all
              onclick={() => switchMode('all')}
              class="btn preset-tonal h-9 rounded-none px-4 text-xs font-semibold"
            >
              Back to All Highlights
            </button>
          </div>
        </div>
      {:else if reviewCompleted}
        <div
          data-review-complete
          class="glass-card rounded-none px-6 py-12 text-center"
        >
          <h2
            data-review-focus
            tabindex="-1"
            class="text-base font-semibold text-[var(--fmm-ink)]"
          >
            Daily review complete
          </h2>
          <p class="mx-auto mt-2 max-w-md text-sm text-[var(--fmm-ink-muted)]">
            You reviewed {reviewBatchReviewed}
            {reviewBatchReviewed === 1 ? 'highlight' : 'highlights'} in this batch{reviewedToday >
            0
              ? ` (${reviewedToday} reviewed today)`
              : ''}.
          </p>
          <div class="mt-5 flex flex-wrap justify-center gap-2">
            {#if reviewDueTotal > 0}
              <button
                type="button"
                data-review-next-batch
                disabled={isOffline || reviewLoading}
                onclick={() => void loadReviewBatch()}
                class="btn preset-filled-primary-500 h-9 rounded-none px-4 text-xs font-semibold"
              >
                Review next batch ({reviewDueTotal} due)
              </button>
            {/if}
            <button
              type="button"
              data-review-back-to-all
              onclick={() => switchMode('all')}
              class="btn preset-tonal h-9 rounded-none px-4 text-xs font-semibold"
            >
              Back to All Highlights
            </button>
          </div>
        </div>
      {:else if currentReview}
        <div
          class="mb-3 flex items-center justify-between text-xs text-[var(--fmm-ink-muted)]"
        >
          <span
            data-review-progress
            class="font-semibold text-[var(--fmm-ink)]"
          >
            {reviewIndex + 1} of {reviewQueue.length}
          </span>
          <span>
            {reviewDueTotal} due · {reviewedToday} reviewed today
          </span>
        </div>

        <article
          class="glass-card rounded-none bg-[var(--fmm-surface)] p-5 sm:p-6"
          data-highlight-card={currentReview.id}
          data-review-card
          data-review-focus
          tabindex="-1"
          aria-label={`Highlight ${reviewIndex + 1} of ${reviewQueue.length}`}
        >
          <blockquote
            class="border-l-2 border-[var(--fmm-accent-rule)] pl-4 text-base leading-relaxed whitespace-pre-wrap text-[var(--fmm-ink)]"
            data-highlight-quote
          >
            {currentReview.quoteText}
          </blockquote>

          {#if editingId === currentReview.id}
            <div class="mt-4 flex flex-col gap-2.5" data-highlight-editor>
              <label
                class="sr-only"
                for={`review-note-editor-${currentReview.id}`}
              >
                Highlight note
              </label>
              <textarea
                id={`review-note-editor-${currentReview.id}`}
                data-highlight-note-input
                bind:value={noteDraft}
                maxlength={MAX_HIGHLIGHT_NOTE_LENGTH}
                rows="3"
                placeholder="Add a note (optional)..."
                class="textarea w-full rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 py-2 text-sm text-[var(--fmm-ink)] placeholder:text-[var(--fmm-ink-muted)]"
              ></textarea>
              <div class="flex items-center gap-2">
                <button
                  type="button"
                  data-save-note
                  disabled={isOffline || savingId === currentReview.id}
                  onclick={() => void saveNote(currentReview)}
                  class="btn preset-filled-primary-500 h-8 rounded-none px-3 text-xs font-semibold"
                >
                  {savingId === currentReview.id ? 'Saving…' : 'Save note'}
                </button>
                <button
                  type="button"
                  data-cancel-note
                  disabled={savingId === currentReview.id}
                  onclick={() => void cancelEditing()}
                  class="btn preset-tonal h-8 rounded-none px-3 text-xs font-medium"
                >
                  Cancel
                </button>
              </div>
            </div>
          {:else if currentReview.note}
            <p
              class="mt-4 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3.5 py-2.5 text-sm whitespace-pre-wrap text-[var(--fmm-ink-secondary)]"
              data-highlight-note
            >
              {currentReview.note}
            </p>
          {/if}

          <div
            class="mt-5 flex flex-col gap-3 border-t border-[var(--fmm-rule)] pt-4 sm:flex-row sm:items-center sm:justify-between"
          >
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <a
                  href={`/articles/${encodeURIComponent(currentReview.articleId)}?from=${encodeURIComponent(returnPath)}`}
                  data-highlight-article-link
                  class="font-semibold text-[var(--fmm-accent-fg)] hover:underline"
                >
                  {currentReview.articleTitle || 'Untitled'}
                </a>
                <span class="text-[var(--fmm-ink-muted)]" aria-hidden="true">
                  ·
                </span>
                <span class="text-[var(--fmm-ink-muted)]" data-highlight-feed>
                  {currentReview.feedTitle}
                </span>
                <span class="text-[var(--fmm-ink-muted)]" aria-hidden="true">
                  ·
                </span>
                <time
                  datetime={new Date(currentReview.createdAt).toISOString()}
                  class="text-[var(--fmm-ink-muted)]"
                >
                  {formatHighlightDate(currentReview.createdAt)}
                </time>
              </div>

              {#if currentReview.articleTags.length > 0}
                <div class="mt-2 flex flex-wrap gap-1.5">
                  {#each currentReview.articleTags as articleTag (articleTag)}
                    <button
                      type="button"
                      data-highlight-tag-chip
                      disabled={isOffline}
                      onclick={() => {
                        if (isOffline) return;
                        activeMode = 'all';
                        selectedTag = articleTag;
                        navigateWithFilters({ tag: articleTag });
                      }}
                      class="inline-flex items-center justify-center rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--fmm-ink-secondary)] transition hover:border-[var(--fmm-accent-border)] hover:text-[var(--fmm-accent-fg)]"
                    >
                      #{articleTag}
                    </button>
                  {/each}
                </div>
              {/if}
            </div>

            {#if editingId !== currentReview.id}
              <button
                type="button"
                data-edit-note
                disabled={isOffline}
                onclick={() => void startEditing(currentReview)}
                class="btn preset-tonal h-8 shrink-0 rounded-none px-3 text-xs font-medium"
              >
                {currentReview.note ? 'Edit note' : 'Add note'}
              </button>
            {/if}
          </div>

          <div
            class="mt-5 flex flex-wrap items-center gap-2 border-t border-[var(--fmm-rule)] pt-4"
            data-review-actions
          >
            <button
              type="button"
              data-review-action="keep"
              disabled={isOffline ||
                reviewingId === currentReview.id ||
                editingId === currentReview.id}
              onclick={() => void submitReviewAction(currentReview, 'keep')}
              title="Keep and review again after a longer interval"
              class="btn preset-filled-primary-500 h-9 rounded-none px-4 text-xs font-semibold"
            >
              Keep
            </button>
            <button
              type="button"
              data-review-action="sooner"
              disabled={isOffline ||
                reviewingId === currentReview.id ||
                editingId === currentReview.id}
              onclick={() => void submitReviewAction(currentReview, 'sooner')}
              title="Reset interval and review again tomorrow"
              class="btn preset-tonal h-9 rounded-none px-4 text-xs font-semibold"
            >
              Sooner
            </button>
            <button
              type="button"
              data-review-action="mute"
              disabled={isOffline ||
                reviewingId === currentReview.id ||
                editingId === currentReview.id}
              onclick={() => void submitReviewAction(currentReview, 'mute')}
              title="Keep in archive but stop showing in Daily Review"
              class="btn preset-tonal h-9 rounded-none px-4 text-xs font-medium text-[var(--fmm-ink-muted)]"
            >
              Mute
            </button>
          </div>
        </article>
      {:else}
        <div
          data-review-empty
          class="glass-card rounded-none px-6 py-12 text-center"
        >
          <h2 class="text-base font-semibold text-[var(--fmm-ink)]">
            {isOffline
              ? 'Daily Review is unavailable offline'
              : reviewedToday > 0
                ? 'All caught up for today'
                : 'No highlights due for review'}
          </h2>
          <p class="mx-auto mt-2 max-w-md text-sm text-[var(--fmm-ink-muted)]">
            {#if isOffline}
              Reconnect to load due highlights and record your review actions.
            {:else if reviewedToday > 0}
              You have reviewed {reviewedToday}
              {reviewedToday === 1 ? 'highlight' : 'highlights'} today. Check back
              tomorrow when more passages are due.
            {:else}
              New highlights enter your Daily Review queue one day after they
              are saved.
            {/if}
          </p>
          <button
            type="button"
            data-review-back-to-all
            onclick={() => switchMode('all')}
            class="btn preset-tonal mt-4 h-9 rounded-none px-4 text-xs font-semibold"
          >
            Back to All Highlights
          </button>
        </div>
      {/if}
    </section>
  {:else}
    <form
      class="glass-card mb-6 flex flex-col gap-3 rounded-none p-4 sm:flex-row sm:flex-wrap sm:items-end"
      onsubmit={handleFilterSubmit}
      aria-label="Filter highlights"
    >
      <div class="min-w-0 flex-1 sm:min-w-52">
        <label
          for="highlights-keyword-filter"
          class="mb-1 block text-xs font-medium text-[var(--fmm-ink-muted)]"
        >
          Keyword
        </label>
        <input
          id="highlights-keyword-filter"
          type="search"
          bind:value={keywordInput}
          disabled={isOffline}
          placeholder="Search quotes, notes, or titles..."
          class="input w-full rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 py-2 text-sm text-[var(--fmm-ink)] placeholder:text-[var(--fmm-ink-muted)]"
        />
      </div>

      <div class="w-full sm:w-48">
        <label
          for="highlights-feed-filter"
          class="mb-1 block text-xs font-medium text-[var(--fmm-ink-muted)]"
        >
          Feed
        </label>
        <select
          id="highlights-feed-filter"
          disabled={isOffline}
          {@attach fromAction(syncSelectElementValue, () => ({
            value: selectedFeedId,
            count: data.feeds.length,
          }))}
          onchange={handleFeedChange}
          class="select w-full rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 py-2 text-sm text-[var(--fmm-ink)]"
        >
          <option value="" selected={selectedFeedId === ''}>All feeds</option>
          {#each data.feeds as feed (feed.id)}
            <option value={feed.id} selected={selectedFeedId === feed.id}>
              {feed.title} ({feed.count})
            </option>
          {/each}
        </select>
      </div>

      <div class="w-full sm:w-44">
        <label
          for="highlights-tag-filter"
          class="mb-1 block text-xs font-medium text-[var(--fmm-ink-muted)]"
        >
          Tag
        </label>
        <select
          id="highlights-tag-filter"
          disabled={isOffline}
          {@attach fromAction(syncSelectElementValue, () => ({
            value: selectedTag,
            count: data.tags.length,
          }))}
          onchange={handleTagChange}
          class="select w-full rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 py-2 text-sm text-[var(--fmm-ink)]"
        >
          <option value="" selected={selectedTag === ''}>All tags</option>
          {#each data.tags as tagItem (tagItem.normalizedTag)}
            <option
              value={tagItem.tag}
              selected={normalizeArticleTagKey(selectedTag) ===
                tagItem.normalizedTag}
            >
              {tagItem.tag} ({tagItem.count})
            </option>
          {/each}
        </select>
      </div>

      <div class="flex items-center gap-2">
        <button
          type="submit"
          data-highlights-filter-submit
          disabled={isOffline}
          class="btn preset-filled-primary-500 h-9 rounded-none px-4 text-xs font-semibold"
        >
          Filter
        </button>
        {#if hasActiveFilters}
          <button
            type="button"
            data-highlights-clear-filters
            disabled={isOffline}
            onclick={clearFilters}
            class="btn preset-tonal h-9 rounded-none px-3 text-xs font-medium"
          >
            Clear
          </button>
        {/if}
      </div>
    </form>

    {#if highlights.length === 0}
      <section
        data-highlights-empty
        tabindex="-1"
        class="glass-card rounded-none px-6 py-12 text-center"
      >
        <h2 class="text-base font-semibold text-[var(--fmm-ink)]">
          {hasActiveFilters ? 'No matching highlights' : 'No highlights yet'}
        </h2>
        <p class="mx-auto mt-2 max-w-md text-sm text-[var(--fmm-ink-muted)]">
          {#if hasActiveFilters}
            Try adjusting your keyword, feed, or tag filters to see more saved
            highlights.
          {:else}
            Select text inside any article to highlight a passage and attach a
            note. Your highlights will be collected here for review and Markdown
            export.
          {/if}
        </p>
        {#if hasActiveFilters}
          <button
            type="button"
            data-reset-filters
            disabled={isOffline}
            onclick={clearFilters}
            class="btn preset-tonal mt-4 h-9 rounded-none px-4 text-xs font-semibold"
          >
            Reset filters
          </button>
        {/if}
      </section>
    {:else}
      <ul
        class="flex flex-col divide-y divide-[var(--fmm-rule)] border-y border-[var(--fmm-rule)]"
        data-highlights-list
      >
        {#each highlights as item (item.id)}
          <li
            class="bg-[var(--fmm-surface)] py-5 px-4 sm:px-5"
            data-highlight-card={item.id}
            in:fly={{ y: 8, duration: 180, easing: cubicOut }}
          >
            <blockquote
              class="border-l-2 border-[var(--fmm-accent-rule)] pl-4 text-sm leading-relaxed whitespace-pre-wrap text-[var(--fmm-ink)]"
              data-highlight-quote
            >
              {item.quoteText}
            </blockquote>

            {#if editingId === item.id}
              <div class="mt-4 flex flex-col gap-2.5" data-highlight-editor>
                <label class="sr-only" for={`note-editor-${item.id}`}>
                  Highlight note
                </label>
                <textarea
                  id={`note-editor-${item.id}`}
                  data-highlight-note-input
                  bind:value={noteDraft}
                  maxlength={MAX_HIGHLIGHT_NOTE_LENGTH}
                  rows="3"
                  placeholder="Add a note (optional)..."
                  class="textarea w-full rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 py-2 text-sm text-[var(--fmm-ink)] placeholder:text-[var(--fmm-ink-muted)]"
                ></textarea>
                <div class="flex items-center gap-2">
                  <button
                    type="button"
                    data-save-note
                    disabled={isOffline || savingId === item.id}
                    onclick={() => void saveNote(item)}
                    class="btn preset-filled-primary-500 h-8 rounded-none px-3 text-xs font-semibold"
                  >
                    {savingId === item.id ? 'Saving…' : 'Save note'}
                  </button>
                  <button
                    type="button"
                    data-cancel-note
                    disabled={savingId === item.id}
                    onclick={() => void cancelEditing()}
                    class="btn preset-tonal h-8 rounded-none px-3 text-xs font-medium"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            {:else if item.note}
              <p
                class="mt-3 rounded-none bg-[var(--fmm-surface)] px-3.5 py-2.5 text-sm whitespace-pre-wrap text-[var(--fmm-ink-secondary)]"
                data-highlight-note
              >
                {item.note}
              </p>
            {/if}

            <div
              class="mt-4 flex flex-col gap-3 border-t border-[var(--fmm-rule)] pt-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div class="min-w-0 flex-1">
                <div
                  class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
                >
                  <a
                    href={`/articles/${encodeURIComponent(item.articleId)}?from=${encodeURIComponent(returnPath)}`}
                    data-highlight-article-link
                    class="font-semibold text-[var(--fmm-accent-fg)] hover:underline"
                  >
                    {item.articleTitle || 'Untitled'}
                  </a>
                  <span class="text-[var(--fmm-ink-muted)]" aria-hidden="true">
                    ·
                  </span>
                  <span class="text-[var(--fmm-ink-muted)]" data-highlight-feed>
                    {item.feedTitle}
                  </span>
                  <span class="text-[var(--fmm-ink-muted)]" aria-hidden="true">
                    ·
                  </span>
                  <time
                    datetime={new Date(item.createdAt).toISOString()}
                    class="text-[var(--fmm-ink-muted)]"
                  >
                    {formatHighlightDate(item.createdAt)}
                  </time>
                </div>

                {#if item.articleTags.length > 0}
                  <div class="mt-2 flex flex-wrap gap-1.5">
                    {#each item.articleTags as articleTag (articleTag)}
                      <button
                        type="button"
                        data-highlight-tag-chip
                        disabled={isOffline}
                        onclick={() => {
                          if (isOffline) return;
                          selectedTag = articleTag;
                          navigateWithFilters({ tag: articleTag });
                        }}
                        class="inline-flex items-center justify-center rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--fmm-ink-secondary)] transition hover:border-[var(--fmm-accent-border)] hover:text-[var(--fmm-accent-fg)]"
                      >
                        #{articleTag}
                      </button>
                    {/each}
                  </div>
                {/if}
              </div>

              <div class="flex shrink-0 items-center gap-2">
                {#if editingId !== item.id}
                  <button
                    type="button"
                    data-edit-note
                    disabled={isOffline}
                    onclick={() => void startEditing(item)}
                    class="btn preset-tonal h-8 rounded-none px-3 text-xs font-medium"
                  >
                    {item.note ? 'Edit note' : 'Add note'}
                  </button>
                {/if}
                {#if item.reviewMuted}
                  <button
                    type="button"
                    data-resume-review
                    disabled={isOffline || resumingId === item.id}
                    onclick={() => void resumeReview(item)}
                    class="btn preset-tonal h-8 rounded-none px-3 text-xs font-medium"
                  >
                    Resume review
                  </button>
                {/if}
                <button
                  type="button"
                  data-delete-highlight
                  disabled={isOffline || deletingId === item.id}
                  onclick={() => void deleteHighlight(item)}
                  class="btn preset-tonal h-8 rounded-none px-3 text-xs font-medium text-[var(--fmm-error-fg)] hover:bg-[var(--fmm-error-bg)]"
                >
                  {deletingId === item.id ? 'Deleting…' : 'Delete'}
                </button>
              </div>
            </div>
          </li>
        {/each}
      </ul>

      {#if hasMore && nextCursor}
        <div class="mt-6 flex justify-center">
          <button
            type="button"
            data-load-more-highlights
            disabled={isOffline || loadingMore}
            onclick={() => void loadMore()}
            class="btn preset-tonal h-10 rounded-none px-5 text-xs font-semibold"
          >
            {loadingMore ? 'Loading…' : 'Load more highlights'}
          </button>
        </div>
      {/if}
    {/if}
  {/if}
</div>
