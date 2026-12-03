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
    expect(liked).toMatchObject({
      thumbs_up: true,
      boosted: false,
      thumbs_down: false,
      hidden: false,
    });
    expect(applyMutationToArticle(liked, 'unthumbs_up')).toMatchObject({
      thumbs_up: false,
      boosted: false,
    });
    const boosted = applyMutationToArticle(base, 'boost');
    expect(boosted).toMatchObject({
      thumbs_up: true,
      boosted: true,
      thumbs_down: false,
      hidden: false,
    });
    // Repeat thumbs_up on boosted article preserves boosted=true, while thumbs_down clears it
    expect(applyMutationToArticle(boosted, 'thumbs_up')).toMatchObject({
      thumbs_up: true,
      boosted: true,
    });
    expect(applyMutationToArticle(boosted, 'thumbs_down')).toMatchObject({
      thumbs_up: false,
      boosted: false,
      thumbs_down: true,
      hidden: true,
      hide_reason: 'rejected',
    });

    // Unread rolls back hide_on_open but preserves manual_hide
    expect(
      applyMutationToArticle(
        {
          ...base,
          thumbs_down: false,
          rejected: false,
          hide_reason: 'hide_on_open' as const,
        },
        'unread',
      ),
    ).toMatchObject({ read: false, hidden: false, hide_reason: null });
    expect(
      applyMutationToArticle(
        {
          ...base,
          thumbs_down: false,
          rejected: false,
          hide_reason: 'manual_hide' as const,
        },
        'unread',
      ),
    ).toMatchObject({ read: false, hidden: true, hide_reason: 'manual_hide' });

    // Thumbs-up clears preference_model hide but preserves manual_hide
    expect(
      applyMutationToArticle(
        {
          ...base,
          thumbs_down: false,
          rejected: false,
          hide_reason: 'preference_model' as const,
        },
        'thumbs_up',
      ),
    ).toMatchObject({ thumbs_up: true, hidden: false, hide_reason: null });
    expect(
      applyMutationToArticle(
        {
          ...base,
          thumbs_down: false,
          rejected: false,
          hide_reason: 'manual_hide' as const,
        },
        'thumbs_up',
      ),
    ).toMatchObject({
      thumbs_up: true,
      hidden: true,
      hide_reason: 'manual_hide',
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

  it('preserves preference_model and hide_on_open reasons across non-visibility mutations and updates on explicit hide/reject/restore', () => {
    const autoHidden = {
      id: 'pref-1',
      url: 'https://example.com/pref',
      title: 'Auto-hidden story',
      read: false,
      saved: false,
      hidden: true,
      thumbs_up: false,
      thumbs_down: false,
      hide_reason: 'preference_model' as const,
    };

    expect(applyMutationToArticle(autoHidden, 'read')).toMatchObject({
      read: true,
      hidden: true,
      hide_reason: 'preference_model',
    });
    expect(applyMutationToArticle(autoHidden, 'save')).toMatchObject({
      saved: true,
      hidden: true,
      hide_reason: 'preference_model',
    });

    const explicitlyHidden = applyMutationToArticle(autoHidden, 'hide');
    expect(explicitlyHidden).toMatchObject({
      hidden: true,
      hide_reason: 'manual_hide',
    });

    const rejected = applyMutationToArticle(autoHidden, 'thumbs_down');
    expect(rejected).toMatchObject({
      hidden: true,
      thumbs_down: true,
      rejected: true,
      hide_reason: 'rejected',
    });

    expect(applyMutationToArticle(rejected, 'restore')).toMatchObject({
      hidden: false,
      thumbs_down: false,
      rejected: false,
      hide_reason: null,
    });
  });
});
