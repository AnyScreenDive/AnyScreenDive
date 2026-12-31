export type CertClientOs = "macos" | "windows" | "linux";
export type CertQueryMarker = "bypass" | "trusted";

export const CERT_BYPASS_KEY = "anyscreendive.cert.bypass";
export const CERT_BYPASS_DISMISSED_KEY = "anyscreendive.cert.bypass.dismissed";
const CERT_CHANGE_EVENT = "anyscreendive:cert-setup-change";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getStorage(override?: StorageLike | null): StorageLike | null {
  if (override !== undefined) return override;
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function notifyChange(win: Pick<Window, "dispatchEvent"> | undefined): void {
  try {
    win?.dispatchEvent(new Event(CERT_CHANGE_EVENT));
  } catch {
    // Ignore non-DOM runtimes.
  }
}

export function consumeCertQueryMarker(
  win: {
    location: Pick<Location, "pathname" | "search" | "hash">;
    history: Pick<History, "state" | "replaceState">;
    dispatchEvent?: Window["dispatchEvent"];
  },
  storageOverride?: StorageLike | null,
): CertQueryMarker | null {
  const params = new URLSearchParams(win.location.search);
  const raw = params.get("cert");
  const marker: CertQueryMarker | null = raw === "bypass" || raw === "trusted" ? raw : null;
  if (!marker) return null;

  const storage = getStorage(storageOverride);
  if (marker === "bypass") {
    storage?.setItem(CERT_BYPASS_KEY, "1");
    storage?.removeItem(CERT_BYPASS_DISMISSED_KEY);
  } else {
    storage?.removeItem(CERT_BYPASS_KEY);
    storage?.removeItem(CERT_BYPASS_DISMISSED_KEY);
  }

  params.delete("cert");
  const qs = params.toString();
  win.history.replaceState(win.history.state, "", `${win.location.pathname}${qs ? `?${qs}` : ""}${win.location.hash}`);
  notifyChange(win as Pick<Window, "dispatchEvent">);
  return marker;
}

export function shouldShowCertBypassBanner(
  opts: { readonly tlsTier: string; readonly caAvailable: boolean; readonly embedMode: boolean },
  storageOverride?: StorageLike | null,
): boolean {
  if (opts.embedMode || opts.tlsTier !== "local-ca" || !opts.caAvailable) return false;
  const storage = getStorage(storageOverride);
  return storage?.getItem(CERT_BYPASS_KEY) === "1" && storage?.getItem(CERT_BYPASS_DISMISSED_KEY) !== "1";
}

export function dismissCertBypassBanner(
  storageOverride?: StorageLike | null,
  win?: Pick<Window, "dispatchEvent">,
): void {
  getStorage(storageOverride)?.setItem(CERT_BYPASS_DISMISSED_KEY, "1");
  notifyChange(win ?? (typeof window !== "undefined" ? window : undefined));
}

export function subscribeCertBypassChange(cb: () => void, win: Window | undefined = typeof window !== "undefined" ? window : undefined): () => void {
  if (!win) return () => {};
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === CERT_BYPASS_KEY || e.key === CERT_BYPASS_DISMISSED_KEY) cb();
  };
  win.addEventListener("storage", onStorage);
  win.addEventListener(CERT_CHANGE_EVENT, cb);
  return () => {
    win.removeEventListener("storage", onStorage);
    win.removeEventListener(CERT_CHANGE_EVENT, cb);
  };
}

export function buildSetupGuideUrl(loc: Pick<Location, "host">): string {
  return `http://${loc.host}/setup`;
}

export function detectClientOs(ua: string = typeof navigator !== "undefined" ? navigator.userAgent : ""): CertClientOs {
  const lower = ua.toLowerCase();
  if (lower.includes("win")) return "windows";
  if (lower.includes("linux")) return "linux";
  return "macos";
}

export function buildTrustInstallCommand(loc: Pick<Location, "host">, os: CertClientOs): string {
  return os === "windows"
    ? `irm http://${loc.host}/tls/trust.ps1 | iex`
    : `curl -fsSL http://${loc.host}/tls/trust.sh | bash`;
}
