import { describe, expect, it } from 'vitest';
import {
  resolveArticleDiscussionUrl,
  resolveArticlePublisherUrl,
  resolveRedditCommentsUrl,
} from './article-links';

describe('article-links', () => {
  it('routes publisher URL to external_url when present and falls back to url', () => {
    expect(
      resolveArticlePublisherUrl({
        url: 'https://www.reddit.com/r/rust/comments/abc/story/',
        external_url: 'https://publisher.example/story',
      }),
    ).toBe('https://publisher.example/story');

    expect(
      resolveArticlePublisherUrl({
        url: 'https://www.reddit.com/r/rust/comments/abc/self_post/',
        external_url: '',
      }),
    ).toBe('https://www.reddit.com/r/rust/comments/abc/self_post/');
  });

  it('resolves discussion URL from comments_url or Reddit thread fallback and returns empty string otherwise', () => {
    expect(
      resolveArticleDiscussionUrl({
        url: 'https://publisher.example/story',
        comments_url: 'https://news.ycombinator.com/item?id=100',
      }),
    ).toBe('https://news.ycombinator.com/item?id=100');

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
      resolveRedditCommentsUrl({
        url: 'https://publisher.example/story',
        comments_url: 'https://www.reddit.com/r/rust/comments/abc/story/',
      }),
    ).toBe('https://www.reddit.com/r/rust/comments/abc/story/');

    expect(
      resolveRedditCommentsUrl({
        url: 'https://publisher.example/story',
        comments_url: 'https://news.ycombinator.com/item?id=100',
      }),
    ).toBe('');
  });
});
