export type Rec = Record<string, any>;
export type ReportLang = "en" | "zh";

const LANG_STORAGE_KEY = "anyscreendive.lang";
const normalizeLang = (raw?: string | null): ReportLang | null => {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return null;
  if (s.startsWith("zh")) return "zh";
  if (s.startsWith("en")) return "en";
  return null;
};

const win = typeof window !== "undefined" ? (window as unknown as Rec) : ({} as Rec);
const urlParams = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;

export const $ = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  typeof document !== "undefined" ? (document.getElementById(id) as T | null) : null;

export const REPORT: Rec = win.__SKYDIVE_REPORT_DATA__ ?? JSON.parse($("anyscreendive-report-data")?.textContent || "{}");
export const M: Rec = REPORT.meta || {};

const resolveInitialLang = (): ReportLang => {
  const fromQuery = normalizeLang(urlParams?.get("lang"));
  if (fromQuery) return fromQuery;
  try {
    const saved = normalizeLang(window.localStorage?.getItem(LANG_STORAGE_KEY));
    if (saved) return saved;
  } catch {
    // Storage may be blocked under restricted file:// origins.
  }
  const fromMeta = normalizeLang(M.defaultLang);
  if (fromMeta) return fromMeta;
  const fromDoc = normalizeLang(typeof document !== "undefined" ? document.documentElement.lang : "");
  if (fromDoc) return fromDoc;
  if (typeof navigator !== "undefined") {
    const fromNav = normalizeLang(navigator.language);
    if (fromNav) return fromNav;
  }
  return "en";
};

const initLang: ReportLang = resolveInitialLang();
if (typeof document !== "undefined") {
  document.documentElement.lang = initLang === "zh" ? "zh-CN" : "en";
  const fromTheme = urlParams?.get("theme")?.trim();
  if (fromTheme === "dark" || fromTheme === "light") document.documentElement.dataset.theme = fromTheme;
}

export const esc = (s: unknown): string =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const fmtTime = (ms?: number | null): string => {
  const s = Math.max(0, (ms || 0) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${(s % 60).toFixed(1).padStart(4, "0")}`;
};
export const relUrl = (p: string): string => (p.startsWith("./") || p.startsWith("/") ? p : `./${p}`);
export const btn = (cls: string, body: string, attrs = ""): string =>
  `<button type="button"${cls ? ` class="${cls}"` : ""}${attrs ? ` ${attrs}` : ""}>${body}</button>`;
export const safe = (fn: () => void): void => {
  try {
    fn();
  } catch {}
};
export const setHtml = (id: string, html: string): HTMLElement | null => {
  const el = $(id);
  if (el) el.innerHTML = html;
  return el;
};
export const setText = (id: string, txt: string): HTMLElement | null => {
  const el = $(id);
  if (el) el.textContent = txt;
  return el;
};
export const on = (id: string, fn: (e: Event) => void): void => {
  $(id)?.addEventListener("click", fn);
};
export const onAll = (root: ParentNode | null, sel: string, fn: (el: HTMLElement, e: Event) => void): void => {
  root?.querySelectorAll<HTMLElement>(sel).forEach((el) => el.addEventListener("click", (e) => fn(el, e)));
};
export const toneOf = (ok: boolean, inc?: boolean, diff?: boolean, skip?: boolean): [string, string] =>
  skip ? ["is-skip", "↷"] : inc ? ["is-inconclusive", "?"] : !ok ? ["is-fail", "✕"] : diff ? ["is-diff", "!"] : ["is-pass", "✓"];
export const placeAbove = (el: HTMLElement, anchor: HTMLElement, width: number): void => {
  const r = anchor.getBoundingClientRect();
  el.style.left = `${Math.max(12, Math.min(window.innerWidth - width - 12, r.left + r.width / 2 - width / 2))}px`;
  el.style.bottom = `${window.innerHeight - r.top + 10}px`;
};

export const STAGES: Rec[] = REPORT.stages || [];
export const ACTIVE_STAGES = STAGES.filter((s) => !s.skipped);
export const SKIPPED_STAGES = STAGES.filter((s) => s.skipped);
export const ALL_ASSERTIONS: Rec[] = REPORT.all_assertions || [];
export const ALL_ACTIONS: Rec[] = REPORT.all_actions || [];
export const FAILED_ASSERTIONS = ALL_ASSERTIONS.filter((a) => !a.ok);
export const DURATION = Math.max(1000, M.duration_ms || 1000);
export const ASPECT = (M.fw || 1470) / Math.max(1, M.fh || 882);
export const VIDEO_SOURCES: Rec[] = Array.isArray(M.video_sources) && M.video_sources.length
  ? M.video_sources
  : M.has_video && M.video_url
    ? [{ id: "primary", label: "初次录屏", labelEn: "Primary recording", url: M.video_url, duration_ms: DURATION, stage_indices: [] }]
    : [];
export const stageByIdx = new Map<number, Rec>(STAGES.map((s) => [s.index, s]));
export const assertById = new Map<string, Rec>([...(REPORT.round_assertions || []), ...ALL_ASSERTIONS].map((a) => [a.id, a]));
export const actionById = new Map<string, Rec>([...(REPORT.round_actions || []), ...ALL_ACTIONS].map((a) => [a.id, a]));

const initAid = (M.initial_assertion_id || ALL_ASSERTIONS[0]?.id || null) as string | null;
const initA = initAid ? assertById.get(initAid) : null;
const initVid = initA?.video_source_id && VIDEO_SOURCES.some((v) => v.id === initA.video_source_id)
  ? initA.video_source_id
  : VIDEO_SOURCES[0]?.id || "primary";

export const state = {
  lang: initLang as ReportLang,
  theme: (typeof document !== "undefined" && document.documentElement.dataset.theme === "dark" ? "dark" : "light") as "light" | "dark",
  drawerOpen: typeof window === "undefined" ? true : window.innerWidth > 820,
  showSuperseded: false,
  stageRoundByIdx: {} as Record<number, string>,
  stageIndex: M.initial_stage_index || ACTIVE_STAGES[0]?.index || STAGES[0]?.index || 1,
  drawerTab: "assertions",
  assertFilter: "stage",
  canvasMode: "assert",
  compareStyle: "curtain",
  wipePct: 52,
  activeAssertionId: initAid,
  activeActionId: (ALL_ACTIONS[0]?.id || null) as string | null,
  showBurstFrames: false,
  filmOverride: null as { url: string; label: string } | null,
  activeVideoSourceId: initVid as string,
  playing: false,
  speed: 1,
  currentMs: (initA?.video_time_ms || 0) as number,
  liveHud: true,
  videoError: null as string | null,
  strongReview: (win.__STRONG_REVIEW__ ?? REPORT.strong_review ?? null) as Rec | null,
};

export const isEn = (): boolean => state.lang !== "zh";
export const L = (en: string, zh: string): string => (isEn() ? en : zh);

export const pct = (ms?: number): number => Math.max(0, Math.min(100, ((ms || 0) / DURATION) * 100));
export const visibleStages = (): Rec[] => (state.showSuperseded || !ACTIVE_STAGES.length ? STAGES : ACTIVE_STAGES);
export const activeVideoSource = (): Rec | null =>
  VIDEO_SOURCES.find((v) => v.id === state.activeVideoSourceId) || VIDEO_SOURCES[0] || null;
export const activeDurationMs = (): number => Math.max(1000, activeVideoSource()?.duration_ms || DURATION);
export const reviewForStage = (si: number): Rec | null =>
  Array.isArray(state.strongReview?.items) ? state.strongReview.items.find((it: Rec) => Number(it.stageIndex) === Number(si)) || null : null;
export const reviewForAssertion = (a?: Rec | null): Rec | null => {
  const sr = a ? reviewForStage(a.stage_index) : null;
  return Array.isArray(sr?.keyPointReviews) ? sr.keyPointReviews.find((kr: Rec) => Number(kr.index) === Number(a?.stage_kp_index)) || null : null;
};
export const activeRoundForStage = (st?: Rec | null): Rec | null =>
  Array.isArray(st?.rounds) && st.rounds.length
    ? st.rounds.find((r: Rec) => r.id === (state.stageRoundByIdx[st.index] || st.rounds[0].id)) || st.rounds[0]
    : null;
export const effectiveStageView = (st?: Rec | null) => {
  const stVid = st?.video_source_id ?? "primary";
  const rnd = activeRoundForStage(st);
  const src = rnd || st;
  return {
    assertions: (src?.assertions || []) as Rec[],
    actions: (src?.actions || []) as Rec[],
    filmstrip: (src?.filmstrip || []) as Rec[],
    video_source_id: (rnd ? (rnd.video_source_id ?? stVid) : stVid) as string,
    round: rnd,
  };
};

export const hooks = {
  syncAll: () => {},
  syncChrome: () => {},
  enterVideoMode: () => {},
  renderContextBar: () => {},
  updateLiveVideoHud: () => {},
  updateTransportButtons: () => {},
  onVideoError: () => {},
  onLangChange: () => {},
  openLightbox: (_mode?: string) => {},
  syncStageSelection: (_sIdx: number, _roundId?: string) => {},
  selectAssertion: (_aId: string) => {},
  selectAction: (_actId: string, _mode?: string) => {},
};

const langSegMarkup = (): string =>
  `<div class="lang-seg" id="langSeg" role="group" aria-label="${L("Language", "语言")}">`
  + btn(`press${isEn() ? " is-active" : ""}`, "EN", `data-lang="en" aria-pressed="${isEn()}"`)
  + btn(`press${!isEn() ? " is-active" : ""}`, "中文", `data-lang="zh" aria-pressed="${!isEn()}"`)
  + "</div>";

function ensureLangToggle(): void {
  if ($("langSeg")) return;
  const topRight = document.querySelector<HTMLElement>(".topbar .top-right");
  if (!topRight) return;
  const wrap = document.createElement("div");
  wrap.innerHTML = langSegMarkup();
  const node = wrap.firstElementChild;
  if (!node) return;
  const themeBtn = $("themeBtn");
  if (themeBtn && themeBtn.parentElement === topRight) topRight.insertBefore(node, themeBtn);
  else topRight.prepend(node);
}

export function setLang(lang: ReportLang): void {
  const next: ReportLang = lang === "zh" ? "zh" : "en";
  state.lang = next;
  if (typeof document !== "undefined") {
    document.documentElement.lang = next === "zh" ? "zh-CN" : "en";
  }
  try {
    window.localStorage?.setItem(LANG_STORAGE_KEY, next === "zh" ? "zh-CN" : "en");
  } catch {
    // Ignore storage denial under file:// or private browsing.
  }
  applyShellTranslations();
  hooks.onLangChange();
}

export function applyShellTranslations(): void {
  ensureLangToggle();
  const langSeg = $("langSeg");
  if (langSeg) {
    langSeg.setAttribute("aria-label", L("Language", "语言"));
    langSeg.querySelectorAll<HTMLButtonElement>("button[data-lang]").forEach((b) => {
      const active = b.dataset.lang === state.lang;
      b.classList.toggle("is-active", active);
      b.setAttribute("aria-pressed", String(active));
    });
  }
  const themeBtn = $("themeBtn");
  if (themeBtn) {
    const lbl = state.theme === "dark" ? L("Switch to light theme", "切换浅色主题") : L("Switch to dark theme", "切换深色主题");
    themeBtn.setAttribute("aria-label", lbl);
    themeBtn.title = lbl;
  }
  const playBtn = $("playBtn");
  if (playBtn) {
    const lbl = state.playing ? L("Pause (Space)", "暂停（空格）") : L("Play (Space)", "播放（空格）");
    playBtn.setAttribute("aria-label", lbl);
    playBtn.title = lbl;
  }
  const track = $("trackHit");
  if (track) {
    track.setAttribute("role", "slider");
    track.setAttribute("tabindex", "0");
    track.setAttribute("aria-label", L("Timeline scrubber", "回放进度条"));
    track.setAttribute("aria-valuemin", "0");
  }
  setText("drawerToggleBtn", L("Inspector", "详情侧栏"));
  setText("metaBtn", L("Metadata", "元信息"));
  setText("prevAssertBtn", L("← Prev assertion", "← 上一断言"));
  setText("nextAssertBtn", L("Next assertion →", "下一断言 →"));
  setText("prevActionBtn", L("‹ Prev step", "‹ 上一步"));
  setText("nextActionBtn", L("Next step ›", "下一步 ›"));
  const modeLabels: Record<string, string> = {
    video: L("Video", "同步回放"),
    action: L("Actions", "落点标注"),
    compare: L("Compare", "前后对比"),
    assert: L("Assertions", "断言帧"),
  };
  document.querySelectorAll<HTMLElement>("#modeSeg button[data-mode]").forEach((el) => {
    const lbl = el.dataset.mode ? modeLabels[el.dataset.mode] : undefined;
    if (lbl) el.textContent = lbl;
  });
  const setLeadText = (el: HTMLElement | null, txt: string) => {
    if (!el) return;
    const lead = el.firstChild;
    if (lead && lead.nodeType === Node.TEXT_NODE) lead.textContent = txt;
    else el.insertBefore(document.createTextNode(txt), el.firstChild);
  };
  setLeadText($("tabAssertions"), `${L("Assertions", "断言核验")} `);
  setLeadText($("tabActions"), `${L("AI Actions", "AI 动作")} `);
  setLeadText(document.querySelector<HTMLElement>(".filmstrip-label"), L("Keyframes", "关键画面"));
}

export function mountShellIfNeeded(): void {
  if ($("canvasStage")) {
    ensureLangToggle();
    return;
  }
  const host = $("report-root") || document.body;
  if (!host) return;
  const seg = (items: [string, string][], attr: string, act: string) =>
    items.map(([k, l]) => btn(k === act ? "is-active" : "", l, `${attr}="${k}"`)).join("");
  const navs = ([["prevAssertBtn", L("← Prev assertion", "← 上一断言")], ["nextAssertBtn", L("Next assertion →", "下一断言 →")], ["prevActionBtn", L("‹ Prev step", "‹ 上一步")], ["nextActionBtn", L("Next step ›", "下一步 ›")]] as const)
    .map(([id, l]) => btn("nav-pill press", l, `id="${id}"`)).join("");
  const flts = ([["stage", "fStage"], ["fail", "fFail"], ["all", "fAll"]] as const)
    .map(([f, id], i) => btn(`sub-filter${i ? "" : " is-active"}`, "", `data-filter="${f}" id="${id}"`)).join("");
  const spds = seg([["0.5", "0.5×"], ["1", "1×"], ["1.5", "1.5×"], ["2", "2×"]], "data-speed", "1");
  const mds = seg([["video", L("Video", "同步回放")], ["action", L("Actions", "落点标注")], ["compare", L("Compare", "前后对比")], ["assert", L("Assertions", "断言帧")]], "data-mode", "assert");
  host.innerHTML = [
    `<div class="app" data-layout="unified-cinema" data-platform="${esc(M.platform || "unknown")}" data-outcome="${esc(M.outcome || "fail")}">`,
    '<header class="topbar"><div class="top-left"><span class="platform-pill" id="platformPill"></span>',
    '<h1 class="run-title" id="runTitle"></h1><span class="verdict-pill" id="verdictPill"></span>',
    `<span class="top-stats tnum" id="topStats"></span></div><div class="top-right">${btn("fail-jumper press hidden", "", 'id="failJumper"')}`,
    `${langSegMarkup()}${btn("top-btn icon-only press", "☾", 'id="themeBtn"')}${btn(`top-btn press${state.drawerOpen ? " is-active" : ""}`, L("Inspector", "详情侧栏"), 'id="drawerToggleBtn"')}`,
    `${btn("top-btn press", L("Metadata", "元信息"), 'id="metaBtn"')}</div></header><div id="fatalBannerSlot"></div><div id="strongReviewSlot"></div><div id="appBreadcrumbSlot" class="hidden"></div><div id="ledgerSlot"></div>`,
    '<main class="workspace"><section class="cinema"><div class="canvas-stage" id="canvasStage"></div><div class="context-bar" id="contextBar"></div>',
    `<div class="filmstrip-wrap hidden" id="filmstripWrap"><div class="filmstrip-label">${L("Keyframes", "关键画面")}<span id="filmstripCount" class="tnum"></span></div>`,
    '<div class="filmstrip-scroll" id="filmstripScroll"></div></div><div class="dock" id="dock"><div class="dock-sources hidden" id="dockSources"></div>',
    '<div class="timeline-box" id="timelineBox"><div class="pins-layer" id="pinsLayer"></div>',
    `<div class="track-hit" id="trackHit" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="${L("Timeline scrubber", "回放进度条")}"><div class="playhead" id="playhead" style="left:0%"></div></div><div class="chapter-labels" id="chapterLabels"></div></div>`,
    `<div class="transport"><div class="transport-left">${btn("play-btn press", "▶", 'id="playBtn"')}<div class="time-readout tnum" id="timeReadout">00:00.0 <span>/ 00:00.0</span></div>`,
    `<div class="speed-seg" id="speedSeg">${spds}</div></div><div class="transport-mid">${navs}</div>`,
    `<div class="transport-right"><div class="mode-seg" id="modeSeg">${mds}</div></div></div></div></section>`,
    '<aside class="drawer" id="drawer"><div class="drawer-top"><div class="stage-pills" id="stagePills"></div>',
    '<div class="stage-headline"><div class="stage-headline-txt" id="stageHeadlineTxt"></div><div class="stage-headline-meta tnum" id="stageHeadlineMeta"></div></div>',
    `<div class="drawer-tabs">${btn("drawer-tab is-active", `${L("Assertions", "断言核验")} <span class="tab-badge" id="assertTabBadge"></span>`, 'data-tab="assertions" id="tabAssertions"')}`,
    `${btn("drawer-tab", `${L("AI Actions", "AI 动作")} <span class="tab-badge is-muted" id="actionTabBadge"></span>`, 'data-tab="actions" id="tabActions"')}</div>`,
    `<div class="sub-filters" id="assertFilters">${flts}</div></div><div class="drawer-scroll" id="drawerScroll"></div></aside></main></div>`,
    '<div class="pin-popover hidden" id="pinPopover"></div><div class="cluster-menu hidden" id="clusterMenu"></div>',
    `<dialog class="lightbox" id="lightbox"></dialog><dialog class="modal-scrim" id="metaModal"></dialog>${$("forensicsStore") ? "" : '<div id="forensicsStore" class="hidden"></div>'}`,
  ].join("");
}
