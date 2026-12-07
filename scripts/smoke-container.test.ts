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
});
