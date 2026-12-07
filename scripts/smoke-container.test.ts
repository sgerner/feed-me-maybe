import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '..');
const entrypointPath = path.join(repoRoot, 'docker-entrypoint.sh');
const dockerfilePath = path.join(repoRoot, 'Dockerfile');
const composePath = path.join(repoRoot, 'docker-compose.yml');
const captainPath = path.join(repoRoot, 'captain-definition');
const smokeScriptPath = path.join(repoRoot, 'scripts/smoke-container.sh');

function hasDockerCompose(): boolean {
  const result = spawnSync('docker', ['compose', 'version'], {
    stdio: 'ignore',
  });
  return result.status === 0;
}

describe('docker-entrypoint.sh ORIGIN normalization', () => {
  it('unsets empty and whitespace-only ORIGIN values while preserving valid URLs', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'fmm-entrypoint-'));
    try {
      const dbPath = path.join(tempDir, 'nested', 'feed-me-maybe.db');
      const inspectOriginScript =
        'process.stdout.write(JSON.stringify({ hasOrigin: Object.hasOwn(process.env, "ORIGIN"), origin: process.env.ORIGIN ?? null }))';

      for (const blankValue of ['', '   ', '\t\n ']) {
        const output = execFileSync(
          '/bin/sh',
          [entrypointPath, 'node', '-e', inspectOriginScript],
          {
            env: {
              ...process.env,
              DATABASE_URL: dbPath,
              ORIGIN: blankValue,
            },
            encoding: 'utf8',
          },
        );
        expect(JSON.parse(output)).toEqual({ hasOrigin: false, origin: null });
      }

      const unsetEnv: NodeJS.ProcessEnv = {
        ...process.env,
        DATABASE_URL: dbPath,
      };
      delete unsetEnv.ORIGIN;
      const unsetOutput = execFileSync(
        '/bin/sh',
        [entrypointPath, 'node', '-e', inspectOriginScript],
        {
          env: unsetEnv,
          encoding: 'utf8',
        },
      );
      expect(JSON.parse(unsetOutput)).toEqual({
        hasOrigin: false,
        origin: null,
      });
      expect(existsSync(path.dirname(dbPath))).toBe(true);

      const preservedOutput = execFileSync(
        '/bin/sh',
        [entrypointPath, 'node', '-e', inspectOriginScript],
        {
          env: {
            ...process.env,
            DATABASE_URL: dbPath,
            ORIGIN: 'http://localhost:3000',
          },
          encoding: 'utf8',
        },
      );
      expect(JSON.parse(preservedOutput)).toEqual({
        hasOrigin: true,
        origin: 'http://localhost:3000',
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Dockerfile and docker-compose.yml origin and proxy-header contracts', () => {
  const PINNED_NODE_FROM_RE =
    /^FROM\s+(node:\d+\.\d+\.\d+-slim@(sha256:[0-9a-f]{64}))(?:\s+AS\s+([a-z0-9._-]+))?$/i;

  it('pins all Dockerfile stages to the same literal node semver tag and sha256 digest without ARG interpolation', () => {
    const dockerfile = readFileSync(dockerfilePath, 'utf8');
    const fromLines = dockerfile
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^FROM\s+/i.test(line));

    expect(fromLines).toHaveLength(3);

    const parsedStages = fromLines.map((line) => {
      expect(line).not.toContain('$');
      const match = PINNED_NODE_FROM_RE.exec(line);
      expect(
        match,
        `Expected pinned FROM node:<major>.<minor>.<patch>-slim@sha256:<64-hex>, got '${line}'`,
      ).not.toBeNull();
      return {
        imageRef: match![1],
        digest: match![2],
        stage: match![3],
      };
    });

    expect(parsedStages.map((entry) => entry.stage)).toEqual([
      'prod-deps',
      'builder',
      'runner',
    ]);
    expect(new Set(parsedStages.map((entry) => entry.imageRef)).size).toBe(1);
    expect(new Set(parsedStages.map((entry) => entry.digest)).size).toBe(1);
  });

  it('keeps ORIGIN and secrets out of Dockerfile while retaining reverse-proxy header defaults', () => {
    const dockerfile = readFileSync(dockerfilePath, 'utf8');
    const envLines = dockerfile
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^ENV\s+/i.test(line));

    expect(envLines).toContain('ENV PROTOCOL_HEADER=x-forwarded-proto');
    expect(envLines).toContain('ENV HOST_HEADER=x-forwarded-host');
    expect(envLines).toContain('ENV PORT_HEADER=x-forwarded-port');

    for (const line of envLines) {
      expect(line).not.toMatch(
        /^ENV\s+(ORIGIN|APP_PASSWORD|APP_SECRET)(\s|=)/i,
      );
    }
  });

  it('defaults Compose ORIGIN from PORT while preserving env_file forwarding', () => {
    const compose = readFileSync(composePath, 'utf8');
    expect(compose).toContain(
      '- ORIGIN=${ORIGIN:-http://localhost:${PORT:-3000}}',
    );
    expect(compose).toContain("ports:\n      - '${PORT:-3000}:3000'");
    expect(compose).toContain(
      'env_file:\n      - path: .env\n        required: false',
    );
  });

  it.skipIf(!hasDockerCompose())(
    'validates Compose ORIGIN defaults and fails --manifests-only when ORIGIN default is omitted',
    () => {
      const okResult = spawnSync(
        'bash',
        [smokeScriptPath, '--manifests-only'],
        {
          cwd: repoRoot,
          encoding: 'utf8',
        },
      );
      expect(okResult.status, okResult.stderr).toBe(0);
      expect(okResult.stdout).toContain('composeOrigin=http://localhost:3000');

      const tempRepo = mkdtempSync(path.join(tmpdir(), 'fmm-manifests-'));
      try {
        copyFileSync(captainPath, path.join(tempRepo, 'captain-definition'));
        copyFileSync(dockerfilePath, path.join(tempRepo, 'Dockerfile'));

        const originalCompose = readFileSync(composePath, 'utf8');

        // 1. Omitting ORIGIN default must fail
        writeFileSync(
          path.join(tempRepo, 'docker-compose.yml'),
          originalCompose.replace(
            '- ORIGIN=${ORIGIN:-http://localhost:${PORT:-3000}}',
            '- ORIGIN',
          ),
        );
        const missingDefault = spawnSync(
          'bash',
          [smokeScriptPath, '--manifests-only'],
          {
            cwd: repoRoot,
            env: { ...process.env, SMOKE_REPO_ROOT: tempRepo },
            encoding: 'utf8',
          },
        );
        expect(missingDefault.status).toBe(1);
        expect(missingDefault.stderr).toContain(
          'Expected default Compose ORIGIN=http://localhost:3000',
        );

        // 2. Hardcoding port 3000 without tracking PORT must fail
        writeFileSync(
          path.join(tempRepo, 'docker-compose.yml'),
          originalCompose.replace(
            '- ORIGIN=${ORIGIN:-http://localhost:${PORT:-3000}}',
            '- ORIGIN=${ORIGIN:-http://localhost:3000}',
          ),
        );
        const hardcodedPort = spawnSync(
          'bash',
          [smokeScriptPath, '--manifests-only'],
          {
            cwd: repoRoot,
            env: { ...process.env, SMOKE_REPO_ROOT: tempRepo },
            encoding: 'utf8',
          },
        );
        expect(hardcodedPort.status).toBe(1);
        expect(hardcodedPort.stderr).toContain(
          'Expected Compose ORIGIN to track custom PORT',
        );

        // 3. Ignoring explicit ORIGIN override must fail
        writeFileSync(
          path.join(tempRepo, 'docker-compose.yml'),
          originalCompose.replace(
            '- ORIGIN=${ORIGIN:-http://localhost:${PORT:-3000}}',
            '- ORIGIN=http://localhost:${PORT:-3000}',
          ),
        );
        const ignoredOverride = spawnSync(
          'bash',
          [smokeScriptPath, '--manifests-only'],
          {
            cwd: repoRoot,
            env: { ...process.env, SMOKE_REPO_ROOT: tempRepo },
            encoding: 'utf8',
          },
        );
        expect(ignoredOverride.status).toBe(1);
        expect(ignoredOverride.stderr).toContain(
          'Expected Compose ORIGIN to honor explicit override',
        );
      } finally {
        rmSync(tempRepo, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!hasDockerCompose())(
    'fails --manifests-only when Dockerfile omits a patch tag, omits a sha256 digest, uses ARG interpolation, or diverges across stages',
    () => {
      const tempRepo = mkdtempSync(path.join(tmpdir(), 'fmm-dockerfile-pin-'));
      try {
        copyFileSync(captainPath, path.join(tempRepo, 'captain-definition'));
        copyFileSync(composePath, path.join(tempRepo, 'docker-compose.yml'));

        const originalDockerfile = readFileSync(dockerfilePath, 'utf8');
        const firstFromMatch = PINNED_NODE_FROM_RE.exec(
          originalDockerfile
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => /^FROM\s+/i.test(line)) ?? '',
        );
        expect(firstFromMatch).not.toBeNull();
        const pinnedRef = firstFromMatch![1];
        const pinnedDigest = firstFromMatch![2];

        const runManifestsOnly = (mutatedDockerfile: string) => {
          writeFileSync(path.join(tempRepo, 'Dockerfile'), mutatedDockerfile);
          return spawnSync('bash', [smokeScriptPath, '--manifests-only'], {
            cwd: repoRoot,
            env: { ...process.env, SMOKE_REPO_ROOT: tempRepo },
            encoding: 'utf8',
          });
        };

        // 1. Floating major tag with digest (omits patch tag) must fail
        const floatingWithDigest = runManifestsOnly(
          originalDockerfile.replace(pinnedRef, `node:26-slim@${pinnedDigest}`),
        );
        expect(floatingWithDigest.status).toBe(1);
        expect(floatingWithDigest.stderr).toContain(
          'exact node:<major>.<minor>.<patch>-slim tag',
        );

        // 2. Omitting @sha256: digest must fail
        const missingDigest = runManifestsOnly(
          originalDockerfile.replace(pinnedRef, 'node:26.14.0-slim'),
        );
        expect(missingDigest.status).toBe(1);
        expect(missingDigest.stderr).toContain('64-character @sha256: digest');

        // 3. Truncated/malformed @sha256: digest must fail
        const shortDigest = runManifestsOnly(
          originalDockerfile.replace(
            pinnedRef,
            'node:26.14.0-slim@sha256:0266f6c9',
          ),
        );
        expect(shortDigest.status).toBe(1);
        expect(shortDigest.stderr).toContain('64-character @sha256: digest');

        // 4. ARG interpolation in FROM must fail
        const argInterpolation = runManifestsOnly(
          `ARG BASE_IMAGE=${pinnedRef}\n${originalDockerfile.replace(pinnedRef, '${BASE_IMAGE}')}`,
        );
        expect(argInterpolation.status).toBe(1);
        expect(argInterpolation.stderr).toContain('ARG interpolation');

        // 5. Digest mismatch between stages must fail
        const alternateDigest = `sha256:${'f'.repeat(64)}`;
        const mismatchedStage = runManifestsOnly(
          originalDockerfile.replace(
            `${pinnedRef} AS runner`,
            `node:26.14.0-slim@${alternateDigest} AS runner`,
          ),
        );
        expect(mismatchedStage.status).toBe(1);
        expect(mismatchedStage.stderr).toContain(
          'does not match stage 1 base image',
        );
      } finally {
        rmSync(tempRepo, { recursive: true, force: true });
      }
    },
  );
});
