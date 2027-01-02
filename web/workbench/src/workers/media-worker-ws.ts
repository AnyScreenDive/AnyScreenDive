import ReconnectingWebSocket from "reconnecting-websocket";
import { encodeRequestKeyframeControl } from "../lib/input-codec.ts";
import { parseStreamTextMessage, type WorkerToMainMessage } from "./media-worker-protocol.ts";

export interface StreamSocketHandlers {
  readonly isDisposed: () => boolean;
  readonly stopReconnectOnNormalClose: boolean;
  readonly isProtectedScreen: () => boolean;
  readonly onOpen: () => void;
  readonly onClose: () => void;
  readonly onProtectedScreen: (reason: string) => void;
  readonly onPost: (msg: WorkerToMainMessage) => void;
  readonly onBinary: (raw: ArrayBuffer | Uint8Array) => void;
  readonly onSendControl: (message: string) => void;
  readonly onTelemetryForce: () => void;
}

export function openStreamSocket(
  wsUrl: string,
  isCurrent: (socket: ReconnectingWebSocket) => boolean,
  handlers: StreamSocketHandlers,
): ReconnectingWebSocket {
  const socket = new ReconnectingWebSocket(wsUrl, undefined, {
    minReconnectionDelay: 500,
    maxReconnectionDelay: 8_000,
    reconnectionDelayGrowFactor: 1.5,
  });
  socket.binaryType = "arraybuffer";

  socket.addEventListener("open", () => {
    if (handlers.isDisposed() || !isCurrent(socket)) return;
    handlers.onOpen();
    handlers.onSendControl(encodeRequestKeyframeControl());
    handlers.onTelemetryForce();
  });

  socket.addEventListener("close", (ev) => {
    if (handlers.isDisposed() || !isCurrent(socket)) return;
    const reason = typeof ev.reason === "string" ? ev.reason.trim() : "";
    if (handlers.stopReconnectOnNormalClose && ev.code === 1000) {
      socket.close(1000, reason || "normal_close");
    }
    if (ev.code === 1011 && reason && !handlers.isProtectedScreen()) {
      handlers.onPost({ type: "error", message: reason });
    }
    handlers.onClose();
  });

  socket.addEventListener("message", (ev) => {
    if (handlers.isDisposed() || !isCurrent(socket)) return;
    if (typeof ev.data === "string") {
      const parsed = parseStreamTextMessage(ev.data);
      if (!parsed) return;
      if (parsed.kind === "generation" || parsed.kind === "visualCue") {
        handlers.onPost(parsed.message);
      } else if (parsed.kind === "protected_screen") {
        handlers.onProtectedScreen(parsed.message);
      } else {
        handlers.onPost({ type: "error", message: parsed.message });
      }
      return;
    }
    if (ev.data instanceof ArrayBuffer || ev.data instanceof Uint8Array) {
      handlers.onBinary(ev.data);
    }
  });

  return socket;
}
