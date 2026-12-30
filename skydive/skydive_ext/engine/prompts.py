"""Minimal, app-agnostic Model-First system and stage prompts for Skydive."""

from __future__ import annotations

from skydive_ext.devices.protocol import DevicePlatform

SYSTEM_ALERT_TOOL_INSTRUCTIONS = (
    "- `inspect_system_alert` — inspect whether a native OS permission or system alert dialog is blocking the screen.\n"
    "- `dismiss_system_alert button=\"Allow\"` — dismiss the active OS alert dialog using the exact button label."
)

_OS_LABELS: dict[str, str] = {
    "android": "Android",
    "ios": "iOS",
    "harmony": "HarmonyOS",
    "macos": "macOS",
    "desktop": "desktop GUI",
    "web": "web browser",
}


def _fast_action_commands(platform: DevicePlatform, has_urls: bool) -> str:
    open_line = '   - `open_url URL1` (registered placeholder only)\n' if has_urls else ""
    nav_line = (
        '   - `press back` | `press enter` | `press escape` | `press backspace`\n'
        if platform == "web"
        else '   - `back` | `home` | `press enter` | `press escape` | `press backspace`\n'
    )
    return (
        "   - `click X Y` | `double_click X Y` | `long_press X Y [MS]`\n"
        "   - `drag X1 Y1 X2 Y2` | `swipe up|down|left|right`\n"
        "   - `scroll X Y DX DY`\n"
        '   - `type "text"` | `clear_text [COUNT]`\n'
        f"{nav_line}{open_line}"
        '   - `app_tool <name> key=val`\n'
        "   - `wait MS`\n"
        '   - `done "ok"` | `unreachable "reason"` | `fail "reason"`\n'
    )


def build_mobile_system_prompt(
    *,
    platform: DevicePlatform = "android",
    coord_space: str = "pixel",
    urls: dict[str, str] | None = None,
    toolkit_instructions: str = "",
    supports_system_alert: bool | None = None,
) -> str:
    os_label = _OS_LABELS.get(platform, "screen")
    coord_rule = (
        "Coordinates: normalized `[0, 1000]` integers matching the screen (`0 0` = top-left, `1000 1000` = bottom-right). After each pointer action, a red crosshair marks where the last action landed."
        if coord_space == "normalized"
        else "Coordinates: exact screenshot pixel coordinates matching the stated `W×H` resolution (`0 0` = top-left, `W H` = bottom-right). After each pointer action, a red crosshair marks where the last action landed."
    )
    url_block = (
        "Registered URL placeholders (call `open_url URL1`, do NOT spell out full URLs):\n"
        + "\n".join(f"- {k}" for k in sorted(urls))
        + "\n"
        if urls
        else ""
    )
    tk_parts = [s] if (s := toolkit_instructions.strip()) else []
    if supports_system_alert and "inspect_system_alert" not in toolkit_instructions:
        tk_parts.append(SYSTEM_ALERT_TOOL_INSTRUCTIONS)
    tool_block = f"\nRegistered Tools (invoke via `app_tool <name> key=val`):\n{'\n'.join(tk_parts)}\n" if tk_parts else ""
    return (
        f"You are a fast, precise {os_label} UI executor.\n"
        'Perform the requested step on the screen and stop with `done "ok"` as soon as the target state visibly completes.\n\n'
        f"Core Rules:\n- {coord_rule}\n"
        "- Operate strictly 1 action per turn so you see the updated screenshot and red crosshair after every action.\n"
        '- `type "text"` sends text via the OS/browser input channel to a focused text field; click the field first if not focused.\n'
        "- Only emit `wait 600` when the view is actively transitioning or still rendering.\n"
        "- Do not output markdown fences, explanations, XML tags, or extra prose.\n"
        f"{url_block}{tool_block}\nTwo modes signaled by the final user message tag:\n"
        f"1. `[MODE: FAST_ACTION]` — emit EXACTLY ONE plain-text command:\n{_fast_action_commands(platform, bool(urls))}"
        "2. `[MODE: LOW_THINK_REFLECT]` — return strict JSON with exact keys:\n"
        '   {"task_completed": boolean, "should_continue": boolean, "next_action_plan": string}\n'
    )


def build_step_goal_prompt(
    step_index: int,
    total_steps: int,
    action_text: str,
    *,
    platform: DevicePlatform = "web",
    coord_space: str = "pixel",
    urls: dict[str, str] | None = None,
    sub_actions: list[str] | None = None,
) -> str:
    """Build a pure operational goal string for one stage (zero assert_spec)."""
    del platform, coord_space
    clean_subs = [str(s).strip() for s in (sub_actions or []) if str(s).strip()]
    joined = action_text + " " + " ".join(clean_subs)
    url_hint = f" (available placeholders: {', '.join(sorted(urls))})" if (urls and "URL" in joined) else ""
    if len(clean_subs) >= 2:
        checklist = "\n".join(f"{i}. {item}" for i, item in enumerate(clean_subs, start=1))
        return (
            f"Stage {step_index}/{total_steps}: {action_text.strip()}{url_hint}\n"
            f"Execute ALL {len(clean_subs)} sub-steps in order (1 action per turn):\n{checklist}\n"
            f'Do NOT emit `done "ok"` until EVERY numbered sub-step (1..{len(clean_subs)}) is complete.'
        )
    return (
        f"Step {step_index}/{total_steps}: {action_text.strip()}{url_hint}\n"
        'Perform only the operational action above and emit `done "ok"` once the target screen or state is visible.'
    )
