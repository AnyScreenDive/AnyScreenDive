"""Pure structural policies for Replan stage superseding, entry retry, and prior-audit early stop."""

from __future__ import annotations

import contextlib
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from skydive_ext.report.schema import StageOutcome


def build_deeplink_handoff_action(step_action: str) -> str:
    return (
        'The DeepLink for this step has ALREADY been opened. Wait for the target page to render and emit done "ok" '
        "ONLY when the target page or sheet itself is visibly rendered and ready (do NOT call open_url or app_tool "
        "open_url again unless navigation clearly did not leave the previous screen). If the screen clearly renders an "
        'error/unavailable/blocked page or failure dialog instead of the target page, emit unreachable "<brief visible reason>" '
        f'immediately instead of done "ok". Step context: {step_action}'
    )


def _open_url_of(tc: Any) -> str:
    if isinstance(tc, Mapping) and isinstance(args := tc.get("args"), Mapping):
        tool = str(tc.get("tool") or "").strip().lower()
        for key in ("url", "target_url", "href", "dest", "uri", "link"):
            val = str(args.get(key) or "").strip()
            if val and (tool in ("open_url", "navigate") or val.startswith(("http://", "https://", "custom://", "URL"))):
                return val
    return ""


def _assert_set(step_like: Any) -> set[str]:
    subs = getattr(step_like, "sub_assertions", None)
    if isinstance(subs, Sequence) and not isinstance(subs, (str, bytes)) and (out := {c for s in subs if (c := " ".join(str(s or "").split()).strip())}):
        return out
    spec = str(getattr(step_like, "assert_spec", "") or "").strip()
    return {c for part in spec.split("；") if (c := " ".join(part.split()).strip())} if spec else set()


def _is_audited_stage(outcome: StageOutcome) -> bool:
    audit = outcome.audit
    if audit is None:
        return False
    verdict = str(audit.verdict or "").strip().lower()
    return verdict not in ("", "skipped") or bool(audit.key_points_checked)


def is_superseded_stage(outcome: StageOutcome) -> bool:
    meta = outcome.meta if isinstance(outcome.meta, Mapping) else {}
    return bool(
        outcome.status == "skipped"
        or outcome.superseded
        or outcome.superseded_by_replan is not None
        or meta.get("superseded_by_replan")
    )


def _active(outcomes: Sequence[StageOutcome], superseded: set[int] = frozenset()) -> list[StageOutcome]:  # type: ignore[assignment]
    return [o for o in outcomes if not is_superseded_stage(o) and o.stage_index not in superseded]


def record_step_metadata(step: Any) -> dict[str, Any]:
    url = _open_url_of(getattr(step, "tool_call", None))
    return {
        "index": int(getattr(step, "index", 0) or 0), "open_url": url, "is_entry_open_url": bool(url),
        "assertions": _assert_set(step), "goal": " ".join(str(getattr(step, "action", "") or "").split()).strip(), "step": step,
    }


def detect_superseded_stage_indices(
    stage_outcomes: Sequence[StageOutcome], *, triggering_stage_index: int, new_plan_steps: Sequence[Any],
    step_meta_by_index: Mapping[int, Mapping[str, Any]], explicit_superseded: Sequence[int] | None = None,
) -> set[int]:
    active = _active(stage_outcomes)
    active_ids = {o.stage_index for o in active}
    sup = {
        o.stage_index for o in active
        if o.stage_index == triggering_stage_index or o.status in ("fail", "impossible", "inconclusive", "max_steps")
        or (o.audit is not None and o.audit.verdict in ("fail", "impossible", "inconclusive"))
    }
    for raw_idx in explicit_superseded or ():
        with contextlib.suppress(TypeError, ValueError):
            if (idx := int(raw_idx)) in active_ids:
                sup.add(idx)
    if not new_plan_steps or not active:
        return sup
    restart_from = (
        next((o.stage_index for o in active if str((step_meta_by_index.get(o.stage_index) or {}).get("open_url") or "") == url), None)
        if (url := _open_url_of(getattr(new_plan_steps[0], "tool_call", None))) else None
    )
    if restart_from is None:
        new_asserts = {a for st in new_plan_steps for a in _assert_set(st)}
        new_goals = {g for st in new_plan_steps if (g := " ".join(str(getattr(st, "action", "") or "").split()).strip())}
        for o in active:
            if o.stage_index in sup:
                continue
            pm = step_meta_by_index.get(o.stage_index) or {}
            prev_a, prev_g = set(pm.get("assertions") or ()), str(pm.get("goal") or " ".join((o.goal or "").split())).strip()
            if ((ov := prev_a & new_asserts) and len(ov) * 2 >= len(prev_a)) or (not (prev_a and new_asserts) and prev_g and prev_g in new_goals):
                restart_from = o.stage_index
                break
    if restart_from is not None:
        sup.update(o.stage_index for o in active if o.stage_index >= restart_from)
    return sup


def apply_superseded_stages(
    stage_outcomes: list[StageOutcome], superseded_indices: set[int], *, replan_count: int, replan_reason: str
) -> list[int]:
    marked: list[int] = []
    for idx, prev in enumerate(stage_outcomes):
        if prev.stage_index not in superseded_indices or is_superseded_stage(prev):
            continue
        meta = dict(prev.meta) if isinstance(prev.meta, dict) else {}
        orig_err = prev.error or (prev.audit.why if (prev.audit is not None and not prev.audit.ok and prev.audit.why) else "")
        meta.setdefault("superseded_original_status", prev.status)
        if orig_err:
            meta.setdefault("superseded_original_error", orig_err)
        meta.update({"superseded_by_replan": replan_count, "superseded_reason": replan_reason})
        if _is_audited_stage(prev):
            meta["superseded_preserved_audit"] = True
            stage_outcomes[idx] = prev.model_copy(update={
                "meta": meta, "superseded": True, "superseded_by_replan": replan_count, "superseded_reason": replan_reason,
            })
        else:
            err = prev.error if (prev.error and prev.error.startswith("replanned(")) else f"replanned({replan_count}): {orig_err or replan_reason}"
            stage_outcomes[idx] = prev.model_copy(update={
                "status": "skipped", "error": err, "meta": meta,
                "superseded": True, "superseded_by_replan": replan_count, "superseded_reason": replan_reason,
            })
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
    stage_outcomes: Sequence[StageOutcome], *, superseded_stage_indices: set[int],
    step_meta_by_index: Mapping[int, Mapping[str, Any]], entry_retry_used: bool,
) -> PriorAuditDecision | None:
    if not (active := _active(stage_outcomes, superseded_stage_indices)):
        return None
    for pos, out in enumerate(active):
        if _is_outcome_unknown_stage(out):
            return PriorAuditDecision("early_stop", out.stage_index, "outcome_unknown", None)
        if (aud := out.audit) is None or aud.verdict == "skipped":
            continue
        pm = step_meta_by_index.get(out.stage_index) or {}
        is_entry = bool(pm.get("is_entry_open_url"))
        if aud.verdict in ("impossible", "inconclusive") or (is_entry and aud.verdict == "fail"):
            reason = (aud.why or out.error or f"S{out.stage_index} 审计判定 {aud.verdict}").strip()
            if is_entry and pos == len(active) - 1 and not entry_retry_used and (rs := pm.get("step")) is not None:
                return PriorAuditDecision("retry_entry", out.stage_index, reason, rs)
            return PriorAuditDecision("early_stop", out.stage_index, reason, None)
    return None


def check_entry_stage_direct_retry(
    outcome: StageOutcome, *, stage_outcomes: Sequence[StageOutcome], superseded_stage_indices: set[int],
    step_meta_by_index: Mapping[int, Mapping[str, Any]], entry_retry_used: bool,
) -> PriorAuditDecision | None:
    if entry_retry_used or _is_outcome_unknown_stage(outcome) or outcome.status not in ("impossible", "inconclusive", "fail"):
        return None
    active, meta = _active(stage_outcomes, superseded_stage_indices), step_meta_by_index.get(outcome.stage_index) or {}
    if len(active) != 1 or active[0].stage_index != outcome.stage_index or not meta.get("is_entry_open_url") or meta.get("step") is None:
        return None
    return PriorAuditDecision("retry_entry", outcome.stage_index, (outcome.error or f"S{outcome.stage_index} 入口打开失败 ({outcome.status})").strip(), meta["step"])


def renumber_steps(steps: Sequence[Any], start_index: int) -> list[Any]:
    return [
        st.model_copy(update={
            "index": start_index + i, "sub_actions": list(getattr(st, "sub_actions", ()) or ()),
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
            "index": st.index, "action": st.action, "has_assert": bool(st.assert_spec or st.sub_assertions),
            "assert": st.assert_spec or "", "sub_actions": list(st.sub_actions),
            "sub_assertions": list(st.sub_assertions), "sub_assertion_anchors": list(st.sub_assertion_anchors),
            **({"tool_call": st.tool_call} if st.tool_call else {}),
        }
        for st in steps
    ]


def merge_replan_plan_meta(plan: Any, new_plan: Any) -> None:
    for attr in ("phone", "password", "code", "payment_password", "swimlane", "env", "domain"):
        if (val := getattr(new_plan.meta, attr, "")) and not getattr(plan.meta, attr, ""):
            setattr(plan.meta, attr, val)


def compute_active_stage_totals(stage_outcomes: Sequence[StageOutcome], pending_steps: Sequence[Any]) -> tuple[int, int]:
    active = _active(stage_outcomes)
    return (len(active), len(active) + len(pending_steps)) if (active or pending_steps) else (len(stage_outcomes), len(stage_outcomes))


LAUNCHER_PACKAGES = frozenset({
    "com.miui.home",
    "com.huawei.android.launcher",
    "com.sec.android.app.launcher",
    "com.google.android.apps.nexuslauncher",
    "com.android.launcher",
    "com.android.launcher2",
    "com.android.launcher3",
    "com.oppo.launcher",
    "com.bbk.launcher2",
    "com.huawei.ohos.launcher",
    "com.ohos.sceneboard",
    "com.oneplus.launcher",
    "com.teslacoilsw.launcher",
    "com.apple.springboard",
})
SYSTEM_ANDROID_PACKAGES = frozenset({
    "android",
    "com.android.systemui",
    "com.android.settings",
    "com.android.packageinstaller",
    "com.android.permissioncontroller",
    "com.google.android.permissioncontroller",
    "com.google.android.packageinstaller",
    "com.android.documentsui",
})
NON_APP_ANDROID_PACKAGES = LAUNCHER_PACKAGES | SYSTEM_ANDROID_PACKAGES
_LAUNCHER_PACKAGES = LAUNCHER_PACKAGES


def is_launcher_package(package_name: str | None) -> bool:
    """Return True when ``package_name`` is an OS home/launcher crash-recovery surface."""
    low = str(package_name or "").strip().lower()
    if not low:
        return False
    return low in LAUNCHER_PACKAGES or ".launcher" in low or low.endswith("launcher")


def should_block_implicit_relaunch(
    target_package: str | None,
    foreground_package: str | None,
    *,
    explicit_package: bool = False,
) -> bool:
    """Anti-yank-back guard: block implicit relaunch when a collaborating app holds focus."""
    if explicit_package:
        return False
    target = str(target_package or "").strip().lower()
    fg = str(foreground_package or "").strip().lower()
    if not target or not fg or fg == target:
        return False
    return not is_launcher_package(fg)
