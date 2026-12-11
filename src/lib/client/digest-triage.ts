import {
  EMPTY_DIGEST_INCLUSION_COUNTS,
  type DigestArticle,
  type DigestInclusionCounts,
  type WeeklyDigestResult as WeeklyDigest,
  type WeeklyDigestStory as DigestStory,
  type WeeklyDigestTheme as DigestTheme,
} from '#lib/digest-types.ts';
import type { OfflineArticle } from '#lib/offline/index.ts';
import { formatFeedTitle } from '#lib/client/digest.ts';
import type { TriageAction } from '#lib/client/triage.ts';

export type DigestActiveFeed = {
  feedId: string;
  title: string;
  count: number;
};

export type DigestStoryPlacement = {
  index: number;
  story: DigestStory;
};

export type DigestThemePlacement = {
  themeIndex: number;
  themeName: string;
  themeSummary: string;
  articleIndex: number;
  article: DigestArticle;
  prunedTheme: boolean;
};

export type DigestFeedDelta = {
  feedId: string;
  title: string;
  countDelta: number;
};

export type DigestCountDeltas = {
  totalArticles: number;
  eligibleArticles: number;
  deduplicatedArticles: number;
  read: number;
  unread: number;
  saved: number;
  hiddenRead: number;
};

export type DigestBriefingIdentity = {
  windowDays: number;
  category: string | null;
  feedId: string | null;
  signature: string;
  isHistorical: boolean;
  generatedAt: number;
};

export type DigestTriageUndoRecord = {
  articleId: string;
  action: TriageAction;
  removed: boolean;
  briefingIdentity: DigestBriefingIdentity;
  previousArticle: DigestArticle;
  allArticlesIndex: number;
  topStories: DigestStoryPlacement[];
  missedStories: DigestStoryPlacement[];
  topSignal: DigestStoryPlacement[];
  worthYourTime: DigestStoryPlacement[];
  whatChanged: DigestStoryPlacement[];
  themes: DigestThemePlacement[];
  feedDelta: DigestFeedDelta | null;
  countDeltas: DigestCountDeltas;
};

export function getDigestBriefingIdentity(
  digest: WeeklyDigest,
): DigestBriefingIdentity {
  return {
    windowDays: digest.windowDays,
    category: digest.category ?? null,
    feedId: digest.feedId ?? null,
    signature: digest.signature ?? '',
    isHistorical: Boolean(digest.isHistorical),
    generatedAt: digest.generatedAt,
  };
}

export function matchesDigestBriefingIdentity(
  digest: WeeklyDigest,
  identity: DigestBriefingIdentity,
): boolean {
  const current = getDigestBriefingIdentity(digest);
  return (
    current.windowDays === identity.windowDays &&
    current.category === identity.category &&
    current.feedId === identity.feedId &&
    current.signature === identity.signature &&
    current.isHistorical === identity.isHistorical &&
    current.generatedAt === identity.generatedAt
  );
}

export type DigestTriageResult = {
  digest: WeeklyDigest;
  undo: DigestTriageUndoRecord | null;
};

function isTrue(value: unknown): boolean {
  return Boolean(value);
}

function normalizeThemeKey(name: string): string {
  return name.replace(/\s+/g, ' ').trim().toLowerCase();
}

function cloneArticle(article: DigestArticle): DigestArticle {
  return { ...article };
}

function cloneStory(story: DigestStory): DigestStory {
  return {
    ...story,
    article: cloneArticle(story.article),
    relatedArticleIds: Array.isArray(story.relatedArticleIds)
      ? [...story.relatedArticleIds]
      : [],
  };
}

function compareActiveFeeds(a: DigestActiveFeed, b: DigestActiveFeed): number {
  return (
    b.count - a.count ||
    a.title.localeCompare(b.title) ||
    a.feedId.localeCompare(b.feedId)
  );
}

export function isBoundedDigest(digest: WeeklyDigest): boolean {
  const retained = digest.allArticles.length;
  const eligible =
    digest.inclusionCounts?.eligibleArticles ?? digest.totalArticles;
  return digest.totalArticles > retained || eligible > retained;
}

export function findDigestArticle(
  state: WeeklyDigest,
  articleId: string,
): DigestArticle | null {
  const fromAll = state.allArticles.find((item) => item.id === articleId);
  if (fromAll) return fromAll;
  for (const story of [
    ...(state.briefing?.topSignal || []),
    ...(state.briefing?.worthYourTime || []),
    ...(state.briefing?.whatChanged || []),
    ...(state.topStories || []),
    ...(state.missedStories || []),
  ]) {
    if (story.article.id === articleId) return story.article;
  }
  for (const theme of state.themes || []) {
    const found = theme.articles.find((item) => item.id === articleId);
    if (found) return found;
  }
  return null;
}

export function deriveDigestActiveFeeds(
  articles: readonly DigestArticle[],
  existingFeeds: readonly DigestActiveFeed[] = [],
  fallbackTitleByFeedId?: Record<string, string>,
): DigestActiveFeed[] {
  const titlesByFeed: Record<string, string> = Object.create(null);
  for (const feed of existingFeeds) {
    if (feed.feedId && feed.title?.trim()) {
      titlesByFeed[feed.feedId] = formatFeedTitle(feed.title, 'Unknown Feed');
    }
  }
  if (fallbackTitleByFeedId) {
    for (const feedId of Object.keys(fallbackTitleByFeedId)) {
      if (!titlesByFeed[feedId] && fallbackTitleByFeedId[feedId]?.trim()) {
        titlesByFeed[feedId] = formatFeedTitle(
          fallbackTitleByFeedId[feedId],
          'Unknown Feed',
        );
      }
    }
  }

  const countsByFeed: Record<string, number> = Object.create(null);
  for (const article of articles) {
    if (!article.feed_id) continue;
    countsByFeed[article.feed_id] = (countsByFeed[article.feed_id] || 0) + 1;
    if (!titlesByFeed[article.feed_id] && article.feed_title?.trim()) {
      titlesByFeed[article.feed_id] = formatFeedTitle(
        article.feed_title,
        'Unknown Feed',
      );
    }
  }

  return Object.keys(countsByFeed)
    .map((feedId) => ({
      feedId,
      title: titlesByFeed[feedId] || 'Unknown Feed',
      count: countsByFeed[feedId],
    }))
    .sort(compareActiveFeeds);
}

function applyFeedDelta(
  activeFeeds: readonly DigestActiveFeed[],
  totalFeeds: number,
  feedId: string,
  title: string,
  delta: number,
): { activeFeeds: DigestActiveFeed[]; totalFeeds: number } {
  if (!feedId || delta === 0) {
    return {
      activeFeeds: activeFeeds.map((feed) => ({ ...feed })),
      totalFeeds,
    };
  }

  let matched = false;
  let nextTotalFeeds = totalFeeds;
  const nextFeeds: DigestActiveFeed[] = [];

  for (const feed of activeFeeds) {
    if (feed.feedId !== feedId) {
      nextFeeds.push({ ...feed });
      continue;
    }
    matched = true;
    const nextCount = feed.count + delta;
    if (nextCount > 0) {
      nextFeeds.push({
        ...feed,
        count: nextCount,
      });
    } else {
      nextTotalFeeds = Math.max(0, nextTotalFeeds - 1);
    }
  }

  if (!matched && delta > 0) {
    nextFeeds.push({
      feedId,
      title: formatFeedTitle(title, 'Unknown Feed'),
      count: delta,
    });
    nextTotalFeeds += 1;
  }

  nextFeeds.sort(compareActiveFeeds);
  return {
    activeFeeds: nextFeeds,
    totalFeeds: nextTotalFeeds,
  };
}

function countArticles(articles: readonly DigestArticle[]): {
  read: number;
  unread: number;
  saved: number;
  hiddenRead: number;
} {
  let read = 0;
  let unread = 0;
  let saved = 0;
  let hiddenRead = 0;
  for (const item of articles) {
    if (isTrue(item.read)) {
      read += 1;
      if (isTrue(item.hidden)) hiddenRead += 1;
    } else {
      unread += 1;
    }
    if (isTrue(item.saved)) saved += 1;
  }
  return { read, unread, saved, hiddenRead };
}

export function patchDigestArticleForAction(
  article: DigestArticle,
  action: TriageAction,
): DigestArticle {
  if (action === 'save' || action === 'unsave') {
    return { ...article, saved: action === 'save' ? 1 : 0 };
  }
  if (action === 'read' || action === 'unread') {
    return { ...article, read: action === 'read' ? 1 : 0 };
  }
  if (action === 'thumbs_up' || action === 'unthumbs_up') {
    return {
      ...article,
      thumbs_up: action === 'thumbs_up' ? 1 : 0,
      thumbs_down: 0,
    };
  }
  return article;
}

function revertDigestArticleForAction(
  article: DigestArticle,
  previousArticle: DigestArticle,
  action: TriageAction,
): DigestArticle {
  if (action === 'save' || action === 'unsave') {
    return { ...article, saved: previousArticle.saved };
  }
  if (action === 'read' || action === 'unread') {
    return { ...article, read: previousArticle.read };
  }
  if (action === 'thumbs_up' || action === 'unthumbs_up') {
    return {
      ...article,
      thumbs_up: previousArticle.thumbs_up,
      thumbs_down: previousArticle.thumbs_down,
    };
  }
  return { ...article };
}

function collectStoryPlacements(
  stories: readonly DigestStory[] | undefined,
  articleId: string,
): DigestStoryPlacement[] {
  if (!stories || stories.length === 0) return [];
  const placements: DigestStoryPlacement[] = [];
  for (let index = 0; index < stories.length; index += 1) {
    const story = stories[index];
    if (story.article.id === articleId) {
      placements.push({ index, story: cloneStory(story) });
    }
  }
  return placements;
}

type DigestStoryListKey =
  | 'topStories'
  | 'missedStories'
  | 'topSignal'
  | 'worthYourTime'
  | 'whatChanged';

type ArticleStatusCounts = {
  read: number;
  unread: number;
  saved: number;
  hiddenRead: number;
};

function insertAtClampedIndex<T>(items: T[], index: number, value: T): void {
  const insertAt = Math.max(0, Math.min(index, items.length));
  items.splice(insertAt, 0, value);
}

function reinsertStories(
  stories: readonly DigestStory[] | undefined,
  placements: readonly DigestStoryPlacement[],
  articleId: string,
): DigestStory[] {
  const result = (stories || []).map((story) => story);
  if (placements.length === 0) return result;
  if (result.some((story) => story.article.id === articleId)) return result;
  for (const placement of placements) {
    insertAtClampedIndex(result, placement.index, cloneStory(placement.story));
  }
  return result;
}

function patchMatchingStories(
  stories: readonly DigestStory[] | undefined,
  articleId: string,
  patchArticle: (article: DigestArticle) => DigestArticle,
): DigestStory[] {
  return (stories || []).map((story) =>
    story.article.id === articleId
      ? { ...story, article: patchArticle(story.article) }
      : story,
  );
}

function mapDigestStoryCollections(
  current: WeeklyDigest,
  transform: (
    stories: readonly DigestStory[] | undefined,
    key: DigestStoryListKey,
  ) => DigestStory[],
): Pick<WeeklyDigest, 'topStories' | 'missedStories' | 'briefing'> {
  return {
    topStories: transform(current.topStories, 'topStories'),
    missedStories: transform(current.missedStories, 'missedStories'),
    briefing: current.briefing
      ? {
          ...current.briefing,
          topSignal: transform(current.briefing.topSignal, 'topSignal'),
          worthYourTime: transform(
            current.briefing.worthYourTime,
            'worthYourTime',
          ),
          whatChanged: transform(current.briefing.whatChanged, 'whatChanged'),
        }
      : current.briefing,
  };
}

function baseInclusionCounts(current: WeeklyDigest): DigestInclusionCounts {
  return current.inclusionCounts
    ? { ...current.inclusionCounts }
    : { ...EMPTY_DIGEST_INCLUSION_COUNTS };
}

function resolveStatusCountsFromTransition(
  current: WeeklyDigest,
  prevCounts: DigestInclusionCounts,
  nextAllArticles: readonly DigestArticle[],
  canRecount: boolean,
  targetBefore: DigestArticle,
  targetAfter: DigestArticle | null,
): ArticleStatusCounts {
  if (canRecount) {
    return countArticles(nextAllArticles);
  }

  const prevRead = prevCounts.read ?? 0;
  const prevUnread = prevCounts.unread ?? current.unreadArticles;
  const prevSaved = prevCounts.saved ?? current.savedArticles;
  const prevHiddenRead = prevCounts.hiddenRead ?? 0;

  const wasRead = isTrue(targetBefore.read);
  const wasSaved = isTrue(targetBefore.saved);
  const wasHiddenRead = wasRead && isTrue(targetBefore.hidden);

  if (!targetAfter) {
    return {
      read: Math.max(0, prevRead - (wasRead ? 1 : 0)),
      unread: Math.max(0, prevUnread - (wasRead ? 0 : 1)),
      saved: Math.max(0, prevSaved - (wasSaved ? 1 : 0)),
      hiddenRead: Math.max(0, prevHiddenRead - (wasHiddenRead ? 1 : 0)),
    };
  }

  const nowRead = isTrue(targetAfter.read);
  const nowSaved = isTrue(targetAfter.saved);
  const nowHiddenRead = nowRead && isTrue(targetAfter.hidden);

  return {
    read: Math.max(0, prevRead + (nowRead ? 1 : 0) - (wasRead ? 1 : 0)),
    unread: Math.max(0, prevUnread + (nowRead ? 0 : 1) - (wasRead ? 0 : 1)),
    saved: Math.max(0, prevSaved + (nowSaved ? 1 : 0) - (wasSaved ? 1 : 0)),
    hiddenRead: Math.max(
      0,
      prevHiddenRead + (nowHiddenRead ? 1 : 0) - (wasHiddenRead ? 1 : 0),
    ),
  };
}

function resolveStatusCountsFromUndoDeltas(
  current: WeeklyDigest,
  prevCounts: DigestInclusionCounts,
  nextAllArticles: readonly DigestArticle[],
  canRecount: boolean,
  deltas: DigestCountDeltas,
): ArticleStatusCounts {
  if (canRecount) {
    return countArticles(nextAllArticles);
  }

  return {
    read: Math.max(0, (prevCounts.read ?? 0) - deltas.read),
    unread: Math.max(
      0,
      (prevCounts.unread ?? current.unreadArticles) - deltas.unread,
    ),
    saved: Math.max(
      0,
      (prevCounts.saved ?? current.savedArticles) - deltas.saved,
    ),
    hiddenRead: Math.max(0, (prevCounts.hiddenRead ?? 0) - deltas.hiddenRead),
  };
}

function buildInclusionCounts(
  prevCounts: DigestInclusionCounts,
  statusCounts: ArticleStatusCounts,
  totals?: {
    eligibleArticles: number;
    deduplicatedArticles: number;
    duplicateArticles: number;
  },
): DigestInclusionCounts {
  return {
    ...prevCounts,
    ...(totals ?? {}),
    read: statusCounts.read,
    unread: statusCounts.unread,
    visibleUnread: statusCounts.unread,
    saved: statusCounts.saved,
    hiddenRead: statusCounts.hiddenRead,
  };
}

function updateDigestActiveFeeds(
  current: WeeklyDigest,
  nextAllArticles: readonly DigestArticle[],
  canDeriveFromArticles: boolean,
  delta: DigestFeedDelta | null,
): { activeFeeds: DigestActiveFeed[]; totalFeeds: number } {
  if (canDeriveFromArticles) {
    const fallbackTitles: Record<string, string> | undefined = delta?.feedId
      ? Object.assign(Object.create(null) as Record<string, string>, {
          [delta.feedId]: delta.title,
        })
      : undefined;
    const activeFeeds = deriveDigestActiveFeeds(
      nextAllArticles,
      current.activeFeeds,
      fallbackTitles,
    );
    return { activeFeeds, totalFeeds: activeFeeds.length };
  }

  if (delta && delta.feedId && delta.countDelta !== 0) {
    return applyFeedDelta(
      current.activeFeeds,
      current.totalFeeds,
      delta.feedId,
      delta.title,
      delta.countDelta,
    );
  }

  return {
    activeFeeds: current.activeFeeds,
    totalFeeds: current.totalFeeds,
  };
}

function applyInPlaceArticleUpdate(
  current: WeeklyDigest,
  articleId: string,
  patchArticle: (article: DigestArticle) => DigestArticle,
): WeeklyDigest {
  const targetBefore = findDigestArticle(current, articleId);
  if (!targetBefore) return current;

  const patchItem = (item: DigestArticle): DigestArticle =>
    item.id === articleId ? patchArticle(item) : item;

  const bounded = isBoundedDigest(current);
  const hasInAll = current.allArticles.some((item) => item.id === articleId);
  const nextAllArticles = current.allArticles.map(patchItem);
  const nextThemes = (current.themes || []).map((theme) => ({
    ...theme,
    articles: theme.articles.map(patchItem),
  }));
  const prevCounts = baseInclusionCounts(current);
  const statusCounts = resolveStatusCountsFromTransition(
    current,
    prevCounts,
    nextAllArticles,
    !bounded && hasInAll,
    targetBefore,
    patchArticle(targetBefore),
  );

  return {
    ...current,
    unreadArticles: statusCounts.unread,
    savedArticles: statusCounts.saved,
    allArticles: nextAllArticles,
    themes: nextThemes,
    ...mapDigestStoryCollections(current, (stories) =>
      patchMatchingStories(stories, articleId, patchArticle),
    ),
    inclusionCounts: buildInclusionCounts(prevCounts, statusCounts),
  };
}

export function applyDigestTriage(
  current: WeeklyDigest,
  articleId: string,
  action: TriageAction,
): DigestTriageResult {
  const targetBefore = findDigestArticle(current, articleId);
  if (!targetBefore) {
    return { digest: current, undo: null };
  }

  const previousArticle = cloneArticle(targetBefore);
  const shouldRemove = action === 'hide' || action === 'thumbs_down';
  const bounded = isBoundedDigest(current);
  const allArticlesIndex = current.allArticles.findIndex(
    (item) => item.id === articleId,
  );
  const hasInAll = allArticlesIndex >= 0;

  const topStoryPlacements = shouldRemove
    ? collectStoryPlacements(current.topStories, articleId)
    : [];
  const missedStoryPlacements = shouldRemove
    ? collectStoryPlacements(current.missedStories, articleId)
    : [];
  const topSignalPlacements = shouldRemove
    ? collectStoryPlacements(current.briefing?.topSignal, articleId)
    : [];
  const worthYourTimePlacements = shouldRemove
    ? collectStoryPlacements(current.briefing?.worthYourTime, articleId)
    : [];
  const whatChangedPlacements = shouldRemove
    ? collectStoryPlacements(current.briefing?.whatChanged, articleId)
    : [];

  const nextAllArticles = shouldRemove
    ? current.allArticles.filter((item) => item.id !== articleId)
    : current.allArticles.map((item) =>
        item.id === articleId
          ? patchDigestArticleForAction(item, action)
          : item,
      );

  const storyCollections = mapDigestStoryCollections(current, (stories) =>
    shouldRemove
      ? (stories || []).filter((story) => story.article.id !== articleId)
      : patchMatchingStories(stories, articleId, (item) =>
          patchDigestArticleForAction(item, action),
        ),
  );

  const themePlacements: DigestThemePlacement[] = [];
  const nextThemes: DigestTheme[] = [];
  const sourceThemes = current.themes || [];
  for (let themeIndex = 0; themeIndex < sourceThemes.length; themeIndex += 1) {
    const theme = sourceThemes[themeIndex];
    if (shouldRemove) {
      const remaining: DigestArticle[] = [];
      for (
        let articleIndex = 0;
        articleIndex < theme.articles.length;
        articleIndex += 1
      ) {
        const item = theme.articles[articleIndex];
        if (item.id === articleId) {
          themePlacements.push({
            themeIndex,
            themeName: theme.name,
            themeSummary: theme.summary,
            articleIndex,
            article: cloneArticle(item),
            prunedTheme: false,
          });
        } else {
          remaining.push(item);
        }
      }
      if (remaining.length > 0) {
        nextThemes.push({
          ...theme,
          articles: remaining,
        });
      } else {
        for (const placement of themePlacements) {
          if (placement.themeIndex === themeIndex) {
            placement.prunedTheme = true;
          }
        }
      }
    } else {
      nextThemes.push({
        ...theme,
        articles: theme.articles.map((item) =>
          item.id === articleId
            ? patchDigestArticleForAction(item, action)
            : item,
        ),
      });
    }
  }

  const matchedFeedBefore = targetBefore.feed_id
    ? current.activeFeeds.find((feed) => feed.feedId === targetBefore.feed_id)
    : undefined;
  const feedTitle = formatFeedTitle(
    matchedFeedBefore?.title ?? targetBefore.feed_title,
    'Unknown Feed',
  );
  const feedDelta: DigestFeedDelta | null = targetBefore.feed_id
    ? {
        feedId: targetBefore.feed_id,
        title: feedTitle,
        countDelta: shouldRemove ? -1 : 0,
      }
    : null;

  const { activeFeeds: nextActiveFeeds, totalFeeds: nextTotalFeeds } =
    shouldRemove
      ? updateDigestActiveFeeds(
          current,
          nextAllArticles,
          !bounded && hasInAll,
          feedDelta,
        )
      : { activeFeeds: current.activeFeeds, totalFeeds: current.totalFeeds };

  const prevCounts = baseInclusionCounts(current);
  const prevTotalArticles = current.totalArticles;
  const prevEligible = prevCounts.eligibleArticles ?? prevTotalArticles;
  const prevDeduplicated =
    prevCounts.deduplicatedArticles ??
    current.deduplicatedArticles ??
    prevTotalArticles;
  const prevRead = prevCounts.read ?? 0;
  const prevUnread = prevCounts.unread ?? current.unreadArticles;
  const prevSaved = prevCounts.saved ?? current.savedArticles;
  const prevHiddenRead = prevCounts.hiddenRead ?? 0;

  const removedCount = shouldRemove ? 1 : 0;
  const nextTotalArticles = Math.max(0, prevTotalArticles - removedCount);
  const nextEligible = Math.max(0, prevEligible - removedCount);
  const nextDeduplicated = Math.max(0, prevDeduplicated - removedCount);
  const nextDuplicate = Math.max(0, nextEligible - nextDeduplicated);

  const statusCounts = resolveStatusCountsFromTransition(
    current,
    prevCounts,
    nextAllArticles,
    !bounded && hasInAll,
    targetBefore,
    shouldRemove ? null : patchDigestArticleForAction(targetBefore, action),
  );

  const nextDigest: WeeklyDigest = {
    ...current,
    totalArticles: nextTotalArticles,
    totalFeeds: nextTotalFeeds,
    unreadArticles: statusCounts.unread,
    savedArticles: statusCounts.saved,
    deduplicatedArticles: nextDeduplicated,
    activeFeeds: nextActiveFeeds,
    allArticles: nextAllArticles,
    ...storyCollections,
    themes: nextThemes,
    inclusionCounts: buildInclusionCounts(prevCounts, statusCounts, {
      eligibleArticles: nextEligible,
      deduplicatedArticles: nextDeduplicated,
      duplicateArticles: nextDuplicate,
    }),
  };

  const undo: DigestTriageUndoRecord = {
    articleId,
    action,
    removed: shouldRemove,
    briefingIdentity: getDigestBriefingIdentity(current),
    previousArticle,
    allArticlesIndex,
    topStories: topStoryPlacements,
    missedStories: missedStoryPlacements,
    topSignal: topSignalPlacements,
    worthYourTime: worthYourTimePlacements,
    whatChanged: whatChangedPlacements,
    themes: themePlacements,
    feedDelta,
    countDeltas: {
      totalArticles: nextTotalArticles - prevTotalArticles,
      eligibleArticles: nextEligible - prevEligible,
      deduplicatedArticles: nextDeduplicated - prevDeduplicated,
      read: statusCounts.read - prevRead,
      unread: statusCounts.unread - prevUnread,
      saved: statusCounts.saved - prevSaved,
      hiddenRead: statusCounts.hiddenRead - prevHiddenRead,
    },
  };

  return { digest: nextDigest, undo };
}

export function undoDigestTriage(
  current: WeeklyDigest,
  undo: DigestTriageUndoRecord,
): WeeklyDigest {
  if (!matchesDigestBriefingIdentity(current, undo.briefingIdentity)) {
    return current;
  }

  if (!undo.removed) {
    return applyInPlaceArticleUpdate(current, undo.articleId, (item) =>
      revertDigestArticleForAction(item, undo.previousArticle, undo.action),
    );
  }

  // Removal undo: guard against duplicate re-insertion
  if (findDigestArticle(current, undo.articleId)) {
    return current;
  }

  const prevCounts = baseInclusionCounts(current);
  const bounded = isBoundedDigest(current);

  const nextAllArticles = [...current.allArticles];
  if (undo.allArticlesIndex >= 0) {
    insertAtClampedIndex(
      nextAllArticles,
      undo.allArticlesIndex,
      cloneArticle(undo.previousArticle),
    );
  }

  const nextThemes = (current.themes || []).map((theme) => ({
    ...theme,
    articles: [...theme.articles],
  }));
  for (const placement of undo.themes) {
    const targetKey = normalizeThemeKey(placement.themeName);
    const existingTheme = nextThemes.find(
      (theme) => normalizeThemeKey(theme.name) === targetKey,
    );
    if (existingTheme) {
      if (
        !existingTheme.articles.some((item) => item.id === placement.article.id)
      ) {
        insertAtClampedIndex(
          existingTheme.articles,
          placement.articleIndex,
          cloneArticle(placement.article),
        );
      }
    } else {
      insertAtClampedIndex(nextThemes, placement.themeIndex, {
        name: placement.themeName,
        summary: placement.themeSummary,
        articles: [cloneArticle(placement.article)],
      });
    }
  }

  const { activeFeeds: nextActiveFeeds, totalFeeds: nextTotalFeeds } =
    updateDigestActiveFeeds(
      current,
      nextAllArticles,
      !bounded && undo.allArticlesIndex >= 0,
      undo.feedDelta
        ? { ...undo.feedDelta, countDelta: -undo.feedDelta.countDelta }
        : null,
    );

  const nextTotalArticles = Math.max(
    0,
    current.totalArticles - undo.countDeltas.totalArticles,
  );
  const nextEligible = Math.max(
    0,
    (prevCounts.eligibleArticles ?? current.totalArticles) -
      undo.countDeltas.eligibleArticles,
  );
  const nextDeduplicated = Math.max(
    0,
    (prevCounts.deduplicatedArticles ??
      current.deduplicatedArticles ??
      current.totalArticles) - undo.countDeltas.deduplicatedArticles,
  );
  const nextDuplicate = Math.max(0, nextEligible - nextDeduplicated);

  const statusCounts = resolveStatusCountsFromUndoDeltas(
    current,
    prevCounts,
    nextAllArticles,
    !bounded && undo.allArticlesIndex >= 0,
    undo.countDeltas,
  );

  return {
    ...current,
    totalArticles: nextTotalArticles,
    totalFeeds: nextTotalFeeds,
    unreadArticles: statusCounts.unread,
    savedArticles: statusCounts.saved,
    deduplicatedArticles: nextDeduplicated,
    activeFeeds: nextActiveFeeds,
    allArticles: nextAllArticles,
    ...mapDigestStoryCollections(current, (stories, key) =>
      reinsertStories(stories, undo[key], undo.articleId),
    ),
    themes: nextThemes,
    inclusionCounts: buildInclusionCounts(prevCounts, statusCounts, {
      eligibleArticles: nextEligible,
      deduplicatedArticles: nextDeduplicated,
      duplicateArticles: nextDuplicate,
    }),
  };
}

export function applyOfflineArticleUpdateToDigest(
  current: WeeklyDigest,
  updated: OfflineArticle,
): WeeklyDigest {
  if (!updated?.id) return current;
  const isExcluded = Boolean(
    (updated.cleared_at != null && !updated.saved) ||
    updated.thumbs_down ||
    updated.rejected ||
    (updated.hidden &&
      updated.hide_reason !== 'hide_on_open' &&
      !updated.hide_on_open &&
      !(updated.read && !updated.hide_reason)),
  );
  if (isExcluded) {
    return applyDigestTriage(current, updated.id, 'hide').digest;
  }

  return applyInPlaceArticleUpdate(current, updated.id, (item) => ({
    ...item,
    read: updated.read === undefined ? item.read : updated.read ? 1 : 0,
    saved: updated.saved === undefined ? item.saved : updated.saved ? 1 : 0,
    hidden: updated.hidden === undefined ? item.hidden : updated.hidden ? 1 : 0,
    thumbs_up:
      updated.thumbs_up === undefined
        ? item.thumbs_up
        : updated.thumbs_up
          ? 1
          : 0,
    thumbs_down:
      updated.thumbs_down === undefined
        ? item.thumbs_down
        : updated.thumbs_down
          ? 1
          : 0,
  }));
}

export function applyOptimisticDigestOpen(
  current: WeeklyDigest,
  articleId: string,
  willAutoHide: boolean,
): WeeklyDigest {
  return applyInPlaceArticleUpdate(current, articleId, (item) => ({
    ...item,
    read: 1,
    ...(willAutoHide ? { hidden: 1 } : {}),
  }));
}
