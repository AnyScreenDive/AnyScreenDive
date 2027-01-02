# AnyScreenDive

基于 **Open Screen Protocol（OSP v1）** 的跨平台 AI 屏幕自动化底座，包含 Node 24 控制核心、React 19 Web 工作台与 Model-First **Skydive** 视觉执行引擎。

[English](README.md) | [架构分层](docs/architecture.md) | [评测体系架构](docs/evaluation-architecture.md) | [OSP v1 协议](docs/open-screen-protocol.md) | [开发规范](docs/development-standards.md) | [插件开发指南](docs/plugin-authoring.md) | [远程自动 HTTPS](docs/remote-https.md) | [基准评测接入](docs/benchmarks.md)

## 核心特性

- **一切皆屏幕插件（OSP v1）**：USB Android 真机、受管 Chrome 浏览器、Linux VNC 远程桌面、受管本地子进程（`spawn-provider`）与外部 HTTP/WS 服务（`http-provider`）统一经 4 组原语接入。
- **零 Python 插件门槛**：写设备插件无需编写 Python 代码，可用 TypeScript 进程内插件或任意语言本地子进程/远程服务实现。
- **标准大模型配置**：直接支持 OpenAI-Compatible、Anthropic、DeepSeek 与 Ollama 的 `baseUrl` + `apiKey`，通过显式 `statefulKvCache`（默认 `false`）控制有状态 KV 模式，支持 Pi 对话模型与 Skydive 视觉模型（`deepseek`、`qwen4` 方言）分离配置。
- **上游零侵入**：`skydive/upstream/` 通过 `git subtree` 跟踪 [MiG-NJU/MiniSkydive](https://github.com/MiG-NJU/MiniSkydive)（Apache 2.0，基线 `f64c032`），定制扩展全部位于 `skydive/skydive_ext/`。
- **进程生命周期与故障隔离**：终身 `core.lock`、`stdin` EOF 父死子退看门狗（`ANYSCREENDIVE_PARENT_WATCHDOG=1`）、按属主孤儿回收、单飞超时隔板与 10 秒有界优雅退出。

![AnyScreenDive 工作台 — 实时 Chrome 画面](docs/assets/workbench-chrome-live.png)

<p>
  <img src="docs/assets/workbench-home.png" width="49%" alt="AnyScreenDive 设备首页" />
  <img src="docs/assets/remote-https-setup-zh.png" width="49%" alt="AnyScreenDive 远程 HTTPS 引导页" />
</p>

## 目录结构

- `packages/protocol/` — `@anyscreendive/protocol`：单一事实源 Zod Schema、TS 类型与 12B/53-bit 帧编解码
- `core/` — Node 24 守护进程（`hono` 默认全拦截鉴权、`DeviceStreamHub`、Pi Harness、Skydive 调度器）与 `anyscreendive` / `asd` CLI
- `plugins/` — 官方内置 OSP v1 插件：`usb-android`、`chrome-cdp`、`vnc-remote-desktop`
- `web/workbench/` — React 19 工作台（`MediaWorker` `OffscreenCanvas` 离屏解码与脏矩形重绘、默认英文/一键中文）
- `skydive/` — Python >=3.12 引擎（`upstream/` 子树、`skydive_ext/`、`cases/`、`tests/`）
- `evals/` — 零编译纯 ESM 统一评测框架（`evals/sdk/` 五维雷达 v2 与 `websim-admin` [`curated 25 / full 100`]、`appsim` [`curated 34 / full 106`] 双套件，详见 [docs/evaluation-architecture.md](docs/evaluation-architecture.md) 与 [docs/benchmarks.md](docs/benchmarks.md)）
- `skills/anyscreendive/SKILL.md` — 供外部 AI Agent 安装的 CLI 驱动 Skill
- `scripts/` — 静态架构边界、防泄漏、CLI 与 Skill 一致性校验及端到端验证框架

## 环境要求

- **Node.js** `>= 24.0.0`（原生 ESM）
- **Python** `>= 3.12`（运行 `skydive/`）
- 可选工具：`adb`（USB Android）、Chrome/Chromium/Edge（Chrome CDP）、`ffmpeg`（MP4 录制）

## 快速开始

### 一行命令开箱安装（macOS 与 Linux，推荐）

支持 **macOS（Apple Silicon / Intel）** 与 **Linux（x64 / arm64）**——直接下载经 SHA-256 校验的预构建 Release 包（无需 `git`），缺运行时会自动补齐 Node >= 24 与 Python 3.12，并安装 `~/.local/bin/{anyscreendive,asd}`：

```bash
curl -fsSL https://github.com/AnyScreenDive/AnyScreenDive/releases/latest/download/install.sh | bash
```

安装完成后直接启动远程自动 HTTPS（适合无头 Linux 服务器）：

```bash
curl -fsSL https://github.com/AnyScreenDive/AnyScreenDive/releases/latest/download/install.sh | bash -s -- --remote
```

之后运行 `anyscreendive open` 或 `anyscreendive doctor` 即可。如需从源码构建，传入 `--from-source`。

### 从源码构建

#### 1. 克隆仓库、安装依赖并构建全部 6 个包

```bash
git clone https://github.com/AnyScreenDive/AnyScreenDive.git
cd AnyScreenDive
npm run setup
npm run build
```

### 2. 创建 Python 3.12 Skydive 虚拟环境

```bash
python3.12 -m venv skydive/.venv
skydive/.venv/bin/pip install --no-deps -e skydive/upstream
skydive/.venv/bin/pip install -e "skydive[dev]"
```

Windows PowerShell：

```powershell
py -3.12 -m venv skydive\.venv
skydive\.venv\Scripts\python.exe -m pip install --no-deps -e skydive\upstream
skydive\.venv\Scripts\python.exe -m pip install -e "skydive[dev]"
```

### 3. 配置大模型厂商

配置文件位于各系统标准 `env-paths` 目录（可用 `ANYSCREENDIVE_CONFIG_DIR` 覆盖）：

- **macOS**：`~/Library/Preferences/anyscreendive/settings.json`
- **Linux**：`~/.config/anyscreendive/settings.json`
- **Windows**：`%APPDATA%\anyscreendive\Config\settings.json`

数据目录（可用 `ANYSCREENDIVE_DATA_DIR` 覆盖）：

- **macOS**：`~/Library/Application Support/anyscreendive`
- **Linux**：`~/.local/share/anyscreendive`
- **Windows**：`%LOCALAPPDATA%\anyscreendive\Data`

支持的标准厂商（`llm.default.provider`）：

- **`openai-compatible`**（OpenAI `gpt-4o`、`gpt-4.1`、`o3`、`gpt-5`、vLLM、OpenRouter）— 设置 `OPENAI_API_KEY` 或在工作台设置页填入。
- **`anthropic`**（Claude Messages API `/v1/messages`）— 设置 `ANTHROPIC_API_KEY`。
- **`deepseek`** — 设置 `DEEPSEEK_API_KEY`（`baseUrl`: `https://api.deepseek.com/v1`）。
- **`ollama`**（本地或局域网/Docker 免密）— `baseUrl: "http://127.0.0.1:11434"`（自动补全 `/v1`）。

### 4. 自检并打开工作台

```bash
node core/dist/cli.mjs doctor
node core/dist/cli.mjs open
```

`anyscreendive doctor` 会检查 Linux Chromium 动态库（`chrome-libs`）、中文字体（`zh-fonts`）以及带 H.264 编码器（`libx264` / `libopenh264` / `h264_*`）的 `ffmpeg`，并同时核验 Node、Core、Python、`adb`、`scrcpy-server`、TLS 与 LLM 配置。录屏支持崩溃安全分段 MP4 输出与 `moov` 完整性校验，工作台在 HTTP 局域网（`insecure_context`）或不支持 WebCodecs 的浏览器下自动回退至自适应 JPEG 截屏帧泵。

### 5. 执行首个 Chrome 任务

```bash
node core/dist/cli.mjs devices list --json
node core/dist/cli.mjs task run \
  --plugin chrome-cdp \
  --device <DEVICE_ID> \
  --app <APP_ID_OR_PACKAGE> \
  --host-tools <full|artifacts-only|none> \
  --prompt "Open https://example.org and verify the heading is visible" \
  --json
```

可通过 `--app <app>` 经 `appCatalog` 解析目标应用标识，并通过 `--host-tools <full|artifacts-only|none>`（`task run` 默认 `full`，`evals/run.mjs` 默认 `artifacts-only`）控制评测期 Pi 宿主机工具沙箱权限。

## 远程自动 HTTPS

在干净的 macOS 或 Linux 上一行命令零前置安装（自动下载并校验预构建 Release 包、补齐 Node >= 24 与 Python 3.12 精简 `.venv`、生成 `~/.local/bin/{anyscreendive,asd}` 快捷命令，无现有浏览器时自动安装 Chromium，运行时全程无需 `sudo`）：

```bash
curl -fsSL https://github.com/AnyScreenDive/AnyScreenDive/releases/latest/download/install.sh | bash -s -- --remote
```

在已有克隆目录内初始化（`setup-linux.sh` 已作为薄转发指向 `setup.sh`，支持 `--prebuilt`、`--dev`、`--install-browser`、Linux `--print-systemd`）：

```bash
bash scripts/setup.sh --install-browser
bash scripts/setup.sh --print-systemd   # 仅 Linux
```

在远端 Linux 或无头主机上一键启用自动 HTTPS（按 `custom` -> Let's Encrypt `acme` HTTP-01/DNS-01 -> `tailscale` -> Auto Local CA `local-ca` 依次回退）：

```bash
anyscreendive serve --remote
anyscreendive auth reset-password
anyscreendive tls info
anyscreendive tls trust-cmd
anyscreendive open --print-url
```

在 `local-ca` 模式下，访问 `http://<host>:<port>` 会跳转至 `/setup?from=root`（已信任/放行 HTTPS 时无闪烁秒跳进入；直接访问 `http://<host>:<port>/setup` 则永远停留，随时可回来装证书）。支持一行命令自动校验 SHA-256 并信任证书（macOS/Linux：`curl -fsSL http://<host>:<port>/tls/trust.sh | bash`；Windows：`irm http://<host>:<port>/tls/trust.ps1 | iex`），也可按内联图示直接进入（`?cert=bypass` 会在工作台顶部显示可关闭轻提示条，且**设置 → 访问安全**保留常驻入口；安装完成返回 `?cert=trusted` 自动清除提示）。首次打开 HTTPS 工作台会提示设置登录密码（至少 6 位，加盐 `scrypt` 持久化于 `<configDir>/remote-auth.json`；忘记密码可在宿主机执行 `anyscreendive auth reset-password` 重置）。`install.sh` 支持 `--version`、`--dir`、`--from-source`、`--branch`、`--repo-url`、`--install-browser`、`--no-browser`、`--remote` 与 `--dev`。无头 Linux（未设置 `DISPLAY`/`WAYLAND_DISPLAY`）运行 `open` 会自动回退为打印远程启动链接。浏览器探测依次支持 `ANYSCREENDIVE_BROWSER_BIN`、`CHROME_PATH`、系统 Chrome/Chromium（含 `/snap/bin/chromium`）、Edge 与 Playwright Chromium 缓存；Android `scrcpy-server` 下载支持 `SCRCPY_SERVER_PATH` 离线覆盖与 `ANYSCREENDIVE_SCRCPY_MIRROR_URL` 镜像回退。Cloudflare DNS-01、`systemd --user` 配置与证书信任细节见 [docs/remote-https.md](docs/remote-https.md)。

## 多应用跨端协同架构

AnyScreenDive 在不向开源核心写入任何特定应用规则的前提下，原生支持跨应用协作与焦点切换：

- **厂商中立 `AppCatalog`**：`packages/protocol/src/app-catalog.ts` 提供 `AppDescriptor` 与 `resolveAppDescriptor`，统一映射 `appId`、`aliases` 及多平台包名/协议头；宿主经 `CoreExtensionHooks.appCatalog` 注入（开源默认 `[]`），未登记标识按原值透传。
- **客观焦点遥测（`ForegroundAppAware`）**：通过 `get_foreground_app` 与单次调用 `adb_shell_info` 返回实时前台状态（含 `isKeyguardShowing`、`isSecureWindow`、`imeShown`），并支持 scrcpy `DeviceMessage` `get_clipboard` 剪贴板读取（不可用时返回 `CAPABILITY_UNSUPPORTED`）。
- **跨应用防拉回守卫（Anti-Yank-Back）**：执行期将初始 `entry_package` 与动态 `foreground_package` 分离并记录 `app_transitions`，防止自动拉起逻辑把已合法跳转至 OAuth 或系统验证页的 Agent 强行拉回原应用。
- **4 级动态焦点工具路由与提示词裁剪**：工具派发严格按 `explicit args.app/package > foreground_package > wildcard/RemoteHttpToolkit > entry_package` 解析，并基于 `involved_apps` 按需裁剪跨应用工具说明。

## 旗舰开源评测套件快速开始

两套基准均完全经由公开 CLI 与 OSP v1 工具驱动真实应用（官方真值零 LLM-as-a-Judge）。完整环境准备与参数说明见 [docs/benchmarks.md](docs/benchmarks.md)。

### 1. Web 旗舰：`WebSim`（`websim-admin`：`curated 25 / full 100`）

16 道模拟服务端/静态资源故障题经 `POST`/`DELETE /api/__eval/fault` 注入与清理（由 `GET /api/__eval/state` `faultSummary` 采集命中数，仅 `WS-C03` 标记 `mockTarget: "browser"`）。`curated` 25 题（`14 official + 11 e2e_mechanics`、`18 en + 7 zh`、`18 RO + 7 write`、`pass: 22 / fail: 2 / inconclusive: 1`），`full` 100 题（`80 official + 20 e2e_mechanics`、`65 en + 35 zh`、`71 RO + 29 write`、`pass: 90 / fail: 6 / inconclusive: 4`）。评测运行默认 `--host-tools artifacts-only`（直接执行 `task run` 默认 `full`）。

```bash
git clone https://github.com/AnyScreenDive/WebSim.git ~/.cache/anyscreendive-benchmarks/WebSim
(cd ~/.cache/anyscreendive-benchmarks/WebSim && npm install && npm run build)
node --no-warnings=ExperimentalWarning ~/.cache/anyscreendive-benchmarks/WebSim/server/index.mjs \
  --port 7890 --db :memory: --eval-mode &

node evals/run.mjs --suite websim-admin --preset curated \
  --device chrome-cdp:<CHROME_DEVICE_ID> --check-env
node evals/run.mjs --suite websim-admin --preset curated \
  --device chrome-cdp:<CHROME_DEVICE_ID> --out-dir ./temp_data/eval-runs/websim-curated
```

### 2. Mobile 旗舰：`OmniLife-AppSim v2.3.1`（`appsim`：`curated 34 / full 106`）

采用 6-APK Redroid 13 组合（`OmniLife-AppSim v2.3.1` `dev.omnilife.app` + 伴随 `AuthSim v2.3.1` `dev.omnilife.authsim` OAuth 宿主 + 清洗后的上游 Top-4 AppSim 子集，`OMNILIFE_APK_VERSION=2.3.1`）：`curated` 34 题（24 单应用 + 4 跨应用 `OL-MA-01/02/03/06` + 6 上游 Top-4；`18 official + 16 e2e_mechanics`；`27 zh + 7 en`；`11 RO + 23 write`；`pass: 30 / fail: 2 / inconclusive: 2`），`full` 106 题（60 单应用 + 6 跨应用 `OL-MA-01..06` + 40 上游 Top-4；`71 official + 35 e2e_mechanics`；`89 zh + 17 en`；`53 RO + 53 write`；`pass: 94 / fail: 8 / inconclusive: 4`），含 `106/106` 八字段分层预算与 `appTransitions` / `distinctAppsVisited` 遥测。

```bash
node evals/run.mjs --suite appsim --preset curated \
  --device usb-android:<ANDROID_SERIAL> --check-env
node evals/run.mjs --suite appsim --preset curated \
  --device usb-android:<ANDROID_SERIAL> --install-apks
node evals/run.mjs --suite appsim --preset curated \
  --device usb-android:<ANDROID_SERIAL> --out-dir ./temp_data/eval-runs/android-curated
```

## 常用校验命令

```bash
bash scripts/repo-lint.sh --check-upstream
node scripts/leak-check.mjs
node scripts/check-cli-skill-sync.mjs
bash scripts/repo-lint.sh
npm run build
npm test
```

## 运行时标识覆盖

默认 CLI 为 `anyscreendive` / `asd`，默认端口 `19627`（开发 `19628`），默认配置目录遵循各系统标准 `env-paths`（见上方快速开始），可通过以下环境变量覆盖：

- `ANYSCREENDIVE_APP_NAME`
- `ANYSCREENDIVE_PORT`
- `ANYSCREENDIVE_DATA_DIR`
- `ANYSCREENDIVE_CONFIG_DIR`

## 许可证

AnyScreenDive 采用 [MIT 许可证](LICENSE)。第三方开源归属（含 `skydive/upstream/` Apache 2.0 声明）见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
