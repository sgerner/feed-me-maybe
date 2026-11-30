#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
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
    docker inspect --format 'status={{.State.Status}} exitCode={{.State.ExitCode}} error={{.State.Error}} health={{if .State.Health}}{{json .State.Health}}{{else}}none{{end}}' "$CONTAINER_NAME" || true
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

request_status() {
  local method="$1"
  local path="$2"
  local headers_out="$3"
  local body_out="$4"
  shift 4

  local http_code
  if ! http_code="$(
    curl -sS --max-time 5 \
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

if [[ "${BUILD_IMAGE:-0}" == "1" ]] || { [[ -z "$IMAGE_TAG_WAS_SET" ]] && ! docker image inspect "$IMAGE_TAG" >/dev/null 2>&1; }; then
  echo "[smoke] Building Docker image ${IMAGE_TAG}..."
  docker build -t "$IMAGE_TAG" "$REPO_ROOT"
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

echo "[smoke] Stopping container cleanly..."
docker stop -t 5 "$CONTAINER_NAME" >/dev/null
SMOKE_PASSED=1

ELAPSED=$((SECONDS - START_SECONDS))
echo "[smoke] Container smoke check passed in ${ELAPSED}s."
