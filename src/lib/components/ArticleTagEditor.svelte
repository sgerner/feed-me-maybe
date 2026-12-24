<script lang="ts">
  import { tick } from 'svelte';
  import {
    MAX_ARTICLE_TAG_LENGTH,
    MAX_ARTICLE_TAGS_PER_ARTICLE,
    normalizeArticleTagKey,
    normalizeArticleTagLabel,
    validateArticleTag,
  } from '#lib/article-tags.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    clearSessionExpired,
    markSessionExpired,
  } from '#lib/client/session-auth.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';

  let {
    articleId,
    tags = [],
    suggestions = [],
    compact = false,
    disabled = false,
    tagHrefBase = null,
    onTagClick = undefined,
    onTagsChange = undefined,
  }: {
    articleId: string;
    tags?: string[];
    suggestions?: string[];
    compact?: boolean;
    disabled?: boolean;
    tagHrefBase?: string | null;
    onTagClick?: (tag: string) => void;
    onTagsChange?: (articleId: string, nextTags: string[]) => void;
  } = $props();

  let editorOpen = $state(false);
  let inputValue = $state('');
  let highlightedIndex = $state(-1);
  let busy = $state(false);
  let browserOffline = $state(
    typeof navigator !== 'undefined' && navigator.onLine === false,
  );
  let inputEl = $state<HTMLInputElement | null>(null);
  let containerEl = $state<HTMLElement | null>(null);

  const isDisabled = $derived(disabled || browserOffline);

  const normalizedExistingKeys = $derived(
    new Set(tags.map((tag) => normalizeArticleTagKey(tag))),
  );

  const filteredSuggestions = $derived.by(() => {
    const query = normalizeArticleTagKey(inputValue);
    const matches: string[] = [];
    const seenKeys: Record<string, true> = Object.create(null);
    for (const candidate of suggestions) {
      const label = normalizeArticleTagLabel(candidate);
      const key = label.toLowerCase();
      if (!key || normalizedExistingKeys.has(key) || seenKeys[key]) {
        continue;
      }
      if (!query || key.includes(query)) {
        seenKeys[key] = true;
        matches.push(label);
        if (matches.length >= 8) break;
      }
    }
    return matches;
  });

  const canAddMore = $derived(tags.length < MAX_ARTICLE_TAGS_PER_ARTICLE);

  $effect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function'
    ) {
      return;
    }
    const syncOnlineState = () => {
      browserOffline =
        typeof navigator !== 'undefined' && navigator.onLine === false;
    };
    syncOnlineState();
    window.addEventListener('online', syncOnlineState);
    window.addEventListener('offline', syncOnlineState);
    return () => {
      window.removeEventListener('online', syncOnlineState);
      window.removeEventListener('offline', syncOnlineState);
    };
  });

  $effect(() => {
    if (isDisabled && editorOpen) {
      closeEditor();
    }
  });

  function checkOffline(): boolean {
    const offline =
      typeof navigator !== 'undefined' && navigator.onLine === false;
    browserOffline = offline;
    return offline;
  }

  async function openEditor(): Promise<void> {
    if (isDisabled || checkOffline() || !canAddMore) return;
    editorOpen = true;
    highlightedIndex = -1;
    await tick();
    inputEl?.focus();
  }

  function closeEditor(): void {
    editorOpen = false;
    inputValue = '';
    highlightedIndex = -1;
  }

  async function submitTag(rawValue: string): Promise<void> {
    if (isDisabled || checkOffline() || busy) return;
    const validated = validateArticleTag(rawValue);
    if (!validated.ok) {
      addToast(validated.error, 'error');
      return;
    }
    if (normalizedExistingKeys.has(validated.value.normalizedTag)) {
      inputValue = '';
      highlightedIndex = -1;
      return;
    }

    busy = true;
    try {
      const res = await fetchWithCsrf(
        `/api/articles/${encodeURIComponent(articleId)}/tags`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tag: validated.value.tag }),
        },
      );
      const payload = (await res.json().catch(() => ({}))) as {
        tags?: string[];
        error?: string;
      };
      if (!res.ok) {
        if (res.status === 401) {
          markSessionExpired();
        }
        addToast(payload.error || 'Failed to add tag', 'error');
        return;
      }
      clearSessionExpired();
      const nextTags = Array.isArray(payload.tags) ? payload.tags : tags;
      onTagsChange?.(articleId, nextTags);
      inputValue = '';
      highlightedIndex = -1;
      if (nextTags.length >= MAX_ARTICLE_TAGS_PER_ARTICLE) {
        closeEditor();
      } else {
        await tick();
        inputEl?.focus();
      }
    } catch {
      addToast('Failed to add tag', 'error');
    } finally {
      busy = false;
    }
  }

  async function removeTag(tag: string): Promise<void> {
    if (isDisabled || checkOffline() || busy) return;
    busy = true;
    try {
      const res = await fetchWithCsrf(
        `/api/articles/${encodeURIComponent(articleId)}/tags`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tag }),
        },
      );
      const payload = (await res.json().catch(() => ({}))) as {
        tags?: string[];
        error?: string;
      };
      if (!res.ok) {
        if (res.status === 401) {
          markSessionExpired();
        }
        addToast(payload.error || 'Failed to remove tag', 'error');
        return;
      }
      clearSessionExpired();
      const nextTags = Array.isArray(payload.tags) ? payload.tags : tags;
      onTagsChange?.(articleId, nextTags);
    } catch {
      addToast('Failed to remove tag', 'error');
    } finally {
      busy = false;
    }
  }

  function handleInputKeydown(event: KeyboardEvent): void {
    event.stopPropagation();
    if (event.key === 'ArrowDown') {
      if (filteredSuggestions.length > 0) {
        event.preventDefault();
        highlightedIndex = (highlightedIndex + 1) % filteredSuggestions.length;
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      if (filteredSuggestions.length > 0) {
        event.preventDefault();
        highlightedIndex =
          highlightedIndex <= 0
            ? filteredSuggestions.length - 1
            : highlightedIndex - 1;
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const chosen =
        highlightedIndex >= 0 && highlightedIndex < filteredSuggestions.length
          ? filteredSuggestions[highlightedIndex]
          : inputValue;
      if (chosen.trim()) {
        void submitTag(chosen);
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      closeEditor();
    }
  }

  function handleInputBlur(event: FocusEvent): void {
    const related = event.relatedTarget as Node | null;
    if (related && containerEl?.contains(related)) {
      return;
    }
    if (!inputValue.trim()) {
      closeEditor();
    }
  }

  function buildTagHref(tag: string): string {
    const base = tagHrefBase ?? '/saved';
    return `${base}?tag=${encodeURIComponent(tag)}`;
  }
</script>

<div
  bind:this={containerEl}
  role="presentation"
  data-article-tags
  data-card-action-cluster
  class={compact
    ? 'flex flex-wrap items-center gap-1.5'
    : 'flex flex-wrap items-center gap-2'}
  onpointerdown={(e) => e.stopPropagation()}
  onpointerup={(e) => e.stopPropagation()}
  onclick={(e) => e.stopPropagation()}
>
  {#each tags as tag (tag)}
    <span
      data-article-tag-pill={tag}
      class={compact
        ? 'inline-flex items-center gap-1 rounded-full border border-primary-400/30 bg-primary-500/15 px-2 py-0.5 text-[11px] font-medium text-primary-100'
        : 'inline-flex items-center gap-1 rounded-full border border-primary-400/30 bg-primary-500/15 px-2.5 py-0.5 text-xs font-medium text-primary-100'}
    >
      {#if onTagClick}
        <button
          type="button"
          data-article-tag-filter={tag}
          class="cursor-pointer transition-colors hover:text-white focus-visible:outline-none focus-visible:underline"
          onclick={(e) => {
            e.stopPropagation();
            onTagClick(tag);
          }}
        >
          #{tag}
        </button>
      {:else if tagHrefBase}
        <a
          href={buildTagHref(tag)}
          data-article-tag-link={tag}
          class="text-inherit no-underline transition-colors hover:text-white hover:underline"
        >
          #{tag}
        </a>
      {:else}
        <span>#{tag}</span>
      {/if}
      {#if !isDisabled}
        <button
          type="button"
          data-article-tag-remove={tag}
          aria-label={`Remove tag ${tag}`}
          disabled={busy}
          class="ml-0.5 inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-primary-200/80 transition-colors hover:bg-primary-400/25 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary-300 disabled:opacity-50"
          onclick={(e) => {
            e.stopPropagation();
            void removeTag(tag);
          }}
        >
          ×
        </button>
      {/if}
    </span>
  {/each}

  {#if !isDisabled && canAddMore}
    {#if editorOpen}
      <div class="relative inline-flex items-center gap-1">
        <input
          bind:this={inputEl}
          type="text"
          data-article-tag-input
          aria-label="Add tag"
          autocomplete="off"
          maxlength={MAX_ARTICLE_TAG_LENGTH}
          placeholder="Add tag…"
          bind:value={inputValue}
          disabled={busy}
          oninput={() => {
            highlightedIndex = -1;
          }}
          onblur={handleInputBlur}
          onkeydown={handleInputKeydown}
          class={compact
            ? 'h-6 w-28 rounded-full border border-white/20 bg-surface-900/90 px-2.5 text-[11px] text-surface-100 placeholder:text-surface-400 focus:border-primary-400 focus:outline-none'
            : 'h-7 w-36 rounded-full border border-white/20 bg-surface-900/90 px-3 text-xs text-surface-100 placeholder:text-surface-400 focus:border-primary-400 focus:outline-none'}
        />
        <button
          type="button"
          data-article-tag-submit
          disabled={busy || !inputValue.trim()}
          aria-label="Save tag"
          class={compact
            ? 'inline-flex h-6 items-center justify-center rounded-full border border-primary-400/40 bg-primary-500/20 px-2 text-[11px] font-medium text-primary-100 transition-colors hover:bg-primary-500/30 disabled:opacity-40'
            : 'inline-flex h-7 items-center justify-center rounded-full border border-primary-400/40 bg-primary-500/20 px-2.5 text-xs font-medium text-primary-100 transition-colors hover:bg-primary-500/30 disabled:opacity-40'}
          onclick={(e) => {
            e.stopPropagation();
            void submitTag(inputValue);
          }}
        >
          Add
        </button>
        <button
          type="button"
          data-article-tag-cancel
          disabled={busy}
          aria-label="Cancel adding tag"
          class={compact
            ? 'inline-flex h-6 items-center justify-center rounded-full border border-white/15 bg-white/[0.04] px-2 text-[11px] font-medium text-surface-300 transition-colors hover:border-white/30 hover:bg-white/[0.08] hover:text-surface-100 disabled:opacity-40'
            : 'inline-flex h-7 items-center justify-center rounded-full border border-white/15 bg-white/[0.04] px-2.5 text-xs font-medium text-surface-300 transition-colors hover:border-white/30 hover:bg-white/[0.08] hover:text-surface-100 disabled:opacity-40'}
          onclick={(e) => {
            e.stopPropagation();
            closeEditor();
          }}
        >
          Cancel
        </button>
        {#if filteredSuggestions.length > 0}
          <div
            role="listbox"
            aria-label="Tag suggestions"
            data-article-tag-suggestions
            class="absolute top-full left-0 z-40 mt-1 max-h-44 min-w-[160px] overflow-y-auto rounded-lg border border-white/15 bg-surface-900/95 p-1 shadow-xl backdrop-blur-md"
          >
            {#each filteredSuggestions as suggestion, idx (suggestion)}
              <button
                type="button"
                role="option"
                aria-selected={idx === highlightedIndex}
                data-article-tag-suggestion={suggestion}
                class={`flex w-full items-center rounded px-2 py-1 text-left text-xs transition-colors ${
                  idx === highlightedIndex
                    ? 'bg-primary-500/30 text-white'
                    : 'text-surface-200 hover:bg-white/10 hover:text-white'
                }`}
                onmousedown={(e) => {
                  e.preventDefault();
                }}
                onclick={(e) => {
                  e.stopPropagation();
                  void submitTag(suggestion);
                }}
              >
                #{suggestion}
              </button>
            {/each}
          </div>
        {/if}
      </div>
    {:else}
      <button
        type="button"
        data-article-tag-add-trigger
        class={compact
          ? 'inline-flex items-center gap-1 rounded-full border border-white/15 bg-white/[0.04] px-2 py-0.5 text-[11px] font-medium text-surface-300 transition-colors hover:border-white/30 hover:bg-white/[0.08] hover:text-surface-100'
          : 'inline-flex items-center gap-1 rounded-full border border-white/15 bg-white/[0.04] px-2.5 py-0.5 text-xs font-medium text-surface-300 transition-colors hover:border-white/30 hover:bg-white/[0.08] hover:text-surface-100'}
        onclick={(e) => {
          e.stopPropagation();
          void openEditor();
        }}
      >
        + Tag
      </button>
    {/if}
  {/if}
</div>
