import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const CI_WORKFLOW_PATH = path.join(REPO_ROOT, '.github/workflows/ci.yml');
const REQUIREMENTS_DEV_PATH = path.join(REPO_ROOT, 'requirements-dev.txt');
const AGENTS_MD_PATH = path.join(REPO_ROOT, 'AGENTS.md');
const README_MD_PATH = path.join(REPO_ROOT, 'README.md');

const LOCKED_PIP_INSTALL_COMMAND =
  'python -m pip install --require-hashes --only-binary :all: -r requirements-dev.txt';
const UNLOCKED_PIP_INSTALL_COMMAND =
  'python -m pip install -r requirements-dev.txt';

const EXPECTED_PYTHON_DEV_PACKAGES = [
  'ast-serialize',
  'librt',
  'mypy',
  'mypy-extensions',
  'pathspec',
  'ruff',
  'typing-extensions',
] as const;

const FORBIDDEN_SDIST_SHA256_DIGESTS = new Set([
  '401cc84e8888d4d76f2c8d296fa006ed1a5ff993b6aff90dd777c03973efd025', // ast_serialize-0.13.1.tar.gz
  'fd18d1f708f78577556a7d76505048b9e3ad6ff61b8d9c91616a5a3f1e6c770b', // librt-0.17.0.tar.gz
  '63b590965691e540a335fa74dadf31a7069142f6b72e234689bbd244edf55623', // mypy-2.4.1.tar.gz
  'c6e275a07f1c2fc096b62940452d0eaa3f3af7de45d704787866240a7c6d5a51', // mypy_extensions-1.2.0.tar.gz
  '17db5ecd524104a120e173814c90367a96a98d07c45b2e10c2f3919fff91bf5a', // pathspec-1.1.1.tar.gz
  '2b04276561331300325040bdca21460770029ec574d4c479099e39e8ad1ed43c', // ruff-0.17.6.tar.gz
  'dc983d19a509c94dba722ee6abd33940f7c05a89e243c47e907eb4db6f1a43e5', // typing_extensions-4.16.0.tar.gz
]);

type WorkflowPermissions = string | Record<string, string>;

type WorkflowStep = {
  uses?: string;
  run?: string;
  rawRun?: string;
  env: Record<string, string>;
  rawEnv: Record<string, string>;
  with: Record<string, string>;
  rawWith: Record<string, string>;
};

type ParsedRequirementEntry = {
  name: string;
  version: string;
  hashes: string[];
};

type WorkflowJob = {
  runsOn?: string;
  uses?: string;
  permissions?: WorkflowPermissions;
  env: Record<string, string>;
  steps: WorkflowStep[];
};

type ParsedWorkflow = {
  permissions?: WorkflowPermissions;
  concurrency: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
};

const PINNED_ACTION_SHA_RE = /^[^@\s]+@[0-9a-f]{40}$/;
const CHECKOUT_ACTION_RE = /^actions\/checkout(?:@|$)/i;

function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && line[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '#' && !inSingle && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }

  return line.trimEnd();
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitKeyValue(text: string): { key: string; rawValue: string } | null {
  const colonIdx = text.indexOf(':');
  if (colonIdx === -1) {
    return null;
  }
  const key = text.slice(0, colonIdx).trim();
  const rawValue = text.slice(colonIdx + 1).trim();
  if (!key) {
    return null;
  }
  return { key, rawValue };
}

function splitFlowEntries(inner: string): string[] {
  const trimmed = inner.trim();
  if (!trimmed) {
    return [];
  }

  const entries: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let depth = 0;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "'" && !inDouble) {
      current += ch;
      if (inSingle && trimmed[i + 1] === "'") {
        current += trimmed[i + 1];
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === '\\' && i + 1 < trimmed.length) {
        current += trimmed[i + 1];
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (!inSingle) {
      if (ch === '{' || ch === '[') {
        depth += 1;
      } else if (ch === '}' || ch === ']') {
        depth = Math.max(0, depth - 1);
      } else if (ch === ',' && depth === 0) {
        if (current.trim()) {
          entries.push(current.trim());
        }
        current = '';
        continue;
      }
    }
    current += ch;
  }

  if (current.trim()) {
    entries.push(current.trim());
  }
  return entries;
}

function parseInlineFlowMap(
  rawValue: string,
): Record<string, { raw: string; value: string }> | null {
  const trimmed = rawValue.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return null;
  }

  const result: Record<string, { raw: string; value: string }> = {};
  for (const entry of splitFlowEntries(trimmed.slice(1, -1))) {
    const kv = splitKeyValue(entry);
    if (!kv) {
      throw new Error(`Invalid YAML flow-map entry: ${entry}`);
    }
    const key = unquoteYamlScalar(kv.key);
    result[key] = {
      raw: kv.rawValue,
      value: unquoteYamlScalar(kv.rawValue),
    };
  }
  return result;
}

function parseInlinePermissions(rawValue: string): WorkflowPermissions {
  const flowMap = parseInlineFlowMap(rawValue);
  if (flowMap !== null) {
    const mapped: Record<string, string> = {};
    for (const [key, entry] of Object.entries(flowMap)) {
      mapped[key] = entry.value;
    }
    return mapped;
  }
  return unquoteYamlScalar(rawValue);
}

function applyPermissionsBlockLine(
  current: WorkflowPermissions | undefined,
  state: { entryIndent: number | null; parentKey: string | null },
  indent: number,
  kv: { key: string; rawValue: string },
): Record<string, string> {
  const map: Record<string, string> =
    typeof current === 'object' && current !== null ? current : {};
  const key = unquoteYamlScalar(kv.key);
  const value = unquoteYamlScalar(kv.rawValue);

  if (state.entryIndent === null || indent <= state.entryIndent) {
    state.entryIndent = indent;
    state.parentKey = key;
    map[key] = value;
  } else {
    const prefix = state.parentKey ? `${state.parentKey}.` : '';
    map[`${prefix}${key}`] = value;
  }
  return map;
}

function applyStepProperty(
  step: WorkflowStep,
  kv: { key: string; rawValue: string },
): 'env' | 'with' | null {
  const key = unquoteYamlScalar(kv.key);
  if (key === 'uses') {
    step.uses = unquoteYamlScalar(kv.rawValue);
    return null;
  }
  if (key === 'run') {
    step.rawRun = kv.rawValue;
    step.run = unquoteYamlScalar(kv.rawValue);
    return null;
  }
  if (key === 'env') {
    if (kv.rawValue === '') {
      return 'env';
    }
    const flowMap = parseInlineFlowMap(kv.rawValue);
    if (flowMap !== null) {
      for (const [entryKey, entry] of Object.entries(flowMap)) {
        step.rawEnv[entryKey] = entry.raw;
        step.env[entryKey] = entry.value;
      }
    }
    return null;
  }
  if (key === 'with') {
    if (kv.rawValue === '') {
      return 'with';
    }
    const flowMap = parseInlineFlowMap(kv.rawValue);
    if (flowMap !== null) {
      for (const [entryKey, entry] of Object.entries(flowMap)) {
        step.rawWith[entryKey] = entry.raw;
        step.with[entryKey] = entry.value;
      }
    }
    return null;
  }
  return null;
}

function parseCiWorkflow(contents: string): ParsedWorkflow {
  const workflow: ParsedWorkflow = {
    concurrency: {},
    jobs: {},
  };

  let topSection: string | null = null;
  const topPermissionsState: {
    entryIndent: number | null;
    parentKey: string | null;
  } = {
    entryIndent: null,
    parentKey: null,
  };
  let currentJobName: string | null = null;
  let jobIndent: number | null = null;
  let jobSection: 'permissions' | 'env' | 'steps' | 'other' | null = null;
  let jobSectionIndent: number | null = null;
  const jobPermissionsState: {
    entryIndent: number | null;
    parentKey: string | null;
  } = {
    entryIndent: null,
    parentKey: null,
  };
  let currentStep: WorkflowStep | null = null;
  let stepItemIndent: number | null = null;
  let stepPropIndent: number | null = null;
  let stepSubMap: 'env' | 'with' | null = null;

  for (const rawLine of contents.split(/\r?\n/)) {
    const cleaned = stripYamlComment(rawLine);
    if (!cleaned.trim()) {
      continue;
    }

    const indent = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();

    if (indent === 0) {
      const kv = splitKeyValue(trimmed);
      topSection = kv ? unquoteYamlScalar(kv.key) : null;
      topPermissionsState.entryIndent = null;
      topPermissionsState.parentKey = null;
      if (kv && topSection === 'permissions') {
        if (kv.rawValue === '') {
          workflow.permissions = '';
        } else {
          workflow.permissions = parseInlinePermissions(kv.rawValue);
          topSection = null;
        }
      }
      currentJobName = null;
      jobIndent = null;
      jobSection = null;
      jobSectionIndent = null;
      jobPermissionsState.entryIndent = null;
      jobPermissionsState.parentKey = null;
      currentStep = null;
      stepItemIndent = null;
      stepPropIndent = null;
      stepSubMap = null;
      continue;
    }

    if (topSection === 'permissions') {
      const kv = splitKeyValue(trimmed);
      if (kv) {
        workflow.permissions = applyPermissionsBlockLine(
          workflow.permissions,
          topPermissionsState,
          indent,
          kv,
        );
      }
      continue;
    }

    if (topSection === 'concurrency') {
      const kv = splitKeyValue(trimmed);
      if (kv) {
        workflow.concurrency[unquoteYamlScalar(kv.key)] = unquoteYamlScalar(
          kv.rawValue,
        );
      }
      continue;
    }

    if (topSection !== 'jobs') {
      continue;
    }

    if (jobIndent === null || indent <= jobIndent) {
      const kv = splitKeyValue(trimmed);
      if (kv && kv.rawValue === '') {
        jobIndent = indent;
        currentJobName = unquoteYamlScalar(kv.key);
        workflow.jobs[currentJobName] = { env: {}, steps: [] };
        jobSection = null;
        jobSectionIndent = null;
        jobPermissionsState.entryIndent = null;
        jobPermissionsState.parentKey = null;
        currentStep = null;
        stepItemIndent = null;
        stepPropIndent = null;
        stepSubMap = null;
      }
      continue;
    }

    if (!currentJobName) {
      continue;
    }
    const job = workflow.jobs[currentJobName];
    const isSequenceItem = trimmed === '-' || trimmed.startsWith('- ');

    if (
      !isSequenceItem &&
      (jobSectionIndent === null || indent <= jobSectionIndent)
    ) {
      const kv = splitKeyValue(trimmed);
      if (kv) {
        const key = unquoteYamlScalar(kv.key);
        jobSectionIndent = indent;
        jobPermissionsState.entryIndent = null;
        jobPermissionsState.parentKey = null;
        currentStep = null;
        stepItemIndent = null;
        stepPropIndent = null;
        stepSubMap = null;
        if (key === 'runs-on') {
          job.runsOn = unquoteYamlScalar(kv.rawValue);
          jobSection = 'other';
        } else if (key === 'uses') {
          job.uses = unquoteYamlScalar(kv.rawValue);
          jobSection = 'other';
        } else if (key === 'permissions') {
          if (kv.rawValue === '') {
            job.permissions = '';
            jobSection = 'permissions';
          } else {
            job.permissions = parseInlinePermissions(kv.rawValue);
            jobSection = 'other';
          }
        } else if (key === 'env') {
          if (kv.rawValue === '') {
            jobSection = 'env';
          } else {
            const flowMap = parseInlineFlowMap(kv.rawValue);
            if (flowMap !== null) {
              for (const [entryKey, entry] of Object.entries(flowMap)) {
                job.env[entryKey] = entry.value;
              }
            }
            jobSection = 'other';
          }
        } else if (key === 'steps' && kv.rawValue === '') {
          jobSection = 'steps';
        } else {
          jobSection = 'other';
        }
      }
      continue;
    }

    if (jobSection === 'permissions') {
      const kv = splitKeyValue(trimmed);
      if (kv) {
        job.permissions = applyPermissionsBlockLine(
          job.permissions,
          jobPermissionsState,
          indent,
          kv,
        );
      }
      continue;
    }

    if (jobSection === 'env') {
      const kv = splitKeyValue(trimmed);
      if (kv) {
        job.env[unquoteYamlScalar(kv.key)] = unquoteYamlScalar(kv.rawValue);
      }
      continue;
    }

    if (jobSection === 'steps') {
      if (isSequenceItem) {
        const step: WorkflowStep = {
          env: {},
          rawEnv: {},
          with: {},
          rawWith: {},
        };
        job.steps.push(step);
        currentStep = step;
        stepItemIndent = indent;
        stepSubMap = null;

        if (trimmed === '-') {
          stepPropIndent = null;
          continue;
        }

        stepPropIndent = indent + 2;
        const inlineKv = splitKeyValue(trimmed.slice(2));
        if (inlineKv) {
          stepSubMap = applyStepProperty(step, inlineKv);
        }
        continue;
      }

      if (!currentStep) {
        continue;
      }

      if (
        stepPropIndent === null &&
        stepItemIndent !== null &&
        indent > stepItemIndent
      ) {
        stepPropIndent = indent;
      }

      if (stepPropIndent === null) {
        continue;
      }

      if (indent === stepPropIndent) {
        stepSubMap = null;
        const kv = splitKeyValue(trimmed);
        if (!kv) {
          continue;
        }
        stepSubMap = applyStepProperty(currentStep, kv);
        continue;
      }

      if (indent > stepPropIndent && stepSubMap) {
        const kv = splitKeyValue(trimmed);
        if (!kv) {
          continue;
        }
        const entryKey = unquoteYamlScalar(kv.key);
        if (stepSubMap === 'env') {
          currentStep.rawEnv[entryKey] = kv.rawValue;
          currentStep.env[entryKey] = unquoteYamlScalar(kv.rawValue);
        } else if (stepSubMap === 'with') {
          currentStep.rawWith[entryKey] = kv.rawValue;
          currentStep.with[entryKey] = unquoteYamlScalar(kv.rawValue);
        }
      }
    }
  }

  return workflow;
}

function isReadOnlyPermissions(permissions: WorkflowPermissions): boolean {
  if (typeof permissions === 'string') {
    return permissions === 'read-all';
  }
  return Object.entries(permissions).every(
    ([scope, level]) =>
      scope.length > 0 &&
      !scope.includes('.') &&
      (level === 'read' || level === 'none'),
  );
}

function assertCiWorkflowGuardrails(workflow: ParsedWorkflow): void {
  expect(Object.keys(workflow.jobs)).toEqual(['verify', 'docker']);
  expect(workflow.permissions).toEqual({ contents: 'read' });

  for (const jobName of ['verify', 'docker'] as const) {
    const job = workflow.jobs[jobName];
    expect(job).toBeDefined();

    if (job.permissions !== undefined) {
      expect(
        isReadOnlyPermissions(job.permissions),
        `Expected read-only permissions on jobs.${jobName}, got ${JSON.stringify(job.permissions)}`,
      ).toBe(true);
    }

    if (job.uses !== undefined) {
      expect(job.uses).toMatch(PINNED_ACTION_SHA_RE);
    }

    const usesSteps = job.steps.filter((step) => step.uses !== undefined);
    expect(usesSteps.length).toBeGreaterThan(0);
    for (const step of usesSteps) {
      expect(step.uses).toMatch(PINNED_ACTION_SHA_RE);
    }

    const checkoutSteps = usesSteps.filter((step) =>
      CHECKOUT_ACTION_RE.test(step.uses ?? ''),
    );
    expect(checkoutSteps.length).toBeGreaterThan(0);
    for (const checkoutStep of checkoutSteps) {
      expect(checkoutStep.with['persist-credentials']).toBe('false');
    }
  }
}

function evaluatePushGatedExpression(
  expression: string,
  eventName: string,
): string {
  const match =
    /^\$\{\{\s*github\.event_name\s*==\s*'([^']+)'\s*&&\s*'([^']*)'\s*\|\|\s*'([^']*)'\s*\}\}$/.exec(
      expression.trim(),
    );
  if (!match) {
    throw new Error(`Unsupported GitHub Actions expression: ${expression}`);
  }
  const [, expectedEvent, truthyValue, falsyValue] = match;
  return eventName === expectedEvent ? truthyValue : falsyValue;
}

function parseRequirementsManifest(
  contents: string,
): Map<string, ParsedRequirementEntry> {
  const logicalLines: string[] = [];
  let accumulator = '';
  let continuing = false;

  for (const rawLine of contents.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!continuing && (trimmed === '' || trimmed.startsWith('#'))) {
      continue;
    }
    if (continuing && trimmed === '') {
      throw new Error(
        'Trailing line continuation backslash before empty line or end of manifest',
      );
    }
    if (continuing && trimmed.startsWith('#')) {
      throw new Error(
        `Comments are not permitted inside line continuations: ${rawLine}`,
      );
    }

    if (trimmed.endsWith('\\')) {
      const withoutBackslash = trimmed.slice(0, -1).trim();
      accumulator = accumulator
        ? `${accumulator} ${withoutBackslash}`
        : withoutBackslash;
      continuing = true;
    } else {
      accumulator = accumulator ? `${accumulator} ${trimmed}` : trimmed;
      if (accumulator) {
        logicalLines.push(accumulator);
      }
      accumulator = '';
      continuing = false;
    }
  }

  if (continuing) {
    throw new Error('Trailing line continuation backslash at end of manifest');
  }

  const entries = new Map<string, ParsedRequirementEntry>();

  for (const logicalLine of logicalLines) {
    const commentFree = logicalLine.replace(/\s+#.*$/, '').trim();
    if (!commentFree) {
      continue;
    }
    if (commentFree.startsWith('-')) {
      throw new Error(
        `Pip CLI options are not permitted in requirements-dev.txt: ${commentFree}`,
      );
    }

    const tokens = commentFree.split(/\s+/);
    const [spec, ...hashTokens] = tokens;
    const pinMatch =
      /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)==([A-Za-z0-9][A-Za-z0-9._!+-]*)$/.exec(
        spec,
      );
    if (!pinMatch) {
      throw new Error(`Requirement must use an exact == version pin: ${spec}`);
    }

    const normalizedName = pinMatch[1].toLowerCase().replace(/[-_.]+/g, '-');
    const version = pinMatch[2];
    if (entries.has(normalizedName)) {
      throw new Error(`Duplicate requirement entry for ${normalizedName}`);
    }

    if (hashTokens.length === 0) {
      throw new Error(
        `Missing --hash=sha256: digests for ${normalizedName}==${version}`,
      );
    }

    const hashes: string[] = [];
    const seenHashes = new Set<string>();
    for (const token of hashTokens) {
      const hashMatch = /^--hash=sha256:([0-9a-f]{64})$/.exec(token);
      if (!hashMatch) {
        throw new Error(
          `Invalid or non-SHA-256 hash token for ${normalizedName}: ${token}`,
        );
      }
      const digest = hashMatch[1];
      if (seenHashes.has(digest)) {
        throw new Error(
          `Duplicate SHA-256 digest for ${normalizedName}: ${digest}`,
        );
      }
      seenHashes.add(digest);
      hashes.push(digest);
    }

    entries.set(normalizedName, {
      name: normalizedName,
      version,
      hashes,
    });
  }

  return entries;
}

describe('.github/workflows/ci.yml regression guardrails', () => {
  const workflowContents = readFileSync(CI_WORKFLOW_PATH, 'utf8');
  const workflow = parseCiWorkflow(workflowContents);

  it('preserves required verify and docker jobs, read-only permissions, 40-char SHA pins, and disabled checkout token persistence', () => {
    assertCiWorkflowGuardrails(workflow);
  });

  it('keeps cache-from enabled on all runs while gating BuildKit cache-to exports to push events', () => {
    const dockerJob = workflow.jobs.docker;
    expect(dockerJob).toBeDefined();

    const buildPushStep = dockerJob.steps.find((step) =>
      step.uses?.startsWith('docker/build-push-action@'),
    );
    expect(buildPushStep).toBeDefined();
    expect(buildPushStep?.uses).toMatch(
      /^docker\/build-push-action@[0-9a-f]{40}$/,
    );

    expect(buildPushStep?.with.context).toBe('.');
    expect(buildPushStep?.with.push).toBe('false');
    expect(buildPushStep?.with.load).toBe('true');
    expect(buildPushStep?.with.tags).toBe('feed-me-maybe:ci');
    expect(buildPushStep?.with['cache-from']).toBe('type=gha');

    const cacheTo = buildPushStep?.with['cache-to'] ?? '';
    expect(cacheTo).toBe(
      "${{ github.event_name == 'push' && 'type=gha,mode=max' || '' }}",
    );
    expect(evaluatePushGatedExpression(cacheTo, 'push')).toBe(
      'type=gha,mode=max',
    );
    expect(evaluatePushGatedExpression(cacheTo, 'pull_request')).toBe('');

    const smokeStep = dockerJob.steps.at(-1);
    expect(smokeStep?.run).toBe('npm run test:container');
  });

  it('disables .dockerbuild record artifact uploads while preserving inline job summaries', () => {
    const dockerJob = workflow.jobs.docker;
    const buildPushStep = dockerJob.steps.find((step) =>
      step.uses?.startsWith('docker/build-push-action@'),
    );
    expect(buildPushStep).toBeDefined();

    expect(buildPushStep?.rawEnv.DOCKER_BUILD_RECORD_UPLOAD).toBe("'false'");
    expect(buildPushStep?.env.DOCKER_BUILD_RECORD_UPLOAD).toBe('false');
    expect(buildPushStep?.env.DOCKER_BUILD_SUMMARY).toBeUndefined();
    expect(dockerJob.env.DOCKER_BUILD_SUMMARY).toBeUndefined();
  });

  it('enforces --require-hashes and --only-binary :all: for Python setup in jobs.verify', () => {
    const verifyJob = workflow.jobs.verify;
    expect(verifyJob).toBeDefined();

    const setupPythonIndex = verifyJob.steps.findIndex((step) =>
      step.uses?.startsWith('actions/setup-python@'),
    );
    expect(setupPythonIndex).toBeGreaterThanOrEqual(0);
    const setupPythonStep = verifyJob.steps[setupPythonIndex];
    expect(setupPythonStep?.uses).toMatch(
      /^actions\/setup-python@[0-9a-f]{40}$/,
    );
    expect(setupPythonStep?.with.cache).toBe('pip');
    expect(setupPythonStep?.with['cache-dependency-path']).toBe(
      'requirements-dev.txt',
    );

    const pipInstallIndex = verifyJob.steps.findIndex(
      (step) => step.run === LOCKED_PIP_INSTALL_COMMAND,
    );
    expect(pipInstallIndex).toBe(setupPythonIndex + 1);

    const pipInstallStep = verifyJob.steps[pipInstallIndex];
    expect(pipInstallStep?.rawRun).toBe(`'${LOCKED_PIP_INSTALL_COMMAND}'`);

    const npmCiStep = verifyJob.steps[pipInstallIndex + 1];
    expect(npmCiStep?.run).toBe('npm ci --ignore-scripts --no-audit --no-fund');

    const allPipSteps = Object.values(workflow.jobs)
      .flatMap((job) => job.steps)
      .filter((step) => step.run?.includes('pip install'));
    expect(allPipSteps).toHaveLength(1);
    expect(allPipSteps[0]?.run).toBe(LOCKED_PIP_INSTALL_COMMAND);
  });

  it('locks all seven Python packages with exact == pins and wheel-only SHA-256 digests in requirements-dev.txt', () => {
    const manifestContents = readFileSync(REQUIREMENTS_DEV_PATH, 'utf8');
    const parsed = parseRequirementsManifest(manifestContents);

    expect([...parsed.keys()].sort()).toEqual([
      ...EXPECTED_PYTHON_DEV_PACKAGES,
    ]);

    for (const pkgName of EXPECTED_PYTHON_DEV_PACKAGES) {
      const entry = parsed.get(pkgName);
      expect(entry).toBeDefined();
      expect(entry?.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(entry?.hashes.length).toBeGreaterThan(0);
      for (const digest of entry?.hashes ?? []) {
        expect(digest).toMatch(/^[0-9a-f]{64}$/);
        expect(FORBIDDEN_SDIST_SHA256_DIGESTS.has(digest)).toBe(false);
      }
    }

    // Platform-specific wheel packages must carry cross-platform wheel digests
    for (const multiPlatformPkg of ['ast-serialize', 'librt', 'mypy', 'ruff']) {
      expect(parsed.get(multiPlatformPkg)?.hashes.length).toBeGreaterThan(1);
    }

    expect(() => parseRequirementsManifest('mypy>=2.4.1\n')).toThrow(
      /exact == version pin/,
    );
    expect(() => parseRequirementsManifest('mypy==2.4.1\n')).toThrow(
      /Missing --hash=sha256:/,
    );
    expect(() =>
      parseRequirementsManifest(
        'mypy==2.4.1 --hash=md5:0123456789abcdef0123456789abcdef\n',
      ),
    ).toThrow(/non-SHA-256/);
    expect(() =>
      parseRequirementsManifest(
        '--extra-index-url https://example.com/simple\n',
      ),
    ).toThrow(/Pip CLI options are not permitted/);
    expect(() => parseRequirementsManifest('mypy==2.4.1 \\\n')).toThrow(
      /Trailing line continuation/,
    );
  });

  it('aligns locked pip install setup commands across AGENTS.md and README.md', () => {
    for (const docPath of [AGENTS_MD_PATH, README_MD_PATH]) {
      const docContents = readFileSync(docPath, 'utf8');
      expect(docContents).toContain(LOCKED_PIP_INSTALL_COMMAND);
      expect(docContents).not.toContain(UNLOCKED_PIP_INSTALL_COMMAND);

      const pipInstallLines = docContents
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.includes('pip install'));
      expect(pipInstallLines.length).toBeGreaterThan(0);
      for (const line of pipInstallLines) {
        expect(line).toBe(LOCKED_PIP_INSTALL_COMMAND);
      }
    }
  });

  it('parses scalar, flow-map, and block-map permissions at top level and inside jobs, plus inline and indented uses steps', () => {
    const scalarTopAndFlowJob = parseCiWorkflow(`
permissions: write-all
jobs:
  verify:
    runs-on: ubuntu-latest
    permissions: { contents: write, 'pull-requests': read }
    steps:
      - name: Checkout
        uses: actions/checkout@v7
        with: { persist-credentials: true }
  docker:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    steps:
      -
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
`);

    expect(scalarTopAndFlowJob.permissions).toBe('write-all');
    expect(scalarTopAndFlowJob.jobs.verify.permissions).toEqual({
      contents: 'write',
      'pull-requests': 'read',
    });
    expect(scalarTopAndFlowJob.jobs.verify.steps[0]?.uses).toBe(
      'actions/checkout@v7',
    );
    expect(
      scalarTopAndFlowJob.jobs.verify.steps[0]?.with['persist-credentials'],
    ).toBe('true');

    expect(scalarTopAndFlowJob.jobs.docker.permissions).toEqual({
      contents: 'read',
      packages: 'write',
    });
    expect(scalarTopAndFlowJob.jobs.docker.steps[0]?.uses).toBe(
      'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
    );
    expect(
      scalarTopAndFlowJob.jobs.docker.steps[0]?.with['persist-credentials'],
    ).toBe('false');

    const flowTopAndScalarJob = parseCiWorkflow(`
permissions: { contents: write }
jobs:
  verify:
    permissions: write-all
    steps:
      - uses: actions/checkout@v7
`);
    expect(flowTopAndScalarJob.permissions).toEqual({ contents: 'write' });
    expect(flowTopAndScalarJob.jobs.verify.permissions).toBe('write-all');
  });

  it('rejects permissions: write-all and contents: write mutations at top level and on jobs', () => {
    const topWriteAll = workflowContents.replace(
      'permissions:\n  contents: read',
      'permissions: write-all',
    );
    expect(() =>
      assertCiWorkflowGuardrails(parseCiWorkflow(topWriteAll)),
    ).toThrow();

    const topFlowContentsWrite = workflowContents.replace(
      'permissions:\n  contents: read',
      'permissions: { contents: write }',
    );
    expect(() =>
      assertCiWorkflowGuardrails(parseCiWorkflow(topFlowContentsWrite)),
    ).toThrow();

    const topBlockContentsWrite = workflowContents.replace(
      'permissions:\n  contents: read',
      'permissions:\n  contents: write',
    );
    expect(() =>
      assertCiWorkflowGuardrails(parseCiWorkflow(topBlockContentsWrite)),
    ).toThrow();

    const verifyJobWriteAll = workflowContents.replace(
      '  verify:\n    runs-on: ubuntu-latest',
      '  verify:\n    runs-on: ubuntu-latest\n    permissions: write-all',
    );
    expect(() =>
      assertCiWorkflowGuardrails(parseCiWorkflow(verifyJobWriteAll)),
    ).toThrow();

    const verifyJobFlowWrite = workflowContents.replace(
      '  verify:\n    runs-on: ubuntu-latest',
      '  verify:\n    runs-on: ubuntu-latest\n    permissions: { contents: write }',
    );
    expect(() =>
      assertCiWorkflowGuardrails(parseCiWorkflow(verifyJobFlowWrite)),
    ).toThrow();

    const dockerJobBlockWrite = workflowContents.replace(
      '  docker:\n    runs-on: ubuntu-latest',
      '  docker:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: write',
    );
    expect(() =>
      assertCiWorkflowGuardrails(parseCiWorkflow(dockerJobBlockWrite)),
    ).toThrow();

    const nestedMalformedPermissions = workflowContents.replace(
      '  docker:\n    runs-on: ubuntu-latest',
      '  docker:\n    runs-on: ubuntu-latest\n    permissions:\n      contents:\n        access: write',
    );
    expect(() =>
      assertCiWorkflowGuardrails(parseCiWorkflow(nestedMalformedPermissions)),
    ).toThrow();

    const readOnlyJobOverride = workflowContents.replace(
      '  verify:\n    runs-on: ubuntu-latest',
      '  verify:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read',
    );
    expect(() =>
      assertCiWorkflowGuardrails(parseCiWorkflow(readOnlyJobOverride)),
    ).not.toThrow();
  });

  it('rejects mutable action tags on both inline and indented uses steps', () => {
    const inlineMutableTag = workflowContents.replace(
      'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
      'actions/setup-node@v7',
    );
    expect(() =>
      assertCiWorkflowGuardrails(parseCiWorkflow(inlineMutableTag)),
    ).toThrow();

    const indentedMutableTag = workflowContents.replace(
      '      - uses: actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0',
      '      - name: Set up Python\n        uses: actions/setup-python@v7',
    );
    expect(() =>
      assertCiWorkflowGuardrails(parseCiWorkflow(indentedMutableTag)),
    ).toThrow();
  });

  it('rejects persist-credentials: true, omitted persist-credentials, and missing checkout steps', () => {
    const persistTrue = workflowContents.replace(
      'persist-credentials: false',
      'persist-credentials: true',
    );
    expect(() =>
      assertCiWorkflowGuardrails(parseCiWorkflow(persistTrue)),
    ).toThrow();

    const omittedPersistOnDocker = workflowContents.replace(
      `  docker:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false`,
      `  docker:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1`,
    );
    expect(() =>
      assertCiWorkflowGuardrails(parseCiWorkflow(omittedPersistOnDocker)),
    ).toThrow();

    const missingVerifyCheckout = workflowContents.replace(
      `      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false\n`,
      '',
    );
    expect(() =>
      assertCiWorkflowGuardrails(parseCiWorkflow(missingVerifyCheckout)),
    ).toThrow();
  });
});
