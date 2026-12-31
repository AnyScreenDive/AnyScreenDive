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

export function matchesViewportAspect(
  image: { width: number; height: number },
  width: number,
  height: number,
): boolean {
  return Math.abs(image.width * height - image.height * width) <= Math.max(width, height);
}
