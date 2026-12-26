<script lang="ts">
  import { page } from '$app/state';
  import { formatArticleSnoozedUntil } from '#lib/article-snooze.ts';
  import {
    executeArticleTriage,
    resolveTriageErrorToastMessage,
  } from '#lib/client/triage.ts';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import { formatReadingTimeMinutes } from '#lib/utils/format.ts';
  import type { SnoozedArticleRow } from './+page.server.ts';

  let {
    data,
  }: {
    data: {
      articles: SnoozedArticleRow[];
      total: number;
      snapshotAt: number;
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

  async function unsnooze(article: SnoozedArticleRow) {
    if (pendingIds[article.id]) return;
    const prevIndex = articles.findIndex((item) => item.id === article.id);
    if (prevIndex < 0) return;

    pendingIds = { ...pendingIds, [article.id]: true };
    articles = articles.filter((item) => item.id !== article.id);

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

  {#if articles.length === 0}
    <div
      class="flex flex-col items-center justify-center gap-3 rounded-sm border border-white/10 bg-white/[0.02] px-6 py-14 text-center"
      data-snoozed-empty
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
        class="text-surface-400"
        aria-hidden="true"
      >
        <circle cx="12" cy="13" r="8" />
        <path d="M12 9v4l2 2" />
        <path d="M5 3 2 6" />
        <path d="m22 6-3-3" />
      </svg>
      <p class="text-base font-medium text-surface-100">No snoozed articles</p>
      <p class="max-w-md text-sm text-surface-400">
        Use the overflow menu on any article card or the Snooze button in the
        reader toolbar to defer an article for later.
      </p>
    </div>
  {:else}
    <ul class="flex flex-col gap-3" data-snoozed-list>
      {#each articles as article (article.id)}
        {@const readingTime = formatReadingTimeMinutes(
          article.reading_time_minutes,
        )}
        <li
          class="flex flex-col gap-3 rounded-sm border border-white/10 bg-white/[0.02] p-4 transition-colors hover:border-white/20 sm:flex-row sm:items-start sm:justify-between"
          data-snoozed-article={article.id}
        >
          <div class="min-w-0 flex-1 space-y-1.5">
            <div
              class="flex flex-wrap items-center gap-2 text-xs text-surface-400"
            >
              {#if article.feed_title}
                <span class="truncate font-medium text-surface-300">
                  {article.feed_title}
                </span>
              {/if}
              {#if readingTime}
                <span aria-hidden="true">·</span>
                <span>{readingTime}</span>
              {/if}
              <span
                class="inline-flex items-center gap-1 rounded-full border border-primary-500/30 bg-primary-500/10 px-2 py-0.5 text-[11px] font-medium text-primary-300"
                data-snoozed-return-time
              >
                Returns {formatArticleSnoozedUntil(article.snoozed_until)}
              </span>
            </div>
            <h2 class="text-base font-semibold leading-snug text-surface-50">
              <a
                href="/articles/{article.id}"
                class="no-underline hover:underline"
              >
                {article.title}
              </a>
            </h2>
            {#if article.summary}
              <p class="line-clamp-2 text-sm text-surface-300">
                {article.summary}
              </p>
            {/if}
          </div>
          <div class="flex shrink-0 items-center gap-2 sm:pt-1">
            <button
              type="button"
              class="btn btn-sm preset-tonal-surface min-h-9 rounded-sm px-3 text-sm font-medium"
              data-unsnooze-btn={article.id}
              aria-label="Unsnooze {article.title}"
              disabled={Boolean(pendingIds[article.id])}
              onclick={() => void unsnooze(article)}
            >
              Unsnooze
            </button>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</div>
