import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetchFeed } from '#lib/server/feed/fetcher.ts';
import { renderContent } from '#lib/utils/format.ts';
import {
  isRedditUrl,
  normalizeRedditUrl,
  extractBestRedditImage,
  parseRedditPost,
  fetchRedditSource,
} from './reddit';

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi
      .fn()
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
  },
}));

vi.mock('#lib/server/feed/fetcher.ts', async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    fetchFeed: vi.fn(),
  };
});

describe('isRedditUrl', () => {
  it('matches common Reddit hosts including sh.reddit.com and np.reddit.com', () => {
    expect(isRedditUrl('https://reddit.com/r/codex')).toBe(true);
    expect(isRedditUrl('https://www.reddit.com/r/codex')).toBe(true);
    expect(isRedditUrl('https://old.reddit.com/r/codex')).toBe(true);
    expect(isRedditUrl('https://new.reddit.com/r/codex')).toBe(true);
    expect(isRedditUrl('https://m.reddit.com/r/codex')).toBe(true);
    expect(isRedditUrl('https://sh.reddit.com/r/codex')).toBe(true);
    expect(isRedditUrl('https://np.reddit.com/r/codex')).toBe(true);
  });

  it('rejects non-Reddit URLs', () => {
    expect(isRedditUrl('https://example.com/rss')).toBe(false);
    expect(isRedditUrl('https://news.ycombinator.com')).toBe(false);
    expect(
      isRedditUrl('https://reddit-proxy.steven-619.workers.dev/r/codex'),
    ).toBe(false);
    expect(isRedditUrl('not-a-url')).toBe(false);
  });
});

describe('normalizeRedditUrl', () => {
  it('normalizes subreddit default feed', () => {
    const r = normalizeRedditUrl('https://reddit.com/r/codex');
    expect(r.redditKind).toBe('subreddit');
    expect(r.fetchUrl).toBe('https://www.reddit.com/r/codex/new.rss?limit=25');
  });

  it('normalizes www subreddit with trailing slash', () => {
    const r = normalizeRedditUrl('https://www.reddit.com/r/codex/');
    expect(r.fetchUrl).toBe('https://www.reddit.com/r/codex/new.rss?limit=25');
  });

  it('normalizes subreddit listing feeds', () => {
    expect(
      normalizeRedditUrl('https://www.reddit.com/r/codex/new').fetchUrl,
    ).toBe('https://www.reddit.com/r/codex/new.rss?limit=25');
    expect(
      normalizeRedditUrl('https://www.reddit.com/r/codex/hot').fetchUrl,
    ).toBe('https://www.reddit.com/r/codex/hot.rss?limit=25');
    expect(
      normalizeRedditUrl('https://www.reddit.com/r/codex/top').fetchUrl,
    ).toBe('https://www.reddit.com/r/codex/top.rss?limit=25');
    expect(
      normalizeRedditUrl('https://www.reddit.com/r/codex/rising').fetchUrl,
    ).toBe('https://www.reddit.com/r/codex/rising.rss?limit=25');
  });

  it('preserves query params like t and limit', () => {
    const r = normalizeRedditUrl('https://old.reddit.com/r/codex/top?t=week');
    expect(r.fetchUrl).toBe(
      'https://www.reddit.com/r/codex/top.rss?t=week&limit=25',
    );
  });

  it('does not override existing limit', () => {
    const r = normalizeRedditUrl('https://www.reddit.com/r/codex.rss?limit=50');
    expect(r.fetchUrl).toBe('https://www.reddit.com/r/codex/new.rss?limit=50');
  });

  it('normalizes Reddit search', () => {
    const r = normalizeRedditUrl('https://www.reddit.com/search?q=openclaw');
    expect(r.redditKind).toBe('search');
    expect(r.fetchUrl).toBe(
      'https://www.reddit.com/search.rss?q=openclaw&limit=25',
    );
    expect(r.query).toBe('openclaw');
  });

  it('normalizes subreddit search', () => {
    const r = normalizeRedditUrl(
      'https://www.reddit.com/r/selfhosted/search?q=caprover&restrict_sr=1',
    );
    expect(r.redditKind).toBe('search');
    expect(r.fetchUrl).toBe(
      'https://www.reddit.com/r/selfhosted/search.rss?q=caprover&restrict_sr=1&limit=25',
    );
    expect(r.subreddit).toBe('selfhosted');
    expect(r.query).toBe('caprover');
  });

  it('normalizes user feeds', () => {
    expect(
      normalizeRedditUrl('https://www.reddit.com/user/spez').fetchUrl,
    ).toBe('https://www.reddit.com/user/spez.rss?limit=25');
    expect(
      normalizeRedditUrl('https://www.reddit.com/user/spez/submitted').fetchUrl,
    ).toBe('https://www.reddit.com/user/spez/submitted.rss?limit=25');
    expect(
      normalizeRedditUrl('https://www.reddit.com/user/spez/comments').fetchUrl,
    ).toBe('https://www.reddit.com/user/spez/comments.rss?limit=25');
  });

  it('normalizes comments / single post', () => {
    const r = normalizeRedditUrl(
      'https://www.reddit.com/r/codex/comments/abc123/example_post_title',
    );
    expect(r.redditKind).toBe('comments');
    expect(r.fetchUrl).toBe(
      'https://www.reddit.com/r/codex/comments/abc123/example_post_title.rss',
    );
    expect(r.subreddit).toBe('codex');
  });

  it('preserves multireddits and controversial/best/case-insensitive listings', () => {
    expect(
      normalizeRedditUrl('https://www.reddit.com/user/alice/m/tech').fetchUrl,
    ).toBe('https://www.reddit.com/user/alice/m/tech.rss?limit=25');
    expect(
      normalizeRedditUrl('https://www.reddit.com/u/alice/m/tech/top').fetchUrl,
    ).toBe('https://www.reddit.com/u/alice/m/tech/top.rss?limit=25');
    expect(
      normalizeRedditUrl('https://sh.reddit.com/r/codex/controversial')
        .fetchUrl,
    ).toBe('https://www.reddit.com/r/codex/controversial.rss?limit=25');
    expect(
      normalizeRedditUrl('https://np.reddit.com/r/codex/BEST').fetchUrl,
    ).toBe('https://www.reddit.com/r/codex/best.rss?limit=25');
    expect(
      normalizeRedditUrl('https://www.reddit.com/r/codex/Top?t=week').fetchUrl,
    ).toBe('https://www.reddit.com/r/codex/top.rss?t=week&limit=25');
  });

  it('canonicalizes normalizedUrl across equivalent subreddit variants and collapses /new while keeping non-new listings distinct', () => {
    const bareVariants = [
      'https://reddit.com/r/selfhosted',
      'https://www.reddit.com/r/selfhosted/',
      'https://old.reddit.com/r/selfhosted.rss',
      'https://www.reddit.com/r/selfhosted/new',
      'https://sh.reddit.com/r/selfhosted/new.json/',
      'https://np.reddit.com/r/SelfHosted/NEW',
    ];
    for (const variant of bareVariants) {
      const normalized = normalizeRedditUrl(variant);
      expect(normalized.normalizedUrl).toBe(
        'https://www.reddit.com/r/selfhosted',
      );
      expect(normalized.fetchUrl.toLowerCase()).toBe(
        'https://www.reddit.com/r/selfhosted/new.rss?limit=25',
      );
    }

    expect(
      normalizeRedditUrl('https://old.reddit.com/r/selfhosted/hot/'),
    ).toMatchObject({
      normalizedUrl: 'https://www.reddit.com/r/selfhosted/hot',
      fetchUrl: 'https://www.reddit.com/r/selfhosted/hot.rss?limit=25',
    });
    expect(
      normalizeRedditUrl('https://sh.reddit.com/r/selfhosted/Top.rss?t=week'),
    ).toMatchObject({
      normalizedUrl: 'https://www.reddit.com/r/selfhosted/top?t=week',
      fetchUrl: 'https://www.reddit.com/r/selfhosted/top.rss?t=week&limit=25',
    });
    expect(
      normalizeRedditUrl(
        'https://old.reddit.com/r/selfhosted/search.rss/?q=caprover&restrict_sr=1',
      ),
    ).toMatchObject({
      normalizedUrl:
        'https://www.reddit.com/r/selfhosted/search?q=caprover&restrict_sr=1',
      fetchUrl:
        'https://www.reddit.com/r/selfhosted/search.rss?q=caprover&restrict_sr=1&limit=25',
    });
    expect(
      normalizeRedditUrl('https://old.reddit.com/search.json/?q=openclaw'),
    ).toMatchObject({
      normalizedUrl: 'https://www.reddit.com/search?q=openclaw',
      fetchUrl: 'https://www.reddit.com/search.rss?q=openclaw&limit=25',
    });
    expect(
      normalizeRedditUrl('https://old.reddit.com/user/spez/submitted.rss/'),
    ).toMatchObject({
      normalizedUrl: 'https://www.reddit.com/user/spez/submitted',
      fetchUrl: 'https://www.reddit.com/user/spez/submitted.rss?limit=25',
    });
    expect(
      normalizeRedditUrl(
        'https://old.reddit.com/r/codex/comments/abc123/example_post_title.rss/',
      ),
    ).toMatchObject({
      normalizedUrl:
        'https://www.reddit.com/r/codex/comments/abc123/example_post_title',
      fetchUrl:
        'https://www.reddit.com/r/codex/comments/abc123/example_post_title.rss',
    });
  });
});

describe('extractBestRedditImage', () => {
  it('extracts preview source image', () => {
    const post = {
      preview: {
        images: [
          {
            source: { url: 'https://example.com/img.jpg' },
            resolutions: [{ url: 'https://example.com/small.jpg' }],
          },
        ],
      },
    };
    expect(extractBestRedditImage(post)).toBe('https://example.com/img.jpg');
  });

  it('falls back to thumbnail when valid', () => {
    const post = { thumbnail: 'https://b.thumbs.redditmedia.com/x.jpg' };
    expect(extractBestRedditImage(post)).toBe(
      'https://b.thumbs.redditmedia.com/x.jpg',
    );
  });

  it('skips default thumbnails', () => {
    const post = { thumbnail: 'self' };
    expect(extractBestRedditImage(post)).toBeUndefined();
  });

  it('extracts gallery media metadata', () => {
    const post = {
      media_metadata: {
        abc: { s: { u: 'https://example.com/gallery.jpg' } },
      },
    };
    expect(extractBestRedditImage(post)).toBe(
      'https://example.com/gallery.jpg',
    );
  });
});

describe('parseRedditPost', () => {
  it('maps a self-post correctly', () => {
    const post = {
      id: 'abc123',
      title: 'Hello world',
      permalink: '/r/test/comments/abc123/hello_world/',
      author: 'alice',
      selftext: 'This is the body.',
      selftext_html: null,
      is_self: true,
      created_utc: 1710000000,
      subreddit: 'test',
      score: 42,
      num_comments: 7,
      upvote_ratio: 0.95,
      over_18: false,
      spoiler: false,
      stickied: false,
      locked: false,
      link_flair_text: 'Discussion',
      domain: 'self.test',
      preview: null,
      thumbnail: null,
      media_metadata: null,
    };

    const item = parseRedditPost(post);
    expect(item.guid).toBe('t3_abc123');
    expect(item.url).toBe(
      'https://www.reddit.com/r/test/comments/abc123/hello_world/',
    );
    expect(item.title).toBe('Hello world');
    expect(item.author).toBe('u/alice');
    expect(item.content).toBe('<p>This is the body.</p>');
    expect(item.summary).toBe('<p>This is the body.</p>');
    expect(item.categories).toEqual(['r/test', 'Discussion']);
    expect(item.publishedAt?.toISOString()).toBe(
      new Date(1710000000 * 1000).toISOString(),
    );
  });

  it('maps a link post correctly', () => {
    const post = {
      id: 'def456',
      title: 'Cool article',
      permalink: '/r/test/comments/def456/cool_article/',
      author: 'bob',
      selftext: '',
      selftext_html: null,
      is_self: false,
      url: 'https://example.com/article',
      created_utc: 1710000000,
      subreddit: 'test',
      domain: 'example.com',
      preview: null,
      thumbnail: null,
      media_metadata: null,
    };

    const item = parseRedditPost(post);
    expect(item.guid).toBe('t3_def456');
    expect(item.url).toBe(
      'https://www.reddit.com/r/test/comments/def456/cool_article/',
    );
    expect(item.content).toBeUndefined();
    expect(item.summary).toBe('Cool article');
  });

  it('handles missing author and dates', () => {
    const post = {
      id: 'ghi789',
      title: 'No author',
      permalink: '/r/test/comments/ghi789/no_author/',
      is_self: true,
      selftext: '',
      created_utc: null,
      subreddit: null,
      preview: null,
      thumbnail: null,
      media_metadata: null,
    };

    const item = parseRedditPost(post);
    expect(item.guid).toBe('t3_ghi789');
    expect(item.author).toBeUndefined();
    expect(item.publishedAt).toBeUndefined();
    expect(item.categories).toEqual([]);
  });

  it('maps t1 comments meaningfully, absolutizes crosspost URLs, sanitizes HTML, and caps summary at 500 chars', () => {
    const comment = parseRedditPost(
      {
        id: 'com1',
        author: 'carol',
        subreddit: 'rust',
        link_title: 'Async &amp; Await in Rust &#8212; 2026',
        permalink: '/r/rust/comments/abc/async_rust/com1/',
        body:
          '<p>Great <b>insight</b></p><script>alert(1)</script> ' +
          'x'.repeat(550),
        created_utc: 1710000000,
      },
      't1',
    );
    expect(comment.guid).toBe('t1_com1');
    expect(comment.title).toBe('/u/carol on Async & Await in Rust — 2026');
    expect(comment.content).toContain('<b>insight</b>');
    expect(comment.content).not.toContain('script');
    expect(comment.summary?.length).toBeLessThanOrEqual(500);

    const crosspost = parseRedditPost({
      id: 'xp1',
      title: 'Crosspost',
      permalink: '/r/b/comments/xp1/crosspost/',
      url: '/r/a/comments/orig/original_post/',
      is_self: false,
      selftext: '',
    });
    expect(crosspost.guid).toBe('t3_xp1');
    expect(crosspost.externalUrl).toBe(
      'https://www.reddit.com/r/a/comments/orig/original_post/',
    );
  });

  it('decodes HTML entities in post titles, category flairs, selftext_html, and body_html before sanitization', () => {
    const selfPost = parseRedditPost(
      {
        id: 'htmlpost1',
        title:
          'Rust &amp; Go: Vec&lt;T&gt; &#8212; &quot;2026&quot; &#39;Guide&#39;',
        permalink: '/r/rust/comments/htmlpost1/rust_go/',
        author: 'dana',
        subreddit: 'rust',
        link_flair_text: 'Q&amp;A &lt;Types&gt;',
        is_self: true,
        selftext: 'Fallback text that should not override selftext_html',
        selftext_html:
          '&lt;!-- SC_OFF --&gt;&lt;div class="md"&gt;&lt;p&gt;Docs: &lt;a href="https://example.com/spec?a=1&amp;amp;b=2"&gt;https://example.com/spec?a=1&amp;amp;b=2&lt;/a&gt; and Vec&amp;lt;String&amp;gt; or &lt;code&gt;Result&amp;lt;Vec&amp;lt;u8&amp;gt;, Error&amp;gt;&lt;/code&gt;&lt;/p&gt;\n&lt;pre&gt;&lt;code&gt;&amp;lt;div class="card"&amp;gt;\n  &amp;lt;script&amp;gt;console.log("safe");&amp;lt;/script&amp;gt;\n&amp;lt;/div&amp;gt;\n&lt;/code&gt;&lt;/pre&gt;&lt;script&gt;alert("xss")&lt;/script&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt;',
      },
      't3',
    );

    expect(selfPost.guid).toBe('t3_htmlpost1');
    expect(selfPost.title).toBe('Rust & Go: Vec<T> — "2026" \'Guide\'');
    expect(selfPost.categories).toEqual(['r/rust', 'Q&A <Types>']);

    const readerHtml = renderContent(selfPost.content, selfPost.url);
    expect(readerHtml).toContain('href="https://example.com/spec?a=1&amp;b=2"');
    expect(readerHtml).toContain('Vec&lt;String&gt;');
    expect(readerHtml).toContain(
      '<code>Result&lt;Vec&lt;u8&gt;, Error&gt;</code>',
    );
    expect(readerHtml).toContain(
      '&lt;script&gt;console.log("safe");&lt;/script&gt;',
    );
    expect(readerHtml).not.toContain('alert("xss")');
    expect(readerHtml).not.toMatch(/<script\b/i);

    const htmlComment = parseRedditPost(
      {
        id: 'htmlcom1',
        author: 'erin',
        subreddit: 'typescript',
        link_title: 'Type &amp; Value Spaces',
        permalink: '/r/typescript/comments/p1/type_value/htmlcom1/',
        body: 'Raw body',
        body_html:
          '&lt;div class="md"&gt;&lt;p&gt;Prefer &lt;code&gt;Promise&amp;lt;ReadonlyArray&amp;lt;string&amp;gt;&amp;gt;&lt;/code&gt;&lt;/p&gt;&lt;/div&gt;',
      },
      't1',
    );
    expect(htmlComment.guid).toBe('t1_htmlcom1');
    expect(htmlComment.title).toBe('/u/erin on Type & Value Spaces');
    expect(renderContent(htmlComment.content, htmlComment.url)).toContain(
      '<code>Promise&lt;ReadonlyArray&lt;string&gt;&gt;</code>',
    );
  });

  it('converts raw Markdown via formatContent so autolinks, generic types, and fenced HTML code blocks survive sanitization', () => {
    const mdPost = parseRedditPost({
      id: 'mdpost1',
      title: 'Markdown Fallback &amp; Generics',
      permalink: '/r/rust/comments/mdpost1/markdown_fallback/',
      author: 'frank',
      subreddit: 'rust',
      is_self: true,
      selftext_html: null,
      selftext: [
        'Spec: &lt;https://example.com/docs?x=1&amp;y=2&gt; and https://example.com/guide',
        '',
        'Compare Result&lt;Vec&lt;String&gt;, Error&gt; with `HashMap&lt;String, Option&lt;u8&gt;&gt;`:',
        '',
        '```html',
        '&lt;section class="demo"&gt;',
        '  &lt;script&gt;window.demo = true;&lt;/script&gt;',
        '  &lt;CustomCard /&gt;',
        '&lt;/section&gt;',
        '```',
        '',
        '&lt;script&gt;window.pwned = true;&lt;/script&gt;',
      ].join('\n'),
    });

    const rendered = renderContent(mdPost.content, mdPost.url);
    expect(rendered).toContain('href="https://example.com/docs?x=1&amp;y=2"');
    expect(rendered).toContain('href="https://example.com/guide"');
    expect(rendered).toContain('Result&lt;Vec&lt;String&gt;, Error&gt;');
    expect(rendered).toContain(
      '<code>HashMap&lt;String, Option&lt;u8&gt;&gt;</code>',
    );
    expect(rendered).toContain(
      '&lt;script&gt;window.demo = true;&lt;/script&gt;',
    );
    expect(rendered).toContain('&lt;CustomCard /&gt;');
    expect(rendered).not.toContain('window.pwned');
    expect(rendered).not.toMatch(/<script\b/i);
  });
});

describe('fetchRedditSource', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
    vi.mocked(fetchFeed).mockResolvedValue({
      success: false,
      items: [],
      error: 'Default RSS failure for JSON tests',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns success with items for a valid listing', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () =>
        JSON.stringify({
          data: {
            children: [
              {
                data: {
                  id: 'x1',
                  title: 'Post 1',
                  permalink: '/r/test/comments/x1/post1/',
                  author: 'a',
                  selftext: 'Body',
                  is_self: true,
                  created_utc: 1710000000,
                  subreddit: 'test',
                  preview: null,
                  thumbnail: null,
                  media_metadata: null,
                },
              },
            ],
          },
        }),
    });
    vi.stubGlobal('fetch', mockFetch);

    const source = normalizeRedditUrl('https://reddit.com/r/test');
    const result = await fetchRedditSource(source);

    expect(result.success).toBe(true);
    expect(result.items.length).toBe(1);
    expect(result.items[0].title).toBe('Post 1');
    expect(result.title).toBe('r/test');
  });

  it('handles comments endpoint array shape', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () =>
        JSON.stringify([
          {
            data: {
              children: [
                {
                  data: {
                    id: 'c1',
                    title: 'Comment Post',
                    permalink: '/r/test/comments/c1/comment_post/',
                    author: 'a',
                    selftext: 'OP text',
                    is_self: true,
                    created_utc: 1710000000,
                    subreddit: 'test',
                    preview: null,
                    thumbnail: null,
                    media_metadata: null,
                  },
                },
              ],
            },
          },
          {
            data: {
              children: [
                {
                  data: {
                    id: 'c2',
                    author: 'b',
                    body: 'Nice post',
                    score: 5,
                    created_utc: 1710000100,
                  },
                },
              ],
            },
          },
        ]),
    });
    vi.stubGlobal('fetch', mockFetch);

    const source = normalizeRedditUrl(
      'https://reddit.com/r/test/comments/c1/comment_post',
    );
    const result = await fetchRedditSource(source);

    expect(result.success).toBe(true);
    expect(result.items.length).toBe(1);
    expect(result.items[0].summary).toContain('Top comments:');
    expect(result.items[0].summary).toContain('Nice post');
  });

  it('returns structured error on 429', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers(),
      text: async () => '',
    });
    vi.stubGlobal('fetch', mockFetch);

    const source = normalizeRedditUrl('https://reddit.com/r/test');
    const result = await fetchRedditSource(source);

    expect(result.success).toBe(false);
    expect(result.httpStatus).toBe(429);
    expect(result.error).toContain('rate limiting');
  });

  it('tries RSS first and returns it if successful', async () => {
    vi.mocked(fetchFeed).mockResolvedValue({
      success: true,
      items: [{ title: 'RSS Post', url: 'https://reddit.com/post' } as any],
    });

    const source = normalizeRedditUrl('https://reddit.com/r/test');
    const result = await fetchRedditSource(source);

    expect(result.success).toBe(true);
    expect(result.items[0].title).toBe('RSS Post');
    expect(fetchFeed).toHaveBeenCalledWith(
      expect.stringContaining('.rss'),
      expect.anything(),
    );
  });

  it('falls back to JSON if RSS fetch returns no items', async () => {
    vi.mocked(fetchFeed).mockResolvedValue({
      success: true,
      items: [],
    });

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () =>
        JSON.stringify({
          data: {
            children: [
              {
                data: {
                  id: 'j1',
                  title: 'JSON Post',
                  permalink: '/r/test/comments/j1/p1/',
                  is_self: true,
                  subreddit: 'test',
                },
              },
            ],
          },
        }),
    });
    vi.stubGlobal('fetch', mockFetch);

    const source = normalizeRedditUrl('https://reddit.com/r/test');
    const result = await fetchRedditSource(source);

    expect(result.success).toBe(true);
    expect(result.items[0].title).toBe('JSON Post');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('.json'),
      expect.anything(),
    );
  });

  it('returns structured error on 403 if both RSS and JSON fail', async () => {
    vi.mocked(fetchFeed).mockResolvedValue({
      success: false,
      items: [],
      error: 'RSS failed',
    });

    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      headers: new Headers(),
      text: async () => 'Blocked',
    });
    vi.stubGlobal('fetch', mockFetch);

    const source = normalizeRedditUrl('https://reddit.com/r/test');
    const result = await fetchRedditSource(source);

    expect(result.success).toBe(false);
    expect(result.httpStatus).toBe(403);
    expect(result.error).toContain('blocked');
  });

  it('returns structured error on HTML response', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/html' }),
      text: async () => '<html><body>Reddit</body></html>',
    });
    vi.stubGlobal('fetch', mockFetch);

    const source = normalizeRedditUrl('https://reddit.com/r/test');
    const result = await fetchRedditSource(source);

    expect(result.success).toBe(false);
    expect(result.error).toContain('did not return a readable JSON feed');
  });

  it('returns structured error on malformed JSON', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => 'not json',
    });
    vi.stubGlobal('fetch', mockFetch);

    const source = normalizeRedditUrl('https://reddit.com/r/test');
    const result = await fetchRedditSource(source);

    expect(result.success).toBe(false);
    expect(result.error).toContain('did not return a readable JSON feed');
  });

  it('returns success with empty items for empty listing', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ data: { children: [] } }),
    });
    vi.stubGlobal('fetch', mockFetch);

    const source = normalizeRedditUrl('https://reddit.com/r/test');
    const result = await fetchRedditSource(source);

    expect(result.success).toBe(true);
    expect(result.items.length).toBe(0);
  });

  it('returns structured error on network failure', async () => {
    const mockFetch = vi.fn().mockRejectedValue(new Error('Network error'));
    vi.stubGlobal('fetch', mockFetch);

    const source = normalizeRedditUrl('https://reddit.com/r/test');
    const result = await fetchRedditSource(source);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Network error');
  });

  it('skips JSON fallback when shared deadline aborts during RSS fetch', async () => {
    const controller = new AbortController();
    vi.mocked(fetchFeed).mockImplementationOnce(async () => {
      controller.abort();
      return { success: false, items: [], error: 'Timed out' };
    });
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);

    const source = normalizeRedditUrl('https://reddit.com/r/test');
    const result = await fetchRedditSource(source, {
      deadline: controller.signal,
    });

    expect(result.success).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
