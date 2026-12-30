"""Shared three-state verdict helpers (`pass | fail | impossible -> inconclusive`)."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, Literal

RunOutcome = Literal["pass", "fail", "inconclusive"]
StageOutcomeClass = Literal["pass", "fail", "inconclusive", "skipped"]

INCONCLUSIVE_TOKENS = frozenset({"impossible", "inconclusive", "confirm_inconclusive"})
PASS_DISPOSITIONS = frozenset({"confirm_pass", "override_pass", "retry_passed"})
FAIL_DISPOSITIONS = frozenset({"confirm_fail", "retry_failed"})
INCONCLUSIVE_DISPOSITIONS = frozenset({"confirm_inconclusive"})
VALID_REVIEW_VERDICTS = PASS_DISPOSITIONS | FAIL_DISPOSITIONS | INCONCLUSIVE_DISPOSITIONS
_TRUE_STRS = frozenset({"true", "yes", "1"})


def _low(val: Any) -> str:
    return str(val or "").strip().lower()


def is_inconclusive_verdict(value: Any) -> bool:
    return _low(value) in INCONCLUSIVE_TOKENS


def normalize_has_write_action(meta: Mapping[str, Any] | None = None, *, explicit: Any = None) -> bool:
    cands = (
        (explicit,)
        if explicit is not None
        else ((meta.get("has_write_action"), meta.get("hasWriteAction")) if isinstance(meta, Mapping) else ())
    )
    return any(v is True or (v is not None and not isinstance(v, bool) and _low(v) in _TRUE_STRS) for v in cands)


def stage_outcome_class(
    status: Any = None,
    audit: Mapping[str, Any] | None = None,
    *,
    ok: bool | None = None,
) -> StageOutcomeClass:
    st = _low(status)
    if st == "skipped":
        return "skipped"
    if isinstance(audit, Mapping) and (av := _low(audit.get("verdict"))) != "skipped":
        if av in ("impossible", "inconclusive"):
            return "inconclusive"
        if av == "fail" or audit.get("ok") is False:
            return "fail"
        if av == "pass" or audit.get("ok") is True:
            return "inconclusive" if st in ("impossible", "inconclusive") else ("fail" if st and st != "pass" else "pass")
    if st in ("impossible", "inconclusive"):
        return "inconclusive"
    return "pass" if (st == "pass" or (not st and ok is True)) else "fail"


def review_stage_outcome_class(stage_rev: Mapping[str, Any]) -> Literal["pass", "fail", "inconclusive"]:
    disp = _low(stage_rev.get("disposition") or stage_rev.get("verdict"))
    fout = _low(stage_rev.get("final_outcome") or stage_rev.get("outcome"))
    if disp in INCONCLUSIVE_DISPOSITIONS or fout in ("impossible", "inconclusive"):
        return "inconclusive"
    return "pass" if (stage_rev.get("final_passed") is True or disp in PASS_DISPOSITIONS or fout == "pass") else "fail"


pi_stage_outcome_class = review_stage_outcome_class


def effective_stage_outcome(
    out: Mapping[str, Any] | None,
    audit: Mapping[str, Any] | None,
    review_stage: Mapping[str, Any] | None = None,
) -> StageOutcomeClass:
    if isinstance(review_stage, Mapping):
        return review_stage_outcome_class(review_stage)
    ok = out.get("ok") if isinstance(out, Mapping) and isinstance(out.get("ok"), bool) else None
    return stage_outcome_class(out.get("status") if isinstance(out, Mapping) else None, audit, ok=ok)


def resolve_review_stage_disposition(
    *,
    raw_stage: Mapping[str, Any],
    prev_stage: Mapping[str, Any],
    top_verdict: str,
    orig_state: StageOutcomeClass | None,
) -> tuple[bool, str, Literal["pass", "fail", "inconclusive"]]:
    ed = _low(raw_stage.get("disposition") or raw_stage.get("verdict"))
    eo = _low(raw_stage.get("final_outcome") or raw_stage.get("outcome"))
    if ed in INCONCLUSIVE_DISPOSITIONS or eo in ("impossible", "inconclusive"):
        return False, "confirm_inconclusive", "inconclusive"
    if ed in PASS_DISPOSITIONS:
        return True, ed, "pass"
    if ed in FAIL_DISPOSITIONS:
        return False, ed, "fail"
    has_rt = bool(raw_stage.get("retry_run_id") or prev_stage.get("retry_run_id"))
    pass_d = (
        "retry_passed"
        if (top_verdict == "retry_passed" or has_rt)
        else ("confirm_pass" if (top_verdict == "confirm_pass" or orig_state == "pass") else "override_pass")
    )
    fail_d = "retry_failed" if (top_verdict == "retry_failed" or has_rt) else "confirm_fail"
    if eo in ("pass", "fail"):
        return (True, pass_d, "pass") if eo == "pass" else (False, fail_d, "fail")
    raw_f = raw_stage.get("final_passed") if "final_passed" in raw_stage else raw_stage.get("passed")
    if raw_f is not None:
        if bool(raw_f):
            return True, pass_d, "pass"
        if top_verdict == "confirm_inconclusive":
            return False, "confirm_inconclusive", "inconclusive"
        return False, fail_d, "fail"
    if top_verdict == "confirm_inconclusive":
        return False, "confirm_inconclusive", "inconclusive"
    return (True, pass_d, "pass") if top_verdict in PASS_DISPOSITIONS else (False, fail_d, "fail")


resolve_pi_stage_disposition = resolve_review_stage_disposition


def compute_run_outcome(
    *,
    passed_stages: int = 0,
    failed_stages: int = 0,
    inconclusive_stages: int = 0,
    total_stages: int = 0,
    has_fatal_error: bool = False,
    explicit_ok: bool | None = None,
) -> RunOutcome:
    """Three-state run outcome: ``fail`` dominates ``inconclusive``, which dominates ``pass``."""
    if has_fatal_error or failed_stages > 0:
        return "fail"
    if inconclusive_stages > 0:
        return "inconclusive"
    if total_stages > 0 and passed_stages >= total_stages and explicit_ok is not False:
        return "pass"
    if explicit_ok is True and total_stages == 0:
        return "pass"
    return "fail"


def resolve_summary_outcome(
    summary: Mapping[str, Any],
    review_data: Mapping[str, Any] | None = None,
) -> tuple[RunOutcome, int]:
    """Return ``(outcome, inconclusive_count)`` from summary and optional review payload."""
    meta = summary.get("meta") if isinstance(summary.get("meta"), Mapping) else {}
    has_fatal = bool(meta.get("fatal_error"))
    stages = summary.get("stages") if isinstance(summary.get("stages"), list) else []
    s_inc = sum(
        1
        for st in stages
        if isinstance(st, Mapping)
        and stage_outcome_class(st.get("status"), st.get("audit") if isinstance(st.get("audit"), Mapping) else None) == "inconclusive"
    )
    p_st = int(summary.get("passed_stages") or 0)
    f_st = int(summary.get("failed_stages") or 0)
    sum_inc = max(int(summary.get("inconclusive_count") or 0), int(summary.get("impossible_stages") or 0))
    if isinstance(review_data, Mapping):
        pv = _low(review_data.get("verdict"))
        po = _low(review_data.get("overall_outcome") or review_data.get("outcome"))
        pinc = int(review_data.get("inconclusive_count") or 0)
        if pv == "confirm_fail" or po == "fail" or f_st > 0:
            return "fail", max(pinc, sum_inc)
        if pv == "confirm_inconclusive" or po == "inconclusive" or pinc > 0:
            return "inconclusive", max(pinc, sum_inc, 1)
        if po == "pass" and bool(review_data.get("overall_passed")):
            return "pass", 0
    ro = _low(summary.get("outcome"))
    if ro == "fail" or (ro in ("pass", "inconclusive") and (has_fatal or f_st > 0)):
        return "fail", max(sum_inc, s_inc)
    if ro == "inconclusive":
        return "inconclusive", max(sum_inc, s_inc, 1)
    if ro == "pass" and summary.get("ok") is True and summary.get("passed") is not False:
        return "pass", 0
    inc = max(sum_inc, s_inc)
    out = compute_run_outcome(
        passed_stages=p_st,
        failed_stages=f_st,
        inconclusive_stages=inc,
        total_stages=int(summary.get("total_stages") or 0),
        has_fatal_error=has_fatal,
        explicit_ok=summary.get("ok") if isinstance(summary.get("ok"), bool) else None,
    )
    return out, inc


def outcome_to_digest_verdict(outcome: RunOutcome, *, incomplete: bool = False) -> str:
    return "INCOMPLETE" if incomplete else {"pass": "PASS", "inconclusive": "INCONCLUSIVE"}.get(outcome, "FAIL")


def outcome_to_exit_code(outcome: RunOutcome) -> int:
    """CLI exit code contract: ``0`` only for ``pass``; ``1`` for ``fail`` or ``inconclusive``."""
    return 0 if outcome == "pass" else 1


def format_report_verdict_pill(meta: Mapping[str, Any]) -> tuple[str, str]:
    out = _low(meta.get("outcome") or ("pass" if meta.get("ok") else "fail"))
    if out == "inconclusive":
        n = int(meta.get("inconclusive_count") or meta.get("inconclusive_stages") or 0)
        return "is-inconclusive", (f"? INCONCLUSIVE ({n})" if n > 0 else "? INCONCLUSIVE")
    if (fa := int(meta.get("failed_assertions") or 0)) > 0 or not meta.get("ok"):
        return "is-fail", (f"✕ FAIL · {fa} assertion(s)" if fa > 0 else "✕ FAIL")
    if (rp := int(meta.get("retried_passed_count") or 0)) > 0:
        return "is-pass", f"✓ PASS ({rp} retried)"
    if int(meta.get("overridden_count") or 0) > 0:
        return "is-pass", "✓ PASS (reviewed)"
    return "is-pass", "✓ PASS"


def collect_inconclusive_entries(
    stage_indices: Sequence[int],
    outcomes_by_stage: Mapping[int, Mapping[str, Any]],
    audits_by_stage: Mapping[int, Mapping[str, Any]],
    review_stages: Mapping[int, Mapping[str, Any]],
    ckpt_fn: Any,
) -> list[dict[str, Any]]:
    res: list[dict[str, Any]] = []
    for si in stage_indices:
        out = outcomes_by_stage.get(si) or {}
        if _low(out.get("status")) == "skipped" and si not in review_stages:
            continue
        aud = audits_by_stage.get(si) or (out.get("audit") if isinstance(out.get("audit"), Mapping) else None)
        rev = review_stages.get(si)
        if effective_stage_outcome(out, aud, rev) != "inconclusive":
            continue
        why = str((rev or {}).get("reason") or (aud or {}).get("why") or out.get("error") or "").strip() or "inconclusive"
        ef = (rev or {}).get("evidence_frames")
        fps = (aud or {}).get("frame_paths")
        fp = str(ef[-1]) if isinstance(ef, list) and ef else (str(fps[-1]) if isinstance(fps, list) and fps else (ckpt_fn(si) or None))
        res.append({"stage_index": int(si), "frame_path": fp, "why": " ".join(why.split())[:300]})
    return res
