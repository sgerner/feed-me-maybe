<script lang="ts">
  import { onMount } from 'svelte';
  import { formatContent } from '#lib/utils/format.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    type RedditComment,
    type RedditCommentSort,
    type RedditCommentsPayload,
  } from '#lib/reddit-comments.ts';

  type Comment = RedditComment;

  const SORT_OPTIONS: Array<{ value: RedditCommentSort; label: string }> = [
    { value: 'confidence', label: 'Best' },
    { value: 'top', label: 'Top' },
    { value: 'new', label: 'New' },
    { value: 'controversial', label: 'Controversial' },
    { value: 'old', label: 'Old' },
    { value: 'qa', label: 'Q&A' },
  ];

  let {
    permalink,
    useProxy = false,
  }: {
    permalink: string;
    useProxy?: boolean;
    proxyBaseUrl?: string | null;
  } = $props();

  let comments = $state<Comment[]>([]);
  let moreCount = $state(0);
  let threadUrl = $state('');
  let sort = $state<RedditCommentSort>('confidence');
  let loading = $state(true);
  let error = $state('');
  let expanded = $state(true);
  let collapsedComments = $state<Record<string, boolean>>({});
  let requestSeq = 0;

  const MAX_VISUAL_INDENT_DEPTH = 4;
  const commentsId = $props.id();
  const effectiveThreadUrl = $derived(threadUrl || permalink);

  function timeAgo(iso: string): string {
    if (!iso) return '';
    const then = new Date(iso).getTime();
    if (!Number.isFinite(then)) return '';
    const now = Date.now();
    const diff = Math.max(0, Math.floor((now - then) / 1000));
    if (diff < 60) return `${diff}s`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
    return `${Math.floor(diff / 86400)}d`;
  }

  async function fetchCommentsFromServer(
    url: string,
    selectedSort: RedditCommentSort,
  ): Promise<RedditCommentsPayload> {
    const res = await fetchWithCsrf('/api/reddit/comments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, useProxy, sort: selectedSort }),
    });

    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Error ${res.status}`);
    }

    const data = await res.json();
    return {
      comments: Array.isArray(data.comments) ? data.comments : [],
      moreCount:
        typeof data.moreCount === 'number' && Number.isFinite(data.moreCount)
          ? Math.max(0, Math.floor(data.moreCount))
          : 0,
      threadUrl:
        typeof data.threadUrl === 'string' && data.threadUrl
          ? data.threadUrl
          : url,
    };
  }

  async function loadComments(
    targetPermalink = permalink,
    selectedSort = sort,
  ) {
    const seq = ++requestSeq;
    loading = true;
    error = '';
    collapsedComments = {};
    try {
      const loaded = await fetchCommentsFromServer(
        targetPermalink,
        selectedSort,
      );
      if (seq !== requestSeq) return;
      comments = loaded.comments;
      moreCount = loaded.moreCount;
      threadUrl = loaded.threadUrl || targetPermalink;
      error = '';
    } catch (err: unknown) {
      if (seq !== requestSeq) return;
      comments = [];
      moreCount = 0;
      error = err instanceof Error ? err.message : 'Failed to load comments';
    } finally {
      if (seq === requestSeq) {
        loading = false;
      }
    }
  }

  function selectSort(nextSort: RedditCommentSort) {
    if (nextSort === sort && !error) return;
    sort = nextSort;
    void loadComments(permalink, nextSort);
  }

  function toggleComment(id: string) {
    collapsedComments[id] = !collapsedComments[id];
  }

  onMount(() => {
    void loadComments(permalink, sort);
  });
</script>

<div class="mt-8">
  <button
    class="flex w-full items-center justify-between gap-2 text-left"
    type="button"
    aria-expanded={expanded}
    aria-controls={commentsId}
    onclick={() => (expanded = !expanded)}
  >
    <div class="flex items-center gap-2">
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        style="color: var(--color-primary-400);"
      >
        <path
          d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"
        />
      </svg>
      <span
        class="text-sm font-semibold"
        style="color: var(--color-surface-100);"
      >
        Reddit Comments
      </span>
      {#if !loading && !error}
        <span class="text-sm" style="color: var(--color-surface-300);">
          {comments.length} top-level{moreCount > 0
            ? ` (+${moreCount} more)`
            : ''}
        </span>
      {/if}
    </div>
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2.5"
      class="transition-transform duration-200"
      class:rotate-180={expanded}
      style="color: var(--color-surface-300);"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  </button>

  <div id={commentsId} class="mt-3 space-y-3" hidden={!expanded}>
    <div
      class="flex flex-wrap items-center justify-between gap-2 border-b pb-1.5"
      style="border-color: color-mix(in oklch, var(--color-surface-100) 10%, transparent);"
    >
      <div
        class="feed-sort-tabs flex-wrap"
        role="group"
        aria-label="Sort Reddit comments"
      >
        {#each SORT_OPTIONS as option (option.value)}
          <button
            type="button"
            class="feed-sort-tab !min-h-8 !px-2.5 !text-xs"
            class:feed-sort-tab-active={sort === option.value}
            aria-pressed={sort === option.value}
            disabled={loading && sort === option.value}
            onclick={() => selectSort(option.value)}
          >
            {option.label}
          </button>
        {/each}
      </div>
      {#if effectiveThreadUrl}
        <a
          href={effectiveThreadUrl}
          target="_blank"
          rel="noopener noreferrer"
          class="text-xs font-medium underline decoration-white/25 underline-offset-2 transition hover:text-primary-300"
          style="color: var(--color-surface-300);"
        >
          Open thread ↗
        </a>
      {/if}
    </div>

    {#if loading}
      <div
        role="status"
        class="flex items-center gap-2 py-4 text-sm"
        style="color: var(--color-surface-300);"
      >
        <div
          class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-primary-500 border-t-transparent"
        ></div>
        Loading comments...
      </div>
    {:else if error}
      <div
        role="alert"
        class="flex flex-wrap items-center justify-between gap-3 rounded-sm border px-3 py-2.5 text-sm"
        style="color: var(--color-error-300); border-color: color-mix(in oklch, var(--color-error-500) 28%, transparent); background: color-mix(in oklch, var(--color-error-500) 8%, transparent);"
      >
        <span>{error}</span>
        <button
          type="button"
          class="btn btn-sm preset-tonal"
          onclick={() => void loadComments(permalink, sort)}
        >
          Retry
        </button>
      </div>
    {:else if comments.length === 0}
      <div class="py-3 text-sm italic" style="color: var(--color-surface-300);">
        No comments yet.
      </div>
    {:else}
      {@render commentList(comments)}
      {#if moreCount > 0 && effectiveThreadUrl}
        <div class="pt-1">
          <a
            href={effectiveThreadUrl}
            target="_blank"
            rel="noopener noreferrer"
            class="inline-flex items-center gap-1.5 rounded-sm border px-3 py-1.5 text-xs font-medium no-underline transition hover:border-primary-400/50 hover:text-primary-300"
            style="border-color: color-mix(in oklch, var(--color-surface-100) 15%, transparent); background: color-mix(in oklch, var(--color-surface-800) 35%, transparent); color: var(--color-primary-300);"
          >
            View {moreCount} more {moreCount === 1 ? 'comment' : 'comments'} on Reddit
            →
          </a>
        </div>
      {/if}
    {/if}
  </div>
</div>

{#snippet commentList(items: Comment[], depth = 0)}
  <ul
    class="space-y-2 {depth > 0 && depth <= MAX_VISUAL_INDENT_DEPTH
      ? 'ml-2 sm:ml-3'
      : ''}"
    role="list"
  >
    {#each items as comment (comment.id)}
      {@const isCollapsed = Boolean(collapsedComments[comment.id])}
      {@const continuationHref = comment.permalink || effectiveThreadUrl}
      <li
        class="min-w-0 rounded-sm px-2.5 py-2 sm:px-3"
        style={depth > 0
          ? 'border-left: 2px solid color-mix(in oklch, var(--color-primary-500) 20%, transparent);'
          : 'background: color-mix(in oklch, var(--color-surface-800) 30%, transparent);'}
      >
        <div class="mb-1 flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 text-[11px]">
            {#if depth > MAX_VISUAL_INDENT_DEPTH}
              <span
                class="rounded px-1 py-0.5 text-[10px]"
                style="background: color-mix(in oklch, var(--color-primary-500) 12%, transparent); color: var(--color-primary-300);"
                title="Reply depth {depth}"
              >
                ↳ {depth}
              </span>
            {/if}
            <span
              class="font-semibold"
              style="color: var(--color-primary-300);"
            >
              u/{comment.author}
            </span>
            {#if comment.isSubmitter}
              <span
                class="rounded-sm px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide"
                style="background: color-mix(in oklch, var(--color-primary-500) 22%, transparent); color: var(--color-primary-200);"
                title="Original poster"
              >
                OP
              </span>
            {/if}
            <span style="color: var(--color-surface-300);">
              {comment.score} pts
            </span>
            {#if comment.createdAt}
              <span style="color: var(--color-surface-300);">
                {timeAgo(comment.createdAt)}
              </span>
            {/if}
            {#if comment.permalink}
              <a
                href={comment.permalink}
                target="_blank"
                rel="noopener noreferrer"
                class="underline decoration-white/25 underline-offset-2 transition hover:text-primary-300"
                style="color: var(--color-surface-300);"
                aria-label="Permalink to comment by {comment.author}"
              >
                Permalink
              </a>
            {/if}
          </div>
          <button
            type="button"
            class="rounded px-1.5 py-0.5 text-[11px] font-medium transition hover:bg-white/10"
            style="color: var(--color-surface-300);"
            aria-expanded={!isCollapsed}
            aria-label={isCollapsed
              ? `Expand comment by ${comment.author}`
              : `Collapse comment by ${comment.author}`}
            onclick={() => toggleComment(comment.id)}
          >
            {isCollapsed
              ? `+ Expand${comment.replies?.length ? ` (${comment.replies.length})` : ''}`
              : '−'}
          </button>
        </div>
        {#if !isCollapsed}
          <div
            class="prose prose-sm prose-glass max-w-none min-w-0 overflow-x-auto break-words text-sm leading-relaxed"
            style="color: color-mix(in oklch, var(--color-surface-100) 85%, transparent);"
          >
            <!-- eslint-disable-next-line svelte/no-at-html-tags -->
            {@html formatContent(comment.body, 'https://www.reddit.com')}
          </div>
          {#if comment.replies?.length}
            {@render commentList(comment.replies, depth + 1)}
          {/if}
          {#if (comment.moreCount || comment.continueThread) && continuationHref}
            <div class="mt-2 pl-2 sm:pl-3">
              <a
                href={continuationHref}
                target="_blank"
                rel="noopener noreferrer"
                class="inline-flex items-center gap-1 text-xs font-medium underline decoration-primary-400/40 underline-offset-2 transition hover:text-primary-200"
                style="color: var(--color-primary-300);"
              >
                {#if comment.moreCount}
                  {comment.moreCount} more {comment.moreCount === 1
                    ? 'reply'
                    : 'replies'} on Reddit →
                {:else}
                  Continue this thread on Reddit →
                {/if}
              </a>
            </div>
          {/if}
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}
