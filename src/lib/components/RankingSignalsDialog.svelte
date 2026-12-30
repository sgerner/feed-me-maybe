<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import type { ArticleRankingReasons } from '#lib/article-ranking-reasons.ts';
  import { buildSignInHref, markSessionExpired } from '#lib/client/auth.ts';
  import ModalHeader from '#lib/components/ModalHeader.svelte';
  import { attachFocusTrap } from '#lib/utils/focus-trap.ts';

  let {
    article,
    onClose,
  }: {
    article: { id: string; title: string };
    onClose: () => void;
  } = $props();

  const id = $props.id();
  const freshness = {
    new: 'Published in the last 24 hours',
    recent: 'Published 1–7 days ago',
    older: 'Published over a week ago',
    undated: 'Publication date unknown',
  };
  const feedback = {
    liked: 'Liked',
    saved: 'Saved',
    disliked: 'Disliked',
    read: 'Read',
    hidden: 'Hidden',
  };
  let dialog: HTMLDivElement;
  let reasons = $state<ArticleRankingReasons | null>(null);
  let failure = $state<'expired' | 'missing' | 'unavailable' | null>(null);
  const controller = new AbortController();

  async function load() {
    failure = null;
    try {
      const response = await fetch(
        `/api/articles/${encodeURIComponent(article.id)}/ranking-reasons`,
        {
          credentials: 'same-origin',
          cache: 'no-store',
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(12_000),
          ]),
        },
      );
      if (controller.signal.aborted) return;
      if (response.status === 401) {
        markSessionExpired();
        failure = 'expired';
      } else if (response.status === 404) {
        failure = 'missing';
      } else if (response.ok) {
        const result: ArticleRankingReasons = await response.json();
        if (!controller.signal.aborted) reasons = result;
      } else {
        failure = 'unavailable';
      }
    } catch {
      if (!controller.signal.aborted) failure = 'unavailable';
    }
  }

  onMount(() => {
    const release = attachFocusTrap({
      container: dialog,
      initialFocusTiming: 'tick',
      onEscape: onClose,
    });
    void load();
    return () => {
      controller.abort();
      release();
    };
  });
</script>

<div
  class="fixed inset-0 z-[100] flex items-center justify-center overflow-hidden overscroll-contain bg-black/50 p-4"
  role="presentation"
  ontouchstart={(event) => event.stopPropagation()}
  onclick={(event) => {
    if (event.target === event.currentTarget) onClose();
  }}
>
  <div
    bind:this={dialog}
    role="dialog"
    aria-modal="true"
    aria-labelledby="{id}-heading"
    aria-describedby="{id}-article"
    tabindex="-1"
    class="glass-card max-h-[90dvh] w-full max-w-md overflow-y-auto overscroll-contain p-4 text-left text-sm text-[var(--fmm-ink)] sm:p-6"
  >
    <ModalHeader id="{id}-heading" title="Ranking signals" {onClose} />
    <div class="space-y-4 wrap-anywhere">
      <div>
        <p id="{id}-article" class="font-semibold">{article.title}</p>
        {#if reasons}
          <p class="mt-1 text-[var(--fmm-ink-secondary)]">
            {[
              freshness[reasons.freshness],
              ...reasons.feedback.map((item) => feedback[item]),
            ].join(' · ')}
          </p>
        {/if}
      </div>
      <p role="status" class={reasons || failure ? 'sr-only' : undefined}>
        {reasons
          ? 'Ranking signals loaded.'
          : failure
            ? ''
            : 'Loading ranking signals…'}
      </p>
      {#if failure}
        <div role="alert">
          {#if failure === 'expired'}
            Your session expired.
            <a
              class="underline"
              href={buildSignInHref(
                page.url.pathname,
                page.url.search,
                page.url.hash,
              )}
            >
              Sign in
            </a>
          {:else if failure === 'missing'}
            This article is no longer available.
          {:else}
            <p>Couldn’t load ranking signals.</p>
            <button
              type="button"
              class="btn preset-tonal mt-2"
              onclick={() => {
                dialog.focus();
                void load();
              }}
            >
              Retry
            </button>
          {/if}
        </div>
      {:else if reasons}
        <div class="border-t border-[var(--fmm-rule)] pt-3">
          {#if reasons.preferences.length}
            <h4 class="font-semibold">Matching preferences</h4>
            <ul class="mt-1">
              {#each reasons.preferences as preference (preference.id)}
                <li
                  class="flex flex-wrap items-baseline justify-between gap-x-3 py-1.5"
                >
                  <a
                    title="Review in Memory settings"
                    href={`/settings/memory?pref=${encodeURIComponent(preference.id)}`}
                    class="text-[var(--fmm-accent-fg)] underline underline-offset-2"
                  >
                    {preference.type} · {preference.label}
                  </a>
                  <span class="text-xs text-[var(--fmm-ink-secondary)]">
                    {preference.polarity === 'positive'
                      ? 'Can raise rank'
                      : 'Can lower rank'}
                  </span>
                </li>
              {/each}
            </ul>
          {:else}
            <p class="text-[var(--fmm-ink-secondary)]">
              No matching preferences.
            </p>
          {/if}
        </div>
        {#if reasons.recentTerms.length}
          <div>
            <h4 class="font-semibold">Recent interests</h4>
            <p class="mt-1">{reasons.recentTerms.join(' · ')}</p>
            <p class="text-xs text-[var(--fmm-ink-secondary)]">
              These local matches fade over 90 days.
              <a
                href="/settings/memory#reading-interest-mode"
                class="text-[var(--fmm-accent-fg)] underline underline-offset-2"
              >
                Adjust recent reading in Memory
              </a>
            </p>
          </div>
        {/if}
        <div
          class="space-y-1 border-t border-[var(--fmm-rule)] pt-3 text-xs leading-relaxed text-[var(--fmm-ink-secondary)]"
        >
          {#if reasons.hasArticleAnalysis || reasons.hasProviderScore}
            <p>
              Cached inputs · {[
                reasons.hasArticleAnalysis && 'Article analysis',
                reasons.hasProviderScore && 'Provider score',
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          {/if}
          <p>
            These are current signals for ranked feeds.
            {#if reasons.pending}The order may take time to catch up.{/if}
          </p>
        </div>
      {/if}
    </div>
  </div>
</div>
