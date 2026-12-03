import { describe, expect, it } from 'vitest';
import {
  applyMutationToArticle,
  matchesOfflineVisibility,
  mutationDedupeKey,
} from './state';

describe('offline article visibility', () => {
  it('hides rejected and hidden articles from ordinary views', () => {
    expect(
      matchesOfflineVisibility({ hidden: false, thumbs_down: false }),
    ).toBe(true);
    expect(matchesOfflineVisibility({ hidden: true, thumbs_down: false })).toBe(
      false,
    );
    expect(matchesOfflineVisibility({ hidden: false, thumbs_down: true })).toBe(
      false,
    );
  });

  it('keeps explicit hidden and rejected views available', () => {
    expect(
      matchesOfflineVisibility({ hidden: true, thumbs_down: false }, 'hidden'),
    ).toBe(true);
    expect(
      matchesOfflineVisibility({ hidden: true, thumbs_down: true }, 'rejected'),
    ).toBe(true);
  });

  it('restores hidden and rejected cached articles and coalesces rejection intent', () => {
    const restored = applyMutationToArticle(
      {
        id: 'article-1',
        url: 'https://example.com/story',
        title: 'Story',
        hidden: true,
        thumbs_down: true,
      },
      'restore',
    );

    expect(restored).toMatchObject({ hidden: false, thumbs_down: false });
    expect(mutationDedupeKey('article-1', 'restore')).toBe('article-1:hide');
    expect(mutationDedupeKey('article-1', 'restore')).toBe(
      mutationDedupeKey('article-1', 'hide'),
    );
    expect(mutationDedupeKey('article-1', 'restore')).toBe(
      mutationDedupeKey('article-1', 'thumbs_down'),
    );
  });

  it('applies thumbs_up, unthumbs_up, boost, and unread offline mutations and groups dedupe keys', () => {
    const base = {
      id: 'article-1',
      url: 'https://example.com/story',
      title: 'Story',
      read: true,
      hidden: true,
      thumbs_up: false,
      thumbs_down: true,
    };

    expect(applyMutationToArticle(base, 'unread')).toMatchObject({
      read: false,
    });
    const liked = applyMutationToArticle(base, 'thumbs_up');
    expect(liked).toMatchObject({ thumbs_up: true, thumbs_down: false });
    expect(applyMutationToArticle(liked, 'unthumbs_up')).toMatchObject({
      thumbs_up: false,
    });
    expect(applyMutationToArticle(base, 'boost')).toMatchObject({
      thumbs_up: true,
      thumbs_down: false,
      hidden: false,
    });

    expect(mutationDedupeKey('article-1', 'thumbs_up')).toBe(
      mutationDedupeKey('article-1', 'unthumbs_up'),
    );
    expect(mutationDedupeKey('article-1', 'thumbs_up')).toBe(
      mutationDedupeKey('article-1', 'boost'),
    );
    expect(mutationDedupeKey('article-1', 'read')).toBe(
      mutationDedupeKey('article-1', 'unread'),
    );
  });

  it('clears hidden on thumbs_up for rejected cached articles while preserving explicit hidden state', () => {
    expect(
      applyMutationToArticle(
        {
          id: 'rejected-cached',
          url: 'https://example.com/rejected',
          title: 'Rejected Story',
          hidden: true,
          thumbs_up: false,
          thumbs_down: true,
          rejected: true,
        },
        'thumbs_up',
      ),
    ).toMatchObject({
      hidden: false,
      thumbs_up: true,
      thumbs_down: false,
      rejected: false,
    });

    expect(
      applyMutationToArticle(
        {
          id: 'hidden-cached',
          url: 'https://example.com/hidden',
          title: 'Hidden Story',
          hidden: true,
          thumbs_up: false,
          thumbs_down: false,
        },
        'thumbs_up',
      ),
    ).toMatchObject({
      hidden: true,
      thumbs_up: true,
      thumbs_down: false,
    });
  });

  it('clears hide_on_open on unread while preserving manual_hide, preference_model, rejected, and cleared items, and tracks boosted state', () => {
    expect(
      applyMutationToArticle(
        {
          id: 'hoo-cached',
          url: 'https://example.com/hoo',
          title: 'Hide On Open',
          read: true,
          hidden: true,
          thumbs_down: false,
          hide_reason: 'hide_on_open',
        },
        'unread',
      ),
    ).toMatchObject({
      read: false,
      hidden: false,
      hide_reason: null,
    });

    for (const hideReason of ['manual_hide', 'preference_model'] as const) {
      expect(
        applyMutationToArticle(
          {
            id: `keep-${hideReason}`,
            url: 'https://example.com/keep',
            title: 'Keep Hidden',
            read: true,
            hidden: true,
            thumbs_down: false,
            hide_reason: hideReason,
          },
          'unread',
        ),
      ).toMatchObject({
        read: false,
        hidden: true,
        hide_reason: hideReason,
      });
    }

    expect(
      applyMutationToArticle(
        {
          id: 'cleared-cached',
          url: 'https://example.com/cleared',
          title: 'Cleared',
          read: true,
          hidden: true,
          thumbs_down: false,
          cleared_at: 12345,
          hide_reason: 'hide_on_open',
        },
        'unread',
      ),
    ).toMatchObject({
      read: false,
      hidden: true,
    });

    const boosted = applyMutationToArticle(
      {
        id: 'boost-cached',
        url: 'https://example.com/boost',
        title: 'Boosted',
        hidden: true,
        thumbs_up: false,
        thumbs_down: false,
        boosted: false,
      },
      'boost',
    );
    expect(boosted).toMatchObject({
      hidden: false,
      thumbs_up: true,
      boosted: true,
    });
    expect(applyMutationToArticle(boosted, 'thumbs_up').boosted).toBe(true);
    expect(applyMutationToArticle(boosted, 'unthumbs_up').boosted).toBe(false);
    expect(applyMutationToArticle(boosted, 'thumbs_down').boosted).toBe(false);
    expect(
      applyMutationToArticle(
        { ...boosted, thumbs_down: true, rejected: true, boosted: true },
        'thumbs_up',
      ).boosted,
    ).toBe(false);
  });
});
