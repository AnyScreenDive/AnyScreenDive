"""Set-based non-tail event adapters for audited upstream AppSim tasks.

Prevents false negatives when an agent performs extra read/navigation clicks after
completing the target action, or when upstream verifiers check only `events[-1]`.
"""

from __future__ import annotations

import json
import math
import re
from typing import Callable

TOLERANCE = 1.5
EXPECTED_ENDED_MEETING_MINUTES = 78.0
MEETING_11_ID = "meeting_3d7e91"
_APPLE_DETAIL_FOLLOWERS_RE = re.compile(r"2\.5\s*亿|250\s*[mM](?![A-Za-z])|25000\s*万|250[,_]?000[,_]?000")
_HUAWEI_DETAIL_FOLLOWERS_RE = re.compile(r"2\.3\s*亿|230\s*[mM](?![A-Za-z])|23000\s*万|230[,_]?000[,_]?000")

NON_TAIL_ADAPTER_TASKS = {
    ("wechat", 16),
    ("eleme", 1),
    ("eleme", 6),
    ("eleme", 7),
    ("eleme", 9),
    ("eleme", 12),
    ("eleme", 13),
    ("eleme", 15),
}

ANSWER_COMPAT_ADAPTER_TASKS = {
    ("jd", 11),
    ("jd", 33),
}

STRICT_OVERRIDE_ADAPTER_TASKS = {
    ("eleme", 1),
    ("jd", 9),
    ("jd", 33),
    ("tencentmeeting", 11),
    ("tencentmeeting", 18),
}


def _normalize_punct(content: object) -> str:
    return (
        str(content or "")
        .strip()
        .replace("!", "！")
        .replace(",", "，")
        .replace("?", "？")
    )


def _match_non_tail_event_set(
    slug: str, task_index: int, data: object, result_payload: dict
) -> bool:
    """Event-set matching for audited upstream tasks whose official verifier checks only trailing records."""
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
            target = _normalize_punct(expected_msg)
            found = any(
                isinstance(item, dict)
                and item.get("senderId") == "current_user"
                and _normalize_punct(item.get("content")) == target
                for item in msgs
            )
            if not found:
                return False
        return True

    events = data if isinstance(data, list) else ([data] if isinstance(data, dict) else [])
    events = [ev for ev in events if isinstance(ev, dict)]

    if slug == "eleme" and task_index == 1:
        extracted = result_payload.get("extracted_answer")
        if not isinstance(extracted, dict):
            return False
        raw_total = extracted.get("total_value")
        if (
            isinstance(raw_total, bool)
            or not isinstance(raw_total, (int, float))
            or not math.isfinite(float(raw_total))
            or abs(float(raw_total) - 81.0) >= 0.01
        ):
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

    if slug == "eleme" and task_index == 12:
        return any(
            ev.get("action") == "complete_order"
            and ev.get("page") == "checkout"
            and isinstance(ev.get("extra_data"), dict)
            and (
                "肯德基" in str(ev["extra_data"].get("search_query") or "")
                or "kfc" in str(ev["extra_data"].get("search_query") or "").lower()
            )
            and bool(ev["extra_data"].get("added_to_cart", False))
            and bool(ev["extra_data"].get("used_coupon", False))
            and bool(ev["extra_data"].get("payment_success", False))
            for ev in events
        )

    if slug == "eleme" and task_index == 13:
        target_msg = _normalize_punct("出了什么情况，怎么还没到").rstrip("？?！!。.")
        return any(
            ev.get("action") == "send_message"
            and ev.get("page") == "chat"
            and isinstance(ev.get("extra_data"), dict)
            and ev["extra_data"].get("recipient_type") == "rider"
            and ev["extra_data"].get("order_status") == "配送中"
            and _normalize_punct(ev["extra_data"].get("message")).rstrip("？?！!。.") == target_msg
            for ev in events
        )

    if slug == "eleme" and task_index == 15:
        return any(
            ev.get("action") == "add_address"
            and ev.get("page") == "address"
            and isinstance(ev.get("extra_data"), dict)
            and "华中师范大学元宝山学生公寓二期" in str(ev["extra_data"].get("address", ""))
            and ev["extra_data"].get("name") == "于骁"
            and ev["extra_data"].get("phone") == "13022222222"
            and ev["extra_data"].get("tag") == "学校"
            and "613" in str(ev["extra_data"].get("detail_address", ""))
            for ev in events
        )

    return False


def verify_non_tail_adapter(
    slug: str,
    task_index: int,
    device_id: str,
    package_name: str,
    result_payload: dict,
    adb_runner: Callable,
) -> bool:
    if (slug, task_index) not in NON_TAIL_ADAPTER_TASKS:
        return False
    res = adb_runner(
        device_id,
        ["exec-out", "run-as", package_name, "cat", "files/messages.json"],
        timeout=20,
    )
    if res.returncode != 0 or not (res.stdout or "").strip():
        return False
    try:
        data = json.loads(res.stdout)
    except json.JSONDecodeError:
        return False
    return _match_non_tail_event_set(slug, task_index, data, result_payload)


def verify_jd_cart_total(cart_items: object, result_payload: dict) -> bool:
    """Numeric float check (`abs(a - b) < 0.01`) replacing upstream substring containment."""
    if not isinstance(cart_items, list):
        return False
    expected = 0.0
    for item in cart_items:
        if not isinstance(item, dict):
            return False
        price = item.get("price", 0)
        qty = item.get("quantity", 0)
        if isinstance(price, bool) or isinstance(qty, bool):
            return False
        if not isinstance(price, (int, float)) or not isinstance(qty, (int, float)):
            return False
        expected += float(price) * float(qty)
    extracted = result_payload.get("extracted_answer")
    if not isinstance(extracted, dict):
        return False
    raw_total = extracted.get("total_price")
    if isinstance(raw_total, bool) or not isinstance(raw_total, (int, float)):
        return False
    val = float(raw_total)
    return math.isfinite(val) and abs(val - expected) < 0.01


def verify_tencentmeeting_all_muted(
    participants: object, meeting_id: str = MEETING_11_ID
) -> bool:
    """Strict boolean check requiring every participant in `meeting_id` to have `isMuted is True`."""
    if not isinstance(participants, list):
        return False
    matched = [
        p for p in participants if isinstance(p, dict) and p.get("meetingId") == meeting_id
    ]
    if not matched:
        return False
    return all(p.get("isMuted") is True for p in matched)


def verify_tencentmeeting_avg_duration(
    meetings_data: object,
    result_payload: dict,
    *,
    expected_minutes: float = EXPECTED_ENDED_MEETING_MINUTES,
    tolerance: float = TOLERANCE,
) -> bool:
    """Checks ended-meeting average duration with tightened `TOLERANCE = 1.5` minutes."""
    if not isinstance(meetings_data, list):
        return False
    durations = []
    max_minutes = 24 * 60
    for meeting in meetings_data:
        if not isinstance(meeting, dict) or meeting.get("status") != "ENDED":
            continue
        start = meeting.get("startTime")
        end = meeting.get("endTime")
        if (
            isinstance(start, bool)
            or isinstance(end, bool)
            or not isinstance(start, (int, float))
            or not isinstance(end, (int, float))
        ):
            continue
        if start and end:
            dur = (float(end) - float(start)) / (1000.0 * 60.0)
            if 0 < dur <= max_minutes:
                durations.append(dur)
    if not durations:
        return False
    avg_duration = sum(durations) / len(durations)
    if abs(avg_duration - expected_minutes) > tolerance:
        return False
    extracted = result_payload.get("extracted_answer")
    if not isinstance(extracted, dict):
        return False
    ans_val = extracted.get("average_minutes")
    if isinstance(ans_val, bool) or not isinstance(ans_val, (int, float)):
        return False
    val = float(ans_val)
    return math.isfinite(val) and abs(val - avg_duration) <= tolerance


def _read_device_json(
    device_id: str, package_name: str, rel_path: str, adb_runner: Callable
) -> object | None:
    res = adb_runner(
        device_id,
        ["exec-out", "run-as", package_name, "cat", rel_path],
        timeout=20,
    )
    if res.returncode != 0 or not (res.stdout or "").strip():
        return None
    try:
        return json.loads(res.stdout)
    except json.JSONDecodeError:
        return None


def verify_strict_override_adapter(
    slug: str,
    task_index: int,
    device_id: str,
    package_name: str,
    result_payload: dict,
    adb_runner: Callable,
) -> bool:
    """Authoritative strict verifiers for audited tasks whose upstream eval_*.py has known bugs."""
    if slug == "eleme" and task_index == 1:
        data = _read_device_json(device_id, package_name, "files/messages.json", adb_runner)
        return data is not None and _match_non_tail_event_set(slug, task_index, data, result_payload)
    if slug == "jd" and task_index == 9:
        data = _read_device_json(device_id, package_name, "files/persistent_data/cart_items.json", adb_runner)
        return data is not None and verify_jd_cart_total(data, result_payload)
    if slug == "jd" and task_index == 33:
        return verify_answer_compat_adapter(slug, task_index, result_payload)
    if slug == "tencentmeeting" and task_index == 11:
        data = _read_device_json(device_id, package_name, "files/meeting_participants.json", adb_runner)
        return data is not None and verify_tencentmeeting_all_muted(data)
    if slug == "tencentmeeting" and task_index == 18:
        data = _read_device_json(device_id, package_name, "files/meetings.json", adb_runner)
        return data is not None and verify_tencentmeeting_avg_duration(data, result_payload)
    return False


def verify_answer_compat_adapter(
    slug: str, task_index: int, result_payload: dict
) -> bool:
    """Reconciles known upstream seed ambiguities for answer-only AppSim tasks."""
    if (slug, task_index) not in ANSWER_COMPAT_ADAPTER_TASKS:
        return False
    extracted = result_payload.get("extracted_answer")
    final_msg = str(result_payload.get("final_message") or "").strip()

    if slug == "jd" and task_index == 11:
        # C20251021001 holds 2 support text bubbles + 1 system notice bubble.
        if isinstance(extracted, dict):
            vals = [v for v in extracted.values() if isinstance(v, (int, float)) and not isinstance(v, bool)]
            if vals:
                return all(float(v) in (2.0, 3.0) for v in vals)
        if final_msg:
            nums = [int(n) for n in re.findall(r"\b\d+\b", final_msg)]
            return len(nums) == 1 and nums[0] in (2, 3)
        return False

    if slug == "jd" and task_index == 33:
        # Store detail pages show Apple 2.5亿 (250M) > Huawei 2.3亿 (230M).
        # Reject blind guesses: require Apple as sole winner plus both observed counts.
        candidates = []
        if isinstance(extracted, dict):
            candidates.extend(str(v) for v in extracted.values() if isinstance(v, str) and v.strip())
        if not candidates and final_msg:
            candidates.append(final_msg)
        winner_text = " ".join(candidates).lower()
        has_huawei = "华为" in winner_text or "huawei" in winner_text
        has_apple = "apple" in winner_text or "苹果" in winner_text
        if not (has_apple and not has_huawei):
            return False
        evidence_text = f"{final_msg} {' '.join(candidates)}"
        return bool(
            _APPLE_DETAIL_FOLLOWERS_RE.search(evidence_text)
            and _HUAWEI_DETAIL_FOLLOWERS_RE.search(evidence_text)
        )

    return False
