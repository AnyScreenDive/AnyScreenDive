import { useMemo } from "react";
import { inferPlatformHint } from "./aguiNormalizer";
import { ChatThread } from "./ChatThread";
import { normalizePersistedMessage } from "../lib/coreWsTransport";
import { createWebShellCapabilities, HostTransportProvider, type HostTransport } from "../transport";
import { INITIAL_STATE, type PlatformKind, type SwiftChatState } from "../types";

export interface ReadOnlyThreadReplayProps {
  readonly sessionId?: string | null;
  readonly messages: readonly Record<string, unknown>[];
  readonly platform?: PlatformKind | string;
  readonly deviceLabel?: string | null;
  readonly modelId?: string | null;
  readonly className?: string;
  readonly onOpenReport?: (runId: string) => void;
}

export function ReadOnlyThreadReplay({
  sessionId = null,
  messages,
  platform,
  deviceLabel = null,
  modelId = null,
  className,
  onOpenReport,
}: ReadOnlyThreadReplayProps) {
  const inferredPlatform = useMemo(
    () => inferPlatformHint({ platform: platform ?? null }) ?? undefined,
    [platform],
  );
  const state = useMemo<SwiftChatState>(
    () => ({
      ...INITIAL_STATE,
      activeSessionId: sessionId,
      platform: inferredPlatform,
      deviceKind: inferredPlatform === "web" ? "browser" : "mobile",
      deviceLabel,
      ...(modelId ? { piModel: modelId } : {}),
      messages: messages.map((raw, idx) => normalizePersistedMessage(raw, idx)),
    }),
    [sessionId, inferredPlatform, deviceLabel, modelId, messages],
  );

  const transport = useMemo<HostTransport>(() => {
    const noopUnsub = () => undefined;
    return {
      serial: sessionId ?? "readonly",
      mediaBaseUrl: "",
      hostKind: "web-workbench",
      isHydrated: true,
      isConnected: true,
      shell: createWebShellCapabilities(
        onOpenReport ? { openReport: (req) => onOpenReport(req.runId) } : undefined,
      ),
      connect: noopUnsub,
      disconnect: noopUnsub,
      dispatch: noopUnsub,
      subscribeState: () => noopUnsub,
      subscribeDelta: () => noopUnsub,
      subscribeComposerInsert: () => noopUnsub,
      subscribeHydrated: () => noopUnsub,
      resolveMediaUrl: (raw) => raw || "",
    };
  }, [sessionId, onOpenReport]);

  return (
    <div className={className ? `chat-root ${className}` : "chat-root"} data-host="web-workbench" data-hydrated="true">
      <HostTransportProvider transport={transport}>
        <ChatThread
          state={state}
          readOnly
          isHydrated
          initialPlatform={inferredPlatform ?? null}
          initialDeviceLabel={deviceLabel}
        />
      </HostTransportProvider>
    </div>
  );
}
