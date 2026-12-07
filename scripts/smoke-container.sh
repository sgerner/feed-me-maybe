#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="${SMOKE_REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
DEFAULT_IMAGE_TAG="feed-me-maybe:ci"
IMAGE_TAG_WAS_SET="${IMAGE_TAG+1}"
IMAGE_TAG="${IMAGE_TAG:-$DEFAULT_IMAGE_TAG}"
PLAIN_CONTAINER_NAME="feed-me-maybe-smoke-http-$$-${RANDOM}"
PROXY_CONTAINER_NAME="feed-me-maybe-smoke-proxy-$$-${RANDOM}"
MAX_WAIT_SECONDS="${SMOKE_TIMEOUT_SECONDS:-15}"
COMPOSE_ORIGIN=""

TMP_DIR="$(mktemp -d)"
STARTED_CONTAINERS=()
SMOKE_PASSED=0
DIAGNOSTICS_PRINTED=0

print_diagnostics() {
  if [[ "$DIAGNOSTICS_PRINTED" -eq 1 ]] || [[ "${#STARTED_CONTAINERS[@]}" -eq 0 ]]; then
    return
  fi
  DIAGNOSTICS_PRINTED=1
  local container_name
  for container_name in "${STARTED_CONTAINERS[@]}"; do
    {
      echo "[smoke] Health and container state for ${container_name}:"
      docker inspect --format 'status={{.State.Status}} exitCode={{.State.ExitCode}} oomKilled={{.State.OOMKilled}} error={{.State.Error}} health={{if .State.Health}}{{json .State.Health}}{{else}}none{{end}}' "$container_name" || true
      echo "[smoke] Container logs for ${container_name}:"
      docker logs "$container_name" || true
    } >&2
  done
}

cleanup() {
  local exit_code=$?
  trap - EXIT INT TERM

  local container_name
  if [[ "$exit_code" -ne 0 ]] || [[ "$SMOKE_PASSED" -ne 1 ]]; then
    print_diagnostics
    if [[ "${#STARTED_CONTAINERS[@]}" -gt 0 ]]; then
      for container_name in "${STARTED_CONTAINERS[@]}"; do
        docker rm -f "$container_name" >/dev/null 2>&1 || true
      done
    fi
    rm -rf "$TMP_DIR"
    exit 1
  fi

  if [[ "${#STARTED_CONTAINERS[@]}" -gt 0 ]]; then
    for container_name in "${STARTED_CONTAINERS[@]}"; do
      docker rm -f "$container_name" >/dev/null 2>&1 || true
    done
  fi
  rm -rf "$TMP_DIR"
}

trap 'exit 130' INT
trap 'exit 143' TERM
trap cleanup EXIT

fail() {
  echo "[smoke] ERROR: $*" >&2
  exit 1
}

MANIFESTS_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --manifests-only)
      MANIFESTS_ONLY=1
      ;;
    *)
      fail "Unknown argument '${arg}' (supported: --manifests-only)"
      ;;
  esac
done

request_status() {
  local base_url="$1"
  local method="$2"
  local path="$3"
  local headers_out="$4"
  local body_out="$5"
  shift 5

  local http_code
  if ! http_code="$(
    curl -sS --noproxy '*' --max-time 5 \
      -X "$method" \
      -D "$headers_out" \
      -o "$body_out" \
      -w '%{http_code}' \
      "$@" \
      "${base_url}${path}"
  )"; then
    fail "HTTP request failed: ${method} ${base_url}${path}"
  fi
  printf '%s' "$http_code"
}

extract_header_value() {
  local headers_file="$1"
  local header_name="$2"
  tr -d '\r' <"$headers_file" \
    | awk -v target="$(printf '%s' "$header_name" | tr '[:upper:]' '[:lower:]')" '
        {
          colon = index($0, ":")
          if (colon > 0) {
            name = tolower(substr($0, 1, colon - 1))
            if (name == target) {
              val = substr($0, colon + 1)
              sub(/^[[:space:]]+/, "", val)
              sub(/[[:space:]]+$/, "", val)
              last = val
            }
          }
        }
        END {
          if (last != "") print last
        }
      '
}

extract_set_cookie_line() {
  local headers_file="$1"
  local cookie_name="$2"
  tr -d '\r' <"$headers_file" \
    | sed -nE "s/^[Ss][Ee][Tt]-[Cc][Oo][Oo][Kk][Ii][Ee]:[[:space:]]*(${cookie_name}=.*)/\\1/p" \
    | tail -n 1
}

extract_cookie_pair() {
  local headers_file="$1"
  local cookie_name="$2"
  tr -d '\r' <"$headers_file" \
    | sed -nE "s/^[Ss][Ee][Tt]-[Cc][Oo][Oo][Kk][Ii][Ee]:[[:space:]]*(${cookie_name}=[^;[:space:]]+).*/\\1/p" \
    | tail -n 1
}

assert_cookie_secure_flag() {
  local headers_file="$1"
  local cookie_name="$2"
  local expected_secure="$3"
  local context_label="$4"

  local cookie_line
  cookie_line="$(extract_set_cookie_line "$headers_file" "$cookie_name")"
  if [[ -z "$cookie_line" ]]; then
    fail "${context_label}: missing Set-Cookie header for ${cookie_name}"
  fi

  local has_secure="false"
  if printf '%s\n' "$cookie_line" | grep -Eiq '(^|;)[[:space:]]*Secure([[:space:]]*;|$)'; then
    has_secure="true"
  fi

  if [[ "$has_secure" != "$expected_secure" ]]; then
    fail "${context_label}: expected ${cookie_name} Secure=${expected_secure}, got '${cookie_line}'"
  fi
}

RESOLVED_DOCKERFILE=""

validate_manifests() {
  local captain_file="${REPO_ROOT}/captain-definition"
  local compose_file="${REPO_ROOT}/docker-compose.yml"

  [[ -f "$captain_file" ]] || fail "Missing deployment manifest: ${captain_file}"
  [[ -f "$compose_file" ]] || fail "Missing deployment manifest: ${compose_file}"

  command -v node >/dev/null 2>&1 || fail "node is required to validate deployment manifests"
  command -v docker >/dev/null 2>&1 || fail "docker is required to validate deployment manifests"
  docker compose version >/dev/null 2>&1 || fail "docker compose plugin is required to validate deployment manifests"

  if ! RESOLVED_DOCKERFILE="$(
    node --input-type=module - "$REPO_ROOT" "$captain_file" <<'EOF'
import fs from 'node:fs';
import path from 'node:path';

const [repoRoot, captainFile] = process.argv.slice(2);
const die = (msg) => {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
};

let parsed;
try {
  parsed = JSON.parse(fs.readFileSync(captainFile, 'utf8'));
} catch (err) {
  die(
    `Invalid JSON in captain-definition: ${err instanceof Error ? err.message : String(err)}`,
  );
}
if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
  die('captain-definition must be a JSON object');
}
if (!Number.isInteger(parsed.schemaVersion) || parsed.schemaVersion !== 2) {
  die(
    `Expected captain-definition schemaVersion 2, got ${JSON.stringify(parsed.schemaVersion)}`,
  );
}
if (
  typeof parsed.dockerfilePath !== 'string' ||
  parsed.dockerfilePath.trim() !== parsed.dockerfilePath ||
  parsed.dockerfilePath.length === 0
) {
  die('captain-definition dockerfilePath must be a non-empty string');
}
if (path.isAbsolute(parsed.dockerfilePath)) {
  die(
    `captain-definition dockerfilePath must be relative to repo root, got '${parsed.dockerfilePath}'`,
  );
}

const resolvedCandidate = path.resolve(repoRoot, parsed.dockerfilePath);
const relLexical = path.relative(repoRoot, resolvedCandidate);
if (
  !relLexical ||
  relLexical === '..' ||
  relLexical.startsWith(`..${path.sep}`) ||
  path.isAbsolute(relLexical)
) {
  die(
    `captain-definition dockerfilePath escapes repository root: '${parsed.dockerfilePath}'`,
  );
}
if (
  !fs.existsSync(resolvedCandidate) ||
  !fs.statSync(resolvedCandidate).isFile()
) {
  die(
    `captain-definition dockerfilePath does not point to an existing file: '${parsed.dockerfilePath}'`,
  );
}

const realRepo = fs.realpathSync(repoRoot);
const realFile = fs.realpathSync(resolvedCandidate);
const relReal = path.relative(realRepo, realFile);
if (
  !relReal ||
  relReal === '..' ||
  relReal.startsWith(`..${path.sep}`) ||
  path.isAbsolute(relReal)
) {
  die(
    `captain-definition dockerfilePath symlink escapes repository root: '${parsed.dockerfilePath}'`,
  );
}

const normalized = relReal.split(path.sep).join('/');
if (/[\r\n\0]/.test(normalized)) {
  die('Resolved dockerfilePath contains invalid control characters');
}
process.stdout.write(normalized);
EOF
  )"; then
    fail "captain-definition validation failed"
  fi

  if ! node --input-type=module - "${REPO_ROOT}/${RESOLVED_DOCKERFILE}" <<'EOF'
import fs from 'node:fs';

const [dockerfilePath] = process.argv.slice(2);
const die = (msg) => {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
};

const PINNED_NODE_IMAGE_RE =
  /^node:(\d+\.\d+\.\d+-slim)@(sha256:[0-9a-f]{64})$/;
const SEMVER_TAG_RE = /^node:\d+\.\d+\.\d+-slim$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

const rawLines = fs.readFileSync(dockerfilePath, 'utf8').split(/\r?\n/);
const logicalLines = [];
let buffer = '';
let startLine = 0;

for (let i = 0; i < rawLines.length; i += 1) {
  const line = rawLines[i];
  const trimmed = line.trim();
  if (!buffer) {
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }
    startLine = i + 1;
  } else if (trimmed.startsWith('#')) {
    continue;
  }

  if (trimmed.endsWith('\\')) {
    buffer += `${trimmed.slice(0, -1)} `;
  } else {
    buffer += trimmed;
    logicalLines.push({ lineNumber: startLine, text: buffer.trim() });
    buffer = '';
  }
}
if (buffer.trim()) {
  logicalLines.push({ lineNumber: startLine, text: buffer.trim() });
}

const definedStages = new Set();
const externalRefs = [];

for (const { lineNumber, text } of logicalLines) {
  if (!/^FROM\s+/i.test(text)) {
    continue;
  }

  const tokens = text.split(/\s+/).slice(1);
  let idx = 0;
  while (idx < tokens.length && tokens[idx].startsWith('--')) {
    if (tokens[idx].includes('$')) {
      die(
        `Dockerfile:${lineNumber} FROM must not use ARG interpolation: '${text}'`,
      );
    }
    idx += 1;
  }

  const imageRef = tokens[idx];
  if (!imageRef) {
    die(`Dockerfile:${lineNumber} FROM is missing a base image reference`);
  }

  let stageName = null;
  if (
    idx + 2 < tokens.length &&
    tokens[idx + 1].toLowerCase() === 'as'
  ) {
    stageName = tokens[idx + 2];
  }

  if (definedStages.has(imageRef.toLowerCase())) {
    if (stageName) {
      definedStages.add(stageName.toLowerCase());
    }
    continue;
  }

  if (imageRef.includes('$')) {
    die(
      `Dockerfile:${lineNumber} FROM must use a literal image reference without ARG interpolation, got '${imageRef}'`,
    );
  }

  if (!PINNED_NODE_IMAGE_RE.test(imageRef)) {
    const atIndex = imageRef.indexOf('@');
    if (atIndex === -1) {
      die(
        `Dockerfile:${lineNumber} FROM must pin a 64-character @sha256: digest, got '${imageRef}'`,
      );
    }
    const tagPart = imageRef.slice(0, atIndex);
    const digestPart = imageRef.slice(atIndex + 1);
    if (!SHA256_DIGEST_RE.test(digestPart)) {
      die(
        `Dockerfile:${lineNumber} FROM must pin a 64-character @sha256: digest, got '${imageRef}'`,
      );
    }
    if (!SEMVER_TAG_RE.test(tagPart)) {
      die(
        `Dockerfile:${lineNumber} FROM must pin an exact node:<major>.<minor>.<patch>-slim tag, got '${imageRef}'`,
      );
    }
    die(
      `Dockerfile:${lineNumber} FROM must match node:<major>.<minor>.<patch>-slim@sha256:<64-hex>, got '${imageRef}'`,
    );
  }

  externalRefs.push({ lineNumber, imageRef, stageName });
  if (stageName) {
    definedStages.add(stageName.toLowerCase());
  }
}

if (externalRefs.length === 0) {
  die('Dockerfile must declare at least one external FROM base image');
}

const expectedRef = externalRefs[0].imageRef;
for (const entry of externalRefs.slice(1)) {
  if (entry.imageRef !== expectedRef) {
    die(
      `Dockerfile:${entry.lineNumber} FROM base image '${entry.imageRef}' does not match stage 1 base image '${expectedRef}'`,
    );
  }
}
EOF
  then
    fail "Dockerfile base-image pin validation failed"
  fi

  if env -u APP_PASSWORD docker compose -f "$compose_file" --env-file /dev/null config >/dev/null 2>"$TMP_DIR/compose_unset_pw.err"; then
    fail "Expected docker-compose.yml to fail when APP_PASSWORD is unset"
  fi
  if ! grep -q 'APP_PASSWORD' "$TMP_DIR/compose_unset_pw.err"; then
    fail "Expected unset APP_PASSWORD error from docker compose config, got: $(cat "$TMP_DIR/compose_unset_pw.err")"
  fi

  if env APP_PASSWORD="" docker compose -f "$compose_file" --env-file /dev/null config >/dev/null 2>"$TMP_DIR/compose_empty_pw.err"; then
    fail "Expected docker-compose.yml to fail when APP_PASSWORD is empty"
  fi
  if ! grep -q 'APP_PASSWORD' "$TMP_DIR/compose_empty_pw.err"; then
    fail "Expected empty APP_PASSWORD error from docker compose config, got: $(cat "$TMP_DIR/compose_empty_pw.err")"
  fi

  local compose_check_pw="compose-smoke-$$-${RANDOM}"
  local compose_custom_port="8080"
  local compose_custom_origin="https://feed.example.com"

  if ! env -u PORT -u APP_SECRET -u ORIGIN -u COOKIE_SECURE \
    APP_PASSWORD="$compose_check_pw" \
    docker compose -f "$compose_file" --env-file /dev/null config --format json >"$TMP_DIR/compose_config.json" 2>"$TMP_DIR/compose_valid.err"; then
    fail "docker compose --env-file /dev/null config failed: $(cat "$TMP_DIR/compose_valid.err")"
  fi

  if ! env -u APP_SECRET -u ORIGIN -u COOKIE_SECURE \
    APP_PASSWORD="$compose_check_pw" \
    PORT="$compose_custom_port" \
    docker compose -f "$compose_file" --env-file /dev/null config --format json >"$TMP_DIR/compose_custom_port.json" 2>"$TMP_DIR/compose_custom_port.err"; then
    fail "docker compose config with custom PORT failed: $(cat "$TMP_DIR/compose_custom_port.err")"
  fi

  if ! env -u APP_SECRET -u COOKIE_SECURE \
    APP_PASSWORD="$compose_check_pw" \
    PORT="$compose_custom_port" \
    ORIGIN="$compose_custom_origin" \
    docker compose -f "$compose_file" --env-file /dev/null config --format json >"$TMP_DIR/compose_custom_origin.json" 2>"$TMP_DIR/compose_custom_origin.err"; then
    fail "docker compose config with explicit ORIGIN failed: $(cat "$TMP_DIR/compose_custom_origin.err")"
  fi

  if ! COMPOSE_ORIGIN="$(
    node --input-type=module - \
      "$REPO_ROOT" \
      "$RESOLVED_DOCKERFILE" \
      "$TMP_DIR/compose_config.json" \
      "$TMP_DIR/compose_custom_port.json" \
      "$TMP_DIR/compose_custom_origin.json" \
      "$compose_check_pw" \
      "$compose_custom_port" \
      "$compose_custom_origin" <<'EOF'
import fs from 'node:fs';
import path from 'node:path';

const [
  repoRoot,
  expectedDockerfileRel,
  composeJsonPath,
  composeCustomPortPath,
  composeCustomOriginPath,
  expectedPassword,
  expectedCustomPort,
  expectedCustomOrigin,
] = process.argv.slice(2);

const die = (msg) => {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
};

const parseEnvMap = (service) => {
  const envMap = {};
  if (Array.isArray(service?.environment)) {
    for (const item of service.environment) {
      const eqIndex = String(item).indexOf('=');
      if (eqIndex === -1) {
        envMap[String(item)] = null;
      } else {
        envMap[String(item).slice(0, eqIndex)] = String(item).slice(eqIndex + 1);
      }
    }
  } else if (service?.environment && typeof service.environment === 'object') {
    Object.assign(envMap, service.environment);
  }
  return envMap;
};

const hasPortMapping = (service, publishedPort, targetPort = 3000) => {
  const ports = Array.isArray(service?.ports) ? service.ports : [];
  return ports.some(
    (port) =>
      port &&
      typeof port === 'object' &&
      Number(port.target) === targetPort &&
      String(port.published) === String(publishedPort),
  );
};

const config = JSON.parse(fs.readFileSync(composeJsonPath, 'utf8'));
const service = config?.services?.['rss-reader'];
if (!service || typeof service !== 'object') {
  die('docker-compose.yml must define services.rss-reader');
}

const realRepo = fs.realpathSync(repoRoot);
const expectedDockerfileReal = fs.realpathSync(
  path.resolve(repoRoot, expectedDockerfileRel),
);
const buildConfig =
  typeof service.build === 'string'
    ? { context: service.build, dockerfile: 'Dockerfile' }
    : service.build;
if (!buildConfig || typeof buildConfig.context !== 'string') {
  die('services.rss-reader.build must define a build context');
}
const buildContextReal = fs.realpathSync(
  path.resolve(repoRoot, buildConfig.context),
);
if (buildContextReal !== realRepo) {
  die(
    `Expected services.rss-reader.build.context '${realRepo}', got '${buildContextReal}'`,
  );
}
const composeDockerfilePath = path.resolve(
  buildContextReal,
  buildConfig.dockerfile || 'Dockerfile',
);
if (
  !fs.existsSync(composeDockerfilePath) ||
  fs.realpathSync(composeDockerfilePath) !== expectedDockerfileReal
) {
  die(
    'services.rss-reader Dockerfile does not match captain-definition dockerfilePath',
  );
}

const envMap = parseEnvMap(service);

if (envMap.APP_PASSWORD !== expectedPassword) {
  die(
    'services.rss-reader.environment.APP_PASSWORD did not interpolate expected value',
  );
}
if (envMap.NODE_ENV !== 'production') {
  die(`Expected NODE_ENV=production, got ${JSON.stringify(envMap.NODE_ENV)}`);
}
if (envMap.DATABASE_URL !== '/app/data/feed-me-maybe.db') {
  die(
    `Expected DATABASE_URL=/app/data/feed-me-maybe.db, got ${JSON.stringify(envMap.DATABASE_URL)}`,
  );
}
if (envMap.HOST !== '0.0.0.0') {
  die(`Expected HOST=0.0.0.0, got ${JSON.stringify(envMap.HOST)}`);
}
if (String(envMap.PORT ?? '') !== '3000') {
  die(`Expected PORT=3000, got ${JSON.stringify(envMap.PORT)}`);
}
if (!Object.hasOwn(envMap, 'APP_SECRET')) {
  die('services.rss-reader.environment must declare APP_SECRET');
}
if (envMap.ORIGIN !== 'http://localhost:3000') {
  die(
    `Expected default Compose ORIGIN=http://localhost:3000, got ${JSON.stringify(envMap.ORIGIN)}`,
  );
}

if (!hasPortMapping(service, '3000', 3000)) {
  die(
    'services.rss-reader.ports must map default host port 3000 to container port 3000',
  );
}

const customPortConfig = JSON.parse(
  fs.readFileSync(composeCustomPortPath, 'utf8'),
);
const customPortService = customPortConfig?.services?.['rss-reader'];
const customPortEnv = parseEnvMap(customPortService);
if (customPortEnv.ORIGIN !== `http://localhost:${expectedCustomPort}`) {
  die(
    `Expected Compose ORIGIN to track custom PORT (${expectedCustomPort}), got ${JSON.stringify(customPortEnv.ORIGIN)}`,
  );
}
if (String(customPortEnv.PORT ?? '') !== '3000') {
  die(
    `Expected container PORT=3000 when host PORT=${expectedCustomPort}, got ${JSON.stringify(customPortEnv.PORT)}`,
  );
}
if (!hasPortMapping(customPortService, expectedCustomPort, 3000)) {
  die(
    `services.rss-reader.ports must map custom host port ${expectedCustomPort} to container port 3000`,
  );
}

const customOriginConfig = JSON.parse(
  fs.readFileSync(composeCustomOriginPath, 'utf8'),
);
const customOriginService = customOriginConfig?.services?.['rss-reader'];
const customOriginEnv = parseEnvMap(customOriginService);
if (customOriginEnv.ORIGIN !== expectedCustomOrigin) {
  die(
    `Expected Compose ORIGIN to honor explicit override '${expectedCustomOrigin}', got ${JSON.stringify(customOriginEnv.ORIGIN)}`,
  );
}

if (!config?.volumes || !Object.hasOwn(config.volumes, 'feed-me-maybe-data')) {
  die('docker-compose.yml must declare named volume feed-me-maybe-data');
}
const serviceVolumes = Array.isArray(service.volumes) ? service.volumes : [];
const hasDataMount = serviceVolumes.some(
  (mount) =>
    mount &&
    typeof mount === 'object' &&
    mount.type === 'volume' &&
    mount.source === 'feed-me-maybe-data' &&
    mount.target === '/app/data',
);
if (!hasDataMount) {
  die(
    'services.rss-reader.volumes must mount feed-me-maybe-data at /app/data',
  );
}

if (service.restart !== 'unless-stopped') {
  die(
    `Expected restart policy 'unless-stopped', got ${JSON.stringify(service.restart)}`,
  );
}

process.stdout.write(envMap.ORIGIN);
EOF
  )"; then
    fail "docker-compose.yml validation failed"
  fi

  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf 'dockerfile=%s\n' "$RESOLVED_DOCKERFILE" >>"$GITHUB_OUTPUT"
  fi
  echo "[smoke] Validated deployment manifests (dockerfile=${RESOLVED_DOCKERFILE}, composeOrigin=${COMPOSE_ORIGIN})."
}

validate_image_defaults_and_entrypoint() {
  local image_env_json
  if ! image_env_json="$(docker image inspect --format '{{json .Config.Env}}' "$IMAGE_TAG")"; then
    fail "Unable to inspect environment defaults on image '${IMAGE_TAG}'"
  fi

  if ! node --input-type=module - "$image_env_json" <<'EOF'
const [rawEnvJson] = process.argv.slice(2);
const die = (msg) => {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
};

const entries = JSON.parse(rawEnvJson);
const envMap = {};
for (const entry of Array.isArray(entries) ? entries : []) {
  const eq = String(entry).indexOf('=');
  if (eq !== -1) {
    envMap[String(entry).slice(0, eq)] = String(entry).slice(eq + 1);
  }
}

for (const forbidden of ['ORIGIN', 'APP_PASSWORD', 'APP_SECRET']) {
  if (Object.hasOwn(envMap, forbidden)) {
    die(`Expected image to leave ${forbidden} unset, got ${JSON.stringify(envMap[forbidden])}`);
  }
}

const expectedHeaders = {
  PROTOCOL_HEADER: 'x-forwarded-proto',
  HOST_HEADER: 'x-forwarded-host',
  PORT_HEADER: 'x-forwarded-port',
};
for (const [key, expected] of Object.entries(expectedHeaders)) {
  if (envMap[key] !== expected) {
    die(`Expected image ENV ${key}=${expected}, got ${JSON.stringify(envMap[key])}`);
  }
}
EOF
  then
    fail "Docker image environment defaults validation failed"
  fi

  # Verify docker-entrypoint.sh normalizes empty and whitespace-only ORIGIN values
  # before launching Node so @sveltejs/adapter-node falls back to forwarded headers.
  local pid_empty pid_ws
  docker run --rm \
    --dns 127.0.0.1 \
    --add-host models.dev:127.0.0.1 \
    -e ORIGIN="" \
    "$IMAGE_TAG" \
    node -e 'if ("ORIGIN" in process.env) { console.error("Expected empty ORIGIN to be unset"); process.exit(1); }' >/dev/null &
  pid_empty=$!

  docker run --rm \
    --dns 127.0.0.1 \
    --add-host models.dev:127.0.0.1 \
    -e "ORIGIN=   " \
    "$IMAGE_TAG" \
    node -e 'if ("ORIGIN" in process.env) { console.error("Expected whitespace ORIGIN to be unset"); process.exit(1); }' >/dev/null &
  pid_ws=$!

  if ! wait "$pid_empty"; then
    wait "$pid_ws" || true
    fail "docker-entrypoint.sh did not unset empty ORIGIN before starting Node"
  fi
  if ! wait "$pid_ws"; then
    fail "docker-entrypoint.sh did not unset whitespace-only ORIGIN before starting Node"
  fi
}

start_smoke_container() {
  local container_name="$1"
  shift

  docker run -d \
    --name "$container_name" \
    -p 127.0.0.1::3000 \
    --dns 127.0.0.1 \
    --add-host models.dev:127.0.0.1 \
    -e "APP_PASSWORD=${SMOKE_PASSWORD}" \
    -e "APP_SECRET=${SMOKE_SECRET}" \
    "$@" \
    --health-interval=1s \
    --health-start-interval=250ms \
    --health-timeout=3s \
    --health-start-period=5s \
    --health-retries=5 \
    "$IMAGE_TAG" >/dev/null
  STARTED_CONTAINERS+=("$container_name")
}

wait_for_container_healthy() {
  local container_name="$1"
  local deadline="$2"
  local container_state=""

  while true; do
    if ! container_state="$(
      docker inspect --format '{{.State.Status}}:{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container_name"
    )"; then
      fail "Unable to inspect container ${container_name}"
    fi

    case "$container_state" in
      running:healthy)
        break
        ;;
      running:starting | created:starting)
        if ((SECONDS >= deadline)); then
          fail "Timed out after ${MAX_WAIT_SECONDS}s waiting for ${container_name} running:healthy (last state: ${container_state})"
        fi
        sleep 0.2
        ;;
      *)
        fail "Container ${container_name} entered unexpected state '${container_state}' while waiting for running:healthy"
        ;;
    esac
  done

  local configured_user
  configured_user="$(docker inspect --format '{{.Config.User}}' "$container_name")"
  if [[ "$configured_user" != "node" && "$configured_user" != "1000" && "$configured_user" != "1000:1000" ]]; then
    fail "Expected container ${container_name} to run as unprivileged 'node' user, got '${configured_user:-root}'"
  fi
}

resolve_container_base_url() {
  local container_name="$1"
  local port_binding
  port_binding="$(docker port "$container_name" 3000/tcp | head -n 1)"
  if [[ -z "$port_binding" ]]; then
    fail "Failed to resolve ephemeral host port for ${container_name} 3000/tcp"
  fi
  printf 'http://%s' "$port_binding"
}

stop_and_verify_containers() {
  local container_name stopped_state

  docker stop -t 5 "$@" >/dev/null
  for container_name in "$@"; do
    if ! stopped_state="$(
      docker inspect --format '{{.State.Status}}:{{.State.ExitCode}}:{{.State.OOMKilled}}' "$container_name"
    )"; then
      fail "Unable to inspect stopped container ${container_name}"
    fi
    if [[ "$stopped_state" != "exited:0:false" ]]; then
      fail "Expected stopped container ${container_name} state 'exited:0:false', got '${stopped_state}'"
    fi
  done
}

validate_manifests

if [[ "$MANIFESTS_ONLY" -eq 1 ]]; then
  SMOKE_PASSED=1
  exit 0
fi

if [[ "${BUILD_IMAGE:-0}" == "1" ]] || { [[ -z "$IMAGE_TAG_WAS_SET" ]] && ! docker image inspect "$IMAGE_TAG" >/dev/null 2>&1; }; then
  echo "[smoke] Building Docker image ${IMAGE_TAG}..."
  docker build -f "${REPO_ROOT}/${RESOLVED_DOCKERFILE}" -t "$IMAGE_TAG" "$REPO_ROOT"
fi

if ! docker image inspect "$IMAGE_TAG" >/dev/null 2>&1; then
  fail "Docker image '${IMAGE_TAG}' does not exist locally"
fi

SMOKE_PASSWORD="${SMOKE_APP_PASSWORD:-smoke-password-$$-${RANDOM}}"
if [[ -n "${SMOKE_APP_SECRET:-}" ]]; then
  SMOKE_SECRET="$SMOKE_APP_SECRET"
elif command -v openssl >/dev/null 2>&1; then
  SMOKE_SECRET="$(openssl rand -hex 32)"
else
  SMOKE_SECRET="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
fi

if [[ ! "$SMOKE_SECRET" =~ ^[0-9a-fA-F]{64}$ ]]; then
  fail "APP_SECRET must be a 64-character hex string"
fi

START_SECONDS=$SECONDS
validate_image_defaults_and_entrypoint

echo "[smoke] Starting plain-HTTP (${PLAIN_CONTAINER_NAME}) and reverse-proxy (${PROXY_CONTAINER_NAME}) containers from ${IMAGE_TAG}..."
start_smoke_container "$PLAIN_CONTAINER_NAME" -e "ORIGIN=${COMPOSE_ORIGIN}"
start_smoke_container "$PROXY_CONTAINER_NAME"

DEADLINE=$((SECONDS + MAX_WAIT_SECONDS))
wait_for_container_healthy "$PLAIN_CONTAINER_NAME" "$DEADLINE"
wait_for_container_healthy "$PROXY_CONTAINER_NAME" "$DEADLINE"
echo "[smoke] Both containers reached running:healthy."

PLAIN_BASE_URL="$(resolve_container_base_url "$PLAIN_CONTAINER_NAME")"
PROXY_BASE_URL="$(resolve_container_base_url "$PROXY_CONTAINER_NAME")"

# ==============================================================================
# Mode 1: Plain-HTTP container using Compose default ORIGIN
# ==============================================================================

# 1. Public login page + non-Secure initial CSRF cookie over plain HTTP
STATUS="$(request_status "$PLAIN_BASE_URL" GET /login "$TMP_DIR/plain_login_get.headers" "$TMP_DIR/plain_login_get.body")"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on plain-HTTP GET /login, got ${STATUS}"
assert_cookie_secure_flag "$TMP_DIR/plain_login_get.headers" "feed-me-maybe-csrf" "false" "plain-HTTP GET /login"
PLAIN_INITIAL_CSRF_COOKIE="$(extract_cookie_pair "$TMP_DIR/plain_login_get.headers" "feed-me-maybe-csrf")"

# 2. Compiled PWA service worker asset
STATUS="$(request_status "$PLAIN_BASE_URL" GET /service-worker.js "$TMP_DIR/sw.headers" "$TMP_DIR/sw.body")"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on GET /service-worker.js, got ${STATUS}"

# 3. Unauthenticated API rejection
STATUS="$(request_status "$PLAIN_BASE_URL" GET /api/feeds "$TMP_DIR/feeds_unauth.headers" "$TMP_DIR/feeds_unauth.body")"
[[ "$STATUS" == "401" ]] || fail "Expected HTTP 401 on unauthenticated GET /api/feeds, got ${STATUS}"

# 4. Browser HTML form POST /login: cross-origin 403 rejection + same-origin 303 redirect & non-Secure cookies
STATUS="$(
  request_status "$PLAIN_BASE_URL" POST /login "$TMP_DIR/plain_form_cross.headers" "$TMP_DIR/plain_form_cross.body" \
    -H 'Accept: text/html' \
    -H 'Origin: https://evil.example' \
    --data-urlencode "password=${SMOKE_PASSWORD}" \
    --data-urlencode 'returnTo=/'
)"
[[ "$STATUS" == "403" ]] || fail "Expected HTTP 403 on cross-origin form POST /login, got ${STATUS} (body: $(cat "$TMP_DIR/plain_form_cross.body"))"
if [[ -n "$(extract_cookie_pair "$TMP_DIR/plain_form_cross.headers" "feed-me-maybe-session")" ]]; then
  fail "Cross-origin form POST /login must not issue a session cookie"
fi

STATUS="$(
  request_status "$PLAIN_BASE_URL" POST /login "$TMP_DIR/plain_form_login.headers" "$TMP_DIR/plain_form_login.body" \
    -H 'Accept: text/html' \
    -H "Origin: ${COMPOSE_ORIGIN}" \
    -H "Cookie: ${PLAIN_INITIAL_CSRF_COOKIE}" \
    --data-urlencode "password=${SMOKE_PASSWORD}" \
    --data-urlencode 'returnTo=/'
)"
[[ "$STATUS" == "303" ]] || fail "Expected HTTP 303 on plain-HTTP form POST /login with Compose ORIGIN (${COMPOSE_ORIGIN}), got ${STATUS} (body: $(cat "$TMP_DIR/plain_form_login.body"))"
PLAIN_FORM_LOCATION="$(extract_header_value "$TMP_DIR/plain_form_login.headers" "Location")"
[[ "$PLAIN_FORM_LOCATION" == "/" ]] || fail "Expected Location '/' on plain-HTTP form POST /login, got '${PLAIN_FORM_LOCATION}'"
assert_cookie_secure_flag "$TMP_DIR/plain_form_login.headers" "feed-me-maybe-session" "false" "plain-HTTP form POST /login"
assert_cookie_secure_flag "$TMP_DIR/plain_form_login.headers" "feed-me-maybe-csrf" "false" "plain-HTTP form POST /login"

PLAIN_FORM_SESSION_COOKIE="$(extract_cookie_pair "$TMP_DIR/plain_form_login.headers" "feed-me-maybe-session")"
STATUS="$(
  request_status "$PLAIN_BASE_URL" GET /api/feeds "$TMP_DIR/plain_form_feeds.headers" "$TMP_DIR/plain_form_feeds.body" \
    -H "Cookie: ${PLAIN_FORM_SESSION_COOKIE}"
)"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on GET /api/feeds with form-login session cookie, got ${STATUS}"

# 5. JSON POST /api/login and session cookie issuance
LOGIN_PAYLOAD="$(printf '{"password":"%s"}' "$SMOKE_PASSWORD")"
STATUS="$(
  request_status "$PLAIN_BASE_URL" POST /api/login "$TMP_DIR/login_post.headers" "$TMP_DIR/login_post.body" \
    -H 'Content-Type: application/json' \
    -H "Origin: ${COMPOSE_ORIGIN}" \
    --data "$LOGIN_PAYLOAD"
)"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on POST /api/login, got ${STATUS} (body: $(cat "$TMP_DIR/login_post.body"))"
assert_cookie_secure_flag "$TMP_DIR/login_post.headers" "feed-me-maybe-session" "false" "plain-HTTP POST /api/login"

SESSION_COOKIE="$(extract_cookie_pair "$TMP_DIR/login_post.headers" "feed-me-maybe-session")"
if [[ -z "$SESSION_COOKIE" ]]; then
  fail "POST /api/login did not return a feed-me-maybe-session cookie"
fi

# 6. Authenticated feeds query (verifies SQLite session + schema queries)
STATUS="$(
  request_status "$PLAIN_BASE_URL" GET /api/feeds "$TMP_DIR/feeds_auth.headers" "$TMP_DIR/feeds_auth.body" \
    -H "Cookie: ${SESSION_COOKIE}"
)"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on authenticated GET /api/feeds, got ${STATUS} (body: $(cat "$TMP_DIR/feeds_auth.body"))"

if ! grep -q '"feeds"' "$TMP_DIR/feeds_auth.body"; then
  fail "Authenticated GET /api/feeds response did not include feeds payload"
fi

# 7. Authenticated settings mutation CSRF rejection (without Origin) and write (with Origin)
SETTINGS_PAYLOAD='{"key":"ai_enabled","value":"false"}'
STATUS="$(
  request_status "$PLAIN_BASE_URL" POST /api/settings "$TMP_DIR/settings_no_origin.headers" "$TMP_DIR/settings_no_origin.body" \
    -H "Cookie: ${SESSION_COOKIE}" \
    -H 'Content-Type: application/json' \
    --data "$SETTINGS_PAYLOAD"
)"
[[ "$STATUS" == "403" ]] || fail "Expected HTTP 403 on POST /api/settings without Origin, got ${STATUS} (body: $(cat "$TMP_DIR/settings_no_origin.body"))"
if ! grep -q '"CSRF validation failed"' "$TMP_DIR/settings_no_origin.body"; then
  fail "Expected CSRF validation error on POST /api/settings without Origin (body: $(cat "$TMP_DIR/settings_no_origin.body"))"
fi

STATUS="$(
  request_status "$PLAIN_BASE_URL" POST /api/settings "$TMP_DIR/settings_origin.headers" "$TMP_DIR/settings_origin.body" \
    -H "Cookie: ${SESSION_COOKIE}" \
    -H "Origin: ${COMPOSE_ORIGIN}" \
    -H 'Content-Type: application/json' \
    --data "$SETTINGS_PAYLOAD"
)"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on POST /api/settings with Origin, got ${STATUS} (body: $(cat "$TMP_DIR/settings_origin.body"))"
if ! grep -q '"success":true' "$TMP_DIR/settings_origin.body"; then
  fail "Expected success response on POST /api/settings with Origin (body: $(cat "$TMP_DIR/settings_origin.body"))"
fi

# 8. APP_SECRET credential encryption & decryption via loopback customBaseUrl
SMOKE_AI_CREDENTIAL="smoke-ai-cred-$$-${RANDOM}"
AI_CONFIG_PAYLOAD="$(
  printf '{"providerId":"openai-compatible","modelId":"smoke-local-model","customBaseUrl":"http://127.0.0.1:11434/v1","config":{"apiKey":"%s"}}' \
    "$SMOKE_AI_CREDENTIAL"
)"
STATUS="$(
  request_status "$PLAIN_BASE_URL" POST /api/ai/config "$TMP_DIR/ai_config_post.headers" "$TMP_DIR/ai_config_post.body" \
    -H "Cookie: ${SESSION_COOKIE}" \
    -H "Origin: ${COMPOSE_ORIGIN}" \
    -H 'Content-Type: application/json' \
    --data "$AI_CONFIG_PAYLOAD"
)"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on POST /api/ai/config, got ${STATUS} (body: $(cat "$TMP_DIR/ai_config_post.body"))"
if ! grep -q '"success":true' "$TMP_DIR/ai_config_post.body"; then
  fail "Expected success response on POST /api/ai/config (body: $(cat "$TMP_DIR/ai_config_post.body"))"
fi

STATUS="$(
  request_status "$PLAIN_BASE_URL" GET /api/ai/config "$TMP_DIR/ai_config_get.headers" "$TMP_DIR/ai_config_get.body" \
    -H "Cookie: ${SESSION_COOKIE}"
)"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on GET /api/ai/config, got ${STATUS} (body: $(cat "$TMP_DIR/ai_config_get.body"))"
if grep -Fq "$SMOKE_AI_CREDENTIAL" "$TMP_DIR/ai_config_get.body"; then
  fail "GET /api/ai/config leaked plaintext credential in response body"
fi
if ! node --input-type=module - "$TMP_DIR/ai_config_get.body" <<'EOF'
import fs from 'node:fs';

const [bodyPath] = process.argv.slice(2);
const die = (msg) => {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
};

const payload = JSON.parse(fs.readFileSync(bodyPath, 'utf8'));
const active = Array.isArray(payload?.configs) ? payload.configs[0] : null;
if (!active || typeof active !== 'object') {
  die('Expected active config entry in GET /api/ai/config');
}
if (active.provider_id !== 'openai-compatible') {
  die(
    `Expected provider_id 'openai-compatible', got ${JSON.stringify(active.provider_id)}`,
  );
}
if (active.model_id !== 'smoke-local-model') {
  die(
    `Expected model_id 'smoke-local-model', got ${JSON.stringify(active.model_id)}`,
  );
}
if (active.custom_base_url !== 'http://127.0.0.1:11434/v1') {
  die(
    `Expected custom_base_url 'http://127.0.0.1:11434/v1', got ${JSON.stringify(active.custom_base_url)}`,
  );
}
if (active.has_api_key !== true) {
  die(
    `Expected decrypted has_api_key=true, got ${JSON.stringify(active.has_api_key)}`,
  );
}
if (active.model_available !== true) {
  die(
    `Expected model_available=true, got ${JSON.stringify(active.model_available)}`,
  );
}
if (payload.aiConfigured !== true) {
  die(`Expected aiConfigured=true, got ${JSON.stringify(payload.aiConfigured)}`);
}
if (payload.aiEnabled !== false) {
  die(`Expected persisted aiEnabled=false, got ${JSON.stringify(payload.aiEnabled)}`);
}
EOF
then
  fail "GET /api/ai/config verification failed (body: $(cat "$TMP_DIR/ai_config_get.body"))"
fi

# ==============================================================================
# Mode 2: Reverse-proxy container with ORIGIN unset (Dockerfile header defaults)
# ==============================================================================

# 1. Fail-closed HTTP 403 on plain-HTTP form POST /login without X-Forwarded-Proto
STATUS="$(
  request_status "$PROXY_BASE_URL" POST /login "$TMP_DIR/proxy_no_proto.headers" "$TMP_DIR/proxy_no_proto.body" \
    -H 'Accept: text/html' \
    -H "Origin: ${PROXY_BASE_URL}" \
    --data-urlencode "password=${SMOKE_PASSWORD}" \
    --data-urlencode 'returnTo=/'
)"
[[ "$STATUS" == "403" ]] || fail "Expected fail-closed HTTP 403 on ORIGIN-unset POST /login without X-Forwarded-Proto, got ${STATUS} (body: $(cat "$TMP_DIR/proxy_no_proto.body"))"
if [[ -n "$(extract_cookie_pair "$TMP_DIR/proxy_no_proto.headers" "feed-me-maybe-session")" ]]; then
  fail "ORIGIN-unset POST /login without X-Forwarded-Proto must not issue a session cookie"
fi

# 2. TLS reverse proxy (X-Forwarded-Proto: https + X-Forwarded-Host)
PROXY_HTTPS_HOST="feed.example.test"
PROXY_HTTPS_ORIGIN="https://${PROXY_HTTPS_HOST}"

STATUS="$(
  request_status "$PROXY_BASE_URL" GET /login "$TMP_DIR/proxy_https_get.headers" "$TMP_DIR/proxy_https_get.body" \
    -H 'X-Forwarded-Proto: https' \
    -H "X-Forwarded-Host: ${PROXY_HTTPS_HOST}"
)"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on reverse-proxy HTTPS GET /login, got ${STATUS}"
assert_cookie_secure_flag "$TMP_DIR/proxy_https_get.headers" "feed-me-maybe-csrf" "true" "reverse-proxy HTTPS GET /login"
PROXY_HTTPS_CSRF_COOKIE="$(extract_cookie_pair "$TMP_DIR/proxy_https_get.headers" "feed-me-maybe-csrf")"

STATUS="$(
  request_status "$PROXY_BASE_URL" POST /login "$TMP_DIR/proxy_https_cross.headers" "$TMP_DIR/proxy_https_cross.body" \
    -H 'Accept: text/html' \
    -H 'X-Forwarded-Proto: https' \
    -H "X-Forwarded-Host: ${PROXY_HTTPS_HOST}" \
    -H 'Origin: https://evil.example' \
    --data-urlencode "password=${SMOKE_PASSWORD}" \
    --data-urlencode 'returnTo=/'
)"
[[ "$STATUS" == "403" ]] || fail "Expected HTTP 403 on cross-origin reverse-proxy POST /login, got ${STATUS}"

STATUS="$(
  request_status "$PROXY_BASE_URL" POST /login "$TMP_DIR/proxy_https_login.headers" "$TMP_DIR/proxy_https_login.body" \
    -H 'Accept: text/html' \
    -H 'X-Forwarded-Proto: https' \
    -H "X-Forwarded-Host: ${PROXY_HTTPS_HOST}" \
    -H "Origin: ${PROXY_HTTPS_ORIGIN}" \
    -H "Cookie: ${PROXY_HTTPS_CSRF_COOKIE}" \
    --data-urlencode "password=${SMOKE_PASSWORD}" \
    --data-urlencode 'returnTo=/'
)"
[[ "$STATUS" == "303" ]] || fail "Expected HTTP 303 on reverse-proxy HTTPS form POST /login, got ${STATUS} (body: $(cat "$TMP_DIR/proxy_https_login.body"))"
PROXY_HTTPS_LOCATION="$(extract_header_value "$TMP_DIR/proxy_https_login.headers" "Location")"
[[ "$PROXY_HTTPS_LOCATION" == "/" ]] || fail "Expected Location '/' on reverse-proxy HTTPS form POST /login, got '${PROXY_HTTPS_LOCATION}'"
assert_cookie_secure_flag "$TMP_DIR/proxy_https_login.headers" "feed-me-maybe-session" "true" "reverse-proxy HTTPS form POST /login"
assert_cookie_secure_flag "$TMP_DIR/proxy_https_login.headers" "feed-me-maybe-csrf" "true" "reverse-proxy HTTPS form POST /login"

# 3. Non-standard TLS proxy port (X-Forwarded-Port: 8443)
STATUS="$(
  request_status "$PROXY_BASE_URL" POST /login "$TMP_DIR/proxy_port_mismatch.headers" "$TMP_DIR/proxy_port_mismatch.body" \
    -H 'Accept: text/html' \
    -H 'X-Forwarded-Proto: https' \
    -H "X-Forwarded-Host: ${PROXY_HTTPS_HOST}" \
    -H 'X-Forwarded-Port: 8443' \
    -H "Origin: ${PROXY_HTTPS_ORIGIN}" \
    --data-urlencode "password=${SMOKE_PASSWORD}" \
    --data-urlencode 'returnTo=/'
)"
[[ "$STATUS" == "403" ]] || fail "Expected HTTP 403 when Origin omits X-Forwarded-Port 8443, got ${STATUS}"

STATUS="$(
  request_status "$PROXY_BASE_URL" POST /login "$TMP_DIR/proxy_port_8443.headers" "$TMP_DIR/proxy_port_8443.body" \
    -H 'Accept: text/html' \
    -H 'X-Forwarded-Proto: https' \
    -H "X-Forwarded-Host: ${PROXY_HTTPS_HOST}" \
    -H 'X-Forwarded-Port: 8443' \
    -H "Origin: ${PROXY_HTTPS_ORIGIN}:8443" \
    --data-urlencode "password=${SMOKE_PASSWORD}" \
    --data-urlencode 'returnTo=/'
)"
[[ "$STATUS" == "303" ]] || fail "Expected HTTP 303 on reverse-proxy HTTPS port 8443 form POST /login, got ${STATUS} (body: $(cat "$TMP_DIR/proxy_port_8443.body"))"
PROXY_PORT_LOCATION="$(extract_header_value "$TMP_DIR/proxy_port_8443.headers" "Location")"
[[ "$PROXY_PORT_LOCATION" == "/" ]] || fail "Expected Location '/' on reverse-proxy port 8443 form POST /login, got '${PROXY_PORT_LOCATION}'"
assert_cookie_secure_flag "$TMP_DIR/proxy_port_8443.headers" "feed-me-maybe-session" "true" "reverse-proxy port 8443 form POST /login"
assert_cookie_secure_flag "$TMP_DIR/proxy_port_8443.headers" "feed-me-maybe-csrf" "true" "reverse-proxy port 8443 form POST /login"

# 4. Plain-HTTP reverse proxy (X-Forwarded-Proto: http + X-Forwarded-Host)
PROXY_HTTP_HOST="lan.example.test"
PROXY_HTTP_ORIGIN="http://${PROXY_HTTP_HOST}"

STATUS="$(
  request_status "$PROXY_BASE_URL" POST /login "$TMP_DIR/proxy_http_login.headers" "$TMP_DIR/proxy_http_login.body" \
    -H 'Accept: text/html' \
    -H 'X-Forwarded-Proto: http' \
    -H "X-Forwarded-Host: ${PROXY_HTTP_HOST}" \
    -H "Origin: ${PROXY_HTTP_ORIGIN}" \
    --data-urlencode "password=${SMOKE_PASSWORD}" \
    --data-urlencode 'returnTo=/'
)"
[[ "$STATUS" == "303" ]] || fail "Expected HTTP 303 on reverse-proxy HTTP form POST /login, got ${STATUS} (body: $(cat "$TMP_DIR/proxy_http_login.body"))"
PROXY_HTTP_LOCATION="$(extract_header_value "$TMP_DIR/proxy_http_login.headers" "Location")"
[[ "$PROXY_HTTP_LOCATION" == "/" ]] || fail "Expected Location '/' on reverse-proxy HTTP form POST /login, got '${PROXY_HTTP_LOCATION}'"
assert_cookie_secure_flag "$TMP_DIR/proxy_http_login.headers" "feed-me-maybe-session" "false" "reverse-proxy HTTP form POST /login"
assert_cookie_secure_flag "$TMP_DIR/proxy_http_login.headers" "feed-me-maybe-csrf" "false" "reverse-proxy HTTP form POST /login"

echo "[smoke] Stopping containers cleanly..."
stop_and_verify_containers "$PLAIN_CONTAINER_NAME" "$PROXY_CONTAINER_NAME"
SMOKE_PASSED=1

ELAPSED=$((SECONDS - START_SECONDS))
echo "[smoke] Container smoke check passed in ${ELAPSED}s."
