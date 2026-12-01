<script lang="ts">
  import { tick, untrack } from 'svelte';
  import PaginationControl from '#lib/components/PaginationControl.svelte';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import { type RedditComment } from '#lib/reddit-comments.ts';
  import {
    createFocusGuard,
    findElementById,
    restorePaginationFocus,
  } from '#lib/utils/focus.ts';
  import { formatContent } from '#lib/utils/format.ts';

  type Comment = RedditComment;

  const MAX_VISUAL_INDENT_DEPTH = 4;
  const PRELOAD_MARGIN_PX = 300;
  const TOP_LEVEL_PAGE_SIZE = 20;
  const INITIAL_DEPTH1_REPLIES = 3;
  const REPLY_PAGE_SIZE = 10;
  const REDDIT_BASE_URL = 'https://www.reddit.com';

  class CommentUiState {
    collapsed = $state(false);
    visibleReplies: number;

    constructor(initialVisibleReplies: number) {
      this.visibleReplies = $state(initialVisibleReplies);
    }
  }

  let {
    permalink,
    useProxy = false,
  }: {
    permalink: string;
    useProxy?: boolean;
  } = $props();

  let comments = $state<Comment[]>([]);
  let loading = $state(false);
  let hasLoaded = $state(false);
  let error = $state('');
  let expanded = $state(true);
  let topLevelPages = $state(1);
  let containerEl = $state<HTMLDivElement | null>(null);
  let disclosureButtonEl = $state<HTMLButtonElement | null>(null);
  let topLevelPaginationButtonEl = $state<HTMLButtonElement | null>(null);

  let hasStartedLoad = false;
  let preloadObserver: IntersectionObserver | null = null;
  let requestSeq = 0;

  const commentsId = $props.id();
  const commentUiState = new WeakMap<Comment, CommentUiState>();
  const commentHtmlCache = new WeakMap<
    Comment,
    { source: string; formatted: string }
  >();

  const visibleTopLevelLimit = $derived(topLevelPages * TOP_LEVEL_PAGE_SIZE);
  const visibleTopLevelComments = $derived(
    comments.slice(0, visibleTopLevelLimit),
  );
  const remainingTopLevelCount = $derived(
    Math.max(0, comments.length - visibleTopLevelComments.length),
  );

  function defaultVisibleReplies(depth: number): number {
    return depth < 1 ? INITIAL_DEPTH1_REPLIES : 0;
  }

  function getCommentState(comment: Comment, depth: number): CommentUiState {
    let state = commentUiState.get(comment);
    if (!state) {
      state = new CommentUiState(
        Math.min(comment.replies?.length ?? 0, defaultVisibleReplies(depth)),
      );
      commentUiState.set(comment, state);
    }
    return state;
  }

  function getFormattedCommentBody(comment: Comment): string {
    const source = comment.body;
    if (!source) return '';

    const cached = commentHtmlCache.get(comment);
    if (cached?.source === source) return cached.formatted;

    const formatted = formatContent(source, REDDIT_BASE_URL);
    commentHtmlCache.set(comment, { source, formatted });
    return formatted;
  }

  function timeAgo(iso: string): string {
    const then = new Date(iso).getTime();
    const now = Date.now();
    const diff = Math.max(0, Math.floor((now - then) / 1000));
    if (diff < 60) return `${diff}s`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
    return `${Math.floor(diff / 86400)}d`;
  }

  function disconnectObserver() {
    if (preloadObserver) {
      preloadObserver.disconnect();
      preloadObserver = null;
    }
  }

  function resolveScrollRoot(node: HTMLElement): Element | null {
    if (typeof node.closest !== 'function') return null;
    const candidate = node.closest('#main-content, main');
    if (!candidate) return null;
    if (
      typeof window !== 'undefined' &&
      typeof window.getComputedStyle === 'function'
    ) {
      const style = window.getComputedStyle(candidate);
      const overflowY = style?.overflowY ?? '';
      if (overflowY && !/(auto|scroll|overlay)/.test(overflowY)) {
        return null;
      }
    }
    return candidate;
  }

  function isNearViewport(
    node: HTMLElement,
    scrollRoot: Element | null,
  ): boolean {
    if (
      typeof window === 'undefined' ||
      typeof node.getBoundingClientRect !== 'function'
    ) {
      return false;
    }

    const rect = node.getBoundingClientRect();
    if (
      rect.width === 0 &&
      rect.height === 0 &&
      rect.top === 0 &&
      rect.bottom === 0
    ) {
      return false;
    }

    const viewportHeight =
      window.innerHeight || document.documentElement?.clientHeight || 0;
    let topBound = 0;
    let bottomBound = viewportHeight;

    if (scrollRoot && typeof scrollRoot.getBoundingClientRect === 'function') {
      const rootRect = scrollRoot.getBoundingClientRect();
      if (rootRect.height > 0) {
        topBound =
          viewportHeight > 0 ? Math.max(0, rootRect.top) : rootRect.top;
        bottomBound =
          viewportHeight > 0
            ? Math.min(viewportHeight, rootRect.bottom)
            : rootRect.bottom;
      }
    }

    if (bottomBound <= topBound) return false;

    return (
      rect.top <= bottomBound + PRELOAD_MARGIN_PX &&
      rect.bottom >= topBound - PRELOAD_MARGIN_PX
    );
  }

  async function fetchCommentsFromServer(
    url: string,
    proxyFlag: boolean,
  ): Promise<Comment[]> {
    const res = await fetchWithCsrf('/api/reddit/comments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, useProxy: proxyFlag }),
    });

    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Error ${res.status}`);
    }

    const data = await res.json();
    return data.comments || [];
  }

  async function loadComments(
    targetPermalink = permalink,
    targetUseProxy = useProxy,
  ) {
    disconnectObserver();
    hasStartedLoad = true;
    const seq = ++requestSeq;
    loading = true;
    error = '';
    topLevelPages = 1;
    try {
      const loaded = await fetchCommentsFromServer(
        targetPermalink,
        targetUseProxy,
      );
      if (seq !== requestSeq) return;
      comments = loaded;
      hasLoaded = true;
      error = '';
    } catch (err: unknown) {
      if (seq !== requestSeq) return;
      comments = [];
      error = err instanceof Error ? err.message : 'Failed to load comments';
    } finally {
      if (seq === requestSeq) {
        loading = false;
      }
    }
  }

  function triggerInitialLoad(
    targetPermalink = permalink,
    targetUseProxy = useProxy,
  ) {
    if (hasStartedLoad) return;
    void loadComments(targetPermalink, targetUseProxy);
  }

  function handleDisclosureToggle() {
    expanded = !expanded;
    if (!hasStartedLoad) {
      triggerInitialLoad();
    }
  }

  function toggleComment(comment: Comment, depth: number) {
    const state = getCommentState(comment, depth);
    state.collapsed = !state.collapsed;
  }

  async function showMoreTopLevelComments(trigger?: HTMLElement | null) {
    if (remainingTopLevelCount <= 0) return;
    const focusGuard = createFocusGuard(trigger ?? topLevelPaginationButtonEl);
    const previousCount = visibleTopLevelComments.length;
    const firstNewItemId = comments[previousCount]?.id ?? null;
    topLevelPages += 1;
    const nextLastIndex =
      Math.min(comments.length, topLevelPages * TOP_LEVEL_PAGE_SIZE) - 1;
    const lastItemId = comments[nextLastIndex]?.id ?? null;
    await tick();
    restorePaginationFocus({
      guard: focusGuard,
      firstNewItemId,
      lastItemId,
      resolveItemAnchor: (id) => findElementById(`${commentsId}-comment-${id}`),
      paginationButton: () => topLevelPaginationButtonEl,
      fallbackTarget: () => disclosureButtonEl,
    });
  }

  async function showMoreReplies(
    comment: Comment,
    depth: number,
    trigger?: HTMLElement | null,
  ) {
    const replies = comment.replies ?? [];
    const state = getCommentState(comment, depth);
    if (state.visibleReplies >= replies.length) return;
    const replyButtonId = `${commentsId}-more-replies-${comment.id}`;
    const focusGuard = createFocusGuard(
      trigger ?? findElementById(replyButtonId),
    );
    const previousCount = state.visibleReplies;
    const firstNewItemId = replies[previousCount]?.id ?? null;
    const nextCount = Math.min(replies.length, previousCount + REPLY_PAGE_SIZE);
    state.visibleReplies = nextCount;
    const lastItemId = replies[nextCount - 1]?.id ?? null;
    await tick();
    restorePaginationFocus({
      guard: focusGuard,
      firstNewItemId,
      lastItemId,
      resolveItemAnchor: (id) => findElementById(`${commentsId}-comment-${id}`),
      paginationButton: () => findElementById(replyButtonId),
      fallbackTarget: () =>
        findElementById(`${commentsId}-toggle-${comment.id}`) ??
        disclosureButtonEl,
    });
  }

  $effect(() => {
    const currentPermalink = permalink;
    const currentUseProxy = useProxy;
    const node = containerEl;
    if (!node) return;

    untrack(() => {
      disconnectObserver();
      requestSeq += 1;
      comments = [];
      loading = false;
      hasLoaded = false;
      error = '';
      topLevelPages = 1;
      hasStartedLoad = false;

      if (typeof IntersectionObserver === 'undefined') {
        triggerInitialLoad(currentPermalink, currentUseProxy);
        return;
      }

      const scrollRoot = resolveScrollRoot(node);
      if (isNearViewport(node, scrollRoot)) {
        triggerInitialLoad(currentPermalink, currentUseProxy);
        return;
      }

      preloadObserver = new IntersectionObserver(
        (entries) => {
          if (
            entries.some(
              (entry) => entry.isIntersecting || entry.intersectionRatio > 0,
            )
          ) {
            disconnectObserver();
            triggerInitialLoad(currentPermalink, currentUseProxy);
          }
        },
        {
          root: scrollRoot,
          rootMargin: `${PRELOAD_MARGIN_PX}px 0px`,
        },
      );
      preloadObserver.observe(node);
    });

    return () => {
      disconnectObserver();
      requestSeq += 1;
    };
  });
</script>

<div bind:this={containerEl} class="mt-8">
  <button
    bind:this={disclosureButtonEl}
    class="flex w-full items-center justify-between gap-2 text-left"
    type="button"
    aria-expanded={expanded}
    aria-controls={commentsId}
    onclick={handleDisclosureToggle}
  >
    <div class="flex items-center gap-2">
      <svg
        aria-hidden="true"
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
      {#if hasLoaded && !loading && !error}
        <span class="text-sm" style="color: var(--color-surface-300);">
          {comments.length} top-level
        </span>
      {/if}
    </div>
    <svg
      aria-hidden="true"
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
          onclick={() => void loadComments(permalink, useProxy)}
        >
          Retry
        </button>
      </div>
    {:else if !hasLoaded}
      <!-- Deferred until scrolled near viewport or toggled -->
    {:else if comments.length === 0}
      <div class="py-3 text-sm italic" style="color: var(--color-surface-300);">
        No comments yet.
      </div>
    {:else}
      {@render commentList(visibleTopLevelComments, 0)}
      {#if remainingTopLevelCount > 0}
        <PaginationControl
          bind:buttonEl={topLevelPaginationButtonEl}
          label="Show {Math.min(
            TOP_LEVEL_PAGE_SIZE,
            remainingTopLevelCount,
          )} more {Math.min(TOP_LEVEL_PAGE_SIZE, remainingTopLevelCount) === 1
            ? 'comment'
            : 'comments'}"
          busyAnnouncement="Loading more comments."
          onActivate={(button) => showMoreTopLevelComments(button)}
        />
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
      {@const commentState = getCommentState(comment, depth)}
      {@const isCollapsed = commentState.collapsed}
      {@const allReplies = comment.replies ?? []}
      {@const totalReplies = allReplies.length}
      {@const visibleReplies = allReplies.slice(0, commentState.visibleReplies)}
      {@const remainingRepliesCount = Math.max(
        0,
        totalReplies - visibleReplies.length,
      )}
      {@const bodyId = `${commentsId}-body-${comment.id}`}
      <li
        id="{commentsId}-comment-{comment.id}"
        tabindex="-1"
        class="min-w-0 rounded-sm px-2.5 py-2 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary-400/60 sm:px-3"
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
            <span style="color: var(--color-surface-300);">
              {comment.score} pts
            </span>
            <span style="color: var(--color-surface-300);">
              {timeAgo(comment.createdAt)}
            </span>
          </div>
          <button
            id="{commentsId}-toggle-{comment.id}"
            type="button"
            class="inline-flex min-h-6 min-w-6 items-center justify-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition hover:bg-white/10"
            style="color: var(--color-surface-300);"
            aria-expanded={!isCollapsed}
            aria-controls={bodyId}
            aria-label={isCollapsed
              ? `Expand comment by ${comment.author}${totalReplies > 0 ? ` (${totalReplies} ${totalReplies === 1 ? 'reply' : 'replies'})` : ''}`
              : `Collapse comment by ${comment.author}`}
            onclick={() => toggleComment(comment, depth)}
          >
            {#if isCollapsed}
              <span aria-hidden="true">+</span>
              <span>Expand</span>
              {#if totalReplies > 0}
                <span aria-hidden="true">({totalReplies})</span>
              {/if}
            {:else}
              <span aria-hidden="true">−</span>
            {/if}
          </button>
        </div>
        <div id={bodyId} class="space-y-2" hidden={isCollapsed}>
          <div
            class="prose prose-sm prose-glass max-w-none min-w-0 overflow-x-auto break-words text-sm leading-relaxed"
            style="color: color-mix(in oklch, var(--color-surface-100) 85%, transparent);"
          >
            <!-- eslint-disable-next-line svelte/no-at-html-tags -->
            {@html getFormattedCommentBody(comment)}
          </div>
          {#if visibleReplies.length > 0}
            {@render commentList(visibleReplies, depth + 1)}
          {/if}
          {#if remainingRepliesCount > 0}
            {@const nextBatchCount = Math.min(
              REPLY_PAGE_SIZE,
              remainingRepliesCount,
            )}
            {@const replyButtonText =
              visibleReplies.length === 0
                ? `Show ${nextBatchCount} ${nextBatchCount === 1 ? 'reply' : 'replies'}`
                : `Show ${nextBatchCount} more ${nextBatchCount === 1 ? 'reply' : 'replies'}`}
            <div
              class={depth + 1 <= MAX_VISUAL_INDENT_DEPTH ? 'ml-2 sm:ml-3' : ''}
            >
              <button
                id="{commentsId}-more-replies-{comment.id}"
                type="button"
                class="inline-flex min-h-6 items-center gap-1 rounded px-2 py-1 text-xs font-medium transition hover:bg-white/10"
                style="color: var(--color-primary-300);"
                aria-label="{replyButtonText} to u/{comment.author}"
                onclick={(event) =>
                  void showMoreReplies(comment, depth, event.currentTarget)}
              >
                {replyButtonText}
                {#if remainingRepliesCount > nextBatchCount}
                  <span
                    aria-hidden="true"
                    style="color: var(--color-surface-300);"
                  >
                    ({remainingRepliesCount} remaining)
                  </span>
                {/if}
              </button>
            </div>
          {/if}
        </div>
      </li>
    {/each}
  </ul>
{/snippet}
