import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AnyScreenDiveOrbLogo } from "./BrandLogo.tsx";

export {
  deriveDiveHUDState,
  extractChatRunHint,
  isSameChatRunHint,
  type ChatRunHint,
  type DerivedDiveHUDState,
  type DiveHUDTranslator,
} from "./diveHudState.ts";

function ElapsedClock({ startedAtMs }: { readonly startedAtMs: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const sec = Math.max(0, Math.floor((now - startedAtMs) / 1000));
  return <span className="text-[10.5px] font-medium text-white/60 whitespace-nowrap shrink-0 wb-tabular">{sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`}</span>;
}

export interface DiveHUDProps {
  readonly intentText: string;
  readonly actionText?: string | null;
  readonly isActive: boolean;
  readonly startedAtMs?: number | null;
  readonly maxWidth?: number | string;
  readonly onStop: () => void;
}

export function DiveHUD({ intentText, actionText, isActive, startedAtMs, maxWidth = "100%", onStop }: DiveHUDProps) {
  const { t } = useTranslation();
  const act = (actionText ?? "").trim();
  const stopLabel = t("viewport.stopAutomation", "Stop AI control");
  return (
    <div
      className="inline-flex items-center gap-[7px] h-[30px] max-w-full min-w-0 px-1.5 rounded-full text-white overflow-hidden select-none bg-[#181a20]/90 border-[0.65px] border-white/16 shadow-[inset_0_0.5px_0_rgba(255,255,255,0.18),0_4px_14px_rgba(0,0,0,0.28)]"
      style={{ backdropFilter: "blur(18px) saturate(180%)", WebkitBackdropFilter: "blur(18px) saturate(180%)", maxWidth }}
      role="status"
      aria-live="polite"
      title={act ? `${intentText} · ${act}` : intentText}
    >
      <span className="relative w-[21px] h-[21px] inline-flex items-center justify-center shrink-0" aria-hidden="true">
        {isActive && <span className="wb-hud-orbit absolute inset-0 rounded-full border-[1.6px] border-white/15 border-t-[#8ee6ff] border-r-white" />}
        <AnyScreenDiveOrbLogo size={15} />
      </span>
      <span className="text-[11.5px] font-semibold wb-tabular text-white truncate min-w-0">{intentText}</span>
      {act && (
        <>
          <span className="w-px h-2.5 bg-white/25 shrink-0" aria-hidden="true" />
          <span className="text-[11.5px] font-medium text-white/80 truncate min-w-0 flex-1">{act}</span>
        </>
      )}
      {isActive && typeof startedAtMs === "number" && Number.isFinite(startedAtMs) && <ElapsedClock startedAtMs={startedAtMs} />}
      {isActive && (
        <button
          type="button"
          className="appearance-none w-[19px] h-[19px] p-0 border-0 rounded-full bg-white/20 hover:bg-[#ff453a]/85 active:scale-90 inline-flex items-center justify-center cursor-pointer shrink-0 transition-[background-color,transform] duration-150"
          onClick={onStop}
          title={stopLabel}
          aria-label={stopLabel}
        >
          <span className="w-[6.5px] h-[6.5px] rounded-[1.5px] bg-white" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
