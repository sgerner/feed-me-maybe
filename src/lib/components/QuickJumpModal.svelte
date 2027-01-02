<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import { goto } from '$app/navigation';
  import { handoffFocus, isBodyOrMissingFocus } from '#lib/utils/focus.ts';
  import { handleFocusTrapKeydown } from '#lib/utils/focus-trap.ts';
  import {
    buildArticleSearchFallbackItem,
    buildQuickJumpItems,
    filterQuickJumpItems,
    type QuickJumpCommandInput,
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
    commands = [],
    currentUrl,
    sidebarUnreadOnly = false,
    defaultSort = 'ranked',
    defaultFeedFilter = 'all',
    offline = false,
    onSelect,
    onCommand,
    previouslyFocused = null,
    mobileMoreButtonEl = null,
    mainContentEl = null,
    suppressRestoreFocus = false,
    onNavigate,
  }: {
    open?: boolean;
    feeds?: readonly QuickJumpFeedInput[];
    feedCategories?: readonly string[];
    savedSearches?: readonly QuickJumpSavedSearchInput[];
    commands?: readonly QuickJumpCommandInput[];
    currentUrl: UrlLike;
    sidebarUnreadOnly?: boolean;
    defaultSort?: ArticleStreamSort;
    defaultFeedFilter?: FeedStreamFilter;
    offline?: boolean;
    onSelect?: () => void;
    onCommand?: (commandId: string) => void | Promise<void>;
    previouslyFocused?: HTMLElement | null;
    mobileMoreButtonEl?: HTMLElement | null;
    mainContentEl?: HTMLElement | null;
    suppressRestoreFocus?: boolean;
    onNavigate?: () => void;
  } = $props();

  let dialogEl = $state<HTMLDivElement | null>(null);
  let inputEl = $state<HTMLInputElement | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);
  let query = $state('');
  let activeIndex = $state(0);
  let navigatedOnClose = false;
  let lastOpener: HTMLElement | null = null;

  function resolveMainContent(): HTMLElement | null {
    if (mainContentEl) return mainContentEl;
    if (typeof document !== 'undefined') {
      return document.getElementById('main-content') as HTMLElement | null;
    }
    return null;
  }

  const allItems = $derived(
    buildQuickJumpItems({
      feeds,
      feedCategories,
      savedSearches,
      commands,
      currentUrl,
      sidebarUnreadOnly,
      defaultSort,
      defaultFeedFilter,
      offline,
    }),
  );

  const matchedItems = $derived(filterQuickJumpItems(allItems, query));
  const searchFallbackItem = $derived(buildArticleSearchFallbackItem(query));
  const displayedItems = $derived<QuickJumpItem[]>(
    searchFallbackItem ? [...matchedItems, searchFallbackItem] : matchedItems,
  );
  const statusMessage = $derived.by(() => {
    if (displayedItems.length === 0) {
      return 'No destinations or commands available.';
    }
    if (matchedItems.length === 0 && searchFallbackItem) {
      return `No matching destinations or commands. Press Enter to search articles for "${query.trim()}".`;
    }
    return '';
  });

  $effect(() => {
    void query;
    activeIndex = 0;
  });

  $effect(() => {
    if (activeIndex >= displayedItems.length) {
      activeIndex = Math.max(0, displayedItems.length - 1);
    }
  });

  const activeItem = $derived<QuickJumpItem | null>(
    displayedItems[activeIndex] ?? null,
  );

  function optionDomId(item: QuickJumpItem): string {
    return `quick-jump-opt-${encodeURIComponent(item.id)}`;
  }

  function kindLabel(kind: QuickJumpKind): string {
    switch (kind) {
      case 'category':
        return 'Category';
      case 'command':
        return 'Command';
      case 'feed':
        return 'Feed';
      case 'search':
        return 'Search';
      case 'view':
        return 'View';
    }
  }

  function hasOtherOpenModal(): boolean {
    if (typeof document === 'undefined') return false;
    return Boolean(
      document.querySelector(
        '[role="dialog"][aria-modal="true"]:not([data-quick-jump-dialog])',
      ),
    );
  }

  function scrollActiveIntoView(): void {
    void tick().then(() => {
      if (!activeItem || !listEl) return;
      const el = document.getElementById(optionDomId(activeItem));
      el?.scrollIntoView({ block: 'nearest' });
    });
  }

  async function selectItem(item: QuickJumpItem | null): Promise<void> {
    if (!item || item.disabled) return;
    if (item.kind === 'command') {
      const opener = lastOpener;
      navigatedOnClose = true;
      open = false;
      await onCommand?.(item.commandId);
      await tick();
      if (suppressRestoreFocus || hasOtherOpenModal()) {
        return;
      }
      const active =
        typeof document !== 'undefined' ? document.activeElement : null;
      if (
        isBodyOrMissingFocus(active) ||
        Boolean(active && dialogEl?.contains(active))
      ) {
        await handoffFocus(
          [
            () => (open ? null : opener),
            () => (open ? null : mobileMoreButtonEl),
            () => (open ? null : resolveMainContent()),
          ],
          { flush: tick },
        );
      }
      return;
    }

    navigatedOnClose = true;
    const current = `${currentUrl.pathname}${currentUrl.search}`;
    if (item.href === current) {
      open = false;
      onSelect?.();
      await handoffFocus([resolveMainContent], { flush: tick });
      return;
    }
    onNavigate?.();
    open = false;
    onSelect?.();
    await goto(item.href);
    const active =
      typeof document !== 'undefined' ? document.activeElement : null;
    if (
      isBodyOrMissingFocus(active) ||
      Boolean(active && dialogEl?.contains(active))
    ) {
      await handoffFocus([resolveMainContent], { flush: tick });
    }
  }

  $effect(() => {
    if (!open) return;

    navigatedOnClose = false;
    query = '';
    activeIndex = 0;
    const opener =
      untrack(() => previouslyFocused) ??
      (document.activeElement as HTMLElement | null);
    lastOpener = opener;
    void tick().then(() => {
      if (open) inputEl?.focus();
    });
    const rafId = requestAnimationFrame(() => {
      if (open && document.activeElement !== inputEl) {
        inputEl?.focus();
      }
    });

    const handleDialogKeydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;

      if (
        handleFocusTrapKeydown(event, {
          container: () => dialogEl,
          onEscape: () => {
            open = false;
          },
        })
      ) {
        return;
      }

      if (event.key === 'ArrowDown' || (event.ctrlKey && event.key === 'n')) {
        event.preventDefault();
        if (displayedItems.length > 0) {
          activeIndex = (activeIndex + 1) % displayedItems.length;
          scrollActiveIntoView();
        }
        return;
      }

      if (event.key === 'ArrowUp' || (event.ctrlKey && event.key === 'p')) {
        event.preventDefault();
        if (displayedItems.length > 0) {
          activeIndex =
            (activeIndex - 1 + displayedItems.length) % displayedItems.length;
          scrollActiveIntoView();
        }
        return;
      }

      if (event.key === 'Enter' && !event.isComposing) {
        const target = event.target as HTMLElement | null;
        if (target?.closest?.('button:not([role="option"])')) {
          return;
        }
        if (activeItem) {
          event.preventDefault();
          void selectItem(activeItem);
        }
      }
    };

    document.addEventListener('keydown', handleDialogKeydown);
    return () => {
      cancelAnimationFrame(rafId);
      document.removeEventListener('keydown', handleDialogKeydown);
      if (!navigatedOnClose && !suppressRestoreFocus) {
        void handoffFocus(
          [
            () => (open ? null : opener),
            () => (open ? null : mobileMoreButtonEl),
            () => (open ? null : resolveMainContent()),
          ],
          { flush: tick },
        );
      }
    };
  });
</script>

{#if open}
  <div
    class="fixed inset-0 z-[100] flex items-start justify-center bg-black/50 p-4 pt-[10dvh]"
    inert={!open}
    transition:fade={{ duration: 140 }}
    onclick={(event) => {
      if (event.target === event.currentTarget) open = false;
    }}
    role="presentation"
  >
    <div
      bind:this={dialogEl}
      data-quick-jump-dialog
      class="glass-card flex max-h-[75dvh] w-full max-w-xl flex-col overflow-hidden border-[var(--fmm-rule-strong)] p-4"
      transition:fly={{ y: -10, duration: 180 }}
      role="dialog"
      aria-modal={open ? 'true' : undefined}
      aria-labelledby="quick-jump-title"
      tabindex="-1"
    >
      <div
        class="mb-3 flex items-center justify-between gap-2 border-b border-[var(--fmm-rule)] pb-2.5"
      >
        <h3
          id="quick-jump-title"
          class="text-xs font-bold uppercase tracking-[0.12em] text-[var(--fmm-ink)]"
        >
          Quick jump
        </h3>
        <button
          type="button"
          class="btn-icon text-[var(--fmm-ink-secondary)] hover:text-[var(--fmm-ink)]"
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
          class="glass-input-icon pointer-events-none absolute left-3 top-1/2 z-10 -translate-y-1/2 text-[var(--fmm-ink-muted)]"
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
          placeholder="Jump to feed, view, settings, or run a command…"
          role="combobox"
          aria-label="Jump to feed, view, settings, or run a command"
          aria-autocomplete="list"
          aria-expanded={displayedItems.length > 0}
          aria-controls="quick-jump-listbox"
          aria-activedescendant={activeItem
            ? optionDomId(activeItem)
            : undefined}
          autocomplete="off"
        />
      </div>

      <div
        id="quick-jump-status"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        class={displayedItems.length === 0
          ? 'px-3 py-6 text-center text-sm text-[var(--fmm-ink-muted)]'
          : 'sr-only'}
      >
        {statusMessage}
      </div>

      <div
        id="quick-jump-listbox"
        bind:this={listEl}
        role="listbox"
        aria-label="Quick jump destinations and commands"
        hidden={displayedItems.length === 0}
        class="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-1"
      >
        {#each displayedItems as item, index (item.id)}
          {const isDisabled = $derived(Boolean(item.disabled))}
          {const isFallbackSeparator = $derived(
            Boolean(searchFallbackItem) &&
              item.id === searchFallbackItem?.id &&
              matchedItems.length > 0,
          )}
          {#if isFallbackSeparator}
            <div
              aria-hidden="true"
              class="my-1.5 border-t border-[var(--fmm-rule)]"
            ></div>
          {/if}
          <button
            id={optionDomId(item)}
            type="button"
            role="option"
            aria-selected={index === activeIndex}
            aria-disabled={isDisabled ? 'true' : undefined}
            tabindex="-1"
            class={'flex w-full items-center justify-between gap-3 px-3 py-2 text-left transition-colors ' +
              (isDisabled ? 'cursor-not-allowed opacity-50 ' : '') +
              (index === activeIndex
                ? 'bg-[var(--fmm-surface-active)] text-[var(--fmm-ink)] shadow-[inset_2px_0_0_0_var(--fmm-accent-rule)]'
                : 'text-[var(--fmm-ink-secondary)] hover:bg-[var(--fmm-surface-hover)] hover:text-[var(--fmm-ink)]')}
            onmouseenter={() => (activeIndex = index)}
            onclick={() => void selectItem(item)}
          >
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2">
                <span class="truncate text-sm font-semibold">
                  {item.label}
                </span>
                <span
                  class="shrink-0 border border-[var(--fmm-rule)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--fmm-ink-muted)]"
                >
                  {kindLabel(item.kind)}
                </span>
              </div>
              <p class="truncate text-xs text-[var(--fmm-ink-muted)]">
                {item.subtitle}
              </p>
            </div>
            {#if item.badge}
              <span
                data-quick-jump-badge
                class={item.kind === 'command'
                  ? 'shrink-0 border px-1.5 py-0.5 text-[11px] font-medium ' +
                    (item.badge === 'On'
                      ? 'border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]'
                      : 'border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] text-[var(--fmm-ink-muted)]')
                  : 'shrink-0 border px-2 py-0.5 text-[11px] font-medium ' +
                    (item.badge === 'Paused' || item.badge === 'Offline'
                      ? 'border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] text-[var(--fmm-ink-muted)]'
                      : 'border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]')}
              >
                {item.badge}
              </span>
            {/if}
          </button>
        {/each}
      </div>

      <div
        class="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--fmm-rule)] pt-2.5 text-[11px] text-[var(--fmm-ink-muted)]"
      >
        <span>↑↓ to navigate · Enter to run or open · Esc to close</span>
        <span>Cmd/Ctrl+K or g c</span>
      </div>
    </div>
  </div>
{/if}
