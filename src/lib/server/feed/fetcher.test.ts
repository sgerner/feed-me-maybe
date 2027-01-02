import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi.fn().mockResolvedValue([{ address: '8.8.8.8', family: 4 }]),
  },
}));

describe('Feed Fetcher', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should reject invalid URLs', async () => {
    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('not-a-url');
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('should reject non-http protocols', async () => {
    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('ftp://example.com/rss');
    expect(result.success).toBe(false);
    expect(result.error).toContain('http');
  });

  it('discovers a relative alternate feed URL from a website', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          '<html><head><link rel="alternate" type="application/rss+xml" href="feed.xml"></head></html>',
          { headers: { 'content-type': 'text/html' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          '<rss version="2.0"><channel><title>Feed</title></channel></rss>',
          { headers: { 'content-type': 'application/rss+xml' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/blog/', {
      discover: true,
    });
    expect(result).toMatchObject({
      success: true,
      subscriptionUrl: 'https://example.com/blog/feed.xml',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('ignores a <meta> charset quoted inside RSS served as text/html', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            '<?xml version="1.0"?>\n<!-- generated -->\n<rss version="2.0"><channel><title>Feed</title>' +
              '<item><guid>1</guid><link>https://example.com/1</link><title>Café — €</title>' +
              '<description><![CDATA[<meta charset="windows-1252">]]></description>' +
              '</item></channel></rss>',
            { headers: { 'content-type': 'text/html' } },
          ),
        ),
    );
    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/feed');
    expect(result).toMatchObject({
      success: true,
      items: [{ title: 'Café — €' }],
    });
  });

  it('accepts JSON Feed and preserves plain-text content', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            version: 'https://jsonfeed.org/version/1.1',
            title: 'A JSON feed',
            items: [{ id: 'one', url: '/story', content_text: 'A < B' }],
          }),
          { headers: { 'content-type': 'application/feed+json' } },
        ),
      ),
    );
    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/feed.json');
    expect(result).toMatchObject({
      success: true,
      items: [
        { guid: 'one', url: 'https://example.com/story', content: 'A &lt; B' },
      ],
    });
  });

  it('discovers a JSON Feed from a headless HTML5 document', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            '<!doctype html><link REL="alternate" TYPE="application/json" HREF="feed.json">',
            { headers: { 'content-type': 'text/html' } },
          ),
        )
        .mockResolvedValueOnce(
          Response.json({
            version: 'https://jsonfeed.org/version/1.1',
            title: 'Discovered feed',
            items: [],
          }),
        ),
    );
    const { fetchFeed } = await import('./fetcher');
    expect(
      await fetchFeed('https://example.com/blog/', { discover: true }),
    ).toMatchObject({
      success: true,
      subscriptionUrl: 'https://example.com/blog/feed.json',
    });
  });

  it('proxies requests through a configured worker', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({
        'content-type': 'application/rss+xml',
      }),
      text: async () =>
        '<rss version="2.0"><channel><title>Proxy Feed</title><item><title>Item 1</title><link>https://example.com/1</link></item></channel></rss>',
    });
    vi.stubGlobal('fetch', fetchMock);

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/rss', {
      proxyBaseUrl: 'https://proxy.example.workers.dev',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://proxy.example.workers.dev/?url=https%3A%2F%2Fexample.com%2Frss',
    );
    expect(result.success).toBe(true);
    expect(result.title).toBe('Proxy Feed');
  });

  it('keeps redirect hops behind the proxy and resolves links against the feed', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: '/moved/feed.xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://publisher.example/story/feed.xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          '<rss version="2.0"><channel><title>Feed</title><item><title>Story</title><link>item</link></item></channel></rss>',
          { headers: { 'content-type': 'application/rss+xml' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/rss', {
      proxyBaseUrl: 'https://proxy.example.workers.dev',
    });
    const targets = fetchMock.mock.calls.map(([url]) => {
      const proxy = new URL(url);
      expect(proxy.hostname).toBe('proxy.example.workers.dev');
      return proxy.searchParams.get('url');
    });
    expect(targets).toEqual([
      'https://example.com/rss',
      'https://example.com/moved/feed.xml',
      'https://publisher.example/story/feed.xml',
    ]);
    expect(result.items[0]?.url).toBe('https://publisher.example/story/item');
  });

  it('sanitizes imported feed content before returning it', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/rss+xml' }),
      text: async () =>
        '<rss version="2.0"><channel><title>Safe Feed</title><item><title>Item</title><link>https://example.com/1</link><description><![CDATA[<p onclick="alert(1)">Safe</p><script>alert(1)</script>]]></description><content:encoded><![CDATA[<img src="javascript:alert(1)" onerror="alert(1)"><strong>Kept</strong>]]></content:encoded></item></channel></rss>',
    });
    vi.stubGlobal('fetch', fetchMock);

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://1.1.1.1/rss');

    expect(result.success).toBe(true);
    expect(result.items[0]?.content).toContain('<strong>Kept</strong>');
    expect(result.items[0]?.content).not.toMatch(
      /script|onclick|onerror|javascript:/i,
    );
  });

  it('reads Atom summary metadata and skips malformed entry dates', async () => {
    const xml = `<?xml version="1.0"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xml:base="https://example.com/releases/">
        <title>Releases</title><author><name>Feed author</name></author>
        <entry><id>urn:release:first</id><title>First</title>
          <link href="self" rel="self"/><link href="#first"/>
          <summary type="html">&lt;p&gt;First release&lt;/p&gt;</summary>
          <category term="alpha"/><published>yesterday-ish</published><updated>2026-01-15T08:00:00Z</updated>
        </entry>
        <entry><id>urn:release:second</id><title>Second</title>
          <link href="#second" rel="alternate"/><updated>bad</updated>
        </entry>
      </feed>`;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(xml, {
          headers: { 'content-type': 'application/atom+xml' },
        }),
      ),
    );
    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/feed');
    expect(result.items).toMatchObject([
      {
        guid: 'urn:release:first',
        url: 'https://example.com/releases/#first',
        author: 'Feed author',
        summary: '<p>First release</p>',
        content: '<p>First release</p>',
        categories: ['alpha'],
        publishedAt: new Date('2026-01-15T08:00:00Z'),
      },
      {
        guid: 'urn:release:second',
        url: 'https://example.com/releases/#second',
        publishedAt: undefined,
      },
    ]);
  });

  it.each([
    ['latin1', 'text/plain', 'windows-1252'],
    ['utf16le', 'application/octet-stream', 'UTF-16'],
    ['utf8', 'application/rdf+xml', 'UTF-8'],
  ] as const)(
    'decodes %s feeds served as %s',
    async (encoding, mimeType, declaration) => {
      const xml = `<?xml version="1.0" encoding="${declaration}"?><rss version="2.0"><channel><title>Café</title></channel></rss>`;
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(Buffer.from(xml, encoding), {
            headers: { 'content-type': mimeType },
          }),
        ),
      );
      const { fetchFeed } = await import('./fetcher');
      expect(await fetchFeed('https://example.com/feeds')).toMatchObject({
        success: true,
        title: 'Café',
      });
    },
  );

  it('forwards Retry-After even when the server returns a problem document and ignores epoch or pre-1970 dates', async () => {
    const before = Date.now();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('{}', {
          status: 429,
          headers: {
            'content-type': 'application/problem+json',
            'retry-after': '120',
          },
        }),
      ),
    );
    const { fetchFeed, readRetryAt } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/feeds');
    expect(result.httpStatus).toBe(429);
    expect(result.retryAt).toBeGreaterThanOrEqual(before + 120_000);

    expect(readRetryAt('Thu, 01 Jan 1970 00:00:00 GMT')).toBeUndefined();
    expect(readRetryAt('Wed, 31 Dec 1969 23:59:59 GMT')).toBeUndefined();
    expect(readRetryAt('Tue, 02 Jan 2035 00:00:00 GMT')).toBe(
      Date.parse('Tue, 02 Jan 2035 00:00:00 GMT'),
    );
  });

  it('rejects non-feed content types', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('<html>not a feed</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      ),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://1.1.1.1/rss');

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/unsupported content type/i);
  });

  it('handles Atom prologs, XHTML/HTML title stripping, Media RSS, and rejects truncated Atom feeds', async () => {
    const truncated = `<?xml version="1.0"?>
      <?xml-stylesheet type="text/xsl" href="style.xsl"?>
      <!DOCTYPE feed>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Truncated</title>
        <entry><id>1</id><title>Partial</title><link href="https://example.com/1"/></entry>`;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(truncated, {
          headers: { 'content-type': 'application/atom+xml', etag: '"e1"' },
        }),
      ),
    );
    const { fetchFeed } = await import('./fetcher');
    const truncatedResult = await fetchFeed('https://example.com/atom.xml');
    expect(truncatedResult.success).toBe(false);
    expect(truncatedResult.items).toEqual([]);
    expect(truncatedResult.etag).toBeUndefined();

    const valid = `<?xml version="1.0"?>
      <?xml-stylesheet type="text/xsl" href="style.xsl"?>
      <!-- comment -->
      <!DOCTYPE feed>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/" xml:base="https://example.com/feed/">
        <title type="html">&lt;b&gt;News &amp;amp; Notes&lt;/b&gt;</title>
        <entry xml:base="posts/">
          <id>atom-1</id>
          <title type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><em>XHTML</em> &amp; Title</div></title>
          <link href="post-1"/>
          <content type="html" xml:base="assets/">&lt;p&gt;&lt;img src="diagram.png"&gt;&lt;/p&gt;</content>
          <media:group>
            <media:content url="video.mp4" type="video/mp4" medium="video"/>
            <media:thumbnail url="thumb.jpg"/>
            <media:description>Media summary text</media:description>
          </media:group>
        </entry>
      </feed>`;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(valid, {
          headers: { 'content-type': 'application/atom+xml' },
        }),
      ),
    );
    const validResult = await fetchFeed('https://example.com/atom.xml');
    expect(validResult.success).toBe(true);
    expect(validResult.title).toBe('News & Notes');
    expect(validResult.items[0]).toMatchObject({
      guid: 'atom-1',
      url: 'https://example.com/feed/posts/post-1',
      title: 'XHTML & Title',
      summary: 'Media summary text',
      imageUrl: 'https://example.com/feed/posts/thumb.jpg',
    });
    expect(validResult.items[0]?.content).toContain(
      'src="https://example.com/feed/posts/assets/diagram.png"',
    );
  });

  it('prefers the first non-empty entry author name and falls back to the first non-empty feed author', async () => {
    const xml = `<?xml version="1.0"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Author Fallback Feed</title>
        <author><name>   </name></author>
        <author><name>Fallback Feed Author</name></author>
        <author><name>Secondary Feed Author</name></author>
        <entry>
          <id>urn:author:1</id>
          <title>Entry With Second Valid Author</title>
          <link href="https://example.com/1"/>
          <author><email>noreply@example.com</email></author>
          <author><name>  Alice Writer  </name></author>
          <author><name>Bob Coauthor</name></author>
        </entry>
        <entry>
          <id>urn:author:2</id>
          <title>Entry With Blank And Missing Author Names</title>
          <link href="https://example.com/2"/>
          <author><name>   </name></author>
          <author><uri>https://example.com/profile</uri></author>
        </entry>
        <entry>
          <id>urn:author:3</id>
          <title>Entry Without Author Tag</title>
          <link href="https://example.com/3"/>
        </entry>
      </feed>`;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(xml, {
          headers: { 'content-type': 'application/atom+xml' },
        }),
      ),
    );
    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/atom.xml');
    expect(result.success).toBe(true);
    expect(result.items.map((item) => item.author)).toEqual([
      'Alice Writer',
      'Fallback Feed Author',
      'Fallback Feed Author',
    ]);
  });

  it('supports prefixed atom: and media:* tags and nested xml:base without media tags shadowing Atom fields', async () => {
    const xml = `<?xml version="1.0"?>
      <atom:feed
        xmlns:atom="http://www.w3.org/2005/Atom"
        xmlns:media="http://search.yahoo.com/mrss/"
        xml:base="https://example.com/root/"
      >
        <atom:title>Prefixed Feed</atom:title>
        <atom:subtitle>Prefixed Subtitle</atom:subtitle>
        <atom:link href="hub/" rel="hub"/>
        <atom:link href="blog/" rel="alternate"/>
        <atom:icon>brand/favicon.png</atom:icon>
        <atom:author><atom:name>Prefixed Feed Author</atom:name></atom:author>
        <atom:entry xml:base="posts/2026/">
          <atom:id>urn:prefixed:1</atom:id>
          <media:title>Media Title Must Not Shadow</media:title>
          <media:description xml:base="media-desc/">Media Description Must Not Shadow</media:description>
          <atom:title>Atom Entry Title</atom:title>
          <atom:link href="item-1.atom" rel="self"/>
          <atom:link href="item-1" rel="alternate"/>
          <atom:category term="releases"/>
          <atom:summary type="html" xml:base="summaries/">&lt;p&gt;&lt;a href="notes.html"&gt;Notes&lt;/a&gt;&lt;/p&gt;</atom:summary>
          <atom:content type="html" xml:base="body/">&lt;p&gt;&lt;img src="chart.png"&gt;&lt;/p&gt;</atom:content>
          <media:group xml:base="gallery/">
            <media:content url="teaser.mp4" type="video/mp4" medium="video"/>
            <media:thumbnail xml:base="thumbs/" url="hero.jpg"/>
          </media:group>
        </atom:entry>
        <atom:entry xml:base="posts/2026/">
          <atom:id>urn:prefixed:2</atom:id>
          <atom:title>Media Fallback Entry</atom:title>
          <atom:link href="item-2"/>
          <media:group xml:base="media-group/">
            <media:description xml:base="desc/">Fallback &lt;media&gt; description</media:description>
          </media:group>
        </atom:entry>
      </atom:feed>`;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(xml, {
          headers: { 'content-type': 'application/atom+xml' },
        }),
      ),
    );
    const { fetchFeed, getRawFetchedItemBodies } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/feed.atom');
    expect(result).toMatchObject({
      success: true,
      format: 'atom',
      title: 'Prefixed Feed',
      description: 'Prefixed Subtitle',
      link: 'https://example.com/root/blog/',
      imageUrl: 'https://example.com/root/brand/favicon.png',
    });
    expect(result.items[0]).toMatchObject({
      guid: 'urn:prefixed:1',
      title: 'Atom Entry Title',
      url: 'https://example.com/root/posts/2026/item-1',
      author: 'Prefixed Feed Author',
      categories: ['releases'],
      imageUrl: 'https://example.com/root/posts/2026/gallery/thumbs/hero.jpg',
    });
    expect(result.items[0]?.summary).toContain(
      'href="https://example.com/root/posts/2026/summaries/notes.html"',
    );
    expect(result.items[0]?.content).toContain(
      'src="https://example.com/root/posts/2026/body/chart.png"',
    );
    expect(result.items[1]).toMatchObject({
      guid: 'urn:prefixed:2',
      url: 'https://example.com/root/posts/2026/item-2',
      author: 'Prefixed Feed Author',
      summary: 'Fallback &lt;media&gt; description',
    });
    expect(getRawFetchedItemBodies(result.items[1]!)?.summaryBase).toBe(
      'https://example.com/root/posts/2026/media-group/desc/',
    );
  });

  it('traverses Atom feed and entry children linearly without rebuilding node.children arrays', async () => {
    const { DOMParser } = await import('linkedom');
    const sampleDoc = new DOMParser().parseFromString(
      '<feed xmlns="http://www.w3.org/2005/Atom"><entry/></feed>',
      'text/xml',
    );
    const elementProto = Object.getPrototypeOf(
      sampleDoc.documentElement,
    ) as object;
    const parentNodeProto = Object.getPrototypeOf(elementProto) as object;

    const buildAtomFeed = (entryCount: number) => {
      const entries = Array.from(
        { length: entryCount },
        (_, idx) => `
          <entry>
            <id>urn:linear:${idx}</id>
            <title>Entry ${idx}</title>
            <link href="https://example.com/items/${idx}" rel="alternate"/>
            <published>2026-03-01T00:00:00Z</published>
            <updated>2026-03-01T01:00:00Z</updated>
            <category term="perf"/>
            <summary type="html">&lt;p&gt;Summary ${idx}&lt;/p&gt;</summary>
            <content type="html">&lt;p&gt;Content ${idx}&lt;/p&gt;</content>
            <media:group>
              <media:thumbnail url="https://example.com/thumbs/${idx}.jpg"/>
            </media:group>
          </entry>`,
      ).join('');
      return `<?xml version="1.0"?>
        <feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
          <title>Linear Scaling Feed</title>
          <subtitle>Single-pass indexing</subtitle>
          <link href="https://example.com/" rel="alternate"/>
          <author><name>Feed Level Author</name></author>
          ${entries}
        </feed>`;
    };

    const { fetchFeed } = await import('./fetcher');
    const measureTraversal = async (entryCount: number) => {
      const xml = buildAtomFeed(entryCount);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(xml, {
            headers: { 'content-type': 'application/atom+xml' },
          }),
        ),
      );
      const childrenSpy = vi.spyOn(
        parentNodeProto as { children: unknown },
        'children',
        'get',
      );
      const firstChildSpy = vi.spyOn(
        parentNodeProto as { firstElementChild: unknown },
        'firstElementChild',
        'get',
      );
      const nextSiblingSpy = vi.spyOn(
        elementProto as { nextElementSibling: unknown },
        'nextElementSibling',
        'get',
      );
      try {
        const result = await fetchFeed('https://example.com/linear.atom');
        expect(result.success).toBe(true);
        expect(result.items).toHaveLength(entryCount);
        expect(result.items[0]?.author).toBe('Feed Level Author');
        expect(result.items[entryCount - 1]?.imageUrl).toBe(
          `https://example.com/thumbs/${entryCount - 1}.jpg`,
        );
        const feedRootScans = firstChildSpy.mock.instances.filter(
          (node) => (node as { localName?: string }).localName === 'feed',
        ).length;
        return {
          childrenReads: childrenSpy.mock.calls.length,
          feedRootScans,
          firstChildReads: firstChildSpy.mock.calls.length,
          nextSiblingReads: nextSiblingSpy.mock.calls.length,
        };
      } finally {
        childrenSpy.mockRestore();
        firstChildSpy.mockRestore();
        nextSiblingSpy.mockRestore();
      }
    };

    const small = await measureTraversal(50);
    const large = await measureTraversal(200);

    expect(small.childrenReads).toBe(0);
    expect(large.childrenReads).toBe(0);
    expect(small.feedRootScans).toBe(1);
    expect(large.feedRootScans).toBe(1);
    // 1 Document.documentElement + 1 <feed> + 1 feed <author> + 2 per entry (<entry> + <media:group>)
    expect(small.firstChildReads).toBe(3 + 50 * 2);
    expect(large.firstChildReads).toBe(3 + 200 * 2);
    // 200 entries is 4x 50 entries; linear traversal stays ~4x rather than ~16x
    expect(large.nextSiblingReads / small.nextSiblingReads).toBeLessThan(4.1);
  });

  it('supports self-closing, namespace-prefixed, and quoted-chevron Atom roots while rejecting comment/CDATA-masked truncation', async () => {
    const { fetchFeed } = await import('./fetcher');

    const cases: Array<{
      xml: string;
      expectedSuccess: boolean;
      expectedTitle?: string;
    }> = [
      {
        xml: '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" title="a>b"/>',
        expectedSuccess: true,
      },
      {
        xml: '<feed/>',
        expectedSuccess: true,
      },
      {
        xml: `<atom:feed xmlns:atom="http://www.w3.org/2005/Atom" data-note="x>y">
          <atom:title>Prefixed Atom</atom:title>
          <atom:entry>
            <atom:id>urn:atom:1</atom:id>
            <atom:title>Entry 1</atom:title>
            <atom:link href="https://example.com/p1"/>
          </atom:entry>
        </atom:feed>`,
        expectedSuccess: true,
        expectedTitle: 'Prefixed Atom',
      },
      {
        xml: '<feed xmlns="http://www.w3.org/2005/Atom"><title>Comment trap</title><!-- </feed> -->',
        expectedSuccess: false,
      },
      {
        xml: '<feed xmlns="http://www.w3.org/2005/Atom"><title>CDATA trap</title><entry><content><![CDATA[</feed>]]></content>',
        expectedSuccess: false,
      },
      {
        xml: '<atom:feed xmlns:atom="http://www.w3.org/2005/Atom"><atom:title>Unclosed prefix</atom:title>',
        expectedSuccess: false,
      },
    ];

    for (const testCase of cases) {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(testCase.xml, {
            headers: { 'content-type': 'application/atom+xml' },
          }),
        ),
      );
      const result = await fetchFeed('https://example.com/atom.xml');
      expect(result.success).toBe(testCase.expectedSuccess);
      if (testCase.expectedSuccess) {
        expect(result.format).toBe('atom');
        if (testCase.expectedTitle) {
          expect(result.title).toBe(testCase.expectedTitle);
        }
      } else {
        expect(result.error).toContain('Truncated Atom feed');
      }
    }
  });

  it('rejects truncated Atom feeds with repeated <feed markers in linear time without stalling concurrent GET /login', async () => {
    const http = await import('node:http');
    const { fetchFeed } = await import('./fetcher');
    const { load: loadLogin } =
      await import('../../../routes/login/+page.server');

    function buildTruncatedAtom(repeatCount: number): string {
      return (
        '<feed xmlns="http://www.w3.org/2005/Atom"><title>Inert</title>' +
        '<feed '.repeat(repeatCount)
      );
    }

    const measureTruncatedFetch = async (
      xml: string,
    ): Promise<{ elapsedMs: number; error?: string; success: boolean }> => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(xml, {
            headers: { 'content-type': 'application/atom+xml' },
          }),
        ),
      );
      const startedAt = performance.now();
      const result = await fetchFeed('https://example.com/truncated-atom.xml');
      return {
        elapsedMs: performance.now() - startedAt,
        error: result.error,
        success: result.success,
      };
    };

    // Warm up JIT before measuring scaling ratio
    await measureTruncatedFetch(buildTruncatedAtom(1000));

    const xml5000 = buildTruncatedAtom(5000);
    const xml20000 = buildTruncatedAtom(20000);

    const samples5000: number[] = [];
    const samples20000: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      const r5000 = await measureTruncatedFetch(xml5000);
      expect(r5000.success).toBe(false);
      expect(r5000.error).toContain('Truncated Atom feed');
      expect(r5000.elapsedMs).toBeLessThan(200);
      samples5000.push(r5000.elapsedMs);

      const r20000 = await measureTruncatedFetch(xml20000);
      expect(r20000.success).toBe(false);
      expect(r20000.error).toContain('Truncated Atom feed');
      expect(r20000.elapsedMs).toBeLessThan(200);
      samples20000.push(r20000.elapsedMs);
    }

    const median = (values: number[]) =>
      [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
    const scalingRatio =
      median(samples20000) / Math.max(median(samples5000), 1);
    expect(scalingRatio).toBeLessThan(6.0);

    const server = http.createServer((req, res) => {
      void (async () => {
        if (req.method === 'GET' && req.url?.startsWith('/login')) {
          const data = await loadLogin({
            cookies: { get: () => undefined },
            url: new URL(req.url, 'http://127.0.0.1'),
          } as unknown as Parameters<typeof loadLogin>[0]);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(data));
          return;
        }
        res.writeHead(404);
        res.end();
      })().catch((error) => {
        res.writeHead(500);
        res.end(String(error));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;

      const requestLogin = () =>
        new Promise<{ statusCode?: number; elapsedMs: number }>(
          (resolve, reject) => {
            const loginStartedAt = performance.now();
            const req = http.get(`http://127.0.0.1:${port}/login`, (res) => {
              res.resume();
              res.on('end', () => {
                resolve({
                  statusCode: res.statusCode,
                  elapsedMs: performance.now() - loginStartedAt,
                });
              });
            });
            req.on('error', reject);
          },
        );

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(xml20000, {
            headers: { 'content-type': 'application/atom+xml' },
          }),
        ),
      );

      const [feedResult, loginResult] = await Promise.all([
        fetchFeed('https://example.com/truncated-atom.xml'),
        requestLogin(),
      ]);

      expect(feedResult.success).toBe(false);
      expect(feedResult.error).toContain('Truncated Atom feed');
      expect(loginResult.statusCode).toBe(200);
      expect(loginResult.elapsedMs).toBeLessThan(200);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('extracts fallback <img> src across quote styles, quoted chevrons, entities, and malformed prefixes without matching lookalike tags', async () => {
    const { extractFirstImgSrc, fetchFeed } = await import('./fetcher');

    expect(
      extractFirstImgSrc(
        '<p>Intro</p><IMG alt="a > b" title=\'c < d\' SRC = "https://cdn.example.com/hero.jpg?w=800&amp;fit=crop&#038;v=2" />',
      ),
    ).toBe('https://cdn.example.com/hero.jpg?w=800&fit=crop&v=2');

    expect(extractFirstImgSrc("<img/src='/images/card.png?x=1&amp;y=2'>")).toBe(
      '/images/card.png?x=1&y=2',
    );

    // Ignore tag-name prefixes like <imgx> and bare <img>, and skip empty/missing src
    expect(
      extractFirstImgSrc(
        '<imgx src="https://cdn.example.com/wrong.jpg">' +
          '<img>' +
          '<img alt="no src">' +
          '<img src="">' +
          '<img src="   ">' +
          '<img data-src="https://cdn.example.com/lazy.jpg">' +
          '<img src="https://cdn.example.com/first.jpg" src="https://cdn.example.com/second.jpg">',
      ),
    ).toBe('https://cdn.example.com/first.jpg');

    // Restart at unquoted < without using unclosed <img candidate, and preserve offsets after Unicode case-folding chars like İ
    expect(
      extractFirstImgSrc(
        '<p>İstanbul</p><img src="https://cdn.example.com/unclosed.jpg" <img src="https://cdn.example.com/closed.jpg">',
      ),
    ).toBe('https://cdn.example.com/closed.jpg');

    // Many unclosed <img prefixes before a closing > or unclosed quote at EOF return empty string rapidly, or fall through to a subsequent valid <img>
    expect(extractFirstImgSrc(`${'<img '.repeat(20000)}>`)).toBe('');
    expect(extractFirstImgSrc(`${'<img '.repeat(20000)}src="inert`)).toBe('');
    expect(
      extractFirstImgSrc(
        `${'<img '.repeat(20000)}><img src="https://cdn.example.com/after-unclosed.jpg">`,
      ),
    ).toBe('https://cdn.example.com/after-unclosed.jpg');

    // Falls through unusable/placeholder/non-http duplicate src attributes to the first valid src
    expect(
      extractFirstImgSrc(
        '<img src="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" src="javascript:alert(1)" src="../media/recovered.jpg" src="../media/later.jpg">',
        'https://publisher.example/posts/story-1',
      ),
    ).toBe('../media/recovered.jpg');

    // Strips closed and incomplete DOCTYPE subsets (including quoted > and <!--) and preserves quote sync
    expect(
      extractFirstImgSrc(
        '<!DOCTYPE html [ <!ENTITY hero \'<img src="https://cdn.example.com/doctype-spoof.jpg">\'> <!ENTITY cmt "<!--"> ]>' +
          '<img data-cmp="2 > 1\n3 < 4=" data-x=1"2 3" src="https://cdn.example.com/post-doctype.jpg">',
      ),
    ).toBe('https://cdn.example.com/post-doctype.jpg');
    expect(
      extractFirstImgSrc(
        '<!DOCTYPE html [ <!ENTITY broken "a > b"> <img src="https://cdn.example.com/unclosed-doctype.jpg">',
      ),
    ).toBe('');

    // End-to-end RSS, Atom, and JSON Feed fallback resolution and explicit media precedence
    const rss = `<?xml version="1.0"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:media="http://search.yahoo.com/mrss/">
        <channel>
          <title>Fallback Images</title>
          <item>
            <title>Relative Fallback With Entities</title>
            <link>https://publisher.example/posts/story-1</link>
            <content:encoded><![CDATA[<imgx src="https://publisher.example/ignore.jpg"><img alt="x > y" src="../media/lead.jpg?a=1&amp;b=2&#038;c=3">]]></content:encoded>
          </item>
          <item>
            <title>Explicit Media Wins</title>
            <link>https://publisher.example/posts/story-2</link>
            <media:thumbnail url="https://publisher.example/explicit.jpg"/>
            <description><![CDATA[<img src="https://publisher.example/fallback.jpg">]]></description>
          </item>
          <item>
            <title>Doctype Subset And Duplicate Src Fallthrough</title>
            <link>https://publisher.example/posts/story-3</link>
            <content:encoded><![CDATA[<!DOCTYPE html [ <!ENTITY hero "<img src='https://publisher.example/doctype.jpg'>"> ]><img src="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" src="../media/recovered-rss.jpg" src="../media/ignored-rss.jpg">]]></content:encoded>
          </item>
          <item>
            <title>Incomplete Doctype Subset</title>
            <link>https://publisher.example/posts/story-4</link>
            <content:encoded><![CDATA[<!DOCTYPE html [ <!ENTITY broken "a > b"> <img src="https://publisher.example/unclosed-doctype.jpg">]]></content:encoded>
          </item>
        </channel>
      </rss>`;
    const atom = `<?xml version="1.0"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Atom Fallback Images</title>
        <entry>
          <id>urn:atom:fallback-1</id>
          <title>Atom Entry</title>
          <link href="https://publisher.example/atom/entry-1"/>
          <content type="html">&lt;p&gt;&lt;img alt="1 &amp;gt; 0" src="/assets/atom-hero.png?x=1&amp;amp;y=2"&gt;&lt;/p&gt;</content>
        </entry>
      </feed>`;
    const jsonFeed = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'JSON Fallback Images',
      home_page_url: 'https://publisher.example/',
      items: [
        {
          id: 'jf-fallback',
          url: 'https://publisher.example/json/1',
          title: 'JSON Fallback Item',
          content_html:
            '<img><img src="https://publisher.example/json-fallback.webp?k=1&#038;m=2">',
        },
        {
          id: 'jf-explicit',
          url: 'https://publisher.example/json/2',
          title: 'JSON Explicit Image Item',
          image: 'https://publisher.example/json-explicit.webp',
          content_html:
            '<img src="https://publisher.example/json-ignored.webp">',
        },
      ],
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(rss, {
            headers: { 'content-type': 'application/rss+xml' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(atom, {
            headers: { 'content-type': 'application/atom+xml' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(jsonFeed, {
            headers: { 'content-type': 'application/feed+json' },
          }),
        ),
    );
    const rssResult = await fetchFeed('https://publisher.example/feed.xml');
    expect(rssResult.success).toBe(true);
    expect(rssResult.items[0]?.imageUrl).toBe(
      'https://publisher.example/media/lead.jpg?a=1&b=2&c=3',
    );
    expect(rssResult.items[1]?.imageUrl).toBe(
      'https://publisher.example/explicit.jpg',
    );
    expect(rssResult.items[2]?.imageUrl).toBe(
      'https://publisher.example/media/recovered-rss.jpg',
    );
    expect(rssResult.items[3]?.imageUrl).toBeUndefined();

    const atomResult = await fetchFeed('https://publisher.example/feed.atom');
    expect(atomResult.success).toBe(true);
    expect(atomResult.items[0]?.imageUrl).toBe(
      'https://publisher.example/assets/atom-hero.png?x=1&y=2',
    );

    const jsonResult = await fetchFeed('https://publisher.example/feed.json');
    expect(jsonResult.success).toBe(true);
    expect(jsonResult.items[0]?.imageUrl).toBe(
      'https://publisher.example/json-fallback.webp?k=1&m=2',
    );
    expect(jsonResult.items[1]?.imageUrl).toBe(
      'https://publisher.example/json-explicit.webp',
    );
  });

  it('scans 20000 unclosed <img markers in linear time without stalling concurrent GET /login', async () => {
    const http = await import('node:http');
    const { fetchFeed } = await import('./fetcher');
    const { load: loadLogin } =
      await import('../../../routes/login/+page.server');

    function buildUnclosedImgFeed(
      idPrefix: string,
      repeatCount: number,
    ): string {
      const repeated = '<img '.repeat(repeatCount) + 'src="inert';
      return JSON.stringify({
        version: 'https://jsonfeed.org/version/1.1',
        title: `Fixture Feed ${idPrefix}`,
        home_page_url: 'https://publisher.example/',
        items: [
          {
            id: `${idPrefix}-${repeatCount}`,
            url: `https://publisher.example/posts/${idPrefix}`,
            title: `Inert Item ${idPrefix}`,
            content_html: repeated,
          },
        ],
      });
    }

    const measureUnclosedImgFetch = async (
      payload: string,
    ): Promise<{
      elapsedMs: number;
      imageUrl?: string;
      itemCount: number;
      success: boolean;
    }> => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(payload, {
            headers: { 'content-type': 'application/feed+json' },
          }),
        ),
      );
      const startedAt = performance.now();
      const result = await fetchFeed('https://publisher.example/feed.json');
      return {
        elapsedMs: performance.now() - startedAt,
        imageUrl: result.items[0]?.imageUrl,
        itemCount: result.items.length,
        success: result.success,
      };
    };

    // Warm up JIT before measuring scaling ratio
    await measureUnclosedImgFetch(buildUnclosedImgFeed('warmup', 1000));

    const feed5000 = buildUnclosedImgFeed('scale', 5000);
    const feed20000 = buildUnclosedImgFeed('scale', 20000);

    const samples5000: number[] = [];
    const samples20000: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      const r5000 = await measureUnclosedImgFetch(feed5000);
      expect(r5000.success).toBe(true);
      expect(r5000.itemCount).toBe(1);
      expect(r5000.imageUrl).toBeUndefined();
      expect(r5000.elapsedMs).toBeLessThan(200);
      samples5000.push(r5000.elapsedMs);

      const r20000 = await measureUnclosedImgFetch(feed20000);
      expect(r20000.success).toBe(true);
      expect(r20000.itemCount).toBe(1);
      expect(r20000.imageUrl).toBeUndefined();
      expect(r20000.elapsedMs).toBeLessThan(200);
      samples20000.push(r20000.elapsedMs);
    }

    const median = (values: number[]) =>
      [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
    const scalingRatio =
      median(samples20000) / Math.max(median(samples5000), 1);
    expect(scalingRatio).toBeLessThan(5.0);

    const server = http.createServer((req, res) => {
      void (async () => {
        if (req.method === 'GET' && req.url?.startsWith('/login')) {
          const data = await loadLogin({
            cookies: { get: () => undefined },
            url: new URL(req.url, 'http://127.0.0.1'),
          } as unknown as Parameters<typeof loadLogin>[0]);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(data));
          return;
        }
        res.writeHead(404);
        res.end();
      })().catch((error) => {
        res.writeHead(500);
        res.end(String(error));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;

      const requestLogin = () =>
        new Promise<{ statusCode?: number; elapsedMs: number }>(
          (resolve, reject) => {
            const loginStartedAt = performance.now();
            const req = http.get(`http://127.0.0.1:${port}/login`, (res) => {
              res.resume();
              res.on('end', () => {
                resolve({
                  statusCode: res.statusCode,
                  elapsedMs: performance.now() - loginStartedAt,
                });
              });
            });
            req.on('error', reject);
          },
        );

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(feed20000, {
            headers: { 'content-type': 'application/feed+json' },
          }),
        ),
      );

      const [feedResult, loginResult] = await Promise.all([
        fetchFeed('https://publisher.example/feed.json'),
        requestLogin(),
      ]);

      expect(feedResult.success).toBe(true);
      expect(feedResult.items[0]?.imageUrl).toBeUndefined();
      expect(loginResult.statusCode).toBe(200);
      expect(loginResult.elapsedMs).toBeLessThan(200);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('parses RSS bare ampersands, image over audio media, empty guid objects, dc:date, and regional timezones', async () => {
    const rss = `<?xml version="1.0"?>
      <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel>
          <title>R&D Feed</title>
          <item>
            <title>Episode 1</title>
            <link>https://example.com/ep1?a=1&b=2</link>
            <guid isPermaLink="false"></guid>
            <dc:date>2026-02-01T12:00:00Z</dc:date>
            <media:content url="https://example.com/ep1.mp3" type="audio/mpeg" medium="audio"/>
            <media:thumbnail url="/thumbs/ep1.jpg"/>
            <description><![CDATA[<script>alert(1)</script><p>Hello <a href="notes">notes</a> ${'a'.repeat(520)}</p>]]></description>
          </item>
          <item>
            <title>Regional TZ</title>
            <link>https://example.com/tz</link>
            <pubDate>Mon, 02 Feb 2026 10:00:00 CET</pubDate>
          </item>
        </channel>
      </rss>`;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(rss, {
          headers: { 'content-type': 'application/rss+xml' },
        }),
      ),
    );
    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/rss');
    expect(result.success).toBe(true);
    expect(result.title).toBe('R&D Feed');
    expect(result.items[0]).toMatchObject({
      guid: undefined,
      url: 'https://example.com/ep1?a=1&b=2',
      imageUrl: 'https://example.com/thumbs/ep1.jpg',
      publishedAt: new Date('2026-02-01T12:00:00Z'),
    });
    expect(result.items[0]?.summary).not.toContain('alert(1)');
    expect(result.items[0]?.summary?.length).toBeLessThanOrEqual(500);
    expect(result.items[1]?.guid).toBeUndefined();
    expect(result.items[1]?.publishedAt?.toISOString()).toBe(
      '2026-02-02T09:00:00.000Z',
    );
  });

  it('parses parenthesized and native RSS timezones and skips oversized or malformed date candidates', async () => {
    const rss = `<?xml version="1.0"?>
      <rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel>
          <title>TZ Edge Cases</title>
          <item>
            <title>Parenthesized CET</title>
            <link>https://example.com/p-cet</link>
            <pubDate>Mon, 02 Feb 2026 10:00:00 (CET)</pubDate>
          </item>
          <item>
            <title>Collapsed Whitespace Lowercase Zone</title>
            <link>https://example.com/ws-cet</link>
            <pubDate>Mon,   02
              Feb   2026   10:00:00   (cet)</pubDate>
          </item>
          <item>
            <title>Native GMT</title>
            <link>https://example.com/gmt</link>
            <pubDate>Mon, 02 Feb 2026 10:00:00 GMT</pubDate>
          </item>
          <item>
            <title>Native UTC</title>
            <link>https://example.com/utc</link>
            <pubDate>Mon, 02 Feb 2026 10:00:00 UTC</pubDate>
          </item>
          <item>
            <title>Oversized pubDate Fallback</title>
            <link>https://example.com/oversized</link>
            <pubDate>${'x'.repeat(129)}</pubDate>
            <dc:date>2026-02-03T15:30:00Z</dc:date>
          </item>
          <item>
            <title>Malformed pubDate Fallback</title>
            <link>https://example.com/malformed</link>
            <pubDate>not-a-valid-date</pubDate>
            <dc:date>Tue, 03 Feb 2026 16:30:00 (JST)</dc:date>
          </item>
        </channel>
      </rss>`;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(rss, {
          headers: { 'content-type': 'application/rss+xml' },
        }),
      ),
    );
    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/rss');
    expect(result.success).toBe(true);
    expect(result.items.map((item) => item.publishedAt?.toISOString())).toEqual(
      [
        '2026-02-02T09:00:00.000Z',
        '2026-02-02T09:00:00.000Z',
        '2026-02-02T10:00:00.000Z',
        '2026-02-02T10:00:00.000Z',
        '2026-02-03T15:30:00.000Z',
        '2026-02-03T07:30:00.000Z',
      ],
    );
  });

  it('bounds RSS date parsing in linear time on long interior-whitespace pubDate and dc:date strings', async () => {
    const smallDate = 'a' + ' '.repeat(10000) + '!';
    const largeDate = 'b' + ' '.repeat(40000) + '!';
    const polledSlowDate = 'c' + ' '.repeat(40000) + '!';
    const rss = `<?xml version="1.0"?>
      <rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel>
          <title>Untrusted Dates</title>
          <item>
            <title>Small</title>
            <link>https://example.com/small</link>
            <pubDate>${smallDate}</pubDate>
          </item>
          <item>
            <title>Large pubDate</title>
            <link>https://example.com/large</link>
            <pubDate>${largeDate}</pubDate>
          </item>
          <item>
            <title>Polled Slow dc:date</title>
            <link>https://example.com/polled</link>
            <dc:date>${polledSlowDate}</dc:date>
          </item>
          <item>
            <title>Large pubDate With Valid Fallback</title>
            <link>https://example.com/fallback</link>
            <pubDate>${largeDate}</pubDate>
            <dc:date>2026-02-04T00:00:00Z</dc:date>
          </item>
        </channel>
      </rss>`;

    const { fetchFeed } = await import('./fetcher');
    // Warm up XML parser before timing the untrusted date payload.
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            '<rss version="2.0"><channel><title>Warmup</title></channel></rss>',
            { headers: { 'content-type': 'application/rss+xml' } },
          ),
        ),
    );
    await fetchFeed('https://example.com/warmup');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(rss, {
          headers: { 'content-type': 'application/rss+xml' },
        }),
      ),
    );
    const start = performance.now();
    const result = await fetchFeed('https://example.com/untrusted');
    const elapsedMs = performance.now() - start;

    expect(result.success).toBe(true);
    expect(elapsedMs).toBeLessThan(100);
    expect(result.items.map((item) => item.publishedAt?.toISOString())).toEqual(
      [undefined, undefined, undefined, '2026-02-04T00:00:00.000Z'],
    );
  });

  it('keeps external_url alongside url and derives summary in JSON Feed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          version: 'https://jsonfeed.org/version/1.1',
          title: 'JSON Feed',
          items: [
            {
              id: 'jf-1',
              url: 'https://example.com/posts/1',
              external_url: 'https://upstream.example/story',
              title: 'Link Post',
              content_html: '<p>Body <a href="sub/ref">ref</a></p>',
            },
          ],
        }),
      ),
    );
    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/feed.json');
    expect(result.items[0]).toMatchObject({
      guid: 'jf-1',
      url: 'https://example.com/posts/1',
      externalUrl: 'https://upstream.example/story',
      summary:
        '<p>Body <a href="https://example.com/posts/sub/ref" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">ref</a></p>',
    });
  });

  it('preserves escaped generics, JSX, and comparisons in >500-char summaries without trailing partial entities', async () => {
    const padding = 'x'.repeat(435);
    const rss = `<?xml version="1.0"?>
      <rss version="2.0">
        <channel>
          <title>Engineering Feed</title>
          <item>
            <title>Escaped Generics</title>
            <link>https://example.com/posts/generics</link>
            <description><![CDATA[<script>evil()</script><p>Use <code>Vec&lt;String&gt;</code> &amp; <code>&lt;Button /&gt;</code> when <code>a &lt; b</code> ${padding}&lt;Trailing&gt;</p>]]></description>
          </item>
        </channel>
      </rss>`;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(rss, {
          headers: { 'content-type': 'application/rss+xml' },
        }),
      ),
    );
    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/rss');
    expect(result.success).toBe(true);
    const summary = result.items[0]?.summary ?? '';
    expect(summary).not.toContain('evil()');
    expect(summary).toContain('Vec&lt;String&gt;');
    expect(summary).toContain('&amp;');
    expect(summary).toContain('&lt;Button /&gt;');
    expect(summary).toContain('a &lt; b');
    expect(summary.length).toBeLessThanOrEqual(500);
    expect(summary).not.toMatch(/&[^;]*$/);
  });

  it('discovers a valid 4th feed after 3 broken links and caps alternate link scanning at 12', async () => {
    const links = Array.from({ length: 14 }, (_, idx) => {
      const n = idx + 1;
      return `<link rel="alternate" type="application/rss+xml" title="Feed ${n}" href="/feed-${n}.xml">`;
    }).join('');
    const fetchMock = vi.fn(async (input: string | URL) => {
      const target = String(input);
      if (target === 'https://example.com/blog/') {
        return new Response(
          `<!doctype html><html><head>${links}</head></html>`,
          {
            headers: { 'content-type': 'text/html' },
          },
        );
      }
      if (target === 'https://example.com/feed-4.xml') {
        return new Response(
          '<rss version="2.0"><channel><title>Fourth Feed</title></channel></rss>',
          { headers: { 'content-type': 'application/rss+xml' } },
        );
      }
      return new Response('Not found', {
        status: 404,
        headers: { 'content-type': 'text/plain' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/blog/', {
      discover: true,
    });

    expect(result.success).toBe(true);
    expect(result.subscriptionUrl).toBe('https://example.com/feed-4.xml');
    expect(result.discoveredFeeds).toHaveLength(1);
    expect(result.discoveredFeeds?.[0]).toMatchObject({
      url: 'https://example.com/feed-4.xml',
      linkTitle: 'Feed 4',
      format: 'rss',
    });
    // 1 HTML fetch + at most 12 candidate fetches (feed-13 and feed-14 skipped)
    expect(fetchMock).toHaveBeenCalledTimes(13);
    const requestedUrls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(requestedUrls).not.toContain('https://example.com/feed-13.xml');
    expect(requestedUrls).not.toContain('https://example.com/feed-14.xml');
  });

  it('preserves titles and formats across multiple valid alternate feeds and skips private SSRF links', async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <link rel="alternate" type="application/rss+xml" title="Internal" href="http://127.0.0.1/private.xml">
          <link rel="alternate" type="application/rss+xml" title="Main Posts" href="/posts.xml">
          <link rel="alternate" type="application/atom+xml" title="Comments" href="/comments.atom">
          <link rel="alternate" type="application/feed+json" title="Releases JSON" href="/releases.json">
        </head>
      </html>`;
    const fetchMock = vi.fn(async (input: string | URL) => {
      const target = String(input);
      if (target === 'https://example.com/') {
        return new Response(html, { headers: { 'content-type': 'text/html' } });
      }
      if (target === 'https://example.com/posts.xml') {
        return new Response(
          '<rss version="2.0"><channel><title>Example Blog</title></channel></rss>',
          { headers: { 'content-type': 'application/rss+xml' } },
        );
      }
      if (target === 'https://example.com/comments.atom') {
        return new Response(
          '<feed xmlns="http://www.w3.org/2005/Atom"><title>Example Comments</title></feed>',
          { headers: { 'content-type': 'application/atom+xml' } },
        );
      }
      if (target === 'https://example.com/releases.json') {
        return Response.json({
          version: 'https://jsonfeed.org/version/1.1',
          title: 'Example Releases',
          items: [],
        });
      }
      throw new Error(`Unexpected fetch to ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/', { discover: true });

    expect(result.success).toBe(true);
    expect(
      result.discoveredFeeds?.map((c) => ({
        url: c.url,
        linkTitle: c.linkTitle,
        format: c.format,
      })),
    ).toEqual([
      {
        url: 'https://example.com/posts.xml',
        linkTitle: 'Main Posts',
        format: 'rss',
      },
      {
        url: 'https://example.com/comments.atom',
        linkTitle: 'Comments',
        format: 'atom',
      },
      {
        url: 'https://example.com/releases.json',
        linkTitle: 'Releases JSON',
        format: 'json',
      },
    ]);
    expect(
      fetchMock.mock.calls.some(([u]) => String(u).includes('127.0.0.1')),
    ).toBe(false);
  });

  it('bounds concurrent candidate validation to at most 4 parallel requests', async () => {
    const links = Array.from({ length: 9 }, (_, idx) => {
      const n = idx + 1;
      return `<link rel="alternate" type="application/rss+xml" title="Stream ${n}" href="/stream-${n}.xml">`;
    }).join('');
    let inFlight = 0;
    let maxInFlight = 0;

    const fetchMock = vi.fn(async (input: string | URL) => {
      const target = String(input);
      if (target === 'https://example.com/hub') {
        return new Response(
          `<!doctype html><html><head>${links}</head></html>`,
          {
            headers: { 'content-type': 'text/html' },
          },
        );
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 25));
      inFlight -= 1;
      return new Response(
        `<rss version="2.0"><channel><title>${target}</title></channel></rss>`,
        { headers: { 'content-type': 'application/rss+xml' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/hub', {
      discover: true,
    });

    expect(result.success).toBe(true);
    expect(result.discoveredFeeds).toHaveLength(9);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it('preserves multi-day publisher Retry-After values, supports explicit maxDelayMs caps, and ignores past or zero values', async () => {
    const { readRetryAt, fetchFeed } = await import('./fetcher');
    const now = Date.UTC(2026, 10, 28, 12, 0, 0);
    const twentyFourHoursMs = 24 * 60 * 60 * 1000;

    expect(readRetryAt(String(30 * 86_400), now)).toBe(now + 30 * 86_400_000);
    expect(readRetryAt(String(30 * 86_400), now, twentyFourHoursMs)).toBe(
      now + twentyFourHoursMs,
    );
    const thirtyDaysDate = new Date(
      now + 30 * 24 * 60 * 60 * 1000,
    ).toUTCString();
    expect(readRetryAt(thirtyDaysDate, now)).toBe(now + 30 * 86_400_000);
    expect(readRetryAt(thirtyDaysDate, now, twentyFourHoursMs)).toBe(
      now + twentyFourHoursMs,
    );
    const pastDate = new Date(now - 60_000).toUTCString();
    expect(readRetryAt(pastDate, now)).toBeUndefined();
    expect(readRetryAt('0', now)).toBeUndefined();

    const before = Date.now();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('Too Many Requests', {
          status: 429,
          headers: { 'retry-after': String(30 * 86_400) },
        }),
      ),
    );
    const res = await fetchFeed('https://example.com/rate-limited.xml');
    const after = Date.now();
    expect(res.httpStatus).toBe(429);
    expect(res.retryAt).toBeGreaterThanOrEqual(before + 30 * 86_400_000);
    expect(res.retryAt).toBeLessThanOrEqual(after + 30 * 86_400_000);
  });

  it('sends Basic Authorization, Cookie, and User-Agent headers to authenticate HTTP 401 feeds and bypass HTTP 403 bot filters', async () => {
    const expectedAuth = `Basic ${Buffer.from('reader:secret-pass', 'utf8').toString('base64')}`;
    const fetchMock = vi.fn(
      async (_input: string | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get('user-agent') !== 'CustomFeedBot/2.0') {
          return new Response('Forbidden bot filter', { status: 403 });
        }
        if (
          headers.get('authorization') !== expectedAuth ||
          headers.get('cookie') !== 'session=valid-token'
        ) {
          return new Response('Unauthorized', {
            status: 401,
            headers: { 'www-authenticate': 'Basic realm="Members"' },
          });
        }
        return new Response(
          '<rss version="2.0"><channel><title>Authenticated Feed</title><item><title>Protected Story</title><link>https://example.com/p/1</link></item></channel></rss>',
          { headers: { 'content-type': 'application/rss+xml' } },
        );
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const { fetchFeed } = await import('./fetcher');

    // Without custom User-Agent -> 403
    const blocked = await fetchFeed('https://example.com/private.xml');
    expect(blocked.success).toBe(false);
    expect(blocked.httpStatus).toBe(403);

    // With User-Agent but without Basic Auth -> 401
    const unauth = await fetchFeed('https://example.com/private.xml', {
      userAgent: 'CustomFeedBot/2.0',
    });
    expect(unauth.success).toBe(false);
    expect(unauth.httpStatus).toBe(401);

    // With User-Agent, Authorization, and Cookie -> 200
    const authed = await fetchFeed('https://example.com/private.xml', {
      authorization: expectedAuth,
      cookie: 'session=valid-token',
      userAgent: 'CustomFeedBot/2.0',
    });
    expect(authed.success).toBe(true);
    expect(authed.title).toBe('Authenticated Feed');
    expect(authed.items).toHaveLength(1);
  });

  it('forwards Authorization and Cookie only to same-origin HTML autodiscovery candidates while keeping User-Agent on cross-origin candidates', async () => {
    const seenRequests: Array<{
      url: string;
      authorization: string | null;
      cookie: string | null;
      userAgent: string | null;
    }> = [];

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const target = String(input);
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url: target,
        authorization: headers.get('authorization'),
        cookie: headers.get('cookie'),
        userAgent: headers.get('user-agent'),
      });

      if (target === 'https://members.example.com/') {
        return new Response(
          `<!doctype html><html><head>
            <link rel="alternate" type="application/rss+xml" title="Same Origin" href="/member-feed.xml">
            <link rel="alternate" type="application/rss+xml" title="CDN Mirror" href="https://cdn.other.example/public-feed.xml">
          </head></html>`,
          { headers: { 'content-type': 'text/html' } },
        );
      }
      return new Response(
        `<rss version="2.0"><channel><title>${target}</title></channel></rss>`,
        { headers: { 'content-type': 'application/rss+xml' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const { fetchFeed } = await import('./fetcher');
    const basicHeader = `Basic ${Buffer.from(['user', 'pass'].join(':')).toString('base64')}`;
    const result = await fetchFeed('https://members.example.com/', {
      discover: true,
      authorization: basicHeader,
      cookie: 'sid=secret',
      userAgent: 'CustomUA/3.0',
    });

    expect(result.success).toBe(true);
    expect(result.discoveredFeeds).toHaveLength(2);

    const sameOriginReq = seenRequests.find(
      (r) => r.url === 'https://members.example.com/member-feed.xml',
    );
    expect(sameOriginReq).toEqual({
      url: 'https://members.example.com/member-feed.xml',
      authorization: basicHeader,
      cookie: 'sid=secret',
      userAgent: 'CustomUA/3.0',
    });

    const crossOriginReq = seenRequests.find(
      (r) => r.url === 'https://cdn.other.example/public-feed.xml',
    );
    expect(crossOriginReq).toEqual({
      url: 'https://cdn.other.example/public-feed.xml',
      authorization: null,
      cookie: null,
      userAgent: 'CustomUA/3.0',
    });
  });

  it('unwraps entity-only Atom HTML titles and bodies once, leaves text and JSON Feed entries unaltered, and escapes angle brackets in capped summaries', async () => {
    const { fetchFeed } = await import('./fetcher');
    const { formatContent } = await import('#lib/utils/format.ts');
    const longTail = 'word '.repeat(120);

    const fetchMock = vi.fn(async (input: string | URL) => {
      const target = String(input);
      if (target.endsWith('/atom.xml')) {
        return new Response(
          `<?xml version="1.0" encoding="utf-8"?>
          <feed xmlns="http://www.w3.org/2005/Atom">
            <title type="html">&amp;lt;em&amp;gt;Systems&amp;lt;/em&amp;gt; &amp;amp;amp; Types</title>
            <entry>
              <id>atom-double-html</id>
              <title type="html">&amp;lt;b&amp;gt;Guide:&amp;lt;/b&amp;gt; &amp;lt;code&amp;gt;Vec&amp;amp;lt;String&amp;amp;gt;&amp;lt;/code&amp;gt;</title>
              <link href="https://example.com/a1"/>
              <summary type="html">&lt;p&gt;Use &lt;code&gt;Vec&amp;lt;String&amp;gt;&lt;/code&gt; and &lt;code&gt;&amp;lt;script&amp;gt;init()&amp;lt;/script&amp;gt;&amp;lt;/code&gt; safely ${longTail}&lt;/p&gt;</summary>
              <content type="html">&amp;lt;p&amp;gt;Unwrapped &amp;lt;code&amp;gt;Result&amp;amp;lt;T, E&amp;amp;gt;&amp;lt;/code&amp;gt; body.&amp;lt;/p&amp;gt;</content>
            </entry>
            <entry>
              <id>atom-generic-html</id>
              <title type="html">Understanding Vec&amp;lt;String&amp;gt; when a &amp;lt; b</title>
              <link href="https://example.com/a2"/>
              <summary>Short summary</summary>
            </entry>
            <entry>
              <id>atom-plain-text</id>
              <title type="text">&amp;lt;em&amp;gt;Literal Entity Title&amp;lt;/em&amp;gt;</title>
              <link href="https://example.com/a3"/>
              <summary type="text">Vec&lt;String&gt; stays literal</summary>
            </entry>
          </feed>`,
          { headers: { 'content-type': 'application/atom+xml' } },
        );
      }
      return new Response(
        JSON.stringify({
          version: 'https://jsonfeed.org/version/1.1',
          title: 'Typed JSON Feed',
          items: [
            {
              id: 'json-1',
              url: 'https://example.com/j1',
              title: '<em>Literal JSON Title</em> & Vec<String>',
              content_text: `Check Vec<String> & <script>example()</script> ${longTail}`,
            },
          ],
        }),
        { headers: { 'content-type': 'application/feed+json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const atomRes = await fetchFeed('https://example.com/atom.xml');
    expect(atomRes.success).toBe(true);
    expect(atomRes.title).toBe('Systems & Types');
    expect(atomRes.items[0].title).toBe('Guide: Vec<String>');
    expect(atomRes.items[0].summary).toContain('Vec&lt;String&gt;');
    expect(atomRes.items[0].summary).toContain(
      '&lt;script&gt;init()&lt;/script&gt;',
    );
    expect(atomRes.items[0].content).toBe(
      '<p>Unwrapped <code>Result&lt;T, E&gt;</code> body.</p>',
    );
    expect(formatContent(atomRes.items[0].summary)).toContain(
      'Vec&lt;String&gt;',
    );
    expect(formatContent(atomRes.items[0].summary)).toContain(
      '&lt;script&gt;init()&lt;/script&gt;',
    );
    expect(atomRes.items[1].title).toBe('Understanding Vec<String> when a < b');
    expect(atomRes.items[2].title).toBe(
      '&lt;em&gt;Literal Entity Title&lt;/em&gt;',
    );
    expect(atomRes.items[2].summary).toBe('Vec&lt;String&gt; stays literal');

    const jsonRes = await fetchFeed('https://example.com/feed.json');
    expect(jsonRes.success).toBe(true);
    expect(jsonRes.items[0].title).toBe(
      '<em>Literal JSON Title</em> & Vec<String>',
    );
    expect(jsonRes.items[0].content).toContain(
      'Vec&lt;String&gt; &amp; &lt;script&gt;example()&lt;/script&gt;',
    );
    expect(formatContent(jsonRes.items[0].summary)).toContain(
      'Vec&lt;String&gt;',
    );
  });

  it('scans unclosed entity-encoded Atom tags and comments in linear time while preserving title and body allowlists', async () => {
    const { fetchFeed } = await import('./fetcher');

    const unclosedTags = '&lt;p&gt;'.repeat(32000);
    const atomXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title><![CDATA[${unclosedTags}]]></title>
        <entry>
          <id>urn:test:redos</id>
          <title><![CDATA[${unclosedTags}]]></title>
          <link href="https://example.com/1"/>
          <content type="html"><![CDATA[${unclosedTags}]]></content>
        </entry>
      </feed>`;

    const unclosedComments = '&lt;!--'.repeat(32000);
    const unclosedOpenStarts = `${'&lt;p '.repeat(32000)}&gt;`;
    const commentAndNestedXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title><![CDATA[${unclosedComments}]]></title>
        <entry>
          <id>urn:test:redos-comments</id>
          <title><![CDATA[${unclosedOpenStarts}]]></title>
          <link href="https://example.com/2"/>
          <summary type="html"><![CDATA[${unclosedComments}]]></summary>
          <content type="html"><![CDATA[${unclosedOpenStarts}]]></content>
        </entry>
      </feed>`;

    // Warm up JIT and parser path before measuring linear-time execution
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(atomXml, {
          headers: { 'content-type': 'application/atom+xml' },
        }),
      ),
    );
    await fetchFeed('https://example.com/warmup.atom');

    for (const [payload, expectedFeedTitle, expectedContentPrefix] of [
      [atomXml, unclosedTags, '&lt;p&gt;&lt;p&gt;'],
      [commentAndNestedXml, unclosedComments, '&lt;p &lt;p '],
    ] as const) {
      let minElapsedMs = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        vi.stubGlobal(
          'fetch',
          vi.fn().mockResolvedValue(
            new Response(payload, {
              headers: { 'content-type': 'application/atom+xml' },
            }),
          ),
        );
        const start = performance.now();
        const res = await fetchFeed('https://example.com/redos.atom');
        minElapsedMs = Math.min(minElapsedMs, performance.now() - start);

        expect(res.success).toBe(true);
        expect(res.title).toBe(expectedFeedTitle);
        expect(res.items).toHaveLength(1);
        expect(res.items[0].content?.startsWith(expectedContentPrefix)).toBe(
          true,
        );
      }
      expect(minElapsedMs).toBeLessThan(1000);
    }

    const allowlistXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title type="html">&amp;lt;!-- note --&amp;gt;Clean Title</title>
        <subtitle>&amp;lt;style&amp;gt;body{color:red}&amp;lt;/style&amp;gt;Clean Subtitle</subtitle>
        <entry>
          <id>urn:test:allowlist-unsafe</id>
          <title>&amp;lt;script&amp;gt;init()&amp;lt;/script&amp;gt;Entry Heading</title>
          <link href="https://example.com/allowlist-1"/>
          <summary type="html">&amp;lt;script&amp;gt;init()&amp;lt;/script&amp;gt;</summary>
          <content type="html">&amp;lt;!-- keep-escaped --&amp;gt; &amp;lt;style&amp;gt;p{}&amp;lt;/style&amp;gt;</content>
        </entry>
        <entry>
          <id>urn:test:allowlist-blocks</id>
          <title type="html">&amp;lt;p &amp;lt;/p&amp;gt;</title>
          <link href="https://example.com/allowlist-2"/>
          <summary type="html">Line 1&amp;lt;br/&amp;gt;Line 2</summary>
          <content type="html">&amp;lt;ul&amp;gt;&amp;lt;li&amp;gt;Item&amp;lt;/li&amp;gt;&amp;lt;/ul&amp;gt;&amp;lt;pre&amp;gt;Vec&amp;amp;lt;String&amp;amp;gt;&amp;lt;/pre&amp;gt;</content>
        </entry>
      </feed>`;

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(allowlistXml, {
          headers: { 'content-type': 'application/atom+xml' },
        }),
      ),
    );
    const allowlistRes = await fetchFeed('https://example.com/allowlist.atom');
    expect(allowlistRes.success).toBe(true);
    expect(allowlistRes.title).toBe('Clean Title');
    expect(allowlistRes.description).toBe('Clean Subtitle');
    expect(allowlistRes.items[0].title).toBe('Entry Heading');
    expect(allowlistRes.items[0].summary).toBe(
      '&lt;script&gt;init()&lt;/script&gt;',
    );
    expect(allowlistRes.items[0].content).toBe(
      '&lt;!-- keep-escaped --&gt; &lt;style&gt;p{}&lt;/style&gt;',
    );
    expect(allowlistRes.items[1].title).toBe('<p </p>');
    expect(allowlistRes.items[1].summary).toContain('Line 1');
    expect(allowlistRes.items[1].summary).toContain('Line 2');
    expect(allowlistRes.items[1].content).toContain('<ul><li>Item</li></ul>');
    expect(allowlistRes.items[1].content).toContain(
      '<pre tabindex="0">Vec&lt;String&gt;</pre>',
    );
  });

  it('advertises application/json in Accept headers and follows content-negotiated alternate links while ignoring empty hrefs', async () => {
    const fetchMock = vi.fn(
      async (input: string | URL, init?: RequestInit): Promise<Response> => {
        const target = String(input);
        const headers = new Headers(init?.headers);
        const accept = headers.get('accept') || '';
        if (target === 'https://example.com/feed') {
          if (accept.includes('application/json')) {
            return new Response(
              JSON.stringify({
                version: 'https://jsonfeed.org/version/1.1',
                title: 'Negotiated JSON Stream',
                items: [
                  {
                    id: 'json-1',
                    url: 'https://example.com/posts/1',
                    title: 'Negotiated Item',
                  },
                ],
              }),
              { headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            '<!doctype html><html><head><link rel="alternate" type="application/json" href="/feed"></head></html>',
            { headers: { 'content-type': 'text/html' } },
          );
        }
        if (target === 'https://example.com/dual') {
          const htmlIdx = accept.indexOf('text/html');
          const jsonIdx = accept.indexOf('application/json');
          if (htmlIdx !== -1 && (jsonIdx === -1 || htmlIdx < jsonIdx)) {
            return new Response(
              '<!doctype html><html><head><link rel="alternate" type="application/rss+xml" href=""><link rel="alternate" type="application/json" href="/dual"></head></html>',
              { headers: { 'content-type': 'text/html' } },
            );
          }
          return new Response(
            JSON.stringify({
              version: 'https://jsonfeed.org/version/1.1',
              title: 'Self-Link Negotiated JSON',
              items: [],
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected fetch to ${target}`);
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const { fetchFeed } = await import('./fetcher');
    const discovered = await fetchFeed('https://example.com/feed', {
      discover: true,
    });
    expect(discovered).toMatchObject({
      success: true,
      subscriptionUrl: 'https://example.com/feed',
      title: 'Negotiated JSON Stream',
      format: 'json',
    });

    const direct = await fetchFeed('https://example.com/feed', {
      discover: false,
    });
    expect(direct).toMatchObject({
      success: true,
      subscriptionUrl: 'https://example.com/feed',
      title: 'Negotiated JSON Stream',
      format: 'json',
    });
    const directAccept =
      new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get('accept') || '';
    expect(directAccept).toContain('application/json');
    expect(directAccept).toContain('text/mf2+html;q=0.7');
    expect(directAccept).toContain('text/html;q=0.5');
    expect(directAccept).toContain('application/xhtml+xml;q=0.5');
    expect(directAccept.indexOf('application/json')).toBeLessThan(
      directAccept.indexOf('text/html;q=0.5'),
    );

    const dual = await fetchFeed('https://example.com/dual', {
      discover: true,
    });
    expect(dual).toMatchObject({
      success: true,
      subscriptionUrl: 'https://example.com/dual',
      title: 'Self-Link Negotiated JSON',
      format: 'json',
    });
  });

  it('retries failed HTML discovery candidates via fallbackProxyBaseUrl while keeping direct candidates unproxied', async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <link rel="alternate" type="application/rss+xml" title="Primary Articles" href="/posts.xml">
          <link rel="alternate" type="application/atom+xml" title="Reader Comments" href="/comments.xml">
        </head>
      </html>`;
    const fetchMock = vi.fn(async (input: string | URL) => {
      const target = String(input);
      if (target === 'https://example.com/') {
        return new Response(html, { headers: { 'content-type': 'text/html' } });
      }
      if (target === 'https://example.com/posts.xml') {
        return new Response('Forbidden', {
          status: 403,
          headers: { 'content-type': 'text/plain' },
        });
      }
      if (
        target ===
        'https://proxy.example.workers.dev/?url=https%3A%2F%2Fexample.com%2Fposts.xml'
      ) {
        return new Response(
          '<rss version="2.0"><channel><title>Example Site</title><item><title>Post 1</title><link>https://example.com/p1</link></item></channel></rss>',
          { headers: { 'content-type': 'application/rss+xml' } },
        );
      }
      if (target === 'https://example.com/comments.xml') {
        return new Response(
          '<feed xmlns="http://www.w3.org/2005/Atom"><title>Example Site</title></feed>',
          { headers: { 'content-type': 'application/atom+xml' } },
        );
      }
      throw new Error(`Unexpected fetch to ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/', {
      discover: true,
      fallbackProxyBaseUrl: 'https://proxy.example.workers.dev',
    });

    expect(result.success).toBe(true);
    expect(result.discoveredFeeds).toHaveLength(2);
    expect(result.discoveredFeeds?.[0]).toMatchObject({
      url: 'https://example.com/posts.xml',
      linkTitle: 'Primary Articles',
      format: 'rss',
      useProxy: true,
      autoEnabledProxy: true,
    });
    expect(result.discoveredFeeds?.[1]).toMatchObject({
      url: 'https://example.com/comments.xml',
      linkTitle: 'Reader Comments',
      format: 'atom',
      useProxy: false,
      autoEnabledProxy: false,
    });
  });

  it('tags bodyOrigin across RSS, Atom, and JSON Feed items including >500-character teasers', async () => {
    const longTeaser =
      'Summary teaser sentence with editorial overview. '.repeat(14);
    expect(longTeaser.length).toBeGreaterThan(500);

    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>Origin Test RSS</title>
          <item>
            <guid>rss-empty</guid>
            <link>https://example.com/rss-empty</link>
            <title>Empty Item</title>
          </item>
          <item>
            <guid>rss-long-teaser</guid>
            <link>https://example.com/rss-long-teaser</link>
            <title>Long Description Teaser</title>
            <description><![CDATA[<p>${longTeaser}</p>]]></description>
          </item>
          <item>
            <guid>rss-full</guid>
            <link>https://example.com/rss-full</link>
            <title>Full Encoded Item</title>
            <description>Short summary.</description>
            <content:encoded><![CDATA[<p>Full inline article body delivered via content:encoded.</p>]]></content:encoded>
          </item>
        </channel>
      </rss>`;

    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Origin Test Atom</title>
        <entry>
          <id>urn:uuid:atom-teaser</id>
          <title>Atom Long Summary</title>
          <link href="https://example.com/atom-teaser" />
          <summary>${longTeaser}</summary>
        </entry>
        <entry>
          <id>urn:uuid:atom-full</id>
          <title>Atom Full Content</title>
          <link href="https://example.com/atom-full" />
          <summary>Short summary.</summary>
          <content type="html">&lt;p&gt;Full inline Atom content body.&lt;/p&gt;</content>
        </entry>
      </feed>`;

    const jsonFeed = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'Origin Test JSON',
      items: [
        {
          id: 'json-teaser',
          url: 'https://example.com/json-teaser',
          title: 'JSON Long Summary',
          summary: longTeaser,
        },
        {
          id: 'json-full',
          url: 'https://example.com/json-full',
          title: 'JSON Full Content',
          summary: 'Short summary',
          content_html: '<p>Full inline JSON Feed HTML body.</p>',
        },
      ],
    });

    const fetchMock = vi.fn(async (input: string | URL) => {
      const target = String(input);
      if (target.endsWith('/rss.xml')) {
        return new Response(rssXml, {
          headers: { 'content-type': 'application/rss+xml' },
        });
      }
      if (target.endsWith('/atom.xml')) {
        return new Response(atomXml, {
          headers: { 'content-type': 'application/atom+xml' },
        });
      }
      return new Response(jsonFeed, {
        headers: { 'content-type': 'application/feed+json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { fetchFeed } = await import('./fetcher');

    const rssRes = await fetchFeed('https://example.com/rss.xml');
    expect(rssRes.success).toBe(true);
    expect(rssRes.items.map((item) => [item.guid, item.bodyOrigin])).toEqual([
      ['rss-empty', 'empty'],
      ['rss-long-teaser', 'summary'],
      ['rss-full', 'full'],
    ]);

    const atomRes = await fetchFeed('https://example.com/atom.xml');
    expect(atomRes.success).toBe(true);
    expect(atomRes.items.map((item) => [item.guid, item.bodyOrigin])).toEqual([
      ['urn:uuid:atom-teaser', 'summary'],
      ['urn:uuid:atom-full', 'full'],
    ]);

    const jsonRes = await fetchFeed('https://example.com/feed.json');
    expect(jsonRes.success).toBe(true);
    expect(jsonRes.items.map((item) => [item.guid, item.bodyOrigin])).toEqual([
      ['json-teaser', 'summary'],
      ['json-full', 'full'],
    ]);
  });

  it('caps extracted item authors to 512 characters across RSS, Atom, and JSON Feed', async () => {
    const oversized = `Alice Example ${'x'.repeat(700)}`;
    const expected = oversized.slice(0, 512);
    const { fetchFeed } = await import('./fetcher');

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            `<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>RSS</title><item><title>One</title><link>https://example.com/rss-1</link><dc:creator>${oversized}</dc:creator></item></channel></rss>`,
            { headers: { 'content-type': 'application/rss+xml' } },
          ),
        ),
    );
    const rssResult = await fetchFeed('https://example.com/rss.xml');
    expect(rssResult.items[0]?.author).toBe(expected);

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title><author><name>${oversized}</name></author><entry><id>atom-cap</id><title>Two</title><link href="https://example.com/atom-1"/><author><name>${oversized}</name></author></entry><entry><id>atom-feed-fallback-cap</id><title>Two B</title><link href="https://example.com/atom-2"/></entry></feed>`,
            { headers: { 'content-type': 'application/atom+xml' } },
          ),
        ),
    );
    const atomResult = await fetchFeed('https://example.com/atom.xml');
    expect(atomResult.items[0]?.author).toBe(expected);
    expect(atomResult.items[1]?.author).toBe(expected);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        Response.json({
          version: 'https://jsonfeed.org/version/1.1',
          title: 'JSON',
          items: [
            {
              id: 'json-cap',
              url: 'https://example.com/json-1',
              title: 'Three',
              authors: [{ name: oversized }],
              content_text: 'Body',
            },
          ],
        }),
      ),
    );
    const jsonResult = await fetchFeed('https://example.com/feed.json');
    expect(jsonResult.items[0]?.author).toBe(expected);
  });

  it('detects Atom root elements across XML prologs, DOCTYPE quotes/subsets, namespaces, and unclosed tokens', async () => {
    const { fetchFeed, hasAtomRootElement } = await import('./fetcher');

    expect(
      hasAtomRootElement(
        '\uFEFF  <?xml version="1.0"?><?xml-stylesheet href="a.xsl"?><!-- pre -->' +
          '<!DOCTYPE atom:feed PUBLIC "-//Example//DTD//" "https://example.com/a>b]c.dtd" [' +
          "  <!ENTITY note 'ignore ] and > inside quotes'>" +
          '  <!-- comment with ] and > and " -->' +
          ']>\n<atom:feed xmlns:atom="http://www.w3.org/2005/Atom"></atom:feed>',
      ),
    ).toBe(true);

    expect(
      hasAtomRootElement(
        '<my-ns.1:FEED\nxmlns:my-ns.1="http://www.w3.org/2005/Atom"/>',
      ),
    ).toBe(true);

    // Non-Atom root tags and lookalikes
    expect(hasAtomRootElement('<rss version="2.0"></rss>')).toBe(false);
    expect(hasAtomRootElement('<feedback></feedback>')).toBe(false);
    expect(hasAtomRootElement('<atom:feedback></atom:feedback>')).toBe(false);
    expect(hasAtomRootElement('   plain text   ')).toBe(false);

    // Unclosed prolog tokens must return false
    expect(hasAtomRootElement('<?xml version="1.0"<feed>')).toBe(false);
    expect(hasAtomRootElement('<!-- unclosed comment <feed>')).toBe(false);
    expect(hasAtomRootElement('<!DOCTYPE feed <feed>')).toBe(false);
    expect(
      hasAtomRootElement('<!DOCTYPE feed [ <!ELEMENT feed ANY> <feed>'),
    ).toBe(false);
    expect(
      hasAtomRootElement('<!DOCTYPE feed SYSTEM "unclosed.dtd><feed></feed>'),
    ).toBe(false);
    expect(
      hasAtomRootElement("<!DOCTYPE feed SYSTEM 'unclosed.dtd><feed></feed>"),
    ).toBe(false);
    expect(
      hasAtomRootElement('<!DOCTYPE feed [ <!-- unclosed ]><feed></feed>'),
    ).toBe(false);

    // End-to-end fetchFeed with namespaced <atom:feed> and quoted > / ] in DOCTYPE
    const namespacedAtom =
      '<!DOCTYPE atom:feed SYSTEM "https://example.com/dtd?x=1>2]3" [<!ENTITY tag \'a]b>c\'>]>' +
      '<atom:feed xmlns:atom="http://www.w3.org/2005/Atom">' +
      '<atom:title>Namespaced Atom</atom:title>' +
      '<atom:entry><atom:id>ns-1</atom:id><atom:title>Entry</atom:title>' +
      '<atom:link href="https://example.com/ns-1"/></atom:entry>' +
      '</atom:feed>';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(namespacedAtom, {
          headers: { 'content-type': 'application/atom+xml' },
        }),
      ),
    );
    const result = await fetchFeed('https://example.com/atom.xml');
    expect(result).toMatchObject({
      success: true,
      format: 'atom',
      title: 'Namespaced Atom',
    });
    expect(result.items).toHaveLength(1);
  });

  it('escapes bare ampersands while preserving valid entities and closed CDATA blocks', async () => {
    const { escapeBareAmpersands } = await import('./fetcher');

    const input =
      '<title>R&D &amp; &lt; &gt; &quot; &apos; &nbsp; &my.entity-1_a; ' +
      '&#38; &#038; &#128512; &#x26; &#x1F600; &; &#; &#x; &trailing</title>' +
      '<description><![CDATA[Raw & unescaped &; in CDATA 1]]></description>' +
      '<link>https://example.com/?a=1&b=2</link>' +
      '<content:encoded><![CDATA[Raw & unescaped in CDATA 2]]></content:encoded>' +
      '<comments><!-- unclosed <![CDATA[ with A & B and &amp; --></comments>';

    expect(escapeBareAmpersands(input)).toBe(
      '<title>R&amp;D &amp; &lt; &gt; &quot; &apos; &nbsp; &my.entity-1_a; ' +
        '&#38; &#038; &#128512; &#x26; &#x1F600; &amp;; &amp;#; &amp;#x; &amp;trailing</title>' +
        '<description><![CDATA[Raw & unescaped &; in CDATA 1]]></description>' +
        '<link>https://example.com/?a=1&amp;b=2</link>' +
        '<content:encoded><![CDATA[Raw & unescaped in CDATA 2]]></content:encoded>' +
        '<comments><!-- unclosed <![CDATA[ with A &amp; B and &amp; --></comments>',
    );
  });

  it('processes pathological DOCTYPE subsets, comment prologs, and unclosed CDATA payloads under 50ms', async () => {
    const { escapeBareAmpersands, fetchFeed, hasAtomRootElement } =
      await import('./fetcher');

    const doctypePayload =
      `<!DOCTYPE rss ${'[]'.repeat(24)}>` +
      `<rss version="2.0"><channel><title>Subscribed Blog</title></channel></rss>`;
    const commentPayload =
      `<?xml version="1.0"?>${'<!--c-->'.repeat(24)}` +
      `<rss version="2.0"><channel><title>Comment Prolog</title></channel></rss>`;
    const cdataPayload =
      `<?xml version="1.0"?><!-- ${'<![CDATA['.repeat(21000)} -->` +
      `<rss version="2.0"><channel><title>Amp & Fallback</title></channel></rss>`;

    // Warm up V8 JIT for the scanners and rss-parser comment path before timing
    hasAtomRootElement('<feed>');
    escapeBareAmpersands('a & b');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(cdataPayload, {
          headers: { 'content-type': 'application/rss+xml' },
        }),
      ),
    );
    await fetchFeed('https://example.com/rss.xml');

    const scannerStart = performance.now();
    expect(hasAtomRootElement(doctypePayload)).toBe(false);
    expect(hasAtomRootElement(commentPayload)).toBe(false);
    expect(hasAtomRootElement(cdataPayload)).toBe(false);
    const escapedCdata = escapeBareAmpersands(cdataPayload);
    const scannerElapsedMs = performance.now() - scannerStart;
    expect(escapedCdata).toContain('<title>Amp &amp; Fallback</title>');
    expect(scannerElapsedMs).toBeLessThan(50);

    for (const [payload, expectedTitle] of [
      [doctypePayload, 'Subscribed Blog'],
      [commentPayload, 'Comment Prolog'],
      [cdataPayload, 'Amp & Fallback'],
    ] as const) {
      let minElapsedMs = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        vi.stubGlobal(
          'fetch',
          vi.fn().mockResolvedValue(
            new Response(payload, {
              headers: { 'content-type': 'application/rss+xml' },
            }),
          ),
        );
        const start = performance.now();
        const result = await fetchFeed('https://example.com/rss.xml');
        minElapsedMs = Math.min(minElapsedMs, performance.now() - start);

        expect(result).toMatchObject({
          success: true,
          format: 'rss',
          title: expectedTitle,
        });
      }
      expect(minElapsedMs).toBeLessThan(50);
    }
  });

  it('preserves decoded ampersands in Atom links, xml:base, categories, and Media RSS URLs', async () => {
    const atomXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom"
            xmlns:media="http://search.yahoo.com/mrss/"
            xml:base="https://example.com/section/">
        <title>Ampersand Atom</title>
        <link href="https://example.com/home?ref=atom&amp;lang=en" rel="alternate"/>
        <entry xml:base="https://example.com/posts/">
          <id>urn:atom:amp-1</id>
          <title>Decoded Query Params</title>
          <link href="item?id=42&amp;utm_source=atom&amp;lang=en" rel="alternate"/>
          <category term="R&amp;D"/>
          <media:content url="https://cdn.example.com/hero.jpg?w=1200&amp;fit=crop" medium="image" type="image/jpeg"/>
          <media:thumbnail url="https://cdn.example.com/thumb.jpg?w=300&amp;fit=crop"/>
        </entry>
      </feed>`;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(atomXml, {
          headers: { 'content-type': 'application/atom+xml' },
        }),
      ),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/atom.xml');
    expect(result.success).toBe(true);
    expect(result.link).toBe('https://example.com/home?ref=atom&lang=en');
    expect(result.items[0]).toMatchObject({
      guid: 'urn:atom:amp-1',
      url: 'https://example.com/posts/item?id=42&utm_source=atom&lang=en',
      imageUrl: 'https://cdn.example.com/hero.jpg?w=1200&fit=crop',
      categories: ['R&D'],
    });
  });

  it('normalizes RFC 4287 MIME types on Atom text/content, unwraps single XHTML div wrappers, and escapes unknown MIME types', async () => {
    const atomXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:xhtml="http://www.w3.org/1999/xhtml">
        <title type="text/html; charset=utf-8">&lt;strong&gt;MIME &amp;amp; Feed&lt;/strong&gt;</title>
        <subtitle type="application/xhtml+xml; charset=utf-8">
          <div xmlns="http://www.w3.org/1999/xhtml"><em>Clean</em> &amp; Subtitle</div>
        </subtitle>
        <entry>
          <id>urn:atom:mime-html</id>
          <title type="application/xhtml+xml"><xhtml:div><xhtml:span>Entry</xhtml:span> One</xhtml:div></title>
          <link href="https://example.com/mime-1"/>
          <summary type="text/html; charset=UTF-8">&lt;p&gt;HTML &lt;em&gt;summary&lt;/em&gt;&lt;/p&gt;</summary>
          <content type="application/xhtml+xml; charset=utf-8">
            <div xmlns="http://www.w3.org/1999/xhtml">
              <p>Unwrapped <strong>XHTML</strong> &amp; body</p>
            </div>
          </content>
        </entry>
        <entry>
          <id>urn:atom:mime-unknown</id>
          <title>Unknown MIME</title>
          <link href="https://example.com/mime-2"/>
          <summary type="application/xhtml+xml">
            <p xmlns="http://www.w3.org/1999/xhtml">First</p><p xmlns="http://www.w3.org/1999/xhtml">Second</p>
          </summary>
          <content type="text/markdown; charset=utf-8">Raw &lt;script&gt;alert(1)&lt;/script&gt; &amp; notes</content>
        </entry>
      </feed>`;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(atomXml, {
          headers: { 'content-type': 'application/atom+xml' },
        }),
      ),
    );

    const { fetchFeed, getRawFetchedItemBodies } = await import('./fetcher');
    const result = await fetchFeed('https://example.com/mime.atom');
    expect(result.success).toBe(true);
    expect(result.title).toBe('MIME & Feed');
    expect(result.description).toBe('Clean & Subtitle');

    const firstRaw = getRawFetchedItemBodies(result.items[0]!);
    expect(firstRaw?.rawContent).toBe(
      '<p>Unwrapped <strong>XHTML</strong> &amp; body</p>',
    );
    expect(result.items[0]).toMatchObject({
      title: 'Entry One',
      summary: '<p>HTML <em>summary</em></p>',
      content: '<p>Unwrapped <strong>XHTML</strong> &amp; body</p>',
    });

    expect(result.items[1]?.summary).toBe('<p>First</p><p>Second</p>');
    expect(result.items[1]?.content).toBe(
      'Raw &lt;script&gt;alert(1)&lt;/script&gt; &amp; notes',
    );
  });

  it('coerces xml2js RSS channel title, description, and $ href links into strings', async () => {
    const rssNested = `<?xml version="1.0" encoding="utf-8"?>
      <rss version="2.0">
        <channel>
          <title xml:lang="en"><span>Channel</span> <b>Headline</b></title>
          <description xml:lang="en"><p>First sentence.</p><p>Second sentence.</p></description>
          <link href="https://example.com/newsroom?src=rss&amp;v=1"/>
          <item>
            <title>Story 1</title>
            <link href="https://example.com/newsroom/story-1"/>
          </item>
        </channel>
      </rss>`;
    const rssEmptyAttributed = `<?xml version="1.0" encoding="utf-8"?>
      <rss version="2.0">
        <channel>
          <title xml:lang="en"/>
          <description xml:lang="en"/>
          <link xml:lang="en"/>
        </channel>
      </rss>`;

    const { fetchFeed } = await import('./fetcher');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(rssNested, {
            headers: { 'content-type': 'application/rss+xml' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(rssEmptyAttributed, {
            headers: { 'content-type': 'application/rss+xml' },
          }),
        ),
    );

    const nestedResult = await fetchFeed('https://example.com/nested.xml');
    expect(nestedResult).toMatchObject({
      success: true,
      title: 'Channel Headline',
      description: 'First sentence. Second sentence.',
      link: 'https://example.com/newsroom?src=rss&v=1',
    });
    expect(nestedResult.items[0]?.url).toBe(
      'https://example.com/newsroom/story-1',
    );

    const emptyResult = await fetchFeed('https://example.com/empty.xml');
    expect(emptyResult.success).toBe(true);
    expect(emptyResult.title).toBeUndefined();
    expect(emptyResult.description).toBeUndefined();
    expect(emptyResult.link).toBeUndefined();
  });

  it('preserves Authorization and Cookie on same-origin redirects and drops sensitive headers on cross-origin or scheme-downgrade redirects', async () => {
    const hopLog: Array<{
      url: string;
      authorization: string | null;
      cookie: string | null;
      userAgent: string | null;
    }> = [];

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const target = String(input);
      const headers = new Headers(init?.headers);
      hopLog.push({
        url: target,
        authorization: headers.get('authorization'),
        cookie: headers.get('cookie'),
        userAgent: headers.get('user-agent'),
      });

      if (target === 'https://members.example.com/feed.xml') {
        return new Response(null, {
          status: 302,
          headers: { location: '/v2/feed.xml' },
        });
      }
      if (target === 'https://members.example.com/v2/feed.xml') {
        return new Response(null, {
          status: 301,
          headers: { location: 'https://cdn.other-host.example/feed.xml' },
        });
      }
      if (target === 'https://cdn.other-host.example/feed.xml') {
        return new Response(
          '<rss version="2.0"><channel><title>Cross-Origin Redirected Feed</title><item><title>Redirected Item</title><link>https://cdn.other-host.example/posts/1</link></item></channel></rss>',
          { headers: { 'content-type': 'application/rss+xml' } },
        );
      }

      if (target === 'https://members.example.com/downgrade.xml') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://members.example.com/downgrade.xml' },
        });
      }
      if (target === 'http://members.example.com/downgrade.xml') {
        return new Response(
          '<rss version="2.0"><channel><title>Downgraded Feed</title></channel></rss>',
          { headers: { 'content-type': 'application/rss+xml' } },
        );
      }

      if (target === 'https://members.example.com/moved-site') {
        return new Response(null, {
          status: 301,
          headers: { location: 'https://moved.other-host.example/' },
        });
      }
      if (target === 'https://moved.other-host.example/') {
        return new Response(
          '<!doctype html><html><head><link rel="alternate" type="application/rss+xml" title="Backlink" href="https://members.example.com/backlink.xml"></head></html>',
          { headers: { 'content-type': 'text/html' } },
        );
      }
      return new Response(
        '<rss version="2.0"><channel><title>Backlink Feed</title></channel></rss>',
        { headers: { 'content-type': 'application/rss+xml' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const { fetchFeed } = await import('./fetcher');
    const memberAuthHeader = `Basic ${Buffer.from(['user', 'secret'].join(':')).toString('base64')}`;

    // 1. Same-origin redirect keeps Authorization + Cookie; subsequent cross-origin redirect drops both while keeping User-Agent
    const crossOriginResult = await fetchFeed(
      'https://members.example.com/feed.xml',
      {
        authorization: memberAuthHeader,
        cookie: 'session=member-secret-token',
        userAgent: 'CustomFeedBot/4.0',
      },
    );
    expect(crossOriginResult).toMatchObject({
      success: true,
      title: 'Cross-Origin Redirected Feed',
      permanentRedirect: false,
      subscriptionUrl: 'https://members.example.com/feed.xml',
    });
    expect(hopLog).toEqual([
      {
        url: 'https://members.example.com/feed.xml',
        authorization: memberAuthHeader,
        cookie: 'session=member-secret-token',
        userAgent: 'CustomFeedBot/4.0',
      },
      {
        url: 'https://members.example.com/v2/feed.xml',
        authorization: memberAuthHeader,
        cookie: 'session=member-secret-token',
        userAgent: 'CustomFeedBot/4.0',
      },
      {
        url: 'https://cdn.other-host.example/feed.xml',
        authorization: null,
        cookie: null,
        userAgent: 'CustomFeedBot/4.0',
      },
    ]);

    // 1b. Pure 301/308 cross-origin permanent redirect drops Authorization + Cookie and updates subscriptionUrl
    hopLog.length = 0;
    const purePermanentResult = await fetchFeed(
      'https://members.example.com/v2/feed.xml',
      {
        authorization: memberAuthHeader,
        cookie: 'session=member-secret-token',
        userAgent: 'CustomFeedBot/4.0',
      },
    );
    expect(purePermanentResult).toMatchObject({
      success: true,
      title: 'Cross-Origin Redirected Feed',
      permanentRedirect: true,
      subscriptionUrl: 'https://cdn.other-host.example/feed.xml',
    });
    expect(hopLog).toEqual([
      {
        url: 'https://members.example.com/v2/feed.xml',
        authorization: memberAuthHeader,
        cookie: 'session=member-secret-token',
        userAgent: 'CustomFeedBot/4.0',
      },
      {
        url: 'https://cdn.other-host.example/feed.xml',
        authorization: null,
        cookie: null,
        userAgent: 'CustomFeedBot/4.0',
      },
    ]);

    // 2. HTTPS -> HTTP scheme change is a distinct origin and drops Authorization + Cookie
    hopLog.length = 0;
    const downgradeResult = await fetchFeed(
      'https://members.example.com/downgrade.xml',
      {
        authorization: memberAuthHeader,
        cookie: 'session=member-secret-token',
        userAgent: 'CustomFeedBot/4.0',
      },
    );
    expect(downgradeResult.success).toBe(true);
    expect(hopLog).toEqual([
      {
        url: 'https://members.example.com/downgrade.xml',
        authorization: memberAuthHeader,
        cookie: 'session=member-secret-token',
        userAgent: 'CustomFeedBot/4.0',
      },
      {
        url: 'http://members.example.com/downgrade.xml',
        authorization: null,
        cookie: null,
        userAgent: 'CustomFeedBot/4.0',
      },
    ]);

    // 3. HTML autodiscovery after a cross-origin redirect does not forward sensitive headers
    hopLog.length = 0;
    const discoveryRedirectResult = await fetchFeed(
      'https://members.example.com/moved-site',
      {
        discover: true,
        authorization: memberAuthHeader,
        cookie: 'session=member-secret-token',
        userAgent: 'CustomFeedBot/4.0',
      },
    );
    expect(discoveryRedirectResult.success).toBe(true);
    expect(
      discoveryRedirectResult.discoveredFeeds?.[0]?.usedSensitiveAuthHeaders,
    ).toBe(false);
    expect(hopLog).toEqual([
      {
        url: 'https://members.example.com/moved-site',
        authorization: memberAuthHeader,
        cookie: 'session=member-secret-token',
        userAgent: 'CustomFeedBot/4.0',
      },
      {
        url: 'https://moved.other-host.example/',
        authorization: null,
        cookie: null,
        userAgent: 'CustomFeedBot/4.0',
      },
      {
        url: 'https://members.example.com/backlink.xml',
        authorization: null,
        cookie: null,
        userAgent: 'CustomFeedBot/4.0',
      },
    ]);
  });

  it('normalizes decimal, HTTP-date, and multi-hour publisher Retry-After headers without capping to 1 hour', async () => {
    const { readRetryAt } = await import('./fetcher');
    const { DEFAULT_MAX_RETRY_DELAY_MS } =
      await import('#lib/server/ai/provider-error.ts');
    const now = Date.parse('2026-11-22T19:27:49.000Z');

    expect(readRetryAt('45.5', now)).toBe(now + 45_500);
    expect(readRetryAt('Sun, 22 Nov 2026 19:28:49 GMT', now)).toBe(
      now + 60_000,
    );
    expect(readRetryAt('21600', now)).toBe(now + 21_600_000);
    expect(readRetryAt('86400', now)).toBe(now + 86_400_000);
    expect(readRetryAt('Mon, 23 Nov 2026 19:27:49 GMT', now)).toBe(
      now + 86_400_000,
    );
    expect(readRetryAt('1795375759', now)).toBe(now + 1_795_375_759_000);
    expect(readRetryAt('86400', now, DEFAULT_MAX_RETRY_DELAY_MS)).toBe(
      now + DEFAULT_MAX_RETRY_DELAY_MS,
    );
    expect(readRetryAt('0', now)).toBeUndefined();
    expect(readRetryAt('-10', now)).toBeUndefined();
    expect(readRetryAt('Sun, 22 Nov 2026 19:26:49 GMT', now)).toBeUndefined();
    expect(readRetryAt('9007199254741', now)).toBeUndefined();
  });

  it('extracts Reddit Atom [link] and [comments] anchors after <!-- SC_ON --> while suppressing spoofed body links and self-post externalUrl', async () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>r/programming</title>
        <entry>
          <id>t3_link123</id>
          <title>Fast SQLite Migrations</title>
          <link href="https://www.reddit.com/r/programming/comments/link123/fast_sqlite_migrations/" />
          <author><name>/u/alice</name></author>
          <updated>2026-02-01T12:00:00Z</updated>
          <content type="html"><![CDATA[
            <!-- SC_OFF --><div class="md"><p>Spoof <a href="https://evil.example/spoof">[link]</a></p></div><!-- SC_ON -->
            <table><tr><td>
              submitted by <a href="https://www.reddit.com/user/alice"> /u/alice </a>
              <br/>
              <span><a href="https://publisher.example/sqlite-migrations">[link]</a></span>
              &#32;
              <span><a href="https://www.reddit.com/r/programming/comments/link123/fast_sqlite_migrations/">[comments]</a></span>
            </td></tr></table>
          ]]></content>
        </entry>
        <entry>
          <id>t3_self456</id>
          <title>Ask r/programming: favorite debugger?</title>
          <link href="https://www.reddit.com/r/programming/comments/self456/ask_rprogramming_favorite_debugger/" />
          <author><name>/u/bob</name></author>
          <updated>2026-02-01T13:00:00Z</updated>
          <content type="html"><![CDATA[
            <!-- SC_OFF --><div class="md"><p>Share your workflow with <a href="https://evil.example/spoof">[link]</a>.</p></div><!-- SC_ON -->
            &#32; submitted by <a href="https://www.reddit.com/user/bob"> /u/bob </a>
            <br/>
            <span><a href="https://old.reddit.com/r/programming/comments/self456/ask_rprogramming_favorite_debugger">[link]</a></span>
            &#32;
            <span><a href="https://www.reddit.com/r/programming/comments/self456/ask_rprogramming_favorite_debugger/">[comments]</a></span>
          ]]></content>
        </entry>
        <entry>
          <id>t1_reply789</id>
          <title>/u/carol on Ask r/programming: favorite debugger?</title>
          <link href="https://www.reddit.com/r/programming/comments/self456/ask_rprogramming_favorite_debugger/reply789/" />
          <author><name>/u/carol</name></author>
          <updated>2026-02-01T14:00:00Z</updated>
          <content type="html"><![CDATA[
            <!-- SC_OFF --><div class="md"><p>rr + gdb is unbeatable; ignore <a href="https://evil.example/spoof">[link]</a>.</p></div><!-- SC_ON -->
          ]]></content>
        </entry>
      </feed>`;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(atom, {
          headers: { 'content-type': 'application/atom+xml' },
        }),
      ),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://www.reddit.com/r/programming/.rss');

    expect(result.success).toBe(true);
    expect(result.items).toHaveLength(3);
    expect(result.items[0]).toMatchObject({
      guid: 't3_link123',
      url: 'https://www.reddit.com/r/programming/comments/link123/fast_sqlite_migrations/',
      externalUrl: 'https://publisher.example/sqlite-migrations',
      commentsUrl:
        'https://www.reddit.com/r/programming/comments/link123/fast_sqlite_migrations/',
    });
    expect(result.items[1]?.url).toBe(
      'https://www.reddit.com/r/programming/comments/self456/ask_rprogramming_favorite_debugger/',
    );
    expect(result.items[1]?.externalUrl).toBeUndefined();
    expect(result.items[1]?.commentsUrl).toBe(
      'https://www.reddit.com/r/programming/comments/self456/ask_rprogramming_favorite_debugger/',
    );
    expect(result.items[2]).toMatchObject({
      guid: 't1_reply789',
      url: 'https://www.reddit.com/r/programming/comments/self456/ask_rprogramming_favorite_debugger/reply789/',
      commentsUrl:
        'https://www.reddit.com/r/programming/comments/self456/ask_rprogramming_favorite_debugger/',
    });
    expect(result.items[2]?.externalUrl).toBeUndefined();
  });

  it('extracts Atom rel="replies" links and RSS <comments> tags while ignoring numeric <slash:comments> counts', async () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Lobsters Atom</title>
        <entry>
          <id>urn:lobsters:1</id>
          <title>Compiler Optimizations</title>
          <link rel="alternate" href="https://publisher.example/compilers" />
          <link rel="replies" type="application/atom+xml" href="https://lobste.rs/s/abc123.rss" />
          <link rel="replies" type="text/html" href="https://lobste.rs/s/abc123/compiler_optimizations" />
          <updated>2026-02-02T10:00:00Z</updated>
          <summary>Summary</summary>
        </entry>
      </feed>`;
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:slash="http://purl.org/rss/1.0/modules/slash/">
        <channel>
          <title>Hacker News</title>
          <item>
            <guid isPermaLink="false">hn-999</guid>
            <title>Show HN: Local-first RSS</title>
            <link>https://publisher.example/show-hn</link>
            <slash:comments>42</slash:comments>
            <comments>https://news.ycombinator.com/item?id=999</comments>
            <description><![CDATA[<a href="https://news.ycombinator.com/item?id=999">Comments</a>]]></description>
          </item>
          <item>
            <guid isPermaLink="false">slash-only</guid>
            <title>Numeric slash:comments only</title>
            <link>https://publisher.example/slash-only</link>
            <slash:comments>17</slash:comments>
            <description>Body</description>
          </item>
        </channel>
      </rss>`;

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(atom, {
          headers: { 'content-type': 'application/atom+xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(rss, {
          headers: { 'content-type': 'application/rss+xml' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const { fetchFeed } = await import('./fetcher');
    const atomResult = await fetchFeed('https://example.com/atom.xml');
    const rssResult = await fetchFeed('https://example.com/rss.xml');

    expect(atomResult.items[0]).toMatchObject({
      url: 'https://publisher.example/compilers',
      commentsUrl: 'https://lobste.rs/s/abc123/compiler_optimizations',
    });
    expect(rssResult.items[0]).toMatchObject({
      url: 'https://publisher.example/show-hn',
      commentsUrl: 'https://news.ycombinator.com/item?id=999',
    });
    expect(rssResult.items[1]?.commentsUrl).toBeUndefined();
  });

  it('extracts origin-aware Atom rel="related" links for Daring Fireball and standard RFC 4287 link-blogs while preserving bodyOrigin', async () => {
    const daringFireballAtom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xml:base="https://daringfireball.net/">
        <title>Daring Fireball</title>
        <link rel="alternate" type="text/html" href="https://www.daringfireball.net/" />
        <link rel="self" type="application/atom+xml" href="https://daringfireball.net/feeds/main" />
        <entry>
          <id>tag:daringfireball.net,2026:/linked//6.41234</id>
          <title>Linked External Article</title>
          <link rel="alternate" type="text/html" href="https://publisher.example/deep-dive" />
          <link rel="related" type="text/html" href="/linked/2026/02/01/deep-dive" />
          <updated>2026-02-01T12:00:00Z</updated>
          <content type="html">&lt;p&gt;Great commentary on this linked piece.&lt;/p&gt;</content>
        </entry>
        <entry>
          <id>tag:daringfireball.net,2026:/2026/02/02/standard-post</id>
          <title>Standard RFC 4287 Link-Blog Entry</title>
          <link rel="alternate" type="text/html" href="https://daringfireball.net/2026/02/02/standard-post" />
          <link rel="http://www.iana.org/assignments/relation/related" type="application/xhtml+xml" href="https://upstream.example/spec" />
          <updated>2026-02-02T12:00:00Z</updated>
          <summary>Short note pointing to upstream spec.</summary>
        </entry>
        <entry>
          <id>tag:daringfireball.net,2026:/2026/02/03/both-external</id>
          <title>Both Links External</title>
          <link rel="alternate" href="https://first.example/article" />
          <link rel="related" href="https://second.example/reference" />
          <updated>2026-02-03T12:00:00Z</updated>
          <summary>Both links point off-origin.</summary>
        </entry>
      </feed>`;

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(daringFireballAtom, {
          headers: { 'content-type': 'application/atom+xml' },
        }),
      ),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://daringfireball.net/feeds/main');

    expect(result.success).toBe(true);
    expect(result.items).toHaveLength(3);
    expect(result.items[0]).toMatchObject({
      guid: 'tag:daringfireball.net,2026:/linked//6.41234',
      url: 'https://daringfireball.net/linked/2026/02/01/deep-dive',
      externalUrl: 'https://publisher.example/deep-dive',
      bodyOrigin: 'full',
    });
    expect(result.items[1]).toMatchObject({
      guid: 'tag:daringfireball.net,2026:/2026/02/02/standard-post',
      url: 'https://daringfireball.net/2026/02/02/standard-post',
      externalUrl: 'https://upstream.example/spec',
      bodyOrigin: 'summary',
    });
    expect(result.items[2]).toMatchObject({
      guid: 'tag:daringfireball.net,2026:/2026/02/03/both-external',
      url: 'https://first.example/article',
      externalUrl: 'https://second.example/reference',
    });
  });

  it('filters discovery MIME types, prefers HTML rel="related", rejects unsafe URLs, and deduplicates equivalent destinations', async () => {
    const credentialedHref = [
      'https://',
      'reader',
      ':',
      'token',
      '@external.example/private',
    ].join('');
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Edge Case Link-Blog</title>
        <link rel="self" href="https://blog.example/atom.xml" />
        <entry>
          <id>urn:edge:1</id>
          <title>Feed MIME Type Ignored</title>
          <link rel="alternate" href="https://blog.example/posts/1" />
          <link rel="related" type="application/atom+xml" href="https://blog.example/posts/1/comments.atom" />
          <link rel="related" type="application/rss+xml" href="https://blog.example/posts/1/comments.rss" />
          <updated>2026-02-04T10:00:00Z</updated>
          <summary>Only discovery feed related links.</summary>
        </entry>
        <entry>
          <id>urn:edge:2</id>
          <title>Equivalent Destination Deduplicated</title>
          <link rel="alternate" href="https://blog.example/posts/2/" />
          <link rel="related" type="text/html" href="https://blog.example/posts/2#comments" />
          <updated>2026-02-04T11:00:00Z</updated>
          <summary>Same destination after trailing slash and hash normalization.</summary>
        </entry>
        <entry>
          <id>urn:edge:3</id>
          <title>Prefers HTML Over Fallback Non-HTML Type</title>
          <link rel="alternate" href="https://blog.example/posts/3" />
          <link rel="related" type="application/pdf" href="https://external.example/paper.pdf" />
          <link rel="related" type="text/html" href="https://external.example/paper.html" />
          <updated>2026-02-04T12:00:00Z</updated>
          <summary>HTML link should win over PDF fallback.</summary>
        </entry>
        <entry>
          <id>urn:edge:4</id>
          <title>Unsafe Related Links Rejected</title>
          <link rel="alternate" href="https://blog.example/posts/4" />
          <link rel="related" href="javascript:alert(1)" />
          <link rel="related" href="${credentialedHref}" />
          <updated>2026-02-04T13:00:00Z</updated>
          <summary>Unsafe related links should be ignored.</summary>
        </entry>
      </feed>`;

    const jsonFeed = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'JSON Feed Dedup',
      home_page_url: 'https://blog.example/',
      items: [
        {
          id: 'json-same-dest',
          title: 'Same Destination',
          url: 'https://blog.example/story/',
          external_url: 'https://blog.example/story#section',
          content_text: 'Body',
        },
      ],
    });

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(atom, {
            headers: { 'content-type': 'application/atom+xml' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(jsonFeed, {
            headers: { 'content-type': 'application/feed+json' },
          }),
        ),
    );

    const { fetchFeed } = await import('./fetcher');
    const atomResult = await fetchFeed('https://blog.example/atom.xml');
    const jsonResult = await fetchFeed('https://blog.example/feed.json');

    expect(atomResult.success).toBe(true);
    expect(atomResult.items).toHaveLength(4);
    expect(atomResult.items[0]?.url).toBe('https://blog.example/posts/1');
    expect(atomResult.items[0]?.externalUrl).toBeUndefined();
    expect(atomResult.items[1]?.url).toBe('https://blog.example/posts/2/');
    expect(atomResult.items[1]?.externalUrl).toBeUndefined();
    expect(atomResult.items[2]).toMatchObject({
      url: 'https://blog.example/posts/3',
      externalUrl: 'https://external.example/paper.html',
    });
    expect(atomResult.items[3]?.url).toBe('https://blog.example/posts/4');
    expect(atomResult.items[3]?.externalUrl).toBeUndefined();

    expect(jsonResult.success).toBe(true);
    expect(jsonResult.items[0]?.url).toBe('https://blog.example/story/');
    expect(jsonResult.items[0]?.externalUrl).toBeUndefined();
  });

  it('normalizes Atom alternate rel casing, skips discovery MIME types, prefers HTML, and preserves non-HTML fallbacks', async () => {
    const atomWithHtmlFeedLink = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Alternate Link Precedence</title>
        <link rel="alternate" type="application/atom+xml" href="https://site.example/feed.atom" />
        <link rel="alternate" type="application/json" href="https://site.example/feed.json" />
        <link rel="alternate" type="application/pdf" href="https://site.example/brochure.pdf" />
        <link rel="Alternate" type="text/html; charset=utf-8" href="https://site.example/" />
        <entry>
          <id>urn:alt:pdf-before-html</id>
          <title>PDF Before HTML</title>
          <link rel="alternate" type="application/pdf" href="https://site.example/articles/1.pdf" />
          <link rel="alternate" type="text/html" href="https://site.example/articles/1" />
          <updated>2026-02-05T10:00:00Z</updated>
          <summary>HTML should beat PDF.</summary>
        </entry>
        <entry>
          <id>urn:alt:discovery-before-xhtml</id>
          <title>Discovery Before XHTML</title>
          <link rel="alternate" type="application/atom+xml" href="https://site.example/articles/2.atom" />
          <link rel="alternate" type="application/json" href="https://site.example/articles/2.json" />
          <link rel="alternate" type="application/xhtml+xml; charset=UTF-8" href="https://site.example/articles/2" />
          <updated>2026-02-05T11:00:00Z</updated>
          <summary>XHTML should beat discovery MIME types.</summary>
        </entry>
        <entry>
          <id>urn:alt:mixed-case-rel</id>
          <title>Mixed Case Alternate</title>
          <link rel="Alternate" type="text/html; charset=utf-8" href="https://site.example/articles/3" />
          <updated>2026-02-05T12:00:00Z</updated>
          <summary>Mixed-case rel should not drop URN entry.</summary>
        </entry>
        <entry>
          <id>urn:alt:upper-case-rel</id>
          <title>Uppercase Alternate</title>
          <link rel="ALTERNATE" href="https://site.example/articles/4" />
          <updated>2026-02-05T13:00:00Z</updated>
          <summary>Uppercase rel should not drop URN entry.</summary>
        </entry>
        <entry>
          <id>urn:alt:omitted-rel</id>
          <title>Omitted Rel Defaults To Alternate</title>
          <link href="https://site.example/articles/5" />
          <updated>2026-02-05T14:00:00Z</updated>
          <summary>Omitted rel counts as alternate only.</summary>
        </entry>
        <entry>
          <id>urn:alt:pdf-only</id>
          <title>Single PDF Fallback</title>
          <link rel="alternate" type="application/atom+xml" href="https://site.example/articles/6.atom" />
          <link rel="alternate" type="application/pdf" href="https://site.example/articles/6.pdf" />
          <updated>2026-02-05T15:00:00Z</updated>
          <summary>PDF should be preserved when no HTML link exists.</summary>
        </entry>
      </feed>`;

    const atomWithDiscoveryOnlyFeedLink = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Discovery Only Feed Link</title>
        <link rel="alternate" type="application/atom+xml" href="https://discovery.example/feed.atom" />
        <link rel="alternate" type="application/json" href="https://discovery.example/feed.json" />
        <entry>
          <id>urn:alt:iana-upper</id>
          <title>IANA Alternate URI</title>
          <link rel="http://www.iana.org/assignments/relation/ALTERNATE" type="text/html" href="https://discovery.example/post/1" />
          <updated>2026-02-05T16:00:00Z</updated>
          <summary>IANA URI casing normalized.</summary>
        </entry>
      </feed>`;

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(atomWithHtmlFeedLink, {
            headers: { 'content-type': 'application/atom+xml' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(atomWithDiscoveryOnlyFeedLink, {
            headers: { 'content-type': 'application/atom+xml' },
          }),
        ),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://site.example/atom.xml');
    const discoveryOnlyResult = await fetchFeed(
      'https://discovery.example/atom.xml',
    );

    expect(result.success).toBe(true);
    expect(result.link).toBe('https://site.example/');
    expect(result.items).toHaveLength(6);
    expect(result.items[0]?.url).toBe('https://site.example/articles/1');
    expect(result.items[1]?.url).toBe('https://site.example/articles/2');
    expect(result.items[2]?.url).toBe('https://site.example/articles/3');
    expect(result.items[3]?.url).toBe('https://site.example/articles/4');
    expect(result.items[4]).toMatchObject({
      url: 'https://site.example/articles/5',
    });
    expect(result.items[4]?.commentsUrl).toBeUndefined();
    expect(result.items[4]?.externalUrl).toBeUndefined();
    expect(result.items[5]?.url).toBe('https://site.example/articles/6.pdf');

    expect(discoveryOnlyResult.success).toBe(true);
    expect(discoveryOnlyResult.link).toBeUndefined();
    expect(discoveryOnlyResult.items).toHaveLength(1);
    expect(discoveryOnlyResult.items[0]?.url).toBe(
      'https://discovery.example/post/1',
    );
  });

  it('preserves Reddit Atom footer link precedence and bodyOrigin even when rel="related" is present', async () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>r/programming</title>
        <link rel="alternate" href="https://www.reddit.com/r/programming/" />
        <entry>
          <id>t3_redditrel1</id>
          <title>Reddit Link Post</title>
          <link rel="alternate" href="https://www.reddit.com/r/programming/comments/redditrel1/reddit_link_post/" />
          <link rel="related" href="https://other.example/should-not-override" />
          <updated>2026-02-05T10:00:00Z</updated>
          <content type="html"><![CDATA[
            <!-- SC_OFF --><div class="md"><p>Discussion body</p></div><!-- SC_ON -->
            <span><a href="https://publisher.example/reddit-target">[link]</a></span>
            <span><a href="https://www.reddit.com/r/programming/comments/redditrel1/reddit_link_post/">[comments]</a></span>
          ]]></content>
        </entry>
        <entry>
          <id>t3_redditself2</id>
          <title>Reddit Self Post</title>
          <link rel="alternate" href="https://www.reddit.com/r/programming/comments/redditself2/reddit_self_post/" />
          <link rel="related" href="https://other.example/should-not-set-external" />
          <updated>2026-02-05T11:00:00Z</updated>
          <content type="html"><![CDATA[
            <!-- SC_OFF --><div class="md"><p>Self post full text body.</p></div><!-- SC_ON -->
            <span><a href="https://www.reddit.com/r/programming/comments/redditself2/reddit_self_post/">[link]</a></span>
            <span><a href="https://www.reddit.com/r/programming/comments/redditself2/reddit_self_post/">[comments]</a></span>
          ]]></content>
        </entry>
      </feed>`;

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(atom, {
          headers: { 'content-type': 'application/atom+xml' },
        }),
      ),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://www.reddit.com/r/programming/.rss');

    expect(result.success).toBe(true);
    expect(result.items[0]).toMatchObject({
      guid: 't3_redditrel1',
      url: 'https://www.reddit.com/r/programming/comments/redditrel1/reddit_link_post/',
      externalUrl: 'https://publisher.example/reddit-target',
      commentsUrl:
        'https://www.reddit.com/r/programming/comments/redditrel1/reddit_link_post/',
      bodyOrigin: 'summary',
    });
    expect(result.items[1]).toMatchObject({
      guid: 't3_redditself2',
      url: 'https://www.reddit.com/r/programming/comments/redditself2/reddit_self_post/',
      commentsUrl:
        'https://www.reddit.com/r/programming/comments/redditself2/reddit_self_post/',
      bodyOrigin: 'full',
    });
    expect(result.items[1]?.externalUrl).toBeUndefined();
  });
  it('sets subscriptionUrl to finalUrl only on pure 301 or 308 chains and keeps original URL on temporary or mixed chains', async () => {
    const rssXml =
      '<rss version="2.0"><channel><title>Migrated Feed</title><item><guid>g1</guid><title>Post</title><link>https://canonical.example/post</link></item></channel></rss>';

    // Pure 301 -> 308 -> 200 updates subscriptionUrl
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(null, {
            status: 301,
            headers: { location: 'https://mid.example/rss' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(null, {
            status: 308,
            headers: { location: 'https://canonical.example/feed.xml' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(rssXml, {
            status: 200,
            headers: {
              'content-type': 'application/rss+xml',
              etag: '"canon-etag"',
            },
          }),
        ),
    );
    const { fetchFeed } = await import('./fetcher');
    const permanent = await fetchFeed('https://old.example/rss');
    expect(permanent).toMatchObject({
      success: true,
      subscriptionUrl: 'https://canonical.example/feed.xml',
      permanentRedirect: true,
      httpStatus: 200,
      etag: '"canon-etag"',
    });

    // Pure 301 -> 304 Not Modified still exposes migrated subscriptionUrl
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(null, {
            status: 301,
            headers: { location: 'https://canonical.example/feed.xml' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(null, {
            status: 304,
            headers: { etag: '"canon-304"' },
          }),
        ),
    );
    const permNotModified = await fetchFeed('https://old.example/rss', {
      etag: '"old"',
    });
    expect(permNotModified).toMatchObject({
      success: true,
      notModified: true,
      subscriptionUrl: 'https://canonical.example/feed.xml',
      permanentRedirect: true,
      httpStatus: 304,
      etag: '"canon-304"',
    });

    // Mixed 301 -> 302 -> 200 keeps original subscriptionUrl
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(null, {
            status: 301,
            headers: { location: 'https://canonical.example/feed.xml' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(null, {
            status: 302,
            headers: { location: 'https://cdn-edge.example/temp-feed.xml' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(rssXml, {
            status: 200,
            headers: { 'content-type': 'application/rss+xml' },
          }),
        ),
    );
    const mixed = await fetchFeed('https://old.example/rss');
    expect(mixed).toMatchObject({
      success: true,
      subscriptionUrl: 'https://old.example/rss',
      permanentRedirect: false,
      httpStatus: 200,
    });

    // HTML discovery where alternate candidate 301s to canonical feed vs 301->307 to CDN
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        if (target === 'https://site.example/') {
          return new Response(
            '<!doctype html><html><head>' +
              '<link rel="alternate" type="application/rss+xml" title="Perm" href="/rss-alias">' +
              '<link rel="alternate" type="application/rss+xml" title="Mixed" href="/rss-cdn">' +
              '</head></html>',
            { headers: { 'content-type': 'text/html' } },
          );
        }
        if (target === 'https://site.example/rss-alias') {
          return new Response(null, {
            status: 301,
            headers: { location: 'https://site.example/canonical.xml' },
          });
        }
        if (target === 'https://site.example/canonical.xml') {
          return new Response(rssXml, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://site.example/rss-cdn') {
          return new Response(null, {
            status: 301,
            headers: { location: 'https://site.example/rss-mid' },
          });
        }
        if (target === 'https://site.example/rss-mid') {
          return new Response(null, {
            status: 307,
            headers: { location: 'https://cdn.example/edge.xml' },
          });
        }
        if (target === 'https://cdn.example/edge.xml') {
          return new Response(rssXml, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        throw new Error(`Unexpected fetch: ${target}`);
      }),
    );
    const discovered = await fetchFeed('https://site.example/', {
      discover: true,
    });
    expect(discovered.success).toBe(true);
    expect(discovered.subscriptionUrl).toBe(
      'https://site.example/canonical.xml',
    );
    expect(discovered.discoveredFeeds?.map((c) => c.url)).toEqual([
      'https://site.example/canonical.xml',
      'https://site.example/rss-cdn',
    ]);
  });

  it('prefers text/html in Accept during discovery to avoid GitHub 410s while keeping feed MIME priority for background polling', async () => {
    const seenAccepts: Array<{ url: string; accept: string | null }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const target = String(input);
        const headers = new Headers(init?.headers);
        const accept = headers.get('accept');
        seenAccepts.push({ url: target, accept });

        if (target === 'https://github.com/torvalds') {
          const htmlIdx = accept?.indexOf('text/html') ?? -1;
          const atomIdx = accept?.indexOf('application/atom+xml') ?? -1;
          if (atomIdx !== -1 && (htmlIdx === -1 || atomIdx < htmlIdx)) {
            return new Response('Gone', { status: 410 });
          }
          return new Response(
            '<!doctype html><html><head><link rel="alternate" type="application/atom+xml" title="Atom" href="/torvalds.atom"></head></html>',
            { headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        if (target === 'https://github.com/torvalds.atom') {
          return new Response(
            '<feed xmlns="http://www.w3.org/2005/Atom"><title>torvalds’s Activity</title></feed>',
            { headers: { 'content-type': 'application/atom+xml' } },
          );
        }
        throw new Error(`Unexpected fetch: ${target}`);
      }),
    );

    const { fetchFeed } = await import('./fetcher');
    const discovered = await fetchFeed('https://github.com/torvalds', {
      discover: true,
    });
    expect(discovered.success).toBe(true);
    expect(discovered.subscriptionUrl).toBe('https://github.com/torvalds.atom');
    expect(seenAccepts[0]?.accept?.startsWith('text/html')).toBe(true);
    expect(seenAccepts[1]?.accept?.startsWith('application/rss+xml')).toBe(
      true,
    );
  });

  it('ignores WordPress wp-json and oEmbed link tags and probes standard same-origin fallback paths with bounded concurrency', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const requestedUrls: string[] = [];
    const seenAuthByUrl = new Map<string, string | null>();

    const wpHtml = `<!doctype html>
      <html>
        <head>
          <title>Untagged WordPress Site</title>
          <link rel="https://api.w.org/" href="https://wpblog.example/wp-json/" />
          <link rel="alternate" type="application/json" href="https://wpblog.example/wp-json/wp/v2/posts" />
          <link rel="alternate" type="application/json" href="https://wpblog.example/?rest_route=/wp/v2/pages/2" />
          <link rel="alternate" type="application/json+oembed" href="https://wpblog.example/wp-json/oembed/1.0/embed?url=https%3A%2F%2Fwpblog.example%2F" />
          <link rel="alternate" type="text/xml+oembed" href="https://wpblog.example/wp-json/oembed/1.0/embed?format=xml" />
        </head>
        <body><p>Welcome</p></body>
      </html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const target = String(input);
        const headers = new Headers(init?.headers);
        requestedUrls.push(target);
        seenAuthByUrl.set(target, headers.get('authorization'));
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;

        if (target === 'https://wpblog.example/subpage') {
          return new Response(wpHtml, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (target === 'https://wpblog.example/feed.xml') {
          return new Response(
            '<rss version="2.0"><channel><title>WP Blog RSS</title></channel></rss>',
            { headers: { 'content-type': 'application/rss+xml' } },
          );
        }
        if (target === 'https://wpblog.example/feed.json') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://cdn.other-origin.example/feed.json' },
          });
        }
        if (target === 'https://cdn.other-origin.example/feed.json') {
          return Response.json({
            version: 'https://jsonfeed.org/version/1.1',
            title: 'WP Blog JSON',
            items: [],
          });
        }
        return new Response('Not Found', { status: 404 });
      }),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://wpblog.example/subpage', {
      discover: true,
      authorization: 'Basic dXNlcjpwYXNz',
    });

    expect(result.success).toBe(true);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(requestedUrls).not.toContain(
      'https://wpblog.example/wp-json/wp/v2/posts',
    );
    expect(result.subscriptionUrl).toBe('https://wpblog.example/feed.xml');
    expect(result.discoveredFeeds?.map((f) => f.url)).toEqual([
      'https://wpblog.example/feed.xml',
      'https://wpblog.example/feed.json',
    ]);
    // Same-origin probes keep credentials; cross-origin redirect strips Authorization
    expect(seenAuthByUrl.get('https://wpblog.example/feed.xml')).toBe(
      'Basic dXNlcjpwYXNz',
    );
    expect(
      seenAuthByUrl.get('https://cdn.other-origin.example/feed.json'),
    ).toBe(null);
  });

  it('adopts same-origin canonical self-declared URLs across RSS, Atom, and JSON Feed during discovery while ignoring cross-origin or item-level self links', async () => {
    const rssWithSelf = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
        <channel>
          <title>Mastodon Negotiated Profile</title>
          <atom:link href="https://social.example/@alice.rss" rel="self" type="application/rss+xml" />
          <item>
            <title>Post 1</title>
            <link>https://social.example/@alice/1</link>
            <atom:link href="https://social.example/@alice/item-self.rss" rel="self" />
          </item>
        </channel>
      </rss>`;

    const atomWithSelf = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Negotiated Atom Blog</title>
        <link rel="alternate" type="text/html" href="https://atom.example/" />
        <link rel="self" type="application/atom+xml" href="/index.atom" />
      </feed>`;

    const jsonWithSelf = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'Negotiated JSON Blog',
      home_page_url: 'https://json.example/',
      feed_url: 'https://json.example/feed.json',
      items: [],
    });

    const rssCrossOriginSelf = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
        <channel>
          <title>Cross Origin Self</title>
          <atom:link href="https://evil.example/hijack.rss" rel="self" type="application/rss+xml" />
          <item>
            <title>Only Item Self</title>
            <atom:link href="https://social.example/wrong-item.rss" rel="self" />
          </item>
        </channel>
      </rss>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        if (
          target === 'https://social.example/@alice' ||
          target === 'https://social.example/@alice.rss'
        ) {
          return new Response(rssWithSelf, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (
          target === 'https://atom.example/about' ||
          target === 'https://atom.example/index.atom'
        ) {
          return new Response(atomWithSelf, {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (
          target === 'https://json.example/' ||
          target === 'https://json.example/feed.json'
        ) {
          return new Response(jsonWithSelf, {
            headers: { 'content-type': 'application/feed+json' },
          });
        }
        if (target === 'https://social.example/cross') {
          return new Response(rssCrossOriginSelf, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        throw new Error(`Unexpected fetch: ${target}`);
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    const rssDiscovered = await fetchFeed('https://social.example/@alice', {
      discover: true,
    });
    expect(rssDiscovered.subscriptionUrl).toBe(
      'https://social.example/@alice.rss',
    );

    // Background polling (discover omitted/false) preserves existing subscriptionUrl
    const rssPolled = await fetchFeed('https://social.example/@alice');
    expect(rssPolled.subscriptionUrl).toBe('https://social.example/@alice');

    const atomDiscovered = await fetchFeed('https://atom.example/about', {
      discover: true,
    });
    expect(atomDiscovered.subscriptionUrl).toBe(
      'https://atom.example/index.atom',
    );

    const jsonDiscovered = await fetchFeed('https://json.example/', {
      discover: true,
    });
    expect(jsonDiscovered.subscriptionUrl).toBe(
      'https://json.example/feed.json',
    );

    const crossDiscovered = await fetchFeed('https://social.example/cross', {
      discover: true,
    });
    expect(crossDiscovered.subscriptionUrl).toBe(
      'https://social.example/cross',
    );
  });

  it('classifies Atom, JSON Feed, and WordPress teasers as summary while promoting multi-block RSS description essays to full', async () => {
    const wpRssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>WordPress &amp; Essay RSS</title>
          <item>
            <guid>wp-yoast-teaser</guid>
            <link>https://wp.example/yoast-teaser</link>
            <title>WordPress Yoast Teaser</title>
            <description><![CDATA[<p>Short intro teaser [&hellip;]</p>]]></description>
            <content:encoded><![CDATA[<p>Extended single-paragraph WordPress teaser before the cut [&hellip;]</p><p>The post <a href="https://wp.example/yoast-teaser">WordPress Yoast Teaser</a> appeared first on <a href="https://wp.example">WP Example</a>.</p>]]></content:encoded>
          </item>
          <item>
            <guid>wp-more-link-teaser</guid>
            <link>https://wp.example/more-link</link>
            <title>WordPress More-Link Teaser</title>
            <description><![CDATA[Short excerpt]]></description>
            <content:encoded><![CDATA[<p>Opening paragraph from WordPress.</p><p><a href="https://wp.example/more-link#more-99" class="more-link">Continue reading <span class="screen-reader-text">WordPress More-Link Teaser</span></a></p>]]></content:encoded>
          </item>
          <item>
            <guid>wp-yoast-full</guid>
            <link>https://wp.example/yoast-full</link>
            <title>WordPress Full Post With Yoast Footer</title>
            <description><![CDATA[Short excerpt]]></description>
            <content:encoded><![CDATA[<p>First full paragraph explaining the storage engine layout and write-ahead log checkpointing strategy in detail.</p><p>Second full paragraph analyzing read amplification, page cache behavior, and production benchmarks under load.</p><p>The post <a href="https://wp.example/yoast-full">WordPress Full Post With Yoast Footer</a> appeared first on <a href="https://wp.example">WP Example</a>.</p>]]></content:encoded>
          </item>
          <item>
            <guid>rss-multiblock-essay</guid>
            <link>https://wp.example/rss-essay</link>
            <title>Multi-Block RSS Description Essay</title>
            <description><![CDATA[<p>First substantive paragraph of an RSS description-only essay discussing protocol design, backpressure, and failure recovery in single-node services.</p><p>Second substantive paragraph completing the essay with operational trade-offs and concrete takeaways without any truncation.</p>]]></description>
          </item>
          <item>
            <guid>rss-short-desc</guid>
            <link>https://wp.example/rss-short</link>
            <title>Short Multi-Paragraph RSS Stub</title>
            <description><![CDATA[<p>Quick link note.</p><p>Worth a look.</p>]]></description>
          </item>
        </channel>
      </rss>`;

    const atomTeasersXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Atom Teasers</title>
        <entry>
          <id>atom-ellipsis-content</id>
          <title>Atom Content Ellipsis</title>
          <link href="https://atom.example/ellipsis" />
          <content type="html">&lt;p&gt;This Atom entry places a truncated preview inside the content element ending in an ellipsis…&lt;/p&gt;</content>
        </entry>
        <entry>
          <id>atom-readmore-content</id>
          <title>Atom Content Read More</title>
          <link href="https://atom.example/readmore" />
          <summary>Short summary</summary>
          <content type="html">&lt;p&gt;First teaser paragraph from an Atom feed.&lt;/p&gt;&lt;p&gt;&lt;a href="https://atom.example/readmore"&gt;Continue reading →&lt;/a&gt;&lt;/p&gt;</content>
        </entry>
        <entry>
          <id>atom-summary-only-multiblock</id>
          <title>Atom Summary Only Multi-Block</title>
          <link href="https://atom.example/summary-only" />
          <summary type="html">&lt;p&gt;First paragraph inside an Atom summary element without any content element.&lt;/p&gt;&lt;p&gt;Second paragraph inside an Atom summary element that is still explicitly marked as summary.&lt;/p&gt;</summary>
        </entry>
      </feed>`;

    const jsonTeasersFeed = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'JSON Teasers',
      items: [
        {
          id: 'json-html-teaser',
          url: 'https://json.example/html-teaser',
          title: 'JSON HTML Teaser',
          content_html:
            '<p>Preview paragraph from a JSON Feed.</p><p><a href="https://json.example/html-teaser">Read more</a></p>',
        },
        {
          id: 'json-text-teaser',
          url: 'https://json.example/text-teaser',
          title: 'JSON Plain Text Teaser',
          content_text:
            'Plain text preview delivered via content_text with trailing dots...',
        },
        {
          id: 'json-paywall-teaser',
          url: 'https://json.example/paywall-teaser',
          title: 'JSON Subscriber Teaser',
          content_html:
            '<p>Free opening section of the newsletter issue discussing market structure.</p><p>This post is for paying subscribers. Subscribe to continue reading.</p>',
        },
        {
          id: 'json-full-essay',
          url: 'https://json.example/full-essay',
          title: 'JSON Full Essay',
          content_html:
            '<p>Complete first paragraph of a JSON Feed article covering query planning and index selectivity.</p><p>Complete second paragraph with execution plan examples and latency results.</p>',
        },
      ],
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        if (target.endsWith('/wp.xml')) {
          return new Response(wpRssXml, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target.endsWith('/atom-teasers.xml')) {
          return new Response(atomTeasersXml, {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        return new Response(jsonTeasersFeed, {
          headers: { 'content-type': 'application/feed+json' },
        });
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    const rssRes = await fetchFeed('https://wp.example/wp.xml');
    expect(rssRes.items.map((item) => [item.guid, item.bodyOrigin])).toEqual([
      ['wp-yoast-teaser', 'summary'],
      ['wp-more-link-teaser', 'summary'],
      ['wp-yoast-full', 'full'],
      ['rss-multiblock-essay', 'full'],
      ['rss-short-desc', 'summary'],
    ]);

    const atomRes = await fetchFeed('https://atom.example/atom-teasers.xml');
    expect(atomRes.items.map((item) => [item.guid, item.bodyOrigin])).toEqual([
      ['atom-ellipsis-content', 'summary'],
      ['atom-readmore-content', 'summary'],
      ['atom-summary-only-multiblock', 'summary'],
    ]);

    const jsonRes = await fetchFeed('https://json.example/feed.json');
    expect(jsonRes.items.map((item) => [item.guid, item.bodyOrigin])).toEqual([
      ['json-html-teaser', 'summary'],
      ['json-text-teaser', 'summary'],
      ['json-paywall-teaser', 'summary'],
      ['json-full-essay', 'full'],
    ]);
  });

  it('migrates proxied permanent redirects, resolves relative links and rel=self against finalUrl, and classifies typed proxy errors as permanent', async () => {
    const proxyBaseUrl = 'https://proxy.example.workers.dev';
    const atomFeed = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Migrated Feed</title>
        <link href="canonical.xml" rel="self" type="application/atom+xml" />
        <link href="/" rel="alternate" type="text/html" />
        <entry>
          <id>entry-1</id>
          <title>Relative Entry</title>
          <link href="posts/hello-world" rel="alternate" />
          <summary type="html">&lt;p&gt;Read more &lt;img src="images/hero.png" /&gt;&lt;/p&gt;</summary>
        </entry>
      </feed>`;

    const proxyHandler = vi.fn(async (input: string | URL) => {
      const parsed = new URL(String(input));
      expect(parsed.origin).toBe(proxyBaseUrl);
      const target = parsed.searchParams.get('url');

      if (target === 'https://old.example/rss.xml') {
        return new Response(null, {
          status: 301,
          headers: {
            location: 'https://mid.example/feeds/atom.xml',
            'access-control-allow-origin': '*',
          },
        });
      }
      if (target === 'https://mid.example/feeds/atom.xml') {
        return new Response(null, {
          status: 308,
          headers: {
            location: 'https://new.example/blog/atom.xml',
            'access-control-allow-origin': '*',
          },
        });
      }
      if (
        target === 'https://new.example/blog/atom.xml' ||
        target === 'https://new.example/blog/canonical.xml'
      ) {
        return new Response(atomFeed, {
          status: 200,
          headers: { 'content-type': 'application/atom+xml; charset=utf-8' },
        });
      }
      if (target === 'https://temp.example/rss.xml') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://new.example/blog/atom.xml' },
        });
      }
      if (target === 'https://oversized.example/feed.xml') {
        return new Response('Proxy Error: Response too large', {
          status: 413,
          headers: { 'X-Proxy-Error-Code': 'response_too_large' },
        });
      }
      if (target === 'https://badtype.example/feed.xml') {
        return new Response('Proxy Error: Unsupported content type', {
          status: 415,
          headers: { 'X-Proxy-Error-Code': 'unsupported_content_type' },
        });
      }
      if (target === 'https://unsafe-hop.example/feed.xml') {
        return new Response('Proxy Error: Unsafe redirect target', {
          status: 403,
          headers: { 'X-Proxy-Error-Code': 'unsafe_redirect' },
        });
      }
      if (target === 'https://transient.example/feed.xml') {
        return new Response('Proxy Error: Upstream unreachable', {
          status: 502,
        });
      }
      return new Response('Not Found', { status: 404 });
    });
    vi.stubGlobal('fetch', proxyHandler);

    const { fetchFeed } = await import('./fetcher');

    // 1. Proxied 301 -> 308 permanent redirect migrates subscriptionUrl and resolves
    // relative item links, images, and channel link against finalUrl
    const migrated = await fetchFeed('https://old.example/rss.xml', {
      proxyBaseUrl,
    });
    expect(migrated).toMatchObject({
      success: true,
      permanentRedirect: true,
      permanentRedirectUrl: 'https://new.example/blog/atom.xml',
      subscriptionUrl: 'https://new.example/blog/atom.xml',
      link: 'https://new.example/',
    });
    expect(migrated.items).toHaveLength(1);
    expect(migrated.items[0]).toMatchObject({
      url: 'https://new.example/blog/posts/hello-world',
      imageUrl: 'https://new.example/blog/posts/images/hero.png',
    });

    // 1b. During discovery, rel="self" resolves against post-redirect finalUrl
    const discovered = await fetchFeed('https://old.example/rss.xml', {
      proxyBaseUrl,
      discover: true,
    });
    expect(discovered).toMatchObject({
      success: true,
      permanentRedirect: true,
      subscriptionUrl: 'https://new.example/blog/canonical.xml',
    });

    // 2. Proxied temporary 302 redirect resolves relative links against finalUrl while keeping permanentRedirect false
    const temporary = await fetchFeed('https://temp.example/rss.xml', {
      proxyBaseUrl,
    });
    expect(temporary).toMatchObject({
      success: true,
      permanentRedirect: false,
      link: 'https://new.example/',
    });
    expect(temporary.items[0]?.url).toBe(
      'https://new.example/blog/posts/hello-world',
    );

    // 3. Proxied permanent validation errors map to permanentFailure: true with matching errorCode
    expect(
      await fetchFeed('https://oversized.example/feed.xml', { proxyBaseUrl }),
    ).toMatchObject({
      success: false,
      errorCode: 'response_too_large',
      permanentFailure: true,
    });
    expect(
      await fetchFeed('https://badtype.example/feed.xml', { proxyBaseUrl }),
    ).toMatchObject({
      success: false,
      errorCode: 'unsupported_content_type',
      permanentFailure: true,
    });
    expect(
      await fetchFeed('https://unsafe-hop.example/feed.xml', { proxyBaseUrl }),
    ).toMatchObject({
      success: false,
      errorCode: 'unsafe_redirect',
      permanentFailure: true,
    });

    // 4. Transient proxy 502 without X-Proxy-Error-Code remains retryable (not permanentFailure)
    const transient = await fetchFeed('https://transient.example/feed.xml', {
      proxyBaseUrl,
    });
    expect(transient).toMatchObject({
      success: false,
      httpStatus: 502,
    });
    expect(transient.permanentFailure).toBeUndefined();
  });

  it('guards query parameters, verifies differing self-links without recursion, and preserves distinct HTML autodiscovery streams', async () => {
    const requestedUrls: string[] = [];
    const seenHeadersByUrl = new Map<
      string,
      { authorization: string | null; cookie: string | null }
    >();

    const tokenizedRss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
        <channel>
          <title>Private Tokenized Feed</title>
          <atom:link href="https://private.example/feed.xml" rel="self" type="application/rss+xml" />
          <item>
            <guid>priv-1</guid>
            <title>Secret Post</title>
            <link>https://private.example/posts/1</link>
          </item>
        </channel>
      </rss>`;

    const filteredAtom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Security Updates</title>
        <link rel="self" type="application/atom+xml" href="https://filter.example/feed.atom" />
        <entry>
          <id>sec-1</id>
          <title>Security Advisory</title>
          <link href="https://filter.example/advisories/1" />
        </entry>
      </feed>`;

    const alteredQueryAtom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Altered Query Feed</title>
        <link rel="self" type="application/atom+xml" href="https://filter.example/feed.atom?category=all" />
        <entry>
          <id>sec-2</id>
          <title>Filtered Entry</title>
          <link href="https://filter.example/advisories/2" />
        </entry>
      </feed>`;

    const reorderedQueryAtom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Reordered Query Feed</title>
        <link rel="self" type="application/atom+xml" href="https://filter.example/canonical.atom?b=2&amp;a=1" />
        <entry>
          <id>reordered-1</id>
          <title>Reordered Entry</title>
          <link href="https://filter.example/reordered/1" />
        </entry>
      </feed>`;

    const staleJson404 = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'Static JSON Blog',
      home_page_url: 'https://static.example/',
      feed_url: 'https://static.example/dead-feed.json',
      items: [
        {
          id: 'static-1',
          url: 'https://static.example/post-1',
          title: 'Static Post',
        },
      ],
    });

    const staleJsonHtml = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'Static JSON HTML Self',
      home_page_url: 'https://static.example/',
      feed_url: 'https://static.example/not-a-feed',
      items: [
        {
          id: 'static-2',
          url: 'https://static.example/post-2',
          title: 'Static Post 2',
        },
      ],
    });

    const formatMismatchRss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
        <channel>
          <title>Format Mismatch</title>
          <atom:link href="https://mismatch.example/atom.xml" rel="self" type="application/rss+xml" />
          <item>
            <guid>mm-1</guid>
            <title>Post</title>
            <link>https://mismatch.example/1</link>
          </item>
        </channel>
      </rss>`;

    const formatMismatchAtom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Format Mismatch</title>
        <entry>
          <id>mm-1</id>
          <title>Post</title>
          <link href="https://mismatch.example/1" />
        </entry>
      </feed>`;

    const identityMismatchRss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
        <channel>
          <title>Original Stream</title>
          <atom:link href="https://mismatch.example/other.xml" rel="self" type="application/rss+xml" />
          <item>
            <guid>orig-1</guid>
            <title>Original Item</title>
            <link>https://mismatch.example/orig-1</link>
          </item>
        </channel>
      </rss>`;

    const unrelatedRss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Completely Different Feed</title>
          <item>
            <guid>other-99</guid>
            <title>Other Item</title>
            <link>https://mismatch.example/other-99</link>
          </item>
        </channel>
      </rss>`;

    const chainedSelfStep1 = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
        <channel>
          <title>Chained Feed</title>
          <atom:link href="https://chain.example/hop-1.rss" rel="self" type="application/rss+xml" />
          <item>
            <guid>chain-1</guid>
            <title>Chained Post</title>
            <link>https://chain.example/posts/1</link>
          </item>
        </channel>
      </rss>`;

    const chainedSelfStep2 = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
        <channel>
          <title>Chained Feed</title>
          <atom:link href="https://chain.example/hop-2.rss" rel="self" type="application/rss+xml" />
          <item>
            <guid>chain-1</guid>
            <title>Chained Post</title>
            <link>https://chain.example/posts/1</link>
          </item>
        </channel>
      </rss>`;

    const multiFeedHtml = `<!doctype html>
      <html>
        <head>
          <title>Multi Stream Blog</title>
          <link rel="alternate" type="application/rss+xml" title="Posts" href="/posts.xml" />
          <link rel="alternate" type="application/rss+xml" title="Comments" href="/comments.xml" />
        </head>
        <body>Hello</body>
      </html>`;

    const postsWithTemplateSelf = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
        <channel>
          <title>Multi Stream Blog - Posts</title>
          <atom:link href="https://multi.example/feed.xml" rel="self" type="application/rss+xml" />
          <item>
            <guid>post-1</guid>
            <title>First Post</title>
            <link>https://multi.example/posts/1</link>
          </item>
        </channel>
      </rss>`;

    const commentsWithTemplateSelf = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
        <channel>
          <title>Multi Stream Blog - Comments</title>
          <atom:link href="https://multi.example/feed.xml" rel="self" type="application/rss+xml" />
          <item>
            <guid>comment-1</guid>
            <title>First Comment</title>
            <link>https://multi.example/comments/1</link>
          </item>
        </channel>
      </rss>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const target = String(input);
        requestedUrls.push(target);
        const headers = new Headers(init?.headers);
        seenHeadersByUrl.set(target, {
          authorization: headers.get('authorization'),
          cookie: headers.get('cookie'),
        });

        if (target === 'https://private.example/feed.xml?token=secret123') {
          return new Response(tokenizedRss, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://private.example/feed.xml') {
          return new Response('Unauthorized', { status: 401 });
        }
        if (target === 'https://filter.example/feed.atom?category=security') {
          return new Response(filteredAtom, {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (
          target === 'https://filter.example/altered.atom?category=security'
        ) {
          return new Response(alteredQueryAtom, {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (
          target === 'https://filter.example/feed.atom?a=1&b=2' ||
          target === 'https://filter.example/canonical.atom?b=2&a=1'
        ) {
          return new Response(reorderedQueryAtom, {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (target === 'https://static.example/feed.json') {
          return new Response(staleJson404, {
            headers: { 'content-type': 'application/feed+json' },
          });
        }
        if (target === 'https://static.example/dead-feed.json') {
          return new Response('Not Found', { status: 404 });
        }
        if (target === 'https://static.example/feed-html-self.json') {
          return new Response(staleJsonHtml, {
            headers: { 'content-type': 'application/feed+json' },
          });
        }
        if (target === 'https://static.example/not-a-feed') {
          return new Response('<html><body>Home</body></html>', {
            headers: { 'content-type': 'text/html' },
          });
        }
        if (target === 'https://mismatch.example/rss.xml') {
          return new Response(formatMismatchRss, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://mismatch.example/atom.xml') {
          return new Response(formatMismatchAtom, {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        if (target === 'https://mismatch.example/orig.xml') {
          return new Response(identityMismatchRss, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://mismatch.example/other.xml') {
          return new Response(unrelatedRss, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://chain.example/@alice') {
          return new Response(chainedSelfStep1, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://chain.example/hop-1.rss') {
          return new Response(chainedSelfStep2, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://chain.example/hop-2.rss') {
          throw new Error('Verification probe must not chain self-link probes');
        }
        if (target === 'https://multi.example/') {
          return new Response(multiFeedHtml, {
            headers: { 'content-type': 'text/html' },
          });
        }
        if (target === 'https://multi.example/posts.xml') {
          return new Response(postsWithTemplateSelf, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://multi.example/comments.xml') {
          return new Response(commentsWithTemplateSelf, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://multi.example/feed.xml') {
          return new Response(postsWithTemplateSelf, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        throw new Error(`Unexpected fetch: ${target}`);
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    // 1. Tokenized RSS feed keeps ?token=secret123 and does not adopt tokenless rel="self"
    const tokenized = await fetchFeed(
      'https://private.example/feed.xml?token=secret123',
      { discover: true },
    );
    expect(tokenized.success).toBe(true);
    expect(tokenized.subscriptionUrl).toBe(
      'https://private.example/feed.xml?token=secret123',
    );
    expect(requestedUrls).not.toContain('https://private.example/feed.xml');
    const tokenizedPoll = await fetchFeed(tokenized.subscriptionUrl!);
    expect(tokenizedPoll.success).toBe(true);
    expect(tokenizedPoll.items[0]?.guid).toBe('priv-1');

    // 2. Query-filtered Atom feed keeps ?category=security when rel="self" drops or alters query params
    const filtered = await fetchFeed(
      'https://filter.example/feed.atom?category=security',
      { discover: true },
    );
    expect(filtered.success).toBe(true);
    expect(filtered.subscriptionUrl).toBe(
      'https://filter.example/feed.atom?category=security',
    );
    const filteredPoll = await fetchFeed(filtered.subscriptionUrl!);
    expect(filteredPoll.success).toBe(true);
    expect(filteredPoll.items.map((i) => i.guid)).toEqual(['sec-1']);

    const altered = await fetchFeed(
      'https://filter.example/altered.atom?category=security',
      { discover: true },
    );
    expect(altered.success).toBe(true);
    expect(altered.subscriptionUrl).toBe(
      'https://filter.example/altered.atom?category=security',
    );

    // Reordered query params with matching verified feed are still adopted
    const reordered = await fetchFeed(
      'https://filter.example/feed.atom?a=1&b=2',
      { discover: true },
    );
    expect(reordered.success).toBe(true);
    expect(reordered.subscriptionUrl).toBe(
      'https://filter.example/canonical.atom?b=2&a=1',
    );

    // 3. Stale JSON Feed feed_url returning 404 or non-feed HTML falls back to verified fetched URL
    const json404 = await fetchFeed('https://static.example/feed.json', {
      discover: true,
    });
    expect(json404.success).toBe(true);
    expect(json404.subscriptionUrl).toBe('https://static.example/feed.json');
    const json404Poll = await fetchFeed(json404.subscriptionUrl!);
    expect(json404Poll.success).toBe(true);

    const jsonHtml = await fetchFeed(
      'https://static.example/feed-html-self.json',
      { discover: true },
    );
    expect(jsonHtml.success).toBe(true);
    expect(jsonHtml.subscriptionUrl).toBe(
      'https://static.example/feed-html-self.json',
    );

    // 4. Format mismatch or identity mismatch falls back to verified fetched URL
    const formatMismatch = await fetchFeed('https://mismatch.example/rss.xml', {
      discover: true,
    });
    expect(formatMismatch.success).toBe(true);
    expect(formatMismatch.subscriptionUrl).toBe(
      'https://mismatch.example/rss.xml',
    );

    const identityMismatch = await fetchFeed(
      'https://mismatch.example/orig.xml',
      { discover: true },
    );
    expect(identityMismatch.success).toBe(true);
    expect(identityMismatch.subscriptionUrl).toBe(
      'https://mismatch.example/orig.xml',
    );

    // 5. Verification probe does not recurse/chain self-links and forwards same-origin auth headers
    const chained = await fetchFeed('https://chain.example/@alice', {
      discover: true,
      authorization: 'Bearer secret-token',
      cookie: 'sid=abc',
    });
    expect(chained.success).toBe(true);
    expect(chained.subscriptionUrl).toBe('https://chain.example/hop-1.rss');
    expect(seenHeadersByUrl.get('https://chain.example/hop-1.rss')).toEqual({
      authorization: 'Bearer secret-token',
      cookie: 'sid=abc',
    });
    expect(requestedUrls).not.toContain('https://chain.example/hop-2.rss');

    // 6. HTML autodiscovery with shared template rel="self" keeps both advertised streams distinct
    const multi = await fetchFeed('https://multi.example/', { discover: true });
    expect(multi.success).toBe(true);
    expect(multi.discoveredFeeds?.map((f) => f.url)).toEqual([
      'https://multi.example/posts.xml',
      'https://multi.example/comments.xml',
    ]);
  });

  it('extracts and normalizes language tags from RSS, RDF, Atom, and JSON Feed and rejects invalid or und tags', async () => {
    const { fetchFeed } = await import('./fetcher');

    // 1. RSS 2.0 <language> and item <dc:language>
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
          <rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
            <channel>
              <title>Journal</title>
              <link>https://rss-lang.example</link>
              <language>fr-fr</language>
              <item>
                <title>Article Allemand</title>
                <link>https://rss-lang.example/de</link>
                <dc:language>de-de</dc:language>
              </item>
              <item>
                <title>Article Indetermine</title>
                <link>https://rss-lang.example/und</link>
                <dc:language>und</dc:language>
              </item>
            </channel>
          </rss>`,
          { headers: { 'content-type': 'application/rss+xml' } },
        ),
      ),
    );
    const rssResult = await fetchFeed('https://rss-lang.example/feed.xml');
    expect(rssResult.success).toBe(true);
    expect(rssResult.language).toBe('fr-FR');
    expect(rssResult.items[0]?.language).toBe('de-DE');
    expect(rssResult.items[1]?.language).toBeUndefined();

    // 2. RDF 1.0 <dc:language> on channel and item
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
          <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
                   xmlns="http://purl.org/rss/1.0/"
                   xmlns:dc="http://purl.org/dc/elements/1.1/">
            <channel rdf:about="https://rdf-lang.example/">
              <title>RDF Feed</title>
              <link>https://rdf-lang.example/</link>
              <dc:language>ja-jp</dc:language>
            </channel>
            <item rdf:about="https://rdf-lang.example/1">
              <title>Entry 1</title>
              <link>https://rdf-lang.example/1</link>
              <dc:language>en-gb</dc:language>
            </item>
          </rdf:RDF>`,
          { headers: { 'content-type': 'application/rdf+xml' } },
        ),
      ),
    );
    const rdfResult = await fetchFeed('https://rdf-lang.example/rdf.xml');
    expect(rdfResult.success).toBe(true);
    expect(rdfResult.language).toBe('ja-JP');
    expect(rdfResult.items[0]?.language).toBe('en-GB');

    // 3. Atom xml:lang on feed root, entry override, undeclared entry, and und rejection
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
          <feed xmlns="http://www.w3.org/2005/Atom" xml:lang="ar-eg">
            <title>Atom RTL</title>
            <id>urn:uuid:atom-lang</id>
            <entry>
              <id>urn:uuid:entry-inherited</id>
              <title>Inherited Entry</title>
              <link href="https://atom-lang.example/1"/>
            </entry>
            <entry xml:lang="he-il">
              <id>urn:uuid:entry-override</id>
              <title>Override Entry</title>
              <link href="https://atom-lang.example/2"/>
            </entry>
            <entry xml:lang="und">
              <id>urn:uuid:entry-und</id>
              <title>Und Entry</title>
              <link href="https://atom-lang.example/3"/>
            </entry>
          </feed>`,
          { headers: { 'content-type': 'application/atom+xml' } },
        ),
      ),
    );
    const atomResult = await fetchFeed('https://atom-lang.example/atom.xml');
    expect(atomResult.success).toBe(true);
    expect(atomResult.language).toBe('ar-EG');
    expect(atomResult.items[0]?.language).toBeUndefined();
    expect(atomResult.items[1]?.language).toBe('he-IL');
    expect(atomResult.items[2]?.language).toBeUndefined();

    // 4. JSON Feed language on feed and items
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            version: 'https://jsonfeed.org/version/1.1',
            title: 'JSON Feed',
            language: 'es-mx',
            items: [
              {
                id: 'j1',
                url: 'https://json-lang.example/1',
                title: 'Item 1',
                language: 'pt-br',
                content_text: 'Ola',
              },
              {
                id: 'j2',
                url: 'https://json-lang.example/2',
                title: 'Item 2',
                language: 'not_valid_tag!!',
                content_text: 'Invalid',
              },
            ],
          }),
          { headers: { 'content-type': 'application/feed+json' } },
        ),
      ),
    );
    const jsonResult = await fetchFeed('https://json-lang.example/feed.json');
    expect(jsonResult.success).toBe(true);
    expect(jsonResult.language).toBe('es-MX');
    expect(jsonResult.items[0]?.language).toBe('pt-BR');
    expect(jsonResult.items[1]?.language).toBeUndefined();
  });

  it('derives opening-text headlines and empty-body fallbacks for titleless RSS, Atom, and JSON Feed items', async () => {
    const { fetchFeed } = await import('./fetcher');

    // 1. RSS 2.0 titleless Mastodon-style items (short, multi-sentence, image-only with author, explicit title)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
          <rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
            <channel>
              <title>@juliaevans</title>
              <link>https://mastodon.social/@juliaevans</link>
              <item>
                <guid>https://mastodon.social/@juliaevans/1</guid>
                <link>https://mastodon.social/@juliaevans/1</link>
                <description><![CDATA[<p>Spent the morning debugging a sneaky DNS caching bug &amp; finally found the culprit.</p>]]></description>
              </item>
              <item>
                <guid>https://mastodon.social/@juliaevans/2</guid>
                <link>https://mastodon.social/@juliaevans/2</link>
                <description><![CDATA[<p>We just shipped a faster timeline indexing pipeline for federated instances. Memory usage dropped significantly on medium servers.</p>]]></description>
              </item>
              <item>
                <guid>https://mastodon.social/@juliaevans/3</guid>
                <link>https://mastodon.social/@juliaevans/3</link>
                <dc:creator>@juliaevans</dc:creator>
                <description><![CDATA[<p><img src="https://cdn.mastodon.social/photo.jpg" alt="Sunset" /></p>]]></description>
              </item>
              <item>
                <guid>https://mastodon.social/@juliaevans/4</guid>
                <link>https://mastodon.social/@juliaevans/4</link>
                <description><![CDATA[<p><img src="https://cdn.mastodon.social/photo2.jpg" /></p>]]></description>
              </item>
              <item>
                <guid>https://mastodon.social/@juliaevans/5</guid>
                <link>https://mastodon.social/@juliaevans/5</link>
                <title>Explicit RSS Title</title>
                <description><![CDATA[<p>Body text that should not overwrite explicit title.</p>]]></description>
              </item>
            </channel>
          </rss>`,
          { headers: { 'content-type': 'application/rss+xml' } },
        ),
      ),
    );
    const rssResult = await fetchFeed(
      'https://mastodon.social/@juliaevans.rss',
    );
    expect(rssResult.success).toBe(true);
    expect(rssResult.items.map((i) => i.title)).toEqual([
      'Spent the morning debugging a sneaky DNS caching bug & finally found the culprit.',
      'We just shipped a faster timeline indexing pipeline for federated instances.',
      'Post by @juliaevans',
      'Post from mastodon.social',
      'Explicit RSS Title',
    ]);

    // 2. Atom titleless entries
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          `<?xml version="1.0" encoding="utf-8"?>
          <feed xmlns="http://www.w3.org/2005/Atom">
            <title>Microblog Atom</title>
            <id>urn:uuid:atom-titleless</id>
            <entry>
              <id>urn:uuid:atom-1</id>
              <link href="https://micro.example/notes/1" />
              <summary type="html">&lt;p&gt;Atom entry without a title tag. Second sentence stays in body.&lt;/p&gt;</summary>
            </entry>
            <entry>
              <id>urn:uuid:atom-2</id>
              <title>   </title>
              <link href="https://micro.example/notes/2" />
              <author><name>Ada</name></author>
              <content type="html">&lt;img src="https://micro.example/img.png" /&gt;</content>
            </entry>
          </feed>`,
          { headers: { 'content-type': 'application/atom+xml' } },
        ),
      ),
    );
    const atomResult = await fetchFeed('https://micro.example/atom.xml');
    expect(atomResult.success).toBe(true);
    expect(atomResult.items.map((i) => i.title)).toEqual([
      'Atom entry without a title tag.',
      'Post by Ada',
    ]);

    // 3. JSON Feed titleless items
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            version: 'https://jsonfeed.org/version/1.1',
            title: 'JSON Microblog',
            items: [
              {
                id: 'jf-1',
                url: 'https://notes.example/1',
                content_text:
                  'Shipping JSON Feed microblog notes without titles.\nSecond line with more detail.',
              },
              {
                id: 'jf-2',
                url: 'https://notes.example/2',
                authors: [{ name: 'Grace' }],
                content_html: '<img src="https://notes.example/pic.jpg">',
              },
            ],
          }),
          { headers: { 'content-type': 'application/feed+json' } },
        ),
      ),
    );
    const jsonFeedResult = await fetchFeed('https://notes.example/feed.json');
    expect(jsonFeedResult.success).toBe(true);
    expect(jsonFeedResult.items.map((i) => i.title)).toEqual([
      'Shipping JSON Feed microblog notes without titles.',
      'Post by Grace',
    ]);
  });

  it('discovers feeds from HTTP Link headers and rel="feed" on HTML responses', async () => {
    const requestedUrls: string[] = [];
    const rssXml = (title: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${title}</title><item><title>Post</title><link>https://headers.example/post</link></item></channel></rss>`;
    const atomXml = (title: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>${title}</title><entry><id>1</id><title>Entry</title><link href="https://headers.example/entry"/></entry></feed>`;
    const jsonFeed = (title: string) =>
      JSON.stringify({
        version: 'https://jsonfeed.org/version/1.1',
        title,
        items: [{ id: '1', url: 'https://headers.example/json', title: 'J1' }],
      });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const target =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        requestedUrls.push(target);

        // 1. HTML with HTTP Link headers only (no <link> tags), including quoted params with commas/semicolons/escapes and comma in URI
        if (target === 'https://headers.example/blog/') {
          return new Response(
            '<!doctype html><html><head><title>Blog</title></head><body>Hello</body></html>',
            {
              headers: {
                'content-type': 'text/html; charset=utf-8',
                link: [
                  '</feed,v2.xml>; rel="alternate"; type="application/rss+xml; charset=utf-8"; title="News, \\"Daily\\"; Updates"',
                  '<atom.xml>; rel=feed',
                  '</ignored.html>; rel="feed"; type="text/html"',
                ].join(', '),
              },
            },
          );
        }
        if (target === 'https://headers.example/feed,v2.xml') {
          return new Response(rssXml('Header RSS'), {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://headers.example/blog/atom.xml') {
          return new Response(atomXml('Header Atom'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }

        // 2. HTML with <link rel="feed"> without type attribute and with feed type
        if (target === 'https://relfeed.example/') {
          return new Response(
            `<!doctype html><html><head>
              <link rel="feed" href="/posts.json" title="JSON Stream">
              <link rel="feed" type="application/atom+xml" href="/posts.atom" title="Atom Stream">
              <link rel="feed" type="text/html" href="/not-a-feed.html" title="HTML Page">
            </head></html>`,
            { headers: { 'content-type': 'text/html' } },
          );
        }
        if (target === 'https://relfeed.example/posts.json') {
          return new Response(jsonFeed('Rel Feed JSON'), {
            headers: { 'content-type': 'application/feed+json' },
          });
        }
        if (target === 'https://relfeed.example/posts.atom') {
          return new Response(atomXml('Rel Feed Atom'), {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }

        // 3. HTML where Link header advertises a broken feed: must NOT probe STANDARD_FALLBACK_FEED_PATHS
        if (target === 'https://broken-header.example/') {
          return new Response('<html><body>No HTML links</body></html>', {
            headers: {
              'content-type': 'text/html',
              link: '</missing.xml>; rel="alternate"; type="application/rss+xml"',
            },
          });
        }
        if (target === 'https://broken-header.example/missing.xml') {
          return new Response('Not found', { status: 404 });
        }

        throw new Error(`Unexpected fetch: ${target}`);
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    const headerResult = await fetchFeed('https://headers.example/blog/', {
      discover: true,
    });
    expect(headerResult.success).toBe(true);
    expect(headerResult.subscriptionUrl).toBe(
      'https://headers.example/feed,v2.xml',
    );
    expect(headerResult.discoveredFeeds).toHaveLength(2);
    expect(headerResult.discoveredFeeds?.[0]).toMatchObject({
      url: 'https://headers.example/feed,v2.xml',
      linkTitle: 'News, "Daily"; Updates',
      mimeType: 'application/rss+xml',
      format: 'rss',
    });
    expect(headerResult.discoveredFeeds?.[1]).toMatchObject({
      url: 'https://headers.example/blog/atom.xml',
      mimeType: '',
      format: 'atom',
    });
    expect(requestedUrls).not.toContain('https://headers.example/ignored.html');

    const relFeedResult = await fetchFeed('https://relfeed.example/', {
      discover: true,
    });
    expect(relFeedResult.success).toBe(true);
    expect(relFeedResult.discoveredFeeds).toHaveLength(2);
    expect(relFeedResult.discoveredFeeds?.[0]).toMatchObject({
      url: 'https://relfeed.example/posts.json',
      linkTitle: 'JSON Stream',
      mimeType: '',
      format: 'json',
    });
    expect(relFeedResult.discoveredFeeds?.[1]).toMatchObject({
      url: 'https://relfeed.example/posts.atom',
      linkTitle: 'Atom Stream',
      mimeType: 'application/atom+xml',
      format: 'atom',
    });
    expect(requestedUrls).not.toContain(
      'https://relfeed.example/not-a-feed.html',
    );

    const brokenHeaderResult = await fetchFeed(
      'https://broken-header.example/',
      { discover: true },
    );
    expect(brokenHeaderResult.success).toBe(false);
    expect(brokenHeaderResult.error).toContain('advertised feeds');
    expect(requestedUrls).not.toContain('https://broken-header.example/feed');
    expect(requestedUrls).not.toContain(
      'https://broken-header.example/rss.xml',
    );
  });

  it('falls back to HTTP Link headers on non-HTML responses and parses valid feeds directly', async () => {
    const requestedUrls: string[] = [];
    const rssBody =
      '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Direct RSS</title><item><title>R1</title><link>https://nonhtml.example/r1</link></item></channel></rss>';
    const atomBody =
      '<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Direct Atom</title><entry><id>a1</id><title>A1</title><link href="https://nonhtml.example/a1"/></entry></feed>';
    const jsonBody = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'Direct JSON',
      items: [{ id: 'j1', url: 'https://nonhtml.example/j1', title: 'J1' }],
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const target =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        requestedUrls.push(target);

        if (target === 'https://nonhtml.example/readme.txt') {
          return new Response('# Plain text site\nNot a feed body', {
            headers: {
              'content-type': 'text/plain; charset=utf-8',
              link: '</feed.xml>; rel="alternate"; type="application/rss+xml"; title="Site Feed"',
            },
          });
        }
        if (target === 'https://nonhtml.example/api/info') {
          return new Response(JSON.stringify({ status: 'ok', version: 2 }), {
            headers: {
              'content-type': 'application/json',
              link: '</feed.json>; rel="feed"',
            },
          });
        }
        if (target === 'https://nonhtml.example/feed.xml') {
          return new Response(rssBody, {
            headers: {
              'content-type': 'application/rss+xml',
              link: '</other.xml>; rel="alternate"; type="application/rss+xml"',
            },
          });
        }
        if (target === 'https://nonhtml.example/atom.xml') {
          return new Response(atomBody, {
            headers: {
              'content-type': 'application/atom+xml',
              link: '</other.xml>; rel="feed"',
            },
          });
        }
        if (target === 'https://nonhtml.example/feed.json') {
          return new Response(jsonBody, {
            headers: {
              'content-type': 'application/feed+json',
              link: '</other.xml>; rel="alternate"; type="application/rss+xml"',
            },
          });
        }
        throw new Error(`Unexpected fetch: ${target}`);
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    // Non-HTML text/plain falls back to Link header when discover: true
    const textDiscovered = await fetchFeed(
      'https://nonhtml.example/readme.txt',
      { discover: true },
    );
    expect(textDiscovered.success).toBe(true);
    expect(textDiscovered.subscriptionUrl).toBe(
      'https://nonhtml.example/feed.xml',
    );
    expect(textDiscovered.discoveredFeeds?.[0]).toMatchObject({
      url: 'https://nonhtml.example/feed.xml',
      linkTitle: 'Site Feed',
      format: 'rss',
    });

    // Non-HTML text/plain does NOT run Link header discovery when discover: false
    requestedUrls.length = 0;
    const textNoDiscover = await fetchFeed(
      'https://nonhtml.example/readme.txt',
      { discover: false },
    );
    expect(textNoDiscover.success).toBe(false);
    expect(requestedUrls).toEqual(['https://nonhtml.example/readme.txt']);

    // Non-feed JSON falls back to rel="feed" Link header when discover: true
    const jsonApiDiscovered = await fetchFeed(
      'https://nonhtml.example/api/info',
      { discover: true },
    );
    expect(jsonApiDiscovered.success).toBe(true);
    expect(jsonApiDiscovered.subscriptionUrl).toBe(
      'https://nonhtml.example/feed.json',
    );
    expect(jsonApiDiscovered.discoveredFeeds?.[0]).toMatchObject({
      url: 'https://nonhtml.example/feed.json',
      mimeType: '',
      format: 'json',
    });

    // Valid RSS, Atom, and JSON feeds with Link headers parse directly without discovery
    for (const [feedUrl, expectedFormat] of [
      ['https://nonhtml.example/feed.xml', 'rss'],
      ['https://nonhtml.example/atom.xml', 'atom'],
      ['https://nonhtml.example/feed.json', 'json'],
    ] as const) {
      requestedUrls.length = 0;
      const direct = await fetchFeed(feedUrl, { discover: true });
      expect(direct.success).toBe(true);
      expect(direct.format).toBe(expectedFormat);
      expect(direct.subscriptionUrl).toBe(feedUrl);
      expect(direct.discoveredFeeds).toBeUndefined();
      expect(requestedUrls).toEqual([feedUrl]);
    }
  });

  it('enforces malformed header safety, SSRF filtering, oEmbed filtering, deduplication, and MAX_DISCOVERY_CANDIDATES', async () => {
    const requestedUrls: string[] = [];
    const rssFor = (name: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${name}</title><item><title>Item</title><link>https://guard.example/${name}</link></item></channel></rss>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const target =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        requestedUrls.push(target);

        // 1. Malformed entries, SSRF targets, oEmbed/wp-json, and HTML+Link deduplication
        if (target === 'https://guard.example/safeguards') {
          return new Response(
            `<!doctype html><html><head>
              <link rel="alternate" type="application/rss+xml" href="/shared.xml" title="HTML Shared">
            </head></html>`,
            {
              headers: {
                'content-type': 'text/html',
                link: [
                  'not-a-link',
                  '<>; rel="feed"',
                  '<https://guard.example/unclosed; rel="feed"',
                  '<http://127.0.0.1/private.xml>; rel="alternate"; type="application/rss+xml"',
                  '<http://169.254.169.254/latest.xml>; rel="feed"',
                  '<https://guard.example/wp-json/oembed/1.0/embed>; rel="alternate"; type="application/json+oembed"',
                  '<https://guard.example/oembed?format=json>; rel="alternate"; type="application/json"',
                  '<https://guard.example/wp-json/wp/v2/posts>; rel="https://api.w.org/ alternate"; type="application/json"',
                  '</shared.xml>; rel="alternate"; type="application/rss+xml"; title="Header Duplicate"',
                  '</extra.xml>; rel="feed"; title="Header Extra"',
                  '</extra.xml>; rel="feed"; title="Header Extra Dup"',
                ].join(', '),
              },
            },
          );
        }

        // 2. Exceeding MAX_DISCOVERY_CANDIDATES (12) across HTML + Link headers
        if (target === 'https://guard.example/many') {
          const htmlLinks = Array.from(
            { length: 6 },
            (_, i) =>
              `<link rel="alternate" type="application/rss+xml" href="/f${i + 1}.xml">`,
          ).join('');
          const headerLinks = Array.from(
            { length: 10 },
            (_, i) =>
              `</f${i + 7}.xml>; rel="alternate"; type="application/rss+xml"`,
          ).join(', ');
          return new Response(
            `<!doctype html><html><head>${htmlLinks}</head></html>`,
            {
              headers: {
                'content-type': 'text/html',
                link: headerLinks,
              },
            },
          );
        }

        // 3. Only private-network Link header on non-HTML response
        if (target === 'https://guard.example/private-only.txt') {
          return new Response('plain text', {
            headers: {
              'content-type': 'text/plain',
              link: '<http://127.0.0.1/secret.xml>; rel="feed"',
            },
          });
        }

        if (target.startsWith('https://guard.example/')) {
          const name = new URL(target).pathname.slice(1);
          return new Response(rssFor(name), {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }

        throw new Error(`Unexpected fetch: ${target}`);
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    const safeResult = await fetchFeed('https://guard.example/safeguards', {
      discover: true,
    });
    expect(safeResult.success).toBe(true);
    expect(safeResult.discoveredFeeds?.map((f) => f.url)).toEqual([
      'https://guard.example/shared.xml',
      'https://guard.example/extra.xml',
    ]);
    expect(safeResult.discoveredFeeds?.[0]?.linkTitle).toBe('HTML Shared');
    expect(safeResult.discoveredFeeds?.[1]?.linkTitle).toBe('Header Extra');
    expect(requestedUrls.some((u) => u.includes('127.0.0.1'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('169.254.169.254'))).toBe(
      false,
    );
    expect(requestedUrls.some((u) => u.includes('oembed'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('wp-json'))).toBe(false);

    requestedUrls.length = 0;
    const manyResult = await fetchFeed('https://guard.example/many', {
      discover: true,
    });
    expect(manyResult.success).toBe(true);
    expect(manyResult.discoveredFeeds).toHaveLength(12);
    expect(requestedUrls).not.toContain('https://guard.example/f13.xml');
    expect(requestedUrls).not.toContain('https://guard.example/f16.xml');

    requestedUrls.length = 0;
    const privateOnly = await fetchFeed(
      'https://guard.example/private-only.txt',
      { discover: true },
    );
    expect(privateOnly.success).toBe(false);
    expect(privateOnly.error).toContain('advertised feeds');
    expect(requestedUrls).toEqual(['https://guard.example/private-only.txt']);
  });

  it('extracts and validates primary audio and video enclosures from RSS, MRSS, Atom, and JSON Feed 1.1 while rejecting unsafe URLs', async () => {
    const credentialedAudio = [
      'https://',
      'listener',
      ':',
      'secret',
      '@cdn.example/private.mp3',
    ].join('');

    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
        <channel>
          <title>Podcast &amp; Video Feed</title>
          <link>https://media.example/</link>
          <item>
            <guid>rss-audio-1</guid>
            <title>Episode 1</title>
            <link>https://media.example/episodes/1</link>
            <description>Audio show notes</description>
            <enclosure url="/audio/ep1.mp3" type="audio/mpeg" length="15728640" />
            <media:thumbnail url="https://media.example/thumbs/ep1.jpg" />
          </item>
          <item>
            <guid>mrss-video-1</guid>
            <title>Video Episode</title>
            <link>https://media.example/videos/1</link>
            <description>Video notes</description>
            <enclosure url="https://media.example/covers/vid1.jpg" type="image/jpeg" length="12000" />
            <media:group>
              <media:content url="https://cdn.example/videos/vid1.mp4" type="video/mp4" medium="video" fileSize="41943040" />
            </media:group>
          </item>
          <item>
            <guid>rss-unsafe-1</guid>
            <title>Unsafe Enclosures</title>
            <link>https://media.example/unsafe/1</link>
            <description>Rejected URLs</description>
            <enclosure url="javascript:alert(1)" type="audio/mpeg" length="100" />
            <media:content url="data:audio/mpeg;base64,AAAA" type="audio/mpeg" />
          </item>
          <item>
            <guid>rss-cred-1</guid>
            <title>Credentialed Enclosure</title>
            <link>https://media.example/unsafe/2</link>
            <description>Rejected credentialed URL</description>
            <enclosure url="${credentialedAudio}" type="audio/mpeg" length="200" />
          </item>
        </channel>
      </rss>`;

    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
        <title>Atom Podcast</title>
        <id>urn:atom-podcast</id>
        <updated>2026-03-01T12:00:00Z</updated>
        <entry>
          <id>atom-ep-1</id>
          <title>Atom Episode 1</title>
          <link rel="alternate" href="https://atom-media.example/ep/1" />
          <link rel="enclosure" href="https://atom-media.example/cover.png" type="image/png" length="5000" />
          <link rel="enclosure" href="/files/ep1.m4a" type="audio/mp4" length="8388608" />
          <updated>2026-03-01T12:00:00Z</updated>
          <summary>Atom episode notes.</summary>
        </entry>
        <entry>
          <id>atom-ep-2</id>
          <title>Atom MRSS Video</title>
          <link rel="alternate" href="https://atom-media.example/ep/2" />
          <media:content url="https://atom-media.example/clips/demo.webm" type="video/webm" medium="video" fileSize="20971520" />
          <media:thumbnail url="https://atom-media.example/clips/demo.jpg" />
          <updated>2026-03-01T13:00:00Z</updated>
          <summary>MRSS video notes.</summary>
        </entry>
      </feed>`;

    const jsonFeed = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'JSON Podcast',
      home_page_url: 'https://json-media.example/',
      items: [
        {
          id: 'json-ep-1',
          url: 'https://json-media.example/posts/1',
          title: 'JSON Episode 1',
          content_text: 'JSON show notes',
          image: 'https://json-media.example/art/1.jpg',
          attachments: [
            {
              url: 'https://json-media.example/transcript.pdf',
              mime_type: 'application/pdf',
              size_in_bytes: 50000,
            },
            {
              url: 'https://json-media.example/audio/ep1.ogg',
              mime_type: 'audio/ogg',
              size_in_bytes: 6291456,
            },
          ],
        },
        {
          id: 'json-ep-2',
          url: 'https://json-media.example/posts/2',
          title: 'JSON Unsafe Attachment',
          content_text: 'Unsafe attachment',
          attachments: [
            {
              url: 'data:video/mp4;base64,AAAA',
              mime_type: 'video/mp4',
              size_in_bytes: 1024,
            },
            {
              url: credentialedAudio,
              mime_type: 'audio/mpeg',
              size_in_bytes: 1024,
            },
          ],
        },
      ],
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/rss.xml')) {
          return new Response(rssXml, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (url.endsWith('/atom.xml')) {
          return new Response(atomXml, {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        return new Response(jsonFeed, {
          headers: { 'content-type': 'application/feed+json' },
        });
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    const rssResult = await fetchFeed('https://media.example/rss.xml');
    expect(rssResult.success).toBe(true);
    expect(rssResult.items[0]).toMatchObject({
      guid: 'rss-audio-1',
      imageUrl: 'https://media.example/thumbs/ep1.jpg',
      enclosureUrl: 'https://media.example/audio/ep1.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
      enclosureLength: 15728640,
    });
    expect(rssResult.items[1]).toMatchObject({
      guid: 'mrss-video-1',
      imageUrl: 'https://media.example/covers/vid1.jpg',
      enclosureUrl: 'https://cdn.example/videos/vid1.mp4',
      enclosureType: 'video/mp4',
      enclosureKind: 'video',
      enclosureLength: 41943040,
    });
    expect(rssResult.items[2]?.enclosureUrl).toBeUndefined();
    expect(rssResult.items[3]?.enclosureUrl).toBeUndefined();

    const atomResult = await fetchFeed('https://atom-media.example/atom.xml');
    expect(atomResult.success).toBe(true);
    expect(atomResult.items[0]).toMatchObject({
      guid: 'atom-ep-1',
      enclosureUrl: 'https://atom-media.example/files/ep1.m4a',
      enclosureType: 'audio/mp4',
      enclosureKind: 'audio',
      enclosureLength: 8388608,
    });
    expect(atomResult.items[1]).toMatchObject({
      guid: 'atom-ep-2',
      imageUrl: 'https://atom-media.example/clips/demo.jpg',
      enclosureUrl: 'https://atom-media.example/clips/demo.webm',
      enclosureType: 'video/webm',
      enclosureKind: 'video',
      enclosureLength: 20971520,
    });

    const jsonResult = await fetchFeed('https://json-media.example/feed.json');
    expect(jsonResult.success).toBe(true);
    expect(jsonResult.items[0]).toMatchObject({
      guid: 'json-ep-1',
      imageUrl: 'https://json-media.example/art/1.jpg',
      enclosureUrl: 'https://json-media.example/audio/ep1.ogg',
      enclosureType: 'audio/ogg',
      enclosureKind: 'audio',
      enclosureLength: 6291456,
    });
    expect(jsonResult.items[1]?.enclosureUrl).toBeUndefined();
  });

  it('uses plural enclosures for URL fallback and image thumbnails in Atom and JSON Feed items', async () => {
    const credentialedAudio = [
      'https://',
      'listener',
      ':',
      'secret',
      '@cdn.example/private.mp3',
    ].join('');

    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Enclosure-Only Atom</title>
        <id>urn:enclosure-only-atom</id>
        <updated>2026-03-02T12:00:00Z</updated>
        <entry>
          <id>atom-mixed-enclosure</id>
          <title>Cover Plus Audio</title>
          <link rel="enclosure" xml:base="https://images.atom.example/art/" href="cover.webp" type="image/webp" length="4096" />
          <link rel="enclosure" xml:base="https://cdn.atom.example/audio/" href="episode-1.mp3" type="audio/mpeg" length="1048576" />
          <updated>2026-03-02T12:00:00Z</updated>
          <summary>Audio episode with cover art only.</summary>
        </entry>
        <entry>
          <id>atom-unsafe-then-valid</id>
          <title>Unsafe Then Valid</title>
          <link rel="enclosure" href="javascript:alert(1)" type="audio/mpeg" />
          <link rel="enclosure" href="data:audio/mpeg;base64,AAAA" type="audio/mpeg" />
          <link rel="enclosure" href="${credentialedAudio}" type="audio/mpeg" />
          <link rel="enclosure" href="/clips/safe-video.mp4" type="video/mp4" length="2097152" />
          <updated>2026-03-02T12:05:00Z</updated>
          <summary>Skips unsafe enclosures.</summary>
        </entry>
        <entry>
          <id>atom-pdf-only</id>
          <title>PDF Release</title>
          <link rel="enclosure" href="/docs/report.pdf" type="application/pdf" length="8192" />
          <updated>2026-03-02T12:10:00Z</updated>
          <summary>Non-media enclosure fallback.</summary>
        </entry>
      </feed>`;

    const jsonFeed = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'Enclosure-Only JSON Feed',
      home_page_url: 'https://json-enc.example/',
      items: [
        {
          id: 'json-mixed-enclosure',
          title: 'JSON Cover Plus Audio',
          content_text: 'Enclosure-only JSON item',
          attachments: [
            {
              url: 'https://json-enc.example/images/cover.png',
              mime_type: 'image/png',
              size_in_bytes: 5000,
            },
            {
              url: 'https://json-enc.example/audio/show.mp3',
              mime_type: 'audio/mpeg',
              size_in_bytes: 3145728,
            },
          ],
        },
        {
          id: 'json-unsafe-then-valid',
          title: 'JSON Unsafe Then Valid',
          content_text: 'Skips unsafe attachments',
          attachments: [
            {
              url: 'javascript:alert(1)',
              mime_type: 'audio/mpeg',
            },
            {
              url: 'data:audio/mpeg;base64,AAAA',
              mime_type: 'audio/mpeg',
            },
            {
              url: credentialedAudio,
              mime_type: 'audio/mpeg',
            },
            {
              url: '/media/valid.ogg',
              mime_type: 'audio/ogg',
              size_in_bytes: 65536,
            },
          ],
        },
        {
          id: 'json-pdf-only',
          title: 'JSON Non-Media Attachment',
          content_text: 'PDF attachment only',
          attachments: [
            {
              url: 'https://json-enc.example/files/notes.pdf',
              mime_type: 'application/pdf',
              size_in_bytes: 12345,
            },
          ],
        },
        {
          id: 'json-image-precedence',
          url: 'https://json-enc.example/posts/featured',
          title: 'Featured Image Precedence',
          content_text: 'Featured image wins over image attachment',
          image: 'https://json-enc.example/images/featured.jpg',
          attachments: [
            {
              url: 'https://json-enc.example/images/attachment.png',
              mime_type: 'image/png',
              size_in_bytes: 2048,
            },
          ],
        },
        {
          id: 'json-banner-precedence',
          url: 'https://json-enc.example/posts/banner',
          title: 'Banner Image Precedence',
          content_text: 'Banner image wins over image attachment',
          banner_image: 'https://json-enc.example/images/banner.jpg',
          attachments: [
            {
              url: 'https://json-enc.example/images/attachment-2.png',
              mime_type: 'image/png',
              size_in_bytes: 2048,
            },
          ],
        },
      ],
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/atom.xml')) {
          return new Response(atomXml, {
            headers: { 'content-type': 'application/atom+xml' },
          });
        }
        return new Response(jsonFeed, {
          headers: { 'content-type': 'application/feed+json' },
        });
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    const atomResult = await fetchFeed('https://atom-enc.example/atom.xml');
    expect(atomResult.success).toBe(true);
    expect(atomResult.items).toHaveLength(3);
    expect(atomResult.items[0]).toMatchObject({
      guid: 'atom-mixed-enclosure',
      url: 'https://cdn.atom.example/audio/episode-1.mp3',
      imageUrl: 'https://images.atom.example/art/cover.webp',
      enclosureUrl: 'https://cdn.atom.example/audio/episode-1.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
      enclosureLength: 1048576,
    });
    expect(atomResult.items[1]).toMatchObject({
      guid: 'atom-unsafe-then-valid',
      url: 'https://atom-enc.example/clips/safe-video.mp4',
      enclosureUrl: 'https://atom-enc.example/clips/safe-video.mp4',
      enclosureType: 'video/mp4',
      enclosureKind: 'video',
      enclosureLength: 2097152,
    });
    expect(atomResult.items[2]).toMatchObject({
      guid: 'atom-pdf-only',
      url: 'https://atom-enc.example/docs/report.pdf',
    });
    expect(atomResult.items[2]?.enclosureUrl).toBeUndefined();

    const jsonResult = await fetchFeed('https://json-enc.example/feed.json');
    expect(jsonResult.success).toBe(true);
    expect(jsonResult.items).toHaveLength(5);
    expect(jsonResult.items[0]).toMatchObject({
      guid: 'json-mixed-enclosure',
      url: 'https://json-enc.example/audio/show.mp3',
      imageUrl: 'https://json-enc.example/images/cover.png',
      enclosureUrl: 'https://json-enc.example/audio/show.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
      enclosureLength: 3145728,
    });
    expect(jsonResult.items[1]).toMatchObject({
      guid: 'json-unsafe-then-valid',
      url: 'https://json-enc.example/media/valid.ogg',
      enclosureUrl: 'https://json-enc.example/media/valid.ogg',
      enclosureType: 'audio/ogg',
      enclosureKind: 'audio',
      enclosureLength: 65536,
    });
    expect(jsonResult.items[2]).toMatchObject({
      guid: 'json-pdf-only',
      url: 'https://json-enc.example/files/notes.pdf',
    });
    expect(jsonResult.items[2]?.enclosureUrl).toBeUndefined();
    expect(jsonResult.items[3]).toMatchObject({
      guid: 'json-image-precedence',
      url: 'https://json-enc.example/posts/featured',
      imageUrl: 'https://json-enc.example/images/featured.jpg',
    });
    expect(jsonResult.items[4]).toMatchObject({
      guid: 'json-banner-precedence',
      url: 'https://json-enc.example/posts/banner',
      imageUrl: 'https://json-enc.example/images/banner.jpg',
    });
  });

  it('preserves MRSS medium kind for extensionless URLs with missing or generic MIME through resolveReaderEnclosure', async () => {
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
        <channel>
          <title>Extensionless MRSS Feed</title>
          <link>https://example.org/</link>
          <item>
            <guid>mrss-extensionless-audio</guid>
            <title>Extensionless Audio Stream</title>
            <link>https://example.org/episodes/42</link>
            <description>Stream without MIME type</description>
            <media:content url="https://example.org/stream/42" medium="audio" />
            <media:content url="https://example.org/fallback.mp3" type="audio/mpeg" />
          </item>
          <item>
            <guid>mrss-generic-mime-video</guid>
            <title>Generic MIME Video Stream</title>
            <link>https://example.org/episodes/99</link>
            <description>Octet-stream with medium hint</description>
            <media:content url="https://example.org/watch/99" type="application/octet-stream" medium="video" fileSize="1234567" />
          </item>
        </channel>
      </rss>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(rssXml, {
            headers: { 'content-type': 'application/rss+xml' },
          }),
      ),
    );

    const { fetchFeed } = await import('./fetcher');
    const { resolveReaderEnclosure } = await import('#lib/utils/enclosure.ts');

    const result = await fetchFeed('https://example.org/rss.xml');
    expect(result.success).toBe(true);

    const audioItem = result.items[0];
    expect(audioItem).toMatchObject({
      guid: 'mrss-extensionless-audio',
      enclosureUrl: 'https://example.org/stream/42',
      enclosureKind: 'audio',
    });
    expect(audioItem?.enclosureType).toBeUndefined();
    expect(
      resolveReaderEnclosure({
        enclosure_url: audioItem?.enclosureUrl ?? null,
        enclosure_type: audioItem?.enclosureType ?? null,
        enclosure_kind: audioItem?.enclosureKind ?? null,
        enclosure_length: audioItem?.enclosureLength ?? null,
      }),
    ).toEqual({
      url: 'https://example.org/stream/42',
      kind: 'audio',
      type: null,
      length: null,
    });

    const videoItem = result.items[1];
    expect(videoItem).toMatchObject({
      guid: 'mrss-generic-mime-video',
      enclosureUrl: 'https://example.org/watch/99',
      enclosureType: 'application/octet-stream',
      enclosureKind: 'video',
      enclosureLength: 1234567,
    });
    expect(
      resolveReaderEnclosure({
        enclosure_url: videoItem?.enclosureUrl ?? null,
        enclosure_type: videoItem?.enclosureType ?? null,
        enclosure_kind: videoItem?.enclosureKind ?? null,
        enclosure_length: videoItem?.enclosureLength ?? null,
      }),
    ).toEqual({
      url: 'https://example.org/watch/99',
      kind: 'video',
      type: 'application/octet-stream',
      length: 1234567,
    });
  });

  it('parses episode durations from RSS itunes:duration, Media RSS media:content duration, and JSON Feed duration_in_seconds while ignoring invalid values', async () => {
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:media="http://search.yahoo.com/mrss/">
        <channel>
          <title>Duration Podcast</title>
          <link>https://podcast.example/</link>
          <item>
            <guid>dur-hms</guid>
            <title>HH:MM:SS Episode</title>
            <link>https://podcast.example/ep-hms</link>
            <enclosure url="https://cdn.podcast.example/ep-hms.mp3" type="audio/mpeg" length="1024" />
            <itunes:duration>01:12:30</itunes:duration>
          </item>
          <item>
            <guid>dur-ms</guid>
            <title>MM:SS Episode</title>
            <link>https://podcast.example/ep-ms</link>
            <enclosure url="https://cdn.podcast.example/ep-ms.mp3" type="audio/mpeg" length="1024" />
            <itunes:duration>42:15</itunes:duration>
          </item>
          <item>
            <guid>dur-mrss</guid>
            <title>Media RSS Duration Episode</title>
            <link>https://podcast.example/ep-mrss</link>
            <media:content url="https://cdn.podcast.example/ep-mrss.mp4" type="video/mp4" duration="1845.6" />
          </item>
          <item>
            <guid>dur-invalid</guid>
            <title>Invalid Duration Episode</title>
            <link>https://podcast.example/ep-invalid</link>
            <enclosure url="https://cdn.podcast.example/ep-invalid.mp3" type="audio/mpeg" length="1024" />
            <itunes:duration>-99:99</itunes:duration>
          </item>
        </channel>
      </rss>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(rssXml, {
            headers: { 'content-type': 'application/rss+xml' },
          }),
      ),
    );

    const { fetchFeed } = await import('./fetcher');
    const rssResult = await fetchFeed('https://podcast.example/rss.xml');
    expect(rssResult.success).toBe(true);
    expect(rssResult.items[0]?.enclosureDurationSeconds).toBe(4350);
    expect(rssResult.items[1]?.enclosureDurationSeconds).toBe(2535);
    expect(rssResult.items[2]?.enclosureDurationSeconds).toBe(1846);
    expect(rssResult.items[3]?.enclosureDurationSeconds).toBeUndefined();

    const jsonFeed = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'JSON Podcast',
      home_page_url: 'https://podcast.example/',
      items: [
        {
          id: 'jf-valid',
          url: 'https://podcast.example/jf-1',
          title: 'JSON Episode',
          attachments: [
            {
              url: 'https://cdn.podcast.example/jf-1.mp3',
              mime_type: 'audio/mpeg',
              size_in_bytes: 2048,
              duration_in_seconds: 2520.4,
            },
          ],
        },
        {
          id: 'jf-invalid',
          url: 'https://podcast.example/jf-2',
          title: 'JSON Invalid Duration',
          attachments: [
            {
              url: 'https://cdn.podcast.example/jf-2.mp3',
              mime_type: 'audio/mpeg',
              duration_in_seconds: -5,
            },
          ],
        },
      ],
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(jsonFeed, {
            headers: { 'content-type': 'application/feed+json' },
          }),
      ),
    );

    const jsonResult = await fetchFeed('https://podcast.example/feed.json');
    expect(jsonResult.success).toBe(true);
    expect(jsonResult.items[0]?.enclosureDurationSeconds).toBe(2520);
    expect(jsonResult.items[1]?.enclosureDurationSeconds).toBeUndefined();
  });

  it('extracts Podcasting 2.0 <podcast:chapters> URL and MIME type from RSS items', async () => {
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
        <channel>
          <title>Chapters Show</title>
          <link>https://podcast.example/</link>
          <item>
            <guid>ch-1</guid>
            <title>Episode with JSON chapters</title>
            <link>https://podcast.example/ep-1</link>
            <enclosure url="https://cdn.podcast.example/ep-1.mp3" type="audio/mpeg" length="1024" />
            <podcast:chapters url="https://cdn.podcast.example/ep-1-chapters.json" type="application/json+chapters" />
          </item>
          <item>
            <guid>ch-2</guid>
            <title>Episode with relative chapters URL and fallback type</title>
            <link>https://podcast.example/episodes/ep-2</link>
            <enclosure url="https://cdn.podcast.example/ep-2.mp3" type="audio/mpeg" length="2048" />
            <podcast:chapters url="/chapters/ep-2.xml" type="application/xml" />
            <podcast:chapters url="/chapters/ep-2.json" type="application/json" />
          </item>
          <item>
            <guid>ch-3</guid>
            <title>Episode with unsupported chapters type</title>
            <link>https://podcast.example/ep-3</link>
            <enclosure url="https://cdn.podcast.example/ep-3.mp3" type="audio/mpeg" length="4096" />
            <podcast:chapters url="https://cdn.podcast.example/ep-3.vtt" type="text/vtt" />
          </item>
        </channel>
      </rss>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(rssXml, {
            headers: { 'content-type': 'application/rss+xml' },
          }),
      ),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://podcast.example/rss.xml');
    expect(result.success).toBe(true);
    expect(result.items[0]?.enclosureChaptersUrl).toBe(
      'https://cdn.podcast.example/ep-1-chapters.json',
    );
    expect(result.items[0]?.enclosureChaptersType).toBe(
      'application/json+chapters',
    );
    expect(result.items[1]?.enclosureChaptersUrl).toBe(
      'https://podcast.example/chapters/ep-2.json',
    );
    expect(result.items[1]?.enclosureChaptersType).toBe('application/json');
    expect(result.items[2]?.enclosureChaptersUrl).toBeUndefined();
    expect(result.items[2]?.enclosureChaptersType).toBeUndefined();
  });

  it('extracts Podcasting 2.0 <podcast:transcript> URL and MIME type with timed-format priority', async () => {
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
        <channel>
          <title>Transcript Show</title>
          <link>https://podcast.example/</link>
          <item>
            <guid>tr-1</guid>
            <title>Episode preferring WebVTT over untimed text and HTML</title>
            <link>https://podcast.example/ep-1</link>
            <enclosure url="https://cdn.podcast.example/ep-1.mp3" type="audio/mpeg" length="1024" />
            <podcast:transcript url="https://cdn.podcast.example/ep-1.html" type="text/html" />
            <podcast:transcript url="https://cdn.podcast.example/ep-1.txt" type="text/plain" />
            <podcast:transcript url="https://cdn.podcast.example/ep-1.vtt" type="text/vtt" />
          </item>
          <item>
            <guid>tr-2</guid>
            <title>Episode preferring SRT over JSON</title>
            <link>https://podcast.example/episodes/ep-2</link>
            <enclosure url="https://cdn.podcast.example/ep-2.mp3" type="audio/mpeg" length="2048" />
            <podcast:transcript url="/transcripts/ep-2.json" type="application/json" />
            <podcast:transcript url="/transcripts/ep-2.srt" type="application/x-subrip" />
          </item>
          <item>
            <guid>tr-3</guid>
            <title>Episode with JSON transcript over plain text</title>
            <link>https://podcast.example/ep-3</link>
            <enclosure url="https://cdn.podcast.example/ep-3.mp3" type="audio/mpeg" length="3072" />
            <podcast:transcript url="https://cdn.podcast.example/ep-3.txt" type="text/plain" />
            <podcast:transcript url="https://cdn.podcast.example/ep-3.json" type="application/json" />
          </item>
          <item>
            <guid>tr-4</guid>
            <title>Episode with unsupported transcript type</title>
            <link>https://podcast.example/ep-4</link>
            <enclosure url="https://cdn.podcast.example/ep-4.mp3" type="audio/mpeg" length="4096" />
            <podcast:transcript url="https://cdn.podcast.example/ep-4.pdf" type="application/pdf" />
          </item>
        </channel>
      </rss>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(rssXml, {
            headers: { 'content-type': 'application/rss+xml' },
          }),
      ),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed(
      'https://podcast.example/transcript-rss.xml',
    );
    expect(result.success).toBe(true);
    expect(result.items[0]?.enclosureTranscriptUrl).toBe(
      'https://cdn.podcast.example/ep-1.vtt',
    );
    expect(result.items[0]?.enclosureTranscriptType).toBe('text/vtt');
    expect(result.items[1]?.enclosureTranscriptUrl).toBe(
      'https://podcast.example/transcripts/ep-2.srt',
    );
    expect(result.items[1]?.enclosureTranscriptType).toBe(
      'application/x-subrip',
    );
    expect(result.items[2]?.enclosureTranscriptUrl).toBe(
      'https://cdn.podcast.example/ep-3.json',
    );
    expect(result.items[2]?.enclosureTranscriptType).toBe('application/json');
    expect(result.items[3]?.enclosureTranscriptUrl).toBeUndefined();
    expect(result.items[3]?.enclosureTranscriptType).toBeUndefined();
  });

  it('extracts RSS <source:blogroll> normalized against feed URL, strips credentials, and rejects private targets', async () => {
    const rssWithRelativeBlogroll = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:source="http://source.scripting.com/">
        <channel>
          <title>Indie Writer</title>
          <link>https://writer.example/blog</link>
          <source:blogroll>../lists/blogroll.opml</source:blogroll>
          <item>
            <guid>post-1</guid>
            <title>Hello World</title>
            <link>https://writer.example/blog/hello</link>
          </item>
        </channel>
      </rss>`;

    const rssWithCredentialedBlogroll = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:source="http://source.scripting.com/">
        <channel>
          <title>Credentialed Blogroll Feed</title>
          <source:blogroll>https://alice:secret@writer.example/roll.opml</source:blogroll>
        </channel>
      </rss>`;

    const rssWithPrivateBlogroll = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:source="http://source.scripting.com/">
        <channel>
          <title>Private Blogroll Feed</title>
          <source:blogroll>http://127.0.0.1/internal.opml</source:blogroll>
        </channel>
      </rss>`;

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(rssWithRelativeBlogroll, {
            headers: { 'content-type': 'application/rss+xml' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(rssWithCredentialedBlogroll, {
            headers: { 'content-type': 'application/rss+xml' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(rssWithPrivateBlogroll, {
            headers: { 'content-type': 'application/rss+xml' },
          }),
        ),
    );

    const { fetchFeed } = await import('./fetcher');

    const relativeRes = await fetchFeed('https://writer.example/feeds/rss.xml');
    expect(relativeRes.success).toBe(true);
    expect(relativeRes.blogrollUrl).toBe(
      'https://writer.example/lists/blogroll.opml',
    );

    const credRes = await fetchFeed('https://writer.example/feeds/cred.xml');
    expect(credRes.success).toBe(true);
    expect(credRes.blogrollUrl).toBe('https://writer.example/roll.opml');

    const privateRes = await fetchFeed(
      'https://writer.example/feeds/private.xml',
    );
    expect(privateRes.success).toBe(true);
    expect(privateRes.blogrollUrl).toBeUndefined();
  });

  it('captures HTML <link rel="blogroll"> / type="text/x-opml" and HTTP Link blogrolls without mixing them into feed candidates or probing /.well-known/recommendations.opml', async () => {
    const requestedUrls: string[] = [];
    const htmlWithBlogroll = `<!doctype html>
      <html>
        <head>
          <link rel="alternate" type="application/rss+xml" title="Posts" href="/feed.xml" />
          <link rel="blogroll" type="text/x-opml" title="My Blogroll" href="/blogroll.opml" />
          <link rel="alternate" type="text/x-opml" title="Extra OPML" href="/extra.opml" />
        </head>
        <body>Hello</body>
      </html>`;
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Blogroll Publisher</title>
          <item><guid>1</guid><title>Post 1</title><link>https://pub.example/1</link></item>
        </channel>
      </rss>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        requestedUrls.push(target);
        if (target === 'https://pub.example/') {
          return new Response(htmlWithBlogroll, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (target === 'https://pub.example/feed.xml') {
          return new Response(rssXml, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target === 'https://header-only.example/') {
          return new Response(
            '<!doctype html><html><head><link rel="alternate" type="application/rss+xml" href="/rss.xml" /></head></html>',
            {
              headers: {
                'content-type': 'text/html; charset=utf-8',
                link: '</roll.opml>; rel="blogroll"; type="text/x-opml"',
              },
            },
          );
        }
        if (target === 'https://header-only.example/rss.xml') {
          return new Response(rssXml, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    const htmlDiscovery = await fetchFeed('https://pub.example/', {
      discover: true,
    });
    expect(htmlDiscovery.success).toBe(true);
    expect(htmlDiscovery.blogrollUrl).toBe('https://pub.example/blogroll.opml');
    expect(htmlDiscovery.discoveredFeeds?.map((f) => f.url)).toEqual([
      'https://pub.example/feed.xml',
    ]);
    expect(htmlDiscovery.discoveredFeeds?.[0]?.fetchResult.blogrollUrl).toBe(
      'https://pub.example/blogroll.opml',
    );
    expect(
      requestedUrls.some((url) =>
        url.includes('/.well-known/recommendations.opml'),
      ),
    ).toBe(false);
    expect(requestedUrls).not.toContain('https://pub.example/blogroll.opml');
    expect(requestedUrls).not.toContain('https://pub.example/extra.opml');

    requestedUrls.length = 0;
    const headerDiscovery = await fetchFeed('https://header-only.example/', {
      discover: true,
    });
    expect(headerDiscovery.success).toBe(true);
    expect(headerDiscovery.blogrollUrl).toBe(
      'https://header-only.example/roll.opml',
    );
    expect(headerDiscovery.discoveredFeeds?.map((f) => f.url)).toEqual([
      'https://header-only.example/rss.xml',
    ]);
    expect(
      requestedUrls.some((url) =>
        url.includes('/.well-known/recommendations.opml'),
      ),
    ).toBe(false);
  });

  it('prefers RSS/Atom/JSON over h-feed during HTML discovery when both are present', async () => {
    const htmlWithBoth = `<!doctype html>
      <html>
        <head>
          <title>Dual Format Blog</title>
          <link rel="alternate" type="application/rss+xml" href="/rss.xml" />
        </head>
        <body>
          <section class="h-feed">
            <h1 class="p-name">Dual Format h-feed</h1>
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="/mf2-post">MF2 Post</a></h2>
            </article>
          </section>
        </body>
      </html>`;
    const rssXml = `<rss version="2.0"><channel><title>Dual Format RSS</title><item><title>RSS Post</title><link>https://dual.example/rss-post</link></item></channel></rss>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        if (target === 'https://dual.example/') {
          return new Response(htmlWithBoth, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (target === 'https://dual.example/rss.xml') {
          return new Response(rssXml, {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://dual.example/', { discover: true });
    expect(result.success).toBe(true);
    expect(result.format).toBe('rss');
    expect(result.subscriptionUrl).toBe('https://dual.example/rss.xml');
    expect(result.items[0]?.title).toBe('RSS Post');
  });

  it('falls back to explicit and implied h-feed during discovery when no RSS, Atom, or JSON Feed exists', async () => {
    const explicitHtml = `<!doctype html>
      <html lang="en">
        <head>
          <title>Page Title</title>
          <link rel="icon" href="/favicon.png" />
        </head>
        <body>
          <div class="h-feed">
            <h1 class="p-name">Indie Blog</h1>
            <p class="p-summary">Published with microformats2</p>
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="/posts/hello">Hello IndieWeb</a></h2>
              <time class="dt-published" datetime="2026-04-01T09:00:00Z">Apr 1, 2026</time>
              <div class="p-author h-card"><span class="p-name">Jane Doe</span></div>
              <div class="e-content"><p>Welcome to <a href="/about">my blog</a>.</p></div>
              <span class="p-category">indieweb</span>
            </article>
          </div>
        </body>
      </html>`;
    const impliedHtml = `<!doctype html>
      <html>
        <head><title>Minimal Journal</title></head>
        <body>
          <article class="h-entry">
            <h2 class="p-name"><a class="u-url" href="/notes/1">First Note</a></h2>
            <p class="p-summary">Short summary &amp; teaser</p>
          </article>
        </body>
      </html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        if (target === 'https://indie.example/') {
          return new Response(explicitHtml, {
            headers: {
              'content-type': 'text/html; charset=utf-8',
              etag: '"hfeed-etag-1"',
            },
          });
        }
        if (target === 'https://minimal.example/') {
          return new Response(impliedHtml, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    const explicitResult = await fetchFeed('https://indie.example/', {
      discover: true,
    });
    expect(explicitResult.success).toBe(true);
    expect(explicitResult.format).toBe('hfeed');
    expect(explicitResult.subscriptionUrl).toBe('https://indie.example/');
    expect(explicitResult.title).toBe('Indie Blog');
    expect(explicitResult.description).toBe('Published with microformats2');
    expect(explicitResult.imageUrl).toBe('https://indie.example/favicon.png');
    expect(explicitResult.etag).toBe('"hfeed-etag-1"');
    expect(explicitResult.items).toHaveLength(1);
    expect(explicitResult.items[0]).toMatchObject({
      url: 'https://indie.example/posts/hello',
      title: 'Hello IndieWeb',
      author: 'Jane Doe',
      categories: ['indieweb'],
    });
    expect(explicitResult.items[0]?.publishedAt?.toISOString()).toBe(
      '2026-04-01T09:00:00.000Z',
    );
    expect(explicitResult.items[0]?.content).toContain(
      'href="https://indie.example/about"',
    );

    const impliedResult = await fetchFeed('https://minimal.example/', {
      discover: true,
    });
    expect(impliedResult.success).toBe(true);
    expect(impliedResult.format).toBe('hfeed');
    expect(impliedResult.subscriptionUrl).toBe('https://minimal.example/');
    expect(impliedResult.title).toBe('Minimal Journal');
    expect(impliedResult.items).toHaveLength(1);
    expect(impliedResult.items[0]?.url).toBe('https://minimal.example/notes/1');
  });

  it('discovers a text/mf2+html alternate link when no RSS, Atom, or JSON Feed exists', async () => {
    const homeHtml = `<!doctype html>
      <html>
        <head>
          <title>Home</title>
          <link rel="alternate" type="text/mf2+html" href="/stream" title="Stream" />
        </head>
        <body><p>Welcome</p></body>
      </html>`;
    const streamHtml = `<!doctype html>
      <html>
        <head><title>Stream</title></head>
        <body>
          <div class="h-feed">
            <h1 class="p-name">Microformats Stream</h1>
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="/stream/1">Stream Item</a></h2>
            </article>
          </div>
        </body>
      </html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        if (target === 'https://mf2link.example/') {
          return new Response(homeHtml, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (target === 'https://mf2link.example/stream') {
          return new Response(streamHtml, {
            headers: { 'content-type': 'text/mf2+html; charset=utf-8' },
          });
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://mf2link.example/', {
      discover: true,
    });
    expect(result.success).toBe(true);
    expect(result.format).toBe('hfeed');
    expect(result.subscriptionUrl).toBe('https://mf2link.example/stream');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.title).toBe('Stream Item');
  });

  it('parses a subscribed h-feed HTML URL directly when discover is false', async () => {
    const hfeedHtml = `<!doctype html>
      <html>
        <head><title>Polled Indie Blog</title></head>
        <body>
          <div class="h-feed">
            <h1 class="p-name">Polled Indie Blog</h1>
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="/posts/new">New Post</a></h2>
              <time class="dt-published" datetime="2026-04-20T15:00:00Z">Apr 20</time>
              <div class="p-author h-card"><span class="p-name">Sam</span></div>
              <div class="e-content"><p>Fresh content</p></div>
              <img class="u-photo" src="/img/new.jpg" alt="New" />
              <span class="p-category">updates</span>
            </article>
          </div>
        </body>
      </html>`;

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(hfeedHtml, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'last-modified': 'Mon, 20 Apr 2026 15:00:00 GMT',
        },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://polled.example/blog', {
      discover: false,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    expect(result.format).toBe('hfeed');
    expect(result.subscriptionUrl).toBe('https://polled.example/blog');
    expect(result.title).toBe('Polled Indie Blog');
    expect(result.lastModified).toBe('Mon, 20 Apr 2026 15:00:00 GMT');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      url: 'https://polled.example/posts/new',
      title: 'New Post',
      author: 'Sam',
      imageUrl: 'https://polled.example/img/new.jpg',
      categories: ['updates'],
    });
    expect(result.items[0]?.publishedAt?.toISOString()).toBe(
      '2026-04-20T15:00:00.000Z',
    );
  });

  it('decodes windows-1252 Microformats2 h-feed and HTML discovery responses via meta charset without replacement characters', async () => {
    const toBytes = (parts: Array<string | number>) => {
      const out: number[] = [];
      for (const part of parts) {
        if (typeof part === 'number') {
          out.push(part);
        } else {
          for (let i = 0; i < part.length; i += 1) {
            out.push(part.charCodeAt(i));
          }
        }
      }
      return new Uint8Array(out);
    };

    const polledHfeedBytes = toBytes([
      '<!doctype html><html><head><meta charset="windows-1252"><title>Caf',
      0xe9,
      ' Journal</title></head><body><div class="h-feed"><h1 class="p-name">Caf',
      0xe9,
      ' Journal</h1><p class="p-summary">M',
      0xfc,
      'nchen ',
      0x97,
      ' Daily</p><article class="h-entry"><h2 class="p-name"><a class="u-url" href="/posts/1">',
      0x93,
      'R',
      0xe9,
      'sum',
      0xe9,
      0x94,
      '</a></h2><div class="e-content"><p>Price: 5',
      0x80,
      '</p></div></article></div></body></html>',
    ]);

    const discoveryHtmlBytes = toBytes([
      '<!doctype html><html><head><meta content="text/html; charset=windows-1252" http-equiv="Content-Type"><title>Legacy Caf',
      0xe9,
      '</title></head><body><section class="h-feed"><h1 class="p-name">Legacy Caf',
      0xe9,
      '</h1><article class="h-entry"><h2 class="p-name"><a class="u-url" href="/notes/1">Caf',
      0xe9,
      ' ',
      0x97,
      ' Note</a></h2><p class="p-summary">M',
      0xfc,
      'nchen 9',
      0x80,
      '</p></article></section></body></html>',
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        if (target === 'https://legacy-mf2.example/blog') {
          return new Response(polledHfeedBytes, {
            headers: { 'content-type': 'text/html' },
          });
        }
        if (target === 'https://legacy-discover.example/') {
          return new Response(discoveryHtmlBytes, {
            headers: { 'content-type': 'text/html' },
          });
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    const polled = await fetchFeed('https://legacy-mf2.example/blog', {
      discover: false,
    });
    expect(polled.success).toBe(true);
    expect(polled.format).toBe('hfeed');
    expect(polled.title).toBe('Café Journal');
    expect(polled.description).toBe('München — Daily');
    expect(polled.items).toHaveLength(1);
    expect(polled.items[0]?.title).toBe('“Résumé”');
    expect(polled.items[0]?.content).toContain('Price: 5€');
    expect(polled.items[0]?.title).not.toContain('\uFFFD');
    expect(polled.items[0]?.content).not.toContain('\uFFFD');

    const discovered = await fetchFeed('https://legacy-discover.example/', {
      discover: true,
    });
    expect(discovered.success).toBe(true);
    expect(discovered.format).toBe('hfeed');
    expect(discovered.title).toBe('Legacy Café');
    expect(discovered.items).toHaveLength(1);
    expect(discovered.items[0]?.title).toBe('Café — Note');
    expect(discovered.items[0]?.summary).toBe('München 9€');
    expect(discovered.items[0]?.title).not.toContain('\uFFFD');
    expect(discovered.items[0]?.summary).not.toContain('\uFFFD');
  });

  it('preserves XML prolog encoding detection when an XML feed is mislabeled as text/html', async () => {
    const prefix =
      '<?xml version="1.0" encoding="windows-1252"?><rss version="2.0"><channel><title>Caf';
    const middle =
      ' RSS</title><link>https://misconfigured.example/</link><item><title>';
    const suffix =
      '</title><link>https://misconfigured.example/1</link></item></channel></rss>';
    const xmlBytes = new Uint8Array([
      ...Array.from(prefix, (c) => c.charCodeAt(0)),
      0xe9,
      ...Array.from(middle, (c) => c.charCodeAt(0)),
      0x93,
      0x43,
      0x61,
      0x66,
      0xe9,
      0x20,
      0x97,
      0x20,
      0x80,
      0x94,
      ...Array.from(suffix, (c) => c.charCodeAt(0)),
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(xmlBytes, {
          headers: { 'content-type': 'text/html' },
        });
      }),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://misconfigured.example/feed.xml', {
      discover: false,
    });
    expect(result.success).toBe(true);
    expect(result.format).toBe('rss');
    expect(result.title).toBe('Café RSS');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.title).toBe('“Café — €”');
    expect(result.items[0]?.title).not.toContain('\uFFFD');
  });

  it('still returns the existing discovery error for plain HTML pages without h-feed or h-entry', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        if (String(input) === 'https://plain-site.example/') {
          return new Response(
            '<!doctype html><html><head><title>Plain</title></head><body><h1>Hello</h1></body></html>',
            { headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://plain-site.example/', {
      discover: true,
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('No feed was advertised by this website');
  });

  it('ignores catch-all h-feed HTML on standard fallback paths and falls back to the page itself', async () => {
    const catchAllHtml = `<!doctype html>
      <html>
        <head><title>Catch-All Blog</title></head>
        <body>
          <div class="h-feed">
            <h1 class="p-name">Catch-All Blog</h1>
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="/posts/catch-all">Catch-All Post</a></h2>
            </article>
          </div>
        </body>
      </html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(catchAllHtml, {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://catchall.example/', {
      discover: true,
    });

    expect(result.success).toBe(true);
    expect(result.format).toBe('hfeed');
    expect(result.subscriptionUrl).toBe('https://catchall.example/');
    expect(result.discoveredFeeds).toBeUndefined();
    expect(result.title).toBe('Catch-All Blog');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.title).toBe('Catch-All Post');
  });

  it('falls through soft-404 HTML fallback paths with sidebar h-entry markup to an explicit text/mf2+html link', async () => {
    const homeHtml = `<!doctype html>
      <html>
        <head>
          <title>Home</title>
          <link rel="alternate" type="text/mf2+html" href="/stream" title="Stream" />
        </head>
        <body><p>Welcome</p></body>
      </html>`;
    const soft404Html = `<!doctype html>
      <html>
        <head><title>Not Found</title></head>
        <body>
          <h1>404</h1>
          <aside class="h-entry">
            <h2 class="p-name"><a class="u-url" href="/promo">Sidebar Promo</a></h2>
          </aside>
        </body>
      </html>`;
    const streamHtml = `<!doctype html>
      <html>
        <head><title>Dedicated Stream</title></head>
        <body>
          <div class="h-feed">
            <h1 class="p-name">Dedicated Stream</h1>
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="/stream/1">Stream Entry</a></h2>
            </article>
          </div>
        </body>
      </html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        if (target === 'https://mf2soft404.example/') {
          return new Response(homeHtml, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (target === 'https://mf2soft404.example/stream') {
          return new Response(streamHtml, {
            headers: { 'content-type': 'text/mf2+html; charset=utf-8' },
          });
        }
        return new Response(soft404Html, {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://mf2soft404.example/', {
      discover: true,
    });

    expect(result.success).toBe(true);
    expect(result.format).toBe('hfeed');
    expect(result.subscriptionUrl).toBe('https://mf2soft404.example/stream');
    expect(result.title).toBe('Dedicated Stream');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.title).toBe('Stream Entry');
  });

  it('rejects soft-404 HTML with h-entry markup returned by a broken application/rss+xml link', async () => {
    const homeHtml = `<!doctype html>
      <html>
        <head>
          <title>Real Indie Blog</title>
          <link rel="alternate" type="application/rss+xml" href="/rss.xml" />
        </head>
        <body>
          <div class="h-feed">
            <h1 class="p-name">Real Indie Blog</h1>
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="/posts/real">Real Post</a></h2>
            </article>
          </div>
        </body>
      </html>`;
    const soft404Html = `<!doctype html>
      <html>
        <head><title>Page Not Found</title></head>
        <body>
          <article class="h-entry">
            <h2 class="p-name"><a class="u-url" href="/404-sidebar">404 Sidebar Item</a></h2>
          </article>
        </body>
      </html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        if (target === 'https://broken-rss.example/') {
          return new Response(homeHtml, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (target === 'https://broken-rss.example/rss.xml') {
          return new Response(soft404Html, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://broken-rss.example/', {
      discover: true,
    });

    expect(result.success).toBe(true);
    expect(result.format).toBe('hfeed');
    expect(result.subscriptionUrl).toBe('https://broken-rss.example/');
    expect(result.title).toBe('Real Indie Blog');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.title).toBe('Real Post');
  });

  it('keeps microformats disabled on fallback-proxy retries for XML/JSON probes while allowing them for text/mf2+html links', async () => {
    const homeHtml = `<!doctype html>
      <html>
        <head>
          <title>Proxied Indie Site</title>
          <link rel="alternate" type="application/rss+xml" href="/rss.xml" />
          <link rel="alternate" type="text/mf2+html" href="/stream" title="Stream" />
        </head>
        <body><p>Welcome</p></body>
      </html>`;
    const proxiedSoft404Html = `<!doctype html>
      <html>
        <head><title>Soft 404</title></head>
        <body>
          <article class="h-entry">
            <h2 class="p-name"><a class="u-url" href="/soft-404">Proxied Soft-404</a></h2>
          </article>
        </body>
      </html>`;
    const proxiedStreamHtml = `<!doctype html>
      <html>
        <head><title>Proxied Stream</title></head>
        <body>
          <div class="h-feed">
            <h1 class="p-name">Proxied Stream</h1>
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="/stream/1">Proxied Stream Post</a></h2>
            </article>
          </div>
        </body>
      </html>`;

    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        requestedUrls.push(target);
        if (target === 'https://proxy-mf2.example/') {
          return new Response(homeHtml, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (
          target === 'https://proxy-mf2.example/rss.xml' ||
          target === 'https://proxy-mf2.example/stream'
        ) {
          return new Response('Forbidden', {
            status: 403,
            headers: { 'content-type': 'text/plain' },
          });
        }
        if (
          target ===
          'https://proxy.example.workers.dev/?url=https%3A%2F%2Fproxy-mf2.example%2Frss.xml'
        ) {
          return new Response(proxiedSoft404Html, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (
          target ===
          'https://proxy.example.workers.dev/?url=https%3A%2F%2Fproxy-mf2.example%2Fstream'
        ) {
          return new Response(proxiedStreamHtml, {
            headers: { 'content-type': 'text/mf2+html; charset=utf-8' },
          });
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    const { fetchFeed } = await import('./fetcher');
    const result = await fetchFeed('https://proxy-mf2.example/', {
      discover: true,
      fallbackProxyBaseUrl: 'https://proxy.example.workers.dev',
    });

    expect(requestedUrls).toContain(
      'https://proxy.example.workers.dev/?url=https%3A%2F%2Fproxy-mf2.example%2Frss.xml',
    );
    expect(result.success).toBe(true);
    expect(result.format).toBe('hfeed');
    expect(result.subscriptionUrl).toBe('https://proxy-mf2.example/stream');
    expect(result.discoveredFeeds).toHaveLength(1);
    expect(result.discoveredFeeds?.[0]).toMatchObject({
      url: 'https://proxy-mf2.example/stream',
      useProxy: true,
      autoEnabledProxy: true,
    });
    expect(result.title).toBe('Proxied Stream');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.title).toBe('Proxied Stream Post');
  });

  it('polls application/xhtml+xml h-feeds starting with <?xml?> while rejecting plain XHTML and preserving mislabeled RSS/RDF', async () => {
    const xhtmlHfeed = `<?xml version="1.0" encoding="utf-8"?>
      <!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">
      <html xmlns="http://www.w3.org/1999/xhtml" lang="en">
        <head><title>XHTML Indie Feed</title></head>
        <body>
          <div class="h-feed">
            <h1 class="p-name">XHTML Indie Feed</h1>
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="/xhtml/post-1">XHTML Post</a></h2>
              <time class="dt-published" datetime="2026-04-21T10:00:00Z">Apr 21</time>
            </article>
          </div>
        </body>
      </html>`;
    const plainXhtml = `<?xml version="1.0" encoding="utf-8"?>
      <html xmlns="http://www.w3.org/1999/xhtml">
        <head><title>Plain XHTML</title></head>
        <body><p>Not a feed</p></body>
      </html>`;
    const mislabeledRss = `<?xml version="1.0" encoding="utf-8"?>
      <rss version="2.0"><channel><title>Mislabeled RSS</title><item><title>RSS Item</title><link>https://mislabeled.example/1</link></item></channel></rss>`;
    const mislabeledRdf = `<?xml version="1.0" encoding="utf-8"?>
      <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/">
        <channel rdf:about="https://mislabeled-rdf.example/">
          <title>Mislabeled RDF</title>
          <link>https://mislabeled-rdf.example/</link>
          <description>RDF feed</description>
        </channel>
        <item rdf:about="https://mislabeled-rdf.example/1">
          <title>RDF Item</title>
          <link>https://mislabeled-rdf.example/1</link>
        </item>
      </rdf:RDF>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const target = String(input);
        if (target === 'https://xhtml-hfeed.example/feed') {
          return new Response(xhtmlHfeed, {
            headers: { 'content-type': 'application/xhtml+xml; charset=utf-8' },
          });
        }
        if (target === 'https://plain-xhtml.example/') {
          return new Response(plainXhtml, {
            headers: { 'content-type': 'application/xhtml+xml; charset=utf-8' },
          });
        }
        if (target === 'https://mislabeled.example/rss') {
          return new Response(mislabeledRss, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (target === 'https://mislabeled-rdf.example/rdf') {
          return new Response(mislabeledRdf, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    const xhtmlResult = await fetchFeed('https://xhtml-hfeed.example/feed', {
      discover: false,
    });
    expect(xhtmlResult.success).toBe(true);
    expect(xhtmlResult.format).toBe('hfeed');
    expect(xhtmlResult.title).toBe('XHTML Indie Feed');
    expect(xhtmlResult.items).toHaveLength(1);
    expect(xhtmlResult.items[0]).toMatchObject({
      title: 'XHTML Post',
      url: 'https://xhtml-hfeed.example/xhtml/post-1',
    });

    const plainXhtmlResult = await fetchFeed('https://plain-xhtml.example/', {
      discover: false,
    });
    expect(plainXhtmlResult.success).toBe(false);
    expect(plainXhtmlResult.errorCode).toBe('unsupported_content_type');

    const rssResult = await fetchFeed('https://mislabeled.example/rss', {
      discover: false,
    });
    expect(rssResult.success).toBe(true);
    expect(rssResult.format).toBe('rss');
    expect(rssResult.items[0]?.title).toBe('RSS Item');

    const rdfResult = await fetchFeed('https://mislabeled-rdf.example/rdf', {
      discover: false,
    });
    expect(rdfResult.success).toBe(true);
    expect(rdfResult.format).toBe('rss');
    expect(rdfResult.items[0]?.title).toBe('RDF Item');
  });

  it('advertises lower-priority HTML and microformats types during polling for content-negotiated h-feed servers', async () => {
    const hfeedHtml = `<!doctype html>
      <html>
        <head><title>Negotiated MF2</title></head>
        <body>
          <div class="h-feed">
            <h1 class="p-name">Negotiated MF2</h1>
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="/posts/negotiated">Negotiated Post</a></h2>
            </article>
          </div>
        </body>
      </html>`;
    const seenAccepts: Array<{ url: string; accept: string }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const target = String(input);
        const accept = new Headers(init?.headers).get('accept') || '';
        seenAccepts.push({ url: target, accept });

        if (target === 'https://strict-mf2.example/stream') {
          if (
            !accept.includes('text/mf2+html') &&
            !accept.includes('text/html') &&
            !accept.includes('application/xhtml+xml')
          ) {
            return new Response('Not Acceptable', { status: 406 });
          }
          return new Response(hfeedHtml, {
            headers: { 'content-type': 'text/mf2+html; charset=utf-8' },
          });
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    const discovered = await fetchFeed('https://strict-mf2.example/stream', {
      discover: true,
    });
    expect(discovered.success).toBe(true);
    expect(discovered.format).toBe('hfeed');
    expect(seenAccepts[0]?.accept).toContain('text/mf2+html');

    const polled = await fetchFeed('https://strict-mf2.example/stream', {
      discover: false,
    });
    expect(polled.success).toBe(true);
    expect(polled.format).toBe('hfeed');
    expect(polled.items[0]?.title).toBe('Negotiated Post');
    expect(seenAccepts[1]?.accept).toContain('text/mf2+html;q=0.7');
    expect(seenAccepts[1]?.accept).toContain('text/html;q=0.5');
    expect(seenAccepts[1]?.accept).toContain('application/xhtml+xml;q=0.5');
  });

  it('resolves relative <base href> once and preserves dt-updated fallback when dt-published is invalid during discovery and polling', async () => {
    const html = `<!doctype html>
      <html>
        <head>
          <base href="blog/" />
          <title>Relative Base Blog</title>
        </head>
        <body>
          <div class="h-feed">
            <h1 class="p-name">Relative Base Blog</h1>
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="post-1">Post One</a></h2>
              <time class="dt-published" datetime="not-a-valid-date">Sometime</time>
              <time class="dt-updated" datetime="2026-04-22T18:30:00Z">Apr 22, 2026</time>
              <img class="u-photo" src="cover.jpg" alt="Cover" />
              <div class="e-content"><p>See <a href="details.html">details</a>.</p></div>
            </article>
          </div>
        </body>
      </html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        if (String(input) === 'https://relbase.example/') {
          return new Response(html, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    for (const discover of [true, false]) {
      const result = await fetchFeed('https://relbase.example/', { discover });
      expect(result.success).toBe(true);
      expect(result.format).toBe('hfeed');
      expect(result.link).toBe('https://relbase.example/blog/');
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        guid: 'https://relbase.example/blog/post-1',
        url: 'https://relbase.example/blog/post-1',
        imageUrl: 'https://relbase.example/blog/cover.jpg',
      });
      expect(result.items[0]?.content).toContain(
        'href="https://relbase.example/blog/details.html"',
      );
      expect(result.items[0]?.content).not.toContain('/blog/blog/');
      expect(result.items[0]?.publishedAt?.toISOString()).toBe(
        '2026-04-22T18:30:00.000Z',
      );
    }
  });

  it.each([
    {
      name: 'RSS 2.0',
      url: 'https://html-header-feed.example/custom-rss',
      expectedFormat: 'rss',
      expectedTitle: 'Direct RSS Feed',
      expectedItemTitle: 'Direct RSS Post',
      body: `<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0">
          <channel>
            <title>Direct RSS Feed</title>
            <link>https://html-header-feed.example/</link>
            <item>
              <guid>rss-1</guid>
              <title>Direct RSS Post</title>
              <link>https://html-header-feed.example/rss-1</link>
            </item>
          </channel>
        </rss>`,
    },
    {
      name: 'RDF 1.0',
      url: 'https://html-header-feed.example/custom-rdf',
      expectedFormat: 'rss',
      expectedTitle: 'Direct RDF Feed',
      expectedItemTitle: 'Direct RDF Post',
      body: `<?xml version="1.0" encoding="UTF-8"?>
        <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/">
          <channel rdf:about="https://html-header-feed.example/">
            <title>Direct RDF Feed</title>
            <link>https://html-header-feed.example/</link>
          </channel>
          <item rdf:about="https://html-header-feed.example/rdf-1">
            <title>Direct RDF Post</title>
            <link>https://html-header-feed.example/rdf-1</link>
          </item>
        </rdf:RDF>`,
    },
    {
      name: 'Atom 1.0',
      url: 'https://html-header-feed.example/custom-atom',
      expectedFormat: 'atom',
      expectedTitle: 'Direct Atom Feed',
      expectedItemTitle: 'Direct Atom Post',
      body: `<?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
          <id>urn:uuid:direct-atom-feed</id>
          <title>Direct Atom Feed</title>
          <updated>2026-04-22T18:30:00Z</updated>
          <entry>
            <id>urn:uuid:direct-atom-1</id>
            <title>Direct Atom Post</title>
            <link href="https://html-header-feed.example/atom-1" />
            <updated>2026-04-22T18:30:00Z</updated>
          </entry>
        </feed>`,
    },
    {
      name: 'JSON Feed 1.1',
      url: 'https://html-header-feed.example/custom-json',
      expectedFormat: 'json',
      expectedTitle: 'Direct JSON Feed',
      expectedItemTitle: 'Direct JSON Post',
      body: JSON.stringify({
        version: 'https://jsonfeed.org/version/1.1',
        title: 'Direct JSON Feed',
        home_page_url: 'https://html-header-feed.example/',
        items: [
          {
            id: 'json-1',
            title: 'Direct JSON Post',
            url: 'https://html-header-feed.example/json-1',
            content_text: 'Hello from JSON Feed',
          },
        ],
      }),
    },
  ])(
    'parses direct $name served with text/html during discovery without probing fallback /feed',
    async ({ url, expectedFormat, expectedTitle, expectedItemTitle, body }) => {
      const requestedUrls: string[] = [];
      const fetchMock = vi.fn(async (input: string | URL) => {
        const requestUrl = String(input);
        requestedUrls.push(requestUrl);
        if (requestUrl === url) {
          return new Response(body, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (requestUrl === 'https://html-header-feed.example/feed') {
          return new Response(
            '<rss version="2.0"><channel><title>Competing Fallback Feed</title></channel></rss>',
            { headers: { 'content-type': 'application/rss+xml' } },
          );
        }
        return new Response('Not found', { status: 404 });
      });
      vi.stubGlobal('fetch', fetchMock);

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed(url, { discover: true });

      expect(result).toMatchObject({
        success: true,
        format: expectedFormat,
        subscriptionUrl: url,
        title: expectedTitle,
      });
      expect(result.items).toHaveLength(1);
      expect(result.items[0]?.title).toBe(expectedItemTitle);
      expect(requestedUrls).toEqual([url]);
    },
  );

  it('keeps HTML link discovery and microformats parsing intact for real HTML pages', async () => {
    const htmlWithAlternate = `<!doctype html>
      <html>
        <head>
          <link rel="alternate" type="application/rss+xml" href="/blog.xml" />
        </head>
        <body><h1>Normal Blog</h1></body>
      </html>`;
    const htmlHFeed = `<!doctype html>
      <html>
        <head><title>Microformats Site</title></head>
        <body>
          <div class="h-feed">
            <h1 class="p-name">Microformats Site</h1>
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="/note-1">Note One</a></h2>
            </article>
          </div>
        </body>
      </html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const requestUrl = String(input);
        if (requestUrl === 'https://real-html.example/') {
          return new Response(htmlWithAlternate, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (requestUrl === 'https://real-html.example/blog.xml') {
          return new Response(
            '<rss version="2.0"><channel><title>Blog RSS</title></channel></rss>',
            { headers: { 'content-type': 'application/rss+xml' } },
          );
        }
        if (requestUrl === 'https://real-hfeed.example/') {
          return new Response(htmlHFeed, {
            headers: { 'content-type': 'text/mf2+html; charset=utf-8' },
          });
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    const { fetchFeed } = await import('./fetcher');

    const alternateResult = await fetchFeed('https://real-html.example/', {
      discover: true,
    });
    expect(alternateResult).toMatchObject({
      success: true,
      format: 'rss',
      subscriptionUrl: 'https://real-html.example/blog.xml',
      title: 'Blog RSS',
    });

    const hfeedResult = await fetchFeed('https://real-hfeed.example/', {
      discover: true,
    });
    expect(hfeedResult).toMatchObject({
      success: true,
      format: 'hfeed',
      subscriptionUrl: 'https://real-hfeed.example/',
      title: 'Microformats Site',
    });
    expect(hfeedResult.items).toHaveLength(1);
    expect(hfeedResult.items[0]?.title).toBe('Note One');
  });

  it.each([
    {
      name: 'non-feed JSON error payload starting with {',
      body: '{"error":"not a feed"}',
    },
    {
      name: 'broken RSS markup',
      body: '<rss version="2.0"><channel><title>Broken',
    },
    {
      name: 'truncated Atom markup',
      body: '<feed xmlns="http://www.w3.org/2005/Atom"><title>Broken',
    },
  ])(
    'falls through to HTML discovery when a text/html response has $name',
    async ({ body }) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) => {
          const requestUrl = String(input);
          if (requestUrl === 'https://fallback-discovery.example/') {
            return new Response(body, {
              headers: { 'content-type': 'text/html; charset=utf-8' },
            });
          }
          if (requestUrl === 'https://fallback-discovery.example/feed') {
            return new Response(
              '<rss version="2.0"><channel><title>Recovered Fallback Feed</title></channel></rss>',
              { headers: { 'content-type': 'application/rss+xml' } },
            );
          }
          return new Response('Not found', { status: 404 });
        }),
      );

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed('https://fallback-discovery.example/', {
        discover: true,
      });

      expect(result).toMatchObject({
        success: true,
        format: 'rss',
        subscriptionUrl: 'https://fallback-discovery.example/feed',
        title: 'Recovered Fallback Feed',
      });
    },
  );

  describe('pagination nextPageUrl extraction', () => {
    it('extracts Atom rel="next" with priority over rel="prev-archive" and resolves relative URLs', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce(
          new Response(
            `<?xml version="1.0" encoding="utf-8"?>
            <feed xmlns="http://www.w3.org/2005/Atom">
              <title>Paged Atom</title>
              <link rel="prev-archive" href="/archive/2024.atom"/>
              <link rel="next" href="?page=2"/>
              <entry><id>1</id><title>Post 1</title><link href="/p1"/></entry>
            </feed>`,
            { headers: { 'content-type': 'application/atom+xml' } },
          ),
        ),
      );

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed('https://example.com/blog/atom.xml');
      expect(result.success).toBe(true);
      expect(result.nextPageUrl).toBe(
        'https://example.com/blog/atom.xml?page=2',
      );
    });

    it('extracts Atom rel="prev-archive" in short and IANA URI forms', async () => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(
            new Response(
              `<?xml version="1.0" encoding="utf-8"?>
              <feed xmlns="http://www.w3.org/2005/Atom">
                <title>Archive Atom Short</title>
                <link rel="prev-archive" href="archive/2024-12.xml"/>
                <entry><id>1</id><title>Post 1</title><link href="/p1"/></entry>
              </feed>`,
              { headers: { 'content-type': 'application/atom+xml' } },
            ),
          )
          .mockResolvedValueOnce(
            new Response(
              `<?xml version="1.0" encoding="utf-8"?>
              <feed xmlns="http://www.w3.org/2005/Atom">
                <title>Archive Atom IANA</title>
                <link rel="http://www.iana.org/assignments/relation/prev-archive" href="https://example.com/archive/2024-11.xml"/>
                <entry><id>2</id><title>Post 2</title><link href="/p2"/></entry>
              </feed>`,
              { headers: { 'content-type': 'application/atom+xml' } },
            ),
          ),
      );

      const { fetchFeed } = await import('./fetcher');
      const shortRes = await fetchFeed('https://example.com/feeds/main.xml');
      expect(shortRes.nextPageUrl).toBe(
        'https://example.com/feeds/archive/2024-12.xml',
      );

      const ianaRes = await fetchFeed('https://example.com/feeds/main.xml');
      expect(ianaRes.nextPageUrl).toBe(
        'https://example.com/archive/2024-11.xml',
      );
    });

    it('extracts RSS channel <atom:link rel="next"> before or after items and ignores item-level links', async () => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(
            new Response(
              `<?xml version="1.0" encoding="utf-8"?>
              <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
                <channel>
                  <title>Paged RSS</title>
                  <atom:link rel="next" href="/rss.xml?page=2"/>
                  <item>
                    <title>Post 1</title>
                    <link>https://example.com/post-1</link>
                    <atom:link rel="next" href="https://example.com/wrong-item-link"/>
                  </item>
                </channel>
              </rss>`,
              { headers: { 'content-type': 'application/rss+xml' } },
            ),
          )
          .mockResolvedValueOnce(
            new Response(
              `<?xml version="1.0" encoding="utf-8"?>
              <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
                <channel>
                  <title>Trailing Link RSS</title>
                  <item>
                    <title>Post 1</title>
                    <link>https://example.com/post-1</link>
                  </item>
                  <atom:link rel="next" href="https://example.com/after-item.xml"/>
                </channel>
              </rss>`,
              { headers: { 'content-type': 'application/rss+xml' } },
            ),
          )
          .mockResolvedValueOnce(
            new Response(
              `<?xml version="1.0" encoding="utf-8"?>
              <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
                <channel>
                  <title>Item-only Next Link RSS</title>
                  <item>
                    <title>Post 1</title>
                    <link>https://example.com/post-1</link>
                    <atom:link rel="next" href="https://example.com/nested-item-next.xml"/>
                  </item>
                </channel>
              </rss>`,
              { headers: { 'content-type': 'application/rss+xml' } },
            ),
          )
          .mockResolvedValueOnce(
            new Response(
              `<?xml version="1.0" encoding="utf-8"?>
              <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
                <channel>
                  <title>Trailing Prev-Archive RSS</title>
                  <item>
                    <title>Post 1</title>
                    <link>https://example.com/post-1</link>
                  </item>
                  <atom:link rel="prev-archive" href="/archive/2024-12.xml"/>
                </channel>
              </rss>`,
              { headers: { 'content-type': 'application/rss+xml' } },
            ),
          )
          .mockResolvedValueOnce(
            new Response(
              `<?xml version="1.0" encoding="utf-8"?>
              <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
                <channel>
                  <title>Leading Prev-Archive With Trailing Next RSS</title>
                  <atom:link rel="prev-archive" href="/archive/2024-12.xml"/>
                  <item>
                    <title>Post 1</title>
                    <link>https://example.com/post-1</link>
                  </item>
                  <atom:link rel="next" href="/rss.xml?page=2"/>
                </channel>
              </rss>`,
              { headers: { 'content-type': 'application/rss+xml' } },
            ),
          ),
      );

      const { fetchFeed } = await import('./fetcher');
      const channelRes = await fetchFeed('https://example.com/rss.xml');
      expect(channelRes.nextPageUrl).toBe('https://example.com/rss.xml?page=2');

      const afterItemRes = await fetchFeed('https://example.com/rss.xml');
      expect(afterItemRes.nextPageUrl).toBe(
        'https://example.com/after-item.xml',
      );

      const nestedItemRes = await fetchFeed('https://example.com/rss.xml');
      expect(nestedItemRes.nextPageUrl).toBeUndefined();

      const trailingPrevArchiveRes = await fetchFeed(
        'https://example.com/rss.xml',
      );
      expect(trailingPrevArchiveRes.nextPageUrl).toBe(
        'https://example.com/archive/2024-12.xml',
      );

      const trailingNextOverPrevArchiveRes = await fetchFeed(
        'https://example.com/rss.xml',
      );
      expect(trailingNextOverPrevArchiveRes.nextPageUrl).toBe(
        'https://example.com/rss.xml?page=2',
      );
    });

    it('extracts JSON Feed 1.1 next_url and resolves relative URLs', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              version: 'https://jsonfeed.org/version/1.1',
              title: 'Paged JSON Feed',
              next_url: '/feed.json?cursor=abc',
              items: [{ id: '1', url: '/post-1', title: 'Post 1' }],
            }),
            { headers: { 'content-type': 'application/feed+json' } },
          ),
        ),
      );

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed('https://example.com/feed.json');
      expect(result.nextPageUrl).toBe(
        'https://example.com/feed.json?cursor=abc',
      );
    });

    it('falls back to HTTP Link header rel="next" and rejects non-HTTP pagination URLs', async () => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(
            new Response(
              '<rss version="2.0"><channel><title>Header Paged</title><item><title>A</title><link>https://example.com/a</link></item></channel></rss>',
              {
                headers: {
                  'content-type': 'application/rss+xml',
                  link: '</archive/2023.xml>; rel="prev-archive", </feed.xml?page=2>; rel="next"',
                },
              },
            ),
          )
          .mockResolvedValueOnce(
            new Response(
              `<?xml version="1.0" encoding="utf-8"?>
              <feed xmlns="http://www.w3.org/2005/Atom">
                <title>Unsafe Links</title>
                <link rel="next" href="javascript:alert(1)"/>
                <link rel="prev-archive" href="ftp://example.com/archive.xml"/>
                <entry><id>1</id><title>Post 1</title><link href="/p1"/></entry>
              </feed>`,
              {
                headers: {
                  'content-type': 'application/atom+xml',
                  link: '<mailto:test@example.com>; rel="next"',
                },
              },
            ),
          ),
      );

      const { fetchFeed } = await import('./fetcher');
      const headerRes = await fetchFeed('https://example.com/feed.xml');
      expect(headerRes.nextPageUrl).toBe('https://example.com/feed.xml?page=2');

      const unsafeRes = await fetchFeed('https://example.com/feed.xml');
      expect(unsafeRes.nextPageUrl).toBeUndefined();
    });
  });

  describe('HTML anchor and parent-subpath feed discovery', () => {
    it('discovers feeds from HTML anchors via explicit type/rel, feed paths, and feed-specific link text when head links are omitted', async () => {
      const html = `<!doctype html>
        <html>
          <head><title>Static Blog</title></head>
          <body>
            <nav>
              <a href="/about">About</a>
              <a href="/blog/how-rss-works">How to build an RSS reader</a>
            </nav>
            <footer>
              <a href="/blog/explicit.xml" type="application/rss+xml">Main Updates</a>
              <a href="/blog/atom.xml">Subscribe</a>
              <a href="/syndicate">RSS Feed</a>
              <a href="/releases" aria-label="JSON Feed">Releases</a>
            </footer>
          </body>
        </html>`;
      const requestedUrls: string[] = [];

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) => {
          const target = String(input);
          requestedUrls.push(target);
          if (target === 'https://static-blog.example/') {
            return new Response(html, {
              headers: { 'content-type': 'text/html; charset=utf-8' },
            });
          }
          if (target === 'https://static-blog.example/blog/explicit.xml') {
            return new Response(
              '<rss version="2.0"><channel><title>Explicit Anchor RSS</title></channel></rss>',
              { headers: { 'content-type': 'application/rss+xml' } },
            );
          }
          if (target === 'https://static-blog.example/blog/atom.xml') {
            return new Response(
              '<feed xmlns="http://www.w3.org/2005/Atom"><title>Path Anchor Atom</title></feed>',
              { headers: { 'content-type': 'application/atom+xml' } },
            );
          }
          if (target === 'https://static-blog.example/syndicate') {
            return new Response(
              '<rss version="2.0"><channel><title>Text Anchor RSS</title></channel></rss>',
              { headers: { 'content-type': 'application/rss+xml' } },
            );
          }
          if (target === 'https://static-blog.example/releases') {
            return Response.json({
              version: 'https://jsonfeed.org/version/1.1',
              title: 'Aria Anchor JSON',
              items: [],
            });
          }
          throw new Error(`Unexpected fetch: ${target}`);
        }),
      );

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed('https://static-blog.example/', {
        discover: true,
      });

      expect(result.success).toBe(true);
      expect(result.subscriptionUrl).toBe(
        'https://static-blog.example/blog/explicit.xml',
      );
      expect(
        result.discoveredFeeds?.map((feed) => ({
          url: feed.url,
          format: feed.format,
        })),
      ).toEqual([
        { url: 'https://static-blog.example/blog/explicit.xml', format: 'rss' },
        { url: 'https://static-blog.example/blog/atom.xml', format: 'atom' },
        { url: 'https://static-blog.example/syndicate', format: 'rss' },
        { url: 'https://static-blog.example/releases', format: 'json' },
      ]);
      expect(requestedUrls).not.toContain('https://static-blog.example/about');
      expect(requestedUrls).not.toContain(
        'https://static-blog.example/blog/how-rss-works',
      );
    });

    it('skips non-HTTP schemes, oEmbed, wp-json, non-feed assets, private SSRF anchors, and duplicate normalized URLs', async () => {
      const html = `<!doctype html>
        <html>
          <head><title>Anchor Filtering</title></head>
          <body>
            <a href="mailto:rss@example.com">RSS</a>
            <a href="javascript:void(0)">RSS Feed</a>
            <a href="#rss">RSS</a>
            <a href="https://anchor-filter.example/">RSS Feed</a>
            <a href="/wp-json/wp/v2/posts" type="application/json">RSS</a>
            <a href="/?rest_route=/wp/v2/posts">RSS Feed</a>
            <a href="/oembed?url=https://anchor-filter.example/" type="application/json+oembed">RSS</a>
            <a href="/sitemap.xml">XML Feed</a>
            <a href="/manifest.json">JSON Feed</a>
            <a href="/about-rss.html">RSS Feed</a>
            <a href="/icons/rss.svg">RSS</a>
            <a href="http://127.0.0.1/private.xml" type="application/rss+xml">Local RSS</a>
            <a href="http://10.0.0.5/internal/feed.xml">Internal Feed</a>
            <a href="/feed.xml">RSS</a>
            <a href="https://anchor-filter.example/feed.xml#footer">Subscribe via RSS</a>
          </body>
        </html>`;
      const requestedUrls: string[] = [];

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) => {
          const target = String(input);
          requestedUrls.push(target);
          if (target === 'https://anchor-filter.example/') {
            return new Response(html, {
              headers: { 'content-type': 'text/html; charset=utf-8' },
            });
          }
          if (target === 'https://anchor-filter.example/feed.xml') {
            return new Response(
              '<rss version="2.0"><channel><title>Filtered Anchor RSS</title></channel></rss>',
              { headers: { 'content-type': 'application/rss+xml' } },
            );
          }
          throw new Error(`Unexpected fetch: ${target}`);
        }),
      );

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed('https://anchor-filter.example/', {
        discover: true,
      });

      expect(result.success).toBe(true);
      expect(result.subscriptionUrl).toBe(
        'https://anchor-filter.example/feed.xml',
      );
      expect(requestedUrls).toEqual([
        'https://anchor-filter.example/',
        'https://anchor-filter.example/feed.xml',
      ]);
    });

    it('caps anchor discovery candidates at 12 and bounds concurrency to 4', async () => {
      const anchors = Array.from({ length: 15 }, (_, idx) => {
        const n = idx + 1;
        return `<a href="/feed-${n}.xml">Feed ${n}</a>`;
      }).join('');
      let inFlight = 0;
      let maxInFlight = 0;
      const requestedUrls: string[] = [];

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) => {
          const target = String(input);
          requestedUrls.push(target);
          if (target === 'https://anchor-cap.example/') {
            return new Response(
              `<!doctype html><html><body>${anchors}</body></html>`,
              { headers: { 'content-type': 'text/html' } },
            );
          }
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 10));
          inFlight -= 1;
          if (target === 'https://anchor-cap.example/feed-12.xml') {
            return new Response(
              '<rss version="2.0"><channel><title>Twelfth Anchor Feed</title></channel></rss>',
              { headers: { 'content-type': 'application/rss+xml' } },
            );
          }
          return new Response('Not Found', { status: 404 });
        }),
      );

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed('https://anchor-cap.example/', {
        discover: true,
      });

      expect(result.success).toBe(true);
      expect(result.subscriptionUrl).toBe(
        'https://anchor-cap.example/feed-12.xml',
      );
      // 1 HTML fetch + at most 12 anchor candidate probes
      expect(requestedUrls).toHaveLength(13);
      expect(requestedUrls).not.toContain(
        'https://anchor-cap.example/feed-13.xml',
      );
      expect(requestedUrls).not.toContain(
        'https://anchor-cap.example/feed-15.xml',
      );
      expect(maxInFlight).toBeLessThanOrEqual(4);
    });

    it('probes parent directory subpaths from closest section up to site origin within the 12-candidate cap', async () => {
      const requestedUrls: string[] = [];
      let inFlight = 0;
      let maxInFlight = 0;

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) => {
          const target = String(input);
          requestedUrls.push(target);
          if (target === 'https://sections.example/blog/2026/post') {
            return new Response(
              '<!doctype html><html><body><article><h1>Post</h1></article></body></html>',
              { headers: { 'content-type': 'text/html; charset=utf-8' } },
            );
          }
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlight -= 1;
          if (target === 'https://sections.example/blog/atom.xml') {
            return new Response(
              '<feed xmlns="http://www.w3.org/2005/Atom"><title>Blog Section Atom</title></feed>',
              { headers: { 'content-type': 'application/atom+xml' } },
            );
          }
          if (target === 'https://sections.example/blog/feed.xml') {
            return new Response(
              '<rss version="2.0"><channel><title>Blog Section RSS</title></channel></rss>',
              { headers: { 'content-type': 'application/rss+xml' } },
            );
          }
          if (target === 'https://sections.example/feed') {
            return new Response(
              '<rss version="2.0"><channel><title>Site Root RSS</title></channel></rss>',
              { headers: { 'content-type': 'application/rss+xml' } },
            );
          }
          return new Response('Not Found', { status: 404 });
        }),
      );

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed(
        'https://sections.example/blog/2026/post',
        {
          discover: true,
        },
      );

      expect(result.success).toBe(true);
      expect(result.subscriptionUrl).toBe(
        'https://sections.example/blog/atom.xml',
      );
      expect(result.discoveredFeeds?.map((feed) => feed.url)).toEqual([
        'https://sections.example/blog/atom.xml',
        'https://sections.example/blog/feed.xml',
        'https://sections.example/feed',
      ]);
      // 1 HTML fetch + 4 probes per subpath + 7 at the origin
      expect(requestedUrls).toHaveLength(16);
      expect(maxInFlight).toBeLessThanOrEqual(4);
      // Closest subpath probes start before parent /blog probes, which precede origin probes
      const firstYearIdx = requestedUrls.indexOf(
        'https://sections.example/blog/2026/feed',
      );
      const firstBlogIdx = requestedUrls.indexOf(
        'https://sections.example/blog/feed',
      );
      const firstOriginIdx = requestedUrls.indexOf(
        'https://sections.example/feed',
      );
      expect(firstYearIdx).toBeGreaterThan(0);
      expect(firstBlogIdx).toBeGreaterThan(firstYearIdx);
      expect(firstOriginIdx).toBeGreaterThan(firstBlogIdx);
    });

    it('preserves head link tag and HTTP Link header priority without scanning anchors or fallback subpaths', async () => {
      const requestedUrls: string[] = [];

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) => {
          const target = String(input);
          requestedUrls.push(target);
          if (target === 'https://advertised.example/blog/2026/post') {
            return new Response(
              `<!doctype html>
              <html>
                <head>
                  <link rel="alternate" type="application/rss+xml" title="Head Feed" href="/head.xml">
                </head>
                <body>
                  <a href="/anchor.xml" type="application/rss+xml">Anchor Feed</a>
                </body>
              </html>`,
              {
                headers: {
                  'content-type': 'text/html',
                  link: '</header.atom>; rel="alternate"; type="application/atom+xml"',
                },
              },
            );
          }
          if (target === 'https://advertised.example/head.xml') {
            return new Response(
              '<rss version="2.0"><channel><title>Head Feed</title></channel></rss>',
              { headers: { 'content-type': 'application/rss+xml' } },
            );
          }
          if (target === 'https://advertised.example/header.atom') {
            return new Response(
              '<feed xmlns="http://www.w3.org/2005/Atom"><title>Header Feed</title></feed>',
              { headers: { 'content-type': 'application/atom+xml' } },
            );
          }
          throw new Error(`Unexpected fetch: ${target}`);
        }),
      );

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed(
        'https://advertised.example/blog/2026/post',
        { discover: true },
      );

      expect(result.success).toBe(true);
      expect(result.discoveredFeeds?.map((feed) => feed.url)).toEqual([
        'https://advertised.example/head.xml',
        'https://advertised.example/header.atom',
      ]);
      expect(requestedUrls).not.toContain(
        'https://advertised.example/anchor.xml',
      );
      expect(requestedUrls).not.toContain(
        'https://advertised.example/blog/feed.xml',
      );
    });

    const rss = (title: string) =>
      new Response(
        `<rss version="2.0"><channel><title>${title}</title></channel></rss>`,
        { headers: { 'content-type': 'application/rss+xml' } },
      );

    async function discover(
      pageUrl: string,
      body: string,
      feeds: readonly string[],
    ) {
      const requestedUrls: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) => {
          const target = String(input);
          requestedUrls.push(target);
          if (target === pageUrl) {
            return new Response(
              `<!doctype html><html><body>${body}</body></html>`,
              {
                headers: { 'content-type': 'text/html' },
              },
            );
          }
          if (feeds.includes(target)) return rss(target);
          return new Response('Not Found', { status: 404 });
        }),
      );
      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed(pageUrl, { discover: true });
      return { result, requestedUrls };
    }

    it('probes a single-segment section without a trailing slash before the root', async () => {
      const { result } = await discover(
        'https://one-segment.example/blog',
        '<h1>Blog</h1>',
        [
          'https://one-segment.example/blog/feed',
          'https://one-segment.example/feed',
        ],
      );

      expect(result.subscriptionUrl).toBe(
        'https://one-segment.example/blog/feed',
      );
    });

    it.each(['/index.xml', '/rss', '/feed.json'])(
      'still probes the root %s fallback from a deep URL',
      async (path) => {
        const feed = `https://deep-root.example${path}`;
        const { result } = await discover(
          'https://deep-root.example/a/b/c/post',
          '<h1>Post</h1>',
          [feed],
        );

        expect(result.subscriptionUrl).toBe(feed);
      },
    );

    it('falls back to conventional paths when every anchor candidate fails', async () => {
      const { result } = await discover(
        'https://dead-anchor.example/',
        '<a href="/guides/setup">How to set up an RSS feed</a>',
        ['https://dead-anchor.example/feed'],
      );

      expect(result.subscriptionUrl).toBe('https://dead-anchor.example/feed');
    });

    it("prefers a conventional same-origin feed over another site's feed link", async () => {
      const { result } = await discover(
        'https://own-site.example/',
        '<a href="https://friend.example/feed.xml">RSS</a>',
        ['https://friend.example/feed.xml', 'https://own-site.example/feed'],
      );

      expect(result.subscriptionUrl).toBe('https://own-site.example/feed');
    });

    it('uses an off-origin feed link when the site has no conventional feed', async () => {
      const { result } = await discover(
        'https://hosted.example/',
        '<a href="https://feeds.host.example/hosted.rss">RSS</a>',
        ['https://feeds.host.example/hosted.rss'],
      );

      expect(result.subscriptionUrl).toBe(
        'https://feeds.host.example/hosted.rss',
      );
    });

    it('stays fast on deeply nested unclosed anchors', async () => {
      const { result } = await discover(
        'https://nested.example/',
        '<div><a href="/x">t   '.repeat(8000),
        ['https://nested.example/feed'],
      );

      expect(result.subscriptionUrl).toBe('https://nested.example/feed');
    }, 3000);

    it('ignores comment feed anchors', async () => {
      const { result, requestedUrls } = await discover(
        'https://comments.example/',
        '<a href="/comments/feed">Comments RSS feed</a>',
        [
          'https://comments.example/comments/feed',
          'https://comments.example/feed',
        ],
      );

      expect(result.subscriptionUrl).toBe('https://comments.example/feed');
      expect(requestedUrls).not.toContain(
        'https://comments.example/comments/feed',
      );
    });

    it('ranks same-origin anchors ahead of off-origin anchors before the 12-candidate cap', async () => {
      const blogroll = Array.from(
        { length: 12 },
        (_, idx) =>
          `<a href="https://friend${idx + 1}.example/feed.xml">Friend ${idx + 1}</a>`,
      ).join('');
      const body = `
        <header><a href="/syndicate">RSS Feed</a></header>
        <aside>${blogroll}</aside>
        <footer><a href="/custom/posts.xml">Subscribe</a></footer>
      `;

      const { result, requestedUrls } = await discover(
        'https://own-blog.example/',
        body,
        [
          'https://friend1.example/feed.xml',
          'https://own-blog.example/syndicate',
          'https://own-blog.example/custom/posts.xml',
        ],
      );

      expect(result.success).toBe(true);
      expect(result.subscriptionUrl).toBe(
        'https://own-blog.example/custom/posts.xml',
      );
      expect(result.discoveredFeeds?.map((feed) => feed.url)).toEqual([
        'https://own-blog.example/custom/posts.xml',
        'https://own-blog.example/syndicate',
      ]);
      expect(requestedUrls).not.toContain('https://friend1.example/feed.xml');
    });

    it('keeps a header same-origin tier-3 anchor when 12+ off-origin tier-2 anchors are present and fills remaining slots up to 12', async () => {
      const blogroll = Array.from(
        { length: 13 },
        (_, idx) =>
          `<a href="https://friend${idx + 1}.example/feed.xml">Friend ${idx + 1}</a>`,
      ).join('');
      const body = `
        <header><a href="/syndicate">RSS Feed</a></header>
        <aside>${blogroll}</aside>
        <footer><a href="/custom/posts.xml">Subscribe</a></footer>
      `;

      // When only the header Tier 3 same-origin anchor resolves, it is still discovered.
      const tier3 = await discover('https://tier3-blog.example/', body, [
        'https://friend1.example/feed.xml',
        'https://tier3-blog.example/syndicate',
      ]);

      expect(tier3.result.success).toBe(true);
      expect(tier3.result.subscriptionUrl).toBe(
        'https://tier3-blog.example/syndicate',
      );
      expect(tier3.requestedUrls).not.toContain(
        'https://friend1.example/feed.xml',
      );

      // When same-origin anchors and conventional fallbacks 404, off-origin anchors
      // still fill the remaining 10 slots (2 same-origin + 10 off-origin = 12 total).
      const fallback = await discover('https://offorigin-fill.example/', body, [
        'https://friend10.example/feed.xml',
        'https://friend11.example/feed.xml',
      ]);

      expect(fallback.result.success).toBe(true);
      expect(fallback.result.subscriptionUrl).toBe(
        'https://friend10.example/feed.xml',
      );
      expect(fallback.requestedUrls).toContain(
        'https://offorigin-fill.example/custom/posts.xml',
      );
      expect(fallback.requestedUrls).toContain(
        'https://offorigin-fill.example/syndicate',
      );
      expect(fallback.requestedUrls).toContain(
        'https://friend10.example/feed.xml',
      );
      expect(fallback.requestedUrls).not.toContain(
        'https://friend11.example/feed.xml',
      );
      expect(fallback.requestedUrls).not.toContain(
        'https://friend13.example/feed.xml',
      );
    });
  });

  describe('discovery proxy retry filtering and deadline aborts', () => {
    it('emits errorCode "timeout" from buildCaughtFetchErrorResult for TimeoutError and AbortError', async () => {
      const { buildCaughtFetchErrorResult } = await import('./fetcher');

      const timeoutErr = new DOMException('Request timed out', 'TimeoutError');
      expect(buildCaughtFetchErrorResult(timeoutErr)).toMatchObject({
        success: false,
        errorCode: 'timeout',
      });

      const abortErr = new DOMException(
        'The operation was aborted',
        'AbortError',
      );
      expect(buildCaughtFetchErrorResult(abortErr)).toMatchObject({
        success: false,
        errorCode: 'timeout',
      });

      const wrappedTimeout = new Error('fetch failed', { cause: timeoutErr });
      expect(buildCaughtFetchErrorResult(wrappedTimeout)).toMatchObject({
        success: false,
        errorCode: 'timeout',
      });
    });

    it('skips fallbackProxyBaseUrl retries for 404, 410, non-block 4xx, and ordinary HTML misses on deep URLs', async () => {
      const html = `<!doctype html>
        <html>
          <head><title>Deep Article</title></head>
          <body><article><p>No feeds advertised here.</p></article></body>
        </html>`;
      const requestedUrls: string[] = [];
      const fetchMock = vi.fn(async (input: string | URL) => {
        const target = String(input);
        requestedUrls.push(target);
        if (target === 'https://deep.example/blog/2026/post') {
          return new Response(html, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (target.endsWith('/feed')) {
          return new Response('Gone', { status: 410 });
        }
        if (target.endsWith('/rss')) {
          return new Response('Method Not Allowed', { status: 405 });
        }
        if (target.endsWith('/rss.xml')) {
          return new Response('<html><body><h1>Not a feed</h1></body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        return new Response('Not Found', { status: 404 });
      });
      vi.stubGlobal('fetch', fetchMock);

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed('https://deep.example/blog/2026/post', {
        discover: true,
        fallbackProxyBaseUrl: 'https://proxy.example.workers.dev',
      });

      expect(result.success).toBe(false);
      expect(result.htmlDiscoveryMiss).toBe(true);
      expect(result.challengeDetected).toBeUndefined();
      expect(
        requestedUrls.filter((u) =>
          u.startsWith('https://proxy.example.workers.dev/'),
        ),
      ).toEqual([]);
      expect(requestedUrls.length).toBe(16);
    });

    it('preserves fallbackProxyBaseUrl retries for 403, 429, 5xx, network errors, timeouts, and bot challenges', async () => {
      const validRss = (title: string) =>
        `<rss version="2.0"><channel><title>${title}</title><item><title>Post</title><link>https://example.com/p</link></item></channel></rss>`;
      const challengeHtml = `<!doctype html>
        <html>
          <head><title>Just a moment...</title></head>
          <body>
            <div id="cf-challenge-running">Checking your browser before accessing example.com.</div>
          </body>
        </html>`;
      const pageHtml = `<!doctype html>
        <html>
          <head>
            <link rel="alternate" type="application/rss+xml" title="F403" href="/f403.xml">
            <link rel="alternate" type="application/rss+xml" title="F429" href="/f429.xml">
            <link rel="alternate" type="application/rss+xml" title="F503" href="/f503.xml">
            <link rel="alternate" type="application/rss+xml" title="FNet" href="/fnet.xml">
            <link rel="alternate" type="application/rss+xml" title="FTimeout" href="/ftimeout.xml">
            <link rel="alternate" type="application/rss+xml" title="FHeaderChallenge" href="/fheader.xml">
            <link rel="alternate" type="application/rss+xml" title="FHtmlChallenge" href="/fhtml.xml">
            <link rel="alternate" type="application/rss+xml" title="F404" href="/f404.xml">
          </head>
        </html>`;

      const proxiedTargets: string[] = [];
      const fetchMock = vi.fn(async (input: string | URL) => {
        const target = String(input);
        if (target === 'https://retry-cases.example/') {
          return new Response(pageHtml, {
            headers: { 'content-type': 'text/html' },
          });
        }
        if (target.startsWith('https://proxy.example.workers.dev/?url=')) {
          const decoded = decodeURIComponent(
            target.slice('https://proxy.example.workers.dev/?url='.length),
          );
          proxiedTargets.push(decoded);
          return new Response(validRss(decoded), {
            headers: { 'content-type': 'application/rss+xml' },
          });
        }
        if (target.endsWith('/f403.xml')) {
          return new Response('Forbidden', { status: 403 });
        }
        if (target.endsWith('/f429.xml')) {
          return new Response('Too Many Requests', { status: 429 });
        }
        if (target.endsWith('/f503.xml')) {
          return new Response('Service Unavailable', { status: 503 });
        }
        if (target.endsWith('/fnet.xml')) {
          throw new TypeError('fetch failed');
        }
        if (target.endsWith('/ftimeout.xml')) {
          throw new DOMException('Request timed out', 'TimeoutError');
        }
        if (target.endsWith('/fheader.xml')) {
          return new Response('<html><body>Blocked</body></html>', {
            status: 200,
            headers: {
              'content-type': 'text/html',
              'cf-mitigated': 'challenge',
            },
          });
        }
        if (target.endsWith('/fhtml.xml')) {
          return new Response(challengeHtml, {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        if (target.endsWith('/f404.xml')) {
          return new Response('Not Found', { status: 404 });
        }
        throw new Error(`Unexpected fetch to ${target}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed('https://retry-cases.example/', {
        discover: true,
        fallbackProxyBaseUrl: 'https://proxy.example.workers.dev',
      });

      expect(result.success).toBe(true);
      expect(proxiedTargets.sort()).toEqual([
        'https://retry-cases.example/f403.xml',
        'https://retry-cases.example/f429.xml',
        'https://retry-cases.example/f503.xml',
        'https://retry-cases.example/fheader.xml',
        'https://retry-cases.example/fhtml.xml',
        'https://retry-cases.example/fnet.xml',
        'https://retry-cases.example/ftimeout.xml',
      ]);
      expect(result.discoveredFeeds).toHaveLength(7);
      expect(
        result.discoveredFeeds?.every(
          (entry) => entry.useProxy && entry.autoEnabledProxy,
        ),
      ).toBe(true);
    });

    it('stops candidate probing and returns errorCode "timeout" when overallDeadline aborts mid-probe', async () => {
      const controller = new AbortController();
      const requestedUrls: string[] = [];
      const html = `<!doctype html>
        <html>
          <head><title>Slow Site</title></head>
          <body>
            <a href="/blog/rss">Blog RSS</a>
            <a href="https://off-origin.example/feed.xml">External Feed</a>
          </body>
        </html>`;

      const fetchMock = vi.fn(async (input: string | URL) => {
        const target = String(input);
        requestedUrls.push(target);
        if (target === 'https://slow-probe.example/') {
          return new Response(html, {
            headers: { 'content-type': 'text/html' },
          });
        }
        if (target === 'https://slow-probe.example/blog/rss') {
          controller.abort();
          throw new DOMException('Aborted', 'AbortError');
        }
        return new Response('Not Found', { status: 404 });
      });
      vi.stubGlobal('fetch', fetchMock);

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed('https://slow-probe.example/', {
        discover: true,
        deadline: controller.signal,
      });

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('timeout');
      expect(result.error).toMatch(/timed out/i);
      expect(result.htmlDiscoveryMiss).toBeUndefined();
      // Subsequent candidate groups (fallback paths and off-origin anchors) were not probed
      expect(requestedUrls).toEqual([
        'https://slow-probe.example/',
        'https://slow-probe.example/blog/rss',
      ]);
    });

    it('returns discovered feeds if a valid candidate succeeded before overallDeadline aborted', async () => {
      const controller = new AbortController();
      const html = `<!doctype html>
        <html>
          <head>
            <link rel="alternate" type="application/rss+xml" title="Fast Feed" href="/fast.xml">
            <link rel="alternate" type="application/rss+xml" title="Slow Feed" href="/slow.xml">
          </head>
        </html>`;
      const fetchMock = vi.fn(async (input: string | URL) => {
        const target = String(input);
        if (target === 'https://partial-timeout.example/') {
          return new Response(html, {
            headers: { 'content-type': 'text/html' },
          });
        }
        if (target === 'https://partial-timeout.example/fast.xml') {
          return new Response(
            '<rss version="2.0"><channel><title>Fast Feed</title><item><title>Hi</title><link>https://partial-timeout.example/1</link></item></channel></rss>',
            { headers: { 'content-type': 'application/rss+xml' } },
          );
        }
        if (target === 'https://partial-timeout.example/slow.xml') {
          controller.abort();
          throw new DOMException('Aborted', 'AbortError');
        }
        throw new Error(`Unexpected fetch to ${target}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed('https://partial-timeout.example/', {
        discover: true,
        deadline: controller.signal,
      });

      expect(result.success).toBe(true);
      expect(result.subscriptionUrl).toBe(
        'https://partial-timeout.example/fast.xml',
      );
      expect(result.discoveredFeeds).toHaveLength(1);
    });

    it('keeps an earlier credential prompt when a later candidate group times out', async () => {
      const controller = new AbortController();
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) => {
          const target = String(input);
          if (target === 'https://auth-timeout.example/') {
            return new Response(
              '<!doctype html><html><body><a href="/private/rss">RSS</a></body></html>',
              { headers: { 'content-type': 'text/html' } },
            );
          }
          if (target === 'https://auth-timeout.example/private/rss') {
            return new Response(null, {
              status: 301,
              headers: { location: 'https://login.example/rss' },
            });
          }
          if (target === 'https://login.example/rss') {
            return new Response('Unauthorized', { status: 401 });
          }
          controller.abort();
          throw new DOMException('Request timed out', 'TimeoutError');
        }),
      );

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed('https://auth-timeout.example/', {
        discover: true,
        authorization: 'Bearer test-token',
        deadline: controller.signal,
      });

      expect(result.errorCode).toBe('timeout');
      expect(result.crossOriginAuthTargetUrl).toBe('https://login.example/rss');
    });

    it('detects a challenge after characters whose lowercase form is longer', async () => {
      // Each 'İ' shifts String#toLowerCase offsets by one, which used to cut the wrong span and
      // drop the challenge prose along with the script.
      const html = `<!doctype html><html><head><title>Bir dakika</title></head><body>
        <p>${'İ'.repeat(200)}</p>
        <script>${'x'.repeat(2000)}</script>
        <p>Checking your browser</p></body></html>`;
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(html, { headers: { 'content-type': 'text/html' } }),
        ),
      );

      const { fetchFeed } = await import('./fetcher');
      const result = await fetchFeed('https://tr.example/', { discover: true });

      expect(result.challengeDetected).toBe(true);
      expect(result.htmlDiscoveryMiss).toBeUndefined();
    });
  });
});
