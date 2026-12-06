import { describe, expect, it } from 'vitest';
import {
  isRedditCommentsPermalink,
  resolveArticleDiscussionUrl,
  resolveArticlePrimaryExternalUrl,
  resolveArticlePublisherUrl,
  resolveOverflowMenuDiscussionHeightAllowance,
  resolveRedditCommentsUrl,
  resolveRedditThreadPermalink,
} from './article-links';

describe('article-links', () => {
  it('routes primary/publisher URL to external_url when present and falls back to url', () => {
    expect(
      resolveArticlePublisherUrl({
        url: 'https://www.reddit.com/r/rust/comments/abc/story/',
        external_url: 'https://publisher.example/story',
      }),
    ).toBe('https://publisher.example/story');

    expect(
      resolveArticlePrimaryExternalUrl({
        url: 'https://www.reddit.com/r/rust/comments/abc/self_post/',
        external_url: '',
      }),
    ).toBe('https://www.reddit.com/r/rust/comments/abc/self_post/');
  });

  it('resolves discussion URL from comments_url, aggregator url, or Reddit thread fallback and returns empty string otherwise', () => {
    expect(
      resolveArticleDiscussionUrl({
        url: 'https://publisher.example/story',
        comments_url: 'https://news.ycombinator.com/item?id=100',
      }),
    ).toBe('https://news.ycombinator.com/item?id=100');

    expect(
      resolveArticleDiscussionUrl({
        url: 'https://lobste.rs/s/xyz/story',
        external_url: 'https://publisher.example/story',
        comments_url: '',
      }),
    ).toBe('https://lobste.rs/s/xyz/story');

    expect(
      resolveArticleDiscussionUrl({
        url: 'https://www.reddit.com/r/rust/comments/abc/self_post/',
        comments_url: '',
      }),
    ).toBe('https://www.reddit.com/r/rust/comments/abc/self_post/');

    expect(
      resolveArticleDiscussionUrl({
        url: 'https://publisher.example/regular-blog-post',
        comments_url: '',
      }),
    ).toBe('');
  });

  it('resolves Reddit comments permalink from either comments_url or canonical url', () => {
    expect(
      isRedditCommentsPermalink(
        'https://old.reddit.com/r/rust/comments/abc/story/',
      ),
    ).toBe(true);
    expect(isRedditCommentsPermalink('https://www.reddit.com/r/rust/')).toBe(
      false,
    );

    expect(
      resolveRedditCommentsUrl({
        url: 'https://publisher.example/story',
        comments_url: 'https://www.reddit.com/r/rust/comments/abc/story/',
      }),
    ).toBe('https://www.reddit.com/r/rust/comments/abc/story/');

    expect(
      resolveRedditThreadPermalink({
        url: 'https://www.reddit.com/r/rust/comments/abc/self_post/',
        comments_url: '',
      }),
    ).toBe('https://www.reddit.com/r/rust/comments/abc/self_post/');

    expect(
      resolveRedditCommentsUrl({
        url: 'https://publisher.example/story',
        comments_url: 'https://news.ycombinator.com/item?id=100',
      }),
    ).toBe('');

    expect(
      isRedditCommentsPermalink('https://www.reddit.com/user/carol/comments/'),
    ).toBe(false);
  });

  it('derives parent-thread /comments/ URLs for Reddit comment items while keeping publisher URL on the specific reply', () => {
    const commentWithParentThread = {
      url: 'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/com201/',
      external_url: '',
      comments_url:
        'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/',
    };
    expect(resolveArticlePrimaryExternalUrl(commentWithParentThread)).toBe(
      'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/com201/',
    );
    expect(resolveArticleDiscussionUrl(commentWithParentThread)).toBe(
      'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/',
    );
    expect(resolveRedditThreadPermalink(commentWithParentThread)).toBe(
      'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/',
    );

    const legacyCommentWithoutCommentsUrl = {
      url: 'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/com201/?context=3',
      external_url: '',
      comments_url: '',
    };
    expect(
      resolveArticlePrimaryExternalUrl(legacyCommentWithoutCommentsUrl),
    ).toBe(
      'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/com201/?context=3',
    );
    expect(resolveArticleDiscussionUrl(legacyCommentWithoutCommentsUrl)).toBe(
      'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/',
    );
    expect(resolveRedditThreadPermalink(legacyCommentWithoutCommentsUrl)).toBe(
      'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/',
    );

    const legacyCommentWithReplyInCommentsUrl = {
      url: 'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/com201/',
      external_url: '',
      comments_url:
        'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/com201/',
    };
    expect(
      resolveArticleDiscussionUrl(legacyCommentWithReplyInCommentsUrl),
    ).toBe('https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/');
    expect(
      resolveRedditThreadPermalink(legacyCommentWithReplyInCommentsUrl),
    ).toBe('https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/');
  });

  it('reserves overflow menu height allowance only when a discussion link is available', () => {
    expect(
      resolveOverflowMenuDiscussionHeightAllowance({
        url: 'https://publisher.example/story',
        comments_url: 'https://news.ycombinator.com/item?id=100',
      }),
    ).toBe(48);

    expect(
      resolveOverflowMenuDiscussionHeightAllowance({
        url: 'https://publisher.example/story',
        comments_url: '',
      }),
    ).toBe(0);
  });
});
