import { DOMParser } from 'linkedom';
import { validateCssSelector } from './archive';
import { getDb } from './db';
import { isRedditUrl, normalizeRedditUrl } from './sources/reddit';
import {
  extractFeedUrlCredentials,
  protectFeedSecret,
  redactUrlCredentials,
  validateFeedAuthPassword,
  validateFeedAuthUsername,
  validateFeedCookieHeader,
  validateFeedUserAgent,
} from './feed-auth';
import {
  cancelQueuedArticleWorkForFeeds,
  cancelQueuedCrawlWorkForFeeds,
  enqueueFeedFetch,
} from './feed/job-queue';
import {
  findExistingRedditFeedId,
  normalizeFeedUrl,
  parseRedditSourceMetadata,
  serializeRedditSourceMetadata,
} from './feed-management';
import { isArticleOpenMode } from '#lib/constants/article-open-modes.ts';
import { validatePublicUrl } from './network';
import { wakePoller } from './poller';
import crypto from 'node:crypto';

type OpmlExportFeedRow = {
  url: string;
  title: string | null;
  site_url: string | null;
  description: string | null;
  icon_url: string | null;
  category: string | null;
  source_type: string | null;
  source_metadata: string | null;
  enabled: number | null;
  use_proxy: number | null;
  fetch_full_text: number | null;
  css_selector: string | null;
  user_agent: string | null;
  open_mode: string | null;
  poll_interval_mins: number | null;
  custom_title: number | null;
};

type ExistingOpmlFeedRow = {
  id: string;
  url: string;
  title: string | null;
  custom_title: number | null;
  description: string | null;
  site_url: string | null;
  icon_url: string | null;
  category: string | null;
  enabled: number | null;
  use_proxy: number | null;
  fetch_full_text: number | null;
  css_selector: string | null;
  auth_username: string | null;
  auth_password: string | null;
  cookie_header: string | null;
  user_agent: string | null;
  open_mode: string | null;
  poll_interval_mins: number | null;
};

export { redactUrlCredentials };

function parseHttpXmlUrl(value: string): URL | null {
  if (!value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return url;
  } catch {
    return null;
  }
}

function sanitizeOpmlTitle(rawTitle: string | undefined): string {
  if (!rawTitle) return '';
  return parseHttpXmlUrl(rawTitle)
    ? redactUrlCredentials(rawTitle.trim())
    : rawTitle;
}

function renderOutlineAttributes(feed: OpmlExportFeedRow): string {
  const xmlUrl = redactUrlCredentials(getExportUrl(feed));
  const title = feed.title || xmlUrl;
  const exportTitle = parseHttpXmlUrl(title)
    ? redactUrlCredentials(title)
    : title;
  const attrs: string[] = [
    `text="${escapeXml(exportTitle)}"`,
    'type="rss"',
    `xmlUrl="${escapeXml(xmlUrl)}"`,
  ];
  if (feed.site_url) {
    const cleanSiteUrl = redactUrlCredentials(feed.site_url.trim());
    if (cleanSiteUrl) {
      attrs.push(`htmlUrl="${escapeXml(cleanSiteUrl)}"`);
    }
  }
  if (feed.description) {
    attrs.push(`description="${escapeXml(feed.description)}"`);
  }
  if (feed.icon_url && safeHttpUrl(feed.icon_url)) {
    attrs.push(`fmmIconUrl="${escapeXml(feed.icon_url.trim())}"`);
  }
  if (feed.enabled !== undefined && feed.enabled !== null) {
    attrs.push(`fmmEnabled="${Number(feed.enabled) ? 'true' : 'false'}"`);
  }
  if (feed.use_proxy !== undefined && feed.use_proxy !== null) {
    attrs.push(`fmmUseProxy="${Number(feed.use_proxy) ? 'true' : 'false'}"`);
  }
  if (feed.fetch_full_text !== undefined && feed.fetch_full_text !== null) {
    const fullTextEnabled = Boolean(Number(feed.fetch_full_text));
    attrs.push(`fmmFetchFullText="${fullTextEnabled ? 'true' : 'false'}"`);
    if (fullTextEnabled) {
      attrs.push('crawler="true"');
    }
  }
  if (feed.css_selector && feed.css_selector.trim()) {
    attrs.push(`fmmCssSelector="${escapeXml(feed.css_selector.trim())}"`);
  }
  if (feed.user_agent && feed.user_agent.trim()) {
    attrs.push(`fmmUserAgent="${escapeXml(feed.user_agent.trim())}"`);
  }
  if (feed.open_mode && isArticleOpenMode(feed.open_mode)) {
    attrs.push(`fmmOpenMode="${escapeXml(feed.open_mode)}"`);
  }
  if (
    feed.poll_interval_mins !== undefined &&
    feed.poll_interval_mins !== null
  ) {
    attrs.push(`fmmPollIntervalMins="${Number(feed.poll_interval_mins)}"`);
  }
  if (feed.custom_title !== undefined && feed.custom_title !== null) {
    attrs.push(
      `fmmCustomTitle="${Number(feed.custom_title) ? 'true' : 'false'}"`,
    );
  }
  return attrs.join(' ');
}

export function exportOpml(): string {
  const db = getDb();
  const feeds = db
    .prepare(
      `SELECT url, title, site_url, description, icon_url, category, source_type,
              source_metadata, enabled, use_proxy, fetch_full_text,
              css_selector, user_agent, open_mode, poll_interval_mins, custom_title
       FROM feeds
       ORDER BY category COLLATE NOCASE, title COLLATE NOCASE`,
    )
    .all() as OpmlExportFeedRow[];

  let xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0">
<head><title>Feed Me Maybe Export</title></head>
<body>\n`;

  const categorized = new Map<string, OpmlExportFeedRow[]>();
  const uncategorized: OpmlExportFeedRow[] = [];

  for (const feed of feeds) {
    if (feed.category) {
      let catFeeds = categorized.get(feed.category);
      if (!catFeeds) {
        catFeeds = [];
        categorized.set(feed.category, catFeeds);
      }
      catFeeds.push(feed);
    } else {
      uncategorized.push(feed);
    }
  }

  // Export categorized feeds in groups
  for (const [cat, catFeeds] of categorized) {
    xml += `  <outline text="${escapeXml(cat)}">\n`;
    for (const feed of catFeeds) {
      xml += `    <outline ${renderOutlineAttributes(feed)}/>\n`;
    }
    xml += `  </outline>\n`;
  }

  // Export uncategorized feeds
  for (const feed of uncategorized) {
    xml += `  <outline ${renderOutlineAttributes(feed)}/>\n`;
  }

  xml += '</body>\n</opml>';
  return xml;
}

export interface OpmlOutline {
  text?: string;
  xmlUrl?: string;
  htmlUrl?: string;
  description?: string;
  type?: string;
  category?: string;
  fmmIconUrl?: string;
  fmmUseProxy?: string;
  fmmFetchFullText?: string;
  fmmCssSelector?: string;
  fmmRemoveSelector?: string;
  fmmUserAgent?: string;
  frssUserAgent?: string;
  frssCookie?: string;
  crawler?: string;
  scraperRules?: string;
  rewriteRules?: string;
  fmmOpenMode?: string;
  fmmEnabled?: string;
  fmmPollIntervalMins?: string;
  fmmCustomTitle?: string;
}

export function parseOpml(xml: string): OpmlOutline[] {
  const outlines: OpmlOutline[] = [];
  const document = new DOMParser().parseFromString(xml, 'text/xml');

  function getAttr(element: Element, name: string): string | undefined {
    for (const attribute of Array.from(element.attributes)) {
      if (attribute.name.toLowerCase() === name.toLowerCase()) {
        return attribute.value;
      }
    }
    return undefined;
  }

  function visit(element: Element, inheritedCategory = ''): void {
    for (const child of Array.from(element.children)) {
      if (child.localName.toLowerCase() !== 'outline') {
        visit(child, inheritedCategory);
        continue;
      }

      const xmlUrl = getAttr(child, 'xmlUrl');
      const text = getAttr(child, 'text') || getAttr(child, 'title');
      const category = getAttr(child, 'category') || inheritedCategory;
      if (xmlUrl) {
        const description = getAttr(child, 'description');
        const fmmIconUrl = getAttr(child, 'fmmIconUrl');
        const fmmUseProxy = getAttr(child, 'fmmUseProxy');
        const fmmFetchFullText = getAttr(child, 'fmmFetchFullText');
        const fmmCssSelector = getAttr(child, 'fmmCssSelector');
        const fmmRemoveSelector = getAttr(child, 'fmmRemoveSelector');
        const fmmUserAgent = getAttr(child, 'fmmUserAgent');
        const frssUserAgent =
          getAttr(child, 'frss:CURLOPT_USERAGENT') ??
          getAttr(child, 'CURLOPT_USERAGENT');
        const frssCookie =
          getAttr(child, 'frss:CURLOPT_COOKIE') ??
          getAttr(child, 'CURLOPT_COOKIE');
        const crawler = getAttr(child, 'crawler');
        const scraperRules =
          getAttr(child, 'scraper_rules') ?? getAttr(child, 'scraperRules');
        const rewriteRules =
          getAttr(child, 'rewrite_rules') ?? getAttr(child, 'rewriteRules');
        const fmmOpenMode = getAttr(child, 'fmmOpenMode');
        const fmmEnabled = getAttr(child, 'fmmEnabled');
        const fmmPollIntervalMins = getAttr(child, 'fmmPollIntervalMins');
        const fmmCustomTitle = getAttr(child, 'fmmCustomTitle');
        outlines.push({
          text,
          xmlUrl,
          htmlUrl: getAttr(child, 'htmlUrl'),
          type: getAttr(child, 'type'),
          category,
          ...(description !== undefined ? { description } : {}),
          ...(fmmIconUrl !== undefined ? { fmmIconUrl } : {}),
          ...(fmmUseProxy !== undefined ? { fmmUseProxy } : {}),
          ...(fmmFetchFullText !== undefined ? { fmmFetchFullText } : {}),
          ...(fmmCssSelector !== undefined ? { fmmCssSelector } : {}),
          ...(fmmRemoveSelector !== undefined ? { fmmRemoveSelector } : {}),
          ...(fmmUserAgent !== undefined ? { fmmUserAgent } : {}),
          ...(frssUserAgent !== undefined ? { frssUserAgent } : {}),
          ...(frssCookie !== undefined ? { frssCookie } : {}),
          ...(crawler !== undefined ? { crawler } : {}),
          ...(scraperRules !== undefined ? { scraperRules } : {}),
          ...(rewriteRules !== undefined ? { rewriteRules } : {}),
          ...(fmmOpenMode !== undefined ? { fmmOpenMode } : {}),
          ...(fmmEnabled !== undefined ? { fmmEnabled } : {}),
          ...(fmmPollIntervalMins !== undefined ? { fmmPollIntervalMins } : {}),
          ...(fmmCustomTitle !== undefined ? { fmmCustomTitle } : {}),
        });
      }

      visit(child, text || inheritedCategory);
    }
  }

  visit(document as unknown as Element);

  return outlines;
}

function parseOpmlBoolean(
  value: string | undefined,
  defaultValue: boolean,
): number {
  if (value === undefined) return defaultValue ? 1 : 0;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return 1;
  if (normalized === 'false' || normalized === '0') return 0;
  return defaultValue ? 1 : 0;
}

function parseOpmlPollInterval(value: string | undefined): number | null {
  if (value === undefined || !value.trim()) return null;
  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1440) return null;
  return parsed;
}

export function parseMinifluxRemoveSelector(
  rewriteRules: string | undefined,
): string {
  if (!rewriteRules || !rewriteRules.trim()) return '';
  const selectors: string[] = [];
  let i = 0;
  const n = rewriteRules.length;

  while (i < n) {
    const ch = rewriteRules[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < n && rewriteRules[i] !== quote) {
        if (rewriteRules[i] === '\\') i += 1;
        i += 1;
      }
      i += 1;
      continue;
    }

    const match = rewriteRules
      .slice(i)
      .match(/^(?<![A-Za-z0-9_-])remove\s*\(/i);
    const prevChar = i > 0 ? rewriteRules[i - 1] : '';
    if (match && !/[A-Za-z0-9_-]/.test(prevChar)) {
      let j = i + match[0].length;
      while (j < n && /\s/.test(rewriteRules[j])) j += 1;
      if (j < n && (rewriteRules[j] === '"' || rewriteRules[j] === "'")) {
        const quote = rewriteRules[j];
        j += 1;
        let arg = '';
        while (j < n && rewriteRules[j] !== quote) {
          if (rewriteRules[j] === '\\' && j + 1 < n) {
            j += 1;
          }
          arg += rewriteRules[j];
          j += 1;
        }
        if (j < n && rewriteRules[j] === quote) {
          j += 1;
          while (j < n && /\s/.test(rewriteRules[j])) j += 1;
          if (j < n && rewriteRules[j] === ')') {
            const validated = validateCssSelector(arg);
            if (validated.valid && validated.normalized) {
              selectors.push(validated.normalized);
            }
            i = j + 1;
            continue;
          }
        }
      } else {
        let depth = 1;
        let arg = '';
        while (j < n && depth > 0) {
          if (rewriteRules[j] === '(') depth += 1;
          else if (rewriteRules[j] === ')') {
            depth -= 1;
            if (depth === 0) break;
          }
          arg += rewriteRules[j];
          j += 1;
        }
        if (depth === 0) {
          const validated = validateCssSelector(arg);
          if (validated.valid && validated.normalized) {
            selectors.push(validated.normalized);
          }
          i = j + 1;
          continue;
        }
      }
    }

    i += 1;
  }

  if (selectors.length === 0) return '';
  const combined = validateCssSelector(selectors.join(', '));
  return combined.valid ? combined.normalized : '';
}

function resolveUpdatedHttpUrl(
  rawValue: string | undefined,
  existingUrl: string,
): string {
  if (rawValue === undefined) return existingUrl;
  const trimmed = rawValue.trim();
  if (!trimmed) return '';
  const safe = safeHttpUrl(trimmed);
  if (!safe) return existingUrl;
  return trimmed === existingUrl ? existingUrl : safe;
}

export function importOpml(xml: string): {
  imported: number;
  errors: string[];
} {
  const db = getDb();
  const outlines = parseOpml(xml);
  const changedFeedIds = new Set<string>();
  let shouldWakePoller = false;
  const errors: string[] = [];
  const importTx = db.transaction(() => {
    for (const outline of outlines) {
      if (!outline.xmlUrl) continue;
      try {
        const outcome = db.transaction(() => {
          const extractedCredentials = extractFeedUrlCredentials(
            outline.xmlUrl!,
          );
          const safeUrl = safeHttpUrl(extractedCredentials.cleanUrl);
          if (!safeUrl) throw new Error('Feed URL must use http or https');
          const feedUrl = normalizeFeedUrl(validatePublicUrl(safeUrl).href);

          const usernameValidation = validateFeedAuthUsername(
            extractedCredentials.username,
          );
          if (!usernameValidation.valid) {
            throw new Error(usernameValidation.error);
          }
          const passwordValidation = validateFeedAuthPassword(
            extractedCredentials.password,
          );
          if (!passwordValidation.valid) {
            throw new Error(passwordValidation.error);
          }

          const rawUserAgent = outline.fmmUserAgent ?? outline.frssUserAgent;
          const validatedUserAgent =
            rawUserAgent !== undefined
              ? validateFeedUserAgent(rawUserAgent)
              : null;
          const validatedCookie =
            outline.frssCookie !== undefined
              ? validateFeedCookieHeader(outline.frssCookie)
              : null;

          const redditSource = isRedditUrl(feedUrl)
            ? normalizeRedditUrl(feedUrl)
            : null;
          const storedUrl = redditSource?.normalizedUrl || feedUrl;
          const existingId = redditSource
            ? findExistingRedditFeedId(storedUrl, db)
            : ((
                db
                  .prepare('SELECT id FROM feeds WHERE url = ?')
                  .get(storedUrl) as { id: string } | undefined
              )?.id ?? null);

          const now = Date.now();
          if (existingId) {
            const existing = db
              .prepare(
                `SELECT id, url, title, custom_title, description, site_url, icon_url,
                        category, enabled, use_proxy, fetch_full_text, css_selector,
                        auth_username, auth_password, cookie_header, user_agent,
                        open_mode, poll_interval_mins
                 FROM feeds
                 WHERE id = ?`,
              )
              .get(existingId) as ExistingOpmlFeedRow | undefined;
            if (!existing) {
              return { feedId: null, wakePoller: false };
            }

            const isFullFmmOutline =
              outline.fmmEnabled !== undefined &&
              outline.fmmUseProxy !== undefined &&
              outline.fmmFetchFullText !== undefined &&
              outline.fmmCustomTitle !== undefined;

            const existingTitle = existing.title ?? '';
            const existingCustomTitle = existing.custom_title ? 1 : 0;
            let nextCustomTitle = existingCustomTitle;
            let nextTitle = existingTitle;

            const sanitizedOutlineText = sanitizeOpmlTitle(outline.text);
            if (outline.fmmCustomTitle !== undefined) {
              nextCustomTitle =
                parseOpmlBoolean(outline.fmmCustomTitle, false) &&
                Boolean(sanitizedOutlineText.trim())
                  ? 1
                  : 0;
              if (
                sanitizedOutlineText &&
                !(
                  existingTitle === '' &&
                  (outline.text === outline.xmlUrl ||
                    sanitizedOutlineText === extractedCredentials.cleanUrl) &&
                  !nextCustomTitle
                )
              ) {
                nextTitle = sanitizedOutlineText;
              }
            } else if (!existingCustomTitle) {
              nextCustomTitle = 0;
              if (
                sanitizedOutlineText &&
                !(
                  existingTitle === '' &&
                  (outline.text === outline.xmlUrl ||
                    sanitizedOutlineText === extractedCredentials.cleanUrl)
                )
              ) {
                nextTitle = sanitizedOutlineText;
              }
            }

            const existingDescription = existing.description ?? '';
            const nextDescription =
              outline.description !== undefined
                ? outline.description
                : existingDescription;

            const existingSiteUrl = existing.site_url ?? '';
            const nextSiteUrl = resolveUpdatedHttpUrl(
              outline.htmlUrl,
              existingSiteUrl,
            );

            const existingIconUrl = existing.icon_url ?? '';
            const nextIconUrl = resolveUpdatedHttpUrl(
              outline.fmmIconUrl,
              existingIconUrl,
            );

            const existingCategory = existing.category ?? '';
            const nextCategory = outline.category || '';

            const existingEnabled = existing.enabled ? 1 : 0;
            const nextEnabled =
              outline.fmmEnabled !== undefined
                ? parseOpmlBoolean(outline.fmmEnabled, Boolean(existingEnabled))
                : existingEnabled;

            const existingUseProxy = existing.use_proxy ? 1 : 0;
            const nextUseProxy =
              outline.fmmUseProxy !== undefined
                ? parseOpmlBoolean(
                    outline.fmmUseProxy,
                    Boolean(existingUseProxy),
                  )
                : existingUseProxy;

            const existingFetchFullText = existing.fetch_full_text ? 1 : 0;
            const nextFetchFullText =
              outline.fmmFetchFullText !== undefined
                ? parseOpmlBoolean(
                    outline.fmmFetchFullText,
                    Boolean(existingFetchFullText),
                  )
                : outline.crawler !== undefined
                  ? parseOpmlBoolean(
                      outline.crawler,
                      Boolean(existingFetchFullText),
                    )
                  : existingFetchFullText;

            const existingCssSelector = existing.css_selector ?? '';
            const rawCssSelector =
              outline.fmmCssSelector ?? outline.scraperRules;
            let nextCssSelector = existingCssSelector;
            if (rawCssSelector !== undefined) {
              if (!rawCssSelector.trim()) {
                nextCssSelector = '';
              } else {
                const validated = validateCssSelector(rawCssSelector);
                if (validated.valid) {
                  nextCssSelector = validated.normalized;
                }
              }
            } else if (isFullFmmOutline) {
              nextCssSelector = '';
            }

            const existingUserAgent = existing.user_agent ?? '';
            let nextUserAgent = existingUserAgent;
            if (rawUserAgent !== undefined) {
              if (!rawUserAgent.trim()) {
                nextUserAgent = '';
              } else if (validatedUserAgent && validatedUserAgent.valid) {
                nextUserAgent = validatedUserAgent.value;
              }
            } else if (isFullFmmOutline) {
              nextUserAgent = '';
            }

            const existingAuthUsername = existing.auth_username ?? '';
            const nextAuthUsername = extractedCredentials.hadEmbeddedCredentials
              ? usernameValidation.value
              : existingAuthUsername;

            const existingOpenMode = existing.open_mode ?? null;
            let nextOpenMode = existingOpenMode;
            if (outline.fmmOpenMode !== undefined) {
              const trimmedMode = outline.fmmOpenMode.trim();
              if (!trimmedMode) {
                nextOpenMode = null;
              } else if (isArticleOpenMode(trimmedMode)) {
                nextOpenMode = trimmedMode;
              }
            } else if (isFullFmmOutline) {
              nextOpenMode = null;
            }

            const existingPollIntervalMins =
              existing.poll_interval_mins ?? null;
            let nextPollIntervalMins = existingPollIntervalMins;
            if (outline.fmmPollIntervalMins !== undefined) {
              if (!outline.fmmPollIntervalMins.trim()) {
                nextPollIntervalMins = null;
              } else {
                const parsedInterval = parseOpmlPollInterval(
                  outline.fmmPollIntervalMins,
                );
                if (parsedInterval !== null) {
                  nextPollIntervalMins = parsedInterval;
                }
              }
            } else if (isFullFmmOutline) {
              nextPollIntervalMins = null;
            }

            const updates: string[] = [];
            const values: Array<string | number | null> = [];

            if (nextTitle !== existingTitle) {
              updates.push('title = ?');
              values.push(nextTitle);
            }
            if (nextCustomTitle !== existingCustomTitle) {
              updates.push('custom_title = ?');
              values.push(nextCustomTitle);
            }
            if (nextDescription !== existingDescription) {
              updates.push('description = ?');
              values.push(nextDescription);
            }
            if (nextSiteUrl !== existingSiteUrl) {
              updates.push('site_url = ?');
              values.push(nextSiteUrl);
            }
            if (nextIconUrl !== existingIconUrl) {
              updates.push('icon_url = ?');
              values.push(nextIconUrl);
            }
            if (nextCategory !== existingCategory) {
              updates.push('category = ?');
              values.push(nextCategory);
            }
            if (nextEnabled !== existingEnabled) {
              updates.push('enabled = ?');
              values.push(nextEnabled);
            }
            if (nextUseProxy !== existingUseProxy) {
              updates.push('use_proxy = ?');
              values.push(nextUseProxy);
            }
            if (nextFetchFullText !== existingFetchFullText) {
              updates.push('fetch_full_text = ?');
              values.push(nextFetchFullText);
            }
            if (nextCssSelector !== existingCssSelector) {
              updates.push('css_selector = ?');
              values.push(nextCssSelector);
            }
            let authOrHeadersChanged = false;
            if (nextAuthUsername !== existingAuthUsername) {
              authOrHeadersChanged = true;
              updates.push('auth_username = ?');
              values.push(nextAuthUsername);
            }
            if (
              extractedCredentials.hadEmbeddedCredentials &&
              passwordValidation.value
            ) {
              authOrHeadersChanged = true;
              updates.push('auth_password = ?');
              values.push(protectFeedSecret(passwordValidation.value));
            }
            if (
              validatedCookie &&
              validatedCookie.valid &&
              validatedCookie.value
            ) {
              authOrHeadersChanged = true;
              updates.push('cookie_header = ?');
              values.push(protectFeedSecret(validatedCookie.value));
            }
            if (nextUserAgent !== existingUserAgent) {
              authOrHeadersChanged = true;
              updates.push('user_agent = ?');
              values.push(nextUserAgent);
            }
            if (nextOpenMode !== existingOpenMode) {
              updates.push('open_mode = ?');
              values.push(nextOpenMode);
            }
            if (nextPollIntervalMins !== existingPollIntervalMins) {
              updates.push('poll_interval_mins = ?');
              values.push(nextPollIntervalMins);
            }

            if (updates.length === 0) {
              return { feedId: null, wakePoller: false };
            }

            const reEnabled = !existingEnabled && Boolean(nextEnabled);
            const disabledNow = Boolean(existingEnabled) && !nextEnabled;
            const useProxyChanged = nextUseProxy !== existingUseProxy;
            const fullTextDisabledNow =
              Boolean(existingFetchFullText) && !nextFetchFullText;

            if (useProxyChanged || reEnabled || authOrHeadersChanged) {
              updates.push(
                'error_count = 0',
                'last_error = NULL',
                "last_fetch_status = CASE WHEN last_fetch_status = 'error' THEN 'never' ELSE last_fetch_status END",
              );
            }

            updates.push('updated_at = ?');
            values.push(now, existing.id);

            const result = db
              .prepare(`UPDATE feeds SET ${updates.join(', ')} WHERE id = ?`)
              .run(...values);
            if (!result.changes) {
              return { feedId: null, wakePoller: false };
            }

            if (disabledNow) {
              cancelQueuedArticleWorkForFeeds([existing.id], db);
            } else if (fullTextDisabledNow) {
              cancelQueuedCrawlWorkForFeeds([existing.id], db);
            }

            const needsPollerWake =
              (useProxyChanged || reEnabled || authOrHeadersChanged) &&
              Boolean(nextEnabled);
            if (needsPollerWake) {
              enqueueFeedFetch(existing.id, { force: true, now });
            }

            return { feedId: existing.id, wakePoller: needsPollerWake };
          }

          const id = crypto.randomUUID();
          const enabled = parseOpmlBoolean(outline.fmmEnabled, true);
          const useProxy = parseOpmlBoolean(outline.fmmUseProxy, false);
          const fetchFullText =
            outline.fmmFetchFullText !== undefined
              ? parseOpmlBoolean(outline.fmmFetchFullText, false)
              : parseOpmlBoolean(outline.crawler, false);
          const rawCssSelector = outline.fmmCssSelector ?? outline.scraperRules;
          const validatedCssSelector =
            rawCssSelector !== undefined
              ? validateCssSelector(rawCssSelector)
              : null;
          const cssSelector =
            validatedCssSelector && validatedCssSelector.valid
              ? validatedCssSelector.normalized
              : '';
          const userAgent =
            validatedUserAgent && validatedUserAgent.valid
              ? validatedUserAgent.value
              : '';
          const cookieHeader =
            validatedCookie && validatedCookie.valid && validatedCookie.value
              ? protectFeedSecret(validatedCookie.value)
              : '';
          const authUsername = usernameValidation.value;
          const authPassword = passwordValidation.value
            ? protectFeedSecret(passwordValidation.value)
            : '';
          const sanitizedOutlineText = sanitizeOpmlTitle(outline.text);
          const customTitle =
            parseOpmlBoolean(outline.fmmCustomTitle, false) &&
            Boolean(sanitizedOutlineText.trim())
              ? 1
              : 0;
          const openMode =
            outline.fmmOpenMode && isArticleOpenMode(outline.fmmOpenMode)
              ? outline.fmmOpenMode
              : null;
          const pollIntervalMins = parseOpmlPollInterval(
            outline.fmmPollIntervalMins,
          );

          db.prepare(
            `INSERT INTO feeds (
              id, url, title, description, site_url, icon_url, category,
              source_type, source_metadata, enabled, use_proxy,
              fetch_full_text, css_selector,
              auth_username, auth_password, cookie_header, user_agent,
              open_mode, custom_title, poll_interval_mins, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            id,
            storedUrl,
            sanitizedOutlineText,
            outline.description || '',
            safeHttpUrl(outline.htmlUrl) || '',
            safeHttpUrl(outline.fmmIconUrl) || '',
            outline.category || '',
            redditSource ? 'reddit' : 'rss',
            redditSource
              ? serializeRedditSourceMetadata(redditSource, feedUrl)
              : '{}',
            enabled,
            useProxy,
            fetchFullText,
            cssSelector,
            authUsername,
            authPassword,
            cookieHeader,
            userAgent,
            openMode,
            customTitle,
            pollIntervalMins,
            now,
            now,
          );
          if (enabled) {
            enqueueFeedFetch(id, { now });
          }
          return { feedId: id, wakePoller: Boolean(enabled) };
        })();
        if (outcome.feedId) {
          changedFeedIds.add(outcome.feedId);
          if (outcome.wakePoller) shouldWakePoller = true;
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Unknown error';
        errors.push(
          `Error importing ${redactUrlCredentials(outline.xmlUrl)}: ${message}`,
        );
      }
    }
  });
  importTx();
  if (shouldWakePoller) wakePoller();

  return { imported: changedFeedIds.size, errors };
}

function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getExportUrl(
  feed: Pick<OpmlExportFeedRow, 'url' | 'source_type' | 'source_metadata'>,
): string {
  if (feed.source_type !== 'reddit' || !feed.source_metadata) return feed.url;
  return (
    parseRedditSourceMetadata(feed.source_metadata).originalUrl || feed.url
  );
}
