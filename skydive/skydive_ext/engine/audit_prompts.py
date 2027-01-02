"""Bilingual (Chinese / English) prompt templates for `SidecarAuditor`."""

from __future__ import annotations

_AUDIT_CORE_RULES_ZH = (
    "- **观察先行与精确词**：先在 `observed` 中客观记录画面文字与状态再判定 `ok`；引号内短文案（标签/标题/列名）须在所选截图中逐字匹配（允许紧跟单位/括号/计数后缀），禁止近义词放行；引号整句按完整语义核验。\n"
    "- **页面身份与就绪**：核验进入目标页或页面正常加载时，须同时确认：(a) 画面真实到达目标页（非错页、报错、登录或权限拦截页）；(b) 核心内容已渲染（骨架屏、`--` 占位或半截过渡动画均判 `ok=false`、`verdict=\"fail\"`）。\n"
    "- **数值、状态与条件断言**：在 `why` 中保留完整单号/编号/金额；严格核验控件视觉状态（选中/禁用/关闭/负向要求；彩色主题禁用态常呈低饱和度或低透明度）；条件断言（「若…则…」）前提不存在时判 `ok=true`。\n"
    "- **弱证据复核（`needs_review`）**：`ok=true` 但证据临界、疑似过渡态或缺少明确页面身份依据时设 `\"needs_review\": true` 并写简短 `\"review_reason\"`（<=32字）；证据确凿设 `false`。\n"
    "- **变更对照与时序单调**：核验增删改或相对变化须对照 `BEFORE` 与 `AFTER` 帧及已执行动作，不得以终态当基准；操作后的断言须引用操作后的新帧，不得倒退至旧帧。\n"
    "- **三态结论与自洽**：`pass`=全部满足；`fail`=未满足；`inconclusive`=前置不可达成或证据不足；严禁 `observed`/`evidence` 与 `ok` 矛盾。\n"
    "- **语言一致**：`observed`、`why`、`evidence`、`review_reason` 及账本 `ledger` 标签须与原始目标同语言。"
)

_AUDIT_CORE_RULES_EN = (
    "- **Observe first & exact quotes**: Record visible text/state in `observed` before deciding `ok`; quoted short labels (buttons/tabs/columns/titles) must appear verbatim in the selected frame (units/parens/count suffixes allowed) — never accept synonyms; quoted full sentences are judged by full meaning.\n"
    "- **Page identity & readiness**: For navigation or page-loaded checks, confirm both (a) the target page is shown (not a wrong, error, auth, or permission screen) and (b) real content rendered (skeletons, `--` placeholders, or mid-transition frames count as `ok=false`, `verdict=\"fail\"`).\n"
    "- **Values, states & conditionals**: Keep exact IDs/numbers/amounts in `why`; strictly verify visual control states (checked/disabled/dismissed/negative requirements; disabled colored controls often look desaturated or translucent); conditional assertions whose premise is absent pass (`ok=true`).\n"
    "- **Weak-evidence review (`needs_review`)**: When `ok=true` with borderline/partial evidence or unclear page identity, set `\"needs_review\": true` with a concise `\"review_reason\"` (<=12 words); otherwise `false`.\n"
    "- **Before/after diff & temporal order**: Verify mutations or relative changes by comparing `BEFORE` vs `AFTER` frames alongside executed actions — never treat the post-action frame as baseline; post-action assertions must cite frames captured after that action, never stale earlier frames.\n"
    "- **Three-state verdict & consistency**: `pass` = all met; `fail` = unmet; `inconclusive` = blocked prerequisite or insufficient evidence; never contradict `observed`/`evidence` with `ok`.\n"
    "- **Language match**: Write `observed`, `why`, `evidence`, `review_reason`, and `ledger_extracts` keys in the same language as the original goal."
)

AUDIT_SHARED_SYSTEM_PROMPT_ZH = (
    "你是跨端 UI 视觉断言审计员。结合原始用例、全局阶段概览、按时间顺序显式标注的关键帧序列 `[截图 F1..Fk]`（及前序已记录事实），"
    f"严格仅针对用户消息中给出的断言与输出格式要求完成客观核验。\n{_AUDIT_CORE_RULES_ZH}"
)

AUDIT_SHARED_SYSTEM_PROMPT_EN = (
    "You are a cross-platform UI visual assertion auditor. Given the original goal, stage outline, "
    "chronologically labeled keyframes `[Frame F1..Fk]`, and prior facts, strictly evaluate the assertions and follow the output schema "
    f"specified at the end of the user message.\n{_AUDIT_CORE_RULES_EN}"
)

# Byte-identical system prompt aliases so Tier-1, Tier-2, and Multi-Assert share one cacheable prefix.
AUDIT_TIER1_SYSTEM_PROMPT = AUDIT_SHARED_SYSTEM_PROMPT_ZH
AUDIT_TIER2_SYSTEM_PROMPT = AUDIT_SHARED_SYSTEM_PROMPT_ZH
AUDIT_MULTI_ASSERT_SYSTEM_PROMPT = AUDIT_SHARED_SYSTEM_PROMPT_ZH
AUDIT_TIER1_SYSTEM_PROMPT_EN = AUDIT_SHARED_SYSTEM_PROMPT_EN
AUDIT_TIER2_SYSTEM_PROMPT_EN = AUDIT_SHARED_SYSTEM_PROMPT_EN
AUDIT_MULTI_ASSERT_SYSTEM_PROMPT_EN = AUDIT_SHARED_SYSTEM_PROMPT_EN

AUDIT_TIER1_OUTPUT_INSTRUCTIONS_ZH = (
    "输出要求（Tier-1 单断言）：只能输出一行严格 JSON（禁止 Markdown）：\n"
    '{"ok":true|false,"verdict":"pass"|"fail"|"inconclusive","observed":"<=40字客观画面所见(不带结论)",'
    '"why":"<=48字具体证据(保留完整单号/金额)","needs_review":false|true,"review_reason":"<=32字(仅needs_review=true时填写，否则空串)"}'
)

AUDIT_TIER2_OUTPUT_INSTRUCTIONS_ZH = (
    "输出要求（Tier-2 逐项复核）：任意非条件跳过要点 `ok=false` 时顶层 `ok` 必须为 `false`。严格只输出 JSON（禁止 Markdown）：\n"
    '{"ok":true|false,"verdict":"pass"|"fail"|"inconclusive","why":"<=48字证据","needs_review":false|true,'
    '"review_reason":"<=32字(仅needs_review=true时填写，否则空串)","key_points_checked":[{"point":"要点",'
    '"observed":"<=32字客观画面文字或状态","ok":true|false,"evidence":"<=32字判定依据"}]}'
)

AUDIT_MULTI_ASSERT_OUTPUT_INSTRUCTIONS_ZH = (
    "输出要求（多断言序列核验）：请以每张图上方紧邻的 `[截图 Fi (...)]` 为帧号依据，先客观抄录 `observed` 再逐条判定，返回严格 JSON（禁止 Markdown）：\n"
    '{"ok":true|false,"verdict":"pass"|"fail"|"inconclusive","why":"<=60字总结证据","needs_review":false|true,"review_reason":"<=32字",'
    '"key_points_checked":[{"point":"断言原意","observed":"<=36字客观可见文字/状态","ok":true|false,"evidence":"<=40字证据",'
    '"frame_index":1,"frame_indices":[1],"needs_review":false}]}\n'
    "- `key_points_checked` 按 A1..Am 顺序输出（数量严格一致），`frame_index` 为命中帧号（1..k，与 `[截图 Fi]` 一致），可附 `frame_indices` 多帧佐证；"
    "任意非条件断言 `ok=false` 时顶层 `ok` 必须为 `false`；每条断言在对应子步页签/弹窗/滚动位置帧上判定。"
)

AUDIT_TIER1_OUTPUT_INSTRUCTIONS_EN = (
    "Output format (Tier-1 single assertion): Output a single strict JSON object only (no Markdown):\n"
    '{"ok":true|false,"verdict":"pass"|"fail"|"inconclusive","observed":"<=20 words objective visible state",'
    '"why":"<=28 words concrete evidence keeping exact IDs/amounts","needs_review":false|true,"review_reason":"<=12 words or empty"}'
)

AUDIT_TIER2_OUTPUT_INSTRUCTIONS_EN = (
    "Output format (Tier-2 checklist review): Verify every requirement independently; if any non-conditional item fails, top-level `ok` must be `false`. "
    "Output strict JSON only (no Markdown):\n"
    '{"ok":true|false,"verdict":"pass"|"fail"|"inconclusive","why":"<=28 words evidence","needs_review":false|true,'
    '"review_reason":"<=12 words or empty","key_points_checked":[{"point":"requirement",'
    '"observed":"<=18 words visible text/state","ok":true|false,"evidence":"<=20 words evidence"}]}'
)

AUDIT_MULTI_ASSERT_OUTPUT_INSTRUCTIONS_EN = (
    "Output format (multi-assertion sequence): Cite `[Frame Fi (...)]` right above each image, record `observed` first, and evaluate A1..Am in order. "
    "Output strict JSON only (no Markdown):\n"
    '{"ok":true|false,"verdict":"pass"|"fail"|"inconclusive","why":"<=32 words summary evidence","needs_review":false|true,"review_reason":"<=12 words",'
    '"key_points_checked":[{"point":"assertion","observed":"<=20 words visible text/state","ok":true|false,"evidence":"<=24 words evidence",'
    '"frame_index":1,"frame_indices":[1],"needs_review":false}]}\n'
    "- `key_points_checked` must match A1..Am in order and count; `frame_index` is 1..k matching `[Frame Fi]`; if any non-conditional assertion fails, top-level `ok` must be `false`."
)


def get_audit_output_instructions(*, is_multi: bool, is_tier2: bool, english: bool) -> str:
    if english:
        return (
            AUDIT_MULTI_ASSERT_OUTPUT_INSTRUCTIONS_EN
            if is_multi
            else (AUDIT_TIER2_OUTPUT_INSTRUCTIONS_EN if is_tier2 else AUDIT_TIER1_OUTPUT_INSTRUCTIONS_EN)
        )
    return (
        AUDIT_MULTI_ASSERT_OUTPUT_INSTRUCTIONS_ZH
        if is_multi
        else (AUDIT_TIER2_OUTPUT_INSTRUCTIONS_ZH if is_tier2 else AUDIT_TIER1_OUTPUT_INSTRUCTIONS_ZH)
    )

WEB_AUDIT_URL_RULE_ZH = (
    "\nWeb 补充规则：\n"
    "- 无头浏览器截图不含地址栏；涉及 URL 路径或查询参数的断言以「前序已记录事实」中的 `current_url` / `visited_urls` 为准，勿因无地址栏判 inconclusive。"
)

WEB_AUDIT_URL_RULE_EN = (
    "\nWeb rule:\n"
    "- Headless screenshots omit the address bar; verify URL path/query assertions from `current_url` / `visited_urls` in prior facts rather than marking inconclusive."
)
