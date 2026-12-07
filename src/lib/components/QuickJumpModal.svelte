<script lang="ts">
  import { tick } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import { goto } from '$app/navigation';
  import {
    buildQuickJumpItems,
    filterQuickJumpItems,
    type QuickJumpFeedInput,
    type QuickJumpItem,
    type QuickJumpKind,
    type QuickJumpSavedSearchInput,
  } from '#lib/utils/quick-jump.ts';
  import type {
    ArticleStreamSort,
    FeedStreamFilter,
    UrlLike,
  } from '#lib/utils/sidebar-state.ts';

  let {
    open = $bindable(false),
    feeds = [],
    feedCategories = [],
    savedSearches = [],
    currentUrl,
    sidebarUnreadOnly = false,
    defaultSort = 'ranked',
    defaultFeedFilter = 'all',
    onSelect,
  }: {
    open?: boolean;
    feeds?: readonly QuickJumpFeedInput[];
    feedCategories?: readonly string[];
    savedSearches?: readonly QuickJumpSavedSearchInput[];
    currentUrl: UrlLike;
    sidebarUnreadOnly?: boolean;
    defaultSort?: ArticleStreamSort;
    defaultFeedFilter?: FeedStreamFilter;
    onSelect?: () => void;
  } = $props();

  let dialogEl = $state<HTMLDivElement | null>(null);
  let inputEl = $state<HTMLInputElement | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);
  let query = $state('');
  let activeIndex = $state(0);
  let previouslyFocused: HTMLElement | null = null;
  let navigatedOnClose = false;

  const allItems = $derived(
    buildQuickJumpItems({
      feeds,
      feedCategories,
      savedSearches,
      currentUrl,
      sidebarUnreadOnly,
      defaultSort,
      defaultFeedFilter,
    }),
  );

  const filteredItems = $derived(filterQuickJumpItems(allItems, query));

  $effect(() => {
    void query;
    activeIndex = 0;
  });

  $effect(() => {
    if (activeIndex >= filteredItems.length) {
      activeIndex = Math.max(0, filteredItems.length - 1);
    }
  });

  const activeItem = $derived<QuickJumpItem | null>(
    filteredItems[activeIndex] ?? null,
  );

  function optionDomId(item: QuickJumpItem): string {
    return `quick-jump-opt-${encodeURIComponent(item.id)}`;
  }

  function kindLabel(kind: QuickJumpKind): string {
    switch (kind) {
      case 'category':
        return 'Category';
      case 'feed':
        return 'Feed';
      case 'search':
        return 'Search';
      case 'view':
        return 'View';
    }
  }

  function scrollActiveIntoView(): void {
    void tick().then(() => {
      if (!activeItem || !listEl) return;
      const el = document.getElementById(optionDomId(activeItem));
      el?.scrollIntoView({ block: 'nearest' });
    });
  }

  async function selectItem(item: QuickJumpItem | null): Promise<void> {
    if (!item) return;
    navigatedOnClose = true;
    open = false;
    onSelect?.();
    const current = `${currentUrl.pathname}${currentUrl.search}`;
    if (item.href !== current) {
      await goto(item.href);
    }
  }

  $effect(() => {
    if (!open) return;

    navigatedOnClose = false;
    query = '';
    activeIndex = 0;
    previouslyFocused = document.activeElement as HTMLElement | null;
    requestAnimationFrame(() => inputEl?.focus());

    const handleDialogKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        open = false;
        return;
      }

      if (event.key === 'ArrowDown' || (event.ctrlKey && event.key === 'n')) {
        event.preventDefault();
        if (filteredItems.length > 0) {
          activeIndex = (activeIndex + 1) % filteredItems.length;
          scrollActiveIntoView();
        }
        return;
      }

      if (event.key === 'ArrowUp' || (event.ctrlKey && event.key === 'p')) {
        event.preventDefault();
        if (filteredItems.length > 0) {
          activeIndex =
            (activeIndex - 1 + filteredItems.length) % filteredItems.length;
          scrollActiveIntoView();
        }
        return;
      }

      if (event.key === 'Enter' && !event.isComposing) {
        if (activeItem) {
          event.preventDefault();
          void selectItem(activeItem);
        }
        return;
      }

      if (event.key !== 'Tab' || !dialogEl) return;

      const focusableElements = Array.from(
        dialogEl.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.getClientRects().length > 0);

      if (focusableElements.length === 0) {
        event.preventDefault();
        dialogEl.focus();
        return;
      }

      const first = focusableElements[0];
      const last = focusableElements[focusableElements.length - 1];
      const activeElement = document.activeElement;

      if (!dialogEl.contains(activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (
        event.shiftKey &&
        (activeElement === first || activeElement === dialogEl)
      ) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (activeElement === last || activeElement === dialogEl)
      ) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleDialogKeydown);
    return () => {
      document.removeEventListener('keydown', handleDialogKeydown);
      if (!navigatedOnClose && previouslyFocused?.isConnected) {
        previouslyFocused.focus();
      }
      previouslyFocused = null;
    };
  });
</script>

{#if open}
  <div
    class="fixed inset-0 z-[100] flex items-start justify-center bg-black/60 p-4 pt-[10dvh] backdrop-blur-md"
    transition:fade={{ duration: 160 }}
    onclick={(event) => {
      if (event.target === event.currentTarget) open = false;
    }}
    role="presentation"
  >
    <div
      bind:this={dialogEl}
      data-quick-jump-dialog
      class="glass-card flex max-h-[75dvh] w-full max-w-xl flex-col overflow-hidden p-4 shadow-2xl"
      transition:fly={{ y: 14, duration: 220 }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="quick-jump-title"
      tabindex="-1"
    >
      <div class="mb-3 flex items-center justify-between gap-2">
        <h3 id="quick-jump-title" class="text-sm font-bold text-surface-100">
          Quick jump
        </h3>
        <button
          type="button"
          class="btn-icon"
          onclick={() => (open = false)}
          aria-label="Close quick jump"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
          >
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </div>

      <div class="relative mb-3">
        <svg
          class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-surface-300"
          xmlns="http://www.w3.org/2000/svg"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
        </svg>
        <input
          id="quick-jump-input"
          bind:this={inputEl}
          bind:value={query}
          type="search"
          class="input glass-input w-full pl-9 text-sm"
          placeholder="Jump to category, feed, saved search, or view…"
          role="combobox"
          aria-label="Jump to category, feed, saved search, or view"
          aria-expanded="true"
          aria-controls="quick-jump-listbox"
          aria-activedescendant={activeItem
            ? optionDomId(activeItem)
            : undefined}
          autocomplete="off"
        />
      </div>

      <div
        id="quick-jump-listbox"
        bind:this={listEl}
        role="listbox"
        aria-label="Quick jump destinations"
        class="min-h-0 flex-1 space-y-1 overflow-y-auto pr-1"
      >
        {#if filteredItems.length === 0}
          <p class="px-3 py-6 text-center text-sm text-surface-300">
            No matching categories, feeds, saved searches, or views.
          </p>
        {:else}
          {#each filteredItems as item, index (item.id)}
            <button
              id={optionDomId(item)}
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              tabindex="-1"
              class={'flex w-full items-center justify-between gap-3 rounded-[2px] px-3 py-2 text-left transition-colors ' +
                (index === activeIndex
                  ? 'bg-primary-500/15 text-surface-50 ring-1 ring-primary-400/35'
                  : 'text-surface-200 hover:bg-white/5')}
              onmouseenter={() => (activeIndex = index)}
              onclick={() => void selectItem(item)}
            >
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2">
                  <span class="truncate text-sm font-semibold">
                    {item.label}
                  </span>
                  <span
                    class="shrink-0 rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-surface-300"
                  >
                    {kindLabel(item.kind)}
                  </span>
                </div>
                <p class="truncate text-xs text-surface-300">{item.subtitle}</p>
              </div>
              {#if item.badge}
                <span
                  class={'shrink-0 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium ' +
                    (item.badge === 'Paused'
                      ? 'text-surface-300'
                      : 'text-primary-300')}
                >
                  {item.badge}
                </span>
              {/if}
            </button>
          {/each}
        {/if}
      </div>

      <div
        class="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-2.5 text-[11px] text-surface-300"
      >
        <span>↑↓ to navigate · Enter to open · Esc to close</span>
        <span>Cmd/Ctrl+K or g c</span>
      </div>
    </div>
  </div>
{/if}
