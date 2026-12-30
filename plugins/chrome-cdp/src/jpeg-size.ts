import { imageSize } from "image-size";

/** Extracts image pixel dimensions from JPEG/PNG/WebP headers via `image-size`. */
export function parseImageDimensions(buf: Uint8Array): { width: number; height: number } | null {
  try {
    const res = imageSize(buf);
    return res.width > 0 && res.height > 0 ? { width: res.width, height: res.height } : null;
  } catch {
    return null;
  }
}
