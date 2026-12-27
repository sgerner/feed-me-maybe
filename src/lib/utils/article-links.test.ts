import { describe, expect, it } from 'vitest';
import { MAX_SEARCH_LENGTH, parseSearchQuery } from '#lib/search-query.ts';
import {
  buildAuthorSearchHref,
  extractArticleLinks,
  extractArticleLinksFromCandidates,
  isLinkBlogArticle,
  isRedditCommentsPermalink,
  resolveArticleDiscussionUrl,
  resolveArticleFeedPermalink,
  resolveArticlePrimaryExternalUrl,
  resolveArticlePublisherUrl,
  resolveDiscoverableLinkedSite,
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

  it('strips tracking parameters from legacy primary and discussion URLs while preserving functional query params', () => {
    expect(
      resolveArticlePrimaryExternalUrl({
        url: 'https://news.ycombinator.com/item?id=42&utm_source=rss',
        external_url:
          'https://publisher.example/story?utm_source=hn&utm_medium=social&fbclid=fb1&gclid=g1&dclid=d1&msclkid=m1&mc_cid=c1&mc_eid=e1&ref=main&source=feed&id=99#section',
      }),
    ).toBe(
      'https://publisher.example/story?ref=main&source=feed&id=99#section',
    );

    expect(
      resolveArticlePrimaryExternalUrl({
        url: 'https://publisher.example/fallback?utm_campaign=weekly&gclid=g2&page=2',
        external_url: '',
      }),
    ).toBe('https://publisher.example/fallback?page=2');

    expect(
      resolveArticleDiscussionUrl({
        url: 'https://publisher.example/story',
        comments_url:
          'https://news.ycombinator.com/item?id=100&utm_source=rss&fbclid=fb2',
      }),
    ).toBe('https://news.ycombinator.com/item?id=100');

    expect(
      resolveArticleDiscussionUrl({
        url: 'https://lobste.rs/s/xyz/story?utm_medium=email&mc_cid=c2&sort=new',
        external_url: 'https://publisher.example/story',
        comments_url: '',
      }),
    ).toBe('https://lobste.rs/s/xyz/story?sort=new');
  });

  it('resolves discoverable linked sites with normalized hosts and preserves the full external URL', () => {
    expect(
      resolveDiscoverableLinkedSite(
        {
          url: 'https://news.ycombinator.com/item?id=123',
          external_url:
            'https://WWW.Substack.Example/p/deep-dive?utm_source=hn&ref=front',
          feed_url: 'https://news.ycombinator.com/rss',
          feed_site_url: 'https://news.ycombinator.com/',
        },
        [
          {
            url: 'https://other.example/rss.xml',
            site_url: 'https://other.example/',
          },
        ],
      ),
    ).toEqual({
      url: 'https://www.substack.example/p/deep-dive?ref=front',
      host: 'substack.example',
    });

    expect(
      resolveDiscoverableLinkedSite({
        url: 'javascript:alert(1)',
        external_url: '',
        feed_url: 'https://news.ycombinator.com/rss',
      }),
    ).toBeNull();
  });

  it('excludes linked sites matching the article feed host (with or without www) or already-subscribed feeds', () => {
    // Matches feed_site_url with www prefix difference
    expect(
      resolveDiscoverableLinkedSite({
        url: 'https://blog.example/posts/1',
        feed_url: 'https://feeds.feedburner.com/blog',
        feed_site_url: 'https://www.Blog.Example/',
      }),
    ).toBeNull();

    // Matches feed_url when feed_site_url is absent
    expect(
      resolveDiscoverableLinkedSite({
        url: 'https://www.blog.example/posts/2',
        feed_url: 'https://blog.example/feed.xml',
        feed_site_url: null,
      }),
    ).toBeNull();

    // Matches a subscribed feed's site_url even when its feed url is on a separate domain
    expect(
      resolveDiscoverableLinkedSite(
        {
          url: 'https://news.ycombinator.com/item?id=456',
          external_url: 'https://www.indie.example/essay',
          feed_url: 'https://news.ycombinator.com/rss',
          feed_site_url: 'https://news.ycombinator.com/',
        },
        [
          {
            url: 'https://feeds.feedburner.com/indie-blog',
            site_url: 'https://indie.example/',
          },
        ],
      ),
    ).toBeNull();

    // Matches a subscribed feed's url host when site_url is absent
    expect(
      resolveDiscoverableLinkedSite(
        {
          url: 'https://lobste.rs/s/abc/post',
          external_url: 'https://indie.example/post',
          feed_url: 'https://lobste.rs/rss',
          feed_site_url: 'https://lobste.rs/',
        },
        [
          {
            url: 'https://www.indie.example/atom.xml',
            site_url: null,
          },
        ],
      ),
    ).toBeNull();
  });

  it('detects link-blog articles only when url and external_url are valid HTTP(S) URLs that differ after normalization', () => {
    // Distinct HTTP(S) URLs (canonical link-blog and link-aggregator posts)
    expect(
      isLinkBlogArticle({
        url: 'https://daringfireball.net/linked/2026/05/10/example-post',
        external_url: 'https://publisher.example/articles/deep-dive',
      }),
    ).toBe(true);
    expect(
      isLinkBlogArticle({
        url: 'http://kottke.org/26/05/linked-story',
        external_url: 'https://destination.example/story',
      }),
    ).toBe(true);
    expect(
      isLinkBlogArticle({
        url: 'https://blog.example/links/123',
        external_url: 'https://blog.example/essays/other',
      }),
    ).toBe(true);

    // Missing or empty external_url
    expect(
      isLinkBlogArticle({
        url: 'https://blog.example/posts/regular',
        external_url: null,
      }),
    ).toBe(false);
    expect(
      isLinkBlogArticle({
        url: 'https://blog.example/posts/regular',
        external_url: '   ',
      }),
    ).toBe(false);

    // Same URL after normalization (trailing slash, hash, host case, tracking params)
    expect(
      isLinkBlogArticle({
        url: 'https://Example.COM/posts/1/?utm_source=rss#top',
        external_url: 'https://example.com/posts/1',
      }),
    ).toBe(false);

    // Invalid, non-HTTP(S), or credentialed URLs
    expect(
      isLinkBlogArticle({
        url: 'javascript:alert(1)',
        external_url: 'https://publisher.example/story',
      }),
    ).toBe(false);
    expect(
      isLinkBlogArticle({
        url: 'https://daringfireball.net/linked/2026/05/10/example',
        external_url: 'mailto:editor@example.com',
      }),
    ).toBe(false);
    expect(
      isLinkBlogArticle({
        url: 'https://daringfireball.net/linked/2026/05/10/example',
        external_url: 'not-a-url',
      }),
    ).toBe(false);
    expect(
      isLinkBlogArticle({
        url: 'https://reader@daringfireball.net/linked/2026/05/10/example',
        external_url: 'https://publisher.example/story',
      }),
    ).toBe(false);
  });

  it('resolves a safe, tracking-stripped feed post permalink', () => {
    expect(
      resolveArticleFeedPermalink({
        url: 'https://daringfireball.net/linked/2026/05/10/example?utm_source=rss&page=1',
      }),
    ).toBe('https://daringfireball.net/linked/2026/05/10/example?page=1');
    expect(
      resolveArticleFeedPermalink({
        url: 'javascript:alert(1)',
      }),
    ).toBe('');
  });

  it('builds valid encoded /search?q=author:"..." links and skips empty or unsearchable authors', () => {
    expect(buildAuthorSearchHref('Jane Doe')).toBe(
      '/search?q=author%3A%22Jane%20Doe%22',
    );
    expect(buildAuthorSearchHref('  José García  ')).toBe(
      '/search?q=author%3A%22Jos%C3%A9%20Garc%C3%ADa%22',
    );
    expect(buildAuthorSearchHref('Jane "The Boss" Doe')).toBe(
      '/search?q=author%3A%22Jane%20%22%22The%20Boss%22%22%20Doe%22',
    );
    expect(buildAuthorSearchHref('Jane " The Boss " Doe')).toBe(
      '/search?q=author%3A%22Jane%20%22%22%20The%20Boss%20%22%22%20Doe%22',
    );

    // Every generated link must decode into a valid search query without throwing SearchQueryError
    for (const author of [
      'Jane Doe',
      'José García',
      'Jane "The Boss" Doe',
      'Jane " The Boss " Doe',
      '"Jane Doe"',
      '" Jane Doe "',
      "O'Reilly & Associates (Ed.)",
    ]) {
      const href = buildAuthorSearchHref(author);
      expect(href).not.toBeNull();
      const parsedUrl = new URL(`http://localhost${href!}`);
      const q = parsedUrl.searchParams.get('q');
      expect(q).toBeTruthy();
      const parsed = parseSearchQuery(q!);
      expect(parsed.filters.author).toHaveLength(1);
    }

    // Empty, whitespace, punctuation-only, or overly long authors return null
    expect(buildAuthorSearchHref(null)).toBeNull();
    expect(buildAuthorSearchHref(undefined)).toBeNull();
    expect(buildAuthorSearchHref('')).toBeNull();
    expect(buildAuthorSearchHref('   ')).toBeNull();
    expect(buildAuthorSearchHref('---')).toBeNull();
    expect(buildAuthorSearchHref('""')).toBeNull();
    expect(buildAuthorSearchHref('... ! @ #')).toBeNull();
    expect(buildAuthorSearchHref('a'.repeat(MAX_SEARCH_LENGTH))).toBeNull();
  });

  it('extracts unique HTTP(S) links, strips tracking params, excludes fragments and credentials, and computes fallback labels', () => {
    const credentialedUrl = [
      'https://',
      'reader',
      ':',
      'example-token',
      '@private.example/secret',
    ].join('');
    const links = extractArticleLinksFromCandidates(
      [
        { href: '#footnote-1', text: 'Footnote 1' },
        {
          href: 'https://newsletter.example/digest#section-2',
          text: 'Jump to section 2',
        },
        { href: 'mailto:editor@example.com', text: 'Email us' },
        { href: 'tel:+15551234567', text: 'Call us' },
        { href: 'javascript:void(0)', text: 'Noop' },
        { href: 'ftp://files.example/archive.zip', text: 'FTP archive' },
        { href: credentialedUrl, text: 'Secret' },
        {
          href: 'https://www.Alpha.example/posts/deep-dive/?utm_source=rss&utm_medium=email&id=42',
          text: '  Deep   Dive\n  Guide ',
        },
        {
          href: 'https://www.alpha.example/posts/deep-dive?fbclid=abc123&id=42#comments',
          text: 'Duplicate with tracking',
        },
        {
          href: 'https://beta.example/docs/getting-started/',
          text: '   ',
        },
        {
          href: 'https://www.gamma.example/',
          text: '',
        },
        {
          href: 'https://delta.example/paper',
          text: '',
        },
        {
          href: 'https://delta.example/paper?utm_campaign=digest',
          text: 'Read the full paper',
        },
        {
          href: '/related/story?utm_source=newsletter',
          text: 'Related story',
        },
      ],
      {
        articleUrl: 'https://newsletter.example/digest',
      },
    );

    expect(links).toEqual([
      {
        url: 'https://www.alpha.example/posts/deep-dive/?id=42',
        normalizedUrl: 'https://www.alpha.example/posts/deep-dive?id=42',
        label: 'Deep Dive Guide',
        host: 'alpha.example',
      },
      {
        url: 'https://beta.example/docs/getting-started/',
        normalizedUrl: 'https://beta.example/docs/getting-started',
        label: 'beta.example/docs/getting-started',
        host: 'beta.example',
      },
      {
        url: 'https://www.gamma.example/',
        normalizedUrl: 'https://www.gamma.example/',
        label: 'gamma.example',
        host: 'gamma.example',
      },
      {
        url: 'https://delta.example/paper',
        normalizedUrl: 'https://delta.example/paper',
        label: 'Read the full paper',
        host: 'delta.example',
      },
      {
        url: 'https://newsletter.example/related/story',
        normalizedUrl: 'https://newsletter.example/related/story',
        label: 'Related story',
        host: 'newsletter.example',
      },
    ]);
  });

  it('extracts links from a DOM container while skipping data-tts-ignore and data-timestamp anchors', () => {
    const fakeAnchors = [
      {
        getAttribute: (name: string) =>
          name === 'href' ? 'https://first.example/a?utm_source=feed' : null,
        textContent: 'First link',
        hasAttribute: () => false,
        closest: () => null,
      },
      {
        getAttribute: (name: string) =>
          name === 'href' ? 'https://ignored.example/tts' : null,
        textContent: 'Ignored UI link',
        hasAttribute: () => false,
        closest: (selector: string) =>
          selector === '[data-tts-ignore]' ? ({} as Element) : null,
      },
      {
        getAttribute: (name: string) =>
          name === 'href' ? 'https://ignored.example/ts' : null,
        textContent: '01:23',
        hasAttribute: (name: string) => name === 'data-timestamp',
        closest: () => null,
      },
    ];
    const container = {
      querySelectorAll: () => fakeAnchors,
    } as unknown as ParentNode;

    expect(extractArticleLinks(container)).toEqual([
      {
        url: 'https://first.example/a',
        normalizedUrl: 'https://first.example/a',
        label: 'First link',
        host: 'first.example',
      },
    ]);
    expect(extractArticleLinks(null)).toEqual([]);
  });
});
