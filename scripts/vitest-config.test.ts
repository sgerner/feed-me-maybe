import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import vitestConfig, { SERIAL_TIMING_TESTS } from '../vitest.config.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');
const GUARDRAIL_TEST_REL_PATH = 'scripts/vitest-config.test.ts';
const PERFORMANCE_NOW_CALL = 'performance.now(';

interface ResolvedInlineProject {
  extends?: boolean;
  test: {
    name: string;
    include: string[];
    exclude?: string[];
    fileParallelism?: boolean;
    sequence?: {
      groupOrder?: number;
    };
    testTimeout?: number;
    hookTimeout?: number;
  };
}

function getInlineProjects(): Map<string, ResolvedInlineProject> {
  if (
    typeof vitestConfig !== 'object' ||
    vitestConfig === null ||
    'then' in vitestConfig
  ) {
    throw new Error(
      'Expected vitest.config.ts to export a plain config object',
    );
  }

  const rawProjects = vitestConfig.test?.projects ?? [];
  const projects = new Map<string, ResolvedInlineProject>();

  for (const entry of rawProjects) {
    if (
      typeof entry === 'object' &&
      entry !== null &&
      !('then' in entry) &&
      'test' in entry &&
      entry.test &&
      typeof entry.test.name === 'string' &&
      Array.isArray(entry.test.include)
    ) {
      projects.set(entry.test.name, entry as ResolvedInlineProject);
    }
  }

  return projects;
}

function matchesProject(
  relPath: string,
  project: ResolvedInlineProject,
): boolean {
  const included = project.test.include.some((pattern) =>
    path.posix.matchesGlob(relPath, pattern),
  );
  if (!included) return false;
  const excluded = (project.test.exclude ?? []).some((pattern) =>
    path.posix.matchesGlob(relPath, pattern),
  );
  return !excluded;
}

function matchingProjectNames(
  relPath: string,
  projects: Map<string, ResolvedInlineProject>,
): string[] {
  const matches: string[] = [];
  for (const [name, project] of projects) {
    if (matchesProject(relPath, project)) {
      matches.push(name);
    }
  }
  return matches;
}

function discoverWorkspaceTestFiles(): string[] {
  return globSync(
    [
      'src/**/*.{test,spec}.{js,ts}',
      'reddit-proxy/**/*.{test,spec}.{js,ts}',
      'scripts/**/*.{test,spec}.{js,ts}',
    ],
    {
      cwd: repoRoot,
      exclude: ['**/node_modules/**', '**/dist/**', '**/.wrangler/**'],
    },
  )
    .map((relPath) => relPath.replaceAll('\\', '/'))
    .sort();
}

describe('vitest.config.ts serial timing project isolation', () => {
  it('configures node-serial with fileParallelism: false, groupOrder after node and dom, and >=15_000ms timeouts', () => {
    if (
      typeof vitestConfig !== 'object' ||
      vitestConfig === null ||
      'then' in vitestConfig
    ) {
      throw new Error(
        'Expected vitest.config.ts to export a plain config object',
      );
    }

    const rootTest = vitestConfig.test;
    expect(rootTest?.testTimeout).toBeGreaterThanOrEqual(15_000);
    expect(rootTest?.hookTimeout).toBeGreaterThanOrEqual(15_000);

    const projects = getInlineProjects();
    expect([...projects.keys()]).toEqual(['node', 'dom', 'node-serial']);

    const nodeProject = projects.get('node')!;
    const domProject = projects.get('dom')!;
    const nodeSerialProject = projects.get('node-serial')!;

    expect(nodeProject.extends).toBe(true);
    expect(domProject.extends).toBe(true);
    expect(nodeSerialProject.extends).toBe(true);

    expect(nodeSerialProject.test.fileParallelism).toBe(false);

    const nodeOrder = nodeProject.test.sequence?.groupOrder;
    const domOrder = domProject.test.sequence?.groupOrder;
    const serialOrder = nodeSerialProject.test.sequence?.groupOrder;

    expect(nodeOrder).toBe(0);
    expect(domOrder).toBe(0);
    expect(serialOrder).toBeDefined();
    expect(serialOrder!).toBeGreaterThan(nodeOrder!);
    expect(serialOrder!).toBeGreaterThan(domOrder!);

    for (const project of [nodeProject, domProject, nodeSerialProject]) {
      const effectiveTestTimeout =
        project.test.testTimeout ?? rootTest?.testTimeout ?? 0;
      const effectiveHookTimeout =
        project.test.hookTimeout ?? rootTest?.hookTimeout ?? 0;
      expect(effectiveTestTimeout).toBeGreaterThanOrEqual(15_000);
      expect(effectiveHookTimeout).toBeGreaterThanOrEqual(15_000);
    }
  });

  it('assigns every workspace test file to exact one project and isolates all performance.now() suites in node-serial', () => {
    const projects = getInlineProjects();
    const testFiles = discoverWorkspaceTestFiles();

    expect(testFiles).toContain(GUARDRAIL_TEST_REL_PATH);
    expect(matchingProjectNames(GUARDRAIL_TEST_REL_PATH, projects)).toEqual([
      'node',
    ]);

    const multiOrUnmatched = testFiles
      .map((relPath) => ({
        relPath,
        matched: matchingProjectNames(relPath, projects),
      }))
      .filter(({ matched }) => matched.length !== 1);
    expect(multiOrUnmatched).toEqual([]);

    const timingSuites = testFiles
      .filter((relPath) => relPath !== GUARDRAIL_TEST_REL_PATH)
      .filter((relPath) =>
        readFileSync(path.join(repoRoot, relPath), 'utf8').includes(
          PERFORMANCE_NOW_CALL,
        ),
      );

    expect(timingSuites).toEqual([
      'src/lib/components/RedditComments.test.ts',
      'src/lib/server/archive.test.ts',
      'src/lib/server/feed/fetcher.test.ts',
      'src/lib/server/feed/resume.test.ts',
      'src/lib/server/normalization.test.ts',
      'src/lib/server/preferences.test.ts',
      'src/lib/server/sources/reddit.test.ts',
      'src/lib/utils/article-images.test.ts',
      'src/lib/utils/format.test.ts',
    ]);

    for (const relPath of timingSuites) {
      expect(matchingProjectNames(relPath, projects)).toEqual(['node-serial']);
    }
  });

  it('routes *.timing.{test,spec}.{js,ts} to node-serial while keeping *.dom.{test,spec}.{js,ts} strictly in dom', () => {
    const projects = getInlineProjects();

    expect(SERIAL_TIMING_TESTS).toContain(
      '{src,reddit-proxy,scripts}/**/*.timing.{test,spec}.{js,ts}',
    );

    for (const timingPath of [
      'src/lib/server/example.timing.test.ts',
      'src/routes/example.timing.spec.js',
      'reddit-proxy/worker.timing.test.ts',
      'scripts/cli.timing.spec.ts',
    ]) {
      expect(matchingProjectNames(timingPath, projects)).toEqual([
        'node-serial',
      ]);
    }

    for (const domPath of [
      'src/lib/components/ArticleList.dom.test.ts',
      'src/lib/components/Widget.timing.dom.test.ts',
      'src/routes/feed.timing.dom.spec.js',
    ]) {
      expect(matchingProjectNames(domPath, projects)).toEqual(['dom']);
    }

    const nodeSerialWithHypotheticalDomInclude: ResolvedInlineProject = {
      ...projects.get('node-serial')!,
      test: {
        ...projects.get('node-serial')!.test,
        include: [
          ...projects.get('node-serial')!.test.include,
          'src/**/*.timing.dom.{test,spec}.{js,ts}',
        ],
      },
    };
    expect(
      matchesProject(
        'src/lib/components/Widget.timing.dom.test.ts',
        nodeSerialWithHypotheticalDomInclude,
      ),
    ).toBe(false);
  });
});
