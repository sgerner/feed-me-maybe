import type { RequestHandler } from './$types';
import { normalizeCategory } from '#lib/category.ts';
import { redactSecrets } from '#lib/server/ai/redact.ts';
import { validatePublicUrl } from '#lib/server/network.ts';
import {
  clearPendingRedirectMetadata,
  extractPendingRedirectUrlFromMetadata,
} from '#lib/redirect-banner.ts';
import { getDb } from '#lib/server/db/index.ts';
import { isArticleOpenMode } from '#lib/constants/article-open-modes.ts';
import { isArticleSort } from '#lib/constants/article-sort.ts';
import {
  AUDIO_SKIP_MAX_SECS,
  AUDIO_SKIP_MIN_SECS,
  ENCLOSURE_PLAYBACK_RATES,
  isEnclosurePlaybackRate,
} from '#lib/constants/audio-playback.ts';
import { isDedupStrategy } from '#lib/constants/dedup-strategies.ts';
import {
  cancelActiveFetchLogsForFeeds,
  discoverAndValidateFeedSource,
  extractSuspendedRedirectTargetUrl,
  getFeedHealth,
  isGenericFeedFormatLabel,
  normalizeFeedUrl,
} from '#lib/server/feed-management.ts';
import {
  buildDiscoveredCandidateOptions,
  cacheDiscoveredFeedPreview,
  deleteCachedFeedPreview,
  findExistingSubscribedFeedId,
  getCachedFeedDiscovery,
  getCachedFeedPreview,
  isSameFeedAuthScope,
  parseFeedOriginScopeUrl,
  resolveCandidateAuthContext,
  type CandidateAuthContext,
} from '#lib/server/feed-preview.ts';
import {
  clearBackfillExhaustedMetadata,
  isBackfillExhaustedInMetadata,
} from '#lib/server/feed/backfill.ts';
import type { FetchResult } from '#lib/server/feed/fetcher.ts';
import {
  clearFaviconRetryMetadata,
  withFallbackIcon,
  extractFaviconRetryAtFromMetadata,
} from '#lib/server/feed/favicon.ts';
import { commitFetchedFeedResult } from '#lib/server/feed/ingester.ts';
import { coerceText } from '#lib/server/normalization.ts';
import { parseCssSelectorFields } from '#lib/server/archive.ts';
import { parseUrlRewriteRuleField } from '#lib/server/feed/url-rewrite.ts';
import {
  normalizeFeedFilterRulesText,
  parseFeedFilterRulesFields,
} from '#lib/server/feed/filter-rules.ts';
import {
  buildFeedAuthCacheFingerprint,
  CREDENTIALS_UNREADABLE_SUSPENDED_REASON,
  inspectStoredFeedSecrets,
  protectFeedCustomHeaders,
  protectFeedSecret,
  redactFeedSecrets,
  redactUrlCredentials,
  resolvePlainFeedOutboundHeaders,
  revealFeedCustomHeaders,
  revealFeedSecret,
  UNREADABLE_FEED_COOKIE_ERROR,
  UNREADABLE_FEED_CUSTOM_HEADERS_ERROR,
  UNREADABLE_FEED_PASSWORD_ERROR,
  validateFeedAuthRequestFields,
  validateNoConflictingAuthorization,
} from '#lib/server/feed-auth.ts';
import { isRedditUrl } from '#lib/server/sources/reddit.ts';
import {
  buildWebScrapeCacheFingerprint,
  hasWebScrapeSelectorFields,
  mergeWebScrapeSourceMetadata,
  parseWebScrapeSelectorsFromMetadata,
  validateWebScrapeSelectors,
  type WebScrapeSelectors,
} from '#lib/server/sources/web-scrape.ts';
import {
  cancelQueuedArticleWorkForFeeds,
  cancelQueuedCrawlWorkForFeeds,
  cancelQueuedFeedFetchJobsForFeeds,
  clearFailedArticleCrawlTombstonesForFeed,
  deleteJobsForFeeds,
  enqueueFeedCrawlBackfill,
  enqueueFeedFetch,
  enqueueUnreadStubCrawlsForFeed,
  FEED_FETCH_JOB_TYPE,
  retryFailedArticleCrawlsForFeed,
  stampLegacyCrawlJobSettingsForFeed,
} from '#lib/server/feed/job-queue.ts';
import { reconcileResumedFeeds } from '#lib/server/feed/resume.ts';
import { getConfiguredProxyBaseUrl } from '#lib/server/proxy.ts';
import { scheduleNextPoll, wakePoller } from '#lib/server/poller.ts';
import { readJsonObject } from '#lib/server/request-body.ts';
import {
  excludeSavedPagesFeedSql,
  isSavedPagesFeedRow,
} from '#lib/server/saved-pages.ts';
import {
  NO_REFERRER_POLICY,
  PRIVATE_NO_STORE_CACHE_CONTROL,
} from '#lib/server/auth/tokens.ts';
import {
  buildWebhookIngestPath,
  buildWebhookIngestUrl,
  generateWebhookIngestToken,
  isWebhookFeedRow,
  WEBHOOK_SOURCE_TYPE,
} from '#lib/server/webhook-ingest.ts';

function readFeedWithCounts(feedId: string) {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT f.*,
              (SELECT COUNT(*) FROM articles INDEXED BY idx_articles_saved_order
               WHERE saved = 1 AND feed_id = f.id) AS saved_count
       FROM feeds f WHERE f.id = ?`,
    )
    .get(feedId) as Record<string, unknown> | undefined;
  if (!row || isSavedPagesFeedRow(row)) {
    return undefined;
  }
  return redactFeedSecrets(row);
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
  const existing = db
    .prepare(
      `SELECT url, title, custom_title, source_type, enabled, hide_globally, ignore_entry_updates, snoozed_until, use_proxy, fetch_full_text, css_selector, remove_selector, url_rewrite_rules, block_rules, keep_rules, mark_read_rules, auto_save_rules, auto_tag_rules, auth_username, auth_password, cookie_header, custom_headers, user_agent, dedup_strategy, poll_interval_mins, error_count, last_error, poll_suspended_reason, redirected_from_url, source_metadata FROM feeds WHERE id = ?`,
    )
    .get(params.id) as
    | {
        url: string;
        title: string | null;
        custom_title: number;
        source_type: string | null;
        source_metadata?: string | null;
        enabled: number;
        hide_globally: number;
        ignore_entry_updates: number;
        snoozed_until: number | null;
        use_proxy: number;
        fetch_full_text: number;
        css_selector: string | null;
        auth_username: string | null;
        auth_password: string | null;
        cookie_header: string | null;
        custom_headers: string | null;
        user_agent: string | null;
        dedup_strategy: string | null;
        remove_selector: string | null;
        url_rewrite_rules: string | null;
        block_rules: string | null;
        keep_rules: string | null;
        mark_read_rules: string | null;
        auto_save_rules: string | null;
        auto_tag_rules: string | null;
        poll_interval_mins: number | null;
        poll_suspended_reason: string | null;
        redirected_from_url: string | null;
        error_count: number | null;
        last_error: string | null;
      }
    | undefined;
  if (!existing || isSavedPagesFeedRow(existing)) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  const body = await readJsonObject(request);
  if (!body) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const isWebhookFeed = isWebhookFeedRow(existing);
  if (
    isWebhookFeed &&
    body.url !== undefined &&
    (typeof body.url !== 'string' || body.url.trim() !== existing.url)
  ) {
    return Response.json(
      { error: 'Webhook feed URL cannot be modified', field: 'url' },
      { status: 400 },
    );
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
  const existingUrlRewriteRules = (existing.url_rewrite_rules ?? '').trim();
  const existingBlockRules = normalizeFeedFilterRulesText(existing.block_rules);
  const existingKeepRules = normalizeFeedFilterRulesText(existing.keep_rules);
  const existingMarkReadRules = normalizeFeedFilterRulesText(
    existing.mark_read_rules,
  );
  const existingAutoSaveRules = normalizeFeedFilterRulesText(
    existing.auto_save_rules,
  );
  const existingAutoTagRules = normalizeFeedFilterRulesText(
    existing.auto_tag_rules,
  );
  let nextCssSelector = existingCssSelector;
  let nextRemoveSelector = existingRemoveSelector;
  let useProxyChanged = false;
  let authOrHeadersChanged = false;
  let fullTextEnabledNow = false;
  let fullTextDisabledNow = false;
  let cssSelectorChanged = false;
  let removeSelectorChanged = false;
  let urlRewriteRulesChanged = false;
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

  if (body.hide_globally !== undefined) {
    if (typeof body.hide_globally !== 'boolean') {
      return Response.json(
        { error: 'hide_globally must be a boolean' },
        { status: 400 },
      );
    }
    updates.push('hide_globally = ?');
    values.push(body.hide_globally ? 1 : 0);
  }

  if (body.ignore_entry_updates !== undefined) {
    if (typeof body.ignore_entry_updates !== 'boolean') {
      return Response.json(
        { error: 'ignore_entry_updates must be a boolean' },
        { status: 400 },
      );
    }
    updates.push('ignore_entry_updates = ?');
    values.push(body.ignore_entry_updates ? 1 : 0);
  }

  if (body.snoozed_until !== undefined) {
    if (body.snoozed_until === null) {
      updates.push('snoozed_until = ?');
      values.push(null);
    } else if (
      typeof body.snoozed_until !== 'number' ||
      !Number.isFinite(body.snoozed_until) ||
      !Number.isSafeInteger(body.snoozed_until) ||
      !Number.isFinite(new Date(body.snoozed_until).getTime()) ||
      body.snoozed_until <= Date.now()
    ) {
      return Response.json(
        {
          error:
            'snoozed_until must be a future timestamp in milliseconds or null',
          field: 'snoozed_until',
        },
        { status: 400 },
      );
    } else {
      updates.push('snoozed_until = ?');
      values.push(body.snoozed_until);
    }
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
    fullTextDisabledNow =
      Boolean(existing.fetch_full_text) && !body.fetch_full_text;
    fullTextEnabledNow =
      !existing.fetch_full_text && Boolean(body.fetch_full_text);
    updates.push('fetch_full_text = ?');
    values.push(body.fetch_full_text ? 1 : 0);
  }

  const parsedSelectors = parseCssSelectorFields(body, {
    cssSelector: existingCssSelector,
    removeSelector: existingRemoveSelector,
  });
  if (!parsedSelectors.valid) {
    return Response.json(
      { error: parsedSelectors.error, field: parsedSelectors.field },
      { status: 400 },
    );
  }
  if (parsedSelectors.cssSelectorProvided) {
    nextCssSelector = parsedSelectors.cssSelector;
    cssSelectorChanged = nextCssSelector !== existingCssSelector;
    updates.push('css_selector = ?');
    values.push(nextCssSelector);
  }
  if (parsedSelectors.removeSelectorProvided) {
    nextRemoveSelector = parsedSelectors.removeSelector;
    removeSelectorChanged = nextRemoveSelector !== existingRemoveSelector;
    updates.push('remove_selector = ?');
    values.push(nextRemoveSelector);
  }

  const parsedUrlRewriteRules = parseUrlRewriteRuleField(body, {
    urlRewriteRules: existingUrlRewriteRules,
  });
  if (!parsedUrlRewriteRules.valid) {
    return Response.json(
      {
        error: parsedUrlRewriteRules.error,
        field: parsedUrlRewriteRules.field,
      },
      { status: 400 },
    );
  }
  if (parsedUrlRewriteRules.urlRewriteRulesProvided) {
    const nextUrlRewriteRules = parsedUrlRewriteRules.urlRewriteRules;
    urlRewriteRulesChanged = nextUrlRewriteRules !== existingUrlRewriteRules;
    updates.push('url_rewrite_rules = ?');
    values.push(nextUrlRewriteRules);
  }

  const isWebScrapeFeed = existing.source_type === 'web_scrape';
  const existingWebScrapeSelectors = isWebScrapeFeed
    ? parseWebScrapeSelectorsFromMetadata(existing.source_metadata)
    : undefined;
  let nextWebScrapeSelectors: WebScrapeSelectors | undefined =
    existingWebScrapeSelectors;
  let webScrapeSelectorsChanged = false;
  let nextWebScrapeMetadata: string | null = null;

  if (hasWebScrapeSelectorFields(body)) {
    if (!isWebScrapeFeed) {
      return Response.json(
        {
          error: 'Web scrape selectors are only supported for web_scrape feeds',
          field: 'item_selector',
        },
        { status: 400 },
      );
    }
    const scrapeValidation = validateWebScrapeSelectors(
      body,
      existingWebScrapeSelectors,
    );
    if (!scrapeValidation.valid) {
      return Response.json(
        {
          error: scrapeValidation.error,
          field: scrapeValidation.field,
        },
        { status: 400 },
      );
    }
    nextWebScrapeSelectors = scrapeValidation.selectors;
    const mergedMeta = mergeWebScrapeSourceMetadata(
      existing.source_metadata,
      nextWebScrapeSelectors,
    );
    webScrapeSelectorsChanged =
      mergedMeta !== (existing.source_metadata ?? '{}');
    if (webScrapeSelectorsChanged) {
      nextWebScrapeMetadata = mergedMeta;
    }
  }

  const parsedFilterRules = parseFeedFilterRulesFields(body, {
    blockRules: existingBlockRules,
    keepRules: existingKeepRules,
    markReadRules: existingMarkReadRules,
    autoSaveRules: existingAutoSaveRules,
    autoTagRules: existingAutoTagRules,
  });
  if (!parsedFilterRules.valid) {
    return Response.json(
      { error: parsedFilterRules.error, field: parsedFilterRules.field },
      { status: 400 },
    );
  }
  if (parsedFilterRules.blockRulesProvided) {
    updates.push('block_rules = ?');
    values.push(parsedFilterRules.blockRules);
  }
  if (parsedFilterRules.keepRulesProvided) {
    updates.push('keep_rules = ?');
    values.push(parsedFilterRules.keepRules);
  }
  if (parsedFilterRules.markReadRulesProvided) {
    updates.push('mark_read_rules = ?');
    values.push(parsedFilterRules.markReadRules);
  }
  if (parsedFilterRules.autoSaveRulesProvided) {
    updates.push('auto_save_rules = ?');
    values.push(parsedFilterRules.autoSaveRules);
  }
  if (parsedFilterRules.autoTagRulesProvided) {
    updates.push('auto_tag_rules = ?');
    values.push(parsedFilterRules.autoTagRules);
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

  if (
    body.confirm_redirect !== undefined &&
    typeof body.confirm_redirect !== 'boolean'
  ) {
    return Response.json(
      { error: 'confirm_redirect must be a boolean' },
      { status: 400 },
    );
  }
  const confirmRedirect = body.confirm_redirect === true;

  if (
    body.clear_auth_password !== undefined &&
    typeof body.clear_auth_password !== 'boolean'
  ) {
    return Response.json(
      {
        error: 'clear_auth_password must be a boolean',
        field: 'auth_password',
      },
      { status: 400 },
    );
  }

  if (
    body.clear_cookie_header !== undefined &&
    typeof body.clear_cookie_header !== 'boolean'
  ) {
    return Response.json(
      {
        error: 'clear_cookie_header must be a boolean',
        field: 'cookie_header',
      },
      { status: 400 },
    );
  }

  if (
    body.clear_custom_headers !== undefined &&
    typeof body.clear_custom_headers !== 'boolean'
  ) {
    return Response.json(
      {
        error: 'clear_custom_headers must be a boolean',
        field: 'custom_headers',
      },
      { status: 400 },
    );
  }

  const authFieldsValidation = validateFeedAuthRequestFields(body);
  if (!authFieldsValidation.valid) {
    return Response.json(
      {
        error: authFieldsValidation.error,
        field: authFieldsValidation.field,
      },
      { status: 400 },
    );
  }
  const authFields = authFieldsValidation.value;

  const originScopeValidation = parseFeedOriginScopeUrl(body.origin_url);
  if (!originScopeValidation.valid) {
    return Response.json(
      {
        error: originScopeValidation.error,
        field: originScopeValidation.field,
      },
      { status: 400 },
    );
  }
  const originScopeUrl = originScopeValidation.originScopeUrl;

  let parsedBodyUrl: string | undefined;
  let candidateAuthContext: CandidateAuthContext | null = null;
  let embeddedUsername = '';
  let embeddedPassword = '';
  let hadEmbeddedUrlCredentials = false;
  if (body.url !== undefined) {
    if (typeof body.url !== 'string' || !body.url.trim()) {
      return Response.json(
        { error: 'Enter a public HTTP or HTTPS feed URL', field: 'url' },
        { status: 400 },
      );
    }
    const resolvedCandidate = resolveCandidateAuthContext(
      body.url,
      authFields,
      originScopeUrl,
      { invalidUrlError: 'Enter a public HTTP or HTTPS feed URL' },
    );
    if (!resolvedCandidate.valid) {
      return Response.json(
        { error: resolvedCandidate.error, field: resolvedCandidate.field },
        { status: 400 },
      );
    }
    candidateAuthContext = resolvedCandidate.context;
    parsedBodyUrl = candidateAuthContext.cleanUrl;
    hadEmbeddedUrlCredentials = candidateAuthContext.hadEmbeddedCredentials;
    embeddedUsername = candidateAuthContext.embeddedUsername;
    embeddedPassword = candidateAuthContext.embeddedPassword;
  }

  const isRedirectSuspended =
    existing.poll_suspended_reason === 'auth_redirect' ||
    existing.poll_suspended_reason === 'duplicate_redirect';
  const knownRedirectTargetUrl = isRedirectSuspended
    ? extractSuspendedRedirectTargetUrl(
        existing.last_error,
        existing.source_metadata,
      )
    : null;
  const rawLeftOriginScope = Boolean(candidateAuthContext?.leftOriginScope);
  const newPasswordExplicitlyProvided =
    !rawLeftOriginScope &&
    ((typeof body.auth_password === 'string' &&
      authFields.authPassword.length > 0) ||
      embeddedPassword.length > 0);
  const newCookieExplicitlyProvided =
    !rawLeftOriginScope &&
    typeof body.cookie_header === 'string' &&
    authFields.cookieHeader.length > 0;
  const newCustomHeadersExplicitlyProvided =
    !rawLeftOriginScope && authFields.explicitCustomHeadersProvided;
  const clearPasswordRequested =
    body.auth_password === null || body.clear_auth_password === true;
  const clearCookieRequested =
    body.cookie_header === null || body.clear_cookie_header === true;
  const clearCustomHeadersRequested =
    body.custom_headers === null || body.clear_custom_headers === true;
  const submittingCredentialsForAuthRedirect =
    !rawLeftOriginScope &&
    existing.poll_suspended_reason === 'auth_redirect' &&
    nextEnabled &&
    (newPasswordExplicitlyProvided ||
      newCookieExplicitlyProvided ||
      newCustomHeadersExplicitlyProvided ||
      hadEmbeddedUrlCredentials) &&
    (parsedBodyUrl === undefined ||
      parsedBodyUrl === existing.url ||
      (knownRedirectTargetUrl !== null &&
        parsedBodyUrl === knownRedirectTargetUrl));
  const shouldResolveInterruptedRedirect =
    nextEnabled &&
    isRedirectSuspended &&
    (confirmRedirect || submittingCredentialsForAuthRedirect);
  const targetOriginAuthorized =
    confirmRedirect || submittingCredentialsForAuthRedirect;
  const carryStoredSecretsAcrossOrigins = confirmRedirect;
  const candidateAuthTargetUrl =
    parsedBodyUrl ??
    (shouldResolveInterruptedRedirect
      ? (knownRedirectTargetUrl ?? undefined)
      : undefined);

  const leftOriginScope = !targetOriginAuthorized && rawLeftOriginScope;
  const crossOriginUrlChange =
    !carryStoredSecretsAcrossOrigins &&
    candidateAuthTargetUrl !== undefined &&
    !isSameFeedAuthScope(candidateAuthTargetUrl, existing.url);
  const stripStoredSecretsForUrlScope = leftOriginScope || crossOriginUrlChange;

  let nextAuthUsername = existing.auth_username ?? '';
  let shouldWriteAuthUsername = false;
  if (leftOriginScope) {
    nextAuthUsername = '';
    shouldWriteAuthUsername = Boolean(
      existing.auth_username ||
      body.auth_username !== undefined ||
      hadEmbeddedUrlCredentials,
    );
  } else if (body.auth_username === null) {
    nextAuthUsername = '';
    shouldWriteAuthUsername = true;
  } else if (
    crossOriginUrlChange &&
    !newPasswordExplicitlyProvided &&
    !hadEmbeddedUrlCredentials &&
    !(
      originScopeUrl !== null &&
      body.auth_username !== undefined &&
      !isSameFeedAuthScope(originScopeUrl, existing.url)
    ) &&
    (body.auth_username === undefined ||
      authFields.authUsername === (existing.auth_username ?? ''))
  ) {
    nextAuthUsername = '';
    shouldWriteAuthUsername = Boolean(existing.auth_username);
  } else if (body.auth_username !== undefined) {
    nextAuthUsername = candidateAuthContext
      ? candidateAuthContext.authUsername
      : authFields.authUsername;
    shouldWriteAuthUsername = true;
  } else if (embeddedUsername.length > 0 || hadEmbeddedUrlCredentials) {
    nextAuthUsername = embeddedUsername;
    shouldWriteAuthUsername = true;
  }

  let effectivePlainPassword = stripStoredSecretsForUrlScope
    ? ''
    : revealFeedSecret(existing.auth_password);
  let passwordUpdateMode: 'set' | 'clear' | 'noop' | 'none' = 'none';
  if (leftOriginScope) {
    effectivePlainPassword = '';
    passwordUpdateMode =
      existing.auth_password ||
      body.auth_password !== undefined ||
      body.clear_auth_password !== undefined ||
      embeddedPassword.length > 0
        ? 'clear'
        : 'none';
  } else if (
    typeof body.auth_password === 'string' &&
    authFields.authPassword.length > 0
  ) {
    effectivePlainPassword = authFields.authPassword;
    passwordUpdateMode = 'set';
  } else if (clearPasswordRequested) {
    effectivePlainPassword = '';
    passwordUpdateMode = 'clear';
  } else if (embeddedPassword.length > 0) {
    effectivePlainPassword = embeddedPassword;
    passwordUpdateMode = 'set';
  } else if (crossOriginUrlChange && existing.auth_password) {
    effectivePlainPassword = '';
    passwordUpdateMode = 'clear';
  } else if (
    body.auth_password !== undefined ||
    body.clear_auth_password !== undefined
  ) {
    passwordUpdateMode = 'noop';
  }

  let effectivePlainCookie = stripStoredSecretsForUrlScope
    ? ''
    : revealFeedSecret(existing.cookie_header);
  let cookieUpdateMode: 'set' | 'clear' | 'noop' | 'none' = 'none';
  if (leftOriginScope) {
    effectivePlainCookie = '';
    cookieUpdateMode =
      existing.cookie_header ||
      body.cookie_header !== undefined ||
      body.clear_cookie_header !== undefined
        ? 'clear'
        : 'none';
  } else if (newCookieExplicitlyProvided) {
    effectivePlainCookie = authFields.cookieHeader;
    cookieUpdateMode = 'set';
  } else if (clearCookieRequested) {
    effectivePlainCookie = '';
    cookieUpdateMode = 'clear';
  } else if (crossOriginUrlChange && existing.cookie_header) {
    effectivePlainCookie = '';
    cookieUpdateMode = 'clear';
  } else if (
    body.cookie_header !== undefined ||
    body.clear_cookie_header !== undefined
  ) {
    cookieUpdateMode = 'noop';
  }

  let effectiveCustomHeaders: Record<string, string> =
    stripStoredSecretsForUrlScope
      ? {}
      : (revealFeedCustomHeaders(existing.custom_headers) ?? {});
  let customHeadersUpdateMode: 'set' | 'clear' | 'noop' | 'none' = 'none';
  if (leftOriginScope) {
    effectiveCustomHeaders = {};
    customHeadersUpdateMode =
      existing.custom_headers ||
      body.custom_headers !== undefined ||
      body.clear_custom_headers !== undefined
        ? 'clear'
        : 'none';
  } else if (newCustomHeadersExplicitlyProvided) {
    effectiveCustomHeaders = authFields.customHeaders;
    customHeadersUpdateMode = 'set';
  } else if (clearCustomHeadersRequested) {
    effectiveCustomHeaders = {};
    customHeadersUpdateMode = 'clear';
  } else if (crossOriginUrlChange && existing.custom_headers) {
    effectiveCustomHeaders = {};
    customHeadersUpdateMode = 'clear';
  } else if (
    body.custom_headers !== undefined ||
    body.clear_custom_headers !== undefined
  ) {
    customHeadersUpdateMode = 'noop';
  }

  const existingSecrets = inspectStoredFeedSecrets(existing);
  const passwordRemainsUnreadable =
    !stripStoredSecretsForUrlScope &&
    existingSecrets.authPasswordUnreadable &&
    passwordUpdateMode !== 'set' &&
    passwordUpdateMode !== 'clear';
  const cookieRemainsUnreadable =
    !stripStoredSecretsForUrlScope &&
    existingSecrets.cookieHeaderUnreadable &&
    cookieUpdateMode !== 'set' &&
    cookieUpdateMode !== 'clear';
  const customHeadersRemainsUnreadable =
    !stripStoredSecretsForUrlScope &&
    existingSecrets.customHeadersUnreadable &&
    customHeadersUpdateMode !== 'set' &&
    customHeadersUpdateMode !== 'clear';
  const unreadableAfterPatchError = passwordRemainsUnreadable
    ? UNREADABLE_FEED_PASSWORD_ERROR
    : cookieRemainsUnreadable
      ? UNREADABLE_FEED_COOKIE_ERROR
      : customHeadersRemainsUnreadable
        ? UNREADABLE_FEED_CUSTOM_HEADERS_ERROR
        : null;
  const unreadableAfterPatchField = passwordRemainsUnreadable
    ? 'auth_password'
    : cookieRemainsUnreadable
      ? 'cookie_header'
      : customHeadersRemainsUnreadable
        ? 'custom_headers'
        : null;

  const authConflictValidation = validateNoConflictingAuthorization({
    authUsername: nextAuthUsername,
    authPassword: effectivePlainPassword,
    customHeaders: effectiveCustomHeaders,
  });
  if (!authConflictValidation.valid) {
    return Response.json(
      {
        error: authConflictValidation.error,
        field: authConflictValidation.field,
      },
      { status: 400 },
    );
  }

  if (
    unreadableAfterPatchError &&
    (reloadArticles || reEnabled || resumedSuspended)
  ) {
    return Response.json(
      { error: unreadableAfterPatchError, field: unreadableAfterPatchField },
      { status: 422 },
    );
  }

  let nextUserAgent = existing.user_agent ?? '';
  if (body.user_agent !== undefined) {
    nextUserAgent = authFields.userAgent;
    authOrHeadersChanged ||= nextUserAgent !== (existing.user_agent ?? '');
    updates.push('user_agent = ?');
    values.push(nextUserAgent);
  }

  if (body.open_mode !== undefined) {
    if (body.open_mode !== null && !isArticleOpenMode(body.open_mode)) {
      return Response.json({ error: 'Invalid open mode' }, { status: 400 });
    }
    updates.push('open_mode = ?');
    values.push(body.open_mode);
  }

  if (body.default_sort !== undefined) {
    if (body.default_sort === null || body.default_sort === '') {
      updates.push('default_sort = ?');
      values.push(null);
    } else if (!isArticleSort(body.default_sort)) {
      return Response.json(
        { error: 'Invalid default sort', field: 'default_sort' },
        { status: 400 },
      );
    } else {
      updates.push('default_sort = ?');
      values.push(body.default_sort);
    }
  }

  if (body.dedup_strategy !== undefined) {
    if (!isDedupStrategy(body.dedup_strategy)) {
      return Response.json(
        { error: 'Invalid deduplication strategy' },
        { status: 400 },
      );
    }
    updates.push('dedup_strategy = ?');
    values.push(body.dedup_strategy);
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

  if (body.auto_mark_read_days !== undefined) {
    if (body.auto_mark_read_days === null || body.auto_mark_read_days === '') {
      updates.push('auto_mark_read_days = ?');
      values.push(null);
    } else if (
      typeof body.auto_mark_read_days !== 'number' ||
      !Number.isInteger(body.auto_mark_read_days) ||
      body.auto_mark_read_days < 0 ||
      body.auto_mark_read_days > 365
    ) {
      return Response.json(
        {
          error: 'auto_mark_read_days must be an integer between 0 and 365',
          field: 'auto_mark_read_days',
        },
        { status: 400 },
      );
    } else {
      updates.push('auto_mark_read_days = ?');
      values.push(body.auto_mark_read_days);
    }
  }

  if (body.audio_playback_rate !== undefined) {
    if (body.audio_playback_rate === null || body.audio_playback_rate === '') {
      updates.push('audio_playback_rate = ?');
      values.push(null);
    } else if (!isEnclosurePlaybackRate(body.audio_playback_rate)) {
      return Response.json(
        {
          error: `audio_playback_rate must be one of ${ENCLOSURE_PLAYBACK_RATES.join(', ')}`,
          field: 'audio_playback_rate',
        },
        { status: 400 },
      );
    } else {
      updates.push('audio_playback_rate = ?');
      values.push(body.audio_playback_rate);
    }
  }

  if (body.audio_skip_intro_secs !== undefined) {
    if (
      body.audio_skip_intro_secs === null ||
      body.audio_skip_intro_secs === ''
    ) {
      updates.push('audio_skip_intro_secs = ?');
      values.push(null);
    } else if (
      typeof body.audio_skip_intro_secs !== 'number' ||
      !Number.isInteger(body.audio_skip_intro_secs) ||
      body.audio_skip_intro_secs < AUDIO_SKIP_MIN_SECS ||
      body.audio_skip_intro_secs > AUDIO_SKIP_MAX_SECS
    ) {
      return Response.json(
        {
          error: `audio_skip_intro_secs must be an integer between ${AUDIO_SKIP_MIN_SECS} and ${AUDIO_SKIP_MAX_SECS}`,
          field: 'audio_skip_intro_secs',
        },
        { status: 400 },
      );
    } else {
      updates.push('audio_skip_intro_secs = ?');
      values.push(body.audio_skip_intro_secs);
    }
  }

  if (body.audio_skip_outro_secs !== undefined) {
    if (
      body.audio_skip_outro_secs === null ||
      body.audio_skip_outro_secs === ''
    ) {
      updates.push('audio_skip_outro_secs = ?');
      values.push(null);
    } else if (
      typeof body.audio_skip_outro_secs !== 'number' ||
      !Number.isInteger(body.audio_skip_outro_secs) ||
      body.audio_skip_outro_secs < AUDIO_SKIP_MIN_SECS ||
      body.audio_skip_outro_secs > AUDIO_SKIP_MAX_SECS
    ) {
      return Response.json(
        {
          error: `audio_skip_outro_secs must be an integer between ${AUDIO_SKIP_MIN_SECS} and ${AUDIO_SKIP_MAX_SECS}`,
          field: 'audio_skip_outro_secs',
        },
        { status: 400 },
      );
    } else {
      updates.push('audio_skip_outro_secs = ?');
      values.push(body.audio_skip_outro_secs);
    }
  }

  let urlChanged = false;
  let validatedUrlResult: FetchResult | null = null;
  let resolvedUrlCrossedOrigin = false;
  let consumedPreviewUrls: string[] = [];
  let resolvedProxyBaseUrl: string | undefined;
  let consumedAuthFingerprint = '';
  const effectiveRequestedUrl =
    parsedBodyUrl !== undefined
      ? shouldResolveInterruptedRedirect &&
        parsedBodyUrl === existing.url &&
        knownRedirectTargetUrl !== null
        ? knownRedirectTargetUrl
        : parsedBodyUrl
      : shouldResolveInterruptedRedirect
        ? (knownRedirectTargetUrl ?? existing.url)
        : undefined;
  if (effectiveRequestedUrl !== undefined) {
    let url = effectiveRequestedUrl;
    if (url !== existing.url && unreadableAfterPatchError) {
      return Response.json(
        { error: unreadableAfterPatchError, field: unreadableAfterPatchField },
        { status: 422 },
      );
    }
    if (url !== existing.url || shouldResolveInterruptedRedirect) {
      const rawProxyBaseUrl = getConfiguredProxyBaseUrl();
      const requestedUseProxy =
        typeof body.use_proxy === 'boolean'
          ? body.use_proxy
          : Boolean(existing.use_proxy);
      const explicitlyDisabledProxy =
        body.use_proxy === false && Boolean(existing.use_proxy);
      const hasTargetStoredCiphertext =
        !stripStoredSecretsForUrlScope &&
        ((Boolean(existing.auth_password) && passwordUpdateMode !== 'clear') ||
          (Boolean(existing.cookie_header) && cookieUpdateMode !== 'clear') ||
          (Boolean(existing.custom_headers) &&
            customHeadersUpdateMode !== 'clear'));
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

      const outboundHeaders = resolvePlainFeedOutboundHeaders({
        authUsername: nextAuthUsername,
        authPassword: effectivePlainPassword,
        cookieHeader: effectivePlainCookie,
        customHeaders: effectiveCustomHeaders,
        userAgent: nextUserAgent,
      });
      const blockProxyForStoredCredentials =
        outboundHeaders.hasSensitiveAuthHeaders || hasTargetStoredCiphertext;
      const proxyBaseUrl = blockProxyForStoredCredentials
        ? undefined
        : rawProxyBaseUrl;
      resolvedProxyBaseUrl = rawProxyBaseUrl;
      const effectiveRequestedUseProxy =
        requestedUseProxy && !blockProxyForStoredCredentials;
      const allowProxyFallback =
        !effectiveRequestedUseProxy &&
        !explicitlyDisabledProxy &&
        !blockProxyForStoredCredentials;
      const authFingerprint = buildFeedAuthCacheFingerprint(outboundHeaders);
      const effectivePreviewAuthFingerprint =
        isWebScrapeFeed && nextWebScrapeSelectors
          ? `${authFingerprint}::web_scrape:${buildWebScrapeCacheFingerprint(nextWebScrapeSelectors)}`
          : authFingerprint;
      consumedAuthFingerprint = effectivePreviewAuthFingerprint;
      const previewNowMs = Date.now();

      if (discover && !isWebScrapeFeed) {
        const cachedDiscovery = getCachedFeedDiscovery(
          url,
          rawProxyBaseUrl,
          previewNowMs,
          authFingerprint,
        );
        const canReuseCachedDiscovery =
          cachedDiscovery !== null &&
          (blockProxyForStoredCredentials
            ? !cachedDiscovery.useProxy
            : effectiveRequestedUseProxy
              ? cachedDiscovery.useProxy
              : !cachedDiscovery.useProxy ||
                (allowProxyFallback && cachedDiscovery.autoEnabledProxy));
        if (canReuseCachedDiscovery && cachedDiscovery) {
          return Response.json(
            {
              candidates: buildDiscoveredCandidateOptions(
                cachedDiscovery.candidates,
                {
                  db,
                  excludeFeedId: params.id,
                },
              ),
            },
            { status: 200 },
          );
        }
      }

      const cached = getCachedFeedPreview(
        url,
        rawProxyBaseUrl,
        previewNowMs,
        effectivePreviewAuthFingerprint,
        { discover: isWebScrapeFeed ? false : discover },
      );
      const canReuseCachedPreview =
        cached !== null &&
        (isWebScrapeFeed
          ? cached.sourceType === 'web_scrape'
          : cached.sourceType !== 'web_scrape') &&
        (blockProxyForStoredCredentials
          ? !cached.useProxy
          : effectiveRequestedUseProxy
            ? cached.useProxy
            : !cached.useProxy ||
              (allowProxyFallback && cached.autoEnabledProxy));

      let resolvedSourceType: 'reddit' | 'rss' | 'web_scrape';
      let resolvedSourceMetadata: string;
      let resolvedAutoEnabledProxy: boolean;
      let resolvedTitle: string;
      let protectStreamTitle: boolean;

      if (canReuseCachedPreview && cached) {
        const duplicate = findExistingSubscribedFeedId(
          cached.normalizedUrl,
          db,
          {
            excludeFeedId: params.id,
            redirectedFromUrl: cached.redirectedFromUrl ?? null,
          },
        );
        if (duplicate) {
          return Response.json(
            { error: 'Feed URL already exists', field: 'url' },
            { status: 409 },
          );
        }
        consumedPreviewUrls = [url, cached.normalizedUrl];
        const validationInputUrl = url;
        url = cached.normalizedUrl;
        resolvedUrlCrossedOrigin =
          !targetOriginAuthorized &&
          ((url !== validationInputUrl &&
            !isSameFeedAuthScope(url, validationInputUrl)) ||
            (originScopeUrl !== null &&
              !isSameFeedAuthScope(url, originScopeUrl)));
        validatedUrlResult = cached.fetchResult;
        resolvedSourceType = cached.sourceType;
        resolvedSourceMetadata = cached.sourceMetadata;
        resolvedAutoEnabledProxy =
          cached.autoEnabledProxy ||
          (!effectiveRequestedUseProxy &&
            cached.useProxy &&
            allowProxyFallback);
        resolvedTitle = cached.hasStreamTitle
          ? coerceText(cached.defaultTitle) ||
            coerceText(cached.fetchResult.title)
          : coerceText(cached.fetchResult.title) ||
            coerceText(cached.defaultTitle);
        protectStreamTitle = Boolean(cached.hasStreamTitle);
      } else {
        const discovered = await discoverAndValidateFeedSource({
          url,
          ...(isWebScrapeFeed
            ? {
                sourceType: 'web_scrape' as const,
                webScrapeSelectors: nextWebScrapeSelectors,
              }
            : {}),
          proxyBaseUrl,
          requestedUseProxy: effectiveRequestedUseProxy,
          allowProxyFallback,
          discover: isWebScrapeFeed ? false : discover,
          discoverFallbackIcon: false,
          authorizeCrossOriginRedirect: targetOriginAuthorized,
          ...(outboundHeaders.authorization
            ? { authorization: outboundHeaders.authorization }
            : {}),
          ...(outboundHeaders.cookie ? { cookie: outboundHeaders.cookie } : {}),
          ...(outboundHeaders.customHeaders
            ? { customHeaders: outboundHeaders.customHeaders }
            : {}),
          ...(outboundHeaders.userAgent
            ? { userAgent: outboundHeaders.userAgent }
            : {}),
        });
        if (!discovered.ok) {
          return Response.json(
            { error: redactUrlCredentials(discovered.error) },
            { status: 422 },
          );
        }

        if (
          discover &&
          discovered.sourceType === 'rss' &&
          discovered.candidates.length > 1
        ) {
          cacheDiscoveredFeedPreview({
            requestedUrl: url,
            discovered,
            proxyBaseUrl: rawProxyBaseUrl,
            outboundHeaders,
            nowMs: previewNowMs,
          });

          return Response.json(
            {
              candidates: buildDiscoveredCandidateOptions(
                discovered.candidates,
                {
                  db,
                  excludeFeedId: params.id,
                },
              ),
            },
            { status: 200 },
          );
        }

        const discoveredRedirectedFromUrl =
          discovered.sourceType === 'rss'
            ? (discovered.candidates[0]?.redirectedFromUrl ?? null)
            : null;
        const duplicate = findExistingSubscribedFeedId(
          discovered.normalizedUrl,
          db,
          {
            excludeFeedId: params.id,
            redirectedFromUrl: discoveredRedirectedFromUrl,
          },
        );
        if (duplicate) {
          return Response.json(
            { error: 'Feed URL already exists', field: 'url' },
            { status: 409 },
          );
        }

        consumedPreviewUrls = [url, discovered.normalizedUrl];
        const validationInputUrl = url;
        url = discovered.normalizedUrl;
        resolvedUrlCrossedOrigin =
          !targetOriginAuthorized &&
          ((url !== validationInputUrl &&
            !isSameFeedAuthScope(url, validationInputUrl)) ||
            (originScopeUrl !== null &&
              !isSameFeedAuthScope(url, originScopeUrl)));
        validatedUrlResult = discovered.fetchResult;
        resolvedSourceType = discovered.sourceType;
        resolvedSourceMetadata = discovered.sourceMetadata;
        resolvedAutoEnabledProxy = discovered.autoEnabledProxy;
        if (
          url !== existing.url &&
          resolvedSourceType === 'rss' &&
          !discovered.usedHtmlDiscovery &&
          !validatedUrlResult.imageUrl
        ) {
          validatedUrlResult = await withFallbackIcon(validatedUrlResult, {
            feedUrl: url,
            proxyBaseUrl:
              resolvedAutoEnabledProxy || effectiveRequestedUseProxy
                ? proxyBaseUrl
                : undefined,
            userAgent: outboundHeaders.userAgent,
          });
        }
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

      const stripStaleUrlChangeMetadata = (rawMetadata: string): string => {
        let nextMeta = rawMetadata;
        if (extractPendingRedirectUrlFromMetadata(nextMeta) !== null) {
          nextMeta = clearPendingRedirectMetadata(nextMeta);
        }
        if (extractFaviconRetryAtFromMetadata(nextMeta) !== null) {
          nextMeta = clearFaviconRetryMetadata(nextMeta);
        }
        if (isBackfillExhaustedInMetadata(nextMeta)) {
          nextMeta = clearBackfillExhaustedMetadata(nextMeta);
        }
        return nextMeta;
      };
      const willChangeUrl = url !== existing.url;
      let wroteSourceMetadata = false;
      if (resolvedSourceType === 'reddit') {
        updates.push('source_metadata = ?');
        values.push(
          willChangeUrl
            ? stripStaleUrlChangeMetadata(resolvedSourceMetadata)
            : resolvedSourceMetadata,
        );
        wroteSourceMetadata = true;
      } else if (
        resolvedSourceType === 'web_scrape' &&
        nextWebScrapeMetadata !== null
      ) {
        updates.push('source_metadata = ?');
        values.push(
          willChangeUrl
            ? stripStaleUrlChangeMetadata(nextWebScrapeMetadata)
            : nextWebScrapeMetadata,
        );
        wroteSourceMetadata = true;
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
          crossesOrigin = !isSameFeedAuthScope(url, existing.url);
        } catch {
          crossesOrigin = true;
        }
        if (crossesOrigin && !carryStoredSecretsAcrossOrigins) {
          const feedCols = new Set(
            (
              db.prepare('PRAGMA table_info(feeds)').all() as Array<{
                name: string;
              }>
            ).map((col) => col.name),
          );
          if (
            feedCols.has('auth_username') &&
            body.auth_username === undefined &&
            !hadEmbeddedUrlCredentials &&
            !newPasswordExplicitlyProvided &&
            !shouldWriteAuthUsername
          ) {
            nextAuthUsername = '';
            shouldWriteAuthUsername = Boolean(existing.auth_username);
          }
          if (
            feedCols.has('auth_password') &&
            passwordUpdateMode === 'none' &&
            existing.auth_password
          ) {
            effectivePlainPassword = '';
            passwordUpdateMode = 'clear';
          }
          if (
            feedCols.has('cookie_header') &&
            cookieUpdateMode === 'none' &&
            existing.cookie_header
          ) {
            effectivePlainCookie = '';
            cookieUpdateMode = 'clear';
          }
          if (
            feedCols.has('custom_headers') &&
            customHeadersUpdateMode === 'none' &&
            existing.custom_headers
          ) {
            effectiveCustomHeaders = {};
            customHeadersUpdateMode = 'clear';
          }
        }
        const existingOriginUrl = existing.redirected_from_url
          ? normalizeFeedUrl(existing.redirected_from_url)
          : normalizeFeedUrl(existing.url);
        const nextRedirectedFromUrl =
          existingOriginUrl === url ? null : existingOriginUrl;
        if (!wroteSourceMetadata) {
          const existingMeta = existing.source_metadata ?? '{}';
          const cleanedMeta = stripStaleUrlChangeMetadata(existingMeta);
          if (cleanedMeta !== existingMeta) {
            updates.push('source_metadata = ?');
            values.push(cleanedMeta);
          }
        }
        updates.push(
          'url = ?',
          'etag = ?',
          'last_modified_header = ?',
          'next_page_url = NULL',
          'next_page_offset = 0',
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
          nextEnabled ? validatedUrlResult.etag || null : null,
          nextEnabled ? validatedUrlResult.lastModified || null : null,
          nextRedirectedFromUrl,
        );
      } else if (existing.poll_suspended_reason && nextEnabled) {
        // Confirming an interrupted redirect URL that now resolves back to the
        // current canonical URL clears suspension without treating an already
        // enabled feed as disabled.
        resumedSuspended = Boolean(existing.enabled);
      }
    }
  }

  if (resolvedUrlCrossedOrigin) {
    nextAuthUsername = '';
    shouldWriteAuthUsername = Boolean(
      existing.auth_username ||
      body.auth_username !== undefined ||
      hadEmbeddedUrlCredentials,
    );
    effectivePlainPassword = '';
    passwordUpdateMode =
      existing.auth_password ||
      body.auth_password !== undefined ||
      body.clear_auth_password !== undefined ||
      embeddedPassword.length > 0
        ? 'clear'
        : 'none';
    effectivePlainCookie = '';
    cookieUpdateMode =
      existing.cookie_header ||
      body.cookie_header !== undefined ||
      body.clear_cookie_header !== undefined
        ? 'clear'
        : 'none';
    effectiveCustomHeaders = {};
    customHeadersUpdateMode =
      existing.custom_headers ||
      body.custom_headers !== undefined ||
      body.clear_custom_headers !== undefined
        ? 'clear'
        : 'none';
  }

  if (shouldWriteAuthUsername) {
    authOrHeadersChanged ||=
      nextAuthUsername !== (existing.auth_username ?? '');
    updates.push('auth_username = ?');
    values.push(nextAuthUsername);
  }

  if (passwordUpdateMode === 'set') {
    authOrHeadersChanged = true;
    updates.push('auth_password = ?');
    values.push(protectFeedSecret(effectivePlainPassword));
  } else if (passwordUpdateMode === 'clear') {
    authOrHeadersChanged ||= Boolean(existing.auth_password);
    updates.push('auth_password = ?');
    values.push('');
  } else if (passwordUpdateMode === 'noop') {
    updates.push('auth_password = auth_password');
  }

  if (cookieUpdateMode === 'set') {
    authOrHeadersChanged = true;
    updates.push('cookie_header = ?');
    values.push(protectFeedSecret(effectivePlainCookie));
  } else if (cookieUpdateMode === 'clear') {
    authOrHeadersChanged ||= Boolean(existing.cookie_header);
    updates.push('cookie_header = ?');
    values.push('');
  } else if (cookieUpdateMode === 'noop') {
    updates.push('cookie_header = cookie_header');
  }

  if (customHeadersUpdateMode === 'set') {
    authOrHeadersChanged = true;
    updates.push('custom_headers = ?');
    values.push(protectFeedCustomHeaders(effectiveCustomHeaders));
  } else if (customHeadersUpdateMode === 'clear') {
    authOrHeadersChanged ||= Boolean(existing.custom_headers);
    updates.push('custom_headers = ?');
    values.push('');
  } else if (customHeadersUpdateMode === 'noop') {
    updates.push('custom_headers = custom_headers');
  }

  if (nextUseProxy !== undefined) {
    useProxyChanged = (nextUseProxy ? 1 : 0) !== existing.use_proxy;
    updates.push('use_proxy = ?');
    values.push(nextUseProxy ? 1 : 0);
  }

  const needsLiveTransportValidation =
    nextEnabled &&
    !urlChanged &&
    !validatedUrlResult &&
    (authOrHeadersChanged || useProxyChanged || resumedSuspended);

  if (needsLiveTransportValidation) {
    if (unreadableAfterPatchError) {
      return Response.json(
        { error: unreadableAfterPatchError, field: unreadableAfterPatchField },
        { status: 422 },
      );
    }
    let validatedExistingUrl: string;
    try {
      validatedExistingUrl = normalizeFeedUrl(
        validatePublicUrl(existing.url).href,
      );
    } catch {
      return Response.json(
        { error: 'Enter a public HTTP or HTTPS feed URL', field: 'url' },
        { status: 400 },
      );
    }
    const rawProxyBaseUrl = getConfiguredProxyBaseUrl();
    const requestedUseProxy =
      nextUseProxy !== undefined ? nextUseProxy : Boolean(existing.use_proxy);
    const hasTargetStoredCiphertext =
      !stripStoredSecretsForUrlScope &&
      ((Boolean(existing.auth_password) && passwordUpdateMode !== 'clear') ||
        (Boolean(existing.cookie_header) && cookieUpdateMode !== 'clear') ||
        (Boolean(existing.custom_headers) &&
          customHeadersUpdateMode !== 'clear'));
    const outboundHeaders = resolvePlainFeedOutboundHeaders({
      authUsername: nextAuthUsername,
      authPassword: effectivePlainPassword,
      cookieHeader: effectivePlainCookie,
      customHeaders: effectiveCustomHeaders,
      userAgent: nextUserAgent,
    });
    const blockProxyForStoredCredentials =
      outboundHeaders.hasSensitiveAuthHeaders || hasTargetStoredCiphertext;
    const proxyBaseUrl = blockProxyForStoredCredentials
      ? undefined
      : rawProxyBaseUrl;
    const effectiveRequestedUseProxy =
      requestedUseProxy && !blockProxyForStoredCredentials;

    const discovered = await discoverAndValidateFeedSource({
      url: validatedExistingUrl,
      ...(isWebScrapeFeed
        ? {
            sourceType: 'web_scrape' as const,
            webScrapeSelectors: nextWebScrapeSelectors,
          }
        : {}),
      proxyBaseUrl,
      requestedUseProxy: effectiveRequestedUseProxy,
      allowProxyFallback: false,
      discover: false,
      discoverFallbackIcon: false,
      authorizeCrossOriginRedirect: targetOriginAuthorized,
      ...(outboundHeaders.authorization
        ? { authorization: outboundHeaders.authorization }
        : {}),
      ...(outboundHeaders.cookie ? { cookie: outboundHeaders.cookie } : {}),
      ...(outboundHeaders.customHeaders
        ? { customHeaders: outboundHeaders.customHeaders }
        : {}),
      ...(outboundHeaders.userAgent
        ? { userAgent: outboundHeaders.userAgent }
        : {}),
    });
    if (!discovered.ok) {
      const secretValues = [
        effectivePlainPassword,
        effectivePlainCookie.trim(),
        ...Object.values(effectiveCustomHeaders).map((value) => value.trim()),
      ].filter(Boolean);
      return Response.json(
        {
          error: redactSecrets(
            redactUrlCredentials(discovered.error),
            secretValues,
          ),
          ...(discovered.fetchResult.httpStatus !== undefined
            ? { httpStatus: discovered.fetchResult.httpStatus }
            : {}),
        },
        { status: 422 },
      );
    }
  }

  const recoveredUnreadableSuspension =
    !unreadableAfterPatchError &&
    existing.poll_suspended_reason === CREDENTIALS_UNREADABLE_SUSPENDED_REASON;

  if (
    !urlChanged &&
    (reloadArticles ||
      webScrapeSelectorsChanged ||
      authOrHeadersChanged ||
      useProxyChanged ||
      recoveredUnreadableSuspension ||
      (fullTextEnabledNow &&
        (cssSelectorChanged ||
          removeSelectorChanged ||
          Boolean(nextCssSelector) ||
          Boolean(nextRemoveSelector))))
  ) {
    updates.push('etag = NULL', 'last_modified_header = NULL');
  }

  let pendingSourceMetadataUpdate =
    !urlChanged && webScrapeSelectorsChanged ? nextWebScrapeMetadata : null;
  const canRecoverWebScrapeSelectors =
    webScrapeSelectorsChanged &&
    !isRedirectSuspended &&
    existing.poll_suspended_reason !== 'gone_410';
  const canClearSuspensionWithoutUrlChange =
    !unreadableAfterPatchError &&
    (reEnabled ||
      resumedSuspended ||
      recoveredUnreadableSuspension ||
      (nextEnabled &&
        (authOrHeadersChanged ||
          useProxyChanged ||
          canRecoverWebScrapeSelectors) &&
        !isRedirectSuspended));
  const shouldSupersedeNonUrlFetch =
    nextEnabled &&
    !unreadableAfterPatchError &&
    (recoveredUnreadableSuspension ||
      (!isRedirectSuspended &&
        (useProxyChanged ||
          authOrHeadersChanged ||
          canRecoverWebScrapeSelectors)));

  if (!urlChanged && canClearSuspensionWithoutUrlChange) {
    const baseMeta = pendingSourceMetadataUpdate ?? existing.source_metadata;
    if (extractPendingRedirectUrlFromMetadata(baseMeta) !== null) {
      pendingSourceMetadataUpdate = clearPendingRedirectMetadata(baseMeta);
    }
    updates.push(
      'error_count = 0',
      'last_error = NULL',
      'poll_suspended_reason = NULL',
      'last_http_status = NULL',
      "last_fetch_status = CASE WHEN last_fetch_status = 'error' THEN 'never' ELSE last_fetch_status END",
    );
    if (authOrHeadersChanged || recoveredUnreadableSuspension) {
      updates.push('last_fetch_at = NULL');
    }
  }

  if (pendingSourceMetadataUpdate !== null) {
    updates.push('source_metadata = ?');
    values.push(pendingSourceMetadataUpdate);
  }

  if (updates.length === 0) {
    if (
      unreadableAfterPatchError &&
      parsedBodyUrl !== undefined &&
      nextEnabled &&
      isRedirectSuspended
    ) {
      return Response.json(
        { error: unreadableAfterPatchError, field: unreadableAfterPatchField },
        { status: 422 },
      );
    }
    if (
      Object.keys(body).length === 0 ||
      body.url !== undefined ||
      confirmRedirect
    ) {
      for (const previewUrl of consumedPreviewUrls) {
        deleteCachedFeedPreview(
          previewUrl,
          resolvedProxyBaseUrl,
          consumedAuthFingerprint,
        );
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
  const selectorBackfillWhenSummaryOnly =
    !nextFetchFullText &&
    ((cssSelectorChanged && Boolean(nextCssSelector)) ||
      (removeSelectorChanged &&
        (Boolean(nextCssSelector) || Boolean(nextRemoveSelector))));
  const shouldForceOverwriteBackfill =
    nextEnabled &&
    !disabledNow &&
    !fullTextDisabledNow &&
    (reloadArticles ||
      ((removeSelectorChanged || urlRewriteRulesChanged) &&
        nextFetchFullText) ||
      selectorBackfillWhenSummaryOnly);
  updates.push('updated_at = ?');
  values.push(now);
  values.push(params.id);

  const shouldClearCrawlTombstonesForAuth =
    authOrHeadersChanged ||
    recoveredUnreadableSuspension ||
    (targetOriginAuthorized &&
      existing.poll_suspended_reason === 'auth_redirect');

  let queuedCrawls = 0;
  let resumedJobsQueued = 0;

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
          cancelQueuedFeedFetchJobsForFeeds([params.id], now, db);
          cancelQueuedArticleWorkForFeeds([params.id], db);
        } else {
          if (urlChanged || shouldSupersedeNonUrlFetch) {
            cancelActiveFetchLogsForFeeds([params.id], now, db);
          }
          if (fullTextDisabledNow) {
            cancelQueuedCrawlWorkForFeeds([params.id], db);
          }
        }

        if (
          !disabledNow &&
          !fullTextDisabledNow &&
          (cssSelectorChanged ||
            removeSelectorChanged ||
            urlRewriteRulesChanged ||
            useProxyChanged ||
            authOrHeadersChanged ||
            recoveredUnreadableSuspension)
        ) {
          stampLegacyCrawlJobSettingsForFeed(
            params.id,
            {
              cssSelector: existing.css_selector,
              removeSelector: existing.remove_selector,
              urlRewriteRules: existing.url_rewrite_rules,
              useProxy: existing.use_proxy,
              authUsername: existing.auth_username,
              authPassword: existing.auth_password,
              cookieHeader: existing.cookie_header,
              customHeaders: existing.custom_headers,
              pollSuspendedReason: existing.poll_suspended_reason,
            },
            db,
          );
        }

        if (!disabledNow && shouldClearCrawlTombstonesForAuth) {
          clearFailedArticleCrawlTombstonesForFeed(params.id, {
            now,
            preserveCompleted: Boolean(
              authOrHeadersChanged || recoveredUnreadableSuspension,
            ),
            db,
          });
        }

        if (urlChanged || useProxyChanged || shouldSupersedeNonUrlFetch) {
          // Retry delays belong to the previous URL, proxy transport, credentials/headers, or scrape selectors.
          db.prepare(
            `UPDATE jobs
             SET status = 'completed',
                 result = CASE
                   WHEN json_valid(result) = 1 THEN json_set(result, '$.skipped', json('true'), '$.reason', 'superseded')
                   ELSE '{"skipped":true,"reason":"superseded"}'
                 END,
                 error_message = '',
                 completed_at = ?,
                 started_at = NULL,
                 scheduled_at = NULL
             WHERE type = ?
               AND status IN ('queued', 'processing')
               AND status = 'queued'
               AND CASE WHEN json_valid(payload) = 1
                        THEN json_extract(payload, '$.feedId') END = ?`,
          ).run(now, FEED_FETCH_JOB_TYPE, params.id);
          db.prepare(
            `UPDATE jobs
             SET result = CASE
                   WHEN json_valid(result) = 1 THEN json_set(result, '$.reason', 'superseded')
                   ELSE '{"reason":"superseded"}'
                 END
             WHERE type = ?
               AND status = 'failed'
               AND json_valid(payload) = 1
               AND json_extract(payload, '$.feedId') = ?
               AND COALESCE(
                     CASE WHEN json_valid(result) = 1
                          THEN CAST(json_extract(result, '$.retryAt') AS INTEGER) END,
                     0
                   ) > ?`,
          ).run(FEED_FETCH_JOB_TYPE, params.id, now);
        }

        if (urlChanged) {
          if (reEnabled && nextEnabled) {
            const resumed = reconcileResumedFeeds([params.id], {
              now,
              db,
              enqueueFetch: false,
            });
            resumedJobsQueued +=
              resumed.crawlJobsQueued +
              resumed.aiJobsQueued +
              resumed.fetchJobsQueued;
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
        } else if (!unreadableAfterPatchError) {
          if (reEnabled && nextEnabled) {
            const resumed = reconcileResumedFeeds([params.id], { now, db });
            resumedJobsQueued +=
              resumed.crawlJobsQueued +
              resumed.aiJobsQueued +
              resumed.fetchJobsQueued;
          } else if (
            canClearSuspensionWithoutUrlChange &&
            nextEnabled &&
            (!validatedUrlResult || validatedUrlResult.items.length === 0)
          ) {
            enqueueFeedFetch(params.id, {
              force: true,
              resetAttempts: true,
              ...(shouldSupersedeNonUrlFetch
                ? { supersedeProcessing: true }
                : {}),
              now,
            });
          }
          if (shouldForceOverwriteBackfill) {
            clearFailedArticleCrawlTombstonesForFeed(params.id, {
              now,
              force: reloadArticles,
              preserveCompleted: Boolean(
                authOrHeadersChanged || recoveredUnreadableSuspension,
              ),
              db,
            });
            queuedCrawls = enqueueFeedCrawlBackfill(params.id, { now, db });
          } else if (
            nextEnabled &&
            nextFetchFullText &&
            (fullTextEnabledNow ||
              cssSelectorChanged ||
              urlRewriteRulesChanged ||
              useProxyChanged ||
              authOrHeadersChanged ||
              recoveredUnreadableSuspension ||
              shouldClearCrawlTombstonesForAuth)
          ) {
            const unreadQueued = enqueueUnreadStubCrawlsForFeed(params.id, {
              now,
              clearTombstones: Boolean(
                fullTextEnabledNow ||
                cssSelectorChanged ||
                urlRewriteRulesChanged ||
                useProxyChanged ||
                authOrHeadersChanged ||
                recoveredUnreadableSuspension ||
                shouldClearCrawlTombstonesForAuth,
              ),
              reextractCrawledWithSelector: Boolean(
                cssSelectorChanged && nextCssSelector,
              ),
              reextractUnauthenticatedCrawls: Boolean(
                authOrHeadersChanged || recoveredUnreadableSuspension,
              ),
              db,
            });
            const retriedFailed =
              authOrHeadersChanged || recoveredUnreadableSuspension
                ? retryFailedArticleCrawlsForFeed(params.id, { now, db })
                : 0;
            queuedCrawls = unreadQueued + retriedFailed;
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
      nextEnabled &&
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
      clearFailedArticleCrawlTombstonesForFeed(params.id, {
        now,
        force: reloadArticles,
        preserveCompleted: Boolean(
          authOrHeadersChanged || recoveredUnreadableSuspension,
        ),
        db,
      });
      queuedCrawls = enqueueFeedCrawlBackfill(params.id, { now, db });
    } else if (
      urlChanged &&
      nextEnabled &&
      nextFetchFullText &&
      (fullTextEnabledNow ||
        cssSelectorChanged ||
        useProxyChanged ||
        shouldClearCrawlTombstonesForAuth)
    ) {
      queuedCrawls = enqueueUnreadStubCrawlsForFeed(params.id, {
        now,
        clearTombstones: Boolean(
          fullTextEnabledNow ||
          cssSelectorChanged ||
          useProxyChanged ||
          shouldClearCrawlTombstonesForAuth,
        ),
        reextractCrawledWithSelector: Boolean(
          cssSelectorChanged && nextCssSelector,
        ),
        db,
      });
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
    deleteCachedFeedPreview(
      previewUrl,
      resolvedProxyBaseUrl,
      consumedAuthFingerprint,
    );
  }

  const shouldWakeWebhookFeed =
    isWebhookFeed &&
    !unreadableAfterPatchError &&
    nextEnabled &&
    (resumedJobsQueued > 0 || queuedCrawls > 0);

  if (
    shouldWakeWebhookFeed ||
    (!isWebhookFeed &&
      !unreadableAfterPatchError &&
      (urlChanged ||
        useProxyChanged ||
        reEnabled ||
        authOrHeadersChanged ||
        recoveredUnreadableSuspension ||
        resumedSuspended ||
        canRecoverWebScrapeSelectors ||
        fullTextEnabledNow ||
        fullTextDisabledNow ||
        ((nextFetchFullText || Boolean(nextCssSelector)) &&
          cssSelectorChanged) ||
        (nextFetchFullText &&
          (removeSelectorChanged || urlRewriteRulesChanged)) ||
        shouldForceOverwriteBackfill ||
        queuedCrawls > 0) &&
      nextEnabled)
  ) {
    wakePoller();
  } else if (!isWebhookFeed && pollIntervalChanged && nextEnabled) {
    scheduleNextPoll();
  }
  const feed = readFeedWithCounts(params.id);
  return Response.json({
    feed,
    health: getFeedHealth(params.id),
    queuedCrawls,
  });
};

export const POST: RequestHandler = async ({
  params,
  request,
  locals,
  url,
}) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJsonObject(request);
  if (!body || body.action !== 'rotate_webhook_token') {
    return Response.json(
      { error: 'Invalid action', field: 'action' },
      { status: 400 },
    );
  }

  const db = getDb();
  const existing = db
    .prepare('SELECT id, url, source_type FROM feeds WHERE id = ?')
    .get(params.id) as
    { id: string; url: string; source_type: string | null } | undefined;
  if (!existing || isSavedPagesFeedRow(existing)) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }
  if (existing.source_type !== WEBHOOK_SOURCE_TYPE) {
    return Response.json(
      { error: 'Token rotation is only supported for webhook feeds' },
      { status: 400 },
    );
  }

  const { secret, tokenPrefix, tokenHash } = generateWebhookIngestToken();
  const now = Date.now();
  const result = db
    .prepare(
      `UPDATE feeds
       SET webhook_token_prefix = ?, webhook_token_hash = ?, updated_at = ?
       WHERE id = ? AND source_type = ?`,
    )
    .run(tokenPrefix, tokenHash, now, params.id, WEBHOOK_SOURCE_TYPE);

  if (result.changes === 0) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }

  const feed = readFeedWithCounts(params.id);
  const webhookPath = buildWebhookIngestPath(secret);
  const webhookUrl = buildWebhookIngestUrl(url.origin, secret);

  return new Response(
    JSON.stringify({
      feed,
      webhookToken: secret,
      webhookPath,
      webhookUrl,
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': PRIVATE_NO_STORE_CACHE_CONTROL,
        'Referrer-Policy': NO_REFERRER_POLICY,
      },
    },
  );
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
  if (!locals.sessionId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = getDb();
  let deletedArticleIds: string[] = [];
  const deleted = db
    .transaction(() => {
      const excludeSavedPages = excludeSavedPagesFeedSql(undefined, db);
      const existing = db
        .prepare(`SELECT id FROM feeds WHERE id = ? AND ${excludeSavedPages}`)
        .get(params.id) as { id: string } | undefined;
      if (!existing) {
        return 0;
      }
      deletedArticleIds = (
        db
          .prepare('SELECT id FROM articles WHERE feed_id = ?')
          .all(params.id) as Array<{ id: string }>
      ).map((row) => row.id);
      deleteJobsForFeeds([params.id], db);
      return db
        .prepare(`DELETE FROM feeds WHERE id = ? AND ${excludeSavedPages}`)
        .run(params.id).changes;
    })
    .immediate();
  if (deleted === 0) {
    return Response.json({ error: 'Feed not found' }, { status: 404 });
  }
  return Response.json({ success: true, deletedArticleIds });
};
