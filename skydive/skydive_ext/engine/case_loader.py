"""Pure-Python loader for `.txt`, `.md`, and `.json` test cases."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

CaseEnv = Literal["boe", "ppe", "prod"]
CasePlatform = Literal["android", "ios", "harmony", "macos", "web"]
_HEADING_RE = re.compile(r"^(#{2,3})\s+(.+?)\s*$")
_CASE_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]*$")
_META_LINE_RE = re.compile(r"^-\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*[:：]\s*(.*)$")
_HAS_WRITE_RE = re.compile(r"(?im)^\s*(?:-\s*)?has_?write_?action\s*[:：]\s*`?(true|yes|1)`?\s*$")
_META_KEYS = frozenset({
    "title", "tier", "domain", "family", "platforms", "platform", "env", "swimlane", "lane",
    "phone", "password", "code", "paymentpassword", "payment_password", "haswriteaction",
    "has_write_action", "maxticks", "max_ticks", "maxwallsec", "max_wall_sec", "verified", "source", "notes",
})
_PLAT_MAP = {"harmony": "harmony", "harmonyos": "harmony", "hmos": "harmony", "ohos": "harmony", "hap": "harmony", "web": "web", "browser": "web", "chromium": "web"}


@dataclass(frozen=True)
class CaseEntry:
    id: str
    title: str
    raw_goal: str
    domain: str = "general"
    env: CaseEnv = "prod"
    swimlane: str = ""
    phone: str = ""
    password: str = ""
    code: str = ""
    payment_password: str = ""
    platforms: tuple[CasePlatform, ...] = ("android",)
    max_wall_sec: int = 120
    max_ticks: int = 60
    tier: str = "real-world"
    family: str = ""
    has_write_action: bool = False
    source_file: str = ""
    notes: str = ""
    extra: dict[str, str] = field(default_factory=dict)


def _clean(raw: object) -> str:
    s = str(raw if raw is not None else "").strip()
    if not s or s in ("-", "—") or s.lower() in ("none", "null"):
        return ""
    return s[1:-1].strip() if (len(s) >= 2 and s[0] == "`" and s[-1] == "`") else s


def _pos_int(raw: object, fallback: int) -> int:
    try:
        return n if (n := int(float(str(raw).strip()))) > 0 else fallback
    except (TypeError, ValueError):
        return fallback


def _build_entry(case_id: str, meta: dict[str, str], steps: str, source_file: str) -> CaseEntry:
    swimlane, env_raw = _clean(meta.get("swimlane") or meta.get("lane")), _clean(meta.get("env")).lower()
    env: CaseEnv = env_raw if env_raw in ("boe", "ppe", "prod") else ("boe" if swimlane.lower().startswith("boe") else ("ppe" if swimlane.lower().startswith("ppe") else "prod"))  # type: ignore[assignment]
    domain, tier_raw = _clean(meta.get("domain")) or ("wallet" if env == "prod" else "general"), _clean(meta.get("tier")).lower()
    tier = "evergreen" if tier_raw in ("evergreen", "core") else ("real-world" if tier_raw in ("real-world", "real_world", "realworld") else ("evergreen" if (env == "prod" and domain in ("wallet", "general")) else "real-world"))
    raw_p = meta.get("platforms") or meta.get("platform") or "android"
    parts = [str(x).strip().lower() for x in raw_p] if isinstance(raw_p, list) else [s.strip().lower() for s in re.split(r"[,，/\s]+", str(raw_p)) if s.strip()]
    plats = tuple(dict.fromkeys(n for p in parts if (n := _PLAT_MAP.get(p, p)) in ("android", "ios", "harmony", "macos", "web"))) or ("android",)
    title = _clean(meta.get("title")) or case_id
    return CaseEntry(
        id=case_id, title=title, raw_goal=f"# {title}\n{steps.strip()}\n", domain=domain, env=env, swimlane=swimlane,
        phone=_clean(meta.get("phone")), password=_clean(meta.get("password")), code=_clean(meta.get("code")),
        payment_password=_clean(meta.get("paymentpassword") or meta.get("payment_password")), platforms=plats,  # type: ignore[arg-type]
        max_wall_sec=_pos_int(meta.get("maxwallsec") or meta.get("max_wall_sec"), 120 if tier == "evergreen" else 100),
        max_ticks=_pos_int(meta.get("maxticks") or meta.get("max_ticks"), 60), tier=tier,
        family=_clean(meta.get("family")) or case_id,
        has_write_action=str(meta.get("haswriteaction") or meta.get("has_write_action") or "").strip().lower() in ("true", "yes", "1"),
        source_file=source_file, notes=_clean(meta.get("notes")),
    )


def parse_cases_markdown(content: str, *, source_file: str = "") -> list[CaseEntry]:
    entries: list[CaseEntry] = []
    cur_id, meta, step_lines, in_steps = None, {}, [], False

    def flush() -> None:
        nonlocal cur_id, meta, step_lines, in_steps
        while step_lines and not step_lines[0].strip():
            step_lines.pop(0)
        while step_lines and (not (t := step_lines[-1].strip()) or re.fullmatch(r"-{3,}", t)):
            step_lines.pop()
        if cur_id is not None and (steps := "\n".join(step_lines).strip()):
            entries.append(_build_entry(cur_id, meta, steps, source_file))
        cur_id, meta, step_lines, in_steps = None, {}, [], False

    for line in content.splitlines():
        if hm := _HEADING_RE.match(line):
            flush()
            if _CASE_ID_RE.match(h := hm.group(2).strip()):
                cur_id = h
            continue
        if cur_id is None:
            continue
        if not in_steps:
            if not (t := line.strip()):
                continue
            if (mm := _META_LINE_RE.match(t)) and mm.group(1).lower() in _META_KEYS:
                meta[mm.group(1).lower()] = mm.group(2).strip()
                continue
            in_steps = True
        step_lines.append(line)
    flush()
    return entries


def parse_cases_json(content: str, *, source_file: str = "") -> list[CaseEntry]:
    parsed = json.loads(content)
    items = parsed if isinstance(parsed, list) else (parsed["cases"] if isinstance(parsed, dict) and isinstance(parsed.get("cases"), list) else [])
    out: list[CaseEntry] = []
    for it in items:
        if not isinstance(it, dict) or not (cid := _clean(it.get("id"))):
            continue
        raw_s = it.get("steps", "")
        if not (steps := ("\n".join(str(s) for s in raw_s) if isinstance(raw_s, list) else str(raw_s)).strip()):
            continue
        acct = it.get("account") if isinstance(it.get("account"), dict) else {}
        meta = {
            **{k: str(it.get(k, "")) for k in ("title", "tier", "domain", "family", "env", "notes")},
            "platforms": ",".join(it["platforms"]) if isinstance(it.get("platforms"), list) else str(it.get("platforms", "android")),
            "swimlane": str(it.get("swimlane") or it.get("lane") or ""),
            **{k: str(it.get(k) or acct.get(k) or "") for k in ("phone", "password", "code")},
            "paymentpassword": str(it.get("paymentPassword") or it.get("payment_password") or acct.get("paymentPassword") or ""),
            "haswriteaction": str(it.get("hasWriteAction") or it.get("has_write_action") or ""),
            "maxticks": str(it.get("maxTicks") or it.get("max_ticks") or ""),
            "maxwallsec": str(it.get("maxWallSec") or it.get("max_wall_sec") or ""),
        }
        out.append(_build_entry(cid, meta, steps, source_file))
    return out


def extract_has_write_action_flag(content: str) -> bool:
    return bool(_HAS_WRITE_RE.search(content or ""))


def parse_case_txt(content: str, *, case_id: str, source_file: str = "") -> CaseEntry:
    title = next((s.lstrip("#").strip() or case_id for ln in content.splitlines() if (s := ln.strip()).startswith("#")), case_id)
    pm = re.search(r"手机号\s*(1[2-9]\d{9})", content)
    wm = re.search(r"密码\s*([A-Za-z0-9_!@#$%^&*.-]{4,32})", content)
    return CaseEntry(
        id=case_id, title=title, raw_goal=content.strip() + "\n",
        domain="general", env="prod",
        phone=pm.group(1) if pm else "", password=wm.group(1) if wm else "", platforms=("android", "ios"),
        max_wall_sec=120, max_ticks=60, tier="evergreen", family=case_id,
        has_write_action=extract_has_write_action_flag(content), source_file=source_file,
    )


def load_cases_file(file_path: str | Path) -> list[CaseEntry]:
    path = Path(file_path).expanduser().resolve()
    content, low = path.read_text(encoding="utf-8"), path.name.lower()
    if low.endswith(".json"):
        return parse_cases_json(content, source_file=str(path))
    return [parse_case_txt(content, case_id=path.stem, source_file=str(path))] if low.endswith(".txt") else parse_cases_markdown(content, source_file=str(path))


def find_case(file_path: str | Path, case_id: str) -> CaseEntry:
    entries, target = load_cases_file(file_path), case_id.strip()
    if (hit := next((e for e in entries if e.id == target), None)) is not None:
        return hit
    raise KeyError(f"Case '{target}' not found in {file_path}. Available ({len(entries)}): {', '.join(e.id for e in entries)}")
