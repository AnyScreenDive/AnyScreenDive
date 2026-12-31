#!/usr/bin/env bash
set -euo pipefail

REPO_SLUG="AnyScreenDive/AnyScreenDive"
RELEASE_BASE_URL="${ANYSCREENDIVE_RELEASE_BASE_URL:-https://github.com/${REPO_SLUG}/releases}"
REPO_URL="${ANYSCREENDIVE_REPO_URL:-https://github.com/${REPO_SLUG}.git}"
BRANCH="${ANYSCREENDIVE_BRANCH:-main}"
TARGET_VERSION=""
INSTALL_DIR=""
FROM_SOURCE=0
NO_BROWSER=0
FORCE_INSTALL_BROWSER=0
INSTALL_DEV=0
START_REMOTE=0
REMOTE_PORT="${ANYSCREENDIVE_PORT:-19627}"

usage() {
  cat <<'EOF'
Usage: install.sh [options]

One-line installer for AnyScreenDive (macOS Apple Silicon/Intel & Linux x64/arm64):
  curl -fsSL https://github.com/AnyScreenDive/AnyScreenDive/releases/latest/download/install.sh | bash
  curl -fsSL https://github.com/AnyScreenDive/AnyScreenDive/releases/latest/download/install.sh | bash -s -- --remote

Options:
  --version <vX.Y.Z|latest>  Release version to install (default: latest)
  --dir <path>               Target directory (release default: ~/.local/share/anyscreendive/app; source: ~/AnyScreenDive)
  --from-source              Clone & build from source instead of downloading a prebuilt release tarball
  --branch <name>            Git branch/tag (implies --from-source; default: main)
  --repo-url <url>           Override git repository URL (implies --from-source)
  --install-browser          Always install Playwright Chromium
  --no-browser               Skip automatic Chromium installation
  --remote                   Start remote HTTPS daemon after setup completes
  --dev                      Install Skydive development/test dependencies (implies --from-source)
  -h, --help                 Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || { echo "ERROR: --version requires a version tag." >&2; exit 2; }
      TARGET_VERSION="$2"; shift 2 ;;
    --version=*) TARGET_VERSION="${1#--version=}"; shift ;;
    --dir)
      [ "$#" -ge 2 ] || { echo "ERROR: --dir requires a path." >&2; exit 2; }
      INSTALL_DIR="$2"; shift 2 ;;
    --dir=*) INSTALL_DIR="${1#--dir=}"; shift ;;
    --from-source) FROM_SOURCE=1; shift ;;
    --branch)
      [ "$#" -ge 2 ] || { echo "ERROR: --branch requires a branch name." >&2; exit 2; }
      BRANCH="$2"; FROM_SOURCE=1; shift 2 ;;
    --branch=*) BRANCH="${1#--branch=}"; FROM_SOURCE=1; shift ;;
    --repo-url)
      [ "$#" -ge 2 ] || { echo "ERROR: --repo-url requires a URL." >&2; exit 2; }
      REPO_URL="$2"; FROM_SOURCE=1; shift 2 ;;
    --repo-url=*) REPO_URL="${1#--repo-url=}"; FROM_SOURCE=1; shift ;;
    --install-browser) FORCE_INSTALL_BROWSER=1; shift ;;
    --no-browser) NO_BROWSER=1; shift ;;
    --remote) START_REMOTE=1; shift ;;
    --dev) INSTALL_DEV=1; FROM_SOURCE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if ! command -v curl >/dev/null 2>&1; then
  echo "ERROR: 'curl' is required." >&2
  exit 1
fi

case "$(uname -s)" in
  Darwin) OS_ID="darwin" ;;
  Linux) OS_ID="linux" ;;
  *) echo "ERROR: Unsupported operating system: $(uname -s) (expected Darwin or Linux)." >&2; exit 1 ;;
esac

case "$(uname -m)" in
  arm64|aarch64) ARCH_ID="arm64" ;;
  x86_64|amd64) ARCH_ID="x64" ;;
  *) echo "ERROR: Unsupported CPU architecture: $(uname -m) (expected arm64 or x64)." >&2; exit 1 ;;
esac

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$file"
  else
    return 1
  fi
}

has_installed_browser() {
  if [ "$OS_ID" = "darwin" ]; then
    for app in \
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
      "/Applications/Chromium.app/Contents/MacOS/Chromium" \
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"; do
      [ -x "$app" ] && return 0
    done
    compgen -G "${HOME}/Library/Caches/ms-playwright/chromium-*/chrome-mac*/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" >/dev/null 2>&1 && return 0
    compgen -G "${HOME}/Library/Caches/ms-playwright/chromium-*/chrome-mac*/Chromium.app/Contents/MacOS/Chromium" >/dev/null 2>&1 && return 0
    return 1
  fi
  for b in google-chrome google-chrome-stable chromium chromium-browser microsoft-edge; do
    command -v "$b" >/dev/null 2>&1 && return 0
  done
  [ -x /snap/bin/chromium ] && return 0
  compgen -G "${HOME}/.cache/ms-playwright/chromium-*/chrome-linux*/chrome" >/dev/null 2>&1 && return 0
  return 1
}

resolve_latest_version() {
  local api_url="https://api.github.com/repos/${REPO_SLUG}/releases/latest" tag=""
  tag="$(curl -fsSL --connect-timeout 4 --max-time 10 "$api_url" 2>/dev/null \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 || true)"
  if [ -z "$tag" ]; then
    local eff=""
    eff="$(curl -fsSL -o /dev/null -w '%{url_effective}' --connect-timeout 4 --max-time 10 "${RELEASE_BASE_URL%/}/latest" 2>/dev/null || true)"
    case "$eff" in
      */tag/v*) tag="${eff##*/tag/}" ;;
    esac
  fi
  [ -n "$tag" ] && printf '%s\n' "$tag"
}

TMP_DL=""
cleanup() {
  if [ -n "$TMP_DL" ] && [ -d "$TMP_DL" ]; then
    rm -rf "$TMP_DL"
  fi
}
trap cleanup EXIT

install_from_release() {
  local ver="$1" base_url="${RELEASE_BASE_URL%/}" asset_base archive_name archive_url sums_url
  local archive_path sums_path expected_sha actual_sha extract_dir top_dir
  if [ -z "$ver" ] || [ "$ver" = "latest" ]; then
    ver="$(resolve_latest_version || true)"
    [ -n "$ver" ] || return 1
  fi
  case "$ver" in
    v*) ;;
    *) ver="v${ver}" ;;
  esac

  archive_name="anyscreendive-${ver}-${OS_ID}-${ARCH_ID}.tar.gz"
  if [ -n "${ANYSCREENDIVE_RELEASE_BASE_URL:-}" ]; then
    asset_base="$base_url"
  else
    asset_base="${base_url}/download/${ver}"
  fi
  archive_url="${asset_base}/${archive_name}"
  sums_url="${asset_base}/SHA256SUMS.txt"

  TMP_DL="$(mktemp -d "${TMPDIR:-/tmp}/asd-install.XXXXXX")"
  archive_path="${TMP_DL}/${archive_name}"
  sums_path="${TMP_DL}/SHA256SUMS.txt"

  echo "==> Downloading ${archive_name} (${ver})"
  if ! curl --http1.1 -fsSL --connect-timeout 5 --max-time 300 "$archive_url" -o "$archive_path"; then
    echo "[warn] Release asset download failed: ${archive_url}" >&2
    return 1
  fi
  echo "==> Verifying SHA-256 checksum"
  if ! curl --http1.1 -fsSL --connect-timeout 5 --max-time 30 "$sums_url" -o "$sums_path"; then
    echo "ERROR: Missing checksum file: ${sums_url}" >&2
    return 1
  fi
  expected_sha="$(grep -E "[[:space:]]${archive_name}\$" "$sums_path" | awk '{print $1}' | head -n 1 || true)"
  if [ -z "$expected_sha" ]; then
    echo "ERROR: Checksum entry for ${archive_name} not found in SHA256SUMS.txt." >&2
    return 1
  fi
  actual_sha="$(sha256_file "$archive_path")"
  if [ "$actual_sha" != "$expected_sha" ]; then
    echo "ERROR: SHA-256 mismatch for ${archive_name} (expected ${expected_sha}, got ${actual_sha})." >&2
    exit 1
  fi
  echo "[ok] SHA-256 verified (${archive_name})"

  extract_dir="${TMP_DL}/extract"
  mkdir -p "$extract_dir" "$(dirname "$INSTALL_DIR")"
  tar -xzf "$archive_path" -C "$extract_dir"
  top_dir="$(find "$extract_dir" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [ -z "$top_dir" ] || [ ! -f "${top_dir}/core/dist/cli.mjs" ]; then
    echo "ERROR: Extracted archive is missing core/dist/cli.mjs." >&2
    exit 1
  fi
  local staging_dest="${INSTALL_DIR}.new.$$"
  rm -rf "$staging_dest"
  mv "$top_dir" "$staging_dest"
  rm -rf "$INSTALL_DIR"
  mv "$staging_dest" "$INSTALL_DIR"
  echo "[ok] Extracted release ${ver} -> ${INSTALL_DIR}"
}

install_from_source() {
  if ! command -v git >/dev/null 2>&1; then
    echo "ERROR: 'git' is required for source installs." >&2
    exit 1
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
}

USED_RELEASE=0
if [ "$FROM_SOURCE" -eq 0 ]; then
  [ -n "$INSTALL_DIR" ] || INSTALL_DIR="${ANYSCREENDIVE_INSTALL_DIR:-${HOME}/.local/share/anyscreendive/app}"
  if install_from_release "$TARGET_VERSION"; then
    USED_RELEASE=1
  elif [ -n "$TARGET_VERSION" ] || [ -n "${ANYSCREENDIVE_RELEASE_BASE_URL:-}" ]; then
    echo "ERROR: Failed to install requested release '${TARGET_VERSION:-latest}' from ${RELEASE_BASE_URL}." >&2
    exit 1
  elif command -v git >/dev/null 2>&1; then
    echo "[warn] GitHub Releases unavailable; falling back to source install via git." >&2
    [ -z "${ANYSCREENDIVE_INSTALL_DIR:-}" ] && INSTALL_DIR="${HOME}/AnyScreenDive"
    install_from_source
  else
    echo "ERROR: Could not fetch GitHub Release and 'git' is unavailable for source fallback." >&2
    exit 1
  fi
else
  [ -n "$INSTALL_DIR" ] || INSTALL_DIR="${ANYSCREENDIVE_INSTALL_DIR:-${HOME}/AnyScreenDive}"
  install_from_source
fi

SETUP_ARGS=()
[ "$USED_RELEASE" -eq 1 ] && SETUP_ARGS+=(--prebuilt)
[ "$INSTALL_DEV" -eq 1 ] && SETUP_ARGS+=(--dev)
if [ "$NO_BROWSER" -eq 0 ]; then
  if [ "$FORCE_INSTALL_BROWSER" -eq 1 ] || ! has_installed_browser; then
    SETUP_ARGS+=(--install-browser)
  else
    echo "[ok] Existing browser detected; skipping Chromium download (pass --install-browser to force)."
  fi
fi

SETUP_SCRIPT="${INSTALL_DIR}/scripts/setup.sh"
[ -f "$SETUP_SCRIPT" ] || SETUP_SCRIPT="${INSTALL_DIR}/scripts/setup-linux.sh"
bash "$SETUP_SCRIPT" ${SETUP_ARGS[@]+"${SETUP_ARGS[@]}"}

LAUNCHER="${HOME}/.local/bin/anyscreendive"
if [ "$START_REMOTE" -eq 1 ]; then
  if [ ! -x "$LAUNCHER" ]; then
    echo "ERROR: Expected launcher not found at ${LAUNCHER}" >&2
    exit 1
  fi
  DATA_DIR="${ANYSCREENDIVE_DATA_DIR:-${HOME}/.local/share/anyscreendive}"
  LOG_DIR="${DATA_DIR}/logs"
  mkdir -p "$LOG_DIR"
  echo "==> Starting AnyScreenDive remote HTTPS daemon on port ${REMOTE_PORT}"
  if command -v setsid >/dev/null 2>&1; then
    setsid nohup "$LAUNCHER" serve --remote --port "$REMOTE_PORT" --print-token --json \
      > "${LOG_DIR}/serve.log" 2> "${LOG_DIR}/serve.err" < /dev/null &
  else
    nohup "$LAUNCHER" serve --remote --port "$REMOTE_PORT" --print-token --json \
      > "${LOG_DIR}/serve.log" 2> "${LOG_DIR}/serve.err" < /dev/null &
  fi
  DAEMON_PID=$!
  CONTROL_FILE="${DATA_DIR}/app-control.json"
  READY=0
  for _ in $(seq 1 60); do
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
else
  echo ""
  echo "Ready! Start AnyScreenDive with:"
  echo "  anyscreendive open"
  echo "  anyscreendive serve --remote"
fi
