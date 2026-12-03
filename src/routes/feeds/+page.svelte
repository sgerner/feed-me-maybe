<script lang="ts">
  import { getContext, tick } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { fade, fly } from 'svelte/transition';
  import { refreshAll } from '$app/navigation';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import { importOpmlWithToasts, type OpmlImportResult } from '#lib/feeds.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import {
    createFocusGuard,
    findElementById,
    focusElement,
    focusFirstAvailable,
    isFocusWithin,
  } from '#lib/utils/focus.ts';
  import {
    hasShortcutModifiers,
    isEditableTarget,
    isModalTargetOrOpen,
  } from '#lib/utils/keyboard-shortcuts.ts';

  type Feed = {
    id: string;
    url: string;
    title?: string | null;
    category?: string | null;
    icon_url?: string | null;
    enabled: boolean | number;
    error_count: number;
    poll_suspended_reason?: string | null;
    last_http_status?: number | null;
    redirected_from_url?: string | null;
    last_fetch_status?: string | null;
    last_fetch_at?: number | null;
    last_error?: string | null;
    health_status?: string;
    health_stale?: boolean;
    unread_count: number;
    saved_count?: number;
    visible_count: number;
    last_published_at?: number | null;
  };

  type StatusFilter = 'all' | 'active' | 'suspended' | 'paused' | 'errored';
  type FeedSort = 'category' | 'errors' | 'oldest_post' | 'last_sync';

  const SORT_OPTIONS: Array<{ value: FeedSort; label: string }> = [
    { value: 'category', label: 'Category' },
    { value: 'errors', label: 'Errors' },
    { value: 'oldest_post', label: 'Oldest post' },
    { value: 'last_sync', label: 'Last sync' },
  ];

  let { data }: { data: { feeds: Feed[]; userId?: string } } = $props();
  let query = $state('');
  let statusFilter = $state<StatusFilter>('all');
  let sortBy = $state<FeedSort>('category');
  let selectedIds = $state<string[]>([]);
  let batchCategory = $state('');
  let batchPending = $state(false);
  let confirmingBatchDelete = $state(false);
  let feedsHeadingEl = $state<HTMLHeadingElement | null>(null);
  let searchInputEl = $state<HTMLInputElement | null>(null);
  let selectShownButtonEl = $state<HTMLButtonElement | null>(null);
  let importOpmlButtonEl = $state<HTMLButtonElement | null>(null);
  let bulkActionsEl = $state<HTMLDivElement | null>(null);
  let batchConfirmDialogEl = $state<HTMLDivElement | null>(null);
  let batchDeleteButtonEl = $state<HTMLButtonElement | null>(null);
  let batchCancelButtonEl = $state<HTMLButtonElement | null>(null);
  let importingOpml = $state(false);
  let opmlImportResult = $state<OpmlImportResult | null>(null);
  let opmlImportError = $state('');
  let opmlErrorsOpen = $state(false);
  let opmlErrorsDetailsEl = $state<HTMLDetailsElement | null>(null);
  let editingCategoryFeedId = $state<string | null>(null);
  let editingCategoryValue = $state('');
  let savingCategory = $state(false);

  const openAddFeed = getContext<() => void>('openAddFeed');

  $effect(() => {
    const validIds = new Set(data.feeds.map((feed) => feed.id));
    const pruned = selectedIds.filter((id) => validIds.has(id));
    if (pruned.length !== selectedIds.length) {
      selectedIds = pruned;
      if (pruned.length === 0) {
        confirmingBatchDelete = false;
      }
    }
    if (editingCategoryFeedId && !validIds.has(editingCategoryFeedId)) {
      editingCategoryFeedId = null;
      editingCategoryValue = '';
    }
  });

  $effect(() => {
    if (!confirmingBatchDelete && !editingCategoryFeedId) return;

    const handleKeydown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        hasShortcutModifiers(event)
      ) {
        return;
      }
      if (isModalTargetOrOpen(event.target)) return;

      const categoryInput = editingCategoryFeedId
        ? document.getElementById(
            `feed-category-input-${editingCategoryFeedId}`,
          )
        : null;
      const activeEl = document.activeElement;
      const isEditingCategoryInput =
        categoryInput !== null &&
        (event.target === categoryInput || activeEl === categoryInput);

      if (isEditingCategoryInput) {
        if (savingCategory) return;
        event.preventDefault();
        void cancelCategoryEdit();
        return;
      }

      if (
        isEditableTarget(event.target) ||
        (activeEl && isEditableTarget(activeEl))
      ) {
        return;
      }

      if (confirmingBatchDelete) {
        if (batchPending) return;
        event.preventDefault();
        void cancelBatchDelete();
        return;
      }

      if (editingCategoryFeedId) {
        if (savingCategory) return;
        event.preventDefault();
        void cancelCategoryEdit();
      }
    };

    document.addEventListener('keydown', handleKeydown);
    return () => {
      document.removeEventListener('keydown', handleKeydown);
    };
  });

  function isSuspendedFeed(feed: Feed): boolean {
    return Boolean(feed.enabled) && Boolean(feed.poll_suspended_reason?.trim());
  }

  function isErroredFeed(feed: Feed): boolean {
    if (!feed.enabled || isSuspendedFeed(feed)) return false;
    return (
      feed.health_status === 'error' ||
      Number(feed.error_count || 0) > 0 ||
      feed.last_fetch_status === 'error'
    );
  }

  function matchesStatusFilter(feed: Feed, filter: StatusFilter): boolean {
    if (filter === 'active')
      return Boolean(feed.enabled) && !isSuspendedFeed(feed);
    if (filter === 'suspended') return isSuspendedFeed(feed);
    if (filter === 'paused') return !feed.enabled;
    if (filter === 'errored') return isErroredFeed(feed);
    return true;
  }

  const statusCounts = $derived({
    all: data.feeds.length,
    active: data.feeds.filter(
      (feed) => Boolean(feed.enabled) && !isSuspendedFeed(feed),
    ).length,
    suspended: data.feeds.filter((feed) => isSuspendedFeed(feed)).length,
    paused: data.feeds.filter((feed) => !feed.enabled).length,
    errored: data.feeds.filter((feed) => isErroredFeed(feed)).length,
  });

  const existingCategories = $derived(
    Array.from(
      new Set(
        data.feeds
          .map((feed) => feed.category?.trim() || '')
          .filter((value) => value.length > 0),
      ),
    ).sort((a, b) => a.localeCompare(b)),
  );

  const filteredFeeds = $derived(
    data.feeds.filter((feed) => {
      if (!matchesStatusFilter(feed, statusFilter)) return false;
      const needle = query.trim().toLowerCase();
      if (!needle) return true;
      return [feed.title, feed.url, feed.category, feed.redirected_from_url]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(needle));
    }),
  );

  function compareFeedTitle(a: Feed, b: Feed): number {
    return feedLabel(a).localeCompare(feedLabel(b), undefined, {
      sensitivity: 'base',
    });
  }

  const sortedFeeds = $derived.by(() => {
    const list = [...filteredFeeds];
    if (sortBy === 'errors') {
      return list.sort((a, b) => {
        const errDiff = Number(b.error_count || 0) - Number(a.error_count || 0);
        if (errDiff !== 0) return errDiff;
        const attentionDiff =
          Number(isSuspendedFeed(b) || isErroredFeed(b)) -
          Number(isSuspendedFeed(a) || isErroredFeed(a));
        if (attentionDiff !== 0) return attentionDiff;
        return compareFeedTitle(a, b);
      });
    }
    if (sortBy === 'oldest_post') {
      return list.sort((a, b) => {
        const aPub = a.last_published_at ?? Number.POSITIVE_INFINITY;
        const bPub = b.last_published_at ?? Number.POSITIVE_INFINITY;
        if (aPub !== bPub) return aPub - bPub;
        return compareFeedTitle(a, b);
      });
    }
    if (sortBy === 'last_sync') {
      return list.sort((a, b) => {
        const aSync = a.last_fetch_at ?? -1;
        const bSync = b.last_fetch_at ?? -1;
        if (bSync !== aSync) return bSync - aSync;
        return compareFeedTitle(a, b);
      });
    }
    return list;
  });

  const groupedFeeds = $derived.by(() => {
    const groups: Record<string, Feed[]> = Object.create(null);
    for (const feed of sortedFeeds) {
      const name = feed.category?.trim() || 'Unsorted';
      const group = groups[name] || (groups[name] = []);
      group.push(feed);
    }
    return Object.entries(groups);
  });

  const totalUnread = $derived(
    data.feeds.reduce(
      (sum, feed) =>
        feed.enabled ? sum + Number(feed.unread_count || 0) : sum,
      0,
    ),
  );
  const filteredUnread = $derived(
    filteredFeeds.reduce(
      (sum, feed) =>
        feed.enabled ? sum + Number(feed.unread_count || 0) : sum,
      0,
    ),
  );

  const selectedSet = $derived(new Set(selectedIds));
  const selectedSavedCount = $derived(
    data.feeds.reduce(
      (sum, feed) =>
        selectedSet.has(feed.id) ? sum + Number(feed.saved_count || 0) : sum,
      0,
    ),
  );
  const allFilteredSelected = $derived(
    filteredFeeds.length > 0 &&
      filteredFeeds.every((feed) => selectedSet.has(feed.id)),
  );

  function toggleSelect(feedId: string) {
    confirmingBatchDelete = false;
    if (selectedSet.has(feedId)) {
      selectedIds = selectedIds.filter((id) => id !== feedId);
    } else {
      selectedIds = [...selectedIds, feedId];
    }
  }

  function toggleSelectAllFiltered() {
    confirmingBatchDelete = false;
    if (allFilteredSelected) {
      const filteredSet = new Set(filteredFeeds.map((feed) => feed.id));
      selectedIds = selectedIds.filter((id) => !filteredSet.has(id));
    } else {
      const merged = new SvelteSet(selectedIds);
      for (const feed of filteredFeeds) merged.add(feed.id);
      selectedIds = [...merged];
    }
  }

  function resetSelectionState() {
    selectedIds = [];
    batchCategory = '';
    confirmingBatchDelete = false;
  }

  async function clearSelection(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(bulkActionsEl ?? trigger);
    resetSelectionState();
    await tick();
    focusGuard.restore([
      () => selectShownButtonEl,
      () => searchInputEl,
      () => feedsHeadingEl,
    ]);
  }

  async function clearFilters(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(trigger);
    query = '';
    statusFilter = 'all';
    sortBy = 'category';
    await tick();
    focusGuard.restore([() => searchInputEl, () => feedsHeadingEl]);
  }

  async function requestBatchDelete() {
    if (selectedIds.length === 0 || batchPending) return;
    confirmingBatchDelete = true;
    await tick();
    batchCancelButtonEl?.focus();
  }

  async function cancelBatchDelete() {
    if (batchPending) return;
    confirmingBatchDelete = false;
    await tick();
    batchDeleteButtonEl?.focus();
  }

  async function runBatchAction(
    action: 'enable' | 'disable' | 'set_category' | 'delete',
    triggerEl?: HTMLElement | null,
  ) {
    if (selectedIds.length === 0 || batchPending) return;
    const activeTrigger = isFocusWithin(bulkActionsEl)
      ? (document.activeElement as HTMLElement | null)
      : (triggerEl ?? null);
    const guardOrigin =
      action === 'delete' || isFocusWithin(batchConfirmDialogEl)
        ? (batchConfirmDialogEl ?? bulkActionsEl ?? triggerEl)
        : (bulkActionsEl ?? triggerEl);
    const focusGuard = createFocusGuard(guardOrigin);
    confirmingBatchDelete = false;

    let succeeded = false;
    batchPending = true;
    try {
      const payload: Record<string, unknown> = {
        feedIds: selectedIds,
        action,
      };
      if (action === 'set_category') {
        payload.category = batchCategory.trim();
      }
      const res = await fetchWithCsrf('/api/feeds/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const result = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(result?.error || 'Batch update failed');
      }
      const count = Number(result?.updated ?? selectedIds.length);
      const label =
        action === 'enable'
          ? `Enabled ${count} ${count === 1 ? 'feed' : 'feeds'}`
          : action === 'disable'
            ? `Paused ${count} ${count === 1 ? 'feed' : 'feeds'}`
            : action === 'set_category'
              ? `Updated category for ${count} ${count === 1 ? 'feed' : 'feeds'}`
              : `Deleted ${count} ${count === 1 ? 'feed' : 'feeds'}`;
      addToast(label, 'success');
      resetSelectionState();
      succeeded = true;
      try {
        await refreshAll();
      } catch {
        // Keep post-mutation state and focus restoration if background refresh fails.
      }
    } catch (error) {
      addToast(
        error instanceof Error ? error.message : 'Batch update failed',
        'error',
      );
    } finally {
      batchPending = false;
    }

    await tick();
    if (succeeded) {
      focusGuard.restore([() => feedsHeadingEl, () => searchInputEl]);
    } else if (action === 'delete') {
      focusGuard.restore([
        () => batchDeleteButtonEl,
        () => selectShownButtonEl,
        () => searchInputEl,
        () => feedsHeadingEl,
      ]);
    } else {
      focusGuard.restore([
        activeTrigger,
        triggerEl,
        () => selectShownButtonEl,
        () => searchInputEl,
        () => feedsHeadingEl,
      ]);
    }
  }

  async function startCategoryEdit(feed: Feed) {
    if (savingCategory) return;
    editingCategoryFeedId = feed.id;
    editingCategoryValue = feed.category?.trim() || '';
    await tick();
    focusElement(() => findElementById(`feed-category-input-${feed.id}`));
  }

  async function cancelCategoryEdit() {
    if (savingCategory) return;
    const feedId = editingCategoryFeedId;
    editingCategoryFeedId = null;
    editingCategoryValue = '';
    if (!feedId) return;
    await tick();
    if (!focusElement(() => findElementById(`feed-edit-category-${feedId}`))) {
      focusFirstAvailable([() => searchInputEl, () => feedsHeadingEl]);
    }
  }

  async function saveCategoryEdit(feedId: string, event: SubmitEvent) {
    event.preventDefault();
    if (savingCategory) return;
    const form =
      event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    const activeControl =
      form && isFocusWithin(form)
        ? (document.activeElement as HTMLElement | null)
        : 'submitter' in event && event.submitter instanceof HTMLElement
          ? event.submitter
          : null;
    const focusGuard = createFocusGuard(form ?? activeControl);

    let saved = false;
    savingCategory = true;
    try {
      const res = await fetchWithCsrf(`/api/feeds/${feedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ category: editingCategoryValue.trim() }),
      });
      const result = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(result?.error || 'Failed to update category');
      }
      addToast('Category updated', 'success');
      editingCategoryFeedId = null;
      editingCategoryValue = '';
      saved = true;
      try {
        await refreshAll();
      } catch {
        // Keep post-save state and focus restoration if background refresh fails.
      }
    } catch (error) {
      addToast(
        error instanceof Error ? error.message : 'Failed to update category',
        'error',
      );
    } finally {
      savingCategory = false;
    }

    await tick();
    if (saved) {
      focusGuard.restore([
        () => findElementById(`feed-edit-category-${feedId}`),
        () => searchInputEl,
        () => feedsHeadingEl,
      ]);
    } else {
      focusGuard.restore([
        activeControl,
        () => findElementById(`feed-category-input-${feedId}`),
        () => searchInputEl,
        () => feedsHeadingEl,
      ]);
    }
  }

  async function dismissOpmlSummary(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(trigger);
    opmlImportResult = null;
    opmlImportError = '';
    opmlErrorsOpen = false;
    await tick();
    focusGuard.restore([
      () => importOpmlButtonEl,
      () => searchInputEl,
      () => feedsHeadingEl,
    ]);
  }

  function importOpml(
    event: MouseEvent & { currentTarget: HTMLButtonElement },
  ) {
    if (
      importingOpml ||
      event.currentTarget.getAttribute('aria-disabled') === 'true'
    ) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const triggerButton = event.currentTarget;
    importOpmlWithToasts({
      userScope: String(data.userId || 'admin'),
      isBusy: () => importingOpml,
      setBusy: (busy) => {
        importingOpml = busy;
      },
      onStart: () => {
        opmlImportResult = null;
        opmlImportError = '';
        opmlErrorsOpen = false;
      },
      onError: (message) => {
        opmlImportError = message;
      },
      onResult: (result) => {
        opmlImportResult = result;
        opmlErrorsOpen =
          result.added + result.updated === 0 && result.errors.length > 0;
      },
      onInspectErrors: async () => {
        opmlErrorsOpen = true;
        await tick();
        opmlErrorsDetailsEl?.scrollIntoView?.({
          behavior: 'smooth',
          block: 'nearest',
        });
        (
          opmlErrorsDetailsEl?.querySelector('summary') as HTMLElement | null
        )?.focus();
      },
      onImported: async () => {
        try {
          await refreshAll();
        } catch {
          // Keep post-import state and focus restoration if background refresh fails.
        }
      },
      trigger: () => importOpmlButtonEl ?? triggerButton,
      fallbackFocus: [() => searchInputEl, () => feedsHeadingEl],
    });
  }

  function feedLabel(feed: Feed): string {
    return feed.title?.trim() || new URL(feed.url).hostname;
  }

  function statusLabel(feed: Feed): string {
    if (!feed.enabled || feed.health_status === 'disabled') return 'Paused';
    if (
      feed.health_status === 'fetching' ||
      feed.last_fetch_status === 'fetching'
    ) {
      return 'Syncing';
    }
    if (feed.health_status === 'queued') return 'Queued';
    if (feed.poll_suspended_reason === 'gone_410') return 'Retired (410)';
    if (feed.poll_suspended_reason === 'auth_redirect') return 'Reauth needed';
    if (feed.poll_suspended_reason?.trim()) return 'Auto-paused';
    switch (feed.health_status) {
      case 'error':
        return 'Needs attention';
      case 'stale':
        return 'Stale';
      case 'never':
        return 'Waiting for first sync';
      case 'healthy':
        return 'Healthy';
      default:
        if (feed.error_count > 0 || feed.last_fetch_status === 'error')
          return 'Needs attention';
        if (feed.health_stale) return 'Stale';
        if (feed.last_fetch_status === 'success') return 'Healthy';
        return 'Waiting for first sync';
    }
  }

  function statusClass(feed: Feed): string {
    if (!feed.enabled || feed.health_status === 'disabled') {
      return 'text-surface-300 bg-surface-200/10';
    }
    if (
      feed.health_status === 'fetching' ||
      feed.last_fetch_status === 'fetching' ||
      feed.health_status === 'queued'
    ) {
      return 'text-primary-300 bg-primary-500/10';
    }
    if (feed.poll_suspended_reason === 'gone_410') {
      return 'text-error-300 bg-error-500/10';
    }
    if (feed.poll_suspended_reason?.trim()) {
      return 'text-warning-300 bg-warning-500/10';
    }
    switch (feed.health_status) {
      case 'error':
        return 'text-error-300 bg-error-500/10';
      case 'healthy':
        return 'text-success-300 bg-success-500/10';
      case 'stale':
        return 'text-warning-300 bg-warning-500/10';
      case 'never':
        return 'text-surface-300 bg-white/10';
      default:
        if (feed.error_count > 0 || feed.last_fetch_status === 'error') {
          return 'text-error-300 bg-error-500/10';
        }
        if (feed.health_stale) return 'text-warning-300 bg-warning-500/10';
        if (feed.last_fetch_status === 'success')
          return 'text-success-300 bg-success-500/10';
        return 'text-surface-300 bg-white/10';
    }
  }

  function safeHostname(rawUrl?: string | null): string {
    if (!rawUrl) return '';
    try {
      return new URL(rawUrl).hostname;
    } catch {
      return rawUrl;
    }
  }

  function relativeTime(value?: number | null): string {
    if (!value) return 'Never synced';
    const minutes = Math.max(0, Math.floor((Date.now() - value) / 60000));
    if (minutes < 1) return 'Just now';
    if (minutes < 60) return `${minutes}m ago`;
    if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
    return `${Math.floor(minutes / 1440)}d ago`;
  }

  function relativePostTime(value?: number | null): string {
    if (!value) return 'None';
    const minutes = Math.max(0, Math.floor((Date.now() - value) / 60000));
    if (minutes < 60) return `${Math.max(1, minutes)}m ago`;
    if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
    const days = Math.floor(minutes / 1440);
    if (days < 365) return `${days}d ago`;
    return `${Math.floor(days / 365)}y ago`;
  }
</script>

<svelte:head>
  <title>Feeds · Feed Me Maybe</title>
  <meta
    name="description"
    content="Organize your sources, watch feed health, and jump straight into unread stories."
  />
</svelte:head>

<datalist id="feed-categories">
  {#each existingCategories as cat (cat)}
    <option value={cat}></option>
  {/each}
</datalist>

<div class="mx-auto max-w-7xl">
  <div
    class="mb-6 flex flex-col gap-5 md:flex-row md:items-end md:justify-between"
  >
    <div>
      <p class="eyebrow text-primary-300">Manage your feeds</p>
      <h1
        id="feeds-heading"
        class="section-title"
        bind:this={feedsHeadingEl}
        tabindex="-1"
      >
        Feeds
      </h1>
      <p
        class="section-subtitle"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {#if query.trim() || statusFilter !== 'all'}
          {filteredFeeds.length} of {data.feeds.length} feeds match · {filteredUnread}
          unread stories.
        {:else}
          {data.feeds.length} feeds · {totalUnread} unread stories.
        {/if}
      </p>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        class="btn preset-filled-primary-500"
        onclick={openAddFeed}>Add feed</button
      >
      <button
        bind:this={importOpmlButtonEl}
        type="button"
        class="btn preset-tonal {importingOpml ? 'cursor-not-allowed' : ''}"
        aria-disabled={importingOpml}
        aria-busy={importingOpml}
        onclick={importOpml}
      >
        <span class={importingOpml ? 'opacity-65' : undefined}>
          {importingOpml ? 'Importing…' : 'Import OPML'}
        </span>
      </button>
      <a href="/api/opml/export" class="btn preset-tonal no-underline">
        Export OPML
      </a>
      <label class="relative block w-full md:w-72">
        <span class="sr-only">Search feeds</span>
        <svg
          class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-surface-300"
          xmlns="http://www.w3.org/2000/svg"
          width="17"
          height="17"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          ><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></svg
        >
        <input
          bind:this={searchInputEl}
          class="input glass-input w-full pl-10"
          type="search"
          bind:value={query}
          placeholder="Search feeds"
        />
      </label>
    </div>
  </div>

  {#if opmlImportError}
    <div
      class="glass-card mb-6 border border-error-500/30 bg-error-500/10 p-4 text-xs text-error-200"
      role="alert"
    >
      <div class="flex items-start justify-between gap-3">
        <p class="leading-5">{opmlImportError}</p>
        <button
          type="button"
          class="btn preset-tonal min-h-6 min-w-6 shrink-0 px-2.5 py-1 text-xs"
          onclick={(event) => void dismissOpmlSummary(event.currentTarget)}
        >
          Dismiss
        </button>
      </div>
    </div>
  {:else if opmlImportResult}
    <div
      class="glass-card mb-6 border p-4 text-xs {opmlImportResult.errors
        .length > 0 && opmlImportResult.added + opmlImportResult.updated === 0
        ? 'border-error-500/30 bg-error-500/10 text-surface-100'
        : opmlImportResult.errors.length > 0
          ? 'border-warning-500/30 bg-warning-500/10 text-surface-100'
          : 'border-white/10 text-surface-100'}"
      role={opmlImportResult.errors.length > 0 ? 'alert' : 'status'}
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="font-semibold text-surface-50">
          {#if opmlImportResult.errors.length > 0 && opmlImportResult.added + opmlImportResult.updated > 0}
            OPML import partially completed
          {:else if opmlImportResult.errors.length > 0}
            OPML import could not add subscriptions
          {:else if opmlImportResult.added + opmlImportResult.updated > 0}
            OPML import summary
          {:else}
            All OPML subscriptions already up to date
          {/if}
        </p>
        <button
          type="button"
          class="btn preset-tonal min-h-6 min-w-6 shrink-0 px-2.5 py-1 text-xs"
          onclick={(event) => void dismissOpmlSummary(event.currentTarget)}
        >
          Dismiss
        </button>
      </div>
      <p class="mt-1.5 text-surface-200">
        <span>{opmlImportResult.added} added</span>
        <span aria-hidden="true"> · </span>
        <span>{opmlImportResult.updated} updated</span>
        <span aria-hidden="true"> · </span>
        <span>{opmlImportResult.unchanged} unchanged</span>
        <span aria-hidden="true"> · </span>
        <span
          class={opmlImportResult.errors.length > 0
            ? 'font-semibold text-error-300'
            : ''}
        >
          {opmlImportResult.errors.length} failed
        </span>
      </p>
      {#if opmlImportResult.errors.length > 0}
        <details
          bind:this={opmlErrorsDetailsEl}
          bind:open={opmlErrorsOpen}
          class="mt-3 rounded border border-white/10 bg-black/20 p-2.5"
        >
          <summary
            class="flex min-h-6 cursor-pointer items-center justify-between gap-2 font-medium text-surface-100"
          >
            <span>
              {opmlImportResult.errors.length} failed {opmlImportResult.errors
                .length === 1
                ? 'subscription'
                : 'subscriptions'} — view error details
            </span>
          </summary>
          <ul class="mt-2 list-disc space-y-1.5 pl-5 text-surface-200">
            {#each opmlImportResult.errors as err, idx (`${idx}:${err}`)}
              <li class="break-words leading-5">{err}</li>
            {/each}
          </ul>
        </details>
      {/if}
    </div>
  {/if}

  {#if data.feeds.length > 0}
    <div class="mb-6 flex flex-wrap items-center justify-between gap-3">
      <div
        class="flex flex-wrap items-center gap-2"
        role="group"
        aria-label="Filter feeds by status"
      >
        {#each [{ key: 'all', label: 'All', count: statusCounts.all }, { key: 'active', label: 'Active', count: statusCounts.active }, { key: 'suspended', label: 'Suspended', count: statusCounts.suspended }, { key: 'paused', label: 'Paused', count: statusCounts.paused }, { key: 'errored', label: 'Errored', count: statusCounts.errored }] as tab (tab.key)}
          <button
            type="button"
            class="btn px-3 py-1.5 text-xs {statusFilter === tab.key
              ? 'preset-filled-primary-500'
              : 'preset-tonal'}"
            aria-pressed={statusFilter === tab.key}
            onclick={() => (statusFilter = tab.key as StatusFilter)}
          >
            {tab.label} ({tab.count})
          </button>
        {/each}
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <div
          class="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label="Sort feeds"
        >
          <span class="mr-1 text-xs text-surface-300">Sort:</span>
          {#each SORT_OPTIONS as option (option.value)}
            <button
              type="button"
              class="btn px-2.5 py-1.5 text-xs {sortBy === option.value
                ? 'preset-filled-primary-500'
                : 'preset-tonal'}"
              aria-pressed={sortBy === option.value}
              onclick={() => (sortBy = option.value)}
            >
              {option.label}
            </button>
          {/each}
        </div>

        {#if filteredFeeds.length > 0}
          <button
            bind:this={selectShownButtonEl}
            type="button"
            class="btn preset-tonal px-3 py-1.5 text-xs"
            onclick={toggleSelectAllFiltered}
          >
            {allFilteredSelected ? 'Deselect shown' : 'Select shown'}
          </button>
        {/if}
      </div>
    </div>
  {/if}

  {#if selectedIds.length > 0}
    <div
      bind:this={bulkActionsEl}
      class="glass-card mb-6 flex flex-col gap-3 p-4 lg:flex-row lg:items-center lg:justify-between"
      role="region"
      aria-label="Bulk feed actions"
      in:fly={{ y: -8, duration: 180 }}
    >
      <div class="flex items-center gap-3">
        <span class="text-sm font-semibold text-surface-100">
          {selectedIds.length}
          {selectedIds.length === 1 ? 'feed' : 'feeds'} selected
        </span>
        <button
          type="button"
          class="text-xs text-surface-300 underline underline-offset-2 hover:text-surface-100"
          onclick={(event) => void clearSelection(event.currentTarget)}
          disabled={batchPending}
        >
          Clear
        </button>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="btn preset-tonal px-3 py-1.5 text-xs"
          onclick={(event) =>
            void runBatchAction('enable', event.currentTarget)}
          disabled={batchPending}
        >
          Enable
        </button>
        <button
          type="button"
          class="btn preset-tonal px-3 py-1.5 text-xs"
          onclick={(event) =>
            void runBatchAction('disable', event.currentTarget)}
          disabled={batchPending}
        >
          Pause
        </button>
        <form
          class="flex items-center gap-2"
          onsubmit={(event) => {
            event.preventDefault();
            const submitter =
              'submitter' in event && event.submitter instanceof HTMLElement
                ? event.submitter
                : event.currentTarget;
            void runBatchAction('set_category', submitter);
          }}
        >
          <input
            type="text"
            class="input glass-input w-40 py-1.5 text-xs"
            list="feed-categories"
            bind:value={batchCategory}
            placeholder="Category (empty clears)"
            aria-label="Category for selected feeds"
            disabled={batchPending}
          />
          <button
            type="submit"
            class="btn preset-tonal px-3 py-1.5 text-xs"
            disabled={batchPending}
          >
            Set category
          </button>
        </form>
        <button
          type="button"
          class="btn preset-tonal-error px-3 py-1.5 text-xs"
          bind:this={batchDeleteButtonEl}
          onclick={requestBatchDelete}
          disabled={batchPending}
        >
          Delete
        </button>
      </div>
    </div>

    {#if confirmingBatchDelete}
      <div
        bind:this={batchConfirmDialogEl}
        class="glass-card mb-6 flex flex-col gap-3 border border-error-500/30 bg-error-500/10 p-4 md:flex-row md:items-center md:justify-between"
        role="alertdialog"
        aria-labelledby="confirm-batch-delete-heading"
        aria-describedby={selectedSavedCount > 0
          ? 'confirm-batch-delete-description confirm-batch-delete-warning'
          : 'confirm-batch-delete-description'}
      >
        <div class="text-sm text-surface-100">
          <h2
            id="confirm-batch-delete-heading"
            class="text-sm font-semibold text-error-300"
          >
            Confirm feed deletion
          </h2>
          <p id="confirm-batch-delete-description" class="mt-1">
            Delete {selectedIds.length} selected {selectedIds.length === 1
              ? 'feed'
              : 'feeds'}? All of their articles will be removed.
          </p>
          {#if selectedSavedCount > 0}
            <p
              id="confirm-batch-delete-warning"
              class="mt-1 text-xs font-medium text-warning-300"
            >
              Warning: This will permanently delete {selectedSavedCount} saved {selectedSavedCount ===
              1
                ? 'bookmark'
                : 'bookmarks'} stored in {selectedIds.length === 1
                ? 'this feed'
                : 'these feeds'}.
            </p>
          {/if}
        </div>
        <div class="flex items-center gap-2">
          <button
            type="button"
            class="btn preset-tonal-error px-3 py-1.5 text-xs"
            onclick={(event) =>
              void runBatchAction('delete', event.currentTarget)}
            disabled={batchPending}
          >
            Confirm delete
          </button>
          <button
            type="button"
            class="btn preset-tonal px-3 py-1.5 text-xs"
            bind:this={batchCancelButtonEl}
            onclick={cancelBatchDelete}
            disabled={batchPending}
          >
            Cancel
          </button>
        </div>
      </div>
    {/if}
  {/if}

  {#snippet feedCard(feed: Feed, index: number)}
    <div
      class="glass-card glass-card-hover group flex min-h-44 min-w-0 flex-col p-4"
      in:fly={{
        y: 8,
        duration: 260,
        delay: Math.min(index * 25, 160),
      }}
    >
      <div class="flex items-start justify-between gap-2">
        <div class="flex min-w-0 items-start gap-2.5">
          <input
            type="checkbox"
            class="checkbox mt-2 shrink-0"
            checked={selectedSet.has(feed.id)}
            onchange={() => toggleSelect(feed.id)}
            aria-label="Select {feedLabel(feed)}"
          />
          <a
            href="/feeds/{feed.id}"
            class="flex min-w-0 items-center gap-3 no-underline"
          >
            <span
              class="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-md bg-white/5 ring-1 ring-white/10"
            >
              {#if feed.icon_url}
                <img
                  src={feed.icon_url}
                  alt=""
                  class="h-full w-full object-contain"
                  loading="lazy"
                  decoding="async"
                />
              {:else}
                <span class="text-lg text-primary-300">✦</span>
              {/if}
            </span>
            <div class="min-w-0">
              <h3
                class="truncate font-semibold text-surface-100 transition-colors group-hover:text-primary-300"
              >
                {feedLabel(feed)}
              </h3>
              <p class="truncate text-xs text-surface-300">
                {safeHostname(feed.url)}
              </p>
              {#if feed.redirected_from_url}
                <p
                  class="truncate text-[11px] text-surface-400"
                  title="Migrated from {feed.redirected_from_url}"
                >
                  Migrated from {safeHostname(feed.redirected_from_url)}
                </p>
              {/if}
            </div>
          </a>
        </div>
        <span
          class="shrink-0 rounded-full px-2 py-1 text-[10px] font-semibold uppercase tracking-wider {statusClass(
            feed,
          )}">{statusLabel(feed)}</span
        >
      </div>

      <div class="my-3">
        {#if editingCategoryFeedId === feed.id}
          <form
            class="flex items-center gap-2"
            onsubmit={(event) => void saveCategoryEdit(feed.id, event)}
          >
            <input
              id="feed-category-input-{feed.id}"
              type="text"
              class="input glass-input min-w-0 flex-1 py-1 text-xs"
              list="feed-categories"
              bind:value={editingCategoryValue}
              placeholder="Category (empty for Unsorted)"
              aria-label="Category for {feedLabel(feed)}"
              disabled={savingCategory}
            />
            <button
              type="submit"
              class="btn preset-filled-primary-500 min-h-6 min-w-6 px-2.5 py-1 text-xs"
              disabled={savingCategory}
            >
              Save
            </button>
            <button
              type="button"
              class="btn preset-tonal min-h-6 min-w-6 px-2.5 py-1 text-xs"
              onclick={cancelCategoryEdit}
              disabled={savingCategory}
            >
              Cancel
            </button>
          </form>
        {:else}
          <div class="flex items-center justify-between gap-2 text-xs">
            <span class="min-w-0 truncate text-surface-300">
              Category: {feed.category?.trim() || 'Unsorted'} · Last post: {relativePostTime(
                feed.last_published_at,
              )}{#if Number(feed.saved_count || 0) > 0}
                · {feed.saved_count} saved{/if}
            </span>
            <button
              id="feed-edit-category-{feed.id}"
              type="button"
              class="btn preset-tonal inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center px-2.5 py-1 text-xs"
              onclick={() => void startCategoryEdit(feed)}
            >
              Edit category
            </button>
          </div>
        {/if}
      </div>

      <a
        href="/feeds/{feed.id}"
        class="mt-auto grid grid-cols-3 gap-2 border-t border-white/10 pt-4 text-center no-underline"
      >
        <div>
          <p class="text-lg font-semibold text-primary-300">
            {feed.unread_count}
          </p>
          <p class="text-[10px] uppercase tracking-wider text-surface-500">
            Unread
          </p>
        </div>
        <div>
          <p class="text-lg font-semibold text-surface-200">
            {feed.visible_count}
          </p>
          <p class="text-[10px] uppercase tracking-wider text-surface-500">
            Visible
          </p>
        </div>
        <div>
          <p class="text-sm font-semibold text-surface-300">
            {relativeTime(feed.last_fetch_at)}
          </p>
          <p class="text-[10px] uppercase tracking-wider text-surface-500">
            Updated
          </p>
        </div>
      </a>

      {#if feed.last_error}
        <p class="mt-3 line-clamp-2 text-xs text-error-300">
          {#if Number(feed.error_count || 0) > 0}
            {feed.error_count}
            {feed.error_count === 1 ? 'error' : 'errors'} ·
          {/if}{feed.last_error}
        </p>
      {/if}
    </div>
  {/snippet}

  {#if data.feeds.length === 0}
    <div class="glass-card p-10 text-center" in:fade={{ duration: 260 }}>
      <p class="text-lg font-semibold text-surface-100">No feeds yet</p>
      <p class="section-subtitle mt-2">Add a feed to start reading.</p>
    </div>
  {:else if sortedFeeds.length === 0}
    <div class="glass-card p-10 text-center" in:fade={{ duration: 260 }}>
      <p class="text-lg font-semibold text-surface-100" role="status">
        No feeds match your current filter.
      </p>
      <button
        class="btn preset-tonal mt-5"
        type="button"
        onclick={(event) => void clearFilters(event.currentTarget)}
        >Clear filters</button
      >
    </div>
  {:else if sortBy === 'category'}
    <div class="space-y-10">
      {#each groupedFeeds as [category, feeds], groupIndex (category)}
        <section
          in:fly={{
            y: 10,
            duration: 320,
            delay: Math.min(groupIndex * 45, 240),
          }}
        >
          <div class="mb-3 flex items-center justify-between">
            <div>
              <p class="eyebrow text-surface-300">Category</p>
              <h2 class="text-xl font-semibold text-surface-100">
                {#if feeds.some((feed) => Boolean(feed.category?.trim()))}
                  <a href="/?category={encodeURIComponent(category)}"
                    >{category}</a
                  >
                {:else}
                  {category}
                {/if}
              </h2>
            </div>
            <span class="text-xs uppercase tracking-[0.18em] text-surface-300"
              >{feeds.length} feeds</span
            >
          </div>

          <div class="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {#each feeds as feed, index (feed.id)}
              {@render feedCard(feed, index)}
            {/each}
          </div>
        </section>
      {/each}
    </div>
  {:else}
    <div class="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {#each sortedFeeds as feed, index (feed.id)}
        {@render feedCard(feed, index)}
      {/each}
    </div>
  {/if}
</div>
