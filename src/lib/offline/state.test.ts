import { describe, expect, it } from 'vitest';
import {
  applyMutationToArticle,
  buildOfflineDataEnvelope,
  matchesOfflineVisibility,
  mutationDedupeKey,
  parseStoredHideOnOpen,
  supersedesMutationType,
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

  it('applies open mutations according to hideOnOpen and saved flags while keeping an independent dedupe key', () => {
    const unsaved = {
      id: 'article-open-1',
      url: 'https://example.com/open-1',
      title: 'Open 1',
      read: false,
      saved: false,
      hidden: false,
    };
    const saved = { ...unsaved, id: 'article-open-2', saved: true };

    expect(
      applyMutationToArticle(unsaved, 'open', { hideOnOpen: true }),
    ).toMatchObject({
      read: true,
      hidden: true,
      hide_reason: 'hide_on_open',
    });
    expect(
      applyMutationToArticle(unsaved, 'open', { hideOnOpen: false }),
    ).toMatchObject({
      read: true,
      hidden: false,
    });
    expect(
      applyMutationToArticle(saved, 'open', { hideOnOpen: true }),
    ).toMatchObject({
      read: true,
      saved: true,
      hidden: false,
    });

    expect(mutationDedupeKey('article-open-1', 'open')).toBe(
      'article-open-1:open',
    );
    expect(mutationDedupeKey('article-open-1', 'open')).not.toBe(
      mutationDedupeKey('article-open-1', 'unread'),
    );
    expect(mutationDedupeKey('article-open-1', 'open')).not.toBe(
      mutationDedupeKey('article-open-1', 'restore'),
    );

    expect(supersedesMutationType('open', 'read')).toBe(true);
    expect(supersedesMutationType('open', 'unread')).toBe(true);
    expect(supersedesMutationType('unread', 'open')).toBe(false);
    expect(supersedesMutationType('restore', 'open')).toBe(false);
    expect(supersedesMutationType('boost', 'hide')).toBe(true);
    expect(supersedesMutationType('thumbs_down', 'boost')).toBe(true);
    expect(supersedesMutationType('thumbs_up', 'thumbs_down')).toBe(true);
  });

  it('serializes dynamic global settings in the offline SvelteKit data envelope', () => {
    expect(parseStoredHideOnOpen(undefined)).toBe(true);
    expect(parseStoredHideOnOpen('true')).toBe(true);
    expect(parseStoredHideOnOpen('false')).toBe(false);

    const dataUrl = new URL(
      'https://reader.example/__data.json?x-sveltekit-invalidated=11',
    );
    const hideEnabledEnvelope = JSON.stringify(
      buildOfflineDataEnvelope(dataUrl, {
        articleOpenMode: 'tab',
        hideOnOpen: true,
      }),
    );
    const hideDisabledEnvelope = JSON.stringify(
      buildOfflineDataEnvelope(dataUrl, {
        articleOpenMode: 'app',
        hideOnOpen: false,
      }),
    );

    expect(hideEnabledEnvelope).toContain('"tab",true');
    expect(hideDisabledEnvelope).toContain('"app",false');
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
