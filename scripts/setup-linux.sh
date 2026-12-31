#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PRINT_SYSTEMD=0
INSTALL_DEV=0
INSTALL_BROWSER=0

for arg in "$@"; do
  case "$arg" in
    --print-systemd) PRINT_SYSTEMD=1 ;;
    --dev) INSTALL_DEV=1 ;;
    --install-browser) INSTALL_BROWSER=1 ;;
    -h|--help) echo "Usage: bash scripts/setup-linux.sh [--dev] [--install-browser] [--print-systemd]"; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

node_major() { command -v node >/dev/null 2>&1 && node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
if [ "$(node_major)" -lt 24 ] && [ -s "${HOME}/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1091
  source "${HOME}/.nvm/nvm.sh" >/dev/null 2>&1 || true; nvm use 24 >/dev/null 2>&1 || true
fi
if [ "$(node_major)" -lt 24 ]; then
  echo "ERROR: Node.js >= 24 is required (found: $(node -v 2>/dev/null || echo missing))." >&2
  if [ -s "${HOME}/.nvm/nvm.sh" ] || command -v nvm >/dev/null 2>&1; then
    echo "Run: nvm install 24 && nvm use 24" >&2
  else
    echo "Install via nvm: curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash && nvm install 24" >&2
  fi
  exit 1
fi

NODE_BIN="$(command -v node)"
NODE_DIR="$(dirname "$NODE_BIN")"

if [ "$PRINT_SYSTEMD" -eq 1 ]; then
  cat <<EOF
# Save to ~/.config/systemd/user/anyscreendive.service
# Enable: systemctl --user daemon-reload && systemctl --user enable --now anyscreendive
[Unit]
Description=AnyScreenDive Core Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${REPO_ROOT}
Environment=PATH=${NODE_DIR}:/usr/local/bin:/usr/bin:/bin
# Optional for Cloudflare DNS-01 (mode 0600 file):
# EnvironmentFile=-%h/.config/anyscreendive/acme.env
ExecStart=${NODE_BIN} ${REPO_ROOT}/core/dist/cli.mjs serve --remote --port 19627
Restart=on-failure
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=default.target
EOF
  exit 0
fi

probe_speed() {
  local url="$1"
  local max_time="${2:-4}"
  local range="${3:-}"
  local out code spd
  local -a extra=()
  [ -n "$range" ] && extra=(-r "$range")
  out="$(curl -fsSL "${extra[@]}" --connect-timeout 2 --max-time "$max_time" -o /dev/null -w '%{http_code} %{speed_download}' "$url" 2>/dev/null)" || { echo "0"; return 0; }
  code="${out%% *}"
  spd="${out##* }"
  spd="${spd%%.*}"
  if [ "$code" -ge 200 ] && [ "$code" -lt 400 ] 2>/dev/null && [ "${spd:-0}" -gt 0 ] 2>/dev/null; then
    echo "$spd"
  else
    echo "0"
  fi
}

resolve_pypi_wheel_url() {
  local index_url="$1"
  local body href origin
  body="$(curl --http1.1 -fsSL --connect-timeout 2 --max-time 4 "${index_url}pillow/" 2>/dev/null || true)"
  [ -n "$body" ] || return 1
  href="$(printf '%s' "$body" | grep -oE 'href="[^"]*manylinux[^"]*\.whl' | tail -n 1 | sed 's/^href="//; s/#.*$//' || true)"
  [ -n "$href" ] || href="$(printf '%s' "$body" | grep -oE 'href="[^"]+\.whl' | tail -n 1 | sed 's/^href="//; s/#.*$//' || true)"
  [ -n "$href" ] || return 1
  case "$href" in
    http://*|https://*) printf '%s\n' "$href" ;;
    /*)
      origin="$(printf '%s' "$index_url" | sed -E 's|^(https?://[^/]+).*|\1|')"
      printf '%s%s\n' "$origin" "$href"
      ;;
    *) printf '%spillow/%s\n' "$index_url" "$href" ;;
  esac
}

pick_ranked_pypi_mirrors() {
  local cand whl_url spd
  local -a entries=()
  for cand in "$@"; do
    whl_url="$(resolve_pypi_wheel_url "$cand" || true)"
    if [ -z "$whl_url" ]; then
      echo "[warn] PyPI index unreachable or no wheel link: ${cand}" >&2
      continue
    fi
    spd="$( { curl --http1.1 -fsSL -A "pip/25.0.1" -r 0-1048575 --connect-timeout 2 --max-time 4 -o /dev/null -w '%{http_code} %{speed_download} %{size_download}' "$whl_url" 2>/dev/null || true; } \
      | awk '$1>=200 && $1<400 && $3>=1048576 {split($2,a,"."); print a[1]+0; ok=1} END {if(!ok) print 0}')"
    if [ "${spd:-0}" -gt 0 ]; then
      echo "  [probe] ${cand} http1.1_wheel=${spd} B/s" >&2
      entries+=("${spd} ${cand}")
    else
      echo "[warn] PyPI wheel slow/unreachable: ${cand}" >&2
    fi
  done
  [ "${#entries[@]}" -gt 0 ] || return 1
  printf '%s\n' "${entries[@]}" | sort -rn | awk '{print $2}'
}

pick_fastest_mirror() {
  local suffix="$1"; shift
  local best_url="" best_spd=0 spd cand
  for cand in "$@"; do
    spd="$(probe_speed "${cand}${suffix}" 4)"
    if [ "$spd" -gt "$best_spd" ]; then
      best_spd="$spd"
      best_url="$cand"
    elif [ "$spd" -eq 0 ]; then
      echo "[warn] mirror unreachable/slow: ${cand}" >&2
    fi
  done
  [ -n "$best_url" ] && printf '%s\n' "$best_url"
}

url_host() {
  printf '%s' "$1" | sed -E 's|^https?://([^/:]+).*|\1|'
}

echo "==> AnyScreenDive Linux setup (repo=${REPO_ROOT}, node=${NODE_BIN} $("$NODE_BIN" -v))"
echo "==> Checking network & selecting fastest public mirrors"

NPM_REGISTRY="${NPM_CONFIG_REGISTRY:-${npm_config_registry:-}}"
if [ -n "$NPM_REGISTRY" ]; then
  echo "[ok] npm registry (from env): ${NPM_REGISTRY}"
else
  NPM_REGISTRY="$(pick_fastest_mirror "/zod/latest" "https://registry.npmjs.org" "https://registry.npmmirror.com" || true)"
  if [ -z "$NPM_REGISTRY" ]; then
    echo "ERROR: No reachable npm registry found. Set HTTPS_PROXY or NPM_CONFIG_REGISTRY and retry." >&2
    exit 1
  fi
  echo "[ok] npm registry selected: ${NPM_REGISTRY}"
fi

if [ "$(probe_speed "https://github.com" 3)" -eq 0 ]; then
  echo "[warn] github.com unreachable (non-blocking). Android scrcpy-server auto-download may time out; set SCRCPY_SERVER_PATH or HTTPS_PROXY if needed." >&2
fi

echo "==> Installing JS/TS workspaces and building"
npm_config_registry="$NPM_REGISTRY" npm --prefix "$REPO_ROOT" run setup
npm --prefix "$REPO_ROOT" run build

find_python() {
  for cand in python3.12 python3.13 python3 python; do
    if command -v "$cand" >/dev/null 2>&1; then
      local ok
      ok="$("$cand" -c 'import sys; print(1 if sys.version_info >= (3, 12) else 0)' 2>/dev/null || echo 0)"
      if [ "$ok" = "1" ]; then
        command -v "$cand"
        return 0
      fi
    fi
  done
  return 1
}

if PY_BIN="$(find_python)"; then
  echo "==> Setting up lightweight Skydive Python environment (${PY_BIN})"
  VENV_DIR="${REPO_ROOT}/skydive/.venv"
  if [ ! -x "${VENV_DIR}/bin/python" ]; then
    if ! "$PY_BIN" -m venv "$VENV_DIR"; then
      echo "[warn] python venv creation failed. Hint: sudo apt-get install -y python3-venv" >&2
    fi
  fi
  if [ -x "${VENV_DIR}/bin/python" ]; then
    PIP_BIN="${VENV_DIR}/bin/pip"
    PIP_TIMEOUT="${PIP_DEFAULT_TIMEOUT:-20}"
    PIP_ARGS=(--default-timeout="$PIP_TIMEOUT" --retries=2)
    PIP_MAJOR="$("${VENV_DIR}/bin/python" -c 'import pip; print(int(pip.__version__.split(".")[0]))' 2>/dev/null || echo 0)"
    local_pypi_candidates=()
    SELECTED_PYPI="${PIP_INDEX_URL:-}"
    if [ -n "$SELECTED_PYPI" ]; then
      echo "[ok] PyPI index (from env): ${SELECTED_PYPI}"
      local_pypi_candidates=("$SELECTED_PYPI")
    else
      while IFS= read -r mirror; do
        [ -n "$mirror" ] && local_pypi_candidates+=("$mirror")
      done < <(pick_ranked_pypi_mirrors \
        "https://mirrors.ustc.edu.cn/pypi/simple/" \
        "https://mirrors.aliyun.com/pypi/simple/" \
        "https://pypi.tuna.tsinghua.edu.cn/simple/" \
        "https://pypi.org/simple/" || true)
      if [ "${#local_pypi_candidates[@]}" -eq 0 ]; then
        echo "ERROR: No reachable PyPI index found. Set HTTPS_PROXY or PIP_INDEX_URL and retry." >&2
        exit 1
      fi
    fi

    install_py_ok=0
    for SELECTED_PYPI in "${local_pypi_candidates[@]}"; do
      echo "[ok] PyPI index selected: ${SELECTED_PYPI}"
      PIP_HOST="$(url_host "$SELECTED_PYPI")"
      PIP_ARGS=(--default-timeout="$PIP_TIMEOUT" --retries=2 -i "$SELECTED_PYPI" --trusted-host "$PIP_HOST")
      if [ "$PIP_MAJOR" -lt 23 ]; then
        echo "==> Upgrading pip (found major=${PIP_MAJOR})"
        "$PIP_BIN" install "${PIP_ARGS[@]}" --upgrade pip || { echo "[warn] pip upgrade failed on ${SELECTED_PYPI}; trying next mirror" >&2; continue; }
      fi
      # Install skydive/upstream with --no-deps to skip ~100 MB of unused voice/ONNX wheels (sherpa-onnx, onnxruntime, sounddevice).
      echo "==> Installing skydive/upstream (--no-deps, keeps upstream 0-diff)"
      if ! "$PIP_BIN" install "${PIP_ARGS[@]}" --no-deps -e "${REPO_ROOT}/skydive/upstream"; then
        echo "[warn] skydive/upstream install failed on ${SELECTED_PYPI}; trying next mirror" >&2
        continue
      fi
      if [ "$INSTALL_DEV" -eq 1 ]; then
        echo "==> Installing skydive_ext[dev] runtime + test deps"
        "$PIP_BIN" install "${PIP_ARGS[@]}" -e "${REPO_ROOT}/skydive[dev]" || { echo "[warn] skydive[dev] failed on ${SELECTED_PYPI}; trying next mirror" >&2; continue; }
      else
        echo "==> Installing skydive_ext runtime deps"
        "$PIP_BIN" install "${PIP_ARGS[@]}" -e "${REPO_ROOT}/skydive" || { echo "[warn] skydive failed on ${SELECTED_PYPI}; trying next mirror" >&2; continue; }
      fi
      install_py_ok=1
      break
    done
    if [ "$install_py_ok" -ne 1 ]; then
      echo "ERROR: Python dependency installation failed across all PyPI mirrors." >&2
      exit 1
    fi
    "${VENV_DIR}/bin/python" -c "import skydive_agent, skydive_ext; print('[ok] skydive/.venv ready (lean runtime)')"
  fi
else
  echo "[warn] Python >= 3.12 not found; skipping skydive/.venv. Hint: sudo apt-get install -y python3.12 python3.12-venv"
fi

if [ "$INSTALL_BROWSER" -eq 1 ]; then
  echo "==> Installing Chromium via anyscreendive browser install"
  "${NODE_BIN}" "${REPO_ROOT}/core/dist/cli.mjs" browser install
fi

echo "==> Probing optional runtimes"
has_chrome=0
for b in google-chrome google-chrome-stable chromium chromium-browser microsoft-edge; do
  if command -v "$b" >/dev/null 2>&1; then
    echo "[ok] browser: $(command -v "$b")"
    has_chrome=1
    break
  fi
done
if [ "$has_chrome" -eq 0 ] && [ -x /snap/bin/chromium ]; then
  echo "[ok] browser: /snap/bin/chromium"
  has_chrome=1
fi
if [ "$has_chrome" -eq 0 ] && compgen -G "${HOME}/.cache/ms-playwright/chromium-*/chrome-linux*/chrome" >/dev/null; then
  echo "[ok] browser: Playwright Chromium cache"
  has_chrome=1
fi
[ "$has_chrome" -eq 1 ] || echo "[warn] Chrome/Chromium missing. Run: node core/dist/cli.mjs browser install (or bash scripts/setup-linux.sh --install-browser)"

if command -v adb >/dev/null 2>&1; then echo "[ok] adb: $(command -v adb)"
else echo "[warn] adb missing (Android plugin). Hint: sudo apt-get install -y adb (Debian/Ubuntu) or android-tools-adb"; fi
if command -v ffmpeg >/dev/null 2>&1; then echo "[ok] ffmpeg: $(command -v ffmpeg)"
else echo "[warn] ffmpeg missing (MP4 recording). Hint: sudo apt-get install -y ffmpeg"; fi
if command -v x11vnc >/dev/null 2>&1 || command -v Xtigervnc >/dev/null 2>&1; then echo "[ok] VNC server found"
else echo "[warn] VNC server missing (optional local desktop). Hint: sudo apt-get install -y tigervnc-standalone-server openbox (or x11vnc xvfb)"; fi

echo "==> Done. Next steps:"
echo "  ${NODE_BIN} ${REPO_ROOT}/core/dist/cli.mjs doctor"
echo "  ${NODE_BIN} ${REPO_ROOT}/core/dist/cli.mjs serve --remote --port 19627"
echo "  bash scripts/setup-linux.sh --print-systemd"
