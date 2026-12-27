import { wakePoller } from '#lib/server/poller.ts';
import type { PageServerLoad, Actions } from './$types';
import { getDb } from '#lib/server/db/index.ts';
import { fail } from '@sveltejs/kit';
import { isArticleOpenMode } from '#lib/constants/article-open-modes.ts';
import { isArticleSort, isFeedFilter } from '#lib/constants/article-sort.ts';
import { isJevConfigured, isSubqConfigured } from '#lib/server/ai/jev.ts';
import { getGlobalFilterRules } from '#lib/server/feed/filter-rules.ts';
import { getRankingProvider } from '#lib/server/ranking-provider.ts';
import {
  getGlobalAutoMarkReadDays,
  getGlobalStreamDefaults,
  MAX_AUTO_MARK_READ_DAYS,
  MIN_AUTO_MARK_READ_DAYS,
} from '#lib/server/settings.ts';
import { getPublicSpeechConfig } from '#lib/server/speech.ts';

export const load: PageServerLoad = async ({ locals }) => {
  if (!locals.sessionId) return {};

  const db = getDb();
  const pollInterval = db
    .prepare("SELECT value FROM app_settings WHERE key = 'poll_interval_mins'")
    .get() as { value: string } | undefined;
  const openMode = db
    .prepare("SELECT value FROM app_settings WHERE key = 'article_open_mode'")
    .get() as { value: string } | undefined;
  const hideOnOpen = db
    .prepare("SELECT value FROM app_settings WHERE key = 'hide_on_open'")
    .get() as { value: string } | undefined;
  const markReadOnScroll = db
    .prepare("SELECT value FROM app_settings WHERE key = 'mark_read_on_scroll'")
    .get() as { value: string } | undefined;
  const streamDefaults = getGlobalStreamDefaults(db);
  const globalFilterRules = getGlobalFilterRules(db);
  const autoMarkReadDays = getGlobalAutoMarkReadDays(db);

  return {
    pollInterval: parseInt(pollInterval?.value || '15', 10),
    articleOpenMode: openMode?.value || 'app',
    hideOnOpen: hideOnOpen?.value === 'true',
    markReadOnScroll: markReadOnScroll?.value === 'true',
    autoMarkReadDays,
    defaultArticleSort: streamDefaults.defaultArticleSort,
    defaultFeedFilter: streamDefaults.defaultFeedFilter,
    globalBlockRules: globalFilterRules.blockRules,
    globalKeepRules: globalFilterRules.keepRules,
    globalMarkReadRules: globalFilterRules.markReadRules,
    globalAutoSaveRules: globalFilterRules.autoSaveRules,
    globalAutoTagRules: globalFilterRules.autoTagRules,
    speechConfig: getPublicSpeechConfig(),
    rankingProvider: getRankingProvider(),
    rankingProviderConfigured: {
      jev: isJevConfigured(),
      subq: isSubqConfigured(),
    },
  };
};

export const actions: Actions = {
  updatePolling: async ({ request, locals }) => {
    if (!locals.sessionId) return fail(401);

    const data = await request.formData();
    const interval = data.get('interval');

    const intervalValue = typeof interval === 'string' ? Number(interval) : NaN;

    if (
      !Number.isInteger(intervalValue) ||
      intervalValue < 1 ||
      intervalValue > 1440
    ) {
      return fail(400, {
        action: 'updatePolling',
        field: 'interval',
        error: 'Enter a whole number from 1 to 1440 minutes.',
      });
    }

    const db = getDb();
    db.prepare(
      "UPDATE app_settings SET value = ?, updated_at = ? WHERE key = 'poll_interval_mins'",
    ).run(String(intervalValue), Date.now());
    wakePoller();

    return { action: 'updatePolling', success: true };
  },
  updateArticleSettings: async ({ request, locals }) => {
    if (!locals.sessionId) return fail(401);

    const data = await request.formData();
    const openMode = data.get('openMode');
    const hideOnOpen = data.get('hideOnOpen') === 'on';
    const markReadOnScroll = data.get('markReadOnScroll') === 'on';
    const defaultArticleSort = data.get('defaultArticleSort');
    const defaultFeedFilter = data.get('defaultFeedFilter');
    const rawAutoMarkReadDays = data.get('autoMarkReadDays');

    if (!openMode || !isArticleOpenMode(openMode)) {
      return fail(400, {
        action: 'updateArticleSettings',
        field: 'openMode',
        error: 'Choose a valid article open mode.',
      });
    }

    if (
      defaultArticleSort !== null &&
      (typeof defaultArticleSort !== 'string' ||
        !isArticleSort(defaultArticleSort))
    ) {
      return fail(400, {
        action: 'updateArticleSettings',
        field: 'defaultArticleSort',
        error: 'Choose a valid default article sort.',
      });
    }

    if (
      defaultFeedFilter !== null &&
      (typeof defaultFeedFilter !== 'string' ||
        !isFeedFilter(defaultFeedFilter))
    ) {
      return fail(400, {
        action: 'updateArticleSettings',
        field: 'defaultFeedFilter',
        error: 'Choose a valid default feed filter.',
      });
    }

    let autoMarkReadDays: number | null = null;
    if (rawAutoMarkReadDays !== null) {
      if (
        typeof rawAutoMarkReadDays !== 'string' ||
        !/^\d+$/.test(rawAutoMarkReadDays.trim())
      ) {
        return fail(400, {
          action: 'updateArticleSettings',
          field: 'autoMarkReadDays',
          error: 'Enter a whole number from 0 to 365 days (0 to disable).',
        });
      }
      const parsedDays = Number(rawAutoMarkReadDays.trim());
      if (
        !Number.isInteger(parsedDays) ||
        parsedDays < MIN_AUTO_MARK_READ_DAYS ||
        parsedDays > MAX_AUTO_MARK_READ_DAYS
      ) {
        return fail(400, {
          action: 'updateArticleSettings',
          field: 'autoMarkReadDays',
          error: 'Enter a whole number from 0 to 365 days (0 to disable).',
        });
      }
      autoMarkReadDays = parsedDays;
    }

    const db = getDb();
    const now = Date.now();
    const upsertSetting = db.prepare(
      'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    );
    db.transaction(() => {
      upsertSetting.run('article_open_mode', String(openMode), now);
      upsertSetting.run('hide_on_open', hideOnOpen ? 'true' : 'false', now);
      upsertSetting.run(
        'mark_read_on_scroll',
        markReadOnScroll ? 'true' : 'false',
        now,
      );
      if (typeof defaultArticleSort === 'string') {
        upsertSetting.run('default_article_sort', defaultArticleSort, now);
      }
      if (typeof defaultFeedFilter === 'string') {
        upsertSetting.run('default_feed_filter', defaultFeedFilter, now);
      }
      if (autoMarkReadDays !== null) {
        upsertSetting.run('auto_mark_read_days', String(autoMarkReadDays), now);
      }
    }).immediate();

    return { action: 'updateArticleSettings', success: true };
  },
};
