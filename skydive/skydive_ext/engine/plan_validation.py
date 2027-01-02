"""Pure structural JSON/schema validation for SplitPlan (zero keyword or currency gates)."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .splitter import SplitPlan


def validate_plan_structure(plan: SplitPlan) -> list[str]:
    """Return structural schema issues (empty list means valid)."""
    issues: list[str] = []
    if not plan.steps and not plan.setup_tools:
        issues.append("steps: must contain at least one step when setup_tools is empty")
    seen_indices: set[int] = set()
    for pos, st in enumerate(plan.steps):
        if isinstance(st.index, bool) or not isinstance(st.index, int) or st.index <= 0:
            issues.append(f"steps[{pos}].index: must be a positive integer")
        elif st.index in seen_indices:
            issues.append(f"steps[{pos}].index: duplicate step index {st.index}")
        else:
            seen_indices.add(st.index)
        has_action = bool(isinstance(st.action, str) and st.action.strip())
        has_tool = isinstance(st.tool_call, dict) and bool(str(st.tool_call.get("tool") or "").strip())
        if not has_action and not has_tool:
            issues.append(f"steps[{pos}].action: must be non-empty when tool_call is absent")
        if not isinstance(st.sub_actions, list) or any(not isinstance(item, str) for item in st.sub_actions):
            issues.append(f"steps[{pos}].sub_actions: must be a list of strings")
        if not isinstance(st.sub_assertions, list) or any(not isinstance(item, str) for item in st.sub_assertions):
            issues.append(f"steps[{pos}].sub_assertions: must be a list of strings")
        if not isinstance(st.sub_assertion_anchors, list) or any(
            isinstance(a, bool) or not isinstance(a, int) or a < 0 for a in st.sub_assertion_anchors
        ):
            issues.append(f"steps[{pos}].sub_assertion_anchors: must be a list of non-negative integers")
    for pos, tool in enumerate(plan.setup_tools):
        if not isinstance(tool, dict) or not str(tool.get("tool") or "").strip():
            issues.append(f"setup_tools[{pos}].tool: must be a non-empty string")
    return issues


def plan_hint(_text: str = "", _plan: SplitPlan | None = None, *, recovery: bool = False) -> str:
    """No-op compatibility shim retained after removing hardcoded keyword/currency gates."""
    del recovery
    return ""


__all__ = ["plan_hint", "validate_plan_structure"]
