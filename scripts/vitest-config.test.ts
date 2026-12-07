import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import vitestConfig, {
  BASE_PROJECT_EXCLUDES,
  SERIAL_TIMING_TESTS,
} from '../vitest.config.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');
const GUARDRAIL_TEST_REL_PATH = 'scripts/vitest-config.test.ts';
const PERFORMANCE_NOW_CALL = 'performance.now(';
const REQUIRED_PROJECT_EXCLUDES = [
  '**/node_modules/**',
  '**/.git/**',
  '**/dist/**',
  '**/.wrangler/**',
  '**/.venv/**',
];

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

function getRootConfig() {
  if (
    typeof vitestConfig !== 'object' ||
    vitestConfig === null ||
    'then' in vitestConfig
  ) {
    throw new Error(
      'Expected vitest.config.ts to export a plain config object',
    );
  }
  return vitestConfig;
}

function getInlineProjects(): Map<string, ResolvedInlineProject> {
  const rawProjects = getRootConfig().test?.projects ?? [];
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

function getSharedProjectExcludes(
  projects: Map<string, ResolvedInlineProject>,
): string[] {
  const rootExcludes = getRootConfig().test?.exclude ?? [];
  const inlineProjects = [...projects.values()];
  if (inlineProjects.length === 0) {
    return [];
  }
  return BASE_PROJECT_EXCLUDES.filter(
    (pattern) =>
      rootExcludes.includes(pattern) &&
      inlineProjects.every((project) =>
        (project.test.exclude ?? []).includes(pattern),
      ),
  );
}

function discoverWorkspaceTestFiles(
  projects: Map<string, ResolvedInlineProject>,
): string[] {
  return globSync(
    [
      'src/**/*.{test,spec}.{js,ts}',
      'reddit-proxy/**/*.{test,spec}.{js,ts}',
      'scripts/**/*.{test,spec}.{js,ts}',
    ],
    {
      cwd: repoRoot,
      exclude: getSharedProjectExcludes(projects),
    },
  )
    .map((relPath) => relPath.replaceAll('\\', '/'))
    .sort();
}

function stripComments(source: string, fileName = 'suite.test.ts'): string {
  return ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      verbatimModuleSyntax: true,
      removeComments: true,
    },
  }).outputText;
}

function containsPerformanceNowCall(
  source: string,
  fileName = 'suite.test.ts',
): boolean {
  if (!source.includes('performance')) {
    return false;
  }
  return stripComments(source, fileName).includes(PERFORMANCE_NOW_CALL);
}

function isGlobPattern(entry: string): boolean {
  return /[*?{}]/.test(entry);
}

describe('vitest.config.ts serial timing project isolation', () => {
  it('configures node-serial with fileParallelism: false, groupOrder after node and dom, and >=15_000ms timeouts', () => {
    const rootTest = getRootConfig().test;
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

  it('applies default and scratch directory exclusions across root, node, dom, and node-serial', () => {
    const rootExcludes = getRootConfig().test?.exclude ?? [];
    const projects = getInlineProjects();

    expect(BASE_PROJECT_EXCLUDES).toEqual(
      expect.arrayContaining(REQUIRED_PROJECT_EXCLUDES),
    );
    expect(rootExcludes).toEqual(
      expect.arrayContaining(REQUIRED_PROJECT_EXCLUDES),
    );

    for (const projectName of ['node', 'dom', 'node-serial']) {
      const project = projects.get(projectName);
      expect(project).toBeDefined();
      expect(project!.test.exclude ?? []).toEqual(
        expect.arrayContaining(REQUIRED_PROJECT_EXCLUDES),
      );
    }

    const syntheticIgnoredPaths = [
      'node_modules/pkg/index.test.js',
      'src/node_modules/pkg/example.test.ts',
      'src/node_modules/pkg/example.dom.test.ts',
      'src/node_modules/pkg/example.timing.test.ts',
      '.git/hooks/pre-commit.test.js',
      'src/.git/hooks/example.test.ts',
      'src/.git/hooks/example.dom.test.ts',
      'scripts/.git/hooks/example.timing.test.ts',
      'dist/reddit-proxy/index.test.js',
      'reddit-proxy/dist/reddit-proxy/worker.test.js',
      'src/dist/Component.dom.test.ts',
      'reddit-proxy/dist/reddit-proxy/worker.timing.test.js',
      '.wrangler/tmp/bundle.test.js',
      'reddit-proxy/.wrangler/tmp/bundle.test.js',
      'src/.wrangler/tmp/Component.dom.test.ts',
      'reddit-proxy/.wrangler/tmp/bundle.timing.test.js',
      '.venv/lib/python3.12/site-packages/pkg.test.js',
      'scripts/.venv/lib/python3.12/site-packages/pkg.test.js',
      'src/.venv/lib/Component.dom.test.ts',
      'scripts/.venv/lib/python3.12/site-packages/pkg.timing.test.ts',
    ];

    for (const syntheticPath of syntheticIgnoredPaths) {
      expect({
        syntheticPath,
        matched: matchingProjectNames(syntheticPath, projects),
      }).toEqual({
        syntheticPath,
        matched: [],
      });
    }
  });

  it('assigns every workspace test file to exact one project and isolates all performance.now() suites in node-serial', () => {
    const projects = getInlineProjects();
    const testFiles = discoverWorkspaceTestFiles(projects);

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
        containsPerformanceNowCall(
          readFileSync(path.join(repoRoot, relPath), 'utf8'),
          relPath,
        ),
      );

    expect(timingSuites.length).toBeGreaterThan(0);

    for (const relPath of timingSuites) {
      expect({
        relPath,
        matched: matchingProjectNames(relPath, projects),
      }).toEqual({
        relPath,
        matched: ['node-serial'],
      });
    }

    const literalSerialPaths = SERIAL_TIMING_TESTS.filter(
      (entry) => !isGlobPattern(entry),
    );
    expect(literalSerialPaths.length).toBeGreaterThan(0);

    for (const relPath of literalSerialPaths) {
      const fullPath = path.join(repoRoot, relPath);
      expect(
        existsSync(fullPath) && statSync(fullPath).isFile(),
        `Expected SERIAL_TIMING_TESTS entry "${relPath}" to exist on disk`,
      ).toBe(true);
      expect({
        relPath,
        matched: matchingProjectNames(relPath, projects),
      }).toEqual({
        relPath,
        matched: ['node-serial'],
      });
    }
  });

  it('strips comments before scanning for performance.now( while preserving template expressions, regex literals, and real calls', () => {
    // Line comments (including trailing comments after URLs containing //)
    expect(
      containsPerformanceNowCall('// Measure latency with performance.now()\n'),
    ).toBe(false);
    expect(
      containsPerformanceNowCall(
        'const url = "https://example.com/a//b"; // performance.now()\n',
      ),
    ).toBe(false);
    expect(
      containsPerformanceNowCall(
        'const url = "https://example.com/a//b"; // comment\nconst t0 = performance.now();\n',
      ),
    ).toBe(true);

    // Block comments and JSDoc comments
    expect(
      containsPerformanceNowCall('/* performance.now() */\nconst value = 1;\n'),
    ).toBe(false);
    expect(
      containsPerformanceNowCall(
        '/**\n * Avoid wall-clock performance.now() assertions in parallel suites.\n */\nexport function helper(): number {\n  return 42;\n}\n',
      ),
    ).toBe(false);
    expect(
      containsPerformanceNowCall(
        'const t0 = performance /* inline comment */ .now /* call */ ();\n',
      ),
    ).toBe(true);

    // Template expressions
    expect(
      containsPerformanceNowCall(
        'const label = `elapsed: ${/* performance.now() */ 0}ms`;\n',
      ),
    ).toBe(false);
    expect(
      containsPerformanceNowCall(
        'const label = `elapsed: ${\n  // performance.now()\n  0\n}ms`;\n',
      ),
    ).toBe(false);
    expect(
      containsPerformanceNowCall(
        'const label = `elapsed: ${performance.now()}ms`;\n',
      ),
    ).toBe(true);

    // Regex literals
    expect(
      containsPerformanceNowCall(
        String.raw`const urlPattern = /https:\/\/example\.com/; // performance.now()`,
      ),
    ).toBe(false);
    expect(
      containsPerformanceNowCall(
        String.raw`const escapedCallPattern = /performance\.now\(/;`,
      ),
    ).toBe(false);
    expect(
      containsPerformanceNowCall(
        String.raw`const fakeBlockOpen = /\/\*not-a-comment/; const t0 = performance.now();`,
      ),
    ).toBe(true);
    expect(
      containsPerformanceNowCall(
        String.raw`const slashClass = /[/*]/; const t0 = performance.now();`,
      ),
    ).toBe(true);

    // Real performance.now( calls across .ts and .js suites
    expect(containsPerformanceNowCall('const start = performance.now();')).toBe(
      true,
    );
    expect(
      containsPerformanceNowCall('const start = performance.now ();'),
    ).toBe(true);
    expect(
      containsPerformanceNowCall(
        '// performance.now()\nconst start = performance.now();',
        'suite.test.js',
      ),
    ).toBe(true);
    expect(
      containsPerformanceNowCall('// performance.now()', 'suite.test.js'),
    ).toBe(false);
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

  it('uses public Svelte browser export conditions on the dom project with zero private node_modules/svelte/src paths or esbuild imports', () => {
    const vitestConfigSource = readFileSync(
      path.join(repoRoot, 'vitest.config.ts'),
      'utf8',
    );
    expect(vitestConfigSource).not.toContain('node_modules/svelte/src');

    const projects = getInlineProjects();
    const domProject = projects.get('dom') as ResolvedInlineProject & {
      resolve?: { conditions?: string[] };
      ssr?: { resolve?: { conditions?: string[] } };
    };
    expect(domProject.resolve?.conditions).toContain('browser');
    expect(domProject.ssr?.resolve?.conditions).toContain('browser');

    const testFiles = discoverWorkspaceTestFiles(projects).filter((relPath) =>
      relPath.startsWith('src/'),
    );
    const offenders: Array<{ relPath: string; reason: string }> = [];
    for (const relPath of testFiles) {
      const source = readFileSync(path.join(repoRoot, relPath), 'utf8');
      if (source.includes('node_modules/svelte/src')) {
        offenders.push({ relPath, reason: 'node_modules/svelte/src' });
      }
      if (/from\s+['"]esbuild['"]/.test(source)) {
        offenders.push({ relPath, reason: "from 'esbuild'" });
      }
    }
    expect(offenders).toEqual([]);
  });
});
