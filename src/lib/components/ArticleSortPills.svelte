<script lang="ts">
  import { goto } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import {
    ARTICLE_SORT_OPTIONS,
    type ArticleSort,
  } from '#lib/constants/article-sort.ts';

  let {
    sort,
    defaultSort = 'ranked',
    ariaLabel = 'Sort articles',
    replace = false,
    urlSource = 'page',
  }: {
    sort: ArticleSort;
    defaultSort?: ArticleSort;
    ariaLabel?: string;
    replace?: boolean;
    urlSource?: 'page' | 'window';
  } = $props();

  function setSort(nextSort: ArticleSort) {
    const baseHref =
      urlSource === 'window' ? window.location.href : pageStore.url.href;
    const next = new URL(baseHref);
    if (nextSort === defaultSort) {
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
</script>

<div class="feed-sort-tabs" role="group" aria-label={ariaLabel}>
  {#each ARTICLE_SORT_OPTIONS as option (option.value)}
    <button
      type="button"
      class="feed-sort-tab"
      class:feed-sort-tab-active={sort === option.value}
      aria-pressed={sort === option.value}
      onclick={() => setSort(option.value)}
    >
      {option.label}
    </button>
  {/each}
</div>
