---
name: android-usb-control
description: Operate USB and wireless ADB Android devices via deterministic tools and normalized screen input.
---

# Android USB & Wireless ADB Control

This skill applies only to devices managed by the `usb-android` OSP v1 plugin on macOS, Linux, and Windows.

## Deterministic Tools

Prefer the deterministic `usb-android` tools over tapping through launcher icons or typing shell commands:

- `install_app` (`apkPath`, optional `replace`, `grantPermissions`): Install an APK on the device via `adb install`. Use before launching a freshly built app.
- `open_app` (`packageName`, optional `activity`): Launch an installed Android app directly. Marked as a setup tool (`isSetupTool: true`).
- `open_url` (`url`): Open an HTTP/HTTPS URL or app deep link via `android.intent.action.VIEW`. Bound to `target_url` metadata when used as a setup step.
- `list_installed_apps` (optional `includeSystem`, `query`, `limit`): Read-only query listing installed Android package names (third-party by default; max `limit` 200). Use to discover package names before `open_app`.
- `get_foreground_app` (`{}`): Read-only single-call query returning `packageName`, `activity`, `component`, `focusedWindow`, `focusedApp`, `isKeyguardShowing`, `isSecureWindow` (`FLAG_SECURE`), and `imeShown` (soft-keyboard visibility, e.g. to tell whether `system_key: "back"` dismisses the IME or navigates back).
- `get_clipboard` (`{}`): Read-only query returning the latest scrcpy-synced clipboard text (capped at 64 KiB, with `updatedAtMs`, `byteLength`, `truncated`, `source`). Returns `CAPABILITY_UNSUPPORTED` with a neutral `hint` when no synced clipboard is available (e.g. inactive stream or OS background clipboard restriction).
- `adb_shell_info` (`{}`): Read-only query returning model, Android release, SDK level, CPU ABI, `wm size`, `wm density`, `focus`, `focusedWindow`, `focusedApp`, `packageName`, `activity`, `isKeyguardShowing`, `isSecureWindow`, and `imeShown`.

## Interaction Notes

- Screen coordinates are normalized floats in `[0.0, 1.0]` with `(0, 0)` at the top-left of the current video frame.
- Positive `deltaY` scrolls the page down (upward touch swipe). Deltas with `|delta| <= 1.0` are treated as normalized viewport fractions (clamped to `[0.15, 0.85]`); larger deltas are treated as CSS pixels.
- Use `system_key` with `home`, `back`, `enter`, `escape`, `backspace`, or `app_switch` for hardware/navigation keys.
- `clipboard` sets clipboard text and defaults to `paste: true` (pass `paste: false` to copy without pasting). Non-ASCII `text` is pasted through the device clipboard automatically.

## Setup & `scrcpy-server`

- Ensure `adb` is installed and visible on `PATH` (or set `ADB_PATH`, `ANYSCREENDIVE_ADB_PATH`, `ANDROID_ADB_BIN`, or `ADB_BIN`, checked in that order).
- Wireless ADB targets can be registered via the plugin's `instance-crud` form (`name`, `host`, `port`).
- The plugin resolves `scrcpy-server` (`v3.3.3`, Apache-2.0) in order: `SCRCPY_SERVER_PATH`, `<dataDir>/scrcpy-server-v3.3.3.jar`, version-matched system `scrcpy` share path, or automatic download from `Genymobile/scrcpy` releases (disable with `ANYSCREENDIVE_SCRCPY_AUTO_DOWNLOAD=0`).
