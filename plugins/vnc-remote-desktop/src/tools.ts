import { OspPluginError, toJsonSchema } from "@anyscreendive/protocol";
import { z } from "zod";
import { parseShortcut } from "./keysym-map.ts";
import type { RfbClient } from "./rfb-client.ts";
import { encodeRfbLatin1 } from "./rfb-codec.ts";

export const VNC_TOOLKIT_ID = "vnc-remote-desktop";

const ClipboardPasteArgsSchema = z.object({
  text: z.string(),
  paste: z.boolean().optional().default(true),
});

const SendShortcutArgsSchema = z.object({
  shortcut: z.string().min(1),
});

const ReconnectArgsSchema = z.object({});

export interface VncToolDefinition {
  name: string;
  description: string;
  params: Record<string, unknown>;
  timeoutMs: number;
  readOnly: boolean;
  idempotent: boolean;
  writeAction?: boolean;
}

export const VNC_TOOLKIT_MANIFEST = {
  toolkitId: VNC_TOOLKIT_ID,
  promptInstructions:
    "Use clipboard_paste for reliable text insertion, send_shortcut for key combinations such as Ctrl+Shift+T or Alt+F4, and reconnect if the remote screen appears frozen.",
  splitterHints: [
    "Use send_shortcut when the step specifies a keyboard combination",
    "Use clipboard_paste when pasting multi-line or non-ASCII text into the remote desktop",
  ],
  tools: [
    {
      name: "clipboard_paste",
      description: "Send text to the remote desktop clipboard via RFB ClientCutText and optionally press Ctrl+V",
      params: toJsonSchema(ClipboardPasteArgsSchema),
      timeoutMs: 10000,
      readOnly: false,
      idempotent: false,
      writeAction: true,
    },
    {
      name: "send_shortcut",
      description: "Send a keyboard shortcut chord (e.g. Ctrl+Shift+T, Alt+F4, Super+d) to the remote desktop",
      params: toJsonSchema(SendShortcutArgsSchema),
      timeoutMs: 10000,
      readOnly: false,
      idempotent: false,
      writeAction: true,
    },
    {
      name: "reconnect",
      description: "Disconnect and re-establish the RFB TCP session, triggering a full REFRESH batch",
      params: toJsonSchema(ReconnectArgsSchema),
      timeoutMs: 15000,
      readOnly: false,
      idempotent: true,
      writeAction: false,
    },
  ] satisfies VncToolDefinition[],
};

export interface VncToolResult {
  ok: boolean;
  summary: string;
  data?: Record<string, unknown>;
  error: string | null;
  fatal: boolean;
}

export async function executeVncTool(
  toolName: string,
  args: Record<string, unknown>,
  deps: {
    ensureClient: (signal?: AbortSignal) => Promise<RfbClient>;
    reconnect: (signal?: AbortSignal) => Promise<{ width: number; height: number }>;
  },
  signal?: AbortSignal,
): Promise<VncToolResult> {
  if (signal?.aborted) {
    return {
      ok: false,
      summary: `Tool "${toolName}" aborted before dispatch`,
      error: "ABORTED",
      fatal: false,
    };
  }

  try {
    if (toolName === "clipboard_paste") {
      const parsed = ClipboardPasteArgsSchema.safeParse(args);
      if (!parsed.success) {
        return {
          ok: false,
          summary: "Invalid clipboard_paste arguments",
          error: parsed.error.message,
          fatal: false,
        };
      }
      const { hasNonLatin1 } = encodeRfbLatin1(parsed.data.text);
      const client = await deps.ensureClient(signal);
      await client.sendClipboard(parsed.data.text, parsed.data.paste, signal);
      const warning = hasNonLatin1
        ? "Non-Latin-1 characters were replaced with '?' (RFB 3.8 ClientCutText is Latin-1 only); use text input for full Unicode."
        : undefined;
      return {
        ok: true,
        summary: `${
          parsed.data.paste
            ? `Sent ${parsed.data.text.length} chars to clipboard and pressed Ctrl+V`
            : `Sent ${parsed.data.text.length} chars to clipboard`
        }${warning ? ` (warning: ${warning})` : ""}`,
        data: {
          length: parsed.data.text.length,
          pasted: parsed.data.paste,
          ...(warning ? { warning } : {}),
        },
        error: null,
        fatal: false,
      };
    }

    if (toolName === "send_shortcut") {
      const parsed = SendShortcutArgsSchema.safeParse(args);
      if (!parsed.success) {
        return {
          ok: false,
          summary: "Invalid send_shortcut arguments",
          error: parsed.error.message,
          fatal: false,
        };
      }
      let keysyms: number[];
      try {
        keysyms = parseShortcut(parsed.data.shortcut);
      } catch (err) {
        return {
          ok: false,
          summary: "Unsupported shortcut specification",
          error: err instanceof Error ? err.message : String(err),
          fatal: false,
        };
      }
      const client = await deps.ensureClient(signal);
      await client.sendShortcut(keysyms, signal);
      return {
        ok: true,
        summary: `Sent shortcut ${parsed.data.shortcut}`,
        data: { shortcut: parsed.data.shortcut, keysymCount: keysyms.length },
        error: null,
        fatal: false,
      };
    }

    if (toolName === "reconnect") {
      const size = await deps.reconnect(signal);
      return {
        ok: true,
        summary: `Reconnected RFB session (${size.width}x${size.height})`,
        data: size,
        error: null,
        fatal: false,
      };
    }

    return {
      ok: false,
      summary: `Unknown tool "${toolName}"`,
      error: `UNKNOWN_TOOL: ${toolName}`,
      fatal: false,
    };
  } catch (err) {
    if (err instanceof OspPluginError) throw err;
    return {
      ok: false,
      summary: `VNC tool "${toolName}" failed`,
      error: err instanceof Error ? err.message : String(err),
      fatal: false,
    };
  }
}
