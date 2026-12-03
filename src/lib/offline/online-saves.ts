function normalizeScope(rawScope: string): string {
  const trimmed = rawScope.trim();
  return trimmed || 'default';
}

function makeScopedKey(scope: string, articleId: string): string {
  return `${scope}\u0000${articleId}`;
}

type InFlightEntry = {
  count: number;
  promises: Set<Promise<void>>;
};

type SettledSaveEntry = {
  clientSettledAt: number;
  serverRevisionAt: number | null;
};

const inFlightByKey = new Map<string, InFlightEntry>();
const settledAtByKey = new Map<string, SettledSaveEntry>();

export function beginOnlineSave(
  rawScope: string,
  articleId: string,
): (options?: {
  committed?: boolean;
  serverRevisionAt?: number | null;
  serverTimestamp?: number | null;
}) => void {
  const scope = normalizeScope(rawScope);
  const key = makeScopedKey(scope, articleId);
  let resolveDone!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const existing = inFlightByKey.get(key);
  if (existing) {
    existing.count += 1;
    existing.promises.add(promise);
  } else {
    inFlightByKey.set(key, { count: 1, promises: new Set([promise]) });
  }

  let finished = false;
  return (
    options: {
      committed?: boolean;
      serverRevisionAt?: number | null;
      serverTimestamp?: number | null;
    } = {},
  ) => {
    if (finished) return;
    finished = true;

    if (options.committed) {
      const rawServerRevision =
        options.serverRevisionAt ?? options.serverTimestamp ?? null;
      const serverRevisionAt =
        typeof rawServerRevision === 'number' &&
        Number.isFinite(rawServerRevision) &&
        rawServerRevision > 0
          ? rawServerRevision
          : null;
      settledAtByKey.set(key, {
        clientSettledAt: Date.now(),
        serverRevisionAt,
      });
    }

    const current = inFlightByKey.get(key);
    if (current) {
      current.count = Math.max(0, current.count - 1);
      current.promises.delete(promise);
      if (current.count === 0) {
        inFlightByKey.delete(key);
      }
    }
    resolveDone();
  };
}

export function clearSettledOnlineSave(
  rawScope: string,
  articleId: string,
): void {
  const scope = normalizeScope(rawScope);
  settledAtByKey.delete(makeScopedKey(scope, articleId));
}

export function clearOnlineSaves(rawScope?: string): void {
  if (rawScope === undefined) {
    inFlightByKey.clear();
    settledAtByKey.clear();
    return;
  }
  const prefix = `${normalizeScope(rawScope)}\u0000`;
  for (const key of inFlightByKey.keys()) {
    if (key.startsWith(prefix)) inFlightByKey.delete(key);
  }
  for (const key of settledAtByKey.keys()) {
    if (key.startsWith(prefix)) settledAtByKey.delete(key);
  }
}

export function hasInFlightOnlineSaves(rawScope: string): boolean {
  const prefix = `${normalizeScope(rawScope)}\u0000`;
  for (const [key, entry] of inFlightByKey.entries()) {
    if (key.startsWith(prefix) && entry.count > 0) return true;
  }
  return false;
}

export async function waitForInFlightOnlineSaves(
  rawScope: string,
): Promise<void> {
  const prefix = `${normalizeScope(rawScope)}\u0000`;
  const pending: Promise<void>[] = [];
  for (const [key, entry] of inFlightByKey.entries()) {
    if (key.startsWith(prefix)) {
      pending.push(...entry.promises);
    }
  }
  if (pending.length > 0) {
    await Promise.allSettled(pending);
  }
}

const RECENT_SETTLED_SAVE_WINDOW_MS = 15_000;
const SETTLED_SAVE_RETENTION_MS = 60_000;

export function getProtectedOnlineSaveKeys(
  rawScope: string,
  options: { snapshotAt?: number; incomingIds?: ReadonlySet<string> } = {},
): Set<string> {
  const scope = normalizeScope(rawScope);
  const prefix = `${scope}\u0000`;
  const protectedKeys = new Set<string>();
  const currentTime = Date.now();

  for (const [key, entry] of inFlightByKey.entries()) {
    if (key.startsWith(prefix) && entry.count > 0) {
      protectedKeys.add(key);
    }
  }

  for (const [key, entry] of settledAtByKey.entries()) {
    if (currentTime - entry.clientSettledAt > SETTLED_SAVE_RETENTION_MS) {
      settledAtByKey.delete(key);
      continue;
    }
    if (!key.startsWith(prefix)) continue;
    const articleId = key.slice(prefix.length);
    if (options.incomingIds?.has(articleId)) {
      continue;
    }
    if (options.snapshotAt !== undefined && options.snapshotAt > 0) {
      const comparisonRevision =
        entry.serverRevisionAt ?? entry.clientSettledAt;
      if (comparisonRevision >= options.snapshotAt) {
        protectedKeys.add(key);
      }
    } else if (
      currentTime - entry.clientSettledAt <=
      RECENT_SETTLED_SAVE_WINDOW_MS
    ) {
      protectedKeys.add(key);
    }
  }

  return protectedKeys;
}

export function getProtectedOnlineSaveIds(
  rawScope: string,
  snapshotAt?: number,
): Set<string> {
  const scope = normalizeScope(rawScope);
  const prefix = `${scope}\u0000`;
  const keys = getProtectedOnlineSaveKeys(scope, { snapshotAt });
  const ids = new Set<string>();
  for (const key of keys) {
    if (key.startsWith(prefix)) {
      ids.add(key.slice(prefix.length));
    }
  }
  return ids;
}
