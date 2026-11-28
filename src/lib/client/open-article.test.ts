import { describe, expect, it } from 'vitest';
import {
  resolveOpenCardTransition,
  safeExternalArticleUrl,
} from './open-article';

describe('resolveOpenCardTransition', () => {
  const baseArticle = {
    id: 'article-1',
    url: 'https://example.com/post',
    read: false,
    saved: false,
    hidden: false,
    thumbs_down: false,
  };

  it('keeps tab cards visible and marks read on / when hideOnOpen is false', () => {
    const result = resolveOpenCardTransition({
      article: baseArticle,
      hideOnOpen: false,
      savedOnly: false,
      feedbackMode: 'standard',
      unreadOnly: false,
    });

    expect(result).toEqual({
      shouldRemove: false,
      willAutoHide: false,
      nextArticle: {
        ...baseArticle,
        read: true,
      },
    });
  });

  it('removes unsaved cards and marks hidden on / when hideOnOpen is true', () => {
    const result = resolveOpenCardTransition({
      article: baseArticle,
      hideOnOpen: true,
      savedOnly: false,
      feedbackMode: 'standard',
      unreadOnly: false,
    });

    expect(result).toEqual({
      shouldRemove: true,
      willAutoHide: true,
      nextArticle: {
        ...baseArticle,
        read: true,
        hidden: true,
      },
    });
  });

  it('protects saved items from auto-hiding and removal when hideOnOpen is true', () => {
    const savedArticle = { ...baseArticle, saved: true };
    const result = resolveOpenCardTransition({
      article: savedArticle,
      hideOnOpen: true,
      savedOnly: false,
      feedbackMode: 'standard',
      unreadOnly: false,
    });

    expect(result).toEqual({
      shouldRemove: false,
      willAutoHide: false,
      nextArticle: {
        ...savedArticle,
        read: true,
      },
    });
  });

  it('keeps auto-hidden cards in boost review (/feeds/[id]?showHidden=1) so Keep & boost stays available', () => {
    const autoHidden = { ...baseArticle, hidden: true };
    const result = resolveOpenCardTransition({
      article: autoHidden,
      hideOnOpen: true,
      savedOnly: false,
      feedbackMode: 'boost',
      unreadOnly: false,
    });

    expect(result).toEqual({
      shouldRemove: false,
      willAutoHide: false,
      nextArticle: {
        ...autoHidden,
        read: true,
      },
    });
  });

  it('removes opened cards from unread-only streams without auto-hiding when hideOnOpen is false', () => {
    const result = resolveOpenCardTransition({
      article: baseArticle,
      hideOnOpen: false,
      savedOnly: false,
      feedbackMode: 'standard',
      unreadOnly: true,
    });

    expect(result).toEqual({
      shouldRemove: true,
      willAutoHide: false,
      nextArticle: {
        ...baseArticle,
        read: true,
      },
    });
  });
});

describe('safeExternalArticleUrl', () => {
  it('accepts valid http and https publisher URLs', () => {
    expect(safeExternalArticleUrl('https://example.com/article?id=1')).toBe(
      'https://example.com/article?id=1',
    );
    expect(safeExternalArticleUrl('  http://example.org/news  ')).toBe(
      'http://example.org/news',
    );
  });

  it('rejects non-http schemes, relative paths, and embedded credentials', () => {
    expect(safeExternalArticleUrl('javascript:alert(1)')).toBeNull();
    expect(safeExternalArticleUrl('data:text/html,<h1>hi</h1>')).toBeNull();
    expect(safeExternalArticleUrl('file:///etc/passwd')).toBeNull();
    expect(
      safeExternalArticleUrl('https://user:secret@example.com/private'),
    ).toBeNull();
    expect(safeExternalArticleUrl('/relative/path')).toBeNull();
    expect(safeExternalArticleUrl('')).toBeNull();
    expect(safeExternalArticleUrl(null)).toBeNull();
  });
});
