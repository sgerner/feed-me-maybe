import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface WatchCommandSpec {
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
}

export interface CheckWatchPlan {
  readonly syncCommand: WatchCommandSpec;
  readonly watchers: readonly WatchCommandSpec[];
}

export interface SignalSource {
  on(
    event: NodeJS.Signals,
    listener: (signal: NodeJS.Signals) => void,
  ): unknown;
  off(
    event: NodeJS.Signals,
    listener: (signal: NodeJS.Signals) => void,
  ): unknown;
}

export interface CheckWatchOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: NodeJS.WritableStream;
  readonly stderr?: NodeJS.WritableStream;
  readonly signalSource?: SignalSource;
  readonly killTimeoutMs?: number;
  readonly color?: boolean;
  readonly syncCommand?: WatchCommandSpec;
  readonly watchers?: readonly WatchCommandSpec[];
}

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, '..');

export function resolvePackageBin(
  packageName: string,
  binName: string,
  resolveFromUrl = import.meta.url,
): string {
  const req = createRequire(resolveFromUrl);
  const pkgJsonPath = req.resolve(`${packageName}/package.json`);
  const pkgDir = path.dirname(pkgJsonPath);
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
    bin?: string | Record<string, string>;
  };

  const relBin =
    typeof pkg.bin === 'string'
      ? pkg.bin
      : typeof pkg.bin === 'object' && pkg.bin !== null
        ? pkg.bin[binName]
        : undefined;

  if (!relBin) {
    throw new Error(
      `Could not resolve binary "${binName}" from ${packageName}/package.json`,
    );
  }

  return path.resolve(pkgDir, relBin);
}

export function createDefaultCheckWatchPlan(options?: {
  color?: boolean;
  resolveFromUrl?: string;
}): CheckWatchPlan {
  const color = options?.color ?? Boolean(process.stdout.isTTY);
  const resolveFromUrl = options?.resolveFromUrl ?? import.meta.url;

  const svelteKitBin = resolvePackageBin(
    '@sveltejs/kit',
    'svelte-kit',
    resolveFromUrl,
  );
  const svelteCheckBin = resolvePackageBin(
    'svelte-check',
    'svelte-check',
    resolveFromUrl,
  );
  const tscBin = resolvePackageBin('typescript', 'tsc', resolveFromUrl);
  const checkDeclarationsScript = fileURLToPath(
    new URL('./check-declarations.ts', resolveFromUrl),
  );

  const svelteCheckColorArgs = color ? ['--color'] : [];
  const tscPrettyArgs = color ? ['--pretty'] : [];

  return {
    syncCommand: {
      label: 'sync',
      command: process.execPath,
      args: [svelteKitBin, 'sync'],
    },
    watchers: [
      {
        label: 'declarations',
        command: process.execPath,
        args: [
          checkDeclarationsScript,
          '--watch',
          '--preserveWatchOutput',
          ...tscPrettyArgs,
        ],
      },
      {
        label: 'tsconfig.json',
        command: process.execPath,
        args: [
          svelteCheckBin,
          '--tsconfig',
          './tsconfig.json',
          '--watch',
          '--preserveWatchOutput',
          ...svelteCheckColorArgs,
        ],
      },
      {
        label: 'tsconfig.sw.json',
        command: process.execPath,
        args: [
          tscBin,
          '-p',
          'tsconfig.sw.json',
          '--noEmit',
          '--watch',
          '--preserveWatchOutput',
          ...tscPrettyArgs,
        ],
      },
      {
        label: 'tsconfig.scripts.json',
        command: process.execPath,
        args: [
          tscBin,
          '-p',
          'tsconfig.scripts.json',
          '--noEmit',
          '--watch',
          '--preserveWatchOutput',
          ...tscPrettyArgs,
        ],
      },
      {
        label: 'tsconfig.worker.json',
        command: process.execPath,
        args: [
          tscBin,
          '-p',
          'tsconfig.worker.json',
          '--noEmit',
          '--watch',
          '--preserveWatchOutput',
          ...tscPrettyArgs,
        ],
      },
    ],
  };
}

function pipePrefixedLines(
  stream: NodeJS.ReadableStream | null,
  dest: NodeJS.WritableStream,
  label: string,
): Promise<void> {
  if (!stream) return Promise.resolve();

  return new Promise<void>((resolve) => {
    let buffer = '';
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (buffer.length > 0) {
        dest.write(`[${label}] ${buffer}\n`);
        buffer = '';
      }
      resolve();
    };

    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        dest.write(`[${label}] ${line}\n`);
      }
    });
    stream.once('end', finish);
    stream.once('close', finish);
    stream.once('error', finish);
  });
}

function isChildRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function terminateChildren(
  children: Iterable<ChildProcess>,
  killTimeoutMs: number,
): Promise<void> {
  const waiters: Array<Promise<void>> = [];

  for (const child of children) {
    if (!isChildRunning(child)) continue;

    waiters.push(
      new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          if (isChildRunning(child)) {
            child.kill('SIGKILL');
          }
        }, killTimeoutMs);
        killTimer.unref();

        const done = () => {
          clearTimeout(killTimer);
          resolve();
        };

        child.once('exit', done);
        child.once('error', done);

        try {
          child.kill('SIGTERM');
        } catch {
          done();
        }
      }),
    );
  }

  return Promise.all(waiters).then(() => undefined);
}

export async function runCheckWatch(
  options: CheckWatchOptions = {},
): Promise<number> {
  const cwd = options.cwd ?? DEFAULT_REPO_ROOT;
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const signalSource = options.signalSource ?? process;
  const killTimeoutMs = options.killTimeoutMs ?? 5_000;

  const defaultPlan =
    options.syncCommand && options.watchers
      ? null
      : createDefaultCheckWatchPlan({ color: options.color });
  const syncCommand = options.syncCommand ?? defaultPlan!.syncCommand;
  const watchers = options.watchers ?? defaultPlan!.watchers;

  const activeChildren = new Set<ChildProcess>();
  let shuttingDown = false;
  let signalStopPromise: Promise<void> | null = null;
  let resolveSignalStop: (() => void) | null = null;

  const signalExited = new Promise<void>((resolve) => {
    resolveSignalStop = resolve;
  });

  const onSignal = () => {
    if (!shuttingDown) {
      shuttingDown = true;
      signalStopPromise = terminateChildren(activeChildren, killTimeoutMs);
    }
    resolveSignalStop?.();
  };

  signalSource.on('SIGINT', onSignal);
  signalSource.on('SIGTERM', onSignal);

  try {
    if (shuttingDown) {
      await signalStopPromise;
      return 0;
    }

    const syncChild = spawn(syncCommand.command, [...syncCommand.args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChildren.add(syncChild);

    const syncIo = Promise.all([
      pipePrefixedLines(syncChild.stdout, stdout, syncCommand.label),
      pipePrefixedLines(syncChild.stderr, stderr, syncCommand.label),
    ]);

    const syncResult = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      error?: Error;
    }>((resolve) => {
      syncChild.once('error', (error) => {
        resolve({ code: 1, signal: null, error });
      });
      syncChild.once('exit', (code, signal) => {
        resolve({ code, signal });
      });
    });

    await syncIo;
    activeChildren.delete(syncChild);

    if (shuttingDown) {
      await signalStopPromise;
      return 0;
    }

    if (syncResult.error) {
      stderr.write(
        `[check:watch] Failed to run "${syncCommand.label}": ${syncResult.error.message}\n`,
      );
      return 1;
    }

    if (syncResult.code !== 0) {
      return syncResult.code ?? 1;
    }

    if (watchers.length === 0) {
      return 0;
    }

    const ioTasks: Array<Promise<void>> = [];

    const unexpectedExit = new Promise<number>((resolve) => {
      for (const target of watchers) {
        const child = spawn(target.command, [...target.args], {
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        activeChildren.add(child);

        ioTasks.push(
          pipePrefixedLines(child.stdout, stdout, target.label),
          pipePrefixedLines(child.stderr, stderr, target.label),
        );

        child.once('error', (error) => {
          if (shuttingDown) return;
          shuttingDown = true;
          stderr.write(
            `[check:watch] Watcher "${target.label}" failed to start: ${error.message}. Stopping remaining watchers...\n`,
          );
          void terminateChildren(activeChildren, killTimeoutMs).then(() => {
            resolve(1);
          });
        });

        child.once('exit', (code, signal) => {
          activeChildren.delete(child);
          if (shuttingDown) return;
          shuttingDown = true;
          const detail =
            signal !== null ? `signal ${signal}` : `code ${code ?? 0}`;
          stderr.write(
            `[check:watch] Watcher "${target.label}" exited unexpectedly (${detail}). Stopping remaining watchers...\n`,
          );
          const failureCode = code !== null && code !== 0 ? code : 1;
          void terminateChildren(activeChildren, killTimeoutMs).then(() => {
            resolve(failureCode);
          });
        });
      }
    });

    const exitCode = await Promise.race([
      unexpectedExit,
      signalExited.then(async () => {
        await signalStopPromise;
        return 0;
      }),
    ]);

    await terminateChildren(activeChildren, killTimeoutMs);
    await Promise.all(ioTasks);
    return exitCode;
  } finally {
    signalSource.off('SIGINT', onSignal);
    signalSource.off('SIGTERM', onSignal);
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  runCheckWatch().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[check:watch] ${message}\n`);
      process.exitCode = 1;
    },
  );
}
