import { Globe } from "lucide-react";

const GRADIENTS = [
  "linear-gradient(135deg, #4f8ef7 0%, #2563eb 100%)",
  "linear-gradient(135deg, #34c759 0%, #15803d 100%)",
  "linear-gradient(135deg, #af52de 0%, #7e22ce 100%)",
  "linear-gradient(135deg, #ff9500 0%, #c2410c 100%)",
  "linear-gradient(135deg, #ff3b30 0%, #be123c 100%)",
  "linear-gradient(135deg, #0ea5e9 0%, #0369a1 100%)",
] as const;

function hashIndex(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i += 1) {
    h = (h * 31 + name.charCodeAt(i)) >>> 0;
  }
  return h % GRADIENTS.length;
}

function initialForName(name: string): string {
  const clean = name.trim();
  if (!clean) return "P";
  const first = [...clean][0] ?? "P";
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}

export interface ProfileAvatarBadgeProps {
  readonly name: string;
  readonly avatarDataUrl?: string | null;
  readonly size?: number;
  readonly showChromeBadge?: boolean;
  readonly className?: string;
}

export function ProfileAvatarBadge({
  name,
  avatarDataUrl,
  size = 20,
  showChromeBadge = false,
  className = "",
}: ProfileAvatarBadgeProps) {
  const isSafeImg =
    typeof avatarDataUrl === "string" &&
    /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(avatarDataUrl);
  const badgeSize = Math.max(12, Math.round(size * 0.44));
  const fontSize = Math.max(9, Math.round(size * 0.48));

  return (
    <span
      className={`relative inline-flex items-center justify-center shrink-0 select-none ${className}`}
      style={{ width: size, height: size }}
    >
      {isSafeImg ? (
        <img
          src={avatarDataUrl}
          alt=""
          draggable={false}
          className="w-full h-full rounded-full object-cover ring-1 ring-black/10 dark:ring-white/15"
        />
      ) : (
        <span
          aria-hidden="true"
          className="w-full h-full rounded-full inline-flex items-center justify-center text-white font-semibold ring-1 ring-black/10 dark:ring-white/15"
          style={{ background: GRADIENTS[hashIndex(name)], fontSize, lineHeight: 1 }}
        >
          {initialForName(name)}
        </span>
      )}
      {showChromeBadge && (
        <span
          aria-hidden="true"
          className="absolute -right-[2px] -bottom-[2px] rounded-full inline-flex items-center justify-center bg-wb-card text-wb-accent ring-1 ring-wb-sep shadow-xs"
          style={{ width: badgeSize, height: badgeSize }}
        >
          <Globe size={Math.max(8, Math.round(badgeSize * 0.68))} />
        </span>
      )}
    </span>
  );
}
