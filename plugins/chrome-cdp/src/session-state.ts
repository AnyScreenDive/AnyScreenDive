export type ProcessOwnership = "owned" | "reattached";

export interface ManagedProcessHandle<TProc> {
  readonly pid: number;
  readonly proc: TProc | null;
  readonly ownership: ProcessOwnership;
}

export interface ResizeGuard {
  readonly prevWidth: number;
  readonly prevHeight: number;
  readonly expiresAtMs: number;
}

export type SessionLifecycleState<TClient, TStack, TProc> =
  | { readonly phase: "idle" }
  | {
      readonly phase: "connecting";
      readonly promise: Promise<void>;
      readonly process: ManagedProcessHandle<TProc> | null;
      readonly cdpPort: number | null;
    }
  | {
      readonly phase: "attached";
      readonly cdpPort: number;
      readonly targetId: string;
      readonly client: TClient;
      readonly stack: TStack;
      readonly process: ManagedProcessHandle<TProc>;
      readonly screencast: "stopped" | "running";
      readonly fetch: "disabled" | "enabled";
      readonly pendingResizeGuard: ResizeGuard | null;
    }
  | { readonly phase: "closing"; readonly promise: Promise<void> }
  | { readonly phase: "closed" };

export type AttachedSessionState<TClient, TStack, TProc> = Extract<
  SessionLifecycleState<TClient, TStack, TProc>,
  { readonly phase: "attached" }
>;

export function beginConnecting<TClient, TStack, TProc>(
  state: SessionLifecycleState<TClient, TStack, TProc>,
  promise: Promise<void>,
  opts: { process?: ManagedProcessHandle<TProc> | null; cdpPort?: number | null } = {},
): SessionLifecycleState<TClient, TStack, TProc> {
  if (state.phase === "closing" || state.phase === "closed") return state;
  const fallbackProcess = state.phase === "connecting" || state.phase === "attached" ? state.process : null;
  const fallbackPort = state.phase === "connecting" || state.phase === "attached" ? state.cdpPort : null;
  return {
    phase: "connecting",
    promise,
    process: opts.process === undefined ? fallbackProcess : opts.process,
    cdpPort: opts.cdpPort === undefined ? fallbackPort : opts.cdpPort,
  };
}

export function setConnectingProcess<TClient, TStack, TProc>(
  state: SessionLifecycleState<TClient, TStack, TProc>,
  process: ManagedProcessHandle<TProc>,
  cdpPort: number | null,
): SessionLifecycleState<TClient, TStack, TProc> {
  if (state.phase !== "connecting") return state;
  return { ...state, process, cdpPort };
}

export function attachReady<TClient, TStack, TProc>(
  state: SessionLifecycleState<TClient, TStack, TProc>,
  params: {
    cdpPort: number;
    targetId: string;
    client: TClient;
    stack: TStack;
    process: ManagedProcessHandle<TProc>;
  },
): SessionLifecycleState<TClient, TStack, TProc> {
  if (state.phase !== "connecting" && state.phase !== "attached") return state;
  return {
    phase: "attached",
    cdpPort: params.cdpPort,
    targetId: params.targetId,
    client: params.client,
    stack: params.stack,
    process: params.process,
    screencast: "stopped",
    fetch: "disabled",
    pendingResizeGuard: null,
  };
}

export function patchAttached<TClient, TStack, TProc>(
  state: SessionLifecycleState<TClient, TStack, TProc>,
  patch: Partial<Pick<AttachedSessionState<TClient, TStack, TProc>, "screencast" | "fetch" | "pendingResizeGuard">>,
): SessionLifecycleState<TClient, TStack, TProc> {
  if (state.phase !== "attached") return state;
  return { ...state, ...patch };
}

export function releaseToIdle<TClient, TStack, TProc>(
  state: SessionLifecycleState<TClient, TStack, TProc>,
): SessionLifecycleState<TClient, TStack, TProc> {
  if (state.phase === "closing" || state.phase === "closed") return state;
  return { phase: "idle" };
}

export function beginClosing<TClient, TStack, TProc>(
  state: SessionLifecycleState<TClient, TStack, TProc>,
  promise: Promise<void>,
): {
  nextState: SessionLifecycleState<TClient, TStack, TProc>;
  stackToDispose: TStack | null;
  processToHandle: ManagedProcessHandle<TProc> | null;
} {
  if (state.phase === "closing" || state.phase === "closed") {
    return { nextState: state, stackToDispose: null, processToHandle: null };
  }
  return {
    nextState: { phase: "closing", promise },
    stackToDispose: state.phase === "attached" ? state.stack : null,
    processToHandle: state.phase === "attached" || state.phase === "connecting" ? state.process : null,
  };
}

export function finishClosed<TClient, TStack, TProc>(
  state: SessionLifecycleState<TClient, TStack, TProc>,
): SessionLifecycleState<TClient, TStack, TProc> {
  return state.phase === "closing" || state.phase === "closed" ? { phase: "closed" } : state;
}

export function evaluateResizeGuard(
  guard: ResizeGuard | null,
  dims: { readonly width: number; readonly height: number } | null,
  nowMs: number,
): { drop: boolean; nextGuard: ResizeGuard | null } {
  if (!guard) return { drop: false, nextGuard: null };
  if (dims && dims.width === guard.prevWidth && dims.height === guard.prevHeight && nowMs < guard.expiresAtMs) {
    return { drop: true, nextGuard: guard };
  }
  return { drop: false, nextGuard: null };
}
