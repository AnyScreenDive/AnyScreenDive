# Open Screen Protocol (OSP v1) 参考规范

本文是 Open Screen Protocol（OSP v1）的完整接口参考。任何进程内 TypeScript 插件、Core 托管的本地子进程或独立 HTTP 与 WebSocket 服务，按本文实现 4 组原语后即可被 AnyScreenDive Core、Web Workbench、Pi Harness 与 Skydive 识别并驱动。

## 1. 协议范围、版本与演进约定

- **主版本校验**：协议版本标识为 `ospVersion: "1"`。Core 与 Provider 只接受主版本 `"1"`，不匹配时返回 HTTP `400` `{ "ok": false, "errorCode": "UNSUPPORTED_OSP_VERSION", "error": "..." }`。
- **向后兼容与能力协商**：所有协议解析边界必须忽略未知 JSON 字段（禁止使用拒绝未知键的严格模式）。不破坏现有字段语义的可选能力通过 `manifest.features` 字符串数组协商（如 `"instance-crud"`），不递增主版本号。
- **标识符字符集**：`pluginId` 必须匹配 `^[a-z0-9][a-z0-9-]{0,62}$`（严禁包含冒号）；插件内 `deviceId` 允许 `[A-Za-z0-9._:[\]-]`（支持 IPv6 无线 ADB `[fe80::1]:5555`），进入 URL 路径段时必须执行 `encodeURIComponent`。
- **认证头**：若 Provider 或 Core 启用了 Token 鉴权（`spawn-provider` 专用 `ANYSCREENDIVE_OSP_TOKEN` 或 `http-provider` `tokenEnv`），HTTP 与 WebSocket 请求统一携带 `Authorization: Bearer <token>`。
- **设备路由定位**：Core 对外统一采用双段路径 `/api/v1/devices/:pluginId/:deviceId` 与 `/ws/stream/:pluginId/:deviceId`，彻底避免无线 ADB `192.168.1.5:5555` 等含冒号设备 ID 的解析歧义。
- **坐标系与时间戳**：屏幕交互坐标统一采用归一化浮点数 `x in [0.0, 1.0]`、`y in [0.0, 1.0]`，原点 `(0, 0)` 位于有效画面左上角；所有 JSON 时间字段统一采用 UTC RFC 3339 / ISO8601（允许 `.123Z`、`.123456Z`、`+00:00`，入口规范化为整秒 `YYYY-MM-DDTHH:mm:ssZ`）。
- **能力裁剪**：协议不设 `apps`、`devtools` 或特定操作系统子协议。装包、启动应用、打开 URL、网络 Mock、页面诊断、切换标签页与获取调试地址全部通过第 5 节的 Tools 原语暴露。

## 2. 原语一：设备生命周期、能力发现与实例增删（HTTP JSON）

所有 HTTP 响应采用 `application/json; charset=utf-8`。失败时返回非 2xx 状态码及 `{ "ok": false, "errorCode": "STRING_CODE", "error": "human readable message" }`。

### 2.1 `GET /manifest`（超时上限 `3000 ms`）

声明插件身份、版本、支持的可选特性、声明式实例创建表单 Schema 与自带的 Pi Harness Skill 目录。

```json
{
  "ospVersion": "1",
  "pluginId": "vnc-remote-desktop",
  "name": "VNC Remote Desktop",
  "version": "1.0.0",
  "providerKind": "in-process",
  "features": ["instance-crud", "binary-input"],
  "listDevicesTimeoutMs": 3000,
  "createDeviceTimeoutMs": 120000,
  "skillsDir": "/abs/path/to/skills",
  "instanceConfigSchema": {
    "type": "object",
    "required": ["name", "host", "port"],
    "properties": {
      "name": { "type": "string", "title": "Display Name" },
      "host": { "type": "string", "format": "hostname", "title": "VNC Host" },
      "port": { "type": "number", "default": 5900, "title": "TCP Port" },
      "password": {
        "type": "string",
        "format": "secret",
        "title": "VNC Password",
        "x-envAlternative": "passwordEnv"
      }
    }
  }
}
```

- `pluginId`（兼容 `id` 别名，入口规范化为 `pluginId`）；`listDevicesTimeoutMs`（可选，上限 `5000 ms`）、`createDeviceTimeoutMs`（可选，上限 `240000 ms`）、`openStreamTimeoutMs`（可选，默认 `5000 ms`，上限 `30000 ms`）。
- `features` 可选特性：`"instance-crud"`、`"instance-profiles"`、`"binary-input"`、`"live-view"`（声明支持同源回环交互式实时视图代理）、`"device-events"`（开启 `GET /events` SSE 推送）、`"host-resume"`（支持 `POST /host-resume` 唤醒通知）。
- `skillsDir` / `skills`：远程服务无法共享本机路径时可省略 `skillsDir`，改为在 `skills` 返回 `{ "name": "string", "markdown": "string" }[]`。插件 Skill 仅挂载到**该插件所属设备的会话**，严禁跨设备污染其他会话提示词。
- `instanceConfigSchema`（可选）：受限扁平 JSON Schema 子集。顶层固定 `type: "object"`，属性类型仅限 `"string"`、`"number"`、`"boolean"` 或带 `enum` 的单选值，支持 `required`、`default`、`title`、`enumLabels`（与 `enum` 等长的展示文案数组），`format` 仅限 `"hostname"`、`"uri"`、`"secret"`，禁止嵌套对象或动态脚本。声明该字段且 `features` 含 `"instance-crud"` 时，Web Workbench 自动渲染通用「添加设备」表单；支持动态表单的插件可额外实现 `GET /instance-schema` 返回实时 Schema。

### 2.2 `GET /devices`（默认超时 `3000 ms`，清单上限 `5000 ms`，Core 单飞轮询）

返回当前插件托管的全部在线或可租用设备。

```json
{
  "devices": [
    {
      "id": "ubuntu-01",
      "name": "Ubuntu Desktop (1920x1080)",
      "platform": "desktop",
      "state": "available",
      "deletable": true,
      "capabilities": {
        "platform": "desktop",
        "codecs": ["dirty-rect", "jpeg"],
        "inputs": ["mouse", "hover", "scroll", "keyboard", "shortcut", "clipboard"],
        "nativeWidth": 1920,
        "nativeHeight": 1080
      },
      "meta": {
        "password": { "hasValue": true }
      }
    }
  ]
}
```

字段约束：

| 字段 | 类型 | 允许值与说明 |
| --- | --- | --- |
| `id` | `string` | 插件内唯一设备 ID，允许 `[A-Za-z0-9._:[\]-]` |
| `platform` | `string` | 标准推荐值 `"android"`、`"ios"`、`"harmony"`、`"web"`、`"desktop"`，允许扩展字符串 |
| `state` | `string` | 7 态枚举：`"provisioning"`、`"available"`、`"leased"`、`"busy"`、`"offline"`、`"deleting"`、`"error"`（未知值前向兼容映射为 `"offline"`） |
| `statusMessage` / `progress` | `string?` / `number?` | 可选状态说明文本与进度百分比（`0..100`，用于 `provisioning` / `deleting` 过渡态） |
| `skills` | `string[]?` | 可选设备级 Skill 名称过滤列表 |
| `deletable` | `boolean?` | 为 `true` 时前端展示移除入口并允许调用 `DELETE /devices/:id`；物理插线硬件省略或填 `false` |
| `liveView` | `{ path, state, error? }?` | 可选交互式实时视图描述符（配合 `"live-view"` 特性，`path` 指向 Core 同源代理前缀 `/stream/live/:pluginId/:deviceId/`，`state` 取 `"ready"` \| `"preparing"` \| `"unavailable"`；供应商通过 `resolveLiveView` / `GET /devices/:id/live-view?ensure=0\|1` 返回仅限回环的 `upstreamOrigin`、`basePath` 与可选 `injectHeadHtml`） |
| `transportScope` | `string?` | 可选 `"local"` \| `"network"`，声明设备物理链路属性（独立于插件进程 IPC 地址）：`network_shift` 切网恢复仅重连 `"network"` 设备流（如无线 ADB、VNC、云真机），不打断本地 `"local"` USB 流 |
| `codecs` | `string[]` | 非空数组，取 `"h264"`、`"jpeg"`、`"dirty-rect"`；每个流通道固定采用首个激活上游编码 |
| `inputs` | `string[]` | 声明支持的输入子集：`"touch"`、`"mouse"`、`"hover"`、`"scroll"`、`"keyboard"`、`"shortcut"`、`"clipboard"`、`"system_keys"`、`"resize"` |
| `nativeWidth` / `nativeHeight` | `number` | 编码实时流帧像素尺寸（与最新 `0x80 Session` 尺寸一致），未知时填 `0` 并在首帧头更新；`/screenshot` 静态截图可使用独立的高分辨率物理尺寸（如 `chrome-cdp` 实时流 DIP 1080p 与截图物理 2K 解耦） |
| `logicalWidth` / `logicalHeight` / `scaleFactor` | `number?` | 可选 CSS 逻辑视口尺寸与缩放因子（如 Retina `scaleFactor: 2`）；归一化 `[0, 1]` 指针坐标映射至逻辑视口 |

### 2.3 `POST /devices/:id/lease` 与 `DELETE /devices/:id/lease`（可选，超时上限 `5000 ms`）

- 无租约语义的插件可省略该接口（返回 `404`/`501` 时 Core 视为空操作 noop）。
- `POST /devices/:id/lease`：请求体 `{ "ttlSeconds": 120, "meta"?: Record<string, unknown> }`。Core 申请租约时固定携带 `ttlSeconds: 120`，并在 `ttlSeconds / 2`（60 秒）自动续租，防止 Core 崩溃后远程设备永久锁死；本地常驻设备（USB、浏览器、常驻 VNC）须保证该接口幂等。返回 `{ "ok": true, "leaseId": "string", "expiresAt"?: "ISO8601" }`。
- `DELETE /devices/:id/lease`：释放设备租约，返回 `{ "ok": true }`。

### 2.4 `GET /devices/:id/screenshot`（超时上限 `15000 ms`，对应 `OSP_TIMEOUTS_MS.SCREENSHOT`）

返回当前最新一帧完整静态图，供 Skydive 采样、视觉工具与无流探测使用。`dirty-rect` 模式插件必须在 `worker_threads`（或子进程）中按需合成完整单帧返回，Skydive 对接 `dirty-rect` 设备时统一走此接口而非直接消费瓦片流。

```json
{
  "ok": true,
  "mimeType": "image/jpeg",
  "width": 1920,
  "height": 1080,
  "timestampMs": 1735560000000,
  "generation": 1,
  "meta": {
    "currentUrl": "https://example.org/"
  },
  "dataBase64": "..."
}
```

### 2.5 `POST /devices` 与 `DELETE /devices/:id`（可选，由 `features: ["instance-crud"]` 开启）

- **插件为实例唯一数据源**：Core 不代存实例配置。`POST /devices`（默认超时 `120000 ms`，清单上限 `240000 ms`）接收符合 `instanceConfigSchema` 的 JSON 对象，插件必须先在自身私有数据目录 `<dataDir>/plugins/<pluginId>/` 完成原子落盘后再返回 HTTP `201` `{ "ok": true, "device": DeviceDTO }`；若异步创建耗时较长，可立即返回 HTTP `202` 且 `device.state = "provisioning"`（附带 `statusMessage` / `progress`）；参数不合法时返回 `400` `{ "ok": false, "errorCode": "INVALID_INSTANCE_CONFIG", "error": "...", "fieldErrors": { "port": "..." } }`。
- **动态表单 Schema（可选）**：实现 `GET /instance-schema` 可按当前宿主状态返回最新的扁平 `instanceConfigSchema`。
- **设备变更推送与手动刷新（可选）**：声明 `features: ["device-events"]` 的插件可提供 `GET /events` SSE（`text/event-stream`）实时推送设备增删/状态变更；Core 同时暴露 `POST /api/v1/plugins/:id/refresh` 触发立即重扫。
- **密钥字段安全存储**：标记 `format: "secret"` 的字段仅在 `POST /devices` 时传输一次，插件将其写入插件私有目录下权限 `0o600` 的独立密钥文件（Windows 依赖用户配置目录 ACL），严禁写日志，且在后续 `GET /devices` 中绝不回显明文（仅可标记 `{ "hasValue": true }`）；若用户通过 `x-envAlternative` 填入环境变量名，则运行时直接读取环境变量。
- **删除语义**：`DELETE /devices/:id`（默认超时 `30000 ms`）对不可删除设备（`deletable !== true`）返回 `405` `NOT_DELETABLE`。可删除设备必须保证 `DELETE` 幂等（目标不存在视为成功返回 `200` `{ "ok": true }`）；Core 先校验或等待插件确认删除成功后再拆毁该设备的活跃流通道、中止在途任务并将关联会话置为离线态（保留会话历史 JSONL 文件不丢失）。

## 3. 原语二：统一视频流（`WS /devices/:id/stream`）

每个设备通道只运行一种上游编码（取 `capabilities.codecs[0]`，`dirty-rect` 通道不做服务端全帧 JPEG 转码流）。服务端下行推送二进制帧，每帧固定包含 **12 字节大端帧头** 加可选载荷。

### 3.1 12 字节二进制帧头布局（53-bit 安全 PTS）

| 字节偏移 | 长度 | 含义 |
| --- | ---: | --- |
| `0` | 1 B | 高 4 位（`b0 & 0xF0`）按**精确枚举值**区分帧类型（解析端必须按 `switch (b0 & 0xF0)` 精确匹配，禁止先单测 `0x20` 位以免误判 `0x30`）；低 4 位为帧子标志（`0x80` 包中 `0x01` 为 `isClientResize`；`0x30` 包中 `0x01` 为 `REFRESH`、`0x02` 为 `BATCH_END`） |
| `1..7` | 7 B | `Session` 包无时间戳（`b1..b3` 保留，`u32BE[4:8]` 为 `width`）；其余所有包中 `b1` 高 3 位保留，低 **53 位**（即 `u64BE[0:8] & 0x001F_FFFF_FFFF_FFFF`）为无符号微秒级时间戳 `pts`（严格落在 JS `Number.MAX_SAFE_INTEGER` 范围内，285 年内单调不溢出） |
| `8..11` | 4 B | `Session` 包为 `height`（`u32BE`），其余包为载荷字节长度 `payloadLen`（`u32BE`，上限 32 MiB） |

高 4 位类型定义（`byte[0] & 0xF0`）：

| 掩码值 | 包类型 | 载荷内容与低 4 位标志 |
| --- | --- | --- |
| `0x80` | `Session` | 无载荷。`u32BE[4:8]` 为 `width`，`u32BE[8:12]` 为 `height`；`b0 & 0x01` 为 `isClientResize` |
| `0x40` | `H264Config` | 4 字节起始码 `00 00 00 01` 格式的 Annex-B SPS 与 PPS NALUs |
| `0x20` | `H264Keyframe` | 含 IDR（`nal_unit_type = 5`）的 Annex-B H.264 关键帧；客户端喂入 WebCodecs 前前置缓存的 `H264Config` |
| `0x00` | `H264Delta` | Annex-B H.264 非关键帧（P 帧） |
| `0x10` | `JpegFrame` | 完整单帧原始 JPEG 字节流（同样可解除 `awaiting` 门控） |
| `0x30` | `DirtyRectTile` | 8 字节矩形子头（`x, y, w, h` 四个 `u16BE` 像素坐标）+ 1 字节编码标识（`0=jpeg`, `1=png`, `2=raw-rgba`, `3=copy-rect`）+ 局部载荷（`3=copy-rect` 为 4 字节 `srcX, srcY` `u16BE`）。低 4 位标志：`b0 & 0x01`（`REFRESH`）标记该瓦片属于一次覆盖全画布的非增量刷新批次（由于 RFB 服务端会将全屏刷新拆为多块矩形，`REFRESH` 批次内严禁出现 `codec=3`）；`b0 & 0x02`（`BATCH_END`）标记单次原子帧更新的末尾瓦片 |

### 3.2 流控、晚加入回放、心跳与重连约定

- **初始同步与 `tileLog`**：新客户端连入后 500 ms 内服务端必须发 `0x80` `Session` 包；H.264 流紧跟 `0x40` 与 IDR，JPEG 流紧跟最新全帧，`DirtyRectTile` 流紧跟一组完整 `REFRESH` 瓦片批次（末块带 `BATCH_END`）。Core `DeviceStreamHub` 缓存最近一组完整 `REFRESH` 批次加后续增量瓦片（上限 4 MiB 或 600 块）：未截断时直接向晚加入者回放；已截断时将晚加入者置为 `awaiting` 并按 `>= 1000 ms` 节流合并发送 `{"type":"request_keyframe"}`。`awaiting` 订阅者丢弃一切增量块直至收到新 `REFRESH` 批次首块（或 `0x10` 全帧）；已同步的非 `awaiting` 订阅者自动跳过带 `REFRESH` 标志的冗余瓦片，避免广播带宽尖峰。
- **双阈值迟滞背压**：单订阅者 `bufferedAmount > 512 KB` 时，H.264 丢弃 P 帧并置 `awaitingKeyframe`，`dirty-rect` 置 `awaiting` 并暂停推块；仅当缓冲回落至 `<= 128 KB` 后才请求 `REFRESH`（连续落后时请求间隔按 `1s -> 8s` 指数退避，防止刷新重入死循环）。
- **分辨率旋转、动态调尺寸与目标代次**：分辨率变更时必须先发新 `0x80` `Session` 包（Hub 清空 `tileLog` 并将所有订阅者置 `awaiting`），随后立即发 `0x40` + IDR 或完整 `REFRESH` 批次；由客户端 `{ "type": "resize", "width", "height" }` 触发的变更须置 `isClientResize` 标志（`b0 & 0x01`）。**流尺寸契约**：`0x80 Session` 仅在初始订阅同步、真实 `resize`、目标切换或流后端切换且流尺寸变化时发送；同一 `generation` 内所有 `0x10` JPEG 帧必须严格等于最近 `0x80 Session` 声明的尺寸，严禁因单帧图片头尺寸差异广播新的 `Session`（Hub 会将 `Session` 视为分辨率变更并清空缓存）。多标签或弹窗切换时通过 WS 文本帧下行通知 `{"type":"generation","generation":N,"currentUrl":"..."}`（`generation` 从 **`1`** 起递增，仅在 `>= 1` 时做旧页守卫）；流级可恢复或致命错误可通过 `{"type":"error","errorCode":"...","message":"...","recoverable":true|false}` 下行通知。
- **官方高清/动态尺寸插件默认约定**：
  - `plugins/chrome-cdp`：实时流与 `Page.startScreencast` 采用 DIP/CSS 逻辑像素 canonical 尺寸（`maxWidth`/`maxHeight` 上限 `1920×1080`，Chrome 同款两步取整固定点）、`everyNthFrame: 1`、`maxFramesInFlight: 2`、实时 JPEG 质量上限 `72`；可配 `quality`（`40..100`，默认 `85`）与 `deviceScaleFactor`（`1 | 2`，默认 `2`）。`/screenshot` 静态截图 API 独立采用物理像素上限 `2560×1440` 并与实时流双缓存解耦；`locate_elements` 的 `frame` 坐标仍绑定高分辨率截图尺寸。收到 `resize` 后更新 `Emulation.setDeviceMetricsOverride` 并重启推流、按 canonical 流尺寸发出 `0x80`（`isClientResize: true`）。归一化 `[0, 1]` 指针坐标在任意 `deviceScaleFactor` 下仍严格映射至 CSS 逻辑视口 `viewportWidth × viewportHeight`。
  - `plugins/vnc-remote-desktop`：协商 RFB `ExtendedDesktopSize (-308)` 并通过 `SetDesktopSize (251)` 动态调尺寸，支持可选 `preferredWidth`（默认 `1920`）与 `preferredHeight`（默认 `1080`）；收到 `resize` 后下发 `SetDesktopSize`，并在服务端回传新尺寸时清空旧瓦片、发出 `0x80`（`isClientResize: true`）与完整 `REFRESH` 批次。
- **强制心跳与保活**：画面静止时无需空转推帧，但 Provider 必须响应 WebSocket `ping` 控制帧。Core 对上下游流连接每 `15s` 发送一次 `ping`，连续 2 次未收到 `pong` 即判定半开连接，立即销毁并按 `0.75s -> 4s` 加随机抖动退避重连。

## 4. 原语三：统一超集操作流

客户端可通过 `/devices/:id/stream` WebSocket 发送 JSON 文本帧（Core 的 `/ws/stream/:pluginId/:deviceId` 同时兼容高频二进制输入帧），或通过规范化 HTTP `POST /devices/:id/input`（请求体 `{ "events": DeviceInputEvent[], "expectedGeneration"?: number, "idempotencyKey"?: string, "requestId"?: string }`）下发操作。若插件未在 `manifest.features` 中声明 `"binary-input"`，Core `DeviceStreamHub` 会在转发前自动将二进制输入帧解码为标准 JSON `DeviceInputEvent`，第三方插件仅需实现 JSON 输入即可完整交互。

### 4.1 输入事件联合类型

```ts
export type DeviceInputEvent =
  | {
      type: "pointer";
      action: "down" | "move" | "up" | "hover";
      x: number;
      y: number;
      button?: "left" | "middle" | "right";
      pointerId?: number;
      modifiers?: Array<"ctrl" | "alt" | "shift" | "meta">;
    }
  | {
      type: "scroll";
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
    }
  | {
      type: "text";
      text: string;
    }
  | {
      type: "key";
      key: string;
      action?: "down" | "up" | "press";
      modifiers?: Array<"ctrl" | "alt" | "shift" | "meta">;
    }
  | {
      type: "system_key";
      key: "home" | "back" | "enter" | "escape" | "backspace" | "app_switch";
    }
  | {
      type: "clipboard";
      text: string;
      paste?: boolean;
    }
  | {
      type: "resize";
      width: number;
      height: number;
    }
  | {
      type: "wait";
      durationMs: number; // integer 1..10000
    };
```

`resize` 事件要求插件在 `capabilities.inputs` 中声明 `"resize"`：协议层整数边界为 `width in [64, 7680]`、`height in [64, 4320]`（`chrome-cdp` 与 `vnc-remote-desktop` 插件按安全范围钳制至 `320..3840 × 240..2160`）。`wait` 事件用于在单批操作内精确表达长按/滑动步进间隔（`durationMs in [1, 10000]`）。

### 4.2 超时公式、取消信号、防旧页误点与平台语义

- **动态超时与禁止盲目重试**：Core 对单次 `POST /devices/:id/input` 的超时预算按 `computeInputTimeoutMs(textLength, waitMs, scrollCount)` 计算：`textBudget = min(15000, 2500 + 1000 + 20 * textLength)`，`scrollBudget = scrollCount > 0 ? min(15000, 8000 + (scrollCount - 1) * 500) : 0`，总预算 `min(240000, max(textBudget, scrollBudget) + min(60000, waitMs))` ms（常量见 `OSP_TIMEOUTS_MS`：`INPUT_BASE=2500`、`INPUT_OVERHEAD=1000`、`INPUT_PER_CHAR=20`、`INPUT_MAX=15000`、`INPUT_SCROLL_MIN=8000`、`INPUT_SCROLL_STEP=500`、`INPUT_WAIT_MAX=60000`、`INPUT_MAX_BATCH_EVENTS=64`、`TOOL_MAX=240000`）。进程内插件的输入方法必须接收 `{ signal?: AbortSignal }` 并在真正派发底层事件前检查 `signal.aborted`（防止超时后迟到点击落入新页面）。一旦超时，Core 返回 HTTP `504` `{ "ok": false, "errorCode": "PLUGIN_TIMEOUT", "outcomeUnknown": true }` 且绝不自动重试。
- **就绪等待**：底层控制流需要握手的设备，插件在 `POST /devices/:id/input` 内必须等待通道就绪（上限 `2500 ms`），禁止静默丢弃首拍操作。
- **防旧页误点**：设备初始 `generation` 从 `1` 开始；若请求携带 `expectedGeneration >= 1` 且与当前设备 `generation` 不一致，插件立即拒绝执行并返回 HTTP `409` `{ "ok": false, "errorCode": "STALE_TARGET_GENERATION", "generation": currentGen }`。
- **返回附带系统弹窗与滚动观测**：成功响应 `{ "ok": true, "generation"?: number, "observedAlert"?: string, "scrollFeedback"?: string, "scrollMoved"?: boolean }` 可选回传操作前后探测到的系统权限弹窗摘要以及滚动物理位移观测（`scrollMoved` 指示是否发生真实像素位移，`scrollFeedback` 回传可读滚动边界/容器诊断）。
- **平台兼容映射**：无物理返回键的移动平台（如 iOS），插件收到 `{"type":"system_key","key":"back"}` 时必须在内部代执行左边缘右滑手势（`(0.01, 0.50)` 到 `(0.68, 0.50)`）。`scroll.deltaX`/`deltaY` 单位为 **CSS 像素**，正 `deltaY` 表示页面向下滚动；`key` 遵循 W3C `KeyboardEvent.key` 命名，`action` 省略时等价于 `"press"`。

### 4.3 上行二进制输入帧布局与 `"binary-input"` 能力协商

仅在 `manifest.features` 中显式声明 `"binary-input"` 的插件会直接收到以下大端二进制上行帧；未声明该特性的第三方 `spawn-provider` / `http-provider` 会由 Core 自动转为 4.1 节 JSON 事件：

| 首字节 | 名称 | 总长度 | 字节布局（大端序） |
| --- | --- | --- | --- |
| `0x00` | `KEYCODE` | `5 B` | `u8 type=0x00` + `u32BE keycode`（仅限 6 个显式系统键：`3=home`、`4=back`、`66=enter`、`67=backspace`、`111=escape`、`187=app_switch`；普通按键一律走 JSON `key` 事件与 W3C `KeyboardEvent.key`） |
| `0x01` | `TYPE_TEXT` | `5 + len B` | `u8 type=0x01` + `u32BE byteLen` + `UTF-8` 文本字节（Core 与插件统一带 4 字节长度头） |
| `0x02` | `TOUCH` | `6 B` | `u8 type=0x02` + `u8 action`（`0=down`、`1=up`、`2=move`）+ `u16BE nx` + `u16BE ny`（`0..65535` 映射 `[0.0, 1.0]`） |
| `0x03` | `SCROLL` | `14 B` | `u8 type=0x03` + `u8 reserved=0` + `u16BE nx` + `u16BE ny`（`0..65535`）+ `i32BE deltaX` + `i32BE deltaY` |

## 5. 原语四：确定性工具与 Agent Skills

### 5.1 `GET /devices/:id/tools`（可选）

无确定性工具的插件可省略该接口（返回 `404`/`501` 时 Core 视为空工具列表）。同一设备上跨 `toolkits` 的 **`tool.name` 必须唯一**。Core 将工具暴露给 Pi Harness，并通过 `RemoteHttpToolkit` 注入 Skydive（同时纳入 `splitter.py` 缓存哈希）。

```json
{
  "toolkits": [
    {
      "toolkitId": "chrome-cdp",
      "promptInstructions": "优先使用 navigate 直接跳转 URL，使用 locate_elements 辅助定位密集控件。",
      "splitterHints": ["明确给出 URL 时优先调用 navigate 工具"],
      "tools": [
        {
          "name": "navigate",
          "description": "Open a URL in the active browser tab",
          "params": {
            "type": "object",
            "properties": {
              "url": { "type": "string", "description": "Target URL" }
            },
            "required": ["url"]
          },
          "timeoutMs": 30000,
          "readOnly": false,
          "idempotent": true,
          "writeAction": false,
          "isSetupTool": true,
          "metaArgBindings": { "url": "target_url" }
        },
        {
          "name": "page_diagnostics",
          "description": "Return console errors, failed network requests, and active page URL",
          "params": { "type": "object", "properties": {} },
          "timeoutMs": 10000,
          "readOnly": true,
          "idempotent": true,
          "writeAction": false
        }
      ]
    }
  ]
}
```

- `params`：冻结为**标准 JSON Schema Object**（`{ "type": "object", "properties": { ... }, "required"?: [...] }`），由单一 Zod/Pydantic 模型派生，禁止自定义简写字符串 DSL。
- `timeoutMs`（可选整数）：工具执行超时毫秒数，默认 `30000`，硬上限 `240000`（低于 Node `undici` 300 秒默认连接超时；Core 使用单次请求专用 dispatcher，不改动全局 `fetch`）。
- `readOnly`（可选布尔，默认 `false`）、`idempotent`（可选布尔，默认 `false`）与 `writeAction`（可选布尔）：对齐 MCP 工具安全注解并区分「导航/视图切换」与「业务数据写入」。省略 `writeAction` 时回退 `!readOnly` 按安全兜底处理；对仅改变前台页面/应用而不改写业务数据的工具（如 `navigate`、`open_app`、`switch_tab`），显式声明 `"writeAction": false`（同时保持 `readOnly: false`），避免误锁只读任务的重试；仅当 `readOnly || idempotent` 为真时才允许超时后重试；一旦任务中实际执行了 `writeAction !== false && !readOnly`（或 `writeAction === true`）的工具，Core/Skydive 锁存 `has_write_action = true` 禁止整案盲目重跑。
- `isSetupTool` 与 `metaArgBindings`：供 `skydive` 通用提取前置准备工具并在前置阶段及运行期 `app_tool` 调用中自动绑定元数据参数。标准键名：`target_url`、`phone`、`password`、`code`、`payment_password`、`swimlane`、`env`。
- 可选通用能力元数据字段：
  - `acceptsScreenSize`（可选布尔）：声明工具是否消费当前视口 `screenSize` 参数（如按屏幕尺寸归一化坐标的定位工具）。
  - `diagnosticRole`（可选枚举 `"dom_locate" | "device_info" | "foreground_app"`）：声明工具的通用诊断语义，供上层按角色自动发现而非硬编码工具名。
  - `webFixtureRole`（可选枚举 `"cookies" | "storage" | "headers" | "http_mock"`）：声明工具的通用 Web 夹具注入语义，供上层按角色装配测试上下文。

### 5.2 `POST /devices/:id/tools/:toolkitId/:toolName`

调用方（如 Skydive `RemoteHttpToolkit`）客户端超时固定设为 `timeoutMs + 5000` ms。Core 等待插件超过 `timeoutMs` 时返回 HTTP `504` `{ "ok": false, "errorCode": "TOOL_TIMEOUT", "outcomeUnknown": true }`。业务层工具失败可返回 HTTP **`200`** `{ "ok": false, "errorCode": "...", "error": "...", "summary": "...", "fatal": false, "outcomeUnknown"?: true }`（不要与传输/路由级 4xx/5xx 混淆）。

请求体：

```json
{
  "args": { "url": "https://example.org" },
  "screenSize": { "width": 1440, "height": 900 },
  "generation": 1,
  "idempotencyKey": "optional-uuid",
  "requestId": "optional-trace-id"
}
```

响应体（支持可选 `content` 多模态内容块 `text | image | artifact` 与 `ledgerEntries`）：

```json
{
  "ok": true,
  "summary": "Navigated to https://example.org",
  "data": { "url": "https://example.org", "ledger_entries": [] },
  "content": [
    { "type": "text", "text": "Navigated to https://example.org" }
  ],
  "ledgerEntries": [],
  "error": null,
  "fatal": false
}
```

- `ledgerEntries`（可选 `Record<string, unknown>[]`）：结构化跨阶段工具账本条目顶层字段，供上层与 `Skydive` 统一收集工具产出的可核验事实（兼容旧版 `data.ledger_entries` 载荷）。

**可选 NDJSON 进度流**：调用方可发送 `Accept: application/x-ndjson, application/json`。支持流式反馈的长耗时工具可返回 `Content-Type: application/x-ndjson`，先输出若干 `{"type":"progress","text":"...","percent":40,"phase":"installing"}` 行，最后以 `{"type":"result", ...ToolCallResponse}` 收尾。

## 6. 插件清单、三模装载与安全边界

### 6.1 `anyscreendive-plugin.json` 三种装载模式

1. **进程内插件（`mode: "in-process"`）**：
   ```json
   {
     "ospVersion": "1",
     "id": "vnc-remote-desktop",
     "name": "VNC Remote Desktop",
     "version": "1.0.0",
     "mode": "in-process",
     "entry": "./dist/index.mjs",
     "skillsDir": "./skills"
   }
   ```

2. **受管本地子进程插件（`mode: "spawn-provider"`，支持 Python / Rust / Go 等任意语言）**：
   ```json
   {
     "ospVersion": "1",
     "id": "ios-usb-bridge",
     "name": "iOS USB Bridge",
     "version": "1.0.0",
     "mode": "spawn-provider",
     "runtime": "binary",
     "command": "./bin/ios-osp-provider",
     "args": ["--stdio-watchdog"],
     "envPassthrough": ["IOS_DEVICE_UDID"],
     "readyTimeoutMs": 15000,
     "skillsDir": "./skills"
   }
   ```
   `spawn-provider` 安全与生命周期契约：
   - **信任边界**：仅加载可信磁盘目录（内置 `plugins/`、`ANYSCREENDIVE_PLUGIN_DIRS`、`~/.config/anyscreendive/plugins.json` 引用目录）且属主为当前用户、非全局可写的清单文件。
   - **启动与权限隔离**：可选 `runtime` 支持 `"binary"`（默认）、`"python"`、`"node"`。`command` 相对插件目录解析，`cwd` 设为插件目录，禁止开启 `shell`（Windows 上须为可执行 `.exe`）。环境变量采用系统基础白名单（`PATH`、`HOME`、`LANG`、`TMPDIR`、`SystemRoot`）加 `envPassthrough` 显式透传，严禁继承 Core 的 LLM `apiKey` 或把 Core 管理 Bearer Token 传给子进程。
   - **专用回环握手**：Core 注入子进程专用的随机 `ANYSCREENDIVE_OSP_TOKEN`、`ANYSCREENDIVE_PARENT_WATCHDOG=1`、`ANYSCREENDIVE_PLUGIN_ID`、`ANYSCREENDIVE_PLUGIN_DATA_DIR`、`ANYSCREENDIVE_CONFIG_DIR` 与 `PYTHONUNBUFFERED=1`，并设 `stdio[0] = "pipe"`。子进程必须仅绑定 `127.0.0.1:0`，在 `readyTimeoutMs`（默认 15 秒）内于 `stdout` 首行输出 `{"osp":"ready","port":N}`；Core 随后带 `Authorization: Bearer <ANYSCREENDIVE_OSP_TOKEN>` 请求 `GET /manifest` 核对 `pluginId` 与 `ospVersion === "1"`。
   - **日志、重启与停止**：握手后的 `stdout`/`stderr` 持续消费并写入 `<dataDir>/logs/plugins/<id>.log`（单文件 5 MiB、保留 2 份轮转，防止管道满死锁）。异常退出按 `1s -> 60s` 退避重启，5 分钟内崩溃满 5 次置 `failed` 停止拉起，稳定运行 10 分钟清零计数。停止时 Core 先关闭 `stdin`（子进程须在收到 `stdin` EOF 后 5 秒内自行退出），满 3 秒未退则清理整个进程树。

3. **外部独立服务（`mode: "http-provider"`）**：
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

凭据规则：所有手工编辑的配置文件（`plugins.json`、清单文件）仅允许使用 `*Env` 环境变量引用；仅通过 `instanceConfigSchema` 表单提交的 `format: "secret"` 字段由插件写入自身 `0o600` 私有存储。对非回环且非 SSH 隧道的明文 VNC 目标地址，插件须输出安全警告日志。

### 6.2 运行时动态自注册

- `POST /api/v1/plugins/register`（须通过 Core 默认全拦截 Bearer 鉴权）：请求体仅允许 `{ "ospVersion": "1", "id", "name", "baseUrl", "token"?, "skillsDir"?, "skills"?, "ttlSeconds"?: 30 }`（`skills` 为可选内联 `[{ "name", "markdown" }]` 数组），**显式拒绝 `mode` 与 `command` 字段**（防止借注册接口触发子进程命令执行），强制校验 `ospVersion === "1"`；若 `id` 与已注册内置或同名插件冲突，则返回 HTTP `409` `{ "ok": false, "errorCode": "PLUGIN_ID_CONFLICT", "error": "..." }`。
- **远端 Skill 路径隔离**：非回环 `http-provider` 返回或注册的 `skillsDir` 会被 Core 忽略（严禁将远端路径当作 Core 宿主机本地目录读取），远端服务须通过内联 `skills` 字段下发 Skill（本机 `plugins.json` 显式配置的本地 `skillsDir` 仍可生效）。
- **可选宿主唤醒通知（`POST /host-resume`）**：外部 `spawn-provider` / `http-provider` 可选实现 `POST /host-resume`（请求体 `{ "reason": "wake" | "network_shift" }`），供 Core 在系统休眠唤醒或切网后通知插件自愈；未实现时返回 `404`/`405` 将被 Core 静默忽略。
- SSRF 防护：`baseUrl` 默认仅允许回环地址（`127.0.0.1`、`localhost`、`::1`）；远程主机须先在 `settings.json` 的 `allowedRemotePluginHosts` 白名单中显式配置（Core 通过 `SettingsStore.onChange` 实时刷新白名单并保留未知扩展字段）。
- 宿主须在 `ttlSeconds / 2` 内重发保活请求，超时未续租时 Core 自动下线该 Provider 下全部设备；`DELETE /api/v1/plugins/:id` 优雅注销。

### 6.3 进程内设备插件导出签名

`mode: "in-process"` 插件与 Core 共享进程内存，**不提供同步死循环或内存耗尽的崩溃隔离**，也不暴露 `registerRoutes`。`dataDir` 为该插件专属隔离目录 `<dataRoot>/plugins/<pluginId>/`：

```ts
export interface InProcessPluginContext {
  readonly dataDir: string;
  readonly configDir: string;
  readonly logger: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
  readonly onHostResume?: (listener: (ev: { reason: "wake" | "network_shift" }) => Promise<void> | void) => () => void;
  readonly notifyDevicesChanged?: () => void;
}

export default function createPlugin(ctx: InProcessPluginContext): Promise<OspDevicePlugin> | OspDevicePlugin;
```

## 7. 核心设备原语与宿主可选扩展边界

为保持 OSP v1 线缆边界极简，协议实现按以下两层清晰切分（对应 `packages/protocol/src/` 的模块边界）：

| 层次 | 对应源码 | 职责范围 |
| --- | --- | --- |
| **OSP v1 四大核心设备原语** | `osp.ts`、`osp-tools.ts` | ① 设备生命周期与清单（`manifest` / `devices` / `lease`）；② 统一视频流与静态截图（`stream` / `screenshot`，默认 `SCREENSHOT = 15000 ms`）；③ 统一超集输入流（`input`）；④ 确定性工具（`tools`，含 `ToolSpec` 角色元数据与 `ToolCallResponse.ledgerEntries`）。任何第三方 `spawn-provider` / `http-provider` 仅实现此四组原语即可完整接入。 |
| **宿主可选扩展能力** | `osp-extensions.ts` | 面向宿主管理与增强体验的可选契约，均不改变四大核心设备原语语义：① **`instance-profiles`**（`listProfiles`、`importProfiles`、`updateProfile`、`deleteProfile`、头像 `data:` URL 上限校验与动态字段选项）；② **`live-view`**（`DeviceDTO.liveView`、`resolveLiveView`、`OspLiveViewEndpoint` 仅限回环的交互式实时视图代理）；③ **`set_stream_mode` 流观看者节流通知**（插件声明 `features: ["live-view"]` 时，Core `DeviceStreamHub` 经 `upstream.handleControl({ type: "set_stream_mode", mode: "media" | "control", hasMediaViewers, hasControlViewers })` 通知上游按当前媒体/控制观看者需求节流，并在上游 WebSocket 重连后自动重放最新需求）；④ **表单与生命周期辅助**（扁平 `instanceConfigSchema`、`host-resume` 唤醒事件、进程内 `OspDevicePlugin` / `OspPluginError` / `ScreenshotOptions` 适配器契约）。 |
