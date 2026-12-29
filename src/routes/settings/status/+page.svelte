<script lang="ts">
  import { tick } from 'svelte';
  import type { RankingProvider } from '#lib/server/ranking-provider.ts';
  import { SvelteSet } from 'svelte/reactivity';
  import { refreshAll } from '$app/navigation';
  import { fly } from 'svelte/transition';
  import { redirectToLoginOnUnauthorized } from '#lib/client/auth.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import { retryFailedCrawls, syncFeed } from '#lib/feeds.ts';
  import { isConfigSuspendedReason } from '#lib/redirect-banner.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import { createFocusGuard, findElementById } from '#lib/utils/focus.ts';
  type RecentJob = {
    id?: string;
    feed_id?: string | null;
    feed_title?: string | null;
    status: string;
    created_at: number;
    articles_found?: number | null;
    articles_new?: number | null;
    error_message?: string | null;
  };

  type RecentErrorContext = {
    feed?: { id: string; title: string; linked?: boolean } | null;
    article?: { id: string; title: string; linked?: boolean } | null;
    webhook?: { id: string; name: string; linked?: boolean } | null;
    badges?: string[];
    diagnostics?: Array<{ key: string; value: string }>;
  };

  type RecentError = {
    id?: string | number;
    source: string;
    message: string;
    path?: string | null;
    method?: string | null;
    details?: Record<string, unknown>;
    context?: RecentErrorContext;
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
        activeProvider?: RankingProvider;
        activeProviderConfigured?: boolean;
        subqConfigured?: boolean;
        cooldownUntil?: number | null;
        oldestQueuedJobAt?: number | null;
        retryableFailedCount?: number;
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
          article_id?: string | null;
          article_title?: string | null;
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
        custom_headers_unreadable?: boolean;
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

  const refreshingFeedIds = new SvelteSet<string>();
  let retryingFailing = $state(false);
  let retryingSuspended = $state(false);
  let retryingCrawls = $state(false);
  let retryingJev = $state(false);
  let jevRetryMessage = $state('');
  let jevRetryFailed = $state(false);

  const retryableSuspendedCount = $derived(
    (pageData.suspendedFeeds ?? []).filter(
      (feed) => !isConfigSuspendedReason(feed.poll_suspended_reason),
    ).length,
  );

  const activeRankingProviderConfigured = $derived(
    Boolean(pageData.jev?.activeProviderConfigured ?? pageData.jev?.configured),
  );

  const retryableJevCount = $derived(
    pageData.jev?.retryableFailedCount ??
      ((pageData.jev?.jobs ?? []).find((group) => group.status === 'failed')
        ?.count ?? 0) + (pageData.jev?.errors?.length ?? 0),
  );

  function formatDiagnosticScalar(value: unknown): string {
    if (value === null || value === undefined) return 'none';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') {
      return String(value);
    }
    if (Array.isArray(value)) {
      return value.map((item) => formatDiagnosticScalar(item)).join(', ');
    }
    if (typeof value === 'object') {
      return Object.entries(value as Record<string, unknown>)
        .map(([k, v]) => `${k}: ${formatDiagnosticScalar(v)}`)
        .join(', ');
    }
    return String(value);
  }

  function resolveErrorDiagnostics(
    errorRow: RecentError,
  ): Array<{ key: string; value: string }> {
    if (errorRow.context?.diagnostics) {
      return errorRow.context.diagnostics;
    }
    const details = errorRow.details ?? {};
    return Object.entries(details).map(([key, value]) => ({
      key,
      value: formatDiagnosticScalar(value),
    }));
  }

  function resolveErrorBadges(errorRow: RecentError): string[] {
    if (errorRow.context?.badges) {
      return errorRow.context.badges;
    }
    const d = errorRow.details ?? {};
    const badges: string[] = [];
    const status =
      typeof d.httpStatus === 'number'
        ? d.httpStatus
        : typeof d.status === 'number'
          ? d.status
          : null;
    if (status !== null) badges.push(`HTTP ${status}`);
    if (typeof d.jobType === 'string' && d.jobType) badges.push(d.jobType);
    const attempts =
      typeof d.attempts === 'number'
        ? d.attempts
        : typeof d.attempt === 'number'
          ? d.attempt
          : null;
    if (attempts !== null) {
      badges.push(`${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}`);
    }
    if (
      typeof d.errorName === 'string' &&
      d.errorName &&
      d.errorName !== 'Error'
    ) {
      badges.push(d.errorName);
    }
    return badges;
  }

  async function retryFeed(id: string, trigger?: HTMLElement | null) {
    if (refreshingFeedIds.has(id)) return;
    const focusGuard = createFocusGuard(trigger);
    refreshingFeedIds.add(id);
    try {
      const result = await syncFeed(id);
      if (result) {
        try {
          await refreshAll();
        } catch {
          // Preserve feed sync toast even if background reload fails.
        }
      }
    } catch {
      // Ensure unexpected sync rejections do not prevent focus restoration.
    } finally {
      refreshingFeedIds.delete(id);
      await tick();
      focusGuard.retain([
        () => findElementById(`status-feed-link-${id}`),
        () => findElementById('main-content'),
      ]);
    }
  }

  async function handleBulkRetryFeeds(
    statusFilter: 'errored' | 'suspended',
    trigger?: HTMLElement | null,
  ) {
    if (statusFilter === 'errored') {
      if (retryingFailing || !(pageData.failingFeeds?.length ?? 0)) return;
    } else if (retryingSuspended || retryableSuspendedCount === 0) {
      return;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      addToast('You are offline. Reconnect to retry feeds.', 'warning');
      return;
    }

    const focusGuard = createFocusGuard(trigger);
    if (statusFilter === 'errored') {
      retryingFailing = true;
    } else {
      retryingSuspended = true;
    }

    try {
      const response = await fetchWithCsrf('/api/feeds/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'retry', statusFilter }),
        timeoutMs: null,
      });
      if (response.status === 401) {
        await redirectToLoginOnUnauthorized();
        return;
      }
      const payload = (await response.json().catch(() => null)) as {
        queued?: unknown;
        updated?: unknown;
        error?: unknown;
      } | null;
      if (!response.ok) {
        throw new Error(
          typeof payload?.error === 'string' && payload.error
            ? payload.error
            : `Failed to retry ${statusFilter === 'errored' ? 'failing' : 'suspended'} feeds.`,
        );
      }

      const queued =
        typeof payload?.queued === 'number' &&
        Number.isFinite(payload.queued) &&
        payload.queued > 0
          ? Math.floor(payload.queued)
          : 0;
      const updated =
        typeof payload?.updated === 'number' &&
        Number.isFinite(payload.updated) &&
        payload.updated > 0
          ? Math.floor(payload.updated)
          : 0;
      const groupLabel = statusFilter === 'errored' ? 'failing' : 'suspended';

      if (queued > 0) {
        addToast(
          `Queued ${queued} ${groupLabel} ${queued === 1 ? 'feed' : 'feeds'} for retry`,
          'success',
        );
      } else if (updated > 0) {
        addToast(
          `Retried ${updated} ${groupLabel} ${updated === 1 ? 'feed' : 'feeds'}`,
          'info',
        );
      } else {
        addToast(
          `No ${statusFilter === 'errored' ? 'failing' : 'retryable suspended'} feeds to retry`,
          'info',
        );
      }

      try {
        await refreshAll();
      } catch {
        // Preserve retry toast even if background reload fails.
      }
    } catch (error) {
      addToast(
        error instanceof Error && error.message
          ? error.message
          : `Failed to retry ${statusFilter === 'errored' ? 'failing' : 'suspended'} feeds.`,
        'error',
      );
    } finally {
      if (statusFilter === 'errored') {
        retryingFailing = false;
      } else {
        retryingSuspended = false;
      }
      await tick();
      focusGuard.retain(() => findElementById('main-content'));
    }
  }

  async function handleRetryFailedCrawls(trigger?: HTMLElement | null) {
    if (retryingCrawls || !pageData.crawl?.retryableFailedCount) return;
    const focusGuard = createFocusGuard(trigger);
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
    } catch {
      // Ensure unexpected crawl retry rejections do not prevent focus restoration.
    } finally {
      retryingCrawls = false;
      await tick();
      focusGuard.retain(() => findElementById('main-content'));
    }
  }

  async function handleRetryFailedJevJobs(trigger?: HTMLElement | null) {
    if (retryingJev || !activeRankingProviderConfigured) return;
    const focusGuard = createFocusGuard(trigger);
    retryingJev = true;
    jevRetryMessage = '';
    jevRetryFailed = false;
    try {
      const response = await fetchWithCsrf('/api/feeds/jev-retry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const payload = (await response.json().catch(() => null)) as {
        queuedCount?: number;
        retried?: number;
        error?: string;
      } | null;
      if (!response.ok) {
        throw new Error(
          typeof payload?.error === 'string' && payload.error
            ? payload.error
            : 'Could not retry failed ranking jobs.',
        );
      }
      const queuedCount = Number(payload?.queuedCount ?? payload?.retried ?? 0);
      jevRetryMessage =
        queuedCount > 0
          ? `Queued ${queuedCount} ranking ${queuedCount === 1 ? 'job' : 'jobs'} for retry.`
          : 'No eligible failed ranking jobs to retry.';
      try {
        await refreshAll();
      } catch {
        // Keep inline retry confirmation if background reload fails.
      }
    } catch (error) {
      jevRetryFailed = true;
      jevRetryMessage =
        error instanceof Error && error.message
          ? error.message
          : 'Could not retry failed ranking jobs.';
    } finally {
      retryingJev = false;
      await tick();
      focusGuard.retain(() => findElementById('main-content'));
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
    <p class="mt-1 text-xs font-medium" style="color: var(--fmm-ink-muted);">
      Feeds
    </p>
  </div>
  <div class="stat-card" in:fly={{ y: 12, duration: 300, delay: 60 }}>
    <p class="stat-value">{pageData.articleCount}</p>
    <p class="mt-1 text-xs font-medium" style="color: var(--fmm-ink-muted);">
      Articles
    </p>
  </div>
  <div class="stat-card" in:fly={{ y: 12, duration: 300, delay: 120 }}>
    <p class="stat-value">{pageData.jobCount}</p>
    <p class="mt-1 text-xs font-medium" style="color: var(--fmm-ink-muted);">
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
  <h3 class="mb-3 mt-8 text-sm font-semibold text-[var(--fmm-warning-fg)]">
    Unreadable feed credentials
  </h3>
  <div
    class="glass-card border p-4 text-xs"
    style="border-color: color-mix(in oklch, var(--color-warning-500) 24%, transparent);"
  >
    <p class="text-[var(--fmm-ink-secondary)]">
      Stored feed credentials cannot be decrypted with the current
      <code>APP_SECRET</code>. Outbound feed polls and publisher extractions are
      blocked for affected feeds until you restore the matching
      <code>APP_SECRET</code> or replace credentials in feed settings.
    </p>
    <ul class="mt-3 divide-y divide-[var(--fmm-rule)]">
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
                  style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
                >
                  Password unreadable
                </span>
              {/if}
              {#if feed.cookie_header_unreadable}
                <span
                  class="inline-flex items-center px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider"
                  style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
                >
                  Cookie unreadable
                </span>
              {/if}
              {#if feed.custom_headers_unreadable}
                <span
                  class="inline-flex items-center px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider"
                  style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
                >
                  Headers unreadable
                </span>
              {/if}
              {#if !feed.enabled}
                <span
                  class="inline-flex items-center px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--fmm-ink-muted)]"
                  style="background: color-mix(in oklch, var(--color-surface-200) 10%, transparent); border-radius: 0;"
                >
                  Paused
                </span>
              {/if}
            </div>
            {#if feed.error}
              <p class="mt-0.5 text-[var(--fmm-warning-fg)]">{feed.error}</p>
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
  <div class="mb-3 mt-8 flex flex-wrap items-center justify-between gap-3">
    <h3 class="text-sm font-semibold">Failing feeds</h3>
    <SpinnerButton
      baseClass="btn preset-filled-surface-200-800 px-3 py-1.5 text-xs"
      busy={retryingFailing}
      label="Retry all failing ({pageData.failingFeeds.length})"
      busyLabel="Retrying…"
      onclick={(event) =>
        void handleBulkRetryFeeds('errored', event.currentTarget)}
    />
  </div>
  <ul class="glass-card divide-y divide-[var(--fmm-rule)] px-3">
    {#each pageData.failingFeeds as feed (feed.id)}
      {@const displayErrorCount = Math.max(1, Number(feed.error_count || 0))}
      <li class="flex items-center justify-between gap-3 py-3 text-sm">
        <div class="min-w-0 break-words">
          <a
            id="status-feed-link-{feed.id}"
            class="underline"
            href="/feeds/{feed.id}"
          >
            {feed.title || 'Untitled feed'}
          </a>
          <p class="text-[var(--fmm-error-fg)]">
            {displayErrorCount} failed {displayErrorCount === 1
              ? 'attempt'
              : 'attempts'}{feed.last_error ? ` · ${feed.last_error}` : ''}
          </p>
        </div>
        <SpinnerButton
          baseClass="btn preset-filled-surface-200-800"
          aria-label="Retry {feed.title || 'Untitled feed'}"
          busy={refreshingFeedIds.has(feed.id)}
          ariaDisabled={retryingFailing}
          label="Retry"
          busyLabel="Queuing…"
          onclick={(event) => void retryFeed(feed.id, event.currentTarget)}
        />
      </li>
    {/each}
  </ul>
{/if}

{#if pageData.suspendedFeeds?.length}
  <div class="mb-3 mt-8 flex flex-wrap items-center justify-between gap-3">
    <h3 class="text-sm font-semibold">Suspended feeds</h3>
    {#if retryableSuspendedCount > 0}
      <SpinnerButton
        baseClass="btn preset-filled-surface-200-800 px-3 py-1.5 text-xs"
        busy={retryingSuspended}
        label="Retry all suspended ({retryableSuspendedCount})"
        busyLabel="Retrying…"
        onclick={(event) =>
          void handleBulkRetryFeeds('suspended', event.currentTarget)}
      />
    {/if}
  </div>
  <ul class="glass-card divide-y divide-[var(--fmm-rule)] px-3">
    {#each pageData.suspendedFeeds as feed (feed.id)}
      <li
        class="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"
      >
        <div class="min-w-0 break-words">
          <div class="flex flex-wrap items-center gap-2">
            <a
              id="status-feed-link-{feed.id}"
              class="underline"
              href="/feeds/{feed.id}"
            >
              {feed.title || 'Untitled feed'}
            </a>
            <span
              class="rounded-none px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider {feed.poll_suspended_reason ===
              'gone_410'
                ? 'bg-[var(--fmm-error-bg)] text-[var(--fmm-error-fg)]'
                : 'bg-[var(--fmm-warning-bg)] text-[var(--fmm-warning-fg)]'}"
            >
              {suspensionBadgeLabel(feed.poll_suspended_reason)}
            </span>
          </div>
          <p class="mt-0.5 text-xs text-[var(--fmm-ink-muted)]">
            {suspensionSummary(feed)}
          </p>
          {#if feed.colliding_feed}
            <p class="mt-1 text-xs text-[var(--fmm-warning-fg)]">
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
            <SpinnerButton
              baseClass="btn preset-filled-surface-200-800"
              aria-label="Retry {feed.title || 'Untitled feed'}"
              busy={refreshingFeedIds.has(feed.id)}
              ariaDisabled={retryingSuspended}
              label="Retry"
              busyLabel="Queuing…"
              onclick={(event) => void retryFeed(feed.id, event.currentTarget)}
            />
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
      <SpinnerButton
        baseClass="btn preset-filled-surface-200-800 px-3 py-1.5 text-xs"
        busy={retryingCrawls}
        ariaDisabled={pageData.crawl.retryableFailedCount === 0}
        label={pageData.crawl.retryableFailedCount > 0
          ? `Retry failed crawls (${pageData.crawl.retryableFailedCount})`
          : 'Retry failed crawls'}
        busyLabel="Queuing crawl retries…"
        onclick={(event) => void handleRetryFailedCrawls(event.currentTarget)}
      />
    </div>
    <p style="color: var(--fmm-ink-muted);">
      Publisher full-text crawls run separately from feed polling so extraction
      errors never increment feed error backoff.
    </p>
    {#if pageData.crawl.recentFailures.length > 0}
      <div class="space-y-2 border-t border-[var(--fmm-rule)] pt-2">
        <p class="font-medium">Recent crawl issues</p>
        {#each pageData.crawl.recentFailures as failure (failure.id)}
          <div
            class="border-t border-[var(--fmm-rule)] pt-2 first:border-t-0 first:pt-0"
          >
            <div class="flex flex-wrap items-center gap-2">
              <span
                class="inline-flex items-center px-1.5 py-0.5 font-medium"
                style={failure.retryable === false
                  ? 'background: color-mix(in oklch, var(--color-error-500) 14%, transparent); color: var(--fmm-error-fg); border-radius: 0;'
                  : 'background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;'}
              >
                {failure.status === 'queued'
                  ? 'retrying'
                  : failure.retryable === false
                    ? 'permanent'
                    : 'failed'}
              </span>
              {#if failure.httpStatus}
                <span style="color: var(--fmm-ink-muted);">
                  HTTP {failure.httpStatus}
                </span>
              {/if}
              <span style="color: var(--fmm-ink-muted);">
                attempt {failure.attempts}/{failure.maxAttempts}
              </span>
              {#if failure.status === 'queued' && failure.scheduledAt}
                <span style="color: var(--fmm-ink-muted);">
                  next retry {new Date(failure.scheduledAt).toLocaleString()}
                </span>
              {:else if failure.cooldownUntil}
                <span style="color: var(--fmm-ink-muted);">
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
                  class="underline text-[var(--fmm-ink-muted)]"
                  href="/feeds/{failure.feedId}"
                >
                  {failure.feedTitle || 'Feed'}
                </a>
              {/if}
            </p>
            {#if failure.errorMessage}
              <p class="mt-0.5 text-[var(--fmm-error-fg)]">
                {failure.errorMessage}
              </p>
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
    <p style="color: var(--fmm-ink-muted);">
      Outbound webhook deliveries retry up to 4 attempts and retain each
      webhook's latest delivery across 30-day cleanup.
    </p>
    {#if pageData.webhooks.activeFailures.length > 0}
      <div class="space-y-2 border-t border-[var(--fmm-rule)] pt-2">
        <p class="font-medium">Active webhook issues</p>
        {#each pageData.webhooks.activeFailures as failure (failure.id)}
          <div
            class="border-t border-[var(--fmm-rule)] pt-2 first:border-t-0 first:pt-0"
          >
            <div class="flex flex-wrap items-center gap-2">
              <span
                class="inline-flex items-center px-1.5 py-0.5 font-medium"
                style={failure.status === 'failed'
                  ? 'background: color-mix(in oklch, var(--color-error-500) 14%, transparent); color: var(--fmm-error-fg); border-radius: 0;'
                  : 'background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;'}
              >
                {failure.status}
              </span>
              {#if failure.responseStatus != null}
                <span style="color: var(--fmm-ink-muted);">
                  HTTP {failure.responseStatus}
                </span>
              {/if}
              {#if failure.attempts != null && failure.maxAttempts != null}
                <span style="color: var(--fmm-ink-muted);">
                  attempt {failure.attempts}/{failure.maxAttempts}
                  {#if failure.event}
                    · {formatWebhookEvent(failure.event)}
                  {/if}
                </span>
              {:else if failure.event}
                <span style="color: var(--fmm-ink-muted);">
                  {formatWebhookEvent(failure.event)}
                </span>
              {/if}
              {#if failure.status === 'retrying' && failure.nextRetryAt}
                <span style="color: var(--fmm-ink-muted);">
                  next retry {new Date(failure.nextRetryAt).toLocaleString()}
                </span>
              {/if}
            </div>
            <p class="mt-1">
              <a class="underline" href="/settings/webhooks">
                {failure.name || 'Untitled webhook'}
              </a>
              {#if failure.errorMessage}
                <span class="ml-2 text-[var(--fmm-error-fg)]">
                  {failure.errorMessage}
                </span>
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
{/if}
{#if pageData.jev?.activeProvider === 'local'}
  <p class="glass-card p-3 text-xs">
    Local ranking is active. No ranking requests go to Jev or SubQ.
    <a class="underline" href="/settings#ranking-provider-heading">
      Change ranking provider
    </a>
  </p>
{:else if pageData.jev}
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
    {#if pageData.jev.oldestQueuedJobAt}
      <p>
        Oldest queued job {new Date(
          pageData.jev.oldestQueuedJobAt,
        ).toLocaleString()}
      </p>
    {/if}
    <div class="flex flex-wrap items-center justify-between gap-3">
      <p>
        {#if pageData.jev.jobs.length > 0}
          {#each pageData.jev.jobs as group (group.status)}
            <span class="mr-3">{group.count} {group.status}</span>
          {/each}
        {:else}
          <span class="text-[var(--fmm-ink-muted)]">
            No queued ranking jobs
          </span>
        {/if}
      </p>
      <SpinnerButton
        id="retry-failed-jev-jobs"
        baseClass="btn preset-filled-surface-200-800 px-3 py-1.5 text-xs"
        busy={retryingJev}
        ariaDisabled={retryableJevCount === 0 ||
          !activeRankingProviderConfigured}
        label={retryableJevCount > 0
          ? `Retry failed ranking jobs (${retryableJevCount})`
          : 'Retry failed ranking jobs'}
        busyLabel="Queuing ranking retries…"
        onclick={(event) => void handleRetryFailedJevJobs(event.currentTarget)}
      />
    </div>
    {#if jevRetryMessage}
      <p
        class={jevRetryFailed
          ? 'text-[var(--fmm-error-fg)]'
          : 'text-[var(--fmm-success-fg)]'}
        role={jevRetryFailed ? 'alert' : 'status'}
        aria-live="polite"
      >
        {jevRetryMessage}
      </p>
    {/if}
    <p>
      Missing scores are backfilled gradually. Failed jobs stop after their
      retry budget is exhausted.
    </p>
    {#each pageData.jev.recentJobs as job (job.id)}
      <div class="border-t border-[var(--fmm-rule)] pt-2">
        <p>
          {#if job.article_id}
            <a class="underline" href="/articles/{job.article_id}">
              {job.article_title || 'Untitled article'}
            </a>
            ·
          {/if}
          {job.status} · attempt {job.attempts}/{job.max_attempts}{#if job.status === 'queued' && job.scheduled_at}
            · scheduled {new Date(job.scheduled_at).toLocaleString()}{/if}
        </p>
        {#if job.error_message}<p class="text-[var(--fmm-error-fg)]">
            {job.error_message}
          </p>{/if}
      </div>
    {/each}
    {#if pageData.jev.errors?.length}
      <div class="space-y-1 border-t border-[var(--fmm-rule)] pt-2">
        <p class="font-medium">Recent ranking errors</p>
        {#each pageData.jev.errors as item (item.id)}
          <p class="text-[var(--fmm-error-fg)]">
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

{#if pageData.aiCooldownUntil}
  <p class="mt-2 text-xs">
    AI enrichment cooldown until {new Date(
      pageData.aiCooldownUntil,
    ).toLocaleString()}
  </p>
{/if}

{#if (pageData.recentJobs ?? []).length > 0}
  <h3
    class="mb-3 mt-8 flex items-center gap-2 text-sm font-semibold"
    style="color: var(--fmm-ink);"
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
        class="glass-card flex flex-col gap-1.5 p-3 text-xs"
        in:fly={{ y: 8, duration: 250, delay: Math.min(i * 40, 300) }}
      >
        <div class="flex flex-wrap items-center gap-3">
          <span
            class="inline-flex items-center gap-1 px-2 py-0.5 font-medium"
            style={job.status === 'success'
              ? 'background: color-mix(in oklch, var(--color-success-500) 12%, transparent); color: var(--fmm-success-fg); border-radius: 0;'
              : job.status === 'canceled'
                ? 'background: color-mix(in oklch, var(--color-surface-200) 12%, transparent); color: var(--fmm-ink-muted); border-radius: 0;'
                : 'background: color-mix(in oklch, var(--color-warning-500) 12%, transparent); color: var(--fmm-warning-fg); border-radius: 0;'}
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
          {#if job.feed_id}
            <a
              class="font-medium underline text-[var(--fmm-ink)]"
              href="/feeds/{job.feed_id}"
            >
              {job.feed_title || 'Untitled feed'}
            </a>
          {:else if job.feed_title}
            <span class="font-medium text-[var(--fmm-ink)]">
              {job.feed_title}
            </span>
          {/if}
          <span style="color: var(--fmm-ink);">
            {new Date(job.created_at).toLocaleString()}
          </span>
          <span style="color: var(--fmm-ink-muted);">
            {job.articles_found || 0} found, {job.articles_new || 0} new
          </span>
        </div>
        {#if job.error_message}
          <p class="text-[var(--fmm-error-fg)]">{job.error_message}</p>
        {/if}
      </div>
    {/each}
  </div>
{/if}

{#if (pageData.recentErrors ?? []).length > 0}
  <h3
    class="mb-3 mt-8 flex items-center gap-2 text-sm font-semibold"
    style="color: var(--fmm-ink);"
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
    {#each pageData.recentErrors ?? [] as errorRow, i (errorRow.id ?? `${errorRow.created_at}-${errorRow.source}-${i}`)}
      {@const badges = resolveErrorBadges(errorRow)}
      {@const diagnostics = resolveErrorDiagnostics(errorRow)}
      {@const feedRef =
        errorRow.context?.feed ??
        (typeof errorRow.details?.feedId === 'string' && errorRow.details.feedId
          ? {
              id: errorRow.details.feedId,
              title: errorRow.details.feedId,
              linked: true,
            }
          : null)}
      {@const articleRef =
        errorRow.context?.article ??
        (typeof errorRow.details?.articleId === 'string' &&
        errorRow.details.articleId
          ? {
              id: errorRow.details.articleId,
              title: errorRow.details.articleId,
              linked: true,
            }
          : null)}
      {@const webhookRef =
        errorRow.context?.webhook ??
        (typeof errorRow.details?.webhookId === 'string' &&
        errorRow.details.webhookId
          ? {
              id: errorRow.details.webhookId,
              name: errorRow.details.webhookId,
              linked: true,
            }
          : null)}
      <div
        class="glass-card flex flex-col gap-2 p-3 text-xs"
        in:fly={{ y: 8, duration: 250, delay: Math.min(i * 40, 300) }}
      >
        <div class="flex flex-wrap items-center gap-2">
          <span
            class="inline-flex items-center gap-1 px-2 py-0.5 font-medium"
            style="background: color-mix(in oklch, var(--color-error-500) 12%, transparent); color: var(--fmm-error-fg); border-radius: 0;"
          >
            {errorRow.source}
          </span>
          {#each badges as badge, badgeIndex (`${badge}-${badgeIndex}`)}
            <span
              class="inline-flex items-center rounded-none bg-surface-200/10 px-2 py-0.5 text-[11px] font-medium text-[var(--fmm-ink-secondary)]"
            >
              {badge}
            </span>
          {/each}
          <span style="color: var(--fmm-ink);">
            {new Date(errorRow.created_at).toLocaleString()}
          </span>
          {#if errorRow.method}
            <span style="color: var(--fmm-ink-muted);">
              {errorRow.method}
            </span>
          {/if}
          {#if errorRow.path}
            <span style="color: var(--fmm-ink-muted);">
              {errorRow.path}
            </span>
          {/if}
        </div>
        <div style="color: var(--fmm-ink-secondary);">
          {errorRow.message}
        </div>
        {#if feedRef || articleRef || webhookRef}
          <div
            class="flex flex-wrap items-center gap-3 text-[11px] text-[var(--fmm-ink-muted)]"
          >
            {#if feedRef}
              <span>
                Feed:
                {#if feedRef.linked !== false}
                  <a
                    class="underline text-[var(--fmm-ink)]"
                    href="/feeds/{feedRef.id}"
                  >
                    {feedRef.title}
                  </a>
                {:else}
                  <span class="text-[var(--fmm-ink-secondary)]">
                    {feedRef.title}
                  </span>
                {/if}
              </span>
            {/if}
            {#if articleRef}
              <span>
                Article:
                {#if articleRef.linked !== false}
                  <a
                    class="underline text-[var(--fmm-ink)]"
                    href="/articles/{articleRef.id}"
                  >
                    {articleRef.title}
                  </a>
                {:else}
                  <span class="text-[var(--fmm-ink-secondary)]">
                    {articleRef.title}
                  </span>
                {/if}
              </span>
            {/if}
            {#if webhookRef}
              <span>
                Webhook:
                <a
                  class="underline text-[var(--fmm-ink)]"
                  href="/settings/webhooks"
                >
                  {webhookRef.name}
                </a>
              </span>
            {/if}
          </div>
        {/if}
        {#if diagnostics.length > 0}
          <details class="group mt-0.5">
            <summary
              class="inline-flex cursor-pointer list-none items-center gap-1 text-[11px] text-[var(--fmm-ink-muted)] hover:text-[var(--fmm-ink)]"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                class="shrink-0 transition-transform duration-200 group-open:rotate-90"
                aria-hidden="true"
              >
                <path d="m9 18 6-6-6-6" />
              </svg>
              Diagnostic details
            </summary>
            <dl
              class="mt-1.5 grid grid-cols-1 gap-1 rounded-none p-2 text-[11px] sm:grid-cols-[auto_1fr] sm:gap-x-3"
              style="background: color-mix(in oklch, var(--color-surface-800) 30%, transparent);"
            >
              {#each diagnostics as entry (entry.key)}
                <dt class="font-medium text-[var(--fmm-ink-muted)]">
                  {entry.key}
                </dt>
                <dd class="break-all text-[var(--fmm-ink-secondary)]">
                  {entry.value}
                </dd>
              {/each}
            </dl>
          </details>
        {/if}
      </div>
    {/each}
  </div>
{/if}
