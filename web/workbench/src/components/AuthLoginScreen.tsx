import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, Copy, Download, Eye, EyeOff, Globe, Lock, ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ApiError, coreApi } from "../store/apiClient.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { AnyScreenDiveOrbLogo } from "./BrandLogo.tsx";

type TrustOs = "macos" | "linux" | "windows";
const MIN_PASSCODE_LENGTH = 6;

function buildTrustCommand(os: TrustOs, caUrl: string, fingerprintSha256: string | null): string {
  const safeUrl = caUrl.replace(/'/g, "%27");
  const fp = fingerprintSha256 ? fingerprintSha256.replace(/[:\s]/g, "").toLowerCase() : "";
  const hasFp = /^[0-9a-f]{64}$/.test(fp);
  if (os === "macos") {
    const verify = hasFp ? ` && echo '${fp}  '"$TMP" | shasum -a 256 -c -` : "";
    return `TMP=$(mktemp) && curl -fsSLk '${safeUrl}' -o "$TMP"${verify} && sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$TMP"; rm -f "$TMP"`;
  }
  if (os === "linux") {
    const verify = hasFp ? ` && echo '${fp}  '"$TMP" | sha256sum -c -` : "";
    return `TMP=$(mktemp) && curl -fsSLk '${safeUrl}' -o "$TMP"${verify} && sudo install -m 0644 "$TMP" /usr/local/share/ca-certificates/anyscreendive-ca.crt && sudo update-ca-certificates; rm -f "$TMP"`;
  }
  const verify = hasFp
    ? `; if ((Get-FileHash $p -Algorithm SHA256).Hash -ine '${fp}') { Remove-Item $p; throw 'SHA-256 mismatch' }`
    : "";
  return `$p="$env:TEMP\\anyscreendive-ca.crt"; curl.exe -fsSLk '${safeUrl}' -o $p${verify}; certutil -addstore -user Root $p; Remove-Item $p`;
}

function resolveSafeCaUrl(raw: string | null): string | null {
  if (!raw || typeof window === "undefined") return null;
  try {
    const parsed = new URL(raw, window.location.origin);
    if (parsed.origin !== window.location.origin) return null;
    if (!parsed.pathname.startsWith("/tls/")) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function AuthLoginScreen() {
  const { t } = useTranslation();
  const {
    tlsEnabled,
    tlsTier,
    caAvailable,
    caCertUrl,
    caFingerprintSha256,
    setupRequired,
    language,
    setLanguage,
    hydrateInitial,
    addToast,
  } = useWorkbenchStore();

  const inputRef = useRef<HTMLInputElement | null>(null);
  const [credential, setCredential] = useState("");
  const [confirmCredential, setConfirmCredential] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [trustOs, setTrustOs] = useState<TrustOs>(() => {
    const ua = typeof navigator !== "undefined" ? navigator.userAgent.toLowerCase() : "";
    if (ua.includes("win")) return "windows";
    if (ua.includes("linux")) return "linux";
    return "macos";
  });
  const [copiedCmd, setCopiedCmd] = useState(false);

  useEffect(() => {
    inputRef.current?.focus();
  }, [setupRequired]);

  const safeCaHref = tlsEnabled && caAvailable ? resolveSafeCaUrl(caCertUrl) : null;
  const trustCmd = safeCaHref ? buildTrustCommand(trustOs, safeCaHref, caFingerprintSha256) : "";

  const handleSetupSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (credential.length < MIN_PASSCODE_LENGTH) {
      setErrorText(t("auth.passcodeTooShort", { min: MIN_PASSCODE_LENGTH }));
      return;
    }
    if (credential !== confirmCredential) {
      setErrorText(t("auth.passcodeMismatch"));
      return;
    }
    setSubmitting(true);
    setErrorText(null);
    try {
      await coreApi.setupPassword(credential, confirmCredential);
      setCredential("");
      setConfirmCredential("");
      await hydrateInitial();
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setErrorText(t("auth.rateLimited", { seconds: err.retryAfterSec ?? 60 }));
      } else if (err instanceof ApiError && err.status === 409) {
        setErrorText(t("auth.alreadyConfigured"));
        await hydrateInitial();
      } else {
        setErrorText(err instanceof Error ? err.message : t("errors.NETWORK_ERROR"));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleLoginSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = credential.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setErrorText(null);
    try {
      await coreApi.loginWithPassword(trimmed);
      setCredential("");
      await hydrateInitial();
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setErrorText(t("auth.rateLimited", { seconds: err.retryAfterSec ?? 60 }));
      } else if (err instanceof ApiError && err.status === 401) {
        setErrorText(t("auth.invalidCredential"));
      } else {
        setErrorText(err instanceof Error ? err.message : t("errors.NETWORK_ERROR"));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyCmd = async () => {
    try {
      await navigator.clipboard.writeText(trustCmd);
      setCopiedCmd(true);
      addToast("success", t("auth.commandCopied"));
      window.setTimeout(() => setCopiedCmd(false), 1600);
    } catch {
      addToast("error", t("errors.NETWORK_ERROR"));
    }
  };

  const canSubmit = setupRequired
    ? credential.length >= MIN_PASSCODE_LENGTH && confirmCredential.length > 0
    : Boolean(credential.trim());

  return (
    <div className="wb-shell !flex-col items-center justify-center p-5 text-wb-text relative overflow-y-auto">
      <button
        type="button"
        className="wb-pill-btn is-compact absolute top-4 right-4 active:scale-[0.97]"
        onClick={() => setLanguage(language === "en" ? "zh-CN" : "en")}
        aria-label={t("settings.languageLabel")}
      >
        <Globe size={12.5} />
        <span>{language === "en" ? "中文" : "EN"}</span>
      </button>

      <div
        className="wb-card w-full max-w-[420px] p-6 flex flex-col gap-5 rounded-[16px] border-[0.75px] border-wb-sep bg-wb-card"
        style={{
          boxShadow: "inset 0 0.5px 0 var(--wb-card-specular), var(--wb-shadow-modal)",
        }}
      >
        <div className="flex flex-col items-center text-center gap-2">
          <div className="w-11 h-11 rounded-[12px] flex items-center justify-center bg-wb-subtle border-[0.5px] border-wb-sep">
            <AnyScreenDiveOrbLogo size={26} />
          </div>
          <div className="flex items-center gap-2 flex-wrap justify-center">
            <h1 className="m-0 text-[18px] font-semibold tracking-[-0.02em] text-wb-text">
              {setupRequired ? t("auth.setupTitle") : t("auth.loginTitle")}
            </h1>
            {tlsEnabled && (
              <span className="wb-badge is-green">
                <Lock size={10} />
                <span>{t(`auth.tlsTier_${tlsTier}`, { defaultValue: "HTTPS" })}</span>
              </span>
            )}
          </div>
          <p className="m-0 text-[12.5px] leading-relaxed text-wb-muted max-w-[372px] text-balance">
            {setupRequired ? t("auth.setupSubtitle") : t("auth.loginSubtitle")}
          </p>
        </div>

        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => void (setupRequired ? handleSetupSubmit(e) : handleLoginSubmit(e))}
        >
          <div className="flex flex-col gap-1.5">
            <label htmlFor="asd-auth-credential" className="text-[12px] font-medium text-wb-text">
              {setupRequired ? t("auth.newPasscodeLabel") : t("auth.passcodeOrTokenLabel")}
            </label>
            <div className="relative flex items-center">
              <input
                ref={inputRef}
                id="asd-auth-credential"
                type={showSecret ? "text" : "password"}
                autoComplete={setupRequired ? "new-password" : "current-password"}
                spellCheck={false}
                className="wb-input wb-mono !h-[36px] !pr-9 w-full"
                placeholder={setupRequired ? t("auth.newPasscodePlaceholder") : t("auth.passcodePlaceholder")}
                value={credential}
                aria-invalid={Boolean(errorText)}
                onChange={(e) => {
                  setCredential(e.target.value);
                  if (errorText) setErrorText(null);
                }}
              />
              <button
                type="button"
                className="appearance-none border-0 bg-transparent p-1.5 text-wb-muted hover:text-wb-text absolute right-1 cursor-pointer rounded-md"
                aria-label={showSecret ? t("auth.hideSecret") : t("auth.showSecret")}
                onClick={() => setShowSecret((v) => !v)}
              >
                {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </div>

          {setupRequired && (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="asd-auth-confirm" className="text-[12px] font-medium text-wb-text">
                {t("auth.confirmPasscodeLabel")}
              </label>
              <div className="relative flex items-center">
                <input
                  id="asd-auth-confirm"
                  type={showConfirm ? "text" : "password"}
                  autoComplete="new-password"
                  spellCheck={false}
                  className="wb-input wb-mono !h-[36px] !pr-9 w-full"
                  placeholder={t("auth.confirmPasscodePlaceholder")}
                  value={confirmCredential}
                  aria-invalid={Boolean(errorText)}
                  onChange={(e) => {
                    setConfirmCredential(e.target.value);
                    if (errorText) setErrorText(null);
                  }}
                />
                <button
                  type="button"
                  className="appearance-none border-0 bg-transparent p-1.5 text-wb-muted hover:text-wb-text absolute right-1 cursor-pointer rounded-md"
                  aria-label={showConfirm ? t("auth.hideSecret") : t("auth.showSecret")}
                  onClick={() => setShowConfirm((v) => !v)}
                >
                  {showConfirm ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </div>
          )}

          {errorText && (
            <div
              role="alert"
              className="px-3 py-2 rounded-[9px] text-[12px] leading-snug text-wb-red bg-wb-red-soft border-[0.5px] border-wb-red-border"
            >
              {errorText}
            </div>
          )}

          <button
            type="submit"
            className="wb-pill-btn is-primary !h-[36px] w-full justify-center active:scale-[0.98]"
            disabled={submitting || !canSubmit}
          >
            <span>
              {setupRequired
                ? submitting
                  ? t("auth.settingUp")
                  : t("auth.setupSubmit")
                : submitting
                  ? t("auth.signingIn")
                  : t("auth.signIn")}
            </span>
          </button>
        </form>

        <p className="m-0 text-[11.5px] leading-relaxed text-wb-faint text-center text-balance">
          {setupRequired ? t("auth.setupRuleHint") : t("auth.forgotHint")}
        </p>

        {safeCaHref && (
          <div className="pt-4 border-t-[0.5px] border-wb-sep flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-wb-text">
                <ShieldCheck size={14} className="text-wb-green shrink-0" />
                <span>{t("auth.caTitle")}</span>
              </div>
              <a
                href={safeCaHref}
                download="anyscreendive-ca.crt"
                className="wb-pill-btn is-compact no-underline active:scale-[0.97]"
              >
                <Download size={12} />
                <span>{t("auth.caDownload")}</span>
              </a>
            </div>
            <p className="m-0 text-[11.5px] leading-relaxed text-wb-muted">
              {t("auth.caHint")}
            </p>
            {caFingerprintSha256 && (
              <div className="text-[10.5px] wb-mono text-wb-muted break-all">
                {t("auth.caFingerprintLabel", { defaultValue: "SHA-256:" })} {caFingerprintSha256}
              </div>
            )}
            <div className="flex items-center gap-1">
              {(["macos", "linux", "windows"] as const).map((os) => (
                <button
                  key={os}
                  type="button"
                  onClick={() => setTrustOs(os)}
                  className={`appearance-none border-0 px-2 py-[3px] rounded-full text-[11px] font-medium cursor-pointer transition-colors ${
                    trustOs === os
                      ? "bg-wb-accent-soft text-wb-accent-text"
                      : "bg-wb-subtle text-wb-muted hover:text-wb-text"
                  }`}
                >
                  {os === "macos" ? "macOS" : os === "linux" ? "Linux" : "Windows"}
                </button>
              ))}
            </div>
            <div className="flex items-start gap-2 p-2.5 rounded-[9px] bg-wb-subtle border-[0.5px] border-wb-sep">
              <code className="flex-1 min-w-0 text-[10.5px] leading-relaxed wb-mono whitespace-pre-wrap break-words text-wb-text select-all">
                {trustCmd}
              </code>
              <button
                type="button"
                className="wb-pill-btn is-icon-only shrink-0 active:scale-[0.96]"
                aria-label={t("auth.copyCommand")}
                onClick={() => void handleCopyCmd()}
              >
                {copiedCmd ? <Check size={12} className="text-wb-green" /> : <Copy size={12} />}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
