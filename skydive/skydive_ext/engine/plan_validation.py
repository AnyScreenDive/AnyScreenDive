"""Check that explicit operands and conditional actions survive planning."""

from __future__ import annotations

import json
import re
from collections import Counter
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .splitter import SplitPlan, SplitStep

_INTERACTION = r"(?:点击|轻触|双击|右击|长按|输入|填写|清空|清除|选择|选中|切换|取消勾选|勾选|展开|收起|打开|关闭|返回|后退|前进|刷新|重置|滚动|滑动|拖拽|拖动|按)"
_TOOL_LEADIN = r"(?:使用|调用)\s*(?:`?app_tool`?[\s.:]+)?`?[a-z][a-z0-9_]*`?(?:\s*\([^()]*\))?\s*"
_TOOL_LEADIN_STRIP = re.compile(r"(?:使用|调用)\s*(?:`?app_tool`?[\s.:]+)?`?[a-z][a-z0-9_]*`?\s*")
_TRAILING_SUFFIX = re.compile(r"(?:完成验证|完成校验|完成操作|完成确认|进行验证|进行校验)(?=[）)]?$)")
_LEADING_VERB = re.compile(_INTERACTION)
_DIGITS = re.compile(r"\d+(?:\.\d+)?")
_QUOTED_TARGET = re.compile(r"[「『“\"]([^「」『』“”\"]+)[」』”\"]")
_GUARDED_ACTION_RE = re.compile(
    r"(?:(?:确认|核对|检查|确保)\s*或\s*|(?:(?:确认|核对|检查|确保)[^，,；;。\n（）()]*[（(])?(?:若|如果|如(?=未|有|无|出现|弹出))[^，,；;。\n（）()]*?(?:[，,]\s*则?|则)\s*|否则[，,]?\s*)"
    + r"(?:" + _TOOL_LEADIN + r"|" + _INTERACTION + r")"
    + r"[^，,；;。\n（）()]*?(?=并(?:确认|验证|检查|核对|确保)|[，,；;。\n（）()]|$)"
)
_NUMERIC_INPUT = re.compile(
    r"(?:输入(?!框)|填写|键入|填入)(?:(?!确认|验证|检查|核对|显示)[^\d，,；;。\n]){0,16}?(?P<value>\d+\.\d+|\d+(?=\s*元))(?!\d|\.\d)"
)


def _guarded_actions(text: str) -> list[str]:
    out: list[str] = []
    for m in _GUARDED_ACTION_RE.finditer(text):
        g, c = m.group(), text[m.end() : m.end() + 1]
        unclosed = (c == "）" and g.count("（") > g.count("）")) or (c == ")" and g.count("(") > g.count(")"))
        out.append(g + c if unclosed else g)
    return out


def _step_actions(st: SplitStep) -> list[str]:
    return [a.strip() for a in st.sub_actions if a.strip()] or ([act] if (act := st.action.strip()) else [])


def _missing_input_values(text: str, plan: SplitPlan) -> list[str]:
    req = Counter(_NUMERIC_INPUT.findall(text))
    for st in plan.steps:
        for act in _step_actions(st):
            req.subtract(_NUMERIC_INPUT.findall(act))
    return list(req.elements())


def _norm_guard(clause: str) -> tuple[str, str, str]:
    s = re.sub(r"\s+", "", _TOOL_LEADIN_STRIP.sub("", clause))
    s = re.sub(r"[，,]则?|(?<!否)则", "，", s)
    s = re.sub(r"(^|[（(])(?:如果|若|如)", r"\1若", s)
    s = _TRAILING_SUFFIX.sub("", s)
    cond, act = s.split("，", 1) if "，" in s else ("", s)
    return s, cond, act


def _guard_matches(req: tuple[str, str, str], cand: tuple[str, str, str]) -> bool:
    rk, r_cond, r_act = req
    ck, c_cond, c_act = cand
    if rk == ck:
        return True
    if not r_cond or r_cond != c_cond:
        return False
    r_digits, c_digits = _DIGITS.findall(r_act), _DIGITS.findall(c_act)
    if r_digits and (Counter(r_digits) - Counter(c_digits)):
        return False
    r_targets, c_targets = _QUOTED_TARGET.findall(r_act), _QUOTED_TARGET.findall(c_act)
    if r_targets and (c_targets != r_targets if c_targets else not all(t in c_act for t in r_targets)):
        return False
    if r_act in c_act or (c_act and c_act in r_act and (r_digits or r_targets)):
        return True
    if r_digits:
        rv, cv = _LEADING_VERB.match(r_act), _LEADING_VERB.match(c_act)
        if not cv or (rv and rv.group() == cv.group()):
            return True
    return False


def _missing_guarded_actions(text: str, plan: SplitPlan) -> list[str]:
    avail = [_norm_guard(c) for st in plan.steps for a in _step_actions(st) for c in _guarded_actions(a)]
    reqs = [(raw, _norm_guard(raw)) for raw in _guarded_actions(text)]
    unmatched: list[tuple[str, tuple[str, str, str]]] = []
    for raw, req in reqs:
        if (idx := next((i for i, cand in enumerate(avail) if cand[0] == req[0]), None)) is not None:
            avail.pop(idx)
        else:
            unmatched.append((raw, req))
    missing: list[str] = []
    for raw, req in unmatched:
        if (idx := next((i for i, cand in enumerate(avail) if _guard_matches(req, cand)), None)) is not None:
            avail.pop(idx)
        else:
            missing.append(raw)
    return missing


def plan_hint(text: str, plan: SplitPlan | None = None, *, recovery: bool = False) -> str:
    guards = _guarded_actions(text) if plan is None else _missing_guarded_actions(text, plan)
    values = _NUMERIC_INPUT.findall(text) if plan is None else _missing_input_values(text, plan)
    if not guards and not values:
        return ""
    return "".join((
        "\n请重新拆步，补回遗漏的操作参数。" if plan is not None else "",
        (("\n遗漏的条件操作：" if plan is not None else "\n原文条件操作：") + json.dumps(guards, ensure_ascii=False)) if guards else "",
        ("\n原文数字输入参数：" + json.dumps(values, ensure_ascii=False)) if values else "",
        "在对应 sub_actions 或单步 action 中保留原始条件、操作目标和完整输入值。",
        "仅保留尚未执行的操作，不要重做已完成的操作。" if recovery else "",
    ))
