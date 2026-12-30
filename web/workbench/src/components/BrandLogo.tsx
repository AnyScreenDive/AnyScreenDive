import { Globe, Monitor, Smartphone } from "lucide-react";

export function BrandLogo({ size = 22 }: { readonly size?: number }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width={size} height={size} className="shrink-0" aria-hidden="true">
      <defs>
        <linearGradient id="asdLogoGrad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#38bdf8" />
          <stop offset="100%" stopColor="#007aff" />
        </linearGradient>
      </defs>
      <rect x="4" y="8" width="56" height="48" rx="14" fill="url(#asdLogoGrad)" />
      <rect x="12" y="16" width="40" height="32" rx="7" fill="#0f172a" fillOpacity="0.24" />
      <path d="M21 25 L43 32 L31.5 35.8 L28 43.5 Z" fill="#ffffff" />
    </svg>
  );
}

export function LiveStatusDot({ color, isActive }: { readonly color: string; readonly isActive?: boolean }) {
  return (
    <span
      className={`inline-block w-[7px] h-[7px] rounded-full shrink-0 ${isActive ? "shadow-[0_0_0_2.5px_rgba(50,215,75,0.2)]" : ""}`}
      style={{ backgroundColor: color }}
      aria-hidden="true"
    />
  );
}

export function PlatformBadge({ platform }: { readonly platform: string }) {
  const norm = platform.toLowerCase();
  const Icon = norm === "web" ? Globe : norm === "desktop" ? Monitor : Smartphone;
  const bg =
    norm === "web"
      ? "bg-wb-accent-soft text-wb-accent"
      : norm === "desktop"
        ? "bg-wb-purple-soft text-wb-purple"
        : "bg-wb-green-soft text-wb-green";
  return (
    <span className={`w-8 h-8 rounded-[9px] inline-flex items-center justify-center shrink-0 ${bg}`}>
      <Icon size={16} strokeWidth={1.9} />
    </span>
  );
}
