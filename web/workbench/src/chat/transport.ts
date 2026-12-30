import { createContext, createElement, useContext, type ReactNode } from "react";
import type { ChatAction } from "./types";
import {
  createWebShellCapabilities,
  dispatchToShell,
  isShellAction,
  type HostShellCapabilities,
  type HostTransport,
} from "./lib/hostShell";

export * from "./lib/hostShell";
export * from "./lib/coreWsTransport";
export { ChatStore, type ChatStoreSnapshot } from "./lib/chatStore";

const noopUnsub = () => () => undefined;

function createFallbackTransport(): HostTransport {
  const shell = createWebShellCapabilities();
  return {
    serial: "",
    mediaBaseUrl: "",
    hostKind: "web-workbench",
    shell,
    isHydrated: false,
    connect: () => undefined,
    disconnect: () => undefined,
    dispatch: (action: ChatAction) => {
      if (isShellAction(action)) dispatchToShell(shell, action);
    },
    subscribeState: noopUnsub,
    subscribeDelta: noopUnsub,
    subscribeComposerInsert: noopUnsub,
    resolveMediaUrl: (rawUrl: string) => rawUrl,
  };
}

const HostTransportContext = createContext<HostTransport>(createFallbackTransport());

export function HostTransportProvider({
  transport,
  children,
}: {
  transport: HostTransport;
  children: ReactNode;
}) {
  return createElement(HostTransportContext.Provider, { value: transport }, children);
}

export const useHostTransport = (): HostTransport => useContext(HostTransportContext);
export const useHostShell = (): HostShellCapabilities => useContext(HostTransportContext).shell;
