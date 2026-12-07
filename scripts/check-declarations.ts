import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export interface DeclarationIssue {
  readonly file: string;
  readonly message: string;
  readonly diagnostic?: ts.Diagnostic;
}

export interface CheckDeclarationsOptions {
  readonly cwd?: string;
  readonly pretty?: boolean;
  readonly fileOverrides?: ReadonlyMap<string, string> | Record<string, string>;
  readonly sourceFileCache?: Map<string, ts.SourceFile | undefined>;
}

export interface CheckDeclarationsResult {
  readonly ok: boolean;
  readonly declarationFiles: readonly string[];
  readonly issues: readonly DeclarationIssue[];
  readonly formattedOutput: string;
}

export interface WatchSignalSource {
  on(
    event: NodeJS.Signals,
    listener: (signal: NodeJS.Signals) => void,
  ): unknown;
  off(
    event: NodeJS.Signals,
    listener: (signal: NodeJS.Signals) => void,
  ): unknown;
}

export interface WatchDeclarationsOptions {
  readonly cwd?: string;
  readonly pretty?: boolean;
  readonly preserveWatchOutput?: boolean;
  readonly debounceMs?: number;
  readonly stdout?: NodeJS.WritableStream;
  readonly stderr?: NodeJS.WritableStream;
  readonly signalSource?: WatchSignalSource;
  readonly watchDirectory?: NonNullable<ts.System['watchDirectory']>;
  readonly watchFile?: NonNullable<ts.System['watchFile']>;
  readonly onCheckComplete?: (result: CheckDeclarationsResult) => void;
}

interface ScopeSpec {
  readonly directory: string;
  readonly tsconfigRelPath: string;
}

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, '..');

const DECLARATION_SCOPES: readonly ScopeSpec[] = [
  { directory: 'src', tsconfigRelPath: 'tsconfig.json' },
  { directory: 'scripts', tsconfigRelPath: 'tsconfig.scripts.json' },
  { directory: 'reddit-proxy', tsconfigRelPath: 'tsconfig.worker.json' },
];

const IGNORED_DIRECTORY_NAMES = new Set([
  '.git',
  '.mypy_cache',
  '.ruff_cache',
  '.svelte-kit',
  '.venv',
  '.wrangler',
  '__pycache__',
  'build',
  'data',
  'dist',
  'drizzle',
  'node_modules',
]);

const WORKER_JS_REL_PATH = 'reddit-proxy/index.js';
const WORKER_DTS_REL_PATH = 'reddit-proxy/index.d.ts';

function toPosixPath(filePath: string): string {
  return filePath.replaceAll('\\', '/');
}

function isDeclarationFilePath(filePath: string): boolean {
  return /\.d\.[cm]?ts$/i.test(filePath);
}

function normalizeOverrides(
  cwd: string,
  overrides?: ReadonlyMap<string, string> | Record<string, string>,
): Map<string, string> {
  const resolved = new Map<string, string>();
  if (!overrides) return resolved;

  const entries =
    overrides instanceof Map ? overrides.entries() : Object.entries(overrides);

  for (const [rawKey, content] of entries) {
    const absPath = path.resolve(cwd, rawKey);
    resolved.set(toPosixPath(absPath), content);
  }

  return resolved;
}

function collectDiskDeclarationFiles(dirAbsPath: string): string[] {
  if (!existsSync(dirAbsPath)) return [];

  const discovered: string[] = [];
  const stack = [dirAbsPath];

  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORY_NAMES.has(entry.name)) {
          stack.push(path.join(current, entry.name));
        }
        continue;
      }

      if (entry.isFile() && isDeclarationFilePath(entry.name)) {
        discovered.push(toPosixPath(path.join(current, entry.name)));
      }
    }
  }

  return discovered.sort();
}

export function discoverRepositoryDeclarationFiles(
  cwd = DEFAULT_REPO_ROOT,
  fileOverrides?: ReadonlyMap<string, string> | Record<string, string>,
): Record<string, string[]> {
  const resolvedCwd = path.resolve(cwd);
  const overrides = normalizeOverrides(resolvedCwd, fileOverrides);
  const byDirectory: Record<string, string[]> = {};

  for (const scope of DECLARATION_SCOPES) {
    const scopeDirAbs = toPosixPath(path.join(resolvedCwd, scope.directory));
    const scopePrefix = `${scopeDirAbs}/`;
    const fileSet = new Set<string>(
      collectDiskDeclarationFiles(path.join(resolvedCwd, scope.directory)),
    );

    for (const overrideAbsPath of overrides.keys()) {
      if (
        overrideAbsPath.startsWith(scopePrefix) &&
        isDeclarationFilePath(overrideAbsPath) &&
        !overrideAbsPath.includes('/node_modules/')
      ) {
        fileSet.add(overrideAbsPath);
      }
    }

    byDirectory[scope.directory] = Array.from(fileSet).sort();
  }

  return byDirectory;
}

function createFormatHost(cwd: string): ts.FormatDiagnosticsHost {
  return {
    getCanonicalFileName: (fileName) =>
      ts.sys.useCaseSensitiveFileNames ? fileName : fileName.toLowerCase(),
    getCurrentDirectory: () => cwd,
    getNewLine: () => '\n',
  };
}

function toRelPath(cwd: string, filePath: string): string {
  const rel = toPosixPath(path.relative(cwd, filePath));
  return rel.startsWith('..') ? toPosixPath(filePath) : rel;
}

function createScopedCompilerHost(
  options: ts.CompilerOptions,
  overrides: ReadonlyMap<string, string>,
  sourceFileCache?: Map<string, ts.SourceFile | undefined>,
): ts.CompilerHost {
  const baseHost = ts.createCompilerHost(options);
  const originalFileExists = baseHost.fileExists.bind(baseHost);
  const originalReadFile = baseHost.readFile.bind(baseHost);
  const originalGetSourceFile = baseHost.getSourceFile.bind(baseHost);

  baseHost.fileExists = (fileName) => {
    const key = toPosixPath(path.resolve(fileName));
    if (overrides.has(key)) return true;
    return originalFileExists(fileName);
  };

  baseHost.readFile = (fileName) => {
    const key = toPosixPath(path.resolve(fileName));
    const override = overrides.get(key);
    if (override !== undefined) return override;
    return originalReadFile(fileName);
  };

  baseHost.getSourceFile = (
    fileName,
    languageVersionOrOptions,
    onError,
    shouldCreateNewSourceFile,
  ) => {
    const resolvedPath = toPosixPath(path.resolve(fileName));
    const override = overrides.get(resolvedPath);
    if (override !== undefined) {
      return ts.createSourceFile(fileName, override, languageVersionOrOptions);
    }

    if (!sourceFileCache || shouldCreateNewSourceFile) {
      return originalGetSourceFile(
        fileName,
        languageVersionOrOptions,
        onError,
        shouldCreateNewSourceFile,
      );
    }

    const cacheKey =
      typeof languageVersionOrOptions === 'number'
        ? `${resolvedPath}::${languageVersionOrOptions}`
        : `${resolvedPath}::${languageVersionOrOptions.languageVersion}::${languageVersionOrOptions.impliedNodeFormat ?? ''}`;

    if (sourceFileCache.has(cacheKey)) {
      return sourceFileCache.get(cacheKey);
    }

    const sourceFile = originalGetSourceFile(
      fileName,
      languageVersionOrOptions,
      onError,
      shouldCreateNewSourceFile,
    );
    sourceFileCache.set(cacheKey, sourceFile);
    return sourceFile;
  };

  return baseHost;
}

function parseScopedTsconfig(
  cwd: string,
  tsconfigRelPath: string,
  overrides: ReadonlyMap<string, string>,
): {
  options: ts.CompilerOptions;
  diagnostics: ts.Diagnostic[];
} {
  const configPath = path.join(cwd, tsconfigRelPath);
  const readFile = (filePath: string): string | undefined => {
    const resolved = toPosixPath(path.resolve(filePath));
    const override = overrides.get(resolved);
    if (override !== undefined) return override;
    if (!existsSync(filePath)) return undefined;
    return readFileSync(filePath, 'utf8');
  };

  const readResult = ts.readConfigFile(configPath, readFile);
  if (readResult.error) {
    return {
      options: { skipLibCheck: false, noEmit: true },
      diagnostics: [readResult.error],
    };
  }

  const parseHost: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    readDirectory: ts.sys.readDirectory,
    fileExists: (filePath) => {
      const resolved = toPosixPath(path.resolve(filePath));
      return overrides.has(resolved) || ts.sys.fileExists(filePath);
    },
    readFile,
  };

  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    parseHost,
    cwd,
    {
      skipLibCheck: false,
      noEmit: true,
    },
    configPath,
  );

  return {
    options: {
      ...parsed.options,
      skipLibCheck: false,
      noEmit: true,
    },
    diagnostics: parsed.errors,
  };
}

function isRepositoryDeclarationSourceFile(
  cwd: string,
  sourceFile: ts.SourceFile,
): boolean {
  const normalizedRoot = `${toPosixPath(cwd)}/`;
  const normalizedFile = toPosixPath(path.resolve(sourceFile.fileName));
  return (
    sourceFile.isDeclarationFile &&
    normalizedFile.startsWith(normalizedRoot) &&
    !normalizedFile.includes('/node_modules/') &&
    !normalizedFile.includes('/.svelte-kit/')
  );
}

function diagnosticToIssue(
  cwd: string,
  diagnostic: ts.Diagnostic,
  fallbackFile: string,
): DeclarationIssue {
  const file = diagnostic.file
    ? toRelPath(cwd, diagnostic.file.fileName)
    : fallbackFile;
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
  return {
    file,
    message,
    diagnostic,
  };
}

function checkWorkerExportParity(
  cwd: string,
  workerProgram: ts.Program,
  workerJsAbsPath: string,
  workerDtsAbsPath: string,
): DeclarationIssue[] {
  const issues: DeclarationIssue[] = [];
  const jsSourceFile = workerProgram.getSourceFile(workerJsAbsPath);
  const dtsSourceFile = workerProgram.getSourceFile(workerDtsAbsPath);

  if (!jsSourceFile) {
    issues.push({
      file: WORKER_JS_REL_PATH,
      message: `Missing Cloudflare Worker module "${WORKER_JS_REL_PATH}".`,
    });
  }

  if (!dtsSourceFile) {
    issues.push({
      file: WORKER_DTS_REL_PATH,
      message: `Missing Cloudflare Worker declaration file "${WORKER_DTS_REL_PATH}".`,
    });
  }

  if (!jsSourceFile || !dtsSourceFile) {
    return issues;
  }

  for (const syntaxDiagnostic of workerProgram.getSyntacticDiagnostics(
    jsSourceFile,
  )) {
    issues.push(diagnosticToIssue(cwd, syntaxDiagnostic, WORKER_JS_REL_PATH));
  }

  const checker = workerProgram.getTypeChecker();
  const jsModuleSymbol = checker.getSymbolAtLocation(jsSourceFile);
  const dtsModuleSymbol = checker.getSymbolAtLocation(dtsSourceFile);

  if (!jsModuleSymbol) {
    issues.push({
      file: WORKER_JS_REL_PATH,
      message: `"${WORKER_JS_REL_PATH}" is not a module (no exports found).`,
    });
  }

  if (!dtsModuleSymbol) {
    issues.push({
      file: WORKER_DTS_REL_PATH,
      message: `"${WORKER_DTS_REL_PATH}" is not a module (no exports found).`,
    });
  }

  if (!jsModuleSymbol || !dtsModuleSymbol) {
    return issues;
  }

  const jsModuleType = checker.getTypeOfSymbolAtLocation(
    jsModuleSymbol,
    jsSourceFile,
  );
  const dtsModuleType = checker.getTypeOfSymbolAtLocation(
    dtsModuleSymbol,
    dtsSourceFile,
  );

  // Compare value-space module properties so pure `export type` and `export interface`
  // declarations in reddit-proxy/index.d.ts do not cause false parity failures.
  const jsValueProps = new Map<string, ts.Symbol>(
    checker
      .getPropertiesOfType(jsModuleType)
      .map((symbol) => [symbol.getName(), symbol]),
  );
  const dtsValueProps = new Map<string, ts.Symbol>(
    checker
      .getPropertiesOfType(dtsModuleType)
      .map((symbol) => [symbol.getName(), symbol]),
  );

  for (const [exportName, dtsProp] of dtsValueProps) {
    const jsProp = jsValueProps.get(exportName);
    if (!jsProp) {
      issues.push({
        file: WORKER_DTS_REL_PATH,
        message: `Export "${exportName}" is declared in ${WORKER_DTS_REL_PATH} but not exported by ${WORKER_JS_REL_PATH}.`,
      });
      continue;
    }

    const jsPropType = checker.getTypeOfSymbolAtLocation(jsProp, jsSourceFile);
    const dtsPropType = checker.getTypeOfSymbolAtLocation(
      dtsProp,
      dtsSourceFile,
    );
    if (!checker.isTypeAssignableTo(jsPropType, dtsPropType)) {
      issues.push({
        file: WORKER_DTS_REL_PATH,
        message: `Export "${exportName}" in ${WORKER_JS_REL_PATH} (${checker.typeToString(jsPropType)}) is not assignable to its declaration in ${WORKER_DTS_REL_PATH} (${checker.typeToString(dtsPropType)}).`,
      });
    }
  }

  for (const exportName of jsValueProps.keys()) {
    if (!dtsValueProps.has(exportName)) {
      issues.push({
        file: WORKER_JS_REL_PATH,
        message: `Export "${exportName}" is exported by ${WORKER_JS_REL_PATH} but not declared in ${WORKER_DTS_REL_PATH}.`,
      });
    }
  }

  return issues;
}

function formatIssues(
  cwd: string,
  issues: readonly DeclarationIssue[],
  pretty: boolean,
): string {
  if (issues.length === 0) return '';

  const formatHost = createFormatHost(cwd);
  const tsDiagnostics: ts.Diagnostic[] = [];
  const customLines: string[] = [];

  for (const issue of issues) {
    if (issue.diagnostic) {
      tsDiagnostics.push(issue.diagnostic);
    } else {
      customLines.push(`${issue.file}: error: ${issue.message}`);
    }
  }

  const chunks: string[] = [];
  if (tsDiagnostics.length > 0) {
    const formattedTs = pretty
      ? ts.formatDiagnosticsWithColorAndContext(tsDiagnostics, formatHost)
      : ts.formatDiagnostics(tsDiagnostics, formatHost);
    chunks.push(formattedTs.trimEnd());
  }

  if (customLines.length > 0) {
    chunks.push(customLines.join('\n'));
  }

  return `${chunks.join('\n')}\n`;
}

export function checkDeclarations(
  options: CheckDeclarationsOptions = {},
): CheckDeclarationsResult {
  const cwd = path.resolve(options.cwd ?? DEFAULT_REPO_ROOT);
  const pretty = options.pretty ?? Boolean(process.stdout.isTTY);
  const overrides = normalizeOverrides(cwd, options.fileOverrides);
  const cache =
    options.sourceFileCache ?? new Map<string, ts.SourceFile | undefined>();

  const discoveredByDir = discoverRepositoryDeclarationFiles(
    cwd,
    options.fileOverrides,
  );
  const allDeclarationFiles: string[] = [];
  const issues: DeclarationIssue[] = [];

  for (const scope of DECLARATION_SCOPES) {
    const scopeDtsFiles = discoveredByDir[scope.directory] ?? [];
    for (const dtsAbsPath of scopeDtsFiles) {
      allDeclarationFiles.push(toRelPath(cwd, dtsAbsPath));
    }

    const isWorkerScope = scope.directory === 'reddit-proxy';
    if (!isWorkerScope && scopeDtsFiles.length === 0) {
      continue;
    }

    const { options: compilerOptions, diagnostics: configDiagnostics } =
      parseScopedTsconfig(cwd, scope.tsconfigRelPath, overrides);

    for (const diagnostic of configDiagnostics) {
      issues.push(diagnosticToIssue(cwd, diagnostic, scope.tsconfigRelPath));
    }
    if (configDiagnostics.length > 0) {
      continue;
    }

    const workerJsAbsPath = toPosixPath(path.join(cwd, WORKER_JS_REL_PATH));
    const workerDtsAbsPath = toPosixPath(path.join(cwd, WORKER_DTS_REL_PATH));

    const rootNames = isWorkerScope
      ? Array.from(new Set([workerJsAbsPath, ...scopeDtsFiles]))
      : scopeDtsFiles;

    const host = createScopedCompilerHost(compilerOptions, overrides, cache);
    const program = ts.createProgram({
      rootNames,
      options: compilerOptions,
      host,
    });

    for (const dtsAbsPath of scopeDtsFiles) {
      const sourceFile = program.getSourceFile(dtsAbsPath);
      if (!sourceFile) {
        issues.push({
          file: toRelPath(cwd, dtsAbsPath),
          message: `Could not load declaration file "${toRelPath(cwd, dtsAbsPath)}".`,
        });
        continue;
      }

      if (!isRepositoryDeclarationSourceFile(cwd, sourceFile)) {
        continue;
      }

      const fileDiagnostics = [
        ...program.getSyntacticDiagnostics(sourceFile),
        ...program.getSemanticDiagnostics(sourceFile),
      ];

      for (const diagnostic of fileDiagnostics) {
        if (
          diagnostic.file &&
          !isRepositoryDeclarationSourceFile(cwd, diagnostic.file)
        ) {
          continue;
        }
        issues.push(
          diagnosticToIssue(cwd, diagnostic, toRelPath(cwd, dtsAbsPath)),
        );
      }
    }

    if (isWorkerScope) {
      issues.push(
        ...checkWorkerExportParity(
          cwd,
          program,
          workerJsAbsPath,
          workerDtsAbsPath,
        ),
      );
    }
  }

  return {
    ok: issues.length === 0,
    declarationFiles: allDeclarationFiles.sort(),
    issues,
    formattedOutput: formatIssues(cwd, issues, pretty),
  };
}

function shouldIgnoreWatchEvent(cwd: string, changedPath: string): boolean {
  const rel = toPosixPath(path.relative(cwd, path.resolve(cwd, changedPath)));
  if (!rel || rel === '.') return false;
  const segments = rel.split('/');
  return segments.some((segment) => IGNORED_DIRECTORY_NAMES.has(segment));
}

function invalidateRepositoryCacheEntries(
  cwd: string,
  cache: Map<string, ts.SourceFile | undefined>,
): void {
  const normalizedRoot = `${toPosixPath(cwd)}/`;
  for (const key of cache.keys()) {
    const filePart = key.split('::', 1)[0] ?? '';
    if (
      filePart.startsWith(normalizedRoot) &&
      !filePart.includes('/node_modules/')
    ) {
      cache.delete(key);
    }
  }
}

export function watchDeclarations(
  options: WatchDeclarationsOptions = {},
): Promise<number> {
  const cwd = path.resolve(options.cwd ?? DEFAULT_REPO_ROOT);
  const pretty = options.pretty ?? Boolean(process.stdout.isTTY);
  const preserveWatchOutput = options.preserveWatchOutput ?? true;
  const debounceMs = options.debounceMs ?? 100;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const signalSource = options.signalSource ?? process;
  const watchDirectoryFn = options.watchDirectory ?? ts.sys.watchDirectory;
  const watchFileFn = options.watchFile ?? ts.sys.watchFile;

  if (!watchDirectoryFn) {
    stderr.write(
      '[declarations] TypeScript host does not support watchDirectory.\n',
    );
    return Promise.resolve(1);
  }

  const sharedCache = new Map<string, ts.SourceFile | undefined>();
  const watchers: ts.FileWatcher[] = [];
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const runPass = (isRebuild: boolean) => {
    if (closed) return;
    if (isRebuild) {
      if (!preserveWatchOutput) {
        stdout.write('\x1Bc');
      }
      stdout.write(
        'File change detected. Starting incremental declaration check...\n',
      );
      invalidateRepositoryCacheEntries(cwd, sharedCache);
    } else {
      stdout.write('Starting declaration and worker export parity watch...\n');
    }

    const result = checkDeclarations({
      cwd,
      pretty,
      sourceFileCache: sharedCache,
    });

    if (result.formattedOutput) {
      stderr.write(result.formattedOutput);
    }

    const errorWord = result.issues.length === 1 ? 'error' : 'errors';
    stdout.write(
      `Found ${result.issues.length} ${errorWord}. Watching for file changes.\n`,
    );
    options.onCheckComplete?.(result);
  };

  const scheduleCheck = (changedPath: string) => {
    if (closed || shouldIgnoreWatchEvent(cwd, changedPath)) {
      return;
    }
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      runPass(true);
    }, debounceMs);
  };

  for (const scope of DECLARATION_SCOPES) {
    const scopeDirPath = path.join(cwd, scope.directory);
    if (existsSync(scopeDirPath)) {
      watchers.push(watchDirectoryFn(scopeDirPath, scheduleCheck, true));
    }
    const tsconfigPath = path.join(cwd, scope.tsconfigRelPath);
    if (watchFileFn && existsSync(tsconfigPath)) {
      watchers.push(watchFileFn(tsconfigPath, scheduleCheck));
    }
  }

  const svelteKitTypesDir = path.join(cwd, '.svelte-kit', 'types');
  if (existsSync(svelteKitTypesDir)) {
    watchers.push(
      watchDirectoryFn(
        svelteKitTypesDir,
        () => {
          if (closed) return;
          if (debounceTimer !== null) {
            clearTimeout(debounceTimer);
          }
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            sharedCache.clear();
            runPass(true);
          }, debounceMs);
        },
        true,
      ),
    );
  }

  runPass(false);

  return new Promise<number>((resolve) => {
    const keepAliveTimer = setInterval(() => {}, 60_000);

    const shutdown = () => {
      if (closed) return;
      closed = true;
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      clearInterval(keepAliveTimer);
      for (const watcher of watchers) {
        watcher.close();
      }
      signalSource.off('SIGINT', shutdown);
      signalSource.off('SIGTERM', shutdown);
      resolve(0);
    };

    signalSource.on('SIGINT', shutdown);
    signalSource.on('SIGTERM', shutdown);
  });
}

export function parseCheckDeclarationsCliArgs(argv: readonly string[]): {
  watch: boolean;
  preserveWatchOutput: boolean;
  pretty?: boolean;
} {
  let watch = false;
  let preserveWatchOutput = false;
  let pretty: boolean | undefined;

  for (const arg of argv) {
    if (arg === '--watch' || arg === '-w') {
      watch = true;
    } else if (arg === '--preserveWatchOutput') {
      preserveWatchOutput = true;
    } else if (arg === '--pretty') {
      pretty = true;
    } else if (arg === '--pretty=false' || arg === '--no-pretty') {
      pretty = false;
    }
  }

  return { watch, preserveWatchOutput, pretty };
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const cli = parseCheckDeclarationsCliArgs(process.argv.slice(2));
  if (cli.watch) {
    watchDeclarations({
      pretty: cli.pretty,
      preserveWatchOutput: cli.preserveWatchOutput,
    }).then(
      (code) => {
        process.exitCode = code;
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[declarations] ${message}\n`);
        process.exitCode = 1;
      },
    );
  } else {
    const result = checkDeclarations({ pretty: cli.pretty });
    if (!result.ok) {
      process.stderr.write(result.formattedOutput);
      process.exitCode = 1;
    }
  }
}
