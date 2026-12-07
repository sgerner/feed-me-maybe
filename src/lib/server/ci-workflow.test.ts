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
  env: Record<string, string>;
  steps: WorkflowStep[];
};

type ParsedWorkflow = {
  permissions: Record<string, string>;
  concurrency: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
};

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
    if (ch === '"' && !inSingle) {
      if (inDouble && line[i - 1] === '\\') {
        continue;
      }
      inDouble = !inDouble;
      continue;
    }
    if (
      ch === '#' &&
      !inSingle &&
      !inDouble &&
      (i === 0 || /\s/.test(line[i - 1]))
    ) {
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

function parseCiWorkflow(contents: string): ParsedWorkflow {
  const workflow: ParsedWorkflow = {
    permissions: {},
    concurrency: {},
    jobs: {},
  };

  let topSection: string | null = null;
  let currentJobName: string | null = null;
  let jobIndent: number | null = null;
  let jobSection: 'env' | 'steps' | 'other' | null = null;
  let jobSectionIndent: number | null = null;
  let currentStep: WorkflowStep | null = null;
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
      topSection = kv ? kv.key : null;
      currentJobName = null;
      jobIndent = null;
      jobSection = null;
      jobSectionIndent = null;
      currentStep = null;
      stepPropIndent = null;
      stepSubMap = null;
      continue;
    }

    if (topSection === 'permissions') {
      const kv = splitKeyValue(trimmed);
      if (kv) {
        workflow.permissions[kv.key] = unquoteYamlScalar(kv.rawValue);
      }
      continue;
    }

    if (topSection === 'concurrency') {
      const kv = splitKeyValue(trimmed);
      if (kv) {
        workflow.concurrency[kv.key] = unquoteYamlScalar(kv.rawValue);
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
        currentJobName = kv.key;
        workflow.jobs[currentJobName] = { env: {}, steps: [] };
        jobSection = null;
        jobSectionIndent = null;
        currentStep = null;
        stepPropIndent = null;
        stepSubMap = null;
      }
      continue;
    }

    if (!currentJobName) {
      continue;
    }
    const job = workflow.jobs[currentJobName];

    if (
      !trimmed.startsWith('- ') &&
      (jobSectionIndent === null || indent <= jobSectionIndent)
    ) {
      const kv = splitKeyValue(trimmed);
      if (kv) {
        jobSectionIndent = indent;
        currentStep = null;
        stepPropIndent = null;
        stepSubMap = null;
        if (kv.key === 'runs-on') {
          job.runsOn = unquoteYamlScalar(kv.rawValue);
          jobSection = 'other';
        } else if (kv.key === 'env' && kv.rawValue === '') {
          jobSection = 'env';
        } else if (kv.key === 'steps' && kv.rawValue === '') {
          jobSection = 'steps';
        } else {
          jobSection = 'other';
        }
      }
      continue;
    }

    if (jobSection === 'env') {
      const kv = splitKeyValue(trimmed);
      if (kv) {
        job.env[kv.key] = unquoteYamlScalar(kv.rawValue);
      }
      continue;
    }

    if (jobSection === 'steps') {
      if (trimmed.startsWith('- ')) {
        const step: WorkflowStep = {
          env: {},
          rawEnv: {},
          with: {},
          rawWith: {},
        };
        job.steps.push(step);
        currentStep = step;
        stepPropIndent = indent + 2;
        stepSubMap = null;

        const inlineKv = splitKeyValue(trimmed.slice(2));
        if (inlineKv) {
          if (inlineKv.key === 'uses') {
            step.uses = unquoteYamlScalar(inlineKv.rawValue);
          } else if (inlineKv.key === 'run') {
            step.rawRun = inlineKv.rawValue;
            step.run = unquoteYamlScalar(inlineKv.rawValue);
          }
        }
        continue;
      }

      if (!currentStep || stepPropIndent === null) {
        continue;
      }

      if (indent === stepPropIndent) {
        stepSubMap = null;
        const kv = splitKeyValue(trimmed);
        if (!kv) {
          continue;
        }
        if (kv.key === 'uses') {
          currentStep.uses = unquoteYamlScalar(kv.rawValue);
        } else if (kv.key === 'run') {
          currentStep.rawRun = kv.rawValue;
          currentStep.run = unquoteYamlScalar(kv.rawValue);
        } else if (kv.key === 'env' && kv.rawValue === '') {
          stepSubMap = 'env';
        } else if (kv.key === 'with' && kv.rawValue === '') {
          stepSubMap = 'with';
        }
        continue;
      }

      if (indent > stepPropIndent && stepSubMap) {
        const kv = splitKeyValue(trimmed);
        if (!kv) {
          continue;
        }
        if (stepSubMap === 'env') {
          currentStep.rawEnv[kv.key] = kv.rawValue;
          currentStep.env[kv.key] = unquoteYamlScalar(kv.rawValue);
        } else if (stepSubMap === 'with') {
          currentStep.rawWith[kv.key] = kv.rawValue;
          currentStep.with[kv.key] = unquoteYamlScalar(kv.rawValue);
        }
      }
    }
  }

  return workflow;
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

  it('preserves required verify and docker jobs and read-only contents permission', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(Object.keys(workflow.jobs)).toEqual(['verify', 'docker']);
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
});
