#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

RUN_UPSTREAM=0
RUN_HERMETIC=0
RUN_TOOLS=0
STRICT_TOOLS=0

if [[ "$#" -eq 0 ]]; then
    RUN_UPSTREAM=1
    RUN_HERMETIC=1
    RUN_TOOLS=1
    STRICT_TOOLS=0
else
    for arg in "$@"; do
        case "${arg}" in
            --check-upstream) RUN_UPSTREAM=1 ;;
            --hermetic)
                RUN_UPSTREAM=1
                RUN_HERMETIC=1
                ;;
            --tools)
                RUN_TOOLS=1
                STRICT_TOOLS=1
                ;;
            --all)
                RUN_UPSTREAM=1
                RUN_HERMETIC=1
                RUN_TOOLS=1
                STRICT_TOOLS=1
                ;;
            -h|--help)
                cat <<'EOF'
Usage: bash scripts/repo-lint.sh [--check-upstream] [--hermetic] [--tools] [--all]

  --check-upstream  Verify skydive/upstream/ has zero manual edits relative to subtree commit.
  --hermetic        Run upstream 0-diff plus all static boundary/hygiene/LOC/license checks.
  --tools           Run external linters (ruff, tsc --noEmit, biome lint, optional shellcheck).
  --all             Run --check-upstream, --hermetic, and --tools strictly.
EOF
                exit 0
                ;;
            *)
                echo "ERROR: Unknown argument '${arg}'." >&2
                exit 1
                ;;
        esac
    done
fi

cd "${REPO_ROOT}"

check_upstream() {
    echo "==> [repo-lint] Checking skydive/upstream/ zero-diff contract..."
    if ! git rev-parse --verify HEAD >/dev/null 2>&1; then
        echo "ERROR: Repository has no commits yet; import skydive/upstream/ via git subtree first." >&2
        exit 1
    fi

    git diff --exit-code skydive/upstream/
    git diff --cached --exit-code skydive/upstream/
    local upstream_status
    upstream_status="$(git status --porcelain skydive/upstream/)"
    if [[ -n "${upstream_status}" ]]; then
        echo "ERROR: Untracked or modified files detected under skydive/upstream/:" >&2
        printf '%s\n' "${upstream_status}" >&2
        exit 1
    fi

    local subtree_commit
    subtree_commit="$(git log --grep='git-subtree-dir: skydive/upstream' -n 1 --format=%H || true)"
    if [[ -z "${subtree_commit}" ]]; then
        echo "ERROR: No git-subtree commit found for skydive/upstream/." >&2
        exit 1
    fi

    local expected_tree actual_tree split_sha
    expected_tree="$(git rev-parse "${subtree_commit}^{tree}")"
    if ! actual_tree="$(git rev-parse --verify "HEAD:skydive/upstream" 2>/dev/null)"; then
        echo "ERROR: skydive/upstream/ is missing from HEAD." >&2
        exit 1
    fi

    local diff_out
    diff_out="$(git diff-tree -r --name-status "${expected_tree}" "${actual_tree}" || true)"
    if [[ -n "${diff_out}" ]]; then
        echo "ERROR: Manual edits detected in skydive/upstream/ relative to subtree commit ${subtree_commit}:" >&2
        printf '%s\n' "${diff_out}" >&2
        exit 1
    fi

    split_sha="$(git log -n 1 --format=%B "${subtree_commit}" | sed -n 's/^git-subtree-split: *//p' | head -n 1 || true)"
    if [[ -n "${split_sha}" ]] && git cat-file -e "${split_sha}^{tree}" 2>/dev/null; then
        local split_tree split_diff
        split_tree="$(git rev-parse "${split_sha}^{tree}")"
        split_diff="$(git diff-tree -r --name-status "${split_tree}" "${actual_tree}" || true)"
        if [[ -n "${split_diff}" ]]; then
            echo "ERROR: skydive/upstream/ differs from upstream split commit ${split_sha}:" >&2
            printf '%s\n' "${split_diff}" >&2
            exit 1
        fi
    fi

    echo "    OK: skydive/upstream/ matches subtree commit ${subtree_commit:0:12} (tree ${actual_tree:0:12}, 0-diff)."
}

run_hermetic() {
    echo "==> [repo-lint] Checking ruff.toml excludes skydive/upstream..."
    python3 - <<'PY'
import os
import re
import sys

with open("ruff.toml", "r", encoding="utf-8") as fp:
    ruff_cfg = fp.read()
if "skydive/upstream" not in ruff_cfg or not re.search(r"extend-exclude\s*=\s*\[[^\]]*skydive/upstream", ruff_cfg):
    print("ERROR: ruff.toml must exclude skydive/upstream via extend-exclude.", file=sys.stderr)
    sys.exit(1)
print("    OK: ruff.toml excludes skydive/upstream.")
PY

    echo "==> [repo-lint] Checking tracked file hygiene..."
    local bad_tracked
    bad_tracked="$(git ls-files | grep -E '(^|/)temp_data/|(^|/)dist/|(^|/)node_modules(/|$)|\.pyc$|\.log$|(^|/)core\.lock$|(^|/)app-control\.json$' || true)"
    if [[ -n "${bad_tracked}" ]]; then
        echo "ERROR: Forbidden tracked artifacts found in git index:" >&2
        printf '%s\n' "${bad_tracked}" >&2
        exit 1
    fi
    echo "    OK: No forbidden tracked build/runtime artifacts."

    echo "==> [repo-lint] Checking shell & JS syntax..."
    local sh_count=0
    for sh_file in scripts/*.sh; do
        [[ -f "${sh_file}" ]] || continue
        sh_count=$((sh_count + 1))
        bash -n "${sh_file}"
        if ! grep -qE '^[[:space:]]*set -euo pipefail([[:space:]]|$)' "${sh_file}"; then
            echo "ERROR: ${sh_file} is missing 'set -euo pipefail'." >&2
            exit 1
        fi
    done
    local mjs_count=0
    for mjs_file in scripts/*.mjs core/esbuild.config.mjs web/workbench/build.mjs; do
        [[ -f "${mjs_file}" ]] || continue
        mjs_count=$((mjs_count + 1))
        node --check "${mjs_file}"
    done
    echo "    OK: ${sh_count} shell scripts and ${mjs_count} JS scripts passed syntax checks."

    echo "==> [repo-lint] Running static architecture, LOC, test-hygiene, and lockfile checks..."
    python3 - <<'PY'
import json
import os
import re
import subprocess
import sys
from urllib.parse import urlparse

SOURCE_EXTS = (".ts", ".tsx", ".mts", ".mjs", ".js", ".py", ".css", ".sh")
EXCLUDED_PREFIXES = ("skydive/upstream/",)
EXCLUDED_SEGMENTS = {"node_modules", "dist", ".venv", ".venv312", "__pycache__", ".pytest_cache", ".ruff_cache", ".git", "temp_data"}
HARD_LOC_LIMIT = 1000
SOFT_LOC_LIMIT = 600
TEST_RATIO_HARD_LIMIT = 35.0
TEST_RATIO_PACKAGES = (
    ("packages/protocol", ("packages/protocol/",)),
    ("core", ("core/",)),
    ("plugins/chrome-cdp", ("plugins/chrome-cdp/",)),
    ("plugins/usb-android", ("plugins/usb-android/",)),
    ("plugins/vnc-remote-desktop", ("plugins/vnc-remote-desktop/",)),
    ("skydive", ("skydive/skydive_ext/", "skydive/tests/")),
    ("web/workbench", ("web/workbench/",)),
    ("evals", ("evals/",)),
)

FORBIDDEN_TEST_FILE_RES = (
    re.compile(r"(^|[-_.])phase\d+", re.IGNORECASE),
    re.compile(r"(^|[-_.])v\d+[-_]", re.IGNORECASE),
    re.compile(r"regressions", re.IGNORECASE),
    re.compile(r"^misc\.test\.", re.IGNORECASE),
)
MOCK_SEAM_RE = re.compile(r"\b(spawnProcess|wsFactory|fetchJson|nowNs)\s*\?:")
FORBIDDEN_OCR_MODULES = ("pytesseract", "paddleocr", "easyocr", "cv2", "rapidocr", "cnocr")
OCR_IMPORT_RE = re.compile(
    rf"^\s*(?:from\s+(?:{'|'.join(FORBIDDEN_OCR_MODULES)})(?:\b|\.)|import\s+(?:[^#\n]*,\s*)?(?:{'|'.join(FORBIDDEN_OCR_MODULES)})(?:\b|\.))"
)
COPYLEFT_RE = re.compile(r"\b(AGPL|GPL|LGPL|SSPL)(?:-[0-9.+a-zA-Z]+)?\b", re.IGNORECASE)
UNLICENSED_RE = re.compile(r"\bUNLICENSED\b", re.IGNORECASE)
PERMISSIVE_SPDX_TOKENS = {"MIT", "APACHE-2.0", "BSD-2-CLAUSE", "BSD-3-CLAUSE", "ISC", "0BSD", "CC0-1.0", "MPL-2.0"}
SHARP_OPTIONAL_PREBUILT_RE = re.compile(r"(?:^|/)node_modules/@img/sharp-(?:libvips-[a-z0-9-]+|wasm32|win32-[a-z0-9]+)$")


def is_permissive_spdx(expr):
    cleaned = expr.strip()
    if not cleaned:
        return True
    if not COPYLEFT_RE.search(cleaned) and not UNLICENSED_RE.search(cleaned):
        return True
    # Handle top-level OR expressions like "(MIT OR LGPL-3.0-or-later)".
    inner = cleaned.strip("()")
    for alt in re.split(r"\s+OR\s+", inner, flags=re.IGNORECASE):
        token = alt.strip().strip("()")
        if token.upper() in PERMISSIVE_SPDX_TOKENS:
            return True
    return False


def count_lines(path):
    with open(path, "rb") as f:
        data = f.read()
    if not data:
        return 0
    return data.count(b"\n") + (0 if data.endswith(b"\n") else 1)


def is_excluded(path):
    if path.startswith(EXCLUDED_PREFIXES):
        return True
    parts = path.split("/")
    return any(p in EXCLUDED_SEGMENTS for p in parts)


def is_test_path(path):
    parts = path.lower().split("/")
    base = parts[-1]
    return (
        any(p in {"tests", "test", "__tests__"} for p in parts[:-1])
        or base.endswith((".test.ts", ".test.tsx", ".test.js", ".test.mjs", ".spec.ts", ".spec.js"))
        or base.startswith("test_")
    )


def strip_c_comments(src, strip_strings=False):
    out = []
    i = 0
    n = len(src)
    quote = None
    in_block = False
    while i < n:
        ch = src[i]
        nxt = src[i + 1] if i + 1 < n else ""
        if in_block:
            if ch == "*" and nxt == "/":
                in_block = False
                out.append("  ")
                i += 2
            elif ch == "\n":
                out.append("\n")
                i += 1
            else:
                out.append(" ")
                i += 1
            continue
        if quote is not None:
            if ch == "\\" and i + 1 < n:
                out.append("  " if strip_strings else src[i : i + 2])
                i += 2
            elif ch == quote:
                quote = None
                out.append(" " if strip_strings else ch)
                i += 1
            elif ch == "\n":
                out.append("\n")
                i += 1
            else:
                out.append(" " if strip_strings else ch)
                i += 1
            continue
        if ch in ('"', "'", "`"):
            quote = ch
            out.append(" " if strip_strings else ch)
            i += 1
            continue
        if ch == "/" and nxt == "/":
            while i < n and src[i] != "\n":
                out.append(" ")
                i += 1
            continue
        if ch == "/" and nxt == "*":
            in_block = True
            out.append("  ")
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def list_candidates():
    tracked = subprocess.check_output(["git", "ls-files"], text=True).splitlines()
    untracked = subprocess.check_output(
        ["git", "ls-files", "--others", "--exclude-standard"], text=True
    ).splitlines()
    return sorted(set(tracked) | set(untracked))


errors = []
warnings = []
checked = 0
ratio_totals = {pkg: {"prod": 0, "test": 0} for pkg, _ in TEST_RATIO_PACKAGES}
candidates = [p for p in list_candidates() if os.path.isfile(p) and not is_excluded(p)]

for path in candidates:
    base = os.path.basename(path)
    is_test = is_test_path(path)

    # 1. Forbidden milestone/regression/misc test filenames
    if is_test:
        for pat in FORBIDDEN_TEST_FILE_RES:
            if pat.search(base):
                errors.append(f"{path}: Forbidden milestone/regression/misc test filename.")
                break

    # 2. Source LOC limits (1000 hard, 600 soft) and per-package test/prod LOC ratio
    if path.endswith(SOURCE_EXTS):
        checked += 1
        loc = count_lines(path)
        for pkg, prefixes in TEST_RATIO_PACKAGES:
            if path.startswith(prefixes):
                ratio_totals[pkg]["test" if is_test else "prod"] += loc
                break
        if loc > HARD_LOC_LIMIT:
            errors.append(f"{path}: {loc} LOC exceeds hard limit of {HARD_LOC_LIMIT}.")
        elif loc > SOFT_LOC_LIMIT:
            warnings.append(f"{path}: {loc} LOC exceeds soft target of {SOFT_LOC_LIMIT}.")

    # 3. TypeScript / JavaScript static boundary rules
    if path.endswith((".ts", ".tsx", ".mts", ".mjs", ".js")):
        with open(path, "r", encoding="utf-8", errors="replace") as fp:
            raw = fp.read()
        code_no_comments = strip_c_comments(raw, strip_strings=False)
        code_no_strings = strip_c_comments(raw, strip_strings=True)

        if path.startswith("packages/protocol/src/"):
            for lineno, line in enumerate(code_no_strings.splitlines(), start=1):
                if re.search(r"\.strict\s*\(", line):
                    errors.append(f"{path}:{lineno}: Forbidden .strict() in protocol boundary schema.")

        if path.startswith("core/src/pi/"):
            for lineno, line in enumerate(code_no_strings.splitlines(), start=1):
                if re.search(r"\bprocess\.env\b", line):
                    errors.append(f"{path}:{lineno}: Forbidden process.env access in core/src/pi/.")

        if path.startswith(("core/src/", "packages/", "plugins/", "web/")) and not is_test:
            for lineno, line in enumerate(code_no_strings.splitlines(), start=1):
                if re.search(r"\bglobalThis\.fetch\s*=(?!=)", line) and not re.search(r"\btypeof\s+globalThis\.fetch\s*=", line):
                    errors.append(f"{path}:{lineno}: Forbidden globalThis.fetch monkeypatching.")

        if not is_test and path.endswith((".ts", ".tsx", ".mts")):
            for lineno, line in enumerate(code_no_comments.splitlines(), start=1):
                m = MOCK_SEAM_RE.search(line)
                if m:
                    errors.append(f"{path}:{lineno}: Forbidden test-only mock seam '{m.group(0)}' in production code.")

    # 4. Skydive engine OCR/CV ban
    if path.startswith("skydive/skydive_ext/engine/") and path.endswith(".py"):
        with open(path, "r", encoding="utf-8", errors="replace") as fp:
            for lineno, line in enumerate(fp, start=1):
                code_part = line.split("#", 1)[0]
                if OCR_IMPORT_RE.match(code_part):
                    errors.append(f"{path}:{lineno}: Forbidden OCR/CV import in skydive_ext/engine/: {line.strip()}")

    # 5. Lockfile license & registry checks
    if base == "package-lock.json":
        try:
            with open(path, "r", encoding="utf-8") as fp:
                lock = json.load(fp)
        except Exception as exc:
            errors.append(f"{path}: Failed to parse lockfile JSON: {exc}")
            continue
        pkgs = lock.get("packages", {})
        if isinstance(pkgs, dict):
            for pkg_key, meta in pkgs.items():
                if not isinstance(meta, dict):
                    continue
                resolved = meta.get("resolved")
                if isinstance(resolved, str) and resolved.startswith(("http://", "https://")):
                    host = (urlparse(resolved).hostname or "").lower()
                    if host != "registry.npmjs.org":
                        errors.append(f"{path} ({pkg_key}): Non-public registry URL '{resolved}'.")
                lic = meta.get("license")
                lic_str = lic if isinstance(lic, str) else ""
                if lic_str and not is_permissive_spdx(lic_str):
                    is_allowed_sharp = (
                        meta.get("optional") is True
                        and bool(SHARP_OPTIONAL_PREBUILT_RE.search(pkg_key))
                        and not COPYLEFT_RE.search(lic_str.replace("LGPL-3.0-or-later", ""))
                        and not UNLICENSED_RE.search(lic_str)
                    )
                    if not is_allowed_sharp:
                        errors.append(f"{path} ({pkg_key}): Disallowed copyleft or unlicensed license '{lic_str}'.")

ratio_summary = []
for pkg, _ in TEST_RATIO_PACKAGES:
    prod_loc = ratio_totals[pkg]["prod"]
    test_loc = ratio_totals[pkg]["test"]
    if prod_loc <= 0:
        continue
    ratio = test_loc / prod_loc * 100.0
    ratio_summary.append(f"{pkg} {ratio:.1f}% ({test_loc}/{prod_loc})")
    if ratio > TEST_RATIO_HARD_LIMIT:
        errors.append(
            f"{pkg}: test/prod LOC ratio {ratio:.1f}% ({test_loc}/{prod_loc}) exceeds hard limit of {TEST_RATIO_HARD_LIMIT:.0f}%."
        )

for warn in warnings:
    print(f"    WARN: {warn}", file=sys.stderr)

if ratio_summary:
    print(
        f"    INFO: test/prod LOC ratios (hard limit {TEST_RATIO_HARD_LIMIT:.0f}%): "
        + ", ".join(ratio_summary)
    )

if errors:
    for err in errors:
        print(f"ERROR: {err}", file=sys.stderr)
    sys.exit(1)

print(f"    OK: {checked} source files passed LOC, boundary, test-name, mock-seam, and lockfile checks.")
PY

    echo "==> [repo-lint] ALL HERMETIC CHECKS PASSED!"
}

run_tsc_dir() {
    local rel_dir="$1"
    [[ -f "${REPO_ROOT}/${rel_dir}/tsconfig.json" ]] || return 0
    local tsc_bin=""
    if [[ -x "${REPO_ROOT}/${rel_dir}/node_modules/.bin/tsc" ]]; then
        tsc_bin="${REPO_ROOT}/${rel_dir}/node_modules/.bin/tsc"
    elif [[ -x "${REPO_ROOT}/core/node_modules/.bin/tsc" ]]; then
        tsc_bin="${REPO_ROOT}/core/node_modules/.bin/tsc"
    elif command -v tsc >/dev/null 2>&1; then
        tsc_bin="$(command -v tsc)"
    else
        if [[ "${STRICT_TOOLS}" == "1" ]]; then
            echo "ERROR: tsc not found for ${rel_dir}." >&2
            exit 1
        fi
        echo "    SKIP: tsc not installed for ${rel_dir}."
        return 0
    fi
    echo "    -> tsc --noEmit (${rel_dir})"
    (cd "${REPO_ROOT}/${rel_dir}" && "${tsc_bin}" --noEmit -p tsconfig.json)
}

run_tools() {
    echo "==> [repo-lint --tools] Running available tool-backed linters..."

    local ruff_bin="${RUFF_BIN:-}"
    if [[ -z "${ruff_bin}" ]]; then
        if [[ -x "${REPO_ROOT}/skydive/.venv/bin/ruff" ]]; then
            ruff_bin="${REPO_ROOT}/skydive/.venv/bin/ruff"
        elif command -v ruff >/dev/null 2>&1; then
            ruff_bin="$(command -v ruff)"
        fi
    fi
    if [[ -n "${ruff_bin}" && -d "${REPO_ROOT}/skydive/skydive_ext" ]]; then
        local ruff_targets=("skydive/skydive_ext")
        [[ -d "${REPO_ROOT}/skydive/tests" ]] && ruff_targets+=("skydive/tests")
        "${ruff_bin}" check --config "${REPO_ROOT}/ruff.toml" "${ruff_targets[@]}"
        echo "    OK: ruff passed."
    elif [[ "${STRICT_TOOLS}" == "1" && -d "${REPO_ROOT}/skydive/skydive_ext" ]]; then
        echo "ERROR: ruff not found (set RUFF_BIN or create skydive/.venv)." >&2
        exit 1
    else
        echo "    SKIP: ruff not installed or skydive/skydive_ext not present yet."
    fi

    local ts_dir
    for ts_dir in packages/protocol core web/workbench plugins/*; do
        [[ -d "${REPO_ROOT}/${ts_dir}" ]] || continue
        run_tsc_dir "${ts_dir}"
    done

    local biome_bin="${BIOME_BIN:-}"
    if [[ -z "${biome_bin}" ]]; then
        if [[ -x "${REPO_ROOT}/core/node_modules/.bin/biome" ]]; then
            biome_bin="${REPO_ROOT}/core/node_modules/.bin/biome"
        elif [[ -x "${REPO_ROOT}/node_modules/.bin/biome" ]]; then
            biome_bin="${REPO_ROOT}/node_modules/.bin/biome"
        elif [[ -x "${REPO_ROOT}/web/workbench/node_modules/.bin/biome" ]]; then
            biome_bin="${REPO_ROOT}/web/workbench/node_modules/.bin/biome"
        elif command -v biome >/dev/null 2>&1; then
            biome_bin="$(command -v biome)"
        fi
    fi
    local biome_targets=()
    for d in packages/protocol/src packages/protocol/tests core/src core/tests plugins web/workbench; do
        [[ -d "${REPO_ROOT}/${d}" ]] && biome_targets+=("${d}")
    done
    if [[ -n "${biome_bin}" && "${#biome_targets[@]}" -gt 0 ]]; then
        local biome_ver
        biome_ver="$("${biome_bin}" --version 2>/dev/null || echo unknown)"
        echo "    -> biome (${biome_ver})"
        if [[ "${STRICT_TOOLS}" == "1" && "${biome_ver}" != *"2.6.11"* ]]; then
            echo "ERROR: Expected pinned Biome 2.6.11, got '${biome_ver}' from ${biome_bin}." >&2
            exit 1
        fi
        "${biome_bin}" lint --config-path "${REPO_ROOT}/biome.json" "${biome_targets[@]}"
        echo "    OK: biome lint passed."
    elif [[ "${STRICT_TOOLS}" == "1" && "${#biome_targets[@]}" -gt 0 ]]; then
        echo "ERROR: biome not found (run 'npm --prefix core ci' or set BIOME_BIN)." >&2
        exit 1
    else
        echo "    SKIP: biome not installed or TS source directories not present yet."
    fi

    if command -v shellcheck >/dev/null 2>&1; then
        shellcheck -S warning scripts/*.sh
        echo "    OK: shellcheck passed."
    else
        echo "    SKIP: optional shellcheck not installed."
    fi
}

if [[ "${RUN_UPSTREAM}" == "1" ]]; then
    check_upstream
fi
if [[ "${RUN_HERMETIC}" == "1" ]]; then
    run_hermetic
fi
if [[ "${RUN_TOOLS}" == "1" ]]; then
    run_tools
fi
