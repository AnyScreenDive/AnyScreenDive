import { OspPluginError } from "@anyscreendive/protocol";
import type { Client as CdpClient } from "chrome-remote-interface";
import { buildScrollSnapshotJs, formatScrollFeedback, type ScrollContainerSnapshot } from "./dom-helpers.ts";
import {
  buildClipboardWriteJs,
  buildInsertTextIntoActiveJs,
  buildScrollFallbackJs,
} from "./iframe-dom-helpers.ts";
import type { mapDeviceInputToCdp } from "./input-map.ts";
import { withCdpTimeout } from "./process-safety.ts";

export interface SessionClipboardBuffer {
  get(): string;
  set(text: string): void;
}

export function createSessionClipboardBuffer(): SessionClipboardBuffer {
  let stagedText = "";
  return {
    get: () => stagedText,
    set: (text: string) => {
      stagedText = text;
    },
  };
}

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForAnimationFrames(client: CdpClient, timeoutMs = 250): Promise<void> {
  await withCdpTimeout(
    client.Runtime.evaluate({
      expression: "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))",
      awaitPromise: true,
    }),
    timeoutMs,
    "Runtime.scrollRaf",
  ).catch(() => {});
}

async function injectClipboardPaste(client: CdpClient, text: string): Promise<void> {
  const handled = await withCdpTimeout(
    client.Runtime.evaluate({ expression: buildInsertTextIntoActiveJs(text), returnByValue: true }),
    1_500,
    "Runtime.dispatchPaste",
  ).catch(() => null);
  if (handled?.result?.value !== true) {
    await withCdpTimeout(client.Input.insertText({ text }), 2_000, "Input.clipboardInsertText");
  }
}

export async function executeMappedCdpInput(
  client: CdpClient,
  cmds: ReturnType<typeof mapDeviceInputToCdp>,
  signal?: AbortSignal,
  onResize?: (width: number, height: number) => Promise<void>,
  onScrollFeedback?: (info: { readonly moved: boolean; readonly feedback: string }) => void,
  clipboard?: SessionClipboardBuffer,
): Promise<boolean> {
  let dispatched = false;
  for (const cmd of cmds) {
    if (signal?.aborted) throw new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Input aborted before dispatch" });
    if (cmd.kind === "cdp") {
      if (cmd.method === "Input.dispatchMouseEvent" && cmd.params.type === "mouseWheel") {
        const dx = typeof cmd.params.deltaX === "number" ? cmd.params.deltaX : 0;
        const dy = typeof cmd.params.deltaY === "number" ? cmd.params.deltaY : 0;
        const x = typeof cmd.params.x === "number" ? cmd.params.x : 0;
        const y = typeof cmd.params.y === "number" ? cmd.params.y : 0;
        const snapExpr = onScrollFeedback ? buildScrollSnapshotJs(x, y) : "";
        const before = snapExpr
          ? (((await withCdpTimeout(client.Runtime.evaluate({ expression: snapExpr, returnByValue: true }), 400, "Runtime.scrollBefore").catch(() => null))?.result?.value ?? []) as ScrollContainerSnapshot[])
          : [];
        await withCdpTimeout(
          client.Input.dispatchMouseEvent({ type: "mouseMoved", x, y } as never),
          1_000,
          "Input.mouseMoved",
        ).catch(() => {});
        const domScrollFallback = async () => {
          await withCdpTimeout(
            client.Runtime.evaluate({ expression: buildScrollFallbackJs(x, y, dx, dy), returnByValue: true }),
            1_500,
            "Runtime.scrollFallback",
          ).catch(() => {});
        };
        try {
          await withCdpTimeout(client.Input.dispatchMouseEvent(cmd.params as never), 2_000, "Input.mouseWheel");
        } catch {
          if (signal?.aborted) {
            throw new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Input aborted before scroll fallback" });
          }
          await domScrollFallback();
        }
        if (onScrollFeedback && snapExpr) {
          await waitForAnimationFrames(client, 250);
          let after = ((await withCdpTimeout(client.Runtime.evaluate({ expression: snapExpr, returnByValue: true }), 400, "Runtime.scrollAfter").catch(() => null))?.result?.value ?? []) as ScrollContainerSnapshot[];
          if (Array.isArray(before) && Array.isArray(after) && (before.length || after.length)) {
            let fb = formatScrollFeedback(before, after, x, y, dx, dy);
            if (!fb.moved && fb.feedback.includes("wheel_no_effect") && !signal?.aborted) {
              await domScrollFallback();
              await waitForAnimationFrames(client, 200);
              after = ((await withCdpTimeout(client.Runtime.evaluate({ expression: snapExpr, returnByValue: true }), 400, "Runtime.scrollAfterFallback").catch(() => null))?.result?.value ?? []) as ScrollContainerSnapshot[];
              fb = formatScrollFeedback(before, after, x, y, dx, dy);
            }
            onScrollFeedback(fb);
          }
        }
      } else if (cmd.method === "Input.dispatchMouseEvent" && cmd.params.type === "mousePressed") {
        const mx = typeof cmd.params.x === "number" ? cmd.params.x : 0;
        const my = typeof cmd.params.y === "number" ? cmd.params.y : 0;
        const modifiers = typeof cmd.params.modifiers === "number" ? cmd.params.modifiers : 0;
        await withCdpTimeout(
          client.Input.dispatchMouseEvent({ type: "mouseMoved", x: mx, y: my, modifiers } as never),
          1_000,
          "Input.mouseMovedBeforePress",
        ).catch(() => {});
        await client.send(cmd.method as Parameters<CdpClient["send"]>[0], cmd.params as never);
      } else if (cmd.method === "Input.dispatchKeyEvent" && cmd.params.type === "keyDown") {
        const keyStr = typeof cmd.params.key === "string" ? cmd.params.key.toLowerCase() : "";
        const mods = typeof cmd.params.modifiers === "number" ? cmd.params.modifiers : 0;
        const isPasteKey =
          keyStr === "paste" || (keyStr === "v" && (mods & (2 | 4)) !== 0 && (mods & 1) === 0);
        const stagedText = clipboard?.get() ?? "";
        if (isPasteKey && stagedText.length > 0) {
          // Skip native keyDown paste accelerator (Chromium pastes from system clipboard even without `commands`)
          // so staged clipboard text is injected exactly once via ClipboardEvent + DOM insertion.
          await injectClipboardPaste(client, stagedText);
        } else {
          await client.send(cmd.method as Parameters<CdpClient["send"]>[0], cmd.params as never);
        }
      } else {
        await client.send(cmd.method as Parameters<CdpClient["send"]>[0], cmd.params as never);
      }
      dispatched = true;
    } else if (cmd.kind === "history_back" || cmd.kind === "history_forward") {
      const hist = await client.Page.getNavigationHistory();
      const target = hist.entries[hist.currentIndex + (cmd.kind === "history_forward" ? 1 : -1)];
      if (target) await client.Page.navigateToHistoryEntry({ entryId: target.id });
      dispatched = true;
    } else if (cmd.kind === "clipboard") {
      clipboard?.set(cmd.text);
      if (cmd.paste) {
        if (cmd.text) await injectClipboardPaste(client, cmd.text);
      } else {
        await withCdpTimeout(
          client.Runtime.evaluate({ expression: buildClipboardWriteJs(cmd.text), awaitPromise: true, returnByValue: true }),
          1_000,
          "Runtime.clipboardWrite",
        ).catch(() => {});
      }
      dispatched = true;
    } else if (cmd.kind === "resize" && onResize) {
      await onResize(cmd.width, cmd.height);
      dispatched = true;
    } else if (cmd.kind === "wait") {
      await delayWithAbort(cmd.durationMs, signal);
      if (signal?.aborted) {
        throw new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Input aborted during wait" });
      }
      dispatched = true;
    }
  }
  return dispatched;
}
