import { beforeEach, describe, expect, it, vi } from 'vitest';

const { recordInteractionMock, applyArticleStateMock } = vi.hoisted(() => ({
  recordInteractionMock: vi.fn(),
  applyArticleStateMock: vi.fn(() => ({ updatedCount: 1 })),
}));

vi.mock('#lib/server/interactions.ts', () => ({
  recordInteraction: recordInteractionMock,
}));

vi.mock('#lib/server/article-state.ts', () => ({
  applyArticleState: applyArticleStateMock,
  ArticleStateError: class ArticleStateError extends Error {
    status = 400;
  },
}));

import { POST } from './+server';
import {
  OFFLINE_PROTOCOL_HEADER,
  OFFLINE_PROTOCOL_VERSION,
} from '#lib/server/auth/csrf.ts';

function post(
  body: unknown,
  sessionId: string | null = 'session-1',
  headers: HeadersInit = {},
) {
  return POST({
    request: new Request('http://localhost/api/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
    locals: { sessionId },
  } as unknown as Parameters<typeof POST>[0]);
}

describe('interaction API freshness context', () => {
  beforeEach(() => {
    recordInteractionMock.mockClear();
    applyArticleStateMock.mockClear();
  });

  it('passes a normalized, bounded visibility list with reactions', async () => {
    const visibleArticleIds = [
      ' article-2 ',
      '',
      5,
      'article-2',
      ...Array.from({ length: 40 }, (_, index) => `article-${index + 3}`),
    ];
    const response = await post({
      articleId: ' article-1 ',
      type: 'thumbs_down',
      visibleArticleIds,
    });

    expect(response.status).toBe(200);
    expect(recordInteractionMock).toHaveBeenCalledWith(
      'article-1',
      'thumbs_down',
      {
        visibleArticleIds: [
          'article-2',
          ...Array.from({ length: 29 }, (_, index) => `article-${index + 3}`),
        ],
      },
    );
  });

  it('rejects malformed article identifiers before recording an interaction', async () => {
    const response = await post({
      articleId: ['article-1'],
      type: 'thumbs_up',
    });

    expect(response.status).toBe(400);
    expect(recordInteractionMock).not.toHaveBeenCalled();
  });

  it('rejects null and array request bodies', async () => {
    expect((await post(null)).status).toBe(400);
    expect((await post(['article-1', 'thumbs_up'])).status).toBe(400);
    expect(recordInteractionMock).not.toHaveBeenCalled();
  });

  it('forwards offline thumbs_down visibility context through state updates', async () => {
    const visibleArticleIds = Array.from(
      { length: 35 },
      (_, index) => `article-${index + 1}`,
    );
    const response = await post(
      {
        articleId: 'article-1',
        type: 'thumbs_down',
        visibleArticleIds,
      },
      'session-1',
      {
        'x-offline-idempotency-key': 'offline-key',
        [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
      },
    );

    expect(response.status).toBe(200);
    expect(applyArticleStateMock).toHaveBeenCalledWith({
      articleIds: ['article-1'],
      action: 'reject',
      idempotencyKey: 'offline:offline-key',
      visibleArticleIds: visibleArticleIds.slice(0, 30),
    });
    expect(recordInteractionMock).not.toHaveBeenCalled();
  });

  it.each([
    ['thumbs_up', 'thumbs_up'],
    ['unthumbs_up', 'unthumbs_up'],
    ['boost', 'boost'],
    ['unread', 'unread'],
    ['restore', 'restore'],
    ['open', 'open'],
  ] as const)(
    'forwards offline %s with queuedAt timestamp guard through article-state',
    async (type, expectedAction) => {
      const response = await post(
        {
          articleId: 'article-1',
          type,
          queuedAt: 987654,
          visibleArticleIds: ['article-2'],
        },
        'session-1',
        {
          'x-offline-idempotency-key': `key-${type}`,
          [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
        },
      );

      expect(response.status).toBe(200);
      expect(applyArticleStateMock).toHaveBeenCalledWith({
        articleIds: ['article-1'],
        action: expectedAction,
        idempotencyKey: `offline:key-${type}`,
        queuedAt: 987654,
        ...(type === 'thumbs_up' || type === 'boost'
          ? { visibleArticleIds: ['article-2'] }
          : {}),
      });
      expect(recordInteractionMock).not.toHaveBeenCalled();
    },
  );

  it('routes online open interactions with Idempotency-Key through applyArticleState', async () => {
    const response = await post(
      {
        articleId: 'article-tab-1',
        type: 'open',
        idempotencyKey: 'client-open-1',
      },
      'session-1',
      {
        'Idempotency-Key': 'client-open-1',
      },
    );

    expect(response.status).toBe(200);
    expect(applyArticleStateMock).toHaveBeenCalledWith({
      articleIds: ['article-tab-1'],
      action: 'open',
      idempotencyKey: 'open:client-open-1',
    });
    expect(recordInteractionMock).not.toHaveBeenCalled();
  });

  it('forwards captured boolean hideOnOpen on online and offline open interactions only', async () => {
    const onlineResponse = await post(
      {
        articleId: 'article-tab-2',
        type: 'open',
        idempotencyKey: 'client-open-2',
        hideOnOpen: false,
      },
      'session-1',
      {
        'Idempotency-Key': 'client-open-2',
      },
    );
    expect(onlineResponse.status).toBe(200);
    expect(applyArticleStateMock).toHaveBeenLastCalledWith({
      articleIds: ['article-tab-2'],
      action: 'open',
      idempotencyKey: 'open:client-open-2',
      hideOnOpen: false,
    });

    const offlineResponse = await post(
      {
        articleId: 'article-tab-3',
        type: 'open',
        queuedAt: 456789,
        hideOnOpen: true,
      },
      'session-1',
      {
        'x-offline-idempotency-key': 'offline-open-3',
        [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
      },
    );
    expect(offlineResponse.status).toBe(200);
    expect(applyArticleStateMock).toHaveBeenLastCalledWith({
      articleIds: ['article-tab-3'],
      action: 'open',
      idempotencyKey: 'offline:offline-open-3',
      queuedAt: 456789,
      hideOnOpen: true,
    });

    const nonOpenResponse = await post(
      {
        articleId: 'article-read-only',
        type: 'read',
        queuedAt: 456790,
        hideOnOpen: true,
      },
      'session-1',
      {
        'x-offline-idempotency-key': 'offline-read-1',
        [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
      },
    );
    expect(nonOpenResponse.status).toBe(200);
    expect(applyArticleStateMock).toHaveBeenLastCalledWith({
      articleIds: ['article-read-only'],
      action: 'read',
      idempotencyKey: 'offline:offline-read-1',
      queuedAt: 456790,
    });

    for (const invalidHideOnOpen of ['false', 0, null, []]) {
      const invalidRes = await post(
        {
          articleId: 'article-invalid-hide',
          type: 'open',
          hideOnOpen: invalidHideOnOpen,
        },
        'session-1',
      );
      expect(invalidRes.status).toBe(400);
      expect(await invalidRes.json()).toEqual({
        error: 'hideOnOpen must be a boolean',
      });
    }
  });
});
