import dns from 'node:dns/promises';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PublisherFetchError,
  extractWithCssSelector,
  fetchArchivedArticle,
  fetchPublisherArticle,
  fetchPublisherArticleDetailed,
  hasRootHtmlBackgroundColor,
  isArchiveSearchPage,
  isArchiveSnapshotPage,
  isCloudflareChallenge,
  isGarbageContent,
  isJinaErrorPayload,
  previewHtmlWithSelectors,
  previewPublisherArticle,
  validateCssSelector,
} from './archive';
import { createTestDb } from './db/test-db';
import { POST as postArticleContent } from '../../routes/api/articles/[id]/content/+server';
import { load as loadArticlePage } from '../../routes/articles/[id]/+page.server';
import { load as loadLoginPage } from '../../routes/login/+page.server';

const linkedomTracker = vi.hoisted(() => ({ parseHtmlCalls: 0 }));

vi.mock('linkedom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('linkedom')>();
  return {
    ...actual,
    parseHTML: (...args: Parameters<typeof actual.parseHTML>) => {
      linkedomTracker.parseHtmlCalls += 1;
      return actual.parseHTML(...args);
    },
  };
});

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi
      .fn()
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
  },
}));

describe('archive fetching safety and challenge detection', () => {
  beforeEach(() => {
    linkedomTracker.parseHtmlCalls = 0;
    vi.spyOn(dns, 'lookup').mockImplementation(async (hostname: string) => {
      if (hostname.includes('private') || hostname.includes('127.0.0.1')) {
        return [{ address: '127.0.0.1', family: 4 }] as never;
      }
      return [{ address: '93.184.216.34', family: 4 }] as never;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not send private article URLs to archive services', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchArchivedArticle(
      'http://169.254.169.254/latest/meta-data',
      'metadata',
    );

    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects Cloudflare challenge pages in fetchPublisherArticle', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        '<html><head><title>Just a moment...</title></head><body><article><p>Verify you are a human by completing the action below. Ray ID: 123456</p></article></body></html>',
        {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchPublisherArticle('https://93.184.216.34/story');
    expect(result).toBeNull();
  });

  it('preserves https:// when building r.jina.ai URLs and rejects Jina Warning error payloads', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.startsWith('https://r.jina.ai/')) {
        return new Response(
          'Title: Access Denied\nURL Source: https://93.184.216.34/story\nWarning: Target URL returned error 403: Forbidden\nMarkdown Content:\nAccess denied',
          {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          },
        );
      }
      return new Response('Not found', {
        status: 404,
        headers: { 'content-type': 'text/html' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchArchivedArticle(
      'https://93.184.216.34/story',
      'Story Title',
    );

    expect(result).toBeNull();
    expect(requestedUrls).toContain(
      'https://r.jina.ai/https://93.184.216.34/story',
    );
    expect(requestedUrls).not.toContain(
      'https://r.jina.ai/http://93.184.216.34/story',
    );
  });

  it('bounds mirror concurrency to 4 and snapshot concurrency to 3 across at most 5 snapshots', async () => {
    vi.useFakeTimers();
    try {
      let inFlightMirrors = 0;
      let maxInFlightMirrors = 0;
      let inFlightSnapshots = 0;
      let maxInFlightSnapshots = 0;
      const requestedUrls: string[] = [];

      const searchHtmlWithSevenSnapshots = `<html style="background-color:#FFFAE1"><body>
        <a href="https://archive.is/snap1">1</a>
        <a href="https://archive.is/snap2">2</a>
        <a href="https://archive.is/snap3">3</a>
        <a href="https://archive.is/snap4">4</a>
        <a href="https://archive.is/snap5">5</a>
        <a href="https://archive.is/snap6">6</a>
        <a href="https://archive.is/snap7">7</a>
      </body></html>`;

      const fetchMock = vi.fn(
        (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          requestedUrls.push(url);

          const isMirrorRequest = url.startsWith('https://archive.');
          const isSnapshotRequest = /^https:\/\/archive\.is\/snap\d+$/.test(
            url,
          );
          const isMirrorSearchRequest = isMirrorRequest && !isSnapshotRequest;

          if (isMirrorSearchRequest) {
            inFlightMirrors += 1;
            maxInFlightMirrors = Math.max(maxInFlightMirrors, inFlightMirrors);
          }
          if (isSnapshotRequest) {
            inFlightSnapshots += 1;
            maxInFlightSnapshots = Math.max(
              maxInFlightSnapshots,
              inFlightSnapshots,
            );
          }

          return new Promise<Response>((resolve, reject) => {
            const finish = () => {
              if (isMirrorSearchRequest) inFlightMirrors -= 1;
              if (isSnapshotRequest) inFlightSnapshots -= 1;
            };
            const timer = setTimeout(() => {
              finish();
              if (url === 'https://archive.is/https://93.184.216.34/story') {
                resolve(
                  new Response(searchHtmlWithSevenSnapshots, {
                    status: 200,
                    headers: { 'content-type': 'text/html; charset=utf-8' },
                  }),
                );
                return;
              }
              resolve(
                new Response('Not found', {
                  status: 404,
                  headers: { 'content-type': 'text/html; charset=utf-8' },
                }),
              );
            }, 50);

            init?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                finish();
                reject(
                  init.signal?.reason ??
                    new DOMException('Aborted', 'AbortError'),
                );
              },
              { once: true },
            );
          });
        },
      );
      vi.stubGlobal('fetch', fetchMock);

      const pending = fetchArchivedArticle(
        'https://93.184.216.34/story',
        'Bounded Story',
      );
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result).toBeNull();
      expect(maxInFlightMirrors).toBe(4);
      expect(maxInFlightSnapshots).toBe(3);
      expect(
        requestedUrls.filter((u) => u.startsWith('https://archive.is/snap')),
      ).toEqual([
        'https://archive.is/snap1',
        'https://archive.is/snap2',
        'https://archive.is/snap3',
        'https://archive.is/snap4',
        'https://archive.is/snap5',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels stalled peer mirrors and sibling snapshots on the first valid snapshot', async () => {
    vi.useFakeTimers();
    try {
      const requestedUrls: string[] = [];
      const abortedUrls: string[] = [];

      const validSnapshotHtml = `<!doctype html>
        <html style="background-color:#EEEEEE">
          <head><title>Recovered Archive Post</title></head>
          <body>
            <article>
              <h1>Recovered Archive Post</h1>
              <p>First substantial archived paragraph providing complete journalistic context so Readability extracts clean prose.</p>
              <p>Second substantial archived paragraph continuing the article body with detailed technical observations.</p>
              <p>Third substantial archived paragraph concluding the story without triggering any garbage heuristics.</p>
            </article>
          </body>
        </html>`;

      const archiveVnSearchHtml = `<html style="background-color:#FFFAE1"><body>
        <a href="https://archive.vn/snap1">1</a>
        <a href="https://archive.vn/snap2">2</a>
        <a href="https://archive.vn/snap3">3</a>
        <a href="https://archive.vn/snap4">4</a>
        <a href="https://archive.vn/snap5">5</a>
      </body></html>`;

      const fetchMock = vi.fn(
        (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          requestedUrls.push(url);

          return new Promise<Response>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(timer);
              abortedUrls.push(url);
              reject(
                init?.signal?.reason ??
                  new DOMException('Aborted', 'AbortError'),
              );
            };

            const delay =
              url === 'https://archive.vn/https://93.184.216.34/story'
                ? 20
                : url === 'https://archive.vn/snap2'
                  ? 30
                  : 60_000;

            const timer = setTimeout(() => {
              init?.signal?.removeEventListener('abort', onAbort);
              if (url === 'https://archive.vn/https://93.184.216.34/story') {
                resolve(
                  new Response(archiveVnSearchHtml, {
                    status: 200,
                    headers: { 'content-type': 'text/html; charset=utf-8' },
                  }),
                );
                return;
              }
              if (url === 'https://archive.vn/snap2') {
                resolve(
                  new Response(validSnapshotHtml, {
                    status: 200,
                    headers: { 'content-type': 'text/html; charset=utf-8' },
                  }),
                );
                return;
              }
              resolve(
                new Response('Not found', {
                  status: 404,
                  headers: { 'content-type': 'text/html; charset=utf-8' },
                }),
              );
            }, delay);

            init?.signal?.addEventListener('abort', onAbort, { once: true });
          });
        },
      );
      vi.stubGlobal('fetch', fetchMock);

      const pending = fetchArchivedArticle(
        'https://93.184.216.34/story',
        'Fallback Title',
      );
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result?.archiveUrl).toBe('https://archive.vn/snap2');
      expect(result?.content).toContain('First substantial archived paragraph');
      expect(abortedUrls).toEqual(
        expect.arrayContaining([
          'https://archive.is/https://93.184.216.34/story',
          'https://archive.today/https://93.184.216.34/story',
          'https://archive.ph/https://93.184.216.34/story',
          'https://archive.vn/snap1',
          'https://archive.vn/snap3',
        ]),
      );
      expect(requestedUrls).not.toContain('https://archive.vn/snap4');
      expect(requestedUrls).not.toContain('https://archive.vn/snap5');
      expect(requestedUrls).not.toContain(
        'https://archive.md/https://93.184.216.34/story',
      );
      expect(requestedUrls).not.toContain(
        'https://r.jina.ai/https://93.184.216.34/story',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps probing peer mirrors after an empty preferred search and falls back to Jina when peers stall', async () => {
    vi.useFakeTimers();
    try {
      const challengeHtml =
        '<html><head><title>Just a moment...</title></head><body>Verify you are a human. Ray ID: 123456</body></html>';
      const emptySearchHtml =
        '<html style="background-color:#FFFAE1"><body><div>No results found</div></body></html>';
      const jinaSuccessBody =
        'Title: Jina Fallback Title\nMarkdown Content:\nParagraph one extracted cleanly through Jina reader fallback.\n\nParagraph two with additional verified article prose.';

      // 1. An empty preferred result does not cancel peers. Stalled peers reach the deadline before Jina.
      {
        const requestedUrls: string[] = [];
        vi.stubGlobal(
          'fetch',
          vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            requestedUrls.push(url);
            return new Promise<Response>((resolve, reject) => {
              const onAbort = () => {
                clearTimeout(timer);
                reject(
                  init?.signal?.reason ??
                    new DOMException('Aborted', 'AbortError'),
                );
              };
              const delay =
                url === 'https://archive.is/https://93.184.216.34/empty'
                  ? 10
                  : url.startsWith('https://r.jina.ai/')
                    ? 10
                    : 60_000;
              const timer = setTimeout(() => {
                init?.signal?.removeEventListener('abort', onAbort);
                if (url.startsWith('https://r.jina.ai/')) {
                  resolve(
                    new Response(jinaSuccessBody, {
                      status: 200,
                      headers: { 'content-type': 'text/plain; charset=utf-8' },
                    }),
                  );
                  return;
                }
                resolve(
                  new Response(emptySearchHtml, {
                    status: 200,
                    headers: { 'content-type': 'text/html; charset=utf-8' },
                  }),
                );
              }, delay);
              init?.signal?.addEventListener('abort', onAbort, { once: true });
            });
          }),
        );

        const pending = fetchArchivedArticle(
          'https://93.184.216.34/empty',
          'Empty Search',
        );
        await vi.runAllTimersAsync();
        const result = await pending;

        expect(result?.archiveUrl).toBe(
          'https://r.jina.ai/https://93.184.216.34/empty',
        );
        expect(requestedUrls).toContain(
          'https://archive.today/https://93.184.216.34/empty',
        );
        expect(requestedUrls).toContain(
          'https://archive.md/https://93.184.216.34/empty',
        );
      }

      // 2. Snapshot challenge cancels sibling snapshots on that mirror, and second challenge aborts remaining mirrors
      {
        const requestedUrls: string[] = [];
        const abortedUrls: string[] = [];
        const searchHtml = `<html style="background-color:#FFFAE1"><body>
          <a href="https://archive.is/chlg1">1</a>
          <a href="https://archive.is/chlg2">2</a>
          <a href="https://archive.is/chlg3">3</a>
          <a href="https://archive.is/chlg4">4</a>
          <a href="https://archive.is/chlg5">5</a>
        </body></html>`;

        vi.stubGlobal(
          'fetch',
          vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            requestedUrls.push(url);
            return new Promise<Response>((resolve, reject) => {
              const onAbort = () => {
                clearTimeout(timer);
                abortedUrls.push(url);
                reject(
                  init?.signal?.reason ??
                    new DOMException('Aborted', 'AbortError'),
                );
              };
              const delay =
                url === 'https://archive.is/https://93.184.216.34/challenged'
                  ? 10
                  : url === 'https://archive.is/chlg1'
                    ? 15
                    : url ===
                        'https://archive.today/https://93.184.216.34/challenged'
                      ? 40
                      : url.startsWith('https://r.jina.ai/')
                        ? 10
                        : 60_000;
              const timer = setTimeout(() => {
                init?.signal?.removeEventListener('abort', onAbort);
                if (
                  url === 'https://archive.is/https://93.184.216.34/challenged'
                ) {
                  resolve(
                    new Response(searchHtml, {
                      status: 200,
                      headers: { 'content-type': 'text/html; charset=utf-8' },
                    }),
                  );
                  return;
                }
                if (url.startsWith('https://r.jina.ai/')) {
                  resolve(
                    new Response(jinaSuccessBody, {
                      status: 200,
                      headers: { 'content-type': 'text/plain; charset=utf-8' },
                    }),
                  );
                  return;
                }
                resolve(
                  new Response(challengeHtml, {
                    status: 200,
                    headers: { 'content-type': 'text/html; charset=utf-8' },
                  }),
                );
              }, delay);
              init?.signal?.addEventListener('abort', onAbort, { once: true });
            });
          }),
        );

        const pending = fetchArchivedArticle(
          'https://93.184.216.34/challenged',
          'Challenged Story',
        );
        await vi.runAllTimersAsync();
        const result = await pending;

        expect(result?.archiveUrl).toBe(
          'https://r.jina.ai/https://93.184.216.34/challenged',
        );
        expect(abortedUrls).toEqual(
          expect.arrayContaining([
            'https://archive.is/chlg2',
            'https://archive.is/chlg3',
            'https://archive.ph/https://93.184.216.34/challenged',
            'https://archive.vn/https://93.184.216.34/challenged',
          ]),
        );
        expect(requestedUrls).not.toContain('https://archive.is/chlg4');
        expect(requestedUrls).not.toContain('https://archive.is/chlg5');
        expect(requestedUrls).not.toContain(
          'https://archive.fo/https://93.184.216.34/challenged',
        );
      }

      // 3. Single challenge does not abort a healthy sibling mirror
      {
        const singleChallengeSnapshot = `<!doctype html>
          <html style="background-color:#EEEEEE">
            <head><title>Healthy Sibling</title></head>
            <body>
              <article>
                <h1>Healthy Sibling</h1>
                <p>Substantial archived paragraph one from healthy mirror after one sibling challenged.</p>
                <p>Substantial archived paragraph two with complete editorial detail and structure.</p>
                <p>Substantial archived paragraph three finishing the article cleanly.</p>
              </article>
            </body>
          </html>`;

        vi.stubGlobal(
          'fetch',
          vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            return new Promise<Response>((resolve, reject) => {
              const onAbort = () => {
                clearTimeout(timer);
                reject(
                  init?.signal?.reason ??
                    new DOMException('Aborted', 'AbortError'),
                );
              };
              const delay =
                url === 'https://archive.is/https://93.184.216.34/one-chl'
                  ? 10
                  : url ===
                      'https://archive.today/https://93.184.216.34/one-chl'
                    ? 30
                    : 60_000;
              const timer = setTimeout(() => {
                init?.signal?.removeEventListener('abort', onAbort);
                if (
                  url === 'https://archive.is/https://93.184.216.34/one-chl'
                ) {
                  resolve(
                    new Response(challengeHtml, {
                      status: 200,
                      headers: { 'content-type': 'text/html; charset=utf-8' },
                    }),
                  );
                  return;
                }
                resolve(
                  new Response(singleChallengeSnapshot, {
                    status: 200,
                    headers: { 'content-type': 'text/html; charset=utf-8' },
                  }),
                );
              }, delay);
              init?.signal?.addEventListener('abort', onAbort, { once: true });
            });
          }),
        );

        const pending = fetchArchivedArticle(
          'https://93.184.216.34/one-chl',
          'Single Challenge',
        );
        await vi.runAllTimersAsync();
        const result = await pending;

        expect(result?.archiveUrl).toBe(
          'https://archive.today/https://93.184.216.34/one-chl',
        );
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns a peer mirror snapshot when the preferred mirror reports an empty search', async () => {
    vi.useFakeTimers();
    try {
      const requestedUrls: string[] = [];
      const abortedUrls: string[] = [];
      const emptySearchHtml =
        '<html style="background-color:#FFFAE1"><body><div>No results found</div></body></html>';
      const validSnapshotHtml = `<!doctype html>
        <html style="background-color:#EEEEEE">
          <head><title>Peer Archive Post</title></head>
          <body>
            <article>
              <h1>Peer Archive Post</h1>
              <p>First substantial paragraph from the peer archive mirror with enough context for clean extraction.</p>
              <p>Second substantial paragraph provides the additional narrative detail needed for article recovery.</p>
              <p>Third substantial paragraph concludes the archived story and verifies that the snapshot is usable.</p>
            </article>
          </body>
        </html>`;

      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          requestedUrls.push(url);

          return new Promise<Response>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(timer);
              abortedUrls.push(url);
              reject(
                init?.signal?.reason ??
                  new DOMException('Aborted', 'AbortError'),
              );
            };
            const delay =
              url === 'https://archive.is/https://93.184.216.34/empty-preferred'
                ? 10
                : url ===
                    'https://archive.today/https://93.184.216.34/empty-preferred'
                  ? 20
                  : 60_000;
            const timer = setTimeout(() => {
              init?.signal?.removeEventListener('abort', onAbort);
              if (
                url ===
                'https://archive.is/https://93.184.216.34/empty-preferred'
              ) {
                resolve(
                  new Response(emptySearchHtml, {
                    status: 200,
                    headers: { 'content-type': 'text/html; charset=utf-8' },
                  }),
                );
                return;
              }
              if (
                url ===
                'https://archive.today/https://93.184.216.34/empty-preferred'
              ) {
                resolve(
                  new Response(validSnapshotHtml, {
                    status: 200,
                    headers: { 'content-type': 'text/html; charset=utf-8' },
                  }),
                );
                return;
              }
              resolve(new Response('Not found', { status: 404 }));
            }, delay);
            init?.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }),
      );

      const pending = fetchArchivedArticle(
        'https://93.184.216.34/empty-preferred',
        'Fallback Title',
      );
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result?.archiveUrl).toBe(
        'https://archive.today/https://93.184.216.34/empty-preferred',
      );
      expect(result?.content).toContain(
        'First substantial paragraph from the peer archive mirror',
      );
      expect(requestedUrls).toContain(
        'https://archive.today/https://93.184.216.34/empty-preferred',
      );
      expect(abortedUrls).not.toContain(
        'https://archive.today/https://93.184.216.34/empty-preferred',
      );
      expect(requestedUrls).not.toContain(
        'https://r.jina.ai/https://93.184.216.34/empty-preferred',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives tryJinaAi an independent 5,000 ms timeout after mirrors hit the 6,000 ms deadline', async () => {
    vi.useFakeTimers();
    try {
      const timeoutBudgets: number[] = [];
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        timeoutBudgets.push(ms);
        const controller = new AbortController();
        setTimeout(
          () =>
            controller.abort(
              new DOMException(
                'The operation was aborted due to timeout',
                'TimeoutError',
              ),
            ),
          ms,
        );
        return controller.signal;
      });

      let jinaSignalAbortedAtStart: boolean | undefined;
      let jinaStartedAt = -1;
      const startTime = Date.now();

      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          return new Promise<Response>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout>;
            const onAbort = () => {
              clearTimeout(timer);
              reject(
                init?.signal?.reason ??
                  new DOMException('Aborted', 'AbortError'),
              );
            };

            if (url.startsWith('https://r.jina.ai/')) {
              jinaStartedAt = Date.now() - startTime;
              jinaSignalAbortedAtStart = init?.signal?.aborted;
              timer = setTimeout(() => {
                init?.signal?.removeEventListener('abort', onAbort);
                resolve(
                  new Response(
                    'Title: Recovered via Jina\nMarkdown Content:\nParagraph one recovered via independent Jina timeout budget after mirror deadline.\n\nParagraph two with complete article text and context.',
                    {
                      status: 200,
                      headers: { 'content-type': 'text/plain; charset=utf-8' },
                    },
                  ),
                );
              }, 3_500);
              init?.signal?.addEventListener('abort', onAbort, { once: true });
              return;
            }

            // All archive mirrors stall past the 6,000 ms mirror deadline
            timer = setTimeout(() => {
              init?.signal?.removeEventListener('abort', onAbort);
              resolve(new Response('Too late', { status: 200 }));
            }, 60_000);
            init?.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }),
      );

      let resolvedElapsed = 0;
      const pending = fetchArchivedArticle(
        'https://93.184.216.34/stalled',
        'Stalled Mirrors Story',
      ).then((res) => {
        resolvedElapsed = Date.now() - startTime;
        return res;
      });

      await vi.runAllTimersAsync();
      const result = await pending;

      expect(jinaStartedAt).toBe(6_000);
      expect(jinaSignalAbortedAtStart).toBe(false);
      expect(timeoutBudgets).toContain(6_000);
      expect(timeoutBudgets).toContain(5_000);
      expect(resolvedElapsed).toBe(9_500);
      expect(result?.archiveUrl).toBe(
        'https://r.jina.ai/https://93.184.216.34/stalled',
      );
      expect(result?.title).toBe('Recovered via Jina');
      expect(result?.content).toContain(
        'Paragraph one recovered via independent Jina timeout budget',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes cssSelector into publisher extraction fallback in fetchArchivedArticle', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('archive.org/wayback/available')) {
        return Response.json({ archived_snapshots: {} });
      }
      if (
        /archive\.(?:today|is|ph|md|vn|fo|li)|web\.archive\.org|r\.jina\.ai/i.test(
          url,
        )
      ) {
        return new Response('unavailable', { status: 404 });
      }
      return new Response(
        `<!doctype html><html><head><title>Selector Fallback Story</title></head><body>
          <article><p>${'Boilerplate generic article text that should be ignored when custom selector matches. '.repeat(6)}</p></article>
          <div class="custom-article-body"><p>${'Targeted selector body recovered during direct publisher fallback in archive mode. '.repeat(4)}</p></div>
        </body></html>`,
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      );
    });

    const result = await fetchArchivedArticle(
      'https://93.184.216.34/selector-fallback',
      'Selector Fallback Story',
      undefined,
      '.custom-article-body',
    );
    expect(result).not.toBeNull();
    expect(result?.content).toContain(
      'Targeted selector body recovered during direct publisher fallback',
    );
    expect(result?.content).not.toContain(
      'Boilerplate generic article text that should be ignored',
    );
  });

  it('detects challenge and error wrappers accurately', () => {
    expect(
      isCloudflareChallenge(
        '<html><body>Just a moment... Enable JavaScript and cookies to continue</body></html>',
      ),
    ).toBe(true);
    expect(
      isJinaErrorPayload(
        'Title: Story\nWarning: Target URL returned error 403: Forbidden\nMarkdown Content:\nBlocked',
      ),
    ).toBe(true);
    expect(
      isJinaErrorPayload(
        'Title: Story\r\nwarning:   Target URL returned error 451\r\nMarkdown Content:\r\nUnavailable',
      ),
    ).toBe(true);
    expect(
      isJinaErrorPayload(
        'Title: Story\r\nWarning: Cached snapshot\r\nWARNING:\tUpstream 502 Bad Gateway\r\nMarkdown Content:\r\nBody',
      ),
    ).toBe(true);
    expect(
      isJinaErrorPayload(
        'Title: HTTP Guide\r\nWarning:   \r\nMarkdown Content:\r\nStatus 404, 403 forbidden, and 500 errors are explained below.',
      ),
    ).toBe(false);
    expect(
      isJinaErrorPayload(
        'Title: HTTP Guide\nWarning: Rendered from cached copy (5000 words, port 4040)\nMarkdown Content:\nStatus 404, 429, and 503 responses in normal prose.',
      ),
    ).toBe(false);

    const jinaPayload = [
      'Title: Large Archive Check',
      'URL Source: https://93.184.216.34/large',
      'Markdown Content:',
      'This archived article body has enough normal prose to exceed the short feed summary.',
      '',
      'Warning:' + ' '.repeat(16_000) + 'inert',
    ].join('\n');
    expect(isJinaErrorPayload(jinaPayload)).toBe(false);

    expect(
      isGarbageContent(
        '<p>Target URL returned error 404: Page not found on this server</p>',
      ),
    ).toBe(true);
  });

  it('scans space-padded Jina Warning lines in linear time during GET /articles/[id]?mode=archive without stalling GET /login', async () => {
    const jinaPayload = [
      'Title: Large Archive Check',
      'URL Source: https://93.184.216.34/large',
      'Markdown Content:',
      'This archived article body has enough normal prose to exceed the short feed summary.',
      '',
      'Warning:' + ' '.repeat(16_000) + 'inert',
    ].join('\n');
    const headerPaddedPayload = [
      'Title: Header Padded Archive Check',
      'URL Source: https://93.184.216.34/header-padded',
      'Warning:' + ' '.repeat(32_000) + 'inert',
      'Markdown Content:',
      'This archived article body has enough normal prose to exceed the short feed summary.',
    ].join('\r\n');
    const millionSpacePayload =
      'Title: Megabyte Check\nWarning:' +
      ' '.repeat(1_000_000) +
      'inert\nMarkdown Content:\nBody';

    const scanStart = performance.now();
    expect(isJinaErrorPayload(jinaPayload)).toBe(false);
    expect(isJinaErrorPayload(headerPaddedPayload)).toBe(false);
    expect(isJinaErrorPayload(millionSpacePayload)).toBe(false);
    expect(
      isJinaErrorPayload(
        'Warning:' + ' '.repeat(64_000) + 'Access Denied\r\nBody',
      ),
    ).toBe(true);
    const scanElapsedMs = performance.now() - scanStart;
    expect(scanElapsedMs).toBeLessThan(100);

    const testDb = createTestDb('feed-me-maybe-jina-warning-linear-');
    try {
      const { getDb } = await import('./db/index');
      const db = getDb();
      const now = Date.now();

      db.prepare(
        'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run(
        'feed-jina-linear',
        'https://93.184.216.34/rss',
        'Jina Linear Feed',
        now,
        now,
      );

      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)`,
      ).run(
        'art-jina-header',
        'feed-jina-linear',
        'https://93.184.216.34/header-padded',
        'Short Header Title',
        'Short summary.',
        now,
        now,
        now,
      );

      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)`,
      ).run(
        'art-jina-large',
        'feed-jina-linear',
        'https://93.184.216.34/large',
        'Short Feed Title',
        'Short summary.',
        now,
        now,
        now,
      );

      let scheduledLoginElapsedMs = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url === 'https://r.jina.ai/https://93.184.216.34/header-padded') {
            const loginTickStart = performance.now();
            setImmediate(() => {
              scheduledLoginElapsedMs = performance.now() - loginTickStart;
            });
            return new Response(headerPaddedPayload, {
              status: 200,
              headers: { 'content-type': 'text/plain; charset=utf-8' },
            });
          }
          if (url === 'https://r.jina.ai/https://93.184.216.34/large') {
            return new Response(jinaPayload, {
              status: 200,
              headers: { 'content-type': 'text/plain; charset=utf-8' },
            });
          }
          return new Response('Not found', {
            status: 404,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }),
      );

      const headerRouteStart = performance.now();
      const [headerPageData, headerLoginData] = await Promise.all([
        loadArticlePage({
          locals: { sessionId: 'sess-jina-linear' },
          params: { id: 'art-jina-header' },
          url: new URL(
            'http://localhost/articles/art-jina-header?mode=archive',
          ),
        } as unknown as Parameters<typeof loadArticlePage>[0]),
        loadLoginPage({
          cookies: { get: () => undefined },
          url: new URL('http://localhost/login'),
        } as unknown as Parameters<typeof loadLoginPage>[0]),
      ]);
      const headerRouteElapsedMs = performance.now() - headerRouteStart;

      const headerLoaded = headerPageData as {
        article: Record<string, unknown>;
        archiveFailed: boolean;
      };
      expect(headerLoaded.archiveFailed).toBe(false);
      expect(headerLoaded.article.archive_title).toBe(
        'Header Padded Archive Check',
      );
      expect(headerLoaded.article.title).toBe('Short Header Title');
      expect(headerLoginData).toEqual({ returnTo: '/' });
      expect(scheduledLoginElapsedMs).toBeLessThan(100);
      expect(headerRouteElapsedMs).toBeLessThan(200);

      const loginStart = performance.now();
      const loginPromise = Promise.resolve(
        loadLoginPage({
          cookies: { get: () => undefined },
          url: new URL('http://localhost/login'),
        } as unknown as Parameters<typeof loadLoginPage>[0]),
      ).then((data) => ({
        data,
        elapsedMs: performance.now() - loginStart,
      }));

      const routeStart = performance.now();
      const [archivePageData, loginOutcome] = await Promise.all([
        loadArticlePage({
          locals: { sessionId: 'sess-jina-linear' },
          params: { id: 'art-jina-large' },
          url: new URL('http://localhost/articles/art-jina-large?mode=archive'),
        } as unknown as Parameters<typeof loadArticlePage>[0]),
        loginPromise,
      ]);
      const routeElapsedMs = performance.now() - routeStart;

      const loaded = archivePageData as {
        article: Record<string, unknown>;
        archiveFailed: boolean;
      };
      expect(loaded.archiveFailed).toBe(false);
      expect(loaded.article.archive_url).toBe(
        'https://r.jina.ai/https://93.184.216.34/large',
      );
      expect(loaded.article.archive_title).toBe('Large Archive Check');
      expect(loaded.article.title).toBe('Short Feed Title');
      expect(String(loaded.article.archive_content)).toContain(
        'This archived article body has enough normal prose to exceed the short feed summary.',
      );
      expect(loginOutcome.data).toEqual({ returnTo: '/' });
      expect(loginOutcome.elapsedMs).toBeLessThan(50);
      expect(routeElapsedMs).toBeLessThan(1_000);
    } finally {
      testDb.cleanup();
    }
  });

  it('inspects only the root <html> background-color style across quote, CSS, comment, and unclosed-tag edge cases', async () => {
    // Snapshot #EEEEEE and search #FFFAE1 detection with double and single quotes, comments, and extra CSS properties
    const snapshotHtml = `\uFEFF
      <!-- archive header comment -->
      <!DOCTYPE html>
      <!-- second comment -->
      <HTML lang="en" data-prev='style="background-color:#000000"' style='margin: 0; font-family: "Georgia; Times"; BACKGROUND-COLOR: #eeeeee !important; color: #222'>
        <head><title>Archived Story</title></head>
        <body>
          <div id="HEADER">Archived via mirror (cloudflare edge ray id 9999)</div>
          <article>
            <h1>Archived Story</h1>
            <p>Full archived article body preserved inside the snapshot container with enough prose for Readability extraction.</p>
          </article>
        </body>
      </html>`;
    expect(isArchiveSnapshotPage(snapshotHtml)).toBe(true);
    expect(isArchiveSearchPage(snapshotHtml)).toBe(false);
    expect(isCloudflareChallenge(snapshotHtml)).toBe(false);

    const searchHtml = `<!-- search results -->
      <!doctype html>
      <html style="padding: 4px; background-color : #fffae1 ; color: #000">
        <body><a href="https://archive.is/AbCd12">Snapshot link</a></body>
      </html>`;
    expect(isArchiveSearchPage(searchHtml)).toBe(true);
    expect(isArchiveSnapshotPage(searchHtml)).toBe(false);

    // End-to-end archive search (#FFFAE1) -> snapshot (#EEEEEE) flow
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://archive.is/https://93.184.216.34/archived-story') {
        return new Response(searchHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (url === 'https://archive.is/AbCd12') {
        return new Response(snapshotHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('Not found', {
        status: 404,
        headers: { 'content-type': 'text/html' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const archived = await fetchArchivedArticle(
      'https://93.184.216.34/archived-story',
      'Fallback Title',
    );
    expect(archived?.archiveUrl).toBe('https://archive.is/AbCd12');
    expect(archived?.content).toContain(
      'Full archived article body preserved inside the snapshot container',
    );

    // Rejects inner <html> tags so challenge detection cannot be bypassed in body
    const spoofedInnerHtml =
      '<html><body><html style="background-color:#EEEEEE"></html>Just a moment... Verify you are a human</body></html>';
    expect(isArchiveSnapshotPage(spoofedInnerHtml)).toBe(false);
    expect(isCloudflareChallenge(spoofedInnerHtml)).toBe(true);

    // Rejects unclosed <html tags, unclosed quotes before >, oversized >4096-char opening tags, and partial hex prefixes
    expect(
      isArchiveSnapshotPage('<html style="background-color:#EEEEEE"'),
    ).toBe(false);
    expect(
      isArchiveSnapshotPage(
        '<html title="unclosed><body style="background-color:#EEEEEE"></body></html>',
      ),
    ).toBe(false);
    expect(
      isArchiveSnapshotPage(
        `<html data-pad="${'a'.repeat(4100)}" style="background-color:#EEEEEE"></html>`,
      ),
    ).toBe(false);
    expect(
      hasRootHtmlBackgroundColor(
        '<html style="background-color:#EEEEEE00"></html>',
        '#EEEEEE',
      ),
    ).toBe(false);
    expect(
      hasRootHtmlBackgroundColor(
        '<!-- unclosed comment <html style="background-color:#EEEEEE">',
        '#EEEEEE',
      ),
    ).toBe(false);
    expect(
      hasRootHtmlBackgroundColor(
        '<!DOCTYPE html [ <!ENTITY cmp "a > b"> ]><html data-cmp="2 > 1" style="background-color:#EEEEEE"></html>',
        '#EEEEEE',
      ),
    ).toBe(true);
    expect(
      hasRootHtmlBackgroundColor(
        '<html style="background-color:#EEEEEE" title="unclosed><body></body></html>',
        '#EEEEEE',
      ),
    ).toBe(false);
    expect(
      hasRootHtmlBackgroundColor(
        '<html style="background-color:#EEEEEE" style="color:red"></html>',
        '#EEEEEE',
      ),
    ).toBe(true);
    expect(
      hasRootHtmlBackgroundColor(
        '<html style="color:red" style="background-color:#EEEEEE"></html>',
        '#EEEEEE',
      ),
    ).toBe(false);
    const unclosedDoctypeChallenge =
      '<!DOCTYPE html [ <!ENTITY cmp "a > b"> <html style="background-color:#EEEEEE"></html>Just a moment... Verify you are a human';
    expect(
      hasRootHtmlBackgroundColor(unclosedDoctypeChallenge, '#EEEEEE'),
    ).toBe(false);
    expect(isCloudflareChallenge(unclosedDoctypeChallenge)).toBe(true);
  });

  it('completes root style checks and POST /api/articles/[id]/content in linear time on repeated unclosed <html tokens without stalling GET /login', async () => {
    const smallHtml = `<!doctype html><html><body><script type="text/plain">${'<html '.repeat(4000)}</script><article><p>MARKER_SMALL_OK</p></article></body></html>`;
    const largeHtml = `<!doctype html><html><body><script type="text/plain">${'<html '.repeat(16000)}</script><article><p>MARKER_LARGE_OK</p></article></body></html>`;
    const unclosedRootHtml = '<html '.repeat(16000);

    const challengeStart = performance.now();
    expect(isCloudflareChallenge(smallHtml)).toBe(false);
    expect(isCloudflareChallenge(largeHtml)).toBe(false);
    expect(isCloudflareChallenge(unclosedRootHtml)).toBe(false);
    expect(isArchiveSnapshotPage(largeHtml)).toBe(false);
    expect(isArchiveSearchPage(largeHtml)).toBe(false);
    const challengeElapsedMs = performance.now() - challengeStart;
    expect(challengeElapsedMs).toBeLessThan(50);

    const testDb = createTestDb('feed-me-maybe-archive-linear-');
    try {
      const { getDb } = await import('./db/index');
      const db = getDb();
      const now = Date.now();

      db.prepare(
        'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run(
        'feed-linear',
        'https://93.184.216.34/rss',
        'Linear Feed',
        now,
        now,
      );

      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, '', '', ?, ?, ?)`,
      ).run(
        'art-small',
        'feed-linear',
        'https://93.184.216.34/small',
        'Small Story',
        now,
        now,
        now,
      );
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, '', '', ?, ?, ?)`,
      ).run(
        'art-large',
        'feed-linear',
        'https://93.184.216.34/large',
        'Large Story',
        now,
        now,
        now,
      );

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          const body = url.endsWith('/small') ? smallHtml : largeHtml;
          return new Response(body, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }),
      );

      const smallRes = await postArticleContent({
        locals: { sessionId: 'sess-linear' },
        params: { id: 'art-small' },
      } as Parameters<typeof postArticleContent>[0]);
      expect(smallRes.status).toBe(200);
      const smallJson = (await smallRes.json()) as { content: string };
      expect(smallJson.content).toContain('MARKER_SMALL_OK');

      const routeStart = performance.now();
      const [largeRes, loginData] = await Promise.all([
        postArticleContent({
          locals: { sessionId: 'sess-linear' },
          params: { id: 'art-large' },
        } as Parameters<typeof postArticleContent>[0]),
        loadLoginPage({
          cookies: { get: () => undefined },
          url: new URL('http://localhost/login'),
        } as unknown as Parameters<typeof loadLoginPage>[0]),
      ]);
      const routeElapsedMs = performance.now() - routeStart;

      expect(largeRes.status).toBe(200);
      const largeJson = (await largeRes.json()) as { content: string };
      expect(largeJson.content).toContain('MARKER_LARGE_OK');
      expect(loginData).toEqual({ returnTo: '/' });
      expect(routeElapsedMs).toBeLessThan(50);
    } finally {
      testDb.cleanup();
    }
  });

  it('validates CSS selector syntax accurately', () => {
    expect(validateCssSelector('  ')).toEqual({ valid: true, normalized: '' });
    expect(
      validateCssSelector(
        '  article  .post-body ,  [itemprop="articleBody"] > p:not(.ad) ',
      ),
    ).toEqual({
      valid: true,
      normalized: 'article .post-body , [itemprop="articleBody"] > p:not(.ad)',
    });
    expect(validateCssSelector('article:has(> .lead)')).toEqual({
      valid: true,
      normalized: 'article:has(> .lead)',
    });
    expect(
      validateCssSelector(
        `a[data-label="hello, \\"world\\" [1] (2)"], div:not([title='it\\'s (ok), [yes]'])`,
      ),
    ).toEqual({
      valid: true,
      normalized: `a[data-label="hello, \\"world\\" [1] (2)"], div:not([title='it\\'s (ok), [yes]'])`,
    });
    expect(
      validateCssSelector(' .beiträge , .übersicht > .--custom#--main-entry '),
    ).toEqual({
      valid: true,
      normalized: '.beiträge , .übersicht > .--custom#--main-entry',
    });

    for (const invalid of [
      'div[',
      'div >',
      '> p',
      'div,,p',
      ',div',
      'div,',
      '.123',
      '#123',
      'a[href=]',
      'div:not()',
      'div:nth-child(abc)',
      'div$foo',
      'body { color: red }',
      'a[title="escaped\\"]',
      'div:not([title="unclosed\\"])',
      'a[data-x=foo\\]',
      '.bad\u009fident',
      '.bad\u00a1ident',
    ]) {
      expect(validateCssSelector(invalid).valid).toBe(false);
    }
  });

  it('uses HTML title fallback for archive snapshots while keeping fallbackTitle on direct publisher Readability extraction', async () => {
    const richBody = `
      <article>
        <p>First long analytical paragraph detailing distributed consensus trade-offs across geographically replicated clusters and storage engines.</p>
        <p>Second long analytical paragraph explaining quorum leases, clock skew bounds, and deterministic state machine replay during failover.</p>
        <p>Third long analytical paragraph summarizing benchmark latency percentiles and operational lessons from production deployments.</p>
      </article>`;

    // Snapshot page where Readability has no document title falls back to extractTitleFromHtml
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('https://archive.is/')) {
          return new Response(
            `<html style="background-color:#EEEEEE"><head></head><body><svg><title>Snapshot Extracted Title</title></svg>${richBody}</body></html>`,
            {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            },
          );
        }
        return new Response('Not found', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        });
      }),
    );

    const snapshotResult = await fetchArchivedArticle(
      'https://93.184.216.34/snapshot-story',
      'Caller Fallback Title',
    );
    expect(snapshotResult?.title).toBe('Snapshot Extracted Title');
    expect(snapshotResult?.content).toContain(
      'distributed consensus trade-offs',
    );

    // Direct publisher fallback keeps readability.title || fallbackTitle when Readability title is empty
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === 'https://93.184.216.34/direct-story') {
          return new Response(
            `<html><head></head><body><svg><title>Inline Diagram Label</title></svg>${richBody}</body></html>`,
            {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            },
          );
        }
        return new Response('Not found', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        });
      }),
    );

    const directResult = await fetchArchivedArticle(
      'https://93.184.216.34/direct-story',
      'Caller Fallback Title',
    );
    expect(directResult?.title).toBe('Caller Fallback Title');
    expect(directResult?.content).toContain('distributed consensus trade-offs');
  });

  it('evaluates CSS selector rules before Readability and falls back to Readability when selector misses', async () => {
    const nonStandardHtml = `<!doctype html>
      <html>
        <head><title>Custom Layout Post</title></head>
        <body>
          <article>
            <h1>Custom Layout Post</h1>
            <p>Readability default paragraph one containing substantial article prose so Readability recognizes the main article container when custom selectors miss.</p>
            <p>Readability default paragraph two continuing the main narrative with enough sentences, punctuation, and structure to outscore auxiliary custom containers.</p>
            <p>Readability default paragraph three concluding the primary article section with additional editorial detail for fallback verification.</p>
          </article>
          <aside class="custom-story-shell" data-story="1">
            <div class="custom-story-body">
              <p>Custom CSS selector extracted paragraph one with detailed technical explanation.</p>
              <p><a href="/docs/guide">Relative guide link</a> and second paragraph from custom container.</p>
            </div>
          </aside>
        </body>
      </html>`;

    // Deduplicates overlapping nested matches when both outer and inner match
    const direct = extractWithCssSelector(
      nonStandardHtml,
      'https://93.184.216.34/posts/1',
      '.custom-story-shell, .custom-story-body',
    );
    expect(direct?.content).toContain(
      'Custom CSS selector extracted paragraph one',
    );
    expect(direct?.content).toContain('https://93.184.216.34/docs/guide');
    expect(
      direct?.content.match(/Custom CSS selector extracted paragraph one/g),
    ).toHaveLength(1);

    const fetchMock = vi.fn(
      async () =>
        new Response(nonStandardHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const withMatchingSelector = await fetchPublisherArticle(
      'https://93.184.216.34/posts/1',
      undefined,
      '.custom-story-body',
    );
    expect(withMatchingSelector?.content).toContain(
      'Custom CSS selector extracted paragraph one',
    );
    expect(withMatchingSelector?.content).not.toContain(
      'Readability default paragraph',
    );

    // Falls back to Readability without refetching when CSS selector misses
    const withMissingSelector = await fetchPublisherArticle(
      'https://93.184.216.34/posts/1',
      undefined,
      '.non-existent-container',
    );
    expect(withMissingSelector?.content).toContain(
      'Readability default paragraph',
    );

    // Blocks SSRF private publisher URLs even when CSS selector is configured
    fetchMock.mockClear();
    const ssrfBlocked = await fetchPublisherArticle(
      'http://127.0.0.1:8080/internal',
      undefined,
      '.custom-story-body',
    );
    expect(ssrfBlocked).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('strips remove_selector nodes before normalization in both CSS selector and Readability modes and reports preview match counts', async () => {
    const clutteredHtml = `<!doctype html>
      <html>
        <head><title>Cluttered Tech Post</title></head>
        <body>
          <article class="post-root">
            <h1>Cluttered Tech Post</h1>
            <p>First clean editorial paragraph describing the kernel subsystem design and trade-offs in full detail.</p>
            <div class="newsletter-cta" data-widget="promo">
              <p>Subscribe to our daily newsletter for exclusive insider updates and sponsor messages!</p>
            </div>
            <p>Second clean editorial paragraph walking through benchmark methodology, memory footprint, and latency results.</p>
            <aside id="related-links">
              <p>Read next: 10 unrelated clickbait stories you should not index.</p>
            </aside>
            <p>Third clean editorial paragraph summarizing the rollout lessons and operational recommendations.</p>
          </article>
        </body>
      </html>`;

    // 1. Direct CSS selector extraction strips remove_selector before sanitization strips classes
    linkedomTracker.parseHtmlCalls = 0;
    const cssCleaned = extractWithCssSelector(
      clutteredHtml,
      'https://93.184.216.34/cluttered',
      'article.post-root',
      '.newsletter-cta, #related-links',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(cssCleaned?.content).toContain('First clean editorial paragraph');
    expect(cssCleaned?.content).toContain('Second clean editorial paragraph');
    expect(cssCleaned?.content).not.toContain(
      'Subscribe to our daily newsletter',
    );
    expect(cssCleaned?.content).not.toContain('unrelated clickbait stories');

    const fetchMock = vi.fn(
      async () =>
        new Response(clutteredHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    // 2. Readability mode (no cssSelector) ALSO strips remove_selector before Readability parses DOM in a single parse
    linkedomTracker.parseHtmlCalls = 0;
    const readabilityCleaned = await fetchPublisherArticle(
      'https://93.184.216.34/cluttered',
      undefined,
      undefined,
      '[data-widget="promo"], #related-links',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(readabilityCleaned?.content).toContain(
      'First clean editorial paragraph',
    );
    expect(readabilityCleaned?.content).not.toContain(
      'Subscribe to our daily newsletter',
    );
    expect(readabilityCleaned?.content).not.toContain(
      'unrelated clickbait stories',
    );

    // 3. previewPublisherArticle returns match counts, plainTextLength, mode, fallback info, and blocks SSRF in a single parse
    linkedomTracker.parseHtmlCalls = 0;
    const previewCss = await previewPublisherArticle(
      'https://93.184.216.34/cluttered',
      {
        cssSelector: 'article.post-root',
        removeSelector: '.newsletter-cta, #related-links',
      },
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(previewCss).not.toBeNull();
    expect(previewCss?.mode).toBe('selector');
    expect(previewCss?.usedFallback).toBe(false);
    expect(previewCss?.selectorMatches).toBe(1);
    expect(previewCss?.removedMatches).toBe(2);
    expect(previewCss?.matchCounts).toEqual({ selector: 1, removed: 2 });
    expect(previewCss?.plainTextLength).toBeGreaterThan(150);
    expect(previewCss?.content).not.toContain('newsletter');

    linkedomTracker.parseHtmlCalls = 0;
    const previewFallback = await previewPublisherArticle(
      'https://93.184.216.34/cluttered',
      {
        cssSelector: '.missing-body',
        removeSelector: '.newsletter-cta, #related-links',
      },
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(previewFallback?.mode).toBe('readability');
    expect(previewFallback?.usedFallback).toBe(true);
    expect(previewFallback?.selectorMatches).toBe(0);
    expect(previewFallback?.removedMatches).toBe(2);
    expect(previewFallback?.content).not.toContain('newsletter');

    fetchMock.mockClear();
    const previewPrivate = await previewPublisherArticle(
      'http://127.0.0.1/private-post',
      {
        cssSelector: 'article',
        removeSelector: '.newsletter-cta',
      },
    );
    expect(previewPrivate).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns retry metadata for HTTP 408/425/429/5xx, timeouts, and DNS errors while returning null for permanent 4xx and SSRF errors', async () => {
    const before = Date.now();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const target = String(input);
      if (target.endsWith('/429')) {
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'content-type': 'text/html', 'retry-after': '45' },
        });
      }
      if (target.endsWith('/503')) {
        return new Response('Service Unavailable', {
          status: 503,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (target.endsWith('/408')) {
        return new Response('Request Timeout', {
          status: 408,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (target.endsWith('/425')) {
        return new Response('Too Early', {
          status: 425,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (target.endsWith('/404')) {
        return new Response('Not Found', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (target.endsWith('/410')) {
        return new Response('Gone', {
          status: 410,
          headers: { 'content-type': 'text/html' },
        });
      }
      throw new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError',
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const rateLimited = await fetchPublisherArticle(
      'https://93.184.216.34/429',
    );
    expect(rateLimited).toMatchObject({
      content: '',
      retryable: true,
      httpStatus: 429,
    });
    expect(rateLimited?.retryAt).toBeGreaterThanOrEqual(before + 44_000);

    expect(
      await fetchPublisherArticle('https://93.184.216.34/503'),
    ).toMatchObject({ retryable: true, httpStatus: 503 });
    expect(
      await fetchPublisherArticle('https://93.184.216.34/408'),
    ).toMatchObject({ retryable: true, httpStatus: 408 });
    expect(
      await fetchPublisherArticle('https://93.184.216.34/425'),
    ).toMatchObject({ retryable: true, httpStatus: 425 });
    expect(
      await fetchPublisherArticle('https://93.184.216.34/timeout'),
    ).toMatchObject({ retryable: true });

    // DNS lookup failure is transient and retryable
    vi.spyOn(dns, 'lookup').mockRejectedValueOnce(new Error('EAI_AGAIN'));
    expect(
      await fetchPublisherArticle('https://transient-dns.example.com/post'),
    ).toMatchObject({ retryable: true });

    // Permanent failures return null
    expect(await fetchPublisherArticle('https://93.184.216.34/404')).toBeNull();
    expect(await fetchPublisherArticle('https://93.184.216.34/410')).toBeNull();
    expect(
      await fetchPublisherArticle('http://private.example.com/secret'),
    ).toBeNull();
  });

  it('rewrites same-article #fragment links to local #user-content-* anchors in publisher and archive extraction', async () => {
    const publisherUrl = 'https://93.184.216.34/essays/deep-dive';
    const essayHtml = `<!doctype html>
      <html style="background-color:#EEEEEE">
        <head><title>Deep Dive Essay</title></head>
        <body>
          <article>
            <h1>Deep Dive Essay</h1>
            <p>Long editorial lead paragraph providing enough prose for Readability extraction. See <sup id="fnref2"><a href="/essays/deep-dive#fn2">[2]</a></sup> and <a href="https://93.184.216.34/essays/deep-dive#fn3">[3]</a> and <a href="#fn1">[1]</a>.</p>
            <p>Cross-page references such as <a href="/essays/other-story#fn2">other post</a>, <a href="/essays/deep-dive?page=2#fn2">page two</a>, and <a href="https://external.example.org/essays/deep-dive#fn2">external site</a> remain external links.</p>
            <ol>
              <li id="fn1">First note.</li>
              <li id="fn2">Second note <a href="https://93.184.216.34/essays/deep-dive#fnref2">↩</a></li>
              <li id="fn3">Third note.</li>
            </ol>
          </article>
        </body>
      </html>`;

    const cssExtracted = extractWithCssSelector(
      essayHtml,
      publisherUrl,
      'article',
    );
    expect(cssExtracted?.content).toContain(
      '<a href="#user-content-fn2">[2]</a>',
    );
    expect(cssExtracted?.content).toContain(
      '<a href="#user-content-fn3">[3]</a>',
    );
    expect(cssExtracted?.content).toContain(
      '<a href="#user-content-fn1">[1]</a>',
    );
    expect(cssExtracted?.content).toContain(
      '<a href="#user-content-fnref2">↩</a>',
    );
    expect(cssExtracted?.content).toContain('<li id="user-content-fn2">');
    expect(cssExtracted?.content).not.toContain(
      'href="https://93.184.216.34/essays/deep-dive#fn2"',
    );
    expect(cssExtracted?.content).toContain(
      '<a href="https://93.184.216.34/essays/other-story#fn2" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">other post</a>',
    );
    expect(cssExtracted?.content).toContain(
      '<a href="https://93.184.216.34/essays/deep-dive?page=2#fn2" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">page two</a>',
    );
    expect(cssExtracted?.content).toContain(
      '<a href="https://external.example.org/essays/deep-dive#fn2" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">external site</a>',
    );

    const snapshotHtml = essayHtml.replace(
      '/essays/deep-dive#fn2',
      '/AbCdEf#fn2',
    );
    const searchHtml =
      '<!doctype html><html style="background-color:#FFFAE1"><body><a href="https://archive.is/AbCdEf">Snapshot</a></body></html>';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://archive.is/AbCdEf') {
        return new Response(snapshotHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (url.startsWith('https://archive.is/')) {
        return new Response(searchHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (url.startsWith('https://archive.')) {
        return new Response('Not found', {
          status: 404,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response(essayHtml, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const published = await fetchPublisherArticle(publisherUrl);
    expect(published?.content).toContain('<a href="#user-content-fn2">[2]</a>');
    expect(published?.content).toContain('<a href="#user-content-fn3">[3]</a>');

    const archived = await fetchArchivedArticle(
      publisherUrl,
      'Deep Dive Essay',
    );
    expect(archived?.content).toContain('<a href="#user-content-fn2">[2]</a>');
    expect(archived?.content).toContain('<a href="#user-content-fn3">[3]</a>');
  });

  it('reuses cached probe document in validateCssSelector without reparsing HTML', () => {
    linkedomTracker.parseHtmlCalls = 0;

    expect(
      validateCssSelector('main > article.story, section:has(> h2)'),
    ).toEqual({
      valid: true,
      normalized: 'main > article.story, section:has(> h2)',
    });
    expect(validateCssSelector('div:nth-child(abc)')).toEqual({
      valid: false,
      error: 'Invalid CSS selector syntax',
    });
    expect(validateCssSelector('a'.repeat(501)).valid).toBe(false);
    expect(validateCssSelector('article\u0000p').valid).toBe(false);

    expect(linkedomTracker.parseHtmlCalls).toBe(0);
  });

  it('deduplicates nested CSS matches in one parse, strips title tags, resolves relative URLs, and preserves code literals', () => {
    const html = `<!doctype html>
      <html>
        <head><title>Release <b>Notes</b> &amp; Guide</title></head>
        <body>
          <div class="story-shell">
            <section class="story-section">
              <div class="story-leaf">
                <p>Nested paragraph content kept once with <a href="../docs/api">API docs</a> and <img src="/media/chart.png" alt="Chart">.</p>
                <pre><code>const snippet = '&lt;a href="/literal/path"&gt;Keep relative literal&lt;/a&gt;';</code></pre>
              </div>
            </section>
          </div>
          <aside class="story-callout">
            <p>Sibling callout block preserved in document order.</p>
          </aside>
        </body>
      </html>`;

    linkedomTracker.parseHtmlCalls = 0;
    expect(
      extractWithCssSelector(
        html,
        'https://93.184.216.34/blog/v2/post',
        'div[',
      ),
    ).toBeNull();
    expect(linkedomTracker.parseHtmlCalls).toBe(0);

    linkedomTracker.parseHtmlCalls = 0;
    expect(
      extractWithCssSelector(
        html,
        'https://93.184.216.34/blog/v2/post',
        'div:nth-child(abc)',
      ),
    ).toBeNull();
    expect(linkedomTracker.parseHtmlCalls).toBe(1);

    linkedomTracker.parseHtmlCalls = 0;
    const extracted = extractWithCssSelector(
      html,
      'https://93.184.216.34/blog/v2/post',
      '.story-shell, .story-section, .story-leaf, .story-callout',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(extracted?.title).toBe('Release  Notes  & Guide');
    expect(
      extracted?.content.match(/Nested paragraph content kept once/g),
    ).toHaveLength(1);
    expect(extracted?.content).toContain(
      'href="https://93.184.216.34/blog/docs/api"',
    );
    expect(extracted?.content).toContain(
      'src="https://93.184.216.34/media/chart.png"',
    );
    expect(extracted?.content).toContain(
      '&lt;a href="/literal/path"&gt;Keep relative literal&lt;/a&gt;',
    );
    expect(extracted?.content.indexOf('Nested paragraph content')).toBeLessThan(
      extracted?.content.indexOf('Sibling callout block') ?? -1,
    );
  });

  it('parses publisher HTML once across CSS extraction, Readability fallback, and og:image lookup', async () => {
    const publisherHtml = `<!doctype html>
      <html>
        <head>
          <meta property="og:title" content="OG Headline &amp; Analysis">
          <meta name="OG:IMAGE" content="/assets/og-banner.webp">
          <title>Fallback Window Title</title>
        </head>
        <body>
          <article>
            <h1>Fallback Window Title</h1>
            <p>Primary Readability paragraph one with comprehensive narrative prose so Readability scores this article body reliably during fallback extraction.</p>
            <p>Primary Readability paragraph two with <a href="related/deep-dive">relative article link</a> and enough sentences to exceed content thresholds.</p>
            <p>Primary Readability paragraph three wrapping up the main story body with additional context and analysis.</p>
          </article>
          <section class="custom-body">
            <p>Custom selector body with <a href="/guides/setup">relative setup link</a> and detailed explanation.</p>
          </section>
        </body>
      </html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(publisherHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );

    // 1. CSS selector hit: parses HTML once and resolves og:title + relative og:image
    linkedomTracker.parseHtmlCalls = 0;
    const selectorHit = await fetchPublisherArticle(
      'https://93.184.216.34/articles/2026/perf',
      undefined,
      '.custom-body',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(selectorHit?.title).toBe('OG Headline & Analysis');
    expect(selectorHit?.imageUrl).toBe(
      'https://93.184.216.34/assets/og-banner.webp',
    );
    expect(selectorHit?.content).toContain(
      'href="https://93.184.216.34/guides/setup"',
    );

    // 2. CSS selector miss -> Readability fallback: still parses HTML only once and retains og:image
    linkedomTracker.parseHtmlCalls = 0;
    const fallbackHit = await fetchPublisherArticle(
      'https://93.184.216.34/articles/2026/perf',
      undefined,
      '.missing-selector',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(fallbackHit?.title).toBe('OG Headline & Analysis');
    expect(fallbackHit?.imageUrl).toBe(
      'https://93.184.216.34/assets/og-banner.webp',
    );
    expect(fallbackHit?.content).toContain('Primary Readability paragraph one');
    expect(fallbackHit?.content).toContain(
      'href="https://93.184.216.34/articles/2026/related/deep-dive"',
    );

    // 3. Rejects non-http(s) og:image URLs while preserving single-parse Readability extraction
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            publisherHtml.replace(
              '/assets/og-banner.webp',
              'javascript:alert(1)',
            ),
            {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            },
          ),
      ),
    );
    linkedomTracker.parseHtmlCalls = 0;
    const unsafeImageResult = await fetchPublisherArticle(
      'https://93.184.216.34/articles/2026/perf',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(unsafeImageResult?.imageUrl).toBeUndefined();
    expect(unsafeImageResult?.content).toContain(
      'Primary Readability paragraph one',
    );

    // 4. Preserves empty Readability title on direct publisher HTML without grabbing inline <svg><title>
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            `<!doctype html><html><head></head><body><svg><title>Inline Diagram Label</title></svg><article><p>Primary Readability paragraph one with comprehensive narrative prose so Readability scores this article body reliably during fallback extraction.</p><p>Primary Readability paragraph two with additional sentences to exceed content thresholds.</p><p>Primary Readability paragraph three wrapping up the main story body with additional context and analysis.</p></article></body></html>`,
            {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            },
          ),
      ),
    );
    linkedomTracker.parseHtmlCalls = 0;
    const untitledPublisherResult = await fetchPublisherArticle(
      'https://93.184.216.34/articles/2026/untitled',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(untitledPublisherResult?.title).toBe('');
    expect(untitledPublisherResult?.content).toContain(
      'Primary Readability paragraph one',
    );
  });

  it('selects the longest closed <article> or <main> fallback block and strips HTML comments', async () => {
    const snapshotHtml = `<!doctype html>
      <html style="background-color:#EEEEEE">
        <head>
          <!-- <title>Commented Out Title</title> -->
          <title>Fallback &amp; Snapshot Title</title>
        </head>
        <body>
          <div aria-hidden="true">
            <!-- <article><p>${'Commented article padding '.repeat(30)}</p></article> -->
            <articles><p>Non-matching tag prefix should be ignored.</p></articles>
            <article class="short-card"><p>Short note.</p></article>
            <main id="primary">
              <p>Brief main block that is longer than short-card and closes cleanly.</p>
            </main>
          </div>
        </body>
      </html>`;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://archive.is/')) {
        return new Response(snapshotHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('Not found', {
        status: 404,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    linkedomTracker.parseHtmlCalls = 0;
    const archived = await fetchArchivedArticle(
      'https://93.184.216.34/short-post',
      'Default Fallback Title',
    );

    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(archived).not.toBeNull();
    expect(archived?.content).not.toContain('readability-page-1');
    expect(archived?.title).toBe('Fallback & Snapshot Title');
    expect(archived?.content).toContain(
      'Brief main block that is longer than short-card and closes cleanly.',
    );
    expect(archived?.content).not.toContain('Short note.');
    expect(archived?.content).not.toContain('Non-matching tag prefix');
    expect(archived?.content).not.toContain('Commented article padding');

    const longerArticleHtml = `<!doctype html>
      <html style="background-color:#EEEEEE">
        <head><title>İstanbul Article Wins</title></head>
        <body>
          <div aria-hidden="true">
            <p>İstanbul</p>
            <main><p>Tiny main.</p></main>
            <ARTICLE class="featured">
              <p>Longer closed uppercase article block wins over shorter main block.</p>
            </ARTICLE>
          </div>
        </body>
      </html>`;

    fetchMock.mockImplementationOnce(
      async () =>
        new Response(longerArticleHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    );

    linkedomTracker.parseHtmlCalls = 0;
    const articleResult = await fetchArchivedArticle(
      'https://93.184.216.34/featured-post',
      'Default Fallback Title',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(articleResult?.content).not.toContain('readability-page-1');
    expect(articleResult?.title).toBe('İstanbul Article Wins');
    expect(articleResult?.content).toContain(
      'Longer closed uppercase article block wins over shorter main block.',
    );
    expect(articleResult?.content).not.toContain('Tiny main.');

    const unclosedBodyHtml = `<!doctype html>
      <html style="background-color:#EEEEEE">
        <body>
          <div aria-hidden="true">
            <article><p>Full HTML fallback when neither article nor body closes.</p>
          </div>`;

    fetchMock.mockImplementationOnce(
      async () =>
        new Response(unclosedBodyHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    );

    linkedomTracker.parseHtmlCalls = 0;
    const fullHtmlFallback = await fetchArchivedArticle(
      'https://93.184.216.34/unclosed-body',
      'Fallback Title Used',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(fullHtmlFallback?.content).not.toContain('readability-page-1');
    expect(fullHtmlFallback?.title).toBe('Fallback Title Used');
    expect(fullHtmlFallback?.content).toContain(
      'Full HTML fallback when neither article nor body closes.',
    );
  });

  it('scans 16,000 unclosed fallback tags in linear time without backtracking or stack overflow', async () => {
    const buildHtml = (title: string, tagCount: number) =>
      `<!doctype html><html><head><title>${title}</title></head><body><!-- ${'<article>'.repeat(tagCount)} --></body></html>`;

    const buildUnclosedMarkupHtml = (tagCount: number) =>
      `<!doctype html><html style="background-color:#EEEEEE"><head>${'<title>'.repeat(tagCount)}</head><body><div aria-hidden="true">${'<article>'.repeat(tagCount)}${'<main>'.repeat(tagCount)}<p>Recovered body text after unclosed tags.</p></div></body></html>`;

    let currentHtml = buildHtml('Warmup', 100);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (
        url === 'https://93.184.216.34/warmup' ||
        url === 'https://93.184.216.34/base' ||
        url === 'https://93.184.216.34/small' ||
        url === 'https://93.184.216.34/large'
      ) {
        return new Response(currentHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (url.startsWith('https://archive.is/https://93.184.216.34/unclosed')) {
        return new Response(currentHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('Not found', {
        status: 404,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    // Warm up JIT before timing
    await fetchArchivedArticle('https://93.184.216.34/warmup', 'Warmup');
    currentHtml = buildHtml('WarmupSmall', 4_000);
    await fetchArchivedArticle('https://93.184.216.34/warmup', 'Warmup');

    const measureMedianMs = async (
      url: string,
      title: string,
      html: string,
      runs = 5,
    ): Promise<[number, Awaited<ReturnType<typeof fetchArchivedArticle>>]> => {
      currentHtml = html;
      const samples: number[] = [];
      let lastResult: Awaited<ReturnType<typeof fetchArchivedArticle>> = null;
      for (let i = 0; i < runs; i++) {
        const start = performance.now();
        lastResult = await fetchArchivedArticle(url, title);
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      return [samples[Math.floor(samples.length / 2)], lastResult];
    };

    const [baselineMs, baselineResult] = await measureMedianMs(
      'https://93.184.216.34/base',
      'Baseline',
      buildHtml('Baseline', 0),
    );
    expect(baselineResult).toBeNull();

    const [smallMs, smallResult] = await measureMedianMs(
      'https://93.184.216.34/small',
      'Small',
      buildHtml('Small', 4_000),
    );
    expect(smallResult).toBeNull();

    const [largeMs, largeResult] = await measureMedianMs(
      'https://93.184.216.34/large',
      'Large',
      buildHtml('Large', 16_000),
    );
    expect(largeResult).toBeNull();

    const netSmall = Math.max(1, smallMs - baselineMs);
    const netLarge = Math.max(1, largeMs - baselineMs);
    const ratio = netLarge / netSmall;

    expect(largeMs).toBeLessThan(600);
    expect(ratio).toBeLessThan(8.0);

    // Also verify uncommented 16,000 unclosed <title>, <article>, and <main> tags fall back to <body> cleanly
    currentHtml = buildUnclosedMarkupHtml(16_000);
    linkedomTracker.parseHtmlCalls = 0;
    const unclosedStart = performance.now();
    const recovered = await fetchArchivedArticle(
      'https://93.184.216.34/unclosed',
      'Fallback When Title Unclosed',
    );
    const unclosedMs = performance.now() - unclosedStart;

    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(unclosedMs).toBeLessThan(600);
    expect(recovered).not.toBeNull();
    expect(recovered?.content).not.toContain('readability-page-1');
    expect(recovered?.title).toBe('Fallback When Title Unclosed');
    expect(recovered?.content).toContain(
      'Recovered body text after unclosed tags.',
    );
  });

  it('extracts case-insensitive <meta> and <title> metadata across attribute orderings and edge cases', async () => {
    const body = 'Readable paragraph sentence. '.repeat(24);

    // Uppercase <META>, whitespace around '=', content before property/name, and skipping empty content
    const metaEdgeCasesHtml = `<!doctype html>
      <html>
        <head>
          <metadata property="og:title" content="Ignored Non-Meta Tag">
          <meta property="og:title" content="">
          <meta property="og:title" content="   ">
          <META CONTENT="  İstanbul &amp; Beyond  " PROPERTY = "OG:TITLE" />
          <meta name="og:image" content="">
          <meta content = '/images/cover.png' name = 'og:image'>
          <title>Fallback Head Title</title>
        </head>
        <body>
          <article class="story"><p>${body}</p></article>
        </body>
      </html>`;

    const selectorResult = extractWithCssSelector(
      metaEdgeCasesHtml,
      'https://93.184.216.34/posts/edge',
      '.story',
    );
    expect(selectorResult?.title).toBe('İstanbul & Beyond');

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(metaEdgeCasesHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );
    const publisherResult = await fetchPublisherArticle(
      'https://93.184.216.34/posts/edge',
      undefined,
      '.story',
    );
    expect(publisherResult?.title).toBe('İstanbul & Beyond');
    expect(publisherResult?.imageUrl).toBe(
      'https://93.184.216.34/images/cover.png',
    );

    // Case-insensitive <TITLE>, ignoring <title-banner>, stripping nested tags, and preserving unclosed '<'
    const uppercaseTitleHtml = `<!doctype html>
      <html>
        <head>
          <title-banner>Ignored Banner</title-banner>
          <TITLE lang="en">  <span>Breaking &quot;Story&quot;</span>&lt;2026&gt; </TITLE>
        </head>
        <body>
          <article class="story"><p>${body}</p></article>
        </body>
      </html>`;
    const titleResult = extractWithCssSelector(
      uppercaseTitleHtml,
      'https://93.184.216.34/posts/title',
      '.story',
    );
    expect(titleResult?.title).toBe('Breaking "Story" <2026>');

    // Single-quoted attributes and unclosed quote in an earlier <meta> tag falling through to a valid later <meta> tag
    const singleQuoteAndBrokenPriorMetaHtml = `<!doctype html>
      <html>
        <head>
          <meta property='og:title' content="unclosed quote in first tag>
          <meta property='og:title' content='Single Quoted Title'>
          <!-- " -->
        </head>
        <body>
          <article class="story"><p>${body}</p></article>
        </body>
      </html>`;
    const singleQuoteResult = extractWithCssSelector(
      singleQuoteAndBrokenPriorMetaHtml,
      'https://93.184.216.34/posts/single-quote',
      '.story',
    );
    expect(singleQuoteResult?.title).toBe('Single Quoted Title');

    // Quoted '>' comparisons, double-quoted unclosed quote recovery, decoded '&amp;' in og:image, and numeric/named entities in fallback <title>
    const quotedGtAndCoverEntitiesHtml = `<!doctype html>
      <html>
        <head>
          <meta property="og:title" content="unclosed double quote>
          <meta property="og:title" content="Why 2 > 1 &amp; Array&lt;T&gt; Wins">
          <meta property="og:image" content="https://93.184.216.34/covers/hero.jpg?w=1200&amp;h=630&amp;fit=crop">
        </head>
        <body>
          <article class="story"><p>${body}</p></article>
        </body>
      </html>`;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(quotedGtAndCoverEntitiesHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );
    const quotedMetaPublisher = await fetchPublisherArticle(
      'https://93.184.216.34/posts/quoted-gt',
      undefined,
      '.story',
    );
    expect(quotedMetaPublisher?.title).toBe('Why 2 > 1 & Array<T> Wins');
    expect(quotedMetaPublisher?.imageUrl).toBe(
      'https://93.184.216.34/covers/hero.jpg?w=1200&h=630&fit=crop',
    );

    const quotedTitleAndEntitiesHtml = `<!doctype html>
      <html>
        <head>
          <title data-broken="unclosed><title data-cmp="3 > 2">Fallback &#8212; &apos;Clean&apos;&nbsp;&amp; &#x2713;</title>
        </head>
        <body>
          <article class="story" data-cmp="1 > 0"><p>${body}</p></article>
        </body>
      </html>`;
    const fallbackTitleExtracted = extractWithCssSelector(
      quotedTitleAndEntitiesHtml,
      'https://93.184.216.34/posts/fallback-entities',
      '.story',
    );
    expect(fallbackTitleExtracted?.title).toBe("Fallback — 'Clean' & ✓");

    // Duplicate attributes (first-wins), unquoted '<' malformed-tag recovery, and closed/incomplete DOCTYPE subsets
    const doctypeAndDuplicateMetaHtml =
      "<!DOCTYPE html [ <!ENTITY fake \"<meta property='og:title' content='Spoofed Doctype Title'>\"> ]>" +
      '<html><head>' +
      '<meta property="og:title" content="Unclosed Meta" <meta property="og:title" property="twitter:card" content="First Duplicate Wins" content="Second Duplicate Ignored">' +
      '<meta property="og:image" content="https://93.184.216.34/covers/first.jpg" content="https://93.184.216.34/covers/second.jpg">' +
      `</head><body><article class="story"><p>${body}</p></article></body></html>`;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(doctypeAndDuplicateMetaHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );
    const duplicateMetaPublisher = await fetchPublisherArticle(
      'https://93.184.216.34/posts/duplicate-meta',
      undefined,
      '.story',
    );
    expect(duplicateMetaPublisher?.title).toBe('First Duplicate Wins');
    expect(duplicateMetaPublisher?.imageUrl).toBe(
      'https://93.184.216.34/covers/first.jpg',
    );

    const emptyFirstDuplicateMetaHtml =
      '<!DOCTYPE html [ <!ENTITY cmt "<!--"> ]><html><head>' +
      '<meta property="og:title" content="   " content="Recovered After Empty" content="Ignored Third">' +
      '<meta property="og:image" content="" content="/covers/after-empty.jpg" content="/covers/ignored.jpg">' +
      '</head><body><article class="story"><p>' +
      body +
      '</p></article></body></html>';
    const emptyFirstExtracted = extractWithCssSelector(
      emptyFirstDuplicateMetaHtml,
      'https://93.184.216.34/posts/empty-first-meta',
      '.story',
    );
    expect(emptyFirstExtracted?.title).toBe('Recovered After Empty');

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(emptyFirstDuplicateMetaHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );
    const emptyFirstPublisher = await fetchPublisherArticle(
      'https://93.184.216.34/posts/empty-first-meta',
      undefined,
      '.story',
    );
    expect(emptyFirstPublisher?.title).toBe('Recovered After Empty');
    expect(emptyFirstPublisher?.imageUrl).toBe(
      'https://93.184.216.34/covers/after-empty.jpg',
    );

    const incompleteDoctypeHtml =
      '<!DOCTYPE html [ <!ENTITY cmp "a > b"> <meta property="og:title" content="Leaked"><article class="story"><p>' +
      body +
      '</p></article>';
    expect(
      extractWithCssSelector(
        incompleteDoctypeHtml,
        'https://93.184.216.34/posts/incomplete-doctype',
        '.story',
      ),
    ).toBeNull();
  });

  it('parses malformed unclosed <meta>, quote, and <title> HTML in linear time (< 200ms)', async () => {
    const body = 'Readable paragraph sentence. '.repeat(24);
    const unclosedMetaHtml =
      `<!doctype html><html><body><article><h1>Story</h1><p>${body}</p></article></body></html><!-- ` +
      '<meta '.repeat(40_000);
    const unclosedQuoteHtml =
      `<!doctype html><html><head><meta property='og:image' ` +
      'content="a '.repeat(40_000) +
      `></head><body><article><h1>Story</h1><p>${body}</p></article></body></html>`;
    const unclosedTitleHtml =
      `<!doctype html><html><body><article><h1>Story</h1><p>${body}</p></article></body></html><!-- ` +
      '<title>'.repeat(40_000);
    const unclosedTagInTitleHtml =
      `<!doctype html><html><head><title>Story ` +
      '<'.repeat(40_000) +
      `</title></head><body><article><h1>Story</h1><p>${body}</p></article></body></html>`;

    // Warm up HTML parser & Readability once before measuring per-input runtime
    extractWithCssSelector(
      `<!doctype html><html><body><article><p>${body}</p></article></body></html>`,
      'https://93.184.216.34/warmup',
      'article',
    );

    for (const html of [
      unclosedMetaHtml,
      unclosedQuoteHtml,
      unclosedTitleHtml,
      unclosedTagInTitleHtml,
    ]) {
      const selectorStart = performance.now();
      const selectorExtracted = extractWithCssSelector(
        html,
        'https://93.184.216.34/story',
        'article',
      );
      const selectorElapsedMs = performance.now() - selectorStart;

      expect(selectorExtracted?.content).toContain(
        'Readable paragraph sentence.',
      );
      expect(selectorElapsedMs).toBeLessThan(200);

      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(html, {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            }),
        ),
      );

      const publisherStart = performance.now();
      const publisherExtracted = await fetchPublisherArticle(
        'https://93.184.216.34/story',
      );
      const publisherElapsedMs = performance.now() - publisherStart;

      expect(publisherExtracted?.content).toContain(
        'Readable paragraph sentence.',
      );
      expect(publisherElapsedMs).toBeLessThan(200);
    }
  });

  it('coordinates PublisherArticleRequestOptions (#172) with removeSelector (#162), quote-safe attribute selectors, proxy bypass, and #188 selectorMatched', async () => {
    const multiSpaceSelector = '[data-slot="sponsor   banner"], .promo-rail';
    const validated = validateCssSelector(multiSpaceSelector);
    expect(validated).toEqual({
      valid: true,
      normalized: '[data-slot="sponsor   banner"], .promo-rail',
    });

    const html = `<!doctype html>
      <html>
        <head><title>Authenticated Essay</title></head>
        <body>
          <article class="member-body">
            <h1>Authenticated Essay</h1>
            <p>Exclusive subscriber analysis of distributed consensus protocols and quorum read trade-offs across regions.</p>
            <div data-slot="sponsor   banner"><p>Sponsor message with triple-spaced attribute token</p></div>
            <aside class="promo-rail"><p>Sidebar upsell widget</p></aside>
            <p>Second subscriber paragraph detailing leader lease durations, clock drift bounds, and recovery latency.</p>
          </article>
        </body>
      </html>`;

    const seenRequests: Array<{ url: string; headers: Headers }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const reqUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        seenRequests.push({
          url: reqUrl,
          headers: new Headers(init?.headers),
        });
        return new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    const tokenValue = Buffer.from(
      ['member', 'dynamic-pass'].join(':'),
      'utf8',
    ).toString('base64');
    const authHeader = `Basic ${tokenValue}`;
    const cookieHeader = ['sid', 'dynamic-cookie-val'].join('=');

    // 1. Same-origin request attaches Authorization, Cookie, and User-Agent while bypassing external proxyBaseUrl
    const sameOriginResult = await fetchPublisherArticle(
      'https://93.184.216.34/member-post',
      'https://93.184.216.34:8443/proxy',
      'article.member-body',
      {
        removeSelector: multiSpaceSelector,
        feedOrigin: 'https://93.184.216.34',
        authorization: authHeader,
        cookie: cookieHeader,
        userAgent: 'CustomFeedReader/2.0',
      },
    );
    expect(sameOriginResult?.selectorMatched).toBe(true);
    expect(sameOriginResult?.content).toContain(
      'Exclusive subscriber analysis',
    );
    expect(sameOriginResult?.content).not.toContain('Sponsor message');
    expect(sameOriginResult?.content).not.toContain('Sidebar upsell widget');
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0].url).toBe('https://93.184.216.34/member-post');
    expect(seenRequests[0].headers.get('authorization')).toBe(authHeader);
    expect(seenRequests[0].headers.get('cookie')).toBe(cookieHeader);
    expect(seenRequests[0].headers.get('user-agent')).toBe(
      'CustomFeedReader/2.0',
    );

    // 2. Cross-origin publisher URL withholds Authorization and Cookie, retains User-Agent, and strips removeSelector in Readability fallback
    seenRequests.length = 0;
    const crossOriginPreview = await previewPublisherArticle(
      'https://93.184.216.34/public-story',
      {
        cssSelector: '.non-existent-selector',
        removeSelector: multiSpaceSelector,
        feedOrigin: 'https://example.org',
        authorization: authHeader,
        cookie: cookieHeader,
        userAgent: 'CustomFeedReader/2.0',
      },
    );
    expect(crossOriginPreview?.mode).toBe('readability');
    expect(crossOriginPreview?.usedFallback).toBe(true);
    expect(crossOriginPreview?.removedMatches).toBe(2);
    expect(crossOriginPreview?.content).not.toContain('Sponsor message');
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0].headers.get('authorization')).toBeNull();
    expect(seenRequests[0].headers.get('cookie')).toBeNull();
    expect(seenRequests[0].headers.get('user-agent')).toBe(
      'CustomFeedReader/2.0',
    );
  });

  it('prunes hidden, aria-hidden, closed-dialog, nav, and button chrome in CSS selector extraction while keeping open dialogs + tables and setting selectorMatched', async () => {
    const storyParagraph =
      'Clean editorial paragraph with substantive reporting on compiler design and memory layouts. '.repeat(
        4,
      );
    const bloatedHtml = `<!doctype html><html><head><title>Compiler Notes</title></head><body>
      <article class="post-body">
        <dialog><p>Closed modal subscriber gate that must be pruned.</p></dialog>
        <aside aria-hidden="true"><p>Hidden screen-reader duplicate sidebar text that must not appear.</p></aside>
        <div hidden><p>Hidden modal promo text that must be stripped.</p></div>
        <nav><a href="#s1">Jump to section</a></nav>
        <div role="navigation">Docs / Compilers</div>
        <button type="button">Copy article link</button>
        <h1>Compiler Notes</h1>
        <p>${storyParagraph}</p>
        <dialog open><p>Open callout note retained for readers.</p></dialog>
        <table><thead><tr><th>Pass</th><th>Time</th></tr></thead><tbody><tr><td>SSA</td><td>1.2ms</td></tr></tbody></table>
        <div class="newsletter-signup" style="display: none"><p>Subscribe to our daily newsletter for exclusive updates.</p></div>
      </article>
    </body></html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(bloatedHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );

    const selectorResult = await fetchPublisherArticle(
      'https://93.184.216.34/compiler-notes',
      undefined,
      'article.post-body',
    );
    expect(selectorResult?.selectorMatched).toBe(true);
    expect(selectorResult?.content).toContain(
      'Clean editorial paragraph with substantive reporting',
    );
    expect(selectorResult?.content).toContain(
      'Open callout note retained for readers.',
    );
    expect(selectorResult?.content).toContain('<table>');
    expect(selectorResult?.content).not.toContain(
      'Closed modal subscriber gate',
    );
    expect(selectorResult?.content).not.toContain(
      'Hidden screen-reader duplicate',
    );
    expect(selectorResult?.content).not.toContain('Hidden modal promo');
    expect(selectorResult?.content).not.toContain('Jump to section');
    expect(selectorResult?.content).not.toContain('Docs / Compilers');
    expect(selectorResult?.content).not.toContain('Copy article link');
    expect(selectorResult?.content).not.toContain('daily newsletter');
  });

  it('supports optional removeSelector in CSS selector and Readability extraction, prunes descendants of hidden ancestors, and scopes Retry-After to retryable HTTP statuses', async () => {
    const clutteredHtml = `<!doctype html><html><head><title>Selector Compatibility</title></head><body>
      <article class="post-root">
        <h1>Selector Compatibility</h1>
        <p>${'Substantive technical paragraph about feed extraction and DOM pruning behavior. '.repeat(3)}</p>
        <div class="promo-banner" data-widget="sponsor">
          <p>Sponsor promo copy that removeSelector strips before normalization.</p>
        </div>
        <div hidden>
          <p class="story-chunk">Hidden ancestor paragraph that must stay pruned even when matched directly.</p>
        </div>
        <p class="story-chunk">${'Second substantive editorial paragraph retained by direct child selector. '.repeat(2)}</p>
      </article>
    </body></html>`;

    const directCleaned = extractWithCssSelector(
      clutteredHtml,
      'https://93.184.216.34/selector-compat',
      '.story-chunk, article.post-root > h1',
      '.promo-banner',
    );
    expect(directCleaned?.content).toContain(
      'Second substantive editorial paragraph retained',
    );
    expect(directCleaned?.content).not.toContain('Hidden ancestor paragraph');
    expect(directCleaned?.content).not.toContain('Sponsor promo copy');

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(clutteredHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );
    const readabilityCleaned = await fetchPublisherArticle(
      'https://93.184.216.34/selector-compat',
      undefined,
      undefined,
      '[data-widget="sponsor"]',
    );
    expect(readabilityCleaned?.removedSelectorMatched).toBe(true);
    expect(readabilityCleaned?.content).toContain(
      'Substantive technical paragraph about feed extraction',
    );
    expect(readabilityCleaned?.content).not.toContain('Sponsor promo copy');

    // Permanent 404 ignores stray Retry-After header while 429 preserves multi-hour Retry-After (#196)
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response('Not Found', {
            status: 404,
            headers: {
              'content-type': 'text/html',
              'retry-after': '7200',
            },
          }),
        )
        .mockResolvedValueOnce(
          new Response('Too Many Requests', {
            status: 429,
            headers: {
              'content-type': 'text/html',
              'retry-after': '7200',
            },
          }),
        ),
    );
    const { capturePublisherFetchFailure } = await import('./archive');
    const notFound = await capturePublisherFetchFailure(() =>
      fetchPublisherArticle('https://93.184.216.34/missing'),
    );
    expect(notFound.value).toBeNull();
    expect(notFound.failure).toMatchObject({
      retryable: false,
      permanent: true,
      httpStatus: 404,
      reason: 'http_error',
    });
    expect(notFound.failure?.retryAt).toBeUndefined();

    const before429 = Date.now();
    const throttled = await fetchPublisherArticle(
      'https://93.184.216.34/throttled',
    );
    expect(throttled?.retryable).toBe(true);
    expect(throttled?.httpStatus).toBe(429);
    expect(throttled?.retryAt).toBeGreaterThanOrEqual(
      before429 + 7_195 * 1_000,
    );

    const retryAt = Date.now() + 45_000;
    const publisherErr = new PublisherFetchError(
      'Publisher rate limited requests (HTTP 429)',
      {
        retryable: true,
        httpStatus: 429,
        retryAt,
      },
    );
    expect(publisherErr).toBeInstanceOf(Error);
    expect(publisherErr.name).toBe('PublisherFetchError');
    expect(publisherErr.retryable).toBe(true);
    expect(publisherErr.httpStatus).toBe(429);
    expect(publisherErr.retryAt).toBe(retryAt);
  });

  it('drops button, form, label, select, and closed dialog elements during CSS selector extraction and sets selectorMatched accurately', async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Selector Story</title></head>
        <body>
          <div class="post-body">
            <button class="share">Share this story</button>
            <p>Concise clean paragraph extracted via custom CSS selector without surrounding newsletter bloat.</p>
            <form><label>Subscribe</label><select><option>Weekly</option></select><button>Join</button></form>
            <dialog><p>Popup subscribe prompt</p></dialog>
            <dialog open><p>Editorial callout note.</p><button>Dismiss</button></dialog>
            <pre><button>Copy</button><code>let ok = true;</code></pre>
          </div>
          <article>
            <h1>Selector Story</h1>
            <p>${'Fallback Readability paragraph one with plenty of editorial prose to score highest. '.repeat(3)}</p>
            <p>${'Fallback Readability paragraph two continuing the article narrative cleanly. '.repeat(3)}</p>
            <p>${'Fallback Readability paragraph three concluding the full story text. '.repeat(3)}</p>
          </article>
        </body>
      </html>`;

    const matched = extractWithCssSelector(
      html,
      'https://93.184.216.34/selector-post',
      '.post-body',
    );
    expect(matched?.selectorMatched).toBe(true);
    expect(matched?.content).toContain(
      'Concise clean paragraph extracted via custom CSS selector',
    );
    expect(matched?.content).toContain('Editorial callout note.');
    expect(matched?.content).toContain('let ok = true;');
    expect(matched?.content).not.toContain('Share this story');
    expect(matched?.content).not.toContain('Subscribe');
    expect(matched?.content).not.toContain('Weekly');
    expect(matched?.content).not.toContain('Popup subscribe prompt');
    expect(matched?.content).not.toContain('Dismiss');
    expect(matched?.content).not.toContain('Copy');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(html, {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
        ),
      ),
    );

    const directHit = await fetchPublisherArticle(
      'https://93.184.216.34/selector-post',
      undefined,
      '.post-body',
    );
    expect(directHit?.selectorMatched).toBe(true);

    const fallbackHit = await fetchPublisherArticle(
      'https://93.184.216.34/selector-post',
      undefined,
      '.missing-selector',
    );
    expect(fallbackHit?.selectorMatched).toBe(false);
    expect(fallbackHit?.content).toContain('Fallback Readability paragraph');
  });
  it('attaches Authorization and Cookie only to matching feedOrigin, bypasses proxy for credentialed requests, and strips credentials on cross-origin redirects', async () => {
    const articleHtml = `<!doctype html>
      <html>
        <head><title>Subscriber Story</title></head>
        <body>
          <article>
            <h1>Subscriber Story</h1>
            <p>Subscriber exclusive paragraph one with detailed analysis and full prose for Readability extraction.</p>
            <p>Subscriber exclusive paragraph two continuing the article so that extracted text passes validation cleanly.</p>
          </article>
        </body>
      </html>`;

    const seenCalls: Array<{
      url: string;
      authorization: string | null;
      cookie: string | null;
      userAgent: string | null;
    }> = [];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = String(input);
        const headers = new Headers(init?.headers);
        seenCalls.push({
          url: target,
          authorization: headers.get('authorization'),
          cookie: headers.get('cookie'),
          userAgent: headers.get('user-agent'),
        });

        if (target === 'https://members.example.com/redirect-out') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://cdn.external.example/story' },
          });
        }

        return new Response(articleHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      },
    );
    vi.stubGlobal('fetch', fetchMock);
    const memberAuthHeader = `Basic ${Buffer.from(['member', 'pass'].join(':')).toString('base64')}`;

    // 1. Same-origin publisher request sends Authorization, Cookie, and User-Agent directly (skipping proxy)
    const sameOrigin = await fetchPublisherArticle(
      'https://members.example.com/posts/1',
      'https://proxy.example.workers.dev',
      undefined,
      {
        authorization: memberAuthHeader,
        cookie: 'tier=member',
        userAgent: 'CustomExtractor/1.0',
        feedOrigin: 'https://members.example.com',
      },
    );
    expect(sameOrigin?.content).toContain('Subscriber exclusive paragraph one');
    expect(seenCalls[0]).toEqual({
      url: 'https://members.example.com/posts/1',
      authorization: memberAuthHeader,
      cookie: 'tier=member',
      userAgent: 'CustomExtractor/1.0',
    });

    // 2. Cross-origin initial URL strips Authorization and Cookie while preserving User-Agent (and can use proxy)
    seenCalls.length = 0;
    await fetchPublisherArticle(
      'https://other-publisher.example.org/posts/1',
      undefined,
      undefined,
      {
        authorization: memberAuthHeader,
        cookie: 'tier=member',
        userAgent: 'CustomExtractor/1.0',
        feedOrigin: 'https://members.example.com',
      },
    );
    expect(seenCalls[0]).toEqual({
      url: 'https://other-publisher.example.org/posts/1',
      authorization: null,
      cookie: null,
      userAgent: 'CustomExtractor/1.0',
    });

    // 3. Cross-origin redirect from matching origin strips Authorization and Cookie on redirect hop
    seenCalls.length = 0;
    await fetchPublisherArticle(
      'https://members.example.com/redirect-out',
      undefined,
      undefined,
      {
        authorization: memberAuthHeader,
        cookie: 'tier=member',
        userAgent: 'CustomExtractor/1.0',
        feedOrigin: 'https://members.example.com',
      },
    );
    expect(seenCalls).toEqual([
      {
        url: 'https://members.example.com/redirect-out',
        authorization: memberAuthHeader,
        cookie: 'tier=member',
        userAgent: 'CustomExtractor/1.0',
      },
      {
        url: 'https://cdn.external.example/story',
        authorization: null,
        cookie: null,
        userAgent: 'CustomExtractor/1.0',
      },
    ]);
  });

  it('forwards proxyBaseUrl, removeSelector, and cssSelector in fetchArchivedArticle without leaking credentials to mirrors or r.jina.ai and scopes fallback auth to feedOrigin', async () => {
    const proxyBaseUrl = 'https://93.184.216.34:8443/proxy';
    const memberAuth = `Basic ${Buffer.from(['sub', 'archive-pass'].join(':'), 'utf8').toString('base64')}`;
    const memberCookie = ['sid', 'archive-secret-cookie'].join('=');
    const seenRequests: Array<{
      url: string;
      authorization: string | null;
      cookie: string | null;
      userAgent: string | null;
    }> = [];

    // 1. Archive mirror snapshot: uses proxyBaseUrl, withholds Authorization/Cookie, applies removeSelector, and falls back to Readability when cssSelector misses mirror markup
    const mirrorSnapshotHtml = `<!doctype html>
      <html style="background-color:#EEEEEE">
        <head><title>Mirror Snapshot Story</title></head>
        <body>
          <article>
            <h1>Mirror Snapshot Story</h1>
            <p>${'Archived mirror investigative paragraph with concrete benchmark data and architectural details. '.repeat(4)}</p>
            <aside class="newsletter-upsell"><p>Sign up for our daily promotional newsletter right now!</p></aside>
            <p>${'Second archived paragraph explaining replication quorum trade-offs and tail latency bounds. '.repeat(3)}</p>
          </article>
        </body>
      </html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const reqUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const headers = new Headers(init?.headers);
        seenRequests.push({
          url: reqUrl,
          authorization: headers.get('authorization'),
          cookie: headers.get('cookie'),
          userAgent: headers.get('user-agent'),
        });
        const decodedTarget = new URL(reqUrl).searchParams.get('url') || reqUrl;
        if (decodedTarget.startsWith('https://archive.is/')) {
          return new Response(mirrorSnapshotHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Not found', {
          status: 404,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    linkedomTracker.parseHtmlCalls = 0;
    const mirrorRecovered = await fetchArchivedArticle(
      'https://members.example.com/posts/mirror-hit',
      'Fallback Title',
      proxyBaseUrl,
      '.publisher-only-selector-missing-on-mirror',
      {
        removeSelector: '.newsletter-upsell',
        feedOrigin: 'https://members.example.com',
        authorization: memberAuth,
        cookie: memberCookie,
        userAgent: 'SubscriberBot/1.0',
      },
    );

    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(mirrorRecovered?.archiveUrl).toBe(
      'https://archive.is/https://members.example.com/posts/mirror-hit',
    );
    expect(mirrorRecovered?.content).toContain(
      'Archived mirror investigative paragraph',
    );
    expect(mirrorRecovered?.content).not.toContain('promotional newsletter');
    expect(seenRequests.length).toBeGreaterThan(0);
    for (const req of seenRequests) {
      expect(req.url.startsWith(`${proxyBaseUrl}?url=`)).toBe(true);
      expect(req.authorization).toBeNull();
      expect(req.cookie).toBeNull();
    }

    // 2. Jina AI fallback: uses proxyBaseUrl and never sends publisher Authorization or Cookie
    seenRequests.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const reqUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const headers = new Headers(init?.headers);
        seenRequests.push({
          url: reqUrl,
          authorization: headers.get('authorization'),
          cookie: headers.get('cookie'),
          userAgent: headers.get('user-agent'),
        });
        const decodedTarget = new URL(reqUrl).searchParams.get('url') || reqUrl;
        if (decodedTarget.startsWith('https://r.jina.ai/')) {
          return new Response(
            [
              'Title: Jina Recovered Story',
              'URL Source: https://members.example.com/posts/jina-hit',
              'Markdown Content:',
              'Recovered full markdown narrative from Jina AI with complete technical paragraphs exceeding extraction thresholds.',
            ].join('\n'),
            {
              status: 200,
              headers: { 'content-type': 'text/markdown; charset=utf-8' },
            },
          );
        }
        return new Response('Mirror miss', {
          status: 404,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    const jinaRecovered = await fetchArchivedArticle(
      'https://members.example.com/posts/jina-hit',
      'Fallback Title',
      proxyBaseUrl,
      '.custom-body',
      {
        removeSelector: '.ad-slot',
        feedOrigin: 'https://members.example.com',
        authorization: memberAuth,
        cookie: memberCookie,
        userAgent: 'SubscriberBot/1.0',
      },
    );

    expect(jinaRecovered?.archiveUrl).toBe(
      'https://r.jina.ai/https://members.example.com/posts/jina-hit',
    );
    expect(jinaRecovered?.content).toContain(
      'Recovered full markdown narrative from Jina AI',
    );
    const jinaCall = seenRequests.find((req) =>
      req.url.includes(encodeURIComponent('https://r.jina.ai/')),
    );
    expect(jinaCall).toBeDefined();
    expect(jinaCall?.url.startsWith(`${proxyBaseUrl}?url=`)).toBe(true);
    expect(jinaCall?.authorization).toBeNull();
    expect(jinaCall?.cookie).toBeNull();

    // 3. Direct publisher fallback: attaches credentials ONLY on matching feedOrigin (bypassing external proxy) and withholds them cross-origin (preserving proxy)
    const directPublisherHtml = `<!doctype html>
      <html>
        <head><title>Direct Publisher Fallback</title></head>
        <body>
          <div class="paywall-body">
            <p>${'Authenticated direct publisher fallback paragraph with full subscriber reporting and benchmarks. '.repeat(3)}</p>
            <div class="sponsor-callout"><p>Remove this sponsor block on fallback</p></div>
          </div>
        </body>
      </html>`;

    seenRequests.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const reqUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const headers = new Headers(init?.headers);
        seenRequests.push({
          url: reqUrl,
          authorization: headers.get('authorization'),
          cookie: headers.get('cookie'),
          userAgent: headers.get('user-agent'),
        });
        if (reqUrl === 'https://members.example.com/posts/direct-hit') {
          return new Response(directPublisherHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        const decodedTarget = new URL(reqUrl).searchParams.get('url') || '';
        if (decodedTarget === 'https://external.example.org/posts/cross-hit') {
          return new Response(directPublisherHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Miss', {
          status: 404,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    const sameOriginFallback = await fetchArchivedArticle(
      'https://members.example.com/posts/direct-hit',
      'Fallback Title',
      proxyBaseUrl,
      '.paywall-body',
      {
        removeSelector: '.sponsor-callout',
        feedOrigin: 'https://members.example.com',
        authorization: memberAuth,
        cookie: memberCookie,
        userAgent: 'SubscriberBot/1.0',
      },
    );

    expect(sameOriginFallback?.content).toContain(
      'Authenticated direct publisher fallback paragraph',
    );
    expect(sameOriginFallback?.content).not.toContain('sponsor block');
    const directSameOriginReq = seenRequests.find(
      (req) => req.url === 'https://members.example.com/posts/direct-hit',
    );
    expect(directSameOriginReq).toEqual({
      url: 'https://members.example.com/posts/direct-hit',
      authorization: memberAuth,
      cookie: memberCookie,
      userAgent: 'SubscriberBot/1.0',
    });

    seenRequests.length = 0;
    const crossOriginFallback = await fetchArchivedArticle(
      'https://external.example.org/posts/cross-hit',
      'Fallback Title',
      proxyBaseUrl,
      '.paywall-body',
      {
        removeSelector: '.sponsor-callout',
        feedOrigin: 'https://members.example.com',
        authorization: memberAuth,
        cookie: memberCookie,
        userAgent: 'SubscriberBot/1.0',
      },
    );

    expect(crossOriginFallback?.content).toContain(
      'Authenticated direct publisher fallback paragraph',
    );
    const directCrossOriginReq = seenRequests.find(
      (req) =>
        new URL(req.url).searchParams.get('url') ===
        'https://external.example.org/posts/cross-hit',
    );
    expect(directCrossOriginReq).toBeDefined();
    expect(directCrossOriginReq?.url.startsWith(`${proxyBaseUrl}?url=`)).toBe(
      true,
    );
    expect(directCrossOriginReq?.authorization).toBeNull();
    expect(directCrossOriginReq?.cookie).toBeNull();
    expect(directCrossOriginReq?.userAgent).toBe('SubscriberBot/1.0');
  });

  it('unwraps <noscript> figures and promotes lazy .avif images before CSS selector and Readability extraction while keeping parseHTML at 1', async () => {
    const bodyText =
      'Detailed investigative analysis of modern image codecs, color spaces, and progressive rendering pipelines. '.repeat(
        4,
      );
    const mediaRichHtml = `<!doctype html>
      <html>
        <head><title>AVIF and Noscript Figures</title></head>
        <body>
          <article class="post-content">
            <h1>AVIF and Noscript Figures</h1>
            <p>${bodyText}</p>
            <figure class="lead-figure">
              <img class="lazyload" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-thumb="https://93.184.216.34/media/tiny-thumb.jpg" alt="Placeholder" aria-hidden="true" />
              <noscript>
                <picture>
                  <source srcset="/media/hero-800.avif 800w, /media/hero-1600.avif 1600w" type="image/avif" />
                  <img src="/media/hero-fallback.avif" alt="Codec comparison chart" />
                </picture>
              </noscript>
              <figcaption>Comparison of AVIF vs WebP RD curves.</figcaption>
            </figure>
            <noscript>
              <figure>
                <img src="/media/standalone-figure.avif" alt="Standalone noscript figure" />
                <figcaption>Standalone figure preserved from noscript.</figcaption>
              </figure>
            </noscript>
            <figure data-orig-file="/media/figure-attr.avif" data-alt="Promoted from figure attribute">
              <figcaption>Figure with lazy attribute on wrapper.</figcaption>
            </figure>
            <p><img class="lazyload" data-src="/media/inline-lazy.avif" data-thumb="/media/wrong-thumb.jpg" alt="Inline lazy AVIF" /></p>
            <noscript><p>Please enable JavaScript to load comments.</p></noscript>
            <p>${bodyText}</p>
          </article>
        </body>
      </html>`;

    // 1. CSS selector extraction preserves unwrapped <noscript> pictures/figures and lazy .avif images with 1 parseHTML call
    linkedomTracker.parseHtmlCalls = 0;
    const selectorResult = extractWithCssSelector(
      mediaRichHtml,
      'https://93.184.216.34/posts/avif-story',
      'article.post-content',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(selectorResult?.content).toContain(
      'https://93.184.216.34/media/hero-800.avif 800w',
    );
    expect(selectorResult?.content).toContain(
      'src="https://93.184.216.34/media/hero-fallback.avif"',
    );
    expect(selectorResult?.content).toContain(
      'Comparison of AVIF vs WebP RD curves.',
    );
    expect(selectorResult?.content).toContain(
      'src="https://93.184.216.34/media/standalone-figure.avif"',
    );
    expect(selectorResult?.content).toContain(
      'src="https://93.184.216.34/media/figure-attr.avif"',
    );
    expect(selectorResult?.content).toContain(
      'src="https://93.184.216.34/media/inline-lazy.avif"',
    );
    expect(selectorResult?.content).not.toContain('wrong-thumb.jpg');
    expect(selectorResult?.content).not.toContain('tiny-thumb.jpg');
    expect(selectorResult?.content).not.toContain('enable JavaScript');

    // 2. Readability extraction (via fetchPublisherArticle without cssSelector) preserves .avif and <noscript> figures with 1 parseHTML call
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(mediaRichHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );

    linkedomTracker.parseHtmlCalls = 0;
    const readabilityResult = await fetchPublisherArticle(
      'https://93.184.216.34/posts/avif-story',
    );
    expect(linkedomTracker.parseHtmlCalls).toBe(1);
    expect(readabilityResult?.content).toContain(
      'https://93.184.216.34/media/hero-800.avif 800w',
    );
    expect(readabilityResult?.content).toContain(
      'src="https://93.184.216.34/media/hero-fallback.avif"',
    );
    expect(readabilityResult?.content).toContain(
      'src="https://93.184.216.34/media/standalone-figure.avif"',
    );
    expect(readabilityResult?.content).toContain(
      'src="https://93.184.216.34/media/inline-lazy.avif"',
    );
    expect(readabilityResult?.content).not.toContain('wrong-thumb.jpg');
    expect(readabilityResult?.content).not.toContain('enable JavaScript');
  });

  it('strips removeSelector matches on archive mirror snapshots and direct publisher fallbacks, and shares DOM pruning + 20-char gate in previewPublisherArticle in one parseHTML call', async () => {
    const snapshotHtml = `<!doctype html>
      <html style="background-color:#EEEEEE">
        <head><title>Archived Deep Dive</title></head>
        <body>
          <div id="HEADER">Archive toolbar</div>
          <div id="CONTENT">
            <article class="post-body">
              <h1>Archived Deep Dive</h1>
              <p>${'Clean archived investigative paragraph analyzing distributed consensus safety invariants. '.repeat(4)}</p>
              <div class="paywall-upsell"><p>Subscribe now for unlimited archive access and bonus newsletters!</p></div>
              <aside data-clutter="related"><p>Sponsored partner links you do not want saved.</p></aside>
            </article>
          </div>
        </body>
      </html>`;

    const directFallbackHtml = `<!doctype html>
      <html>
        <head><title>Direct Fallback Story</title></head>
        <body>
          <article class="post-body">
            <h1>Direct Fallback Story</h1>
            <p>${'Clean direct fallback paragraph recovered when all archive mirrors return 404. '.repeat(4)}</p>
            <div class="paywall-upsell"><p>Direct publisher upsell callout that should be stripped.</p></div>
          </article>
        </body>
      </html>`;

    // 1. Archive mirror snapshot strips removeSelector matches before Readability/selector extraction
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === 'https://archive.is/https://93.184.216.34/mirror-story') {
          return new Response(snapshotHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Not Found', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        });
      }),
    );

    const mirrorArchived = await fetchArchivedArticle(
      'https://93.184.216.34/mirror-story',
      'Archived Deep Dive',
      undefined,
      undefined,
      '.paywall-upsell, [data-clutter="related"]',
    );
    expect(mirrorArchived).not.toBeNull();
    expect(mirrorArchived?.content).toContain(
      'Clean archived investigative paragraph',
    );
    expect(mirrorArchived?.content).not.toContain('unlimited archive access');
    expect(mirrorArchived?.content).not.toContain('Sponsored partner links');

    // 2. Direct publisher fallback inside fetchArchivedArticle also strips removeSelector matches when mirrors 404
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === 'https://93.184.216.34/direct-story') {
          return new Response(directFallbackHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Not Found', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        });
      }),
    );

    const directArchived = await fetchArchivedArticle(
      'https://93.184.216.34/direct-story',
      'Direct Fallback Story',
      undefined,
      'article.post-body',
      '.paywall-upsell',
    );
    expect(directArchived).not.toBeNull();
    expect(directArchived?.content).toContain(
      'Clean direct fallback paragraph',
    );
    expect(directArchived?.content).not.toContain(
      'Direct publisher upsell callout',
    );

    // 3. previewPublisherArticle enforces DOM pruning (<nav>, [hidden], inline display:none) + 20-char gate in a single parseHTML pass
    const trickyPreviewHtml = `<!doctype html>
      <html>
        <head><title>Preview Parity Post</title></head>
        <body>
          <nav class="site-nav"><a href="/1">Section One Navigation</a> <a href="/2">Section Two Navigation</a></nav>
          <div class="hidden-attr" hidden><p>Hidden attribute teaser text well above twenty characters long.</p></div>
          <div class="hidden-style" style="display: none"><p>Inline display none teaser text well above twenty characters long.</p></div>
          <p class="short-byline">By Staff</p>
          <article>
            <h1>Preview Parity Post</h1>
            <p>${'Real editorial article body extracted by Readability fallback in the exact same parsed DOM. '.repeat(4)}</p>
          </article>
        </body>
      </html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(trickyPreviewHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );

    for (const selector of [
      'nav.site-nav',
      '.hidden-attr',
      '.hidden-style',
      '.short-byline',
    ]) {
      linkedomTracker.parseHtmlCalls = 0;
      const preview = await previewPublisherArticle(
        'https://93.184.216.34/preview-parity',
        { cssSelector: selector },
      );
      expect(linkedomTracker.parseHtmlCalls).toBe(1);
      expect(preview?.mode).toBe('readability');
      expect(preview?.usedFallback).toBe(true);
      expect(preview?.selectorMatches).toBe(1);
      expect(preview?.content).toContain('Real editorial article body');
    }
  });

  it('extracts valid publisher articles, selector previews, archive snapshots, and Jina payloads mentioning Cloudflare/reCAPTCHA/challenge prose while still rejecting real interstitials and cf-mitigated responses', async () => {
    const ordinaryPublisherHtml = `<!doctype html>
      <html>
        <head>
          <title>How Edge Caching Works</title>
          <script src="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js"></script>
          <script defer src="https://static.cloudflareinsights.com/beacon.min.js"></script>
          <script src="https://www.google.com/recaptcha/api.js"></script>
        </head>
        <body>
          <article class="post-body">
            <h1>How Edge Caching Works</h1>
            <p>Take just a moment to review how an ordinary publisher configures Cloudflare CDN rules, inspects a Ray ID in logs, and runs a routine security check before deploying.</p>
            <p>Comment forms on the page also load a reCAPTCHA widget and a Turnstile checkbox without turning the entire article into an interstitial.</p>
          </article>
          <div class="g-recaptcha" data-sitekey="abc"></div>
          <div class="cf-turnstile" data-sitekey="xyz"></div>
        </body>
      </html>`;

    expect(isCloudflareChallenge(ordinaryPublisherHtml)).toBe(false);

    // Long technical article (>1500 visible chars) quoting real interstitial phrases must not trigger full-page challenge detection
    const longTechnicalArticleHtml = `<!doctype html>
      <html>
        <head><title>Debugging Bot Mitigation</title></head>
        <body>
          <article>
            <h1>Debugging Bot Mitigation</h1>
            <p>Sometimes automated clients see "Checking your browser" or "Verify you are a human" or "Enable JavaScript and cookies to continue" when testing edge rules.</p>
            <p>${'Detailed engineering analysis of CDN caching, TLS handshakes, HTTP headers, and observability metrics across distributed edge pops. '.repeat(16)}</p>
          </article>
        </body>
      </html>`;
    expect(isCloudflareChallenge(longTechnicalArticleHtml)).toBe(false);

    // Real interstitials (structural markers with short text or challenge title, and prose interstitials) still trigger challenge detection
    const structuralInterstitialHtml = `<!doctype html>
      <html>
        <head><title>Just a moment...</title></head>
        <body>
          <div id="cf-browser-verification">
            <form id="challenge-form" action="/?__cf_chl_jschl_tk__=abc"></form>
            <script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script>
          </div>
          <noscript>Please enable JavaScript and cookies to continue.</noscript>
        </body>
      </html>`;
    expect(isCloudflareChallenge(structuralInterstitialHtml)).toBe(true);

    const captchaInterstitialHtml = `<!doctype html>
      <html>
        <head><title>Attention Required! | Cloudflare</title></head>
        <body>
          <h1>One more step</h1>
          <p>Please complete the security check to access example.com</p>
        </body>
      </html>`;
    expect(isCloudflareChallenge(captchaInterstitialHtml)).toBe(true);

    // Preview via HTML directly (both CSS selector and Readability fallback)
    const selectorPreview = previewHtmlWithSelectors(
      ordinaryPublisherHtml,
      'https://93.184.216.34/edge-caching',
      { cssSelector: 'article.post-body' },
    );
    expect(selectorPreview).not.toBeNull();
    expect(selectorPreview?.mode).toBe('selector');
    expect(selectorPreview?.content).toContain('Cloudflare CDN rules');
    expect(selectorPreview?.content).toContain('security check');

    const readabilityPreview = previewHtmlWithSelectors(
      ordinaryPublisherHtml,
      'https://93.184.216.34/edge-caching',
    );
    expect(readabilityPreview).not.toBeNull();
    expect(readabilityPreview?.mode).toBe('readability');
    expect(readabilityPreview?.content).toContain('Ray ID in logs');

    // Publisher extraction & preview over fetch succeed on ordinary page
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(ordinaryPublisherHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );
    const publisherDetailed = await fetchPublisherArticleDetailed(
      'https://93.184.216.34/edge-caching',
    );
    expect(publisherDetailed.failure).toBeUndefined();
    expect(publisherDetailed.article?.content).toContain(
      'Cloudflare CDN rules',
    );

    const fetchedPreview = await previewPublisherArticle(
      'https://93.184.216.34/edge-caching',
      { cssSelector: 'article.post-body' },
    );
    expect(fetchedPreview).not.toBeNull();
    expect(fetchedPreview?.content).toContain('reCAPTCHA widget');

    // Explicit cf-mitigated: challenge HTTP header records permanent challenge on both 403 and 200 responses
    for (const status of [403, 503, 200]) {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response('<html><body><p>Challenge</p></body></html>', {
              status,
              headers: {
                'content-type': 'text/html; charset=utf-8',
                'cf-mitigated': 'challenge',
              },
            }),
        ),
      );
      const mitigated = await fetchPublisherArticleDetailed(
        'https://93.184.216.34/mitigated',
      );
      expect(mitigated.article).toBeNull();
      expect(mitigated.failure).toMatchObject({
        reason: 'challenge',
        permanent: true,
        retryable: false,
      });

      const mitigatedPreview = await previewPublisherArticle(
        'https://93.184.216.34/mitigated',
      );
      expect(mitigatedPreview).toBeNull();
    }

    // Real interstitial HTML without cf-mitigated header still records permanent challenge
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(structuralInterstitialHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );
    const interstitialRes = await fetchPublisherArticleDetailed(
      'https://93.184.216.34/interstitial',
    );
    expect(interstitialRes.article).toBeNull();
    expect(interstitialRes.failure).toMatchObject({
      reason: 'challenge',
      permanent: true,
      retryable: false,
    });

    // Archive snapshot (#EEEEEE) whose extracted fragment mentions Cloudflare, security check, and "just a moment"
    const archiveSnapshotHtml = `<!doctype html>
      <html style="background-color:#EEEEEE">
        <head><title>Archived Edge Post</title></head>
        <body>
          <article>
            <h1>Archived Edge Post</h1>
            <p>Take just a moment to read why Cloudflare and reCAPTCHA appeared in our quarterly security check audit with Ray ID tracing enabled.</p>
            <p>Additional paragraph ensuring Readability extracts the full archived story cleanly without dropping the fragment.</p>
          </article>
        </body>
      </html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === 'https://archive.is/https://93.184.216.34/archived-edge') {
          return new Response(archiveSnapshotHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Not found', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        });
      }),
    );
    const archivedSnapshot = await fetchArchivedArticle(
      'https://93.184.216.34/archived-edge',
      'Fallback Title',
    );
    expect(archivedSnapshot).not.toBeNull();
    expect(archivedSnapshot?.content).toContain('quarterly security check');

    // Jina.ai fallback accepts valid markdown mentioning Cloudflare / security check / just a moment
    const validJinaMarkdown = [
      'Title: Understanding Edge Security',
      'URL Source: https://93.184.216.34/jina-edge',
      'Markdown Content:',
      'Take just a moment to read how Cloudflare handles edge routing, how engineers trace a Ray ID, and how a routine security check interacts with reCAPTCHA.',
      '',
      'More prose describing normal web infrastructure and deployment pipelines.',
    ].join('\n');
    expect(isJinaErrorPayload(validJinaMarkdown)).toBe(false);
    expect(
      isJinaErrorPayload(
        'Title: Just a moment...\nURL Source: https://example.com\nMarkdown Content:\nVerify you are a human',
      ),
    ).toBe(true);
    expect(
      isJinaErrorPayload(
        'Title: Example\nMarkdown Content:\nChecking your browser before accessing example.com. Enable JavaScript and cookies to continue.',
      ),
    ).toBe(true);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === 'https://r.jina.ai/https://93.184.216.34/jina-edge') {
          return new Response(validJinaMarkdown, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        }
        return new Response('Not found', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        });
      }),
    );
    const jinaArchived = await fetchArchivedArticle(
      'https://93.184.216.34/jina-edge',
      'Fallback Title',
    );
    expect(jinaArchived).not.toBeNull();
    expect(jinaArchived?.archiveUrl).toBe(
      'https://r.jina.ai/https://93.184.216.34/jina-edge',
    );
    expect(jinaArchived?.content).toContain('routine security check');

    // Bounded body validation rejects short challenge stubs but accepts valid prose mentioning challenge terms
    expect(
      isGarbageContent(
        '<p>Checking your browser before accessing example.com. Enable JavaScript and cookies to continue.</p>',
      ),
    ).toBe(true);
    expect(
      isGarbageContent(
        '<p>Take just a moment to inspect your Cloudflare Ray ID after the security check.</p>',
      ),
    ).toBe(false);

    // Linear-time guard on adversarial unclosed <script>/<style> inputs
    const unclosedScripts = '<script '.repeat(16_000) + '<style '.repeat(8_000);
    const start = performance.now();
    expect(isCloudflareChallenge(unclosedScripts)).toBe(false);
    expect(isGarbageContent(unclosedScripts)).toBe(true);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(50);
  });

  it('decodes non-UTF-8 publisher HTML via HTTP headers, meta tags, and unknown-charset fallback', async () => {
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

    // 1. Windows-1252 declared via HTTP Content-Type header
    const win1252Bytes = toBytes([
      '<!doctype html><html><head><title>Caf',
      0xe9,
      ' Report</title></head><body><article><h1>',
      0x93,
      'Caf',
      0xe9,
      ' ',
      0x97,
      ' Edition',
      0x94,
      '</h1><p>M',
      0xfc,
      'nchen correspondents reported a 5',
      0x80,
      ' ticket update for regional rail commuters across Bavaria this morning.</p><p>Additional editorial commentary ensures Readability extracts the complete article body without dropping the opening paragraph.</p></article></body></html>',
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(win1252Bytes, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=windows-1252' },
          }),
      ),
    );

    const win1252Article = await fetchPublisherArticle(
      'https://93.184.216.34/win1252',
    );
    expect(win1252Article).not.toBeNull();
    expect(win1252Article?.title).toBe('Café Report');
    expect(win1252Article?.content).toContain('“Café — Edition”');
    expect(win1252Article?.content).toContain('München');
    expect(win1252Article?.content).toContain('5€');
    expect(win1252Article?.content).not.toContain('\uFFFD');

    const win1252Preview = await previewPublisherArticle(
      'https://93.184.216.34/win1252',
    );
    expect(win1252Preview).not.toBeNull();
    expect(win1252Preview?.title).toBe('Café Report');
    expect(win1252Preview?.content).toContain('München');
    expect(win1252Preview?.content).toContain('5€');
    expect(win1252Preview?.content).not.toContain('\uFFFD');

    // 2. Shift_JIS declared via <meta charset="shift_jis">
    // 東京 = 0x93 0x8c 0x8b 0x9e, 日本語 = 0x93 0xfa 0x96 0x7b 0x8c 0xea, 記事 = 0x8b 0x4c 0x8e 0x96
    const shiftJisBytes = toBytes([
      '<!doctype html><html><head><meta charset="shift_jis"><title>',
      0x93,
      0x8c,
      0x8b,
      0x9e,
      ' ',
      0x8b,
      0x4c,
      0x8e,
      0x96,
      '</title></head><body><article><h1>',
      0x93,
      0x8c,
      0x8b,
      0x9e,
      ' ',
      0x8b,
      0x4c,
      0x8e,
      0x96,
      '</h1><p>',
      0x93,
      0xfa,
      0x96,
      0x7b,
      0x8c,
      0xea,
      ' publisher dispatch covering regional transit schedules and infrastructure upgrades in central districts.</p><p>Second paragraph with enough prose to guarantee clean article extraction across both fetch and preview paths.</p></article></body></html>',
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(shiftJisBytes, {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
      ),
    );

    const shiftJisArticle = await fetchPublisherArticle(
      'https://93.184.216.34/shift-jis',
    );
    expect(shiftJisArticle).not.toBeNull();
    expect(shiftJisArticle?.title).toBe('東京 記事');
    expect(shiftJisArticle?.content).toContain('日本語');
    expect(shiftJisArticle?.content).not.toContain('\uFFFD');

    const shiftJisPreview = await previewPublisherArticle(
      'https://93.184.216.34/shift-jis',
    );
    expect(shiftJisPreview).not.toBeNull();
    expect(shiftJisPreview?.title).toBe('東京 記事');
    expect(shiftJisPreview?.content).toContain('日本語');
    expect(shiftJisPreview?.content).not.toContain('\uFFFD');

    // 3. ISO-8859-1 declared via <meta http-equiv="Content-Type" ...>
    const iso88591Bytes = toBytes([
      '<!doctype html><html><head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"><title>R',
      0xe9,
      'sum',
      0xe9,
      ' Archive</title></head><body><article><h1>',
      0xdc,
      'ber Na',
      0xef,
      've Guide</h1><p>A thorough r',
      0xe9,
      'sum',
      0xe9,
      ' of historical typography and legacy character encodings priced at ',
      0xa3,
      '12 in print editions.</p><p>Further paragraphs provide ample context for Readability extraction and selector preview verification.</p></article></body></html>',
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(iso88591Bytes, {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
      ),
    );

    const isoArticle = await fetchPublisherArticle(
      'https://93.184.216.34/iso-8859-1',
    );
    expect(isoArticle).not.toBeNull();
    expect(isoArticle?.title).toBe('Résumé Archive');
    expect(isoArticle?.content).toContain('Über Naïve Guide');
    expect(isoArticle?.content).toContain('£12');
    expect(isoArticle?.content).not.toContain('\uFFFD');

    const isoPreview = await previewPublisherArticle(
      'https://93.184.216.34/iso-8859-1',
    );
    expect(isoPreview).not.toBeNull();
    expect(isoPreview?.title).toBe('Résumé Archive');
    expect(isoPreview?.content).toContain('Über Naïve Guide');
    expect(isoPreview?.content).toContain('£12');
    expect(isoPreview?.content).not.toContain('\uFFFD');

    // 4. Unknown charset header falls back cleanly to UTF-8 without throwing
    const utf8FallbackBytes = new TextEncoder().encode(
      '<!doctype html><html><head><title>Fallback Café</title></head><body><article><h1>Fallback Café</h1><p>Valid UTF-8 prose with naïve résumé accents and €20 pricing still decodes cleanly when the publisher sends an unrecognized charset label.</p><p>Additional paragraph ensuring Readability extracts the full fallback article body without errors.</p></article></body></html>',
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(utf8FallbackBytes, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=x-unknown-charset' },
          }),
      ),
    );

    const fallbackArticle = await fetchPublisherArticle(
      'https://93.184.216.34/unknown-charset',
    );
    expect(fallbackArticle).not.toBeNull();
    expect(fallbackArticle?.title).toBe('Fallback Café');
    expect(fallbackArticle?.content).toContain('naïve résumé accents and €20');
    expect(fallbackArticle?.content).not.toContain('\uFFFD');

    const fallbackPreview = await previewPublisherArticle(
      'https://93.184.216.34/unknown-charset',
    );
    expect(fallbackPreview).not.toBeNull();
    expect(fallbackPreview?.title).toBe('Fallback Café');
    expect(fallbackPreview?.content).toContain('naïve résumé accents and €20');
    expect(fallbackPreview?.content).not.toContain('\uFFFD');
  });
});

describe('HTML base[href] resolution in article extraction', () => {
  beforeEach(() => {
    linkedomTracker.parseHtmlCalls = 0;
    vi.spyOn(dns, 'lookup').mockImplementation(async (hostname: string) => {
      if (hostname.includes('private') || hostname.includes('127.0.0.1')) {
        return [{ address: '127.0.0.1', family: 4 }] as never;
      }
      return [{ address: '93.184.216.34', family: 4 }] as never;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const buildArticleHtml = (
    baseTag: string,
    pageUrl: string,
  ) => `<!doctype html>
    <html>
      <head>
        <title>Base Href Article</title>
        ${baseTag}
        <meta property="og:image" content="images/og-hero.jpg" />
      </head>
      <body>
        <article class="story-body">
          <h1>Base Href Article</h1>
          <p>
            First paragraph with enough prose to satisfy both CSS selector and Readability thresholds,
            linking to <a href="related/deep-dive.html">a related story</a> and
            <a href="${pageUrl}#section-2">same-page section</a>.
          </p>
          <p>
            Second paragraph with additional narrative context and an illustration showing how relative
            assets resolve against the validated document base URL cleanly.
          </p>
          <p>
            <img
              src="images/chart.png"
              srcset="images/chart-1x.png 1x, images/chart-2x.png 2x"
              alt="Chart"
            />
          </p>
          <p id="section-2">
            Third paragraph wrapping up the story body so Readability scores this container reliably
            without falling back or dropping media elements.
          </p>
        </article>
      </body>
    </html>`;

  it('resolves absolute, root-relative, and path-relative base href in previewHtmlWithSelectors and extractWithCssSelector', () => {
    const pageUrl = 'https://example.com/news/2026/post.html';
    const cases = [
      {
        label: 'absolute base href',
        baseTag: '<base href="https://cdn.example.org/editorial/2026/" />',
        expectedPrefix: 'https://cdn.example.org/editorial/2026/',
      },
      {
        label: 'root-relative base href',
        baseTag: '<base href="/static/articles/" />',
        expectedPrefix: 'https://example.com/static/articles/',
      },
      {
        label: 'path-relative base href',
        baseTag: '<base href="../shared/" />',
        expectedPrefix: 'https://example.com/news/shared/',
      },
    ];

    for (const testCase of cases) {
      const html = buildArticleHtml(testCase.baseTag, pageUrl);

      const selectorExtracted = extractWithCssSelector(
        html,
        pageUrl,
        'article.story-body',
      );
      expect(selectorExtracted, testCase.label).not.toBeNull();
      expect(selectorExtracted?.content, testCase.label).toContain(
        `href="${testCase.expectedPrefix}related/deep-dive.html"`,
      );
      expect(selectorExtracted?.content, testCase.label).toContain(
        `src="${testCase.expectedPrefix}images/chart.png"`,
      );
      expect(selectorExtracted?.content, testCase.label).toContain(
        `${testCase.expectedPrefix}images/chart-2x.png 2x`,
      );
      expect(selectorExtracted?.content, testCase.label).toContain(
        'href="#user-content-section-2"',
      );

      const selectorPreview = previewHtmlWithSelectors(html, pageUrl, {
        cssSelector: 'article.story-body',
      });
      expect(selectorPreview?.mode, testCase.label).toBe('selector');
      expect(selectorPreview?.content, testCase.label).toContain(
        `href="${testCase.expectedPrefix}related/deep-dive.html"`,
      );
      expect(selectorPreview?.content, testCase.label).toContain(
        `src="${testCase.expectedPrefix}images/chart.png"`,
      );
      expect(selectorPreview?.content, testCase.label).toContain(
        `${testCase.expectedPrefix}images/chart-1x.png 1x`,
      );
      expect(selectorPreview?.content, testCase.label).toContain(
        'href="#user-content-section-2"',
      );

      const readabilityPreview = previewHtmlWithSelectors(html, pageUrl);
      expect(readabilityPreview?.mode, testCase.label).toBe('readability');
      expect(readabilityPreview?.content, testCase.label).toContain(
        `href="${testCase.expectedPrefix}related/deep-dive.html"`,
      );
      expect(readabilityPreview?.content, testCase.label).toContain(
        `src="${testCase.expectedPrefix}images/chart.png"`,
      );
      expect(readabilityPreview?.content, testCase.label).toContain(
        `${testCase.expectedPrefix}images/chart-2x.png 2x`,
      );
      expect(readabilityPreview?.content, testCase.label).toContain(
        'href="#user-content-section-2"',
      );
    }
  });

  it('resolves validated base href for og:image, CSS selector, and Readability in fetchPublisherArticle', async () => {
    const pageUrl = 'https://93.184.216.34/news/2026/post.html';
    const html = buildArticleHtml('<base href="../shared/" />', pageUrl);

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(html, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    );

    const readabilityResult = await fetchPublisherArticle(pageUrl);
    expect(readabilityResult).not.toBeNull();
    expect(readabilityResult?.finalUrl).toBe(pageUrl);
    expect(readabilityResult?.imageUrl).toBe(
      'https://93.184.216.34/news/shared/images/og-hero.jpg',
    );
    expect(readabilityResult?.content).toContain(
      'href="https://93.184.216.34/news/shared/related/deep-dive.html"',
    );
    expect(readabilityResult?.content).toContain(
      'src="https://93.184.216.34/news/shared/images/chart.png"',
    );
    expect(readabilityResult?.content).toContain(
      'https://93.184.216.34/news/shared/images/chart-2x.png 2x',
    );
    expect(readabilityResult?.content).toContain(
      'href="#user-content-section-2"',
    );

    const selectorResult = await fetchPublisherArticle(
      pageUrl,
      undefined,
      'article.story-body',
    );
    expect(selectorResult?.selectorMatched).toBe(true);
    expect(selectorResult?.imageUrl).toBe(
      'https://93.184.216.34/news/shared/images/og-hero.jpg',
    );
    expect(selectorResult?.content).toContain(
      'href="https://93.184.216.34/news/shared/related/deep-dive.html"',
    );
    expect(selectorResult?.content).toContain(
      'src="https://93.184.216.34/news/shared/images/chart.png"',
    );
    expect(selectorResult?.content).toContain('href="#user-content-section-2"');
  });

  it('uses only the first head base[href] and ignores body base tags or unsafe base hrefs', async () => {
    const pageUrl = 'https://93.184.216.34/news/2026/post.html';

    // Multiple <base> tags: first head base[href] wins
    const multiBaseHtml = buildArticleHtml(
      '<base target="_blank" /><base href="/first-base/" /><base href="/second-base/" />',
      pageUrl,
    );
    const multiPreview = previewHtmlWithSelectors(multiBaseHtml, pageUrl);
    expect(multiPreview?.content).toContain(
      'href="https://93.184.216.34/first-base/related/deep-dive.html"',
    );
    expect(multiPreview?.content).not.toContain('/second-base/');

    // <base> outside <head> is ignored
    const bodyBaseHtml = `<!doctype html>
      <html>
        <head><title>Body Base</title></head>
        <body>
          <base href="https://cdn.example.org/ignored/" />
          <article class="story-body">
            <p>First paragraph with enough narrative prose for Readability extraction and <a href="local.html">a local link</a>.</p>
            <p>Second paragraph adding more sentences to ensure Readability keeps the full article body intact.</p>
            <p>Third paragraph concluding the story with an image <img src="pic.png" alt="pic" />.</p>
          </article>
        </body>
      </html>`;
    const bodyBasePreview = previewHtmlWithSelectors(bodyBaseHtml, pageUrl);
    expect(bodyBasePreview?.content).toContain(
      'href="https://93.184.216.34/news/2026/local.html"',
    );
    expect(bodyBasePreview?.content).not.toContain('cdn.example.org');

    // Unsafe and empty base href values fall back to pageUrl
    const unsafeBases = [
      '<base href="http://127.0.0.1/internal/" />',
      '<base href="http://localhost:8080/internal/" />',
      '<base href="http://169.254.169.254/latest/" />',
      '<base href="javascript:alert(1)" />',
      '<base href="data:text/html,evil" />',
      '<base href="   " />',
    ];

    for (const unsafeBaseTag of unsafeBases) {
      const html = buildArticleHtml(unsafeBaseTag, pageUrl);

      const selectorPreview = previewHtmlWithSelectors(html, pageUrl, {
        cssSelector: 'article.story-body',
      });
      expect(selectorPreview?.content, unsafeBaseTag).toContain(
        'href="https://93.184.216.34/news/2026/related/deep-dive.html"',
      );
      expect(selectorPreview?.content, unsafeBaseTag).not.toContain(
        '127.0.0.1',
      );

      const readabilityPreview = previewHtmlWithSelectors(html, pageUrl);
      expect(readabilityPreview?.content, unsafeBaseTag).toContain(
        'href="https://93.184.216.34/news/2026/related/deep-dive.html"',
      );
      expect(readabilityPreview?.content, unsafeBaseTag).toContain(
        'src="https://93.184.216.34/news/2026/images/chart.png"',
      );
      expect(readabilityPreview?.content, unsafeBaseTag).not.toContain(
        '127.0.0.1',
      );
      expect(readabilityPreview?.content, unsafeBaseTag).not.toContain(
        '169.254.169.254',
      );
      expect(readabilityPreview?.content, unsafeBaseTag).not.toContain(
        'localhost',
      );

      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(html, {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            }),
        ),
      );
      const publisherResult = await fetchPublisherArticle(pageUrl);
      expect(publisherResult?.imageUrl, unsafeBaseTag).toBe(
        'https://93.184.216.34/news/2026/images/og-hero.jpg',
      );
      expect(publisherResult?.content, unsafeBaseTag).not.toContain(
        '127.0.0.1',
      );
    }
  });

  it('honors validated base href in fetchArchivedArticle direct fallback while isolating archive mirror snapshots', async () => {
    const originalUrl = 'https://93.184.216.34/news/2026/post.html';
    const directHtml = buildArticleHtml(
      '<base href="https://cdn.example.org/direct-base/" />',
      originalUrl,
    );

    // 1. Direct-origin fallback honors validated <base href>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === originalUrl) {
          return new Response(directHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Not found', {
          status: 404,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    const directFallback = await fetchArchivedArticle(
      originalUrl,
      'Fallback Title',
    );
    expect(directFallback).not.toBeNull();
    expect(directFallback?.archiveUrl).toBe(originalUrl);
    expect(directFallback?.imageUrl).toBe(
      'https://cdn.example.org/direct-base/images/og-hero.jpg',
    );
    expect(directFallback?.content).toContain(
      'href="https://cdn.example.org/direct-base/related/deep-dive.html"',
    );
    expect(directFallback?.content).toContain(
      'src="https://cdn.example.org/direct-base/images/chart.png"',
    );

    // 2. Archive mirror snapshots ignore <base href> (both public and private) and resolve against mirror URL
    const mirrorSnapshotUrl = `https://archive.is/${originalUrl}`;
    const mirrorHtmlWithPublicBase = `<!doctype html>
      <html style="background-color:#EEEEEE">
        <head>
          <title>Mirror Snapshot</title>
          <base href="https://origin.example.org/should-not-override/" />
          <meta property="og:image" content="/mirror-assets/og.jpg" />
        </head>
        <body>
          <article>
            <h1>Mirror Snapshot</h1>
            <p>First mirror paragraph with rich prose so Readability extracts this archived snapshot reliably and links to <a href="/mirror-assets/doc.html">mirror doc</a>.</p>
            <p>Second mirror paragraph with additional sentences and an archived image <img src="/mirror-assets/photo.png" alt="photo" />.</p>
            <p>Third mirror paragraph wrapping up the archived content cleanly.</p>
          </article>
        </body>
      </html>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('https://archive.is/')) {
          const response = new Response(mirrorHtmlWithPublicBase, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
          Object.defineProperty(response, 'url', {
            value: mirrorSnapshotUrl,
          });
          return response;
        }
        return new Response('Not found', {
          status: 404,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    const mirrorArticle = await fetchArchivedArticle(
      originalUrl,
      'Fallback Title',
    );
    expect(mirrorArticle).not.toBeNull();
    expect(mirrorArticle?.archiveUrl).toBe(mirrorSnapshotUrl);
    expect(mirrorArticle?.imageUrl).toBe(
      'https://archive.is/mirror-assets/og.jpg',
    );
    expect(mirrorArticle?.content).toContain(
      'href="https://archive.is/mirror-assets/doc.html"',
    );
    expect(mirrorArticle?.content).toContain(
      'src="https://archive.is/mirror-assets/photo.png"',
    );
    expect(mirrorArticle?.content).not.toContain('should-not-override');

    // 3. Archive mirror snapshot with unsafe private <base href> still strips <base> before Readability
    const mirrorHtmlWithPrivateBase = mirrorHtmlWithPublicBase.replace(
      'https://origin.example.org/should-not-override/',
      'http://127.0.0.1/internal/',
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('https://archive.is/')) {
          const response = new Response(mirrorHtmlWithPrivateBase, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
          Object.defineProperty(response, 'url', {
            value: mirrorSnapshotUrl,
          });
          return response;
        }
        return new Response('Not found', {
          status: 404,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    const safeMirrorArticle = await fetchArchivedArticle(
      originalUrl,
      'Fallback Title',
    );
    expect(safeMirrorArticle).not.toBeNull();
    expect(safeMirrorArticle?.imageUrl).toBe(
      'https://archive.is/mirror-assets/og.jpg',
    );
    expect(safeMirrorArticle?.content).toContain(
      'href="https://archive.is/mirror-assets/doc.html"',
    );
    expect(safeMirrorArticle?.content).not.toContain('127.0.0.1');
  });
});
