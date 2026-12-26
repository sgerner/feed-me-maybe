import { DOMParser } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { parseMicroformatsFeed } from './microformats.ts';

function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(
    html,
    'text/html',
  ) as unknown as Document;
}

describe('parseMicroformatsFeed', () => {
  it('parses an explicit h-feed with feed metadata and h-entry items', () => {
    const doc = parseHtml(`<!doctype html>
      <html lang="en-US">
        <head>
          <title>Fallback Page Title</title>
        </head>
        <body>
          <section class="h-feed">
            <h1 class="p-name">Indie Notes</h1>
            <p class="p-summary">Thoughts on the open web</p>
            <a class="u-url" href="/blog/">Home</a>
            <img class="u-photo" src="/assets/logo.png" alt="Logo" />

            <article class="h-entry">
              <h2 class="p-name">
                <a class="u-url" href="/posts/first-post">First Post</a>
              </h2>
              <time class="dt-published" datetime="2026-04-10T12:30:00Z">April 10, 2026</time>
              <time class="dt-updated" datetime="2026-04-11T08:00:00Z">April 11, 2026</time>
              <p class="p-summary">A short teaser for the first post.</p>
              <div class="e-content">
                <p>Read <a href="/docs/spec">the spec</a> and view <img src="images/diagram.png" alt="Diagram" />.</p>
                <script>alert('xss')</script>
              </div>
              <a class="p-category" href="/tags/indieweb">IndieWeb</a>
              <a class="p-category" href="/tags/rss">RSS</a>
              <a class="p-category" href="/tags/indieweb">IndieWeb</a>
              <img class="u-photo" src="/media/cover.jpg" alt="Cover" />
            </article>
          </section>
        </body>
      </html>`);

    const feed = parseMicroformatsFeed(doc, 'https://indie.example/stream');
    expect(feed).not.toBeNull();
    expect(feed).toMatchObject({
      title: 'Indie Notes',
      description: 'Thoughts on the open web',
      link: 'https://indie.example/blog/',
      imageUrl: 'https://indie.example/assets/logo.png',
      language: 'en-US',
      isImplied: false,
    });
    expect(feed!.items).toHaveLength(1);
    expect(feed!.items[0]).toMatchObject({
      guid: 'https://indie.example/posts/first-post',
      url: 'https://indie.example/posts/first-post',
      title: 'First Post',
      summary: 'A short teaser for the first post.',
      imageUrl: 'https://indie.example/media/cover.jpg',
      categories: ['IndieWeb', 'RSS'],
      published: '2026-04-10T12:30:00Z',
      updated: '2026-04-11T08:00:00Z',
    });
    expect(feed!.items[0].publishedAt?.toISOString()).toBe(
      '2026-04-10T12:30:00.000Z',
    );
    expect(feed!.items[0].content).toContain(
      'href="https://indie.example/docs/spec"',
    );
    expect(feed!.items[0].content).toContain(
      'src="https://indie.example/images/diagram.png"',
    );
    expect(feed!.items[0].content).not.toContain('<script');
  });

  it('detects an implied h-feed from top-level h-entry elements and falls back to <title>', () => {
    const doc = parseHtml(`<!doctype html>
      <html>
        <head>
          <title>Minimalist Blog</title>
          <meta name="description" content="Personal journal" />
        </head>
        <body>
          <main>
            <article class="h-entry">
              <h2 class="p-name">Entry One</h2>
              <a class="u-url" href="2026/one.html">Permalink</a>
              <div class="e-content"><p>Hello world</p></div>
            </article>
            <article class="h-entry">
              <h2 class="p-name">Entry Two</h2>
              <a class="u-url" href="2026/two.html">Permalink</a>
              <div class="e-content"><p>Second entry</p></div>
            </article>
          </main>
        </body>
      </html>`);

    const feed = parseMicroformatsFeed(doc, 'https://blog.example/journal/');
    expect(feed).not.toBeNull();
    expect(feed).toMatchObject({
      title: 'Minimalist Blog',
      description: 'Personal journal',
      link: 'https://blog.example/journal/',
      isImplied: true,
    });
    expect(feed!.items).toHaveLength(2);
    expect(feed!.items[0].url).toBe(
      'https://blog.example/journal/2026/one.html',
    );
    expect(feed!.items[1].url).toBe(
      'https://blog.example/journal/2026/two.html',
    );
  });

  it('parses nested h-card authors without leaking h-card properties into the entry', () => {
    const doc = parseHtml(`<!doctype html>
      <html>
        <head><title>Notes</title></head>
        <body>
          <div class="h-feed">
            <div class="p-author h-card">
              <span class="p-name">Default Feed Author</span>
              <img class="u-photo" src="/default-avatar.png" alt="Default" />
            </div>
            <article class="h-entry">
              <a class="u-url" href="/note/1">Note 1</a>
              <div class="p-author h-card">
                <a class="p-name u-url" href="https://alice.example">Alice Smith</a>
                <img class="u-photo" src="/alice.jpg" alt="Alice" />
              </div>
              <div class="e-content"><p>Just a note without p-name</p></div>
            </article>
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="/note/2">Note 2</a></h2>
              <span class="p-author">Bob Jones</span>
            </article>
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="/note/3">Note 3</a></h2>
            </article>
          </div>
        </body>
      </html>`);

    const feed = parseMicroformatsFeed(doc, 'https://notes.example/');
    expect(feed).not.toBeNull();
    expect(feed!.title).toBe('Notes');
    expect(feed!.imageUrl).toBeUndefined();
    expect(feed!.items).toHaveLength(3);

    // Nested h-card p-name and u-photo must NOT leak to entry title or imageUrl
    expect(feed!.items[0].author).toBe('Alice Smith');
    expect(feed!.items[0].title).toBeUndefined();
    expect(feed!.items[0].imageUrl).toBeUndefined();
    expect(feed!.items[0].url).toBe('https://notes.example/note/1');

    // Plain p-author
    expect(feed!.items[1].author).toBe('Bob Jones');

    // Feed-level author fallback
    expect(feed!.items[2].author).toBe('Default Feed Author');
  });

  it('handles dt-published, dt-updated fallback, abbr titles, and value-class-pattern', () => {
    const doc = parseHtml(`<!doctype html>
      <html>
        <head><title>Dates</title></head>
        <body>
          <article class="h-entry">
            <h2 class="p-name"><a class="u-url" href="/p1">Updated Only</a></h2>
            <abbr class="dt-updated" title="2026-03-15T10:00:00Z">Mar 15</abbr>
          </article>
          <article class="h-entry">
            <h2 class="p-name"><a class="u-url" href="/p2">VCP Date</a></h2>
            <span class="dt-published">
              <span class="value">2026-05-01</span>
              <span class="value-title" title="14:45:00Z"></span>
            </span>
          </article>
        </body>
      </html>`);

    const feed = parseMicroformatsFeed(doc, 'https://dates.example/');
    expect(feed).not.toBeNull();
    expect(feed!.items).toHaveLength(2);
    expect(feed!.items[0].published).toBeUndefined();
    expect(feed!.items[0].updated).toBe('2026-03-15T10:00:00Z');
    expect(feed!.items[0].publishedAt?.toISOString()).toBe(
      '2026-03-15T10:00:00.000Z',
    );
    expect(feed!.items[1].publishedAt?.toISOString()).toBe(
      '2026-05-01T14:45:00.000Z',
    );
  });

  it('ignores nested h-entry elements such as replies or reposts', () => {
    const doc = parseHtml(`<!doctype html>
      <html>
        <head><title>Stream</title></head>
        <body>
          <div class="h-feed">
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="/post/1">Parent Post</a></h2>
              <div class="e-content"><p>Main post body</p></div>
              <section class="comments">
                <article class="p-comment h-entry">
                  <h3 class="p-name"><a class="u-url" href="/post/1#comment-1">Nested Reply</a></h3>
                  <div class="e-content"><p>Reply text</p></div>
                </article>
              </section>
            </article>
          </div>
        </body>
      </html>`);

    const feed = parseMicroformatsFeed(doc, 'https://stream.example/');
    expect(feed).not.toBeNull();
    expect(feed!.items).toHaveLength(1);
    expect(feed!.items[0].title).toBe('Parent Post');
    expect(feed!.items[0].url).toBe('https://stream.example/post/1');
  });

  it('resolves relative URLs against <head><base href>', () => {
    const doc = parseHtml(`<!doctype html>
      <html>
        <head>
          <base href="https://cdn.example/sub/" />
          <title>Base Test</title>
        </head>
        <body>
          <article class="h-entry">
            <h2 class="p-name"><a class="u-url" href="entry-1">Entry 1</a></h2>
            <img class="u-photo" src="pic.webp" alt="Pic" />
            <div class="e-content"><p><a href="more.html">More</a></p></div>
          </article>
        </body>
      </html>`);

    const feed = parseMicroformatsFeed(doc, 'https://origin.example/');
    expect(feed).not.toBeNull();
    expect(feed!.items[0].url).toBe('https://cdn.example/sub/entry-1');
    expect(feed!.items[0].imageUrl).toBe('https://cdn.example/sub/pic.webp');
    expect(feed!.items[0].content).toContain(
      'href="https://cdn.example/sub/more.html"',
    );
  });

  it('resolves relative <base href> once against baseUrl and falls back to dt-updated when dt-published is invalid', () => {
    const doc = parseHtml(`<!doctype html>
      <html>
        <head>
          <base href="blog/" />
          <title>Relative Base</title>
        </head>
        <body>
          <div class="h-feed">
            <article class="h-entry">
              <h2 class="p-name"><a class="u-url" href="entry-1">Entry 1</a></h2>
              <time class="dt-published" datetime="invalid-date">Invalid</time>
              <time class="dt-updated" datetime="2026-04-22T18:30:00Z">Apr 22</time>
              <img class="u-photo" src="pic.webp" alt="Pic" />
              <div class="e-content"><p><a href="more.html">More</a></p></div>
            </article>
          </div>
        </body>
      </html>`);

    const feed = parseMicroformatsFeed(doc, 'https://origin.example/');
    expect(feed).not.toBeNull();
    expect(feed!.link).toBe('https://origin.example/blog/');
    expect(feed!.items[0].guid).toBe('https://origin.example/blog/entry-1');
    expect(feed!.items[0].url).toBe('https://origin.example/blog/entry-1');
    expect(feed!.items[0].imageUrl).toBe(
      'https://origin.example/blog/pic.webp',
    );
    expect(feed!.items[0].content).toContain(
      'href="https://origin.example/blog/more.html"',
    );
    expect(feed!.items[0].published).toBe('invalid-date');
    expect(feed!.items[0].updated).toBe('2026-04-22T18:30:00Z');
    expect(feed!.items[0].publishedAt?.toISOString()).toBe(
      '2026-04-22T18:30:00.000Z',
    );
  });

  it('preserves multiple title-only entries that fall back to the same page URL', () => {
    const pageUrl = 'https://title-only.example/journal';
    const doc = parseHtml(`<!doctype html>
      <html>
        <head><title>Title-only Journal</title></head>
        <body>
          <div class="h-feed">
            <article class="h-entry"><h2 class="p-name">First note</h2></article>
            <article class="h-entry"><h2 class="p-name">Second note</h2></article>
          </div>
        </body>
      </html>`);

    const feed = parseMicroformatsFeed(doc, pageUrl);
    expect(feed?.items).toHaveLength(2);
    expect(
      feed?.items.map(({ guid, url, title }) => ({ guid, url, title })),
    ).toEqual([
      { guid: undefined, url: pageUrl, title: 'First note' },
      { guid: undefined, url: pageUrl, title: 'Second note' },
    ]);
  });

  it('rejects empty pages, empty h-feed containers, and h-entries without usable URL or title', () => {
    expect(
      parseMicroformatsFeed(
        parseHtml(
          '<html><head><title>Plain Page</title></head><body><p>Hello</p></body></html>',
        ),
        'https://plain.example/',
      ),
    ).toBeNull();

    expect(
      parseMicroformatsFeed(
        parseHtml(
          '<html><body><div class="h-feed"><h1 class="p-name">Empty Feed</h1></div></body></html>',
        ),
        'https://empty.example/',
      ),
    ).toBeNull();

    expect(
      parseMicroformatsFeed(
        parseHtml(
          '<html><body><article class="h-entry"><div class="e-content"><p>No link or title</p></div></article></body></html>',
        ),
        'https://invalid.example/',
      ),
    ).toBeNull();
  });

  it('parses feed, entry, e-content, and h-card properties inside CSS h-* utility wrappers', () => {
    const doc = parseHtml(`<!doctype html>
      <html>
        <head><title>Fallback Title</title></head>
        <body>
          <section class="h-feed">
            <div class="h-screen">
              <h1 class="p-name">Utility Styled Feed</h1>
              <p class="p-summary">Feed wrapped in Tailwind classes</p>
              <a class="u-url" href="/feed/">Feed Home</a>
              <div class="p-author h-card">
                <span class="h-auto"><span class="p-name">Feed Author</span></span>
              </div>
            </div>

            <article class="h-entry">
              <div class="h-full">
                <h2 class="p-name">
                  <a class="u-url" href="/posts/wrapped">Wrapped Entry</a>
                </h2>
                <div class="h-12">
                  <div class="p-author h-card">
                    <span class="h-auto"><span class="p-name">Ada Lovelace</span></span>
                  </div>
                </div>
                <span class="dt-published">
                  <span class="h-auto"><span class="value">2026-06-01</span></span>
                  <span class="h-12"><span class="value-title" title="09:15:00Z"></span></span>
                </span>
              </div>
              <div class="h-100">
                <div class="e-content"><p>Wrapped body content</p></div>
              </div>
            </article>

            <article class="h-entry">
              <div class="h-12">
                <h2 class="p-name">
                  <a class="u-url" href="/posts/body-wrapper">Body Wrapper Entry</a>
                </h2>
              </div>
              <div class="h-full">
                <div class="e-content"><p>Body inside h-full wrapper</p></div>
              </div>
            </article>
          </section>
        </body>
      </html>`);

    const feed = parseMicroformatsFeed(doc, 'https://utility.example/');
    expect(feed).not.toBeNull();
    expect(feed).toMatchObject({
      title: 'Utility Styled Feed',
      description: 'Feed wrapped in Tailwind classes',
      link: 'https://utility.example/feed/',
      isImplied: false,
    });
    expect(feed!.items).toHaveLength(2);
    expect(feed!.items[0]).toMatchObject({
      title: 'Wrapped Entry',
      url: 'https://utility.example/posts/wrapped',
      author: 'Ada Lovelace',
    });
    expect(feed!.items[0].publishedAt?.toISOString()).toBe(
      '2026-06-01T09:15:00.000Z',
    );
    expect(feed!.items[0].content).toContain('Wrapped body content');

    expect(feed!.items[1]).toMatchObject({
      title: 'Body Wrapper Entry',
      url: 'https://utility.example/posts/body-wrapper',
      author: 'Feed Author',
    });
    expect(feed!.items[1].content).toContain('Body inside h-full wrapper');
  });

  it('keeps nested h-card, h-entry, and h-cite roots isolated even with CSS h-* utility classes', () => {
    const doc = parseHtml(`<!doctype html>
      <html>
        <head><title>Isolation Stream</title></head>
        <body>
          <div class="h-feed">
            <article class="h-entry">
              <div class="p-author h-full h-card">
                <a class="p-name u-url" href="https://author.example">Author Name</a>
                <img class="u-photo" src="/author-avatar.png" alt="Author Avatar" />
              </div>
              <blockquote class="u-in-reply-to h-cite">
                <span class="p-name">Cited Title</span>
                <a class="u-url" href="https://cited.example/original">Cited Link</a>
                <div class="e-content"><p>Cited body</p></div>
              </blockquote>
              <article class="p-comment h-100 h-entry">
                <span class="p-name">Nested Reply Title</span>
                <a class="u-url" href="/posts/parent#reply-1">Reply Link</a>
                <div class="e-content"><p>Nested reply body</p></div>
              </article>
              <div class="h-full">
                <h2 class="p-name">
                  <a class="u-url" href="/posts/parent">Parent Entry</a>
                </h2>
                <div class="e-content"><p>Parent entry body</p></div>
              </div>
            </article>
          </div>
        </body>
      </html>`);

    const feed = parseMicroformatsFeed(doc, 'https://isolation.example/');
    expect(feed).not.toBeNull();
    expect(feed!.items).toHaveLength(1);
    expect(feed!.items[0]).toMatchObject({
      title: 'Parent Entry',
      url: 'https://isolation.example/posts/parent',
      author: 'Author Name',
    });
    expect(feed!.items[0].imageUrl).toBeUndefined();
    expect(feed!.items[0].content).toContain('Parent entry body');
    expect(feed!.items[0].content).not.toContain('Cited body');
    expect(feed!.items[0].content).not.toContain('Nested reply body');
  });
});
