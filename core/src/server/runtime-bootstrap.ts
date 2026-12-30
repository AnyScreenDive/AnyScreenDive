import type { Hono } from "hono";
import type { BuildChannel } from "@anyscreendive/protocol";
import type { CorePaths } from "../config/paths.ts";
import type { SettingsStore } from "../config/settings.ts";
import type { CoreLogger } from "../shared/utils.ts";
import { CoreRuntime } from "./runtime-wiring.ts";
import type { CoreWsHub } from "./ws-hub.ts";

export interface RuntimeBootstrapOptions {
  readonly paths: CorePaths;
  readonly repoRoot: string;
  readonly channel: BuildChannel;
  readonly bindHost: string;
  readonly coreVersion: string;
  readonly coreBuild: string;
  readonly token: string;
  readonly settingsStore: SettingsStore;
  readonly wsHub: CoreWsHub;
  readonly logger: CoreLogger;
  readonly getPort: () => number;
  readonly onActivity?: () => void;
}

export interface LoadedCoreRuntime {
  readonly runtime: CoreRuntime;
  mountRoutes(app: Hono): void;
  start(): Promise<void>;
  shutdown(): Promise<void>;
}

export async function bootstrapCoreRuntime(opts: RuntimeBootstrapOptions): Promise<LoadedCoreRuntime> {
  const runtime = new CoreRuntime(opts);
  return {
    runtime,
    mountRoutes: (app) => runtime.mountRoutes(app),
    start: () => runtime.startBackgroundServices(),
    shutdown: async () => {
      runtime.abortActiveTasks();
      await runtime.waitForActiveTasks(3_500);
      await runtime[Symbol.asyncDispose]();
    },
  };
}
