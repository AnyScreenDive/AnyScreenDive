"""Model-first Action/Assert Intent Splitter folding plugin splitterHints/setupTools into cache hash."""

from __future__ import annotations

import contextlib
import hashlib
import inspect
import json
import os
import tempfile
import time
from collections.abc import Awaitable, Callable, Sequence
from pathlib import Path
from typing import Any

import httpx
from pydantic import BaseModel, Field

from skydive_ext.tools.protocol import ToolSpec

from . import structured_llm as _sllm
from .credentials import build_llm_headers, resolve_http_proxy, resolve_llm_credentials
from .plan_validation import _missing_input_values, plan_hint

DEFAULT_SPLIT_CACHE_DIR = Path(tempfile.gettempdir()) / "skydive_runs" / ".split_cache_v1"
DEFAULT_MAX_REPAIR_ROUNDS = _sllm.DEFAULT_BATCH_MAX_REPAIR_ROUNDS

_PLAN_JSON_SCHEMA = (
    '{\n'
    '  "meta": {"urls": {}, "extra": {}},\n'
    '  "setup_tools": [{"tool": "tool_name", "args": {}}],\n'
    '  "superseded_stages": [],\n'
    '  "steps": [{"index": 1, "action": "operational instruction only", '
    '"assert_spec": "visual assertion criteria (empty if none)", '
    '"conditional": false, "depends_on_prior_stage": false, "tool_call": null}]\n'
    '}'
)

BASE_SPLITTER_PROMPT = (
    "You split natural-language UI automation cases into operational steps and independent visual assertions. "
    f"Return strict JSON matching:\n{_PLAN_JSON_SCHEMA}\n"
    "Rules:\n"
    "1. Store explicit URLs in meta.urls as URL1, URL2, ... and keep operational actions separate from assert_spec.\n"
    "2. Put prerequisite setup tool calls in setup_tools without duplicating them as GUI steps.\n"
    "3. Set depends_on_prior_stage=true only when assert_spec compares against values observed in earlier stages.\n"
    "4. Preserve exact literal input values and explicit scroll/stop targets verbatim.\n"
)

REPLAN_SYSTEM_PROMPT = (
    "You generate a concise recovery plan from the current UI screen state. "
    f"Return strict JSON matching:\n{_PLAN_JSON_SCHEMA}\n"
    "Emit only remaining unexecuted steps and avoid repeating already-failed strategies."
)


class SplitMeta(BaseModel):
    urls: dict[str, str] = Field(default_factory=dict)
    extra: dict[str, Any] = Field(default_factory=dict)


class SplitToolCall(BaseModel):
    tool: str
    args: dict[str, Any] = Field(default_factory=dict)


class SplitStep(BaseModel):
    index: int
    action: str
    assert_spec: str = ""
    conditional: bool = False
    depends_on_prior_stage: bool = False
    tool_call: SplitToolCall | None = None
    sub_actions: list[str] = Field(default_factory=list)
    sub_assertions: list[str] = Field(default_factory=list)
    sub_assertion_anchors: list[str] = Field(default_factory=list)


class SplitPlan(BaseModel):
    meta: SplitMeta = Field(default_factory=SplitMeta)
    setup_tools: list[SplitToolCall] = Field(default_factory=list)
    superseded_stages: list[int] = Field(default_factory=list)
    steps: list[SplitStep] = Field(default_factory=list)


def _normalize_setup_tools(setup_tools: Sequence[ToolSpec | str | dict[str, Any]] | None) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    for item in setup_tools or ():
        if isinstance(item, ToolSpec):
            normalized.append({
                "name": item.name,
                "description": item.description,
                "metaArgBindings": dict(sorted(item.meta_arg_bindings.items())),
                "readOnly": item.read_only,
                "idempotent": item.idempotent,
            })
        elif isinstance(item, dict):
            name = str(item.get("name") or item.get("tool") or "").strip()
            if name:
                bindings = item.get("metaArgBindings") or item.get("meta_arg_bindings") or {}
                normalized.append({
                    "name": name,
                    "description": str(item.get("description") or "").strip(),
                    "metaArgBindings": dict(sorted(bindings.items())) if isinstance(bindings, dict) else {},
                    "readOnly": bool(item.get("readOnly", item.get("read_only", False))),
                    "idempotent": bool(item.get("idempotent", False)),
                })
        elif isinstance(item, str) and item.strip():
            normalized.append({"name": item.strip(), "description": "", "metaArgBindings": {}})
    normalized.sort(key=lambda x: x["name"])
    return normalized


def _normalize_hints(splitter_hints: Sequence[str] | None) -> list[str]:
    return sorted({str(h).strip() for h in (splitter_hints or ()) if str(h).strip()})


def build_splitter_system_prompt(
    *,
    base_prompt: str = BASE_SPLITTER_PROMPT,
    platform: str = "",
    splitter_hints: Sequence[str] | None = None,
    setup_tools: Sequence[ToolSpec | str | dict[str, Any]] | None = None,
) -> str:
    parts = [base_prompt.strip()]
    if platform.strip():
        parts.append(f"Target platform: {platform.strip().lower()}")
    norm_tools = _normalize_setup_tools(setup_tools)
    if norm_tools:
        tool_lines = []
        for t in norm_tools:
            binds = f" bindings={json.dumps(t['metaArgBindings'], ensure_ascii=False)}" if t.get("metaArgBindings") else ""
            desc = f": {t['description']}" if t.get("description") else ""
            tool_lines.append(f"- {t['name']}{desc}{binds}")
        parts.append("Available setup tools:\n" + "\n".join(tool_lines))
    norm_hints = _normalize_hints(splitter_hints)
    if norm_hints:
        parts.append("Plugin splitter hints:\n" + "\n".join(f"- {h}" for h in norm_hints))
    return "\n\n".join(parts)


def compute_split_cache_key(
    raw_goal: str,
    model: str,
    *,
    system_prompt: str = "",
    thinking_level: str = "",
    splitter_hints: Sequence[str] | None = None,
    setup_tools: Sequence[ToolSpec | str | dict[str, Any]] | None = None,
) -> str:
    """Deterministic SHA-256 cache key folding plugin ``splitterHints`` and ``setupTools``."""
    payload = {
        "goal": raw_goal.strip(),
        "model": model.strip(),
        "thinking_level": thinking_level.strip().lower(),
        "system_prompt": system_prompt,
        "splitter_hints": _normalize_hints(splitter_hints),
        "setup_tools": _normalize_setup_tools(setup_tools),
    }
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:24]


def _cache_path(
    cache_dir: Path,
    raw_goal: str,
    model: str,
    *,
    system_prompt: str = "",
    thinking_level: str = "",
    splitter_hints: Sequence[str] | None = None,
    setup_tools: Sequence[ToolSpec | str | dict[str, Any]] | None = None,
) -> Path:
    key = compute_split_cache_key(
        raw_goal,
        model,
        system_prompt=system_prompt,
        thinking_level=thinking_level,
        splitter_hints=splitter_hints,
        setup_tools=setup_tools,
    )
    return cache_dir / f"{key}.json"


def bind_setup_tool_args(
    tool_spec: ToolSpec,
    explicit_args: dict[str, Any],
    meta: SplitMeta | None,
) -> dict[str, Any]:
    """Bind metadata values declared in ``ToolSpec.meta_arg_bindings`` when omitted by caller."""
    merged = dict(explicit_args or {})
    if meta is None or not tool_spec.meta_arg_bindings:
        return merged
    meta_dict = meta.model_dump()
    extra = meta.extra if isinstance(meta.extra, dict) else {}
    for arg_name, meta_key in tool_spec.meta_arg_bindings.items():
        if merged.get(arg_name):
            continue
        val = meta_dict.get(meta_key) if meta_key in meta_dict else extra.get(meta_key)
        if not val and meta_key == "target_url" and meta.urls:
            val = next(iter(meta.urls.values()), None)
        if val not in (None, ""):
            merged[arg_name] = val
    return merged


def make_direct_plan(
    action_text: str,
    *,
    assert_spec: str = "",
    meta: SplitMeta | None = None,
) -> SplitPlan:
    return SplitPlan(
        meta=meta or SplitMeta(),
        steps=[SplitStep(index=1, action=action_text.strip(), assert_spec=assert_spec.strip())],
    )


def _normalize_plan(obj: dict[str, Any], default_meta: SplitMeta | None) -> SplitPlan:
    plan = _sllm.validate_pydantic_model(SplitPlan, obj)
    if default_meta is not None:
        merged_urls = {**default_meta.urls, **plan.meta.urls}
        merged_extra = {**default_meta.extra, **plan.meta.extra}
        plan = plan.model_copy(update={"meta": SplitMeta(urls=merged_urls, extra=merged_extra)})
    steps = [st.model_copy(update={"index": i}) for i, st in enumerate(plan.steps, start=1)]
    return plan.model_copy(update={"steps": steps})


async def _emit_split_progress(
    on_progress: Callable[[dict[str, Any]], Awaitable[None] | None] | None,
    payload: dict[str, Any],
) -> None:
    if on_progress is None:
        return
    with contextlib.suppress(Exception):
        res = on_progress(payload)
        if inspect.isawaitable(res):
            await res


async def _call_splitter_with_repair(
    *,
    sys_prompt: str,
    user_content: str,
    default_meta: SplitMeta | None,
    resolved_base: str,
    resolved_key: str,
    resolved_model: str,
    dialect: str,
    stateful_kv: bool,
    initial_reasoning: str,
    initial_max_tokens: int,
    client: httpx.AsyncClient | None,
    timeout_s: float,
    max_repair_rounds: int,
    error_prefix: str,
) -> SplitPlan:
    owns_client = client is None
    hc = client or httpx.AsyncClient(
        timeout=httpx.Timeout(timeout_s, connect=10.0),
        trust_env=False,
        proxy=resolve_http_proxy(resolved_base),
    )
    endpoint = f"{resolved_base.rstrip('/')}/chat/completions"

    async def _invoke(msgs: list[dict[str, Any]], attempt: int) -> tuple[str, str, dict[str, Any]]:
        fields = _sllm.build_reasoning_payload_fields(
            base_url=resolved_base,
            model=resolved_model,
            dialect=dialect,
            attempt=attempt,
            initial_reasoning=initial_reasoning,
            initial_max_tokens=initial_max_tokens,
            stateful_kv=stateful_kv,
        )
        content, reasoning, usage, _ = await _sllm.post_chat_completion_with_retry(
            hc,
            endpoint,
            headers_fn=lambda: build_llm_headers(resolved_base, resolved_key, model=resolved_model),
            payload_fn=lambda: {
                "model": resolved_model,
                "messages": msgs,
                "stream": False,
                "temperature": 0.0,
                "response_format": {"type": "json_object"},
                **fields,
            },
            error_prefix=error_prefix,
        )
        return content, reasoning, usage

    try:
        res = await _sllm.run_structured_repair_loop(
            base_messages=[{"role": "system", "content": sys_prompt}, {"role": "user", "content": user_content}],
            invoke=_invoke,
            validator=lambda obj: _normalize_plan(obj, default_meta),
            max_repair_rounds=max_repair_rounds,
            error_prefix=error_prefix,
        )
        return res.value
    finally:
        if owns_client:
            await hc.aclose()


async def split_case_intent(
    raw_goal: str,
    *,
    base_url: str | None = None,
    api_key: str | None = None,
    model: str | None = None,
    dialect: str = "deepseek",
    stateful_kv: bool = False,
    platform: str = "",
    splitter_hints: Sequence[str] | None = None,
    setup_tools: Sequence[ToolSpec | str | dict[str, Any]] | None = None,
    default_meta: SplitMeta | None = None,
    cache_dir: str | Path = DEFAULT_SPLIT_CACHE_DIR,
    use_cache: bool = True,
    client: httpx.AsyncClient | None = None,
    timeout_s: float = 45.0,
    max_repair_rounds: int = DEFAULT_MAX_REPAIR_ROUNDS,
    thinking_level: str | None = None,
    on_progress: Callable[[dict[str, Any]], Awaitable[None] | None] | None = None,
) -> SplitPlan:
    if not (text := raw_goal.strip()):
        raise ValueError("Cannot split empty case text")
    t0 = time.perf_counter()
    rb, rk, rm = resolve_llm_credentials(api_key=api_key, base_url=base_url, model=model, dialect=dialect, require_key=client is None)
    sys_prompt = build_splitter_system_prompt(
        platform=platform,
        splitter_hints=splitter_hints,
        setup_tools=setup_tools,
    )
    exp_think = _sllm.normalize_thinking_level(thinking_level if thinking_level is not None else os.environ.get("SKYDIVE_THINKING_LEVEL"))
    init_reason = exp_think or ("low" if len(text) >= 180 else "none")
    init_tokens = _sllm.recommended_max_tokens(4096, init_reason)
    cdir = Path(cache_dir)
    cpath = _cache_path(
        cdir,
        text,
        rm,
        system_prompt=sys_prompt,
        thinking_level=exp_think,
        splitter_hints=splitter_hints,
        setup_tools=setup_tools,
    )
    if use_cache and cpath.is_file():
        with contextlib.suppress(Exception):
            cached = json.loads(cpath.read_text(encoding="utf-8"))
            if isinstance(cached, dict):
                plan = _normalize_plan(cached, default_meta)
                if not _missing_input_values(text, plan):
                    await _emit_split_progress(on_progress, {
                        "kind": "cache_hit",
                        "stages": len(plan.steps),
                        "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 1),
                    })
                    return plan
    meta_hint = f"\n\n[Metadata]\n{default_meta.model_dump_json()}" if default_meta is not None else ""
    hint = plan_hint(text)
    plan = await _call_splitter_with_repair(
        sys_prompt=sys_prompt,
        user_content=text + meta_hint + hint,
        default_meta=default_meta,
        resolved_base=rb,
        resolved_key=rk,
        resolved_model=rm,
        dialect=dialect,
        stateful_kv=stateful_kv,
        initial_reasoning=init_reason,
        initial_max_tokens=init_tokens,
        client=client,
        timeout_s=timeout_s,
        max_repair_rounds=max_repair_rounds,
        error_prefix="Splitter",
    )
    if use_cache:
        with contextlib.suppress(OSError):
            cdir.mkdir(parents=True, exist_ok=True)
            cpath.write_text(plan.model_dump_json(ensure_ascii=False, indent=2), encoding="utf-8")
    return plan


async def replan_case_intent(
    raw_goal: str,
    *,
    replan_reason: str,
    execution_context: str = "",
    default_meta: SplitMeta | None = None,
    base_url: str | None = None,
    api_key: str | None = None,
    model: str | None = None,
    dialect: str = "deepseek",
    stateful_kv: bool = False,
    platform: str = "",
    splitter_hints: Sequence[str] | None = None,
    setup_tools: Sequence[ToolSpec | str | dict[str, Any]] | None = None,
    client: httpx.AsyncClient | None = None,
    timeout_s: float = 45.0,
    max_repair_rounds: int = DEFAULT_MAX_REPAIR_ROUNDS,
    thinking_level: str | None = None,
) -> SplitPlan:
    if not (text := raw_goal.strip()):
        raise ValueError("Cannot replan empty case text")
    rb, rk, rm = resolve_llm_credentials(api_key=api_key, base_url=base_url, model=model, dialect=dialect, require_key=client is None)
    sys_prompt = build_splitter_system_prompt(
        base_prompt=REPLAN_SYSTEM_PROMPT,
        platform=platform,
        splitter_hints=splitter_hints,
        setup_tools=setup_tools,
    )
    user_content = (
        f"[Original Case]\n{text}\n\n[Replan Reason]\n{replan_reason.strip() or 'execution went off-track'}\n\n"
        f"[Execution Context]\n{execution_context.strip() or '(none)'}{plan_hint(text, recovery=True)}"
    )
    init_reason = _sllm.normalize_thinking_level(thinking_level if thinking_level is not None else os.environ.get("SKYDIVE_THINKING_LEVEL")) or "none"
    return await _call_splitter_with_repair(
        sys_prompt=sys_prompt,
        user_content=user_content,
        default_meta=default_meta,
        resolved_base=rb,
        resolved_key=rk,
        resolved_model=rm,
        dialect=dialect,
        stateful_kv=stateful_kv,
        initial_reasoning=init_reason,
        initial_max_tokens=_sllm.recommended_max_tokens(4096, init_reason),
        client=client,
        timeout_s=timeout_s,
        max_repair_rounds=max_repair_rounds,
        error_prefix="Replan",
    )
