"""Shared three-state verdict helpers (`pass | fail | impossible -> INCONCLUSIVE`)."""

from __future__ import annotations

import contextlib
from collections.abc import Mapping, Sequence
from typing import Any, Literal

RunOutcome = Literal["pass", "fail", "inconclusive"]
StageOutcomeClass = Literal["pass", "fail", "inconclusive", "skipped"]
VerificationState = Literal["audited_pass", "audited_fail", "audited_inconclusive", "executed_unverified"]
FailureKind = Literal[
    "assertion_failed", "execution_error", "timeout", "interrupted", "max_steps", "wall_budget_exceeded",
]
FAILURE_KINDS = frozenset({
    "assertion_failed", "execution_error", "timeout", "interrupted", "max_steps", "wall_budget_exceeded",
})

INCONCLUSIVE_TOKENS = frozenset({"impossible", "inconclusive", "confirm_inconclusive"})
PASS_DISPOSITIONS = frozenset({"confirm_pass", "override_pass", "retry_passed"})
FAIL_DISPOSITIONS = frozenset({"confirm_fail", "retry_failed"})
INCONCLUSIVE_DISPOSITIONS = frozenset({"confirm_inconclusive", "retry_inconclusive"})
VALID_PI_VERDICTS = PASS_DISPOSITIONS | FAIL_DISPOSITIONS | INCONCLUSIVE_DISPOSITIONS
_TRUE_STRS = frozenset({"true", "yes", "1"})


def _low(val: Any) -> str:
    return str(val or "").strip().lower()


def is_inconclusive_verdict(value: Any) -> bool:
    return _low(value) in INCONCLUSIVE_TOKENS


def normalize_has_write_action(meta: Mapping[str, Any] | None = None, *, explicit: Any = None) -> bool:
    cands = (explicit,) if explicit is not None else ((meta.get("has_write_action"), meta.get("hasWriteAction")) if isinstance(meta, Mapping) else ())
    return any(v is True or (v is not None and not isinstance(v, bool) and _low(v) in _TRUE_STRS) for v in cands)


def stage_outcome_class(status: Any = None, audit: Mapping[str, Any] | None = None, *, ok: bool | None = None) -> StageOutcomeClass:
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


def pi_stage_outcome_class(stage_rev: Mapping[str, Any]) -> Literal["pass", "fail", "inconclusive"]:
    disp = _low(stage_rev.get("disposition") or stage_rev.get("verdict"))
    fout = _low(stage_rev.get("final_outcome") or stage_rev.get("outcome"))
    if disp in INCONCLUSIVE_DISPOSITIONS or fout in ("impossible", "inconclusive"):
        return "inconclusive"
    return "pass" if (stage_rev.get("final_passed") is True or disp in PASS_DISPOSITIONS or fout == "pass") else "fail"


def effective_stage_outcome(
    out: Mapping[str, Any] | None, audit: Mapping[str, Any] | None, pi_stage_rev: Mapping[str, Any] | None = None
) -> StageOutcomeClass:
    if isinstance(pi_stage_rev, Mapping):
        return pi_stage_outcome_class(pi_stage_rev)
    ok = out.get("ok") if isinstance(out, Mapping) and isinstance(out.get("ok"), bool) else None
    return stage_outcome_class(out.get("status") if isinstance(out, Mapping) else None, audit, ok=ok)


def resolve_pi_stage_disposition(
    *, raw_stage: Mapping[str, Any], prev_stage: Mapping[str, Any], top_verdict: str, orig_state: StageOutcomeClass | None
) -> tuple[bool, str, Literal["pass", "fail", "inconclusive"]]:
    ed, eo = _low(raw_stage.get("disposition") or raw_stage.get("verdict")), _low(raw_stage.get("final_outcome") or raw_stage.get("outcome"))
    if ed in INCONCLUSIVE_DISPOSITIONS or eo in ("impossible", "inconclusive"):
        return False, (ed if ed in INCONCLUSIVE_DISPOSITIONS else "confirm_inconclusive"), "inconclusive"
    if ed in PASS_DISPOSITIONS:
        return True, ed, "pass"
    if ed in FAIL_DISPOSITIONS:
        return False, ed, "fail"
    has_rt = bool(raw_stage.get("retry_run_id") or prev_stage.get("retry_run_id"))
    pass_d = "retry_passed" if (top_verdict == "retry_passed" or has_rt) else ("confirm_pass" if (top_verdict == "confirm_pass" or orig_state == "pass") else "override_pass")
    fail_d = "retry_failed" if (top_verdict == "retry_failed" or has_rt) else "confirm_fail"
    if eo in ("pass", "fail"):
        return (True, pass_d, "pass") if eo == "pass" else (False, fail_d, "fail")
    raw_f = raw_stage.get("final_passed") if "final_passed" in raw_stage else raw_stage.get("passed")
    if raw_f is not None:
        return (True, pass_d, "pass") if bool(raw_f) else ((False, "confirm_inconclusive", "inconclusive") if top_verdict == "confirm_inconclusive" else (False, fail_d, "fail"))
    if top_verdict == "confirm_inconclusive":
        return False, "confirm_inconclusive", "inconclusive"
    return (True, pass_d, "pass") if top_verdict in PASS_DISPOSITIONS else (False, fail_d, "fail")


def compute_run_outcome(
    *, passed_stages: int = 0, failed_stages: int = 0, inconclusive_stages: int = 0,
    total_stages: int = 0, has_fatal_error: bool = False, explicit_ok: bool | None = None,
) -> RunOutcome:
    if has_fatal_error or int(failed_stages) > 0:
        return "fail"
    if int(inconclusive_stages) > 0:
        return "inconclusive"
    return "fail" if (explicit_ok is False or (int(total_stages) > 0 and int(passed_stages) == 0 and explicit_ok is None)) else "pass"


def _is_superseded(st: Mapping[str, Any]) -> bool:
    meta = st.get("meta") if isinstance(st.get("meta"), Mapping) else {}
    return bool(
        st.get("superseded") is True
        or st.get("isSuperseded") is True
        or st.get("superseded_by_replan") is not None
        or meta.get("superseded_by_replan")
    )


def has_explicit_stage_evidence(stage_rev: Mapping[str, Any] | None) -> bool:
    """Return True when a per-stage Pi review entry supplies concrete non-empty reason or evidence."""
    if not isinstance(stage_rev, Mapping):
        return False
    if any(str(stage_rev.get(k) or "").strip() for k in ("reason", "observed", "evidence")):
        return True
    ef = stage_rev.get("evidence_frames") if "evidence_frames" in stage_rev else stage_rev.get("evidenceFrames")
    if isinstance(ef, Sequence) and not isinstance(ef, str | bytes) and any(str(f or "").strip() for f in ef):
        return True
    au = stage_rev.get("assertion_updates") if "assertion_updates" in stage_rev else stage_rev.get("assertionUpdates")
    if isinstance(au, Sequence) and not isinstance(au, str | bytes):
        for item in au:
            if isinstance(item, Mapping) and any(str(item.get(k) or "").strip() for k in ("reason", "observed", "evidence")):
                return True
    return False


def is_explicit_stage_pass(stage_rev: Mapping[str, Any] | None) -> bool:
    """Return True when a per-stage Pi review entry explicitly adjudicates a stage to pass with evidence."""
    return isinstance(stage_rev, Mapping) and pi_stage_outcome_class(stage_rev) == "pass" and has_explicit_stage_evidence(stage_rev)


def count_inconclusive_stages(stages: Sequence[Mapping[str, Any]] | None) -> int:
    return sum(
        isinstance(st, Mapping)
        and not _is_superseded(st)
        and stage_outcome_class(st.get("status"), st.get("audit") if isinstance(st.get("audit"), Mapping) else None, ok=st.get("ok") if isinstance(st.get("ok"), bool) else None) == "inconclusive"
        for st in (stages or ())
    )


def unresolved_inconclusive_count(
    stages: Sequence[Mapping[str, Any]] | None, pi_review: Mapping[str, Any] | None = None
) -> int:
    """Count non-superseded inconclusive stages not explicitly adjudicated to pass with evidence in `pi_review.stages`."""
    pi_by_idx: dict[int, Mapping[str, Any]] = {}
    if isinstance(pi_review, Mapping):
        raw_ps = pi_review.get("stages")
        if isinstance(raw_ps, Sequence) and not isinstance(raw_ps, str | bytes):
            for pst in raw_ps:
                if isinstance(pst, Mapping) and (ri := pst.get("stage_index", pst.get("stageIndex"))) is not None:
                    with contextlib.suppress(TypeError, ValueError):
                        pi_by_idx[int(ri)] = pst
    unresolved = 0
    for st in (stages or ()):
        if not isinstance(st, Mapping) or _is_superseded(st):
            continue
        aud = st.get("audit") if isinstance(st.get("audit"), Mapping) else None
        ok = st.get("ok") if isinstance(st.get("ok"), bool) else None
        if stage_outcome_class(st.get("status"), aud, ok=ok) != "inconclusive":
            continue
        raw_idx = st.get("stage_index", st.get("index"))
        try:
            si = int(raw_idx) if raw_idx is not None else None
        except (TypeError, ValueError):
            si = None
        if si is None or not is_explicit_stage_pass(pi_by_idx.get(si)):
            unresolved += 1
    return unresolved


def resolve_summary_outcome(
    summary: Mapping[str, Any] | None, *, stages: Sequence[Mapping[str, Any]] | None = None, pi_review: Mapping[str, Any] | None = None
) -> tuple[RunOutcome, int]:
    if summary is None:
        return "fail", 0
    meta = summary.get("meta") if isinstance(summary.get("meta"), Mapping) else {}
    has_fatal = bool(str(meta.get("fatal_error") or meta.get("error") or "").strip())
    f_st, p_st = int(summary.get("failed_stages") or 0), int(summary.get("passed_stages") or 0)
    raw_st = stages if stages is not None else summary.get("stages")
    raw_seq = raw_st if isinstance(raw_st, Sequence) and not isinstance(raw_st, str | bytes) else None
    s_inc = count_inconclusive_stages(raw_seq)
    sum_inc = max(int(summary.get("inconclusive_count") or 0), int(summary.get("impossible_stages") or 0))
    if isinstance(pi_review, Mapping):
        pv, po, pinc = _low(pi_review.get("verdict")), _low(pi_review.get("outcome")), int(pi_review.get("inconclusive_count") or 0)
        unres_inc = unresolved_inconclusive_count(raw_seq, pi_review)
        raw_ps = pi_review.get("stages")
        has_ev_pass = (
            isinstance(raw_ps, Sequence)
            and not isinstance(raw_ps, str | bytes)
            and any(is_explicit_stage_pass(pst) for pst in raw_ps)
        )
        raw_rt = pi_review.get("retries")
        has_passing_retry = (
            isinstance(raw_rt, Sequence)
            and not isinstance(raw_rt, str | bytes)
            and any(isinstance(rt, Mapping) and rt.get("passed") is True for rt in raw_rt)
        )
        if pv == "confirm_fail" or po == "fail" or f_st > 0:
            return "fail", max(pinc, sum_inc, unres_inc)
        if pv == "confirm_inconclusive" or po == "inconclusive" or pinc > 0 or unres_inc > 0:
            return "inconclusive", max(pinc, sum_inc, unres_inc, 1)
        if po == "pass" and bool(pi_review.get("overall_passed")):
            if has_fatal and pv == "override_pass" and not has_ev_pass and not has_passing_retry:
                return "fail", max(pinc, sum_inc, unres_inc)
            if s_inc == 0 and (sum_inc > 0 or _low(summary.get("outcome")) == "inconclusive") and not has_ev_pass and not has_passing_retry:
                return "inconclusive", max(sum_inc, 1)
            return "pass", 0
    ro = _low(summary.get("outcome"))
    if ro == "fail" or (ro in ("pass", "inconclusive") and (has_fatal or f_st > 0)):
        return "fail", max(sum_inc, s_inc)
    if ro == "inconclusive":
        return "inconclusive", max(sum_inc, s_inc, 1)
    if ro == "pass" and summary.get("ok") is True:
        return "pass", 0
    inc = max(sum_inc, s_inc)
    out = compute_run_outcome(
        passed_stages=p_st, failed_stages=f_st, inconclusive_stages=inc, total_stages=int(summary.get("total_stages") or 0),
        has_fatal_error=has_fatal, explicit_ok=summary.get("ok") if isinstance(summary.get("ok"), bool) else None,
    )
    return out, inc


def outcome_to_digest_verdict(outcome: RunOutcome, *, incomplete: bool = False) -> str:
    return "INCOMPLETE" if incomplete else {"pass": "PASS", "inconclusive": "INCONCLUSIVE"}.get(outcome, "FAIL")


def format_report_verdict_pill(meta: Mapping[str, Any]) -> tuple[str, str]:
    out = _low(meta.get("outcome") or ("pass" if meta.get("ok") else "fail"))
    if out == "inconclusive":
        n = int(meta.get("inconclusive_count") or meta.get("inconclusive_stages") or 0)
        return "is-inconclusive", (f"? INCONCLUSIVE · 无法判定 ({n})" if n > 0 else "? INCONCLUSIVE · 无法判定")
    if (fa := int(meta.get("failed_assertions") or 0)) > 0 or not meta.get("ok"):
        return "is-fail", (f"✕ 未通过 · {fa} 项失败" if fa > 0 else "✕ 未通过")
    if (rp := int(meta.get("retried_passed_count") or 0)) > 0:
        return "is-pass", f"✓ 全部通过（含 {rp} 项补跑）"
    if int(meta.get("overridden_count") or 0) > 0:
        return "is-pass", "✓ 全部通过（含 Pi 复核改判）"
    return "is-pass", ("✓ 全部通过（Pi 复核确认）" if int(meta.get("confirmed_pass_count") or 0) > 0 else "✓ 全部通过")


def collect_inconclusive_entries(
    stage_indices: Sequence[int], outcomes_by_stage: Mapping[int, Mapping[str, Any]],
    audits_by_stage: Mapping[int, Mapping[str, Any]], pi_stages: Mapping[int, Mapping[str, Any]], ckpt_fn: Any,
) -> list[dict[str, Any]]:
    res: list[dict[str, Any]] = []
    for si in stage_indices:
        out = outcomes_by_stage.get(si) or {}
        if _low(out.get("status")) == "skipped" and si not in pi_stages:
            continue
        aud = audits_by_stage.get(si) or (out.get("audit") if isinstance(out.get("audit"), Mapping) else None)
        rev = pi_stages.get(si)
        if effective_stage_outcome(out, aud, rev) != "inconclusive":
            continue
        why = str((rev or {}).get("reason") or (aud or {}).get("why") or out.get("error") or "").strip() or "环境或前置条件不可判定"
        ef, fps = (rev or {}).get("evidence_frames"), (aud or {}).get("frame_paths")
        fp = str(ef[-1]) if isinstance(ef, list) and ef else (str(fps[-1]) if isinstance(fps, list) and fps else (ckpt_fn(si) or None))
        res.append({"stage_index": int(si), "frame_path": fp, "why": " ".join(why.split())[:300]})
    return res


def build_pi_reviewed_assertions(
    initial_assertions: Sequence[Mapping[str, Any]], *, next_global_aid: int, final_passed: bool, is_inconclusive: bool,
    step3_result: str, observed_override: str | None = None, original_stage_passed: bool | None = None,
    assertion_updates: Sequence[Mapping[str, Any]] | None = None,
) -> tuple[list[dict[str, Any]], int]:
    from .report_hygiene import clean_human_evidence, normalize_assertion_updates

    out, cur = [], next_global_aid
    upd = {u["kp_index"]: u for u in normalize_assertion_updates(assertion_updates)}
    was_p = original_stage_passed if original_stage_passed is not None else all(bool(a.get("ok")) for a in initial_assertions)
    s3, obs_ov = clean_human_evidence(step3_result), (clean_human_evidence(observed_override) if observed_override else None)
    for pos, orig in enumerate(initial_assertions, start=1):
        cur += 1
        o_ok, o_ev = bool(orig.get("ok")), clean_human_evidence(str(orig.get("evidence") or ""))
        u = {**orig, "id": f"kp_{cur}", "global_index": cur, "round_id": "review", "evidence": o_ev}
        if (exp := upd.get(int(orig.get("stage_kp_index") or pos))) is not None:
            uv, ur = exp["verdict"], clean_human_evidence(exp.get("reason") or "")
            u.update({"ok": uv == "pass", "inconclusive": uv == "inconclusive", "verdict": uv})
            if uv == "pass":
                u.update({"initial_evidence": o_ev, "pi_overridden": True, "evidence": f"复核改判通过：{ur or s3}"} if not o_ok else {"pi_confirmed": True, **({"evidence": ur} if ur else {})})
            else:
                if uv == "inconclusive" or o_ok:
                    u["initial_evidence"] = o_ev
                if uv == "fail" and o_ok:
                    u["pi_overridden"] = True
                u["evidence"] = (ur or s3 or o_ev) if uv == "inconclusive" else (ur or o_ev or s3)
            if exp.get("observed"):
                u["observed"] = clean_human_evidence(exp["observed"])
        elif is_inconclusive:
            u.update({"ok": True, "inconclusive": False, "verdict": "pass"} if (o_ok and not was_p) else {"initial_evidence": o_ev, "ok": False, "inconclusive": True, "verdict": "inconclusive", "evidence": o_ev if (len(initial_assertions) >= 2 and o_ev) else (s3 or o_ev)})
        elif final_passed:
            u.update({"ok": True, "inconclusive": False, "verdict": "pass"})
            u.update({"initial_evidence": o_ev, "pi_overridden": True, "evidence": f"复核改判通过：{s3}"} if not o_ok else {"pi_confirmed": True, **({"evidence": s3} if not o_ev and s3 else {})})
        elif o_ok and was_p:
            u.update({"initial_evidence": o_ev, "ok": False, "inconclusive": False, "verdict": "fail", "pi_overridden": True, "evidence": f"复核改判失败：{s3}"})
        else:
            u.update({"ok": o_ok, "inconclusive": False, "verdict": "pass" if o_ok else "fail", **({"evidence": s3} if not o_ok and not o_ev and s3 else {})})
        if obs_ov and not u["ok"] and exp is None:
            u["observed"] = obs_ov
        out.append(u)
    return out, cur


def count_effective_assertions(
    stage_indices: Sequence[int], outcomes_by_stage: Mapping[int, Mapping[str, Any]],
    audits_by_stage: Mapping[int, Mapping[str, Any]], pi_stages: Mapping[int, Mapping[str, Any]],
    plan_stages: Mapping[int, Mapping[str, Any]] | None = None,
) -> tuple[int, int, int, int]:
    from .report_hygiene import normalize_assertion_updates

    cnt, plans = {"pass": 0, "fail": 0, "inconclusive": 0}, plan_stages or {}
    for si in stage_indices:
        out = outcomes_by_stage.get(si) or {}
        if _low(out.get("status")) == "skipped" and si not in pi_stages:
            continue
        aud = audits_by_stage.get(si) or (out.get("audit") if isinstance(out.get("audit"), Mapping) else None)
        rev, ps = pi_stages.get(si), plans.get(si) or {}
        upd = {u["kp_index"]: u["verdict"] for u in normalize_assertion_updates((rev or {}).get("assertion_updates"))}
        kps = aud.get("key_points_checked") if isinstance(aud, Mapping) else None
        if isinstance(kps, list) and kps:
            valid = [kp for kp in kps if isinstance(kp, Mapping)]
            o_all, rcls = all(kp.get("ok") is True for kp in valid), (pi_stage_outcome_class(rev) if rev is not None else None)
            aimp = _low((aud or {}).get("verdict")) in ("impossible", "inconclusive")
            for pos, kp in enumerate(valid, start=1):
                oki = kp.get("ok") is True
                if pos in upd:
                    v = upd[pos]
                elif rcls is None:
                    v = "pass" if oki else ("inconclusive" if (_low(kp.get("verdict")) in ("impossible", "inconclusive") or aimp) else "fail")
                else:
                    v = "pass" if (rcls == "pass" or (oki and not o_all)) else rcls
                cnt[v] += 1
            continue
        has_a = isinstance(aud, Mapping) and _low(aud.get("verdict")) != "skipped"
        subs = [str(s).strip() for s in (ps.get("sub_assertions") or ()) if str(s).strip()]
        if not has_a and not str(ps.get("assert") or ps.get("assert_spec") or "").strip() and not subs and rev is None:
            continue
        eff = effective_stage_outcome(out, aud, rev)
        for pos in range(1, (len(subs) if (not has_a and len(subs) >= 2) else 1) + 1):
            cnt[upd.get(pos, eff if eff in cnt else "fail")] += 1
    return sum(cnt.values()), cnt["pass"], cnt["fail"], cnt["inconclusive"]


def outcome_to_exit_code(outcome: RunOutcome | str | None) -> int:
    """Map three-state run outcome to CLI exit code (`0` for pass, `1` for fail/inconclusive)."""
    return 0 if _low(outcome) == "pass" else 1


def resolve_verification_state(
    audit_verdict: Any = None, *, audit_ok: bool | None = None, has_audit: bool = False
) -> VerificationState:
    """Distinguish audited pass/fail/inconclusive from merely executed-unverified stages."""
    av = _low(audit_verdict)
    if has_audit and av and av != "skipped":
        if av in ("impossible", "inconclusive"):
            return "audited_inconclusive"
        if av == "fail" or audit_ok is False:
            return "audited_fail"
        if av == "pass" or audit_ok is True:
            return "audited_pass"
    return "executed_unverified"


def resolve_failure_kind(
    *, outcome: Any, fatal_error: Any = "", interrupted: bool = False,
    stages: Sequence[Mapping[str, Any]] | None = None,
) -> FailureKind | None:
    """Classify objective failure kind without conflating assertion failure, step cap, and execution errors."""
    if interrupted:
        return "interrupted"
    out = _low(outcome)
    if out == "pass":
        return None
    fatal = str(fatal_error or "").strip()
    low_fatal = fatal.lower()
    stage_rows = [st for st in (stages or ()) if isinstance(st, Mapping)]
    statuses = [_low(st.get("status")) for st in stage_rows]
    stage_errors = [_low(st.get("error")) for st in stage_rows]
    audits = [st.get("audit") for st in stage_rows]
    audited_fail = any(
        isinstance(a, Mapping) and (_low(a.get("verdict")) in ("fail", "impossible", "inconclusive") or a.get("ok") is False)
        for a in audits
    )
    audit_timeout = any(
        isinstance(a, Mapping) and (
            (isinstance(a.get("meta"), Mapping) and (
                a["meta"].get("audit_timeout") is True
                or _low(a["meta"].get("error_code")) == "budget_exhausted"
            ))
            or "wall-budget timeout" in _low(a.get("why"))
            or "budget_exhausted" in _low(a.get("why"))
        )
        for a in audits
    )
    audit_llm_timeout = any(
        isinstance(a, Mapping) and (
            (isinstance(a.get("meta"), Mapping) and _low(a["meta"].get("error_code")) == "llm_timeout")
            or "llm_timeout" in _low(a.get("why"))
        )
        for a in audits
    )
    if (
        "interrupted" in statuses
        or any(tok in low_fatal for tok in ("parent_stdin_eof", "parent_eof", "interrupted"))
        or any(tok in err for err in stage_errors for tok in ("parent_stdin_eof", "parent_eof", "interrupted"))
    ):
        return "interrupted"
    if (
        any(tok in low_fatal for tok in ("wall_budget_exceeded", "budget_exhausted"))
        or any(tok in err for err in stage_errors for tok in ("wall_budget_exceeded", "budget_exhausted"))
        or audit_timeout
    ):
        return "wall_budget_exceeded"
    if (
        any(tok in low_fatal for tok in ("timeout", "llm_timeout", "wall_budget", "timed out", "deadline"))
        or any("llm_timeout" in err for err in stage_errors)
        or "timeout" in statuses
        or audit_llm_timeout
    ):
        return "timeout"
    if fatal or "error" in statuses:
        return "execution_error"
    if out == "inconclusive":
        return None
    if audited_fail:
        return "assertion_failed"
    if "max_steps" in statuses:
        return "max_steps"
    if any(s in ("fail", "impossible", "inconclusive") for s in statuses):
        return "assertion_failed"
    return None
