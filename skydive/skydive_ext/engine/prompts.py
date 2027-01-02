"""Mobile system prompt and per-step execution prompt builders (pure executor, ZERO assert_spec)."""

from __future__ import annotations

from skydive_ext.devices.protocol import DevicePlatform

_OS_LABELS = {"ios": "iOS", "harmony": "HarmonyOS", "macos": "macOS", "desktop": "Desktop", "web": "Web browser"}
_NAV_RULES = {
    "ios": "iOS navigation: iOS has NO hardware back key — tap the top-left '<' / close button inside the page or emit `press back` to perform a left-edge swipe.",
    "harmony": "HarmonyOS navigation: HarmonyOS uses gesture navigation (no hardware back key and no 3-button system bar) — tap the top-left '<' / close button inside the page or emit `press back` to perform a left-edge swipe; the thin bottom indicator bar is system gesture only.",
    "macos": "macOS navigation: use explicit window buttons, app menus, or shortcuts inside the target app.",
    "desktop": "Desktop navigation: use explicit window buttons, menus, taskbar/dock controls, links, or shortcuts inside the target window; do NOT assume a mobile navigation bar.",
    "web": "Web browser navigation: there is NO mobile system navigation bar — interact directly with in-page links, tabs, buttons, and menus, and use `press back` for browser history back.",
}
_ANDROID_NAV = {
    "normalized": "Android navigation bar warning: the bottom-most OS system navigation bar (◁ ○ □) is NEVER the app tab bar — app bottom tabs sit strictly above it. Use `press back` for system back.",
    "pixel": "Android navigation bar warning: the bottom-most OS system navigation bar (◁ ○ □) is NEVER the app tab bar — app bottom tabs sit strictly above it. Use `press back` for system back.",
}
_WEB_READINESS = (
    "Judge screen readiness strictly from the live screenshot: post-action network & visible-image settle runs automatically after every action. "
    'When the live screenshot already shows rendered content, proceed directly to the next action or `done "ok"` — do NOT emit precautionary `wait 600`; '
    "only emit `wait 600` when the live screenshot visibly shows an active loading spinner, skeleton placeholder, or blank container."
)
_DESKTOP_READINESS = (
    "Judge window readiness strictly from the live screenshot: if a transition, loading spinner, or blank window is still rendering — "
    "or the current step asks to wait/observe for an async update — emit `wait 600` until the expected content is visible."
)
_MOBILE_READINESS = (
    "Judge screen readiness strictly from the live screenshot: if a transition, loading spinner, or skeleton placeholder is still rendering — "
    "or the current step asks to wait/observe for an async update — emit `wait 600` until the expected content is visible."
)
_DESKTOP_PLATFORMS = frozenset({"web", "desktop", "macos"})
_COMMON_HEAD = ("click X Y", "double_click X Y", "long_press X Y", "drag X1 Y1 X2 Y2")
_DESKTOP_MID = ("scroll X Y DX DY", "move X Y", 'type "text"', "clear_text", "press back", "press enter", "press escape")
_MOBILE_MID = ("swipe up", "swipe down", "swipe left", "swipe right", 'type "text"', "clear_text", "press back", "press enter", "press home", 'open_app "Package"')
_COMMON_TAIL = ("app_tool tool_name key=value", "wait 600", 'done "ok"', 'unreachable "brief reason"')
SYSTEM_ALERT_TOOL_INSTRUCTIONS = (
    "- app_tool inspect_system_alert  (read-only check for an out-of-band OS system alert and its exact button labels)\n"
    '- app_tool dismiss_system_alert button="<exact>" [expected_alert_text="<text>"]  (explicitly click the chosen OS system alert button and verify dismissal)'
)


def _fast_action_commands(platform: DevicePlatform, has_urls: bool) -> str:
    url_cmds = ("open_url URL1",) if has_urls else ()
    cmds = (
        (*_COMMON_HEAD, *_DESKTOP_MID, *url_cmds, *_COMMON_TAIL)
        if platform in _DESKTOP_PLATFORMS
        else (*_COMMON_HEAD, *_MOBILE_MID, *url_cmds, "relaunch", *_COMMON_TAIL)
    )
    return "".join(f"   {c}\n" for c in cmds)


def build_mobile_system_prompt(
    platform: DevicePlatform = "android", coord_space: str = "pixel", *,
    toolkit_instructions: str = "", urls: dict[str, str] | None = None,
    supports_system_alert: bool | None = None,
) -> str:
    """Build the immutable Message 0 system prompt for mobile/web pure-execution runs."""
    from skydive_ext.extensions import get_active_extension, invoke_flexible

    ph = get_active_extension().prompt_hooks
    os_label = _OS_LABELS.get(platform, "Android")
    nav_rule = _NAV_RULES.get(platform) or _ANDROID_NAV["normalized" if coord_space == "normalized" else "pixel"]
    coord_rule = (
        "Coordinates: normalized 0..1000 (`0 0` = top-left, `1000 1000` = bottom-right). Tool coordinate outputs report `[nx, ny]` in 0..1 alongside frame pixels `(fx, fy)` matching the current screenshot. After each pointer action, a red crosshair marks where the last action landed."
        if coord_space == "normalized"
        else "Coordinates: exact screenshot pixel coordinates matching the stated `W×H` resolution (`0 0` = top-left, `W H` = bottom-right). Tool coordinate outputs align `(fx, fy)` to the current screenshot pixel space. After each pointer action, a red crosshair marks where the last action landed."
    )
    url_block = ("Registered URL placeholders (call `open_url URL1`, do NOT spell out full URLs):\n" + "\n".join(f"- {k}" for k in sorted(urls)) + "\n") if urls else ""
    inc_alert = (platform in ("ios", "harmony")) if supports_system_alert is None else bool(supports_system_alert)
    tk_parts = [s] if (s := toolkit_instructions.strip()) else []
    if inc_alert and "inspect_system_alert" not in toolkit_instructions:
        tk_parts.append(SYSTEM_ALERT_TOOL_INSTRUCTIONS)
    tool_block = f"\nRegistered App Tools (invoke via `app_tool <name> key=val`):\n{'\n'.join(tk_parts)}\n" if tk_parts else ""
    web_r = ph.web_readiness if (ph and ph.web_readiness) else _WEB_READINESS
    desk_r = ph.desktop_readiness if (ph and ph.desktop_readiness) else _DESKTOP_READINESS
    mob_r = ph.mobile_readiness if (ph and ph.mobile_readiness) else _MOBILE_READINESS
    readiness = web_r if platform == "web" else (desk_r if platform in ("desktop", "macos") else mob_r)
    input_rule = (
        '- Text input: `type "text"` sends text to a focused text field (tap/click the input field first if it is not focused).'
        if platform in _DESKTOP_PLATFORMS
        else '- Text input vs custom on-screen keypads: `type "text"` sends text through the OS input method to a focused text field (tap the field first if unfocused). Custom on-screen keypads drawn inside the app ignore OS `type` input — tap their keys directly.'
    )
    key_rule = (
        "- Standard keys via `press <key>`: arrow_up, arrow_down, arrow_left, arrow_right, tab, home, end, "
        "page_up, page_down, enter, escape, backspace, delete, select_all, copy, paste, cut, back."
    )
    prompt = (
        f"You are a fast, precise {os_label} UI executor.\n"
        'Your ONLY job is to perform the requested operational step on the screen and stop with `done "ok"` as soon as the target screen or action visibly completes.\n\n'
        f"Core Rules:\n- {coord_rule}\n- {nav_rule}\n"
        "- Stay inside the current target app: NEVER switch to unrelated external apps or system settings unless the step explicitly asks for them.\n"
        "- Operate in a strict 1-action-per-step closed loop: emit ONE action line and stop so you see the updated screenshot and red crosshair after EVERY action. Verify each tap with the red crosshair; if a click lands on the wrong target, compute the offset and adjust immediately instead of repeating the same coordinate.\n"
        "- Act directly on visible in-page controls; for horizontal tab bars, click the visible or partially clipped tab directly instead of full-screen `swipe left` or `swipe right`.\n"
        f"{input_rule}\n"
        f"{key_rule}\n"
        f"- {readiness}\n"
        "- Do not output markdown fences, explanations, XML tags, or extra prose.\n"
        f"{url_block}{tool_block}\nTwo modes signaled by the final user message tag:\n"
        f"1. `[MODE: FAST_ACTION]` — emit EXACTLY ONE plain-text command:\n{_fast_action_commands(platform, bool(urls))}"
        "2. `[MODE: LOW_THINK_REFLECT]` — return strict JSON with exact keys:\n"
        '   {"task_completed": boolean, "should_continue": boolean, "next_action_plan": string}\n'
    )
    if ph and ph.system_prompt_appendix:
        app = (
            invoke_flexible(ph.system_prompt_appendix, platform=platform, coord_space=coord_space, urls=urls)
            if callable(ph.system_prompt_appendix)
            else str(ph.system_prompt_appendix)
        )
        if app and str(app).strip():
            prompt = f"{prompt.rstrip()}\n{str(app).strip()}\n"
    return prompt


def build_step_goal_prompt(
    step_index: int, total_steps: int, action_text: str, *, platform: DevicePlatform = "android",
    coord_space: str = "pixel", urls: dict[str, str] | None = None, sub_actions: list[str] | None = None,
) -> str:
    """Build a pure operational goal string for one stage (ZERO assert_spec ever)."""
    _ = coord_space
    clean_subs = [str(s).strip() for s in (sub_actions or []) if str(s).strip()]
    joined = action_text + " " + " ".join(clean_subs)
    url_hint = f" (available placeholders: {', '.join(sorted(urls))})" if (urls and "URL" in joined) else ""
    if len(clean_subs) >= 2:
        preamble = (
            f"Execute ALL {len(clean_subs)} sub-steps in strict order (1 GUI action per turn; post-action network & visible-image settle runs automatically — when content is already visible, proceed directly without precautionary `wait 600`, and only emit `wait 600` if an active loading spinner, skeleton placeholder, or blank container is visible):"
            if platform == "web"
            else f"Execute ALL {len(clean_subs)} sub-steps in strict order (1 GUI action per turn; if a sub-step's view is still loading or showing skeleton placeholders, emit `wait 600` until its content renders before advancing to the next sub-step):"
        )
        checklist = "\n".join(f"{i}. {item}" for i, item in enumerate(clean_subs, start=1))
        out = (
            f"Stage {step_index}/{total_steps}: {action_text.strip()}{url_hint}\n{preamble}\n{checklist}\n"
            f'CRITICAL: Do NOT emit `done "ok"` until EVERY numbered sub-step above (1..{len(clean_subs)}) has been completed in order.'
        )
    else:
        out = (
            f"Step {step_index}/{total_steps}: {action_text.strip()}{url_hint}\n"
            'Perform only the operational action above and emit `done "ok"` once the target screen or state is visible.'
        )
    from skydive_ext.extensions import get_active_extension, invoke_flexible

    ph = get_active_extension().prompt_hooks
    if ph and ph.step_goal_appendix:
        app = (
            invoke_flexible(ph.step_goal_appendix, step_index=step_index, total_steps=total_steps, platform=platform)
            if callable(ph.step_goal_appendix)
            else str(ph.step_goal_appendix)
        )
        if app and str(app).strip():
            out = f"{out}\n{str(app).strip()}"
    return out
