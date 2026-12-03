<script lang="ts">
  import { refreshAll } from '$app/navigation';
  import { fly } from 'svelte/transition';
  import { retryFailedCrawls, syncFeed } from '#lib/feeds.ts';
  type RecentJob = {
    id?: string;
    status: string;
    created_at: number;
    articles_found?: number | null;
    articles_new?: number | null;
  };

  type RecentError = {
    id?: string;
    source: string;
    message: string;
    path?: string | null;
    method?: string | null;
    details?: Record<string, unknown>;
    created_at: number;
  };

  let { data: pageData } = $props<{
    data: {
      jev?: {
        configured: boolean;
        activeProvider?: 'jev' | 'subq';
        activeProviderConfigured?: boolean;
        subqConfigured?: boolean;
        cooldownUntil?: number | null;
        errors?: Array<{
          id: string;
          title: string;
          jev_error: string;
          jev_processed_at: number | null;
        }>;
        scored: number;
        missing: number | null;
        jobs: Array<{ status: string; count: number }>;
        recentJobs: Array<{
          id: string;
          status: string;
          attempts: number;
          max_attempts: number;
          scheduled_at: number | null;
          error_message: string | null;
        }>;
      };
      feedCount?: number;
      articleCount?: number;
      jobCount?: number;
      oldestQueuedJobAt?: number | null;
      aiCooldownUntil?: number | null;
      crawl?: {
        queuedCount: number;
        processingCount: number;
        completedCount: number;
        failedCount: number;
        counts?: {
          queued: number;
          processing: number;
          completed: number;
          failed: number;
        };
        retryableFailedCount?: number;
        jobs: Array<{ status: string; count: number }>;
        activeLeases: Array<{
          id: string;
          article_id: string | null;
          article_title: string | null;
          feed_id?: string | null;
          feed_title: string | null;
          attempts: number;
          max_attempts: number;
          started_at: number | null;
          lease_expires_at: number | null;
        }>;
        recentFailures: Array<{
          id: string;
          status: string;
          article_id: string | null;
          article_title: string | null;
          feed_id?: string | null;
          feed_title: string | null;
          attempts: number;
          max_attempts: number;
          scheduled_at: number | null;
          completed_at: number | null;
          created_at: number;
          error_message: string | null;
          httpStatus?: number | null;
          retryable?: boolean;
          cooldownUntil?: number | null;
        }>;
      };
      recentJobs?: RecentJob[];
      failingFeeds?: Array<{
        id: string;
        title: string;
        last_error: string;
        error_count: number;
      }>;
      recentErrors?: RecentError[];
    };
  }>();

  let refreshing = $state<string | null>(null);
  let retryingCrawls = $state(false);
  async function retryFeed(id: string) {
    if (refreshing || retryingCrawls) return;
    refreshing = id;
    let synced: boolean;
    try {
      const result = await syncFeed(id);
      synced = Boolean(result);
    } finally {
      refreshing = null;
    }
    if (synced) {
      try {
        await refreshAll();
      } catch {
        // Keep post-mutation state if background refresh fails.
      }
    }
  }

  async function handleRetryFailedCrawls() {
    if (retryingCrawls || refreshing !== null) return;
    retryingCrawls = true;
    let retried: boolean;
    try {
      const result = await retryFailedCrawls();
      retried = Boolean(result && result.queued > 0);
    } finally {
      retryingCrawls = false;
    }
    if (retried) {
      try {
        await refreshAll();
      } catch {
        // Keep post-mutation state if background refresh fails.
      }
    }
  }
</script>

<svelte:head>
  <title>System Status · Feed Me Maybe</title>
</svelte:head>

<h2 class="section-title text-lg">System Status</h2>
<p class="section-subtitle">Overview of your RSS reader instance.</p>

<div class="mt-8 grid grid-cols-3 gap-4">
  <div class="stat-card" in:fly={{ y: 12, duration: 300 }}>
    <p class="stat-value">{pageData.feedCount}</p>
    <p
      class="mt-1 text-xs font-medium"
      style="color: var(--color-surface-300);"
    >
      Feeds
    </p>
  </div>
  <div class="stat-card" in:fly={{ y: 12, duration: 300, delay: 60 }}>
    <p class="stat-value">{pageData.articleCount}</p>
    <p
      class="mt-1 text-xs font-medium"
      style="color: var(--color-surface-300);"
    >
      Articles
    </p>
  </div>
  <div class="stat-card" in:fly={{ y: 12, duration: 300, delay: 120 }}>
    <p class="stat-value">{pageData.jobCount}</p>
    <p
      class="mt-1 text-xs font-medium"
      style="color: var(--color-surface-300);"
    >
      Pending Jobs
    </p>
    {#if pageData.crawl && (pageData.crawl.processingCount > 0 || pageData.crawl.queuedCount > 0 || pageData.crawl.failedCount > 0)}
      <p class="mt-1 text-[11px]" style="color: var(--color-surface-300);">
        {[
          `${pageData.crawl.processingCount} active crawl ${pageData.crawl.processingCount === 1 ? 'lease' : 'leases'}`,
          `${pageData.crawl.queuedCount} queued`,
          pageData.crawl.failedCount > 0
            ? `${pageData.crawl.failedCount} failed`
            : '',
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
    {/if}
  </div>
</div>

{#if pageData.crawl}
  <h3 class="mb-3 mt-8 text-sm font-semibold">Full-Text Extraction</h3>
  <div class="glass-card space-y-2 p-3 text-xs">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <p>
        <span class="mr-3">{pageData.crawl.processingCount} processing</span>
        <span class="mr-3">{pageData.crawl.queuedCount} queued</span>
        <span class="mr-3">{pageData.crawl.completedCount} completed</span>
        <span>{pageData.crawl.failedCount} failed</span>
      </p>
      <button
        type="button"
        class="btn preset-filled-surface-200-800 btn-sm"
        disabled={retryingCrawls ||
          refreshing !== null ||
          (pageData.crawl.retryableFailedCount ?? 0) === 0}
        onclick={handleRetryFailedCrawls}
      >
        {retryingCrawls ? 'Queuing…' : 'Retry failed crawls'}
      </button>
    </div>
    <p style="color: var(--color-surface-300);">
      Transient rate limits and server errors retry automatically with backoff.
      Manual retries queue up to 25 failed articles on active full-text feeds.
    </p>
    {#if pageData.crawl.activeLeases.length > 0}
      <div class="space-y-1.5 border-t border-white/10 pt-2">
        <p class="font-medium">Active extraction leases</p>
        {#each pageData.crawl.activeLeases as lease (lease.id)}
          <div class="text-surface-200">
            {#if lease.article_id}
              <a class="underline" href="/articles/{lease.article_id}"
                >{lease.article_title || lease.article_id}</a
              >
            {:else}
              <span>{lease.article_title || lease.id}</span>
            {/if}
            {#if lease.feed_id}
              <span class="text-surface-300"> · </span>
              <a
                class="underline text-surface-300"
                href="/feeds/{lease.feed_id}"
                >{lease.feed_title || lease.feed_id}</a
              >
            {:else if lease.feed_title}
              <span class="text-surface-300">{` · ${lease.feed_title}`}</span>
            {/if}
            <span class="text-surface-300"
              >{` · ${[
                `attempt ${lease.attempts}/${lease.max_attempts}`,
                lease.lease_expires_at
                  ? `lease until ${new Date(lease.lease_expires_at).toLocaleTimeString()}`
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')}`}</span
            >
          </div>
        {/each}
      </div>
    {/if}
    {#if pageData.crawl.recentFailures.length > 0}
      <div class="space-y-2 border-t border-white/10 pt-2">
        <p class="font-medium">Recent extraction errors</p>
        {#each pageData.crawl.recentFailures as failure (failure.id)}
          <div
            class="space-y-0.5 border-t border-white/5 pt-2 first:border-t-0 first:pt-0"
          >
            <p>
              {#if failure.article_id}
                <a class="underline" href="/articles/{failure.article_id}"
                  >{failure.article_title || failure.article_id}</a
                >
              {:else}
                <span>{failure.article_title || failure.id}</span>
              {/if}
              {#if failure.feed_id}
                · <a
                  class="underline"
                  style="color: var(--color-surface-300);"
                  href="/feeds/{failure.feed_id}"
                  >{failure.feed_title || failure.feed_id}</a
                >
              {:else if failure.feed_title}
                <span class="text-surface-300"
                  >{` · ${failure.feed_title}`}</span
                >
              {/if}
            </p>
            <p style="color: var(--color-surface-300);">
              {[
                `${failure.status === 'queued' ? 'retry scheduled' : 'failed'} (attempt ${failure.attempts}/${failure.max_attempts})`,
                ...(failure.httpStatus != null
                  ? [`HTTP ${failure.httpStatus}`]
                  : []),
                failure.retryable ? 'transient' : 'permanent',
                failure.status === 'queued' && failure.scheduled_at
                  ? `next at ${new Date(failure.scheduled_at).toLocaleTimeString()}`
                  : failure.status === 'failed' &&
                      failure.retryable &&
                      failure.cooldownUntil
                    ? `cooldown until ${new Date(failure.cooldownUntil).toLocaleTimeString()}`
                    : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
            {#if failure.error_message}
              <p class="text-error-300">{failure.error_message}</p>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </div>
{/if}

{#if pageData.failingFeeds?.length}
  <h3 class="mb-3 mt-8 text-sm font-semibold">Failing feeds</h3>
  <ul class="glass-card divide-y divide-white/10 px-3">
    {#each pageData.failingFeeds as feed (feed.id)}
      <li class="flex items-center justify-between gap-3 py-3 text-sm">
        <div class="min-w-0 break-words">
          <a class="underline" href="/feeds/{feed.id}"
            >{feed.title || 'Untitled feed'}</a
          >
          <p class="text-error-300">
            {feed.error_count} failed {feed.error_count === 1
              ? 'attempt'
              : 'attempts'}{feed.last_error ? ` · ${feed.last_error}` : ''}
          </p>
        </div>
        <button
          type="button"
          class="btn preset-filled-surface-200-800"
          aria-label="Retry {feed.title || 'Untitled feed'}"
          disabled={refreshing !== null || retryingCrawls}
          onclick={() => retryFeed(feed.id)}
        >
          {refreshing === feed.id ? 'Queuing…' : 'Retry'}
        </button>
      </li>
    {/each}
  </ul>
{/if}

{#if pageData.jev}
  <h3 class="mb-3 mt-8 text-sm font-semibold">Article Ranking</h3>
  <div class="glass-card space-y-2 p-3 text-xs">
    {#if pageData.jev.activeProvider}
      <p>
        Selected provider: {pageData.jev.activeProvider === 'subq'
          ? 'SubQ Snap'
          : 'Jev'} · {pageData.jev.activeProviderConfigured
          ? 'configured'
          : 'API key missing'}
      </p>
      <p>
        Jev key: {pageData.jev.configured ? 'configured' : 'missing'} · SubQ key:
        {pageData.jev.subqConfigured ? 'configured' : 'missing'}
      </p>
    {/if}
    <p>
      {#if pageData.jev.cooldownUntil}
        Cooldown active until {new Date(
          pageData.jev.cooldownUntil,
        ).toLocaleString()}
      {:else if pageData.jev.activeProvider}
        {pageData.jev.activeProviderConfigured
          ? 'Active provider ready'
          : 'Paused: active provider API key not configured'}
      {:else}
        {pageData.jev.configured
          ? 'Configured'
          : 'Paused: API key not configured'}
      {/if} · {pageData.jev.scored} scored · {pageData.jev.missing ?? 0} missing scores
    </p>
    {#if pageData.aiCooldownUntil || pageData.oldestQueuedJobAt}
      <p>
        {#if pageData.aiCooldownUntil}
          AI enrichment cooldown until {new Date(
            pageData.aiCooldownUntil,
          ).toLocaleString()}
        {/if}
        {#if pageData.aiCooldownUntil && pageData.oldestQueuedJobAt}
          ·
        {/if}
        {#if pageData.oldestQueuedJobAt}
          Oldest queued job {new Date(
            pageData.oldestQueuedJobAt,
          ).toLocaleString()}
        {/if}
      </p>
    {/if}
    <p>
      {#each pageData.jev.jobs as group (group.status)}
        <span class="mr-3">{group.count} {group.status}</span>
      {/each}
    </p>
    <p>
      Missing scores are backfilled gradually. Failed jobs stop after their
      retry budget is exhausted.
    </p>
    {#each pageData.jev.recentJobs as job (job.id)}
      <div class="border-t border-white/10 pt-2">
        <p>
          {job.status} · attempt {job.attempts}/{job.max_attempts}{#if job.status === 'queued' && job.scheduled_at}
            · scheduled {new Date(job.scheduled_at).toLocaleString()}{/if}
        </p>
        {#if job.error_message}<p>{job.error_message}</p>{/if}
      </div>
    {/each}
    {#if pageData.jev.errors?.length}
      <div class="space-y-1 border-t border-white/10 pt-2">
        <p class="font-medium">Recent ranking errors</p>
        {#each pageData.jev.errors as item (item.id)}
          <p class="text-error-300">
            <a class="underline" href="/articles/{item.id}"
              >{item.title || 'Untitled article'}</a
            >
            · {item.jev_error}
          </p>
        {/each}
      </div>
    {/if}
  </div>
{/if}

{#if (pageData.recentJobs ?? []).length > 0}
  <h3
    class="mb-3 mt-8 flex items-center gap-2 text-sm font-semibold"
    style="color: var(--color-surface-100);"
  >
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      ><path
        d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"
      /><polyline points="14 2 14 8 20 8" /></svg
    >
    Recent Fetches
  </h3>
  <div class="space-y-2">
    {#each pageData.recentJobs ?? [] as job, i (job.id)}
      <div
        class="glass-card flex items-center gap-3 p-3 text-xs"
        in:fly={{ y: 8, duration: 250, delay: Math.min(i * 40, 300) }}
      >
        <span
          class="inline-flex items-center gap-1 px-2 py-0.5 font-medium"
          style={job.status === 'success'
            ? 'background: color-mix(in oklch, var(--color-success-500) 12%, transparent); color: var(--color-success-300); border-radius: 2px;'
            : job.status === 'canceled'
              ? 'background: color-mix(in oklch, var(--color-surface-200) 12%, transparent); color: var(--color-surface-300); border-radius: 2px;'
              : 'background: color-mix(in oklch, var(--color-warning-500) 12%, transparent); color: var(--color-warning-300); border-radius: 2px;'}
        >
          {#if job.status === 'success'}
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="3"><path d="M20 6 9 17l-5-5" /></svg
            >
          {:else if job.status === 'canceled'}
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="3"
              ><circle cx="12" cy="12" r="10" /><line
                x1="8"
                y1="12"
                x2="16"
                y2="12"
              /></svg
            >
          {:else}
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="3"
              ><circle cx="12" cy="12" r="10" /><line
                x1="12"
                y1="8"
                x2="12"
                y2="12"
              /><line x1="12" y1="16" x2="12.01" y2="16" /></svg
            >
          {/if}
          {job.status}
        </span>
        <span style="color: var(--color-surface-100);"
          >{new Date(job.created_at).toLocaleString()}</span
        >
        <span style="color: var(--color-surface-300);"
          >{job.articles_found || 0} found, {job.articles_new || 0} new</span
        >
      </div>
    {/each}
  </div>
{/if}

{#if (pageData.recentErrors ?? []).length > 0}
  <h3
    class="mb-3 mt-8 flex items-center gap-2 text-sm font-semibold"
    style="color: var(--color-surface-100);"
  >
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      ><path
        d="M12 9v4M12 17h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"
      /></svg
    >
    Recent Errors
  </h3>
  <div class="space-y-2">
    {#each pageData.recentErrors ?? [] as errorRow, i (errorRow.id)}
      <div
        class="glass-card flex flex-col gap-2 p-3 text-xs"
        in:fly={{ y: 8, duration: 250, delay: Math.min(i * 40, 300) }}
      >
        <div class="flex flex-wrap items-center gap-2">
          <span
            class="inline-flex items-center gap-1 px-2 py-0.5 font-medium"
            style="background: color-mix(in oklch, var(--color-error-500) 12%, transparent); color: var(--color-error-300); border-radius: 2px;"
          >
            {errorRow.source}
          </span>
          <span style="color: var(--color-surface-100);"
            >{new Date(errorRow.created_at).toLocaleString()}</span
          >
          {#if errorRow.method}
            <span style="color: var(--color-surface-300);"
              >{errorRow.method}</span
            >
          {/if}
          {#if errorRow.path}
            <span style="color: var(--color-surface-300);">{errorRow.path}</span
            >
          {/if}
        </div>
        <div
          style="color: color-mix(in oklch, var(--color-surface-100) 82%, transparent);"
        >
          {errorRow.message}
        </div>
        {#if errorRow.details && Object.keys(errorRow.details).length > 0}
          <pre
            class="overflow-x-auto rounded-sm p-2 text-[11px]"
            style="background: color-mix(in oklch, var(--color-surface-800) 30%, transparent); color: var(--color-surface-300);">{JSON.stringify(
              errorRow.details,
              null,
              2,
            )}</pre>
        {/if}
      </div>
    {/each}
  </div>
{/if}
