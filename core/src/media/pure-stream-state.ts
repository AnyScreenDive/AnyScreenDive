import { VIDEO_FRAME_HEADER, type DecodedFrameHeader } from "@anyscreendive/protocol";

export const STREAM_LIMITS = {
  HIGH_WATER_BYTES: VIDEO_FRAME_HEADER.BACKPRESSURE_HIGH_WATER_BYTES, // 512 KiB
  LOW_WATER_BYTES: VIDEO_FRAME_HEADER.BACKPRESSURE_LOW_WATER_BYTES, // 128 KiB
  TILE_LOG_MAX_BYTES: VIDEO_FRAME_HEADER.TILE_LOG_MAX_BYTES, // 4 MiB
  TILE_LOG_MAX_TILES: VIDEO_FRAME_HEADER.TILE_LOG_MAX_TILES, // 600
  GOP_MAX_BYTES: 4 * 1024 * 1024,
  GOP_MAX_DELTAS: 120,
  KEYFRAME_THROTTLE_MS: 1_000,
  LAG_BACKOFF_MAX_MS: 8_000,
} as const;

export type ViewerGateState =
  | { readonly phase: "synced"; readonly lagCount: number; readonly nextRefreshRequestAtMs: number }
  | {
      readonly phase: "awaiting";
      readonly receivingRefresh: boolean;
      readonly lagCount: number;
      readonly nextRefreshRequestAtMs: number;
    };

export interface StreamViewerState {
  readonly id: string;
  readonly bufferedAmount: number;
  readonly gate: ViewerGateState;
}

export interface StreamHubState {
  readonly width: number;
  readonly height: number;
  readonly sessionPacket: Uint8Array | null;
  readonly configPacket: Uint8Array | null;
  readonly keyframePacket: Uint8Array | null;
  readonly deltas: readonly Uint8Array[];
  readonly gopBytes: number;
  readonly gopTruncated: boolean;
  readonly latestJpegPacket: Uint8Array | null;
  readonly tileLog: readonly Uint8Array[];
  readonly tileLogBytes: number;
  readonly tileLogTruncated: boolean;
  readonly refreshInProgress: boolean;
  readonly lastKeyframeRequestAtMs: number;
  readonly viewers: Readonly<Record<string, StreamViewerState>>;
}

export type StreamHubEvent =
  | { readonly type: "frame"; readonly header: DecodedFrameHeader; readonly rawPacket: Uint8Array; readonly nowMs: number }
  | {
      readonly type: "viewer_joined";
      readonly viewerId: string;
      readonly bufferedAmount: number;
      readonly nowMs: number;
      readonly hasUpstream?: boolean;
    }
  | { readonly type: "viewer_left"; readonly viewerId: string }
  | { readonly type: "viewer_buffer"; readonly viewerId: string; readonly bufferedAmount: number; readonly nowMs: number }
  | { readonly type: "upstream_reset" };

export type StreamHubEffect =
  | { readonly type: "send"; readonly viewerId: string; readonly packet: Uint8Array }
  | { readonly type: "request_keyframe"; readonly reason: string };

export function createInitialStreamHubState(): StreamHubState {
  return {
    width: 0,
    height: 0,
    sessionPacket: null,
    configPacket: null,
    keyframePacket: null,
    deltas: [],
    gopBytes: 0,
    gopTruncated: false,
    latestJpegPacket: null,
    tileLog: [],
    tileLogBytes: 0,
    tileLogTruncated: false,
    refreshInProgress: false,
    lastKeyframeRequestAtMs: -STREAM_LIMITS.KEYFRAME_THROTTLE_MS,
    viewers: {},
  };
}

export function computeRefreshBackoffMs(lagCount: number): number {
  if (lagCount <= 1) return STREAM_LIMITS.KEYFRAME_THROTTLE_MS;
  return Math.min(STREAM_LIMITS.LAG_BACKOFF_MAX_MS, STREAM_LIMITS.KEYFRAME_THROTTLE_MS * 2 ** (lagCount - 1));
}

function maybeRequestKeyframe(
  state: StreamHubState,
  nowMs: number,
  reason: string,
  effects: StreamHubEffect[],
): number {
  if (nowMs - state.lastKeyframeRequestAtMs < STREAM_LIMITS.KEYFRAME_THROTTLE_MS) {
    return state.lastKeyframeRequestAtMs;
  }
  effects.push({ type: "request_keyframe", reason });
  return nowMs;
}

function markAllAwaiting(
  viewers: Readonly<Record<string, StreamViewerState>>,
): Record<string, StreamViewerState> {
  const next: Record<string, StreamViewerState> = {};
  for (const [id, v] of Object.entries(viewers)) {
    next[id] = {
      ...v,
      gate: { phase: "awaiting", receivingRefresh: false, lagCount: 0, nextRefreshRequestAtMs: 0 },
    };
  }
  return next;
}

/**
 * Pure discriminated-union reducer for `DeviceStreamHub`:
 * - H.264 GOP cache (`config` + IDR `keyframe` + trailing deltas, drop P-frames > 512 KiB)
 * - `0x30` DirtyRect `tileLog` (latest full `REFRESH` batch + deltas, cap 4 MiB / 600 tiles)
 * - Late-joiner replay or `awaiting` + throttled `request_keyframe` (>= 1s)
 * - Dual-threshold hysteresis backpressure (512 KiB high / 128 KiB low, 1s -> 8s backoff)
 */
export function reduceStreamHubState(
  state: StreamHubState,
  event: StreamHubEvent,
): { readonly nextState: StreamHubState; readonly effects: readonly StreamHubEffect[] } {
  const effects: StreamHubEffect[] = [];

  switch (event.type) {
    case "upstream_reset":
      return {
        nextState: {
          width: 0,
          height: 0,
          sessionPacket: null,
          configPacket: null,
          keyframePacket: null,
          deltas: [],
          gopBytes: 0,
          gopTruncated: false,
          latestJpegPacket: null,
          tileLog: [],
          tileLogBytes: 0,
          tileLogTruncated: false,
          refreshInProgress: false,
          lastKeyframeRequestAtMs: -STREAM_LIMITS.KEYFRAME_THROTTLE_MS,
          viewers: markAllAwaiting(state.viewers),
        },
        effects,
      };

    case "viewer_left": {
      if (!Object.hasOwn(state.viewers, event.viewerId)) return { nextState: state, effects };
      const viewers = { ...state.viewers };
      delete viewers[event.viewerId];
      return { nextState: { ...state, viewers }, effects };
    }

    case "viewer_joined": {
      if (state.sessionPacket) {
        effects.push({ type: "send", viewerId: event.viewerId, packet: state.sessionPacket });
      }
      let synced = false;
      if (state.tileLog.length > 0 && !state.tileLogTruncated && !state.refreshInProgress) {
        for (const tile of state.tileLog) {
          effects.push({ type: "send", viewerId: event.viewerId, packet: tile });
        }
        synced = true;
      } else if (state.latestJpegPacket) {
        effects.push({ type: "send", viewerId: event.viewerId, packet: state.latestJpegPacket });
        synced = true;
      } else if (state.keyframePacket && !state.gopTruncated) {
        if (state.configPacket) {
          effects.push({ type: "send", viewerId: event.viewerId, packet: state.configPacket });
        }
        effects.push({ type: "send", viewerId: event.viewerId, packet: state.keyframePacket });
        for (const delta of state.deltas) {
          effects.push({ type: "send", viewerId: event.viewerId, packet: delta });
        }
        synced = true;
      }

      let lastKf = state.lastKeyframeRequestAtMs;
      if (!synced && event.hasUpstream !== false) {
        lastKf = maybeRequestKeyframe(state, event.nowMs, "late_joiner_sync", effects);
      }

      const viewer: StreamViewerState = {
        id: event.viewerId,
        bufferedAmount: event.bufferedAmount,
        gate: synced
          ? { phase: "synced", lagCount: 0, nextRefreshRequestAtMs: 0 }
          : { phase: "awaiting", receivingRefresh: false, lagCount: 0, nextRefreshRequestAtMs: 0 },
      };
      return {
        nextState: {
          ...state,
          lastKeyframeRequestAtMs: lastKf,
          viewers: { ...state.viewers, [event.viewerId]: viewer },
        },
        effects,
      };
    }

    case "viewer_buffer": {
      const existing = state.viewers[event.viewerId];
      if (!existing) return { nextState: state, effects };
      let gate = existing.gate;
      let lastKf = state.lastKeyframeRequestAtMs;

      if (gate.phase === "synced" && event.bufferedAmount > STREAM_LIMITS.HIGH_WATER_BYTES) {
        const lagCount = gate.lagCount + 1;
        const backoff = computeRefreshBackoffMs(lagCount);
        gate = {
          phase: "awaiting",
          receivingRefresh: false,
          lagCount,
          nextRefreshRequestAtMs: event.nowMs + backoff,
        };
      } else if (
        gate.phase === "awaiting" &&
        !gate.receivingRefresh &&
        event.bufferedAmount <= STREAM_LIMITS.LOW_WATER_BYTES &&
        event.nowMs >= gate.nextRefreshRequestAtMs
      ) {
        const nextLastKf = maybeRequestKeyframe(state, event.nowMs, "backpressure_recovered", effects);
        if (nextLastKf !== lastKf) {
          lastKf = nextLastKf;
          gate = {
            ...gate,
            nextRefreshRequestAtMs: event.nowMs + computeRefreshBackoffMs(Math.max(1, gate.lagCount)),
          };
        }
      }

      return {
        nextState: {
          ...state,
          lastKeyframeRequestAtMs: lastKf,
          viewers: {
            ...state.viewers,
            [event.viewerId]: { ...existing, bufferedAmount: event.bufferedAmount, gate },
          },
        },
        effects,
      };
    }

    case "frame": {
      const { header, rawPacket, nowMs } = event;

      if (header.kind === "session") {
        const viewers = markAllAwaiting(state.viewers);
        for (const id of Object.keys(viewers)) {
          effects.push({ type: "send", viewerId: id, packet: rawPacket });
        }
        return {
          nextState: {
            ...state,
            width: header.width,
            height: header.height,
            sessionPacket: rawPacket,
            configPacket: null,
            keyframePacket: null,
            deltas: [],
            gopBytes: 0,
            gopTruncated: false,
            latestJpegPacket: null,
            tileLog: [],
            tileLogBytes: 0,
            tileLogTruncated: false,
            refreshInProgress: false,
            lastKeyframeRequestAtMs: 0,
            viewers,
          },
          effects,
        };
      }

      if (header.kind === "config") {
        // Send 0x40 immediately only to synced viewers; awaiting viewers receive configPacket with next keyframe.
        for (const [id, v] of Object.entries(state.viewers)) {
          if (v.gate.phase === "synced") {
            effects.push({ type: "send", viewerId: id, packet: rawPacket });
          }
        }
        return { nextState: { ...state, configPacket: rawPacket }, effects };
      }

      if (header.kind === "keyframe") {
        const nextViewers: Record<string, StreamViewerState> = {};
        for (const [id, v] of Object.entries(state.viewers)) {
          if (v.bufferedAmount > STREAM_LIMITS.HIGH_WATER_BYTES) {
            const lagCount = v.gate.lagCount + 1;
            nextViewers[id] = {
              ...v,
              gate: {
                phase: "awaiting",
                receivingRefresh: false,
                lagCount,
                nextRefreshRequestAtMs: nowMs + computeRefreshBackoffMs(lagCount),
              },
            };
            continue;
          }
          if (v.gate.phase === "awaiting" && state.configPacket) {
            effects.push({ type: "send", viewerId: id, packet: state.configPacket });
          }
          effects.push({ type: "send", viewerId: id, packet: rawPacket });
          nextViewers[id] = {
            ...v,
            gate: { phase: "synced", lagCount: 0, nextRefreshRequestAtMs: 0 },
          };
        }
        return {
          nextState: {
            ...state,
            keyframePacket: rawPacket,
            deltas: [],
            gopBytes: rawPacket.byteLength,
            gopTruncated: false,
            viewers: nextViewers,
          },
          effects,
        };
      }

      if (header.kind === "delta") {
        const nextViewers: Record<string, StreamViewerState> = {};
        for (const [id, v] of Object.entries(state.viewers)) {
          if (v.gate.phase === "awaiting") {
            nextViewers[id] = v;
            continue;
          }
          if (v.bufferedAmount > STREAM_LIMITS.HIGH_WATER_BYTES) {
            const lagCount = v.gate.lagCount + 1;
            nextViewers[id] = {
              ...v,
              gate: {
                phase: "awaiting",
                receivingRefresh: false,
                lagCount,
                nextRefreshRequestAtMs: nowMs + computeRefreshBackoffMs(lagCount),
              },
            };
            continue;
          }
          effects.push({ type: "send", viewerId: id, packet: rawPacket });
          nextViewers[id] = v;
        }
        const canAppend =
          !state.gopTruncated &&
          state.keyframePacket !== null &&
          state.deltas.length < STREAM_LIMITS.GOP_MAX_DELTAS &&
          state.gopBytes + rawPacket.byteLength <= STREAM_LIMITS.GOP_MAX_BYTES;
        return {
          nextState: {
            ...state,
            deltas: canAppend ? [...state.deltas, rawPacket] : state.deltas,
            gopBytes: canAppend ? state.gopBytes + rawPacket.byteLength : state.gopBytes,
            gopTruncated: canAppend ? state.gopTruncated : true,
            viewers: nextViewers,
          },
          effects,
        };
      }

      if (header.kind === "jpeg") {
        const nextViewers: Record<string, StreamViewerState> = {};
        for (const [id, v] of Object.entries(state.viewers)) {
          if (v.bufferedAmount > STREAM_LIMITS.HIGH_WATER_BYTES) {
            const lagCount = v.gate.lagCount + 1;
            nextViewers[id] = {
              ...v,
              gate: {
                phase: "awaiting",
                receivingRefresh: false,
                lagCount,
                nextRefreshRequestAtMs: nowMs + computeRefreshBackoffMs(lagCount),
              },
            };
            continue;
          }
          // Enforce 128 KiB low-water hysteresis for awaiting JPEG viewers too.
          if (v.gate.phase === "awaiting" && v.bufferedAmount > STREAM_LIMITS.LOW_WATER_BYTES) {
            nextViewers[id] = v;
            continue;
          }
          effects.push({ type: "send", viewerId: id, packet: rawPacket });
          nextViewers[id] = {
            ...v,
            gate: { phase: "synced", lagCount: 0, nextRefreshRequestAtMs: 0 },
          };
        }
        return {
          nextState: { ...state, latestJpegPacket: rawPacket, viewers: nextViewers },
          effects,
        };
      }

      if (header.kind !== "dirty-rect") {
        return { nextState: state, effects };
      }
      if (header.isRefresh) {
        const startsNewRefresh = !state.refreshInProgress;
        let tileLog = startsNewRefresh ? [] : state.tileLog;
        let tileLogBytes = startsNewRefresh ? 0 : state.tileLogBytes;
        let tileLogTruncated = startsNewRefresh ? false : state.tileLogTruncated;

        if (
          !tileLogTruncated &&
          tileLog.length < STREAM_LIMITS.TILE_LOG_MAX_TILES &&
          tileLogBytes + rawPacket.byteLength <= STREAM_LIMITS.TILE_LOG_MAX_BYTES
        ) {
          tileLog = [...tileLog, rawPacket];
          tileLogBytes += rawPacket.byteLength;
        } else {
          tileLogTruncated = true;
        }

        const nextViewers: Record<string, StreamViewerState> = {};
        for (const [id, v] of Object.entries(state.viewers)) {
          // Synced viewers skip redundant REFRESH tiles to avoid broadcast spikes.
          if (v.gate.phase === "synced") {
            nextViewers[id] = v;
            continue;
          }
          const accept = startsNewRefresh || v.gate.receivingRefresh;
          if (!accept) {
            nextViewers[id] = v;
            continue;
          }
          if (v.bufferedAmount > STREAM_LIMITS.HIGH_WATER_BYTES) {
            const lagCount = v.gate.lagCount + 1;
            nextViewers[id] = {
              ...v,
              gate: {
                phase: "awaiting",
                receivingRefresh: false,
                lagCount,
                nextRefreshRequestAtMs: nowMs + computeRefreshBackoffMs(lagCount),
              },
            };
            continue;
          }
          effects.push({ type: "send", viewerId: id, packet: rawPacket });
          nextViewers[id] = {
            ...v,
            gate: header.isBatchEnd
              ? { phase: "synced", lagCount: 0, nextRefreshRequestAtMs: 0 }
              : { ...v.gate, receivingRefresh: true },
          };
        }

        return {
          nextState: {
            ...state,
            tileLog,
            tileLogBytes,
            tileLogTruncated,
            refreshInProgress: !header.isBatchEnd,
            viewers: nextViewers,
          },
          effects,
        };
      }

      // Incremental dirty-rect tile (incl. copy-rect): abort any incomplete refresh batch.
      const abortedRefresh = state.refreshInProgress;
      let tileLog = state.tileLog;
      let tileLogBytes = state.tileLogBytes;
      let tileLogTruncated = state.tileLogTruncated;
      if (
        !abortedRefresh &&
        !tileLogTruncated &&
        tileLog.length < STREAM_LIMITS.TILE_LOG_MAX_TILES &&
        tileLogBytes + rawPacket.byteLength <= STREAM_LIMITS.TILE_LOG_MAX_BYTES
      ) {
        tileLog = [...tileLog, rawPacket];
        tileLogBytes += rawPacket.byteLength;
      } else {
        tileLogTruncated = true;
      }

      const nextViewers: Record<string, StreamViewerState> = {};
      for (const [id, v] of Object.entries(state.viewers)) {
        if (v.gate.phase === "awaiting") {
          nextViewers[id] =
            abortedRefresh && v.gate.receivingRefresh
              ? { ...v, gate: { ...v.gate, receivingRefresh: false } }
              : v;
          continue;
        }
        if (v.bufferedAmount > STREAM_LIMITS.HIGH_WATER_BYTES) {
          const lagCount = v.gate.lagCount + 1;
          nextViewers[id] = {
            ...v,
            gate: {
              phase: "awaiting",
              receivingRefresh: false,
              lagCount,
              nextRefreshRequestAtMs: nowMs + computeRefreshBackoffMs(lagCount),
            },
          };
          continue;
        }
        effects.push({ type: "send", viewerId: id, packet: rawPacket });
        nextViewers[id] = v;
      }

      return {
        nextState: {
          ...state,
          tileLog,
          tileLogBytes,
          tileLogTruncated,
          refreshInProgress: false,
          viewers: nextViewers,
        },
        effects,
      };
    }
  }
}
