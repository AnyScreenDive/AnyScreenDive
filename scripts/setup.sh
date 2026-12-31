#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME_ROOT="${ANYSCREENDIVE_RUNTIME_ROOT:-${HOME}/.local/share/anyscreendive}"
MANAGED_NODE_DIR="${RUNTIME_ROOT}/node"
MANAGED_BIN_DIR="${RUNTIME_ROOT}/bin"
MANAGED_PYTHON_DIR="${RUNTIME_ROOT}/python"
LOCAL_BIN_DIR="${HOME}/.local/bin"

HOST_OS="$(uname -s)"
case "$HOST_OS" in
  Darwin) OS_ID="darwin" ;;
  Linux) OS_ID="linux" ;;
  *) echo "ERROR: Unsupported operating system: ${HOST_OS} (expected Darwin or Linux)." >&2; exit 1 ;;
esac

PRINT_SYSTEMD=0
INSTALL_DEV=0
INSTALL_BROWSER=0
PREBUILT=0

for arg in "$@"; do
  case "$arg" in
    --print-systemd) PRINT_SYSTEMD=1 ;;
    --dev) INSTALL_DEV=1 ;;
    --install-browser) INSTALL_BROWSER=1 ;;
    --prebuilt) PREBUILT=1 ;;
    -h|--help)
      echo "Usage: bash scripts/setup.sh [--prebuilt] [--dev] [--install-browser] [--print-systemd]"
      exit 0
      ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

SETUP_START_SEC="$(date +%s)"
TMP_WORK=""
cleanup_tmp() {
  if [ -n "${TMP_WORK}" ] && [ -d "${TMP_WORK}" ]; then
    rm -rf "${TMP_WORK}"
  fi
}
trap cleanup_tmp EXIT

ensure_tmp_dir() {
  if [ -z "${TMP_WORK}" ]; then
    TMP_WORK="$(mktemp -d "${TMPDIR:-/tmp}/asd-setup.XXXXXX")"
  fi
}

now_sec() { date +%s; }

probe_speed() {
  local url="$1"
  local max_time="${2:-4}"
  local range="${3:-}"
  local out code spd
  local -a extra=()
  [ -n "$range" ] && extra=(-r "$range")
  out="$(curl --http1.1 -fsSL ${extra[@]+"${extra[@]}"} --connect-timeout 2 --max-time "$max_time" -o /dev/null -w '%{http_code} %{speed_download}' "$url" 2>/dev/null)" || { echo "0"; return 0; }
  code="${out%% *}"
  spd="${out##* }"
  spd="${spd%%.*}"
  if [ "$code" -ge 200 ] && [ "$code" -lt 400 ] 2>/dev/null && [ "${spd:-0}" -gt 0 ] 2>/dev/null; then
    echo "$spd"
  else
    echo "0"
  fi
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

resolve_pypi_wheel_url() {
  local index_url="$1" pkg="${2:-pillow}" preferred="${3:-}"
  local body href origin
  body="$(curl --http1.1 -fsSL --connect-timeout 2 --max-time 4 "${index_url}${pkg}/" 2>/dev/null || true)"
  [ -n "$body" ] || return 1
  if [ -n "$preferred" ]; then
    href="$(printf '%s' "$body" | grep -oE "href=\"[^\"]*${preferred}[^\"]*\.whl" | tail -n 1 | sed 's/^href="//; s/#.*$//' || true)"
  else
    href="$(printf '%s' "$body" | grep -oE 'href="[^"]*(manylinux|macosx)[^"]*\.whl' | tail -n 1 | sed 's/^href="//; s/#.*$//' || true)"
    [ -n "$href" ] || href="$(printf '%s' "$body" | grep -oE 'href="[^"]+\.whl' | tail -n 1 | sed 's/^href="//; s/#.*$//' || true)"
  fi
  [ -n "$href" ] || return 1
  case "$href" in
    http://*|https://*) printf '%s\n' "$href" ;;
    /*)
      origin="$(printf '%s' "$index_url" | sed -E 's|^(https?://[^/]+).*|\1|')"
      printf '%s%s\n' "$origin" "$href"
      ;;
    *) printf '%s%s/%s\n' "$index_url" "$pkg" "$href" ;;
  esac
}

pick_ranked_pypi_mirrors() {
  local cand whl_url spd
  local -a entries=()
  for cand in "$@"; do
    whl_url="$(resolve_pypi_wheel_url "$cand" "pillow" || true)"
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

url_host() {
  printf '%s' "$1" | sed -E 's|^https?://([^/:]+).*|\1|'
}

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

detect_node_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo "x64" ;;
    aarch64|arm64) echo "arm64" ;;
    *)
      echo "ERROR: Unsupported CPU architecture: $(uname -m)" >&2
      exit 1
      ;;
  esac
}

node_major_of() {
  local bin="$1"
  [ -x "$bin" ] && "$bin" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0
}

node_major() {
  local bin
  bin="$(command -v node 2>/dev/null || true)"
  [ -n "$bin" ] && node_major_of "$bin" || echo 0
}

install_managed_node24() {
  local arch ext mirror_base shasums_url sums_file entry expected_sha archive_name archive_url archive_path extract_dir top_dir t0 elapsed
  t0="$(now_sec)"
  arch="$(detect_node_arch)"
  if [ "$OS_ID" = "linux" ] && command -v xz >/dev/null 2>&1; then ext="tar.xz"; else ext="tar.gz"; fi
  ensure_tmp_dir

  if [ -n "${ANYSCREENDIVE_NODE_DIST_URL:-}" ]; then
    mirror_base="${ANYSCREENDIVE_NODE_DIST_URL%/}"
    echo "==> Using Node.js dist mirror from env: ${mirror_base}"
  else
    echo "==> Probing Node.js 24 download mirrors (os=${OS_ID}, arch=${arch}, format=${ext})"
    mirror_base="$(pick_fastest_mirror "/latest-v24.x/SHASUMS256.txt" \
      "https://npmmirror.com/mirrors/node" \
      "https://nodejs.org/dist" || true)"
    if [ -z "$mirror_base" ]; then
      echo "ERROR: No reachable Node.js 24 download mirror found. Set ANYSCREENDIVE_NODE_DIST_URL or HTTPS_PROXY." >&2
      exit 1
    fi
    echo "[ok] Node.js mirror selected: ${mirror_base}"
  fi

  shasums_url="${mirror_base}/latest-v24.x/SHASUMS256.txt"
  sums_file="${TMP_WORK}/SHASUMS256.txt"
  curl --http1.1 -fsSL --connect-timeout 4 --max-time 15 "$shasums_url" -o "$sums_file"
  entry="$(grep -E "  node-v24\.[0-9]+\.[0-9]+-${OS_ID}-${arch}\.${ext}\$" "$sums_file" | head -n 1 || true)"
  if [ -z "$entry" ] && [ "$ext" = "tar.xz" ]; then
    ext="tar.gz"
    entry="$(grep -E "  node-v24\.[0-9]+\.[0-9]+-${OS_ID}-${arch}\.${ext}\$" "$sums_file" | head -n 1 || true)"
  fi
  if [ -z "$entry" ]; then
    echo "ERROR: Could not find node-v24.*-${OS_ID}-${arch}.${ext} in ${shasums_url}" >&2
    exit 1
  fi
  expected_sha="${entry%% *}"
  archive_name="${entry##*  }"
  archive_url="${mirror_base}/latest-v24.x/${archive_name}"
  archive_path="${TMP_WORK}/${archive_name}"
  echo "==> Downloading ${archive_name} -> ${MANAGED_NODE_DIR}"
  curl --http1.1 -fsSL --connect-timeout 5 --max-time 180 "$archive_url" -o "$archive_path"
  local actual_sha
  actual_sha="$(sha256_file "$archive_path")"
  if [ "$actual_sha" != "$expected_sha" ]; then
    echo "ERROR: SHA-256 mismatch for ${archive_name} (expected ${expected_sha}, got ${actual_sha})." >&2
    exit 1
  fi
  echo "[ok] Verified SHA-256 for ${archive_name}"

  extract_dir="${TMP_WORK}/node-extract"
  mkdir -p "$extract_dir" "$(dirname "$MANAGED_NODE_DIR")"
  if [ "$ext" = "tar.xz" ]; then
    tar -xJf "$archive_path" -C "$extract_dir"
  else
    tar -xzf "$archive_path" -C "$extract_dir"
  fi
  top_dir="$(find "$extract_dir" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [ -z "$top_dir" ] || [ ! -x "${top_dir}/bin/node" ]; then
    echo "ERROR: Extracted Node archive missing bin/node." >&2
    exit 1
  fi
  rm -rf "$MANAGED_NODE_DIR"
  mv "$top_dir" "$MANAGED_NODE_DIR"
  elapsed="$(( $(now_sec) - t0 ))"
  echo "[ok] Managed Node.js installed: $("${MANAGED_NODE_DIR}/bin/node" -v) (${elapsed}s)"
}

ensure_node24() {
  if [ "$(node_major)" -lt 24 ] && [ -x "${MANAGED_NODE_DIR}/bin/node" ] && [ "$(node_major_of "${MANAGED_NODE_DIR}/bin/node")" -ge 24 ]; then
    export PATH="${MANAGED_NODE_DIR}/bin:${PATH}"
  fi
  if [ "$(node_major)" -lt 24 ] && [ -s "${HOME}/.nvm/nvm.sh" ]; then
    # shellcheck disable=SC1091
    source "${HOME}/.nvm/nvm.sh" >/dev/null 2>&1 || true
    nvm use 24 >/dev/null 2>&1 || true
  fi
  if [ "$(node_major)" -lt 24 ]; then
    install_managed_node24
    export PATH="${MANAGED_NODE_DIR}/bin:${PATH}"
  fi
  NODE_BIN="$(command -v node)"
  NODE_DIR="$(dirname "$NODE_BIN")"
}

has_installed_browser() {
  if [ "$OS_ID" = "darwin" ]; then
    for app in \
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
      "/Applications/Chromium.app/Contents/MacOS/Chromium" \
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"; do
      [ -x "$app" ] && { echo "$app"; return 0; }
    done
    if compgen -G "${HOME}/Library/Caches/ms-playwright/chromium-*/chrome-mac*/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" >/dev/null 2>&1 \
      || compgen -G "${HOME}/Library/Caches/ms-playwright/chromium-*/chrome-mac*/Chromium.app/Contents/MacOS/Chromium" >/dev/null 2>&1; then
      echo "Playwright Chromium cache"
      return 0
    fi
    return 1
  fi
  for b in google-chrome google-chrome-stable chromium chromium-browser microsoft-edge; do
    if command -v "$b" >/dev/null 2>&1; then
      command -v "$b"
      return 0
    fi
  done
  if [ -x /snap/bin/chromium ]; then
    echo "/snap/bin/chromium"
    return 0
  fi
  if compgen -G "${HOME}/.cache/ms-playwright/chromium-*/chrome-linux*/chrome" >/dev/null 2>&1; then
    echo "Playwright Chromium cache"
    return 0
  fi
  return 1
}

ensure_node24

if [ "$PRINT_SYSTEMD" -eq 1 ]; then
  if [ "$OS_ID" != "linux" ]; then
    echo "ERROR: --print-systemd is supported on Linux only (detected: ${HOST_OS})." >&2
    exit 1
  fi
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
Environment=PATH=${NODE_DIR}:${LOCAL_BIN_DIR}:/usr/local/bin:/usr/bin:/bin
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

echo "==> AnyScreenDive setup (os=${OS_ID}, root=${REPO_ROOT}, node=${NODE_BIN} $("$NODE_BIN" -v), prebuilt=${PREBUILT})"

GITHUB_REACHABLE=1
if [ "$(probe_speed "https://github.com" 3)" -eq 0 ]; then
  GITHUB_REACHABLE=0
  echo "[warn] github.com unreachable (non-blocking). Android scrcpy-server auto-download may time out; set SCRCPY_SERVER_PATH, ANYSCREENDIVE_SCRCPY_MIRROR_URL, or HTTPS_PROXY if needed." >&2
fi

if [ "$PREBUILT" -eq 1 ]; then
  for required in "${REPO_ROOT}/core/dist/cli.mjs" "${REPO_ROOT}/web/workbench/dist/index.html"; do
    if [ ! -f "$required" ]; then
      echo "ERROR: Prebuilt artifact missing: ${required}" >&2
      exit 1
    fi
  done
  echo "[ok] Verified prebuilt JS/TS artifacts (skipping npm setup/build)"
else
  echo "==> Checking network & selecting fastest npm registry"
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
  BUILD_T0="$(now_sec)"
  echo "==> Installing JS/TS workspaces and building"
  npm_config_registry="$NPM_REGISTRY" npm --prefix "$REPO_ROOT" run setup
  npm --prefix "$REPO_ROOT" run build
  echo "[ok] JS/TS setup + build completed ($(( $(now_sec) - BUILD_T0 ))s)"
fi

find_python_with_venv() {
  local cand ok
  for cand in python3.12 python3.13 python3 python; do
    if command -v "$cand" >/dev/null 2>&1; then
      ok="$("$cand" -c 'import sys, venv, ensurepip; print(1 if sys.version_info >= (3, 12) else 0)' 2>/dev/null || echo 0)"
      if [ "$ok" = "1" ]; then
        command -v "$cand"
        return 0
      fi
    fi
  done
  return 1
}

resolve_pypi_candidates() {
  if [ -n "${PIP_INDEX_URL:-}" ]; then
    echo "[ok] PyPI index (from env): ${PIP_INDEX_URL}" >&2
    printf '%s\n' "$PIP_INDEX_URL"
    return 0
  fi
  pick_ranked_pypi_mirrors \
    "https://pypi.org/simple/" \
    "https://mirrors.ustc.edu.cn/pypi/simple/" \
    "https://mirrors.aliyun.com/pypi/simple/" \
    "https://pypi.tuna.tsinghua.edu.cn/simple/"
}

ensure_uv_binary() {
  local arch uv_whl_pat whl_url whl_path extract_dir found_uv cand
  local -a pypi_list=()
  if [ -x "${MANAGED_BIN_DIR}/uv" ]; then
    printf '%s\n' "${MANAGED_BIN_DIR}/uv"
    return 0
  fi
  if command -v uv >/dev/null 2>&1; then
    command -v uv
    return 0
  fi
  if ! command -v python3 >/dev/null 2>&1; then
    echo "ERROR: Python >= 3.12 is missing and python3 is unavailable to unpack uv wheel." >&2
    return 1
  fi
  case "$(uname -m)" in
    x86_64|amd64) arch="x86_64" ;;
    aarch64|arm64) arch="aarch64" ;;
    *) echo "ERROR: Unsupported architecture for uv bootstrap: $(uname -m)" >&2; return 1 ;;
  esac
  if [ "$OS_ID" = "darwin" ]; then
    if [ "$arch" = "aarch64" ]; then uv_whl_pat="macosx_.*_arm64"; else uv_whl_pat="macosx_.*_x86_64"; fi
  else
    uv_whl_pat="manylinux.*_${arch}"
  fi
  ensure_tmp_dir
  mkdir -p "$MANAGED_BIN_DIR"

  if [ -n "${ANYSCREENDIVE_UV_DOWNLOAD_URL:-}" ]; then
    whl_path="${TMP_WORK}/uv-download.bin"
    echo "==> Downloading uv from env override: ${ANYSCREENDIVE_UV_DOWNLOAD_URL}" >&2
    curl --http1.1 -fsSL --connect-timeout 5 --max-time 60 "$ANYSCREENDIVE_UV_DOWNLOAD_URL" -o "$whl_path"
    if tar -tzf "$whl_path" >/dev/null 2>&1; then
      extract_dir="${TMP_WORK}/uv-extract"
      mkdir -p "$extract_dir"
      tar -xzf "$whl_path" -C "$extract_dir"
      found_uv="$(find "$extract_dir" -type f -name uv | head -n 1)"
      [ -n "$found_uv" ] || { echo "ERROR: uv binary missing from tarball." >&2; return 1; }
      cp "$found_uv" "${MANAGED_BIN_DIR}/uv"
      chmod +x "${MANAGED_BIN_DIR}/uv"
      printf '%s\n' "${MANAGED_BIN_DIR}/uv"
      return 0
    fi
  fi

  if [ "$#" -gt 0 ]; then
    pypi_list=("$@")
  else
    while IFS= read -r cand; do
      [ -n "$cand" ] && pypi_list+=("$cand")
    done < <(resolve_pypi_candidates || true)
  fi
  for cand in "${pypi_list[@]}"; do
    whl_url="$(resolve_pypi_wheel_url "$cand" "uv" "$uv_whl_pat" || true)"
    [ -n "$whl_url" ] || continue
    whl_path="${TMP_WORK}/uv.whl"
    echo "==> Downloading standalone uv wheel from ${cand}" >&2
    if ! curl --http1.1 -fsSL --connect-timeout 4 --max-time 60 "$whl_url" -o "$whl_path"; then
      echo "[warn] Failed to download uv wheel from ${cand}; trying next mirror" >&2
      continue
    fi
    if python3 - "$whl_path" "${MANAGED_BIN_DIR}/uv" <<'PY'
import os, stat, sys, zipfile
whl_path, dest = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(whl_path) as zf:
    candidates = [n for n in zf.namelist() if n.endswith(".data/scripts/uv")]
    if not candidates:
        raise SystemExit(1)
    with zf.open(candidates[0]) as src, open(dest, "wb") as dst:
        dst.write(src.read())
os.chmod(dest, os.stat(dest).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
PY
    then
      printf '%s\n' "${MANAGED_BIN_DIR}/uv"
      return 0
    fi
  done
  echo "ERROR: Failed to bootstrap uv from PyPI mirrors. Set ANYSCREENDIVE_UV_DOWNLOAD_URL or HTTPS_PROXY." >&2
  return 1
}

VENV_DIR="${REPO_ROOT}/skydive/.venv"
PY_T0="$(now_sec)"
PYPI_CANDIDATES=()
while IFS= read -r mirror; do
  [ -n "$mirror" ] && PYPI_CANDIDATES+=("$mirror")
done < <(resolve_pypi_candidates || true)
if [ "${#PYPI_CANDIDATES[@]}" -eq 0 ]; then
  echo "ERROR: No reachable PyPI index found. Set HTTPS_PROXY or PIP_INDEX_URL and retry." >&2
  exit 1
fi

install_with_pip() {
  local pip_bin="${VENV_DIR}/bin/pip"
  local pip_timeout="${PIP_DEFAULT_TIMEOUT:-20}"
  local pip_major selected host install_ok=0
  local -a pip_args
  pip_major="$("${VENV_DIR}/bin/python" -c 'import pip; print(int(pip.__version__.split(".")[0]))' 2>/dev/null || echo 0)"
  for selected in "${PYPI_CANDIDATES[@]}"; do
    echo "[ok] PyPI index selected: ${selected}"
    host="$(url_host "$selected")"
    pip_args=(--default-timeout="$pip_timeout" --retries=2 -i "$selected" --trusted-host "$host")
    if [ "$pip_major" -lt 23 ]; then
      echo "==> Upgrading pip (found major=${pip_major})"
      "$pip_bin" install "${pip_args[@]}" --upgrade pip || { echo "[warn] pip upgrade failed on ${selected}; trying next mirror" >&2; continue; }
    fi
    echo "==> Installing skydive/upstream (--no-deps, keeps upstream 0-diff)"
    "$pip_bin" install "${pip_args[@]}" --no-deps -e "${REPO_ROOT}/skydive/upstream" || { echo "[warn] skydive/upstream install failed on ${selected}; trying next mirror" >&2; continue; }
    if [ "$INSTALL_DEV" -eq 1 ]; then
      echo "==> Installing skydive_ext[dev] runtime + test deps"
      "$pip_bin" install "${pip_args[@]}" -e "${REPO_ROOT}/skydive[dev]" || { echo "[warn] skydive[dev] failed on ${selected}; trying next mirror" >&2; continue; }
    else
      echo "==> Installing skydive_ext runtime deps"
      "$pip_bin" install "${pip_args[@]}" -e "${REPO_ROOT}/skydive" || { echo "[warn] skydive failed on ${selected}; trying next mirror" >&2; continue; }
    fi
    install_ok=1
    break
  done
  [ "$install_ok" -eq 1 ]
}

install_managed_python312_from_npmmirror() {
  local py_arch py_triple meta_url extract_dir archive_path expected_sha actual_sha tag tar_url tar_name sums_url
  case "$(uname -m)" in
    x86_64|amd64) py_arch="x86_64" ;;
    aarch64|arm64) py_arch="aarch64" ;;
    *) echo "ERROR: Unsupported architecture for managed Python 3.12: $(uname -m)" >&2; return 1 ;;
  esac
  if [ "$OS_ID" = "darwin" ]; then py_triple="${py_arch}-apple-darwin"; else py_triple="${py_arch}-unknown-linux-gnu"; fi
  if [ -x "${MANAGED_PYTHON_DIR}/cpython-3.12/bin/python3" ]; then
    printf '%s\n' "${MANAGED_PYTHON_DIR}/cpython-3.12/bin/python3"
    return 0
  fi
  ensure_tmp_dir
  mkdir -p "$MANAGED_PYTHON_DIR"
  echo "==> Querying npmmirror python-build-standalone index for latest Python 3.12 (${py_triple})" >&2
  meta_url="$(python3 - "$py_triple" <<'PY'
import json, sys, urllib.request
triple = sys.argv[1]
base = "https://registry.npmmirror.com/-/binary/python-build-standalone/"
dirs = json.loads(urllib.request.urlopen(base, timeout=10).read())
for d in reversed(dirs[-15:]):
    tag = d.get("name", "").strip("/")
    if not tag:
        continue
    files = json.loads(urllib.request.urlopen(f"{base}{tag}/", timeout=10).read())
    by_name = {f.get("name", ""): f for f in files}
    chosen = None
    for suffix in ("install_only_stripped.tar.gz", "install_only.tar.gz"):
        for name, item in by_name.items():
            if name.startswith("cpython-3.12.") and f"{triple}-{suffix}" in name and name.endswith(".tar.gz"):
                chosen = (tag, name, item["url"])
                break
        if chosen:
            break
    if chosen:
        sums_url = by_name["SHA256SUMS"]["url"] if "SHA256SUMS" in by_name else ""
        print("\t".join([*chosen, sums_url]))
        raise SystemExit(0)
raise SystemExit(1)
PY
)" || { echo "[warn] Could not resolve Python 3.12 tarball from npmmirror index." >&2; return 1; }
  IFS=$'\t' read -r tag tar_name tar_url sums_url <<< "$meta_url"
  archive_path="${TMP_WORK}/${tar_name}"
  echo "==> Downloading ${tar_name} (release ${tag})" >&2
  curl --http1.1 -fsSL --connect-timeout 5 --max-time 180 "$tar_url" -o "$archive_path" || return 1
  if [ -n "$sums_url" ]; then
    local sums_file="${TMP_WORK}/python-SHA256SUMS"
    if curl --http1.1 -fsSL --connect-timeout 4 --max-time 15 "$sums_url" -o "$sums_file" 2>/dev/null; then
      expected_sha="$(grep -F "  ${tar_name}" "$sums_file" | awk '{print $1}' | head -n 1 || true)"
      if [ -n "$expected_sha" ]; then
        actual_sha="$(sha256_file "$archive_path")"
        if [ "$actual_sha" != "$expected_sha" ]; then
          echo "ERROR: SHA-256 mismatch for ${tar_name} (expected ${expected_sha}, got ${actual_sha})." >&2
          return 1
        fi
        echo "[ok] Verified SHA-256 for ${tar_name}" >&2
      fi
    fi
  fi
  extract_dir="${TMP_WORK}/py-extract"
  mkdir -p "$extract_dir"
  tar -xzf "$archive_path" -C "$extract_dir" || return 1
  if [ ! -x "${extract_dir}/python/bin/python3" ]; then
    echo "ERROR: Extracted Python archive missing python/bin/python3." >&2
    return 1
  fi
  rm -rf "${MANAGED_PYTHON_DIR}/cpython-3.12"
  mv "${extract_dir}/python" "${MANAGED_PYTHON_DIR}/cpython-3.12"
  printf '%s\n' "${MANAGED_PYTHON_DIR}/cpython-3.12/bin/python3"
}

install_with_uv() {
  local uv_bin="$1" selected host install_ok=0 py_target="3.12"
  local -a uv_env=("UV_PYTHON_INSTALL_DIR=${MANAGED_PYTHON_DIR}")
  if [ -n "${UV_PYTHON_INSTALL_MIRROR:-}" ]; then
    uv_env+=("UV_PYTHON_INSTALL_MIRROR=${UV_PYTHON_INSTALL_MIRROR}")
  fi
  mkdir -p "$MANAGED_PYTHON_DIR"
  if [ ! -x "${VENV_DIR}/bin/python" ]; then
    if [ -x "${MANAGED_PYTHON_DIR}/cpython-3.12/bin/python3" ]; then
      py_target="${MANAGED_PYTHON_DIR}/cpython-3.12/bin/python3"
    elif [ -n "${UV_PYTHON_INSTALL_MIRROR:-}" ] || [ "$GITHUB_REACHABLE" -eq 1 ]; then
      echo "==> Installing managed Python 3.12 via uv (${uv_bin})"
      if ! env "${uv_env[@]}" "$uv_bin" python install 3.12; then
        echo "[warn] uv python install 3.12 failed; falling back to npmmirror python-build-standalone" >&2
        py_target="$(install_managed_python312_from_npmmirror)" || return 1
      fi
    else
      py_target="$(install_managed_python312_from_npmmirror)" || return 1
    fi
    echo "==> Creating lightweight skydive/.venv with Python 3.12 (${py_target})"
    env "${uv_env[@]}" "$uv_bin" venv --python "$py_target" "$VENV_DIR" || return 1
  fi
  for selected in "${PYPI_CANDIDATES[@]}"; do
    echo "[ok] PyPI index selected: ${selected}"
    local -a uv_index_args=(--index-url "$selected")
    if [[ "$selected" == http://* ]]; then
      host="$(url_host "$selected")"
      uv_index_args+=(--allow-insecure-host "$host")
    fi
    echo "==> Installing skydive/upstream (--no-deps, keeps upstream 0-diff)"
    "$uv_bin" pip install --python "${VENV_DIR}/bin/python" "${uv_index_args[@]}" --no-deps -e "${REPO_ROOT}/skydive/upstream" \
      || { echo "[warn] uv skydive/upstream failed on ${selected}; trying next mirror" >&2; continue; }
    if [ "$INSTALL_DEV" -eq 1 ]; then
      echo "==> Installing skydive_ext[dev] runtime + test deps"
      "$uv_bin" pip install --python "${VENV_DIR}/bin/python" "${uv_index_args[@]}" -e "${REPO_ROOT}/skydive[dev]" \
        || { echo "[warn] uv skydive[dev] failed on ${selected}; trying next mirror" >&2; continue; }
    else
      echo "==> Installing skydive_ext runtime deps"
      "$uv_bin" pip install --python "${VENV_DIR}/bin/python" "${uv_index_args[@]}" -e "${REPO_ROOT}/skydive" \
        || { echo "[warn] uv skydive failed on ${selected}; trying next mirror" >&2; continue; }
    fi
    install_ok=1
    break
  done
  [ "$install_ok" -eq 1 ]
}

if PY_BIN="$(find_python_with_venv)"; then
  echo "==> Setting up lightweight Skydive Python environment (${PY_BIN})"
  if [ ! -x "${VENV_DIR}/bin/python" ]; then
    "$PY_BIN" -m venv "$VENV_DIR"
  fi
  if ! install_with_pip; then
    echo "ERROR: Python dependency installation failed across all PyPI mirrors." >&2
    exit 1
  fi
else
  echo "==> System Python >= 3.12 with venv not found; bootstrapping standalone uv + Python 3.12 (no sudo required)"
  UV_BIN="$(ensure_uv_binary "${PYPI_CANDIDATES[@]}")"
  echo "[ok] uv ready: $("$UV_BIN" --version)"
  if ! install_with_uv "$UV_BIN"; then
    echo "ERROR: Python dependency installation via uv failed across all PyPI mirrors." >&2
    exit 1
  fi
fi
"${VENV_DIR}/bin/python" -c "import sys, skydive_agent, skydive_ext; print(f'[ok] skydive/.venv ready (Python {sys.version.split()[0]}, lean runtime)')"
echo "[ok] Python environment ready ($(( $(now_sec) - PY_T0 ))s)"

write_launcher() {
  local name="$1"
  local target="${LOCAL_BIN_DIR}/${name}"
  local q_node q_node_dir q_cli
  printf -v q_node '%q' "$NODE_BIN"
  printf -v q_node_dir '%q' "$NODE_DIR"
  printf -v q_cli '%q' "${REPO_ROOT}/core/dist/cli.mjs"
  mkdir -p "$LOCAL_BIN_DIR"
  cat > "$target" <<EOF
#!/usr/bin/env bash
export PATH=${q_node_dir}:\$PATH
exec ${q_node} ${q_cli} "\$@"
EOF
  chmod +x "$target"
}

write_launcher "anyscreendive"
write_launcher "asd"
echo "[ok] Installed CLI launchers: ${LOCAL_BIN_DIR}/anyscreendive, ${LOCAL_BIN_DIR}/asd"
case ":${PATH}:" in
  *":${LOCAL_BIN_DIR}:"*) ;;
  *)
    rc_file="~/.bashrc"
    [ "$OS_ID" = "darwin" ] && rc_file="~/.zshrc"
    echo "  Tip: add to ${rc_file}: export PATH=\"${LOCAL_BIN_DIR}:\$PATH\""
    ;;
esac

if [ "$INSTALL_BROWSER" -eq 1 ]; then
  BROWSER_T0="$(now_sec)"
  echo "==> Installing Chromium via anyscreendive browser install"
  "${LOCAL_BIN_DIR}/anyscreendive" browser install
  echo "[ok] Browser step completed ($(( $(now_sec) - BROWSER_T0 ))s)"
fi

echo "==> Probing optional runtimes"
if found_browser="$(has_installed_browser)"; then
  echo "[ok] browser: ${found_browser}"
else
  echo "[warn] Chrome/Chromium missing. Run: anyscreendive browser install (or bash scripts/setup.sh --install-browser)"
fi

if command -v adb >/dev/null 2>&1; then
  echo "[ok] adb: $(command -v adb)"
elif [ "$OS_ID" = "darwin" ]; then
  echo "[warn] adb missing (Android plugin). Hint: brew install --cask android-platform-tools"
else
  echo "[warn] adb missing (Android plugin). Hint: sudo apt-get install -y adb (Debian/Ubuntu) or android-tools-adb"
fi
if command -v ffmpeg >/dev/null 2>&1; then
  echo "[ok] ffmpeg: $(command -v ffmpeg)"
elif [ "$OS_ID" = "darwin" ]; then
  echo "[warn] ffmpeg missing (MP4 recording). Hint: brew install ffmpeg"
else
  echo "[warn] ffmpeg missing (MP4 recording). Hint: sudo apt-get install -y ffmpeg"
fi
if [ "$OS_ID" = "linux" ]; then
  if command -v x11vnc >/dev/null 2>&1 || command -v Xtigervnc >/dev/null 2>&1; then
    echo "[ok] VNC server found"
  else
    echo "[warn] VNC server missing (optional local desktop). Hint: sudo apt-get install -y tigervnc-standalone-server openbox (or x11vnc xvfb)"
  fi
fi

echo "==> Done in $(( $(now_sec) - SETUP_START_SEC ))s. Next steps:"
echo "  anyscreendive doctor"
echo "  anyscreendive open"
echo "  anyscreendive serve --remote --port 19627"
[ "$OS_ID" = "linux" ] && echo "  bash scripts/setup.sh --print-systemd"
exit 0
