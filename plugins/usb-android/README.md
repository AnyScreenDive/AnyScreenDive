# `@anyscreendive/plugin-usb-android`

Official OSP v1 `in-process` device plugin for USB and wireless ADB Android devices on **macOS, Linux, and Windows**.

## How it works

- Discovers connected devices via `execa` (`adb devices -l`), including physical USB devices (macOS, Linux, and Windows WinUSB) and wireless ADB (`host:port`) endpoints.
- Supports optional wireless ADB instance registration (`features: ["instance-crud"]`) persisted atomically in `<dataDir>/wireless-devices.json`.
- Streams H.264 Annex-B video via `scrcpy-server` (`v3.3.3`) normalized to OSP v1 12-byte / 53-bit PTS headers (`0x80` Session, `0x40` H264Config, `0x20` H264Keyframe, `0x00` H264Delta) with SPS resolution parsing and dynamic rotation re-emission.
- Uses `@yume-chan/scrcpy` (MIT) for `ScrcpyOptions3_3_3`, `ScrcpyControlMessageSerializer`, and Android key/motion constants.
- Manages sockets, timers, `adb forward` mappings, and `scrcpy-server` subprocesses with Node 24 `AsyncDisposableStack`, `AbortSignal`, and `p-queue`.

## `scrcpy-server` resolution & licensing

This package does **not** bundle or commit binary `.jar` files. `scrcpy-server` from [`Genymobile/scrcpy`](https://github.com/Genymobile/scrcpy) is licensed under **Apache-2.0**.

On stream startup, the plugin resolves `scrcpy-server` in order:

1. `SCRCPY_SERVER_PATH` environment variable (optionally paired with `SCRCPY_SERVER_VERSION`, default `3.3.3`).
2. `<dataDir>/scrcpy-server-v3.3.3.jar` cached inside the plugin's private data directory.
3. System share directories when the installed `scrcpy --version` matches the target version (`3.3.x`):
   - macOS: `/opt/homebrew/share/scrcpy/scrcpy-server`, `/usr/local/share/scrcpy/scrcpy-server`
   - Linux: `/usr/share/scrcpy/scrcpy-server`, `/usr/local/share/scrcpy/scrcpy-server`
   - Windows: sibling `scrcpy-server` next to `scrcpy.exe` on `PATH`
4. Automatic one-time atomic download from `https://github.com/Genymobile/scrcpy/releases/download/v3.3.3/scrcpy-server-v3.3.3` into `<dataDir>/scrcpy-server-v3.3.3.jar`. Set `ANYSCREENDIVE_SCRCPY_AUTO_DOWNLOAD=0` to disable network downloads.

You can also pre-fetch manually with:

```bash
npx @yume-chan/fetch-scrcpy-server 3.3.3
```

or download directly from the `Genymobile/scrcpy` `v3.3.3` GitHub release and point `SCRCPY_SERVER_PATH` to the file.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `ADB_PATH` | Override `adb` binary path |
| `SCRCPY_SERVER_PATH` | Explicit path to `scrcpy-server` jar |
| `SCRCPY_SERVER_VERSION` | Version string passed to `com.genymobile.scrcpy.Server` (default `3.3.3`) |
| `ANYSCREENDIVE_SCRCPY_AUTO_DOWNLOAD` | Set to `0` to disable automatic download of `scrcpy-server` |
