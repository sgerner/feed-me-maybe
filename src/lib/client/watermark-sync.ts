import * as offline from '#lib/offline/index.ts';

function getOfflineExport(key: string): unknown {
  try {
    return (offline as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function peekStoredStateAnchor(scope: string): string | null {
  const peekAnchor = getOfflineExport('getCachedServerStateAnchor');
  if (typeof peekAnchor !== 'function') {
    return null;
  }
  try {
    const anchor = (peekAnchor as typeof offline.getCachedServerStateAnchor)(
      scope,
    );
    return typeof anchor === 'string' && anchor.trim() ? anchor.trim() : null;
  } catch {
    return null;
  }
}

export function peekStoredStateAnchorHeader(
  scope: string,
): Record<string, string> {
  const anchor = peekStoredStateAnchor(scope);
  return anchor ? { 'X-Offline-State-Anchor': anchor } : {};
}

export async function getStoredStateAnchor(
  scope: string,
): Promise<string | null> {
  const cached = peekStoredStateAnchor(scope);
  if (cached !== null) {
    return cached;
  }
  const getAnchor = getOfflineExport('getServerStateAnchor');
  if (typeof getAnchor !== 'function') {
    return null;
  }
  const anchor = await (getAnchor as typeof offline.getServerStateAnchor)(
    scope,
  ).catch(() => null);
  return typeof anchor === 'string' && anchor.trim() ? anchor.trim() : null;
}

export async function getStoredStateAnchorHeader(
  scope: string,
): Promise<Record<string, string>> {
  const anchor = await getStoredStateAnchor(scope);
  return anchor ? { 'X-Offline-State-Anchor': anchor } : {};
}

export function extractMutationWatermarkMetadata(
  payload: Record<string, unknown> | null | undefined,
): offline.ServerMutationWatermarkMetadata {
  if (!payload || typeof payload !== 'object') {
    return {};
  }
  return {
    ...(typeof payload.previousServerRevision === 'number'
      ? { previousServerRevision: payload.previousServerRevision }
      : {}),
    ...(typeof payload.serverRevision === 'number'
      ? { serverRevision: payload.serverRevision }
      : {}),
    ...(typeof payload.stateLineageId === 'string' ||
    payload.stateLineageId === null
      ? { stateLineageId: payload.stateLineageId }
      : {}),
    ...('previousStateHistoryAnchor' in payload &&
    (typeof payload.previousStateHistoryAnchor === 'string' ||
      payload.previousStateHistoryAnchor === null)
      ? {
          previousStateHistoryAnchor: payload.previousStateHistoryAnchor,
        }
      : {}),
    ...('stateHistoryAnchor' in payload &&
    (typeof payload.stateHistoryAnchor === 'string' ||
      payload.stateHistoryAnchor === null)
      ? { stateHistoryAnchor: payload.stateHistoryAnchor }
      : {}),
    ...(typeof payload.stateAnchorPresent === 'boolean'
      ? { stateAnchorPresent: payload.stateAnchorPresent }
      : {}),
  };
}

export function hasMutationWatermarkPayload(
  payload: Record<string, unknown> | null | undefined,
): boolean {
  if (!payload || typeof payload !== 'object') return false;
  return (
    typeof payload.previousServerStateAt === 'number' ||
    typeof payload.serverStateAt === 'number' ||
    typeof payload.previousServerRevision === 'number' ||
    typeof payload.serverRevision === 'number' ||
    typeof payload.stateAnchorPresent === 'boolean' ||
    typeof payload.stateLineageId === 'string' ||
    'stateHistoryAnchor' in payload
  );
}

export async function recordMutationWatermarkAndRefreshIfRolledBack(
  scope: string,
  previousServerStateAt?: number | null,
  nextServerStateAt?: number | null,
  meta?: offline.ServerMutationWatermarkMetadata,
): Promise<boolean> {
  const recordWatermark = getOfflineExport('recordServerMutationWatermark');
  if (typeof recordWatermark !== 'function') {
    return false;
  }
  const priorAnchor = await getStoredStateAnchor(scope);
  const rolledBack = await (
    recordWatermark as typeof offline.recordServerMutationWatermark
  )(scope, previousServerStateAt, nextServerStateAt, meta).catch(() => false);
  const needsAnchorVerification =
    !rolledBack &&
    priorAnchor !== null &&
    meta?.stateAnchorPresent === undefined &&
    meta?.previousStateHistoryAnchor !== priorAnchor &&
    meta?.stateHistoryAnchor !== priorAnchor;
  const refreshBodies = getOfflineExport('refreshOfflineArticleBodies');
  if (
    (rolledBack || needsAnchorVerification) &&
    typeof refreshBodies === 'function'
  ) {
    await (refreshBodies as typeof offline.refreshOfflineArticleBodies)(
      scope,
    ).catch(() => false);
  }
  return rolledBack;
}
