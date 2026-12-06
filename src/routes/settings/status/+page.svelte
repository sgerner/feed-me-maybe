<script lang="ts">
  import { refreshAll } from '$app/navigation';
  import { fly } from 'svelte/transition';
  import { retryFailedCrawls, syncFeed } from '#lib/feeds.ts';
  import { isConfigSuspendedReason } from '#lib/redirect-banner.ts';
  type RecentJob = {
    id?: string;
    status: string;
    created_at: number;
    articles_found?: number | null;
    articles_new?: number | null;
  };

  type RecentError = {
    id?: string | number;
    source: string;
    message: string;
    path?: string | null;
    method?: string | null;
    details?: Record<string, unknown>;
    created_at: number;
  };

  type CrawlFailureItem = {
    id: string;
    status: string;
    attempts: number;
    maxAttempts: number;
    scheduledAt: number | null;
    completedAt: number | null;
    createdAt: number;
    errorMessage: string;
    httpStatus: number | null;
    retryable: boolean | null;
    cooldownUntil: number | null;
    articleId: string | null;
    articleTitle: string | null;
    feedId: string | null;
    feedTitle: string | null;
  };

  type WebhookFailureItem = {
    id: string;
    name: string;
    status: 'retrying' | 'failed' | string;
    attempts: number | null;
    maxAttempts: number | null;
    responseStatus: number | null;
    nextRetryAt: number | null;
    event: string | null;
    errorMessage: string;
    failedAt: number;
  };

  let {
    data: pageData,
  }: {
    data: {
      crawl?: {
        counts: {
          queued: number;
          processing: number;
          completed: number;
          failed: number;
        };
        retryableFailedCount: number;
        recentFailures: CrawlFailureItem[];
      };
      webhooks?: {
        counts: {
          queued: number;
          processing: number;
          retrying: number;
          delivered: number;
          failed: number;
        };
        oldestQueuedJobAt: number | null;
        activeFailures: WebhookFailureItem[];
      };
      jev?: {
        configured: boolean;
        activeProvider?: 'jev' | 'subq';
        activeProviderConfigured?: boolean;
        subqConfigured?: boolean;
        cooldownUntil?: number | null;
        oldestQueuedJobAt?: number | null;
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
      recentJobs?: RecentJob[];
      failingFeeds?: Array<{
        id: string;
        title: string;
        last_error: string;
        error_count: number;
        last_http_status?: number | null;
      }>;
      suspendedFeeds?: Array<{
        id: string;
        title: string;
        url?: string;
        last_error: string;
        error_count: number;
        poll_suspended_reason: string;
        last_http_status?: number | null;
        redirected_from_url?: string | null;
        redirect_target_url?: string | null;
        colliding_feed?: {
          id: string;
          title: string;
          url: string;
        } | null;
      }>;
      unreadableCredentialFeeds?: Array<{
        id: string;
        title: string;
        enabled: boolean;
        poll_suspended_reason: string | null;
        auth_password_unreadable: boolean;
        cookie_header_unreadable: boolean;
        error: string;
      }>;
      recentErrors?: RecentError[];
    };
  } = $props();

  function suspensionBadgeLabel(reason: string): string {
    if (reason === 'gone_410') return 'Retired (410)';
    if (reason === 'auth_redirect') return 'Reauth needed';
    if (reason === 'duplicate_redirect') return 'Duplicate redirect';
    if (reason === 'credentials_unreadable') return 'Credentials unreadable';
    return 'Auto-paused';
  }

  function suspendedSettingsActionLabel(reason: string): string {
    if (reason === 'auth_redirect' || reason === 'duplicate_redirect') {
      return 'Review redirect';
    }
    if (reason === 'credentials_unreadable') {
      return 'Update credentials';
    }
    return 'Open settings';
  }

  function formatQueuedAgo(timestamp: number): string {
    const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
    if (seconds < 2592000) return `${Math.floor(seconds / 86400)}d ago`;
    return new Date(timestamp).toLocaleDateString();
  }

  function formatWebhookEvent(event: string): string {
    return event.replace(/[._]+/g, ' ');
  }

  function suspensionSummary(feed: {
    poll_suspended_reason: string;
    error_count: number;
    last_error: string;
  }): string {
    const prefix =
      feed.poll_suspended_reason === 'gone_410'
        ? 'HTTP 410 Gone'
        : feed.poll_suspended_reason === 'duplicate_redirect'
          ? 'Duplicate redirect'
          : feed.poll_suspended_reason === 'auth_redirect'
            ? 'Cross-origin redirect'
            : feed.poll_suspended_reason === 'credentials_unreadable'
              ? 'Credentials unreadable'
              : `${feed.error_count} failed ${feed.error_count === 1 ? 'attempt' : 'attempts'}`;
    return feed.last_error ? `${prefix} · ${feed.last_error}` : prefix;
  }

  let refreshing = $state<string | null>(null);
  let retryingCrawls = $state(false);
  async function retryFeed(id: string) {
    if (refreshing) return;
    refreshing = id;
    try {
      const result = await syncFeed(id);
      if (result) {
        try {
          await refreshAll();
        } catch {
          // Preserve feed sync toast even if background reload fails.
        }
      }
    } finally {
      refreshing = null;
    }
  }

  async function handleRetryFailedCrawls() {
    if (retryingCrawls) return;
    retryingCrawls = true;
    try {
      const queued = await retryFailedCrawls();
      if (queued !== false) {
        try {
          await refreshAll();
        } catch {
          // Preserve retry toast even if background reload fails.
        }
      }
    } finally {
      retryingCrawls = false;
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
    {#if pageData.oldestQueuedJobAt}
      <p
        class="mt-0.5 text-[11px]"
        style="color: var(--color-surface-400, var(--color-surface-300));"
      >
        Oldest queued {formatQueuedAgo(pageData.oldestQueuedJobAt)}
      </p>
    {/if}
  </div>
</div>

{#if pageData.unreadableCredentialFeeds?.length}
  <h3 class="mb-3 mt-8 text-sm font-semibold text-warning-300">
    Unreadable feed credentials
  </h3>
  <div
    class="glass-card border p-4 text-xs"
    style="border-color: color-mix(in oklch, var(--color-warning-500) 24%, transparent);"
  >
    <p class="text-surface-200">
      Stored feed credentials cannot be decrypted with the current
      <code>APP_SECRET</code>. Outbound feed polls and publisher extractions are
      blocked for affected feeds until you restore the matching
      <code>APP_SECRET</code> or replace credentials in feed settings.
    </p>
    <ul class="mt-3 divide-y divide-white/10">
      {#each pageData.unreadableCredentialFeeds as feed (feed.id)}
        <li class="flex flex-wrap items-center justify-between gap-3 py-2.5">
          <div class="min-w-0 break-words">
            <div class="flex flex-wrap items-center gap-2">
              <a class="text-sm underline" href="/feeds/{feed.id}">
                {feed.title || 'Untitled feed'}
              </a>
              {#if feed.auth_password_unreadable}
                <span
                  class="inline-flex items-center px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider"
                  style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--color-warning-300); border-radius: 2px;"
                >
                  Password unreadable
                </span>
              {/if}
              {#if feed.cookie_header_unreadable}
                <span
                  class="inline-flex items-center px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider"
                  style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--color-warning-300); border-radius: 2px;"
                >
                  Cookie unreadable
                </span>
              {/if}
              {#if !feed.enabled}
                <span
                  class="inline-flex items-center px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-surface-300"
                  style="background: color-mix(in oklch, var(--color-surface-200) 10%, transparent); border-radius: 2px;"
                >
                  Paused
                </span>
              {/if}
            </div>
            {#if feed.error}
              <p class="mt-0.5 text-warning-300">{feed.error}</p>
            {/if}
          </div>
          <a
            class="btn preset-tonal px-3 py-1.5 text-xs no-underline"
            href="/feeds/{feed.id}?settings=1"
          >
            Open settings
          </a>
        </li>
      {/each}
    </ul>
  </div>
{/if}

{#if pageData.failingFeeds?.length}
  <h3 class="mb-3 mt-8 text-sm font-semibold">Failing feeds</h3>
  <ul class="glass-card divide-y divide-white/10 px-3">
    {#each pageData.failingFeeds as feed (feed.id)}
      {@const displayErrorCount = Math.max(1, Number(feed.error_count || 0))}
      <li class="flex items-center justify-between gap-3 py-3 text-sm">
        <div class="min-w-0 break-words">
          <a class="underline" href="/feeds/{feed.id}">
            {feed.title || 'Untitled feed'}
          </a>
          <p class="text-error-300">
            {displayErrorCount} failed {displayErrorCount === 1
              ? 'attempt'
              : 'attempts'}{feed.last_error ? ` · ${feed.last_error}` : ''}
          </p>
        </div>
        <button
          type="button"
          class="btn preset-filled-surface-200-800"
          aria-label="Retry {feed.title || 'Untitled feed'}"
          disabled={refreshing !== null}
          onclick={() => retryFeed(feed.id)}
        >
          {refreshing === feed.id ? 'Queuing…' : 'Retry'}
        </button>
      </li>
    {/each}
  </ul>
{/if}

{#if pageData.suspendedFeeds?.length}
  <h3 class="mb-3 mt-8 text-sm font-semibold">Suspended feeds</h3>
  <ul class="glass-card divide-y divide-white/10 px-3">
    {#each pageData.suspendedFeeds as feed (feed.id)}
      <li
        class="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"
      >
        <div class="min-w-0 break-words">
          <div class="flex flex-wrap items-center gap-2">
            <a class="underline" href="/feeds/{feed.id}">
              {feed.title || 'Untitled feed'}
            </a>
            <span
              class="rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider {feed.poll_suspended_reason ===
              'gone_410'
                ? 'bg-error-500/10 text-error-300'
                : 'bg-warning-500/10 text-warning-300'}"
            >
              {suspensionBadgeLabel(feed.poll_suspended_reason)}
            </span>
          </div>
          <p class="mt-0.5 text-xs text-surface-300">
            {suspensionSummary(feed)}
          </p>
          {#if feed.colliding_feed}
            <p class="mt-1 text-xs text-warning-200">
              Matches existing subscription:
              <a
                class="font-medium underline"
                href="/feeds/{feed.colliding_feed.id}"
              >
                {feed.colliding_feed.title}
              </a>
            </p>
          {/if}
        </div>
        <div class="flex shrink-0 flex-wrap items-center gap-2">
          {#if feed.colliding_feed}
            <a
              class="btn preset-tonal px-3 py-1.5 text-xs no-underline"
              href="/feeds/{feed.colliding_feed.id}"
            >
              Open duplicate feed
            </a>
          {/if}
          {#if isConfigSuspendedReason(feed.poll_suspended_reason)}
            <a
              class="btn preset-tonal px-3 py-1.5 text-xs no-underline"
              href="/feeds/{feed.id}?settings=1"
            >
              {suspendedSettingsActionLabel(feed.poll_suspended_reason)}
            </a>
          {:else}
            <a
              class="btn preset-tonal px-3 py-1.5 text-xs no-underline"
              href="/feeds/{feed.id}?settings=1"
            >
              Open settings
            </a>
            <button
              type="button"
              class="btn preset-filled-surface-200-800"
              aria-label="Retry {feed.title || 'Untitled feed'}"
              disabled={refreshing !== null}
              onclick={() => retryFeed(feed.id)}
            >
              {refreshing === feed.id ? 'Queuing…' : 'Retry'}
            </button>
          {/if}
        </div>
      </li>
    {/each}
  </ul>
{/if}

{#if pageData.crawl}
  <h3 class="mb-3 mt-8 text-sm font-semibold">Full-Text Crawling</h3>
  <div class="glass-card space-y-3 p-3 text-xs">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <p>
        <span class="mr-3">{pageData.crawl.counts.queued} queued</span>
        <span class="mr-3">{pageData.crawl.counts.processing} processing</span>
        <span class="mr-3">{pageData.crawl.counts.completed} completed</span>
        <span>{pageData.crawl.counts.failed} failed</span>
      </p>
      <button
        type="button"
        class="btn preset-filled-surface-200-800 px-3 py-1.5 text-xs"
        disabled={retryingCrawls || pageData.crawl.retryableFailedCount === 0}
        aria-busy={retryingCrawls}
        onclick={handleRetryFailedCrawls}
      >
        {retryingCrawls
          ? 'Queuing crawl retries…'
          : pageData.crawl.retryableFailedCount > 0
            ? `Retry failed crawls (${pageData.crawl.retryableFailedCount})`
            : 'Retry failed crawls'}
      </button>
    </div>
    <p style="color: var(--color-surface-300);">
      Publisher full-text crawls run separately from feed polling so extraction
      errors never increment feed error backoff.
    </p>
    {#if pageData.crawl.recentFailures.length > 0}
      <div class="space-y-2 border-t border-white/10 pt-2">
        <p class="font-medium">Recent crawl issues</p>
        {#each pageData.crawl.recentFailures as failure (failure.id)}
          <div class="border-t border-white/5 pt-2 first:border-t-0 first:pt-0">
            <div class="flex flex-wrap items-center gap-2">
              <span
                class="inline-flex items-center px-1.5 py-0.5 font-medium"
                style={failure.retryable === false
                  ? 'background: color-mix(in oklch, var(--color-error-500) 14%, transparent); color: var(--color-error-300); border-radius: 2px;'
                  : 'background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--color-warning-300); border-radius: 2px;'}
              >
                {failure.status === 'queued'
                  ? 'retrying'
                  : failure.retryable === false
                    ? 'permanent'
                    : 'failed'}
              </span>
              {#if failure.httpStatus}
                <span style="color: var(--color-surface-300);">
                  HTTP {failure.httpStatus}
                </span>
              {/if}
              <span style="color: var(--color-surface-300);">
                attempt {failure.attempts}/{failure.maxAttempts}
              </span>
              {#if failure.status === 'queued' && failure.scheduledAt}
                <span style="color: var(--color-surface-300);">
                  next retry {new Date(failure.scheduledAt).toLocaleString()}
                </span>
              {:else if failure.cooldownUntil}
                <span style="color: var(--color-surface-300);">
                  cooldown until {new Date(
                    failure.cooldownUntil,
                  ).toLocaleString()}
                </span>
              {/if}
            </div>
            <p class="mt-1">
              {#if failure.articleId}
                <a class="underline" href="/articles/{failure.articleId}">
                  {failure.articleTitle || 'Untitled article'}
                </a>
              {:else}
                {failure.articleTitle || 'Untitled article'}
              {/if}
              {#if failure.feedId}
                ·
                <a
                  class="underline text-surface-300"
                  href="/feeds/{failure.feedId}"
                >
                  {failure.feedTitle || 'Feed'}
                </a>
              {/if}
            </p>
            {#if failure.errorMessage}
              <p class="mt-0.5 text-error-300">{failure.errorMessage}</p>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </div>
{/if}

{#if pageData.webhooks}
  <h3 class="mb-3 mt-8 text-sm font-semibold">Webhook Deliveries</h3>
  <div class="glass-card space-y-3 p-3 text-xs">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <p>
        <span class="mr-3">{pageData.webhooks.counts.queued} queued</span>
        <span class="mr-3">
          {pageData.webhooks.counts.processing} processing
        </span>
        <span class="mr-3">{pageData.webhooks.counts.retrying} retrying</span>
        <span>
          {pageData.webhooks.counts.failed} failed
          {#if pageData.webhooks.oldestQueuedJobAt}
            · Oldest queued {formatQueuedAgo(
              pageData.webhooks.oldestQueuedJobAt,
            )}
          {/if}
        </span>
      </p>
      <a
        href="/settings/webhooks"
        class="btn preset-filled-surface-200-800 px-3 py-1.5 text-xs"
      >
        Manage webhooks
      </a>
    </div>
    <p style="color: var(--color-surface-300);">
      Outbound webhook deliveries retry up to 4 attempts and retain each
      webhook's latest delivery across 30-day cleanup.
    </p>
    {#if pageData.webhooks.activeFailures.length > 0}
      <div class="space-y-2 border-t border-white/10 pt-2">
        <p class="font-medium">Active webhook issues</p>
        {#each pageData.webhooks.activeFailures as failure (failure.id)}
          <div class="border-t border-white/5 pt-2 first:border-t-0 first:pt-0">
            <div class="flex flex-wrap items-center gap-2">
              <span
                class="inline-flex items-center px-1.5 py-0.5 font-medium"
                style={failure.status === 'failed'
                  ? 'background: color-mix(in oklch, var(--color-error-500) 14%, transparent); color: var(--color-error-300); border-radius: 2px;'
                  : 'background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--color-warning-300); border-radius: 2px;'}
              >
                {failure.status}
              </span>
              {#if failure.responseStatus != null}
                <span style="color: var(--color-surface-300);">
                  HTTP {failure.responseStatus}
                </span>
              {/if}
              {#if failure.attempts != null && failure.maxAttempts != null}
                <span style="color: var(--color-surface-300);">
                  attempt {failure.attempts}/{failure.maxAttempts}
                  {#if failure.event}
                    · {formatWebhookEvent(failure.event)}
                  {/if}
                </span>
              {:else if failure.event}
                <span style="color: var(--color-surface-300);">
                  {formatWebhookEvent(failure.event)}
                </span>
              {/if}
              {#if failure.status === 'retrying' && failure.nextRetryAt}
                <span style="color: var(--color-surface-300);">
                  next retry {new Date(failure.nextRetryAt).toLocaleString()}
                </span>
              {/if}
            </div>
            <p class="mt-1">
              <a class="underline" href="/settings/webhooks">
                {failure.name || 'Untitled webhook'}
              </a>
              {#if failure.errorMessage}
                <span class="ml-2 text-error-300">{failure.errorMessage}</span>
              {/if}
            </p>
          </div>
        {/each}
      </div>
    {/if}
  </div>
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
    {#if pageData.aiCooldownUntil || pageData.jev.oldestQueuedJobAt}
      <p>
        {#if pageData.aiCooldownUntil}
          AI enrichment cooldown until {new Date(
            pageData.aiCooldownUntil,
          ).toLocaleString()}
        {/if}
        {#if pageData.aiCooldownUntil && pageData.jev.oldestQueuedJobAt}
          ·
        {/if}
        {#if pageData.jev.oldestQueuedJobAt}
          Oldest queued job {new Date(
            pageData.jev.oldestQueuedJobAt,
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
            <a class="underline" href="/articles/{item.id}">
              {item.title || 'Untitled article'}
            </a>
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
    >
      <path
        d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"
      /><polyline points="14 2 14 8 20 8" />
    </svg>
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
              stroke-width="3"
            >
              <path d="M20 6 9 17l-5-5" />
            </svg>
          {:else if job.status === 'canceled'}
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="3"
            >
              <circle cx="12" cy="12" r="10" /><line
                x1="8"
                y1="12"
                x2="16"
                y2="12"
              />
            </svg>
          {:else}
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="3"
            >
              <circle cx="12" cy="12" r="10" /><line
                x1="12"
                y1="8"
                x2="12"
                y2="12"
              /><line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
          {/if}
          {job.status}
        </span>
        <span style="color: var(--color-surface-100);">
          {new Date(job.created_at).toLocaleString()}
        </span>
        <span style="color: var(--color-surface-300);">
          {job.articles_found || 0} found, {job.articles_new || 0} new
        </span>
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
    >
      <path
        d="M12 9v4M12 17h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"
      />
    </svg>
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
          <span style="color: var(--color-surface-100);">
            {new Date(errorRow.created_at).toLocaleString()}
          </span>
          {#if errorRow.method}
            <span style="color: var(--color-surface-300);">
              {errorRow.method}
            </span>
          {/if}
          {#if errorRow.path}
            <span style="color: var(--color-surface-300);">
              {errorRow.path}
            </span>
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
