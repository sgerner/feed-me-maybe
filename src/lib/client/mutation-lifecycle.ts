import {
  clearSupersededOfflineMutations,
  type OfflineMutationType,
} from '#lib/offline/index.ts';

export const OFFLINE_OUTBOX_CHANGED_EVENT = 'feed-me-maybe:outbox-changed';

export type MutationIntentMetadata = {
  idempotencyKey: string;
  queuedAt: number;
};

export type SupersededMutationTarget = {
  articleId: string;
  type: OfflineMutationType;
};

export function createMutationIdempotencyKey(seed: string): string {
  const prefix = seed.trim().slice(0, 64) || 'mutation';
  const uuid =
    globalThis.crypto?.randomUUID?.() ||
    `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}:${uuid}`;
}

export function createMutationIntentMetadata(
  seed: string,
  overrides?: {
    idempotencyKey?: string;
    queuedAt?: number;
  },
): MutationIntentMetadata {
  const explicitKey = overrides?.idempotencyKey?.trim();
  const idempotencyKey = explicitKey || createMutationIdempotencyKey(seed);
  const queuedAt =
    typeof overrides?.queuedAt === 'number' &&
    Number.isFinite(overrides.queuedAt)
      ? overrides.queuedAt
      : Date.now();
  return {
    idempotencyKey,
    queuedAt,
  };
}

export function notifyOutboxChangedEvent(scope: string): void {
  if (
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function'
  ) {
    window.dispatchEvent(
      new CustomEvent(OFFLINE_OUTBOX_CHANGED_EVENT, {
        detail: { scope },
      }),
    );
  }
}

export async function settleSupersededOfflineMutations(
  scope: string,
  targets: ReadonlyArray<SupersededMutationTarget>,
  options?: {
    clearSupersededMutations?: typeof clearSupersededOfflineMutations;
  },
): Promise<string[]> {
  if (targets.length === 0) return [];
  const clearFn =
    options?.clearSupersededMutations ?? clearSupersededOfflineMutations;
  const removedIds: string[] = [];
  const seenRemoved = new Set<string>();

  for (const target of targets) {
    const removed = await Promise.resolve(
      clearFn(scope, target.articleId, target.type),
    ).catch(() => []);
    if (!Array.isArray(removed)) continue;
    for (const id of removed) {
      if (typeof id === 'string' && !seenRemoved.has(id)) {
        seenRemoved.add(id);
        removedIds.push(id);
      }
    }
  }

  if (removedIds.length > 0) {
    notifyOutboxChangedEvent(scope);
  }
  return removedIds;
}
