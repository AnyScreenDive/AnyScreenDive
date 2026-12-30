---
name: android-usb-control
description: Operate USB and wireless ADB Android devices via deterministic tools and normalized screen input.
---

# Android USB & Wireless ADB Control

This skill applies only to devices managed by the `usb-android` OSP v1 plugin on macOS, Linux, and Windows.

## Execution Routing Rule (Golden Rule)

- Default to calling `run_skydive_case` **ONCE** for any multi-step UI interaction, form operation, scrolling discovery, verification, or assertion. Set `hasWriteAction: true` when the task mutates state, and never automatically retry a write task.
- Use direct `device_control` / `osp_*` tool calls **only** when the user explicitly forbids `run_skydive_case` or for a single-step deterministic diagnostic, setup/cleanup, or screenshot call.
- Never use `bash` to search or hunt for screenshots on disk.

## Deterministic Tools

Prefer the deterministic `usb-android` tools over tapping through launcher icons or typing shell commands:

- `install_app` (`apkPath`, optional `replace`, `grantPermissions`): Install an APK on the device via `adb install`. Use before launching a freshly built app.
- `open_app` (`packageName`, optional `activity`): Launch an installed Android app directly. Marked as a setup tool (`isSetupTool: true`).
- `open_url` (`url`): Open an HTTP/HTTPS URL or app deep link via `android.intent.action.VIEW`. Bound to `target_url` metadata when used as a setup step.
- `adb_shell_info` (`{}`): Read-only query returning model, Android release, SDK level, CPU ABI, `wm size`, `wm density`, and the foreground activity.

## Interaction Notes

- Screen coordinates are normalized floats in `[0.0, 1.0]` with `(0, 0)` at the top-left of the current video frame.
- Positive `deltaY` scrolls the page down (implemented internally as an upward finger swipe for broad compatibility with WebView and native lists).
- Use `system_key` with `home`, `back`, `enter`, `escape`, `backspace`, or `app_switch` for hardware/navigation keys.
- Non-ASCII text is pasted through the device clipboard automatically.

## Setup & `scrcpy-server`

- Ensure `adb` is installed and visible on `PATH` (or set `ADB_PATH`).
- Wireless ADB targets can be registered via the plugin's `instance-crud` form (`name`, `host`, `port`).
- The plugin resolves `scrcpy-server` (`v3.3.3`, Apache-2.0) in order: `SCRCPY_SERVER_PATH`, `<dataDir>/scrcpy-server-v3.3.3.jar`, version-matched system `scrcpy` share path, or automatic download from `Genymobile/scrcpy` releases (disable with `ANYSCREENDIVE_SCRCPY_AUTO_DOWNLOAD=0`).
