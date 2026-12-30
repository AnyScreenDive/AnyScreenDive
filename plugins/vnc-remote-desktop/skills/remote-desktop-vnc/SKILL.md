---
name: remote-desktop-vnc
description: Operate Linux/desktop VNC targets through AnyScreenDive OSP v1 dirty-rect streaming and deterministic VNC tools.
---

# Remote Desktop (VNC)

Use this skill only when controlling devices provided by the `vnc-remote-desktop` plugin.

## Tool Routing Rule

- **Default to calling `run_skydive_case` once** for any multi-step UI interaction, form operation, scrolling discovery, verification, or assertion. Set `hasWriteAction: true` on state-changing tasks and never retry them blindly.
- Even after a single deterministic setup, diagnostic, or cleanup tool (such as `reconnect`, `clipboard_paste`, or `send_shortcut`), delegate any subsequent multi-step UI interaction or visual verification to `run_skydive_case` rather than looping with `device_control`.
- Use direct `device_control`, `osp_*`, or deterministic VNC tools only when the user explicitly forbids `run_skydive_case`, or for single-step diagnostics, cleanup, clipboard/shortcut calls, or screenshots.
- For read-only verification tasks, do NOT inject `"Do not modify anything"` into `run_skydive_case` prompts when transient error screens, retry buttons, or blocking popups may need to be clicked or dismissed.
- Never use `bash` to inspect `runDirectoryPath`, `digest.txt`, `summary.json`, or screenshots on disk.

## Connection & Security

- Configure instances via `name`, `host`, `port` (default `5900`), and either `password` (stored privately with mode `0o600` on disk, never echoed in device listings) or `passwordEnv` (read from the environment at connect time).
- For remote hosts, prefer SSH port forwarding (e.g., `ssh -L 5900:127.0.0.1:5900 user@host`) and connect to `127.0.0.1`. Plain RFB connections to non-loopback hosts log a security warning unless `securityHint` documents a tunnel.

## Screen & Input Behavior

- Live viewing uses OSP `0x30` `DirtyRectTile` streaming (zero-reencode Tight JPEG passthrough, CopyRect, Raw/Tight PNG tiles) with `REFRESH`/`BATCH_END` framing.
- Screenshots (`GET /devices/:id/screenshot`) are composited on demand in a background worker thread and returned as full-frame JPEG.
- Coordinates are normalized `[0.0, 1.0]` with origin `(0, 0)` at top-left.
- Supported inputs: `pointer` (`down`/`move`/`up`/`hover` with `left`/`middle`/`right`), `scroll` (`deltaX`/`deltaY`; positive `deltaY` scrolls down), `key` (W3C `KeyboardEvent.key` names + `ctrl`/`alt`/`shift`/`meta` modifiers), `text`, `system_key` (`home` -> Super, `back` -> Alt+Left, `app_switch` -> Alt+Tab, `enter`, `escape`, `backspace`), and `clipboard` (`ClientCutText`, optional `paste`).

## Deterministic Tools

- `clipboard_paste` (`{ text: string, paste?: boolean }`): sends text to the remote clipboard via RFB `ClientCutText` and optionally presses `Ctrl+V`.
- `send_shortcut` (`{ shortcut: string }`): sends a key combination such as `Ctrl+Shift+T`, `Alt+F4`, or `Super+d`.
- `reconnect` (`{}`): drops the current RFB TCP session, reconnects, and triggers a full non-incremental `REFRESH` batch.
