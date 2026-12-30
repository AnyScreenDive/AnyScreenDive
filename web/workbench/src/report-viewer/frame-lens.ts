/** Local magnification lens for a still screenshot inside the standalone replay lightbox. */

export function bindFrameLens(dialog: HTMLElement): (() => void) | undefined {
  const media = dialog.querySelector<HTMLElement>(".lb-media");
  const image = media?.querySelector<HTMLImageElement>("img");
  const toggle = dialog.querySelector<HTMLButtonElement>("#lbLens");
  if (!media || !image || !toggle) return undefined;

  const lens = document.createElement("canvas");
  lens.className = "lb-lens";
  lens.setAttribute("aria-hidden", "true");
  lens.width = lens.height = 400;
  const context = lens.getContext("2d");
  if (!context) return undefined;

  let centerX = 0.5;
  let centerY = 0.5;

  function draw(pointer?: PointerEvent): void {
    if (!lens.isConnected || !image || !image.naturalWidth || !context) return;
    const rect = image.getBoundingClientRect();
    const scale = Math.min(rect.width / image.naturalWidth, rect.height / image.naturalHeight);
    if (!scale) return;
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    const padX = (rect.width - width) / 2;
    const padY = (rect.height - height) / 2;
    if (pointer) {
      const offsetX = pointer.clientX - rect.left - padX;
      const offsetY = pointer.clientY - rect.top - padY;
      if (offsetX < 0 || offsetX > width || offsetY < 0 || offsetY > height) return;
      centerX = offsetX / width;
      centerY = offsetY / height;
    }
    const diameter = Math.min(196, width, height);
    const left = Math.max(0, Math.min(width - diameter, centerX * width - diameter / 2));
    const top = Math.max(0, Math.min(height - diameter, centerY * height - diameter / 2));
    const sourceSize = diameter / (2 * scale);
    const sourceX = (left + centerX * width) / (2 * scale);
    const sourceY = (top + centerY * height) / (2 * scale);
    context.clearRect(0, 0, lens.width, lens.height);
    context.drawImage(image, sourceX, sourceY, sourceSize, sourceSize, 0, 0, lens.width, lens.height);
    lens.style.width = lens.style.height = `${diameter}px`;
    lens.style.transform = `translate3d(${left + padX}px, ${top + padY}px, 0)`;
  }

  const resize = new ResizeObserver(() => draw());
  function setEnabled(enabled: boolean): void {
    if (!media || !image || !toggle) return;
    toggle.setAttribute("aria-pressed", String(enabled));
    toggle.classList.toggle("is-active", enabled);
    media.classList.toggle("is-zooming", enabled);
    if (enabled) {
      media.append(lens);
      resize.observe(image);
      draw();
    } else {
      lens.remove();
      resize.disconnect();
    }
  }

  const ready = () => {
    toggle.disabled = !image.naturalWidth;
  };
  image.addEventListener("load", ready);
  ready();
  toggle.addEventListener("click", () => setEnabled(!lens.isConnected));
  media.addEventListener("pointerdown", draw);
  media.addEventListener("pointermove", draw);
  toggle.addEventListener("keydown", (event) => {
    if (!lens.isConnected || !["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    const delta = event.shiftKey ? 0.01 : 0.05;
    if (event.key === "ArrowLeft") centerX = Math.max(0, centerX - delta);
    if (event.key === "ArrowRight") centerX = Math.min(1, centerX + delta);
    if (event.key === "ArrowUp") centerY = Math.max(0, centerY - delta);
    if (event.key === "ArrowDown") centerY = Math.min(1, centerY + delta);
    draw();
  });
  return () => setEnabled(false);
}
