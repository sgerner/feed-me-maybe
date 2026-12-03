import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const DOCKERIGNORE_PATH = path.join(REPO_ROOT, '.dockerignore');

type DockerignoreRule = {
  pattern: string;
  inverted: boolean;
  regex: RegExp;
};

function escapeRegexChar(ch: string): string {
  return /[\\^$.|+()[\]{}]/.test(ch) ? `\\${ch}` : ch;
}

function cleanPosixPattern(raw: string): string {
  const posixPath = raw.replaceAll('\\', '/').trim();
  const normalized = path.posix.normalize(posixPath);
  return normalized.replace(/^\/+/, '').replace(/\/+$/, '');
}

function compileDockerignorePattern(pattern: string): RegExp {
  if (pattern === '**') {
    return /^.+$/;
  }

  let source = '^';
  let i = 0;
  while (i < pattern.length) {
    if (i === 0 && pattern.startsWith('**/')) {
      source += '(?:.+/)?';
      i += 3;
      continue;
    }
    if (pattern.startsWith('/**/', i)) {
      source += '/(?:.+/)?';
      i += 4;
      continue;
    }
    if (pattern.slice(i) === '/**') {
      source += '(?:/.*)?';
      i += 3;
      continue;
    }
    if (pattern.startsWith('**', i)) {
      source += '.*';
      i += 2;
      continue;
    }
    if (pattern[i] === '*') {
      source += '[^/]*';
      i += 1;
      continue;
    }
    if (pattern[i] === '?') {
      source += '[^/]';
      i += 1;
      continue;
    }
    source += escapeRegexChar(pattern[i]);
    i += 1;
  }
  source += '$';
  return new RegExp(source);
}

function parseDockerignore(contents: string): DockerignoreRule[] {
  const rules: DockerignoreRule[] = [];
  for (const rawLine of contents.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const inverted = trimmed.startsWith('!');
    const rawPattern = inverted ? trimmed.slice(1).trim() : trimmed;
    const pattern = cleanPosixPattern(rawPattern);
    if (!pattern || pattern === '.') {
      continue;
    }

    rules.push({
      pattern,
      inverted,
      regex: compileDockerignorePattern(pattern),
    });
  }
  return rules;
}

function getCandidateAndParents(candidatePath: string): string[] {
  const cleaned = cleanPosixPattern(candidatePath);
  const segments = cleaned.split('/').filter(Boolean);
  const prefixes: string[] = [];
  for (let i = 1; i <= segments.length; i += 1) {
    prefixes.push(segments.slice(0, i).join('/'));
  }
  return prefixes;
}

function isIgnoredByDockerignore(
  rules: DockerignoreRule[],
  candidatePath: string,
): boolean {
  const targets = getCandidateAndParents(candidatePath);
  let ignored = false;

  for (const rule of rules) {
    if (rule.inverted && !ignored) {
      continue;
    }
    if (!rule.inverted && ignored) {
      continue;
    }
    if (targets.some((target) => rule.regex.test(target))) {
      ignored = !rule.inverted;
    }
  }

  return ignored;
}

function listFilesRecursively(dirPath: string, baseDir = REPO_ROOT): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursively(fullPath, baseDir));
    } else if (entry.isFile()) {
      results.push(path.relative(baseDir, fullPath).replaceAll('\\', '/'));
    }
  }
  return results.sort();
}

describe('.dockerignore build context exclusions', () => {
  const dockerignoreContents = readFileSync(DOCKERIGNORE_PATH, 'utf8');
  const rules = parseDockerignore(dockerignoreContents);

  it('excludes root and nested .env*, .dev.vars*, and secret files while leaving host .env.example intact', () => {
    expect(existsSync(path.join(REPO_ROOT, '.env.example'))).toBe(true);

    for (const secretPath of [
      '.env',
      '.env.local',
      '.env.development',
      '.env.production',
      '.env.production.local',
      '.env.example',
      'nested/.env',
      'nested/.env.local',
      'nested/.env.production',
      '.dev.vars',
      '.dev.vars.local',
      '.dev.vars.production',
      'reddit-proxy/.dev.vars',
      'reddit-proxy/.dev.vars.production',
    ]) {
      expect(isIgnoredByDockerignore(rules, secretPath), secretPath).toBe(true);
    }
  });

  it('excludes Python virtualenvs, Wrangler state, caches, Drizzle artifacts, logs, and OS files', () => {
    for (const cacheOrArtifactPath of [
      '.venv/pyvenv.cfg',
      '.venv/bin/python',
      'scripts/.venv/bin/python',
      '.mypy_cache/3.12/data.json',
      'scripts/.mypy_cache/CACHEDIR.TAG',
      '.ruff_cache/0.9.0/cache',
      'scripts/.ruff_cache/CACHEDIR.TAG',
      '__pycache__/module.cpython-312.pyc',
      'scripts/__pycache__/export_decision_cohort.cpython-312.pyc',
      'bytecode.pyc',
      'scripts/helper.pyc',
      '.wrangler/state/v3/d1.sqlite',
      'reddit-proxy/.wrangler/tmp/bundle.js',
      'drizzle/0000_init.sql',
      'drizzle/meta/_journal.json',
      'data/feed-me-maybe.db',
      'data/drizzle-scratch.db',
      'nested/local.db',
      'nested/local.db-journal',
      'nested/local.db-wal',
      'nested/local.db-shm',
      '.DS_Store',
      'src/.DS_Store',
      'Thumbs.db',
      'static/Thumbs.db',
      '.codex/config.toml',
      'npm-debug.log',
      'npm-debug.log.0',
      'sub/npm-debug.log',
      'yarn-debug.log',
      'yarn-error.log.1',
    ]) {
      expect(
        isIgnoredByDockerignore(rules, cacheOrArtifactPath),
        cacheOrArtifactPath,
      ).toBe(true);
    }
  });

  it('excludes reddit-proxy, CLI scripts, test suites, test helpers, and non-runtime configs', () => {
    for (const excludedPath of [
      'reddit-proxy/index.js',
      'reddit-proxy/index.test.ts',
      'reddit-proxy/wrangler.toml',
      'scripts/audit-prod.ts',
      'scripts/smoke-container.sh',
      'scripts/evaluate-decisions.ts',
      'scripts/evaluate-decision-batches.ts',
      'scripts/evaluation-common.ts',
      'scripts/evaluate-decision-images.py',
      'scripts/export-decision-cohort.py',
      'scripts/test_export_decision_cohort.py',
      'root.test.ts',
      'root.spec.ts',
      'src/lib/server/env.test.ts',
      'src/lib/server/dockerignore.test.ts',
      'src/routes/feed-flows.dom.test.ts',
      'src/routes/api/webhooks/webhooks-api.test.ts',
      'src/lib/example.spec.ts',
      'src/test-setup.ts',
      'src/lib/server/db/test-db.ts',
      'src/lib/test-utils/dom.ts',
      'vitest.config.ts',
      'eslint.config.js',
      'drizzle.config.ts',
      'tsconfig.scripts.json',
      'tsconfig.worker.json',
    ]) {
      expect(isIgnoredByDockerignore(rules, excludedPath), excludedPath).toBe(
        true,
      );
    }

    for (const scriptFile of listFilesRecursively(
      path.join(REPO_ROOT, 'scripts'),
    )) {
      if (scriptFile === 'scripts/bundled-packages.ts') {
        expect(isIgnoredByDockerignore(rules, scriptFile), scriptFile).toBe(
          false,
        );
      } else {
        expect(isIgnoredByDockerignore(rules, scriptFile), scriptFile).toBe(
          true,
        );
      }
    }
  });

  it('keeps scripts/bundled-packages.ts, docker-entrypoint.sh, webhook test route, and all runtime build inputs', () => {
    const viteConfig = readFileSync(
      path.join(REPO_ROOT, 'vite.config.ts'),
      'utf8',
    );
    expect(viteConfig).toContain('./scripts/bundled-packages.ts');

    const requiredBuildInputs = [
      'Dockerfile',
      'docker-entrypoint.sh',
      'package.json',
      'package-lock.json',
      'vite.config.ts',
      'tsconfig.json',
      'tsconfig.sw.json',
      'scripts/bundled-packages.ts',
      'src/app.css',
      'src/app.d.ts',
      'src/app.html',
      'src/env.ts',
      'src/hooks.server.ts',
      'src/sw.ts',
      'src/lib/server/env.ts',
      'src/routes/api/webhooks/[id]/test/+server.ts',
      'static/offline.html',
      'static/offline.js',
      'static/manifest.json',
    ];

    for (const requiredPath of requiredBuildInputs) {
      expect(existsSync(path.join(REPO_ROOT, requiredPath)), requiredPath).toBe(
        true,
      );
      expect(isIgnoredByDockerignore(rules, requiredPath), requiredPath).toBe(
        false,
      );
    }

    const runtimeFiles = [
      ...listFilesRecursively(path.join(REPO_ROOT, 'src')),
      ...listFilesRecursively(path.join(REPO_ROOT, 'static')),
    ].filter(
      (relPath) =>
        !/\.(?:test|spec)\.[^/]+$/.test(relPath) &&
        relPath !== 'src/test-setup.ts' &&
        relPath !== 'src/lib/server/db/test-db.ts' &&
        !relPath.startsWith('src/lib/test-utils/'),
    );

    expect(runtimeFiles).toContain(
      'src/routes/api/webhooks/[id]/test/+server.ts',
    );
    for (const runtimeFile of runtimeFiles) {
      expect(isIgnoredByDockerignore(rules, runtimeFile), runtimeFile).toBe(
        false,
      );
    }
  });
});
