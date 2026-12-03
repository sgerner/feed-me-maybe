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
    const boostedBase = applyMutationToArticle(base, 'boost');
    expect(boostedBase).toMatchObject({
      thumbs_up: true,
      boosted: true,
      thumbs_down: false,
      hidden: false,
    });
    expect(applyMutationToArticle(boostedBase, 'unthumbs_up')).toMatchObject({
      thumbs_up: false,
      boosted: false,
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

  it('clears hidden on thumbs_up for rejected cached articles, preserves explicit hidden state, and tracks boosted state', () => {
    const rejectedArticle = {
      id: 'rejected-cached',
      url: 'https://example.com/rejected',
      title: 'Rejected Story',
      hidden: true,
      thumbs_up: false,
      boosted: false,
      thumbs_down: true,
      rejected: true,
      hide_reason: 'rejected' as const,
    };
    expect(applyMutationToArticle(rejectedArticle, 'thumbs_up')).toMatchObject({
      hidden: false,
      thumbs_up: true,
      boosted: false,
      thumbs_down: false,
      rejected: false,
      hide_reason: null,
    });

    const boosted = applyMutationToArticle(rejectedArticle, 'boost');
    expect(boosted).toMatchObject({
      hidden: false,
      thumbs_up: true,
      boosted: true,
      thumbs_down: false,
      rejected: false,
      hide_reason: null,
    });
    expect(applyMutationToArticle(boosted, 'unthumbs_up')).toMatchObject({
      thumbs_up: false,
      boosted: false,
    });
    expect(applyMutationToArticle(boosted, 'thumbs_down')).toMatchObject({
      thumbs_up: false,
      boosted: false,
      thumbs_down: true,
      rejected: true,
      hidden: true,
      hide_reason: 'rejected',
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

  it('clears automatic open hiding on unread while preserving model, manual, rejected, and cleared hides', () => {
    const openHidden = {
      id: 'open-hidden',
      url: 'https://example.com/open-hidden',
      title: 'Open hidden story',
      read: true,
      hidden: true,
      thumbs_up: false,
      thumbs_down: false,
      cleared_at: null,
      hide_reason: 'hide_on_open' as const,
    };
    const unreadOpen = applyMutationToArticle(openHidden, 'unread');
    expect(unreadOpen).toMatchObject({
      read: false,
      hidden: false,
      hide_reason: null,
    });
    expect(matchesOfflineVisibility(unreadOpen)).toBe(true);

    const explicitlyHidden = applyMutationToArticle(openHidden, 'hide');
    expect(explicitlyHidden).toMatchObject({
      hidden: true,
      hide_reason: 'manual_hide',
    });
    expect(applyMutationToArticle(explicitlyHidden, 'unread')).toMatchObject({
      read: false,
      hidden: true,
      hide_reason: 'manual_hide',
    });

    expect(
      applyMutationToArticle(
        {
          ...openHidden,
          id: 'model-hidden',
          hide_reason: 'preference_model',
        },
        'unread',
      ),
    ).toMatchObject({
      read: false,
      hidden: true,
      hide_reason: 'preference_model',
    });

    expect(
      applyMutationToArticle(
        {
          ...openHidden,
          id: 'rejected-hidden',
          thumbs_down: true,
          hide_reason: 'rejected',
        },
        'unread',
      ),
    ).toMatchObject({
      read: false,
      hidden: true,
      thumbs_down: true,
      hide_reason: 'rejected',
    });

    expect(
      applyMutationToArticle(
        {
          ...openHidden,
          id: 'cleared-hidden',
          cleared_at: 12345,
          hide_reason: 'cleared',
        },
        'unread',
      ),
    ).toMatchObject({
      read: false,
      hidden: true,
      cleared_at: 12345,
      hide_reason: 'cleared',
    });
  });
});
