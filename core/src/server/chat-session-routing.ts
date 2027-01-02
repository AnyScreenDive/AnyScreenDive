import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  AppDescriptorSchema,
  CORE_ERROR_CODES,
  toIsoTimestampUtc,
  type DeviceId,
  type HostToolsMode,
  type PluginId,
} from "@anyscreendive/protocol";
import { resolvePiModelConfig, resolveSkydiveModelConfig } from "../config/settings.ts";
import { resolveLlmEndpoint } from "../llm/registry.ts";
import type { SessionDeviceBinding } from "../pi/session-controller-options.ts";
import type { SessionController } from "../pi/session-controller.ts";
import { runSkydiveCase } from "../skydive/runner.ts";
import { DeviceOpsService } from "../services/device-diagnose.ts";
import { recordSkydiveReview } from "../skydive/run-review.ts";
import { formatLoopbackHost } from "../shared/utils.ts";
import { assertSessionTargetCompatible } from "./device-target-guard.ts";
import { HttpRouteError } from "./route-helpers.ts";
import type { ChatTaskRoutesDeps } from "./routes-chat-tasks.ts";
import { collectBusyDeviceKeys, toControlTaskUpdated } from "./task-control-events.ts";

export async function resolveDevicePlatform(
  plugin: { listDevices(): Promise<Array<{ id: string; platform: string }>> },
  deviceId: string,
): Promise<string> {
  const devices = await plugin.listDevices().catch(() => []);
  return devices.find((d) => d.id === deviceId)?.platform ?? "unknown";
}

export function getDeviceStreamDimensions(
  plugin: {
    getDiscoveryState(): {
      devices: readonly {
        id: string;
        capabilities: { nativeWidth: number; nativeHeight: number; logicalWidth?: number; logicalHeight?: number };
      }[];
    };
  },
  deviceId: string,
): { width: number; height: number } | null {
  const dev = plugin.getDiscoveryState().devices.find((d) => d.id === deviceId);
  if (!dev) return null;
  const width = dev.capabilities.nativeWidth || dev.capabilities.logicalWidth || 0;
  const height = dev.capabilities.nativeHeight || dev.capabilities.logicalHeight || 0;
  return width > 0 && height > 0 ? { width, height } : null;
}

export function createChatSessionRouting(deps: ChatTaskRoutesDeps) {
  const validatedAppCatalog =
    deps.extHooks?.appCatalog !== undefined
      ? z.array(AppDescriptorSchema).parse(deps.extHooks.appCatalog)
      : [];
  const deviceOps = new DeviceOpsService(deps);
  const wiredControllers = new WeakSet<object>();
  const activeTurnLeases = new WeakMap<object, { key: string; release: () => Promise<void> }>();
  const activeDeviceTurns = new Map<string, string>();
  const splitterCacheDir = path.join(deps.paths.dataRoot, "cache", "splitter");
  type ChatTurn = { startedAt: string; signature?: string };
  const chatTurns = new Map<string, ChatTurn>();
  const waitingChatTurns = new WeakMap<SessionController, ChatTurn>();
  const busyDeviceKeys = () => collectBusyDeviceKeys(deps.tasks, deps.sessionRegistry);

  const publishChatTurn = (controller: SessionController, turn: ChatTurn, result?: { error: string | null }) => {
    const pendingQuestion = controller.pendingQuestion;
    const isTerminal = result !== undefined && !pendingQuestion;
    const status = pendingQuestion ? "needs_input" : result ? (result.error ? "failed" : "completed") : "running";
    const { pluginId, deviceId } = controller;
    const signature = JSON.stringify([pluginId, deviceId, status, pendingQuestion?.requestId]);
    if (turn.signature === signature) return;
    turn.signature = signature;
    deps.onTaskEvent?.(toControlTaskUpdated({
      pluginId, deviceId, taskId: null, status, isTerminal, pendingQuestion,
      error: result?.error ?? null, outcome: null, startedAt: turn.startedAt,
    }, busyDeviceKeys()));
  };

  const enqueueChatTurn = (controller: SessionController, input: Parameters<SessionController["enqueueTurn"]>[0]) => {
    const id = `turn-${randomUUID()}`;
    const turn: ChatTurn = { startedAt: toIsoTimestampUtc(Date.now()) };
    chatTurns.set(id, turn);
    let failure: string | null = null;
    const onEvent = (event: Record<string, unknown>) => {
      if (event.turnId === id && event.type === "turn_end" && typeof event.error === "string") failure = event.error;
    };
    controller.on("event", onEvent);
    const finish = () => {
      controller.off("event", onEvent);
      chatTurns.delete(id);
      if (controller.pendingQuestion) {
        waitingChatTurns.set(controller, turn);
      }
      publishChatTurn(controller, turn, { error: failure });
    };
    return controller.enqueueTurn({ ...input, turnId: id }).then(() => {
      finish();
    }, (err: unknown) => {
      failure = err instanceof Error ? err.message : String(err);
      finish();
      throw err;
    });
  };

  const assertDeviceTurnAvailable = (pluginId: PluginId, deviceId: DeviceId, sessionId: string) => {
    const deviceKey = `${pluginId}:${deviceId}`;
    const owner = activeDeviceTurns.get(deviceKey);
    const activeOther =
      owner && owner !== sessionId
        ? owner
        : deps.sessionRegistry
            .list()
            .find(
              (ctrl) =>
                ctrl.pluginId === pluginId &&
                ctrl.deviceId === deviceId &&
                ctrl.sessionId !== sessionId &&
                ctrl.isTurnActive,
            )?.sessionId;
    if (activeOther) {
      throw new HttpRouteError(409, CORE_ERROR_CODES.DEVICE_BUSY, `Device '${deviceKey}' is busy with session '${activeOther}'`);
    }
  };

  /**
   * Synchronously claims `activeDeviceTurns` before the first `await` so concurrent turns
   * targeting the same device cannot race past `DEVICE_BUSY`. Returns an idempotent release function.
   */
  const reserveDeviceTurn = (pluginId: PluginId, deviceId: DeviceId, sessionId: string): (() => void) => {
    assertDeviceTurnAvailable(pluginId, deviceId, sessionId);
    const deviceKey = `${pluginId}:${deviceId}`;
    if (activeDeviceTurns.get(deviceKey) === sessionId) return () => {};
    activeDeviceTurns.set(deviceKey, sessionId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (activeDeviceTurns.get(deviceKey) === sessionId) activeDeviceTurns.delete(deviceKey);
    };
  };

  const ensureDeviceController = async (opts: {
    pluginId: PluginId;
    deviceId: DeviceId;
    sessionId: string;
    interactionMode: "interactive" | "non_interactive";
    hostToolsMode?: HostToolsMode;
    isNewSession?: boolean;
  }) => {
    const plugin = deps.pluginRegistry.getPlugin(opts.pluginId);
    if (!plugin) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Plugin '${opts.pluginId}' not found`);
    }
    const settings = await deps.settingsStore.load();
    const piCfg = resolvePiModelConfig(settings);
    let latestSkyCfg = resolveSkydiveModelConfig(settings);
    let latestResolvedSky = resolveLlmEndpoint(latestSkyCfg, deps.hostEnv);
    const ep = deps.getServerEndpoint();
    const ospBaseUrl = `${ep.protocol ?? "http"}://${formatLoopbackHost(ep.bindHost)}:${ep.port}`;
    const platform = await resolveDevicePlatform(plugin, opts.deviceId);
    const initialBinding: SessionDeviceBinding = { pluginId: opts.pluginId, deviceId: opts.deviceId, platform, port: plugin };

    const controller = deps.sessionRegistry.getOrCreate({
      ...initialBinding,
      sessionId: opts.sessionId,
      isNewSession: opts.isNewSession,
      appCatalog: validatedAppCatalog,
      cwd: deps.paths.dataRoot,
      sessionDir: deps.paths.piSessionsDir,
      mediaRoot: deps.paths.chatMediaDir,
      toolDispatcher: deps.toolDispatcher,
      llmConfig: piCfg,
      getLlmConfig: async () => resolvePiModelConfig(await deps.settingsStore.load()),
      thinkingLevel: piCfg.thinkingLevel,
      interactionMode: opts.interactionMode,
      ...(opts.hostToolsMode ? { hostToolsMode: opts.hostToolsMode } : {}),
      hostEnv: deps.hostEnv,
      onWriteActionLatched: () => deviceOps.invalidateWriteGen(controller.pluginId, controller.deviceId),
      diagnoseDevice: async (binding, input, signal) => {
        const result = await deviceOps.diagnoseDevice({ ...input, pluginId: binding.pluginId, deviceId: binding.deviceId, signal });
        const diag = result.diagnostics ?? {};
        const pageStatus = diag.status;
        return { ...result, ...diag, status: result.status, ...(pageStatus !== undefined ? { pageStatus } : {}), ok: result.ok };
      },
      recordRunReview: (input, signal) => recordSkydiveReview({
        runsDir: deps.paths.runsDir, repoRoot: deps.repoRoot, skydiveDir: deps.skydiveDir, baseEnv: deps.hostEnv,
        childRegistry: deps.childRegistryHook, input, signal,
      }),
      getPluginSkills: async (pid) => {
        const skills = await deps.pluginRegistry.getPluginSkills(pid);
        const firstSkillDir = skills.find((s) => s.sourcePath)?.sourcePath;
        return {
          pluginId: pid,
          skillsDir: firstSkillDir ? firstSkillDir.replace(/[/\\][^/\\]+[/\\]SKILL\.md$/i, "") : undefined,
          skills: skills.filter((s) => !s.sourcePath).map((s) => ({ name: s.name, markdown: s.markdown })),
        };
      },
      rebindDevice: (target, signal, turnId, commit) => deps.sessionRegistry.withCurrentController(controller, async () => {
        signal.throwIfAborted();
        const previousLease = activeTurnLeases.get(controller);
        if (!previousLease) throw new Error("Device rebinding requires an active turn reservation");
        const driver = deps.pluginRegistry.getPlugin(target.pluginId);
        const device = (await driver?.listDevices())?.find((d) => d.id === target.deviceId);
        if (!driver || !device) {
          throw new HttpRouteError(404, CORE_ERROR_CODES.DEVICE_NOT_FOUND, "Device to bind was not found");
        }
        const nextPlatform = device.platform || "unknown";
        if (target.platform && target.platform !== nextPlatform) {
          throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "Target platform does not match the device");
        }
        if (controller.pluginId === target.pluginId && controller.deviceId === target.deviceId) return;
        const task = deps.tasks.running.get(turnId);
        await assertSessionTargetCompatible({
          sessionId: opts.sessionId,
          targetPluginId: target.pluginId,
          targetDeviceId: target.deviceId,
          targetPlatform: nextPlatform,
          piSessionsDir: deps.paths.piSessionsDir,
          sessionRegistry: deps.sessionRegistry,
          runningTasks: deps.tasks.running.values(),
          rebindingController: controller,
          rebindingTaskId: task?.taskId,
        });
        signal.throwIfAborted();
        assertDeviceTurnAvailable(target.pluginId, target.deviceId, opts.sessionId);
        const nextKey = `${target.pluginId}:${target.deviceId}`;
        activeDeviceTurns.set(nextKey, opts.sessionId);
        let release: (() => Promise<void>) | undefined;
        try {
          release = deps.onTurnLease ? await deps.onTurnLease(target.pluginId, target.deviceId) : async () => {};
          if (deps.sessionRegistry.get(opts.sessionId) !== controller) throw new Error("Session controller was removed");
          commit({
            pluginId: target.pluginId,
            deviceId: target.deviceId,
            platform: nextPlatform,
            port: driver,
            deviceName: device.name,
            deviceCapabilities: device.capabilities,
          });
        } catch (err) {
          activeDeviceTurns.delete(nextKey);
          await release?.().catch(() => {});
          throw err;
        }
        if (task) {
          task.pluginId = target.pluginId;
          task.deviceId = target.deviceId;
        }
        activeTurnLeases.set(controller, { key: nextKey, release });
        activeDeviceTurns.delete(previousLease.key);
        if (task) deps.onTaskEvent?.(toControlTaskUpdated(task, busyDeviceKeys()));
        else {
          const chat = chatTurns.get(turnId);
          if (chat) publishChatTurn(controller, chat);
        }
        await previousLease.release().catch(() => {});
      }),
      onTurnStart: async (pid, did, turnId) => {
        const chat = chatTurns.get(turnId);
        if (chat) publishChatTurn(controller, chat);
        const deviceKey = `${pid}:${did}`;
        const owner = activeDeviceTurns.get(deviceKey);
        if (owner && owner !== opts.sessionId) {
          throw new HttpRouteError(409, CORE_ERROR_CODES.DEVICE_BUSY, `Device '${deviceKey}' is busy with session '${owner}'`);
        }
        activeDeviceTurns.set(deviceKey, opts.sessionId);
        try {
          const release = deps.onTurnLease ? await deps.onTurnLease(pid, did) : async () => {};
          activeTurnLeases.set(controller, { key: deviceKey, release });
        } catch (err) {
          if (activeDeviceTurns.get(deviceKey) === opts.sessionId) activeDeviceTurns.delete(deviceKey);
          throw err;
        }
      },
      onTurnEnd: async () => {
        const lease = activeTurnLeases.get(controller);
        if (!lease) return;
        activeDeviceTurns.delete(lease.key);
        activeTurnLeases.delete(controller);
        await lease.release().catch(() => {});
      },
      runSkydive: async (input, signal, onProgress, binding = initialBinding, onCardUpdate) => {
        const freshSettings = await deps.settingsStore.load();
        const freshSkyCfg = resolveSkydiveModelConfig(freshSettings);
        const freshResolvedSky = resolveLlmEndpoint(freshSkyCfg, deps.hostEnv);
        latestSkyCfg = freshSkyCfg;
        latestResolvedSky = freshResolvedSky;
        const freshEp = deps.getServerEndpoint();
        const freshOspUrl = `${freshEp.protocol ?? "http"}://${formatLoopbackHost(freshEp.bindHost)}:${freshEp.port}`;
        return runSkydiveCase({
          ...input,
          pluginId: binding.pluginId,
          deviceId: binding.deviceId,
          platform: binding.platform,
          runsDir: deps.paths.runsDir,
          splitterCacheDir,
          repoRoot: deps.repoRoot,
          skydiveDir: deps.skydiveDir,
          ospBaseUrl: freshOspUrl,
          ospToken: freshEp.token,
          ...(freshEp.caCertPath ? { ospCaCertPath: freshEp.caCertPath } : {}),
          llm: {
            provider: freshResolvedSky.provider,
            baseUrl: freshResolvedSky.baseUrl,
            model: freshResolvedSky.model,
            apiKey: freshResolvedSky.apiKey,
            dialect: freshSkyCfg.dialect,
            statefulKvCache: freshResolvedSky.statefulKvCache,
            headers: freshResolvedSky.headers,
          },
          baseEnv: deps.hostEnv,
          minFreeBytes: freshSettings.storage.minFreeBytes,
          maxRuns: freshSettings.storage.maxRuns,
          maxBytes: freshSettings.storage.maxBytes,
          childRegistry: deps.childRegistryHook,
          resolveLaunch: deps.extHooks?.skydiveExtension?.resolveLaunch,
          signal,
          getStreamDimensions: () => {
            const driver = deps.pluginRegistry.getPlugin(binding.pluginId);
            return driver ? getDeviceStreamDimensions(driver, binding.deviceId) : null;
          },
          onVisualCue: (cue) => deps.onVisualCue?.(binding.pluginId, binding.deviceId, cue),
          onProgress: onProgress
            ? (u) => onProgress(u.text, u.stageIndex, u.stageTotal, u.phase)
            : undefined,
          ...(onCardUpdate ? { onCardUpdate } : {}),
        });
      },
      getDefaultSkydiveConfig: () => ({
        runsDir: deps.paths.runsDir,
        splitterCacheDir,
        repoRoot: deps.repoRoot,
        skydiveDir: deps.skydiveDir,
        ospBaseUrl,
        ospToken: ep.token,
        ...(ep.caCertPath ? { ospCaCertPath: ep.caCertPath } : {}),
        llm: {
          provider: latestResolvedSky.provider,
          baseUrl: latestResolvedSky.baseUrl,
          model: latestResolvedSky.model,
          apiKey: latestResolvedSky.apiKey,
          dialect: latestSkyCfg.dialect,
          statefulKvCache: latestResolvedSky.statefulKvCache,
          headers: latestResolvedSky.headers,
        },
        baseEnv: deps.hostEnv,
      }),
      piExtension: deps.extHooks?.piExtension,
    });

    if (!wiredControllers.has(controller)) {
      wiredControllers.add(controller);
      controller.on("pending_question_changed", () => {
        const id = controller.accumulator.activeTurnId;
        const active = id ? chatTurns.get(id) : undefined;
        const waiting = waitingChatTurns.get(controller);
        if (active) publishChatTurn(controller, active);
        else if (waiting && !controller.pendingQuestion) {
          waitingChatTurns.delete(controller);
          publishChatTurn(controller, waiting, { error: null });
        } else {
          deps.onTaskEvent?.({ type: "busy_devices_changed", busyDeviceKeys: busyDeviceKeys() });
        }
      });
      controller.on("event", (payload: Record<string, unknown>) => {
        deps.onChatEvent?.(
          {
            pluginId: controller.pluginId,
            deviceId: controller.deviceId,
            sessionId: controller.sessionId,
            ...payload,
          },
          {
            pluginId: controller.pluginId,
            deviceId: controller.deviceId,
            sessionId: controller.sessionId,
          },
        );
      });
    }
    await controller.hydrateProjection({ isNewSession: opts.isNewSession });
    return controller;
  };

  return { activeDeviceTurns, assertDeviceTurnAvailable, reserveDeviceTurn, ensureDeviceController, enqueueChatTurn, splitterCacheDir };
}
