"""Model-first Action/Assert Intent Splitter with strict format validation & self-repair."""

from __future__ import annotations

import contextlib
import hashlib
import inspect
import json
import os
import re
import sys
import tempfile
import time
from collections.abc import Awaitable, Callable, Mapping, Sequence
from pathlib import Path
from typing import Any

import httpx
from pydantic import BaseModel, Field, ValidationError, field_validator

from skydive_ext.tools.protocol import ToolSpec

from . import _url_tools
from . import structured_llm as _sllm
from .credentials import resolve_llm_credentials
from .plan_validation import _missing_guarded_actions, _missing_input_values, plan_hint

DEFAULT_SPLIT_CACHE_DIR = Path(tempfile.gettempdir()) / "anyscreendive-skydive-cache"
DEFAULT_MAX_REPAIR_ROUNDS = _sllm.DEFAULT_BATCH_MAX_REPAIR_ROUNDS

_MULTI_STEP_MARKER_RE = re.compile(r"(?:^|\n)\s*(?:\d+\s*[.、)）]|step\s*\d+)", re.IGNORECASE)
_PROD_ENV_TOKENS = frozenset({"prod", "product", "production", "online", "线上", "生产", "线上环境", "生产环境"})
_PROD_PHRASE_TOKENS = _PROD_ENV_TOKENS | frozenset({"环境", "正式", "主线"})
_GUI_ACTION_TOOL_NAMES = frozenset({
    "press_back", "back", "press_home", "home", "press_enter", "enter", "click", "tap", "double_click",
    "long_press", "swipe", "scroll", "drag", "type", "input_text", "clear_text", "wait", "sleep",
    "done", "noop", "unreachable", "fail",
})

_PLAN_JSON_SCHEMA = (
    '{\n  "meta": {"phone": "", "password": "", "code": "", "payment_password": "", "accounts": [], '
    '"swimlane": "", "env": "", "domain": "", "urls": {}},\n'
    '  "setup_tools": [{"tool": "<plugin setup tool name>", "args": {}}],\n'
    '  "superseded_stages": [],\n'
    '  "steps": [{"index": 1, "action": "纯操作指令+最小视觉停止锚点（不含断言校验）", '
    '"assert_spec": "纯视觉断言验收标准（无断言留空）", "conditional": false, '
    '"depends_on_prior_stage": false, "tool_call": null}]\n}'
)

SPLITTER_SYSTEM_PROMPT = f"""你是跨端 UI 测试用例「动作/断言分离器」。请把自然语言测试用例拆解为严格 JSON：
{_PLAN_JSON_SCHEMA}
规则：
1. 若某步包含 DeepLink / URL（如 https://... 或 custom://...），将其存入 meta.urls（键名为 URL1、URL2...），并在该步设置 tool_call 指向当前插件声明的 URL 导航工具（参数传入 URL 占位符，如 URL1；见插件上下文）。仅当某步的 assert_spec 需要跨阶段比对前序页面出现的数值/单号/状态时，才将 `depends_on_prior_stage` 设为 `true`（其余独立视觉核验步骤保持 `false`）。
2. 仅使用当前设备插件明确声明的 `setup_tools`；若未声明任何前置工具，`setup_tools` 必须为空数组 `[]`。
3. 普通 UI 交互步骤保持 `tool_call` 为 `null`（仅当某步明确调用已注册工具或打开 URL 时设置 `tool_call`）。
4. 若原始用例的上下/左右滑动或表格横向滚动步骤明确给出了视觉停止目标或边界（如标题、模块名、底部卡片、最右侧表头列名「…」），**必须**在 action 中原样保留方向、边界与该视觉停止目标，严禁压缩成空泛的「向下滑动浏览」；反之若仅要求有限次数或幅度滑动且未指定底部停止锚点，严禁自行编造无限流中不可达的底部停止条件。
5. 若某步点击/悬停/返回操作本身预期会触发弹窗、半屏、抽屉、提示气泡出现或回到特定上一级页面，必须在 action 中保留最小视觉停止锚点（如「直到提示弹窗/气泡出现」「返回上一页，直到回到「…」页」），避免执行器过早结束或把目标弹层误判为干扰遮挡而主动关闭；仍严禁将具体文案核对、金额比对等断言细节塞入 action。
6. 若某一步引用了用例头部或正文中给出的具体参数值（验证码、手机号、密码、金额、搜索关键词等），**必须**将具体字面值原样展开写入该步的 action，严禁只保留「上述验证码/密码/手机号」等未展开的指代。
7. **严禁编造断言**：仅提取原始用例中**明确写出**的验收/核对要求写入 assert_spec；纯导航、点击、输入、打开页面步骤的 assert_spec **必须**为空字符串 `""`；严禁自行编造「页面正常加载展示」「进入XX页，页面正常展示」等泛化断言。
8. **异步/终态结果停止锚点与观察窗口内聚**：触发页面跳转、异步状态更新或终态结果页时，**必须**在 action / sub_actions 中写入可观察的**视觉完成条件**（脱离骨架屏/加载占位并渲染稳定），同时将具体文案、金额、数值核对保留在 assert_spec。持续等待/观察异步事件及其伴随的弹窗关闭/返回分支**必须**合并在同一观察阶段内，**严禁**拆成尾随无断言（`assert_spec=""`）步骤；`conditional=true` 仅用于排在前置阶段之后的独立条件分支。
9. **语言一致**：`action`、`sub_actions`、`assert_spec` 与 `sub_assertions` 必须与用户输入目标使用**同一种语言**（英文目标用英文，中文目标用中文）。
10. 严格只输出 JSON 对象，禁止 Markdown 代码块或解释文本。所有字符串字段缺失时填 `""`，`sub_actions` 数组内每一项必须是纯字符串。"""

SPLITTER_WEB_ADDENDUM = """

【桌面 Web 浏览器专项规则】
当前目标为桌面 Web 浏览器页面（并非手机 App）：
1. `setup_tools` 仅可输出当前插件显式声明的 setup 工具（严禁输出未声明或移动端工具）；若用例需要打开明确给出的目标 URL 且插件声明了 URL 导航工具，可使用该声明工具。用例开头列出的「前置配置」（视口、Cookie、请求头/泳道、HTTP Mock、初始 URL）已由外部注入，**严禁**拆成 UI 步骤。
2. 悬停查看提示气泡：在 action / sub_actions 中保留「将鼠标悬停在…上，直到提示气泡出现」，不写气泡具体文案。
3. 表格横向/纵向滚动：完整保留方向、滚动到底意图与视觉停止列名。
4. 弹窗/抽屉「打开→核对→关闭」同句步骤：在 `sub_actions` 中拆成相邻两条子动作（先打开直到弹窗出现，再关闭弹窗），并将对应核对分别绑定到各自子动作。
5. 若需核对页面 URL 路径或查询参数，完整保留在 `assert_spec` / `sub_assertions` 中（独立审计员会结合 `current_url` 核验）。"""

SPLITTER_GENERIC_APP_ADDENDUM = """

【通用 App 模式】
当前目标为通用第三方/系统 App（未声明专属前置工具时）：
1. 仅可输出当前设备插件显式注册的 `setup_tools`；若未注册则 `setup_tools` **必须**为空数组 `[]`。
2. 所有步骤使用纯 UI 交互指令（`tool_call` 保持为 `null`，仅当步骤明确给出外部 URL/DeepLink 且插件声明了 URL 导航工具时可使用该声明工具）。"""

SPLITTER_CHUNK_ADDENDUM = """

【长任务语义聚合模式】
优先将同一语义子流程内连续的纯 GUI 操作步骤聚合为 **4~6 个连续子动作的长任务块**：
1. **硬切分边界**：遇到包含 `tool_call` 或独立后置 `conditional=true` 分支的步骤时独立成步，严禁跨越合并；同一持续等待/观察窗口内的伴随条件关闭/返回必须保留在该观察阶段内，严禁拆成尾随无断言清理阶段。
2. **避免 2 步微块与断言过载**：除非被硬边界隔断或整段仅剩 ≤2 步，严禁拆成 2 步微块；单块 `sub_assertions` 控制在 **≤ 6~8 条**。
3. 长任务块字段：`action` 为 8~24 字纯动作摘要（不含校验词）；`sub_actions` 为 1~6 条纯操作指令字符串（末尾写清可观察的视觉完成条件以及异步或结果跳转过渡的稳定等待，展开所有具体字面参数值）；`sub_assertions` **仅列出原始用例中明确写出**的纯视觉断言（推荐对象 `{"text": "...", "after_step": 1}`，纯操作块必须留空数组 `[]` 且 `assert_spec = ""`，严禁为中间导航页面自行编造断言）；`assert_spec` 为 `sub_assertions` 用 `；` 拼接。
4. 单个工具步或 1 步块可省略 `sub_actions` / `sub_assertions`。紧跟操作后的纯等待/纯校验步不要单独写入 `sub_actions`，应将其视觉完成条件并入上一条子动作并将验收并入 `sub_assertions`（首步本身为初始等待/首屏核对时保留极简首步）。
5. **状态切换与离场保护**：会触发异步状态变化或打开待验收新页/弹层的步骤，若紧接关闭/返回等破坏性离场操作，必须将离场拆分到下一阶段或写明等待状态/内容渲染完成后再离场。"""

REPLAN_SYSTEM_PROMPT = f"""你是移动端测试用例「异常诊断重编译规划器」。请根据 [Original User Case]、[Replan Reason] 和 [Execution Context]，输出从当前屏幕恢复并完成原始用例的严格 JSON：
{_PLAN_JSON_SCHEMA}
规则：
1. setup_tools 仅填写缺失或必须补跑且由当前设备插件明确声明的恢复前置工具，不重复已成功的工具；若未声明前置工具，`setup_tools` 必须为空数组 `[]`。
2. steps 仅输出剩余/修正步骤；若重规划从入口/更早步骤重新覆盖执行了之前已跑过的阶段，必须在 `superseded_stages` 中列出所有被替代作废的旧阶段编号；DeepLink 存入 meta.urls 并设 tool_call 指向当前插件声明的 URL 导航工具（参数传入 URL 占位符，如 URL1）；普通 UI 交互的 tool_call 必须为 null。
3. 所有引用的具体参数值必须原样展开写入对应步骤 action；严格分离 action 与 assert_spec，保留最小视觉停止锚点与视觉完成条件（持续观察窗口及伴随关闭/返回合并在同一阶段内，勿拆出尾随无断言清理步）；**严禁编造断言**，纯操作步骤 assert_spec 必须为空字符串 `""`。
4. **语言一致**：`action`、`sub_actions`、`assert_spec` 与 `sub_assertions` 必须与用户输入目标使用**同一种语言**（英文目标用英文，中文目标用中文）。
5. 严格只输出 JSON 对象，禁止 Markdown 代码块或解释文本；字符串缺失填 `""`，`sub_actions` 均为纯字符串。"""


class SplitMeta(BaseModel):
    phone: str = ""
    password: str = ""
    code: str = ""
    payment_password: str = ""
    accounts: list[dict[str, Any]] = Field(default_factory=list)
    swimlane: str = ""
    env: str = ""
    domain: str = ""
    urls: dict[str, str] = Field(default_factory=dict)


class SplitToolCall(BaseModel):
    tool: str
    args: dict[str, Any] = Field(default_factory=dict)


class SplitStep(BaseModel):
    index: int
    action: str
    assert_spec: str = ""
    conditional: bool = False
    depends_on_prior_stage: bool = False
    tool_call: dict[str, Any] | None = None
    sub_actions: list[str] = Field(default_factory=list)
    sub_assertions: list[str] = Field(default_factory=list)
    sub_assertion_anchors: list[int] = Field(default_factory=list)


def _coerce_superseded_stages(raw: Any) -> list[int]:
    """Accept ``int | str`` stage identifiers (e.g. ``1``, ``"1"``, ``"S2"``) and coerce to canonical ints."""
    if raw is None:
        return []
    items = raw if isinstance(raw, list) else [raw]
    out: list[int] = []
    for item in items:
        if item is None or isinstance(item, bool):
            continue
        if isinstance(item, int):
            vals = [item]
        elif isinstance(item, float) and item.is_integer():
            vals = [int(item)]
        else:
            vals = [int(n) for n in re.findall(r"\d+", str(item))]
        for v in vals:
            if v not in out:
                out.append(v)
    return out


class SplitPlan(BaseModel):
    meta: SplitMeta = Field(default_factory=SplitMeta)
    setup_tools: list[dict[str, Any]] = Field(default_factory=list)
    steps: list[SplitStep] = Field(default_factory=list)
    superseded_stages: list[int] = Field(default_factory=list)
    raw_goal: str = ""

    @field_validator("superseded_stages", mode="before")
    @classmethod
    def _normalize_superseded_stages(cls, raw: Any) -> list[int]:
        return _coerce_superseded_stages(raw)


_extract_json = _sllm.extract_json_object
_format_validation_error = _sllm.format_pydantic_error


def make_direct_plan(text: str, *, meta: SplitMeta | None = None) -> SplitPlan:
    if not (cleaned := text.strip()):
        raise ValueError("raw task text cannot be empty")
    return SplitPlan(meta=meta or SplitMeta(), setup_tools=[], steps=[SplitStep(index=1, action=cleaned)], raw_goal=cleaned)


def _is_generic_app_mode(platform: str, package_name: str = "", app_mode: str = "auto") -> bool:
    from skydive_ext.extensions import get_active_extension

    ext_fn = get_active_extension().is_generic_app_mode
    if ext_fn is not None and isinstance(verdict := ext_fn(platform, package_name, app_mode), bool):
        return verdict
    if platform.strip().lower() == "web":
        return False
    if (app_mode or "auto").strip().lower() == "generic":
        return True
    del package_name
    return True


def _format_spec_params(spec: ToolSpec) -> str:
    if not spec.params:
        return ""
    try:
        blob = json.dumps(spec.params, sort_keys=True, ensure_ascii=False)
    except (TypeError, ValueError):
        blob = str(spec.params)
    return f" params={blob[:1200]}" if blob else ""


def _format_url_tool_context(
    *, setup_tools: Sequence[ToolSpec] = (), declared_tools: Sequence[ToolSpec] = ()
) -> str:
    specs = [*setup_tools, *declared_tools]
    target = _url_tools.resolve_target_url_tool_spec(specs)
    if target is None:
        return ""
    name, arg_name = target
    norm = _url_tools.normalize_tool_name(name)
    spec = next((s for s in specs if _url_tools.normalize_tool_name(s.name) == norm), None)
    bind_note = (
        f"参数 `{arg_name}` 绑定 `target_url`"
        if spec is not None and "target_url" in (spec.meta_arg_bindings or {}).values()
        else f"参数 `{arg_name}` 接收目标 URL"
    )
    setup_ok = any(_url_tools.normalize_tool_name(s.name) == norm and s.is_setup_tool for s in setup_tools)
    usage = "可用于 setup_tools 与步骤 tool_call" if setup_ok else "仅用于步骤 tool_call"
    return (
        f"\n\n【URL 导航工具】\n- {name}: {bind_note}（{usage}）；"
        "需要打开 URL/DeepLink 时使用该声明工具名与参数键并传入 URL 占位符（如 URL1），不要输出未声明的工具名。"
    )


def _format_plugin_splitter_context(
    *, splitter_hints: Sequence[str] = (), setup_tools: Sequence[ToolSpec] = (),
    declared_tools: Sequence[ToolSpec] = (),
) -> str:
    parts: list[str] = []
    hints = sorted({str(h).strip() for h in splitter_hints if str(h).strip()})
    if hints:
        parts.append("\n\n【插件拆分提示】\n" + "\n".join(f"- {h}" for h in hints))
    if setup_tools:
        lines = []
        for spec in sorted(setup_tools, key=lambda s: s.name):
            bind_txt = f" bindings={json.dumps(spec.meta_arg_bindings, sort_keys=True, ensure_ascii=False)}" if spec.meta_arg_bindings else ""
            params_txt = _format_spec_params(spec)
            lines.append(f"- {spec.name}: {spec.description.strip()}{bind_txt}{params_txt}")
        parts.append("\n\n【插件声明的 setup_tools】\n" + "\n".join(lines))
    if url_ctx := _format_url_tool_context(setup_tools=setup_tools, declared_tools=declared_tools):
        parts.append(url_ctx)
    return "".join(parts)


def _build_splitter_system_prompt(
    *, base_prompt: str, chunk_steps: bool = False, platform: str = "", package_name: str = "", app_mode: str = "auto",
    splitter_hints: Sequence[str] = (), setup_tools: Sequence[ToolSpec] = (), declared_tools: Sequence[ToolSpec] = (),
) -> str:
    from skydive_ext.extensions import get_active_extension

    ext = get_active_extension()
    generic_addendum = ext.generic_app_addendum if ext.generic_app_addendum is not None else SPLITTER_GENERIC_APP_ADDENDUM
    if platform.strip().lower() == "web":
        sys_p = f"{base_prompt}{SPLITTER_WEB_ADDENDUM}"
    elif _is_generic_app_mode(platform, package_name, app_mode):
        sys_p = f"{base_prompt}{generic_addendum}"
    else:
        sys_p = base_prompt
    if chunk_steps:
        sys_p = f"{sys_p}{SPLITTER_CHUNK_ADDENDUM}"
    return f"{sys_p}{_format_plugin_splitter_context(splitter_hints=splitter_hints, setup_tools=setup_tools, declared_tools=declared_tools)}"


def _normalized_cache_urls(urls: Mapping[str, str] | None) -> dict[str, str]:
    out: dict[str, str] = {}
    for raw_key, raw_val in (urls or {}).items():
        key, val = str(raw_key or "").strip(), str(raw_val or "").strip()
        if key and val:
            out[key] = val
    return dict(sorted(out.items()))


def compute_split_cache_key(
    content: str,
    model: str,
    *,
    system_prompt: str = SPLITTER_SYSTEM_PROMPT,
    thinking_level: str = "",
    splitter_hints: Sequence[str] = (),
    setup_tools: Sequence[ToolSpec] = (),
    default_meta: SplitMeta | None = None,
    urls: Mapping[str, str] | None = None,
    domain: str = "",
) -> str:
    """Compute a deterministic cache key folding plugin hints, setup tools, and request URLs order-independently."""
    norm_hints = sorted({str(h).strip() for h in splitter_hints if str(h).strip()})
    norm_tools = sorted(
        (
            {
                "name": s.name,
                "description": s.description,
                "bindings": dict(sorted(s.meta_arg_bindings.items())),
                "params": s.params,
            }
            for s in setup_tools
        ),
        key=lambda item: item["name"],
    )
    plugin_blob = json.dumps({"hints": norm_hints, "setup_tools": norm_tools}, sort_keys=True, ensure_ascii=False)
    meta_urls = _normalized_cache_urls(default_meta.urls if default_meta is not None else None)
    if urls:
        meta_urls = {**meta_urls, **_normalized_cache_urls(urls)}
    meta_blob = json.dumps(
        {
            "urls": meta_urls,
            "domain": str(domain or (default_meta.domain if default_meta is not None else "")).strip(),
        },
        sort_keys=True,
        ensure_ascii=False,
    )
    tpart = f"\nthinking={thinking_level}" if thinking_level else ""
    return hashlib.sha256(f"{model}\n{system_prompt}{tpart}\n{plugin_blob}\n{meta_blob}\n{content}".encode()).hexdigest()[:24]


def bind_setup_tool_args(spec: ToolSpec, raw_args: dict[str, Any], meta: SplitMeta) -> dict[str, Any]:
    """Bind declared plugin ``meta_arg_bindings`` and resolve ``meta.urls`` placeholders without overwriting explicit values."""
    out = dict(raw_args)
    for arg_name, meta_key in spec.meta_arg_bindings.items():
        cur = out.get(arg_name)
        if meta_key == "target_url":
            if isinstance(cur, str) and cur in meta.urls:
                out[arg_name] = meta.urls[cur]
            elif not cur:
                url = meta.urls.get("URL1") or next(iter(meta.urls.values()), "")
                if url:
                    out[arg_name] = url
        elif not cur and (val := getattr(meta, meta_key, None)):
            out[arg_name] = val
    return out


def _cache_path(
    cache_dir: Path, content: str, model: str, *, system_prompt: str = SPLITTER_SYSTEM_PROMPT, thinking_level: str = "",
    splitter_hints: Sequence[str] = (), setup_tools: Sequence[ToolSpec] = (), default_meta: SplitMeta | None = None,
) -> Path:
    digest = compute_split_cache_key(
        content, model, system_prompt=system_prompt, thinking_level=thinking_level,
        splitter_hints=splitter_hints, setup_tools=setup_tools, default_meta=default_meta,
    )
    return cache_dir / f"{digest}.json"


def _is_prod_label(value: str) -> bool:
    cleaned = re.sub(r"[\s_\-()（）]+", " ", str(value or "").strip().lower()).strip()
    tokens = cleaned.split()
    return bool(cleaned) and (
        cleaned in _PROD_ENV_TOKENS or (any(t in _PROD_ENV_TOKENS for t in tokens) and all(t in _PROD_PHRASE_TOKENS for t in tokens))
    )


def _parse_raw_sub_assertions(raw_items: Any, raw_anchors: Any = None, *, step_idx: int = 0) -> tuple[list[str], list[int]]:
    if raw_items is None:
        return [], []
    if not isinstance(raw_items, list):
        raise ValueError(f"steps[{step_idx}].sub_assertions must be a list (got {type(raw_items).__name__}: {raw_items!r})")
    exp_anc: list[int] = []
    if raw_anchors is not None:
        if not isinstance(raw_anchors, list):
            raise ValueError(f"steps[{step_idx}].sub_assertion_anchors must be a list of integers (got {type(raw_anchors).__name__})")
        for i, a in enumerate(raw_anchors):
            if isinstance(a, bool) or not isinstance(a, int):
                raise ValueError(f"steps[{step_idx}].sub_assertion_anchors[{i}] must be an integer (got {a!r})")
            exp_anc.append(max(0, a))
    texts, anchors = [], []
    for i, item in enumerate(raw_items):
        if isinstance(item, dict):
            raw_txt = next((item[k] for k in ("text", "assertion", "point") if item.get(k) is not None), None)
            if not isinstance(raw_txt, str) or not raw_txt.strip():
                raise ValueError(f"steps[{step_idx}].sub_assertions[{i}] object must contain non-empty string 'text' (got {item!r})")
            raw_step = next((item[k] for k in ("after_step", "step", "sub_action_index") if item.get(k) is not None), None)
            if raw_step is not None and (isinstance(raw_step, bool) or not isinstance(raw_step, int)):
                raise ValueError(f"steps[{step_idx}].sub_assertions[{i}].after_step must be an integer (got {raw_step!r})")
            texts.append(raw_txt.strip())
            anchors.append(max(0, raw_step) if raw_step is not None else (exp_anc[i] if i < len(exp_anc) else 0))
        elif isinstance(item, str):
            if txt := item.strip():
                texts.append(txt)
                anchors.append(exp_anc[i] if i < len(exp_anc) else 0)
        else:
            raise ValueError(f"steps[{step_idx}].sub_assertions[{i}] must be a string or {{text, after_step}} object (got {item!r})")
    return texts, anchors


def _normalize_plan(
    raw_obj: dict[str, Any], defaults: SplitMeta | None, *, raw_goal: str = "",
    platform: str = "", package_name: str = "", app_mode: str = "auto",
    allowed_setup_tools: frozenset[str] | None = None,
    declared_tools: frozenset[str] | None = None,
    setup_tool_specs: Sequence[ToolSpec] = (),
    declared_tool_specs: Sequence[ToolSpec] = (),
    post_normalize_plan: Callable[[SplitPlan], SplitPlan] | None = None,
    override_default_urls: bool = True,
) -> SplitPlan:
    prep = dict(raw_obj)
    if isinstance(raw_steps := prep.get("steps"), list):
        norm_raw_steps = []
        for idx, st in enumerate(raw_steps):
            if isinstance(st, dict) and "sub_assertions" in st:
                t, a = _parse_raw_sub_assertions(st.get("sub_assertions"), st.get("sub_assertion_anchors"), step_idx=idx)
                norm_raw_steps.append({**st, "sub_assertions": t, "sub_assertion_anchors": a if any(x > 0 for x in a) else []})
            else:
                norm_raw_steps.append(st)
        prep["steps"] = norm_raw_steps
    try:
        plan = SplitPlan.model_validate(prep)
    except ValidationError as exc:
        raise ValueError(_format_validation_error(exc)) from None

    plan.raw_goal = raw_goal.strip() or plan.raw_goal.strip()
    if defaults is not None:
        for attr in ("phone", "password", "code", "payment_password", "swimlane", "env", "domain"):
            if not getattr(plan.meta, attr) and (dv := getattr(defaults, attr)):
                setattr(plan.meta, attr, dv)
        if default_urls := _normalized_cache_urls(defaults.urls):
            plan.meta.urls = (
                {**plan.meta.urls, **default_urls} if override_default_urls else {**default_urls, **plan.meta.urls}
            )
    if _is_prod_label(plan.meta.env):
        plan.meta.env = "prod"
    if plan.meta.env == "prod" and _is_prod_label(plan.meta.swimlane):
        plan.meta.swimlane = ""
    elif not plan.meta.env and _is_prod_label(plan.meta.swimlane):
        plan.meta.env, plan.meta.swimlane = "prod", ""

    all_specs = [*setup_tool_specs, *declared_tool_specs]
    norm_specs: dict[str, ToolSpec] = {}
    for spec in all_specs:
        if (sn := _url_tools.normalize_tool_name(spec.name)) and sn not in norm_specs:
            norm_specs[sn] = spec
    declared_url_target = _url_tools.resolve_target_url_tool_spec(all_specs)
    if declared_url_target is None:
        cand_names = (declared_tools if declared_tools is not None else allowed_setup_tools) or frozenset()
        for cand in ("open_url", "navigate"):
            if cand in cand_names:
                declared_url_target = (cand, "url")
                break
    allowed_specs = [
        s for s in all_specs
        if allowed_setup_tools is None or _url_tools.normalize_tool_name(s.name) in allowed_setup_tools
    ]
    url_setup_target = _url_tools.resolve_target_url_tool_spec(allowed_specs) if allowed_specs else None
    if url_setup_target is None and allowed_setup_tools is not None:
        for cand in ("open_url", "navigate"):
            if cand in allowed_setup_tools:
                url_setup_target = (cand, "url")
                break

    cleaned_setup: list[dict[str, Any]] = []
    for item in plan.setup_tools:
        tname = str(item.get("tool") or "").strip()
        tnorm = _url_tools.normalize_tool_name(tname)
        if not tname:
            continue
        item_spec = norm_specs.get(tnorm)
        if allowed_setup_tools is not None and tnorm in allowed_setup_tools:
            cleaned_setup.append({**item, "tool": item_spec.name} if (item_spec is not None and item_spec.name != tname) else item)
            continue
        if url_setup_target is not None and tnorm in _url_tools.URL_TOOL_ALIASES:
            target_name, target_arg = url_setup_target
            raw_args = item.get("args") if isinstance(item.get("args"), dict) else {}
            new_args = dict(raw_args)
            if target_arg != "url" and "url" in new_args and target_arg not in new_args:
                new_args[target_arg] = new_args.pop("url")
            cleaned_setup.append({**item, "tool": target_name, "args": new_args})
            continue
        if allowed_setup_tools is not None:
            continue
        cleaned_setup.append({**item, "tool": item_spec.name} if (item_spec is not None and item_spec.name != tname) else item)
    plan.setup_tools = cleaned_setup

    eff_declared = declared_tools if declared_tools is not None else allowed_setup_tools
    fixed_steps: list[SplitStep] = []
    for i, st in enumerate(plan.steps, start=1):
        sub_acts = [x.strip() for x in st.sub_actions if x.strip()]
        sub_asserts = [x.strip() for x in st.sub_assertions if x.strip()]
        norm_anc = (
            [max(0, min(max(1, len(sub_acts)) if sub_acts else 1, a)) for a in st.sub_assertion_anchors]
            if (sub_asserts and len(st.sub_assertion_anchors) == len(sub_asserts) and any(a > 0 for a in st.sub_assertion_anchors))
            else []
        )
        norm_tc = st.tool_call if isinstance(st.tool_call, dict) else None
        if norm_tc is not None:
            tc_name = _url_tools.normalize_tool_name(norm_tc.get("tool"))
            is_declared = eff_declared is not None and tc_name in eff_declared
            if not tc_name or (not is_declared and tc_name in _GUI_ACTION_TOOL_NAMES):
                norm_tc = None
            elif declared_url_target is not None:
                target_name, target_arg = declared_url_target
                target_norm = _url_tools.normalize_tool_name(target_name)
                if tc_name in _url_tools.URL_TOOL_ALIASES or tc_name == target_norm:
                    raw_args = norm_tc.get("args") if isinstance(norm_tc.get("args"), dict) else {}
                    new_args = dict(raw_args)
                    if target_arg != "url" and "url" in new_args and target_arg not in new_args:
                        new_args[target_arg] = new_args.pop("url")
                    norm_tc = {**norm_tc, "tool": target_name, "args": new_args}
        if not (action_clean := st.action.strip()) and not norm_tc:
            raise ValueError(f"Schema validation failed:\n- steps[{i - 1}].action: must be a non-empty string")
        fixed_steps.append(SplitStep(
            index=i, action=action_clean, assert_spec=st.assert_spec.strip() or "；".join(sub_asserts),
            conditional=bool(st.conditional), depends_on_prior_stage=bool(st.depends_on_prior_stage),
            tool_call=norm_tc, sub_actions=sub_acts, sub_assertions=sub_asserts, sub_assertion_anchors=norm_anc,
        ))
    plan.steps = fixed_steps
    if not plan.steps and not plan.setup_tools:
        raise ValueError("Schema validation failed:\n- steps: must contain at least one step when setup_tools is empty")
    from skydive_ext.extensions import get_active_extension, invoke_flexible

    ext_norm = get_active_extension().plan_normalizer
    if ext_norm is not None:
        plan = invoke_flexible(
            ext_norm,
            plan,
            raw_goal=raw_goal,
            platform=platform,
            package_name=package_name,
            app_mode=app_mode,
            defaults=defaults,
        )
    if post_normalize_plan is not None:
        plan = post_normalize_plan(plan)
    return plan


def _format_meta_hint(default_meta: SplitMeta | None) -> str:
    if default_meta is None:
        return ""
    hint = {k: v for k, v in default_meta.model_dump().items() if v and k not in ("password", "payment_password", "code")}
    return f"\n\nKnown metadata:\n{json.dumps(hint, ensure_ascii=False)}" if hint else ""


def _compact_split_error(error: str, max_len: int = 96) -> str:
    cleaned = " ".join((error or "").replace("\r", "\n").splitlines()).strip()
    if cleaned.startswith("Schema validation failed:"):
        rest = cleaned[len("Schema validation failed:") :].strip().lstrip("- ").strip()
        cleaned = f"格式校验未通过：{rest}" if rest else "格式校验未通过"
    elif cleaned.startswith("JSON syntax error"):
        cleaned = f"JSON 语法错误：{cleaned[len('JSON syntax error') :].lstrip(' :')}"
    elif cleaned.startswith("Empty response"):
        cleaned = "模型返回为空，正在重试"
    return cleaned if len(cleaned) <= max_len else cleaned[: max_len - 1].rstrip() + "…"


async def _emit_split_progress(
    on_progress: Callable[[dict[str, Any]], Awaitable[None] | None] | None, payload: dict[str, Any]
) -> None:
    if on_progress is None:
        return
    with contextlib.suppress(Exception):
        if inspect.isawaitable(res := on_progress(payload)):
            await res


async def _call_splitter_with_repair(
    *, sys_prompt: str, user_content: str, raw_goal: str, default_meta: SplitMeta | None,
    platform: str, resolved_base: str, resolved_key: str, resolved_model: str, dialect: str, slot_id: int | None,
    initial_reasoning: str, initial_max_tokens: int, client: httpx.AsyncClient | None, timeout_s: float,
    max_repair_rounds: int, error_prefix: str, package_name: str = "", app_mode: str = "auto",
    stateful_kv: bool = False, allowed_setup_tools: frozenset[str] | None = None,
    declared_tools: frozenset[str] | None = None, provider: str = "",
    setup_tool_specs: Sequence[ToolSpec] = (), declared_tool_specs: Sequence[ToolSpec] = (),
    post_normalize_plan: Callable[[SplitPlan], SplitPlan] | None = None,
    on_progress: Callable[[dict[str, Any]], Awaitable[None] | None] | None = None,
    on_prompt: Callable[[str, str], None] | None = None,
    wall_timeout_s: float | None = None, deadline_monotonic: float | None = None,
) -> SplitPlan:
    is_replan = error_prefix.strip().lower() == "replan"
    mode, verb, short_model = ("replan" if is_replan else "split"), ("重新规划" if is_replan else "拆解任务"), (resolved_model or "LLM").strip()
    if on_prompt is not None:
        prefix = "replan" if is_replan else "splitter"
        with contextlib.suppress(Exception):
            on_prompt(f"{prefix}_system", sys_prompt)
            on_prompt(f"{prefix}_user", user_content)

    async def _on_attempt(ev: _sllm.StructuredAttemptEvent) -> None:
        if ev.stage == "succeeded":
            return
        eff = (ev.reasoning_effort or "").strip().lower()
        if ev.stage == "attempt_start" and ev.repair_round == 0:
            msg = f"正在调用 {short_model} {verb}{f' · {eff} 思考' if eff and eff not in ('none', 'off') else ''}…"
            detail = f"首轮{verb}（上限 {ev.max_tokens} tokens）"
        elif ev.stage == "attempt_start":
            msg, detail = f"第 {ev.repair_round}/{ev.max_repair_rounds} 次格式自修复（{eff or 'low'} 思考）…", _compact_split_error(ev.error)
        elif ev.stage == "repair_retry":
            msg, detail = f"校验未通过，准备第 {ev.repair_round}/{ev.max_repair_rounds} 次自修复（{eff or 'low'} 思考）…", _compact_split_error(ev.error)
        else:
            msg, detail = f"{verb}失败（已自修复 {ev.max_repair_rounds} 次）", _compact_split_error(ev.error)
        await _emit_split_progress(on_progress, {
            "kind": ev.stage, "mode": mode, "attempt": ev.attempt, "total_attempts": ev.total_attempts,
            "repair_round": ev.repair_round, "max_repair_rounds": ev.max_repair_rounds, "reasoning_effort": eff,
            "max_tokens": ev.max_tokens, "model": short_model, "elapsed_ms": round(ev.elapsed_ms, 1), "message": msg, "detail": detail,
            **({"error": _compact_split_error(ev.error, max_len=240)} if ev.error else {}),
        })

    result = await _sllm.call_structured_json_with_repair(
        base_messages=[{"role": "system", "content": sys_prompt}, {"role": "user", "content": user_content}],
        validator=lambda obj: _normalize_plan(
            obj, default_meta, raw_goal=raw_goal, platform=platform,
            package_name=package_name, app_mode=app_mode, allowed_setup_tools=allowed_setup_tools,
            declared_tools=declared_tools, setup_tool_specs=setup_tool_specs, declared_tool_specs=declared_tool_specs,
            post_normalize_plan=post_normalize_plan, override_default_urls=not is_replan,
        ),
        base_url=resolved_base, api_key=resolved_key, model=resolved_model, dialect=dialect, slot_id=slot_id,
        initial_reasoning=initial_reasoning, initial_max_tokens=initial_max_tokens, stateful_kv=stateful_kv,
        max_repair_rounds=max_repair_rounds,
        client=client, timeout_s=timeout_s, error_prefix=error_prefix,
        provider=provider, wall_timeout_s=wall_timeout_s, deadline_monotonic=deadline_monotonic,
        english_feedback=bool(raw_goal and not any("\u4e00" <= ch <= "\u9fff" for ch in raw_goal)),
        extra_repair_hint=(
            'Ensure all string fields are non-null (use "" when absent) and every item in `sub_actions` is a non-empty string.'
            if (raw_goal and not any("\u4e00" <= ch <= "\u9fff" for ch in raw_goal))
            else '确保所有字符串字段非 null（缺失填 ""），`sub_actions` 数组内每项均为非空纯字符串。'
        ),
        on_attempt=_on_attempt if on_progress is not None else None,
    )
    n, rounds = len(result.value.steps), max(0, int(max_repair_rounds))
    repair_note = f"，经 {result.attempts - 1} 次自修复" if result.attempts > 1 else ""
    await _emit_split_progress(on_progress, {
        "kind": "succeeded", "mode": mode, "attempt": result.attempts, "total_attempts": 1 + rounds,
        "repair_round": max(0, result.attempts - 1), "max_repair_rounds": rounds, "reasoning_effort": "",
        "max_tokens": 0, "model": short_model, "stages": n, "elapsed_ms": round(result.elapsed_ms, 1),
        "message": f"{verb}完成（{n} 阶段，{result.elapsed_ms / 1000.0:.1f}s{repair_note}）", "detail": "",
    })
    return result.value


async def split_case_intent(
    raw_goal: str, *, default_meta: SplitMeta | None = None, base_url: str | None = None, api_key: str | None = None,
    model: str | None = None, dialect: str = "", provider: str = "", platform: str = "", package_name: str = "", app_mode: str = "auto",
    slot_id: int | None = None, cache_dir: Path | None = None, use_cache: bool = True,
    client: httpx.AsyncClient | None = None, timeout_s: float = 45.0, chunk_steps: bool = False,
    max_repair_rounds: int = DEFAULT_MAX_REPAIR_ROUNDS, thinking_level: str | None = None,
    stateful_kv: bool = False, splitter_hints: Sequence[str] = (), setup_tools: Sequence[ToolSpec] = (),
    declared_tools: Sequence[ToolSpec] = (),
    post_normalize_plan: Callable[[SplitPlan], SplitPlan] | None = None,
    on_progress: Callable[[dict[str, Any]], Awaitable[None] | None] | None = None,
    on_prompt: Callable[[str, str], None] | None = None,
    wall_timeout_s: float | None = None, deadline_monotonic: float | None = None,
) -> SplitPlan:
    t0, text = time.perf_counter(), raw_goal.strip()
    if not text:
        raise ValueError("Cannot split empty case text")
    from skydive_ext.extensions import get_active_extension, invoke_flexible

    ext = get_active_extension()
    rb, rk, rm = resolve_llm_credentials(api_key=api_key, base_url=base_url, model=model, dialect=dialect, provider=provider, require_key=client is None)
    eff_chunk = bool(chunk_steps and not (len(text) < 180 and len(_MULTI_STEP_MARKER_RE.findall(text)) < 2))
    base_sys = (
        (invoke_flexible(ext.splitter_prompt_provider, mode="split", platform=platform, package_name=package_name, app_mode=app_mode) or SPLITTER_SYSTEM_PROMPT)
        if ext.splitter_prompt_provider is not None
        else SPLITTER_SYSTEM_PROMPT
    )
    sys_prompt = _build_splitter_system_prompt(
        base_prompt=base_sys, chunk_steps=eff_chunk, platform=platform,
        package_name=package_name, app_mode=app_mode, splitter_hints=splitter_hints, setup_tools=setup_tools,
        declared_tools=declared_tools,
    )
    allowed = frozenset(s.name.strip().lower().replace("-", "_").replace(" ", "_") for s in setup_tools) if setup_tools else None
    all_decl_specs = (*setup_tools, *declared_tools)
    declared = frozenset(s.name.strip().lower().replace("-", "_").replace(" ", "_") for s in all_decl_specs) if all_decl_specs else None
    exp_think = _sllm.normalize_thinking_level(thinking_level if thinking_level is not None else os.environ.get("SKYDIVE_THINKING_LEVEL"))
    init_reason = exp_think or ("low" if (eff_chunk and len(text) >= 180) else "none")
    init_tokens = _sllm.recommended_max_tokens(6144 if eff_chunk else 4096, init_reason)
    env_cache = os.environ.get("ANYSCREENDIVE_SPLITTER_CACHE_DIR", "").strip()
    default_cdir = ext.default_split_cache_dir or DEFAULT_SPLIT_CACHE_DIR
    cdir, hint = (Path(cache_dir) if cache_dir is not None else (Path(env_cache) if env_cache else default_cdir)), plan_hint(text)
    cpath = _cache_path(
        cdir, text, rm, system_prompt=sys_prompt, thinking_level=exp_think,
        splitter_hints=splitter_hints, setup_tools=setup_tools, default_meta=default_meta,
    )
    if use_cache and cpath.is_file():
        with contextlib.suppress(Exception):
            if isinstance(cached := json.loads(cpath.read_text(encoding="utf-8")), dict):
                plan = _normalize_plan(
                    cached, default_meta, raw_goal=text, platform=platform, package_name=package_name,
                    app_mode=app_mode, allowed_setup_tools=allowed, declared_tools=declared,
                    setup_tool_specs=setup_tools, declared_tool_specs=declared_tools,
                    post_normalize_plan=post_normalize_plan,
                )
                if missing := plan_hint(text, plan):
                    hint = missing
                    raise ValueError("Incomplete cached plan")
                await _emit_split_progress(on_progress, {
                    "kind": "cache_hit", "mode": "split", "attempt": 1, "total_attempts": 1, "repair_round": 0,
                    "max_repair_rounds": max(0, int(max_repair_rounds)), "reasoning_effort": init_reason, "max_tokens": 0,
                    "model": rm, "stages": len(plan.steps), "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 1),
                    "message": f"命中拆分缓存（{len(plan.steps)} 阶段）", "detail": "",
                })
                return plan
    for _ in range(2):
        plan = await _call_splitter_with_repair(
            sys_prompt=sys_prompt, user_content=text + _format_meta_hint(default_meta) + hint, raw_goal=text,
            default_meta=default_meta, platform=platform, package_name=package_name, app_mode=app_mode,
            resolved_base=rb, resolved_key=rk, resolved_model=rm, dialect=dialect, slot_id=slot_id,
            initial_reasoning=init_reason, initial_max_tokens=init_tokens, client=client, timeout_s=timeout_s,
            max_repair_rounds=max_repair_rounds, error_prefix="Splitter", stateful_kv=stateful_kv,
            allowed_setup_tools=allowed, declared_tools=declared, provider=provider, on_progress=on_progress,
            on_prompt=on_prompt, wall_timeout_s=wall_timeout_s, deadline_monotonic=deadline_monotonic,
            setup_tool_specs=setup_tools, declared_tool_specs=declared_tools,
        )
        if not (hint := plan_hint(text, plan)):
            break
    else:
        if not _missing_input_values(text, plan) and plan.steps:
            print(
                f"[splitter] WARNING: proceeding after retry with remaining guarded-action diff: {_missing_guarded_actions(text, plan)}",
                file=sys.stderr,
            )
            return post_normalize_plan(plan) if post_normalize_plan is not None else plan
        raise ValueError("Splitter omitted guarded actions or explicit numeric input values after retry")
    if use_cache:
        with contextlib.suppress(OSError):
            cdir.mkdir(parents=True, exist_ok=True)
            cpath.write_text(plan.model_dump_json(ensure_ascii=False, indent=2), encoding="utf-8")
    return post_normalize_plan(plan) if post_normalize_plan is not None else plan


async def replan_case_intent(
    raw_goal: str, *, replan_reason: str, execution_context: str = "", default_meta: SplitMeta | None = None,
    base_url: str | None = None, api_key: str | None = None, model: str | None = None,
    dialect: str = "", provider: str = "", platform: str = "", package_name: str = "", app_mode: str = "auto", slot_id: int | None = None,
    client: httpx.AsyncClient | None = None, timeout_s: float = 45.0, chunk_steps: bool = False,
    max_repair_rounds: int = DEFAULT_MAX_REPAIR_ROUNDS, thinking_level: str | None = None,
    stateful_kv: bool = False, splitter_hints: Sequence[str] = (), setup_tools: Sequence[ToolSpec] = (),
    declared_tools: Sequence[ToolSpec] = (),
    post_normalize_plan: Callable[[SplitPlan], SplitPlan] | None = None,
    on_progress: Callable[[dict[str, Any]], Awaitable[None] | None] | None = None,
    on_prompt: Callable[[str, str], None] | None = None,
    wall_timeout_s: float | None = None, deadline_monotonic: float | None = None,
) -> SplitPlan:
    if not (text := raw_goal.strip()):
        raise ValueError("Cannot replan empty case text")
    rb, rk, rm = resolve_llm_credentials(api_key=api_key, base_url=base_url, model=model, dialect=dialect, provider=provider, require_key=client is None)
    user_content = (
        f"[Original User Case]\n{text}\n\n[Replan Reason]\n{replan_reason.strip() or 'execution went off-track'}\n\n"
        f"[Execution Context]\n{execution_context.strip() or '(no execution history yet)'}{_format_meta_hint(default_meta)}{plan_hint(text, recovery=True)}"
    )
    allowed = frozenset(s.name.strip().lower().replace("-", "_").replace(" ", "_") for s in setup_tools) if setup_tools else None
    all_decl_specs = (*setup_tools, *declared_tools)
    declared = frozenset(s.name.strip().lower().replace("-", "_").replace(" ", "_") for s in all_decl_specs) if all_decl_specs else None
    from skydive_ext.extensions import get_active_extension, invoke_flexible

    ext = get_active_extension()
    replan_prov = ext.replan_prompt_provider or ext.splitter_prompt_provider
    base_replan = (
        (invoke_flexible(replan_prov, mode="replan", platform=platform, package_name=package_name, app_mode=app_mode) or REPLAN_SYSTEM_PROMPT)
        if replan_prov is not None
        else REPLAN_SYSTEM_PROMPT
    )
    init_reason = _sllm.normalize_thinking_level(thinking_level if thinking_level is not None else os.environ.get("SKYDIVE_THINKING_LEVEL")) or "none"
    return await _call_splitter_with_repair(
        sys_prompt=_build_splitter_system_prompt(
            base_prompt=base_replan, chunk_steps=chunk_steps, platform=platform,
            package_name=package_name, app_mode=app_mode, splitter_hints=splitter_hints, setup_tools=setup_tools,
            declared_tools=declared_tools,
        ),
        user_content=user_content, raw_goal=text, default_meta=default_meta,
        platform=platform, package_name=package_name, app_mode=app_mode, resolved_base=rb, resolved_key=rk, resolved_model=rm,
        dialect=dialect, slot_id=slot_id, initial_reasoning=init_reason,
        initial_max_tokens=_sllm.recommended_max_tokens(6144 if chunk_steps else 4096, init_reason),
        client=client, timeout_s=timeout_s, max_repair_rounds=max_repair_rounds, error_prefix="Replan",
        stateful_kv=stateful_kv, allowed_setup_tools=allowed, declared_tools=declared, provider=provider,
        setup_tool_specs=setup_tools, declared_tool_specs=declared_tools,
        post_normalize_plan=post_normalize_plan, on_progress=on_progress, on_prompt=on_prompt,
        wall_timeout_s=wall_timeout_s, deadline_monotonic=deadline_monotonic,
    )
