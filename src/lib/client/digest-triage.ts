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

function reinsertStories(
  stories: readonly DigestStory[] | undefined,
  placements: readonly DigestStoryPlacement[],
  articleId: string,
): DigestStory[] {
  const result = (stories || []).map((story) => story);
  if (placements.length === 0) return result;
  if (result.some((story) => story.article.id === articleId)) return result;
  for (const placement of placements) {
    const insertAt = Math.max(0, Math.min(placement.index, result.length));
    result.splice(insertAt, 0, cloneStory(placement.story));
  }
  return result;
}

function baseInclusionCounts(current: WeeklyDigest): DigestInclusionCounts {
  return current.inclusionCounts
    ? { ...current.inclusionCounts }
    : { ...EMPTY_DIGEST_INCLUSION_COUNTS };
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

  const updateStories = (
    stories: readonly DigestStory[] | undefined,
  ): DigestStory[] =>
    shouldRemove
      ? (stories || []).filter((story) => story.article.id !== articleId)
      : (stories || []).map((story) =>
          story.article.id === articleId
            ? {
                ...story,
                article: patchDigestArticleForAction(story.article, action),
              }
            : story,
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

  let nextActiveFeeds = current.activeFeeds;
  let nextTotalFeeds = current.totalFeeds;
  if (shouldRemove) {
    if (!bounded && hasInAll) {
      nextActiveFeeds = deriveDigestActiveFeeds(
        nextAllArticles,
        current.activeFeeds,
      );
      nextTotalFeeds = nextActiveFeeds.length;
    } else if (targetBefore.feed_id) {
      const updatedFeeds = applyFeedDelta(
        current.activeFeeds,
        current.totalFeeds,
        targetBefore.feed_id,
        feedTitle,
        -1,
      );
      nextActiveFeeds = updatedFeeds.activeFeeds;
      nextTotalFeeds = updatedFeeds.totalFeeds;
    }
  }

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

  let readCount: number;
  let unreadCount: number;
  let savedCount: number;
  let hiddenReadCount: number;

  if (!bounded && hasInAll) {
    const counted = countArticles(nextAllArticles);
    readCount = counted.read;
    unreadCount = counted.unread;
    savedCount = counted.saved;
    hiddenReadCount = counted.hiddenRead;
  } else {
    const wasRead = isTrue(targetBefore.read);
    const wasSaved = isTrue(targetBefore.saved);
    const wasHiddenRead = wasRead && isTrue(targetBefore.hidden);
    if (shouldRemove) {
      readCount = Math.max(0, prevRead - (wasRead ? 1 : 0));
      unreadCount = Math.max(0, prevUnread - (wasRead ? 0 : 1));
      savedCount = Math.max(0, prevSaved - (wasSaved ? 1 : 0));
      hiddenReadCount = Math.max(0, prevHiddenRead - (wasHiddenRead ? 1 : 0));
    } else {
      const targetAfter = patchDigestArticleForAction(targetBefore, action);
      const nowRead = isTrue(targetAfter.read);
      const nowSaved = isTrue(targetAfter.saved);
      const nowHiddenRead = nowRead && isTrue(targetAfter.hidden);
      readCount = Math.max(0, prevRead + (nowRead ? 1 : 0) - (wasRead ? 1 : 0));
      unreadCount = Math.max(
        0,
        prevUnread + (nowRead ? 0 : 1) - (wasRead ? 0 : 1),
      );
      savedCount = Math.max(
        0,
        prevSaved + (nowSaved ? 1 : 0) - (wasSaved ? 1 : 0),
      );
      hiddenReadCount = Math.max(
        0,
        prevHiddenRead + (nowHiddenRead ? 1 : 0) - (wasHiddenRead ? 1 : 0),
      );
    }
  }

  const nextDigest: WeeklyDigest = {
    ...current,
    totalArticles: nextTotalArticles,
    totalFeeds: nextTotalFeeds,
    unreadArticles: unreadCount,
    savedArticles: savedCount,
    deduplicatedArticles: nextDeduplicated,
    activeFeeds: nextActiveFeeds,
    allArticles: nextAllArticles,
    topStories: updateStories(current.topStories),
    missedStories: updateStories(current.missedStories),
    themes: nextThemes,
    briefing: current.briefing
      ? {
          ...current.briefing,
          topSignal: updateStories(current.briefing.topSignal),
          worthYourTime: updateStories(current.briefing.worthYourTime),
          whatChanged: updateStories(current.briefing.whatChanged),
        }
      : current.briefing,
    inclusionCounts: {
      ...prevCounts,
      eligibleArticles: nextEligible,
      read: readCount,
      unread: unreadCount,
      visibleUnread: unreadCount,
      saved: savedCount,
      hiddenRead: hiddenReadCount,
      deduplicatedArticles: nextDeduplicated,
      duplicateArticles: nextDuplicate,
    },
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
      read: readCount - prevRead,
      unread: unreadCount - prevUnread,
      saved: savedCount - prevSaved,
      hiddenRead: hiddenReadCount - prevHiddenRead,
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
  const prevCounts = baseInclusionCounts(current);
  const bounded = isBoundedDigest(current);

  if (!undo.removed) {
    const currentArticle = findDigestArticle(current, undo.articleId);
    if (!currentArticle) return current;

    const patchRevert = (item: DigestArticle): DigestArticle =>
      item.id === undo.articleId
        ? revertDigestArticleForAction(item, undo.previousArticle, undo.action)
        : item;

    const patchStories = (
      stories: readonly DigestStory[] | undefined,
    ): DigestStory[] =>
      (stories || []).map((story) =>
        story.article.id === undo.articleId
          ? { ...story, article: patchRevert(story.article) }
          : story,
      );

    const hasInAll = current.allArticles.some(
      (item) => item.id === undo.articleId,
    );
    const nextAllArticles = current.allArticles.map(patchRevert);
    const nextThemes = (current.themes || []).map((theme) => ({
      ...theme,
      articles: theme.articles.map(patchRevert),
    }));

    let readCount: number;
    let unreadCount: number;
    let savedCount: number;
    let hiddenReadCount: number;

    if (!bounded && hasInAll) {
      const counted = countArticles(nextAllArticles);
      readCount = counted.read;
      unreadCount = counted.unread;
      savedCount = counted.saved;
      hiddenReadCount = counted.hiddenRead;
    } else {
      const revertedArticle = patchRevert(currentArticle);
      const wasRead = isTrue(currentArticle.read);
      const nowRead = isTrue(revertedArticle.read);
      const wasSaved = isTrue(currentArticle.saved);
      const nowSaved = isTrue(revertedArticle.saved);
      const wasHiddenRead = wasRead && isTrue(currentArticle.hidden);
      const nowHiddenRead = nowRead && isTrue(revertedArticle.hidden);

      readCount = Math.max(
        0,
        (prevCounts.read ?? 0) + (nowRead ? 1 : 0) - (wasRead ? 1 : 0),
      );
      unreadCount = Math.max(
        0,
        (prevCounts.unread ?? current.unreadArticles) +
          (nowRead ? 0 : 1) -
          (wasRead ? 0 : 1),
      );
      savedCount = Math.max(
        0,
        (prevCounts.saved ?? current.savedArticles) +
          (nowSaved ? 1 : 0) -
          (wasSaved ? 1 : 0),
      );
      hiddenReadCount = Math.max(
        0,
        (prevCounts.hiddenRead ?? 0) +
          (nowHiddenRead ? 1 : 0) -
          (wasHiddenRead ? 1 : 0),
      );
    }

    return {
      ...current,
      unreadArticles: unreadCount,
      savedArticles: savedCount,
      allArticles: nextAllArticles,
      topStories: patchStories(current.topStories),
      missedStories: patchStories(current.missedStories),
      themes: nextThemes,
      briefing: current.briefing
        ? {
            ...current.briefing,
            topSignal: patchStories(current.briefing.topSignal),
            worthYourTime: patchStories(current.briefing.worthYourTime),
            whatChanged: patchStories(current.briefing.whatChanged),
          }
        : current.briefing,
      inclusionCounts: {
        ...prevCounts,
        read: readCount,
        unread: unreadCount,
        visibleUnread: unreadCount,
        saved: savedCount,
        hiddenRead: hiddenReadCount,
      },
    };
  }

  // Removal undo: guard against duplicate re-insertion
  if (findDigestArticle(current, undo.articleId)) {
    return current;
  }

  const nextAllArticles = [...current.allArticles];
  if (undo.allArticlesIndex >= 0) {
    const insertAt = Math.max(
      0,
      Math.min(undo.allArticlesIndex, nextAllArticles.length),
    );
    nextAllArticles.splice(insertAt, 0, cloneArticle(undo.previousArticle));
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
        const insertAt = Math.max(
          0,
          Math.min(placement.articleIndex, existingTheme.articles.length),
        );
        existingTheme.articles.splice(
          insertAt,
          0,
          cloneArticle(placement.article),
        );
      }
    } else {
      const insertThemeAt = Math.max(
        0,
        Math.min(placement.themeIndex, nextThemes.length),
      );
      nextThemes.splice(insertThemeAt, 0, {
        name: placement.themeName,
        summary: placement.themeSummary,
        articles: [cloneArticle(placement.article)],
      });
    }
  }

  let nextActiveFeeds = current.activeFeeds;
  let nextTotalFeeds = current.totalFeeds;
  if (!bounded && undo.allArticlesIndex >= 0) {
    const fallbackTitles: Record<string, string> = Object.create(null);
    if (undo.feedDelta?.feedId) {
      fallbackTitles[undo.feedDelta.feedId] = undo.feedDelta.title;
    }
    nextActiveFeeds = deriveDigestActiveFeeds(
      nextAllArticles,
      current.activeFeeds,
      fallbackTitles,
    );
    nextTotalFeeds = nextActiveFeeds.length;
  } else if (undo.feedDelta && undo.feedDelta.countDelta !== 0) {
    const updatedFeeds = applyFeedDelta(
      current.activeFeeds,
      current.totalFeeds,
      undo.feedDelta.feedId,
      undo.feedDelta.title,
      -undo.feedDelta.countDelta,
    );
    nextActiveFeeds = updatedFeeds.activeFeeds;
    nextTotalFeeds = updatedFeeds.totalFeeds;
  }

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

  let readCount: number;
  let unreadCount: number;
  let savedCount: number;
  let hiddenReadCount: number;

  if (!bounded && undo.allArticlesIndex >= 0) {
    const counted = countArticles(nextAllArticles);
    readCount = counted.read;
    unreadCount = counted.unread;
    savedCount = counted.saved;
    hiddenReadCount = counted.hiddenRead;
  } else {
    readCount = Math.max(0, (prevCounts.read ?? 0) - undo.countDeltas.read);
    unreadCount = Math.max(
      0,
      (prevCounts.unread ?? current.unreadArticles) - undo.countDeltas.unread,
    );
    savedCount = Math.max(
      0,
      (prevCounts.saved ?? current.savedArticles) - undo.countDeltas.saved,
    );
    hiddenReadCount = Math.max(
      0,
      (prevCounts.hiddenRead ?? 0) - undo.countDeltas.hiddenRead,
    );
  }

  return {
    ...current,
    totalArticles: nextTotalArticles,
    totalFeeds: nextTotalFeeds,
    unreadArticles: unreadCount,
    savedArticles: savedCount,
    deduplicatedArticles: nextDeduplicated,
    activeFeeds: nextActiveFeeds,
    allArticles: nextAllArticles,
    topStories: reinsertStories(
      current.topStories,
      undo.topStories,
      undo.articleId,
    ),
    missedStories: reinsertStories(
      current.missedStories,
      undo.missedStories,
      undo.articleId,
    ),
    themes: nextThemes,
    briefing: current.briefing
      ? {
          ...current.briefing,
          topSignal: reinsertStories(
            current.briefing.topSignal,
            undo.topSignal,
            undo.articleId,
          ),
          worthYourTime: reinsertStories(
            current.briefing.worthYourTime,
            undo.worthYourTime,
            undo.articleId,
          ),
          whatChanged: reinsertStories(
            current.briefing.whatChanged,
            undo.whatChanged,
            undo.articleId,
          ),
        }
      : current.briefing,
    inclusionCounts: {
      ...prevCounts,
      eligibleArticles: nextEligible,
      read: readCount,
      unread: unreadCount,
      visibleUnread: unreadCount,
      saved: savedCount,
      hiddenRead: hiddenReadCount,
      deduplicatedArticles: nextDeduplicated,
      duplicateArticles: nextDuplicate,
    },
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

  const targetBefore = findDigestArticle(current, updated.id);
  if (!targetBefore) return current;

  const patchItem = (item: DigestArticle): DigestArticle => {
    if (item.id !== updated.id) return item;
    return {
      ...item,
      read: updated.read === undefined ? item.read : updated.read ? 1 : 0,
      saved: updated.saved === undefined ? item.saved : updated.saved ? 1 : 0,
      hidden:
        updated.hidden === undefined ? item.hidden : updated.hidden ? 1 : 0,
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
    };
  };

  const patchStories = (
    stories: readonly DigestStory[] | undefined,
  ): DigestStory[] =>
    (stories || []).map((story) =>
      story.article.id === updated.id
        ? { ...story, article: patchItem(story.article) }
        : story,
    );

  const bounded = isBoundedDigest(current);
  const hasInAll = current.allArticles.some((item) => item.id === updated.id);
  const nextAllArticles = current.allArticles.map(patchItem);
  const prevCounts = baseInclusionCounts(current);

  let readCount: number;
  let unreadCount: number;
  let savedCount: number;
  let hiddenReadCount: number;

  if (!bounded && hasInAll) {
    const counted = countArticles(nextAllArticles);
    readCount = counted.read;
    unreadCount = counted.unread;
    savedCount = counted.saved;
    hiddenReadCount = counted.hiddenRead;
  } else {
    const targetAfter = patchItem(targetBefore);
    const wasRead = isTrue(targetBefore.read);
    const nowRead = isTrue(targetAfter.read);
    const wasSaved = isTrue(targetBefore.saved);
    const nowSaved = isTrue(targetAfter.saved);
    const wasHiddenRead = wasRead && isTrue(targetBefore.hidden);
    const nowHiddenRead = nowRead && isTrue(targetAfter.hidden);

    readCount = Math.max(
      0,
      (prevCounts.read ?? 0) + (nowRead ? 1 : 0) - (wasRead ? 1 : 0),
    );
    unreadCount = Math.max(
      0,
      (prevCounts.unread ?? current.unreadArticles) +
        (nowRead ? 0 : 1) -
        (wasRead ? 0 : 1),
    );
    savedCount = Math.max(
      0,
      (prevCounts.saved ?? current.savedArticles) +
        (nowSaved ? 1 : 0) -
        (wasSaved ? 1 : 0),
    );
    hiddenReadCount = Math.max(
      0,
      (prevCounts.hiddenRead ?? 0) +
        (nowHiddenRead ? 1 : 0) -
        (wasHiddenRead ? 1 : 0),
    );
  }

  return {
    ...current,
    unreadArticles: unreadCount,
    savedArticles: savedCount,
    allArticles: nextAllArticles,
    topStories: patchStories(current.topStories),
    missedStories: patchStories(current.missedStories),
    themes: (current.themes || []).map((theme) => ({
      ...theme,
      articles: theme.articles.map(patchItem),
    })),
    briefing: current.briefing
      ? {
          ...current.briefing,
          topSignal: patchStories(current.briefing.topSignal),
          worthYourTime: patchStories(current.briefing.worthYourTime),
          whatChanged: patchStories(current.briefing.whatChanged),
        }
      : current.briefing,
    inclusionCounts: {
      ...prevCounts,
      read: readCount,
      unread: unreadCount,
      visibleUnread: unreadCount,
      saved: savedCount,
      hiddenRead: hiddenReadCount,
    },
  };
}
