import { buildAnnotationSvg } from "./render-stage.ts";
import {
  $, ACTIVE_STAGES, ALL_ASSERTIONS, DURATION, FAILED_ASSERTIONS, L, M, REPORT, SKIPPED_STAGES,
  STAGES, VIDEO_SOURCES, type Rec, activeDurationMs, activeRoundForStage, activeVideoSource,
  btn, effectiveStageView, esc, fmtTime, hooks, isEn, on, onAll, pct, placeAbove, relUrl,
  reviewForAssertion, reviewForStage, safe, setHtml, setText, stageByIdx, state, toneOf, visibleStages,
} from "./store.ts";
import { ensureVideoSource, pickVideoSource, playheadPct, seekVideoMs, setScrubbing, updatePlayheadUI, videoEl } from "./video-sync.ts";

let clusterOpenId: string | null = null;
const STATUS_ZH: Record<string, string> = {
  pass: "通过", fail: "失败", impossible: "无法判定", inconclusive: "无法判定",
  skipped: "已重规划", timeout: "超时", max_steps: "达步数上限", error: "异常",
};
const STATUS_EN: Record<string, string> = {
  pass: "Pass", fail: "Fail", impossible: "Inconclusive", inconclusive: "Inconclusive",
  skipped: "Replanned", timeout: "Timeout", max_steps: "Max steps", error: "Error",
};
const STATUS_EN_FROM_ZH: Record<string, string> = {
  通过: "Pass", 失败: "Fail", 无法判定: "Inconclusive", 已重规划: "Replanned",
  超时: "Timeout", 达步数上限: "Max steps", 异常: "Error",
  补跑通过: "Retry passed", 复核确认通过: "Confirmed pass", 复核通过: "Reviewed pass",
  补跑未通过: "Retry failed", 复核确认失败: "Confirmed fail",
};
const STATUS_LABEL = (key: string) => (isEn() ? STATUS_EN[key] : STATUS_ZH[key]) ?? key;
const stageStatusLabel = (st: Rec): string => {
  const raw = String(st?.status_label || "").trim();
  if (isEn()) return STATUS_EN_FROM_ZH[raw] ?? STATUS_EN[String(st?.status || "")] ?? (raw || STATUS_LABEL(String(st?.status || "")));
  return raw || STATUS_LABEL(String(st?.status || ""));
};
const bannerHtml = (cls: string, tag: string, txt: string, title = txt, meta = "", jump = "") =>
  `<div class="slim-banner ${cls}"><span class="pill b">${tag}</span><span class="trunc f1" title="${esc(title)}">${esc(txt)}</span>${meta}${jump}</div>`;

export function renderLedger(): void {
  const slot = $("ledgerSlot");
  const rows = (M.cross_stage_ledger || []).filter((e: Rec) => e?.key && e.value != null && e.value !== "");
  if (!slot || !rows.length) return;
  const trs = rows.map((e: Rec) => {
    const fp = String(e.framePath ?? e.frame_path ?? "").trim();
    const cell = fp ? `<a href="${esc(relUrl(fp))}" target="_blank" rel="noopener">${esc(fp)}</a>` : "—";
    return `<tr><td class="tnum">S${String(Number(e.stageIndex ?? e.stage_index ?? 0)).padStart(2, "0")}</td><td class="ledger-key">${esc(e.key)}</td><td class="tnum ledger-val">${esc(e.value)}</td><td>${e.source === "tool" ? L("Tool output", "工具输出") : L("Vision", "模型视觉")}</td><td>${cell}</td></tr>`;
  }).join("");
  slot.innerHTML = `<details class="forensics-box ledger-panel"><summary>${L(`Cross-stage ledger (${rows.length})`, `跨页账本核对（${rows.length} 条记录）`)}</summary><div class="ledger-scroll"><table class="ledger-table"><thead><tr><th>${L("Stage", "阶段")}</th><th>${L("Key", "字段")}</th><th>${L("Value", "记录值")}</th><th>${L("Source", "来源")}</th><th>${L("Frame", "参考帧")}</th></tr></thead><tbody>${trs}</tbody></table></div></details>`;
}

export function renderBanners(): void {
  setHtml("fatalBannerSlot", M.fatal_error ? bannerHtml("is-fatal", L("Interrupted", "执行中断"), M.fatal_error) : "");
  const pr: Rec | null = REPORT.pi_review || null;
  let spec: [string, string, string, string, string, number | null, string] | null = null;
  if (pr?.verdict && !(M.ok && pr.verdict === "confirm_pass")) {
    const map: Record<string, [string, string]> = {
      confirm_pass: ["is-confirmed", L("Confirmed pass", "确认通过")],
      retry_passed: [pr.overall_passed === false ? "is-discrepant" : "is-confirmed", L("Retry passed (merged)", "补跑通过（已合并）")],
      override_pass: [pr.overall_passed === false ? "is-discrepant" : "is-confirmed", L("Override pass", "复核改判通过")],
      confirm_fail: ["is-fatal", L("Confirmed fail", "复核确认失败")],
      confirm_inconclusive: ["is-discrepant", L("Confirmed inconclusive", "复核无法判定")],
      retry_failed: ["is-fatal", L("Retry failed", "补跑仍未通过")],
    };
    const [cls, lbl] = map[pr.verdict] || ["is-discrepant", String(pr.verdict)];
    const first = (pr.stages || []).find((x: Rec) => {
      const s = stageByIdx.get(Number(x?.stage_index));
      return s && !s.skipped;
    });
    const [sum, rc] = [String(pr.summary || "").trim(), String(pr.root_cause || "").trim()];
    const txt = sum || (rc ? L(`Root cause: ${rc}`, `根因：${rc}`) : "");
    spec = [cls, `${L("Review", "复核结论")} · ${esc(lbl)}`, txt, rc ? L(`${sum}\nRoot cause: ${rc}`, `${sum}\n根因：${rc}`) : txt, "", first ? Number(first.stage_index) : null, L("Jump to stage", "定位阶段")];
  } else if (state.strongReview?.status && state.strongReview.status !== "reviewing") {
    const sr = state.strongReview;
    const cls = sr.status === "confirmed" ? "is-confirmed" : sr.status === "discrepant" ? "is-discrepant" : "is-fatal";
    const lbl = sr.status === "confirmed" ? L("Consistent", "终审一致") : sr.status === "discrepant" ? L("Discrepant", "终审存在分歧") : L("Error", "终审异常");
    const diff = (sr.items || []).find((it: Rec) => it?.agrees === false);
    const bits = [...(sr.model ? [esc(sr.model)] : []), ...(typeof sr.elapsedSec === "number" ? [`${sr.elapsedSec.toFixed(1)}s`] : [])];
    spec = [cls, `${L("Independent review", "强模型独立复核")} · ${lbl}`, sr.summary || "", sr.summary || "", bits.length ? `<span class="muted xs tnum">${bits.join(" · ")}</span>` : "", diff ? Number(diff.stageIndex) : null, L("Jump to diff", "定位分歧阶段")];
  }
  if (!spec) {
    setHtml("strongReviewSlot", "");
    return;
  }
  const [cls, tag, txt, title, meta, jumpIdx, jumpLbl] = spec;
  setHtml("strongReviewSlot", bannerHtml(cls, tag, txt, title, meta, jumpIdx != null ? btn("nav-pill press", `${jumpLbl} ${jumpIdx}`, 'id="revJumpBtn"') : ""));
  if (jumpIdx != null) on("revJumpBtn", () => hooks.syncStageSelection(jumpIdx));
}

function resolveRunTitle(): string {
  const candidates = [M.title, M.goal, M.prompt, M.case_name];
  for (const c of candidates) {
    const t = String(c ?? "").trim();
    if (t && t.toLowerCase() !== "adhoc") return t;
  }
  const firstStage = ACTIVE_STAGES[0] ?? STAGES[0];
  const stageGoal = String(firstStage?.goal || firstStage?.title || "").replace(/\s+/g, " ").trim();
  if (stageGoal && !/^(?:阶段|Stage)\s+\d+$/i.test(stageGoal)) return stageGoal;
  const rid = String(M.run_id ?? "").trim();
  if (rid) {
    const m = rid.match(/^run-\d+-([0-9a-f]{6,})$/i);
    return m ? `run-…${m[1]}` : rid;
  }
  return L("Ad-hoc run", "即时任务");
}

function formatTopDuration(): string {
  const execMs = typeof M.wall_ms === "number" ? M.wall_ms : typeof M.wall_sec === "number" ? M.wall_sec * 1000 : 0;
  const totalMs = typeof M.total_wall_ms === "number"
    ? M.total_wall_ms
    : typeof M.total_wall_sec === "number"
      ? M.total_wall_sec * 1000
      : 0;
  if (totalMs > 0 && execMs > 0 && Math.abs(totalMs - execMs) >= 1000) {
    return L(`Total ${(totalMs / 1000).toFixed(1)}s · Exec ${(execMs / 1000).toFixed(1)}s`, `总 ${(totalMs / 1000).toFixed(1)}s · 执行 ${(execMs / 1000).toFixed(1)}s`);
  }
  const primary = totalMs > 0 ? totalMs : execMs;
  return `${(primary / 1000).toFixed(1)}s`;
}

export function renderTopbar(): void {
  setText("platformPill", M.platform_label || "");
  setText("runTitle", resolveRunTitle());
  const vp = $("verdictPill");
  if (vp) {
    const passLbl = M.retried_passed_count > 0
      ? L(`✓ All passed (${M.retried_passed_count} retried)`, `✓ 全部通过（含 ${M.retried_passed_count} 项补跑）`)
      : M.overridden_count > 0
        ? L("✓ All passed (Pi override)", "✓ 全部通过（含 Pi 复核改判）")
        : M.confirmed_pass_count > 0
          ? L("✓ All passed (Pi confirmed)", "✓ 全部通过（Pi 复核确认）")
          : L("✓ All passed", "✓ 全部通过");
    const [cls, txt] = M.outcome === "inconclusive"
      ? ["is-inconclusive", M.inconclusive_count > 0 ? L(`? Inconclusive (${M.inconclusive_count})`, `无法判定 (${M.inconclusive_count})`) : L("? Inconclusive", "无法判定")]
      : M.failed_assertions > 0 || !M.ok
        ? ["is-fail", M.failed_assertions > 0 ? L(`✕ Failed · ${M.failed_assertions}`, `✕ 未通过 · ${M.failed_assertions} 项失败`) : L("✕ Failed", "✕ 未通过")]
        : ["is-pass", passLbl];
    vp.className = `verdict-pill ${cls}`;
    vp.textContent = txt;
  }
  setText("topStats", [
    L(`${M.passed_assertions || 0}/${M.total_assertions || 0} assertions`, `${M.passed_assertions || 0}/${M.total_assertions || 0} 断言`),
    L(`${M.passed_stages || 0}/${M.total_stages || 0} stages`, `${M.passed_stages || 0}/${M.total_stages || 0} 阶段`),
    formatTopDuration(),
    ...(M.has_write_action ? [L("mutating", "含写操作")] : []),
    ...(M.segments?.length ? [L(`${M.segments.length + 1} segments`, `${M.segments.length + 1} 段合并`)] : []),
    ...(M.total_tokens > 0 ? [`${Number(M.total_tokens).toLocaleString()} tok`] : []),
  ].join(" · "));
  const fj = $("failJumper");
  if (fj) {
    fj.classList.toggle("hidden", !FAILED_ASSERTIONS.length);
    if (FAILED_ASSERTIONS.length) {
      const idx = Math.max(0, FAILED_ASSERTIONS.findIndex((a) => a.id === state.activeAssertionId));
      const onlyInc = FAILED_ASSERTIONS.every((a) => !!a.inconclusive);
      fj.classList.toggle("is-inconclusive", onlyInc);
      fj.textContent = `${onlyInc ? L("Next inconclusive", "下一处无法判定") : L("Next failure", "下一处失败")} (${idx + 1}/${FAILED_ASSERTIONS.length}) →`;
    }
  }
  setText("themeBtn", state.theme === "dark" ? "☀" : "☾");
  $("drawerToggleBtn")?.classList.toggle("is-active", state.drawerOpen);
}

export const hideClusterMenu = (): void => {
  clusterOpenId = null;
  $("clusterMenu")?.classList.add("hidden");
};

export function renderTimeline(): void {
  const dBar = $("dockSources");
  if (dBar) {
    dBar.classList.toggle("hidden", VIDEO_SOURCES.length <= 1);
    dBar.innerHTML = VIDEO_SOURCES.length <= 1 ? "" : VIDEO_SOURCES.map((vs) =>
      btn(`pill press ${vs.id === state.activeVideoSourceId ? "is-active" : ""}`, `<span>${esc(vs.label)}</span>${vs.duration_ms ? `<span class="xs muted tnum">${(vs.duration_ms / 1000).toFixed(1)}s</span>` : ""}`, `data-dock-src="${esc(vs.id)}"`),
    ).join("");
    onAll(dBar, "[data-dock-src]", (b) => pickVideoSource(b.dataset.dockSrc, true));
  }
  let [segHtml, lblHtml] = ["", ""];
  const visStages = visibleStages();
  const minVisStart = visStages.length ? Math.min(...visStages.map((s) => Number(s.video_start_ms || 0))) : 0;
  const setupEndMs = M.setup_band_end_ms > 0 ? M.setup_band_end_ms : minVisStart > 1500 ? minVisStart : 0;
  if (setupEndMs > 0) {
    const w = pct(setupEndMs);
    segHtml += `<div class="chapter-seg is-setup" style="left:0%;width:${w}%" title="${L(`Setup (${(setupEndMs / 1000).toFixed(1)}s)`, `环境准备 (${(setupEndMs / 1000).toFixed(1)}s)`)}"></div>`;
    if (w >= 4.5) lblHtml += `<span class="chapter-lbl" style="left:${w / 2}%">${L("Setup", "准备")}</span>`;
  }
  for (const st of visStages) {
    const s = pct(st.video_start_ms);
    const w = Math.min(100 - s, Math.max(0.8, pct(st.video_end_ms) - s));
    const act = st.index === state.stageIndex ? "is-active" : "";
    const [tCls, mark] = toneOf(st.ok, st.inconclusive, false, st.skipped);
    const pref = (st.segment_index || 1) > 1 ? L(`Seg ${st.segment_index}${st.segment_label ? ` (${st.segment_label})` : ""} · `, `续段 ${st.segment_index}${st.segment_label ? `（${st.segment_label}）` : ""} · `) : "";
    segHtml += `<div class="chapter-seg ${tCls} ${act}" style="left:${s}%;width:${w}%;${st.is_segment_start ? "border-left:2px solid var(--accent);" : ""}" data-stage="${st.index}" title="${esc(pref)}${L(`Stage ${st.index}`, `阶段 ${st.index}`)} · ${esc(stageStatusLabel(st))} · ${esc(st.title)}"></div>`;
    lblHtml += `<span class="chapter-lbl ${st.ok && !st.skipped ? "" : tCls} ${act}" style="left:${Math.max(2, Math.min(98, s + w / 2))}%" data-stage="${st.index}">S${st.index}${st.ok || st.skipped ? "" : ` ${mark}`}</span>`;
  }
  for (const seg of M.segments || []) {
    if (seg?.timeline_offset_ms > 0) segHtml += `<span class="seg-boundary-mark" style="left:${pct(seg.timeline_offset_ms)}%" title="${L(`Segment ${seg.segment_index} start`, `续段 ${seg.segment_index} 起始`)}"></span>`;
  }
  setHtml("trackHit", `${segHtml}<div class="playhead" id="playhead" style="left:${playheadPct()}%"></div>`);
  setHtml("chapterLabels", lblHtml);

  const clusters: Array<{ id: string; anchorPct: number; items: Rec[] }> = [];
  for (const a of [...ALL_ASSERTIONS].sort((x, y) => (x.timeline_ms ?? x.video_time_ms) - (y.timeline_ms ?? y.video_time_ms))) {
    const p = pct(a.timeline_ms ?? a.video_time_ms);
    const last = clusters[clusters.length - 1];
    if (last && Math.abs(p - last.anchorPct) < 4.2) last.items.push(a);
    else clusters.push({ id: `cl_${clusters.length}`, anchorPct: p, items: [a] });
  }
  const pinsLayer = setHtml("pinsLayer", clusters.map((cl) => {
    const left = Math.max(2.2, Math.min(97.8, cl.items.reduce((acc, it) => acc + pct(it.timeline_ms ?? it.video_time_ms), 0) / cl.items.length));
    const [pass, fail, inc] = [cl.items.filter((i) => i.ok).length, cl.items.filter((i) => !i.ok && !i.inconclusive).length, cl.items.filter((i) => !i.ok && i.inconclusive).length];
    const act = cl.items.some((i) => i.id === state.activeAssertionId) ? "is-active" : "";
    const cls = fail && !pass && !inc ? "is-fail" : fail ? "is-mixed" : inc ? "is-inconclusive" : "is-pass";
    const txt = cl.items.length === 1 ? (cl.items[0].ok ? "✓" : cl.items[0].inconclusive ? "?" : "✕") : fail ? `✕${fail}` : inc ? `?${inc}` : `✓${pass}`;
    return `<span class="pin-stem ${fail ? "is-fail" : inc ? "is-inconclusive" : ""}" style="left:${left}%"></span>`
      + btn(`pin-flag ${cls} ${act}`, txt, `style="left:${left}%" data-cl-id="${cl.id}"`);
  }).join(""));
  pinsLayer?.querySelectorAll<HTMLElement>(".pin-flag").forEach((el) => {
    const cl = clusters.find((c) => c.id === el.dataset.clId);
    if (!cl) return;
    el.addEventListener("mouseenter", () => {
      const [pop, f] = [$("pinPopover"), cl.items.find((i) => !i.ok) || cl.items[0]];
      if (!pop || !f) return;
      pop.innerHTML = `${f.frame ? `<img class="pop-img" src="${esc(f.frame)}" alt=""/>` : ""}<div class="b xs">${f.ok ? "✓" : f.inconclusive ? "?" : "✕"} ${esc(f.point)}</div><div class="row jb xs muted tnum"><span>${L(`Stage ${f.stage_index}${cl.items.length > 1 ? ` (${cl.items.length} assertions)` : ""}`, `阶段 ${f.stage_index}${cl.items.length > 1 ? `（共 ${cl.items.length} 条断言）` : ""}`)}</span><span>${fmtTime(f.video_time_ms)}</span></div>`;
      pop.classList.remove("hidden");
      placeAbove(pop, el, 256);
    });
    el.addEventListener("mouseleave", () => $("pinPopover")?.classList.add("hidden"));
    el.addEventListener("click", (e) => {
      e.stopPropagation?.();
      $("pinPopover")?.classList.add("hidden");
      if (cl.items.length === 1) {
        hideClusterMenu();
        hooks.selectAssertion(cl.items[0].id);
        return;
      }
      const menu = $("clusterMenu");
      if (!menu || (clusterOpenId === cl.id && !menu.classList.contains("hidden"))) {
        hideClusterMenu();
        return;
      }
      clusterOpenId = cl.id;
      const rows = cl.items.map((a) => {
        const [c, g] = toneOf(a.ok, a.inconclusive);
        return btn(`cl-item ${a.id === state.activeAssertionId ? "is-active" : ""}`, `<span class="ico ${c}">${g}</span><span class="trunc f1">${esc(a.point)}</span><span class="xs muted tnum">${fmtTime(a.video_time_ms)}</span>`, `data-pick-a="${a.id}"`);
      }).join("");
      menu.innerHTML = `<div class="xs b muted" style="padding:4px 8px">${L(`${cl.items.length} assertions in this window`, `此时间段包含 ${cl.items.length} 条断言`)}</div>${rows}`;
      menu.classList.remove("hidden");
      placeAbove(menu, el, 300);
      onAll(menu, "[data-pick-a]", (b) => {
        hideClusterMenu();
        if (b.dataset.pickA) hooks.selectAssertion(b.dataset.pickA);
      });
    });
  });
  updatePlayheadUI(false);
  hooks.updateTransportButtons();
}

export function bindScrubber(): void {
  const track = $("trackHit");
  if (!track) return;
  let dragging = false;
  const scrubTo = (cx: number, updateSide: boolean) => {
    const r = track.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (cx - r.left) / Math.max(1, r.width)));
    const timelineMs = ratio * DURATION;
    const cur = activeVideoSource();
    const isRetry = !!(cur && (cur.is_retry || (cur.id !== "primary" && !cur.is_segment)));
    let [videoMs, targetSourceId] = [timelineMs, "primary"];
    if (isRetry && cur) {
      const st = stageByIdx.get(state.stageIndex) || (cur.stage_indices?.length ? stageByIdx.get(Number(cur.stage_indices[0])) : null);
      const span = st ? Math.max(0, (st.video_end_ms || 0) - (st.video_start_ms || 0)) : 0;
      videoMs = (span > 0 && st ? Math.max(0, Math.min(1, (timelineMs - (st.video_start_ms || 0)) / span)) : ratio) * activeDurationMs();
      targetSourceId = cur.id;
    } else {
      const segs = VIDEO_SOURCES.filter((v) => v?.is_segment);
      if (segs.length) {
        const hit = segs.find((vs) => timelineMs >= (vs.timeline_offset_ms || 0) && timelineMs <= (vs.timeline_offset_ms || 0) + (vs.duration_ms || 0)) || segs[segs.length - 1];
        videoMs = Math.max(0, Math.min(hit.duration_ms || DURATION, timelineMs - (hit.timeline_offset_ms || 0)));
        targetSourceId = hit.id;
      }
    }
    const prev = state.canvasMode;
    state.canvasMode = "video";
    if (prev !== "video") hooks.enterVideoMode();
    if (targetSourceId && targetSourceId !== state.activeVideoSourceId) {
      ensureVideoSource(targetSourceId, videoMs);
      hooks.renderContextBar();
    } else seekVideoMs(videoMs);
    if (updateSide) {
      const hs = !isRetry ? STAGES.find((s) => timelineMs >= s.video_start_ms && timelineMs <= s.video_end_ms) : null;
      if (hs && hs.index !== state.stageIndex) {
        state.stageIndex = hs.index;
        renderDrawer();
        renderTimeline();
      }
      if (prev === "video") hooks.renderContextBar();
    }
    hooks.updateLiveVideoHud();
  };
  const end = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    setScrubbing(false);
    safe(() => track.releasePointerCapture?.(e.pointerId));
    scrubTo(e.clientX, true);
  };
  track.addEventListener("pointerdown", (e) => {
    dragging = true;
    setScrubbing(true);
    safe(() => track.setPointerCapture?.(e.pointerId));
    scrubTo(e.clientX, true);
  });
  track.addEventListener("pointermove", (e) => {
    if (dragging) scrubTo(e.clientX, false);
  });
  track.addEventListener("pointerup", end);
  track.addEventListener("pointercancel", end);
}

export function renderDrawer(): void {
  const drawer = $("drawer");
  if (drawer) {
    drawer.classList.toggle("is-collapsed", !state.drawerOpen);
    drawer.classList.toggle("is-open", state.drawerOpen);
    drawer.inert = !state.drawerOpen;
  }
  const [st, scroll] = [stageByIdx.get(state.stageIndex) || STAGES[0], $("drawerScroll")];
  if (!scroll) return;
  if (!st) {
    scroll.innerHTML = `<div class="done-footer">${L("No stage records", "暂无阶段记录")}</div>`;
    return;
  }
  const skipBtn = SKIPPED_STAGES.length ? btn("stage-pill is-skip", state.showSuperseded ? L("Hide replanned", "隐藏旧尝试") : L(`Replanned (${SKIPPED_STAGES.length})`, `旧尝试(${SKIPPED_STAGES.length})`), 'id="toggleSupersededBtn"') : "";
  const pills = setHtml("stagePills", visibleStages().map((s) => {
    const [cls, mark] = toneOf(s.ok, s.inconclusive, reviewForStage(s.index)?.agrees === false, s.skipped);
    const div = s.is_segment_start ? `<span class="pill xs is-active">${L(`Seg ${s.segment_index}`, `续段 ${s.segment_index}`)}${s.segment_label ? ` · ${esc(s.segment_label)}` : ""}</span>` : "";
    const pCls = cls === "is-pass" ? "" : cls;
    return div + btn(`stage-pill ${pCls} ${s.index === state.stageIndex ? "is-active" : ""}`, `S${s.index}${pCls ? ` ${mark}` : ""}`, `data-sidx="${s.index}" title="${esc(stageStatusLabel(s))} · ${esc(s.title)}"`);
  }).join("") + skipBtn);
  onAll(pills, ".stage-pill", (b) => {
    if (b.dataset.sidx) hooks.syncStageSelection(Number(b.dataset.sidx));
  });
  on("toggleSupersededBtn", () => {
    state.showSuperseded = !state.showSuperseded;
    if (!state.showSuperseded && stageByIdx.get(state.stageIndex)?.skipped && ACTIVE_STAGES.length) state.stageIndex = ACTIVE_STAGES[0].index;
    renderDrawer();
    renderTimeline();
  });

  const titleTxt = String(st.goal || st.title || "").replace(/\s+/g, " ").trim();
  const stLbl = stageStatusLabel(st);
  const segTag = (st.segment_index || 1) > 1 ? L(`Seg ${st.segment_index}${st.segment_label ? ` · ${st.segment_label}` : ""} · `, `续段 ${st.segment_index}${st.segment_label ? ` · ${st.segment_label}` : ""} · `) : "";
  setText("stageHeadlineTxt", titleTxt && titleTxt !== `阶段 ${st.index}` ? `${segTag}${L(`Stage ${st.index}`, `阶段 ${st.index}`)} · ${stLbl} · ${titleTxt}` : `${segTag}${L(`Stage ${st.index}`, `阶段 ${st.index}`)} · ${stLbl}`);
  setText("stageHeadlineMeta", `${L(`${st.passed_assertions}/${st.total_assertions} assertions`, `${st.passed_assertions}/${st.total_assertions} 断言`)} · ${(st.elapsed_ms / 1000).toFixed(1)}s${st.pi_review?.disposition === "confirm_pass" && !st.pi_review.retry_run_id ? L(" · Reviewed", " · 已复核") : ""}`);
  $("tabAssertions")?.classList.toggle("is-active", state.drawerTab === "assertions");
  $("tabActions")?.classList.toggle("is-active", state.drawerTab === "actions");

  const [view, srStage] = [effectiveStageView(st), reviewForStage(st.index)];
  const [vFail, vInc] = st.skipped ? [0, 0] : [view.assertions.filter((a) => !a.ok && !a.inconclusive).length, view.assertions.filter((a) => !a.ok && !!a.inconclusive).length];
  const ab = $("assertTabBadge");
  if (ab) {
    const [c, t] = st.skipped ? ["is-muted", L("Replanned", "已重规划")] : vFail > 0 ? ["is-fail", L(`${vFail} failed`, `${vFail} 失败`)] : vInc > 0 || st.inconclusive ? ["is-inconclusive", L(`${Math.max(1, vInc)} inconclusive`, `${Math.max(1, vInc)} 无法判定`)] : srStage?.agrees === false ? ["is-diff", L("Discrepant", "终审分歧")] : ["is-muted", String(view.assertions.length)];
    ab.className = `tab-badge ${c}`;
    ab.textContent = t;
  }
  setText("actionTabBadge", L(`${view.actions.length} steps`, `${view.actions.length} 步`));
  const filters = $("assertFilters");
  if (filters) {
    const hasHardFail = FAILED_ASSERTIONS.some((a) => !a.inconclusive);
    filters.classList.toggle("hidden", state.drawerTab !== "assertions");
    setText("fStage", L(`This stage (${view.assertions.length})`, `当前阶段 (${view.assertions.length})`));
    setText("fFail", !hasHardFail && FAILED_ASSERTIONS.length ? L(`Inconclusive (${FAILED_ASSERTIONS.length})`, `无法判定 (${FAILED_ASSERTIONS.length})`) : L(`Failures (${FAILED_ASSERTIONS.length})`, `全部失败 (${FAILED_ASSERTIONS.length})`));
    setText("fAll", L(`All (${ALL_ASSERTIONS.length})`, `全部 (${ALL_ASSERTIONS.length})`));
    filters.querySelectorAll<HTMLElement>(".sub-filter").forEach((b) => {
      const act = b.dataset.filter === state.assertFilter;
      b.classList.toggle("is-active", act);
      b.classList.toggle("is-fail", act && b.dataset.filter === "fail" && hasHardFail);
    });
  }

  const [thumbCls, hdrs] = [M.is_mobile ? "is-mobile" : "is-web", [] as string[]];
  if (st.pi_review && (state.drawerTab === "actions" || state.assertFilter === "stage")) {
    const pr = st.pi_review;
    const hasRt = !!pr.retry_run_id;
    if (hasRt || pr.disposition !== "confirm_pass") {
      const dMap: Record<string, string> = { retry_passed: L("Retry passed", "补跑通过"), override_pass: L("Override pass", "复核改判通过"), confirm_inconclusive: L("Inconclusive", "无法判定"), retry_failed: L("Retry failed", "补跑仍未通过") };
      const tone = pr.disposition === "confirm_inconclusive" ? "is-inconclusive" : pr.final_passed ? "is-pass" : "is-fail";
      const rtBtn = pr.retry_run_id && pr.retry_video_url ? btn("nav-pill press mla", L("Play retry clip", "播放补跑录屏"), `data-play-retry="${esc(pr.retry_run_id)}"`) : "";
      const [c, rc] = [String(pr.step3_result || pr.reason || "").trim(), String(pr.root_cause || "").trim()];
      const steps = hasRt
        ? [["1", L("Initial: ", "初次："), pr.step1_initial || L("Failed initial audit", "初审未通过")], ["2", L("Retry: ", "补跑："), pr.step2_action || ""], ["3", L("Verdict: ", "结论："), pr.step3_result || ""]].map(([n, k, v]) => `<div class="row as g6"><span class="seq">${n}</span><div class="f1 brk"><b>${k}</b>${esc(v)}</div></div>`).join("")
        : `<div class="brk"><b>${L("Verdict: ", "结论：")}</b>${esc(c)}</div>${rc && !c.includes(rc) && !rc.includes(c) ? `<div class="brk"><b>${L("Root cause: ", "根因：")}</b>${esc(rc)}</div>` : ""}`;
      hdrs.push(`<div class="panel-card ${tone}"><div class="row wrap"><b class="tx">${hasRt ? L("Targeted retry review", "定向补跑复核") : L("Diagnosis", "问题诊断")}</b><span class="pill ${tone}">${dMap[pr.disposition || ""] || L("Confirmed fail", "确认失败")}</span>${rtBtn}</div><div class="col g4">${steps}</div></div>`);
    }
    if (pr.retry_run_id && st.rounds?.length > 1) {
      const curRnd = activeRoundForStage(st);
      hdrs.push(`<div class="drawer-tabs" role="tablist">${st.rounds.map((r: Rec) => btn(`drawer-tab ${curRnd?.id === r.id ? "is-active " : ""}${r.inconclusive ? "is-inconclusive" : r.ok ? "is-pass" : "is-fail"}`, esc(r.label), `data-round-id="${esc(r.id)}"`)).join("")}</div>`);
    }
  }
  if (state.drawerTab === "assertions") {
    const list = state.assertFilter === "stage" ? [...view.assertions].sort((a, b) => a.stage_kp_index - b.stage_kp_index) : state.assertFilter === "fail" ? FAILED_ASSERTIONS : [...ALL_ASSERTIONS].sort((a, b) => (a.ok === b.ok ? a.global_index - b.global_index : a.ok ? 1 : -1));
    if (state.assertFilter === "stage") {
      if (srStage) hdrs.push(`<div class="panel-card${srStage.agrees === false ? " is-diff" : ""}"><b>${srStage.agrees ? L("Review consistent", "终审一致") : L(`Review diff → ${srStage.reviewedPassed ? "PASS" : "FAIL"}`, `终审分歧 → ${srStage.reviewedPassed ? "PASS" : "FAIL"}`)}</b>${srStage.reason ? ` · ${esc(srStage.reason)}` : ""}</div>`);
      const fNode = document.querySelector(`#forensicsStore [data-forensics-stage="${st.index}"]`);
      if (fNode) hdrs.push(fNode.innerHTML);
      const crops = (!fNode || !fNode.innerHTML.includes("roi-crops-box")) && Array.isArray(st.roi_crops) ? st.roi_crops.filter((c: Rec) => String(c.cropPath || c.crop_path || "").trim()) : [];
      if (crops.length) {
        const cards = crops.map((c: Rec, i: number) => {
          const [u, p, box] = [relUrl(String(c.cropPath || c.crop_path || "").trim()), String(c.purpose || L(`1:1 HD crop #${i + 1}`, `1:1 高清裁切 #${i + 1}`)).trim(), c.boxNorm || c.box_norm];
          const meta = `${typeof c.scale === "number" ? `${Number(c.scale.toPrecision(2))}x` : "1x"} ${Array.isArray(box) && box.length === 4 ? `[${box.map((v: number) => Number(v).toFixed(2)).join(", ")}]` : ""}`;
          return `<a class="roi-crop-item" href="${esc(u)}" target="_blank" rel="noopener"><img class="roi-crop-img" src="${esc(u)}" alt="${esc(p)}" loading="lazy"/><div class="roi-crop-purpose">${esc(p)}</div><div class="roi-crop-meta">${esc(meta)}</div></a>`;
        }).join("");
        hdrs.push(`<details class="forensics-box roi-crops-box" open><summary>${L(`1:1 HD crop review (${crops.length})`, `1:1 高清裁切复核（${crops.length}）`)}</summary><div class="forensics-body roi-crops-body">${cards}</div></details>`);
      }
    }
    const interruptedDetail = String(st.summary || M.fatal_error || "").trim();
    const isInterruptedEmpty = !list.length && state.assertFilter === "stage" && (!st.ok || Boolean(M.fatal_error)) && !st.skipped;
    const emptyAssertionsHtml = isInterruptedEmpty
      ? `<div class="panel-card ${st.inconclusive ? "is-inconclusive" : "is-fail"}"><div class="row wrap jb"><b class="tx">${esc(L(`Stage ${st.index} · ${stLbl}`, `阶段 ${st.index} · ${stLbl}`))}</b>${view.actions.length ? btn("nav-pill press", L(`View ${view.actions.length} actions →`, `查看 ${view.actions.length} 步动作 →`), 'id="jumpActionsBtn"') : ""}</div><div class="brk">${esc(interruptedDetail || L("Run ended before assertions could complete for this stage.", "本次执行在该阶段完成断言前已中断或超时。"))}</div></div>`
      : `<div class="done-footer">${L("No assertions match filter", "当前筛选无断言记录")}</div>`;
    scroll.innerHTML = hdrs.join("") + (!list.length ? emptyAssertionsHtml : list.map((a) => {
      const kpr = reviewForAssertion(a);
      const diff = kpr?.agrees === false;
      const [cls, glyph] = toneOf(a.ok, !a.ok && a.inconclusive, diff);
      const stTag = state.assertFilter !== "stage" ? `${(a.segment_index || 1) > 1 ? L(`Seg ${a.segment_index} · `, `续段 ${a.segment_index} · `) : ""}${L(`Stage ${a.stage_index}`, `阶段 ${a.stage_index}`)} · ` : "";
      const diffEl = diff ? `<div class="stage-rev-kp">${L(`Review diff → ${kpr.reviewedPassed ? "PASS" : "FAIL"}: `, `终审分歧 → ${kpr.reviewedPassed ? "PASS" : "FAIL"}：`)}${esc(kpr.reason || "")}${kpr.observed ? L(` (Observed: ${esc(kpr.observed)})`, `（终审所见：${esc(kpr.observed)}）`) : ""}</div>` : "";
      const body = `<span class="ico ${cls}">${glyph}</span><div class="col f1 g4"><div class="b">${esc(a.point)}</div>${a.observed && a.observed !== a.evidence ? `<div class="clamp2 xs muted">${L("Observed: ", "所见：")}${esc(a.observed)}</div>` : ""}<div class="clamp2 xs muted">${esc(a.evidence)}</div>${diffEl}<div class="row xs muted tnum"><span>${stTag}${fmtTime(a.timeline_ms ?? a.video_time_ms)}</span>${(a.evidence_frames?.length || 0) > 1 ? `<span>· ${L(`${a.evidence_frames.length} frames`, `${a.evidence_frames.length} 帧`)}</span>` : ""}</div></div>${a.frame ? `<div class="card-thumb ${thumbCls}"><img src="${esc(a.frame)}" alt="" loading="lazy"/></div>` : ""}`;
      return btn(`assert-card press ${cls === "is-pass" ? "" : cls} ${a.id === state.activeAssertionId ? "is-active" : ""}`, body, `data-aid="${a.id}"`);
    }).join(""));
    on("jumpActionsBtn", () => {
      state.drawerTab = "actions";
      renderDrawer();
    });
    onAll(scroll, ".assert-card", (b) => {
      if (b.dataset.aid) hooks.selectAssertion(b.dataset.aid);
    });
  } else {
    scroll.innerHTML = hdrs.join("") + view.actions.map((act) => {
      const body = `<span class="seq tnum">${act.step_index}</span><div class="col f1 g4"><div class="b trunc">${esc(act.title)}</div><div class="row xs muted tnum"><span>${esc(act.badge)}</span><span>· ${Math.round(act.elapsed_ms)}ms</span><span>· ${fmtTime(act.timeline_ms ?? act.video_time_ms)}</span></div>${act.is_reflect && act.note ? `<div class="stage-rev-kp">${L("Reasoning / Reflection · ", "推理与反思 · ")}${esc(act.note)}</div>` : ""}</div>${act.pre_frame ? `<div class="card-thumb ${thumbCls}"><img src="${esc(act.pre_frame)}" alt="" loading="lazy"/>${buildAnnotationSvg(act, true)}</div>` : ""}`;
      return btn(`action-card press ${act.mode === "S2" || act.is_reflect ? "mode-s2" : ""} ${act.id === state.activeActionId ? "is-active" : ""}`, body, `data-actid="${act.id}"`);
    }).join("") + (!view.round && st.done_folded ? `<div class="done-footer">${L(`Collapsed ${st.done_folded} stage-complete markers`, `已折叠 ${st.done_folded} 条阶段完成标记`)}</div>` : "");
    onAll(scroll, ".action-card", (b) => {
      if (b.dataset.actid) hooks.selectAction(b.dataset.actid, state.canvasMode === "compare" ? "compare" : "action");
    });
  }
  onAll(scroll, "[data-play-retry]", (b) => {
    state.canvasMode = "video";
    ensureVideoSource(b.dataset.playRetry, 0);
    hooks.syncAll();
    videoEl.play().catch(() => {});
  });
  onAll(scroll, "[data-round-id]", (b) => {
    if (b.dataset.roundId) hooks.syncStageSelection(st.index, b.dataset.roundId);
  });
}
