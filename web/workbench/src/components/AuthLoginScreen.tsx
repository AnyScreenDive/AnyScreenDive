import { useEffect, useRef, useState, type FormEvent } from "react";
import { Eye, EyeOff, Globe } from "lucide-react";
import { useTranslation } from "react-i18next";
import { buildSetupGuideUrl } from "../lib/certSetup.ts";
import { ApiError, coreApi } from "../store/apiClient.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { AnyScreenDiveOrbLogo } from "./BrandLogo.tsx";

const MIN_PASSCODE_LENGTH = 6;

export function AuthLoginScreen() {
  const { t } = useTranslation();
  const {
    tlsTier,
    caAvailable,
    setupRequired,
    language,
    setLanguage,
    hydrateInitial,
  } = useWorkbenchStore();

  const inputRef = useRef<HTMLInputElement | null>(null);
  const [credential, setCredential] = useState("");
  const [confirmCredential, setConfirmCredential] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, [setupRequired]);

  const setupGuideUrl =
    caAvailable && tlsTier === "local-ca" && typeof window !== "undefined"
      ? buildSetupGuideUrl(window.location)
      : null;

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
        className="wb-card w-full max-w-[380px] p-7 flex flex-col gap-5 rounded-[18px] border-[0.75px] border-wb-sep bg-wb-card"
        style={{
          boxShadow: "inset 0 0.5px 0 var(--wb-card-specular), var(--wb-shadow-modal)",
        }}
      >
        <div className="flex flex-col items-center text-center gap-2">
          <div className="w-11 h-11 rounded-[12px] flex items-center justify-center bg-wb-subtle border-[0.5px] border-wb-sep">
            <AnyScreenDiveOrbLogo size={26} />
          </div>
          <h1 className="m-0 text-[19px] font-semibold tracking-[-0.02em] text-wb-text">
            {setupRequired ? t("auth.setupTitle") : t("auth.loginTitle")}
          </h1>
          {setupRequired && (
            <p className="m-0 text-[13px] leading-relaxed text-wb-muted text-balance">
              {t("auth.setupSubtitle")}
            </p>
          )}
        </div>

        <form
          className="flex flex-col gap-3.5"
          onSubmit={(e) => void (setupRequired ? handleSetupSubmit(e) : handleLoginSubmit(e))}
        >
          <div className="flex flex-col gap-1.5">
            <label htmlFor="asd-auth-credential" className="text-[12.5px] font-medium text-wb-text">
              {t("auth.passwordLabel")}
            </label>
            <div className="relative flex items-center">
              <input
                ref={inputRef}
                id="asd-auth-credential"
                type={showSecret ? "text" : "password"}
                autoComplete={setupRequired ? "new-password" : "current-password"}
                spellCheck={false}
                className="wb-input !h-[38px] !pr-9 w-full"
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
              <label htmlFor="asd-auth-confirm" className="text-[12.5px] font-medium text-wb-text">
                {t("auth.confirmPasscodeLabel")}
              </label>
              <div className="relative flex items-center">
                <input
                  id="asd-auth-confirm"
                  type={showConfirm ? "text" : "password"}
                  autoComplete="new-password"
                  spellCheck={false}
                  className="wb-input !h-[38px] !pr-9 w-full"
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
            className="wb-pill-btn is-primary !h-[38px] w-full justify-center text-[13.5px] font-medium active:scale-[0.98]"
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

        {setupRequired ? (
          setupGuideUrl && (
            <p className="m-0 text-[11.5px] text-wb-faint text-center">
              <a href={setupGuideUrl} className="text-wb-faint hover:text-wb-muted underline-offset-2 hover:underline">
                {t("auth.certGuidePrompt")}
              </a>
            </p>
          )
        ) : (
          <p className="m-0 text-[11.5px] leading-relaxed text-wb-faint text-center text-balance">
            {t("auth.forgotHint")}
            {setupGuideUrl && (
              <>
                {" · "}
                <a href={setupGuideUrl} className="text-wb-faint hover:text-wb-muted underline-offset-2 hover:underline">
                  {t("auth.certGuideShort")}
                </a>
              </>
            )}
          </p>
        )}
      </div>
    </div>
  );
}
