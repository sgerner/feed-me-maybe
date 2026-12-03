/**
 * Compare Jev and SubQ scores when several candidates share one reader profile.
 * The input is a transformed cohort (each row's state has the compact_packed
 * reader_profile and candidate). Calls are grouped by exact profile hash and
 * appended to JSONL so successful batches can be resumed.
 *
 * Run with Node's built-in TypeScript stripping (Node >=22.12):
 *   node --experimental-strip-types scripts/evaluate-decision-batches.ts cohort.json batches.jsonl --batch-size 4
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JEV_DECISION_QUESTIONS } from '../src/lib/server/ai/decision-input.ts';
import {
  appendJsonl,
  type BackoffCliFlags,
  type BackoffOptions,
  completedCallKeys,
  computeRateLimitDelayMs,
  consumeBackoffFlag,
  createFailureTracker,
  type EvaluationErrorRecord,
  FORMAT_VERSION,
  formatCliError,
  formatEvaluationError,
  isObject,
  type JsonRecord,
  type Label,
  type ParsedCohortRow,
  parseRetryAfterMs,
  postSystemOne,
  type Provider,
  type ProviderConfig,
  readCohortFile,
  readJsonl,
  readProviderKeys,
  resolveBackoffSettings,
  responseUsageTokens,
  type RetryMeta,
  sha256,
  SYSTEMONE_PROVIDERS,
  toBackoffOptions,
} from './evaluation-common.ts';

export { type BackoffOptions, computeRateLimitDelayMs, parseRetryAfterMs };

type InputRow = ParsedCohortRow<
  JsonRecord | null,
  {
    reader_profile: JsonRecord;
    candidate: JsonRecord;
  }
>;
type ProfileGroup = {
  profileHash: string;
  readerProfile: JsonRecord;
  rows: InputRow[];
};
type BatchRowScore = {
  rowId: string;
  label: Label;
  candidateKey: string;
  would_open_noul: number | null;
  baseline: JsonRecord | null;
};
type BatchRecord = {
  recordType: 'batch';
  formatVersion: number;
  cohortHash: string;
  experimentHash: string;
  profileHash: string;
  requestHash: string;
  callKey: string;
  profileGroupIndex: number;
  batchIndex: number;
  batchSize: number;
  rowIds: string[];
  provider: Provider;
  model: string;
  resolvedModel: string | null;
  endpoint: string;
  status: 'ok' | 'error';
  recordedAt: string;
  latencyMs: number;
  requestBytes: number;
  responseBytes: number | null;
  usageTokens: Record<string, number> | null;
  rows: BatchRowScore[];
  error?: EvaluationErrorRecord;
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function readCohort(path: string): {
  rows: InputRow[];
  hash: string;
} {
  const { rows, hash } = readCohortFile<
    JsonRecord | null,
    { reader_profile: JsonRecord; candidate: JsonRecord }
  >(path, {
    parseBaseline: (rawBaseline) =>
      isObject(rawBaseline) ? rawBaseline : null,
    parseState: (rawState) => ({
      reader_profile: rawState.reader_profile,
      candidate: rawState.candidate,
    }),
  });
  return { rows, hash };
}

function groupByProfile(rows: InputRow[]): ProfileGroup[] {
  const groups = new Map<string, ProfileGroup>();
  for (const row of rows) {
    const profileHash = sha256(stableJson(row.state.reader_profile));
    const group = groups.get(profileHash) ?? {
      profileHash,
      readerProfile: row.state.reader_profile,
      rows: [],
    };
    group.rows.push(row);
    groups.set(profileHash, group);
  }
  return [...groups.values()];
}

function batchQuestions(candidateKeys: string[]): JsonRecord {
  return Object.fromEntries(
    candidateKeys.map((candidateKey) => [
      `would_open_${candidateKey}`,
      {
        ...JEV_DECISION_QUESTIONS.would_open,
        instructions: `${JEV_DECISION_QUESTIONS.would_open.instructions} Evaluate candidate ${candidateKey} in state.candidates; treat other candidates only as context.`,
      },
    ]),
  );
}

function makeRequest(group: ProfileGroup, rows: InputRow[], model: string) {
  const candidates: Record<string, JsonRecord> = {};
  const candidateKeys = rows.map((_, index) => `c${index}`);
  rows.forEach((row, index) => {
    candidates[candidateKeys[index]] = row.state.candidate;
  });
  const body = {
    state: {
      reader_profile: group.readerProfile,
      candidates,
    },
    model,
    questions: batchQuestions(candidateKeys),
  };
  return { body, candidateKeys, serialized: JSON.stringify(body) };
}

function blankRows(rows: InputRow[], candidateKeys: string[]): BatchRowScore[] {
  return rows.map((row, index) => ({
    rowId: row.id,
    label: row.label,
    candidateKey: candidateKeys[index],
    would_open_noul: null,
    baseline: row.baseline,
  }));
}

function fillScores(
  data: unknown,
  candidateKeys: string[],
  scores: BatchRowScore[],
): void {
  const answers = isObject(data) && isObject(data.answers) ? data.answers : {};
  const missing: string[] = [];
  for (let index = 0; index < candidateKeys.length; index += 1) {
    const answerName = `would_open_${candidateKeys[index]}`;
    const answer = isObject(answers[answerName]) ? answers[answerName] : {};
    const value = answer.noul;
    const number =
      value == null ||
      (typeof value !== 'number' &&
        (typeof value !== 'string' || !value.trim()))
        ? Number.NaN
        : Number(value);
    if (!Number.isFinite(number) || number < 0 || number > 1) {
      missing.push(answerName);
      continue;
    }
    scores[index].would_open_noul = number;
  }
  if (missing.length) {
    throw new Error(
      `API response has no usable score for ${missing.join(', ')}`,
    );
  }
}

export async function callBatch(
  group: ProfileGroup,
  rows: InputRow[],
  candidateKeys: string[],
  serializedBody: string,
  cohortHash: string,
  experimentHash: string,
  callKey: string,
  profileGroupIndex: number,
  batchIndex: number,
  batchSize: number,
  config: ProviderConfig,
  apiKey: string,
  options: BackoffOptions = {},
  retryMeta?: RetryMeta,
): Promise<BatchRecord> {
  const settings = resolveBackoffSettings({}, options);
  const startedAt = Date.now();
  const record: BatchRecord = {
    recordType: 'batch',
    formatVersion: FORMAT_VERSION,
    cohortHash,
    experimentHash,
    profileHash: group.profileHash,
    requestHash: sha256(serializedBody),
    callKey,
    profileGroupIndex,
    batchIndex,
    batchSize,
    rowIds: rows.map((row) => row.id),
    provider: config.provider,
    model: config.model,
    resolvedModel: null,
    endpoint: config.endpoint,
    status: 'error',
    recordedAt: new Date().toISOString(),
    latencyMs: 0,
    requestBytes: Buffer.byteLength(serializedBody, 'utf8'),
    responseBytes: null,
    usageTokens: null,
    rows: blankRows(rows, candidateKeys),
  };

  try {
    const { data } = await postSystemOne({
      endpoint: config.endpoint,
      apiKey,
      body: serializedBody,
      settings,
      retryMeta,
      onResponseBytes: (bytes) => {
        record.responseBytes = bytes;
      },
    });
    record.usageTokens = responseUsageTokens(data);
    record.resolvedModel =
      isObject(data) && typeof data.model === 'string' ? data.model : null;
    fillScores(data, candidateKeys, record.rows);
    record.status = 'ok';
  } catch (error) {
    record.error = formatEvaluationError(error, [apiKey]);
  }
  record.latencyMs = Date.now() - startedAt;
  return record;
}

function parseArgs(args: string[]) {
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    return { help: true as const };
  }
  const positionals: string[] = [];
  let batchSize: 4 | 8 = 4;
  const backoffFlags: BackoffCliFlags = {
    backoffBaseMs: null,
    maxBackoffMs: null,
  };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const inlineBatchSize = argument.match(/^--batch-size=(\d+)$/);
    const nextIndex = consumeBackoffFlag(args, index, backoffFlags);
    if (nextIndex !== null) {
      index = nextIndex;
    } else if (argument === '--batch-size' || inlineBatchSize) {
      const value = Number(
        inlineBatchSize ? inlineBatchSize[1] : args[++index],
      );
      if (value !== 4 && value !== 8) {
        throw new Error('--batch-size must be 4 or 8');
      }
      batchSize = value;
    } else if (argument.startsWith('--')) {
      throw new Error(`Unknown option: ${argument}`);
    } else {
      positionals.push(argument);
    }
  }
  if (positionals.length !== 2) {
    throw new Error('Expected INPUT.json OUTPUT.jsonl [--batch-size 4|8]');
  }
  return {
    help: false as const,
    inputPath: positionals[0],
    outputPath: positionals[1],
    batchSize,
    backoffBaseMs: backoffFlags.backoffBaseMs,
    maxBackoffMs: backoffFlags.maxBackoffMs,
  };
}

function printHelp(): void {
  process.stdout.write(
    [
      'Usage:',
      '  node --experimental-strip-types scripts/evaluate-decision-batches.ts INPUT.json OUTPUT.jsonl [--batch-size 4|8] [--backoff-base-ms MS] [--max-backoff-ms MS]',
      '',
      'The input rows must contain transformed compact_packed reader profiles and candidates.',
      'Rows are grouped by reader-profile hash; a request never mixes profile groups.',
      'Set JEV_API_KEY_FILE and SUBQ_API_KEY_FILE to files containing provider keys.',
      'Successful batches are recorded to JSONL and skipped on resume.',
    ].join('\n') + '\n',
  );
}

export const EXPERIMENT_HASH = sha256(
  stableJson({
    formatVersion: FORMAT_VERSION,
    models: SYSTEMONE_PROVIDERS.map(({ provider, model, endpoint }) => ({
      provider,
      model,
      endpoint,
    })),
    baseQuestion: JEV_DECISION_QUESTIONS.would_open,
    batchInstructions:
      'Evaluate candidate {candidateKey} in state.candidates; treat other candidates only as context.',
    input: 'compact_packed rows grouped by stable reader_profile hash',
  }),
);

export async function run(
  args: string[],
  options: BackoffOptions = {},
): Promise<void> {
  const parsed = parseArgs(args);
  if (parsed.help) {
    printHelp();
    return;
  }

  const settings = resolveBackoffSettings(parsed, options);
  const effectiveOptions = toBackoffOptions(settings);
  const inputPath = resolve(parsed.inputPath);
  const outputPath = resolve(parsed.outputPath);
  const { rows, hash: cohortHash } = readCohort(inputPath);
  const profileGroups = groupByProfile(rows);
  const keys = readProviderKeys();
  const existing = readJsonl(outputPath);
  const completed = completedCallKeys(
    existing,
    'batch',
    cohortHash,
    EXPERIMENT_HASH,
  );
  appendJsonl(outputPath, {
    recordType: 'run',
    formatVersion: FORMAT_VERSION,
    cohortHash,
    experimentHash: EXPERIMENT_HASH,
    startedAt: new Date().toISOString(),
    batchSize: parsed.batchSize,
    providers: SYSTEMONE_PROVIDERS.map(({ provider, model, endpoint }) => ({
      provider,
      model,
      endpoint,
    })),
    rowCount: rows.length,
    profileGroupCount: profileGroups.length,
  });

  const failureTracker = createFailureTracker(settings, 'batch');
  let fatalError: string | null = null;
  groupsLoop: for (
    let groupIndex = 0;
    groupIndex < profileGroups.length;
    groupIndex += 1
  ) {
    const group = profileGroups[groupIndex];
    for (
      let offset = 0, batchIndex = 0;
      offset < group.rows.length;
      offset += parsed.batchSize, batchIndex += 1
    ) {
      const batchRows = group.rows.slice(offset, offset + parsed.batchSize);
      for (const config of SYSTEMONE_PROVIDERS) {
        const { body, candidateKeys } = makeRequest(
          group,
          batchRows,
          config.model,
        );
        const serialized = JSON.stringify(body);
        const requestHash = sha256(serialized);
        const callKey = sha256(
          stableJson([
            cohortHash,
            EXPERIMENT_HASH,
            group.profileHash,
            batchRows.map((row) => row.id),
            parsed.batchSize,
            config.provider,
            config.model,
            requestHash,
          ]),
        );
        if (completed.has(callKey)) continue;

        await failureTracker.waitForCooldown(config.provider);
        const retryMeta: RetryMeta = {};
        const record = await callBatch(
          group,
          batchRows,
          candidateKeys,
          serialized,
          cohortHash,
          EXPERIMENT_HASH,
          callKey,
          groupIndex,
          batchIndex,
          parsed.batchSize,
          config,
          keys[config.provider],
          effectiveOptions,
          retryMeta,
        );
        appendJsonl(outputPath, record as unknown as JsonRecord);
        const summary = `${record.status.toUpperCase()} ${record.provider} group=${groupIndex} batch=${batchIndex} rows=${batchRows.length} ${record.latencyMs}ms ${record.requestBytes} bytes`;
        process.stdout.write(
          `${summary}${record.error ? `: ${record.error.message}` : ''}\n`,
        );
        if (record.status === 'ok') {
          completed.add(callKey);
          failureTracker.recordSuccess(config.provider);
          continue;
        }

        fatalError = failureTracker.recordFailure(
          config.provider,
          record.error?.status,
          retryMeta,
        );
        if (fatalError) break groupsLoop;
      }
    }
  }

  const failures = failureTracker.failures;
  process.stdout.write(
    `Recorded ${failures} failed batch call(s); rerun to resume missing successful batches.\n`,
  );
  if (fatalError) throw new Error(fatalError);
  if (failures)
    throw new Error(`${failures} batch call(s) failed and were recorded`);
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  run(process.argv.slice(2)).catch((error) => {
    process.stderr.write(
      `evaluate-decision-batches: ${formatCliError(error)}\n`,
    );
    process.exitCode = 1;
  });
}
