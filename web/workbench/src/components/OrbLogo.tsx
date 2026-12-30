import { Globe, Monitor, Smartphone } from "lucide-react";

const ORB_PATH_D =
  Array.from({ length: 97 }, (_, i) => {
    const th = (i / 96) * Math.PI * 2;
    const r = (28 / 1.095) * (1 + 0.095 * Math.cos(8 * th));
    return `${i === 0 ? "M" : "L"}${(32 + Math.cos(th) * r).toFixed(2)} ${(32 + Math.sin(th) * r).toFixed(2)}`;
  }).join(" ") + " Z";

export function AnyScreenDiveOrbLogo({ size = 24 }: { readonly size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" className="shrink-0 block">
      <defs>
        <radialGradient id="wbOrbGrad" cx="36%" cy="28%" r="68%">
          <stop offset="0%" stopColor="#b8f5ff" />
          <stop offset="48%" stopColor="#2eadff" />
          <stop offset="100%" stopColor="#055cdb" />
        </radialGradient>
        <linearGradient id="wbOrbStroke" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.9" />
          <stop offset="100%" stopColor="#85e0ff" stopOpacity="0.3" />
        </linearGradient>
      </defs>
      <path d={ORB_PATH_D} fill="url(#wbOrbGrad)" stroke="url(#wbOrbStroke)" strokeWidth="2.2" />
      <path d="M20.2 20.2 L44.3 29.7 L33.4 33.6 L29.5 44.5 Z" fill="#ffffff" fillOpacity="0.96" />
    </svg>
  );
}

export const BrandLogo = AnyScreenDiveOrbLogo;

export function LiveStatusDot({ color, isActive = false }: { readonly color: string; readonly isActive?: boolean }) {
  return (
    <span className="relative inline-flex items-center justify-center w-[13.3px] h-[13.3px] shrink-0" aria-hidden="true">
      {isActive && <span className="absolute w-[13.3px] h-[13.3px] rounded-full opacity-25" style={{ background: color }} />}
      <span className="relative w-[7px] h-[7px] rounded-full" style={{ background: color }} />
    </span>
  );
}

export function BrandSquircleIcon({
  platform,
  size = 36,
  radius = 9,
}: {
  readonly platform: string;
  readonly model?: string | null;
  readonly size?: number;
  readonly radius?: number;
}) {
  const norm = platform.toLowerCase();
  const isWeb = norm === "web" || norm === "chrome" || norm === "browser";
  const isDesktop = norm === "desktop" || norm === "vnc" || norm === "linux";
  const Icon = isWeb ? Globe : isDesktop ? Monitor : Smartphone;
  const tone = isWeb
    ? "bg-wb-accent-soft text-wb-accent border-wb-accent/20"
    : isDesktop
      ? "bg-wb-purple-soft text-wb-purple border-wb-purple/20"
      : "bg-wb-green-soft text-wb-green border-wb-green/20";
  return (
    <span
      className={`inline-flex items-center justify-center shrink-0 border-[0.5px] ${tone}`}
      style={{ width: size, height: size, borderRadius: radius }}
    >
      <Icon size={Math.round(size * 0.5)} strokeWidth={1.9} />
    </span>
  );
}

export function PlatformBadge({ platform }: { readonly platform: string }) {
  return <BrandSquircleIcon platform={platform} size={34} radius={9} />;
}
