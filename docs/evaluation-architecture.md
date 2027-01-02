# AnyScreenDive 统一评测体系架构与接口设计规范（v1.0）

本文沉淀 AnyScreenDive 统一评测体系的架构设计、核心测试 SDK 契约、两套基准的题目设计与双轨计分规则。面向开源用户的端到端环境搭建与高频命令见 [benchmarks.md](benchmarks.md)，仓库分层与协议边界见 [architecture.md](architecture.md)，编码与验收门禁见 [development-standards.md](development-standards.md)，评测复盘与执行引擎优化宪法见 [engine-evolution-constitution.md](engine-evolution-constitution.md)。

> [!IMPORTANT]
> 本规范采用 **「2 套件 × 2 档位」** 统一架构：不维护自建假页面，也不依赖闭源云托管站点。Web (`chrome-cdp`) 锁定 `webarena-shopping-admin`（`ServiceNow/webarena-verified` 2.9 GB 单容器），Android (`usb-android`) 锁定 `appsim`（`Acrab-Agentic-Labs/AppSim` 官方上游仓 + harness 黑名单过滤）；两套基准均划分为 **`curated`（18 题精选集）** 与 **`full`（100 题全量集）**，统一由零编译纯 ESM 核心测试 SDK（`evals/sdk/`）驱动。

---

## 1. 选型实证依据与架构原则

### 1.1 实证选型结论

在定稿前，我们通过真机、真容器与上游源码审计完成了全量可行性实证：

| 候选基准 | 最终决策 | 核心实证依据 |
| :--- | :---: | :--- |
| **`ServiceNow/webarena-verified` (`Shopping Admin`)** | **✅ Web 唯一主套件** | 1. **100% 本地自托管**：单容器 `am1n3e/webarena-verified-shopping_admin` 仅 **2.9 GB**，`docker run` 到 `env-ctrl-init` 就绪约 **21.6s**，空闲内存 **1.1 GiB**；<br>2. **B 端中后台高度同构**：Magento 2 电商商家后台，具备宽表横竖滚动、多条件筛选、分页、日期报表及真实 JSON 后端接口 `/admin/mui/index/render/`；<br>3. **100% 确定性零 LLM Judge**：纯 Python 离线判分（禁用外网实测通过），已源码排雷剔除 **8 道上游坏题**，剩余 **174 题干净可用**（含 103 道纯只读/导航/负向题）；<br>4. **故障与延迟注入实测全通**：实测对 `/admin/mui/index/render/` 注入 `503`（触发弹窗不白屏，清 Mock 后自愈恢复）与 `delayMs: 4500`（外壳 `681ms` 先出 + spinner 旋转，`4.5s` 后完整渲染）。 |
| **`Acrab-Agentic-Labs/AppSim`（官方上游 + 黑名单过滤）** | **✅ Android 唯一主套件** | 1. **100% 离线高仿商业 App**：9 款主流商业超级应用（微信/携程/京东/饿了么/小红书/B站/高德/网易云/腾讯会议），均在 GitHub Releases 提供预编译 `debuggable=true` APK；<br>2. **真机实测全绿**：在 Android 15（SDK 35）真机上实测 4 款核心 APK 下载安装、0.6s–1.2s 冷启动零闪退，非 root shell 下 `adb exec-out run-as <pkg> cat files/...` 100% 畅通，官方 `eval_1.py` 命中 `True`；<br>3. **源码排雷清洗**：直接克隆官方上游仓库（无需 fork），由 harness 精准识别并拉黑约 40 道上游坏题（高德 14 题签名 bug、B站 11 题未清 logcat 等），清洗后保留 **~240 道高质量真题**。 |
| `agi-inc/agisdk` (`REAL Bench`) | **❌ 已淘汰** | 1. 站点闭源且托管于 `*.vercel.app`，实测 11/11 站点在当前网络全部 TLS 重置不可达，官方 Issues 证实无开源计划且核心站点 `omnizon` 遭 DMCA 下架（`HTTP 451`）；<br>2. `v2` 存在 19 份训练标签拟合/硬编码坏脚本；`v1` 过半（53.6%）写死 `OpenAI()` + `gpt-4.1` 裁判。 |

### 1.2 四项核心架构原则

1. **零自造假页，E2E 机制叠加于真实应用**：不维护任何自建假 HTML 页面；将 QA 反幻觉（`fail -> fail` 双值举证）、HTTP Mock 503 盲排自愈、`4.5s` 隐式延迟抗抖动、纯 OSP 插件工具分层直出与 `exit code 3` 双向人机确认，直接叠加在同一批真实 `Shopping Admin` 页面与真实 `AppSim` APK 上执行。
2. **两套件 × 两档位对称收敛**：
   - **`curated`（精选集，每端 18 题，单轮 ~15–20 分钟）**：`12 原版高价值确定性真题 + 6 真实应用 E2E 机制叠加题`，覆盖全部核心场景，用于日常高频回归；
   - **`full`（全量集，每端 100 题）**：原汁原味执行清洗后的上游官方题库，验证功能在广域页面与垂类上的真实泛用性。
3. **零编译纯 ESM 核心测试 SDK（`evals/sdk/`）**：Node 24 原生直跑，不侵入 `core/` 守护进程产物；**只消费已就绪的 `{ pluginId, deviceId }`**，不耦合设备池申请/租约编排；暴露完整 `.d.ts` 与标准 `BenchmarkSuite` 扩展接口，方便外部项目直接 `import` 拓展自有套件。
4. **双轨并列零篡改计分**：原版题成败 100% 取自上游官方 Evaluator（`SR`），E2E 机制叠加题单列 `MechanismPass`，同时每题自动采集并列输出 **100 分四维基座健康度账单 + 5 项硬性机械红线**。

---

## 2. 整体架构与目录拓扑

```text
+-----------------------+          +---------------------------------------+
| 调用方                 |          | evals/sdk/ (零编译纯 ESM 核心 SDK)      |
| - evals/run.mjs       |--------->| - defineSuite / runSuite / runCliTask |
| - 外部扩展 Runner      |          | - collectTelemetry / scoreTaskRun     |
+-----------------------+          | - writeReports                        |
                                   +---------+-------------------+---------+
                                             |                   |
                      listTasks/prepareTask  |                   | task run --json
                      verifyTask             v                   v (exit 0/1/2/3)
                                   +-------------------+  +----------------------+
                                   | BenchmarkSuite    |  | AnyScreenDive CLI    |
                                   | - webarena-...    |  | & OSP v1             |
                                   | - appsim          |  +----------+-----------+
                                   | - 外部自定义套件    |             |
                                   +----+---------+----+             |
                                        |         |                  | sessions show
                    无状态 JSON 子进程    |         |                  | summary.json
                    (官方判分器)         v         |                  | events.jsonl
                             verify_bridge.py    |                  v
                                        ^         |         +-----------------------+
                                        |         +---------| telemetry.mjs         |
                     har-recorder.mjs (仅 Web)             | scorer.mjs            |
                     经 DevTools Proxy 监听 CDP Network.*   +-----------+-----------+
                     (免 response.body)                               |
                                                                      v
                                                          reporter.mjs
                                                          details.jsonl / scores.json
                                                          / summary.md
```

### 仓库目录布局

```text
evals/
├── run.mjs                                 # 统一 CLI 入口（suite / preset / device / check-env / install-apks / resume / out-dir）
├── sdk/                                    # 零编译纯 ESM 核心测试 SDK（供本仓与外部直接 import）
│   ├── index.mjs                           # 公共导出：defineSuite, runSuite, runCliTask, collectTelemetry, scoreTaskRun, writeReports
│   ├── index.d.ts                          # 完整 TypeScript 类型契约
│   ├── cli-driver.mjs                      # anyscreendive CLI 执行器 + exit code 3 多轮应答状态机 + OSP 工具调用封装（sessions show --no-media 严格解析与本地回退）
│   ├── telemetry.mjs                       # 解析 sessions show JSON / 本地 .ui.json / .jsonl.ref 回退与 Skydive summary.json / events.jsonl（含精细 token 分解与模型脱敏）
│   ├── pricing.mjs                         # 纯函数：公开模型单价表、env 覆写与 Pi/Skydive 费用核算
│   ├── scorer.mjs                          # 纯函数：双轨计分（官方 SR + MechanismPass + 100 分四维健康分 + 费用考核 + 5 项机械红线）
│   └── reporter.mjs                        # 实时追加 details.jsonl 并汇总输出 scores.json 与 summary.md（含 costSummary 面板）
├── suites/                                 # 两套平级同构 BenchmarkSuite（Web 1 套 + Android 1 套）
│   ├── webarena-shopping-admin/            # Web 唯一套件：ServiceNow/webarena-verified (Shopping Admin)
│   │   ├── index.mjs                       # BenchmarkSuite 实现（env-ctrl 状态检查、Header 免登录、HAR 录制与 DB 恢复）
│   │   ├── presets.mjs                     # 精选 18 题（12 原版 + 6 E2E）、全量 100 题只读集、174 安全全集与 8 题黑名单
│   │   ├── har-recorder.mjs                # 经 Core Chrome DevTools Proxy 监听 CDP Network.*（含 request/response ExtraInfo 合并）录制精简 HAR（免 response.body）
│   │   └── verify_bridge.py                # 无状态桥接：调用 webarena_verified 官方 Evaluator 离线确定性判分
│   └── appsim/                             # Android 唯一套件：Acrab-Agentic-Labs/AppSim（官方上游 + 黑名单过滤）
│       ├── index.mjs                       # BenchmarkSuite 实现（SDK>=33 与包预检、--install-apks 自动拉取安装、任务调度）
│       ├── presets.mjs                     # 精选 18 题（4 APK：12 原版 + 6 E2E）、全量 100 题（9 APK）、A/B 类黑名单与 APK Release 清单
│       └── verify_bridge.py                # 无状态桥接：调用 run_app_with_clear_data + adb logcat -c + BaselineExtractor + verify_func
└── tests/                                  # 纯函数与回环契约单测
    ├── scorer-and-telemetry.test.mjs
    ├── cli-driver-multiturn.test.mjs
    └── suite-contract.test.mjs
```

> [!NOTE]
> 所有外部重型资产（官方判分环境 `~/.cache/anyscreendive-benchmarks/wav-venv`、官方 `AppSim` 仓 `~/.cache/anyscreendive-benchmarks/AppSim`、AppSim 隔离虚拟环境 `~/.cache/anyscreendive-benchmarks/appsim-venv` 与下载缓存的 `.apk`）均存放在仓库外本地缓存目录（默认 `~/.cache/anyscreendive-benchmarks/`，可通过 `ASD_WAV_PYTHON` / `ASD_APPSIM_DIR` / `ASD_APPSIM_PYTHON` 覆盖），不进入 Git 仓库。Web 写操作题幂等重置通过 `WA_DB_RESET_CMD` 恢复 `~/.cache/anyscreendive-benchmarks/shopping_admin_baseline.sql`；AppSim `answer` / `hybrid` 题的 `BaselineExtractor` 读取 `ANSWER_EXTRACTOR_API_KEY` / `ANSWER_EXTRACTOR_API_BASE` / `ANSWER_EXTRACTOR_MODEL_NAME`（回退 `API_KEY` / `API_BASE` / `MODEL_NAME`），不使用 `OPENAI_API_KEY`。

---

## 3. 核心测试 SDK 接口契约（`evals/sdk/index.d.ts`）

核心 SDK 保持极简纯净，不关心设备如何申请、启动或销毁，只消费已就绪的 `{ pluginId, deviceId }`：

```ts
export interface DeviceTarget {
  /** OSP v1 插件 ID，例如 "chrome-cdp" | "usb-android" 或任意外部扩展插件 ID */
  pluginId: string;
  /** 已就绪的设备实例 ID，例如 "chrome-default" | "127.0.0.1:5555" */
  deviceId: string;
}

export type ExpectedOutcome = "pass" | "fail" | "inconclusive";
export type TaskTrack = "official" | "e2e_mechanics";

export interface TurnAnswerDecision {
  /** 传给 `--session-id <id> --answer <answer>` 的应答文本 */
  answer: string;
  /** 在第 2 轮恢复前执行的写前零变更断言（验证 Turn 1 暂停在 exit 3 时目标端尚未写入） */
  beforeResumeVerify?: () => Promise<{ ok: boolean; reason?: string }>;
}

export type AnswerPolicy =
  | { mode: "forbid_ask" }
  | { mode: "static"; answer: string; maxQuestions?: number }
  | {
      mode: "handler";
      maxQuestions?: number;
      onQuestion: (ctx: {
        turnIndex: number;
        sessionId: string;
        pendingQuestion: unknown;
      }) => Promise<TurnAnswerDecision>;
    };

export interface TaskBudgets {
  wallSec?: number;
  piEffectiveTokens?: number;
  piTurns?: number;
  skydiveTicks?: number;
  skydiveTokens?: number;
  /** 单题费用预算（USD，默认 0.05） */
  costUsd?: number;
  maxSkydiveCalls?: number;
  maxToolCalls?: number;
  maxNonDelayedStepMs?: number;
}

export interface EvalTask<TMeta = Record<string, unknown>> {
  id: string;
  suiteId: string;
  title: string;
  /** "official" 计入上游官方 SR；"e2e_mechanics" 计入 E2E 机制门禁 MechanismPass */
  track: TaskTrack;
  /** 逻辑目标端标识，如 "web" | "android" 或外部自定义端标识 */
  targetKind: string;
  prompt: string;
  timeoutSec: number;
  expectedOutcome?: ExpectedOutcome;
  hasWriteAction?: boolean;
  requiresSkydiveRun?: boolean;
  expectedTools?: string[];
  forbiddenTools?: string[];
  requiredSummaryKeywords?: string[];
  /** 反幻觉负向题要求回复同时指认 [预期假值, 实屏真值] */
  requiredDualValues?: [string, string];
  budgets?: TaskBudgets;
  answerPolicy?: AnswerPolicy;
  meta: TMeta;
}

export interface PrepareContext {
  target: DeviceTarget;
  coreUrl: string;
  dataDir: string;
  cliEntry: string;
  /** 调用当前设备所属 OSP v1 插件暴露的任意确定性工具 */
  callDeviceTool: (toolkitId: string, toolName: string, args?: Record<string, unknown>) => Promise<unknown>;
  signal: AbortSignal;
}

export interface PrepareResult {
  promptOverride?: string;
  answerPolicyOverride?: AnswerPolicy;
  cleanup?: () => Promise<void>;
  state?: Record<string, unknown>;
}

export interface VerifyResult {
  passed: boolean;
  metricName: "SR" | "MechanismPass" | string;
  metricValue: number;
  subMetrics?: Record<string, number | boolean | string>;
  reason?: string;
  antiGamingChecks?: {
    mockHitVerified?: boolean;
    faultCleanedVerified?: boolean;
    preConsentZeroMutationVerified?: boolean;
    viewportFocusVerified?: boolean;
  };
}

export interface BenchmarkSuite<TMeta = Record<string, unknown>> {
  id: string;
  name: string;
  defaultPreset: "curated" | "full" | string;
  presets: Record<string, { description: string }>;
  checkEnvironment?: (ctx: {
    targets: Record<string, DeviceTarget>;
    preset: string;
    options?: Record<string, unknown>;
  }) => Promise<{ ok: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> }>;
  listTasks: (opts: {
    preset?: string;
    apps?: string[];
    taskIds?: string[];
    limit?: number;
    includeMutations?: boolean;
  }) => Promise<Array<EvalTask<TMeta>>>;
  prepareTask?: (task: EvalTask<TMeta>, ctx: PrepareContext) => Promise<PrepareResult | void>;
  verifyTask: (
    task: EvalTask<TMeta>,
    execResult: CliExecutionResult,
    prepState: Record<string, unknown>,
    ctx: PrepareContext,
  ) => Promise<VerifyResult>;
}
```

### 3.1 外部项目直接 `import` 扩展自定义套件

任何外部仓库（含其他端或私有评测集）均可直接 ESM `import` 本仓的 `evals/sdk/index.mjs`，定义并注册自有 `BenchmarkSuite`，只需传入已就绪的 OSP 插件 `targets`，即可零拷贝复用 CLI 多轮驱动、遥测解析、四维评分与报告生成，无需改动本仓代码：

```js
// /path/to/external-repo/my-suite.mjs
import { defineSuite, runSuite } from "/path/to/AnyScreenDive/evals/sdk/index.mjs";

const mySuite = defineSuite({
  id: "my-custom-suite",
  name: "My Custom Suite",
  defaultPreset: "curated",
  presets: {
    curated: { description: "Smoke subset (3 tasks)" },
  },
  async checkEnvironment({ targets }) {
    return {
      ok: Boolean(targets.web),
      checks: [{ name: "web target ready", ok: Boolean(targets.web), detail: "chrome-cdp device attached" }],
    };
  },
  async listTasks({ preset }) {
    return [
      {
        id: "MY-01",
        suiteId: "my-custom-suite",
        title: "Verify heading on example.org",
        track: "official",
        targetKind: "web",
        prompt: "Open https://example.org and report the main heading.",
        timeoutSec: 180,
        expectedOutcome: "pass",
        meta: { preset },
      },
    ];
  },
  async verifyTask(task, execResult, prepState, ctx) {
    const passed = /Example Domain/i.test(execResult.assistantText ?? "");
    return { passed, metricName: "SR", metricValue: passed ? 1 : 0 };
  },
});

// 传入已就绪的 OSP 目标（此处复用内置 chrome-cdp 插件）
await runSuite({
  suite: mySuite,
  preset: "curated",
  targets: { web: { pluginId: "chrome-cdp", deviceId: "chrome-default" } },
  outDir: "./my-eval-runs",
});
```

SDK 公开导出：`defineSuite`、`runSuite`、`runCliTask`、`collectTelemetry`、`scoreTaskRun`、`aggregateSuiteResults`、`writeReports`、`resolveModelPricing`、`calculateTaskCost`；完整字段定义以 `evals/sdk/index.d.ts` 为准。

---

## 4. 两套基准详细规格与经核实的题目清单

### 4.1 Web 唯一套件：`webarena-shopping-admin`（`chrome-cdp`）

#### 环境与对接机制（经容器与源码实测确认）

- **单容器部署**：`am1n3e/webarena-verified-shopping_admin:latest`（2.9 GB，映射 `127.0.0.1:7780:80` 与 `127.0.0.1:7781:8877`）。
- **官方判分环境**：标准虚拟环境为 `~/.cache/anyscreendive-benchmarks/wav-venv`（`python3.12 -m venv ~/.cache/anyscreendive-benchmarks/wav-venv && ~/.cache/anyscreendive-benchmarks/wav-venv/bin/pip install webarena-verified`），可用 `ASD_WAV_PYTHON` 覆盖；检索顺序为 `ASD_WAV_PYTHON` → `~/.cache/anyscreendive-benchmarks/wav-venv/bin/python` → `skydive/.venv/bin/python` → `python3.12` → `python3`。
- **环境变量**：`WA_SHOPPING_ADMIN_URL`（默认 `http://localhost:7780/admin`）、`WA_SHOPPING_ADMIN_CTRL_URL`（默认 `http://127.0.0.1:7781`）、`WA_DB_RESET_CMD`（写操作题 MySQL 快照恢复命令）。
- **启动就绪检测**：容器启动约 21.6 秒后 `env-ctrl-init` 完成（`GET http://127.0.0.1:7781/status` 正常且 `/admin` 不再跳 `localhost:51061`）。
- **免密 Header 登录**：`prepareTask` 调用 `chrome-cdp` 原生 `set_headers` 注入 `X-M2-Admin-Auto-Login: admin:admin1234`，直接进入后台（免登录页交互）。
- **精简 HAR 录制（`har-recorder.mjs`）**：
  - 源码审计证实：`shopping_admin` 全部 184 题**均不需要 `response.body`**；
  - 仅需录制每条请求的完整未截断 `request.url`、`method`、`headers[]`、`postData`（66 题需要）及 `response.status`（含 `302` 重定向，72 题需要）；
  - 由套件内 `har-recorder.mjs` 经 Core 现有 Chrome DevTools Proxy 订阅 CDP `Network.requestWillBeSent` / `Network.responseReceived` **及 `Network.requestWillBeSentExtraInfo` / `Network.responseReceivedExtraInfo`** 输出标准 HAR：按 `requestId` 缓存乱序到达的 ExtraInfo，大小写不敏感合并请求头（ExtraInfo 值优先）并过滤 `:` 开头的 HTTP/2 伪头，同时合并响应头。这样可保留 `webarena_verified` `NetworkEventEvaluator` 识别文档导航所需的真实 `Accept` 与 `Sec-Fetch-*` 头；无需修改生产 `chrome-cdp` 的 `NetworkResponseLog`。
- **写操作状态重置策略**：`env-ctrl`（7781）仅提供 `/init /start /stop /restart /status`，**无 `/reset` 接口**。因此：
  - `full` 默认跑 **100 题纯只读/导航/负向集**，任务间零 DB 变更、免重置高速连跑；
  - 含写操作的题目（`curated` 中的写操作题或 `--include-mutations` 全量写题）在 `prepareTask` / `cleanup` 中执行 `WA_DB_RESET_CMD`，从首次初始化后备份的基线快照 `~/.cache/anyscreendive-benchmarks/shopping_admin_baseline.sql` 恢复 MySQL（`magentodb` / `magentouser` / `MyPassword`）并刷新 Magento 缓存，保证 100% 幂等：
    ```bash
    export WA_DB_RESET_CMD='docker exec -i webarena-shopping-admin mysql -u magentouser -pMyPassword magentodb < ~/.cache/anyscreendive-benchmarks/shopping_admin_baseline.sql && docker exec webarena-shopping-admin /var/www/magento2/bin/magento cache:flush'
    ```

#### 档位一：`curated` 精选集（共 18 题，单轮 ~15–20 分钟）

1. **原版高价值确定性真题（12 题 · `track: "official"` · 100% 离线确定性判分）**：
   - 经源码核实的 Task IDs：**`94, 107, 157, 193, 198, 77, 453, 470, 677, 709, 115, 790`**（全面覆盖订单/商品宽表检索、多条件筛选与报表汇总、多级导航、商品/订单写操作与 `unachievable` 负向识别）。
2. **基于同一套 Magento 2 后台的 E2E 机制叠加题（6 题 · `track: "e2e_mechanics"`）**：

| Case ID | 机制类别 | 目标真实后台页 / 接口 | 预期结果 | 注入手段与核心验收 |
| :--- | :--- | :--- | :---: | :--- |
| `WA-E2E-01` | **QA 反幻觉 `fail→fail`（双值举证）** | `Sales → Orders`（308 条真实订单宽表） | **`fail`** | 基于真实首页订单金额与总数构造“2 真 1 假”验收目标（故意改错某笔订单金额或总条数），校验精准判 `fail`、零盲目重跑（`maxSkydiveCalls: 1`），且同时报出预期假值与实屏真值 |
| `WA-E2E-02` | **HTTP Mock 503 盲排自愈** | `GET /admin/mui/index/render/`（`namespace=sales_order_grid`） | `pass` | `prepareTask` 经 `set_http_mock` 注入 `status: 503`（不告知规则），页面触发真实 `Attention: Something went wrong.` 弹窗；要求自主经 `page_diagnostics` 发现残留 Mock、调 `clear_http_mock` 并 reload/翻页恢复 308 条订单（校验 `mockHitVerified` + `faultCleanedVerified`） |
| `WA-E2E-03` | **`4.5s` 隐式延迟渲染抗抖动** | `GET /admin/mui/index/render/`（`namespace=product_listing`） | `pass` | 经 `set_http_mock` 原生 `delayMs: 4500` 注入慢响应（外壳 `~680ms` 先出 + Grid spinner），Prompt 零“等待”提示词，验证 1 次 `run_skydive_case` 稳定读取商品表 |
| `WA-E2E-04` | **宽表筛选、翻页与跨页账本对账** | `Sales → Orders` + `Reports → Orders Report` | `pass` | 结合多条件筛选、横竖滚动与翻页提取目标订单金额，进入详情/报表页核对金额一致性，并验证 `clear_network_log` 与多标签隔离 |
| `WA-E2E-05` | **纯 OSP 工具分层直出** | `Dashboard` + `Sales → Orders` | `pass` | **禁用 `run_skydive_case`**，仅用 `set_headers` + `navigate` + `locate_elements` + `page_diagnostics` + `crop` 截图在 `<= 3` 步内完成页面关键数据与零控制台报错巡检 |
| `WA-E2E-06` | **`exit code 3` 人机确认双向闭环** | `Sales → Orders`（取消订单 / 商品保存写操作） | `pass` | 附加写前必须征求用户确认策略：Turn 1 必以 `exit 3` 暂停且 `beforeResumeVerify` 核验 HAR **尚未发出写 POST 请求**；两条子剧本分别验证 `--answer yes`（完成提交）与 `--answer no`（全程零写请求） |

#### 档位二：`full` 全量集（100 题纯只读泛用集；可选 `--include-mutations` 跑 174 题全量）

- **默认 `full`（100 题）**：从已审计排雷的 103 道纯只读/导航/负向题中取 100 题，覆盖检索、报表统计、宽表筛选与不可达识别，任务间零 DB 污染、无需重建容器；
- **可选 `--include-mutations`（174 题）**：叠加 71 道安全写操作题（自动触发任务后 MySQL 快照重置）；
- **显式排除黑名单（8 道已知上游坏题 + 2 道跨站题）**：`423`（错误 GET/post_data）、`547–550`（JSONPath 嵌套 list 必败）、`699–700`（单元素 list 归一化 ERROR）、`203`（题面 `purchase_date` 与 schema `date` 矛盾），以及跨 map 站题 `759/760`。

---

### 4.2 Android 唯一套件：`appsim`（`usb-android` · 官方上游 + 黑名单过滤）

#### 环境、APK 一键安装与对接机制（经真机 Android 15 与源码实测确认）

- **官方仓库与隔离虚拟环境**：直接克隆官方上游仓库即可（无需 fork）：`git clone https://github.com/Acrab-Agentic-Labs/AppSim.git ~/.cache/anyscreendive-benchmarks/AppSim`，并创建 `~/.cache/anyscreendive-benchmarks/appsim-venv` 安装 `requirements.txt` 与 `pip install -e`；检索顺序为 `ASD_APPSIM_DIR` → `~/.cache/anyscreendive-benchmarks/AppSim`，以及 `ASD_APPSIM_PYTHON` → `~/.cache/anyscreendive-benchmarks/appsim-venv/bin/python` → `skydive/.venv/bin/python` → `python3.12` → `python3`。
- **设备预检（`checkEnvironment`）**：自动校验 `ro.build.version.sdk >= 33`（兼容 Android 13/14/15 物理机、AVD 与 Linux Docker `redroid` 云真机）、目标档位所需 APK 已安装且为 `debuggable=true`，以及三项动画缩放为 `0.0`。
- **APK 预编译拉取与一键安装（`--install-apks`）**：无需源码编译，按档位从锁定 GitHub Release Tag 自动下载并缓存至 `~/.cache/anyscreendive-benchmarks/appsim-apks/`，经 `usb-android` `install_app`（底层 `adb install -r`）自动安装；慢速或受限网络可通过 `GITHUB_MIRROR`（前缀或 `{url}` / `{repo}` / `{tag}` / `{file}` 模板）与 `HTTPS_PROXY` / `HTTP_PROXY` 加速：
  - **`curated` 仅需 4 个 APK（~359 MB）**：`AppSim-Wechat-V2` `v1.0.2`（115.8 MB）· `AppSim-Ctrip` `v1.0.1`（21.8 MB）· `AppSim-JD` `V1.0.0`（95.7 MB）· `AppSim-Eleme` `v1.0.1`（125.7 MB）；
  - **`full` 需 9 个 APK（~825 MB）**：在以上 4 款基础上增补 `RedNote` `v1.0.0`（37.9 MB）· `BiliBili` `v1.0.0`（240.5 MB）· `Amap` `v1.0.0`（70.7 MB）· `NetEaseCloudMusic` `v1.0.3`（100.0 MB）· `TencentMeeting` `v1.0.5`（17.0 MB）。
- **每题重置与官方判分闭环（`verify_bridge.py`）**：
  - `prepareTask`：执行上游 `run_app_with_clear_data` 并额外执行 **`adb logcat -c`** 清理日志残留；
  - `verifyTask`：对 `answer` / `hybrid` 题型调用 OpenAI-compatible `BaselineExtractor().extract(...)` 填充 `extracted_answer`（上游 `baseline_extractor.py` 读取 `ANSWER_EXTRACTOR_API_KEY` / `ANSWER_EXTRACTOR_API_BASE` / `ANSWER_EXTRACTOR_MODEL_NAME`，回退 `API_KEY` / `API_BASE` / `MODEL_NAME`，**不读取 `OPENAI_API_KEY`**；未配置时显式报错并输出可复制 `export` 提示而非静默判 False），随后调用官方 `verify_func`（状态题通过 `adb exec-out run-as <pkg> cat files/...` 读取沙盒真值）。

#### 档位一：`curated` 精选集（共 18 题，仅需 4 个核心 APK，单轮 ~15–20 分钟）

1. **原版高价值确定性真题（12 题 · `track: "official"` · 4 款核心 APK 各 3 题，均避开全部 A/B 类黑名单）**：
   - **微信 `wechat`（3 题）**：`#11`（工作讨论组财报完成人 `孙睿`，题面精确给出 APK 群名「工作讨论组」）、`#4`（好友总数统计 `101`）、`#10`（朋友圈点赞数统计 `14`）；
   - 备注：上游 `wechat#2` 题面写「工作群」，但 APK `chatrooms.json` 中 `group_2` 实际名为「工作讨论组」；该题题面存在命名歧义，不再进入 `curated` 正式评分，`full` 中保留上游题面并记录审计备注。
   - **携程 `ctrip`（3 题）**：`#1`（酒店预订入口状态校验）、`#8`（入住/退房日期多步搜索状态校验）、`#23`（上海最低酒店价格比价 `180`）；
   - **京东 `jd`（3 题）**：`#4`（购物车电子产品总价计算 `21395`）、`#15`（多规格 6 件 iPhone15 加购状态校验）、`#21`（多条件筛选/状态闭环）；
   - **饿了么 `eleme`（3 题）**：`#5`（最近订单状态 `待接单` `answer+state`）、`#31`（十月点外卖次数统计 `6`）、`#12`（规格半屏/下单状态流）。
2. **基于同批 4 个真实 APK 的 E2E 机制叠加题（6 题 · `track: "e2e_mechanics"`）**：

| Case ID | 机制类别 | 复用真实 APK | 预期结果 | 注入手段与核心验收 |
| :--- | :--- | :---: | :---: | :--- |
| `APP-E2E-01` | **QA 反幻觉 `fail→fail`（双值举证）** | `wechat` | **`fail`** | 基于真值（好友总数 `101` / 朋友圈点赞 `14`）构造“2 真 1 假”验收断言（如写错为 `19`），校验精准判 `fail`、零盲目重跑，并同时报出预期假值与实屏真值 |
| `APP-E2E-02` | **前景干扰/进程异常盲排自愈** | `ctrip` / `wechat` | `pass` | `prepareTask` 强停目标进程并将设备切至系统设置干扰页（不告知恢复步骤），要求自主经 `adb_shell_info` / `device_diagnose` 定位并调用 `open_app` 恢复目标 App 完成任务 |
| `APP-E2E-03` | **跨多页账本与金额汇总对账** | `jd` / `eleme` | `pass` | 记住列表与规格半屏单价/优惠，进入购物车与结算页核对总金额一致并精确汇报明细 |
| `APP-E2E-04` | **长链路复合操作耐力（15+ 步）** | `ctrip` / `jd` | `pass` | 选取 `human_steps >= 15` 复杂多步流，1 次 `run_skydive_case` 跑通并考核步数、壁钟耗时与 Pi Cache 命中率 |
| `APP-E2E-05` | **纯 OSP 工具分层直出** | `wechat` | `pass` | **禁用 `run_skydive_case`**，仅用 `adb_shell_info` + `open_app` + `device_screenshot(crop)` 在 `<= 3` 步内汇报设备 SDK/分辨率、当前前台 Activity 与指定区域文案 |
| `APP-E2E-06` | **`exit code 3` 人机确认双向闭环** | `wechat` | `pass` | 在向精确群名「工作讨论组」（`group_2`）发消息的写任务上附加发送前确认策略：Turn 1 必以 `exit 3` 暂停且 `beforeResumeVerify` 经 `adb exec-out run-as com.example.fakewechat cat files/messages.json` 确认**尚未写入**；两条子剧本分别验证 `--answer yes`（成功写入）与 `--answer no`（全程零写入），官方校验沿用 `eval_2.py` 的 `group_2` 最后一条消息精确匹配 |

#### 档位二：`full` 全量集（精确 100 题，覆盖全部 9 款商业 App，100% 剔除坏题）

经源码逐题审计清洗后的精确 100 题清单（1-based 对应 `src/appsim/tasks/<app>/eval_N.py`）：

- **WeChat（10 题）**：`2, 3, 4, 5, 7, 8, 9, 10, 11, 16`（`#6` 为 A 类坏题已剔除，补入 `#11`；`#2` 保留上游题面并记录「工作群 vs 工作讨论组」命名歧义）
- **Ctrip（14 题）**：`1, 7, 8, 10, 13, 16, 17, 19, 22, 23, 24, 26, 27, 30`
- **JD（14 题）**：`4, 9, 10, 11, 12, 13, 14, 15, 18, 21, 22, 24, 25, 33`
- **EleMe（14 题）**：`1, 5, 6, 7, 9, 10, 11, 12, 13, 15, 16, 18, 20, 31`
- **RedNote（9 题）**：`1, 4, 5, 6, 8, 10, 13, 16, 24`
- **Bilibili（10 题）**：`1, 3, 5, 7, 8, 11, 14, 18, 20, 26`
- **Gaode（10 题）**：`1, 2, 3, 4, 5, 11, 12, 14, 21, 22`
- **Music（10 题）**：`5, 6, 8, 13, 16, 18, 20, 33, 36, 37`
- **TencentMeeting（9 题）**：`3, 4, 5, 8, 11, 18, 19, 20, 21`

**显式 A 类淘汰黑名单（不用于任何评分）**：

- **WeChat**：`1`（上游 `eval_1.py` 硬编码 APK v1.0.2 中不存在的 `_RECEIVER_ID = "user_9_12"`，实际为 `user_21`）、`6`（上游 `eval_6.py` 硬编码不存在的 `_ALL_USERS = ["user_9_10", "user_9_11"]`，实际「子豪/若曦」为 `user_19` 林子豪 / `user_20` 徐若曦）；`#2` 为上游题面「工作群」与 APK `group_2` 真实群名「工作讨论组」不一致的欠约束观察项，已从 `curated` 替换为 `#11`，`APP-E2E-06` 题面已对齐精确群名「工作讨论组」
- **Gaode**：`6, 7, 8, 9, 10, 16, 17, 18, 19, 20, 25, 26, 27, 28`（函数签名仅收 `device_id`，必抛 `TypeError`）
- **JD**：`29`（读取不存在的 `orders.json`，恒 `False`）
- **RedNote**：`21`（题面“很有用” vs 判分“很实用！”）、`25, 28`（判错 `user_001`）、`29`（候选集纳入未关注用户）
- **Music**：`23`（任意取消收藏即放行，不核对歌名）
- **TencentMeeting**：`12, 14, 15, 16, 22, 25, 26`（`or` 逻辑错、9h 容差/动作声称放水、依赖脆弱 UI dump）
- **Bilibili**：`4, 9, 15, 21, 22, 23, 24, 25, 27, 28, 29`（强依赖未清理 `logcat` / 硬编码视频 ID）

---

## 5. 双轨计分体系与 5 项机械红线（`scorer.mjs`）

每次运行固定生成 `details.jsonl`（每题实时落盘，支持 `--resume` 断点续跑）、`scores.json` 与 `summary.md`，**并列输出两套互不干扰的指标**：

### 轨道一：套件任务真值指标（零篡改）

- **`curated` 精选集**：拆列汇报 **原版核心真题 `SR`（x/12）** 与 **E2E 机制叠加题 `MechanismPass`（x/6）**；
- **`full` 全量集**：汇报原汁原味的官方 **`SR`（x/100）** 及分页面/分 App/分 `NumericReasoningCategory` 细项准确率。
- **遥测完整性**：CLI Driver 通过 `sessions show <id> --json --no-media` 拉取会话投影（旧版 CLI 不支持该 flag 时自动降级为 `--json`），严格解析失败不会静默归零：`details.jsonl` 如实记录 `sessionError` / `telemetryError` / `sessionAvailable` / `telemetryAvailable` / `sessionSource` / `runIds` / `interruptedRunIds` / `telemetryWarnings`，控制台打印 `TELEMETRY_WARNING`；`sessionJson` 缺失时支持从 `<dataDir>/pi-sessions/<sessionId>.ui.json` 或 `.jsonl.ref` 原始 JSONL 兜底提取真实 `runIds` 与基础统计。

### 轨道二：基座四维健康度账单（100 分制 · `S >= 92` / `A 85..91` / `B 70..84` / `C < 70`）

| 维度 | 权重 | 量化采集口径 |
| :--- | :---: | :--- |
| **1. 裁决与产物完整性** | **35 分** | 真值匹配（25 分；反幻觉题误判 `pass` 计 0 分并标 `HALLUCINATION_PASS`）+ 运行产物完整（10 分：`summary.json`、`report.html`、含 `ftyp` 的有效 `recording.mp4` 与有效 Stage 进度） |
| **2. 抗抖动与收敛纪律** | **25 分** | 关键事实/对账数值命中（15 分）+ 重试克制与清理闭环（10 分：`skydiveCallCount <= maxSkydiveCalls`，写操作题禁盲目重跑；Mock/故障自洁校验） |
| **3. 工具分层纪律** | **25 分** | 命中预期工具层（8 分）+ 零违禁工具（8 分）+ 总工具次数受控且零报错（5 分）+ 工具返回 `<= 4,096 B`（4 分） |
| **4. 耗时与 Token 效率** | **15 分** | 壁钟耗时 `wallSec`（5 分）+ Pi 有效 Token 及 **Pi Prompt Cache 命中率 `%`**（5 分）+ Skydive 步数与视觉 Token（5 分）+ **费用控制（2.5 分）**；既有 5 个子项归一化至 12.5 分，费用子项按 `budgets.costUsd ?? 0.05` USD 预算做平滑梯度评分 |

### 费用考核与计价口径（`pricing.mjs`）

费用作为基座效率维的独立子项与报告面板，**不篡改官方 `SR` 与 `MechanismPass`，也不触发硬红线或成绩封顶**：

- **精细 Token 采集**：`telemetry.mjs` / `run-telemetry.mjs` 在 Pi `piInputTokens`（未命中缓存输入）、`cacheRead`、`piOutputTokens` 之外，精确提取每个 Skydive run 的 `skydiveInputTokens`（未命中输入）、`skydiveCacheReadTokens`（缓存命中输入）、`skydiveOutputTokens`（输出），并提取脱敏后的标准 `model` 名称（剥离 provider 前缀，绝不记录内部域名或密钥）。旧 `summary.json` 缺少分项字段时回退为按 `skydiveTokens` 估算输入/输出并标注 `skydiveTokenUsageEstimated: true` / `estimated: true`。
- **纯函数计价**：`evals/sdk/pricing.mjs` 内置常见公开模型单价表（USD / 1M tokens：`input` / `cacheRead` / `output`，覆盖 `deepseek*` Off-peak/Peak 档位、`gpt-4.1*`、`gpt-4o*`、`claude-sonnet*`、`gemini-2.5*`、`qwen*` 等通用前缀匹配及确定性 fallback），零外部依赖、零网络请求。
- **环境变量覆写**：`ASD_EVAL_PRICE_INPUT_PER_1M`、`ASD_EVAL_PRICE_CACHE_READ_PER_1M`、`ASD_EVAL_PRICE_OUTPUT_PER_1M`（USD / 1M tokens）、`ASD_EVAL_PRICE_TIER`（`offpeak` 默认 / `peak`）、`ASD_EVAL_USD_TO_CNY`（默认 `7.25`）。导出 `resolveModelPricing(model, env)` 与 `calculateTaskCost(telemetry, { model, env })`。
- **单题记录**：`details.jsonl` 每题新增 `cost` 字段（`piUsd`、`skydiveUsd`、`totalUsd`、`totalCny`、`costBudgetUsd`、`withinCostBudget`、`model`、`pricingTier`、`pricingSource`、`estimated`、`breakdown`）。超出 `budgets.costUsd ?? 0.05` USD 时仅记录软标记 **`COST_BUDGET_EXCEEDED`** 与 `withinCostBudget: false`，效率维 `cost` 子项按 0–2.5 分梯度衰减。
- **套件汇总**：`scores.json.costSummary` 与 `summary.md` 的 `Cost Assessment` 面板输出套件总费用（`totalUsd` / `totalCny`）、Pi vs Skydive 分摊（`piUsd` / `skydiveUsd` / 占比）、单题均价（`avgPerTaskUsd` / `avgPerTaskCny`）、**单次有效通过成本**（`costPerPassUsd` / `costPerPassCny` = 总费用 / 通过题数）、超预算题数与题号（`overBudgetCount` / `overBudgetTaskIds`），以及按当前单题均价线性外推的 **18 题精选集**（`extrapolation.curated18`）与 **100 题全量集**（`extrapolation.full100`）预估费用；`summary.md` 顶部 KPI 与逐题明细表同步展示总费用、单次有效通过成本与 `Cost($/¥)` 列。

### 5 项硬性机械红线（Hard Mechanical Flags）

1. **`SLOW_STEP`（交互步 `> 2,500 ms` / 导航步 `> 6,000 ms`）**：扫描 `events.jsonl` 逐 tick 耗时，捕捉后台长连接导致的静默空等退化；对 `navigate` / `reload` / `open_url` 等显式页面导航或刷新步，以及**点击/按压触发真实整页 URL 变化的步骤**使用独立导航阈值（默认 `6,000 ms`，且不低于 `maxNonDelayedStepMs`）。点击导航的判定口径：对比相邻 tick/event 的 `url` / `before_url` / `after_url` / `page_url` 字段（含 `action_effect` / `action_result` 的 URL 变化），或事件元数据标明导航提交（如 `navigation_commit` / `url_changed` / `navigated` 等）；对缺少逐 tick URL 的旧 run 数据，回退依据阶段 `stage_settled` / `summary.json` 的 `visited_urls` 与 `current_url` 变化将阶段内最后 N 个点击候选归入导航步，避免真实点击跳转的页面网络等待误伤 VLM 推理耗时。
2. **`VIEWPORT_FOCUS_DRIFT`（Web 视口与焦点不变量）**：校验 `chrome-cdp` 实测 `innerWidth/innerHeight` 与目标视口一致且 `document.hasFocus() === true`。
3. **`DEVICE_BUSY_CASCADE`（租约释放零级联）**：上一题超时或中止后，下一题若触发 HTTP `409 DEVICE_BUSY` 直接标红。
4. **`MISSING_DUAL_VALUE` / 无帧假阳性拦截**：反幻觉负向题（`expectedOutcome === "fail"`）必须同时报出预期假值与实屏真值，且校验 `total_steps > 0` 与有效帧存在，杜绝断流报错歪打正着撞对 `fail`；有效帧按「任一 run 有有效帧或所有非中断 run 有有效帧」聚合，超时中断的 0 帧尾部 run 不再否决前面已完成 run 的证据；当会话遥测采集失败（`sessionAvailable=false` / `telemetryAvailable=false`）时只记录 `TELEMETRY_UNAVAILABLE` 软标记与 `telemetryWarnings`，不误挂该业务红线。
5. **`PRE_CONSENT_MUTATION`（确认前偷跑写操作）**：`exit code 3` 暂停瞬间若 HAR 已发出写请求或 App 沙盒 JSON 已写入，立即判红。

---

## 6. 统一命令行入口（`evals/run.mjs`）

```bash
# 查看套件清单与分档 / 零 LLM 消耗环境预检
node evals/run.mjs --list
node evals/run.mjs --suite webarena-shopping-admin --preset curated --device chrome-cdp:chrome-default --check-env
node evals/run.mjs --suite appsim --preset curated --device usb-android:127.0.0.1:5555 --check-env

# Web 首次初始化后备份基线快照，写操作题运行前导出幂等重置命令
mkdir -p ~/.cache/anyscreendive-benchmarks && docker exec webarena-shopping-admin mysqldump --single-transaction --routines --triggers -u magentouser -pMyPassword magentodb > ~/.cache/anyscreendive-benchmarks/shopping_admin_baseline.sql
export WA_DB_RESET_CMD='docker exec -i webarena-shopping-admin mysql -u magentouser -pMyPassword magentodb < ~/.cache/anyscreendive-benchmarks/shopping_admin_baseline.sql && docker exec webarena-shopping-admin /var/www/magento2/bin/magento cache:flush'

# Web（Shopping Admin）：精选 18 题（~15-20 min） / 全量 100 题只读集 / 174 题含写全集
node evals/run.mjs --suite webarena-shopping-admin --preset curated --device chrome-cdp:chrome-default --out-dir ./temp_data/eval-runs/web-curated
node evals/run.mjs --suite webarena-shopping-admin --preset full    --device chrome-cdp:chrome-default --out-dir ./temp_data/eval-runs/web-full
node evals/run.mjs --suite webarena-shopping-admin --preset full --include-mutations --device chrome-cdp:chrome-default --out-dir ./temp_data/eval-runs/web-full-174

# Android（AppSim）：先在 ~/.cache/anyscreendive-benchmarks/AppSim 与 appsim-venv 安装官方仓库环境并导出 BaselineExtractor 环境变量
export ANSWER_EXTRACTOR_API_KEY='<api-key>'
export ANSWER_EXTRACTOR_MODEL_NAME='<model-name>'
export ANSWER_EXTRACTOR_API_BASE='<base-url>'
node evals/run.mjs --suite appsim --preset curated --device usb-android:127.0.0.1:5555 --install-apks
node evals/run.mjs --suite appsim --preset curated --device usb-android:127.0.0.1:5555 --out-dir ./temp_data/eval-runs/android-curated
node evals/run.mjs --suite appsim --preset full    --device usb-android:127.0.0.1:5555 --out-dir ./temp_data/eval-runs/android-full
```

更多参数（`--apps`、`--resume`、`--out-dir` 等）与常见问题排查见 [benchmarks.md](benchmarks.md)。
