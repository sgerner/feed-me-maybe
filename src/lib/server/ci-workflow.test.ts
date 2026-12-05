import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const CI_WORKFLOW_PATH = path.join(REPO_ROOT, '.github/workflows/ci.yml');

type WorkflowStep = {
  uses?: string;
  run?: string;
  env: Record<string, string>;
  rawEnv: Record<string, string>;
  with: Record<string, string>;
  rawWith: Record<string, string>;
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
});
