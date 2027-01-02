"""Generic pre-navigation Web fixture loaders and OSP v1 tool applier (`set_cookies`, `set_headers`, `set_http_mock`)."""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
import urllib.parse
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx

from skydive_ext.engine.credentials import resolve_http_proxy
from skydive_ext.tools.protocol import AppToolkit, ToolResult, ToolSpec, resolve_tool_by_role


def resolve_fixture_source(raw: str, *, label: str = "fixture") -> str:
    """Resolve a local path, inline JSON/ENV spec, or HTTP(S) fixture URL into a local path/spec."""
    cleaned = str(raw or "").strip()
    if not cleaned or not cleaned.lower().startswith(("http://", "https://")):
        return cleaned
    proxy = resolve_http_proxy(cleaned)
    resp = httpx.get(cleaned, follow_redirects=True, timeout=20.0, trust_env=False, proxy=proxy)
    resp.raise_for_status()
    raw_name = Path(urllib.parse.urlparse(cleaned).path).name or f"{label}.json"
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", raw_name).strip("_") or f"{label}.json"
    cache_dir = Path(tempfile.gettempdir()) / "anyscreendive-web-fixtures"
    cache_dir.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha1(cleaned.encode("utf-8")).hexdigest()[:10]
    target = cache_dir / f"{digest}_{safe}"
    target.write_bytes(resp.content)
    return str(target)


def _normalize_cookie_item(raw: Mapping[str, Any], *, default_url: str = "") -> dict[str, Any] | None:
    name = str(raw.get("name") or "").strip()
    if not name:
        return None
    out: dict[str, Any] = {"name": name, "value": "" if raw.get("value") is None else str(raw.get("value"))}
    for str_key in ("domain", "url", "path", "sameSite"):
        if (val := str(raw.get(str_key) or "").strip()):
            out[str_key] = val
    if not out.get("domain") and not out.get("url") and default_url.strip():
        out["url"] = default_url.strip()
    exp = raw.get("expires") if raw.get("expires") is not None else raw.get("expirationDate")
    if isinstance(exp, (int, float)) and not isinstance(exp, bool) and exp > 0:
        out["expires"] = float(exp)
    for bool_key in ("httpOnly", "secure"):
        if isinstance(raw.get(bool_key), bool):
            out[bool_key] = raw[bool_key]
    return out


def _normalize_origin(raw: Any) -> str:
    p = urllib.parse.urlsplit(str(raw or "").strip())
    return f"{p.scheme}://{p.netloc.lower()}" if (p.scheme in ("http", "https") and p.netloc) else ""


def _parse_storage_state_text(content: str, *, default_url: str = "") -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    text = content.strip()
    if not text:
        return [], []
    origins: dict[str, list[dict[str, str]]] = {}
    if text[0] not in "[{":
        if text.lower().startswith("cookie:"):
            text = text.split(":", 1)[1].strip()
        items: list[Any] = [
            {"name": part.split("=", 1)[0].strip(), "value": part.split("=", 1)[1].strip()}
            for chunk in text.split(";")
            if "=" in (part := chunk.strip())
        ]
    else:
        parsed = json.loads(text)
        if isinstance(parsed, list):
            items = parsed
        elif isinstance(parsed, dict) and (isinstance(parsed.get("cookies"), list) or isinstance(parsed.get("origins"), list)):
            items = parsed["cookies"] if isinstance(parsed.get("cookies"), list) else []
            for entry in parsed.get("origins") if isinstance(parsed.get("origins"), list) else ():
                if not isinstance(entry, Mapping):
                    continue
                if not (origin := _normalize_origin(entry.get("origin"))):
                    continue
                raw_ls = entry.get("localStorage")
                if not isinstance(raw_ls, list):
                    continue
                pairs = [
                    {"name": name, "value": "" if item.get("value") is None else str(item.get("value"))}
                    for item in raw_ls
                    if isinstance(item, Mapping) and item.get("name") is not None
                    and (name := str(item.get("name")).strip())
                ]
                if pairs:
                    origins.setdefault(origin, []).extend(pairs)
        elif isinstance(parsed, dict) and "name" in parsed:
            items = [parsed]
        else:
            raise ValueError("Cookie JSON must be a list of cookies or an object containing a 'cookies' list")
    cookies = [
        norm
        for item in items
        if isinstance(item, Mapping) and (norm := _normalize_cookie_item(item, default_url=default_url)) is not None
    ]
    storage_origins = [{"origin": origin, "localStorage": entries} for origin, entries in origins.items()]
    return cookies, storage_origins


def load_storage_state_fixtures(
    source: str | Path,
    *,
    default_url: str = "",
    env: Mapping[str, str] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Load cookies and Playwright `origins[].localStorage` from a JSON/storage-state fixture."""
    if isinstance(source, Path):
        return _parse_storage_state_text(source.expanduser().read_text(encoding="utf-8"), default_url=default_url)
    raw = str(source or "").strip()
    if not raw:
        return [], []
    if raw.startswith("ENV:"):
        var_name = raw[4:].strip()
        environ = os.environ if env is None else env
        if not var_name or var_name not in environ:
            raise ValueError(f"Cookie environment variable {var_name!r} is not set")
        return _parse_storage_state_text(environ[var_name], default_url=default_url)
    resolved = resolve_fixture_source(raw, label="cookies")
    if resolved[0] in "[{":
        return _parse_storage_state_text(resolved, default_url=default_url)
    cand = Path(resolved).expanduser()
    if cand.is_file():
        return _parse_storage_state_text(cand.read_text(encoding="utf-8"), default_url=default_url)
    if resolved.endswith(".json") or resolved.startswith(("/", "./", "../", "~")) or "=" not in resolved:
        raise FileNotFoundError(f"Cookie fixture file not found: {raw}")
    return _parse_storage_state_text(resolved, default_url=default_url)


def load_cookie_fixtures(
    source: str | Path,
    *,
    default_url: str = "",
    env: Mapping[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Load cookies from a JSON file (`[...]` or Playwright `{cookies: [...]}`), `ENV:VAR`, or `k=v; ...`."""
    return load_storage_state_fixtures(source, default_url=default_url, env=env)[0]


def derive_cookie_clear_origins(cookies: Sequence[Mapping[str, Any]], *, target_url: str = "") -> list[str]:
    """Derive concrete HTTPS origins to clear before cookie/localStorage injection."""
    out: list[str] = []

    def _add(origin: str) -> None:
        if origin and origin not in out:
            out.append(origin)

    if origin := _normalize_origin(target_url):
        _add(origin)
    for raw in cookies:
        if not isinstance(raw, Mapping):
            continue
        if isinstance((url := raw.get("url")), str) and (url_origin := _normalize_origin(url)):
            _add(url_origin)
        if isinstance((domain := raw.get("domain")), str) and (d := domain.strip().lower()):
            host = d.lstrip(".")
            if host and "." in host and (not d.startswith(".") or len(host.split(".")) >= 3):
                _add(_normalize_origin(f"https://{host}"))
    return out


def parse_header_fixtures(
    *,
    headers: Sequence[str] = (),
    headers_file: str | Path | None = None,
) -> tuple[dict[str, str], list[dict[str, Any]]]:
    """Parse global headers and URL-scoped header rules matching OSP `set_headers` schema."""
    global_headers: dict[str, str] = {}
    rules: list[dict[str, Any]] = []
    if headers_file is not None and str(headers_file).strip():
        resolved = resolve_fixture_source(str(headers_file).strip(), label="headers")
        path = Path(resolved).expanduser()
        parsed = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(parsed, dict):
            raise ValueError(f"Headers fixture file must contain a JSON object: {path}")
        if "rules" in parsed or ("headers" in parsed and isinstance(parsed.get("headers"), Mapping)):
            if isinstance(hdrs := parsed.get("headers"), Mapping):
                global_headers.update({k: str(v) for rk, v in hdrs.items() if (k := str(rk).strip())})
            raw_rules = parsed.get("rules") or []
            if not isinstance(raw_rules, list):
                raise ValueError(f"'rules' must be a list in {path}")
            for idx, item in enumerate(raw_rules):
                if not isinstance(item, Mapping) or "match" not in item or not isinstance(item.get("headers"), Mapping):
                    raise ValueError(f"Invalid header rule at index {idx}")
                raw_match = [item["match"]] if isinstance(item["match"], str) else item["match"]
                pats = [p for x in (raw_match if isinstance(raw_match, list) else ()) if (p := str(x).strip())]
                if not pats:
                    raise ValueError(f"Header rule at index {idx} has no valid 'match' patterns")
                clean_hdrs = {k: str(v) for rk, v in item["headers"].items() if (k := str(rk).strip())}
                if clean_hdrs:
                    rules.append({"match": pats[0] if len(pats) == 1 else pats, "headers": clean_hdrs})
        else:
            for rk, val in parsed.items():
                if isinstance(val, (dict, list)):
                    raise ValueError(f"Header value for {rk!r} must be a scalar")
                if key := str(rk).strip():
                    global_headers[key] = str(val)
    for spec in headers:
        raw_spec = str(spec or "").strip()
        if not raw_spec:
            continue
        if ":" not in raw_spec or not (key := raw_spec.split(":", 1)[0].strip()):
            raise ValueError(f"Expected 'Key: Value' header specification, got: {spec!r}")
        global_headers[key] = raw_spec.split(":", 1)[1].strip()
    return global_headers, rules


def load_http_mock_fixtures(paths: Sequence[str | Path]) -> list[dict[str, Any]]:
    """Load HTTP mock rule files into OSP `set_http_mock` wire schema."""
    out: list[dict[str, Any]] = []
    for raw_path in paths:
        cleaned = str(raw_path or "").strip()
        if not cleaned:
            continue
        resolved = resolve_fixture_source(cleaned, label="http_mock")
        src = Path(resolved).expanduser()
        parsed = json.loads(src.read_text(encoding="utf-8"))
        if isinstance(parsed, list):
            raw_rules = [i for i in parsed if isinstance(i, Mapping)]
        elif isinstance(parsed, dict) and isinstance(parsed.get("configurations"), list):
            raw_rules = [
                i
                for cfg in parsed["configurations"]
                if isinstance(cfg, Mapping) and isinstance(cfg.get("rules"), list)
                for i in cfg["rules"]
                if isinstance(i, Mapping)
            ]
        elif isinstance(parsed, dict) and isinstance(parsed.get("rules"), list):
            raw_rules = [i for i in parsed["rules"] if isinstance(i, Mapping)]
        else:
            raise ValueError(f"Unsupported HTTP mock JSON structure in {src}")
        for idx, item in enumerate(raw_rules):
            match_raw = item.get("match")
            if not isinstance(match_raw, Mapping) or not (url := str(match_raw.get("url") or "").strip()):
                raise ValueError(f"HTTP mock rule at index {idx} has an empty 'match.url'")
            match_obj: dict[str, Any] = {"url": url}
            if method := str(match_raw.get("method") or "").strip().upper():
                match_obj["method"] = method
            if isinstance(q := match_raw.get("query"), Mapping) and q:
                match_obj["query"] = {str(k): str(v) for k, v in q.items()}
            if (body := match_raw.get("body")) is not None:
                match_obj["body"] = body if isinstance(body, (str, dict)) else str(body)

            resp_raw = item.get("response") if isinstance(item.get("response"), Mapping) else {}
            resp_obj: dict[str, Any] = {
                "status": int(resp_raw.get("status", 200)),
                "delayMs": max(0, int(resp_raw.get("delayMs", resp_raw.get("delay_ms", 0)) or 0)),
                "abort": bool(resp_raw.get("abort", False)),
            }
            if "json" in resp_raw:
                resp_obj["json"] = resp_raw["json"]
            elif "json_body" in resp_raw and resp_raw["json_body"] is not None:
                resp_obj["json"] = resp_raw["json_body"]
            text_val = resp_raw["text"] if "text" in resp_raw else resp_raw.get("text_body")
            if text_val is None and resp_raw.get("body") is not None and "json" not in resp_obj:
                raw_b = resp_raw["body"]
                text_val = raw_b if isinstance(raw_b, str) else json.dumps(raw_b, ensure_ascii=False)
            if text_val is not None:
                resp_obj["text"] = str(text_val)
            if isinstance(seq := resp_raw.get("sequence"), list) and seq:
                resp_obj["sequence"] = seq
            if isinstance(rh := resp_raw.get("headers"), Mapping) and rh:
                resp_obj["headers"] = {k: str(v) for rk, v in rh.items() if (k := str(rk).strip())}

            rule_out: dict[str, Any] = {
                "name": str(item.get("name") or "").strip() or f"rule_{len(out)}",
                "match": match_obj,
                "response": resp_obj,
                "minHits": max(0, int(item.get("minHits", item.get("min_hits", 0)) or 0)),
            }
            out.append(rule_out)
    return out


@dataclass(frozen=True)
class AppliedOspWebFixtures:
    """Summary of pre-navigation OSP fixture tool calls executed before session start."""

    cookies_count: int = 0
    storage_origins_count: int = 0
    storage_entries_count: int = 0
    headers_count: int = 0
    header_rules_count: int = 0
    http_mock_rules_count: int = 0
    navigated_url: str = ""
    tool_calls: tuple[str, ...] = field(default_factory=tuple)


def _resolve_navigation_tool(toolkit: AppToolkit) -> tuple[str, str] | None:
    tools = toolkit.list_tools()
    for spec in tools:
        for arg_name, meta_key in (getattr(spec, "meta_arg_bindings", None) or {}).items():
            if meta_key == "target_url":
                return spec.name, arg_name
    by_name = {spec.name: spec for spec in tools}
    if "navigate" in by_name:
        return "navigate", "url"
    if "open_url" in by_name:
        return "open_url", "url"
    return None


def _resolve_fixture_tool_name(
    specs: Sequence[ToolSpec],
    role: str,
    fallback_names: tuple[str, ...],
) -> str:
    if (spec := resolve_tool_by_role(specs, web_fixture_role=role)) is not None:
        return spec.name
    by_name = {spec.name for spec in specs}
    for name in fallback_names:
        if name in by_name:
            return name
    return fallback_names[0]


async def _call_required_fixture_tool(
    toolkit: AppToolkit,
    tool_name: str,
    args: dict[str, Any],
    device: Any | None,
    *,
    specs: Sequence[ToolSpec] | None = None,
) -> ToolResult:
    available = specs if specs is not None else toolkit.list_tools()
    if not any(spec.name == tool_name for spec in available):
        raise RuntimeError(f"OSP device plugin does not expose required fixture tool {tool_name!r}")
    res = await toolkit.call(tool_name, args, device)
    if not res.ok:
        raise RuntimeError(f"OSP fixture tool {tool_name!r} failed: {res.error or res.summary}")
    return res


async def apply_osp_web_fixtures(
    toolkit: AppToolkit,
    *,
    device: Any | None = None,
    default_url: str = "",
    cookies_file: str | Path = "",
    headers_file: str | Path = "",
    headers: Sequence[str] = (),
    http_mock_files: Sequence[str | Path] = (),
    navigate_url: str = "",
    viewport: str = "",
) -> AppliedOspWebFixtures:
    """Apply cookies, storage seeds, headers, and HTTP mocks strictly BEFORE initial URL navigation via OSP tools."""
    eff_default_url = (navigate_url or default_url).strip()
    cookies, storage_origins = (
        load_storage_state_fixtures(cookies_file, default_url=eff_default_url)
        if str(cookies_file or "").strip() else ([], [])
    )
    global_headers, header_rules = parse_header_fixtures(headers=headers, headers_file=headers_file)
    mock_rules = load_http_mock_fixtures(http_mock_files)
    specs = list(toolkit.list_tools())
    executed: list[str] = []
    if viewport:
        width, sep, height = viewport.lower().strip().partition("x")
        if not sep or not width.isdecimal() or not height.isdecimal() or not (320 <= int(width) <= 3840 and 240 <= int(height) <= 2160):
            raise ValueError("Viewport must be WxH within 320x240 and 3840x2160")
        await _call_required_fixture_tool(
            toolkit, "resize_viewport", {"width": int(width), "height": int(height)}, device, specs=specs
        )
        executed.append("resize_viewport")
        if callable(capture := getattr(device, "capture_screen_frame", None)):
            await capture(seq=0)

    if cookies:
        cookies_tool = _resolve_fixture_tool_name(specs, "cookies", ("set_cookies",))
        result = await _call_required_fixture_tool(
            toolkit, cookies_tool, {"cookies": cookies, "clear": True}, device, specs=specs
        )
        if isinstance(warnings := getattr(device, "cookie_warnings", None), list):
            data = result.data or {}
            for key in ("expired", "rejected", "invalid"):
                if value := data.get(key):
                    warnings.append(f"{key} cookies: {value}"[:240])
        executed.append(cookies_tool)
    if cookies or storage_origins:
        clear_origins = derive_cookie_clear_origins(cookies, target_url=eff_default_url) if cookies else []
        for item in storage_origins:
            if item["origin"] not in clear_origins:
                clear_origins.append(item["origin"])
        storage_tool = _resolve_fixture_tool_name(specs, "storage", ("seed_storage", "set_storage"))
        await _call_required_fixture_tool(
            toolkit,
            storage_tool,
            {"origins": storage_origins, "clearOrigins": clear_origins},
            device,
            specs=specs,
        )
        executed.append(storage_tool)
    if global_headers or header_rules:
        headers_tool = _resolve_fixture_tool_name(specs, "headers", ("set_headers",))
        await _call_required_fixture_tool(
            toolkit,
            headers_tool,
            {"headers": global_headers, "rules": header_rules},
            device,
            specs=specs,
        )
        executed.append(headers_tool)
    if mock_rules:
        mock_tool = _resolve_fixture_tool_name(specs, "http_mock", ("set_http_mock",))
        await _call_required_fixture_tool(
            toolkit,
            mock_tool,
            {"rules": mock_rules, "replace": True},
            device,
            specs=specs,
        )
        executed.append(mock_tool)

    nav_done = ""
    clean_nav = navigate_url.strip()
    if clean_nav and (nav_target := _resolve_navigation_tool(toolkit)) is not None:
        nav_tool, nav_arg = nav_target
        res = await toolkit.call(nav_tool, {nav_arg: clean_nav}, device)
        if not res.ok:
            raise RuntimeError(f"OSP initial navigation via {nav_tool!r} failed: {res.error or res.summary}")
        executed.append(nav_tool)
        nav_done = clean_nav
        if device is not None and callable(cap := getattr(device, "capture_screen_frame", None)):
            await cap(seq=0)

    return AppliedOspWebFixtures(
        cookies_count=len(cookies),
        storage_origins_count=len(storage_origins),
        storage_entries_count=sum(len(item["localStorage"]) for item in storage_origins),
        headers_count=len(global_headers),
        header_rules_count=len(header_rules),
        http_mock_rules_count=len(mock_rules),
        navigated_url=nav_done,
        tool_calls=tuple(executed),
    )


def _same_route(url: str, target: str) -> bool:
    if url == target:
        return True
    left, right = urllib.parse.urlsplit(url), urllib.parse.urlsplit(target)
    if left.scheme not in ("http", "https") or right.scheme not in ("http", "https"):
        return False
    return (left.path.rstrip("/") or "/") == (right.path.rstrip("/") or "/") and left.query == right.query


def strip_redundant_prenav(plan: Any, pre_navigated_url: str) -> None:
    """Drop matching initial non-reload navigate/open_url calls after pre-navigation."""
    if not pre_navigated_url:
        return
    meta_urls = getattr(getattr(plan, "meta", None), "urls", None) or {}

    def _is_redundant(call: Any) -> bool:
        if not isinstance(call, dict):
            return False
        t_low = str(call.get("tool") or "").strip().lower()
        if t_low not in ("navigate", "open_url"):
            return False
        t_args = call.get("args") if isinstance(call.get("args"), dict) else {}
        if t_args.get("reload") is True:
            return False
        raw_u = str(t_args.get("url") or "").strip()
        resolved_u = meta_urls.get(raw_u, raw_u) or pre_navigated_url
        return _same_route(resolved_u, pre_navigated_url)

    steps = getattr(plan, "steps", None)
    if getattr(plan, "setup_tools", None):
        kept_setup = [item for item in plan.setup_tools if not _is_redundant(item)]
        # Never empty the entire plan by dropping the only setup tool when no steps remain.
        if kept_setup or steps:
            plan.setup_tools = kept_setup
    if steps and _is_redundant(getattr(steps[0], "tool_call", None)):
        steps[0].tool_call = None


__all__ = [
    "AppliedOspWebFixtures",
    "apply_osp_web_fixtures",
    "derive_cookie_clear_origins",
    "load_cookie_fixtures",
    "load_http_mock_fixtures",
    "load_storage_state_fixtures",
    "parse_header_fixtures",
    "resolve_fixture_source",
    "strip_redundant_prenav",
]
