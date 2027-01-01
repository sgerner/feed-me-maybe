import { getDb } from '#lib/server/db/index.ts';
import { refreshLocalRankingBatch } from '#lib/server/local-ranking-refresh.ts';
import { building } from '$app/env';
import {
  drainActiveWorker,
  enqueueFeedFetch,
  getNextQueuedJobAt,
  reclaimInterruptedProcessingJobs,
  recoverAbandonedJobs,
  runDueJobs,
  setFeedFetchSettledHandler,
  wakeActiveWorker,
  type JobRecord,
  type RunJobsResult,
} from '#lib/server/feed/job-queue.ts';
import {
  getEffectivePollIntervalMins,
  getGlobalPollIntervalMins,
  recoverFeedsWithRestoredCredentials,
} from '#lib/server/feed-management.ts';
import {
  enforceAllFeedUnreadCaps,
  expireAgingUnreadArticles,
} from '#lib/server/article-state.ts';
import {
  pruneOperationalHistory,
  recordAppError,
} from '#lib/server/logging.ts';
import { excludeSavedPagesFeedSql } from '#lib/server/saved-pages.ts';
import { excludeWebhookFeedSql } from '#lib/server/webhook-ingest.ts';
import {
  OPML_SUBSCRIPTION_SYNC_INTERVAL_MS as OPML_SYNC_INTERVAL_MS,
  syncDueOpmlSubscriptions,
} from '#lib/server/opml-subscriptions.ts';
import * as webhooksModule from '#lib/server/webhooks.ts';

const INITIAL_POLL_DELAY_MS = 1_000;
const DEFAULT_JOB_BATCH_SIZE = 24;
const HISTORY_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const LAST_HISTORY_PRUNE_SETTING_KEY = 'last_history_prune_at';

let pollTimer: ReturnType<typeof setTimeout> | null = null;
let rankingTimer: ReturnType<typeof setTimeout> | null = null;
let waitingForReadingDepth = false;
let pollTimerDueAt: number | null = null;
let pollStarted = false;
let wakeRequested = false;
let startupReclaimed = false;
let nextHistoryPruneAt: number | null = null;
let opmlSyncGeneration = 0;
let activeOpmlSync: Promise<void> | null = null;
let activeOpmlSyncController: AbortController | null = null;
let activePollCycles = 0;

export type PollCycleResult = {
  checked: number;
  due: number;
  enqueued: JobRecord[];
  worker: RunJobsResult;
};

export function startPolling(): void {
  if (building || pollStarted) return;
  pollStarted = true;
  setFeedFetchSettledHandler(() => {
    if (pollStarted && activePollCycles === 0) {
      scheduleNextPoll();
    }
  });
  console.log('[poller] Starting background feed polling loop');
  if (!startupReclaimed) {
    startupReclaimed = true;
    try {
      reclaimInterruptedProcessingJobs();
      const maybeReconcile = (
        webhooksModule as { reconcileWebhookDeliveries?: () => unknown }
      ).reconcileWebhookDeliveries;
      if (typeof maybeReconcile === 'function') {
        maybeReconcile();
      }
    } catch (error) {
      recordAppError({ source: 'poller.startup-reclaim', error });
    }
  }
  scheduleNextPoll(INITIAL_POLL_DELAY_MS);
}

function scheduleRankingBatch(progress = false): void {
  if (!pollStarted) return;
  // Let scroll oscillations settle. Never postpone work already in flight.
  if (rankingTimer) {
    if (!waitingForReadingDepth) return;
    clearTimeout(rankingTimer);
  }
  waitingForReadingDepth = progress;
  rankingTimer = setTimeout(
    () => {
      rankingTimer = null;
      if (pollStarted) runLocalRanking(Date.now());
    },
    progress ? 5000 : 500,
  );
  rankingTimer.unref?.();
}

export function scheduleReadingDepthRefresh(): void {
  scheduleRankingBatch(true);
}

function runLocalRanking(now: number) {
  try {
    if (refreshLocalRankingBatch(now).pending) scheduleRankingBatch();
  } catch (error) {
    recordAppError({ source: 'poller.local-ranking', error });
  }
}

export function stopPolling(): void {
  if (rankingTimer) clearTimeout(rankingTimer);
  rankingTimer = null;
  waitingForReadingDepth = false;
  pollStarted = false;
  wakeRequested = false;
  startupReclaimed = false;
  nextHistoryPruneAt = null;
  opmlSyncGeneration += 1;
  if (activeOpmlSyncController) {
    const controller = activeOpmlSyncController;
    activeOpmlSyncController = null;
    controller.abort();
  }
  setFeedFetchSettledHandler(null);
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  pollTimerDueAt = null;
  drainActiveWorker();
}

export function wakePoller(): void {
  if (!pollStarted) {
    if (activePollCycles > 0) return;
    wakeActiveWorker({});
    return;
  }
  wakeActiveWorker({ maxJobs: DEFAULT_JOB_BATCH_SIZE });
  if (activePollCycles > 0) {
    wakeRequested = true;
  }
  scheduleNextPoll(INITIAL_POLL_DELAY_MS);
}

export function scheduleNextPoll(delayMs?: number): void {
  if (!pollStarted) return;

  const now = Date.now();
  const effectiveDelay =
    delayMs ?? (wakeRequested ? INITIAL_POLL_DELAY_MS : undefined);
  // An explicit delay (wake-ups from mutations) must not pay for the next-job query it would ignore.
  let nextDelay = effectiveDelay;
  if (nextDelay === undefined) {
    const intervalMins = getGlobalPollIntervalMins();
    const queuedJobAt = getNextQueuedJobAt(now);
    nextDelay = Math.min(
      intervalMins * 60 * 1000,
      queuedJobAt == null
        ? Number.POSITIVE_INFINITY
        : Math.max(INITIAL_POLL_DELAY_MS, queuedJobAt - now),
    );
  }
  const desiredDueAt = now + nextDelay;

  if (pollTimer && pollTimerDueAt !== null && pollTimerDueAt <= desiredDueAt) {
    return;
  }

  if (pollTimer) clearTimeout(pollTimer);
  pollTimerDueAt = desiredDueAt;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    pollTimerDueAt = null;
    void (async () => {
      try {
        await pollFeeds();
      } catch (error) {
        recordAppError({ source: 'poller.cycle', error });
      } finally {
        if (pollStarted) scheduleNextPoll();
      }
    })();
  }, nextDelay);
}

export function getPollableFeeds() {
  const db = getDb();
  return db
    .prepare(
      `
        SELECT id, last_fetch_at, poll_interval_mins, fetch_count_since_change, error_count, last_fetch_status
        FROM feeds
        WHERE enabled = 1
          AND COALESCE(poll_suspended_reason, '') = ''
          AND ${excludeSavedPagesFeedSql(undefined, db)}
          AND ${excludeWebhookFeedSql(undefined, db)}
      `,
    )
    .all() as Array<{
    id: string;
    last_fetch_at: number | null;
    poll_interval_mins: number | null;
    fetch_count_since_change: number | null;
    error_count: number | null;
    last_fetch_status: string | null;
  }>;
}

function readLastHistoryPruneAt(): number | null {
  try {
    const row = getDb()
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(LAST_HISTORY_PRUNE_SETTING_KEY) as { value: string } | undefined;
    if (!row) return null;
    const trimmed = row.value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function writeLastHistoryPruneAt(now: number): void {
  getDb()
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(LAST_HISTORY_PRUNE_SETTING_KEY, String(now), now);
}

function triggerBackgroundOpmlSync(now: number): void {
  if (activeOpmlSync) return;
  const generation = opmlSyncGeneration;
  const isCurrent = () => generation === opmlSyncGeneration;
  const controller = new AbortController();
  activeOpmlSyncController = controller;
  const run: Promise<void> = syncDueOpmlSubscriptions(now, {
    intervalMs: OPML_SYNC_INTERVAL_MS,
    signal: controller.signal,
    shouldContinue: isCurrent,
  })
    .then((result) => {
      if (isCurrent() && result.added > 0) wakePoller();
    })
    .catch((error: unknown) => {
      if (isCurrent()) recordAppError({ source: 'poller.opml-sync', error });
    })
    .finally(() => {
      if (activeOpmlSyncController === controller) {
        activeOpmlSyncController = null;
      }
      if (activeOpmlSync === run) activeOpmlSync = null;
    });
  activeOpmlSync = run;
}

async function runPollCycle(
  now: number,
  explicitNow: number | undefined,
): Promise<PollCycleResult> {
  wakeRequested = false;
  if (
    nextHistoryPruneAt === null ||
    nextHistoryPruneAt - now > HISTORY_PRUNE_INTERVAL_MS
  ) {
    const lastPruneAt = readLastHistoryPruneAt();
    if (
      lastPruneAt !== null &&
      lastPruneAt <= now &&
      now - lastPruneAt < HISTORY_PRUNE_INTERVAL_MS
    ) {
      nextHistoryPruneAt = lastPruneAt + HISTORY_PRUNE_INTERVAL_MS;
    } else {
      nextHistoryPruneAt = 0;
    }
  }
  if (now >= nextHistoryPruneAt) {
    nextHistoryPruneAt = now + HISTORY_PRUNE_INTERVAL_MS;
    try {
      pruneOperationalHistory(now);
      writeLastHistoryPruneAt(now);
    } catch (error) {
      recordAppError({ source: 'poller.history-retention', error });
    }
    try {
      expireAgingUnreadArticles(now);
    } catch (error) {
      recordAppError({ source: 'poller.unread-retention', error });
    }
    try {
      enforceAllFeedUnreadCaps(now);
    } catch (error) {
      recordAppError({ source: 'poller.unread-cap', error });
    }
  }
  const globalIntervalMins = getGlobalPollIntervalMins();
  const feeds = getPollableFeeds();
  const dueJobs: JobRecord[] = [];

  for (const feed of feeds) {
    const intervalMins = getEffectivePollIntervalMins(
      feed.poll_interval_mins,
      feed.fetch_count_since_change,
      globalIntervalMins,
      feed.error_count ?? 0,
      feed.last_fetch_status,
    );
    const lastFetch = feed.last_fetch_at || 0;
    if (now - lastFetch < intervalMins * 60 * 1000) continue;

    try {
      dueJobs.push(enqueueFeedFetch(feed.id, { now }));
    } catch (error) {
      recordAppError({
        source: 'poller.enqueue',
        error,
        details: { feedId: feed.id },
      });
    }
  }

  if (!rankingTimer) runLocalRanking(now);

  triggerBackgroundOpmlSync(now);

  const dueWebhookCount = Number(
    (getDb()
      .prepare(
        `SELECT COUNT(*) FROM jobs
           WHERE type = 'webhook_deliver'
             AND status = 'queued'
             AND COALESCE(scheduled_at, 0) <= ?`,
      )
      .pluck()
      .get(now) as number | undefined) ?? 0,
  );
  const worker = await runDueJobs({
    ...(explicitNow !== undefined ? { now: explicitNow } : {}),
    maxJobs: Math.max(DEFAULT_JOB_BATCH_SIZE, dueJobs.length + dueWebhookCount),
    onPark: () => {
      if (pollStarted) scheduleNextPoll();
    },
  });

  return {
    checked: feeds.length,
    due: dueJobs.length,
    enqueued: dueJobs,
    worker,
  };
}

/**
 * Runs one poll cycle. Due feeds enqueue synchronously and wake any active
 * worker immediately so idle fetch slots are claimed without waiting on crawls.
 */
export function pollFeeds(now?: number): Promise<PollCycleResult> {
  const effectiveNow = now ?? Date.now();
  // Recovery is intentionally performed before selecting due feeds. This
  // makes a newly restarted process safe even if the first poll interval has
  // not elapsed yet.
  recoverAbandonedJobs(effectiveNow);
  recoverFeedsWithRestoredCredentials({ now: effectiveNow });
  activePollCycles += 1;
  return runPollCycle(effectiveNow, now).finally(() => {
    activePollCycles = Math.max(0, activePollCycles - 1);
    if (pollStarted && activePollCycles === 0) {
      scheduleNextPoll();
    }
  });
}
