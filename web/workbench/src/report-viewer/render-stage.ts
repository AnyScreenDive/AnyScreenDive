import {
  actionAnnotationLabel, actionTitle, assertionEvidence, assertionPoint, filmLabel,
  metaFatalError, resolveRunTitle, stageStatusLabel, stageSummary, stageTitle, videoErrorMessage, videoSourceLabel,
} from "./i18n.ts";
import {
  $, ALL_ACTIONS, ASPECT, L, M, REPORT, STAGES, VIDEO_SOURCES, type Rec, actionById,
  activeVideoSource, assertById, btn, effectiveStageView, esc, fmtTime, hooks, on,
  onAll, reviewForAssertion, safe, setText, stageByIdx, state, toneOf,
} from "./store.ts";
import { pickVideoSource, retryVideo, seekVideoMs, videoEl } from "./video-sync.ts";

let lastLiveHudKey: string | null = null;

const BUDGET_EXHAUSTED_RE = /\bwall_budget_exceeded\b|\bBUDGET_EXHAUSTED\b|wall[_\s-]*budget\s*(?:exhausted|exceeded)/i;

function formatReportBudgetReason(raw: string): string {
  const text = raw.trim();
  if (!text || !BUDGET_EXHAUSTED_RE.test(text)) return text;
  if (/\bsplitter\b/i.test(text)) return L("Task planning time budget reached", "任务规划阶段耗时达到预算上限");
  if (/\breplan\b/i.test(text)) return L("Re-planning time budget reached", "重新规划阶段耗时达到预算上限");
  if (/\baudit\b/i.test(text)) return L("Verification time budget reached", "断言核验阶段耗时达到预算上限");
  if (/\b(?:fast\s+action|reflection)\b/i.test(text)) return L("Step reasoning time budget reached", "步骤推理耗时达到预算上限");
  return L("Execution time budget reached", "执行总耗时达到预算上限");
}

export function buildAnnotationSvg(action?: Rec | null, isThumb = false): string {
  const anno = action?.annotation;
  if (!action || !anno) return "";
  const [fw, fh] = [action.fw || M.fw || 1470, action.fh || M.fh || 882];
  const sc = Math.max(fw, fh) / 1470;
  const [sw, rO, rI] = [(isThumb ? 5 : 2.6) * sc, (isThumb ? 34 : 26) * sc, (isThumb ? 14 : 7) * sc];
  const label = actionAnnotationLabel(action);
  const baseHref = esc((window.location?.href || "").split("#")[0]);
  const circ = (cx: number, cy: number, r: number, fill: string, st: string, w: number, cls = "") =>
    `<circle${cls ? ` class="${cls}"` : ""} cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" stroke="${st}" stroke-width="${w}"/>`;
  const pill = (px: number, py: number, txt: string): string => {
    if (isThumb || !txt) return "";
    let w = 24 * sc;
    for (const ch of txt) w += (ch.charCodeAt(0) > 127 ? 16.1 : 9.1) * sc;
    const [h, pad] = [30 * sc, 28 * sc];
    const rx = px > fw * 0.62 || px + pad + w > fw - 12 * sc ? Math.max(10 * sc, px - pad - w) : px + pad;
    const ry = Math.max(10 * sc, Math.min(fh - h - 10 * sc, py - h / 2));
    return `<g><rect x="${rx}" y="${ry}" width="${w}" height="${h}" rx="${h / 2}" fill="rgba(28,28,30,.88)" stroke="rgba(255,255,255,.28)" stroke-width="${1.2 * sc}"/>`
      + `<text x="${rx + w / 2}" y="${ry + h * 0.68}" text-anchor="middle" fill="#fff" font-size="${15 * sc}" font-weight="600">${esc(txt)}</text></g>`;
  };
  const arrow = (id: string, x1: number, y1: number, x2: number, y2: number, px: number, py: number): string =>
    `<defs><marker id="${id}" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 1L10 5L0 9z" fill="#0071e3"/></marker></defs>`
    + `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#fff" stroke-width="${sw * 2.9}" stroke-linecap="round"/>`
    + `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#0071e3" stroke-width="${sw * 1.65}" stroke-linecap="round" marker-end="url(${baseHref}#${id})"/>`
    + circ(x1, y1, rI * 1.4, "#0071e3", "#fff", 2 * sc) + pill(px, py, label);

  let body = "";
  if ((anno.kind === "click" || anno.kind === "hover") && anno.x != null && anno.y != null) {
    const [x, y, isHov, arm] = [Number(anno.x), Number(anno.y), anno.kind === "hover", (isThumb ? 44 : 36) * sc];
    const c = isHov ? "#0071e3" : "#e11d48";
    body = (isThumb ? "" : circ(x, y, rO * 1.3, "none", c, 2.2 * sc, "anno-pulse"))
      + circ(x, y, rO, isHov ? "rgba(0,113,227,.16)" : "rgba(225,29,72,.16)", "#fff", sw * 1.7)
      + circ(x, y, rO, "none", c, sw)
      + `<path d="M${x - arm} ${y}H${x - rI * 1.4}M${x + rI * 1.4} ${y}H${x + arm}M${x} ${y - arm}V${y - rI * 1.4}M${x} ${y + rI * 1.4}V${y + arm}" stroke="${c}" stroke-width="${sw}" stroke-linecap="round"/>`
      + circ(x, y, rI, c, "#fff", 1.6 * sc) + pill(x, y, label);
  } else if (anno.kind === "scroll" && anno.x != null && anno.y != null) {
    const [x1, y1, dx, dy] = [Number(anno.x), Number(anno.y), Number(anno.dx || 0), Number(anno.dy || 0)];
    const len = Math.hypot(dx, dy) || 1;
    const d = Math.min(240 * sc, Math.max(110 * sc, len * 0.45));
    const [x2, y2] = [Math.max(20, Math.min(fw - 20, x1 + (dx / len) * d)), Math.max(20, Math.min(fh - 20, y1 + (dy / len) * d))];
    body = arrow(isThumb ? `arT${action.id}` : `ar${action.id}${Math.round(x1)}`, x1, y1, x2, y2, (x1 + x2) / 2, Math.max(40 * sc, (y1 + y2) / 2 - 28 * sc));
  } else if (anno.kind === "swipe" && anno.x1 != null) {
    body = arrow(isThumb ? `swT${action.id}` : `sw${action.id}`, anno.x1, anno.y1, anno.x2, anno.y2, (anno.x1 + anno.x2) / 2, (anno.y1 + anno.y2) / 2);
  } else if (anno.kind === "type") {
    body = pill(anno.x != null ? Number(anno.x) : fw * 0.5, anno.y != null ? Number(anno.y) : fh * 0.35, label);
  } else if (!isThumb && label) {
    body = pill(fw * 0.5 - 120 * sc, fh * 0.14, label);
  }
  return body ? `<svg class="anno-layer" viewBox="0 0 ${fw} ${fh}" preserveAspectRatio="xMidYMid meet">${body}</svg>` : "";
}

export function smartWipeForAction(act?: Rec | null): number {
  const a = act?.annotation;
  if ((a?.kind === "click" || a?.kind === "hover") && a.x != null) {
    const xp = (Number(a.x) / (act?.fw || M.fw || 1)) * 100;
    return xp > 56 ? Math.min(93, Math.max(60, xp + 4)) : xp < 36 ? Math.max(38, xp + 14) : 52;
  }
  return 52;
}

export function currentAssertionFrameInfo(): { url: string; label: string; ok: boolean } {
  const st = stageByIdx.get(state.stageIndex);
  const v = effectiveStageView(st);
  const a = (state.activeAssertionId ? assertById.get(state.activeAssertionId) : null) || v.assertions[0] || null;
  if (state.filmOverride) return { url: state.filmOverride.url, label: state.filmOverride.label || assertionPoint(a) || stageTitle(st), ok: a ? a.ok : (st?.ok ?? true) };
  const ev = a?.evidence_frames || [];
  const chosen = ev.find((x: Rec) => x?.is_primary) || ev[0];
  if (chosen?.url || a?.frame) return { url: chosen?.url || a.frame, label: assertionPoint(a), ok: a.ok };
  const [lf, la] = [v.filmstrip[v.filmstrip.length - 1], v.actions[v.actions.length - 1]];
  return lf ? { url: lf.url || "", label: filmLabel(lf) || stageTitle(st), ok: st?.ok ?? true }
    : la ? { url: la.post_frame || la.pre_frame || "", label: actionTitle(la) || stageTitle(st), ok: st?.ok ?? true }
    : { url: "", label: "", ok: true };
}

export function renderContextBar(): void {
  const bar = $("contextBar");
  if (!bar) return;
  const setBar = (cls: string, icon: string, tagId: string, tagTxt: string, body: string, acts: string) => {
    bar.className = `context-bar ${cls}`;
    bar.innerHTML = `<div class="row f1"><div class="col ac"><span class="ico ${cls}">${icon}</span><span class="muted xs tnum"${tagId ? ` id="${tagId}"` : ""}>${tagTxt}</span></div>${body}</div><div class="row">${acts}</div>`;
  };
  if (state.canvasMode === "assert") {
    const st = stageByIdx.get(state.stageIndex);
    const a = (state.activeAssertionId ? assertById.get(state.activeAssertionId) : null) || st?.assertions?.[0];
    if (!a) {
      const detailTxt = stageSummary(st) || metaFatalError(M);
      const statusFallback = stageStatusLabel(st);
      const hasProblem = Boolean(st && (!st.ok && !st.skipped)) || Boolean(metaFatalError(M));
      if (hasProblem) {
        const tone = st?.inconclusive ? "is-inconclusive" : "is-fail";
        const glyph = st?.inconclusive ? "?" : "✕";
        const lbl = st ? L(`Stage ${st.index}`, `阶段 ${st.index}`) : L("Run", "运行");
        const reason = formatReportBudgetReason(detailTxt) || L("Interrupted before assertions completed.", "任务在断言完成前已中断。");
        const statusText = formatReportBudgetReason(statusFallback) || L("Interrupted", "执行中断");
        setBar(
          tone,
          glyph,
          "",
          lbl,
          `<div class="ctx-kv"><span class="k ${tone}">${esc(statusText)}:</span><span class="clamp2 ${st?.inconclusive ? "warn" : "err"}" title="${esc(reason)}">${esc(reason)}</span></div>`,
          effectiveStageView(st).actions.length ? btn("top-btn press", L("Actions", "查看动作"), 'id="ctxJumpActionsTab"') : "",
        );
        on("ctxJumpActionsTab", () => {
          state.drawerTab = "actions";
          hooks.syncAll();
        });
        return;
      }
      bar.className = "context-bar";
      bar.innerHTML = `<span class="muted trunc">${esc(L("No assertions recorded for this stage", "当前阶段暂无断言记录"))}</span>`;
      return;
    }
    const kpr = reviewForAssertion(a);
    const [diff, inc] = [kpr?.agrees === false, !a.ok && !!a.inconclusive];
    const [cls, glyph] = toneOf(a.ok, inc, diff);
    const pt = assertionPoint(a);
    const baseEv = formatReportBudgetReason(assertionEvidence(a));
    const ev = state.filmOverride?.label ? `[${state.filmOverride.label}] ${baseEv}` : baseEv;
    const obs = a.observed && a.observed !== a.evidence && a.observed !== baseEv ? `<span class="k">${L("Observed:", "所见：")}</span><span class="clamp2 muted" title="${esc(a.observed)}">${esc(a.observed)}</span>` : "";
    const diffRow = diff && kpr ? `<span class="k is-diff">${L("Final review:", "终审分歧：")}</span><span class="clamp2 warn">→ ${kpr.reviewedPassed ? L("Pass", "通过") : L("Fail", "未通过")}: ${esc(kpr.reason || "")}${kpr.observed ? L(` (Observed: ${esc(kpr.observed)})`, `（终审所见：${esc(kpr.observed)}）`) : ""}</span>` : "";
    const kv = `<div class="ctx-kv"><span class="k">${L("Expected:", "预期：")}</span><span class="clamp2 b" title="${esc(pt)}">${esc(pt)}</span><span class="k ${cls}">${a.ok ? L("Evidence:", "核验依据：") : inc ? L("Why inconclusive:", "无法判定原因：") : L("Failure:", "失败原因：")}</span><span class="clamp2 ${a.ok ? "muted" : inc ? "warn" : "err"}" title="${esc(ev)}">${esc(ev)}</span>${obs}${diffRow}</div>`;
    setBar(cls, glyph, "", L(`Stage ${a.stage_index}`, `阶段 ${a.stage_index}`), kv, `${a.linked_action_id ? btn("top-btn press", L("⊕ Action", "⊕ 落点"), 'id="ctxJumpAction"') : ""}${btn("top-btn press", L("⤢ Zoom", "⤢ 放大"), 'id="ctxZoom"')}`);
    on("ctxJumpAction", () => hooks.selectAction(a.linked_action_id, "action"));
    on("ctxZoom", () => hooks.openLightbox());
    return;
  }
  if (state.canvasMode === "action" || state.canvasMode === "compare") {
    const act = (state.activeActionId ? actionById.get(state.activeActionId) : null) || ALL_ACTIONS[0];
    if (!act) {
      bar.className = "context-bar";
      bar.innerHTML = `<span class="muted">${L("No actions recorded", "暂无操作记录")}</span>`;
      return;
    }
    const cmp = state.canvasMode === "compare"
      ? `<div class="seg">${btn(state.compareStyle === "curtain" ? "is-active" : "", L("Curtain", "拉帘"), 'data-cmp="curtain"')}${btn(state.compareStyle === "split" ? "is-active" : "", L("Split", "并排"), 'data-cmp="split"')}</div><i class="vdiv"></i>`
      : btn("top-btn press", L("⇆ Compare", "⇆ 对比"), 'id="ctxToCompare"');
    const det = `${act.dom_hit ? L("DOM hit · ", "命中元素 · ") : ""}${Math.round(act.elapsed_ms)}ms · ${fmtTime(act.video_time_ms)}${act.pre_is_fallback ? L(" (current frame fallback)", "（无前序帧，使用当帧）") : L(" (before action)", "（操作前落点）")}`;
    setBar("", "⊕", "", L(`Stage ${act.stage_index}`, `阶段 ${act.stage_index}`), `<span class="b trunc">#${act.step_index} ${esc(actionTitle(act))}</span><span class="muted xs">·</span><span class="muted trunc tnum f1">${det}</span>`, `${cmp}${btn("top-btn press", L("⤢ Zoom", "⤢ 放大"), 'id="ctxZoom"')}`);
    onAll(bar, "[data-cmp]", (b) => {
      state.compareStyle = b.dataset.cmp || "curtain";
      renderContextBar();
      renderCanvas();
    });
    on("ctxToCompare", () => {
      state.wipePct = smartWipeForAction(act);
      state.canvasMode = "compare";
      hooks.syncAll();
    });
    on("ctxZoom", () => hooks.openLightbox());
    return;
  }
  const st = stageByIdx.get(state.stageIndex);
  const vidSeg = VIDEO_SOURCES.length > 1
    ? `<div class="seg">${VIDEO_SOURCES.map((vs) => btn(vs.id === state.activeVideoSourceId ? "is-active" : "", esc(videoSourceLabel(vs)), `data-vid-src="${esc(vs.id)}"`)).join("")}</div><i class="vdiv"></i>`
    : "";
  const errMsg = state.videoError ? videoErrorMessage(state.videoError) : null;
  const hint = errMsg
    ? errMsg.title
    : M.has_video
      ? L("Play or scrub the timeline to sync action overlays and assertions", "播放或拖动下方章节进度条，实时联动落点标注与断言")
      : L("No recording attached; inspect keyframes or action overlays instead", "本次运行未附带录屏文件，请使用断言帧或落点标注查看");
  setBar(errMsg ? "is-fail" : "", errMsg ? "!" : "▶", "liveHudStageTag", st ? L(`Stage ${st.index}`, `阶段 ${st.index}`) : L("Replay", "回放"), `<span class="b trunc" id="liveHudTitle">${esc(st ? stageTitle(st) : resolveRunTitle())}</span><span class="muted xs">·</span><span class="muted trunc f1" id="liveHudDetail">${esc(hint)}</span>`, `${vidSeg}${btn(`top-btn press ${state.liveHud ? "is-active" : ""}`, L("⊕ Live overlay", "⊕ 实时标注"), 'id="liveHudBtn"')}`);
  onAll(bar, "[data-vid-src]", (b) => pickVideoSource(b.dataset.vidSrc, false));
  on("liveHudBtn", () => {
    state.liveHud = !state.liveHud;
    lastLiveHudKey = null;
    renderContextBar();
    updateLiveVideoHud();
  });
}

export function renderCanvas(): void {
  const stageEl = $("canvasStage");
  if (!stageEl) return;
  stageEl.style.setProperty("--aspect", String(ASPECT));
  const wrap = (inner: string, id = "") =>
    `<div class="media-frame ${M.is_mobile ? "is-mobile" : "is-web"}"><div class="media-inner"${id ? ` id="${id}"` : ""}>${inner}</div></div>`;
  if (state.canvasMode === "assert" || state.canvasMode === "action") {
    const isAct = state.canvasMode === "action";
    const act = isAct ? (state.activeActionId ? actionById.get(state.activeActionId) : null) || ALL_ACTIONS[0] : null;
    const info = isAct ? { url: act?.pre_frame || "", label: actionTitle(act) } : currentAssertionFrameInfo();
    const img = info.url ? `<img src="${esc(info.url)}" class="zoomable" alt="${esc(info.label)}" id="mainImg"/>` : `<div class="media-empty">${isAct ? L("No action frame", "无操作帧图像") : L("No keyframe image", "无关键帧图像")}</div>`;
    stageEl.innerHTML = wrap(img + (isAct ? buildAnnotationSvg(act) : ""));
    on("mainImg", () => hooks.openLightbox());
    return;
  }
  if (state.canvasMode === "compare") {
    const act = (state.activeActionId ? actionById.get(state.activeActionId) : null) || ALL_ACTIONS[0];
    if (!act) {
      stageEl.innerHTML = wrap(`<div class="media-empty">${L("No action frames to compare", "暂无操作帧对比")}</div>`);
      return;
    }
    const [pre, post] = [esc(act.pre_frame || act.post_frame || ""), esc(act.post_frame || act.pre_frame || "")];
    if (state.compareStyle === "curtain") {
      stageEl.innerHTML = wrap(
        `<div class="curtain-shell" id="curtainShell" style="--wipe:${state.wipePct}%"><img src="${post}" alt="${L("After action", "操作后")}"/><div class="curtain-before"><img src="${pre}" alt="${L("Before action", "操作前")}"/>${buildAnnotationSvg(act)}</div><div class="curtain-handle"><div class="curtain-knob">⇆</div></div><span class="curtain-tag left">${L("Before · Target", "操作前 · 落点")}</span><span class="curtain-tag right">${L("After · Result", "操作后 · 结果")}</span></div>`,
      );
      const sh = $("curtainShell");
      if (sh) {
        let activePointerId: number | null = null;
        const setX = (cx: number) => {
          const r = sh.getBoundingClientRect();
          state.wipePct = Math.max(4, Math.min(96, ((cx - r.left) / Math.max(1, r.width)) * 100));
          sh.style.setProperty("--wipe", `${state.wipePct}%`);
        };
        const stop = (e: PointerEvent) => {
          if (activePointerId !== e.pointerId) return;
          activePointerId = null;
          safe(() => {
            if (sh.hasPointerCapture?.(e.pointerId)) sh.releasePointerCapture(e.pointerId);
          });
        };
        sh.addEventListener("pointerdown", (e) => {
          if (e.pointerType === "mouse" && e.button !== 0) return;
          activePointerId = e.pointerId;
          safe(() => sh.setPointerCapture?.(e.pointerId));
          setX(e.clientX);
        });
        sh.addEventListener("pointermove", (e) => {
          if (activePointerId === e.pointerId) setX(e.clientX);
        });
        sh.addEventListener("pointerup", stop);
        sh.addEventListener("pointercancel", stop);
      }
      return;
    }
    const card = (h: string, src: string, id: string, svg = "") =>
      `<div class="col ac g6"><div class="muted b xs">${h}</div><div class="compare-body"><div class="compare-box ${M.is_mobile ? "is-mobile" : ""}"><img src="${src}" alt="${esc(h)}" id="${id}"/>${svg}</div></div></div>`;
    stageEl.innerHTML = `<div class="compare-split">${card(L("Before · Target", "操作前 · 落点标注"), pre, "cmpPreImg", buildAnnotationSvg(act))}${card(L("After · Result", "操作后 · 执行结果"), post, "cmpPostImg")}</div>`;
    on("cmpPreImg", () => hooks.openLightbox("primary"));
    on("cmpPostImg", () => hooks.openLightbox("post"));
    return;
  }
  if (M.has_video && state.videoError) {
    const err = videoErrorMessage(state.videoError);
    stageEl.innerHTML = wrap(
      `<div class="video-error-card" role="alert">`
      + `<span class="video-error-icon" aria-hidden="true">!</span>`
      + `<div class="b">${esc(err.title)}</div>`
      + `<div class="xs muted">${esc(err.detail)}</div>`
      + `<div class="row wrap video-error-actions">`
      + btn("nav-pill press is-active", L("Retry", "重试"), 'id="videoRetryBtn"')
      + btn("nav-pill press", L("View assertions", "查看断言帧"), 'id="videoFallbackAssertBtn"')
      + `</div></div>`,
      "videoErrorHost",
    );
    on("videoRetryBtn", () => retryVideo());
    on("videoFallbackAssertBtn", () => {
      state.canvasMode = "assert";
      hooks.syncAll();
    });
    return;
  }
  if (M.has_video && $("videoHost")?.contains(videoEl)) {
    lastLiveHudKey = null;
    updateLiveVideoHud();
    return;
  }
  stageEl.innerHTML = wrap(M.has_video ? '<div id="liveVideoAnno" class="anno-layer"></div>' : `<div class="media-empty">${L("Recording unavailable or not attached (recording.mp4)", "录屏不可用或本次运行未附带录屏文件（recording.mp4）")}</div>`, "videoHost");
  if (M.has_video) {
    $("videoHost")?.insertBefore(videoEl, $("videoHost")!.firstChild);
    lastLiveHudKey = null;
    updateLiveVideoHud();
  }
}

export function updateLiveVideoHud(): void {
  if (state.canvasMode !== "video" || !M.has_video || state.videoError) return;
  const layer = $("liveVideoAnno");
  if (!layer) return;
  const [ms, src, sid] = [state.currentMs, activeVideoSource(), state.activeVideoSourceId || "primary"];
  const pool = src?.is_segment || sid === "primary"
    ? ALL_ACTIONS.filter((a) => (a.video_source_id ?? "primary") === sid)
    : (REPORT.round_actions || []).filter((a: Rec) => a?.video_source_id === sid);
  let match: Rec | null = null;
  let best = Number.POSITIVE_INFINITY;
  if (state.liveHud) {
    for (const a of pool) {
      if (a.video_time_ms == null || ms < a.video_time_ms - 650 || ms > a.video_time_ms + 220) continue;
      const d = Math.abs(ms - a.video_time_ms);
      if (!match || d < best - 1 || (Math.abs(d - best) <= 1 && a.video_time_ms >= ms && match.video_time_ms < ms)) {
        match = a;
        best = d;
      }
    }
  }
  const key = match ? String(match.id) : "";
  if (key !== lastLiveHudKey) {
    lastLiveHudKey = key;
    layer.innerHTML = match ? buildAnnotationSvg(match) : "";
  }
  const gMs = src?.is_segment ? (src.timeline_offset_ms || 0) + ms : ms;
  const tStage = state.activeVideoSourceId && state.activeVideoSourceId !== "primary" && !src?.is_segment
    ? stageByIdx.get(Number(src?.stage_indices?.[0] || state.stageIndex)) || stageByIdx.get(state.stageIndex)
    : STAGES.find((s) => gMs >= s.video_start_ms && gMs <= s.video_end_ms) || stageByIdx.get(state.stageIndex);
  if (state.playing && tStage && tStage.index !== state.stageIndex) {
    state.stageIndex = tStage.index;
    document.querySelectorAll<HTMLElement>("#stagePills .stage-pill").forEach((p) => p.classList.toggle("is-active", Number(p.dataset.sidx) === state.stageIndex));
    document.querySelectorAll<HTMLElement>("#trackHit .chapter-seg, #chapterLabels .chapter-lbl").forEach((el) => el.classList.toggle("is-active", Number(el.dataset.stage) === state.stageIndex));
  }
  if (match) {
    setText("liveHudStageTag", L(`Stage ${match.stage_index}`, `阶段 ${match.stage_index}`));
    setText("liveHudTitle", L(`Stage ${match.stage_index} · ${actionTitle(match)}`, `阶段 ${match.stage_index} · ${actionTitle(match)}`));
    setText("liveHudDetail", `${fmtTime(match.timeline_ms ?? match.video_time_ms)} · ${L("Synced", "实时同步")}`);
  } else if (tStage) {
    setText("liveHudStageTag", L(`Stage ${tStage.index}`, `阶段 ${tStage.index}`));
    setText("liveHudTitle", stageTitle(tStage));
    setText("liveHudDetail", `${fmtTime(gMs)} · ${L("Synced", "实时同步")}`);
  }
}

export function renderFilmstrip(): void {
  const [wrap, sc, st] = [$("filmstripWrap"), $("filmstripScroll"), stageByIdx.get(state.stageIndex)];
  const strip = effectiveStageView(st).filmstrip;
  if (!wrap || !sc || state.canvasMode !== "assert" || !st || !strip.length) {
    wrap?.classList.add("hidden");
    return;
  }
  const activeA = state.activeAssertionId ? assertById.get(state.activeAssertionId) : null;
  const evSet = new Set((activeA?.evidence_frames || []).map((e: Rec) => e.rel));
  const keyFrames = strip.filter((f) => evSet.has(f.rel) || !f.is_burst);
  const hiddenCnt = strip.length - keyFrames.length;
  const shown = state.showBurstFrames || !keyFrames.length ? strip : keyFrames;
  if (shown.length <= 1 && !hiddenCnt) {
    wrap.classList.add("hidden");
    return;
  }
  wrap.classList.remove("hidden");
  setText("filmstripCount", state.showBurstFrames ? L(`${strip.length} total`, `全部 ${strip.length} 帧`) : L(`${shown.length} shown`, `${shown.length} 帧`));
  const curUrl = currentAssertionFrameInfo().url;
  const cls = M.is_mobile ? "is-mobile" : "is-web";
  sc.innerHTML = shown.map((f, i) => {
    const [isEv, act, lbl] = [evSet.has(f.rel), f.url === curUrl, filmLabel(f)];
    const body = `<img src="${esc(f.url)}" alt="${esc(lbl)}" loading="lazy"/>${isEv ? '<span class="film-dot"></span>' : ""}<span class="film-idx">${i + 1}</span>`;
    return btn(`film-thumb ${cls} ${isEv ? "is-evidence" : ""} ${act ? "is-active" : ""} ${act && activeA && !activeA.ok ? "is-fail-ctx" : ""}`, body, `data-film-url="${esc(f.url)}" data-film-label="${esc(lbl)}" data-film-ms="${f.video_time_ms ?? ""}" title="${esc(lbl)}"`);
  }).join("") + (hiddenCnt ? btn("nav-pill press", state.showBurstFrames ? L("Hide burst", "收起连拍") : L(`+${hiddenCnt} frames`, `+${hiddenCnt} 过程帧`), 'id="toggleBurstBtn"') : "");
  sc.querySelectorAll<HTMLImageElement>("img").forEach((img) => {
    img.addEventListener("error", () => {
      img.style.visibility = "hidden";
    }, { once: true });
  });
  onAll(sc, ".film-thumb", (b) => {
    state.filmOverride = b.dataset.filmUrl ? { url: b.dataset.filmUrl, label: b.dataset.filmLabel || "" } : null;
    if (b.dataset.filmMs) seekVideoMs(Number(b.dataset.filmMs));
    renderCanvas();
    renderContextBar();
    renderFilmstrip();
  });
  on("toggleBurstBtn", () => {
    state.showBurstFrames = !state.showBurstFrames;
    renderFilmstrip();
  });
}
