import { useLayoutEffect, useRef } from "react";

export function composerPopoverLayout(top: number, bottom: number, height: number) {
  const inset = 8;
  const above = top - inset * 2;
  const below = height - bottom - inset * 2;
  const opensDown = above < 272 && below > above;
  const space = opensDown ? below : above;
  const maxHeight = Math.min(height - inset * 2, Math.max(96, space));
  return { opensDown, maxHeight, gap: inset - Math.max(0, maxHeight - space) };
}

function revealActive(list: HTMLDivElement): void {
  const active = list.querySelector<HTMLElement>("[data-active='true']");
  if (!active) return;
  const start = active.offsetTop - 4;
  const end = active.offsetTop + active.offsetHeight + 4;
  if (start < list.scrollTop) list.scrollTop = start;
  else if (end > list.scrollTop + list.clientHeight) list.scrollTop = end - list.clientHeight;
}

export function useComposerPopover(activeIndex: number) {
  const listRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const list = listRef.current;
    const popover = list?.parentElement;
    const card = popover?.parentElement;
    if (!list || !popover || !card) return;

    const place = () => {
      const { top, bottom } = card.getBoundingClientRect();
      const { opensDown, maxHeight, gap } = composerPopoverLayout(top, bottom, window.innerHeight);
      popover.style.maxHeight = `${maxHeight}px`;
      popover.style.top = opensDown ? `calc(100% + ${gap}px)` : "auto";
      popover.style.bottom = opensDown ? "auto" : `calc(100% + ${gap}px)`;
      popover.style.transformOrigin = opensDown ? "top left" : "bottom left";
      revealActive(list);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(card);
    observer.observe(list);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, []);

  useLayoutEffect(() => {
    void activeIndex;
    if (listRef.current) revealActive(listRef.current);
  }, [activeIndex]);

  return listRef;
}
