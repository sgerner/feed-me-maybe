#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="${SMOKE_REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
DEFAULT_IMAGE_TAG="feed-me-maybe:ci"
IMAGE_TAG_WAS_SET="${IMAGE_TAG+1}"
IMAGE_TAG="${IMAGE_TAG:-$DEFAULT_IMAGE_TAG}"
CONTAINER_NAME="feed-me-maybe-smoke-$$-${RANDOM}"
MAX_WAIT_SECONDS="${SMOKE_TIMEOUT_SECONDS:-15}"
ORIGIN_URL="http://127.0.0.1:3000"

TMP_DIR="$(mktemp -d)"
CONTAINER_STARTED=0
SMOKE_PASSED=0
DIAGNOSTICS_PRINTED=0

print_diagnostics() {
  if [[ "$DIAGNOSTICS_PRINTED" -eq 1 ]] || [[ "$CONTAINER_STARTED" -eq 0 ]]; then
    return
  fi
  DIAGNOSTICS_PRINTED=1
  {
    echo "[smoke] Health and container state for ${CONTAINER_NAME}:"
    docker inspect --format 'status={{.State.Status}} exitCode={{.State.ExitCode}} oomKilled={{.State.OOMKilled}} error={{.State.Error}} health={{if .State.Health}}{{json .State.Health}}{{else}}none{{end}}' "$CONTAINER_NAME" || true
    echo "[smoke] Container logs for ${CONTAINER_NAME}:"
    docker logs "$CONTAINER_NAME" || true
  } >&2
}

cleanup() {
  local exit_code=$?
  trap - EXIT INT TERM

  if [[ "$exit_code" -ne 0 ]] || [[ "$SMOKE_PASSED" -ne 1 ]]; then
    print_diagnostics
    if [[ "$CONTAINER_STARTED" -eq 1 ]]; then
      docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
    fi
    rm -rf "$TMP_DIR"
    exit 1
  fi

  if [[ "$CONTAINER_STARTED" -eq 1 ]]; then
    docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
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
  local method="$1"
  local path="$2"
  local headers_out="$3"
  local body_out="$4"
  shift 4

  local http_code
  if ! http_code="$(
    curl -sS --noproxy '*' --max-time 5 \
      -X "$method" \
      -D "$headers_out" \
      -o "$body_out" \
      -w '%{http_code}' \
      "$@" \
      "${BASE_URL}${path}"
  )"; then
    fail "HTTP request failed: ${method} ${path}"
  fi
  printf '%s' "$http_code"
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
  if ! env -u PORT -u APP_SECRET -u ORIGIN -u COOKIE_SECURE \
    APP_PASSWORD="$compose_check_pw" \
    docker compose -f "$compose_file" --env-file /dev/null config --format json >"$TMP_DIR/compose_config.json" 2>"$TMP_DIR/compose_valid.err"; then
    fail "docker compose --env-file /dev/null config failed: $(cat "$TMP_DIR/compose_valid.err")"
  fi

  if ! node --input-type=module - "$REPO_ROOT" "$RESOLVED_DOCKERFILE" "$TMP_DIR/compose_config.json" "$compose_check_pw" <<'EOF'
import fs from 'node:fs';
import path from 'node:path';

const [repoRoot, expectedDockerfileRel, composeJsonPath, expectedPassword] =
  process.argv.slice(2);
const die = (msg) => {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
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

const envMap = {};
if (Array.isArray(service.environment)) {
  for (const item of service.environment) {
    const eqIndex = String(item).indexOf('=');
    if (eqIndex === -1) {
      envMap[String(item)] = null;
    } else {
      envMap[String(item).slice(0, eqIndex)] = String(item).slice(eqIndex + 1);
    }
  }
} else if (service.environment && typeof service.environment === 'object') {
  Object.assign(envMap, service.environment);
}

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

const ports = Array.isArray(service.ports) ? service.ports : [];
const hasDefaultPortMapping = ports.some(
  (port) =>
    port &&
    typeof port === 'object' &&
    Number(port.target) === 3000 &&
    String(port.published) === '3000',
);
if (!hasDefaultPortMapping) {
  die(
    'services.rss-reader.ports must map default host port 3000 to container port 3000',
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
EOF
  then
    fail "docker-compose.yml validation failed"
  fi

  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf 'dockerfile=%s\n' "$RESOLVED_DOCKERFILE" >>"$GITHUB_OUTPUT"
  fi
  echo "[smoke] Validated deployment manifests (dockerfile=${RESOLVED_DOCKERFILE})."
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
echo "[smoke] Starting container ${CONTAINER_NAME} from ${IMAGE_TAG}..."
docker run -d \
  --name "$CONTAINER_NAME" \
  -p 127.0.0.1::3000 \
  --dns 127.0.0.1 \
  --add-host models.dev:127.0.0.1 \
  -e "APP_PASSWORD=${SMOKE_PASSWORD}" \
  -e "APP_SECRET=${SMOKE_SECRET}" \
  -e "ORIGIN=${ORIGIN_URL}" \
  --health-interval=1s \
  --health-start-interval=250ms \
  --health-timeout=3s \
  --health-start-period=5s \
  --health-retries=5 \
  "$IMAGE_TAG" >/dev/null
CONTAINER_STARTED=1

DEADLINE=$((SECONDS + MAX_WAIT_SECONDS))
CONTAINER_STATE=""
while true; do
  if ! CONTAINER_STATE="$(
    docker inspect --format '{{.State.Status}}:{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$CONTAINER_NAME"
  )"; then
    fail "Unable to inspect container ${CONTAINER_NAME}"
  fi

  case "$CONTAINER_STATE" in
    running:healthy)
      break
      ;;
    running:starting | created:starting)
      if ((SECONDS >= DEADLINE)); then
        fail "Timed out after ${MAX_WAIT_SECONDS}s waiting for running:healthy (last state: ${CONTAINER_STATE})"
      fi
      sleep 0.2
      ;;
    *)
      fail "Container entered unexpected state '${CONTAINER_STATE}' while waiting for running:healthy"
      ;;
  esac
done

echo "[smoke] Container reached ${CONTAINER_STATE}."

CONFIGURED_USER="$(docker inspect --format '{{.Config.User}}' "$CONTAINER_NAME")"
if [[ "$CONFIGURED_USER" != "node" && "$CONFIGURED_USER" != "1000" && "$CONFIGURED_USER" != "1000:1000" ]]; then
  fail "Expected container to run as unprivileged 'node' user, got '${CONFIGURED_USER:-root}'"
fi

PORT_BINDING="$(docker port "$CONTAINER_NAME" 3000/tcp | head -n 1)"
if [[ -z "$PORT_BINDING" ]]; then
  fail "Failed to resolve ephemeral host port for 3000/tcp"
fi
BASE_URL="http://${PORT_BINDING}"

# 1. Public login page
STATUS="$(request_status GET /login "$TMP_DIR/login_get.headers" "$TMP_DIR/login_get.body")"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on GET /login, got ${STATUS}"

# 2. Compiled PWA service worker asset
STATUS="$(request_status GET /service-worker.js "$TMP_DIR/sw.headers" "$TMP_DIR/sw.body")"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on GET /service-worker.js, got ${STATUS}"

# 3. Unauthenticated API rejection
STATUS="$(request_status GET /api/feeds "$TMP_DIR/feeds_unauth.headers" "$TMP_DIR/feeds_unauth.body")"
[[ "$STATUS" == "401" ]] || fail "Expected HTTP 401 on unauthenticated GET /api/feeds, got ${STATUS}"

# 4. Sign-in and session cookie issuance
LOGIN_PAYLOAD="$(printf '{"password":"%s"}' "$SMOKE_PASSWORD")"
STATUS="$(
  request_status POST /api/login "$TMP_DIR/login_post.headers" "$TMP_DIR/login_post.body" \
    -H 'Content-Type: application/json' \
    -H "Origin: ${ORIGIN_URL}" \
    --data "$LOGIN_PAYLOAD"
)"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on POST /api/login, got ${STATUS} (body: $(cat "$TMP_DIR/login_post.body"))"

SESSION_COOKIE="$(
  tr -d '\r' <"$TMP_DIR/login_post.headers" \
    | sed -nE 's/^[Ss][Ee][Tt]-[Cc][Oo][Oo][Kk][Ii][Ee]:[[:space:]]*(feed-me-maybe-session=[^;[:space:]]+).*/\1/p' \
    | tail -n 1
)"
if [[ -z "$SESSION_COOKIE" ]]; then
  fail "POST /api/login did not return a feed-me-maybe-session cookie"
fi

# 5. Authenticated feeds query (verifies SQLite session + schema queries)
STATUS="$(
  request_status GET /api/feeds "$TMP_DIR/feeds_auth.headers" "$TMP_DIR/feeds_auth.body" \
    -H "Cookie: ${SESSION_COOKIE}"
)"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on authenticated GET /api/feeds, got ${STATUS} (body: $(cat "$TMP_DIR/feeds_auth.body"))"

if ! grep -q '"feeds"' "$TMP_DIR/feeds_auth.body"; then
  fail "Authenticated GET /api/feeds response did not include feeds payload"
fi

# 6. Authenticated settings mutation CSRF rejection (without Origin) and write (with Origin)
SETTINGS_PAYLOAD='{"key":"ai_enabled","value":"false"}'
STATUS="$(
  request_status POST /api/settings "$TMP_DIR/settings_no_origin.headers" "$TMP_DIR/settings_no_origin.body" \
    -H "Cookie: ${SESSION_COOKIE}" \
    -H 'Content-Type: application/json' \
    --data "$SETTINGS_PAYLOAD"
)"
[[ "$STATUS" == "403" ]] || fail "Expected HTTP 403 on POST /api/settings without Origin, got ${STATUS} (body: $(cat "$TMP_DIR/settings_no_origin.body"))"
if ! grep -q '"CSRF validation failed"' "$TMP_DIR/settings_no_origin.body"; then
  fail "Expected CSRF validation error on POST /api/settings without Origin (body: $(cat "$TMP_DIR/settings_no_origin.body"))"
fi

STATUS="$(
  request_status POST /api/settings "$TMP_DIR/settings_origin.headers" "$TMP_DIR/settings_origin.body" \
    -H "Cookie: ${SESSION_COOKIE}" \
    -H "Origin: ${ORIGIN_URL}" \
    -H 'Content-Type: application/json' \
    --data "$SETTINGS_PAYLOAD"
)"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on POST /api/settings with Origin, got ${STATUS} (body: $(cat "$TMP_DIR/settings_origin.body"))"
if ! grep -q '"success":true' "$TMP_DIR/settings_origin.body"; then
  fail "Expected success response on POST /api/settings with Origin (body: $(cat "$TMP_DIR/settings_origin.body"))"
fi

# 7. APP_SECRET credential encryption & decryption via loopback customBaseUrl
SMOKE_AI_CREDENTIAL="smoke-ai-cred-$$-${RANDOM}"
AI_CONFIG_PAYLOAD="$(
  printf '{"providerId":"openai-compatible","modelId":"smoke-local-model","customBaseUrl":"http://127.0.0.1:11434/v1","config":{"apiKey":"%s"}}' \
    "$SMOKE_AI_CREDENTIAL"
)"
STATUS="$(
  request_status POST /api/ai/config "$TMP_DIR/ai_config_post.headers" "$TMP_DIR/ai_config_post.body" \
    -H "Cookie: ${SESSION_COOKIE}" \
    -H "Origin: ${ORIGIN_URL}" \
    -H 'Content-Type: application/json' \
    --data "$AI_CONFIG_PAYLOAD"
)"
[[ "$STATUS" == "200" ]] || fail "Expected HTTP 200 on POST /api/ai/config, got ${STATUS} (body: $(cat "$TMP_DIR/ai_config_post.body"))"
if ! grep -q '"success":true' "$TMP_DIR/ai_config_post.body"; then
  fail "Expected success response on POST /api/ai/config (body: $(cat "$TMP_DIR/ai_config_post.body"))"
fi

STATUS="$(
  request_status GET /api/ai/config "$TMP_DIR/ai_config_get.headers" "$TMP_DIR/ai_config_get.body" \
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

echo "[smoke] Stopping container cleanly..."
docker stop -t 5 "$CONTAINER_NAME" >/dev/null
if ! STOPPED_STATE="$(
  docker inspect --format '{{.State.Status}}:{{.State.ExitCode}}:{{.State.OOMKilled}}' "$CONTAINER_NAME"
)"; then
  fail "Unable to inspect stopped container ${CONTAINER_NAME}"
fi
if [[ "$STOPPED_STATE" != "exited:0:false" ]]; then
  fail "Expected stopped container state 'exited:0:false', got '${STOPPED_STATE}'"
fi
SMOKE_PASSED=1

ELAPSED=$((SECONDS - START_SECONDS))
echo "[smoke] Container smoke check passed in ${ELAPSED}s."
