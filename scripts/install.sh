#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${ANYSCREENDIVE_INSTALL_DIR:-${HOME}/AnyScreenDive}"
BRANCH="${ANYSCREENDIVE_BRANCH:-main}"
REPO_URL="${ANYSCREENDIVE_REPO_URL:-https://github.com/AnyScreenDive/AnyScreenDive.git}"
INSTALL_BROWSER=1
INSTALL_DEV=0
START_REMOTE=0
REMOTE_PORT="${ANYSCREENDIVE_PORT:-19627}"

usage() {
  cat <<'EOF'
Usage: install.sh [--dir <path>] [--branch <name>] [--repo-url <url>] [--no-browser] [--remote] [--dev]

One-line zero-prerequisite Linux installer for AnyScreenDive:
  curl -fsSL https://raw.githubusercontent.com/AnyScreenDive/AnyScreenDive/main/scripts/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/AnyScreenDive/AnyScreenDive/main/scripts/install.sh | bash -s -- --remote

Options:
  --dir <path>       Target directory (default: ~/AnyScreenDive or $ANYSCREENDIVE_INSTALL_DIR)
  --branch <name>    Git branch or tag to install (default: main or $ANYSCREENDIVE_BRANCH)
  --repo-url <url>   Override git repository URL (default: GitHub or $ANYSCREENDIVE_REPO_URL)
  --no-browser       Skip automatic Chromium installation
  --remote           Start AnyScreenDive remote HTTPS daemon after setup completes
  --dev              Install Skydive development/test dependencies
  -h, --help         Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir)
      [ "$#" -ge 2 ] || { echo "ERROR: --dir requires a path." >&2; exit 2; }
      INSTALL_DIR="$2"; shift 2 ;;
    --dir=*) INSTALL_DIR="${1#--dir=}"; shift ;;
    --branch)
      [ "$#" -ge 2 ] || { echo "ERROR: --branch requires a branch name." >&2; exit 2; }
      BRANCH="$2"; shift 2 ;;
    --branch=*) BRANCH="${1#--branch=}"; shift ;;
    --repo-url)
      [ "$#" -ge 2 ] || { echo "ERROR: --repo-url requires a URL." >&2; exit 2; }
      REPO_URL="$2"; shift 2 ;;
    --repo-url=*) REPO_URL="${1#--repo-url=}"; shift ;;
    --no-browser) INSTALL_BROWSER=0; shift ;;
    --remote) START_REMOTE=1; shift ;;
    --dev) INSTALL_DEV=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

need_cmd() {
  local cmd="$1" hint="$2"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: '${cmd}' is required. ${hint}" >&2
    exit 1
  fi
}

need_cmd curl "Install with: sudo apt-get install -y curl (Debian/Ubuntu) or sudo dnf install -y curl (Fedora/RHEL)"
need_cmd git "Install with: sudo apt-get install -y git (Debian/Ubuntu) or sudo dnf install -y git (Fedora/RHEL)"

if [ "$(uname -s)" != "Linux" ]; then
  echo "ERROR: install.sh currently targets Linux hosts (detected: $(uname -s))." >&2
  exit 1
fi

is_remote_http_url() {
  case "$1" in
    http://*|https://*) return 0 ;;
    *) return 1 ;;
  esac
}

if is_remote_http_url "$REPO_URL" && [ ! -d "${INSTALL_DIR}/.git" ]; then
  if ! curl -fsSLI --connect-timeout 4 --max-time 8 "$REPO_URL" >/dev/null 2>&1; then
    probe_root="${REPO_URL%.git}"
    if ! curl -fsSLI --connect-timeout 4 --max-time 8 "$probe_root" >/dev/null 2>&1; then
      echo "ERROR: Cannot reach repository URL: ${REPO_URL}" >&2
      echo "Hint: set HTTPS_PROXY or pass --repo-url <mirror-git-url> / ANYSCREENDIVE_REPO_URL=<url>." >&2
      exit 1
    fi
  fi
fi

if [ -d "${INSTALL_DIR}/.git" ]; then
  echo "==> Updating existing checkout in ${INSTALL_DIR} (branch: ${BRANCH})"
  if ! git -C "$INSTALL_DIR" diff --quiet || ! git -C "$INSTALL_DIR" diff --cached --quiet; then
    echo "[warn] Local modifications detected in ${INSTALL_DIR}; skipping git pull and running setup in place." >&2
  else
    git -C "$INSTALL_DIR" fetch --depth=1 origin "$BRANCH"
    git -C "$INSTALL_DIR" checkout "$BRANCH"
    git -C "$INSTALL_DIR" merge --ff-only FETCH_HEAD
  fi
else
  if [ -e "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
    echo "ERROR: Target directory exists and is not empty: ${INSTALL_DIR}" >&2
    echo "Pass --dir <empty-path> or remove the directory first." >&2
    exit 1
  fi
  echo "==> Cloning ${REPO_URL} (branch: ${BRANCH}) -> ${INSTALL_DIR}"
  git clone --depth=1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
fi

SETUP_ARGS=()
[ "$INSTALL_DEV" -eq 1 ] && SETUP_ARGS+=(--dev)
[ "$INSTALL_BROWSER" -eq 1 ] && SETUP_ARGS+=(--install-browser)

bash "${INSTALL_DIR}/scripts/setup-linux.sh" "${SETUP_ARGS[@]}"

if [ "$START_REMOTE" -eq 1 ]; then
  LAUNCHER="${HOME}/.local/bin/anyscreendive"
  if [ ! -x "$LAUNCHER" ]; then
    echo "ERROR: Expected launcher not found at ${LAUNCHER}" >&2
    exit 1
  fi
  DATA_DIR="${ANYSCREENDIVE_DATA_DIR:-${HOME}/.local/share/anyscreendive}"
  LOG_DIR="${DATA_DIR}/logs"
  mkdir -p "$LOG_DIR"
  echo "==> Starting AnyScreenDive remote HTTPS daemon on port ${REMOTE_PORT}"
  setsid nohup "$LAUNCHER" serve --remote --port "$REMOTE_PORT" --print-token --json \
    > "${LOG_DIR}/serve.log" 2> "${LOG_DIR}/serve.err" < /dev/null &
  DAEMON_PID=$!
  CONTROL_FILE="${DATA_DIR}/app-control.json"
  READY=0
  for _ in $(seq 1 50); do
    if [ -s "$CONTROL_FILE" ] && kill -0 "$DAEMON_PID" 2>/dev/null; then
      READY=1
      break
    fi
    sleep 0.25
  done
  if [ "$READY" -eq 1 ]; then
    echo "[ok] Remote daemon started (pid=${DAEMON_PID})."
    SETUP_URL="$(sed -n 's/.*"setupUrl"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${LOG_DIR}/serve.log" | head -n1 || true)"
    if [ -n "$SETUP_URL" ]; then
      echo ""
      echo "  Setup Guide (HTTP): ${SETUP_URL}"
      echo ""
    fi
    "$LAUNCHER" open --print-url || true
    "$LAUNCHER" tls trust-cmd || true
  else
    echo "[warn] Daemon did not become ready in time. Check logs: ${LOG_DIR}/serve.err" >&2
    exit 1
  fi
fi
