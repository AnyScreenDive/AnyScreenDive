"""Replan policy and active stage accounting helpers for `SessionCoordinator`."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from skydive_ext.report.schema import StageOutcome


def _active(outcomes: Sequence[StageOutcome], superseded: set[int] | None = None) -> list[StageOutcome]:
    sup = superseded or set()
    return [o for o in outcomes if o.status != "skipped" and o.stage_index not in sup]


def mark_superseded_stages(
    stage_outcomes: list[StageOutcome],
    superseded_indices: Sequence[int],
    *,
    replan_count: int,
    replan_reason: str,
    superseded_stage_indices: set[int],
) -> list[int]:
    wanted = {int(i) for i in superseded_indices}
    marked: list[int] = []
    for idx, prev in enumerate(stage_outcomes):
        if prev.stage_index not in wanted:
            continue
        superseded_stage_indices.add(prev.stage_index)
        meta = dict(prev.meta or {})
        orig_err = prev.error or (prev.audit.why if (prev.audit is not None and not prev.audit.ok and prev.audit.why) else "")
        meta.setdefault("superseded_original_status", prev.status)
        if orig_err:
            meta.setdefault("superseded_original_error", orig_err)
        meta.update({"superseded_by_replan": replan_count, "superseded_reason": replan_reason})
        err = prev.error if (prev.error and prev.error.startswith("replanned(")) else f"replanned({replan_count}): {orig_err or replan_reason}"
        stage_outcomes[idx] = prev.model_copy(update={"status": "skipped", "error": err, "meta": meta})
        marked.append(prev.stage_index)
    return marked


@dataclass(frozen=True)
class PriorAuditDecision:
    action: Literal["retry_entry", "early_stop"]
    failed_stage_index: int
    reason: str
    retry_step: Any | None = None


def _is_outcome_unknown_stage(outcome: StageOutcome) -> bool:
    return (
        str(outcome.error or "").strip().lower() == "outcome_unknown"
        or bool(isinstance(outcome.meta, Mapping) and outcome.meta.get("outcome_unknown"))
    )


def evaluate_prior_audit_early_stop(
    stage_outcomes: Sequence[StageOutcome],
    *,
    superseded_stage_indices: set[int],
    step_meta_by_index: Mapping[int, Mapping[str, Any]],
    entry_retry_used: bool,
) -> PriorAuditDecision | None:
    if not (active := _active(stage_outcomes, superseded_stage_indices)):
        return None
    for pos, out in enumerate(active):
        if _is_outcome_unknown_stage(out):
            return PriorAuditDecision("early_stop", out.stage_index, "outcome_unknown", None)
        if (aud := out.audit) is None or aud.verdict == "skipped":
            continue
        pm = step_meta_by_index.get(out.stage_index) or {}
        is_entry = bool(pm.get("is_entry_open_url")) or out.stage_index == active[0].stage_index
        if aud.verdict in ("impossible", "inconclusive") or (is_entry and aud.verdict == "fail"):
            reason = (aud.why or out.error or f"S{out.stage_index} audit {aud.verdict}").strip()
            if is_entry and pos == len(active) - 1 and not entry_retry_used and (rs := pm.get("step")) is not None:
                return PriorAuditDecision("retry_entry", out.stage_index, reason, rs)
            return PriorAuditDecision("early_stop", out.stage_index, reason, None)
    return None


def check_entry_stage_direct_retry(
    outcome: StageOutcome,
    *,
    stage_outcomes: Sequence[StageOutcome],
    superseded_stage_indices: set[int],
    step_meta_by_index: Mapping[int, Mapping[str, Any]],
    entry_retry_used: bool,
) -> PriorAuditDecision | None:
    if entry_retry_used or _is_outcome_unknown_stage(outcome) or outcome.status not in ("impossible", "fail"):
        return None
    active = _active(stage_outcomes, superseded_stage_indices)
    meta = step_meta_by_index.get(outcome.stage_index) or {}
    if len(active) != 1 or active[0].stage_index != outcome.stage_index or not meta.get("is_entry_open_url") or meta.get("step") is None:
        return None
    return PriorAuditDecision(
        "retry_entry",
        outcome.stage_index,
        (outcome.error or f"S{outcome.stage_index} entry failed ({outcome.status})").strip(),
        meta["step"],
    )


def renumber_steps(steps: Sequence[Any], start_index: int) -> list[Any]:
    return [
        st.model_copy(update={
            "index": start_index + i,
            "sub_actions": list(getattr(st, "sub_actions", ()) or ()),
            "sub_assertions": list(getattr(st, "sub_assertions", ()) or ()),
            "sub_assertion_anchors": list(getattr(st, "sub_assertion_anchors", ()) or ()),
        })
        for i, st in enumerate(steps)
    ]


def build_entry_retry_queue(retry_step: Any, pending_steps: Sequence[Any], *, start_index: int) -> list[Any]:
    return renumber_steps([retry_step, *pending_steps], start_index)


def serialize_plan_stages(steps: Sequence[Any]) -> list[dict[str, Any]]:
    return [
        {
            "index": st.index,
            "action": st.action,
            "has_assert": bool(st.assert_spec or st.sub_assertions),
            "assert": st.assert_spec or "",
            "sub_actions": list(st.sub_actions),
            "sub_assertions": list(st.sub_assertions),
            "sub_assertion_anchors": list(st.sub_assertion_anchors),
        }
        for st in steps
    ]


def merge_replan_plan_meta(plan: Any, new_plan: Any) -> None:
    urls = getattr(getattr(new_plan, "meta", None), "urls", None)
    if isinstance(urls, dict) and urls and hasattr(plan, "meta") and isinstance(getattr(plan.meta, "urls", None), dict):
        for k, v in urls.items():
            plan.meta.urls.setdefault(k, v)


def compute_active_stage_totals(
    stage_outcomes: Sequence[StageOutcome],
    pending_steps: Sequence[Any],
) -> tuple[int, int]:
    active = _active(stage_outcomes)
    return (
        (len(active), len(active) + len(pending_steps))
        if (active or pending_steps)
        else (len(stage_outcomes), len(stage_outcomes))
    )
