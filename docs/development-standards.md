# AnyScreenDive 开发与工程规范

本文定义 AnyScreenDive 仓库的编码规范、进程治理、插件实现规范、Skydive 工程宪法、自动化门禁与验收流程。凡是能用脚本或 Lint 检查的规则，均同步固化在 `scripts/repo-lint.sh` 与 CI 中，不只靠人工口头约定。

## 1. 核心工程原则

- **边界校验，内部信任**。所有外部输入（HTTP 请求体、CLI 参数、配置文件、OSP 协议帧、环境变量）只在系统入口用 Zod（配合 `@hono/zod-validator`）或 Pydantic 校验一次（协议边界统一忽略未知字段，禁止 `.strict()` 破坏向后兼容），往内部传递定型领域对象与品牌类型，不在内部函数逐层重复做 `typeof` 判空或手写平行 `interface`。
- **纯函数状态机内核与薄外壳**。复杂状态流转建模为判别联合类型加纯函数归约器 `(state, event) => { nextState, effects[] }`，严禁在 I/O 类上堆叠散装布尔状态位，也严禁为写单测在生产类构造函数中暴露伪注入回调。
- **开源库优先，禁造基础设施轮子**。超过 30 行的通用基础设施能力（并发队列、退避重试、子进程与进程树清理、原子写盘、跨平台目录、图像合成、CDP 客户端、无头无障碍组件与国际化）一律使用全仓锁定的宽松协议开源库或 Node 24 / Python 3.12 原生标准能力，严禁重复手写易出错的底层轮子。
- **先减后加与文件体量预算**。单个源码文件硬上限 **1,000 行**，建议保持在 **600 行** 以内。新增模块或接近上限前，先删除零调用旧代码与透传封装层，禁止靠拆出无语义的 `_helpers2` 文件凑数。
- **克制抽象**。只有一个调用方的逻辑直接写在调用处，不提前抽接口与工厂；跨模块仅通过清晰的契约类型交互，避免引入重型 DI 框架或全局可变单例。
- **零侵入单仓纯净性与开源脱敏红线**。开源仓库（含代码、文档、RFC、测试夹具与 Git 提交记录）严禁出现私有域名、私服镜像（仅允许公开 `registry.npmjs.org` 与 PyPI）、硬编码密钥、个人或公司内网 IP、内部研发统计提交标记（commit trailer）、开发者本机绝对路径与个人账号（如宿主机 home 绝对路径或 `file://` 协议 Markdown 链接），以及任何非公开业务产品名、缩写、真实通道编码、测试账号/税号或成组内部业务文案指纹。所有基准应用与测试夹具必须 100% 原创合成，且每次提交与推送前必须通过 `node scripts/leak-check.mjs`。

## 2. TypeScript 与 Node 24 Core 规范

### 2.1 运行时、串行队列与构建约定

- 最低运行环境为 **Node 24**，全部源码采用原生 ESM（`"type": "module"`）与 TypeScript 严格模式（`"strict": true`、禁止隐式 `any`），使用 `biome.json` 统一格式化与静态检查。
- 禁止在 `core/src/pi/` 与 `core/src/server/` 中读写 `process.env` 来传递会话参数。Pi 会话必须经 `createBashToolDefinition(cwd, { spawnHook })` 注入每会话隔离环境变量，LLM 请求通过按会话绑定的 `streamFn` 传入独立 `fetch`，禁止猴子补丁 `globalThis.fetch`。
- **异常自愈串行队列与确定性释放**：单会话或单设备串行异步任务统一使用 `p-queue`（`new PQueue({ concurrency: 1 })`），严禁手写裸 `chain = chain.then(fn)` Promise 链导致单次异常后整条队列永久死锁；套接字、定时器、文件锁与子进程句柄统一使用 Node 24 `AsyncDisposableStack` 与 `AbortSignal` 登记释放。
- **回环代理绕过**：指向 `127.0.0.1`、`localhost` 与 `::1` 的内部回环 HTTP 与 WebSocket 请求必须显式绕过 `HTTP_PROXY` 与 `HTTPS_PROXY`。Node 侧使用 `127.0.0.1,localhost,::1`，传给 Python 子进程或在 `skydive_ext` 入口必须经 `sanitize_no_proxy()` 将裸 `::1` 规范化为带方括号的 `[::1]`（防止 Python `urllib`/`httpx` 执行 `urlsplit("//::1")` 崩溃）。
- **零主线程阻塞**：冷启动路径严禁同步加载 Pi SDK 与 WASM 模块（通过 `pi-chunk.mjs` 按需懒加载）；禁止在运行期执行 `execFileSync`（包括孤儿进程探测在 POSIX 用异步 `ps`、在 Windows 用后台异步 PowerShell `Get-CimInstance Win32_Process`）或重型同步图像编码/SQLite 操作。
- 禁止按 `127.0.0.1` 或私网 IP 猜测 LLM 端点为有状态 `llama-server`；有状态 KV 缓存模式必须由显式配置项 `statefulKvCache: boolean`（默认 `false`）开启。

### 2.2 控制面安全与数据契约

- `app.ts` 鉴权中间件采用**默认全拦截加显式白名单豁免**（仅豁免 `/health`、`/api/v1/health`、`/favicon.ico`、`/auth/bootstrap` 与前端静态文件），确保通过 `registerRoutes` 挂载的全部扩展路由自动受鉴权保护。
- 非回环绑定默认启用 `--tls auto`，除非在 TLS 反向代理后显式设置 `allowInsecureHttp: true` 或 `ANYSCREENDIVE_ALLOW_INSECURE_HTTP=1`（兼容旧别名 `allowInsecureRemoteBind` / `ANYSCREENDIVE_ALLOW_REMOTE_BIND=1`），否则拒绝以明文 HTTP 暴露。
- 浏览器配置推送脚本（`/profiles/push.sh`、`/profiles/push.ps1`）仅允许经 HTTPS 上传（`local-ca` 模式下先校验证书指纹 SHA-256）并使用一次性短期票据。
- 出站地址守卫拦截链路本地与云元数据 SSRF 目标，包括 `169.254.*`、`fe80::/10`、`metadata.google.internal`、`metadata.goog`、IPv4 映射 IPv6 地址（`[::ffff:169.254.*]` / `[::ffff:a9fe:a9fe]`）、`fd00:ec2::254` 与 `100.100.100.200`。
- 所有路由强制校验 `Host` 白名单（仅回环地址或显式配置的绑定主机）与 `Origin` 同源性。
- 浏览器访问必须通过一次性短期票据 `GET /auth/bootstrap?ticket=<nonce>`（30 秒过期、单次消费）换取 `HttpOnly; SameSite=Strict` 会话 Cookie，严禁在 URL 中暴露持久 Bearer Token。
- `POST /api/v1/plugins/register` 显式拒绝 `mode` 与 `command` 字段、强制校验 `ospVersion === "1"`，且默认仅放行回环 `baseUrl`。
- `app-control.json` 在 POSIX 系统上强制设置 `0o600` 权限并采用临时文件加 `rename` 原子写入。
- 全部 HTTP 与 JSON DTO 时间戳统一输出整秒 UTC ISO8601（`YYYY-MM-DDTHH:mm:ssZ`）；OSP 视频帧头 `pts` 严格限制在 **53-bit** 安全整数范围内（`0x001F_FFFF_FFFF_FFFF`）。

### 2.3 CLI 退出码与双模交互契约

- 桌面 Web UI 始终以 `interactionMode: "interactive"` 调用 Pi Harness，支持无超时行内 `ask_user` 卡片与零工具确认弹窗。
- CLI 与外部任务接口（`POST /api/v1/tasks`、`anyscreendive task run`）始终以 `interactionMode: "non_interactive"` 运行，绝不阻塞等待桌面 UI。
- 任何 CLI 子命令（含 `asd devices add/remove`）、退出码或交互参数变更，必须在同一提交同步更新 `skills/anyscreendive/SKILL.md` 并通过 `scripts/check-cli-skill-sync.mjs`。退出码冻结为：`0`（成功）、`1`（失败或 `inconclusive`）、`2`（参数或配置错误）、`3`（`needs_input`，JSON 必含 `status`、`sessionId`、`pendingQuestion`）。

### 2.4 进程生命周期、单例锁与磁盘治理

- **进程终身单例锁**：Core 存活期全程持有 `<dataDir>/core.lock`（记录 `pid` 与 `startToken`）。版本升级或端口已被自家旧 Core 占用时，先请求旧进程平滑关闭并最多等待 10 秒，严禁回退随机端口并发写同一 `dataDir`；会话 JSONL 读取端必须容忍末尾半行截断。
- **子进程看门狗与按属主孤儿回收**：Core 拉起的所有 Python 子进程与 `spawn-provider` 必须设 `stdio[0] = "pipe"` 并传 `ANYSCREENDIVE_PARENT_WATCHDOG=1`，同时在 `<dataDir>/spawned/<ownerPid>-<ownerStartToken>.json` 原子登记 `{ pid, pgid, startToken, cmdHash, kind }`（POSIX 启用独立进程组以便 `-pgid` 清理，Windows 用 `taskkill /T /F`）及 `{ kind: "adb-forward", serial, port }`。后台回收仅处理属主 Core 已死的分片，探测失败时一律不杀（宁漏勿误杀）；存活且响应的受管 Chrome 直接重挂接，删除 Chrome `Singleton*` 锁前必须先核实锁属主 PID 已死。
- **10 秒有界优雅退出**：处理 `SIGINT`、`SIGTERM` 及 Windows `SIGBREAK`，按「拒绝新任务（`503`）-> 中止 `skydive` 等最多 `3.5s` 刷盘 -> 排空会话 -> 并行 `stop()` 插件（上限 `3s`）-> 删 `app-control.json` 与 `core.lock` -> 退出」顺序执行，由 `10s` `unref` 定时器硬兜底，收到第二次信号立即退出。
- **自动磁盘配额清理**：每次运行结束后自动清理历史记录（默认保留最近 `200` 次、上限 `5 GiB`，跳过活跃运行）；可用磁盘低于 `1 GiB` 时拒绝新任务并返回 `DISK_LOW`；删除会话时同步删除关联 `chat-media/`。

## 3. 开源库优先与依赖治理规范

### 3.1 全仓锁定标准开源栈（同领域唯一选型）

非领域核心的通用能力必须优先复用以下经验证的开源库与运行时内置能力，禁止在同一仓库为同一用途引入第二套竞品库，也禁止已安装开源库却在业务代码中手写劣质替代品：

| 能力领域 | 锁定开源库 / 原生原语 | 严禁手写的反模式 |
| --- | --- | --- |
| 串行队列、并发控制与退避重试 | `p-queue`、`p-retry`、`AbortSignal.timeout` / `AbortSignal.any` | 手写 `chain = chain.then(...)` 串行链、自写 `while` 睡眠重试循环 |
| 子进程托管与进程树清理 | `execa`、`tree-kill` | 裸拼 shell 命令串、手写跨平台 `taskkill` / 信号树递归包装 |
| HTTP/WS 服务、客户端与校验 | `hono`、`@hono/node-server`、`@hono/zod-validator`、`ws`、`reconnecting-websocket`、`undici` | 手写请求体 `asRecord` 判空链、手写前端 WS 断线重连状态机 |
| 单一契约与 JSON Schema 派生 | `zod`、`zod-to-json-schema`、`pydantic>=2.6` | 手写与 Zod 平行的 TypeScript `interface` 或手写重复 JSON Schema 字面量 |
| 原子写盘、系统路径、配置与归档 | `write-file-atomic`、`env-paths`、`lru-cache`、`fflate`、`yaml` | 自写临时文件加 `rename`（易漏 Windows 重试与权限同步）、手写各 OS 目录矩阵、手写 YAML 子集解析 |
| 服务端图像、尺寸探测与脏块合成 | `sharp`（Node `worker_threads`）、`image-size`（Node 纯 JS 头探测）、`Pillow`（Python `skydive_ext`） | 在 Node 中手写纯 JS 像素编解码循环合成 `/screenshot` 或手写 PNG/JPEG 头偏移解析 |
| 设备连接协议辅助 | `chrome-remote-interface`、`@puppeteer/browsers`、`@yume-chan/scrcpy`（配合 `execa` 调 `adb`，完整支持 macOS / Linux / Windows） | 手写 CDP JSON-RPC `Map<id, Promise>` 挂起表、手写各 OS 浏览器下载与 `Info.plist` 正则解析 |
| 前端无障碍组件、渲染与国际化 | React 19、`@base-ui/react`、`zustand`、`@assistant-ui/react`、`@tanstack/react-virtual`、`fast-json-patch`、`react-markdown`、`remark-gfm`、`react-textarea-autosize`、`i18next` + `react-i18next`、`sonner`、`lucide-react`、Tailwind v4 | 手写模态框焦点陷阱、菜单键盘导航、三层重叠 Markdown 解析或散装字符串拼接国际化 |

> **审慎自研边界说明**：`plugins/vnc-remote-desktop` 的 RFB 3.8 零重编码协议层（`rfb-client.ts` 668 行 + `rfb-codec.ts` 624 行 + `keysym-map.ts` 181 行，基于 `node:net`、`node:zlib` 4 路持久 `Inflate` 与 OpenSSL 3 `des-ede3-ecb`）保留自研。尽管 `rfb2`（v1.1.0，MIT）已现代化为零依赖 TS/ESM 并支持 Tight、`ExtendedDesktopSize` 与 `SetDesktopSize`，但其 Tight JPEG 接口要求同步传入 `decodeJpeg(buf) -> RGBA` 将压缩块解码为原始像素，无法向 OSP v1 `0x30` `DirtyRectTile` 直接透传未解码的 Tight JPEG（`0x90`）/ Tight PNG（`0xA0`）原始字节；其 `/screenshot` 按需全帧合成仍交由 `sharp` 完成。

### 3.2 新增第三方依赖四条准入红线

新增任何 npm 或 PyPI 依赖前必须满足以下四条底线，并由 `scripts/repo-lint.sh` 在 CI 中校验：

1. **宽松开源许可证白名单**：运行时依赖严守 `MIT`、`Apache-2.0`、`BSD-2-Clause`、`BSD-3-Clause`、`ISC` 与 `0BSD`；文件级弱传染 `MPL-2.0` 仅限未修改的前端构建期 `devDependencies`（如 `lightningcss`），并须在 `THIRD_PARTY_LICENSES.md` 显式登记（`sharp` 动态链接的可选预编译包例外与 `certifi` / `node-forge` 双协议选型说明同见 `THIRD_PARTY_LICENSES.md`）；严禁引入 `GPL`、`AGPL`、`LGPL`、`SSPL` 或 `UNLICENSED` 依赖。
2. **零安装期本地编译**：含原生二进制的包必须自带 `darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64` 与 `win32-x64` 预编译产物（如 `sharp`、`esbuild`），严禁引入在 `npm install` 阶段触发本地 `node-gyp` C++ 编译的包。
3. **持续维护与体量克制**：必须兼容 Node 24 原生 ESM（或 Python >=3.12），不得为不足 30 行的简单运算引入微型包，也不得引入长期停更且锁死高危传递依赖的废弃库。
4. **零僵尸依赖**：`package.json` 与 `pyproject.toml` 声明的每一项运行时依赖必须在源码中有真实导入，严禁留下“装而不用”的残留依赖。

## 4. OSP v1 设备插件开发规范

- **一目录一插件与独立数据目录**。每个官方插件放在 `plugins/<plugin-id>/`（`pluginId` 匹配 `^[a-z0-9][a-z0-9-]{0,62}$`），使用独立私有目录 `<dataDir>/plugins/<pluginId>/` 原子持久化实例数据；设备插件不得调用 `registerRoutes`，且须如实理解进程内插件不做崩溃隔离。
- **超时、`{ signal }` 与心跳**。进程内插件所有 I/O 方法须接收并检查 `{ signal?: AbortSignal }`，在派发底层动作前若已超时取消必须立即中止；`stop()` 必须幂等并在 `3s` 内完成；所有流服务必须响应 `15s` WebSocket `ping` 心跳。
- **`spawn-provider` 安全约束**。仅从当前用户所有且非全局可写的可信目录加载清单；不开 `shell`（Windows 须为 `.exe`），使用最小环境变量白名单加 `envPassthrough` 及子进程专用回环 `ANYSCREENDIVE_OSP_TOKEN`（严禁传入 Core 管理 Token），持续消费 `stdout`/`stderr` 写入轮转日志，收到 `stdin` EOF 后 5 秒内自行退出。
- **凭据安全**。手工编辑的配置文件严禁存明文密钥（一律用 `passwordEnv`、`tokenEnv`）；仅通过 `instanceConfigSchema` 表单提交的 `format: "secret"` 字段由插件写入自身 `0o600` 私有存储且绝不回显或打日志。
- **按设备隔离 Skill 与统一 `adb` 路径解析**。插件 `skills/<skill-name>/SKILL.md` 仅注入操作该插件所属设备的会话，禁止跨设备全局注入。Android `adb` 可执行路径在 Core、插件与评测脚手架间统一按 `ADB_PATH || ANYSCREENDIVE_ADB_PATH || ANDROID_ADB_BIN || ADB_BIN` 优先级解析（`evals/suites/appsim` 兼容旧版 `ANDROID_ADB` 回退）。
- **工具提示与可选跨应用能力**。导航/拉起应用类工具必须显式标注 `writeAction: false` 以区分业务数据写入；`ToolCallResponse.hint` 用于返回非致命可操作提示；设备或传输层不支持可选能力（如 `get_clipboard` 或 `get_foreground_app`）时返回稳定错误码 `CAPABILITY_UNSUPPORTED`。`ForegroundAppAware` 设备通过 `get_foreground_app` 与单次调用 `adb_shell_info` 输出 `isKeyguardShowing`、`isSecureWindow` 与 `imeShown` 客观焦点遥测。

## 5. Python Skydive 引擎宪法

- **上游零修改硬门禁**。严禁改动 `skydive/upstream/` 下任何文件；同步上游一律经 `git subtree pull --prefix=skydive/upstream miniskydive-upstream main --squash`，CI 强制校验零手工改动。
- **单一 `stdin` 看门狗与单调时钟**。仅在环境变量 `ANYSCREENDIVE_PARENT_WATCHDOG=1` 显式开启时启用父进程看门狗，且全进程只允许保留**一个** `stdin` 读取线程（同时负责分发 NDJSON 指令与在读到 EOF 后 5 秒内刷写 `interrupted` 报告退出）；任务耗时预算统一使用 `time.monotonic` 计时，不受系统休眠墙钟跳变污染。
- **决策完全交给模型（Model-First）**。严禁在 `skydive_ext/` 引入 OCR 规则门控、经验缓存状态机、业务关键词词表、加载占位词表或坐标禁区。
- **动作与审计解耦及动态写操作锁存**。`splitter.py` 结合插件 `splitterHints`/`setupTools`（计入缓存哈希）拆分动作与断言；`SidecarAuditor` 后台独立输出 `pass`、`fail`、`inconclusive`（`inconclusive` 恒对应 `passed = false` 与退出码 `1`）。`has_write_action` 定义为「用例显式标记为真，或运行中实际执行了 `writeAction === true`（未声明 `writeAction` 时回退 `readOnly !== true`）的插件工具或写类 GUI 操作」；导航/拉起应用类工具（如 `navigate`、`open_app`）通过 `writeAction: false` 与业务数据写分离，一旦锁存为真严禁盲目自动重跑；`RemoteHttpToolkit` 按单工具 `timeoutMs + 5s` 独立设置请求超时。
- **应用无关、多应用协同与上游字段透传**。宿主通过 `CoreExtensionHooks.appCatalog` 注入厂商中立 `AppCatalog`（`AppDescriptor` + `resolveAppDescriptor`，开源默认 `[]`）；跨应用执行区分 `entry_package` 与动态 `foreground_package` 并记录 `app_transitions` 以防止自动拉回原应用；工具路由严格遵循 `explicit args.app/package > foreground_package > wildcard/RemoteHttpToolkit > entry_package`，并按 `involved_apps` 裁剪提示词。`CompositeMobileExecutor` 对非 `SystemAlertAware` 设备自动透传弹窗工具给 `RemoteHttpToolkit`；`_wrap_mobile_frame` 完整透传 `display_bounds` 与 `display_id`；`ExtDualModeLLM._supports_template_kwargs` 仅在显式 `stateful_kv` 或 `qwen4` 时注入参数。
- **跨平台代码风格**。最低 Python 3.12，零 NumPy/OpenCV/OCR 依赖；临时目录用 `tempfile.gettempdir()`，路径分隔符用 `os.pathsep`；必须通过 `ruff check` 与 `pytest`。

## 6. Web Workbench 前端规范

- **离屏解码与脏矩形批次贴图**。H.264（WebCodecs）、JPEG（`createImageBitmap`）与 `0x30` `DirtyRectTile`（含 `REFRESH`/`BATCH_END` 与 `3=copy-rect` 画布自拷贝）全部在 `workers/media-worker.ts`（`OffscreenCanvas`）中完成，React 主线程禁止接收逐帧二进制数据；流式消息经 `requestAnimationFrame` 合并。
- **通用实例创建、双语国际化与 Tailwind v4 主题注册**。根据插件 `manifest.instanceConfigSchema` 自动渲染添加设备表单与字段级校验错误；主流程可见文案经 `web/workbench/src/i18n/` 读取（默认英文 `en`，一键切换 `zh-CN`）；仅允许编译期类型化 `WorkbenchExtensionPack` 扩展，严禁运行期动态外部 JS UI 插件加载器；凡通过 Tailwind 工具类引用自定义语义色（如 `border-wb-*`/`bg-wb-*`），必须在 `web/workbench/src/styles/workbench.css` 的 `@theme inline` 注册并核验 `dist/workbench.css` 产物。
- **视觉克制与无布局偏移**。异步数据预留几何尺寸，动态数字使用 `font-variant-numeric: tabular-nums`，交互动效控制在 300ms 内并响应 `prefers-reduced-motion`。

## 7. 测试分层与反无意义单测宪法

自动化测试只服务于保护调用方可观测的外部契约与协议不变量，严禁堆砌自欺欺人的 Mock 单测或为凑覆盖率污染生产代码。各子包测试代码总行数硬上限控制在生产代码行数的 **35%** 以内（由 `scripts/repo-lint.sh` 强制校验）。

### 7.1 仅允许编写的三类高信噪比测试

1. **纯函数状态机与线缆编解码测试（零 Mock）**：直接针对纯函数测试 12B/53-bit 二进制帧打包解包、`0x30` 脏矩形 `REFRESH`/`BATCH_END`、`GopCache` 与 `TileLog` 归约器、双阈值背压迁移、`sanitize_no_proxy()`、`has_write_action` 动态锁存、三态裁决归约及 JSONL 尾行截断恢复。纯输入对纯输出，无需任何替身或定时器等待。
2. **真实回环边界集成测试（零传输层 Mock）**：在 `127.0.0.1:0` 拉起真实 Hono `createCoreApp`、真实 `ws` 连接、真实最小 `spawn-provider` 子进程与临时 `dataDir`，端到端验证默认全拦截鉴权、`core.lock` 互斥、`stdin` EOF 父死子退看门狗、单飞超时隔板与 CLI 退出码（`0`/`1`/`2`/`3`）。
3. **真实设备实屏端到端与故障演练（交付主门禁）**：在真实 USB Android、真实受管 Chrome 与真实 Linux VNC 服务端上跑通完整链路与 4 项故障演练。

### 7.2 正面编写准则（怎么写出高信噪比的单测与集成测试）

文件数量与 35% 占比只是上限约束；每新增一条单测或集成测试，还必须满足以下五项正面工程准则：

1. **先问“值不值得测”，只保护对外契约与不变量**：优先测试纯状态机迁移、协议编解码、跨边界硬契约（HTTP 状态码与稳定 `errorCode`、CLI 退出码 `0/1/2/3`、`core.lock`、子进程 EOF 看门狗、HAR 格式）以及确定性物理 Bug 的最小回归复现；不测无分支透传胶水、第三方库自身行为或私有实现细节。
2. **强制反证检验（先红后绿）**：每条针对修复或新不变量的测试都必须满足——**“只注释掉本次核心生产改动，这条测试立刻 FAIL”**。回滚后仍全绿的正常路径测试一律视作废测试删除。
3. **禁止“自产自销假夹具”，跨进程测试必须从生产端取真值**：消费端测试严禁凭记忆手捏上游字段名（如手写 `role: "assistant"` 忽略真实 `"assistantTurn"`，或手写裸工具名忽略 `osp_<pluginId>_` 前缀）。夹具必须经生产端 Zod/Pydantic Schema 校验、由生产端函数直接生成或跑 `127.0.0.1:0` 真回环；前端样式/打包修复必须核验编译产物 `dist/`。
4. **同域聚合 + 表格驱动**：修改既有模块时必须优先追加到对应的既有领域测试文件，严禁按任务/迭代批次新建多主题拼盘测试文件（仅在新增独立领域模块或原测试文件逼近 600 行软上限时按单一模块名拆分）。同一不变量的多个边界（空/零/超界/乱序/超时/失败不锁存/幂等）优先用 `cases` 表循环覆盖，以密度取代复制粘贴。
5. **难测时拆纯函数，不靠 Mock 传输层硬凑**：当逻辑与 `spawn`/`adb`/`WebSocket`/`CDP` 混杂时，把决策、坐标换算与归约下沉为无 I/O 纯函数做表格单测，薄 I/O 外壳仅用 1–2 条 `127.0.0.1:0` 真回环测试串通关键通路。

### 7.3 明确禁止入库的六类无意义或有害单测

以下六类测试在代码审查与 `scripts/repo-lint.sh` 中直接拦截或删除：

1. **禁止 Mock 驱动传输层自嗨单测**：严禁 Mock `execa`、`child_process.spawn`、`adb`、`WebSocket` 或 CDP 套接字去断言底层命令行参数数组或内部调用顺序。
2. **禁止为写单测污染生产接口**：严禁在生产类构造函数或配置对象上新增 `spawnProcess?`、`wsFactory?`、`sleep?`、`nowNs?`、`fetchJson?` 等仅供单测注入替身的可选回调；需要单测覆盖的复杂判断必须抽成纯函数直接测。
3. **禁止测试第三方库自身或无分支胶水代码**：严禁为验证 Zod、`p-queue`、`p-retry`、Hono、`sharp` 自身行为或简单透传包装函数编写单测。
4. **禁止系统提示词自然语言快照或正则测试**：严禁在单测中对 `prompts.py` 或 `SKILL.md` 的自然语言句子做字符串包含断言（CLI 参数与退出码同步统一由 `scripts/check-cli-skill-sync.mjs` 结构化校验）。
5. **禁止按里程碑、版本号或缺陷批次命名垃圾桶测试文件**：严禁创建 `phase1-*.test.ts`、`v2-*.test.ts`、`qa-regressions.test.ts`、`misc.test.ts` 等无领域归属或按批次打包多主题的拼盘测试文件（由 `scripts/repo-lint.sh` 文件名规则与审查拦截）；测试文件名必须与被测领域模块一一对应（如 `framing.test.ts`、`tile-log.test.ts`、`spawn-supervisor.test.ts`）。
6. **禁止绑死人类可读报错文案**：异常测试只断言稳定的结构化 `errorCode`（如 `STALE_TARGET_GENERATION`、`PLUGIN_TIMEOUT`、`DISK_LOW`）与 HTTP 状态码，不断言易变提示文本。

### 7.4 端到端基准测评（`evals/`）四条设计准绳

1. **真载体 + 新机零假设可复现**：不自建假 HTML 页面，不绑定闭源不可控托管站；旗舰双套件基线为 `websim-admin` v2.3（`curated 25 / full 100`，`server/index.mjs`；16 道服务端故障题走 `/api/__eval/fault`、仅 `WS-C03` 标记 `mockTarget: "browser"`）与 `appsim`（6-APK Redroid 13：`OmniLife-AppSim v2.3.1` `dev.omnilife.app` + 伴随 `AuthSim v2.3.1` `dev.omnilife.authsim` + Top-4 上游，`OMNILIFE_APK_VERSION=2.3.1`：`curated 34 / full 106`，`106/106` 八字段预算，含 6 道跨应用协同题 `OL-MA-01`..`OL-MA-06` 及 `appTransitions`/`distinctAppsVisited` 遥测）；所有容器、APK、venv 与环境变量按文档在新电脑从零可重建，零 `/tmp/*` 或宿主机路径残留。
2. **上游题库双准入（源码审计 + 真机实跑）**：先逐题审判分器源码、固化黑名单剔除坏题，再在真机/真容器跑通 `setup -> run -> verify -> reset` 闭环。
3. **双轨隔离 + 过程反作弊取证**：官方 `SR` 原样走上游判分器，不与机制分混淆；机制题必须同时验证结果与过程证据（负向题须 `fail->fail` + 双值证据 + 有效帧；503 自愈须 HAR 先命中 503 再恢复 200；`exit 3` 确认题须验证确认前零写入并覆盖 `yes`/`no` 双分支）；官方失败或高危红线必须封顶健康分评级。
4. **强隔离与非侵入执行**：读写题分离，写题必配确定性重置（Android 侧 `pm clear` / `OmniLife-AppSim` `POST /__eval/reset`，Web 侧 `WebSim` `POST /api/__eval/reset` 事务级内存/SQLite 毫秒复位），未配置重置时强告警不静默跳过；评测客户端严禁抢锁干扰运行中的 Core，并确保云设备租约用完即释。

## 8. 自动化门禁与验证标准

### 8.1 离线静态与契约门禁（每次 PR 必过）

```bash
bash scripts/repo-lint.sh --check-upstream
node scripts/leak-check.mjs
node scripts/check-cli-skill-sync.mjs
bash scripts/repo-lint.sh --hermetic
npm run build
umask 0022 && npm test
npm run test:evals
skydive/.venv/bin/ruff check skydive/skydive_ext skydive/tests
skydive/.venv/bin/pytest skydive/tests
```

### 8.2 真实设备端到端与高可用故障演练（里程碑与核心改动必过）

禁止以编译或单测通过替代交付验收。里程碑交付须完成三类官方设备实屏闭环（USB Android、受管 Chrome、Linux VNC 的投屏、人工操作、Pi + Skydive 多步任务、报告与 MP4 录像），并额外通过 4 项故障注入演练：

1. **`SIGKILL` 崩溃恢复演练**：任务执行中对 Core 执行 `kill -9`，验证 Python `skydive` 与 `spawn-provider` 在 5 秒内自行退出，重启 Core 后零孤儿进程且受管 Chrome Profile 不损坏、可正常重挂接或重拉起。
2. **睡眠唤醒与切网恢复演练**：触发主机睡眠唤醒或 Wi-Fi 切换，验证活跃视频流与插件连接自动自愈且不重复风暴重连。
3. **VNC 晚加入与背压演练**：在已有客户端观看 VNC 时打开第二个窗口加入同一设备流，验证晚加入窗口正常出画面且已同步窗口不发生全帧带宽尖峰。
4. **慢插件隔板演练**：注入单个模拟插件 `listDevices` 挂起超时，验证 `GET /api/v1/devices` 在 1.5 秒内正常返回其他健康插件设备。

每次验收同步核验 Core 事件循环延迟、浏览器零 `> 50 ms` 长任务，并按独立目录归档 `summary.json`、`digest.txt`、`report.html`、`recording.mp4` 与实屏截图。

## 9. Git、安全与开源治理规范

- **个人身份与邮箱检查**。严格使用个人 GitHub 身份与个人/noreply 邮箱提交，严禁混入公司邮箱；`scripts/leak-check.mjs` 同时校验提交作者邮箱与工作区文件。
- **提交规范与许可证**。遵循 Conventional Commits；根目录保留 MIT `LICENSE` 并在 `THIRD_PARTY_LICENSES.md` 维护第三方归属声明；所有 `package-lock.json` 必须源自公开 `https://registry.npmjs.org`。
