import type { RequestHandler } from './$types';
import { normalizeCategory } from '#lib/category.ts';
import { getDb } from '#lib/server/db/index.ts';
import { isArticleOpenMode } from '#lib/constants/article-open-modes.ts';
import {
  cancelActiveFetchLogsForFeeds,
  discoverAndValidateFeedSource,
  getFeedHealth,
  isGenericFeedFormatLabel,
  normalizeFeedInputUrl,
  normalizeFeedUrl,
} from '#lib/server/feed-management.ts';
import {
  cacheDiscoveredFeedPreview,
  deleteCachedFeedPreview,
  getCachedFeedPreview,
} from '#lib/server/feed-preview.ts';
import type { FetchResult } from '#lib/server/feed/fetcher.ts';
import { commitFetchedFeedResult } from '#lib/server/feed/ingester.ts';
import { coerceText } from '#lib/server/normalization.ts';
import { validateCssSelector } from '#lib/server/archive.ts';
import { validatePublicUrl } from '#lib/server/network.ts';
import { isRedditUrl } from '#lib/server/sources/reddit.ts';
import {
  cancelQueuedArticleWorkForFeeds,
  cancelQueuedCrawlWorkForFeeds,
  deleteJobsForFeeds,
  enqueueFeedCrawlBackfill,
  enqueueFeedFetch,
  enqueueUnreadStubCrawlsForFeed,
  FEED_FETCH_JOB_TYPE,
  stampLegacyCrawlJobSettingsForFeed,
} from '#lib/server/feed/job-queue.ts';
import { reconcileResumedFeeds } from '#lib/server/feed/resume.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { scheduleNextPoll, wakePoller } from '#lib/server/poller.ts';
import { readJsonObject } from '#lib/server/request-body.ts';

function readFeedWithCounts(feedId: string) {
  const db = getDb();
  return db
    .prepare(
      `SELECT f.*,
              (SELECT COUNT(*) FROM articles a WHERE a.feed_id = f.id AND COALESCE(a.saved, 0) = 1) AS saved_count
       FROM feeds f WHERE f.id = ?`,
    )
    .get(feedId);
}

export const GET: RequestHandler = async ({ params, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const feed = readFeedWithCounts(params.id);

  if (!feed) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  return Response.json({ feed, health: getFeedHealth(params.id) });
};

export const PATCH: RequestHandler = async ({ params, request, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = getDb();
  const feedCols = new Set(
    (
      db.prepare('PRAGMA table_info(feeds)').all() as Array<{ name?: string }>
    ).map((col) => col.name || ''),
  );
  const existing = db
    .prepare(
      'SELECT url, title, custom_title, source_type, enabled, use_proxy, fetch_full_text, css_selector, remove_selector, poll_interval_mins, poll_suspended_reason, redirected_from_url, error_count FROM feeds WHERE id = ?',
    )
    .get(params.id) as
    | {
        url: string;
        title: string | null;
        custom_title: number;
        source_type: string | null;
        enabled: number;
        use_proxy: number;
        fetch_full_text: number;
        css_selector: string | null;
        remove_selector: string | null;
        poll_interval_mins: number | null;
        poll_suspended_reason: string | null;
        redirected_from_url: string | null;
        error_count: number | null;
      }
    | undefined;
  if (!existing) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const updates: string[] = [];
  const values: (string | number | boolean | null)[] = [];
  let nextCustomTitle = Boolean(existing.custom_title);
  let customTitleUpdateIndex = -1;
  let explicitTitleCleared = false;
  let nextEnabled = Boolean(existing.enabled);
  let nextFetchFullText = Boolean(existing.fetch_full_text);
  const existingCssSelector = (existing.css_selector ?? '').trim();
  const existingRemoveSelector = (existing.remove_selector ?? '').trim();
  let nextCssSelector = existingCssSelector;
  let nextRemoveSelector = existingRemoveSelector;
  let useProxyChanged = false;
  let fullTextEnabledNow = false;
  let fullTextDisabledNow = false;
  let cssSelectorChanged = false;
  let removeSelectorChanged = false;
  let reloadArticles = false;
  let reEnabled = false;
  let resumedSuspended = false;
  let pollIntervalChanged = false;
  const discover = body.discover !== false;
  const candidateTitle =
    typeof body.candidateTitle === 'string' ? body.candidateTitle.trim() : '';

  if (body.title !== undefined) {
    if (typeof body.title !== 'string') {
      return Response.json({ error: 'title must be text' }, { status: 400 });
    }
    const trimmedTitle = body.title.trim();
    const existingTitle = (existing.title ?? '').trim();
    if (!trimmedTitle) {
      // Clearing the title releases custom_title without blanking feeds.title
      // or wiping article_search.feed_title.
      nextCustomTitle = false;
      explicitTitleCleared = true;
      customTitleUpdateIndex = updates.length;
      updates.push('custom_title = 0');
    } else if (trimmedTitle !== existingTitle) {
      nextCustomTitle = true;
      updates.push('title = ?');
      customTitleUpdateIndex = updates.length;
      updates.push('custom_title = 1');
      values.push(trimmedTitle);
    } else {
      customTitleUpdateIndex = updates.length;
      updates.push(
        existing.custom_title ? 'custom_title = 1' : 'custom_title = 0',
      );
    }
  }

  if (body.category !== undefined) {
    if (typeof body.category !== 'string') {
      return Response.json({ error: 'category must be text' }, { status: 400 });
    }
    updates.push('category = ?');
    values.push(normalizeCategory(body.category));
  }

  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') {
      return Response.json(
        { error: 'enabled must be a boolean' },
        { status: 400 },
      );
    }
    nextEnabled = body.enabled;
    const isStandaloneEnable =
      body.enabled && Object.keys(body).every((key) => key === 'enabled');
    reEnabled = body.enabled && !existing.enabled;
    resumedSuspended =
      isStandaloneEnable &&
      Boolean(existing.enabled) &&
      Boolean(existing.poll_suspended_reason?.trim());
    updates.push('enabled = ?');
    values.push(body.enabled ? 1 : 0);
  }

  let nextUseProxy: boolean | undefined;
  if (body.use_proxy !== undefined) {
    if (typeof body.use_proxy !== 'boolean') {
      return Response.json(
        { error: 'use_proxy must be a boolean' },
        { status: 400 },
      );
    }
    nextUseProxy = body.use_proxy;
  }

  if (body.fetch_full_text !== undefined) {
    if (typeof body.fetch_full_text !== 'boolean') {
      return Response.json(
        { error: 'fetch_full_text must be a boolean' },
        { status: 400 },
      );
    }
    nextFetchFullText = body.fetch_full_text;
    fullTextEnabledNow = !existing.fetch_full_text && body.fetch_full_text;
    fullTextDisabledNow =
      Boolean(existing.fetch_full_text) && !body.fetch_full_text;
    updates.push('fetch_full_text = ?');
    values.push(body.fetch_full_text ? 1 : 0);
  }

  if (body.css_selector !== undefined) {
    if (body.css_selector !== null && typeof body.css_selector !== 'string') {
      return Response.json(
        {
          error: 'css_selector must be a string or null',
          field: 'css_selector',
        },
        { status: 400 },
      );
    }
    const validation = validateCssSelector(body.css_selector ?? '');
    if (!validation.valid) {
      return Response.json(
        { error: validation.error, field: 'css_selector' },
        { status: 400 },
      );
    }
    nextCssSelector = validation.normalized;
    cssSelectorChanged = nextCssSelector !== existingCssSelector;
    updates.push('css_selector = ?');
    values.push(validation.normalized);
  }

  if (body.remove_selector !== undefined) {
    if (
      body.remove_selector !== null &&
      typeof body.remove_selector !== 'string'
    ) {
      return Response.json(
        {
          error: 'remove_selector must be a string or null',
          field: 'remove_selector',
        },
        { status: 400 },
      );
    }
    const validation = validateCssSelector(body.remove_selector ?? '');
    if (!validation.valid) {
      return Response.json(
        { error: validation.error, field: 'remove_selector' },
        { status: 400 },
      );
    }
    nextRemoveSelector = validation.normalized;
    removeSelectorChanged = nextRemoveSelector !== existingRemoveSelector;
    updates.push('remove_selector = ?');
    values.push(validation.normalized);
  }

  if (body.reload_articles !== undefined) {
    if (typeof body.reload_articles !== 'boolean') {
      return Response.json(
        { error: 'reload_articles must be a boolean' },
        { status: 400 },
      );
    }
    reloadArticles = body.reload_articles;
  }

  if (body.open_mode !== undefined) {
    if (body.open_mode !== null && !isArticleOpenMode(body.open_mode)) {
      return Response.json({ error: 'Invalid open mode' }, { status: 400 });
    }
    updates.push('open_mode = ?');
    values.push(body.open_mode);
  }

  if (body.poll_interval_mins !== undefined) {
    if (body.poll_interval_mins === null || body.poll_interval_mins === '') {
      pollIntervalChanged = existing.poll_interval_mins !== null;
      updates.push('poll_interval_mins = ?');
      values.push(null);
    } else if (
      typeof body.poll_interval_mins !== 'number' ||
      !Number.isInteger(body.poll_interval_mins) ||
      body.poll_interval_mins < 1 ||
      body.poll_interval_mins > 1440
    ) {
      return Response.json(
        { error: 'poll_interval_mins must be an integer between 1 and 1440' },
        { status: 400 },
      );
    } else {
      pollIntervalChanged =
        existing.poll_interval_mins !== body.poll_interval_mins;
      updates.push('poll_interval_mins = ?');
      values.push(body.poll_interval_mins);
    }
  }

  let urlChanged = false;
  let validatedUrlResult: FetchResult | null = null;
  let consumedPreviewUrls: string[] = [];
  let resolvedProxyBaseUrl: string | undefined;
  if (body.url !== undefined) {
    let url: string;
    try {
      if (typeof body.url !== 'string') throw new Error('Invalid URL');
      url = normalizeFeedUrl(
        validatePublicUrl(normalizeFeedInputUrl(body.url)).href,
      );
    } catch {
      return Response.json(
        { error: 'Enter a public HTTP or HTTPS feed URL' },
        { status: 400 },
      );
    }
    const requestedNormalizedUrl = url;
    const shouldResolveInterruptedRedirect =
      nextEnabled &&
      (existing.poll_suspended_reason === 'auth_redirect' ||
        existing.poll_suspended_reason === 'duplicate_redirect');
    if (url !== existing.url || shouldResolveInterruptedRedirect) {
      let resolvedRedirectedFromUrl: string | null;
      const proxyBaseUrl = getConfiguredProxyBaseUrl();
      resolvedProxyBaseUrl = proxyBaseUrl;
      const requestedUseProxy =
        typeof body.use_proxy === 'boolean'
          ? body.use_proxy
          : Boolean(existing.use_proxy);
      const explicitlyDisabledProxy =
        body.use_proxy === false && Boolean(existing.use_proxy);
      const allowProxyFallback = !requestedUseProxy && !explicitlyDisabledProxy;
      const isReddit = isRedditUrl(url);
      if (
        (existing.source_type === 'reddit' || isReddit) &&
        (existing.source_type !== 'reddit' || !isReddit)
      ) {
        return Response.json(
          { error: 'The new URL must use the same source type' },
          { status: 422 },
        );
      }

      const cached = getCachedFeedPreview(url, proxyBaseUrl);
      const canReuseCachedPreview =
        cached !== null &&
        (requestedUseProxy
          ? cached.useProxy
          : !cached.useProxy ||
            (allowProxyFallback && cached.autoEnabledProxy));

      let resolvedSourceType: 'reddit' | 'rss';
      let resolvedSourceMetadata: string;
      let resolvedAutoEnabledProxy: boolean;
      let resolvedTitle: string;
      let protectStreamTitle: boolean;

      if (canReuseCachedPreview && cached) {
        consumedPreviewUrls = [url, cached.normalizedUrl];
        url = cached.normalizedUrl;
        validatedUrlResult = cached.fetchResult;
        resolvedRedirectedFromUrl = cached.redirectedFromUrl ?? null;
        resolvedSourceType = cached.sourceType;
        resolvedSourceMetadata = cached.sourceMetadata;
        resolvedAutoEnabledProxy =
          cached.autoEnabledProxy ||
          (!requestedUseProxy && cached.useProxy && allowProxyFallback);
        resolvedTitle = cached.hasStreamTitle
          ? coerceText(cached.defaultTitle) ||
            coerceText(cached.fetchResult.title)
          : coerceText(cached.fetchResult.title) ||
            coerceText(cached.defaultTitle);
        protectStreamTitle = Boolean(cached.hasStreamTitle);
      } else {
        const discovered = await discoverAndValidateFeedSource({
          url,
          proxyBaseUrl,
          requestedUseProxy,
          allowProxyFallback,
          discover,
        });
        if (!discovered.ok) {
          return Response.json({ error: discovered.error }, { status: 422 });
        }

        if (
          discover &&
          discovered.sourceType === 'rss' &&
          discovered.candidates.length > 1
        ) {
          const placeholders = discovered.candidates.map(() => '?').join(', ');
          const existingRows = db
            .prepare(
              `SELECT url FROM feeds WHERE id != ? AND url IN (${placeholders})`,
            )
            .all(
              params.id,
              ...discovered.candidates.map((candidate) => candidate.url),
            ) as Array<{ url: string }>;
          const existingUrls = new Set(existingRows.map((row) => row.url));
          cacheDiscoveredFeedPreview({
            requestedUrl: url,
            discovered,
            proxyBaseUrl,
          });

          return Response.json(
            {
              candidates: discovered.candidates.map((candidate) => ({
                url: candidate.url,
                ...(candidate.redirectedFromUrl
                  ? { redirectedFromUrl: candidate.redirectedFromUrl }
                  : {}),
                title: candidate.title,
                type: candidate.type,
                format: candidate.format,
                ...(candidate.mimeType ? { mimeType: candidate.mimeType } : {}),
                ...(candidate.siteUrl ? { siteUrl: candidate.siteUrl } : {}),
                ...(candidate.description
                  ? { description: candidate.description }
                  : {}),
                alreadySubscribed: existingUrls.has(candidate.url),
              })),
            },
            { status: 200 },
          );
        }

        consumedPreviewUrls = [url, discovered.normalizedUrl];
        url = discovered.normalizedUrl;
        validatedUrlResult = discovered.fetchResult;
        resolvedRedirectedFromUrl =
          discovered.candidates[0]?.redirectedFromUrl ?? null;
        resolvedSourceType = discovered.sourceType;
        resolvedSourceMetadata = discovered.sourceMetadata;
        resolvedAutoEnabledProxy = discovered.autoEnabledProxy;
        const discoveredFeedTitle = coerceText(discovered.fetchResult.title);
        if (
          !discover &&
          candidateTitle &&
          !isGenericFeedFormatLabel(candidateTitle) &&
          candidateTitle !== url
        ) {
          resolvedTitle = candidateTitle;
          protectStreamTitle =
            candidateTitle !== discoveredFeedTitle ||
            Boolean(discovered.candidates[0]?.hasStreamTitle);
        } else if (discovered.candidates[0]?.hasStreamTitle) {
          resolvedTitle = coerceText(discovered.candidates[0].title);
          protectStreamTitle = true;
        } else {
          resolvedTitle =
            discoveredFeedTitle || coerceText(discovered.defaultTitle);
          protectStreamTitle = false;
        }
      }

      if (resolvedSourceType === 'reddit') {
        updates.push('source_metadata = ?');
        values.push(resolvedSourceMetadata);
      }
      if (resolvedAutoEnabledProxy) {
        nextUseProxy = true;
      }
      if (url !== existing.url) {
        urlChanged = true;
        if (resolvedSourceType === 'rss') {
          updates.push('description = ?', 'site_url = ?', 'icon_url = ?');
          values.push(
            coerceText(validatedUrlResult.description),
            validatedUrlResult.link ?? '',
            validatedUrlResult.imageUrl ?? '',
          );
        }
        const coercedResolvedTitle = coerceText(resolvedTitle);
        if (!nextCustomTitle && coercedResolvedTitle) {
          updates.push('title = ?');
          values.push(coercedResolvedTitle);
          if (protectStreamTitle && !explicitTitleCleared) {
            nextCustomTitle = true;
            if (customTitleUpdateIndex >= 0) {
              updates[customTitleUpdateIndex] = 'custom_title = 1';
            } else {
              updates.push('custom_title = 1');
            }
          }
        }
      }
      if (urlChanged) {
        let crossesOrigin: boolean;
        try {
          crossesOrigin = new URL(url).origin !== new URL(existing.url).origin;
        } catch {
          crossesOrigin = true;
        }
        if (crossesOrigin) {
          for (const credCol of [
            'auth_username',
            'auth_password',
            'cookie_header',
          ] as const) {
            if (feedCols.has(credCol) && body[credCol] === undefined) {
              updates.push(`${credCol} = ''`);
            }
          }
        }
        const priorOriginUrl =
          requestedNormalizedUrl === existing.url &&
          existing.redirected_from_url
            ? normalizeFeedUrl(existing.redirected_from_url)
            : null;
        const nextRedirectedFromUrl = priorOriginUrl
          ? priorOriginUrl === url
            ? null
            : priorOriginUrl
          : resolvedRedirectedFromUrl;
        updates.push(
          'url = ?',
          'etag = ?',
          'last_modified_header = ?',
          'last_fetch_at = NULL',
          'last_error = NULL',
          "last_fetch_status = 'never'",
          'error_count = 0',
          'fetch_count_since_change = 0',
          'poll_suspended_reason = NULL',
          'last_http_status = NULL',
          'redirected_from_url = ?',
        );
        values.push(
          url,
          validatedUrlResult.etag || null,
          validatedUrlResult.lastModified || null,
          nextRedirectedFromUrl,
        );
      } else if (existing.poll_suspended_reason && nextEnabled) {
        // Submitting an interrupted redirect URL that now resolves back to the
        // current canonical URL clears suspension without treating an already
        // enabled feed as disabled.
        resumedSuspended = Boolean(existing.enabled);
      }
    }
  }

  if (nextUseProxy !== undefined) {
    useProxyChanged = (nextUseProxy ? 1 : 0) !== existing.use_proxy;
    updates.push('use_proxy = ?');
    values.push(nextUseProxy ? 1 : 0);
  }

  if (
    !urlChanged &&
    (reloadArticles ||
      (fullTextEnabledNow &&
        (cssSelectorChanged ||
          removeSelectorChanged ||
          Boolean(nextCssSelector) ||
          Boolean(nextRemoveSelector))))
  ) {
    updates.push('etag = NULL', 'last_modified_header = NULL');
  }

  if (!urlChanged && (useProxyChanged || reEnabled || resumedSuspended)) {
    updates.push(
      'error_count = 0',
      'last_error = NULL',
      'poll_suspended_reason = NULL',
      'last_http_status = NULL',
      "last_fetch_status = CASE WHEN last_fetch_status = 'error' THEN 'never' ELSE last_fetch_status END",
    );
  }

  if (updates.length === 0) {
    if (!discover && body.url !== undefined) {
      for (const previewUrl of consumedPreviewUrls) {
        deleteCachedFeedPreview(previewUrl, resolvedProxyBaseUrl);
      }
      const feed = readFeedWithCounts(params.id);
      return Response.json({ feed, health: getFeedHealth(params.id) });
    }
    return Response.json(
      { error: 'No valid fields to update' },
      { status: 400 },
    );
  }

  const now = Date.now();
  const disabledNow = Boolean(existing.enabled) && !nextEnabled;
  const shouldForceOverwriteBackfill =
    nextEnabled &&
    !disabledNow &&
    !fullTextDisabledNow &&
    (reloadArticles ||
      (removeSelectorChanged &&
        body.fetch_full_text !== false &&
        (nextFetchFullText ||
          Boolean(nextCssSelector) ||
          Boolean(nextRemoveSelector))));
  updates.push('updated_at = ?');
  values.push(now);
  values.push(params.id);

  let queuedCrawls = 0;

  try {
    const changed = db
      .transaction(() => {
        const result = db
          .prepare(
            `UPDATE feeds SET ${updates.join(', ')} WHERE id = ? AND url = ?`,
          )
          .run(...values, existing.url);
        if (!result.changes) return 0;

        if (disabledNow) {
          cancelActiveFetchLogsForFeeds([params.id], now, db);
          cancelQueuedArticleWorkForFeeds([params.id], db);
        } else if (fullTextDisabledNow) {
          cancelQueuedCrawlWorkForFeeds([params.id], db);
        }

        if (urlChanged) {
          cancelActiveFetchLogsForFeeds([params.id], now, db);
          // Retry delays belong to the previous subscription URL.
          db.prepare(
            `UPDATE jobs SET status = 'completed', completed_at = ?
            WHERE type = ? AND status = 'queued' AND json_extract(payload, '$.feedId') = ?`,
          ).run(now, FEED_FETCH_JOB_TYPE, params.id);
          if (reEnabled && nextEnabled) {
            reconcileResumedFeeds([params.id], {
              now,
              db,
              enqueueFetch: false,
            });
          }
          if (
            nextEnabled &&
            (!validatedUrlResult || validatedUrlResult.items.length === 0)
          ) {
            enqueueFeedFetch(params.id, {
              force: true,
              supersedeProcessing: true,
              now,
            });
          }
        } else {
          if (reEnabled && nextEnabled) {
            reconcileResumedFeeds([params.id], { now, db });
          } else if (
            (useProxyChanged || resumedSuspended) &&
            nextEnabled &&
            (!validatedUrlResult || validatedUrlResult.items.length === 0)
          ) {
            enqueueFeedFetch(params.id, {
              force: Boolean(existing.error_count || resumedSuspended),
              now,
            });
          }
          if (shouldForceOverwriteBackfill) {
            queuedCrawls = enqueueFeedCrawlBackfill(params.id, { now });
          } else if (
            nextEnabled &&
            nextFetchFullText &&
            (fullTextEnabledNow || cssSelectorChanged || useProxyChanged)
          ) {
            if (cssSelectorChanged || useProxyChanged) {
              stampLegacyCrawlJobSettingsForFeed(
                params.id,
                {
                  cssSelector: existing.css_selector,
                  useProxy: existing.use_proxy,
                },
                db,
              );
            }
            queuedCrawls = enqueueUnreadStubCrawlsForFeed(params.id, {
              now,
              clearTombstones: Boolean(
                fullTextEnabledNow || cssSelectorChanged,
              ),
              reextractCrawledWithSelector: Boolean(
                cssSelectorChanged && nextCssSelector,
              ),
            });
          }
        }
        return result.changes;
      })
      .immediate();
    if (!changed)
      return Response.json(
        { error: 'This feed changed. Reload and try again.' },
        { status: 409 },
      );

    if (
      (urlChanged || resumedSuspended) &&
      validatedUrlResult &&
      validatedUrlResult.items.length > 0
    ) {
      commitFetchedFeedResult({
        feedId: params.id,
        fetchResult: validatedUrlResult,
        startedAt: now,
        customTitle: nextCustomTitle,
        fetchCountSinceChange: 0,
      });
    }
    if (shouldForceOverwriteBackfill && urlChanged) {
      queuedCrawls = enqueueFeedCrawlBackfill(params.id, { now });
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('UNIQUE constraint')) {
      return Response.json(
        { error: 'This feed URL is already subscribed' },
        { status: 409 },
      );
    }
    return Response.json({ error: 'Failed to update feed' }, { status: 500 });
  }

  for (const previewUrl of consumedPreviewUrls) {
    deleteCachedFeedPreview(previewUrl, resolvedProxyBaseUrl);
  }

  if (
    (urlChanged ||
      useProxyChanged ||
      reEnabled ||
      resumedSuspended ||
      fullTextEnabledNow ||
      fullTextDisabledNow ||
      (nextFetchFullText && cssSelectorChanged) ||
      shouldForceOverwriteBackfill ||
      queuedCrawls > 0) &&
    nextEnabled
  ) {
    wakePoller();
  } else if (pollIntervalChanged && nextEnabled) {
    scheduleNextPoll();
  }
  const feed = readFeedWithCounts(params.id);
  return Response.json({
    feed,
    health: getFeedHealth(params.id),
    queuedCrawls,
  });
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = getDb();
  const deleted = db
    .transaction(() => {
      deleteJobsForFeeds([params.id], db);
      return db.prepare('DELETE FROM feeds WHERE id = ?').run(params.id)
        .changes;
    })
    .immediate();
  if (deleted === 0) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }
  return Response.json({ success: true });
};
