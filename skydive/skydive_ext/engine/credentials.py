"""Standard LLM credentials, explicit stateful_kv flag, NO_PROXY normalization, and minimal secret masking."""

from __future__ import annotations

import ipaddress
import json
import os
import re
import urllib.request
from collections.abc import Iterable, Mapping, MutableMapping
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1"
DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1"
DEFAULT_DEEPSEEK_MODEL = "deepseek-chat"
DEFAULT_QWEN4_MODEL = "qwen4"
DEFAULT_AUTH_FILE = Path.home() / ".config" / "anyscreendive" / "auth.json"
DEFAULT_TOOL_TIMEOUT_S = 180.0
DEFAULT_CONNECT_TIMEOUT_S = 10.0
DEFAULT_MAX_STEPS_PER_TASK = 20
SECRET_KEY_SUBSTRINGS = (
    "api_key",
    "apikey",
    "access_token",
    "refresh_token",
    "id_token",
    "auth_token",
    "core_token",
    "osp_token",
    "client_secret",
    "authorization",
    "password",
    "passwd",
    "secret",
)
_EXACT_SECRET_KEYS = frozenset({"cookie", "cookies", "set-cookie", "set_cookie", "token", "x-api-key"})
_NON_SECRET_KEYS = frozenset({
    "token_usage",
    "tokenusage",
    "total_tokens",
    "totaltokens",
    "prompt_tokens",
    "completion_tokens",
    "input_tokens",
    "output_tokens",
    "cached_tokens",
    "max_tokens",
    "reserve_output_tokens",
    "image_token_estimate",
    "context_max_tokens",
    "token_count",
    "cookie_warnings",
    "cookiewarnings",
    "cookie_count",
})
_TRUE_TOKENS = frozenset({"1", "true", "yes", "on"})
_BEARER_RE = re.compile(r"(?i)(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})")
_SK_TOKEN_RE = re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")


def has_cjk(text: str | None) -> bool:
    """Return True when ``text`` contains CJK Unified Ideographs."""
    return bool(text and _CJK_RE.search(text))


def resolve_llm_provider(provider: str | None = None) -> str:
    raw = (_clean_str(provider) or _first_env("ANYSCREENDIVE_LLM_PROVIDER")).lower()
    # Skydive GUI execution speaks Chat Completions or Anthropic Messages.
    return "openai-compatible" if raw == "openai-responses" else raw


def normalize_llm_base_url(base_url: str, provider: str = "") -> str:
    """Normalize provider base URL (auto-appending ``/v1`` for root Ollama URLs)."""
    cleaned = _clean_str(base_url).rstrip("/")
    if not cleaned:
        return cleaned
    if resolve_llm_provider(provider) == "ollama":
        parsed = urlparse(cleaned)
        if parsed.path in ("", "/"):
            return f"{parsed.scheme}://{parsed.netloc}/v1"
    return cleaned


def _clean_str(val: Any) -> str:
    return val.strip() if isinstance(val, str) else ""


def _first_env(*names: str) -> str:
    return next((val for name in names if (val := _clean_str(os.environ.get(name)))), "")


def parse_bool_flag(raw: Any, default: bool = False) -> bool:
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, str):
        low = raw.strip().lower()
        if low in _TRUE_TOKENS:
            return True
        if low in ("0", "false", "no", "off"):
            return False
    return default


def resolve_stateful_kv(
    *,
    explicit: bool | None = None,
    file_cfg: Mapping[str, Any] | None = None,
    base_url: str = "",
    model: str = "",
    dialect: str = "",
) -> bool:
    """Resolve explicit ``stateful_kv`` flag (default ``False`` in standalone OSS; extensions may register ``runtime_kv_policy``)."""
    if explicit is not None:
        return bool(explicit)
    env_val = _first_env("ANYSCREENDIVE_STATEFUL_KV", "SKYDIVE_STATEFUL_KV")
    if env_val:
        return parse_bool_flag(env_val, default=False)
    if isinstance(file_cfg, Mapping):
        for key in ("statefulKvCache", "stateful_kv_cache", "stateful_kv"):
            if key in file_cfg:
                return parse_bool_flag(file_cfg.get(key), default=False)
    from skydive_ext.extensions import get_active_extension, invoke_flexible

    kv_policy = get_active_extension().runtime_kv_policy
    if kv_policy is not None:
        verdict = invoke_flexible(kv_policy, base_url, model, dialect)
        if isinstance(verdict, bool):
            return verdict
    return False


_DIRECT_HOST_SUFFIXES: tuple[str, ...] = ()


def register_direct_host_suffixes(suffixes: Iterable[str], *, replace: bool = False) -> tuple[str, ...]:
    """Register host suffixes that bypass HTTP proxies (empty by default; pass ``replace=True`` to reset)."""
    global _DIRECT_HOST_SUFFIXES
    merged: list[str] = [] if replace else list(_DIRECT_HOST_SUFFIXES)
    for raw in suffixes:
        norm = str(raw).strip().lower().lstrip(".").rstrip(".")
        if norm and norm not in merged:
            merged.append(norm)
    _DIRECT_HOST_SUFFIXES = tuple(merged)
    return _DIRECT_HOST_SUFFIXES


def _is_direct_host_suffix(host: str) -> bool:
    from skydive_ext.extensions import get_active_extension

    norm_host = host.strip().lower().rstrip(".")
    if not norm_host:
        return False
    cr = get_active_extension().credential_resolver
    ext_suffixes = tuple(
        s for raw in (cr.direct_host_suffixes if cr is not None else ()) if (s := str(raw).strip().lower().lstrip(".").rstrip("."))
    )
    all_suffixes = (*_DIRECT_HOST_SUFFIXES, *ext_suffixes)
    return any(norm_host == sfx or norm_host.endswith(f".{sfx}") for sfx in all_suffixes)


def _normalize_no_proxy_items(*raw_values: str | None) -> list[str]:
    cleaned: list[str] = []
    for raw in raw_values:
        if not raw:
            continue
        for part in raw.split(","):
            if not (item := part.strip()):
                continue
            norm = "[::1]" if item == "::1" else item
            if norm not in cleaned:
                cleaned.append(norm)
    return cleaned


def sanitize_no_proxy(environ: MutableMapping[str, str] | None = None) -> None:
    """Normalize bare ``::1`` entries in ``NO_PROXY`` / ``no_proxy`` to ``[::1]``."""
    env = os.environ if environ is None else environ
    for key in ("NO_PROXY", "no_proxy"):
        raw = env.get(key)
        if not raw or "::1" not in [x.strip() for x in raw.split(",")]:
            continue
        env[key] = ",".join(_normalize_no_proxy_items(raw))


def is_loopback_url(url: str) -> bool:
    """Return True strictly for loopback hosts (used ONLY to bypass HTTP proxies, never for KV inference)."""
    if not url:
        return False
    try:
        host = (urlparse(url if "://" in url else f"http://{url}").hostname or "").strip().lower()
    except ValueError:
        return False
    if not host:
        return False
    if host in {"localhost", "localhost.localdomain", "127.0.0.1", "::1"}:
        return True
    try:
        return ipaddress.ip_address(host.strip("[]")).is_loopback
    except ValueError:
        return False


def _default_resolve_http_proxy(url: str) -> str | None:
    if not url or is_loopback_url(url):
        return None
    parsed = urlparse(url if "://" in url else f"http://{url}")
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if host and _is_direct_host_suffix(host):
        return None
    combined = _normalize_no_proxy_items(os.environ.get("no_proxy"), os.environ.get("NO_PROXY"))
    if "*" in combined:
        return None
    if host and combined:
        host_port = (f"[{host}]:{parsed.port}" if ":" in host else f"{host}:{parsed.port}") if parsed.port else host
        if urllib.request.proxy_bypass_environment(host_port, {"no": ",".join(combined)}):
            return None
    if host and urllib.request.proxy_bypass(host):
        return None
    proxies = urllib.request.getproxies()
    return proxies.get(parsed.scheme) or proxies.get("all") or None


def resolve_http_proxy(url: str) -> str | None:
    """Resolve an HTTP(S) proxy while honoring both ``no_proxy`` and ``NO_PROXY``, loopback, and ``[::1]``."""
    from skydive_ext.extensions import get_active_extension

    cr = get_active_extension().credential_resolver
    if cr is not None and cr.resolve_http_proxy is not None:
        return cr.resolve_http_proxy(url, _default_resolve_http_proxy)
    return _default_resolve_http_proxy(url)


def read_auth_file(auth_file: str | Path | None = None) -> dict[str, Any]:
    paths = [Path(auth_file).expanduser()] if auth_file else [DEFAULT_AUTH_FILE]
    for path in paths:
        try:
            parsed = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            continue
        except (OSError, json.JSONDecodeError) as exc:
            raise RuntimeError(f"Failed to read auth config ({path}): {exc}") from exc
        if isinstance(parsed, dict):
            return parsed
    return {}


def resolve_llm_credentials(
    *,
    api_key: str | None = None,
    base_url: str | None = None,
    model: str | None = None,
    dialect: str = "",
    provider: str = "",
    auth_file: str | Path | None = None,
    require_key: bool = True,
) -> tuple[str, str, str]:
    """Resolve standard OpenAI-compatible/Anthropic/Ollama ``(base_url, api_key, model)`` credentials."""
    from skydive_ext.extensions import get_active_extension, invoke_flexible

    resolved_provider = resolve_llm_provider(provider)
    cr = get_active_extension().credential_resolver
    if cr is not None and cr.resolve_credentials is not None:
        custom = invoke_flexible(
            cr.resolve_credentials,
            api_key=api_key,
            base_url=base_url,
            model=model,
            dialect=dialect,
            provider=resolved_provider,
            auth_file=auth_file,
            require_key=require_key,
        )
        if isinstance(custom, tuple) and len(custom) == 3:
            cb, ck, cm = custom
            return normalize_llm_base_url(str(cb or ""), resolved_provider), str(ck or ""), str(cm or "")
    explicit_key, explicit_model = _clean_str(api_key), _clean_str(model)
    env_key = explicit_key or _first_env(
        "ANYSCREENDIVE_LLM_API_KEY",
        "SKYDIVE_STRONG_API_KEY",
        "OPENAI_API_KEY",
        "DEEPSEEK_API_KEY",
        "ANTHROPIC_API_KEY",
        "SKYDIVE_LLM_API_KEY",
        "SKYDIVE_API_TOKEN",
    )
    env_base = _clean_str(base_url) or _first_env(
        "ANYSCREENDIVE_LLM_BASE_URL",
        "SKYDIVE_STRONG_BASE_URL",
        "OPENAI_BASE_URL",
        "SKYDIVE_API_BASE_URL",
    )
    env_model = explicit_model or _first_env(
        "ANYSCREENDIVE_LLM_MODEL",
        "SKYDIVE_STRONG_MODEL",
        "SKYDIVE_MODEL",
    )
    file_cfg = read_auth_file(auth_file) if not (env_key and env_base and env_model) else {}
    file_base = _clean_str(file_cfg.get("baseUrl")) or _clean_str(file_cfg.get("base_url"))
    if resolved_provider == "ollama":
        fallback_base = "http://127.0.0.1:11434/v1"
    elif resolved_provider == "anthropic":
        fallback_base = "https://api.anthropic.com"
    elif _first_env("DEEPSEEK_API_KEY") and not _first_env("OPENAI_API_KEY"):
        fallback_base = DEFAULT_DEEPSEEK_BASE_URL
    else:
        fallback_base = DEFAULT_OPENAI_BASE_URL
    resolved_base = normalize_llm_base_url(env_base or file_base or fallback_base, resolved_provider)
    resolved_key = env_key or _clean_str(file_cfg.get("apiKey")) or _clean_str(file_cfg.get("api_key"))
    fallback_model = DEFAULT_QWEN4_MODEL if (dialect or "").strip().lower() == "qwen4" else DEFAULT_DEEPSEEK_MODEL
    resolved_model = env_model or _clean_str(file_cfg.get("model")) or fallback_model
    eff_require_key = require_key and resolved_provider != "ollama"
    if eff_require_key and not resolved_key and not is_loopback_url(resolved_base):
        raise RuntimeError(
            "Missing LLM API key. Set ANYSCREENDIVE_LLM_API_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY, or configure auth.json."
        )
    return resolved_base, resolved_key, resolved_model


def resolve_strong_endpoint_args(
    *,
    base_url: str | None = None,
    api_key: str | None = None,
    model: str | None = None,
    dialect: str = "",
    strong_base_url: str | None = None,
    strong_api_key: str | None = None,
    strong_model: str | None = None,
) -> tuple[str | None, str | None, str | None, str]:
    from skydive_ext.extensions import get_active_extension, invoke_flexible

    cr = get_active_extension().credential_resolver
    if cr is not None and cr.resolve_strong_endpoint is not None:
        custom = invoke_flexible(
            cr.resolve_strong_endpoint,
            base_url=base_url,
            api_key=api_key,
            model=model,
            dialect=dialect,
            strong_base_url=strong_base_url,
            strong_api_key=strong_api_key,
            strong_model=strong_model,
        )
        if isinstance(custom, tuple) and len(custom) == 4:
            return custom
    eff_base = _clean_str(strong_base_url) or _first_env("SKYDIVE_STRONG_BASE_URL") or _clean_str(base_url) or None
    eff_key = _clean_str(strong_api_key) or _first_env("SKYDIVE_STRONG_API_KEY") or _clean_str(api_key) or None
    eff_model = _clean_str(strong_model) or _first_env("SKYDIVE_STRONG_MODEL") or _clean_str(model) or None
    return eff_base, eff_key, eff_model, (dialect or "deepseek").strip().lower()


def _load_extra_llm_headers_from_env() -> dict[str, str]:
    raw = _clean_str(os.environ.get("ANYSCREENDIVE_LLM_HEADERS_JSON"))
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    if not isinstance(parsed, dict):
        return {}
    return {
        str(k).strip(): str(v)
        for k, v in parsed.items()
        if str(k).strip() and isinstance(v, (str, int, float, bool))
    }


def build_llm_headers(
    base_url: str,
    api_key: str,
    extra: dict[str, str] | None = None,
    *,
    model: str = "",
    provider: str = "",
    slot_id: int | None = None,
) -> dict[str, str]:
    from skydive_ext.extensions import get_active_extension, invoke_flexible

    resolved_provider = resolve_llm_provider(provider)
    headers: dict[str, str] = {
        "Content-Type": "application/json",
        **_load_extra_llm_headers_from_env(),
        **(extra or {}),
    }
    resolved_key = _clean_str(api_key)
    if resolved_provider == "anthropic":
        headers.setdefault("anthropic-version", "2023-06-01")
        if resolved_key:
            headers["x-api-key"] = resolved_key
            headers.pop("Authorization", None)
    elif resolved_key:
        headers["Authorization"] = f"Bearer {resolved_key}"
    cr = get_active_extension().credential_resolver
    if cr is not None and cr.build_headers is not None:
        custom = invoke_flexible(
            cr.build_headers,
            base_url=base_url,
            api_key=resolved_key,
            headers=dict(headers),
            extra=extra,
            model=model,
            provider=resolved_provider,
            slot_id=slot_id,
        )
        if isinstance(custom, dict):
            return custom
    return headers


def is_secret_key(key: str) -> bool:
    low = key.strip().lower()
    if low in _NON_SECRET_KEYS:
        return False
    if low in _EXACT_SECRET_KEYS:
        return True
    return any(tok in low for tok in SECRET_KEY_SUBSTRINGS)


def mask_secrets(text: str, extra_secrets: tuple[str, ...] = ()) -> str:
    if not text:
        return text
    out = _BEARER_RE.sub(r"\1***", str(text))
    out = _SK_TOKEN_RE.sub("sk-***", out)
    for sec in extra_secrets:
        if sec and len(sec) >= 4 and sec in out:
            out = out.replace(sec, "***")
    return out


def redact_value(value: Any, extra_secrets: tuple[str, ...] = ()) -> Any:
    if isinstance(value, str):
        return mask_secrets(value, extra_secrets)
    if isinstance(value, dict):
        return {
            k: ("***" if isinstance(k, str) and is_secret_key(k) else redact_value(v, extra_secrets))
            for k, v in value.items()
        }
    if isinstance(value, list):
        return [redact_value(v, extra_secrets) for v in value]
    if isinstance(value, tuple):
        return tuple(redact_value(v, extra_secrets) for v in value)
    return value


def redact_text_secrets(text: str, extra_secrets: tuple[str, ...] = ()) -> str:
    return mask_secrets(text, extra_secrets)


def mask_secret_args(args: dict[str, Any]) -> dict[str, Any]:
    return {
        k: (
            "***"
            if is_secret_key(k)
            else (
                mask_secret_args(v)
                if isinstance(v, dict)
                else (mask_secrets(v) if isinstance(v, str) else v)
            )
        )
        for k, v in args.items()
    }
