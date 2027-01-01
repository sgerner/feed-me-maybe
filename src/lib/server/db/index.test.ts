import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { join, resolve } from 'node:path';
import { getDb } from './index';
import { initializeDatabase } from './migrate';
import { createTestDb, type TestDbHandle } from './test-db';

interface RecordedDockerExec {
  argv: string[];
  containerName: string;
  envFlags: string[];
  cmd: string;
  cmdArgs: string[];
}

function extractVerificationShellCommand(): string {
  const docPath = resolve(process.cwd(), 'docs/backup-restore.md');
  const doc = readFileSync(docPath, 'utf8');
  const section = doc.split('## Verifying a Backup')[1];
  const codeBlock = section?.match(/```bash\n([\s\S]*?)```/)?.[1];
  if (!codeBlock) {
    throw new Error(
      'Missing bash verification snippet in docs/backup-restore.md',
    );
  }
  return codeBlock;
}

function extractOnlineBackupShellScript(): string {
  const docPath = resolve(process.cwd(), 'docs/backup-restore.md');
  const doc = readFileSync(docPath, 'utf8');
  const section = doc.split('### Method 3: SQLite Online Backup')[1];
  const codeBlock = section?.match(/```sh\n([\s\S]*?)```/)?.[1];
  if (!codeBlock) {
    throw new Error(
      'Missing online backup sh snippet in docs/backup-restore.md',
    );
  }
  return codeBlock;
}

function extractSwarmBackupShellScript(): string {
  const docPath = resolve(process.cwd(), 'docs/backup-restore.md');
  const doc = readFileSync(docPath, 'utf8');
  const section = doc
    .split('### CapRover / Docker Swarm (Offline File Copy)')[1]
    ?.split('### Method 3: SQLite Online Backup')[0];
  const codeBlock = section?.match(/```bash\n([\s\S]*?)```/)?.[1];
  if (!codeBlock) {
    throw new Error(
      'Missing Swarm offline backup bash snippet in docs/backup-restore.md',
    );
  }
  return codeBlock;
}

function extractSwarmRestoreShellScript(): string {
  const docPath = resolve(process.cwd(), 'docs/backup-restore.md');
  const doc = readFileSync(docPath, 'utf8');
  const section = doc
    .split('### CapRover / Docker Swarm')[2]
    ?.split('### From Local Development')[0];
  const codeBlock = section?.match(/```bash\n([\s\S]*?)```/)?.[1];
  if (!codeBlock) {
    throw new Error(
      'Missing Swarm restore bash snippet in docs/backup-restore.md',
    );
  }
  return codeBlock;
}

function createDockerExecHarness(
  directory: string,
  liveContainerDbPath: string,
): {
  run: (
    backupDb?: string,
    options?: {
      containerAppSecret?: string | null;
      nodeImportModule?: string;
    },
  ) => string;
  readInvocations: () => RecordedDockerExec[];
} {
  const binDir = join(directory, 'mock-docker-bin');
  mkdirSync(binDir, { recursive: true });
  const logPath = join(directory, 'mock-docker-exec.jsonl');
  const shimMjsPath = join(binDir, 'docker-shim.mjs');
  const wrapperPath = join(binDir, 'docker');

  writeFileSync(
    shimMjsPath,
    `import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args[0] !== 'exec') {
  process.stderr.write('Unexpected docker subcommand: ' + (args[0] ?? '') + '\\n');
  process.exit(2);
}

// Simulate docker exec env isolation: host env vars (like BACKUP_DB) are NOT
// inherited inside the container unless passed explicitly via -e / --env.
// MOCK_CONTAINER_APP_SECRET models the container's own startup APP_SECRET
// (empty by default on password-only Docker Compose hosts).
const containerEnv = {
  PATH: process.env.PATH ?? '',
  HOME: process.env.HOME ?? '',
  ...(process.env.MOCK_CONTAINER_APP_SECRET !== undefined
    ? { APP_SECRET: process.env.MOCK_CONTAINER_APP_SECRET }
    : {}),
};
const envFlags = [];

function applyEnvSpec(spec) {
  envFlags.push(spec);
  const eq = spec.indexOf('=');
  if (eq === -1) {
    if (Object.hasOwn(process.env, spec)) {
      containerEnv[spec] = process.env[spec];
    }
  } else {
    containerEnv[spec.slice(0, eq)] = spec.slice(eq + 1);
  }
}

let i = 1;
while (i < args.length) {
  const arg = args[i];
  if (arg === '-e' || arg === '--env') {
    if (args[i + 1] === undefined) {
      process.stderr.write('Missing value for ' + arg + '\\n');
      process.exit(2);
    }
    applyEnvSpec(args[i + 1]);
    i += 2;
    continue;
  }
  if (arg.startsWith('--env=')) {
    applyEnvSpec(arg.slice('--env='.length));
    i += 1;
    continue;
  }
  if (arg.startsWith('-e') && arg.length > 2) {
    applyEnvSpec(arg.slice(2));
    i += 1;
    continue;
  }
  if (
    arg === '-i' ||
    arg === '-t' ||
    arg === '-it' ||
    arg === '-ti' ||
    arg === '--interactive' ||
    arg === '--tty'
  ) {
    i += 1;
    continue;
  }
  if (arg === '-u' || arg === '--user' || arg === '-w' || arg === '--workdir') {
    i += 2;
    continue;
  }
  break;
}

const containerName = args[i] ?? '';
const cmd = args[i + 1] ?? '';
const cmdArgs = args.slice(i + 2);

appendFileSync(
  process.env.MOCK_DOCKER_LOG,
  JSON.stringify({ argv: args, containerName, envFlags, cmd, cmdArgs }) + '\\n',
);

if (containerName !== 'feed-me-maybe' || !cmd) {
  process.stderr.write('Unexpected container or command: ' + containerName + '\\n');
  process.exit(2);
}

if (
  process.env.MOCK_CONTAINER_LIVE_DB &&
  containerEnv.BACKUP_DB === '/app/data/feed-me-maybe.db'
) {
  containerEnv.BACKUP_DB = process.env.MOCK_CONTAINER_LIVE_DB;
}

const spawnArgs =
  cmd === 'node' && process.env.MOCK_CONTAINER_NODE_IMPORT
    ? ['--import', process.env.MOCK_CONTAINER_NODE_IMPORT, ...cmdArgs]
    : cmdArgs;

const result = spawnSync(cmd, spawnArgs, {
  cwd: process.cwd(),
  env: containerEnv,
  stdio: 'inherit',
});
if (result.error) {
  throw result.error;
}
process.exit(result.status ?? 1);
`,
  );
  writeFileSync(
    wrapperPath,
    `#!/bin/sh\nexec "${process.execPath}" "${shimMjsPath}" "$@"\n`,
  );
  chmodSync(wrapperPath, 0o755);

  const verifyCmd = extractVerificationShellCommand();
  return {
    run(
      backupDb?: string,
      options?: {
        containerAppSecret?: string | null;
        nodeImportModule?: string;
      },
    ): string {
      const hostEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        MOCK_DOCKER_LOG: logPath,
        MOCK_CONTAINER_LIVE_DB: liveContainerDbPath,
      };
      delete hostEnv.APP_SECRET;
      if (options?.containerAppSecret === null) {
        delete hostEnv.MOCK_CONTAINER_APP_SECRET;
      } else {
        hostEnv.MOCK_CONTAINER_APP_SECRET = options?.containerAppSecret ?? '';
      }
      if (options?.nodeImportModule) {
        hostEnv.MOCK_CONTAINER_NODE_IMPORT = options.nodeImportModule;
      } else {
        delete hostEnv.MOCK_CONTAINER_NODE_IMPORT;
      }
      if (backupDb === undefined) {
        delete hostEnv.BACKUP_DB;
      } else {
        hostEnv.BACKUP_DB = backupDb;
      }
      return execFileSync('/bin/sh', ['-ec', verifyCmd], {
        cwd: process.cwd(),
        env: hostEnv,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    },
    readInvocations(): RecordedDockerExec[] {
      const raw = readFileSync(logPath, 'utf8').trim();
      return raw ? raw.split('\n').map((line) => JSON.parse(line)) : [];
    },
  };
}

function createOnlineBackupHarness(
  directory: string,
  liveContainerDbPath: string,
): {
  run: (
    backupDir: string,
    options?: { fixedTimestamp?: string; simulateHardlinkEperm?: boolean },
  ) => void;
  remoteTmpRoot: string;
} {
  const baseBinDir = join(directory, 'mock-online-backup-bin');
  const epermBinDir = join(directory, 'mock-online-eperm-bin');
  const remoteTmpRoot = join(directory, 'mock-container-tmp');
  mkdirSync(baseBinDir);
  mkdirSync(epermBinDir);
  mkdirSync(remoteTmpRoot);

  const scriptPath = join(directory, 'backup-feed-me-maybe.sh');
  writeFileSync(scriptPath, extractOnlineBackupShellScript(), 'utf8');
  chmodSync(scriptPath, 0o755);

  const dockerShimMjs = join(baseBinDir, 'online-docker-shim.mjs');
  writeFileSync(
    dockerShimMjs,
    `import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const sub = args[0];

if (sub === 'cp') {
  const srcSpec = args[1] ?? '';
  const dstPath = args[2] ?? '';
  const colon = srcSpec.indexOf(':');
  if (colon <= 0 || !dstPath) {
    process.stderr.write('Invalid docker cp args\\n');
    process.exit(2);
  }
  copyFileSync(srcSpec.slice(colon + 1), dstPath);
  process.exit(0);
}

if (sub !== 'exec') {
  process.stderr.write('Unexpected docker subcommand: ' + (sub ?? '') + '\\n');
  process.exit(2);
}

const containerEnv = {
  PATH: process.env.PATH ?? '',
  HOME: process.env.HOME ?? '',
};
let i = 1;
while (i < args.length) {
  const arg = args[i];
  if (arg === '-e' || arg === '--env') {
    const spec = args[i + 1] ?? '';
    const eq = spec.indexOf('=');
    if (eq !== -1) containerEnv[spec.slice(0, eq)] = spec.slice(eq + 1);
    i += 2;
    continue;
  }
  if (arg === '-i' || arg === '--interactive') {
    i += 1;
    continue;
  }
  break;
}

const containerName = args[i] ?? '';
const cmd = args[i + 1] ?? '';
const cmdArgs = args.slice(i + 2);
if (!containerName || !cmd) {
  process.stderr.write('Missing container or command\\n');
  process.exit(2);
}

if (cmd === 'mktemp' && cmdArgs[0] === '-d') {
  const created = mkdtempSync(join(process.env.MOCK_REMOTE_TMP_ROOT, 'feed-me-maybe-backup.'));
  process.stdout.write(created + '\\n');
  process.exit(0);
}

if (cmd === 'rm' && cmdArgs[0] === '-rf' && cmdArgs[1] === '--') {
  if (cmdArgs[2]) {
    rmSync(cmdArgs[2], { recursive: true, force: true });
  }
  process.exit(0);
}

if (cmd === 'node') {
  const stdinScript = readFileSync(0, 'utf8').replaceAll(
    '/app/data/feed-me-maybe.db',
    process.env.MOCK_CONTAINER_LIVE_DB,
  );
  const res = spawnSync(process.execPath, cmdArgs, {
    cwd: process.cwd(),
    env: containerEnv,
    input: stdinScript,
    encoding: 'utf8',
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (res.error) throw res.error;
  process.exit(res.status ?? 1);
}

process.stderr.write('Unsupported container command: ' + cmd + '\\n');
process.exit(2);
`,
  );

  const dockerWrapper = join(baseBinDir, 'docker');
  writeFileSync(
    dockerWrapper,
    `#!/bin/sh\nexec "${process.execPath}" "${dockerShimMjs}" "$@"\n`,
  );
  chmodSync(dockerWrapper, 0o755);

  const dateWrapper = join(baseBinDir, 'date');
  writeFileSync(
    dateWrapper,
    '#!/bin/sh\nif [ -n "${MOCK_FIXED_TIMESTAMP:-}" ]; then\n  printf "%s\\n" "$MOCK_FIXED_TIMESTAMP"\n  exit 0\nfi\nexec /bin/date "$@"\n',
  );
  chmodSync(dateWrapper, 0o755);

  const epermLnWrapper = join(epermBinDir, 'ln');
  writeFileSync(
    epermLnWrapper,
    '#!/bin/sh\necho "ln: failed to create hard link: Operation not permitted" >&2\nexit 1\n',
  );
  chmodSync(epermLnWrapper, 0o755);

  return {
    remoteTmpRoot,
    run(
      backupDir: string,
      options?: { fixedTimestamp?: string; simulateHardlinkEperm?: boolean },
    ): void {
      const pathEntries = [
        ...(options?.simulateHardlinkEperm ? [epermBinDir] : []),
        baseBinDir,
        process.env.PATH ?? '',
      ];
      const hostEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: pathEntries.join(':'),
        MOCK_CONTAINER_LIVE_DB: liveContainerDbPath,
        MOCK_REMOTE_TMP_ROOT: remoteTmpRoot,
      };
      if (options?.fixedTimestamp) {
        hostEnv.MOCK_FIXED_TIMESTAMP = options.fixedTimestamp;
      } else {
        delete hostEnv.MOCK_FIXED_TIMESTAMP;
      }
      execFileSync('/bin/sh', [scriptPath, backupDir], {
        cwd: process.cwd(),
        env: hostEnv,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    },
  };
}

interface SwarmMockMount {
  type: 'volume' | 'bind';
  name: string;
  source: string;
  destination: string;
  rw: boolean;
}

interface SwarmMockContainer {
  id: string;
  name: string;
  service: string | null;
  nodeId: string;
  status: 'running' | 'exited' | 'created';
  mounts: SwarmMockMount[];
}

interface SwarmMockState {
  nodeId: string;
  serviceName: string;
  replicas: number;
  mountType: 'volume' | 'bind';
  volumeName: string;
  dataDir: string;
  nextHelperSeq: number;
  containers: Record<string, SwarmMockContainer>;
  history: string[][];
  chownCalls: string[][];
}

function createSwarmDockerHarness(
  directory: string,
  options: {
    dataDir: string;
    initialReplicas?: number;
    taskMode?: 'running' | 'stopped' | 'none';
    mountType?: 'volume' | 'bind';
    volumeName?: string;
  },
): {
  runBackup: (runOptions?: {
    cwd?: string;
    shell?: '/bin/sh' | 'bash';
    failOn?: 'start' | 'exec';
  }) => { status: number; stdout: string; stderr: string };
  runRestore: (
    restoreSource: string,
    runOptions?: {
      cwd?: string;
      shell?: '/bin/sh' | 'bash';
      failOn?: 'start' | 'exec';
    },
  ) => { status: number; stdout: string; stderr: string };
  readState: () => SwarmMockState;
} {
  const binDir = join(directory, 'mock-swarm-bin');
  const unmountedDir = join(directory, 'mock-swarm-unmounted');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(unmountedDir, { recursive: true });

  const statePath = join(directory, 'mock-swarm-state.json');
  const backupScriptPath = join(directory, 'swarm-backup.sh');
  const restoreScriptPath = join(directory, 'swarm-restore.sh');
  writeFileSync(backupScriptPath, extractSwarmBackupShellScript(), 'utf8');
  writeFileSync(restoreScriptPath, extractSwarmRestoreShellScript(), 'utf8');
  chmodSync(backupScriptPath, 0o755);
  chmodSync(restoreScriptPath, 0o755);

  const nodeId = 'swarm-node-1';
  const serviceName = 'srv-captain--feed';
  const mountType = options.mountType ?? 'volume';
  const volumeName = options.volumeName ?? 'captain--feed-data';
  const taskMode = options.taskMode ?? 'running';
  const initialReplicas =
    options.initialReplicas ?? (taskMode === 'running' ? 1 : 0);

  const dataMount: SwarmMockMount = {
    type: mountType,
    name: mountType === 'volume' ? volumeName : '',
    source: options.dataDir,
    destination: '/app/data',
    rw: true,
  };

  const containers: Record<string, SwarmMockContainer> = {};
  if (taskMode === 'running' || taskMode === 'stopped') {
    containers['task-container-1'] = {
      id: 'task-container-1',
      name: `${serviceName}.1.abc123`,
      service: serviceName,
      nodeId,
      status: taskMode === 'running' ? 'running' : 'exited',
      mounts: [dataMount],
    };
  }

  const initialState: SwarmMockState = {
    nodeId,
    serviceName,
    replicas: initialReplicas,
    mountType,
    volumeName,
    dataDir: options.dataDir,
    nextHelperSeq: 1,
    containers,
    history: [],
    chownCalls: [],
  };
  writeFileSync(statePath, JSON.stringify(initialState, null, 2), 'utf8');

  const chownShimPath = join(binDir, 'chown');
  writeFileSync(
    chownShimPath,
    `#!/bin/sh
"${process.execPath}" -e '
  const fs = require("node:fs");
  const state = JSON.parse(fs.readFileSync(process.env.MOCK_SWARM_STATE, "utf8"));
  state.chownCalls.push(process.argv.slice(1));
  fs.writeFileSync(process.env.MOCK_SWARM_STATE, JSON.stringify(state, null, 2));
' -- "$@"
`,
    'utf8',
  );
  chmodSync(chownShimPath, 0o755);

  const dockerShimMjs = join(binDir, 'swarm-docker-shim.mjs');
  writeFileSync(
    dockerShimMjs,
    `import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const statePath = process.env.MOCK_SWARM_STATE;
const unmountedDir = process.env.MOCK_SWARM_UNMOUNTED;
const failOn = process.env.MOCK_SWARM_FAIL_ON || '';
const args = process.argv.slice(2);

function loadState() {
  return JSON.parse(readFileSync(statePath, 'utf8'));
}

function saveState(state) {
  writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
}

const state = loadState();
state.history.push(args);
saveState(state);

const sub = args[0];

if (sub === 'info') {
  process.stdout.write(state.nodeId + '\\n');
  process.exit(0);
}

if (sub === 'node') {
  if (args[1] === 'ls') {
    process.stdout.write(state.nodeId + '\\n');
    process.exit(0);
  }
  if (args[1] === 'inspect') {
    process.stdout.write('ready active true\\n');
    process.exit(0);
  }
}

if (sub === 'volume' && args[1] === 'inspect') {
  const name = args[args.length - 1];
  if (state.mountType === 'volume' && name === state.volumeName) {
    process.stdout.write(state.dataDir + '\\n');
    process.exit(0);
  }
  process.stderr.write('No such volume: ' + name + '\\n');
  process.exit(1);
}

if (sub === 'service') {
  if (args[1] === 'inspect') {
    const fmtIdx = args.indexOf('-f');
    const fmt = fmtIdx !== -1 ? args[fmtIdx + 1] : '';
    const svc = args[args.length - 1];
    if (svc !== state.serviceName) {
      process.stderr.write('No such service: ' + svc + '\\n');
      process.exit(1);
    }
    if (fmt.includes('.Replicas')) {
      process.stdout.write(String(state.replicas) + '\\n');
      process.exit(0);
    }
    if (fmt.includes('.Mounts')) {
      const src =
        state.mountType === 'volume' ? state.volumeName : state.dataDir;
      process.stdout.write(state.mountType + '|' + src + '|false\\n');
      process.exit(0);
    }
  }
  if (args[1] === 'scale') {
    const spec = args[2] ?? '';
    const eq = spec.indexOf('=');
    const svc = spec.slice(0, eq);
    const count = Number.parseInt(spec.slice(eq + 1), 10);
    if (svc !== state.serviceName || !Number.isInteger(count) || count < 0) {
      process.stderr.write('Invalid scale spec: ' + spec + '\\n');
      process.exit(1);
    }
    state.replicas = count;
    for (const c of Object.values(state.containers)) {
      if (c.service === svc) {
        c.status = count === 0 ? 'exited' : 'running';
      }
    }
    saveState(state);
    process.exit(0);
  }
}

if (sub === 'ps') {
  const includeAll = args.includes('-a') || args.includes('--all');
  let serviceFilter = null;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--filter' && args[i + 1]) {
      const f = args[i + 1];
      const prefix = 'label=com.docker.swarm.service.name=';
      if (f.startsWith(prefix)) {
        serviceFilter = f.slice(prefix.length);
      }
      i++;
    }
  }
  const matching = Object.values(state.containers).filter((c) => {
    if (serviceFilter && c.service !== serviceFilter) return false;
    if (!includeAll && c.status !== 'running') return false;
    return true;
  });
  for (const c of matching) {
    process.stdout.write(c.id + '\\n');
  }
  process.exit(0);
}

if (sub === 'inspect') {
  const fmtIdx = args.indexOf('-f');
  const fmt = fmtIdx !== -1 ? args[fmtIdx + 1] : '';
  const target = args[args.length - 1];
  const container = state.containers[target];
  if (!container) {
    process.stderr.write('No such container: ' + target + '\\n');
    process.exit(1);
  }
  if (fmt.includes('com.docker.swarm.node.id')) {
    process.stdout.write(container.nodeId + '\\n');
    process.exit(0);
  }
  if (fmt.includes('.Mounts')) {
    const m = container.mounts.find((entry) => entry.destination === '/app/data');
    if (m) {
      process.stdout.write(
        [m.type, m.name, m.source, String(m.rw)].join('|') + '\\n',
      );
    }
    process.exit(0);
  }
}

if (sub === 'create') {
  let name = '';
  const mounts = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--name') {
      name = args[++i] ?? '';
      continue;
    }
    if (arg === '--volumes-from') {
      const srcId = args[++i] ?? '';
      const srcContainer = state.containers[srcId];
      if (!srcContainer) {
        process.stderr.write('No such --volumes-from container: ' + srcId + '\\n');
        process.exit(1);
      }
      for (const m of srcContainer.mounts) {
        mounts.push({ ...m });
      }
      continue;
    }
    if (arg === '--mount') {
      const spec = args[++i] ?? '';
      const parts = Object.fromEntries(
        spec.split(',').map((kv) => {
          const idx = kv.indexOf('=');
          return [kv.slice(0, idx), kv.slice(idx + 1)];
        }),
      );
      if (parts.type === 'volume') {
        if (parts.source !== state.volumeName) {
          process.stderr.write('Unknown volume in --mount: ' + parts.source + '\\n');
          process.exit(1);
        }
        mounts.push({
          type: 'volume',
          name: parts.source,
          source: state.dataDir,
          destination: parts.target,
          rw: true,
        });
      } else if (parts.type === 'bind') {
        mounts.push({
          type: 'bind',
          name: '',
          source: parts.source,
          destination: parts.target,
          rw: true,
        });
      } else {
        process.stderr.write('Unsupported --mount type: ' + parts.type + '\\n');
        process.exit(1);
      }
      continue;
    }
    if (arg === '-v') {
      const spec = args[++i] ?? '';
      const segments = spec.split(':');
      const hostPath = segments[0] ?? '';
      const containerPath = segments[1] ?? '';
      const mode = segments[2] ?? 'rw';
      mounts.push({
        type: 'bind',
        name: '',
        source: hostPath,
        destination: containerPath,
        rw: mode !== 'ro',
      });
      continue;
    }
  }
  const helperId = 'helper-' + state.nextHelperSeq++;
  state.containers[helperId] = {
    id: helperId,
    name,
    service: null,
    nodeId: state.nodeId,
    status: 'created',
    mounts,
  };
  saveState(state);
  process.stdout.write(helperId + '\\n');
  process.exit(0);
}

if (sub === 'start') {
  const id = args[1] ?? '';
  const container = state.containers[id];
  if (!container) {
    process.stderr.write('No such container: ' + id + '\\n');
    process.exit(1);
  }
  if (failOn === 'start') {
    process.stderr.write('Injected docker start failure\\n');
    process.exit(1);
  }
  container.status = 'running';
  saveState(state);
  process.stdout.write(id + '\\n');
  process.exit(0);
}

if (sub === 'exec') {
  const id = args[1] ?? '';
  const container = state.containers[id];
  if (!container || container.status !== 'running') {
    process.stderr.write('Container not running: ' + id + '\\n');
    process.exit(1);
  }
  if (failOn === 'exec') {
    process.stderr.write('Injected docker exec failure\\n');
    process.exit(1);
  }
  const shCmd = args[2];
  const shFlags = args[3];
  const inlineScript = args[4] ?? '';
  if (shCmd !== 'sh' || shFlags !== '-ec') {
    process.stderr.write('Unexpected docker exec command: ' + args.slice(2).join(' ') + '\\n');
    process.exit(2);
  }
  const byDest = new Map(container.mounts.map((m) => [m.destination, m.source]));
  const pathMap = {
    '/app/data': byDest.get('/app/data') ?? join(unmountedDir, 'app-data'),
    '/backup.db': byDest.get('/backup.db') ?? join(unmountedDir, 'backup.db'),
    '/backup': byDest.get('/backup') ?? join(unmountedDir, 'backup'),
    '/source': byDest.get('/source') ?? join(unmountedDir, 'source'),
  };
  const rewritten = inlineScript.replace(
    /\\/app\\/data|\\/backup\\.db|\\/backup|\\/source/g,
    (match) => pathMap[match] ?? match,
  );
  const res = spawnSync('/bin/sh', ['-ec', rewritten], {
    cwd: process.cwd(),
    env: process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  if (res.error) throw res.error;
  process.exit(res.status ?? 1);
}

if (sub === 'rm') {
  const id = args[args.length - 1] ?? '';
  delete state.containers[id];
  saveState(state);
  process.stdout.write(id + '\\n');
  process.exit(0);
}

process.stderr.write('Unsupported docker args: ' + args.join(' ') + '\\n');
process.exit(2);
`,
    'utf8',
  );

  const dockerWrapper = join(binDir, 'docker');
  writeFileSync(
    dockerWrapper,
    `#!/bin/sh\nexec "${process.execPath}" "${dockerShimMjs}" "$@"\n`,
    'utf8',
  );
  chmodSync(dockerWrapper, 0o755);

  function execScript(
    scriptPath: string,
    scriptArgs: string[],
    runOptions?: {
      cwd?: string;
      shell?: '/bin/sh' | 'bash';
      failOn?: 'start' | 'exec';
    },
  ): { status: number; stdout: string; stderr: string } {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      MOCK_SWARM_STATE: statePath,
      MOCK_SWARM_UNMOUNTED: unmountedDir,
      MOCK_SWARM_FAIL_ON: runOptions?.failOn ?? '',
    };
    try {
      const stdout = execFileSync(
        runOptions?.shell ?? '/bin/sh',
        [scriptPath, ...scriptArgs],
        {
          cwd: runOptions?.cwd ?? directory,
          env,
          encoding: 'utf8',
          stdio: 'pipe',
        },
      );
      return { status: 0, stdout, stderr: '' };
    } catch (error) {
      const execErr = error as {
        status?: number;
        stdout?: string;
        stderr?: string;
      };
      return {
        status: execErr.status ?? 1,
        stdout: String(execErr.stdout ?? ''),
        stderr: String(execErr.stderr ?? ''),
      };
    }
  }

  return {
    runBackup(runOptions) {
      return execScript(backupScriptPath, [], runOptions);
    },
    runRestore(restoreSource, runOptions) {
      return execScript(restoreScriptPath, [restoreSource], runOptions);
    },
    readState() {
      return JSON.parse(readFileSync(statePath, 'utf8')) as SwarmMockState;
    },
  };
}

describe('Database initialization', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-db-index-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('should get database instance', () => {
    const db = getDb();
    expect(db).toBeDefined();
    expect(db.open).toBe(true);
  });

  it('should create tables on initialization', () => {
    initializeDatabase();

    const db = getDb();
    expect(db.pragma('table_info(articles)')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'external_url' }),
        expect.objectContaining({ name: 'comments_url' }),
        expect.objectContaining({ name: 'boosted' }),
      ]),
    );
    expect(db.pragma('table_info(feeds)')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'fetch_full_text' }),
        expect.objectContaining({ name: 'css_selector' }),
        expect.objectContaining({ name: 'remove_selector' }),
        expect.objectContaining({ name: 'poll_suspended_reason' }),
        expect.objectContaining({ name: 'last_http_status' }),
        expect.objectContaining({ name: 'redirected_from_url' }),
      ]),
    );

    // Verify sessions table exists
    const sessionsResult = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'",
      )
      .get();
    expect(sessionsResult).toBeDefined();
    expect((sessionsResult as { name: string }).name).toBe('sessions');

    // Verify app_settings table exists
    const settingsResult = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='app_settings'",
      )
      .get();
    expect(settingsResult).toBeDefined();
    expect((settingsResult as { name: string }).name).toBe('app_settings');
  });

  it('should store and retrieve app settings', async () => {
    const { getDb } = await import('./index');
    const db = getDb();

    // Insert a setting
    db.prepare(
      'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('test_key', 'test_value', Date.now());

    // Read it back
    const row = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get('test_key') as { value: string };

    expect(row).toBeDefined();
    expect(row.value).toBe('test_value');
  });

  it('preserves reader state in a live SQLite backup, resets WAL headers after staging cleanup, and verifies read-only FTS5 parity', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'feed-db-backup-'));
    const readonlyDir = join(directory, 'readonly-audit');
    mkdirSync(readonlyDir);
    try {
      const { getDb, registerDbFunctions } = await import('./index');
      const { initializeDatabase } = await import('./migrate');
      const db = getDb();
      const now = Date.now();
      db.prepare(
        'INSERT INTO feeds (id, title, url, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        'backup-feed',
        'Backup Dispatch',
        'https://example.com/rss',
        'Engineering',
        now,
        now,
      );
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, read, saved, fetched_at, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?)',
      ).run(
        'backup-article',
        'backup-feed',
        'https://example.com/story',
        now,
        now,
        now,
      );
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, author, summary, content, read, saved, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)',
      ).run(
        'backup-fts-article',
        'backup-feed',
        'https://example.com/fts-story',
        'Resilient Snapshot Verification',
        'Ada Lovelace',
        '<p>Summary with <strong>searchable</strong> markup.</p>',
        '<article><p>Full body text for quorumrestorecheck token.</p></article>',
        now,
        now,
        now,
      );

      const versions = db
        .prepare('SELECT version FROM schema_migrations ORDER BY version')
        .pluck()
        .all();
      const expectedVersions = [
        ...Array.from({ length: 19 }, (_, i) => i + 1),
        20,
        21,
        22,
        23,
        24,
        156,
        162,
        172,
        222,
        223,
        224,
        225,
        226,
        227,
        228,
        229,
        230,
        231,
        232,
        233,
        234,
        235,
        236,
        237,
        238,
        239,
        240,
        241,
        242,
        243,
        244,
        245,
        246,
        247,
        248,
        249,
        250,
        251,
        252,
        253,
        254,
        255,
        256,
        257,
        258,
        259,
        260,
        261,
        262,
        263,
        264,
        265,
        266,
        267,
        268,
        269,
        270,
        271,
        272,
        273,
      ];
      expect(versions).toEqual(expectedVersions);
      expect(db.pragma('table_info(articles)')).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'boosted' })]),
      );
      const articleIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'articles'",
        )
        .pluck()
        .all();
      expect(articleIndexes).toContain('idx_articles_feed_url_noguid');
      expect(articleIndexes).toContain('idx_articles_feed_url_lookup');
      expect(articleIndexes).toContain('idx_articles_visible_order');
      expect(articleIndexes).toContain('idx_articles_feed_visible_order');
      expect(articleIndexes).toContain('idx_articles_feed_hidden_order');
      expect(articleIndexes).toContain('idx_articles_url');
      expect(articleIndexes).toContain('idx_articles_normalized_title');
      expect(articleIndexes).toContain('idx_articles_read_order');
      expect(articleIndexes).toContain('idx_articles_search_counts');
      expect(articleIndexes).toContain('idx_articles_recovery_uncleared_order');
      expect(articleIndexes).toContain(
        'idx_articles_feed_recovery_uncleared_order',
      );
      expect(articleIndexes).toContain('idx_articles_state_watermark');
      expect(articleIndexes).not.toContain('idx_articles_feed_url');
      const stateHistoryIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'article_state_history'",
        )
        .pluck()
        .all();
      expect(stateHistoryIndexes).toContain(
        'idx_article_state_history_watermark',
      );
      const aiMetadataIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'article_ai_metadata'",
        )
        .pluck()
        .all();
      expect(aiMetadataIndexes).toContain(
        'idx_article_ai_metadata_status_recency',
      );
      const interactionIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'user_interactions'",
        )
        .pluck()
        .all();
      expect(interactionIndexes).toContain(
        'idx_user_interactions_visibility_active',
      );
      expect(interactionIndexes).toContain(
        'idx_user_interactions_visibility_manual',
      );
      expect(interactionIndexes).toContain(
        'idx_user_interactions_manual_watermark',
      );
      const jobIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs'",
        )
        .pluck()
        .all();
      expect(jobIndexes).toContain('idx_jobs_article_lookup');
      expect(jobIndexes).toContain('idx_jobs_active_delivery_lookup');
      expect(jobIndexes).toContain('idx_jobs_active_webhook_lookup');
      const webhookDeliveryIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'webhook_deliveries'",
        )
        .pluck()
        .all();
      expect(webhookDeliveryIndexes).toContain(
        'idx_webhook_deliveries_webhook_activity',
      );
      expect(webhookDeliveryIndexes).toContain(
        'idx_webhook_deliveries_webhook_status_updated',
      );
      const errorLogIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'app_error_logs'",
        )
        .pluck()
        .all();
      expect(errorLogIndexes).toContain('idx_app_error_logs_source_created');
      expect(db.pragma('table_info(article_score_history)')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'id' }),
          expect.objectContaining({ name: 'article_id' }),
          expect.objectContaining({ name: 'before_score' }),
          expect.objectContaining({ name: 'after_score' }),
          expect.objectContaining({ name: 'base_watermark' }),
          expect.objectContaining({ name: 'reason' }),
          expect.objectContaining({ name: 'trigger_article_id' }),
          expect.objectContaining({ name: 'created_at' }),
        ]),
      );
      const scoreHistoryIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'article_score_history'",
        )
        .pluck()
        .all();
      expect(scoreHistoryIndexes).toEqual(
        expect.arrayContaining([
          'idx_article_score_history_lookup',
          'idx_article_score_history_trigger_open',
          'idx_article_score_history_created_at',
        ]),
      );
      db.prepare('DELETE FROM schema_migrations WHERE version = 222').run();

      // Verify INSERT OR REPLACE and VACUUM keep article_search_map and article_search synchronized
      db.prepare(
        `INSERT OR REPLACE INTO articles
          (id, feed_id, url, title, read, saved, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?)`,
      ).run(
        'backup-article',
        'backup-feed',
        'https://example.com/story',
        'Replaced backup story keyword',
        now,
        now,
        now,
      );
      db.exec('VACUUM');
      expect(
        db
          .prepare(
            "SELECT article_id FROM article_search WHERE article_search MATCH 'Replaced'",
          )
          .pluck()
          .all(),
      ).toEqual(['backup-article']);
      initializeDatabase();
      expect(
        db
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual(versions);

      // Verify Migration 16 applies cleanly on databases upgrading from v15
      db.exec(`
        DELETE FROM schema_migrations WHERE version = 16;
        DROP INDEX IF EXISTS idx_articles_recovery_uncleared_order;
        DROP INDEX IF EXISTS idx_articles_feed_recovery_uncleared_order;
        DROP INDEX IF EXISTS idx_user_interactions_visibility_active;
        DROP INDEX IF EXISTS idx_user_interactions_visibility_manual;
      `);
      initializeDatabase();
      expect(
        db
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual(expectedVersions);
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_articles_recovery_uncleared_order', 'idx_articles_feed_recovery_uncleared_order', 'idx_user_interactions_visibility_active', 'idx_user_interactions_visibility_manual') ORDER BY name",
          )
          .pluck()
          .all(),
      ).toEqual([
        'idx_articles_feed_recovery_uncleared_order',
        'idx_articles_recovery_uncleared_order',
        'idx_user_interactions_visibility_active',
        'idx_user_interactions_visibility_manual',
      ]);

      // Verify migration 162 applies cleanly alongside v1..v23 and sibling migrations without disturbing existing versions
      db.prepare('DELETE FROM schema_migrations WHERE version = 162').run();
      initializeDatabase();
      expect(
        db
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
        21, 22, 23, 24, 156, 162, 172, 222, 223, 224, 225, 226, 227, 228, 229,
        230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243,
        244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257,
        258, 259, 260, 261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271,
        272, 273,
      ]);
      expect(db.pragma('table_info(feeds)')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'remove_selector' }),
        ]),
      );

      // Verify migration 24 recreates watermark indexes cleanly when upgrading
      db.exec(`
        DELETE FROM schema_migrations WHERE version = 24;
        DROP INDEX IF EXISTS idx_article_state_history_watermark;
        DROP INDEX IF EXISTS idx_user_interactions_manual_watermark;
        DROP INDEX IF EXISTS idx_articles_state_watermark;
      `);
      initializeDatabase();
      expect(
        db
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual(expectedVersions);
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_article_state_history_watermark', 'idx_user_interactions_manual_watermark', 'idx_articles_state_watermark') ORDER BY name",
          )
          .pluck()
          .all(),
      ).toEqual([
        'idx_article_state_history_watermark',
        'idx_articles_state_watermark',
        'idx_user_interactions_manual_watermark',
      ]);

      // Live DB stays in WAL mode with header bytes 2, 2.
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      expect([...readFileSync(testDb.dbPath).subarray(18, 20)]).toEqual([2, 2]);

      // Corrupt leftover staging files fail db.backup() until cleaned up.
      const stagingDir = join(directory, 'staging');
      mkdirSync(stagingDir);
      const stagedPath = join(stagingDir, 'feed-me-maybe.backup.db');
      writeFileSync(stagedPath, 'corrupt-leftover-staging-bytes');
      writeFileSync(`${stagedPath}-wal`, 'stale-wal-bytes');
      writeFileSync(`${stagedPath}-shm`, 'stale-shm-bytes');
      await expect(db.backup(stagedPath)).rejects.toThrow();

      for (const name of readdirSync(stagingDir)) {
        if (name.startsWith('feed-me-maybe.backup.db')) {
          rmSync(join(stagingDir, name), { force: true });
        }
      }

      await db.backup(stagedPath);
      expect([...readFileSync(stagedPath).subarray(18, 20)]).toEqual([2, 2]);
      const stagedDb = new Database(stagedPath);
      try {
        expect(stagedDb.pragma('journal_mode = DELETE', { simple: true })).toBe(
          'delete',
        );
      } finally {
        stagedDb.close();
      }
      expect([...readFileSync(stagedPath).subarray(18, 20)]).toEqual([1, 1]);
      expect(readdirSync(stagingDir)).toEqual(['feed-me-maybe.backup.db']);

      // Verify read-only access and FTS5 parity inside a 0555 directory.
      const readonlySnapshot = join(readonlyDir, 'backup.db');
      copyFileSync(stagedPath, readonlySnapshot);
      chmodSync(readonlyDir, 0o555);

      const restored = new Database(readonlySnapshot, { readonly: true });
      try {
        expect(restored.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(
          restored
            .prepare('SELECT read, saved FROM articles WHERE id = ?')
            .get('backup-article'),
        ).toEqual({
          read: 1,
          saved: 1,
        });
        const matchHits = restored
          .prepare(
            'SELECT COUNT(*) AS count FROM article_search JOIN article_search_map m ON m.fts_rowid = article_search.rowid JOIN articles a ON a.id = m.article_id JOIN feeds f ON f.id = a.feed_id WHERE article_search MATCH ?',
          )
          .get('"quorumrestorecheck"') as { count: number };
        expect(matchHits.count).toBe(1);
      } finally {
        restored.close();
      }
      expect(readdirSync(readonlyDir)).toEqual(['backup.db']);

      // Execute the unmodified docker exec verification snippet from
      // docs/backup-restore.md against an isolated docker exec shim (which drops
      // host env vars unless explicitly passed via -e / --env):
      // 1) default post-restore path (/app/data/feed-me-maybe.db),
      // 2) the healthy 0555 standalone snapshot,
      // 3) a snapshot missing an article_search row, and
      // 4) a snapshot with blank article_search text for a non-empty article.
      const dockerHarness = createDockerExecHarness(directory, testDb.dbPath);

      const defaultOut = dockerHarness.run();
      expect(defaultOut).toContain("integrity: 'ok'");
      expect(defaultOut).toContain('schemaVersion: 273');
      expect(defaultOut).toContain('schemaMigrationCount: 79');
      expect(defaultOut).toContain('savedArticles: 2');
      expect(dockerHarness.readInvocations().at(-1)).toMatchObject({
        containerName: 'feed-me-maybe',
        envFlags: ['BACKUP_DB=/app/data/feed-me-maybe.db'],
        cmd: 'node',
      });

      const healthyOut = dockerHarness.run(readonlySnapshot);
      expect(healthyOut).toContain("integrity: 'ok'");
      expect(healthyOut).toContain('schemaVersion: 273');
      expect(healthyOut).toContain('schemaMigrationCount: 79');
      expect(healthyOut).toContain('savedArticles: 2');
      expect(healthyOut).toContain(readonlySnapshot);
      expect(dockerHarness.readInvocations().at(-1)).toMatchObject({
        containerName: 'feed-me-maybe',
        envFlags: [`BACKUP_DB=${readonlySnapshot}`],
        cmd: 'node',
      });
      expect(readdirSync(readonlyDir)).toEqual(['backup.db']);

      const missingMigrationPath = join(directory, 'missing-migration.db');
      copyFileSync(stagedPath, missingMigrationPath);
      const missingMigrationDb = new Database(missingMigrationPath);
      try {
        missingMigrationDb
          .prepare('DELETE FROM schema_migrations WHERE version IN (156, 223)')
          .run();
      } finally {
        missingMigrationDb.close();
      }
      expect(() => dockerHarness.run(missingMigrationPath)).toThrow(
        /schema_migrations verification failed/,
      );

      const emptyMigrationsPath = join(directory, 'empty-migrations.db');
      copyFileSync(stagedPath, emptyMigrationsPath);
      const emptyMigrationsDb = new Database(emptyMigrationsPath);
      try {
        emptyMigrationsDb.prepare('DELETE FROM schema_migrations').run();
      } finally {
        emptyMigrationsDb.close();
      }
      expect(() => dockerHarness.run(emptyMigrationsPath)).toThrow(
        /schema_migrations verification failed/,
      );

      const missingFtsPath = join(directory, 'missing-fts.db');
      copyFileSync(stagedPath, missingFtsPath);
      const missingFtsDb = new Database(missingFtsPath);
      try {
        missingFtsDb
          .prepare('DELETE FROM article_search WHERE article_id = ?')
          .run('backup-fts-article');
      } finally {
        missingFtsDb.close();
      }
      expect(() => dockerHarness.run(missingFtsPath)).toThrow(
        /article_search row parity mismatch/,
      );
      expect(dockerHarness.readInvocations().at(-1)).toMatchObject({
        containerName: 'feed-me-maybe',
        envFlags: [`BACKUP_DB=${missingFtsPath}`],
        cmd: 'node',
      });

      const orphanMapPath = join(directory, 'orphan-map.db');
      copyFileSync(stagedPath, orphanMapPath);
      const orphanMapDb = new Database(orphanMapPath);
      try {
        orphanMapDb
          .prepare('DELETE FROM article_search_map WHERE article_id = ?')
          .run('backup-fts-article');
      } finally {
        orphanMapDb.close();
      }
      expect(() => dockerHarness.run(orphanMapPath)).toThrow(
        /article_search row parity mismatch/,
      );

      const blankFtsPath = join(directory, 'blank-fts.db');
      copyFileSync(stagedPath, blankFtsPath);
      const blankFtsDb = new Database(blankFtsPath);
      try {
        registerDbFunctions(blankFtsDb);
        const row = blankFtsDb
          .prepare(
            'SELECT fts_rowid AS rowid FROM article_search_map WHERE article_id = ?',
          )
          .get('backup-fts-article') as { rowid: number };
        blankFtsDb
          .prepare('DELETE FROM article_search WHERE rowid = ?')
          .run(row.rowid);
        blankFtsDb
          .prepare(
            "INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category) VALUES (?, ?, '', '', '', '', 'Backup Dispatch', 'Engineering')",
          )
          .run(row.rowid, 'backup-fts-article');
      } finally {
        blankFtsDb.close();
      }
      expect(() => dockerHarness.run(blankFtsPath)).toThrow(
        /article_search contains blank text/,
      );
      expect(dockerHarness.readInvocations().at(-1)).toMatchObject({
        containerName: 'feed-me-maybe',
        envFlags: [`BACKUP_DB=${blankFtsPath}`],
        cmd: 'node',
      });

      // 5) Snapshot with numeric entities, quoted '>' inside HTML attributes,
      //    named entities, markup-only title, and orphaned articles passes in a 0555 dir.
      const edgeDir = join(directory, 'readonly-edge-snapshot');
      mkdirSync(edgeDir);
      const edgeSnapshotPath = join(edgeDir, 'edge-backup.db');
      copyFileSync(stagedPath, edgeSnapshotPath);
      const edgeDb = new Database(edgeSnapshotPath);
      try {
        registerDbFunctions(edgeDb);
        edgeDb.pragma('recursive_triggers = ON');
        edgeDb
          .prepare(
            `INSERT INTO articles
              (id, feed_id, url, title, author, summary, content, read, saved, fetched_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
          )
          .run(
            'backup-entities-quoted-gt',
            'backup-feed',
            'https://example.com/entities-gt',
            '<span title="a > b" data-expr=\'x > y\'>Quoted &ldquo;Bracket&rdquo; &mdash; &#8212; &#x1f680; &hellip;</span>',
            'Grace Hopper',
            '<div data-cmp="10 > 2">Summary &ndash; &#60;Vec&#62; &rsquo;ok&rsquo;</div>',
            '<article data-rule="left > right"><!-- comment --><script type="text/plain">const skip = 1;</script><p>Body &#x2014; &lsquo;clean&rsquo; text</p></article>',
            now,
            now,
            now,
          );
        edgeDb
          .prepare(
            `INSERT INTO articles
              (id, feed_id, url, title, author, summary, content, read, saved, fetched_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
          )
          .run(
            'backup-markup-only-title',
            'backup-feed',
            'https://example.com/markup-title',
            '<span class="empty-badge"><!-- empty --></span>',
            'Alan Turing',
            'Summary for markup-only headline.',
            '<p>Searchable body for markup-only headline.</p>',
            now,
            now,
            now,
          );
        edgeDb.pragma('foreign_keys = OFF');
        edgeDb
          .prepare(
            `INSERT INTO articles
              (id, feed_id, url, title, summary, content, read, saved, fetched_at, created_at, updated_at)
             VALUES ('orphan-no-feed', 'missing-feed-id', 'https://example.com/orphan', 'Orphan Headline', 'Orphan summary', 'Orphan body', 0, 0, ?, ?, ?)`,
          )
          .run(now, now, now);
        edgeDb.pragma('foreign_keys = ON');
        expect(edgeDb.pragma('journal_mode = DELETE', { simple: true })).toBe(
          'delete',
        );
      } finally {
        edgeDb.close();
      }
      chmodSync(edgeDir, 0o555);
      try {
        const edgeOut = dockerHarness.run(edgeSnapshotPath);
        expect(edgeOut).toContain("integrity: 'ok'");
        expect(edgeOut).toContain('articles: 5');
        expect(edgeOut).toContain('activeArticles: 4');
        expect(readdirSync(edgeDir)).toEqual(['edge-backup.db']);
      } finally {
        chmodSync(edgeDir, 0o755);
      }

      // 6) Snapshot with unstripped HTML in article_search.title fails stripped text validation.
      const unstrippedTitlePath = join(directory, 'unstripped-title-fts.db');
      copyFileSync(edgeSnapshotPath, unstrippedTitlePath);
      const unstrippedDb = new Database(unstrippedTitlePath);
      try {
        registerDbFunctions(unstrippedDb);
        const mapped = unstrippedDb
          .prepare(
            'SELECT fts_rowid AS rowid FROM article_search_map WHERE article_id = ?',
          )
          .get('backup-entities-quoted-gt') as { rowid: number };
        unstrippedDb
          .prepare('UPDATE article_search SET title = ? WHERE rowid = ?')
          .run('<b>Unstripped Headline</b>', mapped.rowid);
      } finally {
        unstrippedDb.close();
      }
      expect(() => dockerHarness.run(unstrippedTitlePath)).toThrow(
        /article_search stripped text mismatch/,
      );
      // 5) Verify read-only credential decryption checks across feed, webhook,
      // and AI provider secrets on a 0555 snapshot directory.
      const backupSecret = 'backup-verification-secret-key-32chars!!';
      const wrongSecret = 'mismatched-restore-secret-key-32chars!!';
      const prevAppSecret = process.env.APP_SECRET;
      const { encrypt } = await import('../ai/crypto');
      const { protectFeedSecret } = await import('../feed-auth');

      const makeCredentialSnapshot = (
        name: string,
        mutate?: (credDb: InstanceType<typeof Database>) => void,
      ) => {
        const snapDir = join(directory, `ro-${name}`);
        mkdirSync(snapDir);
        const workPath = join(directory, `work-${name}.db`);
        copyFileSync(stagedPath, workPath);
        const credDb = new Database(workPath);
        try {
          registerDbFunctions(credDb);
          process.env.APP_SECRET = backupSecret;
          const encryptedFeedPass = protectFeedSecret('feed-basic-pass');
          const encryptedFeedCookie = protectFeedSecret('sid=member-cookie');
          const webhookSig = encrypt('webhook-hmac-secret');
          const webhookHdrs = encrypt(
            JSON.stringify({ Authorization: 'Bearer hook-token' }),
          );
          const aiKey = encrypt('sk-live-provider-key');
          const nowTs = Date.now();

          credDb
            .prepare(
              'UPDATE feeds SET auth_username = ?, auth_password = ?, cookie_header = ? WHERE id = ?',
            )
            .run(
              'member-user',
              encryptedFeedPass,
              encryptedFeedCookie,
              'backup-feed',
            );
          credDb
            .prepare(
              `INSERT INTO webhooks (id, name, url, secret, preset, headers, events, enabled, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'json', ?, '["article.saved"]', 1, ?, ?)`,
            )
            .run(
              'backup-hook',
              'Backup Hook',
              'https://hooks.example.com/ingest',
              `v1:${webhookSig.nonce}:${webhookSig.encrypted}`,
              `v1:${webhookHdrs.nonce}:${webhookHdrs.encrypted}`,
              nowTs,
              nowTs,
            );
          credDb
            .prepare(
              `INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
               VALUES (?, 'openai', 'gpt-4o-mini', ?, ?, 1, ?, ?)`,
            )
            .run('backup-ai', aiKey.encrypted, aiKey.nonce, nowTs, nowTs);
          mutate?.(credDb);
          expect(credDb.pragma('journal_mode = DELETE', { simple: true })).toBe(
            'delete',
          );
        } finally {
          if (prevAppSecret === undefined) {
            delete process.env.APP_SECRET;
          } else {
            process.env.APP_SECRET = prevAppSecret;
          }
          credDb.close();
        }
        const roSnapPath = join(snapDir, 'backup.db');
        copyFileSync(workPath, roSnapPath);
        chmodSync(snapDir, 0o555);
        return { snapDir, roSnapPath };
      };

      const allValidSnap = makeCredentialSnapshot('all-valid');
      const feedOnlySnap = makeCredentialSnapshot('feed-only', (credDb) => {
        credDb.exec('DELETE FROM webhooks; DELETE FROM provider_configs;');
      });
      const webhookOnlySnap = makeCredentialSnapshot(
        'webhook-only',
        (credDb) => {
          credDb.exec(
            'UPDATE feeds SET auth_password = NULL, cookie_header = NULL; DELETE FROM provider_configs;',
          );
        },
      );
      const aiOnlySnap = makeCredentialSnapshot('ai-only', (credDb) => {
        credDb.exec(
          'UPDATE feeds SET auth_password = NULL, cookie_header = NULL; DELETE FROM webhooks;',
        );
      });
      const badFeedSnap = makeCredentialSnapshot('bad-feed', (credDb) => {
        process.env.APP_SECRET = wrongSecret;
        credDb
          .prepare('UPDATE feeds SET cookie_header = ? WHERE id = ?')
          .run(protectFeedSecret('sid=wrong-key-cookie'), 'backup-feed');
      });
      const badWebhookSnap = makeCredentialSnapshot('bad-webhook', (credDb) => {
        process.env.APP_SECRET = wrongSecret;
        const badHook = encrypt('wrong-key-webhook-secret');
        credDb
          .prepare('UPDATE webhooks SET secret = ? WHERE id = ?')
          .run(`v1:${badHook.nonce}:${badHook.encrypted}`, 'backup-hook');
      });
      const badAiSnap = makeCredentialSnapshot('bad-ai', (credDb) => {
        process.env.APP_SECRET = wrongSecret;
        const badAi = encrypt('sk-wrong-key');
        credDb
          .prepare(
            'UPDATE provider_configs SET api_key_encrypted = ?, api_key_nonce = ? WHERE id = ?',
          )
          .run(badAi.encrypted, badAi.nonce, 'backup-ai');
      });

      try {
        // 0-secret snapshot passes when APP_SECRET is unset or empty.
        const unsetSecretOut = dockerHarness.run(readonlySnapshot, {
          containerAppSecret: null,
        });
        expect(unsetSecretOut).toContain("integrity: 'ok'");
        expect(unsetSecretOut).toContain(
          'verifiedSecrets: { feeds: 0, webhooks: 0, aiProviders: 0 }',
        );

        const validCredOut = dockerHarness.run(allValidSnap.roSnapPath, {
          containerAppSecret: backupSecret,
        });
        expect(validCredOut).toContain("integrity: 'ok'");
        expect(validCredOut).toContain('feeds: 2');
        expect(validCredOut).toContain('webhooks: 2');
        expect(validCredOut).toContain('aiProviders: 1');
        expect(readdirSync(allValidSnap.snapDir)).toEqual(['backup.db']);

        expect(() =>
          dockerHarness.run(allValidSnap.roSnapPath, {
            containerAppSecret: '',
          }),
        ).toThrow(/APP_SECRET must be set/);
        expect(readdirSync(allValidSnap.snapDir)).toEqual(['backup.db']);

        // Single-table ciphertexts in feeds, webhooks, or provider_configs each
        // fail when APP_SECRET is missing/short or wrong, and pass when valid.
        for (const singleTableCase of [
          {
            snap: feedOnlySnap,
            expectedCounts: 'feeds: 2, webhooks: 0, aiProviders: 0',
            expectedWrongError:
              /Credential decryption failed for feed:backup-feed:auth_password/,
          },
          {
            snap: webhookOnlySnap,
            expectedCounts: 'feeds: 0, webhooks: 2, aiProviders: 0',
            expectedWrongError:
              /Credential decryption failed for webhook:backup-hook:secret/,
          },
          {
            snap: aiOnlySnap,
            expectedCounts: 'feeds: 0, webhooks: 0, aiProviders: 1',
            expectedWrongError:
              /Credential decryption failed for provider_config:backup-ai:openai/,
          },
        ]) {
          expect(() =>
            dockerHarness.run(singleTableCase.snap.roSnapPath, {
              containerAppSecret: '',
            }),
          ).toThrow(/APP_SECRET must be set to at least 32 characters/);
          expect(() =>
            dockerHarness.run(singleTableCase.snap.roSnapPath, {
              containerAppSecret: 'too-short-secret',
            }),
          ).toThrow(/APP_SECRET must be set to at least 32 characters/);
          expect(() =>
            dockerHarness.run(singleTableCase.snap.roSnapPath, {
              containerAppSecret: wrongSecret,
            }),
          ).toThrow(singleTableCase.expectedWrongError);
          const singleValidOut = dockerHarness.run(
            singleTableCase.snap.roSnapPath,
            { containerAppSecret: backupSecret },
          );
          expect(singleValidOut).toContain(singleTableCase.expectedCounts);
          expect(readdirSync(singleTableCase.snap.snapDir)).toEqual([
            'backup.db',
          ]);
        }

        expect(() =>
          dockerHarness.run(badFeedSnap.roSnapPath, {
            containerAppSecret: backupSecret,
          }),
        ).toThrow(
          /Credential decryption failed for feed:backup-feed:cookie_header/,
        );
        expect(readdirSync(badFeedSnap.snapDir)).toEqual(['backup.db']);

        expect(() =>
          dockerHarness.run(badWebhookSnap.roSnapPath, {
            containerAppSecret: backupSecret,
          }),
        ).toThrow(
          /Credential decryption failed for webhook:backup-hook:secret/,
        );
        expect(readdirSync(badWebhookSnap.snapDir)).toEqual(['backup.db']);

        expect(() =>
          dockerHarness.run(badAiSnap.roSnapPath, {
            containerAppSecret: backupSecret,
          }),
        ).toThrow(
          /Credential decryption failed for provider_config:backup-ai:openai/,
        );
        expect(readdirSync(badAiSnap.snapDir)).toEqual(['backup.db']);
      } finally {
        for (const snap of [
          allValidSnap,
          feedOnlySnap,
          webhookOnlySnap,
          aiOnlySnap,
          badFeedSnap,
          badWebhookSnap,
          badAiSnap,
        ]) {
          chmodSync(snap.snapDir, 0o755);
        }
      }

      // 7) Decomposed Unicode (NFD combining marks \p{M}) in sampleToken extraction
      //    and BEGIN DEFERRED snapshot isolation across concurrent live WAL writes.
      const nfdWalDir = join(directory, 'live-nfd-wal');
      mkdirSync(nfdWalDir);
      const nfdWalDbPath = join(nfdWalDir, 'feed-me-maybe.db');
      copyFileSync(stagedPath, nfdWalDbPath);
      const nfdTitle =
        'Re\u0301sume\u0301 Cafe\u0301 Nai\u0308vete\u0301'.normalize('NFD');
      const nfdLiveDb = new Database(nfdWalDbPath);
      try {
        registerDbFunctions(nfdLiveDb);
        expect(nfdLiveDb.pragma('journal_mode = WAL', { simple: true })).toBe(
          'wal',
        );
        nfdLiveDb.exec('DELETE FROM articles;');
        nfdLiveDb
          .prepare(
            `INSERT INTO articles
              (id, feed_id, url, title, author, summary, content, read, saved, fetched_at, created_at, updated_at)
             VALUES (?, 'backup-feed', 'https://example.com/nfd-1', ?, ?, ?, ?, 0, 1, ?, ?, ?)`,
          )
          .run(
            'nfd-article-1',
            nfdTitle,
            'Zo\u0065\u0308',
            'Decomposed A\u030angstro\u0308m summary.',
            '<p>Co\u0308rdinated FTS5 verification check.</p>',
            now,
            now,
            now,
          );
      } finally {
        nfdLiveDb.close();
      }

      // Inject a deterministic concurrent WAL write mid-verification right after
      // counts.articles is read (before article_search_map / article_search /
      // activeArticles counts run). Without BEGIN DEFERRED, counts.articles=1
      // would disagree with article_search=2 and throw parity mismatch.
      const midVerifyWriterModule = join(
        directory,
        'mid-verify-wal-writer.mjs',
      );
      const repoPkgPath = resolve(process.cwd(), 'package.json');
      writeFileSync(
        midVerifyWriterModule,
        `import { createRequire } from 'node:module';

const require = createRequire(${JSON.stringify(repoPkgPath)});
const Database = require('better-sqlite3');
const origPrepare = Database.prototype.prepare;
let injected = false;
Database.prototype.prepare = function patchedPrepare(sql, ...rest) {
  const stmt = origPrepare.call(this, sql, ...rest);
  if (!injected && sql === 'SELECT COUNT(*) AS count FROM articles') {
    const origGet = stmt.get.bind(stmt);
    stmt.get = (...args) => {
      const row = origGet(...args);
      if (!injected) {
        injected = true;
        const writer = new Database(process.env.BACKUP_DB);
        // This fixture inserts a plain URL without query or external link.
        writer.function('canonical_story_url', { deterministic: true }, (url, external) => external || url);
        writer.function('strip_html', { deterministic: true }, (v) =>
          typeof v === 'string' ? v.replace(/<[^>]*>/g, ' ').replace(/\\s+/g, ' ').trim() : '',
        );
        try {
          const ts = Date.now();
          writer
            .prepare(
              "INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, fetched_at, created_at, updated_at) VALUES ('concurrent-wal-article', 'backup-feed', 'https://example.com/nfd-2', ?, 'Live poller summary', 'Live poller body', 0, 0, ?, ?, ?)",
            )
            .run('Cr\u0065\u0300me Bru\u0302le\u0301e'.normalize('NFD'), ts, ts, ts);
        } finally {
          writer.close();
        }
      }
      return row;
    };
  }
  return stmt;
};
`,
      );

      const nfdHarness = createDockerExecHarness(directory, nfdWalDbPath);
      const concurrentWalOut = nfdHarness.run(undefined, {
        containerAppSecret: '',
        nodeImportModule: midVerifyWriterModule,
      });
      expect(concurrentWalOut).toContain("integrity: 'ok'");
      expect(concurrentWalOut).toContain('articles: 1');
      expect(concurrentWalOut).toContain('activeArticles: 1');
      expect(concurrentWalOut).toContain("matchToken: 'Re\u0301sume\u0301'");
      expect(concurrentWalOut).toContain('matchCount: 1');

      // A subsequent verification run observes the committed concurrent WAL write.
      const postWalOut = nfdHarness.run(undefined, { containerAppSecret: '' });
      expect(postWalOut).toContain('articles: 2');
      expect(postWalOut).toContain('activeArticles: 2');
      expect(postWalOut).toContain("matchToken: 'Re\u0301sume\u0301'");
      expect(postWalOut).toContain('matchCount: 1');

      // 8) Execute the unmodified online backup script (docs/backup-restore.md:L70-L115)
      //    under same-second timestamp collisions and EPERM hard-link errors.
      const onlineHarness = createOnlineBackupHarness(directory, nfdWalDbPath);

      const sameSecondDir = join(directory, 'online-same-second');
      onlineHarness.run(sameSecondDir, { fixedTimestamp: '20261206-202500' });

      const appendLiveArticle = (id: string, title: string) => {
        const writer = new Database(nfdWalDbPath);
        try {
          registerDbFunctions(writer);
          const ts = Date.now();
          writer
            .prepare(
              `INSERT INTO articles
                (id, feed_id, url, title, summary, content, read, saved, fetched_at, created_at, updated_at)
               VALUES (?, 'backup-feed', ?, ?, 'Online backup summary', 'Online backup content', 0, 0, ?, ?, ?)`,
            )
            .run(id, `https://example.com/${id}`, title, ts, ts, ts);
        } finally {
          writer.close();
        }
      };

      appendLiveArticle('same-second-run-2', 'Second same-second snapshot row');
      onlineHarness.run(sameSecondDir, { fixedTimestamp: '20261206-202500' });

      expect(readdirSync(sameSecondDir).sort()).toEqual([
        'feed-me-maybe-20261206-202500-1.db',
        'feed-me-maybe-20261206-202500.db',
      ]);
      expect(readdirSync(onlineHarness.remoteTmpRoot)).toEqual([]);

      const firstSameSecPath = join(
        sameSecondDir,
        'feed-me-maybe-20261206-202500.db',
      );
      const secondSameSecPath = join(
        sameSecondDir,
        'feed-me-maybe-20261206-202500-1.db',
      );
      expect([...readFileSync(firstSameSecPath).subarray(18, 20)]).toEqual([
        1, 1,
      ]);
      expect([...readFileSync(secondSameSecPath).subarray(18, 20)]).toEqual([
        1, 1,
      ]);
      expect(nfdHarness.run(firstSameSecPath)).toContain('articles: 2');
      expect(nfdHarness.run(secondSameSecPath)).toContain('articles: 3');

      // Non-hardlink mount (EPERM on ln) + same-second collision preserves both
      // snapshots without clobbering existing backups or leaving staging files.
      const epermBackupDir = join(directory, 'online-eperm-mount');
      onlineHarness.run(epermBackupDir, {
        fixedTimestamp: '20261206-202501',
        simulateHardlinkEperm: true,
      });
      appendLiveArticle('eperm-run-2', 'Second EPERM mount snapshot row');
      onlineHarness.run(epermBackupDir, {
        fixedTimestamp: '20261206-202501',
        simulateHardlinkEperm: true,
      });

      expect(readdirSync(epermBackupDir).sort()).toEqual([
        'feed-me-maybe-20261206-202501-1.db',
        'feed-me-maybe-20261206-202501.db',
      ]);
      expect(readdirSync(onlineHarness.remoteTmpRoot)).toEqual([]);

      const firstEpermPath = join(
        epermBackupDir,
        'feed-me-maybe-20261206-202501.db',
      );
      const secondEpermPath = join(
        epermBackupDir,
        'feed-me-maybe-20261206-202501-1.db',
      );
      expect([...readFileSync(firstEpermPath).subarray(18, 20)]).toEqual([
        1, 1,
      ]);
      expect([...readFileSync(secondEpermPath).subarray(18, 20)]).toEqual([
        1, 1,
      ]);
      chmodSync(epermBackupDir, 0o555);
      try {
        expect(nfdHarness.run(firstEpermPath)).toContain('articles: 3');
        expect(nfdHarness.run(secondEpermPath)).toContain('articles: 4');
        expect(readdirSync(epermBackupDir).sort()).toEqual([
          'feed-me-maybe-20261206-202501-1.db',
          'feed-me-maybe-20261206-202501.db',
        ]);
      } finally {
        chmodSync(epermBackupDir, 0o755);
      }
    } finally {
      chmodSync(readonlyDir, 0o755);
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it('upgrades a populated production v13 database to migration 23 without touching credential/config policy and survives a second startup', async () => {
    const upgradeDir = mkdtempSync(join(tmpdir(), 'feed-db-v13-upgrade-'));
    const upgradeDbPath = join(upgradeDir, 'prod-v13.db');
    const previousDbUrl = process.env.DATABASE_URL;
    const { closeDb, getDb, registerDbFunctions } = await import('./index');
    const { initializeDatabase } = await import('./migrate');

    try {
      // Seed a baseline schema, then strip Migration 23 columns/triggers/indexes
      // to match the exact production Migration 13 database layout.
      closeDb();
      process.env.DATABASE_URL = upgradeDbPath;
      initializeDatabase();
      closeDb();

      const rawV13 = new Database(upgradeDbPath);
      try {
        registerDbFunctions(rawV13);
        rawV13.pragma('foreign_keys = OFF');
        rawV13.exec(`
          DROP TRIGGER IF EXISTS articles_normalized_title_after_insert;
          DROP TRIGGER IF EXISTS articles_normalized_title_after_update;
          DROP INDEX IF EXISTS idx_jobs_article_lookup;
          DROP INDEX IF EXISTS idx_articles_recovery_uncleared_order;
          DROP INDEX IF EXISTS idx_articles_feed_recovery_uncleared_order;
          DROP INDEX IF EXISTS idx_user_interactions_visibility_active;
          DROP INDEX IF EXISTS idx_user_interactions_visibility_manual;
          DROP INDEX IF EXISTS idx_articles_url;
          DROP INDEX IF EXISTS idx_articles_normalized_title;
          DROP INDEX IF EXISTS idx_article_ai_metadata_status_recency;
          ALTER TABLE articles DROP COLUMN comments_url;
          ALTER TABLE articles DROP COLUMN normalized_title;
          ALTER TABLE article_ai_metadata DROP COLUMN provider_id;
          ALTER TABLE article_ai_metadata DROP COLUMN model_id;
          ALTER TABLE article_ai_metadata DROP COLUMN custom_base_url;
          DROP TABLE IF EXISTS article_score_history;
          DELETE FROM schema_migrations WHERE version >= 14;
        `);
        rawV13.pragma('foreign_keys = ON');

        expect(
          rawV13
            .prepare('SELECT version FROM schema_migrations ORDER BY version')
            .pluck()
            .all(),
        ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);

        const now = Date.now();
        rawV13
          .prepare(
            'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
          )
          .run('v13-feed', 'https://example.com/v13.xml', 'V13 Feed', now, now);

        rawV13
          .prepare(
            `INSERT INTO provider_configs
             (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
             VALUES ('cfg-inactive', 'deepseek', 'deepseek-chat', 'enc', 'nonce', NULL, 0, ?, ?),
                    ('cfg-active', 'openrouter', 'anthropic/claude-3.5-haiku', 'enc', 'nonce', 'https://gateway.example/v1///', 1, ?, ?)`,
          )
          .run(now - 1000, now - 1000, now, now);

        const { recordPromptSnapshot, resetInMemoryPromptSnapshots } =
          await import('#lib/server/ai/prompt-snapshots.ts');
        const { normalizeArticlePromptInput, normalizeArticleRankingInput } =
          await import('#lib/server/ai/prompts.ts');

        const over239Title = `<h1>${'A'.repeat(255)}</h1>`;
        const insertV13Article = rawV13.prepare(
          `INSERT INTO articles
           (id, feed_id, guid, url, title, summary, content, saved, heuristic_score, jev_score, combined_score, fetched_at, created_at, updated_at)
           VALUES (?, 'v13-feed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        insertV13Article.run(
          'v13-html-title',
          'g-1',
          'https://www.reddit.com/r/systems/comments/v13post/breaking_systems/',
          '  <strong>Breaking &amp; Systems</strong>  ',
          'Summary 1',
          'Body 1',
          0,
          50,
          null,
          null,
          now,
          now,
          now,
        );
        insertV13Article.run(
          'v13-long-title',
          'g-2',
          'https://example.com/v13-2',
          over239Title,
          'Summary 2',
          'Body 2',
          0,
          50,
          null,
          null,
          now,
          now,
          now,
        );
        insertV13Article.run(
          'v13-failed-art',
          'g-3',
          'https://example.com/v13-3',
          'Failed Story',
          'Summary 3',
          'Body 3',
          0,
          50,
          null,
          null,
          now,
          now,
          now,
        );
        insertV13Article.run(
          'v13-angle-ready',
          'g-angle',
          'https://example.com/v13-angle',
          'Rust Vec&lt;String&gt; Guide',
          'Summary with Vec&lt;String&gt; and a &lt; b &amp;&amp; c &gt; d',
          '<p>Ownership rules for <code>Vec&lt;String&gt;</code> when len &gt; 0.</p>',
          1,
          76,
          0.85,
          80,
          now,
          now,
          now,
        );
        insertV13Article.run(
          'v13-wrapped-ready',
          'g-wrapped',
          'https://example.com/v13-wrapped',
          'Wrapped Analyzed Story',
          '&lt;p&gt;Entity wrapped teaser with &amp;lt;Pin&amp;gt;&lt;/p&gt;',
          '&lt;div&gt;&lt;p&gt;Entity wrapped body with &amp;lt;Pin&amp;gt; details&lt;/p&gt;&lt;/div&gt;',
          1,
          74,
          0.8,
          77,
          now,
          now,
          now,
        );

        rawV13
          .prepare(
            `INSERT INTO article_ai_metadata
             (id, article_id, summary, topics, ai_relevance_score, quality_score, novelty_score, analysis_status, analysis_error, processed_at, created_at)
             VALUES
               ('m-ready', 'v13-html-title', 'Existing ready summary', '[]', 0, 0, 0, 'ready', '', ?, ?),
               ('m-pending', 'v13-long-title', '', '[]', 0, 0, 0, 'pending', '', NULL, ?),
               ('m-failed', 'v13-failed-art', '', '[]', 0, 0, 0, 'failed', 'HTTP 429', ?, ?),
               ('m-angle-ready', 'v13-angle-ready', 'Preserved Rust generics AI summary', '["rust","memory"]', 0.9, 0.85, 0.7, 'ready', '', ?, ?),
               ('m-wrapped-ready', 'v13-wrapped-ready', 'Preserved unwrapped AI summary', '["systems"]', 0.88, 0.8, 0.65, 'ready', '', ?, ?)`,
          )
          .run(now, now, now, now, now, now, now, now, now);

        recordPromptSnapshot(
          rawV13,
          'v13-angle-ready',
          {
            metadataId: 'm-angle-ready',
            createdAt: now,
            revision: 1,
            promptInput: normalizeArticlePromptInput({
              title: 'Rust Vec&lt;String&gt; Guide',
              author: '',
              categories: '[]',
              summary:
                'Summary with Vec&lt;String&gt; and a &lt; b &amp;&amp; c &gt; d',
              content:
                '<p>Ownership rules for <code>Vec&lt;String&gt;</code> when len &gt; 0.</p>',
            }),
            rankingInput: normalizeArticleRankingInput({
              title: 'Rust Vec&lt;String&gt; Guide',
              author: '',
              categories: '[]',
              summary:
                'Summary with Vec&lt;String&gt; and a &lt; b &amp;&amp; c &gt; d',
              aiSummary: 'Preserved Rust generics AI summary',
              content:
                '<p>Ownership rules for <code>Vec&lt;String&gt;</code> when len &gt; 0.</p>',
            }),
            modelScope: {
              providerId: 'openrouter',
              modelId: 'anthropic/claude-3.5-haiku',
              customBaseUrl: 'https://gateway.example/v1',
            },
          },
          now,
        );
        recordPromptSnapshot(
          rawV13,
          'v13-wrapped-ready',
          {
            metadataId: 'm-wrapped-ready',
            createdAt: now,
            revision: 1,
            promptInput: normalizeArticlePromptInput({
              title: 'Wrapped Analyzed Story',
              author: '',
              categories: '[]',
              summary:
                '&lt;p&gt;Entity wrapped teaser with &amp;lt;Pin&amp;gt;&lt;/p&gt;',
              content:
                '&lt;div&gt;&lt;p&gt;Entity wrapped body with &amp;lt;Pin&amp;gt; details&lt;/p&gt;&lt;/div&gt;',
            }),
            rankingInput: normalizeArticleRankingInput({
              title: 'Wrapped Analyzed Story',
              author: '',
              categories: '[]',
              summary:
                '&lt;p&gt;Entity wrapped teaser with &amp;lt;Pin&amp;gt;&lt;/p&gt;',
              aiSummary: 'Preserved unwrapped AI summary',
              content:
                '&lt;div&gt;&lt;p&gt;Entity wrapped body with &amp;lt;Pin&amp;gt; details&lt;/p&gt;&lt;/div&gt;',
            }),
            modelScope: {
              providerId: 'openrouter',
              modelId: 'anthropic/claude-3.5-haiku',
              customBaseUrl: 'https://gateway.example/v1',
            },
          },
          now,
        );
        resetInMemoryPromptSnapshots();
      } finally {
        rawV13.close();
      }

      // Run startup upgrade from Migration 13 -> Migrations 14, 15, 16, and 23
      initializeDatabase();
      const upgraded = getDb();

      expect(
        upgraded
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
        21, 22, 23, 24, 156, 162, 172, 222, 223, 224, 225, 226, 227, 228, 229,
        230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243,
        244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257,
        258, 259, 260, 261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271,
        272, 273,
      ]);
      expect(upgraded.pragma('integrity_check', { simple: true })).toBe('ok');

      // Existing v13 titles and Reddit comments_url backfilled accurately
      expect(
        upgraded
          .prepare(
            'SELECT id, normalized_title, comments_url FROM articles ORDER BY id',
          )
          .all(),
      ).toEqual([
        {
          id: 'v13-angle-ready',
          normalized_title: 'rust vec<string> guide',
          comments_url: '',
        },
        {
          id: 'v13-failed-art',
          normalized_title: 'failed story',
          comments_url: '',
        },
        {
          id: 'v13-html-title',
          normalized_title: 'breaking & systems',
          comments_url:
            'https://www.reddit.com/r/systems/comments/v13post/breaking_systems/',
        },
        {
          id: 'v13-long-title',
          normalized_title: 'a'.repeat(239),
          comments_url: '',
        },
        {
          id: 'v13-wrapped-ready',
          normalized_title: 'wrapped analyzed story',
          comments_url: '',
        },
      ]);

      // Schema migration stays decoupled from credential/config policy: legacy rows keep neutral empty scope defaults
      // while completed AI summaries, topics, and scores are preserved on both unchanged angle-bracket and unwrapped articles.
      expect(
        upgraded
          .prepare(
            `SELECT article_id, analysis_status, summary, topics, provider_id, model_id, custom_base_url
             FROM article_ai_metadata
             ORDER BY article_id`,
          )
          .all(),
      ).toEqual([
        {
          article_id: 'v13-angle-ready',
          analysis_status: 'ready',
          summary: 'Preserved Rust generics AI summary',
          topics: '["rust","memory"]',
          provider_id: '',
          model_id: '',
          custom_base_url: '',
        },
        {
          article_id: 'v13-failed-art',
          analysis_status: 'failed',
          summary: '',
          topics: '[]',
          provider_id: '',
          model_id: '',
          custom_base_url: '',
        },
        {
          article_id: 'v13-html-title',
          analysis_status: 'ready',
          summary: 'Existing ready summary',
          topics: '[]',
          provider_id: '',
          model_id: '',
          custom_base_url: '',
        },
        {
          article_id: 'v13-long-title',
          analysis_status: 'pending',
          summary: '',
          topics: '[]',
          provider_id: '',
          model_id: '',
          custom_base_url: '',
        },
        {
          article_id: 'v13-wrapped-ready',
          analysis_status: 'ready',
          summary: 'Preserved unwrapped AI summary',
          topics: '["systems"]',
          provider_id: '',
          model_id: '',
          custom_base_url: '',
        },
      ]);

      expect(
        upgraded
          .prepare(
            `SELECT id, heuristic_score, jev_score, combined_score
             FROM articles
             WHERE id IN ('v13-angle-ready', 'v13-wrapped-ready')
             ORDER BY id`,
          )
          .all(),
      ).toEqual([
        {
          id: 'v13-angle-ready',
          heuristic_score: 76,
          jev_score: null,
          combined_score: 80,
        },
        {
          id: 'v13-wrapped-ready',
          heuristic_score: 74,
          jev_score: null,
          combined_score: 78,
        },
      ]);
      expect(
        upgraded
          .prepare(
            'SELECT article_id FROM ranking_refresh_queue ORDER BY article_id',
          )
          .pluck()
          .all(),
      ).toEqual([]);

      const {
        hashNormalizedRankingInput: hashRankAfter,
        hashPromptEquivalenceInput: hashPromptAfter,
        markTrackedReadyRowsWithChangedPromptsStale: markStaleAfter,
        readPersistedPromptSnapshotForRow: readSnapshotAfter,
      } = await import('#lib/server/ai/prompt-snapshots.ts');
      const { normalizeArticleRankingInput: normRankAfter } =
        await import('#lib/server/ai/prompts.ts');
      const unwrappedRow = upgraded
        .prepare('SELECT summary, content FROM articles WHERE id = ?')
        .get('v13-wrapped-ready') as { summary: string; content: string };
      expect(unwrappedRow.summary).toBe(
        '<p>Entity wrapped teaser with &lt;Pin&gt;</p>',
      );
      expect(unwrappedRow.content).toContain(
        '<p>Entity wrapped body with &lt;Pin&gt; details</p>',
      );
      const wrappedMetaCreatedAt = upgraded
        .prepare('SELECT created_at FROM article_ai_metadata WHERE id = ?')
        .pluck()
        .get('m-wrapped-ready') as number;
      expect(
        readSnapshotAfter(upgraded, 'v13-wrapped-ready', {
          metadataId: 'm-wrapped-ready',
          createdAt: wrappedMetaCreatedAt,
        }),
      ).toMatchObject({
        m: 'm-wrapped-ready',
        p: hashPromptAfter({
          title: 'Wrapped Analyzed Story',
          author: '',
          categories: '[]',
          summary: unwrappedRow.summary,
          content: unwrappedRow.content,
        }),
        k: hashRankAfter(
          normRankAfter({
            title: 'Wrapped Analyzed Story',
            author: '',
            categories: '[]',
            summary: unwrappedRow.summary,
            aiSummary: 'Preserved unwrapped AI summary',
            content: unwrappedRow.content,
          }),
        ),
      });
      expect(markStaleAfter(upgraded)).toBe(0);

      // Post-upgrade INSERT and UPDATE triggers maintain normalized_title
      const postNow = Date.now();
      upgraded
        .prepare(
          `INSERT INTO articles
           (id, feed_id, guid, url, title, fetched_at, created_at, updated_at)
           VALUES ('v23-inserted', 'v13-feed', 'g-4', 'https://example.com/v23-4', '<em>New &amp; Improved</em>', ?, ?, ?)`,
        )
        .run(postNow, postNow, postNow);
      expect(
        upgraded
          .prepare(
            "SELECT normalized_title FROM articles WHERE id = 'v23-inserted'",
          )
          .pluck()
          .get(),
      ).toBe('new & improved');

      upgraded
        .prepare("UPDATE articles SET title = ? WHERE id = 'v23-inserted'")
        .run('<h2>Updated Headline</h2>');
      expect(
        upgraded
          .prepare(
            "SELECT normalized_title FROM articles WHERE id = 'v23-inserted'",
          )
          .pluck()
          .get(),
      ).toBe('updated headline');

      // Second startup on upgraded schema is idempotent and preserves indexed query plans
      closeDb();
      initializeDatabase();
      const secondStartup = getDb();
      expect(
        secondStartup
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
        21, 22, 23, 24, 156, 162, 172, 222, 223, 224, 225, 226, 227, 228, 229,
        230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243,
        244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257,
        258, 259, 260, 261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271,
        272, 273,
      ]);
      expect(
        secondStartup
          .prepare(
            "SELECT normalized_title FROM articles WHERE id = 'v23-inserted'",
          )
          .pluck()
          .get(),
      ).toBe('updated headline');
    } finally {
      closeDb();
      if (previousDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = previousDbUrl;
      }
      initializeDatabase();
      rmSync(upgradeDir, { recursive: true, force: true });
    }
  });

  it('repairs post-v18 stranded AI summaries, cleans indexed HTML titles, and rebuilds personalized scores offline', async () => {
    const repairDir = mkdtempSync(join(tmpdir(), 'feed-db-post-v18-repair-'));
    const repairDbPath = join(repairDir, 'post-v18.db');
    const previousDbUrl = process.env.DATABASE_URL;
    const { closeDb, getDb, registerDbFunctions } = await import('./index');
    const { initializeDatabase, runPendingRankingRepair } =
      await import('./migrate');
    const { rebuildArticleHeuristicScores } =
      await import('#lib/server/preferences.ts');
    const { searchArticles } = await import('#lib/server/search.ts');
    const {
      markTrackedReadyRowsWithChangedPromptsStale,
      readPersistedPromptSnapshotForRow,
      recordPromptSnapshot,
      resetInMemoryPromptSnapshots,
    } = await import('#lib/server/ai/prompt-snapshots.ts');
    const { normalizeArticlePromptInput, normalizeArticleRankingInput } =
      await import('#lib/server/ai/prompts.ts');

    try {
      closeDb();
      process.env.DATABASE_URL = repairDbPath;
      initializeDatabase();
      closeDb();

      const now = Date.now();
      let ftsMapBeforeRepair: Array<{ article_id: string; fts_rowid: number }> =
        [];
      const rawPostV18 = new Database(repairDbPath);
      try {
        registerDbFunctions(rawPostV18);
        rawPostV18.pragma('recursive_triggers = ON');
        rawPostV18
          .prepare(
            'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
          )
          .run(
            'post-v18-feed',
            'https://example.com/post-v18.xml',
            'Systems Dispatch',
            'Engineering',
            now,
            now,
          );
        rawPostV18
          .prepare(
            `INSERT INTO user_preference_memory
              (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at)
             VALUES ('pref-rust', 'topic:rust', 'topic', 'positive', 1, 3.0, 4, ?, ?)`,
          )
          .run(now, now);

        // Simulate faulty Migration 18 state:
        // 1) FTS triggers without strip_html on title and unstripped HTML in article_search.title
        rawPostV18.exec(`
          DROP TRIGGER IF EXISTS articles_search_after_insert;
          CREATE TRIGGER articles_search_after_insert
          AFTER INSERT ON articles
          BEGIN
            INSERT INTO article_search_map(article_id) VALUES (NEW.id);
            INSERT INTO article_search(rowid, article_id, title, author, summary, content, feed_title, category)
            SELECT m.fts_rowid, NEW.id, COALESCE(NEW.title, ''), COALESCE(NEW.author, ''),
                   strip_html(COALESCE(NEW.summary, '')), strip_html(COALESCE(NEW.content, '')),
                   COALESCE(f.title, ''), COALESCE(f.category, '')
            FROM feeds f JOIN article_search_map m ON m.article_id = NEW.id
            WHERE f.id = NEW.feed_id;
          END;
        `);

        rawPostV18
          .prepare(
            `INSERT INTO articles
              (id, feed_id, guid, url, title, author, summary, content, saved, heuristic_score, combined_score, fetched_at, created_at, updated_at)
             VALUES
              ('stranded-saved-generics', 'post-v18-feed', 'g-s1', 'https://example.com/s1',
               '<span class="legacytitleattr" data-slot="banner">Rust &amp; Vec&lt;T&gt; Lifetimes</span>',
               'Graydon Hoare',
               'Ownership with Vec&lt;T&gt; when len &gt; 0',
               '<p>Deep dive into <code>Vec&lt;T&gt;</code> borrowing.</p>',
               1, 60, NULL, ?, ?, ?),
              ('stranded-unwrapped', 'post-v18-feed', 'g-s2', 'https://example.com/s2',
               '<em data-tag="italicdecoy">Async</em> Pinning Notes',
               'Niko Matsakis',
               'Unwrapped Pin summary',
               '<p>Unwrapped Pin &lt;T&gt; body after faulty migration 18.</p>',
               0, 50, NULL, ?, ?, ?)`,
          )
          .run(now, now, now, now, now, now);

        // 2) AI summaries already exist, but faulty v18 set analysis_status = 'pending' and processed_at = NULL
        rawPostV18
          .prepare(
            `INSERT INTO article_ai_metadata
              (id, article_id, summary, topics, ai_relevance_score, quality_score, novelty_score, analysis_status, analysis_error, processed_at, created_at)
             VALUES
              ('meta-s1', 'stranded-saved-generics', 'AI summary for Rust Vec<T> lifetimes', '["rust"]', 0.95, 0.9, 0.8, 'pending', '', NULL, ?),
              ('meta-s2', 'stranded-unwrapped', 'AI summary for Async Pinning', '["rust"]', 0.9, 0.85, 0.75, 'pending', '', NULL, ?)`,
          )
          .run(now - 5_000, now - 5_000);

        // Record stale pre-unwrap prompt hash on meta-s2 to verify snapshot refresh
        recordPromptSnapshot(
          rawPostV18,
          'stranded-unwrapped',
          {
            metadataId: 'meta-s2',
            createdAt: now - 5_000,
            revision: 1,
            promptInput: normalizeArticlePromptInput({
              title: '<em data-tag="italicdecoy">Async</em> Pinning Notes',
              author: 'Niko Matsakis',
              categories: '[]',
              summary: '&lt;p&gt;Unwrapped Pin summary&lt;/p&gt;',
              content:
                '&lt;p&gt;Unwrapped Pin &amp;lt;T&amp;gt; body after faulty migration 18.&lt;/p&gt;',
            }),
            rankingInput: normalizeArticleRankingInput({
              title: '<em data-tag="italicdecoy">Async</em> Pinning Notes',
              author: 'Niko Matsakis',
              categories: '[]',
              summary: '&lt;p&gt;Unwrapped Pin summary&lt;/p&gt;',
              aiSummary: 'AI summary for Async Pinning',
              content:
                '&lt;p&gt;Unwrapped Pin &amp;lt;T&amp;gt; body after faulty migration 18.&lt;/p&gt;',
            }),
          },
          now - 5_000,
        );
        rawPostV18
          .prepare(
            'INSERT INTO ranking_refresh_queue (article_id, requested_revision, heuristic_revision, not_before, created_at) VALUES (?, 1, NULL, ?, ?)',
          )
          .run('stranded-saved-generics', now, now);
        rawPostV18
          .prepare(
            "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ranking_rebuild_pending', 'false', ?)",
          )
          .run(now);

        ftsMapBeforeRepair = rawPostV18
          .prepare(
            'SELECT article_id, fts_rowid FROM article_search_map ORDER BY article_id',
          )
          .all() as Array<{ article_id: string; fts_rowid: number }>;
        resetInMemoryPromptSnapshots();
      } finally {
        rawPostV18.close();
      }

      // Boot sequence: initializeDatabase() + runPendingRankingRepair(rebuildArticleHeuristicScores)
      initializeDatabase();
      const rebuiltCount = runPendingRankingRepair(
        rebuildArticleHeuristicScores,
      );
      expect(rebuiltCount).toBe(2);

      const repaired = getDb();
      expect(
        repaired
          .prepare(
            'SELECT article_id, analysis_status, summary, processed_at IS NOT NULL AS has_processed_at FROM article_ai_metadata ORDER BY article_id',
          )
          .all(),
      ).toEqual([
        {
          article_id: 'stranded-saved-generics',
          analysis_status: 'ready',
          summary: 'AI summary for Rust Vec<T> lifetimes',
          has_processed_at: 1,
        },
        {
          article_id: 'stranded-unwrapped',
          analysis_status: 'ready',
          summary: 'AI summary for Async Pinning',
          has_processed_at: 1,
        },
      ]);

      // Personalized scores recalculated locally using restored AI topics & quality without external jobs
      const scoredRows = repaired
        .prepare(
          'SELECT id, heuristic_score, combined_score FROM articles ORDER BY id',
        )
        .all() as Array<{
        id: string;
        heuristic_score: number;
        combined_score: number | null;
      }>;
      expect(scoredRows[0]?.id).toBe('stranded-saved-generics');
      expect(scoredRows[0]?.heuristic_score).toBeGreaterThan(60);
      expect(scoredRows[0]?.combined_score).toBeGreaterThan(70);
      expect(scoredRows[1]?.id).toBe('stranded-unwrapped');
      expect(scoredRows[1]?.heuristic_score).toBeGreaterThan(50);
      expect(scoredRows[1]?.combined_score).toBeGreaterThan(65);

      expect(repaired.prepare('SELECT COUNT(*) FROM jobs').pluck().get()).toBe(
        0,
      );
      expect(
        repaired
          .prepare('SELECT COUNT(*) FROM ranking_refresh_queue')
          .pluck()
          .get(),
      ).toBe(0);
      expect(markTrackedReadyRowsWithChangedPromptsStale(repaired)).toBe(0);
      expect(
        readPersistedPromptSnapshotForRow(repaired, 'stranded-unwrapped', {
          metadataId: 'meta-s2',
          createdAt: now - 5_000,
        }),
      ).toBeTruthy();

      // HTML attributes and tags in titles are cleaned from article_search without disturbing fts_rowid
      expect(
        repaired
          .prepare(
            'SELECT article_id, fts_rowid FROM article_search_map ORDER BY article_id',
          )
          .all(),
      ).toEqual(ftsMapBeforeRepair);
      expect(
        searchArticles({ query: 'legacytitleattr', sort: 'relevance' })
          .articles,
      ).toHaveLength(0);
      expect(
        searchArticles({ query: 'italicdecoy', sort: 'relevance' }).articles,
      ).toHaveLength(0);
      const lifetimeHits = searchArticles({
        query: 'Lifetimes',
        sort: 'relevance',
      });
      expect(lifetimeHits.articles.map((a) => a.id)).toEqual([
        'stranded-saved-generics',
      ]);
      expect(lifetimeHits.articles[0]?.titleHighlight).toBe(
        'Rust &amp; Vec&lt;T&gt; <mark>Lifetimes</mark>',
      );

      // Second startup is a no-op and does not re-trigger ranking rebuild
      closeDb();
      resetInMemoryPromptSnapshots();
      initializeDatabase();
      expect(runPendingRankingRepair(rebuildArticleHeuristicScores)).toBe(0);
      expect(
        getDb()
          .prepare(
            'SELECT article_id, fts_rowid FROM article_search_map ORDER BY article_id',
          )
          .all(),
      ).toEqual(ftsMapBeforeRepair);
    } finally {
      closeDb();
      if (previousDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = previousDbUrl;
      }
      initializeDatabase();
      rmSync(repairDir, { recursive: true, force: true });
    }
  });

  it('upgrades a populated live v21 database to v23, survives a second startup, preserves #266 revision/snapshot evidence, and uses indexed query plans', async () => {
    const liveDir = mkdtempSync(join(tmpdir(), 'feed-db-live-v16-upgrade-'));
    const liveDbPath = join(liveDir, 'live-v16.db');
    const previousDbUrl = process.env.DATABASE_URL;
    const { closeDb, getDb, registerDbFunctions } = await import('./index');
    const { initializeDatabase } = await import('./migrate');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const {
      hashPromptEquivalenceInput,
      readPersistedPromptSnapshotForRow,
      resetInMemoryPromptSnapshots,
      serializePromptSnapshotModelScope,
    } = await import('#lib/server/ai/prompt-snapshots.ts');
    const { buildReusableAnalysisQuery, processArticle } =
      await import('#lib/server/ai/processor.ts');

    try {
      closeDb();
      process.env.DATABASE_URL = liveDbPath;
      initializeDatabase();
      closeDb();

      const rawV16 = new Database(liveDbPath);
      const longContent =
        'Detailed distributed database consensus analysis with benchmarks across multi-region deployments. '.repeat(
          3,
        );
      const now = Date.now();
      const promptHash0 = hashPromptEquivalenceInput({
        title: '  <h2>Live Headline 0 &amp; Report</h2> ',
        author: '',
        categories: '',
        summary: 'Summary',
        content: longContent,
      });
      const promptHash1 = hashPromptEquivalenceInput({
        title: '  <h2>Live Headline 1 &amp; Report</h2> ',
        author: '',
        categories: '',
        summary: 'Summary',
        content: longContent,
      });
      try {
        registerDbFunctions(rawV16);
        rawV16.pragma('foreign_keys = OFF');
        rawV16.exec(`
          DROP TRIGGER IF EXISTS articles_normalized_title_after_insert;
          DROP TRIGGER IF EXISTS articles_normalized_title_after_update;
          DROP INDEX IF EXISTS idx_articles_url;
          DROP INDEX IF EXISTS idx_articles_normalized_title;
          DROP INDEX IF EXISTS idx_article_ai_metadata_status_recency;
          DROP INDEX IF EXISTS idx_articles_visible_order;
          DROP INDEX IF EXISTS idx_articles_feed_visible_order;
          ALTER TABLE articles DROP COLUMN normalized_title;
          ALTER TABLE article_ai_metadata DROP COLUMN provider_id;
          ALTER TABLE article_ai_metadata DROP COLUMN model_id;
          ALTER TABLE article_ai_metadata DROP COLUMN custom_base_url;
          DROP TABLE IF EXISTS article_score_history;
          DELETE FROM schema_migrations WHERE version IN (22, 23, 24, 162, 224);
        `);
        rawV16.pragma('foreign_keys = ON');

        expect(
          rawV16
            .prepare('SELECT version FROM schema_migrations ORDER BY version')
            .pluck()
            .all(),
        ).toEqual([
          ...Array.from({ length: 21 }, (_, i) => i + 1),
          156,
          172,
          222,
          223,
          225,
          226,
          227,
          228,
          229,
          230,
          231,
          232,
          233,
          234,
          235,
          236,
          237,
          238,
          239,
          240,
          241,
          242,
          243,
          244,
          245,
          246,
          247,
          248,
          249,
          250,
          251,
          252,
          253,
          254,
          255,
          256,
          257,
          258,
          259,
          260,
          261,
          262,
          263,
          264,
          265,
          266,
          267,
          268,
          269,
          270,
          271,
          272,
          273,
        ]);

        const insFeed = rawV16.prepare(
          'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
        );
        for (let f = 1; f <= 5; f += 1) {
          insFeed.run(
            `live-feed-${f}`,
            `https://example.com/live-${f}.xml`,
            `Live Feed ${f}`,
            now,
            now,
          );
        }

        const encryptedCreds = encrypt(
          JSON.stringify({ apiKey: 'sk-live-upgrade-test' }),
        );
        rawV16
          .prepare(
            `INSERT INTO provider_configs
             (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
             VALUES ('cfg-live-openai', 'openai', 'gpt-4o-mini', ?, ?, NULL, 1, ?, ?)`,
          )
          .run(encryptedCreds.encrypted, encryptedCreds.nonce, now, now);

        rawV16
          .prepare(
            `INSERT INTO app_settings (key, value, updated_at)
             VALUES ('ai_enabled', 'true', ?),
                    ('ai_config_revision', '3', ?),
                    ('ai_prompt_snapshots', ?, ?)`,
          )
          .run(
            now,
            now,
            JSON.stringify({
              'live-art-0': {
                m: 'live-meta-0',
                c: now,
                r: 3,
                p: promptHash0,
                k: 'rank-hash-0',
                s: serializePromptSnapshotModelScope({
                  providerId: 'openai',
                  modelId: 'gpt-4o-mini',
                  customBaseUrl: '',
                }),
              },
              'live-art-1': {
                m: 'live-meta-1',
                c: now - 1000,
                r: 2,
                p: promptHash1,
                k: 'rank-hash-1',
                s: serializePromptSnapshotModelScope({
                  providerId: 'anthropic',
                  modelId: 'claude-3-5-sonnet',
                  customBaseUrl: '',
                }),
              },
            }),
            now,
          );

        const insArt = rawV16.prepare(
          `INSERT INTO articles
           (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'Summary', ?, ?, ?, ?)`,
        );
        const insMeta = rawV16.prepare(
          `INSERT INTO article_ai_metadata
           (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );

        rawV16.transaction(() => {
          for (let i = 0; i < 300; i += 1) {
            const ts = now - i * 1000;
            const failed = i % 30 === 0 && i > 0;
            insArt.run(
              `live-art-${i}`,
              `live-feed-${(i % 5) + 1}`,
              `g-${i}`,
              `https://live.example/post-${i}`,
              `  <h2>Live Headline ${i} &amp; Report</h2> `,
              longContent,
              ts,
              ts,
              ts,
            );
            insMeta.run(
              `live-meta-${i}`,
              `live-art-${i}`,
              failed ? '' : `Summary ${i}`,
              failed ? 'failed' : 'ready',
              failed ? 'HTTP 503' : '',
              ts,
              ts,
            );
          }
        })();
      } finally {
        rawV16.close();
      }

      // First startup upgrades v19 -> v24
      initializeDatabase();
      // Second startup verifies idempotency on upgraded database
      closeDb();
      resetInMemoryPromptSnapshots();
      initializeDatabase();
      const db = getDb();

      expect(
        db
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
        21, 22, 23, 24, 156, 162, 172, 222, 223, 224, 225, 226, 227, 228, 229,
        230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243,
        244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257,
        258, 259, 260, 261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271,
        272, 273,
      ]);
      expect(
        db
          .prepare(
            "SELECT normalized_title FROM articles WHERE id = 'live-art-0'",
          )
          .pluck()
          .get(),
      ).toBe('live headline 0 & report');
      expect(
        db
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'ai_config_revision'",
          )
          .pluck()
          .get(),
      ).toBe('3');
      expect(
        db
          .prepare(
            "SELECT provider_id, model_id, custom_base_url FROM article_ai_metadata WHERE id = 'live-meta-0'",
          )
          .get(),
      ).toEqual({
        provider_id: '',
        model_id: '',
        custom_base_url: '',
      });
      expect(
        readPersistedPromptSnapshotForRow(db, 'live-art-0', {
          metadataId: 'live-meta-0',
          createdAt: now,
        }),
      ).toMatchObject({
        m: 'live-meta-0',
        c: now,
        r: 3,
        p: promptHash0,
        s: 'openai\ngpt-4o-mini\n',
      });

      db.exec('ANALYZE');

      const activeScope = {
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        customBaseUrl: '',
      };

      const urlOnlyQuery = buildReusableAnalysisQuery(
        'probe-art',
        {
          url: 'https://live.example/post-5',
          title: 'Short',
          content: 'Short body',
        },
        activeScope,
      );
      const urlOnlyPlan = (
        db
          .prepare(`EXPLAIN QUERY PLAN ${urlOnlyQuery.sql}`)
          .all(...urlOnlyQuery.params) as Array<{ detail: string }>
      ).map((r) => r.detail);
      expect(
        urlOnlyPlan.some((d) =>
          d.includes('SEARCH a USING INDEX idx_articles_url'),
        ),
      ).toBe(true);
      expect(urlOnlyPlan.some((d) => d.startsWith('SCAN '))).toBe(false);

      const titleOnlyQuery = buildReusableAnalysisQuery(
        'probe-art',
        {
          url: '',
          title: 'Live Headline 5 & Report',
          content: longContent,
        },
        activeScope,
      );
      const titleOnlyPlan = (
        db
          .prepare(`EXPLAIN QUERY PLAN ${titleOnlyQuery.sql}`)
          .all(...titleOnlyQuery.params) as Array<{ detail: string }>
      ).map((r) => r.detail);
      expect(
        titleOnlyPlan.some((d) =>
          d.includes('SEARCH a USING INDEX idx_articles_normalized_title'),
        ),
      ).toBe(true);
      expect(titleOnlyPlan.some((d) => d.startsWith('SCAN '))).toBe(false);

      const unionQuery = buildReusableAnalysisQuery(
        'probe-art',
        {
          url: 'https://live.example/post-5',
          title: 'Live Headline 5 & Report',
          content: longContent,
        },
        activeScope,
      );
      const unionPlan = (
        db
          .prepare(`EXPLAIN QUERY PLAN ${unionQuery.sql}`)
          .all(...unionQuery.params) as Array<{ detail: string }>
      ).map((r) => r.detail);
      expect(
        unionPlan.some((d) =>
          d.includes('SEARCH a USING INDEX idx_articles_url'),
        ),
      ).toBe(true);
      expect(
        unionPlan.some((d) =>
          d.includes('SEARCH a USING INDEX idx_articles_normalized_title'),
        ),
      ).toBe(true);
      expect(unionPlan.some((d) => d.startsWith('SCAN '))).toBe(false);

      const statusCountsPlan = (
        db
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT analysis_status, COUNT(*) AS count
             FROM article_ai_metadata
             GROUP BY analysis_status`,
          )
          .all() as Array<{ detail: string }>
      ).map((r) => r.detail);
      expect(
        statusCountsPlan.some((d) =>
          d.includes(
            'USING COVERING INDEX idx_article_ai_metadata_status_recency',
          ),
        ),
      ).toBe(true);

      const failuresPlan = (
        db
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT am.article_id, a.title, f.title AS feed_title,
                    am.analysis_status, am.analysis_error, am.processed_at
             FROM article_ai_metadata am
             JOIN articles a ON a.id = am.article_id
             JOIN feeds f ON f.id = a.feed_id
             WHERE am.analysis_status IN ('failed', 'skipped')
               AND COALESCE(am.analysis_error, '') != ''
             ORDER BY COALESCE(am.processed_at, am.created_at) DESC
             LIMIT 12`,
          )
          .all() as Array<{ detail: string }>
      ).map((r) => r.detail);
      expect(
        failuresPlan.some((d) =>
          d.includes('idx_article_ai_metadata_status_recency'),
        ),
      ).toBe(true);
      expect(failuresPlan.some((d) => d.startsWith('SCAN '))).toBe(false);

      // End-to-end #266 + v23 integration on upgraded live DB:
      // 1. Syndicated mirror of pre-v23 #266-evidenced live-art-0 reuses cache with zero LLM calls and stamps v23 scope columns
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES ('live-art-0-mirror', 'live-feed-2', 'g-mirror-0', 'https://mirror.example/post-0', '<h1>Live Headline 0 &amp; Report</h1>', 'Summary', ?, ?, ?, ?)`,
      ).run(longContent, now + 500, now + 500, now + 500);

      const mirrorHit = await processArticle('live-art-0-mirror');
      expect(mirrorHit).toEqual({ cached: true });
      expect(
        db
          .prepare(
            "SELECT summary, provider_id, model_id, custom_base_url, analysis_status FROM article_ai_metadata WHERE article_id = 'live-art-0-mirror'",
          )
          .get(),
      ).toEqual({
        summary: 'Summary 0',
        provider_id: 'openai',
        model_id: 'gpt-4o-mini',
        custom_base_url: '',
        analysis_status: 'ready',
      });

      // 2. Self-reusing pre-v23 live-art-0 preserves summary and backfills v23 scope columns on live-meta-0
      const selfHit = await processArticle('live-art-0');
      expect(selfHit).toEqual({ cached: true });
      expect(
        db
          .prepare(
            "SELECT summary, provider_id, model_id, custom_base_url FROM article_ai_metadata WHERE id = 'live-meta-0'",
          )
          .get(),
      ).toEqual({
        summary: 'Summary 0',
        provider_id: 'openai',
        model_id: 'gpt-4o-mini',
        custom_base_url: '',
      });
    } finally {
      closeDb();
      if (previousDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = previousDbUrl;
      }
      initializeDatabase();
      rmSync(liveDir, { recursive: true, force: true });
    }
  });

  it('upgrades an existing v16 production database through the coordinated v17..v23 combined schema and survives a second startup', async () => {
    const combinedDir = mkdtempSync(join(tmpdir(), 'feed-db-combined-v23-'));
    const combinedDbPath = join(combinedDir, 'combined-v16-to-v23.db');
    const previousDbUrl = process.env.DATABASE_URL;
    const { closeDb, getDb, registerDbFunctions } = await import('./index');
    const { initializeDatabase } = await import('./migrate');

    try {
      // 1. Seed an authentic production v1..v16 database (including v14 idx_jobs_article_lookup,
      //    v15 comments_url, and v16 recovery visibility/uncleared indexes) with crawl evidence,
      //    entity-escaped HTML, preferences, boost interactions, and AI metadata.
      closeDb();
      process.env.DATABASE_URL = combinedDbPath;
      initializeDatabase();
      closeDb();

      const rawDb = new Database(combinedDbPath);
      let ftsMapAfterV18: Array<{ article_id: string; fts_rowid: number }> = [];
      try {
        registerDbFunctions(rawDb);
        rawDb.pragma('foreign_keys = OFF');
        rawDb.exec(`
          DROP TRIGGER IF EXISTS articles_normalized_title_after_insert;
          DROP TRIGGER IF EXISTS articles_normalized_title_after_update;
          DROP INDEX IF EXISTS idx_articles_url;
          DROP INDEX IF EXISTS idx_articles_normalized_title;
          DROP INDEX IF EXISTS idx_article_ai_metadata_status_recency;
          DROP INDEX IF EXISTS idx_articles_visible_order;
          DROP INDEX IF EXISTS idx_articles_feed_visible_order;
          ALTER TABLE articles DROP COLUMN normalized_title;
          ALTER TABLE article_ai_metadata DROP COLUMN provider_id;
          ALTER TABLE article_ai_metadata DROP COLUMN model_id;
          ALTER TABLE article_ai_metadata DROP COLUMN custom_base_url;
          DROP TABLE IF EXISTS article_score_history;
          DELETE FROM schema_migrations WHERE version IN (17, 18, 19, 22, 23, 24, 162, 224);
        `);
        rawDb.pragma('foreign_keys = ON');

        expect(
          rawDb
            .prepare('SELECT version FROM schema_migrations ORDER BY version')
            .pluck()
            .all(),
        ).toEqual([
          ...Array.from({ length: 16 }, (_, i) => i + 1),
          20,
          21,
          156,
          172,
          222,
          223,
          225,
          226,
          227,
          228,
          229,
          230,
          231,
          232,
          233,
          234,
          235,
          236,
          237,
          238,
          239,
          240,
          241,
          242,
          243,
          244,
          245,
          246,
          247,
          248,
          249,
          250,
          251,
          252,
          253,
          254,
          255,
          256,
          257,
          258,
          259,
          260,
          261,
          262,
          263,
          264,
          265,
          266,
          267,
          268,
          269,
          270,
          271,
          272,
          273,
        ]);

        const now = Date.now();
        const insertFeed = rawDb.prepare(
          'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
        );
        insertFeed.run(
          'comb-feed',
          'https://example.com/combined.xml',
          'Combined Dispatch',
          'Systems',
          now,
          now,
        );
        for (let f = 2; f <= 5; f += 1) {
          insertFeed.run(
            `comb-feed-${f}`,
            `https://example.com/combined-${f}.xml`,
            `Combined Dispatch ${f}`,
            'Systems',
            now,
            now,
          );
        }

        const insertArticle = rawDb.prepare(
          `INSERT INTO articles
           (id, feed_id, guid, url, comments_url, title, summary, content, read, thumbs_up, fetched_at, created_at, updated_at)
           VALUES (?, 'comb-feed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        insertArticle.run(
          'art-crawled',
          'g-crawled',
          'https://www.reddit.com/r/systems/comments/comb1/crawled/',
          'https://www.reddit.com/r/systems/comments/comb1/crawled/',
          '  <b>Crawled &amp; Upgraded</b>  ',
          'Short RSS teaser',
          '<article><p>Full upgraded body text from readability crawl.</p></article>',
          1,
          0,
          now,
          now,
          now,
        );
        insertArticle.run(
          'art-escaped',
          'g-escaped',
          'https://example.com/escaped',
          '',
          '&lt;em&gt;Escaped &amp;amp; Headline&lt;/em&gt;',
          '&lt;p&gt;Escaped summary&lt;/p&gt;',
          '&lt;article&gt;&lt;p&gt;Body with &lt;strong&gt;quorumcombinedfts&lt;/strong&gt; token.&lt;/p&gt;&lt;/article&gt;',
          0,
          1,
          now + 10,
          now + 10,
          now + 10,
        );
        insertArticle.run(
          'art-rss',
          'g-rss',
          'https://example.com/rss-only',
          '',
          'Plain RSS Headline',
          'RSS summary',
          '<p>Standard RSS content</p>',
          0,
          0,
          now + 20,
          now + 20,
          now + 20,
        );

        rawDb
          .prepare(
            `INSERT INTO jobs (id, type, status, payload, result, created_at, completed_at)
             VALUES
               ('job-crawl-ok', 'article_crawl', 'completed', '{"articleId":"art-crawled"}', '{"upgraded":1}', ?, ?),
               ('job-crawl-noop', 'article_crawl', 'completed', '{"articleId":"art-rss"}', '{"skipped":"already_full_text"}', ?, ?),
               ('job-ai-queued', 'ai_process', 'queued', '{"articleId":"art-rss"}', '{}', ?, NULL)`,
          )
          .run(now, now, now, now, now);

        rawDb
          .prepare(
            "INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES ('int-boost', 'art-escaped', 'boost', ?, '{}')",
          )
          .run(now);

        rawDb
          .prepare(
            `INSERT INTO user_preference_memory
             (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at)
             VALUES ('pref-1', 'compilers', 'topic', 'positive', 1.6, 4, ?, '', ?)`,
          )
          .run(now, now);

        rawDb
          .prepare(
            `INSERT INTO article_ai_metadata
             (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
             VALUES
               ('meta-crawled', 'art-crawled', 'Legacy summary', 'ready', '', ?, ?),
               ('meta-failed', 'art-rss', '', 'failed', 'HTTP 502', ?, ?)`,
          )
          .run(now, now, now, now);

        const insertPopMeta = rawDb.prepare(
          `INSERT INTO article_ai_metadata
           (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        rawDb.transaction(() => {
          for (let i = 0; i < 150; i += 1) {
            const ts = now - (i + 1) * 1000;
            const failed = i % 25 === 0 && i > 0;
            insertArticle.run(
              `comb-pop-${i}`,
              `g-comb-pop-${i}`,
              `https://example.com/combined-pop-${i}`,
              '',
              `<h3>Combined Series Story ${i} &amp; Notes</h3>`,
              'Populated summary',
              '<article><p>Populated combined upgrade body text exceeding one hundred characters for indexed cache lookup verification.</p></article>',
              i % 3 === 0 ? 1 : 0,
              0,
              ts,
              ts,
              ts,
            );
            insertPopMeta.run(
              `comb-meta-${i}`,
              `comb-pop-${i}`,
              failed ? '' : `Combined summary ${i}`,
              failed ? 'failed' : 'ready',
              failed ? 'HTTP 503' : '',
              ts,
              ts,
            );
          }
        })();

        rawDb
          .prepare("UPDATE articles SET thumbs_up = 1 WHERE id = 'art-escaped'")
          .run();
        rawDb
          .prepare('DELETE FROM schema_migrations WHERE version IN (20, 21)')
          .run();

        // 2. Apply coordinated v17..v21 (+ v222) migrations on top of live v16 with recursive_triggers = ON:
        //    - One body_origin backfill (v17) BEFORE pruning article_crawl evidence
        //    - One final FTS5 rebuild (v18) AFTER HTML normalization and article_search_map row-key setup
        //    - Remaining schema slots v19..v21 and v222
        rawDb.pragma('recursive_triggers = ON');
        const applyCoordinatedSlot = (
          version: number,
          name: string,
          sql: string,
        ) => {
          rawDb.transaction(() => {
            rawDb.exec(sql);
            rawDb
              .prepare(
                'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
              )
              .run(version, name, now + version);
          })();
        };

        applyCoordinatedSlot(
          17,
          'body_origin_backfill_and_crawl_evidence_prune',
          `
            UPDATE articles SET body_origin = 'rss';
            UPDATE articles
            SET body_origin = 'crawled'
            WHERE EXISTS (
              SELECT 1 FROM jobs j
              WHERE j.type = 'article_crawl'
                AND j.status = 'completed'
                AND json_extract(j.payload, '$.articleId') = articles.id
                AND json_extract(j.result, '$.upgraded') = 1
            );
            DELETE FROM jobs
            WHERE type = 'article_crawl' AND status = 'completed';
          `,
        );

        applyCoordinatedSlot(
          18,
          'normalize_escaped_html_and_decouple_fts_row_keys',
          `
            UPDATE articles
            SET title = REPLACE(REPLACE(REPLACE(title, '&lt;', '<'), '&gt;', '>'), '&amp;', '&'),
                summary = REPLACE(REPLACE(REPLACE(summary, '&lt;', '<'), '&gt;', '>'), '&amp;', '&'),
                content = REPLACE(REPLACE(REPLACE(content, '&lt;', '<'), '&gt;', '>'), '&amp;', '&')
            WHERE title LIKE '%&lt;%' OR summary LIKE '%&lt;%' OR content LIKE '%&lt;%';

            DROP TRIGGER IF EXISTS feeds_search_after_update;
            DROP TABLE IF EXISTS article_search_map;
            CREATE TABLE article_search_map (
              fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
              article_id TEXT NOT NULL UNIQUE REFERENCES articles(id) ON DELETE CASCADE
            );

            DROP TRIGGER IF EXISTS articles_search_after_insert;
            DROP TRIGGER IF EXISTS articles_search_after_delete;
            DROP TRIGGER IF EXISTS articles_search_after_update;
            DROP TABLE IF EXISTS article_search;

            CREATE VIRTUAL TABLE article_search USING fts5(
              article_id UNINDEXED,
              title,
              author,
              summary,
              content,
              feed_title,
              category,
              tokenize = 'unicode61 remove_diacritics 2'
            );

            INSERT INTO article_search_map (article_id)
            SELECT id FROM articles ORDER BY rowid;

            INSERT INTO article_search(
              rowid, article_id, title, author, summary, content, feed_title, category
            )
            SELECT
              m.fts_rowid,
              a.id,
              strip_html(a.title),
              COALESCE(a.author, ''),
              strip_html(a.summary),
              strip_html(a.content),
              COALESCE(f.title, ''),
              COALESCE(f.category, '')
            FROM article_search_map m
            JOIN articles a ON a.id = m.article_id
            LEFT JOIN feeds f ON f.id = a.feed_id;

            CREATE TRIGGER articles_search_after_insert
            AFTER INSERT ON articles
            BEGIN
              INSERT INTO article_search_map (article_id) VALUES (NEW.id);
              INSERT INTO article_search(
                rowid, article_id, title, author, summary, content, feed_title, category
              )
              VALUES (
                (SELECT fts_rowid FROM article_search_map WHERE article_id = NEW.id),
                NEW.id,
                strip_html(NEW.title),
                COALESCE(NEW.author, ''),
                strip_html(NEW.summary),
                strip_html(NEW.content),
                COALESCE((SELECT title FROM feeds WHERE id = NEW.feed_id), ''),
                COALESCE((SELECT category FROM feeds WHERE id = NEW.feed_id), '')
              );
            END;

            CREATE TRIGGER articles_search_after_delete
            AFTER DELETE ON articles
            BEGIN
              DELETE FROM article_search
              WHERE rowid = (SELECT fts_rowid FROM article_search_map WHERE article_id = OLD.id);
              DELETE FROM article_search_map WHERE article_id = OLD.id;
            END;

            CREATE TRIGGER articles_search_after_update
            AFTER UPDATE OF title, author, summary, content, feed_id ON articles
            BEGIN
              DELETE FROM article_search
              WHERE rowid = (SELECT fts_rowid FROM article_search_map WHERE article_id = OLD.id);
              INSERT OR IGNORE INTO article_search_map (article_id) VALUES (NEW.id);
              INSERT INTO article_search(
                rowid, article_id, title, author, summary, content, feed_title, category
              )
              VALUES (
                (SELECT fts_rowid FROM article_search_map WHERE article_id = NEW.id),
                NEW.id,
                strip_html(NEW.title),
                COALESCE(NEW.author, ''),
                strip_html(NEW.summary),
                strip_html(NEW.content),
                COALESCE((SELECT title FROM feeds WHERE id = NEW.feed_id), ''),
                COALESCE((SELECT category FROM feeds WHERE id = NEW.feed_id), '')
              );
            END;
          `,
        );

        ftsMapAfterV18 = rawDb
          .prepare(
            'SELECT article_id, fts_rowid FROM article_search_map ORDER BY article_id',
          )
          .all() as Array<{ article_id: string; fts_rowid: number }>;

        applyCoordinatedSlot(
          19,
          'articles_read_order_index',
          `
            CREATE INDEX IF NOT EXISTS idx_articles_read_order
              ON articles(updated_at DESC, fetched_at DESC)
              WHERE read = 1;
          `,
        );
      } finally {
        rawDb.close();
      }

      // 3. First app startup upgrades v23 on top of the coordinated schema
      initializeDatabase();
      const firstCombined = getDb();
      firstCombined.pragma('recursive_triggers = ON');

      const expectedVersions = [
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
        21, 22, 23, 24, 156, 162, 172, 222, 223, 224, 225, 226, 227, 228, 229,
        230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243,
        244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257,
        258, 259, 260, 261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271,
        272, 273,
      ];
      expect(
        firstCombined
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual(expectedVersions);

      // v23 normalized_title backfill does not churn v18's single final FTS5 rebuild
      expect(
        firstCombined
          .prepare(
            'SELECT article_id, fts_rowid FROM article_search_map ORDER BY article_id',
          )
          .all(),
      ).toEqual(ftsMapAfterV18);

      // Durable body_origin survives crawl-job pruning, and normalized_title reflects normalized HTML
      expect(
        firstCombined
          .prepare(
            "SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl' AND status = 'completed'",
          )
          .pluck()
          .get(),
      ).toBe(0);
      expect(
        firstCombined.prepare('SELECT COUNT(*) FROM articles').pluck().get(),
      ).toBe(153);
      expect(
        firstCombined
          .prepare(
            "SELECT id, body_origin, boosted, normalized_title FROM articles WHERE id IN ('art-crawled', 'art-escaped', 'art-rss') ORDER BY id",
          )
          .all(),
      ).toEqual([
        {
          id: 'art-crawled',
          body_origin: 'crawled',
          boosted: 0,
          normalized_title: 'crawled & upgraded',
        },
        {
          id: 'art-escaped',
          body_origin: 'rss',
          boosted: 1,
          normalized_title: 'escaped & headline',
        },
        {
          id: 'art-rss',
          body_origin: 'rss',
          boosted: 0,
          normalized_title: 'plain rss headline',
        },
      ]);
      expect(
        firstCombined
          .prepare(
            "SELECT strength, raw_mass FROM user_preference_memory WHERE id = 'pref-1'",
          )
          .get(),
      ).toEqual({ strength: 1, raw_mass: 1.6 });

      // 4. Second startup on the combined v1..v23 schema is idempotent and preserves
      //    all coordinated columns, indexes, FTS row keys, and trigger cooperation.
      closeDb();
      initializeDatabase();
      const secondCombined = getDb();
      secondCombined.pragma('recursive_triggers = ON');

      expect(
        secondCombined
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual(expectedVersions);
      expect(
        secondCombined
          .prepare(
            'SELECT article_id, fts_rowid FROM article_search_map ORDER BY article_id',
          )
          .all(),
      ).toEqual(ftsMapAfterV18);

      const allIndexes = secondCombined
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .pluck()
        .all();
      expect(allIndexes).toEqual(
        expect.arrayContaining([
          'idx_articles_recovery_uncleared_order',
          'idx_articles_read_order',
          'idx_jobs_article_lookup',
          'idx_articles_url',
          'idx_articles_normalized_title',
          'idx_article_ai_metadata_status_recency',
        ]),
      );

      const escapedFtsHits = secondCombined
        .prepare(
          `SELECT a.id FROM articles a
           JOIN article_search_map m ON m.article_id = a.id
           JOIN article_search ON article_search.rowid = m.fts_rowid
           WHERE article_search MATCH ?`,
        )
        .pluck()
        .all('"quorumcombinedfts"');
      expect(escapedFtsHits).toEqual(['art-escaped']);
      expect(
        secondCombined
          .prepare(
            'SELECT COUNT(*) FROM article_search WHERE article_search MATCH ?',
          )
          .pluck()
          .get('"strong"'),
      ).toBe(0);

      // Verify combined FTS + normalized_title triggers cooperate without recursion loops on INSERT, UPDATE, and DELETE
      const liveNow = Date.now();
      secondCombined
        .prepare(
          `INSERT INTO articles
           (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
           VALUES ('comb-live', 'comb-feed', 'g-live', 'https://example.com/live', '<h3>Post-Upgrade &amp; Live</h3>', 'Summary', '<p>Live <b>quorumsecondstartup</b> content</p>', ?, ?, ?)`,
        )
        .run(liveNow, liveNow, liveNow);
      expect(
        secondCombined
          .prepare(
            "SELECT normalized_title FROM articles WHERE id = 'comb-live'",
          )
          .pluck()
          .get(),
      ).toBe('post-upgrade & live');
      expect(
        secondCombined
          .prepare(
            `SELECT a.id FROM articles a
             JOIN article_search_map m ON m.article_id = a.id
             JOIN article_search ON article_search.rowid = m.fts_rowid
             WHERE article_search MATCH ?`,
          )
          .pluck()
          .all('"quorumsecondstartup"'),
      ).toEqual(['comb-live']);

      secondCombined
        .prepare("UPDATE articles SET title = ? WHERE id = 'comb-live'")
        .run('<h4>Renamed &amp; Verified</h4>');
      expect(
        secondCombined
          .prepare(
            "SELECT normalized_title FROM articles WHERE id = 'comb-live'",
          )
          .pluck()
          .get(),
      ).toBe('renamed & verified');
      expect(
        secondCombined
          .prepare(
            `SELECT a.id FROM articles a
             JOIN article_search_map m ON m.article_id = a.id
             JOIN article_search ON article_search.rowid = m.fts_rowid
             WHERE article_search MATCH ?`,
          )
          .pluck()
          .all('"renamed"'),
      ).toEqual(['comb-live']);

      secondCombined
        .prepare("DELETE FROM articles WHERE id = 'comb-live'")
        .run();
      expect(
        secondCombined
          .prepare(
            "SELECT COUNT(*) FROM article_search_map WHERE article_id = 'comb-live'",
          )
          .pluck()
          .get(),
      ).toBe(0);

      // Verify query plans on the ANALYZEd combined v1..v23 (+ v222) schema after second startup
      const { buildReusableAnalysisQuery: buildCombinedQuery } =
        await import('#lib/server/ai/processor.ts');
      secondCombined.exec('ANALYZE');
      const combinedUnion = buildCombinedQuery(
        'probe-combined',
        {
          url: 'https://example.com/escaped',
          title: 'Escaped & Headline',
          content: 'x'.repeat(140),
        },
        {
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
          customBaseUrl: '',
        },
      );
      const combinedUnionPlan = (
        secondCombined
          .prepare(`EXPLAIN QUERY PLAN ${combinedUnion.sql}`)
          .all(...combinedUnion.params) as Array<{ detail: string }>
      ).map((r) => r.detail);
      expect(
        combinedUnionPlan.some((d) =>
          d.includes('SEARCH a USING INDEX idx_articles_url'),
        ),
      ).toBe(true);
      expect(
        combinedUnionPlan.some((d) =>
          d.includes('SEARCH a USING INDEX idx_articles_normalized_title'),
        ),
      ).toBe(true);
      expect(combinedUnionPlan.some((d) => d.startsWith('SCAN '))).toBe(false);

      const combinedStatusPlan = (
        secondCombined
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT analysis_status, COUNT(*) AS count
             FROM article_ai_metadata
             GROUP BY analysis_status`,
          )
          .all() as Array<{ detail: string }>
      ).map((r) => r.detail);
      expect(
        combinedStatusPlan.some((d) =>
          d.includes(
            'USING COVERING INDEX idx_article_ai_metadata_status_recency',
          ),
        ),
      ).toBe(true);

      const combinedFailuresPlan = (
        secondCombined
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT am.article_id, a.title, f.title AS feed_title,
                    am.analysis_status, am.analysis_error, am.processed_at
             FROM article_ai_metadata am
             JOIN articles a ON a.id = am.article_id
             JOIN feeds f ON f.id = a.feed_id
             WHERE am.analysis_status IN ('failed', 'skipped')
               AND COALESCE(am.analysis_error, '') != ''
             ORDER BY COALESCE(am.processed_at, am.created_at) DESC
             LIMIT 12`,
          )
          .all() as Array<{ detail: string }>
      ).map((r) => r.detail);
      expect(
        combinedFailuresPlan.some((d) =>
          d.includes('idx_article_ai_metadata_status_recency'),
        ),
      ).toBe(true);
      expect(combinedFailuresPlan.some((d) => d.startsWith('SCAN '))).toBe(
        false,
      );

      // Verify standalone read-only snapshot integrity without custom functions registered
      const readonlyCombined = new Database(combinedDbPath, { readonly: true });
      try {
        expect(
          readonlyCombined.pragma('integrity_check', { simple: true }),
        ).toBe('ok');
      } finally {
        readonlyCombined.close();
      }
    } finally {
      closeDb();
      if (previousDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = previousDbUrl;
      }
      initializeDatabase();
      rmSync(combinedDir, { recursive: true, force: true });
    }
  });

  it('registers deterministic strip_html on in-memory SQLite connections', async () => {
    const { registerDbFunctions } = await import('./index');
    const memoryDb = new Database(':memory:');
    try {
      registerDbFunctions(memoryDb);
      const stripped = memoryDb
        .prepare('SELECT strip_html(?) AS plain')
        .pluck()
        .get('<p class="secret-attr">Hello &amp; <strong>world</strong></p>');
      expect(stripped).toBe('Hello & world');
    } finally {
      memoryDb.close();
    }
  });

  it('restores uncheckpointed .db-wal rows in local file copies and enforces /app/data ownership in docs', () => {
    const directory = mkdtempSync(join(tmpdir(), 'feed-db-restore-'));
    try {
      const docPath = resolve(process.cwd(), 'docs/backup-restore.md');
      const doc = readFileSync(docPath, 'utf8');
      expect(doc).toContain('feed-me-maybe-20250101-120000:/source:ro');
      expect(doc.match(/chown -R 1000:1000 \/app\/data/g)?.length).toBe(2);
      expect(doc).toContain('strip_html');
      expect(doc).toContain(
        '## Post-Restore Client Reconciliation (IndexedDB)',
      );
      expect(doc).toContain('serverStateAt');
      expect(doc).toContain('single-node CapRover Swarm only');
      expect(doc).toContain('docker service scale "${service}=0"');
      expect(doc).toContain('docker service scale "${service}=1"');
      expect(doc).toContain('docker node ls -q | wc -l');
      expect(doc).toContain('com.docker.swarm.node.id');
      expect(doc).toContain('test "$helper_data_mount" = "$task_data_mount"');
      expect(doc).not.toContain('-v "$data_mount:/app/data"');
      expect(doc).toContain('com.docker.swarm.service.name=srv-captain--feed');
      expect(doc).toContain('[Deployment Guide](deployment.md)');

      const backupWorkflow = doc
        .split('### CapRover / Docker Swarm (Offline File Copy)')[1]
        .split('### Method 3: SQLite Online Backup')[0];
      const backupMountCheck = backupWorkflow.indexOf(
        'test "$helper_data_mount" = "$task_data_mount"',
      );
      const backupCopy = backupWorkflow.indexOf(
        'docker exec "$helper_id" sh -ec',
      );
      expect(backupMountCheck).toBeGreaterThanOrEqual(0);
      expect(backupMountCheck).toBeLessThan(backupCopy);
      const restoreWorkflow = doc.split('### CapRover / Docker Swarm')[2];
      const restoreMountCheck = restoreWorkflow.indexOf(
        'test "$helper_data_mount" = "$task_data_mount"',
      );
      const restoreCopy = restoreWorkflow.indexOf(
        'docker exec "$helper_id" sh -ec',
      );
      expect(restoreMountCheck).toBeGreaterThanOrEqual(0);
      expect(restoreMountCheck).toBeLessThan(restoreCopy);

      const deploymentDoc = readFileSync(
        resolve(process.cwd(), 'docs/deployment.md'),
        'utf8',
      );
      expect(deploymentDoc).toContain('single-node CapRover Swarm only');
      expect(deploymentDoc).toContain('manager-local `docker ps`');
      expect(deploymentDoc).toContain('[Backup & Restore](backup-restore.md)');
      expect(deploymentDoc).toMatch(/APP_SECRET[\s\S]*?feeds/);

      const readmeDoc = readFileSync(
        resolve(process.cwd(), 'README.md'),
        'utf8',
      );
      expect(readmeDoc).toContain('single-node Swarm only');
      expect(readmeDoc).toContain('manager-local `docker ps`');
      expect(readmeDoc).toContain('(docs/backup-restore.md)');
      expect(readmeDoc).toContain('(docs/deployment.md)');
      expect(readmeDoc).toMatch(/APP_SECRET[\s\S]*?feeds/);

      const envExample = readFileSync(
        resolve(process.cwd(), '.env.example'),
        'utf8',
      );
      expect(envExample).toMatch(/feeds[\s\S]*?APP_SECRET=/);

      const sourceDir = join(directory, 'source-backup-20250101-120000');
      mkdirSync(sourceDir);
      const sourceDbPath = join(sourceDir, 'feed-me-maybe.db');
      const sourceDb = new Database(sourceDbPath);
      try {
        sourceDb.pragma('journal_mode = WAL');
        sourceDb.pragma('wal_autocheckpoint = 0');
        sourceDb.exec('CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT);');
        sourceDb
          .prepare('INSERT INTO items VALUES (?, ?)')
          .run('wal-item', 'Uncheckpointed item');
      } finally {
        // Copy .db and .db-wal before close() checkpoints the WAL on exit.
        const copyDir = join(directory, 'captured-copy');
        mkdirSync(copyDir);
        copyFileSync(sourceDbPath, join(copyDir, 'feed-me-maybe.db'));
        copyFileSync(
          `${sourceDbPath}-wal`,
          join(copyDir, 'feed-me-maybe.db-wal'),
        );
        sourceDb.close();
      }

      const localProjectDir = join(directory, 'local-project');
      mkdirSync(join(localProjectDir, 'data'), { recursive: true });
      writeFileSync(join(localProjectDir, 'data/feed-me-maybe.db'), 'stale-db');
      writeFileSync(
        join(localProjectDir, 'data/feed-me-maybe.db-wal'),
        'stale-wal',
      );
      writeFileSync(
        join(localProjectDir, 'data/feed-me-maybe.db-shm'),
        'stale-shm',
      );

      const localSection = doc.split('### From Local Development')[1];
      const localBlock = localSection?.match(/```bash\n([\s\S]*?)```/)?.[1];
      expect(localBlock).toBeDefined();
      const restoreScript = (localBlock as string)
        .replace(
          '/path/to/backups/feed-me-maybe-20250101-120000/feed-me-maybe.db',
          join(directory, 'captured-copy/feed-me-maybe.db'),
        )
        .replace(/npm run dev\s*$/, '');

      execFileSync('/bin/sh', ['-ec', restoreScript], { cwd: localProjectDir });
      expect(readdirSync(join(localProjectDir, 'data')).sort()).toEqual([
        'feed-me-maybe.db',
        'feed-me-maybe.db-wal',
      ]);

      const restored = new Database(
        join(localProjectDir, 'data/feed-me-maybe.db'),
        { readonly: true },
      );
      try {
        expect(restored.prepare('SELECT id, title FROM items').all()).toEqual([
          { id: 'wal-item', title: 'Uncheckpointed item' },
        ]);
      } finally {
        restored.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('preserves uncheckpointed .db-wal rows across documented Swarm offline backup and directory restore', () => {
    const directory = mkdtempSync(join(tmpdir(), 'feed-swarm-wal-'));
    try {
      const liveDataDir = join(directory, 'live-data');
      const backupWorkDir = join(directory, 'backup-work');
      mkdirSync(liveDataDir, { recursive: true });
      mkdirSync(backupWorkDir, { recursive: true });

      const liveDbPath = join(liveDataDir, 'feed-me-maybe.db');
      const liveDb = new Database(liveDbPath);
      try {
        liveDb.pragma('journal_mode = WAL');
        liveDb.pragma('wal_autocheckpoint = 0');
        liveDb.exec('CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT);');
        liveDb
          .prepare('INSERT INTO items VALUES (?, ?)')
          .run('row-1', 'Checkpointed row');
        liveDb.pragma('wal_checkpoint(TRUNCATE)');
        liveDb
          .prepare('INSERT INTO items VALUES (?, ?)')
          .run('row-2', 'Uncheckpointed WAL row 1');
        liveDb
          .prepare('INSERT INTO items VALUES (?, ?)')
          .run('row-3', 'Uncheckpointed WAL row 2');

        const harness = createSwarmDockerHarness(directory, {
          dataDir: liveDataDir,
          initialReplicas: 1,
          taskMode: 'running',
        });

        const backupRes = harness.runBackup({ cwd: backupWorkDir });
        expect(backupRes.status).toBe(0);

        const backupDirs = readdirSync(join(backupWorkDir, 'backups'));
        expect(backupDirs).toHaveLength(1);
        const backupDir = join(backupWorkDir, 'backups', backupDirs[0]);
        expect(readdirSync(backupDir)).toEqual(
          expect.arrayContaining(['feed-me-maybe.db', 'feed-me-maybe.db-wal']),
        );

        liveDb.close();

        // Simulate corrupt/stale database and sidecars before Swarm restore.
        writeFileSync(join(liveDataDir, 'feed-me-maybe.db'), 'corrupt-db');
        writeFileSync(join(liveDataDir, 'feed-me-maybe.db-wal'), 'stale-wal');
        writeFileSync(join(liveDataDir, 'feed-me-maybe.db-shm'), 'stale-shm');

        const restoreRes = harness.runRestore(backupDir);
        expect(restoreRes.status).toBe(0);

        const state = harness.readState();
        expect(state.replicas).toBe(1);
        expect(
          Object.keys(state.containers).filter((id) =>
            id.startsWith('helper-'),
          ),
        ).toEqual([]);
        expect(state.chownCalls).toEqual([['-hR', '1000:1000', liveDataDir]]);

        expect(readdirSync(liveDataDir).sort()).toEqual([
          'feed-me-maybe.db',
          'feed-me-maybe.db-wal',
        ]);

        const restored = new Database(liveDbPath, { readonly: true });
        try {
          expect(
            restored.prepare('SELECT id, title FROM items ORDER BY id').all(),
          ).toEqual([
            { id: 'row-1', title: 'Checkpointed row' },
            { id: 'row-2', title: 'Uncheckpointed WAL row 1' },
            { id: 'row-3', title: 'Uncheckpointed WAL row 2' },
          ]);
        } finally {
          restored.close();
        }
      } finally {
        if (liveDb.open) {
          liveDb.close();
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('clears stale WAL and SHM sidecars when restoring a standalone .db file via the documented Swarm script', () => {
    const directory = mkdtempSync(join(tmpdir(), 'feed-swarm-standalone-'));
    try {
      const liveDataDir = join(directory, 'live-data');
      mkdirSync(liveDataDir, { recursive: true });

      const standaloneDbPath = join(directory, 'feed-me-maybe-20250101.db');
      const standaloneDb = new Database(standaloneDbPath);
      try {
        standaloneDb.pragma('journal_mode = DELETE');
        standaloneDb.exec(
          'CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT);',
        );
        standaloneDb
          .prepare('INSERT INTO items VALUES (?, ?)')
          .run('snap-1', 'Standalone snapshot row');
      } finally {
        standaloneDb.close();
      }

      // Populate live /app/data with stale WAL and SHM sidecars.
      writeFileSync(join(liveDataDir, 'feed-me-maybe.db'), 'stale-db');
      writeFileSync(join(liveDataDir, 'feed-me-maybe.db-wal'), 'stale-wal');
      writeFileSync(join(liveDataDir, 'feed-me-maybe.db-shm'), 'stale-shm');

      const harness = createSwarmDockerHarness(directory, {
        dataDir: liveDataDir,
        initialReplicas: 1,
        taskMode: 'running',
      });

      const restoreRes = harness.runRestore(standaloneDbPath, {
        shell: 'bash',
      });
      expect(restoreRes.status).toBe(0);

      expect(readdirSync(liveDataDir)).toEqual(['feed-me-maybe.db']);
      const restored = new Database(join(liveDataDir, 'feed-me-maybe.db'), {
        readonly: true,
      });
      try {
        expect(restored.prepare('SELECT id, title FROM items').all()).toEqual([
          { id: 'snap-1', title: 'Standalone snapshot row' },
        ]);
      } finally {
        restored.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('recovers a stopped or crash-looping Swarm service from a stopped task container or service mount spec', () => {
    const directory = mkdtempSync(join(tmpdir(), 'feed-swarm-deadlock-'));
    try {
      const snapshotPath = join(directory, 'snapshot.db');
      const snapDb = new Database(snapshotPath);
      try {
        snapDb.pragma('journal_mode = DELETE');
        snapDb.exec('CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT);');
        snapDb
          .prepare('INSERT INTO items VALUES (?, ?)')
          .run('recovered-1', 'Recovered row');
      } finally {
        snapDb.close();
      }

      const scenarios: Array<{
        name: string;
        taskMode: 'stopped' | 'none';
        mountType: 'volume' | 'bind';
      }> = [
        { name: 'stopped-task', taskMode: 'stopped', mountType: 'volume' },
        { name: 'service-spec-volume', taskMode: 'none', mountType: 'volume' },
        { name: 'service-spec-bind', taskMode: 'none', mountType: 'bind' },
      ];

      for (const scenario of scenarios) {
        const scenarioDir = join(directory, scenario.name);
        const liveDataDir = join(scenarioDir, 'live-data');
        mkdirSync(liveDataDir, { recursive: true });
        writeFileSync(join(liveDataDir, 'feed-me-maybe.db'), 'corrupt-db');
        writeFileSync(join(liveDataDir, 'feed-me-maybe.db-wal'), 'stale-wal');

        const harness = createSwarmDockerHarness(scenarioDir, {
          dataDir: liveDataDir,
          initialReplicas: 0,
          taskMode: scenario.taskMode,
          mountType: scenario.mountType,
        });

        const restoreRes = harness.runRestore(snapshotPath);
        expect(restoreRes.status).toBe(0);

        const state = harness.readState();
        expect(state.replicas).toBe(1);
        expect(
          Object.keys(state.containers).filter((id) =>
            id.startsWith('helper-'),
          ),
        ).toEqual([]);

        const restored = new Database(join(liveDataDir, 'feed-me-maybe.db'), {
          readonly: true,
        });
        try {
          expect(restored.prepare('SELECT id, title FROM items').all()).toEqual(
            [{ id: 'recovered-1', title: 'Recovered row' }],
          );
        } finally {
          restored.close();
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('removes helper container and restores initial replicas via EXIT trap when either Swarm script fails mid-run', () => {
    const directory = mkdtempSync(join(tmpdir(), 'feed-swarm-trap-'));
    try {
      // 1. Mid-run failure in Swarm backup script after scaling to 0.
      const backupScenarioDir = join(directory, 'backup-fail');
      const backupDataDir = join(backupScenarioDir, 'live-data');
      mkdirSync(backupDataDir, { recursive: true });
      writeFileSync(join(backupDataDir, 'feed-me-maybe.db'), 'db-bytes');

      const backupHarness = createSwarmDockerHarness(backupScenarioDir, {
        dataDir: backupDataDir,
        initialReplicas: 2,
        taskMode: 'running',
      });
      const backupRes = backupHarness.runBackup({
        cwd: backupScenarioDir,
        failOn: 'exec',
      });
      expect(backupRes.status).not.toBe(0);

      const backupState = backupHarness.readState();
      expect(backupState.replicas).toBe(2);
      expect(
        Object.keys(backupState.containers).filter((id) =>
          id.startsWith('helper-'),
        ),
      ).toEqual([]);
      expect(backupState.history).toContainEqual([
        'service',
        'scale',
        'srv-captain--feed=0',
      ]);
      expect(backupState.history).toContainEqual([
        'service',
        'scale',
        'srv-captain--feed=2',
      ]);

      // 2. Mid-run failure in Swarm restore script after scaling to 0.
      const restoreScenarioDir = join(directory, 'restore-fail');
      const restoreDataDir = join(restoreScenarioDir, 'live-data');
      mkdirSync(restoreDataDir, { recursive: true });
      const snapshotPath = join(restoreScenarioDir, 'snapshot.db');
      writeFileSync(snapshotPath, 'snapshot-bytes');

      const restoreHarness = createSwarmDockerHarness(restoreScenarioDir, {
        dataDir: restoreDataDir,
        initialReplicas: 2,
        taskMode: 'running',
      });
      const restoreRes = restoreHarness.runRestore(snapshotPath, {
        cwd: restoreScenarioDir,
        failOn: 'start',
      });
      expect(restoreRes.status).not.toBe(0);

      const restoreState = restoreHarness.readState();
      expect(restoreState.replicas).toBe(2);
      expect(
        Object.keys(restoreState.containers).filter((id) =>
          id.startsWith('helper-'),
        ),
      ).toEqual([]);
      expect(restoreState.history).toContainEqual([
        'service',
        'scale',
        'srv-captain--feed=0',
      ]);
      expect(restoreState.history).toContainEqual([
        'service',
        'scale',
        'srv-captain--feed=2',
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('upgrades a v13 schema database cleanly to include migration 222 columns', async () => {
    const upgradeDir = mkdtempSync(join(tmpdir(), 'feed-db-v13-upgrade-'));
    const v13DbPath = join(upgradeDir, 'legacy-v13.db');
    const previousDbUrl = process.env.DATABASE_URL;

    try {
      const { closeDb } = await import('./index');
      closeDb();
      process.env.DATABASE_URL = v13DbPath;
      initializeDatabase();
      closeDb();

      // Downgrade the database to an authentic released v13 state (without v222 columns or migration record)
      const legacy = new Database(v13DbPath);
      legacy.exec(`
        DELETE FROM schema_migrations WHERE version = 222;
        ALTER TABLE feeds DROP COLUMN poll_suspended_reason;
        ALTER TABLE feeds DROP COLUMN last_http_status;
        ALTER TABLE feeds DROP COLUMN redirected_from_url;
        INSERT INTO feeds (id, url, title, created_at, updated_at)
        VALUES ('v13-feed', 'https://v13.example/rss.xml', 'V13 Feed', 100, 100);
      `);
      legacy.close();

      initializeDatabase();

      const upgraded = getDb();
      const feedCols = (
        upgraded.pragma('table_info(feeds)') as Array<{ name: string }>
      ).map((col) => col.name);
      expect(feedCols).toEqual(
        expect.arrayContaining([
          'poll_suspended_reason',
          'last_http_status',
          'redirected_from_url',
        ]),
      );
      expect(
        upgraded
          .prepare(
            'SELECT version, name FROM schema_migrations WHERE version = 222',
          )
          .get(),
      ).toEqual({
        version: 222,
        name: 'feed_redirect_and_poll_suspension_lifecycle',
      });
      expect(
        upgraded
          .prepare(
            'SELECT id, poll_suspended_reason, last_http_status, redirected_from_url FROM feeds WHERE id = ?',
          )
          .get('v13-feed'),
      ).toEqual({
        id: 'v13-feed',
        poll_suspended_reason: null,
        last_http_status: null,
        redirected_from_url: null,
      });
    } finally {
      const { closeDb } = await import('./index');
      closeDb();
      if (previousDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = previousDbUrl;
      }
      initializeDatabase();
      rmSync(upgradeDir, { recursive: true, force: true });
    }
  });

  it('backfills comments_url for existing Reddit /comments/ rows during migration 15', () => {
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'v15-backfill-feed',
      'https://www.reddit.com/r/rust/.rss',
      'r/rust',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, comments_url, title, fetched_at, created_at, updated_at)
       VALUES
         ('v15-reddit-post', 'v15-backfill-feed', 'https://www.reddit.com/r/rust/comments/abc123/story/', '', 'Reddit Story', ?, ?, ?),
         ('v15-regular-post', 'v15-backfill-feed', 'https://example.com/blog/post', '', 'Regular Post', ?, ?, ?)`,
    ).run(now, now, now, now, now, now);

    // Simulate re-running migration 15 after upgrade from v14
    db.prepare('DELETE FROM schema_migrations WHERE version = 15').run();
    initializeDatabase();

    expect(
      db
        .prepare(
          "SELECT id, comments_url FROM articles WHERE id IN ('v15-reddit-post', 'v15-regular-post') ORDER BY id",
        )
        .all(),
    ).toEqual([
      {
        id: 'v15-reddit-post',
        comments_url: 'https://www.reddit.com/r/rust/comments/abc123/story/',
      },
      {
        id: 'v15-regular-post',
        comments_url: '',
      },
    ]);

    // Simulate upgrading a populated v16 database to coordinated migration 22
    db.exec(`
      DROP INDEX IF EXISTS idx_articles_visible_order;
      DROP INDEX IF EXISTS idx_articles_feed_visible_order;
      DROP INDEX IF EXISTS idx_articles_read_order;
    `);
    db.prepare('DELETE FROM schema_migrations WHERE version = 22').run();

    initializeDatabase();
    const afterUpgradeVersions = db
      .prepare('SELECT version FROM schema_migrations ORDER BY version')
      .pluck()
      .all();
    expect(afterUpgradeVersions).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
      22, 23, 24, 156, 162, 172, 222, 223, 224, 225, 226, 227, 228, 229, 230,
      231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243, 244, 245,
      246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257, 258, 259, 260,
      261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271, 272, 273,
    ]);
    const upgradedIndexes = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'articles'",
      )
      .pluck()
      .all();
    expect(upgradedIndexes).toContain('idx_articles_visible_order');
    expect(upgradedIndexes).toContain('idx_articles_feed_visible_order');
    expect(upgradedIndexes).toContain('idx_articles_read_order');

    // Second initializeDatabase() call is a clean idempotent no-op
    initializeDatabase();
    expect(
      db
        .prepare('SELECT version FROM schema_migrations ORDER BY version')
        .pluck()
        .all(),
    ).toEqual(afterUpgradeVersions);
  });

  it('backfills raw_mass and caps unbounded strength to 1.0 in migration 20', async () => {
    const { getDb } = await import('./index');
    const { initializeDatabase } = await import('./migrate');
    const db = getDb();
    const now = Date.now();

    db.prepare('DELETE FROM user_preference_memory').run();
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)',
    ).run(
      'legacy-saturated',
      'topic:ai',
      'topic',
      'positive',
      5.4,
      8,
      now,
      '',
      now,
    );
    db.prepare(
      'INSERT INTO user_preference_memory (id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)',
    ).run(
      'legacy-subunit',
      'topic:systems',
      'topic',
      'positive',
      0.45,
      1,
      now,
      '',
      now,
    );
    db.prepare('DELETE FROM schema_migrations WHERE version = 20').run();
    db.prepare(
      "UPDATE app_settings SET value = 'false' WHERE key = 'ranking_rebuild_pending'",
    ).run();

    initializeDatabase();

    const saturated = db
      .prepare(
        'SELECT strength, raw_mass FROM user_preference_memory WHERE id = ?',
      )
      .get('legacy-saturated') as { strength: number; raw_mass: number };
    const subunit = db
      .prepare(
        'SELECT strength, raw_mass FROM user_preference_memory WHERE id = ?',
      )
      .get('legacy-subunit') as { strength: number; raw_mass: number };
    const rebuildPending = db
      .prepare(
        "SELECT value FROM app_settings WHERE key = 'ranking_rebuild_pending'",
      )
      .get() as { value: string } | undefined;

    expect(saturated.strength).toBe(1);
    expect(saturated.raw_mass).toBeCloseTo(5.4, 5);
    expect(subunit.strength).toBeCloseTo(0.45, 5);
    expect(subunit.raw_mass).toBeCloseTo(0.45, 5);
    expect(rebuildPending?.value).toBe('true');
  });

  it('backfills articles.boosted from active boost interactions during migration 21', async () => {
    const { getDb } = await import('./index');
    const { initializeDatabase } = await import('./migrate');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('mig21-feed', 'https://example.com/mig21.xml', now, now);

    const insertArticle = db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, thumbs_up, thumbs_down, rejected, boosted, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)',
    );
    insertArticle.run(
      'mig21-active-boost',
      'mig21-feed',
      'https://example.com/mig21-1',
      1,
      0,
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'mig21-undone-boost',
      'mig21-feed',
      'https://example.com/mig21-2',
      1,
      0,
      0,
      now,
      now,
      now,
    );
    insertArticle.run(
      'mig21-plain-like',
      'mig21-feed',
      'https://example.com/mig21-3',
      1,
      0,
      0,
      now,
      now,
      now,
    );

    const insertInteraction = db.prepare(
      'INSERT OR REPLACE INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    );
    insertInteraction.run(
      'mig21-i1',
      'mig21-active-boost',
      'boost',
      now - 1000,
      '{}',
    );
    insertInteraction.run(
      'mig21-i2',
      'mig21-undone-boost',
      'boost',
      now - 1000,
      JSON.stringify({ undone_at: now - 500 }),
    );
    insertInteraction.run(
      'mig21-i3',
      'mig21-plain-like',
      'thumbs_up',
      now - 1000,
      '{}',
    );

    db.prepare('DELETE FROM schema_migrations WHERE version = 21').run();
    initializeDatabase();

    expect(
      db
        .prepare(
          "SELECT id, boosted FROM articles WHERE id LIKE 'mig21-%' ORDER BY id",
        )
        .all(),
    ).toEqual([
      { id: 'mig21-active-boost', boosted: 1 },
      { id: 'mig21-plain-like', boosted: 0 },
      { id: 'mig21-undone-boost', boosted: 0 },
    ]);
    expect(
      db
        .prepare('SELECT version FROM schema_migrations ORDER BY version')
        .pluck()
        .all(),
    ).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
      22, 23, 24, 156, 162, 172, 222, 223, 224, 225, 226, 227, 228, 229, 230,
      231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243, 244, 245,
      246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257, 258, 259, 260,
      261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271, 272, 273,
    ]);
  });

  it('upgrades a populated v16 database to v20/v21 while preserving recovery indexes, archive preferences, and v17-v19 migrations', async () => {
    const upgradeDir = mkdtempSync(join(tmpdir(), 'feed-db-v16-upgrade-'));
    const upgradeDbPath = join(upgradeDir, 'populated-v16.db');
    const prevDbUrl = process.env.DATABASE_URL;
    const { closeDb, getDb } = await import('./index');
    const {
      ensureDatabaseInitialized,
      initializeDatabase,
      runPendingRankingRepair,
    } = await import('./migrate');
    const now = 1_735_000_000_000;

    try {
      const legacyDb = new Database(upgradeDbPath);
      try {
        legacyDb.exec(`
          CREATE TABLE schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at INTEGER NOT NULL
          );
          CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL DEFAULT 'admin',
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
          );
          CREATE TABLE app_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE feeds (
            id TEXT PRIMARY KEY,
            url TEXT NOT NULL UNIQUE,
            title TEXT DEFAULT '',
            custom_title INTEGER NOT NULL DEFAULT 0,
            description TEXT DEFAULT '',
            site_url TEXT DEFAULT '',
            category TEXT DEFAULT '',
            icon_url TEXT DEFAULT '',
            enabled INTEGER NOT NULL DEFAULT 1,
            error_count INTEGER NOT NULL DEFAULT 0,
            last_fetch_status TEXT DEFAULT 'never',
            last_fetch_at INTEGER,
            last_error TEXT DEFAULT '',
            etag TEXT,
            last_modified_header TEXT,
            poll_interval_mins INTEGER DEFAULT 15,
            open_mode TEXT,
            last_changed_at INTEGER,
            fetch_count_since_change INTEGER DEFAULT 0,
            source_metadata TEXT DEFAULT '{}',
            source_type TEXT DEFAULT 'rss',
            use_proxy INTEGER NOT NULL DEFAULT 0,
            fetch_full_text INTEGER NOT NULL DEFAULT 0,
            css_selector TEXT DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE articles (
            id TEXT PRIMARY KEY,
            feed_id TEXT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
            guid TEXT DEFAULT '',
            url TEXT NOT NULL,
            external_url TEXT DEFAULT '',
            comments_url TEXT DEFAULT '',
            title TEXT NOT NULL DEFAULT 'Untitled',
            author TEXT DEFAULT '',
            summary TEXT DEFAULT '',
            content TEXT DEFAULT '',
            image_url TEXT DEFAULT '',
            categories TEXT DEFAULT '',
            published_at INTEGER,
            fetched_at INTEGER NOT NULL,
            read INTEGER NOT NULL DEFAULT 0,
            read_at INTEGER,
            saved INTEGER NOT NULL DEFAULT 0,
            saved_at INTEGER,
            hidden INTEGER NOT NULL DEFAULT 0,
            hidden_at INTEGER,
            thumbs_up INTEGER NOT NULL DEFAULT 0,
            thumbs_down INTEGER NOT NULL DEFAULT 0,
            rejected INTEGER NOT NULL DEFAULT 0,
            rejected_at INTEGER,
            state_version INTEGER NOT NULL DEFAULT 0,
            cleared_at INTEGER,
            heuristic_score REAL DEFAULT 0,
            combined_score REAL DEFAULT 0,
            jev_score REAL,
            jev_processed_at INTEGER,
            jev_error TEXT NOT NULL DEFAULT '',
            ranking_refreshed_at INTEGER,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE article_state_history (
            id TEXT PRIMARY KEY,
            operation_id TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
            action TEXT NOT NULL,
            before_state TEXT NOT NULL DEFAULT '{}',
            after_state TEXT NOT NULL DEFAULT '{}',
            created_at INTEGER NOT NULL,
            undone_at INTEGER
          );
          CREATE INDEX idx_article_state_history_operation ON article_state_history(operation_id);
          CREATE INDEX idx_article_state_history_article ON article_state_history(article_id, created_at);
          CREATE UNIQUE INDEX idx_article_state_history_idempotency ON article_state_history(idempotency_key, article_id);
          CREATE TABLE ranking_refresh_queue (
            article_id TEXT PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
            requested_revision INTEGER NOT NULL,
            heuristic_revision INTEGER,
            not_before INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE INDEX idx_ranking_refresh_due ON ranking_refresh_queue(not_before, created_at);
          CREATE TABLE saved_searches (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            query TEXT NOT NULL DEFAULT '',
            sort TEXT NOT NULL DEFAULT 'relevance',
            description TEXT DEFAULT '',
            pinned INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE VIRTUAL TABLE article_search USING fts5(
            article_id UNINDEXED,
            title,
            author,
            summary,
            content,
            feed_title,
            category,
            tokenize = 'unicode61 remove_diacritics 2'
          );
          CREATE TABLE user_interactions (
            id TEXT PRIMARY KEY,
            article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
            interaction_type TEXT NOT NULL,
            timestamp INTEGER NOT NULL,
            metadata TEXT DEFAULT '{}'
          );
          CREATE TABLE user_preference_memory (
            id TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            type TEXT NOT NULL,
            polarity TEXT NOT NULL DEFAULT 'positive',
            strength REAL NOT NULL DEFAULT 0.5,
            evidence_count INTEGER NOT NULL DEFAULT 1,
            last_reinforced INTEGER NOT NULL,
            explanation TEXT DEFAULT '',
            created_at INTEGER NOT NULL
          );
          CREATE TABLE user_preference_memory_archive (
            original_id TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            type TEXT NOT NULL,
            polarity TEXT NOT NULL,
            strength REAL NOT NULL,
            evidence_count INTEGER NOT NULL,
            last_reinforced INTEGER NOT NULL,
            explanation TEXT DEFAULT '',
            created_at INTEGER NOT NULL,
            archive_reason TEXT NOT NULL,
            archived_at INTEGER NOT NULL
          );
          CREATE TABLE provider_configs (
            id TEXT PRIMARY KEY,
            provider_id TEXT NOT NULL,
            model_id TEXT NOT NULL,
            api_key_encrypted TEXT DEFAULT '',
            api_key_nonce TEXT DEFAULT '',
            custom_base_url TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX idx_user_interactions_visibility_active
            ON user_interactions (article_id, timestamp DESC)
            WHERE interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
              AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) = 0;
          CREATE INDEX idx_user_interactions_visibility_manual
            ON user_interactions (article_id, timestamp DESC)
            WHERE interaction_type IN ('hide', 'unhide', 'restore', 'unreject', 'boost')
              AND (
                interaction_type != 'hide'
                OR COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.auto'), 0) = 0
              )
              AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.undone_at'), 0) = 0;
          CREATE INDEX idx_articles_recovery_uncleared_order
            ON articles (COALESCE(hidden_at, rejected_at, fetched_at) DESC, id DESC)
            WHERE cleared_at IS NULL AND (hidden = 1 OR rejected = 1 OR thumbs_down = 1);
          CREATE INDEX idx_articles_feed_recovery_uncleared_order
            ON articles (feed_id, COALESCE(hidden_at, rejected_at, fetched_at) DESC, id DESC)
            WHERE cleared_at IS NULL AND (hidden = 1 OR rejected = 1 OR thumbs_down = 1);
        `);

        const insertMig = legacyDb.prepare(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        );
        for (let v = 1; v <= 16; v += 1) {
          insertMig.run(
            v,
            v === 16
              ? 'recovery_visibility_and_uncleared_indexes'
              : `legacy_v${v}`,
            now - (20 - v) * 1000,
          );
        }

        legacyDb
          .prepare(
            "INSERT INTO app_settings (key, value, updated_at) VALUES ('setup_complete', 'true', ?), ('poll_interval_mins', '30', ?), ('ranking_rebuild_pending', 'false', ?)",
          )
          .run(now, now, now);

        legacyDb
          .prepare(
            'INSERT INTO feeds (id, url, title, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(
            'u-feed',
            'https://example.com/upgrade.xml',
            'Upgrade Dispatch',
            'Systems',
            now,
            now,
          );

        const insertArt = legacyDb.prepare(
          `INSERT INTO articles (
             id, feed_id, url, title, hidden, hidden_at, thumbs_up, thumbs_down, rejected, rejected_at,
             heuristic_score, combined_score, fetched_at, created_at, updated_at
           ) VALUES (?, 'u-feed', ?, ?, ?, ?, ?, ?, ?, ?, 50, 0, ?, ?, ?)`,
        );
        insertArt.run(
          'u-boosted',
          'https://example.com/u1',
          'Active Boost Story',
          0,
          null,
          1,
          0,
          0,
          null,
          now,
          now,
          now,
        );
        insertArt.run(
          'u-overridden-boost',
          'https://example.com/u2',
          'Overridden Boost Story',
          0,
          null,
          0,
          0,
          0,
          null,
          now,
          now,
          now,
        );
        insertArt.run(
          'u-auto-hidden',
          'https://example.com/u3',
          'Auto Hidden Recovery Story',
          1,
          now - 500,
          0,
          0,
          0,
          null,
          now,
          now,
          now,
        );

        const insertUi = legacyDb.prepare(
          'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
        );
        insertUi.run('ui-1', 'u-boosted', 'boost', now - 2000, '{}');
        insertUi.run('ui-2', 'u-overridden-boost', 'boost', now - 2000, '{}');
        insertUi.run(
          'ui-3',
          'u-overridden-boost',
          'unthumbs_up',
          now - 1000,
          '{}',
        );
        insertUi.run(
          'ui-4',
          'u-auto-hidden',
          'hide',
          now - 500,
          JSON.stringify({ auto: 1, reason: 'preference_model' }),
        );

        legacyDb
          .prepare(
            'INSERT INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            'u-pref-live',
            'topic:distributed-systems',
            'topic',
            'positive',
            3.75,
            6,
            now,
            'High signal',
            now,
          );
        legacyDb
          .prepare(
            'INSERT INTO user_preference_memory_archive (original_id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at, archive_reason, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            'u-pref-archived',
            'topic:crypto',
            'topic',
            'negative',
            2.2,
            4,
            now - 10_000,
            'Archived signal',
            now - 20_000,
            'user_deleted',
            now - 5_000,
          );
        legacyDb
          .prepare(
            'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
          )
          .run(
            'u-provider-1',
            'openai',
            'gpt-5-mini',
            'enc-ciphertext',
            'enc-nonce',
            now,
            now,
          );
      } finally {
        legacyDb.close();
      }

      closeDb();
      process.env.DATABASE_URL = upgradeDbPath;

      initializeDatabase();
      const upgraded = getDb();

      expect(
        upgraded
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
        21, 22, 23, 24, 156, 162, 172, 222, 223, 224, 225, 226, 227, 228, 229,
        230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243,
        244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257,
        258, 259, 260, 261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271,
        272, 273,
      ]);

      expect(
        upgraded
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_articles_recovery_uncleared_order', 'idx_articles_feed_recovery_uncleared_order', 'idx_user_interactions_visibility_active', 'idx_user_interactions_visibility_manual') ORDER BY name",
          )
          .pluck()
          .all(),
      ).toEqual([
        'idx_articles_feed_recovery_uncleared_order',
        'idx_articles_recovery_uncleared_order',
        'idx_user_interactions_visibility_active',
        'idx_user_interactions_visibility_manual',
      ]);

      expect(
        upgraded
          .prepare(
            'SELECT strength, raw_mass FROM user_preference_memory WHERE id = ?',
          )
          .get('u-pref-live'),
      ).toEqual({ strength: 1, raw_mass: 3.75 });
      expect(
        upgraded
          .prepare(
            'SELECT strength, raw_mass, archive_reason FROM user_preference_memory_archive WHERE original_id = ?',
          )
          .get('u-pref-archived'),
      ).toEqual({
        strength: 1,
        raw_mass: 2.2,
        archive_reason: 'user_deleted',
      });
      expect(
        upgraded
          .prepare(
            'SELECT provider_id, model_id, api_key_encrypted, enabled FROM provider_configs WHERE id = ?',
          )
          .get('u-provider-1'),
      ).toEqual({
        provider_id: 'openai',
        model_id: 'gpt-5-mini',
        api_key_encrypted: 'enc-ciphertext',
        enabled: 1,
      });

      expect(
        upgraded.prepare('SELECT id, boosted FROM articles ORDER BY id').all(),
      ).toEqual([
        { id: 'u-auto-hidden', boosted: 0 },
        { id: 'u-boosted', boosted: 1 },
        { id: 'u-overridden-boost', boosted: 0 },
      ]);

      expect(
        upgraded
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'poll_interval_mins'",
          )
          .pluck()
          .get(),
      ).toBe('30');
      expect(
        upgraded
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'ranking_rebuild_pending'",
          )
          .pluck()
          .get(),
      ).toBe('true');

      const { rebuildArticleHeuristicScores } =
        await import('#lib/server/preferences.ts');
      let repairCalls = 0;
      expect(
        runPendingRankingRepair(() => {
          repairCalls += 1;
          return rebuildArticleHeuristicScores();
        }),
      ).toBe(3);
      expect(repairCalls).toBe(1);
      expect(
        runPendingRankingRepair(() => {
          repairCalls += 1;
          return rebuildArticleHeuristicScores();
        }),
      ).toBe(0);
      expect(repairCalls).toBe(1);

      const {
        applyArticleState,
        getArticleState,
        listRecoveryArticles,
        undoArticleState,
      } = await import('#lib/server/article-state.ts');
      expect(getArticleState('u-boosted')).toMatchObject({
        thumbsUp: true,
        boosted: true,
        hidden: false,
      });
      expect(getArticleState('u-overridden-boost')).toMatchObject({
        thumbsUp: false,
        boosted: false,
      });
      const recoveryAfterUpgrade = listRecoveryArticles({
        reason: 'actionable',
        limit: 10,
      });
      expect(recoveryAfterUpgrade.reasonCounts).toEqual({
        actionable: 1,
        all: 1,
        preference_model: 1,
        filter_rule: 0,
        manual_hide: 0,
        rejected: 0,
        hide_on_open: 0,
      });
      expect(recoveryAfterUpgrade.articles.map((a) => a.id)).toEqual([
        'u-auto-hidden',
      ]);
      expect(recoveryAfterUpgrade.articles[0]?.hideReason).toBe(
        'preference_model',
      );

      // Verify post-upgrade state transitions and undo work cleanly on migrated rows.
      const boostedRecovery = applyArticleState({
        articleIds: ['u-auto-hidden'],
        action: 'boost',
      });
      expect(getArticleState('u-auto-hidden')).toMatchObject({
        thumbsUp: true,
        boosted: true,
        hidden: false,
      });
      undoArticleState(boostedRecovery.operationId);
      expect(getArticleState('u-auto-hidden')).toMatchObject({
        thumbsUp: false,
        boosted: false,
        hidden: true,
      });

      // Re-running initialization is idempotent.
      ensureDatabaseInitialized();
      initializeDatabase();
      expect(
        upgraded
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
        21, 22, 23, 24, 156, 162, 172, 222, 223, 224, 225, 226, 227, 228, 229,
        230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243,
        244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257,
        258, 259, 260, 261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271,
        272, 273,
      ]);
    } finally {
      closeDb();
      if (prevDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = prevDbUrl;
      }
      initializeDatabase();
      testDb.db = getDb();
      rmSync(upgradeDir, { recursive: true, force: true });
    }
  });
  it('upgrades a released v13 schema database to migration v172 while preserving feeds, articles, and encrypted secret round-trips', async () => {
    const { closeDb, registerDbFunctions } = await import('./index');
    const { protectFeedSecret, redactFeedSecrets, revealFeedSecret } =
      await import('../feed-auth');

    const upgradeDir = mkdtempSync(join(tmpdir(), 'feed-db-v13-upgrade-'));
    const v13DbPath = join(upgradeDir, 'released-v13.db');
    const previousDbUrl = process.env.DATABASE_URL;
    const now = Date.now();

    // Build a genuine released-schema (v13) SQLite database with all v1..v13 tables, indexes, and FTS5 triggers, minus v14+ changes
    try {
      closeDb();
      process.env.DATABASE_URL = v13DbPath;
      initializeDatabase();
      closeDb();
    } catch (err) {
      closeDb();
      throw err;
    }

    const seedDb = new Database(v13DbPath);
    try {
      registerDbFunctions(seedDb);
      seedDb.pragma('foreign_keys = OFF');
      seedDb.exec(`
        DROP TRIGGER IF EXISTS articles_normalized_title_after_insert;
        DROP TRIGGER IF EXISTS articles_normalized_title_after_update;
        DROP INDEX IF EXISTS idx_jobs_article_lookup;
        DROP INDEX IF EXISTS idx_articles_recovery_uncleared_order;
        DROP INDEX IF EXISTS idx_articles_feed_recovery_uncleared_order;
        DROP INDEX IF EXISTS idx_user_interactions_visibility_active;
        DROP INDEX IF EXISTS idx_user_interactions_visibility_manual;
        DROP INDEX IF EXISTS idx_articles_url;
        DROP INDEX IF EXISTS idx_articles_normalized_title;
        DROP INDEX IF EXISTS idx_article_ai_metadata_status_recency;
        ALTER TABLE articles DROP COLUMN body_origin;
        ALTER TABLE articles DROP COLUMN comments_url;
        ALTER TABLE articles DROP COLUMN normalized_title;
        ALTER TABLE article_ai_metadata DROP COLUMN provider_id;
        ALTER TABLE article_ai_metadata DROP COLUMN model_id;
        ALTER TABLE article_ai_metadata DROP COLUMN custom_base_url;
        ALTER TABLE feeds DROP COLUMN auth_username;
        ALTER TABLE feeds DROP COLUMN auth_password;
        ALTER TABLE feeds DROP COLUMN cookie_header;
        ALTER TABLE feeds DROP COLUMN user_agent;
        DROP TABLE IF EXISTS article_score_history;
        DELETE FROM schema_migrations WHERE version >= 14;
      `);
      seedDb.pragma('foreign_keys = ON');

      expect(
        seedDb
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);

      seedDb
        .prepare(
          `INSERT INTO feeds (
            id, url, title, category, enabled, fetch_full_text, css_selector, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 1, 1, '.article-body', ?, ?), (?, ?, ?, ?, 1, 0, '', ?, ?)`,
        )
        .run(
          'released-feed-1',
          'https://released.example.com/rss.xml',
          'Released Dispatch',
          'Tech',
          now,
          now,
          'released-reddit-feed',
          'https://www.reddit.com/r/programming',
          'r/programming',
          'Dev',
          now,
          now,
        );

      seedDb
        .prepare(
          `INSERT INTO articles (
            id, feed_id, guid, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at
          ) VALUES
            (?, ?, ?, ?, ?, ?, ?, 1, 1, 0, ?, ?, ?),
            (?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?, ?)`,
        )
        .run(
          'released-article-1',
          'released-feed-1',
          'rel-guid-1',
          'https://released.example.com/post-1',
          'Released Schema Upgrade Story',
          'Pre-upgrade summary',
          '<p>Pre-upgrade body</p>',
          now,
          now,
          now,
          'released-reddit-article-1',
          'released-reddit-feed',
          't3_rel1',
          'https://www.reddit.com/r/programming/comments/rel1/schema_upgrade_test/',
          'Reddit Thread Backfill Check',
          'Pre-upgrade thread summary',
          '<p>Thread body</p>',
          now,
          now,
          now,
        );

      seedDb
        .prepare(
          `INSERT INTO user_interactions (
            id, article_id, interaction_type, timestamp, metadata
          ) VALUES (?, ?, 'hide', ?, '{"auto":false}')`,
        )
        .run('released-interaction-1', 'released-reddit-article-1', now);

      seedDb
        .prepare(
          `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
           VALUES ('poll_interval_mins', '30', ?)`,
        )
        .run(now);

      const preUpgradeCols = (
        seedDb.pragma('table_info(feeds)') as Array<{ name: string }>
      ).map((col) => col.name);
      expect(preUpgradeCols).not.toContain('auth_username');
      expect(preUpgradeCols).not.toContain('auth_password');
      expect(preUpgradeCols).not.toContain('cookie_header');
      expect(preUpgradeCols).not.toContain('user_agent');
    } finally {
      seedDb.close();
    }

    try {
      closeDb();
      process.env.DATABASE_URL = v13DbPath;
      initializeDatabase();
      const upgradedDb = getDb();
      const expectedUpgradedVersions = [
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
        21, 22, 23, 24, 156, 162, 172, 222, 223, 224, 225, 226, 227, 228, 229,
        230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243,
        244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257,
        258, 259, 260, 261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271,
        272, 273,
      ];

      expect(
        upgradedDb
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual(expectedUpgradedVersions);

      const upgradedFeed = upgradedDb
        .prepare(
          `SELECT id, url, title, category, fetch_full_text, css_selector,
                  auth_username, auth_password, cookie_header, user_agent
           FROM feeds WHERE id = ?`,
        )
        .get('released-feed-1') as Record<string, unknown>;
      expect(upgradedFeed).toEqual({
        id: 'released-feed-1',
        url: 'https://released.example.com/rss.xml',
        title: 'Released Dispatch',
        category: 'Tech',
        fetch_full_text: 1,
        css_selector: '.article-body',
        auth_username: '',
        auth_password: '',
        cookie_header: '',
        user_agent: '',
      });

      expect(
        upgradedDb
          .prepare('SELECT id, read, saved FROM articles WHERE id = ?')
          .get('released-article-1'),
      ).toEqual({
        id: 'released-article-1',
        read: 1,
        saved: 1,
      });
      expect(
        upgradedDb
          .prepare('SELECT comments_url FROM articles WHERE id = ?')
          .get('released-reddit-article-1'),
      ).toEqual({
        comments_url:
          'https://www.reddit.com/r/programming/comments/rel1/schema_upgrade_test/',
      });
      expect(
        upgradedDb
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'poll_interval_mins'",
          )
          .pluck()
          .get(),
      ).toBe('30');
      expect(
        upgradedDb
          .prepare(
            'SELECT COUNT(*) FROM article_search WHERE article_search MATCH ?',
          )
          .pluck()
          .get('"Upgrade"'),
      ).toBe(2);

      // Verify upgraded table stores encrypted secrets and redacts masked responses
      upgradedDb
        .prepare(
          `UPDATE feeds
           SET auth_username = ?, auth_password = ?, cookie_header = ?, user_agent = ?
           WHERE id = ?`,
        )
        .run(
          'upgraded-reader',
          protectFeedSecret('upgraded-secret-password'),
          protectFeedSecret('sid=upgraded-cookie'),
          'UpgradedAgent/1.0',
          'released-feed-1',
        );

      const storedAfterWrite = upgradedDb
        .prepare(
          'SELECT auth_username, auth_password, cookie_header, user_agent FROM feeds WHERE id = ?',
        )
        .get('released-feed-1') as Record<string, string>;
      expect(storedAfterWrite.auth_password.startsWith('v1:')).toBe(true);
      expect(revealFeedSecret(storedAfterWrite.auth_password)).toBe(
        'upgraded-secret-password',
      );
      expect(revealFeedSecret(storedAfterWrite.cookie_header)).toBe(
        'sid=upgraded-cookie',
      );
      const { exportOpml } = await import('../opml');
      expect(redactFeedSecrets(storedAfterWrite)).toEqual({
        auth_username: 'upgraded-reader',
        has_auth_password: true,
        auth_password_unreadable: false,
        has_cookie_header: true,
        cookie_header_unreadable: false,
        has_custom_headers: false,
        custom_headers_unreadable: false,
        custom_header_names: [],
        user_agent: 'UpgradedAgent/1.0',
      });

      const exportedOpml = exportOpml();
      expect(exportedOpml).toContain(
        'xmlUrl="https://released.example.com/rss.xml"',
      );
      expect(exportedOpml).toContain('fmmUserAgent="UpgradedAgent/1.0"');
      expect(exportedOpml).toContain('fmmAuthUsername="upgraded-reader"');
      expect(exportedOpml).not.toContain('upgraded-secret-password');
      expect(exportedOpml).not.toContain('upgraded-cookie');
      expect(exportedOpml).not.toContain('CURLOPT_COOKIE');
      expect(exportedOpml).not.toContain('v1:');

      // Re-running initializeDatabase() on the already-upgraded v172 DB is idempotent and preserves encrypted values
      closeDb();
      initializeDatabase();
      const reopenedDb = getDb();
      expect(
        reopenedDb
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .pluck()
          .all(),
      ).toEqual(expectedUpgradedVersions);
      const reopenedSecretRow = reopenedDb
        .prepare(
          'SELECT auth_username, auth_password, cookie_header, user_agent FROM feeds WHERE id = ?',
        )
        .get('released-feed-1') as Record<string, string>;
      expect(revealFeedSecret(reopenedSecretRow.auth_password)).toBe(
        'upgraded-secret-password',
      );
      expect(revealFeedSecret(reopenedSecretRow.cookie_header)).toBe(
        'sid=upgraded-cookie',
      );
    } finally {
      closeDb();
      if (previousDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = previousDbUrl;
      }
      initializeDatabase();
      rmSync(upgradeDir, { recursive: true, force: true });
    }
  });

  it('upgrades a v222 database to v223 with webhook delivery and active job covering indexes idempotently', async () => {
    const { closeDb } = await import('./index');
    const upgradeDir = mkdtempSync(
      join(tmpdir(), 'feed-me-maybe-v223-upgrade-'),
    );
    const upgradeDbPath = join(upgradeDir, 'v222.db');
    const previousDbUrl = process.env.DATABASE_URL;

    const v223Indexes = [
      'idx_app_error_logs_source_created',
      'idx_jobs_active_delivery_lookup',
      'idx_jobs_active_webhook_lookup',
      'idx_webhook_deliveries_webhook_activity',
      'idx_webhook_deliveries_webhook_status_updated',
    ];

    try {
      closeDb();
      process.env.DATABASE_URL = upgradeDbPath;
      initializeDatabase();

      // Simulate a pre-v223 database by dropping the v223 indexes and migration record
      const seededDb = getDb();
      for (const indexName of v223Indexes) {
        seededDb.exec(`DROP INDEX IF EXISTS ${indexName}`);
      }
      seededDb
        .prepare('DELETE FROM schema_migrations WHERE version = 223')
        .run();
      expect(
        seededDb
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (${v223Indexes.map(() => '?').join(', ')})`,
          )
          .pluck()
          .all(...v223Indexes),
      ).toEqual([]);

      closeDb();
      initializeDatabase();
      const upgradedDb = getDb();

      expect(
        upgradedDb
          .prepare('SELECT name FROM schema_migrations WHERE version = 223')
          .pluck()
          .get(),
      ).toBe('webhook_delivery_and_job_covering_indexes');

      expect(
        upgradedDb
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (${v223Indexes.map(() => '?').join(', ')}) ORDER BY name`,
          )
          .pluck()
          .all(...v223Indexes),
      ).toEqual(v223Indexes);

      // Second startup must be idempotent
      closeDb();
      initializeDatabase();
      const reopenedDb = getDb();
      expect(
        reopenedDb
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (${v223Indexes.map(() => '?').join(', ')}) ORDER BY name`,
          )
          .pluck()
          .all(...v223Indexes),
      ).toEqual(v223Indexes);
    } finally {
      closeDb();
      if (previousDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = previousDbUrl;
      }
      initializeDatabase();
      rmSync(upgradeDir, { recursive: true, force: true });
    }
  });

  it('upgrades an existing database cleanly via migration 225 to create read_tokens and indexes', async () => {
    const { getDb } = await import('./index');
    const { initializeDatabase } = await import('./migrate');
    const db = getDb();

    db.exec(`
      DROP TABLE IF EXISTS read_tokens;
      DELETE FROM schema_migrations WHERE version = 225;
    `);

    initializeDatabase();

    expect(
      db
        .prepare(
          'SELECT version, name FROM schema_migrations WHERE version = 225',
        )
        .get(),
    ).toEqual({
      version: 225,
      name: 'read_tokens_and_outbound_syndication',
    });
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'read_tokens' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name",
        )
        .pluck()
        .all(),
    ).toEqual(['idx_read_tokens_created', 'idx_read_tokens_hash']);
  });

  it('upgrades idx_jobs_prunable_completed via migration 227 to include jev_process', async () => {
    const { getDb } = await import('./index');
    const { initializeDatabase } = await import('./migrate');
    const db = getDb();

    db.exec(`
      DROP INDEX IF EXISTS idx_jobs_prunable_completed;
      CREATE INDEX idx_jobs_prunable_completed
        ON jobs (completed_at)
        WHERE type IN ('feed_fetch', 'article_crawl', 'ai_process', 'webhook_deliver') AND status IN ('completed', 'failed');
      DELETE FROM schema_migrations WHERE version = 227;
    `);

    initializeDatabase();

    expect(
      db
        .prepare(
          'SELECT version, name FROM schema_migrations WHERE version = 227',
        )
        .get(),
    ).toEqual({
      version: 227,
      name: 'jobs_prunable_completed_include_jev_process',
    });
    const indexSql = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_jobs_prunable_completed'",
      )
      .pluck()
      .get() as string;
    expect(indexSql).toContain("'jev_process'");
  });

  it('executes migrations in ascending version order, rejects duplicates, and recovers interrupted upgrades', async () => {
    const { getDb } = await import('./index');
    const { initializeDatabase, runVersionedMigrations, sortMigrations } =
      await import('./migrate');

    // 1. Fresh DB inserts schema_migrations in strictly ascending rowid order
    const freshHandle = createTestDb('feed-me-maybe-asc-migrations-');
    try {
      const byRowid = freshHandle.db
        .prepare('SELECT version FROM schema_migrations ORDER BY rowid')
        .pluck()
        .all() as number[];
      const byVersion = freshHandle.db
        .prepare('SELECT version FROM schema_migrations ORDER BY version')
        .pluck()
        .all() as number[];
      expect(byRowid).toEqual(byVersion);
      expect(byRowid.indexOf(223)).toBeLessThan(byRowid.indexOf(224));
      expect(byRowid.indexOf(156)).toBeLessThan(byRowid.indexOf(224));
    } finally {
      freshHandle.cleanup();
    }

    // 2. sortMigrations returns a sorted shallow copy and rejects duplicate versions
    const unsorted = [
      { version: 902, name: 'second', apply: () => {} },
      { version: 901, name: 'first', apply: () => {} },
    ];
    const sorted = sortMigrations(unsorted);
    expect(sorted.map((m) => m.version)).toEqual([901, 902]);
    expect(unsorted.map((m) => m.version)).toEqual([902, 901]);
    expect(() =>
      sortMigrations([
        { version: 901, name: 'a', apply: () => {} },
        { version: 901, name: 'b', apply: () => {} },
      ]),
    ).toThrow(/Duplicate schema migration version: 901/);

    // 3. runVersionedMigrations sorts out-of-order lists before applying
    const appliedOrder: number[] = [];
    const customHandle = createTestDb('feed-me-maybe-custom-migrations-');
    try {
      runVersionedMigrations([
        {
          version: 9002,
          name: 'custom_second',
          apply: () => {
            appliedOrder.push(9002);
          },
        },
        {
          version: 9001,
          name: 'custom_first',
          apply: () => {
            appliedOrder.push(9001);
          },
        },
      ]);
      expect(appliedOrder).toEqual([9001, 9002]);
      expect(() =>
        runVersionedMigrations([
          { version: 9003, name: 'dup_a', apply: () => {} },
          { version: 9003, name: 'dup_b', apply: () => {} },
        ]),
      ).toThrow(/Duplicate schema migration version: 9003/);
    } finally {
      customHandle.cleanup();
    }

    // 4. Interrupted upgrade with 224 present but 156..223 missing applies missing
    //    lower-numbered migrations in ascending order without re-running 224
    const db = getDb();
    const v224Before = db
      .prepare('SELECT applied_at FROM schema_migrations WHERE version = 224')
      .get() as { applied_at: number };
    db.prepare(
      'DELETE FROM schema_migrations WHERE version IN (156, 162, 172, 222, 223)',
    ).run();

    initializeDatabase();

    const restoredVersions = db
      .prepare(
        'SELECT version FROM schema_migrations WHERE version IN (156, 162, 172, 222, 223) ORDER BY rowid',
      )
      .pluck()
      .all() as number[];
    expect(restoredVersions).toEqual([156, 162, 172, 222, 223]);
    const v224After = db
      .prepare('SELECT applied_at FROM schema_migrations WHERE version = 224')
      .get() as { applied_at: number };
    expect(v224After.applied_at).toBe(v224Before.applied_at);
  });

  it('recreates idx_articles_state_watermark without updated_at when dropped after v226', async () => {
    const { getDb } = await import('./index');
    const { initializeDatabase } = await import('./migrate');
    const db = getDb();

    db.exec('DROP INDEX IF EXISTS idx_articles_state_watermark');
    expect(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_articles_state_watermark'",
        )
        .get(),
    ).toBeUndefined();

    initializeDatabase();

    const indexSql = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_articles_state_watermark'",
      )
      .pluck()
      .get() as string | undefined;
    expect(indexSql).toBeDefined();
    expect(indexSql).not.toMatch(/updated_at/i);
    expect(indexSql).toContain('saved_at');
  });

  it('rolls back FTS5 trigger repair atomically when trigger recreation fails', async () => {
    const { registerDbFunctions } = await import('./index');
    const { repairPostV18MetadataAndSearchTitles } = await import('./migrate');
    const memDb = new Database(':memory:');
    try {
      registerDbFunctions(memDb);
      memDb.exec(`
        CREATE TABLE article_ai_metadata (
          id TEXT PRIMARY KEY,
          article_id TEXT NOT NULL,
          analysis_status TEXT NOT NULL DEFAULT 'ready',
          summary TEXT DEFAULT '',
          created_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE articles (
          id TEXT PRIMARY KEY,
          feed_id TEXT NOT NULL,
          title TEXT DEFAULT '',
          author TEXT DEFAULT '',
          summary TEXT DEFAULT '',
          content TEXT DEFAULT '',
          categories TEXT DEFAULT ''
        );
        CREATE TABLE article_search_map (
          fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          article_id TEXT NOT NULL UNIQUE
        );
        CREATE VIRTUAL TABLE article_search USING fts5(
          article_id UNINDEXED,
          title,
          author,
          summary,
          content,
          feed_title,
          category
        );
        CREATE TRIGGER articles_search_after_insert
        AFTER INSERT ON articles
        BEGIN
          SELECT 1;
        END;
        CREATE TRIGGER articles_search_after_update
        AFTER UPDATE OF title ON articles
        BEGIN
          SELECT 2;
        END;
        CREATE TRIGGER articles_search_after_delete
        AFTER DELETE ON articles
        BEGIN
          SELECT 3;
        END;
      `);

      // feeds table is absent, so recreating feeds_search_after_update fails
      // after the four DROP TRIGGER statements and three article triggers execute.
      expect(() => repairPostV18MetadataAndSearchTitles(memDb)).toThrow(
        /no such table:.*feeds/i,
      );

      const triggers = memDb
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
        )
        .all() as Array<{ name: string; sql: string }>;
      expect(triggers.map((t) => t.name)).toEqual([
        'articles_search_after_delete',
        'articles_search_after_insert',
        'articles_search_after_update',
      ]);
      expect(
        triggers.find((t) => t.name === 'articles_search_after_insert')?.sql,
      ).toContain('SELECT 1');
    } finally {
      memDb.close();
    }
  });

  it('upgrades operational retention indexes via migration 229 and remains idempotent across restarts', async () => {
    const { getDb } = await import('./index');
    const { initializeDatabase } = await import('./migrate');
    const db = getDb();

    db.exec(`
      DROP INDEX IF EXISTS idx_fetch_logs_prunable_created;
      DROP INDEX IF EXISTS idx_fetch_logs_feed_success_completed;
      DROP INDEX IF EXISTS idx_webhook_deliveries_completed;
      CREATE INDEX idx_webhook_deliveries_completed
        ON webhook_deliveries (completed_at);
      DROP INDEX IF EXISTS idx_jobs_prunable_completed;
      CREATE INDEX idx_jobs_prunable_completed
        ON jobs (completed_at)
        WHERE type IN ('feed_fetch', 'article_crawl', 'ai_process', 'webhook_deliver', 'jev_process') AND status IN ('completed', 'failed');
      DELETE FROM schema_migrations WHERE version = 229;
    `);

    initializeDatabase();
    // Second startup must remain idempotent
    initializeDatabase();

    expect(
      db
        .prepare(
          'SELECT version, name FROM schema_migrations WHERE version = 229',
        )
        .get(),
    ).toEqual({
      version: 229,
      name: 'operational_history_retention_indexes',
    });

    const getIndexSql = (name: string) =>
      db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
        )
        .pluck()
        .get(name) as string | undefined;

    expect(getIndexSql('idx_fetch_logs_prunable_created')).toContain(
      "status NOT IN ('pending', 'fetching')",
    );
    expect(getIndexSql('idx_fetch_logs_feed_success_completed')).toContain(
      "status = 'success'",
    );
    expect(getIndexSql('idx_webhook_deliveries_completed')).toContain('CASE');
    expect(getIndexSql('idx_webhook_deliveries_completed')).toContain(
      "status IN ('delivered', 'failed')",
    );
    expect(getIndexSql('idx_jobs_prunable_completed')).toContain(
      '(status, completed_at)',
    );
    expect(getIndexSql('idx_jobs_prunable_completed')).toContain(
      "'jev_process'",
    );
  });

  it('prunes operational history without full table scans before and after ANALYZE while preserving retention rules', async () => {
    const { getDb } = await import('./index');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const db = getDb();
    const now = 1_750_000_000_000;
    const dayMs = 24 * 60 * 60 * 1000;
    const fortyDaysAgo = now - 40 * dayMs;
    const thirtyFiveDaysAgo = now - 35 * dayMs;
    const thirtyOneDaysAgo = now - 31 * dayMs;

    // Seed feeds, fetch logs (including same-ms tie-break by rowid), webhooks, deliveries (including NULL completed_at), articles, and jobs
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('ret-feed-1', 'https://ret-1.example/rss', 'Retention Feed 1', 1, ?, ?),
              ('ret-feed-empty', 'https://ret-empty.example/rss', 'Empty Feed', 1, ?, ?)`,
    ).run(fortyDaysAgo, fortyDaysAgo, fortyDaysAgo, fortyDaysAgo);

    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, completed_at, created_at)
       VALUES ('ret-ffl-old-err', 'ret-feed-1', 'error', ?, ?, ?),
              ('ret-ffl-old-ok-1', 'ret-feed-1', 'success', ?, ?, ?),
              ('ret-ffl-newest-ok', 'ret-feed-1', 'success', ?, ?, ?),
              ('ret-ffl-tie-newer-rowid', 'ret-feed-1', 'error', ?, ?, ?)`,
    ).run(
      fortyDaysAgo,
      fortyDaysAgo,
      fortyDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyOneDaysAgo,
      thirtyOneDaysAgo,
      thirtyOneDaysAgo,
      thirtyOneDaysAgo,
      thirtyOneDaysAgo,
      thirtyOneDaysAgo,
    );

    db.prepare(
      `INSERT INTO webhooks (id, url, name, events, enabled, created_at, updated_at)
       VALUES ('ret-hook-1', 'https://ret-hook.example/wh', 'Retention Hook', '["article.saved"]', 1, ?, ?),
              ('ret-hook-empty', 'https://ret-hook-empty.example/wh', 'Empty Hook', '["article.saved"]', 1, ?, ?)`,
    ).run(fortyDaysAgo, fortyDaysAgo, fortyDaysAgo, fortyDaysAgo);

    db.prepare(
      `INSERT INTO webhook_deliveries (id, webhook_id, job_id, event_type, payload, status, attempts, max_attempts, completed_at, created_at, updated_at)
       VALUES ('ret-wd-null-completed-old', 'ret-hook-1', NULL, 'article.saved', '{}', 'failed', 4, 4, NULL, ?, ?),
              ('ret-wd-old-ok', 'ret-hook-1', NULL, 'article.saved', '{}', 'delivered', 1, 4, ?, ?, ?),
              ('ret-wd-latest-ok', 'ret-hook-1', NULL, 'article.saved', '{}', 'delivered', 1, 4, ?, ?, ?),
              ('ret-wd-latest-fail-null', 'ret-hook-1', NULL, 'article.saved', '{}', 'failed', 4, 4, NULL, ?, ?)`,
    ).run(
      fortyDaysAgo,
      fortyDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyOneDaysAgo - 1000,
      thirtyOneDaysAgo - 1000,
      thirtyOneDaysAgo - 1000,
      thirtyOneDaysAgo,
      thirtyOneDaysAgo,
    );

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, fetched_at, read, saved, jev_score, created_at, updated_at)
       VALUES ('ret-art-1', 'ret-feed-1', 'https://ret-1.example/a1', 'Retention Article', 'Summary', '<p>Summary</p>', 'summary', ?, 0, 0, NULL, ?, ?)`,
    ).run(fortyDaysAgo, fortyDaysAgo, fortyDaysAgo);

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, completed_at, created_at)
       VALUES ('ret-job-old-fetch', 'feed_fetch', 'completed', '{"feedId":"ret-feed-1"}', '{}', ?, ?),
              ('ret-job-crawl-tombstone', 'article_crawl', 'completed', '{"articleId":"ret-art-1"}', '{"upgraded":false}', ?, ?),
              ('ret-job-jev-tombstone', 'jev_process', 'completed', '{"articleId":"ret-art-1","backfill":true}', '{"processed":1}', ?, ?)`,
    ).run(
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
    );

    const origPrepare = db.prepare.bind(db);
    const capturedSqls: string[] = [];
    const prepSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      if (!sql.trim().startsWith('EXPLAIN')) {
        capturedSqls.push(sql);
      }
      return origPrepare(sql);
    }) as typeof db.prepare);

    try {
      pruneOperationalHistory(now);
    } finally {
      prepSpy.mockRestore();
    }

    // No UPDATE articles scan inside pruneOperationalHistory
    expect(capturedSqls.some((sql) => /UPDATE\s+articles/i.test(sql))).toBe(
      false,
    );

    const fflSql = capturedSqls.find((sql) =>
      sql.includes('DELETE FROM feed_fetch_logs'),
    );
    const wdSql = capturedSqls.find((sql) =>
      sql.includes('DELETE FROM webhook_deliveries'),
    );
    const jobsSql = capturedSqls.find((sql) =>
      sql.includes('DELETE FROM jobs'),
    );
    expect(fflSql).toBeDefined();
    expect(wdSql).toBeDefined();
    expect(jobsSql).toBeDefined();

    const cutoff = now - 30 * dayMs;
    const assertIndexedPlans = () => {
      const fflPlan = (
        db.prepare(`EXPLAIN QUERY PLAN ${fflSql!}`).all(cutoff) as Array<{
          detail: string;
        }>
      ).map((r) => r.detail);
      expect(
        fflPlan.some((d) => d.includes('idx_fetch_logs_prunable_created')),
      ).toBe(true);
      expect(
        fflPlan.some((d) => d.includes('idx_fetch_logs_feed_created')),
      ).toBe(true);
      expect(
        fflPlan.some((d) =>
          d.includes('idx_fetch_logs_feed_success_completed'),
        ),
      ).toBe(true);
      expect(
        fflPlan.some((d) => /^SCAN (?:feed_fetch_logs|ffl)\b/.test(d)),
      ).toBe(false);

      const wdPlan = (
        db.prepare(`EXPLAIN QUERY PLAN ${wdSql!}`).all(cutoff) as Array<{
          detail: string;
        }>
      ).map((r) => r.detail);
      expect(
        wdPlan.some((d) => d.includes('idx_webhook_deliveries_completed')),
      ).toBe(true);
      expect(
        wdPlan.some((d) => /^SCAN (?:webhook_deliveries|wd)\b/.test(d)),
      ).toBe(false);

      const jobsPlan = (
        db.prepare(`EXPLAIN QUERY PLAN ${jobsSql!}`).all(cutoff) as Array<{
          detail: string;
        }>
      ).map((r) => r.detail);
      expect(
        jobsPlan.some((d) => d.includes('idx_jobs_prunable_completed')),
      ).toBe(true);
      expect(jobsPlan.some((d) => /^SCAN jobs\b/.test(d))).toBe(false);
    };

    assertIndexedPlans();

    // Seed realistic recent rows so ANALYZE reflects a populated database rather than a 2-row table
    const insertRecentLog = db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, completed_at, created_at)
       VALUES (?, 'ret-feed-1', 'success', ?, ?, ?)`,
    );
    const insertRecentDelivery = db.prepare(
      `INSERT INTO webhook_deliveries (id, webhook_id, job_id, event_type, payload, status, attempts, max_attempts, completed_at, created_at, updated_at)
       VALUES (?, 'ret-hook-1', NULL, 'article.saved', '{}', 'delivered', 1, 4, ?, ?, ?)`,
    );
    const insertRecentJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, completed_at, created_at)
       VALUES (?, 'feed_fetch', 'completed', '{"feedId":"ret-feed-1"}', '{}', ?, ?)`,
    );
    for (let i = 0; i < 60; i++) {
      const ts = now - dayMs + i * 1_000;
      insertRecentLog.run(`ret-recent-ffl-${i}`, ts, ts, ts);
      insertRecentDelivery.run(`ret-recent-wd-${i}`, ts, ts, ts);
      insertRecentJob.run(`ret-recent-job-${i}`, ts, ts);
    }
    db.exec('ANALYZE');
    assertIndexedPlans();
    db.exec(`
      DELETE FROM feed_fetch_logs WHERE id LIKE 'ret-recent-ffl-%';
      DELETE FROM webhook_deliveries WHERE id LIKE 'ret-recent-wd-%';
      DELETE FROM jobs WHERE id LIKE 'ret-recent-job-%';
    `);

    // Retention rules verified:
    // - feed_fetch_logs keeps newest overall by rowid DESC + newest success
    expect(
      db
        .prepare(
          "SELECT id FROM feed_fetch_logs WHERE feed_id = 'ret-feed-1' ORDER BY id",
        )
        .pluck()
        .all(),
    ).toEqual(['ret-ffl-newest-ok', 'ret-ffl-tie-newer-rowid']);

    // - webhook_deliveries prunes old NULL completed_at row and old delivered row,
    //   retains newest terminal (even with NULL completed_at) and newest delivered
    expect(
      db
        .prepare(
          "SELECT id FROM webhook_deliveries WHERE webhook_id = 'ret-hook-1' ORDER BY id",
        )
        .pluck()
        .all(),
    ).toEqual(['ret-wd-latest-fail-null', 'ret-wd-latest-ok']);

    // - jobs prunes old feed_fetch while keeping article_crawl tombstones
    expect(
      db
        .prepare("SELECT id FROM jobs WHERE id LIKE 'ret-job-%' ORDER BY id")
        .pluck()
        .all(),
    ).toEqual(['ret-job-crawl-tombstone']);
  });

  it('creates and recreates partial AI backfill index in migration 233 and initializeDatabase()', () => {
    const db = getDb();
    const expectedIndexes = ['idx_articles_ai_unread_backfill'];

    const readIndexNames = () =>
      db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'index' AND name IN (?)
           ORDER BY name`,
        )
        .pluck()
        .all(...expectedIndexes);

    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 233')
        .get(),
    ).toEqual({ name: 'backfill_partial_indexes' });
    expect(readIndexNames()).toEqual(expectedIndexes);

    // Dropping the index and re-running initializeDatabase() must recreate it.
    db.exec(`
      DROP INDEX idx_articles_ai_unread_backfill;
    `);
    expect(readIndexNames()).toEqual([]);
    db.prepare('DELETE FROM schema_migrations WHERE version = 233').run();

    initializeDatabase();
    expect(readIndexNames()).toEqual(expectedIndexes);
  });

  it('adds nullable language columns to feeds and articles in migration 234 idempotently', () => {
    const db = getDb();

    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 234')
        .get(),
    ).toEqual({ name: 'feed_and_article_language' });

    const readColumn = (table: 'feeds' | 'articles') =>
      (
        db.pragma(`table_info(${table})`) as Array<{
          name: string;
          type: string;
          notnull: number;
          dflt_value: string | null;
        }>
      ).find((col) => col.name === 'language');

    expect(readColumn('feeds')).toMatchObject({
      name: 'language',
      type: 'TEXT',
      notnull: 0,
      dflt_value: null,
    });
    expect(readColumn('articles')).toMatchObject({
      name: 'language',
      type: 'TEXT',
      notnull: 0,
      dflt_value: null,
    });

    // Re-running migration 234 after clearing its ledger row must be idempotent.
    db.prepare('DELETE FROM schema_migrations WHERE version = 234').run();
    expect(() => initializeDatabase()).not.toThrow();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 234')
        .get(),
    ).toEqual({ name: 'feed_and_article_language' });
    expect(readColumn('feeds')).toBeDefined();
    expect(readColumn('articles')).toBeDefined();
  });

  it('adds nullable enclosure columns to articles in migration 235 idempotently', () => {
    const db = getDb();

    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 235')
        .get(),
    ).toEqual({ name: 'article_enclosures' });

    const readArticleColumn = (name: string) =>
      (
        db.pragma('table_info(articles)') as Array<{
          name: string;
          type: string;
          notnull: number;
          dflt_value: string | null;
        }>
      ).find((col) => col.name === name);

    expect(readArticleColumn('enclosure_url')).toMatchObject({
      name: 'enclosure_url',
      type: 'TEXT',
      notnull: 0,
      dflt_value: null,
    });
    expect(readArticleColumn('enclosure_type')).toMatchObject({
      name: 'enclosure_type',
      type: 'TEXT',
      notnull: 0,
      dflt_value: null,
    });
    expect(readArticleColumn('enclosure_kind')).toMatchObject({
      name: 'enclosure_kind',
      type: 'TEXT',
      notnull: 0,
      dflt_value: null,
    });
    expect(readArticleColumn('enclosure_length')).toMatchObject({
      name: 'enclosure_length',
      type: 'INTEGER',
      notnull: 0,
      dflt_value: null,
    });

    // Re-running migration 235 after clearing its ledger row must be idempotent.
    db.prepare('DELETE FROM schema_migrations WHERE version = 235').run();
    expect(() => initializeDatabase()).not.toThrow();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 235')
        .get(),
    ).toEqual({ name: 'article_enclosures' });
    expect(readArticleColumn('enclosure_url')).toBeDefined();
    expect(readArticleColumn('enclosure_type')).toBeDefined();
    expect(readArticleColumn('enclosure_kind')).toBeDefined();
    expect(readArticleColumn('enclosure_length')).toBeDefined();
  });

  it('adds block_rules and keep_rules columns to feeds in migration 236 idempotently', () => {
    const db = getDb();

    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 236')
        .get(),
    ).toEqual({ name: 'feed_filter_rules' });

    const readFeedColumn = (name: string) =>
      (
        db.pragma('table_info(feeds)') as Array<{
          name: string;
          type: string;
          notnull: number;
          dflt_value: string | null;
        }>
      ).find((col) => col.name === name);

    expect(readFeedColumn('block_rules')).toMatchObject({
      name: 'block_rules',
      type: 'TEXT',
      notnull: 0,
      dflt_value: "''",
    });
    expect(readFeedColumn('keep_rules')).toMatchObject({
      name: 'keep_rules',
      type: 'TEXT',
      notnull: 0,
      dflt_value: "''",
    });

    // Re-running migration 236 after clearing its ledger row must be idempotent.
    db.prepare('DELETE FROM schema_migrations WHERE version = 236').run();
    expect(() => initializeDatabase()).not.toThrow();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 236')
        .get(),
    ).toEqual({ name: 'feed_filter_rules' });
    expect(readFeedColumn('block_rules')).toBeDefined();
    expect(readFeedColumn('keep_rules')).toBeDefined();
  });

  it('adds idx_articles_canonical_url and idx_articles_external_url in migration 239 idempotently and uses idx_articles_canonical_url after ANALYZE', async () => {
    const { getDb } = await import('./index');
    const { initializeDatabase } = await import('./migrate');
    initializeDatabase();
    const db = getDb();

    const listArticleIndexes = () =>
      (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'articles'",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);

    expect(listArticleIndexes()).toContain('idx_articles_external_url');
    expect(listArticleIndexes()).toContain('idx_articles_canonical_url');

    // Re-running migration 239 after dropping indexes and ledger row must recreate them idempotently.
    db.exec(`
      DROP INDEX IF EXISTS idx_articles_external_url;
      DROP INDEX IF EXISTS idx_articles_canonical_url;
      DELETE FROM schema_migrations WHERE version = 239;
    `);
    expect(() => initializeDatabase()).not.toThrow();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 239')
        .get(),
    ).toEqual({ name: 'articles_canonical_url_index' });
    expect(listArticleIndexes()).toContain('idx_articles_external_url');
    expect(listArticleIndexes()).toContain('idx_articles_canonical_url');

    // Reapply the exact-key replacement to the legacy index created by 239.
    db.exec('DELETE FROM schema_migrations WHERE version = 264');
    initializeDatabase();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('canon-feed', 'https://canon.example/rss', 'Canon Feed', 1, ?, ?)`,
    ).run(now, now);
    const insertArticle = db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, external_url, title,
        published_at, fetched_at, created_at, updated_at
      ) VALUES (?, 'canon-feed', ?, ?, ?, 'Title', ?, ?, ?, ?)`,
    );
    for (let i = 0; i < 120; i += 1) {
      insertArticle.run(
        `canon-art-${i}`,
        `canon-art-${i}`,
        `https://example.com/post-${i}`,
        i % 3 === 0 ? `https://ext.example.com/story-${i}` : '',
        now - i * 1_000,
        now - i * 1_000,
        now,
        now,
      );
    }
    db.exec('ANALYZE');

    const plan = (
      db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT id FROM articles WHERE story_key = ?',
        )
        .all('url:https://ext.example.com/story-0') as Array<{ detail: string }>
    )
      .map((r) => r.detail)
      .join(' | ');
    expect(plan).toContain('idx_articles_canonical_url');
  });

  it('adds nullable enclosure_duration_seconds column to articles in migration 240 idempotently', () => {
    const db = getDb();

    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 240')
        .get(),
    ).toEqual({ name: 'article_enclosure_duration' });

    const readArticleColumn = (name: string) =>
      (
        db.pragma('table_info(articles)') as Array<{
          name: string;
          type: string;
          notnull: number;
          dflt_value: string | null;
        }>
      ).find((col) => col.name === name);

    expect(readArticleColumn('enclosure_duration_seconds')).toMatchObject({
      name: 'enclosure_duration_seconds',
      type: 'INTEGER',
      notnull: 0,
      dflt_value: null,
    });

    // Re-running migration 240 after clearing its ledger row must be idempotent.
    db.prepare('DELETE FROM schema_migrations WHERE version = 240').run();
    expect(() => initializeDatabase()).not.toThrow();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 240')
        .get(),
    ).toEqual({ name: 'article_enclosure_duration' });
    expect(readArticleColumn('enclosure_duration_seconds')).toBeDefined();
  });

  it('adds nullable reading_time_minutes in migration 241 and preserves existing rows', () => {
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('rt-mig-feed', 'https://rt-mig.example/rss', 'RT Mig Feed', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
       VALUES ('rt-mig-art', 'rt-mig-feed', 'rt-mig-art', 'https://rt-mig.example/1', 'Existing Row', 'Summary', '<p>Body</p>', 'full', ?, ?, ?)`,
    ).run(now, now, now);

    // Simulate an existing database at version 240 before migration 241 runs.
    db.exec(`
      ALTER TABLE articles DROP COLUMN reading_time_minutes;
      DELETE FROM schema_migrations WHERE version = 241;
    `);
    expect(
      (db.pragma('table_info(articles)') as Array<{ name: string }>).some(
        (col) => col.name === 'reading_time_minutes',
      ),
    ).toBe(false);

    expect(() => initializeDatabase()).not.toThrow();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 241')
        .get(),
    ).toEqual({ name: 'article_reading_time_minutes' });
    expect(
      (
        db.pragma('table_info(articles)') as Array<{
          name: string;
          type: string;
          notnull: number;
        }>
      ).find((col) => col.name === 'reading_time_minutes'),
    ).toEqual(
      expect.objectContaining({
        name: 'reading_time_minutes',
        type: 'INTEGER',
        notnull: 0,
      }),
    );
    expect(
      db
        .prepare(
          'SELECT title, reading_time_minutes FROM articles WHERE id = ?',
        )
        .get('rt-mig-art'),
    ).toEqual({ title: 'Existing Row', reading_time_minutes: null });
  });

  it('adds feeds.auto_mark_read_days in migration 242 idempotently and preserves the global zero default', () => {
    const db = getDb();
    const readFeedColumn = () =>
      (
        db.prepare('PRAGMA table_info(feeds)').all() as Array<{
          name: string;
          type: string;
          notnull: number;
        }>
      ).find((col) => col.name === 'auto_mark_read_days');

    expect(readFeedColumn()).toMatchObject({
      name: 'auto_mark_read_days',
      type: 'INTEGER',
      notnull: 0,
    });
    expect(
      db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'auto_mark_read_days'",
        )
        .get(),
    ).toEqual({ value: '0' });

    // Re-running migration 242 after clearing its ledger row must remain idempotent.
    db.prepare('DELETE FROM schema_migrations WHERE version = 242').run();
    expect(() => initializeDatabase()).not.toThrow();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 242')
        .get(),
    ).toEqual({ name: 'feed_auto_mark_read_days' });
    expect(readFeedColumn()).toBeDefined();
  });

  it('upgrades a populated v239 database through v251, survives restart replay, and preserves integrity and data', async () => {
    const upgradeHandle = createTestDb('feed-db-v239-through-v251-');
    const { closeDb } = await import('./index');
    try {
      const legacyDb = upgradeHandle.db;
      legacyDb.exec(`
        ALTER TABLE articles DROP COLUMN enclosure_duration_seconds;
        ALTER TABLE articles DROP COLUMN reading_time_minutes;
        ALTER TABLE articles DROP COLUMN content_updated_at;
        ALTER TABLE articles DROP COLUMN revision_count;
        DROP INDEX IF EXISTS idx_articles_feed_snoozed;
        ALTER TABLE articles DROP COLUMN snoozed_until;
        ALTER TABLE feeds DROP COLUMN auto_mark_read_days;
        ALTER TABLE feeds DROP COLUMN mark_read_rules;
        ALTER TABLE feeds DROP COLUMN auto_save_rules;
        ALTER TABLE feeds DROP COLUMN snoozed_until;
        DROP TABLE article_highlights;
        DROP TABLE article_tags;
        DROP TABLE article_revisions;
        DROP TABLE opml_subscriptions;
        DELETE FROM schema_migrations WHERE version >= 240;
      `);

      const now = Date.now();
      legacyDb
        .prepare(
          `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
           VALUES ('upgrade-v239-feed', 'https://upgrade.example/rss', 'Upgrade Feed', 1, ?, ?)`,
        )
        .run(now, now);
      legacyDb
        .prepare(
          `INSERT INTO articles (
             id, feed_id, guid, url, title, fetched_at, read, saved,
             created_at, updated_at
           ) VALUES (
             'upgrade-v239-article', 'upgrade-v239-feed', 'upgrade-v239-article',
             'https://upgrade.example/article', 'Preserve This Article', ?, 0, 1, ?, ?
           )`,
        )
        .run(now, now, now);

      closeDb();
      initializeDatabase();
      const upgradedDb = getDb();
      const migrationVersions = upgradedDb
        .prepare(
          'SELECT version FROM schema_migrations WHERE version >= 240 ORDER BY version',
        )
        .pluck()
        .all();
      expect(migrationVersions).toEqual([
        240, 241, 242, 243, 244, 245, 246, 247, 248, 249, 250, 251, 252, 253,
        254, 255, 256, 257, 258, 259, 260, 261, 262, 263, 264, 265, 266, 267,
        268, 269, 270, 271, 272, 273,
      ]);
      expect(
        upgradedDb
          .prepare(
            `SELECT a.title, a.read, a.saved, a.enclosure_duration_seconds,
                    a.reading_time_minutes, a.content_updated_at, a.revision_count, a.snoozed_until AS article_snoozed_until,
                    f.auto_mark_read_days, f.snoozed_until, f.mark_read_rules, f.auto_save_rules
             FROM articles a JOIN feeds f ON f.id = a.feed_id
             WHERE a.id = 'upgrade-v239-article'`,
          )
          .get(),
      ).toEqual({
        title: 'Preserve This Article',
        read: 0,
        saved: 1,
        enclosure_duration_seconds: null,
        reading_time_minutes: null,
        content_updated_at: null,
        revision_count: 0,
        article_snoozed_until: null,
        auto_mark_read_days: null,
        snoozed_until: null,
        mark_read_rules: '',
        auto_save_rules: '',
      });
      expect(upgradedDb.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(upgradedDb.pragma('foreign_key_check')).toEqual([]);
      expect(
        upgradedDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_article_revisions_article_captured'",
          )
          .get(),
      ).toEqual({ name: 'idx_article_revisions_article_captured' });
      upgradedDb
        .prepare(
          `INSERT INTO opml_subscriptions (id, url, created_at, updated_at)
         VALUES (?, ?, ?, ?)`,
        )
        .run('upgrade-list', 'https://upgrade.example/list.opml', now, now);
      upgradedDb
        .prepare('UPDATE articles SET snoozed_until = ? WHERE id = ?')
        .run(now + 60000, 'upgrade-v239-article');
      upgradedDb
        .prepare(
          `INSERT INTO article_revisions (id, article_id, title, summary, content, captured_at)
           VALUES ('upgrade-v248-rev', 'upgrade-v239-article', 'Preserve This Article', 'Prior summary', '<p>Prior body</p>', ?)`,
        )
        .run(now + 1000);

      closeDb();
      initializeDatabase();
      const restartedDb = getDb();
      expect(
        restartedDb
          .prepare('SELECT enabled FROM opml_subscriptions WHERE id = ?')
          .pluck()
          .get('upgrade-list'),
      ).toBe(1);
      expect(
        restartedDb
          .prepare('SELECT snoozed_until FROM articles WHERE id = ?')
          .pluck()
          .get('upgrade-v239-article'),
      ).toBe(now + 60000);
      expect(restartedDb.pragma('index_list(opml_subscriptions)')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'idx_opml_subscriptions_enabled_synced',
          }),
        ]),
      );

      expect(
        restartedDb
          .prepare(
            'SELECT version FROM schema_migrations WHERE version >= 240 ORDER BY version',
          )
          .pluck()
          .all(),
      ).toEqual([
        240, 241, 242, 243, 244, 245, 246, 247, 248, 249, 250, 251, 252, 253,
        254, 255, 256, 257, 258, 259, 260, 261, 262, 263, 264, 265, 266, 267,
        268, 269, 270, 271, 272, 273,
      ]);
      expect(
        restartedDb
          .prepare('SELECT COUNT(*) FROM articles WHERE id = ?')
          .pluck()
          .get('upgrade-v239-article'),
      ).toBe(1);
      expect(
        restartedDb
          .prepare(
            'SELECT id, title FROM article_revisions WHERE article_id = ?',
          )
          .get('upgrade-v239-article'),
      ).toEqual({
        id: 'upgrade-v248-rev',
        title: 'Preserve This Article',
      });
      expect(restartedDb.pragma('integrity_check', { simple: true })).toBe(
        'ok',
      );
      expect(restartedDb.pragma('foreign_key_check')).toEqual([]);
    } finally {
      upgradeHandle.cleanup();
    }
  });

  it('upgrades a populated v249 database through migration 250 (opml_subscriptions) and 251 (article_snoozed_until), survives startup replay, and preserves existing rows and both indexes', async () => {
    const upgradeHandle = createTestDb('feed-db-v249-opml-upgrade-');
    const { closeDb } = await import('./index');
    try {
      const legacyDb = upgradeHandle.db;
      legacyDb.exec(`
        DROP TABLE opml_subscriptions;
        DROP INDEX IF EXISTS idx_articles_feed_snoozed;
        ALTER TABLE articles DROP COLUMN snoozed_until;
        DELETE FROM schema_migrations WHERE version > 249;
      `);

      expect(
        legacyDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'opml_subscriptions'",
          )
          .get(),
      ).toBeUndefined();
      expect(
        legacyDb
          .prepare(
            'SELECT version, name FROM schema_migrations WHERE version >= 249 ORDER BY version',
          )
          .all(),
      ).toEqual([{ version: 249, name: 'server_query_covering_indexes' }]);

      const now = Date.now();
      legacyDb
        .prepare(
          `INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at)
           VALUES ('upgrade-v249-feed', 'https://v249.example/rss.xml', 'V249 Feed', 'Tech', 1, ?, ?)`,
        )
        .run(now, now);
      legacyDb
        .prepare(
          `INSERT INTO articles (
             id, feed_id, guid, url, title, published_at, fetched_at,
             read, saved, jev_processed_at, jev_error, created_at, updated_at
           ) VALUES (
             'upgrade-v249-article', 'upgrade-v249-feed', 'upgrade-v249-guid',
             'https://v249.example/post-1', 'Preserve V249 Article', ?, ?,
             0, 1, ?, 'parse warning', ?, ?
           )`,
        )
        .run(now - 5_000, now, now - 1_000, now, now);

      // Automatic startup upgrade on a fresh connection from populated v249 state
      closeDb();
      initializeDatabase();
      const upgradedDb = getDb();

      expect(
        upgradedDb
          .prepare(
            'SELECT version, name FROM schema_migrations WHERE version >= 249 ORDER BY version',
          )
          .all(),
      ).toEqual([
        { version: 249, name: 'server_query_covering_indexes' },
        { version: 250, name: 'opml_subscriptions' },
        { version: 251, name: 'article_snoozed_until' },
        { version: 252, name: 'feed_custom_headers' },
        { version: 253, name: 'article_enclosure_chapters' },
        { version: 254, name: 'article_highlights_daily_review' },
        { version: 255, name: 'article_translations' },
        { version: 256, name: 'article_note_columns' },
        { version: 257, name: 'feed_dedup_strategy' },
        { version: 258, name: 'feed_auto_tag_rules' },
        { version: 259, name: 'article_feed_snoozed_index' },
        { version: 260, name: 'feed_default_sort' },
        { version: 261, name: 'feed_url_rewrite_rules' },
        { version: 262, name: 'active_preference_hide_index' },
        { version: 263, name: 'preference_evidence_mass' },
        { version: 264, name: 'indexed_story_identity' },
        { version: 265, name: 'feed_rank_read_partition' },
        { version: 266, name: 'feed_webhook_ingest_tokens' },
        { version: 267, name: 'feed_next_page_url' },
        { version: 268, name: 'feed_hidden_order' },
        { version: 269, name: 'retire_external_ranking' },
        { version: 270, name: 'feed_ignore_entry_updates' },
        { version: 271, name: 'feed_audio_preferences' },
        { version: 272, name: 'article_enclosure_transcript' },
        { version: 273, name: 'feed_max_unread_items' },
      ]);

      expect(
        upgradedDb
          .prepare(
            `SELECT a.id, a.title, a.read, a.saved, a.jev_error,
                    f.title AS feed_title, f.category
             FROM articles a JOIN feeds f ON f.id = a.feed_id
             WHERE a.id = 'upgrade-v249-article'`,
          )
          .get(),
      ).toEqual({
        id: 'upgrade-v249-article',
        title: 'Preserve V249 Article',
        read: 0,
        saved: 1,
        jev_error: '',
        feed_title: 'V249 Feed',
        category: 'Tech',
      });

      const upgradedIndexes = upgradedDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_articles_feed_stats', 'idx_articles_jev_errors', 'idx_articles_feed_id', 'idx_opml_subscriptions_enabled_synced') ORDER BY name",
        )
        .pluck()
        .all();
      expect(upgradedIndexes).toEqual([
        'idx_articles_feed_stats',
        'idx_opml_subscriptions_enabled_synced',
      ]);
      expect(upgradedDb.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(upgradedDb.pragma('foreign_key_check')).toEqual([]);

      upgradedDb
        .prepare(
          `INSERT INTO opml_subscriptions (
             id, url, title, category, last_synced_at, etag, last_modified,
             last_error, enabled, created_at, updated_at
           ) VALUES (
             'upgrade-v251-sub', 'https://v249.example/blogroll.opml',
             'V249 Blogroll', 'Tech', ?, '"v251-etag"', NULL, '', 1, ?, ?
           )`,
        )
        .run(now + 1_000, now + 1_000, now + 1_000);

      // Replay automatic startup on a second fresh connection
      closeDb();
      initializeDatabase();
      const replayedDb = getDb();

      expect(
        replayedDb
          .prepare(
            'SELECT version, name FROM schema_migrations WHERE version >= 249 ORDER BY version',
          )
          .all(),
      ).toEqual([
        { version: 249, name: 'server_query_covering_indexes' },
        { version: 250, name: 'opml_subscriptions' },
        { version: 251, name: 'article_snoozed_until' },
        { version: 252, name: 'feed_custom_headers' },
        { version: 253, name: 'article_enclosure_chapters' },
        { version: 254, name: 'article_highlights_daily_review' },
        { version: 255, name: 'article_translations' },
        { version: 256, name: 'article_note_columns' },
        { version: 257, name: 'feed_dedup_strategy' },
        { version: 258, name: 'feed_auto_tag_rules' },
        { version: 259, name: 'article_feed_snoozed_index' },
        { version: 260, name: 'feed_default_sort' },
        { version: 261, name: 'feed_url_rewrite_rules' },
        { version: 262, name: 'active_preference_hide_index' },
        { version: 263, name: 'preference_evidence_mass' },
        { version: 264, name: 'indexed_story_identity' },
        { version: 265, name: 'feed_rank_read_partition' },
        { version: 266, name: 'feed_webhook_ingest_tokens' },
        { version: 267, name: 'feed_next_page_url' },
        { version: 268, name: 'feed_hidden_order' },
        { version: 269, name: 'retire_external_ranking' },
        { version: 270, name: 'feed_ignore_entry_updates' },
        { version: 271, name: 'feed_audio_preferences' },
        { version: 272, name: 'article_enclosure_transcript' },
        { version: 273, name: 'feed_max_unread_items' },
      ]);
      expect(
        replayedDb
          .prepare(
            "SELECT id, title, read, saved, jev_error FROM articles WHERE id = 'upgrade-v249-article'",
          )
          .get(),
      ).toEqual({
        id: 'upgrade-v249-article',
        title: 'Preserve V249 Article',
        read: 0,
        saved: 1,
        jev_error: '',
      });
      expect(
        replayedDb
          .prepare(
            "SELECT id, url, title, etag, enabled FROM opml_subscriptions WHERE id = 'upgrade-v251-sub'",
          )
          .get(),
      ).toEqual({
        id: 'upgrade-v251-sub',
        url: 'https://v249.example/blogroll.opml',
        title: 'V249 Blogroll',
        etag: '"v251-etag"',
        enabled: 1,
      });

      const replayedIndexes = replayedDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_articles_feed_stats', 'idx_articles_jev_errors', 'idx_articles_feed_id', 'idx_opml_subscriptions_enabled_synced') ORDER BY name",
        )
        .pluck()
        .all();
      expect(replayedIndexes).toEqual([
        'idx_articles_feed_stats',
        'idx_opml_subscriptions_enabled_synced',
      ]);
      expect(replayedDb.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(replayedDb.pragma('foreign_key_check')).toEqual([]);
    } finally {
      upgradeHandle.cleanup();
    }
  });

  it('adds mark_read_rules and auto_save_rules columns to feeds in migration 243 idempotently', () => {
    const db = getDb();
    const readFeedColumn = (columnName: string) =>
      (
        db.prepare('PRAGMA table_info(feeds)').all() as Array<{
          name: string;
          type: string;
          dflt_value: string | null;
        }>
      ).find((col) => col.name === columnName);

    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 243')
        .get(),
    ).toEqual({ name: 'feed_filter_action_rules' });
    expect(readFeedColumn('mark_read_rules')).toMatchObject({
      name: 'mark_read_rules',
      type: 'TEXT',
      dflt_value: "''",
    });
    expect(readFeedColumn('auto_save_rules')).toMatchObject({
      name: 'auto_save_rules',
      type: 'TEXT',
      dflt_value: "''",
    });

    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-mig-243-defaults',
      'https://example.com/mig-243-defaults.xml',
      'Default Action Rules Feed',
      now,
      now,
    );
    expect(
      db
        .prepare(
          'SELECT mark_read_rules, auto_save_rules FROM feeds WHERE id = ?',
        )
        .get('feed-mig-243-defaults'),
    ).toEqual({ mark_read_rules: '', auto_save_rules: '' });

    // Re-running migration 243 after clearing its ledger row must remain idempotent.
    db.prepare('DELETE FROM schema_migrations WHERE version = 243').run();
    expect(() => initializeDatabase()).not.toThrow();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 243')
        .get(),
    ).toEqual({ name: 'feed_filter_action_rules' });
    expect(readFeedColumn('mark_read_rules')).toBeDefined();
    expect(readFeedColumn('auto_save_rules')).toBeDefined();
  });

  it('creates article_highlights table and index in migration 244 idempotently with cascade delete', () => {
    const db = getDb();
    const columns = (
      db.prepare('PRAGMA table_info(article_highlights)').all() as Array<{
        name: string;
      }>
    ).map((col) => col.name);
    expect(columns).toEqual([
      'id',
      'article_id',
      'quote_text',
      'prefix_text',
      'suffix_text',
      'note',
      'body_origin',
      'created_at',
      'updated_at',
      'review_count',
      'review_interval_days',
      'last_reviewed_at',
      'next_review_at',
      'review_muted',
    ]);

    const indexes = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'article_highlights'",
      )
      .pluck()
      .all();
    expect(indexes).toContain('idx_article_highlights_article_created');

    // Re-running migration 244 after clearing its ledger row must remain idempotent.
    db.prepare('DELETE FROM schema_migrations WHERE version = 244').run();
    expect(() => initializeDatabase()).not.toThrow();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 244')
        .get(),
    ).toEqual({ name: 'article_highlights' });

    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('hl-mig-feed', 'https://example.com/hl-mig.xml', 'HL Feed', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at)
       VALUES ('hl-mig-art', 'hl-mig-feed', 'https://example.com/hl-mig-art', 'HL Art', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_highlights (id, article_id, quote_text, note, created_at, updated_at)
       VALUES ('hl-mig-1', 'hl-mig-art', 'Quoted text', 'Short note', ?, ?)`,
    ).run(now, now);

    db.prepare("DELETE FROM articles WHERE id = 'hl-mig-art'").run();
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM article_highlights WHERE id = 'hl-mig-1'",
        )
        .pluck()
        .get(),
    ).toBe(0);
  });

  it('creates article_tags in migration 246 idempotently, cascades on article delete, and uses idx_article_tags_normalized_article', () => {
    const db = getDb();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 246')
        .get(),
    ).toEqual({ name: 'article_tags' });

    const columns = db.pragma('table_info(article_tags)') as Array<{
      name: string;
      pk: number;
    }>;
    expect(columns.filter((col) => col.pk > 0).map((col) => col.name)).toEqual([
      'article_id',
      'normalized_tag',
    ]);

    const indexes = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'article_tags'",
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(indexes).toContain('idx_article_tags_normalized_article');

    // Re-running migration 246 after clearing its ledger row must be idempotent.
    db.prepare('DELETE FROM schema_migrations WHERE version = 246').run();
    expect(() => initializeDatabase()).not.toThrow();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 246')
        .get(),
    ).toEqual({ name: 'article_tags' });

    // Verify ON DELETE CASCADE and ANALYZE + EXPLAIN QUERY PLAN index usage.
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('tag-mig-feed', 'https://tag-mig.example/rss', 'Tag Mig Feed', 1, ?, ?)`,
    ).run(now, now);
    const insertArt = db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, published_at, fetched_at, created_at, updated_at
       ) VALUES (?, 'tag-mig-feed', ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertTag = db.prepare(
      `INSERT INTO article_tags (article_id, tag, normalized_tag, created_at)
       VALUES (?, ?, ?, ?)`,
    );
    for (let i = 0; i < 80; i += 1) {
      const id = `tag-mig-art-${i}`;
      insertArt.run(
        id,
        id,
        `https://tag-mig.example/${i}`,
        `Article ${i}`,
        now + i,
        now,
        now,
        now,
      );
      insertTag.run(
        id,
        i % 10 === 0 ? 'Rust' : `Topic ${i % 10}`,
        i % 10 === 0 ? 'rust' : `topic ${i % 10}`,
        now,
      );
    }

    db.prepare('DELETE FROM articles WHERE id = ?').run('tag-mig-art-0');
    expect(
      db
        .prepare('SELECT COUNT(*) FROM article_tags WHERE article_id = ?')
        .pluck()
        .get('tag-mig-art-0'),
    ).toBe(0);

    db.exec('ANALYZE');
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT a.id FROM articles a
         WHERE EXISTS (
           SELECT 1 FROM article_tags at
           WHERE at.article_id = a.id AND at.normalized_tag = ?
         )`,
      )
      .all('rust') as Array<{ detail: string }>;
    const planText = plan.map((row) => row.detail).join('\n');
    expect(planText).toContain('idx_article_tags_normalized_article');
  });

  it('creates idx_article_highlights_created_id in migration 247 idempotently and uses it for reverse-chronological listing', () => {
    const db = getDb();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 247')
        .get(),
    ).toEqual({ name: 'article_highlights_created_index' });

    const indexes = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'article_highlights'",
      )
      .pluck()
      .all();
    expect(indexes).toContain('idx_article_highlights_created_id');

    // Re-running migration 247 after clearing its ledger row must remain idempotent.
    db.prepare('DELETE FROM schema_migrations WHERE version = 247').run();
    expect(() => initializeDatabase()).not.toThrow();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 247')
        .get(),
    ).toEqual({ name: 'article_highlights_created_index' });

    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('hl-idx-feed', 'https://hl-idx.example/rss', 'HL Index Feed', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, created_at, updated_at)
       VALUES ('hl-idx-art', 'hl-idx-feed', 'hl-idx-art', 'https://hl-idx.example/art', 'HL Index Art', ?, ?, ?, ?)`,
    ).run(now, now, now, now);

    const insertHighlight = db.prepare(
      `INSERT INTO article_highlights (id, article_id, quote_text, note, created_at, updated_at)
       VALUES (?, 'hl-idx-art', ?, '', ?, ?)`,
    );
    for (let i = 0; i < 80; i += 1) {
      insertHighlight.run(`hl-idx-${i}`, `Quote ${i}`, now + i, now + i);
    }

    db.exec('ANALYZE');
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT id FROM article_highlights
         ORDER BY created_at DESC, id DESC
         LIMIT 20`,
      )
      .all() as Array<{ detail: string }>;
    const planText = plan.map((row) => row.detail).join('\n');
    expect(planText).toContain('idx_article_highlights_created_id');
  });

  it('upgrades a populated v251 database through migration 252 (feed_custom_headers), survives startup replay, and preserves existing rows', async () => {
    const upgradeHandle = createTestDb('feed-db-v251-to-v252-');
    try {
      const db = getDb();
      // Simulate a populated v251 database before migration 252 existed.
      db.exec('ALTER TABLE feeds DROP COLUMN custom_headers');
      db.prepare('DELETE FROM schema_migrations WHERE version = 252').run();

      const now = Date.now();
      db.prepare(
        `INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at)
         VALUES ('upgrade-v251-feed', 'https://v251.example/rss.xml', 'V251 Feed', 'Tech', 1, ?, ?)`,
      ).run(now, now);

      initializeDatabase();
      const upgradedDb = getDb();

      expect(
        upgradedDb
          .prepare(
            'SELECT version, name FROM schema_migrations WHERE version = 252',
          )
          .get(),
      ).toEqual({ version: 252, name: 'feed_custom_headers' });

      const feedCols = (
        upgradedDb.prepare('PRAGMA table_info(feeds)').all() as Array<{
          name: string;
        }>
      ).map((col) => col.name);
      expect(feedCols).toContain('custom_headers');

      expect(
        upgradedDb
          .prepare(
            "SELECT id, url, title, custom_headers FROM feeds WHERE id = 'upgrade-v251-feed'",
          )
          .get(),
      ).toEqual({
        id: 'upgrade-v251-feed',
        url: 'https://v251.example/rss.xml',
        title: 'V251 Feed',
        custom_headers: '',
      });

      upgradedDb
        .prepare(
          "UPDATE feeds SET custom_headers = 'v1:encrypted-blob' WHERE id = 'upgrade-v251-feed'",
        )
        .run();

      // Replay startup a second time to verify idempotency and preservation
      initializeDatabase();
      const replayedDb = getDb();

      expect(
        replayedDb
          .prepare(
            'SELECT version, name FROM schema_migrations WHERE version = 252',
          )
          .get(),
      ).toEqual({ version: 252, name: 'feed_custom_headers' });
      expect(
        replayedDb
          .prepare(
            "SELECT custom_headers FROM feeds WHERE id = 'upgrade-v251-feed'",
          )
          .get(),
      ).toEqual({ custom_headers: 'v1:encrypted-blob' });
      expect(replayedDb.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(replayedDb.pragma('foreign_key_check')).toEqual([]);
    } finally {
      upgradeHandle.cleanup();
    }
  });

  it('adds nullable enclosure_chapters_url and enclosure_chapters_type columns in migration 253 idempotently and upgrades a populated v251 database across restart replay', async () => {
    const upgradeHandle = createTestDb('feed-db-v251-to-v252-');
    const { closeDb } = await import('./index');

    try {
      const legacyDb = upgradeHandle.db;
      const now = Date.now();
      legacyDb
        .prepare(
          `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
           VALUES ('v251-feed', 'https://v251.example/rss', 'V251 Podcast', 1, ?, ?)`,
        )
        .run(now, now);
      legacyDb
        .prepare(
          `INSERT INTO articles (
             id, feed_id, guid, url, title, enclosure_url, enclosure_type, enclosure_kind,
             published_at, fetched_at, created_at, updated_at
           ) VALUES (
             'v251-ep', 'v251-feed', 'v251-ep', 'https://v251.example/ep1', 'V251 Episode',
             'https://v251.example/ep1.mp3', 'audio/mpeg', 'audio', ?, ?, ?, ?
           )`,
        )
        .run(now, now, now, now);

      legacyDb.exec(`
        ALTER TABLE articles DROP COLUMN enclosure_chapters_url;
        ALTER TABLE articles DROP COLUMN enclosure_chapters_type;
      `);
      legacyDb
        .prepare('DELETE FROM schema_migrations WHERE version = 253')
        .run();

      // First startup upgrade from populated v251 DB
      closeDb();
      initializeDatabase();
      const upgradedDb = getDb();

      const cols = upgradedDb
        .prepare('PRAGMA table_info(articles)')
        .all() as Array<{
        name: string;
        type: string;
        notnull: number;
      }>;
      expect(
        cols.find((c) => c.name === 'enclosure_chapters_url'),
      ).toMatchObject({
        name: 'enclosure_chapters_url',
        type: 'TEXT',
        notnull: 0,
      });
      expect(
        cols.find((c) => c.name === 'enclosure_chapters_type'),
      ).toMatchObject({
        name: 'enclosure_chapters_type',
        type: 'TEXT',
        notnull: 0,
      });

      expect(
        upgradedDb
          .prepare(
            "SELECT id, enclosure_chapters_url, enclosure_chapters_type FROM articles WHERE id = 'v251-ep'",
          )
          .get(),
      ).toEqual({
        id: 'v251-ep',
        enclosure_chapters_url: null,
        enclosure_chapters_type: null,
      });

      // Second startup replay on a fresh connection
      closeDb();
      initializeDatabase();
      const replayedDb = getDb();
      expect(
        replayedDb
          .prepare('SELECT name FROM schema_migrations WHERE version = 253')
          .get(),
      ).toEqual({ name: 'article_enclosure_chapters' });
      expect(replayedDb.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(replayedDb.pragma('foreign_key_check')).toEqual([]);
    } finally {
      upgradeHandle.cleanup();
    }
  });

  it('adds nullable enclosure_transcript_url and enclosure_transcript_type columns in migration 272 idempotently and upgrades a populated database across restart replay', async () => {
    const upgradeHandle = createTestDb('feed-db-v271-to-v272-');
    const { closeDb } = await import('./index');

    try {
      const legacyDb = upgradeHandle.db;
      const now = Date.now();
      legacyDb
        .prepare(
          `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
           VALUES ('v271-feed', 'https://v271.example/rss', 'V271 Podcast', 1, ?, ?)`,
        )
        .run(now, now);
      legacyDb
        .prepare(
          `INSERT INTO articles (
             id, feed_id, guid, url, title, enclosure_url, enclosure_type, enclosure_kind,
             published_at, fetched_at, created_at, updated_at
           ) VALUES (
             'v271-ep', 'v271-feed', 'v271-ep', 'https://v271.example/ep1', 'V271 Episode',
             'https://v271.example/ep1.mp3', 'audio/mpeg', 'audio', ?, ?, ?, ?
           )`,
        )
        .run(now, now, now, now);

      legacyDb.exec(`
        ALTER TABLE articles DROP COLUMN enclosure_transcript_url;
        ALTER TABLE articles DROP COLUMN enclosure_transcript_type;
      `);
      legacyDb
        .prepare('DELETE FROM schema_migrations WHERE version = 272')
        .run();

      closeDb();
      initializeDatabase();
      const upgradedDb = getDb();

      const cols = upgradedDb
        .prepare('PRAGMA table_info(articles)')
        .all() as Array<{
        name: string;
        type: string;
        notnull: number;
      }>;
      expect(
        cols.find((c) => c.name === 'enclosure_transcript_url'),
      ).toMatchObject({
        name: 'enclosure_transcript_url',
        type: 'TEXT',
        notnull: 0,
      });
      expect(
        cols.find((c) => c.name === 'enclosure_transcript_type'),
      ).toMatchObject({
        name: 'enclosure_transcript_type',
        type: 'TEXT',
        notnull: 0,
      });

      expect(
        upgradedDb
          .prepare(
            "SELECT id, enclosure_transcript_url, enclosure_transcript_type FROM articles WHERE id = 'v271-ep'",
          )
          .get(),
      ).toEqual({
        id: 'v271-ep',
        enclosure_transcript_url: null,
        enclosure_transcript_type: null,
      });

      closeDb();
      initializeDatabase();
      const replayedDb = getDb();
      expect(
        replayedDb
          .prepare('SELECT name FROM schema_migrations WHERE version = 272')
          .get(),
      ).toEqual({ name: 'article_enclosure_transcript' });
      expect(replayedDb.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(replayedDb.pragma('foreign_key_check')).toEqual([]);
    } finally {
      upgradeHandle.cleanup();
    }
  });

  it('upgrades a populated v255 database through migration 257 (feed_dedup_strategy) and survives startup replay', async () => {
    const upgradeHandle = createTestDb('feed-db-v255-dedup-upgrade-');
    const { closeDb } = await import('./index');
    try {
      const legacyDb = upgradeHandle.db;
      const now = Date.now();
      legacyDb
        .prepare(
          `INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at)
           VALUES ('v255-feed', 'https://v255.example/rss.xml', 'V255 Feed', 'News', 1, ?, ?)`,
        )
        .run(now, now);

      legacyDb.exec(`
        ALTER TABLE feeds DROP COLUMN dedup_strategy;
      `);
      legacyDb
        .prepare('DELETE FROM schema_migrations WHERE version = 257')
        .run();

      // First startup upgrade from populated v255 DB
      closeDb();
      initializeDatabase();
      const upgradedDb = getDb();

      const cols = upgradedDb
        .prepare('PRAGMA table_info(feeds)')
        .all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }>;
      expect(cols.find((c) => c.name === 'dedup_strategy')).toMatchObject({
        name: 'dedup_strategy',
        type: 'TEXT',
        notnull: 1,
        dflt_value: "'default'",
      });
      expect(
        upgradedDb
          .prepare(
            "SELECT id, dedup_strategy FROM feeds WHERE id = 'v255-feed'",
          )
          .get(),
      ).toEqual({
        id: 'v255-feed',
        dedup_strategy: 'default',
      });

      // Second startup replay on a fresh connection
      closeDb();
      initializeDatabase();
      const replayedDb = getDb();
      expect(
        replayedDb
          .prepare('SELECT name FROM schema_migrations WHERE version = 257')
          .get(),
      ).toEqual({ name: 'feed_dedup_strategy' });
      expect(replayedDb.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(replayedDb.pragma('foreign_key_check')).toEqual([]);
    } finally {
      upgradeHandle.cleanup();
    }
  });

  it('adds auto_tag_rules column to feeds in migration 258 idempotently', () => {
    const db = getDb();
    const readFeedColumn = (columnName: string) =>
      (
        db.prepare('PRAGMA table_info(feeds)').all() as Array<{
          name: string;
          type: string;
          dflt_value: string | null;
        }>
      ).find((col) => col.name === columnName);

    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 258')
        .get(),
    ).toEqual({ name: 'feed_auto_tag_rules' });
    expect(readFeedColumn('auto_tag_rules')).toMatchObject({
      name: 'auto_tag_rules',
      type: 'TEXT',
      dflt_value: "''",
    });

    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-mig-258-defaults',
      'https://example.com/mig-258-defaults.xml',
      'Default Auto-Tag Rules Feed',
      now,
      now,
    );
    expect(
      db
        .prepare('SELECT auto_tag_rules FROM feeds WHERE id = ?')
        .get('feed-mig-258-defaults'),
    ).toEqual({ auto_tag_rules: '' });

    // Re-running migration 258 after clearing its ledger row must remain idempotent.
    db.prepare('DELETE FROM schema_migrations WHERE version = 258').run();
    expect(() => initializeDatabase()).not.toThrow();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 258')
        .get(),
    ).toEqual({ name: 'feed_auto_tag_rules' });
    expect(readFeedColumn('auto_tag_rules')).toBeDefined();
  });

  it('adds nullable default_sort column to feeds in migration 260 idempotently', () => {
    const db = getDb();
    const readFeedColumn = (columnName: string) =>
      (
        db.prepare('PRAGMA table_info(feeds)').all() as Array<{
          name: string;
          type: string;
          notnull: number;
          dflt_value: string | null;
        }>
      ).find((col) => col.name === columnName);

    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 260')
        .get(),
    ).toEqual({ name: 'feed_default_sort' });
    expect(readFeedColumn('default_sort')).toMatchObject({
      name: 'default_sort',
      type: 'TEXT',
      notnull: 0,
      dflt_value: null,
    });

    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-mig-260-defaults',
      'https://example.com/mig-260-defaults.xml',
      'Default Sort Feed',
      now,
      now,
    );
    expect(
      db
        .prepare('SELECT default_sort FROM feeds WHERE id = ?')
        .get('feed-mig-260-defaults'),
    ).toEqual({ default_sort: null });

    // Re-running migration 260 after clearing its ledger row must remain idempotent.
    db.prepare('DELETE FROM schema_migrations WHERE version = 260').run();
    expect(() => initializeDatabase()).not.toThrow();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 260')
        .get(),
    ).toEqual({ name: 'feed_default_sort' });
    expect(readFeedColumn('default_sort')).toBeDefined();
  });

  it('adds ignore_entry_updates column to feeds in migration 270 idempotently', () => {
    const db = getDb();
    const readFeedColumn = (columnName: string) =>
      (
        db.prepare('PRAGMA table_info(feeds)').all() as Array<{
          name: string;
          type: string;
          notnull: number;
          dflt_value: string | null;
        }>
      ).find((col) => col.name === columnName);

    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 270')
        .get(),
    ).toEqual({ name: 'feed_ignore_entry_updates' });
    expect(readFeedColumn('ignore_entry_updates')).toMatchObject({
      name: 'ignore_entry_updates',
      type: 'INTEGER',
      notnull: 1,
      dflt_value: '0',
    });

    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-mig-270-defaults',
      'https://example.com/mig-270-defaults.xml',
      'Ignore Entry Updates Feed',
      now,
      now,
    );
    expect(
      db
        .prepare('SELECT ignore_entry_updates FROM feeds WHERE id = ?')
        .get('feed-mig-270-defaults'),
    ).toEqual({ ignore_entry_updates: 0 });

    // Re-running migration 270 after clearing its ledger row must remain idempotent.
    db.prepare('DELETE FROM schema_migrations WHERE version = 270').run();
    expect(() => initializeDatabase()).not.toThrow();
    expect(
      db
        .prepare('SELECT name FROM schema_migrations WHERE version = 270')
        .get(),
    ).toEqual({ name: 'feed_ignore_entry_updates' });
    expect(readFeedColumn('ignore_entry_updates')).toBeDefined();
    expect(
      db
        .prepare('SELECT ignore_entry_updates FROM feeds WHERE id = ?')
        .get('feed-mig-270-defaults'),
    ).toEqual({ ignore_entry_updates: 0 });
  });
});
