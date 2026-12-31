import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { buildSetupGuideUrl, buildTrustInstallCommand, detectClientOs } from "../lib/certSetup.ts";
import { ApiError, coreApi } from "../store/apiClient.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";

function SecurityRow({ title, meta, right }: { readonly title: ReactNode; readonly meta?: ReactNode; readonly right?: ReactNode }) {
  return (
    <div className="wb-row">
      <div className="wb-row-main">
        <div className="wb-row-title">{title}</div>
        {meta && <div className="wb-row-meta">{meta}</div>}
      </div>
      {right}
    </div>
  );
}

export function SettingsSecuritySection({
  passwordConfigured,
  showCertTrustRow,
}: {
  readonly passwordConfigured: boolean;
  readonly showCertTrustRow: boolean;
}) {
  const { t } = useTranslation();
  const { hydrateInitial, addToast } = useWorkbenchStore();
  const [currentPw, setCurrentPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [pwSaving, setPwSaving] = useState(false);
  const [pwStatus, setPwStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (pwSaving) return;
        if (newPw.length < 6) {
          setPwStatus({ kind: "err", text: t("auth.passcodeTooShort", { min: 6 }) });
          return;
        }
        if (newPw !== confirmPw) {
          setPwStatus({ kind: "err", text: t("auth.passcodeMismatch") });
          return;
        }
        setPwSaving(true);
        setPwStatus(null);
        const op = passwordConfigured
          ? coreApi.changePassword(currentPw, newPw, confirmPw)
          : coreApi.setupPassword(newPw, confirmPw);
        void op
          .then(async () => {
            setCurrentPw("");
            setNewPw("");
            setConfirmPw("");
            const msg = passwordConfigured ? t("auth.changePasscodeSuccess") : t("auth.setupPasscodeSuccess");
            setPwStatus({ kind: "ok", text: msg });
            addToast("success", msg);
            await hydrateInitial();
          })
          .catch((err) => {
            const msg =
              err instanceof ApiError && err.status === 401
                ? t("auth.wrongCurrentPasscode")
                : err instanceof ApiError && err.status === 429
                  ? t("auth.rateLimited", { seconds: err.retryAfterSec ?? 60 })
                  : err instanceof Error
                    ? err.message
                    : t("errors.NETWORK_ERROR");
            setPwStatus({ kind: "err", text: msg });
          })
          .finally(() => setPwSaving(false));
      }}
    >
      <section id="settings-security" className="scroll-mt-4">
        <div className="wb-section-head">
          <h2 className="wb-section-title">
            {passwordConfigured ? t("auth.changePasscodeTitle") : t("auth.setupTitle")}
          </h2>
        </div>
        <div className="wb-card">
          {passwordConfigured && (
            <SecurityRow
              title={t("auth.currentPasscodeLabel")}
              right={
                <input
                  id="asd-pw-current"
                  type="password"
                  autoComplete="current-password"
                  className="wb-input wb-mono !h-[32px] w-[220px]"
                  placeholder={t("auth.currentPasscodePlaceholder")}
                  value={currentPw}
                  onChange={(e) => { setCurrentPw(e.target.value); setPwStatus(null); }}
                />
              }
            />
          )}
          <SecurityRow
            title={t("auth.newPasscodeLabel")}
            right={
              <input
                id="asd-pw-new"
                type="password"
                autoComplete="new-password"
                className="wb-input wb-mono !h-[32px] w-[220px]"
                placeholder={t("auth.newPasscodePlaceholder")}
                value={newPw}
                onChange={(e) => { setNewPw(e.target.value); setPwStatus(null); }}
              />
            }
          />
          <SecurityRow
            title={t("auth.confirmPasscodeLabel")}
            right={
              <input
                id="asd-pw-confirm"
                type="password"
                autoComplete="new-password"
                className="wb-input wb-mono !h-[32px] w-[220px]"
                placeholder={t("auth.confirmPasscodePlaceholder")}
                value={confirmPw}
                onChange={(e) => { setConfirmPw(e.target.value); setPwStatus(null); }}
              />
            }
          />
          <div className="wb-row flex-wrap gap-2">
            <div className="wb-row-main">
              {pwStatus ? (
                <div className={`text-[12px] ${pwStatus.kind === "ok" ? "text-wb-green" : "text-wb-red"}`}>
                  {pwStatus.text}
                </div>
              ) : (
                <div className="wb-row-meta">{t("auth.forgotHint")}</div>
              )}
            </div>
            <button
              type="submit"
              className="wb-pill-btn is-compact is-primary"
              disabled={pwSaving || newPw.length < 6 || !confirmPw || (passwordConfigured && !currentPw)}
            >
              {pwSaving
                ? t("common.saving")
                : passwordConfigured
                  ? t("auth.changePasscodeSubmit")
                  : t("auth.setupSubmit")}
            </button>
          </div>
          {showCertTrustRow && (
            <SecurityRow
              title={t("auth.trustCertTitle")}
              meta={t("auth.trustCertHint")}
              right={
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    className="wb-pill-btn is-compact"
                    onClick={() => {
                      const cmd = buildTrustInstallCommand(window.location, detectClientOs());
                      const done = () => addToast("success", t("auth.trustCommandCopiedToast"));
                      const fallbackCopy = () => {
                        const ta = document.createElement("textarea");
                        ta.value = cmd;
                        ta.style.position = "fixed";
                        ta.style.opacity = "0";
                        document.body.appendChild(ta);
                        ta.select();
                        document.execCommand("copy");
                        ta.remove();
                        done();
                      };
                      if (navigator.clipboard?.writeText) {
                        void navigator.clipboard.writeText(cmd).then(done, fallbackCopy);
                      } else {
                        fallbackCopy();
                      }
                    }}
                  >
                    {t("auth.copyTrustCommand")}
                  </button>
                  <a
                    href={buildSetupGuideUrl(window.location)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="wb-link-btn shrink-0"
                  >
                    {t("auth.openSetupGuideLink")}
                  </a>
                </div>
              }
            />
          )}
        </div>
      </section>
    </form>
  );
}
