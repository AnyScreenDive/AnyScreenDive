"""Human-readable report hygiene helpers."""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from typing import Any

_FREF = r"(?:tick|ckpt_S\d+|peak_S\d+|burst_S\d+)_[A-Za-z0-9_]+"
_CLEAN_STEPS = (
    (re.compile(r"\s*facts=.*$"), ""),
    (re.compile(rf"[（(]\s*(?:frame\s*)?(?:F\d+(?:\s*[-~,]\s*F?\d+)*|{_FREF}(?:\s*[/,]\s*{_FREF})*)\s*[）)]", re.IGNORECASE), ""),
    (re.compile(rf"(?:tick_\d+(?:/\d+)*|{_FREF})(?:\s*[/,]\s*(?:tick_\d+(?:/\d+)*|{_FREF}))*"), ""),
    (re.compile(r"[（(]\s*[）)]"), ""),
    (re.compile(r"\s{2,}"), " "),
    (re.compile(r"^[\s;,:·]+"), ""),
)


def clean_human_evidence(text: str) -> str:
    s = raw = str(text or "").strip()
    if not raw:
        return ""
    for pat, repl in _CLEAN_STEPS:
        s = pat.sub(repl, s)
    return s.strip() or raw


def extract_total_tokens(summary_meta: Mapping[str, Any] | None) -> int:
    if not isinstance(summary_meta, Mapping):
        return 0
    if isinstance(d := summary_meta.get("total_tokens"), int | float) and not isinstance(d, bool) and int(d) > 0:
        return int(d)
    if isinstance(u := summary_meta.get("token_usage"), Mapping):
        if isinstance(e := u.get("total") or u.get("total_tokens"), int | float) and not isinstance(e, bool) and int(e) > 0:
            return int(e)
        keys = ("input", "cached", "output", "prompt_tokens", "completion_tokens")
        return sum(int(v) for k in keys if isinstance(v := u.get(k), int | float) and not isinstance(v, bool) and v > 0)
    return 0


def normalize_assertion_updates(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, Sequence) or isinstance(raw, str | bytes):
        return []
    out: list[dict[str, Any]] = []
    for it in raw:
        if not isinstance(it, Mapping) or (rk := it.get("kp_index", it.get("kpIndex", it.get("index")))) is None or isinstance(rk, bool):
            continue
        try:
            kp_i = int(rk)
        except (TypeError, ValueError):
            continue
        if kp_i < 1:
            continue
        v = str(it.get("verdict") or "").strip().lower()
        vr = "inconclusive" if v == "impossible" else v
        rok = it.get("ok") if "ok" in it else it.get("passed")
        if vr in ("pass", "fail", "inconclusive"):
            verdict, ok_v = vr, vr == "pass"
        elif isinstance(rok, bool):
            verdict, ok_v = ("pass" if rok else "fail"), rok
        else:
            continue
        entry: dict[str, Any] = {"kp_index": kp_i, "ok": ok_v, "verdict": verdict}
        if r := str(it.get("reason") or it.get("evidence") or "").strip():
            entry["reason"] = r
        if o := str(it.get("observed") or "").strip():
            entry["observed"] = o
        out.append(entry)
    return out
