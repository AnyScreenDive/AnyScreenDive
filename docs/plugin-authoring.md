# Authoring OSP v1 Device Plugins

AnyScreenDive exposes every screen target through the **Open Screen Protocol (OSP v1)**. Writing a device plugin requires **zero Python code** and zero changes to `web/workbench/` or `skydive/skydive_ext/`.

For exact wire definitions, see [open-screen-protocol.md](open-screen-protocol.md).

## 1. Choose a Loading Mode

| Mode | Runtime | Crash Isolation | Use When |
| --- | --- | --- | --- |
| `in-process` | TypeScript ESM inside Core | **None** (shared V8 heap) | Official first-party plugins (`usb-android`, `chrome-cdp`, `vnc-remote-desktop`) |
| `spawn-provider` | Any language subprocess managed by Core | Process boundary | Third-party plugins, Rust/Go/Python bridges, untrusted native drivers |
| `http-provider` | External HTTP + WS service | Host/service boundary | Remote device labs or already-running local daemons |

No plugin may import another plugin or call Core's `registerRoutes`.

## 2. Manifest (`anyscreendive-plugin.json`)

Each plugin lives in its own directory containing `anyscreendive-plugin.json`. `id` must match `^[a-z0-9][a-z0-9-]{0,62}$` (no colons).

### `in-process`

```json
{
  "ospVersion": "1",
  "id": "my-screen",
  "name": "My Screen Plugin",
  "version": "1.0.0",
  "mode": "in-process",
  "entry": "./dist/index.mjs",
  "skillsDir": "./skills"
}
```

Default export signature:

```ts
export interface InProcessPluginContext {
  readonly dataDir: string;   // <dataRoot>/plugins/<pluginId>/
  readonly configDir: string;
  readonly logger: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
  readonly onHostResume?: (
    listener: (ev: { reason: "wake" | "network_shift" }) => Promise<void> | void,
  ) => () => void;
}

export default function createPlugin(ctx: InProcessPluginContext): Promise<OspDevicePlugin> | OspDevicePlugin;
```

- Pass and honor `{ signal?: AbortSignal }` on every I/O method. Check `signal?.aborted` before dispatching side-effecting input events.
- Make `stop()` idempotent and return within **3 seconds**.
- Respond to WebSocket `ping` frames every **15 seconds**.
- Remember that `in-process` plugins share Core's V8 heap and do not get crash/memory isolation.

### `spawn-provider`

```json
{
  "ospVersion": "1",
  "id": "ios-usb-bridge",
  "name": "iOS USB Bridge",
  "version": "1.0.0",
  "mode": "spawn-provider",
  "command": "./bin/ios-osp-provider",
  "args": ["--stdio-watchdog"],
  "envPassthrough": ["IOS_DEVICE_UDID"],
  "readyTimeoutMs": 15000,
  "skillsDir": "./skills"
}
```

Security and lifecycle contract:

- **Trusted directories only**: Core loads `spawn-provider` manifests only from user-owned, non-world-writable directories (`plugins/`, `ANYSCREENDIVE_PLUGIN_DIRS`, or entries referenced by `~/.config/anyscreendive/plugins.json`).
- **No shell & minimal env**: `command` resolves relative to the plugin directory with `shell: false` (Windows requires an executable `.exe`). Core passes only base system variables (`PATH`, `HOME`, `LANG`, `TMPDIR`, `SystemRoot`) plus `envPassthrough`—never Core LLM keys or Core's admin Bearer token.
- **Dedicated loopback handshake**: Core injects a per-child random `ANYSCREENDIVE_OSP_TOKEN`, sets `ANYSCREENDIVE_PARENT_WATCHDOG=1`, and opens `stdio[0] = "pipe"`. Bind strictly to `127.0.0.1:0` and print `{"osp":"ready","port":N}` as the first line on `stdout` within `readyTimeoutMs` (default `15000` ms). Core verifies `GET /manifest` (`pluginId` and `ospVersion === "1"`) using that token.
- **Watchdog & logs**: Read `stdin` on a single thread; exit within **5 seconds** of `stdin` EOF. Core drains `stdout`/`stderr` to `<dataDir>/logs/plugins/<id>.log` (5 MiB, 2 rotated backups). Crashes back off `1s -> 60s`; 5 crashes within 5 minutes transition the plugin to `failed` (counter resets after 10 minutes healthy).

### `http-provider`

```json
{
  "ospVersion": "1",
  "id": "remote-lab",
  "name": "Remote Device Lab",
  "mode": "http-provider",
  "baseUrl": "http://127.0.0.1:19700",
  "tokenEnv": "REMOTE_LAB_TOKEN",
  "skillsDir": "./skills"
}
```

Runtime services can self-register via authenticated `POST /api/v1/plugins/register`:

- Must include `"ospVersion": "1"`.
- Explicitly **rejects** `mode` and `command` fields.
- `baseUrl` defaults to loopback only (`127.0.0.1`, `localhost`, `::1`). Non-loopback hosts must be allowlisted in `settings.json` under `allowedRemotePluginHosts`.
- Renew before `ttlSeconds / 2` or Core drops the plugin's devices automatically.

## 3. Declarative `instanceConfigSchema` & `instance-crud`

To expose a generic "Add Device" form in Web Workbench, add `"instance-crud"` to `manifest.features` and provide a flat `instanceConfigSchema`:

```json
{
  "type": "object",
  "required": ["name", "host", "port"],
  "properties": {
    "name": { "type": "string", "title": "Display Name" },
    "host": { "type": "string", "format": "hostname", "title": "Host" },
    "port": { "type": "number", "default": 5900, "title": "TCP Port" },
    "password": {
      "type": "string",
      "format": "secret",
      "title": "Password",
      "x-envAlternative": "passwordEnv"
    }
  }
}
```

When using the env-var alternative, pass `"passwordEnv": "MY_PLUGIN_PASSWORD"` in the request body (never plaintext in hand-edited configs).

Supported subset: top-level `type: "object"`, property types `"string"`, `"number"`, `"boolean"`, or `enum`, keywords `required`, `default`, `title`, and `format` restricted to `"hostname"`, `"uri"`, or `"secret"` (no nested objects or scripts).

- **Plugin is the source of truth**: Persist atomically inside `ctx.dataDir` (`<dataRoot>/plugins/<pluginId>/`) *before* returning HTTP `201` `{ "ok": true, "device": DeviceDTO }`.
- **Invalid config**: Return HTTP `400` with `errorCode: "INVALID_INSTANCE_CONFIG"` and `fieldErrors`.
- **Deletion**: Return HTTP `405` `NOT_DELETABLE` when `deletable !== true`. For deletable instances, make `DELETE /devices/:id` idempotent (`200` `{ "ok": true }` if already gone).

## 4. Secret Hygiene (`format: "secret"` & `*Env`)

- Hand-edited config files (`plugins.json`, manifests) must **only** use `*Env` variable references (`tokenEnv`, `passwordEnv`), never plaintext secrets.
- UI-submitted `format: "secret"` fields are sent once during `POST /devices`. Write them exclusively to a separate file inside `ctx.dataDir` with POSIX mode `0o600` (on Windows rely on user config dir ACL).
- Never log secrets and never return plaintext values from `GET /devices`—emit metadata such as `{ "password": { "hasValue": true } }` only.
- If `x-envAlternative` supplies an environment variable name, read it directly at runtime instead of persisting a copy.

## 5. Streaming, Generation & Deterministic Tools

- **Stream**: One active codec per channel (`codecs[0]`): `h264`, `jpeg`, or `dirty-rect` (`0x30` tiles with `REFRESH = 0x01`, `BATCH_END = 0x02`, no `copy-rect` inside `REFRESH` batches). Always use the 12-byte header with 53-bit safe PTS (`<= 0x001F_FFFF_FFFF_FFFF`) and emit `0x80` `Session` within 500 ms of connect and on every resize. For `dirty-rect` plugins, synthesize full frames for `GET /devices/:id/screenshot` in `worker_threads` or a child process.
- **Tools (`GET /devices/:id/tools`)**:
  - `timeoutMs`: optional integer, default `30000`, hard max `240000` (callers wait `timeoutMs + 5000` ms).
  - `readOnly`: optional boolean, default `false`. Omitting it safely treats the tool as non-read-only.
  - `writeAction`: optional boolean explicitly separating business-data/external-state writes (`writeAction: true`) from navigation, viewport, reconnect, and app-launch tools (`writeAction: false`, e.g., `navigate`, `switch_tab`, `open_app`, `open_url`, `reconnect`). When `writeAction` is omitted, Core and Skydive fall back to `!readOnly`. Attempting a `writeAction` tool whose outcome is unknown (e.g., timeout) or succeeds latches `has_write_action = true` to prevent blind retries.
  - `idempotent`: optional boolean, default `false`. Automatic retries are permitted only when `readOnly || idempotent` is `true`.
  - `isSetupTool`, `metaArgBindings`, and `splitterHints`: help Skydive's splitter wire setup steps into plan cache hashes.
- **Tool response hints & unsupported capabilities (`ToolCallResponse`)**:
  - `hint`: optional string providing concise, actionable guidance to the model or caller when a tool fails, degrades, or requires an alternative path (without polluting `error`).
  - `CAPABILITY_UNSUPPORTED` (`OSP_TOOL_ERROR_CODES.CAPABILITY_UNSUPPORTED`): standard `errorCode` to return when a target device, OS version, or transport does not support an optional capability (pair with `ok: false`, a descriptive `error`, and optionally `hint`).
- **Optional focus & clipboard tools (Multi-App collaboration)**:
  - `get_foreground_app` (read-only, `writeAction: false`): returns objective `ForegroundAppAware` focus telemetry matching `DeviceForegroundState` (`packageName`, plus optional `activity`, `appId`, `isKeyguardShowing`, `isSecureWindow`, and `imeShown`). On Android, single-call `adb_shell_info` also exposes `isKeyguardShowing`, `isSecureWindow`, and `imeShown`.
  - `get_clipboard` (read-only, `writeAction: false`): reads the current device clipboard text (for example via scrcpy `DeviceMessage` on Android). Return `errorCode: "CAPABILITY_UNSUPPORTED"` when the active transport or OS version forbids clipboard reads.

## 6. Per-Device Skills Isolation

Expose agent guidance either via `skillsDir` (for local plugins) containing `skills/<skill-name>/SKILL.md`, or inline via `skills: [{ name, markdown }]` (for remote `http-provider` plugins). Core attaches a plugin's skills **only** to sessions targeting devices owned by that plugin, preventing cross-device prompt pollution.
