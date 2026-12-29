// Use the exact same predicate for the partial index and the reconciliation
// query. SQLite can then skip manual hides, filters and undone actions without
// parsing historical interaction payloads on every feedback request.
const metadata = "CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END";
export const ACTIVE_PREFERENCE_HIDE = `
  interaction_type = 'hide'
  AND json_extract(${metadata}, '$.auto') = 1
  AND json_extract(${metadata}, '$.reason') = 'preference_model'
  AND COALESCE(json_extract(${metadata}, '$.undone_at'), 0) = 0`;
