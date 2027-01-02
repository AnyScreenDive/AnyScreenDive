"""Viewer static asset loading, HTML shell/script/style injection, branding, and rendering helpers."""

from __future__ import annotations

import contextlib
import html
import json
import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from skydive_ext.engine.credentials import has_cjk, mask_secrets
from skydive_ext.report.media import probe_video_duration_ms as _probe_video_duration_ms
from skydive_ext.report.run_loader import normalize_run_relative_path
from skydive_ext.report.verdict import format_report_verdict_pill

_UNSAFE_SCHEME_RE = re.compile(r"^\s*(?:javascript|data|vbscript)\s*:", re.IGNORECASE)


def _safe_href(url: str | None) -> str:
    s = str(url or "").strip()
    compact = re.sub(r"[\x00-\x20]+", "", s)
    return "" if (not s or _UNSAFE_SCHEME_RE.match(compact)) else s


def _safe_embed_json(obj: Any) -> str:
    return (
        json.dumps(obj, ensure_ascii=False)
        .replace("&", "\\u0026")
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def _url(prefix: str, rel: str | None) -> str | None:
    if not rel:
        return None
    if not (safe := _safe_href(rel)):
        return None
    p, r = prefix.rstrip("/"), safe.lstrip("/")
    return f"{p}/{r}" if p and p != "." else r


def _forensics_html(os_: dict[str, Any], ok: bool, roi: list[dict[str, Any]], ap: str, *, is_en: bool = True) -> str:
    out = ""
    if not ok and (os_.get("forensics_summary") or os_.get("forensics_path")):
        fs = os_.get("forensics_summary") if isinstance(os_.get("forensics_summary"), dict) else {}
        fp = str(os_.get("forensics_path") or fs.get("path") or "").strip()
        safe_fp = _safe_href(fp)
        ep = html.escape(safe_fp, quote=True)
        bits = [f"{k}: {html.escape(v, quote=True)}" for k, rk in (("client", "client_id"), ("session", "session_id")) if (v := str(fs.get(rk) or "").strip())]
        errs = "\n".join(str(e) for e in (fs.get("console_errors") or ())) if isinstance(fs.get("console_errors"), list) else ""
        pres = "".join(f"<pre>{html.escape(mask_secrets(p), quote=True)}</pre>" for p in (str(fs.get("snapshot_excerpt") or "").strip(), errs, str(fs.get("init_data_excerpt") or "").strip()) if p)
        lsfx, mdiv = (f' · <a href="{ep}">{ep}</a>' if safe_fp else ""), (f'<div class="forensics-meta">{" · ".join(bits)}</div>' if bits else "")
        lbl = "DevTools Failure Forensics" if is_en else "DevTool 失败取证"
        out = f'<details class="forensics-box"><summary><span data-i18n-en="DevTools Failure Forensics" data-i18n-zh="DevTool 失败取证">{lbl}</span>{lsfx}</summary><div class="forensics-body">{mdiv}{pres}</div></details>'
    if roi:
        from skydive_ext.engine.roi_review import render_roi_crops_html

        out += render_roi_crops_html(roi, asset_prefix=ap)
    return out


def load_run_goal_and_prompts(run_dir: Path) -> tuple[str, list[dict[str, Any]]]:
    """Load and secret-mask optional `goal.txt` and `prompts.json` files from a run directory."""
    goal_t = mask_secrets((run_dir / "goal.txt").read_text(encoding="utf-8", errors="replace").strip()) if (run_dir / "goal.txt").is_file() else ""
    prompts: list[dict[str, Any]] = []
    if (pf := run_dir / "prompts.json").is_file():
        with contextlib.suppress(Exception):
            rp = json.loads(pf.read_text(encoding="utf-8", errors="replace"))
            if isinstance(rp, list):
                prompts = [{"name": mask_secrets(str(p.get("name") or p.get("role") or "Prompt")), "content": mask_secrets(str(p.get("content") or p.get("text") or ""))} for p in rp if isinstance(p, dict)]
            elif isinstance(rp, dict):
                prompts = [{"name": mask_secrets(str(k)), "content": mask_secrets(v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, indent=2))} for k, v in rp.items()]
    return goal_t, prompts


def collect_video_sources(
    run_dir: Path, *, asset_prefix: str, hvid: bool, vrel: str | None, pdur: float,
    svids: list[dict[str, Any]], stages_out: list[dict[str, Any]],
    pi: dict[str, Any] | None, rescued_rt: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    """Build ordered primary, continuation-segment, and retry video source descriptors."""
    v_srcs: list[dict[str, Any]] = [
        *([{"id": "primary", "label": "第 1 段 · 主录屏" if svids else "初次录屏", "labelEn": "Segment 1 · Primary" if svids else "Primary recording", "url": _url(asset_prefix, vrel), "duration_ms": round(float(pdur), 1), "timeline_offset_ms": 0.0, "stage_indices": [int(s["index"]) for s in stages_out if int(s.get("segment_index") or 1) == 1], "is_segment": bool(svids)}] if hvid else []),
        *svids,
    ]
    for rt in (pi or {}).get("retries") or ():
        if isinstance(rt, dict) and (rid := str(rt.get("retry_run_id") or "")) and (vp := normalize_run_relative_path(str(rt.get("video_path") or (f"retries/{rid}/recording.mp4" if rescued_rt and rid == str(rescued_rt.get("retry_run_id") or "") else "")).strip(), run_dir)) and (run_dir / vp).is_file():
            r_sids = list(rt.get("stage_indices") or []) or ([int(s["index"]) for s in stages_out] if rescued_rt and rid == str(rescued_rt.get("retry_run_id") or "") else [])
            rl, rl_en = "、".join(f"S{i}" for i in r_sids), ", ".join(f"S{i}" for i in r_sids)
            v_srcs.append({"id": rid, "label": f"{rl} 补跑录屏" if rl else "补跑录屏", "labelEn": f"{rl_en} retry clip" if rl_en else "Retry clip", "url": _url(asset_prefix, vp), "duration_ms": round(float(_probe_video_duration_ms(run_dir / vp) or rt.get("video_duration_ms") or 1000.0), 1), "stage_indices": r_sids, "is_retry": True})
    rt_totals: dict[str, int] = {}
    for s in v_srcs:
        if s.get("is_retry"):
            k = str(s.get("label") or "")
            rt_totals[k] = rt_totals.get(k, 0) + 1
    rt_seen: dict[str, int] = {}
    for s in v_srcs:
        if s.get("is_retry") and rt_totals.get(k := str(s.get("label") or ""), 0) > 1:
            n = rt_seen.get(k, 0) + 1
            rt_seen[k] = n
            s["label"], s["labelEn"] = f"{s['label'].removesuffix('录屏').strip()} #{n}", f"{s['labelEn'].removesuffix(' clip').strip()} #{n}"
    return v_srcs


@dataclass(frozen=True)
class ReportBrandTheme:
    """Optional branding and theme overrides for unified HTML reports."""

    report_title_suffix: str = "Skydive Report"
    default_report_title: str = "AnyScreenDive Automation Report"
    default_theme: Literal["light", "dark"] = "light"
    extra_css: str = ""
    brand_label: str = ""


_DEFAULT_BRAND_THEME = ReportBrandTheme()
_REGISTERED_BRAND_THEME: ReportBrandTheme | None = None


def register_report_brand_theme(theme: ReportBrandTheme | None) -> ReportBrandTheme:
    """Register (or clear when ``None``) the process-wide default report brand/theme."""
    global _REGISTERED_BRAND_THEME
    _REGISTERED_BRAND_THEME = theme
    return _REGISTERED_BRAND_THEME or _DEFAULT_BRAND_THEME


def resolve_report_brand_theme(brand_theme: ReportBrandTheme | None = None) -> tuple[ReportBrandTheme, Any]:
    """Resolve effective report brand theme alongside the active host extension branding."""
    from skydive_ext.extensions import get_active_extension

    rb = get_active_extension().report_branding
    ext_theme = ReportBrandTheme(
        report_title_suffix=rb.report_title_suffix or _DEFAULT_BRAND_THEME.report_title_suffix,
        default_report_title=rb.default_report_title or _DEFAULT_BRAND_THEME.default_report_title,
        default_theme=rb.default_theme, extra_css=rb.extra_css, brand_label=rb.brand_label,
    ) if rb is not None else None
    return (brand_theme or _REGISTERED_BRAND_THEME or ext_theme or _DEFAULT_BRAND_THEME), rb


def _load_report_viewer_assets() -> tuple[str, str]:
    from skydive_ext.extensions import get_active_extension

    rb = get_active_extension().report_branding
    ext_dirs = [Path(p) for p in (rb.asset_dirs if rb else ()) if str(p).strip()]
    here = Path(__file__).resolve()
    res_dir = Path(r) if (r := os.environ.get("ANYSCREENDIVE_RESOURCES_DIR", "").strip()) else None
    cands = [
        *([Path(d)] if (d := os.environ.get("SKYDIVE_REPORT_VIEWER_DIR", "").strip()) else []),
        *ext_dirs,
        *([res_dir, res_dir / "web" / "workbench", res_dir / "web" / "workbench" / "dist", res_dir / "web-workbench"] if res_dir else []),
        *([here.parents[3] / "web" / "workbench" / "dist"] if len(here.parents) > 3 else []),
        *(p for a in here.parents for p in (a / "Resources" / "web" / "workbench", a / "Resources" / "web-workbench")),
        here.parent / "assets",
    ]
    for d in cands:
        if (jp := d / "report-viewer.js").is_file() and (cp := d / "report-viewer.css").is_file():
            with contextlib.suppress(OSError):
                return cp.read_text(encoding="utf-8"), jp.read_text(encoding="utf-8")
    return _FALLBACK_CSS, _FALLBACK_JS


_SHELL_HTML = (
    '<!DOCTYPE html>\n<html lang="__HTML_LANG__" data-theme="__DEFAULT_THEME__">\n<head>\n<meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" />\n'
    '<meta name="anyscreendive-agent-entry" content="./agent-manifest.json" /><meta name="anyscreendive-agent-digest" content="./digest.txt" />\n'
    '<link rel="alternate" type="application/json" title="Agent Manifest" href="./agent-manifest.json" /><link rel="alternate" type="text/plain" title="Agent Digest" href="./digest.txt" />'
    '<link rel="alternate" type="application/json" title="Run Summary" href="./summary.json" /><link rel="alternate" type="application/json" title="Run Card" href="./run-card.json" />'
    '<link rel="alternate" type="application/x-ndjson" title="Run Events" href="./events.jsonl" />__OPTIONAL_ALT_LINKS__\n'
    "<title>__PAGE_TITLE__</title>\n<style>__VIEWER_CSS__</style>\n</head>\n<body>\n"
    "<!-- ANYSCREENDIVE_AGENT_DATA: Read ./agent-manifest.json, ./digest.txt, or ./run-card.json directly. -->\n"
    '<div class="app" data-layout="unified-cinema" data-platform="__PLATFORM__" data-outcome="__OUTCOME__">'
    '<header class="topbar"><div class="top-left">__BRAND_BADGE__<span class="platform-pill" id="platformPill"></span><h1 class="run-title" id="runTitle"></h1><span class="verdict-pill __VERDICT_CLS__" id="verdictPill">__VERDICT_TEXT__</span><span class="top-stats tnum" id="topStats"></span></div>'
    '<div class="top-right"><button type="button" class="fail-jumper press hidden" id="failJumper"></button><div class="lang-seg" id="langSeg" role="group" aria-label="Language"><button type="button" class="press" data-lang="en">EN</button><button type="button" class="press" data-lang="zh">中文</button></div><button type="button" class="top-btn icon-only press" id="themeBtn">☾</button><button type="button" class="top-btn press is-active" id="drawerToggleBtn">__LBL_DRAWER__</button><button type="button" class="top-btn press" id="metaBtn">__LBL_META__</button></div></header>'
    '<div id="fatalBannerSlot"></div><div id="strongReviewSlot"></div><div id="appBreadcrumbSlot" class="hidden"></div><div id="ledgerSlot">__LEDGER_HTML__</div>'
    '<main class="workspace"><section class="cinema"><div class="canvas-stage" id="canvasStage"></div><div class="context-bar" id="contextBar"></div>'
    '<div class="filmstrip-wrap hidden" id="filmstripWrap"><div class="filmstrip-label">__LBL_FILM__<span id="filmstripCount" class="tnum"></span></div><div class="filmstrip-scroll" id="filmstripScroll"></div></div>'
    '<div class="dock" id="dock"><div class="dock-sources hidden" id="dockSources"></div><div class="timeline-box" id="timelineBox"><div class="pins-layer" id="pinsLayer"></div><div class="track-hit" id="trackHit" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Timeline scrubber"><div class="playhead" id="playhead" style="left:0%"></div></div><div class="chapter-labels" id="chapterLabels"></div></div>'
    '<div class="transport"><div class="transport-left"><button type="button" class="play-btn" id="playBtn">▶</button><div class="time-readout tnum" id="timeReadout">00:00.0 <span>/ 00:00.0</span></div><div class="speed-seg" id="speedSeg"><button type="button" data-speed="0.5">0.5×</button><button type="button" data-speed="1" class="is-active">1×</button><button type="button" data-speed="1.5">1.5×</button><button type="button" data-speed="2">2×</button></div></div>'
    '<div class="transport-mid"><button type="button" class="nav-pill press" id="prevAssertBtn">← 上一断言</button><button type="button" class="nav-pill press" id="nextAssertBtn">下一断言 →</button><button type="button" class="nav-pill press" id="prevActionBtn">‹ 上一步</button><button type="button" class="nav-pill press" id="nextActionBtn">下一步 ›</button></div>'
    '<div class="transport-right"><div class="mode-seg" id="modeSeg"><button type="button" data-mode="video">同步回放</button><button type="button" data-mode="action">落点标注</button><button type="button" data-mode="compare">前后对比</button><button type="button" data-mode="assert" class="is-active">断言帧</button></div></div></div></div></section>'
    '<aside class="drawer" id="drawer"><div class="drawer-top"><div class="stage-pills" id="stagePills"></div><div class="stage-headline"><div class="stage-headline-txt" id="stageHeadlineTxt"></div><div class="stage-headline-meta tnum" id="stageHeadlineMeta"></div></div>'
    '<div class="drawer-tabs"><button type="button" class="drawer-tab is-active" data-tab="assertions" id="tabAssertions">__LBL_TAB_AS__ <span class="tab-badge" id="assertTabBadge"></span></button><button type="button" class="drawer-tab" data-tab="actions" id="tabActions">__LBL_TAB_AC__ <span class="tab-badge is-muted" id="actionTabBadge"></span></button></div>'
    '<div class="sub-filters" id="assertFilters"><button type="button" class="sub-filter is-active" data-filter="stage" id="fStage"></button><button type="button" class="sub-filter" data-filter="fail" id="fFail"></button><button type="button" class="sub-filter" data-filter="all" id="fAll"></button></div></div><div class="drawer-scroll" id="drawerScroll"></div></aside></main></div>\n'
    '<div class="pin-popover hidden" id="pinPopover"></div><div class="cluster-menu hidden" id="clusterMenu"></div><dialog class="lightbox" id="lightbox"></dialog><dialog class="modal-scrim" id="metaModal"></dialog>\n'
    '__VIDEO_PRELOAD_SLOT__<div id="forensicsStore" class="hidden">__FORENSICS_HTML__</div>\n'
    '<script id="anyscreendive-report-data" type="application/json">__REPORT_JSON__</script>\n'
    '__STRONG_REVIEW_DATA__<script data-asd-viewer="1">'
    "window.__SKYDIVE_REPORT_DATA__ = JSON.parse(document.getElementById('anyscreendive-report-data').textContent || '{}');\n"
    '__STRONG_REVIEW_BOOTSTRAP__\n__VIEWER_JS__</script>\n</body>\n</html>\n'
)
_FALLBACK_CSS = (
    ":root{color-scheme:light;--bg:#f3f4f7;--surface:#fff;--border:rgba(0,0,0,.09);--text:#1c1c1e;--accent:#0071e3;--pass-fg:#15803d;--pass-bg:rgba(22,163,74,.1);--fail-fg:#be123c;--fail-bg:rgba(225,29,72,.08);--warn-fg:#b45309;--warn-bg:rgba(217,119,6,.1)}\n"
    "[data-theme=\"dark\"]{color-scheme:dark;--bg:#0b0c10;--surface:#15171c;--border:rgba(255,255,255,.1);--text:#f5f5f7;--accent:#2997ff;--warn-fg:#fbbf24}\n"
    "*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:13px/1.45 -apple-system,sans-serif}.hidden{display:none!important}.app{min-height:100vh;display:flex;flex-direction:column}\n"
    ".topbar{display:flex;justify-content:space-between;align-items:center;padding:8px 14px;background:var(--surface);border-bottom:1px solid var(--border);gap:10px}\n"
    ".top-left,.top-right,.stage-pills,.dock-sources,.transport,.drawer-tabs,.sub-filters{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.workspace{flex:1;display:flex;gap:12px;padding:12px}\n"
    ".cinema{flex:1;display:flex;flex-direction:column;gap:8px;min-width:0}.drawer{width:368px;background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:10px;display:flex;flex-direction:column;gap:8px}\n"
    ".verdict-pill{padding:2px 9px;border-radius:999px;font-size:12px;font-weight:650}.verdict-pill.is-pass{color:var(--pass-fg);background:var(--pass-bg)}.verdict-pill.is-fail{color:var(--fail-fg);background:var(--fail-bg)}.verdict-pill.is-inconclusive{color:var(--warn-fg);background:var(--warn-bg)}\n"
    ".stage-headline-txt { white-space: normal; overflow: visible; text-overflow: clip; word-break: break-word; font-weight: 600; }\n"
    ".media-frame{position:relative;border-radius:10px;overflow:hidden;background:#000;max-height:66vh}.media-frame.is-mobile{max-width:380px;margin:0 auto}.media-frame img,.media-frame video{display:block;width:100%;height:auto}\n"
    ".dock{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:8px 10px}.track-hit{position:relative;height:20px;cursor:pointer}.track-hit::before{content:'';position:absolute;left:0;right:0;top:8px;height:4px;border-radius:99px;background:var(--border)}\n"
    ".playhead{position:absolute;top:3px;width:12px;height:12px;border-radius:50%;background:var(--accent);transform:translateX(-50%)}.seg-boundary-mark{position: absolute;\n  top: 0;\n  bottom: 0;width:2px;background:var(--warn-fg)}\n"
    ".stage-pill,.dock-src,.round-btn,.assert-card,.action-card{border:1px solid var(--border);background:var(--surface);border-radius:8px;padding:5px 8px;cursor:pointer}.is-active{border-color:var(--accent);color:var(--accent)}.mode-s2{color:var(--warn-fg)}.stage-rev-kp{border-left:2px solid var(--warn-fg);padding-left:6px;margin-top:4px}"
)
_FALLBACK_JS = r"""(function () {
  const REPORT = window.__SKYDIVE_REPORT_DATA__ || JSON.parse(document.getElementById('anyscreendive-report-data').textContent || '{}');
  const M = REPORT.meta || {}, STAGES = REPORT.stages || [], ACTIVE_STAGES = STAGES.filter((s) => !s.skipped), SKIPPED_STAGES = STAGES.filter((s) => s.skipped);
  const ALL_ASSERTIONS = REPORT.all_assertions || [], ALL_ACTIONS = REPORT.all_actions || [], DURATION = Math.max(1000, M.duration_ms || 1000);
  const VIDEO_SOURCES = Array.isArray(M.video_sources) && M.video_sources.length ? M.video_sources : (M.has_video && M.video_url ? [{ id: 'primary', label: '初次录屏', url: M.video_url, duration_ms: DURATION, stage_indices: [] }] : []);
  const segSources = VIDEO_SOURCES.filter((v) => v && v.is_segment);
  const stageByIdx = new Map(STAGES.map((s) => [s.index, s])), assertById = new Map([...(REPORT.round_assertions || []), ...ALL_ASSERTIONS].map((a) => [a.id, a])), actionById = new Map([...(REPORT.round_actions || []), ...ALL_ACTIONS].map((a) => [a.id, a]));
  const $ = (id) => document.getElementById(id), esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const PI_LABELS = { confirm_pass: 'Pi 复核（确认通过）', override_pass: 'Pi 复核改判通过', confirm_fail: 'Pi 复核确认失败', confirm_inconclusive: 'Pi 复核无法判定' };
  const state = { theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light', showSuperseded: false, stageRoundByIdx: {}, stageIndex: M.initial_stage_index || (ACTIVE_STAGES[0]?.index ?? STAGES[0]?.index ?? 1), drawerTab: 'assertions', canvasMode: 'assert', activeAssertionId: M.initial_assertion_id || ALL_ASSERTIONS[0]?.id || null, activeActionId: ALL_ACTIONS[0]?.id || null, activeVideoSourceId: VIDEO_SOURCES[0]?.id || 'primary', currentMs: 0 };
  const videoEl = $('run-video') || document.createElement('video'), videoBlobCache = new Map();
  let isScrubbing = false, lastLiveHudKey = null, currentRawVideoUrl = VIDEO_SOURCES[0]?.url || M.video_url || '';
  if (M.has_video && currentRawVideoUrl && videoEl.getAttribute('src') !== currentRawVideoUrl) videoEl.src = currentRawVideoUrl;
  const activeSrc = () => VIDEO_SOURCES.find((v) => v.id === state.activeVideoSourceId) || VIDEO_SOURCES[0] || null;
  const isVideoSeekableTo = (sec) => { const sk = videoEl.seekable; for (let i = 0; i < (sk?.length || 0); i++) if (sec >= sk.start(i) && sec <= sk.end(i) + 0.1) return true; return false; };
  async function upgradeVideoToBlob(url) { if (!url || videoBlobCache.has(url) || window.location.protocol === 'file:') return; const res = await fetch(url, { credentials: 'same-origin' }); if (res.ok) videoBlobCache.set(url, URL.createObjectURL(await res.blob())); }
  async function probeVideoSeekability(url) { if (!url || window.location.protocol === 'file:') return; try { const rangeResp = await fetch(url, { headers: { Range: 'bytes=0-1' }, credentials: 'same-origin' }); if (rangeResp.status === 206) return; await upgradeVideoToBlob(url); } catch {} }
  function seekVideo(ms) { state.currentMs = Math.max(0, ms || 0); if (!M.has_video || !videoEl.src) return; const cap = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : state.currentMs / 1000, sec = Math.min(state.currentMs / 1000, cap); if (isVideoSeekableTo(sec) || videoEl.readyState >= 1) videoEl.currentTime = sec; }
  function ensureVideoSource(id, ms) { if (!id) return; const t = VIDEO_SOURCES.find((v) => v.id === id); if (!t) return; state.activeVideoSourceId = t.id; currentRawVideoUrl = t.url || ''; if (videoEl.src !== currentRawVideoUrl) { videoEl.src = currentRawVideoUrl; videoEl.load(); } if (ms !== undefined) seekVideo(ms); }
  const buildAnnotationSvg = (act) => (act?.annotation?.x != null && act?.annotation?.y != null) ? `<svg class="anno-svg" viewBox="0 0 ${act.fw || 1470} ${act.fh || 882}"><circle cx="${act.annotation.x}" cy="${act.annotation.y}" r="14" fill="none" stroke="#e11d48" stroke-width="3"/></svg>` : '';
  const effView = (st) => { const rs = Array.isArray(st?.rounds) && st.rounds.length ? st.rounds : null, r = rs ? (rs.find((x) => x.id === state.stageRoundByIdx[st.index]) || rs[0]) : null; return { round: r, rounds: rs, assertions: r ? r.assertions : (st?.assertions || []), actions: r ? r.actions : (st?.actions || []), video_source_id: r ? r.video_source_id : st?.video_source_id }; };
  function syncLiveHud() { if (!isScrubbing && !videoEl.paused) { const ms = (videoEl.currentTime || 0) * 1000, cur = ALL_ACTIONS.find((a) => ms >= a.video_time_ms - 650 && ms <= a.video_time_ms + 220), k = cur ? cur.id : 'none'; if (k !== lastLiveHudKey) { lastLiveHudKey = k; const t = $('liveHudStageTag'); if (t && cur) t.textContent = `S${cur.stage_index}`; } requestAnimationFrame(syncLiveHud); } }
  function renderAll() {
    $('platformPill').textContent = M.platform_label || M.platform || ''; $('runTitle').textContent = M.title || '';
    const st = stageByIdx.get(state.stageIndex) || STAGES[0], v = effView(st), frameCls = M.is_mobile ? 'media-frame is-mobile' : 'media-frame';
    $('stageHeadlineTxt').textContent = st ? (st.goal || st.title) : '';
    const vis = (state.showSuperseded || !ACTIVE_STAGES.length) ? STAGES : ACTIVE_STAGES;
    $('stagePills').innerHTML = vis.map((s) => `<button type="button" class="stage-pill${s.index === state.stageIndex ? ' is-active' : ''}" data-sidx="${s.index}">S${s.index}</button>`).join('') + (SKIPPED_STAGES.length ? `<button type="button" id="toggleSupersededBtn">已重规划 (${SKIPPED_STAGES.length})</button>` : '');
    $('stagePills').querySelectorAll('.stage-pill').forEach((b) => b.addEventListener('click', () => { const idx = Number(b.dataset.sidx), ns = stageByIdx.get(idx); if (!ns) return; state.stageIndex = idx; const nv = effView(ns); if (nv.video_source_id) ensureVideoSource(nv.video_source_id, nv.assertions[0]?.video_time_ms ?? nv.actions[0]?.video_time_ms ?? ns.local_video_start_ms ?? 0); renderAll(); }));
    $('dockSources').classList.toggle('hidden', VIDEO_SOURCES.length <= 1);
    $('dockSources').innerHTML = VIDEO_SOURCES.map((s) => `<button type="button" class="dock-src${s.id === state.activeVideoSourceId ? ' is-active' : ''}" data-dock-src="${esc(s.id)}">${esc(s.label)}</button>`).join('');
    $('dockSources').querySelectorAll('[data-dock-src]').forEach((b) => b.addEventListener('click', () => { if (b.dataset.dockSrc === 'primary') for (const s of STAGES) if (Array.isArray(s.rounds) && Number(s.segment_index || 1) === 1) state.stageRoundByIdx[s.index] = 'initial'; ensureVideoSource(b.dataset.dockSrc, 0); renderAll(); }));
    $('pinsLayer').innerHTML = segSources.filter((s) => (s.timeline_offset_ms || 0) > 0).map((s) => `<div class="seg-boundary-mark" style="left:${Math.min(100, (s.timeline_offset_ms / DURATION) * 100)}%"></div>`).join('');
    const existingHost = $('canvasStage'), curAct = actionById.get(state.activeActionId) || v.actions[0], curAs = assertById.get(state.activeAssertionId) || v.assertions[0];
    if (state.canvasMode === 'video' && M.has_video) { if (!existingHost.contains(videoEl)) { existingHost.innerHTML = `<div class="${frameCls}"><span id="liveHudStageTag">S${state.stageIndex}</span></div>`; existingHost.querySelector('.media-frame')?.appendChild(videoEl); } }
    else { const u = (state.canvasMode === 'action' ? curAct?.post_frame : curAs?.frame) || curAs?.frame || curAct?.post_frame || ''; existingHost.innerHTML = u ? `<div class="${frameCls}"><img src="${esc(u)}" alt=""/>${state.canvasMode === 'action' ? buildAnnotationSvg(curAct) : ''}</div>` : `<div class="empty">${M.has_video ? '' : 'No recording.mp4 attached'}</div>`; }
    const rnds = v.rounds ? `<div class="round-tabs">${v.rounds.map((r) => `<button type="button" class="${r.id === v.round?.id ? 'is-active' : ''} round-btn" data-round-id="${esc(r.id)}">${esc(r.label)}</button>`).join('')}</div>` : '', piLbl = PI_LABELS[REPORT.pi_review?.verdict] || '';
    const cards = state.drawerTab === 'actions' ? v.actions.map((a) => `<div class="action-card${a.mode === 'S2' ? ' mode-s2' : ''}" data-actid="${esc(a.id)}">${esc(a.title)}</div>`).join('') : v.assertions.map((a) => `<div class="assert-card" data-aid="${esc(a.id)}"><strong>${esc(a.point)}</strong><div>${esc(a.evidence)}</div><div class="stage-rev-kp">${esc(piLbl)}</div></div>`).join('');
    $('drawerScroll').innerHTML = `${rnds}${cards}<button type="button" id="toggleBurstBtn" class="hidden">过程帧</button>`;
    $('drawerScroll').querySelectorAll('[data-round-id]').forEach((b) => b.addEventListener('click', () => { state.stageRoundByIdx[state.stageIndex] = b.dataset.roundId; renderAll(); }));
  }
  const scrub = (e) => { const rect = $('trackHit').getBoundingClientRect(), f = Math.max(0, Math.min(1, ((e.clientX || 0) - rect.left) / Math.max(1, rect.width))), src = activeSrc(); if (src?.is_retry) { seekVideo(f * Math.max(1000, src.duration_ms || DURATION)); return; } const g = f * DURATION, hit = segSources.find((s) => g >= (s.timeline_offset_ms || 0) && g <= (s.timeline_offset_ms || 0) + (s.duration_ms || 0)); if (hit) ensureVideoSource(hit.id, g - (hit.timeline_offset_ms || 0)); else seekVideo(g); };
  $('trackHit').addEventListener('pointerdown', (e) => { isScrubbing = true; scrub(e); }); $('trackHit').addEventListener('pointermove', (e) => { if (isScrubbing) scrub(e); }); $('trackHit').addEventListener('pointerup', () => { isScrubbing = false; });
  $('themeBtn').addEventListener('click', () => { state.theme = state.theme === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = state.theme; });
  renderAll(); if (M.has_video && currentRawVideoUrl) probeVideoSeekability(currentRawVideoUrl);
  if (M.has_strong_review && !REPORT.strong_review && !window.__STRONG_REVIEW__ && window.location.protocol !== 'file:') fetch('./strong-review.json', { credentials: 'same-origin' }).catch(() => {});
})();"""


def render_unified_html_document(
    data: dict[str, Any],
    run_path: Path,
    *,
    asset_prefix: str = ".",
    theme: ReportBrandTheme,
    rb: Any = None,
) -> str:
    """Inject report payload, forensics, ledger, and viewer CSS/JS into the standalone HTML shell."""
    from skydive_ext.engine.cross_stage_ledger import render_ledger_html

    forensics = "".join(f'<div data-forensics-stage="{int(s["index"])}">{b}</div>' for s in data["stages"] if (b := s.pop("_forensics_html", "")))
    vid_url = _safe_href(data["meta"]["video_url"])
    vid_slot = f'<div class="hidden"><video id="run-video" preload="metadata" playsinline muted src="{html.escape(vid_url, quote=True)}"></video></div>' if (data["meta"]["has_video"] and vid_url) else ""
    vcls, vtxt = format_report_verdict_pill(data["meta"])
    sr_json = _safe_embed_json(sr) if isinstance(sr := data.get("strong_review"), dict) and sr else ""
    sr_data_tag = f'<script id="anyscreendive-strong-review-data" type="application/json">{sr_json}</script>\n' if sr_json else ""
    sr_bootstrap = "window.__STRONG_REVIEW__ = JSON.parse(document.getElementById('anyscreendive-strong-review-data').textContent || 'null');\n" if sr_json else ""
    alt_links = ('<link rel="alternate" type="application/json" title="Pi Review" href="./pi-review.json" />' if (run_path / "pi-review.json").is_file() else "") + ('<link rel="alternate" type="application/json" title="Strong Review" href="./strong-review.json" />' if (run_path / "strong-review.json").is_file() else "")
    html_lang = str(data["meta"].get("defaultLang") or ("zh-CN" if has_cjk(str(data["meta"].get("goal") or data["meta"].get("title") or "")) else "en"))
    is_en = not html_lang.lower().startswith("zh")
    vtxt = str(data["meta"].get("verdictLabelEn") or vtxt) if is_en else vtxt
    vcss, vjs = _load_report_viewer_assets()
    vcss = f"{vcss}\n{re.sub(r'</style', r'<\\/style', theme.extra_css, flags=re.IGNORECASE)}" if theme.extra_css.strip() else vcss
    suffix, base_title = theme.report_title_suffix.strip(), str((data["meta"].get("titleEn") if is_en else data["meta"].get("title")) or data["meta"]["title"])
    page_title, default_theme = (f"{base_title} · {suffix}" if suffix else base_title), ("dark" if theme.default_theme == "dark" else "light")
    brand_badge = f'<span class="brand-badge">{html.escape(theme.brand_label.strip(), quote=True)}</span>' if theme.brand_label.strip() else ""
    tokens = {
        "__HTML_LANG__": html_lang, "__DEFAULT_THEME__": default_theme, "__BRAND_BADGE__": brand_badge,
        "__PAGE_TITLE__": html.escape(page_title, quote=True), "__OPTIONAL_ALT_LINKS__": alt_links, "__VIEWER_CSS__": vcss,
        "__PLATFORM__": html.escape(str(data["meta"]["platform"] or "unknown"), quote=True),
        "__OUTCOME__": html.escape(str(data["meta"].get("outcome") or "fail"), quote=True),
        "__VERDICT_CLS__": vcls, "__VERDICT_TEXT__": html.escape(vtxt, quote=True),
        "__LBL_DRAWER__": "Inspector" if is_en else "详情侧栏", "__LBL_META__": "Metadata" if is_en else "元信息",
        "__LBL_FILM__": "Keyframes" if is_en else "关键画面", "__LBL_TAB_AS__": "Assertions" if is_en else "断言核验",
        "__LBL_TAB_AC__": "AI Actions" if is_en else "AI 动作", "__VIDEO_PRELOAD_SLOT__": vid_slot,
        "__FORENSICS_HTML__": forensics, "__LEDGER_HTML__": render_ledger_html(data["meta"].get("cross_stage_ledger") or [], asset_prefix=asset_prefix),
        "__REPORT_JSON__": _safe_embed_json(data), "__STRONG_REVIEW_DATA__": sr_data_tag, "__STRONG_REVIEW_BOOTSTRAP__": sr_bootstrap, "__VIEWER_JS__": vjs,
    }
    doc = re.sub(r"__[A-Z0-9_]+__", lambda m: tokens.get(m.group(0), m.group(0)), _SHELL_HTML)
    if rb is not None and rb.transform_report_html is not None:
        doc = rb.transform_report_html(doc, data, run_path)
    return doc
