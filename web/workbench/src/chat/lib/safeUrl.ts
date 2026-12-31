const allowedPaths = ["/runs/", "/chat-media/", "/api/v1/reports/"];
const localOrigin = "https://workbench.invalid";

export function safeChatUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (Array.from(raw).some((ch) => ch.charCodeAt(0) <= 32 || ch === "\\")) return null;
  if (/^https?:\/\/[^/]/i.test(raw)) return URL.canParse(raw) ? raw : null;
  if (!allowedPaths.some((prefix) => raw.startsWith(prefix))) return null;

  const parsed = new URL(raw, localOrigin);
  const path = parsed.pathname;
  if (/%(?:2f|5c)/i.test(path)) return null;
  return allowedPaths.some((prefix) => path.startsWith(prefix)) ? raw : null;
}

const RASTER_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

export function safeImageUrl(value: unknown): string | null {
  const chatUrl = safeChatUrl(value);
  if (chatUrl) return chatUrl;
  if (typeof value !== "string") return null;
  const raw = value.trim();
  return RASTER_DATA_URL_RE.test(raw) ? raw : null;
}
