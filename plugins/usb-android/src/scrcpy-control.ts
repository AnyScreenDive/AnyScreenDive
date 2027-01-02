import { setTimeout as delay } from "node:timers/promises";
import {
  CORE_ERROR_CODES,
  OspPluginError,
  type DeviceInputEvent,
  type PluginLogger,
} from "@anyscreendive/protocol";
import { AndroidMotionEventAction, type ScrcpyControlMessageSerializer } from "@yume-chan/scrcpy";
import { throwIfAborted, toErrorMessage } from "./errors.ts";
import {
  SCRCPY_CLIPBOARD_MAX_BYTES,
  ScrcpyDeviceMessageParser,
  androidDigitKeycode,
  androidKeyEventAction,
  capUtf8Text,
  computeScrollSegment,
  isAllDigits,
  mapPointerButton,
  mapSystemKeyWithMetaToAndroid,
  mapW3cKeyToAndroid,
  normalizePointerCoords,
  reduceTouchContact,
  segmentAsciiTextInput,
  type TouchContactState,
} from "./framing.ts";
import {
  deviceOfflineError,
  serializeClipboardPacket,
  unsupportedKeyError,
  unsupportedSystemKeyError,
} from "./input.ts";
import type { ActiveTransport } from "./scrcpy-socket.ts";

export interface DeviceClipboardSnapshot {
  readonly text: string;
  readonly updatedAtMs: number;
  readonly byteLength: number;
  readonly truncated: boolean;
  readonly source: "device_sync" | "host_write";
}

const CLIPBOARD_ACK_TIMEOUT_MS = 5_000;
const SCROLL_SWIPE_STEPS = 12;
const SCROLL_SWIPE_STEP_MS = 20;

interface ControlHost {
  readonly serial: string;
  readonly logger: PluginLogger;
  getActive(): ActiveTransport | null;
  getSize(): { readonly width: number; readonly height: number };
}

/**
 * Owns scrcpy control-channel framing, clipboard ACK tracking, touch-contact state,
 * and normalized input serialization.
 */
export class ScrcpyControlController {
  private readonly deviceMessageParser = new ScrcpyDeviceMessageParser();
  private readonly pendingClipboardAcks = new Map<
    bigint,
    { resolve: (acked: boolean) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private contact: TouchContactState = { phase: "idle", generation: 0 };
  private nextClipboardSequence = 1n;
  private deviceClipboard: DeviceClipboardSnapshot | null = null;
  private readonly host: ControlHost;

  constructor(host: ControlHost) {
    this.host = host;
  }

  getClipboard(isReady: boolean): DeviceClipboardSnapshot | null {
    return isReady && this.deviceClipboard ? { ...this.deviceClipboard } : null;
  }

  reset(releaseFrom?: ActiveTransport | null): void {
    this.deviceMessageParser.reset();
    this.clearPendingClipboardAcks();
    this.deviceClipboard = null;
    if (releaseFrom && this.contact.phase === "down") {
      this.releaseTouchBestEffort(this.contact.x, this.contact.y, releaseFrom);
    }
    this.contact = { phase: "idle", generation: this.contact.generation + 1 };
  }

  clearPendingClipboardAcks(): void {
    for (const pending of this.pendingClipboardAcks.values()) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    this.pendingClipboardAcks.clear();
  }

  requestKeyframe(transport: ActiveTransport | null): void {
    if (!transport || transport.controlSocket.destroyed) return;
    try {
      transport.controlSocket.write(transport.serializer.resetVideo());
    } catch (err) {
      this.host.logger.warn(`Failed to send resetVideo to ${this.host.serial}: ${toErrorMessage(err)}`);
    }
  }

  consumeControlBytes(chunk: Uint8Array): void {
    let messages;
    try {
      messages = this.deviceMessageParser.append(chunk);
    } catch (err) {
      this.host.logger.warn(`Resetting scrcpy device message parser for ${this.host.serial}: ${toErrorMessage(err)}`);
      return;
    }
    for (const msg of messages) {
      if (msg.type === "clipboard") {
        this.deviceClipboard = {
          text: msg.text,
          updatedAtMs: Date.now(),
          byteLength: msg.byteLength,
          truncated: msg.truncated,
          source: "device_sync",
        };
      } else if (msg.type === "ack_clipboard") {
        const pending = this.pendingClipboardAcks.get(msg.sequence);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingClipboardAcks.delete(msg.sequence);
          pending.resolve(true);
        }
      }
    }
  }

  releaseTouchBestEffort(nx: number, ny: number, transport: ActiveTransport | null = this.host.getActive()): void {
    if (!transport || transport.controlSocket.destroyed || !transport.controlSocket.writable) return;
    try {
      const { width, height } = this.host.getSize();
      const pt = normalizePointerCoords(nx, ny, width || 1080, height || 2400);
      transport.controlSocket.write(
        transport.serializer.injectTouch({
          action: AndroidMotionEventAction.Up,
          pointerId: 0n,
          pointerX: pt.x,
          pointerY: pt.y,
          videoWidth: pt.videoWidth,
          videoHeight: pt.videoHeight,
          pressure: 0,
          actionButton: 0,
          buttons: 0,
        }),
      );
    } catch {
      // Best-effort pointer release; never mask caller or teardown errors.
    }
  }

  private writeControl(bytes: Uint8Array, signal?: AbortSignal): void {
    throwIfAborted(signal);
    const active = this.host.getActive();
    if (!active || active.controlSocket.destroyed || !active.controlSocket.writable) {
      throw deviceOfflineError(this.host.serial, `Android device ${this.host.serial} scrcpy control socket is not connected`);
    }
    active.controlSocket.write(bytes);
  }

  private getSerializer(): ScrcpyControlMessageSerializer {
    const active = this.host.getActive();
    if (!active) {
      throw deviceOfflineError(this.host.serial, `Android device ${this.host.serial} scrcpy control channel is unavailable`);
    }
    return active.serializer;
  }

  private sendClipboardPacket(content: string, paste: boolean, source: "text" | "clipboard", signal?: AbortSignal): void {
    const sequence = this.nextClipboardSequence++;
    const packet = serializeClipboardPacket(this.host.serial, this.getSerializer(), { sequence, paste, content }, source);
    const timer = setTimeout(() => {
      const pending = this.pendingClipboardAcks.get(sequence);
      if (pending) {
        this.pendingClipboardAcks.delete(sequence);
        pending.resolve(false);
      }
    }, CLIPBOARD_ACK_TIMEOUT_MS);
    timer.unref?.();
    this.pendingClipboardAcks.set(sequence, {
      resolve: (acked) => {
        if (acked && this.deviceClipboard?.source === "host_write") {
          this.deviceClipboard = { ...this.deviceClipboard, updatedAtMs: Date.now() };
        }
      },
      timer,
    });
    try {
      this.writeControl(packet, signal);
    } catch (err) {
      clearTimeout(timer);
      this.pendingClipboardAcks.delete(sequence);
      throw err;
    }
    const capped = capUtf8Text(content, SCRCPY_CLIPBOARD_MAX_BYTES);
    this.deviceClipboard = { ...capped, updatedAtMs: Date.now(), source: "host_write" };
  }

  async pressKeyCode(keyCode: number, metaState: number, pauseMs: number, signal?: AbortSignal): Promise<void> {
    const ser = this.getSerializer();
    this.writeControl(
      ser.injectKeyCode({
        action: androidKeyEventAction("down"),
        keyCode: keyCode as never,
        repeat: 0,
        metaState: metaState as never,
      }),
      signal,
    );
    await delay(pauseMs, undefined, { signal });
    this.writeControl(
      ser.injectKeyCode({
        action: androidKeyEventAction("up"),
        keyCode: keyCode as never,
        repeat: 0,
        metaState: metaState as never,
      }),
      signal,
    );
  }

  async dispatchSingleInput(event: DeviceInputEvent, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    switch (event.type) {
      case "pointer": {
        if (event.action === "hover") return;
        const reduced = reduceTouchContact(this.contact, { type: event.action, x: event.x, y: event.y });
        if (!reduced.accept || reduced.action === undefined) return;
        const { width, height } = this.host.getSize();
        const coords = normalizePointerCoords(event.x, event.y, width || 1080, height || 2400);
        const pressed = event.action === "down" || event.action === "move";
        const btn = mapPointerButton(event.button);
        this.writeControl(
          this.getSerializer().injectTouch({
            action: reduced.action,
            pointerId: BigInt(event.pointerId ?? 0),
            pointerX: coords.x,
            pointerY: coords.y,
            videoWidth: coords.videoWidth,
            videoHeight: coords.videoHeight,
            pressure: pressed ? 1 : 0,
            actionButton: btn,
            buttons: pressed ? btn : 0,
          }),
          signal,
        );
        this.contact = reduced.nextState;
        return;
      }
      case "scroll": {
        if (this.contact.phase === "down") return;
        const seg = computeScrollSegment(event.x, event.y, event.deltaX, event.deltaY);
        if (!seg) return;
        await this.performSwipe(seg.nx1, seg.ny1, seg.nx2, seg.ny2, signal);
        return;
      }
      case "text": {
        if (!event.text.length) return;
        if (isAllDigits(event.text)) {
          for (const ch of event.text) {
            const keyCode = androidDigitKeycode(ch);
            if (keyCode !== null) await this.pressKeyCode(keyCode, 0, 25, signal);
          }
          return;
        }
        const asciiSegments = segmentAsciiTextInput(event.text);
        if (asciiSegments) {
          for (const seg of asciiSegments) {
            throwIfAborted(signal);
            if (seg.kind === "text") {
              this.writeControl(this.getSerializer().injectText(seg.value), signal);
            } else {
              await this.pressKeyCode(seg.keyCode, 0, 30, signal);
            }
          }
          return;
        }
        this.sendClipboardPacket(event.text, true, "text", signal);
        return;
      }
      case "key": {
        const mapped = mapW3cKeyToAndroid(event.key, event.modifiers);
        if (!mapped) throw unsupportedKeyError(this.host.serial, event.key, event.modifiers);
        const act = event.action ?? "press";
        if (act === "press") return void (await this.pressKeyCode(mapped.keyCode, mapped.metaState, 30, signal));
        this.writeControl(
          this.getSerializer().injectKeyCode({
            action: androidKeyEventAction(act),
            keyCode: mapped.keyCode as never,
            repeat: 0,
            metaState: mapped.metaState as never,
          }),
          signal,
        );
        return;
      }
      case "system_key": {
        if (event.key === "home" && this.contact.phase === "down") {
          await this.dispatchSingleInput({ type: "pointer", action: "up", x: this.contact.x, y: this.contact.y }, signal);
        }
        const mapped = mapSystemKeyWithMetaToAndroid(event.key);
        if (!mapped) throw unsupportedSystemKeyError(this.host.serial, event.key);
        await this.pressKeyCode(mapped.keyCode, mapped.metaState, 30, signal);
        return;
      }
      case "clipboard": {
        this.sendClipboardPacket(event.text, event.paste ?? true, "clipboard", signal);
        return;
      }
      case "wait": {
        await delay(Math.max(1, Math.min(10_000, Math.round(event.durationMs))), undefined, { signal });
        return;
      }
      case "resize":
        throw new OspPluginError({
          status: 400,
          errorCode: CORE_ERROR_CODES.BAD_REQUEST,
          message: `Device ${this.host.serial} does not support resize`,
        });
    }
  }

  private async performSwipe(nx1: number, ny1: number, nx2: number, ny2: number, signal?: AbortSignal): Promise<void> {
    const startGen = this.contact.generation;
    await this.dispatchSingleInput({ type: "pointer", action: "down", x: nx1, y: ny1 }, signal);
    let lastX = nx1;
    let lastY = ny1;
    let released = false;
    try {
      for (let i = 1; i <= SCROLL_SWIPE_STEPS; i++) {
        await delay(SCROLL_SWIPE_STEP_MS, undefined, { signal });
        if (this.contact.generation !== startGen + 1) {
          released = true;
          return;
        }
        const t = i / SCROLL_SWIPE_STEPS;
        lastX = nx1 + (nx2 - nx1) * t;
        lastY = ny1 + (ny2 - ny1) * t;
        const isFinal = i === SCROLL_SWIPE_STEPS;
        await this.dispatchSingleInput({ type: "pointer", action: isFinal ? "up" : "move", x: lastX, y: lastY }, signal);
        if (isFinal) released = true;
      }
    } finally {
      if (!released) {
        this.releaseTouchBestEffort(lastX, lastY);
        this.contact = reduceTouchContact(this.contact, { type: "reset" }).nextState;
      }
    }
  }
}
