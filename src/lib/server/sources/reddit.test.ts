import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import {
  attachLazySanitizedBodies,
  fetchFeed,
} from '#lib/server/feed/fetcher.ts';
import { renderContent } from '#lib/utils/format.ts';
import {
  isRedditUrl,
  normalizeRedditUrl,
  extractBestRedditImage,
  parseRedditPost,
  fetchRedditSource,
} from './reddit';

const archiveMocks = vi.hoisted(() => ({
  fetchPublisherArticle: vi.fn(),
  fetchArchivedArticle: vi.fn(),
  isGarbageContent: vi.fn(() => false),
}));

const fetcherActual = vi.hoisted(() => ({
  fetchFeed: undefined as unknown as typeof fetchFeed,
}));

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi
      .fn()
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
  },
}));

vi.mock('#lib/server/archive.ts', () => archiveMocks);
vi.mock('#lib/server/poller.ts', () => ({
  wakePoller: vi.fn(),
}));
vi.mock('#lib/server/webhooks.ts', () => ({
  dispatchWebhookEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('#lib/server/realtime.ts', () => ({
  broadcast: vi.fn(),
}));

vi.mock('#lib/server/feed/fetcher.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/feed/fetcher.ts')>();
  fetcherActual.fetchFeed = actual.fetchFeed;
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

  it('decodes preview and gallery image URL entities in a single pass', () => {
    expect(
      extractBestRedditImage({
        preview: {
          images: [
            {
              source: {
                url: 'https://preview.redd.it/pic.jpg?width=1080&amp;crop=smart&#38;auto=webp&amp;amp;raw=1',
              },
            },
          ],
        },
      }),
    ).toBe(
      'https://preview.redd.it/pic.jpg?width=1080&crop=smart&auto=webp&amp;raw=1',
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
    expect(item.commentsUrl).toBe(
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
    expect(item.externalUrl).toBe('https://example.com/article');
    expect(item.commentsUrl).toBe(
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
    expect(comment.url).toBe(
      'https://www.reddit.com/r/rust/comments/abc/async_rust/com1/',
    );
    expect(comment.commentsUrl).toBe(
      'https://www.reddit.com/r/rust/comments/abc/async_rust/',
    );
    expect(comment.externalUrl).toBeUndefined();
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

  it('decodes selftext_html and body_html once before sanitizeHtml and keeps >500-char escaped code summaries valid', () => {
    const post = parseRedditPost({
      id: 'codepost1',
      author: 'dave',
      subreddit: 'rust',
      title: 'Generics in Rust',
      permalink: '/r/rust/comments/codepost1/generics_in_rust/',
      is_self: true,
      selftext: '',
      selftext_html:
        '&lt;!-- SC_OFF --&gt;&lt;div class="md"&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;pre&gt;&lt;code&gt;fn collect() -&amp;gt; Vec&amp;lt;String&amp;gt; {\n  if a &amp;lt; b &amp;amp;&amp;amp; c &amp;gt; d {}\n}&lt;/code&gt;&lt;/pre&gt;&lt;p&gt;' +
        'y'.repeat(520) +
        '&amp;lt;Tail&amp;gt;&lt;/p&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt;',
    });

    expect(post.content).not.toContain('script');
    expect(post.content).toContain('<pre tabindex="0"><code>');
    expect(post.content).toContain('Vec&lt;String&gt;');
    expect(post.content).toContain('a &lt; b &amp;&amp; c &gt; d');
    expect(post.summary).toBeDefined();
    expect(post.summary).toContain('Vec&lt;String&gt;');
    expect(post.summary).toContain('a &lt; b &amp;&amp; c &gt; d');
    expect(post.summary!.length).toBeLessThanOrEqual(500);
    expect(post.summary).not.toMatch(/&[^;]*$/);

    const commentFromHtml = parseRedditPost(
      {
        id: 'comhtml1',
        author: 'erin',
        subreddit: 'reactjs',
        link_title: 'JSX Patterns',
        permalink: '/r/reactjs/comments/jsx/comhtml1/',
        body_html:
          '&lt;div class="md"&gt;&lt;p&gt;Render &lt;code&gt;&amp;lt;Button variant="primary" /&amp;gt;&lt;/code&gt;&lt;/p&gt;&lt;/div&gt;',
      },
      't1',
    );
    expect(commentFromHtml.url).toBe(
      'https://www.reddit.com/r/reactjs/comments/jsx/comhtml1/',
    );
    expect(commentFromHtml.commentsUrl).toBe(
      'https://www.reddit.com/r/reactjs/comments/jsx/',
    );
    expect(commentFromHtml.externalUrl).toBeUndefined();
    expect(commentFromHtml.content).toContain(
      '<code>&lt;Button variant="primary" /&gt;</code>',
    );
    expect(commentFromHtml.summary).toContain(
      '<code>&lt;Button variant="primary" /&gt;</code>',
    );
  });

  it('populates commentsUrl on posts and omits externalUrl when URL matches thread permalink', () => {
    const linkPost = parseRedditPost({
      id: 'lp1',
      title: 'External Link Post',
      permalink: '/r/programming/comments/lp1/external_link_post/',
      url: 'https://publisher.example/story',
      is_self: false,
      selftext: '',
    });
    expect(linkPost.url).toBe(
      'https://www.reddit.com/r/programming/comments/lp1/external_link_post/',
    );
    expect(linkPost.externalUrl).toBe('https://publisher.example/story');
    expect(linkPost.commentsUrl).toBe(
      'https://www.reddit.com/r/programming/comments/lp1/external_link_post/',
    );

    const selfPostWithUrl = parseRedditPost({
      id: 'sp1',
      title: 'Self Post With Permalink URL',
      permalink: '/r/programming/comments/sp1/self_post/',
      url: 'https://old.reddit.com/r/programming/comments/sp1/self_post',
      is_self: false,
      selftext: 'Discussion text',
    });
    expect(selfPostWithUrl.externalUrl).toBeUndefined();
    expect(selfPostWithUrl.commentsUrl).toBe(
      'https://www.reddit.com/r/programming/comments/sp1/self_post/',
    );
  });

  it('prefers post.name fullnames, decodes HTML entities in title/link_title/flair, and preserves comment title fallbacks', () => {
    const postFromName = parseRedditPost({
      id: 'ignored',
      name: 't3_real99',
      title: 'AT&amp;T &mdash; &ldquo;Q&amp;A&rdquo; &#39;2026&#39;',
      permalink: '/r/telecom/comments/real99/att_qa/',
      is_self: true,
      subreddit: 'telecom',
      link_flair_text: 'News &amp; Policy &#x2014; Official',
    });
    expect(postFromName.guid).toBe('t3_real99');
    expect(postFromName.title).toBe("AT&T — “Q&A” '2026'");
    expect(postFromName.categories).toEqual([
      'r/telecom',
      'News & Policy — Official',
    ]);

    const commentFromName = parseRedditPost({
      id: 'c99',
      name: 't1_c99',
      author: '/u/dave',
      link_title: 'Rust &amp; WebAssembly &quot;Guide&quot;',
      permalink: '/r/rust/comments/p1/rust_wasm/c99/',
      body: 'Nice writeup',
      subreddit: 'rust',
    });
    expect(commentFromName.guid).toBe('t1_c99');
    expect(commentFromName.title).toBe('/u/dave on Rust & WebAssembly "Guide"');
    expect(commentFromName.author).toBe('u/dave');

    const anonymousComment = parseRedditPost(
      {
        id: 'c100',
        link_title: 'Thread &amp; Topic',
        permalink: '/r/rust/comments/p1/thread/c100/',
        body: 'No author field',
      },
      't1',
    );
    expect(anonymousComment.guid).toBe('t1_c100');
    expect(anonymousComment.title).toBe('Comment on: Thread & Topic');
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

  it('preserves multi-backtick code spans, indented and unclosed fenced blocks, autolinks, void/structural tags, and 6-level nested generics', () => {
    const mdPost = parseRedditPost({
      id: 'mdpost2',
      title: 'Edge Cases in Reddit Markdown',
      permalink: '/r/rust/comments/mdpost2/edge_cases/',
      author: 'grace',
      subreddit: 'rust',
      is_self: true,
      selftext_html: null,
      selftext: [
        'Nested 6 levels: Outer&lt;L2&lt;L3&lt;L4&lt;L5&lt;L6&lt;u8&gt;&gt;&gt;&gt;&gt;, Error&gt; and Result&lt;Vec&lt;Option&lt;u8&gt;&gt;, Error&gt;.',
        '',
        '```SingleLine&lt;Span&gt;``` alongside Inline&lt;Generic&gt;.',
        '',
        'Multi-backtick span: ``foo ` bar &lt;InnerGeneric&gt;`` and unclosed ``` literal backticks before `kept&lt;Code&gt;` and Prose&lt;After&gt;.',
        'Inline span across blank lines: `Start&lt;Generic&gt;\n\nMiddle&lt;Generic&gt;\n\nEnd&lt;Generic&gt;` and Outside&lt;Generic&gt;.',
        '',
        'Contacts: &lt;https://example.com/status&gt;, &lt;mailto:team@example.com&gt;, &lt;tel:+15550199&gt;.',
        '',
        'HTML &amp; custom tags: &lt;strong&gt;bold&lt;/strong&gt;&lt;br&gt; Vec&lt;A&gt; Vec&lt;B&gt; Vec&lt;C&gt; Vec&lt;D&gt; Vec&lt;E&gt; &lt;CustomPair&gt;paired text&lt;/CustomPair&gt; &lt;/ClosedBefore&gt; trailing &lt;ClosedBefore and &lt;UnmatchedTag.',
        '',
        '    const indentedSpaces: Box&lt;String&gt; = init();',
        '\tconst indentedTab: Arc&lt;Mutex&lt;u8&gt;&gt; = init();',
        '',
        '~~~ts',
        'type TildeFence = Map&lt;string, Set&lt;number&gt;&gt;;',
        '~~~',
        '',
        '```rust',
        'fn unclosed_fence() -> Result&lt;Vec&lt;u8&gt;, IoError&gt; {',
        '  &lt;UnclosedFenceTag /&gt;',
      ].join('\n'),
    });

    const rendered = renderContent(mdPost.content, mdPost.url);
    expect(rendered).toContain(
      'Outer&lt;L2&lt;L3&lt;L4&lt;L5&lt;L6&lt;u8&gt;&gt;&gt;&gt;&gt;, Error&gt;',
    );
    expect(rendered).toContain(
      'Result&lt;Vec&lt;Option&lt;u8&gt;&gt;, Error&gt;',
    );
    expect(rendered).toContain('<code>foo ` bar &lt;InnerGeneric&gt;</code>');
    expect(rendered).toMatch(
      /<code>Start&lt;Generic&gt;\s+Middle&lt;Generic&gt;\s+End&lt;Generic&gt;<\/code>/,
    );
    expect(rendered).toContain('Outside&lt;Generic&gt;');
    expect(rendered).toContain('<code>kept&lt;Code&gt;</code>');
    expect(rendered).toContain('Prose&lt;After&gt;');
    expect(rendered).toContain('<code>SingleLine&lt;Span&gt;</code>');
    expect(rendered).toContain('Inline&lt;Generic&gt;');
    expect(rendered).toContain('href="https://example.com/status"');
    expect(rendered).toContain('href="mailto:team@example.com"');
    expect(rendered).toContain('href="tel:+15550199"');
    expect(rendered).toContain('<strong>bold</strong>');
    expect(rendered).toContain('<br />');
    expect(rendered).toContain('paired text');
    expect(rendered).not.toContain('&lt;CustomPair&gt;');
    expect(rendered).toContain('trailing &lt;ClosedBefore');
    expect(rendered).toContain('and &lt;UnmatchedTag');
    expect(rendered).toContain(
      'const indentedSpaces: Box&lt;String&gt; = init();',
    );
    expect(rendered).toContain(
      'const indentedTab: Arc&lt;Mutex&lt;u8&gt;&gt; = init();',
    );
    expect(rendered).toContain(
      'type TildeFence = Map&lt;string, Set&lt;number&gt;&gt;;',
    );
    expect(rendered).toContain(
      'fn unclosed_fence() -&gt; Result&lt;Vec&lt;u8&gt;, IoError&gt;',
    );
    expect(rendered).toContain('&lt;UnclosedFenceTag /&gt;');
  });

  it('processes unclosed backtick runs and repeated unmatched generic markers in linear time', () => {
    const cubicSmall = 'marker ' + '`'.repeat(300) + 'a'.repeat(600);
    const cubicMed = 'marker ' + '`'.repeat(600) + 'a'.repeat(1200);
    const quadSmall = '<T '.repeat(3000);
    const quadMed = '<T '.repeat(12000);

    const renderSelftext = (selftext: string): string | undefined => {
      const item = parseRedditPost({
        id: 'perf1',
        title: 'Scaling Check',
        permalink: '/r/rust/comments/perf1/scaling_check/',
        is_self: true,
        selftext_html: null,
        selftext,
      });
      return item.content;
    };

    const measureMinMs = (selftext: string, runs = 3): number => {
      let best = Infinity;
      for (let i = 0; i < runs; i++) {
        const start = performance.now();
        const out = renderSelftext(selftext);
        const elapsed = performance.now() - start;
        expect(out).toBeTruthy();
        if (elapsed < best) best = elapsed;
      }
      return best;
    };

    // Warm up JIT before timing comparisons
    expect(renderSelftext(cubicSmall)).toContain('marker ');
    expect(renderSelftext(quadSmall)).toContain('&lt;T ');

    const cubicSmallMs = measureMinMs(cubicSmall);
    const cubicMedMs = measureMinMs(cubicMed);
    expect(cubicMedMs).toBeLessThan(200);
    expect(cubicMedMs).toBeLessThanOrEqual(Math.max(cubicSmallMs, 2) * 6);

    const quadSmallMs = measureMinMs(quadSmall);
    const quadMedMs = measureMinMs(quadMed);
    expect(quadMedMs).toBeLessThan(300);
    expect(quadMedMs).toBeLessThanOrEqual(Math.max(quadSmallMs, 5) * 8);

    const cubicMedOut = renderSelftext(cubicMed)!;
    expect(cubicMedOut).toContain('marker ');
    expect(cubicMedOut).toContain('a'.repeat(1200));

    const quadMedOut = renderSelftext(quadMed)!;
    expect(quadMedOut).toContain('&lt;T '.repeat(100));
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

  it('caps oversized JSON error details and redacts secrets near the truncation boundary', async () => {
    const boundaryUrl = [
      'https://',
      'redditUser',
      ':',
      'redditSecret99',
      '@oauth.reddit.com/r/private',
    ].join('');
    const oversizedMessage = `${'a'.repeat(990)} ${boundaryUrl} ${'b'.repeat(25_000)}`;
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () =>
        JSON.stringify({ error: 403, message: oversizedMessage }),
    });
    vi.stubGlobal('fetch', mockFetch);

    const source = normalizeRedditUrl('https://reddit.com/r/test');
    const result = await fetchRedditSource(source);

    expect(result.success).toBe(false);
    expect(result.error?.startsWith('Reddit API error: ')).toBe(true);
    expect(result.error!.length).toBeLessThanOrEqual(
      'Reddit API error: '.length + 1000,
    );
    expect(result.error).not.toContain('redditUser');
    expect(result.error).not.toContain('redditSecret99');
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

  it('preserves multi-day Reddit Retry-After headers and ignores past Retry-After dates', async () => {
    vi.mocked(fetchFeed).mockResolvedValue({
      success: false,
      items: [],
      error: 'HTTP error 429',
    });

    const before = Date.now();
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers({ 'retry-after': String(30 * 86_400) }),
      text: async () => '',
    });
    vi.stubGlobal('fetch', mockFetch);

    const source = normalizeRedditUrl('https://reddit.com/r/test');
    const delayed = await fetchRedditSource(source);
    const after = Date.now();
    expect(delayed.httpStatus).toBe(429);
    expect(delayed.retryAt).toBeGreaterThanOrEqual(before + 30 * 86_400_000);
    expect(delayed.retryAt).toBeLessThanOrEqual(after + 30 * 86_400_000);

    mockFetch.mockResolvedValue({
      ok: false,
      status: 503,
      headers: new Headers({
        'retry-after': new Date(before - 60_000).toUTCString(),
      }),
      text: async () => '',
    });
    const past = await fetchRedditSource(source);
    expect(past.httpStatus).toBe(503);
    expect(past.retryAt).toBeUndefined();
  });

  it('attaches lazy sanitized bodies for 500-char summary checks on posts and live comments', async () => {
    const { getRawFetchedItemBodies } =
      await import('#lib/server/feed/fetcher.ts');
    const formatMod = await import('#lib/utils/format.ts');
    const sanitizeSpy = vi.spyOn(formatMod, 'sanitizeHtml');

    try {
      const longSelftext = `<p>${'Reddit self post lead sentence. '.repeat(20)}</p>`;
      const postItem = parseRedditPost({
        id: 'lazy1',
        title: 'Lazy Reddit Post',
        permalink: '/r/test/comments/lazy1/lazy_reddit_post/',
        author: 'alice',
        selftext: longSelftext,
        is_self: true,
        subreddit: 'test',
      });

      // Parsing attaches raw bodies without eagerly invoking sanitizeHtml
      expect(sanitizeSpy).not.toHaveBeenCalled();
      const rawPostBodies = getRawFetchedItemBodies(postItem);
      expect(rawPostBodies?.rawContent).toBe(longSelftext);
      expect(rawPostBodies?.rawSummary).toBe(longSelftext);
      expect(postItem.summary?.length).toBeLessThanOrEqual(500);
      expect(sanitizeSpy).toHaveBeenCalledTimes(1);

      // Comments endpoint composes Top comments lazily and caps summary at 500 chars
      sanitizeSpy.mockClear();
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
                      id: 'c500',
                      title: 'Long OP With Comments',
                      permalink: '/r/test/comments/c500/long_op/',
                      author: 'alice',
                      selftext: 'A'.repeat(540),
                      is_self: true,
                      subreddit: 'test',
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
                      id: 'top1',
                      author: 'bob',
                      body: 'Live top comment that changes score every minute',
                      score: 99,
                    },
                  },
                ],
              },
            },
          ]),
      });
      vi.stubGlobal('fetch', mockFetch);

      const source = normalizeRedditUrl(
        'https://reddit.com/r/test/comments/c500/long_op',
      );
      const res = await fetchRedditSource(source);
      expect(res.success).toBe(true);
      expect(sanitizeSpy).not.toHaveBeenCalled();

      const commentsBodies = getRawFetchedItemBodies(res.items[0]);
      expect(commentsBodies?.rawSummary).toContain('Top comments:');
      expect(commentsBodies?.rawContent).toBe('A'.repeat(540));
      expect(res.items[0].summary).toBe('A'.repeat(500));
    } finally {
      sanitizeSpy.mockRestore();
    }
  });

  it('requests raw_json=1, omits RSS conditional headers on JSON fallback, handles HTTP 304, and never returns JSON or RSS validators from JSON fallback', async () => {
    const mock304 = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 304 }));
    vi.stubGlobal('fetch', mock304);

    const source = normalizeRedditUrl('https://reddit.com/r/test/top?t=week');
    const notModifiedResult = await fetchRedditSource(source, {
      etag: 'W/"rss-etag-1"',
      lastModified: 'Wed, 01 Dec 2026 00:00:00 GMT',
    });

    expect(mock304).toHaveBeenCalledWith(
      'https://www.reddit.com/r/test/top.json?t=week&limit=25&raw_json=1',
      expect.any(Object),
    );
    const mock304Headers = new Headers(
      (mock304.mock.calls[0]?.[1] as RequestInit | undefined)?.headers,
    );
    expect(mock304Headers.has('if-none-match')).toBe(false);
    expect(mock304Headers.has('if-modified-since')).toBe(false);
    expect(notModifiedResult).toMatchObject({
      success: true,
      notModified: true,
      httpStatus: 304,
      items: [],
    });
    expect(notModifiedResult.etag).toBeUndefined();
    expect(notModifiedResult.lastModified).toBeUndefined();

    const mock200WithoutValidators = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () =>
        JSON.stringify({
          data: {
            children: [
              {
                kind: 't3',
                data: {
                  id: 'j2',
                  name: 't3_j2',
                  title: 'Fallback &amp; Validators',
                  permalink: '/r/test/comments/j2/fallback/',
                  is_self: true,
                  subreddit: 'test',
                },
              },
            ],
          },
        }),
    });
    vi.stubGlobal('fetch', mock200WithoutValidators);

    const preservedResult = await fetchRedditSource(source, {
      etag: 'W/"rss-etag-1"',
      lastModified: 'Wed, 01 Dec 2026 00:00:00 GMT',
    });
    expect(preservedResult.success).toBe(true);
    expect(preservedResult.etag).toBeUndefined();
    expect(preservedResult.lastModified).toBeUndefined();

    const mock200WithNewValidators = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({
        'content-type': 'application/json',
        etag: '"json-etag-2"',
        'last-modified': 'Wed, 01 Dec 2026 01:00:00 GMT',
      }),
      text: async () => JSON.stringify({ data: { children: [] } }),
    });
    vi.stubGlobal('fetch', mock200WithNewValidators);

    const rotatedResult = await fetchRedditSource(source, {
      etag: 'W/"rss-etag-1"',
      lastModified: 'Wed, 01 Dec 2026 00:00:00 GMT',
    });
    expect(rotatedResult.success).toBe(true);
    expect(rotatedResult.etag).toBeUndefined();
    expect(rotatedResult.lastModified).toBeUndefined();
  });

  it('extracts externalUrl and commentsUrl from Atom footer after <!-- SC_ON --> while ignoring spoofed markdown links, self posts, unsafe schemes, and pathological inputs', async () => {
    const linkItem = attachLazySanitizedBodies(
      {
        guid: 't3_link1',
        url: 'https://www.reddit.com/r/test/comments/link1/publisher_story/',
        title: 'Publisher Story',
        categories: ['test'],
      },
      {
        rawSummary: '',
        summaryBase:
          'https://www.reddit.com/r/test/comments/link1/publisher_story/',
        rawContent:
          '<!-- SC_OFF --><div class="md"><p>Spoof <a href="https://evil.example/spoof">[link]</a></p></div><!-- SC_ON --> &#32; submitted by &#32; <a href="https://www.reddit.com/user/alice"> /u/alice </a> <br/> <span><a href="https://publisher.example/story?ref=1&amp;utm=2">[link]</a></span> &#32; <span><a href="https://www.reddit.com/r/test/comments/link1/publisher_story/">[comments]</a></span>',
        contentBase:
          'https://www.reddit.com/r/test/comments/link1/publisher_story/',
      },
    );

    const selfItem = attachLazySanitizedBodies(
      {
        guid: 't3_self1',
        url: 'https://www.reddit.com/r/test/comments/self1/self_post/',
        title: 'Self Post',
        categories: ['test'],
      },
      {
        rawSummary: '',
        summaryBase: 'https://www.reddit.com/r/test/comments/self1/self_post/',
        rawContent:
          '<!-- SC_OFF --><div class="md"><p>Body with <a href="https://evil.example/spoof">[link]</a></p></div><!-- SC_ON --> &#32; submitted by &#32; <a href="https://www.reddit.com/user/bob"> /u/bob </a> <br/> <span><a href="https://old.reddit.com/r/test/comments/self1/self_post">[link]</a></span> &#32; <span><a href="https://www.reddit.com/r/test/comments/self1/self_post/">[comments]</a></span>',
        contentBase: 'https://www.reddit.com/r/test/comments/self1/self_post/',
      },
    );

    const commentItem = attachLazySanitizedBodies(
      {
        guid: 't1_com1',
        url: 'https://www.reddit.com/r/test/comments/self1/self_post/com1/',
        title: '/u/carol on Self Post',
        categories: ['test'],
      },
      {
        rawSummary: '',
        summaryBase:
          'https://www.reddit.com/r/test/comments/self1/self_post/com1/',
        rawContent:
          '<!-- SC_OFF --><div class="md"><p>Comment</p></div><!-- SC_ON --> <span><a href="https://publisher.example/should-not-apply">[link]</a></span>',
        contentBase:
          'https://www.reddit.com/r/test/comments/self1/self_post/com1/',
      },
    );

    const unsafeSchemeItem = attachLazySanitizedBodies(
      {
        guid: 't3_unsafe1',
        url: 'https://www.reddit.com/r/test/comments/unsafe1/bad_link/',
        title: 'Unsafe Link',
        categories: ['test'],
      },
      {
        rawSummary: '',
        summaryBase: 'https://www.reddit.com/r/test/comments/unsafe1/bad_link/',
        rawContent: '<span><a href="javascript:alert(1)">[link]</a></span>',
        contentBase: 'https://www.reddit.com/r/test/comments/unsafe1/bad_link/',
      },
    );

    const malformedFooter = '<a href="https://evil.example" '.repeat(4000);
    const pathologicalItem = attachLazySanitizedBodies(
      {
        guid: 't3_patho1',
        url: 'https://www.reddit.com/r/test/comments/patho1/pathological/',
        title: 'Pathological',
        categories: ['test'],
      },
      {
        rawSummary: '',
        summaryBase:
          'https://www.reddit.com/r/test/comments/patho1/pathological/',
        rawContent: `<!-- SC_OFF --><div class="md"><a href="https://evil.example">[link]</a></div><!-- SC_ON -->${malformedFooter}`,
        contentBase:
          'https://www.reddit.com/r/test/comments/patho1/pathological/',
      },
    );

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      items: [
        linkItem,
        selfItem,
        commentItem,
        unsafeSchemeItem,
        pathologicalItem,
      ],
    });

    const source = normalizeRedditUrl('https://www.reddit.com/r/test');
    const started = performance.now();
    const result = await fetchRedditSource(source);
    const elapsedMs = performance.now() - started;

    expect(result.success).toBe(true);
    expect(elapsedMs).toBeLessThan(200);
    expect(result.items[0]?.externalUrl).toBe(
      'https://publisher.example/story?ref=1&utm=2',
    );
    expect(result.items[0]?.commentsUrl).toBe(
      'https://www.reddit.com/r/test/comments/link1/publisher_story/',
    );
    expect(result.items[1]?.externalUrl).toBeUndefined();
    expect(result.items[1]?.commentsUrl).toBe(
      'https://www.reddit.com/r/test/comments/self1/self_post/',
    );
    expect(result.items[2]?.externalUrl).toBeUndefined();
    expect(result.items[2]?.commentsUrl).toBe(
      'https://www.reddit.com/r/test/comments/self1/self_post/',
    );
    expect(result.items[3]?.externalUrl).toBeUndefined();
    expect(result.items[4]?.externalUrl).toBeUndefined();
  });

  it('passes REDDIT_USER_AGENT or per-feed userAgent override to primary .rss requests', async () => {
    const originalUa = process.env.REDDIT_USER_AGENT;
    try {
      delete process.env.REDDIT_USER_AGENT;
      vi.mocked(fetchFeed).mockResolvedValue({
        success: true,
        items: [
          {
            title: 'RSS Post',
            url: 'https://www.reddit.com/r/test/comments/a/b/',
          } as any,
        ],
      });

      const source = normalizeRedditUrl('https://www.reddit.com/r/test');
      await fetchRedditSource(source);
      expect(fetchFeed).toHaveBeenLastCalledWith(
        source.fetchUrl,
        expect.objectContaining({
          userAgent: 'web:feed-me-maybe:v1.0 (by /u/sgerner)',
        }),
      );

      process.env.REDDIT_USER_AGENT =
        'web:feed-me-maybe:v1.0 (by /u/your_reddit_username)';
      await fetchRedditSource(source);
      expect(fetchFeed).toHaveBeenLastCalledWith(
        source.fetchUrl,
        expect.objectContaining({
          userAgent: 'web:feed-me-maybe:v1.0 (by /u/your_reddit_username)',
        }),
      );

      await fetchRedditSource(source, {
        userAgent: '  custom:per-feed:v1.0  ',
      });
      expect(fetchFeed).toHaveBeenLastCalledWith(
        source.fetchUrl,
        expect.objectContaining({
          userAgent: 'custom:per-feed:v1.0',
        }),
      );
    } finally {
      if (originalUa === undefined) delete process.env.REDDIT_USER_AGENT;
      else process.env.REDDIT_USER_AGENT = originalUa;
    }
  });

  it('falls back to .json on .rss HTTP 429, preserves rssResult.retryAt unless .json supplies a newer Retry-After, and short-circuits 410 and SSRF errors', async () => {
    const source = normalizeRedditUrl('https://www.reddit.com/r/test');
    const rssRetryAt = Date.now() + 300_000;

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      items: [],
      httpStatus: 429,
      retryAt: rssRetryAt,
      error: 'HTTP error 429',
    });
    const mockJsonOk = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () =>
        JSON.stringify({
          data: {
            children: [
              {
                kind: 't3',
                data: {
                  id: 'ok429',
                  title: 'Recovered via JSON',
                  permalink: '/r/test/comments/ok429/recovered/',
                  is_self: true,
                  subreddit: 'test',
                },
              },
            ],
          },
        }),
    });
    vi.stubGlobal('fetch', mockJsonOk);

    const recovered = await fetchRedditSource(source);
    expect(recovered.success).toBe(true);
    expect(recovered.items[0]?.title).toBe('Recovered via JSON');
    expect(mockJsonOk).toHaveBeenCalledTimes(1);

    // Both .rss and .json fail, and .json omits Retry-After -> preserve rssResult.retryAt
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      items: [],
      httpStatus: 429,
      retryAt: rssRetryAt,
      error: 'HTTP error 429',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        headers: new Headers(),
        text: async () => 'Blocked',
      }),
    );
    const preservedOn403 = await fetchRedditSource(source);
    expect(preservedOn403).toMatchObject({
      success: false,
      httpStatus: 403,
      retryAt: rssRetryAt,
    });

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      items: [],
      httpStatus: 429,
      retryAt: rssRetryAt,
      error: 'HTTP error 429',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        headers: new Headers(),
        text: async () => '',
      }),
    );
    const preservedOn429 = await fetchRedditSource(source);
    expect(preservedOn429).toMatchObject({
      success: false,
      httpStatus: 429,
      retryAt: rssRetryAt,
    });

    // .json supplies a newer valid Retry-After -> use .json retryAt
    const before = Date.now();
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      items: [],
      httpStatus: 429,
      retryAt: before + 60_000,
      error: 'HTTP error 429',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '900' }),
        text: async () => '',
      }),
    );
    const replacedRetry = await fetchRedditSource(source);
    expect(replacedRetry.retryAt).toBeGreaterThanOrEqual(before + 900_000);

    // HTTP 410 and SSRF error codes short-circuit without hitting .json
    const neverCalledFetch = vi.fn();
    vi.stubGlobal('fetch', neverCalledFetch);

    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: false,
      items: [],
      httpStatus: 410,
      permanentFailure: true,
      error: 'HTTP error 410',
    });
    const gone = await fetchRedditSource(source);
    expect(gone.httpStatus).toBe(410);
    expect(neverCalledFetch).not.toHaveBeenCalled();

    for (const errorCode of [
      'invalid_url',
      'private_network',
      'unsafe_redirect',
      'too_many_redirects',
    ] as const) {
      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: false,
        items: [],
        errorCode,
        permanentFailure: true,
        error: `Blocked: ${errorCode}`,
      });
      const ssrfResult = await fetchRedditSource(source);
      expect(ssrfResult.errorCode).toBe(errorCode);
      expect(neverCalledFetch).not.toHaveBeenCalled();
    }
  });

  it('preserves validators on headerless .rss 304 and strips validators on zero-item .rss 200 + empty .json 200 so fallback stays eligible', async () => {
    const source = normalizeRedditUrl('https://www.reddit.com/search?q=quiet');
    const neverCalledFetch = vi.fn();
    vi.stubGlobal('fetch', neverCalledFetch);

    // Primary .rss 304 without repeated ETag / Last-Modified headers preserves options
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      notModified: true,
      httpStatus: 304,
      items: [],
    });
    const rss304 = await fetchRedditSource(source, {
      etag: 'W/"cached-rss-etag"',
      lastModified: 'Sun, 06 Dec 2026 00:00:00 GMT',
    });
    expect(rss304).toMatchObject({
      success: true,
      notModified: true,
      httpStatus: 304,
      etag: 'W/"cached-rss-etag"',
      lastModified: 'Sun, 06 Dec 2026 00:00:00 GMT',
    });
    expect(neverCalledFetch).not.toHaveBeenCalled();

    // Zero-item .rss HTTP 200 + empty .json HTTP 200 strips validators so next poll stays eligible for JSON fallback
    vi.mocked(fetchFeed).mockResolvedValueOnce({
      success: true,
      httpStatus: 200,
      items: [],
      etag: 'W/"fresh-rss-empty-etag"',
      lastModified: 'Sun, 06 Dec 2026 01:00:00 GMT',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ data: { children: [] } }),
      }),
    );
    const emptyRssValidators = await fetchRedditSource(source, {
      etag: 'W/"stale-options-etag"',
      lastModified: 'Sat, 05 Dec 2026 00:00:00 GMT',
    });
    expect(emptyRssValidators).toMatchObject({
      success: true,
      items: [],
    });
    expect(emptyRssValidators.etag).toBeUndefined();
    expect(emptyRssValidators.lastModified).toBeUndefined();
  });

  it('collapses Atom /comments/ thread entries lazily into one t3_ post with <=500-char Top comments', async () => {
    const { getRawFetchedItemBodies } =
      await import('#lib/server/feed/fetcher.ts');
    const formatMod = await import('#lib/utils/format.ts');
    const sanitizeSpy = vi.spyOn(formatMod, 'sanitizeHtml');

    try {
      const opItem = attachLazySanitizedBodies(
        {
          guid: 'tag:reddit.com,2005:t3_thread1',
          url: 'https://www.reddit.com/r/rust/comments/thread1/deep_dive/',
          title: 'Deep Dive Into Async',
          author: '/u/alice',
          categories: ['rust'],
        },
        {
          rawSummary:
            '<!-- SC_OFF --><div class="md"><p>OP intro paragraph.</p></div><!-- SC_ON -->',
          summaryBase:
            'https://www.reddit.com/r/rust/comments/thread1/deep_dive/',
          rawContent:
            '<!-- SC_OFF --><div class="md"><p>OP intro paragraph.</p></div><!-- SC_ON -->',
          contentBase:
            'https://www.reddit.com/r/rust/comments/thread1/deep_dive/',
        },
      );
      const reply1 = attachLazySanitizedBodies(
        {
          guid: 't1_rep1',
          url: 'https://www.reddit.com/r/rust/comments/thread1/deep_dive/rep1/',
          title: '/u/bob on Deep Dive Into Async',
          author: '/u/bob',
          categories: ['rust'],
        },
        {
          rawSummary: '',
          summaryBase:
            'https://www.reddit.com/r/rust/comments/thread1/deep_dive/rep1/',
          rawContent:
            '<!-- SC_OFF --><div class="md"><p>Great writeup! <script>alert(1)</script>' +
            'z'.repeat(520) +
            '</p></div><!-- SC_ON --> &#32; submitted by &#32; <a href="https://www.reddit.com/user/bob">/u/bob</a>',
          contentBase:
            'https://www.reddit.com/r/rust/comments/thread1/deep_dive/rep1/',
        },
      );

      vi.mocked(fetchFeed).mockResolvedValueOnce({
        success: true,
        items: [opItem, reply1],
      });

      sanitizeSpy.mockClear();
      const source = normalizeRedditUrl(
        'https://www.reddit.com/r/rust/comments/thread1/deep_dive',
      );
      const result = await fetchRedditSource(source);

      expect(result.success).toBe(true);
      expect(result.items).toHaveLength(1);
      expect(result.items[0]?.guid).toBe('t3_thread1');
      expect(sanitizeSpy).not.toHaveBeenCalled();

      const rawBodies = getRawFetchedItemBodies(result.items[0]!);
      expect(rawBodies?.rawSummary).toContain('Top comments:');
      expect(rawBodies?.rawSummary).not.toContain('submitted by');

      const summary = result.items[0]!.summary!;
      expect(summary).toContain('Top comments:');
      expect(summary).toContain('u/bob: Great writeup!');
      expect(summary).not.toContain('script');
      expect(summary.length).toBeLessThanOrEqual(500);
    } finally {
      sanitizeSpy.mockRestore();
    }
  });

  it('preserves empty HTTP 200 RSS result across JSON fallback failures without persisting RSS validators and skips RSS conditional headers on JSON probe', async () => {
    const emptyRssResult = {
      success: true,
      httpStatus: 200,
      format: 'atom' as const,
      title: 'search results : rarequery',
      description: 'Search results for rarequery',
      link: 'https://www.reddit.com/search?q=rarequery',
      imageUrl: 'https://www.redditstatic.com/icon.png',
      etag: 'W/"empty-rss-etag-1"',
      lastModified: 'Sun, 06 Dec 2026 03:00:00 GMT',
      items: [],
    };
    const emptyRssResultWithoutValidators = {
      success: true,
      httpStatus: 200,
      format: 'atom' as const,
      title: 'search results : rarequery',
      description: 'Search results for rarequery',
      link: 'https://www.reddit.com/search?q=rarequery',
      imageUrl: 'https://www.redditstatic.com/icon.png',
      items: [],
    };
    const source = normalizeRedditUrl(
      'https://www.reddit.com/search?q=rarequery',
    );
    const requestOptions = {
      etag: 'W/"cached-rss-etag"',
      lastModified: 'Sat, 05 Dec 2026 00:00:00 GMT',
    };

    const jsonFailureCases: Array<{
      name: string;
      expected: typeof emptyRssResult | typeof emptyRssResultWithoutValidators;
      mockImpl: () => Promise<unknown>;
    }> = [
      {
        name: 'HTTP 403',
        expected: emptyRssResultWithoutValidators,
        mockImpl: async () =>
          new Response('Blocked', {
            status: 403,
            headers: { 'content-type': 'text/plain' },
          }),
      },
      {
        name: 'HTTP 429',
        expected: emptyRssResultWithoutValidators,
        mockImpl: async () =>
          new Response('Rate limited', {
            status: 429,
            headers: { 'retry-after': '120' },
          }),
      },
      {
        name: 'HTTP 404',
        expected: emptyRssResultWithoutValidators,
        mockImpl: async () => new Response('Not found', { status: 404 }),
      },
      {
        name: 'HTTP 503',
        expected: emptyRssResultWithoutValidators,
        mockImpl: async () =>
          new Response('Service unavailable', {
            status: 503,
            headers: { 'retry-after': '60' },
          }),
      },
      {
        name: 'HTTP 304',
        expected: emptyRssResultWithoutValidators,
        mockImpl: async () => new Response(null, { status: 304 }),
      },
      {
        name: 'HTML block page',
        expected: emptyRssResultWithoutValidators,
        mockImpl: async () =>
          new Response('<html><body>Blocked</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
      },
      {
        name: 'malformed JSON',
        expected: emptyRssResultWithoutValidators,
        mockImpl: async () =>
          new Response('{not valid json', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        name: 'Reddit API error object',
        expected: emptyRssResultWithoutValidators,
        mockImpl: async () =>
          new Response(JSON.stringify({ error: 403, message: 'Forbidden' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      },
      {
        name: 'network error',
        expected: emptyRssResultWithoutValidators,
        mockImpl: async () => {
          throw new Error('ECONNRESET');
        },
      },
      {
        name: 'abort during JSON probe',
        expected: emptyRssResultWithoutValidators,
        mockImpl: async () => {
          throw new DOMException('Aborted', 'AbortError');
        },
      },
      {
        name: 'empty HTTP 200 JSON strips RSS and JSON validators to preserve fallback eligibility',
        expected: emptyRssResultWithoutValidators,
        mockImpl: async () =>
          new Response(JSON.stringify({ data: { children: [] } }), {
            status: 200,
            headers: {
              'content-type': 'application/json',
              etag: '"json-empty-etag"',
              'last-modified': 'Sun, 06 Dec 2026 04:00:00 GMT',
            },
          }),
      },
    ];

    for (const testCase of jsonFailureCases) {
      vi.mocked(fetchFeed).mockResolvedValueOnce({ ...emptyRssResult });
      const mockFetch = vi.fn().mockImplementation(testCase.mockImpl);
      vi.stubGlobal('fetch', mockFetch);

      const result = await fetchRedditSource(source, requestOptions);

      expect(result, testCase.name).toEqual(testCase.expected);
      expect(mockFetch, testCase.name).toHaveBeenCalledTimes(1);
      const init = mockFetch.mock.calls[0]?.[1] as RequestInit | undefined;
      const sentHeaders = new Headers(init?.headers);
      expect(sentHeaders.has('if-none-match'), testCase.name).toBe(false);
      expect(sentHeaders.has('if-modified-since'), testCase.name).toBe(false);
    }
  });

  it('returns empty HTTP 200 RSS result without validators when deadline aborts before JSON probe', async () => {
    const controller = new AbortController();
    const emptyRssResult = {
      success: true,
      httpStatus: 200,
      format: 'atom' as const,
      title: 'search results : slowquery',
      etag: 'W/"slow-rss-etag"',
      lastModified: 'Sun, 06 Dec 2026 03:30:00 GMT',
      items: [],
    };
    vi.mocked(fetchFeed).mockImplementationOnce(async () => {
      controller.abort();
      return { ...emptyRssResult };
    });
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);

    const source = normalizeRedditUrl(
      'https://www.reddit.com/search?q=slowquery',
    );
    const result = await fetchRedditSource(source, {
      deadline: controller.signal,
    });

    expect(result).toEqual({
      success: true,
      httpStatus: 200,
      format: 'atom',
      title: 'search results : slowquery',
      items: [],
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('keeps empty RSS channel metadata as fallback when JSON probe returns populated items without leaking JSON or RSS validators', async () => {
    const emptyRssResult = {
      success: true,
      httpStatus: 200,
      format: 'atom' as const,
      title: 'search results : rarequery',
      description: 'Search feed description',
      link: 'https://www.reddit.com/search?q=rarequery',
      imageUrl: 'https://www.redditstatic.com/icon.png',
      etag: 'W/"empty-rss-etag-2"',
      lastModified: 'Sun, 06 Dec 2026 05:00:00 GMT',
      items: [],
    };
    const populatedJsonBody = JSON.stringify({
      data: {
        children: [
          {
            kind: 't3',
            data: {
              id: 'search1',
              title: 'Matched Post',
              permalink: '/r/test/comments/search1/matched_post/',
              is_self: true,
            },
          },
        ],
      },
    });

    vi.mocked(fetchFeed).mockResolvedValueOnce({ ...emptyRssResult });
    const mockHeaderlessJson = vi.fn().mockResolvedValue(
      new Response(populatedJsonBody, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', mockHeaderlessJson);

    const source = normalizeRedditUrl(
      'https://www.reddit.com/search?q=rarequery',
    );
    const headerlessResult = await fetchRedditSource(source, {
      etag: 'W/"cached-rss-etag"',
      lastModified: 'Sat, 05 Dec 2026 00:00:00 GMT',
    });

    expect(headerlessResult).toMatchObject({
      success: true,
      httpStatus: 200,
      title: 'search results : rarequery',
      description: 'Search feed description',
      link: 'https://www.reddit.com/search?q=rarequery',
      imageUrl: 'https://www.redditstatic.com/icon.png',
    });
    expect(headerlessResult.etag).toBeUndefined();
    expect(headerlessResult.lastModified).toBeUndefined();
    expect(headerlessResult.items).toHaveLength(1);
    expect(headerlessResult.items[0]?.title).toBe('Matched Post');
    const sentHeaders = new Headers(
      (mockHeaderlessJson.mock.calls[0]?.[1] as RequestInit | undefined)
        ?.headers,
    );
    expect(sentHeaders.has('if-none-match')).toBe(false);
    expect(sentHeaders.has('if-modified-since')).toBe(false);

    vi.mocked(fetchFeed).mockResolvedValueOnce({ ...emptyRssResult });
    const mockValidatedJson = vi.fn().mockResolvedValue(
      new Response(populatedJsonBody, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          etag: '"json-populated-etag"',
          'last-modified': 'Sun, 06 Dec 2026 06:00:00 GMT',
        },
      }),
    );
    vi.stubGlobal('fetch', mockValidatedJson);

    const validatedResult = await fetchRedditSource(source, {
      etag: 'W/"cached-rss-etag"',
      lastModified: 'Sat, 05 Dec 2026 00:00:00 GMT',
    });

    expect(validatedResult).toMatchObject({
      success: true,
      httpStatus: 200,
      title: 'search results : rarequery',
      description: 'Search feed description',
      link: 'https://www.reddit.com/search?q=rarequery',
      imageUrl: 'https://www.redditstatic.com/icon.png',
    });
    expect(validatedResult.etag).toBeUndefined();
    expect(validatedResult.lastModified).toBeUndefined();
    expect(validatedResult.items).toHaveLength(1);
  });
});

describe('Reddit bidirectional .rss/.json ingestion and publisher crawl integration', () => {
  let testDb: TestDbHandle;

  const SUBREDDIT_ATOM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>newest submissions : rust</title>
  <link rel="self" href="https://www.reddit.com/r/rust/new.rss" />
  <link rel="alternate" href="https://www.reddit.com/r/rust/new" />
  <entry>
    <id>t3_link101</id>
    <title>Async &amp; Await — &quot;2026&quot; Edition</title>
    <link href="https://www.reddit.com/r/rust/comments/link101/async_await_2026/" />
    <author><name>/u/ferris</name></author>
    <category term="rust" label="r/rust" />
    <published>2026-03-01T12:00:00+00:00</published>
    <content type="html">&lt;!-- SC_OFF --&gt;&lt;div class=&quot;md&quot;&gt;&lt;p&gt;Ignore &lt;a href=&quot;https://spoof.example/fake&quot;&gt;[link]&lt;/a&gt;&lt;/p&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt; &amp;#32; submitted by &amp;#32; &lt;a href=&quot;https://www.reddit.com/user/ferris&quot;&gt; /u/ferris &lt;/a&gt; &lt;br/&gt; &lt;span&gt;&lt;a href=&quot;https://blog.rust-lang.example/2026/async-await&quot;&gt;[link]&lt;/a&gt;&lt;/span&gt; &amp;#32; &lt;span&gt;&lt;a href=&quot;https://www.reddit.com/r/rust/comments/link101/async_await_2026/&quot;&gt;[comments]&lt;/a&gt;&lt;/span&gt;</content>
  </entry>
  <entry>
    <id>t3_self102</id>
    <title>Weekly Q&amp;A Thread</title>
    <link href="https://www.reddit.com/r/rust/comments/self102/weekly_qa_thread/" />
    <author><name>/u/modbot</name></author>
    <category term="rust" label="r/rust" />
    <published>2026-03-01T11:00:00+00:00</published>
    <content type="html">&lt;!-- SC_OFF --&gt;&lt;div class=&quot;md&quot;&gt;&lt;p&gt;Ask anything here!&lt;/p&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt; &amp;#32; submitted by &amp;#32; &lt;a href=&quot;https://www.reddit.com/user/modbot&quot;&gt; /u/modbot &lt;/a&gt; &lt;br/&gt; &lt;span&gt;&lt;a href=&quot;https://www.reddit.com/r/rust/comments/self102/weekly_qa_thread/&quot;&gt;[link]&lt;/a&gt;&lt;/span&gt; &amp;#32; &lt;span&gt;&lt;a href=&quot;https://www.reddit.com/r/rust/comments/self102/weekly_qa_thread/&quot;&gt;[comments]&lt;/a&gt;&lt;/span&gt;</content>
  </entry>
</feed>`;

  const SUBREDDIT_JSON_PAYLOAD = {
    kind: 'Listing',
    data: {
      children: [
        {
          kind: 't3',
          data: {
            id: 'link101',
            name: 't3_link101',
            title: 'Async &amp; Await &mdash; &quot;2026&quot; Edition',
            permalink: '/r/rust/comments/link101/async_await_2026/',
            url: 'https://blog.rust-lang.example/2026/async-await',
            author: 'ferris',
            is_self: false,
            selftext: 'Ignore [link](https://spoof.example/fake)',
            subreddit: 'rust',
            link_flair_text: 'Compiler &amp; Runtime',
            created_utc: 1772366400,
          },
        },
        {
          kind: 't3',
          data: {
            id: 'self102',
            name: 't3_self102',
            title: 'Weekly Q&amp;A Thread',
            permalink: '/r/rust/comments/self102/weekly_qa_thread/',
            url: 'https://www.reddit.com/r/rust/comments/self102/weekly_qa_thread/',
            author: 'modbot',
            is_self: true,
            selftext: 'Ask anything here!',
            subreddit: 'rust',
            link_flair_text: 'Community &amp; Help',
            created_utc: 1772362800,
          },
        },
      ],
    },
  };

  const USER_COMMENTS_ATOM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>overview for carol</title>
  <link rel="alternate" href="https://www.reddit.com/user/carol/comments" />
  <entry>
    <id>t1_com201</id>
    <title>/u/carol on Borrowing &amp; Lifetimes</title>
    <link href="https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/com201/" />
    <author><name>/u/carol</name></author>
    <category term="rust" label="r/rust" />
    <published>2026-03-01T13:00:00+00:00</published>
    <content type="html">&lt;!-- SC_OFF --&gt;&lt;div class=&quot;md&quot;&gt;&lt;p&gt;Helpful explanation.&lt;/p&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt;</content>
  </entry>
</feed>`;

  const USER_COMMENTS_JSON_PAYLOAD = {
    kind: 'Listing',
    data: {
      children: [
        {
          kind: 't1',
          data: {
            id: 'com201',
            name: 't1_com201',
            author: 'carol',
            subreddit: 'rust',
            link_title: 'Borrowing &amp; Lifetimes',
            permalink: '/r/rust/comments/p200/borrowing_lifetimes/com201/',
            body: '<div class="md"><p>Helpful explanation.</p></div>',
            created_utc: 1772370000,
          },
        },
      ],
    },
  };

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-reddit-canonical-');
  });

  beforeEach(() => {
    testDb.reset();
    archiveMocks.fetchPublisherArticle.mockReset();
    archiveMocks.fetchArchivedArticle.mockReset();
    archiveMocks.isGarbageContent.mockReset().mockReturnValue(false);
    vi.mocked(fetchFeed).mockImplementation(fetcherActual.fetchFeed);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('deduplicates posts and comments bidirectionally across .rss and .json polls while preserving read state, ranking scores, and validators', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, source_type, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'reddit', 1, ?, ?)`,
    ).run(
      'feed-rss-first',
      'https://www.reddit.com/r/rust',
      'r/rust',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO feeds (id, url, title, source_type, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'reddit', 1, ?, ?)`,
    ).run(
      'feed-json-first',
      'https://www.reddit.com/user/carol/comments',
      'u/carol comments',
      now,
      now,
    );

    let mode: 'rss-ok' | 'rss-blocked-json-200' | 'rss-blocked-json-304' =
      'rss-ok';
    const fetchSpy = vi.fn().mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/r/rust/')) {
        if (url.includes('.rss')) {
          if (mode === 'rss-ok') {
            return new Response(SUBREDDIT_ATOM_XML, {
              status: 200,
              headers: {
                'content-type': 'application/atom+xml; charset=UTF-8',
                etag: 'W/"sub-etag-v1"',
                'last-modified': 'Sun, 01 Mar 2026 12:00:00 GMT',
              },
            });
          }
          return new Response('Blocked', {
            status: 403,
            headers: { 'content-type': 'text/html' },
          });
        }
        if (mode === 'rss-blocked-json-304') {
          return new Response(null, { status: 304 });
        }
        return new Response(JSON.stringify(SUBREDDIT_JSON_PAYLOAD), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url.includes('.rss')) {
        if (mode === 'rss-ok') {
          return new Response(USER_COMMENTS_ATOM_XML, {
            status: 200,
            headers: { 'content-type': 'application/atom+xml; charset=UTF-8' },
          });
        }
        return new Response('Blocked', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response(JSON.stringify(USER_COMMENTS_JSON_PAYLOAD), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const subFirst = await ingestFeed({ feedId: 'feed-rss-first' });
    expect(subFirst).toMatchObject({
      success: true,
      articlesFound: 2,
      articlesNew: 2,
    });
    db.prepare(
      'UPDATE articles SET read = 1, jev_score = 0.88 WHERE feed_id = ?',
    ).run('feed-rss-first');

    const feedAfterRss200 = db
      .prepare(
        'SELECT etag, last_modified_header, error_count, last_fetch_status FROM feeds WHERE id = ?',
      )
      .get('feed-rss-first');
    expect(feedAfterRss200).toEqual({
      etag: 'W/"sub-etag-v1"',
      last_modified_header: 'Sun, 01 Mar 2026 12:00:00 GMT',
      error_count: 0,
      last_fetch_status: 'success',
    });

    mode = 'rss-blocked-json-200';
    fetchSpy.mockClear();
    const subSecond = await ingestFeed({ feedId: 'feed-rss-first' });
    expect(subSecond).toMatchObject({
      success: true,
      articlesFound: 2,
      articlesNew: 0,
    });
    // RSS received the stored RSS validators, while JSON fallback did not
    const blockedRssHeaders = new Headers(
      (fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined)?.headers,
    );
    expect(blockedRssHeaders.get('if-none-match')).toBe('W/"sub-etag-v1"');
    expect(blockedRssHeaders.get('if-modified-since')).toBe(
      'Sun, 01 Mar 2026 12:00:00 GMT',
    );
    const jsonFallbackHeaders = new Headers(
      (fetchSpy.mock.calls[1]?.[1] as RequestInit | undefined)?.headers,
    );
    expect(jsonFallbackHeaders.has('if-none-match')).toBe(false);
    expect(jsonFallbackHeaders.has('if-modified-since')).toBe(false);

    const subRows = db
      .prepare(
        'SELECT guid, title, external_url, comments_url, categories, read, jev_score FROM articles WHERE feed_id = ? ORDER BY guid',
      )
      .all('feed-rss-first') as Array<{
      guid: string;
      title: string;
      external_url: string;
      comments_url: string;
      categories: string;
      read: number;
      jev_score: number | null;
    }>;
    expect(subRows).toHaveLength(2);
    expect(subRows[0]).toMatchObject({
      guid: 't3_link101',
      title: 'Async & Await — "2026" Edition',
      external_url: 'https://blog.rust-lang.example/2026/async-await',
      comments_url:
        'https://www.reddit.com/r/rust/comments/link101/async_await_2026/',
      read: 1,
    });
    expect(subRows[1]).toMatchObject({
      guid: 't3_self102',
      title: 'Weekly Q&A Thread',
      external_url: '',
      comments_url:
        'https://www.reddit.com/r/rust/comments/self102/weekly_qa_thread/',
      read: 1,
    });

    const feedAfterJson200 = db
      .prepare(
        'SELECT etag, last_modified_header, error_count, last_fetch_status FROM feeds WHERE id = ?',
      )
      .get('feed-rss-first');
    expect(feedAfterJson200).toEqual({
      etag: null,
      last_modified_header: null,
      error_count: 0,
      last_fetch_status: 'success',
    });

    mode = 'rss-blocked-json-304';
    const subThird = await ingestFeed({ feedId: 'feed-rss-first' });
    expect(subThird).toMatchObject({
      success: true,
      articlesFound: 0,
      articlesNew: 0,
    });
    const json304Call = fetchSpy.mock.calls.at(-1);
    expect(String(json304Call?.[0])).toContain('raw_json=1');
    const json304Headers = new Headers(
      (json304Call?.[1] as RequestInit | undefined)?.headers,
    );
    expect(json304Headers.has('if-none-match')).toBe(false);
    expect(json304Headers.has('if-modified-since')).toBe(false);

    db.prepare(
      `INSERT INTO feeds (id, url, title, source_type, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'reddit', 1, ?, ?)`,
    ).run(
      'feed-sub-json-first',
      'https://www.reddit.com/r/rust/hot',
      'r/rust hot',
      now,
      now,
    );

    mode = 'rss-blocked-json-200';
    const subJsonFirst = await ingestFeed({ feedId: 'feed-sub-json-first' });
    expect(subJsonFirst).toMatchObject({
      success: true,
      articlesFound: 2,
      articlesNew: 2,
    });
    const subJsonCategories = db
      .prepare(
        'SELECT guid, title, categories FROM articles WHERE feed_id = ? ORDER BY guid',
      )
      .all('feed-sub-json-first') as Array<{
      guid: string;
      title: string;
      categories: string;
    }>;
    expect(JSON.parse(subJsonCategories[0]!.categories)).toEqual([
      'r/rust',
      'Compiler & Runtime',
    ]);
    expect(JSON.parse(subJsonCategories[1]!.categories)).toEqual([
      'r/rust',
      'Community & Help',
    ]);

    const commentsFirst = await ingestFeed({ feedId: 'feed-json-first' });
    expect(commentsFirst).toMatchObject({
      success: true,
      articlesFound: 1,
      articlesNew: 1,
    });
    db.prepare(
      'UPDATE articles SET read = 1, jev_score = 0.91 WHERE feed_id = ?',
    ).run('feed-json-first');

    mode = 'rss-ok';
    const subJsonSecond = await ingestFeed({ feedId: 'feed-sub-json-first' });
    expect(subJsonSecond).toMatchObject({
      success: true,
      articlesFound: 2,
      articlesNew: 0,
    });

    const commentsSecond = await ingestFeed({ feedId: 'feed-json-first' });
    expect(commentsSecond).toMatchObject({
      success: true,
      articlesFound: 1,
      articlesNew: 0,
    });

    mode = 'rss-blocked-json-200';
    const commentsThird = await ingestFeed({ feedId: 'feed-json-first' });
    expect(commentsThird).toMatchObject({
      success: true,
      articlesFound: 1,
      articlesNew: 0,
    });

    const commentRows = db
      .prepare(
        'SELECT guid, url, external_url, comments_url, title, read, jev_score FROM articles WHERE feed_id = ?',
      )
      .all('feed-json-first');
    expect(commentRows).toEqual([
      {
        guid: 't1_com201',
        url: 'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/com201',
        external_url: '',
        comments_url:
          'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/',
        title: '/u/carol on Borrowing & Lifetimes',
        read: 1,
        jev_score: 0.91,
      },
    ]);

    // Also verify fresh .rss-first /user/<name>/comments ingestion stores parent-thread comments_url
    db.prepare(
      `INSERT INTO feeds (id, url, title, source_type, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'reddit', 1, ?, ?)`,
    ).run(
      'feed-user-comments-rss-first',
      'https://www.reddit.com/user/carol/comments?limit=10',
      'u/carol comments rss',
      now,
      now,
    );
    mode = 'rss-ok';
    const rssCommentsIngest = await ingestFeed({
      feedId: 'feed-user-comments-rss-first',
    });
    expect(rssCommentsIngest).toMatchObject({
      success: true,
      articlesFound: 1,
      articlesNew: 1,
    });
    const rssCommentRow = db
      .prepare(
        'SELECT guid, url, external_url, comments_url FROM articles WHERE feed_id = ?',
      )
      .get('feed-user-comments-rss-first');
    expect(rssCommentRow).toEqual({
      guid: 't1_com201',
      url: 'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/com201',
      external_url: '',
      comments_url:
        'https://www.reddit.com/r/rust/comments/p200/borrowing_lifetimes/',
    });
  });

  it('succeeds in one poll on .rss 429 -> .json 200, keeps zero-item .rss feeds eligible for .json probes without storing validators, and collapses /comments/ threads across .rss and .json switches', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    const { discoverAndValidateFeedSource } =
      await import('#lib/server/feed-management.ts');
    const db = getDb();
    const now = Date.now();

    // 1. Discovery + ingestFeed succeed in one poll when .rss returns HTTP 429 and .json returns HTTP 200
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: unknown) => {
        const url = String(input);
        if (url.includes('.rss')) {
          return new Response('Too Many Requests', {
            status: 429,
            headers: { 'retry-after': '120', 'content-type': 'text/plain' },
          });
        }
        return new Response(JSON.stringify(SUBREDDIT_JSON_PAYLOAD), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    const discovered = await discoverAndValidateFeedSource({
      url: 'https://www.reddit.com/r/rust',
    });
    expect(discovered.ok).toBe(true);

    db.prepare(
      `INSERT INTO feeds (id, url, title, source_type, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'reddit', 1, ?, ?)`,
    ).run(
      'feed-429-fallback',
      'https://www.reddit.com/r/rust',
      'r/rust',
      now,
      now,
    );
    const poll429 = await ingestFeed({ feedId: 'feed-429-fallback' });
    expect(poll429).toMatchObject({
      success: true,
      articlesFound: 2,
      articlesNew: 2,
    });

    // 2. Zero-item Reddit feed omits .rss validators in SQLite so subsequent polls do not 304-skip .json fallback
    const EMPTY_SEARCH_ATOM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>search results : rarequery</title>
</feed>`;

    db.prepare(
      `INSERT INTO feeds (id, url, title, source_type, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'reddit', 1, ?, ?)`,
    ).run(
      'feed-quiet-search',
      'https://www.reddit.com/search?q=rarequery',
      'search: rarequery',
      now,
      now,
    );

    const quietFetchSpy = vi
      .fn()
      .mockImplementation(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const reqHeaders = new Headers(init?.headers);
        if (url.includes('.rss')) {
          if (
            reqHeaders.get('if-none-match') === 'W/"quiet-rss-v1"' ||
            reqHeaders.get('if-modified-since') ===
              'Sun, 06 Dec 2026 02:00:00 GMT'
          ) {
            return new Response(null, { status: 304 });
          }
          return new Response(EMPTY_SEARCH_ATOM_XML, {
            status: 200,
            headers: {
              'content-type': 'application/atom+xml; charset=UTF-8',
              etag: 'W/"quiet-rss-v1"',
              'last-modified': 'Sun, 06 Dec 2026 02:00:00 GMT',
            },
          });
        }
        return new Response(JSON.stringify({ data: { children: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });
    vi.stubGlobal('fetch', quietFetchSpy);

    const quietFirst = await ingestFeed({ feedId: 'feed-quiet-search' });
    expect(quietFirst).toMatchObject({
      success: true,
      articlesFound: 0,
      articlesNew: 0,
    });
    expect(quietFetchSpy).toHaveBeenCalledTimes(2);
    expect(
      db
        .prepare('SELECT etag, last_modified_header FROM feeds WHERE id = ?')
        .get('feed-quiet-search'),
    ).toEqual({
      etag: null,
      last_modified_header: null,
    });

    quietFetchSpy.mockClear();
    const quietSecond = await ingestFeed({ feedId: 'feed-quiet-search' });
    expect(quietSecond).toMatchObject({
      success: true,
      articlesFound: 0,
      articlesNew: 0,
    });
    expect(quietFetchSpy).toHaveBeenCalledTimes(2);
    expect(String(quietFetchSpy.mock.calls[0]?.[0])).toContain('.rss');
    expect(String(quietFetchSpy.mock.calls[1]?.[0])).toContain('.json');

    // 3. Single-thread /r/<sub>/comments/<id> subscription stores one t3_ article with Top comments and zero t1_ rows across .rss <-> .json switches
    const THREAD_ATOM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Thread Title : rust</title>
  <entry>
    <id>t3_th900</id>
    <title>Thread Title</title>
    <link href="https://www.reddit.com/r/rust/comments/th900/thread_title/" />
    <author><name>/u/alice</name></author>
    <category term="rust" label="r/rust" />
    <published>2026-03-01T15:00:00+00:00</published>
    <content type="html">&lt;!-- SC_OFF --&gt;&lt;div class=&quot;md&quot;&gt;&lt;p&gt;Thread OP body.&lt;/p&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt; &amp;#32; submitted by &amp;#32; &lt;a href=&quot;https://www.reddit.com/user/alice&quot;&gt;/u/alice&lt;/a&gt; &lt;br/&gt; &lt;span&gt;&lt;a href=&quot;https://www.reddit.com/r/rust/comments/th900/thread_title/&quot;&gt;[link]&lt;/a&gt;&lt;/span&gt; &amp;#32; &lt;span&gt;&lt;a href=&quot;https://www.reddit.com/r/rust/comments/th900/thread_title/&quot;&gt;[comments]&lt;/a&gt;&lt;/span&gt;</content>
  </entry>
  <entry>
    <id>t1_thc1</id>
    <title>/u/bob on Thread Title</title>
    <link href="https://www.reddit.com/r/rust/comments/th900/thread_title/thc1/" />
    <author><name>/u/bob</name></author>
    <category term="rust" label="r/rust" />
    <published>2026-03-01T15:05:00+00:00</published>
    <content type="html">&lt;!-- SC_OFF --&gt;&lt;div class=&quot;md&quot;&gt;&lt;p&gt;First top comment.&lt;/p&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt;</content>
  </entry>
  <entry>
    <id>t1_thc2</id>
    <title>/u/carol on Thread Title</title>
    <link href="https://www.reddit.com/r/rust/comments/th900/thread_title/thc2/" />
    <author><name>/u/carol</name></author>
    <category term="rust" label="r/rust" />
    <published>2026-03-01T15:10:00+00:00</published>
    <content type="html">&lt;!-- SC_OFF --&gt;&lt;div class=&quot;md&quot;&gt;&lt;p&gt;Second top comment.&lt;/p&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt;</content>
  </entry>
</feed>`;

    const THREAD_JSON_PAYLOAD = [
      {
        kind: 'Listing',
        data: {
          children: [
            {
              kind: 't3',
              data: {
                id: 'th900',
                name: 't3_th900',
                title: 'Thread Title',
                permalink: '/r/rust/comments/th900/thread_title/',
                author: 'alice',
                is_self: true,
                selftext: 'Thread OP body.',
                subreddit: 'rust',
                created_utc: 1772377200,
              },
            },
          ],
        },
      },
      {
        kind: 'Listing',
        data: {
          children: [
            {
              kind: 't1',
              data: {
                id: 'thc1',
                name: 't1_thc1',
                author: 'bob',
                body: 'First top comment.',
                score: 15,
                created_utc: 1772377500,
              },
            },
            {
              kind: 't1',
              data: {
                id: 'thc2',
                name: 't1_thc2',
                author: 'carol',
                body: 'Second top comment.',
                score: 9,
                created_utc: 1772377800,
              },
            },
          ],
        },
      },
    ];

    db.prepare(
      `INSERT INTO feeds (id, url, title, source_type, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'reddit', 1, ?, ?)`,
    ).run(
      'feed-thread-sub',
      'https://www.reddit.com/r/rust/comments/th900/thread_title',
      'Thread sub',
      now,
      now,
    );

    let threadMode: 'rss' | 'json' = 'rss';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: unknown) => {
        const url = String(input);
        if (url.includes('.rss')) {
          if (threadMode === 'rss') {
            return new Response(THREAD_ATOM_XML, {
              status: 200,
              headers: {
                'content-type': 'application/atom+xml; charset=UTF-8',
              },
            });
          }
          return new Response('Rate limited', { status: 429 });
        }
        return new Response(JSON.stringify(THREAD_JSON_PAYLOAD), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    const threadRssFirst = await ingestFeed({ feedId: 'feed-thread-sub' });
    expect(threadRssFirst).toMatchObject({
      success: true,
      articlesFound: 1,
      articlesNew: 1,
    });

    threadMode = 'json';
    const threadJsonFallback = await ingestFeed({ feedId: 'feed-thread-sub' });
    expect(threadJsonFallback).toMatchObject({
      success: true,
      articlesFound: 1,
      articlesNew: 0,
    });

    threadMode = 'rss';
    const threadRssRecovery = await ingestFeed({ feedId: 'feed-thread-sub' });
    expect(threadRssRecovery).toMatchObject({
      success: true,
      articlesFound: 1,
      articlesNew: 0,
    });

    const threadRows = db
      .prepare(
        'SELECT guid, summary, comments_url FROM articles WHERE feed_id = ?',
      )
      .all('feed-thread-sub') as Array<{
      guid: string;
      summary: string;
      comments_url: string;
    }>;
    expect(threadRows).toHaveLength(1);
    expect(threadRows[0]?.guid).toBe('t3_th900');
    expect(threadRows[0]?.summary).toContain('Top comments:');
    expect(threadRows[0]?.summary).toContain('First top comment.');
    expect(threadRows[0]?.summary.length).toBeLessThanOrEqual(500);
    expect(threadRows[0]?.comments_url).toBe(
      'https://www.reddit.com/r/rust/comments/th900/thread_title/',
    );
  });

  it('routes background crawl, manual content extraction, and archive mode for .rss link posts to the external publisher URL', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    const {
      fetchArticlePublisherOutcome,
      getArticleCrawlRow,
      getArticlePublisherTargetUrl,
    } = await import('#lib/server/feed/article-crawl.ts');
    const { POST: extractContentPost } =
      await import('../../../routes/api/articles/[id]/content/+server.ts');
    const { load: loadArticlePage } =
      await import('../../../routes/articles/[id]/+page.server.ts');

    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, source_type, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'reddit', 1, ?, ?)`,
    ).run(
      'feed-crawl-rss',
      'https://www.reddit.com/r/rust',
      'r/rust',
      now,
      now,
    );

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(SUBREDDIT_ATOM_XML, {
          status: 200,
          headers: { 'content-type': 'application/atom+xml; charset=UTF-8' },
        }),
      ),
    );

    const ingested = await ingestFeed({ feedId: 'feed-crawl-rss' });
    expect(ingested.success).toBe(true);

    const linkArticle = db
      .prepare(
        'SELECT id, url, external_url, comments_url, body_origin FROM articles WHERE guid = ?',
      )
      .get('t3_link101') as {
      id: string;
      url: string;
      external_url: string;
      comments_url: string;
      body_origin: string;
    };
    const selfArticle = db
      .prepare(
        'SELECT id, url, external_url, comments_url, body_origin FROM articles WHERE guid = ?',
      )
      .get('t3_self102') as {
      id: string;
      url: string;
      external_url: string;
      comments_url: string;
      body_origin: string;
    };

    expect(linkArticle.external_url).toBe(
      'https://blog.rust-lang.example/2026/async-await',
    );
    expect(linkArticle.comments_url).toBe(
      'https://www.reddit.com/r/rust/comments/link101/async_await_2026/',
    );
    expect(linkArticle.body_origin).toBe('summary');
    expect(selfArticle.external_url).toBe('');
    expect(selfArticle.comments_url).toBe(
      'https://www.reddit.com/r/rust/comments/self102/weekly_qa_thread/',
    );
    expect(selfArticle.body_origin).toBe('full');

    const crawlRow = getArticleCrawlRow(linkArticle.id, db)!;
    expect(getArticlePublisherTargetUrl(crawlRow)).toBe(
      'https://blog.rust-lang.example/2026/async-await',
    );

    archiveMocks.fetchPublisherArticle.mockResolvedValue({
      title: 'Async & Await — "2026" Edition',
      content:
        '<p>Full publisher article body explaining async traits, executors, and structured concurrency in detail for Rust 2026 readers.</p>',
    });
    const outcome = await fetchArticlePublisherOutcome(crawlRow);
    expect(outcome.failure).toBeNull();
    expect(outcome.extracted?.content).toContain(
      'Full publisher article body explaining async traits',
    );
    expect(archiveMocks.fetchPublisherArticle).toHaveBeenLastCalledWith(
      'https://blog.rust-lang.example/2026/async-await',
      undefined,
      undefined,
    );

    archiveMocks.fetchPublisherArticle.mockClear();
    archiveMocks.fetchPublisherArticle.mockResolvedValueOnce({
      title: 'Async & Await — "2026" Edition',
      content:
        '<p>Full publisher article body explaining async traits, executors, and structured concurrency in detail for Rust 2026 readers with extra paragraphs to exceed stub length.</p>',
    });
    const manualResp = await extractContentPost({
      locals: { sessionId: 'sess-test' },
      params: { id: linkArticle.id },
    } as Parameters<typeof extractContentPost>[0]);
    expect(manualResp.status).toBe(200);
    expect(archiveMocks.fetchPublisherArticle).toHaveBeenCalledWith(
      'https://blog.rust-lang.example/2026/async-await',
      undefined,
      undefined,
    );

    // Unarchived 'crawled' row from manual publisher extraction still fetches archive mirrors for external_url
    archiveMocks.fetchArchivedArticle.mockResolvedValueOnce({
      title: 'Archived Async & Await',
      content:
        '<p>Archived full text from publisher snapshot with comprehensive technical details beyond the extracted article body so archive mode verifies target URL resolution cleanly.</p>',
      archiveUrl: 'https://archive.example/snapshot/1',
    });
    const firstArchiveLoad = (await loadArticlePage({
      locals: { sessionId: 'sess-test' },
      params: { id: linkArticle.id },
      url: new URL(`http://localhost/articles/${linkArticle.id}?mode=archive`),
    } as Parameters<typeof loadArticlePage>[0])) as {
      article: { archive_url?: string };
      archiveFailed: boolean;
    };
    expect(archiveMocks.fetchArchivedArticle).toHaveBeenCalledWith(
      'https://blog.rust-lang.example/2026/async-await',
      'Async & Await — "2026" Edition',
      undefined,
    );
    expect(firstArchiveLoad.archiveFailed).toBe(false);
    expect(firstArchiveLoad.article.archive_url).toBe(
      'https://archive.example/snapshot/1',
    );

    // Subsequent archive mode visit reuses the verified 'archive' job without hitting mirrors
    archiveMocks.fetchArchivedArticle.mockClear();
    const secondArchiveLoad = (await loadArticlePage({
      locals: { sessionId: 'sess-test' },
      params: { id: linkArticle.id },
      url: new URL(`http://localhost/articles/${linkArticle.id}?mode=archive`),
    } as Parameters<typeof loadArticlePage>[0])) as {
      article: { archive_url?: string };
      archiveFailed: boolean;
    };
    expect(archiveMocks.fetchArchivedArticle).not.toHaveBeenCalled();
    expect(secondArchiveLoad.archiveFailed).toBe(false);
    expect(secondArchiveLoad.article.archive_url).toBe(
      'https://archive.example/snapshot/1',
    );
  });

  it('preserves JSON fallback eligibility across polls when empty RSS 200 has validators and JSON initially fails before recovering', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    const db = getDb();
    const now = Date.now();

    const EMPTY_SEARCH_ATOM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>search results : flakyjson</title>
</feed>`;
    const RSS_ETAG = 'W/"flaky-empty-rss-v1"';
    const RSS_LAST_MODIFIED = 'Sun, 06 Dec 2026 03:00:00 GMT';

    db.prepare(
      `INSERT INTO feeds (id, url, title, source_type, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'reddit', 1, ?, ?)`,
    ).run(
      'feed-flaky-json',
      'https://www.reddit.com/search?q=flakyjson',
      'search: flakyjson',
      now,
      now,
    );

    let jsonRecovered = false;
    const twoPollFetchSpy = vi
      .fn()
      .mockImplementation(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const reqHeaders = new Headers(init?.headers);
        if (url.includes('.rss')) {
          if (
            reqHeaders.get('if-none-match') === RSS_ETAG ||
            reqHeaders.get('if-modified-since') === RSS_LAST_MODIFIED
          ) {
            return new Response(null, { status: 304 });
          }
          return new Response(EMPTY_SEARCH_ATOM_XML, {
            status: 200,
            headers: {
              'content-type': 'application/atom+xml; charset=UTF-8',
              etag: RSS_ETAG,
              'last-modified': RSS_LAST_MODIFIED,
            },
          });
        }

        if (!jsonRecovered) {
          return new Response('Service Unavailable', {
            status: 503,
            headers: { 'content-type': 'text/plain', 'retry-after': '60' },
          });
        }

        return new Response(
          JSON.stringify({
            data: {
              children: [
                {
                  kind: 't3',
                  data: {
                    id: 'rec1',
                    name: 't3_rec1',
                    title: 'Recovered JSON Post',
                    permalink: '/r/rust/comments/rec1/recovered_json_post/',
                    is_self: true,
                    subreddit: 'rust',
                  },
                },
              ],
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      });
    vi.stubGlobal('fetch', twoPollFetchSpy);

    // Poll 1: empty RSS 200 with validators + failed JSON 503 succeeds without persisting RSS validators
    const firstPoll = await ingestFeed({ feedId: 'feed-flaky-json' });
    expect(firstPoll).toMatchObject({
      success: true,
      articlesFound: 0,
      articlesNew: 0,
    });
    expect(twoPollFetchSpy).toHaveBeenCalledTimes(2);
    expect(
      db
        .prepare(
          'SELECT etag, last_modified_header, error_count, last_fetch_status FROM feeds WHERE id = ?',
        )
        .get('feed-flaky-json'),
    ).toEqual({
      etag: null,
      last_modified_header: null,
      error_count: 0,
      last_fetch_status: 'success',
    });

    // Poll 2: unchanged RSS (would return 304 if sent Poll 1's RSS validators) + recovered populated JSON
    jsonRecovered = true;
    twoPollFetchSpy.mockClear();
    const secondPoll = await ingestFeed({ feedId: 'feed-flaky-json' });
    expect(secondPoll).toMatchObject({
      success: true,
      articlesFound: 1,
      articlesNew: 1,
    });
    expect(twoPollFetchSpy).toHaveBeenCalledTimes(2);
    expect(String(twoPollFetchSpy.mock.calls[0]?.[0])).toContain('.rss');
    expect(String(twoPollFetchSpy.mock.calls[1]?.[0])).toContain('.json');
    const secondPollRssHeaders = new Headers(
      (twoPollFetchSpy.mock.calls[0]?.[1] as RequestInit | undefined)?.headers,
    );
    expect(secondPollRssHeaders.has('if-none-match')).toBe(false);
    expect(secondPollRssHeaders.has('if-modified-since')).toBe(false);

    // RSS validators still must not leak onto the populated JSON result
    expect(
      db
        .prepare('SELECT etag, last_modified_header FROM feeds WHERE id = ?')
        .get('feed-flaky-json'),
    ).toEqual({
      etag: null,
      last_modified_header: null,
    });

    const ingestedArticles = db
      .prepare('SELECT guid, title FROM articles WHERE feed_id = ?')
      .all('feed-flaky-json');
    expect(ingestedArticles).toEqual([
      { guid: 't3_rec1', title: 'Recovered JSON Post' },
    ]);
  });

  it('preserves JSON fallback eligibility across polls when empty RSS 200 + empty JSON 200 transitions to populated JSON', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    const db = getDb();
    const now = Date.now();

    const EMPTY_SEARCH_ATOM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>search results : quiettransition</title>
</feed>`;
    const RSS_ETAG = 'W/"empty-success-rss-v1"';
    const RSS_LAST_MODIFIED = 'Sun, 06 Dec 2026 04:00:00 GMT';
    const JSON_ETAG = '"empty-success-json-v1"';
    const JSON_LAST_MODIFIED = 'Sun, 06 Dec 2026 04:05:00 GMT';

    db.prepare(
      `INSERT INTO feeds (id, url, title, source_type, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'reddit', 1, ?, ?)`,
    ).run(
      'feed-empty-success-transition',
      'https://www.reddit.com/search?q=quiettransition',
      'search: quiettransition',
      now,
      now,
    );

    let jsonHasItems = false;
    const transitionFetchSpy = vi
      .fn()
      .mockImplementation(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const reqHeaders = new Headers(init?.headers);
        if (url.includes('.rss')) {
          if (
            reqHeaders.get('if-none-match') === RSS_ETAG ||
            reqHeaders.get('if-modified-since') === RSS_LAST_MODIFIED
          ) {
            return new Response(null, { status: 304 });
          }
          return new Response(EMPTY_SEARCH_ATOM_XML, {
            status: 200,
            headers: {
              'content-type': 'application/atom+xml; charset=UTF-8',
              etag: RSS_ETAG,
              'last-modified': RSS_LAST_MODIFIED,
            },
          });
        }

        if (!jsonHasItems) {
          return new Response(JSON.stringify({ data: { children: [] } }), {
            status: 200,
            headers: {
              'content-type': 'application/json',
              etag: JSON_ETAG,
              'last-modified': JSON_LAST_MODIFIED,
            },
          });
        }

        return new Response(
          JSON.stringify({
            data: {
              children: [
                {
                  kind: 't3',
                  data: {
                    id: 'trans1',
                    name: 't3_trans1',
                    title: 'Newly Indexed JSON Post',
                    permalink: '/r/rust/comments/trans1/newly_indexed_json/',
                    is_self: true,
                    subreddit: 'rust',
                  },
                },
              ],
            },
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              etag: '"populated-json-v2"',
              'last-modified': 'Sun, 06 Dec 2026 04:10:00 GMT',
            },
          },
        );
      });
    vi.stubGlobal('fetch', transitionFetchSpy);

    // Poll 1: empty RSS 200 + empty JSON 200 succeeds without storing either representation's validators
    const poll1 = await ingestFeed({ feedId: 'feed-empty-success-transition' });
    expect(poll1).toMatchObject({
      success: true,
      articlesFound: 0,
      articlesNew: 0,
    });
    expect(transitionFetchSpy).toHaveBeenCalledTimes(2);
    const poll1JsonHeaders = new Headers(
      (transitionFetchSpy.mock.calls[1]?.[1] as RequestInit | undefined)
        ?.headers,
    );
    expect(poll1JsonHeaders.has('if-none-match')).toBe(false);
    expect(poll1JsonHeaders.has('if-modified-since')).toBe(false);
    expect(
      db
        .prepare(
          'SELECT etag, last_modified_header, error_count, last_fetch_status FROM feeds WHERE id = ?',
        )
        .get('feed-empty-success-transition'),
    ).toEqual({
      etag: null,
      last_modified_header: null,
      error_count: 0,
      last_fetch_status: 'success',
    });

    // Poll 2: unchanged empty RSS (would return 304 if sent Poll 1 validators) + now-populated JSON
    jsonHasItems = true;
    transitionFetchSpy.mockClear();
    const poll2 = await ingestFeed({ feedId: 'feed-empty-success-transition' });
    expect(poll2).toMatchObject({
      success: true,
      articlesFound: 1,
      articlesNew: 1,
    });
    expect(transitionFetchSpy).toHaveBeenCalledTimes(2);
    expect(String(transitionFetchSpy.mock.calls[0]?.[0])).toContain('.rss');
    expect(String(transitionFetchSpy.mock.calls[1]?.[0])).toContain('.json');
    const poll2RssHeaders = new Headers(
      (transitionFetchSpy.mock.calls[0]?.[1] as RequestInit | undefined)
        ?.headers,
    );
    const poll2JsonHeaders = new Headers(
      (transitionFetchSpy.mock.calls[1]?.[1] as RequestInit | undefined)
        ?.headers,
    );
    expect(poll2RssHeaders.has('if-none-match')).toBe(false);
    expect(poll2RssHeaders.has('if-modified-since')).toBe(false);
    expect(poll2JsonHeaders.has('if-none-match')).toBe(false);
    expect(poll2JsonHeaders.has('if-modified-since')).toBe(false);
    expect(
      db
        .prepare('SELECT etag, last_modified_header FROM feeds WHERE id = ?')
        .get('feed-empty-success-transition'),
    ).toEqual({
      etag: null,
      last_modified_header: null,
    });
    expect(
      db
        .prepare('SELECT guid, title FROM articles WHERE feed_id = ?')
        .all('feed-empty-success-transition'),
    ).toEqual([{ guid: 't3_trans1', title: 'Newly Indexed JSON Post' }]);
  });

  it('never leaks populated JSON fallback validators to RSS or RSS validators to JSON across consecutive polls', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { ingestFeed } = await import('#lib/server/feed/ingester.ts');
    const db = getDb();
    const now = Date.now();

    const EMPTY_SEARCH_ATOM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>search results : isolatedvalidators</title>
</feed>`;
    const RSS_ETAG = 'W/"isolated-rss-v1"';
    const RSS_LAST_MODIFIED = 'Sun, 06 Dec 2026 05:00:00 GMT';
    const JSON_ETAG = '"isolated-json-v1"';
    const JSON_LAST_MODIFIED = 'Sun, 06 Dec 2026 05:05:00 GMT';

    db.prepare(
      `INSERT INTO feeds (id, url, title, source_type, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'reddit', 1, ?, ?)`,
    ).run(
      'feed-isolated-validators',
      'https://www.reddit.com/search?q=isolatedvalidators',
      'search: isolatedvalidators',
      now,
      now,
    );

    let pollNumber = 0;
    const isolatedFetchSpy = vi
      .fn()
      .mockImplementation(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const reqHeaders = new Headers(init?.headers);
        if (url.includes('.rss')) {
          // If a JSON validator ever reached RSS, fail loudly with a bogus 304
          if (
            reqHeaders.get('if-none-match') === JSON_ETAG ||
            reqHeaders.get('if-modified-since') === JSON_LAST_MODIFIED
          ) {
            return new Response(null, { status: 304 });
          }
          if (pollNumber === 1) {
            return new Response(EMPTY_SEARCH_ATOM_XML, {
              status: 200,
              headers: {
                'content-type': 'application/atom+xml; charset=UTF-8',
                etag: RSS_ETAG,
                'last-modified': RSS_LAST_MODIFIED,
              },
            });
          }
          if (pollNumber === 2) {
            return new Response(SUBREDDIT_ATOM_XML, {
              status: 200,
              headers: {
                'content-type': 'application/atom+xml; charset=UTF-8',
                etag: RSS_ETAG,
                'last-modified': RSS_LAST_MODIFIED,
              },
            });
          }
          // Poll 3: RSS returns 403 after Poll 2 stored RSS validators
          return new Response('Forbidden', {
            status: 403,
            headers: { 'content-type': 'text/plain' },
          });
        }

        // If an RSS validator ever reached JSON, fail loudly with a bogus 304
        if (
          reqHeaders.get('if-none-match') === RSS_ETAG ||
          reqHeaders.get('if-modified-since') === RSS_LAST_MODIFIED
        ) {
          return new Response(null, { status: 304 });
        }
        return new Response(
          JSON.stringify({
            data: {
              children: [
                {
                  kind: 't3',
                  data: {
                    id: `iso${pollNumber}`,
                    name: `t3_iso${pollNumber}`,
                    title: `JSON Fallback Post ${pollNumber}`,
                    permalink: `/r/rust/comments/iso${pollNumber}/json_fallback/`,
                    is_self: true,
                    subreddit: 'rust',
                  },
                },
              ],
            },
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              etag: JSON_ETAG,
              'last-modified': JSON_LAST_MODIFIED,
            },
          },
        );
      });
    vi.stubGlobal('fetch', isolatedFetchSpy);

    // Poll 1: empty RSS 200 + populated JSON 200 with JSON validators -> ingests JSON item without persisting JSON validators
    pollNumber = 1;
    const poll1 = await ingestFeed({ feedId: 'feed-isolated-validators' });
    expect(poll1).toMatchObject({
      success: true,
      articlesFound: 1,
      articlesNew: 1,
    });
    expect(
      db
        .prepare('SELECT etag, last_modified_header FROM feeds WHERE id = ?')
        .get('feed-isolated-validators'),
    ).toEqual({
      etag: null,
      last_modified_header: null,
    });

    // Poll 2: RSS must NOT receive Poll 1's JSON validators, and populated RSS 200 stores RSS validators
    pollNumber = 2;
    isolatedFetchSpy.mockClear();
    const poll2 = await ingestFeed({ feedId: 'feed-isolated-validators' });
    expect(poll2).toMatchObject({
      success: true,
      articlesFound: 2,
      articlesNew: 2,
    });
    expect(isolatedFetchSpy).toHaveBeenCalledTimes(1);
    const poll2RssHeaders = new Headers(
      (isolatedFetchSpy.mock.calls[0]?.[1] as RequestInit | undefined)?.headers,
    );
    expect(poll2RssHeaders.has('if-none-match')).toBe(false);
    expect(poll2RssHeaders.has('if-modified-since')).toBe(false);
    expect(
      db
        .prepare('SELECT etag, last_modified_header FROM feeds WHERE id = ?')
        .get('feed-isolated-validators'),
    ).toEqual({
      etag: RSS_ETAG,
      last_modified_header: RSS_LAST_MODIFIED,
    });

    // Poll 3: RSS fails with 403 (after receiving Poll 2's RSS validators); JSON fallback must NOT receive RSS validators and must NOT persist JSON validators
    pollNumber = 3;
    isolatedFetchSpy.mockClear();
    const poll3 = await ingestFeed({ feedId: 'feed-isolated-validators' });
    expect(poll3).toMatchObject({
      success: true,
      articlesFound: 1,
      articlesNew: 1,
    });
    expect(isolatedFetchSpy).toHaveBeenCalledTimes(2);
    const poll3RssHeaders = new Headers(
      (isolatedFetchSpy.mock.calls[0]?.[1] as RequestInit | undefined)?.headers,
    );
    const poll3JsonHeaders = new Headers(
      (isolatedFetchSpy.mock.calls[1]?.[1] as RequestInit | undefined)?.headers,
    );
    expect(poll3RssHeaders.get('if-none-match')).toBe(RSS_ETAG);
    expect(poll3RssHeaders.get('if-modified-since')).toBe(RSS_LAST_MODIFIED);
    expect(poll3JsonHeaders.has('if-none-match')).toBe(false);
    expect(poll3JsonHeaders.has('if-modified-since')).toBe(false);
    expect(
      db
        .prepare('SELECT etag, last_modified_header FROM feeds WHERE id = ?')
        .get('feed-isolated-validators'),
    ).toEqual({
      etag: null,
      last_modified_header: null,
    });
  });
});
