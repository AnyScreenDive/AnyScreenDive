import type { ControlEvent } from "@anyscreendive/protocol";
import type { SessionRegistry } from "../pi/session-controller.ts";
import type { ManagedTaskRecord, TaskStore } from "./routes-chat-tasks.ts";

export function toControlTaskUpdated(
  rec: Pick<ManagedTaskRecord, "pluginId" | "deviceId" | "status" | "isTerminal" |
    "pendingQuestion" | "error" | "outcome" | "startedAt"> & { readonly taskId: string | null },
  busyDeviceKeys: string[],
): Extract<ControlEvent, { type: "task_updated" }> {
  return {
    type: "task_updated",
    pluginId: rec.pluginId,
    deviceId: rec.deviceId,
    taskId: rec.taskId,
    status: rec.status,
    isTerminal: rec.isTerminal,
    isDeviceUIAutomationRunning: !rec.isTerminal && rec.status === "running",
    intentText: rec.status === "needs_input" ? "Waiting for input" : rec.isTerminal ? null : "Running task",
    actionText: rec.pendingQuestion?.title ?? rec.error ?? null,
    harnessStatus: rec.status,
    stagesPassed: rec.outcome === "pass" ? 1 : 0,
    totalStages: rec.outcome ? 1 : 0,
    tickCount: 0,
    startedAtMs: Date.parse(rec.startedAt) || null,
    busyDeviceKeys,
  };
}

export function collectBusyDeviceKeys(store: TaskStore, sessions: SessionRegistry): string[] {
  const keys = new Set<string>();
  for (const t of store.running.values()) {
    if (!t.isTerminal) keys.add(`${t.pluginId}:${t.deviceId}`);
  }
  for (const ctrl of sessions.list()) {
    if (ctrl.isTurnActive || ctrl.pendingQuestion) keys.add(`${ctrl.pluginId}:${ctrl.deviceId}`);
  }
  return [...keys];
}
