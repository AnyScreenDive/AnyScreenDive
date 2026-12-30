"""Pure-Python loader for `.txt`, `.md`, and `.json` test cases."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

CasePlatform = Literal["android", "ios", "harmony", "macos", "desktop", "web"]
_HEADING_RE = re.compile(r"^(#{2,3})\s+(.+?)\s*$")
_CASE_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]*$")
_META_LINE_RE = re.compile(r"^-\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*[:：]\s*(.*)$")
_META_KEYS = frozenset({
    "title", "tier", "domain", "family", "platforms", "platform", "env",
    "haswriteaction", "has_write_action", "maxticks", "max_ticks",
    "maxwallsec", "max_wall_sec", "notes", "url", "target_url", "package",
})
_PLAT_MAP = {
    "harmony": "harmony",
    "harmonyos": "harmony",
    "hmos": "harmony",
    "ohos": "harmony",
    "web": "web",
    "browser": "web",
    "chromium": "web",
    "chrome": "web",
    "vnc": "desktop",
    "linux": "desktop",
    "desktop": "desktop",
    "macos": "macos",
    "ios": "ios",
    "android": "android",
}
_VALID_PLATS = frozenset({"android", "ios", "harmony", "macos", "desktop", "web"})


@dataclass(frozen=True)
class CaseEntry:
    id: str
    title: str
    raw_goal: str
    domain: str = "general"
    env: str = ""
    platforms: tuple[CasePlatform, ...] = ("web",)
    max_wall_sec: int = 120
    max_ticks: int = 60
    tier: str = "real-world"
    family: str = ""
    has_write_action: bool = False
    target_url: str = ""
    package_name: str = ""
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
    raw_p = meta.get("platforms") or meta.get("platform") or "web"
    parts = (
        [str(x).strip().lower() for x in raw_p]
        if isinstance(raw_p, list)
        else [s.strip().lower() for s in re.split(r"[,，/\s]+", str(raw_p)) if s.strip()]
    )
    plats = tuple(dict.fromkeys(n for p in parts if (n := _PLAT_MAP.get(p, p)) in _VALID_PLATS)) or ("web",)
    title = _clean(meta.get("title")) or case_id
    extra = {k: _clean(v) for k, v in meta.items() if k.lower() not in _META_KEYS and _clean(v)}
    return CaseEntry(
        id=case_id,
        title=title,
        raw_goal=f"# {title}\n{steps.strip()}\n",
        domain=_clean(meta.get("domain")) or "general",
        env=_clean(meta.get("env")).lower(),
        platforms=plats,  # type: ignore[arg-type]
        max_wall_sec=_pos_int(meta.get("maxwallsec") or meta.get("max_wall_sec"), 120),
        max_ticks=_pos_int(meta.get("maxticks") or meta.get("max_ticks"), 60),
        tier=_clean(meta.get("tier")).lower() or "real-world",
        family=_clean(meta.get("family")) or case_id,
        has_write_action=str(meta.get("haswriteaction") or meta.get("has_write_action") or "").strip().lower() in ("true", "yes", "1"),
        target_url=_clean(meta.get("target_url") or meta.get("url")),
        package_name=_clean(meta.get("package")),
        source_file=source_file,
        notes=_clean(meta.get("notes")),
        extra=extra,
    )


def parse_cases_markdown(content: str, *, source_file: str = "") -> list[CaseEntry]:
    entries: list[CaseEntry] = []
    cur_id: str | None = None
    meta: dict[str, str] = {}
    step_lines: list[str] = []
    in_steps = False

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
        if m := _HEADING_RE.match(line):
            cand = m.group(2).strip().split()[0].strip("`")
            if _CASE_ID_RE.match(cand):
                flush()
                cur_id = cand
                continue
        if cur_id is None:
            continue
        if not in_steps and (mm := _META_LINE_RE.match(line.strip())):
            k = mm.group(1).strip().lower()
            meta[k] = mm.group(2).strip()
            continue
        if line.strip() or in_steps:
            in_steps = True
            step_lines.append(line)
    flush()
    return entries


def load_case_entries(path: str | Path) -> list[CaseEntry]:
    p = Path(path)
    text = p.read_text(encoding="utf-8")
    if p.suffix.lower() == ".json":
        data = json.loads(text)
        items = data if isinstance(data, list) else [data]
        out: list[CaseEntry] = []
        for idx, item in enumerate(items, start=1):
            if isinstance(item, dict):
                cid = str(item.get("id") or f"{p.stem}_{idx}")
                steps = str(item.get("goal") or item.get("steps") or item.get("raw_goal") or "").strip()
                meta = {str(k).lower(): str(v) for k, v in item.items() if k not in ("goal", "steps", "raw_goal", "id")}
                if steps:
                    out.append(_build_entry(cid, meta, steps, str(p)))
        return out
    entries = parse_cases_markdown(text, source_file=str(p))
    if entries:
        return entries
    return [_build_entry(p.stem, {"title": p.stem}, text.strip(), str(p))]
