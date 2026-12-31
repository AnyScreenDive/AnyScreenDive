"""Public extension pack contract and active registry for `skydive_ext` downstream editions."""

from __future__ import annotations

import argparse
import contextlib
import contextvars
import inspect
from collections.abc import Awaitable, Callable, Generator, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal


@dataclass(frozen=True)
class CredentialResolverHooks:
    """Optional hooks extending LLM credential, HTTP proxy, and request header resolution."""

    direct_host_suffixes: tuple[str, ...] = ()
    resolve_http_proxy: Callable[[str, Callable[[str], str | None]], str | None] | None = None
    resolve_credentials: Callable[..., tuple[str, str, str] | None] | None = None
    resolve_strong_endpoint: Callable[..., tuple[str | None, str | None, str | None, str] | None] | None = None
    build_headers: Callable[..., dict[str, str] | None] | None = None


@dataclass(frozen=True)
class StructuredLlmFallbackHooks:
    """Optional hooks extending structured JSON LLM payload fields and HTTP error fallback."""

    build_reasoning_fields: Callable[..., dict[str, Any] | None] | None = None
    before_call: Callable[[str, str, str], tuple[str, str] | None] | None = None
    on_http_error: Callable[[str, str, int, str], tuple[str, str] | None] | None = None


@dataclass(frozen=True)
class PromptHooks:
    """Optional readiness guidance and prompt appendices for execution prompts."""

    web_readiness: str | None = None
    desktop_readiness: str | None = None
    mobile_readiness: str | None = None
    system_prompt_appendix: str | Callable[..., str] | None = None
    step_goal_appendix: str | Callable[..., str] | None = None


@dataclass(frozen=True)
class ActionParserHooks:
    """Optional extensions for streaming action line parsing and scalar coercion."""

    extra_raw_string_keys: frozenset[str] | tuple[str, ...] = ()
    parse_line: Callable[[str, dict[str, Any]], Any | None] | None = None


@dataclass(frozen=True)
class CompositeActionHooks:
    """Optional hooks for `CompositeMobileExecutor` tool parameters and action results."""

    extra_readonly_tools: frozenset[str] | tuple[str, ...] = ()
    normalize_app_tool_params: Callable[[str, dict[str, Any], Any, str], dict[str, Any]] | None = None
    after_app_tool: Callable[[Any, str, Any, float], Awaitable[None] | None] | None = None
    normalize_action_result: Callable[[Any], Any] | None = None


@dataclass(frozen=True)
class AuditorPolicyHooks:
    """Optional Tier-2 model defaults, fallback routing, and verdict normalization for `SidecarAuditor`."""

    tier2_strong_model: str = ""
    tier2_fallback_model: str = ""
    resolve_model_override: Callable[[str, str, bool], str | None] | None = None
    resolve_tier2_fallback_model: Callable[[str, str, bool], str | None] | None = None
    pre_validate_payload: Callable[[dict[str, Any]], dict[str, Any]] | None = None
    normalize_payload: Callable[[dict[str, Any], dict[str, Any]], dict[str, Any]] | None = None


@dataclass(frozen=True)
class CoordinatorHooks:
    """Optional lifecycle, progress, setup-tool, and retry hooks for `SessionCoordinator`."""

    default_target_package: str = ""
    default_runs_dir: str = ""
    enrich_tool_args: Callable[[str, dict[str, Any], Any, Any], dict[str, Any]] | None = None
    on_init_components: Callable[[Any], None] | None = None
    on_progress_event: Callable[[Any, str, dict[str, Any]], Awaitable[None] | None] | None = None
    on_setup_tool_result: Callable[[Any, str, dict[str, Any], Any], Awaitable[bool | None] | bool | None] | None = None
    after_setup_tools: Callable[[Any, str | None], Awaitable[None] | None] | None = None
    prepare_stage_step: Callable[[Any, Any], tuple[Any, Callable[[], None] | None]] | None = None
    fresh_frame_retry_timeout_s: float = 0.0


@dataclass(frozen=True)
class SettlePolicyHooks:
    """Optional frame-settle options and `TransientPeakDetector` threshold/thumbnail overrides."""

    resolve_options: Callable[[str, bool, str, Any], Any] | None = None
    peak_detector_defaults: Mapping[str, Any] = field(default_factory=dict)
    portrait_thumb_size: tuple[int, int] | None = None
    portrait_thumb_crop: tuple[int, int, int, int] | None = None
    landscape_thumb_size: tuple[int, int] | None = None


@dataclass(frozen=True)
class ReportBrandingHooks:
    """Optional report branding, label maps, asset directories, and HTML transforms."""

    brand_name: str = ""
    report_title_suffix: str = ""
    default_report_title: str = ""
    default_theme: Literal["light", "dark"] = "light"
    extra_css: str = ""
    brand_label: str = ""
    platform_labels: Mapping[str, str] = field(default_factory=dict)
    tool_labels: Mapping[str, str] = field(default_factory=dict)
    asset_dirs: Sequence[str | Path] = ()
    transform_report_data: Callable[[dict[str, Any], Path], dict[str, Any]] | None = None
    transform_report_html: Callable[[str, dict[str, Any], Path], str] | None = None
    transform_batch_html: Callable[[str, Path], str] | None = None


HttpErrorFallbackFn = Callable[[str, str, int, str], tuple[str, str] | None]


@dataclass(frozen=True)
class SkydiveExtensionPack:
    """Single extension contract replacing runtime module monkey-patching across `skydive_ext`."""

    prog_name: str = "skydive_ext"
    brand_name: str = "AnyScreenDive"
    report_branding: ReportBrandingHooks | None = None
    register_cli_args: Callable[[argparse.ArgumentParser, dict[str, Any]], None] | None = None
    custom_subcommands: Mapping[str, Callable[[argparse.Namespace], int | Awaitable[int]]] = field(default_factory=dict)
    backend_factories: Mapping[str, Callable[[argparse.Namespace], Any]] = field(default_factory=dict)
    toolkit_factories: Sequence[Callable[..., Iterable[Any] | Awaitable[Iterable[Any]]]] = ()
    credential_resolver: CredentialResolverHooks | None = None
    llm_client_factory: Callable[..., Any | None] | None = None
    llm_http_fallback: HttpErrorFallbackFn | None = None
    structured_llm_fallback: StructuredLlmFallbackHooks | HttpErrorFallbackFn | None = None
    splitter_prompt_provider: Callable[..., str | None] | None = None
    replan_prompt_provider: Callable[..., str | None] | None = None
    generic_app_addendum: str | None = None
    is_generic_app_mode: Callable[[str, str, str], bool | None] | None = None
    default_split_cache_dir: Path | None = None
    plan_normalizer: Callable[..., Any] | None = None
    prompt_hooks: PromptHooks | None = None
    action_parser_hook: ActionParserHooks | None = None
    composite_action_hooks: CompositeActionHooks | None = None
    runtime_kv_policy: Callable[[str, str, str], bool | None] | None = None
    auditor_policy: AuditorPolicyHooks | None = None
    coordinator_hooks: CoordinatorHooks | None = None
    settle_policy: SettlePolicyHooks | None = None


DEFAULT_EXTENSION_PACK = SkydiveExtensionPack()
_GLOBAL_EXTENSION: SkydiveExtensionPack = DEFAULT_EXTENSION_PACK
_SCOPED_EXTENSION: contextvars.ContextVar[SkydiveExtensionPack | None] = contextvars.ContextVar(
    "_skydive_scoped_extension",
    default=None,
)


def get_active_extension() -> SkydiveExtensionPack:
    """Return the active scoped or process-wide `SkydiveExtensionPack` (never `None`)."""
    scoped = _SCOPED_EXTENSION.get()
    return scoped if scoped is not None else _GLOBAL_EXTENSION


def set_active_extension(extension: SkydiveExtensionPack | None) -> SkydiveExtensionPack:
    """Set (or reset to `DEFAULT_EXTENSION_PACK` when `None`) the process-wide extension pack."""
    global _GLOBAL_EXTENSION
    _GLOBAL_EXTENSION = extension if extension is not None else DEFAULT_EXTENSION_PACK
    return _GLOBAL_EXTENSION


@contextlib.contextmanager
def use_extension(extension: SkydiveExtensionPack | None) -> Generator[SkydiveExtensionPack, None, None]:
    """Temporarily activate `extension` within the current execution context."""
    active = extension if extension is not None else DEFAULT_EXTENSION_PACK
    token = _SCOPED_EXTENSION.set(active)
    try:
        yield active
    finally:
        _SCOPED_EXTENSION.reset(token)


def invoke_flexible(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """Invoke `fn` passing only keyword arguments accepted by its signature (or all if `**kwargs`)."""
    if not kwargs:
        return fn(*args)
    try:
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return fn(*args, **kwargs)
    if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
        return fn(*args, **kwargs)
    accepted = {
        k: v
        for k, v in kwargs.items()
        if k in params and params[k].kind in (inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY)
    }
    return fn(*args, **accepted)


async def maybe_await(value: Any) -> Any:
    """Await `value` when awaitable, otherwise return it directly."""
    return await value if inspect.isawaitable(value) else value


def run_cli(argv: Sequence[str] | None = None, extension: SkydiveExtensionPack | None = None) -> int:
    """Run the `skydive_ext` CLI with an optional `SkydiveExtensionPack`."""
    from skydive_ext.engine.cli import main as _cli_main

    if extension is None:
        return _cli_main(argv)
    with use_extension(extension):
        return _cli_main(argv)


__all__ = [
    "ActionParserHooks",
    "AuditorPolicyHooks",
    "CompositeActionHooks",
    "CoordinatorHooks",
    "CredentialResolverHooks",
    "DEFAULT_EXTENSION_PACK",
    "HttpErrorFallbackFn",
    "PromptHooks",
    "ReportBrandingHooks",
    "SettlePolicyHooks",
    "SkydiveExtensionPack",
    "StructuredLlmFallbackHooks",
    "get_active_extension",
    "invoke_flexible",
    "maybe_await",
    "run_cli",
    "set_active_extension",
    "use_extension",
]
