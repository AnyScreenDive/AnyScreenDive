"""Set-based non-tail event adapters for audited upstream AppSim tasks.

Prevents false negatives when an agent performs extra read/navigation clicks after
completing the target action, or when upstream verifiers check only `events[-1]`.
"""

from __future__ import annotations

import json
from typing import Callable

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

    if slug == "eleme" and task_index == 12:
        return any(
            ev.get("action") == "complete_order"
            and ev.get("page") == "checkout"
            and isinstance(ev.get("extra_data"), dict)
            and ev["extra_data"].get("search_query") == "肯德基"
            and bool(ev["extra_data"].get("added_to_cart", False))
            and bool(ev["extra_data"].get("used_coupon", False))
            and bool(ev["extra_data"].get("selected_max_coupon", False))
            and bool(ev["extra_data"].get("payment_success", False))
            for ev in events
        )

    if slug == "eleme" and task_index == 13:
        target_msg = _normalize_punct("出了什么情况，怎么还没到")
        return any(
            ev.get("action") == "send_message"
            and ev.get("page") == "chat"
            and isinstance(ev.get("extra_data"), dict)
            and ev["extra_data"].get("recipient_type") == "rider"
            and ev["extra_data"].get("order_status") == "配送中"
            and _normalize_punct(ev["extra_data"].get("message")) == target_msg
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
