import { safeChatUrl } from "./safeUrl.ts";
import type { ChatAction, ChatCoreAction, HostShellAction, PlatformKind, SwiftChatState, SwiftStreamDelta } from "../types";

export type HostKind = "web-workbench";
export type ToastLevel = "info" | "success" | "error";
export interface PickImageOptions { multiple?: boolean; accept?: string }
export interface OpenReportRequest {
  runId: string;
  url: string;
  /** @deprecated Prefer `runId` and `url`; avoid depending on server host filesystem paths. */
  runDirectoryPath?: string;
}

export interface HostShellCapabilities {
  openExternal(url: string): void;
  revealInFinder(path: string): void;
  copyText(text: string, toast?: string): Promise<boolean> | boolean | void;
  pickImage(options?: PickImageOptions): Promise<File[]>;
  notify(level: ToastLevel, message: string): void;
  openReport(req: OpenReportRequest): void;
  openURL(url: string): void;
  openSettings(): void;
  exportTranscript(markdown?: string): void;
  toast(level: ToastLevel, message: string): void;
  ready?(): void;
}

export interface HostTransport {
  readonly serial: string;
  readonly mediaBaseUrl: string;
  readonly hostKind: HostKind;
  readonly shell: HostShellCapabilities;
  readonly isHydrated: boolean;
  readonly isConnected?: boolean;
  connect(): void;
  disconnect(): void;
  dispatch(action: ChatAction): void;
  subscribeState(listener: (state: SwiftChatState) => void): () => void;
  subscribeDelta(listener: (delta: SwiftStreamDelta) => void): () => void;
  subscribeComposerInsert(listener: (text: string) => void): () => void;
  subscribeHydrated?(listener: (hydrated: boolean) => void): () => void;
  resolveMediaUrl(rawUrl: string): string;
}

export const CORE_ACTION_TYPES: ReadonlySet<ChatCoreAction["type"]> = new Set([
  "send", "sendPrompt", "retryTurn", "steer", "enqueueFollowUp", "editFollowUp", "removeFollowUp", "moveFollowUp",
  "submitAskUser", "compactContext", "compactSession", "setModel", "setPiModel",
  "setThinkingLevel", "setPiThinkingLevel", "stop", "newSession", "setUsePiHarness", "setBackend",
  "jsError", "perfSample",
]);

export const SHELL_ACTION_TYPES: ReadonlySet<HostShellAction["type"]> = new Set([
  "ready", "openReport", "openURL", "openExternal", "revealInFinder", "copyText",
  "openSettings", "exportTranscript", "toast",
]);

export const isCoreAction = (a: ChatAction): a is ChatCoreAction => CORE_ACTION_TYPES.has(a.type as ChatCoreAction["type"]);
export const isShellAction = (a: ChatAction): a is HostShellAction => SHELL_ACTION_TYPES.has(a.type as HostShellAction["type"]);

export function dispatchToShell(shell: HostShellCapabilities, action: HostShellAction): void {
  if ((action.type === "openURL" || action.type === "openExternal" || action.type === "openReport") &&
    !safeChatUrl(action.url)) return;
  const forwarded = postToEmbedHost(action);
  switch (action.type) {
    case "ready": shell.ready?.(); return;
    case "openReport": if (!forwarded) shell.openReport(action); return;
    case "openURL": if (!forwarded) shell.openURL(action.url); return;
    case "openExternal": if (!forwarded) shell.openExternal(action.url); return;
    case "revealInFinder": shell.revealInFinder(action.path); return;
    case "copyText": void shell.copyText(action.text, action.toast); return;
    case "openSettings": if (!forwarded) shell.openSettings(); return;
    case "exportTranscript": if (!forwarded) shell.exportTranscript(action.markdown); return;
    case "toast": shell.notify(action.level, action.message); return;
  }
}

declare global {
  interface Window {
    __ANYSCREENDIVE_HOST__?: { postMessage(action: unknown): void };
  }
}

const emitEvent = (name: string, detail?: unknown) => {
  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    try { window.dispatchEvent(new CustomEvent(name, { detail })); } catch {}
  }
};

const postToEmbedHost = (action: HostShellAction): boolean => {
  const host = typeof window !== "undefined" ? window.__ANYSCREENDIVE_HOST__ : undefined;
  if (typeof host?.postMessage !== "function") return false;
  try { host.postMessage(action); } catch {}
  return true;
};

function triggerFilePicker(options?: PickImageOptions): Promise<File[]> {
  if (typeof document === "undefined" || !document.body) return Promise.resolve([]);
  return new Promise((resolve) => {
    const input = Object.assign(document.createElement("input"), {
      type: "file", accept: options?.accept ?? "image/png,image/jpeg,image/webp", multiple: options?.multiple ?? true,
    });
    input.style.display = "none";
    let done = false;
    const finish = (files: File[]) => {
      if (!done) { done = true; input.remove(); resolve(files); }
    };
    input.addEventListener("change", () => finish(Array.from(input.files ?? [])));
    input.addEventListener("cancel", () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

export function createWebShellCapabilities(overrides: Partial<HostShellCapabilities> = {}): HostShellCapabilities {
  const notify = overrides.notify ?? overrides.toast ?? ((level: ToastLevel, message: string) => emitEvent("anyscreendive:chat-toast", { level, message }));
  const openExternal = (url: string) => {
    const safeUrl = safeChatUrl(url);
    if (!safeUrl) return;
    if (overrides.openExternal) overrides.openExternal(safeUrl);
    else if (typeof window !== "undefined") window.open(safeUrl, "_blank", "noopener,noreferrer");
  };
  const copyText = overrides.copyText ?? (async (text: string, toastMsg?: string) => {
    if (!text) return false;
    let ok = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {}
    if (!ok && typeof document !== "undefined" && document.body) {
      const ta = Object.assign(document.createElement("textarea"), { value: text, readOnly: true });
      ta.style.cssText = "position:fixed;opacity:0;pointer-events:none";
      document.body.appendChild(ta);
      ta.select();
      try { ok = typeof document.execCommand === "function" && document.execCommand("copy"); } catch {} finally { ta.remove(); }
    }
    if (ok && toastMsg) notify("success", toastMsg);
    return ok;
  });
  const exportTranscript = overrides.exportTranscript ?? ((markdown?: string) => {
    if (typeof document === "undefined" || typeof Blob === "undefined" || !markdown) return;
    const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
    const a = Object.assign(document.createElement("a"), {
      href: url, download: `anyscreendive-chat-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.md`,
    });
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  return {
    openExternal,
    openURL: (url) => {
      const safeUrl = safeChatUrl(url);
      if (safeUrl) (overrides.openURL ?? openExternal)(safeUrl);
    },
    openReport: (req) => {
      const url = safeChatUrl(req.url);
      if (!url) return;
      if (postToEmbedHost({ ...req, type: "openReport", url })) return;
      if (overrides.openReport) overrides.openReport({ ...req, url });
      else openExternal(url);
    },
    revealInFinder: overrides.revealInFinder ?? ((p) => emitEvent("anyscreendive:reveal-in-finder", { path: p })),
    copyText, pickImage: overrides.pickImage ?? triggerFilePicker, notify, toast: notify,
    openSettings: () => {
      if (postToEmbedHost({ type: "openSettings" })) return;
      if (overrides.openSettings) overrides.openSettings();
      else emitEvent("anyscreendive:open-settings");
    },
    exportTranscript: (markdown) => {
      if (!postToEmbedHost({ type: "exportTranscript", markdown })) exportTranscript(markdown);
    },
    ready: overrides.ready,
  };
}

export interface StandaloneHostConfig {
  serial: string; hostKind: HostKind; theme?: "light" | "dark"; baseUrl: string;
  platform?: PlatformKind; deviceKind?: "mobile" | "browser" | "desktop"; deviceLabel?: string;
}

const PLATFORM_MAP: Record<string, PlatformKind> = {
  web: "web", browser: "web", chrome: "web", cdp: "web",
  ios: "ios", iphone: "ios", ipad: "ios",
  harmony: "harmony", harmonyos: "harmony", ohos: "harmony", android: "android",
  desktop: "desktop", vnc: "desktop",
};

export function detectStandaloneHostConfig(search?: string): StandaloneHostConfig {
  const hash = typeof window !== "undefined" ? (window.location?.hash ?? "") : "";
  const hashQuery = hash.includes("?") ? hash.slice(hash.indexOf("?")) : "";
  const raw = search ?? (hashQuery || (typeof window !== "undefined" ? (window.location?.search ?? "") : ""));
  const p = new URLSearchParams(raw.startsWith("?") ? raw : `?${raw}`);
  const serial = (p.get("serial") ?? "").trim();
  const rawTheme = (p.get("theme") ?? "").trim().toLowerCase();
  const theme = rawTheme === "dark" ? "dark" : rawTheme === "light" ? "light" : undefined;
  const baseUrl = (p.get("baseUrl") ?? "").trim().replace(/\/+$/, "");
  const platform: PlatformKind | undefined = PLATFORM_MAP[(p.get("platform") ?? "").trim().toLowerCase()];
  const deviceKind: "mobile" | "browser" | "desktop" | undefined = platform === "web" ? "browser" : platform === "desktop" ? "desktop" : platform ? "mobile" : undefined;
  const deviceLabel = (p.get("label") ?? p.get("deviceLabel") ?? "").trim() || undefined;
  return {
    serial, hostKind: "web-workbench", theme, baseUrl,
    ...(platform ? { platform } : {}), ...(deviceKind ? { deviceKind } : {}), ...(deviceLabel ? { deviceLabel } : {}),
  };
}
