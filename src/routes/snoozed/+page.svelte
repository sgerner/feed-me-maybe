<script lang="ts">
  import { tick } from 'svelte';
  import { cubicOut } from 'svelte/easing';
  import { fly } from 'svelte/transition';
  import { page } from '$app/state';
  import { formatArticleSnoozedUntil } from '#lib/article-snooze.ts';
  import {
    executeArticleTriage,
    resolveTriageErrorToastMessage,
  } from '#lib/client/triage.ts';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import {
    createFocusGuard,
    findElementById,
    runWithFocusHandoff,
  } from '#lib/utils/focus.ts';
  import { formatReadingTimeMinutes } from '#lib/utils/format.ts';
  import type { SnoozedArticleRow } from './+page.server.ts';

  let {
    data,
  }: {
    data: {
      articles: SnoozedArticleRow[];
      offlineFallback?: boolean;
      [key: string]: unknown;
    };
  } = $props();

  let articles = $derived<SnoozedArticleRow[]>([...data.articles]);
  let pendingIds = $state<Record<string, boolean>>({});

  const subtitleText = $derived.by(() => {
    if (articles.length === 0) {
      return 'Articles you snooze will wait here until they return to your stream.';
    }
    const noun = articles.length === 1 ? 'article' : 'articles';
    return `${articles.length} snoozed ${noun} sorted by return time`;
  });

  function offlineScope(): string {
    const userId = (page.data as { userId?: string } | undefined)?.userId;
    return typeof userId === 'string' && userId.trim()
      ? userId.trim()
      : 'admin';
  }

  function findSnoozedElement(attr: string, id: string): HTMLElement | null {
    if (typeof document === 'undefined') return null;
    for (const el of document.querySelectorAll(`[${attr}]`)) {
      if (el.getAttribute(attr) === id && el instanceof HTMLElement) {
        return el;
      }
    }
    return null;
  }

  async function unsnooze(
    article: SnoozedArticleRow,
    trigger?: HTMLButtonElement | null,
  ) {
    if (pendingIds[article.id]) return;
    const prevIndex = articles.findIndex((item) => item.id === article.id);
    if (prevIndex < 0) return;

    const nextArticleId = articles[prevIndex + 1]?.id ?? null;
    const prevArticleId = articles[prevIndex - 1]?.id ?? null;
    const focusGuard = createFocusGuard([
      findSnoozedElement('data-snoozed-article', article.id),
      trigger ?? (() => findSnoozedElement('data-unsnooze-btn', article.id)),
    ]);

    await runWithFocusHandoff(
      () => {
        pendingIds = { ...pendingIds, [article.id]: true };
        articles = articles.filter((item) => item.id !== article.id);
      },
      [
        () =>
          nextArticleId
            ? findSnoozedElement('data-unsnooze-btn', nextArticleId)
            : null,
        () =>
          prevArticleId
            ? findSnoozedElement('data-unsnooze-btn', prevArticleId)
            : null,
        () =>
          typeof document !== 'undefined'
            ? (document.querySelector(
                '[data-snoozed-empty]',
              ) as HTMLElement | null)
            : null,
        () => findElementById('main-content'),
      ],
      { guard: focusGuard, flush: tick },
    );

    try {
      await executeArticleTriage({
        articleId: article.id,
        action: 'unsnooze',
        scope: offlineScope(),
        onUndo: () => {
          if (articles.some((item) => item.id === article.id)) return;
          const next = [...articles];
          next.splice(Math.min(prevIndex, next.length), 0, article);
          articles = next;
        },
      });
    } catch (error) {
      if (!articles.some((item) => item.id === article.id)) {
        const next = [...articles];
        next.splice(Math.min(prevIndex, next.length), 0, article);
        articles = next;
      }
      addToast(
        resolveTriageErrorToastMessage(error, 'Failed to unsnooze article'),
        'error',
      );
    } finally {
      const nextPending = { ...pendingIds };
      delete nextPending[article.id];
      pendingIds = nextPending;
    }
  }
</script>

<svelte:head>
  <title>Snoozed — Feed Me Maybe</title>
</svelte:head>

<div
  class="mx-auto flex w-full max-w-4xl flex-col gap-5 px-4 pb-16 pt-4 md:px-6"
>
  <StreamHeader title="Snoozed" subtitle={subtitleText} />

  {#if data.offlineFallback}
    <div
      role="status"
      data-snoozed-offline-notice
      class="fmm-callout rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-4 py-3 text-sm text-[var(--fmm-ink)]"
    >
      <p class="font-semibold text-[var(--fmm-warning-fg)]">
        Snoozed articles unavailable offline
      </p>
      <p class="mt-0.5 text-xs text-[var(--fmm-ink-secondary)]">
        Reconnect to view or manage snoozed articles, or browse cached views.
      </p>
    </div>
  {:else if articles.length === 0}
    <div
      class="glass-card flex flex-col items-center justify-center gap-3 rounded-none px-6 py-14 text-center"
      data-snoozed-empty
      tabindex="-1"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="32"
        height="32"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.75"
        stroke-linecap="round"
        stroke-linejoin="round"
        class="text-[var(--fmm-ink-muted)]"
        aria-hidden="true"
      >
        <circle cx="12" cy="13" r="8" />
        <path d="M12 9v4l2 2" />
        <path d="M5 3 2 6" />
        <path d="m22 6-3-3" />
      </svg>
      <p class="text-base font-medium text-[var(--fmm-ink)]">
        No snoozed articles
      </p>
      <p class="max-w-md text-sm text-[var(--fmm-ink-muted)]">
        Use the overflow menu on any article card or the Snooze button in the
        reader toolbar to defer an article for later.
      </p>
    </div>
  {:else}
    <ul
      class="divide-y divide-[var(--fmm-rule)] border border-[var(--fmm-rule)] bg-[var(--fmm-surface)]"
      data-snoozed-list
    >
      {#each articles as article, i (article.id)}
        {const readingTime = $derived(
          formatReadingTimeMinutes(article.reading_time_minutes),
        )}
        <li
          in:fly={{
            y: 8,
            duration: 180,
            delay: Math.min(i, 6) * 20,
            easing: cubicOut,
          }}
          class="flex flex-col gap-3 p-4 transition-colors hover:bg-[var(--fmm-surface-hover)] sm:flex-row sm:items-start sm:justify-between"
          data-snoozed-article={article.id}
        >
          <div class="min-w-0 flex-1 space-y-1.5">
            <div
              class="flex flex-wrap items-center gap-2 text-xs text-[var(--fmm-ink-muted)]"
            >
              {#if article.feed_title}
                <span
                  class="truncate font-medium text-[var(--fmm-ink-secondary)]"
                >
                  {article.feed_title}
                </span>
              {/if}
              {#if readingTime}
                <span aria-hidden="true">·</span>
                <span>{readingTime}</span>
              {/if}
              <span
                class="inline-flex items-center gap-1 rounded-none border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] px-2 py-0.5 text-[11px] font-medium text-[var(--fmm-accent-fg)]"
                data-snoozed-return-time
              >
                Returns {formatArticleSnoozedUntil(article.snoozed_until)}
              </span>
            </div>
            <h2
              class="text-base font-semibold leading-snug text-[var(--fmm-ink)]"
            >
              <a
                href="/articles/{article.id}?from=/snoozed"
                class="no-underline hover:underline"
              >
                {article.title}
              </a>
            </h2>
            {#if article.summary}
              <p class="line-clamp-2 text-sm text-[var(--fmm-ink-secondary)]">
                {article.summary}
              </p>
            {/if}
          </div>
          <div class="flex shrink-0 items-center gap-2 sm:pt-1">
            <button
              type="button"
              class="btn btn-sm preset-tonal-surface min-h-9 rounded-none px-3 text-sm font-medium"
              data-unsnooze-btn={article.id}
              aria-label="Unsnooze {article.title}"
              disabled={Boolean(pendingIds[article.id])}
              onclick={(event) => void unsnooze(article, event.currentTarget)}
            >
              Unsnooze
            </button>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</div>
