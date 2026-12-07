import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '..');

type DependencyType = 'production' | 'development';
type UpdateType = 'major' | 'minor' | 'patch';

interface DependabotGroupConfig {
  'applies-to'?: 'version-updates' | 'security-updates';
  'dependency-type'?: DependencyType;
  patterns?: string[];
  'exclude-patterns'?: string[];
  'update-types'?: UpdateType[];
}

interface DependabotIgnoreRule {
  'dependency-name': string;
  versions?: string[];
  'update-types'?: string[];
}

interface DependabotUpdateEntry {
  'package-ecosystem': string;
  directory: string;
  schedule: {
    interval: string;
  };
  cooldown?: {
    'default-days'?: number;
  };
  groups?: Record<string, DependabotGroupConfig>;
  ignore?: DependabotIgnoreRule[];
}

interface DependabotConfig {
  version: number;
  updates: DependabotUpdateEntry[];
}

interface PackageJsonManifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

type YamlValue =
  string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

interface ParsedYamlLine {
  indent: number;
  text: string;
  lineNumber: number;
}

function stripYamlComment(rawLine: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (quote === "'") {
      if (ch === "'" && rawLine[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(rawLine[i - 1]))) {
      return rawLine.slice(0, i).trimEnd();
    }
  }
  return rawLine.trimEnd();
}

function splitFlowElements(inner: string): string[] {
  const trimmed = inner.trim();
  if (trimmed === '') return [];
  const parts: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote === "'") {
      current += ch;
      if (ch === "'" && trimmed[i + 1] === "'") {
        current += trimmed[i + 1];
        i += 1;
        continue;
      }
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === '\\' && i + 1 < trimmed.length) {
        current += trimmed[i + 1];
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current.trim());
  return parts;
}

function parseYamlScalarOrFlow(raw: string, lineNumber: number): YamlValue {
  const value = raw.trim();
  if (value.startsWith('[') && value.endsWith(']')) {
    return splitFlowElements(value.slice(1, -1)).map((item) =>
      parseYamlScalarOrFlow(item, lineNumber),
    );
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    return JSON.parse(value) as string;
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+$/.test(value)) return Number.parseInt(value, 10);
  if (value === '') {
    throw new Error(`Unexpected empty YAML scalar on line ${lineNumber}`);
  }
  return value;
}

function splitKeyValue(
  text: string,
  lineNumber: number,
): { key: string; rest: string } {
  const colonIdx = text.indexOf(':');
  if (colonIdx <= 0) {
    throw new Error(
      `Expected YAML mapping entry on line ${lineNumber}: ${text}`,
    );
  }
  const rawKey = text.slice(0, colonIdx).trim();
  const key =
    (rawKey.startsWith("'") && rawKey.endsWith("'")) ||
    (rawKey.startsWith('"') && rawKey.endsWith('"'))
      ? String(parseYamlScalarOrFlow(rawKey, lineNumber))
      : rawKey;
  const afterColon = text.slice(colonIdx + 1);
  if (afterColon !== '' && !afterColon.startsWith(' ')) {
    throw new Error(
      `Expected space after ':' in YAML mapping on line ${lineNumber}: ${text}`,
    );
  }
  return { key, rest: afterColon.trim() };
}

export function parseDependabotYaml(source: string): DependabotConfig {
  const lines: ParsedYamlLine[] = [];
  const rawLines = source.split(/\r?\n/);

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const stripped = stripYamlComment(rawLines[idx]);
    if (stripped.trim() === '') continue;
    const indentMatch = /^( *)/.exec(stripped);
    const indent = indentMatch ? indentMatch[1].length : 0;
    if (stripped[indent] === '\t') {
      throw new Error(`Tabs are not allowed in YAML (line ${idx + 1})`);
    }
    lines.push({
      indent,
      text: stripped.slice(indent),
      lineNumber: idx + 1,
    });
  }

  let cursor = 0;

  function parseNode(expectedIndent: number): YamlValue {
    if (cursor >= lines.length) {
      throw new Error('Unexpected end of YAML input');
    }
    if (lines[cursor].indent !== expectedIndent) {
      throw new Error(
        `Unexpected indentation on line ${lines[cursor].lineNumber}: expected ${expectedIndent}, got ${lines[cursor].indent}`,
      );
    }

    if (lines[cursor].text === '-' || lines[cursor].text.startsWith('- ')) {
      return parseSequence(expectedIndent);
    }
    return parseMapping(expectedIndent);
  }

  function parseSequence(seqIndent: number): YamlValue[] {
    const items: YamlValue[] = [];
    while (cursor < lines.length && lines[cursor].indent === seqIndent) {
      const current = lines[cursor];
      if (current.text !== '-' && !current.text.startsWith('- ')) {
        break;
      }
      const afterDash = current.text.slice(1).trim();
      cursor += 1;

      if (afterDash === '') {
        items.push(parseNode(lines[cursor].indent));
        continue;
      }

      const inlineColonIdx = afterDash.indexOf(':');
      const isInlineMapping =
        inlineColonIdx > 0 &&
        !afterDash.startsWith("'") &&
        !afterDash.startsWith('"') &&
        !afterDash.startsWith('[') &&
        (afterDash.slice(inlineColonIdx + 1) === '' ||
          afterDash.slice(inlineColonIdx + 1).startsWith(' '));

      if (!isInlineMapping) {
        items.push(parseYamlScalarOrFlow(afterDash, current.lineNumber));
        continue;
      }

      const itemIndent = seqIndent + 2;
      const obj: Record<string, YamlValue> = {};
      const firstPair = splitKeyValue(afterDash, current.lineNumber);
      if (firstPair.rest === '') {
        obj[firstPair.key] = parseNode(lines[cursor].indent);
      } else {
        obj[firstPair.key] = parseYamlScalarOrFlow(
          firstPair.rest,
          current.lineNumber,
        );
      }

      if (cursor < lines.length && lines[cursor].indent === itemIndent) {
        const restMapping = parseMapping(itemIndent);
        Object.assign(obj, restMapping);
      }
      items.push(obj);
    }
    return items;
  }

  function parseMapping(mapIndent: number): Record<string, YamlValue> {
    const result: Record<string, YamlValue> = {};
    while (cursor < lines.length && lines[cursor].indent === mapIndent) {
      const current = lines[cursor];
      if (current.text === '-' || current.text.startsWith('- ')) {
        break;
      }
      const { key, rest } = splitKeyValue(current.text, current.lineNumber);
      if (Object.hasOwn(result, key)) {
        throw new Error(
          `Duplicate YAML key "${key}" on line ${current.lineNumber}`,
        );
      }
      cursor += 1;
      if (rest === '') {
        if (cursor >= lines.length || lines[cursor].indent <= mapIndent) {
          throw new Error(
            `Expected nested YAML block under "${key}" after line ${current.lineNumber}`,
          );
        }
        result[key] = parseNode(lines[cursor].indent);
      } else {
        result[key] = parseYamlScalarOrFlow(rest, current.lineNumber);
      }
    }
    return result;
  }

  const root = parseNode(0);
  if (cursor !== lines.length) {
    throw new Error(
      `Trailing unparsed YAML content on line ${lines[cursor].lineNumber}`,
    );
  }
  return root as unknown as DependabotConfig;
}

export function matchesDependabotPattern(
  packageName: string,
  pattern: string,
): boolean {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`).test(packageName);
}

export function matchesDependabotGroup(
  group: DependabotGroupConfig,
  candidate: {
    name: string;
    dependencyType: DependencyType;
    updateType: UpdateType;
  },
): boolean {
  if (
    group['dependency-type'] !== undefined &&
    group['dependency-type'] !== candidate.dependencyType
  ) {
    return false;
  }

  const allowedUpdateTypes: readonly UpdateType[] = group['update-types'] ?? [
    'major',
    'minor',
    'patch',
  ];
  if (!allowedUpdateTypes.includes(candidate.updateType)) {
    return false;
  }

  const patterns = group.patterns ?? ['*'];
  if (
    !patterns.some((pattern) =>
      matchesDependabotPattern(candidate.name, pattern),
    )
  ) {
    return false;
  }

  const excludePatterns = group['exclude-patterns'] ?? [];
  if (
    excludePatterns.some((pattern) =>
      matchesDependabotPattern(candidate.name, pattern),
    )
  ) {
    return false;
  }

  return true;
}

function matchingGroupNames(
  groups: Record<string, DependabotGroupConfig>,
  candidate: {
    name: string;
    dependencyType: DependencyType;
    updateType: UpdateType;
  },
): string[] {
  return Object.entries(groups)
    .filter(([, group]) => matchesDependabotGroup(group, candidate))
    .map(([groupName]) => groupName);
}

const ALLOWED_GROUP_KEYS = new Set([
  'applies-to',
  'dependency-type',
  'patterns',
  'exclude-patterns',
  'update-types',
]);

function loadWorkspaceDependabotAndManifest(): {
  config: DependabotConfig;
  npmEntry: DependabotUpdateEntry;
  npmGroups: Record<string, DependabotGroupConfig>;
  productionDeps: string[];
  devDeps: string[];
  allPackages: Array<{ name: string; dependencyType: DependencyType }>;
} {
  const dependabotRaw = readFileSync(
    path.join(repoRoot, '.github/dependabot.yml'),
    'utf8',
  );
  const config = parseDependabotYaml(dependabotRaw);

  const pkg = JSON.parse(
    readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
  ) as PackageJsonManifest;

  const productionDeps = Object.keys(pkg.dependencies ?? {}).sort();
  const devDeps = Object.keys(pkg.devDependencies ?? {}).sort();

  const npmEntry = config.updates.find(
    (entry) => entry['package-ecosystem'] === 'npm' && entry.directory === '/',
  );
  if (!npmEntry || !npmEntry.groups) {
    throw new Error('Missing npm ecosystem groups in .github/dependabot.yml');
  }

  const allPackages: Array<{ name: string; dependencyType: DependencyType }> = [
    ...productionDeps.map((name) => ({
      name,
      dependencyType: 'production' as const,
    })),
    ...devDeps.map((name) => ({
      name,
      dependencyType: 'development' as const,
    })),
  ];

  return {
    config,
    npmEntry,
    npmGroups: npmEntry.groups,
    productionDeps,
    devDeps,
    allPackages,
  };
}

describe('.github/dependabot.yml schema and wildcard matching', () => {
  it('validates Dependabot v2 schema, valid group keys, and live pattern coverage', () => {
    const { config, npmEntry, npmGroups, productionDeps, devDeps } =
      loadWorkspaceDependabotAndManifest();

    expect(config.version).toBe(2);
    expect(productionDeps.length).toBeGreaterThan(0);
    expect(devDeps.length).toBeGreaterThan(0);
    expect(productionDeps.filter((dep) => devDeps.includes(dep))).toEqual([]);

    expect(npmEntry.schedule.interval).toBe('weekly');
    expect(npmEntry.cooldown?.['default-days']).toBe(7);

    for (const [groupName, group] of Object.entries(npmGroups)) {
      for (const key of Object.keys(group)) {
        expect(
          ALLOWED_GROUP_KEYS.has(key),
          `Unexpected key "${key}" in group "${groupName}"`,
        ).toBe(true);
      }

      expect(group.patterns?.length ?? 0).toBeGreaterThan(0);
      expect(group['update-types']?.length ?? 0).toBeGreaterThan(0);

      const candidatePool =
        group['dependency-type'] === 'production'
          ? productionDeps
          : group['dependency-type'] === 'development'
            ? devDeps
            : [...productionDeps, ...devDeps];

      for (const pattern of group.patterns ?? []) {
        expect(
          candidatePool.some((pkgName) =>
            matchesDependabotPattern(pkgName, pattern),
          ),
          `Pattern "${pattern}" in group "${groupName}" did not match any package in package.json`,
        ).toBe(true);
      }

      for (const excludePattern of group['exclude-patterns'] ?? []) {
        expect(
          candidatePool.some((pkgName) =>
            matchesDependabotPattern(pkgName, excludePattern),
          ),
          `Exclude pattern "${excludePattern}" in group "${groupName}" did not match any package in package.json`,
        ).toBe(true);
      }
    }
  });

  it('matches scoped and unscoped wildcards using Dependabot pattern semantics', () => {
    expect(matchesDependabotPattern('@mozilla/readability', '*')).toBe(true);
    expect(matchesDependabotPattern('@types/node', '*')).toBe(true);

    expect(matchesDependabotPattern('tailwindcss', 'tailwindcss*')).toBe(true);
    expect(matchesDependabotPattern('@tailwindcss/vite', 'tailwindcss*')).toBe(
      false,
    );
    expect(
      matchesDependabotPattern('@tailwindcss/vite', '@tailwindcss/*'),
    ).toBe(true);
    expect(matchesDependabotPattern('tailwindcss', '@tailwindcss/*')).toBe(
      false,
    );

    expect(matchesDependabotPattern('svelte', 'svelte')).toBe(true);
    expect(matchesDependabotPattern('svelte-check', 'svelte')).toBe(false);
    expect(matchesDependabotPattern('@sveltejs/kit', 'svelte')).toBe(false);

    expect(matchesDependabotPattern('vite', 'vite')).toBe(true);
    expect(matchesDependabotPattern('vitest', 'vite')).toBe(false);
    expect(matchesDependabotPattern('@vite-pwa/sveltekit', 'vite')).toBe(false);

    const flowParsed = parseDependabotYaml(`
version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
    groups:
      sample:
        dependency-type: development
        patterns: ['@sveltejs/*', 'tailwindcss*']
        update-types: [minor, patch]
`);
    expect(flowParsed.updates[0].groups?.sample).toEqual({
      'dependency-type': 'development',
      patterns: ['@sveltejs/*', 'tailwindcss*'],
      'update-types': ['minor', 'patch'],
    });
  });

  it('preserves the TypeScript >= 7.0.0 ignore rule and pip, github-actions, and docker blocks', () => {
    const { config, npmEntry } = loadWorkspaceDependabotAndManifest();

    expect(npmEntry.ignore).toEqual([
      {
        'dependency-name': 'typescript',
        versions: ['>= 7.0.0'],
      },
    ]);

    const otherEcosystems = config.updates.filter(
      (entry) => entry['package-ecosystem'] !== 'npm',
    );
    expect(otherEcosystems).toEqual([
      {
        'package-ecosystem': 'pip',
        directory: '/',
        schedule: { interval: 'weekly' },
        cooldown: { 'default-days': 7 },
        groups: {
          'python-dependencies': {
            patterns: ['*'],
            'update-types': ['minor', 'patch'],
          },
        },
      },
      {
        'package-ecosystem': 'github-actions',
        directory: '/',
        schedule: { interval: 'weekly' },
        cooldown: { 'default-days': 7 },
        groups: {
          'github-actions': {
            patterns: ['*'],
            'update-types': ['minor', 'patch'],
          },
        },
      },
      {
        'package-ecosystem': 'docker',
        directory: '/',
        schedule: { interval: 'weekly' },
        cooldown: { 'default-days': 7 },
        groups: {
          docker: {
            patterns: ['*'],
            'update-types': ['minor', 'patch'],
          },
        },
      },
    ]);
  });

  it('pins all Dockerfile stages to one identical literal node semver tag and sha256 digest for Dependabot docker updates', () => {
    const dockerfile = readFileSync(path.join(repoRoot, 'Dockerfile'), 'utf8');
    const fromLines = dockerfile
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^FROM\s+/i.test(line));

    expect(fromLines).toHaveLength(3);

    const pinnedRe =
      /^FROM\s+(node:\d+\.\d+\.\d+-slim@(sha256:[0-9a-f]{64}))(?:\s+AS\s+[a-z0-9._-]+)?$/i;
    const refs = new Set<string>();
    const digests = new Set<string>();

    for (const line of fromLines) {
      expect(line).not.toContain('$');
      const match = pinnedRe.exec(line);
      expect(
        match,
        `Expected literal node:<major>.<minor>.<patch>-slim@sha256:<64-hex> FROM line, got '${line}'`,
      ).not.toBeNull();
      refs.add(match![1]);
      digests.add(match![2]);
    }

    expect(refs.size).toBe(1);
    expect(digests.size).toBe(1);
  });
});

describe('Dependabot npm minor and patch group partitioning', () => {
  it('partitions npm-production, npm-framework, and npm-development disjointly while leaving static check tools ungrouped', () => {
    const { npmGroups, productionDeps, devDeps, allPackages } =
      loadWorkspaceDependabotAndManifest();

    const expectedFrameworkPackages = [
      '@skeletonlabs/skeleton',
      '@sveltejs/adapter-node',
      '@sveltejs/kit',
      '@sveltejs/vite-plugin-svelte',
      '@tailwindcss/vite',
      '@vite-pwa/sveltekit',
      '@vite-pwa/workbox-swkit',
      'svelte',
      'tailwindcss',
      'vite',
    ];
    const expectedUngroupedStaticTools = [
      'eslint-plugin-svelte',
      'prettier',
      'prettier-plugin-svelte',
      'svelte-check',
    ];
    const expectedDevelopmentPackages = devDeps.filter(
      (name) =>
        !expectedFrameworkPackages.includes(name) &&
        !expectedUngroupedStaticTools.includes(name),
    );

    // Every npm-framework pattern must be excluded from npm-development
    const devExcludes = new Set(
      npmGroups['npm-development']?.['exclude-patterns'] ?? [],
    );
    for (const pattern of npmGroups['npm-framework']?.patterns ?? []) {
      expect(devExcludes.has(pattern)).toBe(true);
    }

    for (const updateType of ['minor', 'patch'] as const) {
      const overlaps = allPackages
        .map((pkg) => ({
          ...pkg,
          groups: matchingGroupNames(npmGroups, { ...pkg, updateType }),
        }))
        .filter((entry) => entry.groups.length > 1);
      expect(overlaps).toEqual([]);

      const byGroup = new Map<string, string[]>();
      for (const groupName of Object.keys(npmGroups)) {
        byGroup.set(groupName, []);
      }
      const ungrouped: string[] = [];

      for (const pkg of allPackages) {
        const matched = matchingGroupNames(npmGroups, { ...pkg, updateType });
        if (matched.length === 0) {
          ungrouped.push(pkg.name);
        } else {
          byGroup.get(matched[0])!.push(pkg.name);
        }
      }

      expect(byGroup.get('npm-production')?.sort()).toEqual(productionDeps);
      expect(byGroup.get('npm-framework')?.sort()).toEqual(
        expectedFrameworkPackages,
      );
      expect(byGroup.get('npm-development')?.sort()).toEqual(
        expectedDevelopmentPackages,
      );
      expect(ungrouped.sort()).toEqual(expectedUngroupedStaticTools);

      // Major-only groups never match minor or patch updates
      expect(byGroup.get('sveltekit-major')).toEqual([]);
      expect(byGroup.get('eslint-major')).toEqual([]);
      expect(byGroup.get('tailwind-major')).toEqual([]);
      expect(byGroup.get('drizzle-major')).toEqual([]);
    }
  });
});

describe('Dependabot npm major upgrade groups', () => {
  it('groups peer-coupled major upgrades with exact membership and at most one group per package', () => {
    const { npmGroups, allPackages } = loadWorkspaceDependabotAndManifest();

    const overlaps = allPackages
      .map((pkg) => ({
        ...pkg,
        groups: matchingGroupNames(npmGroups, { ...pkg, updateType: 'major' }),
      }))
      .filter((entry) => entry.groups.length > 1);
    expect(overlaps).toEqual([]);

    const byGroup = new Map<string, string[]>();
    for (const groupName of Object.keys(npmGroups)) {
      byGroup.set(groupName, []);
    }
    const ungroupedMajors: string[] = [];

    for (const pkg of allPackages) {
      const matched = matchingGroupNames(npmGroups, {
        ...pkg,
        updateType: 'major',
      });
      if (matched.length === 0) {
        ungroupedMajors.push(pkg.name);
      } else {
        byGroup.get(matched[0])!.push(pkg.name);
      }
    }

    expect(byGroup.get('sveltekit-major')?.sort()).toEqual([
      '@sveltejs/adapter-node',
      '@sveltejs/kit',
      '@sveltejs/vite-plugin-svelte',
      '@vite-pwa/sveltekit',
      '@vite-pwa/workbox-swkit',
    ]);
    expect(byGroup.get('eslint-major')?.sort()).toEqual([
      '@eslint/js',
      'eslint',
      'typescript-eslint',
    ]);
    expect(byGroup.get('tailwind-major')?.sort()).toEqual([
      '@skeletonlabs/skeleton',
      '@tailwindcss/vite',
      'tailwindcss',
    ]);
    expect(byGroup.get('drizzle-major')?.sort()).toEqual([
      'drizzle-kit',
      'drizzle-orm',
    ]);

    // Minor/patch groups do not capture major updates
    expect(byGroup.get('npm-production')).toEqual([]);
    expect(byGroup.get('npm-framework')).toEqual([]);
    expect(byGroup.get('npm-development')).toEqual([]);

    // Static check tools and standalone majors remain ungrouped
    for (const standalonePkg of [
      'eslint-plugin-svelte',
      'prettier',
      'prettier-plugin-svelte',
      'svelte-check',
      'svelte',
      'vite',
      'vitest',
      'wrangler',
    ]) {
      expect(ungroupedMajors).toContain(standalonePkg);
    }
  });
});
