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
  settledAt: number;
  serverRevision?: number;
};

const inFlightByKey = new Map<string, InFlightEntry>();
const settledByKey = new Map<string, SettledSaveEntry>();

function normalizeRevision(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export function beginOnlineSave(
  rawScope: string,
  articleId: string,
): (options?: { committed?: boolean; serverRevision?: number }) => void {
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
  return (options: { committed?: boolean; serverRevision?: number } = {}) => {
    if (finished) return;
    finished = true;

    if (options.committed) {
      const serverRevision = normalizeRevision(options.serverRevision);
      const previous = settledByKey.get(key);
      settledByKey.set(key, {
        settledAt: Date.now(),
        serverRevision:
          serverRevision !== undefined && previous?.serverRevision !== undefined
            ? Math.max(previous.serverRevision, serverRevision)
            : (serverRevision ?? previous?.serverRevision),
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

export function recordSettledOnlineSave(
  rawScope: string,
  articleId: string,
  serverRevision?: number,
): void {
  const scope = normalizeScope(rawScope);
  const key = makeScopedKey(scope, articleId);
  const normalized = normalizeRevision(serverRevision);
  const previous = settledByKey.get(key);
  settledByKey.set(key, {
    settledAt: Date.now(),
    serverRevision:
      normalized !== undefined && previous?.serverRevision !== undefined
        ? Math.max(previous.serverRevision, normalized)
        : (normalized ?? previous?.serverRevision),
  });
}

export function clearSettledOnlineSave(
  rawScope: string,
  articleId: string,
): void {
  const scope = normalizeScope(rawScope);
  settledByKey.delete(makeScopedKey(scope, articleId));
}

export function clearOnlineSaves(rawScope?: string): void {
  if (rawScope === undefined) {
    inFlightByKey.clear();
    settledByKey.clear();
    return;
  }
  const prefix = `${normalizeScope(rawScope)}\u0000`;
  for (const key of inFlightByKey.keys()) {
    if (key.startsWith(prefix)) inFlightByKey.delete(key);
  }
  for (const key of settledByKey.keys()) {
    if (key.startsWith(prefix)) settledByKey.delete(key);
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

export type ProtectedOnlineSaveQueryOptions = {
  snapshotRevision?: number | null;
  snapshotAt?: number | null;
  incomingIds?: ReadonlySet<string>;
  serverSavedIds?: ReadonlySet<string>;
};

export function getProtectedOnlineSaveKeys(
  rawScope: string,
  options: ProtectedOnlineSaveQueryOptions = {},
): Set<string> {
  const scope = normalizeScope(rawScope);
  const prefix = `${scope}\u0000`;
  const protectedKeys = new Set<string>();
  const currentTime = Date.now();
  const snapshotRevision = normalizeRevision(options.snapshotRevision);
  const snapshotAt =
    typeof options.snapshotAt === 'number' &&
    Number.isFinite(options.snapshotAt)
      ? options.snapshotAt
      : undefined;

  for (const [key, entry] of inFlightByKey.entries()) {
    if (key.startsWith(prefix) && entry.count > 0) {
      protectedKeys.add(key);
    }
  }

  for (const [key, entry] of settledByKey.entries()) {
    if (currentTime - entry.settledAt > SETTLED_SAVE_RETENTION_MS) {
      settledByKey.delete(key);
      continue;
    }
    if (!key.startsWith(prefix)) continue;
    const articleId = key.slice(prefix.length);
    const materializedInSnapshot = options.incomingIds?.has(articleId) ?? false;
    const confirmedSavedBeyondMaterialized =
      !materializedInSnapshot &&
      (options.serverSavedIds?.has(articleId) ?? false);

    if (snapshotRevision !== undefined && entry.serverRevision !== undefined) {
      if (snapshotRevision >= entry.serverRevision) {
        if (confirmedSavedBeyondMaterialized) {
          protectedKeys.add(key);
          continue;
        }
        settledByKey.delete(key);
        continue;
      }
      if (!materializedInSnapshot) {
        protectedKeys.add(key);
      }
      continue;
    }

    if (materializedInSnapshot) {
      continue;
    }
    if (confirmedSavedBeyondMaterialized) {
      protectedKeys.add(key);
      continue;
    }
    if (snapshotAt !== undefined) {
      if (entry.settledAt >= snapshotAt) {
        protectedKeys.add(key);
      }
    } else if (currentTime - entry.settledAt <= RECENT_SETTLED_SAVE_WINDOW_MS) {
      protectedKeys.add(key);
    }
  }

  return protectedKeys;
}

export function getNewerSettledOnlineSaveKeys(
  rawScope: string,
  options: Pick<
    ProtectedOnlineSaveQueryOptions,
    'snapshotRevision' | 'snapshotAt'
  > = {},
): Set<string> {
  const scope = normalizeScope(rawScope);
  const prefix = `${scope}\u0000`;
  const newerKeys = new Set<string>();
  const currentTime = Date.now();
  const snapshotRevision = normalizeRevision(options.snapshotRevision);
  const snapshotAt =
    typeof options.snapshotAt === 'number' &&
    Number.isFinite(options.snapshotAt)
      ? options.snapshotAt
      : undefined;

  for (const [key, entry] of settledByKey.entries()) {
    if (currentTime - entry.settledAt > SETTLED_SAVE_RETENTION_MS) {
      settledByKey.delete(key);
      continue;
    }
    if (!key.startsWith(prefix)) continue;

    if (snapshotRevision !== undefined && entry.serverRevision !== undefined) {
      if (entry.serverRevision > snapshotRevision) {
        newerKeys.add(key);
      }
      continue;
    }
    if (snapshotAt !== undefined) {
      if (entry.settledAt >= snapshotAt) {
        newerKeys.add(key);
      }
    } else if (currentTime - entry.settledAt <= RECENT_SETTLED_SAVE_WINDOW_MS) {
      newerKeys.add(key);
    }
  }

  return newerKeys;
}

export function getProtectedOnlineSaveIds(
  rawScope: string,
  snapshotOrOptions?: number | ProtectedOnlineSaveQueryOptions,
): Set<string> {
  const scope = normalizeScope(rawScope);
  const prefix = `${scope}\u0000`;
  const queryOptions: ProtectedOnlineSaveQueryOptions =
    typeof snapshotOrOptions === 'number'
      ? { snapshotAt: snapshotOrOptions }
      : (snapshotOrOptions ?? {});
  const keys = getProtectedOnlineSaveKeys(scope, queryOptions);
  const ids = new Set<string>();
  for (const key of keys) {
    if (key.startsWith(prefix)) {
      ids.add(key.slice(prefix.length));
    }
  }
  return ids;
}
