"""Minimal structural hints and validation for split plans (zero keyword/business gates)."""

from __future__ import annotations

import re
from typing import Any

_NUMERIC_LITERAL_RE = re.compile(r"\b\d{4,}\b")


def _plan_text(plan: Any) -> str:
    if plan is None:
        return ""
    parts: list[str] = []
    for st in getattr(plan, "steps", ()) or ():
        parts.append(str(getattr(st, "action", "") or ""))
        parts.append(str(getattr(st, "assert_spec", "") or ""))
        parts.extend(str(x) for x in (getattr(st, "sub_actions", ()) or ()))
        parts.extend(str(x) for x in (getattr(st, "sub_assertions", ()) or ()))
    meta = getattr(plan, "meta", None)
    if meta is not None:
        urls = getattr(meta, "urls", None) or {}
        if isinstance(urls, dict):
            parts.extend(str(v) for v in urls.values())
    return " ".join(parts)


def _missing_input_values(raw_goal: str, plan: Any) -> list[str]:
    if plan is None:
        return []
    combined = _plan_text(plan)
    return [m.group(0) for m in _NUMERIC_LITERAL_RE.finditer(raw_goal) if m.group(0) not in combined]


def _missing_guarded_actions(raw_goal: str, plan: Any) -> list[str]:
    del raw_goal, plan
    return []


def plan_hint(raw_goal: str, plan: Any | None = None, *, recovery: bool = False) -> str:
    notes: list[str] = []
    if plan is not None and (missing := _missing_input_values(raw_goal, plan)):
        notes.append(f"Preserve literal values from the case verbatim: {', '.join(missing[:8])}.")
    if recovery:
        notes.append("Keep only remaining unexecuted steps; do not redo completed steps.")
    return ("\n\n[Validation Note]\n" + "\n".join(notes)) if notes else ""
