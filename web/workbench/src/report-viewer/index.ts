import { bindFrameLens } from "./frame-lens.ts";
import { actionTitle, copyTextSafely, metaGoal, metaPlatformLabel, toolLabel } from "./i18n.ts";
import { hideClusterMenu, renderBanners, renderDrawer, renderLedger, renderTimeline, renderTopbar } from "./render-panels.ts";
import { buildAnnotationSvg, currentAssertionFrameInfo, renderCanvas, renderContextBar, renderFilmstrip, smartWipeForAction, updateLiveVideoHud } from "./render-stage.ts";
import {
  $, ALL_ACTIONS, ALL_ASSERTIONS, ASPECT, FAILED_ASSERTIONS, L, M, type Rec, actionById,
  applyShellTranslations, assertById, btn, effectiveStageView, esc, hooks,
  mountShellIfNeeded, on, onAll, setLang, setText, stageByIdx, state,
} from "./store.ts";
import { bindScrubber, bindVideoEvents, ensureVideoSource, probeInitialVideo, retryVideo, videoEl } from "./video-sync.ts";

mountShellIfNeeded();
applyShellTranslations();
let lightboxOpen = false;
let lightboxMode = "primary";
let disposeLens: (() => void) | undefined;
let copyFeedbackTimer: number | undefined;

const stepBy = (arr: Rec[], id: string | null, fn: (nextId: string) => void, dir: number): void => {
  const next = arr[arr.findIndex((x) => x.id === id) + dir];
  if (next) fn(next.id);
};
const openDialog = (el: HTMLElement | null): void => {
  if (!el) return;
  if ("showModal" in el && typeof (el as HTMLDialogElement).showModal === "function") {
    if (!(el as HTMLDialogElement).open) (el as HTMLDialogElement).showModal();
  } else {
    el.classList.remove("hidden");
  }
};
const closeDialog = (el: HTMLElement | null): void => {
  if (!el) return;
  if ("close" in el && typeof (el as HTMLDialogElement).close === "function") {
    if ((el as HTMLDialogElement).open) (el as HTMLDialogElement).close();
  } else {
    el.classList.add("hidden");
  }
};
const closeLightbox = (): void => {
  disposeLens?.();
  disposeLens = undefined;
  lightboxOpen = false;
  closeDialog($("lightbox"));
};
const stepLightbox = (dir: number): void => {
  const isAs = state.canvasMode === "assert";
  stepBy(isAs ? ALL_ASSERTIONS : ALL_ACTIONS, isAs ? state.activeAssertionId : state.activeActionId, (id) => {
    if (isAs) selectAssertion(id);
    else selectAction(id, state.canvasMode);
    renderLightbox();
  }, dir);
};

function renderLightbox(): void {
  const lb = $("lightbox");
  disposeLens?.();
  disposeLens = undefined;
  if (!lb || !lightboxOpen) {
    closeDialog(lb);
    return;
  }
  lb.style.setProperty("--aspect", String(ASPECT));
  let [title, imgUrl, svg, toggle] = ["", "", "", ""];
  if (state.canvasMode === "assert") {
    const info = currentAssertionFrameInfo();
    [title, imgUrl] = [info.label, info.url];
  } else {
    const act = (state.activeActionId ? actionById.get(state.activeActionId) : null) || ALL_ACTIONS[0];
    if (!act) return;
    const post = lightboxMode === "post";
    title = `${actionTitle(act)} · ${post ? L("After frame", "操作后结果帧") : L("Before target frame", "操作前落点帧")}`;
    imgUrl = (post ? act.post_frame || act.pre_frame : act.pre_frame || act.post_frame) || "";
    svg = post ? "" : buildAnnotationSvg(act);
    toggle = btn(`lb-btn ${!post ? "is-active" : ""}`, L("Target", "落点帧"), 'id="lbPre"') + btn(`lb-btn ${post ? "is-active" : ""}`, L("Result", "结果帧"), 'id="lbPost"');
  }
  const lensBtn = imgUrl ? btn("lb-btn", L("Lens", "放大镜"), 'id="lbLens" aria-pressed="false"') : "";
  const controls = `${lensBtn}${toggle}${btn("lb-btn", "←", `id="lbPrev" aria-label="${L("Previous", "上一项")}"`)}${btn("lb-btn", "→", `id="lbNext" aria-label="${L("Next", "下一项")}"`)}${btn("lb-btn", L("Close (Esc)", "关闭 (Esc)"), 'id="lbClose"')}`;
  lb.innerHTML = `<div class="row jb lb-top"><div class="b trunc">${esc(title)}</div><div class="row lb-controls">${controls}</div></div>`
    + `<div class="canvas-stage"><div class="media-frame lb-media">${imgUrl ? `<img src="${esc(imgUrl)}" alt="" style="width:100%;height:100%;object-fit:contain"/>` : `<div class="media-empty">${L("No image", "无图片")}</div>`}${svg}</div></div>`;
  openDialog(lb);
  disposeLens = bindFrameLens(lb);
  const setMode = (m: string) => {
    lightboxMode = m;
    renderLightbox();
  };
  on("lbClose", closeLightbox);
  on("lbPre", () => setMode("primary"));
  on("lbPost", () => setMode("post"));
  on("lbPrev", () => stepLightbox(-1));
  on("lbNext", () => stepLightbox(1));
  lb.onclose = () => {
    disposeLens?.();
    disposeLens = undefined;
    lightboxOpen = false;
  };
}

function openMetaModal(): void {
  const m = $("metaModal");
  if (!m) return;
  const agentHint = L(
    "Do not parse report.html. Read agent-manifest.json and digest.txt directly (and pi-review.json / summary.json / events.jsonl only if needed).",
    "请不要解析 report.html，直接读取同级目录的 agent-manifest.json 和 digest.txt（如需复核与合并细节再读 pi-review.json / summary.json / events.jsonl）。",
  );
  const kv = (k: string, v: string) => `<div class="panel-card"><div class="xs muted">${k}</div><div class="b brk">${v}</div></div>`;
  const sec = (t: string, body: string) => (body ? `<div class="col g4"><div class="b">${t}</div>${body}</div>` : "");
  const tools = (M.tools || []).map((t: Rec) => kv(`${esc(toolLabel(t))} · ${t.ok ? L("OK", "成功") : L("Failed", "失败")} (${(t.elapsed_ms / 1000).toFixed(1)}s)`, esc(t.summary || t.raw_tool))).join("");
  const prompts = (M.prompts || []).map((p: Rec) => sec(esc(p.name), `<pre class="modal-pre">${esc(p.content)}</pre>`)).join("");
  const chips = ["agent-manifest.json", "digest.txt", "summary.json", "pi-review.json", "events.jsonl"].map((f) => `<span class="pill mono xs">${f}</span>`).join("");
  const goal = metaGoal(M);
  const totalWallMs = typeof M.total_wall_ms === "number" && M.total_wall_ms > 0 ? M.total_wall_ms : (M.wall_ms || 0);
  const setupWallMs = typeof M.setup_wall_ms === "number" && M.setup_wall_ms >= 500 ? M.setup_wall_ms : 0;
  const execWallMs = typeof M.exec_wall_ms === "number" && M.exec_wall_ms > 0 ? M.exec_wall_ms : (M.wall_ms || 0);
  const durLabel = setupWallMs > 0 && execWallMs > 0
    ? `${(totalWallMs / 1000).toFixed(1)}s (${L("Setup", "准备")} ${(setupWallMs / 1000).toFixed(1)}s + ${L("Exec", "执行")} ${(execWallMs / 1000).toFixed(1)}s)`
    : `${(totalWallMs / 1000).toFixed(1)}s`;
  const kvs = [
    kv(L("Run ID", "运行 ID"), esc(M.run_id)), kv(L("Platform", "平台"), esc(metaPlatformLabel(M))), kv(L("Model", "模型"), esc(M.model || "—")),
    kv(L("Device", "目标设备"), esc(M.serial || "—")), kv(L("Resolution", "分辨率"), `${M.fw} × ${M.fh}`), kv(L("Duration", "总耗时"), durLabel),
    ...(M.total_tokens > 0 ? [kv(L("Total tokens", "总 Tokens"), Number(M.total_tokens).toLocaleString())] : []),
  ].join("");
  m.innerHTML = `<div class="modal-card"><div class="modal-head"><h2>${L("Run Metadata & Agent Files", "运行元信息与 Agent 直读入口")}</h2>${btn("top-btn press", L("Close", "关闭"), 'id="metaClose"')}</div>`
    + `<div class="modal-body"><div class="panel-card"><div class="row jb wrap"><b>${L("Agent-readable files (skip HTML parsing)", "Agent 直读数据入口（免读网页）")}</b>${btn("nav-pill press", L("Copy agent hint", "复制 Agent 提示"), 'id="copyAgentHintBtn"')}</div><div class="row wrap">${chips}</div><code class="copy-fallback hidden xs" id="agentHintFallback">${esc(agentHint)}</code></div>`
    + `<div class="kv-grid">${kvs}</div>${sec(L("Setup", "前置准备"), tools ? `<div class="kv-grid">${tools}</div>` : "")}`
    + `${sec(L("Goal", "原始用例"), goal ? `<pre class="modal-pre">${esc(goal)}</pre>` : "")}${sec(L("Prompts", "提示词"), prompts)}</div></div>`;
  openDialog(m);
  on("metaClose", () => closeDialog(m));
  on("copyAgentHintBtn", () => {
    void (async () => {
      const ok = await copyTextSafely(agentHint);
      const btnEl = $("copyAgentHintBtn");
      if (!btnEl) return;
      if (copyFeedbackTimer != null) window.clearTimeout(copyFeedbackTimer);
      if (ok) {
        setText("copyAgentHintBtn", L("Copied", "已复制"));
        btnEl.classList.add("is-active");
        $("agentHintFallback")?.classList.add("hidden");
        copyFeedbackTimer = window.setTimeout(() => {
          setText("copyAgentHintBtn", L("Copy agent hint", "复制 Agent 提示"));
          $("copyAgentHintBtn")?.classList.remove("is-active");
        }, 2500);
      } else {
        setText("copyAgentHintBtn", L("Copy failed — select manually", "复制失败，请手动复制"));
        btnEl.classList.remove("is-active");
        const fallback = $("agentHintFallback");
        if (fallback) {
          fallback.classList.remove("hidden");
          const sel = window.getSelection?.();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(fallback);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
      }
    })();
  });
  m.onclick = (e) => {
    if (e.target === m) closeDialog(m);
  };
}

const renderModeSeg = (): void => {
  document.querySelectorAll<HTMLElement>("#modeSeg button").forEach((b) => b.classList.toggle("is-active", b.dataset.mode === state.canvasMode));
};
function updateTransportButtons(): void {
  const [ai, ti] = [ALL_ASSERTIONS.findIndex((a) => a.id === state.activeAssertionId), ALL_ACTIONS.findIndex((a) => a.id === state.activeActionId)];
  for (const [id, v] of [["prevAssertBtn", ai <= 0], ["nextAssertBtn", ai < 0 || ai >= ALL_ASSERTIONS.length - 1], ["prevActionBtn", ti <= 0], ["nextActionBtn", ti < 0 || ti >= ALL_ACTIONS.length - 1], ["playBtn", !M.has_video]] as Array<[string, boolean]>) {
    const b = $<HTMLButtonElement>(id);
    if (b) b.disabled = v;
  }
}

function syncStageSelection(sIdx: number, roundId?: string): void {
  const st = stageByIdx.get(sIdx);
  if (!st || (roundId && !st.rounds)) return;
  if (roundId) state.stageRoundByIdx[sIdx] = roundId;
  else {
    state.stageIndex = sIdx;
    state.showBurstFrames = false;
  }
  state.filmOverride = null;
  const v = effectiveStageView(st);
  const pVid = v.video_source_id ?? "primary";
  if (v.assertions.length) {
    const tA = (roundId || v.round?.id) === "review" && v.assertions.some((a) => a.from_retry) ? v.assertions[v.assertions.length - 1] : v.assertions[0];
    state.activeAssertionId = tA.id;
    ensureVideoSource(tA.video_source_id ?? pVid, tA.video_time_ms);
  } else if (v.actions.length) {
    state.activeActionId = v.actions[0].id;
    ensureVideoSource(pVid, v.actions[0].video_time_ms);
  } else {
    ensureVideoSource(pVid, roundId ? 0 : (st.local_video_start_ms ?? (pVid === "primary" ? st.video_start_ms : 0)));
  }
  if (v.actions.length && (roundId || !v.actions.some((a) => a.id === state.activeActionId))) state.activeActionId = v.actions[0].id;
  syncAll();
}

function selectAssertion(aId: string): void {
  const a = assertById.get(aId);
  if (!a) return;
  if (a.stage_index !== state.stageIndex) state.showBurstFrames = false;
  Object.assign(state, { activeAssertionId: a.id, stageIndex: a.stage_index, canvasMode: "assert", filmOverride: null });
  if (a.round_id) state.stageRoundByIdx[a.stage_index] = a.round_id;
  if (a.linked_action_id) state.activeActionId = a.linked_action_id;
  ensureVideoSource(a.video_source_id ?? "primary", a.video_time_ms);
  syncAll();
  document.querySelector(`.assert-card[data-aid="${a.id}"]`)?.scrollIntoView({ block: "nearest" });
}

function selectAction(actId: string, mode = "action"): void {
  const act = actionById.get(actId);
  if (!act) return;
  Object.assign(state, { activeActionId: act.id, stageIndex: act.stage_index, drawerTab: "actions", canvasMode: mode, wipePct: smartWipeForAction(act), filmOverride: null });
  if (act.round_id) state.stageRoundByIdx[act.stage_index] = act.round_id;
  ensureVideoSource(act.video_source_id ?? "primary", act.video_time_ms);
  syncAll();
  document.querySelector(`.action-card[data-actid="${act.id}"]`)?.scrollIntoView({ block: "nearest" });
}

function syncAll(): void {
  renderBanners();
  renderTopbar();
  renderModeSeg();
  renderContextBar();
  renderCanvas();
  renderFilmstrip();
  renderTimeline();
  renderDrawer();
}

Object.assign(hooks, {
  syncAll,
  syncChrome: () => {
    renderContextBar();
    renderTimeline();
    renderDrawer();
  },
  enterVideoMode: () => {
    renderCanvas();
    renderModeSeg();
    renderContextBar();
    renderFilmstrip();
  },
  renderContextBar,
  updateLiveVideoHud,
  updateTransportButtons,
  onVideoError: () => {
    if (state.canvasMode === "video") {
      renderCanvas();
      renderContextBar();
    }
  },
  onLangChange: () => {
    hideClusterMenu();
    $("pinPopover")?.classList.add("hidden");
    renderLedger();
    syncAll();
    if (lightboxOpen) renderLightbox();
    const metaEl = $("metaModal");
    if (metaEl && ("showModal" in metaEl ? (metaEl as HTMLDialogElement).open : !metaEl.classList.contains("hidden"))) openMetaModal();
  },
  openLightbox: (mode?: string) => {
    if (mode) lightboxMode = mode;
    lightboxOpen = true;
    renderLightbox();
  },
  syncStageSelection,
  selectAssertion,
  selectAction,
});

bindVideoEvents();
bindScrubber();

const setTab = (tab: string) => {
  state.drawerTab = tab;
  renderDrawer();
};
const stepAct = (dir: number) =>
  stepBy(ALL_ACTIONS, state.activeActionId, (id) => selectAction(id, state.canvasMode === "compare" ? "compare" : "action"), dir);
const clickMap: Record<string, () => void> = {
  themeBtn: () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = state.theme;
    applyShellTranslations();
    renderTopbar();
  },
  drawerToggleBtn: () => {
    state.drawerOpen = !state.drawerOpen;
    renderTopbar();
    renderDrawer();
  },
  metaBtn: openMetaModal,
  failJumper: () => {
    if (!FAILED_ASSERTIONS.length) return;
    state.drawerTab = "assertions";
    selectAssertion(FAILED_ASSERTIONS[(FAILED_ASSERTIONS.findIndex((a) => a.id === state.activeAssertionId) + 1) % FAILED_ASSERTIONS.length].id);
  },
  tabAssertions: () => setTab("assertions"),
  tabActions: () => setTab("actions"),
  playBtn: () => {
    if (!M.has_video) return;
    if (state.canvasMode !== "video") {
      state.canvasMode = "video";
      syncAll();
    }
    if (state.videoError) {
      retryVideo();
      return;
    }
    if (videoEl.paused) {
      videoEl.playbackRate = state.speed;
      videoEl.play().catch(() => {});
    } else videoEl.pause();
  },
  prevAssertBtn: () => stepBy(ALL_ASSERTIONS, state.activeAssertionId, selectAssertion, -1),
  nextAssertBtn: () => stepBy(ALL_ASSERTIONS, state.activeAssertionId, selectAssertion, 1),
  prevActionBtn: () => stepAct(-1),
  nextActionBtn: () => stepAct(1),
};
for (const [id, fn] of Object.entries(clickMap)) on(id, fn);

onAll(document, "#langSeg button[data-lang]", (b) => {
  setLang(b.dataset.lang === "zh" ? "zh" : "en");
});
onAll($("assertFilters"), ".sub-filter", (b) => {
  state.assertFilter = b.dataset.filter || "stage";
  renderDrawer();
});
onAll(document, "#modeSeg button", (b) => {
  state.canvasMode = b.dataset.mode || "assert";
  if (state.canvasMode === "action" && (!state.activeActionId || !actionById.has(state.activeActionId)) && ALL_ACTIONS[0]) state.activeActionId = ALL_ACTIONS[0].id;
  if (state.canvasMode === "compare") state.wipePct = smartWipeForAction(state.activeActionId ? actionById.get(state.activeActionId) : null);
  if (state.canvasMode !== "video" && !videoEl.paused) videoEl.pause();
  syncAll();
});
onAll(document, "#speedSeg button", (b) => {
  state.speed = Number(b.dataset.speed);
  videoEl.playbackRate = state.speed;
  document.querySelectorAll("#speedSeg button").forEach((x) => x.classList.toggle("is-active", x === b));
});
document.addEventListener("click", (e) => {
  const t = e.target as HTMLElement | null;
  if (!t?.closest?.(".cluster-menu") && !t?.closest?.(".pin-flag")) hideClusterMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
  const dialog = document.querySelector<HTMLDialogElement>("dialog[open]");
  if (dialog) {
    if (e.key === "Tab") {
      const buttons = dialog.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
      if (buttons.length) {
        const edge = e.shiftKey ? buttons[0] : buttons[buttons.length - 1];
        if (document.activeElement === edge) {
          e.preventDefault();
          (e.shiftKey ? buttons[buttons.length - 1] : buttons[0]).focus();
        }
      }
    } else if (lightboxOpen) {
      if (e.key === "ArrowLeft") stepLightbox(-1);
      if (e.key === "ArrowRight") stepLightbox(1);
    }
    return;
  }
  const target = e.target as HTMLElement | null;
  const tag = target?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) return;
  if (e.key === "Escape") {
    if (lightboxOpen) closeLightbox();
    else if (!$("metaModal")?.classList.contains("hidden")) closeDialog($("metaModal"));
    else if (state.drawerOpen && ($("drawer")?.contains(e.target as Node) || e.target === $("drawerToggleBtn"))) {
      $("drawerToggleBtn")?.click();
      $("drawerToggleBtn")?.focus();
    } else hideClusterMenu();
  } else if (e.key === " ") {
    if (target?.closest?.('button, a, select, input, textarea, [role="button"], [role="slider"], summary')) return;
    e.preventDefault?.();
    $("playBtn")?.click();
  } else if (e.key === "ArrowLeft") {
    if (target?.closest?.('[role="slider"]')) return;
    $("prevAssertBtn")?.click();
  } else if (e.key === "ArrowRight") {
    if (target?.closest?.('[role="slider"]')) return;
    $("nextAssertBtn")?.click();
  }
});

renderLedger();
syncAll();
probeInitialVideo();

if (!state.strongReview && M.has_strong_review === true && window.location?.protocol !== "file:") {
  fetch("./strong-review.json", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .then((rv: Rec | null) => {
      if (rv?.status) {
        state.strongReview = rv;
        renderBanners();
        renderContextBar();
        renderDrawer();
      }
    })
    .catch(() => {});
}
