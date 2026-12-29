import { getDb } from '#lib/server/db/index.ts';
import {
  restorePreferenceMemoryDeltasBatch,
  reversePreferenceMemoryDeltasBatch,
} from '#lib/server/preferences.ts';

export function batchUpdateInteractionMetadata(
  updates: Array<{ id: string; metadata: string }>,
  db = getDb(),
): void {
  for (let offset = 0; offset < updates.length; offset += 300) {
    const chunk = updates.slice(offset, offset + 300);
    const valuesSql = chunk.map(() => '(?, ?)').join(', ');
    const params = chunk.flatMap((item) => [item.id, item.metadata]);
    db.prepare(
      `WITH updated(id, metadata) AS (
         VALUES ${valuesSql}
       )
       UPDATE user_interactions
       SET metadata = updated.metadata
       FROM updated
       WHERE user_interactions.id = updated.id`,
    ).run(...params);
  }
}

// A rejection replaces the training from weaker actions on the same story.
// The actions themselves stay active for reading history, visibility and undo.
// Only a recorded vote counts, never a propagated cluster state change.
export function reconcileRejectionTraining(articleIds: string[]): string[] {
  if (!articleIds.length) return [];
  const rows = getDb()
    .prepare(
      `SELECT id, article_id, interaction_type, timestamp, metadata
       FROM user_interactions
      WHERE article_id IN (SELECT value FROM json_each(?))
        AND interaction_type IN ('thumbs_down', 'open', 'read', 'save', 'hide')
        AND CASE WHEN json_valid(metadata) THEN
          COALESCE(metadata ->> '$.auto', 0) = 0 AND
          COALESCE(metadata ->> '$.undone_at', 0) = 0 AND
          COALESCE(metadata ->> '$.training_reset_at', 0) = 0 END
      ORDER BY rowid`,
    )
    .all(JSON.stringify(articleIds)) as Array<{
    id: string;
    article_id: string;
    interaction_type: string;
    timestamp: number;
    metadata: string;
  }>;
  const rejected = new Set(
    rows
      .filter((row) => row.interaction_type === 'thumbs_down')
      .map((row) => row.article_id),
  );
  const suppress = [];
  const release = [];
  for (const row of rows) {
    if (row.interaction_type === 'thumbs_down') continue;
    const metadata = JSON.parse(row.metadata) as Record<string, unknown>;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
      continue;
    const deltas = metadata.preference_deltas;
    const event = { id: row.id, timestamp: row.timestamp, metadata, deltas };
    if (rejected.has(row.article_id)) {
      if (
        metadata.preference_suppressed ||
        (!Array.isArray(deltas) &&
          !Array.isArray(metadata.archived_preference_deltas))
      )
        continue;
      metadata.preference_suppressed = true;
      suppress.push(event);
    } else if (metadata.preference_suppressed) {
      delete metadata.preference_suppressed;
      release.push(event);
    }
  }
  if (!suppress.length && !release.length) return [];

  const reversed = reversePreferenceMemoryDeltasBatch(suppress);
  const { changedFeatureKeys, restoredDeltasByEvent } =
    restorePreferenceMemoryDeltasBatch(release);
  release.forEach(({ metadata }, index) => {
    const restored = restoredDeltasByEvent[index];
    if (restored !== null) metadata.preference_deltas = restored;
  });
  batchUpdateInteractionMetadata(
    [...suppress, ...release].map(({ id, metadata }) => ({
      id,
      metadata: JSON.stringify(metadata),
    })),
  );
  return [...reversed, ...changedFeatureKeys];
}
