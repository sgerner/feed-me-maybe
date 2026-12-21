import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  recordInteractionMock,
  saveReadingCheckpointMock,
  applyArticleStateMock,
  getServerStateWatermarkMock,
} = vi.hoisted(() => ({
  recordInteractionMock: vi.fn(),
  saveReadingCheckpointMock: vi.fn(),
  applyArticleStateMock: vi.fn((): Record<string, unknown> => ({
    updatedCount: 1,
  })),
  getServerStateWatermarkMock: vi.fn(() => 999_000),
}));

vi.mock('#lib/server/interactions.ts', () => ({
  recordInteraction: recordInteractionMock,
  saveReadingCheckpoint: saveReadingCheckpointMock,
}));

vi.mock('#lib/server/article-state.ts', () => ({
  applyArticleState: applyArticleStateMock,
  getServerStateWatermark: getServerStateWatermarkMock,
  ArticleStateError: class ArticleStateError extends Error {
    status: number;
    constructor(message: string, status = 400) {
      super(message);
      this.status = status;
    }
  },
}));

import { POST } from './+server';
import { ArticleStateError } from '#lib/server/article-state.ts';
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
    saveReadingCheckpointMock.mockClear();
    applyArticleStateMock.mockClear();
    getServerStateWatermarkMock.mockClear();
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
    expect(await response.json()).toEqual({ success: true });
    expect(applyArticleStateMock).toHaveBeenCalledWith({
      articleIds: ['article-1'],
      action: 'reject',
      visibleArticleIds: [
        'article-2',
        ...Array.from({ length: 29 }, (_, index) => `article-${index + 3}`),
      ],
    });
    expect(recordInteractionMock).not.toHaveBeenCalled();
  });

  it('keeps online open routed to recordInteraction while delegating non-open mutations to applyArticleState', async () => {
    const openRes = await post({
      articleId: 'article-open',
      type: 'open',
      visibleArticleIds: ['article-2'],
    });
    expect(openRes.status).toBe(200);
    expect(await openRes.json()).toEqual({ success: true });
    expect(recordInteractionMock).toHaveBeenCalledWith('article-open', 'open', {
      visibleArticleIds: ['article-2'],
    });
    expect(applyArticleStateMock).not.toHaveBeenCalled();

    recordInteractionMock.mockClear();
    for (const type of ['save', 'hide', 'read', 'boost'] as const) {
      applyArticleStateMock.mockClear();
      const res = await post({
        articleId: 'article-state-1',
        type,
        visibleArticleIds: ['article-2'],
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });
      expect(applyArticleStateMock).toHaveBeenCalledWith({
        articleIds: ['article-state-1'],
        action: type,
        visibleArticleIds: ['article-2'],
      });
    }
    expect(recordInteractionMock).not.toHaveBeenCalled();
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

  it('returns post-open read and hidden flags so list cards reconcile with SQLite', async () => {
    recordInteractionMock.mockReturnValueOnce({ read: false, hidden: true });

    const response = await post({
      articleId: 'article-hidden',
      type: 'open',
    });

    expect(response.status).toBe(200);
    expect(recordInteractionMock).toHaveBeenCalledWith(
      'article-hidden',
      'open',
    );
    expect(await response.json()).toEqual({
      success: true,
      read: false,
      hidden: true,
    });
  });

  it('reuses applyArticleState watermarks on offline mutations and reads watermark only on error', async () => {
    applyArticleStateMock.mockReturnValueOnce({
      updatedCount: 1,
      previousServerStateAt: 100_000,
      serverStateAt: 250_000,
    });

    const okRes = await post(
      {
        articleId: 'article-1',
        type: 'save',
      },
      'session-1',
      {
        'x-offline-idempotency-key': 'watermark-key-ok',
        [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
      },
    );

    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({
      success: true,
      updatedCount: 1,
      previousServerStateAt: 100_000,
      serverStateAt: 250_000,
    });
    expect(getServerStateWatermarkMock).not.toHaveBeenCalled();

    applyArticleStateMock.mockImplementationOnce(() => {
      throw new ArticleStateError('Article not found', 404);
    });
    getServerStateWatermarkMock.mockReturnValueOnce(333_000);

    const errRes = await post(
      {
        articleId: 'missing-article',
        type: 'save',
      },
      'session-1',
      {
        'x-offline-idempotency-key': 'watermark-key-err',
        [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
      },
    );

    expect(errRes.status).toBe(404);
    expect(await errRes.json()).toEqual({
      error: 'Article not found',
      serverStateAt: 333_000,
    });
    expect(getServerStateWatermarkMock).toHaveBeenCalledTimes(1);
  });

  it('validates and persists reading_checkpoint without invoking applyArticleState or recordInteraction', async () => {
    const checkpoint = {
      ratio: 0.45,
      headingId: 'deep-dive',
      headingText: 'Deep Dive',
      updatedAt: 1_700_000_000_000,
    };
    saveReadingCheckpointMock.mockReturnValueOnce({
      status: 'saved',
      checkpoint,
    });

    const okRes = await post({
      articleId: 'article-saved-1',
      type: 'reading_checkpoint',
      ratio: 0.45,
      headingId: 'deep-dive',
      headingText: 'Deep Dive',
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      success: true,
      checkpoint,
    });
    expect(saveReadingCheckpointMock).toHaveBeenCalledWith('article-saved-1', {
      ratio: 0.45,
      headingId: 'deep-dive',
      headingText: 'Deep Dive',
    });
    expect(recordInteractionMock).not.toHaveBeenCalled();
    expect(applyArticleStateMock).not.toHaveBeenCalled();

    const invalidRatioRes = await post({
      articleId: 'article-saved-1',
      type: 'reading_checkpoint',
      ratio: 1.5,
    });
    expect(invalidRatioRes.status).toBe(400);

    saveReadingCheckpointMock.mockReturnValueOnce({ status: 'not_found' });
    const missingRes = await post({
      articleId: 'missing-article',
      type: 'reading_checkpoint',
      ratio: 0.3,
    });
    expect(missingRes.status).toBe(404);
  });

  it('accepts reading_checkpoint under X-Offline-Protocol and forwards updatedAt/queuedAt', async () => {
    const checkpoint = {
      ratio: 0.62,
      headingId: 'section-2',
      headingText: 'Section 2',
      updatedAt: 1_700_000_050_000,
    };
    saveReadingCheckpointMock.mockReturnValueOnce({
      status: 'saved',
      checkpoint,
    });

    const replayRes = await post(
      {
        articleId: 'article-offline-cp',
        type: 'reading_checkpoint',
        ratio: 0.62,
        headingId: 'section-2',
        headingText: 'Section 2',
        updatedAt: 1_700_000_050_000,
        queuedAt: 1_700_000_040_000,
      },
      'session-1',
      {
        'x-offline-idempotency-key': 'cp-replay-1',
        [OFFLINE_PROTOCOL_HEADER]: OFFLINE_PROTOCOL_VERSION,
      },
    );

    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toEqual({
      success: true,
      checkpoint,
    });
    expect(saveReadingCheckpointMock).toHaveBeenCalledWith(
      'article-offline-cp',
      {
        ratio: 0.62,
        headingId: 'section-2',
        headingText: 'Section 2',
        updatedAt: 1_700_000_050_000,
      },
    );
  });

  it('forwards deduplicated articleIds to applyArticleState for open actions and returns lead state', async () => {
    applyArticleStateMock.mockReturnValueOnce({
      operationId: 'op-open-cluster',
      updatedCount: 3,
      changes: [
        {
          articleId: 'sib-1',
          changed: true,
          after: { read: true, hidden: false },
        },
        {
          articleId: 'lead-1',
          changed: true,
          after: { read: true, hidden: true },
        },
      ],
    });

    const res = await post(
      {
        articleId: ' lead-1 ',
        articleIds: ['sib-1', ' lead-1 ', 'sib-2', 'sib-1'],
        type: 'open',
        idempotencyKey: 'open-cluster-key',
        hideOnOpen: true,
      },
      'session-1',
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      read: true,
      hidden: true,
      operationId: 'op-open-cluster',
    });
    expect(applyArticleStateMock).toHaveBeenCalledWith({
      articleIds: ['lead-1', 'sib-1', 'sib-2'],
      action: 'open',
      idempotencyKey: 'open:open-cluster-key',
      hideOnOpen: true,
    });
    expect(recordInteractionMock).not.toHaveBeenCalled();
  });

  it('rejects malformed or oversized articleIds payloads with 400', async () => {
    expect(
      (
        await post({
          articleId: 'lead-1',
          articleIds: 'not-an-array',
          type: 'open',
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await post({
          articleId: 'lead-1',
          articleIds: ['sib-1', ''],
          type: 'open',
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await post({
          articleId: 'lead-1',
          articleIds: Array.from({ length: 501 }, (_, i) => `sib-${i}`),
          type: 'open',
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await post({
          articleId: 'lead-1',
          articleIds: Array.from({ length: 500 }, (_, i) => `sib-${i}`),
          type: 'open',
        })
      ).status,
    ).toBe(400);

    expect(applyArticleStateMock).not.toHaveBeenCalled();
    expect(recordInteractionMock).not.toHaveBeenCalled();
  });
});
