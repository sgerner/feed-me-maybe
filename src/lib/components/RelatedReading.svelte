<script lang="ts">
  import { onDestroy } from 'svelte';
  import { beforeNavigate } from '$app/navigation';
  import {
    clearSessionExpired,
    markSessionExpired,
  } from '#lib/client/session-auth.ts';
  import { buildReaderArticleHref } from '#lib/reader-queue.ts';
  import type { RelatedReadingItem } from '#lib/related-reading.ts';

  let {
    articleId,
    from,
    signInHref,
  }: {
    articleId: string;
    from: string;
    signInHref: string;
  } = $props();

  const panelId = $props.id();
  let disclosure: HTMLButtonElement;
  let expanded = $state(false);
  let loadState = $state<'loading' | 'ready' | 'error' | 'expired'>('loading');
  let articles = $state<RelatedReadingItem[]>([]);
  let request: AbortController | undefined;

  beforeNavigate(() => {
    if (expanded && loadState === 'loading') {
      request?.abort();
      expanded = false;
    }
  });
  // The reader keys this component by article and removes it when offline.
  onDestroy(() => request?.abort());

  function toggle() {
    expanded = !expanded;
    if (expanded) void load();
    else request?.abort();
  }

  async function load() {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    loadState = 'loading';
    try {
      const response = await fetch(
        `/api/articles/${encodeURIComponent(articleId)}/related`,
        {
          mode: 'same-origin',
          credentials: 'same-origin',
          cache: 'no-store',
          signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
        },
      );
      if (signal.aborted) return;
      if (response.status === 401) {
        markSessionExpired();
        loadState = 'expired';
        return;
      }
      if (!response.ok) throw new Error();
      const payload = await response.json();
      if (signal.aborted) return;
      if (!Array.isArray(payload?.articles)) throw new Error();
      articles = payload.articles;
      clearSessionExpired();
      loadState = 'ready';
    } catch {
      if (!signal.aborted) loadState = 'error';
    }
  }
</script>

<section
  data-related-reading
  data-no-reader-swipe
  data-tts-ignore
  class="mt-8 border-t border-[var(--fmm-rule)] text-sm text-[var(--fmm-ink)] print:hidden"
>
  <h2>
    <button
      bind:this={disclosure}
      type="button"
      class="flex min-h-11 w-full items-center justify-between gap-2 text-left font-semibold hover:text-[var(--fmm-accent)] focus-visible:outline-2 focus-visible:outline-[var(--fmm-focus-ring)]"
      aria-expanded={expanded}
      aria-controls={panelId}
      onclick={toggle}
    >
      Related reading
      <svg
        aria-hidden="true"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        class={{ 'rotate-180': expanded }}
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </button>
  </h2>
  <div id={panelId} hidden={!expanded}>
    <p role="status" class="text-xs text-[var(--fmm-ink-secondary)]">
      {#if loadState === 'loading'}
        Finding related articles…
      {:else if loadState === 'expired'}
        Your session expired.
      {:else if loadState === 'error'}
        Couldn’t load related articles.
      {:else if articles.length}
        Unread articles from your subscriptions
      {:else}
        No related articles found among unread stories near this date.
      {/if}
    </p>
    {#if loadState === 'expired'}
      <a class="btn btn-sm preset-tonal-surface mt-2" href={signInHref}>
        Sign in
      </a>
    {:else if loadState === 'error'}
      <button
        type="button"
        class="btn btn-sm preset-tonal-surface mt-2"
        onclick={() => {
          disclosure.focus({ preventScroll: true });
          void load();
        }}
      >
        Retry
      </button>
    {:else if loadState === 'ready' && articles.length}
      <ul class="mt-1 divide-y divide-[var(--fmm-rule)]">
        {#each articles as item (item.id)}
          <li>
            <a
              href={buildReaderArticleHref(item.id, { from, related: true })}
              data-sveltekit-preload-data="false"
              data-sveltekit-preload-code="false"
              class="group block py-3 wrap-anywhere focus-visible:outline-2 focus-visible:outline-[var(--fmm-focus-ring)]"
            >
              <span
                class="block font-medium underline-offset-2 group-hover:text-[var(--fmm-accent)] group-hover:underline"
              >
                {item.title || 'Untitled article'}
              </span>
              <span class="text-xs text-[var(--fmm-ink-secondary)]">
                {item.feedTitle ||
                  'Unknown feed'}{#if item.publishedAt !== null}
                  · {new Date(item.publishedAt).toLocaleDateString(undefined, {
                    month: 'short',
                    day: 'numeric',
                  })}
                {/if}
              </span>
            </a>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</section>
