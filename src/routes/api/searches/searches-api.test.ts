import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { DELETE, GET, PATCH, POST } from './+server';

function send(
  handler: (event: never) => Response | Promise<Response>,
  method: string,
  body?: unknown,
  sessionId: string | null = 'test-session',
): Promise<Response> {
  return Promise.resolve(
    handler({
      request: new Request('http://localhost/api/searches', {
        method,
        headers:
          body === undefined
            ? undefined
            : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      locals: { sessionId: sessionId ?? undefined },
    } as never),
  );
}

describe('/api/searches endpoints', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-searches-api-');
  });

  beforeEach(() => {
    testDb.reset();
    const db = testDb.db;
    const now = Date.now();
    insertTestFeed(db, {
      id: 'feed-tech',
      url: 'https://example.com/tech.xml',
      title: 'Tech Wire',
      category: 'tech',
      enabled: 1,
      now,
    });
    insertTestArticle(db, {
      id: 'tech-1',
      feedId: 'feed-tech',
      url: 'https://example.com/rust-1',
      title: 'Rust async improvements',
      summary: 'Unread Rust compiler update.',
      content: 'Async traits and borrow checker details.',
      read: 0,
      now,
    });
    insertTestArticle(db, {
      id: 'tech-2',
      feedId: 'feed-tech',
      url: 'https://example.com/rust-2',
      title: 'Rust web ecosystem',
      summary: 'Read story on Rust web servers and spam benchmarks.',
      content: 'Benchmarks and crate overview.',
      read: 1,
      now,
    });
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('creates saved searches with sort persistence on text and filter-only queries and live counts', async () => {
    const unauthorized = await send(GET, 'GET', undefined, null);
    expect(unauthorized.status).toBe(401);

    const createdRecent = await send(POST, 'POST', {
      name: 'Rust Latest',
      query: 'rust',
      sort: 'recent',
      pinned: true,
    });
    expect(createdRecent.status).toBe(201);
    const { search: rustRecent } = await createdRecent.json();
    expect(rustRecent).toMatchObject({
      name: 'Rust Latest',
      query: 'rust',
      sort: 'recent',
      pinned: true,
      unreadCount: 1,
      totalCount: 2,
    });

    const createdFilterOnly = await send(POST, 'POST', {
      name: 'Unread Tech',
      query: 'category:tech is:unread',
      sort: 'relevance',
      pinned: true,
    });
    expect(createdFilterOnly.status).toBe(201);
    const { search: filterSearch } = await createdFilterOnly.json();
    expect(filterSearch).toMatchObject({
      name: 'Unread Tech',
      query: 'category:tech is:unread',
      sort: 'relevance',
      unreadCount: 1,
      totalCount: 1,
    });

    const listed = await send(GET, 'GET');
    expect(listed.status).toBe(200);
    const { searches } = await listed.json();
    expect(searches).toHaveLength(2);
  });

  it('validates PATCH /api/searches edits for query syntax, sort values, types, and missing IDs', async () => {
    const created = await send(POST, 'POST', {
      name: 'Rust Monitor',
      query: 'rust',
      sort: 'relevance',
      pinned: true,
    });
    const { search } = await created.json();

    // Update query, sort, name, and pin state
    const updatedRes = await send(PATCH, 'PATCH', {
      id: search.id,
      name: 'Rust Filtered',
      query: 'rust -spam',
      sort: 'recent',
      pinned: false,
    });
    expect(updatedRes.status).toBe(200);
    const { search: updated } = await updatedRes.json();
    expect(updated).toMatchObject({
      id: search.id,
      name: 'Rust Filtered',
      query: 'rust -spam',
      sort: 'recent',
      pinned: false,
      unreadCount: 1,
      totalCount: 1,
    });

    // Invalid POST name or query returns 400 with field attribution
    const invalidPostName = await send(POST, 'POST', {
      name: '   ',
      query: 'rust',
    });
    expect(invalidPostName.status).toBe(400);
    expect(await invalidPostName.json()).toEqual({
      error: 'name must be between 1 and 120 characters',
      field: 'name',
    });

    const invalidPostQuery = await send(POST, 'POST', {
      name: 'Rust Invalid',
      query: 'is:unsupported',
    });
    expect(invalidPostQuery.status).toBe(400);
    expect(await invalidPostQuery.json()).toEqual({
      error: 'Unsupported is:unsupported filter',
      field: 'query',
    });

    // Invalid operator syntax returns 400 with field: 'query' and preserves previous query
    const invalidSyntax = await send(PATCH, 'PATCH', {
      id: search.id,
      query: 'rust before:not-a-date',
    });
    expect(invalidSyntax.status).toBe(400);
    const invalidSyntaxBody = await invalidSyntax.json();
    expect(invalidSyntaxBody.error).toContain('before must be');
    expect(invalidSyntaxBody.field).toBe('query');

    // Empty name returns 400 with field: 'name'
    const invalidName = await send(PATCH, 'PATCH', {
      id: search.id,
      name: '   ',
    });
    expect(invalidName.status).toBe(400);
    expect(await invalidName.json()).toEqual({
      error: 'name must be between 1 and 120 characters',
      field: 'name',
    });

    // Invalid sort mode returns 400 with field: 'sort'
    const invalidSort = await send(PATCH, 'PATCH', {
      id: search.id,
      sort: 'alphabetical',
    });
    expect(invalidSort.status).toBe(400);
    expect(await invalidSort.json()).toEqual({
      error: 'sort must be recent or relevance',
      field: 'sort',
    });

    // Non-boolean pinned returns 400 with field: 'pinned'
    const invalidPinned = await send(PATCH, 'PATCH', {
      id: search.id,
      pinned: 'true',
    });
    expect(invalidPinned.status).toBe(400);
    expect(await invalidPinned.json()).toEqual({
      error: 'pinned must be a boolean',
      field: 'pinned',
    });

    // Empty query returns 400 with field: 'query'
    const emptyQuery = await send(PATCH, 'PATCH', {
      id: search.id,
      query: '   ',
    });
    expect(emptyQuery.status).toBe(400);
    expect(await emptyQuery.json()).toEqual({
      error: 'Enter a search word or supported filter.',
      field: 'query',
    });

    // Unknown ID returns 404 without field attribution
    const notFound = await send(PATCH, 'PATCH', {
      id: 'missing-search-id',
      name: 'Missing',
    });
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toEqual({
      error: 'Saved search not found',
    });

    // Verify stored search remained intact after rejected PATCH calls
    const listed = await send(GET, 'GET');
    const { searches } = await listed.json();
    expect(searches[0]).toMatchObject({
      id: search.id,
      name: 'Rust Filtered',
      query: 'rust -spam',
      sort: 'recent',
      pinned: false,
    });

    // Updating to a filter-only query with sort=relevance preserves sort=relevance
    const patchedFilterRes = await send(PATCH, 'PATCH', {
      id: search.id,
      query: 'is:unread',
      sort: 'relevance',
    });
    expect(patchedFilterRes.status).toBe(200);
    expect((await patchedFilterRes.json()).search).toMatchObject({
      id: search.id,
      query: 'is:unread',
      sort: 'relevance',
    });

    const deleted = await send(DELETE, 'DELETE', { id: search.id });
    expect(deleted.status).toBe(200);
    const deletedAgain = await send(DELETE, 'DELETE', { id: search.id });
    expect(deletedAgain.status).toBe(404);
  });

  it('allows PATCH /api/searches metadata edits on legacy rows without re-validating untouched queries', async () => {
    const now = Date.now();
    testDb.db
      .prepare(
        `INSERT INTO saved_searches (id, name, query, description, sort, pinned, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'relevance', 1, ?, ?)`,
      )
      .run(
        'legacy-api-row',
        'Legacy Pinned Search',
        'rust before:not-a-date',
        'Legacy filter',
        now,
        now,
      );

    const unpinRes = await send(PATCH, 'PATCH', {
      id: 'legacy-api-row',
      pinned: false,
    });
    expect(unpinRes.status).toBe(200);
    expect((await unpinRes.json()).search).toMatchObject({
      id: 'legacy-api-row',
      name: 'Legacy Pinned Search',
      query: 'rust before:not-a-date',
      sort: 'recent',
      pinned: false,
      unreadCount: 0,
      totalCount: 0,
    });

    const renameRes = await send(PATCH, 'PATCH', {
      id: 'legacy-api-row',
      name: 'Legacy Renamed Search',
      description: 'Updated description',
    });
    expect(renameRes.status).toBe(200);
    expect((await renameRes.json()).search).toMatchObject({
      id: 'legacy-api-row',
      name: 'Legacy Renamed Search',
      query: 'rust before:not-a-date',
      description: 'Updated description',
      sort: 'recent',
      pinned: false,
    });

    for (const badQuery of [
      'is:unknown-state',
      'is:unread,starred',
      '-is:saved',
      'NOT is:rejected',
    ]) {
      const explicitInvalidQuery = await send(PATCH, 'PATCH', {
        id: 'legacy-api-row',
        query: badQuery,
      });
      expect(explicitInvalidQuery.status).toBe(400);
    }

    // Repeated state tokens use last recognized state on POST /api/searches
    const repeatedStateRes = await send(POST, 'POST', {
      name: 'Repeated State Read',
      query: 'rust is:unread is:read',
      sort: 'recent',
      pinned: true,
    });
    expect(repeatedStateRes.status).toBe(201);
    expect((await repeatedStateRes.json()).search).toMatchObject({
      query: 'rust is:unread is:read',
      unreadCount: 0,
      totalCount: 1,
    });
  });
});
