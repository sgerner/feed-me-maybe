import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUNDLED_PACKAGES_MANIFEST_REL_PATH,
  type BundleOutputTarget,
  type BundledPackagesManifest,
} from './bundled-packages.ts';

export interface PackageJsonManifest {
  name: string;
  version: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export interface LockfilePackageEntry {
  name?: string;
  version?: string;
  resolved?: string;
  integrity?: string;
  dev?: boolean;
  optional?: boolean;
  devOptional?: boolean;
  peer?: boolean;
  license?: string | string[];
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  engines?: Record<string, string> | string[];
  bin?: Record<string, string> | string;
  funding?: unknown;
  [key: string]: unknown;
}

export interface PackageLockManifest {
  name: string;
  version: string;
  lockfileVersion: number;
  requires?: boolean;
  packages?: Record<string, LockfilePackageEntry>;
}

export interface ResolvedProductionAuditSet {
  shippedLockfileKeys: string[];
  externalizedLockfileKeys: string[];
  bundledLockfileKeys: string[];
  bundledDevLockfileKeys: string[];
  synthesizedPackageJson: PackageJsonManifest;
  synthesizedPackageLock: PackageLockManifest;
}

const REQUIRED_OUTPUT_TARGETS: readonly BundleOutputTarget[] = [
  'server',
  'client',
  'serviceWorker',
  'css',
];

function isNonEmptyStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === 'string' && entry.trim().length > 0)
  );
}

export function parseBundledPackagesManifest(
  raw: string,
  manifestLabel = BUNDLED_PACKAGES_MANIFEST_REL_PATH,
): BundledPackagesManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${manifestLabel}: ${detail}`, {
      cause: error,
    });
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `Invalid bundle manifest in ${manifestLabel}: expected an object.`,
    );
  }

  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) {
    throw new Error(
      `Unsupported bundle manifest version in ${manifestLabel}: expected version 1.`,
    );
  }

  if (!isNonEmptyStringArray(record.packages) || record.packages.length === 0) {
    throw new Error(
      `Invalid bundle manifest in ${manifestLabel}: "packages" must be a non-empty array of strings.`,
    );
  }

  if (
    !record.outputs ||
    typeof record.outputs !== 'object' ||
    Array.isArray(record.outputs)
  ) {
    throw new Error(
      `Invalid bundle manifest in ${manifestLabel}: "outputs" must be an object.`,
    );
  }

  const outputsRecord = record.outputs as Record<string, unknown>;
  const validatedOutputs = {} as Record<BundleOutputTarget, string[]>;
  for (const target of REQUIRED_OUTPUT_TARGETS) {
    const entries = outputsRecord[target];
    if (!Array.isArray(entries) || !isNonEmptyStringArray(entries)) {
      throw new Error(
        `Invalid bundle manifest in ${manifestLabel}: "outputs.${target}" must be an array of non-empty strings.`,
      );
    }
    validatedOutputs[target] = entries;
  }

  return {
    version: 1,
    packages: record.packages,
    outputs: validatedOutputs,
  };
}

export function loadBundledPackagesManifest(
  manifestFilePath: string,
): BundledPackagesManifest {
  if (!existsSync(manifestFilePath)) {
    throw new Error(
      `Bundle manifest is missing at ${manifestFilePath}. Run "npm run build" before "npm run audit:prod".`,
    );
  }
  const raw = readFileSync(manifestFilePath, 'utf8');
  return parseBundledPackagesManifest(raw, manifestFilePath);
}

function resolveManifestSpecToLockfileKey(
  spec: string,
  lockPackages: Record<string, LockfilePackageEntry>,
): string | null {
  const normalized = spec.trim().replaceAll('\\', '/');
  if (!normalized) return null;

  if (
    normalized.startsWith('node_modules/') ||
    normalized.includes('/node_modules/')
  ) {
    const entry = lockPackages[normalized];
    if (!entry || typeof entry.version !== 'string' || !entry.version.trim()) {
      return null;
    }
    return normalized;
  }

  const directKey = `node_modules/${normalized}`;
  const directEntry = lockPackages[directKey];
  if (
    directEntry &&
    typeof directEntry.version === 'string' &&
    directEntry.version.trim()
  ) {
    return directKey;
  }

  return null;
}

function derivePackageNameFromLockfileKey(
  lockfileKey: string,
  entry: LockfilePackageEntry,
): string {
  if (typeof entry.name === 'string' && entry.name.trim()) {
    return entry.name.trim();
  }
  const marker = 'node_modules/';
  const lastIdx = lockfileKey.lastIndexOf(marker);
  return lastIdx === -1
    ? lockfileKey
    : lockfileKey.slice(lastIdx + marker.length);
}

export function buildProductionAuditSet(
  packageJson: PackageJsonManifest,
  packageLock: PackageLockManifest,
  bundleManifest: BundledPackagesManifest,
): ResolvedProductionAuditSet {
  const lockPackages = packageLock.packages;
  if (!lockPackages || typeof lockPackages !== 'object') {
    throw new Error('package-lock.json is missing its "packages" map.');
  }

  const allManifestSpecs = new Set<string>(bundleManifest.packages);
  for (const target of REQUIRED_OUTPUT_TARGETS) {
    for (const spec of bundleManifest.outputs[target]) {
      allManifestSpecs.add(spec);
    }
  }

  const unresolvedSpecs: string[] = [];
  const bundledKeySet = new Set<string>();
  for (const spec of [...allManifestSpecs].sort()) {
    const resolvedKey = resolveManifestSpecToLockfileKey(spec, lockPackages);
    if (!resolvedKey) {
      unresolvedSpecs.push(spec);
    } else {
      bundledKeySet.add(resolvedKey);
    }
  }

  if (unresolvedSpecs.length > 0) {
    throw new Error(
      `Unresolved bundled package(s) not found in package-lock.json: ${unresolvedSpecs.join(', ')}`,
    );
  }

  const externalizedKeySet = new Set<string>();
  for (const [key, entry] of Object.entries(lockPackages)) {
    if (key === '') continue;
    if (entry.dev === true) continue;
    if (typeof entry.version !== 'string' || !entry.version.trim()) {
      throw new Error(
        `Non-development lockfile entry "${key}" is missing a resolved version.`,
      );
    }
    externalizedKeySet.add(key);
  }

  const shippedKeySet = new Set<string>([
    ...externalizedKeySet,
    ...bundledKeySet,
  ]);
  const shippedLockfileKeys = [...shippedKeySet].sort();
  const externalizedLockfileKeys = [...externalizedKeySet].sort();
  const bundledLockfileKeys = [...bundledKeySet].sort();
  const bundledDevLockfileKeys = bundledLockfileKeys.filter(
    (key) => !externalizedKeySet.has(key),
  );

  const rootDependencies: Record<string, string> = {
    ...(packageJson.dependencies ?? {}),
  };

  const synthesizedPackages: Record<string, LockfilePackageEntry> = {
    '': {
      name: packageJson.name,
      version: packageJson.version,
      dependencies: rootDependencies,
    },
  };

  for (const key of shippedLockfileKeys) {
    const sourceEntry = lockPackages[key];
    const clonedEntry: LockfilePackageEntry = structuredClone(sourceEntry);
    delete clonedEntry.dev;
    delete clonedEntry.devOptional;

    if (clonedEntry.dependencies) {
      const retainedDeps: Record<string, string> = {};
      for (const [depName, depRange] of Object.entries(
        clonedEntry.dependencies,
      )) {
        const nestedKey = `${key}/node_modules/${depName}`;
        const hoistedKey = `node_modules/${depName}`;
        if (shippedKeySet.has(nestedKey) || shippedKeySet.has(hoistedKey)) {
          retainedDeps[depName] = depRange;
        }
      }
      if (Object.keys(retainedDeps).length > 0) {
        clonedEntry.dependencies = retainedDeps;
      } else {
        delete clonedEntry.dependencies;
      }
    }

    synthesizedPackages[key] = clonedEntry;

    const afterRootNm = key.startsWith('node_modules/')
      ? key.slice('node_modules/'.length)
      : key;
    if (!afterRootNm.includes('node_modules/') && clonedEntry.version) {
      const pkgName = derivePackageNameFromLockfileKey(key, clonedEntry);
      rootDependencies[pkgName] ??= clonedEntry.version;
    }
  }

  const synthesizedPackageJson: PackageJsonManifest = {
    name: packageJson.name,
    version: packageJson.version,
    private: packageJson.private ?? true,
    dependencies: rootDependencies,
  };

  const synthesizedPackageLock: PackageLockManifest = {
    name: packageLock.name,
    version: packageLock.version,
    lockfileVersion: packageLock.lockfileVersion,
    requires: packageLock.requires ?? true,
    packages: synthesizedPackages,
  };

  return {
    shippedLockfileKeys,
    externalizedLockfileKeys,
    bundledLockfileKeys,
    bundledDevLockfileKeys,
    synthesizedPackageJson,
    synthesizedPackageLock,
  };
}

export function runProductionAudit(rootDir = process.cwd()): number {
  const resolvedRoot = path.resolve(rootDir);
  const manifestPath = path.join(
    resolvedRoot,
    BUNDLED_PACKAGES_MANIFEST_REL_PATH,
  );
  const packageJsonPath = path.join(resolvedRoot, 'package.json');
  const packageLockPath = path.join(resolvedRoot, 'package-lock.json');

  const bundleManifest = loadBundledPackagesManifest(manifestPath);
  if (!existsSync(packageJsonPath)) {
    throw new Error(`package.json not found at ${packageJsonPath}`);
  }
  if (!existsSync(packageLockPath)) {
    throw new Error(`package-lock.json not found at ${packageLockPath}`);
  }

  const packageJson = JSON.parse(
    readFileSync(packageJsonPath, 'utf8'),
  ) as PackageJsonManifest;
  const packageLock = JSON.parse(
    readFileSync(packageLockPath, 'utf8'),
  ) as PackageLockManifest;

  const auditSet = buildProductionAuditSet(
    packageJson,
    packageLock,
    bundleManifest,
  );

  console.log(
    `Auditing ${auditSet.shippedLockfileKeys.length} shipped packages ` +
      `(${auditSet.externalizedLockfileKeys.length} externalized, ` +
      `${auditSet.bundledDevLockfileKeys.length} Vite-bundled from devDependencies)...`,
  );

  const tempDir = mkdtempSync(path.join(tmpdir(), 'feed-me-maybe-audit-prod-'));
  try {
    writeFileSync(
      path.join(tempDir, 'package.json'),
      `${JSON.stringify(auditSet.synthesizedPackageJson, null, 2)}\n`,
      'utf8',
    );
    writeFileSync(
      path.join(tempDir, 'package-lock.json'),
      `${JSON.stringify(auditSet.synthesizedPackageLock, null, 2)}\n`,
      'utf8',
    );

    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const result = spawnSync(
      npmCmd,
      ['audit', '--package-lock-only', '--omit=dev', '--audit-level=moderate'],
      {
        cwd: tempDir,
        encoding: 'utf8',
        env: process.env,
      },
    );

    if (result.error) {
      throw result.error;
    }
    if (result.stdout) {
      process.stdout.write(result.stdout);
    }
    if (result.stderr) {
      process.stderr.write(result.stderr);
    }

    return result.status ?? 1;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  try {
    process.exitCode = runProductionAudit();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[audit:prod] ${message}`);
    process.exitCode = 1;
  }
}
