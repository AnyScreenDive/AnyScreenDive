"""Stateless JSON bridge to the upstream AppSim task definitions and verifiers.

Usage: echo '{...}' | python verify_bridge.py --action list-tasks|reset|verify
Input is JSON on stdin; output is a single JSON object on stdout.
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time

APP_SPECS = {
    "wechat": ("Wechat", "wechat", "WECHAT_TASKS", "com.example.fakewechat"),
    "ctrip": ("ctrip_sim", "ctrip", "CTRIP_TASKS", "com.example.ctrip_sim"),
    "jd": ("MyJD", "jd", "JD_TASKS", "com.example.jd_sim"),
    "eleme": ("EleMe", "eleme", "ELEME_TASKS", "com.example.eleme_sim"),
    "rednote": ("RedNote", "rednote", "RED_NOTE_TASKS", "com.example.rednote_sim"),
    "bilibili": ("Bilibili", "bilibili", "BILIBILI_TASKS", "com.example.bilibili_sim"),
    "gaode": ("Gaode", "gaode", "GAODE_TASKS", "com.example.amap_sim"),
    "music": ("Music", "music", "MUSIC_TASKS", "com.example.netease_cloud_music_sim"),
    "tencentmeeting": (
        "TencentMeeting",
        "tencentmeeting",
        "TENCENT_MEETING_TASKS",
        "com.example.tencent_meeting_sim",
    ),
    "amazon": ("Amazon", "amazon", "AMAZON_TASKS", "com.example.amazon_sim"),
    "booking": ("Booking", "booking", "BOOKING_TASKS", "com.example.booking_sim"),
    "instagram": ("Instagram", "instagram", "INSTAGRAM_TASKS", "com.example.instagram_sim"),
    "spotify": ("Spotify", "spotify", "SPOTIFY_TASKS", "com.example.myspotify"),
    "ubereats": ("UberEats", "ubereats", "UBEREATS_TASKS", "com.example.ubereats_sim"),
    "whatsapp": ("WhatsApp", "whatsapp", "WHATSAPP_TASKS", "com.example.whatsapp_sim"),
    "youtube": ("YouTube", "youtube", "YOUTUBE_TASKS", "com.example.youtube_sim"),
    "zoom": ("Zoom", "zoom", "ZOOM_TASKS", "com.example.zoom_sim"),
}

ALIASES = {
    "weixin": "wechat",
    "ctrip_sim": "ctrip",
    "myjd": "jd",
    "red_note": "rednote",
    "amap": "gaode",
    "tencent_meeting": "tencentmeeting",
    "uber_eats": "ubereats",
    "you_tube": "youtube",
}

APPSIM_SETUP_CMD = (
    "mkdir -p ~/.cache/anyscreendive-benchmarks && "
    "git clone https://github.com/Acrab-Agentic-Labs/AppSim.git "
    "~/.cache/anyscreendive-benchmarks/AppSim && "
    "python3.12 -m venv ~/.cache/anyscreendive-benchmarks/appsim-venv && "
    "~/.cache/anyscreendive-benchmarks/appsim-venv/bin/pip install -r "
    "~/.cache/anyscreendive-benchmarks/AppSim/requirements.txt && "
    "~/.cache/anyscreendive-benchmarks/appsim-venv/bin/pip install -e "
    "~/.cache/anyscreendive-benchmarks/AppSim"
)
ANSWER_EXTRACTOR_SETUP_HINT = (
    "export ANSWER_EXTRACTOR_API_KEY='<api-key>' "
    "ANSWER_EXTRACTOR_MODEL_NAME='<model-name>' "
    "(optional ANSWER_EXTRACTOR_API_BASE='<base-url>'; "
    "fallbacks: API_KEY / MODEL_NAME / API_BASE)"
)


class BridgeError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _normalize_app(raw: str) -> str:
    key = str(raw or "").strip().lower().replace("-", "_").replace(" ", "_")
    key = ALIASES.get(key, key)
    if key in APP_SPECS:
        return key
    for slug, (enum_name, _module, _attr, _pkg) in APP_SPECS.items():
        if key in {slug, enum_name.lower(), enum_name.lower().replace("_", "")}:
            return slug
    raise BridgeError("UNKNOWN_APP", f"Unknown AppSim app: {raw}")


def find_appsim_src() -> pathlib.Path:
    candidates: list[pathlib.Path] = []
    env_dir = os.getenv("ASD_APPSIM_DIR")
    if env_dir:
        candidates.append(pathlib.Path(env_dir).expanduser())
    candidates.extend(
        [
            pathlib.Path.home() / ".cache" / "anyscreendive-benchmarks" / "AppSim",
        ]
    )
    for base in candidates:
        for candidate in (base / "src", base):
            if (candidate / "appsim" / "tasks" / "__init__.py").is_file():
                return candidate.resolve()
    raise BridgeError(
        "APPSIM_NOT_FOUND",
        f"AppSim checkout not found; run: {APPSIM_SETUP_CMD} (or set ASD_APPSIM_DIR)",
    )


def ensure_appsim_importable() -> pathlib.Path:
    src = find_appsim_src()
    src_text = str(src)
    if src_text not in sys.path:
        sys.path.insert(0, src_text)
    # AppSim's tasks/__init__.py eagerly imports all 17 apps (including optional
    # uiautomator2 dependencies). Install a lightweight package shell so only the
    # requested app module is imported.
    import importlib
    import types

    if "appsim.tasks" not in sys.modules:
        appsim_pkg = importlib.import_module("appsim")
        tasks_pkg = types.ModuleType("appsim.tasks")
        tasks_pkg.__path__ = [str(src / "appsim" / "tasks")]
        tasks_pkg.__package__ = "appsim.tasks"
        sys.modules["appsim.tasks"] = tasks_pkg
        appsim_pkg.tasks = tasks_pkg
    return src


def load_app_tasks(app_key: str):
    slug = _normalize_app(app_key)
    _enum_name, module_name, attr_name, _pkg = APP_SPECS[slug]
    ensure_appsim_importable()
    import importlib

    try:
        module = importlib.import_module(f"appsim.tasks.{module_name}")
    except Exception as exc:
        raise BridgeError(
            "APPSIM_IMPORT_FAILED",
            f"Failed to import AppSim tasks for {slug}: {type(exc).__name__}: {exc}",
        ) from exc
    tasks = getattr(module, attr_name, None)
    if tasks is None:
        raise BridgeError("APPSIM_TASKS_MISSING", f"{module_name}.{attr_name} is missing")
    return slug, tasks


def _task_info(slug: str, task_index: int, tasks) -> dict:
    items = tasks.task_items
    if not isinstance(task_index, int) or task_index < 1 or task_index > len(items):
        raise BridgeError(
            "TASK_INDEX_OUT_OF_RANGE",
            f"{slug} task index {task_index} outside 1..{len(items)}",
        )
    item = items[task_index - 1]
    eval_type = item.evaluation_type
    if hasattr(eval_type, "value"):
        eval_type = eval_type.value
    numeric = []
    for category in item.numeric_reasoning_categories or []:
        numeric.append(category.value if hasattr(category, "value") else str(category))
    return {
        "app": slug,
        "appEnum": APP_SPECS[slug][0],
        "taskIndex": task_index,
        "instruction": str(item.instruction),
        "human_steps": int(item.human_steps),
        "evaluation_type": str(eval_type),
        "numeric_reasoning_categories": numeric,
        "package_name": str(tasks.package_name),
        "has_answer_schema": bool(item.answer_schema),
    }


def _collect_entries(payload: dict) -> list[tuple[str, int]]:
    entries: list[tuple[str, int]] = []
    if payload.get("all") or payload.get("app") == "all":
        for slug in APP_SPECS:
            _slug, tasks = load_app_tasks(slug)
            entries.extend((slug, index) for index in range(1, len(tasks.task_items) + 1))
        return entries
    if isinstance(payload.get("tasks"), list):
        for raw in payload["tasks"]:
            if isinstance(raw, dict):
                app = raw.get("app") or raw.get("slug")
                index = raw.get("taskIndex", raw.get("task_index", raw.get("index")))
                if app and index is not None:
                    entries.append((_normalize_app(str(app)), int(index)))
        return entries
    if isinstance(payload.get("apps"), list):
        for raw_app in payload["apps"]:
            if isinstance(raw_app, dict):
                app = raw_app.get("app") or raw_app.get("slug")
                indexes = (
                    raw_app.get("taskIndexes")
                    or raw_app.get("taskIndices")
                    or raw_app.get("task_indexes")
                    or raw_app.get("indices")
                    or []
                )
                for index in indexes:
                    entries.append((_normalize_app(str(app)), int(index)))
                if raw_app.get("taskIndex", raw_app.get("task_index")) is not None:
                    entries.append(
                        (
                            _normalize_app(str(app)),
                            int(raw_app.get("taskIndex", raw_app.get("task_index"))),
                        )
                    )
                if not indexes and raw_app.get("taskIndex", raw_app.get("task_index")) is None:
                    slug = _normalize_app(str(app))
                    _slug, tasks = load_app_tasks(slug)
                    entries.extend((slug, i) for i in range(1, len(tasks.task_items) + 1))
            else:
                slug = _normalize_app(str(raw_app))
                _slug, tasks = load_app_tasks(slug)
                entries.extend((slug, i) for i in range(1, len(tasks.task_items) + 1))
        return entries
    if payload.get("app"):
        slug = _normalize_app(str(payload["app"]))
        indexes = (
            payload.get("taskIndexes")
            or payload.get("taskIndices")
            or payload.get("task_indexes")
            or payload.get("indices")
        )
        if payload.get("taskIndex", payload.get("task_index")) is not None:
            indexes = [payload.get("taskIndex", payload.get("task_index"))]
        if not indexes:
            _slug, tasks = load_app_tasks(slug)
            entries.extend((slug, i) for i in range(1, len(tasks.task_items) + 1))
        else:
            entries.extend((slug, int(index)) for index in indexes)
    return entries


def action_list_tasks(payload: dict) -> dict:
    entries = _collect_entries(payload)
    if not entries:
        raise BridgeError("NO_TASKS_REQUESTED", "list-tasks requires app/taskIndexes/tasks/apps")
    cache: dict[str, object] = {}
    results = []
    for slug, index in entries:
        if slug not in cache:
            _slug, tasks = load_app_tasks(slug)
            cache[slug] = tasks
        results.append(_task_info(slug, index, cache[slug]))
    return {"ok": True, "count": len(results), "tasks": results}


def _adb(device_id: str, args: list[str], timeout: int = 60) -> subprocess.CompletedProcess:
    cmd = ["adb"]
    if device_id:
        cmd.extend(["-s", device_id])
    cmd.extend(args)
    try:
        return subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError as exc:
        raise BridgeError("ADB_NOT_FOUND", "adb executable not found in PATH") from exc
    except subprocess.TimeoutExpired as exc:
        raise BridgeError("ADB_TIMEOUT", f"adb timed out: {' '.join(cmd)}") from exc


def action_reset(payload: dict) -> dict:
    device_id = str(
        payload.get("deviceId") or payload.get("device_id") or payload.get("serial") or ""
    )
    if not device_id:
        raise BridgeError("DEVICE_ID_REQUIRED", "reset requires deviceId")
    package_name = str(payload.get("packageName") or payload.get("package_name") or "")
    main_activity = str(
        payload.get("mainActivity") or payload.get("main_activity") or ".MainActivity"
    )
    if not package_name and payload.get("app"):
        slug = _normalize_app(str(payload["app"]))
        package_name = APP_SPECS[slug][3]
    if not package_name:
        raise BridgeError("PACKAGE_NAME_REQUIRED", "reset requires packageName or app")
    launch = payload.get("launch", True) is not False
    settle_ms = int(payload.get("settleMs", payload.get("settle_ms", 2000)))
    if not main_activity.startswith("."):
        main_activity = f".{main_activity.split('.')[-1]}"

    clear = _adb(device_id, ["shell", "pm", "clear", package_name], timeout=30)
    clear_out = (clear.stdout or "").strip()
    if clear.returncode != 0 or "Success" not in clear_out:
        return {
            "ok": False,
            "errorCode": "PM_CLEAR_FAILED",
            "reason": clear.stderr.strip() or clear_out or f"pm clear exited {clear.returncode}",
            "packageName": package_name,
        }

    logcat = _adb(device_id, ["logcat", "-c"], timeout=15)
    logcat_ok = logcat.returncode == 0
    result = {
        "ok": True,
        "packageName": package_name,
        "mainActivity": main_activity,
        "cleared": True,
        "logcatCleared": logcat_ok,
        "launched": False,
    }
    if not launch:
        return result

    start = _adb(
        device_id,
        ["shell", "am", "start", "-W", "-n", f"{package_name}/{main_activity}"],
        timeout=40,
    )
    start_out = (start.stdout or "").strip()
    start_err = (start.stderr or "").strip()
    launched = (
        start.returncode == 0
        and "Error" not in start_err
        and "Error:" not in start_out
        and (
            "Starting: Intent" in start_out or "Status: ok" in start_out or "Complete" in start_out
        )
    )
    if launched and settle_ms > 0:
        time.sleep(settle_ms / 1000.0)
    result.update(
        {
            "launched": launched,
            "ok": launched,
            "startOutput": start_out[-1000:],
            "startStderr": start_err[-1000:],
        }
    )
    if not launched:
        result["errorCode"] = "AM_START_FAILED"
        result["reason"] = start_err or start_out or f"am start exited {start.returncode}"
    return result


def _extract_answer(item, result_payload: dict, used: str) -> None:
    if not (os.getenv("ANSWER_EXTRACTOR_API_KEY") or os.getenv("API_KEY")):
        raise BridgeError(
            "ANSWER_EXTRACTOR_UNCONFIGURED",
            "ANSWER_EXTRACTOR_API_KEY or API_KEY is not configured; "
            f"answer/hybrid tasks cannot be scored. {ANSWER_EXTRACTOR_SETUP_HINT}",
        )
    if not (os.getenv("ANSWER_EXTRACTOR_MODEL_NAME") or os.getenv("MODEL_NAME")):
        raise BridgeError(
            "ANSWER_EXTRACTOR_MODEL_MISSING",
            "ANSWER_EXTRACTOR_MODEL_NAME or MODEL_NAME is not configured; "
            f"{ANSWER_EXTRACTOR_SETUP_HINT}",
        )
    try:
        from appsim.answer_extractor import BaselineExtractor
    except Exception as exc:
        raise BridgeError(
            "ANSWER_EXTRACTOR_DEPENDENCY_MISSING",
            f"Failed to import BaselineExtractor: {type(exc).__name__}: {exc}",
        ) from exc
    try:
        extractor = BaselineExtractor()
    except Exception as exc:
        raise BridgeError("ANSWER_EXTRACTOR_INIT_FAILED", f"{type(exc).__name__}: {exc}") from exc
    extraction = extractor.extract(
        final_message=result_payload.get("final_message"),
        answer_schema=item.answer_schema,
        instruction=item.instruction,
    )
    result_payload["no_canonicalize_answer"] = extraction.no_canonicalize_answer
    result_payload["extracted_answer"] = extraction.answer
    result_payload["answer_extraction"] = extraction.model_dump()


NON_TAIL_ADAPTER_TASKS = {
    ("wechat", 16),
    ("eleme", 1),
    ("eleme", 6),
    ("eleme", 7),
    ("eleme", 9),
}


def _read_device_messages_json(device_id: str, package_name: str):
    res = _adb(device_id, ["exec-out", "run-as", package_name, "cat", "files/messages.json"], timeout=20)
    if res.returncode != 0 or not (res.stdout or "").strip():
        return None
    try:
        return json.loads(res.stdout)
    except json.JSONDecodeError:
        return None


def _normalize_exclamation(content: object) -> str:
    return str(content or "").replace("!", "！")


def _match_non_tail_event_set(slug: str, task_index: int, data: object, result_payload: dict) -> bool:
    """Event-set matching for audited upstream tasks whose official verifier checks only `[-1]`."""
    if slug == "wechat" and task_index == 16:
        if not isinstance(data, dict):
            return False
        private_map = data.get("privateChatMessages")
        if not isinstance(private_map, dict):
            return False
        checks = (
            ("user_1", "你的猫好可爱！"),
            ("user_3", "你的狗好可爱！"),
        )
        for receiver_id, expected_msg in checks:
            msgs = private_map.get(receiver_id)
            if not isinstance(msgs, list):
                return False
            target = _normalize_exclamation(expected_msg)
            found = any(
                isinstance(item, dict)
                and item.get("senderId") == "current_user"
                and _normalize_exclamation(item.get("content")) == target
                for item in msgs
            )
            if not found:
                return False
        return True

    events = data if isinstance(data, list) else ([data] if isinstance(data, dict) else [])
    events = [ev for ev in events if isinstance(ev, dict)]
    if slug == "eleme" and task_index == 1:
        extracted = result_payload.get("extracted_answer")
        if not isinstance(extracted, dict) or extracted.get("total_value") != 84:
            return False
        return any(
            ev.get("action") == "enter_coupons_page"
            and ev.get("page") == "coupons"
            and isinstance(ev.get("page_info"), dict)
            and ev["page_info"].get("title") == "红包卡券"
            and ev["page_info"].get("screen_name") == "CouponsScreen"
            for ev in events
        )
    if slug == "eleme" and task_index == 6:
        return any(
            ev.get("action") == "filter"
            and ev.get("page") == "search_result"
            and isinstance(ev.get("extra_data"), dict)
            and ev["extra_data"].get("keyword") == "烤鸡"
            and ev["extra_data"].get("price_min") == 0
            and ev["extra_data"].get("price_max") == 30
            for ev in events
        )
    if slug == "eleme" and task_index == 7:
        return any(
            ev.get("action") == "cancel_order"
            and ev.get("page") == "order"
            and isinstance(ev.get("extra_data"), dict)
            and ev["extra_data"].get("order_status") == "待接单"
            and bool(ev["extra_data"].get("cancel_reason"))
            and bool(ev["extra_data"].get("show_dialog", True))
            for ev in events
        )
    if slug == "eleme" and task_index == 9:
        return any(
            ev.get("action") == "cart_checkout_success"
            and ev.get("page") == "cart"
            and isinstance(ev.get("extra_data"), dict)
            and bool(ev["extra_data"].get("select_all", False))
            and bool(ev["extra_data"].get("entered_checkout", False))
            and bool(ev["extra_data"].get("payment_success", False))
            for ev in events
        )
    return False


def _verify_non_tail_adapter(slug: str, task_index: int, device_id: str, result_payload: dict) -> bool:
    if (slug, task_index) not in NON_TAIL_ADAPTER_TASKS:
        return False
    package_name = APP_SPECS[slug][3]
    data = _read_device_messages_json(device_id, package_name)
    if data is None:
        return False
    return _match_non_tail_event_set(slug, task_index, data, result_payload)


def action_verify(payload: dict) -> dict:
    device_id = str(
        payload.get("deviceId") or payload.get("device_id") or payload.get("serial") or ""
    )
    if not device_id:
        raise BridgeError("DEVICE_ID_REQUIRED", "verify requires deviceId")
    app_raw = payload.get("app") or payload.get("appEnum")
    if not app_raw:
        raise BridgeError("APP_REQUIRED", "verify requires app")
    slug = _normalize_app(str(app_raw))
    raw_index = payload.get("taskIndex", payload.get("task_index", payload.get("index")))
    if raw_index is None:
        raise BridgeError("TASK_INDEX_REQUIRED", "verify requires taskIndex")
    task_index = int(raw_index)
    _slug, tasks = load_app_tasks(slug)
    task_info = _task_info(slug, task_index, tasks)
    item = tasks.task_items[task_index - 1]

    raw_result = payload.get("result")
    if isinstance(raw_result, dict):
        result_payload = dict(raw_result)
    else:
        result_payload = {"final_message": str(raw_result or payload.get("finalMessage") or "")}
    if "final_message" not in result_payload and payload.get("finalMessage") is not None:
        result_payload["final_message"] = payload["finalMessage"]

    eval_type = task_info["evaluation_type"]
    cli_success = result_payload.get("success") is not False
    timed_out = bool(
        result_payload.get("timedOut")
        or result_payload.get("timed_out")
        or result_payload.get("timeout")
    )
    final_message = result_payload.get("final_message")
    has_final_message = isinstance(final_message, str) and bool(final_message.strip())
    if not cli_success and eval_type != "state":
        # State tasks are judged solely from the final device sandbox state, so they must
        # still run the official verifier even when the CLI timed out or exited non-zero.
        # Answer/hybrid tasks still need a final_message for the official extractor; when
        # it is missing there is nothing meaningful to score.
        if not (eval_type in {"answer", "hybrid"} and has_final_message):
            return {
                "ok": True,
                "passed": False,
                "metricName": "SR",
                "metricValue": 0,
                "reason": "cli execution reported success=false",
                "subMetrics": _base_sub_metrics(
                    task_info,
                    False,
                    False,
                    cli_success=cli_success,
                    timed_out=timed_out,
                ),
            }

    extraction_used = eval_type in {"answer", "hybrid"} and bool(item.answer_schema)
    extraction_ok = True
    if extraction_used:
        try:
            _extract_answer(item, result_payload, eval_type)
        except BridgeError as exc:
            return {
                "ok": False,
                "passed": False,
                "metricName": "SR",
                "metricValue": 0,
                "errorCode": exc.code,
                "error": {"code": exc.code, "message": exc.message},
                "reason": f"{exc.code}: {exc.message}",
                "subMetrics": _base_sub_metrics(
                    task_info,
                    True,
                    False,
                    cli_success=cli_success,
                    timed_out=timed_out,
                ),
            }
        extraction_info = result_payload.get("answer_extraction") or {}
        extraction_ok = bool(extraction_info.get("success", True))

    backup_dir = payload.get("backupDir") or payload.get("backup_dir")
    temp_dir = None
    if not backup_dir:
        temp_dir = tempfile.mkdtemp(prefix="appsim-verify-")
        backup_dir = temp_dir
    else:
        pathlib.Path(backup_dir).mkdir(parents=True, exist_ok=True)

    try:
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                raw_verify = item.verify_func(
                    device_id=device_id,
                    result=result_payload,
                    backup_dir=str(backup_dir),
                )
        except Exception as exc:
            return {
                "ok": False,
                "passed": False,
                "metricName": "SR",
                "metricValue": 0,
                "errorCode": "VERIFY_FUNCTION_FAILED",
                "error": {
                    "code": "VERIFY_FUNCTION_FAILED",
                    "message": f"{type(exc).__name__}: {exc}",
                },
                "reason": f"verify_func raised {type(exc).__name__}: {exc}",
                "subMetrics": _base_sub_metrics(
                    task_info,
                    extraction_used,
                    extraction_ok,
                    cli_success=cli_success,
                    timed_out=timed_out,
                ),
            }
    finally:
        if temp_dir:
            shutil.rmtree(temp_dir, ignore_errors=True)

    passed = raw_verify is True
    non_tail_adapter_used = False
    if not passed and (slug, task_index) in NON_TAIL_ADAPTER_TASKS:
        if _verify_non_tail_adapter(slug, task_index, device_id, result_payload):
            passed = True
            non_tail_adapter_used = True
    sub_metrics = _base_sub_metrics(
        task_info,
        extraction_used,
        extraction_ok,
        cli_success=cli_success,
        timed_out=timed_out,
    )
    if non_tail_adapter_used:
        sub_metrics["nonTailAdapterUsed"] = True
    cli_suffix_parts = []
    if not cli_success:
        cli_suffix_parts.append("cliSuccess=false")
    if timed_out:
        cli_suffix_parts.append("timedOut=true")
    cli_suffix = f" ({', '.join(cli_suffix_parts)})" if cli_suffix_parts else ""
    if non_tail_adapter_used:
        reason = "non-tail event-set adapter returned True" + cli_suffix
    else:
        reason = ("official verifier returned True" if passed else "official verifier returned False") + cli_suffix
        if not passed and raw_verify is not False and raw_verify is not None:
            reason = f"official verifier returned non-boolean: {raw_verify!r}{cli_suffix}"
    return {
        "ok": True,
        "passed": passed,
        "metricName": "SR",
        "metricValue": 1 if passed else 0,
        "reason": reason,
        "subMetrics": sub_metrics,
    }


def _base_sub_metrics(
    task_info: dict,
    extraction_used: bool,
    extraction_ok: bool,
    cli_success: bool = True,
    timed_out: bool = False,
) -> dict:
    return {
        "app": task_info["app"],
        "appEnum": task_info["appEnum"],
        "taskIndex": task_info["taskIndex"],
        "packageName": task_info["package_name"],
        "evaluationType": task_info["evaluation_type"],
        "humanSteps": task_info["human_steps"],
        "numericReasoningCategories": ",".join(task_info["numeric_reasoning_categories"]),
        "extractionUsed": extraction_used,
        "extractionSuccess": extraction_ok,
        "cliSuccess": bool(cli_success),
        "timedOut": bool(timed_out),
    }


def _dispatch(action: str, payload: dict) -> dict:
    if action == "list-tasks":
        return action_list_tasks(payload)
    if action == "reset":
        return action_reset(payload)
    if action == "verify":
        return action_verify(payload)
    raise BridgeError("UNKNOWN_ACTION", f"Unsupported action: {action}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Stateless AppSim verify bridge")
    parser.add_argument("--action", required=True, choices=["list-tasks", "reset", "verify"])
    args = parser.parse_args(argv)
    raw = sys.stdin.read().strip()
    try:
        payload = json.loads(raw) if raw else {}
        if not isinstance(payload, dict):
            raise BridgeError("INVALID_PAYLOAD", "stdin JSON must be an object")
    except json.JSONDecodeError as exc:
        print(json.dumps({"ok": False, "errorCode": "INVALID_JSON", "reason": str(exc)}))
        return 0
    try:
        response = _dispatch(args.action, payload)
    except BridgeError as exc:
        response = {
            "ok": False,
            "errorCode": exc.code,
            "error": {"code": exc.code, "message": exc.message},
            "reason": exc.message,
        }
    except Exception as exc:
        response = {
            "ok": False,
            "errorCode": "BRIDGE_INTERNAL_ERROR",
            "error": {"code": "BRIDGE_INTERNAL_ERROR", "message": f"{type(exc).__name__}: {exc}"},
            "reason": f"{type(exc).__name__}: {exc}",
        }
    print(json.dumps(response, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
