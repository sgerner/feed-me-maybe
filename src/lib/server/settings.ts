import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  isArticleSort,
  isFeedFilter,
  parseArticleSort,
  parseFeedFilter,
  type ArticleSort,
  type FeedFilter,
} from '#lib/constants/article-sort.ts';
import {
  getReadingInterestMode,
  READING_INTEREST_MODE,
  readingExclusionsForDeletedPreferences,
  type DeletedInterest,
} from '#lib/server/reading-interests.ts';
import {
  batchUpdateInteractionMetadata,
  reconcileRejectionTraining,
} from '#lib/server/interaction-training.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  advanceRankingProviderRevision,
  getRankingProviderSnapshot,
  isRankingProvider,
} from '#lib/server/ranking-provider.ts';
import {
  cancelRankingRequests,
  isRankingProviderConfigured,
} from '#lib/server/ai/jev.ts';
import { clearProviderScoresAndRefreshCombinedScores } from '#lib/server/scoring.ts';
import {
  AUTO_HIDE_STRONG_DISLIKES,
  applyPreferenceModelToArticles,
  getDecayMultiplier,
  readStoredEvidenceMass,
  readStoredStrengthAndMass,
  reconcileAutoHiddenArticlesWithDetails,
  resolveNetPreferences,
  type PreferenceMemoryInputRow,
} from '#lib/server/preferences.ts';
import { scheduleReadingDepthRefresh, wakePoller } from '#lib/server/poller.ts';
import { advanceReadingProgressRevision } from '#lib/server/local-ranking-refresh.ts';
import {
  getRankingFeedbackRevision,
  queueActiveWindowRankingRefresh,
  refreshRankingAfterGlobalProfileMutation,
} from '#lib/server/ranking-freshness.ts';
import {
  GLOBAL_AUTO_SAVE_RULES_SETTING_KEY,
  GLOBAL_AUTO_TAG_RULES_SETTING_KEY,
  GLOBAL_BLOCK_RULES_SETTING_KEY,
  GLOBAL_KEEP_RULES_SETTING_KEY,
  GLOBAL_MARK_READ_RULES_SETTING_KEY,
  getGlobalFilterRules,
  parseFeedFilterRulesFields,
  type FilterRuleFieldName,
} from '#lib/server/feed/filter-rules.ts';

export const USER_ARCHIVED_PREFERENCE_WHERE = `
  archive_reason IN ('user_deleted', 'reset_training')
  AND polarity IN ('positive', 'negative')
  AND TRIM(label) != ''
  AND TRIM(type) != ''
  AND lower(label) NOT LIKE '%objectobject%'
  AND lower(label) NOT LIKE '%[object%'
  AND lower(label) NOT LIKE '%undefined%'
`;

type ArchivedPreferenceRow = {
  original_id: string;
  label: string;
  type: string;
  polarity: 'positive' | 'negative';
  strength: number;
  raw_mass: number | null;
  evidence_count: number;
  evidence_mass: number | null;
  last_reinforced: number;
  explanation: string | null;
  created_at: number;
  archive_reason: string;
  archived_at: number;
};

function isValidRestorableArchiveRow(row: ArchivedPreferenceRow): boolean {
  if (
    row.archive_reason !== 'user_deleted' &&
    row.archive_reason !== 'reset_training'
  ) {
    return false;
  }
  if (row.polarity !== 'positive' && row.polarity !== 'negative') {
    return false;
  }
  const label = (row.label || '').trim();
  const type = (row.type || '').trim();
  if (!label || !type) return false;
  const lowerLabel = label.toLowerCase();
  if (
    lowerLabel.includes('objectobject') ||
    lowerLabel.includes('[object') ||
    lowerLabel.includes('undefined')
  ) {
    return false;
  }
  return true;
}

function parseSafeInteractionMetadata(
  raw: string | null,
): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

// Restoring a decision can reinstate a rejection or release a weaker
// decision if its rejection was undone while the memory was archived.
function restoreInteractionMetadata(
  db: Database.Database,
  updates: Array<{ id: string; metadata: string }>,
): void {
  if (!updates.length) return;
  batchUpdateInteractionMetadata(updates, db);
  const restored = db
    .prepare(
      `SELECT DISTINCT article_id
       FROM user_interactions
      WHERE id IN (SELECT value FROM json_each(?))
        AND (interaction_type = 'thumbs_down' OR instr(metadata, '"preference_suppressed"') > 0)`,
    )
    .all(JSON.stringify(updates.map((item) => item.id))) as Array<{
    article_id: string;
  }>;
  reconcileRejectionTraining(restored.map((row) => row.article_id));
}

function excludeDeletedReadingInterests(
  db: Database.Database,
  targets: DeletedInterest[],
  now: number,
): void {
  const updates: Array<{ id: string; metadata: string }> = [];
  for (const row of readingExclusionsForDeletedPreferences(db, targets, now)) {
    const metadata = parseSafeInteractionMetadata(row.metadata);
    if (
      !Array.isArray(metadata.preference_deltas) &&
      !Array.isArray(metadata.archived_preference_deltas) &&
      !Array.isArray(metadata.reading_interest_exclusions) &&
      !(metadata.training_reset_at && metadata.ranking_scores)
    )
      continue;
    const exclusions = Array.isArray(metadata.reading_interest_exclusions)
      ? metadata.reading_interest_exclusions
      : [];
    if (exclusions.includes(row.prefId)) continue;
    metadata.reading_interest_exclusions = [...exclusions, row.prefId];
    updates.push({ id: row.id, metadata: JSON.stringify(metadata) });
  }
  batchUpdateInteractionMetadata(updates, db);
}

// Discard archived contributions in the same transaction as their rule.
// A suppressed action can carry a reversed contribution for the opposite
// polarity without a preference row of its own. Delete the whole feature
// group so even those entries cannot follow a future, unrelated restore.
function discardArchivedDeltas(
  db: Database.Database,
  removed: DeletedInterest[],
): void {
  if (!removed.length) return;
  const ids = new Set(removed.map((row) => row.original_id));
  const groups = new Set(removed.map((row) => row.type + '\0' + row.label));
  const rows = db
    .prepare(
      `
    SELECT id,metadata FROM user_interactions
     WHERE instr(metadata, '"archived_preference_deltas"')>0
  `,
    )
    .iterate() as Iterable<{ id: string; metadata: string }>;
  const updates: Array<{ id: string; metadata: string }> = [];
  for (const row of rows) {
    const metadata = parseSafeInteractionMetadata(row.metadata);
    const prior = metadata.archived_preference_deltas;
    if (!Array.isArray(prior)) continue;
    const retained = prior.filter((entry) => {
      if (!entry || typeof entry !== 'object') return true;
      return (
        !ids.has(entry.preferenceId ?? entry.id) &&
        !groups.has(entry.type + '\0' + entry.label)
      );
    });
    if (retained.length === prior.length) continue;
    if (retained.length) metadata.archived_preference_deltas = retained;
    else delete metadata.archived_preference_deltas;
    updates.push({ id: row.id, metadata: JSON.stringify(metadata) });
  }
  batchUpdateInteractionMetadata(updates, db);
}

function fencePreferenceDeltasForDeletedPreference(
  db: Database.Database,
  target: { prefId: string; type: string; label: string },
): void {
  const rows = db
    .prepare(
      `SELECT id, metadata
       FROM user_interactions
       WHERE json_type(
         CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
         '$.preference_deltas'
       ) = 'array'`,
    )
    .all() as Array<{
    id: string;
    metadata: string | null;
  }>;
  if (!rows.length) return;

  const hasFeature = Boolean(target.type && target.label);
  const updates: Array<{ id: string; metadata: string }> = [];
  for (const row of rows) {
    const metadata = parseSafeInteractionMetadata(row.metadata);
    if (!Array.isArray(metadata.preference_deltas)) continue;

    const kept: unknown[] = [];
    const fenced: unknown[] = [];
    for (const item of metadata.preference_deltas) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        kept.push(item);
        continue;
      }
      const entry = item as Record<string, unknown>;
      const entryPrefId =
        typeof entry.preferenceId === 'string'
          ? entry.preferenceId
          : typeof entry.id === 'string'
            ? entry.id
            : '';
      const matches = hasFeature
        ? (entry.type === target.type && entry.label === target.label) ||
          ((!entry.type || !entry.label) && entryPrefId === target.prefId)
        : entryPrefId === target.prefId;
      if (matches) {
        fenced.push(entry);
      } else {
        kept.push(item);
      }
    }

    if (!fenced.length) continue;
    const existingArchived = Array.isArray(metadata.archived_preference_deltas)
      ? metadata.archived_preference_deltas
      : [];
    metadata.archived_preference_deltas = [...existingArchived, ...fenced];
    if (kept.length > 0) {
      metadata.preference_deltas = kept;
    } else {
      delete metadata.preference_deltas;
    }
    updates.push({ id: row.id, metadata: JSON.stringify(metadata) });
  }

  batchUpdateInteractionMetadata(updates, db);
}

function clearTrainingResetMarkers(
  db: Database.Database,
  restored: ArchivedPreferenceRow[],
): void {
  // An open can carry a reset marker even when it never generated preference
  // deltas. Only restore that evidence with the reset that archived it.
  const resetTimes = new Set(
    restored
      .filter((row) => row.archive_reason === 'reset_training')
      .map((row) => row.archived_at),
  );
  if (!resetTimes.size) return;
  const rows = db
    .prepare(
      `SELECT id, metadata
       FROM user_interactions
       WHERE COALESCE(
         json_extract(
           CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
           '$.training_reset_at'
         ),
         0
       ) != 0`,
    )
    .all() as Array<{ id: string; metadata: string | null }>;
  if (!rows.length) return;

  const updates: Array<{ id: string; metadata: string }> = [];
  for (const row of rows) {
    const metadata = parseSafeInteractionMetadata(row.metadata);
    if (
      !resetTimes.has(Number(metadata.training_reset_at)) ||
      (Array.isArray(metadata.archived_preference_deltas) &&
        metadata.archived_preference_deltas.length)
    )
      continue;
    delete metadata.training_reset_at;
    // A full reset removed even empty deltas. Restore that marker on
    // recorded decisions so a later deletion can exclude these opens too.
    if (
      metadata.ranking_scores &&
      !Array.isArray(metadata.preference_deltas) &&
      !Array.isArray(metadata.archived_preference_deltas)
    ) {
      metadata.preference_deltas = [];
    }
    updates.push({ id: row.id, metadata: JSON.stringify(metadata) });
  }
  restoreInteractionMetadata(db, updates);
}

type ActivePreferenceRowState = {
  id: string;
  label: string;
  type: string;
  polarity: 'positive' | 'negative';
  strength: number;
  raw_mass: number | null;
  evidence_count: number;
  evidence_mass: number | null;
  last_reinforced: number;
  explanation: string | null;
  created_at: number;
};

function restoreArchivedRows(
  rows: ArchivedPreferenceRow[],
  now: number,
): {
  restoredRowCount: number;
  restoredGroupCount: number;
  hasNegativeNetMass: boolean;
} {
  const validRows = rows.filter(isValidRestorableArchiveRow);
  if (validRows.length === 0) {
    return {
      restoredRowCount: 0,
      restoredGroupCount: 0,
      hasNegativeNetMass: false,
    };
  }

  const db = getDb();
  const validByOriginalId = new Map<string, ArchivedPreferenceRow>();
  const targetGroups = new Set<string>();
  const uniquePairs: Array<[string, string]> = [];
  for (const row of validRows) {
    validByOriginalId.set(row.original_id, row);
    const groupKey = `${row.type}\0${row.label}`;
    if (!targetGroups.has(groupKey)) {
      targetGroups.add(groupKey);
      uniquePairs.push([row.type, row.label]);
    }
  }

  const archivedInteractionRows = db
    .prepare(
      `SELECT id, timestamp, metadata
       FROM user_interactions
       WHERE json_type(
         CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,
         '$.archived_preference_deltas'
       ) = 'array' OR instr(metadata, '"reading_interest_exclusions"')>0
       ORDER BY timestamp ASC, rowid ASC`,
    )
    .all() as Array<{ id: string; timestamp: number; metadata: string | null }>;

  type PendingUndoneDiscount = {
    preferenceId: string;
    type: string;
    label: string;
    polarity: 'positive' | 'negative';
    delta: number;
    timestamp: number;
    consumed: boolean;
  };
  const pendingDiscountsByTriple = new Map<string, PendingUndoneDiscount[]>();
  const parsedInteractions = archivedInteractionRows.map((interaction) => {
    const metadata = parseSafeInteractionMetadata(interaction.metadata);
    // Suppressed interactions are still in history, but their deltas must
    // remain subtracted until the rejection is withdrawn.
    const isUndone =
      Number(metadata.undone_at || 0) !== 0 ||
      Boolean(metadata.preference_suppressed);
    const rawArchived = Array.isArray(metadata.archived_preference_deltas)
      ? metadata.archived_preference_deltas
      : [];
    if (isUndone) {
      for (const item of rawArchived) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const entry = item as Record<string, unknown>;
        if (entry.reversed === true) continue;
        const entryPrefId =
          typeof entry.preferenceId === 'string'
            ? entry.preferenceId
            : typeof entry.id === 'string'
              ? entry.id
              : '';
        const fallbackRow = entryPrefId
          ? validByOriginalId.get(entryPrefId)
          : undefined;
        // A newer preference can have the same label as one permanently
        // discarded. Its balance must never absorb that old reversal.
        if (entryPrefId && !fallbackRow) continue;
        const entryType =
          typeof entry.type === 'string' && entry.type
            ? entry.type
            : (fallbackRow?.type ?? '');
        const entryLabel =
          typeof entry.label === 'string' && entry.label
            ? entry.label
            : (fallbackRow?.label ?? '');
        const rawPolarity =
          entry.polarity === 'positive' || entry.polarity === 'negative'
            ? entry.polarity
            : fallbackRow?.polarity;
        if (
          !entryType ||
          !entryLabel ||
          (rawPolarity !== 'positive' && rawPolarity !== 'negative') ||
          !targetGroups.has(`${entryType}\0${entryLabel}`)
        ) {
          continue;
        }
        const deltaValue = Number(entry.delta);
        if (!Number.isFinite(deltaValue) || deltaValue < 0) continue;
        const tripleKey = `${entryType}\0${entryLabel}\0${rawPolarity}`;
        const list = pendingDiscountsByTriple.get(tripleKey);
        const discount: PendingUndoneDiscount = {
          preferenceId: entryPrefId,
          type: entryType,
          label: entryLabel,
          polarity: rawPolarity,
          delta: deltaValue,
          timestamp: Number(interaction.timestamp),
          consumed: false,
        };
        if (list) list.push(discount);
        else pendingDiscountsByTriple.set(tripleKey, [discount]);
      }
    }
    return { id: interaction.id, metadata, isUndone };
  });

  const activeByTriple = new Map<string, ActivePreferenceRowState>();
  for (let offset = 0; offset < uniquePairs.length; offset += 350) {
    const chunk = uniquePairs.slice(offset, offset + 350);
    const placeholders = chunk.map(() => '(?, ?)').join(', ');
    const params = chunk.flatMap(([type, label]) => [type, label]);
    const existingRows = db
      .prepare(
        `SELECT id, label, type, polarity, strength, raw_mass, evidence_count, evidence_mass,
                last_reinforced, explanation, created_at
         FROM user_preference_memory
         WHERE (type, label) IN (${placeholders})
         ORDER BY COALESCE(raw_mass, strength) DESC, last_reinforced DESC, id ASC`,
      )
      .all(...params) as Array<{
      id: string;
      label: string;
      type: string;
      polarity: string;
      strength: number;
      raw_mass: number | null;
      evidence_count: number;
      evidence_mass: number | null;
      last_reinforced: number;
      explanation: string | null;
      created_at: number;
    }>;
    for (const existing of existingRows) {
      if (existing.polarity !== 'positive' && existing.polarity !== 'negative')
        continue;
      const tripleKey = `${existing.type}\0${existing.label}\0${existing.polarity}`;
      if (!activeByTriple.has(tripleKey)) {
        activeByTriple.set(tripleKey, {
          ...existing,
          polarity: existing.polarity,
        });
      }
    }
  }

  const idExists = db.prepare(
    'SELECT 1 FROM user_preference_memory WHERE id = ? LIMIT 1',
  );
  const insertRestored = db.prepare(
    `INSERT INTO user_preference_memory
       (id, label, type, polarity, strength, raw_mass, evidence_count, evidence_mass, last_reinforced, explanation, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateMerged = db.prepare(
    `UPDATE user_preference_memory
     SET strength = ?,
         raw_mass = ?,
         evidence_count = ?,
         evidence_mass = ?,
         last_reinforced = ?,
         explanation = ?,
         created_at = ?
     WHERE id = ?`,
  );
  const deleteArchived = db.prepare(
    'DELETE FROM user_preference_memory_archive WHERE original_id = ?',
  );

  let restoredRowCount = 0;
  const processedGroups = new Set<string>();

  for (const row of validRows) {
    const rowStored = readStoredStrengthAndMass(row.strength, row.raw_mass);
    const rawEvidence = Number(row.evidence_count);
    let remainingEvidence =
      Number.isFinite(rawEvidence) && rawEvidence > 0 ? rawEvidence : 1;
    let remainingEvidenceMass = readStoredEvidenceMass(
      remainingEvidence,
      row.evidence_mass,
    );
    const rawLastReinforced = Number(row.last_reinforced);
    const restoredLastReinforced =
      Number.isFinite(rawLastReinforced) && rawLastReinforced > 0
        ? rawLastReinforced
        : now;
    const rawCreatedAt = Number(row.created_at);
    const restoredCreatedAt =
      Number.isFinite(rawCreatedAt) && rawCreatedAt > 0 ? rawCreatedAt : now;

    const tripleKey = `${row.type}\0${row.label}\0${row.polarity}`;
    const candidates = pendingDiscountsByTriple.get(tripleKey) || [];
    const archivedAt = Number(row.archived_at);
    const matchedDiscounts: PendingUndoneDiscount[] = [];
    for (const item of candidates) {
      if (item.consumed || matchedDiscounts.length >= remainingEvidence)
        continue;
      if (item.preferenceId && item.preferenceId === row.original_id) {
        matchedDiscounts.push(item);
      }
    }
    for (const item of candidates) {
      if (item.consumed || matchedDiscounts.length >= remainingEvidence)
        continue;
      if (matchedDiscounts.includes(item)) continue;
      if (item.preferenceId && item.preferenceId !== row.original_id) {
        continue;
      }
      if (
        Number.isFinite(archivedAt) &&
        archivedAt > 0 &&
        Number.isFinite(item.timestamp) &&
        item.timestamp > archivedAt
      ) {
        continue;
      }
      matchedDiscounts.push(item);
    }

    let remainingMass = rowStored.storedMass;
    for (const discount of matchedDiscounts) {
      discount.consumed = true;
      remainingEvidence = Math.max(0, remainingEvidence - 1);
      const decayFactor = getDecayMultiplier(
        discount.timestamp,
        restoredLastReinforced,
      );
      remainingMass = Math.max(0, remainingMass - discount.delta * decayFactor);
      remainingEvidenceMass = Math.max(
        0,
        Math.min(remainingEvidence, remainingEvidenceMass - decayFactor),
      );
    }

    deleteArchived.run(row.original_id);
    processedGroups.add(`${row.type}|${row.label}`);

    if (matchedDiscounts.length > 0 && remainingEvidence === 0) {
      continue;
    }

    const nextMass =
      matchedDiscounts.length > 0
        ? remainingMass > 0
          ? remainingMass
          : Math.min(rowStored.storedMass, 0.02)
        : rowStored.storedMass;
    const nextStrength =
      matchedDiscounts.length > 0
        ? Math.max(0, Math.min(1, Math.min(rowStored.storedStrength, nextMass)))
        : rowStored.storedStrength;

    const existing = activeByTriple.get(tripleKey);
    if (existing) {
      const existingStored = readStoredStrengthAndMass(
        existing.strength,
        existing.raw_mass,
      );
      const mergedLastReinforced = Math.max(
        existing.last_reinforced,
        restoredLastReinforced,
      );
      const existingScale = getDecayMultiplier(
        existing.last_reinforced,
        mergedLastReinforced,
      );
      const restoredScale = getDecayMultiplier(
        restoredLastReinforced,
        mergedLastReinforced,
      );
      const mergedMass =
        existingStored.storedMass * existingScale + nextMass * restoredScale;
      const mergedStrength = Math.max(
        0,
        Math.min(
          1,
          existingStored.storedStrength * existingScale +
            nextStrength * restoredScale,
        ),
      );
      const mergedEvidence = (existing.evidence_count || 0) + remainingEvidence;
      const mergedEvidenceMass =
        readStoredEvidenceMass(
          existing.evidence_count,
          existing.evidence_mass,
        ) *
          existingScale +
        remainingEvidenceMass * restoredScale;
      const mergedCreatedAt = Math.min(existing.created_at, restoredCreatedAt);
      const mergedExplanation = existing.explanation?.trim()
        ? existing.explanation
        : (row.explanation ?? '');

      updateMerged.run(
        mergedStrength,
        mergedMass,
        mergedEvidence,
        mergedEvidenceMass,
        mergedLastReinforced,
        mergedExplanation,
        mergedCreatedAt,
        existing.id,
      );
      existing.strength = mergedStrength;
      existing.raw_mass = mergedMass;
      existing.evidence_count = mergedEvidence;
      existing.evidence_mass = mergedEvidenceMass;
      existing.last_reinforced = mergedLastReinforced;
      existing.explanation = mergedExplanation;
      existing.created_at = mergedCreatedAt;
      restoredRowCount += 1;
    } else {
      const targetId = idExists.get(row.original_id)
        ? crypto.randomUUID()
        : row.original_id;
      const explanation = row.explanation ?? '';
      insertRestored.run(
        targetId,
        row.label,
        row.type,
        row.polarity,
        nextStrength,
        nextMass,
        remainingEvidence,
        remainingEvidenceMass,
        restoredLastReinforced,
        explanation,
        restoredCreatedAt,
      );
      activeByTriple.set(tripleKey, {
        id: targetId,
        label: row.label,
        type: row.type,
        polarity: row.polarity,
        strength: nextStrength,
        raw_mass: nextMass,
        evidence_count: remainingEvidence,
        evidence_mass: remainingEvidenceMass,
        last_reinforced: restoredLastReinforced,
        explanation,
        created_at: restoredCreatedAt,
      });
      restoredRowCount += 1;
    }
  }

  const metadataUpdates: Array<{ id: string; metadata: string }> = [];
  for (const item of parsedInteractions) {
    const { id, metadata, isUndone } = item;
    let restoredInterest = false;
    if (Array.isArray(metadata.reading_interest_exclusions)) {
      const remaining = metadata.reading_interest_exclusions.filter(
        (id) => !validByOriginalId.has(id),
      );
      restoredInterest =
        remaining.length !== metadata.reading_interest_exclusions.length;
      if (remaining.length) metadata.reading_interest_exclusions = remaining;
      else delete metadata.reading_interest_exclusions;
    }
    const keptArchived: unknown[] = [];
    const unfenced: unknown[] = [];
    for (const rawEntry of Array.isArray(metadata.archived_preference_deltas)
      ? metadata.archived_preference_deltas
      : []) {
      if (
        !rawEntry ||
        typeof rawEntry !== 'object' ||
        Array.isArray(rawEntry)
      ) {
        keptArchived.push(rawEntry);
        continue;
      }
      const entry = rawEntry as Record<string, unknown>;
      const entryPrefId =
        typeof entry.preferenceId === 'string'
          ? entry.preferenceId
          : typeof entry.id === 'string'
            ? entry.id
            : '';
      const fallbackRow = entryPrefId
        ? validByOriginalId.get(entryPrefId)
        : undefined;
      // A suppressed save can have a zero balance and no active preference
      // row. Its already reversed delta must follow the archived rejection.
      // For live balances, a different ID denotes a different preference.
      if (entryPrefId && !fallbackRow && entry.reversed !== true) {
        keptArchived.push(rawEntry);
        continue;
      }
      const entryType =
        typeof entry.type === 'string' && entry.type
          ? entry.type
          : (fallbackRow?.type ?? '');
      const entryLabel =
        typeof entry.label === 'string' && entry.label
          ? entry.label
          : (fallbackRow?.label ?? '');
      const entryPolarity =
        entry.polarity === 'positive' || entry.polarity === 'negative'
          ? entry.polarity
          : fallbackRow?.polarity;

      if (
        !entryType ||
        !entryLabel ||
        !targetGroups.has(`${entryType}\0${entryLabel}`)
      ) {
        keptArchived.push(rawEntry);
        continue;
      }

      if (!isUndone && entry.reversed === true) {
        // This delta was already subtracted before the preference was archived
        // and its replay was blocked while archived; do not re-arm it.
        continue;
      }

      const activeRow =
        entryPolarity === 'positive' || entryPolarity === 'negative'
          ? activeByTriple.get(`${entryType}\0${entryLabel}\0${entryPolarity}`)
          : undefined;
      const nextEntry: Record<string, unknown> = {
        ...entry,
        ...(entryType ? { type: entryType } : {}),
        ...(entryLabel ? { label: entryLabel } : {}),
        ...(entryPolarity ? { polarity: entryPolarity } : {}),
        ...(activeRow
          ? { preferenceId: activeRow.id }
          : entryPrefId
            ? { preferenceId: entryPrefId }
            : {}),
        ...(isUndone ? { reversed: true } : {}),
      };
      unfenced.push(nextEntry);
    }

    if (unfenced.length === 0) {
      if (restoredInterest)
        metadataUpdates.push({ id, metadata: JSON.stringify(metadata) });
      continue;
    }
    const existingDeltas = Array.isArray(metadata.preference_deltas)
      ? metadata.preference_deltas
      : [];
    metadata.preference_deltas = [...existingDeltas, ...unfenced];
    if (keptArchived.length > 0) {
      metadata.archived_preference_deltas = keptArchived;
    } else {
      delete metadata.archived_preference_deltas;
      delete metadata.training_reset_at;
    }
    metadataUpdates.push({ id, metadata: JSON.stringify(metadata) });
  }
  restoreInteractionMetadata(db, metadataUpdates);

  const activeRows = db
    .prepare(
      `SELECT id, label, type, polarity, strength, raw_mass, evidence_count, evidence_mass,
              last_reinforced, explanation, created_at
       FROM user_preference_memory`,
    )
    .all() as PreferenceMemoryInputRow[];
  const hasNegativeNetMass =
    processedGroups.size > 0 &&
    resolveNetPreferences(
      activeRows.filter((row) =>
        processedGroups.has(`${row.type}|${row.label}`),
      ),
      { now },
    ).some((group) => group.polarity === 'negative');

  return {
    restoredRowCount,
    restoredGroupCount: processedGroups.size,
    hasNegativeNetMass,
  };
}

function updateRankingProvider(value: string): {
  success: boolean;
  message?: string;
  provider?: string;
  configured?: boolean;
  changed?: boolean;
} {
  if (!isRankingProvider(value)) {
    return { success: false, message: 'Invalid ranking provider' };
  }

  const db = getDb();
  const now = Date.now();
  const changed = db
    .transaction(() => {
      const currentProvider = getRankingProviderSnapshot().provider;
      if (currentProvider === value) return false;

      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('ranking_provider', ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value, updated_at = excluded.updated_at`,
      ).run(value, now);
      advanceRankingProviderRevision(now);
      // Retry-After is provider-specific; carrying Jev's cooldown into a new
      // provider selection can leave the newly selected scorer blocked.
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'provider_cooldown_jev_process'",
      ).run();

      // The legacy jev_score column stores whichever selected provider is
      // active. Clear it and recompute fallback combined scores in one pass so
      // old provider scores are never reused under the new selection.
      clearProviderScoresAndRefreshCombinedScores();
      if (value === 'local') {
        // The queue also carries unfinished local repairs. Drop completed
        // heuristic work and let the poller finish the rest without a provider.
        db.prepare(
          'DELETE FROM ranking_refresh_queue WHERE heuristic_revision = requested_revision',
        ).run();
        db.prepare("DELETE FROM jobs WHERE type = 'jev_process'").run();
        return true;
      }
      db.prepare('DELETE FROM ranking_refresh_queue').run();
      db.prepare(
        "DELETE FROM jobs WHERE type = 'jev_process' AND status != 'processing'",
      ).run();

      const revision = getRankingFeedbackRevision();
      queueActiveWindowRankingRefresh({
        now,
        revision,
        respectRateLimit: false,
      });

      return true;
    })
    .immediate();

  if (changed) {
    if (value === 'local') cancelRankingRequests();
    wakePoller();
  }

  return {
    success: true,
    provider: value,
    configured: isRankingProviderConfigured(value),
    changed,
    message: !changed
      ? 'Ranking provider is already selected'
      : value === 'local'
        ? 'Local ranking is active. External ranking scores have been cleared.'
        : 'Ranking provider updated. Article scores are being recalculated.',
  };
}

function applyRestoredNegativePreferences(): void {
  const db = getDb();
  const visibleCandidates = db
    .prepare(
      `SELECT a.id FROM articles a
       JOIN feeds f ON f.id = a.feed_id
       WHERE f.enabled = 1
         AND a.cleared_at IS NULL
         AND COALESCE(a.hidden, 0) = 0
         AND COALESCE(a.rejected, 0) = 0
         AND COALESCE(a.thumbs_down, 0) = 0`,
    )
    .all() as Array<{ id: string }>;
  if (visibleCandidates.length > 0) {
    applyPreferenceModelToArticles(
      visibleCandidates.map((row) => row.id),
      { skipHeuristicUpdate: true },
    );
  }
}

export const MIN_AUTO_MARK_READ_DAYS = 0;
export const MAX_AUTO_MARK_READ_DAYS = 365;

function normalizeAutoMarkReadDays(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) &&
      raw >= MIN_AUTO_MARK_READ_DAYS &&
      raw <= MAX_AUTO_MARK_READ_DAYS
      ? raw
      : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isInteger(parsed) &&
      parsed >= MIN_AUTO_MARK_READ_DAYS &&
      parsed <= MAX_AUTO_MARK_READ_DAYS
      ? parsed
      : null;
  }
  return null;
}

export function getGlobalAutoMarkReadDays(
  db: Database.Database = getDb(),
): number {
  const row = db
    .prepare("SELECT value FROM app_settings WHERE key = 'auto_mark_read_days'")
    .get() as { value: string } | undefined;
  return normalizeAutoMarkReadDays(row?.value) ?? 0;
}

export function resolveEffectiveAutoMarkReadDays(
  feedAutoMarkReadDays: number | null | undefined,
  globalAutoMarkReadDays: number,
): number {
  const normalizedGlobal =
    normalizeAutoMarkReadDays(globalAutoMarkReadDays) ?? 0;
  if (feedAutoMarkReadDays === null || feedAutoMarkReadDays === undefined) {
    return normalizedGlobal;
  }
  const normalizedFeed = normalizeAutoMarkReadDays(feedAutoMarkReadDays);
  return normalizedFeed ?? normalizedGlobal;
}

export function getGlobalStreamDefaults(db: Database.Database = getDb()): {
  defaultArticleSort: ArticleSort;
  defaultFeedFilter: FeedFilter;
} {
  const rows = db
    .prepare(
      "SELECT key, value FROM app_settings WHERE key IN ('default_article_sort', 'default_feed_filter')",
    )
    .all() as Array<{ key: string; value: string }>;
  let rawSort: string | undefined;
  let rawFilter: string | undefined;
  for (const row of rows) {
    if (row.key === 'default_article_sort') rawSort = row.value;
    if (row.key === 'default_feed_filter') rawFilter = row.value;
  }
  return {
    defaultArticleSort: parseArticleSort(rawSort, 'ranked'),
    defaultFeedFilter: parseFeedFilter(rawFilter, 'all'),
  };
}

function upsertAppSetting(
  db: Database.Database,
  key: string,
  value: string,
  now: number,
): void {
  db.prepare(
    'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, value, now);
}

type GlobalFilterRuleSettingKey =
  | typeof GLOBAL_BLOCK_RULES_SETTING_KEY
  | typeof GLOBAL_KEEP_RULES_SETTING_KEY
  | typeof GLOBAL_MARK_READ_RULES_SETTING_KEY
  | typeof GLOBAL_AUTO_SAVE_RULES_SETTING_KEY
  | typeof GLOBAL_AUTO_TAG_RULES_SETTING_KEY;

function mapFilterRuleFieldToGlobalKey(
  field: FilterRuleFieldName,
): GlobalFilterRuleSettingKey {
  switch (field) {
    case 'keep_rules':
      return GLOBAL_KEEP_RULES_SETTING_KEY;
    case 'mark_read_rules':
      return GLOBAL_MARK_READ_RULES_SETTING_KEY;
    case 'auto_save_rules':
      return GLOBAL_AUTO_SAVE_RULES_SETTING_KEY;
    case 'auto_tag_rules':
      return GLOBAL_AUTO_TAG_RULES_SETTING_KEY;
    case 'block_rules':
      return GLOBAL_BLOCK_RULES_SETTING_KEY;
  }
}

export function applySettingsMutation(
  key: string,
  value: string,
): {
  success: boolean;
  message?: string;
  field?: GlobalFilterRuleSettingKey;
  provider?: string;
  configured?: boolean;
  changed?: boolean;
  defaultArticleSort?: ArticleSort;
  defaultFeedFilter?: FeedFilter;
  globalBlockRules?: string;
  globalKeepRules?: string;
  globalMarkReadRules?: string;
  globalAutoSaveRules?: string;
  globalAutoTagRules?: string;
  restoredCount?: number;
} {
  const db = getDb();

  if (key === 'ranking_provider') return updateRankingProvider(value);

  if (key === READING_INTEREST_MODE) {
    if (value !== 'off' && value !== 'reading' && value !== 'highlights') {
      return { success: false, message: 'Unknown recent reading setting.' };
    }
    const changed = db
      .transaction(() => {
        if (getReadingInterestMode(db) === value) return false;
        const now = Date.now();
        upsertAppSetting(db, key, value, now);
        advanceReadingProgressRevision(db, now);
        return true;
      })
      .immediate();
    if (changed) scheduleReadingDepthRefresh();
    return { success: true, changed };
  }

  if (key === AUTO_HIDE_STRONG_DISLIKES) {
    if (value !== 'true' && value !== 'false') {
      return {
        success: false,
        message: 'Expected true or false for automatic hiding.',
      };
    }
    upsertAppSetting(db, key, value, Date.now());
    return { success: true };
  }

  if (
    key === GLOBAL_BLOCK_RULES_SETTING_KEY ||
    key === GLOBAL_KEEP_RULES_SETTING_KEY ||
    key === GLOBAL_MARK_READ_RULES_SETTING_KEY ||
    key === GLOBAL_AUTO_SAVE_RULES_SETTING_KEY ||
    key === GLOBAL_AUTO_TAG_RULES_SETTING_KEY
  ) {
    const existing = getGlobalFilterRules(db);
    const body =
      key === GLOBAL_BLOCK_RULES_SETTING_KEY
        ? { block_rules: value }
        : key === GLOBAL_KEEP_RULES_SETTING_KEY
          ? { keep_rules: value }
          : key === GLOBAL_MARK_READ_RULES_SETTING_KEY
            ? { mark_read_rules: value }
            : key === GLOBAL_AUTO_SAVE_RULES_SETTING_KEY
              ? { auto_save_rules: value }
              : { auto_tag_rules: value };
    const parsed = parseFeedFilterRulesFields(body, existing);
    if (!parsed.valid) {
      return {
        success: false,
        message: parsed.error,
        field: mapFilterRuleFieldToGlobalKey(parsed.field),
      };
    }
    const now = Date.now();
    if (key === GLOBAL_BLOCK_RULES_SETTING_KEY) {
      upsertAppSetting(
        db,
        GLOBAL_BLOCK_RULES_SETTING_KEY,
        parsed.blockRules,
        now,
      );
    } else if (key === GLOBAL_KEEP_RULES_SETTING_KEY) {
      upsertAppSetting(
        db,
        GLOBAL_KEEP_RULES_SETTING_KEY,
        parsed.keepRules,
        now,
      );
    } else if (key === GLOBAL_MARK_READ_RULES_SETTING_KEY) {
      upsertAppSetting(
        db,
        GLOBAL_MARK_READ_RULES_SETTING_KEY,
        parsed.markReadRules,
        now,
      );
    } else if (key === GLOBAL_AUTO_SAVE_RULES_SETTING_KEY) {
      upsertAppSetting(
        db,
        GLOBAL_AUTO_SAVE_RULES_SETTING_KEY,
        parsed.autoSaveRules,
        now,
      );
    } else {
      upsertAppSetting(
        db,
        GLOBAL_AUTO_TAG_RULES_SETTING_KEY,
        parsed.autoTagRules,
        now,
      );
    }
    const message =
      key === GLOBAL_BLOCK_RULES_SETTING_KEY
        ? 'Global block rules saved.'
        : key === GLOBAL_KEEP_RULES_SETTING_KEY
          ? 'Global keep rules saved.'
          : key === GLOBAL_MARK_READ_RULES_SETTING_KEY
            ? 'Global mark-read rules saved.'
            : key === GLOBAL_AUTO_SAVE_RULES_SETTING_KEY
              ? 'Global auto-save rules saved.'
              : 'Global auto-tag rules saved.';
    return {
      success: true,
      globalBlockRules: parsed.blockRules,
      globalKeepRules: parsed.keepRules,
      globalMarkReadRules: parsed.markReadRules,
      globalAutoSaveRules: parsed.autoSaveRules,
      globalAutoTagRules: parsed.autoTagRules,
      message,
    };
  }

  if (key === 'global_filter_rules') {
    let payload: unknown;
    try {
      payload = JSON.parse(value);
    } catch {
      return {
        success: false,
        message: 'Invalid global filter rules payload.',
      };
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {
        success: false,
        message: 'Invalid global filter rules payload.',
      };
    }
    const candidate = payload as {
      global_block_rules?: unknown;
      global_keep_rules?: unknown;
      global_mark_read_rules?: unknown;
      global_auto_save_rules?: unknown;
      global_auto_tag_rules?: unknown;
    };
    const hasBlock = candidate.global_block_rules !== undefined;
    const hasKeep = candidate.global_keep_rules !== undefined;
    const hasMarkRead = candidate.global_mark_read_rules !== undefined;
    const hasAutoSave = candidate.global_auto_save_rules !== undefined;
    const hasAutoTag = candidate.global_auto_tag_rules !== undefined;
    if (!hasBlock && !hasKeep && !hasMarkRead && !hasAutoSave && !hasAutoTag) {
      return {
        success: false,
        message: 'Specify global filter rules to save.',
      };
    }
    const existing = getGlobalFilterRules(db);
    const parsed = parseFeedFilterRulesFields(
      {
        ...(hasBlock ? { block_rules: candidate.global_block_rules } : {}),
        ...(hasKeep ? { keep_rules: candidate.global_keep_rules } : {}),
        ...(hasMarkRead
          ? { mark_read_rules: candidate.global_mark_read_rules }
          : {}),
        ...(hasAutoSave
          ? { auto_save_rules: candidate.global_auto_save_rules }
          : {}),
        ...(hasAutoTag
          ? { auto_tag_rules: candidate.global_auto_tag_rules }
          : {}),
      },
      existing,
    );
    if (!parsed.valid) {
      return {
        success: false,
        message: parsed.error,
        field: mapFilterRuleFieldToGlobalKey(parsed.field),
      };
    }
    const now = Date.now();
    db.transaction(() => {
      if (parsed.blockRulesProvided) {
        upsertAppSetting(
          db,
          GLOBAL_BLOCK_RULES_SETTING_KEY,
          parsed.blockRules,
          now,
        );
      }
      if (parsed.keepRulesProvided) {
        upsertAppSetting(
          db,
          GLOBAL_KEEP_RULES_SETTING_KEY,
          parsed.keepRules,
          now,
        );
      }
      if (parsed.markReadRulesProvided) {
        upsertAppSetting(
          db,
          GLOBAL_MARK_READ_RULES_SETTING_KEY,
          parsed.markReadRules,
          now,
        );
      }
      if (parsed.autoSaveRulesProvided) {
        upsertAppSetting(
          db,
          GLOBAL_AUTO_SAVE_RULES_SETTING_KEY,
          parsed.autoSaveRules,
          now,
        );
      }
      if (parsed.autoTagRulesProvided) {
        upsertAppSetting(
          db,
          GLOBAL_AUTO_TAG_RULES_SETTING_KEY,
          parsed.autoTagRules,
          now,
        );
      }
    }).immediate();
    return {
      success: true,
      globalBlockRules: parsed.blockRules,
      globalKeepRules: parsed.keepRules,
      globalMarkReadRules: parsed.markReadRules,
      globalAutoSaveRules: parsed.autoSaveRules,
      globalAutoTagRules: parsed.autoTagRules,
      message: 'Global filter rules saved.',
    };
  }

  if (key === 'default_article_sort') {
    if (!isArticleSort(value)) {
      return {
        success: false,
        message: 'Choose a valid default article sort.',
      };
    }
    upsertAppSetting(db, 'default_article_sort', value, Date.now());
    return {
      success: true,
      defaultArticleSort: value,
      message: 'Default article sort saved.',
    };
  }

  if (key === 'default_feed_filter') {
    if (!isFeedFilter(value)) {
      return {
        success: false,
        message: 'Choose a valid default feed filter.',
      };
    }
    upsertAppSetting(db, 'default_feed_filter', value, Date.now());
    return {
      success: true,
      defaultFeedFilter: value,
      message: 'Default feed filter saved.',
    };
  }

  if (key === 'stream_defaults') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return { success: false, message: 'Invalid stream defaults payload.' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { success: false, message: 'Invalid stream defaults payload.' };
    }
    const candidate = parsed as {
      sort?: unknown;
      feedFilter?: unknown;
    };
    const hasSort = candidate.sort !== undefined;
    const hasFeedFilter = candidate.feedFilter !== undefined;
    if (!hasSort && !hasFeedFilter) {
      return {
        success: false,
        message: 'Specify at least one stream default to save.',
      };
    }
    if (hasSort && !isArticleSort(candidate.sort)) {
      return {
        success: false,
        message: 'Choose a valid default article sort.',
      };
    }
    if (hasFeedFilter && !isFeedFilter(candidate.feedFilter)) {
      return {
        success: false,
        message: 'Choose a valid default feed filter.',
      };
    }
    const now = Date.now();
    db.transaction(() => {
      if (hasSort && isArticleSort(candidate.sort)) {
        upsertAppSetting(db, 'default_article_sort', candidate.sort, now);
      }
      if (hasFeedFilter && isFeedFilter(candidate.feedFilter)) {
        upsertAppSetting(db, 'default_feed_filter', candidate.feedFilter, now);
      }
    }).immediate();
    const defaults = getGlobalStreamDefaults(db);
    return {
      success: true,
      defaultArticleSort: defaults.defaultArticleSort,
      defaultFeedFilter: defaults.defaultFeedFilter,
      message: 'Saved as default.',
    };
  }

  if (key === 'reset_training' && value === 'true') {
    const now = Date.now();
    db.transaction(() => {
      db.prepare(
        `INSERT OR REPLACE INTO user_preference_memory_archive
         (original_id, label, type, polarity, strength, raw_mass, evidence_count, evidence_mass,
          last_reinforced, explanation, created_at, archive_reason, archived_at)
         SELECT id, label, type, polarity,
                MIN(1.0, MAX(0.0, COALESCE(strength, 0))),
                MAX(
                  MIN(1.0, MAX(0.0, COALESCE(strength, 0))),
                  COALESCE(raw_mass, strength, 0)
                ),
                evidence_count, evidence_mass, last_reinforced, explanation, created_at,
                'reset_training', ?
         FROM user_preference_memory`,
      ).run(now);
      db.prepare('DELETE FROM user_preference_memory').run();
      const reconciled = reconcileAutoHiddenArticlesWithDetails({
        now,
        db,
        maxAgeMs: null,
        skipHeuristicUpdate: true,
      });

      const safeUiMeta =
        "CASE WHEN json_valid(ui.metadata) THEN ui.metadata ELSE '{}' END";
      const retainedInteractionRows = db
        .prepare(
          `SELECT ui.id, ui.metadata
           FROM user_interactions ui
           JOIN articles a ON a.id = ui.article_id
           WHERE COALESCE(json_extract(${safeUiMeta}, '$.undone_at'), 0) = 0
             AND (
               (
                 COALESCE(json_extract(${safeUiMeta}, '$.auto'), 0) = 0
                 AND (
                   (ui.interaction_type IN ('open', 'read') AND COALESCE(a.read, 0) = 1)
                   OR (ui.interaction_type = 'save' AND COALESCE(a.saved, 0) = 1)
                   OR (ui.interaction_type = 'thumbs_up' AND COALESCE(a.thumbs_up, 0) = 1)
                   OR (ui.interaction_type = 'boost' AND COALESCE(a.boosted, 0) = 1)
                   OR (
                     ui.interaction_type = 'thumbs_down'
                     AND (COALESCE(a.thumbs_down, 0) = 1 OR COALESCE(a.rejected, 0) = 1)
                   )
                   OR (
                     ui.interaction_type = 'reading_checkpoint'
                     AND COALESCE(a.saved, 0) = 1
                   )
                 )
               )
               OR (
                 ui.interaction_type = 'hide'
                 AND a.hidden = 1
                 AND a.cleared_at IS NULL
                 AND (
                   COALESCE(json_extract(${safeUiMeta}, '$.auto'), 0) = 0
                   OR COALESCE(
                     json_extract(${safeUiMeta}, '$.reason'),
                     'hide_on_open'
                   ) != 'preference_model'
                 )
                 AND NOT EXISTS (
                   SELECT 1
                   FROM user_interactions newer
                   WHERE newer.article_id = ui.article_id
                     AND newer.interaction_type IN ('unhide', 'restore', 'unreject', 'boost')
                     AND COALESCE(
                       json_extract(
                         CASE WHEN json_valid(newer.metadata) THEN newer.metadata ELSE '{}' END,
                         '$.undone_at'
                       ),
                       0
                     ) = 0
                     AND (
                       newer.timestamp > ui.timestamp
                       OR (newer.timestamp = ui.timestamp AND newer.rowid > ui.rowid)
                     )
                 )
               )
             )`,
        )
        .all() as Array<{ id: string; metadata: string | null }>;

      if (retainedInteractionRows.length > 0) {
        const retainedUpdates = retainedInteractionRows.map((row) => {
          const metadata = parseSafeInteractionMetadata(row.metadata);
          // Keep an earlier reset tied to its own archived preferences. A
          // later reset cannot make discarded history restorable again.
          if (!metadata.training_reset_at) metadata.training_reset_at = now;
          if (
            Array.isArray(metadata.preference_deltas) &&
            metadata.preference_deltas.length > 0
          ) {
            const existingArchived = Array.isArray(
              metadata.archived_preference_deltas,
            )
              ? metadata.archived_preference_deltas
              : [];
            metadata.archived_preference_deltas = [
              ...existingArchived,
              ...metadata.preference_deltas,
            ];
          }
          delete metadata.preference_deltas;
          return { id: row.id, metadata: JSON.stringify(metadata) };
        });
        batchUpdateInteractionMetadata(retainedUpdates, db);

        const retainedJson = JSON.stringify(
          retainedInteractionRows.map((row) => row.id),
        );
        db.prepare(
          'DELETE FROM user_interactions WHERE id NOT IN (SELECT value FROM json_each(?))',
        ).run(retainedJson);
      } else {
        db.prepare('DELETE FROM user_interactions').run();
      }

      refreshRankingAfterGlobalProfileMutation({
        interactionsCleared: true,
        unhiddenArticleIds: reconciled.unhiddenArticleIds,
      });
    }).immediate();
    return { success: true, message: 'Training data reset' };
  }

  if (key.startsWith('delete_pref_') && value === 'true') {
    const prefId = key.slice('delete_pref_'.length);
    if (!prefId) return { success: false, message: 'Preference id missing' };
    const now = Date.now();
    let restoredCount = 0;
    db.transaction(() => {
      const target = db
        .prepare('SELECT type, label FROM user_preference_memory WHERE id = ?')
        .get(prefId) as { type: string; label: string } | undefined;
      if (!target) return;

      let deletedChanges: number;
      if (target.type && target.label) {
        db.prepare(
          `INSERT OR REPLACE INTO user_preference_memory_archive
           (original_id, label, type, polarity, strength, raw_mass, evidence_count, evidence_mass,
            last_reinforced, explanation, created_at, archive_reason, archived_at)
           SELECT id, label, type, polarity,
                  MIN(1.0, MAX(0.0, COALESCE(strength, 0))),
                  MAX(
                    MIN(1.0, MAX(0.0, COALESCE(strength, 0))),
                    COALESCE(raw_mass, strength, 0)
                  ),
                  evidence_count, evidence_mass, last_reinforced, explanation, created_at,
                  'user_deleted', ?
           FROM user_preference_memory
           WHERE type = ? AND label = ?`,
        ).run(now, target.type, target.label);
        deletedChanges = db
          .prepare(
            'DELETE FROM user_preference_memory WHERE type = ? AND label = ?',
          )
          .run(target.type, target.label).changes;
      } else {
        db.prepare(
          `INSERT OR REPLACE INTO user_preference_memory_archive
           (original_id, label, type, polarity, strength, raw_mass, evidence_count, evidence_mass,
            last_reinforced, explanation, created_at, archive_reason, archived_at)
           SELECT id, label, type, polarity,
                  MIN(1.0, MAX(0.0, COALESCE(strength, 0))),
                  MAX(
                    MIN(1.0, MAX(0.0, COALESCE(strength, 0))),
                    COALESCE(raw_mass, strength, 0)
                  ),
                  evidence_count, evidence_mass, last_reinforced, explanation, created_at,
                  'user_deleted', ?
           FROM user_preference_memory
           WHERE id = ?`,
        ).run(now, prefId);
        deletedChanges = db
          .prepare('DELETE FROM user_preference_memory WHERE id = ?')
          .run(prefId).changes;
      }

      if (deletedChanges > 0) {
        fencePreferenceDeltasForDeletedPreference(db, {
          prefId,
          type: target.type,
          label: target.label,
        });
        excludeDeletedReadingInterests(
          db,
          [{ ...target, original_id: prefId, archived_at: now }],
          now,
        );
        const refreshResult = refreshRankingAfterGlobalProfileMutation();
        restoredCount = refreshResult.unhiddenCount;
      }
    }).immediate();
    return { success: true, message: 'Preference deleted', restoredCount };
  }

  if (key.startsWith('restore_pref_') && value === 'true') {
    const prefId = key.slice('restore_pref_'.length).trim();
    if (!prefId) return { success: false, message: 'Preference id missing' };
    const now = Date.now();
    const restored = db
      .transaction(() => {
        const target = db
          .prepare(
            `SELECT type, label
             FROM user_preference_memory_archive
             WHERE original_id = ?
               AND ${USER_ARCHIVED_PREFERENCE_WHERE}`,
          )
          .get(prefId) as { type: string; label: string } | undefined;
        if (!target) return 0;

        const rows = db
          .prepare(
            `SELECT original_id, label, type, polarity, strength, raw_mass, evidence_count, evidence_mass,
                    last_reinforced, explanation, created_at, archive_reason, archived_at
             FROM user_preference_memory_archive
             WHERE type = ? AND label = ?
               AND ${USER_ARCHIVED_PREFERENCE_WHERE}
             ORDER BY archived_at ASC, original_id ASC`,
          )
          .all(target.type, target.label) as ArchivedPreferenceRow[];
        const { restoredGroupCount, hasNegativeNetMass } = restoreArchivedRows(
          rows,
          now,
        );
        if (restoredGroupCount > 0) {
          if (hasNegativeNetMass) {
            applyRestoredNegativePreferences();
          }
          refreshRankingAfterGlobalProfileMutation();
        }
        return restoredGroupCount;
      })
      .immediate();
    if (restored === 0) {
      return {
        success: false,
        message: 'Archived preference cannot be restored',
      };
    }
    return { success: true, message: 'Preference restored' };
  }

  if (key === 'restore_archived_training' && value === 'true') {
    const now = Date.now();
    const restored = db
      .transaction(() => {
        const rows = db
          .prepare(
            `SELECT original_id, label, type, polarity, strength, raw_mass, evidence_count, evidence_mass,
                    last_reinforced, explanation, created_at, archive_reason, archived_at
             FROM user_preference_memory_archive
             WHERE ${USER_ARCHIVED_PREFERENCE_WHERE}
             ORDER BY archived_at ASC, original_id ASC`,
          )
          .all() as ArchivedPreferenceRow[];
        const { restoredGroupCount, hasNegativeNetMass } = restoreArchivedRows(
          rows,
          now,
        );
        if (restoredGroupCount > 0) {
          clearTrainingResetMarkers(db, rows);
          if (hasNegativeNetMass) {
            applyRestoredNegativePreferences();
          }
          refreshRankingAfterGlobalProfileMutation();
        }
        return restoredGroupCount;
      })
      .immediate();
    if (restored === 0) {
      return {
        success: false,
        message: 'No archived preferences to restore',
      };
    }
    return {
      success: true,
      message:
        restored === 1
          ? '1 preference restored'
          : `${restored} preferences restored`,
    };
  }

  if (key.startsWith('delete_archived_pref_') && value === 'true') {
    const prefId = key.slice('delete_archived_pref_'.length).trim();
    if (!prefId) {
      return { success: false, message: 'Archived preference id missing' };
    }
    const deleted = db
      .transaction(() => {
        const target = db
          .prepare(
            `SELECT type, label
             FROM user_preference_memory_archive
             WHERE original_id = ?
               AND ${USER_ARCHIVED_PREFERENCE_WHERE}`,
          )
          .get(prefId) as { type: string; label: string } | undefined;
        if (!target) return 0;

        const removed = db
          .prepare(
            `DELETE FROM user_preference_memory_archive
             WHERE type = ? AND label = ?
               AND ${USER_ARCHIVED_PREFERENCE_WHERE}
             RETURNING original_id, type, label, archived_at`,
          )
          .all(target.type, target.label) as DeletedInterest[];
        // Legacy opens may still rely on the archive cutoff alone.
        excludeDeletedReadingInterests(db, removed, Date.now());
        discardArchivedDeltas(db, removed);
        return removed.length;
      })
      .immediate();
    if (deleted === 0) {
      return {
        success: false,
        message: 'Archived preference not found',
      };
    }
    return { success: true, message: 'Archived preference deleted' };
  }

  if (key === 'clear_archived_training' && value === 'true') {
    const cleared = db
      .transaction(() => {
        const removed = db
          .prepare(
            `DELETE FROM user_preference_memory_archive
             WHERE ${USER_ARCHIVED_PREFERENCE_WHERE}
             RETURNING original_id, type, label, archived_at`,
          )
          .all() as DeletedInterest[];
        excludeDeletedReadingInterests(db, removed, Date.now());
        discardArchivedDeltas(db, removed);
        return new Set(removed.map((row) => row.type + '|' + row.label)).size;
      })
      .immediate();
    if (cleared === 0) {
      return {
        success: false,
        message: 'No archived preferences to clear',
      };
    }
    return {
      success: true,
      message:
        cleared === 1
          ? '1 archived preference cleared'
          : `${cleared} archived preferences cleared`,
    };
  }

  db.prepare(
    'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, value, Date.now());
  return { success: true };
}
