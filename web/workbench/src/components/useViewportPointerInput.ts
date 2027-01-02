import { useCallback, useEffect, useRef, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import {
  ActivePointerTracker,
  BINARY_INPUT,
  encodeScrollPacket,
  encodeTouchPacket,
  extractModifiers,
  mapClientPointToNormalized,
  type DeviceInputEvent,
} from "../lib/input-codec.ts";
import type { MainToWorkerMessage } from "../workers/media-worker.ts";
import { NAV_KEYS } from "./liveViewportGeometry.ts";

export interface UseViewportPointerInputOptions {
  readonly canvasRef: RefObject<HTMLCanvasElement | null>;
  readonly canvasEpoch: number;
  readonly aspectW: number;
  readonly aspectH: number;
  readonly stableLogicalW: number;
  readonly supportsHover: boolean;
  readonly supportsMouse: boolean;
  readonly isDirtyRect: boolean;
  readonly isAIActive: boolean;
  readonly onManualInterrupt?: () => void;
  readonly sendWorker: (msg: MainToWorkerMessage, transfer?: Transferable[]) => void;
  readonly sendJsonEvent: (event: DeviceInputEvent) => void;
}

function buttonName(button: number): "left" | "middle" | "right" {
  return button === 2 ? "right" : button === 1 ? "middle" : "left";
}

function releaseCaptureSafely(el: HTMLCanvasElement, pointerId: number): void {
  try {
    if (el.hasPointerCapture(pointerId)) {
      el.releasePointerCapture(pointerId);
    }
  } catch {
    /* ignore if capture was already released */
  }
}

export function useViewportPointerInput({
  canvasRef,
  canvasEpoch,
  aspectW,
  aspectH,
  stableLogicalW,
  supportsHover,
  supportsMouse,
  isDirtyRect,
  isAIActive,
  onManualInterrupt,
  sendWorker,
  sendJsonEvent,
}: UseViewportPointerInputOptions) {
  const pointerTrackerRef = useRef(new ActivePointerTracker());
  const pendingInputRef = useRef<{
    move: { kind: "json"; event: DeviceInputEvent } | { kind: "touch"; nx: number; ny: number } | null;
    hover: DeviceInputEvent | null;
    scroll: { x: number; y: number; deltaX: number; deltaY: number; isMouse: boolean } | null;
    rafId: number | null;
  }>({ move: null, hover: null, scroll: null, rafId: null });

  const releasePointers = useCallback(() => {
    pointerTrackerRef.current.releaseAll();
  }, []);

  const mapPointer = (e: PointerEvent<HTMLCanvasElement>, clamp = true) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    return mapClientPointToNormalized(e.clientX, e.clientY, rect, aspectW, aspectH, clamp);
  };

  const clearPendingMoveHover = useCallback(() => {
    const pending = pendingInputRef.current;
    pending.move = null;
    pending.hover = null;
    if (pending.rafId !== null && !pending.scroll) {
      cancelAnimationFrame(pending.rafId);
      pending.rafId = null;
    }
  }, []);

  const flushPendingInputs = useCallback(
    (skipHover = false) => {
      const pending = pendingInputRef.current;
      if (pending.rafId !== null) {
        cancelAnimationFrame(pending.rafId);
        pending.rafId = null;
      }
      const move = pending.move;
      const hover = pending.hover;
      const scroll = pending.scroll;
      pending.move = null;
      pending.hover = null;
      pending.scroll = null;
      if (move) {
        if (move.kind === "json") sendJsonEvent(move.event);
        else {
          const buf = encodeTouchPacket(BINARY_INPUT.TOUCH_ACTION_MOVE, move.nx, move.ny);
          sendWorker({ type: "sendBinary", buffer: buf }, [buf]);
        }
      } else if (!skipHover && hover) {
        sendJsonEvent(hover);
      }
      if (scroll && (scroll.deltaX !== 0 || scroll.deltaY !== 0)) {
        if (scroll.isMouse) {
          sendJsonEvent({ type: "scroll", x: scroll.x, y: scroll.y, deltaX: scroll.deltaX, deltaY: scroll.deltaY });
        } else {
          const buf = encodeScrollPacket(scroll.x, scroll.y, scroll.deltaX, scroll.deltaY);
          sendWorker({ type: "sendBinary", buffer: buf }, [buf]);
        }
      }
    },
    [sendJsonEvent, sendWorker],
  );

  const scheduleInputFlush = useCallback(() => {
    const pending = pendingInputRef.current;
    if (pending.rafId !== null) return;
    pending.rafId = requestAnimationFrame(() => flushPendingInputs());
  }, [flushPendingInputs]);

  useEffect(
    () => () => {
      const pending = pendingInputRef.current;
      if (pending.rafId !== null) {
        cancelAnimationFrame(pending.rafId);
        pending.rafId = null;
      }
      pending.move = null;
      pending.hover = null;
      pending.scroll = null;
    },
    [],
  );

  const sendPointerRelease = (nx: number, ny: number, button: number, pointerId: number) => {
    if (supportsMouse || isDirtyRect) {
      sendJsonEvent({ type: "pointer", action: "up", x: nx, y: ny, button: buttonName(button), pointerId });
    } else {
      const buf = encodeTouchPacket(BINARY_INPUT.TOUCH_ACTION_UP, nx, ny);
      sendWorker({ type: "sendBinary", buffer: buf }, [buf]);
    }
  };

  const handlePointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.focus();
    const mapped = mapPointer(e, false);
    if (!mapped || !mapped.inside) return;
    flushPendingInputs(true);
    if (isAIActive) onManualInterrupt?.();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore unsupported capture */
    }
    const ev = pointerTrackerRef.current.pointerDown(e.pointerId, mapped.nx, mapped.ny);
    if (supportsMouse || isDirtyRect) {
      sendJsonEvent({ type: "pointer", action: "down", x: ev.nx, y: ev.ny, button: buttonName(e.button), pointerId: e.pointerId });
    } else {
      const buf = encodeTouchPacket(BINARY_INPUT.TOUCH_ACTION_DOWN, ev.nx, ev.ny);
      sendWorker({ type: "sendBinary", buffer: buf }, [buf]);
    }
  };

  const handlePointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const mapped = mapPointer(e);
    if (!mapped) return;
    const tracked = pointerTrackerRef.current.pointerMove(e.pointerId, mapped.nx, mapped.ny);
    const pending = pendingInputRef.current;
    if (tracked) {
      pending.hover = null;
      pending.move =
        supportsMouse || isDirtyRect
          ? { kind: "json", event: { type: "pointer", action: "move", x: tracked.nx, y: tracked.ny, pointerId: e.pointerId } }
          : { kind: "touch", nx: tracked.nx, ny: tracked.ny };
      scheduleInputFlush();
    } else if (supportsHover) {
      pending.hover = { type: "pointer", action: "hover", x: mapped.nx, y: mapped.ny };
      scheduleInputFlush();
    }
  };

  const handlePointerUp = (e: PointerEvent<HTMLCanvasElement>) => {
    releaseCaptureSafely(e.currentTarget, e.pointerId);
    const mapped = mapPointer(e);
    const tracked = pointerTrackerRef.current.pointerUp(e.pointerId, mapped?.nx, mapped?.ny);
    if (!tracked) return;
    flushPendingInputs(true);
    sendPointerRelease(tracked.nx, tracked.ny, e.button, e.pointerId);
  };

  const handlePointerCancel = (e: PointerEvent<HTMLCanvasElement>) => {
    releaseCaptureSafely(e.currentTarget, e.pointerId);
    clearPendingMoveHover();
    const mapped = mapPointer(e);
    const tracked = pointerTrackerRef.current.pointerUp(e.pointerId, mapped?.nx, mapped?.ny);
    if (!tracked) return;
    sendPointerRelease(tracked.nx, tracked.ny, e.button, e.pointerId);
  };

  const handleWheelRef = useRef<(e: WheelEvent) => void>(() => {});
  handleWheelRef.current = (e: WheelEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const logicalW = stableLogicalW || rect.width;
    const mapped = mapClientPointToNormalized(e.clientX, e.clientY, rect, aspectW, aspectH, true);
    if (!mapped) return;
    e.preventDefault();
    const modeMul = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? Math.max(120, rect.height) : 1;
    const scale = supportsMouse && rect.width > 0 ? Math.max(1, Math.min(2.4, logicalW / rect.width)) : 1;
    const dx = e.deltaX * modeMul * scale;
    const dy = e.deltaY * modeMul * scale;
    if (dx === 0 && dy === 0) return;
    const pending = pendingInputRef.current;
    const prev = pending.scroll;
    pending.scroll = {
      x: mapped.nx,
      y: mapped.ny,
      deltaX: (prev?.deltaX ?? 0) + dx,
      deltaY: (prev?.deltaY ?? 0) + dy,
      isMouse: supportsMouse || isDirtyRect,
    };
    scheduleInputFlush();
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const listener = (ev: WheelEvent) => handleWheelRef.current(ev);
    canvas.addEventListener("wheel", listener, { passive: false });
    return () => canvas.removeEventListener("wheel", listener);
  }, [canvasRef, canvasEpoch]);

  const handleKeyDown = (e: KeyboardEvent<HTMLCanvasElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || e.key === "Process") return;
    if (e.shiftKey && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.blur();
      return;
    }
    if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta") return;
    e.preventDefault();
    e.stopPropagation();
    flushPendingInputs();
    if (isAIActive && NAV_KEYS.has(e.key)) onManualInterrupt?.();
    const lower = e.key.toLowerCase();
    if (
      lower === "v" &&
      !e.altKey &&
      !e.shiftKey &&
      ((e.metaKey && !e.ctrlKey) || (e.ctrlKey && !e.metaKey)) &&
      typeof navigator !== "undefined" &&
      navigator.clipboard?.readText
    ) {
      void navigator.clipboard.readText().then(
        (text) => {
          if (text) sendJsonEvent({ type: "clipboard", text, paste: true });
          else sendJsonEvent({ type: "key", key: "v", action: "press", modifiers: ["ctrl"] });
        },
        () => sendJsonEvent({ type: "key", key: "v", action: "press", modifiers: ["ctrl"] }),
      );
      return;
    }
    if (
      e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      (lower === "v" || lower === "c" || lower === "x" || lower === "a" || lower === "z" || lower === "y")
    ) {
      sendJsonEvent({
        type: "key",
        key: lower,
        action: "press",
        modifiers: e.shiftKey ? ["ctrl", "shift"] : ["ctrl"],
      });
      return;
    }
    const modifiers = extractModifiers(e);
    sendJsonEvent({
      type: "key",
      key: e.key,
      action: "press",
      ...(modifiers.length > 0 ? { modifiers } : {}),
    });
  };

  return {
    releasePointers,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handleKeyDown,
  };
}
