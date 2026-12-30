# AnyScreenDive

基于 **Open Screen Protocol（OSP v1）** 的跨平台 AI 屏幕自动化底座，包含 Node 24 控制核心、React 19 Web 工作台与 Model-First **Skydive** 视觉执行引擎。

[English](README.md) | [架构分层](docs/architecture.md) | [OSP v1 协议](docs/open-screen-protocol.md) | [开发规范](docs/development-standards.md) | [插件开发指南](docs/plugin-authoring.md)

## 核心特性

- **一切皆屏幕插件（OSP v1）**：USB Android 真机、受管 Chrome 浏览器、Linux VNC 远程桌面、受管本地子进程（`spawn-provider`）与外部 HTTP/WS 服务（`http-provider`）统一经 4 组原语接入。
- **零 Python 插件门槛**：写设备插件无需编写 Python 代码，可用 TypeScript 进程内插件或任意语言本地子进程/远程服务实现。
- **标准大模型配置**：直接支持 OpenAI-Compatible、Anthropic、DeepSeek 与 Ollama 的 `baseUrl` + `apiKey`，通过显式 `statefulKvCache`（默认 `false`）控制有状态 KV 模式，支持 Pi 对话模型与 Skydive 视觉模型（`deepseek`、`qwen4` 方言）分离配置。
- **上游零侵入**：`skydive/upstream/` 通过 `git subtree` 跟踪 [MiG-NJU/MiniSkydive](https://github.com/MiG-NJU/MiniSkydive)（Apache 2.0，基线 `f64c032`），定制扩展全部位于 `skydive/skydive_ext/`。
- **进程生命周期与故障隔离**：终身 `core.lock`、`stdin` EOF 父死子退看门狗（`ANYSCREENDIVE_PARENT_WATCHDOG=1`）、按属主孤儿回收、单飞超时隔板与 10 秒有界优雅退出。

## 目录结构

- `packages/protocol/` — `@anyscreendive/protocol`：单一事实源 Zod Schema、TS 类型与 12B/53-bit 帧编解码
- `core/` — Node 24 守护进程（`hono` 默认全拦截鉴权、`DeviceStreamHub`、Pi Harness、Skydive 调度器）与 `anyscreendive` / `asd` CLI
- `plugins/` — 官方内置 OSP v1 插件：`usb-android`、`chrome-cdp`、`vnc-remote-desktop`
- `web/workbench/` — React 19 工作台（`MediaWorker` `OffscreenCanvas` 离屏解码与脏矩形重绘、默认英文/一键中文）
- `skydive/` — Python >=3.12 引擎（`upstream/` 子树、`skydive_ext/`、`cases/`、`tests/`）
- `skills/anyscreendive/SKILL.md` — 供外部 AI Agent 安装的 CLI 驱动 Skill
- `scripts/` — 静态架构边界、防泄漏、CLI 与 Skill 一致性校验及端到端验证框架

## 环境要求

- **Node.js** `>= 24.0.0`（原生 ESM）
- **Python** `>= 3.12`（运行 `skydive/`）
- 可选工具：`adb`（USB Android）、Chrome/Chromium/Edge（Chrome CDP）、`ffmpeg`（MP4 录制）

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

默认 CLI 为 `anyscreendive` / `asd`，默认端口 `19627`（开发 `19628`），默认配置目录 `~/.config/anyscreendive`，可通过以下环境变量覆盖：

- `ANYSCREENDIVE_APP_NAME`
- `ANYSCREENDIVE_PORT`
- `ANYSCREENDIVE_DATA_DIR`
- `ANYSCREENDIVE_CONFIG_DIR`

## 许可证

AnyScreenDive 采用 [MIT 许可证](LICENSE)。第三方开源归属（含 `skydive/upstream/` Apache 2.0 声明）见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
