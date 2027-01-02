# AnyScreenDive 架构分层与目录分布

本文说明 AnyScreenDive 的分层架构、数据流、高可用故障域、完整仓库目录分布，以及各层之间的依赖边界。协议字段的精确定义见 [open-screen-protocol.md](open-screen-protocol.md)，编码与验收规范见 [development-standards.md](development-standards.md)。

## 1. 设计目标与核心约束

AnyScreenDive 是面向任意屏幕目标的跨平台 AI 自动化底座，技术栈限定为 TypeScript（Node 24）与 Python（>=3.12）。

- **一切皆屏幕插件**。USB 手机、浏览器、Linux VNC 远程桌面、虚拟机与远程云设备全部通过 Open Screen Protocol（OSP v1）接入，上层 Core、Web 工作台、Pi Harness 与 Skydive 不区分设备来源。
- **单一事实与零跨语言插件胶水**。设备插件仅支持三种装载模式：`in-process`（进程内 TypeScript）、`spawn-provider`（Core 托管的任意语言本地子进程）与 `http-provider`（外部独立 HTTP 与 WebSocket 服务）。工具统一经 HTTP JSON-RPC 暴露，写设备插件无需编写 Python 代码；v1 不内置多主机 Core 级联聚合。
- **上游零侵入**。`skydive/upstream/` 通过 `git subtree` 跟踪 `MiG-NJU/MiniSkydive`（Apache 2.0，初始基线 `f64c032`），严禁修改其内部任何文件；单仓即含完整源码，方便任意下游仓库无公网依赖克隆与同步。
- **类型化宿主扩展面（零动态外部 JS 插件）**。除 OSP v1 设备插件协议外，Core 仅通过 `core/src/server/extension-types.ts` 提供宿主编译期注入的类型化 `CoreExtensionHooks`（`registerPreCoreRoutes`、`registerRoutes`、`registerWsUpgrade`、`piExtension`、`skydiveExtension`、`wsExtension`、`registerPlugins`、`appCatalog` [开源默认 `[]`]，其中 `registerPreCoreRoutes` 亦在 `core/src/server/app.ts` 中受默认全拦截鉴权二次校验保护，公共路由或静态文件豁免绝不会透传至扩展处理器，严禁 `authProvider` 或鉴权前置钩子）；Web 工作台仅提供编译期类型化 `WorkbenchExtensionPack`（`web/workbench/src/extensions/types.ts`），严禁引入运行期动态加载外部 JS 的 UI 插件框架，也不设 Python 插件注册表。
- **标准大模型配置**。Core、Pi Harness 与 Skydive 全部只认标准 OpenAI-Compatible、Anthropic、DeepSeek 与 Ollama 的 `baseUrl` 加 `apiKey` 配置；默认共用一套配置，并支持按需把 Pi 对话模型与 Skydive 视觉操控模型（首期开放实测的 `deepseek` 与 `qwen4` 坐标方言）分开配置。是否开启有状态 KV 缓存由显式布尔开关 `statefulKvCache`（默认 `false`）控制，严禁按 `127.0.0.1` 或私网 IP 猜测。
- **运行时标识隔离**。默认 CLI 为 `anyscreendive` 与 `asd`，默认端口为 `19627`（dev 为 `19628`），默认配置目录为 `~/.config/anyscreendive`，并全部支持通过 `ANYSCREENDIVE_APP_NAME`、`ANYSCREENDIVE_PORT`、`ANYSCREENDIVE_DATA_DIR`、`ANYSCREENDIVE_CONFIG_DIR` 覆盖，方便并行安装或下游发行版无缝复用。

## 2. 六层架构分层

```text
+------------------------------------------------------------------------------+
| L6  客户端层 (Clients)                                                       |
|     - Web Workbench (React 19 + MediaWorker WebCodecs/DirtyRect, Chrome --app)|
|     - CLI (anyscreendive / asd, 无头交互与非交互自动化, exit 0/1/2/3)          |
+--------------------------------------+---------------------------------------+
                                       | HTTP /api/v1/* + WS /ws/{control,chat,stream/:pluginId/:deviceId}
                                       v
+------------------------------------------------------------------------------+
| L5  控制面与编排层 (Core Server & Orchestration, core/src/server, pi, skydive)|
|     - Hono 控制服务 (默认全拦截鉴权、Host/Origin 校验、终身 core.lock、         |
|                      10s 有界优雅退出、registerRoutes + registerWsUpgrade)    |
|     - 宿主生命周期与磁盘治理 (host-events 唤醒/切网、child-registry、自动清盘)  |
|     - Pi Harness 多会话调度 (按设备隔离 SessionController、自愈串行队列)       |
|     - Skydive 任务编排 (stdin EOF 看门狗、字节偏移事件追踪、三态裁决与归档)     |
+------------------+-------------------------------------------+---------------+
                   | Loopback OSP v1                           | In-process / Spawn / HTTP+WS
                   v                                           v
+--------------------------------------------+  +------------------------------+
| L4  视觉执行与审计层 (Skydive, skydive/)     |  | L3  媒体枢纽与插件注册层       |
|     - upstream/ (MiniSkydive git subtree)  |  |     (core/src/media,plugins) |
|     - OspDeviceBackend (单一主设备后端)     |  |     - DeviceStreamHub        |
|     - RemoteHttpToolkit (按工具超时与只读性) |  |       (单上游 + GOP/tileLog) |
|     - SidecarAuditor (异步三态视觉审计)     |  |     - PluginRegistry         |
|     - report/ (14 个可观测产物模块)         |  |       (超时隔板 + 子进程监督) |
+--------------------------------------------+  +--------------+---------------+
                                                               | OSP v1 (4 原语)
                                                               v
+------------------------------------------------------------------------------+
| L2  设备插件层 (OSP v1 Plugins, plugins/* 与 spawn-provider / http-provider)  |
|     - plugins/usb-android        (ADB + scrcpy H.264 + 装包/打开工具)          |
|     - plugins/chrome-cdp         (Chrome CDP JPEG + Mock/Cookie/诊断/实例增删) |
|     - plugins/vnc-remote-desktop (纯 TS RFB 3.8 Tight/CopyRect + 实例增删)    |
|     - 第三方受管子进程 (spawn-provider) / 外部服务 (http-provider)             |
+------------------------------------------------------------------------------+
| L1  共享契约与基础层 (packages/protocol, core/src/{config,llm,shared})         |
|     - @anyscreendive/protocol (OSP v1 + Control API 的 Zod Schema 与 TS 类型) |
|     - 跨平台路径、设置持久化、标准 LLM 客户端、12B/53-bit 帧编解码与工具函数      |
+------------------------------------------------------------------------------+
```

### 各层单一职责与调用方向

依赖严格单向向下，禁止下层反向引用上层：

1. **L1 共享契约层（`packages/protocol`）**：零业务依赖，仅依赖 `zod`。定义 OSP v1 线缆类型（53-bit 安全 PTS、`0x30` 脏矩形 `REFRESH`/`BATCH_END` 标志、`generation` 防旧页误点、`features[]` 能力协商、`instanceConfigSchema` 与工具只读/幂等注解）、控制面 HTTP/WS DTO 与错误码。协议边界统一忽略未知字段以保持向后兼容。
2. **L2 设备插件层（`plugins/*`）**：只依赖 L1 协议类型与目标设备驱动（ADB、CDP、RFB TCP）。向上仅提供 OSP v1 的四项契约：设备生命周期（含可选声明式实例增删）、视频流、操作流、Tools 与 Skills。每个插件使用独立私有数据目录 `<dataDir>/plugins/<pluginId>/`，插件之间严禁互相导入。
   - `plugins/chrome-cdp` 完整托管受管浏览器生命周期、实例新建与删除、Cookie/Header 注入、`Fetch.enable` 网络 Mock、页面诊断（`page_diagnostics`、`eval_console_errors`）、通用只读页面文本快照（`get_page_text`）、`_DOM_LIB_JS` `locate_elements`、多标签页 `generation` 递增、默认 CDP screencast 2K/Retina 推流（按需可选 `liveView` 交互式远端视图）与动态 `{ type: "resize" }`。
     CDP 投屏捕获的是浏览器内容区，而不是模拟布局视口。连接目标和调整分辨率时同步两者；拒绝不符合视口宽高比的投屏帧，并在原生捕获仍受限时限频补发完整视口截图，使画面和输入使用同一坐标系。
   - `plugins/vnc-remote-desktop` 采用纯 TS RFB 3.8（`node:net`）协商 `Tight` / `CopyRect` / `Raw` 与 `ExtendedDesktopSize (-308)`（支持 `SetDesktopSize (251)`、`preferredWidth/Height` 默认 `1920×1080` 及动态 `{ type: "resize" }`），支持声明式实例增删与 `0o600` 私有密钥存储，将服务端 Tight JPEG 与 CopyRect 零重编码封装为 OSP `0x30` `DirtyRectTile`（带 `REFRESH` 与 `BATCH_END` 批次标志）推送至前端 `OffscreenCanvas` 原地重绘，并在 `worker_threads` 中响应 `/screenshot` 全帧合成。
3. **L3 媒体枢纽与插件注册层（`core/src/plugins`、`core/src/media`）**：
   - `PluginRegistry` 与 `SpawnSupervisor` 统一管理内置 `plugins/`、`ANYSCREENDIVE_PLUGIN_DIRS`、`~/.config/anyscreendive/plugins.json` 与运行时 `POST /api/v1/plugins/register`（支持可选内联 `skills`；非回环 provider 忽略远端 `skillsDir`），执行单飞超时隔板与子进程专用回环握手。
   - `DeviceStreamHub` 是每台在线设备的唯一上游连接与唯一上游编码持有者，按需拉流（0 观众即 0 拉流），并在上游未声明 `"binary-input"` 特性时自动将二进制输入（`0x00`/`0x01`/`0x02`/`0x03`）解码为 JSON `DeviceInputEvent`。对 H.264 流维护 GOP 关键帧缓存并在单连接背压超过 512 KB 时丢弃 P 帧；对 `0x30` `dirty-rect` 流维护 `tileLog`（最近一次完整 `REFRESH` 批次加后续增量瓦片，上限 4 MiB 或 600 块）、`awaiting` 开闸状态机及 `512 KB / 128 KB` 双阈值迟滞背压（触发后按 `1s -> 8s` 指数退避请求刷新）。
4. **L4 视觉执行与审计层（`skydive/`）**：严格遵循上游零改动与 Model-First 宪法。`OspDeviceBackend` 通过回环 OSP v1 从 Core 获取视频帧、截屏、`generation` 与 `currentUrl` 并下发归一化操作；`RemoteHttpToolkit` 拉取插件工具清单、遵守单工具 `timeoutMs` 与 `readOnly`/`idempotent` 语义并透传 `ledger_entries`；`CompositeMobileExecutor` 对非 `SystemAlertAware` 设备自动将弹窗工具透传给 `RemoteHttpToolkit`；`SidecarAuditor` 异步独立完成三态（`pass`、`fail`、`inconclusive`）验收。
5. **L5 控制面与编排层（`core/src/server`、`core/src/pi`、`core/src/skydive`）**：Hono 服务采用默认全拦截鉴权中间件（仅放行 `/health`、`/api/v1/health`、`/favicon.ico`、`/auth/bootstrap` 与前端静态文件），强制校验 `Host` 白名单与 `Origin`，持有进程终身 `<dataDir>/core.lock`（启动发现同 `dataDir` 旧实例时由 Core 自行请求平滑关闭并等待最多 10 秒）；内存态 `SessionRegistry` 与控制面 `tasks` 表均由 `lru-cache` 限制容量与 TTL（跳过活跃运行中的会话）。`SettingsStore` 经 `p-queue`（`concurrency: 1`）串行落盘、保留未知扩展字段，并通过 `onChange` 实时广播配置变更。Pi Harness 采用异常自愈串行队列、通过 `spawnHook` 隔离会话环境变量、每回合重读最新 `settingsStore` 模型配置并按设备作用域加载插件 Skill；`runStandaloneDaemon(opts)` 将 `extHooks` 传入 `createCoreApp`，仅暴露 `registerPreCoreRoutes(app, ctx)`（兼容前置路由，受默认全拦截鉴权二次校验保护）、`registerRoutes(app, ctx)` 与 `ctx.registerWsUpgrade(handler)`（`ctx.pluginRegistry` 为收窄的扩展接口，支持 `mountInProcessPlugin` 动态挂载并包裹 `withDriverResilience`）。
6. **L6 客户端层（`web/workbench`、`core/src/cli`）**：`web/workbench` 为纯 React 19 单页应用，首期对高频主流程提供英/中双语切换（默认英文），根据插件 `manifest.instanceConfigSchema` 自动渲染通用「添加设备」表单，并用 `MediaWorker` 卸载全部视频解码与脏矩形贴图；CLI 自动检测并复用或拉起同版本 Core 守护进程，提供 `--json` 输出与稳定退出码（`0`、`1`、`2`、`3`）。

### 核心软件工程设计模式

全仓统一采用以下六项工程设计模式组织状态、接口边界与资源生命周期，不引入脱离实际问题的教条式抽象工厂或依赖注入容器：

1. **纯函数状态机内核与薄 I/O 外壳（Functional Core, Imperative Shell）**：
   - 凡涉及复杂状态迁移的领域模块（`DeviceStreamHub` 的 `awaiting`/`synced` 开闸、`GopCache`/`TileLog` 滑窗截断与 `512 KB / 128 KB` 迟滞背压，`PluginRegistry` 的 `healthy`/`stale`/`evicted` 设备发现状态机，`SessionController` 的双模 `ask_user` 流转，`skydive_ext` 的 `has_write_action` 锁存与三态裁决归约）一律建模为**判别联合类型加纯函数归约器** `(state, event) => { nextState, effects[] }`。
   - 严禁在单个 I/O 类上堆叠多个平行可变布尔字段（如 `connected`、`launching`、`rebindInFlight`、`awaiting` 并存导致非法组合态）。薄外壳仅负责操作套接字、子进程与定时器以执行 `effects[]`，生产类构造函数不保留仅供单测替换的伪回调钩子。
2. **统一驱动端口与同构回环适配器（Uniform Port & Loopback Adapter）**：
   - Core 内部对所有设备插件仅定义单一 `DeviceDriverPort` 接口（1:1 对应 OSP v1 四原语）。`InProcessPluginAdapter` 直接在进程内调用 TypeScript 插件；`HttpOspPluginAdapter` 将同一接口映射为 OSP v1 HTTP 与 WebSocket 调用。
   - `spawn-provider` 与 `http-provider` 完全共用 `HttpOspPluginAdapter`，`SpawnSupervisor` 只管理子进程启停与端口握手，使 `DeviceStreamHub`、控制面路由与 `SessionController` 对插件装载模式完全无感。
3. **韧性装饰器管线（Resilience Decorator Pipeline）**：
   - `listDevices` 单飞合并（Singleflight）、单操作 `AbortSignal.any` 超时隔板、发现轮询局部熔断（`2s -> 30s`）、租约过半自动续期，以及非只读操作超时自动补标 `outcomeUnknown: true`，全部在 `PluginRegistry` 注册边界由装饰器 `withDriverResilience(port, policy)` 统一包裹。具体设备插件只实现干净的硬件或协议逻辑，不重复编写重试与熔断样板。
4. **边界一次解析定型与单一 Schema 派生（Parse, Don't Validate & Single-Schema Derivation）**：
   - `packages/protocol` 中的 Zod Schema（Python 侧为 Pydantic v2 Model）同时充当静态类型（`z.infer`）、Hono 路由入口校验（`@hono/zod-validator`）与 JSON Schema 导出（`zod-to-json-schema`，用于 `ToolSpec.parameters` 与 `instanceConfigSchema`）的唯一事实源。
   - 关键标识与物理标量（`PluginId`、`DeviceId`、`Pts53`、`GenerationId`）采用品牌类型（Branded Types）在系统边界一次解析定型，内部模块直接信任类型，不手写平行 `interface` 或散装 `typeof` 字典判空链。
5. **作用域资源所有权与确定性释放（Scoped Resource Ownership / `AsyncDisposableStack`）**：
   - 统一使用 Node 24 原生 `AsyncDisposableStack`（`Symbol.asyncDispose`）与级联 `AbortSignal` 托管长生命周期句柄（上游流连接、CDP 会话、RFB TCP 套接字、`core.lock`、心跳定时器、子进程管道与 `adb forward` 映射）。资源在获取处即绑定销毁动作，消除在 `stop`、`error`、`close` 多回调分支中遗漏清理导致的句柄与定时器泄漏。
6. **按需引用计数单源发布订阅枢纽（Demand-Driven Ref-Counted Pub/Sub Hub）**：
   - `DeviceStreamHub` 以订阅者引用计数驱动上游生命周期（0 订阅者零拉流，首订阅者建连，末订阅者离开后经短暂宽限期断流）。上游二进制帧以只读 `Uint8Array` 零拷贝分片（`subarray`）进入 `GopCache` 或 `TileLog`，再经每订阅者独立的背压门控扇出，慢观众绝不阻塞上游读取或影响同频道其他观众。

## 3. 核心数据流与高可用故障域

### 3.1 实时投屏与晚加入回放流

```text
Plugin (H.264 / JPEG / 0x30 DirtyRectTile[REFRESH|BATCH_END])
  -> DeviceStreamHub (唯一上游连接 + H.264 GOP 缓存 / DirtyRect tileLog + 双阈值背压)
     - 晚加入者连入 dirty-rect 频道:
       * tileLog 未截断 -> 立即回放 0x80 Session + tileLog
       * tileLog 已截断 -> 标为 awaiting 并按 >=1s 节流合并发送 request_keyframe;
                          插件发出的 REFRESH 瓦片仅推给 awaiting 订阅者，已同步观众跳过冗余数据
     - 分辨率变化 (0x80 Session): 清空 tileLog，全部订阅者置 awaiting，紧跟回放新 REFRESH 批次
     - Skydive 访问 dirty-rect 设备: 统一走 GET /screenshot (插件 worker_threads 合成)，不直接读瓦片流
  -> WS /ws/stream/:pluginId/:deviceId (12B/53-bit 二进制帧头 + 载荷 + 15s ping/pong)
  -> Browser MediaWorker -> OffscreenCanvas (零主线程阻塞绘制)
```

### 3.2 Pi Harness + Skydive 自动化执行流

```text
用户指令 (Web UI interactive / CLI non_interactive)
  -> Core SessionController (自愈串行队列 + 仅加载当前目标设备所属插件的 skillsDir)
  -> Pi Agent 调用 bash / device_control / run_skydive_case / 插件工具
  -> run_skydive_case 经 Core 拉起 Python skydive 子进程 (stdio[0]="pipe" + ANYSCREENDIVE_PARENT_WATCHDOG=1)
     - 目标拆解: splitter.py 结合插件 splitterHints/setupTools 分离动作目标与独立断言
     - 执行闭环: OspDeviceBackend 读流或 /screenshot 并带 expectedGeneration 下发操作
               + RemoteHttpToolkit 按 ToolSpec.timeoutMs (+5s 余量) 调 HTTP Tool RPC，
                 一旦尝试过非 readOnly 工具即锁存 has_write_action=true
     - 独立审计: SidecarAuditor 后台校验断言，输出 pass / fail / inconclusive
     - 产物归档与自动清盘: 写出 summary/events/digest/report/recording 后触发磁盘配额清理
  -> Core events-tail 实时流式推送进度至 Web UI 或等待 CLI 结束返回结构化 JSON
```

### 3.3 高可用与故障域设计

1. **插件超时隔板与局部熔断**：
   - 超时预算：`manifest` 3 秒，`listDevices` 3 秒（清单上限 5 秒，单飞去重），`lease` 5 秒（固定请求 `ttlSeconds: 120` 并在过半时续租），`screenshot` 15 秒（`OSP_TIMEOUTS_MS.SCREENSHOT`），`input` 为 `min(15s, 2.5s + 1s + 20ms * totalTextLength) + waitMs`，`callTool` 取 `ToolSpec.timeoutMs`（默认 30 秒、上限 240 秒，调用方加 5 秒余量）。
   - 熔断边界：熔断退避（`2s -> 30s`）**仅作用于后台设备发现轮询**，不对用户点击或工具调用做快速拒绝。连续轮询失败不超过 3 次时保留上次列表并标 `stale: true`；仅在连续 **2 次成功轮询**均未返回某设备时才拆毁其活跃流通道。
   - 崩溃隔离边界：进程内（`in-process`）插件与 Core 共享 V8 堆，不做内存耗尽或同步死循环隔离（仅对 `unhandledRejection` 按插件路径做堆栈归因记录）；需要进程级故障隔离的第三方与多语言插件统一采用 `spawn-provider`（专用随机回环 Token、崩溃 `1s -> 60s` 退避重启、5 分钟满 5 次置 `failed`）。
2. **统一唤醒与切网检测器（`core/src/server/host-events.ts`）**：
   - 合并定时器跳变与宿主通知为单一事件源（2 秒防抖，恢复执行期间的新信号合并为尾部补跑一次）。POSIX 采用「墙钟增量减单调时钟增量 `> 5s`」识别系统挂起，Windows 采用墙钟跳变；网卡变更采用黑名单过滤（排除 `lo`、`awdl`、`llw`、`bridge`、`docker`、`veth`、`br-`、`virbr`、`vmnet`）。
   - 系统唤醒时重置全部插件轮询熔断器、立即轮询并经 `upstream_reset` 事件重连所有活跃上游（清空 GOP/`tileLog`/分辨率，但保留全部已订阅 `viewers` 并将其统一置回 `awaiting: true`，避免断开重连风暴）；网络接口切换时按设备 `DeviceDTO.transportScope`（`"local" | "network"`）仅重连网络设备流而不打断本地 USB 流，同时向所有 `in-process` 监听器与实现可选 `POST /host-resume` 的外部 Provider 发送唤醒通知。
3. **子进程自毁看门狗与按属主孤儿对账（`core/src/server/child-registry.ts`）**：
   - 主机制：Core 拉起的所有 Python `skydive` 与 `spawn-provider` 子进程一律设 `stdio[0] = "pipe"` 并注入 `ANYSCREENDIVE_PARENT_WATCHDOG=1`；子进程由单一 `stdin` 读取线程监听管道，Core 一旦被 `SIGKILL` 终止，子进程收到 EOF 后在 5 秒内刷盘退出。
   - 兜底对账：按所属 Core 实例分文件写入 `<dataDir>/spawned/<ownerPid>-<ownerStartToken>.json`（记录 `{ pid, pgid, startToken, cmdHash, kind }`）。新 Core 启动后异步回收**属主已死**的分片（探测失败一律不杀；存活且响应的受管 Chrome 直接重挂接，删 `Singleton*` 锁前先确认锁属主已死；`plugins/usb-android` 在自身 `<dataDir>/plugins/usb-android/active-forwards.json` 持久化并自洁 `adb forward`，`ChildRegistry` 保留 `TrackedAdbForwardEntry` 兼容与 `reconcileOrphans()` 残留 `adb forward --remove` 回收，不再暴露零调用 `registerAdbForward`/`unregisterAdbForward`）。
4. **进程终身单例锁与有界优雅退出**：
   - Core 在整个存活期持有 `<dataDir>/core.lock`（记录 `pid` 与 `startToken`）。若默认端口被自家旧版本 Core 占用，先发平滑关闭请求并等待最多 10 秒，不再回退随机端口并发读写同一 `dataDir`；JSONL 读取端容忍末尾半行截断。
   - 收到退出信号（含 Windows `SIGBREAK`）按固定顺序在 **10 秒 `unref` 硬截止时间**内收尾：拒绝新任务（`503`）-> 中止活跃 `skydive` 并等最多 `3.5s` 写完报告 -> 排空会话落盘 -> 并行 `stop()` 各插件（单插件上限 `3s`）-> 删除 `app-control.json` 与 `core.lock` -> 退出；收到第二次信号立即退出。
5. **上下游心跳与磁盘自洁**：
   - 上游 Provider 与下游客户端 WebSocket 均启用 15 秒 `ping/pong`（连续 2 次超时即断开并按 `0.75s -> 4s` 抖动退避重连）；`/ws/control` 单连接缓冲超 `1 MB` 丢弃 `log` 事件、超 `8 MB` 断开。
   - 每次任务结束后自动淘汰超额历史运行（默认保留最近 `200` 次、上限 `5 GiB`，跳过运行中目录）；新任务启动前若可用磁盘低于 `1 GiB` 直接返回 `DISK_LOW` 拒绝执行；会话删除时同步清理关联 `chat-media/`。

### 3.4 多应用跨端协同架构（Multi-App Cross-Application Collaboration）

为在不向开源核心硬编码任何业务包名或词表的前提下支持跨 App 协作（如 OAuth 登录跳转、伴随应用验证与剪贴板交接），系统由四项正交原语组成：

1. **厂商中立 `AppCatalog`**：`packages/protocol/src/app-catalog.ts` 定义 `AppDescriptor`（`appId`、`aliases`、分平台 `packages`、`schemes`、`capabilities`）与纯函数 `resolveAppDescriptor(catalog, query, platform)`。宿主通过 `CoreExtensionHooks.appCatalog` 注入目录（开源默认 `[]`），未登记查询值按原字符串透传 `packageName` 以保持完全向后兼容。
2. **客观焦点遥测（`ForegroundAppAware`）**：设备插件可选暴露只读工具 `get_foreground_app` 与单次调用 `adb_shell_info`（返回 `DeviceForegroundState`：`packageName` 及可选 `activity`、`appId`、`isKeyguardShowing`、`isSecureWindow`、`imeShown`），并支持 scrcpy `DeviceMessage` `get_clipboard` 读取剪贴板（传输层或系统版本不支持时统一返回 `errorCode: "CAPABILITY_UNSUPPORTED"` 及可选 `hint`）。
3. **跨应用生命周期防拉回守卫（Anti-Yank-Back）**：执行引擎区分任务初始 `entry_package` 与运行期动态 `foreground_package`，并记录 `app_transitions` 序列。当 Agent 合法跳转至 OAuth 宿主或系统设置等跨应用界面时，自动拉起守卫以当前 `foreground_package` 为准，严禁把会话强行拉回 `entry_package`。
4. **4 级动态焦点工具路由与提示词裁剪**：工具分发严格按以下优先级路由：
   `explicit args.app/package > foreground_package > wildcard/RemoteHttpToolkit > entry_package`。
   系统提示词组装同时依据 `involved_apps` 按需裁剪跨应用工具说明，避免无关工具描述膨胀上下文。

### 3.5 旗舰开源基准快速开始

两套官方基准均完全经由公开 CLI 与 OSP v1 工具驱动真实应用（官方真值零 LLM-as-a-Judge），完整参数与环境变量见 [benchmarks.md](benchmarks.md)。

- **Web 旗舰 `WebSim`（`websim-admin`：`curated 25 / full 100`）**：
  ```bash
  git clone https://github.com/AnyScreenDive/WebSim.git ~/.cache/anyscreendive-benchmarks/WebSim
  (cd ~/.cache/anyscreendive-benchmarks/WebSim && npm install && npm run build)
  node --no-warnings=ExperimentalWarning ~/.cache/anyscreendive-benchmarks/WebSim/server/index.mjs \
    --port 7890 --db :memory: --eval-mode &
  node evals/run.mjs --suite websim-admin --preset curated \
    --device chrome-cdp:<CHROME_DEVICE_ID> --check-env
  ```
- **Mobile 旗舰 `OmniLife-AppSim v2.3.1`（`appsim`：`curated 34 / full 106`）**：6-APK Redroid 13 组合（`OmniLife-AppSim v2.3.1` `dev.omnilife.app` + 伴随 OAuth 宿主 `AuthSim v2.3.1` `dev.omnilife.authsim` + 上游 Top-4，`OMNILIFE_APK_VERSION=2.3.1`），含 6 道确定性跨应用协同任务（`OL-MA-01`..`OL-MA-06`）、`106/106` 八字段分层预算与 `appTransitions` / `distinctAppsVisited` 遥测。
  ```bash
  node evals/run.mjs --suite appsim --preset curated \
    --device usb-android:<ANDROID_SERIAL> --check-env
  node evals/run.mjs --suite appsim --preset curated \
    --device usb-android:<ANDROID_SERIAL> --install-apks
  ```

## 4. 仓库完整文件夹分布

```text
AnyScreenDive/
├── AGENTS.md                           # AI 编码代理宪章与必过门禁入口
├── LICENSE                             # MIT 许可证
├── THIRD_PARTY_LICENSES.md             # 第三方许可声明（含 skydive/upstream Apache 2.0）
├── README.md                           # 英文主文档
├── README.zh-CN.md                     # 简体中文文档
├── package.json                        # 根工作区脚本（build / typecheck / test / lint）
├── biome.json                          # TypeScript / React 统一格式化与 Lint 规则
├── ruff.toml                           # Python Ruff 规则（显式排除 skydive/upstream）
├── .gitignore
├── .github/
│   └── workflows/
│       └── ci.yml                      # 四栈测试、skydive/upstream 零改动校验与防泄漏 CI
│
├── docs/
│   ├── agent-workflow.md               # 项目演进方向、优先级与多 Agent 蜂群协作规约
│   ├── architecture.md                 # 本文：分层架构、数据流、高可用故障域与目录分布
│   ├── open-screen-protocol.md         # OSP v1 完整线缆协议与插件清单参考
│   ├── development-standards.md        # 编码规范、进程治理、Skydive 宪法与验收门禁
│   ├── engine-evolution-constitution.md# 执行引擎复盘与演进宪法（防打地鼠六条铁律）
│   ├── evaluation-architecture.md      # 统一评测体系架构与五维雷达 v2 双轨计分规范
│   ├── websim-admin-benchmark-rfc.md   # websim-admin 现代双栈 SPA 与五维计分 v2 RFC
│   ├── omnilife-appsim-benchmark-rfc.md# OmniLife-AppSim v2.3.1 跨平台基准与 appsim RFC
│   ├── benchmarks.md                   # WebSim Admin + AppSim 新机可部署基准指南
│   ├── plugin-authoring.md             # 第三方设备插件开发实操指南
│   └── remote-https.md                 # 四级自动 HTTPS、ACME 与远端部署运维指南
│
├── evals/                              # 零编译纯 ESM 统一评测框架（Node 24 标准库）
│   ├── run.mjs                         # 统一评测 CLI（--suite / --preset / --host-tools / --retry-failed / --check-env / --core-url / --data-dir / --local-apk / --resume）
│   ├── sdk/                            # 可被外部仓库直接 ESM import 复用的核心测试 SDK、HAR 录制与五维计分 v2
│   ├── suites/
│   │   ├── websim-admin/               # Web 主套件：AnyScreenDive/WebSim 双栈 SPA (curated 25 / full 100 + Golden Sanity Gate)
│   │   └── appsim/                     # Android/iOS 主套件：appsim 6-APK（OmniLife-AppSim v2.3.1 + AuthSim v2.3.1 + 上游 Top-4，curated 34 / full 106）
│   └── tests/                          # 纯函数计分、多轮 CLI 状态机与回环 HAR 录制契约单测
│
├── packages/
│   └── protocol/                       # @anyscreendive/protocol（L1 零业务依赖）
│       ├── package.json
│       ├── tsconfig.json
│       └── src/
│           ├── index.ts                # 统一导出入口
│           ├── app-catalog.ts          # 厂商中立 AppDescriptor 与 resolveAppDescriptor
│           ├── common.ts               # 整秒 ISO8601、错误码、pluginId 正则与渠道枚举
│           ├── osp.ts                  # OSP v1: features, instanceConfigSchema, DeviceInputEvent, ToolSpec
│           ├── framing.ts              # 12B/53-bit 帧头与 0x30 (REFRESH/BATCH_END) 编解码契约
│           ├── capabilities.ts         # Core GET /api/v1/capabilities 返回契约
│           ├── llm.ts                  # 标准多厂商 LLM 配置、statefulKvCache 与 Pi/Skydive 分离模型 Schema
│           ├── chat.ts                 # AG-UI 会话状态、RunCard 与 ask_user 契约
│           ├── control-events.ts       # /ws/control 增量事件信封
│           └── cli.ts                  # CLI JSON 输出与退出码契约（0/1/2/3）
│
├── core/                               # Node 24 统一守护进程与跨平台 CLI（L3 + L5 + L6 CLI）
│   ├── package.json
│   ├── tsconfig.json
│   ├── esbuild.config.mjs              # 多入口打包: core.mjs, core-runtime.mjs, cli.mjs, pi-chunk.mjs, workers
│   ├── src/
│   │   ├── config/
│   │   │   ├── identity.ts             # ANYSCREENDIVE_{APP_NAME,PORT,DATA_DIR,CONFIG_DIR} 解析
│   │   │   ├── paths.ts                # macOS / Linux / Windows XDG 跨平台路径与每插件私有目录
│   │   │   ├── settings.ts             # settings.json 读写与校验（含配额与 allowedRemotePluginHosts）
│   │   │   ├── runtimes.ts             # Node / Python / adb / Chrome / ffmpeg 可用性探测
│   │   │   └── capabilities.ts         # 汇总宿主能力与已加载插件清单
│   │   ├── llm/
│   │   │   ├── registry.ts             # OpenAI-Compatible / Anthropic / DeepSeek / Ollama 适配
│   │   │   ├── structured-llm.ts       # 结构化 JSON 输出与显式 statefulKvCache 控制
│   │   │   └── stream-fetch.ts         # 按会话隔离的 fetch 与回环代理绕过
│   │   ├── plugins/
│   │   │   ├── types.ts                # DeviceDriverPort 统一端口与 { signal } 签名
│   │   │   ├── resilience.ts           # withDriverResilience 装饰器（单飞、超时隔板、轮询熔断、续租）
│   │   │   ├── registry.ts             # 插件装配、生命周期管理与 /plugins/register
│   │   │   ├── spawn-supervisor.ts     # spawn-provider 子进程握手、独立 Token、日志轮转与崩溃退避重启
│   │   │   ├── http-provider-adapter.ts# 将外部/子进程 OSP v1 服务适配为统一 DeviceDriverPort
│   │   │   └── tool-dispatcher.ts      # 按单工具 timeoutMs (+5s) 与独立 dispatcher 路由工具调用
│   │   ├── media/
│   │   │   ├── framing.ts              # 12B/53-bit Annex-B H.264 / JPEG / 0x30 DirtyRect 解析与 SPS 提取
│   │   │   ├── pure-stream-state.ts    # GopCache、TileLog 与双阈值背压纯函数状态机归约器
│   │   │   ├── stream-hub.ts           # 按需引用计数单上游持有与订阅扇出薄外壳
│   │   │   └── network-recovery.ts     # 网卡快照与接口变化检测
│   │   ├── pi/
│   │   │   ├── pi-chunk.ts             # 懒加载 @earendil-works/pi-coding-agent 与 WASM 初始化
│   │   │   ├── session-controller.ts   # 按设备隔离状态机、自愈串行队列、spawnHook 与按设备挂载 Skill
│   │   │   ├── session-persistence.ts  # JSONL 会话主源（容忍尾行截断）与 .ui.json 异步落盘
│   │   │   ├── host-tools.ts           # run_skydive_case / device_control / ask_user / 插件工具桥接
│   │   │   ├── prompt.ts               # 应用无关通用系统提示词
│   │   │   ├── pure-agui.ts            # AG-UI 事件归约纯函数
│   │   │   ├── pure-ask-user.ts        # interactive / non_interactive 问答状态机纯函数
│   │   │   ├── pure-context-images.ts  # 回合边界历史图片占位裁剪纯函数
│   │   │   └── pure-output-trim.ts     # 工具长输出截断纯函数
│   │   ├── skydive/
│   │   │   ├── runner.ts               # Python skydive 子进程拉起（stdin pipe 看门狗）与信号收尾
│   │   │   ├── events-tail.ts          # 按字节偏移增量读取 events.jsonl
│   │   │   ├── live-reducer.ts         # 实时步进摘要与三态裁决归约
│   │   │   ├── report-history.ts       # 本地运行报告索引、自动配额淘汰与磁盘余量检查
│   │   │   └── markdown-export.ts      # 会话与报告 Markdown 导出
│   │   ├── server/
│   │   │   ├── index.ts                # 守护进程入口、终身 core.lock 与 10 秒有界优雅退出
│   │   │   ├── app.ts                  # Hono 应用、默认全拦截鉴权、registerRoutes 与 registerWsUpgrade
│   │   │   ├── auth-cookie.ts          # 一次性 /auth/bootstrap 票据与 HttpOnly Cookie 签发
│   │   │   ├── host-events.ts          # 统一睡眠唤醒（墙钟减单调时钟）与网卡黑名单切网检测器
│   │   │   ├── child-registry.ts       # 按属主分片的受管子进程/adb-forward 记录与异步孤儿对账回收
│   │   │   ├── sleep-watchdog.ts       # 事件循环延迟监控与无任务空闲自动退出
│   │   │   ├── runtime-wiring.ts       # 集中依赖注入根（CoreRuntime）
│   │   │   ├── routes-devices.ts       # /api/v1/devices/:pluginId/:deviceId/*（含实例增删）、/api/v1/plugins/*
│   │   │   ├── routes-chat-tasks.ts    # /api/v1/sessions/*、/api/v1/tasks/*
│   │   │   ├── routes-system.ts        # /health、/api/v1/capabilities、/api/v1/settings、/api/v1/reports、/api/v1/skills
│   │   │   ├── ws-hub.ts               # 15s 心跳多路复用、control 背压限流与自定义 Upgrade
│   │   │   └── static.ts               # 预压缩 .br/.gz、immutable 缓存与 206 视频拖拽
│   │   └── cli/
│   │       ├── index.ts                # anyscreendive / asd CLI 入口
│   │       ├── daemon-client.ts        # app-control.json 发现、旧版本平滑等待重启与 Bearer 请求
│   │       ├── chrome-app.ts           # 独立 Profile Chrome/Edge --app 窗口拉起
│   │       └── commands/               # devices (含 add/remove), task, sessions, plugins, open, status, doctor
│   └── tests/                          # node --test 契约、超时隔板与故障恢复测试
│
├── plugins/                            # 官方内置 OSP v1 设备插件（L2，零 Python 依赖）
│   ├── usb-android/
│   │   ├── anyscreendive-plugin.json
│   │   ├── package.json
│   │   ├── src/
│   │   │   ├── index.ts                # ADB 设备发现（含可选无线 ADB 实例登记）与 OSP v1 驱动入口
│   │   │   ├── scrcpy-stream.ts        # scrcpy-server-v3.3.3 推送、12B/53-bit H.264 归一化与二进制触控
│   │   │   └── tools.ts                # install_app, open_app, open_url, list_installed_apps, adb_shell_info (含锁屏/安全窗/IME), get_foreground_app, get_clipboard (writeAction 区分)
│   │   ├── skills/
│   │   │   └── android-usb-control/SKILL.md
│   │   └── tests/
│   ├── chrome-cdp/
│   │   ├── anyscreendive-plugin.json
│   │   ├── package.json
│   │   ├── src/
│   │   │   ├── index.ts                # 受管 Chrome 实例增删、存活重挂接、Singleton 死锁核验与 OSP 入口
│   │   │   ├── cdp-session.ts          # Page.startScreencast JPEG 流、generation 追踪与 CDP 输入映射
│   │   │   ├── web-network.ts          # Fetch.enable HTTP Mock、Cookie/Header 注入与 2,000 条网络日志
│   │   │   ├── browser-discovery.ts    # 跨平台 Chrome / Chromium / Edge 发现与隔离 Profile
│   │   │   └── tools.ts                # navigate, get_page_text, list_tabs, switch_tab, http_count, locate_elements, page_diagnostics, eval_console_errors, set_http_mock 等
│   │   ├── skills/
│   │   │   └── web-browser-automation/SKILL.md
│   │   └── tests/
│   └── vnc-remote-desktop/
│       ├── anyscreendive-plugin.json
│       ├── package.json
│       ├── src/
│       │   ├── index.ts                # VNC 实例增删、0o600 私有密钥存储与 OSP v1 驱动入口
│       │   ├── rfb-client.ts           # 纯 TS RFB 3.8 客户端（Tight JPEG 透传 + CopyRect + Raw）
│       │   ├── dirty-rect-stream.ts    # 0x30 (REFRESH/BATCH_END) 打包与 worker_threads /screenshot 合成
│       │   ├── keysym-map.ts           # W3C 键名到 X11 KeySym 与修饰键映射
│       │   └── tools.ts                # clipboard_paste, send_shortcut, reconnect 工具
│       ├── skills/
│       │   └── remote-desktop-vnc/SKILL.md
│       └── tests/
│
├── web/
│   └── workbench/                      # 纯 React 19 + Tailwind v4 + esbuild 工作台（L6，仅编译期类型化扩展包）
│       ├── package.json
│       ├── build.mjs                   # esbuild + Tailwind 打包与预压缩输出
│       ├── src/
│       │   ├── main.tsx
│       │   ├── App.tsx
│       │   ├── extensions/             # 编译期类型化 WorkbenchExtensionPack（零动态外部 JS 插件加载器）
│       │   ├── i18n/                   # en.ts（默认）与 zh-CN.ts 双语词典（首期覆盖高频主流程）
│       │   ├── store/                  # Zustand 状态、apiClient、路由与 WS 传输
│       │   ├── workers/
│       │   │   └── media-worker.ts     # WebCodecs H.264 + JPEG + 0x30 DirtyRectTile OffscreenCanvas 离屏绘制
│       │   ├── lib/                    # 12B/53-bit 解析、双模输入编码、instanceConfigSchema 通用表单校验
│       │   ├── components/             # 设备列表、通用添加设备弹窗、LiveViewportCanvas、报告历史、设置页
│       │   └── chat/                   # Pi Harness 对话线程、RunCard、AskUserCard、思考抽屉
│       └── tests/
│
├── skydive/                            # 纯 Python >=3.12 多端视觉自动化引擎（L4）
│   ├── pyproject.toml                  # setuptools 配置（仅公开 PyPI 依赖）
│   ├── README.md
│   ├── upstream/                       # git subtree -> MiG-NJU/MiniSkydive（0-diff，基线 f64c032）
│   ├── skydive_ext/
│   │   ├── __init__.py
│   │   ├── __main__.py
│   │   ├── devices/
│   │   │   ├── protocol.py             # 冻结 DeviceBackend / DeviceFrame / TargetGenerationAware 协议
│   │   │   ├── osp_device.py           # 主后端：OspDeviceBackend（H.264/JPEG 流、dirty-rect /screenshot、generation）
│   │   │   ├── h264_decoder.py         # H.264 解码与 SPS 分辨率解析
│   │   │   ├── settle.py               # 纯亮度/宏块差分亚秒级帧稳定采样（MotionGate）
│   │   │   ├── video_recorder.py       # 零阻塞 MP4 录制
│   │   │   ├── local_adb.py            # 轻量独立 CLI 直连 Android USB 回退
│   │   │   └── cdp_web.py              # 轻量独立 CLI 直连 Chrome CDP 回退
│   │   ├── tools/
│   │   │   ├── protocol.py             # 冻结 AppToolkit / ToolSpec (含 timeoutMs/readOnly/idempotent) 协议
│   │   │   ├── remote_http_toolkit.py  # 按单工具超时调 HTTP JSON-RPC、记录非只读工具触发与 ledger_entries
│   │   │   └── registry.py             # 运行时工具装配器
│   │   ├── engine/
│   │   │   ├── cli.py                  # python -m skydive_ext 入口与单一 stdin 线程父进程看门狗
│   │   │   ├── session_runner.py       # S1 闭环 + S2 反思（time.monotonic 预算与动态 has_write_action）
│   │   │   ├── composite_executor.py   # 动作执行、generation 守卫与向 RemoteHttpToolkit 透传弹窗工具
│   │   │   ├── splitter.py             # 结合插件 splitterHints/setupTools 拆分动作目标与独立断言
│   │   │   ├── sidecar_auditor.py      # 异步视觉审计（三态裁决 + 高清 ROI 裁切 + 时序连拍）
│   │   │   ├── cross_stage_ledger.py   # 模型驱动跨阶段视觉账本
│   │   │   ├── credentials.py          # 标准 LLM 环境变量、显式 stateful_kv 与 sanitize_no_proxy()
│   │   │   ├── prompts.py              # 极简应用无关通用系统提示词
│   │   │   └── profiles/               # deepseek.py, qwen4.py（实测坐标方言配置）
│   │   └── report/                     # 应用无关报告、录屏与取证归档模块
│   ├── cases/                          # 公开示例用例（Web / Android / Linux VNC 公开页面）
│   └── tests/                          # pytest 离线测试套件
│
├── skills/
│   └── anyscreendive/
│       └── SKILL.md                    # 供外部 AI Agent 安装使用的 CLI 驱动 Skill
│
└── scripts/
    ├── repo-lint.sh                    # 全栈静态检查、文件行数上限与架构边界门禁
    ├── leak-check.mjs                  # 敏感密钥、私网 IP 与非公开标识扫描门禁
    ├── check-cli-skill-sync.mjs        # CLI 命令、退出码与 SKILL.md 契约一致性检查
    └── verify-oss-e2e.mjs              # USB Android / Chrome CDP / Linux VNC 及故障演练端到端脚本
```

## 5. 架构边界红线（不可越界规则）

以下边界直接由 `scripts/repo-lint.sh` 与 CI 门禁机械执行，避免架构在迭代中退化。

| 边界维度 | 禁止行为 | 正确做法 |
| --- | --- | --- |
| `packages/protocol` 依赖 | 引入运行期业务逻辑、特定插件枚举或 `.strict()` 拒绝未知字段 | 保持纯 Zod 契约、开放 `string` 扩展与边界忽略未知字段 |
| `plugins/*` 边界与隔离 | 插件间互相导入、调用 `registerRoutes`、或假定进程内插件具备崩溃隔离 | 仅实现 OSP v1 四原语；需要崩溃与内存隔离的插件必须走 `spawn-provider` |
| 子进程权限与锁安全 | 把 Core 管理 Bearer Token 传给插件子进程；从不可信/全局可写目录启动 `spawn-provider`；在属主 PID 存活时删 Chrome `Singleton*` 锁 | 为每个 `spawn-provider` 签发仅回环有效的独立 `ANYSCREENDIVE_OSP_TOKEN`；删锁或杀孤儿前必须先核实属主已死 |
| `core/src/pi/` 环境与队列 | 读写 `process.env.ANYSCREENDIVE_*`、猴子补丁 `globalThis.fetch`、跨设备注入 Skill 或手写裸 `.then()` 串行 Promise 链 | 通过 `spawnHook`、`streamFn`、按设备 Skill 作用域与 `p-queue`（`concurrency: 1`）隔离 |
| `core/src/server/` 鉴权边界 | 仅按路径前缀黑名单鉴权或默认放行远程插件自注册 | 采用默认全拦截鉴权白名单豁免；`/plugins/register` 拒绝 `mode`/`command`、冲突返回 `409 PLUGIN_ID_CONFLICT` 且默认仅允许回环 `baseUrl` |
| `skydive/upstream/` 修改 | 直接编辑或提交任何 `skydive/upstream/` 内部改动 | 所有定制在 `skydive/skydive_ext/` 通过子类化与组合实现 |
| `skydive/` 业务与 KV 规则 | 写死具体 App 包名/词表/OCR 门控，或按 `127.0.0.1` 猜测有状态 `llama-server` | 工具走 `RemoteHttpToolkit`，有状态 KV 由显式 `statefulKvCache` 开关控制 |
| `web/workbench/` 扩展 | 在开源前端引入运行期动态外部 JS 插件加载器或非类型化全局注入 | 仅通过编译期类型化 `WorkbenchExtensionPack` 与 `DeviceCapabilities`/`instanceConfigSchema` 扩展界面 |
