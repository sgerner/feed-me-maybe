import dns from 'node:dns/promises';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

const pollerMocks = vi.hoisted(() => ({
  wakePoller: vi.fn(),
  scheduleNextPoll: vi.fn(),
}));

vi.mock('#lib/server/poller.ts', () => pollerMocks);

const SAMPLE_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Canonical Publisher Feed</title>
    <link>https://canonical.example</link>
    <description>Updated stream</description>
    <item>
      <guid>post-1</guid>
      <title>First Canonical Story</title>
      <link>https://canonical.example/posts/1</link>
    </item>
  </channel>
</rss>`;

describe('normal feed edit path with real fetchFeed/fetchSafe redirect handling and distinct suspension state', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-redirect-edit-');
  });

  beforeEach(async () => {
    testDb.reset();
    const { clearFeedPreviewCache } =
      await import('#lib/server/feed-preview.ts');
    clearFeedPreviewCache();
    pollerMocks.wakePoller.mockReset();
    pollerMocks.scheduleNextPoll.mockReset();
    vi.spyOn(dns, 'lookup').mockImplementation(
      async () => [{ address: '8.8.8.8', family: 4 }] as never,
    );
  });

  afterAll(() => {
    testDb.cleanup();
  });

  function patchEvent(id: string, body: unknown) {
    return {
      request: new Request(`http://localhost/api/feeds/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      locals: { sessionId: 'session-1' },
      params: { id },
    } as never;
  }

  it('aborts live 301/308 redirect loops during normal Feed Settings PATCH without mutating feed state or credentials', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    const existingCols = new Set(
      (
        db.prepare('PRAGMA table_info(feeds)').all() as Array<{ name: string }>
      ).map((col) => col.name),
    );
    for (const col of ['auth_username', 'auth_password', 'cookie_header']) {
      if (!existingCols.has(col)) {
        db.exec(`ALTER TABLE feeds ADD COLUMN ${col} TEXT DEFAULT ''`);
      }
    }

    db.prepare(
      `INSERT INTO feeds (
         id, url, title, category, enabled, error_count, poll_suspended_reason,
         last_http_status, last_error, last_fetch_status,
         auth_username, auth_password, cookie_header, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 1, 1, 'auth_redirect', 200, 'Interrupted auth redirect', 'error', 'alice', 'enc-pw', 'sid=1', ?, ?)`,
    ).run(
      'feed-loop-edit',
      'https://origin-a.example/rss.xml',
      'Loop Candidate',
      'Security',
      now,
      now,
    );

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'https://loop-b.example/feed.xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 308,
          headers: { location: 'https://loop-a.example/feed.xml' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const res = await PATCH(
      patchEvent('feed-loop-edit', {
        url: 'https://loop-a.example/feed.xml',
        category: 'Security',
        enabled: true,
        open_mode: null,
        use_proxy: false,
        fetch_full_text: false,
        css_selector: '',
        poll_interval_mins: null,
      }),
    );

    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: 'Redirect loop detected' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      db
        .prepare(
          'SELECT url, enabled, poll_suspended_reason, auth_username, auth_password, cookie_header FROM feeds WHERE id = ?',
        )
        .get('feed-loop-edit'),
    ).toEqual({
      url: 'https://origin-a.example/rss.xml',
      enabled: 1,
      poll_suspended_reason: 'auth_redirect',
      auth_username: 'alice',
      auth_password: 'enc-pw',
      cookie_header: 'sid=1',
    });
  });

  it('completes interrupted multi-hop auth_redirect and duplicate_redirect migrations through the real fetchSafe/fetchFeed PATCH path', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH, DELETE } = await import('./[id]/+server');
    const db = getDb();
    const now = Date.now();

    const existingCols = new Set(
      (
        db.prepare('PRAGMA table_info(feeds)').all() as Array<{ name: string }>
      ).map((col) => col.name),
    );
    for (const col of ['auth_username', 'auth_password', 'cookie_header']) {
      if (!existingCols.has(col)) {
        db.exec(`ALTER TABLE feeds ADD COLUMN ${col} TEXT DEFAULT ''`);
      }
    }

    db.prepare(
      `INSERT INTO feeds (
         id, url, redirected_from_url, title, category, enabled, error_count,
         poll_suspended_reason, last_http_status, last_error, last_fetch_status,
         auth_username, auth_password, cookie_header, created_at, updated_at
       ) VALUES
         ('auth-hop', 'https://hop-b.example/rss.xml', 'https://hop-a.example/rss.xml', 'Hop B Feed', 'Tech', 1, 1, 'auth_redirect', 200, 'Cross-origin redirect', 'error', 'bob', 'enc-secret', 'c=1', ?, ?),
         ('dup-owner', 'https://canonical.example/feed.xml', NULL, 'Canonical Owner', 'Tech', 1, 0, NULL, 200, '', 'success', '', '', '', ?, ?),
         ('dup-interrupted', 'https://legacy-alias.example/rss.xml', NULL, 'Legacy Alias', 'Tech', 1, 1, 'duplicate_redirect', 200, 'Duplicate redirect', 'error', '', '', '', ?, ?)`,
    ).run(now, now, now, now, now, now);

    // 1a. Routine metadata save on auth_redirect returns 200 without live discovery and keeps stored credentials intact
    const untouchedFetch = vi.fn();
    vi.stubGlobal('fetch', untouchedFetch);

    const metadataOnlyRes = await PATCH(
      patchEvent('auth-hop', {
        category: 'Security',
        title: 'Hop B Organized',
      }),
    );
    expect(metadataOnlyRes.status).toBe(200);
    expect(untouchedFetch).not.toHaveBeenCalled();
    expect((await metadataOnlyRes.json()).feed).toMatchObject({
      url: 'https://hop-b.example/rss.xml',
      category: 'Security',
      title: 'Hop B Organized',
      poll_suspended_reason: 'auth_redirect',
    });

    // 1b. Confirming multi-hop auth_redirect retries cross-origin target directly with authorized credentials when stripped redirect hop returns 401, retains credentials, and keeps hop-a provenance
    const seenAuthCalls: Array<{ url: string; headers: Headers }> = [];
    const authFetch = vi
      .fn()
      .mockImplementation(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const reqUrl =
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const headers = new Headers(init?.headers);
          seenAuthCalls.push({ url: reqUrl, headers });
          if (reqUrl === 'https://hop-b.example/rss.xml') {
            return new Response(null, {
              status: 301,
              headers: { location: 'https://hop-c.example/feed.xml' },
            });
          }
          if (
            reqUrl === 'https://hop-c.example/feed.xml' &&
            !headers.get('authorization')
          ) {
            return new Response('Unauthorized', { status: 401 });
          }
          return new Response(SAMPLE_RSS, {
            status: 200,
            headers: {
              'content-type': 'application/rss+xml; charset=utf-8',
              etag: '"hop-c-v1"',
            },
          });
        },
      );
    vi.stubGlobal('fetch', authFetch);

    const authRes = await PATCH(
      patchEvent('auth-hop', {
        confirm_redirect: true,
      }),
    );
    expect(authRes.status).toBe(200);
    const authBody = await authRes.json();
    expect(authBody.feed).toMatchObject({
      url: 'https://hop-c.example/feed.xml',
      redirected_from_url: 'https://hop-a.example/rss.xml',
      poll_suspended_reason: null,
      last_http_status: null,
      last_fetch_status: 'success',
      error_count: 0,
      enabled: 1,
    });
    expect(authBody.health.status).toBe('healthy');
    expect(
      seenAuthCalls.some(
        (call) =>
          call.url === 'https://hop-c.example/feed.xml' &&
          Boolean(call.headers.get('authorization')) &&
          call.headers.get('cookie') === 'c=1',
      ),
    ).toBe(true);
    expect(
      db
        .prepare(
          'SELECT auth_username, auth_password, cookie_header FROM feeds WHERE id = ?',
        )
        .get('auth-hop'),
    ).toEqual({
      auth_username: 'bob',
      auth_password: 'enc-secret',
      cookie_header: 'c=1',
    });
    expect(
      db
        .prepare('SELECT COUNT(*) FROM articles WHERE feed_id = ?')
        .pluck()
        .get('auth-hop'),
    ).toBe(1);

    // 2. Interrupted duplicate_redirect allows metadata saves without live discovery, returns 409 on confirm_redirect while colliding owner exists, then migrates cleanly after owner deletion
    const dupMetaRes = await PATCH(
      patchEvent('dup-interrupted', {
        category: 'Archive',
      }),
    );
    expect(dupMetaRes.status).toBe(200);

    const dupFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 308,
          headers: { location: 'https://canonical.example/feed.xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(SAMPLE_RSS, {
          status: 200,
          headers: { 'content-type': 'application/rss+xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 308,
          headers: { location: 'https://canonical.example/feed.xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(SAMPLE_RSS, {
          status: 200,
          headers: { 'content-type': 'application/rss+xml' },
        }),
      );
    vi.stubGlobal('fetch', dupFetch);

    const conflictRes = await PATCH(
      patchEvent('dup-interrupted', {
        confirm_redirect: true,
      }),
    );
    expect(conflictRes.status).toBe(409);

    const deleteOwnerRes = await DELETE({
      locals: { sessionId: 'session-1' },
      params: { id: 'dup-owner' },
    } as never);
    expect(deleteOwnerRes.status).toBe(200);

    const resolvedRes = await PATCH(
      patchEvent('dup-interrupted', {
        confirm_redirect: true,
      }),
    );
    expect(resolvedRes.status).toBe(200);
    const resolvedBody = await resolvedRes.json();
    expect(resolvedBody.feed).toMatchObject({
      url: 'https://canonical.example/feed.xml',
      redirected_from_url: 'https://legacy-alias.example/rss.xml',
      poll_suspended_reason: null,
      last_http_status: null,
      last_fetch_status: 'success',
      error_count: 0,
      enabled: 1,
    });

    // 3. Interrupted auth_redirect where publisher rolled back the redirect on the existing URL clears suspension while keeping same-origin credentials intact
    db.prepare(
      `INSERT INTO feeds (
         id, url, title, category, enabled, error_count,
         poll_suspended_reason, last_http_status, last_error, last_fetch_status,
         auth_username, auth_password, cookie_header, created_at, updated_at
       ) VALUES ('auth-rolled-back', 'https://same-origin.example/rss.xml', 'Rolled Back Feed', 'Tech', 1, 1, 'auth_redirect', 200, 'Cross-origin redirect', 'error', 'carol', 'enc-carol', 'sid=2', ?, ?)`,
    ).run(now, now);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(SAMPLE_RSS, {
          status: 200,
          headers: { 'content-type': 'application/rss+xml' },
        }),
      ),
    );

    const rolledBackRes = await PATCH(
      patchEvent('auth-rolled-back', {
        confirm_redirect: true,
      }),
    );
    expect(rolledBackRes.status).toBe(200);
    const rolledBackBody = await rolledBackRes.json();
    expect(rolledBackBody.feed).toMatchObject({
      url: 'https://same-origin.example/rss.xml',
      poll_suspended_reason: null,
      last_fetch_status: 'success',
      error_count: 0,
      enabled: 1,
    });
    expect(
      db
        .prepare(
          'SELECT auth_username, auth_password, cookie_header FROM feeds WHERE id = ?',
        )
        .get('auth-rolled-back'),
    ).toEqual({
      auth_username: 'carol',
      auth_password: 'enc-carol',
      cookie_header: 'sid=2',
    });
  });

  it('keeps suspended state distinct from disabled feeds during normal Feed Settings metadata edits and batch enable with #196 Retry-After deadlines', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getJob } = await import('#lib/server/feed/job-queue.ts');
    const resumeMod = await import('#lib/server/feed/resume.ts');
    const { PATCH } = await import('./[id]/+server');
    const { POST: batchPost } = await import('./batch/+server');
    const db = getDb();
    const now = Date.now();
    const publisherDeadline = now + 5 * 3_600_000;

    db.prepare(
      `INSERT INTO feeds (
         id, url, title, category, enabled, error_count,
         poll_suspended_reason, last_http_status, last_error, last_fetch_status,
         created_at, updated_at
       ) VALUES
         ('susp-410-meta', 'https://retired.example/rss.xml', 'Retired Blog', 'Tech', 1, 1, 'gone_410', 410, 'HTTP error 410 (Gone)', 'error', ?, ?),
         ('susp-err-batch', 'https://throttled.example/rss.xml', 'Throttled Feed', 'News', 1, 10, 'error_limit', 429, 'HTTP 429', 'error', ?, ?),
         ('disabled-batch', 'https://paused.example/rss.xml', 'Paused Feed', 'News', 0, 2, NULL, 500, 'HTTP 500', 'error', ?, ?)`,
    ).run(now, now, now, now, now, now);

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('susp-batch-retry-job', 'feed_fetch', 'queued', ?, ?, 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'susp-err-batch', force: false }),
      JSON.stringify({ retryAt: publisherDeadline }),
      publisherDeadline,
      now,
    );

    const { getFeedHealth } = await import('#lib/server/feed-management.ts');
    const resumeSpy = vi.spyOn(resumeMod, 'reconcileResumedFeeds');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    // Unforced Retry-After placeholder job on a suspended feed does not mask suspended status
    expect(getFeedHealth('susp-err-batch')).toMatchObject({
      status: 'suspended',
      pollSuspendedReason: 'error_limit',
      activeJob: null,
      nextDueAt: null,
    });

    // 1. Saving normal Feed Settings form with unchanged URL & enabled: true on a gone_410 feed updates metadata WITHOUT clearing suspension or running reconcileResumedFeeds
    const metaPatchRes = await PATCH(
      patchEvent('susp-410-meta', {
        url: 'https://retired.example/rss.xml',
        title: 'Retired Blog (Archived)',
        category: 'Archive',
        enabled: true,
        open_mode: 'tab',
        use_proxy: false,
        fetch_full_text: false,
        css_selector: 'article.main',
        poll_interval_mins: 120,
      }),
    );
    expect(metaPatchRes.status).toBe(200);
    const metaBody = await metaPatchRes.json();
    expect(metaBody.feed).toMatchObject({
      title: 'Retired Blog (Archived)',
      category: 'Archive',
      open_mode: 'tab',
      css_selector: 'article.main',
      poll_interval_mins: 120,
      enabled: 1,
      poll_suspended_reason: 'gone_410',
      last_http_status: 410,
      error_count: 1,
      last_error: 'HTTP error 410 (Gone)',
    });
    expect(metaBody.health.status).toBe('suspended');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resumeSpy).not.toHaveBeenCalled();

    // 2. Batch enable reconciles only truly disabled feeds (enabled = 0 -> 1), while queuing a forced fetch for already-enabled suspended feeds and honoring #196 retryAt
    const batchRes = await batchPost({
      request: new Request('http://localhost/api/feeds/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          feedIds: ['susp-err-batch', 'disabled-batch'],
          action: 'enable',
        }),
      }),
      locals: { sessionId: 'session-1' },
    } as never);
    expect(batchRes.status).toBe(200);
    expect(resumeSpy).toHaveBeenCalledTimes(1);
    expect(resumeSpy.mock.calls[0]?.[0]).toEqual(['disabled-batch']);
    expect(getJob('susp-batch-retry-job')).toMatchObject({
      status: 'queued',
      scheduledAt: publisherDeadline,
      payload: { feedId: 'susp-err-batch', force: true },
      result: { retryAt: publisherDeadline },
    });
    expect(getFeedHealth('susp-err-batch')).toMatchObject({
      status: 'queued',
      pollSuspendedReason: 'error_limit',
      lastHttpStatus: 429,
      nextDueAt: publisherDeadline,
      activeJob: {
        id: 'susp-batch-retry-job',
        status: 'queued',
        scheduledAt: publisherDeadline,
      },
    });
  });

  it('auto-suspends on 10th consecutive 429 while preserving #196 Retry-After floor for manual refresh, and allows disabling an interrupted redirect feed without outbound fetches', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getFeedHealth } = await import('#lib/server/feed-management.ts');
    const { enqueueFeedFetch, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const { PATCH } = await import('./[id]/+server');
    const { POST: refreshPost, GET: refreshGet } =
      await import('./[id]/refresh/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
         id, url, title, category, enabled, error_count,
         poll_suspended_reason, created_at, updated_at
       ) VALUES
         ('susp-10th-429', 'https://rate-limited.example/rss.xml?api_key=secret-196', 'Rate Limited', 'Tech', 1, 9, NULL, ?, ?),
         ('auth-disable-only', 'https://private-origin.example/rss.xml', 'Private Origin', 'Tech', 1, 1, 'auth_redirect', ?, ?)`,
    ).run(now, now, now, now);

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response('Too Many Requests', {
        status: 429,
        headers: { 'retry-after': '3600' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const pollJob = enqueueFeedFetch('susp-10th-429', { now });
    await runDueJobs({ now, maxJobs: 1 });

    // Suspended after 10th error: unforced Retry-After job preserves floor without reporting feed as actively queued
    const suspendedHealth = getFeedHealth('susp-10th-429');
    expect(suspendedHealth).toMatchObject({
      status: 'suspended',
      enabled: true,
      pollSuspendedReason: 'error_limit',
      lastHttpStatus: 429,
      errorCount: 10,
      activeJob: null,
      nextDueAt: null,
    });

    const beforeForceStatus = await refreshGet({
      locals: { sessionId: 'session-1' },
      params: { id: 'susp-10th-429' },
      url: new URL('http://localhost/api/feeds/susp-10th-429/refresh'),
    } as never);
    const beforeForceBody = await beforeForceStatus.json();
    expect(beforeForceBody.health.status).toBe('suspended');
    expect(beforeForceBody.job.id).toBe(pollJob.id);
    const retryDeadline = beforeForceBody.job.result.retryAt as number;
    expect(retryDeadline).toBeGreaterThan(now + 3_500_000);

    // Manual Retry promotes the existing Retry-After job to force=true while honoring the #196 deadline
    const manualRetryRes = await refreshPost({
      request: new Request('http://localhost/api/feeds/susp-10th-429/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      }),
      locals: { sessionId: 'session-1' },
      params: { id: 'susp-10th-429' },
    } as never);
    expect(manualRetryRes.status).toBe(202);
    const manualRetryBody = await manualRetryRes.json();
    expect(manualRetryBody.job).toMatchObject({
      id: pollJob.id,
      status: 'queued',
      scheduledAt: retryDeadline,
      payload: { feedId: 'susp-10th-429', force: true },
    });
    expect(manualRetryBody.health).toMatchObject({
      status: 'queued',
      pollSuspendedReason: 'error_limit',
      nextDueAt: retryDeadline,
      activeJob: {
        id: pollJob.id,
        status: 'queued',
        scheduledAt: retryDeadline,
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Disabling an auth_redirect feed via normal Feed Settings (unchanged URL, enabled: false) does not trigger outbound discovery
    fetchMock.mockClear();
    const disableRes = await PATCH(
      patchEvent('auth-disable-only', {
        url: 'https://private-origin.example/rss.xml',
        category: 'Tech',
        enabled: false,
        open_mode: null,
        use_proxy: false,
        fetch_full_text: false,
        css_selector: '',
        poll_interval_mins: null,
      }),
    );
    expect(disableRes.status).toBe(200);
    const disableBody = await disableRes.json();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(disableBody.feed).toMatchObject({
      url: 'https://private-origin.example/rss.xml',
      enabled: 0,
      poll_suspended_reason: 'auth_redirect',
    });
    expect(disableBody.health.status).toBe('disabled');
  });

  it('adopts pendingRedirectUrl from source_metadata with new credentials while keeping original redirected_from_url history, and preserves gone_410 across batch retry/enable during HTTP 503 outages', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { protectFeedSecret, revealFeedSecret } =
      await import('#lib/server/feed-auth.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { PATCH } = await import('./[id]/+server');
    const { POST: batchPost } = await import('./batch/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
         id, url, redirected_from_url, title, category, enabled, error_count,
         auth_username, auth_password, cookie_header,
         poll_suspended_reason, last_http_status, last_error, last_fetch_status,
         source_metadata, created_at, updated_at
       ) VALUES
         ('adopt-meta-feed', 'https://mid-origin.example/rss.xml', 'https://first-origin.example/rss.xml', 'Migrated Member Feed', 'Tech', 1, 1,
          'legacy-user', ?, ?,
          'auth_redirect', 401, 'Cross-origin redirect requires reauthorization', 'error',
          ?, ?, ?),
         ('gone-410-outage', 'https://retired-origin.example/feed.xml', NULL, 'Retired Feed', 'News', 1, 1,
          '', '', '',
          'gone_410', 410, 'HTTP error 410', 'error',
          '{}', ?, ?)`,
    ).run(
      protectFeedSecret('legacy-password'),
      protectFeedSecret('legacy_sid=old-origin-cookie'),
      JSON.stringify({
        pendingRedirectUrl: 'https://target-origin.example/alias.xml',
      }),
      now,
      now,
      now,
      now,
    );

    const observedOutbound: Array<{
      url: string;
      authorization: string | null;
      cookie: string | null;
    }> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const reqUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const headers = new Headers(init?.headers);
        observedOutbound.push({
          url: reqUrl,
          authorization: headers.get('authorization'),
          cookie: headers.get('cookie'),
        });
        if (reqUrl === 'https://target-origin.example/alias.xml') {
          return new Response(null, {
            status: 301,
            headers: { location: 'https://target-origin.example/private.xml' },
          });
        }
        if (reqUrl === 'https://target-origin.example/private.xml') {
          return new Response(
            '<?xml version="1.0"?><rss version="2.0"><channel><title>Adopted Member Stream</title><item><guid>a-1</guid><title>Adopted Item</title><link>https://target-origin.example/posts/1</link></item></channel></rss>',
            { status: 200, headers: { 'content-type': 'application/rss+xml' } },
          );
        }
        if (reqUrl === 'https://retired-origin.example/feed.xml') {
          return new Response('Service Unavailable', { status: 503 });
        }
        return new Response('Not Found', { status: 404 });
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    // 1. Adopting target URL + submitting a new cookie stores encrypted cookie, clears unsubmitted old Basic Auth without forwarding it, clears pendingRedirectUrl, and preserves original redirected_from_url
    const adoptRes = await PATCH(
      patchEvent('adopt-meta-feed', {
        url: 'https://target-origin.example/alias.xml',
        cookie_header: 'target_sid=fresh-member-cookie',
      }),
    );
    expect(adoptRes.status).toBe(200);
    expect(observedOutbound).toEqual([
      {
        url: 'https://target-origin.example/alias.xml',
        authorization: null,
        cookie: 'target_sid=fresh-member-cookie',
      },
      {
        url: 'https://target-origin.example/private.xml',
        authorization: null,
        cookie: 'target_sid=fresh-member-cookie',
      },
    ]);

    const storedAdopted = db
      .prepare(
        'SELECT url, redirected_from_url, auth_username, auth_password, cookie_header, poll_suspended_reason, source_metadata FROM feeds WHERE id = ?',
      )
      .get('adopt-meta-feed') as {
      url: string;
      redirected_from_url: string | null;
      auth_username: string;
      auth_password: string;
      cookie_header: string;
      poll_suspended_reason: string | null;
      source_metadata: string;
    };
    expect(storedAdopted).toMatchObject({
      url: 'https://target-origin.example/private.xml',
      redirected_from_url: 'https://first-origin.example/rss.xml',
      auth_username: '',
      auth_password: '',
      poll_suspended_reason: null,
      source_metadata: '{}',
    });
    expect(storedAdopted.cookie_header).not.toBe(
      'target_sid=fresh-member-cookie',
    );
    expect(revealFeedSecret(storedAdopted.cookie_header)).toBe(
      'target_sid=fresh-member-cookie',
    );

    // 2. Running batch retry and batch enable on a gone_410 feed during an HTTP 503 outage preserves poll_suspended_reason as gone_410
    for (const action of ['retry', 'enable'] as const) {
      const batchRes = await batchPost({
        request: new Request('http://localhost/api/feeds/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ feedIds: ['gone-410-outage'], action }),
        }),
        locals: { sessionId: 'session-1' },
      } as never);
      expect(batchRes.status).toBe(200);
      expect(
        db
          .prepare('SELECT poll_suspended_reason FROM feeds WHERE id = ?')
          .pluck()
          .get('gone-410-outage'),
      ).toBe('gone_410');

      await runDueJobs();
      expect(
        db
          .prepare(
            'SELECT poll_suspended_reason, last_http_status FROM feeds WHERE id = ?',
          )
          .get('gone-410-outage'),
      ).toEqual({
        poll_suspended_reason: 'gone_410',
        last_http_status: 503,
      });
    }
  });

  it('returns HTTP 409 on legacy redirected_from_url collisions across 301->302 chains and PROXY_BASE_URL in POST /api/feeds and PATCH /api/feeds/[id], while allowing editing a feed back to its own redirected_from_url', async () => {
    const originalProxyUrl = process.env.PROXY_BASE_URL;
    try {
      const { getDb } = await import('#lib/server/db/index.ts');
      const { POST } = await import('./+server');
      const { PATCH } = await import('./[id]/+server');
      const db = getDb();
      const now = Date.now();

      db.prepare(
        `INSERT INTO feeds (id, url, redirected_from_url, title, category, enabled, last_http_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, 200, ?, ?)`,
      ).run(
        'owner-chain',
        'https://canonical-chain.example/feed.xml',
        'https://legacy-chain.example/rss.xml',
        'Canonical Chain Owner',
        'Tech',
        now,
        now,
      );

      db.prepare(
        `INSERT INTO feeds (id, url, redirected_from_url, title, category, enabled, use_proxy, last_http_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, 1, 200, ?, ?)`,
      ).run(
        'owner-proxy',
        'https://canonical-proxy.example/feed.xml',
        'https://legacy-proxy.example/rss.xml',
        'Canonical Proxy Owner',
        'Tech',
        now,
        now,
      );

      db.prepare(
        `INSERT INTO feeds (id, url, redirected_from_url, title, category, enabled, last_http_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, 200, ?, ?)`,
      ).run(
        'editable-feed',
        'https://editable-canonical.example/feed.xml',
        'https://editable-legacy.example/rss.xml',
        'Editable Feed',
        'Tech',
        now,
        now,
      );

      function createEvent(body: unknown) {
        return {
          request: new Request('http://localhost/api/feeds', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
          locals: { sessionId: 'session-1' },
        } as never;
      }

      // 1. Mixed 301 -> 302 redirect chain keeps subscriptionUrl at legacy URL (permanentRedirect = false), colliding with owner-chain.redirected_from_url
      const chainDiscoveryHtml = `<!doctype html><html><head><link rel="alternate" type="application/rss+xml" href="https://legacy-chain.example/rss.xml"></head><body>Chain Hub</body></html>`;
      const mockMixedChainDiscoveryFetch = () =>
        vi
          .fn()
          .mockResolvedValueOnce(
            new Response(chainDiscoveryHtml, {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            }),
          )
          .mockResolvedValueOnce(
            new Response(null, {
              status: 301,
              headers: {
                location: 'https://canonical-chain.example/feed.xml',
              },
            }),
          )
          .mockResolvedValueOnce(
            new Response(null, {
              status: 302,
              headers: { location: 'https://temp-mirror.example/feed.xml' },
            }),
          )
          .mockResolvedValueOnce(
            new Response(SAMPLE_RSS, {
              status: 200,
              headers: { 'content-type': 'application/rss+xml; charset=utf-8' },
            }),
          );

      // Direct legacy URL submission hits pre-discovery redirected_from_url conflict check
      const directPostConflict = await POST(
        createEvent({ url: 'https://legacy-chain.example/rss.xml' }),
      );
      expect(directPostConflict.status).toBe(409);
      expect(await directPostConflict.json()).toEqual({
        error: 'Feed URL already exists',
        field: 'url',
      });

      // HTML discovery resolving to legacy URL across a 301 -> 302 chain hits post-discovery redirected_from_url conflict check
      const chainPostFetch = mockMixedChainDiscoveryFetch();
      vi.stubGlobal('fetch', chainPostFetch);
      const postChainConflict = await POST(
        createEvent({ url: 'https://chain-hub.example/' }),
      );
      expect(postChainConflict.status).toBe(409);
      expect(chainPostFetch).toHaveBeenCalledTimes(4);
      expect(await postChainConflict.json()).toEqual({
        error: 'Feed URL already exists',
        field: 'url',
        feedId: 'owner-chain',
      });

      const chainPatchFetch = mockMixedChainDiscoveryFetch();
      vi.stubGlobal('fetch', chainPatchFetch);
      const patchChainConflict = await PATCH(
        patchEvent('editable-feed', {
          url: 'https://chain-hub.example/',
          category: 'Tech',
          enabled: true,
          open_mode: null,
          use_proxy: false,
          fetch_full_text: false,
          css_selector: '',
          poll_interval_mins: null,
        }),
      );
      expect(patchChainConflict.status).toBe(409);
      expect(chainPatchFetch).toHaveBeenCalledTimes(4);
      expect(await patchChainConflict.json()).toEqual({
        error: 'Feed URL already exists',
        field: 'url',
      });

      // 2. PROXY_BASE_URL follows upstream redirects internally and returns 200 for the legacy URL, colliding with owner-proxy.redirected_from_url
      process.env.PROXY_BASE_URL = 'https://proxy.example.workers.dev';
      const proxyDiscoveryHtml = `<!doctype html><html><head><link rel="alternate" type="application/rss+xml" href="https://legacy-proxy.example/rss.xml"></head><body>Proxy Hub</body></html>`;
      const makeProxyFetch = () =>
        vi.fn().mockImplementation(async (input: unknown) => {
          const reqUrl = String(input);
          if (!reqUrl.startsWith('https://proxy.example.workers.dev')) {
            return new Response('Blocked direct', { status: 403 });
          }
          if (
            reqUrl.includes(encodeURIComponent('https://proxy-hub.example/'))
          ) {
            return new Response(proxyDiscoveryHtml, {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            });
          }
          return new Response(SAMPLE_RSS, {
            status: 200,
            headers: { 'content-type': 'application/rss+xml; charset=utf-8' },
          });
        });

      const postProxyFetch = makeProxyFetch();
      vi.stubGlobal('fetch', postProxyFetch);
      const postProxyConflict = await POST(
        createEvent({
          url: 'https://proxy-hub.example/',
        }),
      );
      expect(postProxyConflict.status).toBe(409);
      expect(await postProxyConflict.json()).toEqual({
        error: 'Feed URL already exists',
        field: 'url',
        feedId: 'owner-proxy',
      });

      const patchProxyFetch = makeProxyFetch();
      vi.stubGlobal('fetch', patchProxyFetch);
      const patchProxyConflict = await PATCH(
        patchEvent('editable-feed', {
          url: 'https://proxy-hub.example/',
          category: 'Tech',
          enabled: true,
          open_mode: null,
          use_proxy: true,
          fetch_full_text: false,
          css_selector: '',
          poll_interval_mins: null,
        }),
      );
      expect(patchProxyConflict.status).toBe(409);
      expect(patchProxyFetch).toHaveBeenCalledTimes(2);
      expect(await patchProxyConflict.json()).toEqual({
        error: 'Feed URL already exists',
        field: 'url',
      });

      // 3. Editing editable-feed back to its OWN redirected_from_url succeeds via excludeFeedId and resets last_http_status to null
      delete process.env.PROXY_BASE_URL;
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce(
          new Response(SAMPLE_RSS, {
            status: 200,
            headers: { 'content-type': 'application/rss+xml; charset=utf-8' },
          }),
        ),
      );
      const revertSelfRes = await PATCH(
        patchEvent('editable-feed', {
          url: 'https://editable-legacy.example/rss.xml',
          category: 'Tech',
          enabled: true,
          open_mode: null,
          use_proxy: false,
          fetch_full_text: false,
          css_selector: '',
          poll_interval_mins: null,
        }),
      );
      expect(revertSelfRes.status).toBe(200);
      const revertSelfBody = await revertSelfRes.json();
      expect(revertSelfBody.feed).toMatchObject({
        id: 'editable-feed',
        url: 'https://editable-legacy.example/rss.xml',
        redirected_from_url: null,
        last_http_status: null,
        last_fetch_status: 'success',
      });
    } finally {
      if (originalProxyUrl === undefined) delete process.env.PROXY_BASE_URL;
      else process.env.PROXY_BASE_URL = originalProxyUrl;
    }
  });
});
