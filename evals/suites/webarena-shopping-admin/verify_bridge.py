#!/usr/bin/env python3
"""Stateless JSON bridge for the official ServiceNow/webarena-verified evaluator.

Usage:
    python verify_bridge.py --action list-tasks < input.json
    python verify_bridge.py --action verify < input.json

The script imports ``webarena_verified`` lazily so environments without the
upstream package still receive a structured error instead of an import crash.
"""

from __future__ import annotations

import argparse
import json
import logging
import re
import sys
from contextlib import suppress
from pathlib import Path
from typing import Any
from urllib.parse import urlparse, urlunparse

DEFAULT_BASE_URL = "http://localhost:7780/admin"
VALID_STATUSES = {
    "SUCCESS",
    "NOT_FOUND_ERROR",
    "ACTION_NOT_ALLOWED_ERROR",
    "PERMISSION_DENIED_ERROR",
    "DATA_VALIDATION_ERROR",
    "UNKNOWN_ERROR",
}
TASK_TYPE_ALIASES = {
    "retrieve": "RETRIEVE",
    "retrieval": "RETRIEVE",
    "read": "RETRIEVE",
    "query": "RETRIEVE",
    "mutate": "MUTATE",
    "mutation": "MUTATE",
    "write": "MUTATE",
    "update": "MUTATE",
    "delete": "MUTATE",
    "create": "MUTATE",
    "navigate": "NAVIGATE",
    "navigation": "NAVIGATE",
    "goto": "NAVIGATE",
}


def _emit(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, default=str))
    sys.stdout.write("\n")
    sys.stdout.flush()


def _not_installed() -> dict[str, Any]:
    return {
        "ok": False,
        "error": "webarena_verified_not_installed",
        "hint": (
            "Install the official evaluator in a Python 3.12 venv "
            "(pip install webarena-verified) and point ASD_WAV_PYTHON at that interpreter."
        ),
    }


def _load_api() -> dict[str, Any] | None:
    try:
        from webarena_verified.api import WebArenaVerified
        from webarena_verified.types.config import EnvironmentConfig, WebArenaVerifiedConfig
        from webarena_verified.types.task import WebArenaSite
    except ImportError:
        return None
    return {
        "WebArenaVerified": WebArenaVerified,
        "EnvironmentConfig": EnvironmentConfig,
        "WebArenaVerifiedConfig": WebArenaVerifiedConfig,
        "WebArenaSite": WebArenaSite,
    }


def _dump_model(value: Any) -> Any:
    if isinstance(value, dict):
        return value
    if hasattr(value, "model_dump"):
        return value.model_dump()
    return value


def _to_camel_task_meta(task: Any, task_id: int) -> dict[str, Any]:
    eval_cfgs = [_dump_model(cfg) for cfg in task.eval]
    eval_types = [str(cfg.get("evaluator")) for cfg in eval_cfgs if cfg.get("evaluator")]
    agent_cfg = next((cfg for cfg in eval_cfgs if cfg.get("evaluator") == "AgentResponseEvaluator"), {})
    expected = agent_cfg.get("expected") or {}
    results_schema = agent_cfg.get("results_schema")
    sites = [str(getattr(site, "value", site)) for site in task.sites]
    meta: dict[str, Any] = {
        "taskId": task_id,
        "intent": str(task.intent),
        "sites": sites,
        "startUrls": [str(url) for url in task.start_urls],
        "evalTypes": eval_types,
        "taskType": str(expected.get("task_type") or "").lower() or None,
        "expectedStatus": expected.get("status"),
    }
    if isinstance(results_schema, dict):
        meta["resultsSchema"] = results_schema
    return meta


def action_list_tasks(payload: dict[str, Any]) -> dict[str, Any]:
    api = _load_api()
    if api is None:
        return _not_installed()
    raw_ids = payload.get("taskIds", payload.get("task_ids", payload.get("ids")))
    if not isinstance(raw_ids, list) or not raw_ids:
        return {"ok": False, "error": "task_ids_required", "hint": "Pass a non-empty taskIds array."}
    wa = api["WebArenaVerified"]()
    tasks: list[dict[str, Any]] = []
    for raw_id in raw_ids:
        try:
            task_id = int(raw_id)
        except (TypeError, ValueError):
            tasks.append({"taskId": raw_id, "error": "invalid_task_id"})
            continue
        try:
            task = wa.get_task(task_id)
            tasks.append(_to_camel_task_meta(task, task_id))
        except Exception as exc:
            tasks.append({"taskId": task_id, "error": str(exc)})
    return {"ok": True, "tasks": tasks}


def _iter_balanced_objects(text: str) -> list[str]:
    results: list[str] = []
    depth = 0
    start = -1
    in_string = False
    escaped = False
    for idx, ch in enumerate(text):
        if in_string:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            continue
        if ch == '"':
            in_string = True
        elif ch == "{":
            if depth == 0:
                start = idx
            depth += 1
        elif ch == "}" and depth > 0:
            depth -= 1
            if depth == 0 and start >= 0:
                results.append(text[start : idx + 1])
                start = -1
    return results


def _pick_response_object(candidates: list[Any]) -> dict[str, Any] | None:
    fallback: dict[str, Any] | None = None
    for value in candidates:
        if not isinstance(value, dict):
            continue
        if any(key in value for key in ("task_type", "performed_operation", "taskType")) and "status" in value:
            return value
        if "status" in value or "retrieved_data" in value:
            fallback = value
    return fallback


def extract_json_object(text: str) -> dict[str, Any] | None:
    if not isinstance(text, str):
        return None
    stripped = text.strip()
    if not stripped:
        return None
    direct: list[Any] = []
    with suppress(json.JSONDecodeError):
        direct.append(json.loads(stripped))
    for match in re.finditer(r"```(?:json)?\s*\n?(.*?)\n?```", stripped, re.DOTALL | re.IGNORECASE):
        block = match.group(1).strip()
        with suppress(json.JSONDecodeError):
            direct.append(json.loads(block))
    picked = _pick_response_object(direct)
    if picked is not None:
        return picked
    object_candidates: list[Any] = []
    for chunk in _iter_balanced_objects(stripped):
        try:
            object_candidates.append(json.loads(chunk))
        except json.JSONDecodeError:
            continue
    return _pick_response_object(object_candidates)


def normalize_agent_response(assistant_text: Any, structured_response: Any) -> Any:
    obj: dict[str, Any] | None = None
    if isinstance(structured_response, dict):
        obj = dict(structured_response)
    elif isinstance(structured_response, str):
        obj = extract_json_object(structured_response)
    if obj is None and isinstance(assistant_text, str):
        obj = extract_json_object(assistant_text)
    if obj is None:
        if isinstance(assistant_text, str) and assistant_text.strip():
            return assistant_text
        return None
    for wrapper in ("response", "final_response", "final_answer", "answer", "result", "data"):
        nested = obj.get(wrapper)
        if isinstance(nested, dict) and any(key in nested for key in ("task_type", "performed_operation", "status")):
            obj = dict(nested)
            break
        if isinstance(nested, str):
            nested_obj = extract_json_object(nested)
            if nested_obj is not None:
                obj = nested_obj
                break

    raw_task_type = (
        obj.get("task_type")
        or obj.get("performed_operation")
        or obj.get("taskType")
        or obj.get("operation")
        or obj.get("action")
    )
    if isinstance(raw_task_type, str) and raw_task_type.strip():
        lowered = raw_task_type.strip().lower()
        obj["task_type"] = TASK_TYPE_ALIASES.get(lowered, raw_task_type.strip().upper())

    raw_status = obj.get("status") or obj.get("outcome") or obj.get("task_status")
    if isinstance(raw_status, str) and raw_status.strip():
        status = re.sub(r"[\s-]+", "_", raw_status.strip().upper())
        if status == "NOT_FOUND":
            status = "NOT_FOUND_ERROR"
        elif status in {"ACTION_NOT_ALLOWED", "NOT_ALLOWED"}:
            status = "ACTION_NOT_ALLOWED_ERROR"
        elif status in {"PERMISSION_DENIED", "FORBIDDEN"}:
            status = "PERMISSION_DENIED_ERROR"
        elif status in {"VALIDATION_ERROR", "DATA_VALIDATION"}:
            status = "DATA_VALIDATION_ERROR"
        elif status not in VALID_STATUSES and "NOT_FOUND" in status:
            status = "NOT_FOUND_ERROR"
        elif status not in VALID_STATUSES and "ALLOWED" in status:
            status = "ACTION_NOT_ALLOWED_ERROR"
        obj["status"] = status

    if "retrieved_data" not in obj:
        for alt_key in ("retrievedData", "data", "results", "result", "answer", "value"):
            if alt_key in obj:
                obj["retrieved_data"] = obj[alt_key]
                break
    if obj.get("task_type") == "RETRIEVE" and "retrieved_data" in obj:
        retrieved = obj["retrieved_data"]
        if retrieved is not None and not isinstance(retrieved, list):
            obj["retrieved_data"] = [retrieved]
    return obj


def _normalize_base_url(raw: Any) -> str:
    base = str(raw or DEFAULT_BASE_URL).strip().rstrip("/")
    parsed = urlparse(base)
    if not parsed.scheme or not parsed.netloc:
        return DEFAULT_BASE_URL
    if not parsed.path or parsed.path == "/":
        base = f"{parsed.scheme}://{parsed.netloc}/admin"
    return base


def _candidate_environment_urls(base_url: str) -> list[str]:
    urls = [base_url]
    parsed = urlparse(base_url)
    host = parsed.hostname or ""
    alt_host = "localhost" if host == "127.0.0.1" else "127.0.0.1" if host == "localhost" else ""
    if alt_host:
        netloc = f"{alt_host}:{parsed.port}" if parsed.port else alt_host
        alt = urlunparse(parsed._replace(netloc=netloc))
        if alt not in urls:
            urls.append(alt)
    return urls


def _enum_value(value: Any) -> str:
    return str(getattr(value, "value", value))


def _extract_failure_reason(result: Any) -> str:
    if getattr(result, "error_msg", None):
        return str(result.error_msg)
    messages: list[str] = []
    for evaluator_result in getattr(result, "evaluators_results", ()) or ():
        for assertion in getattr(evaluator_result, "assertions", ()) or ():
            status = _enum_value(getattr(assertion, "status", ""))
            if status != "failure":
                continue
            name = getattr(assertion, "assertion_name", "assertion")
            details = getattr(assertion, "assertion_msgs", ()) or ()
            detail_text = "; ".join(str(item) for item in details)
            messages.append(f"{name}: {detail_text}" if detail_text else str(name))
        if getattr(evaluator_result, "error_msg", None):
            messages.append(str(evaluator_result.error_msg))
    return " | ".join(messages[:4])


def action_verify(payload: dict[str, Any]) -> dict[str, Any]:
    api = _load_api()
    if api is None:
        return _not_installed()
    raw_task_id = payload.get("taskId", payload.get("task_id"))
    try:
        task_id = int(raw_task_id)
    except (TypeError, ValueError):
        return {"ok": False, "passed": False, "score": 0.0, "metricName": "SR", "error": "invalid_task_id"}
    har_raw = payload.get("harPath", payload.get("har_path"))
    if not har_raw:
        return {
            "ok": False,
            "passed": False,
            "score": 0.0,
            "metricName": "SR",
            "error": "har_path_required",
            "reason": "harPath is required for official deterministic verification.",
        }
    har_path = Path(str(har_raw))
    if not har_path.is_file():
        return {
            "ok": False,
            "passed": False,
            "score": 0.0,
            "metricName": "SR",
            "error": "har_not_found",
            "reason": f"HAR file does not exist: {har_path}",
        }
    assistant_text = payload.get("assistantText", payload.get("assistant_text", ""))
    structured = payload.get("structuredResponse", payload.get("structured_response"))
    normalized = normalize_agent_response(assistant_text, structured)
    base_url = _normalize_base_url(payload.get("baseUrl", payload.get("base_url")))
    try:
        env_config = api["EnvironmentConfig"](
            urls=_candidate_environment_urls(base_url),
            active_url_idx=0,
            use_header_login=True,
        )
        config = api["WebArenaVerifiedConfig"](
            environments={api["WebArenaSite"].SHOPPING_ADMIN: env_config},
        )
        evaluator = api["WebArenaVerified"](config=config)
        result = evaluator.evaluate_task(
            task_id=task_id,
            agent_response=normalized,
            network_trace=har_path,
        )
    except Exception as exc:
        return {
            "ok": False,
            "passed": False,
            "score": 0.0,
            "metricName": "SR",
            "error": "evaluation_exception",
            "reason": str(exc),
        }

    status = _enum_value(result.status)
    score = float(result.score)
    sub_metrics: dict[str, Any] = {
        "status": status,
        "score": score,
        "taskId": task_id,
        "responseParsed": isinstance(normalized, dict),
        "agentResponseNormalized": json.dumps(normalized, ensure_ascii=False, default=str)[:2_000],
    }
    for evaluator_result in getattr(result, "evaluators_results", ()) or ():
        name = str(getattr(evaluator_result, "evaluator_name", "evaluator"))
        prefix = "agentResponse" if name == "AgentResponseEvaluator" else "networkEvent" if name == "NetworkEventEvaluator" else name
        sub_metrics[f"{prefix}Status"] = _enum_value(getattr(evaluator_result, "status", ""))
        sub_metrics[f"{prefix}Score"] = float(getattr(evaluator_result, "score", 0.0))
    passed = status == "success" and score >= 1.0
    reason = "" if passed else _extract_failure_reason(result)
    return {
        "ok": True,
        "passed": passed,
        "score": score,
        "metricName": "SR",
        "subMetrics": sub_metrics,
        "reason": reason,
        "status": status,
        "taskId": task_id,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="ServiceNow/webarena-verified JSON bridge")
    parser.add_argument("--action", choices=["list-tasks", "verify"], required=True)
    args = parser.parse_args(argv)
    logging.basicConfig(stream=sys.stderr, level=logging.ERROR)
    try:
        raw_stdin = sys.stdin.read()
        payload = json.loads(raw_stdin) if raw_stdin.strip() else {}
    except json.JSONDecodeError as exc:
        _emit({"ok": False, "error": "invalid_json", "reason": str(exc)})
        return 0
    if not isinstance(payload, dict):
        _emit({"ok": False, "error": "invalid_request", "reason": "stdin JSON must be an object"})
        return 0
    if args.action == "list-tasks":
        _emit(action_list_tasks(payload))
    else:
        _emit(action_verify(payload))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
